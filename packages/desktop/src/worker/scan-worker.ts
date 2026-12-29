import {
  createDefaultRegistry,
  getDefaultDbPath,
  IndexStore,
  RootWatcher,
  ScanOrchestrator,
  type ScanReport,
  type ScanRootOptions,
  type SourceRootRecord,
  type WatchUpdateEvent,
} from '@turnstile/core';
import type { WorkerCommand, WorkerEvent } from '../shared/ipc-types.js';

interface ParentPortLike {
  on(event: 'message', listener: (messageEvent: { data: unknown }) => void): void;
  postMessage(message: WorkerEvent): void;
}

export interface WorkerControllerDeps {
  scanRoot(rootPath: string, options?: ScanRootOptions): Promise<ScanReport>;
  scanAllRoots(options?: ScanRootOptions): Promise<ScanReport[]>;
  listRoots(): SourceRootRecord[];
  startWatch(roots: SourceRootRecord[], onEvent: (event: WatchUpdateEvent) => void): void;
  stopWatch(): Promise<void>;
  emit(event: WorkerEvent): void;
  close(): void;
}

export interface WorkerController {
  handleCommand(cmd: WorkerCommand): Promise<void>;
  shutdown(): Promise<void>;
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  return error instanceof Error && error.name === 'AbortError';
}

export function createWorkerController(deps: WorkerControllerDeps): WorkerController {
  let activeAbort: AbortController | null = null;
  let activeScanPromise: Promise<void> | null = null;
  let scanGeneration = 0;
  let cancelledThroughGen = 0;
  let watchEnabled = false;
  let commandQueue: Promise<void> = Promise.resolve();

  function enqueue(task: () => Promise<void>): Promise<void> {
    const next = commandQueue.then(task, task);
    commandQueue = next.catch(() => undefined);
    return next;
  }

  async function settleActiveScan(): Promise<void> {
    if (!activeScanPromise) {
      return;
    }
    try {
      await activeScanPromise;
    } catch {
      // Aborted/superseded scan errors are handled inside the scan task itself.
    }
  }

  function launchScan(
    cmd: Extract<WorkerCommand, { type: 'scan_root' | 'scan_all' }>,
    myGen: number,
  ): Promise<void> {
    // Abort any running scan immediately, then serialize transition on commandQueue.
    activeAbort?.abort();

    return enqueue(async () => {
      await settleActiveScan();

      if (myGen !== scanGeneration) {
        return;
      }

      if (myGen <= cancelledThroughGen) {
        deps.emit({ type: 'scan_complete', reports: [] });
        return;
      }

      // Pause watcher while scanning so RootWatcher and ScanOrchestrator never write concurrently.
      await deps.stopWatch();

      const controller = new AbortController();
      activeAbort = controller;

      const options: ScanRootOptions = {
        signal: controller.signal,
        onProgress(progress) {
          if (myGen === scanGeneration) {
            deps.emit({ type: 'scan_progress', progress });
          }
        },
      };
      if (cmd.full !== undefined) {
        options.full = cmd.full;
      }

      const runPromise = (async () => {
        try {
          const reports =
            cmd.type === 'scan_root'
              ? [await deps.scanRoot(cmd.rootPath, options)]
              : await deps.scanAllRoots(options);
          if (myGen === scanGeneration) {
            deps.emit({ type: 'scan_complete', reports });
          }
        } catch (error) {
          if (myGen !== scanGeneration) {
            return;
          }
          if (isAbortError(error, controller.signal)) {
            deps.emit({ type: 'scan_complete', reports: [] });
            return;
          }
          const message = error instanceof Error ? error.message : String(error);
          deps.emit({ type: 'error', message, context: 'scan' });
        } finally {
          if (activeAbort === controller) {
            activeAbort = null;
            activeScanPromise = null;
          }
          if (watchEnabled && myGen === scanGeneration) {
            const roots = deps.listRoots();
            if (roots.length > 0) {
              deps.startWatch(roots, (event) => {
                deps.emit({ type: 'watch_update', event });
              });
            }
          }
        }
      })();

      activeScanPromise = runPromise;
      await runPromise;
    });
  }

  async function applyWatch(enabled: boolean): Promise<void> {
    watchEnabled = enabled;
    await deps.stopWatch();
    if (!watchEnabled) {
      return;
    }
    const roots = deps.listRoots();
    if (roots.length === 0) {
      return;
    }
    deps.startWatch(roots, (event) => {
      deps.emit({ type: 'watch_update', event });
    });
  }

  return {
    async handleCommand(cmd: WorkerCommand): Promise<void> {
      switch (cmd.type) {
        case 'scan_root':
        case 'scan_all': {
          const myGen = ++scanGeneration;
          await launchScan(cmd, myGen);
          return;
        }
        case 'cancel_scan': {
          // Bypass the command queue and abort immediately.
          cancelledThroughGen = scanGeneration;
          activeAbort?.abort();
          return;
        }
        case 'set_watch': {
          await enqueue(async () => {
            try {
              await applyWatch(cmd.enabled);
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              deps.emit({ type: 'error', message, context: 'set_watch' });
            }
          });
          return;
        }
      }
    },
    async shutdown(): Promise<void> {
      cancelledThroughGen = ++scanGeneration;
      activeAbort?.abort();
      await settleActiveScan();
      await deps.stopWatch();
      deps.close();
    },
  };
}

function createWorkerRuntime(emit: (event: WorkerEvent) => void): WorkerController {
  const dbPath = getDefaultDbPath();
  const store = new IndexStore(dbPath);
  const registry = createDefaultRegistry();
  const orchestrator = new ScanOrchestrator(store, registry);
  const watcher = new RootWatcher(store, orchestrator);

  return createWorkerController({
    scanRoot: (rootPath, options) => orchestrator.scanRoot(rootPath, options),
    scanAllRoots: (options) => orchestrator.scanAllRoots(options),
    listRoots: () => store.listRoots(),
    startWatch: (roots, onEvent) => watcher.start(roots, onEvent),
    stopWatch: () => watcher.stop(),
    emit,
    close: () => store.close(),
  });
}

function isWorkerCommand(value: unknown): value is WorkerCommand {
  if (typeof value !== 'object' || value === null || !('type' in value)) {
    return false;
  }
  const type = (value as { type?: unknown }).type;
  return (
    type === 'scan_root' ||
    type === 'scan_all' ||
    type === 'cancel_scan' ||
    type === 'set_watch'
  );
}

const parentPort = (process as NodeJS.Process & { parentPort?: ParentPortLike }).parentPort;

if (parentPort) {
  const emit = (event: WorkerEvent): void => {
    parentPort.postMessage(event);
  };
  const runtime = createWorkerRuntime(emit);

  parentPort.on('message', (messageEvent) => {
    const payload = messageEvent.data;
    if (!isWorkerCommand(payload)) {
      emit({ type: 'error', message: 'Invalid worker command payload.', context: 'ipc' });
      return;
    }
    void runtime.handleCommand(payload);
  });

  const handleTermination = (): void => {
    void runtime.shutdown().finally(() => {
      process.exit(0);
    });
  };

  process.on('SIGTERM', handleTermination);
  process.on('SIGINT', handleTermination);
}
