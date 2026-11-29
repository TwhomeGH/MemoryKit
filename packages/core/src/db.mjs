import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { migrate } from "./migrate.mjs";

/**
 * 開啟 MemoryKit SQLite 資料庫並套用 pending migrations。
 *
 * `busyTimeoutMs` 讓同時寫入最多等待指定毫秒，而不是立刻回 `SQLITE_BUSY`。
 * 搭配寫入 transaction 的 `BEGIN IMMEDIATE`，競爭者會在 transaction 開始時排隊。
 *
 * @param {string} path SQLite 路徑；測試可用 `:memory:`。
 * @param {{ busyTimeoutMs?: number }} [options]
 * @returns {DatabaseSync}
 */
export function openDatabase(path = ":memory:", { busyTimeoutMs = 5000 } = {}) {
  const timeout = Number(busyTimeoutMs);
  if (!Number.isInteger(timeout) || timeout < 0 || timeout > 60_000) {
    throw new Error("busyTimeoutMs must be an integer between 0 and 60000");
  }

  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }

  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec(`PRAGMA busy_timeout = ${timeout}`);
    if (path !== ":memory:") {
      db.exec("PRAGMA journal_mode = WAL");
    }
    migrate(db);
    return db;
  } catch (error) {
    // 開啟失敗時一定要釋放 handle，否則 Windows 上會鎖住 DB 與 WAL 檔。
    db.close();
    throw error;
  }
}

/**
 * 以唯讀模式開啟既有 DB；不執行 migration、不設定 WAL。
 *
 * 供 daemon 模式的 MCP server 讀取已 commit 的資料；寫入一律走 daemon。
 *
 * @param {string} path
 * @param {{ busyTimeoutMs?: number }} [options]
 * @returns {DatabaseSync}
 */
export function openDatabaseReadOnly(path, { busyTimeoutMs = 5000 } = {}) {
  const timeout = Number(busyTimeoutMs);
  if (!Number.isInteger(timeout) || timeout < 0 || timeout > 60_000) {
    throw new Error("busyTimeoutMs must be an integer between 0 and 60000");
  }

  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec(`PRAGMA busy_timeout = ${timeout}`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
