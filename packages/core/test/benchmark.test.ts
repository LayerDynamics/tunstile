import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  AdapterRegistry,
  CodexAdapter,
  IndexStore,
  METRIC_NAMES,
  MetricsEngine,
  ScanOrchestrator,
  type MetricName,
} from '../src/index.js';
import type { ExtractedFileBundle, SessionOutcome } from '../src/types.js';

const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;

function buildRolloutSampleBlock(sessionIdx: number, approxBytes: number): Buffer {
  const sessionId = `bench-session-${String(sessionIdx).padStart(4, '0')}`;
  const day = String((sessionIdx % 28) + 1).padStart(2, '0');
  const baseTs = Date.parse(`2026-12-${day}T10:00:00.000Z`);
  const iso = (offsetMs: number): string => new Date(baseTs + offsetMs).toISOString();

  const lines: string[] = [
    JSON.stringify({
      type: 'session_meta',
      timestamp: iso(0),
      payload: {
        id: sessionId,
        cwd: `/workspace/repo-${sessionIdx % 8}`,
        model: 'gpt-5.4',
        cli_version: '0.42.0',
        originator: 'codex-cli',
      },
    }),
  ];

  let byteLen = Buffer.byteLength(lines[0]!) + 1;
  let step = 0;
  const padding = 'output-line '.repeat(120); // ~1.44 KB

  while (byteLen < approxBytes - 512) {
    const t = step * 1500;
    const callId = `call-${sessionIdx}-${step}`;
    const pair = [
      JSON.stringify({
        type: 'response_item',
        timestamp: iso(t + 100),
        payload: {
          type: 'function_call',
          call_id: callId,
          name: step % 3 === 0 ? 'shell' : step % 3 === 1 ? 'read_file' : 'edit_file',
          arguments: JSON.stringify({ cmd: `echo step ${step}` }),
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: iso(t + 500),
        payload: {
          type: 'function_call_output',
          call_id: callId,
          output: `Exit code: ${step % 11 === 0 ? 1 : 0}\n${padding}`,
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: iso(t + 800),
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: {
              input_tokens: 1200 + (step % 500),
              cached_input_tokens: 400,
              output_tokens: 250 + (step % 200),
              reasoning_output_tokens: 50,
            },
          },
        },
      }),
    ];
    for (const line of pair) {
      lines.push(line);
      byteLen += Buffer.byteLength(line) + 1;
    }
    step += 1;
  }

  lines.push(
    JSON.stringify({
      type: 'event_msg',
      timestamp: iso(step * 1500 + 500),
      payload: {
        type: 'task_complete',
        last_agent_message: 'Completed benchmark task.',
      },
    }),
  );

  return Buffer.from(`${lines.join('\n')}\n`, 'utf8');
}

function writeBufferChunked(stream: fs.WriteStream, buf: Buffer): Promise<void> {
  if (stream.write(buf)) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const onDrain = (): void => {
      stream.off('error', onError);
      resolve();
    };
    const onError = (err: Error): void => {
      stream.off('drain', onDrain);
      reject(err);
    };
    stream.once('drain', onDrain);
    stream.once('error', onError);
  });
}

function endStream(stream: fs.WriteStream): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.on('error', reject);
    stream.on('finish', resolve);
    stream.end();
  });
}

async function writeStressJsonlFile(filePath: string, targetBytes: number): Promise<number> {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const stream = fs.createWriteStream(filePath);

  const startTs = Date.parse('2026-12-29T00:00:00.000Z');
  const header = Buffer.from(
    `${JSON.stringify({
      type: 'session_meta',
      timestamp: new Date(startTs).toISOString(),
      payload: {
        id: 'stress-1-5gb',
        cwd: '/workspace/stress',
        model: 'gpt-5.4',
        cli_version: '0.42.0',
        originator: 'codex-cli',
      },
    })}\n`,
    'utf8',
  );

  // Build ~16 KB realistic JSONL record so 1.5 GiB is ~100k events (realistic tool dumps, fast batch insert).
  const payloadBody = 'lorem ipsum dolor sit amet consectetur adipiscing elit '.repeat(280);
  const recordLines: string[] = [];
  for (let i = 0; i < 64; i += 1) {
    recordLines.push(
      JSON.stringify({
        type: 'response_item',
        timestamp: new Date(startTs + i * 1000).toISOString(),
        payload: {
          type: 'message',
          role: i % 2 === 0 ? 'assistant' : 'user',
          content: `[chunk-${String(i).padStart(2, '0')}] ${payloadBody}`,
        },
      }),
    );
  }
  const batchBuf = Buffer.from(`${recordLines.join('\n')}\n`, 'utf8'); // ~1 MiB per write

  const footer = Buffer.from(
    `${JSON.stringify({
      type: 'event_msg',
      timestamp: new Date(startTs + 120_000).toISOString(),
      payload: {
        type: 'task_complete',
        last_agent_message: 'Stress rollout complete.',
      },
    })}\n`,
    'utf8',
  );

  const emptyTail = Buffer.from(
    `${JSON.stringify({
      type: 'response_item',
      timestamp: new Date(startTs + 119_000).toISOString(),
      payload: {
        type: 'message',
        role: 'assistant',
        content: '',
      },
    })}\n`,
    'utf8',
  );
  const tailWrapperBytes = emptyTail.length;

  let written = 0;
  try {
    await writeBufferChunked(stream, header);
    written += header.length;

    const bodyLimit = targetBytes - footer.length;
    while (written < bodyLimit) {
      const remaining = bodyLimit - written;
      if (remaining >= batchBuf.length && remaining - batchBuf.length >= tailWrapperBytes) {
        await writeBufferChunked(stream, batchBuf);
        written += batchBuf.length;
      } else if (remaining >= batchBuf.length && remaining === batchBuf.length) {
        await writeBufferChunked(stream, batchBuf);
        written += batchBuf.length;
      } else {
        if (remaining < tailWrapperBytes) {
          throw new Error(
            `Cannot emit exact tail for targetBytes=${targetBytes} (remaining=${remaining} < tailWrapperBytes=${tailWrapperBytes})`,
          );
        }
        const contentLen = remaining - tailWrapperBytes;
        const line = JSON.stringify({
          type: 'response_item',
          timestamp: new Date(startTs + 119_000).toISOString(),
          payload: {
            type: 'message',
            role: 'assistant',
            content: 'x'.repeat(contentLen),
          },
        });
        const tail = Buffer.from(`${line}\n`, 'utf8');
        await writeBufferChunked(stream, tail);
        written += tail.length;
        break;
      }
    }

    await writeBufferChunked(stream, footer);
    written += footer.length;
    await endStream(stream);
    return written;
  } catch (err) {
    stream.destroy();
    throw err;
  }
}

async function createShardedFiles(
  baseDir: string,
  fileCount: number,
  concurrency = 64,
): Promise<void> {
  const filesPerShard = Math.min(1000, Math.max(1, fileCount));
  const shardCount = Math.ceil(fileCount / filesPerShard);
  for (let s = 0; s < shardCount; s += 1) {
    await fs.promises.mkdir(path.join(baseDir, `shard-${String(s).padStart(3, '0')}`), {
      recursive: true,
    });
  }

  let nextIdx = 0;
  const content = Buffer.from('2026-12-29T00:00:00Z INFO ok\n', 'utf8');
  const workers = Array.from({ length: Math.min(concurrency, fileCount) }, async () => {
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= fileCount) {
        return;
      }
      const shard = Math.floor(idx / filesPerShard);
      const local = idx % filesPerShard;
      const filePath = path.join(
        baseDir,
        `shard-${String(shard).padStart(3, '0')}`,
        `entry-${String(local).padStart(4, '0')}.log`,
      );
      await fs.promises.writeFile(filePath, content);
    }
  });
  await Promise.all(workers);
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx]!;
}

function createOrchestrator(dbPath: string): { store: IndexStore; orchestrator: ScanOrchestrator } {
  const store = new IndexStore(dbPath);
  const registry = new AdapterRegistry();
  registry.register(new CodexAdapter());
  const orchestrator = new ScanOrchestrator(store, registry);
  return { store, orchestrator };
}

function populateMetricsBenchmarkStore(store: IndexStore): void {
  const providerId = 'codex';
  store.upsertProvider({
    id: providerId,
    name: 'Codex',
    folderSignature: '.codex',
    adapterVersion: '1.0.0',
  });
  const root = store.addRoot('/bench/.codex', providerId);

  const outcomes: SessionOutcome[] = ['completed', 'completed', 'completed', 'failed', 'abandoned'];
  const models = ['gpt-5.4', 'gpt-5', 'o3', 'o4-mini'];
  const tools = ['shell', 'read_file', 'edit_file', 'search', 'list_dir'];
  const baseMs = Date.parse('2026-11-29T00:00:00.000Z');
  const db = store.getRawDb();

  db.transaction(() => {
    const sessionCount = 400;
    const workspaceCount = 10;

    for (let i = 0; i < sessionCount; i += 1) {
      const wsIdx = i % workspaceCount;
      const wsId = `ws-${wsIdx}`;
      const startedMs = baseMs + (i % 30) * 86_400_000 + (i * 37_000) % 86_000_000;
      const durationMs = 15_000 + (i % 60) * 5_000;
      const startedAt = new Date(startedMs).toISOString();
      const endedAt = new Date(startedMs + durationMs).toISOString();
      const outcome = outcomes[i % outcomes.length]!;
      const model = models[i % models.length]!;
      const sessionId = `bench-metrics-session-${String(i).padStart(4, '0')}`;

      const fileId = store.upsertFileMeta({
        rootId: root.id,
        relPath: `sessions/2026/12/${String((i % 28) + 1).padStart(2, '0')}/rollout-${i}.jsonl`,
        absPath: `/bench/.codex/sessions/rollout-${i}.jsonl`,
        category: 'sessions',
        size: 65_536 + (i % 20) * 4_096,
        mtimeMs: startedMs,
        hash: `hash-s-${i}`,
        parseStatus: 'parsed',
        parseError: null,
        adapterId: 'codex',
        adapterVersion: '1.0.0',
        excerpt: null,
        updatedAt: endedAt,
      });

      const bundle: ExtractedFileBundle = {
        workspaces: [{ id: wsId, path: `/workspace/project-${wsIdx}`, providerId }],
        sessions: [
          {
            id: sessionId,
            fileId,
            rootId: root.id,
            providerId,
            workspaceId: wsId,
            startedAt,
            endedAt,
            durationMs,
            outcome,
            model,
            cliVersion: '0.42.0',
            originator: 'codex-cli',
          },
        ],
        events: [],
        toolCalls: [],
        usage: [],
        artifacts: [],
      };

      for (let t = 0; t < 20; t += 1) {
        const isError = (i + t) % 9 === 0;
        const isRetry = t > 0 && (i + t - 1) % 9 === 0;
        bundle.toolCalls.push({
          fileId,
          eventId: null,
          sessionId,
          callId: `c-${i}-${t}`,
          toolName: tools[(i + t) % tools.length]!,
          startedAt: new Date(startedMs + t * 500).toISOString(),
          endedAt: new Date(startedMs + t * 500 + 250).toISOString(),
          durationMs: 120 + ((i * 17 + t * 31) % 900),
          exitStatus: isError ? 1 : 0,
          isError,
          isRetry,
        });
      }

      for (let u = 0; u < 10; u += 1) {
        bundle.usage.push({
          fileId,
          sessionId,
          timestamp: new Date(startedMs + u * 1000).toISOString(),
          model,
          tokensIn: 1000 + ((i + u) % 500),
          tokensCachedIn: 250,
          tokensOut: 200 + (u % 100),
          tokensReasoning: 40,
          costUsd: 0.012 + (u % 5) * 0.002,
          costIsEstimated: true,
        });
      }

      for (let e = 0; e < 50; e += 1) {
        bundle.events.push({
          fileId,
          sessionId,
          ordinal: e,
          timestamp: new Date(startedMs + e * 200).toISOString(),
          type: e % 17 === 0 ? 'error' : e % 5 === 0 ? 'tool_call' : 'message',
          payloadExcerpt: `event ${e} for session ${i}`,
        });
      }

      for (let a = 0; a < 2; a += 1) {
        bundle.artifacts.push({
          fileId,
          sessionId: a === 0 ? sessionId : null,
          linkConfidence: a === 0 ? 'high' : 'unlinked',
          artifactType: a === 0 ? 'md' : 'patch',
          size: 4096 + a * 2048,
        });
      }

      store.appendFileExtractedChunk(fileId, bundle);
    }

    // Add extra files across categories & parse statuses for files_by_category & adapter_coverage.
    for (let f = 0; f < 600; f += 1) {
      const status = f % 20 === 0 ? 'failed' : f % 10 === 0 ? 'fallback' : 'parsed';
      const category =
        f % 4 === 0 ? 'logs' : f % 4 === 1 ? 'config' : f % 4 === 2 ? 'artifacts' : 'other';
      store.upsertFileMeta({
        rootId: root.id,
        relPath: `${category}/file-${f}.dat`,
        absPath: `/bench/.codex/${category}/file-${f}.dat`,
        category,
        size: 1024 + (f % 100) * 512,
        mtimeMs: baseMs + f * 1000,
        hash: `hash-f-${f}`,
        parseStatus: status,
        parseError: status === 'failed' ? 'synthetic parse error' : null,
        adapterId: status === 'fallback' ? 'generic' : 'codex',
        adapterVersion: '1.0.0',
        excerpt: null,
        updatedAt: new Date(baseMs + f * 1000).toISOString(),
      });
    }
  })();
}

describe('NFR stress benchmarks (§2.2, FR-23, OQ-7)', () => {
  it('throughput: scans 200 MiB mixed-file Codex fixture at >= 50 MB/s', async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnstile-bench-throughput-'));
    const codexDir = path.join(workDir, '.codex');
    const dbPath = path.join(workDir, 'index.db');
    let store: IndexStore | undefined;

    try {
      const rolloutDir = path.join(codexDir, 'sessions/2026/12/29');
      const logDir = path.join(codexDir, 'log');
      const binDir = path.join(codexDir, 'blobs');
      fs.mkdirSync(rolloutDir, { recursive: true });
      fs.mkdirSync(logDir, { recursive: true });
      fs.mkdirSync(binDir, { recursive: true });

      let totalBytes = 0;

      // Config files
      const configBuf = Buffer.from('model = "gpt-5.4"\napproval_policy = "on-request"\n', 'utf8');
      fs.writeFileSync(path.join(codexDir, 'config.toml'), configBuf);
      totalBytes += configBuf.length;

      const modelsBuf = Buffer.from(JSON.stringify({ models: ['gpt-5.4', 'o3', 'gpt-4.1'] }), 'utf8');
      fs.writeFileSync(path.join(codexDir, 'models_cache.json'), modelsBuf);
      totalBytes += modelsBuf.length;

      // ~120 MiB realistic rollout JSONL (30 files x ~4 MiB)
      for (let i = 0; i < 30; i += 1) {
        const block = buildRolloutSampleBlock(i, 4 * MIB);
        const filePath = path.join(
          rolloutDir,
          `rollout-2026-12-29T00-${String(i).padStart(2, '0')}-00-s${i}.jsonl`,
        );
        fs.writeFileSync(filePath, block);
        totalBytes += block.length;
      }

      // ~20 MiB log files (4 files x 5 MiB)
      const logLine = Buffer.from('2026-12-29T10:00:00.000Z INFO codex::session heartbeat ok\n', 'utf8');
      const logChunk = Buffer.alloc(5 * MIB);
      for (let off = 0; off < logChunk.length; off += logLine.length) {
        logLine.copy(logChunk, off, 0, Math.min(logLine.length, logChunk.length - off));
      }
      for (let i = 0; i < 4; i += 1) {
        fs.writeFileSync(path.join(logDir, `codex-${i}.log`), logChunk);
        totalBytes += logChunk.length;
      }

      // Remaining bytes to reach exactly >= 200 MiB as binary blobs (~60 MiB)
      const targetBytes = 200 * MIB;
      const remaining = Math.max(0, targetBytes - totalBytes);
      const blobCount = 6;
      const perBlob = Math.ceil(remaining / blobCount);
      const blobBuf = Buffer.alloc(perBlob, 0xab);
      for (let i = 0; i < blobCount; i += 1) {
        fs.writeFileSync(path.join(binDir, `blob-${i}.bin`), blobBuf);
        totalBytes += blobBuf.length;
      }

      const ctx = createOrchestrator(dbPath);
      store = ctx.store;

      const t0 = performance.now();
      const report = await ctx.orchestrator.scanRoot(codexDir);
      const durationMs = performance.now() - t0;
      const throughputMiBs = report.bytesScanned / MIB / (durationMs / 1000);

      console.log(
        `[bench:throughput] bytes=${report.bytesScanned} (${(report.bytesScanned / MIB).toFixed(2)} MiB) durationMs=${durationMs.toFixed(2)} throughputMiBs=${throughputMiBs.toFixed(2)} MiB/s filesParsed=${report.filesParsed} filesFallback=${report.filesFallback} filesFailed=${report.filesFailed}`,
      );

      expect(report.status).toBe('completed');
      expect(report.bytesScanned).toBe(totalBytes);
      expect(throughputMiBs).toBeGreaterThanOrEqual(50);
    } finally {
      store?.close();
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }, 300_000);

  it('bounded memory (FR-23): keeps peak RSS < 1024 MiB on a 1.5 GiB rollout JSONL', async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnstile-bench-rss-'));
    const codexDir = path.join(workDir, '.codex');
    const dbPath = path.join(workDir, 'index.db');
    const stressFile = path.join(
      codexDir,
      'sessions/2026/12/29/rollout-2026-12-29T00-00-00-stress.jsonl',
    );
    const targetBytes = Math.round(1.5 * GIB);
    let store: IndexStore | undefined;
    let sampler: NodeJS.Timeout | undefined;

    try {
      const fileBytes = await writeStressJsonlFile(stressFile, targetBytes);
      const ctx = createOrchestrator(dbPath);
      store = ctx.store;

      let peakRssBytes = process.memoryUsage().rss;
      sampler = setInterval(() => {
        const rss = process.memoryUsage().rss;
        if (rss > peakRssBytes) {
          peakRssBytes = rss;
        }
      }, 250);

      const t0 = performance.now();
      const report = await ctx.orchestrator.scanRoot(codexDir);
      const durationMs = performance.now() - t0;

      const finalRss = process.memoryUsage().rss;
      if (finalRss > peakRssBytes) {
        peakRssBytes = finalRss;
      }

      const peakRssMB = peakRssBytes / MIB;
      console.log(
        `[bench:rss] fileBytes=${fileBytes} (${(fileBytes / GIB).toFixed(2)} GiB) durationMs=${durationMs.toFixed(2)} peakRssMB=${peakRssMB.toFixed(2)} status=${report.status} filesParsed=${report.filesParsed} filesFailed=${report.filesFailed}`,
      );

      expect(fileBytes).toBe(targetBytes);
      expect(report.status).toBe('completed');
      expect(report.filesSeen).toBe(1);
      expect(report.filesParsed).toBe(1);
      expect(report.filesFailed).toBe(0);
      expect(peakRssBytes).toBeLessThan(GIB);
    } finally {
      if (sampler) {
        clearInterval(sampler);
      }
      store?.close();
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }, 300_000);

  it('incremental rescan: no-change rescan of BENCH_FILE_COUNT files finishes in < 2000 ms', async () => {
    const rawCount = process.env.BENCH_FILE_COUNT;
    let fileCount = 100_000;
    if (rawCount !== undefined && rawCount.trim().length > 0) {
      const parsed = Number(rawCount.trim());
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid BENCH_FILE_COUNT: "${rawCount}" (expected positive integer)`);
      }
      fileCount = parsed;
    }
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnstile-bench-rescan-'));
    const codexDir = path.join(workDir, '.codex');
    const dbPath = path.join(workDir, 'index.db');
    let store: IndexStore | undefined;

    try {
      await createShardedFiles(path.join(codexDir, 'log'), fileCount);

      const ctx = createOrchestrator(dbPath);
      store = ctx.store;

      const initialStart = performance.now();
      const initialReport = await ctx.orchestrator.scanRoot(codexDir);
      const initialMs = performance.now() - initialStart;

      expect(initialReport.status).toBe('completed');
      expect(initialReport.filesSeen).toBe(fileCount);
      expect(initialReport.filesFailed).toBe(0);

      const rescanStart = performance.now();
      const rescanReport = await ctx.orchestrator.scanRoot(codexDir);
      const rescanMs = performance.now() - rescanStart;

      console.log(
        `[bench:rescan] fileCount=${fileCount} initialMs=${initialMs.toFixed(2)} rescanMs=${rescanMs.toFixed(2)} filesSkipped=${rescanReport.filesSkipped}`,
      );

      expect(rescanReport.status).toBe('completed');
      expect(rescanReport.filesSkipped).toBe(fileCount);
      expect(rescanReport.filesFailed).toBe(0);
      expect(rescanMs).toBeLessThan(2000);
    } finally {
      store?.close();
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }, 600_000);

  it('dashboard query latency: all 10 MetricsEngine queries x 50 uncached runs achieve p95 < 300 ms', () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnstile-bench-metrics-'));
    const dbPath = path.join(workDir, 'index.db');
    let store: IndexStore | undefined;

    try {
      store = new IndexStore(dbPath);
      populateMetricsBenchmarkStore(store);

      const metrics = new MetricsEngine(store);
      const iterations = 50;
      const allDurations: number[] = [];
      const perMetricP95: Record<string, number> = {};

      for (const name of METRIC_NAMES) {
        const durations: number[] = [];
        for (let i = 0; i < iterations; i += 1) {
          const t0 = performance.now();
          const res = metrics.query(name as MetricName, {}, { bypassCache: true });
          const elapsed = performance.now() - t0;
          expect(res.cached).toBe(false);
          durations.push(elapsed);
          allDurations.push(elapsed);
        }
        durations.sort((a, b) => a - b);
        const p95 = percentile(durations, 0.95);
        perMetricP95[name] = p95;
        console.log(
          `[bench:metrics] metric=${name} p50Ms=${percentile(durations, 0.5).toFixed(2)} p95Ms=${p95.toFixed(2)} maxMs=${durations[durations.length - 1]!.toFixed(2)}`,
        );
      }

      allDurations.sort((a, b) => a - b);
      const overallP95Ms = percentile(allDurations, 0.95);
      console.log(
        `[bench:metrics] overall runs=${allDurations.length} p50Ms=${percentile(allDurations, 0.5).toFixed(2)} p95Ms=${overallP95Ms.toFixed(2)} maxMs=${allDurations[allDurations.length - 1]!.toFixed(2)}`,
      );

      expect(overallP95Ms).toBeLessThan(300);
      for (const name of METRIC_NAMES) {
        expect(perMetricP95[name]!).toBeLessThan(300);
      }

      const filteredDurations: number[] = [];
      const filteredQuery = {
        since: '2026-12-01',
        until: '2026-12-20',
        workspaceId: 'ws-0',
      };
      for (let i = 0; i < iterations; i += 1) {
        const t0 = performance.now();
        metrics.query('token_usage_and_cost', filteredQuery, { bypassCache: true });
        filteredDurations.push(performance.now() - t0);
      }
      filteredDurations.sort((a, b) => a - b);
      const filteredP95 = percentile(filteredDurations, 0.95);
      console.log(
        `[bench:metrics] filtered=token_usage_and_cost p50Ms=${percentile(filteredDurations, 0.5).toFixed(2)} p95Ms=${filteredP95.toFixed(2)}`,
      );
      expect(filteredP95).toBeLessThan(300);

      const detailDurations: number[] = [];
      for (let i = 0; i < iterations; i += 1) {
        const t0 = performance.now();
        const detail = metrics.getSessionDetail('bench-metrics-session-0000');
        detailDurations.push(performance.now() - t0);
        expect(detail).not.toBeNull();
      }
      detailDurations.sort((a, b) => a - b);
      const detailP95 = percentile(detailDurations, 0.95);
      console.log(
        `[bench:metrics] getSessionDetail p50Ms=${percentile(detailDurations, 0.5).toFixed(2)} p95Ms=${detailP95.toFixed(2)}`,
      );
      expect(detailP95).toBeLessThan(300);
    } finally {
      store?.close();
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }, 300_000);
});
