# Turnstile IPC, Worker & CLI Reference

Derived from `packages/desktop/src/shared/ipc-types.ts`, `packages/desktop/src/main/ipc.ts`, `packages/desktop/src/preload/index.ts`, `packages/desktop/src/worker/scan-worker.ts`, and `packages/cli/src/cli.ts`.

## Desktop IPC Contract (`window.turnstile`)

All renderer ↔ main communication passes through `contextBridge.exposeInMainWorld('turnstile', api)` in the sandboxed CommonJS preload bundle (`dist/preload/index.cjs`).

### Request/Response Channels (`ipcMain.handle` / `ipcRenderer.invoke`)

| Preload Method | IPC Channel Constant | Channel String | Notes |
|----------------|----------------------|----------------|-------|
| `roots.list()` | `ROOTS_LIST` | `turnstile:roots:list` | Returns `SourceRootRecord[]`. |
| `roots.add(rootPath)` | `ROOTS_ADD` | `turnstile:roots:add` | Validates directory exists, detects provider, upserts provider + root, refreshes watcher if enabled. |
| `roots.pickFolder()` | `ROOTS_PICK_FOLDER` | `turnstile:roots:pickFolder` | Opens native directory dialog; returns path or `null`. |
| `roots.discover(parentDir?)` | `ROOTS_DISCOVER` | `turnstile:roots:discover` | Defaults to `os.homedir()`, uses `maxDepth: 5` (matching CLI). |
| `roots.remove(rootId)` | `ROOTS_REMOVE` | `turnstile:roots:remove` | Validates positive int; kills & awaits worker if `isScanning \|\| watchEnabled`, marks running scans `'cancelled'`, removes root, broadcasts `SCAN_COMPLETE` `[]` if scan was active, restarts watch if enabled & roots remain. |
| `roots.purgeAll()` | `ROOTS_PURGE_ALL` | `turnstile:roots:purgeAll` | Sets `watchEnabled = false`, `isScanning = false`, kills & awaits worker, calls `store.purgeAll()`. |
| `scan.start(options?)` | `SCAN_START` | `turnstile:scan:start` | Accepts `{ rootId?, full? }`; sends `scan_root` or `scan_all` to worker. |
| `scan.cancel()` | `SCAN_CANCEL` | `turnstile:scan:cancel` | Sends `cancel_scan` to active worker (no-op if no worker exists). |
| `watch.set(enabled)` | `WATCH_SET` | `turnstile:watch:set` | Sends `set_watch` to worker and returns boolean state. |
| `metrics.overview(filters?)` | `METRICS_OVERVIEW` | `turnstile:metrics:overview` | Sanitizes filters; expands bare `YYYY-MM-DD` `since` → `T00:00:00.000Z`, `until` → `T23:59:59.999Z`. |
| `metrics.evaluation(filters?)` | `METRICS_EVALUATION` | `turnstile:metrics:evaluation` | Returns `EvaluationSummary`. |
| `metrics.sessions(filters?)` | `METRICS_SESSIONS` | `turnstile:metrics:sessions` | Validates `outcome`, clamps `limit` to `500` (matching `MetricsEngine`). |
| `metrics.sessionDetail(sessionId, options?)` | `METRICS_SESSION_DETAIL` | `turnstile:metrics:sessionDetail` | Clamps `options.limit` to `1..500`; empty ID returns `null`. |
| `metrics.parseFailures(filters?)` | `METRICS_PARSE_FAILURES` | `turnstile:metrics:parseFailures` | Paginated hard failures (`parse_status = 'failed'`), clamps `limit` to `500`. |
| `metrics.workspaces(providerId?)` | `METRICS_WORKSPACES` | `turnstile:metrics:workspaces` | Returns `WorkspaceRecord[]`. |
| `export.save(options)` | `EXPORT_SAVE` | `turnstile:export:save` | Native save dialog; validates `format` (`'json' \| 'csv'`) and `metric` (when provided, default `'sessions_per_day'`); writes with `mode: 0o600` + `enforceSecureFilePermissions`. |

### Push Event Channels (`webContents.send` / `ipcRenderer.on`)

Each subscribe method returns an `unsubscribe: () => void` cleanup callback.

| Preload Method | IPC Channel Constant | Channel String | Payload |
|----------------|----------------------|----------------|---------|
| `scan.onProgress(cb)` | `SCAN_PROGRESS` | `turnstile:scan:progress` | `ScanProgress` |
| `scan.onComplete(cb)` | `SCAN_COMPLETE` | `turnstile:scan:complete` | `ScanReport[]` |
| `watch.onUpdate(cb)` | `WATCH_UPDATE` | `turnstile:watch:update` | `WatchUpdateEvent` (also delivers worker `error` events with `relPath: context \| 'scan'` and unexpected exits with `relPath: 'worker_exit'`). |

### UtilityProcess Protocol (`scan-worker.ts`)

**Inbound (`WorkerCommand`):**
- `{ type: 'scan_root'; rootPath: string; full?: boolean }`
- `{ type: 'scan_all'; full?: boolean }`
- `{ type: 'cancel_scan' }` (bypasses `commandQueue` to abort immediately)
- `{ type: 'set_watch'; enabled: boolean }`

**Outbound (`WorkerEvent`):**
- `{ type: 'scan_progress'; progress: ScanProgress }`
- `{ type: 'scan_complete'; reports: ScanReport[] }`
- `{ type: 'watch_update'; event: WatchUpdateEvent }`
- `{ type: 'error'; message: string; context?: string }`

## CLI Reference (`@turnstile/cli`)

Programmatic entrypoint: `runCli(argv: string[], io?: { stdout?, stderr? }): Promise<number>` (used by tests without calling `process.exit`). Binary entrypoint: `packages/cli/dist/bin.js` (`turnstile`).

**Exit codes:** `0` success (and `--help`/`--version`), `1` runtime/I/O error (inaccessible path, missing root ID, desktop app not built/launch error), `2` invalid arguments, unknown metric name, invalid ISO timestamp / `since > until`, missing/invalid `--format`, `--format csv` without `--metric`, non-positive-int `--root`, or `purge` without `--yes`.

| Command | Flags | Behavior |
|---------|-------|----------|
| `turnstile scan <path...>` | `--full`, `--watch`, `--discover`, `--json` | Scans explicit paths (normalized via `realpathSync`, or discovers `.codex` folders first with `--discover`, default `maxDepth: 5`). `--watch --json` emits single-line NDJSON reports + watch events; `--watch` shuts down `RootWatcher` before closing SQLite on `SIGINT`/`SIGTERM`. |
| `turnstile discover <parentDir>` | `--add`, `--json` | Recursively finds project-level `.codex` folders under `<parentDir>`. `--add` detects provider and registers each root. |
| `turnstile status` | `--json` | Outputs `dbPath`, `roots`, `coverage`, `filesByCategory`, `outcomeRates`, and `recentScans` (last 20). |
| `turnstile metrics <name>` | `--provider <id>`, `--workspace <id>`, `--since <iso>`, `--until <iso>`, `--json` | Queries one of the 10 `METRIC_NAMES`. |
| `turnstile export` | `--format <json\|csv>` (required), `--metric <name>` (required for `csv`), `--out <file>`, `--provider <id>`, `--workspace <id>`, `--since <iso>`, `--until <iso>` | JSON exports all 10 metrics (`exportMetricsJson`), or `{ schemaVersion, exportedAt, filters, metric, value }` when `--metric` is given. CSV writes RFC-4180 output. `--out` writes with `mode: 0o600` + `enforceSecureFilePermissions`. |
| `turnstile purge` | `--root <id>`, `--yes` (required) | Removes a single root by ID or runs `store.purgeAll()`. |
| `turnstile ui` | — | Resolves `/Applications/Turnstile.app`, `packages/desktop/release/mac-arm64/Turnstile.app`, or built `@turnstile/desktop` + local `electron` binary and spawns detached. |
