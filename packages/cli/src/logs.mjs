import { hostLogStats, readHostLogs } from "@memorykit/core";
import { readLogEntries, logStats } from "@memorykit/daemon";

/**
 * @param {{
 *   dbPath: string,
 *   errorsOnly?: boolean,
 *   limit?: number,
 *   json?: boolean,
 *   source?: "all" | "daemon" | "host",
 * }} input
 */
export function runLogsCommand({
  dbPath,
  errorsOnly = false,
  limit = 50,
  json = false,
  source = "all",
}) {
  const options = { errorsOnly, limit };
  const entries = [
    ...(source === "host" ? [] : readLogEntries(dbPath, options)),
    ...(source === "daemon" ? [] : readHostLogs(dbPath, options)),
  ]
    .sort((a, b) => String(b.ts).localeCompare(String(a.ts)))
    .slice(0, limit);

  if (json) {
    return `${JSON.stringify(entries, null, 2)}\n`;
  }
  const daemonStats = source === "host" ? null : logStats(dbPath);
  const hostStats = source === "daemon" ? null : hostLogStats(dbPath);
  const statsLine = [
    daemonStats ? `daemon ${daemonStats.files} files/${daemonStats.bytes} B` : null,
    hostStats ? `host ${hostStats.files} files/${hostStats.bytes} B` : null,
  ]
    .filter(Boolean)
    .join(", ");
  const header = `# MemoryKit logs (${entries.length}${errorsOnly ? " errors" : ""}, ${statsLine})\n`;
  if (entries.length === 0) {
    return `${header}no entries\n`;
  }
  const lines = entries.map((entry) => {
    const fields = Object.entries(entry)
      .filter(([key]) => !["ts", "level", "code", "component", "pid", "instanceId", "message"].includes(key))
      .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
      .join(" ");
    return `${entry.ts} ${String(entry.level).toUpperCase()} ${entry.component ?? ""} ${entry.code} ${entry.message}${fields ? ` ${fields}` : ""}`;
  });
  return `${header}${lines.join("\n")}\n`;
}
