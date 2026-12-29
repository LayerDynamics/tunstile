import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type UIEvent,
} from 'react';

export interface VirtualTableColumn<T> {
  key: string;
  header: string;
  width?: string;
  align?: 'left' | 'right' | 'center';
  render: (row: T, index: number) => ReactNode;
}

export interface VirtualTableProps<T> {
  rows: readonly T[];
  columns: readonly VirtualTableColumn<T>[];
  getRowKey: (row: T, index: number) => string | number;
  rowHeight?: number;
  overscan?: number;
  viewportHeight?: number;
  minWidth?: number;
  onRowClick?: (row: T, index: number) => void;
  emptyMessage?: string;
  ariaLabel?: string;
}

const HEADER_HEIGHT = 38;

function parseColumnMinWidth(width: string | undefined): number {
  if (!width) return 120;
  const minmaxMatch = width.match(/minmax\(\s*(\d+(?:\.\d+)?)px/i);
  if (minmaxMatch?.[1]) return Number(minmaxMatch[1]);
  const pxMatch = width.match(/^(\d+(?:\.\d+)?)px$/i);
  if (pxMatch?.[1]) return Number(pxMatch[1]);
  return 120;
}

export function VirtualTable<T>({
  rows,
  columns,
  getRowKey,
  rowHeight = 40,
  overscan = 8,
  viewportHeight = 360,
  minWidth,
  onRowClick,
  emptyMessage = 'No records match the current filters.',
  ariaLabel = 'Data table',
}: VirtualTableProps<T>) {
  const [scrollTop, setScrollTop] = useState(0);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusIdxRef = useRef<number | null>(null);

  const safeRowHeight = Math.max(24, rowHeight);
  const safeViewportHeight = Math.max(safeRowHeight, viewportHeight);
  const totalHeight = rows.length * safeRowHeight;
  const visibleCount = Math.ceil(safeViewportHeight / safeRowHeight);
  const maxScrollTop = Math.max(0, totalHeight - safeViewportHeight);
  const effectiveScrollTop = Math.min(scrollTop, maxScrollTop);

  useEffect(() => {
    if (scrollTop > maxScrollTop) {
      setScrollTop(maxScrollTop);
      if (scrollerRef.current) {
        scrollerRef.current.scrollTop = maxScrollTop;
      }
    }
  }, [maxScrollTop, scrollTop]);

  const firstVisible = Math.floor(effectiveScrollTop / safeRowHeight);
  const startIdx = Math.max(0, firstVisible - overscan);
  const endIdx = Math.min(rows.length, firstVisible + visibleCount + overscan);
  const offsetY = startIdx * safeRowHeight;
  const slice = rows.slice(startIdx, endIdx);

  useEffect(() => {
    const targetIdx = pendingFocusIdxRef.current;
    if (targetIdx === null) return;
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const targetEl = scroller.querySelector<HTMLElement>(`[data-row-index="${targetIdx}"]`);
    if (targetEl) {
      targetEl.focus();
      pendingFocusIdxRef.current = null;
    }
  }, [startIdx, endIdx, scrollTop]);

  const gridTemplateColumns = columns.map((col) => col.width ?? 'minmax(0, 1fr)').join(' ');
  const computedMinWidth =
    minWidth ?? columns.reduce((sum, col) => sum + parseColumnMinWidth(col.width), 0) + 32;

  const handleScroll = (event: UIEvent<HTMLDivElement>) => {
    setScrollTop(event.currentTarget.scrollTop);
  };

  const focusRowAt = (targetIdx: number) => {
    const clamped = Math.max(0, Math.min(rows.length - 1, targetIdx));
    pendingFocusIdxRef.current = clamped;

    const scroller = scrollerRef.current;
    if (scroller) {
      const rowTop = clamped * safeRowHeight;
      const rowBottom = rowTop + safeRowHeight;
      if (rowTop < effectiveScrollTop) {
        scroller.scrollTop = rowTop;
        setScrollTop(rowTop);
      } else if (rowBottom > effectiveScrollTop + safeViewportHeight) {
        const nextScroll = Math.max(0, rowBottom - safeViewportHeight);
        scroller.scrollTop = nextScroll;
        setScrollTop(nextScroll);
      }
      const existing = scroller.querySelector<HTMLElement>(`[data-row-index="${clamped}"]`);
      if (existing) {
        existing.focus();
        pendingFocusIdxRef.current = null;
      }
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>, row: T, idx: number) => {
    if (!onRowClick) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onRowClick(row, idx);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusRowAt(idx + 1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      focusRowAt(idx - 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      focusRowAt(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      focusRowAt(rows.length - 1);
    }
  };

  const alignClass = (align: VirtualTableColumn<T>['align']) => {
    if (align === 'right') return 'text-right justify-end';
    if (align === 'center') return 'text-center justify-center';
    return 'text-left justify-start';
  };

  return (
    <div className="overflow-hidden rounded-xl border border-slate-800/80 bg-slate-950/60">
      <div className="scroll-thin overflow-x-auto">
        <div
          ref={scrollerRef}
          data-virtual-scroller="true"
          onScroll={handleScroll}
          role="table"
          aria-label={ariaLabel}
          aria-rowcount={rows.length + 1}
          aria-colcount={columns.length}
          className="scroll-thin relative overflow-y-auto"
          style={{
            minWidth: computedMinWidth,
            height:
              rows.length === 0
                ? undefined
                : Math.min(safeViewportHeight, Math.max(totalHeight, safeRowHeight)) +
                  HEADER_HEIGHT,
          }}
        >
          <div role="rowgroup" className="sticky top-0 z-10">
            <div
              role="row"
              aria-rowindex={1}
              className="grid border-b border-slate-800 bg-slate-900/95 px-4 py-2.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400"
              style={{ gridTemplateColumns }}
            >
              {columns.map((col) => (
                <div
                  key={col.key}
                  role="columnheader"
                  className={`flex items-center truncate pr-2 ${alignClass(col.align)}`}
                >
                  {col.header}
                </div>
              ))}
            </div>
          </div>

          {rows.length === 0 ? (
            <div role="rowgroup">
              <div role="row" aria-rowindex={2}>
                <div
                  role="cell"
                  aria-colspan={columns.length}
                  className="px-4 py-10 text-center text-xs text-slate-400"
                >
                  {emptyMessage}
                </div>
              </div>
            </div>
          ) : (
            <div role="rowgroup">
              <div role="presentation" style={{ height: totalHeight, position: 'relative' }}>
                <div
                  role="presentation"
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    right: 0,
                    transform: `translateY(${offsetY}px)`,
                  }}
                >
                  {slice.map((row, localIdx) => {
                    const absIdx = startIdx + localIdx;
                    const clickable = Boolean(onRowClick);
                    return (
                      <div
                        key={getRowKey(row, absIdx)}
                        data-virtual-row="true"
                        data-row-index={absIdx}
                        role="row"
                        aria-rowindex={absIdx + 2}
                        tabIndex={clickable ? 0 : undefined}
                        onClick={clickable ? () => onRowClick?.(row, absIdx) : undefined}
                        onKeyDown={clickable ? (e) => handleKeyDown(e, row, absIdx) : undefined}
                        className={`grid items-center border-b border-slate-800/60 px-4 text-xs text-slate-200 ${
                          clickable
                            ? 'cursor-pointer transition hover:bg-slate-800/60 focus:bg-indigo-950/50 focus:outline-none focus:ring-1 focus:ring-inset focus:ring-indigo-500/70'
                            : 'hover:bg-slate-900/40'
                        }`}
                        style={{ gridTemplateColumns, height: safeRowHeight }}
                      >
                        {columns.map((col) => (
                          <div
                            key={col.key}
                            role="cell"
                            className={`flex min-w-0 items-center truncate pr-2 ${alignClass(col.align)}`}
                          >
                            {col.render(row, absIdx)}
                          </div>
                        ))}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
