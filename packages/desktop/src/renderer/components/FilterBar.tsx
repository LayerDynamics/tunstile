import type { QueryFilters, WorkspaceRecord } from '../../shared/ipc-types.js';

export interface FilterBarProps {
  filters: QueryFilters;
  providers: readonly string[];
  workspaces: readonly WorkspaceRecord[];
  onChange: (next: QueryFilters) => void;
}

export function FilterBar({ filters, providers, workspaces, onChange }: FilterBarProps) {
  const providerOptions = Array.from(new Set(['codex', ...providers])).sort();

  const updateFilter = (patch: {
    providerId?: string;
    workspaceId?: string;
    since?: string;
    until?: string;
  }) => {
    const next: QueryFilters = {};
    const providerId = patch.providerId !== undefined ? patch.providerId : filters.providerId;
    const workspaceId = patch.workspaceId !== undefined ? patch.workspaceId : filters.workspaceId;
    const since = patch.since !== undefined ? patch.since : filters.since;
    const until = patch.until !== undefined ? patch.until : filters.until;

    if (providerId) next.providerId = providerId;
    if (workspaceId) next.workspaceId = workspaceId;
    if (since) next.since = since;
    if (until) next.until = until;
    if (filters.rootId !== undefined) next.rootId = filters.rootId;

    onChange(next);
  };

  const hasFilters = Boolean(
    filters.providerId || filters.workspaceId || filters.since || filters.until,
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
          onChange={(e) => updateFilter({ providerId: e.target.value })}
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
          onChange={(e) => updateFilter({ workspaceId: e.target.value })}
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
        Since
        <input
          type="date"
          aria-label="Since"
          value={filters.since ? filters.since.slice(0, 10) : ''}
          onChange={(e) => updateFilter({ since: e.target.value })}
          className="h-8 rounded-lg border border-slate-700/80 bg-slate-900 px-2.5 text-xs font-normal normal-case tracking-normal text-slate-100 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/30"
        />
      </label>

      <label className="flex flex-col gap-1 text-[11px] font-medium uppercase tracking-wider text-slate-400">
        Until
        <input
          type="date"
          aria-label="Until"
          value={filters.until ? filters.until.slice(0, 10) : ''}
          onChange={(e) => updateFilter({ until: e.target.value })}
          className="h-8 rounded-lg border border-slate-700/80 bg-slate-900 px-2.5 text-xs font-normal normal-case tracking-normal text-slate-100 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/30"
        />
      </label>

      {hasFilters && (
        <button
          type="button"
          onClick={() => onChange({})}
          className="h-8 rounded-lg border border-slate-700/80 bg-slate-900 px-3 text-xs font-medium text-slate-300 transition hover:border-slate-600 hover:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
        >
          Reset filters
        </button>
      )}
    </div>
  );
}
