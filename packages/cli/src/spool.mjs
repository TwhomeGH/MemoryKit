import { ensureDaemon } from "@memorykit/daemon";

/**
 * @param {{ action: string, dbPath: string }} input
 */
export async function runSpoolCommand({ action, dbPath }) {
  if (!["list", "replay"].includes(action)) {
    throw new Error(`unknown spool action: ${action}`);
  }
  const client = await ensureDaemon({
    dbPath,
    autoStart: process.env.MEMORYKIT_DAEMON_AUTOSTART !== "0",
  });
  try {
    const response = await client.spool(action);
    return response.result;
  } finally {
    client.close();
  }
}

/** @param {unknown} result */
export function formatSpool(result) {
  if (Array.isArray(result)) {
    if (result.length === 0) return "spool: empty\n";
    return result
      .map(
        (entry) =>
          `${entry.createdAt ?? "?"} ${entry.op ?? "invalid"} ${entry.opId ?? ""} ${entry.file ?? ""}${entry.invalid ? " INVALID" : ""}\n`,
      )
      .join("");
  }
  return `spool replay: replayed ${result.replayed}, failed ${result.failed}\n`;
}
