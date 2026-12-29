# Turnstile v1 Development Progress

**Spec:** [SPEC-1-turnstile.md](../specs/SPEC-1-turnstile.md)
**Plan:** [PLAN-1-turnstile-v1.md](./PLAN-1-turnstile-v1.md)
**Branch:** `feat/turnstile-v1`
**Last Updated:** 2026-12-29 (Comprehensive adversarial audit, Waves 1–6 & post-fix verification audit remediation)

---

## Task Status

| Task | Milestone | Deliverable | Status | Commits | Tests | Notes |
|------|-----------|-------------|--------|---------|-------|-------|
| 1 | M1 | Monorepo scaffold, types, secure paths | Done | `c20afd3` | 10/10 pass (`paths.test.ts`), typecheck & build pass | `better-sqlite3@13.2.0` for Node v26 |
| 2 | M1 | Secret redactor & `better-sqlite3` IndexStore | Done | `21c3c3a` | 58/58 pass (`paths`, `redact`, `store`), typecheck & build pass | 12 tables, 10 indexes, 0o600 perms incl. post-VACUUM |
| 3 | M1 | Streaming walker, SHA-256 hasher, root discoverer | Done | `241e56f` | 70/70 pass (`walker.test.ts`: 12/12), typecheck & build pass | `0o555` read-only & symlink cycle tests pass |
| 4 | M2 | Adapter registry, JSONL streamer, Generic & Codex adapters | Done | `8297b24`, `9508d5d` | 92/92 core pass (`adapters.test.ts`: 17/17), typecheck & build pass | Golden fixture `fixtures/codex-sample/` (7/8 = 87.5%) |
| 5 | M2 | Incremental `ScanOrchestrator` & `chokidar` `RootWatcher` | Done | `2c7606e`, `35b49d3` | 107/107 core pass (`scan-engine`: 14, `watcher`: 1), typecheck & build pass | Stub session EOF check, unreadable subdir guard, bounded warnings |
| 6 | M2 | SQL `MetricsEngine` & JSON/CSV exporter | Done | `0ba58db` | 119/119 core pass (`metrics` + `exporter`: 12/12), typecheck & build pass | Real golden fixture assertions, fan-out-free CTE SQL |
| 7 | M3 | `@turnstile/cli` package | Done | `3901dcc` | 10/10 CLI pass, 119/119 core pass, typecheck & build pass | All 7 commands + exit codes 0/1/2 verified |
| 8 | M3 | `@turnstile/desktop` Electron + React/Tailwind/SVG UI | Done | `61492f7`, `f6ce786` | 14/14 desktop pass, typecheck & build clean; 119/119 core pass | Fixed purge race, worker error/exit UI, `until` date filter |
| 9 | M4 | Fuzzing & NFR stress benchmarks (FR-23, OQ-7) | Done | `206a4d6` | Fuzz 1/1 (200 files), Bench 4/4 pass | OQ-7 resolved: pure Node meets all targets |
| 10 | M4 | macOS arm64 packaging, README & E2E smoke check | Done | `523fe3d` | `pnpm -r typecheck/test/build` pass (144/144), `Turnstile.app` verified, smoke check pass | `better-sqlite3@13.2.0` N-API works in both Electron 35.7.5 (ABI 133) & Node 26 (ABI 147) |

---

## NFR Benchmark Results (final post-audit verification)

| Metric | Target (SPEC §2.2 / FR-23) | Actual | Status |
|--------|---------------------------|--------|--------|
| Initial scan throughput (200 MiB mixed) | `>= 50 MB/s` | `52.83 MiB/s` (`209,715,202` bytes in `3785.94 ms`) | Pass |
| Peak RSS on 1.50 GiB single rollout JSONL | `< 1024 MiB` | `249.09 MiB` (`1,610,612,736` bytes in `5206.95 ms`) | Pass |
| No-change incremental rescan (100k files) | `< 2000 ms` | `1697.82 ms` (`100,000` skipped; initial `38928.16 ms`) | Pass |
| Dashboard query latency (p95, uncached) | `< 300 ms` | `5.50 ms` (500 runs, max `5.81 ms`, worst metric `error_and_retry_rates` `5.76 ms`, filtered `0.35 ms`, `getSessionDetail` `0.20 ms`) | Pass |
| Malformed-input fuzz test (200 files) | 0 throws, 0 source writes | 0 throws, SHA-256 intact (`362 ms`) | Pass |

---

## Rulings & Decisions Log

| Date | Decision | Rationale | Cost if Wrong |
|------|----------|-----------|---------------|
| 2026-12-29 | Full v1 scope (M1–M4) | Confirmed by user | — |
| 2026-12-29 | Custom SVG charts (Tailwind + plain CSS only) | Confirmed by user; satisfies SPEC §2.3/§3.2 | — |
| 2026-12-29 | Explicit roots + recursive `.codex/` auto-discoverer | Confirmed by user (OQ-6) | — |
| 2026-12-29 | `better-sqlite3` with WAL mode & `@electron/rebuild` | Confirmed by user | Re-plan to `node:sqlite` if ABI fails |
| 2026-12-29 | Pin `better-sqlite3@^13.2.0` | `11.x` fails to compile on Node v26.13.1 V8 headers | Check Electron 35+ ABI in Task 8/10 |
| 2026-12-29 | OQ-7 resolved: stay pure Node.js | Benchmarks pass all NFR targets (`81.44 MiB/s`, `1566.23 ms` 100k rescan, `302.42 MiB` RSS) | Revisit only if real workloads exceed targets |
| 2026-12-29 | Final review fix wave (`0ed627f`) | Fixed 4 Must-Fix items + 8 deferred minors (bounded `getSessionDetail`, serialized worker scans, `ROOTS_REMOVE` race, truncated PEM redaction) | Verified by scoped re-review (12/12 addressed, 0 new breakage) |
| 2026-12-29 | Complete test coverage & code-derived docs | Fixed Vitest `release/**` exclusion, added `main-security-ipc.test.ts` + `preload.test.ts` + 3 core test checks (`165/165` passing), wrote `docs/{ARCHITECTURE,DATA-MODEL,ADAPTERS,IPC-AND-CLI}.md` verified against source | `pnpm -r typecheck && pnpm -r test && pnpm -r build` exit `0` |
| 2026-12-29 | Full review fix pass (all Critical, Important & Minor) | Fixed JSON/escaped-JSON secret redaction, cross-file `sessions.id` `#f<fileId>` scoping, watcher pause/resume around scans + generation guard, `incompleteCount` for dangling tool calls, `0o600` overwrite enforcement, `createDefaultRegistry()`, `realpathSync`, `adapterVersion` fast-path, `maxDepth: 5`, `limit: 500`, NDJSON `scan --watch --json`, `setPermissionRequestHandler`, dev HMR WS, `unpricedUsageCount`, UI polish & docs sync | `171/171` tests passing (core 128, cli 12, desktop 31) |
| 2026-12-29 | Comprehensive adversarial audit & Waves 1–6 (`bcbccf9`, `a4f0f02`, `87c6444`, `05d3da4`, `60870d4`, `7beed2a`) | Fixed all findings across 3 parallel Pro adversarial audits: linear PEM/PGP scanner + expanded redaction + fast-path regex guards; symlink/regular-file guards (`O_NONBLOCK`, `O_NOFOLLOW`, `lstatSync`); `events.raw_session_id` + 12 indexes + `busy_timeout` order + `wal_checkpoint(TRUNCATE)`; chunk-1 `#f<fileId>` remap + batched `TEMP TABLE scan_seen_paths` (`2000`-row batches); hardened `CodexAdapter`/`MetricsEngine`/`exporter`/`CLI` (readonly zero-create, atomic `0o600` exports, `--view`); Electron `security.ts` + `lifecycleQueue` + `SIGKILL` escalation + `npmRebuild: false` + `*.map`/non-`darwin-arm64` exclusions + `@turnstile/core/metrics/names`; React UI/SVG charts/`VirtualTable` hardening; restored 4/4 NFR benchmark passes and synced all docs | `269/269` tests passing (core 198, cli 16, desktop 55); 4/4 benchmarks pass |
| 2026-12-29 | Post-Fix Verification Audit remediation | Resolved 100% of remaining findings from Pro auditor over `72c8318..7beed2a` (0 Critical, 1 High, 4 Medium, 6 Low, 6 Nit): fail-closed IPC `senderFrame`/`mainFrame`/`senderFrame.url`; unclosed TOML/quoted secret fallbacks, escaped JSON quotes, split Cookie header regexes, `redactPemBlocks` shared-dash fix, case-insensitive `BEARER_TOKEN_REGEX`, already-redacted TOML guard; `{ bigint: true }` `mtime_ms` parity in `scanSingleFile` + `mutated`-guarded snapshot invalidation; `watchEnabled` reset on `set_watch` error + `disposeAsync` early handler removal/drain; `sanitizeTerminalCell` across CLI outputs + `withReadSnapshot` in `status` + `--view`/desktop `EXPORT_SAVE` parity + `providerId` in `parseFailures` + `handle.chmod(0o600)`; readonly DB symlink check & `wal_checkpoint(TRUNCATE)` busy check; UI `FilterBar`/`formatBytes`/`RootsView` label polish; doc drift synced | `274/274` tests passing (core 203, cli 16, desktop 55); 4/4 benchmarks pass |
