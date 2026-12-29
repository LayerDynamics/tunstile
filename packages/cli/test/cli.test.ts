import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { METRIC_NAMES } from '@turnstile/core';
import { runCli, resolveDesktopLaunch } from '../src/cli.js';
import { formatBytes, formatDiscovery, formatDurationMs, formatTable } from '../src/format.js';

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
      const parsed = JSON.parse(line) as { type?: string; providerId?: string };
      expect(parsed.type).toBe('scan_report');
      expect(parsed.providerId).toBe('codex');
    }
  });

  it('operates read-only without creating DB for status, metrics, export, and purge when DB is absent', async () => {
    const dataDir = process.env.TURNSTILE_DATA_DIR!;
    const dbPath = path.join(dataDir, 'turnstile.db');

    const capStatus = createCapturedIo();
    expect(await runCli(['status', '--json'], capStatus.io)).toBe(0);
    expect(fs.existsSync(dbPath)).toBe(false);
    expect(fs.existsSync(dataDir)).toBe(false);

    const capMetric = createCapturedIo();
    expect(await runCli(['metrics', 'outcome_rates', '--json'], capMetric.io)).toBe(0);
    expect(fs.existsSync(dbPath)).toBe(false);

    const capExport = createCapturedIo();
    expect(await runCli(['export', '--format', 'json'], capExport.io)).toBe(0);
    expect(fs.existsSync(dbPath)).toBe(false);

    const capPurgeRoot = createCapturedIo();
    expect(await runCli(['purge', '--root', '1', '--yes'], capPurgeRoot.io)).toBe(1);
    expect(fs.existsSync(dbPath)).toBe(false);

    const capPurgeAll = createCapturedIo();
    expect(await runCli(['purge', '--yes'], capPurgeAll.io)).toBe(0);
    expect(capPurgeAll.stdout).toContain('No index database found');
    expect(fs.existsSync(dbPath)).toBe(false);
  });

  it('rejects invalid dates, leading-zero root IDs, non-directory scans, and symlink/empty export --out', async () => {
    for (const badDate of ['1', 'foo 2026', '2026-02-31', '2026-12-28T25:00:00Z']) {
      const cap = createCapturedIo();
      expect(await runCli(['metrics', 'outcome_rates', '--since', badDate], cap.io)).toBe(2);
    }

    const capLeadingZero = createCapturedIo();
    expect(await runCli(['purge', '--root', '01', '--yes'], capLeadingZero.io)).toBe(2);

    const singleFile = path.join(tempDir, 'plain.txt');
    fs.writeFileSync(singleFile, 'hi', 'utf8');
    const capFile = createCapturedIo();
    expect(await runCli(['scan', singleFile], capFile.io)).toBe(1);

    const capEmptyOut = createCapturedIo();
    expect(await runCli(['export', '--format', 'json', '--out', '   '], capEmptyOut.io)).toBe(2);

    const realTarget = path.join(tempDir, 'target.txt');
    const symlinkPath = path.join(tempDir, 'link.json');
    fs.writeFileSync(realTarget, 'do-not-overwrite', 'utf8');
    fs.symlinkSync(realTarget, symlinkPath);
    const capSymlink = createCapturedIo();
    expect(await runCli(['export', '--format', 'json', '--out', symlinkPath], capSymlink.io)).toBe(1);
    expect(fs.readFileSync(realTarget, 'utf8')).toBe('do-not-overwrite');

    const capDir = createCapturedIo();
    expect(await runCli(['export', '--format', 'json', '--out', tempDir], capDir.io)).toBe(1);
  });

  it('supports unified JSON single-metric export, CSV --view byDay, nested root dedup, and 0-root --discover --watch exit 1', async () => {
    await runCli(['scan', FIXTURE_DIR], createCapturedIo().io);

    const capJsonSingle = createCapturedIo();
    expect(await runCli(['export', '--format', 'json', '--metric', 'outcome_rates'], capJsonSingle.io)).toBe(0);
    const singleParsed = JSON.parse(capJsonSingle.stdout) as { metrics: Record<string, unknown> };
    expect(Object.keys(singleParsed.metrics)).toEqual(['outcome_rates']);

    const capByDay = createCapturedIo();
    expect(
      await runCli(
        ['export', '--format', 'csv', '--metric', 'token_usage_and_cost', '--view', 'byDay'],
        capByDay.io,
      ),
    ).toBe(0);
    expect(capByDay.stdout).toContain('day,tokensIn,tokensOut,costUsd,unpricedUsageCount\r\n');

    const capBadView = createCapturedIo();
    expect(
      await runCli(
        ['export', '--format', 'csv', '--metric', 'token_usage_and_cost', '--view', 'invalid'],
        capBadView.io,
      ),
    ).toBe(2);

    const emptyParent = path.join(tempDir, 'empty-parent');
    fs.mkdirSync(emptyParent, { recursive: true });
    const capZeroWatch = createCapturedIo();
    expect(await runCli(['scan', emptyParent, '--discover', '--watch', '--json'], capZeroWatch.io)).toBe(1);
    expect(capZeroWatch.stdout).toBe('');
    expect(capZeroWatch.stderr).toContain('No roots available to watch');

    const nestedSub = path.join(FIXTURE_DIR, 'sessions');
    const capNested = createCapturedIo();
    expect(await runCli(['scan', FIXTURE_DIR, nestedSub, '--json'], capNested.io)).toBe(0);
    expect(capNested.stderr).toContain('Skipping nested root');
    expect(JSON.parse(capNested.stdout) as unknown[]).toHaveLength(1);
  });

  it('formats boundary values, sanitizes ANSI/controls, and resolves cross-platform desktop launch paths', () => {
    expect(formatBytes(1023.6)).toBe('1.0 KB');
    expect(formatDurationMs(999.6)).toBe('1.00s');
    expect(formatDurationMs(59999.9)).toBe('1.0m');
    expect(formatDurationMs(-5000)).toBe('-5.00s');

    expect(formatTable([], [])).toBe('');
    const sanitized = formatTable(['Name'], [['\x1B[31mred\x1B[0m\r\n\tcell']]);
    expect(sanitized).not.toContain('\x1B');
    expect(sanitized).not.toContain('\r');
    expect(sanitized).not.toContain('\t');
    expect(sanitized).toContain('red   cell');

    const discEmptyAdded = formatDiscovery('/tmp', ['/tmp/.codex'], []);
    expect(discEmptyAdded).toContain('0 newly registered');

    const winTarget = resolveDesktopLaunch('win32', (p) => p.endsWith('Turnstile.exe'));
    expect(winTarget?.command).toMatch(/Turnstile\.exe$/);
    const linuxTarget = resolveDesktopLaunch('linux', (p) => p.endsWith('linux-unpacked/turnstile'));
    expect(linuxTarget?.command).toMatch(/linux-unpacked\/turnstile$/);
  });
});
