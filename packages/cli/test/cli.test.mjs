import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { MemoryStore } from "@memorykit/core";

const cli = join(import.meta.dirname, "..", "src", "index.mjs");

function run(args) {
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    env: { ...process.env, MEMORYKIT_DB: "", MEMORYKIT_PROJECT: "" },
  });
}

function withDatabase(callback) {
  const root = mkdtempSync(join(tmpdir(), "memorykit-cli-"));
  const path = join(root, "memory.db");
  try {
    return callback(path, root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("resume 印出目前事實與今天的工作", () => {
  withDatabase((path) => {
    const store = new MemoryStore({ path });
    store.writeFact({
      scope: "project:test",
      subject: "storage",
      predicate: "engine",
      value: "sqlite",
    });
    const startedAt = new Date().toISOString();
    store.createEpisode({
      scope: "project:test",
      title: "實作 resume",
      summary: "補上 CLI 與摘要視圖",
      startedAt,
      endedAt: startedAt,
    });
    store.close();

    const result = run([
      "resume",
      "--db",
      path,
      "--scope",
      "project:test",
      "--time-zone",
      "Asia/Taipei",
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /storage\/engine: sqlite（confidence 1/);
    assert.match(result.stdout, /# MemoryKit resume/);
    assert.match(result.stdout, /實作 resume：補上 CLI 與摘要視圖/);
  });
});

test("status 輸出 DB、scope、schema 版本與筆數", () => {
  withDatabase((path) => {
    const store = new MemoryStore({ path });
    store.writeFact({
      scope: "project:test",
      subject: "storage",
      predicate: "engine",
      value: "sqlite",
    });
    store.close();

    const result = run(["status", "--db", path, "--scope", "project:test"]);
    assert.equal(result.status, 0, result.stderr);
    const status = JSON.parse(result.stdout);
    assert.equal(status.projectScope, "project:test");
    assert.equal(status.stats.facts, 1);
    assert.equal(typeof status.schemaVersion, "number");
  });
});

test("非法時區會回傳失敗與可讀錯誤", () => {
  withDatabase((path) => {
    const result = run([
      "resume",
      "--db",
      path,
      "--scope",
      "project:test",
      "--time-zone",
      "Mars/Olympus",
    ]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /unknown timeZone: Mars\/Olympus/);
  });
});
