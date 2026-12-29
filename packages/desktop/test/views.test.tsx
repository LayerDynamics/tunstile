// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  cleanup();
});
import { App } from '../src/renderer/App';
import { FilterBar } from '../src/renderer/components/FilterBar';
import { VirtualTable } from '../src/renderer/components/VirtualTable';
import { formatCompact, formatCurrency } from '../src/renderer/hooks/useMetrics';
import { EvaluationView } from '../src/renderer/views/EvaluationView';
import { OverviewView } from '../src/renderer/views/OverviewView';
import { RootsView } from '../src/renderer/views/RootsView';
import { SessionDetailView } from '../src/renderer/views/SessionDetailView';
import type {
  EvaluationSummary,
  OverviewSummary,
  SessionDetail,
  SessionListItem,
  TurnstileApi,
} from '../src/shared/ipc-types';

const sampleOverview: OverviewSummary = {
  filters: {},
  totalSessions: 24,
  outcomeRates: {
    total: 24,
    completed: 18,
    failed: 4,
    abandoned: 2,
    unknown: 0,
    completedPct: 75,
    failedPct: 16.7,
    abandonedPct: 8.3,
    unknownPct: 0,
  },
  filesByCategory: [
    { category: 'sessions', fileCount: 24, totalBytes: 240000 },
    { category: 'logs', fileCount: 10, totalBytes: 50000 },
  ],
  sessionsPerDay: [
    {
      day: '2026-12-27',
      sessionCount: 10,
      completedCount: 8,
      failedCount: 2,
      abandonedCount: 0,
      unknownCount: 0,
    },
    {
      day: '2026-12-28',
      sessionCount: 14,
      completedCount: 10,
      failedCount: 2,
      abandonedCount: 2,
      unknownCount: 0,
    },
  ],
  tokenUsageAndCost: {
    totalIn: 120000,
    totalCachedIn: 30000,
    totalOut: 40000,
    totalReasoning: 5000,
    totalCostUsd: 3.45,
    unpricedUsageCount: 0,
    byModel: [
      {
        model: 'gpt-5',
        tokensIn: 120000,
        tokensCachedIn: 30000,
        tokensOut: 40000,
        tokensReasoning: 5000,
        costUsd: 3.45,
        unpricedUsageCount: 0,
      },
    ],
    byDay: [
      {
        day: '2026-12-27',
        tokensIn: 50000,
        tokensOut: 15000,
        costUsd: 1.45,
        unpricedUsageCount: 0,
      },
      {
        day: '2026-12-28',
        tokensIn: 70000,
        tokensOut: 25000,
        costUsd: 2.0,
        unpricedUsageCount: 0,
      },
    ],
  },
  toolCallsSummary: {
    total: 100,
    successCount: 92,
    errorCount: 8,
    incompleteCount: 0,
    successRatePct: 92,
    byTool: [
      {
        toolName: 'shell',
        count: 60,
        successCount: 54,
        errorCount: 6,
        incompleteCount: 0,
        successRatePct: 90,
        avgDurationMs: 420,
      },
      {
        toolName: 'apply_patch',
        count: 40,
        successCount: 38,
        errorCount: 2,
        incompleteCount: 0,
        successRatePct: 95,
        avgDurationMs: 110,
      },
    ],
  },
  activityPerWorkspace: [
    {
      workspaceId: 'ws-1',
      path: '/Users/dev/turnstile',
      providerId: 'codex',
      sessions: 24,
      toolCalls: 100,
      tokensTotal: 160000,
      costUsd: 3.45,
      lastActiveAt: '2026-12-28T12:00:00Z',
    },
  ],
  adapterCoverage: [
    {
      providerId: 'codex',
      totalFiles: 100,
      parsedFiles: 85,
      fallbackFiles: 10,
      failedFiles: 5,
      coveragePct: 85,
      needsRemediation: true,
    },
  ],
  computedAt: '2026-12-28T12:05:00Z',
};

const sampleEvaluation: EvaluationSummary = {
  filters: {},
  outcomeRates: sampleOverview.outcomeRates,
  errorAndRetryRates: {
    totalSessions: 24,
    sessionsWithErrors: 6,
    errorSessionRatePct: 25,
    totalToolCalls: 100,
    failedToolCalls: 8,
    retryCount: 4,
    retryRatePct: 4,
    retryAfterErrorRatePct: 50,
  },
  toolCalls: sampleOverview.toolCallsSummary,
  sessionDuration: {
    count: 24,
    avgMs: 95000,
    p50Ms: 80000,
    p95Ms: 210000,
    minMs: 10000,
    maxMs: 300000,
  },
  adapterCoverage: sampleOverview.adapterCoverage,
  computedAt: '2026-12-28T12:05:00Z',
};

const sampleSession: SessionListItem = {
  id: 'sess-alpha-001',
  fileId: 1,
  rootId: 1,
  providerId: 'codex',
  workspaceId: 'ws-1',
  workspacePath: '/Users/dev/turnstile',
  startedAt: '2026-12-28T10:00:00Z',
  endedAt: '2026-12-28T10:02:00Z',
  durationMs: 120000,
  outcome: 'completed',
  model: 'gpt-5',
  cliVersion: '0.50.0',
  originator: 'codex_cli',
  toolCallCount: 6,
  errorToolCallCount: 1,
  retryToolCallCount: 1,
  tokensIn: 5000,
  tokensCachedIn: 1000,
  tokensOut: 2000,
  tokensReasoning: 300,
  costUsd: 0.42,
};

const sampleSessionDetail: SessionDetail = {
  session: sampleSession,
  events: [
    {
      id: 1,
      fileId: 1,
      sessionId: 'sess-alpha-001',
      ordinal: 1,
      timestamp: '2026-12-28T10:00:05Z',
      type: 'message',
      payloadExcerpt: 'Run tests and fix bug',
    },
  ],
  toolCalls: [
    {
      id: 1,
      fileId: 1,
      eventId: 1,
      sessionId: 'sess-alpha-001',
      callId: 'call-1',
      toolName: 'shell',
      startedAt: '2026-12-28T10:00:10Z',
      endedAt: '2026-12-28T10:00:11Z',
      durationMs: 1000,
      exitStatus: 0,
      isError: false,
      isRetry: false,
    },
  ],
  usage: [
    {
      id: 1,
      fileId: 1,
      sessionId: 'sess-alpha-001',
      timestamp: '2026-12-28T10:00:12Z',
      model: 'gpt-5',
      tokensIn: 5000,
      tokensCachedIn: 1000,
      tokensOut: 2000,
      tokensReasoning: 300,
      costUsd: 0.42,
      costIsEstimated: true,
    },
  ],
  artifacts: [],
  totals: {
    events: 1,
    toolCalls: 1,
    usage: 1,
    artifacts: 0,
    truncated: false,
  },
};

function createMockApi(): TurnstileApi {
  return {
    roots: {
      list: vi.fn().mockResolvedValue([
        {
          id: 1,
          path: '/Users/dev/.codex',
          providerId: 'codex',
          lastScanAt: '2026-12-28T12:00:00Z',
        },
      ]),
      add: vi.fn().mockImplementation(async (p: string) => ({
        id: 2,
        path: p,
        providerId: 'codex',
        lastScanAt: null,
      })),
      pickFolder: vi.fn().mockResolvedValue('/Users/dev/project/.codex'),
      discover: vi.fn().mockResolvedValue(['/Users/dev/.codex', '/Users/dev/app/.codex']),
      remove: vi.fn().mockResolvedValue(undefined),
      purgeAll: vi.fn().mockResolvedValue(undefined),
    },
    scan: {
      start: vi.fn().mockResolvedValue(undefined),
      cancel: vi.fn().mockResolvedValue(undefined),
      getState: vi.fn().mockResolvedValue({ isScanning: false, watchEnabled: false }),
      onProgress: vi.fn().mockReturnValue(() => undefined),
      onComplete: vi.fn().mockReturnValue(() => undefined),
    },
    watch: {
      set: vi.fn().mockImplementation(async (enabled: boolean) => enabled),
      onUpdate: vi.fn().mockReturnValue(() => undefined),
    },
    metrics: {
      overview: vi.fn().mockResolvedValue(sampleOverview),
      evaluation: vi.fn().mockResolvedValue(sampleEvaluation),
      sessions: vi.fn().mockResolvedValue({ rows: [sampleSession], total: 1 }),
      sessionDetail: vi.fn().mockResolvedValue(sampleSessionDetail),
      parseFailures: vi.fn().mockResolvedValue({
        rows: [
          {
            fileId: 9,
            rootId: 1,
            providerId: 'codex',
            relPath: 'sessions/bad.jsonl',
            absPath: '/Users/dev/.codex/sessions/bad.jsonl',
            category: 'sessions',
            size: 1024,
            parseStatus: 'failed',
            parseError: 'Unexpected EOF',
            adapterId: 'codex',
            adapterVersion: '1.0.0',
            updatedAt: '2026-12-28T12:00:00Z',
          },
        ],
        total: 1,
      }),
      workspaces: vi.fn().mockResolvedValue([
        { id: 'ws-1', path: '/Users/dev/turnstile', providerId: 'codex' },
      ]),
    },
    export: {
      save: vi.fn().mockResolvedValue({ saved: true, path: '/tmp/out.json' }),
    },
  };
}

let mockApi: TurnstileApi;

beforeEach(() => {
  mockApi = createMockApi();
  Object.defineProperty(window, 'turnstile', {
    value: mockApi,
    writable: true,
    configurable: true,
  });
});

describe('VirtualTable', () => {
  it('renders only the visible window plus overscan for 10,000 rows', () => {
    const rows = Array.from({ length: 10_000 }, (_, i) => ({
      id: i,
      name: `Row ${i}`,
    }));

    const { container } = render(
      <VirtualTable
        rows={rows}
        getRowKey={(r) => r.id}
        rowHeight={40}
        viewportHeight={360}
        overscan={8}
        columns={[{ key: 'name', header: 'Name', render: (r) => r.name }]}
      />,
    );

    const renderedRows = container.querySelectorAll('[data-virtual-row="true"]');
    expect(renderedRows.length).toBeLessThan(30);
    expect(screen.getByText('Row 0')).toBeInTheDocument();
    expect(screen.queryByText('Row 9999')).not.toBeInTheDocument();

    const scroller = container.querySelector('[data-virtual-scroller="true"]');
    expect(scroller).not.toBeNull();
    fireEvent.scroll(scroller!, { target: { scrollTop: 200_000 } });
    expect(screen.getByText('Row 5000')).toBeInTheDocument();
    expect(screen.queryByText('Row 0')).not.toBeInTheDocument();
  });
});

describe('OverviewView', () => {
  it('renders KPIs, charts, and CoverageBanner when coverage is below 90%', async () => {
    render(<OverviewView filters={{}} refreshKey={0} />);

    expect((await screen.findAllByText('24')).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('$3.45').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole('alert')).toHaveTextContent(/85/);
    expect(screen.getByRole('alert')).toHaveTextContent(/codex/i);
    expect(screen.getByRole('img', { name: /sessions per day/i })).toBeInTheDocument();
  });

  it('hides CoverageBanner when all providers are at or above 90%', async () => {
    mockApi.metrics.overview = vi.fn().mockResolvedValue({
      ...sampleOverview,
      adapterCoverage: [
        {
          providerId: 'codex',
          totalFiles: 100,
          parsedFiles: 95,
          fallbackFiles: 5,
          failedFiles: 0,
          coveragePct: 95,
          needsRemediation: false,
        },
      ],
    });

    render(<OverviewView filters={{}} refreshKey={0} />);
    expect((await screen.findAllByText('24')).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('App filter re-query', () => {
  it('re-queries overview metrics when FilterBar provider changes', async () => {
    render(<App />);

    await waitFor(() => {
      expect(mockApi.metrics.overview).toHaveBeenCalledWith({});
    });

    const providerSelect = screen.getByLabelText(/provider/i);
    fireEvent.change(providerSelect, { target: { value: 'codex' } });

    await waitFor(() => {
      expect(mockApi.metrics.overview).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: 'codex' }),
      );
    });
  });
});

describe('EvaluationView drill-down', () => {
  it('renders tool metrics and calls onSelectSession on row click', async () => {
    const onSelectSession = vi.fn();
    render(
      <EvaluationView
        filters={{}}
        refreshKey={0}
        onSelectSession={onSelectSession}
      />,
    );

    expect((await screen.findAllByText('apply_patch')).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('sess-alpha-001')).toBeInTheDocument();

    fireEvent.click(screen.getByText('sess-alpha-001'));
    expect(onSelectSession).toHaveBeenCalledWith('sess-alpha-001');
  });

  it('drills into SessionDetailView from App when clicking a session', async () => {
    render(<App />);
    fireEvent.click(screen.getByRole('button', { name: /evaluation/i }));

    const sessionRow = await screen.findByText('sess-alpha-001');
    fireEvent.click(sessionRow);

    expect(await screen.findByText('Run tests and fix bug')).toBeInTheDocument();
    expect(mockApi.metrics.sessionDetail).toHaveBeenCalledWith('sess-alpha-001');
  });
});

describe('RootsView', () => {
  it('supports auto-discover, watch toggle, parse failures, export, and purge confirmation', async () => {
    const onToggleWatch = vi.fn();
    const onDataChanged = vi.fn();

    render(
      <RootsView
        onDataChanged={onDataChanged}
        scanProgress={{
          rootId: 1,
          filesSeen: 40,
          filesParsed: 35,
          filesFallback: 2,
          filesSkipped: 2,
          filesFailed: 1,
          bytesScanned: 102400,
          currentFile: 'sessions/a.jsonl',
        }}
        isScanning={true}
        watchEnabled={false}
        onToggleWatch={onToggleWatch}
      />,
    );

    expect(await screen.findByText('/Users/dev/.codex')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^remove$/i })).toBeDisabled();
    expect(screen.getByText('sessions/bad.jsonl')).toBeInTheDocument();
    expect(screen.getByText(/sessions\/a\.jsonl/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /auto-discover/i }));
    expect(await screen.findByText('/Users/dev/app/.codex')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('switch', { name: /watch/i }));
    expect(onToggleWatch).toHaveBeenCalledWith(true);

    fireEvent.click(screen.getByRole('button', { name: /export json/i }));
    await waitFor(() => {
      expect(mockApi.export.save).toHaveBeenCalledWith(
        expect.objectContaining({ format: 'json' }),
      );
    });

    fireEvent.click(screen.getByRole('button', { name: /purge index/i }));
    expect(mockApi.roots.purgeAll).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /confirm purge/i }));
    await waitFor(() => {
      expect(mockApi.roots.purgeAll).toHaveBeenCalled();
    });
  });
});

describe('Task 8 review regression tests', () => {
  it('resets watch switch/pill and clears scan state when purging index via App', async () => {
    render(<App />);
    fireEvent.click(screen.getByRole('button', { name: /roots & scans/i }));

    const watchSwitch = await screen.findByRole('switch', { name: /watch/i });
    fireEvent.click(watchSwitch);
    expect(await screen.findByText('Watching')).toBeInTheDocument();

    const progressCb = vi.mocked(mockApi.scan.onProgress).mock.calls[0]?.[0];
    expect(progressCb).toBeDefined();
    progressCb!({
      rootId: 1,
      filesSeen: 10,
      filesParsed: 5,
      filesFallback: 0,
      filesSkipped: 0,
      filesFailed: 0,
      bytesScanned: 2048,
      currentFile: 'sessions/in-flight.jsonl',
    });
    expect((await screen.findAllByText('Scanning…')).length).toBeGreaterThanOrEqual(1);

    fireEvent.click(screen.getByRole('button', { name: /purge index/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirm purge/i }));

    await waitFor(() => {
      expect(mockApi.roots.purgeAll).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(screen.getByText('Watch off')).toBeInTheDocument();
      expect(screen.queryByText('Scanning…')).not.toBeInTheDocument();
      expect(screen.getByRole('switch', { name: /watch/i })).toHaveAttribute(
        'aria-checked',
        'false',
      );
    });
  });

  it('clears Scanning indicator and surfaces error banner on worker error event', async () => {
    render(<App />);

    const progressCb = vi.mocked(mockApi.scan.onProgress).mock.calls[0]?.[0];
    const watchCb = vi.mocked(mockApi.watch.onUpdate).mock.calls[0]?.[0];
    expect(progressCb).toBeDefined();
    expect(watchCb).toBeDefined();

    progressCb!({
      rootId: 1,
      filesSeen: 5,
      filesParsed: 1,
      filesFallback: 0,
      filesSkipped: 0,
      filesFailed: 0,
      bytesScanned: 512,
      currentFile: 'sessions/x.jsonl',
    });
    expect(await screen.findByText('Scanning…')).toBeInTheDocument();

    watchCb!({
      type: 'error',
      rootId: 0,
      relPath: 'scan',
      message: 'SQLITE_CORRUPT: disk image is malformed',
    });

    expect(
      await screen.findByText(/SQLITE_CORRUPT: disk image is malformed/),
    ).toBeInTheDocument();
    expect(screen.queryByText('Scanning…')).not.toBeInTheDocument();
  });

  it('expands bare Until date filter to end of day UTC', async () => {
    render(<App />);
    await waitFor(() => {
      expect(mockApi.metrics.overview).toHaveBeenCalledWith({});
    });

    const untilInput = screen.getByLabelText(/until/i);
    fireEvent.change(untilInput, { target: { value: '2026-12-28' } });

    await waitFor(() => {
      expect(mockApi.metrics.overview).toHaveBeenCalledWith(
        expect.objectContaining({ until: '2026-12-28T23:59:59.999Z' }),
      );
    });
    expect(untilInput).toHaveValue('2026-12-28');
  });

  it('clamps VirtualTable scrollTop when rows shrink so viewport stays populated', () => {
    const manyRows = Array.from({ length: 100 }, (_, i) => ({ id: i, name: `Item ${i}` }));
    const fewRows = Array.from({ length: 3 }, (_, i) => ({ id: i, name: `Small ${i}` }));

    const { container, rerender } = render(
      <VirtualTable
        rows={manyRows}
        getRowKey={(r) => r.id}
        rowHeight={40}
        viewportHeight={200}
        overscan={2}
        columns={[{ key: 'name', header: 'Name', render: (r) => r.name }]}
      />,
    );

    const scroller = container.querySelector('[data-virtual-scroller="true"]');
    expect(scroller).not.toBeNull();
    fireEvent.scroll(scroller!, { target: { scrollTop: 3000 } });

    rerender(
      <VirtualTable
        rows={fewRows}
        getRowKey={(r) => r.id}
        rowHeight={40}
        viewportHeight={200}
        overscan={2}
        columns={[{ key: 'name', header: 'Name', render: (r) => r.name }]}
      />,
    );

    expect(screen.getByText('Small 0')).toBeInTheDocument();
    expect(screen.getByText('Small 2')).toBeInTheDocument();
  });

  it('shows truncation notice in EvaluationView and includes reasoning tokens', async () => {
    mockApi.metrics.sessions = vi.fn().mockResolvedValue({
      rows: [sampleSession], // 5000 + 2000 + 300 = 7300 -> "7.3k"
      total: 650,
    });

    render(
      <EvaluationView
        filters={{}}
        refreshKey={0}
        onSelectSession={vi.fn()}
      />,
    );

    expect(await screen.findByText('Showing first 1 of 650')).toBeInTheDocument();
    expect(screen.getByText('7.3k')).toBeInTheDocument();
  });

  it('shows truncation notice in SessionDetailView when detail.totals.truncated is true', async () => {
    mockApi.metrics.sessionDetail = vi.fn().mockResolvedValue({
      ...sampleSessionDetail,
      totals: {
        events: 1200,
        toolCalls: 600,
        usage: 1,
        artifacts: 0,
        truncated: true,
      },
    });

    render(<App />);
    fireEvent.click(screen.getByRole('button', { name: /evaluation/i }));
    fireEvent.click(await screen.findByText('sess-alpha-001'));

    expect(await screen.findByRole('status')).toHaveTextContent(/1 of 1200 events/i);
    expect(screen.getByRole('status')).not.toHaveTextContent(/usage records/i);
    expect(screen.getByText(/Showing first 1 of 600/)).toBeInTheDocument();
  });

  it('keeps Scanning badge active when a watch file or set_watch error arrives during a scan', async () => {
    let progressCb: ((p: unknown) => void) | undefined;
    let watchCb: ((e: unknown) => void) | undefined;
    mockApi.scan.onProgress = vi.fn((cb) => {
      progressCb = cb;
      return () => undefined;
    });
    mockApi.watch.onUpdate = vi.fn((cb) => {
      watchCb = cb;
      return () => undefined;
    });

    render(<App />);
    act(() => {
      progressCb?.({
        rootId: 1,
        filesSeen: 5,
        filesParsed: 4,
        filesFallback: 0,
        filesSkipped: 1,
        filesFailed: 0,
        bytesScanned: 1024,
        currentFile: 'rollout.jsonl',
      });
    });
    expect(screen.getByText(/Scanning…/i)).toBeInTheDocument();

    act(() => {
      watchCb?.({
        type: 'error',
        rootId: 1,
        relPath: 'bad.jsonl',
        message: 'Transient watch parse error',
      });
    });
    expect(screen.getByText(/Scanning…/i)).toBeInTheDocument();
    expect(screen.getByText(/Transient watch parse error/i)).toBeInTheDocument();

    act(() => {
      watchCb?.({
        type: 'error',
        rootId: 0,
        relPath: 'set_watch',
        message: 'Watcher restart failed',
      });
    });
    expect(screen.getByText(/Scanning…/i)).toBeInTheDocument();
    expect(screen.getByText(/Watcher restart failed/i)).toBeInTheDocument();
  });
});

describe('Wave 5 hardening regression tests', () => {
  it('formats compact rounding boundaries and clamps negative zero currency', () => {
    expect(formatCompact(999_999)).toBe('1.0M');
    expect(formatCompact(999_500)).toBe('1.0M');
    expect(formatCompact(999.5)).toBe('1.0k');
    expect(formatCompact(-0.2)).toBe('0');
    expect(formatCurrency(-0.001)).toBe('$0.00');
    expect(formatCurrency(-0.0001)).toBe('$0.00');
    expect(formatCurrency(0.0012)).toBe('$0.0012');
    expect(formatCurrency(3.45)).toBe('$3.45');
  });

  it('gives VirtualTable full ARIA table structure and overflow-x-auto wrapper', () => {
    const { container, rerender } = render(
      <VirtualTable
        ariaLabel="Test grid"
        rows={[{ id: 1, a: 'hello', b: 'world' }]}
        getRowKey={(r) => r.id}
        columns={[
          { key: 'a', header: 'A', width: '200px', render: (r) => r.a },
          { key: 'b', header: 'B', width: '300px', render: (r) => r.b },
        ]}
      />,
    );

    const table = screen.getByRole('table', { name: 'Test grid' });
    expect(table).toHaveAttribute('aria-colcount', '2');
    expect(table.querySelectorAll('[role="rowgroup"]')).toHaveLength(2);
    const headerRow = table.querySelector('[role="row"][aria-rowindex="1"]');
    expect(headerRow).toBeInTheDocument();
    expect(container.querySelector('.overflow-x-auto')).toBeInTheDocument();

    rerender(
      <VirtualTable
        ariaLabel="Test grid"
        rows={[]}
        getRowKey={(r: { id: number }) => r.id}
        emptyMessage="Nothing here"
        columns={[
          { key: 'a', header: 'A', render: () => null },
          { key: 'b', header: 'B', render: () => null },
        ]}
      />,
    );
    expect(screen.getByRole('cell', { name: 'Nothing here' })).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Test grid' }).querySelectorAll('[role="rowgroup"]')).toHaveLength(2);
  });

  it('hydrates scan/watch state from getState, preserves watch/ipc errors across scans, and supports nav aria-current + exit SessionDetailView', async () => {
    let progressCb: ((p: unknown) => void) | undefined;
    let completeCb: ((r: unknown) => void) | undefined;
    let watchCb: ((e: unknown) => void) | undefined;

    mockApi.scan.getState = vi.fn().mockResolvedValue({ isScanning: true, watchEnabled: true });
    mockApi.scan.onProgress = vi.fn((cb) => {
      progressCb = cb;
      return () => undefined;
    });
    mockApi.scan.onComplete = vi.fn((cb) => {
      completeCb = cb;
      return () => undefined;
    });
    mockApi.watch.onUpdate = vi.fn((cb) => {
      watchCb = cb;
      return () => undefined;
    });

    render(<App />);
    expect(await screen.findByText('Scanning…')).toBeInTheDocument();
    expect(screen.getByText('Watching')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^overview$/i })).toHaveAttribute('aria-current', 'page');

    // Watch error (set_watch) survives subsequent scan progress & completion
    act(() => {
      watchCb?.({
        type: 'error',
        rootId: 0,
        relPath: 'set_watch',
        message: 'Watcher restart failed',
      });
    });
    expect(screen.getByText('Watcher restart failed')).toBeInTheDocument();

    act(() => {
      progressCb?.({
        rootId: 1,
        filesSeen: 3,
        filesParsed: 2,
        filesFallback: 0,
        filesSkipped: 1,
        filesFailed: 0,
        bytesScanned: 128,
        currentFile: 'a.jsonl',
      });
      completeCb?.([]);
    });
    expect(screen.getByText('Watcher restart failed')).toBeInTheDocument();

    // IPC error must NOT clear isScanning
    act(() => {
      progressCb?.({
        rootId: 1,
        filesSeen: 4,
        filesParsed: 1,
        filesFallback: 0,
        filesSkipped: 0,
        filesFailed: 0,
        bytesScanned: 256,
        currentFile: 'b.jsonl',
      });
    });
    expect(screen.getByText('Scanning…')).toBeInTheDocument();

    act(() => {
      watchCb?.({
        type: 'error',
        rootId: 0,
        relPath: 'ipc',
        message: 'IPC channel timeout',
      });
    });
    expect(screen.getByText('Scanning…')).toBeInTheDocument();
    expect(screen.getByText('IPC channel timeout')).toBeInTheDocument();

    // Clicking active Evaluation tab exits SessionDetailView
    const evalBtn = screen.getByRole('button', { name: /^evaluation$/i });
    fireEvent.click(evalBtn);
    expect(evalBtn).toHaveAttribute('aria-current', 'page');
    fireEvent.click(await screen.findByText('sess-alpha-001'));
    expect(await screen.findByText('Run tests and fix bug')).toBeInTheDocument();

    fireEvent.click(evalBtn);
    expect(await screen.findByText('Tool Reliability')).toBeInTheDocument();
  });

  it('validates FilterBar since > until, removes hardcoded codex, and clears workspaceId on provider change', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <FilterBar
        filters={{}}
        providers={[]}
        workspaces={[{ id: 'ws-1', path: '/a', providerId: 'claude' }]}
        onChange={onChange}
      />,
    );

    const providerSelect = screen.getByLabelText(/provider/i);
    expect(providerSelect.querySelector('option[value="codex"]')).toBeNull();

    rerender(
      <FilterBar
        filters={{ providerId: 'claude', workspaceId: 'ws-1', since: '2026-12-20T00:00:00.000Z' }}
        providers={['claude']}
        workspaces={[{ id: 'ws-1', path: '/a', providerId: 'claude' }]}
        onChange={onChange}
      />,
    );

    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: '' } });
    expect(onChange).toHaveBeenCalledWith(
      expect.not.objectContaining({ workspaceId: 'ws-1' }),
    );

    onChange.mockClear();
    fireEvent.change(screen.getByLabelText(/until/i), { target: { value: '2026-12-10' } });
    expect(screen.getByRole('alert')).toHaveTextContent(/since date cannot be after until/i);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('renders unpricedUsageCount warning, incompleteCount hint, and byModel table in OverviewView', async () => {
    mockApi.metrics.overview = vi.fn().mockResolvedValue({
      ...sampleOverview,
      tokenUsageAndCost: {
        ...sampleOverview.tokenUsageAndCost,
        unpricedUsageCount: 3,
      },
      toolCallsSummary: {
        ...sampleOverview.toolCallsSummary,
        incompleteCount: 2,
      },
    });

    render(<OverviewView filters={{}} refreshKey={0} />);
    expect(await screen.findByText(/3 unpriced/i)).toBeInTheDocument();
    expect(screen.getByText(/2 incomplete/i)).toBeInTheDocument();
    expect(screen.getByText('Token Usage by Model')).toBeInTheDocument();
    expect(screen.getByText('gpt-5')).toBeInTheDocument();
  });

  it('renders Incomplete column, outcome filter, and sessionsState error banner in EvaluationView', async () => {
    mockApi.metrics.evaluation = vi.fn().mockResolvedValue({
      ...sampleEvaluation,
      toolCalls: {
        ...sampleEvaluation.toolCalls,
        byTool: [
          {
            toolName: 'shell',
            count: 10,
            successCount: 7,
            errorCount: 1,
            incompleteCount: 2,
            successRatePct: 70,
            avgDurationMs: 250,
          },
        ],
      },
    });
    mockApi.metrics.sessions = vi.fn().mockRejectedValue(new Error('SQLite busy'));

    render(<EvaluationView filters={{}} refreshKey={0} onSelectSession={vi.fn()} />);
    expect(await screen.findByRole('columnheader', { name: 'Incomplete' })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/SQLite busy/);

    const outcomeSelect = screen.getByLabelText(/filter sessions by outcome/i);
    fireEvent.change(outcomeSelect, { target: { value: 'failed' } });
    await waitFor(() => {
      expect(mockApi.metrics.sessions).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'failed' }),
      );
    });
  });

  it('renders incomplete tool calls as incomplete, renders usage table, and re-queries on refreshKey in SessionDetailView', async () => {
    mockApi.metrics.sessionDetail = vi.fn().mockResolvedValue({
      ...sampleSessionDetail,
      toolCalls: [
        {
          id: 2,
          fileId: 1,
          eventId: 1,
          sessionId: 'sess-alpha-001',
          callId: 'call-2',
          toolName: 'shell',
          startedAt: '2026-12-28T10:00:10Z',
          endedAt: null,
          durationMs: null,
          exitStatus: null,
          isError: false,
          isRetry: false,
        },
      ],
      totals: {
        events: 1,
        toolCalls: 1,
        usage: 5,
        artifacts: 0,
        truncated: true,
      },
    });

    const { rerender } = render(
      <SessionDetailView sessionId="sess-alpha-001" refreshKey={0} onBack={vi.fn()} />,
    );

    expect(await screen.findByText('incomplete')).toBeInTheDocument();
    expect(screen.queryByText('ok')).not.toBeInTheDocument();
    expect(screen.getByText('Usage Breakdown (1 of 5)')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/1 of 5 usage records/i);

    rerender(<SessionDetailView sessionId="sess-alpha-001" refreshKey={1} onBack={vi.fn()} />);
    await waitFor(() => {
      expect(mockApi.metrics.sessionDetail).toHaveBeenCalledTimes(2);
    });
  });

  it('surfaces roots/failures errors, submits manual form on Enter, disables Scan while scanning, closes purge confirm on Escape, and sets role=alert on action error', async () => {
    mockApi.roots.list = vi.fn().mockRejectedValue(new Error('Roots DB error'));
    mockApi.metrics.parseFailures = vi.fn().mockRejectedValue(new Error('Failures DB error'));
    mockApi.roots.add = vi.fn().mockRejectedValue(new Error('Permission denied'));

    render(
      <RootsView
        onDataChanged={vi.fn()}
        scanProgress={null}
        isScanning={false}
        watchEnabled={false}
        onToggleWatch={vi.fn()}
      />,
    );

    expect(await screen.findByText(/Failed to load source roots: Roots DB error/)).toBeInTheDocument();
    expect(await screen.findByText(/Failed to load parse failures: Failures DB error/)).toBeInTheDocument();

    const input = screen.getByLabelText(/manual root path/i);
    fireEvent.change(input, { target: { value: '/tmp/bad-root' } });
    fireEvent.submit(input.closest('form')!);
    const permError = await screen.findByText(/Permission denied/);
    expect(permError.closest('[role="alert"]')).not.toBeNull();

    // Purge confirm closes on Escape
    fireEvent.click(screen.getByRole('button', { name: /purge index/i }));
    expect(screen.getByRole('button', { name: /confirm purge/i })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('button', { name: /confirm purge/i })).not.toBeInTheDocument();

    // Per-row Scan button is disabled while scanning
    cleanup();
    mockApi.roots.list = vi.fn().mockResolvedValue([
      {
        id: 1,
        path: '/Users/dev/.codex',
        providerId: 'codex',
        lastScanAt: '2026-12-28T12:00:00Z',
      },
    ]);
    mockApi.metrics.parseFailures = vi.fn().mockResolvedValue({ rows: [], total: 0 });
    render(
      <RootsView
        onDataChanged={vi.fn()}
        scanProgress={null}
        isScanning={true}
        watchEnabled={false}
        onToggleWatch={vi.fn()}
      />,
    );
    expect(await screen.findByRole('button', { name: /^scan$/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /^remove$/i })).toBeDisabled();
  });
});
