import type { QueryFilters } from '../../shared/ipc-types.js';
import { CoverageBanner } from '../components/CoverageBanner.js';
import { KpiCard, type KpiTone } from '../components/KpiCard.js';
import { VirtualTable } from '../components/VirtualTable.js';
import { BarChart } from '../components/charts/BarChart.js';
import { DonutChart } from '../components/charts/DonutChart.js';
import { LineChart } from '../components/charts/LineChart.js';
import {
  formatCompact,
  formatCurrency,
  formatNumber,
  formatPct,
  formatShortDate,
  useOverview,
} from '../hooks/useMetrics.js';

export interface OverviewViewProps {
  filters: QueryFilters;
  refreshKey: number;
  onNavigateToRoots?: (() => void) | undefined;
}

export function OverviewView({
  filters,
  refreshKey,
  onNavigateToRoots,
}: OverviewViewProps) {
  const { data, loading, error } = useOverview(filters, refreshKey);

  if (loading && !data) {
    return (
      <div className="space-y-4">
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-3 xl:grid-cols-6">
          {Array.from({ length: 6 }).map((_, idx) => (
            <div
              key={idx}
              className="panel-card h-24 animate-pulse bg-slate-900/60"
            />
          ))}
        </div>
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div className="panel-card h-64 animate-pulse bg-slate-900/60" />
          <div className="panel-card h-64 animate-pulse bg-slate-900/60" />
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div
        role="alert"
        className="rounded-xl border border-rose-500/40 bg-rose-950/30 p-5 text-sm text-rose-200"
      >
        Failed to load overview metrics: {error}
      </div>
    );
  }

  if (!data) {
    return null;
  }

  const totalTokens =
    data.tokenUsageAndCost.totalIn +
    data.tokenUsageAndCost.totalOut +
    data.tokenUsageAndCost.totalReasoning;

  const completionTone: KpiTone =
    data.totalSessions === 0
      ? 'slate'
      : data.outcomeRates.completedPct >= 75
        ? 'emerald'
        : data.outcomeRates.completedPct >= 50
          ? 'amber'
          : 'rose';

  const costHint =
    data.tokenUsageAndCost.unpricedUsageCount > 0
      ? `${data.tokenUsageAndCost.unpricedUsageCount} unpriced · local estimate`
      : 'Local estimate';

  const toolCallsHint =
    data.toolCallsSummary.incompleteCount > 0
      ? `${data.toolCallsSummary.errorCount} errors · ${data.toolCallsSummary.incompleteCount} incomplete`
      : `${data.toolCallsSummary.errorCount} errors`;

  const outcomeSegments = [
    { label: 'completed', value: data.outcomeRates.completed, color: '#10b981' },
    { label: 'failed', value: data.outcomeRates.failed, color: '#f43f5e' },
    { label: 'abandoned', value: data.outcomeRates.abandoned, color: '#f59e0b' },
    { label: 'unknown', value: data.outcomeRates.unknown, color: '#64748b' },
  ];

  const sessionsLine = data.sessionsPerDay.map((d) => ({
    label: d.day,
    value: d.sessionCount,
  }));

  const completedLine = data.sessionsPerDay.map((d) => ({
    label: d.day,
    value: d.completedCount,
  }));

  const categoryBars = data.filesByCategory.map((c) => ({
    label: c.category,
    value: c.fileCount,
    meta: `${formatNumber(c.totalBytes)} bytes`,
  }));

  const costBars = data.tokenUsageAndCost.byDay.map((d) => ({
    label: d.day,
    value: d.costUsd,
    color: '#10b981',
    meta: `${formatCompact(d.tokensIn + d.tokensOut)} tokens`,
  }));

  return (
    <div className="space-y-5">
      <CoverageBanner
        coverage={data.adapterCoverage}
        onInspectRoots={onNavigateToRoots}
      />

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-3 xl:grid-cols-6">
        <KpiCard
          label="Total Sessions"
          value={formatNumber(data.totalSessions)}
          tone="indigo"
        />
        <KpiCard
          label="Completion Rate"
          value={formatPct(data.outcomeRates.completedPct)}
          hint={`${data.outcomeRates.completed} completed`}
          tone={completionTone}
        />
        <KpiCard
          label="Total Tokens"
          value={formatCompact(totalTokens)}
          hint={`${formatCompact(data.tokenUsageAndCost.totalCachedIn)} cached`}
        />
        <KpiCard
          label="Estimated Cost"
          value={formatCurrency(data.tokenUsageAndCost.totalCostUsd)}
          hint={costHint}
          tone={data.tokenUsageAndCost.unpricedUsageCount > 0 ? 'amber' : 'default'}
        />
        <KpiCard
          label="Tool Calls"
          value={formatNumber(data.toolCallsSummary.total)}
          hint={toolCallsHint}
        />
        <KpiCard
          label="Tool Success"
          value={formatPct(data.toolCallsSummary.successRatePct)}
          tone={
            data.toolCallsSummary.total === 0
              ? 'slate'
              : data.toolCallsSummary.successRatePct >= 90
                ? 'emerald'
                : 'amber'
          }
        />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <LineChart
          title="Sessions per Day"
          ariaLabel="Sessions per day trend"
          data={sessionsLine}
          secondaryData={completedLine}
          primaryLabel="Total"
          secondaryLabel="Completed"
          valueFormatter={(v) => String(Math.round(v))}
          emptyMessage="No sessions indexed yet"
        />
        <DonutChart
          title="Session Outcomes"
          ariaLabel="Session outcomes distribution"
          segments={outcomeSegments}
          centerLabel="Sessions"
          centerValue={formatNumber(data.outcomeRates.total)}
          emptyMessage="No outcome records yet"
        />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <BarChart
          title="Files by Category"
          ariaLabel="Files by category distribution"
          data={categoryBars}
          valueFormatter={(v) => String(Math.round(v))}
          emptyMessage="No files indexed yet"
        />
        <BarChart
          title="Estimated Cost by Day"
          ariaLabel="Estimated cost by day"
          data={costBars}
          defaultColor="#10b981"
          valueFormatter={(v) => formatCurrency(v)}
          emptyMessage="No token usage recorded yet"
        />
      </div>

      <section className="space-y-2.5">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Token Usage by Model
          </h2>
          <span className="text-[11px] text-slate-400 tabular-nums">
            {data.tokenUsageAndCost.byModel.length} models
          </span>
        </div>
        <VirtualTable
          ariaLabel="Token usage by model"
          rows={data.tokenUsageAndCost.byModel}
          getRowKey={(row) => row.model}
          viewportHeight={220}
          emptyMessage="No model usage recorded for the selected filters."
          columns={[
            {
              key: 'model',
              header: 'Model',
              width: 'minmax(180px, 2fr)',
              render: (row) => (
                <span className="truncate font-mono text-xs text-slate-100" title={row.model}>
                  {row.model}
                </span>
              ),
            },
            {
              key: 'tokensIn',
              header: 'Input',
              width: '96px',
              align: 'right',
              render: (row) => (
                <span className="font-mono tabular-nums">{formatCompact(row.tokensIn)}</span>
              ),
            },
            {
              key: 'tokensCachedIn',
              header: 'Cached In',
              width: '96px',
              align: 'right',
              render: (row) => (
                <span className="font-mono tabular-nums text-slate-400">
                  {formatCompact(row.tokensCachedIn)}
                </span>
              ),
            },
            {
              key: 'tokensOut',
              header: 'Output',
              width: '96px',
              align: 'right',
              render: (row) => (
                <span className="font-mono tabular-nums">{formatCompact(row.tokensOut)}</span>
              ),
            },
            {
              key: 'tokensReasoning',
              header: 'Reasoning',
              width: '96px',
              align: 'right',
              render: (row) => (
                <span className="font-mono tabular-nums text-slate-400">
                  {formatCompact(row.tokensReasoning)}
                </span>
              ),
            },
            {
              key: 'unpriced',
              header: 'Unpriced',
              width: '84px',
              align: 'right',
              render: (row) => (
                <span
                  className={`font-mono tabular-nums ${
                    row.unpricedUsageCount > 0 ? 'text-amber-400' : 'text-slate-400'
                  }`}
                >
                  {formatNumber(row.unpricedUsageCount)}
                </span>
              ),
            },
            {
              key: 'cost',
              header: 'Cost',
              width: '96px',
              align: 'right',
              render: (row) => (
                <span className="font-mono tabular-nums text-emerald-400">
                  {formatCurrency(row.costUsd)}
                </span>
              ),
            },
          ]}
        />
      </section>

      <section className="space-y-2.5">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Activity per Workspace
          </h2>
          <span className="text-[11px] text-slate-400 tabular-nums">
            {data.activityPerWorkspace.length} workspaces
          </span>
        </div>
        <VirtualTable
          ariaLabel="Activity per workspace"
          rows={data.activityPerWorkspace}
          getRowKey={(row) => row.workspaceId}
          viewportHeight={280}
          emptyMessage="No workspace activity found for the selected filters."
          columns={[
            {
              key: 'path',
              header: 'Workspace',
              width: 'minmax(220px, 2.5fr)',
              render: (row) => (
                <span className="truncate font-mono text-[11px] text-slate-200" title={row.path}>
                  {row.path}
                </span>
              ),
            },
            {
              key: 'provider',
              header: 'Provider',
              width: '96px',
              render: (row) => (
                <span className="rounded-md bg-slate-800 px-2 py-0.5 text-[11px] text-slate-300">
                  {row.providerId}
                </span>
              ),
            },
            {
              key: 'sessions',
              header: 'Sessions',
              width: '90px',
              align: 'right',
              render: (row) => (
                <span className="font-mono tabular-nums">{formatNumber(row.sessions)}</span>
              ),
            },
            {
              key: 'toolCalls',
              header: 'Tool Calls',
              width: '100px',
              align: 'right',
              render: (row) => (
                <span className="font-mono tabular-nums">{formatNumber(row.toolCalls)}</span>
              ),
            },
            {
              key: 'tokens',
              header: 'Tokens',
              width: '90px',
              align: 'right',
              render: (row) => (
                <span className="font-mono tabular-nums">{formatCompact(row.tokensTotal)}</span>
              ),
            },
            {
              key: 'cost',
              header: 'Cost',
              width: '90px',
              align: 'right',
              render: (row) => (
                <span className="font-mono tabular-nums text-emerald-400">
                  {formatCurrency(row.costUsd)}
                </span>
              ),
            },
            {
              key: 'lastActive',
              header: 'Last Active',
              width: '140px',
              align: 'right',
              render: (row) => (
                <span className="text-slate-400 tabular-nums">
                  {formatShortDate(row.lastActiveAt)}
                </span>
              ),
            },
          ]}
        />
      </section>
    </div>
  );
}
