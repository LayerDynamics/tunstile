import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  createDefaultRegistry,
  discoverAgentRoots,
  enforceSecureFilePermissions,
  exportMetricsCsv,
  exportMetricsJson,
  getDefaultDbPath,
  IndexStore,
  METRIC_NAMES,
  MetricsEngine,
  type ListParseFailuresFilters,
  type ListSessionsFilters,
  type MetricName,
  type QueryFilters,
} from '@turnstile/core';
import {
  dialog,
  ipcMain,
  utilityProcess,
  type BrowserWindow,
  type UtilityProcess,
} from 'electron';
import {
  IPC_CHANNELS,
  type ExportSaveOptions,
  type ExportSaveResult,
  type ScanStartOptions,
  type WorkerCommand,
  type WorkerEvent,
} from '../shared/ipc-types.js';

export interface IpcController {
  dispose(): void;
}

function isValidMetricName(name: string): name is MetricName {
  return (METRIC_NAMES as readonly string[]).includes(name);
}

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

function sanitizeQueryFilters(input: unknown): QueryFilters {
  if (typeof input !== 'object' || input === null) {
    return {};
  }
  const raw = input as Record<string, unknown>;
  const filters: QueryFilters = {};
  if (typeof raw.providerId === 'string' && raw.providerId.trim().length > 0) {
    filters.providerId = raw.providerId.trim();
  }
  if (typeof raw.workspaceId === 'string' && raw.workspaceId.trim().length > 0) {
    filters.workspaceId = raw.workspaceId.trim();
  }
  if (typeof raw.rootId === 'number' && Number.isInteger(raw.rootId) && raw.rootId > 0) {
    filters.rootId = raw.rootId;
  }
  if (typeof raw.since === 'string' && raw.since.trim().length > 0) {
    const since = raw.since.trim();
    filters.since = DATE_ONLY_RE.test(since) ? `${since}T00:00:00.000Z` : since;
  }
  if (typeof raw.until === 'string' && raw.until.trim().length > 0) {
    const until = raw.until.trim();
    filters.until = DATE_ONLY_RE.test(until) ? `${until}T23:59:59.999Z` : until;
  }
  return filters;
}

function sanitizeListSessionsFilters(input: unknown): ListSessionsFilters {
  const base = sanitizeQueryFilters(input);
  const filters: ListSessionsFilters = { ...base };
  if (typeof input === 'object' && input !== null) {
    const raw = input as Record<string, unknown>;
    if (
      raw.outcome === 'completed' ||
      raw.outcome === 'failed' ||
      raw.outcome === 'abandoned' ||
      raw.outcome === 'unknown'
    ) {
      filters.outcome = raw.outcome;
    }
    if (typeof raw.limit === 'number' && Number.isFinite(raw.limit) && raw.limit > 0) {
      filters.limit = Math.min(Math.floor(raw.limit), 500);
    }
    if (typeof raw.offset === 'number' && Number.isFinite(raw.offset) && raw.offset >= 0) {
      filters.offset = Math.floor(raw.offset);
    }
  }
  return filters;
}

function sanitizeListParseFailuresFilters(input: unknown): ListParseFailuresFilters {
  const filters: ListParseFailuresFilters = {};
  if (typeof input === 'object' && input !== null) {
    const raw = input as Record<string, unknown>;
    if (typeof raw.rootId === 'number' && Number.isInteger(raw.rootId) && raw.rootId > 0) {
      filters.rootId = raw.rootId;
    }
    if (typeof raw.limit === 'number' && Number.isFinite(raw.limit) && raw.limit > 0) {
      filters.limit = Math.min(Math.floor(raw.limit), 500);
    }
    if (typeof raw.offset === 'number' && Number.isFinite(raw.offset) && raw.offset >= 0) {
      filters.offset = Math.floor(raw.offset);
    }
  }
  return filters;
}

export function registerIpcHandlers(options: {
  workerPath: string;
  getMainWindow: () => BrowserWindow | null;
}): IpcController {
  const dbPath = getDefaultDbPath();
  const store = new IndexStore(dbPath);
  const registry = createDefaultRegistry();
  const engine = new MetricsEngine(store);

  let worker: UtilityProcess | null = null;
  let watchEnabled = false;
  let isScanning = false;
  const intentionalKills = new Set<UtilityProcess>();

  function broadcast(channel: string, payload: unknown): void {
    const win = options.getMainWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send(channel, payload);
    }
  }

  function ensureWorker(): UtilityProcess {
    if (worker) {
      return worker;
    }
    const child = utilityProcess.fork(options.workerPath, [], {
      serviceName: 'turnstile-scan-worker',
    });

    child.on('message', (raw: unknown) => {
      const event = raw as WorkerEvent;
      if (!event || typeof event !== 'object' || !('type' in event)) {
        return;
      }
      switch (event.type) {
        case 'scan_progress':
          isScanning = true;
          broadcast(IPC_CHANNELS.SCAN_PROGRESS, event.progress);
          break;
        case 'scan_complete':
          isScanning = false;
          broadcast(IPC_CHANNELS.SCAN_COMPLETE, event.reports);
          break;
        case 'watch_update':
          broadcast(IPC_CHANNELS.WATCH_UPDATE, event.event);
          break;
        case 'error':
          if (event.context !== 'set_watch') {
            isScanning = false;
          }
          broadcast(IPC_CHANNELS.WATCH_UPDATE, {
            type: 'error',
            rootId: 0,
            relPath: event.context ?? 'scan',
            message: event.message,
          });
          break;
      }
    });

    child.on('exit', (code) => {
      const wasIntentional = intentionalKills.delete(child);
      if (worker === child) {
        worker = null;
        isScanning = false;
      }
      if (!wasIntentional) {
        watchEnabled = false;
        const message =
          code !== 0
            ? `Background worker exited unexpectedly (code ${code}).`
            : 'Background worker exited unexpectedly.';
        broadcast(IPC_CHANNELS.WATCH_UPDATE, {
          type: 'error',
          rootId: 0,
          relPath: 'worker_exit',
          message,
        });
      }
    });

    worker = child;
    return child;
  }

  async function killWorkerAndWait(timeoutMs = 3000): Promise<void> {
    const current = worker;
    if (!current) {
      return;
    }
    intentionalKills.add(current);
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (worker === current) {
          worker = null;
        }
        isScanning = false;
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      current.once('exit', done);
      current.kill();
    });
  }

  function sendToWorker(cmd: WorkerCommand): void {
    ensureWorker().postMessage(cmd);
  }

  const handle = <Args extends unknown[], Result>(
    channel: string,
    handler: (...args: Args) => Result | Promise<Result>,
  ): void => {
    ipcMain.handle(channel, async (_event, ...args) => handler(...(args as Args)));
  };

  handle(IPC_CHANNELS.ROOTS_LIST, () => store.listRoots());

  handle(IPC_CHANNELS.ROOTS_ADD, async (rawPath: unknown) => {
    if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
      throw new Error('Root path must be a non-empty string.');
    }
    const resolvedInput = path.resolve(rawPath.trim());
    let stats: fs.Stats;
    try {
      stats = fs.statSync(resolvedInput);
    } catch {
      throw new Error(`Directory not found: ${resolvedInput}`);
    }
    if (!stats.isDirectory()) {
      throw new Error(`Path is not a directory: ${resolvedInput}`);
    }
    let resolved = resolvedInput;
    try {
      resolved = fs.realpathSync(resolvedInput);
    } catch {
      resolved = resolvedInput;
    }
    const adapter = await registry.detectProvider(resolved);
    store.upsertProvider({
      id: adapter.id,
      name: adapter.name,
      folderSignature: adapter.folderSignature,
      adapterVersion: adapter.schemaVersion,
    });
    const record = store.addRoot(resolved, adapter.id);
    if (watchEnabled) {
      sendToWorker({ type: 'set_watch', enabled: true });
    }
    return record;
  });

  handle(IPC_CHANNELS.ROOTS_PICK_FOLDER, async () => {
    const win = options.getMainWindow();
    const dialogOpts: Electron.OpenDialogOptions = {
      title: 'Select AI agent home folder',
      properties: ['openDirectory'],
    };
    const result = win
      ? await dialog.showOpenDialog(win, dialogOpts)
      : await dialog.showOpenDialog(dialogOpts);
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return result.filePaths[0] ?? null;
  });

  handle(IPC_CHANNELS.ROOTS_DISCOVER, async (rawParentDir: unknown) => {
    const parentDir =
      typeof rawParentDir === 'string' && rawParentDir.trim().length > 0
        ? path.resolve(rawParentDir.trim())
        : os.homedir();
    return discoverAgentRoots(parentDir, { maxDepth: 5 });
  });

  handle(IPC_CHANNELS.ROOTS_REMOVE, async (rawRootId: unknown) => {
    if (typeof rawRootId !== 'number' || !Number.isInteger(rawRootId) || rawRootId <= 0) {
      throw new Error('Invalid rootId.');
    }
    const wasScanning = isScanning;
    if (isScanning || watchEnabled) {
      await killWorkerAndWait();
    }
    if (wasScanning) {
      store.cancelRunningScanRuns();
    }
    store.removeRoot(rawRootId);
    if (wasScanning) {
      broadcast(IPC_CHANNELS.SCAN_COMPLETE, []);
    }
    if (watchEnabled && store.listRoots().length > 0) {
      sendToWorker({ type: 'set_watch', enabled: true });
    }
  });

  handle(IPC_CHANNELS.ROOTS_PURGE_ALL, async () => {
    watchEnabled = false;
    isScanning = false;
    await killWorkerAndWait();
    store.purgeAll();
  });

  handle(IPC_CHANNELS.SCAN_START, (rawOptions: unknown) => {
    const opts = (rawOptions ?? {}) as ScanStartOptions;
    if (typeof opts.rootId === 'number' && Number.isInteger(opts.rootId) && opts.rootId > 0) {
      const root = store.listRoots().find((r) => r.id === opts.rootId);
      if (!root) {
        throw new Error(`Unknown rootId: ${opts.rootId}`);
      }
      const cmd: WorkerCommand = { type: 'scan_root', rootPath: root.path };
      if (opts.full !== undefined) {
        cmd.full = Boolean(opts.full);
      }
      isScanning = true;
      sendToWorker(cmd);
      return;
    }
    const cmd: WorkerCommand = { type: 'scan_all' };
    if (opts.full !== undefined) {
      cmd.full = Boolean(opts.full);
    }
    isScanning = true;
    sendToWorker(cmd);
  });

  handle(IPC_CHANNELS.SCAN_CANCEL, () => {
    if (worker) {
      worker.postMessage({ type: 'cancel_scan' } satisfies WorkerCommand);
    }
  });

  handle(IPC_CHANNELS.WATCH_SET, (rawEnabled: unknown) => {
    watchEnabled = Boolean(rawEnabled);
    sendToWorker({ type: 'set_watch', enabled: watchEnabled });
    return watchEnabled;
  });

  handle(IPC_CHANNELS.METRICS_OVERVIEW, (rawFilters: unknown) =>
    engine.getOverviewSummary(sanitizeQueryFilters(rawFilters)),
  );

  handle(IPC_CHANNELS.METRICS_EVALUATION, (rawFilters: unknown) =>
    engine.getEvaluationSummary(sanitizeQueryFilters(rawFilters)),
  );

  handle(IPC_CHANNELS.METRICS_SESSIONS, (rawFilters: unknown) =>
    engine.listSessions(sanitizeListSessionsFilters(rawFilters)),
  );

  handle(IPC_CHANNELS.METRICS_SESSION_DETAIL, (rawSessionId: unknown, rawOptions: unknown) => {
    if (typeof rawSessionId !== 'string' || rawSessionId.trim().length === 0) {
      return null;
    }
    let detailOptions: { limit?: number } | undefined;
    if (typeof rawOptions === 'object' && rawOptions !== null) {
      const rawLimit = (rawOptions as Record<string, unknown>).limit;
      if (typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit > 0) {
        detailOptions = { limit: Math.max(1, Math.min(500, Math.trunc(rawLimit))) };
      }
    }
    return engine.getSessionDetail(rawSessionId.trim(), detailOptions);
  });

  handle(IPC_CHANNELS.METRICS_PARSE_FAILURES, (rawFilters: unknown) =>
    engine.listParseFailures(sanitizeListParseFailuresFilters(rawFilters)),
  );

  handle(IPC_CHANNELS.METRICS_WORKSPACES, (rawProviderId: unknown) => {
    const providerId =
      typeof rawProviderId === 'string' && rawProviderId.trim().length > 0
        ? rawProviderId.trim()
        : undefined;
    return engine.listWorkspaces(providerId);
  });

  handle(IPC_CHANNELS.EXPORT_SAVE, async (rawOptions: unknown): Promise<ExportSaveResult> => {
    const opts = (rawOptions ?? {}) as ExportSaveOptions;
    if (opts.format !== 'json' && opts.format !== 'csv') {
      throw new Error(`Invalid export format: "${String(opts.format)}". Expected "json" or "csv".`);
    }
    const format = opts.format;
    const filters = sanitizeQueryFilters(opts.filters);
    let metric: MetricName = 'sessions_per_day';
    if (opts.metric !== undefined) {
      if (typeof opts.metric !== 'string' || !isValidMetricName(opts.metric)) {
        throw new Error(`Unknown metric: "${String(opts.metric)}".`);
      }
      metric = opts.metric;
    }

    const win = options.getMainWindow();
    const defaultName =
      format === 'csv' ? `turnstile-${metric}.csv` : 'turnstile-metrics.json';
    const dialogOpts: Electron.SaveDialogOptions = {
      title: 'Export Turnstile metrics',
      defaultPath: defaultName,
      filters:
        format === 'csv'
          ? [{ name: 'CSV files', extensions: ['csv'] }]
          : [{ name: 'JSON files', extensions: ['json'] }],
    };

    const result = win
      ? await dialog.showSaveDialog(win, dialogOpts)
      : await dialog.showSaveDialog(dialogOpts);

    if (result.canceled || !result.filePath) {
      return { saved: false, canceled: true };
    }

    const content =
      format === 'csv'
        ? exportMetricsCsv(engine, metric, filters)
        : exportMetricsJson(engine, filters);

    fs.writeFileSync(result.filePath, content, { encoding: 'utf8', mode: 0o600 });
    enforceSecureFilePermissions(result.filePath);
    return { saved: true, path: result.filePath };
  });

  return {
    dispose(): void {
      if (worker) {
        intentionalKills.add(worker);
        worker.kill();
        worker = null;
      }
      store.cancelRunningScanRuns();
      for (const channel of Object.values(IPC_CHANNELS)) {
        ipcMain.removeHandler(channel);
      }
      store.close();
    },
  };
}
