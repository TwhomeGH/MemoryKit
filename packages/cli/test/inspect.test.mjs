import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { startInspectServer } from "../src/inspect.mjs";

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "memorykit-inspect-"));
  const logs = [
    {
      ts: "2026-12-01T10:00:00.000Z",
      level: "info",
      code: "daemon.start",
      component: "daemon",
      message: "daemon started",
      source: "daemon",
    },
    {
      ts: "2026-12-01T10:01:00.000Z",
      level: "error",
      code: "queue.full",
      component: "daemon",
      message: "queue full",
      source: "daemon",
    },
    {
      ts: "2026-12-01T10:02:00.000Z",
      level: "warn",
      code: "plugin.failed",
      component: "plugin",
      message: "plugin failed",
      source: "host",
    },
  ];
  const logsText = logs.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
  writeFileSync(join(root, "logs.jsonl"), logsText);
  writeFileSync(
    join(root, "info.json"),
    JSON.stringify({ version: "0.1.0", revision: "abc123", channel: "test" }),
  );
  writeFileSync(
    join(root, "manifest.json"),
    JSON.stringify({
      reportVersion: 1,
      build: { revision: "abc123", channel: "test" },
      files: {
        logs: { name: "logs.jsonl", sha256: sha256(logsText) },
        info: { name: "info.json", sha256: sha256(JSON.stringify({ version: "0.1.0", revision: "abc123", channel: "test" })) },
      },
    }),
  );
  return root;
}

test("inspect 讀取 report，提供 summary、logs 篩選與 hash 驗證", async () => {
  const root = fixture();
  let viewer;
  try {
    viewer = await startInspectServer({ inputs: [root], port: 0 });
    const summary = await fetch(viewer.url + "api/summary").then((res) => res.json());
    assert.equal(summary.kind, "report");
    assert.equal(summary.logs.total, 3);
    assert.ok(summary.logs.levels.some((entry) => entry.name === "error"));
    assert.equal(summary.reports[0].report.info.revision, "abc123");
    assert.ok(summary.reports[0].verification.every((entry) => entry.ok));

    const filtered = await fetch(
      viewer.url + "api/logs?level=error&context=1&order=asc",
    ).then((res) => res.json());
    assert.equal(filtered.total, 1);
    assert.equal(filtered.lines.filter((line) => line.isMatch).length, 1);
    assert.equal(filtered.lines.find((line) => line.isMatch).code, "queue.full");
    assert.ok(filtered.lines.length >= 2);

    const report = await fetch(viewer.url + "api/report").then((res) => res.json());
    assert.equal(report.reports[0].verification[0].ok, true);

    const page = await fetch(viewer.url);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /MemoryKit 診斷檢視器/);
  } finally {
    if (viewer) await viewer.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("inspect 可讀單一 JSONL，並拒絕不存在的路徑", async () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-inspect-raw-"));
  let viewer;
  try {
    const file = join(root, "daemon.jsonl");
    writeFileSync(
      file,
      JSON.stringify({
        ts: "2026-12-01T10:00:00.000Z",
        level: "info",
        code: "test",
        component: "daemon",
        message: "raw",
      }) + "\n",
    );
    viewer = await startInspectServer({ inputs: file, port: 0 });
    const summary = await fetch(viewer.url + "api/summary").then((res) => res.json());
    assert.equal(summary.kind, "logs");
    assert.equal(summary.logs.total, 1);
    assert.equal(summary.logs.sources[0].name, "daemon");
  } finally {
    if (viewer) await viewer.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  await assert.rejects(
    () => startInspectServer({ inputs: join(root, "missing.jsonl"), port: 0 }),
    /does not exist/,
  );
});
