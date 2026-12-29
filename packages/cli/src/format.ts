import type {
  ActivityPerWorkspaceMetric,
  AdapterCoverage,
  AdapterCoverageMetric,
  ArtifactsPerSessionMetric,
  ErrorAndRetryRatesMetric,
  FilesByCategoryMetric,
  MetricResult,
  OutcomeRatesMetric,
  ScanReport,
  SessionDurationMetric,
  SessionsPerDayMetric,
  SourceRootRecord,
  TokenUsageAndCostMetric,
  ToolCallsMetric,
} from '@turnstile/core';

export interface StatusViewData {
  dbPath: string;
  roots: SourceRootRecord[];
  coverage: AdapterCoverage[];
  filesByCategory: FilesByCategoryMetric;
  outcomeRates: OutcomeRatesMetric;
  recentScans: ScanReport[];
}

// Strips ANSI CSI/OSC/single-char escape sequences and unsafe control chars.
const ANSI_ESCAPE_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g;
const WHITESPACE_CONTROL_RE = /[\r\n\t]/g;
const OTHER_CONTROL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g;

export function sanitizeTerminalCell(value: string): string {
  return value
    .replace(ANSI_ESCAPE_RE, '')
    .replace(WHITESPACE_CONTROL_RE, ' ')
    .replace(OTHER_CONTROL_RE, '');
}

/**
 * Formats a byte count into a compact human-readable string.
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes)) {
    return '0 B';
  }
  if (Math.round(bytes) < 1024) {
    return `${Math.max(0, Math.round(bytes))} B`;
  }
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unitIdx = -1;
  while (Math.round(value) >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  const unit = units[unitIdx] ?? 'TB';
  return `${value.toFixed(1)} ${unit}`;
}

/**
 * Formats a millisecond duration into a human-readable string.
 */
export function formatDurationMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) {
    return '-';
  }
  const sign = ms < 0 ? '-' : '';
  const abs = Math.abs(ms);
  if (Math.round(abs) < 1000) {
    return `${sign}${Math.round(abs)}ms`;
  }
  if (Math.round(abs / 10) < 6000) {
    return `${sign}${(abs / 1000).toFixed(2)}s`;
  }
  return `${sign}${(abs / 60_000).toFixed(1)}m`;
}

/**
 * Formats tabular string data with aligned columns and sanitized terminal cells.
 */
export function formatTable(
  headers: readonly string[],
  rows: ReadonlyArray<ReadonlyArray<string>>,
): string {
  if (headers.length === 0 && rows.length === 0) {
    return '';
  }
  const safeHeaders = headers.map((h) => sanitizeTerminalCell(h));
  const safeRows = rows.map((row) => row.map((cell) => sanitizeTerminalCell(cell)));

  const widths = safeHeaders.map((h, idx) => {
    let max = h.length;
    for (const row of safeRows) {
      const cell = row[idx] ?? '';
      if (cell.length > max) {
        max = cell.length;
      }
    }
    return max;
  });

  const padRow = (cells: ReadonlyArray<string>): string =>
    cells.map((cell, idx) => cell.padEnd(widths[idx] ?? cell.length)).join('  ');

  const lines = [
    padRow(safeHeaders),
    widths.map((w) => '-'.repeat(w)).join('  '),
    ...safeRows.map((r) => padRow(r)),
  ];
  return lines.join('\n');
}

/**
 * Formats scan reports as a human-readable summary table.
 */
export function formatScanReports(reports: readonly ScanReport[]): string {
  if (reports.length === 0) {
    return 'No roots scanned.';
  }
  return formatTable(
    [
      'Root',
      'Provider',
      'Status',
      'Seen',
      'Parsed',
      'Fallback',
      'Failed',
      'Skipped',
      'Deleted',
      'Duration',
    ],
    reports.map((r) => [
      String(r.rootId),
      r.providerId,
      r.status,
      String(r.filesSeen),
      String(r.filesParsed),
      String(r.filesFallback),
      String(r.filesFailed),
      String(r.filesSkipped),
      String(r.filesDeleted),
      formatDurationMs(r.durationMs),
    ]),
  );
}

/**
 * Formats discovered agent root paths and optionally registered root records.
 */
export function formatDiscovery(
  parentDir: string,
  roots: readonly string[],
  added?: readonly SourceRootRecord[],
): string {
  const safeParent = sanitizeTerminalCell(parentDir);
  if (roots.length === 0) {
    return `No agent roots discovered under ${safeParent}.`;
  }
  if (added !== undefined && added.length === 0) {
    const lines = [`Discovered ${roots.length} root(s) under ${safeParent} (0 newly registered):`];
    for (const rootPath of roots) {
      lines.push(`  - ${sanitizeTerminalCell(rootPath)}`);
    }
    return lines.join('\n');
  }
  const lines = [`Discovered ${roots.length} root(s) under ${safeParent}:`];
  if (added && added.length > 0) {
    for (const root of added) {
      lines.push(
        `  + [${root.id}] ${sanitizeTerminalCell(root.path)} (${sanitizeTerminalCell(root.providerId)})`,
      );
    }
  } else {
    for (const rootPath of roots) {
      lines.push(`  - ${sanitizeTerminalCell(rootPath)}`);
    }
  }
  return lines.join('\n');
}

/**
 * Formats the overall Turnstile index status summary.
 */
export function formatStatus(status: StatusViewData): string {
  const sections: string[] = [`Database: ${sanitizeTerminalCell(status.dbPath)}`];

  sections.push('');
  sections.push(`Roots (${status.roots.length}):`);
  if (status.roots.length === 0) {
    sections.push('  (none)');
  } else {
    sections.push(
      formatTable(
        ['ID', 'Provider', 'Path', 'Last Scan'],
        status.roots.map((r) => [
          String(r.id),
          r.providerId,
          r.path,
          r.lastScanAt ?? 'never',
        ]),
      ),
    );
  }

  sections.push('');
  sections.push('Adapter Coverage:');
  if (status.coverage.length === 0) {
    sections.push('  (no indexed files)');
  } else {
    sections.push(
      formatTable(
        ['Provider', 'Total', 'Parsed', 'Fallback', 'Failed', 'Coverage', 'Status'],
        status.coverage.map((c) => [
          c.providerId,
          String(c.totalFiles),
          String(c.parsedFiles),
          String(c.fallbackFiles),
          String(c.failedFiles),
          `${c.coveragePct.toFixed(1)}%`,
          c.needsRemediation ? 'NEEDS_REMEDIATION' : 'OK',
        ]),
      ),
    );
  }

  sections.push('');
  sections.push(
    `Sessions: ${status.outcomeRates.total} total (${status.outcomeRates.completed} completed, ${status.outcomeRates.failed} failed, ${status.outcomeRates.abandoned} abandoned, ${status.outcomeRates.unknown} unknown)`,
  );

  if (status.filesByCategory.length > 0) {
    sections.push('');
    sections.push('Files by Category:');
    sections.push(
      formatTable(
        ['Category', 'Files', 'Size'],
        status.filesByCategory.map((row) => [
          row.category,
          String(row.fileCount),
          formatBytes(row.totalBytes),
        ]),
      ),
    );
  }

  if (status.recentScans.length > 0) {
    sections.push('');
    sections.push(`Recent Scans (${status.recentScans.length}):`);
    sections.push(formatScanReports(status.recentScans));
  }

  return sections.join('\n');
}

/**
 * Formats any MetricsEngine query result for human-readable terminal display.
 */
export function formatMetricResult(result: MetricResult<unknown>): string {
  const header = `Metric: ${result.metric} (computed ${result.computedAt}, cached=${String(result.cached)})`;

  switch (result.metric) {
    case 'files_by_category': {
      const rows = result.value as FilesByCategoryMetric;
      if (rows.length === 0) {
        return `${header}\n(no data)`;
      }
      return `${header}\n${formatTable(
        ['Category', 'Files', 'Size'],
        rows.map((r) => [r.category, String(r.fileCount), formatBytes(r.totalBytes)]),
      )}`;
    }
    case 'sessions_per_day': {
      const rows = result.value as SessionsPerDayMetric;
      if (rows.length === 0) {
        return `${header}\n(no data)`;
      }
      return `${header}\n${formatTable(
        ['Day', 'Sessions', 'Completed', 'Failed', 'Abandoned', 'Unknown'],
        rows.map((r) => [
          r.day,
          String(r.sessionCount),
          String(r.completedCount),
          String(r.failedCount),
          String(r.abandonedCount),
          String(r.unknownCount),
        ]),
      )}`;
    }
    case 'session_duration': {
      const v = result.value as SessionDurationMetric;
      return `${header}\n${formatTable(
        ['Count', 'Avg', 'P50', 'P95', 'Min', 'Max'],
        [
          [
            String(v.count),
            formatDurationMs(v.avgMs),
            formatDurationMs(v.p50Ms),
            formatDurationMs(v.p95Ms),
            formatDurationMs(v.minMs),
            formatDurationMs(v.maxMs),
          ],
        ],
      )}`;
    }
    case 'outcome_rates': {
      const v = result.value as OutcomeRatesMetric;
      return `${header}\n${formatTable(
        ['Total', 'Completed', 'Failed', 'Abandoned', 'Unknown'],
        [
          [
            String(v.total),
            `${v.completed} (${v.completedPct}%)`,
            `${v.failed} (${v.failedPct}%)`,
            `${v.abandoned} (${v.abandonedPct}%)`,
            `${v.unknown} (${v.unknownPct}%)`,
          ],
        ],
      )}`;
    }
    case 'tool_calls': {
      const v = result.value as ToolCallsMetric;
      const summary = `Total: ${v.total}, Success: ${v.successCount} (${v.successRatePct}%), Errors: ${v.errorCount}, Incomplete: ${v.incompleteCount}`;
      if (v.byTool.length === 0) {
        return `${header}\n${summary}`;
      }
      return `${header}\n${summary}\n${formatTable(
        ['Tool', 'Count', 'Success', 'Errors', 'Incomplete', 'Success %', 'Avg Duration'],
        v.byTool.map((r) => [
          r.toolName,
          String(r.count),
          String(r.successCount),
          String(r.errorCount),
          String(r.incompleteCount),
          `${r.successRatePct}%`,
          formatDurationMs(r.avgDurationMs),
        ]),
      )}`;
    }
    case 'error_and_retry_rates': {
      const v = result.value as ErrorAndRetryRatesMetric;
      return `${header}\n${formatTable(
        [
          'Sessions',
          'Err Sessions',
          'Err Rate',
          'Tool Calls',
          'Failed Calls',
          'Retries',
          'Retry Rate',
          'Retry/Err',
        ],
        [
          [
            String(v.totalSessions),
            String(v.sessionsWithErrors),
            `${v.errorSessionRatePct}%`,
            String(v.totalToolCalls),
            String(v.failedToolCalls),
            String(v.retryCount),
            `${v.retryRatePct}%`,
            `${v.retryAfterErrorRatePct}%`,
          ],
        ],
      )}`;
    }
    case 'token_usage_and_cost': {
      const v = result.value as TokenUsageAndCostMetric;
      const summary = `Tokens In: ${v.totalIn} (cached ${v.totalCachedIn}), Out: ${v.totalOut}, Reasoning: ${v.totalReasoning}, Est. Cost: $${v.totalCostUsd.toFixed(4)}, Unpriced: ${v.unpricedUsageCount}`;
      const sections = [header, summary];
      if (v.byModel.length > 0) {
        sections.push(
          formatTable(
            ['Model', 'Tokens In', 'Cached In', 'Tokens Out', 'Reasoning', 'Cost USD', 'Unpriced'],
            v.byModel.map((r) => [
              r.model,
              String(r.tokensIn),
              String(r.tokensCachedIn),
              String(r.tokensOut),
              String(r.tokensReasoning),
              `$${r.costUsd.toFixed(4)}`,
              String(r.unpricedUsageCount),
            ]),
          ),
        );
      }
      if (v.byDay.length > 0) {
        sections.push('');
        sections.push('By Day:');
        sections.push(
          formatTable(
            ['Day', 'Tokens In', 'Tokens Out', 'Cost USD', 'Unpriced'],
            v.byDay.map((r) => [
              r.day,
              String(r.tokensIn),
              String(r.tokensOut),
              `$${r.costUsd.toFixed(4)}`,
              String(r.unpricedUsageCount),
            ]),
          ),
        );
      }
      return sections.join('\n');
    }
    case 'artifacts_per_session': {
      const v = result.value as ArtifactsPerSessionMetric;
      return `${header}\n${formatTable(
        ['Total', 'Linked', 'Unlinked', 'Avg/Session'],
        [
          [
            String(v.totalArtifacts),
            String(v.linkedArtifacts),
            String(v.unlinkedArtifacts),
            String(v.avgPerSession),
          ],
        ],
      )}`;
    }
    case 'activity_per_workspace': {
      const rows = result.value as ActivityPerWorkspaceMetric;
      if (rows.length === 0) {
        return `${header}\n(no data)`;
      }
      return `${header}\n${formatTable(
        ['Workspace', 'Provider', 'Sessions', 'Tools', 'Tokens', 'Cost USD', 'Last Active'],
        rows.map((r) => [
          r.path,
          r.providerId,
          String(r.sessions),
          String(r.toolCalls),
          String(r.tokensTotal),
          `$${r.costUsd.toFixed(4)}`,
          r.lastActiveAt ?? '-',
        ]),
      )}`;
    }
    case 'adapter_coverage': {
      const rows = result.value as AdapterCoverageMetric;
      if (rows.length === 0) {
        return `${header}\n(no data)`;
      }
      return `${header}\n${formatTable(
        ['Provider', 'Total', 'Parsed', 'Fallback', 'Failed', 'Coverage', 'Status'],
        rows.map((r) => [
          r.providerId,
          String(r.totalFiles),
          String(r.parsedFiles),
          String(r.fallbackFiles),
          String(r.failedFiles),
          `${r.coveragePct.toFixed(1)}%`,
          r.needsRemediation ? 'NEEDS_REMEDIATION' : 'OK',
        ]),
      )}`;
    }
    default: {
      const exhaustive: never = result.metric;
      throw new Error(`Unknown metric: ${String(exhaustive)}`);
    }
  }
}
