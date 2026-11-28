import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  ConflictError,
  MemoryStore,
  MIGRATIONS,
  NotFoundError,
  SCHEMA_VERSION,
  SchemaVersionError,
  ValidationError,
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
    legacy
      .prepare("INSERT INTO meta(key, value) VALUES ('schema_version', ?)")
      .run(String(SCHEMA_VERSION));
    legacy.close();

    const store = new MemoryStore({ path });
    assert.equal(store.schemaVersion, SCHEMA_VERSION);
    const fact = store.writeFact({
      scope: "project:demo",
      subject: "storage",
      predicate: "engine",
      value: "sqlite",
    });
    assert.equal(store.getFact(fact.id).value, "sqlite");
    store.close();

    const check = new DatabaseSync(path);
    const rows = check
      .prepare("SELECT version, note FROM schema_migrations ORDER BY version")
      .all();
    assert.deepEqual(
      rows.map((row) => row.version),
      MIGRATIONS.map((migration) => migration.version),
    );
    assert.ok(rows.every((row) => row.note === "baseline"));
    check.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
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
