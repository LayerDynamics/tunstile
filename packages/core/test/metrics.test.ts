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
        successRatePct: 33.3,
        avgDurationMs: 700,
      },
      {
        toolName: 'apply_patch',
        count: 1,
        successCount: 1,
        errorCount: 0,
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
    expect(typeof detail!.usage[0]?.costIsEstimated).toBe('boolean');
    expect(detail!.events.length).toBeGreaterThan(0);
    expect(JSON.stringify(detail)).not.toContain(AUTH_SECRET);

    expect(engine.getSessionDetail('missing-session')).toBeNull();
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
});
