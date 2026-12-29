# Turnstile Provider Adapters

Derived from `packages/core/src/adapters/`.

## `ProviderAdapter` Contract (`types.ts`)

```ts
export interface AdapterFileInput {
  fileId: number;
  rootId: number;
  providerId: string;
  absPath: string;
  relPath: string;
  size: number;
  mtimeMs: number;
  signal?: AbortSignal;
}

export interface ProviderAdapter {
  readonly id: string;
  readonly name: string;
  readonly folderSignature: string;
  readonly schemaVersion: string;
  detect(rootPath: string): Promise<boolean>;
  classify(relPath: string): FileCategory;
  canParse(relPath: string): boolean;
  parse(file: AdapterFileInput): AsyncGenerator<ExtractedFileBundle>;
}
```

## `AdapterRegistry` (`registry.ts`)

- Holds registered provider adapters plus a fallback `GenericAdapter` (default).
- `register(adapter)` throws if `adapter.id === fallback.id` (`'generic'` is reserved); otherwise inserts or replaces by `id`.
- `detectProvider(rootPath)` iterates registered adapters in registration order, catching and isolating any throwing `detect(rootPath)` so subsequent adapters can still match, and returns `fallback` if none match.
- `createDefaultRegistry()` registers `CodexAdapter` with the default `GenericAdapter` fallback.

## JSONL Streamer (`jsonl-stream.ts`)

- Opens files via `openRegularFileReadStream` (`O_RDONLY | O_NONBLOCK` + `fstat().isFile()`), forwarding `AbortSignal`.
- Strips a leading UTF-8 BOM (`0xEF 0xBB 0xBF`) on line 1.
- Exports `trimIncompleteUtf8Tail(buf)` to remove incomplete trailing multi-byte UTF-8 sequences before decoding.
- Sets `isEof: true` on lines emitted at EOF without a trailing `0x0A`.
- Unparseable EOF lines emit `'truncated_json'`; valid non-object JSON (even at EOF) and invalid mid-file lines emit `'invalid_json'`.
- Oversized lines (`> 4 MiB`) retain only `1024` bytes as `rawExcerpt` and emit `'line_exceeds_max_bytes'`.
- `JsonlLineResult.rawExcerpt` is unredacted; callers must pass it through `redactSecrets` before persisting.

## `GenericAdapter` Fallback (`generic.ts`)

- `id = 'generic'`, `name = 'Generic'`, `folderSignature = ''`, `schemaVersion = '1.0.0'`.
- `detect()` always returns `false`; `canParse()` always returns `false` (files handled by `GenericAdapter` record `parse_status = 'fallback'`).
- `classify(relPath)` checks in order:
  1. `logs`: `/\.log$/i` or path segment `log` / `logs`
  2. `sessions`: `/\.(jsonl|ndjson)$/i` or path segment `sessions` / `transcripts` / `history`
  3. `config`: `/\.(toml|yaml|yml|ini|conf)$/i` or basename `config.json`, `settings.json`, `auth.json`, `.env`, `credentials.json`
  4. `workspaces`: path segment `workspaces` / `projects`
  5. `artifacts`: `/\.(md|txt|patch|diff|png|jpg|jpeg|webp|svg|pdf|csv|html|zip)$/i` or path segment `artifacts` / `skills` / `prompts`
  6. `other`: everything else
- `parse(file)` never reads file bodies; for `artifacts` it yields a single unlinked `ArtifactRecord` (`linkConfidence: 'unlinked'`, `artifactType`: extension without dot, or leading-dot stripped basename for dotfiles, or `'binary'`, `size: file.size`).

## `CodexAdapter` (`codex.ts`)

- `id = 'codex'`, `folderSignature = '.codex'`, `schemaVersion = '1.0.0'`.
- `detect(rootPath)` returns `true` when `path.basename(rootPath) === '.codex'`, OR `history.jsonl`/`sessions/` exists, OR `config.toml` exists and matches Codex config indicators (`model`, `approval_policy`, `sandbox_mode`, `mcp_servers`, `notify`, `model_reasoning_effort`, or `[mcp_servers]`/`[projects]`/`[profiles]`/`[notice]`/`[features]`). Filesystem checks isolate `EACCES`/`ENOENT`/`EPERM`/`ELOOP`/`ENOTDIR`/`ENAMETOOLONG`/`EIO`/`ESTALE`.

### File Routing & Classification

| Pattern | Route | Category | Behavior |
|---------|-------|----------|----------|
| `(?:^\|/)auth\.json$` | `auth_json` | `config` | Metadata only (matches nested `auth.json` too); **never opens or reads body** (`fileExcerpt: '[REDACTED:AUTH_FILE]'`). |
| `sessions/**/rollout-*.jsonl`, `archived_sessions/**/*.jsonl` | `rollout` | `sessions` | Full streaming parse via `streamJsonlLines` (`BATCH_SIZE = 500`, `MAX_WARNINGS = 100`). Empty 0-line files emit no session bundle. |
| `history.jsonl` | `history` | `sessions` | Streams `prompt_history` events with `rawSessionId` preserved and redacted excerpts. |
| `config.toml` | `config_toml` | `config` | Streams first `4096 + 256` bytes via `readBoundedExcerpt`, trims UTF-8 tail & partial word, redacts to `512` chars. |
| `log/**`, `*.log` | `log` | `logs` | Streams first `4096 + 256` bytes via `readBoundedExcerpt`, redacts to `512` chars. |
| `skills/**`, `prompts/**` | `artifact` | `artifacts` | Emits unlinked `ArtifactRecord` without reading body. |
| `^[^/]+\.json$` (root-only) | `json_config` | `config` | If `isSensitiveFilename` → metadata only (`'[REDACTED:SENSITIVE_FILE]'`); else bounded excerpt redacted. |
| Anything else (e.g. `unknown.bin`, nested `.json`) | `unhandled` | `GenericAdapter.classify` | `canParse = false` → routed to `GenericAdapter` (`parse_status = 'fallback'`). |

### Rollout Parsing Details

- **Session ID & field bounds:** Taken from `session_meta.payload.id` if received before any record is buffered (`sessionIdLocked = false`); otherwise derived from `rollout-<timestamp>-<id>.jsonl` or `sha256(relPath).slice(0, 16)`. Late mismatched `session_meta.payload.id` values keep the locked ID and emit a redacted warning. Strings are capped (`256` chars for fields, `4096` for `cwd`), and emitted workspaces per file are capped at `MAX_WORKSPACES = 10_000`.
- **Workspace ID:** Derived from `session_meta.payload.cwd` or `turn_context.payload.cwd` via `sha256('codex:' + normalizeCwd(cwd)).slice(0, 16)` (preserves drive root `C:/`).
- **Timestamps & integers:** `parseTimestamp` strictly validates calendar dates/times in ISO-8601 strings and accepts positive epoch numbers (`< 1e12` treated as seconds) in UTC years `2000..2100`. `asNonNegativeInt` clamps to `Number.MAX_SAFE_INTEGER`.
- **Payload redaction:** `redactPayloadExcerpt` pre-bounds non-PEM payloads to `PAYLOAD_REDACT_WINDOW = 16_384` chars (UTF-16 surrogate-safe) before `redactSecrets(..., 512)`.
- **Tool call pairing & retries:** Tracks pending calls in memory by `call_id` (`function_call` / `custom_tool_call` paired with `function_call_output` / `custom_tool_call_output`, flushing existing call on duplicate `call_id`). `parseExitStatus` checks `payload.exit_code`, `payload.metadata.exit_code`, JSON-object string `output.metadata.exit_code`, and anchored `/^\s*Exit code:\s*(-?\d+)\b/i` (explicit `exit_code: 0` takes precedence over text regexes, though `payload.is_error === true` still marks `isError: true`). `lastFailureByTool` marks `isRetry = true` when the previous completed output for the same `toolName` failed and timestamps are monotonic or absent.
- **Outcome state machine (evaluated at EOF):**
  1. `failed`: `errorCount >= 1 && unresolvedError`
  2. `abandoned`: `sawTurnAborted`
  3. `completed`: (`sawTaskComplete` OR last `response_item` is assistant `message`) AND `unmatchedCount === 0` AND `!sawTruncatedFinalLine`
  4. `abandoned`: (`sawUserMessage || sawToolCall`) AND (`unmatchedCount > 0 || sawTruncatedFinalLine || !sawTaskComplete`)
  5. `unknown`: otherwise
  - `sawTaskComplete` resets on `task_started`, new user `message`, or tool calls; `task_complete` clears `sawTurnAborted` and `unresolvedError`.
- **Token usage:** Handles `last_token_usage`, `total_token_usage`, and mixed payloads safely (ignoring duplicate `total_token_usage` snapshots and preferring positive monotonic deltas when `total >= prevTotal`). See [DATA-MODEL.md](./DATA-MODEL.md) for the pricing table and suffix-only fallback.

## Adding a New Provider Adapter

1. Create `packages/core/src/adapters/<provider>.ts` implementing `ProviderAdapter`.
2. Stream large files with `openRegularFileReadStream`, honor `file.signal`, cap excerpt reads, skip `isSensitiveFilename()` files, and pass every excerpt/warning through `redactSecrets(..., 512)`.
3. Flush `ExtractedFileBundle` batches periodically (`<= 500` records) and emit the finalized `SessionRecord` on EOF.
4. Register the adapter in `createDefaultRegistry()` (`packages/core/src/adapters/registry.ts`).
5. Add a sanitized fixture under `fixtures/<provider>-sample/` and unit + golden-metric tests covering `detect`, `classify`, `canParse`, `parse`, secret redaction, and fallback coverage.
