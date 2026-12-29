import type * as Database from 'better-sqlite3';
import type * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { AdapterRegistry } from '../adapters/registry.js';
import type { AdapterFileInput, ProviderAdapter } from '../adapters/types.js';
import type { IndexStore } from '../db/store.js';
import { redactSecrets } from '../security/redact.js';
import type {
  ExtractedFileBundle,
  ParseStatus,
  ScanProgress,
  ScanReport,
  SessionRecord,
} from '../types.js';
import { hashFileStream, normalizeRootPath, walkRoot } from './walker.js';

const PROGRESS_INTERVAL_MS = 100;
const MAX_WARNING_ITEMS = 20;
const MAX_WARNING_CHARS = 512;
const STUB_FALLBACK_STARTED_AT = '9999-12-31T23:59:59.999Z';

export interface ScanRootOptions {
  full?: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: ScanProgress) => void;
}

export type SingleFileScanStatus = 'parsed' | 'fallback' | 'skipped' | 'failed';

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sanitizeParseError(message: string): string {
  return redactSecrets(message, MAX_WARNING_CHARS).text;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  return err instanceof Error && err.name === 'AbortError';
}

function toPosixRelPath(rootPath: string, absPath: string): string {
  return path.relative(rootPath, absPath).split(path.sep).join('/');
}

function addMinimalPrefix(prefixes: string[], rawPrefix: string): void {
  const prefix = rawPrefix.replace(/\/+$/, '');
  if (prefix.length === 0) {
    return;
  }
  for (const existing of prefixes) {
    if (prefix === existing || prefix.startsWith(`${existing}/`)) {
      return;
    }
  }
  const descendantPrefix = `${prefix}/`;
  for (let i = prefixes.length - 1; i >= 0; i -= 1) {
    if (prefixes[i]!.startsWith(descendantPrefix)) {
      prefixes.splice(i, 1);
    }
  }
  prefixes.push(prefix);
}

/**
 * Incremental, resumable scan orchestrator that walks registered roots read-only,
 * skips unchanged files by `(size, mtimeMs)` and content SHA-256, isolates per-file
 * errors, and commits extracted rows chunk-by-chunk into SQLite.
 */
export class ScanOrchestrator {
  private readonly stmtHasSession: Database.Statement;

  constructor(
    private readonly store: IndexStore,
    private readonly registry: AdapterRegistry,
  ) {
    this.stmtHasSession = this.store.getRawDb().prepare('SELECT 1 FROM sessions WHERE id = ?');
  }

  private sessionExists(sessionId: string): boolean {
    return this.stmtHasSession.pluck().get(sessionId) !== undefined;
  }

  private prepareChunkForInsert(
    chunk: ExtractedFileBundle,
    meta: {
      fileId: number;
      rootId: number;
      providerId: string;
      mtimeMs: number;
    },
    deferIfMissingHistorySession: boolean,
    remappedSessionIds: Map<string, string>,
    onCollisionWarning: (warning: string) => void,
  ): { bundle: ExtractedFileBundle; stubIds: string[] } | 'defer' {
    const remapOwnedSessionId = (id: string): string => {
      const existing = remappedSessionIds.get(id);
      if (existing !== undefined) {
        return existing;
      }
      const owner = this.store.getSessionOwnerFileId(id);
      if (owner !== null && owner !== meta.fileId) {
        const scoped = `${id}#f${meta.fileId}`;
        remappedSessionIds.set(id, scoped);
        onCollisionWarning(
          `Duplicate session_id "${id}" already owned by another file; scoped to "${scoped}"`,
        );
        return scoped;
      }
      return id;
    };

    // Check session ownership on definitions and every owned child reference so
    // chunk 1 of a multi-chunk rollout remaps immediately without colliding.
    const remappedSessions = chunk.sessions.map((s) => {
      const mappedId = remapOwnedSessionId(s.id);
      return mappedId === s.id ? s : { ...s, id: mappedId };
    });

    const remappedEventsInput = chunk.events.map((ev) => {
      if (ev.sessionId === null) {
        return ev;
      }
      if (ev.type === 'prompt_history') {
        const mapped = remappedSessionIds.get(ev.sessionId) ?? ev.sessionId;
        return mapped === ev.sessionId ? ev : { ...ev, sessionId: mapped };
      }
      const mapped = remapOwnedSessionId(ev.sessionId);
      return mapped === ev.sessionId ? ev : { ...ev, sessionId: mapped };
    });
    const remappedToolCallsInput = chunk.toolCalls.map((tc) => {
      const mapped = remapOwnedSessionId(tc.sessionId);
      return mapped === tc.sessionId ? tc : { ...tc, sessionId: mapped };
    });
    const remappedUsageInput = chunk.usage.map((u) => {
      const mapped = remapOwnedSessionId(u.sessionId);
      return mapped === u.sessionId ? u : { ...u, sessionId: mapped };
    });
    const remappedArtifactsInput = chunk.artifacts.map((a) => {
      if (a.sessionId === null) {
        return a;
      }
      const mapped = remapOwnedSessionId(a.sessionId);
      return mapped === a.sessionId ? a : { ...a, sessionId: mapped };
    });

    const sessionsInChunk = new Set(remappedSessions.map((s) => s.id));
    const hasSession = (id: string): boolean => sessionsInChunk.has(id) || this.sessionExists(id);

    const hasMissingHistorySession = remappedEventsInput.some(
      (ev) => ev.type === 'prompt_history' && ev.sessionId !== null && !hasSession(ev.sessionId),
    );
    const hasNonHistoryRecords =
      remappedSessions.length > 0 ||
      remappedToolCallsInput.length > 0 ||
      remappedUsageInput.length > 0 ||
      remappedArtifactsInput.length > 0 ||
      remappedEventsInput.some((ev) => ev.type !== 'prompt_history');

    if (deferIfMissingHistorySession && hasMissingHistorySession && !hasNonHistoryRecords) {
      return 'defer';
    }

    const earliestTsBySession = new Map<string, string>();
    const noteTs = (sessionId: string, ts: string | null): void => {
      if (!ts) {
        return;
      }
      const existing = earliestTsBySession.get(sessionId);
      if (!existing || Date.parse(ts) < Date.parse(existing)) {
        earliestTsBySession.set(sessionId, ts);
      }
    };

    const stubIds = new Set<string>();
    const events = remappedEventsInput.map((ev) => {
      if (ev.sessionId === null || hasSession(ev.sessionId)) {
        return ev;
      }
      if (ev.type === 'prompt_history') {
        return {
          ...ev,
          sessionId: null,
          rawSessionId: ev.rawSessionId ?? ev.sessionId,
        };
      }
      stubIds.add(ev.sessionId);
      noteTs(ev.sessionId, ev.timestamp);
      return ev;
    });

    for (const tc of remappedToolCallsInput) {
      if (!hasSession(tc.sessionId)) {
        stubIds.add(tc.sessionId);
        noteTs(tc.sessionId, tc.startedAt ?? tc.endedAt);
      }
    }

    for (const u of remappedUsageInput) {
      if (!hasSession(u.sessionId)) {
        stubIds.add(u.sessionId);
        noteTs(u.sessionId, u.timestamp);
      }
    }

    for (const a of remappedArtifactsInput) {
      if (a.sessionId !== null && !hasSession(a.sessionId)) {
        stubIds.add(a.sessionId);
      }
    }

    if (stubIds.size === 0 && !hasMissingHistorySession) {
      return {
        bundle: {
          ...chunk,
          sessions: remappedSessions,
          events,
          toolCalls: remappedToolCallsInput,
          usage: remappedUsageInput,
          artifacts: remappedArtifactsInput,
        },
        stubIds: [],
      };
    }

    const stubIdList = Array.from(stubIds);
    const stubSessions: SessionRecord[] = stubIdList.map((id) => ({
      id,
      fileId: meta.fileId,
      rootId: meta.rootId,
      providerId: meta.providerId,
      workspaceId: null,
      startedAt: earliestTsBySession.get(id) ?? STUB_FALLBACK_STARTED_AT,
      endedAt: null,
      durationMs: null,
      outcome: 'unknown',
      model: null,
      cliVersion: null,
      originator: null,
    }));

    return {
      bundle: {
        ...chunk,
        sessions:
          stubSessions.length > 0 ? [...stubSessions, ...remappedSessions] : remappedSessions,
        events,
        toolCalls: remappedToolCallsInput,
        usage: remappedUsageInput,
        artifacts: remappedArtifactsInput,
      },
      stubIds: stubIdList,
    };
  }

  private upsertFailedFile(
    rootId: number,
    provider: ProviderAdapter,
    relPath: string,
    absPath: string,
    size: number,
    mtimeMs: number,
    hash: string,
    errorMessage: string,
  ): void {
    const prev = this.store.getFileFingerprint(rootId, relPath);
    if (prev !== undefined) {
      this.store.clearFileExtractedData(prev.id);
    }
    this.store.upsertFileMeta({
      rootId,
      relPath,
      absPath,
      category: provider.classify(relPath),
      size,
      mtimeMs,
      hash,
      parseStatus: 'failed',
      parseError: sanitizeParseError(errorMessage),
      adapterId: provider.id,
      adapterVersion: provider.schemaVersion,
      excerpt: null,
      updatedAt: new Date().toISOString(),
    });
  }

  private async parseAndPersistFile(
    rootId: number,
    provider: ProviderAdapter,
    entry: { absPath: string; relPath: string; size: number; mtimeMs: number },
    hash: string,
    signal?: AbortSignal,
    deferIfMissingHistorySession = false,
  ): Promise<'parsed' | 'fallback' | 'failed' | 'deferred'> {
    const matchedProvider = provider.canParse(entry.relPath);
    const adapter = matchedProvider ? provider : this.registry.getFallback();
    const targetStatus: ParseStatus =
      matchedProvider && adapter.id === provider.id ? 'parsed' : 'fallback';

    const fileMetaBase = {
      rootId,
      relPath: entry.relPath,
      absPath: entry.absPath,
      category: provider.classify(entry.relPath),
      size: entry.size,
      mtimeMs: entry.mtimeMs,
      hash,
      adapterId: adapter.id,
      adapterVersion: adapter.schemaVersion,
    };

    signal?.throwIfAborted();

    // Mark as failed/in-progress until all chunks finish and all session refs resolve,
    // so a hard crash mid-parse forces a retry on the next incremental scan.
    const fileId = this.store.upsertFileMeta({
      ...fileMetaBase,
      parseStatus: 'failed',
      parseError: 'scan_in_progress',
      excerpt: null,
      updatedAt: new Date().toISOString(),
    });

    this.store.clearFileExtractedData(fileId);

    const input: AdapterFileInput = {
      fileId,
      rootId,
      providerId: provider.id,
      absPath: entry.absPath,
      relPath: entry.relPath,
      size: entry.size,
      mtimeMs: entry.mtimeMs,
      ...(signal !== undefined ? { signal } : {}),
    };

    let fileExcerpt: string | null = null;
    const stubbedSessionIds = new Set<string>();
    const realSessionIds = new Set<string>();
    const remappedSessionIds = new Map<string, string>();
    const warnings: string[] = [];
    const seenWarnings = new Set<string>();

    const recordWarning = (warning: string): void => {
      if (warnings.length >= MAX_WARNING_ITEMS) {
        return;
      }
      const sanitized = sanitizeParseError(warning);
      if (!seenWarnings.has(sanitized)) {
        seenWarnings.add(sanitized);
        warnings.push(sanitized);
      }
    };

    try {
      for await (const chunk of adapter.parse(input)) {
        signal?.throwIfAborted();
        if (chunk.warnings && chunk.warnings.length > 0) {
          for (const warning of chunk.warnings) {
            recordWarning(warning);
          }
        }
        const prepared = this.prepareChunkForInsert(
          chunk,
          { fileId, rootId, providerId: provider.id, mtimeMs: entry.mtimeMs },
          deferIfMissingHistorySession,
          remappedSessionIds,
          recordWarning,
        );
        if (prepared === 'defer') {
          this.store.clearFileExtractedData(fileId);
          this.store.deleteFilesByRelPaths(rootId, [entry.relPath]);
          return 'deferred';
        }
        for (const session of prepared.bundle.sessions) {
          if (!prepared.stubIds.includes(session.id)) {
            realSessionIds.add(session.id);
          }
        }
        for (const id of prepared.stubIds) {
          stubbedSessionIds.add(id);
        }
        if (prepared.bundle.fileExcerpt !== undefined) {
          fileExcerpt = prepared.bundle.fileExcerpt;
        }
        this.store.appendFileExtractedChunk(fileId, prepared.bundle);
      }

      const unresolvedSessionIds = Array.from(stubbedSessionIds).filter(
        (id) => !realSessionIds.has(id),
      );
      if (unresolvedSessionIds.length > 0) {
        throw new Error(
          `Unresolved session reference(s) without SessionRecord: ${unresolvedSessionIds.join(', ')}`,
        );
      }

      const warningSummary =
        warnings.length > 0 ? sanitizeParseError(warnings.join('; ')) : null;
      this.store.upsertFileMeta({
        ...fileMetaBase,
        parseStatus: targetStatus,
        parseError: warningSummary,
        excerpt: fileExcerpt,
        updatedAt: new Date().toISOString(),
      });

      for (const sid of realSessionIds) {
        this.store.relinkPromptHistoryForSession(sid);
      }

      return targetStatus;
    } catch (err) {
      if (isAbortError(err, signal)) {
        // Remove the interrupted file row so the next incremental scan parses it cleanly.
        this.store.clearFileExtractedData(fileId);
        this.store.deleteFilesByRelPaths(rootId, [entry.relPath]);
        throw err;
      }
      this.store.clearFileExtractedData(fileId);
      this.store.upsertFileMeta({
        ...fileMetaBase,
        parseStatus: 'failed',
        parseError: sanitizeParseError(formatError(err)),
        excerpt: fileExcerpt,
        updatedAt: new Date().toISOString(),
      });
      return 'failed';
    }
  }

  async scanRoot(rootPath: string, options?: ScanRootOptions): Promise<ScanReport> {
    const resolvedRoot = normalizeRootPath(rootPath);
    const full = options?.full ?? false;
    const signal = options?.signal;
    const onProgress = options?.onProgress;

    const provider = await this.registry.detectProvider(resolvedRoot);
    this.store.upsertProvider({
      id: provider.id,
      name: provider.name,
      folderSignature: provider.folderSignature,
      adapterVersion: provider.schemaVersion,
    });
    const root = this.store.addRoot(resolvedRoot, provider.id);

    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();
    const runId = this.store.startScanRun(root.id, provider.id);

    let filesSeen = 0;
    let filesParsed = 0;
    let filesFallback = 0;
    let filesFailed = 0;
    let filesSkipped = 0;
    let filesDeleted = 0;
    let bytesScanned = 0;
    let rootUnreadable = false;
    let mutated = false;
    let lastProgressEmitMs = 0;

    this.store.initSeenPathsTempTable();
    const SEEN_PATHS_BATCH_SIZE = 2000;
    const seenPathsBuffer: string[] = [];
    const recordSeenPath = (relPath: string): void => {
      seenPathsBuffer.push(relPath);
      if (seenPathsBuffer.length >= SEEN_PATHS_BATCH_SIZE) {
        this.store.markSeenPathsBatch(seenPathsBuffer);
        seenPathsBuffer.length = 0;
      }
    };
    const flushSeenPaths = (): void => {
      if (seenPathsBuffer.length > 0) {
        this.store.markSeenPathsBatch(seenPathsBuffer);
        seenPathsBuffer.length = 0;
      }
    };
    const unreadablePrefixes: string[] = [];
    const deferredFiles: Array<{
      entry: { absPath: string; relPath: string; size: number; mtimeMs: number };
      hash: string;
    }> = [];

    const emitProgress = (currentFile: string, force = false): void => {
      if (!onProgress) {
        return;
      }
      const now = Date.now();
      if (!force && now - lastProgressEmitMs < PROGRESS_INTERVAL_MS) {
        return;
      }
      lastProgressEmitMs = now;
      try {
        onProgress({
          rootId: root.id,
          filesSeen,
          filesParsed,
          filesFallback,
          filesSkipped,
          filesFailed,
          bytesScanned,
          currentFile,
        });
      } catch {
        // UI progress callback errors must never abort a scan.
      }
    };

    const buildReport = (
      status: ScanReport['status'],
      finishedAt: string | null,
    ): ScanReport => ({
      id: runId,
      rootId: root.id,
      providerId: provider.id,
      status,
      startedAt,
      finishedAt,
      durationMs: Date.now() - startedAtMs,
      filesSeen,
      filesParsed,
      filesFallback,
      filesFailed,
      filesSkipped,
      filesDeleted,
      bytesScanned,
    });

    try {
      const walkOptions = signal ? { signal } : undefined;
      for await (const entry of walkRoot(resolvedRoot, walkOptions)) {
        signal?.throwIfAborted();

        if (entry.error !== undefined) {
          if (entry.relPath === '') {
            rootUnreadable = true;
            filesFailed += 1;
            emitProgress('');
            continue;
          }
          addMinimalPrefix(unreadablePrefixes, entry.relPath);
          if (entry.isDirectory) {
            filesFailed += 1;
            emitProgress(entry.relPath);
            continue;
          }
          filesSeen += 1;
          recordSeenPath(entry.relPath);
          this.upsertFailedFile(
            root.id,
            provider,
            entry.relPath,
            entry.absPath,
            entry.size,
            entry.mtimeMs,
            '',
            entry.error,
          );
          mutated = true;
          filesFailed += 1;
          emitProgress(entry.relPath);
          continue;
        }

        filesSeen += 1;
        recordSeenPath(entry.relPath);

        const prev = this.store.getFileFingerprint(root.id, entry.relPath);
        const expectedAdapter = provider.canParse(entry.relPath)
          ? provider
          : this.registry.getFallback();
        const sameAdapter =
          prev !== undefined &&
          prev.adapterId === expectedAdapter.id &&
          prev.adapterVersion === expectedAdapter.schemaVersion;
        if (
          !full &&
          prev &&
          sameAdapter &&
          prev.size === entry.size &&
          prev.mtimeMs === entry.mtimeMs &&
          prev.parseStatus !== 'failed'
        ) {
          filesSkipped += 1;
          emitProgress(entry.relPath);
          continue;
        }

        signal?.throwIfAborted();

        let hash: string;
        try {
          hash = await hashFileStream(
            entry.absPath,
            undefined,
            signal !== undefined ? { signal } : undefined,
          );
        } catch (err) {
          if (isAbortError(err, signal)) {
            throw err;
          }
          this.upsertFailedFile(
            root.id,
            provider,
            entry.relPath,
            entry.absPath,
            entry.size,
            entry.mtimeMs,
            '',
            formatError(err),
          );
          mutated = true;
          filesFailed += 1;
          emitProgress(entry.relPath);
          continue;
        }

        if (!full && prev && sameAdapter && prev.hash === hash && prev.parseStatus !== 'failed') {
          bytesScanned += entry.size;
          this.store.updateFileMtime(prev.id, entry.mtimeMs);
          mutated = true;
          filesSkipped += 1;
          emitProgress(entry.relPath);
          continue;
        }

        // Defer history.jsonl until after all rollout files are processed so it is never
        // double-parsed and prior prompt_history rows survive if a scan aborts mid-way.
        if (entry.relPath.toLowerCase() === 'history.jsonl') {
          deferredFiles.push({ entry, hash });
          continue;
        }

        mutated = true;
        const outcome = await this.parseAndPersistFile(
          root.id,
          provider,
          entry,
          hash,
          signal,
          true,
        );
        if (outcome === 'deferred') {
          deferredFiles.push({ entry, hash });
          continue;
        }

        bytesScanned += entry.size;
        if (outcome === 'parsed') {
          filesParsed += 1;
        } else if (outcome === 'fallback') {
          filesFallback += 1;
        } else {
          filesFailed += 1;
        }

        emitProgress(entry.relPath);
      }

      for (const deferred of deferredFiles) {
        signal?.throwIfAborted();
        mutated = true;
        const outcome = await this.parseAndPersistFile(
          root.id,
          provider,
          deferred.entry,
          deferred.hash,
          signal,
          false,
        );
        bytesScanned += deferred.entry.size;
        if (outcome === 'parsed') {
          filesParsed += 1;
        } else if (outcome === 'fallback') {
          filesFallback += 1;
        } else {
          filesFailed += 1;
        }
        emitProgress(deferred.entry.relPath);
      }

      signal?.throwIfAborted();

      if (!rootUnreadable) {
        flushSeenPaths();
        filesDeleted = this.store.deleteUnseenFilesExcludingPrefixes(root.id, unreadablePrefixes);
        if (filesDeleted > 0) {
          mutated = true;
        }
      }

      if (mutated) {
        this.store.invalidateSnapshots();
      }
      const finishedAt = new Date().toISOString();
      this.store.updateRootLastScan(root.id, finishedAt);

      const report = buildReport('completed', finishedAt);
      this.store.finishScanRun(runId, report);
      emitProgress('', true);
      return report;
    } catch (err) {
      if (mutated) {
        this.store.invalidateSnapshots();
      }
      if (isAbortError(err, signal)) {
        const cancelledReport = buildReport('cancelled', new Date().toISOString());
        this.store.finishScanRun(runId, cancelledReport);
        return cancelledReport;
      }
      const failedReport = buildReport('failed', new Date().toISOString());
      this.store.finishScanRun(runId, failedReport);
      throw err;
    }
  }

  async scanSingleFile(
    rootId: number,
    rootPath: string,
    absPath: string,
  ): Promise<SingleFileScanStatus> {
    const resolvedRoot = normalizeRootPath(rootPath);
    const resolvedAbs = normalizeRootPath(absPath);
    const relPath = toPosixRelPath(resolvedRoot, resolvedAbs);

    if (
      relPath === '' ||
      relPath === '..' ||
      relPath.startsWith('../') ||
      path.isAbsolute(relPath)
    ) {
      return 'skipped';
    }

    const rootRecord = this.store.listRoots().find((r) => r.id === rootId);
    const provider =
      (rootRecord ? this.registry.getById(rootRecord.providerId) : undefined) ??
      (await this.registry.detectProvider(resolvedRoot));

    let stat: fs.BigIntStats;
    try {
      stat = await fsp.stat(resolvedAbs, { bigint: true });
    } catch (err) {
      const code =
        err instanceof Error && 'code' in err && typeof err.code === 'string'
          ? err.code
          : undefined;
      if (code === 'ENOENT') {
        return 'skipped';
      }
      this.upsertFailedFile(
        rootId,
        provider,
        relPath,
        resolvedAbs,
        0,
        0,
        '',
        formatError(err),
      );
      this.store.invalidateSnapshots();
      return 'failed';
    }

    if (!stat.isFile()) {
      return 'skipped';
    }

    const size = Number(stat.size);
    const mtimeMs = Number(stat.mtimeMs);

    const prev = this.store.getFileFingerprint(rootId, relPath);
    const expectedAdapter = provider.canParse(relPath)
      ? provider
      : this.registry.getFallback();
    const sameAdapter =
      prev !== undefined &&
      prev.adapterId === expectedAdapter.id &&
      prev.adapterVersion === expectedAdapter.schemaVersion;
    if (
      prev &&
      sameAdapter &&
      prev.size === size &&
      prev.mtimeMs === mtimeMs &&
      prev.parseStatus !== 'failed'
    ) {
      return 'skipped';
    }

    let hash: string;
    try {
      hash = await hashFileStream(resolvedAbs);
    } catch (err) {
      this.upsertFailedFile(
        rootId,
        provider,
        relPath,
        resolvedAbs,
        size,
        mtimeMs,
        '',
        formatError(err),
      );
      this.store.invalidateSnapshots();
      return 'failed';
    }

    if (prev && sameAdapter && prev.hash === hash && prev.parseStatus !== 'failed') {
      this.store.updateFileMtime(prev.id, mtimeMs);
      return 'skipped';
    }

    const outcome = await this.parseAndPersistFile(
      rootId,
      provider,
      {
        absPath: resolvedAbs,
        relPath,
        size,
        mtimeMs,
      },
      hash,
    );
    this.store.invalidateSnapshots();
    return outcome === 'deferred' ? 'skipped' : outcome;
  }

  async scanAllRoots(options?: ScanRootOptions): Promise<ScanReport[]> {
    const roots = this.store.listRoots();
    const reports: ScanReport[] = [];

    for (const root of roots) {
      if (options?.signal?.aborted) {
        break;
      }
      const report = await this.scanRoot(root.path, options);
      reports.push(report);
      if (report.status === 'cancelled') {
        break;
      }
    }

    return reports;
  }
}
