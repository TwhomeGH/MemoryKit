import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import { MemoryStore, readHostLogs, setServicePaused } from "@memorykit/core";

import plugin from "../src/index.js";
import bundledPlugin from "../dist/index.js";

function fakeContext({ dbPath, directory, capture }) {
  const puts = [];
  let promptHook;
  let idleHook;
  const contextMessages = [];
  const ctx = {
    options: { dbPath, capture },
    location: { directory, project: { canonical: directory } },
    session: {
      hook: async (name, callback) => {
        if (name === "prompt") promptHook = callback;
        else if (name === "experimental.idle") idleHook = callback;
        else assert.fail(`unexpected hook: ${name}`);
        return { dispose() {} };
      },
      context: async () => contextMessages,
      instructions: {
        entry: {
          put: async (input) => {
            puts.push(input);
          },
        },
      },
    },
  };
  return {
    ctx,
    puts,
    contextMessages,
    fire: (sessionID) => promptHook({ sessionID }),
    fireIdle: (sessionID, background = []) =>
      idleHook({ sessionID, background }),
  };
}

test("bundle 可獨立載入，且與 source plugin 相同 id", () => {
  assert.equal(bundledPlugin.id, plugin.id);
  assert.equal(typeof bundledPlugin.setup, "function");
});

test("第一個 prompt 會注入 resume context，同一 session 不重複", async () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-plugin-"));
  const repo = join(root, "plugin-demo");

  try {
    mkdirSync(join(repo, ".git"), { recursive: true });
    const dbPath = join(root, "memory.db");
    const scope = `project:${basename(repo)}`;

    const store = new MemoryStore({ path: dbPath });
    store.writeFact({
      scope,
      subject: "e2e",
      predicate: "marker",
      value: "MK_PLUGIN_MARKER",
    });
    store.close();

    const { ctx, puts, fire } = fakeContext({ dbPath, directory: repo });
    const dispose = await plugin.setup(ctx);

    try {
      await fire("ses_one");
      assert.equal(puts.length, 1);
      assert.equal(puts[0].sessionID, "ses_one");
      assert.equal(puts[0].key, "memorykit-context");
      assert.match(puts[0].value, /MK_PLUGIN_MARKER/);
      assert.match(puts[0].value, new RegExp(`scope: ${scope}`));

      await fire("ses_one");
      assert.equal(puts.length, 1, "同一 session 只注入一次");

      await fire("ses_two");
      assert.equal(puts.length, 2);
    } finally {
      await dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("同一 session 的 resume 變更時會刷新，不重複注入相同內容", async () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-plugin-refresh-"));
  const repo = join(root, "refresh-demo");

  try {
    mkdirSync(join(repo, ".git"), { recursive: true });
    const dbPath = join(root, "memory.db");
    const scope = `project:${basename(repo)}`;
    const initial = new MemoryStore({ path: dbPath });
    initial.writeFact({
      scope,
      subject: "refresh",
      predicate: "marker",
      value: "FIRST_VALUE",
    });
    initial.close();

    const { ctx, puts, fire } = fakeContext({ dbPath, directory: repo });
    const dispose = await plugin.setup(ctx);
    try {
      await fire("ses_refresh");
      assert.equal(puts.length, 1);
      assert.match(puts[0].value, /FIRST_VALUE/);

      await fire("ses_refresh");
      assert.equal(puts.length, 1);

      const writer = new MemoryStore({ path: dbPath });
      writer.writeFact({
        scope,
        subject: "refresh",
        predicate: "marker",
        value: "SECOND_VALUE",
        supersedes: writer.recall({ scope, limit: 10 })[0].id,
      });
      writer.close();

      await fire("ses_refresh");
      assert.equal(puts.length, 2);
      assert.match(puts[1].value, /SECOND_VALUE/);
      const logs = readHostLogs(dbPath, { limit: 10 });
      assert.ok(logs.some((entry) => entry.code === "plugin.refreshed"));
    } finally {
      await dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("沒有資料的 scope 不注入空 context", async () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-plugin-empty-"));
  const repo = join(root, "empty-demo");

  try {
    mkdirSync(join(repo, ".git"), { recursive: true });
    const dbPath = join(root, "memory.db");
    const store = new MemoryStore({ path: dbPath });
    store.close();

    const { ctx, puts, fire } = fakeContext({ dbPath, directory: repo });
    const dispose = await plugin.setup(ctx);

    try {
      await fire("ses_empty");
      assert.equal(puts.length, 0);

      const writer = new MemoryStore({ path: dbPath });
      writer.writeFact({
        scope: `project:${basename(repo)}`,
        subject: "late",
        predicate: "data",
        value: "ARRIVED_LATER",
      });
      writer.close();

      await fire("ses_empty");
      assert.equal(puts.length, 1);
      assert.match(puts[0].value, /ARRIVED_LATER/);
    } finally {
      await dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("experimental.idle 捕捉最後 assistant 訊息，同一訊息不重複", async () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-plugin-idle-"));
  const repo = join(root, "idle-demo");

  try {
    mkdirSync(join(repo, ".git"), { recursive: true });
    const dbPath = join(root, "memory.db");
    const captured = [];
    const { ctx, contextMessages, fireIdle } = fakeContext({
      dbPath,
      directory: repo,
      capture: async (input) => captured.push(input),
    });
    contextMessages.push({
      id: "msg_assistant",
      type: "assistant",
      model: { providerID: "deepseek", id: "deepseek-flash" },
      content: [{ type: "text", text: "§999§ OpenCode 自動 journal 測試" }],
    });

    const dispose = await plugin.setup(ctx);
    try {
      await fireIdle("ses_idle");
      assert.equal(captured.length, 1);
      assert.equal(captured[0].sessionID, "ses_idle");
      assert.equal(captured[0].message, "OpenCode 自動 journal 測試");
      assert.equal(captured[0].messageId, "msg_assistant");

      await fireIdle("ses_idle");
      assert.equal(captured.length, 1, "同一 assistant 訊息只捕捉一次");

      contextMessages.push({
        id: "msg_machine",
        type: "assistant",
        content: [{ type: "text", text: '{"suggestions":[]}' }],
      });
      await fireIdle("ses_idle");
      assert.equal(captured.length, 1, "純 JSON 機器訊息不捕捉");

      contextMessages.push({
        id: "msg_compaction",
        type: "assistant",
        summary: true,
        content: [
          { type: "text", text: "<output><compartments>internal</compartments></output>" },
        ],
      });
      await fireIdle("ses_idle");
      assert.equal(captured.length, 1, "compaction 內部輸出不捕捉");
    } finally {
      await dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("service 暫停時 plugin 不注入 resume", async () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-plugin-paused-"));
  const repo = join(root, "paused-demo");

  try {
    mkdirSync(join(repo, ".git"), { recursive: true });
    const dbPath = join(root, "memory.db");
    const store = new MemoryStore({ path: dbPath });
    store.writeFact({
      scope: `project:${basename(repo)}`,
      subject: "e2e",
      predicate: "marker",
      value: "SHOULD_NOT_APPEAR",
    });
    store.close();
    setServicePaused(dbPath, { paused: true, reason: "test", by: "test" });

    const { ctx, puts, fire } = fakeContext({ dbPath, directory: repo });
    const dispose = await plugin.setup(ctx);
    try {
      await fire("ses_paused");
      assert.equal(puts.length, 0);
      const hostLogs = readHostLogs(dbPath, { limit: 10 });
      assert.ok(hostLogs.some((entry) => entry.code === "plugin.paused"));
    } finally {
      await dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
