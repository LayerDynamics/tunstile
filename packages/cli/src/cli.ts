import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command, CommanderError } from 'commander';
import {
  createDefaultRegistry,
  discoverAgentRoots,
  enforceSecureFilePermissions,
  exportMetricsCsv,
  exportMetricsJson,
  getDefaultDbPath,
  IndexStore,
  METRIC_NAMES,
  MetricsEngine,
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

function parseIsoFlag(label: string, value: string): string {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new CliError(`Invalid ${label} timestamp "${value}". Expected ISO-8601 date/time.`, 2);
  }
  return value;
}

function buildQueryFilters(opts: FilterOptions): QueryFilters {
  const filters: QueryFilters = {};
  if (opts.provider !== undefined) {
    filters.providerId = opts.provider;
  }
  if (opts.workspace !== undefined) {
    filters.workspaceId = opts.workspace;
  }
  if (opts.since !== undefined) {
    filters.since = parseIsoFlag('--since', opts.since);
  }
  if (opts.until !== undefined) {
    filters.until = parseIsoFlag('--until', opts.until);
  }
  if (
    filters.since !== undefined &&
    filters.until !== undefined &&
    Date.parse(filters.since) > Date.parse(filters.until)
  ) {
    throw new CliError('--since must be earlier than or equal to --until.', 2);
  }
  return filters;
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

function waitForWatcherShutdown(watcher: RootWatcher): Promise<void> {
  return new Promise<void>((resolve) => {
    let stopping = false;
    const handleSignal = (): void => {
      if (stopping) {
        return;
      }
      stopping = true;
      process.off('SIGINT', handleSignal);
      process.off('SIGTERM', handleSignal);
      void watcher.stop().finally(() => {
        resolve();
      });
    };

    process.on('SIGINT', handleSignal);
    process.on('SIGTERM', handleSignal);
  });
}

function resolveDesktopLaunch(): { command: string; args: string[] } | null {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const appCandidates = [
    '/Applications/Turnstile.app/Contents/MacOS/Turnstile',
    path.resolve(thisDir, '../../desktop/release/mac-arm64/Turnstile.app/Contents/MacOS/Turnstile'),
    path.resolve(
      thisDir,
      '../../../packages/desktop/release/mac-arm64/Turnstile.app/Contents/MacOS/Turnstile',
    ),
  ];

  for (const candidate of appCandidates) {
    if (fs.existsSync(candidate)) {
      return { command: candidate, args: [] };
    }
  }

  let desktopDir: string | null = null;
  const localDesktopPkg = path.resolve(thisDir, '../../desktop/package.json');
  if (fs.existsSync(localDesktopPkg)) {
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
  const mainEntry = mainCandidates.find((p) => fs.existsSync(p));
  if (!mainEntry) {
    return null;
  }

  const electronCandidates = [
    path.join(desktopDir, 'node_modules/.bin/electron'),
    path.resolve(desktopDir, '../../node_modules/.bin/electron'),
  ];
  const electronBin = electronCandidates.find((p) => fs.existsSync(p));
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

  return new Promise<number>((resolve) => {
    const child = spawn(target.command, target.args, {
      detached: true,
      stdio: 'ignore',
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
 * and optional stdout/stderr capture hooks, returning a POSIX exit code (`0`, `1`, or `2`).
 */
export async function runCli(argv: string[], io?: CliIo): Promise<number> {
  const writeOut = toWriter(io?.stdout, process.stdout);
  const writeErr = toWriter(io?.stderr, process.stderr);

  const program = new Command();
  program
    .name('turnstile')
    .description('Local-first telemetry scanner, metrics engine, and analytics CLI for AI coding agents')
    .version('0.1.0')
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
        const targetRoots: string[] = [];
        const seenRoots = new Set<string>();

        if (opts.discover) {
          for (const rawPath of paths) {
            const parentDir = await ensureExistingDirOrPath(rawPath, true);
            const discovered = await discoverAgentRoots(parentDir);
            for (const root of discovered) {
              if (!seenRoots.has(root)) {
                seenRoots.add(root);
                targetRoots.push(root);
              }
            }
          }
        } else {
          for (const rawPath of paths) {
            const resolved = await ensureExistingDirOrPath(rawPath, false);
            if (!seenRoots.has(resolved)) {
              seenRoots.add(resolved);
              targetRoots.push(resolved);
            }
          }
        }

        if (targetRoots.length === 0) {
          if (opts.json) {
            writeOut('[]\n');
          } else {
            writeOut('No agent roots discovered.\n');
          }
          if (opts.watch) {
            writeErr('No roots available to watch.\n');
          }
          return;
        }

        await withStore(async (store) => {
          const orchestrator = new ScanOrchestrator(store, createDefaultRegistry());
          const reports: ScanReport[] = [];
          const scannedRootIds = new Set<number>();

          for (const rootPath of targetRoots) {
            const report = await orchestrator.scanRoot(rootPath, {
              full: Boolean(opts.full),
            });
            reports.push(report);
            scannedRootIds.add(report.rootId);
          }

          if (opts.json) {
            if (opts.watch) {
              for (const report of reports) {
                writeOut(`${JSON.stringify(report)}\n`);
              }
            } else {
              writeOut(`${JSON.stringify(reports, null, 2)}\n`);
            }
          } else {
            writeOut(`${formatScanReports(reports)}\n`);
          }

          if (opts.watch) {
            const watchedRoots = store
              .listRoots()
              .filter((r) => scannedRootIds.has(r.id));
            const watcher = new RootWatcher(store, orchestrator);
            watcher.start(watchedRoots, (ev) => {
              if (opts.json) {
                writeOut(`${JSON.stringify(ev)}\n`);
              } else if (ev.type === 'error') {
                writeErr(
                  `[watch error] root=${ev.rootId} ${ev.relPath}: ${ev.message ?? 'unknown error'}\n`,
                );
              } else {
                writeOut(`[watch ${ev.type}] root=${ev.rootId} ${ev.relPath}\n`);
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
      await withStore((store, dbPath) => {
        const engine = new MetricsEngine(store);
        const roots = store.listRoots();
        const coverage = engine.query<AdapterCoverageMetric>('adapter_coverage').value;
        const filesByCategory = engine.query<FilesByCategoryMetric>('files_by_category').value;
        const outcomeRates = engine.query<OutcomeRatesMetric>('outcome_rates').value;
        const recentScans = store.getLatestScanReports(20);

        const payload = {
          dbPath,
          roots,
          coverage,
          filesByCategory,
          outcomeRates,
          recentScans,
        };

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

      await withStore((store) => {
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
    .option('--out <file>', 'Write export output to a file path instead of stdout')
    .option('--provider <id>', 'Filter by provider ID')
    .option('--workspace <id>', 'Filter by workspace ID')
    .option('--since <iso>', 'Filter sessions starting at or after ISO-8601 timestamp')
    .option('--until <iso>', 'Filter sessions starting at or before ISO-8601 timestamp')
    .action(
      async (
        opts: FilterOptions & { format?: string; metric?: string; out?: string },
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

        if (format === 'csv' && metricName === undefined) {
          throw new CliError('--metric <name> is required when --format csv is used.', 2);
        }

        const filters = buildQueryFilters(opts);
        const content = await withStore((store) => {
          const engine = new MetricsEngine(store);
          if (format === 'csv') {
            if (metricName === undefined) {
              throw new CliError('--metric <name> is required when --format csv is used.', 2);
            }
            return exportMetricsCsv(engine, metricName, filters);
          }
          if (metricName !== undefined) {
            return `${JSON.stringify(
              {
                schemaVersion: '1',
                exportedAt: new Date().toISOString(),
                filters,
                metric: metricName,
                value: engine.query(metricName, filters).value,
              },
              null,
              2,
            )}\n`;
          }
          return `${exportMetricsJson(engine, filters)}\n`;
        });

        if (opts.out !== undefined) {
          const outPath = path.resolve(opts.out);
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          fs.writeFileSync(outPath, content, { encoding: 'utf8', mode: 0o600 });
          enforceSecureFilePermissions(outPath);
          writeOut(`Exported ${format} to ${outPath}\n`);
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
        if (!/^\d+$/.test(opts.root)) {
          throw new CliError(`Invalid --root ID "${opts.root}". Expected a positive integer.`, 2);
        }
        rootId = Number.parseInt(opts.root, 10);
        if (!Number.isSafeInteger(rootId) || rootId <= 0) {
          throw new CliError(`Invalid --root ID "${opts.root}". Expected a positive integer.`, 2);
        }
      }

      await withStore((store, dbPath) => {
        if (rootId !== undefined) {
          const existing = store.listRoots().find((r) => r.id === rootId);
          if (!existing) {
            throw new CliError(`Source root ID ${rootId} not found.`, 1);
          }
          store.removeRoot(rootId);
          writeOut(`Removed root ${rootId} (${existing.path}) from ${dbPath}\n`);
          return;
        }
        store.purgeAll();
        writeOut(`Purged all indexed telemetry from ${dbPath}\n`);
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
