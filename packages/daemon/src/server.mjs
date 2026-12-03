import { chmodSync, existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { randomUUID } from "node:crypto";

import { MemoryStore, writeMemoryKitConfig } from "@memorykit/core";

import {
  daemonEndpoint,
  daemonStatePath,
  ensureEndpointDirectory,
} from "./endpoint.mjs";
import {
  DaemonAlreadyRunningError,
  UnknownOperationError,
} from "./errors.mjs";
import { WriteQueue } from "./queue.mjs";
import { createSpool } from "./spool.mjs";
import { createMetrics } from "./metrics.mjs";
import { createLogger, logStats } from "./log.mjs";
import { startHttpStatus } from "./http-status.mjs";

const SERVER_VERSION = "0.1.0";
const DEFAULT_SPOOL_LIMIT_BYTES = 64 * 1024 * 1024;

/** @param {string | undefined} address */
function isLoopbackAddress(address) {
  return (
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "::ffff:127.0.0.1"
  );
}

function encodeMemoryCursor(value) {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeMemoryCursor(value) {
  if (!value) return null;
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    throw new Error("invalid cursor");
  }
  if (
    !parsed ||
    typeof parsed.at !== "string" ||
    typeof parsed.id !== "string"
  ) {
    throw new Error("invalid cursor");
  }
  return parsed;
}

/** @param {net.Socket} socket @param {Record<string, unknown>} value */
function writeLine(socket, value) {
  if (!socket.destroyed) {
    socket.write(`${JSON.stringify(value)}\n`);
  }
}

/** @param {unknown} error */
function errorPayload(error) {
  return {
    code: error?.code ?? "DAEMON_ERROR",
    message: error instanceof Error ? error.message : String(error),
    ...(error?.retryAfterMs ? { retryAfterMs: error.retryAfterMs } : {}),
  };
}

/**
 * 探測既有 daemon。只建立連線就關閉，不送 request。
 *
 * @param {string} endpoint
 * @param {number} [timeoutMs]
 */
export function probeDaemon(endpoint, timeoutMs = 250) {
  return new Promise((resolve) => {
    const socket = net.connect(endpoint);
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
  });
}

/**
 * @param {{
 *   dbPath: string,
 *   queueLimit?: number,
 *   version?: string,
 * }} input
 */
export async function startDaemon({
  dbPath,
  queueLimit = 1000,
  spoolLimitBytes = DEFAULT_SPOOL_LIMIT_BYTES,
  httpHost = "127.0.0.1",
  httpPort = 0,
  httpEnabled = true,
  httpLocalTrust = true,
  httpTrustProxy = false,
  version = SERVER_VERSION,
}) {
  if (!Number.isInteger(queueLimit) || queueLimit < 1 || queueLimit > 100_000) {
    throw new Error("queueLimit must be an integer between 1 and 100000");
  }
  if (
    !Number.isInteger(spoolLimitBytes) ||
    spoolLimitBytes < 1024 ||
    spoolLimitBytes > 10 * 1024 * 1024 * 1024
  ) {
    throw new Error("spoolLimitBytes must be between 1024 and 10 GiB");
  }
  const endpoint = daemonEndpoint(dbPath);
  ensureEndpointDirectory(dbPath);

  if (await probeDaemon(endpoint)) {
    throw new DaemonAlreadyRunningError(endpoint);
  }
  if (process.platform !== "win32" && existsSync(endpoint)) {
    try {
      unlinkSync(endpoint);
    } catch {
      // listen 會給出更明確的錯誤。
    }
  }

  const store = new MemoryStore({ path: dbPath });
  const startedAt = new Date().toISOString();
  const instanceId = `daemon_${randomUUID()}`;
  const logger = createLogger({ dbPath, instanceId });
  logger.info("daemon.start", "MemoryKit daemon started", { endpoint });

  const createDashboardPairingCode = ({
    ttlMinutes = 10,
    label = null,
    replacesDeviceId = null,
  } = {}) =>
    store.createDashboardPairingCode({ ttlMinutes, label, replacesDeviceId });
  const listDashboardDevices = () => store.listDashboardDevices();
  const listDashboardAudit = (limit) => store.listDashboardAudit({ limit });
  const revokeDashboardDevice = (id) => {
    const result = store.revokeDashboardDevice(id);
    void httpStatus?.closeDeviceSessions?.(id);
    return result;
  };
  const revokeAllDashboardDevices = () => {
    const result = store.revokeAllDashboardDevices();
    void httpStatus?.closeDeviceSessions?.(null);
    return result;
  };

  /** @param {string} op @param {Record<string, unknown>} payload @param {string | null} opId */
  const dispatchWrite = (op, payload, opId = null) => {
    switch (op) {
      case "event.append":
        return store.appendEvent({ ...payload, opId });
      case "fact.write":
        return store.writeFact({ ...payload, opId });
      case "fact.supersede": {
        const current = store.getFact(String(payload.id ?? ""));
        if (!current) {
          throw new Error(`fact not found: ${payload.id ?? ""}`);
        }
        return store.writeFact({
          scope: current.scope,
          subject: current.subject,
          predicate: current.predicate,
          value: payload.value,
          sourceEventId: payload.sourceEventId ?? null,
          confidence: payload.confidence ?? current.confidence,
          validFrom: payload.validFrom,
          visibility: payload.visibility ?? current.visibility,
          supersedes: current.id,
          opId,
        });
      }
      case "episode.create":
        return store.createEpisode({ ...payload, opId });
      case "episode.link_events":
        return store.linkEpisodeEvents({ ...payload, opId });
      case "episode.append":
        return store.appendEpisode({ ...payload, opId });
      case "session.auto_consolidate":
        return store.autoConsolidateSession({
          scope: payload.scope,
          sessionId: payload.sessionId,
          source: payload.source ?? "codex-hook",
          opId,
        });
      case "episode.merge":
        return store.mergeEpisodes({ ...payload, dryRun: false, opId });
      case "episode.repair_windows":
        return store.repairEpisodeWindows({
          scope: payload.scope ?? null,
          dryRun: false,
          opId,
        });
      case "link.create":
        return store.link({ ...payload, opId });
      case "dashboard.pairing.create":
        return createDashboardPairingCode({
          ttlMinutes: payload.ttlMinutes,
          label: payload.label ?? null,
          replacesDeviceId: payload.replacesDeviceId ?? null,
        });
      case "dashboard.device.revoke":
        return revokeDashboardDevice(String(payload.id ?? ""));
      case "dashboard.devices.revoke_all":
        return revokeAllDashboardDevices();
      case "applied_ops.prune":
        return store.pruneAppliedOps({
          before: payload.before,
          protectOpIds: payload.protectOpIds ?? [],
          dryRun: payload.dryRun !== false,
          limit: payload.limit ?? 1000,
        });
      default:
        throw new UnknownOperationError(op);
    }
  };

  const metrics = createMetrics();
  const queue = new WriteQueue({
    limit: queueLimit,
    dispatch: dispatchWrite,
    metrics,
  });
  const spool = createSpool(dbPath, {
    limitBytes: spoolLimitBytes,
    onDeadLetter: (error) => metrics.recordDeadLetter(error),
  });
  let httpStatus = null;
  let httpOptions = null;
  let dashboardAuth = null;
  let lastSettingsError = null;

  const rebindDashboardHttp = async ({ host, port }) => {
    const previous = httpOptions ? { ...httpOptions } : null;
    const previousStatus = httpStatus;
    if (previousStatus) await previousStatus.close();
    const candidate = { ...(previous ?? {}), host, port };
    try {
      httpStatus = await startHttpStatus(candidate);
      httpOptions = candidate;
      return httpStatus;
    } catch (error) {
      if (previous) {
        const fallback = { ...previous };
        try {
          httpStatus = await startHttpStatus(fallback);
          httpOptions = fallback;
        } catch {
          httpStatus = null;
          httpOptions = null;
        }
      }
      throw error;
    }
  };

  const applyDashboardSettings = (patch) => {
    const current = {
      host: httpStatus?.host ?? httpOptions?.host ?? httpHost,
      port: httpStatus?.port ?? httpOptions?.port ?? httpPort,
    };
    const host =
      typeof patch.host === "string" && patch.host.trim() !== ""
        ? patch.host.trim()
        : current.host;
    const port = Number(patch.port ?? current.port);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new Error("dashboard port must be 1-65535");
    }
    const localTrust =
      patch.localTrust ?? dashboardAuth?.localTrust ?? httpLocalTrust;
    const trustProxy =
      patch.trustProxy ?? dashboardAuth?.trustProxy ?? httpTrustProxy;
    const activeDevices = store
      .listDashboardDevices()
      .filter((device) => !device.revokedAt);
    if (localTrust === false && activeDevices.length === 0) {
      throw new Error(
        "pair at least one device before disabling localhost trust",
      );
    }
    const next = { host, port, localTrust, trustProxy };
    const needsRebind = host !== current.host || port !== current.port;
    lastSettingsError = null;
    if (!needsRebind) {
      if (dashboardAuth) {
        dashboardAuth.localTrust = localTrust;
        dashboardAuth.trustProxy = trustProxy;
      }
      try {
        writeMemoryKitConfig({ dashboard: next });
        return { status: "applied", settings: next };
      } catch (error) {
        lastSettingsError = error.message;
        throw error;
      }
    }
    setTimeout(() => {
      void (async () => {
        try {
          await rebindDashboardHttp({ host, port });
          if (dashboardAuth) {
            dashboardAuth.localTrust = localTrust;
            dashboardAuth.trustProxy = trustProxy;
          }
          writeMemoryKitConfig({ dashboard: next });
          logger.info("http.rebind", "dashboard HTTP rebound", { host, port });
        } catch (error) {
          lastSettingsError = error.message;
          logger.warn("http.rebind_failed", error.message, { host, port });
        }
      })();
    }, 100);
    return { status: "applying", settings: next };
  };

  const buildStatus = () => {
    const snapshot = store.statusSnapshot();
    let dbBytes = null;
    try {
      dbBytes = statSync(dbPath).size;
    } catch {
      // DB 剛建立或暫時不可讀時仍回傳 snapshot。
    }
    return {
      ...snapshot,
      source: "daemon",
      degraded: false,
      db: {
        ...snapshot.db,
        path: dbPath,
        bytes: dbBytes,
        wal: true,
      },
      daemon: {
        version,
        startedAt,
        uptimeMs: Date.now() - Date.parse(startedAt),
        pid: process.pid,
        healthy: true,
        instanceId,
      },
      queue: queue.stats(),
      metrics: metrics.snapshot(),
      spool: {
        ...spool.stats(),
        limit: spoolLimitBytes,
      },
      commit: {
        seq: queue.commitSeq,
        lastCommitAt: queue.lastCommitAt,
        instanceId,
        retained: queue.history.length,
      },
      writes: {
        total: queue.submitted,
        committed: queue.committed,
        failed: queue.failed,
        busy: 0,
        p50Ms: null,
        p95Ms: null,
        perMinute: null,
      },
      logs: logStats(dbPath),
      http: httpStatus
        ? {
            enabled: true,
            host: httpStatus.host,
            port: httpStatus.port,
            url: httpStatus.url,
          }
        : {
            enabled: false,
            host: httpHost,
            port: httpPort,
          },
    };
  };

  const projectPendingFact = (task) => {
    const payload = task.payload ?? {};
    if (task.operation === "fact.supersede") {
      const existing = payload.id ? store.getFact(String(payload.id)) : null;
      if (!existing) return null;
      return {
        ...existing,
        value: payload.value,
        confidence: payload.confidence ?? existing.confidence,
        pending: true,
        state: task.state,
        opId: task.opId,
        submitSeq: task.submitSeq,
      };
    }
    if (typeof payload.scope !== "string" || typeof payload.subject !== "string" || typeof payload.predicate !== "string") {
      return null;
    }
    return {
      id: `pending:${task.opId}`,
      scope: payload.scope,
      subject: payload.subject,
      predicate: payload.predicate,
      value: payload.value,
      sourceEventId: payload.sourceEventId ?? null,
      confidence: payload.confidence ?? 1,
      validFrom: payload.validFrom ?? task.submittedAt,
      recordedAt: task.submittedAt,
      supersededBy: null,
      supersededAt: null,
      visibility: payload.visibility ?? "private",
      pending: true,
      state: task.state,
      opId: task.opId,
      submitSeq: task.submitSeq,
    };
  };

  const pendingFactsFor = (scope) =>
    queue
      .pendingFactWrites(scope)
      .map(projectPendingFact)
      .filter(Boolean);

  /** @param {string} op @param {Record<string, unknown>} payload */
  const dispatchReadImpl = async (op, payload) => {
    switch (op) {
      case "status":
        return buildStatus();
      case "pending":
        return queue.pending(
          typeof payload.scope === "string" ? payload.scope : null,
        );
      case "recall": {
        const hasBarrier =
          payload.minCommitSeq !== undefined && payload.minCommitSeq !== null;
        if (payload.includePending !== true && !hasBarrier) {
          return store.recall(payload);
        }
        const barrier = await queue.waitForCommitSeq(
          hasBarrier ? payload.minCommitSeq : queue.commitSeq,
          hasBarrier ? 5000 : 0,
        );
        const committed = store.recall(payload);
        const pending =
          payload.includePending === true && typeof payload.scope === "string"
            ? pendingFactsFor(payload.scope)
            : [];
        const limit = Number.isInteger(payload.limit) && payload.limit > 0
          ? Math.min(payload.limit, 100)
          : 20;
        return {
          facts: [...pending, ...committed].slice(0, limit),
          pending: pending.length,
          barrier,
          commit: {
            seq: queue.commitSeq,
            lastCommitAt: queue.lastCommitAt,
            instanceId,
          },
        };
      }
      case "fact.get":
        return store.getFact(String(payload.id ?? ""));
      case "search":
        return store.searchMemory(payload);
      case "related":
        return store.getRelated(payload);
      case "journal":
        return store.renderJournal(payload);
      case "journal.today":
        return store.journalToday(payload);
      case "projects":
        return store.listScopes();
      case "rollup":
        return store.buildProjectRollup(payload);
      case "digest":
        return store.buildProjectDigest(payload);
      case "audit":
        return store.auditMemory();
      case "session.draft":
        return store.buildSessionDraft(payload);
      case "session.latest":
        return store.getLatestSession(payload);
      case "session.episode":
        return store.getEpisodeBySession(payload);
      case "session.latest_unconsolidated":
        return store.getLatestUnconsolidatedSession(payload);
      case "dashboard.devices.list":
        return store.listDashboardDevices();
      case "dashboard.audit.list":
        return store.listDashboardAudit({
          limit: Number(payload.limit ?? 50),
        });
      default:
        throw new UnknownOperationError(op);
    }
  };

  const dispatchRead = async (op, payload) => {
    const startedAt = Date.now();
    try {
      const result = await dispatchReadImpl(op, payload);
      metrics.recordRead({
        operation: op,
        durationMs: Date.now() - startedAt,
        success: true,
      });
      return result;
    } catch (error) {
      metrics.recordRead({
        operation: op,
        durationMs: Date.now() - startedAt,
        success: false,
        error,
      });
      throw error;
    }
  };

  const sockets = new Set();
  let closing = false;
  let replaying = false;

  const replaySpool = async () => {
    if (replaying) {
      throw new Error("spool replay already running");
    }
    replaying = true;
    try {
      const result = await spool.replayAll({
        enqueue: async (op, payload, entry) => {
          for (;;) {
            try {
              const { promise } = queue.enqueue({
                op,
                payload,
                client: entry.client ?? null,
                opId: entry.opId ?? null,
              });
              return await promise;
            } catch (error) {
              if (error.code !== "QUEUE_FULL") throw error;
              await new Promise((resolve) => setTimeout(resolve, 100));
            }
          }
        },
      });
      if (result.replayed > 0 || result.failed > 0) {
        logger.info("spool.replay", "spool replay completed", result);
      }
      return result;
    } finally {
      replaying = false;
    }
  };

  // queue 有空位時自動把 spool 排回去；避免 spool 永久卡住。
  queue.subscribe((event) => {
    if (
      !replaying &&
      event.type === "task" &&
      event.task.state === "committed" &&
      spool.stats().files > 0
    ) {
      void replaySpool().catch(() => {});
    }
  });

  /** @param {net.Socket} socket */
  const handleConnection = (socket) => {
    sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line !== "") {
          handleLine(socket, line);
        }
        newline = buffer.indexOf("\n");
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
  };

  /** @param {net.Socket} socket @param {string} line */
  const handleLine = (socket, line) => {
    let request;
    try {
      request = JSON.parse(line);
    } catch (error) {
      writeLine(socket, {
        apiVersion: 1,
        id: null,
        ok: false,
        error: { code: "INVALID_JSON", message: error.message },
      });
      return;
    }
    handleRequest(socket, request).catch((error) => {
      writeLine(socket, {
        apiVersion: 1,
        id: request?.id ?? null,
        ok: false,
        error: errorPayload(error),
      });
    });
  };

  /** @param {net.Socket} socket @param {Record<string, unknown>} request */
  const handleRequest = async (socket, request) => {
    const id = request.id ?? null;
    if (closing) {
      writeLine(socket, {
        apiVersion: 1,
        id,
        ok: false,
        error: { code: "DAEMON_CLOSING", message: "daemon is closing" },
      });
      return;
    }
    if (request.apiVersion !== 1) {
      writeLine(socket, {
        apiVersion: 1,
        id,
        ok: false,
        error: { code: "API_VERSION", message: "unsupported apiVersion" },
      });
      return;
    }

    if (request.type === "write") {
      const op = String(request.op ?? "");
      const payload =
        request.payload &&
        typeof request.payload === "object" &&
        !Array.isArray(request.payload)
          ? request.payload
          : {};
      let task;
      let promise;
      try {
        ({ task, promise } = queue.enqueue({
          op,
          payload,
          client: request.client ?? null,
          opId: request.opId ?? null,
        }));
      } catch (error) {
        if (error.code === "QUEUE_FULL" && request.acceptSpooled === true) {
          try {
            const entry = spool.append({
              op,
              payload,
              client: request.client ?? null,
              opId: request.opId ?? null,
            });
            metrics.recordSpooled();
            logger.warn("spool.write", "write moved to spool", {
              op,
              opId: entry.opId,
              scope: typeof payload.scope === "string" ? payload.scope : null,
            });
            writeLine(socket, {
              apiVersion: 1,
              id,
              ok: true,
              status: "spooled",
              spooled: true,
              committed: false,
              opId: entry.opId,
              admission: queue.admission(),
            });
            return;
          } catch (spoolError) {
            metrics.recordSpoolRejected(spoolError);
            logger.error("spool.full", spoolError.message, {
              op,
              code: spoolError.code,
              scope: typeof payload.scope === "string" ? payload.scope : null,
            });
            writeLine(socket, {
              apiVersion: 1,
              id,
              ok: false,
              error: errorPayload(spoolError),
              admission: queue.admission(),
            });
            return;
          }
        }
        logger.warn("queue.full", "write queue is full", {
          op,
          scope: typeof payload.scope === "string" ? payload.scope : null,
        });
        writeLine(socket, {
          apiVersion: 1,
          id,
          ok: false,
          error: errorPayload(error),
          admission: queue.admission(),
        });
        return;
      }
      try {
        const committed = await promise;
        writeLine(socket, {
          apiVersion: 1,
          id,
          ok: true,
          status: "committed",
          opId: task.opId,
          commitSeq: committed.commitSeq,
          result: committed.result,
          admission: queue.admission(),
        });
      } catch (error) {
        logger.error("write.failed", error.message, {
          op,
          opId: task.opId,
          code: error.code,
          scope: typeof payload.scope === "string" ? payload.scope : null,
        });
        writeLine(socket, {
          apiVersion: 1,
          id,
          ok: false,
          opId: task.opId,
          error: errorPayload(error),
          admission: queue.admission(),
        });
      }
      return;
    }

    if (request.type === "read" || request.type === "pending") {
      const op = request.type === "pending" ? "pending" : String(request.op ?? "");
      const payload =
        request.payload &&
        typeof request.payload === "object" &&
        !Array.isArray(request.payload)
          ? request.payload
          : {};
      try {
        const result = await dispatchRead(op, payload);
        writeLine(socket, {
          apiVersion: 1,
          id,
          ok: true,
          result,
          admission: queue.admission(),
        });
      } catch (error) {
        writeLine(socket, {
          apiVersion: 1,
          id,
          ok: false,
          error: errorPayload(error),
          admission: queue.admission(),
        });
      }
      return;
    }

    if (request.type === "spool") {
      try {
        let result;
        if (request.action === "list") {
          result = spool.list();
        } else if (request.action === "replay") {
          result = await replaySpool();
        } else {
          throw new Error(`unknown spool action: ${request.action ?? ""}`);
        }
        writeLine(socket, {
          apiVersion: 1,
          id,
          ok: true,
          result,
          admission: queue.admission(),
        });
      } catch (error) {
        writeLine(socket, {
          apiVersion: 1,
          id,
          ok: false,
          error: errorPayload(error),
          admission: queue.admission(),
        });
      }
      return;
    }

    if (request.type === "shutdown") {
      writeLine(socket, { apiVersion: 1, id, ok: true });
      await close();
      return;
    }

    writeLine(socket, {
      apiVersion: 1,
      id,
      ok: false,
      error: { code: "UNKNOWN_TYPE", message: "unknown request type" },
    });
  };

  const server = net.createServer(handleConnection);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(endpoint, () => {
      server.removeListener("error", reject);
      resolve();
    });
  }).catch((error) => {
    store.close();
    throw error;
  });

  if (process.platform !== "win32") {
    try {
      // Unix socket 只給目前使用者。
      chmodSync(endpoint, 0o600);
    } catch {
      // 權限失敗不應阻止 daemon 啟動；必要時由上層回報。
    }
  }

  if (httpEnabled) {
    try {
      httpOptions = {
        host: httpHost,
        port: httpPort,
        getStatus: buildStatus,
        getTasks: (url) => {
          const state = url.searchParams.get("state");
          const scope = url.searchParams.get("scope");
          const requested = Number(url.searchParams.get("limit") ?? 50);
          const limit = Number.isInteger(requested)
            ? Math.min(Math.max(requested, 1), 200)
            : 50;
          const spooled = spool
            .list()
            .filter((entry) => entry.invalid !== true)
            .map((entry) => ({
              opId: entry.opId ?? null,
              submitSeq: null,
              state: "spooled",
              scope: entry.payload?.scope ?? null,
              operation: entry.op ?? "unknown",
              submittedAt: entry.createdAt ?? null,
              startedAt: null,
              attempts: 0,
              preview: null,
            }));
          const tasks = [...queue.pending(scope), ...spooled].filter(
            (task) =>
              (state === null || task.state === state) &&
              (scope === null || task.scope === scope),
          );
          const recentState =
            state === "committed" || state === "failed" ? state : null;
          const recent =
            state !== null && recentState === null
              ? []
              : queue
                  .recentTasks(scope, limit)
                  .filter((task) => recentState === null || task.state === recentState);
          return {
            tasks: tasks.slice(0, limit),
            recent: recent.slice(0, limit),
            total: tasks.length,
          };
        },
        getScopes: () => ({ scopes: buildStatus().scopes }),
        getMemory: (url) => {
          const scope = url.searchParams.get("scope");
          if (!scope) throw new Error("scope is required");
          const type = url.searchParams.get("type") ?? "facts";
          const requested = Number(url.searchParams.get("limit") ?? 20);
          const limit = Number.isInteger(requested)
            ? Math.min(Math.max(requested, 1), 100)
            : 20;
          const cursor = decodeMemoryCursor(url.searchParams.get("cursor"));
          const page = (items, at) => ({
            scope,
            type,
            items,
            nextCursor:
              items.length === limit
                ? encodeMemoryCursor({
                    at: at(items[items.length - 1]),
                    id: items[items.length - 1].id,
                  })
                : null,
          });
          if (type === "facts") {
            const items = store.recall({
              scope,
              includeSuperseded: true,
              limit,
              beforeRecordedAt: cursor?.at ?? null,
              beforeId: cursor?.id ?? null,
            });
            return page(items, (item) => item.recordedAt);
          }
          if (type === "episodes") {
            const items = store.listEpisodes({
              scope,
              limit,
              beforeStartedAt: cursor?.at ?? null,
              beforeId: cursor?.id ?? null,
            });
            return page(items, (item) => item.startedAt);
          }
          if (type === "events") {
            const items = store
              .listEvents({
                scope,
                limit,
                beforeOccurredAt: cursor?.at ?? null,
                beforeId: cursor?.id ?? null,
              })
              .map((event) => {
                const { payload, ...rest } = event;
                const text = JSON.stringify(payload ?? {});
                return {
                  ...rest,
                  payloadPreview:
                    text.length > 600 ? `${text.slice(0, 599)}…` : text,
                };
              });
            return page(items, (item) => item.occurredAt);
          }
          throw new Error("type must be facts, episodes or events");
        },
        getMemoryItem: (url) => {
          const type = url.searchParams.get("type");
          const id = url.searchParams.get("id");
          const scope = url.searchParams.get("scope");
          if (!type || !id) throw new Error("type and id are required");
          const checkScope = (item) => {
            if (!item) {
              const error = new Error(`item not found: ${id}`);
              error.code = "NOT_FOUND";
              throw error;
            }
            if (scope && item.scope !== scope) {
              const error = new Error(`item not found in scope: ${id}`);
              error.code = "NOT_FOUND";
              throw error;
            }
            return item;
          };
          const eventPreview = (event) => {
            if (!event) return null;
            const { payload, ...rest } = event;
            const text = JSON.stringify(payload ?? {});
            return {
              ...rest,
              payloadPreview:
                text.length > 600 ? `${text.slice(0, 599)}…` : text,
            };
          };
          if (type === "fact") {
            const item = checkScope(store.getFact(id));
            if (!item) {
              const error = new Error(`fact not found: ${id}`);
              error.code = "NOT_FOUND";
              throw error;
            }
            const chain = [];
            let current = item;
            while (current?.supersededBy && chain.length < 20) {
              current = store.getFact(current.supersededBy);
              if (!current) break;
              chain.push(current);
            }
            return {
              type,
              item,
              sourceEvent: item.sourceEventId
                ? eventPreview(store.getEvent(item.sourceEventId))
                : null,
              supersededChain: chain,
              related: store.getRelated({ type: "fact", id, limit: 20 }),
            };
          }
          if (type === "episode") {
            const item = checkScope(store.getEpisode(id));
            if (!item) {
              const error = new Error(`episode not found: ${id}`);
              error.code = "NOT_FOUND";
              throw error;
            }
            return {
              type,
              item,
              events: item.eventIds
                .slice(0, 100)
                .map((eventId) => eventPreview(store.getEvent(eventId))),
              related: store.getRelated({ type: "episode", id, limit: 20 }),
            };
          }
          if (type === "event") {
            const item = checkScope(store.getEvent(id));
            if (!item) {
              const error = new Error(`event not found: ${id}`);
              error.code = "NOT_FOUND";
              throw error;
            }
            return {
              type,
              item,
              related: store.getRelated({ type: "event", id, limit: 20 }),
            };
          }
          throw new Error("type must be fact, episode or event");
        },
        getCommitsSince: (sinceSeq) => queue.commitsSince(sinceSeq),
        subscribe: (listener) => queue.subscribe(listener),
        auth: (dashboardAuth = {
          localTrust: httpLocalTrust,
          trustProxy: httpTrustProxy,
          cookieName: "mk_device",
          isLocal: (req) => isLoopbackAddress(req.socket.remoteAddress),
          authenticate: (token, req) =>
            store.authenticateDashboardDevice({
              token,
              ip: req.socket.remoteAddress ?? null,
              userAgent: req.headers["user-agent"] ?? null,
            }),
          pair: ({ code, label }, req) => {
            const result = store.pairDashboardDevice({
              code,
              label,
              ip: req.socket.remoteAddress ?? null,
              userAgent: req.headers["user-agent"] ?? null,
            });
            if (result.replacedDeviceId) {
              void httpStatus?.closeDeviceSessions?.(result.replacedDeviceId);
            }
            return result;
          },
          getDevices: listDashboardDevices,
          getAudit: listDashboardAudit,
          createPairingCode: createDashboardPairingCode,
          revokeDevice: revokeDashboardDevice,
          revokeAllDevices: revokeAllDashboardDevices,
        }),
        getSettings: () => ({
          dbPath,
          host: httpStatus?.host ?? httpOptions?.host ?? httpHost,
          port: httpStatus?.port ?? httpOptions?.port ?? httpPort,
          localTrust: dashboardAuth?.localTrust ?? httpLocalTrust,
          trustProxy: dashboardAuth?.trustProxy ?? httpTrustProxy,
          error: lastSettingsError,
        }),
        applySettings: (patch) => applyDashboardSettings(patch),
        logger,
      };
      httpStatus = await startHttpStatus(httpOptions);
      logger.info("http.start", "status API listening", {
        url: httpStatus.url,
      });
    } catch (error) {
      logger.warn("http.failed", error.message, { host: httpHost, port: httpPort });
    }
  }

  const state = {
    apiVersion: 1,
    endpoint,
    pid: process.pid,
    instanceId,
    startedAt,
    db: dbPath,
    http: httpStatus
      ? { host: httpStatus.host, port: httpStatus.port, url: httpStatus.url }
      : null,
  };
  writeFileSync(daemonStatePath(dbPath), `${JSON.stringify(state, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });

  let closePromise = null;
  const close = async () => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      closing = true;
      queue.resume();
      await queue.waitForIdle().catch(() => {});
      if (httpStatus) await httpStatus.close().catch(() => {});
      const closed = new Promise((resolve) => server.close(() => resolve()));
      for (const socket of sockets) socket.destroy();
      await closed;
      sockets.clear();
      if (process.platform !== "win32") {
        try {
          if (existsSync(endpoint)) unlinkSync(endpoint);
        } catch {
          // 已被移除不影響關閉。
        }
      }
      try {
        const current = JSON.parse(
          readFileSync(daemonStatePath(dbPath), "utf8"),
        );
        if (current.instanceId === instanceId) {
          unlinkSync(daemonStatePath(dbPath));
        }
      } catch {
        // 狀態檔已不存在，或不是自己的狀態檔。
      }
      logger.info("daemon.stop", "MemoryKit daemon stopped");
      store.close();
    })();
    return closePromise;
  };

  await replaySpool().catch(() => {
    // 壞掉的 spool 已進 dead-letter；不應阻止 daemon 啟動。
  });

  return {
    apiVersion: 1,
    endpoint,
    instanceId,
    startedAt,
    pid: process.pid,
    server,
    store,
    queue,
    spool,
    pause: () => queue.pause(),
    resume: () => queue.resume(),
    waitForIdle: () => queue.waitForIdle(),
    status: buildStatus,
    replaySpool,
    http: () =>
      httpStatus
        ? { host: httpStatus.host, port: httpStatus.port, url: httpStatus.url }
        : null,
    close,
    closing: () => closing,
  };
}
