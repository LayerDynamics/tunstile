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
  exportMetricsCsv,
  exportMetricsJson,
} from '../src/index.js';

const CODEX_FIXTURE_DIR = path.resolve(import.meta.dirname, '../../../fixtures/codex-sample');
const AUTH_SECRET = 'sk-live-SUPERSECRET999999999999';

function parseRfc4180(csv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;

  while (i < csv.length) {
    const ch = csv[i];
    if (inQuotes) {
      if (ch === '"') {
        if (csv[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      i += 1;
      continue;
    }
    if (ch === ',') {
      row.push(field);
      field = '';
      i += 1;
      continue;
    }
    if (ch === '\r' && csv[i + 1] === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += 2;
      continue;
    }
    if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += 1;
      continue;
    }
    field += ch;
    i += 1;
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

describe('exporter', () => {
  let tmpDir: string;
  let store: IndexStore;
  let engine: MetricsEngine;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnstile-export-'));
    store = new IndexStore(path.join(tmpDir, 'index.sqlite'));
    const registry = new AdapterRegistry(new GenericAdapter());
    registry.register(new CodexAdapter());
    const scanner = new ScanOrchestrator(store, registry);
    await scanner.scanRoot(CODEX_FIXTURE_DIR);
    engine = new MetricsEngine(store);
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('exports valid JSON containing all 10 metrics without leaking auth secrets', () => {
    const json = exportMetricsJson(engine, { providerId: 'codex' });
    expect(json).not.toContain(AUTH_SECRET);

    const parsed = JSON.parse(json) as {
      schemaVersion: string;
      exportedAt: string;
      filters: Record<string, unknown>;
      metrics: Record<string, unknown>;
    };

    expect(parsed.schemaVersion).toBe('1');
    expect(typeof parsed.exportedAt).toBe('string');
    expect(parsed.filters).toEqual({ providerId: 'codex' });

    for (const metricName of METRIC_NAMES) {
      expect(parsed.metrics).toHaveProperty(metricName);
    }
    expect((parsed.metrics.token_usage_and_cost as { totalIn: number }).totalIn).toBe(14000);
    expect(
      (parsed.metrics.adapter_coverage as Array<{ coveragePct: number }>)[0]?.coveragePct,
    ).toBe(87.5);
  });

  it('exports valid RFC-4180 CSV for every metric', () => {
    for (const metricName of METRIC_NAMES) {
      const csv = exportMetricsCsv(engine, metricName);
      expect(csv).not.toContain(AUTH_SECRET);
      expect(csv).toContain('\r\n');
      const rows = parseRfc4180(csv);
      expect(rows.length).toBeGreaterThanOrEqual(2);
      const headerLen = rows[0]!.length;
      for (const row of rows) {
        expect(row).toHaveLength(headerLen);
      }
    }
  });

  it('properly quotes and escapes commas, double quotes, and newlines in RFC-4180 CSV', () => {
    const trickyPath = '/repos/my, "quoted"\nproject';
    const trickyTool = 'tool,"v1"\nalpha';
    const db = store.getRawDb();

    db.prepare('INSERT INTO workspaces (id, path, provider_id) VALUES (?, ?, ?)').run(
      'ws-tricky',
      trickyPath,
      'codex',
    );
    const rootId = store.listRoots()[0]!.id;
    const fileId = store.upsertFileMeta({
      rootId,
      relPath: 'sessions/tricky.jsonl',
      absPath: path.join(tmpDir, 'tricky.jsonl'),
      category: 'sessions',
      size: 10,
      mtimeMs: Date.now(),
      hash: 'abc123',
      parseStatus: 'parsed',
      parseError: null,
      adapterId: 'codex',
      adapterVersion: '1.0.0',
      excerpt: null,
      updatedAt: new Date().toISOString(),
    });
    db.prepare(
      `INSERT INTO sessions (id, file_id, root_id, provider_id, workspace_id, started_at, outcome)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('sess-tricky', fileId, rootId, 'codex', 'ws-tricky', '2026-12-28T12:00:00.000Z', 'completed');
    db.prepare(
      `INSERT INTO tool_calls (file_id, session_id, tool_name, is_error, is_retry)
       VALUES (?, ?, ?, 0, 0)`,
    ).run(fileId, 'sess-tricky', trickyTool);

    const wsCsv = exportMetricsCsv(engine, 'activity_per_workspace');
    expect(wsCsv).toContain('"/repos/my, ""quoted""\nproject"');
    const wsRows = parseRfc4180(wsCsv);
    expect(wsRows.some((r) => r[1] === trickyPath)).toBe(true);

    const toolCsv = exportMetricsCsv(engine, 'tool_calls');
    expect(toolCsv).toContain('"tool,""v1""\nalpha"');
    const toolRows = parseRfc4180(toolCsv);
    expect(toolRows.some((r) => r[0] === trickyTool)).toBe(true);
  });

  it('properly quotes standalone carriage returns (\\r) in RFC-4180 CSV', () => {
    const crPath = '/repos/line1\rline2';
    const db = store.getRawDb();
    db.prepare('INSERT INTO workspaces (id, path, provider_id) VALUES (?, ?, ?)').run(
      'ws-cr',
      crPath,
      'codex',
    );
    const rootId = store.listRoots()[0]!.id;
    const fileId = store.upsertFileMeta({
      rootId,
      relPath: 'sessions/cr.jsonl',
      absPath: path.join(tmpDir, 'cr.jsonl'),
      category: 'sessions',
      size: 10,
      mtimeMs: Date.now(),
      hash: 'def456',
      parseStatus: 'parsed',
      parseError: null,
      adapterId: 'codex',
      adapterVersion: '1.0.0',
      excerpt: null,
      updatedAt: new Date().toISOString(),
    });
    db.prepare(
      `INSERT INTO sessions (id, file_id, root_id, provider_id, workspace_id, started_at, outcome)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('sess-cr', fileId, rootId, 'codex', 'ws-cr', '2026-12-28T13:00:00.000Z', 'completed');

    const wsCsv = exportMetricsCsv(engine, 'activity_per_workspace');
    expect(wsCsv).toContain(`"${crPath}"`);
    const wsRows = parseRfc4180(wsCsv);
    expect(wsRows.some((r) => r[1] === crPath)).toBe(true);
  });
});
