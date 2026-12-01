import { existsSync, statSync } from "node:fs";

import {
  MemoryStore,
  isServicePaused,
  readServiceState,
} from "@memorykit/core";
import { connectDaemon } from "@memorykit/daemon";

function dbBytes(dbPath) {
  try {
    return statSync(dbPath).size;
  } catch {
    return null;
  }
}

function addScopeInfo(snapshot, scope) {
  const scopes = Array.isArray(snapshot.scopes) ? snapshot.scopes : [];
  return {
    ...snapshot,
    projectScope: scope,
    scopeExists: scopes.some((entry) => entry.id === scope),
  };
}

/**
 * 取得一份可顯示的狀態；daemon 可用時優先使用 live snapshot。
 *
 * @param {{ dbPath: string, scope: string }} input
 */
export async function collectStatus({ dbPath, scope }) {
  try {
    const client = await connectDaemon({ dbPath, timeoutMs: 500 });
    try {
      const response = await client.status();
      return addScopeInfo(
        {
          ...response.result,
          source: "daemon",
          paused: isServicePaused(dbPath),
          schemaVersion: response.result.db.schemaVersion,
          db: {
            ...response.result.db,
            path: dbPath,
            bytes: dbBytes(dbPath),
          },
        },
        scope,
      );
    } finally {
      client.close();
    }
  } catch {
    if (!existsSync(dbPath)) {
      return addScopeInfo(
        {
          apiVersion: 1,
          generatedAt: new Date().toISOString(),
          source: "db",
          degraded: true,
          paused: isServicePaused(dbPath),
          db: {
            path: dbPath,
            schemaVersion: null,
            bytes: 0,
            wal: true,
          },
          stats: { scopes: 0, events: 0, facts: 0, episodes: 0, links: 0 },
          scopes: [],
          scopesTruncated: false,
          intents: [],
          warnings: [
            {
              code: "DB_MISSING",
              severity: "warning",
              message: "database not found; no data has been written yet",
            },
          ],
          daemon: null,
          queue: null,
          spool: null,
          commit: null,
          writes: null,
          schemaVersion: null,
        },
        scope,
      );
    }
    const store = new MemoryStore({ path: dbPath, readOnly: true });
    try {
      const snapshot = store.statusSnapshot();
      return addScopeInfo(
        {
          ...snapshot,
          source: "db",
          degraded: true,
          paused: isServicePaused(dbPath),
          schemaVersion: snapshot.db.schemaVersion,
          db: {
            ...snapshot.db,
            path: dbPath,
            bytes: dbBytes(dbPath),
            wal: true,
          },
          daemon: null,
          queue: null,
          spool: null,
          commit: null,
          writes: null,
          warnings: [
            ...snapshot.warnings,
            {
              code: "DAEMON_UNAVAILABLE",
              severity: "info",
              message: "live queue metrics unavailable; showing DB snapshot",
            },
          ],
        },
        scope,
      );
    } finally {
      store.close();
    }
  }
}

function formatDuration(ms) {
  if (!Number.isFinite(ms)) return "unknown";
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

function formatMs(value) {
  if (!Number.isFinite(value)) return "—";
  if (value < 1000) return `${value}ms`;
  return `${(value / 1000).toFixed(1)}s`;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "unknown";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** @param {Awaited<ReturnType<typeof collectStatus>>} snapshot */
export function formatStatusSnapshot(snapshot) {
  const daemon = snapshot.daemon
    ? `pid ${snapshot.daemon.pid} healthy=${snapshot.daemon.healthy} uptime=${formatDuration(snapshot.daemon.uptimeMs)}`
    : "not running";
  const queue = snapshot.queue
    ? `depth ${snapshot.queue.depth}/${snapshot.queue.limit}, committed ${snapshot.queue.committed}, failed ${snapshot.queue.failed}`
    : "unavailable";
  const writes = snapshot.writes
    ? `total ${snapshot.writes.total}, busy ${snapshot.writes.busy}, failed ${snapshot.writes.failed}`
    : "unavailable";
  const spool = snapshot.spool
    ? `${formatBytes(snapshot.spool.bytes)} / ${formatBytes(snapshot.spool.limit)}, files ${snapshot.spool.files}, dead ${snapshot.spool.deadLetters}`
    : "unavailable";
  const logs = snapshot.logs
    ? `${formatBytes(snapshot.logs.bytes)}, ${snapshot.logs.files} files`
    : "unavailable";
  const metrics = snapshot.metrics;
  const writeLatency = metrics?.writes?.execution;
  const readLatency = metrics?.reads?.latency;
  const metricsLine = metrics
    ? `write p50 ${formatMs(writeLatency?.p50Ms)} / p95 ${formatMs(writeLatency?.p95Ms)} (${metrics.writes.completed} ok, ${metrics.writes.failed} fail) · read p50 ${formatMs(readLatency?.p50Ms)} / p95 ${formatMs(readLatency?.p95Ms)} · spilled ${metrics.spool.spilled}, dead ${metrics.spool.deadLetters}`
    : "unavailable";
  const service = readServiceState(snapshot.db.path);
  const lines = [
    `MemoryKit status · ${snapshot.generatedAt ?? new Date().toISOString()}`,
    `source: ${snapshot.source}${snapshot.degraded ? " (degraded)" : ""}`,
    `service: ${snapshot.paused ? `paused (${service?.reason ?? "no reason"})` : "running"}`,
    `daemon: ${daemon}`,
    `db: ${snapshot.db.path} · schema ${snapshot.db.schemaVersion ?? "?"} · ${snapshot.db.bytes === null ? "size unknown" : `${(snapshot.db.bytes / 1024 / 1024).toFixed(2)} MB`}`,
    `queue: ${queue}`,
    `writes: ${writes}`,
    `metrics: ${metricsLine}`,
    `spool: ${spool}`,
    `logs: ${logs}`,
    `data: ${snapshot.stats.scopes} scopes · ${snapshot.stats.events} events · ${snapshot.stats.facts} facts · ${snapshot.stats.episodes} episodes · ${snapshot.stats.appliedOps ?? 0} applied ops`,
    `scope: ${snapshot.projectScope}${snapshot.scopeExists ? "" : " (empty)"}`,
  ];
  if (snapshot.warnings?.length) {
    lines.push(
      ...snapshot.warnings.map(
        (warning) => `warning: ${warning.code} — ${warning.message}`,
      ),
    );
  }
  return `${lines.join("\n")}\n`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @param {{
 *   dbPath: string,
 *   scope: string,
 *   intervalMs?: number,
 *   count?: number,
 *   json?: boolean,
 * }} input
 */
export async function watchStatus({
  dbPath,
  scope,
  intervalMs = 2000,
  count = Infinity,
  json = false,
}) {
  let stopped = false;
  const onSignal = () => {
    stopped = true;
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  let ticks = 0;
  try {
    while (!stopped && ticks < count) {
      const snapshot = await collectStatus({ dbPath, scope });
      process.stdout.write(
        json
          ? `${JSON.stringify(snapshot)}\n`
          : formatStatusSnapshot(snapshot),
      );
      ticks += 1;
      if (ticks < count && !stopped) {
        await sleep(intervalMs);
      }
    }
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}
