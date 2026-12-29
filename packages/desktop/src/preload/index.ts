import { contextBridge, ipcRenderer } from 'electron';
import {
  IPC_CHANNELS,
  type ExportSaveOptions,
  type ExportSaveResult,
  type ListParseFailuresFilters,
  type ListSessionsFilters,
  type QueryFilters,
  type SessionDetailOptions,
  type ScanProgress,
  type ScanReport,
  type ScanStartOptions,
  type TurnstileApi,
  type WatchUpdateEvent,
} from '../shared/ipc-types.js';

function subscribe<T>(channel: string, callback: (payload: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T) => {
    callback(payload);
  };
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const api: TurnstileApi = {
  roots: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.ROOTS_LIST),
    add: (rootPath: string) => ipcRenderer.invoke(IPC_CHANNELS.ROOTS_ADD, rootPath),
    pickFolder: () => ipcRenderer.invoke(IPC_CHANNELS.ROOTS_PICK_FOLDER),
    discover: (parentDir?: string) => ipcRenderer.invoke(IPC_CHANNELS.ROOTS_DISCOVER, parentDir),
    remove: (rootId: number) => ipcRenderer.invoke(IPC_CHANNELS.ROOTS_REMOVE, rootId),
    purgeAll: () => ipcRenderer.invoke(IPC_CHANNELS.ROOTS_PURGE_ALL),
  },
  scan: {
    start: (options?: ScanStartOptions) => ipcRenderer.invoke(IPC_CHANNELS.SCAN_START, options),
    cancel: () => ipcRenderer.invoke(IPC_CHANNELS.SCAN_CANCEL),
    getState: () => ipcRenderer.invoke(IPC_CHANNELS.SCAN_STATE),
    onProgress: (callback: (progress: ScanProgress) => void) =>
      subscribe(IPC_CHANNELS.SCAN_PROGRESS, callback),
    onComplete: (callback: (reports: ScanReport[]) => void) =>
      subscribe(IPC_CHANNELS.SCAN_COMPLETE, callback),
  },
  watch: {
    set: (enabled: boolean) => ipcRenderer.invoke(IPC_CHANNELS.WATCH_SET, enabled),
    onUpdate: (callback: (event: WatchUpdateEvent) => void) =>
      subscribe(IPC_CHANNELS.WATCH_UPDATE, callback),
  },
  metrics: {
    overview: (filters?: QueryFilters) =>
      ipcRenderer.invoke(IPC_CHANNELS.METRICS_OVERVIEW, filters),
    evaluation: (filters?: QueryFilters) =>
      ipcRenderer.invoke(IPC_CHANNELS.METRICS_EVALUATION, filters),
    sessions: (filters?: ListSessionsFilters) =>
      ipcRenderer.invoke(IPC_CHANNELS.METRICS_SESSIONS, filters),
    sessionDetail: (sessionId: string, options?: SessionDetailOptions) =>
      ipcRenderer.invoke(IPC_CHANNELS.METRICS_SESSION_DETAIL, sessionId, options),
    parseFailures: (filters?: ListParseFailuresFilters) =>
      ipcRenderer.invoke(IPC_CHANNELS.METRICS_PARSE_FAILURES, filters),
    workspaces: (providerId?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.METRICS_WORKSPACES, providerId),
  },
  export: {
    save: (options: ExportSaveOptions): Promise<ExportSaveResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.EXPORT_SAVE, options),
  },
};

contextBridge.exposeInMainWorld('turnstile', api);
