import { METRIC_NAMES, type MetricName } from '@turnstile/core/metrics/names';
import type {
  AdapterCoverage,
  EvaluationSummary,
  ListParseFailuresFilters,
  ListSessionsFilters,
  OverviewSummary,
  ParseFailureItem,
  QueryFilters,
  ScanProgress,
  ScanReport,
  SessionDetail,
  SessionDetailOptions,
  SessionListItem,
  SourceRootRecord,
  WatchUpdateEvent,
  WorkspaceRecord,
} from '@turnstile/core';

export const IPC_CHANNELS = {
  ROOTS_LIST: 'turnstile:roots:list',
  ROOTS_ADD: 'turnstile:roots:add',
  ROOTS_PICK_FOLDER: 'turnstile:roots:pickFolder',
  ROOTS_DISCOVER: 'turnstile:roots:discover',
  ROOTS_REMOVE: 'turnstile:roots:remove',
  ROOTS_PURGE_ALL: 'turnstile:roots:purgeAll',
  SCAN_START: 'turnstile:scan:start',
  SCAN_CANCEL: 'turnstile:scan:cancel',
  SCAN_STATE: 'turnstile:scan:state',
  SCAN_PROGRESS: 'turnstile:scan:progress',
  SCAN_COMPLETE: 'turnstile:scan:complete',
  WATCH_SET: 'turnstile:watch:set',
  WATCH_UPDATE: 'turnstile:watch:update',
  METRICS_OVERVIEW: 'turnstile:metrics:overview',
  METRICS_EVALUATION: 'turnstile:metrics:evaluation',
  METRICS_SESSIONS: 'turnstile:metrics:sessions',
  METRICS_SESSION_DETAIL: 'turnstile:metrics:sessionDetail',
  METRICS_PARSE_FAILURES: 'turnstile:metrics:parseFailures',
  METRICS_WORKSPACES: 'turnstile:metrics:workspaces',
  EXPORT_SAVE: 'turnstile:export:save',
} as const;

export interface ScanState {
  isScanning: boolean;
  watchEnabled: boolean;
}

export interface ScanStartOptions {
  rootId?: number;
  full?: boolean;
}

export interface ExportSaveOptions {
  format: 'json' | 'csv';
  metric?: MetricName;
  filters?: QueryFilters;
  view?: 'byModel' | 'byDay';
}

export interface ExportSaveResult {
  saved: boolean;
  path?: string;
  canceled?: boolean;
}

export type WorkerCommand =
  | { type: 'scan_root'; rootPath: string; full?: boolean }
  | { type: 'scan_all'; full?: boolean }
  | { type: 'cancel_scan' }
  | { type: 'set_watch'; enabled: boolean };

export type WorkerEvent =
  | { type: 'scan_progress'; progress: ScanProgress }
  | { type: 'scan_complete'; reports: ScanReport[] }
  | { type: 'watch_update'; event: WatchUpdateEvent }
  | { type: 'error'; message: string; context?: string };

export interface TurnstileApi {
  roots: {
    list(): Promise<SourceRootRecord[]>;
    add(rootPath: string): Promise<SourceRootRecord>;
    pickFolder(): Promise<string | null>;
    discover(parentDir?: string): Promise<string[]>;
    remove(rootId: number): Promise<void>;
    purgeAll(): Promise<void>;
  };
  scan: {
    start(options?: ScanStartOptions): Promise<void>;
    cancel(): Promise<void>;
    getState(): Promise<ScanState>;
    onProgress(callback: (progress: ScanProgress) => void): () => void;
    onComplete(callback: (reports: ScanReport[]) => void): () => void;
  };
  watch: {
    set(enabled: boolean): Promise<boolean>;
    onUpdate(callback: (event: WatchUpdateEvent) => void): () => void;
  };
  metrics: {
    overview(filters?: QueryFilters): Promise<OverviewSummary>;
    evaluation(filters?: QueryFilters): Promise<EvaluationSummary>;
    sessions(
      filters?: ListSessionsFilters,
    ): Promise<{ rows: SessionListItem[]; total: number }>;
    sessionDetail(
      sessionId: string,
      options?: SessionDetailOptions,
    ): Promise<SessionDetail | null>;
    parseFailures(
      filters?: ListParseFailuresFilters,
    ): Promise<{ rows: ParseFailureItem[]; total: number }>;
    workspaces(providerId?: string): Promise<WorkspaceRecord[]>;
  };
  export: {
    save(options: ExportSaveOptions): Promise<ExportSaveResult>;
  };
}

export { METRIC_NAMES };

export type {
  AdapterCoverage,
  EvaluationSummary,
  ListParseFailuresFilters,
  ListSessionsFilters,
  MetricName,
  OverviewSummary,
  ParseFailureItem,
  QueryFilters,
  ScanProgress,
  ScanReport,
  SessionDetail,
  SessionDetailOptions,
  SessionListItem,
  SourceRootRecord,
  WatchUpdateEvent,
  WorkspaceRecord,
};

declare global {
  interface Window {
    turnstile: TurnstileApi;
  }
}
