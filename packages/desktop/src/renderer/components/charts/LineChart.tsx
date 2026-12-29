import { useId } from 'react';

export interface LineChartPoint {
  label: string;
  value: number;
}

export interface LineChartProps {
  data: readonly LineChartPoint[];
  secondaryData?: readonly LineChartPoint[];
  primaryLabel?: string;
  secondaryLabel?: string;
  title?: string;
  ariaLabel?: string;
  height?: number;
  color?: string;
  secondaryColor?: string;
  valueFormatter?: (value: number) => string;
  emptyMessage?: string;
}

function safeFinite(val: number): number {
  return Number.isFinite(val) && val > 0 ? val : 0;
}

export function LineChart({
  data,
  secondaryData,
  primaryLabel,
  secondaryLabel,
  title,
  ariaLabel,
  height = 220,
  color = '#6366f1',
  secondaryColor = '#10b981',
  valueFormatter = (v) => String(Math.round(v * 100) / 100),
  emptyMessage = 'No trend data available',
}: LineChartProps) {
  const label = ariaLabel ?? title ?? 'Line chart';
  const reactId = useId();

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
  const padRight = 18;
  const padBottom = 38;
  const padLeft = 48;
  const plotWidth = width - padLeft - padRight;
  const plotHeight = Math.max(80, height - padTop - padBottom);

  const primaryValues = data.map((d) => safeFinite(d.value));
  const secondaryValues = (secondaryData ?? []).map((d) => safeFinite(d.value));
  const rawMax = Math.max(...primaryValues, ...secondaryValues, 0);
  const maxVal = rawMax > 0 ? rawMax : 1;

  const getX = (idx: number, total: number): number => {
    if (total <= 1) return padLeft + plotWidth / 2;
    return padLeft + (idx / (total - 1)) * plotWidth;
  };

  const getY = (val: number): number => {
    return padTop + plotHeight * (1 - safeFinite(val) / maxVal);
  };

  const buildPath = (points: readonly LineChartPoint[]): string =>
    points
      .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${getX(idx, points.length).toFixed(2)} ${getY(pt.value).toFixed(2)}`)
      .join(' ');

  const areaPath =
    data.length > 1
      ? `${buildPath(data)} L ${getX(data.length - 1, data.length).toFixed(2)} ${(padTop + plotHeight).toFixed(2)} L ${getX(0, data.length).toFixed(2)} ${(padTop + plotHeight).toFixed(2)} Z`
      : '';

  const yTicks = [0, 0.5, 1];
  const gradientId = `line-grad-${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  return (
    <div className="panel-card flex h-full flex-col p-4">
      <div className="mb-2 flex items-center justify-between gap-2">
        {title && (
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            {title}
          </h3>
        )}
        {(primaryLabel || secondaryLabel) && (
          <div className="flex items-center gap-3 text-[11px] text-slate-400">
            {primaryLabel && (
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full" style={{ backgroundColor: color }} />
                {primaryLabel}
              </span>
            )}
            {secondaryLabel && secondaryData && secondaryData.length > 0 && (
              <span className="inline-flex items-center gap-1.5">
                <span
                  className="h-2 w-2 rounded-full"
                  style={{ backgroundColor: secondaryColor }}
                />
                {secondaryLabel}
              </span>
            )}
          </div>
        )}
      </div>

      <svg
        role="img"
        aria-label={label}
        viewBox={`0 0 ${width} ${height}`}
        className="w-full"
        style={{ height }}
      >
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.28" />
            <stop offset="100%" stopColor={color} stopOpacity="0.02" />
          </linearGradient>
        </defs>

        {yTicks.map((tick) => {
          const y = padTop + plotHeight * (1 - tick);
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
                {valueFormatter(maxVal * tick)}
              </text>
            </g>
          );
        })}

        {areaPath && <path d={areaPath} fill={`url(#${gradientId})`} />}

        {data.length > 1 && (
          <path
            d={buildPath(data)}
            fill="none"
            stroke={color}
            strokeWidth={2.2}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}

        {secondaryData && secondaryData.length > 1 && (
          <path
            d={buildPath(secondaryData)}
            fill="none"
            stroke={secondaryColor}
            strokeWidth={1.8}
            strokeDasharray="4 3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}

        {secondaryData &&
          secondaryData.map((pt, idx) => {
            const cx = getX(idx, secondaryData.length);
            const cy = getY(pt.value);
            return (
              <circle
                key={`sec-${pt.label}-${idx}`}
                cx={cx}
                cy={cy}
                r={secondaryData.length <= 20 ? 3 : 1.75}
                fill={secondaryColor}
              >
                <title>
                  {pt.label}: {valueFormatter(safeFinite(pt.value))}
                </title>
              </circle>
            );
          })}

        {data.map((pt, idx) => {
          const cx = getX(idx, data.length);
          const cy = getY(pt.value);
          const showLabel =
            data.length <= 7 ||
            idx === 0 ||
            idx === data.length - 1 ||
            idx % Math.ceil(data.length / 6) === 0;
          const shortLabel = pt.label.length >= 10 ? pt.label.slice(5, 10) : pt.label;
          return (
            <g key={`${pt.label}-${idx}`}>
              <circle cx={cx} cy={cy} r={data.length <= 20 ? 3.5 : 2} fill={color}>
                <title>
                  {pt.label}: {valueFormatter(safeFinite(pt.value))}
                </title>
              </circle>
              {showLabel && (
                <text
                  x={cx}
                  y={height - 14}
                  textAnchor="middle"
                  className="fill-slate-400 text-[10px] tabular-nums"
                >
                  {shortLabel}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}
