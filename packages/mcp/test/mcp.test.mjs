import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { connectDaemon, startDaemon } from "@memorykit/daemon";

const serverPath = join(import.meta.dirname, "..", "src", "index.mjs");

function parse(result) {
  return JSON.parse(result.content[0].text);
}

async function waitForPidExit(pid, timeoutMs = 10_000) {
  if (!pid) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`daemon ${pid} did not exit within ${timeoutMs}ms`);
}

function removeDir(root) {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

async function connect(db, extraEnv = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: {
      ...process.env,
      MEMORYKIT_DB: db,
      MEMORYKIT_PROJECT: "project:test",
      ...extraEnv,
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "memorykit-test", version: "0.1.0" });
  await client.connect(transport);
  return client;
}

async function connectAt(db, cwd) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    cwd,
    env: {
      ...process.env,
      MEMORYKIT_DB: db,
      MEMORYKIT_PROJECT: "",
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "memorykit-test", version: "0.1.0" });
  await client.connect(transport);
  return client;
}


test("所有 MCP 工具都宣告四個 annotations hints，且全為 boolean", async () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-mcp-annotations-"));
  const db = join(root, "memory.db");
  let client;
  try {
    client = await connect(db);
    const { tools } = await client.listTools();
    assert.equal(tools.length, 17);
    for (const tool of tools) {
      for (const key of [
        "readOnlyHint",
        "destructiveHint",
        "idempotentHint",
        "openWorldHint",
      ]) {
        assert.equal(
          typeof tool.annotations?.[key],
          "boolean",
          `${tool.name} missing boolean ${key}`,
        );
      }
    }
    const readOnly = tools
      .filter((tool) => tool.annotations.readOnlyHint)
      .map((tool) => tool.name)
      .sort();
    assert.deepEqual(readOnly, [
      "memory_audit",
      "memory_consolidate",
      "memory_digest",
      "memory_journal",
      "memory_journal_today",
      "memory_pending",
      "memory_projects",
      "memory_recall",
      "memory_related",
      "memory_rollup",
      "memory_search",
      "memory_status",
    ]);
    const link = tools.find((tool) => tool.name === "memory_link");
    assert.equal(link.annotations.idempotentHint, true);
    assert.equal(
      tools.some((tool) => tool.annotations.openWorldHint),
      false,
    );
  } finally {
    if (client) await client.close();
    removeDir(root);
  }
});

test("MCP scope 由 server cwd 的 repo root 推導", async () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-mcp-scope-"));
  const repo = join(root, "scope-demo");
  const db = join(root, "memory.db");
  let client;

  try {
    mkdirSync(join(repo, ".git"), { recursive: true });
    client = await connectAt(db, repo);
    const status = parse(
      await client.callTool({ name: "memory_status", arguments: {} }),
    );
    assert.equal(status.projectScope, "project:scope-demo");
  } finally {
    if (client) {
      await client.close();
    }
    removeDir(root);
  }
});

test("MCP tools write, recall and resume across process restarts", async () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-mcp-"));
  const db = join(root, "memory.db");
  let client;

  try {
    client = await connect(db);
    const tools = await client.listTools();
    const names = tools.tools.map((tool) => tool.name);
    assert.ok(names.includes("memory_recall"));
    assert.ok(names.includes("memory_observe"));
    assert.ok(names.includes("memory_session_end"));
    assert.ok(names.includes("memory_journal_today"));
    assert.ok(names.includes("memory_consolidate"));
    assert.ok(names.includes("memory_search"));
    assert.ok(names.includes("memory_related"));
    assert.ok(names.includes("memory_audit"));
    assert.ok(names.includes("memory_pending"));
    assert.ok(names.includes("memory_projects"));
    assert.ok(names.includes("memory_rollup"));

    const event = parse(
      await client.callTool({
        name: "memory_observe",
        arguments: {
          kind: "decision",
          source: "test",
          payload: { note: "use SQLite" },
        },
      }),
    );
    const fact = parse(
      await client.callTool({
        name: "memory_fact_write",
        arguments: {
          subject: "storage",
          predicate: "engine",
          value: "sqlite",
          sourceEventId: event.id,
        },
      }),
    );
    await client.callTool({
      name: "memory_session_end",
      arguments: {
        title: "完成 MCP smoke test",
        summary: "確認工具可以寫入並跨 process 讀取。",
        eventIds: [event.id],
      },
    });

    const journal = await client.callTool({
      name: "memory_journal",
      arguments: {},
    });
    assert.match(journal.content[0].text, /完成 MCP smoke test/);

    const today = parse(
      await client.callTool({ name: "memory_journal_today", arguments: {} }),
    );
    assert.match(today.journal, /完成 MCP smoke test/);
    assert.match(today.day, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(
      today.timeZone,
      Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    );

    await client.close();
    client = await connect(db);

    const recalled = parse(
      await client.callTool({
        name: "memory_recall",
        arguments: { query: "sqlite" },
      }),
    );
    assert.deepEqual(
      recalled.map((item) => item.value),
      ["sqlite"],
    );

    const status = parse(
      await client.callTool({ name: "memory_status", arguments: {} }),
    );
    assert.equal(status.stats.facts, 1);
    assert.equal(status.stats.episodes, 1);
    assert.equal(typeof status.schemaVersion, "number");
    assert.equal(status.projectScope, "project:test");
    assert.equal(status.apiVersion, 1);
    assert.equal(status.degraded, true);
    assert.equal(status.queue, null);
    assert.equal(fact.scope, "project:test");

    const invalid = await client.callTool({
      name: "memory_recall",
      arguments: { asOf: "yesterday" },
    });
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /\[VALIDATION_ERROR\]/);

    await client.callTool({
      name: "memory_observe",
      arguments: {
        kind: "turn.summary",
        payload: { sessionId: "ses_mcp", message: "implemented consolidate" },
      },
    });
    const draft = parse(
      await client.callTool({
        name: "memory_consolidate",
        arguments: {},
      }),
    );
    assert.equal(draft.sessionId, "ses_mcp");
    assert.match(draft.summary, /implemented consolidate/);

    const ended = parse(
      await client.callTool({
        name: "memory_session_end",
        arguments: {
          title: "MCP consolidation",
          summary: draft.summary,
          sessionId: draft.sessionId,
        },
      }),
    );
    assert.equal(ended.sessionId, "ses_mcp");
    assert.deepEqual(ended.eventIds.sort(), draft.eventIds.sort());
    const endedAgain = parse(
      await client.callTool({
        name: "memory_session_end",
        arguments: {
          title: "MCP consolidation",
          summary: draft.summary,
          sessionId: draft.sessionId,
        },
      }),
    );
    assert.equal(endedAgain.id, ended.id);

    const duplicate = parse(
      await client.callTool({
        name: "memory_session_end",
        arguments: { title: "duplicate session episode" },
      }),
    );
    assert.equal(duplicate.id, ended.id);

    const later = parse(
      await client.callTool({
        name: "memory_observe",
        arguments: {
          kind: "turn.summary",
          payload: { sessionId: "ses_mcp", message: "later work" },
        },
      }),
    );
    const extended = parse(
      await client.callTool({
        name: "memory_session_end",
        arguments: {
          sessionId: "ses_mcp",
          title: "MCP consolidation",
          summary: "later summary",
        },
      }),
    );
    assert.equal(extended.id, ended.id);
    assert.match(extended.summary, /later summary/);
    assert.ok(extended.eventIds.includes(later.id));

    const autoEvent = parse(
      await client.callTool({
        name: "memory_observe",
        arguments: {
          kind: "turn.summary",
          payload: { sessionId: "ses_auto", message: "auto bind" },
        },
      }),
    );
    const autoEnded = parse(
      await client.callTool({
        name: "memory_session_end",
        arguments: { title: "auto-bound session" },
      }),
    );
    assert.equal(autoEnded.sessionId, "ses_auto");
    assert.ok(autoEnded.eventIds.includes(autoEvent.id));
    assert.equal(autoEnded.startedAt, autoEvent.occurredAt);
    assert.equal(autoEnded.endedAt, autoEvent.occurredAt);

    await client.callTool({
      name: "memory_fact_write",
      arguments: {
        scope: "project:other",
        subject: "other",
        predicate: "marker",
        value: "OTHER_MARKER",
      },
    });
    const scoped = parse(
      await client.callTool({
        name: "memory_search",
        arguments: { query: "OTHER_MARKER" },
      }),
    );
    assert.equal(scoped.results.length, 0);
    assert.equal(scoped.suggestedScopes[0].scope, "project:other");
    const current = parse(
      await client.callTool({
        name: "memory_fact_write",
        arguments: {
          subject: "shared",
          predicate: "key",
          value: "current",
        },
      }),
    );
    const otherFact = parse(
      await client.callTool({
        name: "memory_fact_write",
        arguments: {
          scope: "project:other",
          subject: "shared",
          predicate: "key",
          value: "other",
        },
      }),
    );
    const related = parse(
      await client.callTool({
        name: "memory_related",
        arguments: { type: "fact", id: current.id },
      }),
    );
    assert.ok(
      related.related.some(
        (item) => item.id === otherFact.id && item.relation === "same-key",
      ),
    );

    const audit = parse(
      await client.callTool({ name: "memory_audit", arguments: {} }),
    );
    assert.ok(
      audit.sameKey.some(
        (group) => group.subject === "shared" && group.predicate === "key",
      ),
    );
    assert.ok(Array.isArray(audit.unconsolidatedSessions));

    const linkedFact = parse(
      await client.callTool({
        name: "memory_fact_write",
        arguments: {
          subject: "push.encoder",
          predicate: "idr_per_gop_boundary",
          value: "2 commit cb1280f7 docs/pushdiag.md project:other",
        },
      }),
    );
    const linked = parse(
      await client.callTool({
        name: "memory_related",
        arguments: { type: "fact", id: linkedFact.id },
      }),
    );
    assert.ok(
      linked.related.some(
        (item) => item.type === "commit" && item.id === "cb1280f7",
      ),
    );
    assert.ok(
      linked.related.some(
        (item) => item.type === "artifact" && item.id === "docs/pushdiag.md",
      ),
    );
    assert.ok(
      linked.related.some(
        (item) => item.type === "project" && item.id === "project:other",
      ),
    );

    const cross = parse(
      await client.callTool({
        name: "memory_search",
        arguments: { query: "OTHER_MARKER", allScopes: true },
      }),
    );
    assert.equal(cross.results[0].scope, "project:other");
    const projects = parse(
      await client.callTool({ name: "memory_projects", arguments: {} }),
    );
    assert.equal(projects.currentScope, "project:test");
    assert.ok(projects.projects.some((entry) => entry.id === "project:other"));

    const rollup = parse(
      await client.callTool({
        name: "memory_rollup",
        arguments: { days: 30, timeZone: "UTC" },
      }),
    );
    assert.equal(rollup.scope, "project:test");
    assert.ok(rollup.episodeCount >= 1);
    assert.match(rollup.text, /MCP consolidation/);

    const digest = parse(
      await client.callTool({
        name: "memory_digest",
        arguments: { days: 90 },
      }),
    );
    assert.equal(digest.scope, "project:test");
    assert.ok(Array.isArray(digest.themes));
    assert.ok(digest.themeCount >= 1);
    assert.ok(Array.isArray(digest.unthemedEpisodes));
  } finally {
    if (client) {
      await client.close();
    }
    removeDir(root);
  }
});

test("MCP daemon mode 把寫入送到 daemon，status 顯示 live queue", async () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-mcp-daemon-"));
  const db = join(root, "memory.db");
  let daemon;
  let client;

  try {
    daemon = await startDaemon({ dbPath: db });
    client = await connect(db, { MEMORYKIT_DAEMON: "auto" });

    const fact = parse(
      await client.callTool({
        name: "memory_fact_write",
        arguments: {
          subject: "daemon",
          predicate: "mode",
          value: "write-through",
        },
      }),
    );
    assert.equal(fact.scope, "project:test");

    const status = parse(
      await client.callTool({ name: "memory_status", arguments: {} }),
    );
    assert.equal(status.degraded, false);
    assert.equal(status.daemon.instanceId, daemon.instanceId);
    assert.equal(status.queue.committed, 1);
    assert.equal(status.commit.seq, 1);

    const pending = parse(
      await client.callTool({ name: "memory_pending", arguments: {} }),
    );
    assert.deepEqual(pending, []);
  } finally {
    if (client) await client.close();
    if (daemon) await daemon.close();
    removeDir(root);
  }
});


test("MCP daemon mode 的 reads 走 daemon：search／digest／consolidate／session_end", async () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-mcp-reads-"));
  const db = join(root, "memory.db");
  let client;
  let daemon;

  try {
    daemon = await startDaemon({ dbPath: db });
    client = await connect(db, { MEMORYKIT_DAEMON: "auto" });

    const event = parse(
      await client.callTool({
        name: "memory_observe",
        arguments: {
          kind: "turn.summary",
          payload: { sessionId: "ses_daemon_reads", message: "daemon read test" },
        },
      }),
    );
    assert.ok(event.id);

    const draft = parse(
      await client.callTool({ name: "memory_consolidate", arguments: {} }),
    );
    assert.equal(draft.sessionId, "ses_daemon_reads");

    const episode = parse(
      await client.callTool({
        name: "memory_session_end",
        arguments: {
          sessionId: "ses_daemon_reads",
          title: "Daemon read session",
          summary: "reads through daemon",
        },
      }),
    );
    assert.ok(episode.id);

    const appended = parse(
      await client.callTool({
        name: "memory_session_end",
        arguments: {
          sessionId: "ses_daemon_reads",
          title: "Daemon read session",
          summary: "later daemon summary",
        },
      }),
    );
    assert.equal(appended.id, episode.id);
    assert.match(appended.summary, /later daemon summary/);

    const search = parse(
      await client.callTool({
        name: "memory_search",
        arguments: { query: "Daemon read session" },
      }),
    );
    assert.ok(search.results.some((item) => item.label === "Daemon read session"));

    const digest = parse(
      await client.callTool({ name: "memory_digest", arguments: {} }),
    );
    assert.ok(Array.isArray(digest.themes));
    assert.ok(Array.isArray(digest.unthemedEpisodes));

    const projects = parse(
      await client.callTool({ name: "memory_projects", arguments: {} }),
    );
    assert.ok(projects.projects.some((entry) => entry.id === "project:test"));

    const status = parse(
      await client.callTool({ name: "memory_status", arguments: {} }),
    );
    assert.equal(status.degraded, false);
  } finally {
    if (client) await client.close();
    if (daemon) await daemon.close();
    removeDir(root);
  }
});

test("MCP memory_recall 支援 includePending 與 minCommitSeq", async () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-mcp-barrier-"));
  const db = join(root, "memory.db");
  let daemon;
  let client;
  let writer;
  try {
    daemon = await startDaemon({ dbPath: db });
    client = await connect(db, { MEMORYKIT_DAEMON: "auto" });
    writer = await connectDaemon({ dbPath: db });

    daemon.pause();
    const write = writer.write("fact.write", {
      scope: "project:test",
      subject: "pending",
      predicate: "state",
      value: "queued",
    });
    const pending = parse(
      await client.callTool({
        name: "memory_recall",
        arguments: { includePending: true },
      }),
    );
    assert.equal(pending.pending, 1);
    assert.equal(pending.facts[0].pending, true);
    assert.equal(pending.facts[0].value, "queued");

    daemon.resume();
    const committed = await write;
    const barriered = parse(
      await client.callTool({
        name: "memory_recall",
        arguments: { minCommitSeq: committed.commitSeq },
      }),
    );
    assert.equal(barriered.barrier.stale, false);
    assert.ok(
      barriered.facts.some(
        (fact) => fact.value === "queued" && fact.pending !== true,
      ),
    );
  } finally {
    writer?.close();
    if (client) await client.close();
    if (daemon) await daemon.close();
    removeDir(root);
  }
});

test("MCP daemon mode 在 daemon 不在時拒絕寫入，不默默 direct", async () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-mcp-no-daemon-"));
  const db = join(root, "memory.db");
  let client;

  try {
    // 先建立 DB，讓唯讀 store 可以開啟。
    const { MemoryStore } = await import("@memorykit/core");
    new MemoryStore({ path: db }).close();

    client = await connect(db, {
      MEMORYKIT_DAEMON: "auto",
      MEMORYKIT_DAEMON_AUTOSTART: "0",
    });
    const result = await client.callTool({
      name: "memory_fact_write",
      arguments: {
        subject: "daemon",
        predicate: "mode",
        value: "should-fail",
      },
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /DAEMON_UNAVAILABLE/);

    const status = parse(
      await client.callTool({ name: "memory_status", arguments: {} }),
    );
    assert.equal(status.degraded, true);
    assert.equal(status.daemon, null);

    const read = await client.callTool({
      name: "memory_search",
      arguments: { query: "anything" },
    });
    assert.equal(read.isError, true);
    assert.match(read.content[0].text, /DAEMON_UNAVAILABLE/);
  } finally {
    if (client) await client.close();
    removeDir(root);
  }
});

test("MCP daemon mode 會自動啟動 daemon", async () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-mcp-autostart-"));
  const db = join(root, "memory.db");
  let client;
  let daemonClient;
  let daemonPid;

  try {
    client = await connect(db, { MEMORYKIT_DAEMON: "auto" });
    const fact = parse(
      await client.callTool({
        name: "memory_fact_write",
        arguments: {
          subject: "daemon",
          predicate: "autostart",
          value: "yes",
        },
      }),
    );
    assert.equal(fact.value, "yes");

    const status = parse(
      await client.callTool({ name: "memory_status", arguments: {} }),
    );
    assert.equal(status.degraded, false);
    assert.ok(status.daemon?.pid);
    daemonPid = status.daemon.pid;

    daemonClient = await connectDaemon({ dbPath: db });
    await daemonClient.shutdown();
  } finally {
    daemonClient?.close();
    if (client) await client.close();
    await waitForPidExit(daemonPid);
    removeDir(root);
  }
});

test("service 暫停時 MCP 不自動啟動 daemon，write 回 SERVICE_PAUSED", async () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-mcp-paused-"));
  const db = join(root, "memory.db");
  let client;

  try {
    const { MemoryStore, setServicePaused } = await import("@memorykit/core");
    new MemoryStore({ path: db }).close();
    setServicePaused(db, { paused: true, reason: "test", by: "test" });

    client = await connect(db, { MEMORYKIT_DAEMON: "auto" });
    const result = await client.callTool({
      name: "memory_fact_write",
      arguments: { subject: "daemon", predicate: "paused", value: true },
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /SERVICE_PAUSED/);

    const status = parse(
      await client.callTool({ name: "memory_status", arguments: {} }),
    );
    assert.equal(status.paused, true);
  } finally {
    if (client) await client.close();
    const { setServicePaused } = await import("@memorykit/core");
    setServicePaused(db, { paused: false, by: "test" });
    removeDir(root);
  }
});

test("兩個 MCP server 同時 auto-start 共用同一個 daemon", async () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-mcp-concurrent-"));
  const db = join(root, "memory.db");
  let a;
  let b;
  let daemonClient;
  let daemonPid;

  try {
    [a, b] = await Promise.all([
      connect(db, { MEMORYKIT_DAEMON: "auto" }),
      connect(db, { MEMORYKIT_DAEMON: "auto" }),
    ]);

    const [first, second] = await Promise.all([
      a.callTool({
        name: "memory_fact_write",
        arguments: { subject: "concurrent", predicate: "a", value: 1 },
      }),
      b.callTool({
        name: "memory_fact_write",
        arguments: { subject: "concurrent", predicate: "b", value: 2 },
      }),
    ]);
    assert.equal(parse(first).value, 1);
    assert.equal(parse(second).value, 2);

    const statusA = parse(
      await a.callTool({ name: "memory_status", arguments: {} }),
    );
    const statusB = parse(
      await b.callTool({ name: "memory_status", arguments: {} }),
    );
    assert.equal(statusA.daemon.instanceId, statusB.daemon.instanceId);
    assert.ok(statusA.queue.committed >= 2);
    daemonPid = statusA.daemon.pid;

    daemonClient = await connectDaemon({ dbPath: db });
    await daemonClient.shutdown();
  } finally {
    daemonClient?.close();
    if (a) await a.close();
    if (b) await b.close();
    await waitForPidExit(daemonPid);
    removeDir(root);
  }
});

test("daemon 重啟後 MCP 自動重連，不需重啟 host", async () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-mcp-reconnect-"));
  const db = join(root, "memory.db");
  let client;
  let control;
  let firstPid;
  let secondPid;

  try {
    client = await connect(db, { MEMORYKIT_DAEMON: "auto" });
    const before = parse(
      await client.callTool({ name: "memory_status", arguments: {} }),
    );
    assert.ok(before.daemon?.instanceId);
    firstPid = before.daemon.pid;

    control = await connectDaemon({ dbPath: db });
    await control.shutdown();
    control.close();
    await waitForPidExit(firstPid);
    await new Promise((resolve) => setTimeout(resolve, 150));

    const written = parse(
      await client.callTool({
        name: "memory_fact_write",
        arguments: { subject: "daemon", predicate: "reconnect", value: "ok" },
      }),
    );
    assert.equal(written.value, "ok");

    const after = parse(
      await client.callTool({ name: "memory_status", arguments: {} }),
    );
    assert.notEqual(after.daemon.instanceId, before.daemon.instanceId);
    secondPid = after.daemon.pid;

    control = await connectDaemon({ dbPath: db });
    await control.shutdown();
  } finally {
    control?.close();
    if (client) await client.close();
    await waitForPidExit(secondPid);
    removeDir(root);
  }
});
