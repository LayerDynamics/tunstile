# SPEC-1: Turnstile

> A provider-agnostic app that reads everything inside an AI agent's home folder (`.<provider>/`) and turns its logs, artifacts and workspaces into metrics you can visualize and evaluate.

**Date:** 2026-12-28
**Author:** User + Perplexity Computer
**Status:** Draft v0.2 (discovery incomplete; items marked TBD or PROPOSED need confirmation)
**Version:** 0.1

---

## 1. Background

### 1.1 Problem Statement
AI coding and automation agents write large amounts of data into a hidden per-provider folder (`.<provider>/`): session logs, transcripts, tool-call records, artifacts, workspace state, configuration and evidence. This data shows what agents did, how well they did it and what it cost, but it is scattered, uses provider-specific formats and has no unified way to be measured, visualized or evaluated.

### 1.2 Current State
- Every provider uses its own folder name, layout and file formats.
- No provider-agnostic tool reads all of this content and produces comparable metrics.
- Reviewing agent behavior today means reading raw files by hand.

### 1.3 Target Users
- Primary: a developer who runs one or more AI agents locally and wants metrics about them.
- Secondary: TBD (other developers or teams; see OQ-2).

### 1.4 Motivation
Agent usage is now a large part of the development workflow. Without measurements it is hard to evaluate agent reliability, cost, activity or output quality, or to compare providers.

### 1.5 Assumptions
- A1: Agent data lives in a local dot-folder (for example `~/.<provider>/` or `<project>/.<provider>/`).
- A2: Data formats differ per provider and can change without notice.
- A3: Turnstile only reads agent folders and never modifies them.
- A4: Data can be sensitive (prompts, code, paths, possibly secrets) and stays local by default.

---

## 2. Requirements

### 2.1 Functional Requirements

| ID | Priority | Requirement |
|----|----------|-------------|
| FR-1 | MUST | The system MUST accept one or more agent folder paths and discover every file under them recursively ("read ALL data"). |
| FR-2 | MUST | The system MUST NOT write to, move or delete anything inside a scanned agent folder. |
| FR-3 | MUST | The system MUST be provider-agnostic: provider-specific parsing lives in adapters selected by folder signature, not in the core. |
| FR-4 | MUST | The system MUST include a generic fallback adapter that inventories files a provider adapter does not recognize (count, size, type, timestamps), so no file goes unaccounted for. |
| FR-5 | MUST | The system MUST classify discovered content into at least these categories: logs, sessions/transcripts, artifacts, workspaces, configuration, other. |
| FR-6 | MUST | The system MUST normalize parsed content into a common data model (Section 3.3). |
| FR-7 | MUST | The system MUST compute metrics from the normalized data (Section 3.3, Metric catalog). |
| FR-8 | MUST | The system MUST provide visualizations of the metrics, filterable by provider, project/workspace and time range. |
| FR-9 | MUST | The system MUST support incremental rescans that process only new or changed files. |
| FR-10 | MUST | The system MUST report parse failures per file without aborting the scan. |
| FR-11 | SHOULD | The system SHOULD provide evaluation views: session outcome (completed, failed, abandoned), error and retry rates, and tool-call success rates. |
| FR-12 | SHOULD | The system SHOULD detect and redact likely secrets in stored excerpts. |
| FR-13 | SHOULD | The system SHOULD export metrics as JSON and CSV. |
| FR-14 | SHOULD | The system SHOULD watch folders and update metrics while agents run. |
| FR-15 | COULD | The system COULD compare providers side by side. |
| FR-16 | COULD | The system COULD support user-defined metrics or evaluation rules. |
| FR-17 | WONT | The system WILL NOT send agent data to any remote service in v1. |
| FR-18 | WONT | The system WILL NOT control, launch or modify agents. |
| FR-19 | MUST | The system MUST provide a desktop GUI as its primary interface, covering scanning, root management, dashboards and evaluation views. |
| FR-20 | MUST | The system MUST provide a CLI that can run scans, show status and export metrics, using the same core as the GUI. |
| FR-21 | MUST | The v1 release MUST install and run on macOS (Apple Silicon). |
| FR-23 | MUST | The system MUST complete a scan of a Codex folder of any size, including multi-GB single files, with peak memory under a fixed bound (PROPOSED: 1 GB) verified on a synthetic stress fixture. |
| FR-22 | WONT | The v1 release WILL NOT ship or be tested on Linux or Windows. |

### 2.2 Non-Functional Requirements

#### Performance (PROPOSED targets; confirm)
| Metric | Target | Measurement |
|--------|--------|-------------|
| Initial scan throughput | ≥ 50 MB/s of mixed files on Apple Silicon | Benchmark fixture folder |
| Incremental rescan, no changes | < 2 s for 100k files | Benchmark fixture folder |
| Dashboard query | p95 < 300 ms | Instrumented query timing |

#### Reliability
| Metric | Target |
|--------|--------|
| Scan resilience | 100% of files either parsed or logged as failures; zero crashes on malformed input (fuzz-tested) |
| Source integrity | 0 writes to scanned folders (verified by a read-only test) |

#### Security & Compliance
- Local-only operation; no network calls by default.
- Read-only access to sources.
- Index stored under the user's home directory with user-only permissions (0600/0700).
- Secret redaction for excerpts (FR-12).
- Compliance: none (personal local tool).

#### Scalability
- Supports multiple providers and folders at once.
- MUST handle a Codex folder of any size: no fixed limit on file count, total bytes or single-file size (decided 2026-12-28).
- Memory use MUST stay bounded independent of folder size: files are streamed, never loaded whole; the index lives on disk; the UI paginates and virtualizes lists; metrics are aggregated in the index, not in memory.

### 2.3 Constraints
- Primary interface is a GUI; a CLI is also provided (decided 2026-12-28).
- Cross-platform by design (macOS, Linux, Windows); v1 targets and is tested on macOS only (decided 2026-12-28).
- v1 provider scope: Codex (`~/.codex/`) only, via the adapter interface; other providers come later (decided 2026-12-28).
- UI: React (decided 2026-12-28).
- Styling: Tailwind CSS and plain CSS only (decided 2026-12-28).
- Stack: Electron desktop app; Node.js + TypeScript throughout for core, CLI and UI (decided 2026-12-28). Native modules only where profiling shows a need.
- Core and UI technology MUST be portable to Linux and Windows without a rewrite; macOS-only APIs are allowed only behind a platform abstraction.
- Tech stack: TBD (OQ-4).

### 2.4 Explicit Non-Goals
- Not an agent runtime, orchestrator or editor.
- No cloud sync or multi-user hosting in v1.

---

## 3. Architecture

### 3.1 System Overview
```
 ~/.<providerA>/   ~/.<providerB>/   <project>/.<provider>/
        \                |                 /
         v               v                v
     +--------------------------------------+
     |  Scanner (walk, hash, change detect) |
     +--------------------------------------+
                     |
                     v
     +--------------------------------------+
     | Adapter registry                     |
     |  provider adapters + generic fallback|
     +--------------------------------------+
                     |  normalized records
                     v
     +--------------------------------------+
     | Index store (local embedded DB)      |
     +--------------------------------------+
                     |
                     v
     +--------------------------------------+
     | Metrics + evaluation engine          |
     +--------------------------------------+
            |                    |
            v                    v
     +-------------+      +---------------+
     | CLI / export|      | Desktop GUI   |
     +-------------+      +---------------+
```

### 3.2 Component Design

#### Component: Scanner
- **Responsibility:** Discover every file under the configured roots and detect changes.
- **Technology:** Node.js + TypeScript, run in a separate worker/utility process
- **Interfaces:** `scan(roots) -> FileRecord stream`
- **Dependencies:** filesystem (read-only)

#### Component: Adapter Registry
- **Responsibility:** Pick an adapter for each folder or file and parse it into normalized records.
- **Interfaces:** `detect(root) -> ProviderId`, `parse(file) -> Records | ParseError`
- **Dependencies:** Scanner

#### Component: Index Store
- **Responsibility:** Persist normalized records and scan state.
- **Technology:** PROPOSED: embedded SQL database (single file)
- **Dependencies:** none external

#### Component: Metrics & Evaluation Engine
- **Responsibility:** Compute metrics and evaluation results from the index.
- **Interfaces:** `query(metric, filters) -> Series | Table`

#### Component: CLI
- **Responsibility:** Run scans, print summaries and export data.

#### Component: Desktop GUI (primary)
- **Responsibility:** Show dashboards, drill-downs, evaluation views and root management.
- **Technology:** Electron + React + TypeScript renderer. Styling uses Tailwind CSS and plain CSS exclusively (no component libraries or CSS-in-JS). v1 build: macOS only.
- **Dependencies:** Metrics & Evaluation Engine (same core library as the CLI)

### 3.3 Data Model
| Entity | Key fields |
|--------|-----------|
| Provider | id, folder signature, adapter version |
| Source root | path, provider_id, last_scan_at |
| File | path, root_id, category, size, mtime, hash, parse_status |
| Workspace/Project | id, path, provider_id |
| Session | id, workspace_id, start, end, outcome, model (if present) |
| Event | session_id, timestamp, type (message, tool_call, error, ...), payload ref |
| Tool call | event_id, tool name, duration, exit status |
| Artifact | file_id, session_id (if linkable), type, size |
| Usage | session_id, tokens in/out, cost (if present) |
| Metric snapshot | metric id, filters, value, computed_at |

**Metric catalog (initial):** files/bytes by category; sessions per day; session duration; outcome rates; tool-call counts and success rates; error and retry rates; token use and cost where available; artifacts per session; activity per workspace.

### 3.4 API & Interface Design
- CLI (PROPOSED): `turnstile scan <path...>`, `turnstile status`, `turnstile metrics <name> [--provider --since --workspace]`, `turnstile export --format json|csv`, `turnstile ui`.
- Adapter interface: versioned trait or interface with `detect`, `parse` and `schema_version`.

### 3.5 Data Flow
1. The user adds a root. The Scanner walks it and records File rows.
2. The Registry detects the provider. Each new or changed file goes to the matching adapter (or the generic adapter if none matches).
3. Normalized records are written to the Index transactionally per file.
4. The Engine computes metrics on demand and caches snapshots.
5. The UI and CLI query the Engine.

### 3.6 Integration Points
Only local filesystem agent folders. No external APIs.

### 3.7 Security Architecture
Read-only source access, a user-only index, redaction, no network access and no stored credentials.

### 3.8 Resilience Design
Errors are isolated per file, scans resume from saved state after interruption, adapter crashes are contained, and adapters declare a schema version so format drift is visible.

### 3.9 Observability
A per-scan report (files seen, parsed, failed, skipped, duration) and an adapter coverage % per provider.

### 3.10 Infrastructure & Deployment
Local install. v1: macOS app bundle (packaging and signing TBD). Linux and Windows packaging comes after v1.

---

## 4. Implementation Plan

### 4.1 Build Phases
#### Phase 1: Inventory
- **Goal:** Read ALL files from one folder with the generic adapter.
- **Exit criteria:** Every file in a real agent folder appears in the index, with category, size and mtime; 0 writes to the source.

#### Phase 2: First provider adapter + metrics
- **Goal:** Parse sessions, events and tool calls for the Codex folder (`~/.codex/`).
- **Exit criteria:** The metric catalog is computed and matches hand-counted values on a fixture.

#### Phase 3: Visualization + evaluation
- **Exit criteria:** The dashboard shows FR-8 and FR-11 views with filters.

#### Phase 4: Second provider + incremental/watch
- **Exit criteria:** Two providers show comparable metrics; rescan targets are met.

### 4.2 Testing Strategy
Fixture folders per provider (sanitized real data), golden-metric tests against the real engine (not mocks), malformed-file fuzzing, a read-only integrity test and performance benchmarks.

### 4.3 Rollout Strategy
Local releases; adapters versioned independently.

### 4.4 Operational Readiness
Scan report and adapter coverage visible before v1.

---

## 5. Milestones

| Milestone | Goal | Exit Criteria | Target Date | Owner |
|-----------|------|---------------|-------------|-------|
| M1 | Inventory | Phase 1 exit | TBD | User |
| M2 | Provider adapter + metrics | Phase 2 exit | TBD | User |
| M3 | Visualization + evaluation | Phase 3 exit | TBD | User |
| M4 | Multi-provider + incremental | Phase 4 exit | TBD | User |

```
M1 --> M2 --> M3
        \
         --> M4
```

---

## 6. Success Criteria

### 6.1 Launch Metrics
| Metric | Target | Measurement Method |
|--------|--------|--------------------|
| File coverage | 100% of files inventoried | Scan report |
| Parsed coverage (supported provider) | ≥ 95% of files parsed by a provider adapter | Adapter coverage % |
| Metric accuracy | Matches golden fixture values exactly | Golden tests |

### 6.2 Ongoing Monitoring
Adapter coverage per provider after each scan; parse-failure trend.

### 6.3 Remediation Triggers
Parsed coverage < 90% for a provider, or a new unknown file pattern on a supported provider, prompts an adapter update.

---

## 7. Risks

| ID | Risk | Impact | Likelihood | Mitigation | Contingency |
|----|------|--------|-----------|------------|-------------|
| R1 | Provider formats change without notice | High | High | Versioned adapters, generic fallback, coverage alerts | Fall back to inventory-only for that provider |
| R2 | Sensitive data exposed through the index or UI | High | Medium | Local only, 0600 permissions, redaction | Purge-index command |
| R3 | Very large folders slow scans | Medium | Medium | Incremental hashing, streaming parse | Configurable exclude globs |
| R5 | Electron memory/size and Node scan speed on very large folders | Medium | Medium | Scan in a worker/utility process with streaming; benchmark at M1 | Add a native scanning module |
| R4 | Sessions cannot be reliably linked to artifacts | Medium | Medium | Per-adapter linking heuristics with confidence levels | Show unlinked artifacts separately |

---

## 8. Open Questions

| # | Question | Owner | Due Date |
|---|----------|-------|----------|
| OQ-1 | Which metrics matter most first: cost, reliability, activity or quality? | User | TBD |
| OQ-2 | Users: just you, other developers, or teams? | User | TBD |
| OQ-4 | Stack decided (Electron, Node/TypeScript, React, Tailwind + CSS). Still open: chart approach. | User | TBD |
| OQ-7 | Does Node meet scan targets on large folders, or is a native module needed? Resolve by M1 benchmark. | User | M1 |
| OQ-6 | Should project-level dot-folders be auto-discovered, or added explicitly? | User | TBD |

---

## Appendices

### A. Glossary
- **Provider:** The vendor or tool whose agent writes a `.<provider>/` folder.
- **Adapter:** A plugin that understands one provider's folder layout and formats.
- **Generic adapter:** The fallback that inventories any file without provider knowledge.
