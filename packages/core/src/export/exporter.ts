import {
  METRIC_NAMES,
  normalizeFilters,
  type ActivityPerWorkspaceMetric,
  type AdapterCoverageMetric,
  type ArtifactsPerSessionMetric,
  type ErrorAndRetryRatesMetric,
  type FilesByCategoryMetric,
  type MetricName,
  type MetricsEngine,
  type OutcomeRatesMetric,
  type QueryOptions,
  type SessionDurationMetric,
  type SessionsPerDayMetric,
  type TokenUsageAndCostMetric,
  type ToolCallsMetric,
} from '../metrics/engine.js';
import type { QueryFilters } from '../types.js';

const EXPORT_SCHEMA_VERSION = '1';
const CRLF = '\r\n';
const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

function escapeCsvField(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }
  let str = String(value);
  if (typeof value === 'string' && FORMULA_PREFIX_RE.test(str)) {
    str = `'${str}`;
  }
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

export interface CsvExportOptions extends QueryOptions {
  view?: 'byModel' | 'byDay';
}

/**
 * Exports all 10 catalog and evaluation metrics (or a single metric when specified)
 * as a formatted JSON document with a trailing newline.
 */
export function exportMetricsJson(
  engine: MetricsEngine,
  filters?: QueryFilters,
  metric?: MetricName,
  options?: QueryOptions,
): string {
  const normalizedFilters = normalizeFilters(filters);
  const metrics: Record<string, unknown> = {};

  engine.withReadSnapshot(() => {
    if (metric !== undefined) {
      metrics[metric] = engine.query(metric, normalizedFilters, options).value;
    } else {
      for (const metricName of METRIC_NAMES) {
        metrics[metricName] = engine.query(metricName, normalizedFilters, options).value;
      }
    }
  });

  return `${JSON.stringify(
    {
      schemaVersion: EXPORT_SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      filters: normalizedFilters,
      metrics,
    },
    null,
    2,
  )}\n`;
}

/**
 * Exports a single metric as an RFC-4180 compliant CSV string with CRLF line endings.
 */
export function exportMetricsCsv(
  engine: MetricsEngine,
  metric: MetricName,
  filters?: QueryFilters,
  options?: CsvExportOptions,
): string {
  const normalizedFilters = normalizeFilters(filters);

  switch (metric) {
    case 'files_by_category': {
      const value = engine.query<FilesByCategoryMetric>(metric, normalizedFilters, options).value;
      return formatCsv(
        ['category', 'fileCount', 'totalBytes'],
        value.map((r) => [r.category, r.fileCount, r.totalBytes]),
      );
    }
    case 'sessions_per_day': {
      const value = engine.query<SessionsPerDayMetric>(metric, normalizedFilters, options).value;
      return formatCsv(
        ['day', 'sessionCount', 'completedCount', 'failedCount', 'abandonedCount', 'unknownCount'],
        value.map((r) => [
          r.day,
          r.sessionCount,
          r.completedCount,
          r.failedCount,
          r.abandonedCount,
          r.unknownCount,
        ]),
      );
    }
    case 'session_duration': {
      const v = engine.query<SessionDurationMetric>(metric, normalizedFilters, options).value;
      return formatCsv(
        ['count', 'avgMs', 'p50Ms', 'p95Ms', 'minMs', 'maxMs'],
        [[v.count, v.avgMs, v.p50Ms, v.p95Ms, v.minMs, v.maxMs]],
      );
    }
    case 'outcome_rates': {
      const v = engine.query<OutcomeRatesMetric>(metric, normalizedFilters, options).value;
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
          'unknownPct',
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
            v.unknownPct,
          ],
        ],
      );
    }
    case 'tool_calls': {
      const v = engine.query<ToolCallsMetric>(metric, normalizedFilters, options).value;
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
      const v = engine.query<ErrorAndRetryRatesMetric>(metric, normalizedFilters, options).value;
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
      const v = engine.query<TokenUsageAndCostMetric>(metric, normalizedFilters, options).value;
      if (options?.view === 'byDay') {
        return formatCsv(
          ['day', 'tokensIn', 'tokensOut', 'costUsd', 'unpricedUsageCount'],
          v.byDay.map((r) => [r.day, r.tokensIn, r.tokensOut, r.costUsd, r.unpricedUsageCount]),
        );
      }
      return formatCsv(
        [
          'model',
          'tokensIn',
          'tokensCachedIn',
          'tokensOut',
          'tokensReasoning',
          'costUsd',
          'unpricedUsageCount',
        ],
        v.byModel.map((r) => [
          r.model,
          r.tokensIn,
          r.tokensCachedIn,
          r.tokensOut,
          r.tokensReasoning,
          r.costUsd,
          r.unpricedUsageCount,
        ]),
      );
    }
    case 'artifacts_per_session': {
      const v = engine.query<ArtifactsPerSessionMetric>(metric, normalizedFilters, options).value;
      return formatCsv(
        ['totalArtifacts', 'linkedArtifacts', 'unlinkedArtifacts', 'avgPerSession'],
        [[v.totalArtifacts, v.linkedArtifacts, v.unlinkedArtifacts, v.avgPerSession]],
      );
    }
    case 'activity_per_workspace': {
      const value = engine.query<ActivityPerWorkspaceMetric>(metric, normalizedFilters, options).value;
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
      const value = engine.query<AdapterCoverageMetric>(metric, normalizedFilters, options).value;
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
