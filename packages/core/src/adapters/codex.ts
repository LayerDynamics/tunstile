import * as crypto from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { openRegularFileReadStream } from '../scanner/walker.js';
import { isSensitiveFilename, redactSecrets } from '../security/redact.js';
import type {
  EventRecord,
  EventType,
  ExtractedFileBundle,
  FileCategory,
  SessionOutcome,
  SessionRecord,
  ToolCallRecord,
  UsageRecord,
  WorkspaceRecord,
} from '../types.js';
import { GenericAdapter } from './generic.js';
import { streamJsonlLines, trimIncompleteUtf8Tail } from './jsonl-stream.js';
import type { AdapterFileInput, ProviderAdapter } from './types.js';

const BATCH_SIZE = 500;
const MAX_WARNINGS = 100;
const MAX_PENDING_CALLS = 10_000;
const MAX_WORKSPACES = 10_000;
const MAX_FIELD_LEN = 256;
const MAX_CWD_LEN = 4096;
const MAX_SAFE_EXIT_CODE = 2_147_483_647;
const EXCERPT_READ_BYTES = 4096;
const EXCERPT_READ_OVERLAP_BYTES = 256;
const EXCERPT_MAX_CHARS = 512;
const PAYLOAD_REDACT_WINDOW = 16_384;

const ROLLOUT_PATH_RE =
  /^(?:sessions\/(?:.+\/)?rollout-[^/]*\.jsonl|archived_sessions\/.+\.jsonl)$/i;
const ROLLOUT_SESSION_ID_RE =
  /(?:^|\/)rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+)\.jsonl$/i;
const AUTH_JSON_RE = /(?:^|\/)auth\.json$/i;
const LOG_PATH_RE = /^(?:log\/.+|.+\.log)$/i;
const ARTIFACT_PATH_RE = /^(?:skills|prompts)\/.+/i;
const JSON_CONFIG_RE = /^[^/]+\.json$/i;
const EXIT_CODE_RE = /^\s*Exit code:\s*(-?\d+)\b/i;
const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:Z|[+-]\d{2}:\d{2})?)?$/i;
const CODEX_CONFIG_INDICATOR_RE =
  /^\s*(?:model|approval_policy|sandbox_mode|mcp_servers|notify|model_reasoning_effort)\b|^\s*\[(?:mcp_servers|projects|profiles|notice|features)\b/m;
const MODEL_SUFFIX_STRIP_RE = /(?:-\d{4}-\d{2}-\d{2}|-codex|-preview)$/i;

interface TokenPricing {
  in: number;
  cachedIn: number;
  out: number;
}

const CODEX_MODEL_PRICING: Readonly<Record<string, TokenPricing>> = {
  'gpt-5.4': { in: 2.5, cachedIn: 0.25, out: 15.0 },
  'gpt-5': { in: 1.25, cachedIn: 0.125, out: 10.0 },
  o3: { in: 2.0, cachedIn: 0.5, out: 8.0 },
  'o4-mini': { in: 1.1, cachedIn: 0.275, out: 4.4 },
  'gpt-4.1': { in: 2.0, cachedIn: 0.5, out: 8.0 },
  'gpt-4o': { in: 2.5, cachedIn: 1.25, out: 10.0 },
};

type CodexRoute =
  | 'rollout'
  | 'history'
  | 'config_toml'
  | 'auth_json'
  | 'log'
  | 'artifact'
  | 'json_config'
  | 'unhandled';

interface PendingToolCall {
  callId: string | null;
  toolName: string;
  startedAt: string | null;
  eventOrdinal: number;
}

interface TokenCounts {
  tokensIn: number;
  tokensCachedIn: number;
  tokensOut: number;
  tokensReasoning: number;
}

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function normalizeCwd(cwd: string): string {
  const normalized = cwd.replace(/\\/g, '/');
  if (/^[A-Za-z]:\/+$/.test(normalized)) {
    return `${normalized.slice(0, 2)}/`;
  }
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.replace(/\/+$/, '') || '/';
  }
  return normalized;
}

function capString(value: string | null, maxLen: number): string | null {
  if (value === null) {
    return null;
  }
  return value.length > maxLen ? value.slice(0, maxLen) : value;
}

function sha256Prefix16(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, 16);
}

function matchRoute(relPath: string): CodexRoute {
  const norm = normalizeRelPath(relPath);
  const lower = norm.toLowerCase();

  if (AUTH_JSON_RE.test(norm)) {
    return 'auth_json';
  }
  if (ROLLOUT_PATH_RE.test(norm)) {
    return 'rollout';
  }
  if (lower === 'history.jsonl') {
    return 'history';
  }
  if (lower === 'config.toml') {
    return 'config_toml';
  }
  if (LOG_PATH_RE.test(norm)) {
    return 'log';
  }
  if (ARTIFACT_PATH_RE.test(norm)) {
    return 'artifact';
  }
  if (JSON_CONFIG_RE.test(norm)) {
    return 'json_config';
  }
  return 'unhandled';
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function asNonNegativeInt(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.min(Number.MAX_SAFE_INTEGER, Math.round(value));
  }
  return 0;
}

function parseTimestamp(value: unknown): string | null {
  if (typeof value === 'string') {
    const m = ISO_TIMESTAMP_RE.exec(value);
    if (!m) {
      return null;
    }
    const year = Number.parseInt(m[1]!, 10);
    const month = Number.parseInt(m[2]!, 10);
    const day = Number.parseInt(m[3]!, 10);
    const checkDate = new Date(Date.UTC(year, month - 1, day));
    if (
      checkDate.getUTCFullYear() !== year ||
      checkDate.getUTCMonth() !== month - 1 ||
      checkDate.getUTCDate() !== day
    ) {
      return null;
    }
    if (m[4] !== undefined) {
      const hour = Number.parseInt(m[4], 10);
      const minute = Number.parseInt(m[5]!, 10);
      const second = m[6] !== undefined ? Number.parseInt(m[6], 10) : 0;
      if (hour > 23 || minute > 59 || second > 59) {
        return null;
      }
    }
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) {
      return new Date(ms).toISOString();
    }
    return null;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value;
    if (Number.isFinite(ms) && Math.abs(ms) <= 8.64e15) {
      const date = new Date(ms);
      const utcYear = date.getUTCFullYear();
      if (utcYear >= 2000 && utcYear <= 2100) {
        return date.toISOString();
      }
    }
    return null;
  }
  return null;
}

function lookupModelPricing(model: string): TokenPricing | undefined {
  let key = model.toLowerCase();
  const exact = CODEX_MODEL_PRICING[key];
  if (exact) {
    return exact;
  }
  // Only strip dated or -codex/-preview suffixes so variants like o3-mini stay distinct from o3.
  while (true) {
    const stripped = key.replace(MODEL_SUFFIX_STRIP_RE, '');
    if (stripped === key) {
      return undefined;
    }
    key = stripped;
    const match = CODEX_MODEL_PRICING[key];
    if (match) {
      return match;
    }
  }
}

function estimateCodexCost(
  model: string | null,
  tokensIn: number,
  tokensCachedIn: number,
  tokensOut: number,
): number | null {
  if (!model) {
    return null;
  }
  const rate = lookupModelPricing(model);
  if (!rate) {
    return null;
  }
  const effectiveCachedIn = Math.min(tokensIn, tokensCachedIn);
  const billableIn = Math.max(0, tokensIn - effectiveCachedIn);
  const cost =
    (billableIn * rate.in + effectiveCachedIn * rate.cachedIn + tokensOut * rate.out) / 1_000_000;
  return Number.isFinite(cost) ? cost : null;
}

function readTokenCounts(obj: Record<string, unknown>): TokenCounts {
  return {
    tokensIn: asNonNegativeInt(obj.input_tokens),
    tokensCachedIn: asNonNegativeInt(obj.cached_input_tokens),
    tokensOut: asNonNegativeInt(obj.output_tokens),
    tokensReasoning: asNonNegativeInt(obj.reasoning_output_tokens),
  };
}

function isSameTokenCounts(a: TokenCounts, b: TokenCounts): boolean {
  return (
    a.tokensIn === b.tokensIn &&
    a.tokensCachedIn === b.tokensCachedIn &&
    a.tokensOut === b.tokensOut &&
    a.tokensReasoning === b.tokensReasoning
  );
}

function isTokenCountsGte(a: TokenCounts, b: TokenCounts): boolean {
  return (
    a.tokensIn >= b.tokensIn &&
    a.tokensCachedIn >= b.tokensCachedIn &&
    a.tokensOut >= b.tokensOut &&
    a.tokensReasoning >= b.tokensReasoning
  );
}

function lastWhitespaceIndex(text: string): number {
  for (let i = text.length - 1; i >= 0; i -= 1) {
    const ch = text.charCodeAt(i);
    if (ch === 32 || ch === 10 || ch === 13 || ch === 9) {
      return i;
    }
  }
  return -1;
}

function redactPayloadExcerpt(value: unknown): string {
  const raw = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  if (raw.length > PAYLOAD_REDACT_WINDOW && !raw.includes('-----BEGIN ')) {
    let cut = PAYLOAD_REDACT_WINDOW;
    const lastCode = raw.charCodeAt(cut - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      cut -= 1;
    }
    return redactSecrets(raw.slice(0, cut), EXCERPT_MAX_CHARS).text;
  }
  return redactSecrets(raw, EXCERPT_MAX_CHARS).text;
}

async function readBoundedExcerpt(
  absPath: string,
  maxBytes = EXCERPT_READ_BYTES,
  signal?: AbortSignal,
): Promise<string> {
  const readLimit = maxBytes + EXCERPT_READ_OVERLAP_BYTES;
  const chunks: Buffer[] = [];
  let collected = 0;
  const stream = await openRegularFileReadStream(absPath, {
    start: 0,
    end: readLimit - 1,
    ...(signal !== undefined ? { signal } : {}),
  });
  for await (const rawChunk of stream) {
    signal?.throwIfAborted();
    const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    const remaining = readLimit - collected;
    if (remaining <= 0) {
      break;
    }
    if (buf.length <= remaining) {
      chunks.push(buf);
      collected += buf.length;
    } else {
      chunks.push(buf.subarray(0, remaining));
      collected += remaining;
      break;
    }
  }
  const combined = Buffer.concat(chunks);
  const wasTruncated = combined.length >= readLimit;
  let raw = trimIncompleteUtf8Tail(combined).toString('utf8');
  if (wasTruncated) {
    const wsIdx = lastWhitespaceIndex(raw);
    if (wsIdx >= 0) {
      raw = raw.slice(0, wsIdx);
    }
  }
  return redactSecrets(raw, EXCERPT_MAX_CHARS).text;
}

function makeEmptyBundle(): ExtractedFileBundle {
  return {
    workspaces: [],
    sessions: [],
    events: [],
    toolCalls: [],
    artifacts: [],
    usage: [],
  };
}

function isSafeExitCode(val: unknown): val is number {
  return (
    typeof val === 'number' && Number.isSafeInteger(val) && Math.abs(val) <= MAX_SAFE_EXIT_CODE
  );
}

function parseExitStatus(payload: Record<string, unknown>): {
  exitStatus: number;
  isError: boolean;
} {
  const rawOutput = payload.output;
  const outputStr =
    typeof rawOutput === 'string' ? rawOutput : JSON.stringify(rawOutput ?? '');

  if (isSafeExitCode(payload.exit_code)) {
    const exitStatus = Math.trunc(payload.exit_code);
    return { exitStatus, isError: exitStatus !== 0 || payload.is_error === true };
  }

  const metadataExit = asRecord(payload.metadata)?.exit_code;
  if (isSafeExitCode(metadataExit)) {
    const exitStatus = Math.trunc(metadataExit);
    return { exitStatus, isError: exitStatus !== 0 || payload.is_error === true };
  }

  if (typeof rawOutput === 'string' && rawOutput.trimStart().startsWith('{')) {
    try {
      const parsedOut = asRecord(JSON.parse(rawOutput));
      const nestedExit = asRecord(parsedOut?.metadata)?.exit_code;
      if (isSafeExitCode(nestedExit)) {
        const exitStatus = Math.trunc(nestedExit);
        return { exitStatus, isError: exitStatus !== 0 || payload.is_error === true };
      }
    } catch {
      // ignore non-JSON output starting with '{'
    }
  }

  const match = EXIT_CODE_RE.exec(outputStr);
  if (match?.[1] !== undefined) {
    const parsedInt = Number.parseInt(match[1], 10);
    if (isSafeExitCode(parsedInt)) {
      return { exitStatus: parsedInt, isError: parsedInt !== 0 || payload.is_error === true };
    }
  }

  if (payload.is_error === true || outputStr.trimStart().startsWith('Error:')) {
    return { exitStatus: 1, isError: true };
  }

  return { exitStatus: 0, isError: false };
}

function computeDurationMs(startedAt: string | null, endedAt: string | null): number | null {
  if (!startedAt || !endedAt) {
    return null;
  }
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(endedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return null;
  }
  return Math.max(0, endMs - startMs);
}

async function exists(targetPath: string, requireDirectory = false): Promise<boolean> {
  try {
    const st = await fsp.stat(targetPath);
    return requireDirectory ? st.isDirectory() : true;
  } catch (err) {
    const code = err instanceof Error && 'code' in err ? err.code : undefined;
    if (
      code === 'ENOENT' ||
      code === 'EACCES' ||
      code === 'EPERM' ||
      code === 'ENOTDIR' ||
      code === 'ELOOP' ||
      code === 'ENAMETOOLONG' ||
      code === 'EIO' ||
      code === 'ESTALE'
    ) {
      return false;
    }
    throw err;
  }
}

async function hasCodexConfigIndicator(configPath: string): Promise<boolean> {
  try {
    const stream = await openRegularFileReadStream(configPath, {
      start: 0,
      end: EXCERPT_READ_BYTES - 1,
    });
    const chunks: Buffer[] = [];
    let collected = 0;
    for await (const rawChunk of stream) {
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      const remaining = EXCERPT_READ_BYTES - collected;
      if (remaining <= 0) {
        break;
      }
      chunks.push(buf.length <= remaining ? buf : buf.subarray(0, remaining));
      collected += Math.min(buf.length, remaining);
    }
    const text = trimIncompleteUtf8Tail(Buffer.concat(chunks)).toString('utf8');
    return CODEX_CONFIG_INDICATOR_RE.test(text);
  } catch {
    return false;
  }
}

export class CodexAdapter implements ProviderAdapter {
  readonly id = 'codex';
  readonly name = 'Codex';
  readonly folderSignature = '.codex';
  readonly schemaVersion = '1.0.0';

  private readonly generic = new GenericAdapter();

  async detect(rootPath: string): Promise<boolean> {
    const resolved = path.resolve(rootPath);
    if (path.basename(resolved) === '.codex') {
      return true;
    }
    if (await exists(path.join(resolved, 'sessions'), true)) {
      return true;
    }
    if (await exists(path.join(resolved, 'history.jsonl'))) {
      return true;
    }
    const configPath = path.join(resolved, 'config.toml');
    if ((await exists(configPath)) && (await hasCodexConfigIndicator(configPath))) {
      return true;
    }
    return false;
  }

  classify(relPath: string): FileCategory {
    switch (matchRoute(relPath)) {
      case 'rollout':
      case 'history':
        return 'sessions';
      case 'config_toml':
      case 'auth_json':
      case 'json_config':
        return 'config';
      case 'log':
        return 'logs';
      case 'artifact':
        return 'artifacts';
      case 'unhandled':
        return this.generic.classify(relPath);
    }
  }

  canParse(relPath: string): boolean {
    return matchRoute(relPath) !== 'unhandled';
  }

  async *parse(file: AdapterFileInput): AsyncGenerator<ExtractedFileBundle> {
    const route = matchRoute(file.relPath);

    switch (route) {
      case 'auth_json': {
        yield {
          ...makeEmptyBundle(),
          fileExcerpt: '[REDACTED:AUTH_FILE]',
        };
        return;
      }
      case 'config_toml':
      case 'log':
      case 'json_config': {
        if (isSensitiveFilename(file.relPath)) {
          yield {
            ...makeEmptyBundle(),
            fileExcerpt: '[REDACTED:SENSITIVE_FILE]',
          };
          return;
        }
        const fileExcerpt = await readBoundedExcerpt(file.absPath, EXCERPT_READ_BYTES, file.signal);
        yield {
          ...makeEmptyBundle(),
          fileExcerpt,
        };
        return;
      }
      case 'artifact': {
        const normalized = normalizeRelPath(file.relPath);
        const ext = path.posix.extname(normalized).replace(/^\./, '').toLowerCase();
        yield {
          ...makeEmptyBundle(),
          artifacts: [
            {
              fileId: file.fileId,
              sessionId: null,
              linkConfidence: 'unlinked',
              artifactType: ext || 'binary',
              size: file.size,
            },
          ],
        };
        return;
      }
      case 'history': {
        yield* this.parseHistory(file);
        return;
      }
      case 'rollout': {
        yield* this.parseRollout(file);
        return;
      }
      case 'unhandled': {
        return;
      }
    }
  }

  private async *parseHistory(file: AdapterFileInput): AsyncGenerator<ExtractedFileBundle> {
    const fallbackTs = new Date(file.mtimeMs).toISOString();
    let events: EventRecord[] = [];
    let warnings: string[] = [];
    let emittedWarnings = 0;
    let warningOverflowRecorded = false;
    let ordinal = 0;

    const pushWarning = (msg: string): void => {
      if (emittedWarnings < MAX_WARNINGS) {
        warnings.push(redactSecrets(msg, EXCERPT_MAX_CHARS).text);
        emittedWarnings += 1;
      } else if (!warningOverflowRecorded) {
        warningOverflowRecorded = true;
        warnings.push(`additional warnings suppressed (cap ${MAX_WARNINGS})`);
      }
    };

    for await (const line of streamJsonlLines(
      file.absPath,
      file.signal !== undefined ? { signal: file.signal } : undefined,
    )) {
      if (line.error || !line.parsed) {
        pushWarning(`line ${line.lineNumber}: ${line.error ?? 'invalid_line'}`);
        continue;
      }

      const obj = line.parsed;
      const timestamp = parseTimestamp(obj.ts ?? obj.timestamp) ?? fallbackTs;
      const sessionId = capString(asNonEmptyString(obj.session_id ?? obj.sessionId), MAX_FIELD_LEN);
      const text = obj.text ?? obj.prompt ?? obj;
      const payloadExcerpt = redactPayloadExcerpt(text);

      events.push({
        fileId: file.fileId,
        sessionId,
        rawSessionId: sessionId,
        ordinal,
        timestamp,
        type: 'prompt_history',
        payloadExcerpt,
      });
      ordinal += 1;

      if (events.length >= BATCH_SIZE) {
        const bundle: ExtractedFileBundle = { ...makeEmptyBundle(), events };
        if (warnings.length > 0) {
          bundle.warnings = warnings;
        }
        yield bundle;
        events = [];
        warnings = [];
      }
    }

    if (events.length > 0 || warnings.length > 0) {
      const bundle: ExtractedFileBundle = { ...makeEmptyBundle(), events };
      if (warnings.length > 0) {
        bundle.warnings = warnings;
      }
      yield bundle;
    }
  }

  private async *parseRollout(file: AdapterFileInput): AsyncGenerator<ExtractedFileBundle> {
    const normalizedRel = normalizeRelPath(file.relPath);
    const filenameMatch = ROLLOUT_SESSION_ID_RE.exec(normalizedRel);
    let sessionId =
      capString(filenameMatch?.[1] ?? null, MAX_FIELD_LEN) ?? sha256Prefix16(normalizedRel);
    let sessionIdLocked = false;
    let workspaceId: string | null = null;
    let model: string | null = null;
    let cliVersion: string | null = null;
    let originator: string | null = null;

    const fallbackTs = new Date(file.mtimeMs).toISOString();
    let startedAt: string | null = null;
    let endedAt: string | null = null;

    const emittedWorkspaceIds = new Set<string>();
    let workspaceOverflowWarned = false;
    const pendingCalls = new Map<string, PendingToolCall>();
    const lastFailureByTool = new Map<string, { endedAtMs: number | null }>();
    let prevTotalUsage: TokenCounts = {
      tokensIn: 0,
      tokensCachedIn: 0,
      tokensOut: 0,
      tokensReasoning: 0,
    };
    let emittedUsageCount = 0;

    let linesSeen = 0;
    let errorCount = 0;
    let unresolvedError = false;
    let sawTurnAborted = false;
    let sawTaskComplete = false;
    let sawUserMessage = false;
    let sawToolCall = false;
    let sawTruncatedFinalLine = false;
    let evictedUnmatchedCount = 0;
    let lastResponseItemType: string | null = null;
    let lastResponseItemRole: string | null = null;

    let ordinal = 0;
    let workspaces: WorkspaceRecord[] = [];
    let events: EventRecord[] = [];
    let toolCalls: ToolCallRecord[] = [];
    let usage: UsageRecord[] = [];
    let warnings: string[] = [];
    let emittedWarnings = 0;
    let warningOverflowRecorded = false;

    const pushWarning = (msg: string): void => {
      if (emittedWarnings < MAX_WARNINGS) {
        warnings.push(redactSecrets(msg, EXCERPT_MAX_CHARS).text);
        emittedWarnings += 1;
      } else if (!warningOverflowRecorded) {
        warningOverflowRecorded = true;
        warnings.push(`additional warnings suppressed (cap ${MAX_WARNINGS})`);
      }
    };

    const recordWorkspace = (rawCwd: string): void => {
      const cappedRaw = capString(rawCwd, MAX_CWD_LEN) ?? rawCwd;
      const cwd = normalizeCwd(cappedRaw);
      const id = sha256Prefix16(`codex:${cwd}`);
      if (!emittedWorkspaceIds.has(id)) {
        if (emittedWorkspaceIds.size >= MAX_WORKSPACES) {
          if (!workspaceOverflowWarned) {
            workspaceOverflowWarned = true;
            pushWarning(`workspace cap (${MAX_WORKSPACES}) exceeded; additional workspaces skipped`);
          }
          return;
        }
        emittedWorkspaceIds.add(id);
        workspaces.push({ id, path: cwd, providerId: this.id });
      }
      workspaceId = id;
    };

    const pushEvent = (type: EventType, timestamp: string, payloadExcerpt: string): void => {
      sessionIdLocked = true;
      events.push({
        fileId: file.fileId,
        sessionId,
        ordinal,
        timestamp,
        type,
        payloadExcerpt,
      });
      ordinal += 1;
    };

    for await (const line of streamJsonlLines(
      file.absPath,
      file.signal !== undefined ? { signal: file.signal } : undefined,
    )) {
      linesSeen += 1;
      if (line.error || !line.parsed) {
        if (line.error === 'truncated_json') {
          sawTruncatedFinalLine = true;
        } else if (line.error === 'line_exceeds_max_bytes' && line.isEof === true) {
          sawTruncatedFinalLine = true;
        }
        pushWarning(`line ${line.lineNumber}: ${line.error ?? 'invalid_line'}`);
        continue;
      }

      const rec = line.parsed;
      const lineTs = parseTimestamp(rec.timestamp);
      if (lineTs) {
        if (!startedAt || Date.parse(lineTs) < Date.parse(startedAt)) {
          startedAt = lineTs;
        }
        if (!endedAt || Date.parse(lineTs) > Date.parse(endedAt)) {
          endedAt = lineTs;
        }
      }
      const eventTs = lineTs ?? endedAt ?? fallbackTs;

      const recType = asNonEmptyString(rec.type) ?? '';
      const payload = asRecord(rec.payload) ?? {};

      if (recType === 'session_meta') {
        const metaId = capString(asNonEmptyString(payload.id), MAX_FIELD_LEN);
        if (metaId) {
          if (!sessionIdLocked) {
            sessionId = metaId;
          } else if (metaId !== sessionId) {
            pushWarning(
              `line ${line.lineNumber}: ignored late session_meta.id "${metaId}" (locked to "${sessionId}")`,
            );
          }
        }
        const cwd = asNonEmptyString(payload.cwd);
        if (cwd) {
          recordWorkspace(cwd);
        }
        const metaModel = capString(asNonEmptyString(payload.model), MAX_FIELD_LEN);
        if (metaModel && !model) {
          model = metaModel;
        }
        cliVersion = capString(asNonEmptyString(payload.cli_version), MAX_FIELD_LEN) ?? cliVersion;
        originator = capString(asNonEmptyString(payload.originator), MAX_FIELD_LEN) ?? originator;
        pushEvent('session_meta', eventTs, redactPayloadExcerpt(payload));
      } else if (recType === 'turn_context') {
        const cwd = asNonEmptyString(payload.cwd);
        if (cwd) {
          recordWorkspace(cwd);
        }
        const turnModel = capString(asNonEmptyString(payload.model), MAX_FIELD_LEN);
        if (turnModel) {
          model = turnModel;
        }
        pushEvent('turn_context', eventTs, redactPayloadExcerpt(payload));
      } else if (recType === 'response_item') {
        const itemType = asNonEmptyString(payload.type) ?? '';
        lastResponseItemType = itemType;

        if (itemType === 'message') {
          const role = asNonEmptyString(payload.role);
          lastResponseItemRole = role;
          if (role === 'user') {
            sawUserMessage = true;
            sawTaskComplete = false;
            sawTurnAborted = false;
          } else if (role === 'assistant') {
            unresolvedError = false;
          }
          pushEvent('message', eventTs, redactPayloadExcerpt(payload.content ?? payload));
        } else if (itemType === 'reasoning') {
          lastResponseItemRole = null;
          pushEvent('reasoning', eventTs, redactPayloadExcerpt(payload.summary ?? payload));
        } else if (itemType === 'function_call' || itemType === 'custom_tool_call') {
          lastResponseItemRole = null;
          sawToolCall = true;
          sawTaskComplete = false;
          const callId = capString(asNonEmptyString(payload.call_id), MAX_FIELD_LEN);
          const toolName = capString(asNonEmptyString(payload.name), MAX_FIELD_LEN) ?? 'unknown';
          const key = callId ?? `unkeyed:${ordinal}`;
          if (callId && pendingCalls.has(key)) {
            const duplicate = pendingCalls.get(key)!;
            pendingCalls.delete(key);
            evictedUnmatchedCount += 1;
            sessionIdLocked = true;
            toolCalls.push({
              fileId: file.fileId,
              eventId: null,
              sessionId,
              callId: duplicate.callId,
              toolName: duplicate.toolName,
              startedAt: duplicate.startedAt,
              endedAt: null,
              durationMs: null,
              exitStatus: null,
              isError: false,
              isRetry: false,
            });
          } else if (pendingCalls.size >= MAX_PENDING_CALLS && !pendingCalls.has(key)) {
            const oldestKey = pendingCalls.keys().next().value;
            if (oldestKey !== undefined) {
              const evicted = pendingCalls.get(oldestKey)!;
              pendingCalls.delete(oldestKey);
              evictedUnmatchedCount += 1;
              sessionIdLocked = true;
              toolCalls.push({
                fileId: file.fileId,
                eventId: null,
                sessionId,
                callId: evicted.callId,
                toolName: evicted.toolName,
                startedAt: evicted.startedAt,
                endedAt: null,
                durationMs: null,
                exitStatus: null,
                isError: false,
                isRetry: false,
              });
              pushWarning(
                `line ${line.lineNumber}: pending tool call cap (${MAX_PENDING_CALLS}) exceeded; flushed oldest unmatched call`,
              );
            }
          }
          pendingCalls.set(key, {
            callId,
            toolName,
            startedAt: lineTs,
            eventOrdinal: ordinal,
          });
          pushEvent(
            'tool_call',
            eventTs,
            redactPayloadExcerpt({
              name: toolName,
              call_id: callId,
              arguments: payload.arguments ?? payload.input,
            }),
          );
        } else if (
          itemType === 'function_call_output' ||
          itemType === 'custom_tool_call_output'
        ) {
          lastResponseItemRole = null;
          const callId = capString(asNonEmptyString(payload.call_id), MAX_FIELD_LEN);
          const pending = callId ? pendingCalls.get(callId) : undefined;
          if (callId && pending) {
            pendingCalls.delete(callId);
          }

          const toolName =
            pending?.toolName ?? capString(asNonEmptyString(payload.name), MAX_FIELD_LEN) ?? 'unknown';
          const callStartedAt = pending?.startedAt ?? null;
          const callEndedAt = lineTs;
          const durationMs = computeDurationMs(callStartedAt, callEndedAt);
          const { exitStatus, isError } = parseExitStatus(payload);

          const prevFailure = lastFailureByTool.get(toolName);
          const startMs = callStartedAt ? Date.parse(callStartedAt) : NaN;
          const isRetry =
            prevFailure !== undefined &&
            (!Number.isFinite(startMs) ||
              prevFailure.endedAtMs === null ||
              startMs >= prevFailure.endedAtMs);
          if (isError) {
            const endMs = callEndedAt ? Date.parse(callEndedAt) : NaN;
            lastFailureByTool.set(toolName, {
              endedAtMs: Number.isFinite(endMs) ? endMs : null,
            });
          } else {
            lastFailureByTool.delete(toolName);
          }

          sessionIdLocked = true;
          toolCalls.push({
            fileId: file.fileId,
            eventId: null,
            sessionId,
            callId,
            toolName,
            startedAt: callStartedAt,
            endedAt: callEndedAt,
            durationMs,
            exitStatus,
            isError,
            isRetry,
          });
          pushEvent('tool_result', eventTs, redactPayloadExcerpt(payload.output ?? payload));
        } else {
          lastResponseItemRole = null;
          pushEvent('message', eventTs, redactPayloadExcerpt(payload));
        }
      } else if (recType === 'event_msg') {
        const msgType = asNonEmptyString(payload.type) ?? '';

        if (msgType === 'token_count') {
          const info = asRecord(payload.info);
          const lastUsageObj = info ? asRecord(info.last_token_usage) : null;
          const totalUsageObj = info ? asRecord(info.total_token_usage) : null;

          let delta: TokenCounts | null = null;
          if (lastUsageObj && totalUsageObj) {
            const total = readTokenCounts(totalUsageObj);
            if (emittedUsageCount > 0 && isSameTokenCounts(total, prevTotalUsage)) {
              delta = null;
            } else if (emittedUsageCount > 0 && isTokenCountsGte(total, prevTotalUsage)) {
              delta = {
                tokensIn: total.tokensIn - prevTotalUsage.tokensIn,
                tokensCachedIn: total.tokensCachedIn - prevTotalUsage.tokensCachedIn,
                tokensOut: total.tokensOut - prevTotalUsage.tokensOut,
                tokensReasoning: total.tokensReasoning - prevTotalUsage.tokensReasoning,
              };
            } else {
              delta = readTokenCounts(lastUsageObj);
            }
            prevTotalUsage = total;
          } else if (lastUsageObj) {
            delta = readTokenCounts(lastUsageObj);
            prevTotalUsage = {
              tokensIn: prevTotalUsage.tokensIn + delta.tokensIn,
              tokensCachedIn: prevTotalUsage.tokensCachedIn + delta.tokensCachedIn,
              tokensOut: prevTotalUsage.tokensOut + delta.tokensOut,
              tokensReasoning: prevTotalUsage.tokensReasoning + delta.tokensReasoning,
            };
          } else if (totalUsageObj) {
            const total = readTokenCounts(totalUsageObj);
            if (emittedUsageCount > 0 && isSameTokenCounts(total, prevTotalUsage)) {
              delta = null;
            } else {
              delta = {
                tokensIn: Math.max(0, total.tokensIn - prevTotalUsage.tokensIn),
                tokensCachedIn: Math.max(0, total.tokensCachedIn - prevTotalUsage.tokensCachedIn),
                tokensOut: Math.max(0, total.tokensOut - prevTotalUsage.tokensOut),
                tokensReasoning: Math.max(
                  0,
                  total.tokensReasoning - prevTotalUsage.tokensReasoning,
                ),
              };
            }
            prevTotalUsage = total;
          }

          if (delta) {
            const costUsd = estimateCodexCost(
              model,
              delta.tokensIn,
              delta.tokensCachedIn,
              delta.tokensOut,
            );
            sessionIdLocked = true;
            usage.push({
              fileId: file.fileId,
              sessionId,
              timestamp: lineTs,
              model,
              tokensIn: delta.tokensIn,
              tokensCachedIn: delta.tokensCachedIn,
              tokensOut: delta.tokensOut,
              tokensReasoning: delta.tokensReasoning,
              costUsd,
              costIsEstimated: true,
            });
            emittedUsageCount += 1;
          }
          pushEvent('token_count', eventTs, redactPayloadExcerpt(info ?? payload));
        } else if (msgType === 'error') {
          lastResponseItemType = null;
          lastResponseItemRole = null;
          errorCount += 1;
          unresolvedError = true;
          pushEvent('error', eventTs, redactPayloadExcerpt(payload.message ?? payload));
        } else if (msgType === 'turn_aborted') {
          lastResponseItemType = null;
          lastResponseItemRole = null;
          sawTurnAborted = true;
          pushEvent('error', eventTs, redactPayloadExcerpt(payload.message ?? payload));
        } else if (msgType === 'task_complete') {
          sawTaskComplete = true;
          sawTurnAborted = false;
          unresolvedError = false;
          pushEvent('message', eventTs, redactPayloadExcerpt(payload.last_agent_message ?? payload));
        } else if (msgType === 'task_started') {
          lastResponseItemType = null;
          lastResponseItemRole = null;
          sawTaskComplete = false;
          sawTurnAborted = false;
          pushEvent('turn_context', eventTs, redactPayloadExcerpt(payload));
        } else if (msgType === 'agent_reasoning') {
          lastResponseItemType = null;
          lastResponseItemRole = null;
          pushEvent('reasoning', eventTs, redactPayloadExcerpt(payload.text ?? payload));
        } else {
          pushEvent('message', eventTs, redactPayloadExcerpt(payload.message ?? payload));
        }
      } else if (recType === 'compacted') {
        lastResponseItemType = null;
        lastResponseItemRole = null;
        pushEvent('compacted', eventTs, redactPayloadExcerpt(payload));
      } else {
        pushEvent('message', eventTs, redactPayloadExcerpt(rec));
      }

      if (events.length >= BATCH_SIZE) {
        const bundle: ExtractedFileBundle = {
          workspaces,
          sessions: [],
          events,
          toolCalls,
          artifacts: [],
          usage,
        };
        if (warnings.length > 0) {
          bundle.warnings = warnings;
        }
        yield bundle;
        workspaces = [];
        events = [];
        toolCalls = [];
        usage = [];
        warnings = [];
      }
    }

    if (linesSeen === 0) {
      return;
    }

    const unmatchedCount = pendingCalls.size + evictedUnmatchedCount;
    let outcome: SessionOutcome;
    if (errorCount >= 1 && unresolvedError) {
      outcome = 'failed';
    } else if (sawTurnAborted) {
      outcome = 'abandoned';
    } else if (
      (sawTaskComplete ||
        (lastResponseItemType === 'message' && lastResponseItemRole === 'assistant')) &&
      unmatchedCount === 0 &&
      !sawTruncatedFinalLine
    ) {
      outcome = 'completed';
    } else if (
      (sawUserMessage || sawToolCall) &&
      (unmatchedCount > 0 || sawTruncatedFinalLine || !sawTaskComplete)
    ) {
      outcome = 'abandoned';
    } else {
      outcome = 'unknown';
    }

    for (const pending of pendingCalls.values()) {
      toolCalls.push({
        fileId: file.fileId,
        eventId: null,
        sessionId,
        callId: pending.callId,
        toolName: pending.toolName,
        startedAt: pending.startedAt,
        endedAt: null,
        durationMs: null,
        exitStatus: null,
        isError: false,
        isRetry: false,
      });
    }

    const sessionStartedAt = startedAt ?? fallbackTs;
    const session: SessionRecord = {
      id: sessionId,
      fileId: file.fileId,
      rootId: file.rootId,
      providerId: this.id,
      workspaceId,
      startedAt: sessionStartedAt,
      endedAt,
      durationMs: computeDurationMs(sessionStartedAt, endedAt),
      outcome,
      model,
      cliVersion,
      originator,
    };

    const finalBundle: ExtractedFileBundle = {
      workspaces,
      sessions: [session],
      events,
      toolCalls,
      artifacts: [],
      usage,
    };
    if (warnings.length > 0) {
      finalBundle.warnings = warnings;
    }
    yield finalBundle;
  }
}
