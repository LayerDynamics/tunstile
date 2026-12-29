import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  AdapterRegistry,
  CodexAdapter,
  IndexStore,
  ScanOrchestrator,
  hashFileStream,
  walkRoot,
} from '../src/index.js';

interface ManifestEntry {
  relPath: string;
  size: number;
  sha256: string;
}

const TOTAL_FUZZ_FILES = 200;
const OVERSIZED_LINE_BYTES = 20 * 1024 * 1024; // 20 MiB

function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

function randomBytes(rng: () => number, length: number): Buffer {
  const buf = Buffer.allocUnsafe(length);
  for (let i = 0; i < length; i += 1) {
    buf[i] = rng() & 0xff;
  }
  return buf;
}

function buildInvalidUtf8Buffer(rng: () => number, variant: number): Buffer {
  const invalidSequences: Buffer[] = [
    Buffer.from([0xff, 0xfe, 0xfd, 0xfc]),
    Buffer.from([0x80, 0x81, 0xbf, 0x80]), // lone continuation bytes
    Buffer.from([0xc0, 0xaf]), // overlong '/'
    Buffer.from([0xe0, 0x80, 0xaf]), // overlong 3-byte
    Buffer.from([0xf0, 0x80, 0x80, 0xaf]), // overlong 4-byte
    Buffer.from([0xed, 0xa0, 0x80]), // UTF-16 surrogate half
    Buffer.from([0xe2, 0x28, 0xa1]), // truncated/corrupt 3-byte
    Buffer.from([0xf4, 0x90, 0x80, 0x80]), // above U+10FFFF
    Buffer.from([0xc2]), // incomplete 2-byte at EOF
    Buffer.from([0xe2, 0x82]), // incomplete 3-byte at EOF
  ];
  const seq = invalidSequences[variant % invalidSequences.length]!;
  const prefix = Buffer.from(
    '{"type":"response_item","timestamp":"2026-12-29T00:00:00Z","payload":{"type":"message","role":"user","content":"',
    'utf8',
  );
  const mid = randomBytes(rng, 64 + (variant % 128));
  const suffix = Buffer.from('"}}\n', 'utf8');
  return Buffer.concat([prefix, seq, mid, seq, suffix, seq]);
}

function buildDeeplyNestedJson(depth: number, closed: boolean, arrayMode: boolean): string {
  if (arrayMode) {
    return `${'['.repeat(depth)}1${closed ? ']'.repeat(depth) : ''}`;
  }
  const open = '{"a":'.repeat(depth);
  const close = closed ? '}'.repeat(depth) : '';
  return `${open}1${close}`;
}

function buildTruncatedJsonl(rng: () => number, variant: number): string {
  const cases = [
    '{"type":"session_meta","timestamp":"2026-12-29T00:00:00Z","payload":{"id":"trunc-',
    '{"type":"response_item","payload":{"type":"function_call","name":"shell","arguments":"{\\"cmd\\":\\"echo hi',
    '{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":',
    '{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"text","text":"unterminated',
    '{"type":"session_meta","payload":{"id":"valid-then-bad","cwd":"/tmp/ws"}}\n{not json at all\n{"partial":',
    '[{"array":true}]\n"scalar-string"\n12345\nnull\ntrue\n',
    '{"type":"turn_context","payload":{"model":"gpt-5.4","cwd":"/repo"}}\n{"type":"response_item","payload":{"type":"function_call_output","call_id":"c1","output":"Exit code: 0\\n',
    '{"\u0000key":"\u0001val","escape":"\\uZZZZ"}\n',
  ];
  const base = cases[variant % cases.length]!;
  const noiseLen = rng() % 96;
  const suffix = variant % 2 === 0 ? `${base}${variant}-${'x'.repeat(noiseLen)}` : base;
  return suffix;
}

async function writeOversizedSingleLineFile(filePath: string, totalBytes: number): Promise<void> {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createWriteStream(filePath);
    stream.on('error', reject);
    stream.on('finish', resolve);

    const prefix = Buffer.from(
      '{"type":"response_item","timestamp":"2026-12-29T00:00:00Z","payload":{"type":"message","role":"user","content":"',
      'utf8',
    );
    const fillChunk = Buffer.alloc(64 * 1024, 0x61); // 'a' — no newline anywhere
    let written = 0;

    const writeChunk = (buf: Buffer): void => {
      written += buf.length;
      if (!stream.write(buf)) {
        stream.once('drain', pump);
      } else {
        setImmediate(pump);
      }
    };

    const pump = (): void => {
      if (written === 0) {
        writeChunk(prefix);
        return;
      }
      const remaining = totalBytes - written;
      if (remaining <= 0) {
        stream.end();
        return;
      }
      const chunk = remaining >= fillChunk.length ? fillChunk : fillChunk.subarray(0, remaining);
      writeChunk(chunk);
    };

    pump();
  });
}

function writeFileSyncEnsureDir(filePath: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

async function buildManifest(rootDir: string): Promise<ManifestEntry[]> {
  const entries: ManifestEntry[] = [];
  for await (const item of walkRoot(rootDir)) {
    if (item.error !== undefined) {
      throw new Error(`Unexpected walk error on ${item.relPath}: ${item.error}`);
    }
    const sha256 = await hashFileStream(item.absPath);
    entries.push({
      relPath: item.relPath,
      size: item.size,
      sha256,
    });
  }
  entries.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return entries;
}

describe('fuzz: malformed inputs and read-only integrity (FR-2)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('survives 200 synthetic malformed files including a 20 MiB single-line JSONL without modifying source files', async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnstile-fuzz-'));
    tempDirs.push(workDir);
    const codexDir = path.join(workDir, '.codex');
    const dbPath = path.join(workDir, 'index.db');
    fs.mkdirSync(codexDir, { recursive: true });

    const rng = createPrng(0x20261229);
    let created = 0;
    const record = (relPath: string, content: string | Buffer): void => {
      writeFileSyncEnsureDir(path.join(codexDir, relPath), content);
      created += 1;
    };

    // 1. 20 MiB single-line JSONL without newline (1 file)
    await writeOversizedSingleLineFile(
      path.join(codexDir, 'sessions/2026/12/29/rollout-2026-12-29T00-00-00-oversized-20m.jsonl'),
      OVERSIZED_LINE_BYTES,
    );
    created += 1;

    // 2. 0-byte files across Codex and fallback routes (25 files)
    const zeroBytePaths = [
      'config.toml',
      'auth.json',
      'history.jsonl',
      'models_cache.json',
      'version.json',
      'log/empty.log',
      'skills/empty.md',
      'prompts/empty.txt',
      'empty.bin',
      'empty_no_ext',
    ];
    for (let i = 0; i < 25; i += 1) {
      const rel =
        i < zeroBytePaths.length
          ? zeroBytePaths[i]!
          : i < 18
            ? `sessions/2026/12/29/rollout-2026-12-29T00-00-${String(i).padStart(2, '0')}-empty-${i}.jsonl`
            : `archived_sessions/empty-${i}.jsonl`;
      record(rel, Buffer.alloc(0));
    }

    // 3. Random binary bytes across rollout, log, json, and unhandled extensions (50 files)
    for (let i = 0; i < 50; i += 1) {
      const len = 128 + (rng() % 8192);
      const data = randomBytes(rng, len);
      const rel =
        i < 15
          ? `sessions/2026/12/28/rollout-2026-12-28T01-00-${String(i).padStart(2, '0')}-bin-${i}.jsonl`
          : i < 25
            ? `archived_sessions/bin-${i}.jsonl`
            : i < 33
              ? `log/binary-${i}.log`
              : i < 40
                ? `blob-${i}.json`
                : `unhandled/data-${i}.bin`;
      record(rel, data);
    }

    // 4. Invalid UTF-8 byte sequences (44 files)
    for (let i = 0; i < 44; i += 1) {
      const data = buildInvalidUtf8Buffer(rng, i);
      const rel =
        i < 22
          ? `sessions/2026/12/27/rollout-2026-12-27T02-00-${String(i).padStart(2, '0')}-utf8-${i}.jsonl`
          : i < 30
            ? `log/invalid-utf8-${i}.log`
            : i < 36
              ? `bad-utf8-${i}.json`
              : `skills/bad-utf8-${i}.md`;
      record(rel, data);
    }

    // 5. Deeply nested JSON (valid & unclosed, objects & arrays) (35 files)
    for (let i = 0; i < 35; i += 1) {
      const depth = 250 + (i % 10) * 150;
      const closed = i % 2 === 0;
      const arrayMode = i % 3 === 0;
      const payload = buildDeeplyNestedJson(depth, closed, arrayMode);
      const rel =
        i < 20
          ? `sessions/2026/12/26/rollout-2026-12-26T03-00-${String(i).padStart(2, '0')}-deep-${i}.jsonl`
          : i < 28
            ? `deep-${i}.json`
            : `archived_sessions/deep-${i}.jsonl`;
      record(rel, payload);
    }

    // 6. Truncated / malformed JSONL (45 files)
    for (let i = 0; i < 45; i += 1) {
      const content = buildTruncatedJsonl(rng, i);
      const rel =
        i < 30
          ? `sessions/2026/12/25/rollout-2026-12-25T04-00-${String(i).padStart(2, '0')}-trunc-${i}.jsonl`
          : i < 40
            ? `archived_sessions/trunc-${i}.jsonl`
            : `unhandled/trunc-${i}.dat`;
      record(rel, content);
    }

    expect(created).toBe(TOTAL_FUZZ_FILES);

    const preManifest = await buildManifest(codexDir);
    expect(preManifest).toHaveLength(TOTAL_FUZZ_FILES);

    const oversizedEntry = preManifest.find((e) => e.relPath.includes('oversized-20m.jsonl'));
    expect(oversizedEntry?.size).toBe(OVERSIZED_LINE_BYTES);

    const store = new IndexStore(dbPath);
    try {
      const registry = new AdapterRegistry();
      registry.register(new CodexAdapter());
      const orchestrator = new ScanOrchestrator(store, registry);

      const report = await orchestrator.scanRoot(codexDir);
      expect(report.status).toBe('completed');
      expect(report.filesSeen).toBe(TOTAL_FUZZ_FILES);
      expect(report.filesParsed + report.filesFallback + report.filesFailed).toBe(TOTAL_FUZZ_FILES);
    } finally {
      store.close();
    }

    const postManifest = await buildManifest(codexDir);
    expect(postManifest).toEqual(preManifest);
  }, 60_000);
});
