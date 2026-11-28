import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { migrate } from "./migrate.mjs";

/**
 * 開啟 MemoryKit SQLite 資料庫並套用 pending migrations。
 *
 * @param {string} path SQLite 路徑；測試可用 `:memory:`。
 * @returns {DatabaseSync}
 */
export function openDatabase(path = ":memory:") {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }

  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA foreign_keys = ON");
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
