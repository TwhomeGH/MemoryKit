import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { SpoolFullError } from "./errors.mjs";

const DEFAULT_SPOOL_LIMIT_BYTES = 64 * 1024 * 1024;

function safeSegment(value, fallback) {
  const text = String(value ?? "").trim();
  if (text === "") return fallback;
  return text.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
}

function spoolRoot(dbPath) {
  return join(dirname(dbPath), "spool");
}

function spoolFile(dbPath, { scope, sessionId }) {
  const directory = join(spoolRoot(dbPath), safeSegment(scope, "_unknown"));
  return join(directory, `${safeSegment(sessionId, "_nosession")}.jsonl`);
}

function spoolFiles(dbPath) {
  const root = spoolRoot(dbPath);
  if (!existsSync(root)) return [];
  const files = [];
  for (const scopeEntry of readdirSync(root, { withFileTypes: true })) {
    if (!scopeEntry.isDirectory()) continue;
    const scopeDir = join(root, scopeEntry.name);
    for (const entry of readdirSync(scopeDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        files.push(join(scopeDir, entry.name));
      }
    }
  }
  return files;
}

function readEntries(file) {
  const text = readFileSync(file, "utf8");
  const lines = text.split("\n");
  const entries = [];
  lines.forEach((line, index) => {
    if (line.trim() === "") return;
    try {
      entries.push({ line: index + 1, entry: JSON.parse(line) });
    } catch {
      entries.push({ line: index + 1, entry: null });
    }
  });
  return { lines, entries };
}

function removeLine(file, lineNumber) {
  const { lines } = readEntries(file);
  const remaining = lines.filter((_, index) => index + 1 !== lineNumber);
  const body = remaining.join("\n");
  if (body.trim() === "") {
    try {
      unlinkSync(file);
    } catch {
      // 已被移除不影響結果。
    }
    return;
  }
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, body.endsWith("\n") || body === "" ? body : `${body}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    renameSync(tmp, file);
  } catch {
    writeFileSync(file, body, { encoding: "utf8", mode: 0o600 });
    try {
      unlinkSync(tmp);
    } catch {
      // tmp 清不掉不影響資料。
    }
  }
}

/**
 * 建立 daemon spool 操作介面。
 *
 * Spool 只儲存 `acceptSpooled: true` 的寫入；預設 queue 滿仍回 QUEUE_FULL。
 *
 * @param {string} dbPath
 * @param {{ limitBytes?: number, onDeadLetter?: (error: unknown) => void }} [options]
 */
export function createSpool(
  dbPath,
  { limitBytes = DEFAULT_SPOOL_LIMIT_BYTES, onDeadLetter = null } = {},
) {
  const root = spoolRoot(dbPath);

  /** @param {{ op: string, payload: Record<string, unknown>, client?: Record<string, unknown> | null, opId?: string | null }} input */
  function append({ op, payload, client = null, opId = null }) {
    const scope = typeof payload.scope === "string" ? payload.scope : "_unknown";
    const sessionId =
      typeof client?.sessionId === "string" ? client.sessionId : "_nosession";
    const file = spoolFile(dbPath, { scope, sessionId });
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const entry = {
      apiVersion: 1,
      opId:
        typeof opId === "string" && opId !== ""
          ? opId
          : `spool_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
      op,
      payload,
      client,
      createdAt: new Date().toISOString(),
    };
    const line = `${JSON.stringify(entry)}\n`;
    const bytes = Buffer.byteLength(line, "utf8");
    if (stats().bytes + bytes > limitBytes) {
      throw new SpoolFullError(limitBytes);
    }
    const fd = openSync(file, "a", 0o600);
    try {
      writeSync(fd, line, null, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return entry;
  }

  function list() {
    const result = [];
    for (const file of spoolFiles(dbPath)) {
      const { entries } = readEntries(file);
      for (const item of entries) {
        if (item.entry === null) {
          result.push({ file, line: item.line, invalid: true });
        } else {
          result.push({ file, line: item.line, ...item.entry, invalid: false });
        }
      }
    }
    return result;
  }

  function deadLetter(file, entry, error) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const target = join(root, "dead-letter.jsonl");
    appendFileSync(
      target,
      `${JSON.stringify({
        file,
        entry,
        error: error instanceof Error ? error.message : String(error),
        at: new Date().toISOString(),
      })}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    onDeadLetter?.(error);
  }

  function stats() {
    const files = spoolFiles(dbPath);
    let bytes = 0;
    let oldestMs = null;
    for (const file of files) {
      try {
        const info = statSync(file);
        bytes += info.size;
        const age = Date.now() - info.mtimeMs;
        if (oldestMs === null || age > oldestMs) oldestMs = age;
      } catch {
        // 檔案可能同時被 replay 處理。
      }
    }
    const deadLetterPath = join(root, "dead-letter.jsonl");
    let deadLetters = 0;
    try {
      deadLetters = readFileSync(deadLetterPath, "utf8")
        .split("\n")
        .filter((line) => line.trim() !== "").length;
    } catch {
      // 沒有 dead letter。
    }
    return { bytes, files: files.length, deadLetters, oldestMs };
  }

  /**
   * 依序重放 spool；每筆 commit 後才移除該行。
   *
   * @param {{ enqueue: (op: string, payload: Record<string, unknown>, entry: Record<string, unknown>) => Promise<unknown> }} input
   */
  async function replayAll({ enqueue }) {
    let replayed = 0;
    let failed = 0;
    for (const file of spoolFiles(dbPath)) {
      // 每次重新讀取，讓前方的行被移除後行號仍正確。
      for (;;) {
        if (!existsSync(file)) break;
        const { entries } = readEntries(file);
        const invalid = entries.find((item) => item.entry === null);
        if (invalid) {
          deadLetter(file, null, new Error("invalid spool line"));
          removeLine(file, invalid.line);
          failed += 1;
          continue;
        }
        const next = entries.find((item) => item.entry !== null);
        if (!next) break;
        try {
          if (next.entry.op === undefined) {
            throw new Error("spool entry missing op");
          }
          await enqueue(next.entry.op, next.entry.payload ?? {}, next.entry);
          removeLine(file, next.line);
          replayed += 1;
        } catch (error) {
          deadLetter(file, next.entry, error);
          removeLine(file, next.line);
          failed += 1;
        }
      }
    }
    return { replayed, failed };
  }

  return { root, append, list, stats, replayAll };
}

/** @param {string} dbPath */
export function spoolStats(dbPath) {
  return createSpool(dbPath).stats();
}
