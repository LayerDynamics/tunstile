import type Database from 'better-sqlite3';

export const SCHEMA_VERSION = '1';

export const SCHEMA_DDL = `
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
  mtime_ms REAL NOT NULL,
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
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  raw_session_id TEXT,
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
CREATE INDEX IF NOT EXISTS idx_events_session_err ON events(session_id) WHERE type = 'error';
CREATE INDEX IF NOT EXISTS idx_events_file ON events(file_id);
CREATE INDEX IF NOT EXISTS idx_tool_calls_session ON tool_calls(session_id, id);
CREATE INDEX IF NOT EXISTS idx_tool_calls_session_err ON tool_calls(session_id) WHERE is_error = 1;
CREATE INDEX IF NOT EXISTS idx_tool_calls_name ON tool_calls(tool_name, is_error);
CREATE INDEX IF NOT EXISTS idx_usage_session ON usage(session_id);
CREATE INDEX IF NOT EXISTS idx_artifacts_session ON artifacts(session_id);
`;

/**
 * Applies required SQLite PRAGMAs and creates all Turnstile tables and indexes.
 */
export function initSchema(db: Database.Database): void {
  db.pragma('busy_timeout = 5000');
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  const hasSchemaMeta = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta'")
    .pluck()
    .get();
  if (hasSchemaMeta) {
    const existingVersion = db
      .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
      .pluck()
      .get() as string | undefined;
    if (existingVersion !== undefined && existingVersion !== SCHEMA_VERSION) {
      throw new Error(
        `Unsupported schema_version "${existingVersion}" (expected "${SCHEMA_VERSION}")`,
      );
    }
  }

  db.exec(SCHEMA_DDL);

  const eventCols = db.pragma('table_info(events)') as Array<{ name: string }>;
  if (!eventCols.some((c) => c.name === 'raw_session_id')) {
    db.exec('ALTER TABLE events ADD COLUMN raw_session_id TEXT');
  }

  db.prepare(
    "INSERT OR IGNORE INTO schema_meta (key, value) VALUES ('schema_version', ?)",
  ).run(SCHEMA_VERSION);
}
