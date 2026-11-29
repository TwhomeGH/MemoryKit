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

function logPath(dbPath) {
  return join(logDirectory(dbPath), "daemon.jsonl");
}

function rotate(file, maxBytes, maxFiles) {
  if (!existsSync(file)) return;
  const info = statSync(file);
  if (info.size < maxBytes) return;
  for (let index = maxFiles - 1; index >= 1; index -= 1) {
    const from = `${file}.${index}`;
    const to = `${file}.${index + 1}`;
    try {
      if (existsSync(from)) renameSync(from, to);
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
 * @param {{
 *   dbPath: string,
 *   instanceId?: string,
 *   maxBytes?: number,
 *   maxFiles?: number,
 * }} input
 */
export function createLogger({
  dbPath,
  instanceId = null,
  maxBytes = DEFAULT_MAX_BYTES,
  maxFiles = DEFAULT_FILES,
}) {
  const file = logPath(dbPath);
  const directory = logDirectory(dbPath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });

  /** @param {"debug"|"info"|"warn"|"error"|"fatal"} level */
  function write(level, code, message, fields = {}) {
    try {
      const info = existsSync(file) ? statSync(file) : null;
      if (info && info.size >= maxBytes) rotate(file, maxBytes, maxFiles);
      const entry = {
        ts: new Date().toISOString(),
        level,
        code,
        component: "memorykit-daemon",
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
      // 日誌失敗不可影響 daemon。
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
 * 讀取目前與旋轉後的日誌，時間新到舊。
 *
 * @param {string} dbPath
 * @param {{ limit?: number, errorsOnly?: boolean, levels?: string[] }} [options]
 */
export function readLogEntries(dbPath, { limit = 50, errorsOnly = false, levels = null } = {}) {
  const directory = logDirectory(dbPath);
  const base = logPath(dbPath);
  const candidates = [base];
  for (let index = 1; index <= DEFAULT_FILES; index += 1) {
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

/** @param {string} dbPath */
export function logStats(dbPath) {
  const directory = logDirectory(dbPath);
  const base = logPath(dbPath);
  let bytes = 0;
  let files = 0;
  for (const file of [base, ...Array.from({ length: DEFAULT_FILES }, (_, i) => `${base}.${i + 1}`)]) {
    if (!existsSync(file)) continue;
    try {
      bytes += statSync(file).size;
      files += 1;
    } catch {
      // 忽略旋轉中的檔案。
    }
  }
  return { directory, file: base, bytes, files };
}
