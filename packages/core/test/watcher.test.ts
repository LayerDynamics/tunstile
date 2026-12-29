import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AdapterRegistry,
  CodexAdapter,
  IndexStore,
  RootWatcher,
  ScanOrchestrator,
  type WatchUpdateEvent,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_ROOT = path.resolve(__dirname, '../../../fixtures/codex-sample');

function copyDirRecursive(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000, intervalMs = 50): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('scanner/RootWatcher', () => {
  const tempDirs: string[] = [];
  const stores: IndexStore[] = [];
  const watchers: RootWatcher[] = [];

  afterEach(async () => {
    for (const watcher of watchers.splice(0)) {
      await watcher.stop();
    }
    for (const store of stores.splice(0)) {
      store.close();
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('emits debounced file_updated and file_deleted events when watched files change', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnstile-watch-'));
    tempDirs.push(rootDir);
    copyDirRecursive(FIXTURE_ROOT, rootDir);

    const store = new IndexStore(':memory:');
    stores.push(store);
    const registry = new AdapterRegistry();
    registry.register(new CodexAdapter());
    const orchestrator = new ScanOrchestrator(store, registry);

    await orchestrator.scanRoot(rootDir);
    const root = store.getRootByPath(fs.realpathSync(rootDir))!;
    const rolloutRel = store
      .listFilePathsForRoot(root.id)
      .find((rel) => rel.includes('rollout-'));
    expect(rolloutRel).toBeDefined();

    const events: WatchUpdateEvent[] = [];
    const watcher = new RootWatcher(store, orchestrator);
    watchers.push(watcher);
    watcher.start(store.listRoots(), (ev) => events.push(ev));

    // Allow chokidar to settle its initial FS registration before mutating
    await new Promise((resolve) => setTimeout(resolve, 250));

    const rolloutAbs = path.join(rootDir, rolloutRel!);
    const appendedEvent =
      JSON.stringify({
        timestamp: '2026-12-29T12:00:00.000Z',
        type: 'event_msg',
        payload: { type: 'agent_message', message: 'watcher ping' },
      }) + '\n';
    fs.appendFileSync(rolloutAbs, appendedEvent);

    await waitFor(() =>
      events.some((ev) => ev.type === 'file_updated' && ev.relPath === rolloutRel),
    );

    const updated = events.find(
      (ev) => ev.type === 'file_updated' && ev.relPath === rolloutRel,
    );
    expect(updated).toEqual({
      type: 'file_updated',
      rootId: root.id,
      relPath: rolloutRel,
    });

    // Delete a watched file and expect file_deleted
    const historyAbs = path.join(rootDir, 'history.jsonl');
    fs.rmSync(historyAbs);

    await waitFor(() =>
      events.some((ev) => ev.type === 'file_deleted' && ev.relPath === 'history.jsonl'),
    );

    expect(store.getFileFingerprint(root.id, 'history.jsonl')).toBeUndefined();
    await watcher.stop();
  });
});
