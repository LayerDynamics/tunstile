// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BarChart } from '../src/renderer/components/charts/BarChart';
import { DonutChart } from '../src/renderer/components/charts/DonutChart';
import { LineChart } from '../src/renderer/components/charts/LineChart';

afterEach(() => {
  cleanup();
});

function assertNoNaNInSvg(svg: Element): void {
  const html = svg.outerHTML;
  expect(html).not.toMatch(/NaN/);
  expect(html).not.toMatch(/Infinity/);
}

describe('Custom SVG charts', () => {
  it('renders BarChart with valid accessible SVG, desc, responsive class, and zero NaN attributes', () => {
    render(
      <BarChart
        title="Files by category"
        ariaLabel="Files by category bar chart"
        data={[
          { label: 'sessions', value: 42 },
          { label: 'logs', value: 18 },
          { label: 'artifacts', value: 0 },
        ]}
      />,
    );

    const svg = screen.getByRole('img', { name: 'Files by category bar chart' });
    expect(svg.tagName.toLowerCase()).toBe('svg');
    expect(svg.getAttribute('viewBox')).toBeTruthy();
    expect(svg.classList.contains('h-auto')).toBe(true);
    expect(svg.style.height).toBe('');
    expect(svg.querySelector('desc')?.textContent).toMatch(/3 bars/i);
    expect(svg.querySelectorAll('rect').length).toBeGreaterThanOrEqual(3);
    assertNoNaNInSvg(svg);
  });

  it('keeps 120 bars non-overlapping and within plot bounds in BarChart', () => {
    const data = Array.from({ length: 120 }, (_, i) => ({
      label: `2026-09-${String((i % 30) + 1).padStart(2, '0')}`,
      value: i + 1,
    }));

    render(<BarChart ariaLabel="Dense bars" data={data} />);
    const svg = screen.getByRole('img', { name: 'Dense bars' });
    assertNoNaNInSvg(svg);

    const rects = Array.from(svg.querySelectorAll('rect'));
    expect(rects).toHaveLength(120);

    const leftLine = svg.querySelector('line')!;
    const plotLeft = Number(leftLine.getAttribute('x1'));
    const plotRight = Number(leftLine.getAttribute('x2'));

    let prevRight = -Infinity;
    for (const rect of rects) {
      const x = Number(rect.getAttribute('x'));
      const w = Number(rect.getAttribute('width'));
      expect(w).toBeGreaterThanOrEqual(1);
      expect(x).toBeGreaterThanOrEqual(plotLeft - 0.01);
      expect(x + w).toBeLessThanOrEqual(plotRight + 0.01);
      expect(x).toBeGreaterThanOrEqual(prevRight - 0.01);
      prevRight = x + w;
    }
  });

  it('suppresses colliding adjacent X labels for n=17 in BarChart', () => {
    const data = Array.from({ length: 17 }, (_, i) => ({
      label: `t${i}`,
      value: i + 1,
    }));
    render(<BarChart ariaLabel="Seventeen bars" data={data} />);
    const svg = screen.getByRole('img', { name: 'Seventeen bars' });
    const axisLabels = Array.from(svg.querySelectorAll('text'))
      .map((el) => el.textContent ?? '')
      .filter((t) => /^t\d+$/.test(t));

    expect(axisLabels).toContain('t0');
    expect(axisLabels).toContain('t16');
    expect(axisLabels).not.toContain('t15');
  });

  it('supports explicit maxVal in BarChart', () => {
    render(
      <BarChart
        ariaLabel="Percent bars"
        maxVal={100}
        data={[{ label: 'shell', value: 50 }]}
        valueFormatter={(v) => `${Math.round(v)}%`}
      />,
    );
    const svg = screen.getByRole('img', { name: 'Percent bars' });
    expect(svg.textContent).toContain('100%');
    expect(svg.textContent).toContain('50%');
  });

  it('handles empty and all-zero datasets safely in BarChart', () => {
    const { rerender } = render(
      <BarChart ariaLabel="Empty bars" data={[]} emptyMessage="No bar data" />,
    );
    expect(screen.getByText('No bar data')).toBeInTheDocument();

    rerender(
      <BarChart
        ariaLabel="Zero bars"
        data={[
          { label: 'a', value: 0 },
          { label: 'b', value: 0 },
        ]}
      />,
    );
    const svg = screen.getByRole('img', { name: 'Zero bars' });
    assertNoNaNInSvg(svg);
  });

  it('aligns LineChart secondaryData points to primary labels by label map', () => {
    render(
      <LineChart
        ariaLabel="Sessions per day"
        data={[
          { label: '2026-12-26', value: 4 },
          { label: '2026-12-27', value: 7 },
          { label: '2026-12-28', value: 2 },
        ]}
        secondaryData={[{ label: '2026-12-26', value: 1 }]}
      />,
    );
    const svg = screen.getByRole('img', { name: 'Sessions per day' });
    expect(svg.tagName.toLowerCase()).toBe('svg');
    expect(svg.getAttribute('viewBox')).toBeTruthy();
    expect(svg.style.height).toBe('');
    expect(svg.querySelector('desc')?.textContent).toMatch(/3 points/i);
    expect(svg.textContent).toContain('12-26');
    expect(svg.textContent).toContain('2026-12-26: 1');

    const priCircle = svg.querySelector('circle[data-series="primary"][data-label="2026-12-26"]')!;
    const secCircle = svg.querySelector('circle[data-series="secondary"][data-label="2026-12-26"]')!;
    expect(secCircle.getAttribute('cx')).toBe(priCircle.getAttribute('cx'));
    assertNoNaNInSvg(svg);
  });

  it('renders LineChart cleanly when data is empty but secondaryData is non-empty', () => {
    render(
      <LineChart
        ariaLabel="Secondary only line"
        data={[]}
        secondaryData={[
          { label: '2026-12-26', value: 2 },
          { label: '2026-12-27', value: 5 },
        ]}
        emptyMessage="Should not show"
      />,
    );
    expect(screen.queryByText('Should not show')).not.toBeInTheDocument();
    const svg = screen.getByRole('img', { name: 'Secondary only line' });
    expect(svg.querySelectorAll('circle[data-series="secondary"]')).toHaveLength(2);
    assertNoNaNInSvg(svg);
  });

  it('does not slice non-date labels and avoids adjacent labels for n=8 in LineChart', () => {
    const { rerender } = render(
      <LineChart
        ariaLabel="Non-date labels"
        data={[
          { label: 'workspaces', value: 3 },
          { label: 'sessions', value: 6 },
        ]}
      />,
    );
    let svg = screen.getByRole('img', { name: 'Non-date labels' });
    const nonDateAxisLabels = Array.from(svg.querySelectorAll('text')).map((el) => el.textContent);
    expect(nonDateAxisLabels).toContain('workspaces');
    expect(nonDateAxisLabels).not.toContain('paces');

    const eightDays = Array.from({ length: 8 }, (_, i) => ({
      label: `d${i}`,
      value: i + 1,
    }));
    rerender(<LineChart ariaLabel="Eight points" data={eightDays} />);
    svg = screen.getByRole('img', { name: 'Eight points' });
    const axisLabels = Array.from(svg.querySelectorAll('text'))
      .map((el) => el.textContent ?? '')
      .filter((t) => /^d\d+$/.test(t));

    expect(axisLabels).toContain('d0');
    expect(axisLabels).toContain('d7');
    expect(axisLabels).not.toContain('d6');
  });

  it('renders LineChart safely for single-point, all-zero, and empty data', () => {
    const { rerender } = render(
      <LineChart ariaLabel="Single point line" data={[{ label: '2026-12-28', value: 5 }]} />,
    );
    let svg = screen.getByRole('img', { name: 'Single point line' });
    assertNoNaNInSvg(svg);

    rerender(
      <LineChart
        ariaLabel="Zero line"
        data={[
          { label: 'd1', value: 0 },
          { label: 'd2', value: 0 },
        ]}
      />,
    );
    svg = screen.getByRole('img', { name: 'Zero line' });
    assertNoNaNInSvg(svg);

    rerender(<LineChart ariaLabel="Empty line" data={[]} emptyMessage="No trend data" />);
    expect(screen.getByText('No trend data')).toBeInTheDocument();
  });

  it('renders DonutChart with duplicate labels without key warnings and supports valueFormatter', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const { rerender } = render(
      <DonutChart
        ariaLabel="Outcome breakdown"
        segments={[
          { label: 'other', value: 12, color: '#10b981' },
          { label: 'other', value: 3, color: '#f43f5e' },
          { label: 'abandoned', value: 1, color: '#f59e0b' },
        ]}
        centerLabel="Total"
        centerValue="16"
        valueFormatter={(v) => `${v} sess`}
      />,
    );
    let svg = screen.getByRole('img', { name: 'Outcome breakdown' });
    expect(svg.tagName.toLowerCase()).toBe('svg');
    expect(svg.getAttribute('viewBox')).toBeTruthy();
    expect(svg.querySelector('desc')?.textContent).toMatch(/3 segments/i);
    expect(screen.getAllByText(/12 sess/).length).toBeGreaterThanOrEqual(1);
    assertNoNaNInSvg(svg);

    const keyWarnings = errSpy.mock.calls.filter((args) =>
      args.some((a) => typeof a === 'string' && a.includes('same key')),
    );
    expect(keyWarnings).toHaveLength(0);
    errSpy.mockRestore();

    rerender(
      <DonutChart
        ariaLabel="Small donut"
        size={80}
        centerValue="50%"
        centerLabel="OK"
        segments={[
          { label: 'a', value: 5, color: '#10b981' },
          { label: 'b', value: 5, color: '#f43f5e' },
        ]}
      />,
    );
    svg = screen.getByRole('img', { name: 'Small donut' });
    const smallCircle = svg.querySelector('circle')!;
    expect(
      Number(smallCircle.getAttribute('r')) + Number(smallCircle.getAttribute('stroke-width')) / 2,
    ).toBeLessThanOrEqual(40);
    assertNoNaNInSvg(svg);

    rerender(
      <DonutChart
        ariaLabel="Single segment donut"
        segments={[{ label: 'completed', value: 5, color: '#10b981' }]}
      />,
    );
    svg = screen.getByRole('img', { name: 'Single segment donut' });
    assertNoNaNInSvg(svg);

    rerender(
      <DonutChart
        ariaLabel="Empty donut"
        segments={[{ label: 'completed', value: 0, color: '#10b981' }]}
        emptyMessage="No outcomes"
      />,
    );
    expect(screen.getByText('No outcomes')).toBeInTheDocument();
  });
});
