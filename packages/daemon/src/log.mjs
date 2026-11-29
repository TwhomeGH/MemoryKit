import {
  createJsonlLogger,
  jsonlLogStats,
  readJsonlLogs,
} from "@memorykit/core";

/**
 * Daemon 專用的具名 log；實作在 core，讓 CLI／plugin 共用同一套格式。
 *
 * @param {{
 *   dbPath: string,
 *   instanceId?: string | null,
 *   maxBytes?: number,
 *   maxFiles?: number,
 * }} input
 */
export function createLogger({ dbPath, instanceId = null, maxBytes, maxFiles }) {
  return createJsonlLogger({
    dbPath,
    name: "daemon",
    component: "memorykit-daemon",
    instanceId,
    maxBytes,
    maxFiles,
  });
}

/** @param {string} dbPath @param {Record<string, unknown>} [options] */
export function readLogEntries(dbPath, options = {}) {
  return readJsonlLogs(dbPath, { ...options, name: "daemon" });
}

/** @param {string} dbPath */
export function logStats(dbPath) {
  return jsonlLogStats(dbPath, { name: "daemon" });
}
