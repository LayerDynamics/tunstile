export type FileCategory = 'logs' | 'sessions' | 'artifacts' | 'workspaces' | 'config' | 'other';
export type ParseStatus = 'parsed' | 'fallback' | 'failed' | 'skipped';
export type SessionOutcome = 'completed' | 'failed' | 'abandoned' | 'unknown';
export type LinkConfidence = 'high' | 'medium' | 'unlinked';
export type EventType =
  | 'session_meta'
  | 'turn_context'
  | 'message'
  | 'reasoning'
  | 'tool_call'
  | 'tool_result'
  | 'error'
  | 'compacted'
  | 'token_count'
  | 'prompt_history'
  | 'config';

export interface ProviderRecord {
  id: string;
  name: string;
  folderSignature: string;
  adapterVersion: string;
}

export interface SourceRootRecord {
  id: number;
  path: string;
  providerId: string;
  lastScanAt: string | null;
}

export interface FileRecord {
  id?: number;
  rootId: number;
  relPath: string;
  absPath: string;
  category: FileCategory;
  size: number;
  mtimeMs: number;
  hash: string;
  parseStatus: ParseStatus;
  parseError: string | null;
  adapterId: string;
  adapterVersion: string;
  excerpt: string | null;
  updatedAt: string;
}

export interface WorkspaceRecord {
  id: string;
  path: string;
  providerId: string;
}

export interface SessionRecord {
  id: string;
  fileId: number;
  rootId: number;
  providerId: string;
  workspaceId: string | null;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  outcome: SessionOutcome;
  model: string | null;
  cliVersion: string | null;
  originator: string | null;
}

export interface EventRecord {
  id?: number;
  fileId: number;
  sessionId: string | null;
  rawSessionId?: string | null;
  ordinal: number;
  timestamp: string;
  type: EventType;
  payloadExcerpt: string | null;
}

export interface ToolCallRecord {
  id?: number;
  fileId: number;
  eventId: number | null;
  sessionId: string;
  callId: string | null;
  toolName: string;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  exitStatus: number | null;
  isError: boolean;
  isRetry: boolean;
}

export interface ArtifactRecord {
  id?: number;
  fileId: number;
  sessionId: string | null;
  linkConfidence: LinkConfidence;
  artifactType: string;
  size: number;
}

export interface UsageRecord {
  id?: number;
  fileId: number;
  sessionId: string;
  timestamp: string | null;
  model: string | null;
  tokensIn: number;
  tokensCachedIn: number;
  tokensOut: number;
  tokensReasoning: number;
  costUsd: number | null;
  costIsEstimated: boolean;
}

export interface MetricSnapshotRecord {
  cacheKey: string;
  metricId: string;
  filtersJson: string;
  valueJson: string;
  computedAt: string;
}

export interface QueryFilters {
  providerId?: string;
  workspaceId?: string;
  rootId?: number;
  since?: string; // ISO-8601 UTC inclusive
  until?: string; // ISO-8601 UTC inclusive
}

export interface ScanReport {
  id?: number;
  rootId: number;
  providerId: string;
  status: 'running' | 'completed' | 'cancelled' | 'failed';
  startedAt: string;
  finishedAt: string | null;
  durationMs: number;
  filesSeen: number;
  filesParsed: number;
  filesFallback: number;
  filesFailed: number;
  filesSkipped: number;
  filesDeleted: number;
  bytesScanned: number;
}

export interface ScanProgress {
  rootId: number;
  filesSeen: number;
  filesParsed: number;
  filesFallback: number;
  filesSkipped: number;
  filesFailed: number;
  bytesScanned: number;
  currentFile: string;
}

export interface AdapterCoverage {
  providerId: string;
  totalFiles: number;
  parsedFiles: number;
  fallbackFiles: number;
  failedFiles: number;
  coveragePct: number; // 0..100, rounded to 1 decimal
  needsRemediation: boolean; // true when coveragePct < 90 (SPEC §6.3)
}

export interface ExtractedFileBundle {
  workspaces: WorkspaceRecord[];
  sessions: SessionRecord[];
  events: EventRecord[];
  toolCalls: ToolCallRecord[];
  artifacts: ArtifactRecord[];
  usage: UsageRecord[];
  fileExcerpt?: string;
  warnings?: string[];
}
