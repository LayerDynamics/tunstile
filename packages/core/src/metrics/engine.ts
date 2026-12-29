import type Database from 'better-sqlite3';
import * as crypto from 'node:crypto';
import type { IndexStore } from '../db/store.js';
import { normalizeFilterDate } from '../platform/dates.js';
import type {
  AdapterCoverage,
  ArtifactRecord,
  EventRecord,
  FileCategory,
  QueryFilters,
  SessionOutcome,
  ToolCallRecord,
  UsageRecord,
  WorkspaceRecord,
} from '../types.js';

export const METRIC_NAMES = [
  'files_by_category',
  'sessions_per_day',
  'session_duration',
  'outcome_rates',
  'tool_calls',
  'error_and_retry_rates',
  'token_usage_and_cost',
  'artifacts_per_session',
  'activity_per_workspace',
  'adapter_coverage',
] as const;

export type MetricName = (typeof METRIC_NAMES)[number];

export interface MetricResult<T> {
  metric: MetricName;
  filters: QueryFilters;
  value: T;
  computedAt: string;
  cached: boolean;
}

export type FilesByCategoryMetric = Array<{
  category: FileCategory;
  fileCount: number;
  totalBytes: number;
}>;

export type SessionsPerDayMetric = Array<{
  day: string;
  sessionCount: number;
  completedCount: number;
  failedCount: number;
  abandonedCount: number;
  unknownCount: number;
}>;

export interface SessionDurationMetric {
  count: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  minMs: number;
  maxMs: number;
}

export interface OutcomeRatesMetric {
  total: number;
  completed: number;
  failed: number;
  abandoned: number;
  unknown: number;
  completedPct: number;
  failedPct: number;
  abandonedPct: number;
  unknownPct: number;
}

export interface ToolCallsByToolRow {
  toolName: string;
  count: number;
  successCount: number;
  errorCount: number;
  incompleteCount: number;
  successRatePct: number;
  avgDurationMs: number | null;
}

export interface ToolCallsMetric {
  total: number;
  successCount: number;
  errorCount: number;
  incompleteCount: number;
  successRatePct: number;
  byTool: ToolCallsByToolRow[];
}

export interface ErrorAndRetryRatesMetric {
  totalSessions: number;
  sessionsWithErrors: number;
  errorSessionRatePct: number;
  totalToolCalls: number;
  failedToolCalls: number;
  retryCount: number;
  retryRatePct: number;
  retryAfterErrorRatePct: number;
}

export interface TokenUsageByModelRow {
  model: string;
  tokensIn: number;
  tokensCachedIn: number;
  tokensOut: number;
  tokensReasoning: number;
  costUsd: number;
  unpricedUsageCount: number;
}

export interface TokenUsageByDayRow {
  day: string;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  unpricedUsageCount: number;
}

export interface TokenUsageAndCostMetric {
  totalIn: number;
  totalCachedIn: number;
  totalOut: number;
  totalReasoning: number;
  totalCostUsd: number;
  unpricedUsageCount: number;
  byModel: TokenUsageByModelRow[];
  byDay: TokenUsageByDayRow[];
}

export interface ArtifactsPerSessionMetric {
  totalArtifacts: number;
  linkedArtifacts: number;
  unlinkedArtifacts: number;
  avgPerSession: number;
}

export interface ActivityPerWorkspaceRow {
  workspaceId: string;
  path: string;
  providerId: string;
  sessions: number;
  toolCalls: number;
  tokensTotal: number;
  costUsd: number;
  lastActiveAt: string | null;
}

export type ActivityPerWorkspaceMetric = ActivityPerWorkspaceRow[];
export type AdapterCoverageMetric = AdapterCoverage[];

export interface OverviewSummary {
  filters: QueryFilters;
  totalSessions: number;
  outcomeRates: OutcomeRatesMetric;
  filesByCategory: FilesByCategoryMetric;
  sessionsPerDay: SessionsPerDayMetric;
  tokenUsageAndCost: TokenUsageAndCostMetric;
  toolCallsSummary: ToolCallsMetric;
  activityPerWorkspace: ActivityPerWorkspaceMetric;
  adapterCoverage: AdapterCoverageMetric;
  computedAt: string;
}

export interface EvaluationSummary {
  filters: QueryFilters;
  outcomeRates: OutcomeRatesMetric;
  errorAndRetryRates: ErrorAndRetryRatesMetric;
  toolCalls: ToolCallsMetric;
  sessionDuration: SessionDurationMetric;
  adapterCoverage: AdapterCoverageMetric;
  computedAt: string;
}

export interface SessionListItem {
  id: string;
  fileId: number;
  rootId: number;
  providerId: string;
  workspaceId: string | null;
  workspacePath: string | null;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  outcome: SessionOutcome;
  model: string | null;
  cliVersion: string | null;
  originator: string | null;
  toolCallCount: number;
  errorToolCallCount: number;
  retryToolCallCount: number;
  tokensIn: number;
  tokensCachedIn: number;
  tokensOut: number;
  tokensReasoning: number;
  costUsd: number;
}

export interface SessionDetailTotals {
  events: number;
  toolCalls: number;
  usage: number;
  artifacts: number;
  truncated: boolean;
}

export interface SessionDetailOptions {
  limit?: number;
}

export interface SessionDetail {
  session: SessionListItem;
  events: EventRecord[];
  toolCalls: ToolCallRecord[];
  usage: UsageRecord[];
  artifacts: ArtifactRecord[];
  totals: SessionDetailTotals;
}

export interface ParseFailureItem {
  fileId: number;
  rootId: number;
  providerId: string;
  relPath: string;
  absPath: string;
  category: FileCategory;
  size: number;
  parseStatus: 'failed';
  parseError: string | null;
  adapterId: string;
  adapterVersion: string;
  updatedAt: string;
}

export interface QueryOptions {
  bypassCache?: boolean;
}

export interface ListSessionsFilters extends QueryFilters {
  outcome?: SessionOutcome;
  limit?: number;
  offset?: number;
}

export interface ListParseFailuresFilters {
  providerId?: string;
  rootId?: number;
  limit?: number;
  offset?: number;
}

interface SqlClause {
  sql: string;
  params: unknown[];
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
const REMEDIATION_THRESHOLD_PCT = 90;

function roundPct(numerator: number, denominator: number): number {
  if (denominator <= 0) {
    return 0;
  }
  return Math.round((numerator / denominator) * 1000) / 10;
}

function roundUsd(amount: number): number {
  return Math.round(amount * 1_000_000) / 1_000_000;
}

function clampPagination(limit?: number, offset?: number): { limit: number; offset: number } {
  const rawLimit = limit ?? DEFAULT_LIMIT;
  const safeLimit = Number.isFinite(rawLimit)
    ? Math.max(0, Math.min(MAX_LIMIT, Math.trunc(rawLimit)))
    : DEFAULT_LIMIT;
  const rawOffset = offset ?? 0;
  const safeOffset = Number.isFinite(rawOffset)
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.trunc(rawOffset)))
    : 0;
  return { limit: safeLimit, offset: safeOffset };
}

function clampDetailLimit(limit?: number): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return MAX_LIMIT;
  }
  return Math.max(0, Math.min(MAX_LIMIT, Math.trunc(limit)));
}

/**
 * Validates and normalizes metric query filters, trimming identifiers and converting
 * ISO-8601 `since`/`until` bounds to canonical UTC `.sssZ` strings.
 */
export function normalizeFilters(filters?: QueryFilters): QueryFilters {
  if (!filters) {
    return {};
  }
  const normalized: QueryFilters = {};
  if (filters.providerId !== undefined) {
    const trimmed = filters.providerId.trim();
    if (trimmed.length > 0) {
      normalized.providerId = trimmed;
    }
  }
  if (filters.workspaceId !== undefined) {
    const trimmed = filters.workspaceId.trim();
    if (trimmed.length > 0) {
      normalized.workspaceId = trimmed;
    }
  }
  if (filters.rootId !== undefined) {
    if (typeof filters.rootId !== 'number' || !Number.isSafeInteger(filters.rootId) || filters.rootId <= 0) {
      throw new Error('Invalid rootId filter');
    }
    normalized.rootId = filters.rootId;
  }
  if (filters.since !== undefined) {
    normalized.since = normalizeFilterDate(filters.since, 'since');
  }
  if (filters.until !== undefined) {
    normalized.until = normalizeFilterDate(filters.until, 'until');
  }
  if (
    normalized.since !== undefined &&
    normalized.until !== undefined &&
    Date.parse(normalized.since) > Date.parse(normalized.until)
  ) {
    throw new Error('Invalid date range: since must be earlier than or equal to until');
  }
  return normalized;
}

function maxIsoTimestamp(timestamps: readonly string[]): string {
  let best = timestamps[0] ?? new Date().toISOString();
  let bestMs = Date.parse(best);
  for (let i = 1; i < timestamps.length; i += 1) {
    const ts = timestamps[i]!;
    const ms = Date.parse(ts);
    if (Number.isFinite(ms) && (!Number.isFinite(bestMs) || ms > bestMs)) {
      best = ts;
      bestMs = ms;
    }
  }
  return best;
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (typeof value === 'object' && value !== null) {
    const sorted: Record<string, unknown> = {};
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value ?? {}));
}

function buildCacheKey(metric: MetricName, filtersJson: string): string {
  return crypto.createHash('sha256').update(`${metric}:${filtersJson}`).digest('hex');
}

function buildSessionWhere(
  filters: QueryFilters,
  alias = 's',
  extraConditions: string[] = [],
  extraParams: unknown[] = [],
): SqlClause {
  const conditions = [...extraConditions];
  const params = [...extraParams];

  if (filters.providerId !== undefined) {
    conditions.push(`${alias}.provider_id = ?`);
    params.push(filters.providerId);
  }
  if (filters.workspaceId !== undefined) {
    conditions.push(`${alias}.workspace_id = ?`);
    params.push(filters.workspaceId);
  }
  if (filters.rootId !== undefined) {
    conditions.push(`${alias}.root_id = ?`);
    params.push(filters.rootId);
  }
  if (filters.since !== undefined) {
    conditions.push(`${alias}.started_at >= ?`);
    params.push(filters.since);
  }
  if (filters.until !== undefined) {
    conditions.push(`${alias}.started_at <= ?`);
    params.push(filters.until);
  }

  return {
    sql: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '',
    params,
  };
}

function buildFileWhere(
  filters: QueryFilters,
  options: {
    includeWorkspace?: boolean;
    includeDateRange?: boolean;
    extraConditions?: string[];
  } = {},
): SqlClause {
  const conditions: string[] = [...(options.extraConditions ?? [])];
  const params: unknown[] = [];

  if (filters.providerId !== undefined) {
    conditions.push('sr.provider_id = ?');
    params.push(filters.providerId);
  }
  if (filters.rootId !== undefined) {
    conditions.push('f.root_id = ?');
    params.push(filters.rootId);
  }
  if (options.includeWorkspace && filters.workspaceId !== undefined) {
    conditions.push(
      'EXISTS (SELECT 1 FROM sessions s WHERE s.file_id = f.id AND s.workspace_id = ?)',
    );
    params.push(filters.workspaceId);
  }
  if (options.includeDateRange) {
    if (filters.since !== undefined) {
      conditions.push('f.mtime_ms >= ?');
      params.push(Date.parse(filters.since));
    }
    if (filters.until !== undefined) {
      conditions.push('f.mtime_ms <= ?');
      params.push(Date.parse(filters.until));
    }
  }

  return {
    sql: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '',
    params,
  };
}

interface RawToolCallRow {
  id: number;
  fileId: number;
  eventId: number | null;
  sessionId: string;
  callId: string | null;
  toolName: string;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  exitStatus: number | null;
  isError: number;
  isRetry: number;
}

interface RawUsageRow {
  id: number;
  fileId: number;
  sessionId: string;
  timestamp: string | null;
  model: string | null;
  tokensIn: number;
  tokensCachedIn: number;
  tokensOut: number;
  tokensReasoning: number;
  costUsd: number | null;
  costIsEstimated: number;
}

/**
 * SQL-backed analytics engine over Turnstile's SQLite IndexStore.
 * All aggregations run inside SQLite with deterministic snapshot caching.
 */
export class MetricsEngine {
  private readonly db: Database.Database;
  private readonly stmtGetSnapshotWithTs: Database.Statement;

  constructor(private readonly store: IndexStore) {
    this.db = store.getRawDb();
    this.stmtGetSnapshotWithTs = this.db.prepare(
      'SELECT value_json AS valueJson, computed_at AS computedAt FROM metric_snapshots WHERE cache_key = ?',
    );
  }

  /**
   * Executes a callback inside a single SQLite read/transaction snapshot so multi-metric reads stay consistent.
   */
  withReadSnapshot<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  query<T>(metric: MetricName, filters?: QueryFilters, options?: QueryOptions): MetricResult<T> {
    const normalized = normalizeFilters(filters);
    const cacheFilters: QueryFilters =
      metric === 'adapter_coverage' && normalized.workspaceId !== undefined
        ? {
            ...(normalized.providerId !== undefined ? { providerId: normalized.providerId } : {}),
            ...(normalized.rootId !== undefined ? { rootId: normalized.rootId } : {}),
            ...(normalized.since !== undefined ? { since: normalized.since } : {}),
            ...(normalized.until !== undefined ? { until: normalized.until } : {}),
          }
        : normalized;
    const filtersJson = canonicalJson(cacheFilters);
    const cacheKey = buildCacheKey(metric, filtersJson);

    if (!options?.bypassCache) {
      const hit = this.stmtGetSnapshotWithTs.get(cacheKey) as
        | { valueJson: string; computedAt: string }
        | undefined;
      if (hit !== undefined) {
        try {
          return {
            metric,
            filters: normalized,
            value: JSON.parse(hit.valueJson) as T,
            computedAt: hit.computedAt,
            cached: true,
          };
        } catch (err) {
          if (!(err instanceof SyntaxError)) {
            throw err;
          }
          // Corrupt cached snapshot — fall through to recompute and overwrite.
        }
      }
    }

    const value = this.computeMetric(metric, cacheFilters);
    const computedAt = new Date().toISOString();
    if (!this.store.isReadonly()) {
      this.store.putSnapshot(cacheKey, metric, filtersJson, JSON.stringify(value), computedAt);
    }

    return {
      metric,
      filters: normalized,
      value: value as T,
      computedAt,
      cached: false,
    };
  }

  private computeMetric(metric: MetricName, filters: QueryFilters): unknown {
    switch (metric) {
      case 'files_by_category':
        return this.computeFilesByCategory(filters);
      case 'sessions_per_day':
        return this.computeSessionsPerDay(filters);
      case 'session_duration':
        return this.computeSessionDuration(filters);
      case 'outcome_rates':
        return this.computeOutcomeRates(filters);
      case 'tool_calls':
        return this.computeToolCalls(filters);
      case 'error_and_retry_rates':
        return this.computeErrorAndRetryRates(filters);
      case 'token_usage_and_cost':
        return this.computeTokenUsageAndCost(filters);
      case 'artifacts_per_session':
        return this.computeArtifactsPerSession(filters);
      case 'activity_per_workspace':
        return this.computeActivityPerWorkspace(filters);
      case 'adapter_coverage':
        return this.computeAdapterCoverage(filters);
      default: {
        const exhaustive: never = metric;
        throw new Error(`Unknown metric: ${String(exhaustive)}`);
      }
    }
  }

  private computeFilesByCategory(filters: QueryFilters): FilesByCategoryMetric {
    const where = buildFileWhere(filters, { includeWorkspace: true, includeDateRange: true });
    const rows = this.db
      .prepare(
        `
        SELECT
          f.category AS category,
          COUNT(*) AS fileCount,
          COALESCE(SUM(f.size), 0) AS totalBytes
        FROM files f
        JOIN source_roots sr ON sr.id = f.root_id
        ${where.sql}
        GROUP BY f.category
        ORDER BY fileCount DESC, f.category ASC
        `,
      )
      .all(...where.params) as Array<{
      category: FileCategory;
      fileCount: number;
      totalBytes: number;
    }>;

    return rows.map((r) => ({
      category: r.category,
      fileCount: Number(r.fileCount),
      totalBytes: Number(r.totalBytes),
    }));
  }

  private computeSessionsPerDay(filters: QueryFilters): SessionsPerDayMetric {
    const where = buildSessionWhere(filters, 's');
    const rows = this.db
      .prepare(
        `
        SELECT
          substr(s.started_at, 1, 10) AS day,
          COUNT(*) AS sessionCount,
          COALESCE(SUM(CASE WHEN s.outcome = 'completed' THEN 1 ELSE 0 END), 0) AS completedCount,
          COALESCE(SUM(CASE WHEN s.outcome = 'failed' THEN 1 ELSE 0 END), 0) AS failedCount,
          COALESCE(SUM(CASE WHEN s.outcome = 'abandoned' THEN 1 ELSE 0 END), 0) AS abandonedCount,
          COALESCE(SUM(CASE WHEN s.outcome = 'unknown' THEN 1 ELSE 0 END), 0) AS unknownCount
        FROM sessions s
        ${where.sql}
        GROUP BY day
        ORDER BY day ASC
        `,
      )
      .all(...where.params) as Array<{
      day: string;
      sessionCount: number;
      completedCount: number;
      failedCount: number;
      abandonedCount: number;
      unknownCount: number;
    }>;

    return rows.map((r) => ({
      day: r.day,
      sessionCount: Number(r.sessionCount),
      completedCount: Number(r.completedCount),
      failedCount: Number(r.failedCount),
      abandonedCount: Number(r.abandonedCount),
      unknownCount: Number(r.unknownCount),
    }));
  }

  private computeSessionDuration(filters: QueryFilters): SessionDurationMetric {
    return this.db.transaction(() => {
      const where = buildSessionWhere(filters, 's', [
        's.duration_ms IS NOT NULL',
        's.duration_ms >= 0',
      ]);
      const stats = this.db
        .prepare(
          `
          SELECT
            COUNT(*) AS count,
            COALESCE(AVG(s.duration_ms), 0) AS avgMs,
            COALESCE(MIN(s.duration_ms), 0) AS minMs,
            COALESCE(MAX(s.duration_ms), 0) AS maxMs
          FROM sessions s
          ${where.sql}
          `,
        )
        .get(...where.params) as {
        count: number;
        avgMs: number;
        minMs: number;
        maxMs: number;
      };

      const count = Number(stats.count);
      if (count === 0) {
        return { count: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, minMs: 0, maxMs: 0 };
      }

      const p50Offset = Math.max(0, Math.ceil(count * 0.5) - 1);
      const p95Offset = Math.max(0, Math.ceil(count * 0.95) - 1);
      const pctStmt = this.db.prepare(
        `
        SELECT s.duration_ms
        FROM sessions s
        ${where.sql}
        ORDER BY s.duration_ms ASC
        LIMIT 1 OFFSET ?
        `,
      );

      const p50Ms = Number(pctStmt.pluck().get(...where.params, p50Offset) ?? 0);
      const p95Ms = Number(pctStmt.pluck().get(...where.params, p95Offset) ?? 0);

      return {
        count,
        avgMs: Math.round(Number(stats.avgMs)),
        p50Ms,
        p95Ms,
        minMs: Number(stats.minMs),
        maxMs: Number(stats.maxMs),
      };
    })();
  }

  private computeOutcomeRates(filters: QueryFilters): OutcomeRatesMetric {
    const where = buildSessionWhere(filters, 's');
    const row = this.db
      .prepare(
        `
        SELECT
          COUNT(*) AS total,
          COALESCE(SUM(CASE WHEN s.outcome = 'completed' THEN 1 ELSE 0 END), 0) AS completed,
          COALESCE(SUM(CASE WHEN s.outcome = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
          COALESCE(SUM(CASE WHEN s.outcome = 'abandoned' THEN 1 ELSE 0 END), 0) AS abandoned,
          COALESCE(SUM(CASE WHEN s.outcome = 'unknown' THEN 1 ELSE 0 END), 0) AS unknown
        FROM sessions s
        ${where.sql}
        `,
      )
      .get(...where.params) as {
      total: number;
      completed: number;
      failed: number;
      abandoned: number;
      unknown: number;
    };

    const total = Number(row.total);
    const completed = Number(row.completed);
    const failed = Number(row.failed);
    const abandoned = Number(row.abandoned);
    const unknown = Number(row.unknown);

    return {
      total,
      completed,
      failed,
      abandoned,
      unknown,
      completedPct: roundPct(completed, total),
      failedPct: roundPct(failed, total),
      abandonedPct: roundPct(abandoned, total),
      unknownPct: roundPct(unknown, total),
    };
  }

  private computeToolCalls(filters: QueryFilters): ToolCallsMetric {
    return this.db.transaction(() => {
      const where = buildSessionWhere(filters, 's');
      const summary = this.db
        .prepare(
          `
          SELECT
            COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN tc.is_error = 0 AND (tc.ended_at IS NOT NULL OR tc.exit_status IS NOT NULL) THEN 1 ELSE 0 END), 0) AS successCount,
            COALESCE(SUM(CASE WHEN tc.is_error = 1 THEN 1 ELSE 0 END), 0) AS errorCount,
            COALESCE(SUM(CASE WHEN tc.is_error = 0 AND tc.ended_at IS NULL AND tc.exit_status IS NULL THEN 1 ELSE 0 END), 0) AS incompleteCount
          FROM tool_calls tc
          JOIN sessions s ON s.id = tc.session_id
          ${where.sql}
          `,
        )
        .get(...where.params) as {
        total: number;
        successCount: number;
        errorCount: number;
        incompleteCount: number;
      };

      const byToolRows = this.db
        .prepare(
          `
          SELECT
            tc.tool_name AS toolName,
            COUNT(*) AS count,
            COALESCE(SUM(CASE WHEN tc.is_error = 0 AND (tc.ended_at IS NOT NULL OR tc.exit_status IS NOT NULL) THEN 1 ELSE 0 END), 0) AS successCount,
            COALESCE(SUM(CASE WHEN tc.is_error = 1 THEN 1 ELSE 0 END), 0) AS errorCount,
            COALESCE(SUM(CASE WHEN tc.is_error = 0 AND tc.ended_at IS NULL AND tc.exit_status IS NULL THEN 1 ELSE 0 END), 0) AS incompleteCount,
            AVG(tc.duration_ms) AS avgDurationMs
          FROM tool_calls tc
          JOIN sessions s ON s.id = tc.session_id
          ${where.sql}
          GROUP BY tc.tool_name
          ORDER BY count DESC, tc.tool_name ASC
          `,
        )
        .all(...where.params) as Array<{
        toolName: string;
        count: number;
        successCount: number;
        errorCount: number;
        incompleteCount: number;
        avgDurationMs: number | null;
      }>;

      const total = Number(summary.total);
      const successCount = Number(summary.successCount);
      const errorCount = Number(summary.errorCount);
      const incompleteCount = Number(summary.incompleteCount);

      return {
        total,
        successCount,
        errorCount,
        incompleteCount,
        successRatePct: roundPct(successCount, total),
        byTool: byToolRows.map((r) => {
          const count = Number(r.count);
          const toolSuccess = Number(r.successCount);
          const toolError = Number(r.errorCount);
          const toolIncomplete = Number(r.incompleteCount);
          return {
            toolName: r.toolName,
            count,
            successCount: toolSuccess,
            errorCount: toolError,
            incompleteCount: toolIncomplete,
            successRatePct: roundPct(toolSuccess, count),
            avgDurationMs: r.avgDurationMs === null ? null : Math.round(Number(r.avgDurationMs)),
          };
        }),
      };
    })();
  }

  private computeErrorAndRetryRates(filters: QueryFilters): ErrorAndRetryRatesMetric {
    return this.db.transaction(() => {
      const where = buildSessionWhere(filters, 's');

      const sessionRow = this.db
        .prepare(
          `
          SELECT
            COUNT(*) AS totalSessions,
            COALESCE(SUM(CASE WHEN (
              s.outcome = 'failed'
              OR EXISTS (SELECT 1 FROM tool_calls tc WHERE tc.session_id = s.id AND tc.is_error = 1)
              OR EXISTS (SELECT 1 FROM events ev WHERE ev.session_id = s.id AND ev.type = 'error')
            ) THEN 1 ELSE 0 END), 0) AS sessionsWithErrors
          FROM sessions s
          ${where.sql}
          `,
        )
        .get(...where.params) as {
        totalSessions: number;
        sessionsWithErrors: number;
      };

      const toolRow = this.db
        .prepare(
          `
          SELECT
            COUNT(*) AS totalToolCalls,
            COALESCE(SUM(CASE WHEN tc.is_error = 1 THEN 1 ELSE 0 END), 0) AS failedToolCalls,
            COALESCE(SUM(CASE WHEN tc.is_retry = 1 THEN 1 ELSE 0 END), 0) AS retryCount
          FROM tool_calls tc
          JOIN sessions s ON s.id = tc.session_id
          ${where.sql}
          `,
        )
        .get(...where.params) as {
        totalToolCalls: number;
        failedToolCalls: number;
        retryCount: number;
      };

      const retryAfterErrorCount = Number(
        this.db
          .prepare(
            `
            SELECT COALESCE(SUM(CASE WHEN is_retry = 1 AND prev_is_error = 1 THEN 1 ELSE 0 END), 0)
            FROM (
              SELECT
                tc.is_retry AS is_retry,
                LAG(tc.is_error, 1, 0) OVER (
                  PARTITION BY tc.session_id, tc.tool_name
                  ORDER BY COALESCE(tc.ended_at, tc.started_at, '') ASC, tc.id ASC
                ) AS prev_is_error
              FROM tool_calls tc
              JOIN sessions s ON s.id = tc.session_id
              ${where.sql}
            )
            `,
          )
          .pluck()
          .get(...where.params) ?? 0,
      );

      const totalSessions = Number(sessionRow.totalSessions);
      const sessionsWithErrors = Number(sessionRow.sessionsWithErrors);
      const totalToolCalls = Number(toolRow.totalToolCalls);
      const failedToolCalls = Number(toolRow.failedToolCalls);
      const retryCount = Number(toolRow.retryCount);

      return {
        totalSessions,
        sessionsWithErrors,
        errorSessionRatePct: roundPct(sessionsWithErrors, totalSessions),
        totalToolCalls,
        failedToolCalls,
        retryCount,
        retryRatePct: roundPct(retryCount, totalToolCalls),
        retryAfterErrorRatePct: roundPct(retryAfterErrorCount, failedToolCalls),
      };
    })();
  }

  private computeTokenUsageAndCost(filters: QueryFilters): TokenUsageAndCostMetric {
    return this.db.transaction(() => {
      const conditions: string[] = [];
      const params: unknown[] = [];
      if (filters.providerId !== undefined) {
        conditions.push('s.provider_id = ?');
        params.push(filters.providerId);
      }
      if (filters.workspaceId !== undefined) {
        conditions.push('s.workspace_id = ?');
        params.push(filters.workspaceId);
      }
      if (filters.rootId !== undefined) {
        conditions.push('s.root_id = ?');
        params.push(filters.rootId);
      }
      if (filters.since !== undefined) {
        conditions.push('COALESCE(u.timestamp, s.started_at) >= ?');
        params.push(filters.since);
      }
      if (filters.until !== undefined) {
        conditions.push('COALESCE(u.timestamp, s.started_at) <= ?');
        params.push(filters.until);
      }
      const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

      const totals = this.db
        .prepare(
          `
          SELECT
            COALESCE(SUM(u.tokens_in), 0) AS totalIn,
            COALESCE(SUM(u.tokens_cached_in), 0) AS totalCachedIn,
            COALESCE(SUM(u.tokens_out), 0) AS totalOut,
            COALESCE(SUM(u.tokens_reasoning), 0) AS totalReasoning,
            COALESCE(SUM(u.cost_usd), 0) AS totalCostUsd,
            COALESCE(SUM(CASE WHEN u.cost_usd IS NULL THEN 1 ELSE 0 END), 0) AS unpricedUsageCount
          FROM usage u
          JOIN sessions s ON s.id = u.session_id
          ${whereSql}
          `,
        )
        .get(...params) as {
        totalIn: number;
        totalCachedIn: number;
        totalOut: number;
        totalReasoning: number;
        totalCostUsd: number;
        unpricedUsageCount: number;
      };

      const byModelRows = this.db
        .prepare(
          `
          SELECT
            COALESCE(u.model, s.model, 'unknown') AS model,
            COALESCE(SUM(u.tokens_in), 0) AS tokensIn,
            COALESCE(SUM(u.tokens_cached_in), 0) AS tokensCachedIn,
            COALESCE(SUM(u.tokens_out), 0) AS tokensOut,
            COALESCE(SUM(u.tokens_reasoning), 0) AS tokensReasoning,
            COALESCE(SUM(u.cost_usd), 0) AS costUsd,
            COALESCE(SUM(CASE WHEN u.cost_usd IS NULL THEN 1 ELSE 0 END), 0) AS unpricedUsageCount
          FROM usage u
          JOIN sessions s ON s.id = u.session_id
          ${whereSql}
          GROUP BY COALESCE(u.model, s.model, 'unknown')
          ORDER BY costUsd DESC, tokensIn DESC, COALESCE(u.model, s.model, 'unknown') ASC
          `,
        )
        .all(...params) as TokenUsageByModelRow[];

      const byDayRows = this.db
        .prepare(
          `
          SELECT
            substr(COALESCE(u.timestamp, s.started_at), 1, 10) AS day,
            COALESCE(SUM(u.tokens_in), 0) AS tokensIn,
            COALESCE(SUM(u.tokens_out), 0) AS tokensOut,
            COALESCE(SUM(u.cost_usd), 0) AS costUsd,
            COALESCE(SUM(CASE WHEN u.cost_usd IS NULL THEN 1 ELSE 0 END), 0) AS unpricedUsageCount
          FROM usage u
          JOIN sessions s ON s.id = u.session_id
          ${whereSql}
          GROUP BY day
          ORDER BY day ASC
          `,
        )
        .all(...params) as TokenUsageByDayRow[];

      return {
        totalIn: Number(totals.totalIn),
        totalCachedIn: Number(totals.totalCachedIn),
        totalOut: Number(totals.totalOut),
        totalReasoning: Number(totals.totalReasoning),
        totalCostUsd: roundUsd(Number(totals.totalCostUsd)),
        unpricedUsageCount: Number(totals.unpricedUsageCount),
        byModel: byModelRows.map((r) => ({
          model: r.model,
          tokensIn: Number(r.tokensIn),
          tokensCachedIn: Number(r.tokensCachedIn),
          tokensOut: Number(r.tokensOut),
          tokensReasoning: Number(r.tokensReasoning),
          costUsd: roundUsd(Number(r.costUsd)),
          unpricedUsageCount: Number(r.unpricedUsageCount),
        })),
        byDay: byDayRows.map((r) => ({
          day: r.day,
          tokensIn: Number(r.tokensIn),
          tokensOut: Number(r.tokensOut),
          costUsd: roundUsd(Number(r.costUsd)),
          unpricedUsageCount: Number(r.unpricedUsageCount),
        })),
      };
    })();
  }

  private computeArtifactsPerSession(filters: QueryFilters): ArtifactsPerSessionMetric {
    return this.db.transaction(() => {
      const sessionWhere = buildSessionWhere(filters, 's');
      const totalSessions = Number(
        this.db
          .prepare(`SELECT COUNT(*) FROM sessions s ${sessionWhere.sql}`)
          .pluck()
          .get(...sessionWhere.params) ?? 0,
      );

      const conditions: string[] = [];
      const params: unknown[] = [];
      if (filters.providerId !== undefined) {
        conditions.push('COALESCE(s.provider_id, sr.provider_id) = ?');
        params.push(filters.providerId);
      }
      if (filters.rootId !== undefined) {
        conditions.push('COALESCE(s.root_id, f.root_id) = ?');
        params.push(filters.rootId);
      }
      if (filters.workspaceId !== undefined) {
        conditions.push('s.workspace_id = ?');
        params.push(filters.workspaceId);
      }
      if (filters.since !== undefined) {
        conditions.push(
          '((s.id IS NOT NULL AND s.started_at >= ?) OR (s.id IS NULL AND f.mtime_ms >= ?))',
        );
        params.push(filters.since, Date.parse(filters.since));
      }
      if (filters.until !== undefined) {
        conditions.push(
          '((s.id IS NOT NULL AND s.started_at <= ?) OR (s.id IS NULL AND f.mtime_ms <= ?))',
        );
        params.push(filters.until, Date.parse(filters.until));
      }
      const artifactWhere = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

      const row = this.db
        .prepare(
          `
          SELECT
            COUNT(*) AS totalArtifacts,
            COALESCE(SUM(CASE WHEN a.session_id IS NOT NULL AND a.link_confidence != 'unlinked' THEN 1 ELSE 0 END), 0) AS linkedArtifacts
          FROM artifacts a
          LEFT JOIN sessions s ON s.id = a.session_id
          JOIN files f ON f.id = a.file_id
          JOIN source_roots sr ON sr.id = f.root_id
          ${artifactWhere}
          `,
        )
        .get(...params) as {
        totalArtifacts: number;
        linkedArtifacts: number;
      };

      const totalArtifacts = Number(row.totalArtifacts);
      const linkedArtifacts = Number(row.linkedArtifacts);
      const unlinkedArtifacts = totalArtifacts - linkedArtifacts;
      const avgPerSession =
        totalSessions === 0 ? 0 : Math.round((linkedArtifacts / totalSessions) * 100) / 100;

      return {
        totalArtifacts,
        linkedArtifacts,
        unlinkedArtifacts,
        avgPerSession,
      };
    })();
  }

  private computeActivityPerWorkspace(filters: QueryFilters): ActivityPerWorkspaceMetric {
    const where = buildSessionWhere(filters, 's', ['s.workspace_id IS NOT NULL']);
    const rows = this.db
      .prepare(
        `
        WITH filtered_sessions AS (
          SELECT s.id, s.workspace_id, s.started_at, s.ended_at
          FROM sessions s
          ${where.sql}
        ),
        ws_sessions AS (
          SELECT
            workspace_id,
            COUNT(*) AS sessions,
            MAX(COALESCE(ended_at, started_at)) AS lastActiveAt
          FROM filtered_sessions
          GROUP BY workspace_id
        ),
        ws_tools AS (
          SELECT
            fs.workspace_id,
            COUNT(tc.id) AS toolCalls
          FROM filtered_sessions fs
          JOIN tool_calls tc ON tc.session_id = fs.id
          GROUP BY fs.workspace_id
        ),
        ws_usage AS (
          SELECT
            fs.workspace_id,
            COALESCE(SUM(u.tokens_in + u.tokens_out + u.tokens_reasoning), 0) AS tokensTotal,
            COALESCE(SUM(u.cost_usd), 0) AS costUsd
          FROM filtered_sessions fs
          JOIN usage u ON u.session_id = fs.id
          GROUP BY fs.workspace_id
        )
        SELECT
          w.id AS workspaceId,
          w.path AS path,
          w.provider_id AS providerId,
          ws.sessions AS sessions,
          COALESCE(wt.toolCalls, 0) AS toolCalls,
          COALESCE(wu.tokensTotal, 0) AS tokensTotal,
          COALESCE(wu.costUsd, 0) AS costUsd,
          ws.lastActiveAt AS lastActiveAt
        FROM ws_sessions ws
        JOIN workspaces w ON w.id = ws.workspace_id
        LEFT JOIN ws_tools wt ON wt.workspace_id = ws.workspace_id
        LEFT JOIN ws_usage wu ON wu.workspace_id = ws.workspace_id
        ORDER BY ws.sessions DESC, ws.lastActiveAt DESC, w.path ASC, w.id ASC
        `,
      )
      .all(...where.params) as ActivityPerWorkspaceRow[];

    return rows.map((r) => ({
      workspaceId: r.workspaceId,
      path: r.path,
      providerId: r.providerId,
      sessions: Number(r.sessions),
      toolCalls: Number(r.toolCalls),
      tokensTotal: Number(r.tokensTotal),
      costUsd: roundUsd(Number(r.costUsd)),
      lastActiveAt: r.lastActiveAt,
    }));
  }

  /**
   * Computes provider-level parse coverage excluding skipped files.
   * Note: scoped by `providerId`, `rootId`, and file `mtime_ms` (`since`/`until`), not `workspaceId`.
   */
  private computeAdapterCoverage(filters: QueryFilters): AdapterCoverageMetric {
    const where = buildFileWhere(filters, {
      includeWorkspace: false,
      includeDateRange: true,
      extraConditions: ["f.parse_status != 'skipped'"],
    });
    const rows = this.db
      .prepare(
        `
        SELECT
          sr.provider_id AS providerId,
          COUNT(*) AS totalFiles,
          COALESCE(SUM(CASE WHEN f.parse_status = 'parsed' THEN 1 ELSE 0 END), 0) AS parsedFiles,
          COALESCE(SUM(CASE WHEN f.parse_status = 'fallback' THEN 1 ELSE 0 END), 0) AS fallbackFiles,
          COALESCE(SUM(CASE WHEN f.parse_status = 'failed' THEN 1 ELSE 0 END), 0) AS failedFiles
        FROM files f
        JOIN source_roots sr ON sr.id = f.root_id
        ${where.sql}
        GROUP BY sr.provider_id
        ORDER BY sr.provider_id ASC
        `,
      )
      .all(...where.params) as Array<{
      providerId: string;
      totalFiles: number;
      parsedFiles: number;
      fallbackFiles: number;
      failedFiles: number;
    }>;

    return rows.map((r) => {
      const totalFiles = Number(r.totalFiles);
      const parsedFiles = Number(r.parsedFiles);
      const fallbackFiles = Number(r.fallbackFiles);
      const failedFiles = Number(r.failedFiles);
      const coveragePct = totalFiles === 0 ? 100 : roundPct(parsedFiles, totalFiles);
      return {
        providerId: r.providerId,
        totalFiles,
        parsedFiles,
        fallbackFiles,
        failedFiles,
        coveragePct,
        needsRemediation: totalFiles > 0 && parsedFiles * 100 < totalFiles * REMEDIATION_THRESHOLD_PCT,
      };
    });
  }

  getOverviewSummary(filters?: QueryFilters, options?: QueryOptions): OverviewSummary {
    return this.db.transaction(() => {
      const normalized = normalizeFilters(filters);
      const outcomeRates = this.query<OutcomeRatesMetric>('outcome_rates', normalized, options);
      const filesByCategory = this.query<FilesByCategoryMetric>(
        'files_by_category',
        normalized,
        options,
      );
      const sessionsPerDay = this.query<SessionsPerDayMetric>(
        'sessions_per_day',
        normalized,
        options,
      );
      const tokenUsageAndCost = this.query<TokenUsageAndCostMetric>(
        'token_usage_and_cost',
        normalized,
        options,
      );
      const toolCallsSummary = this.query<ToolCallsMetric>('tool_calls', normalized, options);
      const activityPerWorkspace = this.query<ActivityPerWorkspaceMetric>(
        'activity_per_workspace',
        normalized,
        options,
      );
      const adapterCoverage = this.query<AdapterCoverageMetric>(
        'adapter_coverage',
        normalized,
        options,
      );

      return {
        filters: normalized,
        totalSessions: outcomeRates.value.total,
        outcomeRates: outcomeRates.value,
        filesByCategory: filesByCategory.value,
        sessionsPerDay: sessionsPerDay.value,
        tokenUsageAndCost: tokenUsageAndCost.value,
        toolCallsSummary: toolCallsSummary.value,
        activityPerWorkspace: activityPerWorkspace.value,
        adapterCoverage: adapterCoverage.value,
        computedAt: maxIsoTimestamp([
          outcomeRates.computedAt,
          filesByCategory.computedAt,
          sessionsPerDay.computedAt,
          tokenUsageAndCost.computedAt,
          toolCallsSummary.computedAt,
          activityPerWorkspace.computedAt,
          adapterCoverage.computedAt,
        ]),
      };
    })();
  }

  getEvaluationSummary(filters?: QueryFilters, options?: QueryOptions): EvaluationSummary {
    return this.db.transaction(() => {
      const normalized = normalizeFilters(filters);
      const outcomeRates = this.query<OutcomeRatesMetric>('outcome_rates', normalized, options);
      const errorAndRetryRates = this.query<ErrorAndRetryRatesMetric>(
        'error_and_retry_rates',
        normalized,
        options,
      );
      const toolCalls = this.query<ToolCallsMetric>('tool_calls', normalized, options);
      const sessionDuration = this.query<SessionDurationMetric>(
        'session_duration',
        normalized,
        options,
      );
      const adapterCoverage = this.query<AdapterCoverageMetric>(
        'adapter_coverage',
        normalized,
        options,
      );

      return {
        filters: normalized,
        outcomeRates: outcomeRates.value,
        errorAndRetryRates: errorAndRetryRates.value,
        toolCalls: toolCalls.value,
        sessionDuration: sessionDuration.value,
        adapterCoverage: adapterCoverage.value,
        computedAt: maxIsoTimestamp([
          outcomeRates.computedAt,
          errorAndRetryRates.computedAt,
          toolCalls.computedAt,
          sessionDuration.computedAt,
          adapterCoverage.computedAt,
        ]),
      };
    })();
  }

  listSessions(filters?: ListSessionsFilters): { rows: SessionListItem[]; total: number } {
    return this.db.transaction(() => {
      const normalized = normalizeFilters(filters);
      const extraConditions: string[] = [];
      const extraParams: unknown[] = [];
      if (filters?.outcome !== undefined) {
        extraConditions.push('s.outcome = ?');
        extraParams.push(filters.outcome);
      }

      const where = buildSessionWhere(normalized, 's', extraConditions, extraParams);
      const total = Number(
        this.db
          .prepare(`SELECT COUNT(*) FROM sessions s ${where.sql}`)
          .pluck()
          .get(...where.params) ?? 0,
      );

      const { limit, offset } = clampPagination(filters?.limit, filters?.offset);
      if (total === 0 || limit === 0 || offset >= total) {
        return { rows: [], total };
      }

      const rows = this.db
        .prepare(
          `
          WITH page AS (
            SELECT
              s.id,
              s.file_id,
              s.root_id,
              s.provider_id,
              s.workspace_id,
              s.started_at,
              s.ended_at,
              s.duration_ms,
              s.outcome,
              s.model,
              s.cli_version,
              s.originator
            FROM sessions s
            ${where.sql}
            ORDER BY s.started_at DESC, s.id ASC
            LIMIT ? OFFSET ?
          ),
          tool_agg AS (
            SELECT
              tc.session_id,
              COUNT(*) AS toolCallCount,
              COALESCE(SUM(CASE WHEN tc.is_error = 1 THEN 1 ELSE 0 END), 0) AS errorToolCallCount,
              COALESCE(SUM(CASE WHEN tc.is_retry = 1 THEN 1 ELSE 0 END), 0) AS retryToolCallCount
            FROM tool_calls tc
            WHERE tc.session_id IN (SELECT id FROM page)
            GROUP BY tc.session_id
          ),
          usage_agg AS (
            SELECT
              u.session_id,
              COALESCE(SUM(u.tokens_in), 0) AS tokensIn,
              COALESCE(SUM(u.tokens_cached_in), 0) AS tokensCachedIn,
              COALESCE(SUM(u.tokens_out), 0) AS tokensOut,
              COALESCE(SUM(u.tokens_reasoning), 0) AS tokensReasoning,
              COALESCE(SUM(u.cost_usd), 0) AS costUsd
            FROM usage u
            WHERE u.session_id IN (SELECT id FROM page)
            GROUP BY u.session_id
          )
          SELECT
            p.id AS id,
            p.file_id AS fileId,
            p.root_id AS rootId,
            p.provider_id AS providerId,
            p.workspace_id AS workspaceId,
            w.path AS workspacePath,
            p.started_at AS startedAt,
            p.ended_at AS endedAt,
            p.duration_ms AS durationMs,
            p.outcome AS outcome,
            p.model AS model,
            p.cli_version AS cliVersion,
            p.originator AS originator,
            COALESCE(ta.toolCallCount, 0) AS toolCallCount,
            COALESCE(ta.errorToolCallCount, 0) AS errorToolCallCount,
            COALESCE(ta.retryToolCallCount, 0) AS retryToolCallCount,
            COALESCE(ua.tokensIn, 0) AS tokensIn,
            COALESCE(ua.tokensCachedIn, 0) AS tokensCachedIn,
            COALESCE(ua.tokensOut, 0) AS tokensOut,
            COALESCE(ua.tokensReasoning, 0) AS tokensReasoning,
            COALESCE(ua.costUsd, 0) AS costUsd
          FROM page p
          LEFT JOIN workspaces w ON w.id = p.workspace_id
          LEFT JOIN tool_agg ta ON ta.session_id = p.id
          LEFT JOIN usage_agg ua ON ua.session_id = p.id
          ORDER BY p.started_at DESC, p.id ASC
          `,
        )
        .all(...where.params, limit, offset) as SessionListItem[];

      return {
        rows: rows.map((r) => ({
          ...r,
          toolCallCount: Number(r.toolCallCount),
          errorToolCallCount: Number(r.errorToolCallCount),
          retryToolCallCount: Number(r.retryToolCallCount),
          tokensIn: Number(r.tokensIn),
          tokensCachedIn: Number(r.tokensCachedIn),
          tokensOut: Number(r.tokensOut),
          tokensReasoning: Number(r.tokensReasoning),
          costUsd: roundUsd(Number(r.costUsd)),
        })),
        total,
      };
    })();
  }

  getSessionDetail(sessionId: string, options?: SessionDetailOptions): SessionDetail | null {
    return this.db.transaction(() => {
      const limit = clampDetailLimit(options?.limit);
      const session = this.db
        .prepare(
          `
          WITH tool_agg AS (
            SELECT
              COUNT(*) AS toolCallCount,
              COALESCE(SUM(CASE WHEN is_error = 1 THEN 1 ELSE 0 END), 0) AS errorToolCallCount,
              COALESCE(SUM(CASE WHEN is_retry = 1 THEN 1 ELSE 0 END), 0) AS retryToolCallCount
            FROM tool_calls
            WHERE session_id = ?
          ),
          usage_agg AS (
            SELECT
              COALESCE(SUM(tokens_in), 0) AS tokensIn,
              COALESCE(SUM(tokens_cached_in), 0) AS tokensCachedIn,
              COALESCE(SUM(tokens_out), 0) AS tokensOut,
              COALESCE(SUM(tokens_reasoning), 0) AS tokensReasoning,
              COALESCE(SUM(cost_usd), 0) AS costUsd
            FROM usage
            WHERE session_id = ?
          )
          SELECT
            s.id AS id,
            s.file_id AS fileId,
            s.root_id AS rootId,
            s.provider_id AS providerId,
            s.workspace_id AS workspaceId,
            w.path AS workspacePath,
            s.started_at AS startedAt,
            s.ended_at AS endedAt,
            s.duration_ms AS durationMs,
            s.outcome AS outcome,
            s.model AS model,
            s.cli_version AS cliVersion,
            s.originator AS originator,
            ta.toolCallCount AS toolCallCount,
            ta.errorToolCallCount AS errorToolCallCount,
            ta.retryToolCallCount AS retryToolCallCount,
            ua.tokensIn AS tokensIn,
            ua.tokensCachedIn AS tokensCachedIn,
            ua.tokensOut AS tokensOut,
            ua.tokensReasoning AS tokensReasoning,
            ua.costUsd AS costUsd
          FROM sessions s
          LEFT JOIN workspaces w ON w.id = s.workspace_id
          CROSS JOIN tool_agg ta
          CROSS JOIN usage_agg ua
          WHERE s.id = ?
          `,
        )
        .get(sessionId, sessionId, sessionId) as SessionListItem | undefined;

      if (!session) {
        return null;
      }

      const eventsTotal = Number(
        this.db
          .prepare('SELECT COUNT(*) FROM events WHERE session_id = ?')
          .pluck()
          .get(sessionId) ?? 0,
      );
      const toolCallsTotal = Number(session.toolCallCount);
      const usageTotal = Number(
        this.db
          .prepare('SELECT COUNT(*) FROM usage WHERE session_id = ?')
          .pluck()
          .get(sessionId) ?? 0,
      );
      const artifactsTotal = Number(
        this.db
          .prepare('SELECT COUNT(*) FROM artifacts WHERE session_id = ?')
          .pluck()
          .get(sessionId) ?? 0,
      );

      const events = this.db
        .prepare(
          `
          SELECT
            id,
            file_id AS fileId,
            session_id AS sessionId,
            ordinal,
            timestamp,
            type,
            payload_excerpt AS payloadExcerpt
          FROM events
          WHERE session_id = ?
          ORDER BY ordinal ASC, id ASC
          LIMIT ?
          `,
        )
        .all(sessionId, limit) as EventRecord[];

      const rawToolCalls = this.db
        .prepare(
          `
          SELECT
            id,
            file_id AS fileId,
            event_id AS eventId,
            session_id AS sessionId,
            call_id AS callId,
            tool_name AS toolName,
            started_at AS startedAt,
            ended_at AS endedAt,
            duration_ms AS durationMs,
            exit_status AS exitStatus,
            is_error AS isError,
            is_retry AS isRetry
          FROM tool_calls
          WHERE session_id = ?
          ORDER BY id ASC
          LIMIT ?
          `,
        )
        .all(sessionId, limit) as RawToolCallRow[];

      const toolCalls: ToolCallRecord[] = rawToolCalls.map((tc) => ({
        ...tc,
        isError: tc.isError === 1,
        isRetry: tc.isRetry === 1,
      }));

      const rawUsage = this.db
        .prepare(
          `
          SELECT
            id,
            file_id AS fileId,
            session_id AS sessionId,
            timestamp,
            model,
            tokens_in AS tokensIn,
            tokens_cached_in AS tokensCachedIn,
            tokens_out AS tokensOut,
            tokens_reasoning AS tokensReasoning,
            cost_usd AS costUsd,
            cost_is_estimated AS costIsEstimated
          FROM usage
          WHERE session_id = ?
          ORDER BY COALESCE(timestamp, '') ASC, id ASC
          LIMIT ?
          `,
        )
        .all(sessionId, limit) as RawUsageRow[];

      const usage: UsageRecord[] = rawUsage.map((u) => ({
        ...u,
        costIsEstimated: u.costIsEstimated === 1,
      }));

      const artifacts = this.db
        .prepare(
          `
          SELECT
            id,
            file_id AS fileId,
            session_id AS sessionId,
            link_confidence AS linkConfidence,
            artifact_type AS artifactType,
            size
          FROM artifacts
          WHERE session_id = ?
          ORDER BY id ASC
          LIMIT ?
          `,
        )
        .all(sessionId, limit) as ArtifactRecord[];

      const truncated =
        eventsTotal > events.length ||
        toolCallsTotal > toolCalls.length ||
        usageTotal > usage.length ||
        artifactsTotal > artifacts.length;

      return {
        session: {
          ...session,
          toolCallCount: Number(session.toolCallCount),
          errorToolCallCount: Number(session.errorToolCallCount),
          retryToolCallCount: Number(session.retryToolCallCount),
          tokensIn: Number(session.tokensIn),
          tokensCachedIn: Number(session.tokensCachedIn),
          tokensOut: Number(session.tokensOut),
          tokensReasoning: Number(session.tokensReasoning),
          costUsd: roundUsd(Number(session.costUsd)),
        },
        events,
        toolCalls,
        usage,
        artifacts,
        totals: {
          events: eventsTotal,
          toolCalls: toolCallsTotal,
          usage: usageTotal,
          artifacts: artifactsTotal,
          truncated,
        },
      };
    })();
  }

  listParseFailures(filters?: ListParseFailuresFilters): {
    rows: ParseFailureItem[];
    total: number;
  } {
    return this.db.transaction(() => {
      const conditions = ["f.parse_status = 'failed'"];
      const params: unknown[] = [];

      if (filters?.providerId !== undefined) {
        const trimmed = filters.providerId.trim();
        if (trimmed.length > 0) {
          conditions.push('sr.provider_id = ?');
          params.push(trimmed);
        }
      }
      if (filters?.rootId !== undefined) {
        conditions.push('f.root_id = ?');
        params.push(filters.rootId);
      }

      const whereSql = `WHERE ${conditions.join(' AND ')}`;
      const total = Number(
        this.db
          .prepare(
            `SELECT COUNT(*) FROM files f JOIN source_roots sr ON sr.id = f.root_id ${whereSql}`,
          )
          .pluck()
          .get(...params) ?? 0,
      );

      const { limit, offset } = clampPagination(filters?.limit, filters?.offset);
      if (total === 0 || limit === 0 || offset >= total) {
        return { rows: [], total };
      }

      const rows = this.db
        .prepare(
          `
          SELECT
            f.id AS fileId,
            f.root_id AS rootId,
            sr.provider_id AS providerId,
            f.rel_path AS relPath,
            f.abs_path AS absPath,
            f.category AS category,
            f.size AS size,
            f.parse_status AS parseStatus,
            f.parse_error AS parseError,
            f.adapter_id AS adapterId,
            f.adapter_version AS adapterVersion,
            f.updated_at AS updatedAt
          FROM files f
          JOIN source_roots sr ON sr.id = f.root_id
          ${whereSql}
          ORDER BY f.updated_at DESC, f.id DESC
          LIMIT ? OFFSET ?
          `,
        )
        .all(...params, limit, offset) as ParseFailureItem[];

      return { rows, total };
    })();
  }

  listWorkspaces(
    providerId?: string,
    options?: { limit?: number; offset?: number },
  ): WorkspaceRecord[] {
    const rawLimit = options?.limit ?? MAX_LIMIT;
    const safeLimit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(MAX_LIMIT, Math.trunc(rawLimit)))
      : MAX_LIMIT;
    const rawOffset = options?.offset ?? 0;
    const safeOffset = Number.isFinite(rawOffset)
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.trunc(rawOffset)))
      : 0;

    if (providerId !== undefined) {
      return this.db
        .prepare(
          `
          SELECT id, path, provider_id AS providerId
          FROM workspaces
          WHERE provider_id = ?
          ORDER BY path ASC, id ASC
          LIMIT ? OFFSET ?
          `,
        )
        .all(providerId, safeLimit, safeOffset) as WorkspaceRecord[];
    }

    return this.db
      .prepare(
        `
        SELECT id, path, provider_id AS providerId
        FROM workspaces
        ORDER BY path ASC, id ASC
        LIMIT ? OFFSET ?
        `,
      )
      .all(safeLimit, safeOffset) as WorkspaceRecord[];
  }
}
