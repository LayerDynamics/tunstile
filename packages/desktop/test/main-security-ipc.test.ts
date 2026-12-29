import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AdapterRegistry,
  CodexAdapter,
  IndexStore,
  ScanOrchestrator,
  getDefaultDbPath,
} from '@turnstile/core';
import { IPC_CHANNELS } from '../src/shared/ipc-types.js';

type Handler = (event: unknown, ...args: unknown[]) => unknown;

interface MockWorker extends EventEmitter {
  postMessage: ReturnType<typeof vi.fn>;
  kill: ReturnType<typeof vi.fn>;
  pid?: number;
}

const electronMocks = vi.hoisted(() => {
  const handlers = new Map<string, Handler>();
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const workers: MockWorker[] = [];
  let autoExitOnKill = true;
  let nextWorkerPid: number | undefined = undefined;

  let onHeadersReceivedCb:
    | ((
        details: { responseHeaders?: Record<string, string | string[]> },
        callback: (res: { responseHeaders: Record<string, string | string[]> }) => void,
      ) => void)
    | null = null;
  let onBeforeRequestCb:
    | ((details: { url: string }, callback: (res: { cancel: boolean }) => void) => void)
    | null = null;
  let permissionRequestCb:
    | ((webContents: unknown, permission: string, callback: (granted: boolean) => void) => void)
    | null = null;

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
      if (nextWorkerPid !== undefined) {
        w.pid = nextWorkerPid;
      }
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
        onHeadersReceived: vi.fn((cb) => {
          onHeadersReceivedCb = cb;
        }),
        onBeforeRequest: vi.fn((cb) => {
          onBeforeRequestCb = cb;
        }),
      },
      setPermissionRequestHandler: vi.fn((cb) => {
        permissionRequestCb = cb;
      }),
    },
  };

  const createdWindows: Array<{
    options: Electron.BrowserWindowConstructorOptions;
    windowOpenHandler: (() => { action: string }) | null;
    willNavigateCb: ((event: { preventDefault: () => void }, targetUrl: string) => void) | null;
    loadURL: ReturnType<typeof vi.fn>;
    loadFile: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
  }> = [];

  const BrowserWindow = vi.fn((opts: Electron.BrowserWindowConstructorOptions) => {
    const winRecord = {
      options: opts,
      windowOpenHandler: null as (() => { action: string }) | null,
      willNavigateCb: null as
        | ((event: { preventDefault: () => void }, targetUrl: string) => void)
        | null,
      loadURL: vi.fn(async () => undefined),
      loadFile: vi.fn(async () => undefined),
      on: vi.fn(),
    };
    createdWindows.push(winRecord);
    return {
      webContents: {
        setWindowOpenHandler: (handler: () => { action: string }) => {
          winRecord.windowOpenHandler = handler;
        },
        on: (eventName: string, cb: (event: { preventDefault: () => void }, url: string) => void) => {
          if (eventName === 'will-navigate') {
            winRecord.willNavigateCb = cb;
          }
        },
      },
      loadURL: winRecord.loadURL,
      loadFile: winRecord.loadFile,
      on: winRecord.on,
    };
  });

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
    createdWindows,
    getSecurityCallbacks: () => ({
      onHeadersReceivedCb,
      onBeforeRequestCb,
      permissionRequestCb,
    }),
    setAutoExitOnKill(val: boolean) {
      autoExitOnKill = val;
    },
    setNextWorkerPid(pid: number | undefined) {
      nextWorkerPid = pid;
    },
    reset() {
      handlers.clear();
      sent.length = 0;
      workers.length = 0;
      createdWindows.length = 0;
      autoExitOnKill = true;
      nextWorkerPid = undefined;
      onHeadersReceivedCb = null;
      onBeforeRequestCb = null;
      permissionRequestCb = null;
      dialog.showOpenDialog.mockReset().mockResolvedValue({ canceled: true, filePaths: [] });
      dialog.showSaveDialog.mockReset().mockResolvedValue({ canceled: true, filePath: undefined });
      ipcMain.handle.mockClear();
      ipcMain.removeHandler.mockClear();
      utilityProcess.fork.mockClear();
      session.defaultSession.webRequest.onHeadersReceived.mockClear();
      session.defaultSession.webRequest.onBeforeRequest.mockClear();
      session.defaultSession.setPermissionRequestHandler.mockClear();
      BrowserWindow.mockClear();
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

import {
  CSP_HEADER,
  DEV_CSP_HEADER,
  createWindow,
  installSecurityPolicies,
  isAllowedNavigationUrl,
  isAllowedRequestUrl,
} from '../src/main/index.js';
import { registerIpcHandlers, type IpcController } from '../src/main/ipc.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FIXTURE_DIR = path.resolve(__dirname, '../../../fixtures/codex-sample');
const ENTRY_HTML = path.resolve(__dirname, '../dist/renderer/index.html');
const RENDERER_DIR = path.resolve(__dirname, '../dist/renderer');

describe('main/index security policies', () => {
  beforeEach(() => {
    electronMocks.reset();
  });

  it('defines strict production and dev CSP headers', () => {
    expect(CSP_HEADER).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'",
    );
    expect(DEV_CSP_HEADER).toContain("ws://localhost:5173");
    expect(DEV_CSP_HEADER).toContain("'unsafe-inline'");
  });

  it('enforces isAllowedRequestUrl with rendererDir containment and strict data: URLs', () => {
    expect(isAllowedRequestUrl('file:///Applications/Turnstile.app/index.html', false)).toBe(true);
    expect(isAllowedRequestUrl('devtools://devtools/bundled/inspector.html', false)).toBe(true);
    expect(isAllowedRequestUrl('data:image/png;base64,AAAA', false)).toBe(true);
    expect(isAllowedRequestUrl('data:text/html,<script>alert(1)</script>', false)).toBe(false);

    // Scoped to rendererDir
    const assetUrl = pathToFileURL(path.join(RENDERER_DIR, 'assets/app.js')).href;
    expect(isAllowedRequestUrl(assetUrl, false, RENDERER_DIR)).toBe(true);
    expect(isAllowedRequestUrl('file:///etc/passwd', false, RENDERER_DIR)).toBe(false);
    expect(
      isAllowedRequestUrl(
        `${pathToFileURL(RENDERER_DIR).href}/%2e%2e/%2e%2e/secret.json`,
        false,
        RENDERER_DIR,
      ),
    ).toBe(false);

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
    expect(isAllowedRequestUrl('http://localhost:5173@evil.com/', true)).toBe(false);
    expect(isAllowedRequestUrl('https://example.com/', true)).toBe(false);
    expect(isAllowedRequestUrl('http://127.0.0.1:5173/', true)).toBe(false);
  });

  it('enforces isAllowedNavigationUrl strictly', () => {
    const entryUrl = pathToFileURL(ENTRY_HTML).href;
    expect(isAllowedNavigationUrl(entryUrl, false, ENTRY_HTML)).toBe(true);
    expect(isAllowedNavigationUrl(`${entryUrl}#overview`, false, ENTRY_HTML)).toBe(true);
    expect(isAllowedNavigationUrl(`${entryUrl}?tab=eval`, false, ENTRY_HTML)).toBe(true);

    // Block arbitrary file://, data:, javascript:, and remote URLs
    expect(isAllowedNavigationUrl('file:///etc/passwd', false, ENTRY_HTML)).toBe(false);
    expect(isAllowedNavigationUrl('file:///etc/passwd', false)).toBe(false);
    expect(isAllowedNavigationUrl('data:text/html,<script>alert(1)</script>', false, ENTRY_HTML)).toBe(
      false,
    );
    expect(isAllowedNavigationUrl('javascript:alert(1)', false, ENTRY_HTML)).toBe(false);
    expect(isAllowedNavigationUrl('http://localhost:5173/', false, ENTRY_HTML)).toBe(false);
    expect(isAllowedNavigationUrl('http://localhost:5173/', true, ENTRY_HTML)).toBe(true);
    expect(isAllowedNavigationUrl('http://localhost:5173@evil.com/', true, ENTRY_HTML)).toBe(false);
  });

  it('installSecurityPolicies strips lowercase CSP header, scopes requests, and denies permissions', () => {
    delete process.env.VITE_DEV_SERVER_URL;
    installSecurityPolicies();

    const { onHeadersReceivedCb, onBeforeRequestCb, permissionRequestCb } =
      electronMocks.getSecurityCallbacks();
    expect(onHeadersReceivedCb).toBeTruthy();
    expect(onBeforeRequestCb).toBeTruthy();
    expect(permissionRequestCb).toBeTruthy();

    let updatedHeaders: Record<string, string | string[]> | null = null;
    onHeadersReceivedCb!(
      {
        responseHeaders: {
          'content-security-policy': ["default-src *"],
          'X-Test': ['1'],
        },
      },
      (res) => {
        updatedHeaders = res.responseHeaders;
      },
    );
    expect(updatedHeaders).toEqual({
      'X-Test': ['1'],
      'Content-Security-Policy': [CSP_HEADER],
    });

    const cancelResults: boolean[] = [];
    const expectedRendererAsset = path.resolve(__dirname, '../src/renderer/index.html');
    onBeforeRequestCb!({ url: 'file:///etc/passwd' }, (res) => cancelResults.push(res.cancel));
    onBeforeRequestCb!({ url: 'data:text/html,hi' }, (res) => cancelResults.push(res.cancel));
    onBeforeRequestCb!({ url: pathToFileURL(expectedRendererAsset).href }, (res) =>
      cancelResults.push(res.cancel),
    );
    expect(cancelResults).toEqual([true, true, false]);

    let permGranted: boolean | null = null;
    permissionRequestCb!({}, 'camera', (granted) => {
      permGranted = granted;
    });
    expect(permGranted).toBe(false);
  });

  it('createWindow hardens webPreferences, denies window.open, and blocks unsafe navigations', () => {
    delete process.env.VITE_DEV_SERVER_URL;
    createWindow();
    expect(electronMocks.createdWindows).toHaveLength(1);
    const win = electronMocks.createdWindows[0]!;
    expect(win.options.webPreferences).toMatchObject({
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    });
    expect(win.windowOpenHandler!()).toEqual({ action: 'deny' });

    const preventedData = { preventDefault: vi.fn() };
    win.willNavigateCb!(preventedData, 'data:text/html,<script>alert(1)</script>');
    expect(preventedData.preventDefault).toHaveBeenCalledTimes(1);

    const preventedFile = { preventDefault: vi.fn() };
    win.willNavigateCb!(preventedFile, 'file:///etc/passwd');
    expect(preventedFile.preventDefault).toHaveBeenCalledTimes(1);

    const allowedEntry = { preventDefault: vi.fn() };
    const loadedEntryPath = win.loadFile.mock.calls[0]![0] as string;
    win.willNavigateCb!(allowedEntry, pathToFileURL(loadedEntryPath).href);
    expect(allowedEntry.preventDefault).not.toHaveBeenCalled();
  });

  it('installSecurityPolicies uses DEV_CSP_HEADER in dev mode', async () => {
    const prev = process.env.VITE_DEV_SERVER_URL;
    process.env.VITE_DEV_SERVER_URL = 'http://localhost:5173';
    try {
      vi.resetModules();
      electronMocks.reset();
      const freshMain = await import('../src/main/index.js');
      freshMain.installSecurityPolicies();
      const { onHeadersReceivedCb } = electronMocks.getSecurityCallbacks();
      let hdrs: Record<string, string | string[]> | null = null;
      onHeadersReceivedCb!(
        { responseHeaders: { 'Content-Security-Policy': ['bad'] } },
        (res) => {
          hdrs = res.responseHeaders;
        },
      );
      expect(hdrs).toEqual({
        'Content-Security-Policy': [freshMain.DEV_CSP_HEADER],
      });
    } finally {
      if (prev === undefined) {
        delete process.env.VITE_DEV_SERVER_URL;
      } else {
        process.env.VITE_DEV_SERVER_URL = prev;
      }
    }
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
    return (await handler(
      { senderFrame: { url: pathToFileURL(ENTRY_HTML).href } },
      ...args,
    )) as T;
  };

  const invokeWithEvent = async <T = unknown>(
    event: unknown,
    channel: string,
    ...args: unknown[]
  ): Promise<T> => {
    const handler = electronMocks.handlers.get(channel);
    if (!handler) {
      throw new Error(`Missing handler for ${channel}`);
    }
    return (await handler(event, ...args)) as T;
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
      entryHtmlPath: ENTRY_HTML,
      isDevMode: false,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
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

  it('rejects missing, empty, subframe, and untrusted senderFrame URLs and allows trusted entry URL', async () => {
    await expect(invokeWithEvent({}, IPC_CHANNELS.ROOTS_LIST)).rejects.toThrow(
      /Untrusted IPC sender URL/,
    );
    await expect(
      invokeWithEvent({ senderFrame: { url: '' } }, IPC_CHANNELS.ROOTS_LIST),
    ).rejects.toThrow(/Untrusted IPC sender URL/);
    await expect(
      invokeWithEvent(
        {
          senderFrame: { url: pathToFileURL(ENTRY_HTML).href },
          sender: { mainFrame: {} },
        },
        IPC_CHANNELS.ROOTS_LIST,
      ),
    ).rejects.toThrow(/Untrusted IPC sender frame/);
    await expect(
      invokeWithEvent(
        { senderFrame: { url: 'https://evil.example/payload.html' } },
        IPC_CHANNELS.ROOTS_LIST,
      ),
    ).rejects.toThrow(/Untrusted IPC sender URL/);

    const list = await invokeWithEvent<unknown[]>(
      { senderFrame: { url: pathToFileURL(ENTRY_HTML).href } },
      IPC_CHANNELS.ROOTS_LIST,
    );
    expect(list).toEqual([]);
  });

  it('manages roots: add, validation, list, pickFolder, discover', async () => {
    await expect(invoke(IPC_CHANNELS.ROOTS_ADD, '')).rejects.toThrow(/non-empty/);
    await expect(invoke(IPC_CHANNELS.ROOTS_ADD, path.join(tmpDir, 'missing'))).rejects.toThrow(
      /not found/,
    );
    const plainFile = path.join(tmpDir, 'not-a-dir.txt');
    fs.writeFileSync(plainFile, 'x', 'utf8');
    await expect(invoke(IPC_CHANNELS.ROOTS_ADD, plainFile)).rejects.toThrow(/not a directory/);

    await expect(invoke(IPC_CHANNELS.ROOTS_DISCOVER, '/')).rejects.toThrow(/filesystem root/);
    await expect(invoke(IPC_CHANNELS.ROOTS_DISCOVER, path.join(tmpDir, 'missing'))).rejects.toThrow(
      /not found/,
    );
    await expect(invoke(IPC_CHANNELS.ROOTS_DISCOVER, plainFile)).rejects.toThrow(/not a directory/);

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

  it('tracks SCAN_STATE, avoids forking on WATCH_SET(false), and validates SCAN_START/WATCH_SET', async () => {
    expect(await invoke(IPC_CHANNELS.SCAN_STATE)).toEqual({
      isScanning: false,
      watchEnabled: false,
    });

    // Disabling watch when no worker exists must NOT fork a UtilityProcess.
    expect(await invoke(IPC_CHANNELS.WATCH_SET, false)).toBe(false);
    expect(electronMocks.utilityProcess.fork).not.toHaveBeenCalled();

    // Strict boolean/option validation
    await expect(invoke(IPC_CHANNELS.WATCH_SET, 'false')).rejects.toThrow(/boolean/);
    await expect(invoke(IPC_CHANNELS.SCAN_START, 'bad')).rejects.toThrow(/Invalid scan options/);
    await expect(invoke(IPC_CHANNELS.SCAN_START, { full: 'false' })).rejects.toThrow(/boolean/);
    await expect(invoke(IPC_CHANNELS.SCAN_START, { rootId: '1' })).rejects.toThrow(/Invalid rootId/);
    await expect(invoke(IPC_CHANNELS.SCAN_START, { rootId: -1 })).rejects.toThrow(/Invalid rootId/);

    const added = await invoke<{ id: number; path: string }>(IPC_CHANNELS.ROOTS_ADD, FIXTURE_DIR);

    await invoke(IPC_CHANNELS.SCAN_START, { rootId: added.id, full: true });
    expect(electronMocks.workers).toHaveLength(1);
    expect(await invoke(IPC_CHANNELS.SCAN_STATE)).toEqual({
      isScanning: true,
      watchEnabled: false,
    });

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
    expect(await invoke(IPC_CHANNELS.SCAN_STATE)).toEqual({
      isScanning: true,
      watchEnabled: true,
    });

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
    expect(await invoke(IPC_CHANNELS.SCAN_STATE)).toEqual({
      isScanning: false,
      watchEnabled: true,
    });
    worker.emit('message', {
      type: 'scan_complete',
      reports: [],
    });
    worker.emit('exit', 137);

    expect(await invoke(IPC_CHANNELS.SCAN_STATE)).toEqual({
      isScanning: false,
      watchEnabled: false,
    });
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

  it('checks rootId existence before killing worker and restarts watch on valid remove', async () => {
    const secondRoot = path.join(tmpDir, 'second-root');
    fs.mkdirSync(secondRoot, { recursive: true });
    const r1 = await invoke<{ id: number }>(IPC_CHANNELS.ROOTS_ADD, FIXTURE_DIR);
    await invoke<{ id: number }>(IPC_CHANNELS.ROOTS_ADD, secondRoot);

    await invoke(IPC_CHANNELS.WATCH_SET, true);
    const w1 = electronMocks.workers[0]!;
    await invoke(IPC_CHANNELS.SCAN_START, { rootId: r1.id });

    // Unknown rootId must throw WITHOUT killing active worker.
    await expect(invoke(IPC_CHANNELS.ROOTS_REMOVE, 9999)).rejects.toThrow(/Unknown rootId/);
    expect(w1.kill).not.toHaveBeenCalled();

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

  it('escalates to SIGKILL and refuses purgeAll if worker never exits', async () => {
    vi.useFakeTimers();
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      await invoke(IPC_CHANNELS.ROOTS_ADD, FIXTURE_DIR);
      electronMocks.setNextWorkerPid(424242);
      electronMocks.setAutoExitOnKill(false);
      await invoke(IPC_CHANNELS.WATCH_SET, true);
      const w = electronMocks.workers[0]!;

      const purgePromise = invoke(IPC_CHANNELS.ROOTS_PURGE_ALL);
      const expectation = expect(purgePromise).rejects.toThrow(/did not exit/);

      await vi.advanceTimersByTimeAsync(3000);
      expect(killSpy).toHaveBeenCalledWith(424242, 'SIGKILL');
      await vi.advanceTimersByTimeAsync(1500);
      await expectation;

      // No listener leak on exit event from timed-out waits.
      expect(w.listenerCount('exit')).toBe(1);
      // Root must NOT have been purged.
      expect(await invoke<unknown[]>(IPC_CHANNELS.ROOTS_LIST)).toHaveLength(1);

      // Now allow clean exit so afterEach dispose succeeds.
      w.emit('exit', 0);
    } finally {
      killSpy.mockRestore();
    }
  });

  it('disposeAsync removes handlers immediately, drains lifecycleQueue, and waits for worker exit before closing store', async () => {
    await invoke(IPC_CHANNELS.ROOTS_ADD, FIXTURE_DIR);
    electronMocks.setAutoExitOnKill(false);
    await invoke(IPC_CHANNELS.WATCH_SET, true);
    const w = electronMocks.workers[0]!;

    let resolved = false;
    const disposePromise = controller.disposeAsync().then(() => {
      resolved = true;
    });
    expect(electronMocks.ipcMain.removeHandler).toHaveBeenCalled();
    await Promise.resolve();
    await Promise.resolve();
    expect(w.kill).toHaveBeenCalledTimes(1);
    expect(resolved).toBe(false);

    w.emit('exit', 0);
    await disposePromise;
    expect(resolved).toBe(true);
  });

  it('validates ISO date filters, outcomes, and saves atomic 0o600 symlink-safe exports', async () => {
    const store = new IndexStore(getDefaultDbPath());
    const registry = new AdapterRegistry();
    registry.register(new CodexAdapter());
    const orchestrator = new ScanOrchestrator(store, registry);
    await orchestrator.scanRoot(FIXTURE_DIR);
    store.close();

    // Invalid dates & ranges rejected (matching CLI)
    await expect(
      invoke(IPC_CHANNELS.METRICS_OVERVIEW, { since: 'not-a-date' }),
    ).rejects.toThrow(/Invalid since/);
    await expect(
      invoke(IPC_CHANNELS.METRICS_OVERVIEW, { since: '2026-02-31' }),
    ).rejects.toThrow(/Invalid since/);
    await expect(
      invoke(IPC_CHANNELS.METRICS_OVERVIEW, { since: '2026-12-29', until: '2026-12-28' }),
    ).rejects.toThrow(/since must be earlier than or equal to until/);
    await expect(
      invoke(IPC_CHANNELS.METRICS_SESSIONS, { outcome: 'bogus' }),
    ).rejects.toThrow(/Invalid outcome/);
    await expect(
      invoke(IPC_CHANNELS.METRICS_OVERVIEW, { rootId: -5 }),
    ).rejects.toThrow(/Invalid rootId/);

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

    // Export JSON overwriting pre-existing 0o644 file atomically tightens permissions to 0o600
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

    // Refuse symlink target
    if (process.platform !== 'win32') {
      const target = path.join(tmpDir, 'real-target.json');
      const link = path.join(tmpDir, 'link-target.json');
      fs.writeFileSync(target, 'keep', 'utf8');
      fs.symlinkSync(target, link);
      electronMocks.dialog.showSaveDialog.mockResolvedValueOnce({
        canceled: false,
        filePath: link,
      });
      await expect(
        invoke(IPC_CHANNELS.EXPORT_SAVE, { format: 'json' }),
      ).rejects.toThrow(/symlink/);
      expect(fs.readFileSync(target, 'utf8')).toBe('keep');
    }

    // Invalid export format / unknown CSV metric / invalid view rejected
    await expect(invoke(IPC_CHANNELS.EXPORT_SAVE, { format: 'xml' })).rejects.toThrow(
      /Invalid export format/,
    );
    await expect(
      invoke(IPC_CHANNELS.EXPORT_SAVE, { format: 'csv', metric: 'bogus_metric' }),
    ).rejects.toThrow(/Unknown metric/);
    await expect(
      invoke(IPC_CHANNELS.EXPORT_SAVE, {
        format: 'csv',
        metric: 'token_usage_and_cost',
        view: 'invalid',
      }),
    ).rejects.toThrow(/Invalid export view/);

    // Export CSV with view=byDay and 0o600
    const csvOut = path.join(tmpDir, 'out.csv');
    electronMocks.dialog.showSaveDialog.mockResolvedValueOnce({
      canceled: false,
      filePath: csvOut,
    });
    const csvRes = await invoke<{ saved: boolean; path?: string }>(IPC_CHANNELS.EXPORT_SAVE, {
      format: 'csv',
      metric: 'token_usage_and_cost',
      view: 'byDay',
    });
    expect(csvRes).toEqual({ saved: true, path: csvOut });
    expect(fs.readFileSync(csvOut, 'utf8')).toContain('day,tokensIn,tokensOut,costUsd');
    if (process.platform !== 'win32') {
      expect(fs.statSync(csvOut).mode & 0o777).toBe(0o600);
    }
  });
});
