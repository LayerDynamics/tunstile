import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { METRIC_NAMES } from '@turnstile/core';
import { runCli } from '../src/cli.js';
import { formatBytes } from '../src/format.js';

const mockHideDesktop = vi.hoisted(() => ({ value: false }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    existsSync: (targetPath: import('node:fs').PathLike) => {
      if (mockHideDesktop.value) {
        const text = String(targetPath);
        if (
          text.includes('Turnstile.app') ||
          /[\\/]desktop[\\/](package\.json|dist(?:-electron)?[\\/]main[\\/]index\.js)$/.test(text)
        ) {
          return false;
        }
      }
      return actual.existsSync(targetPath);
    },
  };
});

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.resolve(THIS_DIR, '../../../fixtures/codex-sample');

interface CapturedIo {
  stdout: string;
  stderr: string;
  io: {
    stdout: (chunk: string) => void;
    stderr: (chunk: string) => void;
  };
}

function createCapturedIo(): CapturedIo {
  const captured: CapturedIo = {
    stdout: '',
    stderr: '',
    io: {
      stdout: (chunk: string) => {
        captured.stdout += chunk;
      },
      stderr: (chunk: string) => {
        captured.stderr += chunk;
      },
    },
  };
  return captured;
}

describe('@turnstile/cli', () => {
  let tempDir: string;
  let prevDataDir: string | undefined;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnstile-cli-test-'));
    prevDataDir = process.env.TURNSTILE_DATA_DIR;
    process.env.TURNSTILE_DATA_DIR = path.join(tempDir, 'data');
  });

  afterEach(() => {
    if (prevDataDir === undefined) {
      delete process.env.TURNSTILE_DATA_DIR;
    } else {
      process.env.TURNSTILE_DATA_DIR = prevDataDir;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('scans a root with --json and supports --full rescan', async () => {
    const cap1 = createCapturedIo();
    const code1 = await runCli(['scan', FIXTURE_DIR, '--json'], cap1.io);
    expect(code1).toBe(0);
    expect(cap1.stderr).toBe('');

    const reports1 = JSON.parse(cap1.stdout) as Array<{
      rootId: number;
      providerId: string;
      status: string;
      filesSeen: number;
      filesParsed: number;
      filesFallback: number;
      filesSkipped: number;
    }>;
    expect(reports1).toHaveLength(1);
    expect(reports1[0]?.providerId).toBe('codex');
    expect(reports1[0]?.status).toBe('completed');
    expect(reports1[0]?.filesSeen).toBe(8);
    expect(reports1[0]?.filesParsed).toBe(7);
    expect(reports1[0]?.filesFallback).toBe(1);

    const cap2 = createCapturedIo();
    const code2 = await runCli(['scan', FIXTURE_DIR, '--full', '--json'], cap2.io);
    expect(code2).toBe(0);
    const reports2 = JSON.parse(cap2.stdout) as Array<{
      filesSkipped: number;
      filesParsed: number;
    }>;
    expect(reports2[0]?.filesSkipped).toBe(0);
    expect(reports2[0]?.filesParsed).toBe(7);
  });

  it('scans human-readable and returns exit code 1 for nonexistent path', async () => {
    const capOk = createCapturedIo();
    const okCode = await runCli(['scan', FIXTURE_DIR], capOk.io);
    expect(okCode).toBe(0);
    expect(capOk.stdout).toContain('codex');
    expect(capOk.stdout).toContain('completed');

    const capErr = createCapturedIo();
    const errCode = await runCli(['scan', path.join(tempDir, 'does-not-exist')], capErr.io);
    expect(errCode).toBe(1);
    expect(capErr.stderr.length).toBeGreaterThan(0);
  });

  it('discovers nested .codex roots without and with --add, and supports scan --discover', async () => {
    const workspace = path.join(tempDir, 'projects');
    const nestedCodex = path.join(workspace, 'repo-a', '.codex');
    fs.mkdirSync(nestedCodex, { recursive: true });
    fs.writeFileSync(path.join(nestedCodex, 'config.toml'), 'model = "gpt-5"\n', 'utf8');

    const capDiscover = createCapturedIo();
    const codeDiscover = await runCli(['discover', workspace, '--json'], capDiscover.io);
    expect(codeDiscover).toBe(0);
    const discovered = JSON.parse(capDiscover.stdout) as { roots: string[]; added?: unknown[] };
    expect(discovered.roots).toEqual([fs.realpathSync(nestedCodex)]);
    expect(discovered.added).toBeUndefined();

    const statusBefore = createCapturedIo();
    await runCli(['status', '--json'], statusBefore.io);
    expect((JSON.parse(statusBefore.stdout) as { roots: unknown[] }).roots).toHaveLength(0);

    const capAdd = createCapturedIo();
    const codeAdd = await runCli(['discover', workspace, '--add', '--json'], capAdd.io);
    expect(codeAdd).toBe(0);
    const addedPayload = JSON.parse(capAdd.stdout) as {
      roots: string[];
      added: Array<{ id: number; path: string; providerId: string }>;
    };
    expect(addedPayload.added).toHaveLength(1);
    expect(addedPayload.added[0]?.providerId).toBe('codex');

    const capScanDiscover = createCapturedIo();
    const codeScanDiscover = await runCli(
      ['scan', workspace, '--discover', '--json'],
      capScanDiscover.io,
    );
    expect(codeScanDiscover).toBe(0);
    const scanReports = JSON.parse(capScanDiscover.stdout) as Array<{
      providerId: string;
      filesSeen: number;
    }>;
    expect(scanReports).toHaveLength(1);
    expect(scanReports[0]?.filesSeen).toBe(1);
  });

  it('prints status in JSON and human-readable forms', async () => {
    await runCli(['scan', FIXTURE_DIR], createCapturedIo().io);

    const capJson = createCapturedIo();
    const codeJson = await runCli(['status', '--json'], capJson.io);
    expect(codeJson).toBe(0);
    const parsed = JSON.parse(capJson.stdout) as {
      roots: Array<{ providerId: string }>;
      coverage: Array<{ providerId: string; totalFiles: number }>;
      filesByCategory: Array<{ category: string; fileCount: number }>;
      recentScans: unknown[];
    };
    expect(parsed.roots).toHaveLength(1);
    expect(parsed.coverage[0]?.providerId).toBe('codex');
    expect(parsed.coverage[0]?.totalFiles).toBe(8);
    expect(parsed.filesByCategory.length).toBeGreaterThan(0);
    expect(parsed.recentScans.length).toBeGreaterThan(0);

    const capText = createCapturedIo();
    const codeText = await runCli(['status'], capText.io);
    expect(codeText).toBe(0);
    expect(capText.stdout).toContain('Roots');
    expect(capText.stdout).toContain('codex');
  });

  it('queries metrics tool_calls --json and rejects unknown metric with exit code 2', async () => {
    await runCli(['scan', FIXTURE_DIR], createCapturedIo().io);

    const capMetric = createCapturedIo();
    const codeMetric = await runCli(['metrics', 'tool_calls', '--json'], capMetric.io);
    expect(codeMetric).toBe(0);
    const payload = JSON.parse(capMetric.stdout) as {
      metric: string;
      value: { total: number; byTool: Array<{ toolName: string; count: number }> };
    };
    expect(payload.metric).toBe('tool_calls');
    expect(payload.value.total).toBeGreaterThan(0);

    const capBad = createCapturedIo();
    const codeBad = await runCli(['metrics', 'nonexistent_metric'], capBad.io);
    expect(codeBad).toBe(2);
    expect(capBad.stderr).toContain('nonexistent_metric');

    const capBadDate = createCapturedIo();
    const codeBadDate = await runCli(
      ['metrics', 'tool_calls', '--since', 'not-a-date'],
      capBadDate.io,
    );
    expect(codeBadDate).toBe(2);
  });

  it('exports CSV and JSON metrics and returns exit code 2 when csv lacks --metric', async () => {
    await runCli(['scan', FIXTURE_DIR], createCapturedIo().io);

    const capCsv = createCapturedIo();
    const codeCsv = await runCli(
      ['export', '--format', 'csv', '--metric', 'files_by_category'],
      capCsv.io,
    );
    expect(codeCsv).toBe(0);
    expect(capCsv.stdout).toContain('category,fileCount,totalBytes\r\n');
    expect(capCsv.stdout).toContain('sessions,');

    const outFile = path.join(tempDir, 'out', 'metrics.json');
    const capJsonOut = createCapturedIo();
    const codeJsonOut = await runCli(['export', '--format', 'json', '--out', outFile], capJsonOut.io);
    expect(codeJsonOut).toBe(0);
    const exported = JSON.parse(fs.readFileSync(outFile, 'utf8')) as {
      schemaVersion: string;
      metrics: Record<string, unknown>;
    };
    expect(exported.schemaVersion).toBe('1');
    expect(Object.keys(exported.metrics)).toHaveLength(10);

    const capMissingMetric = createCapturedIo();
    const codeMissingMetric = await runCli(['export', '--format', 'csv'], capMissingMetric.io);
    expect(codeMissingMetric).toBe(2);
    expect(capMissingMetric.stderr).toContain('--metric');

    const capBadFormat = createCapturedIo();
    const codeBadFormat = await runCli(['export', '--format', 'yaml'], capBadFormat.io);
    expect(codeBadFormat).toBe(2);
  });

  it('refuses purge without --yes (exit 2) and supports purge --root and purge --yes', async () => {
    const secondRoot = path.join(tempDir, 'extra-codex');
    fs.mkdirSync(secondRoot, { recursive: true });
    fs.writeFileSync(path.join(secondRoot, 'config.toml'), 'model = "gpt-5"\n', 'utf8');

    await runCli(['scan', FIXTURE_DIR, secondRoot], createCapturedIo().io);

    const capRefuse = createCapturedIo();
    const codeRefuse = await runCli(['purge'], capRefuse.io);
    expect(codeRefuse).toBe(2);
    expect(capRefuse.stderr).toContain('--yes');

    const statusBefore = createCapturedIo();
    await runCli(['status', '--json'], statusBefore.io);
    const rootsBefore = (JSON.parse(statusBefore.stdout) as { roots: Array<{ id: number }> }).roots;
    expect(rootsBefore).toHaveLength(2);

    const firstRootId = rootsBefore[0]?.id;
    const capPurgeOne = createCapturedIo();
    const codePurgeOne = await runCli(
      ['purge', '--root', String(firstRootId), '--yes'],
      capPurgeOne.io,
    );
    expect(codePurgeOne).toBe(0);

    const statusMid = createCapturedIo();
    await runCli(['status', '--json'], statusMid.io);
    const rootsMid = (JSON.parse(statusMid.stdout) as { roots: Array<{ id: number }> }).roots;
    expect(rootsMid).toHaveLength(1);

    const capPurgeAll = createCapturedIo();
    const codePurgeAll = await runCli(['purge', '--yes'], capPurgeAll.io);
    expect(codePurgeAll).toBe(0);

    const statusAfter = createCapturedIo();
    await runCli(['status', '--json'], statusAfter.io);
    const rootsAfter = (JSON.parse(statusAfter.stdout) as { roots: unknown[] }).roots;
    expect(rootsAfter).toHaveLength(0);
  });

  it('handles ui when desktop is not built and handles invalid args / help', async () => {
    mockHideDesktop.value = true;
    const capUi = createCapturedIo();
    let codeUi: number;
    try {
      codeUi = await runCli(['ui'], capUi.io);
    } finally {
      mockHideDesktop.value = false;
    }
    expect(codeUi).toBe(1);
    expect(capUi.stderr.length).toBeGreaterThan(0);

    const capUnknown = createCapturedIo();
    const codeUnknown = await runCli(['not-a-command'], capUnknown.io);
    expect(codeUnknown).toBe(2);

    const capHelp = createCapturedIo();
    const codeHelp = await runCli(['--help'], capHelp.io);
    expect(codeHelp).toBe(0);
    expect(capHelp.stdout).toContain('turnstile');

    const capMissingArg = createCapturedIo();
    const codeMissingArg = await runCli(['metrics'], capMissingArg.io);
    expect(codeMissingArg).toBe(2);
    expect(capMissingArg.stderr).toContain('missing required argument');

    const capBadOpt = createCapturedIo();
    const codeBadOpt = await runCli(['scan', '--bogus'], capBadOpt.io);
    expect(codeBadOpt).toBe(2);
    expect(capBadOpt.stderr).toContain('--bogus');
  });

  it('formats all 10 metrics in human-readable mode and validates purge --root edge cases', async () => {
    await runCli(['scan', FIXTURE_DIR], createCapturedIo().io);

    for (const metricName of METRIC_NAMES) {
      const cap = createCapturedIo();
      const code = await runCli(['metrics', metricName], cap.io);
      expect(code).toBe(0);
      expect(cap.stdout).toContain(`Metric: ${metricName}`);
    }

    const capFiltered = createCapturedIo();
    const codeFiltered = await runCli(
      [
        'metrics',
        'outcome_rates',
        '--provider',
        'codex',
        '--since',
        '2026-01-01T00:00:00Z',
        '--until',
        '2027-01-01T00:00:00Z',
        '--json',
      ],
      capFiltered.io,
    );
    expect(codeFiltered).toBe(0);

    const capBadRange = createCapturedIo();
    const codeBadRange = await runCli(
      [
        'metrics',
        'outcome_rates',
        '--since',
        '2027-01-01T00:00:00Z',
        '--until',
        '2026-01-01T00:00:00Z',
      ],
      capBadRange.io,
    );
    expect(codeBadRange).toBe(2);

    const capBadRootId = createCapturedIo();
    expect(await runCli(['purge', '--root', 'abc', '--yes'], capBadRootId.io)).toBe(2);

    const capMissingRootId = createCapturedIo();
    expect(await runCli(['purge', '--root', '999', '--yes'], capMissingRootId.io)).toBe(1);
  });

  it('runs scan --watch and shuts down cleanly on SIGTERM', async () => {
    const watchRoot = path.join(tempDir, 'watch-codex');
    fs.mkdirSync(watchRoot, { recursive: true });
    fs.writeFileSync(path.join(watchRoot, 'config.toml'), 'model = "gpt-5"\n', 'utf8');

    const beforeListeners = new Set(process.listeners('SIGTERM'));
    const cap = createCapturedIo();
    const watchPromise = runCli(['scan', watchRoot, '--watch'], cap.io);

    const deadline = Date.now() + 3000;
    let addedListener: ((...args: unknown[]) => void) | undefined;
    while (Date.now() < deadline) {
      addedListener = process
        .listeners('SIGTERM')
        .find((fn) => !beforeListeners.has(fn)) as ((...args: unknown[]) => void) | undefined;
      if (addedListener && cap.stdout.includes('codex')) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    expect(addedListener).toBeDefined();
    addedListener?.('SIGTERM');

    const exitCode = await watchPromise;
    expect(exitCode).toBe(0);
    expect(cap.stderr).toBe('');
    expect(cap.stdout).toContain('codex');
    expect(process.listeners('SIGTERM').filter((fn) => !beforeListeners.has(fn))).toHaveLength(0);
  });

  it('guards formatBytes against non-finite numbers and writes export --out with 0o600 mode', async () => {
    expect(formatBytes(Number.NaN)).toBe('0 B');
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe('0 B');
    expect(formatBytes(Number.NEGATIVE_INFINITY)).toBe('0 B');

    await runCli(['scan', FIXTURE_DIR], createCapturedIo().io);
    const outFile = path.join(tempDir, 'secure-export.json');
    fs.writeFileSync(outFile, 'stale', { encoding: 'utf8', mode: 0o644 });
    fs.chmodSync(outFile, 0o644);
    const cap = createCapturedIo();
    const code = await runCli(['export', '--format', 'json', '--out', outFile], cap.io);
    expect(code).toBe(0);
    const mode = fs.statSync(outFile).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('emits valid NDJSON lines for scan --watch --json', async () => {
    const beforeListeners = new Set(process.listeners('SIGTERM'));
    const cap = createCapturedIo();
    const watchPromise = runCli(['scan', FIXTURE_DIR, '--watch', '--json'], cap.io);

    const deadline = Date.now() + 5000;
    let addedListener: ((...args: unknown[]) => void) | undefined;
    while (Date.now() < deadline) {
      addedListener = process
        .listeners('SIGTERM')
        .find((fn) => !beforeListeners.has(fn)) as ((...args: unknown[]) => void) | undefined;
      if (addedListener && cap.stdout.includes('\n')) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    addedListener?.('SIGTERM');
    const exitCode = await watchPromise;
    expect(exitCode).toBe(0);
    const lines = cap.stdout.trim().split('\n').filter((l) => l.length > 0);
    expect(lines.length).toBeGreaterThanOrEqual(1);
    for (const line of lines) {
      const parsed = JSON.parse(line) as { providerId?: string };
      expect(parsed.providerId).toBe('codex');
    }
  });
});
