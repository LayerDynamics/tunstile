import { useEffect, useRef, useState } from 'react';
import type { QueryFilters, ScanProgress } from '../shared/ipc-types.js';
import { FilterBar } from './components/FilterBar.js';
import { useRoots, useWorkspaces } from './hooks/useMetrics.js';
import { EvaluationView } from './views/EvaluationView.js';
import { OverviewView } from './views/OverviewView.js';
import { RootsView } from './views/RootsView.js';
import { SessionDetailView } from './views/SessionDetailView.js';

type ActiveTab = 'overview' | 'evaluation' | 'roots';

interface WorkerErrorState {
  source: 'scan' | 'watch' | 'ipc';
  message: string;
}

export function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>('overview');
  const [filters, setFilters] = useState<QueryFilters>({});
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [scanProgress, setScanProgress] = useState<ScanProgress | null>(null);
  const [isScanning, setIsScanning] = useState(false);
  const [watchEnabled, setWatchEnabled] = useState(false);
  const [workerError, setWorkerError] = useState<WorkerErrorState | null>(null);

  const liveScanEventRef = useRef(false);
  const liveWatchEventRef = useRef(false);

  const workspacesState = useWorkspaces(filters.providerId, refreshKey);
  const rootsState = useRoots(refreshKey);

  useEffect(() => {
    let mounted = true;
    const getState = window.turnstile.scan.getState;
    if (typeof getState === 'function') {
      getState()
        .then((state) => {
          if (!mounted || !state) return;
          if (!liveScanEventRef.current) {
            setIsScanning(Boolean(state.isScanning));
          }
          if (!liveWatchEventRef.current) {
            setWatchEnabled(Boolean(state.watchEnabled));
          }
        })
        .catch(() => undefined);
    }

    const offProgress = window.turnstile.scan.onProgress((progress) => {
      liveScanEventRef.current = true;
      setIsScanning(true);
      setWorkerError((prev) => (prev?.source === 'scan' ? null : prev));
      setScanProgress(progress);
    });
    const offComplete = window.turnstile.scan.onComplete(() => {
      liveScanEventRef.current = true;
      setIsScanning(false);
      setWorkerError((prev) => (prev?.source === 'scan' ? null : prev));
      setRefreshKey((k) => k + 1);
    });
    const offWatch = window.turnstile.watch.onUpdate((event) => {
      if (event.type === 'error') {
        if (event.relPath === 'scan' || event.relPath === 'worker_exit') {
          liveScanEventRef.current = true;
          setIsScanning(false);
          setScanProgress(null);
        }
        if (event.relPath === 'worker_exit' || event.relPath === 'set_watch') {
          liveWatchEventRef.current = true;
          setWatchEnabled(false);
        }
        const source: WorkerErrorState['source'] =
          event.relPath === 'scan' ? 'scan' : event.relPath === 'ipc' ? 'ipc' : 'watch';
        setWorkerError({
          source,
          message: event.message ?? 'Background worker encountered an error.',
        });
        return;
      }
      setRefreshKey((k) => k + 1);
    });

    return () => {
      mounted = false;
      offProgress();
      offComplete();
      offWatch();
    };
  }, []);

  const handlePurged = () => {
    liveScanEventRef.current = true;
    liveWatchEventRef.current = true;
    setWatchEnabled(false);
    setIsScanning(false);
    setScanProgress(null);
    setWorkerError(null);
  };

  const handleToggleWatch = async (enabled: boolean) => {
    liveWatchEventRef.current = true;
    try {
      const applied = await window.turnstile.watch.set(enabled);
      setWatchEnabled(applied);
    } catch (err) {
      setWorkerError({
        source: 'ipc',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleSelectTab = (tab: ActiveTab) => {
    setActiveTab(tab);
    setSelectedSessionId(null);
  };

  const providers = (rootsState.data ?? []).map((r) => r.providerId);

  const navItems: Array<{ id: ActiveTab; label: string }> = [
    { id: 'overview', label: 'Overview' },
    { id: 'evaluation', label: 'Evaluation' },
    { id: 'roots', label: 'Roots & Scans' },
  ];

  return (
    <div className="flex h-screen flex-col bg-slate-950 text-slate-100">
      <header className="flex shrink-0 items-center justify-between gap-4 border-b border-slate-800/80 bg-slate-950 px-6 py-3">
        <div className="flex items-center gap-6">
          <div className="flex items-center gap-2.5">
            <span
              aria-hidden="true"
              className="flex h-7 w-7 items-center justify-center rounded-lg bg-indigo-600/25 text-indigo-300 ring-1 ring-inset ring-indigo-500/40"
            >
              <svg viewBox="0 0 20 20" fill="none" className="h-4 w-4">
                <path
                  d="M4 10h12M10 4l6 6-6 6"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </span>
            <span className="text-sm font-semibold tracking-tight text-slate-100">
              Turnstile
            </span>
            <span className="rounded border border-slate-800 bg-slate-900 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider text-slate-400">
              Local
            </span>
          </div>

          <nav className="flex items-center gap-1" aria-label="Primary navigation">
            {navItems.map((item) => {
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-current={active ? 'page' : undefined}
                  onClick={() => handleSelectTab(item.id)}
                  className={`rounded-lg px-3 py-1.5 text-xs font-medium transition focus:outline-none focus:ring-2 focus:ring-indigo-500/40 ${
                    active
                      ? 'bg-indigo-600/20 text-indigo-200 ring-1 ring-inset ring-indigo-500/30'
                      : 'text-slate-400 hover:bg-slate-900 hover:text-slate-200'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </nav>
        </div>

        <div className="flex items-center gap-2 text-[11px]">
          {isScanning && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-indigo-500/40 bg-indigo-950/50 px-2.5 py-1 text-indigo-200">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-indigo-400" />
              Scanning…
            </span>
          )}
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 ${
              watchEnabled
                ? 'border-emerald-500/35 bg-emerald-950/40 text-emerald-300'
                : 'border-slate-800 bg-slate-900 text-slate-400'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                watchEnabled ? 'bg-emerald-400' : 'bg-slate-500'
              }`}
            />
            {watchEnabled ? 'Watching' : 'Watch off'}
          </span>
        </div>
      </header>

      {activeTab !== 'roots' && !selectedSessionId && (
        <FilterBar
          filters={filters}
          providers={providers}
          workspaces={workspacesState.data ?? []}
          onChange={setFilters}
        />
      )}

      {(rootsState.error || workspacesState.error) && (
        <div
          role="alert"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-amber-500/40 bg-amber-950/40 px-6 py-2 text-xs text-amber-100"
        >
          <span>
            {rootsState.error && `Failed to load source roots: ${rootsState.error}`}
            {rootsState.error && workspacesState.error && ' · '}
            {workspacesState.error && `Failed to load workspaces: ${workspacesState.error}`}
          </span>
        </div>
      )}

      {workerError && (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-3 border-b border-rose-500/40 bg-rose-950/50 px-6 py-2.5 text-xs text-rose-100"
        >
          <span>{workerError.message}</span>
          <button
            type="button"
            onClick={() => setWorkerError(null)}
            className="rounded border border-rose-400/40 px-2 py-0.5 text-[11px] font-medium text-rose-100 hover:bg-rose-500/20"
          >
            Dismiss
          </button>
        </div>
      )}

      <main className="scroll-thin flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto max-w-[1440px]">
          {activeTab === 'overview' && (
            <OverviewView
              filters={filters}
              refreshKey={refreshKey}
              onNavigateToRoots={() => handleSelectTab('roots')}
            />
          )}

          {activeTab === 'evaluation' && !selectedSessionId && (
            <EvaluationView
              filters={filters}
              refreshKey={refreshKey}
              onSelectSession={(id) => setSelectedSessionId(id)}
            />
          )}

          {activeTab === 'evaluation' && selectedSessionId && (
            <SessionDetailView
              sessionId={selectedSessionId}
              refreshKey={refreshKey}
              onBack={() => setSelectedSessionId(null)}
            />
          )}

          {activeTab === 'roots' && (
            <RootsView
              filters={filters}
              onDataChanged={() => setRefreshKey((k) => k + 1)}
              onPurged={handlePurged}
              scanProgress={scanProgress}
              isScanning={isScanning}
              watchEnabled={watchEnabled}
              onToggleWatch={(enabled) => void handleToggleWatch(enabled)}
              refreshKey={refreshKey}
            />
          )}
        </div>
      </main>
    </div>
  );
}
