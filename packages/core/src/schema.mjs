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

import { normalizeScopeId } from "./scope.mjs";

/** 版本 5：scope canonicalization 與 alias。 */
export const SCOPE_ALIAS_SCHEMA = `
CREATE TABLE IF NOT EXISTS scope_aliases (
  alias TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL REFERENCES scopes(id),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS scope_aliases_target
  ON scope_aliases(scope_id);
`;

/** 版本 8：dashboard 認證／device 稽核紀錄。 */
export const DASHBOARD_AUDIT_SCHEMA = `
CREATE TABLE IF NOT EXISTS dashboard_auth_audit (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL,
  device_id TEXT,
  code_id TEXT,
  ip TEXT,
  user_agent TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS dashboard_auth_audit_at
  ON dashboard_auth_audit(at DESC);
`;

/**
 * 版本 9：配對碼可指定要被替換的既有裝置。
 *
 * 配對成功後才會在同一個 transaction 撤銷舊裝置；
 * 配對失敗不影響舊 token。
 */
export const DASHBOARD_PAIRING_REPLACE_SCHEMA = `
ALTER TABLE dashboard_pairing_codes ADD COLUMN replaces_device_id TEXT;
`;

/** 版本 7：dashboard 配對碼與 per-device token。 */
export const DASHBOARD_AUTH_SCHEMA = `
CREATE TABLE IF NOT EXISTS dashboard_pairing_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  label TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS dashboard_pairing_expires
  ON dashboard_pairing_codes(expires_at);

CREATE TABLE IF NOT EXISTS dashboard_devices (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  permissions TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  last_ip TEXT,
  user_agent TEXT,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS dashboard_devices_active
  ON dashboard_devices(revoked_at, created_at);
`;

/** 版本 6：daemon 寫入冪等紀錄。 */
export const APPLIED_OP_SCHEMA = `
CREATE TABLE IF NOT EXISTS applied_ops (
  op_id TEXT PRIMARY KEY,
  operation TEXT NOT NULL,
  scope_id TEXT,
  commit_seq INTEGER,
  result_json TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS applied_ops_scope
  ON applied_ops(scope_id, applied_at DESC);
`;

/**
 * 把既有 scope ID 轉成 lowercase canonical，並建立 alias 表。
 *
 * 如果兩個 scope 正規化後碰撞，直接丟錯，讓 migration transaction 回滾；
 * 不自動合併不同 scope 的資料。
 *
 * @param {import("node:sqlite").DatabaseSync} db
 */
function canonicalizeScopes(db) {
  db.exec(SCOPE_ALIAS_SCHEMA);

  const rows = db.prepare("SELECT id, parent_id FROM scopes").all();
  const mapping = new Map();
  const seen = new Map();
  for (const row of rows) {
    const next = normalizeScopeId(row.id);
    if (seen.has(next) && seen.get(next) !== row.id) {
      throw new Error(
        `scope canonicalization collision: ${seen.get(next)} and ${row.id} -> ${next}`,
      );
    }
    seen.set(next, row.id);
    mapping.set(row.id, next);
  }

  if (rows.length === 0) {
    return;
  }

  // 允許先改 primary key、再改子表的 scope_id；commit 時一次驗證 FK。
  db.exec("PRAGMA defer_foreign_keys = ON");

  for (const row of rows) {
    const next = mapping.get(row.id);
    if (next !== row.id) {
      db.prepare("UPDATE scopes SET id = ? WHERE id = ?").run(next, row.id);
    }
  }

  for (const row of rows) {
    if (row.parent_id === null) continue;
    db.prepare("UPDATE scopes SET parent_id = ? WHERE id = ?").run(
      mapping.get(row.parent_id),
      mapping.get(row.id),
    );
  }

  for (const row of rows) {
    const next = mapping.get(row.id);
    if (next === row.id) continue;
    db.prepare("UPDATE events SET scope_id = ? WHERE scope_id = ?").run(next, row.id);
    db.prepare("UPDATE facts SET scope_id = ? WHERE scope_id = ?").run(next, row.id);
    db.prepare("UPDATE episodes SET scope_id = ? WHERE scope_id = ?").run(
      next,
      row.id,
    );
  }
}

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
  {
    version: 5,
    name: "scope-alias",
    up: canonicalizeScopes,
  },
  {
    version: 6,
    name: "applied-ops",
    up: (db) => db.exec(APPLIED_OP_SCHEMA),
  },
  {
    version: 7,
    name: "dashboard-auth",
    up: (db) => db.exec(DASHBOARD_AUTH_SCHEMA),
  },
  {
    version: 8,
    name: "dashboard-auth-audit",
    up: (db) => db.exec(DASHBOARD_AUDIT_SCHEMA),
  },
  {
    version: 9,
    name: "dashboard-pairing-replace",
    up: (db) => db.exec(DASHBOARD_PAIRING_REPLACE_SCHEMA),
  },
];

/** 目前程式支援的最新 schema 版本。 */
export const SCHEMA_VERSION = MIGRATIONS.at(-1).version;

/** 一次建立完整 schema；供外部工具或測試使用。 */
export const SCHEMA = `${CORE_SCHEMA}\n${JOURNAL_SCHEMA}`;