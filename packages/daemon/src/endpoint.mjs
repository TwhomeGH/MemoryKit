import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * 把 DB path 轉成 canonical 字串；Windows 大小寫不敏感。
 *
 * @param {string} dbPath
 * @returns {string}
 */
export function canonicalDbPath(dbPath) {
  const absolute = resolve(dbPath);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

/** @param {string} dbPath */
function endpointHash(dbPath) {
  return createHash("sha256")
    .update(canonicalDbPath(dbPath))
    .digest("hex")
    .slice(0, 16);
}

/**
 * 每個 DB 一個 endpoint；Windows 用 named pipe，其他平台用 Unix socket。
 *
 * @param {string} dbPath
 * @returns {string}
 */
export function daemonEndpoint(dbPath) {
  const hash = endpointHash(dbPath);
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\memorykit-${hash}`;
  }
  return join(dirname(canonicalDbPath(dbPath)), "run", `memorykit-${hash}.sock`);
}

/**
 * daemon metadata 檔；放在 DB 旁邊，不進 git。
 *
 * @param {string} dbPath
 * @returns {string}
 */
export function daemonStatePath(dbPath) {
  return join(dirname(canonicalDbPath(dbPath)), "daemon.json");
}

/**
 * Unix socket 需要一個存在且權限正確的 run 目錄。
 *
 * @param {string} dbPath
 */
export function ensureEndpointDirectory(dbPath) {
  if (process.platform === "win32") return;
  const directory = dirname(daemonEndpoint(dbPath));
  if (!existsSync(directory)) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  try {
    chmodSync(directory, 0o700);
  } catch {
    // 非 POSIX 或沒有權限時仍可執行；真正的 listen 會給出錯誤。
  }
}
