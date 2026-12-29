import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS, type TurnstileApi } from '../src/shared/ipc-types.js';

const electronState = vi.hoisted(() => {
  let exposedKey: string | null = null;
  let exposedApi: TurnstileApi | null = null;
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  const contextBridge = {
    exposeInMainWorld: vi.fn((key: string, api: TurnstileApi) => {
      exposedKey = key;
      exposedApi = api;
    }),
  };

  const ipcRenderer = {
    invoke: vi.fn(async (channel: string, ...args: unknown[]) => ({ channel, args })),
    on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      let set = listeners.get(channel);
      if (!set) {
        set = new Set();
        listeners.set(channel, set);
      }
      set.add(listener);
    }),
    removeListener: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      listeners.get(channel)?.delete(listener);
    }),
  };

  return {
    contextBridge,
    ipcRenderer,
    listeners,
    getExposed() {
      return { exposedKey, exposedApi };
    },
    emit(channel: string, payload: unknown) {
      const fakeEvent = { sender: { id: 1 }, senderFrame: { url: 'file:///app/index.html' } };
      for (const listener of listeners.get(channel) ?? []) {
        listener(fakeEvent, payload);
      }
    },
  };
});

vi.mock('electron', () => ({
  contextBridge: electronState.contextBridge,
  ipcRenderer: electronState.ipcRenderer,
}));

await import('../src/preload/index.js');

describe('preload/window.turnstile bridge', () => {
  beforeEach(() => {
    electronState.ipcRenderer.invoke.mockClear();
    electronState.ipcRenderer.on.mockClear();
    electronState.ipcRenderer.removeListener.mockClear();
  });

  it('exposes only window.turnstile with the exact TurnstileApi surface', () => {
    expect(electronState.contextBridge.exposeInMainWorld).toHaveBeenCalledTimes(1);
    const { exposedKey, exposedApi } = electronState.getExposed();
    expect(exposedKey).toBe('turnstile');
    expect(exposedApi).toBeTruthy();
    expect(Object.keys(exposedApi!).sort()).toEqual([
      'export',
      'metrics',
      'roots',
      'scan',
      'watch',
    ]);
    expect(Object.keys(exposedApi!.roots).sort()).toEqual([
      'add',
      'discover',
      'list',
      'pickFolder',
      'purgeAll',
      'remove',
    ]);
    expect(Object.keys(exposedApi!.scan).sort()).toEqual([
      'cancel',
      'getState',
      'onComplete',
      'onProgress',
      'start',
    ]);
    expect(Object.keys(exposedApi!.watch).sort()).toEqual(['onUpdate', 'set']);
    expect(Object.keys(exposedApi!.metrics).sort()).toEqual([
      'evaluation',
      'overview',
      'parseFailures',
      'sessionDetail',
      'sessions',
      'workspaces',
    ]);
    expect(Object.keys(exposedApi!.export).sort()).toEqual(['save']);
  });

  it('invokes the exact IPC channel for every request method', async () => {
    const api = electronState.getExposed().exposedApi!;

    await api.roots.list();
    expect(electronState.ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.ROOTS_LIST);

    await api.roots.add('/tmp/.codex');
    expect(electronState.ipcRenderer.invoke).toHaveBeenLastCalledWith(
      IPC_CHANNELS.ROOTS_ADD,
      '/tmp/.codex',
    );

    await api.roots.pickFolder();
    expect(electronState.ipcRenderer.invoke).toHaveBeenLastCalledWith(
      IPC_CHANNELS.ROOTS_PICK_FOLDER,
    );

    await api.roots.discover('/tmp');
    expect(electronState.ipcRenderer.invoke).toHaveBeenLastCalledWith(
      IPC_CHANNELS.ROOTS_DISCOVER,
      '/tmp',
    );

    await api.roots.remove(7);
    expect(electronState.ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.ROOTS_REMOVE, 7);

    await api.roots.purgeAll();
    expect(electronState.ipcRenderer.invoke).toHaveBeenLastCalledWith(
      IPC_CHANNELS.ROOTS_PURGE_ALL,
    );

    await api.scan.start({ rootId: 7, full: true });
    expect(electronState.ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.SCAN_START, {
      rootId: 7,
      full: true,
    });

    await api.scan.cancel();
    expect(electronState.ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.SCAN_CANCEL);

    await api.scan.getState();
    expect(electronState.ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.SCAN_STATE);

    await api.watch.set(true);
    expect(electronState.ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.WATCH_SET, true);

    await api.metrics.overview({ providerId: 'codex' });
    expect(electronState.ipcRenderer.invoke).toHaveBeenLastCalledWith(
      IPC_CHANNELS.METRICS_OVERVIEW,
      { providerId: 'codex' },
    );

    await api.metrics.evaluation({ workspaceId: 'w1' });
    expect(electronState.ipcRenderer.invoke).toHaveBeenLastCalledWith(
      IPC_CHANNELS.METRICS_EVALUATION,
      { workspaceId: 'w1' },
    );

    await api.metrics.sessions({ limit: 50, outcome: 'failed' });
    expect(electronState.ipcRenderer.invoke).toHaveBeenLastCalledWith(
      IPC_CHANNELS.METRICS_SESSIONS,
      { limit: 50, outcome: 'failed' },
    );

    await api.metrics.sessionDetail('sess-1', { limit: 100 });
    expect(electronState.ipcRenderer.invoke).toHaveBeenLastCalledWith(
      IPC_CHANNELS.METRICS_SESSION_DETAIL,
      'sess-1',
      { limit: 100 },
    );

    await api.metrics.parseFailures({ rootId: 7, limit: 25 });
    expect(electronState.ipcRenderer.invoke).toHaveBeenLastCalledWith(
      IPC_CHANNELS.METRICS_PARSE_FAILURES,
      { rootId: 7, limit: 25 },
    );

    await api.metrics.workspaces('codex');
    expect(electronState.ipcRenderer.invoke).toHaveBeenLastCalledWith(
      IPC_CHANNELS.METRICS_WORKSPACES,
      'codex',
    );

    await api.export.save({ format: 'csv', metric: 'tool_calls', view: 'byDay' });
    expect(electronState.ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.EXPORT_SAVE, {
      format: 'csv',
      metric: 'tool_calls',
      view: 'byDay',
    });
  });

  it('subscribes, strips IpcRendererEvent, and cleanly unsubscribes push event listeners', () => {
    const api = electronState.getExposed().exposedApi!;

    const onProgress = vi.fn();
    const unsubProgress = api.scan.onProgress(onProgress);
    const progressPayload = { rootId: 1, filesSeen: 3 };
    electronState.emit(IPC_CHANNELS.SCAN_PROGRESS, progressPayload);
    expect(onProgress).toHaveBeenCalledWith(progressPayload);
    expect(onProgress.mock.calls[0]).toHaveLength(1);
    unsubProgress();
    electronState.emit(IPC_CHANNELS.SCAN_PROGRESS, progressPayload);
    expect(onProgress).toHaveBeenCalledTimes(1);

    const onComplete = vi.fn();
    const unsubComplete = api.scan.onComplete(onComplete);
    electronState.emit(IPC_CHANNELS.SCAN_COMPLETE, []);
    expect(onComplete).toHaveBeenCalledWith([]);
    expect(onComplete.mock.calls[0]).toHaveLength(1);
    unsubComplete();
    electronState.emit(IPC_CHANNELS.SCAN_COMPLETE, []);
    expect(onComplete).toHaveBeenCalledTimes(1);

    const onUpdate = vi.fn();
    const unsubUpdate = api.watch.onUpdate(onUpdate);
    const updatePayload = { type: 'file_updated', rootId: 1, relPath: 'a.jsonl' };
    electronState.emit(IPC_CHANNELS.WATCH_UPDATE, updatePayload);
    expect(onUpdate).toHaveBeenCalledWith(updatePayload);
    expect(onUpdate.mock.calls[0]).toHaveLength(1);
    unsubUpdate();
    electronState.emit(IPC_CHANNELS.WATCH_UPDATE, updatePayload);
    expect(onUpdate).toHaveBeenCalledTimes(1);
  });
});
