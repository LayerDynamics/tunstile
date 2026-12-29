import { KpiCard } from '../components/KpiCard.js';
import { VirtualTable } from '../components/VirtualTable.js';
import {
  formatBytes,
  formatCompact,
  formatCurrency,
  formatDuration,
  formatShortDate,
  useSessionDetail,
} from '../hooks/useMetrics.js';

export interface SessionDetailViewProps {
  sessionId: string;
  onBack: () => void;
}

export function SessionDetailView({ sessionId, onBack }: SessionDetailViewProps) {
  const { data, loading, error } = useSessionDetail(sessionId);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:border-slate-600 hover:bg-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/50"
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 20 20"
              fill="currentColor"
              className="h-4 w-4"
            >
              <path
                fillRule="evenodd"
                d="M17 10a.75.75 0 01-.75.75H5.612l4.158 3.96a.75.75 0 11-1.04 1.08l-5.5-5.25a.75.75 0 010-1.08l5.5-5.25a.75.75 0 111.04 1.08L5.612 9.25H16.25A.75.75 0 0117 10z"
                clipRule="evenodd"
              />
            </svg>
            Back to Evaluation
          </button>
          <div>
            <h2 className="font-mono text-sm font-semibold text-slate-100">{sessionId}</h2>
            {data && (
              <p className="text-xs text-slate-400">
                {data.session.providerId} · {data.session.model ?? 'unknown model'} ·{' '}
                {data.session.workspacePath ?? 'no workspace'}
              </p>
            )}
          </div>
        </div>
      </div>

      {loading && !data && (
        <div className="panel-card h-48 animate-pulse bg-slate-900/60" />
      )}

      {error && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-950/30 p-5 text-sm text-rose-200">
          Failed to load session detail: {error}
        </div>
      )}

      {!loading && !error && !data && (
        <div className="panel-card p-6 text-sm text-slate-400">
          Session not found in the local index.
        </div>
      )}

      {data && (
        <>
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
            <KpiCard
              label="Outcome"
              value={data.session.outcome}
              tone={
                data.session.outcome === 'completed'
                  ? 'emerald'
                  : data.session.outcome === 'failed'
                    ? 'rose'
                    : 'amber'
              }
            />
            <KpiCard
              label="Duration"
              value={formatDuration(data.session.durationMs)}
              hint={formatShortDate(data.session.startedAt)}
            />
            <KpiCard
              label="Tool Calls"
              value={String(data.session.toolCallCount)}
              hint={`${data.session.errorToolCallCount} errors · ${data.session.retryToolCallCount} retries`}
            />
            <KpiCard
              label="Tokens"
              value={formatCompact(
                data.session.tokensIn +
                  data.session.tokensOut +
                  data.session.tokensReasoning,
              )}
              hint={`${formatCompact(data.session.tokensCachedIn)} cached`}
            />
            <KpiCard
              label="Estimated Cost"
              value={formatCurrency(data.session.costUsd)}
              tone="emerald"
            />
          </div>

          <section className="space-y-2.5">
            {(data.events.length < data.totals.events ||
              data.toolCalls.length < data.totals.toolCalls ||
              data.artifacts.length < data.totals.artifacts) && (
              <div
                role="status"
                className="rounded-lg border border-amber-500/30 bg-amber-950/25 px-3.5 py-2 text-xs text-amber-200"
              >
                Showing first rows for this session to keep memory bounded (
                {data.events.length} of {data.totals.events} events,{' '}
                {data.toolCalls.length} of {data.totals.toolCalls} tool calls,{' '}
                {data.artifacts.length} of {data.totals.artifacts} artifacts). KPI totals above
                reflect the full session.
              </div>
            )}
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Tool Calls ({data.toolCalls.length}
                {data.toolCalls.length < data.totals.toolCalls
                  ? ` of ${data.totals.toolCalls}`
                  : ''}
                )
              </h3>
              {data.toolCalls.length < data.totals.toolCalls && (
                <span className="text-[11px] text-amber-300/90 tabular-nums">
                  Showing first {data.toolCalls.length} of {data.totals.toolCalls}
                </span>
              )}
            </div>
            <VirtualTable
              ariaLabel="Session tool calls"
              rows={data.toolCalls}
              getRowKey={(row, idx) => row.id ?? `${row.callId ?? row.toolName}-${idx}`}
              viewportHeight={240}
              emptyMessage="No tool calls recorded in this session."
              columns={[
                {
                  key: 'tool',
                  header: 'Tool',
                  width: 'minmax(140px, 1.5fr)',
                  render: (row) => (
                    <span className="font-mono text-slate-100">{row.toolName}</span>
                  ),
                },
                {
                  key: 'status',
                  header: 'Status',
                  width: '120px',
                  render: (row) => (
                    <span className={row.isError ? 'text-rose-400' : 'text-emerald-400'}>
                      {row.isError ? 'error' : 'ok'}
                      {row.isRetry ? ' (retry)' : ''}
                    </span>
                  ),
                },
                {
                  key: 'exit',
                  header: 'Exit',
                  width: '70px',
                  align: 'right',
                  render: (row) => (
                    <span className="font-mono tabular-nums text-slate-400">
                      {row.exitStatus ?? '—'}
                    </span>
                  ),
                },
                {
                  key: 'duration',
                  header: 'Duration',
                  width: '100px',
                  align: 'right',
                  render: (row) => (
                    <span className="font-mono tabular-nums text-slate-400">
                      {formatDuration(row.durationMs)}
                    </span>
                  ),
                },
                {
                  key: 'started',
                  header: 'Timestamp',
                  width: '160px',
                  align: 'right',
                  render: (row) => (
                    <span className="text-slate-400 tabular-nums">
                      {formatShortDate(row.startedAt)}
                    </span>
                  ),
                },
              ]}
            />
          </section>

          <section className="space-y-2.5">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Event Timeline ({data.events.length}
                {data.events.length < data.totals.events ? ` of ${data.totals.events}` : ''})
              </h3>
              {data.events.length < data.totals.events && (
                <span className="text-[11px] text-amber-300/90 tabular-nums">
                  Showing first {data.events.length} of {data.totals.events}
                </span>
              )}
            </div>
            <VirtualTable
              ariaLabel="Session event timeline"
              rows={data.events}
              getRowKey={(row, idx) => row.id ?? `${row.ordinal}-${idx}`}
              viewportHeight={280}
              emptyMessage="No events stored for this session."
              columns={[
                {
                  key: 'ordinal',
                  header: '#',
                  width: '60px',
                  align: 'right',
                  render: (row) => (
                    <span className="font-mono text-slate-500 tabular-nums">{row.ordinal}</span>
                  ),
                },
                {
                  key: 'type',
                  header: 'Type',
                  width: '130px',
                  render: (row) => (
                    <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-[11px] text-slate-300">
                      {row.type}
                    </span>
                  ),
                },
                {
                  key: 'excerpt',
                  header: 'Excerpt (redacted)',
                  width: 'minmax(240px, 3fr)',
                  render: (row) => (
                    <span
                      className="truncate text-slate-200"
                      title={row.payloadExcerpt ?? undefined}
                    >
                      {row.payloadExcerpt ?? '—'}
                    </span>
                  ),
                },
                {
                  key: 'ts',
                  header: 'Time',
                  width: '150px',
                  align: 'right',
                  render: (row) => (
                    <span className="text-slate-400 tabular-nums">
                      {formatShortDate(row.timestamp)}
                    </span>
                  ),
                },
              ]}
            />
          </section>

          {data.artifacts.length > 0 && (
            <section className="space-y-2.5">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                  Linked Artifacts ({data.artifacts.length}
                  {data.artifacts.length < data.totals.artifacts
                    ? ` of ${data.totals.artifacts}`
                    : ''}
                  )
                </h3>
                {data.artifacts.length < data.totals.artifacts && (
                  <span className="text-[11px] text-amber-300/90 tabular-nums">
                    Showing first {data.artifacts.length} of {data.totals.artifacts}
                  </span>
                )}
              </div>
              <VirtualTable
                ariaLabel="Session artifacts"
                rows={data.artifacts}
                getRowKey={(row, idx) => row.id ?? `${row.fileId}-${idx}`}
                viewportHeight={200}
                columns={[
                  {
                    key: 'type',
                    header: 'Type',
                    width: '1fr',
                    render: (row) => <span className="font-mono">{row.artifactType}</span>,
                  },
                  {
                    key: 'confidence',
                    header: 'Link Confidence',
                    width: '140px',
                    render: (row) => (
                      <span className="capitalize text-slate-300">{row.linkConfidence}</span>
                    ),
                  },
                  {
                    key: 'size',
                    header: 'Size',
                    width: '110px',
                    align: 'right',
                    render: (row) => (
                      <span className="font-mono tabular-nums text-slate-400">
                        {formatBytes(row.size)}
                      </span>
                    ),
                  },
                ]}
              />
            </section>
          )}
        </>
      )}
    </div>
  );
}
