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

const ISO_DATE_PREFIX_RE = /^\d{4}-\d{2}-\d{2}/;

function safeFinite(val: number): number {
  return Number.isFinite(val) && val > 0 ? val : 0;
}

function formatAxisLabel(raw: string): string {
  return ISO_DATE_PREFIX_RE.test(raw) ? raw.slice(5, 10) : raw;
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
  const safeSecondary = secondaryData ?? [];

  if (data.length === 0 && safeSecondary.length === 0) {
    return (
      <div className="panel-card flex h-full flex-col justify-between p-4">
        {title && (
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
            {title}
          </h3>
        )}
        <div
          className="flex flex-1 items-center justify-center rounded-lg border border-dashed border-slate-800 px-4 py-10 text-xs text-slate-400"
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

  const axisPoints = data.length > 0 ? data : safeSecondary;
  const labelToIndex = new Map<string, number>();
  axisPoints.forEach((pt, idx) => {
    if (!labelToIndex.has(pt.label)) {
      labelToIndex.set(pt.label, idx);
    }
  });
  const totalSlots = axisPoints.length;

  const alignedSecondary = safeSecondary
    .map((pt, fallbackIdx) => {
      const mappedIdx = labelToIndex.get(pt.label);
      if (mappedIdx !== undefined) {
        return { pt, idx: mappedIdx };
      }
      if (data.length === 0) {
        return { pt, idx: fallbackIdx };
      }
      return null;
    })
    .filter((entry): entry is { pt: LineChartPoint; idx: number } => entry !== null);

  const primaryValues = data.map((d) => safeFinite(d.value));
  const secondaryValues = alignedSecondary.map((e) => safeFinite(e.pt.value));
  const allValues = [...primaryValues, ...secondaryValues];
  const rawMin = allValues.length > 0 ? Math.min(...allValues) : 0;
  const rawMax = allValues.length > 0 ? Math.max(...allValues, 0) : 0;
  const maxVal = rawMax > 0 ? rawMax : 1;

  const yTicks = [0, 0.5, 1];
  const maxTickLen = Math.max(...yTicks.map((t) => valueFormatter(maxVal * t).length), 1);
  const padLeft = Math.max(48, Math.ceil(maxTickLen * 6.8 + 16));
  const plotWidth = width - padLeft - padRight;
  const plotHeight = Math.max(80, height - padTop - padBottom);

  const getX = (idx: number, total: number): number => {
    if (total <= 1) return padLeft + plotWidth / 2;
    return padLeft + (idx / (total - 1)) * plotWidth;
  };

  const getY = (val: number): number => {
    return padTop + plotHeight * (1 - safeFinite(val) / maxVal);
  };

  const buildIndexedPath = (entries: readonly { pt: LineChartPoint; idx: number }[]): string =>
    entries
      .map(
        (entry, i) =>
          `${i === 0 ? 'M' : 'L'} ${getX(entry.idx, totalSlots).toFixed(2)} ${getY(entry.pt.value).toFixed(2)}`,
      )
      .join(' ');

  const primaryEntries = data.map((pt, idx) => ({ pt, idx }));
  const areaPath =
    primaryEntries.length > 1
      ? `${buildIndexedPath(primaryEntries)} L ${getX(primaryEntries.length - 1, totalSlots).toFixed(2)} ${(padTop + plotHeight).toFixed(2)} L ${getX(0, totalSlots).toFixed(2)} ${(padTop + plotHeight).toFixed(2)} Z`
      : '';

  const gradientId = `line-grad-${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const step = axisPoints.length <= 7 ? 1 : Math.ceil(axisPoints.length / 6);
  const summaryDesc = `${label}: ${totalSlots} ${totalSlots === 1 ? 'point' : 'points'}, min ${valueFormatter(rawMin)}, max ${valueFormatter(rawMax)}`;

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
            {primaryLabel && data.length > 0 && (
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full" style={{ backgroundColor: color }} />
                {primaryLabel}
              </span>
            )}
            {secondaryLabel && alignedSecondary.length > 0 && (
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
        className="h-auto w-full"
      >
        <desc>{summaryDesc}</desc>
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
                className="fill-slate-400 text-[10px] tabular-nums"
              >
                {valueFormatter(maxVal * tick)}
              </text>
            </g>
          );
        })}

        {areaPath && <path d={areaPath} fill={`url(#${gradientId})`} />}

        {primaryEntries.length > 1 && (
          <path
            d={buildIndexedPath(primaryEntries)}
            fill="none"
            stroke={color}
            strokeWidth={2.2}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}

        {alignedSecondary.length > 1 && (
          <path
            d={buildIndexedPath(alignedSecondary)}
            fill="none"
            stroke={secondaryColor}
            strokeWidth={1.8}
            strokeDasharray="4 3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}

        {alignedSecondary.map(({ pt, idx }, arrIdx) => {
          const cx = getX(idx, totalSlots);
          const cy = getY(pt.value);
          return (
            <circle
              key={`sec-${pt.label}-${arrIdx}`}
              data-series="secondary"
              data-label={pt.label}
              cx={cx}
              cy={cy}
              r={alignedSecondary.length <= 20 ? 3 : 1.75}
              fill={secondaryColor}
            >
              <title>
                {pt.label}: {valueFormatter(safeFinite(pt.value))}
              </title>
            </circle>
          );
        })}

        {primaryEntries.map(({ pt, idx }) => {
          const cx = getX(idx, totalSlots);
          const cy = getY(pt.value);
          return (
            <circle
              key={`pri-${pt.label}-${idx}`}
              data-series="primary"
              data-label={pt.label}
              cx={cx}
              cy={cy}
              r={primaryEntries.length <= 20 ? 3.5 : 2}
              fill={color}
            >
              <title>
                {pt.label}: {valueFormatter(safeFinite(pt.value))}
              </title>
            </circle>
          );
        })}

        {axisPoints.map((pt, idx) => {
          const showLabel =
            axisPoints.length <= 7 ||
            idx === 0 ||
            idx === axisPoints.length - 1 ||
            (idx % step === 0 && axisPoints.length - 1 - idx >= Math.ceil(step * 0.6));
          if (!showLabel) return null;
          const cx = getX(idx, totalSlots);
          return (
            <text
              key={`axis-${pt.label}-${idx}`}
              x={cx}
              y={height - 14}
              textAnchor="middle"
              className="fill-slate-400 text-[10px] tabular-nums"
            >
              {formatAxisLabel(pt.label)}
            </text>
          );
        })}
      </svg>
    </div>
  );
}
