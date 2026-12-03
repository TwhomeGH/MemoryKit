import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  ConflictError,
  deriveProjectScope,
  ImportError,
  MigrationError,
  MemoryStore,
  MIGRATIONS,
  NotFoundError,
  readMemoryKitConfig,
  resolveDashboardConfig,
  resolveDbPath,
  resolveScope,
  SCHEMA_VERSION,
  SchemaVersionError,
  ValidationError,
  writeMemoryKitConfig,
} from "../src/index.mjs";
import { SCHEMA } from "../src/schema.mjs";

test("事件 append-only，重新開啟後仍存在", () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-"));
  const path = join(root, "memory.db");
  let event;

  try {
    const first = new MemoryStore({ path });
    event = first.appendEvent({
      scope: "project:demo",
      kind: "observation",
      source: "test",
      payload: { note: "hello" },
    });
    first.close();

    const second = new MemoryStore({ path });
    assert.equal(second.getEvent(event.id).payload.note, "hello");
    assert.equal(second.getEvent(event.id).kind, "observation");
    second.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("事實可 supersede，並可查詢歷史時間點", () => {
  const store = new MemoryStore();
  const source = store.appendEvent({
    scope: "project:demo",
    kind: "decision",
    payload: { text: "use SQLite" },
  });
  const oldFact = store.writeFact({
    scope: "project:demo",
    subject: "storage",
    predicate: "engine",
    value: "sqlite",
    sourceEventId: source.id,
    validFrom: "2026-01-01T00:00:00.000Z",
  });
  const newFact = store.writeFact({
    scope: "project:demo",
    subject: "storage",
    predicate: "engine",
    value: "sqlite+fts5",
    validFrom: "2026-02-01T00:00:00.000Z",
    supersedes: oldFact.id,
  });

  assert.equal(store.getFact(oldFact.id).supersededBy, newFact.id);
  assert.deepEqual(
    store.recall({ scope: "project:demo", query: "sqlite" }).map((fact) => fact.value),
    ["sqlite+fts5"],
  );
  assert.deepEqual(
    store.recall({
      scope: "project:demo",
      asOf: "2026-01-15T00:00:00.000Z",
    }).map((fact) => fact.value),
    ["sqlite"],
  );
  store.close();
});

test("episode 會串成可回查來源的工作日誌", () => {
  const store = new MemoryStore();
  const first = store.appendEvent({
    scope: "project:demo",
    kind: "action",
    occurredAt: "2026-03-01T09:00:00.000Z",
    payload: { task: "design schema" },
  });
  const second = store.appendEvent({
    scope: "project:demo",
    kind: "decision",
    occurredAt: "2026-03-01T10:00:00.000Z",
    payload: { decision: "use SQLite" },
  });
  const episode = store.createEpisode({
    scope: "project:demo",
    title: "整理 core schema",
    summary: "決定以 SQLite 實作事件與版本化事實。",
    startedAt: "2026-03-01T09:00:00.000Z",
    endedAt: "2026-03-01T11:00:00.000Z",
    eventIds: [first.id, second.id],
  });

  assert.deepEqual(episode.eventIds.sort(), [first.id, second.id].sort());
  assert.equal(store.listEpisodes({ scope: "project:demo" }).length, 1);

  const journal = store.renderJournal({ scope: "project:demo" });
  assert.match(journal, /# 工作日誌/);
  assert.match(journal, /## 2026-03-01/);
  assert.match(journal, /### 整理 core schema/);
  assert.match(journal, /來源事件：2 筆/);

  const exported = store.exportJson();
  assert.equal(exported.schemaVersion, SCHEMA_VERSION);
  assert.equal(exported.episodes.length, 1);
  assert.equal(exported.episodeEvents.length, 2);
  store.close();
});

test("既有 episode 可 append 摘要、擴張時間窗且不重複", () => {
  const store = new MemoryStore();
  const first = store.appendEvent({
    scope: "project:session",
    kind: "turn.summary",
    sessionId: "ses_append",
    occurredAt: "2026-03-01T09:00:00.000Z",
    payload: { sessionId: "ses_append", message: "first turn" },
  });
  const episode = store.createEpisode({
    scope: "project:session",
    title: "long session",
    summary: "first summary",
    sessionId: "ses_append",
    eventIds: [first.id],
    startedAt: first.occurredAt,
    endedAt: first.occurredAt,
  });
  const second = store.appendEvent({
    scope: "project:session",
    kind: "turn.summary",
    sessionId: "ses_append",
    occurredAt: "2026-03-01T10:00:00.000Z",
    payload: { sessionId: "ses_append", message: "second turn" },
  });

  const dryRun = store.appendEpisode({
    episodeId: episode.id,
    summary: "dry run only",
    eventIds: [second.id],
    dryRun: true,
  });
  assert.match(dryRun.summary, /dry run only/);
  assert.equal(store.getEpisode(episode.id).summary, "first summary");

  const appended = store.appendEpisode({
    episodeId: episode.id,
    summary: "second summary",
    eventIds: [second.id],
  });
  assert.equal(appended.summary, "first summary\n\nsecond summary");
  assert.equal(appended.endedAt, second.occurredAt);
  assert.deepEqual(appended.eventIds.sort(), [first.id, second.id].sort());
  assert.equal(store.listEpisodes({ scope: "project:session" }).length, 1);

  const repeated = store.appendEpisode({
    episodeId: episode.id,
    summary: "second summary",
    eventIds: [second.id],
  });
  assert.equal(repeated.summary, appended.summary);

  const replaced = store.appendEpisode({
    episodeId: episode.id,
    summary: "first summary\n\nsecond summary\n\nthird summary",
  });
  assert.equal(replaced.summary, "first summary\n\nsecond summary\n\nthird summary");
  const resume = store.renderResume({
    scope: "project:session",
    now: "2026-03-01T12:00:00.000Z",
    timeZone: "UTC",
  });
  assert.match(resume, /third summary/);
  assert.doesNotMatch(resume, /first summary/);
  store.close();
});

test("autoConsolidateSession 從 turn.summary 自動建立並追加 episode", () => {
  const store = new MemoryStore();
  const scope = "project:auto";
  const sessionId = "ses_auto";
  store.appendEvent({
    scope,
    kind: "session.start",
    payload: { sessionId, source: "test" },
    occurredAt: "2026-03-01T09:00:00.000Z",
  });
  store.appendEvent({
    scope,
    kind: "turn.summary",
    payload: { sessionId, message: "first auto turn" },
    occurredAt: "2026-03-01T09:01:00.000Z",
  });
  const first = store.autoConsolidateSession({ scope, sessionId });
  assert.equal(first.sessionId, sessionId);
  assert.equal(first.source, "codex-hook");
  assert.match(first.summary, /first auto turn/);

  const repeated = store.autoConsolidateSession({ scope, sessionId });
  assert.equal(repeated.summary, first.summary);
  assert.equal(store.listEpisodes({ scope }).length, 1);

  store.appendEvent({
    scope,
    kind: "turn.summary",
    payload: { sessionId, message: "second auto turn" },
    occurredAt: "2026-03-01T09:02:00.000Z",
  });
  const appended = store.autoConsolidateSession({ scope, sessionId });
  assert.match(appended.summary, /first auto turn/);
  assert.match(appended.summary, /second auto turn/);
  assert.equal(appended.endedAt, "2026-03-01T09:02:00.000Z");
  assert.equal(store.listEpisodes({ scope }).length, 1);

  store.appendEvent({
    scope,
    kind: "turn.summary",
    payload: {
      sessionId,
      message: JSON.stringify({ suggestions: [{ title: "machine payload" }] }),
    },
    occurredAt: "2026-03-01T09:03:00.000Z",
  });
  const afterMachine = store.autoConsolidateSession({ scope, sessionId });
  assert.doesNotMatch(afterMachine.summary, /suggestions/);
  store.close();
});

test("recall 有 scope 隔離，link 可重複執行", () => {
  const store = new MemoryStore();
  const fact = store.writeFact({
    scope: "project:a",
    subject: "file",
    predicate: "entrypoint",
    value: "src/index.mjs",
  });
  store.writeFact({
    scope: "project:b",
    subject: "file",
    predicate: "entrypoint",
    value: "lib/main.mjs",
  });

  assert.equal(store.recall({ scope: "project:a" }).length, 1);
  const first = store.link({
    fromType: "fact",
    fromId: fact.id,
    toType: "file",
    toId: "src/index.mjs",
    relation: "documents",
  });
  const second = store.link({
    fromType: "fact",
    fromId: fact.id,
    toType: "file",
    toId: "src/index.mjs",
    relation: "documents",
  });
  assert.equal(first.id, second.id);
  assert.equal(store.exportJson().facts.length, 2);
  store.close();
});

test("未來才生效的事實不會出現在目前 recall，asOf 可查到", () => {
  const store = new MemoryStore();
  store.writeFact({
    scope: "project:demo",
    subject: "storage",
    predicate: "engine",
    value: "sqlite",
    validFrom: "2030-01-01T00:00:00.000Z",
  });

  assert.deepEqual(store.recall({ scope: "project:demo" }), []);
  assert.deepEqual(
    store.recall({
      scope: "project:demo",
      asOf: "2031-01-01T00:00:00.000Z",
    }).map((fact) => fact.value),
    ["sqlite"],
  );
  assert.deepEqual(
    store.recall({
      scope: "project:demo",
      asOf: "2029-01-01T00:00:00.000Z",
    }),
    [],
  );
  assert.equal(
    store.recall({ scope: "project:demo", includeSuperseded: true }).length,
    0,
  );
  store.close();
});

test("supersede 只允許同 scope、同 subject/predicate，且不可重複", () => {
  const store = new MemoryStore();
  const original = store.writeFact({
    scope: "project:a",
    subject: "storage",
    predicate: "engine",
    value: "sqlite",
  });
  store.writeFact({
    scope: "project:b",
    subject: "storage",
    predicate: "engine",
    value: "postgres",
  });

  const factsBefore = store.recall({
    scope: "project:a",
    includeSuperseded: true,
  }).length;

  assert.throws(
    () =>
      store.writeFact({
        scope: "project:b",
        subject: "storage",
        predicate: "engine",
        value: "x",
        supersedes: original.id,
      }),
    (error) => error instanceof ConflictError && error.code === "CONFLICT",
  );
  assert.throws(
    () =>
      store.writeFact({
        scope: "project:a",
        subject: "other",
        predicate: "engine",
        value: "x",
        supersedes: original.id,
      }),
    (error) => error instanceof ConflictError,
  );
  assert.throws(
    () =>
      store.writeFact({
        scope: "project:a",
        subject: "storage",
        predicate: "engine",
        value: "x",
        supersedes: "missing-fact",
      }),
    (error) => error instanceof NotFoundError && error.code === "NOT_FOUND",
  );
  assert.equal(
    store.recall({ scope: "project:a", includeSuperseded: true }).length,
    factsBefore,
    "失敗的 supersede 不應留下部分寫入",
  );

  const replacement = store.writeFact({
    scope: "project:a",
    subject: "storage",
    predicate: "engine",
    value: "sqlite+fts5",
    supersedes: original.id,
  });
  assert.equal(store.getFact(original.id).supersededBy, replacement.id);
  assert.ok(store.getFact(original.id).supersededAt);

  assert.throws(
    () =>
      store.writeFact({
        scope: "project:a",
        subject: "storage",
        predicate: "engine",
        value: "duckdb",
        supersedes: original.id,
      }),
    (error) => error instanceof ConflictError,
  );
  assert.deepEqual(
    store.recall({ scope: "project:a" }).map((fact) => fact.value),
    ["sqlite+fts5"],
  );
  store.close();
});

test("輸入驗證會拒絕空 scope、非法 confidence 與無效時間", () => {
  const store = new MemoryStore();

  assert.throws(
    () => store.recall({ scope: "  " }),
    (error) => error instanceof ValidationError && error.code === "VALIDATION_ERROR",
  );
  assert.throws(
    () =>
      store.writeFact({
        scope: "project:demo",
        subject: "a",
        predicate: "b",
        value: 1,
        confidence: 1.5,
      }),
    ValidationError,
  );
  assert.throws(
    () => store.appendEvent({ scope: "project:demo", kind: "k", occurredAt: "yesterday" }),
    ValidationError,
  );
  assert.throws(
    () =>
      store.writeFact({
        scope: "project:demo",
        subject: "a",
        predicate: "b",
        value: undefined,
      }),
    ValidationError,
  );
  assert.throws(
    () =>
      store.writeFact({
        scope: "project:demo",
        subject: "a",
        predicate: "b",
        value: 1,
        sourceEventId: "missing-event",
      }),
    NotFoundError,
  );
  assert.throws(
    () =>
      store.createEpisode({
        scope: "project:demo",
        title: "反向時間",
        startedAt: "2026-03-02T00:00:00.000Z",
        endedAt: "2026-03-01T00:00:00.000Z",
      }),
    ValidationError,
  );
  store.close();
});

test("全新資料庫會依序套用 migration，重開不會重複", () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-migrate-"));
  const path = join(root, "memory.db");

  try {
    const first = new MemoryStore({ path });
    assert.equal(first.schemaVersion, SCHEMA_VERSION);
    first.close();

    const second = new MemoryStore({ path });
    assert.equal(second.schemaVersion, SCHEMA_VERSION);
    second.close();

    const check = new DatabaseSync(path);
    const rows = check
      .prepare("SELECT version, note FROM schema_migrations ORDER BY version")
      .all();
    assert.deepEqual(
      rows.map((row) => row.version),
      MIGRATIONS.map((migration) => migration.version),
    );
    assert.ok(rows.every((row) => row.note === ""));
    check.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("只有版本標記的舊資料庫會以基線接續，不重跑 DDL", () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-baseline-"));
  const path = join(root, "memory.db");

  try {
    const legacy = new DatabaseSync(path);
    legacy.exec(SCHEMA);
    // 這個 fixture 只建立 core＋journal；舊版標記必須對應實際存在的 DDL，
    // 不能跟著 SCHEMA_VERSION 位移，否則會把缺少的欄位誤當成已存在。
    legacy
      .prepare("INSERT INTO meta(key, value) VALUES ('schema_version', ?)")
      .run("2");
    legacy.close();

    const store = new MemoryStore({ path });
    try {
      assert.equal(store.schemaVersion, SCHEMA_VERSION);
      const fact = store.writeFact({
        scope: "project:demo",
        subject: "storage",
        predicate: "engine",
        value: "sqlite",
      });
      assert.equal(store.getFact(fact.id).value, "sqlite");
      const now = new Date().toISOString();
      const episode = store.createEpisode({
        scope: "project:demo",
        title: "migration test",
        startedAt: now,
        endedAt: now,
        sessionId: "ses_migration",
        source: "consolidation",
      });
      assert.equal(episode.sessionId, "ses_migration");
      assert.equal(episode.source, "consolidation");
    } finally {
      store.close();
    }

    const check = new DatabaseSync(path);
    try {
      const rows = check
        .prepare("SELECT version, note FROM schema_migrations ORDER BY version")
        .all();
      assert.deepEqual(
        rows.map((row) => row.version),
        MIGRATIONS.map((migration) => migration.version),
      );
      assert.deepEqual(
        rows.map((row) => row.note),
        MIGRATIONS.map((migration) =>
          migration.version <= 2 ? "baseline" : "",
        ),
      );
    } finally {
      check.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("資料庫 schema 比程式新時拒絕開啟", () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-newer-"));
  const path = join(root, "memory.db");

  try {
    const newer = new DatabaseSync(path);
    newer.exec(SCHEMA);
    newer
      .prepare("INSERT INTO meta(key, value) VALUES ('schema_version', ?)")
      .run(String(SCHEMA_VERSION + 1));
    newer.close();

    assert.throws(
      () => new MemoryStore({ path }),
      (error) => error instanceof SchemaVersionError && error.code === "SCHEMA_VERSION",
    );

    const check = new DatabaseSync(path);
    assert.equal(
      check
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
        .get(),
      undefined,
      "拒絕開啟時不應在較新的資料庫留下 ledger",
    );
    check.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("journalToday 依時區切出當日邊界，journalRange 回傳區間重疊的 episode", () => {
  const store = new MemoryStore();
  const scope = "project:journal";
  store.createEpisode({
    scope,
    title: "晚間",
    startedAt: "2026-11-28T15:00:00.000Z",
    endedAt: "2026-11-28T15:30:00.000Z",
  });
  store.createEpisode({
    scope,
    title: "凌晨",
    startedAt: "2026-11-28T17:00:00.000Z",
    endedAt: "2026-11-28T17:30:00.000Z",
  });
  store.createEpisode({
    scope,
    title: "隔日界",
    startedAt: "2026-11-29T16:00:00.000Z",
    endedAt: "2026-11-29T16:30:00.000Z",
  });

  const lateNight = store.journalToday({
    scope,
    now: "2026-11-28T20:00:00.000Z",
    timeZone: "Asia/Taipei",
  });
  assert.equal(lateNight.day, "2026-11-29");
  assert.equal(lateNight.from, "2026-11-28T16:00:00.000Z");
  assert.equal(lateNight.to, "2026-11-29T15:59:59.999Z");
  assert.deepEqual(
    lateNight.episodes.map((episode) => episode.title),
    ["凌晨"],
  );

  const sameDay = store.journalToday({
    scope,
    now: "2026-11-28T12:00:00.000Z",
    timeZone: "Asia/Taipei",
  });
  assert.equal(sameDay.day, "2026-11-28");
  assert.equal(sameDay.from, "2026-11-27T16:00:00.000Z");
  assert.equal(sameDay.to, "2026-11-28T15:59:59.999Z");
  assert.deepEqual(
    sameDay.episodes.map((episode) => episode.title),
    ["晚間"],
  );

  const range = store.journalRange({
    scope,
    from: "2026-11-28T00:00:00.000Z",
    to: "2026-11-28T23:59:59.999Z",
  });
  assert.deepEqual(
    range.episodes.map((episode) => episode.title).sort(),
    ["凌晨", "晚間"].sort(),
  );
  assert.throws(
    () =>
      store.journalRange({
        scope,
        from: "2026-11-28T00:00:00.000Z",
        to: "2026-11-28T00:00:00.000Z",
      }),
    ValidationError,
  );

  store.close();
});

test("journalToday 的日界線可跨越 DST，renderJournal 依時區分組", () => {
  const store = new MemoryStore();
  const scope = "project:journal";

  const dst = store.journalToday({
    scope,
    now: "2026-03-08T12:00:00.000Z",
    timeZone: "America/New_York",
  });
  assert.equal(dst.day, "2026-03-08");
  assert.equal(dst.from, "2026-03-08T05:00:00.000Z");
  assert.equal(dst.to, "2026-03-09T03:59:59.999Z");

  store.createEpisode({
    scope,
    title: "跨日界",
    startedAt: "2026-11-29T16:00:00.000Z",
    endedAt: "2026-11-29T16:30:00.000Z",
  });
  const journal = store.renderJournal({
    scope,
    from: "2026-11-29T16:00:00.000Z",
    to: "2026-11-29T16:30:00.000Z",
    timeZone: "Asia/Taipei",
  });
  assert.match(journal, /## 2026-11-30/);
  assert.doesNotMatch(journal, /## 2026-11-29/);

  assert.throws(
    () => store.journalToday({ scope, timeZone: "Mars/Olympus" }),
    ValidationError,
  );
  store.close();
});

test("scope 由 repo root 推導，worktree 與 main checkout 共用", () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-scope-"));
  const repo = join(root, "MemoryKit");

  try {
    mkdirSync(join(repo, ".git", "worktrees", "feature"), { recursive: true });
    mkdirSync(join(repo, "packages", "core"), { recursive: true });
    assert.equal(
      deriveProjectScope(join(repo, "packages", "core")),
      "project:memorykit",
    );
    assert.equal(deriveProjectScope(repo), "project:memorykit");

    const worktree = join(root, "MemoryKit-feature");
    mkdirSync(worktree, { recursive: true });
    writeFileSync(
      join(worktree, ".git"),
      `gitdir: ${join(repo, ".git", "worktrees", "feature")}\n`,
    );
    assert.equal(deriveProjectScope(worktree), "project:memorykit");

    const submodule = join(repo, "vendor", "lib");
    mkdirSync(submodule, { recursive: true });
    writeFileSync(
      join(submodule, ".git"),
      `gitdir: ${join(repo, ".git", "modules", "lib")}\n`,
    );
    assert.equal(deriveProjectScope(submodule), "project:lib");

    assert.equal(
      resolveScope({ scope: " custom:scope ", directory: worktree }),
      "custom:scope",
    );
    assert.equal(
      resolveScope({
        env: { MEMORYKIT_PROJECT: "project:env" },
        directory: worktree,
      }),
      "project:env",
    );
    assert.equal(
      resolveScope({ env: {}, directory: worktree }),
      "project:memorykit",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("相近 scope 只提示不自動採用", () => {
  const store = new MemoryStore();
  store.writeFact({
    scope: "project:memorykit",
    subject: "storage",
    predicate: "engine",
    value: "sqlite",
  });

  assert.deepEqual(store.recall({ scope: "project:memory-kit" }), []);
  const resume = store.renderResume({
    scope: "project:memory-kit",
    timeZone: "UTC",
  });
  assert.match(resume, /scope project:memory-kit 不存在於此 DB/);
  assert.match(resume, /project:memorykit/);
  assert.match(resume, /僅提示，未自動採用/);

  assert.deepEqual(
    store.listScopes().map((entry) => [entry.id, entry.facts, entry.episodes]),
    [["project:memorykit", 1, 0]],
  );
  store.close();
});

test("scope alias 解析到 canonical scope，且不可與現有 scope 衝突", () => {
  const store = new MemoryStore();
  store.writeFact({
    scope: "project:app",
    subject: "storage",
    predicate: "engine",
    value: "sqlite",
  });

  const alias = store.addScopeAlias({
    alias: "Project:Legacy",
    scope: "project:app",
  });
  assert.equal(alias.alias, "project:legacy");
  assert.equal(alias.scope, "project:app");
  assert.equal(store.recall({ scope: "project:legacy" }).length, 1);

  store.writeFact({
    scope: "project:legacy",
    subject: "storage",
    predicate: "mode",
    value: "wal",
  });
  assert.equal(store.recall({ scope: "project:app" }).length, 2);
  assert.deepEqual(store.listScopeAliases(), [
    {
      alias: "project:legacy",
      scope: "project:app",
      createdAt: alias.createdAt,
    },
  ]);

  assert.throws(
    () => store.addScopeAlias({ alias: "project:app", scope: "project:app" }),
    ConflictError,
  );
  assert.throws(
    () => store.addScopeAlias({ alias: "project:app", scope: "project:other" }),
    ConflictError,
  );

  assert.equal(store.removeScopeAlias({ alias: "project:legacy" }).removed, true);
  assert.equal(store.recall({ scope: "project:legacy" }).length, 0);
  store.close();
});

test("exportJson/importJson round-trip 保留事實、關聯與日誌", () => {
  const source = new MemoryStore();
  const scope = "project:backup";
  const event = source.appendEvent({
    scope,
    kind: "decision",
    payload: { note: "use sqlite" },
  });
  const oldFact = source.writeFact({
    scope,
    subject: "storage",
    predicate: "engine",
    value: "sqlite",
    sourceEventId: event.id,
  });
  const newFact = source.writeFact({
    scope,
    subject: "storage",
    predicate: "engine",
    value: "sqlite+fts5",
    supersedes: oldFact.id,
  });
  source.link({
    fromType: "fact",
    fromId: newFact.id,
    toType: "file",
    toId: "src/storage.mjs",
    relation: "documents",
  });
  const now = new Date().toISOString();
  source.createEpisode({
    scope,
    title: "備份測試",
    summary: "確認匯出再匯入後資料一致。",
    startedAt: now,
    endedAt: now,
    eventIds: [event.id],
    sessionId: "ses_backup",
    source: "consolidation",
  });

  const dump = source.exportJson();
  const target = new MemoryStore();
  const summary = target.importJson(dump);

  assert.equal(summary.inserted.facts, 2);
  assert.equal(target.recall({ scope }).length, 1);
  assert.equal(target.getFact(oldFact.id).supersededBy, newFact.id);
  assert.equal(target.listEpisodes({ scope }).length, 1);
  assert.deepEqual(target.listEpisodes({ scope })[0].eventIds, [event.id]);
  assert.equal(target.listEpisodes({ scope })[0].sessionId, "ses_backup");
  assert.equal(target.listEpisodes({ scope })[0].source, "consolidation");
  assert.equal(target.exportJson().links.length, 1);

  const again = target.importJson(dump);
  assert.equal(again.totalInserted, 0, "重複匯入不應新增資料");

  source.close();
  target.close();
});

test("匯入較新 schema 或壞參照會整批回滾", () => {
  const source = new MemoryStore();
  const scope = "project:broken-import";
  const event = source.appendEvent({ scope, kind: "observation" });
  source.writeFact({
    scope,
    subject: "a",
    predicate: "b",
    value: 1,
    sourceEventId: event.id,
  });
  const dump = source.exportJson();
  source.close();

  const target = new MemoryStore();
  assert.throws(
    () => target.importJson({ ...dump, schemaVersion: SCHEMA_VERSION + 1 }),
    (error) => error instanceof SchemaVersionError,
  );

  const broken = JSON.parse(JSON.stringify(dump));
  broken.facts[0].source_event_id = "missing-event";
  assert.throws(
    () => target.importJson(broken),
    (error) => error instanceof ImportError && error.code === "IMPORT_FAILED",
  );
  assert.equal(target.stats().facts, 0);
  assert.equal(target.stats().events, 0);
  assert.equal(target.stats().scopes, 0);
  target.close();
});

test("buildSessionDraft 從 session events 產生草稿並去重", () => {
  const store = new MemoryStore();
  const scope = "project:draft";
  const at = (hour) => `2026-11-29T0${hour}:00:00.000Z`;

  store.appendEvent({
    scope,
    kind: "session.start",
    occurredAt: at(1),
    payload: { sessionId: "ses_draft", source: "startup" },
  });
  store.appendEvent({
    scope,
    kind: "turn.summary",
    occurredAt: at(2),
    payload: { sessionId: "ses_draft", turnId: "t1", message: "first" },
  });
  store.appendEvent({
    scope,
    kind: "turn.summary",
    occurredAt: at(3),
    payload: { sessionId: "ses_draft", turnId: "t1b", message: "first" },
  });
  store.appendEvent({
    scope,
    kind: "turn.summary",
    occurredAt: at(4),
    payload: { sessionId: "ses_draft", turnId: "t2", message: "second" },
  });
  store.appendEvent({
    scope,
    kind: "session.end",
    occurredAt: at(5),
    payload: { sessionId: "ses_draft", reason: "other" },
  });

  const draft = store.buildSessionDraft({
    scope,
    sessionId: "ses_draft",
  });
  assert.equal(draft.turnCount, 2, "連續重複的 turn 應去重");
  assert.equal(draft.summary, "first\n\nsecond");
  assert.equal(draft.startedAt, at(1));
  assert.equal(draft.endedAt, at(5));
  assert.equal(draft.eventIds.length, 5);
  assert.equal(draft.existingEpisodeId, null);
  assert.equal(
    store.getLatestUnconsolidatedSession({ scope }),
    "ses_draft",
  );

  const manual = store.createEpisode({
    scope,
    title: "Manual note",
    startedAt: at(2),
    endedAt: at(4),
  });
  assert.equal(
    store.buildSessionDraft({ scope, sessionId: "ses_draft" })
      .overlappingEpisodeId,
    manual.id,
  );

  const episode = store.createEpisode({
    scope,
    title: "Curated title",
    summary: draft.summary,
    startedAt: draft.startedAt,
    endedAt: draft.endedAt,
    eventIds: draft.eventIds,
    sessionId: "ses_draft",
    source: "consolidation",
  });
  assert.equal(episode.sessionId, "ses_draft");
  assert.equal(episode.source, "consolidation");
  assert.match(
    store.renderJournal({ scope }),
    /### Curated title（consolidation）/,
  );
  assert.equal(
    store.getEpisodeBySession({ scope, sessionId: "ses_draft" }).id,
    episode.id,
  );
  assert.throws(
    () =>
      store.createEpisode({
        scope,
        title: "Duplicate",
        startedAt: draft.startedAt,
        endedAt: draft.endedAt,
        sessionId: "ses_draft",
      }),
    ConflictError,
  );
  assert.equal(
    store.buildSessionDraft({ scope, sessionId: "ses_draft" }).existingEpisodeId,
    episode.id,
  );
  assert.equal(store.getLatestUnconsolidatedSession({ scope }), null);
  assert.throws(
    () => store.buildSessionDraft({ scope, sessionId: "missing" }),
    NotFoundError,
  );
  store.close();
});

test("searchMemory 預設只查當前 scope，allScopes 才跨專案", () => {
  const store = new MemoryStore();
  store.writeFact({
    scope: "project:a",
    subject: "storage",
    predicate: "engine",
    value: "sqlite",
  });
  store.writeFact({
    scope: "project:b",
    subject: "storage",
    predicate: "engine",
    value: "postgres",
  });
  const now = new Date().toISOString();
  store.createEpisode({
    scope: "project:a",
    title: "A work",
    summary: "sqlite tuning",
    startedAt: now,
    endedAt: now,
  });

  const current = store.searchMemory({ scope: "project:a", query: "engine" });
  assert.ok(current.results.length > 0);
  assert.ok(current.results.every((result) => result.scope === "project:a"));

  const all = store.searchMemory({
    scope: "project:a",
    query: "engine",
    allScopes: true,
  });
  assert.deepEqual(
    [...new Set(all.results.map((result) => result.scope))].sort(),
    ["project:a", "project:b"],
  );

  const explicit = store.searchMemory({
    scope: "project:a",
    query: "engine",
    scopes: ["project:b"],
  });
  assert.deepEqual(
    explicit.results.map((result) => result.scope),
    ["project:b"],
  );

  const episode = store.searchMemory({
    scope: "project:a",
    query: "tuning",
    allScopes: true,
  });
  assert.equal(episode.results[0].type, "episode");
  assert.equal(episode.results[0].label, "A work");

  const scopes = store.listScopes();
  const projectA = scopes.find((entry) => entry.id === "project:a");
  assert.equal(projectA.lastEpisodeTitle, "A work");
  assert.ok(projectA.lastActivityAt);
  assert.equal(
    store.searchMemory({ scope: "project:a", query: "engine", limit: 1 })
      .results.length,
    1,
  );
  store.close();
});

test("recordArchive 記錄最近一次備份，缺少 hash 時不沿用舊值", () => {
  const store = new MemoryStore();
  assert.equal(store.getArchiveInfo(), null);

  store.recordArchive({
    at: "2026-11-29T00:00:00.000Z",
    path: "archive-one",
    hash: "abc123",
  });
  assert.deepEqual(store.getArchiveInfo(), {
    at: "2026-11-29T00:00:00.000Z",
    path: "archive-one",
    hash: "abc123",
  });

  store.recordArchive({
    at: "2026-11-30T00:00:00.000Z",
    path: "archive-two",
  });
  assert.deepEqual(store.getArchiveInfo(), {
    at: "2026-11-30T00:00:00.000Z",
    path: "archive-two",
    hash: null,
  });
  store.close();
});

test("buildProjectRollup 只納入期間內 episode，並可限制長度", () => {
  const store = new MemoryStore();
  const scope = "project:rollup";
  const make = (title, startedAt) =>
    store.createEpisode({
      scope,
      title,
      summary: `${title} summary`,
      startedAt,
      endedAt: startedAt,
    });
  make("Old", "2026-01-01T00:00:00.000Z");
  make("A", "2026-11-20T00:00:00.000Z");
  make("B", "2026-11-28T00:00:00.000Z");
  store.writeFact({
    scope,
    subject: "storage",
    predicate: "engine",
    value: "x".repeat(300),
  });

  const rollup = store.buildProjectRollup({
    scope,
    now: "2026-11-29T12:00:00.000Z",
    days: 30,
    timeZone: "UTC",
  });
  assert.equal(rollup.episodeCount, 2);
  assert.deepEqual(
    rollup.episodes.map((episode) => episode.title),
    ["B", "A"],
  );
  assert.equal(rollup.facts.length, 1);
  assert.match(rollup.text, /B summary/);
  assert.doesNotMatch(rollup.text, /Old summary/);
  assert.match(rollup.text, /2026-10-30 → 2026-11-29/);
  assert.equal(rollup.truncated, false);

  const limited = store.buildProjectRollup({
    scope,
    now: "2026-11-29T12:00:00.000Z",
    days: 30,
    limit: 1,
    includeFacts: false,
  });
  assert.equal(limited.episodeCount, 1);
  assert.equal(limited.facts.length, 0);

  const truncated = store.buildProjectRollup({
    scope,
    now: "2026-11-29T12:00:00.000Z",
    days: 30,
    maxChars: 200,
  });
  assert.equal(truncated.truncated, true);
  assert.ok(truncated.text.length <= 200);
  store.close();
});

test("buildProjectDigest 依 subject 前綴分組，並標記 unthemed episode", () => {
  const store = new MemoryStore();
  const scope = "project:digest";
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
  store.writeFact({
    scope,
    subject: "opencode/bridge",
    predicate: "status",
    value: "connected",
  });
  store.createEpisode({
    scope,
    title: "RTMP GOP 檢查",
    summary: "確認 rtmp.gop 行為",
    startedAt: "2026-12-01T01:00:00.000Z",
    endedAt: "2026-12-01T01:10:00.000Z",
  });
  store.createEpisode({
    scope,
    title: "RTMP GOP 檢查",
    summary: "第二次檢查 rtmp.gop",
    startedAt: "2026-12-01T01:20:00.000Z",
    endedAt: "2026-12-01T01:30:00.000Z",
  });
  store.createEpisode({
    scope,
    title: "Media codec 筆記",
    summary: "media.codec 與 timestamp",
    startedAt: "2026-12-01T02:00:00.000Z",
    endedAt: "2026-12-01T02:10:00.000Z",
  });
  store.createEpisode({
    scope,
    title: "一般部署筆記",
    summary: "沒有對應主題",
    startedAt: "2026-12-01T03:00:00.000Z",
    endedAt: "2026-12-01T03:10:00.000Z",
  });

  const before = store.stats();
  const digest = store.buildProjectDigest({
    scope,
    now: "2026-12-02T00:00:00.000Z",
    days: 30,
  });
  assert.deepEqual(
    digest.themes.map((theme) => theme.key).sort(),
    ["media", "opencode", "rtmp"],
  );
  assert.equal(digest.factCount, 3);
  assert.equal(digest.episodeCount, 4);
  const rtmp = digest.themes.find((theme) => theme.key === "rtmp");
  assert.equal(rtmp.factCount, 1);
  assert.equal(rtmp.episodes.length, 2);
  assert.equal(rtmp.episodeGroups.length, 1);
  assert.equal(rtmp.episodeGroups[0].count, 2);
  assert.match(rtmp.summary, /1 facts · 2 episodes/);
  assert.equal(rtmp.episodes[0].title, "RTMP GOP 檢查");
  assert.equal(digest.unthemedEpisodes.length, 1);
  assert.equal(digest.unthemedEpisodes[0].title, "一般部署筆記");
  assert.deepEqual(store.stats(), before);
  assert.deepEqual(
    store.buildProjectDigest({
      scope,
      now: "2026-12-02T00:00:00.000Z",
      days: 30,
    }),
    digest,
  );
  store.close();
});

test("buildProjectDigest 限制 maxThemes 並保留 same-key 觀察", () => {
  const store = new MemoryStore();
  const scope = "project:digest-limit";
  store.writeFact({
    scope,
    subject: "rtmp.gop",
    predicate: "idr_per_boundary",
    value: 2,
  });
  store.writeFact({
    scope: "domain:rtmp",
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
  const digest = store.buildProjectDigest({
    scope,
    now: "2026-12-02T00:00:00.000Z",
    maxThemes: 1,
  });
  assert.equal(digest.themeCount, 1);
  assert.equal(digest.themes[0].key, "other");
  const rtmp = digest.themes[0];
  assert.ok(rtmp.conflicts.some((entry) => entry.kind === "same-key"));
  store.close();
});

test("renderResume 可用 rollupDays 補上近期專案摘要", () => {
  const store = new MemoryStore();
  const scope = "project:resume-rollup";
  for (const [title, day] of [
    ["E20", "20"],
    ["E21", "21"],
    ["E22", "22"],
    ["E23", "23"],
  ]) {
    store.createEpisode({
      scope,
      title,
      summary: `${title} summary`,
      startedAt: `2026-11-${day}T00:00:00.000Z`,
      endedAt: `2026-11-${day}T00:00:00.000Z`,
    });
  }

  const plain = store.renderResume({
    scope,
    now: "2026-11-29T12:00:00.000Z",
    timeZone: "UTC",
  });
  assert.doesNotMatch(plain, /專案摘要/);

  const withRollup = store.renderResume({
    scope,
    now: "2026-11-29T12:00:00.000Z",
    timeZone: "UTC",
    rollupDays: 30,
  });
  assert.match(withRollup, /## 專案摘要（近 30 天）/);
  assert.match(withRollup, /E20 summary/);
  store.close();
});

test("payload prune 預設只處理已 consolidate 的 events，還原後 payload 回來", () => {
  const store = new MemoryStore();
  const scope = "project:prune";
  const at = "2026-01-01T00:00:00.000Z";

  const consolidated = store.appendEvent({
    scope,
    kind: "turn.summary",
    occurredAt: at,
    payload: { sessionId: "ses_prune", message: "keep payload" },
  });
  const unconsolidated = store.appendEvent({
    scope,
    kind: "note",
    occurredAt: at,
    payload: { text: "only content" },
  });
  store.createEpisode({
    scope,
    title: "Prune session",
    summary: "done",
    startedAt: at,
    endedAt: at,
    sessionId: "ses_prune",
    eventIds: [consolidated.id],
  });
  store.db
    .prepare("UPDATE events SET recorded_at = ? WHERE scope_id = ?")
    .run(at, scope);

  const cutoff = "2026-02-01T00:00:00.000Z";
  const plan = store.planPayloadPrune({ before: cutoff });
  assert.equal(plan.eligibleCount, 1);
  assert.equal(plan.protectedCount, 1);
  assert.equal(plan.events[0].id, consolidated.id);

  const all = store.planPayloadPrune({
    before: cutoff,
    includeUnconsolidated: true,
  });
  assert.equal(all.eligibleCount, 2);

  store.markEventPayloadsArchived({
    events: [{ id: consolidated.id, sha256: "abc123" }],
    archiveRef: "payloads.jsonl",
  });
  const archived = store.getEvent(consolidated.id);
  assert.equal(archived.payload, null);
  assert.equal(archived.payloadArchived, true);
  assert.equal(archived.archiveRef, "payloads.jsonl");
  assert.equal(archived.sessionId, "ses_prune");
  assert.equal(
    store.listEvents({ scope, sessionId: "ses_prune" })[0].id,
    consolidated.id,
  );
  assert.throws(
    () => store.buildSessionDraft({ scope, sessionId: "ses_prune" }),
    ConflictError,
  );
  assert.equal(store.planPayloadPrune({ before: cutoff }).eligibleCount, 0);

  const copy = new MemoryStore();
  copy.importJson(store.exportJson());
  const copied = copy.getEvent(consolidated.id);
  assert.equal(copied.payloadArchived, true);
  assert.equal(copied.sessionId, "ses_prune");
  assert.equal(copied.archiveRef, "payloads.jsonl");
  copy.close();

  const restored = store.restoreEventPayloads({
    events: [
      {
        id: consolidated.id,
        payload: { sessionId: "ses_prune", message: "keep payload" },
      },
    ],
  });
  assert.equal(restored.restored, 1);
  assert.equal(restored.skipped, 0);
  assert.equal(store.getEvent(consolidated.id).payload.message, "keep payload");
  assert.equal(store.getEvent(consolidated.id).payloadArchived, false);
  assert.equal(
    store.buildSessionDraft({ scope, sessionId: "ses_prune" }).summary,
    "keep payload",
  );
  assert.equal(
    store.planPayloadPrune({ before: cutoff }).eligibleCount,
    1,
  );
  assert.equal(unconsolidated.id.length > 0, true);
  store.close();
});

test("getRelated 自動串起 same-key、共用引用與 provenance，不依賴手動 link", () => {
  const store = new MemoryStore();
  const at = "2026-11-29T00:00:00.000Z";
  const streamScope = "project:stream";
  const oryxScope = "project:oryx";

  const event = store.appendEvent({
    scope: streamScope,
    kind: "note",
    occurredAt: at,
    payload: { text: "IDR observation" },
  });
  const fact = store.writeFact({
    scope: streamScope,
    subject: "push.encoder",
    predicate: "idr_per_gop_boundary",
    value: "2 (commit cb1280f7, docs/pushdiag.md)",
    sourceEventId: event.id,
  });
  store.createEpisode({
    scope: streamScope,
    title: "Push diagnostics",
    summary: "double IDR finding",
    startedAt: at,
    endedAt: at,
    eventIds: [event.id],
  });
  const oryxFact = store.writeFact({
    scope: oryxScope,
    subject: "push.encoder",
    predicate: "idr_per_gop_boundary",
    value: "1",
  });
  store.createEpisode({
    scope: oryxScope,
    title: "Oryx finding",
    summary: "see cb1280f7 and docs/pushdiag.md",
    startedAt: at,
    endedAt: at,
  });
  store.link({
    fromType: "fact",
    fromId: fact.id,
    toType: "artifact",
    toId: "docs/pushdiag.md",
    relation: "documented_in",
  });
  store.writeFact({
    scope: oryxScope,
    subject: "debug",
    predicate: "marker",
    value: "ONLY-B-TOKEN",
  });

  const related = store.getRelated({ type: "fact", id: fact.id });
  const find = (type, id) =>
    related.related.find((item) => item.type === type && item.id === id);

  assert.equal(find("fact", oryxFact.id).relation, "same-key");
  assert.ok(
    related.related.some(
      (item) => item.type === "artifact" && item.id === "docs/pushdiag.md",
    ),
  );
  assert.ok(
    related.related.some(
      (item) =>
        item.type === "episode" &&
        item.scope === streamScope &&
        item.relation === "provenance",
    ),
  );
  assert.ok(
    related.related.some(
      (item) =>
        item.type === "episode" &&
        item.scope === oryxScope &&
        item.relation === "shared-token",
    ),
  );
  assert.ok(
    related.relatedScopes.some((entry) => entry.scope === oryxScope),
  );

  const suggestions = store.searchMemory({
    scope: streamScope,
    query: "ONLY-B-TOKEN",
  });
  assert.equal(suggestions.results.length, 0);
  assert.equal(suggestions.suggestedScopes[0].scope, oryxScope);
  assert.equal(suggestions.suggestedScopes[0].facts, 1);

  store.close();
});

test("writeFact 與 createEpisode 會自動建立精確引用 link", () => {
  const store = new MemoryStore();
  const scope = "project:stream";
  store.ensureScope("project:Oryx");
  store.ensureScope("domain:media");
  const fact = store.writeFact({
    scope,
    subject: "push.encoder",
    predicate: "idr_per_gop_boundary",
    value: "2 commit cb1280f7 docs/pushdiag.md project:Oryx domain:media project:MissingScope domain:MissingDomain https://example.com/?token=secret",
  });
  const factLinks = store.db
    .prepare("SELECT to_type, to_id FROM links WHERE from_type = 'fact' AND from_id = ?")
    .all(fact.id);
  assert.ok(
    factLinks.some(
      (link) => link.to_type === "commit" && link.to_id === "cb1280f7",
    ),
  );
  assert.ok(
    factLinks.some(
      (link) =>
        link.to_type === "artifact" && link.to_id === "docs/pushdiag.md",
    ),
  );
  assert.ok(
    factLinks.some(
      (link) => link.to_type === "project" && link.to_id === "project:oryx",
    ),
  );
  assert.ok(
    factLinks.some(
      (link) => link.to_type === "domain" && link.to_id === "domain:media",
    ),
  );
  assert.equal(
    factLinks.some((link) => link.to_type === "url"),
    false,
  );
  assert.equal(
    factLinks.some((link) => link.to_id === "project:missingscope"),
    false,
  );
  assert.equal(
    factLinks.some((link) => link.to_id === "domain:MissingDomain"),
    false,
  );

  const episode = store.createEpisode({
    scope,
    title: "See docs/pushdiag.md",
    summary: "commit cb1280f7",
    startedAt: "2026-11-29T00:00:00.000Z",
    endedAt: "2026-11-29T00:00:00.000Z",
  });
  const episodeLinks = store.db
    .prepare(
      "SELECT to_type, to_id FROM links WHERE from_type = 'episode' AND from_id = ?",
    )
    .all(episode.id);
  assert.ok(
    episodeLinks.some(
      (link) =>
        link.to_type === "artifact" && link.to_id === "docs/pushdiag.md",
    ),
  );
  assert.ok(
    episodeLinks.some(
      (link) => link.to_type === "commit" && link.to_id === "cb1280f7",
    ),
  );

  const related = store.getRelated({ type: "fact", id: fact.id });
  assert.ok(
    related.related.some(
      (item) =>
        item.type === "artifact" &&
        item.id === "docs/pushdiag.md" &&
        item.relation === "explicit",
    ),
  );
  assert.ok(
    related.related.some(
      (item) =>
        item.type === "project" &&
        item.id === "project:oryx" &&
        item.relation === "explicit",
    ),
  );
  assert.ok(
    related.related.some(
      (item) =>
        item.type === "domain" &&
        item.id === "domain:media" &&
        item.relation === "explicit",
    ),
  );
  store.close();
});

/** 建立只到 schema v4 的資料庫，供 v5 migration 測試使用。 */
function createV4Database(path) {
  const db = new DatabaseSync(path);
  db.exec(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       version INTEGER PRIMARY KEY,
       name TEXT NOT NULL,
       applied_at TEXT NOT NULL,
       note TEXT NOT NULL DEFAULT ''
     )`,
  );
  for (const migration of MIGRATIONS.filter((entry) => entry.version <= 4)) {
    migration.up(db);
    db.prepare(
      "INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)",
    ).run(migration.version, migration.name, new Date().toISOString());
  }
  db.prepare(
    "INSERT INTO meta(key, value) VALUES ('schema_version', '4')",
  ).run();
  return db;
}

test("v5 migration 把既有 scope 轉成 lowercase canonical", () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-scope-canon-"));
  const path = join(root, "memory.db");
  try {
    const legacy = createV4Database(path);
    legacy
      .prepare("INSERT INTO scopes(id, parent_id, created_at) VALUES (?, NULL, ?)")
      .run("project:MemoryKit", new Date().toISOString());
    legacy.close();

    const store = new MemoryStore({ path });
    assert.equal(store.schemaVersion, SCHEMA_VERSION);
    assert.deepEqual(
      store.listScopes().map((entry) => entry.id),
      ["project:memorykit"],
    );
    store.writeFact({
      scope: "project:MEMORYKIT",
      subject: "storage",
      predicate: "engine",
      value: "sqlite",
    });
    assert.equal(store.recall({ scope: "project:memorykit" }).length, 1);
    store.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("v5 migration 遇到大小寫碰撞時拒絕並回滾", () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-scope-collision-"));
  const path = join(root, "memory.db");
  try {
    const legacy = createV4Database(path);
    const insert = legacy.prepare(
      "INSERT INTO scopes(id, parent_id, created_at) VALUES (?, NULL, ?)",
    );
    insert.run("project:Foo", new Date().toISOString());
    insert.run("project:foo", new Date().toISOString());
    legacy.close();

    assert.throws(
      () => new MemoryStore({ path }),
      (error) =>
        error instanceof MigrationError &&
        error.code === "MIGRATION_FAILED",
    );

    const check = new DatabaseSync(path);
    const ids = check
      .prepare("SELECT id FROM scopes ORDER BY id")
      .all()
      .map((row) => row.id);
    assert.deepEqual(ids, ["project:Foo", "project:foo"]);
    check.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("auditMemory 找出 same-key、跨 scope link 與未整併項目", () => {
  const store = new MemoryStore();
  const at = "2026-11-29T00:00:00.000Z";
  const fact = store.writeFact({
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
  store.link({
    fromType: "fact",
    fromId: fact.id,
    toType: "project",
    toId: "project:b",
    relation: "related",
  });
  store.createEpisode({
    scope: "project:a",
    title: "No source events",
    summary: "manual",
    startedAt: at,
    endedAt: at,
  });
  store.appendEvent({
    scope: "project:a",
    kind: "turn.summary",
    occurredAt: at,
    payload: { sessionId: "ses_open", message: "not consolidated" },
  });
  store.appendEvent({
    scope: "project:a",
    kind: "work.note",
    occurredAt: at,
    payload: { sessionId: "ses_window", message: "window test" },
  });
  const windowEpisode = store.createEpisode({
    scope: "project:a",
    title: "Window gap",
    sessionId: "ses_window",
    startedAt: at,
    endedAt: at,
  });
  store.db
    .prepare("UPDATE episodes SET started_at = ?, ended_at = ? WHERE id = ?")
    .run(
      "2026-11-29T00:10:00.000Z",
      "2026-11-29T00:10:00.000Z",
      windowEpisode.id,
    );

  const report = store.auditMemory();
  const group = report.sameKey.find(
    (entry) =>
      entry.subject === "rtmp.gop" && entry.predicate === "idr_per_boundary",
  );
  assert.equal(group.scopeCount, 2);
  assert.equal(group.facts.length, 2);
  assert.ok(
    report.crossScopeLinks.some(
      (entry) =>
        entry.fromScope === "project:a" &&
        entry.toType === "project" &&
        entry.toId === "project:b",
    ),
  );
  assert.ok(
    report.episodesWithoutEvents.some(
      (entry) => entry.title === "No source events",
    ),
  );
  assert.ok(
    report.unconsolidatedSessions.some(
      (entry) => entry.sessionId === "ses_open" && entry.turns === 1,
    ),
  );
  assert.ok(
    report.episodeWindowMismatches.some(
      (entry) => entry.title === "Window gap",
    ),
  );
  store.close();
});

test("statusSnapshot 回傳 API version、scope、archive 與 intent", () => {
  const store = new MemoryStore();
  const scope = "project:status";
  store.writeFact({
    scope,
    subject: "storage",
    predicate: "engine",
    value: "sqlite",
  });

  const missingArchive = store.statusSnapshot();
  assert.equal(missingArchive.apiVersion, 1);
  assert.equal(missingArchive.db.schemaVersion, SCHEMA_VERSION);
  assert.ok(
    missingArchive.warnings.some((warning) => warning.code === "ARCHIVE_MISSING"),
  );

  store.recordArchive({
    at: new Date().toISOString(),
    path: "archive",
    hash: "abc",
  });
  const at = new Date().toISOString();
  store.appendEvent({
    scope,
    kind: "work.started",
    occurredAt: at,
    payload: {
      sessionId: "ses_status",
      task: "check status",
      leaseUntil: new Date(Date.now() + 3_600_000).toISOString(),
    },
  });

  const running = store.statusSnapshot();
  assert.equal(running.degraded, false);
  assert.equal(running.scopes[0].id, scope);
  assert.equal(running.intents.length, 1);
  assert.equal(running.intents[0].task, "check status");
  assert.equal(running.intents[0].stale, false);
  assert.ok(
    running.warnings.every((warning) => warning.code !== "ARCHIVE_MISSING"),
  );

  store.appendEvent({
    scope,
    kind: "work.finished",
    occurredAt: new Date().toISOString(),
    payload: { sessionId: "ses_status", task: "check status" },
  });
  assert.equal(store.statusSnapshot().intents.length, 0);
  store.close();
});

test("busy_timeout 讓同時寫入有界等待，BEGIN IMMEDIATE 不會立刻升級失敗", () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-lock-"));
  const path = join(root, "memory.db");
  const a = new MemoryStore({ path, busyTimeoutMs: 50 });
  const b = new MemoryStore({ path, busyTimeoutMs: 50 });
  try {
    assert.equal(
      Object.values(a.db.prepare("PRAGMA busy_timeout").get())[0],
      50,
    );

    a.db.exec("BEGIN IMMEDIATE");
    assert.throws(
      () =>
        b.writeFact({
          scope: "project:lock",
          subject: "lock",
          predicate: "test",
          value: "blocked",
        }),
      /locked|busy/i,
    );
    a.db.exec("ROLLBACK");

    const fact = b.writeFact({
      scope: "project:lock",
      subject: "lock",
      predicate: "test",
      value: "released",
    });
    assert.equal(fact.value, "released");
  } finally {
    try {
      a.db.exec("ROLLBACK");
    } catch {}
    a.close();
    b.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("readOnly store 可讀取既有資料但不可寫入", () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-readonly-"));
  const path = join(root, "memory.db");
  try {
    const writer = new MemoryStore({ path });
    writer.writeFact({
      scope: "project:readonly",
      subject: "storage",
      predicate: "engine",
      value: "sqlite",
    });
    writer.close();

    const reader = new MemoryStore({ path, readOnly: true });
    assert.equal(
      reader.recall({ scope: "project:readonly" })[0].value,
      "sqlite",
    );
    assert.throws(
      () =>
        reader.writeFact({
          scope: "project:readonly",
          subject: "storage",
          predicate: "mode",
          value: "wal",
        }),
      /readonly|read-only|attempt to write/i,
    );
    reader.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("同一個 opId 重放不會建立第二筆 fact 或 event", () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-idempotent-"));
  const path = join(root, "memory.db");
  const store = new MemoryStore({ path });
  try {
    const first = store.writeFact({
      scope: "project:demo",
      subject: "idempotent",
      predicate: "value",
      value: 1,
      opId: "op_idempotent_fact",
    });
    const replay = store.writeFact({
      scope: "project:demo",
      subject: "idempotent",
      predicate: "value",
      value: 2,
      opId: "op_idempotent_fact",
    });
    assert.equal(replay.id, first.id);
    assert.equal(replay.value, 1);
    assert.equal(store.recall({ scope: "project:demo" }).length, 1);

    const event = store.appendEvent({
      scope: "project:demo",
      kind: "note",
      payload: { text: "once" },
      opId: "op_idempotent_event",
    });
    const eventReplay = store.appendEvent({
      scope: "project:demo",
      kind: "note",
      payload: { text: "twice" },
      opId: "op_idempotent_event",
    });
    assert.equal(eventReplay.id, event.id);
    assert.equal(store.listEvents({ scope: "project:demo" }).length, 1);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("applied_ops prune 保留 spool 內的 opId 並預設 dry-run", () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-ops-prune-"));
  const path = join(root, "memory.db");
  const store = new MemoryStore({ path });
  try {
    store.writeFact({
      scope: "project:demo",
      subject: "ops",
      predicate: "one",
      value: 1,
      opId: "op_keep",
    });
    store.writeFact({
      scope: "project:demo",
      subject: "ops",
      predicate: "two",
      value: 2,
      opId: "op_delete",
    });

    const dry = store.pruneAppliedOps({
      before: "2099-01-01T00:00:00.000Z",
      protectOpIds: ["op_keep"],
    });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.total, 2);
    assert.equal(dry.deleted, 0);
    assert.deepEqual(
      dry.candidates.map((entry) => entry.opId),
      ["op_delete"],
    );

    const applied = store.pruneAppliedOps({
      before: "2099-01-01T00:00:00.000Z",
      protectOpIds: ["op_keep"],
      dryRun: false,
    });
    assert.equal(applied.deleted, 1);
    assert.equal(store.stats().appliedOps, 1);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("session episode 自動連結 session events，後續事件也會補上", () => {
  const store = new MemoryStore();
  const scope = "project:provenance";
  const sessionId = "ses_provenance";

  const started = store.appendEvent({
    scope,
    kind: "session.start",
    payload: { sessionId, source: "startup" },
    occurredAt: "2026-12-01T01:00:00.000Z",
  });
  const turn = store.appendEvent({
    scope,
    kind: "turn.summary",
    payload: { sessionId, message: "完成 provenance" },
    occurredAt: "2026-12-01T01:01:00.000Z",
  });

  const episode = store.createEpisode({
    scope,
    title: "provenance",
    sessionId,
  });
  assert.deepEqual(
    episode.eventIds.sort(),
    [started.id, turn.id].sort(),
  );
  assert.equal(episode.startedAt, started.occurredAt);
  assert.equal(episode.endedAt, turn.occurredAt);

  const later = store.appendEvent({
    scope,
    kind: "turn.summary",
    payload: { sessionId, message: "後續工作" },
    occurredAt: "2026-12-01T01:02:00.000Z",
  });
  assert.equal(store.getLatestSession({ scope }).sessionId, sessionId);
  assert.equal(store.getLatestSession({ scope }).lastKind, "turn.summary");
  const afterLate = store.getEpisode(episode.id);
  assert.ok(afterLate.eventIds.includes(later.id));
  assert.equal(afterLate.endedAt, later.occurredAt);

  const earlier = store.appendEvent({
    scope,
    kind: "session.start",
    payload: { sessionId, source: "resume" },
    occurredAt: "2026-12-01T00:59:00.000Z",
  });
  const afterEarly = store.getEpisode(episode.id);
  assert.ok(afterEarly.eventIds.includes(earlier.id));
  assert.equal(afterEarly.startedAt, earlier.occurredAt);

  const linked = store.linkEpisodeEvents({ episodeId: episode.id });
  assert.ok(linked.eventIds.includes(later.id));
  store.close();
});


test("repairEpisodeWindows 只擴張時間窗，預設 dry-run", () => {
  const store = new MemoryStore();
  const scope = "project:window-repair";
  const event = store.appendEvent({
    scope,
    kind: "turn.summary",
    occurredAt: "2026-12-01T01:00:00.000Z",
    payload: { sessionId: "ses_window_repair" },
  });
  const episode = store.createEpisode({
    scope,
    title: "window repair",
    sessionId: "ses_window_repair",
  });
  store.db
    .prepare("UPDATE episodes SET started_at = ?, ended_at = ? WHERE id = ?")
    .run(
      "2026-12-01T01:10:00.000Z",
      "2026-12-01T01:10:00.000Z",
      episode.id,
    );

  const preview = store.repairEpisodeWindows({ scope });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.candidates.length, 1);
  assert.equal(preview.candidates[0].startedAt, event.occurredAt);
  assert.equal(store.getEpisode(episode.id).startedAt, "2026-12-01T01:10:00.000Z");

  const applied = store.repairEpisodeWindows({ scope, dryRun: false });
  assert.equal(applied.updated, 1);
  assert.equal(store.getEpisode(episode.id).startedAt, event.occurredAt);
  assert.equal(
    store.getEpisode(episode.id).endedAt,
    "2026-12-01T01:10:00.000Z",
  );
  assert.equal(store.auditMemory().episodeWindowMismatches.length, 0);
  store.close();
});

test("episode merge 預設 dry-run，apply 後保留來源事件並刪除來源 episode", () => {
  const store = new MemoryStore();
  const scope = "project:merge";
  const first = store.appendEvent({
    scope,
    kind: "turn.summary",
    payload: { message: "first" },
    occurredAt: "2026-12-01T01:00:00.000Z",
  });
  const second = store.appendEvent({
    scope,
    kind: "turn.summary",
    payload: { message: "second" },
    occurredAt: "2026-12-01T02:00:00.000Z",
  });
  const target = store.createEpisode({
    scope,
    title: "target",
    summary: "first",
    startedAt: first.occurredAt,
    endedAt: first.occurredAt,
    eventIds: [first.id],
  });
  const source = store.createEpisode({
    scope,
    title: "source",
    summary: "second",
    startedAt: second.occurredAt,
    endedAt: second.occurredAt,
    eventIds: [second.id],
  });

  const plan = store.mergeEpisodes({
    into: target.id,
    from: [source.id.slice(0, 4)],
  });
  assert.equal(plan.dryRun, true);
  assert.equal(plan.eventIds.length, 2);
  assert.match(plan.summary, /first[\s\S]*second/);
  assert.equal(store.getEpisode(source.id).id, source.id);

  const merged = store.mergeEpisodes({
    into: target.id,
    from: [source.id],
    dryRun: false,
  });
  assert.equal(merged.dryRun, false);
  assert.equal(store.getEpisode(source.id), null);
  const result = store.getEpisode(target.id);
  assert.deepEqual(result.eventIds.sort(), [first.id, second.id].sort());
  assert.equal(result.startedAt, first.occurredAt);
  assert.equal(result.endedAt, second.occurredAt);
  store.close();
});

test("dashboard 配對碼建立 device、驗證 token，撤銷後立即失效", () => {
  const store = new MemoryStore();
  try {
    const pairing = store.createDashboardPairingCode({ ttlMinutes: 5, label: "Tablet" });
    assert.match(pairing.code, /^\d{6}$/);
    assert.equal(pairing.label, "Tablet");
    assert.ok(Date.parse(pairing.expiresAt) > Date.now());

    const wrong = pairing.code === "000000" ? "000001" : "000000";
    assert.throws(
      () => store.pairDashboardDevice({ code: wrong, label: "Wrong" }),
      ValidationError,
    );

    const paired = store.pairDashboardDevice({
      code: pairing.code,
      label: "Tablet",
      ip: "192.0.2.10",
      userAgent: "test-browser",
    });
    assert.match(paired.token, /^dev_[^.]+\./);
    assert.equal(paired.device.label, "Tablet");
    assert.equal(paired.device.permissions, "dashboard:read");

    const devices = store.listDashboardDevices();
    assert.equal(devices.length, 1);
    assert.equal(devices[0].id, paired.device.id);
    assert.equal("tokenHash" in devices[0], false);

    const auth = store.authenticateDashboardDevice({
      token: paired.token,
      ip: "192.0.2.10",
      userAgent: "test-browser",
    });
    assert.equal(auth.id, paired.device.id);

    assert.throws(
      () => store.pairDashboardDevice({ code: pairing.code, label: "Reuse" }),
      ValidationError,
    );
    assert.equal(
      store.authenticateDashboardDevice({ token: `${paired.device.id}.wrongsecret` }),
      null,
    );

    store.revokeDashboardDevice(paired.device.id);
    assert.equal(
      store.authenticateDashboardDevice({ token: paired.token }),
      null,
    );
    assert.ok(store.listDashboardDevices()[0].revokedAt);
    const audit = store.listDashboardAudit({ limit: 20 });
    const actions = audit.map((entry) => entry.action);
    assert.ok(actions.includes("pairing.created"));
    assert.ok(actions.includes("pairing.failed"));
    assert.ok(actions.includes("pairing.succeeded"));
    assert.ok(actions.includes("device.revoked"));
    assert.equal(JSON.stringify(audit).includes(pairing.code), false);
  } finally {
    store.close();
  }
});

test("dashboard 重新配對可替換既有裝置，舊 token 立即失效", () => {
  const store = new MemoryStore();
  try {
    const firstCode = store.createDashboardPairingCode({ label: "iPad" });
    const first = store.pairDashboardDevice({
      code: firstCode.code,
      label: "iPad",
      ip: "192.0.2.10",
      userAgent: "first-browser",
    });

    assert.throws(
      () =>
        store.createDashboardPairingCode({
          label: "iPad",
          replacesDeviceId: "dev_missing",
        }),
      NotFoundError,
    );

    const replacementCode = store.createDashboardPairingCode({
      replacesDeviceId: first.device.id,
    });
    assert.equal(replacementCode.replacesDeviceId, first.device.id);
    assert.equal(replacementCode.label, "iPad");

    const replacement = store.pairDashboardDevice({
      code: replacementCode.code,
      ip: "192.0.2.11",
      userAgent: "replacement-browser",
    });
    assert.equal(replacement.device.label, "iPad");
    assert.equal(replacement.replacedDeviceId, first.device.id);
    assert.notEqual(replacement.device.id, first.device.id);

    assert.equal(
      store.authenticateDashboardDevice({ token: first.token }),
      null,
    );
    assert.equal(
      store.authenticateDashboardDevice({ token: replacement.token })?.id,
      replacement.device.id,
    );

    const oldDevice = store
      .listDashboardDevices()
      .find((device) => device.id === first.device.id);
    assert.ok(oldDevice?.revokedAt);

    const revoked = store
      .listDashboardAudit({ limit: 20 })
      .find((entry) => entry.action === "device.revoked" && entry.deviceId === first.device.id);
    assert.equal(revoked?.detail.reason, "replaced");
    assert.equal(revoked?.detail.replacementDeviceId, replacement.device.id);
  } finally {
    store.close();
  }
});

test("config 檔案提供 db 與 dashboard 預設，CLI/env 可覆寫", () => {
  const root = mkdtempSync(join(tmpdir(), "memorykit-config-"));
  const configPath = join(root, "config.json");
  const env = { MEMORYKIT_CONFIG: configPath };
  try {
    assert.equal(readMemoryKitConfig({ env }).exists, false);
    writeMemoryKitConfig(
      {
        db: join(root, "memory.db"),
        dashboard: { host: "0.0.0.0", port: 19323, localTrust: false, trustProxy: true },
      },
      { env },
    );
    const stored = readMemoryKitConfig({ env });
    assert.equal(stored.exists, true);
    assert.equal(stored.data.db, join(root, "memory.db"));
    assert.equal(resolveDbPath({ env }), join(root, "memory.db"));
    assert.equal(
      resolveDbPath({ env, explicit: join(root, "explicit.db") }),
      join(root, "explicit.db"),
    );
    assert.equal(
      resolveDbPath({ env: { ...env, MEMORYKIT_DB: join(root, "env.db") } }),
      join(root, "env.db"),
    );
    const dashboard = resolveDashboardConfig({ env, config: stored });
    assert.equal(dashboard.host, "0.0.0.0");
    assert.equal(dashboard.port, 19323);
    assert.equal(dashboard.localTrust, false);
    assert.equal(dashboard.trustProxy, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
