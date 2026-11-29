import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

const SERVICE_API_VERSION = 1;

/**
 * Service 暫停狀態檔放在 DB 旁邊，和 daemon.json 同層。
 *
 * @param {string} dbPath
 * @returns {string}
 */
export function serviceStatePath(dbPath) {
  return join(dirname(resolve(dbPath)), "service.json");
}

/**
 * @param {string} dbPath
 * @returns {{
 *   apiVersion: number,
 *   paused: boolean,
 *   reason: string | null,
 *   by: string,
 *   updatedAt: string,
 * } | null}
 */
export function readServiceState(dbPath) {
  const path = serviceStatePath(dbPath);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return null;
    return {
      apiVersion: parsed.apiVersion ?? SERVICE_API_VERSION,
      paused: parsed.paused === true,
      reason: typeof parsed.reason === "string" ? parsed.reason : null,
      by: typeof parsed.by === "string" ? parsed.by : "unknown",
      updatedAt:
        typeof parsed.updatedAt === "string"
          ? parsed.updatedAt
          : new Date(0).toISOString(),
    };
  } catch {
    return null;
  }
}

/** @param {string} dbPath */
export function isServicePaused(dbPath) {
  return readServiceState(dbPath)?.paused === true;
}

/**
 * 寫入 service 狀態。檔案很小，允許覆寫；tmp + rename 失敗時退回直接寫。
 *
 * @param {string} dbPath
 * @param {{ paused: boolean, reason?: string | null, by?: string }} input
 */
export function setServicePaused(dbPath, { paused, reason = null, by = "cli" }) {
  const target = serviceStatePath(dbPath);
  mkdirSync(dirname(target), { recursive: true });
  const state = {
    apiVersion: SERVICE_API_VERSION,
    paused: paused === true,
    reason: reason === null ? null : String(reason),
    by: String(by),
    updatedAt: new Date().toISOString(),
  };
  const body = `${JSON.stringify(state, null, 2)}\n`;
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, body, { encoding: "utf8", mode: 0o600 });
  try {
    renameSync(tmp, target);
  } catch {
    // Windows 上 rename 不能覆蓋既有檔；直接寫入並清掉 tmp。
    writeFileSync(target, body, { encoding: "utf8", mode: 0o600 });
    try {
      unlinkSync(tmp);
    } catch {
      // 清不掉 tmp 不影響狀態。
    }
  }
  return state;
}
