import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { MemoryStore } from "../src/index.mjs";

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
