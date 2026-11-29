import { readLogEntries, logStats } from "@memorykit/daemon";

/**
 * @param {{
 *   dbPath: string,
 *   errorsOnly?: boolean,
 *   limit?: number,
 *   json?: boolean,
 * }} input
 */
export function runLogsCommand({
  dbPath,
  errorsOnly = false,
  limit = 50,
  json = false,
}) {
  const entries = readLogEntries(dbPath, { errorsOnly, limit });
  if (json) {
    return `${JSON.stringify(entries, null, 2)}\n`;
  }
  const stats = logStats(dbPath);
  const header = `# MemoryKit logs (${entries.length}${errorsOnly ? " errors" : ""}, ${stats.files} files, ${stats.bytes} bytes)\n`;
  if (entries.length === 0) {
    return `${header}no entries\n`;
  }
  const lines = entries.map((entry) => {
    const fields = Object.entries(entry)
      .filter(([key]) => !["ts", "level", "code", "component", "pid", "instanceId", "message"].includes(key))
      .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
      .join(" ");
    return `${entry.ts} ${String(entry.level).toUpperCase()} ${entry.code} ${entry.message}${fields ? ` ${fields}` : ""}`;
  });
  return `${header}${lines.join("\n")}\n`;
}
