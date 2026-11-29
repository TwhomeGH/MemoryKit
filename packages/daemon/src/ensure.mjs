import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { connectDaemon } from "./client.mjs";
import { DaemonUnavailableError } from "./errors.mjs";

const DAEMON_CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url));

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 連上 daemon；不存在時可選擇啟動一個 detached daemon。
 *
 * 多個 client 同時呼叫時會各自 spawn，singleton 只會讓一個成功，
 * 其餘在重試時連上既有 daemon。
 *
 * @param {{
 *   dbPath: string,
 *   timeoutMs?: number,
 *   pollMs?: number,
 *   autoStart?: boolean,
 * }} input
 */
export async function ensureDaemon({
  dbPath,
  timeoutMs = 8000,
  pollMs = 100,
  autoStart = true,
}) {
  try {
    return await connectDaemon({ dbPath, timeoutMs: 1000 });
  } catch (firstError) {
    if (!autoStart) throw firstError;

    const child = spawn(
      process.execPath,
      [DAEMON_CLI, "start", "--db", dbPath],
      {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      },
    );
    child.unref();

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await delay(pollMs);
      try {
        return await connectDaemon({ dbPath, timeoutMs: 500 });
      } catch {
        // daemon 還在啟動。
      }
    }
    throw new DaemonUnavailableError(
      dbPath,
      new Error(`daemon did not start within ${timeoutMs}ms`),
    );
  }
}
