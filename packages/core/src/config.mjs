import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** 預設的 MemoryKit 使用者設定檔。 */
export const DEFAULT_CONFIG_PATH = join(homedir(), ".memorykit", "config.json");
export const DEFAULT_DB_PATH = join(homedir(), ".memorykit", "memory.db");

/** @param {NodeJS.ProcessEnv} [env] */
export function configFilePath(env = process.env) {
  return env.MEMORYKIT_CONFIG || DEFAULT_CONFIG_PATH;
}

/**
 * 讀取使用者設定。檔案不存在時回傳空設定，不自動建立。
 *
 * @param {{ env?: NodeJS.ProcessEnv, path?: string }} [options]
 */
export function readMemoryKitConfig({ env = process.env, path = configFilePath(env) } = {}) {
  if (!existsSync(path)) {
    return { path, exists: false, data: {} };
  }
  let data;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`invalid MemoryKit config ${path}: ${error.message}`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`invalid MemoryKit config ${path}: expected an object`);
  }
  if (data.db !== undefined && (typeof data.db !== "string" || data.db.trim() === "")) {
    throw new Error(`invalid MemoryKit config ${path}: db must be a non-empty string`);
  }
  if (data.dashboard !== undefined && (typeof data.dashboard !== "object" || data.dashboard === null)) {
    throw new Error(`invalid MemoryKit config ${path}: dashboard must be an object`);
  }
  return { path, exists: true, data };
}

/**
 * DB 路徑解析：--db → MEMORYKIT_DB → config.db → 預設。
 *
 * @param {{ explicit?: string | null, env?: NodeJS.ProcessEnv, configPath?: string }} [options]
 */
export function resolveDbPath({ explicit = null, env = process.env, configPath: path } = {}) {
  if (typeof explicit === "string" && explicit.trim() !== "") return explicit;
  if (typeof env.MEMORYKIT_DB === "string" && env.MEMORYKIT_DB.trim() !== "") {
    return env.MEMORYKIT_DB;
  }
  const config = readMemoryKitConfig({ env, path });
  if (typeof config.data.db === "string" && config.data.db.trim() !== "") {
    return config.data.db;
  }
  return DEFAULT_DB_PATH;
}

function booleanValue(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  const text = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(text)) return true;
  if (["0", "false", "no", "off"].includes(text)) return false;
  throw new Error(`invalid boolean value: ${value}`);
}

function portValue(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`invalid dashboard port: ${value}`);
  }
  return port;
}

/**
 * Dashboard 設定解析：CLI → 環境變數 → config → 預設。
 *
 * @param {{
 *   cli?: { lan?: boolean, host?: string, port?: number | string, noLocalTrust?: boolean, trustProxy?: boolean },
 *   env?: NodeJS.ProcessEnv,
 *   config?: { data?: Record<string, any> },
 * }} [options]
 */
export function resolveDashboardConfig({ cli = {}, env = process.env, config = null } = {}) {
  const stored =
    config?.data?.dashboard && typeof config.data.dashboard === "object"
      ? config.data.dashboard
      : {};
  const host = cli.lan
    ? "0.0.0.0"
    : cli.host ||
      env.MEMORYKIT_DASHBOARD_HOST ||
      stored.host ||
      "127.0.0.1";
  const port = portValue(
    cli.port ?? env.MEMORYKIT_DASHBOARD_PORT ?? stored.port,
    19_322,
  );
  const localTrust =
    cli.noLocalTrust === true
      ? false
      : booleanValue(
          env.MEMORYKIT_DASHBOARD_LOCAL_TRUST ?? stored.localTrust,
          true,
        );
  const trustProxy =
    cli.trustProxy === true
      ? true
      : booleanValue(
          env.MEMORYKIT_DASHBOARD_TRUST_PROXY ?? stored.trustProxy,
          false,
        );
  if (typeof host !== "string" || host.trim() === "") {
    throw new Error("dashboard host must be a non-empty string");
  }
  return { host, port, localTrust, trustProxy };
}

/**
 * 合併並寫入使用者設定；回傳寫入後的內容。
 *
 * @param {Record<string, any>} patch
 * @param {{ env?: NodeJS.ProcessEnv, path?: string }} [options]
 */
export function writeMemoryKitConfig(patch, { env = process.env, path = configFilePath(env) } = {}) {
  const current = readMemoryKitConfig({ env, path });
  const next = { ...current.data, ...patch };
  next.apiVersion = 1;
  if (patch.dashboard) {
    next.dashboard = {
      ...(current.data.dashboard ?? {}),
      ...patch.dashboard,
    };
  }
  if (next.db !== undefined && (typeof next.db !== "string" || next.db.trim() === "")) {
    throw new Error("config.db must be a non-empty string");
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(temporary, path);
  try {
    chmodSync(path, 0o600);
  } catch {
    // Windows 可能不支援 chmod；內容仍已寫入。
  }
  return { path, data: next };
}
