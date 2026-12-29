import { spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command, CommanderError } from 'commander';
import {
  createDefaultRegistry,
  discoverAgentRoots,
  exportMetricsCsv,
  exportMetricsJson,
  getDefaultDbPath,
  IndexStore,
  METRIC_NAMES,
  MetricsEngine,
  normalizeFilterDate,
  normalizeFilters,
  RootWatcher,
  ScanOrchestrator,
  type AdapterCoverageMetric,
  type FilesByCategoryMetric,
  type MetricName,
  type OutcomeRatesMetric,
  type QueryFilters,
  type ScanReport,
  type SourceRootRecord,
} from '@turnstile/core';
import {
  formatDiscovery,
  formatMetricResult,
  formatScanReports,
  formatStatus,
  sanitizeTerminalCell,
} from './format.js';

export type OutputWriter = ((chunk: string) => void) | { write: (chunk: string) => unknown };

export interface CliIo {
  stdout?: OutputWriter;
  stderr?: OutputWriter;
}

class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
  ) {
    super(message);
    this.name = 'CliError';
  }
}

interface FilterOptions {
  provider?: string;
  workspace?: string;
  since?: string;
  until?: string;
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

function readCliVersion(): string {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(THIS_DIR, '../package.json'), 'utf8'),
    ) as { version?: string };
    return typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function toWriter(target: OutputWriter | undefined, fallback: NodeJS.WriteStream): (s: string) => void {
  if (!target) {
    return (chunk: string) => {
      fallback.write(chunk);
    };
  }
  if (typeof target === 'function') {
    return target;
  }
  return (chunk: string) => {
    target.write(chunk);
  };
}

function isValidMetricName(name: string): name is MetricName {
  return (METRIC_NAMES as readonly string[]).includes(name);
}

function buildQueryFilters(opts: FilterOptions): QueryFilters {
  const raw: QueryFilters = {};
  if (opts.provider !== undefined) {
    raw.providerId = opts.provider;
  }
  if (opts.workspace !== undefined) {
    raw.workspaceId = opts.workspace;
  }
  try {
    if (opts.since !== undefined) {
      raw.since = normalizeFilterDate(opts.since, 'since');
    }
    if (opts.until !== undefined) {
      raw.until = normalizeFilterDate(opts.until, 'until');
    }
    return normalizeFilters(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CliError(message, 2);
  }
}

async function withStore<T>(
  fn: (store: IndexStore, dbPath: string) => Promise<T> | T,
): Promise<T> {
  const dbPath = getDefaultDbPath();
  const store = new IndexStore(dbPath);
  try {
    return await fn(store, dbPath);
  } finally {
    store.close();
  }
}

async function withReadOnlyOrEmptyStore<T>(
  fn: (store: IndexStore, dbPath: string, exists: boolean) => Promise<T> | T,
): Promise<T> {
  const dbPath = getDefaultDbPath();
  if (!fs.existsSync(dbPath)) {
    const emptyStore = new IndexStore(':memory:');
    try {
      return await fn(emptyStore, dbPath, false);
    } finally {
      emptyStore.close();
    }
  }
  const store = new IndexStore(dbPath, { readonly: true });
  try {
    return await fn(store, dbPath, true);
  } finally {
    store.close();
  }
}

function normalizeExistingPath(resolved: string): string {
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

async function ensureExistingDirOrPath(targetPath: string, requireDirectory = false): Promise<string> {
  const resolved = path.resolve(targetPath);
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(resolved);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new CliError(`Path not accessible: ${resolved} (${msg})`, 1);
  }
  if (requireDirectory && !stat.isDirectory()) {
    throw new CliError(`Path is not a directory: ${resolved}`, 1);
  }
  return normalizeExistingPath(resolved);
}

function isNestedUnder(childPath: string, parentPath: string): boolean {
  const normalizedParent = parentPath.endsWith(path.sep) ? parentPath : `${parentPath}${path.sep}`;
  return childPath.startsWith(normalizedParent);
}

function deduplicateNestedRoots(roots: string[], writeErr: (s: string) => void): string[] {
  const sorted = [...roots].sort((a, b) => a.length - b.length);
  const kept: string[] = [];
  for (const candidate of sorted) {
    const covering = kept.find((parent) => candidate === parent || isNestedUnder(candidate, parent));
    if (covering !== undefined) {
      if (candidate !== covering) {
        writeErr(
          `Skipping nested root ${sanitizeTerminalCell(candidate)} (covered by ${sanitizeTerminalCell(covering)}).\n`,
        );
      }
      continue;
    }
    kept.push(candidate);
  }
  return kept;
}

function writeFileAtomicallyNoFollow(rawOutPath: string, content: string): string {
  if (rawOutPath.trim().length === 0) {
    throw new CliError('Invalid --out path: path must not be empty.', 2);
  }
  const outPath = path.resolve(rawOutPath);

  try {
    const stat = fs.lstatSync(outPath);
    if (stat.isSymbolicLink()) {
      throw new CliError(`Refusing to overwrite symlink export target: ${outPath}`, 1);
    }
    if (stat.isDirectory()) {
      throw new CliError(`Export target path is a directory: ${outPath}`, 1);
    }
  } catch (err) {
    if (err instanceof CliError) {
      throw err;
    }
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      const msg = err instanceof Error ? err.message : String(err);
      throw new CliError(`Cannot access export target ${outPath}: ${msg}`, 1);
    }
  }

  const parentDir = path.dirname(outPath);
  if (!fs.existsSync(parentDir)) {
    fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  }

  const tmpName = `.turnstile-export-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(parentDir, tmpName);
  const flags =
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    fs.constants.O_WRONLY |
    (fs.constants.O_NOFOLLOW ?? 0);

  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, flags, 0o600);
    fs.writeFileSync(fd, content, 'utf8');
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, outPath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error during cleanup
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore unlink error during cleanup
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new CliError(`Failed to write export file ${outPath}: ${msg}`, 1);
  }

  return outPath;
}

function waitForWatcherShutdown(watcher: RootWatcher): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let stopping = false;
    const handleSignal = (): void => {
      if (stopping) {
        return;
      }
      stopping = true;
      process.off('SIGINT', handleSignal);
      process.off('SIGTERM', handleSignal);
      void watcher.stop().then(() => resolve(), reject);
    };

    process.on('SIGINT', handleSignal);
    process.on('SIGTERM', handleSignal);
  });
}

/**
 * Resolves the platform-appropriate Turnstile desktop executable or Electron entrypoint.
 */
export function resolveDesktopLaunch(
  platform: NodeJS.Platform = process.platform,
  existsFn: (targetPath: string) => boolean = fs.existsSync,
): { command: string; args: string[] } | null {
  const appCandidates: string[] = [];

  if (platform === 'darwin') {
    appCandidates.push(
      '/Applications/Turnstile.app/Contents/MacOS/Turnstile',
      path.join(os.homedir(), 'Applications/Turnstile.app/Contents/MacOS/Turnstile'),
      path.resolve(THIS_DIR, '../../desktop/release/mac-arm64/Turnstile.app/Contents/MacOS/Turnstile'),
      path.resolve(THIS_DIR, '../../desktop/release/mac/Turnstile.app/Contents/MacOS/Turnstile'),
      path.resolve(THIS_DIR, '../../desktop/release/mac-x64/Turnstile.app/Contents/MacOS/Turnstile'),
    );
  } else if (platform === 'win32') {
    appCandidates.push(path.resolve(THIS_DIR, '../../desktop/release/win-unpacked/Turnstile.exe'));
  } else {
    appCandidates.push(path.resolve(THIS_DIR, '../../desktop/release/linux-unpacked/turnstile'));
  }

  for (const candidate of appCandidates) {
    if (existsFn(candidate)) {
      return { command: candidate, args: [] };
    }
  }

  let desktopDir: string | null = null;
  const localDesktopPkg = path.resolve(THIS_DIR, '../../desktop/package.json');
  if (existsFn(localDesktopPkg)) {
    desktopDir = path.dirname(localDesktopPkg);
  } else {
    try {
      const req = createRequire(import.meta.url);
      desktopDir = path.dirname(req.resolve('@turnstile/desktop/package.json'));
    } catch {
      desktopDir = null;
    }
  }

  if (!desktopDir) {
    return null;
  }

  let mainField: string | undefined;
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(desktopDir, 'package.json'), 'utf8'),
    ) as { main?: string };
    mainField = pkg.main;
  } catch {
    return null;
  }

  const mainCandidates = [
    ...(mainField ? [path.resolve(desktopDir, mainField)] : []),
    path.join(desktopDir, 'dist/main/index.js'),
    path.join(desktopDir, 'dist-electron/main/index.js'),
  ];
  const mainEntry = mainCandidates.find((p) => existsFn(p));
  if (!mainEntry) {
    return null;
  }

  const electronBinName = platform === 'win32' ? 'electron.cmd' : 'electron';
  const electronCandidates = [
    path.join(desktopDir, 'node_modules/.bin', electronBinName),
    path.resolve(desktopDir, '../../node_modules/.bin', electronBinName),
  ];
  const electronBin = electronCandidates.find((p) => existsFn(p));
  if (!electronBin) {
    return null;
  }

  return { command: electronBin, args: [mainEntry] };
}

async function launchUiDetached(stderr: (s: string) => void): Promise<number> {
  const target = resolveDesktopLaunch();
  if (!target) {
    stderr(
      'Turnstile desktop app (@turnstile/desktop) is not built or installed. Run `pnpm --filter @turnstile/desktop build` (or `package:mac:dir`) first.\n',
    );
    return 1;
  }

  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv.ELECTRON_RUN_AS_NODE;

  return new Promise<number>((resolve) => {
    const child = spawn(target.command, target.args, {
      detached: true,
      stdio: 'ignore',
      env: childEnv,
    });

    child.once('spawn', () => {
      child.unref();
      resolve(0);
    });
    child.once('error', (err) => {
      stderr(`Failed to launch Turnstile UI: ${err.message}\n`);
      resolve(1);
    });
  });
}

/**
 * Runs the Turnstile CLI with the given user arguments (excluding `node` and script path)
 * and optional stdout/stderr capture hooks, returning a POSIX exit code (`0`, `1`, `2`, `130`, or `143`).
 */
export async function runCli(argv: string[], io?: CliIo): Promise<number> {
  const writeOut = toWriter(io?.stdout, process.stdout);
  const writeErr = toWriter(io?.stderr, process.stderr);

  const program = new Command();
  program
    .name('turnstile')
    .description('Local-first telemetry scanner, metrics engine, and analytics CLI for AI coding agents')
    .version(readCliVersion())
    .exitOverride()
    .configureOutput({
      writeOut,
      writeErr,
    });

  program
    .command('scan')
    .description('Scan one or more agent folders (or discover roots under parent directories)')
    .argument('<path...>', 'Agent root directory or parent directory (with --discover)')
    .option('--full', 'Force full re-parse of all files, ignoring fingerprint cache')
    .option('--watch', 'Keep watching scanned roots for live updates until SIGINT/SIGTERM')
    .option('--discover', 'Discover .codex roots under the provided parent directories first')
    .option('--json', 'Output scan report(s) as JSON')
    .action(
      async (
        paths: string[],
        opts: { full?: boolean; watch?: boolean; discover?: boolean; json?: boolean },
      ) => {
        const rawRoots: string[] = [];
        const seenRoots = new Set<string>();

        if (opts.discover) {
          for (const rawPath of paths) {
            const parentDir = await ensureExistingDirOrPath(rawPath, true);
            const discovered = await discoverAgentRoots(parentDir);
            for (const root of discovered) {
              if (!seenRoots.has(root)) {
                seenRoots.add(root);
                rawRoots.push(root);
              }
            }
          }
        } else {
          for (const rawPath of paths) {
            const resolved = await ensureExistingDirOrPath(rawPath, true);
            if (!seenRoots.has(resolved)) {
              seenRoots.add(resolved);
              rawRoots.push(resolved);
            }
          }
        }

        const targetRoots = deduplicateNestedRoots(rawRoots, writeErr);

        if (targetRoots.length === 0) {
          if (opts.watch) {
            throw new CliError('No roots available to watch.', 1);
          }
          if (opts.json) {
            writeOut('[]\n');
          } else {
            writeOut('No agent roots discovered.\n');
          }
          return;
        }

        await withStore(async (store) => {
          const orchestrator = new ScanOrchestrator(store, createDefaultRegistry());
          const reports: ScanReport[] = [];
          const scannedRootIds = new Set<number>();

          const controller = new AbortController();
          let abortedSignal: NodeJS.Signals | null = null;
          const onScanSignal = (sig: NodeJS.Signals): void => {
            if (abortedSignal !== null) {
              return;
            }
            abortedSignal = sig;
            controller.abort();
          };
          const onSigInt = (): void => onScanSignal('SIGINT');
          const onSigTerm = (): void => onScanSignal('SIGTERM');

          process.on('SIGINT', onSigInt);
          process.on('SIGTERM', onSigTerm);

          try {
            for (const rootPath of targetRoots) {
              if (controller.signal.aborted) {
                break;
              }
              const report = await orchestrator.scanRoot(rootPath, {
                full: Boolean(opts.full),
                signal: controller.signal,
              });
              reports.push(report);
              scannedRootIds.add(report.rootId);
              if (report.status === 'cancelled' || controller.signal.aborted) {
                break;
              }
            }
          } finally {
            process.off('SIGINT', onSigInt);
            process.off('SIGTERM', onSigTerm);
          }

          if (controller.signal.aborted || reports.some((r) => r.status === 'cancelled')) {
            const exitCode = abortedSignal === 'SIGINT' ? 130 : abortedSignal === 'SIGTERM' ? 143 : 1;
            throw new CliError('Scan cancelled.', exitCode);
          }

          if (opts.json) {
            if (opts.watch) {
              for (const report of reports) {
                writeOut(`${JSON.stringify({ type: 'scan_report', ...report })}\n`);
              }
            } else {
              writeOut(`${JSON.stringify(reports, null, 2)}\n`);
            }
          } else {
            writeOut(`${formatScanReports(reports)}\n`);
          }

          if (opts.watch) {
            const watchedRoots = store.listRoots().filter((r) => scannedRootIds.has(r.id));
            const watcher = new RootWatcher(store, orchestrator);
            watcher.start(watchedRoots, (ev) => {
              if (opts.json) {
                writeOut(`${JSON.stringify({ type: 'watch_event', event: ev })}\n`);
              } else if (ev.type === 'error') {
                writeErr(
                  `[watch error] root=${ev.rootId} ${sanitizeTerminalCell(ev.relPath)}: ${sanitizeTerminalCell(ev.message ?? 'unknown error')}\n`,
                );
              } else {
                writeOut(
                  `[watch ${sanitizeTerminalCell(ev.type)}] root=${ev.rootId} ${sanitizeTerminalCell(ev.relPath)}\n`,
                );
              }
            });
            await waitForWatcherShutdown(watcher);
          }
        });
      },
    );

  program
    .command('discover')
    .description('Recursively discover project-level agent folders under a parent directory')
    .argument('<parentDir>', 'Parent directory to search')
    .option('--add', 'Register discovered roots in the Turnstile index')
    .option('--json', 'Output discovered roots as JSON')
    .action(async (parentDirArg: string, opts: { add?: boolean; json?: boolean }) => {
      const parentDir = await ensureExistingDirOrPath(parentDirArg, true);
      const roots = await discoverAgentRoots(parentDir);

      let added: SourceRootRecord[] | undefined;
      if (opts.add && roots.length > 0) {
        added = await withStore(async (store) => {
          const registry = createDefaultRegistry();
          const records: SourceRootRecord[] = [];
          for (const rootPath of roots) {
            const provider = await registry.detectProvider(rootPath);
            store.upsertProvider({
              id: provider.id,
              name: provider.name,
              folderSignature: provider.folderSignature,
              adapterVersion: provider.schemaVersion,
            });
            records.push(store.addRoot(rootPath, provider.id));
          }
          return records;
        });
      } else if (opts.add) {
        added = [];
      }

      if (opts.json) {
        const payload = added !== undefined ? { parentDir, roots, added } : { parentDir, roots };
        writeOut(`${JSON.stringify(payload, null, 2)}\n`);
      } else {
        writeOut(`${formatDiscovery(parentDir, roots, added)}\n`);
      }
    });

  program
    .command('status')
    .description('Show registered roots, adapter coverage, and recent scan runs')
    .option('--json', 'Output status summary as JSON')
    .action(async (opts: { json?: boolean }) => {
      await withReadOnlyOrEmptyStore((store, dbPath) => {
        const engine = new MetricsEngine(store);
        const payload = engine.withReadSnapshot(() => {
          const roots = store.listRoots();
          const coverage = engine.query<AdapterCoverageMetric>('adapter_coverage').value;
          const filesByCategory = engine.query<FilesByCategoryMetric>('files_by_category').value;
          const outcomeRates = engine.query<OutcomeRatesMetric>('outcome_rates').value;
          const recentScans = store.getLatestScanReports(20);
          return {
            dbPath,
            roots,
            coverage,
            filesByCategory,
            outcomeRates,
            recentScans,
          };
        });

        if (opts.json) {
          writeOut(`${JSON.stringify(payload, null, 2)}\n`);
        } else {
          writeOut(`${formatStatus(payload)}\n`);
        }
      });
    });

  program
    .command('metrics')
    .description(`Query a metric (${METRIC_NAMES.join(', ')})`)
    .argument('<name>', 'Metric identifier')
    .option('--provider <id>', 'Filter by provider ID')
    .option('--workspace <id>', 'Filter by workspace ID')
    .option('--since <iso>', 'Filter sessions starting at or after ISO-8601 timestamp')
    .option('--until <iso>', 'Filter sessions starting at or before ISO-8601 timestamp')
    .option('--json', 'Output metric result as JSON')
    .action(async (name: string, opts: FilterOptions & { json?: boolean }) => {
      if (!isValidMetricName(name)) {
        throw new CliError(
          `Unknown metric "${name}". Valid metrics: ${METRIC_NAMES.join(', ')}`,
          2,
        );
      }
      const filters = buildQueryFilters(opts);

      await withReadOnlyOrEmptyStore((store) => {
        const engine = new MetricsEngine(store);
        const result = engine.query(name, filters);
        if (opts.json) {
          writeOut(`${JSON.stringify(result, null, 2)}\n`);
        } else {
          writeOut(`${formatMetricResult(result)}\n`);
        }
      });
    });

  program
    .command('export')
    .description('Export metrics in JSON or RFC-4180 CSV format')
    .option('--format <format>', 'Export format: json or csv')
    .option('--metric <name>', 'Metric name (required for csv)')
    .option('--view <view>', 'CSV projection for token_usage_and_cost: byModel or byDay')
    .option('--out <file>', 'Write export output to a file path instead of stdout')
    .option('--provider <id>', 'Filter by provider ID')
    .option('--workspace <id>', 'Filter by workspace ID')
    .option('--since <iso>', 'Filter sessions starting at or after ISO-8601 timestamp')
    .option('--until <iso>', 'Filter sessions starting at or before ISO-8601 timestamp')
    .action(
      async (
        opts: FilterOptions & { format?: string; metric?: string; view?: string; out?: string },
      ) => {
        if (!opts.format) {
          throw new CliError('Missing required --format <json|csv> option.', 2);
        }
        const format = opts.format.toLowerCase();
        if (format !== 'json' && format !== 'csv') {
          throw new CliError(`Invalid --format "${opts.format}". Expected "json" or "csv".`, 2);
        }

        let metricName: MetricName | undefined;
        if (opts.metric !== undefined) {
          if (!isValidMetricName(opts.metric)) {
            throw new CliError(
              `Unknown metric "${opts.metric}". Valid metrics: ${METRIC_NAMES.join(', ')}`,
              2,
            );
          }
          metricName = opts.metric;
        }

        let view: 'byModel' | 'byDay' | undefined;
        if (opts.view !== undefined) {
          if (opts.view !== 'byModel' && opts.view !== 'byDay') {
            throw new CliError(
              `Invalid --view "${opts.view}". Expected "byModel" or "byDay".`,
              2,
            );
          }
          view = opts.view;
        }

        if (format === 'csv' && metricName === undefined) {
          throw new CliError('--metric <name> is required when --format csv is used.', 2);
        }

        if (view !== undefined && (format !== 'csv' || metricName !== 'token_usage_and_cost')) {
          throw new CliError(
            '--view is only supported with --format csv --metric token_usage_and_cost.',
            2,
          );
        }

        if (opts.out !== undefined && opts.out.trim().length === 0) {
          throw new CliError('Invalid --out path: path must not be empty.', 2);
        }

        const filters = buildQueryFilters(opts);
        const content = await withReadOnlyOrEmptyStore((store) => {
          const engine = new MetricsEngine(store);
          if (format === 'csv') {
            if (metricName === undefined) {
              throw new CliError('--metric <name> is required when --format csv is used.', 2);
            }
            return exportMetricsCsv(engine, metricName, filters, view ? { view } : undefined);
          }
          return exportMetricsJson(engine, filters, metricName);
        });

        if (opts.out !== undefined) {
          const outPath = writeFileAtomicallyNoFollow(opts.out, content);
          writeOut(`Exported ${format} to ${sanitizeTerminalCell(outPath)}\n`);
        } else {
          writeOut(content);
        }
      },
    );

  program
    .command('purge')
    .description('Remove a single root or purge all indexed telemetry from the Turnstile database')
    .option('--root <id>', 'Remove only the specified source root ID')
    .option('--yes', 'Confirm destructive purge operation')
    .action(async (opts: { root?: string; yes?: boolean }) => {
      if (!opts.yes) {
        throw new CliError(
          'Refusing to purge indexed data without --yes confirmation flag.',
          2,
        );
      }

      let rootId: number | undefined;
      if (opts.root !== undefined) {
        if (!/^[1-9]\d*$/.test(opts.root)) {
          throw new CliError(`Invalid --root ID "${opts.root}". Expected a positive integer.`, 2);
        }
        rootId = Number.parseInt(opts.root, 10);
        if (!Number.isSafeInteger(rootId) || rootId <= 0) {
          throw new CliError(`Invalid --root ID "${opts.root}". Expected a positive integer.`, 2);
        }
      }

      const dbPath = getDefaultDbPath();
      if (!fs.existsSync(dbPath)) {
        if (rootId !== undefined) {
          throw new CliError(`Source root ID ${rootId} not found.`, 1);
        }
        writeOut(`No index database found at ${dbPath}\n`);
        return;
      }

      await withStore((store, openDbPath) => {
        if (rootId !== undefined) {
          const existing = store.listRoots().find((r) => r.id === rootId);
          if (!existing) {
            throw new CliError(`Source root ID ${rootId} not found.`, 1);
          }
          store.removeRoot(rootId);
          writeOut(
            `Removed root ${rootId} (${sanitizeTerminalCell(existing.path)}) from ${sanitizeTerminalCell(openDbPath)}\n`,
          );
          return;
        }
        store.purgeAll();
        writeOut(`Purged all indexed telemetry from ${sanitizeTerminalCell(openDbPath)}\n`);
      });
    });

  program
    .command('ui')
    .description('Launch the Turnstile desktop application detached')
    .action(async () => {
      const code = await launchUiDetached(writeErr);
      if (code !== 0) {
        throw new CliError('', code);
      }
    });

  try {
    await program.parseAsync(argv, { from: 'user' });
    return 0;
  } catch (err) {
    if (err instanceof CommanderError) {
      if (
        err.code === 'commander.helpDisplayed' ||
        err.code === 'commander.help' ||
        err.code === 'commander.version'
      ) {
        return 0;
      }
      return 2;
    }
    if (err instanceof CliError) {
      if (err.message.length > 0) {
        writeErr(`${err.message}\n`);
      }
      return err.exitCode;
    }
    const message = err instanceof Error ? err.message : String(err);
    writeErr(`Error: ${message}\n`);
    return 1;
  }
}
