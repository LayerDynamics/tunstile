import { useCallback, useEffect, useRef, useState } from 'react';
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
  stale: boolean;
  reload: () => void;
}

const NUMBER_FORMATTER = new Intl.NumberFormat('en-US');

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        sorted[key] = canonicalize(entry);
      }
    }
    return sorted;
  }
  return value;
}

export function filtersKey(filters: unknown): string {
  return JSON.stringify(canonicalize(filters ?? {}));
}

function useAsyncQuery<T>(
  fetcher: () => Promise<T>,
  depsKey: string,
  refreshKey = 0,
): AsyncState<T> {
  const [data, setData] = useState<T | null>(null);
  const [dataKey, setDataKey] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [localTick, setLocalTick] = useState(0);
  const fetcherRef = useRef(fetcher);
  const loadedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    fetcherRef.current = fetcher;
  });

  const reload = useCallback(() => {
    setLocalTick((t) => t + 1);
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    if (loadedKeyRef.current !== depsKey) {
      setData(null);
    }

    fetcherRef
      .current()
      .then((result) => {
        if (active) {
          loadedKeyRef.current = depsKey;
          setData(result);
          setDataKey(depsKey);
        }
      })
      .catch((err: unknown) => {
        if (active) {
          loadedKeyRef.current = depsKey;
          setError(err instanceof Error ? err.message : String(err));
          setData(null);
          setDataKey(depsKey);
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
  }, [depsKey, refreshKey, localTick]);

  const keyMatches = dataKey === depsKey;
  const visibleData = keyMatches ? data : null;
  const stale = loading && visibleData !== null;

  return { data: visibleData, loading, error: keyMatches ? error : null, stale, reload };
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
  return NUMBER_FORMATTER.format(value);
}

export function formatCompact(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const abs = Math.abs(value);
  const sign = value < 0 ? '-' : '';
  if (abs >= 999_500) return `${sign}${(abs / 1_000_000).toFixed(1)}M`;
  if (abs >= 999.5) return `${sign}${(abs / 1_000).toFixed(1)}k`;
  const rounded = Math.round(abs);
  return rounded === 0 ? '0' : `${sign}${rounded}`;
}

export function formatCurrency(value: number): string {
  if (!Number.isFinite(value)) return '$0.00';
  const abs = Math.abs(value);
  if (value === 0 || (value < 0 && abs < 0.005)) return '$0.00';
  if (value > 0 && value < 0.01) {
    return value < 0.00005 ? '$0.00' : `$${value.toFixed(4)}`;
  }
  const sign = value < 0 ? '-' : '';
  return `${sign}$${abs.toFixed(2)}`;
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
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${unit}`;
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
