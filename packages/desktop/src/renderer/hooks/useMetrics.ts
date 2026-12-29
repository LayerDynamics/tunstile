import { useCallback, useEffect, useState } from 'react';
import type {
  EvaluationSummary,
  ListParseFailuresFilters,
  ListSessionsFilters,
  OverviewSummary,
  ParseFailureItem,
  QueryFilters,
  SessionDetail,
  SessionListItem,
  SourceRootRecord,
  WorkspaceRecord,
} from '../../shared/ipc-types.js';

export interface AsyncState<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  reload: () => void;
}

function filtersKey(filters: unknown): string {
  return JSON.stringify(filters ?? {});
}

function useAsyncQuery<T>(
  fetcher: () => Promise<T>,
  depsKey: string,
  refreshKey = 0,
): AsyncState<T> {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [localTick, setLocalTick] = useState(0);

  const reload = useCallback(() => {
    setLocalTick((t) => t + 1);
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    fetcher()
      .then((result) => {
        if (active) {
          setData(result);
        }
      })
      .catch((err: unknown) => {
        if (active) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (active) {
          setLoading(false);
        }
      });

    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [depsKey, refreshKey, localTick]);

  return { data, loading, error, reload };
}

export function useOverview(
  filters: QueryFilters,
  refreshKey = 0,
): AsyncState<OverviewSummary> {
  const key = filtersKey(filters);
  return useAsyncQuery(() => window.turnstile.metrics.overview(filters), key, refreshKey);
}

export function useEvaluation(
  filters: QueryFilters,
  refreshKey = 0,
): AsyncState<EvaluationSummary> {
  const key = filtersKey(filters);
  return useAsyncQuery(() => window.turnstile.metrics.evaluation(filters), key, refreshKey);
}

export function useSessions(
  filters: ListSessionsFilters,
  refreshKey = 0,
): AsyncState<{ rows: SessionListItem[]; total: number }> {
  const key = filtersKey(filters);
  return useAsyncQuery(() => window.turnstile.metrics.sessions(filters), key, refreshKey);
}

export function useSessionDetail(
  sessionId: string,
  refreshKey = 0,
): AsyncState<SessionDetail | null> {
  return useAsyncQuery(
    () => window.turnstile.metrics.sessionDetail(sessionId),
    sessionId,
    refreshKey,
  );
}

export function useParseFailures(
  filters: ListParseFailuresFilters = {},
  refreshKey = 0,
): AsyncState<{ rows: ParseFailureItem[]; total: number }> {
  const key = filtersKey(filters);
  return useAsyncQuery(
    () => window.turnstile.metrics.parseFailures(filters),
    key,
    refreshKey,
  );
}

export function useWorkspaces(
  providerId?: string,
  refreshKey = 0,
): AsyncState<WorkspaceRecord[]> {
  return useAsyncQuery(
    () => window.turnstile.metrics.workspaces(providerId),
    providerId ?? '__all__',
    refreshKey,
  );
}

export function useRoots(refreshKey = 0): AsyncState<SourceRootRecord[]> {
  return useAsyncQuery(() => window.turnstile.roots.list(), 'roots', refreshKey);
}

export function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return '0';
  return new Intl.NumberFormat('en-US').format(value);
}

export function formatCompact(value: number): string {
  if (!Number.isFinite(value)) return '0';
  if (Math.abs(value) >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (Math.abs(value) >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

export function formatCurrency(value: number): string {
  if (!Number.isFinite(value)) return '$0.00';
  return `$${value.toFixed(value > 0 && value < 0.01 ? 4 : 2)}`;
}

export function formatPct(value: number): string {
  if (!Number.isFinite(value)) return '0.0%';
  return `${value.toFixed(1)}%`;
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const remSec = Math.round(sec % 60);
  return `${min}m ${remSec}s`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / Math.pow(1024, exp);
  const unit = units[exp] ?? 'B';
  return `${val >= 100 || exp === 0 ? Math.round(val) : val.toFixed(1)} ${unit}`;
}

export function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}
