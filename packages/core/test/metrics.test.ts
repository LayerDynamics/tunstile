import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AdapterRegistry,
  CodexAdapter,
  GenericAdapter,
  IndexStore,
  METRIC_NAMES,
  MetricsEngine,
  ScanOrchestrator,
  canonicalJson,
  normalizeFilterDate,
  normalizeFilters,
  type ActivityPerWorkspaceMetric,
  type AdapterCoverage,
  type ArtifactsPerSessionMetric,
  type ErrorAndRetryRatesMetric,
  type FilesByCategoryMetric,
  type OutcomeRatesMetric,
  type SessionDurationMetric,
  type SessionsPerDayMetric,
  type TokenUsageAndCostMetric,
  type ToolCallsMetric,
} from '../src/index.js';

const CODEX_FIXTURE_DIR = path.resolve(import.meta.dirname, '../../../fixtures/codex-sample');
const AUTH_SECRET = 'sk-live-SUPERSECRET999999999999';

describe('MetricsEngine (golden fixture integration)', () => {
  let tmpDir: string;
  let dbPath: string;
  let store: IndexStore;
  let engine: MetricsEngine;
  let rootId: number;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnstile-metrics-'));
    dbPath = path.join(tmpDir, 'index.sqlite');
    store = new IndexStore(dbPath);
    const registry = new AdapterRegistry(new GenericAdapter());
    registry.register(new CodexAdapter());
    const scanner = new ScanOrchestrator(store, registry);
    const report = await scanner.scanRoot(CODEX_FIXTURE_DIR);
    rootId = report.rootId;
    engine = new MetricsEngine(store);
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('exports all 10 metric names', () => {
    expect(METRIC_NAMES).toEqual([
      'files_by_category',
      'sessions_per_day',
      'session_duration',
      'outcome_rates',
      'tool_calls',
      'error_and_retry_rates',
      'token_usage_and_cost',
      'artifacts_per_session',
      'activity_per_workspace',
      'adapter_coverage',
    ]);
  });

  it('computes exact golden values across all 10 metrics on fixtures/codex-sample/', () => {
    const filesByCategory = engine.query<FilesByCategoryMetric>('files_by_category');
    expect(filesByCategory.cached).toBe(false);
    const totalFiles = filesByCategory.value.reduce((acc, row) => acc + row.fileCount, 0);
    expect(totalFiles).toBe(8);
    expect(filesByCategory.value.find((r) => r.category === 'sessions')?.fileCount).toBe(3);
    expect(filesByCategory.value.find((r) => r.category === 'config')?.fileCount).toBe(2);
    expect(filesByCategory.value.find((r) => r.category === 'logs')?.fileCount).toBe(1);
    expect(filesByCategory.value.find((r) => r.category === 'artifacts')?.fileCount).toBe(1);
    expect(filesByCategory.value.find((r) => r.category === 'other')?.fileCount).toBe(1);

    const sessionsPerDay = engine.query<SessionsPerDayMetric>('sessions_per_day');
    expect(sessionsPerDay.value).toEqual([
      {
        day: '2026-12-28',
        sessionCount: 2,
        completedCount: 1,
        failedCount: 1,
        abandonedCount: 0,
        unknownCount: 0,
      },
    ]);

    const duration = engine.query<SessionDurationMetric>('session_duration');
    expect(duration.value).toEqual({
      count: 2,
      avgMs: 90000,
      p50Ms: 60000,
      p95Ms: 120000,
      minMs: 60000,
      maxMs: 120000,
    });

    const outcomes = engine.query<OutcomeRatesMetric>('outcome_rates');
    expect(outcomes.value).toEqual({
      total: 2,
      completed: 1,
      failed: 1,
      abandoned: 0,
      unknown: 0,
      completedPct: 50,
      failedPct: 50,
      abandonedPct: 0,
      unknownPct: 0,
    });

    const toolCalls = engine.query<ToolCallsMetric>('tool_calls');
    expect(toolCalls.value.total).toBe(4);
    expect(toolCalls.value.successCount).toBe(2);
    expect(toolCalls.value.errorCount).toBe(2);
    expect(toolCalls.value.successRatePct).toBe(50);
    expect(toolCalls.value.byTool).toEqual([
      {
        toolName: 'shell',
        count: 3,
        successCount: 1,
        errorCount: 2,
        incompleteCount: 0,
        successRatePct: 33.3,
        avgDurationMs: 700,
      },
      {
        toolName: 'apply_patch',
        count: 1,
        successCount: 1,
        errorCount: 0,
        incompleteCount: 0,
        successRatePct: 100,
        avgDurationMs: 300,
      },
    ]);

    const errorAndRetry = engine.query<ErrorAndRetryRatesMetric>('error_and_retry_rates');
    expect(errorAndRetry.value).toEqual({
      totalSessions: 2,
      sessionsWithErrors: 1,
      errorSessionRatePct: 50,
      totalToolCalls: 4,
      failedToolCalls: 2,
      retryCount: 1,
      retryRatePct: 25,
      retryAfterErrorRatePct: 50,
    });

    const usage = engine.query<TokenUsageAndCostMetric>('token_usage_and_cost');
    expect(usage.value.totalIn).toBe(14000);
    expect(usage.value.totalCachedIn).toBe(2000);
    expect(usage.value.totalOut).toBe(700);
    expect(usage.value.totalReasoning).toBe(0);
    expect(usage.value.totalCostUsd).toBeGreaterThan(0);
    expect(usage.value.byModel).toHaveLength(1);
    expect(usage.value.byModel[0]?.model).toBe('gpt-5.4');
    expect(usage.value.byModel[0]?.tokensIn).toBe(14000);
    expect(usage.value.byModel[0]?.tokensOut).toBe(700);
    expect(usage.value.byDay).toHaveLength(1);
    expect(usage.value.byDay[0]?.day).toBe('2026-12-28');
    expect(usage.value.byDay[0]?.tokensIn).toBe(14000);
    expect(usage.value.byDay[0]?.tokensOut).toBe(700);

    const artifacts = engine.query<ArtifactsPerSessionMetric>('artifacts_per_session');
    expect(artifacts.value).toEqual({
      totalArtifacts: 1,
      linkedArtifacts: 0,
      unlinkedArtifacts: 1,
      avgPerSession: 0,
    });

    const workspaces = engine.query<ActivityPerWorkspaceMetric>('activity_per_workspace');
    expect(workspaces.value).toHaveLength(2);
    const alpha = workspaces.value.find((w) => w.path === '/repos/alpha');
    const beta = workspaces.value.find((w) => w.path === '/repos/beta');
    expect(alpha?.sessions).toBe(1);
    expect(alpha?.toolCalls).toBe(2);
    expect(alpha?.tokensTotal).toBe(10500);
    expect(beta?.sessions).toBe(1);
    expect(beta?.toolCalls).toBe(2);
    expect(beta?.tokensTotal).toBe(4200);

    const coverage = engine.query<AdapterCoverage[]>('adapter_coverage');
    expect(coverage.value).toHaveLength(1);
    expect(coverage.value[0]).toEqual({
      providerId: 'codex',
      totalFiles: 8,
      parsedFiles: 7,
      fallbackFiles: 1,
      failedFiles: 0,
      coveragePct: 87.5,
      needsRemediation: true,
    });
  });

  it('isolates metrics when filtering by workspace /repos/alpha', () => {
    const workspaces = engine.listWorkspaces('codex');
    const alpha = workspaces.find((w) => w.path === '/repos/alpha');
    expect(alpha).toBeDefined();

    const outcomes = engine.query<OutcomeRatesMetric>('outcome_rates', {
      workspaceId: alpha!.id,
    });
    expect(outcomes.value).toEqual({
      total: 1,
      completed: 1,
      failed: 0,
      abandoned: 0,
      unknown: 0,
      completedPct: 100,
      failedPct: 0,
      abandonedPct: 0,
      unknownPct: 0,
    });

    const toolCalls = engine.query<ToolCallsMetric>('tool_calls', {
      workspaceId: alpha!.id,
    });
    expect(toolCalls.value.total).toBe(2);
    expect(toolCalls.value.successRatePct).toBe(100);

    const errorAndRetry = engine.query<ErrorAndRetryRatesMetric>('error_and_retry_rates', {
      workspaceId: alpha!.id,
    });
    expect(errorAndRetry.value.sessionsWithErrors).toBe(0);
    expect(errorAndRetry.value.retryCount).toBe(0);

    const usage = engine.query<TokenUsageAndCostMetric>('token_usage_and_cost', {
      workspaceId: alpha!.id,
    });
    expect(usage.value.totalIn).toBe(10000);
    expect(usage.value.totalCachedIn).toBe(2000);
    expect(usage.value.totalOut).toBe(500);
  });

  it('filters by since/until and providerId', () => {
    const secondWindow = engine.query<OutcomeRatesMetric>('outcome_rates', {
      providerId: 'codex',
      since: '2026-12-28T10:30:00.000Z',
      until: '2026-12-28T12:00:00.000Z',
    });
    expect(secondWindow.value.total).toBe(1);
    expect(secondWindow.value.failed).toBe(1);

    const emptyProvider = engine.query<OutcomeRatesMetric>('outcome_rates', {
      providerId: 'nonexistent',
    });
    expect(emptyProvider.value).toEqual({
      total: 0,
      completed: 0,
      failed: 0,
      abandoned: 0,
      unknown: 0,
      completedPct: 0,
      failedPct: 0,
      abandonedPct: 0,
      unknownPct: 0,
    });
  });

  it('caches queries with deterministic canonical filter keys and respects bypassCache', () => {
    const first = engine.query<OutcomeRatesMetric>('outcome_rates', {
      providerId: 'codex',
      since: '2026-12-28T00:00:00.000Z',
    });
    expect(first.cached).toBe(false);

    const second = engine.query<OutcomeRatesMetric>('outcome_rates', {
      since: '2026-12-28T00:00:00.000Z',
      providerId: 'codex',
    });
    expect(second.cached).toBe(true);
    expect(second.value).toEqual(first.value);
    expect(second.computedAt).toBe(first.computedAt);

    const bypassed = engine.query<OutcomeRatesMetric>(
      'outcome_rates',
      { providerId: 'codex', since: '2026-12-28T00:00:00.000Z' },
      { bypassCache: true },
    );
    expect(bypassed.cached).toBe(false);
    expect(bypassed.value).toEqual(first.value);

    // Cache invalidation removes snapshots
    store.invalidateSnapshots();
    const afterInvalidate = engine.query<OutcomeRatesMetric>('outcome_rates', {
      providerId: 'codex',
      since: '2026-12-28T00:00:00.000Z',
    });
    expect(afterInvalidate.cached).toBe(false);
  });

  it('provides overview and evaluation summaries', () => {
    const overview = engine.getOverviewSummary();
    expect(overview.totalSessions).toBe(2);
    expect(overview.outcomeRates.completed).toBe(1);
    expect(overview.filesByCategory.length).toBeGreaterThan(0);
    expect(overview.sessionsPerDay).toHaveLength(1);
    expect(overview.tokenUsageAndCost.totalIn).toBe(14000);
    expect(overview.toolCallsSummary.total).toBe(4);
    expect(overview.activityPerWorkspace).toHaveLength(2);
    expect(overview.adapterCoverage[0]?.coveragePct).toBe(87.5);

    const evaluation = engine.getEvaluationSummary();
    expect(evaluation.outcomeRates.total).toBe(2);
    expect(evaluation.errorAndRetryRates.retryCount).toBe(1);
    expect(evaluation.toolCalls.successRatePct).toBe(50);
    expect(evaluation.sessionDuration.avgMs).toBe(90000);
    expect(evaluation.adapterCoverage[0]?.needsRemediation).toBe(true);
  });

  it('supports listSessions pagination/outcome filtering and getSessionDetail without leaking secrets', () => {
    const all = engine.listSessions({ limit: 1, offset: 0 });
    expect(all.total).toBe(2);
    expect(all.rows).toHaveLength(1);
    expect(all.rows[0]?.id).toBe('sess2'); // newest first

    const failedOnly = engine.listSessions({ outcome: 'failed' });
    expect(failedOnly.total).toBe(1);
    expect(failedOnly.rows[0]?.id).toBe('sess2');
    expect(failedOnly.rows[0]?.errorToolCallCount).toBe(2);
    expect(failedOnly.rows[0]?.retryToolCallCount).toBe(1);
    expect(failedOnly.rows[0]?.workspacePath).toBe('/repos/beta');

    const detail = engine.getSessionDetail('sess1');
    expect(detail).not.toBeNull();
    expect(detail!.session.id).toBe('sess1');
    expect(detail!.toolCalls).toHaveLength(2);
    expect(detail!.toolCalls.every((tc) => typeof tc.isError === 'boolean')).toBe(true);
    expect(detail!.usage).toHaveLength(1);
    expect(detail!.usage[0]?.costIsEstimated).toBe(true);
    expect(detail!.events.length).toBeGreaterThan(0);
    expect(detail!.totals).toEqual({
      events: detail!.events.length,
      toolCalls: 2,
      usage: 1,
      artifacts: 0,
      truncated: false,
    });
    expect(JSON.stringify(detail)).not.toContain(AUTH_SECRET);

    expect(engine.getSessionDetail('missing-session')).toBeNull();
  });

  it('caps getSessionDetail child arrays at limit while preserving uncapped SQL totals', () => {
    const db = store.getRawDb();
    const sessionId = 'sess1';
    const fileRow = db
      .prepare('SELECT file_id AS fileId FROM sessions WHERE id = ?')
      .get(sessionId) as { fileId: number };

    const insertEvent = db.prepare(
      `INSERT INTO events (file_id, session_id, ordinal, timestamp, type, payload_excerpt)
       VALUES (?, ?, ?, ?, 'message', ?)`,
    );
    const insertTool = db.prepare(
      `INSERT INTO tool_calls (file_id, event_id, session_id, call_id, tool_name, started_at, ended_at, duration_ms, exit_status, is_error, is_retry)
       VALUES (?, NULL, ?, ?, 'shell', '2026-12-28T10:00:00.000Z', '2026-12-28T10:00:01.000Z', 1000, 1, 1, 0)`,
    );
    const insertUsage = db.prepare(
      `INSERT INTO usage (file_id, session_id, timestamp, model, tokens_in, tokens_cached_in, tokens_out, tokens_reasoning, cost_usd, cost_is_estimated)
       VALUES (?, ?, '2026-12-28T10:00:00.000Z', 'gpt-5.4', 100, 0, 50, 25, 0.01, 1)`,
    );
    const insertArtifact = db.prepare(
      `INSERT INTO artifacts (file_id, session_id, link_confidence, artifact_type, size)
       VALUES (?, ?, 'high', 'txt', 10)`,
    );

    const beforeEvents = Number(
      db.prepare('SELECT COUNT(*) FROM events WHERE session_id = ?').pluck().get(sessionId),
    );
    const beforeTools = Number(
      db.prepare('SELECT COUNT(*) FROM tool_calls WHERE session_id = ?').pluck().get(sessionId),
    );
    const beforeUsage = Number(
      db.prepare('SELECT COUNT(*) FROM usage WHERE session_id = ?').pluck().get(sessionId),
    );

    for (let i = 0; i < 6; i += 1) {
      insertEvent.run(fileRow.fileId, sessionId, 1000 + i, '2026-12-28T10:00:00.000Z', `ev-${i}`);
      insertTool.run(fileRow.fileId, sessionId, `extra-call-${i}`);
      insertUsage.run(fileRow.fileId, sessionId);
      insertArtifact.run(fileRow.fileId, sessionId);
    }

    const fullDetail = engine.getSessionDetail(sessionId);
    expect(fullDetail).not.toBeNull();

    const capped = engine.getSessionDetail(sessionId, { limit: 3 });
    expect(capped).not.toBeNull();
    expect(capped!.events).toHaveLength(3);
    expect(capped!.toolCalls).toHaveLength(3);
    expect(capped!.usage).toHaveLength(3);
    expect(capped!.artifacts).toHaveLength(3);
    expect(capped!.totals).toEqual({
      events: beforeEvents + 6,
      toolCalls: beforeTools + 6,
      usage: beforeUsage + 6,
      artifacts: 6,
      truncated: true,
    });
    // Aggregate KPI totals stay uncapped.
    expect(capped!.session.toolCallCount).toBe(fullDetail!.session.toolCallCount);
    expect(capped!.session.errorToolCallCount).toBe(fullDetail!.session.errorToolCallCount);
    expect(capped!.session.tokensIn).toBe(fullDetail!.session.tokensIn);
    expect(capped!.session.tokensOut).toBe(fullDetail!.session.tokensOut);
    expect(capped!.session.tokensReasoning).toBe(fullDetail!.session.tokensReasoning);
    expect(capped!.session.costUsd).toBe(fullDetail!.session.costUsd);
  });

  it('excludes dangling/incomplete tool calls from successCount and successRatePct', () => {
    const db = store.getRawDb();
    const fileRow = db
      .prepare('SELECT file_id AS fileId FROM sessions WHERE id = ?')
      .get('sess1') as { fileId: number };

    db.prepare(
      `INSERT INTO tool_calls (file_id, event_id, session_id, call_id, tool_name, started_at, ended_at, duration_ms, exit_status, is_error, is_retry)
       VALUES (?, NULL, 'sess1', 'dangling-1', 'shell', '2026-12-28T10:01:00.000Z', NULL, NULL, NULL, 0, 0)`,
    ).run(fileRow.fileId);

    const toolCalls = engine.query<ToolCallsMetric>('tool_calls', {}, { bypassCache: true }).value;
    expect(toolCalls.total).toBe(5);
    expect(toolCalls.successCount).toBe(2);
    expect(toolCalls.errorCount).toBe(2);
    expect(toolCalls.incompleteCount).toBe(1);
    expect(toolCalls.successRatePct).toBe(40);

    const shellRow = toolCalls.byTool.find((r) => r.toolName === 'shell')!;
    expect(shellRow.count).toBe(4);
    expect(shellRow.successCount).toBe(1);
    expect(shellRow.errorCount).toBe(2);
    expect(shellRow.incompleteCount).toBe(1);
    expect(shellRow.successRatePct).toBe(25);
  });

  it('listParseFailures returns only parse_status = failed rows (not warnings on parsed/fallback)', () => {
    const db = store.getRawDb();
    // Simulate a warning stored in parse_error on a parsed row
    db.prepare(
      "UPDATE files SET parse_error = 'minor warning' WHERE root_id = ? AND rel_path = 'history.jsonl'",
    ).run(rootId);

    const beforeFailure = engine.listParseFailures({ rootId });
    expect(beforeFailure.total).toBe(0);
    expect(beforeFailure.rows).toEqual([]);

    // Insert an actual failed row
    store.upsertFileMeta({
      rootId,
      relPath: 'broken.jsonl',
      absPath: path.join(CODEX_FIXTURE_DIR, 'broken.jsonl'),
      category: 'sessions',
      size: 42,
      mtimeMs: Date.now(),
      hash: 'deadbeef',
      parseStatus: 'failed',
      parseError: 'unexpected EOF',
      adapterId: 'codex',
      adapterVersion: '1.0.0',
      excerpt: null,
      updatedAt: new Date().toISOString(),
    });

    const failures = engine.listParseFailures({ rootId });
    expect(failures.total).toBe(1);
    expect(failures.rows[0]?.relPath).toBe('broken.jsonl');
    expect(failures.rows[0]?.parseStatus).toBe('failed');
    expect(failures.rows[0]?.parseError).toBe('unexpected EOF');
    expect(JSON.stringify(failures)).not.toContain(AUTH_SECRET);
  });

  it('handles empty database safely with zero division guards', () => {
    const emptyStore = new IndexStore(':memory:');
    try {
      const emptyEngine = new MetricsEngine(emptyStore);
      expect(emptyEngine.query<SessionDurationMetric>('session_duration').value).toEqual({
        count: 0,
        avgMs: 0,
        p50Ms: 0,
        p95Ms: 0,
        minMs: 0,
        maxMs: 0,
      });
      expect(emptyEngine.query<OutcomeRatesMetric>('outcome_rates').value.completedPct).toBe(0);
      expect(emptyEngine.query<ToolCallsMetric>('tool_calls').value.successRatePct).toBe(0);
      expect(
        emptyEngine.query<ErrorAndRetryRatesMetric>('error_and_retry_rates').value
          .retryAfterErrorRatePct,
      ).toBe(0);
      expect(
        emptyEngine.query<ArtifactsPerSessionMetric>('artifacts_per_session').value.avgPerSession,
      ).toBe(0);
      expect(emptyEngine.query<AdapterCoverage[]>('adapter_coverage').value).toEqual([]);
      expect(emptyEngine.listSessions().total).toBe(0);
      expect(emptyEngine.listParseFailures().total).toBe(0);
      expect(emptyEngine.listWorkspaces()).toEqual([]);
    } finally {
      emptyStore.close();
    }
  });

  it('strictly validates ISO-8601 filter dates and normalizes QueryFilters', () => {
    expect(normalizeFilterDate('2026-12-28', 'since')).toBe('2026-12-28T00:00:00.000Z');
    expect(normalizeFilterDate('2026-12-28', 'until')).toBe('2026-12-28T23:59:59.999Z');
    expect(normalizeFilterDate('2026-12-28T10:30:00+02:00', 'since')).toBe(
      '2026-12-28T08:30:00.000Z',
    );
    expect(normalizeFilterDate('2026-12-28T10:30:00.123456Z', 'until')).toBe(
      '2026-12-28T10:30:00.123Z',
    );

    for (const bad of ['1', 'foo 2026', '2026-02-31', '2026-12-28T25:00:00Z', '2026-12-28T10:00:00+25:00']) {
      expect(() => normalizeFilterDate(bad, 'since')).toThrow(/Invalid since ISO-8601/);
      expect(() => normalizeFilterDate(bad, 'until')).toThrow(/Invalid until ISO-8601/);
    }

    expect(
      normalizeFilters({
        providerId: '  codex  ',
        workspaceId: '   ',
        rootId: 1,
        since: '2026-12-28',
        until: '2026-12-29',
      }),
    ).toEqual({
      providerId: 'codex',
      rootId: 1,
      since: '2026-12-28T00:00:00.000Z',
      until: '2026-12-29T23:59:59.999Z',
    });

    expect(() => normalizeFilters({ rootId: 0 })).toThrow(/Invalid rootId/);
    expect(() => normalizeFilters({ rootId: -1 })).toThrow(/Invalid rootId/);
    expect(() => normalizeFilters({ rootId: 1.5 })).toThrow(/Invalid rootId/);
    expect(() => normalizeFilters({ since: '2026-12-29', until: '2026-12-28' })).toThrow(/since/);
  });

  it('keeps cached computedAt exact, recovers from corrupt snapshots, and guards pagination/detail limits', () => {
    const first = engine.query<OutcomeRatesMetric>('outcome_rates', { providerId: 'codex' });
    const cached = engine.query<OutcomeRatesMetric>('outcome_rates', { providerId: 'codex' });
    expect(cached.cached).toBe(true);
    expect(cached.computedAt).toBe(first.computedAt);

    // Corrupt snapshot JSON should fall through to recompute cleanly
    const db = store.getRawDb();
    db.prepare('UPDATE metric_snapshots SET value_json = ?').run('{not-valid-json');
    const recovered = engine.query<OutcomeRatesMetric>('outcome_rates', { providerId: 'codex' });
    expect(recovered.cached).toBe(false);
    expect(recovered.value).toEqual(first.value);

    // Oversized offset returns empty rows safely without SQLite overflow
    const hugeOffset = engine.listSessions({ offset: Number.MAX_SAFE_INTEGER + 100 });
    expect(hugeOffset.rows).toEqual([]);
    expect(hugeOffset.total).toBe(2);

    // getSessionDetail({ limit: 0 }) returns empty arrays with truncated = true
    const zeroDetail = engine.getSessionDetail('sess1', { limit: 0 });
    expect(zeroDetail).not.toBeNull();
    expect(zeroDetail!.events).toEqual([]);
    expect(zeroDetail!.toolCalls).toEqual([]);
    expect(zeroDetail!.usage).toEqual([]);
    expect(zeroDetail!.artifacts).toEqual([]);
    expect(zeroDetail!.totals.truncated).toBe(true);

    // listWorkspaces pagination & listParseFailures providerId filter
    expect(engine.listWorkspaces('codex', { limit: 1, offset: 0 })).toHaveLength(1);
    expect(engine.listWorkspaces('codex', { limit: 1, offset: 1 })).toHaveLength(1);
    expect(engine.listWorkspaces('codex', { limit: 1, offset: 2 })).toHaveLength(0);

    store.upsertFileMeta({
      rootId,
      relPath: 'broken-provider.jsonl',
      absPath: path.join(CODEX_FIXTURE_DIR, 'broken-provider.jsonl'),
      category: 'sessions',
      size: 10,
      mtimeMs: Date.now(),
      hash: 'bad1',
      parseStatus: 'failed',
      parseError: 'boom',
      adapterId: 'codex',
      adapterVersion: '1.0.0',
      excerpt: null,
      updatedAt: new Date().toISOString(),
    });
    expect(engine.listParseFailures({ providerId: 'codex' }).total).toBe(1);
    expect(engine.listParseFailures({ providerId: 'other' }).total).toBe(0);

    // Summary QueryOptions bypassCache
    const overview = engine.getOverviewSummary({}, { bypassCache: true });
    expect(overview.totalSessions).toBe(2);
    const evaluation = engine.getEvaluationSummary({}, { bypassCache: true });
    expect(evaluation.outcomeRates.total).toBe(2);
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
  });

  it('enforces exact integer remediation threshold, excludes skipped files, and aligns token/artifact date scoping', () => {
    const memStore = new IndexStore(':memory:');
    try {
      const memEngine = new MetricsEngine(memStore);
      memStore.upsertProvider({
        id: 'p',
        name: 'Provider',
        folderSignature: '.p',
        adapterVersion: '1.0.0',
      });
      const r = memStore.addRoot('/tmp/.p', 'p');
      const db = memStore.getRawDb();

      // 8995 parsed / 10000 total would round to 90.0% — must still need remediation!
      // Test with smaller exact ratio: 1799 / 2000 = 89.95% -> roundPct = 90, exact integer check = true
      const insertFile = db.prepare(
        `INSERT INTO files (root_id, rel_path, abs_path, category, size, mtime_ms, hash, parse_status, parse_error, adapter_id, adapter_version, excerpt, updated_at)
         VALUES (?, ?, ?, 'sessions', 10, ?, 'h', ?, NULL, 'p', '1.0.0', NULL, ?)`,
      );
      const dec10 = Date.parse('2026-12-10T12:00:00.000Z');
      const dec20 = Date.parse('2026-12-20T12:00:00.000Z');

      db.transaction(() => {
        for (let i = 0; i < 1799; i += 1) {
          insertFile.run(r.id, `p-${i}.jsonl`, `/tmp/.p/p-${i}.jsonl`, dec10, 'parsed', '2026-12-10T12:00:00.000Z');
        }
        for (let i = 0; i < 201; i += 1) {
          insertFile.run(r.id, `f-${i}.jsonl`, `/tmp/.p/f-${i}.jsonl`, dec10, 'fallback', '2026-12-10T12:00:00.000Z');
        }
        // Skipped file must be excluded from denominator
        insertFile.run(r.id, 's-0.jsonl', '/tmp/.p/s-0.jsonl', dec10, 'skipped', '2026-12-10T12:00:00.000Z');
      })();

      const cov = memEngine.query<AdapterCoverage[]>('adapter_coverage').value[0]!;
      expect(cov.totalFiles).toBe(2000);
      expect(cov.parsedFiles).toBe(1799);
      expect(cov.coveragePct).toBe(90);
      expect(cov.needsRemediation).toBe(true);

      // Token usage: session started Dec 10, usage timestamp Dec 20
      const fRow = db.prepare("SELECT id FROM files WHERE rel_path = 'p-0.jsonl'").get() as { id: number };
      const f2Row = db.prepare("SELECT id FROM files WHERE rel_path = 'p-1.jsonl'").get() as { id: number };
      db.prepare(
        `INSERT INTO sessions (id, file_id, root_id, provider_id, workspace_id, started_at, duration_ms, outcome)
         VALUES ('s-neg', ?, ?, 'p', NULL, '2026-12-10T10:00:00.000Z', -500, 'completed')`,
      ).run(fRow.id, r.id);
      db.prepare(
        `INSERT INTO usage (file_id, session_id, timestamp, model, tokens_in, tokens_cached_in, tokens_out, tokens_reasoning, cost_usd, cost_is_estimated)
         VALUES (?, 's-neg', '2026-12-20T10:00:00.000Z', 'gpt-5', 500, 0, 100, 0, NULL, 1)`,
      ).run(fRow.id);

      // Unlinked artifact with file mtime on Dec 20
      db.prepare('UPDATE files SET mtime_ms = ? WHERE id = ?').run(dec20, f2Row.id);
      db.prepare(
        `INSERT INTO artifacts (file_id, session_id, link_confidence, artifact_type, size)
         VALUES (?, NULL, 'unlinked', 'patch', 100)`,
      ).run(f2Row.id);

      // Negative duration must be excluded
      expect(memEngine.query<SessionDurationMetric>('session_duration').value.count).toBe(0);

      // Token usage filtered to Dec 20 matches totals, byModel, AND byDay consistently
      const u = memEngine.query<TokenUsageAndCostMetric>('token_usage_and_cost', {
        since: '2026-12-19',
        until: '2026-12-21',
      }).value;
      expect(u.totalIn).toBe(500);
      expect(u.unpricedUsageCount).toBe(1);
      expect(u.byModel[0]?.tokensIn).toBe(500);
      expect(u.byModel[0]?.unpricedUsageCount).toBe(1);
      expect(u.byDay[0]?.day).toBe('2026-12-20');
      expect(u.byDay[0]?.tokensIn).toBe(500);
      expect(u.byDay[0]?.unpricedUsageCount).toBe(1);

      // Unlinked artifact inside Dec 19..21 is included via f.mtime_ms
      const arts = memEngine.query<ArtifactsPerSessionMetric>('artifacts_per_session', {
        since: '2026-12-19',
        until: '2026-12-21',
      }).value;
      expect(arts.totalArtifacts).toBe(1);
      expect(arts.unlinkedArtifacts).toBe(1);

      // Chronological LAG ordering in error_and_retry_rates
      db.prepare(
        `INSERT INTO tool_calls (file_id, session_id, tool_name, started_at, ended_at, is_error, is_retry)
         VALUES (?, 's-neg', 'bash', '2026-12-10T10:02:00.000Z', '2026-12-10T10:02:01.000Z', 0, 1)`,
      ).run(fRow.id); // Inserted first (lower id), but happened AFTER error!
      db.prepare(
        `INSERT INTO tool_calls (file_id, session_id, tool_name, started_at, ended_at, is_error, is_retry)
         VALUES (?, 's-neg', 'bash', '2026-12-10T10:01:00.000Z', '2026-12-10T10:01:01.000Z', 1, 0)`,
      ).run(fRow.id); // Inserted second (higher id), but happened FIRST!

      const errRetry = memEngine.query<ErrorAndRetryRatesMetric>('error_and_retry_rates').value;
      expect(errRetry.retryAfterErrorRatePct).toBe(100);
    } finally {
      memStore.close();
    }
  });
});
