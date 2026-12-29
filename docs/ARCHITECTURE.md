# Turnstile Architecture

Derived from the `feat/turnstile-v1` implementation (`packages/core`, `packages/cli`, `packages/desktop`).

## Monorepo Layout

| Package | Path | Responsibility |
|---------|------|----------------|
| `@turnstile/core` | `packages/core/` | Read-only filesystem walker, SHA-256 stream hasher, project-root discoverer, pluggable adapter registry (`CodexAdapter` + `GenericAdapter`), bounded JSONL streamer, linear-time secret redactor, `better-sqlite3` `IndexStore`, incremental `ScanOrchestrator`, `chokidar` `RootWatcher`, SQL-backed `MetricsEngine`, and JSON/CSV exporter. |
| `@turnstile/cli` | `packages/cli/` | Commander-based `turnstile` CLI consuming `@turnstile/core` directly (`scan`, `discover`, `status`, `metrics`, `export`, `purge`, `ui`). |
| `@turnstile/desktop` | `packages/desktop/` | Electron 35.7.5 shell (Main process + isolated `UtilityProcess` scan/watch worker + sandboxed CommonJS preload bridge) hosting a React 19 + Tailwind CSS v4 + plain CSS renderer with custom SVG charts and `VirtualTable`. |

## Process & Data Flow

```mermaid
flowchart TB
  Roots["Agent Folders (~/.codex/, project/.codex/)\nRead-only"] --> Walker["walkRoot (opendir, dev:ino cycle guard,\nsymlink containment) + hashFileStream"]
  Walker --> Orchestrator["ScanOrchestrator\n((size, mtimeMs) fast-path, abort/resume,\nbatched TEMP TABLE seen-paths prune)"]
  Orchestrator --> Registry["AdapterRegistry\n(CodexAdapter / GenericAdapter fallback)"]
  Registry --> Streamer["streamJsonlLines\n(4 MiB line cap, O_NONBLOCK, BOM strip, UTF-8 tail trim)"]
  Streamer --> Redactor["redactSecrets\n(linear PEM/PGP scanner, fast-path guarded rules,\nsensitive filename zero-read)"]
  Redactor --> Store["IndexStore (better-sqlite3, WAL, 0o600)\n12 tables, 12 indexes, 500-row chunks"]
  Store --> Metrics["MetricsEngine\n(SQL aggregations + metric_snapshots cache)"]
  Metrics --> CLI["@turnstile/cli (readonly zero-create mode)"]
  Metrics --> IPC["Desktop Main Process\n(lifecycleQueue, senderFrame check, atomic 0o600 exports)"]
  Worker["Desktop UtilityProcess (scan-worker.ts)\nserialized commandQueue + RootWatcher"] <--> Store
  Worker <--> IPC
  IPC <--> Preload["Sandboxed Preload (dist/preload/index.cjs)\ncontextBridge: window.turnstile"]
  Preload <--> Renderer["React 19 Renderer\nOverview / Evaluation / SessionDetail / Roots"]
```

## Bounded-Memory Pipeline (FR-23)

- **Directory walking (`packages/core/src/scanner/walker.ts`):** Uses an explicit stack and `fs.promises.opendir` (`dir.read()` + `dir.close()` in `finally`), never buffering full directory trees. Tracks directory `(dev, ino)` keys using `{ bigint: true }` stats (skipping dedup when `ino === 0n`), enforces `MAX_WALK_DEPTH = 64`, verifies symlink containment inside `realpath(rootPath)`, propagates `AbortSignal`, and isolates `EACCES`/`ENOENT`/`EPERM`/`ELOOP`/`ENOTDIR`/`ENAMETOOLONG`/`EIO`/`ESTALE` into `WalkEntry.error` (setting `isDirectory: true` on directory errors).
- **Safe regular-file opens (`openRegularFileReadStream`):** Opens files with `O_RDONLY | O_NONBLOCK` and checks `fstat().isFile()` before streaming, rejecting FIFOs, sockets, device nodes, and directories.
- **File hashing (`hashFileStream`):** Streams files via `openRegularFileReadStream` with a default `chunkSize = 65536` (64 KiB) and `AbortSignal` support.
- **JSONL streaming (`packages/core/src/adapters/jsonl-stream.ts`):** Scans raw `Buffer` chunks for `0x0A` with `DEFAULT_MAX_LINE_BYTES = 4 * 1024 * 1024` (4 MiB) and `DEFAULT_CHUNK_SIZE = 65536`. Strips a leading UTF-8 BOM on line 1 and trims incomplete trailing multi-byte UTF-8 sequences via `trimIncompleteUtf8Tail`. Oversized lines switch to `discarding` mode after retaining only the first `1024` bytes (`OVERSIZED_EXCERPT_BYTES`) as `rawExcerpt` and emit `error: 'line_exceeds_max_bytes'`. Malformed JSON at EOF emits `'truncated_json'` (`isEof: true`); valid non-object JSON (even at EOF) and invalid mid-file lines emit `'invalid_json'`. `rawExcerpt` is unredacted; callers must pass it through `redactSecrets` before persisting.
- **Excerpt reads (`packages/core/src/adapters/codex.ts`):** Streams at most `EXCERPT_READ_BYTES + EXCERPT_READ_OVERLAP_BYTES` (`4096 + 256` bytes) via `openRegularFileReadStream`, trims incomplete UTF-8 tails and trailing partial words when truncated, and passes through `redactSecrets(..., 512)`. `redactPayloadExcerpt` pre-bounds inputs to `PAYLOAD_REDACT_WINDOW = 16_384` chars unless `'-----BEGIN '` is present.
- **Batch persistence (`codex.ts`, `db/store.ts`):** Adapters flush `ExtractedFileBundle` batches every `BATCH_SIZE = 500` events plus an EOF flush. `CodexAdapter` caps warnings at `MAX_WARNINGS = 100` per file (plus a single overflow marker), `pendingCalls` at `MAX_PENDING_CALLS = 10_000`, `emittedWorkspaceIds` at `MAX_WORKSPACES = 10_000`, metadata fields at `256` chars, and `cwd` at `4096` chars.
- **SQLite aggregation & drill-down caps (`metrics/engine.ts`):** All 10 metrics aggregate in SQLite; multi-query metrics and summaries wrap queries in explicit read transactions (`db.transaction`) so they observe a consistent snapshot (single-statement metrics rely on implicit statement atomicity unless called through `withReadSnapshot` or a summary method). `listSessions`, `listParseFailures`, `listWorkspaces`, and `getSessionDetail` enforce `MAX_LIMIT = 500` (with uncapped SQL KPI totals on `getSessionDetail`).
- **UI virtualization (`VirtualTable.tsx`):** Renders only the visible window (`overscan = 8`), clamping `scrollTop` when filtered row counts shrink, with ARIA grid/table semantics.

## Incremental Rescans, Fault Isolation & Live Watching

- **Incremental fast-path (`scanner/engine.ts`):** Skips unchanged non-failed files when `(size, mtimeMs, adapterId, adapterVersion)` match (zero file opens, zero hashing). When `mtimeMs` differs, computes stream SHA-256 and updates `mtime_ms` only if the digest and adapter version match. Root paths are normalized via shared `normalizeRootPath` (`fs.realpathSync` with ancestor-walking fallback for non-existent tails).
- **Batched seen-paths pruning (`db/store.ts`, `scanner/engine.ts`):** Creates `TEMP TABLE scan_seen_paths (rel_path TEXT PRIMARY KEY)` per scan, buffers seen relative paths in batches of `2000`, flushes via `IndexStore.markSeenPathsBatch` inside a transaction, and removes unseen rows in `500`-row chunks via `deleteUnseenFilesExcludingPrefixes` while excluding minimal `unreadablePrefixes`.
- **Upfront `history.jsonl` deferral & prompt relinking:** `history.jsonl` is deferred until after rollout files finish so prior `prompt_history` rows survive mid-scan aborts. Committed `realSessionIds` invoke `relinkPromptHistoryForSession` to link matching `events.raw_session_id` rows.
- **Duplicate `session_id` isolation (`db/store.ts`, `scanner/engine.ts`):** `sessions` upserts guard `ON CONFLICT(id) DO UPDATE ... WHERE sessions.file_id = excluded.file_id`. If a second file emits a `session_id` already owned by another `file_id`, `ScanOrchestrator` immediately remaps it to `${id}#f${fileId}` from chunk 1 across all owned child rows (`events` non-`prompt_history`, `toolCalls`, `usage`, `artifacts`) and logs a redacted warning.
- **Fault isolation & resume:** Files start with `parse_status = 'failed', parse_error = 'scan_in_progress'` until commit, and failed rescans clear prior extracted data and set `excerpt: null`. Directory walk errors increment `filesFailed` without creating fake `files` rows. Per-file parse exceptions clear partial rows and store a redacted/truncated `parse_error` (max `512` chars). `AbortSignal` finishes `scan_runs` with `status: 'cancelled'`, skips stale deletion pruning, and invalidates snapshots whenever `mutated` is true. Progress callback errors are caught so UI bugs cannot abort a scan.
- **Stub session validation:** If an adapter emits child records before the EOF `SessionRecord`, `ScanOrchestrator` inserts a temporary placeholder session (`startedAt: '9999-12-31T23:59:59.999Z'` fallback) and verifies at EOF that every stubbed `sessionId` received a real `SessionRecord`; otherwise it throws and clears partial rows.
- **Warnings persistence:** Warnings are sanitized via `redactSecrets` before deduplication (capped at `20` items, `512` chars) and stored in `files.parse_error` while keeping `parse_status` as `'parsed'`/`'fallback'`.
- **Worker serialization (`packages/desktop/src/worker/scan-worker.ts`, `scanner/watcher.ts`):** `createWorkerController` serializes `scan_root`, `scan_all`, and `set_watch` on `commandQueue`. Before a scan begins, it pauses `RootWatcher` (`stopWatch()`), awaits the full scan promise, and resumes watching afterward (wrapping `startWatch` in `try/catch` inside `finally`). A `shuttingDown` flag drains `commandQueue` on `shutdown()` with double-signal protection. `RootWatcher` enforces `followSymlinks: false`, a global `maxConcurrency = 4` queue with coalescing and dirty re-queue, tracked `closingWatchers`, monotonic `watcherGeneration` guards, `unlinkDir` cleanup via `deleteFilesByPrefix`, and `redactSecrets` on all error messages.
- **Destructive mutation safety (`packages/desktop/src/main/ipc.ts`):** A `lifecycleQueue` mutex serializes mutating/lifecycle IPC calls. `ROOTS_REMOVE` validates root existence before killing the worker. `killWorkerAndWait` removes listeners cleanly, escalates to `SIGKILL` on timeout, and refuses DB mutation if the worker is still alive. `disposeAsync()` awaits clean teardown on `before-quit` and calls `store.cancelRunningScanRuns()`. `ROOTS_PURGE_ALL` terminates and awaits the worker before calling `store.purgeAll()` (`VACUUM` + `wal_checkpoint(TRUNCATE)`).

## Security & Privacy Model

- **Read-only source folders (FR-2):** No writes, `chmod`, `unlink`, or `mkdir` calls ever target scanned agent folders.
- **Local storage permissions (`platform/paths.ts`, `db/store.ts`, `main/ipc.ts`, `cli/src/cli.ts`):**
  - Data dir: trimmed `TURNSTILE_DATA_DIR` override; else `%LOCALAPPDATA%\turnstile` on `win32`; else `$HOME/.turnstile` on POSIX. `ensureSecureDataDir(..., { enforceExisting })` refuses symlinks and guards `.`, `/tmp`, `os.tmpdir()`, `os.homedir()`, and filesystem roots (`enforceExisting` is enabled only for the default managed data dir).
  - SQLite DB (`turnstile.db`): `lstatSync` rejects symlink DB paths; new DB files are pre-created with `O_CREAT | O_RDWR | O_NOFOLLOW` at mode `0o600`. Sidecars (`-wal`, `-shm`) ignore `ENOENT` during permission enforcement. `purgeAll()` runs `wal_checkpoint(TRUNCATE)` after `VACUUM` and re-enforces `0o600`.
  - Exported JSON/CSV files (CLI `--out` and desktop `export:save`): reject symlinks via `lstatSync`, create missing parent dirs at `0o700`, write to a sibling temp file with `O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW` at mode `0o600`, and atomically `rename`.
- **Sensitive filenames (`security/redact.ts`):** `isSensitiveFilename` skips content reads for case-insensitive basenames matching `auth.json` / `.auth.json` / `auth.{yml,yaml,toml}`, `.env` / `.env.*`, `credentials(.<env>).{json,yml,yaml,toml}`, `secrets(.<env>).{json,yml,yaml}`, `*.{pem,key,p12,pfx,jks,keystore,ppk,kdbx,keytab}`, `id_{rsa,ed25519,ecdsa,dsa,xmss,ecdsa_sk,ed25519_sk}`, and `.{npmrc,netrc,pypirc,git-credentials,pgpass,htpasswd}`.
- **Secret redaction rules (applied before UTF-16 surrogate-safe truncation to `maxExcerptLen = 512`):**
  1. Linear-time `indexOf`-based PEM/PGP private key block scanner (closed or unclosed; immune to ReDoS) → `[REDACTED:PEM_KEY]`
  2. URL credentials (`scheme://user:password@`) → `[REDACTED:URL_PASSWORD]`
  3. `Authorization` / `Proxy-Authorization` headers (`Bearer`, `Basic`, `Token`, quoted/raw `Digest`) → `[REDACTED:TOKEN]`
  4. `Cookie` / `Set-Cookie` headers → `[REDACTED:COOKIE]`
  5. Provider/token rules: Anthropic (`sk-ant-`), Stripe (`sk_live_`/`rk_live_`/`sk_test_`/`rk_test_`), OpenAI (`sk-`), GitHub (`gh[pousr]_`/`github_pat_`), AWS (`AKIA`/`ASIA`), Google (`AIza`), Slack (`xox[baprs]-`), GitLab (`glpat-`), Hugging Face (`hf_`), npm (`npm_`), SendGrid (`SG.`), tightened `Bearer` token, and JWT (`eyJ...`)
  6. TOML triple-quoted (`"""`/`'''`), YAML block scalar (`|`/`>`), URL query string secrets (`key`, `sig`, `signature`, `X-Amz-Signature`, `token`, `api_key`), and generic quoted/unquoted secret assignments (covering escaped `\"`/`\'` and expanded keywords)
  - Guarded by O(n) character/substring fast-paths (`includes('://') && includes('@')`, `hasColon`/`hasEquals`, `SECRET_KEYWORD_FAST_RE`) that skip non-matching regexes without altering match semantics.
- **Electron hardening (`packages/desktop/src/main/security.ts`, `main/index.ts`, `vite.config.ts`):**
  - `webPreferences`: `{ preload: '../preload/index.cjs', contextIsolation: true, nodeIntegration: false, sandbox: true }`.
  - `CSP_HEADER` (production) and `DEV_CSP_HEADER` (dev, allowing `ws://localhost:5173 http://localhost:5173`) injected via Vite `transformIndexHtml` and case-insensitively replacing response headers.
  - `isAllowedRequestUrl`: allows `devtools://`, `data:image/*`, `file://` scoped strictly within `rendererDir`, and (in dev mode) `http://localhost:5173/` and `ws://localhost:5173/`. All other requests (including `data:text/html`) are cancelled in `webRequest.onBeforeRequest`.
  - `isAllowedNavigationUrl`: allows only `entryHtmlPath` (or `http://localhost:5173/` in dev mode).
  - `ipcMain.handle` verifies `event.senderFrame.url` is trusted.
  - `setPermissionRequestHandler` denies all browser permission requests; `setWindowOpenHandler` returns `{ action: 'deny' }`.

## UI Architecture & Styling (§2.3, §3.2)

- Pure React 19 + Tailwind CSS v4 (`@tailwindcss/vite`) + plain CSS (`src/renderer/styles/index.css`) — zero UI component libraries, zero charting libraries, zero CSS-in-JS.
- Zero `@turnstile/core` runtime imports inside `packages/desktop/src/renderer/`; `METRIC_NAMES` is imported from the browser-safe subpath `@turnstile/core/metrics/names` so `dist/preload/index.cjs` never bundles `better-sqlite3` (`~3.3 KB`).
- Custom SVG charts (`BarChart`, `LineChart`, `DonutChart`) use `role="img"`, accessible `aria-label`, responsive `viewBox`, empty-state safety, and `useId()` for gradient uniqueness.
- 4 views: `OverviewView`, `EvaluationView`, `SessionDetailView`, and `RootsView` (folder picker, recursive `.codex` discoverer, live watch toggle, scan/cancel/progress, capped 500-row parse failures table, JSON/CSV export with CSV view selector for token usage, inline-confirmed purge).

## macOS Apple Silicon Packaging

- `packages/desktop/scripts/stage-app.mjs` verifies all 4 desktop dist outputs (`main/index.js`, `worker/scan-worker.js`, `preload/index.cjs`, `renderer/index.html`) plus `packages/core/dist/index.js`, skips `*.map` files, and stages runtime dependencies with nested versioned `node_modules` fallback into `packages/desktop/release/.app-stage`.
- `packages/desktop/electron-builder.yml` packages `.app-stage` for `mac` `arm64` (`dmg`, `dir`) with `npmRebuild: false`, `asarUnpack: ['**/better-sqlite3/**']`, and exclusions for `**/*.map`, `better-sqlite3/deps/**`, `better-sqlite3/src/**`, and non-`darwin-arm64` prebuilds.
- `better-sqlite3@13.2.0` ships Node-API prebuilds (`darwin-arm64.node`), running identically inside both host Node v26.13.1 (ABI 147) and packaged Electron 35.7.5 (ABI 133).
