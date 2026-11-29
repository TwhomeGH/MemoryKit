import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
} from "node:fs";
import { dirname, join } from "node:path";

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_FILES = 5;

const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{10,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*\b/gi,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)\s*[:=]\s*["']?[^\s"']{6,}/gi,
];

function redact(value) {
  if (typeof value !== "string") return value;
  let output = value;
  for (const pattern of SECRET_PATTERNS) {
    output = output.replace(pattern, "[REDACTED]");
  }
  return output;
}

function logDirectory(dbPath) {
  return join(dirname(dbPath), "logs");
}

function logPath(dbPath, name) {
  return join(logDirectory(dbPath), `${name}.jsonl`);
}

function rotate(file, maxBytes, maxFiles) {
  if (!existsSync(file)) return;
  if (statSync(file).size < maxBytes) return;
  for (let index = maxFiles - 1; index >= 1; index -= 1) {
    try {
      if (existsSync(`${file}.${index}`)) {
        renameSync(`${file}.${index}`, `${file}.${index + 1}`);
      }
    } catch {
      // 旋轉失敗不應阻止寫 log。
    }
  }
  try {
    renameSync(file, `${file}.1`);
  } catch {
    // 下一次寫入再嘗試。
  }
}

/**
 * 建立具名 JSONL log writer。
 *
 * @param {{
 *   dbPath: string,
 *   name?: string,
 *   component?: string,
 *   instanceId?: string | null,
 *   maxBytes?: number,
 *   maxFiles?: number,
 * }} input
 */
export function createJsonlLogger({
  dbPath,
  name = "daemon",
  component = "memorykit",
  instanceId = null,
  maxBytes = DEFAULT_MAX_BYTES,
  maxFiles = DEFAULT_FILES,
}) {
  const file = logPath(dbPath, name);
  mkdirSync(logDirectory(dbPath), { recursive: true, mode: 0o700 });

  /** @param {"debug"|"info"|"warn"|"error"|"fatal"} level */
  function write(level, code, message, fields = {}) {
    try {
      if (existsSync(file) && statSync(file).size >= maxBytes) {
        rotate(file, maxBytes, maxFiles);
      }
      const entry = {
        ts: new Date().toISOString(),
        level,
        code,
        component,
        pid: process.pid,
        instanceId,
        message: redact(String(message)),
        ...Object.fromEntries(
          Object.entries(fields).map(([key, value]) => [
            key,
            typeof value === "string" ? redact(value) : value,
          ]),
        ),
      };
      appendFileSync(file, `${JSON.stringify(entry)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch {
      // 日誌失敗不可影響主要流程。
    }
  }

  return {
    file,
    debug: (code, message, fields) => write("debug", code, message, fields),
    info: (code, message, fields) => write("info", code, message, fields),
    warn: (code, message, fields) => write("warn", code, message, fields),
    error: (code, message, fields) => write("error", code, message, fields),
    fatal: (code, message, fields) => write("fatal", code, message, fields),
  };
}

/**
 * 讀取具名 log 目前與旋轉後的檔案，時間新到舊。
 *
 * @param {string} dbPath
 * @param {{
 *   name?: string,
 *   limit?: number,
 *   errorsOnly?: boolean,
 *   levels?: string[] | null,
 *   maxFiles?: number,
 * }} [options]
 */
export function readJsonlLogs(
  dbPath,
  {
    name = "daemon",
    limit = 50,
    errorsOnly = false,
    levels = null,
    maxFiles = DEFAULT_FILES,
  } = {},
) {
  const base = logPath(dbPath, name);
  const candidates = [base];
  for (let index = 1; index <= maxFiles; index += 1) {
    candidates.push(`${base}.${index}`);
  }
  const entries = [];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (line.trim() === "") continue;
        try {
          const entry = JSON.parse(line);
          if (
            errorsOnly &&
            entry.level !== "error" &&
            entry.level !== "fatal"
          ) {
            continue;
          }
          if (Array.isArray(levels) && !levels.includes(entry.level)) {
            continue;
          }
          entries.push(entry);
        } catch {
          // 壞行不影響其他日誌。
        }
      }
    } catch {
      // 檔案可能正在旋轉。
    }
  }
  entries.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  return entries.slice(0, limit);
}

/**
 * @param {string} dbPath
 * @param {{ name?: string, maxFiles?: number }} [options]
 */
export function jsonlLogStats(
  dbPath,
  { name = "daemon", maxFiles = DEFAULT_FILES } = {},
) {
  const base = logPath(dbPath, name);
  let bytes = 0;
  let files = 0;
  for (const file of [
    base,
    ...Array.from({ length: maxFiles }, (_, i) => `${base}.${i + 1}`),
  ]) {
    if (!existsSync(file)) continue;
    try {
      bytes += statSync(file).size;
      files += 1;
    } catch {
      // 忽略旋轉中的檔案。
    }
  }
  return { directory: logDirectory(dbPath), file: base, bytes, files };
}

/**
 * Host 端（Codex hook／OpenCode plugin）的集中日誌。
 *
 * @param {{ dbPath: string, component: string }} input
 */
export function createHostLogger({ dbPath, component }) {
  return createJsonlLogger({
    dbPath,
    name: "host",
    component,
  });
}

/** @param {string} dbPath @param {Record<string, unknown>} [options] */
export function readHostLogs(dbPath, options = {}) {
  return readJsonlLogs(dbPath, { ...options, name: "host" });
}

/** @param {string} dbPath */
export function hostLogStats(dbPath) {
  return jsonlLogStats(dbPath, { name: "host" });
}
