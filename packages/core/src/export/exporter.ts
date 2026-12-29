import {
  METRIC_NAMES,
  type ActivityPerWorkspaceMetric,
  type AdapterCoverageMetric,
  type ArtifactsPerSessionMetric,
  type ErrorAndRetryRatesMetric,
  type FilesByCategoryMetric,
  type MetricName,
  type MetricsEngine,
  type OutcomeRatesMetric,
  type SessionDurationMetric,
  type SessionsPerDayMetric,
  type TokenUsageAndCostMetric,
  type ToolCallsMetric,
} from '../metrics/engine.js';
import type { QueryFilters } from '../types.js';

const EXPORT_SCHEMA_VERSION = '1';
const CRLF = '\r\n';

function escapeCsvField(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function formatCsv(headers: readonly string[], rows: ReadonlyArray<readonly unknown[]>): string {
  const lines = [headers.map(escapeCsvField).join(',')];
  for (const row of rows) {
    lines.push(row.map(escapeCsvField).join(','));
  }
  return `${lines.join(CRLF)}${CRLF}`;
}

function cleanFilters(filters?: QueryFilters): QueryFilters {
  if (!filters) {
    return {};
  }
  const cleaned: QueryFilters = {};
  if (filters.providerId !== undefined) {
    cleaned.providerId = filters.providerId;
  }
  if (filters.workspaceId !== undefined) {
    cleaned.workspaceId = filters.workspaceId;
  }
  if (filters.rootId !== undefined) {
    cleaned.rootId = filters.rootId;
  }
  if (filters.since !== undefined) {
    cleaned.since = filters.since;
  }
  if (filters.until !== undefined) {
    cleaned.until = filters.until;
  }
  return cleaned;
}

/**
 * Exports all 10 catalog and evaluation metrics as a formatted JSON document.
 */
export function exportMetricsJson(engine: MetricsEngine, filters?: QueryFilters): string {
  const normalizedFilters = cleanFilters(filters);
  const metrics: Record<string, unknown> = {};

  for (const metricName of METRIC_NAMES) {
    metrics[metricName] = engine.query(metricName, normalizedFilters).value;
  }

  return JSON.stringify(
    {
      schemaVersion: EXPORT_SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      filters: normalizedFilters,
      metrics,
    },
    null,
    2,
  );
}

/**
 * Exports a single metric as an RFC-4180 compliant CSV string with CRLF line endings.
 */
export function exportMetricsCsv(
  engine: MetricsEngine,
  metric: MetricName,
  filters?: QueryFilters,
): string {
  const normalizedFilters = cleanFilters(filters);

  switch (metric) {
    case 'files_by_category': {
      const value = engine.query<FilesByCategoryMetric>(metric, normalizedFilters).value;
      return formatCsv(
        ['category', 'fileCount', 'totalBytes'],
        value.map((r) => [r.category, r.fileCount, r.totalBytes]),
      );
    }
    case 'sessions_per_day': {
      const value = engine.query<SessionsPerDayMetric>(metric, normalizedFilters).value;
      return formatCsv(
        ['day', 'sessionCount', 'completedCount', 'failedCount'],
        value.map((r) => [r.day, r.sessionCount, r.completedCount, r.failedCount]),
      );
    }
    case 'session_duration': {
      const v = engine.query<SessionDurationMetric>(metric, normalizedFilters).value;
      return formatCsv(
        ['count', 'avgMs', 'p50Ms', 'p95Ms', 'minMs', 'maxMs'],
        [[v.count, v.avgMs, v.p50Ms, v.p95Ms, v.minMs, v.maxMs]],
      );
    }
    case 'outcome_rates': {
      const v = engine.query<OutcomeRatesMetric>(metric, normalizedFilters).value;
      return formatCsv(
        [
          'total',
          'completed',
          'failed',
          'abandoned',
          'unknown',
          'completedPct',
          'failedPct',
          'abandonedPct',
        ],
        [
          [
            v.total,
            v.completed,
            v.failed,
            v.abandoned,
            v.unknown,
            v.completedPct,
            v.failedPct,
            v.abandonedPct,
          ],
        ],
      );
    }
    case 'tool_calls': {
      const v = engine.query<ToolCallsMetric>(metric, normalizedFilters).value;
      return formatCsv(
        [
          'toolName',
          'count',
          'successCount',
          'errorCount',
          'incompleteCount',
          'successRatePct',
          'avgDurationMs',
        ],
        v.byTool.map((r) => [
          r.toolName,
          r.count,
          r.successCount,
          r.errorCount,
          r.incompleteCount,
          r.successRatePct,
          r.avgDurationMs,
        ]),
      );
    }
    case 'error_and_retry_rates': {
      const v = engine.query<ErrorAndRetryRatesMetric>(metric, normalizedFilters).value;
      return formatCsv(
        [
          'totalSessions',
          'sessionsWithErrors',
          'errorSessionRatePct',
          'totalToolCalls',
          'failedToolCalls',
          'retryCount',
          'retryRatePct',
          'retryAfterErrorRatePct',
        ],
        [
          [
            v.totalSessions,
            v.sessionsWithErrors,
            v.errorSessionRatePct,
            v.totalToolCalls,
            v.failedToolCalls,
            v.retryCount,
            v.retryRatePct,
            v.retryAfterErrorRatePct,
          ],
        ],
      );
    }
    case 'token_usage_and_cost': {
      const v = engine.query<TokenUsageAndCostMetric>(metric, normalizedFilters).value;
      return formatCsv(
        ['model', 'tokensIn', 'tokensCachedIn', 'tokensOut', 'tokensReasoning', 'costUsd'],
        v.byModel.map((r) => [
          r.model,
          r.tokensIn,
          r.tokensCachedIn,
          r.tokensOut,
          r.tokensReasoning,
          r.costUsd,
        ]),
      );
    }
    case 'artifacts_per_session': {
      const v = engine.query<ArtifactsPerSessionMetric>(metric, normalizedFilters).value;
      return formatCsv(
        ['totalArtifacts', 'linkedArtifacts', 'unlinkedArtifacts', 'avgPerSession'],
        [[v.totalArtifacts, v.linkedArtifacts, v.unlinkedArtifacts, v.avgPerSession]],
      );
    }
    case 'activity_per_workspace': {
      const value = engine.query<ActivityPerWorkspaceMetric>(metric, normalizedFilters).value;
      return formatCsv(
        [
          'workspaceId',
          'path',
          'providerId',
          'sessions',
          'toolCalls',
          'tokensTotal',
          'costUsd',
          'lastActiveAt',
        ],
        value.map((r) => [
          r.workspaceId,
          r.path,
          r.providerId,
          r.sessions,
          r.toolCalls,
          r.tokensTotal,
          r.costUsd,
          r.lastActiveAt,
        ]),
      );
    }
    case 'adapter_coverage': {
      const value = engine.query<AdapterCoverageMetric>(metric, normalizedFilters).value;
      return formatCsv(
        [
          'providerId',
          'totalFiles',
          'parsedFiles',
          'fallbackFiles',
          'failedFiles',
          'coveragePct',
          'needsRemediation',
        ],
        value.map((r) => [
          r.providerId,
          r.totalFiles,
          r.parsedFiles,
          r.fallbackFiles,
          r.failedFiles,
          r.coveragePct,
          r.needsRemediation,
        ]),
      );
    }
    default: {
      const exhaustive: never = metric;
      throw new Error(`Unknown metric: ${String(exhaustive)}`);
    }
  }
}
