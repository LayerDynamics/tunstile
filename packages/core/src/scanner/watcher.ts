import * as path from 'node:path';
import chokidar, { type FSWatcher } from 'chokidar';
import type { IndexStore } from '../db/store.js';
import { redactSecrets } from '../security/redact.js';
import type { SourceRootRecord } from '../types.js';
import type { ScanOrchestrator } from './engine.js';
import { normalizeRootPath } from './walker.js';

export interface WatchUpdateEvent {
  type: 'file_updated' | 'file_deleted' | 'error';
  rootId: number;
  relPath: string;
  message?: string;
}

interface NormalizedRoot {
  id: number;
  absPath: string;
}

const DEFAULT_MAX_CONCURRENCY = 4;
const MAX_ERROR_MESSAGE_LEN = 512;

function sanitizeMessage(message: string): string {
  return redactSecrets(message, MAX_ERROR_MESSAGE_LEN).text;
}

/**
 * Read-only chokidar watcher that debounces live writes via `awaitWriteFinish`
 * and processes incremental re-indexes through `ScanOrchestrator` with bounded
 * global concurrency and per-key coalescing.
 */
export class RootWatcher {
  private watcher: FSWatcher | null = null;
  private roots: NormalizedRoot[] = [];
  private readonly closingWatchers = new Set<Promise<void>>();
  private readonly maxConcurrency: number;
  private activeCount = 0;
  private readonly readyQueue: string[] = [];
  private readonly pendingTasks = new Map<string, () => Promise<void>>();
  private readonly inFlightKeys = new Set<string>();
  private readonly dirtyTasks = new Map<string, () => Promise<void>>();
  private drainWaiters: Array<() => void> = [];
  private stopped = false;
  private watcherGeneration = 0;

  constructor(
    private readonly store: IndexStore,
    private readonly orchestrator: ScanOrchestrator,
    options?: { maxConcurrency?: number },
  ) {
    this.maxConcurrency = Math.max(1, options?.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY);
  }

  private resolveRoot(absPath: string): { root: NormalizedRoot; relPath: string } | null {
    const resolved = normalizeRootPath(absPath);
    for (const root of this.roots) {
      const prefix = root.absPath.endsWith(path.sep) ? root.absPath : root.absPath + path.sep;
      if (resolved === root.absPath || resolved.startsWith(prefix)) {
        const relPath = path.relative(root.absPath, resolved).split(path.sep).join('/');
        if (relPath.length === 0) {
          return null;
        }
        return { root, relPath };
      }
    }
    return null;
  }

  private notifyDrainIfIdle(): void {
    if (this.activeCount === 0 && this.readyQueue.length === 0 && this.drainWaiters.length > 0) {
      const waiters = this.drainWaiters;
      this.drainWaiters = [];
      for (const resolve of waiters) {
        resolve();
      }
    }
  }

  private waitForDrain(): Promise<void> {
    if (this.activeCount === 0 && this.readyQueue.length === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.drainWaiters.push(resolve);
    });
  }

  private enqueue(key: string, myGen: number, task: () => Promise<void>): void {
    if (this.stopped || myGen !== this.watcherGeneration) {
      return;
    }
    if (this.inFlightKeys.has(key)) {
      this.dirtyTasks.set(key, task);
      return;
    }
    const alreadyQueued = this.pendingTasks.has(key);
    this.pendingTasks.set(key, task);
    if (!alreadyQueued) {
      this.readyQueue.push(key);
    }
    this.pump(myGen);
  }

  private pump(myGen: number): void {
    while (this.activeCount < this.maxConcurrency && this.readyQueue.length > 0) {
      if (this.stopped || myGen !== this.watcherGeneration) {
        this.notifyDrainIfIdle();
        return;
      }
      const key = this.readyQueue.shift()!;
      const task = this.pendingTasks.get(key);
      this.pendingTasks.delete(key);
      if (!task) {
        continue;
      }
      this.activeCount += 1;
      this.inFlightKeys.add(key);
      void (async () => {
        try {
          if (!this.stopped && myGen === this.watcherGeneration) {
            await task();
          }
        } catch {
          // Tasks isolate their own errors; swallow any unexpected rejection here.
        } finally {
          this.inFlightKeys.delete(key);
          this.activeCount -= 1;
          if (myGen === this.watcherGeneration) {
            const dirty = this.dirtyTasks.get(key);
            if (dirty && !this.stopped) {
              this.dirtyTasks.delete(key);
              this.pendingTasks.set(key, dirty);
              this.readyQueue.push(key);
            }
            this.pump(myGen);
          }
          this.notifyDrainIfIdle();
        }
      })();
    }
    this.notifyDrainIfIdle();
  }

  start(roots: SourceRootRecord[], onUpdate: (ev: WatchUpdateEvent) => void): void {
    this.watcherGeneration += 1;
    const myGen = this.watcherGeneration;

    if (this.watcher) {
      const previous = this.watcher;
      this.watcher = null;
      const closePromise = previous.close().catch(() => {});
      this.closingWatchers.add(closePromise);
      void closePromise.finally(() => {
        this.closingWatchers.delete(closePromise);
      });
    }

    this.readyQueue.length = 0;
    this.pendingTasks.clear();
    this.dirtyTasks.clear();
    this.stopped = false;
    this.roots = roots
      .map((r) => ({ id: r.id, absPath: normalizeRootPath(r.path) }))
      .sort((a, b) => b.absPath.length - a.absPath.length);

    if (this.roots.length === 0) {
      return;
    }

    const watcher = chokidar.watch(
      this.roots.map((r) => r.absPath),
      {
        ignoreInitial: true,
        ignorePermissionErrors: true,
        followSymlinks: false,
        awaitWriteFinish: {
          stabilityThreshold: 400,
          pollInterval: 100,
        },
      },
    );

    const handleUpsert = (absPath: string): void => {
      if (this.stopped || myGen !== this.watcherGeneration) {
        return;
      }
      const match = this.resolveRoot(absPath);
      if (!match) {
        return;
      }
      const key = `${match.root.id}:${match.relPath}`;
      this.enqueue(key, myGen, async () => {
        try {
          const status = await this.orchestrator.scanSingleFile(
            match.root.id,
            match.root.absPath,
            absPath,
          );
          if (this.stopped || myGen !== this.watcherGeneration) {
            return;
          }
          if (status === 'parsed' || status === 'fallback') {
            onUpdate({
              type: 'file_updated',
              rootId: match.root.id,
              relPath: match.relPath,
            });
          } else if (status === 'failed') {
            onUpdate({
              type: 'error',
              rootId: match.root.id,
              relPath: match.relPath,
              message: sanitizeMessage('Failed to parse updated file'),
            });
          }
        } catch (err) {
          if (this.stopped || myGen !== this.watcherGeneration) {
            return;
          }
          onUpdate({
            type: 'error',
            rootId: match.root.id,
            relPath: match.relPath,
            message: sanitizeMessage(err instanceof Error ? err.message : String(err)),
          });
        }
      });
    };

    const handleUnlink = (absPath: string): void => {
      if (this.stopped || myGen !== this.watcherGeneration) {
        return;
      }
      const match = this.resolveRoot(absPath);
      if (!match) {
        return;
      }
      const key = `${match.root.id}:${match.relPath}`;
      this.enqueue(key, myGen, async () => {
        try {
          const deleted = this.store.deleteFilesByRelPaths(match.root.id, [match.relPath]);
          if (this.stopped || myGen !== this.watcherGeneration) {
            return;
          }
          if (deleted > 0) {
            onUpdate({
              type: 'file_deleted',
              rootId: match.root.id,
              relPath: match.relPath,
            });
          }
        } catch (err) {
          if (this.stopped || myGen !== this.watcherGeneration) {
            return;
          }
          onUpdate({
            type: 'error',
            rootId: match.root.id,
            relPath: match.relPath,
            message: sanitizeMessage(err instanceof Error ? err.message : String(err)),
          });
        }
      });
    };

    const handleUnlinkDir = (absPath: string): void => {
      if (this.stopped || myGen !== this.watcherGeneration) {
        return;
      }
      const match = this.resolveRoot(absPath);
      if (!match) {
        return;
      }
      const key = `${match.root.id}:dir:${match.relPath}`;
      this.enqueue(key, myGen, async () => {
        try {
          const deleted = this.store.deleteFilesByPrefix(match.root.id, match.relPath);
          if (this.stopped || myGen !== this.watcherGeneration) {
            return;
          }
          if (deleted > 0) {
            onUpdate({
              type: 'file_deleted',
              rootId: match.root.id,
              relPath: match.relPath,
            });
          }
        } catch (err) {
          if (this.stopped || myGen !== this.watcherGeneration) {
            return;
          }
          onUpdate({
            type: 'error',
            rootId: match.root.id,
            relPath: match.relPath,
            message: sanitizeMessage(err instanceof Error ? err.message : String(err)),
          });
        }
      });
    };

    watcher.on('add', handleUpsert);
    watcher.on('change', handleUpsert);
    watcher.on('unlink', handleUnlink);
    watcher.on('unlinkDir', handleUnlinkDir);
    watcher.on('error', (err) => {
      if (this.stopped || myGen !== this.watcherGeneration) {
        return;
      }
      onUpdate({
        type: 'error',
        rootId: 0,
        relPath: '',
        message: sanitizeMessage(err instanceof Error ? err.message : String(err)),
      });
    });

    this.watcher = watcher;
  }

  async stop(): Promise<void> {
    this.watcherGeneration += 1;
    const myGen = this.watcherGeneration;
    this.stopped = true;
    const active = this.watcher;
    this.watcher = null;
    try {
      if (active) {
        await active.close().catch(() => {});
      }
      if (this.closingWatchers.size > 0) {
        await Promise.allSettled(Array.from(this.closingWatchers));
      }
      this.readyQueue.length = 0;
      this.pendingTasks.clear();
      this.dirtyTasks.clear();
      await this.waitForDrain();
    } finally {
      if (myGen === this.watcherGeneration) {
        this.readyQueue.length = 0;
        this.pendingTasks.clear();
        this.dirtyTasks.clear();
      }
    }
  }
}
