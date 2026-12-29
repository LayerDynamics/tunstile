import {
  AdapterRegistry,
  CodexAdapter,
  getDefaultDbPath,
  IndexStore,
  RootWatcher,
  ScanOrchestrator,
  type ScanRootOptions,
} from '@turnstile/core';
import type { WorkerCommand, WorkerEvent } from '../shared/ipc-types.js';

interface ParentPortLike {
  on(event: 'message', listener: (messageEvent: { data: unknown }) => void): void;
  postMessage(message: WorkerEvent): void;
}

const parentPort = (process as NodeJS.Process & { parentPort?: ParentPortLike }).parentPort;

function emit(event: WorkerEvent): void {
  if (parentPort) {
    parentPort.postMessage(event);
  }
}

function createWorkerRuntime(): {
  handleCommand(cmd: WorkerCommand): Promise<void>;
  shutdown(): Promise<void>;
} {
  const dbPath = getDefaultDbPath();
  const store = new IndexStore(dbPath);
  const registry = new AdapterRegistry();
  registry.register(new CodexAdapter());
  const orchestrator = new ScanOrchestrator(store, registry);
  const watcher = new RootWatcher(store, orchestrator);

  let activeAbort: AbortController | null = null;
  let watchEnabled = false;

  async function runScan(cmd: Extract<WorkerCommand, { type: 'scan_root' | 'scan_all' }>): Promise<void> {
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }

    const controller = new AbortController();
    activeAbort = controller;

    const options: ScanRootOptions = {
      signal: controller.signal,
      onProgress(progress) {
        emit({ type: 'scan_progress', progress });
      },
    };
    if (cmd.full !== undefined) {
      options.full = cmd.full;
    }

    try {
      const reports =
        cmd.type === 'scan_root'
          ? [await orchestrator.scanRoot(cmd.rootPath, options)]
          : await orchestrator.scanAllRoots(options);
      emit({ type: 'scan_complete', reports });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      emit({ type: 'error', message, context: cmd.type });
    } finally {
      if (activeAbort === controller) {
        activeAbort = null;
      }
    }
  }

  async function applyWatch(enabled: boolean): Promise<void> {
    watchEnabled = enabled;
    await watcher.stop();
    if (!watchEnabled) {
      return;
    }
    const roots = store.listRoots();
    if (roots.length === 0) {
      return;
    }
    watcher.start(roots, (event) => {
      emit({ type: 'watch_update', event });
    });
  }

  return {
    async handleCommand(cmd: WorkerCommand): Promise<void> {
      switch (cmd.type) {
        case 'scan_root':
        case 'scan_all': {
          await runScan(cmd);
          return;
        }
        case 'cancel_scan': {
          if (activeAbort) {
            activeAbort.abort();
            activeAbort = null;
          }
          return;
        }
        case 'set_watch': {
          try {
            await applyWatch(cmd.enabled);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            emit({ type: 'error', message, context: 'set_watch' });
          }
          return;
        }
      }
    },
    async shutdown(): Promise<void> {
      if (activeAbort) {
        activeAbort.abort();
        activeAbort = null;
      }
      await watcher.stop();
      store.close();
    },
  };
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

const runtime = createWorkerRuntime();

if (parentPort) {
  parentPort.on('message', (messageEvent) => {
    const payload = messageEvent.data;
    if (!isWorkerCommand(payload)) {
      emit({ type: 'error', message: 'Invalid worker command payload.', context: 'ipc' });
      return;
    }
    void runtime.handleCommand(payload);
  });
}

function handleTermination(): void {
  void runtime.shutdown().finally(() => {
    process.exit(0);
  });
}

process.on('SIGTERM', handleTermination);
process.on('SIGINT', handleTermination);
