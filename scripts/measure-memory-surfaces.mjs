#!/usr/bin/env node
/**
 * Read-only measurement across the three memory surfaces:
 *
 * - MCP memory: `memory.jsonl` (entities / observations / relations)
 * - Magic Context: `context.db` (memories / embeddings / mutation log)
 * - MemoryKit: `memory.db` (scopes / events / facts / episodes / links)
 *
 * The script never writes to any of those stores and never starts or stops a
 * service. It only opens SQLite databases with `readOnly: true` and reads files.
 *
 * Usage:
 *   node scripts/measure-memory-surfaces.mjs
 *   node scripts/measure-memory-surfaces.mjs --json
 *   node scripts/measure-memory-surfaces.mjs \
 *     --mcp-memory ~/memory.jsonl \
 *     --magic-db ~/.local/share/cortexkit/magic-context/context.db \
 *     --memorykit-db ~/.memorykit/memory.db
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Parse the small set of flags this maintenance script needs.
 *
 * @param {string[]} argv
 * @returns {Record<string, string | boolean>}
 */
function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) continue;

    const key = arg.slice(2);
    const next = argv[index + 1];
    if (next && !next.startsWith("--")) {
      args[key] = next;
      index += 1;
    } else {
      args[key] = true;
    }
  }
  return args;
}

/**
 * Return file metadata without throwing when the file is absent.
 *
 * @param {string} filePath
 * @returns {{ path: string, exists: boolean, bytes: number | null, modifiedAt: string | null }}
 */
function inspectFile(filePath) {
  if (!fs.existsSync(filePath)) {
    return { path: filePath, exists: false, bytes: null, modifiedAt: null };
  }

  const stat = fs.statSync(filePath);
  return {
    path: filePath,
    exists: true,
    bytes: stat.size,
    modifiedAt: stat.mtime.toISOString(),
  };
}

/**
 * Read a JSONL file and return parsed records plus malformed-line count.
 *
 * @param {string} filePath
 * @returns {{ records: object[], invalidLines: number, error: string | null }}
 */
function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) {
    return { records: [], invalidLines: 0, error: "file not found" };
  }

  let invalidLines = 0;
  const records = [];
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      invalidLines += 1;
    }
  }
  return { records, invalidLines, error: null };
}

/**
 * Open an existing SQLite database read-only.
 *
 * @param {string} filePath
 * @returns {DatabaseSync | null}
 */
function openReadOnly(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return new DatabaseSync(filePath, { readOnly: true });
  } catch {
    return null;
  }
}

/**
 * @param {DatabaseSync} db
 * @param {string} sql
 * @param {...unknown} params
 * @returns {unknown[]}
 */
function all(db, sql, ...params) {
  try {
    return db.prepare(sql).all(...params);
  } catch {
    return [];
  }
}

/**
 * @param {DatabaseSync} db
 * @param {string} sql
 * @param {...unknown} params
 * @returns {unknown | null}
 */
function get(db, sql, ...params) {
  try {
    return db.prepare(sql).get(...params);
  } catch {
    return null;
  }
}

/**
 * @param {number | null | undefined} milliseconds
 * @returns {string | null}
 */
function isoFromMs(milliseconds) {
  return typeof milliseconds === "number" ? new Date(milliseconds).toISOString() : null;
}

/**
 * Measure the MCP memory JSONL graph.
 *
 * The entity count is a write-side signal only. Reads such as `search_nodes`
 * do not add rows, so this output must not be read as total usage.
 *
 * @param {string} filePath
 * @returns {object}
 */
function measureMcpMemory(filePath) {
  const file = inspectFile(filePath);
  const { records, invalidLines, error } = readJsonl(filePath);
  const entities = records.filter((record) => record.type === "entity");
  const relations = records.filter((record) => record.type === "relation");
  const observations = entities.reduce(
    (count, entity) => count + (Array.isArray(entity.observations) ? entity.observations.length : 0),
    0,
  );

  return {
    file,
    error,
    invalidLines,
    entities: entities.length,
    relations: relations.length,
    observations,
    entityNames: entities.map((entity) => entity.name).sort(),
  };
}

/**
 * Measure Magic Context's project-scoped memory store.
 *
 * @param {string} filePath
 * @param {number} now
 * @returns {object}
 */
function measureMagicContext(filePath, now) {
  const file = inspectFile(filePath);
  const db = openReadOnly(filePath);
  if (!db) {
    return { file, error: file.exists ? "could not open database" : "database not found" };
  }

  const total = get(db, "SELECT COUNT(*) AS n FROM memories")?.n ?? null;
  const byStatus = all(db, "SELECT status, COUNT(*) AS n FROM memories GROUP BY 1 ORDER BY n DESC");
  const bySource = all(db, "SELECT source_type, COUNT(*) AS n FROM memories GROUP BY 1 ORDER BY n DESC");
  const byCategory = all(db, "SELECT category, COUNT(*) AS n FROM memories GROUP BY 1 ORDER BY n DESC");
  const topProjects = all(
    db,
    "SELECT project_path, COUNT(*) AS n FROM memories GROUP BY 1 ORDER BY n DESC LIMIT 10",
  );
  const embeddings = get(db, "SELECT COUNT(*) AS n FROM memory_embeddings")?.n ?? null;
  const created = get(db, "SELECT MIN(created_at) AS min, MAX(created_at) AS max FROM memories");
  const updated = get(db, "SELECT MAX(updated_at) AS max FROM memories");

  const windows = [1, 7, 30].map((days) => {
    const since = now - days * 86_400_000;
    return {
      days,
      created: get(db, "SELECT COUNT(*) AS n FROM memories WHERE created_at >= ?", since)?.n ?? null,
      updated: get(db, "SELECT COUNT(*) AS n FROM memories WHERE updated_at >= ?", since)?.n ?? null,
      mutations: get(db, "SELECT COUNT(*) AS n FROM memory_mutation_log WHERE queued_at >= ?", since)?.n ?? null,
    };
  });

  const mutationTypes = all(
    db,
    "SELECT mutation_type, COUNT(*) AS n FROM memory_mutation_log GROUP BY 1 ORDER BY n DESC",
  );

  db.close();
  return {
    file,
    error: null,
    total,
    byStatus,
    bySource,
    byCategory,
    topProjects,
    embeddings,
    firstCreatedAt: isoFromMs(created?.min),
    lastCreatedAt: isoFromMs(created?.max),
    lastUpdatedAt: isoFromMs(updated?.max),
    windows,
    mutationTypes,
  };
}

/**
 * Measure MemoryKit's append-only ledger.
 *
 * @param {string} filePath
 * @returns {object}
 */
function measureMemoryKit(filePath) {
  const file = inspectFile(filePath);
  const db = openReadOnly(filePath);
  if (!db) {
    return { file, error: file.exists ? "could not open database" : "database not found" };
  }

  const schemaVersion = get(db, "SELECT MAX(version) AS version FROM schema_migrations")?.version ?? null;
  const counts = {};
  for (const table of ["scopes", "events", "facts", "episodes", "links"]) {
    counts[table] = get(db, `SELECT COUNT(*) AS n FROM ${table}`)?.n ?? null;
  }

  const latest = {
    event: get(db, "SELECT MAX(occurred_at) AS at FROM events")?.at ?? null,
    fact: get(db, "SELECT MAX(recorded_at) AS at FROM facts")?.at ?? null,
    episode: get(db, "SELECT MAX(ended_at) AS at FROM episodes")?.at ?? null,
  };

  db.close();
  return { file, error: null, schemaVersion, counts, latest };
}

/**
 * Count Codex PostToolUse records for a given MCP tool prefix.
 *
 * OpenCode does not expose an equivalent local call log here, so this only
 * describes Codex usage. It never treats absence as proof of non-use.
 *
 * @param {string} filePath
 * @param {string} prefix
 * @returns {object}
 */
function measureCodexToolCalls(filePath, prefix) {
  const file = inspectFile(filePath);
  const { records, invalidLines, error } = readJsonl(filePath);
  const calls = records.filter((record) => typeof record.tool_name === "string" && record.tool_name.startsWith(prefix));
  const byTool = {};
  for (const call of calls) {
    byTool[call.tool_name] = (byTool[call.tool_name] ?? 0) + 1;
  }

  return {
    file,
    error,
    invalidLines,
    prefix,
    calls: calls.length,
    byTool,
    lastCallAt: calls.length ? calls[calls.length - 1].logged_at ?? null : null,
  };
}

/**
 * Resolve default paths without baking this machine's layout into the script.
 *
 * @returns {Record<string, string>}
 */
function defaults() {
  const home = os.homedir();
  const configPath = process.env.MEMORYKIT_CONFIG || path.join(home, ".memorykit", "config.json");
  let configuredDb = null;
  try {
    configuredDb = JSON.parse(fs.readFileSync(configPath, "utf8")).db ?? null;
  } catch {
    configuredDb = null;
  }

  return {
    "mcp-memory": path.join(home, "memory.jsonl"),
    "magic-db": path.join(home, ".local", "share", "cortexkit", "magic-context", "context.db"),
    "memorykit-db": process.env.MEMORYKIT_DB || configuredDb || path.join(home, ".memorykit", "memory.db"),
    "codex-runlog": path.join(home, ".codex", "runlog", "events.jsonl"),
  };
}

/**
 * Render a compact human-readable report.
 *
 * @param {object} report
 * @returns {string}
 */
function renderText(report) {
  const lines = [];
  const mcp = report.mcpMemory;
  lines.push("MCP memory");
  lines.push(`  file: ${mcp.file.path}${mcp.file.exists ? "" : " (missing)"}`);
  if (mcp.file.exists) {
    lines.push(`  bytes: ${mcp.file.bytes} · modified: ${mcp.file.modifiedAt}`);
    lines.push(`  entities: ${mcp.entities} · relations: ${mcp.relations} · observations: ${mcp.observations}`);
  }
  if (report.codexMcpMemory) {
    lines.push(
      `  Codex calls: ${report.codexMcpMemory.calls} · last: ${report.codexMcpMemory.lastCallAt ?? "—"}`,
    );
  }

  const magic = report.magicContext;
  lines.push("Magic Context");
  lines.push(`  db: ${magic.file.path}${magic.file.exists ? "" : " (missing)"}`);
  if (!magic.error) {
    lines.push(`  memories: ${magic.total} · embeddings: ${magic.embeddings}`);
    lines.push(
      `  status: ${magic.byStatus.map((row) => `${row.status} ${row.n}`).join(" · ") || "—"}`,
    );
    lines.push(
      `  24h: created ${magic.windows[0].created} · updated ${magic.windows[0].updated} · mutations ${magic.windows[0].mutations}`,
    );
    lines.push(`  last created: ${magic.lastCreatedAt ?? "—"}`);
  } else {
    lines.push(`  ${magic.error}`);
  }

  const memorykit = report.memoryKit;
  lines.push("MemoryKit");
  lines.push(`  db: ${memorykit.file.path}${memorykit.file.exists ? "" : " (missing)"}`);
  if (!memorykit.error) {
    lines.push(`  schema: ${memorykit.schemaVersion}`);
    lines.push(
      `  scopes: ${memorykit.counts.scopes} · events: ${memorykit.counts.events} · facts: ${memorykit.counts.facts} · episodes: ${memorykit.counts.episodes} · links: ${memorykit.counts.links}`,
    );
    lines.push(`  latest event: ${memorykit.latest.event ?? "—"}`);
  } else {
    lines.push(`  ${memorykit.error}`);
  }

  lines.push(`measured at: ${report.measuredAt}`);
  return lines.join("\n");
}

const args = parseArgs(process.argv.slice(2));
const resolved = defaults();
for (const key of Object.keys(resolved)) {
  if (typeof args[key] === "string") resolved[key] = args[key];
}

const now = Date.now();
const report = {
  measuredAt: new Date(now).toISOString(),
  mcpMemory: measureMcpMemory(resolved["mcp-memory"]),
  codexMcpMemory: measureCodexToolCalls(resolved["codex-runlog"], "mcp__memory__"),
  magicContext: measureMagicContext(resolved["magic-db"], now),
  memoryKit: measureMemoryKit(resolved["memorykit-db"]),
};

if (args.json) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  process.stdout.write(`${renderText(report)}\n`);
}
