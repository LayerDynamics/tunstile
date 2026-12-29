import { openRegularFileReadStream } from '../scanner/walker.js';

const DEFAULT_MAX_LINE_BYTES = 4 * 1024 * 1024;
const DEFAULT_CHUNK_SIZE = 65536;
const OVERSIZED_EXCERPT_BYTES = 1024;
const ERROR_EXCERPT_CHARS = 512;

export interface JsonlLineResult {
  lineNumber: number;
  parsed?: Record<string, unknown>;
  /** Unredacted excerpt of malformed or oversized line content; callers must redact before persisting. */
  rawExcerpt?: string;
  truncated?: boolean;
  error?: string;
  /** True when emitted at EOF without a trailing newline (`0x0A`). */
  isEof?: boolean;
}

/**
 * Removes incomplete trailing multi-byte UTF-8 continuation/lead bytes so decoding
 * a byte-sliced buffer does not produce a trailing replacement character (`\uFFFD`).
 */
export function trimIncompleteUtf8Tail(buf: Buffer): Buffer {
  let end = buf.length;
  let back = 0;
  while (end > 0 && back < 4) {
    const b = buf[end - 1]!;
    if ((b & 0x80) === 0) {
      return buf;
    }
    if ((b & 0xc0) === 0xc0) {
      const expectedLen =
        (b & 0xe0) === 0xc0 ? 2 : (b & 0xf0) === 0xe0 ? 3 : (b & 0xf8) === 0xf0 ? 4 : 1;
      const actualLen = buf.length - (end - 1);
      if (actualLen < expectedLen) {
        return buf.subarray(0, end - 1);
      }
      return buf;
    }
    end -= 1;
    back += 1;
  }
  return buf;
}

function stripLeadingBom(buf: Buffer): Buffer {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3);
  }
  return buf;
}

function appendExcerpt(
  excerptChunks: Buffer[],
  excerptBytes: number,
  slice: Buffer,
): number {
  const remaining = OVERSIZED_EXCERPT_BYTES - excerptBytes;
  if (remaining <= 0 || slice.length === 0) {
    return excerptBytes;
  }
  const toCopy = Math.min(remaining, slice.length);
  excerptChunks.push(Buffer.from(slice.subarray(0, toCopy)));
  return excerptBytes + toCopy;
}

function finalizeLine(
  lineNumber: number,
  chunks: Buffer[],
  discarding: boolean,
  excerptChunks: Buffer[],
  isEof: boolean,
): JsonlLineResult | null {
  if (discarding) {
    let rawBuf: Buffer = Buffer.concat(excerptChunks).subarray(0, OVERSIZED_EXCERPT_BYTES);
    if (lineNumber === 1) {
      rawBuf = stripLeadingBom(rawBuf);
    }
    const rawExcerpt = trimIncompleteUtf8Tail(rawBuf).toString('utf8');
    return {
      lineNumber,
      truncated: true,
      rawExcerpt,
      error: 'line_exceeds_max_bytes',
      ...(isEof ? { isEof: true } : {}),
    };
  }

  let buf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
  if (lineNumber === 1) {
    buf = stripLeadingBom(buf);
  }
  if (buf.length > 0 && buf[buf.length - 1] === 0x0d) {
    buf = buf.subarray(0, buf.length - 1);
  }

  const lineStr = buf.toString('utf8');
  if (lineStr.trim().length === 0) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(lineStr);
  } catch {
    return {
      lineNumber,
      rawExcerpt: lineStr.slice(0, ERROR_EXCERPT_CHARS),
      error: isEof ? 'truncated_json' : 'invalid_json',
      ...(isEof ? { isEof: true } : {}),
    };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      lineNumber,
      rawExcerpt: lineStr.slice(0, ERROR_EXCERPT_CHARS),
      error: 'invalid_json',
      ...(isEof ? { isEof: true } : {}),
    };
  }

  return {
    lineNumber,
    parsed: parsed as Record<string, unknown>,
    ...(isEof ? { isEof: true } : {}),
  };
}

/**
 * Streams a JSONL file line-by-line using byte-level 0x0A scanning and bounded per-line memory.
 * Lines exceeding `maxLineBytes` are discarded after retaining the first 1024 bytes as `rawExcerpt`.
 * Note: emitted `rawExcerpt` values are unredacted; callers must redact them before persisting.
 */
export async function* streamJsonlLines(
  filePath: string,
  options?: { maxLineBytes?: number; chunkSize?: number; signal?: AbortSignal },
): AsyncGenerator<JsonlLineResult> {
  const maxLineBytes = options?.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  const chunkSize = options?.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const signal = options?.signal;

  signal?.throwIfAborted();
  const streamOptions: { highWaterMark: number; signal?: AbortSignal } = {
    highWaterMark: chunkSize,
  };
  if (signal !== undefined) {
    streamOptions.signal = signal;
  }
  const stream = await openRegularFileReadStream(filePath, streamOptions);

  let lineNumber = 1;
  let chunks: Buffer[] = [];
  let lineBytes = 0;
  let discarding = false;
  let excerptChunks: Buffer[] = [];
  let excerptBytes = 0;

  for await (const rawChunk of stream) {
    signal?.throwIfAborted();
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    let offset = 0;

    while (offset < chunk.length) {
      const nlIdx = chunk.indexOf(0x0a, offset);
      const sliceEnd = nlIdx === -1 ? chunk.length : nlIdx;
      const slice = chunk.subarray(offset, sliceEnd);

      if (slice.length > 0) {
        if (discarding) {
          excerptBytes = appendExcerpt(excerptChunks, excerptBytes, slice);
        } else if (lineBytes + slice.length > maxLineBytes) {
          discarding = true;
          excerptChunks = [];
          excerptBytes = 0;
          for (const existing of chunks) {
            excerptBytes = appendExcerpt(excerptChunks, excerptBytes, existing);
          }
          chunks = [];
          excerptBytes = appendExcerpt(excerptChunks, excerptBytes, slice);
          lineBytes += slice.length;
        } else {
          chunks.push(Buffer.from(slice));
          lineBytes += slice.length;
        }
      }

      if (nlIdx === -1) {
        break;
      }

      const result = finalizeLine(lineNumber, chunks, discarding, excerptChunks, false);
      lineNumber += 1;
      chunks = [];
      lineBytes = 0;
      discarding = false;
      excerptChunks = [];
      excerptBytes = 0;

      if (result) {
        yield result;
      }

      offset = nlIdx + 1;
    }
  }

  if (discarding || lineBytes > 0) {
    const result = finalizeLine(lineNumber, chunks, discarding, excerptChunks, true);
    if (result) {
      yield result;
    }
  }
}
