# Turnstile Data Model & Metrics

Derived from `packages/core/src/db/schema.ts`, `packages/core/src/db/store.ts`, `packages/core/src/types.ts`, and `packages/core/src/metrics/engine.ts`.

## SQLite Configuration

- Driver: `better-sqlite3` (`^13.2.0`, N-API)
- Schema version: `'1'` (stored in `schema_meta`; opening a database with a mismatched `schema_version` throws)
- PRAGMAs applied on every open (`initSchema`, in order):
  - `busy_timeout = 5000` (applied first so subsequent lock waits respect timeout)
  - `journal_mode = WAL`
  - `foreign_keys = ON`
- Read-only mode: `new IndexStore(dbPath, { readonly: true })` opens with `{ readonly: true, fileMustExist: true }`, sets `busy_timeout = 5000`, and `store.isReadonly()` causes `MetricsEngine` to skip `putSnapshot` writes.
- Migrations: `initSchema` checks `PRAGMA table_info(events)` and adds `raw_session_id TEXT` if missing on existing v1 databases.

## Tables (12)

### `schema_meta`
| Column | Type | Constraints |
|--------|------|-------------|
| `key` | `TEXT` | `PRIMARY KEY` |
| `value` | `TEXT` | `NOT NULL` |

### `providers`
| Column | Type | Constraints |
|--------|------|-------------|
| `id` | `TEXT` | `PRIMARY KEY` |
| `name` | `TEXT` | `NOT NULL` |
| `folder_signature` | `TEXT` | `NOT NULL` |
| `adapter_version` | `TEXT` | `NOT NULL` |

### `source_roots`
| Column | Type | Constraints |
|--------|------|-------------|
| `id` | `INTEGER` | `PRIMARY KEY AUTOINCREMENT` |
| `path` | `TEXT` | `NOT NULL UNIQUE` |
| `provider_id` | `TEXT` | `NOT NULL REFERENCES providers(id)` |
| `last_scan_at` | `TEXT` | nullable |

### `files`
| Column | Type | Constraints |
|--------|------|-------------|
| `id` | `INTEGER` | `PRIMARY KEY AUTOINCREMENT` |
| `root_id` | `INTEGER` | `NOT NULL REFERENCES source_roots(id) ON DELETE CASCADE` |
| `rel_path` | `TEXT` | `NOT NULL` |
| `abs_path` | `TEXT` | `NOT NULL` |
| `category` | `TEXT` | `NOT NULL CHECK(category IN ('logs','sessions','artifacts','workspaces','config','other'))` |
| `size` | `INTEGER` | `NOT NULL` |
| `mtime_ms` | `REAL` | `NOT NULL` |
| `hash` | `TEXT` | `NOT NULL` |
| `parse_status` | `TEXT` | `NOT NULL CHECK(parse_status IN ('parsed','fallback','failed','skipped'))` |
| `parse_error` | `TEXT` | nullable (error message or `'scan_in_progress'` on `'failed'`, or bounded redacted warnings summary on `'parsed'`/`'fallback'`) |
| `adapter_id` | `TEXT` | `NOT NULL` |
| `adapter_version` | `TEXT` | `NOT NULL` |
| `excerpt` | `TEXT` | nullable (redacted, max 512 chars; reset to `NULL` on failed rescan) |
| `updated_at` | `TEXT` | `NOT NULL` |
| Table constraint | — | `UNIQUE(root_id, rel_path)` |

### `workspaces`
| Column | Type | Constraints |
|--------|------|-------------|
| `id` | `TEXT` | `PRIMARY KEY` (`sha256(providerId + ':' + normalizedCwd).slice(0, 16)`) |
| `path` | `TEXT` | `NOT NULL` |
| `provider_id` | `TEXT` | `NOT NULL REFERENCES providers(id)` |
| Table constraint | — | `UNIQUE(provider_id, path)` |

Dual-UNIQUE handling: `appendFileExtractedChunk` inserts workspaces via `INSERT OR IGNORE`, resolves the canonical `id` by `(provider_id, path)`, and remaps session `workspace_id` references before upsert.

### `sessions`
| Column | Type | Constraints |
|--------|------|-------------|
| `id` | `TEXT` | `PRIMARY KEY` (cross-file duplicates remapped to `${id}#f${fileId}` from chunk 1) |
| `file_id` | `INTEGER` | `NOT NULL REFERENCES files(id) ON DELETE CASCADE` |
| `root_id` | `INTEGER` | `NOT NULL REFERENCES source_roots(id) ON DELETE CASCADE` |
| `provider_id` | `TEXT` | `NOT NULL REFERENCES providers(id)` |
| `workspace_id` | `TEXT` | `REFERENCES workspaces(id) ON DELETE SET NULL` |
| `started_at` | `TEXT` | `NOT NULL` |
| `ended_at` | `TEXT` | nullable |
| `duration_ms` | `INTEGER` | nullable |
| `outcome` | `TEXT` | `NOT NULL CHECK(outcome IN ('completed','failed','abandoned','unknown'))` |
| `model` | `TEXT` | nullable |
| `cli_version` | `TEXT` | nullable |
| `originator` | `TEXT` | nullable |

### `events`
| Column | Type | Constraints |
|--------|------|-------------|
| `id` | `INTEGER` | `PRIMARY KEY AUTOINCREMENT` |
| `file_id` | `INTEGER` | `NOT NULL REFERENCES files(id) ON DELETE CASCADE` |
| `session_id` | `TEXT` | `REFERENCES sessions(id) ON DELETE SET NULL` |
| `raw_session_id` | `TEXT` | nullable (original pre-remap session ID, used to relink `prompt_history` events) |
| `ordinal` | `INTEGER` | `NOT NULL` |
| `timestamp` | `TEXT` | `NOT NULL` |
| `type` | `TEXT` | `NOT NULL` (`EventType` union: `'session_meta' \| 'turn_context' \| 'message' \| 'reasoning' \| 'tool_call' \| 'tool_result' \| 'error' \| 'compacted' \| 'token_count' \| 'prompt_history' \| 'config'`) |
| `payload_excerpt` | `TEXT` | nullable |

### `tool_calls`
| Column | Type | Constraints |
|--------|------|-------------|
| `id` | `INTEGER` | `PRIMARY KEY AUTOINCREMENT` |
| `file_id` | `INTEGER` | `NOT NULL REFERENCES files(id) ON DELETE CASCADE` |
| `event_id` | `INTEGER` | `REFERENCES events(id) ON DELETE CASCADE` (nullable; adapters emit `null`) |
| `session_id` | `TEXT` | `NOT NULL REFERENCES sessions(id) ON DELETE CASCADE` |
| `call_id` | `TEXT` | nullable |
| `tool_name` | `TEXT` | `NOT NULL` |
| `started_at` | `TEXT` | nullable |
| `ended_at` | `TEXT` | nullable |
| `duration_ms` | `INTEGER` | nullable |
| `exit_status` | `INTEGER` | nullable |
| `is_error` | `INTEGER` | `NOT NULL DEFAULT 0 CHECK(is_error IN (0,1))` |
| `is_retry` | `INTEGER` | `NOT NULL DEFAULT 0 CHECK(is_retry IN (0,1))` |

### `artifacts`
| Column | Type | Constraints |
|--------|------|-------------|
| `id` | `INTEGER` | `PRIMARY KEY AUTOINCREMENT` |
| `file_id` | `INTEGER` | `NOT NULL REFERENCES files(id) ON DELETE CASCADE` |
| `session_id` | `TEXT` | `REFERENCES sessions(id) ON DELETE SET NULL` |
| `link_confidence` | `TEXT` | `NOT NULL CHECK(link_confidence IN ('high','medium','unlinked'))` |
| `artifact_type` | `TEXT` | `NOT NULL` |
| `size` | `INTEGER` | `NOT NULL` |

### `usage`
| Column | Type | Constraints |
|--------|------|-------------|
| `id` | `INTEGER` | `PRIMARY KEY AUTOINCREMENT` |
| `file_id` | `INTEGER` | `NOT NULL REFERENCES files(id) ON DELETE CASCADE` |
| `session_id` | `TEXT` | `NOT NULL REFERENCES sessions(id) ON DELETE CASCADE` |
| `timestamp` | `TEXT` | nullable |
| `model` | `TEXT` | nullable |
| `tokens_in` | `INTEGER` | `NOT NULL DEFAULT 0` |
| `tokens_cached_in` | `INTEGER` | `NOT NULL DEFAULT 0` |
| `tokens_out` | `INTEGER` | `NOT NULL DEFAULT 0` |
| `tokens_reasoning` | `INTEGER` | `NOT NULL DEFAULT 0` |
| `cost_usd` | `REAL` | nullable |
| `cost_is_estimated` | `INTEGER` | `NOT NULL DEFAULT 1 CHECK(cost_is_estimated IN (0,1))` |

### `metric_snapshots`
| Column | Type | Constraints |
|--------|------|-------------|
| `cache_key` | `TEXT` | `PRIMARY KEY` (`sha256(metric + ':' + canonicalJson(filters))`) |
| `metric_id` | `TEXT` | `NOT NULL` |
| `filters_json` | `TEXT` | `NOT NULL` |
| `value_json` | `TEXT` | `NOT NULL` |
| `computed_at` | `TEXT` | `NOT NULL` |

### `scan_runs`
| Column | Type | Constraints |
|--------|------|-------------|
| `id` | `INTEGER` | `PRIMARY KEY AUTOINCREMENT` |
| `root_id` | `INTEGER` | `NOT NULL REFERENCES source_roots(id) ON DELETE CASCADE` |
| `provider_id` | `TEXT` | `NOT NULL` |
| `status` | `TEXT` | `NOT NULL CHECK(status IN ('running','completed','cancelled','failed'))` |
| `started_at` | `TEXT` | `NOT NULL` |
| `finished_at` | `TEXT` | nullable |
| `duration_ms` | `INTEGER` | `NOT NULL DEFAULT 0` |
| `files_seen` | `INTEGER` | `NOT NULL DEFAULT 0` |
| `files_parsed` | `INTEGER` | `NOT NULL DEFAULT 0` |
| `files_fallback` | `INTEGER` | `NOT NULL DEFAULT 0` |
| `files_failed` | `INTEGER` | `NOT NULL DEFAULT 0` |
| `files_skipped` | `INTEGER` | `NOT NULL DEFAULT 0` |
| `files_deleted` | `INTEGER` | `NOT NULL DEFAULT 0` |
| `bytes_scanned` | `INTEGER` | `NOT NULL DEFAULT 0` |

## Indexes (12)

| Index | Table & Columns |
|-------|-----------------|
| `idx_files_root_status` | `files(root_id, parse_status)` |
| `idx_files_category` | `files(category)` |
| `idx_sessions_filter` | `sessions(provider_id, workspace_id, started_at)` |
| `idx_sessions_file` | `sessions(file_id)` |
| `idx_events_session_ord` | `events(session_id, ordinal)` |
| `idx_events_session_err` | `events(session_id) WHERE type = 'error'` (partial) |
| `idx_events_file` | `events(file_id)` |
| `idx_tool_calls_session` | `tool_calls(session_id, id)` |
| `idx_tool_calls_session_err` | `tool_calls(session_id) WHERE is_error = 1` (partial) |
| `idx_tool_calls_name` | `tool_calls(tool_name, is_error)` |
| `idx_usage_session` | `usage(session_id)` |
| `idx_artifacts_session` | `artifacts(session_id)` |

## Metric Catalog (`METRIC_NAMES`, browser-safe at `@turnstile/core/metrics/names`)

Every `MetricsEngine.query(metric, filters, options?)` normalizes filters via `normalizeFilters` (`normalizeFilterDate` in `platform/dates.ts`), recovers from corrupt cached snapshot JSON, wraps multi-query computations in a read transaction, and caches results in `metric_snapshots` unless `{ bypassCache: true }` or `store.isReadonly()` is true.

| Metric ID | Return Type | Computation Notes |
|-----------|-------------|-------------------|
| `files_by_category` | `Array<{ category, fileCount, totalBytes }>` | `GROUP BY category` on `files`; applies `since`/`until` via `f.mtime_ms`. |
| `sessions_per_day` | `Array<{ day, sessionCount, completedCount, failedCount, abandonedCount, unknownCount }>` | Grouped by `substr(started_at, 1, 10)`. |
| `session_duration` | `{ count, avgMs, p50Ms, p95Ms, minMs, maxMs }` | Nearest-rank `p50Ms`/`p95Ms` via ordered `LIMIT 1 OFFSET ?` SQL queries on `duration_ms IS NOT NULL AND duration_ms >= 0`. |
| `outcome_rates` | `{ total, completed, failed, abandoned, unknown, completedPct, failedPct, abandonedPct, unknownPct }` | Percentages rounded to 1 decimal (`0` when `total === 0`). |
| `tool_calls` | `{ total, successCount, errorCount, incompleteCount, successRatePct, byTool[] }` | Unmatched/dangling calls (`is_error = 0 AND ended_at IS NULL AND exit_status IS NULL`) count as `incompleteCount`, not `successCount`. Per-tool counts, success rate %, and `avgDurationMs`. |
| `error_and_retry_rates` | `{ totalSessions, sessionsWithErrors, errorSessionRatePct, totalToolCalls, failedToolCalls, retryCount, retryRatePct, retryAfterErrorRatePct }` | Uses `LAG(tc.is_error, 1, 0) OVER (PARTITION BY tc.session_id, tc.tool_name ORDER BY COALESCE(tc.ended_at, tc.started_at, '') ASC, tc.id ASC)` for `retryAfterErrorRatePct`. |
| `token_usage_and_cost` | `{ totalIn, totalCachedIn, totalOut, totalReasoning, totalCostUsd, unpricedUsageCount, byModel[], byDay[] }` | Cost rounded to 6 decimals (`roundUsd`). `unpricedUsageCount` is reported at top level and on both `byModel[]` and `byDay[]`. Date filtering consistently uses `COALESCE(u.timestamp, s.started_at)`. |
| `artifacts_per_session` | `{ totalArtifacts, linkedArtifacts, unlinkedArtifacts, avgPerSession }` | `linkedArtifacts` counts `a.session_id IS NOT NULL AND a.link_confidence != 'unlinked'`. Unlinked artifacts match `since`/`until` via `f.mtime_ms`. `avgPerSession = linkedArtifacts / totalSessions` (rounded to 2 decimals). |
| `activity_per_workspace` | `Array<{ workspaceId, path, providerId, sessions, toolCalls, tokensTotal, costUsd, lastActiveAt }>` | Separate CTEs for sessions, tool calls, and usage to prevent Cartesian fan-out. Ordered by `sessions DESC, lastActiveAt DESC, path ASC, w.id ASC`. `tokensTotal = tokens_in + tokens_out + tokens_reasoning` (excludes double-counting `tokens_cached_in`). |
| `adapter_coverage` | `Array<{ providerId, totalFiles, parsedFiles, fallbackFiles, failedFiles, coveragePct, needsRemediation }>` | Excludes `'skipped'` files; ignores `workspaceId` in both SQL and cache key; applies `since`/`until` via `f.mtime_ms`; exact integer threshold `totalFiles > 0 && parsedFiles * 100 < totalFiles * 90`. |

## Convenience & Drill-Down APIs (`MetricsEngine`)

- `getOverviewSummary(filters?, options?)`: Returns KPIs & chart series plus max `computedAt` across constituent metrics.
- `getEvaluationSummary(filters?, options?)`: Returns `outcomeRates`, `errorAndRetryRates`, `toolCalls`, `sessionDuration`, `adapterCoverage`, and max `computedAt`.
- `listSessions(filters?)`: Paginated (`DEFAULT_LIMIT = 50`, `MAX_LIMIT = 500`), optional `outcome` filter; `offset` clamped to `MAX_SAFE_INTEGER` with early return when `offset >= total`.
- `getSessionDetail(sessionId, options?)`: Uncapped SQL aggregate KPIs on `session`, plus capped (`clampDetailLimit`: `0` returns empty slices, default/max `500`) arrays for `events`, `toolCalls`, `usage`, `artifacts` and exact `totals: { events, toolCalls, usage, artifacts, truncated }`.
- `listParseFailures(filters?)`: Paginated (`MAX_LIMIT = 500`), optional `providerId` filter, strictly `WHERE parse_status = 'failed'`.
- `listWorkspaces(providerId?, pagination?)`: Returns `WorkspaceRecord[]` with optional pagination.

## Codex Pricing Table (`packages/core/src/adapters/codex.ts`)

Estimated cost formula (OpenAI convention, `cost_is_estimated = 1`):
`effectiveCachedIn = Math.min(tokensIn, tokensCachedIn)`, `billableIn = Math.max(0, tokensIn - effectiveCachedIn)` → `(billableIn * in + effectiveCachedIn * cachedIn + tokensOut * out) / 1_000_000`. Lookup only strips dated (`-YYYY-MM-DD`), `-codex`, or `-preview` suffixes so variants like `o3-mini` remain distinct from `o3` (unknown models store `costUsd: null`).

| Model | Input ($/1M) | Cached Input ($/1M) | Output ($/1M) |
|-------|-------------|---------------------|---------------|
| `gpt-5.4` | `2.5` | `0.25` | `15.0` |
| `gpt-5` | `1.25` | `0.125` | `10.0` |
| `o3` | `2.0` | `0.5` | `8.0` |
| `o4-mini` | `1.1` | `0.275` | `4.4` |
| `gpt-4.1` | `2.0` | `0.5` | `8.0` |
| `gpt-4o` | `2.5` | `1.25` | `10.0` |
