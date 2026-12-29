import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AdapterRegistry,
  CodexAdapter,
  IndexStore,
  ScanOrchestrator,
  type AdapterFileInput,
  type ProviderAdapter,
} from '../src/index.js';
import type { ExtractedFileBundle, FileCategory, ScanProgress } from '../src/types.js';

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

function snapshotTree(rootDir: string): Map<string, string> {
  const result = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      const rel = path.relative(rootDir, fullPath).split(path.sep).join('/');
      if (entry.isDirectory()) {
        walk(fullPath);
      } else {
        result.set(rel, fs.readFileSync(fullPath).toString('base64'));
      }
    }
  };
  walk(rootDir);
  return result;
}

describe('scanner/ScanOrchestrator', () => {
  const tempDirs: string[] = [];
  const readOnlyDirs: string[] = [];
  const stores: IndexStore[] = [];

  function makeTempRoot(copyFixture = true): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnstile-scan-'));
    tempDirs.push(dir);
    if (copyFixture) {
      copyDirRecursive(FIXTURE_ROOT, dir);
    }
    return dir;
  }

  function makeRegistry(): AdapterRegistry {
    const registry = new AdapterRegistry();
    registry.register(new CodexAdapter());
    return registry;
  }

  function openStore(): IndexStore {
    const store = new IndexStore(':memory:');
    stores.push(store);
    return store;
  }

  afterEach(() => {
    for (const roDir of readOnlyDirs.splice(0)) {
      try {
        fs.chmodSync(roDir, 0o755);
      } catch {
        // ignore if already removed
      }
    }
    for (const store of stores.splice(0)) {
      store.close();
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('performs a full scan of codex-sample fixture and emits progress', async () => {
    const rootDir = makeTempRoot();
    const store = openStore();
    const orchestrator = new ScanOrchestrator(store, makeRegistry());
    const progressEvents: ScanProgress[] = [];

    const report = await orchestrator.scanRoot(rootDir, {
      onProgress: (p) => progressEvents.push({ ...p }),
    });

    expect(report.status).toBe('completed');
    expect(report.providerId).toBe('codex');
    expect(report.filesSeen).toBe(8);
    expect(report.filesParsed).toBe(7);
    expect(report.filesFallback).toBe(1);
    expect(report.filesFailed).toBe(0);
    expect(report.filesSkipped).toBe(0);
    expect(report.filesDeleted).toBe(0);
    expect(report.bytesScanned).toBeGreaterThan(0);
    expect(report.finishedAt).not.toBeNull();
    expect(progressEvents.length).toBeGreaterThan(0);

    const db = store.getRawDb();
    const unknownRow = db
      .prepare('SELECT parse_status AS parseStatus, adapter_id AS adapterId FROM files WHERE rel_path = ?')
      .get('unknown.bin') as { parseStatus: string; adapterId: string };
    expect(unknownRow).toEqual({ parseStatus: 'fallback', adapterId: 'generic' });

    const logRow = db
      .prepare('SELECT parse_status AS parseStatus, excerpt FROM files WHERE rel_path = ?')
      .get('log/codex.log') as { parseStatus: string; excerpt: string | null };
    expect(logRow.parseStatus).toBe('parsed');
    expect(logRow.excerpt).toContain('starting session sess1');

    const authRow = db
      .prepare('SELECT parse_status AS parseStatus, excerpt FROM files WHERE rel_path = ?')
      .get('auth.json') as { parseStatus: string; excerpt: string | null };
    expect(authRow).toEqual({ parseStatus: 'parsed', excerpt: '[REDACTED:AUTH_FILE]' });

    expect(store.getRootByPath(fs.realpathSync(rootDir))?.lastScanAt).toBe(report.finishedAt);
    expect(store.getLatestScanReports(1)[0]?.status).toBe('completed');
    expect(db.prepare('SELECT COUNT(*) FROM sessions').pluck().get()).toBeGreaterThan(0);

    const historySessions = db
      .prepare("SELECT session_id FROM events WHERE type = 'prompt_history' ORDER BY ordinal ASC")
      .pluck()
      .all() as Array<string | null>;
    expect(historySessions).toEqual(['sess1', 'sess2']);
  });

  it('skips unchanged files on incremental re-scan without re-parsing', async () => {
    const rootDir = makeTempRoot();
    const store = openStore();
    const codex = new CodexAdapter();
    const parseSpy = vi.spyOn(codex, 'parse');
    const registry = new AdapterRegistry();
    registry.register(codex);

    const orchestrator = new ScanOrchestrator(store, registry);
    const first = await orchestrator.scanRoot(rootDir);
    expect(first.filesParsed).toBe(7);
    expect(first.filesFallback).toBe(1);
    // history.jsonl may be deferred once until rollout sessions exist
    expect(parseSpy.mock.calls.length).toBeGreaterThanOrEqual(7);
    expect(parseSpy.mock.calls.length).toBeLessThanOrEqual(8);

    parseSpy.mockClear();
    const second = await orchestrator.scanRoot(rootDir);
    expect(second.status).toBe('completed');
    expect(second.filesSeen).toBe(8);
    expect(second.filesSkipped).toBe(8);
    expect(second.filesParsed).toBe(0);
    expect(second.filesFallback).toBe(0);
    expect(second.filesFailed).toBe(0);
    expect(second.filesDeleted).toBe(0);
    expect(second.bytesScanned).toBe(0);
    expect(parseSpy).not.toHaveBeenCalled();

    // full: true forces re-parse even when unchanged
    const forced = await orchestrator.scanRoot(rootDir, { full: true });
    expect(forced.filesParsed).toBe(7);
    expect(forced.filesFallback).toBe(1);
    expect(forced.filesSkipped).toBe(0);
    expect(parseSpy).toHaveBeenCalledTimes(7);
  });

  it('re-parses only the single edited file and updates mtime only when content hash is unchanged', async () => {
    const rootDir = makeTempRoot();
    const store = openStore();
    const orchestrator = new ScanOrchestrator(store, makeRegistry());

    await orchestrator.scanRoot(rootDir);
    store.putSnapshot('snap-key', 'overview', '{}', '{"ok":true}');

    // Touch mtime without changing content on config.toml
    const configPath = path.join(rootDir, 'config.toml');
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(configPath, future, future);

    const touchReport = await orchestrator.scanRoot(rootDir);
    expect(touchReport.filesSkipped).toBe(8);
    expect(touchReport.filesParsed).toBe(0);
    expect(touchReport.bytesScanned).toBeGreaterThan(0);

    // Edit history.jsonl content
    const historyPath = path.join(rootDir, 'history.jsonl');
    const extraLine =
      JSON.stringify({ session_id: 's-new', ts: 1735469000, text: 'hello incremental' }) + '\n';
    fs.appendFileSync(historyPath, extraLine);

    const editReport = await orchestrator.scanRoot(rootDir);
    expect(editReport.filesSeen).toBe(8);
    expect(editReport.filesParsed).toBe(1);
    expect(editReport.filesSkipped).toBe(7);
    expect(editReport.filesFallback).toBe(0);
    expect(editReport.filesFailed).toBe(0);
    expect(store.getSnapshot('snap-key')).toBeNull();
  });

  it('cascade-prunes deleted files and invalidates snapshots', async () => {
    const rootDir = makeTempRoot();
    const store = openStore();
    const orchestrator = new ScanOrchestrator(store, makeRegistry());

    await orchestrator.scanRoot(rootDir);
    const db = store.getRawDb();
    const sessionsBefore = db.prepare('SELECT COUNT(*) FROM sessions').pluck().get() as number;
    expect(sessionsBefore).toBeGreaterThan(0);

    const rolloutRel = store
      .listFilePathsForRoot(store.getRootByPath(fs.realpathSync(rootDir))!.id)
      .find((p) => p.includes('rollout-'));
    expect(rolloutRel).toBeDefined();

    fs.rmSync(path.join(rootDir, rolloutRel!));
    store.putSnapshot('snap-del', 'sessions', '{}', '{"count":1}');

    const report = await orchestrator.scanRoot(rootDir);
    expect(report.status).toBe('completed');
    expect(report.filesSeen).toBe(7);
    expect(report.filesDeleted).toBe(1);
    expect(report.filesSkipped).toBe(7);
    expect(store.getSnapshot('snap-del')).toBeNull();

    const remaining = db
      .prepare('SELECT COUNT(*) FROM files WHERE rel_path = ?')
      .pluck()
      .get(rolloutRel) as number;
    expect(remaining).toBe(0);

    const sessionsAfter = db.prepare('SELECT COUNT(*) FROM sessions').pluck().get() as number;
    expect(sessionsAfter).toBeLessThan(sessionsBefore);
  });

  it('isolates a throwing adapter on one file while continuing the rest of the scan', async () => {
    const rootDir = makeTempRoot();
    const store = openStore();

    const realCodex = new CodexAdapter();
    const flakyAdapter: ProviderAdapter = {
      id: realCodex.id,
      name: realCodex.name,
      folderSignature: realCodex.folderSignature,
      schemaVersion: realCodex.schemaVersion,
      detect: (p) => realCodex.detect(p),
      classify: (rel) => realCodex.classify(rel),
      canParse: (rel) => realCodex.canParse(rel),
      async *parse(file: AdapterFileInput): AsyncGenerator<ExtractedFileBundle> {
        if (file.relPath === 'history.jsonl') {
          throw new Error('simulated parser boom');
        }
        yield* realCodex.parse(file);
      },
    };

    const registry = new AdapterRegistry();
    registry.register(flakyAdapter);

    const orchestrator = new ScanOrchestrator(store, registry);
    const report = await orchestrator.scanRoot(rootDir);

    expect(report.status).toBe('completed');
    expect(report.filesSeen).toBe(8);
    expect(report.filesParsed).toBe(6);
    expect(report.filesFallback).toBe(1);
    expect(report.filesFailed).toBe(1);

    const db = store.getRawDb();
    const failedRow = db
      .prepare('SELECT parse_status AS parseStatus, parse_error AS parseError FROM files WHERE rel_path = ?')
      .get('history.jsonl') as { parseStatus: string; parseError: string };
    expect(failedRow.parseStatus).toBe('failed');
    expect(failedRow.parseError).toContain('simulated parser boom');

    // Failed files are retried on the next incremental scan (not skipped)
    const retryOrchestrator = new ScanOrchestrator(store, makeRegistry());
    const retryReport = await retryOrchestrator.scanRoot(rootDir);
    expect(retryReport.filesParsed).toBe(1);
    expect(retryReport.filesSkipped).toBe(7);
    expect(retryReport.filesFailed).toBe(0);
  });

  it('aborts cleanly on AbortSignal, preserves committed files, skips pruning, and resumes', async () => {
    const rootDir = makeTempRoot();
    const store = openStore();
    const controller = new AbortController();

    const realCodex = new CodexAdapter();
    let parsedCount = 0;
    const abortingAdapter: ProviderAdapter = {
      id: realCodex.id,
      name: realCodex.name,
      folderSignature: realCodex.folderSignature,
      schemaVersion: realCodex.schemaVersion,
      detect: (p) => realCodex.detect(p),
      classify: (rel) => realCodex.classify(rel),
      canParse: (rel) => realCodex.canParse(rel),
      async *parse(file: AdapterFileInput): AsyncGenerator<ExtractedFileBundle> {
        yield* realCodex.parse(file);
        parsedCount += 1;
        if (parsedCount === 2) {
          controller.abort();
        }
      },
    };

    const registry = new AdapterRegistry();
    registry.register(abortingAdapter);

    // Pre-seed a previously committed file row that does NOT exist on disk to prove pruning is skipped
    const seedOrchestrator = new ScanOrchestrator(store, makeRegistry());
    store.upsertProvider({
      id: 'codex',
      name: 'Codex CLI',
      folderSignature: '.codex',
      adapterVersion: realCodex.schemaVersion,
    });
    const rootRecord = store.addRoot(fs.realpathSync(rootDir), 'codex');
    store.upsertFileMeta({
      rootId: rootRecord.id,
      relPath: 'should-not-prune.log',
      absPath: path.join(rootDir, 'should-not-prune.log'),
      category: 'logs',
      size: 1,
      mtimeMs: 1,
      hash: 'seed',
      parseStatus: 'parsed',
      parseError: null,
      adapterId: 'codex',
      adapterVersion: realCodex.schemaVersion,
      excerpt: null,
      updatedAt: new Date().toISOString(),
    });

    const orchestrator = new ScanOrchestrator(store, registry);
    const cancelled = await orchestrator.scanRoot(rootDir, { signal: controller.signal });

    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.filesDeleted).toBe(0);
    expect(store.getFileFingerprint(rootRecord.id, 'should-not-prune.log')).toBeDefined();
    expect(store.getLatestScanReports(1)[0]?.status).toBe('cancelled');

    const committedBeforeResume = cancelled.filesParsed + cancelled.filesFallback;
    expect(committedBeforeResume).toBeGreaterThanOrEqual(2);

    // Resume with a normal scan: skips already-committed files, parses remaining, and prunes stale seed
    const resumed = await seedOrchestrator.scanRoot(rootDir);
    expect(resumed.status).toBe('completed');
    expect(resumed.filesSeen).toBe(8);
    expect(resumed.filesSkipped).toBe(committedBeforeResume);
    expect(resumed.filesParsed + resumed.filesFallback + resumed.filesSkipped).toBe(8);
    expect(resumed.filesDeleted).toBe(1);
    expect(store.getFileFingerprint(rootRecord.id, 'should-not-prune.log')).toBeUndefined();
  });

  it('never modifies a 0o555 read-only root directory', async () => {
    const rootDir = makeTempRoot();
    const beforeSnapshot = snapshotTree(rootDir);

    if (process.platform !== 'win32') {
      fs.chmodSync(rootDir, 0o555);
      readOnlyDirs.push(rootDir);
    }

    const store = openStore();
    const orchestrator = new ScanOrchestrator(store, makeRegistry());
    const report = await orchestrator.scanRoot(rootDir);

    expect(report.status).toBe('completed');
    expect(report.filesSeen).toBe(8);
    expect(report.filesParsed).toBe(7);
    expect(report.filesFallback).toBe(1);

    const afterSnapshot = snapshotTree(rootDir);
    expect(afterSnapshot).toEqual(beforeSnapshot);
  });

  it('scans a single file incrementally and handles missing files via scanSingleFile', async () => {
    const rootDir = makeTempRoot();
    const store = openStore();
    const orchestrator = new ScanOrchestrator(store, makeRegistry());

    await orchestrator.scanRoot(rootDir);
    const root = store.getRootByPath(fs.realpathSync(rootDir))!;
    const historyPath = path.join(rootDir, 'history.jsonl');

    // Unchanged -> skipped
    expect(await orchestrator.scanSingleFile(root.id, rootDir, historyPath)).toBe('skipped');

    // Modified -> parsed and snapshots invalidated
    store.putSnapshot('snap-single', 'overview', '{}', '{}');
    fs.appendFileSync(
      historyPath,
      JSON.stringify({ session_id: 's-single', ts: 1735469010, text: 'single update' }) + '\n',
    );
    expect(await orchestrator.scanSingleFile(root.id, rootDir, historyPath)).toBe('parsed');
    expect(store.getSnapshot('snap-single')).toBeNull();

    // Unknown file -> fallback
    const unknownPath = path.join(rootDir, 'new-file.bin');
    fs.writeFileSync(unknownPath, Buffer.from([1, 2, 3, 4]));
    expect(await orchestrator.scanSingleFile(root.id, rootDir, unknownPath)).toBe('fallback');

    // Missing file -> skipped
    expect(await orchestrator.scanSingleFile(root.id, rootDir, path.join(rootDir, 'nope.txt'))).toBe(
      'skipped',
    );

    // scanAllRoots iterates registered roots
    const reports = await orchestrator.scanAllRoots();
    expect(reports).toHaveLength(1);
    expect(reports[0]?.rootId).toBe(root.id);
    expect(reports[0]?.status).toBe('completed');
  });

  it('assigns fallback status when a root falls back to GenericAdapter', async () => {
    const rootDir = makeTempRoot(false);
    fs.writeFileSync(path.join(rootDir, 'notes.md'), '# Notes\n');

    const store = openStore();
    const orchestrator = new ScanOrchestrator(store, makeRegistry());
    const report = await orchestrator.scanRoot(rootDir);

    expect(report.providerId).toBe('generic');
    expect(report.filesSeen).toBe(1);
    expect(report.filesParsed).toBe(0);
    expect(report.filesFallback).toBe(1);
    expect(report.filesFailed).toBe(0);
  });

  it('supports classifying via custom adapters in scanRoot', async () => {
    const rootDir = makeTempRoot(false);
    fs.writeFileSync(path.join(rootDir, 'custom.log'), 'line 1\n');

    const customAdapter: ProviderAdapter = {
      id: 'custom',
      name: 'Custom',
      folderSignature: 'custom.log',
      schemaVersion: '1.0.0',
      async detect(p: string) {
        return fs.existsSync(path.join(p, 'custom.log'));
      },
      classify(_rel: string): FileCategory {
        return 'logs';
      },
      canParse(rel: string) {
        return rel.endsWith('.log');
      },
      async *parse(): AsyncGenerator<ExtractedFileBundle> {
        yield {
          workspaces: [],
          sessions: [],
          events: [],
          toolCalls: [],
          artifacts: [],
          usage: [],
          fileExcerpt: 'custom excerpt',
        };
      },
    };

    const registry = new AdapterRegistry();
    registry.register(customAdapter);
    const store = openStore();
    const orchestrator = new ScanOrchestrator(store, registry);

    const report = await orchestrator.scanRoot(rootDir);
    expect(report.providerId).toBe('custom');
    expect(report.filesParsed).toBe(1);
  });

  it('streams >500-event rollouts across chunks without FK errors and links final session metadata', async () => {
    const rootDir = makeTempRoot(false);
    const rolloutDir = path.join(rootDir, 'sessions/2026/12/28');
    fs.mkdirSync(rolloutDir, { recursive: true });
    const rolloutPath = path.join(rolloutDir, 'rollout-2026-12-28T15-00-00-large1.jsonl');

    const lines: string[] = [
      JSON.stringify({
        timestamp: '2026-12-28T15:00:00.000Z',
        type: 'session_meta',
        payload: { id: 'large1', cwd: '/repos/large', model: 'gpt-5.4' },
      }),
    ];
    for (let i = 0; i < 600; i += 1) {
      lines.push(
        JSON.stringify({
          timestamp: new Date(Date.parse('2026-12-28T15:00:01.000Z') + i * 1000).toISOString(),
          type: 'response_item',
          payload: { type: 'message', role: i === 599 ? 'assistant' : 'user', content: `m${i}` },
        }),
      );
    }
    fs.writeFileSync(rolloutPath, lines.join('\n') + '\n');
    fs.writeFileSync(
      path.join(rootDir, 'history.jsonl'),
      [
        JSON.stringify({ session_id: 'large1', ts: 1798470000, text: 'linked prompt' }),
        JSON.stringify({ session_id: 'missing-session', ts: 1798470001, text: 'orphan prompt' }),
      ].join('\n') + '\n',
    );

    const store = openStore();
    const orchestrator = new ScanOrchestrator(store, makeRegistry());
    const report = await orchestrator.scanRoot(rootDir);

    expect(report.status).toBe('completed');
    expect(report.filesSeen).toBe(2);
    expect(report.filesParsed).toBe(2);
    expect(report.filesFailed).toBe(0);

    const db = store.getRawDb();
    const sessionRow = db
      .prepare('SELECT id, outcome, model FROM sessions WHERE id = ?')
      .get('large1') as { id: string; outcome: string; model: string };
    expect(sessionRow).toEqual({ id: 'large1', outcome: 'completed', model: 'gpt-5.4' });
    expect(db.prepare('SELECT COUNT(*) FROM events WHERE session_id = ?').pluck().get('large1')).toBe(
      602,
    );
    expect(
      db
        .prepare("SELECT session_id FROM events WHERE type = 'prompt_history' ORDER BY ordinal ASC")
        .pluck()
        .all(),
    ).toEqual(['large1', null]);
  });

  it('fails cleanly without leaving phantom sessions when an adapter never emits a real SessionRecord', async () => {
    const rootDir = makeTempRoot(false);
    fs.writeFileSync(path.join(rootDir, 'bad.jsonl'), '{"ok":true}\n');

    const badAdapter: ProviderAdapter = {
      id: 'bad-sess',
      name: 'Bad Session Adapter',
      folderSignature: 'bad.jsonl',
      schemaVersion: '1.0.0',
      async detect(p: string) {
        return fs.existsSync(path.join(p, 'bad.jsonl'));
      },
      classify(): FileCategory {
        return 'sessions';
      },
      canParse(rel: string) {
        return rel === 'bad.jsonl';
      },
      async *parse(file: AdapterFileInput): AsyncGenerator<ExtractedFileBundle> {
        yield {
          workspaces: [],
          sessions: [],
          events: [
            {
              fileId: file.fileId,
              sessionId: 'phantom-sess',
              ordinal: 0,
              timestamp: '2026-12-29T10:00:00.000Z',
              type: 'message',
              payloadExcerpt: 'orphan event',
            },
          ],
          toolCalls: [
            {
              fileId: file.fileId,
              eventId: null,
              sessionId: 'phantom-sess',
              callId: 'c1',
              toolName: 'bash',
              startedAt: '2026-12-29T10:00:00.000Z',
              endedAt: '2026-12-29T10:00:01.000Z',
              durationMs: 1000,
              exitStatus: 0,
              isError: false,
              isRetry: false,
            },
          ],
          artifacts: [],
          usage: [],
        };
      },
    };

    const registry = new AdapterRegistry();
    registry.register(badAdapter);
    const store = openStore();
    const orchestrator = new ScanOrchestrator(store, registry);
    const report = await orchestrator.scanRoot(rootDir);

    expect(report.status).toBe('completed');
    expect(report.filesSeen).toBe(1);
    expect(report.filesParsed).toBe(0);
    expect(report.filesFailed).toBe(1);

    const db = store.getRawDb();
    const fileRow = db
      .prepare('SELECT parse_status AS parseStatus, parse_error AS parseError FROM files WHERE rel_path = ?')
      .get('bad.jsonl') as { parseStatus: string; parseError: string };
    expect(fileRow.parseStatus).toBe('failed');
    expect(fileRow.parseError).toContain('phantom-sess');
    expect(db.prepare('SELECT COUNT(*) FROM sessions WHERE id = ?').pluck().get('phantom-sess')).toBe(
      0,
    );
    expect(db.prepare('SELECT COUNT(*) FROM events').pluck().get()).toBe(0);
    expect(db.prepare('SELECT COUNT(*) FROM tool_calls').pluck().get()).toBe(0);
  });

  it('preserves indexed descendants beneath an unreadable subdirectory without inserting a root error row', async () => {
    if (process.platform === 'win32') {
      return;
    }

    const rootDir = makeTempRoot();
    const store = openStore();
    const orchestrator = new ScanOrchestrator(store, makeRegistry());

    await orchestrator.scanRoot(rootDir);
    const root = store.getRootByPath(fs.realpathSync(rootDir))!;
    const beforeRollouts = store
      .listFilePathsForRoot(root.id)
      .filter((p) => p.startsWith('sessions/2026/12/28/'));
    expect(beforeRollouts.length).toBe(2);

    // Lock the nested sessions subdirectory AND delete an unrelated file outside it
    const lockedSubdir = path.join(rootDir, 'sessions/2026/12/28');
    fs.chmodSync(lockedSubdir, 0o000);
    readOnlyDirs.push(lockedSubdir);
    fs.rmSync(path.join(rootDir, 'unknown.bin'));

    const rescan = await orchestrator.scanRoot(rootDir);
    expect(rescan.status).toBe('completed');
    expect(rescan.filesFailed).toBeGreaterThanOrEqual(1);
    expect(rescan.filesDeleted).toBe(1);

    const afterPaths = store.listFilePathsForRoot(root.id);
    for (const rollout of beforeRollouts) {
      expect(afterPaths).toContain(rollout);
    }
    expect(afterPaths).not.toContain('unknown.bin');

    // Locking the root itself must not create a bogus rel_path = '' row
    const emptyRoot = makeTempRoot(false);
    fs.writeFileSync(path.join(emptyRoot, 'config.toml'), 'model = "gpt-5"\n');
    const emptyStore = openStore();
    const emptyOrchestrator = new ScanOrchestrator(emptyStore, makeRegistry());
    await emptyOrchestrator.scanRoot(emptyRoot);

    fs.chmodSync(emptyRoot, 0o000);
    readOnlyDirs.push(emptyRoot);

    const lockedRootReport = await emptyOrchestrator.scanRoot(emptyRoot);
    expect(lockedRootReport.status).toBe('completed');
    expect(lockedRootReport.filesFailed).toBe(1);
    expect(lockedRootReport.filesDeleted).toBe(0);
    const db = emptyStore.getRawDb();
    expect(db.prepare("SELECT COUNT(*) FROM files WHERE rel_path = ''").pluck().get()).toBe(0);
  });

  it('persists bounded deduplicated chunk warnings into files.parse_error while keeping parse_status parsed', async () => {
    const rootDir = makeTempRoot(false);
    fs.writeFileSync(path.join(rootDir, 'warn.log'), 'line 1\n');

    const longWarning = `line 99: ${'x'.repeat(600)}`;
    const warningAdapter: ProviderAdapter = {
      id: 'warn-adapter',
      name: 'Warning Adapter',
      folderSignature: 'warn.log',
      schemaVersion: '1.0.0',
      async detect(p: string) {
        return fs.existsSync(path.join(p, 'warn.log'));
      },
      classify(): FileCategory {
        return 'logs';
      },
      canParse(rel: string) {
        return rel === 'warn.log';
      },
      async *parse(): AsyncGenerator<ExtractedFileBundle> {
        yield {
          workspaces: [],
          sessions: [],
          events: [],
          toolCalls: [],
          artifacts: [],
          usage: [],
          fileExcerpt: 'kept excerpt',
          warnings: ['line 1: minor warning', 'line 1: minor warning'],
        };
        yield {
          workspaces: [],
          sessions: [],
          events: [],
          toolCalls: [],
          artifacts: [],
          usage: [],
          warnings: [longWarning],
        };
      },
    };

    const registry = new AdapterRegistry();
    registry.register(warningAdapter);
    const store = openStore();
    const orchestrator = new ScanOrchestrator(store, registry);
    const report = await orchestrator.scanRoot(rootDir);

    expect(report.status).toBe('completed');
    expect(report.filesParsed).toBe(1);
    expect(report.filesFailed).toBe(0);

    const db = store.getRawDb();
    const row = db
      .prepare(
        'SELECT parse_status AS parseStatus, parse_error AS parseError, excerpt FROM files WHERE rel_path = ?',
      )
      .get('warn.log') as { parseStatus: string; parseError: string | null; excerpt: string | null };
    expect(row.parseStatus).toBe('parsed');
    expect(row.excerpt).toBe('kept excerpt');
    expect(row.parseError).not.toBeNull();
    expect(row.parseError!.length).toBeLessThanOrEqual(512);
    expect(row.parseError).toContain('line 1: minor warning');
    // Deduplicated: should appear only once
    expect(row.parseError!.split('line 1: minor warning').length - 1).toBe(1);
    expect(row.parseError!.endsWith('…')).toBe(true);
  });

  it('scopes duplicate session_id across files without hijacking or cascading deletes', async () => {
    const rootA = makeTempRoot(false);
    const rootB = makeTempRoot(false);
    fs.writeFileSync(path.join(rootA, 'a.jsonl'), 'a\n', 'utf8');
    fs.writeFileSync(path.join(rootB, 'b.jsonl'), 'b\n', 'utf8');

    const dupAdapter: ProviderAdapter = {
      id: 'dup-provider',
      name: 'Dup Provider',
      folderSignature: '.dup',
      schemaVersion: '1.0.0',
      async detect() {
        return true;
      },
      classify() {
        return 'sessions';
      },
      canParse() {
        return true;
      },
      async *parse(file: AdapterFileInput): AsyncGenerator<ExtractedFileBundle> {
        yield {
          workspaces: [],
          sessions: [
            {
              id: 'shared-sess-id',
              fileId: file.fileId,
              rootId: file.rootId,
              providerId: 'dup-provider',
              workspaceId: null,
              startedAt: '2026-12-28T10:00:00.000Z',
              endedAt: '2026-12-28T10:01:00.000Z',
              durationMs: 60000,
              outcome: 'completed',
              model: 'gpt-5.4',
              cliVersion: '1.0',
              originator: 'test',
            },
          ],
          events: [
            {
              fileId: file.fileId,
              sessionId: 'shared-sess-id',
              ordinal: 0,
              timestamp: '2026-12-28T10:00:00.000Z',
              type: 'message',
              payloadExcerpt: file.relPath,
            },
          ],
          toolCalls: [],
          artifacts: [],
          usage: [],
        };
      },
    };

    const registry = new AdapterRegistry();
    registry.register(dupAdapter);
    const store = openStore();
    const orchestrator = new ScanOrchestrator(store, registry);

    const repA = await orchestrator.scanRoot(rootA);
    const repB = await orchestrator.scanRoot(rootB);

    const db = store.getRawDb();
    const sessions = db
      .prepare('SELECT id, file_id AS fileId, root_id AS rootId FROM sessions ORDER BY file_id ASC')
      .all() as Array<{ id: string; fileId: number; rootId: number }>;
    expect(sessions).toHaveLength(2);
    expect(sessions[0]!.id).toBe('shared-sess-id');
    expect(sessions[0]!.rootId).toBe(repA.rootId);
    expect(sessions[1]!.id).toMatch(/^shared-sess-id#f\d+$/);
    expect(sessions[1]!.rootId).toBe(repB.rootId);

    // Deleting rootB must NOT remove rootA's session or events.
    store.removeRoot(repB.rootId);
    const remainingSessions = db
      .prepare('SELECT id FROM sessions')
      .pluck()
      .all() as string[];
    const remainingEvents = db
      .prepare('SELECT payload_excerpt FROM events')
      .pluck()
      .all() as string[];
    expect(remainingSessions).toEqual(['shared-sess-id']);
    expect(remainingEvents).toEqual(['a.jsonl']);
  });

  it('re-parses unchanged files when adapter schemaVersion changes', async () => {
    const rootDir = makeTempRoot(false);
    fs.writeFileSync(path.join(rootDir, 'one.log'), 'hello', 'utf8');

    let version = '1.0.0';
    let parseCount = 0;
    const versionedAdapter: ProviderAdapter = {
      id: 'ver-provider',
      name: 'Ver Provider',
      folderSignature: '.ver',
      get schemaVersion() {
        return version;
      },
      async detect() {
        return true;
      },
      classify() {
        return 'logs';
      },
      canParse() {
        return true;
      },
      async *parse(): AsyncGenerator<ExtractedFileBundle> {
        parseCount += 1;
        yield {
          workspaces: [],
          sessions: [],
          events: [],
          toolCalls: [],
          artifacts: [],
          usage: [],
          fileExcerpt: `v=${version}`,
        };
      },
    };

    const registry = new AdapterRegistry();
    registry.register(versionedAdapter);
    const store = openStore();
    const orchestrator = new ScanOrchestrator(store, registry);

    const first = await orchestrator.scanRoot(rootDir);
    expect(first.filesParsed).toBe(1);
    expect(parseCount).toBe(1);

    const sameVersion = await orchestrator.scanRoot(rootDir);
    expect(sameVersion.filesSkipped).toBe(1);
    expect(parseCount).toBe(1);

    version = '1.1.0';
    const bumped = await orchestrator.scanRoot(rootDir);
    expect(bumped.filesParsed).toBe(1);
    expect(bumped.filesSkipped).toBe(0);
    expect(parseCount).toBe(2);
  });

  it('remaps multi-chunk (>500-event) duplicate session_id immediately in chunk 1', async () => {
    const rootA = makeTempRoot(false);
    const rootB = makeTempRoot(false);
    fs.writeFileSync(path.join(rootA, 'a.jsonl'), 'a\n', 'utf8');
    fs.writeFileSync(path.join(rootB, 'b.jsonl'), 'b\n', 'utf8');

    const dupMultiAdapter: ProviderAdapter = {
      id: 'dup-multi',
      name: 'Dup Multi',
      folderSignature: '.dupmulti',
      schemaVersion: '1.0.0',
      async detect() {
        return true;
      },
      classify() {
        return 'sessions';
      },
      canParse() {
        return true;
      },
      async *parse(file: AdapterFileInput): AsyncGenerator<ExtractedFileBundle> {
        yield {
          workspaces: [],
          sessions: [],
          events: Array.from({ length: 500 }, (_, i) => ({
            fileId: file.fileId,
            sessionId: 'dup-big',
            ordinal: i,
            timestamp: '2026-12-28T10:00:00.000Z',
            type: 'message',
            payloadExcerpt: `${file.relPath}:${i}`,
          })),
          toolCalls: [],
          artifacts: [],
          usage: [],
        };
        yield {
          workspaces: [],
          sessions: [
            {
              id: 'dup-big',
              fileId: file.fileId,
              rootId: file.rootId,
              providerId: 'dup-multi',
              workspaceId: null,
              startedAt: '2026-12-28T10:00:00.000Z',
              endedAt: '2026-12-28T10:01:00.000Z',
              durationMs: 60000,
              outcome: 'completed',
              model: 'gpt-5.4',
              cliVersion: '1.0',
              originator: 'test',
            },
          ],
          events: [
            {
              fileId: file.fileId,
              sessionId: 'dup-big',
              ordinal: 500,
              timestamp: '2026-12-28T10:01:00.000Z',
              type: 'message',
              payloadExcerpt: `${file.relPath}:500`,
            },
          ],
          toolCalls: [],
          artifacts: [],
          usage: [],
        };
      },
    };

    const registry = new AdapterRegistry();
    registry.register(dupMultiAdapter);
    const store = openStore();
    const orchestrator = new ScanOrchestrator(store, registry);

    await orchestrator.scanRoot(rootA);
    await orchestrator.scanRoot(rootB);

    const db = store.getRawDb();
    const sessions = db.prepare('SELECT id FROM sessions ORDER BY file_id ASC').pluck().all() as string[];
    expect(sessions).toHaveLength(2);
    expect(sessions[0]).toBe('dup-big');
    expect(sessions[1]).toMatch(/^dup-big#f\d+$/);
    expect(db.prepare('SELECT COUNT(*) FROM events WHERE session_id = ?').pluck().get('dup-big')).toBe(501);
    expect(db.prepare('SELECT COUNT(*) FROM events WHERE session_id = ?').pluck().get(sessions[1])).toBe(501);
  });

  it('preserves and relinks history.jsonl prompt_history when rollouts are deleted, reparsed, or added after history.jsonl', async () => {
    const rootDir = makeTempRoot(false);
    const store = openStore();
    const orchestrator = new ScanOrchestrator(store, makeRegistry());

    const histPath = path.join(rootDir, 'history.jsonl');
    fs.writeFileSync(
      histPath,
      JSON.stringify({ session_id: 'later-sess', ts: 1735469000, text: 'hello before rollout' }) + '\n',
    );
    const rolloutDir = path.join(rootDir, 'sessions/2026/12/28');
    fs.mkdirSync(rolloutDir, { recursive: true });
    const rolloutPath = path.join(rolloutDir, 'rollout-2026-12-28T10-00-00-later-sess.jsonl');

    // Initial scan creates root and indexes history.jsonl with session_id=NULL, raw_session_id='later-sess'
    await orchestrator.scanRoot(rootDir);
    const root = store.getRootByPath(fs.realpathSync(rootDir))!;
    const db = store.getRawDb();
    expect(
      db.prepare("SELECT session_id, raw_session_id FROM events WHERE type = 'prompt_history'").get(),
    ).toEqual({ session_id: null, raw_session_id: 'later-sess' });

    // Adding rollout via scanSingleFile relinks history.jsonl automatically
    fs.writeFileSync(
      rolloutPath,
      [
        JSON.stringify({ timestamp: '2026-12-28T10:00:00.000Z', type: 'session_meta', payload: { id: 'later-sess', cwd: '/r' } }),
        JSON.stringify({ timestamp: '2026-12-28T10:00:01.000Z', type: 'event_msg', payload: { type: 'task_complete' } }),
      ].join('\n') + '\n',
    );
    expect(await orchestrator.scanSingleFile(root.id, rootDir, rolloutPath)).toBe('parsed');
    expect(
      db.prepare("SELECT session_id, raw_session_id FROM events WHERE type = 'prompt_history'").get(),
    ).toEqual({ session_id: 'later-sess', raw_session_id: 'later-sess' });

    // Deleting rollout preserves prompt_history (SET NULL) instead of cascading deletion
    fs.rmSync(rolloutPath);
    await orchestrator.scanRoot(rootDir);
    expect(
      db.prepare("SELECT session_id, raw_session_id FROM events WHERE type = 'prompt_history'").get(),
    ).toEqual({ session_id: null, raw_session_id: 'later-sess' });
  });

  it('marks file failed/scan_in_progress during parse, rejects relPath .., invalidates snapshots on abort, and tolerates throwing onProgress', async () => {
    const rootDir = makeTempRoot(false);
    const filePath = path.join(rootDir, 'mid.log');
    fs.writeFileSync(filePath, 'hello\n', 'utf8');

    let midStatus: { parseStatus: string; parseError: string | null } | undefined;
    const store = openStore();
    const probeAdapter: ProviderAdapter = {
      id: 'probe',
      name: 'Probe',
      folderSignature: 'mid.log',
      schemaVersion: '1.0.0',
      async detect(p) {
        return fs.existsSync(path.join(p, 'mid.log'));
      },
      classify() {
        return 'logs';
      },
      canParse(rel) {
        return rel === 'mid.log';
      },
      async *parse() {
        midStatus = store
          .getRawDb()
          .prepare('SELECT parse_status AS parseStatus, parse_error AS parseError FROM files WHERE rel_path = ?')
          .get('mid.log') as { parseStatus: string; parseError: string | null };
        yield {
          workspaces: [],
          sessions: [],
          events: [],
          toolCalls: [],
          artifacts: [],
          usage: [],
          fileExcerpt: 'done',
        };
      },
    };
    const registry = new AdapterRegistry();
    registry.register(probeAdapter);
    const orchestrator = new ScanOrchestrator(store, registry);

    const report = await orchestrator.scanRoot(rootDir, {
      onProgress: () => {
        throw new Error('UI callback crash');
      },
    });
    expect(report.status).toBe('completed');
    expect(midStatus).toEqual({ parseStatus: 'failed', parseError: 'scan_in_progress' });

    const root = store.getRootByPath(fs.realpathSync(rootDir))!;
    expect(await orchestrator.scanSingleFile(root.id, rootDir, path.dirname(rootDir))).toBe('skipped');

    // Snapshot invalidated on abort when mutated is true
    store.putSnapshot('snap-abort', 'overview', '{}', '{}');
    const controller = new AbortController();
    const abortingRegistry = new AdapterRegistry();
    abortingRegistry.register({
      ...probeAdapter,
      async *parse() {
        yield {
          workspaces: [],
          sessions: [],
          events: [],
          toolCalls: [],
          artifacts: [],
          usage: [],
          fileExcerpt: 'partial',
        };
        controller.abort();
      },
    });
    const abortOrch = new ScanOrchestrator(store, abortingRegistry);
    const aborted = await abortOrch.scanRoot(rootDir, { full: true, signal: controller.signal });
    expect(aborted.status).toBe('cancelled');
    expect(store.getSnapshot('snap-abort')).toBeNull();
  });

  it('does not insert a fake directory row on unreadable subdirectory and deduplicates sanitized warnings', async () => {
    if (process.platform === 'win32' || (process.getuid && process.getuid() === 0)) {
      return;
    }
    const rootDir = makeTempRoot(false);
    const locked = path.join(rootDir, 'locked');
    fs.mkdirSync(locked);
    fs.writeFileSync(path.join(locked, 'secret.txt'), 'hidden');
    fs.chmodSync(locked, 0o000);
    readOnlyDirs.push(locked);

    const store = openStore();
    const orchestrator = new ScanOrchestrator(store, makeRegistry());
    await orchestrator.scanRoot(rootDir);
    expect(
      store.getRawDb().prepare("SELECT COUNT(*) FROM files WHERE rel_path = 'locked'").pluck().get(),
    ).toBe(0);

    // Warning sanitization happens before deduplication
    const warnRoot = makeTempRoot(false);
    fs.writeFileSync(path.join(warnRoot, 'w.log'), 'x\n');
    const reg = new AdapterRegistry();
    reg.register({
      id: 'warn-dedup',
      name: 'Warn Dedup',
      folderSignature: 'w.log',
      schemaVersion: '1.0.0',
      async detect(p) {
        return fs.existsSync(path.join(p, 'w.log'));
      },
      classify() {
        return 'logs';
      },
      canParse() {
        return true;
      },
      async *parse() {
        yield {
          workspaces: [],
          sessions: [],
          events: [],
          toolCalls: [],
          artifacts: [],
          usage: [],
          warnings: [
            'bad sk-proj-1111111111111111111111',
            'bad sk-proj-2222222222222222222222',
          ],
        };
      },
    });
    const warnOrch = new ScanOrchestrator(store, reg);
    await warnOrch.scanRoot(warnRoot);
    const parseErr = store
      .getRawDb()
      .prepare("SELECT parse_error FROM files WHERE rel_path = 'w.log'")
      .pluck()
      .get() as string;
    expect(parseErr).toBe('bad [REDACTED:OPENAI_KEY]');
  });
});
