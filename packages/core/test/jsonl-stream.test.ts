import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  streamJsonlLines,
  type JsonlLineResult,
} from '../src/adapters/jsonl-stream.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'turnstile-jsonl-'));
  tempDirs.push(dir);
  return dir;
}

async function collectLines(
  filePath: string,
  options?: { maxLineBytes?: number; chunkSize?: number; signal?: AbortSignal },
): Promise<JsonlLineResult[]> {
  const results: JsonlLineResult[] = [];
  for await (const item of streamJsonlLines(filePath, options)) {
    results.push(item);
  }
  return results;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('streamJsonlLines', () => {
  it('parses normal JSONL lines, strips CRLF, and skips blank lines', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'normal.jsonl');
    await fs.writeFile(
      filePath,
      '{"a":1}\r\n\r\n{"b":"two"}\n   \n{"c":true}\n',
      'utf8',
    );

    const results = await collectLines(filePath, { chunkSize: 16 });
    expect(results).toEqual([
      { lineNumber: 1, parsed: { a: 1 } },
      { lineNumber: 3, parsed: { b: 'two' } },
      { lineNumber: 5, parsed: { c: true } },
    ]);
  });

  it('reports truncated_json for a truncated final line without trailing newline', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'truncated.jsonl');
    await fs.writeFile(
      filePath,
      '{"ok":1}\n{"partial":"abc',
      'utf8',
    );

    const results = await collectLines(filePath);
    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({ lineNumber: 1, parsed: { ok: 1 } });
    expect(results[1]).toMatchObject({
      lineNumber: 2,
      error: 'truncated_json',
      rawExcerpt: '{"partial":"abc',
    });
    expect(results[1]?.parsed).toBeUndefined();
  });

  it('reports invalid_json for a malformed middle line and continues streaming', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'malformed.jsonl');
    await fs.writeFile(
      filePath,
      '{"first":true}\n{not valid json}\n[1,2,3]\n{"last":true}\n',
      'utf8',
    );

    const results = await collectLines(filePath);
    expect(results).toHaveLength(4);
    expect(results[0]).toEqual({ lineNumber: 1, parsed: { first: true } });
    expect(results[1]).toMatchObject({
      lineNumber: 2,
      error: 'invalid_json',
      rawExcerpt: '{not valid json}',
    });
    expect(results[2]).toMatchObject({
      lineNumber: 3,
      error: 'invalid_json',
      rawExcerpt: '[1,2,3]',
    });
    expect(results[3]).toEqual({ lineNumber: 4, parsed: { last: true } });
  });

  it('discards oversized 10 MiB single line without blowing memory and emits truncated error', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'huge.jsonl');
    const prefix = '{"big":"';
    const tenMiBPayload = 'x'.repeat(10 * 1024 * 1024);
    const suffix = '"}\n';

    const fh = await fs.open(filePath, 'w');
    try {
      await fh.write('{"before":1}\n');
      await fh.write(prefix);
      const chunk = Buffer.alloc(65536, 'x');
      let remaining = tenMiBPayload.length;
      while (remaining > 0) {
        const writeLen = Math.min(remaining, chunk.length);
        await fh.write(chunk, 0, writeLen);
        remaining -= writeLen;
      }
      await fh.write(suffix);
      await fh.write('{"after":2}\n');
    } finally {
      await fh.close();
    }

    const results = await collectLines(filePath);
    expect(results).toHaveLength(3);
    expect(results[0]).toEqual({ lineNumber: 1, parsed: { before: 1 } });
    expect(results[1]?.lineNumber).toBe(2);
    expect(results[1]?.truncated).toBe(true);
    expect(results[1]?.error).toBe('line_exceeds_max_bytes');
    expect(results[1]?.rawExcerpt).toBeDefined();
    expect(results[1]?.rawExcerpt?.length).toBe(1024);
    expect(results[1]?.rawExcerpt?.startsWith(prefix)).toBe(true);
    expect(results[1]?.parsed).toBeUndefined();
    expect(results[2]).toEqual({ lineNumber: 3, parsed: { after: 2 } });
  });

  it('handles oversized final line without trailing newline', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'huge-eof.jsonl');
    const huge = `{"k":"${'z'.repeat(2048)}"}`;
    await fs.writeFile(filePath, huge, 'utf8');

    const results = await collectLines(filePath, { maxLineBytes: 512, chunkSize: 128 });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      lineNumber: 1,
      truncated: true,
      error: 'line_exceeds_max_bytes',
      isEof: true,
    });
    expect(results[0]?.rawExcerpt).toHaveLength(1024);
  });

  it('strips leading UTF-8 BOM on line 1 even with 1-byte chunks', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'bom.jsonl');
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    await fs.writeFile(filePath, Buffer.concat([bom, Buffer.from('{"a":1}\n{"b":2}', 'utf8')]));

    const results = await collectLines(filePath, { chunkSize: 1 });
    expect(results).toEqual([
      { lineNumber: 1, parsed: { a: 1 } },
      { lineNumber: 2, parsed: { b: 2 }, isEof: true },
    ]);
  });

  it('trims incomplete trailing UTF-8 bytes at the 1024-byte rawExcerpt boundary', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'utf8-split.jsonl');
    // 1023 ASCII bytes + 4-byte emoji (so byte 1024 cuts mid-codepoint) + rest
    const prefix = `{"k":"${'a'.repeat(1017)}`; // 1023 bytes
    const content = `${prefix}\u{1F600}${'z'.repeat(1000)}"}\n`;
    await fs.writeFile(filePath, content, 'utf8');

    const results = await collectLines(filePath, { maxLineBytes: 512 });
    expect(results).toHaveLength(1);
    expect(results[0]?.error).toBe('line_exceeds_max_bytes');
    expect(results[0]?.isEof).toBeUndefined();
    expect(results[0]?.rawExcerpt).not.toContain('\uFFFD');
    expect(results[0]?.rawExcerpt?.length).toBe(1023);
  });

  it('emits invalid_json (not truncated_json) for valid non-object JSON values at EOF', async () => {
    const dir = await makeTempDir();
    for (const value of ['null', '[1,2,3]', '42', '"hi"']) {
      const filePath = path.join(dir, `non-obj-${value.length}.jsonl`);
      await fs.writeFile(filePath, value, 'utf8');
      const results = await collectLines(filePath);
      expect(results).toEqual([
        {
          lineNumber: 1,
          rawExcerpt: value,
          error: 'invalid_json',
          isEof: true,
        },
      ]);
    }
  });

  it('rejects FIFO non-blockingly and respects AbortSignal', async () => {
    const dir = await makeTempDir();
    if (process.platform !== 'win32') {
      const fifoPath = path.join(dir, 'pipe.jsonl');
      execFileSync('mkfifo', [fifoPath]);
      await expect(collectLines(fifoPath)).rejects.toThrow(/Not a regular file/);
    }

    const filePath = path.join(dir, 'abort.jsonl');
    await fs.writeFile(filePath, '{"a":1}\n', 'utf8');
    const controller = new AbortController();
    controller.abort();
    await expect(collectLines(filePath, { signal: controller.signal })).rejects.toThrow();
  });
});
