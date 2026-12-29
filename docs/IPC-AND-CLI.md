# Turnstile IPC, Worker & CLI Reference

Derived from `packages/desktop/src/shared/ipc-types.ts`, `packages/desktop/src/main/ipc.ts`, `packages/desktop/src/main/security.ts`, `packages/desktop/src/preload/index.ts`, `packages/desktop/src/worker/scan-worker.ts`, and `packages/cli/src/cli.ts`.

## Desktop IPC Contract (`window.turnstile`)

All renderer ↔ main communication passes through `contextBridge.exposeInMainWorld('turnstile', api)` in the sandboxed CommonJS preload bundle (`dist/preload/index.cjs`). Every `ipcMain.handle` verifies `event.senderFrame.url` via `isTrustedSender` / `isAllowedNavigationUrl`. `shared/ipc-types.ts` re-exports `AdapterCoverage` (type) and browser-safe `METRIC_NAMES` from `@turnstile/core/metrics/names`.

### Request/Response Channels (`ipcMain.handle` / `ipcRenderer.invoke`)

| Preload Method | IPC Channel Constant | Channel String | Notes |
|----------------|----------------------|----------------|-------|
| `roots.list()` | `ROOTS_LIST` | `turnstile:roots:list` | Returns `SourceRootRecord[]`. |
| `roots.add(rootPath)` | `ROOTS_ADD` | `turnstile:roots:add` | Async validation of directory existence; detects provider, upserts provider + root, refreshes watcher if enabled (serialized via `lifecycleQueue`). |
| `roots.pickFolder()` | `ROOTS_PICK_FOLDER` | `turnstile:roots:pickFolder` | Opens native directory dialog; returns path or `null`. |
| `roots.discover(parentDir?)` | `ROOTS_DISCOVER` | `turnstile:roots:discover` | Defaults to `os.homedir()`, rejects non-directory/invalid paths, uses `maxDepth: 5`. |
| `roots.remove(rootId)` | `ROOTS_REMOVE` | `turnstile:roots:remove` | Serialized via `lifecycleQueue`; verifies root exists before killing worker; `killWorkerAndWait` escalates to `SIGKILL` and refuses DB mutation if worker stays alive. |
| `roots.purgeAll()` | `ROOTS_PURGE_ALL` | `turnstile:roots:purgeAll` | Serialized via `lifecycleQueue`; stops watch/scan, kills & awaits worker, calls `store.purgeAll()` (`VACUUM` + `wal_checkpoint(TRUNCATE)`). |
| `scan.start(options?)` | `SCAN_START` | `turnstile:scan:start` | Strict validation of `{ rootId?, full? }`; serialized via `lifecycleQueue`. |
| `scan.cancel()` | `SCAN_CANCEL` | `turnstile:scan:cancel` | Sends `cancel_scan` to active worker (no-op if no worker exists). |
| `scan.getState()` | `SCAN_STATE` | `turnstile:scan:state` | Returns `ScanState` (`{ isScanning, watchEnabled }`) so renderer initializes accurately after reload. |
| `watch.set(enabled)` | `WATCH_SET` | `turnstile:watch:set` | Strict boolean validation; no-op returning `false` when disabling without an active worker. |
| `metrics.overview(filters?)` | `METRICS_OVERVIEW` | `turnstile:metrics:overview` | Strict ISO-date & filter validation via `normalizeFilterDate` / `normalizeFilters`. |
| `metrics.evaluation(filters?)` | `METRICS_EVALUATION` | `turnstile:metrics:evaluation` | Returns `EvaluationSummary`. |
| `metrics.sessions(filters?)` | `METRICS_SESSIONS` | `turnstile:metrics:sessions` | Validates `outcome`, clamps `limit` to `500`. |
| `metrics.sessionDetail(sessionId, options?)` | `METRICS_SESSION_DETAIL` | `turnstile:metrics:sessionDetail` | Clamps `options.limit` to `0..500`; empty ID returns `null`. |
| `metrics.parseFailures(filters?)` | `METRICS_PARSE_FAILURES` | `turnstile:metrics:parseFailures` | Paginated hard failures (`parse_status = 'failed'`), clamps `limit` to `500`. |
| `metrics.workspaces(providerId?)` | `METRICS_WORKSPACES` | `turnstile:metrics:workspaces` | Returns `WorkspaceRecord[]`. |
| `export.save(options)` | `EXPORT_SAVE` | `turnstile:export:save` | Native save dialog; accepts `{ format, metric?, filters?, view?: 'byModel' \| 'byDay' }` (`metric` scopes JSON exports to one metric or exports all 10 when omitted; CSV defaults to `'sessions_per_day'` when omitted; `view` is only valid when `format === 'csv'` and `metric === 'token_usage_and_cost'`); rejects symlinks via `lstatSync`, creates missing parent dirs at `0o700`, writes sibling temp file (`O_CREAT \| O_EXCL \| O_WRONLY \| O_NOFOLLOW`, `0o600`, `handle.chmod(0o600)`), and atomically `rename`s. |

### Push Event Channels (`webContents.send` / `ipcRenderer.on`)

Each subscribe method returns an `unsubscribe: () => void` cleanup callback.

| Preload Method | IPC Channel Constant | Channel String | Payload |
|----------------|----------------------|----------------|---------|
| `scan.onProgress(cb)` | `SCAN_PROGRESS` | `turnstile:scan:progress` | `ScanProgress` |
| `scan.onComplete(cb)` | `SCAN_COMPLETE` | `turnstile:scan:complete` | `ScanReport[]` |
| `watch.onUpdate(cb)` | `WATCH_UPDATE` | `turnstile:watch:update` | `WatchUpdateEvent` (also delivers worker `error` events and unexpected exits with `relPath: 'worker_exit'`). |

### UtilityProcess Protocol (`scan-worker.ts`)

- Strict field-level `isWorkerCommand` validator guards all inbound messages.
- `createWorkerRuntime` startup errors emit `{ type: 'error', context: 'startup' }` and call `process.exit(1)` (which also triggers the main process's `worker_exit` handler).
- `shutdown()` sets `shuttingDown = true`, aborts any active scan, drains `commandQueue`, stops the watcher, and closes SQLite (with double-signal protection).
- `startWatch` in scan `finally` is wrapped in `try/catch` so watch startup errors emit `{ type: 'error' }` without losing scan completion.
- Main process `before-quit` awaits `disposeAsync()` to terminate the worker cleanly (with `SIGKILL` escalation on timeout).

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

Programmatic entrypoint: `runCli(argv: string[], io?: { stdout?, stderr? }): Promise<number>`. Binary entrypoint: `packages/cli/dist/bin.js` (`turnstile`). Version (`--version`) is read dynamically from `packages/cli/package.json`.

**Read-only zero-create mode:** Read-only commands (`status`, `metrics`, `export`) open the database with `{ readonly: true }` (refusing symlinks on POSIX) and fall back to an in-memory empty store (`:memory:`) when the DB file does not yet exist, returning empty success output without creating a file on disk.

**Exit codes:** `0` success (and `--help`/`--version`), `1` runtime/I/O error (inaccessible path, missing root ID, `--discover --watch` finding 0 roots, desktop app not built/launch error), `2` invalid arguments, unknown metric name, invalid ISO timestamp / `since > until`, missing/invalid `--format`, `--format csv` without `--metric`, invalid `--view`, non-positive-int `--root` (strict `/^[1-9]\d*$/`), or `purge` without `--yes`. `SIGINT`/`SIGTERM` during initial scan abort via `AbortController` and exit `130`/`143`.

| Command | Flags | Behavior |
|---------|-------|----------|
| `turnstile scan <path...>` | `--full`, `--watch`, `--discover`, `--json` | Requires at least one directory, normalizes via `realpathSync`, deduplicates nested roots, and optionally discovers `.codex` folders (`maxDepth: 5`). `--discover --watch` exits `1` when 0 roots are found. `--watch --json` emits discriminated single-line NDJSON events; `waitForWatcherShutdown` propagates `watcher.stop()` errors before closing SQLite. |
| `turnstile discover <parentDir>` | `--add`, `--json` | Recursively finds project-level `.codex` folders under `<parentDir>`. `--add` detects provider and registers each root; `formatDiscovery` handles empty `added: []`. |
| `turnstile status` | `--json` | Outputs `dbPath`, `roots`, `coverage`, `filesByCategory`, `outcomeRates`, and `recentScans` (last 20). |
| `turnstile metrics <name>` | `--provider <id>`, `--workspace <id>`, `--since <iso>`, `--until <iso>`, `--json` | Queries one of the 10 `METRIC_NAMES`. `format.ts` sanitizes ANSI/control chars in tables, formats negative/rounded bytes & durations accurately, and surfaces `unknownPct`/`abandonedCount`/`unknownCount`/`unpricedUsageCount`. |
| `turnstile export` | `--format <json\|csv>` (required), `--metric <name>` (required for `csv`), `--view <byModel\|byDay>`, `--out <file>`, `--provider <id>`, `--workspace <id>`, `--since <iso>`, `--until <iso>` | JSON exports all 10 metrics (`exportMetricsJson`) or one metric with trailing `\n`. CSV writes RFC-4180 output with formula-injection neutralization (`'` prefix on strings matching `/^[=+\-@\t\r]/`, preserving negative numbers). `--out` uses atomic symlink-safe `0o600` temp-file + `rename` writes. |
| `turnstile purge` | `--root <id>`, `--yes` (required) | Validates `--root` with `/^[1-9]\d*$/`; removes a single root or runs `store.purgeAll()`. |
| `turnstile ui` | — | Uses cross-platform `resolveDesktopLaunch` (strips `ELECTRON_RUN_AS_NODE` from child env) to spawn the installed app or built `@turnstile/desktop` detached. |
