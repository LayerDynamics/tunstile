import { useEffect, useState } from 'react';
import type { QueryFilters, WorkspaceRecord } from '../../shared/ipc-types.js';

export interface FilterBarProps {
  filters: QueryFilters;
  providers: readonly string[];
  workspaces: readonly WorkspaceRecord[];
  onChange: (next: QueryFilters) => void;
}

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

function toUtcDateInput(iso: string | undefined): string {
  if (!iso) return '';
  if (DATE_ONLY_RE.test(iso)) return iso;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return iso.slice(0, 10);
  }
  return parsed.toISOString().slice(0, 10);
}

export function FilterBar({ filters, providers, workspaces, onChange }: FilterBarProps) {
  const providerSet = new Set(providers);
  if (filters.providerId) {
    providerSet.add(filters.providerId);
  }
  const providerOptions = Array.from(providerSet).sort();

  const [sinceDraft, setSinceDraft] = useState(() => toUtcDateInput(filters.since));
  const [untilDraft, setUntilDraft] = useState(() => toUtcDateInput(filters.until));
  const [rangeError, setRangeError] = useState<string | null>(null);

  useEffect(() => {
    setSinceDraft(toUtcDateInput(filters.since));
  }, [filters.since]);

  useEffect(() => {
    setUntilDraft(toUtcDateInput(filters.until));
  }, [filters.until]);

  const applyFilter = (patch: {
    providerId?: string;
    workspaceId?: string;
    since?: string;
    until?: string;
  }) => {
    const nextSince = patch.since !== undefined ? patch.since : sinceDraft;
    const nextUntil = patch.until !== undefined ? patch.until : untilDraft;

    const isDateInvalid = Boolean(nextSince && nextUntil && nextSince > nextUntil);
    if (isDateInvalid && patch.providerId === undefined && patch.workspaceId === undefined) {
      setRangeError('Since date cannot be after Until date (UTC).');
      return;
    }
    if (!isDateInvalid) {
      setRangeError(null);
    } else {
      setRangeError('Since date cannot be after Until date (UTC).');
    }

    const next: QueryFilters = {};
    const providerId = patch.providerId !== undefined ? patch.providerId : filters.providerId;
    const workspaceId =
      patch.workspaceId !== undefined
        ? patch.workspaceId
        : patch.providerId !== undefined
          ? undefined
          : filters.workspaceId;

    if (providerId) next.providerId = providerId;
    if (workspaceId) next.workspaceId = workspaceId;
    if (!isDateInvalid) {
      if (nextSince) {
        next.since = DATE_ONLY_RE.test(nextSince) ? `${nextSince}T00:00:00.000Z` : nextSince;
      }
      if (nextUntil) {
        next.until = DATE_ONLY_RE.test(nextUntil) ? `${nextUntil}T23:59:59.999Z` : nextUntil;
      }
    } else {
      if (filters.since) next.since = filters.since;
      if (filters.until) next.until = filters.until;
    }
    if (filters.rootId !== undefined) next.rootId = filters.rootId;

    onChange(next);
  };

  const handleSinceChange = (val: string) => {
    setSinceDraft(val);
    applyFilter({ since: val });
  };

  const handleUntilChange = (val: string) => {
    setUntilDraft(val);
    applyFilter({ until: val });
  };

  const handleReset = () => {
    setSinceDraft('');
    setUntilDraft('');
    setRangeError(null);
    onChange({});
  };

  const hasFilters = Boolean(
    filters.providerId ||
      filters.workspaceId ||
      filters.since ||
      filters.until ||
      filters.rootId !== undefined ||
      sinceDraft ||
      untilDraft,
  );

  return (
    <div
      className="flex flex-wrap items-end gap-3 border-b border-slate-800/80 bg-slate-950/60 px-6 py-3"
      role="region"
      aria-label="Global metric filters"
    >
      <label className="flex flex-col gap-1 text-[11px] font-medium uppercase tracking-wider text-slate-400">
        Provider
        <select
          aria-label="Provider"
          value={filters.providerId ?? ''}
          onChange={(e) => applyFilter({ providerId: e.target.value, workspaceId: '' })}
          className="h-8 min-w-[130px] rounded-lg border border-slate-700/80 bg-slate-900 px-2.5 text-xs font-normal normal-case tracking-normal text-slate-100 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/30"
        >
          <option value="">All providers</option>
          {providerOptions.map((id) => (
            <option key={id} value={id}>
              {id}
            </option>
          ))}
        </select>
      </label>

      <label className="flex flex-col gap-1 text-[11px] font-medium uppercase tracking-wider text-slate-400">
        Workspace
        <select
          aria-label="Workspace"
          value={filters.workspaceId ?? ''}
          onChange={(e) => applyFilter({ workspaceId: e.target.value })}
          className="h-8 min-w-[200px] max-w-[300px] rounded-lg border border-slate-700/80 bg-slate-900 px-2.5 text-xs font-normal normal-case tracking-normal text-slate-100 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/30"
        >
          <option value="">All workspaces</option>
          {workspaces.map((ws) => (
            <option key={ws.id} value={ws.id}>
              {ws.path}
            </option>
          ))}
        </select>
      </label>

      <label className="flex flex-col gap-1 text-[11px] font-medium uppercase tracking-wider text-slate-400">
        Since (UTC)
        <input
          type="date"
          aria-label="Since (UTC)"
          aria-invalid={rangeError !== null}
          value={sinceDraft}
          onChange={(e) => handleSinceChange(e.target.value)}
          className={`h-8 rounded-lg border bg-slate-900 px-2.5 text-xs font-normal normal-case tracking-normal text-slate-100 focus:outline-none focus:ring-2 ${
            rangeError
              ? 'border-rose-500/70 focus:border-rose-500 focus:ring-rose-500/30'
              : 'border-slate-700/80 focus:border-indigo-500 focus:ring-indigo-500/30'
          }`}
        />
      </label>

      <label className="flex flex-col gap-1 text-[11px] font-medium uppercase tracking-wider text-slate-400">
        Until (UTC)
        <input
          type="date"
          aria-label="Until (UTC)"
          aria-invalid={rangeError !== null}
          value={untilDraft}
          onChange={(e) => handleUntilChange(e.target.value)}
          className={`h-8 rounded-lg border bg-slate-900 px-2.5 text-xs font-normal normal-case tracking-normal text-slate-100 focus:outline-none focus:ring-2 ${
            rangeError
              ? 'border-rose-500/70 focus:border-rose-500 focus:ring-rose-500/30'
              : 'border-slate-700/80 focus:border-indigo-500 focus:ring-indigo-500/30'
          }`}
        />
      </label>

      {hasFilters && (
        <button
          type="button"
          onClick={handleReset}
          className="h-8 rounded-lg border border-slate-700/80 bg-slate-900 px-3 text-xs font-medium text-slate-300 transition hover:border-slate-600 hover:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
        >
          Reset filters
        </button>
      )}

      {rangeError && (
        <span role="alert" className="w-full text-xs text-rose-300">
          {rangeError}
        </span>
      )}
    </div>
  );
}
