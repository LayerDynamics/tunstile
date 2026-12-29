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

  it('removes indexed descendants on unlinkDir, handles double start(), and redacts error messages', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnstile-watch-dir-'));
    tempDirs.push(rootDir);
    copyDirRecursive(FIXTURE_ROOT, rootDir);

    const store = new IndexStore(':memory:');
    stores.push(store);
    const registry = new AdapterRegistry();
    registry.register(new CodexAdapter());
    const orchestrator = new ScanOrchestrator(store, registry);

    await orchestrator.scanRoot(rootDir);
    const root = store.getRootByPath(fs.realpathSync(rootDir))!;
    expect(
      store.listFilePathsForRoot(root.id).filter((p) => p.startsWith('sessions/')).length,
    ).toBeGreaterThan(0);

    const events: WatchUpdateEvent[] = [];
    const watcher = new RootWatcher(store, orchestrator, { maxConcurrency: 2 });
    watchers.push(watcher);
    // Calling start() twice must safely close the previous watcher without unhandled rejection
    watcher.start(store.listRoots(), () => {});
    watcher.start(store.listRoots(), (ev) => events.push(ev));

    await new Promise((resolve) => setTimeout(resolve, 250));
    fs.rmSync(path.join(rootDir, 'sessions'), { recursive: true, force: true });

    await waitFor(
      () =>
        store.listFilePathsForRoot(root.id).filter((p) => p.startsWith('sessions/')).length === 0,
    );
    expect(events.some((ev) => ev.type === 'file_deleted' && ev.relPath.startsWith('sessions'))).toBe(
      true,
    );

    // Redaction check for watcher error events
    const failingOrch = {
      scanSingleFile: async () => {
        throw new Error('leak sk-proj-1234567890abcdefghijklmnop');
      },
    } as unknown as ScanOrchestrator;
    const errEvents: WatchUpdateEvent[] = [];
    const errWatcher = new RootWatcher(store, failingOrch, { maxConcurrency: 1 });
    watchers.push(errWatcher);
    errWatcher.start(store.listRoots(), (ev) => errEvents.push(ev));
    await new Promise((resolve) => setTimeout(resolve, 250));
    fs.writeFileSync(path.join(rootDir, 'trigger.log'), 'boom\n');
    await waitFor(() => errEvents.some((ev) => ev.type === 'error'));
    const errMsg = errEvents.find((ev) => ev.type === 'error')?.message ?? '';
    expect(errMsg).toContain('[REDACTED:OPENAI_KEY]');
    expect(errMsg).not.toContain('sk-proj-1234567890abcdefghijklmnop');
    await errWatcher.stop();
  });

  it('caps concurrent scanSingleFile calls with maxConcurrency', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnstile-watch-cap-'));
    tempDirs.push(rootDir);
    const store = new IndexStore(':memory:');
    stores.push(store);
    store.upsertProvider({
      id: 'generic',
      name: 'Generic',
      folderSignature: '',
      adapterVersion: '1.0.0',
    });
    store.addRoot(fs.realpathSync(rootDir), 'generic');

    let inFlight = 0;
    let maxSeen = 0;
    let calls = 0;
    const slowOrch = {
      scanSingleFile: async () => {
        calls += 1;
        inFlight += 1;
        maxSeen = Math.max(maxSeen, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 120));
        inFlight -= 1;
        return 'parsed' as const;
      },
    } as unknown as ScanOrchestrator;

    const watcher = new RootWatcher(store, slowOrch, { maxConcurrency: 2 });
    watchers.push(watcher);
    watcher.start(store.listRoots(), () => {});
    await new Promise((resolve) => setTimeout(resolve, 250));

    for (let i = 0; i < 6; i += 1) {
      fs.writeFileSync(path.join(rootDir, `f-${i}.log`), `data ${i}\n`);
    }
    await waitFor(() => calls >= 6, 6000);
    expect(maxSeen).toBeLessThanOrEqual(2);
    await watcher.stop();
  });
});
