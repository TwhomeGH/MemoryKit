import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import { MemoryStore, createHostLogger, readHostLogs, setServicePaused } from "@memorykit/core";
import { createSpool } from "@memorykit/daemon";

const cli = join(import.meta.dirname, "..", "src", "index.mjs");

function run(args) {
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    env: { ...process.env, MEMORYKIT_DB: "", MEMORYKIT_PROJECT: "" },
  });
}

function runWithEnv(args, extraEnv) {
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    env: { ...process.env, MEMORYKIT_DB: "", MEMORYKIT_PROJECT: "", ...extraEnv },
  });
}

function runHook(args, payload) {
  return spawnSync(process.execPath, [cli, ...args], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: { ...process.env, MEMORYKIT_DB: "", MEMORYKIT_PROJECT: "" },
  });
}

function runHookWithEnv(args, payload, extraEnv) {
  return spawnSync(process.execPath, [cli, ...args], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: {
      ...process.env,
      MEMORYKIT_DB: "",
      MEMORYKIT_PROJECT: "",
      ...extraEnv,
    },
  });
}

function withDatabase(callback) {
  const root = mkdtempSync(join(tmpdir(), "memorykit-cli-"));
  const path = join(root, "memory.db");
  try {
    return callback(path, root);
  } finally {
    rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
}

test("archive 產生可驗證快照且不改動資料", () => {
  withDatabase((path, root) => {
    const store = new MemoryStore({ path });
    store.appendEvent({
      scope: "project:test",
      kind: "note",
      payload: { text: "keep me" },
    });
    store.writeFact({
      scope: "project:test",
      subject: "storage",
      predicate: "engine",
      value: "sqlite",
    });
    const at = new Date().toISOString();
    store.createEpisode({
      scope: "project:test",
      title: "Archive me",
      summary: "snapshot",
      startedAt: at,
      endedAt: at,
    });
    const before = store.stats();
    store.close();

    const output = join(root, "archives");
    const result = run(["archive", "--db", path, "--output", output]);
    assert.equal(result.status, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    const manifest = summary.manifest;

    assert.equal(existsSync(join(summary.directory, "memory.json")), true);
    assert.equal(existsSync(join(summary.directory, "manifest.json")), true);

    const json = readFileSync(join(summary.directory, "memory.json"), "utf8");
    assert.equal(
      createHash("sha256").update(json).digest("hex"),
      manifest.sha256,
    );
    const data = JSON.parse(json);
    assert.equal(data.facts.length, manifest.counts.facts);
    assert.equal(data.events.length, manifest.counts.events);
    assert.equal(data.episodes.length, manifest.counts.episodes);

    const reopened = new MemoryStore({ path });
    assert.deepEqual(reopened.stats(), before);
    assert.equal(reopened.getArchiveInfo().path, summary.directory);
    assert.equal(reopened.getArchiveInfo().hash, manifest.sha256);
    reopened.close();
  });
});


test("info 顯示 build、revision 與 protocol，且不建立 DB", () => {
  withDatabase((path) => {
    const result = run(["info", "--db", path, "--json"]);
    assert.equal(result.status, 0, result.stderr);
    const info = JSON.parse(result.stdout);
    assert.equal(info.version, "0.1.0");
    assert.ok(info.revision);
    assert.ok(info.builtAt);
    assert.equal(info.protocol.statusApiVersion, 1);
    assert.equal(typeof info.protocol.schemaVersion, "number");
    assert.ok(info.protocol.mcpProtocolVersion);
    assert.equal(info.database.exists, false);
    assert.equal(existsSync(path), false);

    const text = run(["info", "--db", path]);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /revision:/);
    assert.match(text.stdout, /status API 1/);
    assert.match(text.stdout, /schema 9/);
  });
});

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
    assert.equal(status.apiVersion, 1);
    assert.equal(status.degraded, true);
    assert.ok(status.db.bytes > 0);
    assert.equal(status.queue, null);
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

test("在子目錄啟動仍解析到 repo root 的 scope", () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-cli-scope-"));
  const repo = join(root, "MemoryKit");
  const db = join(repo, "data", "memory.db");

  try {
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, "packages", "core"), { recursive: true });

    const result = spawnSync(process.execPath, [cli, "status", "--db", db], {
      cwd: join(repo, "packages", "core"),
      encoding: "utf8",
      env: { ...process.env, MEMORYKIT_PROJECT: "" },
    });
    assert.equal(result.status, 0, result.stderr);
    const status = JSON.parse(result.stdout);
    assert.equal(status.projectScope, "project:memorykit");
    assert.equal(status.scopeExists, false);
  } finally {
    rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
});

test("--best-effort 在錯誤時仍以 0 結束，並把診斷寫到 stderr", () => {
  withDatabase((path) => {
    const result = run([
      "resume",
      "--db",
      path,
      "--scope",
      "project:test",
      "--time-zone",
      "Mars/Olympus",
      "--best-effort",
    ]);
    assert.equal(result.status, 0);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /unknown timeZone: Mars\/Olympus/);
  });
});

test("--omit-if-empty 在空 scope 時輸出空字串", () => {
  withDatabase((path) => {
    const result = run([
      "resume",
      "--db",
      path,
      "--scope",
      "project:empty",
      "--omit-if-empty",
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
  });
});

test("codex-hook 把 Stop 摘要寫成 event，並遮蔽 secret", () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-cli-hook-"));
  const repo = join(root, "hook-demo");
  const path = join(root, "memory.db");

  try {
    mkdirSync(join(repo, ".git"), { recursive: true });
    const message = "done sk-abcdefghijklmnop\nsecond line";
    const result = runHook(["codex-hook", "--db", path], {
      hook_event_name: "Stop",
      session_id: "ses_1",
      turn_id: "turn_1",
      cwd: repo,
      model: "gpt-6-astra",
      last_assistant_message: message,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");

    const store = new MemoryStore({ path });
    const events = store.listEvents({ scope: `project:${basename(repo)}` });
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, "turn.summary");
    assert.match(events[0].payload.message, /\[REDACTED\]/);
    assert.doesNotMatch(events[0].payload.message, /sk-abcdefghijklmnop/);
    assert.equal(events[0].payload.messageChars, message.length);
    const episodes = store.listEpisodes({ scope: `project:${basename(repo)}` });
    assert.equal(episodes.length, 1);
    assert.equal(episodes[0].source, "codex-hook");
    assert.match(episodes[0].summary, /\[REDACTED\]/);
    store.close();
  } finally {
    rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
});

test("codex-hook 同一 session 連續 Stop 只建立一個 episode 並 append 新摘要", () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-cli-auto-"));
  const repo = join(root, "auto-demo");
  const path = join(root, "memory.db");

  try {
    mkdirSync(join(repo, ".git"), { recursive: true });
    const scope = `project:${basename(repo)}`;
    for (const message of ["first auto message", "second auto message"]) {
      const result = runHook(["codex-hook", "--db", path], {
        hook_event_name: "Stop",
        session_id: "ses_auto_hook",
        turn_id: `turn_${message.split(" ")[0]}`,
        cwd: repo,
        last_assistant_message: message,
      });
      assert.equal(result.status, 0, result.stderr);
    }

    const store = new MemoryStore({ path });
    const episodes = store.listEpisodes({ scope });
    assert.equal(episodes.length, 1);
    assert.match(episodes[0].summary, /first auto message/);
    assert.match(episodes[0].summary, /second auto message/);
    assert.equal(episodes[0].eventIds.length, 2);
    store.close();
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("opencode-hook 把 idle 回覆寫成 turn.summary 並建立 opencode episode", () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-cli-oc-hook-"));
  const repo = join(root, "oc-hook-demo");
  const path = join(root, "memory.db");

  try {
    mkdirSync(join(repo, ".git"), { recursive: true });
    const scope = `project:${basename(repo)}`;
    const result = runHook(["opencode-hook", "--db", path], {
      sessionId: "ses_oc_hook",
      messageId: "msg_oc_1",
      message: "§999§ OpenCode final answer",
      model: "deepseek/deepseek-flash",
      cwd: repo,
      opId: "op_opencode_msg_oc_1",
    });
    assert.equal(result.status, 0, result.stderr);

    const store = new MemoryStore({ path });
    const events = store.listEvents({ scope });
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, "turn.summary");
    assert.equal(events[0].source, "opencode");
    assert.equal(events[0].payload.message, "OpenCode final answer");
    const episodes = store.listEpisodes({ scope });
    assert.equal(episodes.length, 1);
    assert.equal(episodes[0].source, "opencode");
    assert.match(episodes[0].summary, /OpenCode final answer/);
    store.close();
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("codex-hook 把 SessionEnd 寫成 session.end event", () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-cli-end-"));
  const repo = join(root, "hook-end");
  const path = join(root, "memory.db");

  try {
    mkdirSync(join(repo, ".git"), { recursive: true });
    const result = runHook(["codex-hook", "--db", path], {
      hook_event_name: "SessionEnd",
      session_id: "ses_end",
      cwd: repo,
      reason: "other",
      transcript_path: "C:/tmp/rollout.jsonl",
    });
    assert.equal(result.status, 0, result.stderr);

    const store = new MemoryStore({ path });
    const events = store.listEvents({ scope: `project:${basename(repo)}` });
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, "session.end");
    assert.equal(events[0].payload.sessionId, "ses_end");
    store.close();
  } finally {
    rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
});

test("codex-session-start 同時記錄 session.start 與輸出 resume", () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-cli-start-"));
  const repo = join(root, "hook-start");
  const path = join(root, "memory.db");

  try {
    mkdirSync(join(repo, ".git"), { recursive: true });
    const scope = `project:${basename(repo)}`;
    const store = new MemoryStore({ path });
    store.writeFact({
      scope,
      subject: "e2e",
      predicate: "marker",
      value: "MK_HOOK_START",
    });
    store.close();

    const result = runHook(["codex-session-start", "--db", path], {
      hook_event_name: "SessionStart",
      session_id: "ses_start",
      source: "startup",
      cwd: repo,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /MK_HOOK_START/);

    const check = new MemoryStore({ path });
    const events = check.listEvents({ scope, kind: "session.start" });
    assert.equal(events.length, 1);
    assert.equal(events[0].payload.sessionId, "ses_start");
    assert.equal(events[0].payload.source, "startup");
    check.close();
  } finally {
    rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
});

test("export 與 import 可完成跨 DB 還原", () => {
  withDatabase((sourcePath, root) => {
    const store = new MemoryStore({ path: sourcePath });
    store.writeFact({
      scope: "project:test",
      subject: "storage",
      predicate: "engine",
      value: "sqlite",
    });
    store.close();

    const file = join(root, "backup.json");
    const exported = run([
      "export",
      "--db",
      sourcePath,
      "--output",
      file,
    ]);
    assert.equal(exported.status, 0, exported.stderr);
    assert.equal(JSON.parse(exported.stdout).file, file);

    const targetPath = join(root, "target.db");
    const imported = run(["import", file, "--db", targetPath]);
    assert.equal(imported.status, 0, imported.stderr);
    assert.equal(JSON.parse(imported.stdout).inserted.facts, 1);

    const check = new MemoryStore({ path: targetPath });
    assert.equal(check.recall({ scope: "project:test" }).length, 1);
    check.close();
  });
});

test("consolidate 產生草稿，--write 寫入且可重跑", () => {
  withDatabase((path) => {
    const store = new MemoryStore({ path });
    const scope = "project:test";
    const at = (hour) => `2026-11-29T0${hour}:00:00.000Z`;
    store.appendEvent({
      scope,
      kind: "session.start",
      occurredAt: at(1),
      payload: { sessionId: "ses_cli", source: "startup" },
    });
    store.appendEvent({
      scope,
      kind: "turn.summary",
      occurredAt: at(2),
      payload: { sessionId: "ses_cli", message: "first turn" },
    });
    store.appendEvent({
      scope,
      kind: "turn.summary",
      occurredAt: at(3),
      payload: { sessionId: "ses_cli", message: "second turn" },
    });
    store.appendEvent({
      scope,
      kind: "session.end",
      occurredAt: at(4),
      payload: { sessionId: "ses_cli", reason: "other" },
    });
    store.close();

    const draft = run([
      "consolidate",
      "--db",
      path,
      "--scope",
      scope,
      "--session",
      "ses_cli",
    ]);
    assert.equal(draft.status, 0, draft.stderr);
    assert.match(draft.stdout, /Turns: 2/);
    assert.match(draft.stdout, /first turn/);
    assert.match(draft.stdout, /Existing episode: none/);

    const written = run([
      "consolidate",
      "--db",
      path,
      "--scope",
      scope,
      "--session",
      "ses_cli",
      "--write",
      "--title",
      "Curated",
    ]);
    assert.equal(written.status, 0, written.stderr);
    const episode = JSON.parse(written.stdout);
    assert.equal(episode.title, "Curated");
    assert.equal(episode.sessionId, "ses_cli");
    assert.equal(episode.source, "consolidation");

    const check = new MemoryStore({ path });
    assert.equal(check.listEpisodes({ scope }).length, 1);
    check.close();

    const again = run([
      "consolidate",
      "--db",
      path,
      "--scope",
      scope,
      "--session",
      "ses_cli",
      "--write",
    ]);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(JSON.parse(again.stdout).alreadyConsolidated, true);
  });
});

test("consolidate 遇到重疊 episode 預設不寫，--force 才寫", () => {
  withDatabase((path) => {
    const store = new MemoryStore({ path });
    const scope = "project:test";
    const at = (hour) => `2026-11-29T0${hour}:00:00.000Z`;
    store.appendEvent({
      scope,
      kind: "turn.summary",
      occurredAt: at(2),
      payload: { sessionId: "ses_overlap", message: "work done" },
    });
    store.createEpisode({
      scope,
      title: "Manual note",
      startedAt: at(1),
      endedAt: at(3),
    });
    store.close();

    const blocked = run([
      "consolidate",
      "--db",
      path,
      "--scope",
      scope,
      "--session",
      "ses_overlap",
      "--write",
    ]);
    assert.equal(blocked.status, 1);
    assert.match(blocked.stderr, /overlapping episode exists/);

    const forced = run([
      "consolidate",
      "--db",
      path,
      "--scope",
      scope,
      "--session",
      "ses_overlap",
      "--write",
      "--force",
    ]);
    assert.equal(forced.status, 0, forced.stderr);
    assert.equal(JSON.parse(forced.stdout).sessionId, "ses_overlap");
  });
});

test("rollup 印出期間摘要，--json 可供腳本使用", () => {
  withDatabase((path) => {
    const store = new MemoryStore({ path });
    const scope = "project:test";
    const at = new Date().toISOString();
    store.writeFact({
      scope,
      subject: "storage",
      predicate: "engine",
      value: "sqlite",
    });
    store.createEpisode({
      scope,
      title: "Rollup A",
      summary: "first",
      startedAt: at,
      endedAt: at,
    });
    store.createEpisode({
      scope,
      title: "Rollup B",
      summary: "second",
      startedAt: at,
      endedAt: at,
    });
    store.close();

    const text = run([
      "rollup",
      "--db",
      path,
      "--scope",
      scope,
      "--days",
      "30",
      "--time-zone",
      "UTC",
    ]);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /# 專案摘要/);
    assert.match(text.stdout, /Rollup A/);
    assert.match(text.stdout, /Rollup B/);

    const json = run([
      "rollup",
      "--db",
      path,
      "--scope",
      scope,
      "--days",
      "30",
      "--json",
    ]);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.episodeCount, 2);
    assert.equal(parsed.facts.length, 1);
    assert.match(parsed.text, /Rollup A/);
  });
});


test("digest 依主題分組，--json 可讀取結構", () => {
  withDatabase((path) => {
    const store = new MemoryStore({ path });
    const scope = "project:digest";
    const at = new Date().toISOString();
    store.writeFact({
      scope,
      subject: "rtmp.gop",
      predicate: "idr_per_boundary",
      value: 1,
    });
    store.writeFact({
      scope,
      subject: "media.codec",
      predicate: "idr",
      value: "i-frame",
    });
    store.createEpisode({
      scope,
      title: "RTMP GOP 檢查",
      summary: "rtmp.gop 行為",
      startedAt: at,
      endedAt: at,
    });
    store.createEpisode({
      scope,
      title: "一般筆記",
      summary: "沒有主題",
      startedAt: at,
      endedAt: at,
    });
    store.close();

    const json = run([
      "digest",
      "--db",
      path,
      "--scope",
      scope,
      "--json",
    ]);
    assert.equal(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.deepEqual(
      parsed.themes.map((theme) => theme.key).sort(),
      ["media", "rtmp"],
    );
    assert.equal(parsed.unthemedEpisodes.length, 1);

    const text = run([
      "digest",
      "--db",
      path,
      "--scope",
      scope,
      "--max-themes",
      "1",
    ]);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /# 主題 digest/);
    assert.match(text.stdout, /其他/);
  });
});

test("prune 先寫冷儲存再移除 payload，restore-payloads 可還原", () => {
  withDatabase((path, root) => {
    const store = new MemoryStore({ path });
    const scope = "project:test";
    const at = "2026-01-01T00:00:00.000Z";
    const event = store.appendEvent({
      scope,
      kind: "turn.summary",
      occurredAt: at,
      payload: { sessionId: "ses_prune", message: "payload text" },
    });
    store.createEpisode({
      scope,
      title: "Prune",
      summary: "done",
      startedAt: at,
      endedAt: at,
      sessionId: "ses_prune",
      eventIds: [event.id],
    });
    store.db
      .prepare("UPDATE events SET recorded_at = ? WHERE scope_id = ?")
      .run(at, scope);
    store.close();

    const output = join(root, "payloads");
    const dryRun = run([
      "prune",
      "--db",
      path,
      "--scope",
      scope,
      "--before",
      "2026-02-01T00:00:00.000Z",
    ]);
    assert.equal(dryRun.status, 0, dryRun.stderr);
    const plan = JSON.parse(dryRun.stdout);
    assert.equal(plan.dryRun, true);
    assert.equal(plan.eligible, 1);
    assert.equal(plan.protected, 0);

    const applied = run([
      "prune",
      "--db",
      path,
      "--scope",
      scope,
      "--before",
      "2026-02-01T00:00:00.000Z",
      "--output",
      output,
      "--apply",
    ]);
    assert.equal(applied.status, 0, applied.stderr);
    const summary = JSON.parse(applied.stdout);
    assert.equal(summary.skipped, false);
    assert.equal(summary.manifest.eventCount, 1);

    const pruned = new MemoryStore({ path });
    assert.equal(pruned.getEvent(event.id).payloadArchived, true);
    assert.equal(pruned.getEvent(event.id).payload, null);
    pruned.close();

    const restored = run([
      "restore-payloads",
      "--db",
      path,
      "--scope",
      scope,
      "--archive",
      summary.directory,
    ]);
    assert.equal(restored.status, 0, restored.stderr);
    assert.equal(JSON.parse(restored.stdout).restored, 1);

    const reopened = new MemoryStore({ path });
    assert.equal(reopened.getEvent(event.id).payloadArchived, false);
    assert.equal(reopened.getEvent(event.id).payload.message, "payload text");
    reopened.close();
  });
});

test("related 找出跨 scope 的 same-key 事實", () => {
  withDatabase((path) => {
    const store = new MemoryStore({ path });
    const local = store.writeFact({
      scope: "project:test",
      subject: "push.encoder",
      predicate: "idr_per_gop_boundary",
      value: "2",
    });
    const other = store.writeFact({
      scope: "project:other",
      subject: "push.encoder",
      predicate: "idr_per_gop_boundary",
      value: "1",
    });
    store.close();

    const text = run([
      "related",
      "--db",
      path,
      "--scope",
      "project:test",
      "--type",
      "fact",
      "--id",
      local.id,
    ]);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /project:other/);
    assert.match(text.stdout, /same-key/);

    const json = run([
      "related",
      "--db",
      path,
      "--scope",
      "project:test",
      "--type",
      "fact",
      "--id",
      local.id,
      "--json",
    ]);
    const parsed = JSON.parse(json.stdout);
    assert.ok(
      parsed.related.some(
        (item) => item.id === other.id && item.relation === "same-key",
      ),
    );
    assert.ok(
      parsed.relatedScopes.some((entry) => entry.scope === "project:other"),
    );
  });
});

test("scope-alias 新增、列出、移除並解析到 canonical scope", () => {
  withDatabase((path) => {
    const store = new MemoryStore({ path });
    store.writeFact({
      scope: "project:app",
      subject: "storage",
      predicate: "engine",
      value: "sqlite",
    });
    store.close();

    const added = run([
      "scope-alias",
      "--db",
      path,
      "--alias",
      "Project:Legacy",
      "--scope",
      "project:app",
    ]);
    assert.equal(added.status, 0, added.stderr);
    const alias = JSON.parse(added.stdout);
    assert.equal(alias.alias, "project:legacy");
    assert.equal(alias.scope, "project:app");

    const resumed = run([
      "resume",
      "--db",
      path,
      "--scope",
      "project:legacy",
      "--time-zone",
      "UTC",
    ]);
    assert.match(resumed.stdout, /sqlite/);
    assert.match(resumed.stdout, /project:app/);

    const listed = run(["scope-alias", "--db", path, "--list"]);
    assert.equal(JSON.parse(listed.stdout).length, 1);

    const removed = run([
      "scope-alias",
      "--db",
      path,
      "--alias",
      "project:legacy",
      "--remove",
    ]);
    assert.equal(JSON.parse(removed.stdout).removed, true);
  });
});

test("audit 列出 same-key 與未整併 session", () => {
  withDatabase((path) => {
    const store = new MemoryStore({ path });
    const at = "2026-11-29T00:00:00.000Z";
    store.writeFact({
      scope: "project:a",
      subject: "rtmp.gop",
      predicate: "idr_per_boundary",
      value: 2,
    });
    store.writeFact({
      scope: "project:b",
      subject: "rtmp.gop",
      predicate: "idr_per_boundary",
      value: 1,
    });
    store.createEpisode({
      scope: "project:a",
      title: "Manual note",
      summary: "no events",
      startedAt: at,
      endedAt: at,
    });
    store.appendEvent({
      scope: "project:a",
      kind: "turn.summary",
      occurredAt: at,
      payload: { sessionId: "ses_audit", message: "open" },
    });
    store.close();

    const json = run(["audit", "--db", path, "--json"]);
    assert.equal(json.status, 0, json.stderr);
    const report = JSON.parse(json.stdout);
    assert.equal(report.sameKey[0].scopeCount, 2);
    assert.equal(report.episodesWithoutEvents.length, 1);
    assert.equal(report.unconsolidatedSessions[0].sessionId, "ses_audit");
    assert.ok(report.db.bytes > 0);

    const text = run(["audit", "--db", path]);
    assert.match(text.stdout, /## Same-key across scopes/);
    assert.match(text.stdout, /ses_audit/);
  });
});


test("episode append 預設 dry-run，--apply 才合併摘要", () => {
  withDatabase((path) => {
    const store = new MemoryStore({ path });
    try {
    const event = store.appendEvent({
      scope: "project:append",
      kind: "turn.summary",
      occurredAt: "2026-12-01T01:00:00.000Z",
      payload: { sessionId: "ses_append_cli", message: "first" },
    });
    const episode = store.createEpisode({
      scope: "project:append",
      title: "append test",
      summary: "first summary",
      sessionId: "ses_append_cli",
      eventIds: [event.id],
      startedAt: event.occurredAt,
      endedAt: event.occurredAt,
    });

    const preview = run([
      "episode",
      "append",
      "--id",
      episode.id,
      "--summary",
      "second summary",
      "--db",
      path,
      "--json",
    ]);
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(JSON.parse(preview.stdout).summary, /second summary/);
    assert.equal(store.getEpisode(episode.id).summary, "first summary");

    const applied = run([
      "episode",
      "append",
      "--id",
      episode.id,
      "--summary",
      "second summary",
      "--db",
      path,
      "--apply",
      "--json",
    ]);
    assert.equal(applied.status, 0, applied.stderr);
    assert.match(JSON.parse(applied.stdout).summary, /second summary/);
    assert.match(store.getEpisode(episode.id).summary, /first summary/);

    const repeated = run([
      "episode",
      "append",
      "--id",
      episode.id,
      "--summary",
      "second summary",
      "--db",
      path,
      "--apply",
      "--json",
    ]);
    assert.equal(repeated.status, 0, repeated.stderr);
    const repeatedBody = JSON.parse(repeated.stdout);
    assert.equal(repeatedBody.id, episode.id);
    assert.equal(repeatedBody.summary, JSON.parse(applied.stdout).summary);
    } finally {
      store.close();
    }
  });
});

test("episode repair-windows 預設 dry-run，--apply 才擴張時間窗", () => {
  withDatabase((path) => {
    const store = new MemoryStore({ path });
    const at = "2026-12-01T01:00:00.000Z";
    store.appendEvent({
      scope: "project:window",
      kind: "turn.summary",
      occurredAt: at,
      payload: { sessionId: "ses_window_cli" },
    });
    const episode = store.createEpisode({
      scope: "project:window",
      title: "window",
      sessionId: "ses_window_cli",
    });
    store.db
      .prepare("UPDATE episodes SET started_at = ?, ended_at = ? WHERE id = ?")
      .run(
        "2026-12-01T01:10:00.000Z",
        "2026-12-01T01:10:00.000Z",
        episode.id,
      );
    store.close();

    const preview = run([
      "episode",
      "repair-windows",
      "--db",
      path,
      "--json",
    ]);
    assert.equal(preview.status, 0, preview.stderr);
    const previewBody = JSON.parse(preview.stdout);
    assert.equal(previewBody.candidates.length, 1);
    assert.equal(previewBody.updated, 0);

    const applied = run([
      "episode",
      "repair-windows",
      "--db",
      path,
      "--apply",
      "--json",
    ]);
    assert.equal(applied.status, 0, applied.stderr);
    assert.equal(JSON.parse(applied.stdout).updated, 1);

    const audit = run(["audit", "--db", path, "--json"]);
    assert.equal(JSON.parse(audit.stdout).episodeWindowMismatches.length, 0);
  });
});

test("service start/stop/status 控制 daemon 與暫停旗標", () => {
  withDatabase((path) => {
    try {
      const started = run(["service", "start", "--db", path, "--json"]);
      assert.equal(started.status, 0, started.stderr);
      const startBody = JSON.parse(started.stdout);
      assert.equal(startBody.paused, false);
      assert.ok(startBody.daemon?.pid);

      const stopped = run(["service", "stop", "--db", path, "--json"]);
      assert.equal(stopped.status, 0, stopped.stderr);
      const stopBody = JSON.parse(stopped.stdout);
      assert.equal(stopBody.paused, true);

      const status = run(["service", "status", "--db", path, "--json"]);
      assert.equal(status.status, 0, status.stderr);
      const statusBody = JSON.parse(status.stdout);
      assert.equal(statusBody.paused, true);
      assert.equal(statusBody.daemon, null);

      const resumed = run(["service", "start", "--db", path, "--json"]);
      assert.equal(resumed.status, 0, resumed.stderr);
      assert.equal(JSON.parse(resumed.stdout).paused, false);
    } finally {
      run(["service", "stop", "--db", path]);
    }
  });
});

test("service 暫停時 hook 不寫 event，session-start 不注入 resume", () => {
  withDatabase((path) => {
    setServicePaused(path, { paused: true, reason: "test", by: "test" });
    const hook = runHook(["codex-hook", "--db", path], {
      hook_event_name: "Stop",
      session_id: "ses_paused",
      turn_id: "turn_paused",
      last_assistant_message: "should not be stored",
    });
    assert.equal(hook.status, 0, hook.stderr);
    assert.match(hook.stderr, /service paused/);
    const hostLogs = readHostLogs(path, { limit: 10 });
    assert.ok(hostLogs.some((entry) => entry.code === "hook.paused"));
    assert.equal(existsSync(path), false);

    const start = runHook(["codex-session-start", "--db", path], {
      hook_event_name: "SessionStart",
      session_id: "ses_paused",
      source: "startup",
    });
    assert.equal(start.status, 0, start.stderr);
    assert.equal(start.stdout, "");
  });
});

test("codex hook 在 daemon 模式自動啟動並經 daemon 寫入", () => {
  withDatabase((path) => {
    try {
      const start = runHookWithEnv(
        ["codex-session-start", "--db", path, "--omit-if-empty", "--best-effort"],
        {
          hook_event_name: "SessionStart",
          session_id: "ses_daemon_hook",
          source: "startup",
        },
        { MEMORYKIT_DAEMON: "auto" },
      );
      assert.equal(start.status, 0, start.stderr);

      const status = run(["service", "status", "--db", path, "--json"]);
      assert.equal(status.status, 0, status.stderr);
      assert.ok(
        JSON.parse(status.stdout).daemon?.pid,
        `hook stderr=${start.stderr} status=${status.stdout}`,
      );

      const stop = runHookWithEnv(
        ["codex-hook", "--db", path],
        {
          hook_event_name: "Stop",
          session_id: "ses_daemon_hook",
          turn_id: "turn_daemon_hook",
          last_assistant_message: "daemon hook",
        },
        { MEMORYKIT_DAEMON: "auto" },
      );
      assert.equal(stop.status, 0, stop.stderr);

      const reader = new MemoryStore({ path, readOnly: true });
      try {
        assert.equal(reader.stats().events, 2);
        assert.equal(reader.stats().episodes, 1);
      } finally {
        reader.close();
      }
    } finally {
      run(["service", "stop", "--db", path]);
    }
  });
});

test("dashboard pair 產生一次性配對碼，devices／revoke-all 可操作", () => {
  withDatabase((path) => {
    try {
      const paired = run([
        "dashboard",
        "pair",
        "--db",
        path,
        "--label",
        "Tablet",
        "--json",
      ]);
      assert.equal(paired.status, 0, paired.stderr);
      const result = JSON.parse(paired.stdout);
      assert.match(result.code, /^\d{6}$/);
      assert.equal(result.label, "Tablet");
      assert.ok(Date.parse(result.expiresAt) > Date.now());

      const devices = run(["dashboard", "devices", "--db", path, "--json"]);
      assert.equal(devices.status, 0, devices.stderr);
      assert.deepEqual(JSON.parse(devices.stdout).devices, []);

      const audit = run(["dashboard", "audit", "--db", path, "--json"]);
      assert.equal(audit.status, 0, audit.stderr);
      const entries = JSON.parse(audit.stdout).entries;
      assert.ok(entries.some((entry) => entry.action === "pairing.created"));
      assert.equal(JSON.stringify(entries).includes(result.code), false);

      const missingReplacement = run([
        "dashboard",
        "pair",
        "--db",
        path,
        "--replace",
        "dev_missing",
        "--json",
      ]);
      assert.notEqual(missingReplacement.status, 0);
      assert.match(missingReplacement.stderr, /dashboard device not found/);

      const revoked = run(["dashboard", "revoke-all", "--db", path, "--json"]);
      assert.equal(revoked.status, 0, revoked.stderr);
      assert.equal(JSON.parse(revoked.stdout).revoked, 0);
    } finally {
      run(["service", "stop", "--db", path]);
    }
  });
});

test("status --watch 可用 count 取單一 snapshot，tail 可印出事件", () => {
  withDatabase((path) => {
    const store = new MemoryStore({ path });
    store.appendEvent({
      scope: "project:test",
      kind: "note",
      source: "test",
      payload: { text: "tail me" },
    });
    store.close();

    const status = run([
      "status",
      "--watch",
      "--db",
      path,
      "--scope",
      "project:test",
      "--count",
      "1",
      "--json",
    ]);
    assert.equal(status.status, 0, status.stderr);
    const snapshot = JSON.parse(status.stdout.trim());
    assert.equal(snapshot.source, "db");
    assert.equal(snapshot.stats.events, 1);

    const tail = run([
      "tail",
      "--db",
      path,
      "--scope",
      "project:test",
      "--count",
      "1",
      "--json",
    ]);
    assert.equal(tail.status, 0, tail.stderr);
    const lines = tail.stdout.trim().split("\n");
    const event = JSON.parse(lines[lines.length - 1]);
    assert.equal(event.type, "event");
    assert.equal(event.kind, "note");
  });
});

test("tail 的初始 limit 不會在第二輪重印舊事件", () => {
  withDatabase((path) => {
    const store = new MemoryStore({ path });
    for (const kind of ["a", "b", "c"]) {
      store.appendEvent({
        scope: "project:test",
        kind,
        source: "test",
        payload: { kind },
      });
    }
    store.close();

    const tail = run([
      "tail",
      "--db",
      path,
      "--scope",
      "project:test",
      "--count",
      "2",
      "--interval",
      "10",
      "--limit",
      "1",
      "--json",
    ]);
    assert.equal(tail.status, 0, tail.stderr);
    const lines = tail.stdout.trim().split("\n").filter(Boolean);
    assert.equal(lines.length, 1, tail.stdout);
    assert.ok(["b", "c"].includes(JSON.parse(lines[0]).kind), tail.stdout);
  });
});

test("spool list/replay 可列出並重放 daemon spool", () => {
  withDatabase((path) => {
    try {
      const started = run(["service", "start", "--db", path, "--json"]);
      assert.equal(started.status, 0, started.stderr);

      const spool = createSpool(path);
      const entry = spool.append({
        op: "fact.write",
        payload: {
          scope: "project:test",
          subject: "spool",
          predicate: "cli",
          value: "replayed",
        },
      });
      assert.ok(entry.opId);

      const list = run(["spool", "list", "--db", path, "--json"]);
      assert.equal(list.status, 0, list.stderr);
      const entries = JSON.parse(list.stdout);
      assert.equal(entries.length, 1);
      assert.equal(entries[0].op, "fact.write");

      const replay = run(["spool", "replay", "--db", path, "--json"]);
      assert.equal(replay.status, 0, replay.stderr);
      const result = JSON.parse(replay.stdout);
      assert.equal(result.failed, 0);
      assert.equal(result.replayed, 1);

      const reader = new MemoryStore({ path, readOnly: true });
      try {
        assert.equal(
          reader.recall({ scope: "project:test" })[0].value,
          "replayed",
        );
      } finally {
        reader.close();
      }
    } finally {
      run(["service", "stop", "--db", path]);
    }
  });
});

test("logs 指令可讀取 daemon 結構化日誌", () => {
  withDatabase((path) => {
    try {
      const started = run(["service", "start", "--db", path, "--json"]);
      assert.equal(started.status, 0, started.stderr);

      const logs = run(["logs", "--db", path, "--limit", "20", "--json"]);
      assert.equal(logs.status, 0, logs.stderr);
      const entries = JSON.parse(logs.stdout);
      assert.ok(entries.some((entry) => entry.code === "daemon.start"));
      assert.ok(entries.some((entry) => entry.component === "memorykit-daemon"));

      createHostLogger({ dbPath: path, component: "memorykit-test" })
        .warn("host.test", "host warning");
      const host = run(["logs", "--db", path, "--source", "host", "--json"]);
      assert.equal(host.status, 0, host.stderr);
      const hostEntries = JSON.parse(host.stdout);
      assert.ok(
        hostEntries.some(
          (entry) =>
            entry.component === "memorykit-test" && entry.code === "host.test",
        ),
      );
    } finally {
      run(["service", "stop", "--db", path]);
    }
  });
});

test("report 產生去識別化的診斷包", () => {
  withDatabase((path, root) => {
    const store = new MemoryStore({ path });
    store.writeFact({
      scope: "project:test",
      subject: "report",
      predicate: "marker",
      value: "REPORT_MARKER",
    });
    store.close();
    const logger = createHostLogger({ dbPath: path, component: "memorykit-test" });
    logger.info("test.routine", "routine operation");

    const output = join(root, "report");
    const result = run([
      "report",
      "--db",
      path,
      "--scope",
      "project:test",
      "--output",
      output,
      "--json",
    ]);
    assert.equal(result.status, 0, result.stderr);
    const body = JSON.parse(result.stdout);
    assert.equal(body.output, output);

    for (const name of [
      "manifest.json",
      "info.json",
      "status.json",
      "doctor.json",
      "logs.jsonl",
      "logs.summary.json",
      "spool.json",
      "config.redacted.json",
    ]) {
      assert.equal(existsSync(join(output, name)), true, name);
    }
    const manifest = JSON.parse(
      readFileSync(join(output, "manifest.json"), "utf8"),
    );
    assert.ok(manifest.files.status.sha256);
    assert.ok(manifest.files.info.sha256);
    assert.ok(manifest.files.logsSummary.sha256);
    assert.equal(typeof manifest.build.revision, "string");
    const logs = readFileSync(join(output, "logs.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.ok(logs.some((entry) => entry.level === "info"));
    const logSummary = JSON.parse(
      readFileSync(join(output, "logs.summary.json"), "utf8"),
    );
    assert.ok(logSummary.total >= 1);
    assert.ok(logSummary.levels.some((entry) => entry.name === "info"));
    const info = JSON.parse(readFileSync(join(output, "info.json"), "utf8"));
    assert.equal(info.protocol.schemaVersion, 9);
    assert.ok(info.protocol.mcpProtocolVersion);
    const config = readFileSync(join(output, "config.redacted.json"), "utf8");
    assert.doesNotMatch(config, /sk-|ghp_|Bearer /);
  });
});

test("applied-ops prune 預設 dry-run，--apply 才刪除", () => {
  withDatabase((path) => {
    const store = new MemoryStore({ path });
    store.writeFact({
      scope: "project:test",
      subject: "ops",
      predicate: "keep",
      value: 1,
      opId: "op_keep_cli",
    });
    store.writeFact({
      scope: "project:test",
      subject: "ops",
      predicate: "delete",
      value: 2,
      opId: "op_delete_cli",
    });
    store.close();

    try {
      const started = run(["service", "start", "--db", path, "--json"]);
      assert.equal(started.status, 0, started.stderr);

      const dry = run([
        "applied-ops",
        "prune",
        "--db",
        path,
        "--before",
        "2099-01-01T00:00:00.000Z",
        "--json",
      ]);
      assert.equal(dry.status, 0, dry.stderr);
      const dryResult = JSON.parse(dry.stdout);
      assert.equal(dryResult.dryRun, true);
      assert.equal(dryResult.deleted, 0);

      const applied = run([
        "applied-ops",
        "prune",
        "--db",
        path,
        "--before",
        "2099-01-01T00:00:00.000Z",
        "--apply",
        "--json",
      ]);
      assert.equal(applied.status, 0, applied.stderr);
      const result = JSON.parse(applied.stdout);
      assert.equal(result.deleted, 2);

      const reader = new MemoryStore({ path, readOnly: true });
      try {
        assert.equal(reader.stats().appliedOps, 0);
      } finally {
        reader.close();
      }
    } finally {
      run(["service", "stop", "--db", path]);
    }
  });
});

test("config set/show 使用 MEMORYKIT_CONFIG，不必每次帶 --db", () => {
  withDatabase((dbPath, root) => {
    const configPath = join(root, "config.json");
    const env = { MEMORYKIT_CONFIG: configPath };
    const set = runWithEnv(["config", "set", "db", dbPath, "--json"], env);
    assert.equal(set.status, 0, set.stderr);
    const written = JSON.parse(set.stdout);
    assert.equal(written.data.db, dbPath);

    const port = runWithEnv(
      ["config", "set", "dashboard.port", "19324", "--json"],
      env,
    );
    assert.equal(port.status, 0, port.stderr);
    assert.equal(JSON.parse(port.stdout).data.dashboard.port, 19324);

    const shown = runWithEnv(["config", "show", "--json"], env);
    assert.equal(shown.status, 0, shown.stderr);
    const result = JSON.parse(shown.stdout);
    assert.equal(result.db, dbPath);
    assert.equal(result.dashboard.port, 19324);
    assert.equal(result.exists, true);
  });
});
