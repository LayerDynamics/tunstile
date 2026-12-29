import { useEffect, useState, type FormEvent } from 'react';
import {
  METRIC_NAMES,
  type ExportSaveOptions,
  type MetricName,
  type QueryFilters,
  type ScanProgress,
} from '../../shared/ipc-types.js';
import { VirtualTable } from '../components/VirtualTable.js';
import {
  formatBytes,
  formatNumber,
  formatPct,
  formatShortDate,
  useOverview,
  useParseFailures,
  useRoots,
} from '../hooks/useMetrics.js';

export interface RootsViewProps {
  filters?: QueryFilters;
  onDataChanged: () => void;
  onPurged?: (() => void) | undefined;
  scanProgress: ScanProgress | null;
  isScanning: boolean;
  watchEnabled: boolean;
  onToggleWatch: (enabled: boolean) => void;
  refreshKey?: number;
}

export function RootsView({
  filters,
  onDataChanged,
  onPurged,
  scanProgress,
  isScanning,
  watchEnabled,
  onToggleWatch,
  refreshKey = 0,
}: RootsViewProps) {
  const rootsState = useRoots(refreshKey);
  const failuresState = useParseFailures({ limit: 500, offset: 0 }, refreshKey);
  const overviewState = useOverview({}, refreshKey);

  const [manualPath, setManualPath] = useState('');
  const [discovered, setDiscovered] = useState<string[]>([]);
  const [discovering, setDiscovering] = useState(false);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [csvMetric, setCsvMetric] = useState<MetricName>('sessions_per_day');
  const [csvView, setCsvView] = useState<'byDay' | 'byModel'>('byDay');
  const [exportScope, setExportScope] = useState<'all' | 'filtered'>('all');
  const [confirmPurge, setConfirmPurge] = useState(false);

  const roots = rootsState.data ?? [];
  const failures = failuresState.data?.rows ?? [];
  const coverageRows = overviewState.data?.adapterCoverage ?? [];
  const hasActiveFilters = Boolean(filters && Object.keys(filters).length > 0);

  useEffect(() => {
    if (!confirmPurge) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setConfirmPurge(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [confirmPurge]);

  const runAction = async (fn: () => Promise<void>, options?: { keepConfirm?: boolean }) => {
    if (!options?.keepConfirm) {
      setConfirmPurge(false);
    }
    setActionError(null);
    setActionMessage(null);
    try {
      await fn();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePickAndAdd = () =>
    runAction(async () => {
      const picked = await window.turnstile.roots.pickFolder();
      if (!picked) return;
      await window.turnstile.roots.add(picked);
      onDataChanged();
      setActionMessage(`Added root ${picked}`);
    });

  const handleAddManual = () =>
    runAction(async () => {
      const trimmed = manualPath.trim();
      if (!trimmed) return;
      await window.turnstile.roots.add(trimmed);
      setManualPath('');
      onDataChanged();
      setActionMessage(`Added root ${trimmed}`);
    });

  const handleManualSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void handleAddManual();
  };

  const handleDiscover = () =>
    runAction(async () => {
      setDiscovering(true);
      try {
        const found = await window.turnstile.roots.discover();
        setDiscovered(found);
        setActionMessage(
          found.length > 0
            ? `Found ${found.length} agent folder${found.length === 1 ? '' : 's'}.`
            : 'No agent folders discovered.',
        );
      } finally {
        setDiscovering(false);
      }
    });

  const handleAddDiscovered = (folderPath: string) =>
    runAction(async () => {
      await window.turnstile.roots.add(folderPath);
      onDataChanged();
      setActionMessage(`Added root ${folderPath}`);
    });

  const handleRemoveRoot = (rootId: number) =>
    runAction(async () => {
      await window.turnstile.roots.remove(rootId);
      onDataChanged();
    });

  const handleStartScan = (rootId?: number, full = false) =>
    runAction(async () => {
      const opts: { rootId?: number; full?: boolean } = {};
      if (rootId !== undefined) opts.rootId = rootId;
      if (full) opts.full = true;
      await window.turnstile.scan.start(opts);
    });

  const handleCancelScan = () =>
    runAction(async () => {
      await window.turnstile.scan.cancel();
    });

  const handleExport = (format: 'json' | 'csv') =>
    runAction(async () => {
      const useFilters = exportScope === 'filtered' && hasActiveFilters;
      const options: ExportSaveOptions = { format };
      if (format === 'csv') {
        options.metric = csvMetric;
        if (csvMetric === 'token_usage_and_cost') {
          options.view = csvView;
        }
      }
      if (useFilters && filters) {
        options.filters = filters;
      }
      const result = await window.turnstile.export.save(options);
      if (result.saved && result.path) {
        setActionMessage(`Exported ${format.toUpperCase()} to ${result.path}`);
      }
    });

  const handlePurgeConfirmed = () =>
    runAction(
      async () => {
        await window.turnstile.roots.purgeAll();
        setConfirmPurge(false);
        onPurged?.();
        onDataChanged();
        setActionMessage('Purged local index database.');
      },
      { keepConfirm: true },
    );

  const registeredPaths = new Set(roots.map((r) => r.path));

  return (
    <div className="space-y-6">
      {(actionMessage || actionError) && (
        <div
          role={actionError ? 'alert' : 'status'}
          className={`rounded-xl border px-4 py-2.5 text-xs ${
            actionError
              ? 'border-rose-500/40 bg-rose-950/35 text-rose-200'
              : 'border-emerald-500/35 bg-emerald-950/30 text-emerald-200'
          }`}
        >
          {actionError ?? actionMessage}
        </div>
      )}

      <section className="panel-card space-y-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">Source Roots</h2>
            <p className="text-xs text-slate-400">
              Turnstile reads agent folders strictly read-only and never modifies source files.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={discovering}
              onClick={handleDiscover}
              className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:bg-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-500/50 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {discovering ? 'Discovering…' : 'Auto-discover .codex/'}
            </button>
            <button
              type="button"
              onClick={handlePickAndAdd}
              className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-400/70"
            >
              Add Folder…
            </button>
          </div>
        </div>

        <form onSubmit={handleManualSubmit} className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            value={manualPath}
            onChange={(e) => setManualPath(e.target.value)}
            placeholder="/path/to/.codex"
            aria-label="Manual root path"
            className="h-9 min-w-[260px] flex-1 rounded-lg border border-slate-700/80 bg-slate-950 px-3 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/30"
          />
          <button
            type="submit"
            disabled={!manualPath.trim()}
            className="h-9 rounded-lg border border-slate-700 bg-slate-900 px-3 text-xs font-medium text-slate-200 transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Add Path
          </button>
        </form>

        {discovered.length > 0 && (
          <div className="rounded-lg border border-indigo-500/30 bg-indigo-950/20 p-3">
            <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-indigo-300">
              Discovered Agent Folders
            </p>
            <ul className="space-y-1.5">
              {discovered.map((folderPath) => {
                const alreadyAdded = registeredPaths.has(folderPath);
                return (
                  <li
                    key={folderPath}
                    className="flex items-center justify-between gap-3 rounded-md bg-slate-950/60 px-3 py-2 text-xs"
                  >
                    <span className="truncate font-mono text-slate-200">{folderPath}</span>
                    {alreadyAdded ? (
                      <span className="text-[11px] text-slate-400">Added</span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => handleAddDiscovered(folderPath)}
                        className="rounded border border-indigo-500/40 bg-indigo-500/15 px-2.5 py-1 text-[11px] font-medium text-indigo-200 hover:bg-indigo-500/25"
                      >
                        Add
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {rootsState.error ? (
          <div
            role="alert"
            className="rounded-xl border border-rose-500/40 bg-rose-950/30 p-4 text-xs text-rose-200"
          >
            Failed to load source roots: {rootsState.error}
          </div>
        ) : (
          <VirtualTable
            ariaLabel="Registered source roots"
            rows={roots}
            getRowKey={(row) => row.id}
            viewportHeight={220}
            emptyMessage="No roots registered yet. Auto-discover .codex/ or add a folder above."
            columns={[
              {
                key: 'path',
                header: 'Path',
                width: 'minmax(240px, 2.5fr)',
                render: (row) => (
                  <span className="truncate font-mono text-[11px] text-slate-100" title={row.path}>
                    {row.path}
                  </span>
                ),
              },
              {
                key: 'provider',
                header: 'Provider',
                width: '100px',
                render: (row) => (
                  <span className="rounded bg-slate-800 px-2 py-0.5 text-[11px] text-slate-300">
                    {row.providerId}
                  </span>
                ),
              },
              {
                key: 'lastScan',
                header: 'Last Scan',
                width: '150px',
                align: 'right',
                render: (row) => (
                  <span className="text-slate-400 tabular-nums">
                    {formatShortDate(row.lastScanAt)}
                  </span>
                ),
              },
              {
                key: 'actions',
                header: 'Actions',
                width: '150px',
                align: 'right',
                render: (row) => (
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      disabled={isScanning}
                      onClick={() => handleStartScan(row.id, false)}
                      className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      Scan
                    </button>
                    <button
                      type="button"
                      disabled={isScanning}
                      onClick={() => handleRemoveRoot(row.id)}
                      className="rounded border border-rose-500/30 bg-rose-500/10 px-2 py-1 text-[11px] text-rose-300 hover:bg-rose-500/20 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      Remove
                    </button>
                  </div>
                ),
              },
            ]}
          />
        )}
      </section>

      <section className="panel-card space-y-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1">
            <h2 className="text-sm font-semibold text-slate-100">Scans &amp; Live Watch</h2>
            <p className="text-xs text-slate-400">
              Incremental scans skip unchanged files; live watch re-indexes updates automatically.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <div className="inline-flex items-center gap-2 text-xs text-slate-300">
              <button
                id="live-watch-switch"
                type="button"
                role="switch"
                aria-checked={watchEnabled}
                onClick={() => onToggleWatch(!watchEnabled)}
                className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition ${
                  watchEnabled
                    ? 'border-emerald-400/50 bg-emerald-600'
                    : 'border-slate-700 bg-slate-800'
                }`}
              >
                <span
                  className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
                    watchEnabled ? 'translate-x-4' : 'translate-x-0.5'
                  }`}
                />
              </button>
              <label htmlFor="live-watch-switch" className="cursor-pointer">
                Watch
              </label>
            </div>

            {isScanning ? (
              <button
                type="button"
                onClick={handleCancelScan}
                className="rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 text-xs font-medium text-amber-200 hover:bg-amber-500/25"
              >
                Cancel Scan
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => handleStartScan(undefined, false)}
                  className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500"
                >
                  Scan All
                </button>
                <button
                  type="button"
                  onClick={() => handleStartScan(undefined, true)}
                  className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
                >
                  Full Rescan
                </button>
              </>
            )}
          </div>
        </div>

        {scanProgress && (
          <div className="rounded-lg border border-indigo-500/30 bg-slate-950/70 p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2 text-slate-300">
              <span className="font-medium text-indigo-300">
                {isScanning ? 'Scanning…' : 'Last scan progress'}
              </span>
              <span className="font-mono tabular-nums text-slate-400">
                {formatNumber(scanProgress.filesSeen)} seen ·{' '}
                {formatNumber(scanProgress.filesParsed)} parsed ·{' '}
                {formatNumber(scanProgress.filesFallback)} fallback ·{' '}
                {formatNumber(scanProgress.filesSkipped)} skipped ·{' '}
                {formatNumber(scanProgress.filesFailed)} failed ·{' '}
                {formatBytes(scanProgress.bytesScanned)}
              </span>
            </div>
            <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
              <div
                className="h-full rounded-full bg-indigo-500 transition-all"
                style={{
                  width: `${
                    scanProgress.filesSeen > 0
                      ? Math.min(
                          100,
                          Math.round(
                            ((scanProgress.filesParsed +
                              scanProgress.filesFallback +
                              scanProgress.filesSkipped +
                              scanProgress.filesFailed) /
                              scanProgress.filesSeen) *
                              100,
                          ),
                        )
                      : 0
                  }%`,
                }}
              />
            </div>
            <p className="mt-1.5 truncate font-mono text-[11px] text-slate-400">
              {scanProgress.currentFile || 'Idle'}
            </p>
          </div>
        )}
      </section>

      <section className="space-y-2.5">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Adapter Coverage
          </h2>
          <span className="text-[11px] text-slate-400 tabular-nums">
            {coverageRows.length} providers
          </span>
        </div>
        {overviewState.error ? (
          <div
            role="alert"
            className="rounded-xl border border-rose-500/40 bg-rose-950/30 p-4 text-xs text-rose-200"
          >
            Failed to load adapter coverage: {overviewState.error}
          </div>
        ) : (
          <VirtualTable
            ariaLabel="Adapter coverage by provider"
            rows={coverageRows}
            getRowKey={(row) => row.providerId}
            viewportHeight={180}
            emptyMessage="No provider coverage data recorded yet."
            columns={[
              {
                key: 'provider',
                header: 'Provider',
                width: 'minmax(140px, 1.5fr)',
                render: (row) => (
                  <span className="font-mono text-xs text-slate-100">{row.providerId}</span>
                ),
              },
              {
                key: 'coverage',
                header: 'Coverage',
                width: '100px',
                align: 'right',
                render: (row) => (
                  <span
                    className={`font-mono tabular-nums ${
                      row.coveragePct >= 90 && !row.needsRemediation
                        ? 'text-emerald-400'
                        : 'text-amber-400'
                    }`}
                  >
                    {formatPct(row.coveragePct)}
                  </span>
                ),
              },
              {
                key: 'parsed',
                header: 'Parsed',
                width: '90px',
                align: 'right',
                render: (row) => (
                  <span className="font-mono tabular-nums">{formatNumber(row.parsedFiles)}</span>
                ),
              },
              {
                key: 'fallback',
                header: 'Fallback',
                width: '90px',
                align: 'right',
                render: (row) => (
                  <span className="font-mono tabular-nums text-slate-400">
                    {formatNumber(row.fallbackFiles)}
                  </span>
                ),
              },
              {
                key: 'failed',
                header: 'Failed',
                width: '90px',
                align: 'right',
                render: (row) => (
                  <span
                    className={`font-mono tabular-nums ${
                      row.failedFiles > 0 ? 'text-rose-400' : 'text-slate-400'
                    }`}
                  >
                    {formatNumber(row.failedFiles)}
                  </span>
                ),
              },
              {
                key: 'total',
                header: 'Total Files',
                width: '100px',
                align: 'right',
                render: (row) => (
                  <span className="font-mono tabular-nums text-slate-300">
                    {formatNumber(row.totalFiles)}
                  </span>
                ),
              },
            ]}
          />
        )}
      </section>

      <section className="space-y-2.5">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Parse Failures
          </h2>
          <span className="text-[11px] text-slate-400 tabular-nums">
            {failuresState.error
              ? 'Error'
              : failuresState.data
                ? failures.length < failuresState.data.total
                  ? `Showing first ${failures.length} of ${failuresState.data.total}`
                  : `${failuresState.data.total} failed files`
                : 'Loading…'}
          </span>
        </div>
        {failuresState.error ? (
          <div
            role="alert"
            className="rounded-xl border border-rose-500/40 bg-rose-950/30 p-4 text-xs text-rose-200"
          >
            Failed to load parse failures: {failuresState.error}
          </div>
        ) : (
          <VirtualTable
            ariaLabel="Parse failures"
            rows={failures}
            getRowKey={(row) => row.fileId}
            viewportHeight={220}
            emptyMessage="Zero parse failures recorded."
            columns={[
              {
                key: 'relPath',
                header: 'File',
                width: 'minmax(200px, 2fr)',
                render: (row) => (
                  <span className="truncate font-mono text-[11px] text-slate-200" title={row.absPath}>
                    {row.relPath}
                  </span>
                ),
              },
              {
                key: 'provider',
                header: 'Provider',
                width: '90px',
                render: (row) => <span className="text-slate-400">{row.providerId}</span>,
              },
              {
                key: 'error',
                header: 'Error',
                width: 'minmax(200px, 2fr)',
                render: (row) => (
                  <span className="truncate text-rose-300" title={row.parseError ?? undefined}>
                    {row.parseError ?? 'Unknown error'}
                  </span>
                ),
              },
              {
                key: 'size',
                header: 'Size',
                width: '90px',
                align: 'right',
                render: (row) => (
                  <span className="font-mono tabular-nums text-slate-400">
                    {formatBytes(row.size)}
                  </span>
                ),
              },
            ]}
          />
        )}
      </section>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="panel-card space-y-3 p-5">
          <h2 className="text-sm font-semibold text-slate-100">Export Metrics</h2>
          <p className="text-xs text-slate-400">
            Save aggregated metrics locally as JSON (all 10 metrics) or RFC-4180 CSV.
          </p>
          {hasActiveFilters && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-indigo-500/30 bg-indigo-950/20 px-3 py-2 text-[11px] text-indigo-200">
              <span>Global filters are active.</span>
              <button
                type="button"
                aria-pressed={exportScope === 'all'}
                onClick={() => setExportScope('all')}
                className={`rounded px-2 py-0.5 font-medium ${
                  exportScope === 'all'
                    ? 'bg-indigo-600 text-white'
                    : 'bg-slate-900 text-slate-300 hover:bg-slate-800'
                }`}
              >
                Export all
              </button>
              <button
                type="button"
                aria-pressed={exportScope === 'filtered'}
                onClick={() => setExportScope('filtered')}
                className={`rounded px-2 py-0.5 font-medium ${
                  exportScope === 'filtered'
                    ? 'bg-indigo-600 text-white'
                    : 'bg-slate-900 text-slate-300 hover:bg-slate-800'
                }`}
              >
                Export filtered
              </button>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => handleExport('json')}
              className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-700"
            >
              Export JSON
            </button>
            <select
              aria-label="CSV metric"
              value={csvMetric}
              onChange={(e) => setCsvMetric(e.target.value as MetricName)}
              className="h-8 rounded-lg border border-slate-700 bg-slate-950 px-2.5 text-xs text-slate-200"
            >
              {METRIC_NAMES.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
            {csvMetric === 'token_usage_and_cost' && (
              <select
                aria-label="CSV view"
                value={csvView}
                onChange={(e) => setCsvView(e.target.value as 'byDay' | 'byModel')}
                className="h-8 rounded-lg border border-slate-700 bg-slate-950 px-2.5 text-xs text-slate-200"
              >
                <option value="byDay">By day</option>
                <option value="byModel">By model</option>
              </select>
            )}
            <button
              type="button"
              onClick={() => handleExport('csv')}
              className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-700"
            >
              Export CSV
            </button>
          </div>
        </section>

        <section className="panel-card space-y-3 border-rose-500/25 p-5">
          <h2 className="text-sm font-semibold text-rose-300">Danger Zone</h2>
          <p className="text-xs text-slate-400">
            Clears Turnstile&apos;s local SQLite index only. Source agent folders are never modified.
          </p>
          {!confirmPurge ? (
            <button
              type="button"
              onClick={() => setConfirmPurge(true)}
              className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-200 hover:bg-rose-500/20"
            >
              Purge Index
            </button>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handlePurgeConfirmed}
                className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-500"
              >
                Confirm Purge
              </button>
              <button
                type="button"
                onClick={() => setConfirmPurge(false)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-700"
              >
                Cancel
              </button>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
