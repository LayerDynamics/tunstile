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
      for (const listener of listeners.get(channel) ?? []) {
        listener({}, payload);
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

  it('exposes the full TurnstileApi on window.turnstile', () => {
    const { exposedKey, exposedApi } = electronState.getExposed();
    expect(exposedKey).toBe('turnstile');
    expect(exposedApi).toBeTruthy();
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

    await api.export.save({ format: 'csv', metric: 'tool_calls' });
    expect(electronState.ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.EXPORT_SAVE, {
      format: 'csv',
      metric: 'tool_calls',
    });
  });

  it('subscribes and cleanly unsubscribes push event listeners', () => {
    const api = electronState.getExposed().exposedApi!;

    const onProgress = vi.fn();
    const unsubProgress = api.scan.onProgress(onProgress);
    const progressPayload = { rootId: 1, filesSeen: 3 };
    electronState.emit(IPC_CHANNELS.SCAN_PROGRESS, progressPayload);
    expect(onProgress).toHaveBeenCalledWith(progressPayload);
    unsubProgress();
    electronState.emit(IPC_CHANNELS.SCAN_PROGRESS, progressPayload);
    expect(onProgress).toHaveBeenCalledTimes(1);

    const onComplete = vi.fn();
    const unsubComplete = api.scan.onComplete(onComplete);
    electronState.emit(IPC_CHANNELS.SCAN_COMPLETE, []);
    expect(onComplete).toHaveBeenCalledWith([]);
    unsubComplete();
    electronState.emit(IPC_CHANNELS.SCAN_COMPLETE, []);
    expect(onComplete).toHaveBeenCalledTimes(1);

    const onUpdate = vi.fn();
    const unsubUpdate = api.watch.onUpdate(onUpdate);
    const updatePayload = { type: 'file_updated', rootId: 1, relPath: 'a.jsonl' };
    electronState.emit(IPC_CHANNELS.WATCH_UPDATE, updatePayload);
    expect(onUpdate).toHaveBeenCalledWith(updatePayload);
    unsubUpdate();
    electronState.emit(IPC_CHANNELS.WATCH_UPDATE, updatePayload);
    expect(onUpdate).toHaveBeenCalledTimes(1);
  });
});
