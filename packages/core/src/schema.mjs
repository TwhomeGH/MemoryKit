/**
 * MemoryKit core 的 SQLite schema 與 migration 定義。
 *
 * 每個 migration 只會對尚未記錄的版本執行一次（見 `migrate.mjs`）。既有 DDL
 * 保持 `IF NOT EXISTS`，讓舊資料庫可以安全地基線化，也讓 migration 本身可重跑。
 */

/** 版本 1：事件、事實與關聯。 */
export const CORE_SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scopes (
  id TEXT PRIMARY KEY,
  parent_id TEXT REFERENCES scopes(id),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL REFERENCES scopes(id),
  kind TEXT NOT NULL,
  source TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private',
  payload_json TEXT NOT NULL DEFAULT '{}',
  metadata_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS events_scope_time
  ON events(scope_id, occurred_at DESC);

CREATE TABLE IF NOT EXISTS facts (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL REFERENCES scopes(id),
  subject TEXT NOT NULL,
  predicate TEXT NOT NULL,
  value_json TEXT NOT NULL,
  value_text TEXT NOT NULL,
  source_event_id TEXT REFERENCES events(id),
  confidence REAL NOT NULL DEFAULT 1.0,
  valid_from TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private',
  superseded_by TEXT REFERENCES facts(id),
  superseded_at TEXT
);

CREATE INDEX IF NOT EXISTS facts_current
  ON facts(scope_id, superseded_by, subject, predicate);
CREATE INDEX IF NOT EXISTS facts_time
  ON facts(scope_id, recorded_at DESC);

CREATE TABLE IF NOT EXISTS links (
  id TEXT PRIMARY KEY,
  from_type TEXT NOT NULL,
  from_id TEXT NOT NULL,
  to_type TEXT NOT NULL,
  to_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(from_type, from_id, to_type, to_id, relation)
);
`;

/** 版本 2：工作日誌的 episodes 與來源事件關聯。 */
export const JOURNAL_SCHEMA = `CREATE TABLE IF NOT EXISTS episodes (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL REFERENCES scopes(id),
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private'
);

CREATE INDEX IF NOT EXISTS episodes_scope_time
  ON episodes(scope_id, started_at DESC);

CREATE TABLE IF NOT EXISTS episode_events (
  episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL REFERENCES events(id),
  PRIMARY KEY (episode_id, event_id)
);
`;

/**
 * 版本 3：episode 的 session 身分與來源。
 *
 * `session_id` 讓同一個 session 只能有一筆 episode；`source` 區分人工與自動彙整。
 */
export const EPISODE_SESSION_SCHEMA = `
ALTER TABLE episodes ADD COLUMN session_id TEXT;
ALTER TABLE episodes ADD COLUMN source TEXT NOT NULL DEFAULT 'manual';

CREATE UNIQUE INDEX IF NOT EXISTS episodes_session
  ON episodes(scope_id, session_id)
  WHERE session_id IS NOT NULL;
`;

/**
 * 版本 4：事件的 session 身分與 payload 冷儲存欄位。
 *
 * `session_id` 從 payload 抽出，讓 session 查詢不必依賴 payload；
 * payload offload 後 event header 與 provenance 仍保留。
 */
export const EVENT_ARCHIVE_SCHEMA = `
ALTER TABLE events ADD COLUMN session_id TEXT;
ALTER TABLE events ADD COLUMN payload_archived_at TEXT;
ALTER TABLE events ADD COLUMN payload_archive_ref TEXT;
ALTER TABLE events ADD COLUMN payload_sha256 TEXT;

UPDATE events
SET session_id = json_extract(payload_json, '$.sessionId')
WHERE session_id IS NULL;

CREATE INDEX IF NOT EXISTS events_session
  ON events(scope_id, session_id);
`;

/**
 * @typedef {{
 *   version: number,
 *   name: string,
 *   up: (db: import("node:sqlite").DatabaseSync) => void,
 * }} Migration
 */

/**
 * 依版本遞增排列的 migration。
 *
 * 新版本只能追加，不可修改已發布的 `up()`；已套用的版本由
 * `schema_migrations` 記錄。
 *
 * @type {Migration[]}
 */
export const MIGRATIONS = [
  { version: 1, name: "core", up: (db) => db.exec(CORE_SCHEMA) },
  { version: 2, name: "journal", up: (db) => db.exec(JOURNAL_SCHEMA) },
  {
    version: 3,
    name: "episode-session",
    up: (db) => db.exec(EPISODE_SESSION_SCHEMA),
  },
  {
    version: 4,
    name: "event-archive",
    up: (db) => db.exec(EVENT_ARCHIVE_SCHEMA),
  },
];

/** 目前程式支援的最新 schema 版本。 */
export const SCHEMA_VERSION = MIGRATIONS.at(-1).version;

/** 一次建立完整 schema；供外部工具或測試使用。 */
export const SCHEMA = `${CORE_SCHEMA}\n${JOURNAL_SCHEMA}`;