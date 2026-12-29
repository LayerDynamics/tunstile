import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createDefaultRegistry,
  discoverAgentRoots,
  exportMetricsCsv,
  exportMetricsJson,
  getDefaultDbPath,
  IndexStore,
  METRIC_NAMES,
  MetricsEngine,
  normalizeFilterDate,
  normalizeFilters,
  type ListParseFailuresFilters,
  type ListSessionsFilters,
  type MetricName,
  type QueryFilters,
  type SessionOutcome,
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
  type ExportSaveResult,
  type ScanState,
  type WorkerCommand,
  type WorkerEvent,
} from '../shared/ipc-types.js';
import { isAllowedNavigationUrl } from './security.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface IpcController {
  dispose(): void;
  disposeAsync(): Promise<void>;
}

export interface RegisterIpcOptions {
  workerPath: string;
  getMainWindow: () => BrowserWindow | null;
  isDevMode?: boolean;
  entryHtmlPath?: string;
  isTrustedSender?: (url: string) => boolean;
}

function isValidMetricName(name: string): name is MetricName {
  return (METRIC_NAMES as readonly string[]).includes(name);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertPositiveSafeInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Invalid ${label}.`);
  }
  return value;
}

function sanitizeQueryFilters(input: unknown): QueryFilters {
  if (input === undefined || input === null) {
    return {};
  }
  if (!isPlainObject(input)) {
    throw new Error('Invalid query filters.');
  }

  const candidate: QueryFilters = {};
  if (input.providerId !== undefined) {
    if (typeof input.providerId !== 'string') {
      throw new Error('Invalid providerId filter.');
    }
    const trimmed = input.providerId.trim();
    if (trimmed.length > 0) {
      candidate.providerId = trimmed;
    }
  }
  if (input.workspaceId !== undefined) {
    if (typeof input.workspaceId !== 'string') {
      throw new Error('Invalid workspaceId filter.');
    }
    const trimmed = input.workspaceId.trim();
    if (trimmed.length > 0) {
      candidate.workspaceId = trimmed;
    }
  }
  if (input.rootId !== undefined) {
    candidate.rootId = assertPositiveSafeInteger(input.rootId, 'rootId filter');
  }
  if (input.since !== undefined) {
    if (typeof input.since !== 'string' || input.since.trim().length === 0) {
      throw new Error(`Invalid since ISO-8601 date/time: "${String(input.since)}"`);
    }
    candidate.since = normalizeFilterDate(input.since, 'since');
  }
  if (input.until !== undefined) {
    if (typeof input.until !== 'string' || input.until.trim().length === 0) {
      throw new Error(`Invalid until ISO-8601 date/time: "${String(input.until)}"`);
    }
    candidate.until = normalizeFilterDate(input.until, 'until');
  }

  return normalizeFilters(candidate);
}

const VALID_OUTCOMES = new Set<string>(['completed', 'failed', 'abandoned', 'unknown']);

function sanitizeListSessionsFilters(input: unknown): ListSessionsFilters {
  const base = sanitizeQueryFilters(input);
  const filters: ListSessionsFilters = { ...base };
  if (input === undefined || input === null) {
    return filters;
  }
  const raw = input as Record<string, unknown>;
  if (raw.outcome !== undefined) {
    if (typeof raw.outcome !== 'string' || !VALID_OUTCOMES.has(raw.outcome)) {
      throw new Error(`Invalid outcome filter: "${String(raw.outcome)}".`);
    }
    filters.outcome = raw.outcome as SessionOutcome;
  }
  if (typeof raw.limit === 'number' && Number.isFinite(raw.limit) && raw.limit > 0) {
    filters.limit = Math.min(Math.floor(raw.limit), 500);
  }
  if (typeof raw.offset === 'number' && Number.isFinite(raw.offset) && raw.offset >= 0) {
    filters.offset = Math.floor(raw.offset);
  }
  return filters;
}

function sanitizeListParseFailuresFilters(input: unknown): ListParseFailuresFilters {
  if (input === undefined || input === null) {
    return {};
  }
  if (!isPlainObject(input)) {
    throw new Error('Invalid parse failures filters.');
  }
  const filters: ListParseFailuresFilters = {};
  if (input.providerId !== undefined) {
    if (typeof input.providerId !== 'string') {
      throw new Error('Invalid providerId filter.');
    }
    const trimmed = input.providerId.trim();
    if (trimmed.length > 0) {
      filters.providerId = trimmed;
    }
  }
  if (input.rootId !== undefined) {
    filters.rootId = assertPositiveSafeInteger(input.rootId, 'rootId filter');
  }
  if (typeof input.limit === 'number' && Number.isFinite(input.limit) && input.limit > 0) {
    filters.limit = Math.min(Math.floor(input.limit), 500);
  }
  if (typeof input.offset === 'number' && Number.isFinite(input.offset) && input.offset >= 0) {
    filters.offset = Math.floor(input.offset);
  }
  return filters;
}

async function writeFileAtomicSecure(filePath: string, content: string): Promise<void> {
  try {
    const existingStat = await fs.promises.lstat(filePath);
    if (existingStat.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink: ${filePath}`);
    }
    if (existingStat.isDirectory()) {
      throw new Error(`Export target is a directory: ${filePath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }

  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tempPath = path.join(
    dir,
    `.${base}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  const flags =
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    fs.constants.O_WRONLY |
    (fs.constants.O_NOFOLLOW ?? 0);

  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(tempPath, flags, 0o600);
    await handle.writeFile(content, { encoding: 'utf8' });
    await handle.chmod(0o600);
    await handle.close();
    handle = null;
    await fs.promises.rename(tempPath, filePath);
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await fs.promises.unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

function waitForWorkerExit(
  child: UtilityProcess,
  timeoutMs: number,
  onStart?: () => void,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const onExit = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.removeListener('exit', onExit);
      resolve(false);
    }, timeoutMs);
    child.once('exit', onExit);
    onStart?.();
  });
}

export function registerIpcHandlers(options: RegisterIpcOptions): IpcController {
  const dbPath = getDefaultDbPath();
  const store = new IndexStore(dbPath);
  const registry = createDefaultRegistry();
  const engine = new MetricsEngine(store);

  const isDevMode = options.isDevMode ?? Boolean(process.env.VITE_DEV_SERVER_URL);
  const entryHtmlPath = options.entryHtmlPath ?? path.join(__dirname, '../renderer/index.html');
  const isTrustedSender =
    options.isTrustedSender ??
    ((url: string) => isAllowedNavigationUrl(url, isDevMode, entryHtmlPath));

  let worker: UtilityProcess | null = null;
  let watchEnabled = false;
  let isScanning = false;
  let disposed = false;
  let lifecycleQueue: Promise<void> = Promise.resolve();
  const intentionalKills = new Set<UtilityProcess>();

  function runExclusive<T>(task: () => T | Promise<T>): Promise<T> {
    const next = lifecycleQueue.then(task, task);
    lifecycleQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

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
          if (event.context === 'set_watch') {
            watchEnabled = false;
          } else {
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

  async function killWorkerAndWait(timeoutMs = 3000, sigkillGraceMs = 1500): Promise<void> {
    const current = worker;
    if (!current) {
      return;
    }
    intentionalKills.add(current);
    const exited = await waitForWorkerExit(current, timeoutMs, () => {
      current.kill();
    });
    if (!exited) {
      const pid = (current as { pid?: unknown }).pid;
      if (typeof pid === 'number' && pid > 0) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Process may have exited between timeout and SIGKILL.
        }
      }
      const exitedAfterSigkill = await waitForWorkerExit(current, sigkillGraceMs);
      if (!exitedAfterSigkill) {
        throw new Error(
          'Background worker did not exit after kill and SIGKILL; refusing to mutate the database.',
        );
      }
    }
    if (worker === current) {
      worker = null;
    }
    isScanning = false;
    intentionalKills.delete(current);
  }

  function sendToWorker(cmd: WorkerCommand): void {
    ensureWorker().postMessage(cmd);
  }

  function removeAllHandlers(): void {
    for (const channel of Object.values(IPC_CHANNELS)) {
      ipcMain.removeHandler(channel);
    }
  }

  const handle = <Args extends unknown[], Result>(
    channel: string,
    handler: (...args: Args) => Result | Promise<Result>,
  ): void => {
    ipcMain.handle(channel, async (event, ...args) => {
      const ev = event as
        | { senderFrame?: { url?: unknown }; sender?: { mainFrame?: unknown } }
        | undefined;
      const senderFrame = ev?.senderFrame;
      const mainFrame = ev?.sender?.mainFrame;
      if (mainFrame !== undefined && senderFrame !== mainFrame) {
        throw new Error('Untrusted IPC sender frame.');
      }
      const senderUrl = senderFrame?.url;
      if (typeof senderUrl !== 'string' || senderUrl.length === 0 || !isTrustedSender(senderUrl)) {
        throw new Error(`Untrusted IPC sender URL: ${String(senderUrl ?? '')}`);
      }
      return handler(...(args as Args));
    });
  };

  handle(IPC_CHANNELS.ROOTS_LIST, () => store.listRoots());

  handle(IPC_CHANNELS.ROOTS_ADD, (rawPath: unknown) =>
    runExclusive(async () => {
      if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
        throw new Error('Root path must be a non-empty string.');
      }
      const resolvedInput = path.resolve(rawPath.trim());
      let stats: fs.Stats;
      try {
        stats = await fs.promises.stat(resolvedInput);
      } catch {
        throw new Error(`Directory not found: ${resolvedInput}`);
      }
      if (!stats.isDirectory()) {
        throw new Error(`Path is not a directory: ${resolvedInput}`);
      }
      let resolved = resolvedInput;
      try {
        resolved = await fs.promises.realpath(resolvedInput);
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
    }),
  );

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
    if (path.parse(parentDir).root === parentDir) {
      throw new Error('Refusing to scan filesystem root directory.');
    }
    let stats: fs.Stats;
    try {
      stats = await fs.promises.stat(parentDir);
    } catch {
      throw new Error(`Directory not found: ${parentDir}`);
    }
    if (!stats.isDirectory()) {
      throw new Error(`Path is not a directory: ${parentDir}`);
    }
    return discoverAgentRoots(parentDir, { maxDepth: 5 });
  });

  handle(IPC_CHANNELS.ROOTS_REMOVE, (rawRootId: unknown) =>
    runExclusive(async () => {
      const rootId = assertPositiveSafeInteger(rawRootId, 'rootId');
      const existing = store.listRoots().find((r) => r.id === rootId);
      if (!existing) {
        throw new Error(`Unknown rootId: ${rootId}`);
      }
      const wasScanning = isScanning;
      if (isScanning || watchEnabled) {
        await killWorkerAndWait();
      }
      if (wasScanning) {
        store.cancelRunningScanRuns();
      }
      store.removeRoot(rootId);
      if (wasScanning) {
        broadcast(IPC_CHANNELS.SCAN_COMPLETE, []);
      }
      if (watchEnabled && store.listRoots().length > 0) {
        sendToWorker({ type: 'set_watch', enabled: true });
      }
    }),
  );

  handle(IPC_CHANNELS.ROOTS_PURGE_ALL, () =>
    runExclusive(async () => {
      await killWorkerAndWait();
      watchEnabled = false;
      isScanning = false;
      store.purgeAll();
    }),
  );

  handle(IPC_CHANNELS.SCAN_START, (rawOptions: unknown) =>
    runExclusive(() => {
      if (rawOptions !== undefined && !isPlainObject(rawOptions)) {
        throw new Error('Invalid scan options.');
      }
      const opts = rawOptions ?? {};
      let full: boolean | undefined;
      if (opts.full !== undefined) {
        if (typeof opts.full !== 'boolean') {
          throw new Error('Invalid full option: expected boolean.');
        }
        full = opts.full;
      }

      if (opts.rootId !== undefined) {
        const rootId = assertPositiveSafeInteger(opts.rootId, 'rootId');
        const root = store.listRoots().find((r) => r.id === rootId);
        if (!root) {
          throw new Error(`Unknown rootId: ${rootId}`);
        }
        const cmd: WorkerCommand = { type: 'scan_root', rootPath: root.path };
        if (full !== undefined) {
          cmd.full = full;
        }
        sendToWorker(cmd);
        isScanning = true;
        return;
      }

      const cmd: WorkerCommand = { type: 'scan_all' };
      if (full !== undefined) {
        cmd.full = full;
      }
      sendToWorker(cmd);
      isScanning = true;
    }),
  );

  handle(IPC_CHANNELS.SCAN_CANCEL, () => {
    if (worker) {
      worker.postMessage({ type: 'cancel_scan' } satisfies WorkerCommand);
    }
  });

  handle(IPC_CHANNELS.SCAN_STATE, (): ScanState => ({ isScanning, watchEnabled }));

  handle(IPC_CHANNELS.WATCH_SET, (rawEnabled: unknown) =>
    runExclusive(() => {
      if (typeof rawEnabled !== 'boolean') {
        throw new Error('Watch enabled flag must be a boolean.');
      }
      if (!rawEnabled && !worker) {
        watchEnabled = false;
        return false;
      }
      sendToWorker({ type: 'set_watch', enabled: rawEnabled });
      watchEnabled = rawEnabled;
      return watchEnabled;
    }),
  );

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
    if (isPlainObject(rawOptions)) {
      const rawLimit = rawOptions.limit;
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
    if (!isPlainObject(rawOptions)) {
      throw new Error('Invalid export options.');
    }
    if (rawOptions.format !== 'json' && rawOptions.format !== 'csv') {
      throw new Error(
        `Invalid export format: "${String(rawOptions.format)}". Expected "json" or "csv".`,
      );
    }
    const format = rawOptions.format;
    const filters = sanitizeQueryFilters(rawOptions.filters);
    let explicitMetric: MetricName | undefined;
    let metric: MetricName = 'sessions_per_day';
    if (rawOptions.metric !== undefined) {
      if (typeof rawOptions.metric !== 'string' || !isValidMetricName(rawOptions.metric)) {
        throw new Error(`Unknown metric: "${String(rawOptions.metric)}".`);
      }
      explicitMetric = rawOptions.metric;
      metric = rawOptions.metric;
    }
    let view: 'byModel' | 'byDay' | undefined;
    if (rawOptions.view !== undefined) {
      if (rawOptions.view !== 'byModel' && rawOptions.view !== 'byDay') {
        throw new Error(`Invalid export view: "${String(rawOptions.view)}".`);
      }
      if (format !== 'csv' || metric !== 'token_usage_and_cost') {
        throw new Error(
          'Export view is only supported when format is "csv" and metric is "token_usage_and_cost".',
        );
      }
      view = rawOptions.view;
    }

    const win = options.getMainWindow();
    const defaultName =
      format === 'csv'
        ? `turnstile-${metric}.csv`
        : explicitMetric
          ? `turnstile-${explicitMetric}.json`
          : 'turnstile-metrics.json';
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
        ? exportMetricsCsv(engine, metric, filters, view ? { view } : undefined)
        : exportMetricsJson(engine, filters, explicitMetric);

    await writeFileAtomicSecure(result.filePath, content);
    return { saved: true, path: result.filePath };
  });

  return {
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      if (worker) {
        intentionalKills.add(worker);
        worker.kill();
        worker = null;
      }
      intentionalKills.clear();
      isScanning = false;
      store.cancelRunningScanRuns();
      removeAllHandlers();
      store.close();
    },
    async disposeAsync(): Promise<void> {
      if (disposed) {
        return;
      }
      disposed = true;
      removeAllHandlers();
      try {
        await lifecycleQueue.catch(() => undefined);
        await killWorkerAndWait();
      } finally {
        intentionalKills.clear();
        isScanning = false;
        store.cancelRunningScanRuns();
        store.close();
      }
    },
  };
}
