import * as path from 'node:path';
import chokidar, { type FSWatcher } from 'chokidar';
import type { IndexStore } from '../db/store.js';
import type { SourceRootRecord } from '../types.js';
import type { ScanOrchestrator } from './engine.js';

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

/**
 * Read-only chokidar watcher that debounces live writes via `awaitWriteFinish`
 * and serializes per-file incremental re-indexes through `ScanOrchestrator`.
 */
export class RootWatcher {
  private watcher: FSWatcher | null = null;
  private roots: NormalizedRoot[] = [];
  private readonly queues = new Map<string, Promise<void>>();
  private stopped = false;
  private watcherGeneration = 0;

  constructor(
    private readonly store: IndexStore,
    private readonly orchestrator: ScanOrchestrator,
  ) {}

  private resolveRoot(absPath: string): { root: NormalizedRoot; relPath: string } | null {
    const resolved = path.resolve(absPath);
    for (const root of this.roots) {
      if (resolved === root.absPath || resolved.startsWith(root.absPath + path.sep)) {
        const relPath = path.relative(root.absPath, resolved).split(path.sep).join('/');
        if (relPath.length === 0) {
          return null;
        }
        return { root, relPath };
      }
    }
    return null;
  }

  private enqueue(key: string, myGen: number, task: () => Promise<void>): void {
    const prev = this.queues.get(key) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        if (this.stopped || myGen !== this.watcherGeneration) {
          return;
        }
        await task();
      })
      .finally(() => {
        if (this.queues.get(key) === next) {
          this.queues.delete(key);
        }
      });
    this.queues.set(key, next);
  }

  start(roots: SourceRootRecord[], onUpdate: (ev: WatchUpdateEvent) => void): void {
    this.watcherGeneration += 1;
    const myGen = this.watcherGeneration;

    if (this.watcher) {
      const previous = this.watcher;
      this.watcher = null;
      void previous.close();
    }

    this.stopped = false;
    this.roots = roots
      .map((r) => ({ id: r.id, absPath: path.resolve(r.path) }))
      .sort((a, b) => b.absPath.length - a.absPath.length);

    if (this.roots.length === 0) {
      return;
    }

    const watcher = chokidar.watch(
      this.roots.map((r) => r.absPath),
      {
        ignoreInitial: true,
        ignorePermissionErrors: true,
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
              message: 'Failed to parse updated file',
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
            message: err instanceof Error ? err.message : String(err),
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
            message: err instanceof Error ? err.message : String(err),
          });
        }
      });
    };

    watcher.on('add', handleUpsert);
    watcher.on('change', handleUpsert);
    watcher.on('unlink', handleUnlink);
    watcher.on('error', (err) => {
      if (this.stopped || myGen !== this.watcherGeneration) {
        return;
      }
      onUpdate({
        type: 'error',
        rootId: 0,
        relPath: '',
        message: err instanceof Error ? err.message : String(err),
      });
    });

    this.watcher = watcher;
  }

  async stop(): Promise<void> {
    this.watcherGeneration += 1;
    this.stopped = true;
    const active = this.watcher;
    this.watcher = null;
    if (active) {
      await active.close();
    }
    const pending = Array.from(this.queues.values());
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
    this.queues.clear();
  }
}
