import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS domains (
  domain_id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS placements (
  placement_id INTEGER PRIMARY KEY,
  domain_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  alias TEXT,
  direct_url TEXT,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS smartlinks (
  smartlink_id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  alias TEXT,
  url TEXT NOT NULL,
  traffic_type TEXT,
  status TEXT,
  synced_at TEXT NOT NULL
);

-- Canonical stats grain: date (UTC) + placement + country, with sub_id = ''.
-- SmartLink sub-id rows use group_by = [date, placement, placement_sub_id]
-- (country = '', sub_id = placement_sub_id). Always filter either sub_id = ''
-- (canonical totals) or country = '' AND sub_id != '' (sub-id breakdown).
CREATE TABLE IF NOT EXISTS stats_daily (
  date TEXT NOT NULL,
  placement_id INTEGER NOT NULL,
  country TEXT NOT NULL DEFAULT '',
  sub_id TEXT NOT NULL DEFAULT '',
  domain_id INTEGER,
  impressions INTEGER NOT NULL DEFAULT 0,
  clicks INTEGER NOT NULL DEFAULT 0,
  ctr REAL NOT NULL DEFAULT 0,
  cpm REAL NOT NULL DEFAULT 0,
  revenue REAL NOT NULL DEFAULT 0,
  source_update_time TEXT,
  ingested_at TEXT NOT NULL,
  PRIMARY KEY (date, placement_id, country, sub_id)
);

CREATE INDEX IF NOT EXISTS idx_stats_daily_date ON stats_daily(date);
CREATE INDEX IF NOT EXISTS idx_stats_daily_placement ON stats_daily(placement_id);

-- Phase 1: audit log, alert dedupe, inventory diffs, settings, job state.
CREATE TABLE IF NOT EXISTS api_call_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT NOT NULL,
  method TEXT NOT NULL,
  status INTEGER NOT NULL,
  attempt INTEGER NOT NULL,
  from_cache INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  called_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_api_call_log_called_at ON api_call_log(called_at);

CREATE TABLE IF NOT EXISTS alerts_sent (
  key TEXT PRIMARY KEY,
  sent_at TEXT NOT NULL,
  severity TEXT NOT NULL,
  message TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS inventory_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  detected_at TEXT NOT NULL,
  kind TEXT NOT NULL,
  entity_id INTEGER NOT NULL,
  title TEXT,
  details TEXT
);

CREATE TABLE IF NOT EXISTS kv_store (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS job_runs (
  job_name TEXT PRIMARY KEY,
  last_run_at TEXT,
  last_status TEXT,
  last_error TEXT,
  last_duration_ms INTEGER,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS job_locks (
  job_name TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

-- Phase 2: ad code registry mirror + deployment verification history.
CREATE TABLE IF NOT EXISTS ad_code_registry (
  placement_id INTEGER PRIMARY KEY,
  file_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  snippet_bytes INTEGER NOT NULL,
  synced_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS deployments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site_domain TEXT NOT NULL,
  target_url TEXT NOT NULL,
  checked_at TEXT NOT NULL,
  status TEXT NOT NULL,
  pages_checked INTEGER NOT NULL,
  placements_expected INTEGER NOT NULL,
  placements_found INTEGER NOT NULL,
  issues_json TEXT NOT NULL,
  details_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_deployments_domain_checked ON deployments(site_domain, checked_at);

-- Dashboard MFA auth audit + server-side sessions (revocable).
CREATE TABLE IF NOT EXISTS auth_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  username TEXT NOT NULL,
  event TEXT NOT NULL,
  detail TEXT
);

CREATE INDEX IF NOT EXISTS idx_auth_events_at ON auth_events(at);

CREATE TABLE IF NOT EXISTS dashboard_sessions (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_dashboard_sessions_username ON dashboard_sessions(username);
CREATE INDEX IF NOT EXISTS idx_dashboard_sessions_expires ON dashboard_sessions(expires_at);
`;

/** Opens (and migrates) the SQLite database. Use ":memory:" for tests. */
export function openDatabase(databasePath: string): DatabaseSync {
  if (databasePath !== ":memory:") {
    mkdirSync(path.dirname(path.resolve(databasePath)), { recursive: true });
  }
  const db = new DatabaseSync(databasePath);
  if (databasePath !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL;");
  }
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);
  return db;
}

export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
