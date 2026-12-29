# Turnstile v1 Development Progress

**Spec:** [SPEC-1-turnstile.md](../specs/SPEC-1-turnstile.md)
**Plan:** [PLAN-1-turnstile-v1.md](./PLAN-1-turnstile-v1.md)
**Branch:** `feat/turnstile-v1`
**Last Updated:** 2026-12-29 (Final whole-branch review & fix wave `0ed627f` approved)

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

## NFR Benchmark Results (Task 9)

| Metric | Target (SPEC §2.2 / FR-23) | Actual | Status |
|--------|---------------------------|--------|--------|
| Initial scan throughput (200 MB mixed) | `>= 50 MB/s` | `81.44 MiB/s` (`209,715,202` bytes) | Pass |
| Peak RSS on 1.5 GB single rollout JSONL | `< 1024 MB` | `302.42 MiB` (`1,610,612,721` bytes) | Pass |
| No-change incremental rescan (100k files) | `< 2000 ms` | `1566.23 ms` (`100,000` skipped) | Pass |
| Dashboard query latency (p95, uncached) | `< 300 ms` | `5.14 ms` (worst metric `5.33 ms`) | Pass |
| Malformed-input fuzz test (200 files) | 0 throws, 0 source writes | 0 throws, SHA-256 intact (`217 ms`) | Pass |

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
