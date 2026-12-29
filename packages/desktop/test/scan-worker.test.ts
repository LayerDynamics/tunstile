import { describe, expect, it, vi } from 'vitest';
import type { ScanReport } from '@turnstile/core';
import { createWorkerController, isWorkerCommand } from '../src/worker/scan-worker';
import type { WorkerEvent } from '../src/shared/ipc-types';

function makeReport(rootId: number, status: ScanReport['status']): ScanReport {
  return {
    id: rootId,
    rootId,
    providerId: 'codex',
    status,
    startedAt: '2026-12-28T00:00:00.000Z',
    finishedAt: '2026-12-28T00:00:01.000Z',
    durationMs: 1000,
    filesSeen: 1,
    filesParsed: status === 'completed' ? 1 : 0,
    filesFallback: 0,
    filesFailed: 0,
    filesSkipped: 0,
    filesDeleted: 0,
    bytesScanned: 100,
  };
}

describe('scan-worker controller', () => {
  it('waits for superseded scan to settle and suppresses premature scan_complete', async () => {
    const events: WorkerEvent[] = [];
    const callOrder: string[] = [];

    let resolveFirst!: (report: ScanReport) => void;
    let firstSignal!: AbortSignal;
    let resolveSecond!: (report: ScanReport) => void;

    const scanRoot = vi.fn((rootPath: string, options?: { signal?: AbortSignal }) => {
      callOrder.push(`start:${rootPath}`);
      if (rootPath === '/root-1') {
        firstSignal = options!.signal!;
        return new Promise<ScanReport>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return new Promise<ScanReport>((resolve) => {
        resolveSecond = resolve;
      });
    });

    const controller = createWorkerController({
      scanRoot,
      scanAllRoots: vi.fn().mockResolvedValue([]),
      listRoots: vi.fn().mockReturnValue([]),
      startWatch: vi.fn(),
      stopWatch: vi.fn().mockResolvedValue(undefined),
      emit: (ev) => events.push(ev),
      close: vi.fn(),
    });

    const firstCmdPromise = controller.handleCommand({ type: 'scan_root', rootPath: '/root-1' });
    await vi.waitFor(() => {
      expect(callOrder).toEqual(['start:/root-1']);
    });

    // Queue replacement scan while /root-1 is still active.
    const secondCmdPromise = controller.handleCommand({ type: 'scan_root', rootPath: '/root-2' });
    expect(firstSignal.aborted).toBe(true);
    // Must not start /root-2 before /root-1 settles.
    expect(callOrder).toEqual(['start:/root-1']);

    resolveFirst(makeReport(1, 'cancelled'));
    await vi.waitFor(() => {
      expect(callOrder).toEqual(['start:/root-1', 'start:/root-2']);
    });

    // Aborted first scan must NOT have emitted scan_complete or error.
    expect(events).toEqual([]);

    resolveSecond(makeReport(2, 'completed'));
    await Promise.all([firstCmdPromise, secondCmdPromise]);
    await controller.shutdown();
  });

  it('emits scan_complete only for the active replacement scan', async () => {
    const events: WorkerEvent[] = [];
    let resolveFirst!: (report: ScanReport) => void;
    let resolveSecond!: (report: ScanReport) => void;

    const scanRoot = vi.fn((rootPath: string) => {
      if (rootPath === '/root-1') {
        return new Promise<ScanReport>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return new Promise<ScanReport>((resolve) => {
        resolveSecond = resolve;
      });
    });

    const controller = createWorkerController({
      scanRoot,
      scanAllRoots: vi.fn().mockResolvedValue([]),
      listRoots: vi.fn().mockReturnValue([]),
      startWatch: vi.fn(),
      stopWatch: vi.fn().mockResolvedValue(undefined),
      emit: (ev) => events.push(ev),
      close: vi.fn(),
    });

    const firstCmd = controller.handleCommand({ type: 'scan_root', rootPath: '/root-1' });
    await vi.waitFor(() => {
      expect(scanRoot).toHaveBeenCalledTimes(1);
    });
    const secondCmd = controller.handleCommand({ type: 'scan_root', rootPath: '/root-2' });
    resolveFirst(makeReport(1, 'cancelled'));
    await vi.waitFor(() => {
      expect(scanRoot).toHaveBeenCalledTimes(2);
    });

    expect(events).toHaveLength(0);

    resolveSecond(makeReport(2, 'completed'));
    await Promise.all([firstCmd, secondCmd]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'scan_complete',
      reports: [expect.objectContaining({ rootId: 2, status: 'completed' })],
    });
  });

  it('pauses watcher during scan, serializes set_watch, and allows cancel_scan to bypass immediately', async () => {
    const events: WorkerEvent[] = [];
    const order: string[] = [];
    let releaseScan!: () => void;
    let activeSignal!: AbortSignal;

    const controller = createWorkerController({
      scanRoot: vi.fn((_path, options) => {
        activeSignal = options!.signal!;
        order.push('scan:start');
        return new Promise<ScanReport>((resolve) => {
          releaseScan = () => {
            order.push('scan:end');
            resolve(makeReport(1, 'cancelled'));
          };
        });
      }),
      scanAllRoots: vi.fn().mockResolvedValue([]),
      listRoots: vi.fn().mockReturnValue([
        { id: 1, path: '/root-1', providerId: 'codex', lastScanAt: null },
      ]),
      startWatch: vi.fn(() => {
        order.push('watch:start');
      }),
      stopWatch: vi.fn(async () => {
        order.push('watch:stop');
      }),
      emit: (ev) => events.push(ev),
      close: vi.fn(),
    });

    const scanPromise = controller.handleCommand({ type: 'scan_root', rootPath: '/root-1' });
    await vi.waitFor(() => {
      expect(order).toEqual(['watch:stop', 'scan:start']);
    });

    // set_watch must wait until the active scan finishes so watcher and scanner never race.
    const watchOn = controller.handleCommand({ type: 'set_watch', enabled: true });
    expect(order).toEqual(['watch:stop', 'scan:start']);

    // cancel_scan bypasses commandQueue and aborts immediately.
    await controller.handleCommand({ type: 'cancel_scan' });
    expect(activeSignal.aborted).toBe(true);

    releaseScan();
    await Promise.all([scanPromise, watchOn]);
    expect(order).toEqual(['watch:stop', 'scan:start', 'scan:end', 'watch:stop', 'watch:start']);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'scan_complete',
        reports: [expect.objectContaining({ status: 'cancelled' })],
      }),
    ]);
  });

  it('catches startWatch throwing inside launchScan finally and emits set_watch error', async () => {
    const events: WorkerEvent[] = [];
    const controller = createWorkerController({
      scanRoot: vi.fn().mockResolvedValue(makeReport(1, 'completed')),
      scanAllRoots: vi.fn().mockResolvedValue([]),
      listRoots: vi.fn().mockReturnValue([
        { id: 1, path: '/root-1', providerId: 'codex', lastScanAt: null },
      ]),
      startWatch: vi.fn(() => {
        throw new Error('watcher boom');
      }),
      stopWatch: vi.fn().mockResolvedValue(undefined),
      emit: (ev) => events.push(ev),
      close: vi.fn(),
    });

    await controller.handleCommand({ type: 'set_watch', enabled: true });
    events.length = 0;

    await expect(
      controller.handleCommand({ type: 'scan_root', rootPath: '/root-1' }),
    ).resolves.toBeUndefined();

    expect(events).toEqual([
      expect.objectContaining({ type: 'scan_complete' }),
      { type: 'error', message: 'watcher boom', context: 'set_watch' },
    ]);
  });

  it('shutdown drains commandQueue, prevents queued set_watch from starting watcher, and ignores new commands', async () => {
    const order: string[] = [];
    let releaseScan!: () => void;
    const startWatch = vi.fn(() => {
      order.push('watch:start');
    });
    const scanAllRoots = vi.fn(async () => {
      order.push('scanAll:unexpected');
      return [];
    });

    const controller = createWorkerController({
      scanRoot: vi.fn(
        () =>
          new Promise<ScanReport>((resolve) => {
            order.push('scan:start');
            releaseScan = () => {
              order.push('scan:end');
              resolve(makeReport(1, 'cancelled'));
            };
          }),
      ),
      scanAllRoots,
      listRoots: vi.fn().mockReturnValue([
        { id: 1, path: '/root-1', providerId: 'codex', lastScanAt: null },
      ]),
      startWatch,
      stopWatch: vi.fn(async () => {
        order.push('watch:stop');
      }),
      emit: vi.fn(),
      close: vi.fn(() => {
        order.push('db:close');
      }),
    });

    const scanPromise = controller.handleCommand({ type: 'scan_root', rootPath: '/root-1' });
    await vi.waitFor(() => {
      expect(order).toEqual(['watch:stop', 'scan:start']);
    });

    const queuedWatch = controller.handleCommand({ type: 'set_watch', enabled: true });
    const shutdownPromise = controller.shutdown();

    // New commands after shutdown starts are ignored.
    await controller.handleCommand({ type: 'scan_all' });

    releaseScan();
    await Promise.all([scanPromise, queuedWatch, shutdownPromise]);

    expect(startWatch).not.toHaveBeenCalled();
    expect(scanAllRoots).not.toHaveBeenCalled();
    expect(order[order.length - 1]).toBe('db:close');
    expect(order[order.length - 2]).toBe('watch:stop');
  });

  it('validates all fields in isWorkerCommand', () => {
    expect(isWorkerCommand({ type: 'scan_root', rootPath: '/a/.codex' })).toBe(true);
    expect(isWorkerCommand({ type: 'scan_root', rootPath: '/a/.codex', full: true })).toBe(true);
    expect(isWorkerCommand({ type: 'scan_root', rootPath: '' })).toBe(false);
    expect(isWorkerCommand({ type: 'scan_root', rootPath: '   ' })).toBe(false);
    expect(isWorkerCommand({ type: 'scan_root', rootPath: '/a/.codex', full: 'true' })).toBe(false);
    expect(isWorkerCommand({ type: 'scan_root' })).toBe(false);

    expect(isWorkerCommand({ type: 'scan_all' })).toBe(true);
    expect(isWorkerCommand({ type: 'scan_all', full: false })).toBe(true);
    expect(isWorkerCommand({ type: 'scan_all', full: 1 })).toBe(false);

    expect(isWorkerCommand({ type: 'cancel_scan' })).toBe(true);

    expect(isWorkerCommand({ type: 'set_watch', enabled: true })).toBe(true);
    expect(isWorkerCommand({ type: 'set_watch', enabled: false })).toBe(true);
    expect(isWorkerCommand({ type: 'set_watch', enabled: 'true' })).toBe(false);
    expect(isWorkerCommand({ type: 'set_watch' })).toBe(false);

    expect(isWorkerCommand(null)).toBe(false);
    expect(isWorkerCommand([])).toBe(false);
    expect(isWorkerCommand('scan_all')).toBe(false);
    expect(isWorkerCommand({ type: 'unknown' })).toBe(false);
  });
});
