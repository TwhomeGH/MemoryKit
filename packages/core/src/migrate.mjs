/** Schema migration 的執行器。 */

import { MigrationError, SchemaVersionError } from "./errors.mjs";
import { MIGRATIONS, SCHEMA_VERSION } from "./schema.mjs";

const LEDGER_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT ''
);
`;

function tableExists(db, table) {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
  );
}

/**
 * 讀取舊版只靠 meta 記錄的 schema 版本。
 *
 * @param {import("node:sqlite").DatabaseSync} db
 * @returns {number}
 */
function readLegacyVersion(db) {
  if (!tableExists(db, "meta")) {
    return 0;
  }
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
  const version = Number(row?.value ?? 0);
  return Number.isInteger(version) && version > 0 ? version : 0;
}

/**
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {number} version
 */
function setSchemaVersion(db, version) {
  db.prepare(
    `INSERT INTO meta(key, value) VALUES ('schema_version', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(String(version));
}

/**
 * 把資料庫升級到目前程式支援的 schema 版本。
 *
 * - 全新的資料庫會依序套用所有 migration。
 * - 只有 `meta` 版本標記、還沒有 ledger 的舊資料庫，會以該版本為基線補寫紀錄，
 *   不重跑既有 DDL。
 * - 資料庫版本比程式新時直接拒絕開啟，避免舊程式破壞新資料。
 *
 * @param {import("node:sqlite").DatabaseSync} db
 * @returns {number} 套用後的 schema 版本
 */
export function migrate(db) {
  const legacyVersion = readLegacyVersion(db);
  const applied = new Set(
    tableExists(db, "schema_migrations")
      ? db
          .prepare("SELECT version FROM schema_migrations ORDER BY version")
          .all()
          .map((row) => row.version)
      : [],
  );
  const installedVersion = Math.max(
    legacyVersion,
    applied.size > 0 ? Math.max(...applied) : 0,
  );

  if (installedVersion > SCHEMA_VERSION) {
    throw new SchemaVersionError(
      `database schema ${installedVersion} is newer than supported ${SCHEMA_VERSION}; upgrade MemoryKit`,
    );
  }

  db.exec(LEDGER_SQL);

  if (applied.size === 0 && legacyVersion > 0) {
    const baseline = MIGRATIONS.filter((migration) => migration.version <= legacyVersion);
    const appliedAt = new Date().toISOString();
    db.exec("BEGIN IMMEDIATE");
    try {
      const insert = db.prepare(
        `INSERT OR IGNORE INTO schema_migrations(version, name, applied_at, note)
         VALUES (?, ?, ?, 'baseline')`,
      );
      for (const migration of baseline) {
        insert.run(migration.version, migration.name, appliedAt);
        applied.add(migration.version);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw new MigrationError("failed to baseline existing schema", { cause: error });
    }
  }

  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) {
      continue;
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      migration.up(db);
      db.prepare(
        "INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)",
      ).run(migration.version, migration.name, new Date().toISOString());
      db.exec("COMMIT");
      applied.add(migration.version);
    } catch (error) {
      db.exec("ROLLBACK");
      throw new MigrationError(
        `migration ${migration.version} (${migration.name}) failed`,
        { cause: error },
      );
    }
  }

  setSchemaVersion(db, SCHEMA_VERSION);
  return SCHEMA_VERSION;
}
