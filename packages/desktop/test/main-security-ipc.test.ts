import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AdapterRegistry,
  CodexAdapter,
  IndexStore,
  ScanOrchestrator,
  getDefaultDbPath,
} from '@turnstile/core';
import { IPC_CHANNELS } from '../src/shared/ipc-types.js';

type Handler = (_event: unknown, ...args: unknown[]) => unknown;

interface MockWorker extends EventEmitter {
  postMessage: ReturnType<typeof vi.fn>;
  kill: ReturnType<typeof vi.fn>;
}

const electronMocks = vi.hoisted(() => {
  const handlers = new Map<string, Handler>();
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const workers: MockWorker[] = [];
  let autoExitOnKill = true;

  const dialog = {
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] as string[] })),
    showSaveDialog: vi.fn(async () => ({ canceled: true, filePath: undefined as string | undefined })),
  };

  const ipcMain = {
    handle: vi.fn((channel: string, fn: Handler) => {
      handlers.set(channel, fn);
    }),
    removeHandler: vi.fn((channel: string) => {
      handlers.delete(channel);
    }),
  };

  const utilityProcess = {
    fork: vi.fn(() => {
      const w = new EventEmitter() as MockWorker;
      w.postMessage = vi.fn();
      w.kill = vi.fn(() => {
        if (autoExitOnKill) {
          queueMicrotask(() => w.emit('exit', 0));
        }
        return true;
      });
      workers.push(w);
      return w;
    }),
  };

  const app = {
    whenReady: vi.fn(() => new Promise(() => {})),
    on: vi.fn(),
    quit: vi.fn(),
  };

  const session = {
    defaultSession: {
      webRequest: {
        onHeadersReceived: vi.fn(),
        onBeforeRequest: vi.fn(),
      },
    },
  };

  const BrowserWindow = vi.fn();

  return {
    handlers,
    sent,
    workers,
    dialog,
    ipcMain,
    utilityProcess,
    app,
    session,
    BrowserWindow,
    setAutoExitOnKill(val: boolean) {
      autoExitOnKill = val;
    },
    reset() {
      handlers.clear();
      sent.length = 0;
      workers.length = 0;
      autoExitOnKill = true;
      dialog.showOpenDialog.mockReset().mockResolvedValue({ canceled: true, filePaths: [] });
      dialog.showSaveDialog.mockReset().mockResolvedValue({ canceled: true, filePath: undefined });
      ipcMain.handle.mockClear();
      ipcMain.removeHandler.mockClear();
      utilityProcess.fork.mockClear();
    },
  };
});

vi.mock('electron', () => ({
  app: electronMocks.app,
  BrowserWindow: electronMocks.BrowserWindow,
  dialog: electronMocks.dialog,
  ipcMain: electronMocks.ipcMain,
  session: electronMocks.session,
  utilityProcess: electronMocks.utilityProcess,
}));

import { CSP_HEADER, isAllowedRequestUrl } from '../src/main/index.js';
import { registerIpcHandlers, type IpcController } from '../src/main/ipc.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FIXTURE_DIR = path.resolve(__dirname, '../../../fixtures/codex-sample');

describe('main/index security policies', () => {
  it('defines strict local-only CSP header', () => {
    expect(CSP_HEADER).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'",
    );
  });

  it('enforces isAllowedRequestUrl in production and dev modes', () => {
    expect(isAllowedRequestUrl('file:///Applications/Turnstile.app/index.html', false)).toBe(true);
    expect(isAllowedRequestUrl('devtools://devtools/bundled/inspector.html', false)).toBe(true);
    expect(isAllowedRequestUrl('data:image/png;base64,AAAA', false)).toBe(true);

    // Blocked in production
    expect(isAllowedRequestUrl('http://localhost:5173/', false)).toBe(false);
    expect(isAllowedRequestUrl('https://example.com/', false)).toBe(false);
    expect(isAllowedRequestUrl('http://127.0.0.1:5173/', false)).toBe(false);
    expect(isAllowedRequestUrl('ws://localhost:5173/', false)).toBe(false);
    expect(isAllowedRequestUrl('javascript:alert(1)', false)).toBe(false);

    // Allowed localhost dev server (HTTP + HMR WS) only in dev mode
    expect(isAllowedRequestUrl('http://localhost:5173/', true)).toBe(true);
    expect(isAllowedRequestUrl('http://localhost:5173/assets/main.js', true)).toBe(true);
    expect(isAllowedRequestUrl('ws://localhost:5173/', true)).toBe(true);
    expect(isAllowedRequestUrl('https://example.com/', true)).toBe(false);
    expect(isAllowedRequestUrl('http://127.0.0.1:5173/', true)).toBe(false);
  });
});

describe('main/ipc handlers', () => {
  let tmpDir: string;
  let originalDataDir: string | undefined;
  let controller: IpcController;

  const invoke = async <T = unknown>(channel: string, ...args: unknown[]): Promise<T> => {
    const handler = electronMocks.handlers.get(channel);
    if (!handler) {
      throw new Error(`Missing handler for ${channel}`);
    }
    return (await handler({}, ...args)) as T;
  };

  beforeEach(() => {
    electronMocks.reset();
    originalDataDir = process.env.TURNSTILE_DATA_DIR;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnstile-ipc-test-'));
    process.env.TURNSTILE_DATA_DIR = tmpDir;

    const fakeWin = {
      isDestroyed: () => false,
      webContents: {
        send: (channel: string, payload: unknown) => {
          electronMocks.sent.push({ channel, payload });
        },
      },
    };

    controller = registerIpcHandlers({
      workerPath: '/fake/scan-worker.js',
      getMainWindow: () => fakeWin as unknown as Electron.BrowserWindow,
    });
  });

  afterEach(() => {
    controller.dispose();
    if (originalDataDir === undefined) {
      delete process.env.TURNSTILE_DATA_DIR;
    } else {
      process.env.TURNSTILE_DATA_DIR = originalDataDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('registers all IPC channels and removes them on dispose', () => {
    const registered = Array.from(electronMocks.handlers.keys()).sort();
    const handleChannels = Object.values(IPC_CHANNELS)
      .filter(
        (ch) =>
          ch !== IPC_CHANNELS.SCAN_PROGRESS &&
          ch !== IPC_CHANNELS.SCAN_COMPLETE &&
          ch !== IPC_CHANNELS.WATCH_UPDATE,
      )
      .sort();
    expect(registered).toEqual(handleChannels);
  });

  it('manages roots: add, validation, list, pickFolder, discover', async () => {
    await expect(invoke(IPC_CHANNELS.ROOTS_ADD, '')).rejects.toThrow(/non-empty/);
    await expect(invoke(IPC_CHANNELS.ROOTS_ADD, path.join(tmpDir, 'missing'))).rejects.toThrow(
      /not found/,
    );
    const plainFile = path.join(tmpDir, 'not-a-dir.txt');
    fs.writeFileSync(plainFile, 'x', 'utf8');
    await expect(invoke(IPC_CHANNELS.ROOTS_ADD, plainFile)).rejects.toThrow(/not a directory/);

    const added = await invoke<{ id: number; path: string; providerId: string }>(
      IPC_CHANNELS.ROOTS_ADD,
      FIXTURE_DIR,
    );
    expect(added.providerId).toBe('codex');
    expect(added.path).toBe(fs.realpathSync(FIXTURE_DIR));

    const list = await invoke<Array<{ id: number }>>(IPC_CHANNELS.ROOTS_LIST);
    expect(list).toHaveLength(1);

    electronMocks.dialog.showOpenDialog.mockResolvedValueOnce({
      canceled: false,
      filePaths: [FIXTURE_DIR],
    });
    expect(await invoke<string | null>(IPC_CHANNELS.ROOTS_PICK_FOLDER)).toBe(FIXTURE_DIR);
    electronMocks.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
    expect(await invoke<string | null>(IPC_CHANNELS.ROOTS_PICK_FOLDER)).toBeNull();

    const searchRoot = path.join(tmpDir, 'projects');
    fs.mkdirSync(path.join(searchRoot, 'alpha', '.codex'), { recursive: true });
    const discovered = await invoke<string[]>(IPC_CHANNELS.ROOTS_DISCOVER, searchRoot);
    expect(discovered).toEqual([path.join(fs.realpathSync(searchRoot), 'alpha', '.codex')]);
  });

  it('forwards scan/watch commands and broadcasts progress, complete, errors, and unexpected exit', async () => {
    const added = await invoke<{ id: number; path: string }>(IPC_CHANNELS.ROOTS_ADD, FIXTURE_DIR);

    await invoke(IPC_CHANNELS.SCAN_START, { rootId: added.id, full: true });
    expect(electronMocks.workers).toHaveLength(1);
    const worker = electronMocks.workers[0]!;
    expect(worker.postMessage).toHaveBeenCalledWith({
      type: 'scan_root',
      rootPath: added.path,
      full: true,
    });

    await invoke(IPC_CHANNELS.SCAN_START, {});
    expect(worker.postMessage).toHaveBeenCalledWith({ type: 'scan_all' });

    await invoke(IPC_CHANNELS.SCAN_CANCEL);
    expect(worker.postMessage).toHaveBeenCalledWith({ type: 'cancel_scan' });

    await invoke(IPC_CHANNELS.WATCH_SET, true);
    expect(worker.postMessage).toHaveBeenCalledWith({ type: 'set_watch', enabled: true });

    worker.emit('message', {
      type: 'scan_progress',
      progress: {
        rootId: added.id,
        filesSeen: 2,
        filesParsed: 1,
        filesFallback: 0,
        filesSkipped: 1,
        filesFailed: 0,
        bytesScanned: 100,
        currentFile: 'a.jsonl',
      },
    });
    worker.emit('message', {
      type: 'error',
      context: 'scan',
      message: 'boom',
    });
    worker.emit('message', {
      type: 'scan_complete',
      reports: [],
    });
    worker.emit('exit', 137);

    expect(electronMocks.sent.some((m) => m.channel === IPC_CHANNELS.SCAN_PROGRESS)).toBe(true);
    expect(electronMocks.sent.some((m) => m.channel === IPC_CHANNELS.SCAN_COMPLETE)).toBe(true);
    expect(
      electronMocks.sent.some(
        (m) =>
          m.channel === IPC_CHANNELS.WATCH_UPDATE &&
          (m.payload as { type: string; relPath?: string; message?: string }).type === 'error' &&
          (m.payload as { relPath?: string }).relPath === 'scan' &&
          (m.payload as { message?: string }).message === 'boom',
      ),
    ).toBe(true);
    expect(
      electronMocks.sent.some(
        (m) =>
          m.channel === IPC_CHANNELS.WATCH_UPDATE &&
          (m.payload as { relPath?: string }).relPath === 'worker_exit',
      ),
    ).toBe(true);
  });

  it('kills active worker on remove (restarting watch if roots remain) and before purgeAll', async () => {
    const secondRoot = path.join(tmpDir, 'second-root');
    fs.mkdirSync(secondRoot, { recursive: true });
    const r1 = await invoke<{ id: number }>(IPC_CHANNELS.ROOTS_ADD, FIXTURE_DIR);
    await invoke<{ id: number }>(IPC_CHANNELS.ROOTS_ADD, secondRoot);

    await invoke(IPC_CHANNELS.WATCH_SET, true);
    const w1 = electronMocks.workers[0]!;
    await invoke(IPC_CHANNELS.SCAN_START, { rootId: r1.id });

    await invoke(IPC_CHANNELS.ROOTS_REMOVE, r1.id);
    expect(w1.kill).toHaveBeenCalledTimes(1);
    expect(await invoke<unknown[]>(IPC_CHANNELS.ROOTS_LIST)).toHaveLength(1);
    expect(electronMocks.sent.some((m) => m.channel === IPC_CHANNELS.SCAN_COMPLETE)).toBe(true);
    // Watch restarted on a new worker because secondRoot remains.
    expect(electronMocks.workers).toHaveLength(2);
    const w2 = electronMocks.workers[1]!;
    expect(w2.postMessage).toHaveBeenCalledWith({ type: 'set_watch', enabled: true });

    await expect(invoke(IPC_CHANNELS.ROOTS_REMOVE, 0)).rejects.toThrow(/Invalid rootId/);

    await invoke(IPC_CHANNELS.ROOTS_PURGE_ALL);
    expect(w2.kill).toHaveBeenCalledTimes(1);
    expect(await invoke<unknown[]>(IPC_CHANNELS.ROOTS_LIST)).toHaveLength(0);
  });

  it('serves metrics queries, clamps sessionDetail limit, expands YYYY-MM-DD, and saves 0o600 exports', async () => {
    // Populate DB via real ScanOrchestrator using the same TURNSTILE_DATA_DIR
    const store = new IndexStore(getDefaultDbPath());
    const registry = new AdapterRegistry();
    registry.register(new CodexAdapter());
    const orchestrator = new ScanOrchestrator(store, registry);
    await orchestrator.scanRoot(FIXTURE_DIR);
    store.close();

    const overview = await invoke<{ outcomeRates: { total: number } }>(
      IPC_CHANNELS.METRICS_OVERVIEW,
      { since: '2026-12-28', until: '2026-12-28' },
    );
    expect(overview.outcomeRates.total).toBe(2);

    const evaluation = await invoke<{ toolCalls: { total: number } }>(
      IPC_CHANNELS.METRICS_EVALUATION,
      { providerId: 'codex' },
    );
    expect(evaluation.toolCalls.total).toBe(4);

    const sessions = await invoke<{ rows: Array<{ id: string }>; total: number }>(
      IPC_CHANNELS.METRICS_SESSIONS,
      { outcome: 'completed', limit: 10, offset: 0 },
    );
    expect(sessions.total).toBe(1);
    const sessId = sessions.rows[0]!.id;

    const detail = await invoke<{
      events: unknown[];
      totals: { events: number; truncated: boolean };
    }>(IPC_CHANNELS.METRICS_SESSION_DETAIL, sessId, { limit: 1 });
    expect(detail.events).toHaveLength(1);
    expect(detail.totals.events).toBeGreaterThan(1);
    expect(detail.totals.truncated).toBe(true);
    expect(await invoke(IPC_CHANNELS.METRICS_SESSION_DETAIL, '')).toBeNull();

    const failures = await invoke<{ rows: unknown[]; total: number }>(
      IPC_CHANNELS.METRICS_PARSE_FAILURES,
      { limit: 50 },
    );
    expect(failures.total).toBe(0);

    const workspaces = await invoke<Array<{ path: string }>>(
      IPC_CHANNELS.METRICS_WORKSPACES,
      'codex',
    );
    expect(workspaces.length).toBe(2);

    // Export canceled
    electronMocks.dialog.showSaveDialog.mockResolvedValueOnce({
      canceled: true,
      filePath: undefined,
    });
    expect(await invoke(IPC_CHANNELS.EXPORT_SAVE, { format: 'json' })).toEqual({
      saved: false,
      canceled: true,
    });

    // Export JSON overwriting pre-existing 0o644 file tightens permissions to 0o600
    const jsonOut = path.join(tmpDir, 'out.json');
    fs.writeFileSync(jsonOut, 'stale', { encoding: 'utf8', mode: 0o644 });
    fs.chmodSync(jsonOut, 0o644);
    electronMocks.dialog.showSaveDialog.mockResolvedValueOnce({
      canceled: false,
      filePath: jsonOut,
    });
    const jsonRes = await invoke<{ saved: boolean; path?: string }>(IPC_CHANNELS.EXPORT_SAVE, {
      format: 'json',
      filters: { since: '2026-12-28', until: '2026-12-28' },
    });
    expect(jsonRes).toEqual({ saved: true, path: jsonOut });
    expect(JSON.parse(fs.readFileSync(jsonOut, 'utf8')).metrics.outcome_rates.total).toBe(2);
    if (process.platform !== 'win32') {
      expect(fs.statSync(jsonOut).mode & 0o777).toBe(0o600);
    }

    // Invalid export format / unknown CSV metric rejected
    await expect(invoke(IPC_CHANNELS.EXPORT_SAVE, { format: 'xml' })).rejects.toThrow(
      /Invalid export format/,
    );
    await expect(
      invoke(IPC_CHANNELS.EXPORT_SAVE, { format: 'csv', metric: 'bogus_metric' }),
    ).rejects.toThrow(/Unknown metric/);

    // Export CSV with 0o600
    const csvOut = path.join(tmpDir, 'out.csv');
    electronMocks.dialog.showSaveDialog.mockResolvedValueOnce({
      canceled: false,
      filePath: csvOut,
    });
    const csvRes = await invoke<{ saved: boolean; path?: string }>(IPC_CHANNELS.EXPORT_SAVE, {
      format: 'csv',
      metric: 'files_by_category',
    });
    expect(csvRes).toEqual({ saved: true, path: csvOut });
    expect(fs.readFileSync(csvOut, 'utf8')).toContain('category,fileCount,totalBytes');
    if (process.platform !== 'win32') {
      expect(fs.statSync(csvOut).mode & 0o777).toBe(0o600);
    }
  });
});
