export interface DonutSegment {
  label: string;
  value: number;
  color: string;
}

export interface DonutChartProps {
  segments: readonly DonutSegment[];
  title?: string;
  ariaLabel?: string;
  size?: number;
  centerLabel?: string;
  centerValue?: string;
  emptyMessage?: string;
}

function safePositive(val: number): number {
  return Number.isFinite(val) && val > 0 ? val : 0;
}

export function DonutChart({
  segments,
  title,
  ariaLabel,
  size = 172,
  centerLabel,
  centerValue,
  emptyMessage = 'No data available',
}: DonutChartProps) {
  const label = ariaLabel ?? title ?? 'Donut chart';
  const cleaned = segments.map((s) => ({ ...s, value: safePositive(s.value) }));
  const total = cleaned.reduce((acc, s) => acc + s.value, 0);

  if (cleaned.length === 0 || total <= 0) {
    return (
      <div className="panel-card flex h-full flex-col justify-between p-4">
        {title && (
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
            {title}
          </h3>
        )}
        <div className="flex flex-1 items-center justify-center rounded-lg border border-dashed border-slate-800 px-4 py-10 text-xs text-slate-500">
          {emptyMessage}
        </div>
      </div>
    );
  }

  const strokeWidth = Math.max(8, Math.round(size * 0.12));
  const radius = Math.max(12, Math.floor((size - strokeWidth) / 2 - 4));
  const center = size / 2;
  const circumference = 2 * Math.PI * radius;

  let offset = 0;
  const rings = cleaned
    .filter((s) => s.value > 0)
    .map((segment) => {
      const fraction = segment.value / total;
      const dashLength = fraction * circumference;
      const dashOffset = -offset;
      offset += dashLength;
      return { ...segment, fraction, dashLength, dashOffset };
    });

  return (
    <div className="panel-card flex h-full flex-col p-4">
      {title && (
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
          {title}
        </h3>
      )}
      <div className="flex flex-1 flex-wrap items-center justify-center gap-6">
        <div className="relative shrink-0" style={{ width: size, height: size }}>
          <svg
            role="img"
            aria-label={label}
            viewBox={`0 0 ${size} ${size}`}
            className="h-full w-full -rotate-90"
          >
            <circle
              cx={center}
              cy={center}
              r={radius}
              fill="none"
              stroke="rgba(148,163,184,0.12)"
              strokeWidth={strokeWidth}
            />
            {rings.map((ring) => (
              <circle
                key={ring.label}
                cx={center}
                cy={center}
                r={radius}
                fill="none"
                stroke={ring.color}
                strokeWidth={strokeWidth}
                strokeDasharray={`${ring.dashLength.toFixed(2)} ${circumference.toFixed(2)}`}
                strokeDashoffset={ring.dashOffset.toFixed(2)}
                strokeLinecap="butt"
              >
                <title>
                  {ring.label}: {ring.value} ({(ring.fraction * 100).toFixed(1)}%)
                </title>
              </circle>
            ))}
          </svg>
          {(centerLabel || centerValue) && (
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
              {centerValue && (
                <span className="text-xl font-semibold text-slate-100 tabular-nums">
                  {centerValue}
                </span>
              )}
              {centerLabel && (
                <span className="text-[11px] uppercase tracking-wider text-slate-400">
                  {centerLabel}
                </span>
              )}
            </div>
          )}
        </div>

        <ul className="min-w-[140px] space-y-2 text-xs">
          {cleaned.map((seg) => {
            const pct = total > 0 ? (seg.value / total) * 100 : 0;
            return (
              <li key={seg.label} className="flex items-center justify-between gap-4">
                <span className="inline-flex items-center gap-2 capitalize text-slate-300">
                  <span
                    className="h-2.5 w-2.5 rounded-sm"
                    style={{ backgroundColor: seg.color }}
                  />
                  {seg.label}
                </span>
                <span className="font-mono text-slate-400 tabular-nums">
                  {seg.value} ({pct.toFixed(1)}%)
                </span>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
