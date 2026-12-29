import { describe, expect, it, vi } from 'vitest';
import type { ScanReport } from '@turnstile/core';
import { createWorkerController } from '../src/worker/scan-worker';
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

    await controller.handleCommand({ type: 'scan_root', rootPath: '/root-1' });
    expect(callOrder).toEqual(['start:/root-1']);

    // Queue replacement scan while /root-1 is still active.
    const secondCmdPromise = controller.handleCommand({ type: 'scan_root', rootPath: '/root-2' });
    expect(firstSignal.aborted).toBe(true);
    // Must not start /root-2 before /root-1 settles.
    expect(callOrder).toEqual(['start:/root-1']);

    resolveFirst(makeReport(1, 'cancelled'));
    await secondCmdPromise;

    expect(callOrder).toEqual(['start:/root-1', 'start:/root-2']);
    // Aborted first scan must NOT have emitted scan_complete or error.
    expect(events).toEqual([]);

    resolveSecond(makeReport(2, 'completed'));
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

    await controller.handleCommand({ type: 'scan_root', rootPath: '/root-1' });
    const secondCmd = controller.handleCommand({ type: 'scan_root', rootPath: '/root-2' });
    resolveFirst(makeReport(1, 'cancelled'));
    await secondCmd;

    expect(events).toHaveLength(0);

    resolveSecond(makeReport(2, 'completed'));
    await vi.waitFor(() => {
      expect(events).toHaveLength(1);
    });
    expect(events[0]).toMatchObject({
      type: 'scan_complete',
      reports: [expect.objectContaining({ rootId: 2, status: 'completed' })],
    });
  });

  it('serializes set_watch and allows cancel_scan to bypass the queue immediately', async () => {
    const events: WorkerEvent[] = [];
    const order: string[] = [];
    let releaseFirstStop!: () => void;
    let activeSignal!: AbortSignal;

    const stopWatch = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          order.push('stop:start');
          if (!releaseFirstStop) {
            releaseFirstStop = () => {
              order.push('stop:end');
              resolve();
            };
          } else {
            order.push('stop:end');
            resolve();
          }
        }),
    );

    const controller = createWorkerController({
      scanRoot: vi.fn((_path, options) => {
        activeSignal = options!.signal!;
        return new Promise<ScanReport>(() => undefined);
      }),
      scanAllRoots: vi.fn().mockResolvedValue([]),
      listRoots: vi.fn().mockReturnValue([
        { id: 1, path: '/root-1', providerId: 'codex', lastScanAt: null },
      ]),
      startWatch: vi.fn(() => {
        order.push('watch:start');
      }),
      stopWatch,
      emit: (ev) => events.push(ev),
      close: vi.fn(),
    });

    await controller.handleCommand({ type: 'scan_root', rootPath: '/root-1' });
    const watch1 = controller.handleCommand({ type: 'set_watch', enabled: true });
    const watch2 = controller.handleCommand({ type: 'set_watch', enabled: false });

    // Only the first stopWatch should have begun.
    await vi.waitFor(() => {
      expect(stopWatch).toHaveBeenCalledTimes(1);
    });

    // cancel_scan must abort immediately without waiting for set_watch queue.
    await controller.handleCommand({ type: 'cancel_scan' });
    expect(activeSignal.aborted).toBe(true);

    releaseFirstStop();
    await Promise.all([watch1, watch2]);
    expect(order).toEqual(['stop:start', 'stop:end', 'watch:start', 'stop:start', 'stop:end']);
    expect(events).toEqual([]);
  });
});
