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
- `register(adapter)` inserts or replaces an adapter by `id`.
- `detectProvider(rootPath)` iterates registered adapters in registration order, returning the first whose `detect(rootPath)` resolves `true`, or `fallback` otherwise.
- During a scan, `ScanOrchestrator` invokes `provider.canParse(relPath) ? provider : registry.getFallback()`, so unrecognized files inside a recognized provider folder are still inventoried and counted against adapter coverage %.

## `GenericAdapter` Fallback (`generic.ts`)

- `id = 'generic'`, `name = 'Generic'`, `folderSignature = ''`, `schemaVersion = '1.0.0'`.
- `detect()` always returns `false`; `canParse()` always returns `false` (files handled by `GenericAdapter` record `parse_status = 'fallback'`).
- `classify(relPath)` checks in order:
  1. `logs`: `/\.log$/i` or path segment `log` / `logs`
  2. `sessions`: `/\.(jsonl|ndjson)$/i` or path segment `sessions` / `transcripts` / `history`
  3. `config`: `/\.(toml|yaml|yml|ini|conf)$/i` or basename `config.json` / `settings.json` / `auth.json`
  4. `workspaces`: path segment `workspaces` / `projects`
  5. `artifacts`: `/\.(md|txt|patch|diff|png|jpg|jpeg|webp|svg|pdf|csv|html|zip)$/i` or path segment `artifacts` / `skills` / `prompts`
  6. `other`: everything else
- `parse(file)` never reads file bodies; for `artifacts` it yields a single unlinked `ArtifactRecord` (`linkConfidence: 'unlinked'`, `artifactType: ext || 'binary'`, `size: file.size`).

## `CodexAdapter` (`codex.ts`)

- `id = 'codex'`, `folderSignature = '.codex'`, `schemaVersion = '1.0.0'`.
- `detect(rootPath)` returns `true` when `path.basename(rootPath) === '.codex'` OR any of `config.toml`, `history.jsonl`, or `sessions/` exists at `rootPath`.

### File Routing & Classification

| Pattern | Route | Category | Behavior |
|---------|-------|----------|----------|
| `sessions/**/rollout-*.jsonl`, `archived_sessions/**/*.jsonl` | `rollout` | `sessions` | Full streaming parse via `streamJsonlLines` (`BATCH_SIZE = 500`, `MAX_WARNINGS = 100`). |
| `history.jsonl` | `history` | `sessions` | Streams `prompt_history` events with redacted excerpts. |
| `config.toml` | `config_toml` | `config` | Streams first `4096` bytes, redacts to `512` chars. |
| `auth.json` | `auth_json` | `config` | Metadata only; **never opens or reads body** (`fileExcerpt: '[REDACTED:AUTH_FILE]'`). |
| `log/**`, `*.log` | `log` | `logs` | Streams first `4096` bytes, redacts to `512` chars. |
| `skills/**`, `prompts/**` | `artifact` | `artifacts` | Emits unlinked `ArtifactRecord` without reading body. |
| `models_cache.json`, `version.json`, `*.json` | `json_config` | `config` | If `isSensitiveFilename` → metadata only (`'[REDACTED:SENSITIVE_FILE]'`); else first `4096` bytes redacted. |
| Anything else (e.g. `unknown.bin`) | `unhandled` | `GenericAdapter.classify` | `canParse = false` → routed to `GenericAdapter` (`parse_status = 'fallback'`). |

### Rollout Parsing Details

- **Session ID:** Taken from `session_meta.payload.id` if received before any record is buffered (`sessionIdLocked = false`); otherwise derived from `rollout-<timestamp>-<id>.jsonl` or `sha256(relPath).slice(0, 16)`. Late mismatched `session_meta.payload.id` values keep the locked ID and emit a redacted warning.
- **Workspace ID:** Derived from `session_meta.payload.cwd` or `turn_context.payload.cwd` via `sha256('codex:' + normalizedCwd).slice(0, 16)`.
- **Timestamps:** `parseTimestamp` parses ISO strings or positive epoch numbers (seconds `< 1e12` converted to ms), guarding `Number.isFinite(ms) && Math.abs(ms) <= 8.64e15`.
- **Tool call pairing & retries:** Tracks pending calls in memory by `call_id` (`function_call` / `custom_tool_call` paired with `function_call_output` / `custom_tool_call_output`). Computes `durationMs = max(0, end - start)` and parses `exit_status` from `payload.exit_code` or `/Exit code:\s*(-?\d+)/i`. Marks `isRetry = true` when the previous recorded tool call had `isError = true` and the same `toolName`. Unmatched calls flush at EOF with `endedAt: null`, `durationMs: null`, `exitStatus: null`.
- **Outcome state machine (evaluated at EOF):**
  1. `failed`: `errorCount >= 1 && unresolvedError`
  2. `completed`: (`sawTaskComplete` OR last `response_item` is assistant `message`) AND `unmatchedCount === 0` AND `!sawTruncatedFinalLine`
  3. `abandoned`: (`sawUserMessage || sawToolCall`) AND (`unmatchedCount > 0 || sawTruncatedFinalLine || !sawTaskComplete`)
  4. `unknown`: otherwise
  - `sawTaskComplete` resets on a new user `message`, `function_call`/`custom_tool_call`, or `event_msg` `task_started` so multi-turn rollouts ending incomplete evaluate to `'abandoned'`.
- **Token usage:** Reads `event_msg` `payload.type === 'token_count'` (`last_token_usage` preferred, or delta of `total_token_usage`). See [DATA-MODEL.md](./DATA-MODEL.md) for the pricing table.

## Adding a New Provider Adapter

1. Create `packages/core/src/adapters/<provider>.ts` implementing `ProviderAdapter`.
2. Never call `fs.readFile` on data files — stream large files in chunks, cap excerpt reads, skip `isSensitiveFilename()` files, and pass every excerpt/warning through `redactSecrets(..., 512)`.
3. Flush `ExtractedFileBundle` batches periodically (`<= 500` records) and emit the finalized `SessionRecord` on EOF.
4. Register the adapter in `createDefaultRegistry()` (`packages/core/src/adapters/registry.ts`), which is shared by `@turnstile/cli`, `@turnstile/desktop` main IPC, and `scan-worker.ts`.
5. Add a sanitized fixture under `fixtures/<provider>-sample/` and unit + golden-metric tests covering `detect`, `classify`, `canParse`, `parse`, secret redaction, and fallback coverage.
