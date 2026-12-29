# Turnstile v1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build Turnstile v1 — a local-only macOS (Apple Silicon) desktop app and CLI that recursively scans `~/.codex/` and project-level `.codex/` folders read-only, streams all files into a local `better-sqlite3` index under `< 1 GB` peak RSS, computes all SPEC §3.3 metrics and FR-11 evaluation views, and presents them in a Tailwind/CSS React dashboard with custom SVG charts.

**Architecture:** A pnpm TypeScript monorepo with three packages: `@turnstile/core` (read-only streaming scanner, stream SHA-256 hasher, project root auto-discoverer, pluggable adapter registry with `CodexAdapter` + `GenericAdapter` fallback, `better-sqlite3` WAL index store, secret redactor, SQL-backed metrics engine, `chokidar` watcher, JSON/CSV exporter), `@turnstile/cli` (`commander`-based CLI sharing `@turnstile/core`), and `@turnstile/desktop` (Electron 35+ with `UtilityProcess` worker, Vite + React 19 + Tailwind CSS + plain CSS, custom SVG charts, virtualized table).

**Tech Stack:** Node.js 22+ (local toolchain v26.13.1), TypeScript 5.x, pnpm workspaces (v10.28.0), `better-sqlite3` (WAL mode), `chokidar`, `commander`, Electron 35+ (`UtilityProcess`, `electron-builder` macOS `arm64`), Vite, React 19, Tailwind CSS + plain CSS, Vitest.

**Spec:** [SPEC-1-turnstile.md](../specs/SPEC-1-turnstile.md)
**Progress Tracker:** [PROGRESS.md](./PROGRESS.md)

---

## Global Constraints

- **FR-2 (Read-only sources):** Zero writes, moves, renames, or deletes inside any scanned folder (pinned by `0o555` directory test).
- **FR-1 / FR-4 / FR-5 (100% inventory):** Every file under a root is indexed and classified into `logs | sessions | artifacts | workspaces | config | other`.
- **FR-23 / §2.2 (Bounded memory):** Never call `fs.readFile` on data files; stream in 64 KiB chunks; bound JSONL lines to `4 MiB`; commit extracted records in 500-row batches; aggregate in SQLite; virtualize UI lists. Peak RSS `< 1 GB` on a `1.5 GB` single JSONL file.
- **FR-10 / §3.8 (Fault isolation):** Zero uncaught exceptions on malformed/binary/truncated input; errors recorded per file (`parse_status = 'failed'`, `parse_error`).
- **FR-12 / FR-17 / §2.2 (Security):** Zero outbound network calls (enforced by Electron CSP + `webRequest` blocker); data dir `0o700`, SQLite file `0o600`; secrets redacted before insert; `auth.json` never opened for content.
- **§2.3 / §3.2 (UI stack):** React 19 + Tailwind CSS + plain CSS exclusively — zero UI component libraries, zero charting libraries, zero CSS-in-JS.
- **§2.2 (NFR targets):** Initial scan `>= 50 MB/s`; no-change incremental rescan `< 2 s` for 100k files; dashboard query `p95 < 300 ms`.
- **FR-21 / FR-22 (Platform):** Portable core/UI behind `platform/paths.ts`; v1 packaged and tested on macOS Apple Silicon (`arm64`) only.

---

## Confirmed Decisions

1. **Scope:** Full v1 end-to-end — M1 Inventory, M2 Codex adapter + metrics, M3 Desktop GUI + CLI, FR-9 incremental rescans, FR-14 live folder watcher.
2. **Charts (OQ-4):** Custom responsive SVG charts styled exclusively with Tailwind CSS and plain CSS (zero charting/UI-component libraries or CSS-in-JS).
3. **Root Discovery (OQ-6):** Explicit root path registration PLUS a recursive parent-directory auto-discoverer for project-level `.codex/` folders.
4. **Index Store:** `better-sqlite3` (single-file SQLite DB in WAL mode, rebuilt for Electron via `@electron/rebuild`).
5. **OQ-1 (Metric priority):** Overview dashboard surfaces all 4 pillars (Activity, Reliability, Cost/Tokens, Storage) with Reliability/Outcomes promoted in the dedicated Evaluation view.
6. **OQ-2 (Users):** Single local developer on macOS Apple Silicon.
7. **OQ-7 (Node scan speed vs native module):** Resolved empirically by Task 9 benchmarks.

---

## Review Focus

Five failure modes implied by the spec, each pinned by a dedicated test:

1. **Multi-GB JSONL & 50+ MB single line without newlines:** `streamJsonlLines` uses a byte-level state machine with `maxLineBytes = 4_194_304` (4 MiB), discarding excess bytes until `\n` without allocating a giant V8 string *(Tasks 4 & 9)*.
2. **Symlink cycles & ephemeral/unreadable files (`EACCES`/`ENOENT`):** `walkRoot` tracks `Set<string>` of `"${stat.dev}:${stat.ino}"` for directories and yields `{ ...entry, error }` on `stat`/`opendir` failures without aborting *(Task 3)*.
3. **Truncated trailing JSONL line during live Codex write:** `streamJsonlLines` emits `{ lineNumber, error: 'truncated_json', rawExcerpt }` for the incomplete final line while yielding all valid prior lines; next incremental scan sees changed `(size, mtimeMs)` and cleanly re-parses the full file *(Tasks 4 & 5)*.
4. **Deleted or moved files between incremental rescans:** After walking a root, `ScanOrchestrator` computes `stale = existingRelPaths \ seenRelPaths`, deletes them via `deleteFilesByRelPaths` (cascading child tables), and invalidates `metric_snapshots` *(Task 5)*.
5. **Secret leakage in excerpts & `auth.json`:** `redactSecrets` scrubs 7 concrete secret patterns before any DB write; `isSensitiveFilename` skips content reads for `auth.json`, `.env*`, `*.pem`, `*.key`, `credentials*.json`, `id_rsa`, `id_ed25519` *(Tasks 2 & 4)*.

---

## Repository Layout

```text
turnstile/
├── package.json                         # pnpm workspace root scripts
├── pnpm-workspace.yaml                  # packages/*
├── tsconfig.base.json                   # shared strict TypeScript config
├── vitest.config.ts                     # workspace test config
├── .gitignore
├── docs/
│   ├── specs/SPEC-1-turnstile.md
│   └── plans/
│       ├── PLAN-1-turnstile-v1.md
│       └── PROGRESS.md
├── packages/
│   ├── core/                            # @turnstile/core
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   ├── src/
│   │   │   ├── index.ts                 # public barrel export
│   │   │   ├── types.ts                 # normalized data model & report types
│   │   │   ├── platform/paths.ts        # portable data dir + 0700/0600 permissions
│   │   │   ├── security/redact.ts       # secret detection & redaction
│   │   │   ├── db/schema.ts             # SQLite DDL & migrations
│   │   │   ├── db/store.ts              # IndexStore (better-sqlite3)
│   │   │   ├── scanner/walker.ts        # streaming walker, stream SHA-256, root discovery
│   │   │   ├── scanner/engine.ts        # ScanOrchestrator (incremental, resumable, isolated)
│   │   │   ├── scanner/watcher.ts       # RootWatcher (chokidar, debounced)
│   │   │   ├── adapters/types.ts        # versioned ProviderAdapter interface
│   │   │   ├── adapters/registry.ts     # AdapterRegistry
│   │   │   ├── adapters/jsonl-stream.ts # bounded streaming JSONL reader
│   │   │   ├── adapters/generic.ts      # GenericAdapter fallback
│   │   │   ├── adapters/codex.ts        # CodexAdapter (~/.codex/ & .codex/)
│   │   │   ├── metrics/engine.ts        # MetricsEngine (all catalog & eval queries)
│   │   │   └── export/exporter.ts       # JSON & CSV exporter
│   │   └── test/
│   ├── cli/                             # @turnstile/cli
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   ├── src/{bin.ts,cli.ts,format.ts}
│   │   └── test/cli.test.ts
│   └── desktop/                         # @turnstile/desktop
│       ├── package.json
│       ├── tsconfig.json
│       ├── electron-builder.yml         # macOS arm64 packaging
│       ├── vite.config.ts
│       ├── index.html
│       ├── src/
│       │   ├── shared/ipc-types.ts
│       │   ├── worker/scan-worker.ts
│       │   ├── main/{index.ts,ipc.ts}
│       │   ├── preload/index.ts
│       │   └── renderer/
│       │       ├── main.tsx
│       │       ├── App.tsx
│       │       ├── styles/index.css
│       │       ├── hooks/useMetrics.ts
│       │       ├── components/{FilterBar,KpiCard,CoverageBanner,VirtualTable}.tsx
│       │       ├── components/charts/{BarChart,LineChart,DonutChart}.tsx
│       │       └── views/{OverviewView,EvaluationView,SessionDetailView,RootsView}.tsx
│       └── test/{charts.test.tsx,views.test.tsx}
└── fixtures/
    └── codex-sample/
```

---

### Task 1: Workspace Setup, Normalized Types & Secure Platform Paths

**Files:**
- Create: `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `vitest.config.ts`
- Create: `packages/core/package.json`, `packages/core/tsconfig.json`
- Create: `packages/core/src/types.ts`, `packages/core/src/platform/paths.ts`, `packages/core/src/index.ts`
- Test: `packages/core/test/paths.test.ts`

**Exact Contracts:**
- `tsconfig.base.json`: `"target": "ES2023"`, `"module": "NodeNext"`, `"moduleResolution": "NodeNext"`, `"strict": true`, `"noUncheckedIndexedAccess": true`, `"exactOptionalPropertyTypes": true`, `"declaration": true`, `"sourceMap": true`, `"esModuleInterop": true`, `"skipLibCheck": true`.
- `packages/core/package.json`: `"name": "@turnstile/core"`, `"type": "module"`, deps: `better-sqlite3`, `chokidar`; devDeps: `typescript`, `vitest`, `@types/node`, `@types/better-sqlite3`. Scripts: `build`, `typecheck`, `test`, `bench`.
- `packages/core/src/types.ts`:
  ```ts
  export type FileCategory = 'logs' | 'sessions' | 'artifacts' | 'workspaces' | 'config' | 'other';
  export type ParseStatus = 'parsed' | 'fallback' | 'failed' | 'skipped';
  export type SessionOutcome = 'completed' | 'failed' | 'abandoned' | 'unknown';
  export type LinkConfidence = 'high' | 'medium' | 'unlinked';
  export type EventType =
    | 'session_meta' | 'turn_context' | 'message' | 'reasoning'
    | 'tool_call' | 'tool_result' | 'error' | 'compacted'
    | 'token_count' | 'prompt_history' | 'config';

  export interface ProviderRecord {
    id: string;
    name: string;
    folderSignature: string;
    adapterVersion: string;
  }

  export interface SourceRootRecord {
    id: number;
    path: string;
    providerId: string;
    lastScanAt: string | null;
  }

  export interface FileRecord {
    id?: number;
    rootId: number;
    relPath: string;
    absPath: string;
    category: FileCategory;
    size: number;
    mtimeMs: number;
    hash: string;
    parseStatus: ParseStatus;
    parseError: string | null;
    adapterId: string;
    adapterVersion: string;
    excerpt: string | null;
    updatedAt: string;
  }

  export interface WorkspaceRecord {
    id: string;
    path: string;
    providerId: string;
  }

  export interface SessionRecord {
    id: string;
    fileId: number;
    rootId: number;
    providerId: string;
    workspaceId: string | null;
    startedAt: string;
    endedAt: string | null;
    durationMs: number | null;
    outcome: SessionOutcome;
    model: string | null;
    cliVersion: string | null;
    originator: string | null;
  }

  export interface EventRecord {
    id?: number;
    fileId: number;
    sessionId: string | null;
    ordinal: number;
    timestamp: string;
    type: EventType;
    payloadExcerpt: string | null;
  }

  export interface ToolCallRecord {
    id?: number;
    fileId: number;
    eventId: number | null;
    sessionId: string;
    callId: string | null;
    toolName: string;
    startedAt: string | null;
    endedAt: string | null;
    durationMs: number | null;
    exitStatus: number | null;
    isError: boolean;
    isRetry: boolean;
  }

  export interface ArtifactRecord {
    id?: number;
    fileId: number;
    sessionId: string | null;
    linkConfidence: LinkConfidence;
    artifactType: string;
    size: number;
  }

  export interface UsageRecord {
    id?: number;
    fileId: number;
    sessionId: string;
    timestamp: string | null;
    model: string | null;
    tokensIn: number;
    tokensCachedIn: number;
    tokensOut: number;
    tokensReasoning: number;
    costUsd: number | null;
    costIsEstimated: boolean;
  }

  export interface MetricSnapshotRecord {
    cacheKey: string;
    metricId: string;
    filtersJson: string;
    valueJson: string;
    computedAt: string;
  }

  export interface QueryFilters {
    providerId?: string;
    workspaceId?: string;
    rootId?: number;
    since?: string; // ISO-8601 UTC inclusive
    until?: string; // ISO-8601 UTC inclusive
  }

  export interface ScanReport {
    id?: number;
    rootId: number;
    providerId: string;
    status: 'running' | 'completed' | 'cancelled' | 'failed';
    startedAt: string;
    finishedAt: string | null;
    durationMs: number;
    filesSeen: number;
    filesParsed: number;
    filesFallback: number;
    filesFailed: number;
    filesSkipped: number;
    filesDeleted: number;
    bytesScanned: number;
  }

  export interface ScanProgress {
    rootId: number;
    filesSeen: number;
    filesParsed: number;
    filesFallback: number;
    filesSkipped: number;
    filesFailed: number;
    bytesScanned: number;
    currentFile: string;
  }

  export interface AdapterCoverage {
    providerId: string;
    totalFiles: number;
    parsedFiles: number;
    fallbackFiles: number;
    failedFiles: number;
    coveragePct: number;       // 0..100, rounded to 1 decimal
    needsRemediation: boolean; // true when coveragePct < 90 (SPEC §6.3)
  }

  export interface ExtractedFileBundle {
    workspaces: WorkspaceRecord[];
    sessions: SessionRecord[];
    events: EventRecord[];
    toolCalls: ToolCallRecord[];
    artifacts: ArtifactRecord[];
    usage: UsageRecord[];
    fileExcerpt?: string;
    warnings?: string[];
  }
  ```
- `packages/core/src/platform/paths.ts`:
  - `getDataDir(env = process.env, platform = process.platform): string` → `env.TURNSTILE_DATA_DIR` if non-empty; else if `platform === 'win32'`, `path.win32.join(env.LOCALAPPDATA ?? path.win32.join(os.homedir(), 'AppData', 'Local'), 'turnstile')`; else `path.posix.join(env.HOME ?? os.homedir(), '.turnstile')`.
  - `getDefaultDbPath(env = process.env, platform = process.platform): string` → joins `turnstile.db` onto `getDataDir`.
  - `ensureSecureDataDir(dirPath: string): void` → `fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 })`; on POSIX (`process.platform !== 'win32'`) calls `fs.chmodSync(dirPath, 0o700)`.
  - `enforceSecureFilePermissions(filePath: string): void` → on POSIX calls `fs.chmodSync(filePath, 0o600)`.

**Steps:**
- [ ] Create root workspace config files (`package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `vitest.config.ts`) and `packages/core/{package.json,tsconfig.json}`. Run `pnpm install`.
- [ ] Write failing test `packages/core/test/paths.test.ts` asserting `darwin`/`linux`/`win32` resolution, `TURNSTILE_DATA_DIR` override, `(statSync(dir).mode & 0o777) === 0o700`, and `(statSync(file).mode & 0o777) === 0o600`.
- [ ] Run `pnpm --filter @turnstile/core test paths.test.ts` (verify FAIL).
- [ ] Implement `packages/core/src/types.ts`, `packages/core/src/platform/paths.ts`, and `packages/core/src/index.ts`.
- [ ] Run `pnpm --filter @turnstile/core test paths.test.ts && pnpm --filter @turnstile/core typecheck` (verify PASS).
- [ ] Commit: `feat(core): scaffold workspace, normalized types, and secure platform paths`.

---

### Task 2: Secret Redactor & `better-sqlite3` IndexStore

**Files:**
- Create: `packages/core/src/security/redact.ts`
- Create: `packages/core/src/db/schema.ts`
- Create: `packages/core/src/db/store.ts`
- Modify: `packages/core/src/index.ts` (export new symbols)
- Test: `packages/core/test/redact.test.ts`, `packages/core/test/store.test.ts`

**Interfaces:**
- Consumes: `types.ts`, `platform/paths.ts`
- Produces:
  - `isSensitiveFilename(relPath: string): boolean` — case-insensitive match on basename: `auth.json`, `.env`, `.env.*`, `credentials.json`, `credentials.*.json`, `*.pem`, `*.key`, `id_rsa`, `id_ed25519`.
  - `redactSecrets(input: string, maxExcerptLen = 512): { text: string; redactedCount: number }` — applies ordered regexes:
    1. PEM blocks: `/-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----/g` → `[REDACTED:PEM_KEY]`
    2. Anthropic keys: `/\bsk-ant-[A-Za-z0-9_-]{20,}\b/g` → `[REDACTED:ANTHROPIC_KEY]` *(before generic `sk-`!)*
    3. OpenAI keys: `/\bsk-(?:proj-|svcacct-|live-)?[A-Za-z0-9_-]{20,}\b/g` → `[REDACTED:OPENAI_KEY]`
    4. GitHub tokens: `/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g` → `[REDACTED:GITHUB_TOKEN]`
    5. AWS Access Key IDs: `/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g` → `[REDACTED:AWS_KEY]`
    6. Bearer / JWT tokens: `/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi` → `Bearer [REDACTED:TOKEN]` and `/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g` → `[REDACTED:JWT]`
    7. Generic assignment secrets: `/((?:api[_-]?key|secret|token|password|passwd)\s*[:=]\s*["']?)([A-Za-z0-9_\-./+]{16,})(["']?)/gi` → `$1[REDACTED:SECRET]$3`
    - Truncates to `maxExcerptLen` with trailing `'…'` **after** redaction (so a secret straddling the cutoff is still scrubbed).
  - Exact SQLite schema (`schema.ts`, `PRAGMA journal_mode = WAL`, `PRAGMA foreign_keys = ON`, `PRAGMA busy_timeout = 5000`):
    ```sql
    CREATE TABLE IF NOT EXISTS schema_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      folder_signature TEXT NOT NULL,
      adapter_version TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS source_roots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT NOT NULL UNIQUE,
      provider_id TEXT NOT NULL REFERENCES providers(id),
      last_scan_at TEXT
    );

    CREATE TABLE IF NOT EXISTS files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      root_id INTEGER NOT NULL REFERENCES source_roots(id) ON DELETE CASCADE,
      rel_path TEXT NOT NULL,
      abs_path TEXT NOT NULL,
      category TEXT NOT NULL CHECK(category IN ('logs','sessions','artifacts','workspaces','config','other')),
      size INTEGER NOT NULL,
      mtime_ms INTEGER NOT NULL,
      hash TEXT NOT NULL,
      parse_status TEXT NOT NULL CHECK(parse_status IN ('parsed','fallback','failed','skipped')),
      parse_error TEXT,
      adapter_id TEXT NOT NULL,
      adapter_version TEXT NOT NULL,
      excerpt TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE(root_id, rel_path)
    );

    CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      path TEXT NOT NULL,
      provider_id TEXT NOT NULL REFERENCES providers(id),
      UNIQUE(provider_id, path)
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
      root_id INTEGER NOT NULL REFERENCES source_roots(id) ON DELETE CASCADE,
      provider_id TEXT NOT NULL REFERENCES providers(id),
      workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      duration_ms INTEGER,
      outcome TEXT NOT NULL CHECK(outcome IN ('completed','failed','abandoned','unknown')),
      model TEXT,
      cli_version TEXT,
      originator TEXT
    );

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
      session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL,
      timestamp TEXT NOT NULL,
      type TEXT NOT NULL,
      payload_excerpt TEXT
    );

    CREATE TABLE IF NOT EXISTS tool_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
      event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      call_id TEXT,
      tool_name TEXT NOT NULL,
      started_at TEXT,
      ended_at TEXT,
      duration_ms INTEGER,
      exit_status INTEGER,
      is_error INTEGER NOT NULL DEFAULT 0 CHECK(is_error IN (0,1)),
      is_retry INTEGER NOT NULL DEFAULT 0 CHECK(is_retry IN (0,1))
    );

    CREATE TABLE IF NOT EXISTS artifacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
      session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      link_confidence TEXT NOT NULL CHECK(link_confidence IN ('high','medium','unlinked')),
      artifact_type TEXT NOT NULL,
      size INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      timestamp TEXT,
      model TEXT,
      tokens_in INTEGER NOT NULL DEFAULT 0,
      tokens_cached_in INTEGER NOT NULL DEFAULT 0,
      tokens_out INTEGER NOT NULL DEFAULT 0,
      tokens_reasoning INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL,
      cost_is_estimated INTEGER NOT NULL DEFAULT 1 CHECK(cost_is_estimated IN (0,1))
    );

    CREATE TABLE IF NOT EXISTS metric_snapshots (
      cache_key TEXT PRIMARY KEY,
      metric_id TEXT NOT NULL,
      filters_json TEXT NOT NULL,
      value_json TEXT NOT NULL,
      computed_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS scan_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      root_id INTEGER NOT NULL REFERENCES source_roots(id) ON DELETE CASCADE,
      provider_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('running','completed','cancelled','failed')),
      started_at TEXT NOT NULL,
      finished_at TEXT,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      files_seen INTEGER NOT NULL DEFAULT 0,
      files_parsed INTEGER NOT NULL DEFAULT 0,
      files_fallback INTEGER NOT NULL DEFAULT 0,
      files_failed INTEGER NOT NULL DEFAULT 0,
      files_skipped INTEGER NOT NULL DEFAULT 0,
      files_deleted INTEGER NOT NULL DEFAULT 0,
      bytes_scanned INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_files_root_status ON files(root_id, parse_status);
    CREATE INDEX IF NOT EXISTS idx_files_category ON files(category);
    CREATE INDEX IF NOT EXISTS idx_sessions_filter ON sessions(provider_id, workspace_id, started_at);
    CREATE INDEX IF NOT EXISTS idx_sessions_file ON sessions(file_id);
    CREATE INDEX IF NOT EXISTS idx_events_session_ord ON events(session_id, ordinal);
    CREATE INDEX IF NOT EXISTS idx_events_file ON events(file_id);
    CREATE INDEX IF NOT EXISTS idx_tool_calls_session ON tool_calls(session_id, id);
    CREATE INDEX IF NOT EXISTS idx_tool_calls_name ON tool_calls(tool_name, is_error);
    CREATE INDEX IF NOT EXISTS idx_usage_session ON usage(session_id);
    CREATE INDEX IF NOT EXISTS idx_artifacts_session ON artifacts(session_id);
    ```
  - `class IndexStore`:
    - `constructor(dbPath: string)` (creates parent dir via `ensureSecureDataDir`, opens `better-sqlite3`, sets PRAGMAs, runs `initSchema`, enforces `0o600` on `dbPath` when not `:memory:`)
    - `close(): void`
    - `upsertProvider(p: ProviderRecord): void`
    - `addRoot(rootPath: string, providerId: string): SourceRootRecord`
    - `getRootByPath(rootPath: string): SourceRootRecord | undefined`
    - `listRoots(): SourceRootRecord[]`
    - `removeRoot(rootId: number): void` (cascades + invalidates snapshots)
    - `updateRootLastScan(rootId: number, timestamp: string): void`
    - `getFileFingerprint(rootId: number, relPath: string): { id: number; size: number; mtimeMs: number; hash: string; parseStatus: ParseStatus } | undefined`
    - `listFilePathsForRoot(rootId: number): string[]`
    - `upsertFileMeta(file: Omit<FileRecord, 'id'>): number`
    - `updateFileMtime(fileId: number, mtimeMs: number): void`
    - `clearFileExtractedData(fileId: number): void`
    - `appendFileExtractedChunk(fileId: number, chunk: ExtractedFileBundle): void`
    - `replaceFileExtractedData(fileId: number, bundle: ExtractedFileBundle): void`
    - `deleteFilesByRelPaths(rootId: number, relPaths: string[]): number` (chunks of 500, invalidates snapshots)
    - `invalidateSnapshots(): void`
    - `getSnapshot(cacheKey: string): string | null`
    - `putSnapshot(cacheKey: string, metricId: string, filtersJson: string, valueJson: string): void`
    - `startScanRun(rootId: number, providerId: string): number`
    - `finishScanRun(runId: number, report: ScanReport): void`
    - `getLatestScanReports(limit?: number): ScanReport[]`
    - `purgeAll(): void` (clears data tables except `providers` and `schema_meta`, runs `VACUUM`)
    - `getRawDb(): Database.Database`

**Steps:**
- [ ] Write failing tests `packages/core/test/redact.test.ts` (all 7 patterns, straddling-cutoff redaction, `isSensitiveFilename` cases including `auth.json`) and `packages/core/test/store.test.ts` (all 12 tables, WAL mode, `0o600` file perms, transactional chunk append, cascade deletes, snapshot invalidation, `purgeAll`).
- [ ] Run `pnpm --filter @turnstile/core test redact.test.ts store.test.ts` (verify FAIL).
- [ ] Implement `redact.ts`, `schema.ts`, `store.ts`, update `src/index.ts`.
- [ ] Run `pnpm --filter @turnstile/core test redact.test.ts store.test.ts && pnpm --filter @turnstile/core typecheck` (verify PASS).
- [ ] Commit: `feat(core): add secret redactor and better-sqlite3 IndexStore`.

---

### Task 3: Streaming Read-Only Walker, Stream Hasher & Project Root Auto-Discoverer

**Files:**
- Create: `packages/core/src/scanner/walker.ts`
- Modify: `packages/core/src/index.ts`
- Test: `packages/core/test/walker.test.ts`

**Interfaces:**
- Produces:
  - `export interface WalkEntry { absPath: string; relPath: string; size: number; mtimeMs: number; error?: string; }`
  - `export async function* walkRoot(rootPath: string, options?: { signal?: AbortSignal }): AsyncGenerator<WalkEntry>`
    - Explicit stack of `{ absDir, relPrefix }` using `fs.promises.opendir(absDir)` (never loads full directory trees).
    - Tracks `visitedDirs: Set<string>` keyed by `"${stat.dev}:${stat.ino}"` to prevent symlink cycles.
    - Normalizes `relPath` with forward slashes (`/`).
    - Isolates `EACCES`/`ENOENT`/`EPERM` on `opendir`/`lstat`/`stat` into `{ absPath, relPath, size: 0, mtimeMs: 0, error }` and continues.
    - Respects `options.signal?.aborted` (throws `DOMException` / `AbortError` or stops cleanly when checked — caller handles `AbortError`).
  - `export async function hashFileStream(filePath: string, chunkSize = 65536): Promise<string>` — SHA-256 hex digest using `fs.createReadStream`.
  - `export async function discoverAgentRoots(parentDir: string, options?: { folderNames?: string[]; maxDepth?: number; ignoreDirs?: Set<string> }): Promise<string[]>`
    - Defaults: `folderNames = ['.codex']`, `maxDepth = 5`, `ignoreDirs = new Set(['node_modules', '.git', 'dist', 'build', 'target', '.next', '.venv', '__pycache__'])`.
    - Matches basename against `folderNames`, pushes realpath, does NOT recurse into matched folder. Returns sorted unique absolute paths.

**Steps:**
- [ ] Write failing test `packages/core/test/walker.test.ts`: nested files with POSIX `relPath`, symlink cycle does not hang, unreadable file/dir error isolation, `hashFileStream` matches `crypto.createHash('sha256')` on multi-chunk file, `discoverAgentRoots` finds nested `.codex` while skipping `node_modules`/`.git`, and `0o555` read-only integrity check (FR-2).
- [ ] Run `pnpm --filter @turnstile/core test walker.test.ts` (verify FAIL).
- [ ] Implement `walker.ts` and export from `src/index.ts`.
- [ ] Run `pnpm --filter @turnstile/core test walker.test.ts && pnpm --filter @turnstile/core typecheck` (verify PASS).
- [ ] Commit: `feat(core): add read-only streaming walker, hasher, and root discoverer`.

---

### Task 4: Adapter Registry, Bounded JSONL Streamer, Generic & Codex Adapters

**Files:**
- Create: `packages/core/src/adapters/types.ts`
- Create: `packages/core/src/adapters/registry.ts`
- Create: `packages/core/src/adapters/jsonl-stream.ts`
- Create: `packages/core/src/adapters/generic.ts`
- Create: `packages/core/src/adapters/codex.ts`
- Create: `fixtures/codex-sample/` (golden fixture)
- Modify: `packages/core/src/index.ts`
- Test: `packages/core/test/jsonl-stream.test.ts`, `packages/core/test/adapters.test.ts`

**Interfaces:**
- `adapters/types.ts`:
  - `AdapterFileInput { fileId, rootId, providerId, absPath, relPath, size, mtimeMs }`
  - `ProviderAdapter { readonly id; readonly name; readonly folderSignature; readonly schemaVersion; detect(rootPath): Promise<boolean>; classify(relPath): FileCategory; canParse(relPath): boolean; parse(file: AdapterFileInput): AsyncGenerator<ExtractedFileBundle>; }`
- `adapters/jsonl-stream.ts`:
  - `JsonlLineResult { lineNumber: number; parsed?: Record<string, unknown>; rawExcerpt?: string; truncated?: boolean; error?: string; }`
  - `streamJsonlLines(filePath: string, options?: { maxLineBytes?: number; chunkSize?: number }): AsyncGenerator<JsonlLineResult>`
  - Defaults: `maxLineBytes = 4 * 1024 * 1024`, `chunkSize = 65536`.
  - Byte-level scanner for `0x0A`: if `lineBytes + slice.length > maxLineBytes`, enters `discarding = true`, retains only first 1024 bytes as `rawExcerpt`, drops rest until `\n`, emits `{ lineNumber, truncated: true, rawExcerpt, error: 'line_exceeds_max_bytes' }`.
  - Strips trailing `\r`, skips blank lines, parses JSON; on error emits `{ lineNumber, rawExcerpt: lineStr.slice(0, 512), error: isEof ? 'truncated_json' : 'invalid_json' }`.
- `adapters/registry.ts`:
  - `class AdapterRegistry { constructor(fallback?: GenericAdapter); register(adapter: ProviderAdapter): void; detectProvider(rootPath: string): Promise<ProviderAdapter>; getById(id: string): ProviderAdapter | undefined; getFallback(): GenericAdapter; list(): ProviderAdapter[]; }`
- `adapters/generic.ts`:
  - `id = 'generic'`, `schemaVersion = '1.0.0'`.
  - `classify(relPath)`: `logs` (`/\.log$/i` or segment `log`/`logs`), `sessions` (`/\.(jsonl|ndjson)$/i` or segment `sessions`/`transcripts`/`history`), `config` (`/\.(toml|yaml|yml|ini|conf)$/i` or basename `config.json`/`settings.json`/`auth.json`), `workspaces` (segment `workspaces`/`projects`), `artifacts` (`/\.(md|txt|patch|diff|png|jpg|jpeg|webp|svg|pdf|csv|html|zip)$/i` or segment `artifacts`/`skills`/`prompts`), else `other`.
  - `parse(file)`: yields 1 `ArtifactRecord` (`linkConfidence: 'unlinked'`, `artifactType: ext || 'binary'`, `size: file.size`) for `artifacts` category; never reads file body.
- `adapters/codex.ts`:
  - `id = 'codex'`, `name = 'Codex'`, `folderSignature = '.codex'`, `schemaVersion = '1.0.0'`.
  - `detect(rootPath)`: `true` if `path.basename(rootPath) === '.codex'` OR any of `config.toml`, `history.jsonl`, `sessions/` exists.
  - Mapping table:
    - `sessions/**/rollout-*.jsonl`, `archived_sessions/**/*.jsonl` → `sessions`, parsed (full streaming extraction)
    - `history.jsonl` → `sessions`, parsed (`prompt_history` events, redacted)
    - `config.toml` → `config`, parsed (first 4 KiB streamed, redacted excerpt)
    - `auth.json` → `config`, parsed (metadata only, NEVER opens/reads body, `fileExcerpt: '[REDACTED:AUTH_FILE]'`)
    - `log/**`, `*.log` → `logs`, parsed (first 4 KiB streamed, redacted excerpt)
    - `skills/**`, `prompts/**` → `artifacts`, parsed (`ArtifactRecord` with `linkConfidence: 'unlinked'`)
    - `models_cache.json`, `version.json`, `*.json` → `config`, parsed (if `isSensitiveFilename` → metadata only + `[REDACTED:SENSITIVE_FILE]`, else first 4 KiB streamed redacted excerpt)
    - Everything else (e.g. `unknown.bin`) → `GenericAdapter.classify`, `canParse = false` (routed to `GenericAdapter`).
  - Rollout extraction:
    - Session ID: `session_meta.payload.id`, else regex from filename `rollout-<ts>-<id>.jsonl`, else `sha256(relPath).slice(0, 16)`.
    - Workspace: `session_meta.payload.cwd` or `turn_context.payload.cwd` → `id = sha256('codex:' + cwd).slice(0, 16)`.
    - Model: latest `turn_context.payload.model` (or `session_meta.payload.model`).
    - Tool calls: `pendingCalls: Map<callId, { toolName, startedAt, eventOrdinal }>` pairing `function_call`/`custom_tool_call` with `function_call_output`/`custom_tool_call_output` by `call_id`. Duration = `Math.max(0, Date.parse(endTs) - Date.parse(startTs))`. Exit status from `payload.exit_code` or `/Exit code:\s*(-?\d+)/i` on stringified output (default `0` if output present without error marker, `1` if `payload.is_error === true` or output starts with `Error:`). Retry: `isRetry = true` when previous completed/recorded tool call had `isError === true` and same `toolName`.
    - Token usage & estimated cost: `event_msg` with `payload.type === 'token_count'` reads `payload.info.last_token_usage` (or delta of `total_token_usage`). Pricing table (USD per 1M tokens `{ in, cachedIn, out }`):
      - `gpt-5.4`: `2.50 / 0.25 / 15.00`
      - `gpt-5`: `1.25 / 0.125 / 10.00`
      - `o3`: `2.00 / 0.50 / 8.00`
      - `o4-mini`: `1.10 / 0.275 / 4.40`
      - `gpt-4.1`: `2.00 / 0.50 / 8.00`
      - `gpt-4o`: `2.50 / 1.25 / 10.00`
      - Unknown models: `costUsd = null`.
    - Outcome state machine (evaluated at EOF):
      1. `failed`: last `event_msg` is `error` or `turn_aborted`, OR session had `>= 1` error event and no subsequent `task_complete` / assistant `message`.
      2. `completed`: saw `event_msg` `task_complete`, OR last `response_item` is assistant `message` with zero unmatched pending tool calls.
      3. `abandoned`: saw user `message` or `tool_call` with unmatched pending tool calls or truncated final line and no completion.
      4. `unknown`: empty/metadata-only rollout file.
    - Yields `ExtractedFileBundle` every `500` events and a final flush bundle at EOF (including finalized `SessionRecord`).
- Golden fixture `fixtures/codex-sample/`:
  - `config.toml` (model + fake `sk-proj-1234567890abcdefghijklmnop` for redaction test)
  - `auth.json` (`{"OPENAI_API_KEY":"sk-live-SUPERSECRET999999999999"}` — NEVER in DB)
  - `history.jsonl` (2 prompts)
  - `sessions/2026/12/28/rollout-2026-12-28T10-00-00-sess1.jsonl`: cwd `/repos/alpha`, model `gpt-5.4`, 120s (`120000ms`), 2 tool calls (`shell` exit 0 in `1200ms`, `apply_patch` exit 0 in `300ms`), `token_count` (`in: 10000, cached: 2000, out: 500`), `task_complete` → `completed`.
  - `sessions/2026/12/28/rollout-2026-12-28T11-00-00-sess2.jsonl`: cwd `/repos/beta`, model `gpt-5.4`, 60s (`60000ms`), 2 tool calls (`shell` exit 1 in `500ms`, retry `shell` exit 1 in `400ms` → `isRetry = true`), `event_msg` `error` → `failed`, `token_count` (`in: 4000, cached: 0, out: 200`).
  - `log/codex.log` (10 lines)
  - `skills/demo/SKILL.md` (artifact)
  - `unknown.bin` (16 random bytes → `GenericAdapter`, making coverage `7/8 = 87.5%`).

**Steps:**
- [ ] Create `fixtures/codex-sample/` (8 files above).
- [ ] Write failing tests `packages/core/test/jsonl-stream.test.ts` (normal, truncated final line, malformed middle line, 10 MiB single line exceeding `maxLineBytes`) and `packages/core/test/adapters.test.ts` (`AdapterRegistry`, `GenericAdapter`, `CodexAdapter` golden assertions, redaction, `auth.json` zero-content, `unknown.bin` fallback).
- [ ] Run `pnpm --filter @turnstile/core test jsonl-stream.test.ts adapters.test.ts` (verify FAIL).
- [ ] Implement `types.ts`, `registry.ts`, `jsonl-stream.ts`, `generic.ts`, `codex.ts`, export from `src/index.ts`.
- [ ] Run `pnpm --filter @turnstile/core test jsonl-stream.test.ts adapters.test.ts && pnpm --filter @turnstile/core typecheck` (verify PASS).
- [ ] Commit: `feat(core): add adapter registry, streaming JSONL reader, generic and Codex adapters`.

---

### Task 5: Incremental, Resumable `ScanOrchestrator` & Live `RootWatcher`

**Files:**
- Create: `packages/core/src/scanner/engine.ts`
- Create: `packages/core/src/scanner/watcher.ts`
- Modify: `packages/core/src/index.ts`
- Test: `packages/core/test/scan-engine.test.ts`, `packages/core/test/watcher.test.ts`

**Interfaces:**
- `ScanOrchestrator`:
  - `constructor(store: IndexStore, registry: AdapterRegistry)`
  - `scanRoot(rootPath: string, options?: { full?: boolean; signal?: AbortSignal; onProgress?: (p: ScanProgress) => void }): Promise<ScanReport>`
    1. Detect provider, upsert provider + root, call `store.startScanRun`.
    2. Walk via `walkRoot(rootPath, { signal })`, track `seenRelPaths`.
    3. On `entry.error`: upsert `files` row with `parseStatus: 'failed'`, `parseError: entry.error`, increment `filesFailed`.
    4. Incremental fast-path (`!options.full`): if `prev && prev.size === entry.size && prev.mtimeMs === entry.mtimeMs && prev.parseStatus !== 'failed'`, increment `filesSkipped` and continue (zero opens/hashing).
    5. Stream SHA-256 via `hashFileStream`. If `!options.full && prev && prev.hash === hash && prev.parseStatus !== 'failed'`, update `mtimeMs` only, increment `filesSkipped`, continue.
    6. Select adapter: `provider.canParse(entry.relPath) ? provider : registry.getFallback()`.
    7. Upsert `files` meta row (initial `parseStatus: adapter.id === provider.id ? 'parsed' : 'fallback'`), call `store.clearFileExtractedData(fileId)`, stream `adapter.parse(input)` calling `store.appendFileExtractedChunk(fileId, chunk)`. Capture `fileExcerpt` and `warnings` back onto `files` row.
    8. Wrap per-file parse in `try/catch`: on throw, mark `parseStatus = 'failed'`, `parseError = err.message`, increment `filesFailed`, continue.
    9. Emit `onProgress` throttled to every 100ms.
    10. On `AbortSignal`: finish `scan_runs` with `status: 'cancelled'` (keep already-committed files, skip deletion pruning).
    11. On completion: delete stale files (`existing \ seen`) via `store.deleteFilesByRelPaths`, call `store.invalidateSnapshots()`, `store.updateRootLastScan`, `store.finishScanRun`.
  - `scanSingleFile(rootId: number, rootPath: string, absPath: string): Promise<'parsed' | 'fallback' | 'skipped' | 'failed'>`
  - `scanAllRoots(options?: { full?: boolean; signal?: AbortSignal; onProgress?: (p: ScanProgress) => void }): Promise<ScanReport[]>`
- `RootWatcher`:
  - `export interface WatchUpdateEvent { type: 'file_updated' | 'file_deleted' | 'error'; rootId: number; relPath: string; message?: string; }`
  - `constructor(store: IndexStore, orchestrator: ScanOrchestrator)`
  - `start(roots: SourceRootRecord[], onUpdate: (ev: WatchUpdateEvent) => void): void` (read-only `chokidar.watch` with `ignoreInitial: true`, `awaitWriteFinish: { stabilityThreshold: 400, pollInterval: 100 }`; per-file serial promise queue)
  - `stop(): Promise<void>`

**Steps:**
- [ ] Write failing tests `scan-engine.test.ts` (full scan, no-change skip, 1-file edit re-parse, 1-file delete cascade prune, throwing adapter isolation, `AbortSignal` resume, `0o555` read-only integrity check) and `watcher.test.ts` (append line to temp rollout file → debounced update event).
- [ ] Run `pnpm --filter @turnstile/core test scan-engine.test.ts watcher.test.ts` (verify FAIL).
- [ ] Implement `engine.ts` and `watcher.ts`, export from `src/index.ts`.
- [ ] Run `pnpm --filter @turnstile/core test scan-engine.test.ts watcher.test.ts && pnpm --filter @turnstile/core typecheck` (verify PASS).
- [ ] Commit: `feat(core): add incremental ScanOrchestrator and chokidar RootWatcher`.

---

### Task 6: SQL-Backed `MetricsEngine` & JSON/CSV Exporter

**Files:**
- Create: `packages/core/src/metrics/engine.ts`
- Create: `packages/core/src/export/exporter.ts`
- Modify: `packages/core/src/index.ts`
- Test: `packages/core/test/metrics.test.ts`, `packages/core/test/exporter.test.ts`

**Interfaces:**
- `METRIC_NAMES` tuple of the 10 metric IDs: `'files_by_category'`, `'sessions_per_day'`, `'session_duration'`, `'outcome_rates'`, `'tool_calls'`, `'error_and_retry_rates'`, `'token_usage_and_cost'`, `'artifacts_per_session'`, `'activity_per_workspace'`, `'adapter_coverage'`.
- `class MetricsEngine`:
  - `constructor(store: IndexStore)`
  - `query<T>(metric: MetricName, filters?: QueryFilters, options?: { bypassCache?: boolean }): MetricResult<T>`
    - Cache key: `sha256(metric + ':' + canonicalJson(filters))`.
  - Exact shapes for all 10 metrics:
    1. `files_by_category`: `Array<{ category: FileCategory; fileCount: number; totalBytes: number }>`
    2. `sessions_per_day`: `Array<{ day: string; sessionCount: number; completedCount: number; failedCount: number }>`
    3. `session_duration`: `{ count: number; avgMs: number; p50Ms: number; p95Ms: number; minMs: number; maxMs: number }`
    4. `outcome_rates`: `{ total: number; completed: number; failed: number; abandoned: number; unknown: number; completedPct: number; failedPct: number; abandonedPct: number }`
    5. `tool_calls`: `{ total: number; successCount: number; errorCount: number; successRatePct: number; byTool: Array<{ toolName: string; count: number; successCount: number; errorCount: number; successRatePct: number; avgDurationMs: number | null }> }`
    6. `error_and_retry_rates`: `{ totalSessions: number; sessionsWithErrors: number; errorSessionRatePct: number; totalToolCalls: number; failedToolCalls: number; retryCount: number; retryRatePct: number; retryAfterErrorRatePct: number }`
    7. `token_usage_and_cost`: `{ totalIn: number; totalCachedIn: number; totalOut: number; totalReasoning: number; totalCostUsd: number; byModel: Array<{ model: string; tokensIn: number; tokensOut: number; costUsd: number }>; byDay: Array<{ day: string; tokensIn: number; tokensOut: number; costUsd: number }> }`
    8. `artifacts_per_session`: `{ totalArtifacts: number; linkedArtifacts: number; unlinkedArtifacts: number; avgPerSession: number }`
    9. `activity_per_workspace`: `Array<{ workspaceId: string; path: string; providerId: string; sessions: number; toolCalls: number; tokensTotal: number; costUsd: number; lastActiveAt: string | null }>`
    10. `adapter_coverage`: `AdapterCoverage[]` (`needsRemediation = coveragePct < 90`)
  - Convenience & drill-down methods:
    - `getOverviewSummary(filters?: QueryFilters): OverviewSummary`
    - `getEvaluationSummary(filters?: QueryFilters): EvaluationSummary`
    - `listSessions(filters?: QueryFilters & { outcome?: SessionOutcome; limit?: number; offset?: number }): { rows: SessionListItem[]; total: number }`
    - `getSessionDetail(sessionId: string): SessionDetail | null`
    - `listParseFailures(filters?: { rootId?: number; limit?: number; offset?: number }): { rows: ParseFailureItem[]; total: number }`
    - `listWorkspaces(providerId?: string): WorkspaceRecord[]`
- `export/exporter.ts`:
  - `exportMetricsJson(engine: MetricsEngine, filters?: QueryFilters): string`
  - `exportMetricsCsv(engine: MetricsEngine, metric: MetricName, filters?: QueryFilters): string` (RFC-4180 escaping)

**Steps:**
- [ ] Write failing golden tests `metrics.test.ts` (real `ScanOrchestrator` + `IndexStore` on `fixtures/codex-sample/`, no mocks: `sessions: 2`, `completed: 1 (50%)`, `failed: 1 (50%)`, `toolCalls.total: 4`, `toolCalls.successRatePct: 50`, `retryCount: 1`, `adapter_coverage[0].coveragePct === 87.5`, `needsRemediation === true`, `totalIn: 14000`, `totalCachedIn: 2000`, `totalOut: 700`, filter isolation for `/repos/alpha`) and `exporter.test.ts` (JSON schema + RFC-4180 CSV quoting/escaping).
- [ ] Run `pnpm --filter @turnstile/core test metrics.test.ts exporter.test.ts` (verify FAIL).
- [ ] Implement `metrics/engine.ts` and `export/exporter.ts`, export from `src/index.ts`.
- [ ] Run `pnpm --filter @turnstile/core test metrics.test.ts exporter.test.ts && pnpm --filter @turnstile/core typecheck` (verify PASS).
- [ ] Commit: `feat(core): add SQL MetricsEngine and JSON/CSV exporter`.

---

### Task 7: CLI Package (`@turnstile/cli`)

**Files:**
- Create: `packages/cli/package.json`, `packages/cli/tsconfig.json`
- Create: `packages/cli/src/bin.ts`, `packages/cli/src/cli.ts`, `packages/cli/src/format.ts`
- Test: `packages/cli/test/cli.test.ts`

**Interfaces:**
- Consumes: `@turnstile/core`
- Exit codes: `0` success, `1` runtime error, `2` invalid CLI args / unknown metric name / missing `--yes`.
- Commands:
  - `turnstile scan <path...> [--full] [--watch] [--discover] [--json]`
  - `turnstile discover <parentDir> [--add] [--json]`
  - `turnstile status [--json]`
  - `turnstile metrics <name> [--provider <id>] [--workspace <id>] [--since <iso>] [--until <iso>] [--json]`
  - `turnstile export --format <json|csv> [--metric <name>] [--out <file>] [--provider <id>] [--workspace <id>] [--since <iso>] [--until <iso>]`
  - `turnstile purge [--root <id>] --yes`
  - `turnstile ui` (spawns `@turnstile/desktop` detached)
- Export `runCli(argv: string[], io?: { stdout; stderr }): Promise<number>` from `cli.ts` for fast programmatic testing.

**Steps:**
- [ ] Create `packages/cli/{package.json,tsconfig.json}` (`commander` dep, `@turnstile/core: workspace:*`) and run `pnpm install`.
- [ ] Write failing test `packages/cli/test/cli.test.ts` covering `scan`, `discover`, `status`, `metrics tool_calls --json`, invalid metric exit code `2`, `export --format csv --metric files_by_category`, `export --format csv` missing `--metric` exit code `2`, `purge` refusing without `--yes`, and `purge --yes`.
- [ ] Run `pnpm --filter @turnstile/cli test` (verify FAIL).
- [ ] Implement `format.ts`, `cli.ts`, `bin.ts`.
- [ ] Run `pnpm --filter @turnstile/cli test && pnpm --filter @turnstile/cli build` (verify PASS).
- [ ] Commit: `feat(cli): implement turnstile CLI using @turnstile/core`.

---

### Task 8: Electron Desktop App (`@turnstile/desktop`)

**Files:**
- Create: `packages/desktop/{package.json,tsconfig.json,vite.config.ts,electron-builder.yml,index.html}`
- Create: `packages/desktop/src/shared/ipc-types.ts`
- Create: `packages/desktop/src/worker/scan-worker.ts`
- Create: `packages/desktop/src/main/{index.ts,ipc.ts}`
- Create: `packages/desktop/src/preload/index.ts`
- Create: `packages/desktop/src/renderer/{main.tsx,App.tsx,styles/index.css,hooks/useMetrics.ts}`
- Create: `packages/desktop/src/renderer/components/{FilterBar.tsx,KpiCard.tsx,CoverageBanner.tsx,VirtualTable.tsx}`
- Create: `packages/desktop/src/renderer/components/charts/{BarChart.tsx,LineChart.tsx,DonutChart.tsx}`
- Create: `packages/desktop/src/renderer/views/{OverviewView.tsx,EvaluationView.tsx,SessionDetailView.tsx,RootsView.tsx}`
- Test: `packages/desktop/test/{charts.test.tsx,views.test.tsx}`

**Exact Architecture & Security:**
- Zero UI component libraries, zero charting libraries, zero CSS-in-JS (Tailwind CSS + plain CSS only).
- `BrowserWindow`: `webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: true }`.
- CSP header: `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'`.
- Network blocker: `session.defaultSession.webRequest.onBeforeRequest` cancels any request whose URL is not `file://`, `devtools://`, or (in dev mode only) `http://localhost:5173/*` (FR-17).
- `UtilityProcess` worker (`scan-worker.ts`): handles `scan_root`, `scan_all`, `cancel_scan`, `set_watch`; emits `scan_progress`, `scan_complete`, `watch_update`, `error`.
- Preload API (`window.turnstile`): `roots.{list,add,pickFolder,discover,remove,purgeAll}`, `scan.{start,cancel,onProgress,onComplete}`, `watch.{set,onUpdate}`, `metrics.{overview,evaluation,sessions,sessionDetail,parseFailures,workspaces}`, `export.save`.
- Custom SVG charts (`BarChart`, `LineChart`, `DonutChart`) with accessible `aria-label`, responsive `viewBox`, empty-state safety, zero `NaN` coordinates.
- `VirtualTable<T>` rendering only visible window (`overscan = 8`).
- 4 views: `OverviewView` (FR-8), `EvaluationView` (FR-11), `SessionDetailView`, `RootsView`.

**Steps:**
- [ ] Scaffold `packages/desktop` with Electron 35+, Vite, React 19, Tailwind CSS, `@electron/rebuild`, `electron-builder`, Vitest + jsdom + `@testing-library/react`. Run `pnpm install` and rebuild `better-sqlite3` for Electron ABI.
- [ ] Implement `ipc-types.ts`, `scan-worker.ts`, `main/ipc.ts`, `main/index.ts`, `preload/index.ts`.
- [ ] Write failing tests `charts.test.tsx` (valid SVGs, accessible labels, empty data, no `NaN`) and `views.test.tsx` (`VirtualTable` 10k rows windowing, `OverviewView` filter re-query + `< 90%` `CoverageBanner`, `EvaluationView` drill-down, `RootsView` auto-discover & watch toggle).
- [ ] Run `pnpm --filter @turnstile/desktop test` (verify FAIL).
- [ ] Implement Tailwind/CSS styles, SVG charts, `VirtualTable`, components, hooks, and 4 views.
- [ ] Run `pnpm --filter @turnstile/desktop test && pnpm --filter @turnstile/desktop typecheck && pnpm --filter @turnstile/desktop build` (verify PASS).
- [ ] Commit: `feat(desktop): implement Electron UtilityProcess shell and React/Tailwind dashboard`.

---

### Task 9: Fuzzing & NFR Stress Benchmarks (FR-23, §2.2, OQ-7)

**Files:**
- Create: `packages/core/test/fuzz.test.ts`
- Create: `packages/core/test/benchmark.test.ts`

**Exact Assertions:**
- `fuzz.test.ts`: 200 synthetic malformed files in temp `.codex/` (random binary, invalid UTF-8, deeply nested JSON, truncated JSONL, 0-byte files, 20 MiB single-line JSONL without newline). Asserts: 0 throws, `filesSeen === 200`, `filesParsed + filesFallback + filesFailed === 200`, identical pre/post directory SHA-256 manifest (FR-2).
- `benchmark.test.ts` (`pnpm --filter @turnstile/core bench`):
  1. Throughput: 200 MB mixed-file Codex fixture → `throughputMBs >= 50` (logs exact MB/s for OQ-7).
  2. Multi-GB bounded memory (FR-23): `1.5 GB` synthetic `rollout-stress.jsonl` → sampled `peakRssBytes < 1024 * 1024 * 1024`, temp file cleaned in `finally`.
  3. Incremental rescan: `BENCH_FILE_COUNT` (default `100000`) small files → no-change rescan `rescanMs < 2000`, `filesSkipped === BENCH_FILE_COUNT`.
  4. Dashboard query latency: all 10 `MetricsEngine` queries × 50 runs (`bypassCache: true`) → `p95Ms < 300`.

**Steps:**
- [ ] Write `fuzz.test.ts` and `benchmark.test.ts`.
- [ ] Run `pnpm --filter @turnstile/core test fuzz.test.ts && BENCH_FILE_COUNT=100000 pnpm --filter @turnstile/core bench`.
- [ ] Record actual benchmark numbers in `docs/plans/PROGRESS.md`.
- [ ] Commit: `test(core): add malformed-input fuzzing and NFR stress benchmarks`.

---

### Task 10: macOS Apple Silicon Packaging & End-to-End Smoke Check

**Files:**
- Verify: `packages/desktop/electron-builder.yml` (`mac.target: ['dmg', 'dir']`, `mac.arch: ['arm64']`, `asarUnpack: ['**/better-sqlite3/**']`)
- Create: `README.md`

**Steps:**
- [ ] Run `pnpm -r typecheck && pnpm -r test && pnpm -r build`.
- [ ] Run `pnpm --filter @turnstile/desktop package:mac:dir` and verify `packages/desktop/release/mac-arm64/Turnstile.app` exists without native ABI errors.
- [ ] Run CLI smoke test against `fixtures/codex-sample/` using `/tmp/turnstile-smoke` (`scan`, `status`, `metrics tool_calls --json`, `export --format csv --metric files_by_category`), then remove `/tmp/turnstile-smoke`.
- [ ] Update `README.md` and `docs/plans/PROGRESS.md`.
- [ ] Commit: `chore: add README and verify macOS arm64 packaging`.

---

## Re-plan If
- `@electron/rebuild` fails to compile/load `better-sqlite3` against Electron's ABI on Apple Silicon / Node 26 → decide switching `IndexStore` to Electron 35+ built-in `node:sqlite` (`DatabaseSync`).
- Task 9 benchmark misses `>= 50 MB/s` throughput or `< 2 s` 100k-file incremental rescan → decide OQ-7 (native Rust/N-API scanner module vs Node optimization).
- Real `~/.codex/` data shows `< 90%` parsed coverage due to an undocumented format → extend `CodexAdapter` mapping table.
