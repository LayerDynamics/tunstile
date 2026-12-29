// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

afterEach(() => {
  cleanup();
});
import { BarChart } from '../src/renderer/components/charts/BarChart';
import { DonutChart } from '../src/renderer/components/charts/DonutChart';
import { LineChart } from '../src/renderer/components/charts/LineChart';

function assertNoNaNInSvg(svg: Element): void {
  const html = svg.outerHTML;
  expect(html).not.toMatch(/NaN/);
  expect(html).not.toMatch(/Infinity/);
}

describe('Custom SVG charts', () => {
  it('renders BarChart with valid accessible SVG and zero NaN attributes', () => {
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
    expect(svg.querySelectorAll('rect').length).toBeGreaterThanOrEqual(3);
    assertNoNaNInSvg(svg);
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

  it('renders LineChart safely for multi-point, single-point, all-zero, and empty data', () => {
    const { rerender } = render(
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
    let svg = screen.getByRole('img', { name: 'Sessions per day' });
    expect(svg.tagName.toLowerCase()).toBe('svg');
    expect(svg.getAttribute('viewBox')).toBeTruthy();
    expect(svg.textContent).toContain('12-26');
    expect(svg.textContent).toContain('2026-12-26: 1');
    assertNoNaNInSvg(svg);

    rerender(
      <LineChart
        ariaLabel="Single point line"
        data={[{ label: '2026-12-28', value: 5 }]}
      />,
    );
    svg = screen.getByRole('img', { name: 'Single point line' });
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

    rerender(
      <LineChart ariaLabel="Empty line" data={[]} emptyMessage="No trend data" />,
    );
    expect(screen.getByText('No trend data')).toBeInTheDocument();
  });

  it('renders DonutChart safely for multi-segment, single-segment, zero, and empty data', () => {
    const { rerender } = render(
      <DonutChart
        ariaLabel="Outcome breakdown"
        segments={[
          { label: 'completed', value: 12, color: '#10b981' },
          { label: 'failed', value: 3, color: '#f43f5e' },
          { label: 'abandoned', value: 1, color: '#f59e0b' },
        ]}
        centerLabel="Total"
        centerValue="16"
      />,
    );
    let svg = screen.getByRole('img', { name: 'Outcome breakdown' });
    expect(svg.tagName.toLowerCase()).toBe('svg');
    expect(svg.getAttribute('viewBox')).toBeTruthy();
    assertNoNaNInSvg(svg);

    rerender(
      <DonutChart
        ariaLabel="Small donut"
        size={80}
        segments={[
          { label: 'a', value: 5, color: '#10b981' },
          { label: 'b', value: 5, color: '#f43f5e' },
        ]}
      />,
    );
    svg = screen.getByRole('img', { name: 'Small donut' });
    const smallCircle = svg.querySelector('circle')!;
    expect(Number(smallCircle.getAttribute('r')) + Number(smallCircle.getAttribute('stroke-width')) / 2).toBeLessThanOrEqual(40);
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
