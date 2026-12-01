#!/usr/bin/env node
/**
 * memorykit-mcp — MemoryKit 的 MCP adapter。
 *
 * stdout 只保留給 MCP protocol；診斷訊息一律走 stderr。
 * 所有資料操作都經由 @memorykit/core，adapter 不直接寫 SQL。
 */

import { randomUUID } from "node:crypto";
import { MemoryStore, NotFoundError, ValidationError, resolveDbPath, resolveScope, isServicePaused } from "@memorykit/core";
import { ensureDaemon as ensureDaemonProcess } from "@memorykit/daemon";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const SERVER_NAME = "memorykit-mcp";
const SERVER_VERSION = "0.1.0";

function log(message) {
  process.stderr.write(`[memorykit-mcp] ${message}\n`);
}

function defaultScope() {
  return resolveScope({ env: process.env, directory: process.cwd() });
}

function dbPath() {
  return resolveDbPath({ env: process.env });
}

function scopeFrom(args) {
  return resolveScope({
    scope: args.scope ?? null,
    env: process.env,
    directory: process.cwd(),
  });
}

function toText(value) {
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

function ok(value) {
  return { content: [{ type: "text", text: toText(value) }] };
}

function fail(error) {
  const code = error.code ? ` [${error.code}]` : "";
  return {
    content: [
      { type: "text", text: `MemoryKit error${code}: ${error.message || String(error)}` },
    ],
    isError: true,
  };
}

function tool(handler) {
  return async (args) => {
    try {
      return ok(await handler(args));
    } catch (error) {
      return fail(error);
    }
  };
}

const DAEMON_MODE = process.env.MEMORYKIT_DAEMON ?? "off";
const daemonEnabled = !["off", "0", "false"].includes(
  String(DAEMON_MODE).toLowerCase(),
);

let realStore = null;
function getStore() {
  if (realStore === null) {
    realStore = new MemoryStore({
      path: dbPath(),
      readOnly: daemonEnabled,
    });
  }
  return realStore;
}

// 延遲開啟：daemon 模式下只用唯讀連線，避免第二個 writer。
const store = new Proxy(
  {},
  {
    get(_target, property) {
      const instance = getStore();
      const value = instance[property];
      return typeof value === "function" ? value.bind(instance) : value;
    },
  },
);

let daemonClient = null;
async function ensureDaemonClient() {
  if (!daemonEnabled) return null;
  if (daemonClient !== null && daemonClient.isConnected()) {
    return daemonClient;
  }
  if (daemonClient !== null) {
    daemonClient.close();
    daemonClient = null;
  }
  if (isServicePaused(dbPath())) {
    const error = new Error("MemoryKit service is paused");
    error.code = "SERVICE_PAUSED";
    throw error;
  }
  daemonClient = await ensureDaemonProcess({
    dbPath: dbPath(),
    autoStart: process.env.MEMORYKIT_DAEMON_AUTOSTART !== "0",
  });
  log(`connected to daemon (${daemonClient.endpoint})`);
  return daemonClient;
}

async function readThrough(op, payload, direct) {
  if (!daemonEnabled) return direct();
  const client = await ensureDaemonClient();
  const response = await client.read(op, payload, { timeoutMs: 10_000 });
  return response.result;
}

async function writeThrough(op, payload, direct) {
  if (!daemonEnabled) return direct();
  const acceptSpooled = process.env.MEMORYKIT_ACCEPT_SPOOLED === "1";
  const opId = `op_${randomUUID()}`;
  const client = await ensureDaemonClient();
  try {
    const response = await client.write(op, payload, { acceptSpooled, opId });
    if (response.status === "spooled") {
      return {
        spooled: true,
        committed: false,
        opId: response.opId,
        message: "write is durable in daemon spool but not committed yet",
      };
    }
    return response.result;
  } catch (error) {
    // 只有「尚未送出」的請求可以安全重試；已送出但斷線的寫入狀態未知。
    if (error.code === "DAEMON_UNAVAILABLE" && error.sent === false) {
      daemonClient?.close();
      daemonClient = null;
      const retry = await ensureDaemonClient();
      const response = await retry.write(op, payload, { acceptSpooled, opId });
      if (response.status === "spooled") {
        return {
          spooled: true,
          committed: false,
          opId: response.opId,
          message: "write is durable in daemon spool but not committed yet",
        };
      }
      return response.result;
    }
    if (error.code === "DAEMON_UNAVAILABLE") {
      daemonClient?.close();
      daemonClient = null;
    }
    throw error;
  }
}

if (daemonEnabled) {
  try {
    await ensureDaemonClient();
  } catch (error) {
    log(`daemon unavailable: ${error.message}; writes will fail until it starts`);
  }
}

const READ_ONLY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

const WRITE_ANNOTATIONS = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
});

const IDEMPOTENT_WRITE_ANNOTATIONS = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
server.registerTool(
  "memory_recall",
  {
    description:
      "Recall current MemoryKit facts for a scope. Optional includePending and minCommitSeq read through the daemon; pending facts are advisory and never committed.",
    inputSchema: {
      scope: z.string().optional(),
      query: z.string().optional(),
      asOf: z.string().optional(),
      includeSuperseded: z.boolean().optional(),
      limit: z.number().int().min(1).max(100).optional(),
      includePending: z.boolean().optional(),
      minCommitSeq: z.number().int().min(0).optional(),
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  tool(async (args) => {
    const payload = {
      scope: scopeFrom(args),
      query: args.query || "",
      asOf: args.asOf || null,
      includeSuperseded: args.includeSuperseded || false,
      limit: args.limit || 20,
    };
    const needsDaemon =
      args.includePending === true ||
      (args.minCommitSeq !== undefined && args.minCommitSeq !== null);
    if (!daemonEnabled && needsDaemon) {
      const error = new Error(
        "includePending and minCommitSeq require daemon mode",
      );
      error.code = "DAEMON_UNAVAILABLE";
      throw error;
    }
    return readThrough(
      "recall",
      {
        ...payload,
        includePending: args.includePending === true,
        minCommitSeq: args.minCommitSeq ?? null,
      },
      () => store.recall(payload),
    );
  }),
);

server.registerTool(
  "memory_search",
  {
    description:
      "Search facts and episodes. Defaults to the current scope; set allScopes or scopes for cross-project lookup. Results are labeled by scope.",
    inputSchema: {
      scope: z.string().optional(),
      query: z.string().min(1),
      allScopes: z.boolean().optional(),
      scopes: z.array(z.string()).optional(),
      limit: z.number().int().min(1).max(50).optional(),
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  tool(async (args) => {
    const payload = {
      scope: scopeFrom(args),
      query: args.query,
      allScopes: args.allScopes || false,
      scopes: args.scopes || null,
      limit: args.limit || 10,
    };
    return readThrough("search", payload, () => store.searchMemory(payload));
  }),
);

server.registerTool(
  "memory_related",
  {
    description:
      "Find objects related to a fact, episode or event via links, provenance, same subject/predicate, and exact shared references (commit, path, URL, scope). Works without manual links.",
    inputSchema: {
      type: z.enum(["fact", "episode", "event"]),
      id: z.string().min(1),
      limit: z.number().int().min(1).max(50).optional(),
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  tool(async (args) => {
    const payload = {
      type: args.type,
      id: args.id,
      limit: args.limit || 20,
    };
    return readThrough("related", payload, () => store.getRelated(payload));
  }),
);

server.registerTool(
  "memory_observe",
  {
    description:
      "Append an observation, action, decision or tool result to the append-only MemoryKit event log.",
    inputSchema: {
      scope: z.string().optional(),
      kind: z.string().min(1),
      source: z.string().optional(),
      occurredAt: z.string().optional(),
      visibility: z.string().optional(),
      payload: z.unknown().optional(),
      metadata: z.unknown().optional(),
    },
    annotations: WRITE_ANNOTATIONS,
  },
  tool(async (args) => {
    const payload = {
      scope: scopeFrom(args),
      kind: args.kind,
      source: args.source || "mcp",
      occurredAt: args.occurredAt,
      visibility: args.visibility || "private",
      payload: args.payload ?? {},
      metadata: args.metadata ?? {},
    };
    return writeThrough("event.append", payload, () =>
      store.appendEvent(payload),
    );
  }),
);

server.registerTool(
  "memory_fact_write",
  {
    description:
      "Write a versioned fact. Pass supersedes to replace an older fact atomically.",
    inputSchema: {
      scope: z.string().optional(),
      subject: z.string().min(1),
      predicate: z.string().min(1),
      value: z.unknown(),
      sourceEventId: z.string().optional(),
      confidence: z.number().min(0).max(1).optional(),
      validFrom: z.string().optional(),
      visibility: z.string().optional(),
      supersedes: z.string().optional(),
    },
    annotations: WRITE_ANNOTATIONS,
  },
  tool(async (args) => {
    const payload = {
      scope: scopeFrom(args),
      subject: args.subject,
      predicate: args.predicate,
      value: args.value,
      sourceEventId: args.sourceEventId || null,
      confidence: args.confidence ?? 1,
      validFrom: args.validFrom,
      visibility: args.visibility || "private",
      supersedes: args.supersedes || null,
    };
    return writeThrough("fact.write", payload, () => store.writeFact(payload));
  }),
);

server.registerTool(
  "memory_fact_supersede",
  {
    description: "Create a replacement fact that supersedes an existing fact by id.",
    inputSchema: {
      id: z.string().min(1),
      value: z.unknown(),
      sourceEventId: z.string().optional(),
      confidence: z.number().min(0).max(1).optional(),
      visibility: z.string().optional(),
    },
    annotations: WRITE_ANNOTATIONS,
  },
  tool(async (args) => {
    const payload = {
      id: args.id,
      value: args.value,
      sourceEventId: args.sourceEventId || null,
      confidence: args.confidence,
      visibility: args.visibility,
    };
    return writeThrough("fact.supersede", payload, () => {
      const old = store.getFact(args.id);
      if (!old) {
        throw new NotFoundError(`fact not found: ${args.id}`);
      }
      return store.writeFact({
        scope: old.scope,
        subject: old.subject,
        predicate: old.predicate,
        value: args.value,
        sourceEventId: args.sourceEventId || null,
        confidence: args.confidence ?? old.confidence,
        visibility: args.visibility || old.visibility,
        supersedes: old.id,
      });
    });
  }),
);

server.registerTool(
  "memory_journal",
  {
    description: "Render a work-journal view for a time range. The journal is derived from episodes.",
    inputSchema: {
      scope: z.string().optional(),
      from: z.string().optional(),
      to: z.string().optional(),
      timeZone: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  tool(async (args) => {
    const payload = {
      scope: scopeFrom(args),
      from: args.from || null,
      to: args.to || null,
      limit: args.limit || 50,
      timeZone: args.timeZone || null,
    };
    return readThrough("journal", payload, () => store.renderJournal(payload));
  }),
);

server.registerTool(
  "memory_journal_today",
  {
    description:
      "Render today's work journal for a time zone (defaults to the host time zone).",
    inputSchema: {
      scope: z.string().optional(),
      timeZone: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  tool(async (args) => {
    const limit = args.limit || 50;
    const scope = scopeFrom(args);
    const today = await readThrough(
      "journal.today",
      { scope, timeZone: args.timeZone, limit },
      () => store.journalToday({ scope, timeZone: args.timeZone, limit }),
    );
    const journal = await readThrough(
      "journal",
      {
        scope: today.scope,
        from: today.from,
        to: today.to,
        limit,
        timeZone: today.timeZone,
      },
      () =>
        store.renderJournal({
          scope: today.scope,
          from: today.from,
          to: today.to,
          limit,
          timeZone: today.timeZone,
        }),
    );
    return {
      day: today.day,
      timeZone: today.timeZone,
      from: today.from,
      to: today.to,
      journal,
    };
  }),
);

server.registerTool(
  "memory_consolidate",
  {
    description:
      "Build a read-only draft episode for a session from its events. Omit sessionId to pick the latest session that has no episode yet. Use the returned sessionId with memory_session_end.",
    inputSchema: {
      scope: z.string().optional(),
      sessionId: z.string().optional(),
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  tool(async (args) => {
    const scope = scopeFrom(args);
    const sessionId =
      args.sessionId ||
      (await readThrough(
        "session.latest_unconsolidated",
        { scope },
        () => store.getLatestUnconsolidatedSession({ scope }),
      ));
    if (!sessionId) {
      return {
        sessionId: null,
        message:
          "no unconsolidated session; if this session did substantive work, call memory_session_end without sessionId to append to the latest session episode",
      };
    }
    return readThrough(
      "session.draft",
      { scope, sessionId },
      () => store.buildSessionDraft({ scope, sessionId }),
    );
  }),
);

server.registerTool(
  "memory_session_end",
  {
    description:
      "Save or extend an episode for the current work session. Pass sessionId from memory_consolidate to make it idempotent; without it, the latest session is bound automatically. If that session already has an episode, the new summary is appended (or replaces it when a full summary is passed) instead of creating a second episode. Use manual: true only for an intentionally unbound journal entry.",
    inputSchema: {
      scope: z.string().optional(),
      title: z.string().min(1),
      summary: z.string().optional(),
      startedAt: z.string().optional(),
      endedAt: z.string().optional(),
      eventIds: z.array(z.string()).optional(),
      sessionId: z.string().optional(),
      manual: z.boolean().optional(),
      visibility: z.string().optional(),
    },
    annotations: WRITE_ANNOTATIONS,
  },
  tool(async (args) => {
    const scope = scopeFrom(args);
    let sessionId = args.sessionId || null;
    const eventIds = args.eventIds || [];

    // 沒有 sessionId 也沒有 eventIds 時，優先綁到最近 session；
    // 該 session 已有 episode 時走 append，不建立第二個 episode。
    if (!sessionId && eventIds.length === 0 && args.manual !== true) {
      const latest = await readThrough(
        "session.latest",
        { scope },
        () => store.getLatestSession({ scope }),
      );
      if (!latest) {
        throw new ValidationError(
          "sessionId or eventIds is required; pass manual: true for an unbound journal entry",
        );
      }
      sessionId = latest.sessionId;
    }

    if (sessionId) {
      const existing = await readThrough(
        "session.episode",
        { scope, sessionId },
        () => store.getEpisodeBySession({ scope, sessionId }),
      );
      if (existing) {
        // 同一個 session 的後續工作只追加摘要與 provenance，不建立第二個 episode。
        return writeThrough(
          "episode.append",
          {
            episodeId: existing.id,
            summary: args.summary || "",
            eventIds,
            startedAt: args.startedAt || null,
            endedAt: args.endedAt || null,
          },
          () =>
            store.appendEpisode({
              episodeId: existing.id,
              summary: args.summary || "",
              eventIds,
              startedAt: args.startedAt || null,
              endedAt: args.endedAt || null,
            }),
        );
      }
    }
    const endedAt = args.endedAt || null;
    const payload = {
      scope,
      title: args.title,
      summary: args.summary || "",
      startedAt: args.startedAt || null,
      endedAt,
      eventIds,
      sessionId,
      visibility: args.visibility || "private",
    };
    return writeThrough("episode.create", payload, () =>
      store.createEpisode(payload),
    );
  }),
);

server.registerTool(
  "memory_link",
  {
    description: "Link a memory object to a file, commit, URL or task.",
    inputSchema: {
      fromType: z.string().min(1),
      fromId: z.string().min(1),
      toType: z.string().min(1),
      toId: z.string().min(1),
      relation: z.string().optional(),
    },
    annotations: IDEMPOTENT_WRITE_ANNOTATIONS,
  },
  tool(async (args) =>
    writeThrough("link.create", args, () => store.link(args)),
  ),
);

server.registerTool(
  "memory_projects",
  {
    description:
      "List MemoryKit scopes with counts and last activity, sorted by recency. Use this before searching another project.",
    inputSchema: {
      limit: z.number().int().min(1).max(50).optional(),
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  tool(async (args) => {
    const projects = (
      await readThrough("projects", {}, () => store.listScopes())
    )
      .sort((a, b) => (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? ""))
      .slice(0, args.limit || 20);
    return { currentScope: defaultScope(), projects };
  }),
);

server.registerTool(
  "memory_rollup",
  {
    description:
      "Build a read-only project digest from recent episodes and current facts. Use when asked what this project has been doing.",
    inputSchema: {
      scope: z.string().optional(),
      days: z.number().int().min(1).max(3650).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      timeZone: z.string().optional(),
      includeFacts: z.boolean().optional(),
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  tool(async (args) => {
    const payload = {
      scope: scopeFrom(args),
      days: args.days || 30,
      limit: args.limit || 20,
      timeZone: args.timeZone ?? null,
      includeFacts: args.includeFacts !== false,
    };
    return readThrough("rollup", payload, () => store.buildProjectRollup(payload));
  }),
);

server.registerTool(
  "memory_digest",
  {
    description:
      "Build a read-only thematic digest from current facts and recent episodes. Themes are grouped by subject prefix; unthemed episodes are listed separately.",
    inputSchema: {
      scope: z.string().optional(),
      days: z.number().int().min(1).max(3650).optional(),
      maxThemes: z.number().int().min(1).max(100).optional(),
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  tool(async (args) => {
    const payload = {
      scope: scopeFrom(args),
      days: args.days || 90,
      maxThemes: args.maxThemes || 10,
    };
    return readThrough("digest", payload, () => store.buildProjectDigest(payload));
  }),
);

server.registerTool(
  "memory_audit",
  {
    description:
      "Read-only audit: cross-scope same-key facts, cross-scope links, episodes without events, unconsolidated sessions and archive state.",
    inputSchema: {},
    annotations: READ_ONLY_ANNOTATIONS,
  },
  tool(async () => readThrough("audit", {}, () => store.auditMemory())),
);

server.registerTool(
  "memory_pending",
  {
    description:
      "Show queued or writing operations from the MemoryKit daemon. Pending entries are not committed facts.",
    inputSchema: {
      scope: z.string().optional(),
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  tool(async (args) => {
    if (!daemonEnabled) {
      const error = new Error("daemon mode is disabled; pending queue is unavailable");
      error.code = "DAEMON_UNAVAILABLE";
      throw error;
    }
    const client = await ensureDaemonClient();
    const response = await client.pending(args.scope || null);
    return response.result;
  }),
);

server.registerTool(
  "memory_status",
  {
    description: "Show MemoryKit database path, default scope and table counts.",
    inputSchema: {},
    annotations: READ_ONLY_ANNOTATIONS,
  },
  tool(async () => {
    const scope = defaultScope();
    let snapshot = null;
    if (daemonEnabled) {
      try {
        const client = await ensureDaemonClient();
        const response = await client.status();
        snapshot = response.result;
      } catch {
        snapshot = null;
      }
    }
    if (snapshot === null) {
      const direct = store.statusSnapshot();
      snapshot = {
        ...direct,
        degraded: true,
        daemon: null,
        queue: null,
        spool: null,
        commit: null,
        writes: null,
      };
    }
    const scopes = Array.isArray(snapshot.scopes) ? snapshot.scopes : [];
    return {
      ...snapshot,
      paused: isServicePaused(dbPath()),
      db: {
        ...snapshot.db,
        path: dbPath(),
        bytes: null,
        wal: true,
      },
      projectScope: scope,
      scopeExists: scopes.some((entry) => entry.id === scope),
      schemaVersion: snapshot.db?.schemaVersion ?? snapshot.schemaVersion ?? null,
    };
  }),
);

process.on("SIGINT", () => {
  daemonClient?.close();
  realStore?.close();
  process.exit(0);
});
process.on("SIGTERM", () => {
  daemonClient?.close();
  realStore?.close();
  process.exit(0);
});

await server.connect(new StdioServerTransport());
log(`ready (db=${dbPath()}, scope=${defaultScope()})`);
