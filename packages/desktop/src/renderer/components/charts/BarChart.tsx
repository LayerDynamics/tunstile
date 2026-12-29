export interface BarChartDatum {
  label: string;
  value: number;
  color?: string;
  meta?: string;
}

export interface BarChartProps {
  data: readonly BarChartDatum[];
  title?: string;
  ariaLabel?: string;
  height?: number;
  defaultColor?: string;
  valueFormatter?: (value: number) => string;
  emptyMessage?: string;
}

function safeFinite(val: number): number {
  return Number.isFinite(val) && val > 0 ? val : 0;
}

export function BarChart({
  data,
  title,
  ariaLabel,
  height = 220,
  defaultColor = '#6366f1',
  valueFormatter = (v) => String(Math.round(v * 100) / 100),
  emptyMessage = 'No data available',
}: BarChartProps) {
  const label = ariaLabel ?? title ?? 'Bar chart';

  if (data.length === 0) {
    return (
      <div className="panel-card flex h-full flex-col justify-between p-4">
        {title && (
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
            {title}
          </h3>
        )}
        <div
          className="flex flex-1 items-center justify-center rounded-lg border border-dashed border-slate-800 px-4 py-10 text-xs text-slate-500"
          style={{ minHeight: Math.max(120, height - 48) }}
        >
          {emptyMessage}
        </div>
      </div>
    );
  }

  const width = 560;
  const padTop = 20;
  const padRight = 16;
  const padBottom = 38;
  const padLeft = 48;
  const plotWidth = width - padLeft - padRight;
  const plotHeight = Math.max(80, height - padTop - padBottom);

  const values = data.map((d) => safeFinite(d.value));
  const rawMax = Math.max(...values, 0);
  const maxVal = rawMax > 0 ? rawMax : 1;

  const slotWidth = plotWidth / data.length;
  const barWidth = Math.max(6, Math.min(48, slotWidth * 0.62));
  const yTicks = [0, 0.5, 1];

  return (
    <div className="panel-card flex h-full flex-col p-4">
      {title && (
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
          {title}
        </h3>
      )}
      <svg
        role="img"
        aria-label={label}
        viewBox={`0 0 ${width} ${height}`}
        className="w-full"
        style={{ height }}
      >
        {yTicks.map((tick) => {
          const y = padTop + plotHeight * (1 - tick);
          const tickVal = maxVal * tick;
          return (
            <g key={tick}>
              <line
                x1={padLeft}
                y1={y}
                x2={width - padRight}
                y2={y}
                stroke="rgba(148,163,184,0.14)"
                strokeDasharray={tick === 0 ? undefined : '3 3'}
              />
              <text
                x={padLeft - 8}
                y={y + 4}
                textAnchor="end"
                className="fill-slate-500 text-[10px] tabular-nums"
              >
                {valueFormatter(tickVal)}
              </text>
            </g>
          );
        })}

        {data.map((item, idx) => {
          const val = safeFinite(item.value);
          const ratio = val / maxVal;
          const barHeight = val > 0 ? Math.max(2, ratio * plotHeight) : 0;
          const x = padLeft + idx * slotWidth + (slotWidth - barWidth) / 2;
          const y = padTop + plotHeight - barHeight;
          const fill = item.color ?? defaultColor;
          const labelX = padLeft + idx * slotWidth + slotWidth / 2;
          const truncatedLabel =
            item.label.length > 11 ? `${item.label.slice(0, 10)}…` : item.label;
          const showLabel =
            data.length <= 10 ||
            idx === 0 ||
            idx === data.length - 1 ||
            idx % Math.ceil(data.length / 8) === 0;

          return (
            <g key={`${item.label}-${idx}`}>
              <rect
                x={x}
                y={barHeight > 0 ? y : padTop + plotHeight - 1}
                width={barWidth}
                height={barHeight > 0 ? barHeight : 1}
                rx={3}
                fill={fill}
                fillOpacity={barHeight > 0 ? 0.9 : 0.2}
              >
                <title>
                  {item.label}: {valueFormatter(val)}
                  {item.meta ? ` (${item.meta})` : ''}
                </title>
              </rect>
              {showLabel && (
                <text
                  x={labelX}
                  y={height - 14}
                  textAnchor="middle"
                  className="fill-slate-400 text-[10px]"
                >
                  {truncatedLabel}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}
