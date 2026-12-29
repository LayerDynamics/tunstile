import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  enforceSecureFilePermissions,
  ensureSecureDataDir,
  getDataDir,
} from '../platform/paths.js';
import type {
  ExtractedFileBundle,
  FileRecord,
  ParseStatus,
  ProviderRecord,
  ScanReport,
  SourceRootRecord,
} from '../types.js';
import { initSchema } from './schema.js';

const DELETE_CHUNK_SIZE = 500;

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

function normalizePrefix(prefix: string): string {
  return prefix.replace(/\\/g, '/').replace(/\/+$/, '');
}

export interface FileFingerprint {
  id: number;
  size: number;
  mtimeMs: number;
  hash: string;
  parseStatus: ParseStatus;
  adapterId: string;
  adapterVersion: string;
}

/**
 * SQLite-backed index store managing Turnstile's normalized telemetry, roots, and snapshots.
 */
export class IndexStore {
  private readonly db: Database.Database;
  private readonly dbPath: string;
  private readonly readonly: boolean;

  private readonly stmtUpsertProvider: Database.Statement;
  private readonly stmtAddRoot: Database.Statement;
  private readonly stmtGetRootByPath: Database.Statement;
  private readonly stmtListRoots: Database.Statement;
  private readonly stmtRemoveRoot: Database.Statement;
  private readonly stmtUpdateRootLastScan: Database.Statement;
  private readonly stmtGetFileFingerprint: Database.Statement;
  private readonly stmtListFilePathsForRoot: Database.Statement;
  private readonly stmtUpsertFileMeta: Database.Statement;
  private readonly stmtUpdateFileMtime: Database.Statement;
  private readonly stmtUpdateFileExcerpt: Database.Statement;
  private readonly stmtClearToolCalls: Database.Statement;
  private readonly stmtClearEvents: Database.Statement;
  private readonly stmtClearArtifacts: Database.Statement;
  private readonly stmtClearUsage: Database.Statement;
  private readonly stmtClearSessions: Database.Statement;
  private readonly stmtInsertWorkspaceIgnore: Database.Statement;
  private readonly stmtGetWorkspaceIdByProviderPath: Database.Statement;
  private readonly stmtUpsertSession: Database.Statement;
  private readonly stmtInsertEvent: Database.Statement;
  private readonly stmtRelinkPromptHistory: Database.Statement;
  private readonly stmtInsertToolCall: Database.Statement;
  private readonly stmtInsertArtifact: Database.Statement;
  private readonly stmtInsertUsage: Database.Statement;
  private readonly stmtInvalidateSnapshots: Database.Statement;
  private readonly stmtGetSnapshot: Database.Statement;
  private readonly stmtPutSnapshot: Database.Statement;
  private readonly stmtStartScanRun: Database.Statement;
  private readonly stmtFinishScanRun: Database.Statement;
  private readonly stmtGetLatestScanReports: Database.Statement;
  private readonly stmtGetSessionOwnerFileId: Database.Statement;
  private readonly stmtCancelRunningScanRuns: Database.Statement;
  private readonly stmtDeleteFilesByPrefix: Database.Statement;
  private stmtMarkSeenPath: Database.Statement | null = null;

  constructor(dbPath: string, options?: { readonly?: boolean }) {
    this.dbPath = dbPath;
    this.readonly = options?.readonly === true;

    if (this.readonly) {
      if (process.platform !== 'win32' && dbPath !== ':memory:') {
        const stat = fs.lstatSync(dbPath);
        if (stat.isSymbolicLink()) {
          throw new Error(`Refusing to open symlink database path: ${dbPath}`);
        }
      }
      this.db = new Database(dbPath, { readonly: true, fileMustExist: true });
      this.db.pragma('busy_timeout = 5000');
    } else {
      if (dbPath !== ':memory:') {
        const dbDir = path.dirname(dbPath);
        const isManagedDataDir = path.resolve(dbDir) === path.resolve(getDataDir());
        ensureSecureDataDir(dbDir, { enforceExisting: isManagedDataDir });

        if (process.platform !== 'win32') {
          try {
            const stat = fs.lstatSync(dbPath);
            if (stat.isSymbolicLink()) {
              throw new Error(`Refusing to open symlink database path: ${dbPath}`);
            }
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
              throw err;
            }
          }
          const flags =
            fs.constants.O_CREAT | fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0);
          const fd = fs.openSync(dbPath, flags, 0o600);
          fs.closeSync(fd);
        }
      }

      this.db = new Database(dbPath);
      initSchema(this.db);
      this.enforceDbPermissions();
    }

    this.stmtUpsertProvider = this.db.prepare(`
      INSERT INTO providers (id, name, folder_signature, adapter_version)
      VALUES (@id, @name, @folderSignature, @adapterVersion)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        folder_signature = excluded.folder_signature,
        adapter_version = excluded.adapter_version
    `);

    this.stmtAddRoot = this.db.prepare(`
      INSERT INTO source_roots (path, provider_id)
      VALUES (?, ?)
      ON CONFLICT(path) DO UPDATE SET
        provider_id = excluded.provider_id
      RETURNING id, path, provider_id AS providerId, last_scan_at AS lastScanAt
    `);

    this.stmtGetRootByPath = this.db.prepare(`
      SELECT id, path, provider_id AS providerId, last_scan_at AS lastScanAt
      FROM source_roots
      WHERE path = ?
    `);

    this.stmtListRoots = this.db.prepare(`
      SELECT id, path, provider_id AS providerId, last_scan_at AS lastScanAt
      FROM source_roots
      ORDER BY id ASC
    `);

    this.stmtRemoveRoot = this.db.prepare('DELETE FROM source_roots WHERE id = ?');
    this.stmtUpdateRootLastScan = this.db.prepare(
      'UPDATE source_roots SET last_scan_at = ? WHERE id = ?',
    );

    this.stmtGetFileFingerprint = this.db.prepare(`
      SELECT
        id,
        size,
        mtime_ms AS mtimeMs,
        hash,
        parse_status AS parseStatus,
        adapter_id AS adapterId,
        adapter_version AS adapterVersion
      FROM files
      WHERE root_id = ? AND rel_path = ?
    `);

    this.stmtListFilePathsForRoot = this.db.prepare(
      'SELECT rel_path FROM files WHERE root_id = ? ORDER BY rel_path ASC',
    );

    this.stmtUpsertFileMeta = this.db.prepare(`
      INSERT INTO files (
        root_id, rel_path, abs_path, category, size, mtime_ms, hash,
        parse_status, parse_error, adapter_id, adapter_version, excerpt, updated_at
      ) VALUES (
        @rootId, @relPath, @absPath, @category, @size, @mtimeMs, @hash,
        @parseStatus, @parseError, @adapterId, @adapterVersion, @excerpt, @updatedAt
      )
      ON CONFLICT(root_id, rel_path) DO UPDATE SET
        abs_path = excluded.abs_path,
        category = excluded.category,
        size = excluded.size,
        mtime_ms = excluded.mtime_ms,
        hash = excluded.hash,
        parse_status = excluded.parse_status,
        parse_error = excluded.parse_error,
        adapter_id = excluded.adapter_id,
        adapter_version = excluded.adapter_version,
        excerpt = excluded.excerpt,
        updated_at = excluded.updated_at
      RETURNING id
    `);

    this.stmtUpdateFileMtime = this.db.prepare('UPDATE files SET mtime_ms = ? WHERE id = ?');
    this.stmtUpdateFileExcerpt = this.db.prepare('UPDATE files SET excerpt = ? WHERE id = ?');

    this.stmtClearToolCalls = this.db.prepare('DELETE FROM tool_calls WHERE file_id = ?');
    this.stmtClearEvents = this.db.prepare('DELETE FROM events WHERE file_id = ?');
    this.stmtClearArtifacts = this.db.prepare('DELETE FROM artifacts WHERE file_id = ?');
    this.stmtClearUsage = this.db.prepare('DELETE FROM usage WHERE file_id = ?');
    this.stmtClearSessions = this.db.prepare('DELETE FROM sessions WHERE file_id = ?');

    this.stmtInsertWorkspaceIgnore = this.db.prepare(`
      INSERT OR IGNORE INTO workspaces (id, path, provider_id)
      VALUES (@id, @path, @providerId)
    `);
    this.stmtGetWorkspaceIdByProviderPath = this.db.prepare(`
      SELECT id FROM workspaces WHERE provider_id = ? AND path = ?
    `);

    this.stmtUpsertSession = this.db.prepare(`
      INSERT INTO sessions (
        id, file_id, root_id, provider_id, workspace_id,
        started_at, ended_at, duration_ms, outcome, model, cli_version, originator
      ) VALUES (
        @id, @fileId, @rootId, @providerId, @workspaceId,
        @startedAt, @endedAt, @durationMs, @outcome, @model, @cliVersion, @originator
      )
      ON CONFLICT(id) DO UPDATE SET
        file_id = excluded.file_id,
        root_id = excluded.root_id,
        provider_id = excluded.provider_id,
        workspace_id = COALESCE(excluded.workspace_id, sessions.workspace_id),
        started_at = MIN(sessions.started_at, excluded.started_at),
        ended_at = CASE
          WHEN excluded.ended_at IS NULL THEN sessions.ended_at
          WHEN sessions.ended_at IS NULL THEN excluded.ended_at
          ELSE MAX(sessions.ended_at, excluded.ended_at)
        END,
        duration_ms = COALESCE(excluded.duration_ms, sessions.duration_ms),
        outcome = CASE
          WHEN excluded.outcome != 'unknown' THEN excluded.outcome
          ELSE sessions.outcome
        END,
        model = COALESCE(excluded.model, sessions.model),
        cli_version = COALESCE(excluded.cli_version, sessions.cli_version),
        originator = COALESCE(excluded.originator, sessions.originator)
      WHERE sessions.file_id = excluded.file_id
    `);

    this.stmtInsertEvent = this.db.prepare(`
      INSERT INTO events (file_id, session_id, raw_session_id, ordinal, timestamp, type, payload_excerpt)
      VALUES (@fileId, @sessionId, @rawSessionId, @ordinal, @timestamp, @type, @payloadExcerpt)
    `);

    this.stmtRelinkPromptHistory = this.db.prepare(`
      UPDATE events
      SET session_id = ?
      WHERE type = 'prompt_history'
        AND raw_session_id = ?
        AND (session_id IS NULL OR session_id != ?)
    `);

    this.stmtInsertToolCall = this.db.prepare(`
      INSERT INTO tool_calls (
        file_id, event_id, session_id, call_id, tool_name,
        started_at, ended_at, duration_ms, exit_status, is_error, is_retry
      ) VALUES (
        @fileId, @eventId, @sessionId, @callId, @toolName,
        @startedAt, @endedAt, @durationMs, @exitStatus, @isError, @isRetry
      )
    `);

    this.stmtInsertArtifact = this.db.prepare(`
      INSERT INTO artifacts (file_id, session_id, link_confidence, artifact_type, size)
      VALUES (@fileId, @sessionId, @linkConfidence, @artifactType, @size)
    `);

    this.stmtInsertUsage = this.db.prepare(`
      INSERT INTO usage (
        file_id, session_id, timestamp, model,
        tokens_in, tokens_cached_in, tokens_out, tokens_reasoning,
        cost_usd, cost_is_estimated
      ) VALUES (
        @fileId, @sessionId, @timestamp, @model,
        @tokensIn, @tokensCachedIn, @tokensOut, @tokensReasoning,
        @costUsd, @costIsEstimated
      )
    `);

    this.stmtInvalidateSnapshots = this.db.prepare('DELETE FROM metric_snapshots');
    this.stmtGetSnapshot = this.db.prepare(
      'SELECT value_json FROM metric_snapshots WHERE cache_key = ?',
    );
    this.stmtPutSnapshot = this.db.prepare(`
      INSERT INTO metric_snapshots (cache_key, metric_id, filters_json, value_json, computed_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(cache_key) DO UPDATE SET
        metric_id = excluded.metric_id,
        filters_json = excluded.filters_json,
        value_json = excluded.value_json,
        computed_at = excluded.computed_at
    `);

    this.stmtStartScanRun = this.db.prepare(`
      INSERT INTO scan_runs (root_id, provider_id, status, started_at)
      VALUES (?, ?, 'running', ?)
    `);
    this.stmtFinishScanRun = this.db.prepare(`
      UPDATE scan_runs SET
        status = @status,
        finished_at = @finishedAt,
        duration_ms = @durationMs,
        files_seen = @filesSeen,
        files_parsed = @filesParsed,
        files_fallback = @filesFallback,
        files_failed = @filesFailed,
        files_skipped = @filesSkipped,
        files_deleted = @filesDeleted,
        bytes_scanned = @bytesScanned
      WHERE id = @id
    `);
    this.stmtGetLatestScanReports = this.db.prepare(`
      SELECT
        id,
        root_id AS rootId,
        provider_id AS providerId,
        status,
        started_at AS startedAt,
        finished_at AS finishedAt,
        duration_ms AS durationMs,
        files_seen AS filesSeen,
        files_parsed AS filesParsed,
        files_fallback AS filesFallback,
        files_failed AS filesFailed,
        files_skipped AS filesSkipped,
        files_deleted AS filesDeleted,
        bytes_scanned AS bytesScanned
      FROM scan_runs
      ORDER BY id DESC
      LIMIT ?
    `);
    this.stmtGetSessionOwnerFileId = this.db.prepare(
      'SELECT file_id FROM sessions WHERE id = ?',
    );
    this.stmtCancelRunningScanRuns = this.db.prepare(`
      UPDATE scan_runs
      SET
        status = 'cancelled',
        finished_at = ?,
        duration_ms = MAX(0, CAST((julianday(?) - julianday(started_at)) * 86400000 AS INTEGER))
      WHERE status = 'running'
    `);
    this.stmtDeleteFilesByPrefix = this.db.prepare(`
      DELETE FROM files
      WHERE root_id = ?
        AND (rel_path = ? OR rel_path LIKE ? ESCAPE '\\')
    `);
  }

  private enforceDbPermissions(): void {
    if (this.readonly || this.dbPath === ':memory:') {
      return;
    }
    for (const candidate of [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`]) {
      try {
        enforceSecureFilePermissions(candidate);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw err;
        }
      }
    }
  }

  close(): void {
    if (this.db.open) {
      this.enforceDbPermissions();
      this.db.close();
    }
    this.enforceDbPermissions();
  }

  upsertProvider(p: ProviderRecord): void {
    this.stmtUpsertProvider.run(p);
  }

  addRoot(rootPath: string, providerId: string): SourceRootRecord {
    return this.stmtAddRoot.get(rootPath, providerId) as SourceRootRecord;
  }

  getRootByPath(rootPath: string): SourceRootRecord | undefined {
    return this.stmtGetRootByPath.get(rootPath) as SourceRootRecord | undefined;
  }

  listRoots(): SourceRootRecord[] {
    return this.stmtListRoots.all() as SourceRootRecord[];
  }

  removeRoot(rootId: number): void {
    this.db.transaction(() => {
      this.stmtRemoveRoot.run(rootId);
      this.stmtInvalidateSnapshots.run();
    })();
  }

  updateRootLastScan(rootId: number, timestamp: string): void {
    this.stmtUpdateRootLastScan.run(timestamp, rootId);
  }

  getFileFingerprint(rootId: number, relPath: string): FileFingerprint | undefined {
    return this.stmtGetFileFingerprint.get(rootId, relPath) as FileFingerprint | undefined;
  }

  listFilePathsForRoot(rootId: number): string[] {
    return this.stmtListFilePathsForRoot.pluck().all(rootId) as string[];
  }

  upsertFileMeta(file: Omit<FileRecord, 'id'>): number {
    return this.stmtUpsertFileMeta.pluck().get(file) as number;
  }

  updateFileMtime(fileId: number, mtimeMs: number): void {
    this.stmtUpdateFileMtime.run(mtimeMs, fileId);
  }

  clearFileExtractedData(fileId: number): void {
    this.db.transaction(() => {
      this.stmtClearToolCalls.run(fileId);
      this.stmtClearEvents.run(fileId);
      this.stmtClearArtifacts.run(fileId);
      this.stmtClearUsage.run(fileId);
      this.stmtClearSessions.run(fileId);
    })();
  }

  appendFileExtractedChunk(fileId: number, chunk: ExtractedFileBundle): void {
    this.db.transaction(() => {
      const workspaceIdRemap = new Map<string, string>();
      for (const ws of chunk.workspaces) {
        this.stmtInsertWorkspaceIgnore.run(ws);
        const canonicalId = this.stmtGetWorkspaceIdByProviderPath
          .pluck()
          .get(ws.providerId, ws.path) as string | undefined;
        if (canonicalId !== undefined && canonicalId !== ws.id) {
          workspaceIdRemap.set(ws.id, canonicalId);
        }
      }

      for (const session of chunk.sessions) {
        const workspaceId =
          session.workspaceId !== null
            ? (workspaceIdRemap.get(session.workspaceId) ?? session.workspaceId)
            : null;
        this.stmtUpsertSession.run({
          ...session,
          workspaceId,
          fileId,
        });
      }

      for (const event of chunk.events) {
        this.stmtInsertEvent.run({
          fileId,
          sessionId: event.sessionId,
          rawSessionId: event.rawSessionId ?? event.sessionId ?? null,
          ordinal: event.ordinal,
          timestamp: event.timestamp,
          type: event.type,
          payloadExcerpt: event.payloadExcerpt,
        });
      }

      for (const tc of chunk.toolCalls) {
        this.stmtInsertToolCall.run({
          fileId,
          eventId: tc.eventId ?? null,
          sessionId: tc.sessionId,
          callId: tc.callId,
          toolName: tc.toolName,
          startedAt: tc.startedAt,
          endedAt: tc.endedAt,
          durationMs: tc.durationMs,
          exitStatus: tc.exitStatus,
          isError: tc.isError ? 1 : 0,
          isRetry: tc.isRetry ? 1 : 0,
        });
      }

      for (const artifact of chunk.artifacts) {
        this.stmtInsertArtifact.run({
          fileId,
          sessionId: artifact.sessionId,
          linkConfidence: artifact.linkConfidence,
          artifactType: artifact.artifactType,
          size: artifact.size,
        });
      }

      for (const usage of chunk.usage) {
        this.stmtInsertUsage.run({
          fileId,
          sessionId: usage.sessionId,
          timestamp: usage.timestamp,
          model: usage.model,
          tokensIn: usage.tokensIn,
          tokensCachedIn: usage.tokensCachedIn,
          tokensOut: usage.tokensOut,
          tokensReasoning: usage.tokensReasoning,
          costUsd: usage.costUsd,
          costIsEstimated: usage.costIsEstimated ? 1 : 0,
        });
      }

      if (chunk.fileExcerpt !== undefined) {
        this.stmtUpdateFileExcerpt.run(chunk.fileExcerpt, fileId);
      }
    })();
  }

  replaceFileExtractedData(fileId: number, bundle: ExtractedFileBundle): void {
    this.db.transaction(() => {
      this.clearFileExtractedData(fileId);
      this.appendFileExtractedChunk(fileId, bundle);
    })();
  }

  relinkPromptHistoryForSession(sessionId: string): number {
    const info = this.stmtRelinkPromptHistory.run(sessionId, sessionId, sessionId);
    return info.changes;
  }

  deleteFilesByPrefix(rootId: number, relDirPrefix: string): number {
    const normalized = normalizePrefix(relDirPrefix);
    if (normalized.length === 0) {
      return 0;
    }

    return this.db.transaction(() => {
      const info = this.stmtDeleteFilesByPrefix.run(
        rootId,
        normalized,
        `${escapeLike(normalized)}/%`,
      );
      if (info.changes > 0) {
        this.stmtInvalidateSnapshots.run();
      }
      return info.changes;
    })();
  }

  initSeenPathsTempTable(): void {
    this.db.exec(
      'CREATE TEMP TABLE IF NOT EXISTS scan_seen_paths (rel_path TEXT PRIMARY KEY); DELETE FROM scan_seen_paths;',
    );
    this.stmtMarkSeenPath = this.db.prepare(
      'INSERT OR IGNORE INTO scan_seen_paths (rel_path) VALUES (?)',
    );
  }

  markSeenPath(relPath: string): void {
    if (this.stmtMarkSeenPath === null) {
      this.initSeenPathsTempTable();
    }
    this.stmtMarkSeenPath!.run(relPath);
  }

  markSeenPathsBatch(relPaths: readonly string[]): void {
    if (relPaths.length === 0) {
      return;
    }
    if (this.stmtMarkSeenPath === null) {
      this.initSeenPathsTempTable();
    }
    const stmt = this.stmtMarkSeenPath!;
    this.db.transaction(() => {
      for (let i = 0; i < relPaths.length; i += 1) {
        stmt.run(relPaths[i]!);
      }
    })();
  }

  deleteUnseenFilesExcludingPrefixes(
    rootId: number,
    unreadablePrefixes: readonly string[],
  ): number {
    this.db.exec('CREATE TEMP TABLE IF NOT EXISTS scan_seen_paths (rel_path TEXT PRIMARY KEY);');

    const normalizedPrefixes = unreadablePrefixes
      .map(normalizePrefix)
      .filter((p) => p.length > 0);

    const exclusionClauses: string[] = [];
    const exclusionParams: string[] = [];
    for (const prefix of normalizedPrefixes) {
      exclusionClauses.push("(f.rel_path != ? AND f.rel_path NOT LIKE ? ESCAPE '\\')");
      exclusionParams.push(prefix, `${escapeLike(prefix)}/%`);
    }

    const whereExclusion =
      exclusionClauses.length > 0 ? ` AND ${exclusionClauses.join(' AND ')}` : '';

    const stmtSelectBatch = this.db.prepare(`
      SELECT f.id
      FROM files f
      LEFT JOIN scan_seen_paths s ON s.rel_path = f.rel_path
      WHERE f.root_id = ? AND s.rel_path IS NULL${whereExclusion}
      LIMIT ?
    `);

    return this.db.transaction(() => {
      let deleted = 0;
      while (true) {
        const ids = stmtSelectBatch
          .pluck()
          .all(rootId, ...exclusionParams, DELETE_CHUNK_SIZE) as number[];
        if (ids.length === 0) {
          break;
        }
        const placeholders = ids.map(() => '?').join(',');
        const info = this.db
          .prepare(`DELETE FROM files WHERE id IN (${placeholders})`)
          .run(...ids);
        deleted += info.changes;
      }
      if (deleted > 0) {
        this.stmtInvalidateSnapshots.run();
      }
      return deleted;
    })();
  }

  deleteFilesByRelPaths(rootId: number, relPaths: string[]): number {
    if (relPaths.length === 0) {
      return 0;
    }

    return this.db.transaction(() => {
      let deleted = 0;
      for (let i = 0; i < relPaths.length; i += DELETE_CHUNK_SIZE) {
        const chunk = relPaths.slice(i, i + DELETE_CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(',');
        const info = this.db
          .prepare(`DELETE FROM files WHERE root_id = ? AND rel_path IN (${placeholders})`)
          .run(rootId, ...chunk);
        deleted += info.changes;
      }
      if (deleted > 0) {
        this.stmtInvalidateSnapshots.run();
      }
      return deleted;
    })();
  }

  invalidateSnapshots(): void {
    this.stmtInvalidateSnapshots.run();
  }

  getSnapshot(cacheKey: string): string | null {
    const value = this.stmtGetSnapshot.pluck().get(cacheKey) as string | undefined;
    return value ?? null;
  }

  putSnapshot(
    cacheKey: string,
    metricId: string,
    filtersJson: string,
    valueJson: string,
    computedAt = new Date().toISOString(),
  ): void {
    this.stmtPutSnapshot.run(cacheKey, metricId, filtersJson, valueJson, computedAt);
  }

  startScanRun(rootId: number, providerId: string): number {
    const info = this.stmtStartScanRun.run(rootId, providerId, new Date().toISOString());
    return Number(info.lastInsertRowid);
  }

  finishScanRun(runId: number, report: ScanReport): void {
    this.stmtFinishScanRun.run({
      id: runId,
      status: report.status,
      finishedAt: report.finishedAt,
      durationMs: report.durationMs,
      filesSeen: report.filesSeen,
      filesParsed: report.filesParsed,
      filesFallback: report.filesFallback,
      filesFailed: report.filesFailed,
      filesSkipped: report.filesSkipped,
      filesDeleted: report.filesDeleted,
      bytesScanned: report.bytesScanned,
    });
  }

  getLatestScanReports(limit = 20): ScanReport[] {
    const safeLimit = Number.isFinite(limit) ? Math.min(500, Math.max(1, Math.trunc(limit))) : 20;
    return this.stmtGetLatestScanReports.all(safeLimit) as ScanReport[];
  }

  getSessionOwnerFileId(sessionId: string): number | null {
    const row = this.stmtGetSessionOwnerFileId.pluck().get(sessionId) as number | undefined;
    return row ?? null;
  }

  cancelRunningScanRuns(): number {
    const now = new Date().toISOString();
    const result = this.stmtCancelRunningScanRuns.run(now, now);
    return result.changes;
  }

  purgeAll(): void {
    this.db.transaction(() => {
      this.db.exec(`
        DELETE FROM tool_calls;
        DELETE FROM events;
        DELETE FROM artifacts;
        DELETE FROM usage;
        DELETE FROM sessions;
        DELETE FROM files;
        DELETE FROM workspaces;
        DELETE FROM scan_runs;
        DELETE FROM source_roots;
        DELETE FROM metric_snapshots;
      `);
    })();
    this.db.exec('VACUUM');
    const cp = this.db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy?: number }>;
    if (Array.isArray(cp) && cp[0]?.busy === 1) {
      throw new Error('WAL checkpoint was blocked by another reader during purge.');
    }
    this.enforceDbPermissions();
  }

  isReadonly(): boolean {
    return this.readonly;
  }

  getRawDb(): Database.Database {
    return this.db;
  }
}
