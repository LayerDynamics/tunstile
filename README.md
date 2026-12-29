# Turnstile

Turnstile is a local-only, read-only analyzer for AI coding agent home folders. It walks agent directories recursively, parses known telemetry formats through versioned provider adapters (falling back to generic inventory for unrecognized files), normalizes data into a local SQLite index, and exposes metrics via both a desktop GUI and a CLI.

**v1 scope:** Codex (`~/.codex/` and project-level `.codex/` folders) on macOS (Apple Silicon). Other providers can be added via the `ProviderAdapter` interface without changing the core scanner, index, or metrics engine.

## Features

- **Streaming, bounded-memory scanner** — handles multi-GB JSONL session rollouts without loading whole files into memory, with SHA-256 fingerprinting for fast incremental rescans and optional live watching (`chokidar`).
- **Provider-agnostic core** — versioned adapter registry (`CodexAdapter` + `GenericAdapter` fallback) with per-file error isolation and adapter coverage reporting.
- **10 normalized metrics** — `files_by_category`, `sessions_per_day`, `session_duration`, `outcome_rates`, `tool_calls`, `error_and_retry_rates`, `token_usage_and_cost`, `artifacts_per_session`, `activity_per_workspace`, and `adapter_coverage`.
- **Desktop GUI (`@turnstile/desktop`)** — Electron shell with an isolated UtilityProcess scan worker and a React + Tailwind CSS + custom SVG dashboard (zero charting/UI component libraries).
- **CLI (`@turnstile/cli`)** — uses the same `@turnstile/core` library for headless scans, root discovery, status checks, metric queries, JSON/CSV exports, index purges, and launching the desktop app.

## Repository Layout

```
packages/core     # Scanner, adapter registry, Codex/Generic adapters, IndexStore, MetricsEngine, exporter
packages/cli      # `turnstile` CLI built on Commander and @turnstile/core
packages/desktop  # Electron main/preload/worker + React/Tailwind/SVG renderer
fixtures/         # Sanitized golden test fixture (`fixtures/codex-sample/`)
docs/             # Specification, implementation plan, and progress log
```

## Quickstart

Requires Node.js >= 22 (tested on Node v26.13.1, Apple Silicon) and `pnpm`.

```bash
pnpm install
pnpm -r build
pnpm -r typecheck
pnpm -r test
```

You can try the CLI against the included golden fixture using an isolated index directory:

```bash
TURNSTILE_DATA_DIR=/tmp/turnstile-smoke node packages/cli/dist/bin.js scan fixtures/codex-sample
TURNSTILE_DATA_DIR=/tmp/turnstile-smoke node packages/cli/dist/bin.js status
TURNSTILE_DATA_DIR=/tmp/turnstile-smoke node packages/cli/dist/bin.js metrics tool_calls --json
TURNSTILE_DATA_DIR=/tmp/turnstile-smoke node packages/cli/dist/bin.js export --format csv --metric files_by_category
rm -rf /tmp/turnstile-smoke
```

## CLI Reference

Run via `node packages/cli/dist/bin.js <command>` (or `turnstile <command>` when linked). Override the default index location with `TURNSTILE_DATA_DIR`.

| Command | Description |
|---------|-------------|
| `turnstile scan <path...> [--full] [--watch] [--discover] [--json]` | Scan one or more agent folders (or discover `.codex` roots under parent directories with `--discover`). `--full` ignores cached fingerprints; `--watch` keeps updating until `SIGINT`/`SIGTERM`. |
| `turnstile discover <parentDir> [--add] [--json]` | Recursively discover project-level `.codex` folders under `<parentDir>`. Pass `--add` to register them in the index. |
| `turnstile status [--json]` | Show database path, registered roots, adapter coverage, session outcomes, file categories, and recent scan runs. |
| `turnstile metrics <name> [--provider <id>] [--workspace <id>] [--since <iso>] [--until <iso>] [--json]` | Query one of the 10 catalog metrics with optional filters. |
| `turnstile export --format <json\|csv> [--metric <name>] [--view <byModel\|byDay>] [--out <file>] [--provider <id>] [--workspace <id>] [--since <iso>] [--until <iso>]` | Export metrics as JSON (all 10 metrics, or one with `--metric`) or RFC-4180 CSV (`--metric` required; `--view` selects `byModel` or `byDay` for `token_usage_and_cost`). Read-only commands (`status`, `metrics`, `export`) open the DB in read-only zero-create mode when absent. |
| `turnstile purge [--root <id>] --yes` | Remove a single root (`--root <id>`) or purge all indexed telemetry. Refuses to run without `--yes`. |
| `turnstile ui` | Launch the installed or built Turnstile desktop application detached. |

Exit codes: `0` success, `1` runtime/I/O error (missing path, root not found, desktop app not built), `2` invalid arguments or refused destructive action.

## Desktop App

Start the renderer dev server and launch Electron against it (in a second terminal after building):

```bash
pnpm --filter @turnstile/desktop dev
pnpm --filter @turnstile/desktop dev:electron
```

Build and package the macOS Apple Silicon app bundle (`packages/desktop/release/mac-arm64/Turnstile.app`):

```bash
pnpm --filter @turnstile/desktop package:mac:dir
```

`package:mac:dir` runs `pnpm run build`, stages `@turnstile/core` and its runtime dependencies (`better-sqlite3`, `chokidar`, `readdirp`, `node-addon-api`) into `packages/desktop/release/.app-stage`, and invokes `electron-builder --mac dir --arm64` with `npmRebuild: false` so pnpm workspace symlinks resolve cleanly inside `app.asar` while unpacking `better-sqlite3` (`asarUnpack: ['**/better-sqlite3/**']`). Packaging excludes `**/*.map`, `better-sqlite3/deps/**`, `better-sqlite3/src/**`, and non-`darwin-arm64` prebuilds. `better-sqlite3@13.2.0` ships Node-API prebuilds (`darwin-arm64.node`), running identically on host Node v26 and Electron 35.7.5 (Node v22.16.0).

To produce a `.dmg` alongside the `.app` bundle, run `pnpm --filter @turnstile/desktop package:mac`.

## Benchmarks

Run the NFR stress benchmarks (pure Node.js, OQ-7):

```bash
BENCH_FILE_COUNT=100000 pnpm --filter @turnstile/core bench
```

Measured on Apple Silicon (Wave 6, post-adversarial audit):

| Benchmark | Target | Measured |
|-----------|--------|----------|
| Initial scan throughput (200 MiB mixed) | >= 50 MB/s | `56.74 MiB/s` |
| Peak RSS on 1.50 GiB single rollout JSONL | < 1024 MiB | `307.94 MiB` |
| No-change incremental rescan (100k files) | < 2000 ms | `1802.53 ms` |
| Dashboard query latency (p95, uncached) | < 300 ms | `5.74 ms` (worst metric `6.05 ms`) |

## Security & Privacy

- **Read-only source access (FR-2):** Turnstile never writes to, moves, or deletes files inside scanned agent folders (verified against `0o555` read-only fixtures and SHA-256 integrity checks).
- **Zero network traffic (FR-17):** No telemetry or agent data leaves the machine. The Electron session enforces a strict CSP and cancels outbound requests in `webRequest.onBeforeRequest` (allowing only `devtools://`, `data:image/*`, `file://` scoped to `rendererDir`, and `http://localhost:5173/` + `ws://localhost:5173/` in dev mode).
- **User-only index permissions:** The Turnstile data directory is created with mode `0o700` and the SQLite database file (including after `VACUUM` + `wal_checkpoint(TRUNCATE)`) is enforced at mode `0o600`, refusing symlinks. Exports use atomic symlink-safe `0o600` temp-file + `rename` writes.
- **Secret redaction (FR-12):** Stored excerpts are scrubbed with a linear-time PEM/PGP scanner and fast-path guarded secret/auth/cookie/URL/provider/TOML/YAML/query rules before persistence.
- **Credentials excluded:** `auth.json` (including nested paths) and other sensitive credential/key files are never read; only file metadata (size, timestamps, category) is inventoried.
- **Sandboxed renderer:** Electron windows run with `contextIsolation: true`, `nodeIntegration: false`, and `sandbox: true`.

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — package layout, streaming pipeline, security model, UI, and macOS packaging
- [docs/DATA-MODEL.md](docs/DATA-MODEL.md) — SQLite schema (12 tables, 12 indexes), 10 catalog metrics, and Codex pricing table
- [docs/ADAPTERS.md](docs/ADAPTERS.md) — `ProviderAdapter` contract, `GenericAdapter`, `CodexAdapter` routing/parsing, and extension guide
- [docs/IPC-AND-CLI.md](docs/IPC-AND-CLI.md) — Electron IPC channels, `UtilityProcess` worker protocol, and full CLI reference
- [docs/specs/SPEC-1-turnstile.md](docs/specs/SPEC-1-turnstile.md) — product specification and requirements
- [docs/plans/PLAN-1-turnstile-v1.md](docs/plans/PLAN-1-turnstile-v1.md) — v1 implementation plan
- [docs/plans/PROGRESS.md](docs/plans/PROGRESS.md) — task status, benchmark records, and decisions log
