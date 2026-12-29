import type { AdapterCoverage } from '../../shared/ipc-types.js';

export interface CoverageBannerProps {
  coverage: readonly AdapterCoverage[];
  onInspectRoots?: (() => void) | undefined;
}

export function CoverageBanner({ coverage, onInspectRoots }: CoverageBannerProps) {
  const lowCoverage = coverage.filter(
    (entry) => entry.totalFiles > 0 && (entry.coveragePct < 90 || entry.needsRemediation),
  );

  if (lowCoverage.length === 0) {
    return null;
  }

  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-950/35 px-4 py-3 text-sm text-amber-100"
    >
      <div className="flex items-start gap-3">
        <svg
          aria-hidden="true"
          viewBox="0 0 20 20"
          fill="currentColor"
          className="mt-0.5 h-5 w-5 shrink-0 text-amber-400"
        >
          <path
            fillRule="evenodd"
            d="M8.485 2.495c.673-1.167 2.357-1.167 3.03 0l6.28 10.875c.673 1.167-.17 2.625-1.516 2.625H3.72c-1.347 0-2.189-1.458-1.515-2.625L8.485 2.495zM10 6a.75.75 0 01.75.75v3.5a.75.75 0 01-1.5 0v-3.5A.75.75 0 0110 6zm0 9a1 1 0 100-2 1 1 0 000 2z"
            clipRule="evenodd"
          />
        </svg>
        <div>
          <p className="font-semibold text-amber-200">
            Adapter coverage below 90% threshold
          </p>
          <p className="mt-0.5 text-xs text-amber-100/80">
            {lowCoverage
              .map(
                (entry) =>
                  `${entry.providerId}: ${entry.coveragePct.toFixed(1)}% (${entry.parsedFiles}/${entry.totalFiles} parsed, ${entry.failedFiles} failed)`,
              )
              .join(' · ')}
          </p>
        </div>
      </div>

      {onInspectRoots && (
        <button
          type="button"
          onClick={onInspectRoots}
          className="rounded-lg border border-amber-400/40 bg-amber-500/15 px-3 py-1.5 text-xs font-medium text-amber-100 transition hover:bg-amber-500/25 focus:outline-none focus:ring-2 focus:ring-amber-400/60"
        >
          Review parse failures
        </button>
      )}
    </div>
  );
}
