import { useState } from 'react';
import type { ListSessionsFilters, QueryFilters } from '../../shared/ipc-types.js';
import { KpiCard } from '../components/KpiCard.js';
import { VirtualTable } from '../components/VirtualTable.js';
import { BarChart } from '../components/charts/BarChart.js';
import { DonutChart } from '../components/charts/DonutChart.js';
import {
  formatCompact,
  formatCurrency,
  formatDuration,
  formatNumber,
  formatPct,
  formatShortDate,
  useEvaluation,
  useSessions,
} from '../hooks/useMetrics.js';

export interface EvaluationViewProps {
  filters: QueryFilters;
  refreshKey: number;
  onSelectSession: (sessionId: string) => void;
}

type OutcomeFilter = '' | 'completed' | 'failed' | 'abandoned' | 'unknown';

const OUTCOME_BADGES: Record<string, string> = {
  completed: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  failed: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
  abandoned: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
  unknown: 'bg-slate-700/40 text-slate-300 border-slate-600/40',
};

export function EvaluationView({
  filters,
  refreshKey,
  onSelectSession,
}: EvaluationViewProps) {
  const [outcomeFilter, setOutcomeFilter] = useState<OutcomeFilter>('');

  const sessionQueryFilters: ListSessionsFilters = {
    ...filters,
    limit: 500,
    offset: 0,
    ...(outcomeFilter ? { outcome: outcomeFilter } : {}),
  };

  const evalState = useEvaluation(filters, refreshKey);
  const sessionsState = useSessions(sessionQueryFilters, refreshKey);

  if (evalState.loading && !evalState.data) {
    return (
      <div className="space-y-4">
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          {Array.from({ length: 4 }).map((_, idx) => (
            <div key={idx} className="panel-card h-24 animate-pulse bg-slate-900/60" />
          ))}
        </div>
        <div className="panel-card h-72 animate-pulse bg-slate-900/60" />
      </div>
    );
  }

  if (evalState.error) {
    return (
      <div
        role="alert"
        className="rounded-xl border border-rose-500/40 bg-rose-950/30 p-5 text-sm text-rose-200"
      >
        Failed to load evaluation metrics: {evalState.error}
      </div>
    );
  }

  const evalData = evalState.data;
  if (!evalData) {
    return null;
  }

  const outcomeSegments = [
    { label: 'completed', value: evalData.outcomeRates.completed, color: '#10b981' },
    { label: 'failed', value: evalData.outcomeRates.failed, color: '#f43f5e' },
    { label: 'abandoned', value: evalData.outcomeRates.abandoned, color: '#f59e0b' },
    { label: 'unknown', value: evalData.outcomeRates.unknown, color: '#64748b' },
  ];

  const toolBars = evalData.toolCalls.byTool.slice(0, 12).map((row) => ({
    label: row.toolName,
    value: row.successRatePct,
    color: row.successRatePct >= 90 ? '#10b981' : row.successRatePct >= 75 ? '#f59e0b' : '#f43f5e',
    meta: `${row.successCount}/${row.count}`,
  }));

  const toolChartTitle =
    evalData.toolCalls.byTool.length > 12
      ? 'Tool Success Rate (Top 12)'
      : 'Tool Call Success Rate (%)';

  const sessionRows = sessionsState.data?.rows ?? [];

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
        <KpiCard
          label="Error Session Rate"
          value={formatPct(evalData.errorAndRetryRates.errorSessionRatePct)}
          hint={`${evalData.errorAndRetryRates.sessionsWithErrors}/${evalData.errorAndRetryRates.totalSessions} sessions`}
          tone={evalData.errorAndRetryRates.errorSessionRatePct > 25 ? 'rose' : 'default'}
        />
        <KpiCard
          label="Retry Rate"
          value={formatPct(evalData.errorAndRetryRates.retryRatePct)}
          hint={`${evalData.errorAndRetryRates.retryCount} retries`}
          tone={evalData.errorAndRetryRates.retryRatePct > 10 ? 'amber' : 'default'}
        />
        <KpiCard
          label="Retry After Error"
          value={formatPct(evalData.errorAndRetryRates.retryAfterErrorRatePct)}
          hint={`${evalData.errorAndRetryRates.failedToolCalls} failed calls`}
        />
        <KpiCard
          label="Median Duration"
          value={formatDuration(evalData.sessionDuration.p50Ms)}
          hint={`Avg ${formatDuration(evalData.sessionDuration.avgMs)}`}
        />
        <KpiCard
          label="p95 Duration"
          value={formatDuration(evalData.sessionDuration.p95Ms)}
          hint={`Max ${formatDuration(evalData.sessionDuration.maxMs)}`}
        />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <DonutChart
          title="Outcomes Breakdown"
          ariaLabel="Evaluation session outcomes"
          segments={outcomeSegments}
          centerLabel="Total"
          centerValue={formatNumber(evalData.outcomeRates.total)}
          emptyMessage="No evaluated sessions yet"
        />
        <BarChart
          title={toolChartTitle}
          ariaLabel="Tool call success rates by tool"
          data={toolBars}
          maxVal={100}
          valueFormatter={(v) => `${Math.round(v)}%`}
          emptyMessage="No tool calls recorded yet"
        />
      </div>

      <section className="space-y-2.5">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Tool Reliability
          </h2>
          <span className="text-[11px] text-slate-400 tabular-nums">
            {evalData.toolCalls.byTool.length} tools
          </span>
        </div>
        <VirtualTable
          ariaLabel="Tool reliability metrics"
          rows={evalData.toolCalls.byTool}
          getRowKey={(row) => row.toolName}
          viewportHeight={240}
          emptyMessage="No tool call metrics found."
          columns={[
            {
              key: 'tool',
              header: 'Tool',
              width: 'minmax(160px, 2fr)',
              render: (row) => (
                <span className="font-mono text-xs text-slate-100">{row.toolName}</span>
              ),
            },
            {
              key: 'count',
              header: 'Calls',
              width: '84px',
              align: 'right',
              render: (row) => (
                <span className="font-mono tabular-nums">{formatNumber(row.count)}</span>
              ),
            },
            {
              key: 'success',
              header: 'Succeeded',
              width: '96px',
              align: 'right',
              render: (row) => (
                <span className="font-mono tabular-nums text-emerald-400">
                  {formatNumber(row.successCount)}
                </span>
              ),
            },
            {
              key: 'errors',
              header: 'Errors',
              width: '84px',
              align: 'right',
              render: (row) => (
                <span
                  className={`font-mono tabular-nums ${
                    row.errorCount > 0 ? 'text-rose-400' : 'text-slate-400'
                  }`}
                >
                  {formatNumber(row.errorCount)}
                </span>
              ),
            },
            {
              key: 'incomplete',
              header: 'Incomplete',
              width: '96px',
              align: 'right',
              render: (row) => (
                <span
                  className={`font-mono tabular-nums ${
                    row.incompleteCount > 0 ? 'text-amber-400' : 'text-slate-400'
                  }`}
                >
                  {formatNumber(row.incompleteCount)}
                </span>
              ),
            },
            {
              key: 'rate',
              header: 'Success Rate',
              width: '108px',
              align: 'right',
              render: (row) => (
                <span className="font-mono tabular-nums">{formatPct(row.successRatePct)}</span>
              ),
            },
            {
              key: 'duration',
              header: 'Avg Duration',
              width: '108px',
              align: 'right',
              render: (row) => (
                <span className="font-mono tabular-nums text-slate-400">
                  {formatDuration(row.avgDurationMs)}
                </span>
              ),
            },
          ]}
        />
      </section>

      <section className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Sessions (click row for detail)
          </h2>
          <div className="flex items-center gap-3">
            <label className="inline-flex items-center gap-2 text-[11px] font-medium uppercase tracking-wider text-slate-400">
              Outcome
              <select
                aria-label="Filter sessions by outcome"
                value={outcomeFilter}
                onChange={(e) => setOutcomeFilter(e.target.value as OutcomeFilter)}
                className="h-7 rounded-md border border-slate-700/80 bg-slate-900 px-2 text-xs font-normal normal-case tracking-normal text-slate-100 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/30"
              >
                <option value="">All</option>
                <option value="completed">Completed</option>
                <option value="failed">Failed</option>
                <option value="abandoned">Abandoned</option>
                <option value="unknown">Unknown</option>
              </select>
            </label>
            <span className="text-[11px] text-slate-400 tabular-nums">
              {sessionsState.error
                ? 'Error'
                : sessionsState.data
                  ? sessionRows.length < sessionsState.data.total
                    ? `Showing first ${sessionRows.length} of ${sessionsState.data.total}`
                    : `${sessionsState.data.total} total`
                  : 'Loading…'}
            </span>
          </div>
        </div>

        {sessionsState.error ? (
          <div
            role="alert"
            className="rounded-xl border border-rose-500/40 bg-rose-950/30 p-4 text-xs text-rose-200"
          >
            Failed to load sessions: {sessionsState.error}
          </div>
        ) : (
          <VirtualTable
            ariaLabel="Sessions list"
            rows={sessionRows}
            getRowKey={(row) => row.id}
            viewportHeight={360}
            minWidth={960}
            onRowClick={(row) => onSelectSession(row.id)}
            emptyMessage="No sessions match the current filters."
            columns={[
              {
                key: 'id',
                header: 'Session ID',
                width: 'minmax(160px, 1.8fr)',
                render: (row) => (
                  <span className="truncate font-mono text-[11px] text-indigo-300" title={row.id}>
                    {row.id}
                  </span>
                ),
              },
              {
                key: 'outcome',
                header: 'Outcome',
                width: '110px',
                render: (row) => (
                  <span
                    className={`rounded-full border px-2 py-0.5 text-[10px] font-medium capitalize ${
                      OUTCOME_BADGES[row.outcome] ?? OUTCOME_BADGES.unknown
                    }`}
                  >
                    {row.outcome}
                  </span>
                ),
              },
              {
                key: 'model',
                header: 'Model',
                width: '120px',
                render: (row) => (
                  <span className="truncate text-slate-300">{row.model ?? '—'}</span>
                ),
              },
              {
                key: 'tools',
                header: 'Tools / Err',
                width: '100px',
                align: 'right',
                render: (row) => (
                  <span className="font-mono tabular-nums">
                    {row.toolCallCount}
                    <span
                      className={row.errorToolCallCount > 0 ? 'text-rose-400' : 'text-slate-400'}
                    >
                      {' '}
                      / {row.errorToolCallCount}
                    </span>
                  </span>
                ),
              },
              {
                key: 'tokens',
                header: 'Tokens',
                width: '90px',
                align: 'right',
                render: (row) => (
                  <span className="font-mono tabular-nums">
                    {formatCompact(row.tokensIn + row.tokensOut + row.tokensReasoning)}
                  </span>
                ),
              },
              {
                key: 'cost',
                header: 'Cost',
                width: '80px',
                align: 'right',
                render: (row) => (
                  <span className="font-mono tabular-nums text-emerald-400">
                    {formatCurrency(row.costUsd)}
                  </span>
                ),
              },
              {
                key: 'duration',
                header: 'Duration',
                width: '90px',
                align: 'right',
                render: (row) => (
                  <span className="font-mono tabular-nums text-slate-400">
                    {formatDuration(row.durationMs)}
                  </span>
                ),
              },
              {
                key: 'started',
                header: 'Started',
                width: '140px',
                align: 'right',
                render: (row) => (
                  <span className="text-slate-400 tabular-nums">
                    {formatShortDate(row.startedAt)}
                  </span>
                ),
              },
            ]}
          />
        )}
      </section>
    </div>
  );
}
