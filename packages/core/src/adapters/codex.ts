import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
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
import { streamJsonlLines } from './jsonl-stream.js';
import type { AdapterFileInput, ProviderAdapter } from './types.js';

const BATCH_SIZE = 500;
const MAX_WARNINGS = 100;
const MAX_PENDING_CALLS = 10_000;
const EXCERPT_READ_BYTES = 4096;
const EXCERPT_MAX_CHARS = 512;

const ROLLOUT_PATH_RE =
  /^(?:sessions\/(?:.+\/)?rollout-[^/]*\.jsonl|archived_sessions\/.+\.jsonl)$/i;
const ROLLOUT_SESSION_ID_RE =
  /(?:^|\/)rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+)\.jsonl$/i;
const LOG_PATH_RE = /^(?:log\/.+|.+\.log)$/i;
const ARTIFACT_PATH_RE = /^(?:skills|prompts)\/.+/i;
const JSON_CONFIG_RE = /\.json$/i;
const EXIT_CODE_RE = /Exit code:\s*(-?\d+)/i;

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
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.replace(/\/+$/, '') || '/';
  }
  return normalized;
}

function sha256Prefix16(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, 16);
}

function matchRoute(relPath: string): CodexRoute {
  const norm = normalizeRelPath(relPath);
  const lower = norm.toLowerCase();

  if (ROLLOUT_PATH_RE.test(norm)) {
    return 'rollout';
  }
  if (lower === 'history.jsonl') {
    return 'history';
  }
  if (lower === 'config.toml') {
    return 'config_toml';
  }
  if (lower === 'auth.json') {
    return 'auth_json';
  }
  if (LOG_PATH_RE.test(norm)) {
    return 'log';
  }
  if (ARTIFACT_PATH_RE.test(norm)) {
    return 'artifact';
  }
  if (lower === 'models_cache.json' || lower === 'version.json' || JSON_CONFIG_RE.test(norm)) {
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
    return Math.round(value);
  }
  return 0;
}

function parseTimestamp(value: unknown): string | null {
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) {
      return new Date(ms).toISOString();
    }
    return null;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value;
    if (Number.isFinite(ms) && Math.abs(ms) <= 8.64e15) {
      return new Date(ms).toISOString();
    }
    return null;
  }
  return null;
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
  const rate = CODEX_MODEL_PRICING[model.toLowerCase()];
  if (!rate) {
    return null;
  }
  const billableIn = Math.max(0, tokensIn - tokensCachedIn);
  return (billableIn * rate.in + tokensCachedIn * rate.cachedIn + tokensOut * rate.out) / 1_000_000;
}

function readTokenCounts(obj: Record<string, unknown>): TokenCounts {
  return {
    tokensIn: asNonNegativeInt(obj.input_tokens),
    tokensCachedIn: asNonNegativeInt(obj.cached_input_tokens),
    tokensOut: asNonNegativeInt(obj.output_tokens),
    tokensReasoning: asNonNegativeInt(obj.reasoning_output_tokens),
  };
}

function redactPayloadExcerpt(value: unknown): string {
  const raw = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return redactSecrets(raw, EXCERPT_MAX_CHARS).text;
}

async function readBoundedExcerpt(absPath: string, maxBytes = EXCERPT_READ_BYTES): Promise<string> {
  const chunks: Buffer[] = [];
  let collected = 0;
  const stream = fs.createReadStream(absPath, { start: 0, end: maxBytes - 1 });
  for await (const rawChunk of stream) {
    const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    const remaining = maxBytes - collected;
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
  const raw = Buffer.concat(chunks).toString('utf8');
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

function parseExitStatus(payload: Record<string, unknown>): {
  exitStatus: number;
  isError: boolean;
} {
  const rawOutput = payload.output;
  const outputStr =
    typeof rawOutput === 'string' ? rawOutput : JSON.stringify(rawOutput ?? '');

  if (typeof payload.exit_code === 'number' && Number.isFinite(payload.exit_code)) {
    const exitStatus = Math.trunc(payload.exit_code);
    return { exitStatus, isError: exitStatus !== 0 || payload.is_error === true };
  }

  const match = EXIT_CODE_RE.exec(outputStr);
  if (match?.[1] !== undefined) {
    const exitStatus = Number.parseInt(match[1], 10);
    return { exitStatus, isError: exitStatus !== 0 || payload.is_error === true };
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
    if (code === 'ENOENT' || code === 'EACCES' || code === 'EPERM' || code === 'ENOTDIR') {
      return false;
    }
    throw err;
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
    if (await exists(path.join(resolved, 'config.toml'))) {
      return true;
    }
    if (await exists(path.join(resolved, 'history.jsonl'))) {
      return true;
    }
    if (await exists(path.join(resolved, 'sessions'), true)) {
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
        const fileExcerpt = await readBoundedExcerpt(file.absPath);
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

    for await (const line of streamJsonlLines(file.absPath)) {
      if (line.error || !line.parsed) {
        pushWarning(`line ${line.lineNumber}: ${line.error ?? 'invalid_line'}`);
        continue;
      }

      const obj = line.parsed;
      const timestamp = parseTimestamp(obj.ts ?? obj.timestamp) ?? fallbackTs;
      const sessionId = asNonEmptyString(obj.session_id ?? obj.sessionId);
      const text = obj.text ?? obj.prompt ?? obj;
      const payloadExcerpt = redactPayloadExcerpt(text);

      events.push({
        fileId: file.fileId,
        sessionId,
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
    let sessionId = filenameMatch?.[1] ?? sha256Prefix16(normalizedRel);
    let sessionIdLocked = false;
    let workspaceId: string | null = null;
    let model: string | null = null;
    let cliVersion: string | null = null;
    let originator: string | null = null;

    const fallbackTs = new Date(file.mtimeMs).toISOString();
    let startedAt: string | null = null;
    let endedAt: string | null = null;

    const emittedWorkspaceIds = new Set<string>();
    const pendingCalls = new Map<string, PendingToolCall>();
    let lastCompletedToolCall: { toolName: string; isError: boolean } | null = null;
    let prevTotalUsage: TokenCounts = {
      tokensIn: 0,
      tokensCachedIn: 0,
      tokensOut: 0,
      tokensReasoning: 0,
    };

    let errorCount = 0;
    let unresolvedError = false;
    let sawTaskComplete = false;
    let sawUserMessage = false;
    let sawToolCall = false;
    let sawTruncatedFinalLine = false;
    let lastLineWasOversized = false;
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
      const cwd = normalizeCwd(rawCwd);
      const id = sha256Prefix16(`codex:${cwd}`);
      workspaceId = id;
      if (!emittedWorkspaceIds.has(id)) {
        emittedWorkspaceIds.add(id);
        workspaces.push({ id, path: cwd, providerId: this.id });
      }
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

    for await (const line of streamJsonlLines(file.absPath)) {
      if (line.error || !line.parsed) {
        lastLineWasOversized = line.error === 'line_exceeds_max_bytes';
        if (line.error === 'truncated_json') {
          sawTruncatedFinalLine = true;
        }
        pushWarning(`line ${line.lineNumber}: ${line.error ?? 'invalid_line'}`);
        continue;
      }
      lastLineWasOversized = false;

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
        const metaId = asNonEmptyString(payload.id);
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
        const metaModel = asNonEmptyString(payload.model);
        if (metaModel && !model) {
          model = metaModel;
        }
        cliVersion = asNonEmptyString(payload.cli_version) ?? cliVersion;
        originator = asNonEmptyString(payload.originator) ?? originator;
        pushEvent('session_meta', eventTs, redactPayloadExcerpt(payload));
      } else if (recType === 'turn_context') {
        const cwd = asNonEmptyString(payload.cwd);
        if (cwd) {
          recordWorkspace(cwd);
        }
        const turnModel = asNonEmptyString(payload.model);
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
          const callId = asNonEmptyString(payload.call_id);
          const toolName = asNonEmptyString(payload.name) ?? 'unknown';
          const key = callId ?? `unkeyed:${ordinal}`;
          if (pendingCalls.size >= MAX_PENDING_CALLS && !pendingCalls.has(key)) {
            const oldestKey = pendingCalls.keys().next().value;
            if (oldestKey !== undefined) {
              const evicted = pendingCalls.get(oldestKey)!;
              pendingCalls.delete(oldestKey);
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
          const callId = asNonEmptyString(payload.call_id);
          const pending = callId ? pendingCalls.get(callId) : undefined;
          if (callId && pending) {
            pendingCalls.delete(callId);
          }

          const toolName = pending?.toolName ?? asNonEmptyString(payload.name) ?? 'unknown';
          const callStartedAt = pending?.startedAt ?? null;
          const callEndedAt = lineTs;
          const durationMs = computeDurationMs(callStartedAt, callEndedAt);
          const { exitStatus, isError } = parseExitStatus(payload);
          const isRetry =
            lastCompletedToolCall !== null &&
            lastCompletedToolCall.isError &&
            lastCompletedToolCall.toolName === toolName;
          lastCompletedToolCall = { toolName, isError };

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
          if (lastUsageObj) {
            delta = readTokenCounts(lastUsageObj);
            if (totalUsageObj) {
              prevTotalUsage = readTokenCounts(totalUsageObj);
            }
          } else if (totalUsageObj) {
            const total = readTokenCounts(totalUsageObj);
            delta = {
              tokensIn: Math.max(0, total.tokensIn - prevTotalUsage.tokensIn),
              tokensCachedIn: Math.max(0, total.tokensCachedIn - prevTotalUsage.tokensCachedIn),
              tokensOut: Math.max(0, total.tokensOut - prevTotalUsage.tokensOut),
              tokensReasoning: Math.max(
                0,
                total.tokensReasoning - prevTotalUsage.tokensReasoning,
              ),
            };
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
          }
          pushEvent('token_count', eventTs, redactPayloadExcerpt(info ?? payload));
        } else if (msgType === 'error' || msgType === 'turn_aborted') {
          errorCount += 1;
          unresolvedError = true;
          pushEvent('error', eventTs, redactPayloadExcerpt(payload.message ?? payload));
        } else if (msgType === 'task_complete') {
          sawTaskComplete = true;
          unresolvedError = false;
          pushEvent('message', eventTs, redactPayloadExcerpt(payload.last_agent_message ?? payload));
        } else if (msgType === 'task_started') {
          sawTaskComplete = false;
          pushEvent('turn_context', eventTs, redactPayloadExcerpt(payload));
        } else if (msgType === 'agent_reasoning') {
          pushEvent('reasoning', eventTs, redactPayloadExcerpt(payload.text ?? payload));
        } else {
          pushEvent('message', eventTs, redactPayloadExcerpt(payload.message ?? payload));
        }
      } else if (recType === 'compacted') {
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

    if (lastLineWasOversized) {
      sawTruncatedFinalLine = true;
    }

    const unmatchedCount = pendingCalls.size;
    let outcome: SessionOutcome;
    if (errorCount >= 1 && unresolvedError) {
      outcome = 'failed';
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
