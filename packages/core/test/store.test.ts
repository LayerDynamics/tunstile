import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { IndexStore } from '../src/db/store.js';
import type { ExtractedFileBundle, ProviderRecord } from '../src/types.js';

const CODEX_PROVIDER: ProviderRecord = {
  id: 'codex',
  name: 'Codex CLI',
  folderSignature: '.codex',
  adapterVersion: '1.0.0',
};

describe('db/IndexStore', () => {
  const tempDirs: string[] = [];
  const stores: IndexStore[] = [];

  function makeTempDbPath(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnstile-store-'));
    tempDirs.push(dir);
    return path.join(dir, 'nested', 'turnstile.db');
  }

  function openStore(dbPath = ':memory:'): IndexStore {
    const store = new IndexStore(dbPath);
    stores.push(store);
    return store;
  }

  afterEach(() => {
    for (const store of stores.splice(0)) {
      store.close();
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('creates all 12 tables, sets WAL + PRAGMAs, and enforces 0o700/0o600 permissions', () => {
    const dbPath = makeTempDbPath();
    const store = openStore(dbPath);
    const db = store.getRawDb();

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .pluck()
      .all() as string[];

    expect(tables).toEqual([
      'artifacts',
      'events',
      'files',
      'metric_snapshots',
      'providers',
      'scan_runs',
      'schema_meta',
      'sessions',
      'source_roots',
      'tool_calls',
      'usage',
      'workspaces',
    ]);

    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%' ORDER BY name")
      .pluck()
      .all() as string[];

    expect(indexes).toEqual([
      'idx_artifacts_session',
      'idx_events_file',
      'idx_events_session_err',
      'idx_events_session_ord',
      'idx_files_category',
      'idx_files_root_status',
      'idx_sessions_file',
      'idx_sessions_filter',
      'idx_tool_calls_name',
      'idx_tool_calls_session',
      'idx_tool_calls_session_err',
      'idx_usage_session',
    ]);

    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.pragma('busy_timeout', { simple: true })).toBe(5000);

    const schemaVersion = db
      .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
      .pluck()
      .get();
    expect(schemaVersion).toBe('1');

    if (process.platform !== 'win32') {
      expect(fs.statSync(path.dirname(dbPath)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
      for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
        if (fs.existsSync(sidecar)) {
          expect(fs.statSync(sidecar).mode & 0o777).toBe(0o600);
        }
      }
    }
  });

  it('manages providers and source roots, and cascades + invalidates snapshots on removeRoot', () => {
    const store = openStore();
    store.upsertProvider(CODEX_PROVIDER);
    store.upsertProvider({ ...CODEX_PROVIDER, adapterVersion: '1.1.0' });

    const root = store.addRoot('/tmp/codex-root', 'codex');
    expect(root.path).toBe('/tmp/codex-root');
    expect(root.providerId).toBe('codex');
    expect(root.lastScanAt).toBeNull();

    expect(store.getRootByPath('/tmp/codex-root')).toEqual(root);
    expect(store.listRoots()).toHaveLength(1);

    store.updateRootLastScan(root.id, '2026-12-29T10:00:00.000Z');
    expect(store.getRootByPath('/tmp/codex-root')?.lastScanAt).toBe('2026-12-29T10:00:00.000Z');

    const fileId = store.upsertFileMeta({
      rootId: root.id,
      relPath: 'sessions/s1.jsonl',
      absPath: '/tmp/codex-root/sessions/s1.jsonl',
      category: 'sessions',
      size: 120,
      mtimeMs: 1000,
      hash: 'abc',
      parseStatus: 'parsed',
      parseError: null,
      adapterId: 'codex',
      adapterVersion: '1.1.0',
      excerpt: 'hello',
      updatedAt: '2026-12-29T10:00:00.000Z',
    });

    store.replaceFileExtractedData(fileId, {
      workspaces: [{ id: 'ws-1', path: '/proj', providerId: 'codex' }],
      sessions: [
        {
          id: 'sess-1',
          fileId,
          rootId: root.id,
          providerId: 'codex',
          workspaceId: 'ws-1',
          startedAt: '2026-12-29T09:00:00.000Z',
          endedAt: '2026-12-29T09:05:00.000Z',
          durationMs: 300000,
          outcome: 'completed',
          model: 'gpt-5',
          cliVersion: '0.1.0',
          originator: 'codex',
        },
      ],
      events: [
        {
          fileId,
          sessionId: 'sess-1',
          ordinal: 0,
          timestamp: '2026-12-29T09:00:00.000Z',
          type: 'session_meta',
          payloadExcerpt: 'meta',
        },
      ],
      toolCalls: [
        {
          fileId,
          eventId: null,
          sessionId: 'sess-1',
          callId: 'c1',
          toolName: 'bash',
          startedAt: '2026-12-29T09:01:00.000Z',
          endedAt: '2026-12-29T09:01:02.000Z',
          durationMs: 2000,
          exitStatus: 0,
          isError: false,
          isRetry: false,
        },
      ],
      artifacts: [
        {
          fileId,
          sessionId: 'sess-1',
          linkConfidence: 'high',
          artifactType: 'diff',
          size: 42,
        },
      ],
      usage: [
        {
          fileId,
          sessionId: 'sess-1',
          timestamp: '2026-12-29T09:05:00.000Z',
          model: 'gpt-5',
          tokensIn: 100,
          tokensCachedIn: 20,
          tokensOut: 50,
          tokensReasoning: 10,
          costUsd: 0.01,
          costIsEstimated: true,
        },
      ],
    });

    store.putSnapshot('k1', 'overview', '{}', '{"sessions":1}');
    expect(store.getSnapshot('k1')).toBe('{"sessions":1}');

    store.removeRoot(root.id);
    expect(store.listRoots()).toHaveLength(0);
    expect(store.getSnapshot('k1')).toBeNull();

    const db = store.getRawDb();
    for (const table of ['files', 'sessions', 'events', 'tool_calls', 'artifacts', 'usage']) {
      expect(db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get()).toBe(0);
    }
  });

  it('tracks fingerprints, updates file mtime, and deletes files in chunks of 500', () => {
    const store = openStore();
    store.upsertProvider(CODEX_PROVIDER);
    const root = store.addRoot('/tmp/root', 'codex');

    const id1 = store.upsertFileMeta({
      rootId: root.id,
      relPath: 'a.jsonl',
      absPath: '/tmp/root/a.jsonl',
      category: 'sessions',
      size: 10,
      mtimeMs: 100,
      hash: 'h1',
      parseStatus: 'parsed',
      parseError: null,
      adapterId: 'codex',
      adapterVersion: '1.0.0',
      excerpt: null,
      updatedAt: '2026-12-29T10:00:00.000Z',
    });

    const id1Updated = store.upsertFileMeta({
      rootId: root.id,
      relPath: 'a.jsonl',
      absPath: '/tmp/root/a.jsonl',
      category: 'sessions',
      size: 20,
      mtimeMs: 200,
      hash: 'h2',
      parseStatus: 'parsed',
      parseError: null,
      adapterId: 'codex',
      adapterVersion: '1.0.0',
      excerpt: 'updated',
      updatedAt: '2026-12-29T10:01:00.000Z',
    });
    expect(id1Updated).toBe(id1);

    store.updateFileMtime(id1, 300);
    expect(store.getFileFingerprint(root.id, 'a.jsonl')).toEqual({
      id: id1,
      size: 20,
      mtimeMs: 300,
      hash: 'h2',
      parseStatus: 'parsed',
      adapterId: 'codex',
      adapterVersion: '1.0.0',
    });
    expect(store.getFileFingerprint(root.id, 'missing.jsonl')).toBeUndefined();

    // Insert 1200 extra files to test chunked deletion (> 500 SQLite bind limits)
    const pathsToDelete: string[] = [];
    for (let i = 0; i < 1200; i += 1) {
      const relPath = `batch/file-${i}.jsonl`;
      pathsToDelete.push(relPath);
      store.upsertFileMeta({
        rootId: root.id,
        relPath,
        absPath: `/tmp/root/${relPath}`,
        category: 'sessions',
        size: 1,
        mtimeMs: 1,
        hash: 'h',
        parseStatus: 'parsed',
        parseError: null,
        adapterId: 'codex',
        adapterVersion: '1.0.0',
        excerpt: null,
        updatedAt: '2026-12-29T10:00:00.000Z',
      });
    }

    expect(store.listFilePathsForRoot(root.id)).toHaveLength(1201);
    store.putSnapshot('snap', 'm', '{}', '123');

    const deleted = store.deleteFilesByRelPaths(root.id, pathsToDelete);
    expect(deleted).toBe(1200);
    expect(store.listFilePathsForRoot(root.id)).toEqual(['a.jsonl']);
    expect(store.getSnapshot('snap')).toBeNull();
  });

  it('supports multi-chunk session upserts, atomic rollback, clear, and replace', () => {
    const store = openStore();
    store.upsertProvider(CODEX_PROVIDER);
    const root = store.addRoot('/tmp/root', 'codex');
    const fileId = store.upsertFileMeta({
      rootId: root.id,
      relPath: 'big.jsonl',
      absPath: '/tmp/root/big.jsonl',
      category: 'sessions',
      size: 1024,
      mtimeMs: 100,
      hash: 'hb',
      parseStatus: 'parsed',
      parseError: null,
      adapterId: 'codex',
      adapterVersion: '1.0.0',
      excerpt: null,
      updatedAt: '2026-12-29T10:00:00.000Z',
    });

    const chunk1: ExtractedFileBundle = {
      workspaces: [{ id: 'ws-1', path: '/repo', providerId: 'codex' }],
      sessions: [
        {
          id: 'sess-multi',
          fileId,
          rootId: root.id,
          providerId: 'codex',
          workspaceId: 'ws-1',
          startedAt: '2026-12-29T10:00:00.000Z',
          endedAt: null,
          durationMs: null,
          outcome: 'unknown',
          model: 'gpt-5',
          cliVersion: '1.0.0',
          originator: 'cli',
        },
      ],
      events: [
        {
          fileId,
          sessionId: 'sess-multi',
          ordinal: 0,
          timestamp: '2026-12-29T10:00:00.000Z',
          type: 'session_meta',
          payloadExcerpt: 'start',
        },
      ],
      toolCalls: [
        {
          fileId,
          eventId: null,
          sessionId: 'sess-multi',
          callId: 'call-1',
          toolName: 'read_file',
          startedAt: '2026-12-29T10:00:01.000Z',
          endedAt: null,
          durationMs: null,
          exitStatus: null,
          isError: false,
          isRetry: false,
        },
      ],
      artifacts: [],
      usage: [],
    };

    const chunk2: ExtractedFileBundle = {
      workspaces: [],
      sessions: [
        {
          id: 'sess-multi',
          fileId,
          rootId: root.id,
          providerId: 'codex',
          workspaceId: null,
          startedAt: '2026-12-29T10:01:00.000Z',
          endedAt: '2026-12-29T10:02:00.000Z',
          durationMs: 120000,
          outcome: 'completed',
          model: null,
          cliVersion: null,
          originator: null,
        },
      ],
      events: [
        {
          fileId,
          sessionId: 'sess-multi',
          ordinal: 1,
          timestamp: '2026-12-29T10:02:00.000Z',
          type: 'message',
          payloadExcerpt: 'done',
        },
      ],
      toolCalls: [
        {
          fileId,
          eventId: null,
          sessionId: 'sess-multi',
          callId: 'call-2',
          toolName: 'bash',
          startedAt: '2026-12-29T10:01:30.000Z',
          endedAt: '2026-12-29T10:01:31.000Z',
          durationMs: 1000,
          exitStatus: 1,
          isError: true,
          isRetry: true,
        },
      ],
      artifacts: [
        {
          fileId,
          sessionId: 'sess-multi',
          linkConfidence: 'medium',
          artifactType: 'log',
          size: 256,
        },
      ],
      usage: [
        {
          fileId,
          sessionId: 'sess-multi',
          timestamp: '2026-12-29T10:02:00.000Z',
          model: 'gpt-5',
          tokensIn: 50,
          tokensCachedIn: 10,
          tokensOut: 25,
          tokensReasoning: 5,
          costUsd: null,
          costIsEstimated: true,
        },
      ],
    };

    store.appendFileExtractedChunk(fileId, chunk1);
    store.appendFileExtractedChunk(fileId, chunk2);

    const db = store.getRawDb();
    const sessionRow = db.prepare('SELECT * FROM sessions WHERE id = ?').get('sess-multi') as {
      workspace_id: string | null;
      started_at: string;
      ended_at: string | null;
      duration_ms: number | null;
      outcome: string;
      model: string | null;
      cli_version: string | null;
    };

    expect(sessionRow.workspace_id).toBe('ws-1');
    expect(sessionRow.started_at).toBe('2026-12-29T10:00:00.000Z');
    expect(sessionRow.ended_at).toBe('2026-12-29T10:02:00.000Z');
    expect(sessionRow.duration_ms).toBe(120000);
    expect(sessionRow.outcome).toBe('completed');
    expect(sessionRow.model).toBe('gpt-5');
    expect(sessionRow.cli_version).toBe('1.0.0');

    expect(db.prepare('SELECT COUNT(*) FROM events WHERE file_id = ?').pluck().get(fileId)).toBe(2);
    expect(db.prepare('SELECT COUNT(*) FROM tool_calls WHERE file_id = ?').pluck().get(fileId)).toBe(2);

    // Transactional rollback on invalid FK
    expect(() =>
      store.appendFileExtractedChunk(fileId, {
        workspaces: [],
        sessions: [],
        events: [
          {
            fileId,
            sessionId: 'sess-multi',
            ordinal: 99,
            timestamp: '2026-12-29T10:03:00.000Z',
            type: 'message',
            payloadExcerpt: 'should rollback',
          },
        ],
        toolCalls: [
          {
            fileId,
            eventId: null,
            sessionId: 'nonexistent-session',
            callId: null,
            toolName: 'fail',
            startedAt: null,
            endedAt: null,
            durationMs: null,
            exitStatus: null,
            isError: false,
            isRetry: false,
          },
        ],
        artifacts: [],
        usage: [],
      }),
    ).toThrow();
    expect(db.prepare('SELECT COUNT(*) FROM events WHERE file_id = ?').pluck().get(fileId)).toBe(2);

    // clearFileExtractedData removes only this file's extracted rows
    store.clearFileExtractedData(fileId);
    for (const table of ['sessions', 'events', 'tool_calls', 'artifacts', 'usage']) {
      expect(db.prepare(`SELECT COUNT(*) FROM ${table} WHERE file_id = ?`).pluck().get(fileId)).toBe(0);
    }

    // replaceFileExtractedData clears prior extracted rows and writes the new bundle atomically
    store.appendFileExtractedChunk(fileId, chunk1);
    store.replaceFileExtractedData(fileId, {
      workspaces: [{ id: 'ws-2', path: '/repo-2', providerId: 'codex' }],
      sessions: [
        {
          id: 'sess-replaced',
          fileId,
          rootId: root.id,
          providerId: 'codex',
          workspaceId: 'ws-2',
          startedAt: '2026-12-29T12:00:00.000Z',
          endedAt: '2026-12-29T12:05:00.000Z',
          durationMs: 300000,
          outcome: 'completed',
          model: 'gpt-5',
          cliVersion: '1.1.0',
          originator: 'cli',
        },
      ],
      events: [],
      toolCalls: [],
      artifacts: [],
      usage: [],
      fileExcerpt: 'replaced excerpt',
    });

    expect(db.prepare('SELECT id FROM sessions WHERE file_id = ?').pluck().all(fileId)).toEqual([
      'sess-replaced',
    ]);
    expect(db.prepare('SELECT COUNT(*) FROM events WHERE file_id = ?').pluck().get(fileId)).toBe(0);
    expect(db.prepare('SELECT excerpt FROM files WHERE id = ?').pluck().get(fileId)).toBe(
      'replaced excerpt',
    );
  });

  it('records scan runs and purges all data except providers and schema_meta', () => {
    const store = openStore();
    store.upsertProvider(CODEX_PROVIDER);
    const root = store.addRoot('/tmp/root', 'codex');

    const run1 = store.startScanRun(root.id, 'codex');
    store.finishScanRun(run1, {
      rootId: root.id,
      providerId: 'codex',
      status: 'completed',
      startedAt: '2026-12-29T10:00:00.000Z',
      finishedAt: '2026-12-29T10:00:05.000Z',
      durationMs: 5000,
      filesSeen: 10,
      filesParsed: 9,
      filesFallback: 1,
      filesFailed: 0,
      filesSkipped: 0,
      filesDeleted: 0,
      bytesScanned: 2048,
    });

    const run2 = store.startScanRun(root.id, 'codex');
    store.finishScanRun(run2, {
      rootId: root.id,
      providerId: 'codex',
      status: 'failed',
      startedAt: '2026-12-29T11:00:00.000Z',
      finishedAt: '2026-12-29T11:00:01.000Z',
      durationMs: 1000,
      filesSeen: 2,
      filesParsed: 0,
      filesFallback: 0,
      filesFailed: 2,
      filesSkipped: 0,
      filesDeleted: 0,
      bytesScanned: 512,
    });

    const reports = store.getLatestScanReports(1);
    expect(reports).toHaveLength(1);
    expect(reports[0]?.id).toBe(run2);
    expect(reports[0]?.status).toBe('failed');
    expect(reports[0]?.filesFailed).toBe(2);

    store.putSnapshot('k', 'm', '{}', '{}');
    store.purgeAll();

    const db = store.getRawDb();
    expect(db.prepare('SELECT COUNT(*) FROM providers').pluck().get()).toBe(1);
    expect(db.prepare('SELECT COUNT(*) FROM schema_meta').pluck().get()).toBe(1);
    for (const table of [
      'source_roots',
      'files',
      'workspaces',
      'sessions',
      'events',
      'tool_calls',
      'artifacts',
      'usage',
      'metric_snapshots',
      'scan_runs',
    ]) {
      expect(db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get()).toBe(0);
    }
  });

  it('preserves existing non-default 0o755 dir, opens readonly without mutating, and rejects schema_version mismatch', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnstile-store-opts-'));
    tempDirs.push(dir);
    fs.chmodSync(dir, 0o755);

    const dbPath = path.join(dir, 'turnstile.db');
    const store = openStore(dbPath);
    if (process.platform !== 'win32') {
      expect(fs.statSync(dir).mode & 0o777).toBe(0o755);
      expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
    }

    store.upsertProvider(CODEX_PROVIDER);
    const root = store.addRoot('/tmp/ro-root', 'codex');
    store.putSnapshot('k1', 'm1', '{}', '{"ok":true}', '2026-12-01T00:00:00.000Z');
    const roStore = new IndexStore(dbPath, { readonly: true });
    try {
      expect(roStore.listRoots()).toHaveLength(1);
      expect(roStore.listRoots()[0]?.id).toBe(root.id);
      expect(roStore.getSnapshot('k1')).toBe('{"ok":true}');
      expect(() => roStore.putSnapshot('k2', 'm1', '{}', '{}')).toThrow();
    } finally {
      roStore.close();
    }

    // Mutate schema_version and verify reopening throws a clear error
    store.getRawDb().prepare("UPDATE schema_meta SET value = '99' WHERE key = 'schema_version'").run();
    store.close();
    expect(() => new IndexStore(dbPath)).toThrow(/Unsupported schema_version "99"/);
  });

  it('handles workspaces dual-UNIQUE conflict by remapping session.workspaceId to canonical id', () => {
    const store = openStore();
    store.upsertProvider(CODEX_PROVIDER);
    const root = store.addRoot('/tmp/ws-root', 'codex');
    const fileId = store.upsertFileMeta({
      rootId: root.id,
      relPath: 'sessions/s1.jsonl',
      absPath: '/tmp/ws-root/sessions/s1.jsonl',
      category: 'sessions',
      size: 100,
      mtimeMs: 123.45,
      hash: 'h1',
      parseStatus: 'parsed',
      parseError: null,
      adapterId: 'codex',
      adapterVersion: '1.0.0',
      excerpt: null,
      updatedAt: '2026-12-29T10:00:00.000Z',
    });

    expect(store.getFileFingerprint(root.id, 'sessions/s1.jsonl')?.mtimeMs).toBeCloseTo(123.45);

    store.appendFileExtractedChunk(fileId, {
      workspaces: [{ id: 'ws-canonical', path: '/repo/same', providerId: 'codex' }],
      sessions: [],
      events: [],
      toolCalls: [],
      artifacts: [],
      usage: [],
    });

    // Different id, same (provider_id, path)
    store.appendFileExtractedChunk(fileId, {
      workspaces: [{ id: 'ws-duplicate', path: '/repo/same', providerId: 'codex' }],
      sessions: [
        {
          id: 'sess-remapped',
          fileId,
          rootId: root.id,
          providerId: 'codex',
          workspaceId: 'ws-duplicate',
          startedAt: '2026-12-29T10:00:00.000Z',
          endedAt: null,
          durationMs: null,
          outcome: 'unknown',
          model: null,
          cliVersion: null,
          originator: null,
        },
      ],
      events: [],
      toolCalls: [],
      artifacts: [],
      usage: [],
    });

    const db = store.getRawDb();
    expect(db.prepare('SELECT workspace_id FROM sessions WHERE id = ?').pluck().get('sess-remapped')).toBe(
      'ws-canonical',
    );
  });

  it('preserves events on session delete (SET NULL), relinks prompt_history, and supports prefix/unseen deletion', () => {
    const store = openStore();
    store.upsertProvider(CODEX_PROVIDER);
    const root = store.addRoot('/tmp/ph-root', 'codex');

    const sessFileId = store.upsertFileMeta({
      rootId: root.id,
      relPath: 'sessions/s1.jsonl',
      absPath: '/tmp/ph-root/sessions/s1.jsonl',
      category: 'sessions',
      size: 10,
      mtimeMs: 1,
      hash: 'h1',
      parseStatus: 'parsed',
      parseError: null,
      adapterId: 'codex',
      adapterVersion: '1.0.0',
      excerpt: null,
      updatedAt: '2026-12-29T10:00:00.000Z',
    });
    const histFileId = store.upsertFileMeta({
      rootId: root.id,
      relPath: 'history.jsonl',
      absPath: '/tmp/ph-root/history.jsonl',
      category: 'logs',
      size: 10,
      mtimeMs: 1,
      hash: 'h2',
      parseStatus: 'parsed',
      parseError: null,
      adapterId: 'codex',
      adapterVersion: '1.0.0',
      excerpt: null,
      updatedAt: '2026-12-29T10:00:00.000Z',
    });

    store.appendFileExtractedChunk(histFileId, {
      workspaces: [],
      sessions: [],
      events: [
        {
          fileId: histFileId,
          sessionId: null,
          rawSessionId: 'sess-ph',
          ordinal: 0,
          timestamp: '2026-12-29T09:59:00.000Z',
          type: 'prompt_history',
          payloadExcerpt: 'hello',
        },
      ],
      toolCalls: [],
      artifacts: [],
      usage: [],
    });

    store.appendFileExtractedChunk(sessFileId, {
      workspaces: [],
      sessions: [
        {
          id: 'sess-ph',
          fileId: sessFileId,
          rootId: root.id,
          providerId: 'codex',
          workspaceId: null,
          startedAt: '2026-12-29T10:00:00.000Z',
          endedAt: null,
          durationMs: null,
          outcome: 'unknown',
          model: null,
          cliVersion: null,
          originator: null,
        },
      ],
      events: [],
      toolCalls: [],
      artifacts: [],
      usage: [],
    });

    expect(store.relinkPromptHistoryForSession('sess-ph')).toBe(1);
    const db = store.getRawDb();
    expect(
      db.prepare('SELECT session_id FROM events WHERE file_id = ?').pluck().get(histFileId),
    ).toBe('sess-ph');

    // Deleting session file sets session_id to NULL rather than deleting history event
    store.clearFileExtractedData(sessFileId);
    expect(
      db.prepare('SELECT session_id FROM events WHERE file_id = ?').pluck().get(histFileId),
    ).toBeNull();
    expect(
      db.prepare('SELECT raw_session_id FROM events WHERE file_id = ?').pluck().get(histFileId),
    ).toBe('sess-ph');

    // deleteFilesByPrefix escapes LIKE wildcards
    store.upsertFileMeta({
      rootId: root.id,
      relPath: 'sub_dir/a.jsonl',
      absPath: '/tmp/ph-root/sub_dir/a.jsonl',
      category: 'other',
      size: 1,
      mtimeMs: 1,
      hash: 'h3',
      parseStatus: 'parsed',
      parseError: null,
      adapterId: 'codex',
      adapterVersion: '1.0.0',
      excerpt: null,
      updatedAt: '2026-12-29T10:00:00.000Z',
    });
    store.upsertFileMeta({
      rootId: root.id,
      relPath: 'subXdir/b.jsonl',
      absPath: '/tmp/ph-root/subXdir/b.jsonl',
      category: 'other',
      size: 1,
      mtimeMs: 1,
      hash: 'h4',
      parseStatus: 'parsed',
      parseError: null,
      adapterId: 'codex',
      adapterVersion: '1.0.0',
      excerpt: null,
      updatedAt: '2026-12-29T10:00:00.000Z',
    });
    expect(store.deleteFilesByPrefix(root.id, 'sub_dir')).toBe(1);
    expect(store.getFileFingerprint(root.id, 'subXdir/b.jsonl')).toBeDefined();

    // Temp-table unseen pruning excludes unreadable prefixes
    store.initSeenPathsTempTable();
    store.markSeenPath('history.jsonl');
    const pruned = store.deleteUnseenFilesExcludingPrefixes(root.id, ['subXdir']);
    expect(pruned).toBe(1); // deletes sessions/s1.jsonl, keeps history.jsonl & subXdir/b.jsonl
    expect(store.listFilePathsForRoot(root.id)).toEqual(['history.jsonl', 'subXdir/b.jsonl']);
  });

  it('computes durationMs when cancelling running scan runs and clamps report limit', () => {
    const store = openStore();
    store.upsertProvider(CODEX_PROVIDER);
    const root = store.addRoot('/tmp/cancel-root', 'codex');

    const runId = store.startScanRun(root.id, 'codex');
    const pastStart = new Date(Date.now() - 2500).toISOString();
    store.getRawDb().prepare('UPDATE scan_runs SET started_at = ? WHERE id = ?').run(pastStart, runId);

    expect(store.cancelRunningScanRuns()).toBe(1);
    const reports = store.getLatestScanReports(9999);
    expect(reports).toHaveLength(1);
    expect(reports[0]?.status).toBe('cancelled');
    expect(reports[0]?.durationMs).toBeGreaterThanOrEqual(2000);
    expect(store.getLatestScanReports(0)).toHaveLength(1);
  });

  it('purgeAll checkpoints and truncates WAL so sentinel secret does not remain in DB or WAL', () => {
    const dbPath = makeTempDbPath();
    const store = openStore(dbPath);
    store.upsertProvider(CODEX_PROVIDER);
    const root = store.addRoot('/tmp/wal-root', 'codex');
    const sentinel = 'TURNSTILE_WAL_SENTINEL_9f8e7d6c5b4a';
    store.upsertFileMeta({
      rootId: root.id,
      relPath: 'secret.jsonl',
      absPath: '/tmp/wal-root/secret.jsonl',
      category: 'logs',
      size: 10,
      mtimeMs: 1,
      hash: 'hs',
      parseStatus: 'parsed',
      parseError: null,
      adapterId: 'codex',
      adapterVersion: '1.0.0',
      excerpt: sentinel,
      updatedAt: '2026-12-29T10:00:00.000Z',
    });

    store.purgeAll();
    const dbBytes = fs.readFileSync(dbPath);
    expect(dbBytes.includes(Buffer.from(sentinel))).toBe(false);
    if (fs.existsSync(`${dbPath}-wal`)) {
      const walBytes = fs.readFileSync(`${dbPath}-wal`);
      expect(walBytes.includes(Buffer.from(sentinel))).toBe(false);
    }
  });

  it('batches seen-path inserts with markSeenPathsBatch and prunes unseen files', () => {
    const store = openStore();
    store.upsertProvider(CODEX_PROVIDER);
    const root = store.addRoot('/tmp/batch-seen-root', 'codex');

    for (const relPath of ['a.log', 'b.log', 'c.log', 'unreadable/d.log']) {
      store.upsertFileMeta({
        rootId: root.id,
        relPath,
        absPath: `/tmp/batch-seen-root/${relPath}`,
        category: 'logs',
        size: 10,
        mtimeMs: 1,
        hash: `h-${relPath}`,
        parseStatus: 'parsed',
        parseError: null,
        adapterId: 'codex',
        adapterVersion: '1.0.0',
        excerpt: null,
        updatedAt: '2026-12-29T10:00:00.000Z',
      });
    }

    store.initSeenPathsTempTable();
    store.markSeenPathsBatch([]);
    store.markSeenPathsBatch(['a.log', 'b.log', 'a.log', 'b.log']);
    const pruned = store.deleteUnseenFilesExcludingPrefixes(root.id, ['unreadable']);
    expect(pruned).toBe(1); // deletes c.log, keeps a.log, b.log, unreadable/d.log
    expect(store.listFilePathsForRoot(root.id)).toEqual(['a.log', 'b.log', 'unreadable/d.log']);
  });
});
