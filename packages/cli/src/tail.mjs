import { MemoryStore } from "@memorykit/core";
import { connectDaemon } from "@memorykit/daemon";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** @param {unknown} value @param {number} [limit] */
function preview(value, limit = 160) {
  let text;
  if (typeof value === "string") {
    text = value;
  } else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  }
  text = text.replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

/** @param {{ kind: string, source: string | null, id: string, occurredAt: string, payload: unknown }} event */
function formatEvent(event) {
  const source = event.source ? ` source=${event.source}` : "";
  return `${event.occurredAt} ${event.kind}${source} ${preview(event.payload)}\n`;
}

/** @param {Record<string, unknown>} task */
function formatTask(task) {
  return `${task.submittedAt} ${task.state} ${task.operation} op=${task.opId} ${task.preview ?? ""}\n`;
}

/**
 * 輪詢事件（預設）或 daemon pending tasks。
 *
 * 這是 polling tail，不是 SSE；`--count` 可讓腳本只取一份快照。
 *
 * @param {{
 *   dbPath: string,
 *   scope: string,
 *   kind?: string | null,
 *   limit?: number,
 *   intervalMs?: number,
 *   count?: number,
 *   json?: boolean,
 *   tasks?: boolean,
 * }} input
 */
export async function runTail({
  dbPath,
  scope,
  kind = null,
  limit = 10,
  intervalMs = 1000,
  count = Infinity,
  json = false,
  tasks = false,
}) {
  const store = new MemoryStore({ path: dbPath, readOnly: true });
  let client = null;
  const seenEvents = new Set();
  const taskStates = new Map();

  try {
    if (tasks) {
      client = await connectDaemon({ dbPath, timeoutMs: 1000 });
    }

    if (!json) {
      process.stdout.write(
        `# MemoryKit tail scope=${scope}${kind ? ` kind=${kind}` : ""}${tasks ? " (events + tasks)" : ""}\n`,
      );
    }

    let stopped = false;
    const onSignal = () => {
      stopped = true;
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);

    let ticks = 0;
    try {
      while (!stopped && ticks < count) {
        const initial = ticks === 0;
        const rows = store
          .listEvents({
            scope,
            kind,
            limit: Math.max(limit, 50),
          })
          .reverse();
        const initialIds = initial
          ? new Set(rows.slice(-limit).map((event) => event.id))
          : null;

        for (const event of rows) {
          if (seenEvents.has(event.id)) continue;
          seenEvents.add(event.id);
          if (initialIds !== null && !initialIds.has(event.id)) continue;
          if (json) {
            process.stdout.write(
              `${JSON.stringify({ type: "event", ...event })}\n`,
            );
          } else {
            process.stdout.write(formatEvent(event));
          }
        }

        if (tasks) {
          const response = await client.pending(scope);
          for (const task of response.result) {
            const previous = taskStates.get(task.opId);
            if (previous === task.state) continue;
            taskStates.set(task.opId, task.state);
            if (json) {
              process.stdout.write(`${JSON.stringify({ type: "task", ...task })}\n`);
            } else {
              process.stdout.write(formatTask(task));
            }
          }
        }

        ticks += 1;
        if (ticks < count && !stopped) {
          await sleep(intervalMs);
        }
      }
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
  } finally {
    client?.close();
    store.close();
  }
}
