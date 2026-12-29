# Turnstile Architecture

Derived from the `feat/turnstile-v1` implementation (`packages/core`, `packages/cli`, `packages/desktop`).

## Monorepo Layout

| Package | Path | Responsibility |
|---------|------|----------------|
| `@turnstile/core` | `packages/core/` | Read-only filesystem walker, SHA-256 stream hasher, project-root discoverer, pluggable adapter registry (`CodexAdapter` + `GenericAdapter`), bounded JSONL streamer, secret redactor, `better-sqlite3` `IndexStore`, incremental `ScanOrchestrator`, `chokidar` `RootWatcher`, SQL-backed `MetricsEngine`, and JSON/CSV exporter. |
| `@turnstile/cli` | `packages/cli/` | Commander-based `turnstile` CLI consuming `@turnstile/core` directly (`scan`, `discover`, `status`, `metrics`, `export`, `purge`, `ui`). |
| `@turnstile/desktop` | `packages/desktop/` | Electron 35.7.5 shell (Main process + isolated `UtilityProcess` scan/watch worker + sandboxed CommonJS preload bridge) hosting a React 19 + Tailwind CSS v4 + plain CSS renderer with custom SVG charts and `VirtualTable`. |

## Process & Data Flow

```mermaid
flowchart TB
  Roots["Agent Folders (~/.codex/, project/.codex/)\nRead-only"] --> Walker["walkRoot (opendir, dev:ino cycle guard)\n+ hashFileStream (64 KiB SHA-256)"]
  Walker --> Orchestrator["ScanOrchestrator\n((size, mtimeMs) fast-path, abort/resume, stale prune)"]
  Orchestrator --> Registry["AdapterRegistry\n(CodexAdapter / GenericAdapter fallback)"]
  Registry --> Streamer["streamJsonlLines\n(4 MiB line cap, byte-level 0x0A scan)"]
  Streamer --> Redactor["redactSecrets\n(9 regex rules + sensitive filename zero-read)"]
  Redactor --> Store["IndexStore (better-sqlite3, WAL, 0o600)\n12 tables, 10 indexes, 500-row chunks"]
  Store --> Metrics["MetricsEngine\n(SQL aggregations + metric_snapshots cache)"]
  Metrics --> CLI["@turnstile/cli"]
  Metrics --> IPC["Desktop Main Process\n(ipcMain handlers, 0o600 exports)"]
  Worker["Desktop UtilityProcess (scan-worker.ts)\nserialized commandQueue + RootWatcher"] <--> Store
  Worker <--> IPC
  IPC <--> Preload["Sandboxed Preload (dist/preload/index.cjs)\ncontextBridge: window.turnstile"]
  Preload <--> Renderer["React 19 Renderer\nOverview / Evaluation / SessionDetail / Roots"]
```

## Bounded-Memory Pipeline (FR-23)

- **Directory walking (`packages/core/src/scanner/walker.ts`):** Uses an explicit stack and `fs.promises.opendir` (`dir.read()` + `dir.close()` in `finally`), never buffering full directory trees. Tracks directory `(dev, ino)` keys to prevent symlink cycles and isolates `EACCES`/`ENOENT`/`EPERM`/`ELOOP` into `WalkEntry.error`.
- **File hashing (`hashFileStream`):** Streams files via `fs.createReadStream` with a default `chunkSize = 65536` (64 KiB).
- **JSONL streaming (`packages/core/src/adapters/jsonl-stream.ts`):** Scans raw `Buffer` chunks for `0x0A` with `DEFAULT_MAX_LINE_BYTES = 4 * 1024 * 1024` (4 MiB) and `DEFAULT_CHUNK_SIZE = 65536`. Oversized lines switch to `discarding` mode after retaining only the first `1024` bytes (`OVERSIZED_EXCERPT_BYTES`) as `rawExcerpt` and emit `error: 'line_exceeds_max_bytes'`. Truncated final lines emit `error: 'truncated_json'`; invalid mid-file lines emit `error: 'invalid_json'`.
- **Excerpt reads (`packages/core/src/adapters/codex.ts`):** Streams at most `EXCERPT_READ_BYTES = 4096` bytes via `createReadStream`, then passes through `redactSecrets(..., 512)`.
- **Batch persistence (`codex.ts`, `db/store.ts`):** Adapters flush `ExtractedFileBundle` batches every `BATCH_SIZE = 500` events plus an EOF flush. `CodexAdapter` caps warnings at `MAX_WARNINGS = 100` per file (plus a single overflow marker) and caps `pendingCalls` at `MAX_PENDING_CALLS = 10_000` (evicting the oldest unmatched call as incomplete). `IndexStore.deleteFilesByRelPaths` deletes in chunks of `500` inside a transaction.
- **SQLite aggregation & drill-down caps (`metrics/engine.ts`):** All 10 metrics aggregate in SQLite (CTEs, `GROUP BY`, `LAG`, `LIMIT 1 OFFSET ?` for percentiles). `listSessions`, `listParseFailures`, and `getSessionDetail` enforce `MAX_LIMIT = 500` (with uncapped SQL KPI totals on `getSessionDetail`).
- **UI virtualization (`VirtualTable.tsx`):** Renders only the visible window (`overscan = 8`), clamping `scrollTop` when filtered row counts shrink.

## Incremental Rescans, Fault Isolation & Live Watching

- **Incremental fast-path (`scanner/engine.ts`):** Skips unchanged non-failed files when `(size, mtimeMs, adapterId, adapterVersion)` match (zero file opens, zero hashing). When `mtimeMs` differs, computes stream SHA-256 and updates `mtime_ms` only if the digest matches and the adapter version matches. Root paths are normalized via `fs.realpathSync` (falling back to `path.resolve`).
- **Duplicate `session_id` isolation (`db/store.ts`, `scanner/engine.ts`):** `sessions` upserts guard `ON CONFLICT(id) DO UPDATE ... WHERE sessions.file_id = excluded.file_id`. If a second file emits a `session_id` already owned by another `file_id`, `ScanOrchestrator` deterministically remaps it to `${id}#f${fileId}` across all child records and logs a redacted warning so neither file hijacks ownership or cascades deletes.
- **Fault isolation & resume:** Per-file parse exceptions clear partial extracted rows and mark `parse_status = 'failed'` with a redacted/truncated `parse_error` (max `512` chars). `AbortSignal` finishes `scan_runs` with `status: 'cancelled'`, preserves already-committed files, and skips stale deletion pruning.
- **Unreadable subtree protection:** Unreadable root (`relPath === ''`) sets `rootUnreadable = true` and skips inserting a `files` row or pruning. Unreadable subdirectories record prefixes so previously indexed descendants are protected from `stalePaths` deletion.
- **Stub session validation:** If an adapter emits events/tool calls/usage before the end-of-file `SessionRecord`, `ScanOrchestrator` inserts a temporary placeholder session and verifies at EOF that every stubbed `sessionId` received a real `SessionRecord`; otherwise it throws and clears partial rows.
- **Warnings persistence:** Deduplicated `chunk.warnings` (capped at `20` items, `512` chars, redacted) are stored in `files.parse_error` while keeping `parse_status` as `'parsed'`/`'fallback'`, so `listParseFailures` (`WHERE parse_status = 'failed'`) only returns hard failures.
- **Worker serialization (`packages/desktop/src/worker/scan-worker.ts`, `scanner/watcher.ts`):** `createWorkerController` serializes `scan_root`, `scan_all`, and `set_watch` on `commandQueue`. Before a scan begins, it pauses `RootWatcher` (`stopWatch()`), awaits the full scan promise (`runPromise`), and resumes watching afterward if `watchEnabled` is true and no newer scan superseded it. A new scan increments `scanGeneration`, aborts the active scan immediately, awaits `settleActiveScan()`, and suppresses progress/complete/error events from superseded generations. `cancel_scan` bypasses the queue to abort immediately. `RootWatcher` uses a monotonic `watcherGeneration` guard so callbacks from a closing watcher never fire.
- **Destructive mutation safety (`packages/desktop/src/main/ipc.ts`):** `ROOTS_REMOVE` awaits `killWorkerAndWait()` whenever `isScanning || watchEnabled`, marks any stuck `'running'` `scan_runs` as `'cancelled'`, deletes the root, broadcasts `SCAN_COMPLETE` `[]` if a scan was killed, and restarts watch if enabled and roots remain. `ROOTS_PURGE_ALL` terminates and awaits the worker before calling `store.purgeAll()` (`VACUUM`). `dispose()` also calls `store.cancelRunningScanRuns()`.

## Security & Privacy Model

- **Read-only source folders (FR-2):** No writes, `chmod`, `unlink`, or `mkdir` calls ever target scanned agent folders.
- **Local storage permissions (`platform/paths.ts`, `db/store.ts`, `main/ipc.ts`, `cli/src/cli.ts`):**
  - Data dir: `TURNSTILE_DATA_DIR` override; else `%LOCALAPPDATA%\turnstile` on `win32`; else `$HOME/.turnstile` on POSIX. Enforced `0o700` via `ensureSecureDataDir`.
  - SQLite DB (`turnstile.db`) and sidecars (`-wal`, `-shm`): enforced `0o600` on open, close, and post-`VACUUM` in `purgeAll()`.
  - Exported JSON/CSV files (CLI `--out` and desktop `export:save`): written with `{ encoding: 'utf8', mode: 0o600 }` followed by `enforceSecureFilePermissions(outPath)` so overwriting preexisting wider-permission files tightens mode to `0o600`.
- **Sensitive filenames (`security/redact.ts`):** `isSensitiveFilename` skips content reads for case-insensitive basenames matching `auth.json`, `.env`, `.env.*`, `credentials.json`, `credentials.*.json`, `*.pem`, `*.key`, `id_rsa`, `id_ed25519`.
- **Secret redaction rules (applied in order before truncation to `maxExcerptLen = 512`):**
  1. Closed PEM private key (`BEGIN (?:[A-Z ]+ )?PRIVATE KEY ... END ... PRIVATE KEY`) → `[REDACTED:PEM_KEY]`
  2. Unclosed/truncated PEM private key (`BEGIN (?:[A-Z ]+ )?PRIVATE KEY ... $`) → `[REDACTED:PEM_KEY]`
  3. Anthropic key (`sk-ant-...`) → `[REDACTED:ANTHROPIC_KEY]`
  4. OpenAI key (`sk-(?:proj-|svcacct-|live-)?...`) → `[REDACTED:OPENAI_KEY]`
  5. GitHub token (`gh[pousr]_...` / `github_pat_...`) → `[REDACTED:GITHUB_TOKEN]`
  6. AWS access key ID (`(?:AKIA|ASIA)[0-9A-Z]{16}`) → `[REDACTED:AWS_KEY]`
  7. Bearer token (`Bearer ...`) → `Bearer [REDACTED:TOKEN]`
  8. JWT (`eyJ... . ... . ...`) → `[REDACTED:JWT]`
  9. Generic assignment (`api_key|secret|token|password|passwd`, supporting plain, JSON-quoted, and double-escaped `\"` keys/values) → `$1[REDACTED:SECRET]$3`
- **Electron hardening (`packages/desktop/src/main/index.ts`):**
  - `webPreferences`: `{ preload: '../preload/index.cjs', contextIsolation: true, nodeIntegration: false, sandbox: true }`.
  - `CSP_HEADER`: `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'`.
  - `isAllowedRequestUrl`: allows `file://`, `devtools://`, `data:`, and (only when `VITE_DEV_SERVER_URL` is set) `http://localhost:5173/` and `ws://localhost:5173/` for Vite HMR. All other requests are cancelled in `webRequest.onBeforeRequest`.
  - `setPermissionRequestHandler` denies all browser permission requests (`camera`, `mic`, `geolocation`, etc.).
  - `setWindowOpenHandler` returns `{ action: 'deny' }`; `will-navigate` blocks disallowed URLs.

## UI Architecture & Styling (§2.3, §3.2)

- Pure React 19 + Tailwind CSS v4 (`@tailwindcss/vite`) + plain CSS (`src/renderer/styles/index.css`) — zero UI component libraries, zero charting libraries, zero CSS-in-JS.
- Custom SVG charts (`BarChart`, `LineChart`, `DonutChart`) use `role="img"`, accessible `aria-label`, responsive `viewBox`, empty-state safety, and `useId()` for gradient uniqueness in `LineChart`.
- 4 views: `OverviewView` (FR-8 KPIs, `CoverageBanner` when `< 90%`, charts, workspace table), `EvaluationView` (FR-11 outcomes, error/retry rates, tool success table, capped 500-row sessions table with truncation note), `SessionDetailView` (uncapped KPI header + capped 500-row child tables with `role="status"` truncation notice), `RootsView` (folder picker, recursive `.codex` discoverer, live watch switch, scan/cancel/progress, capped 500-row parse failures table, JSON/CSV export, inline-confirmed purge).

## macOS Apple Silicon Packaging

- `packages/desktop/scripts/stage-app.mjs` copies `packages/desktop/dist`, `packages/core/dist`, and dereferenced runtime dependencies of `@turnstile/core` (`better-sqlite3`, `chokidar`, `readdirp`, `node-addon-api`) into `packages/desktop/release/.app-stage`.
- `packages/desktop/electron-builder.yml` packages `.app-stage` for `mac` `arm64` (`dmg`, `dir`) with `npmRebuild: true` and `asarUnpack: ['**/better-sqlite3/**']`, leaving host `node_modules` untouched.
- `better-sqlite3@13.2.0` ships N-API prebuilds (`darwin-arm64.node`), running inside both host Node v26.13.1 (ABI 147) and packaged Electron 35.7.5 (ABI 133).
