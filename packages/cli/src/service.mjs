import { connectDaemon, ensureDaemon } from "@memorykit/daemon";
import { readServiceState, setServicePaused } from "@memorykit/core";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 等 daemon process 真正結束。
 * shutdown ack 或 endpoint 關閉都不代表 process 已釋放檔案 handle；
 * Windows 上若立刻刪除 DB 目錄會得到 EPERM。
 *
 * @param {number | undefined} pid
 * @param {number} [timeoutMs]
 */
async function waitForProcessExit(pid, timeoutMs = 10_000) {
  if (!pid) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return;
      throw error;
    }
    await sleep(50);
  }
}

/**
 * @param {string} dbPath
 * @returns {Promise<Record<string, unknown> | null>}
 */
async function daemonStatus(dbPath) {
  try {
    const client = await connectDaemon({ dbPath, timeoutMs: 1000 });
    try {
      const response = await client.status();
      return response.result.daemon;
    } finally {
      client.close();
    }
  } catch {
    return null;
  }
}

/**
 * @param {{ action: string, dbPath: string, reason?: string }} input
 */
export async function runServiceCommand({ action, dbPath, reason = "user" }) {
  if (action === "start" || action === "restart") {
    if (action === "restart") {
      await runServiceCommand({ action: "stop", dbPath, reason });
    }
    const client = await ensureDaemon({ dbPath, autoStart: true });
    try {
      const response = await client.status();
      setServicePaused(dbPath, { paused: false, by: "cli" });
      return {
        action,
        paused: false,
        daemon: response.result.daemon,
        queue: response.result.queue,
      };
    } finally {
      client.close();
    }
  }

  if (action === "stop") {
    // 先標記暫停，讓新的 MCP write 立刻 fail closed，再排空 daemon。
    const before = await daemonStatus(dbPath);
    const daemonPid = before?.pid;
    setServicePaused(dbPath, { paused: true, reason, by: "cli" });
    try {
      const client = await connectDaemon({ dbPath, timeoutMs: 1000 });
      await client.shutdown();
      client.close();
      // shutdown 的 ack 先送出，daemon 才完成 HTTP／socket 關閉；這裡等到它真的不在。
      for (let attempt = 0; attempt < 60; attempt += 1) {
        if ((await daemonStatus(dbPath)) === null) break;
        await sleep(50);
      }
      await waitForProcessExit(daemonPid);
    } catch {
      // daemon 不在時仍算已暫停。
    }
    return { action: "stop", paused: true, reason, daemon: null };
  }

  if (action === "status") {
    const state = readServiceState(dbPath);
    return {
      action: "status",
      paused: state?.paused === true,
      state,
      daemon: await daemonStatus(dbPath),
    };
  }

  throw new Error(`unknown service action: ${action}`);
}

/** @param {Awaited<ReturnType<typeof runServiceCommand>>} result */
export function formatService(result) {
  if (result.action === "stop") {
    return `service: paused (${result.reason})\ndaemon: stopped\n`;
  }
  if (result.action === "status") {
    const daemon = result.daemon
      ? `running (pid ${result.daemon.pid}, uptime ${result.daemon.uptimeMs}ms)`
      : "stopped";
    return `service: ${result.paused ? "paused" : "running"}\ndaemon: ${daemon}\n`;
  }
  const daemon = result.daemon
    ? `running (pid ${result.daemon.pid})`
    : "unknown";
  return `service: running\ndaemon: ${daemon}\n`;
}
