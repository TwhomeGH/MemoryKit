import { randomUUID } from "node:crypto";

import { openDatabase } from "./db.mjs";

const DEFAULT_LIMIT = 20;

function now() {
  return new Date().toISOString();
}

function asJson(value) {
  return JSON.stringify(value);
}

function textValue(value) {
  return typeof value === "string" ? value : asJson(value);
}

function parseJson(value, fallback) {
  if (value === null || value === undefined) {
    return fallback;
  }
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function eventFromRow(row) {
  return {
    id: row.id,
    scope: row.scope_id,
    kind: row.kind,
    source: row.source,
    occurredAt: row.occurred_at,
    recordedAt: row.recorded_at,
    visibility: row.visibility,
    payload: parseJson(row.payload_json, {}),
    metadata: parseJson(row.metadata_json, {}),
  };
}

function factFromRow(row) {
  return {
    id: row.id,
    scope: row.scope_id,
    subject: row.subject,
    predicate: row.predicate,
    value: parseJson(row.value_json, null),
    sourceEventId: row.source_event_id,
    confidence: row.confidence,
    validFrom: row.valid_from,
    recordedAt: row.recorded_at,
    visibility: row.visibility,
    supersededBy: row.superseded_by,
    supersededAt: row.superseded_at,
  };
}

function episodeFromRow(row, eventIds = []) {
  return {
    id: row.id,
    scope: row.scope_id,
    title: row.title,
    summary: row.summary,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    recordedAt: row.recorded_at,
    visibility: row.visibility,
    eventIds,
  };
}

/**
 * 本機優先的記憶基座：append-only 事件、版本化事實與關聯。
 *
 * 這個 store 刻意不認識 agent、插件或特定領域。
 */
export class MemoryStore {
  /**
   * @param {{ path?: string }} [options]
   */
  constructor({ path = ":memory:" } = {}) {
    this.db = openDatabase(path);
  }

  close() {
    this.db.close();
  }

  /**
   * 建立 scope；已存在則保持原狀。
   *
   * @param {string} id
   * @param {string | null} [parentId]
   */
  ensureScope(id, parentId = null) {
    if (!id) {
      throw new Error("scope id is required");
    }
    this.db
      .prepare("INSERT OR IGNORE INTO scopes(id, parent_id, created_at) VALUES (?, ?, ?)")
      .run(id, parentId, now());
  }

  /**
   * 追加一筆不可修改的事件。
   *
   * @param {{
   *   scope: string,
   *   kind: string,
   *   source?: string,
   *   occurredAt?: string,
   *   visibility?: string,
   *   payload?: unknown,
   *   metadata?: unknown,
   * }} input
   */
  appendEvent({
    scope,
    kind,
    source = "manual",
    occurredAt,
    visibility = "private",
    payload = {},
    metadata = {},
  }) {
    if (!scope || !kind) {
      throw new Error("scope and kind are required");
    }
    this.ensureScope(scope);

    const id = randomUUID();
    const recordedAt = now();
    this.db
      .prepare(
        `INSERT INTO events(
          id, scope_id, kind, source, occurred_at, recorded_at,
          visibility, payload_json, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        scope,
        kind,
        source,
        occurredAt ?? recordedAt,
        recordedAt,
        visibility,
        asJson(payload),
        asJson(metadata),
      );

    return this.getEvent(id);
  }

  /** @param {string} id */
  getEvent(id) {
    const row = this.db.prepare("SELECT * FROM events WHERE id = ?").get(id);
    return row ? eventFromRow(row) : null;
  }

  /**
   * 寫入一筆版本化事實；傳入 `supersedes` 會把舊事實標記為已取代。
   *
   * @param {{
   *   scope: string,
   *   subject: string,
   *   predicate: string,
   *   value: unknown,
   *   sourceEventId?: string | null,
   *   confidence?: number,
   *   validFrom?: string,
   *   visibility?: string,
   *   supersedes?: string | null,
   * }} input
   */
  writeFact({
    scope,
    subject,
    predicate,
    value,
    sourceEventId = null,
    confidence = 1,
    validFrom,
    visibility = "private",
    supersedes = null,
  }) {
    if (!scope || !subject || !predicate) {
      throw new Error("scope, subject and predicate are required");
    }
    if (sourceEventId && !this.getEvent(sourceEventId)) {
      throw new Error(`source event not found: ${sourceEventId}`);
    }
    this.ensureScope(scope);

    const id = randomUUID();
    const recordedAt = now();
    const startsAt = validFrom ?? recordedAt;

    this.db.exec("BEGIN");
    try {
      // 先 insert：舊資料列會指向新 id，因此新資料列必須先存在，
      // 才能通過 foreign_keys = ON 的 supersede 更新。
      this.db
        .prepare(
          `INSERT INTO facts(
            id, scope_id, subject, predicate, value_json, value_text,
            source_event_id, confidence, valid_from, recorded_at, visibility
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          scope,
          subject,
          predicate,
          asJson(value),
          textValue(value),
          sourceEventId,
          confidence,
          startsAt,
          recordedAt,
          visibility,
        );

      if (supersedes) {
        const old = this.getFact(supersedes);
        if (!old) {
          throw new Error(`fact to supersede not found: ${supersedes}`);
        }
        if (old.scope !== scope) {
          throw new Error("cannot supersede a fact in another scope");
        }
        const updated = this.db
          .prepare(
            "UPDATE facts SET superseded_by = ?, superseded_at = ? WHERE id = ? AND superseded_by IS NULL",
          )
          .run(id, recordedAt, supersedes);
        if (updated.changes !== 1) {
          throw new Error(`fact is already superseded: ${supersedes}`);
        }
      }

      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }

    return this.getFact(id);
  }

  /** @param {string} id */
  getFact(id) {
    const row = this.db.prepare("SELECT * FROM facts WHERE id = ?").get(id);
    return row ? factFromRow(row) : null;
  }

  /**
   * 回傳目前事實；`asOf` 可查詢指定時間點的有效版本。
   *
   * @param {{
   *   scope: string,
   *   query?: string,
   *   asOf?: string,
   *   includeSuperseded?: boolean,
   *   limit?: number,
   * }} input
   */
  recall({
    scope,
    query = "",
    asOf = null,
    includeSuperseded = false,
    limit = DEFAULT_LIMIT,
  }) {
    if (!scope) {
      throw new Error("scope is required");
    }

    const clauses = ["scope_id = ?"];
    const params = [scope];

    if (!includeSuperseded) {
      if (asOf) {
        clauses.push("valid_from <= ?");
        params.push(asOf);
        clauses.push("(superseded_at IS NULL OR superseded_at > ?)");
        params.push(asOf);
      } else {
        clauses.push("superseded_by IS NULL");
        clauses.push("valid_from <= ?");
        params.push(now());
      }
    } else if (asOf) {
      clauses.push("valid_from <= ?");
      params.push(asOf);
    }

    if (query.trim()) {
      const like = `%${query.trim()}%`;
      clauses.push("(subject LIKE ? OR predicate LIKE ? OR value_text LIKE ?)");
      params.push(like, like, like);
    }

    params.push(Math.max(1, Math.min(100, Number(limit) || DEFAULT_LIMIT)));
    const rows = this.db
      .prepare(
        `SELECT * FROM facts
         WHERE ${clauses.join(" AND ")}
         ORDER BY recorded_at DESC
         LIMIT ?`,
      )
      .all(...params);

    return rows.map(factFromRow);
  }

  /**
   * 關聯兩個實體，例如 fact ↔ 檔案／commit。
   *
   * @param {{
   *   fromType: string,
   *   fromId: string,
   *   toType: string,
   *   toId: string,
   *   relation?: string,
   * }} input
   */
  link({ fromType, fromId, toType, toId, relation = "related" }) {
    if (!fromType || !fromId || !toType || !toId) {
      throw new Error("from/to type and id are required");
    }

    const id = randomUUID();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO links(
          id, from_type, from_id, to_type, to_id, relation, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, fromType, fromId, toType, toId, relation, now());

    const row = this.db
      .prepare(
        `SELECT * FROM links
         WHERE from_type = ? AND from_id = ? AND to_type = ? AND to_id = ? AND relation = ?`,
      )
      .get(fromType, fromId, toType, toId, relation);
    return row
      ? {
          id: row.id,
          fromType: row.from_type,
          fromId: row.from_id,
          toType: row.to_type,
          toId: row.to_id,
          relation: row.relation,
          createdAt: row.created_at,
        }
      : null;
  }

  /**
   * 建立一段工作日誌 episode，並選擇性連結來源事件。
   *
   * @param {{
   *   scope: string,
   *   title: string,
   *   summary?: string,
   *   startedAt: string,
   *   endedAt: string,
   *   eventIds?: string[],
   *   visibility?: string,
   * }} input
   */
  createEpisode({
    scope,
    title,
    summary = "",
    startedAt,
    endedAt,
    eventIds = [],
    visibility = "private",
  }) {
    if (!scope || !title || !startedAt || !endedAt) {
      throw new Error("scope, title, startedAt and endedAt are required");
    }
    if (endedAt < startedAt) {
      throw new Error("endedAt must not be earlier than startedAt");
    }
    this.ensureScope(scope);

    const ids = [...new Set(eventIds)];
    for (const eventId of ids) {
      const event = this.getEvent(eventId);
      if (!event) {
        throw new Error(`event not found: ${eventId}`);
      }
      if (event.scope !== scope) {
        throw new Error(`event belongs to another scope: ${eventId}`);
      }
    }

    const id = randomUUID();
    const recordedAt = now();

    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          `INSERT INTO episodes(
            id, scope_id, title, summary, started_at, ended_at, recorded_at, visibility
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, scope, title, summary, startedAt, endedAt, recordedAt, visibility);

      const insert = this.db.prepare(
        "INSERT OR IGNORE INTO episode_events(episode_id, event_id) VALUES (?, ?)",
      );
      for (const eventId of ids) {
        insert.run(id, eventId);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }

    return this.getEpisode(id);
  }

  /** @param {string} id */
  getEpisode(id) {
    const row = this.db.prepare("SELECT * FROM episodes WHERE id = ?").get(id);
    if (!row) {
      return null;
    }
    const eventIds = this.db
      .prepare(
        `SELECT event_id FROM episode_events
         WHERE episode_id = ?
         ORDER BY event_id`,
      )
      .all(id)
      .map((entry) => entry.event_id);
    return episodeFromRow(row, eventIds);
  }

  /**
   * 列出指定 scope 的 episode，依開始時間由新到舊。
   *
   * @param {{
   *   scope: string,
   *   from?: string,
   *   to?: string,
   *   limit?: number,
   * }} input
   */
  listEpisodes({ scope, from = null, to = null, limit = DEFAULT_LIMIT }) {
    if (!scope) {
      throw new Error("scope is required");
    }

    const clauses = ["scope_id = ?"];
    const params = [scope];
    if (from) {
      clauses.push("ended_at >= ?");
      params.push(from);
    }
    if (to) {
      clauses.push("started_at <= ?");
      params.push(to);
    }
    params.push(Math.max(1, Math.min(100, Number(limit) || DEFAULT_LIMIT)));

    return this.db
      .prepare(
        `SELECT * FROM episodes
         WHERE ${clauses.join(" AND ")}
         ORDER BY started_at DESC
         LIMIT ?`,
      )
      .all(...params)
      .map((row) => this.getEpisode(row.id));
  }

  /**
   * 將 episode 串成工作日誌的 derived Markdown view。
   *
   * @param {{ scope: string, from?: string, to?: string, limit?: number }} input
   * @returns {string}
   */
  renderJournal({ scope, from = null, to = null, limit = 50 }) {
    const episodes = this.listEpisodes({ scope, from, to, limit });
    if (episodes.length === 0) {
      return "# 工作日誌\n\n（沒有紀錄）\n";
    }

    const lines = ["# 工作日誌", ""];
    let currentDate = null;
    for (const episode of episodes) {
      const date = episode.startedAt.slice(0, 10);
      if (date !== currentDate) {
        if (currentDate !== null) {
          lines.push("");
        }
        lines.push(`## ${date}`, "");
        currentDate = date;
      }
      lines.push(`### ${episode.title}`, "");
      if (episode.summary) {
        lines.push(episode.summary, "");
      }
      if (episode.eventIds.length > 0) {
        lines.push(`來源事件：${episode.eventIds.length} 筆`, "");
      }
    }
    return `${lines.join("\n").trimEnd()}\n`;
  }

  /** 回傳資料表筆數，供健康檢查使用。 */
  stats() {
    const count = (table) => this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
    return {
      scopes: count("scopes"),
      events: count("events"),
      facts: count("facts"),
      episodes: count("episodes"),
      links: count("links"),
    };
  }

  /** 匯出所有資料列，供備份或檢查。 */
  exportJson() {
    const table = (name) => this.db.prepare(`SELECT * FROM ${name}`).all();
    return {
      schemaVersion: 1,
      scopes: table("scopes"),
      events: table("events"),
      facts: table("facts"),
      links: table("links"),
    };
  }
}
