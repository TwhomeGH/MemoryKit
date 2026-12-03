import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { MemoryStore } from "@memorykit/core";

import {
  connectDaemon,
  createSpool,
  DaemonAlreadyRunningError,
  daemonStatePath,
  readLogEntries,
  startDaemon,
} from "../src/index.mjs";
import { startHttpStatus } from "../src/http-status.mjs";
import { WriteQueue } from "../src/queue.mjs";


async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function tempDb() {
  const root = mkdtempSync(join(tmpdir(), "memorykit-daemon-"));
  return { root, dbPath: join(root, "memory.db") };
}

test("daemon queue 依序 commit，pending 在 commit 前可見", async () => {
  const { root, dbPath } = tempDb();
  const clients = [];
  let daemon;
  try {
    daemon = await startDaemon({ dbPath });
    const a = await connectDaemon({ dbPath });
    const b = await connectDaemon({ dbPath });
    clients.push(a, b);

    daemon.pause();
    const first = a.write("fact.write", {
      scope: "project:a",
      subject: "queue",
      predicate: "order",
      value: 1,
    });
    const second = b.write("fact.write", {
      scope: "project:b",
      subject: "queue",
      predicate: "order",
      value: 2,
    });

    const pending = await b.pending();
    assert.equal(pending.result.length, 2);
    assert.deepEqual(
      pending.result.map((task) => task.state),
      ["queued", "queued"],
    );
    assert.equal(pending.result[0].submitSeq < pending.result[1].submitSeq, true);

    daemon.resume();
    const [firstResponse, secondResponse] = await Promise.all([first, second]);
    assert.equal(firstResponse.status, "committed");
    assert.equal(secondResponse.status, "committed");
    assert.equal(firstResponse.commitSeq < secondResponse.commitSeq, true);
    assert.equal(firstResponse.result.value, 1);
    assert.equal(secondResponse.result.value, 2);

    const status = await a.status();
    assert.equal(status.result.degraded, false);
    assert.equal(status.result.queue.committed, 2);
    assert.equal(status.result.commit.seq, 2);
    assert.equal(status.result.daemon.instanceId, daemon.instanceId);

    assert.equal((await a.pending()).result.length, 0);
    assert.equal(existsSync(daemonStatePath(dbPath)), true);
    const state = JSON.parse(readFileSync(daemonStatePath(dbPath), "utf8"));
    assert.equal(state.instanceId, daemon.instanceId);
  } finally {
    for (const client of clients) client.close();
    if (daemon) await daemon.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("daemon read barrier 與 pending fact 投影", async () => {
  const { root, dbPath } = tempDb();
  let daemon;
  const clients = [];
  try {
    daemon = await startDaemon({ dbPath });
    const a = await connectDaemon({ dbPath });
    const b = await connectDaemon({ dbPath });
    clients.push(a, b);

    daemon.pause();
    const write = a.write("fact.write", {
      scope: "project:pending-read",
      subject: "queue",
      predicate: "state",
      value: "queued",
    });
    const pending = await b.read("recall", {
      scope: "project:pending-read",
      includePending: true,
    });
    assert.equal(pending.result.pending, 1);
    assert.equal(pending.result.facts[0].pending, true);
    assert.equal(pending.result.facts[0].value, "queued");
    assert.equal(pending.result.barrier.stale, false);

    daemon.resume();
    const committed = await write;
    const barrier = await b.read("recall", {
      scope: "project:pending-read",
      minCommitSeq: committed.commitSeq,
    });
    assert.equal(barrier.result.barrier.stale, false);
    assert.ok(
      barrier.result.facts.some(
        (fact) => fact.value === "queued" && fact.pending !== true,
      ),
    );
  } finally {
    for (const client of clients) client.close();
    await daemon?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("queue waitForCommitSeq 逾時回 stale，不假裝成功", async () => {
  const queue = new WriteQueue({ limit: 5, dispatch: () => {} });
  const result = await queue.waitForCommitSeq(99, 20);
  assert.equal(result.stale, true);
  assert.equal(result.observedSeq, 0);
});

test("queue recentTasks 保留完成與失敗任務的耗時", async () => {
  const queue = new WriteQueue({
    limit: 5,
    dispatch: async (_op, payload) => {
      if (payload.fail === true) {
        const error = new Error("boom");
        error.code = "TEST_FAIL";
        throw error;
      }
      return { id: "ok" };
    },
  });

  const ok = queue.enqueue({
    op: "fact.write",
    payload: { scope: "project:recent" },
  });
  await ok.promise;
  const failed = queue.enqueue({
    op: "fact.write",
    payload: { scope: "project:recent", fail: true },
  });
  await assert.rejects(() => failed.promise);

  const recent = queue.recentTasks("project:recent");
  assert.equal(recent.length, 2);
  assert.equal(recent[0].state, "failed");
  assert.equal(recent[0].errorCode, "TEST_FAIL");
  assert.equal(recent[1].state, "committed");
  assert.ok(Number.isFinite(recent[1].durationMs));
  assert.equal(queue.pending("project:recent").length, 0);
});

test("第二個 daemon 啟動會被 singleton 拒絕", async () => {
  const { root, dbPath } = tempDb();
  let daemon;
  try {
    daemon = await startDaemon({ dbPath });
    await assert.rejects(
      () => startDaemon({ dbPath }),
      DaemonAlreadyRunningError,
    );
  } finally {
    if (daemon) await daemon.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("queue 滿時回 QUEUE_FULL，不丟棄第一個寫入", async () => {
  const { root, dbPath } = tempDb();
  const clients = [];
  let daemon;
  try {
    daemon = await startDaemon({ dbPath, queueLimit: 1 });
    const client = await connectDaemon({ dbPath });
    clients.push(client);

    daemon.pause();
    const first = client.write("fact.write", {
      scope: "project:a",
      subject: "queue",
      predicate: "full",
      value: 1,
    });
    await assert.rejects(
      () =>
        client.write("fact.write", {
          scope: "project:a",
          subject: "queue",
          predicate: "full",
          value: 2,
        }),
      (error) => error.code === "QUEUE_FULL",
    );

    daemon.resume();
    const response = await first;
    assert.equal(response.status, "committed");
    assert.equal(response.result.value, 1);
  } finally {
    for (const client of clients) client.close();
    if (daemon) await daemon.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("未知 op 會失敗並從 pending 移除", async () => {
  const { root, dbPath } = tempDb();
  const clients = [];
  let daemon;
  try {
    daemon = await startDaemon({ dbPath });
    const client = await connectDaemon({ dbPath });
    clients.push(client);

    await assert.rejects(
      () => client.write("unknown.operation", { scope: "project:a" }),
      (error) => error.code === "UNKNOWN_OPERATION",
    );
    assert.equal((await client.pending()).result.length, 0);
  } finally {
    for (const client of clients) client.close();
    if (daemon) await daemon.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("shutdown 後狀態檔移除，client 無法再連線", async () => {
  const { root, dbPath } = tempDb();
  let daemon;
  try {
    daemon = await startDaemon({ dbPath });
    const client = await connectDaemon({ dbPath });
    await client.shutdown();
    client.close();
    await daemon.close();
    assert.equal(existsSync(daemonStatePath(dbPath)), false);
    await assert.rejects(() => connectDaemon({ dbPath, timeoutMs: 200 }));
  } finally {
    if (daemon) await daemon.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("queue 滿且 acceptSpooled 時寫入 spool，replay 後 commit", async () => {
  const { root, dbPath } = tempDb();
  const clients = [];
  let daemon;

  try {
    daemon = await startDaemon({ dbPath, queueLimit: 1 });
    const client = await connectDaemon({ dbPath });
    clients.push(client);
    daemon.pause();

    const first = client.write("fact.write", {
      scope: "project:a",
      subject: "spool",
      predicate: "first",
      value: 1,
    });
    const spooled = await client.write(
      "fact.write",
      {
        scope: "project:a",
        subject: "spool",
        predicate: "second",
        value: 2,
      },
      { acceptSpooled: true },
    );
    assert.equal(spooled.status, "spooled");
    assert.equal(spooled.spooled, true);
    assert.ok(spooled.opId.startsWith("spool_"));

    const status = await client.status();
    assert.equal(status.result.spool.files, 1);
    assert.ok(status.result.spool.bytes > 0);

    daemon.resume();
    await first;
    await new Promise((resolve) => setTimeout(resolve, 50));

    const replayed = await client.spool("replay");
    assert.ok([0, 1].includes(replayed.result.replayed));
    assert.equal(replayed.result.failed, 0);

    const facts = client.read("recall", { scope: "project:a" });
    const result = await facts;
    assert.equal(result.result.length, 2);
  } finally {
    for (const client of clients) client.close();
    if (daemon) await daemon.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("daemon 啟動時會自動重放既有 spool", async () => {
  const { root, dbPath } = tempDb();
  let daemon;
  try {
    const spool = createSpool(dbPath);
    spool.append({
      op: "fact.write",
      payload: {
        scope: "project:replay",
        subject: "spool",
        predicate: "startup",
        value: "replayed",
      },
    });

    daemon = await startDaemon({ dbPath });
    const client = await connectDaemon({ dbPath });
    try {
      const recall = await client.read("recall", { scope: "project:replay" });
      assert.equal(recall.result[0].value, "replayed");
      const status = await client.status();
      assert.equal(status.result.spool.bytes, 0);
    } finally {
      client.close();
    }
  } finally {
    if (daemon) await daemon.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("spool 超過上限回 SPOOL_FULL，不寫入新的 spool 行", async () => {
  const { root, dbPath } = tempDb();
  const clients = [];
  let daemon;

  try {
    daemon = await startDaemon({
      dbPath,
      queueLimit: 1,
      spoolLimitBytes: 1024,
    });
    const client = await connectDaemon({ dbPath });
    clients.push(client);
    daemon.pause();
    const first = client.write("fact.write", {
      scope: "project:a",
      subject: "spool",
      predicate: "first",
      value: 0,
    });

    let full = null;
    for (let index = 1; index <= 20 && full === null; index += 1) {
      try {
        await client.write(
          "fact.write",
          {
            scope: "project:a",
            subject: "spool",
            predicate: `fill_${index}`,
            value: index,
          },
          { acceptSpooled: true },
        );
      } catch (error) {
        full = error;
      }
    }
    assert.equal(full?.code, "SPOOL_FULL");

    const status = await client.status();
    assert.equal(status.result.spool.limit, 1024);
    assert.ok(status.result.spool.bytes <= 1024);

    daemon.resume();
    await first;
  } finally {
    for (const client of clients) client.close();
    if (daemon) await daemon.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("daemon 寫入結構化日誌，stop 也有記錄", async () => {
  const { root, dbPath } = tempDb();
  let daemon;
  try {
    daemon = await startDaemon({ dbPath });
    const startEntries = readLogEntries(dbPath, { limit: 10 });
    assert.ok(startEntries.some((entry) => entry.code === "daemon.start"));
    assert.ok(startEntries.every((entry) => entry.instanceId));

    await daemon.close();
    daemon = null;
    const stopEntries = readLogEntries(dbPath, { limit: 20 });
    assert.ok(stopEntries.some((entry) => entry.code === "daemon.stop"));
  } finally {
    if (daemon) await daemon.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("同一個 opId 經 daemon 重複送出只 commit 一次", async () => {
  const { root, dbPath } = tempDb();
  const clients = [];
  let daemon;
  try {
    daemon = await startDaemon({ dbPath });
    const client = await connectDaemon({ dbPath });
    clients.push(client);

    const first = await client.write(
      "fact.write",
      {
        scope: "project:idem",
        subject: "daemon",
        predicate: "marker",
        value: "first",
      },
      { opId: "op_daemon_idem" },
    );
    const second = await client.write(
      "fact.write",
      {
        scope: "project:idem",
        subject: "daemon",
        predicate: "marker",
        value: "second",
      },
      { opId: "op_daemon_idem" },
    );
    assert.equal(second.result.id, first.result.id);
    assert.equal(second.result.value, "first");

    const recall = await client.read("recall", { scope: "project:idem" });
    assert.equal(recall.result.length, 1);
  } finally {
    for (const client of clients) client.close();
    if (daemon) await daemon.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("spool replay 使用原 opId，已 commit 的寫入不會重複", async () => {
  const { root, dbPath } = tempDb();
  let daemon;
  try {
    daemon = await startDaemon({ dbPath });
    const client = await connectDaemon({ dbPath });
    try {
      await client.write(
        "fact.write",
        {
          scope: "project:replay-idem",
          subject: "spool",
          predicate: "marker",
          value: "committed",
        },
        { opId: "op_spool_idem" },
      );
    } finally {
      client.close();
    }

    const spool = createSpool(dbPath);
    spool.append({
      opId: "op_spool_idem",
      op: "fact.write",
      payload: {
        scope: "project:replay-idem",
        subject: "spool",
        predicate: "marker",
        value: "duplicate",
      },
    });
    const replayed = await daemon.replaySpool();
    assert.equal(replayed.failed, 0);

    const reader = await connectDaemon({ dbPath });
    try {
      const recall = await reader.read("recall", { scope: "project:replay-idem" });
      assert.equal(recall.result.length, 1);
      assert.equal(recall.result[0].value, "committed");
    } finally {
      reader.close();
    }
  } finally {
    if (daemon) await daemon.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("HTTP status API 回傳 status/tasks/scopes，SSE 先送 snapshot", async () => {
  const { root, dbPath } = tempDb();
  let daemon;
  try {
    daemon = await startDaemon({ dbPath, httpPort: 0 });
    const info = daemon.http();
    assert.ok(info?.url);

    const status = await fetch(`${info.url}/api/status`).then((res) => res.json());
    assert.equal(status.daemon.pid, daemon.pid);
    assert.equal(status.source, "daemon");
    assert.ok(status.db.bytes > 0);
    assert.equal(status.http.enabled, true);
    assert.equal(typeof status.metrics.writes.completed, "number");
    assert.equal(typeof status.metrics.reads.latency.count, "number");

    const health = await fetch(`${info.url}/healthz`).then((res) => res.json());
    assert.equal(health.ok, true);
    const version = await fetch(`${info.url}/api/version`).then((res) => res.json());
    assert.equal(version.apiVersion, 1);
    assert.ok(
      version.build === null || typeof version.build.revision === "string",
    );

    const dashboard = await fetch(`${info.url}/`);
    assert.equal(dashboard.status, 200);
    const dashboardHtml = await dashboard.text();
    assert.match(dashboardHtml, /MemoryKit Console/);
    assert.match(dashboardHtml, /db-path-toggle/);
    assert.match(dashboardHtml, /db-path-full/);
    assert.match(dashboardHtml, /build-version/);
    assert.match(dashboardHtml, /metrics-write-p50/);
    assert.match(dashboardHtml, /settings-remote/);
    assert.match(dashboardHtml, /footer-host/);
    const app = await fetch(`${info.url}/assets/dashboard/app.js`);
    assert.equal(app.status, 200);
    const appText = await app.text();
    assert.match(appText, /EventSource/);
    assert.match(appText, /\/api\/version/);
    assert.match(appText, /metrics-write-p50/);

    const tasks = await fetch(`${info.url}/api/tasks`).then((res) => res.json());
    assert.deepEqual(tasks.tasks, []);

    createSpool(dbPath).append({
      op: "fact.write",
      payload: {
        scope: "project:http",
        subject: "spool",
        predicate: "marker",
        value: "queued",
      },
    });
    const spooledTasks = await fetch(
      `${info.url}/api/tasks?state=spooled&scope=project:http`,
    ).then((res) => res.json());
    assert.equal(spooledTasks.tasks.length, 1);
    assert.equal(spooledTasks.tasks[0].state, "spooled");
    assert.equal(spooledTasks.tasks[0].preview, null);

    const scopes = await fetch(`${info.url}/api/scopes`).then((res) => res.json());
    assert.ok(Array.isArray(scopes.scopes));

    const client = await connectDaemon({ dbPath });
    await client.write("fact.write", {
      scope: "project:http",
      subject: "api",
      predicate: "marker",
      value: "sse",
    });
    await client.write("fact.write", {
      scope: "project:http",
      subject: "api",
      predicate: "second",
      value: "cursor",
    });
    client.close();

    const recentTasks = await fetch(
      `${info.url}/api/tasks?state=committed&scope=project:http`,
    ).then((res) => res.json());
    assert.ok(recentTasks.recent.length >= 2);
    assert.equal(recentTasks.recent[0].state, "committed");
    assert.ok(Number.isFinite(recentTasks.recent[0].durationMs));
    assert.ok(Number.isFinite(recentTasks.recent[0].executionMs));

    const memory = await fetch(
      `${info.url}/api/memory?scope=project:http&type=facts`,
    ).then((res) => res.json());
    assert.ok(
      memory.items.some(
        (fact) => fact.subject === "api" && fact.value === "sse",
      ),
    );
    const detail = await fetch(
      `${info.url}/api/memory/item?type=fact&id=${encodeURIComponent(memory.items[0].id)}&scope=project:http`,
    ).then((res) => res.json());
    assert.equal(detail.type, "fact");
    assert.equal(detail.item.id, memory.items[0].id);
    const missingDetail = await fetch(
      `${info.url}/api/memory/item?type=fact&id=missing&scope=project:http`,
    );
    assert.equal(missingDetail.status, 404);
    const firstPage = await fetch(
      `${info.url}/api/memory?scope=project:http&type=facts&limit=1`,
    ).then((res) => res.json());
    assert.equal(firstPage.items.length, 1);
    assert.ok(firstPage.nextCursor);
    const secondPage = await fetch(
      `${info.url}/api/memory?scope=project:http&type=facts&limit=1&cursor=${encodeURIComponent(firstPage.nextCursor)}`,
    ).then((res) => res.json());
    assert.equal(secondPage.items.length, 1);
    assert.notEqual(secondPage.items[0].id, firstPage.items[0].id);
    const badMemory = await fetch(
      `${info.url}/api/memory?scope=project:http&type=unknown`,
    );
    assert.equal(badMemory.status, 400);

    const replayResponse = await fetch(`${info.url}/api/events?sinceSeq=0`);
    const replayReader = replayResponse.body.getReader();
    let replayText = "";
    for (let index = 0; index < 5 && !replayText.includes("event: event"); index += 1) {
      const chunk = await replayReader.read();
      replayText += new TextDecoder().decode(chunk.value);
    }
    assert.match(replayText, /event: event/);
    assert.match(replayText, /"kind":"commit"/);
    await replayReader.cancel();

    const controller = new AbortController();
    const response = await fetch(`${info.url}/api/events`, {
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const chunk = await reader.read();
    const text = new TextDecoder().decode(chunk.value);
    assert.match(text, /event: snapshot/);
    controller.abort();
  } finally {
    if (daemon) await daemon.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("dashboard 遠端請求必須配對，token 撤銷後立即失效", async () => {
  const store = new MemoryStore();
  const http = await startHttpStatus({
    host: "127.0.0.1",
    port: 0,
    getStatus: () => ({ apiVersion: 1, generatedAt: new Date().toISOString() }),
    getTasks: () => ({ tasks: [], total: 0 }),
    getScopes: () => ({ scopes: [] }),
    subscribe: () => () => {},
    auth: {
      localTrust: false,
      trustProxy: true,
      isLocal: () => false,
      authenticate: (token, req) =>
        store.authenticateDashboardDevice({
          token,
          ip: req.socket.remoteAddress,
          userAgent: req.headers["user-agent"] ?? null,
        }),
      pair: ({ code, label }, req) =>
        store.pairDashboardDevice({
          code,
          label,
          ip: req.socket.remoteAddress,
          userAgent: req.headers["user-agent"] ?? null,
        }),
    },
  });
  try {
    const base = `http://127.0.0.1:${http.port}`;
    assert.equal((await fetch(`${base}/api/status`)).status, 401);
    const redirect = await fetch(`${base}/`, { redirect: "manual" });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get("location"), "/pair");
    assert.equal((await fetch(`${base}/pair`)).status, 200);

    const pairing = store.createDashboardPairingCode({ label: "Tablet" });
    const wrong = await fetch(`${base}/api/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: pairing.code === "000000" ? "000001" : "000000" }),
    });
    assert.equal(wrong.status, 400);

    const paired = await fetch(`${base}/api/pair`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-proto": "https",
      },
      body: JSON.stringify({ code: pairing.code, label: "Tablet" }),
    });
    assert.equal(paired.status, 201);
    const cookie = paired.headers.get("set-cookie");
    assert.match(cookie, /mk_device=/);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Secure/);
    const body = await paired.json();
    assert.equal(body.device.label, "Tablet");
    assert.equal(body.token, undefined);

    const authorized = await fetch(`${base}/api/status`, {
      headers: { cookie: cookie.split(";")[0] },
    });
    assert.equal(authorized.status, 200);

    store.revokeDashboardDevice(body.device.id);
    const revoked = await fetch(`${base}/api/status`, {
      headers: { cookie: cookie.split(";")[0] },
    });
    assert.equal(revoked.status, 401);
  } finally {
    await http.close();
    store.close();
  }
});

test("dashboard 本機 admin 可列 devices、產生配對碼與撤銷", async () => {
  const store = new MemoryStore();
  const auth = {
    localTrust: true,
    isLocal: () => true,
    authenticate: (token) => store.authenticateDashboardDevice({ token }),
    pair: ({ code, label }) => store.pairDashboardDevice({ code, label }),
    getDevices: () => store.listDashboardDevices(),
    getAudit: (limit) => store.listDashboardAudit({ limit }),
    createPairingCode: ({ ttlMinutes, label, replacesDeviceId }) =>
      store.createDashboardPairingCode({ ttlMinutes, label, replacesDeviceId }),
    revokeDevice: (id) => store.revokeDashboardDevice(id),
    revokeAllDevices: () => store.revokeAllDashboardDevices(),
  };
  const http = await startHttpStatus({
    host: "127.0.0.1",
    port: 0,
    getStatus: () => ({ apiVersion: 1, generatedAt: new Date().toISOString() }),
    getTasks: () => ({ tasks: [], total: 0 }),
    getScopes: () => ({ scopes: [] }),
    subscribe: () => () => {},
    auth,
  });
  try {
    const base = `http://127.0.0.1:${http.port}`;
    const empty = await fetch(`${base}/api/devices`);
    assert.equal(empty.status, 200);
    assert.deepEqual((await empty.json()).devices, []);

    const created = await fetch(`${base}/api/pairing-code`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ttlMinutes: 5, label: "Local UI" }),
    });
    assert.equal(created.status, 201);
    const pairing = await created.json();
    assert.match(pairing.code, /^\d{6}$/);

    const paired = await fetch(`${base}/api/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: pairing.code, label: "Local UI" }),
    });
    assert.equal(paired.status, 201);
    const device = (await paired.json()).device;

    const listed = await fetch(`${base}/api/devices`);
    const devices = (await listed.json()).devices;
    assert.equal(devices.length, 1);
    assert.equal(devices[0].id, device.id);

    const replacementCreated = await fetch(`${base}/api/pairing-code`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ replacesDeviceId: device.id }),
    });
    assert.equal(replacementCreated.status, 201);
    const replacementCode = await replacementCreated.json();
    assert.equal(replacementCode.replacesDeviceId, device.id);

    const replacementPaired = await fetch(`${base}/api/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: replacementCode.code }),
    });
    assert.equal(replacementPaired.status, 201);
    const replacementBody = await replacementPaired.json();
    assert.equal(replacementBody.replacedDeviceId, device.id);
    assert.equal(replacementBody.device.label, device.label);
    const replacementDevice = replacementBody.device;

    const afterReplacement = (
      await (await fetch(`${base}/api/devices`)).json()
    ).devices;
    assert.equal(afterReplacement.length, 2);
    assert.ok(afterReplacement.find((entry) => entry.id === device.id).revokedAt);
    assert.equal(
      afterReplacement.find((entry) => entry.id === replacementDevice.id).revokedAt,
      null,
    );

    const revoked = await fetch(
      `${base}/api/devices/${replacementDevice.id}/revoke`,
      {
        method: "POST",
      },
    );
    assert.equal(revoked.status, 200);
    const after = await fetch(`${base}/api/devices`);
    assert.ok((await after.json()).devices[0].revokedAt);

    const audit = await fetch(`${base}/api/devices/audit?limit=20`);
    assert.equal(audit.status, 200);
    const entries = (await audit.json()).entries;
    const actions = entries.map((entry) => entry.action);
    assert.ok(actions.includes("pairing.created"));
    assert.ok(actions.includes("pairing.succeeded"));
    assert.ok(actions.includes("device.revoked"));
    assert.ok(
      entries.some(
        (entry) =>
          entry.action === "device.revoked" &&
          entry.deviceId === device.id &&
          entry.detail.reason === "replaced",
      ),
    );
    assert.equal(JSON.stringify(entries).includes(pairing.code), false);
  } finally {
    await http.close();
    store.close();
  }
});

test("dashboard settings 只允許本機 admin，變更會寫入 config", async () => {
  const { root, dbPath } = tempDb();
  const configPath = join(root, "config.json");
  const previousConfig = process.env.MEMORYKIT_CONFIG;
  process.env.MEMORYKIT_CONFIG = configPath;
  let daemon;
  try {
    daemon = await startDaemon({
      dbPath,
      httpHost: "127.0.0.1",
      httpPort: 0,
    });
    const base = `http://127.0.0.1:${daemon.http().port}`;
    const read = await fetch(`${base}/api/settings`);
    assert.equal(read.status, 200);
    const initial = await read.json();
    assert.equal(initial.settings.port, daemon.http().port);
    assert.equal(initial.settings.dbPath, dbPath);

    const write = await fetch(`${base}/api/settings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ trustProxy: true }),
    });
    assert.equal(write.status, 200);
    assert.equal((await write.json()).status, "applied");

    const unsafe = await fetch(`${base}/api/settings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ localTrust: false }),
    });
    assert.equal(unsafe.status, 400);

    const after = await fetch(`${base}/api/settings`);
    const afterSettings = (await after.json()).settings;
    assert.equal(afterSettings.trustProxy, true);
    assert.equal(afterSettings.localTrust, true);
    assert.equal(existsSync(configPath), true);
    assert.equal(readFileSync(configPath, "utf8").includes('"trustProxy": true'), true);
  } finally {
    await daemon?.close();
    if (previousConfig === undefined) delete process.env.MEMORYKIT_CONFIG;
    else process.env.MEMORYKIT_CONFIG = previousConfig;
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("dashboard settings 變更 port 會 live rebind，config 寫入新 port", async () => {
  const { root, dbPath } = tempDb();
  const configPath = join(root, "config.json");
  const previousConfig = process.env.MEMORYKIT_CONFIG;
  process.env.MEMORYKIT_CONFIG = configPath;
  let daemon;
  try {
    daemon = await startDaemon({
      dbPath,
      httpHost: "127.0.0.1",
      httpPort: 0,
    });
    const oldPort = daemon.http().port;
    const newPort = await freePort();
    const response = await fetch(`http://127.0.0.1:${oldPort}/api/settings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ port: newPort }),
    });
    assert.equal(response.status, 202);
    assert.equal((await response.json()).status, "applying");

    await new Promise((resolve) => setTimeout(resolve, 400));
    const rebound = await fetch(`http://127.0.0.1:${newPort}/api/settings`);
    assert.equal(rebound.status, 200);
    const settings = (await rebound.json()).settings;
    assert.equal(settings.port, newPort);
    assert.equal(readFileSync(configPath, "utf8").includes(`"port": ${newPort}`), true);
  } finally {
    await daemon?.close();
    if (previousConfig === undefined) delete process.env.MEMORYKIT_CONFIG;
    else process.env.MEMORYKIT_CONFIG = previousConfig;
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("daemon 指標記錄 write／read 延遲與樣本窗口", async () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-metrics-"));
  const db = join(root, "memory.db");
  let daemon;
  let client;

  try {
    daemon = await startDaemon({ dbPath: db });
    client = await connectDaemon({ dbPath: db });
    await client.write(
      "fact.write",
      {
        scope: "project:test",
        subject: "metrics",
        predicate: "write",
        value: "recorded",
      },
      { opId: "op_metrics_test" },
    );
    await client.read("search", {
      scope: "project:test",
      query: "metrics",
      limit: 5,
    });

    const status = (await client.status()).result;
    assert.ok(status.metrics.writes.completed >= 1);
    assert.ok(status.metrics.writes.execution.count >= 1);
    assert.ok(status.metrics.writes.queueWait.count >= 1);
    assert.ok(status.metrics.reads.latency.count >= 1);
    assert.ok(status.metrics.reads.byOperation.search >= 1);
    assert.equal(status.metrics.window.limit, 1000);
  } finally {
    client?.close();
    if (daemon) await daemon.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
