import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";

import { openDatabase, openDatabaseReadOnly } from "./db.mjs";
import { ConflictError, NotFoundError, ValidationError } from "./errors.mjs";
import { importJson as importJsonData } from "./import.mjs";
import { SCHEMA_VERSION } from "./schema.mjs";
import { findSimilarScopes, normalizeScopeId } from "./scope.mjs";
import { dayWindow, dateInTimeZone, requireTimeZone } from "./time.mjs";
import {
  normalizeLimit,
  optionalTimestamp,
  requireConfidence,
  requireJsonValue,
  requireText,
  requireTimestamp,
} from "./validate.mjs";

const DEFAULT_LIMIT = 20;

/** Status API 的版本；CLI 與 Web 共用。 */
export const STATUS_API_VERSION = 1;

function now() {
  return new Date().toISOString();
}

/** @param {string} value */
function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

/** @param {string} left @param {string} right */
function safeEqualHex(left, right) {
  const a = Buffer.from(String(left), "utf8");
  const b = Buffer.from(String(right), "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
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

/** 把事實值或摘要壓成單行，避免 resume 輸出失控。 */
function summarizeValue(value, limit = 200) {
  const text = typeof value === "string" ? value : asJson(value);
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > limit ? `${oneLine.slice(0, limit - 1)}…` : oneLine;
}

/**
 * resume 專用摘要：長 episode 取最後一段，讓 append 後的最新工作可見。
 * 完整摘要仍保留在 episode 與 rollup。
 */
function resumeSummary(value, limit = 160) {
  const text = typeof value === "string" ? value : asJson(value);
  const segments = text
    .split(/\n{2,}/)
    .map((segment) => segment.trim())
    .filter(Boolean);
  return summarizeValue(segments.at(-1) ?? text, limit);
}

/** 判斷是否為機器生成的 JSON 摘要（例如 Codex app 的 suggestion payload）。 */
function isMachineGeneratedSummary(text) {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === "object";
  } catch {
    return false;
  }
}

/** 高訊號引用：commit、檔案路徑、URL、scope 名稱。 */
const REFERENCE_PATTERNS = [
  /\b(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/gi,
  /\b(?:[A-Za-z]:[\\/]|\.{0,2}[\\/])?(?:[A-Za-z0-9_.-]+[\\/])+[A-Za-z0-9_.-]+\.(?:md|mjs|js|ts|tsx|jsx|json|py|rs|go|kt|java|yml|yaml|toml|sql|sh|ps1|cmd|txt|html|css|pdf)\b/gi,
  /\bhttps?:\/\/[^\s<>"')]+/gi,
  /\bproject:[A-Za-z0-9_.-]+\b/g,
  /\bdomain:[A-Za-z0-9_.-]+\b/g,
];

/**
 * 抽出可用於跨 scope 關聯的精確引用；不做模糊比對。
 *
 * @param {string} text
 * @returns {string[]}
 */
function extractReferenceTokens(text) {
  const seen = new Set();
  const tokens = [];
  for (const pattern of REFERENCE_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const value = match[0];
      const key = value.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        tokens.push(value);
      }
      if (tokens.length >= 8) {
        return tokens;
      }
    }
  }
  return tokens;
}

const RELATION_PRIORITY = {
  explicit: 0,
  provenance: 1,
  "same-key": 2,
  "shared-token": 3,
};

/**
 * 把精確引用分類成 link target；URL 不自動寫入，避免把敏感查詢參數搬進 links。
 *
 * @param {string} token
 * @returns {{ type: string, id: string } | null}
 */
function classifyReferenceToken(token) {
  if (/^(project|domain):/i.test(token)) {
    return {
      type: token.slice(0, token.indexOf(":")).toLowerCase(),
      id: token,
    };
  }
  if (/^https?:\/\//i.test(token)) {
    return null;
  }
  if (/^[0-9a-f]{7,40}$/i.test(token)) {
    return { type: "commit", id: token };
  }
  return { type: "artifact", id: token };
}

/** 保留換行的截斷，供 session 草稿摘要使用。 */
function clipText(value, limit) {
  const trimmed = value.trim();
  return trimmed.length > limit ? `${trimmed.slice(0, limit)}…` : trimmed;
}

function eventFromRow(row) {
  const archived = Boolean(row.payload_archived_at);
  const payload = archived ? null : parseJson(row.payload_json, {});
  return {
    id: row.id,
    scope: row.scope_id,
    kind: row.kind,
    source: row.source,
    occurredAt: row.occurred_at,
    recordedAt: row.recorded_at,
    visibility: row.visibility,
    sessionId:
      row.session_id ??
      (payload && typeof payload === "object" && typeof payload.sessionId === "string"
        ? payload.sessionId
        : null),
    payload,
    payloadArchived: archived,
    archiveRef: row.payload_archive_ref ?? null,
    payloadSha256: row.payload_sha256 ?? null,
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
    sessionId: row.session_id ?? null,
    source: row.source ?? "manual",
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
  constructor({ path = ":memory:", busyTimeoutMs = 5000, readOnly = false } = {}) {
    this.readOnly = readOnly;
    this.inTransaction = false;
    this.db = readOnly
      ? openDatabaseReadOnly(path, { busyTimeoutMs })
      : openDatabase(path, { busyTimeoutMs });
  }

  close() {
    this.db.close();
  }

  /**
   * 已有交易時直接執行，讓巢狀寫入共用同一個 SQLite transaction。
   *
   * @template T
   * @param {() => T} fn
   * @returns {T}
   */
  transaction(fn) {
    if (this.inTransaction) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.inTransaction = true;
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.inTransaction = false;
    }
  }

  /**
   * 查詢已套用的 opId；有記錄代表是重放，直接回傳原始結果。
   *
   * @param {string | null} opId
   */
  getAppliedOp(opId) {
    if (!opId) return null;
    const row = this.db
      .prepare("SELECT result_json FROM applied_ops WHERE op_id = ?")
      .get(requireText(opId, "opId"));
    return row ? parseJson(row.result_json, null) : null;
  }

  /**
   * 在寫入 transaction 內記錄 opId，確保資料與冪等紀錄一起 commit。
   *
   * @param {{
   *   opId?: string | null,
   *   operation: string,
   *   scope?: string | null,
   *   result: unknown,
   * }} input
   */
  recordAppliedOp({ opId, operation, scope = null, result }) {
    if (!opId) return;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO applied_ops(
          op_id, operation, scope_id, commit_seq, result_json, applied_at
        ) VALUES (?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        requireText(opId, "opId"),
        requireText(operation, "operation"),
        scope,
        asJson(result),
        now(),
      );
  }

  /**
   * 建立 scope；已存在則保持原狀。
   *
   * @param {string} id
   * @param {string | null} [parentId]
   */
  ensureScope(id, parentId = null) {
    const scopeId = this.resolveScopeAlias(requireText(id, "scope id"));
    const parent = parentId === null ? null : requireText(parentId, "parent scope id");
    this.db
      .prepare("INSERT OR IGNORE INTO scopes(id, parent_id, created_at) VALUES (?, ?, ?)")
      .run(scopeId, parent, now());
    return scopeId;
  }

  /**
   * 把 scope 或 alias 解析為 canonical scope ID。
   *
   * @param {string} scope
   * @returns {string}
   */
  resolveScopeAlias(scope) {
    const canonical = normalizeScopeId(requireText(scope, "scope"));
    const row = this.db
      .prepare("SELECT scope_id FROM scope_aliases WHERE alias = ?")
      .get(canonical);
    return row?.scope_id ?? canonical;
  }

  /**
   * 建立 scope alias；alias 會正規化成小寫。
   *
   * @param {{ alias: string, scope: string }} input
   */
  addScopeAlias({ alias, scope }) {
    const aliasId = normalizeScopeId(requireText(alias, "alias"));
    const target = this.resolveScopeAlias(requireText(scope, "scope"));
    if (aliasId === target) {
      throw new ConflictError("alias must differ from its target scope");
    }
    if (this.db.prepare("SELECT 1 FROM scopes WHERE id = ?").get(aliasId)) {
      throw new ConflictError(`alias collides with existing scope: ${aliasId}`);
    }
    if (!this.db.prepare("SELECT 1 FROM scopes WHERE id = ?").get(target)) {
      throw new NotFoundError(`scope not found: ${target}`);
    }
    const createdAt = now();
    this.db
      .prepare(
        `INSERT INTO scope_aliases(alias, scope_id, created_at)
         VALUES (?, ?, ?)
         ON CONFLICT(alias) DO UPDATE SET
           scope_id = excluded.scope_id, created_at = excluded.created_at`,
      )
      .run(aliasId, target, createdAt);
    return { alias: aliasId, scope: target, createdAt };
  }

  /**
   * @param {{ scope?: string | null }} [input]
   * @returns {Array<{ alias: string, scope: string, createdAt: string }>}
   */
  listScopeAliases({ scope = null } = {}) {
    const target = scope === null ? null : this.resolveScopeAlias(scope);
    const rows =
      target === null
        ? this.db.prepare("SELECT * FROM scope_aliases ORDER BY alias").all()
        : this.db
            .prepare("SELECT * FROM scope_aliases WHERE scope_id = ? ORDER BY alias")
            .all(target);
    return rows.map((row) => ({
      alias: row.alias,
      scope: row.scope_id,
      createdAt: row.created_at,
    }));
  }

  /** @param {{ alias: string }} input */
  removeScopeAlias({ alias }) {
    const aliasId = normalizeScopeId(requireText(alias, "alias"));
    const result = this.db
      .prepare("DELETE FROM scope_aliases WHERE alias = ?")
      .run(aliasId);
    return { removed: result.changes === 1, alias: aliasId };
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
   *   opId?: string | null,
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
    opId = null,
  }) {
    const applied = this.getAppliedOp(opId);
    if (applied) return applied;
    scope = this.resolveScopeAlias(requireText(scope, "scope"));
    requireText(kind, "kind");
    requireText(source, "source");
    requireJsonValue(payload, "payload");
    requireJsonValue(metadata, "metadata");
    const visible = requireText(visibility, "visibility");
    const recordedAt = now();
    const happenedAt = requireTimestamp(occurredAt ?? recordedAt, "occurredAt");
    const sessionId =
      payload &&
      typeof payload === "object" &&
      !Array.isArray(payload) &&
      typeof payload.sessionId === "string"
        ? payload.sessionId
        : null;
    this.ensureScope(scope);

    const id = randomUUID();
    return this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO events(
            id, scope_id, kind, source, occurred_at, recorded_at,
            visibility, payload_json, metadata_json, session_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          scope,
          kind,
          source,
          happenedAt,
          recordedAt,
          visible,
          asJson(payload),
          asJson(metadata),
          sessionId,
        );

      // 同一個 session 已有 episode 時，後續事件仍要留下 provenance。
      // 這是 additive link，不修改 episode 內容。
      if (sessionId) {
        const episode = this.db
          .prepare(
            "SELECT id FROM episodes WHERE scope_id = ? AND session_id = ?",
          )
          .get(scope, sessionId);
        if (episode) {
          this.db
            .prepare(
              "INSERT OR IGNORE INTO episode_events(episode_id, event_id) VALUES (?, ?)",
            )
            .run(episode.id, id);
          this._expandEpisodeWindow(episode.id, happenedAt);
        }
      }

      const result = this.getEvent(id);
      this.recordAppliedOp({ opId, operation: "event.append", scope, result });
      return result;
    });
  }

  /** @param {string} id */
  getEvent(id) {
    const row = this.db.prepare("SELECT * FROM events WHERE id = ?").get(id);
    return row ? eventFromRow(row) : null;
  }

  /**
   * 規劃 payload 冷儲存：回傳可 offload 的 events，不寫入任何資料。
   *
   * 預設只納入已連結到 episode 的 events；未 consolidate 的 payload 是唯一內容，
   * 必須明確傳 `includeUnconsolidated` 才會納入。
   *
   * @param {{
   *   before: string,
   *   includeUnconsolidated?: boolean,
   * }} input
   */
  planPayloadPrune({ before, includeUnconsolidated = false }) {
    const cutoff = requireTimestamp(before, "before");
    if (Date.parse(cutoff) > Date.now()) {
      throw new ValidationError("before must be in the past");
    }

    const rows = this.db
      .prepare(
        `SELECT e.*,
           (SELECT COUNT(*) FROM episode_events ee WHERE ee.event_id = e.id)
             AS episode_links
         FROM events e
         WHERE e.recorded_at < ?
           AND e.payload_archived_at IS NULL
           AND e.payload_json NOT IN ('{}', '')
         ORDER BY e.recorded_at ASC`,
      )
      .all(cutoff);

    const packets = rows.map((row) => ({
      ...eventFromRow(row),
      episodeLinks: row.episode_links,
    }));
    const eligible = includeUnconsolidated
      ? packets
      : packets.filter((event) => event.episodeLinks > 0);
    const protectedCount = includeUnconsolidated
      ? 0
      : packets.length - eligible.length;

    return {
      before: cutoff,
      includeUnconsolidated,
      totalCandidates: packets.length,
      eligibleCount: eligible.length,
      protectedCount,
      bytes: eligible.reduce(
        (sum, event) => sum + Buffer.byteLength(JSON.stringify(event.payload)),
        0,
      ),
      events: eligible,
    };
  }

  /**
   * 把已寫入冷儲存的 payload 從 events 移除，保留 event header 與 provenance。
   *
   * @param {{
   *   events: Array<{ id: string, sha256: string }>,
   *   archiveRef: string,
   * }} input
   */
  markEventPayloadsArchived({ events, archiveRef }) {
    const ref = requireText(archiveRef, "archiveRef");
    if (!Array.isArray(events)) {
      throw new ValidationError("events must be an array");
    }
    if (events.length === 0) {
      return { archived: 0, archivedAt: null, archiveRef: ref };
    }

    const archivedAt = now();
    const update = this.db.prepare(
      `UPDATE events
       SET payload_json = '{}', payload_archived_at = ?,
           payload_archive_ref = ?, payload_sha256 = ?
       WHERE id = ? AND payload_archived_at IS NULL`,
    );

    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const event of events) {
        const id = requireText(event?.id, "event id");
        const sha256 = requireText(event?.sha256, "event sha256");
        const result = update.run(archivedAt, ref, sha256, id);
        if (result.changes !== 1) {
          throw new ConflictError(`event payload already archived or missing: ${id}`);
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }

    return { archived: events.length, archivedAt, archiveRef: ref };
  }

  /**
   * 清理已套用的 opId；預設 dry-run。
   *
   * 呼叫端應把目前 spool 內的 opId 傳進 `protectOpIds`，避免刪掉尚未 replay
   * 的冪等紀錄。
   *
   * @param {{
   *   before: string,
   *   protectOpIds?: string[],
   *   dryRun?: boolean,
   *   limit?: number,
   * }} input
   */
  pruneAppliedOps({ before, protectOpIds = [], dryRun = true, limit = 1000 }) {
    const cutoff = requireTimestamp(before, "before");
    if (!Array.isArray(protectOpIds)) {
      throw new ValidationError("protectOpIds must be an array");
    }
    const protect = new Set(protectOpIds.map((id) => requireText(id, "opId")));
    const rows = this.db
      .prepare(
        `SELECT op_id, operation, scope_id, applied_at
         FROM applied_ops
         WHERE applied_at < ?
         ORDER BY applied_at ASC`,
      )
      .all(cutoff);
    const candidates = rows
      .filter((row) => !protect.has(row.op_id))
      .slice(0, normalizeLimit(limit, 1000))
      .map((row) => ({
        opId: row.op_id,
        operation: row.operation,
        scope: row.scope_id,
        appliedAt: row.applied_at,
      }));
    const eligible = rows.filter((row) => !protect.has(row.op_id)).length;

    if (!dryRun && candidates.length > 0) {
      const remove = this.db.prepare("DELETE FROM applied_ops WHERE op_id = ?");
      this.transaction(() => {
        for (const candidate of candidates) {
          remove.run(candidate.opId);
        }
      });
    }

    return {
      before: cutoff,
      dryRun,
      total: rows.length,
      eligible,
      protected: rows.length - eligible,
      remaining: eligible - candidates.length,
      deleted: dryRun ? 0 : candidates.length,
      candidates,
    };
  }

  /**
   * 從冷儲存還原 payload；已還原的 event 會跳過。
   *
   * @param {{ events: Array<{ id: string, payload: unknown }> }} input
   */
  restoreEventPayloads({ events }) {
    if (!Array.isArray(events)) {
      throw new ValidationError("events must be an array");
    }

    const update = this.db.prepare(
      `UPDATE events
       SET payload_json = ?, payload_archived_at = NULL,
           payload_archive_ref = NULL, payload_sha256 = NULL
       WHERE id = ? AND payload_archived_at IS NOT NULL`,
    );

    let restored = 0;
    let skipped = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const event of events) {
        const id = requireText(event?.id, "event id");
        requireJsonValue(event?.payload, "payload");
        const result = update.run(asJson(event.payload), id);
        if (result.changes === 1) {
          restored += 1;
        } else {
          if (!this.getEvent(id)) {
            throw new NotFoundError(`event not found: ${id}`);
          }
          skipped += 1;
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }

    return { restored, skipped };
  }

  /**
   * 列出事件，供診斷與後續 consolidation 使用。
   *
   * @param {{
   *   scope: string,
   *   kind?: string | null,
   *   sessionId?: string | null,
   *   limit?: number,
   * }} input
   */
  listEvents({
    scope,
    kind = null,
    sessionId = null,
    limit = DEFAULT_LIMIT,
    beforeOccurredAt = null,
    beforeId = null,
  }) {
    scope = this.resolveScopeAlias(requireText(scope, "scope"));
    const maxRows = normalizeLimit(limit, DEFAULT_LIMIT);
    const cursorTime = optionalTimestamp(beforeOccurredAt, "beforeOccurredAt");
    if (cursorTime === null && beforeId === null) {
      // no cursor
    } else if (cursorTime === null || beforeId === null) {
      throw new ValidationError("beforeOccurredAt and beforeId must be provided together");
    }
    const cursorId = beforeId === null ? null : requireText(beforeId, "beforeId");
    const clauses = ["scope_id = ?"];
    const params = [scope];
    if (kind !== null) {
      clauses.push("kind = ?");
      params.push(requireText(kind, "kind"));
    }
    if (sessionId !== null) {
      clauses.push("session_id = ?");
      params.push(requireText(sessionId, "sessionId"));
    }
    if (cursorTime !== null) {
      clauses.push(
        "(occurred_at < ? OR (occurred_at = ? AND id < ?))",
      );
      params.push(cursorTime, cursorTime, cursorId);
    }
    params.push(maxRows);

    return this.db
      .prepare(
        `SELECT * FROM events
         WHERE ${clauses.join(" AND ")}
         ORDER BY occurred_at DESC, id DESC
         LIMIT ?`,
      )
      .all(...params)
      .map(eventFromRow);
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
    opId = null,
  }) {
    const applied = this.getAppliedOp(opId);
    if (applied) return applied;
    scope = this.resolveScopeAlias(requireText(scope, "scope"));
    requireText(subject, "subject");
    requireText(predicate, "predicate");
    requireJsonValue(value, "value");
    const level = requireConfidence(confidence);
    const visible = requireText(visibility, "visibility");
    const recordedAt = now();
    const startsAt = requireTimestamp(validFrom ?? recordedAt, "validFrom");

    if (sourceEventId) {
      requireText(sourceEventId, "sourceEventId");
      if (!this.getEvent(sourceEventId)) {
        throw new NotFoundError(`source event not found: ${sourceEventId}`);
      }
    }
    this.ensureScope(scope);

    const supersedesId =
      supersedes === null || supersedes === undefined
        ? null
        : requireText(supersedes, "supersedes");
    const target = supersedesId ? this.getFact(supersedesId) : null;
    if (supersedesId && !target) {
      throw new NotFoundError(`fact to supersede not found: ${supersedesId}`);
    }
    if (target) {
      if (target.scope !== scope) {
        throw new ConflictError("cannot supersede a fact in another scope");
      }
      if (target.supersededBy) {
        throw new ConflictError(`fact is already superseded: ${supersedesId}`);
      }
      if (target.subject !== subject || target.predicate !== predicate) {
        throw new ConflictError(
          "supersede must keep the same subject and predicate",
        );
      }
    }

    const id = randomUUID();

    return this.transaction(() => {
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
          level,
          startsAt,
          recordedAt,
          visible,
        );

      if (supersedesId) {
        const updated = this.db
          .prepare(
            "UPDATE facts SET superseded_by = ?, superseded_at = ? WHERE id = ? AND superseded_by IS NULL",
          )
          .run(id, recordedAt, supersedesId);
        if (updated.changes !== 1) {
          throw new ConflictError(`fact is already superseded: ${supersedesId}`);
        }
      }

      this.autoLinkReferences({
        scope,
        fromType: "fact",
        fromId: id,
        text: `${subject} ${predicate} ${textValue(value)}`,
      });

      const result = this.getFact(id);
      this.recordAppliedOp({ opId, operation: "fact.write", scope, result });
      return result;
    });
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
    beforeRecordedAt = null,
    beforeId = null,
  }) {
    scope = this.resolveScopeAlias(requireText(scope, "scope"));
    if (typeof query !== "string") {
      throw new ValidationError("query must be a string");
    }
    if (typeof includeSuperseded !== "boolean") {
      throw new ValidationError("includeSuperseded must be a boolean");
    }
    const at = optionalTimestamp(asOf, "asOf") ?? now();
    const maxRows = normalizeLimit(limit, DEFAULT_LIMIT);
    const cursorTime = optionalTimestamp(beforeRecordedAt, "beforeRecordedAt");
    if (cursorTime === null && beforeId === null) {
      // no cursor
    } else if (cursorTime === null || beforeId === null) {
      throw new ValidationError("beforeRecordedAt and beforeId must be provided together");
    }
    const cursorId = beforeId === null ? null : requireText(beforeId, "beforeId");

    const clauses = ["scope_id = ?"];
    const params = [scope];

    if (!includeSuperseded) {
      if (asOf) {
        clauses.push("valid_from <= ?");
        params.push(at);
        clauses.push("(superseded_at IS NULL OR superseded_at > ?)");
        params.push(at);
      } else {
        clauses.push("superseded_by IS NULL");
        clauses.push("valid_from <= ?");
        params.push(at);
      }
    } else {
      clauses.push("valid_from <= ?");
      params.push(at);
    }

    if (query.trim()) {
      const like = `%${query.trim()}%`;
      clauses.push("(subject LIKE ? OR predicate LIKE ? OR value_text LIKE ?)");
      params.push(like, like, like);
    }

    params.push(maxRows);
    if (cursorTime !== null) {
      clauses.push(
        "(recorded_at < ? OR (recorded_at = ? AND id < ?))",
      );
      params.splice(params.length - 1, 0, cursorTime, cursorTime, cursorId);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM facts
         WHERE ${clauses.join(" AND ")}
         ORDER BY recorded_at DESC, id DESC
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
  link({ fromType, fromId, toType, toId, relation = "related", opId = null }) {
    const applied = this.getAppliedOp(opId);
    if (applied) return applied;
    requireText(fromType, "fromType");
    requireText(fromId, "fromId");
    requireText(toType, "toType");
    requireText(toId, "toId");
    const linkedBy = requireText(relation, "relation");

    const id = randomUUID();
    return this.transaction(() => {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO links(
            id, from_type, from_id, to_type, to_id, relation, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, fromType, fromId, toType, toId, linkedBy, now());

      const row = this.db
        .prepare(
          `SELECT * FROM links
           WHERE from_type = ? AND from_id = ? AND to_type = ? AND to_id = ? AND relation = ?`,
        )
        .get(fromType, fromId, toType, toId, linkedBy);
      const result = row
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
      this.recordAppliedOp({ opId, operation: "link.create", result });
      return result;
    });
  }

  /**
   * 從文字中抽精確引用並建立 link；不處理 URL。
   *
   * @param {{
   *   scope: string,
   *   fromType: string,
   *   fromId: string,
   *   text: string,
   * }} input
   */
  autoLinkReferences({ scope, fromType, fromId, text }) {
    const tokens = extractReferenceTokens(text);
    const linked = [];
    for (const token of tokens) {
      const target = classifyReferenceToken(token);
      if (!target) continue;
      const targetId =
        target.type === "project" || target.type === "domain"
          ? normalizeScopeId(target.id)
          : target.id;
      if (target.type === "project" || target.type === "domain") {
        if (targetId === scope) continue;
        const exists = this.db
          .prepare("SELECT 1 FROM scopes WHERE id = ?")
          .get(targetId);
        if (!exists) continue;
      }
      const row = this.link({
        fromType,
        fromId,
        toType: target.type,
        toId: targetId,
        relation: "mentions",
      });
      if (row) {
        linked.push({ type: target.type, id: targetId });
      }
    }
    return { links: linked };
  }

  /**
   * 找出與某個 fact／episode／event 相關的項目。
   *
   * 關聯來源依序為：明確 links、provenance（source event／episode）、
   * 相同 subject/predicate、以及共用的高訊號引用（commit、路徑、URL、scope）。
   * 全部是精確比對，不做模糊猜測。
   *
   * @param {{ type: string, id: string, limit?: number }} input
   */
  getRelated({ type, id, limit = 20 }) {
    const kind = requireText(type, "type");
    const targetId = requireText(id, "id");
    const maxRows = normalizeLimit(limit, 20);

    let subject;
    if (kind === "fact") {
      subject = this.getFact(targetId);
    } else if (kind === "episode") {
      subject = this.getEpisode(targetId);
    } else if (kind === "event") {
      subject = this.getEvent(targetId);
    } else {
      throw new ValidationError("type must be fact, episode or event");
    }
    if (!subject) {
      throw new NotFoundError(`${kind} not found: ${targetId}`);
    }

    const related = [];
    const seen = new Set([`${kind}:${targetId}`]);
    const add = (entry) => {
      if (!entry) return;
      const key = `${entry.type}:${entry.id}`;
      if (seen.has(key)) return;
      seen.add(key);
      related.push(entry);
    };

    const factEntry = (fact, relation, evidence = null) => ({
      type: "fact",
      id: fact.id,
      scope: fact.scope,
      label: `${fact.subject}/${fact.predicate}`,
      snippet: summarizeValue(fact.value, 200),
      relation,
      evidence,
      recordedAt: fact.recordedAt,
    });
    const episodeEntry = (episode, relation, evidence = null) => ({
      type: "episode",
      id: episode.id,
      scope: episode.scope,
      label: episode.title,
      snippet: summarizeValue(episode.summary, 200),
      relation,
      evidence,
      recordedAt: episode.recordedAt,
    });
    const eventEntry = (event, relation, evidence = null) => ({
      type: "event",
      id: event.id,
      scope: event.scope,
      label: `${event.kind}${event.sessionId ? ` · ${event.sessionId}` : ""}`,
      snippet: event.payloadArchived
        ? "(payload archived)"
        : summarizeValue(event.payload, 160),
      relation,
      evidence,
      recordedAt: event.occurredAt,
    });

    const episodesForEvent = (eventId) =>
      this.db
        .prepare(
          `SELECT e.* FROM episodes e
           JOIN episode_events ee ON ee.episode_id = e.id
           WHERE ee.event_id = ?`,
        )
        .all(eventId)
        .map((row) => this.getEpisode(row.id));

    const factsForEvents = (eventIds) => {
      if (eventIds.length === 0) return [];
      const placeholders = eventIds.map(() => "?").join(", ");
      return this.db
        .prepare(
          `SELECT * FROM facts
           WHERE source_event_id IN (${placeholders})
           ORDER BY recorded_at DESC`,
        )
        .all(...eventIds)
        .map(factFromRow);
    };

    // 1. 明確 links（可連到其他 scope、檔案、commit、URL、service）。
    const links = this.db
      .prepare(
        `SELECT * FROM links
         WHERE (from_type = ? AND from_id = ?) OR (to_type = ? AND to_id = ?)`,
      )
      .all(kind, targetId, kind, targetId);
    for (const link of links) {
      const isFrom = link.from_type === kind && link.from_id === targetId;
      const otherType = isFrom ? link.to_type : link.from_type;
      const otherId = isFrom ? link.to_id : link.from_id;
      if (otherType === "fact") {
        const fact = this.getFact(otherId);
        if (fact) add(factEntry(fact, "explicit", link.relation));
      } else if (otherType === "episode") {
        const episode = this.getEpisode(otherId);
        if (episode) add(episodeEntry(episode, "explicit", link.relation));
      } else if (otherType === "event") {
        const event = this.getEvent(otherId);
        if (event) add(eventEntry(event, "explicit", link.relation));
      } else if (
        otherType === "scope" ||
        otherType === "project" ||
        otherType === "domain"
      ) {
        add({
          type: otherType,
          id: otherId,
          scope: otherId,
          label: otherId,
          snippet: null,
          relation: "explicit",
          evidence: link.relation,
          recordedAt: null,
        });
      } else {
        add({
          type: otherType,
          id: otherId,
          scope: null,
          label: otherId,
          snippet: null,
          relation: "explicit",
          evidence: link.relation,
          recordedAt: null,
        });
      }
    }

    // 2. Provenance：source event、episode_events 與 facts.source_event_id。
    if (kind === "fact" && subject.sourceEventId) {
      const event = this.getEvent(subject.sourceEventId);
      if (event) {
        add(eventEntry(event, "provenance", "source_event"));
        for (const episode of episodesForEvent(event.id)) {
          add(episodeEntry(episode, "provenance", "episode_events"));
        }
      }
    } else if (kind === "episode") {
      for (const eventId of subject.eventIds) {
        const event = this.getEvent(eventId);
        if (event) add(eventEntry(event, "provenance", "episode_events"));
      }
      for (const fact of factsForEvents(subject.eventIds)) {
        add(factEntry(fact, "provenance", "source_event"));
      }
    } else if (kind === "event") {
      for (const fact of factsForEvents([subject.id])) {
        add(factEntry(fact, "provenance", "source_event"));
      }
      for (const episode of episodesForEvent(subject.id)) {
        add(episodeEntry(episode, "provenance", "episode_events"));
      }
    }

    // 3. 相同 subject/predicate：跨 scope 也可能描述同一件事。
    if (kind === "fact") {
      const rows = this.db
        .prepare(
          `SELECT * FROM facts
           WHERE subject = ? AND predicate = ? AND id <> ?
             AND superseded_by IS NULL AND valid_from <= ?
           ORDER BY recorded_at DESC
           LIMIT ?`,
        )
        .all(subject.subject, subject.predicate, targetId, now(), maxRows)
        .map(factFromRow);
      for (const fact of rows) {
        add(
          factEntry(
            fact,
            "same-key",
            `${subject.subject}/${subject.predicate}`,
          ),
        );
      }
    }

    // 4. 精確共用引用：commit、檔案路徑、URL、scope 名稱。
    const text =
      kind === "fact"
        ? `${subject.subject} ${subject.predicate} ${summarizeValue(subject.value, 400)}`
        : kind === "episode"
          ? `${subject.title} ${subject.summary}`
          : `${subject.kind} ${subject.sessionId ?? ""} ${
              subject.payloadArchived ? "" : summarizeValue(subject.payload, 400)
            }`;
    const tokens = extractReferenceTokens(text);
    for (const token of tokens) {
      const like = `%${token}%`;
      const facts = this.db
        .prepare(
          `SELECT * FROM facts
           WHERE id <> ? AND superseded_by IS NULL
             AND (subject LIKE ? OR predicate LIKE ? OR value_text LIKE ?)
           ORDER BY recorded_at DESC
           LIMIT 3`,
        )
        .all(targetId, like, like, like)
        .map(factFromRow);
      for (const fact of facts) {
        add(factEntry(fact, "shared-token", token));
      }

      const episodes = this.db
        .prepare(
          `SELECT * FROM episodes
           WHERE id <> ? AND (title LIKE ? OR summary LIKE ?)
           ORDER BY recorded_at DESC
           LIMIT 3`,
        )
        .all(targetId, like, like)
        .map((row) => this.getEpisode(row.id));
      for (const episode of episodes) {
        add(episodeEntry(episode, "shared-token", token));
      }
    }

    const sorted = related
      .sort((a, b) => {
        const byRelation =
          (RELATION_PRIORITY[a.relation] ?? 9) -
          (RELATION_PRIORITY[b.relation] ?? 9);
        if (byRelation !== 0) return byRelation;
        return (b.recordedAt ?? "").localeCompare(a.recordedAt ?? "");
      })
      .slice(0, maxRows);

    const scopes = new Map();
    for (const item of sorted) {
      if (!item.scope) continue;
      const entry = scopes.get(item.scope) ?? {
        scope: item.scope,
        count: 0,
        reasons: new Set(),
      };
      entry.count += 1;
      entry.reasons.add(item.relation);
      scopes.set(item.scope, entry);
    }

    return {
      subject: {
        type: kind,
        id: targetId,
        scope: subject.scope,
        label:
          kind === "fact"
            ? `${subject.subject}/${subject.predicate}`
            : kind === "episode"
              ? subject.title
              : subject.kind,
      },
      related: sorted,
      relatedScopes: [...scopes.values()].map((entry) => ({
        scope: entry.scope,
        count: entry.count,
        reasons: [...entry.reasons],
      })),
    };
  }

  /**
   * 建立一段工作日誌 episode，並選擇性連結來源事件。
   *
   * @param {{
   *   scope: string,
   *   title: string,
   *   summary?: string,
   *   startedAt?: string | null,
   *   endedAt?: string | null,
   *   eventIds?: string[],
   *   visibility?: string,
   *   sessionId?: string | null,
   *   source?: string,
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
    sessionId = null,
    source = "manual",
    opId = null,
  }) {
    const applied = this.getAppliedOp(opId);
    if (applied) return applied;
    scope = this.resolveScopeAlias(requireText(scope, "scope"));
    requireText(title, "title");
    if (typeof summary !== "string") {
      throw new ValidationError("summary must be a string");
    }
    const visible = requireText(visibility, "visibility");
    const session = sessionId === null ? null : requireText(sessionId, "sessionId");
    const episodeSource = requireText(source, "source");
    if (!Array.isArray(eventIds)) {
      throw new ValidationError("eventIds must be an array of event ids");
    }
    this.ensureScope(scope);

    if (session) {
      const existing = this.getEpisodeBySession({ scope, sessionId: session });
      if (existing) {
        throw new ConflictError(`episode already exists for session: ${session}`);
      }
    }

    const ids = new Set(eventIds);
    if (ids.size === 0 && session) {
      for (const event of this.listEvents({
        scope,
        sessionId: session,
        limit: 1000,
      })) {
        ids.add(event.id);
      }
    }
    const eventTimes = [];
    for (const eventId of ids) {
      requireText(eventId, "eventId");
      const event = this.getEvent(eventId);
      if (!event) {
        throw new NotFoundError(`event not found: ${eventId}`);
      }
      if (event.scope !== scope) {
        throw new ConflictError(`event belongs to another scope: ${eventId}`);
      }
      eventTimes.push(event.occurredAt);
    }

    const suppliedStart =
      startedAt === undefined || startedAt === null
        ? null
        : requireTimestamp(startedAt, "startedAt");
    const suppliedEnd =
      endedAt === undefined || endedAt === null
        ? null
        : requireTimestamp(endedAt, "endedAt");
    if (suppliedStart && suppliedEnd && Date.parse(suppliedEnd) < Date.parse(suppliedStart)) {
      throw new ValidationError("endedAt must not be earlier than startedAt");
    }
    const earliestEvent = eventTimes.length
      ? eventTimes.reduce((min, value) =>
          Date.parse(value) < Date.parse(min) ? value : min,
        )
      : null;
    const latestEvent = eventTimes.length
      ? eventTimes.reduce((max, value) =>
          Date.parse(value) > Date.parse(max) ? value : max,
        )
      : null;
    const startsAt =
      suppliedStart && earliestEvent
        ? new Date(
            Math.min(Date.parse(suppliedStart), Date.parse(earliestEvent)),
          ).toISOString()
        : suppliedStart ?? earliestEvent ?? now();
    let endsAt =
      suppliedEnd && latestEvent
        ? new Date(
            Math.max(Date.parse(suppliedEnd), Date.parse(latestEvent)),
          ).toISOString()
        : suppliedEnd ?? latestEvent ?? startsAt;
    if (Date.parse(endsAt) < Date.parse(startsAt)) {
      endsAt = startsAt;
    }

    const id = randomUUID();
    const recordedAt = now();

    return this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO episodes(
            id, scope_id, title, summary, started_at, ended_at, recorded_at,
            visibility, session_id, source
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          scope,
          title,
          summary,
          startsAt,
          endsAt,
          recordedAt,
          visible,
          session,
          episodeSource,
        );

      const insert = this.db.prepare(
        "INSERT OR IGNORE INTO episode_events(episode_id, event_id) VALUES (?, ?)",
      );
      for (const eventId of ids) {
        insert.run(id, eventId);
      }

      this.autoLinkReferences({
        scope,
        fromType: "episode",
        fromId: id,
        text: `${title} ${summary}`,
      });

      const result = this.getEpisode(id);
      this.recordAppliedOp({ opId, operation: "episode.create", scope, result });
      return result;
    });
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
   * 依 scope 與 session id 找 episode；供 consolidation 去重。
   *
   * @param {{ scope: string, sessionId: string }} input
   */
  getEpisodeBySession({ scope, sessionId }) {
    scope = this.resolveScopeAlias(requireText(scope, "scope"));
    requireText(sessionId, "sessionId");
    const row = this.db
      .prepare("SELECT id FROM episodes WHERE scope_id = ? AND session_id = ?")
      .get(scope, sessionId);
    return row ? this.getEpisode(row.id) : null;
  }

  /**
   * 補上 episode 與 session events 的 provenance 連結；不修改 episode 內容。
   *
   * @param {{ episodeId: string, eventIds?: string[], opId?: string | null }} input
   */
  _expandEpisodeWindow(episodeId, at) {
    this.db
      .prepare(
        `UPDATE episodes
         SET started_at = CASE WHEN ? < started_at THEN ? ELSE started_at END,
             ended_at = CASE WHEN ? > ended_at THEN ? ELSE ended_at END
         WHERE id = ?`,
      )
      .run(at, at, at, at, episodeId);
  }

  linkEpisodeEvents({ episodeId, eventIds = [], opId = null }) {
    const applied = this.getAppliedOp(opId);
    if (applied) return applied;
    const episode = this.getEpisode(requireText(episodeId, "episodeId"));
    if (!episode) {
      throw new NotFoundError(`episode not found: ${episodeId}`);
    }
    if (!Array.isArray(eventIds)) {
      throw new ValidationError("eventIds must be an array of event ids");
    }

    const ids = new Set(eventIds);
    if (ids.size === 0 && episode.sessionId) {
      for (const event of this.listEvents({
        scope: episode.scope,
        sessionId: episode.sessionId,
        limit: 1000,
      })) {
        ids.add(event.id);
      }
    }
    if (ids.size === 0) return episode;

    const linkedEvents = [];
    for (const eventId of ids) {
      requireText(eventId, "eventId");
      const event = this.getEvent(eventId);
      if (!event) throw new NotFoundError(`event not found: ${eventId}`);
      if (event.scope !== episode.scope) {
        throw new ConflictError(`event belongs to another scope: ${eventId}`);
      }
      linkedEvents.push(event);
    }

    return this.transaction(() => {
      const insert = this.db.prepare(
        "INSERT OR IGNORE INTO episode_events(episode_id, event_id) VALUES (?, ?)",
      );
      for (const eventId of ids) insert.run(episode.id, eventId);
      for (const event of linkedEvents) {
        this._expandEpisodeWindow(episode.id, event.occurredAt);
      }
      const result = this.getEpisode(episode.id);
      this.recordAppliedOp({
        opId,
        operation: "episode.link_events",
        scope: episode.scope,
        result,
      });
      return result;
    });
  }

  /**
   * 將新摘要與事件追加到既有 episode。
   *
   * 這是「同一 session 的後續工作」入口：不建立第二個 episode，只合併摘要、
   * 擴張時間窗並補上 provenance。相同摘要文字重複呼叫不會重複貼上。
   *
   * @param {{
   *   episodeId: string,
   *   summary?: string,
   *   eventIds?: string[],
   *   startedAt?: string | null,
   *   endedAt?: string | null,
   *   dryRun?: boolean,
   *   opId?: string | null,
   * }} input
   */
  appendEpisode({
    episodeId,
    summary = "",
    eventIds = [],
    startedAt = null,
    endedAt = null,
    dryRun = false,
    opId = null,
  }) {
    const applied = this.getAppliedOp(opId);
    if (applied) return applied;
    const episode = this.getEpisode(requireText(episodeId, "episodeId"));
    if (!episode) {
      throw new NotFoundError(`episode not found: ${episodeId}`);
    }
    if (typeof summary !== "string") {
      throw new ValidationError("summary must be a string");
    }
    if (!Array.isArray(eventIds)) {
      throw new ValidationError("eventIds must be an array of event ids");
    }

    const ids = new Set(eventIds);
    if (ids.size === 0 && episode.sessionId) {
      for (const event of this.listEvents({
        scope: episode.scope,
        sessionId: episode.sessionId,
        limit: 1000,
      })) {
        ids.add(event.id);
      }
    }

    const linkedEvents = [];
    for (const eventId of ids) {
      requireText(eventId, "eventId");
      const event = this.getEvent(eventId);
      if (!event) throw new NotFoundError(`event not found: ${eventId}`);
      if (event.scope !== episode.scope) {
        throw new ConflictError(`event belongs to another scope: ${eventId}`);
      }
      linkedEvents.push(event);
    }

    const suppliedStart =
      startedAt === undefined || startedAt === null
        ? null
        : requireTimestamp(startedAt, "startedAt");
    const suppliedEnd =
      endedAt === undefined || endedAt === null
        ? null
        : requireTimestamp(endedAt, "endedAt");
    if (suppliedStart && suppliedEnd && Date.parse(suppliedEnd) < Date.parse(suppliedStart)) {
      throw new ValidationError("endedAt must not be earlier than startedAt");
    }

    let nextStartedAt = episode.startedAt;
    let nextEndedAt = episode.endedAt;
    const expand = (value) => {
      if (!value) return;
      if (Date.parse(value) < Date.parse(nextStartedAt)) nextStartedAt = value;
      if (Date.parse(value) > Date.parse(nextEndedAt)) nextEndedAt = value;
    };
    expand(suppliedStart);
    expand(suppliedEnd);
    for (const event of linkedEvents) expand(event.occurredAt);

    const text = summary.trim();
    let nextSummary = episode.summary ?? "";
    if (text !== "") {
      if (nextSummary === "" || text.includes(nextSummary)) {
        // 呼叫端若送完整 session 摘要，直接取代舊摘要，避免重複貼上。
        nextSummary = text;
      } else if (!nextSummary.includes(text)) {
        nextSummary = `${nextSummary}\n\n${text}`;
      }
    }

    const preview = {
      episodeId: episode.id,
      scope: episode.scope,
      title: episode.title,
      summary: nextSummary,
      startedAt: nextStartedAt,
      endedAt: nextEndedAt,
      eventIds: [...new Set([...episode.eventIds, ...ids])],
      appended: text !== "" && nextSummary !== episode.summary,
    };
    if (dryRun) return preview;

    return this.transaction(() => {
      this.db
        .prepare(
          "UPDATE episodes SET summary = ?, started_at = ?, ended_at = ? WHERE id = ?",
        )
        .run(nextSummary, nextStartedAt, nextEndedAt, episode.id);
      const insert = this.db.prepare(
        "INSERT OR IGNORE INTO episode_events(episode_id, event_id) VALUES (?, ?)",
      );
      for (const eventId of ids) insert.run(episode.id, eventId);
      if (text !== "") {
        this.autoLinkReferences({
          scope: episode.scope,
          fromType: "episode",
          fromId: episode.id,
          text,
        });
      }
      const result = this.getEpisode(episode.id);
      this.recordAppliedOp({
        opId,
        operation: "episode.append",
        scope: episode.scope,
        result,
      });
      return result;
    });
  }

  /**
   * 重新計算 episode 時間窗，只會往前／往後擴張，不會縮小。
   * 預設 dry-run；`--apply` 由 CLI 或 daemon 呼叫。
   *
   * @param {{ scope?: string | null, dryRun?: boolean, opId?: string | null }} [input]
   */
  repairEpisodeWindows({ scope = null, dryRun = true, opId = null } = {}) {
    const applied = this.getAppliedOp(opId);
    if (applied) return applied;
    const normalizedScope =
      scope === null || scope === undefined
        ? null
        : this.resolveScopeAlias(requireText(scope, "scope"));
    const rows = this.db
      .prepare(
        `SELECT e.id, e.scope_id, e.title, e.started_at, e.ended_at,
           MIN(ev.occurred_at) AS first_event_at,
           MAX(ev.occurred_at) AS last_event_at
         FROM episodes e
         JOIN episode_events ee ON ee.episode_id = e.id
         JOIN events ev ON ev.id = ee.event_id
         WHERE (? IS NULL OR e.scope_id = ?)
         GROUP BY e.id
         HAVING MIN(ev.occurred_at) < e.started_at
             OR MAX(ev.occurred_at) > e.ended_at
         ORDER BY e.started_at ASC`,
      )
      .all(normalizedScope, normalizedScope)
      .map((row) => {
        const startedAt =
          Date.parse(row.first_event_at) < Date.parse(row.started_at)
            ? row.first_event_at
            : row.started_at;
        const endedAt =
          Date.parse(row.last_event_at) > Date.parse(row.ended_at)
            ? row.last_event_at
            : row.ended_at;
        return {
          id: row.id,
          scope: row.scope_id,
          title: row.title,
          previousStartedAt: row.started_at,
          previousEndedAt: row.ended_at,
          startedAt,
          endedAt,
        };
      });

    if (dryRun) {
      return { dryRun: true, scope: normalizedScope, updated: 0, candidates: rows };
    }
    if (rows.length === 0) {
      return { dryRun: false, scope: normalizedScope, updated: 0, candidates: [] };
    }
    return this.transaction(() => {
      const update = this.db.prepare(
        "UPDATE episodes SET started_at = ?, ended_at = ? WHERE id = ?",
      );
      for (const row of rows) {
        update.run(row.startedAt, row.endedAt, row.id);
      }
      const result = {
        dryRun: false,
        scope: normalizedScope,
        updated: rows.length,
        candidates: rows,
      };
      this.recordAppliedOp({
        opId,
        operation: "episode.repair_windows",
        scope: normalizedScope,
        result,
      });
      return result;
    });
  }

  /**
   * 解析完整 id 或唯一前綴；只用在維護指令。
   *
   * @param {string} idOrPrefix
   */
  resolveEpisodeRef(idOrPrefix) {
    const text = requireText(idOrPrefix, "episode id");
    const exact = this.db
      .prepare("SELECT id FROM episodes WHERE id = ?")
      .get(text);
    if (exact) return exact.id;
    const rows = this.db
      .prepare(
        "SELECT id FROM episodes WHERE id LIKE ? ORDER BY recorded_at DESC LIMIT 2",
      )
      .all(`${text}%`);
    if (rows.length === 0) {
      throw new NotFoundError(`episode not found: ${text}`);
    }
    if (rows.length > 1) {
      throw new ConflictError(
        `ambiguous episode prefix: ${text} (${rows.map((row) => row.id).join(", ")})`,
      );
    }
    return rows[0].id;
  }

  /**
   * 合併多個同 scope 的 episode；預設只產生計畫，不寫入。
   *
   * @param {{
   *   into: string,
   *   from: string[],
   *   title?: string | null,
   *   dryRun?: boolean,
   *   opId?: string | null,
   * }} input
   */
  mergeEpisodes({ into, from, title = null, dryRun = true, opId = null }) {
    const applied = this.getAppliedOp(opId);
    if (applied) return applied;
    if (!Array.isArray(from) || from.length === 0) {
      throw new ValidationError("from must contain at least one episode id");
    }

    const target = this.getEpisode(this.resolveEpisodeRef(into));
    if (!target) throw new NotFoundError(`episode not found: ${into}`);

    const sources = [];
    const seen = new Set([target.id]);
    for (const reference of from) {
      const id = this.resolveEpisodeRef(reference);
      if (seen.has(id)) continue;
      seen.add(id);
      const episode = this.getEpisode(id);
      if (!episode) throw new NotFoundError(`episode not found: ${id}`);
      if (episode.scope !== target.scope) {
        throw new ConflictError(
          `cannot merge episodes across scopes: ${episode.id} (${episode.scope}) != ${target.scope}`,
        );
      }
      sources.push(episode);
    }
    if (sources.length === 0) {
      throw new ValidationError("no source episodes to merge");
    }

    const sessions = new Set(
      [target.sessionId, ...sources.map((episode) => episode.sessionId)].filter(
        Boolean,
      ),
    );
    if (sessions.size > 1) {
      throw new ConflictError(
        `cannot merge episodes from different sessions: ${[...sessions].join(", ")}`,
      );
    }
    const sessionId = target.sessionId ?? [...sessions][0] ?? null;
    if (!target.sessionId && sessionId) {
      const existing = this.getEpisodeBySession({
        scope: target.scope,
        sessionId,
      });
      if (existing && existing.id !== target.id) {
        throw new ConflictError(
          `episode already exists for session ${sessionId}: ${existing.id}`,
        );
      }
    }

    const eventIds = new Set(target.eventIds);
    for (const episode of sources) {
      for (const eventId of episode.eventIds) eventIds.add(eventId);
    }

    const ordered = [...sources].sort((a, b) =>
      a.startedAt.localeCompare(b.startedAt),
    );
    let summary = target.summary;
    for (const episode of ordered) {
      if (!episode.summary) continue;
      if (!summary.includes(episode.summary)) {
        summary = summary ? `${summary}\n\n${episode.summary}` : episode.summary;
      }
    }
    const startedAt = [target, ...sources]
      .map((episode) => episode.startedAt)
      .sort()[0];
    const endedAt = [target, ...sources]
      .map((episode) => episode.endedAt)
      .sort()
      .at(-1);
    const mergedTitle = title?.trim() || target.title;

    const sourceIds = sources.map((episode) => episode.id);
    const placeholders = sourceIds.map(() => "?").join(", ");
    const explicitLinks = this.db
      .prepare(
        `SELECT * FROM links
         WHERE (from_type = 'episode' AND from_id IN (${placeholders}))
            OR (to_type = 'episode' AND to_id IN (${placeholders}))`,
      )
      .all(...sourceIds, ...sourceIds);

    const result = {
      into: target.id,
      scope: target.scope,
      title: mergedTitle,
      summary,
      startedAt,
      endedAt,
      sessionId,
      eventIds: [...eventIds],
      sources: sources.map((episode) => ({
        id: episode.id,
        title: episode.title,
        startedAt: episode.startedAt,
        endedAt: episode.endedAt,
        eventCount: episode.eventIds.length,
      })),
      explicitLinks: explicitLinks.length,
      dryRun: dryRun !== false,
    };
    if (dryRun !== false) return result;

    return this.transaction(() => {
      this.db
        .prepare(
          `UPDATE episodes
           SET title = ?, summary = ?, started_at = ?, ended_at = ?, session_id = ?
           WHERE id = ?`,
        )
        .run(mergedTitle, summary, startedAt, endedAt, sessionId, target.id);

      const insertEvent = this.db.prepare(
        "INSERT OR IGNORE INTO episode_events(episode_id, event_id) VALUES (?, ?)",
      );
      for (const eventId of eventIds) insertEvent.run(target.id, eventId);

      const insertLink = this.db.prepare(
        `INSERT OR IGNORE INTO links(
          id, from_type, from_id, to_type, to_id, relation, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const deleteLink = this.db.prepare("DELETE FROM links WHERE id = ?");
      for (const link of explicitLinks) {
        const fromId =
          link.from_type === "episode" && sourceIds.includes(link.from_id)
            ? target.id
            : link.from_id;
        const toId =
          link.to_type === "episode" && sourceIds.includes(link.to_id)
            ? target.id
            : link.to_id;
        if (fromId === link.from_id && toId === link.to_id) continue;
        insertLink.run(
          randomUUID(),
          link.from_type,
          fromId,
          link.to_type,
          toId,
          link.relation,
          link.created_at,
        );
        deleteLink.run(link.id);
      }

      const deleteEpisode = this.db.prepare("DELETE FROM episodes WHERE id = ?");
      for (const episode of sources) deleteEpisode.run(episode.id);

      result.dryRun = false;
      result.eventIds = [...eventIds];
      this.recordAppliedOp({
        opId,
        operation: "episode.merge",
        scope: target.scope,
        result,
      });
      return result;
    });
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
  listEpisodes({
    scope,
    from = null,
    to = null,
    limit = DEFAULT_LIMIT,
    beforeStartedAt = null,
    beforeId = null,
  }) {
    scope = this.resolveScopeAlias(requireText(scope, "scope"));
    const fromTime = optionalTimestamp(from, "from");
    const toTime = optionalTimestamp(to, "to");
    const maxRows = normalizeLimit(limit, DEFAULT_LIMIT);
    const cursorTime = optionalTimestamp(beforeStartedAt, "beforeStartedAt");
    if (cursorTime === null && beforeId === null) {
      // no cursor
    } else if (cursorTime === null || beforeId === null) {
      throw new ValidationError("beforeStartedAt and beforeId must be provided together");
    }
    const cursorId = beforeId === null ? null : requireText(beforeId, "beforeId");

    const clauses = ["scope_id = ?"];
    const params = [scope];
    if (fromTime) {
      clauses.push("ended_at >= ?");
      params.push(fromTime);
    }
    if (toTime) {
      clauses.push("started_at <= ?");
      params.push(toTime);
    }
    if (cursorTime !== null) {
      clauses.push(
        "(started_at < ? OR (started_at = ? AND id < ?))",
      );
      params.push(cursorTime, cursorTime, cursorId);
    }
    params.push(maxRows);

    return this.db
      .prepare(
        `SELECT * FROM episodes
         WHERE ${clauses.join(" AND ")}
         ORDER BY started_at DESC, id DESC
         LIMIT ?`,
      )
      .all(...params)
      .map((row) => this.getEpisode(row.id));
  }

  /**
   * 查詢指定時間區間內的工作日誌。
   *
   * 採閉區間（`from`、`to` 都包含）；episode 與區間有重疊即納入。
   *
   * @param {{ scope: string, from: string, to: string, limit?: number }} input
   */
  journalRange({ scope, from, to, limit = DEFAULT_LIMIT }) {
    scope = this.resolveScopeAlias(requireText(scope, "scope"));
    const fromTime = requireTimestamp(from, "from");
    const toTime = requireTimestamp(to, "to");
    if (Date.parse(toTime) <= Date.parse(fromTime)) {
      throw new ValidationError("to must be later than from");
    }

    return {
      scope,
      from: fromTime,
      to: toTime,
      episodes: this.listEpisodes({ scope, from: fromTime, to: toTime, limit }),
    };
  }

  /**
   * 查詢某個瞬間所屬當地日期的工作日誌。
   *
   * 預設使用 host 時區；日界線與 DST 由 `dayWindow()` 處理。
   *
   * @param {{
   *   scope: string,
   *   now?: Date | string,
   *   timeZone?: string,
   *   limit?: number,
   * }} input
   */
  journalToday({ scope, now = new Date(), timeZone, limit = DEFAULT_LIMIT }) {
    scope = this.resolveScopeAlias(requireText(scope, "scope"));
    const zone = requireTimeZone(timeZone);
    const instant =
      now instanceof Date ? now : new Date(requireTimestamp(now, "now"));
    if (Number.isNaN(instant.getTime())) {
      throw new ValidationError("now must be a valid date");
    }
    const window = dayWindow(instant, zone);

    return {
      scope,
      day: window.day,
      timeZone: zone,
      from: window.from,
      to: window.to,
      episodes: this.listEpisodes({
        scope,
        from: window.from,
        to: window.to,
        limit,
      }),
    };
  }

  /**
   * 找出最近一個有 turn.summary、但還沒有 episode 的 session。
   *
   * @param {{ scope: string }} input
   * @returns {string | null}
   */
  getLatestUnconsolidatedSession({ scope }) {
    scope = this.resolveScopeAlias(requireText(scope, "scope"));
    const row = this.db
      .prepare(
        `SELECT session_id
         FROM events
         WHERE scope_id = ?
           AND kind = 'turn.summary'
           AND session_id IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM episodes e
             WHERE e.scope_id = events.scope_id
               AND e.session_id = events.session_id
           )
         ORDER BY occurred_at DESC
         LIMIT 1`,
      )
      .get(scope);
    return row?.session_id ?? null;
  }

  /**
   * 回傳最近一個有 session id 的事件所屬 session；供 session_end 綁定。
   *
   * @param {{ scope: string }} input
   */
  getLatestSession({ scope }) {
    scope = this.resolveScopeAlias(requireText(scope, "scope"));
    const row = this.db
      .prepare(
        `SELECT session_id, kind, occurred_at
         FROM events
         WHERE scope_id = ?
           AND session_id IS NOT NULL
         ORDER BY occurred_at DESC, recorded_at DESC
         LIMIT 1`,
      )
      .get(scope);
    if (!row) return null;
    return {
      sessionId: row.session_id,
      lastKind: row.kind,
      lastOccurredAt: row.occurred_at,
      ended: row.kind === "session.end",
    };
  }

  /**
   * 從同一個 session 的 events 產生 episode 草稿；不寫入資料庫。
   *
   * @param {{ scope: string, sessionId: string }} input
   */
  buildSessionDraft({ scope, sessionId }) {
    scope = this.resolveScopeAlias(requireText(scope, "scope"));
    requireText(sessionId, "sessionId");

    const events = this.listEvents({ scope, sessionId, limit: 1000 }).reverse();
    if (events.length === 0) {
      throw new NotFoundError(`no events found for session: ${sessionId}`);
    }
    if (events.some((event) => event.payloadArchived)) {
      throw new ConflictError(
        `session ${sessionId} has archived payloads; restore them before consolidating`,
      );
    }

    const first = events[0].occurredAt;
    const last = events[events.length - 1].occurredAt;
    const startedAt = first <= last ? first : last;
    const endedAt = first <= last ? last : first;

    const turns = [];
    for (const event of events) {
      if (event.kind !== "turn.summary") {
        continue;
      }
      const message =
        typeof event.payload?.message === "string"
          ? event.payload.message.trim()
          : "";
      if (message !== "" && turns[turns.length - 1] !== message) {
        turns.push(message);
      }
    }

    const existing = this.getEpisodeBySession({ scope, sessionId });
    const overlapping = this.db
      .prepare(
        `SELECT id FROM episodes
         WHERE scope_id = ?
           AND started_at <= ?
           AND ended_at >= ?
           AND (session_id IS NULL OR session_id != ?)
         ORDER BY recorded_at DESC
         LIMIT 1`,
      )
      .get(scope, endedAt, startedAt, sessionId);
    return {
      scope,
      sessionId,
      title: `Session ${sessionId.slice(0, 8)} ${startedAt.slice(0, 10)}`,
      summary: clipText(turns.join("\n\n"), 4000),
      startedAt,
      endedAt,
      eventIds: events.map((event) => event.id),
      turnCount: turns.length,
      existingEpisodeId: existing?.id ?? null,
      overlappingEpisodeId: overlapping?.id ?? null,
    };
  }

  /**
   * 從 session events 自動建立或追加 episode。
   *
   * Codex hook 在 Stop／SessionEnd 後呼叫；不依賴模型記得呼叫
   * memory_session_end。只使用 turn.summary 的文字，不解析 transcript。
   * 已存在的 episode 只追加尚未出現在 summary 的 turn，避免重複。
   *
   * @param {{ scope: string, sessionId: string, opId?: string | null }} input
   */
  autoConsolidateSession({ scope, sessionId, opId = null, source = "codex-hook" }) {
    scope = this.resolveScopeAlias(requireText(scope, "scope"));
    requireText(sessionId, "sessionId");
    const events = this.listEvents({
      scope,
      sessionId,
      limit: 1000,
    }).reverse();
    if (events.length === 0) return null;

    const messages = [];
    for (const event of events) {
      if (event.kind !== "turn.summary") continue;
      const message =
        typeof event.payload?.message === "string"
          ? event.payload.message.trim()
          : "";
      if (
        message !== "" &&
        !isMachineGeneratedSummary(message) &&
        messages[messages.length - 1] !== message
      ) {
        messages.push(message);
      }
    }
    if (messages.length === 0) {
      return this.getEpisodeBySession({ scope, sessionId });
    }

    const existing = this.getEpisodeBySession({ scope, sessionId });
    if (!existing) {
      const first = events[0].occurredAt;
      const title = `Session ${sessionId.slice(0, 8)} ${first.slice(0, 10)}`;
      return this.createEpisode({
        scope,
        title,
        summary: clipText(messages.join("\n\n"), 4000),
        eventIds: events.map((event) => event.id),
        sessionId,
        source: requireText(source, "source"),
        opId,
      });
    }

    const newMessages = messages.filter(
      (message) => !existing.summary.includes(message),
    );
    if (newMessages.length === 0) return existing;
    return this.appendEpisode({
      episodeId: existing.id,
      summary: newMessages.join("\n\n"),
      eventIds: events.map((event) => event.id),
      opId,
    });
  }

  /**
   * 將 episode 串成工作日誌的 derived Markdown view。
   *
   * 提供 `timeZone` 時，日期標題會依該時區分組，而不是 UTC 日期。
   *
   * @param {{
   *   scope: string,
   *   from?: string,
   *   to?: string,
   *   limit?: number,
   *   timeZone?: string,
   * }} input
   * @returns {string}
   */
  renderJournal({ scope, from = null, to = null, limit = 50, timeZone = null }) {
    const zone = timeZone === null ? null : requireTimeZone(timeZone);
    const episodes = this.listEpisodes({ scope, from, to, limit });
    if (episodes.length === 0) {
      return "# 工作日誌\n\n（沒有紀錄）\n";
    }

    const lines = ["# 工作日誌", ""];
    let currentDate = null;
    for (const episode of episodes) {
      const date = zone
        ? dateInTimeZone(new Date(episode.startedAt), zone)
        : episode.startedAt.slice(0, 10);
      if (date !== currentDate) {
        if (currentDate !== null) {
          lines.push("");
        }
        lines.push(`## ${date}`, "");
        currentDate = date;
      }
      lines.push(
        `### ${episode.title}${episode.source === "manual" ? "" : `（${episode.source}）`}`,
        "",
      );
      if (episode.summary) {
        lines.push(episode.summary, "");
      }
      if (episode.eventIds.length > 0) {
        lines.push(`來源事件：${episode.eventIds.length} 筆`, "");
      }
    }
    return `${lines.join("\n").trimEnd()}\n`;
  }

  /**
   * 產生專案層級的近期摘要（derived view，不寫 DB）。
   *
   * 以 episode 為單位，預設回顧 30 天；可用 `maxChars` 限制輸出長度。
   *
   * @param {{
   *   scope: string,
   *   now?: Date | string,
   *   days?: number,
   *   limit?: number,
   *   timeZone?: string | null,
   *   includeFacts?: boolean,
   *   factLimit?: number,
   *   maxChars?: number,
   * }} input
   */
  buildProjectRollup({
    scope,
    now = new Date(),
    days = 30,
    limit = 20,
    timeZone = null,
    includeFacts = true,
    factLimit = 5,
    maxChars = 4000,
  }) {
    scope = this.resolveScopeAlias(requireText(scope, "scope"));
    const instant =
      now instanceof Date ? now : new Date(requireTimestamp(now, "now"));
    if (Number.isNaN(instant.getTime())) {
      throw new ValidationError("now must be a valid date");
    }
    if (!Number.isInteger(days) || days < 1 || days > 3650) {
      throw new ValidationError("days must be an integer between 1 and 3650");
    }
    if (!Number.isInteger(maxChars) || maxChars < 200 || maxChars > 20_000) {
      throw new ValidationError(
        "maxChars must be an integer between 200 and 20000",
      );
    }

    const zone = timeZone === null ? null : requireTimeZone(timeZone);
    const to = instant.toISOString();
    const from = new Date(instant.getTime() - days * 86_400_000).toISOString();
    const episodes = this.listEpisodes({ scope, from, to, limit });
    const facts = includeFacts
      ? this.recall({ scope, limit: normalizeLimit(factLimit, 5) })
      : [];
    const dateOf = (iso) =>
      zone ? dateInTimeZone(new Date(iso), zone) : iso.slice(0, 10);

    const lines = [
      "# 專案摘要",
      "",
      `scope: ${scope}`,
      `期間: ${dateOf(from)} → ${dateOf(to)}（${days} 天）`,
      `Episode: ${episodes.length}`,
      "",
    ];

    if (facts.length > 0) {
      lines.push("## 目前事實", "");
      for (const fact of facts) {
        lines.push(
          `- ${fact.subject}/${fact.predicate}: ${summarizeValue(fact.value)}`,
        );
      }
      lines.push("");
    }

    lines.push("## 近期工作", "");
    if (episodes.length === 0) {
      lines.push("（期間內沒有 episode）", "");
    } else {
      for (const episode of episodes) {
        const summary = summarizeValue(episode.summary, 200);
        lines.push(
          `- ${dateOf(episode.startedAt)} · ${episode.title}` +
            (summary ? `：${summary}` : ""),
        );
      }
      lines.push("");
    }

    let text = lines.join("\n");
    let truncated = false;
    if (text.length > maxChars) {
      text = `${text.slice(0, maxChars - 1)}…`;
      truncated = true;
    }

    return {
      scope,
      from,
      to,
      days,
      timeZone: zone,
      generatedAt: to,
      episodeCount: episodes.length,
      episodes,
      facts,
      text,
      truncated,
    };
  }

  /**
   * 產生主題式專案 digest（derived view，不寫 DB）。
   *
   * 主題以 subject 的第一段前綴分組；episode 用標題／摘要中的關鍵字
   * 對應主題，無法對應的放入 unthemedEpisodes。
   *
   * @param {{
   *   scope: string,
   *   now?: Date | string,
   *   days?: number,
   *   maxThemes?: number,
   *   factLimit?: number,
   *   episodeLimit?: number,
   * }} input
   */
  buildProjectDigest({
    scope,
    now = new Date(),
    days = 90,
    maxThemes = 10,
    factLimit = 100,
    episodeLimit = 100,
  }) {
    scope = this.resolveScopeAlias(requireText(scope, "scope"));
    const instant =
      now instanceof Date ? now : new Date(requireTimestamp(now, "now"));
    if (Number.isNaN(instant.getTime())) {
      throw new ValidationError("now must be a valid date");
    }
    if (!Number.isInteger(days) || days < 1 || days > 3650) {
      throw new ValidationError("days must be an integer between 1 and 3650");
    }
    if (!Number.isInteger(maxThemes) || maxThemes < 1 || maxThemes > 100) {
      throw new ValidationError("maxThemes must be an integer between 1 and 100");
    }

    const to = instant.toISOString();
    const from = new Date(instant.getTime() - days * 86_400_000).toISOString();
    const facts = this.recall({
      scope,
      limit: normalizeLimit(factLimit, 100),
    });
    const episodes = this.listEpisodes({
      scope,
      from,
      to,
      limit: normalizeLimit(episodeLimit, 100),
    });

    const themeKeyFor = (subject) => {
      const first = String(subject).split(/[./]/)[0].trim();
      return first ? first.toLowerCase() : "general";
    };
    const themes = new Map();
    const ensureTheme = (key, title) => {
      if (!themes.has(key)) {
        themes.set(key, {
          key,
          title,
          facts: [],
          episodes: [],
          keywords: new Set(),
          conflicts: [],
          lastActivityAt: null,
        });
      }
      return themes.get(key);
    };
    const touch = (theme, at) => {
      if (!at) return;
      if (!theme.lastActivityAt || Date.parse(at) > Date.parse(theme.lastActivityAt)) {
        theme.lastActivityAt = at;
      }
    };

    for (const fact of facts) {
      const key = themeKeyFor(fact.subject);
      const title = String(fact.subject).split(/[./]/)[0] || "general";
      const theme = ensureTheme(key, title);
      theme.facts.push(fact);
      theme.keywords.add(key);
      theme.keywords.add(String(fact.subject).toLowerCase());
      touch(theme, fact.recordedAt);
    }
    for (const theme of themes.values()) {
      theme.facts.sort(
        (a, b) =>
          a.subject.localeCompare(b.subject) ||
          a.predicate.localeCompare(b.predicate) ||
          a.id.localeCompare(b.id),
      );
    }

    const unthemedEpisodes = [];
    for (const episode of episodes) {
      const text = `${episode.title} ${episode.summary}`.toLowerCase();
      let best = null;
      let bestScore = 0;
      for (const theme of themes.values()) {
        let score = 0;
        for (const keyword of theme.keywords) {
          if (keyword.length >= 3 && text.includes(keyword)) score += 1;
        }
        if (
          score > bestScore ||
          (score === bestScore && best && theme.key < best.key)
        ) {
          best = theme;
          bestScore = score;
        }
      }
      if (best && bestScore > 0) {
        best.episodes.push(episode);
        touch(best, episode.endedAt);
      } else {
        unthemedEpisodes.push(episode);
      }
    }

    // 跨 scope 的同 key 只標為 same-key 觀察，不自動判定為衝突。
    const sameKey = this.auditMemory().sameKey;
    for (const group of sameKey) {
      const theme = themes.get(themeKeyFor(group.subject));
      if (!theme) continue;
      const inScope = group.facts.filter((fact) => fact.scope === scope);
      if (inScope.length === 0) continue;
      theme.conflicts.push({
        kind: "same-key",
        subject: group.subject,
        predicate: group.predicate,
        facts: group.facts.map((fact) => ({
          id: fact.id,
          scope: fact.scope,
          value: fact.value,
          confidence: fact.confidence,
        })),
      });
    }

    // 收集精確引用，讓 digest 的每個主題都能回指來源。
    const allFactIds = [...new Set(facts.map((fact) => fact.id))];
    const allEpisodeIds = [...new Set(episodes.map((episode) => episode.id))];
    const referenceRows = [];
    if (allFactIds.length > 0) {
      referenceRows.push(
        ...this.db
          .prepare(
            `SELECT from_type, from_id, to_type, to_id, COUNT(*) AS count
             FROM links
             WHERE from_type = 'fact' AND from_id IN (${allFactIds.map(() => "?").join(", ")})
             GROUP BY from_type, from_id, to_type, to_id`,
          )
          .all(...allFactIds),
      );
    }
    if (allEpisodeIds.length > 0) {
      referenceRows.push(
        ...this.db
          .prepare(
            `SELECT from_type, from_id, to_type, to_id, COUNT(*) AS count
             FROM links
             WHERE from_type = 'episode' AND from_id IN (${allEpisodeIds.map(() => "?").join(", ")})
             GROUP BY from_type, from_id, to_type, to_id`,
          )
          .all(...allEpisodeIds),
      );
    }
    const referencesBySource = new Map();
    for (const row of referenceRows) {
      const key = `${row.from_type}:${row.from_id}`;
      if (!referencesBySource.has(key)) referencesBySource.set(key, []);
      referencesBySource.get(key).push({
        type: row.to_type,
        id: row.to_id,
        count: row.count,
      });
    }

    const groupEpisodes = (items) => {
      const groups = new Map();
      for (const episode of items) {
        const key = episode.title.trim().toLowerCase();
        if (!groups.has(key)) {
          groups.set(key, {
            title: episode.title,
            count: 0,
            episodeIds: [],
            firstStartedAt: episode.startedAt,
            lastEndedAt: episode.endedAt,
          });
        }
        const group = groups.get(key);
        group.count += 1;
        group.episodeIds.push(episode.id);
        if (Date.parse(episode.startedAt) < Date.parse(group.firstStartedAt)) {
          group.firstStartedAt = episode.startedAt;
        }
        if (Date.parse(episode.endedAt) > Date.parse(group.lastEndedAt)) {
          group.lastEndedAt = episode.endedAt;
        }
      }
      return [...groups.values()]
        .map((group) => ({
          ...group,
          episodeIds: group.episodeIds.sort(),
        }))
        .sort(
          (a, b) =>
            (b.lastEndedAt ?? "").localeCompare(a.lastEndedAt ?? "") ||
            a.title.localeCompare(b.title),
        );
    };

    const themeOutput = [...themes.values()].map((theme) => {
      const references = [];
      for (const fact of theme.facts) {
        references.push(...(referencesBySource.get(`fact:${fact.id}`) ?? []));
      }
      for (const episode of theme.episodes) {
        references.push(...(referencesBySource.get(`episode:${episode.id}`) ?? []));
      }
      const uniqueReferences = new Map();
      for (const reference of references) {
        const key = `${reference.type}:${reference.id}`;
        const current = uniqueReferences.get(key);
        uniqueReferences.set(key, {
          type: reference.type,
          id: reference.id,
          count: (current?.count ?? 0) + reference.count,
        });
      }
      return {
        key: theme.key,
        title: theme.title,
        factCount: theme.facts.length,
        episodeCount: theme.episodes.length,
        lastActivityAt: theme.lastActivityAt,
        facts: theme.facts,
        episodes: theme.episodes.map((episode) => ({
          id: episode.id,
          title: episode.title,
          summary: summarizeValue(episode.summary, 200),
          startedAt: episode.startedAt,
          endedAt: episode.endedAt,
          source: episode.source,
        })),
        references: [...uniqueReferences.values()].sort(
          (a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id),
        ),
        conflicts: theme.conflicts,
        summary: `${theme.facts.length} facts · ${theme.episodes.length} episodes · last ${theme.lastActivityAt?.slice(0, 10) ?? "never"}`,
        episodeGroups: groupEpisodes(theme.episodes),
      };
    });

    themeOutput.sort(
      (a, b) =>
        (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? "") ||
        a.key.localeCompare(b.key),
    );
    let outputThemes = themeOutput;
    if (themeOutput.length > maxThemes) {
      const keepCount = Math.max(0, maxThemes - 1);
      const kept = themeOutput.slice(0, keepCount);
      const rest = themeOutput.slice(keepCount);
      const other = {
        key: "other",
        title: "其他",
        factCount: rest.reduce((sum, theme) => sum + theme.factCount, 0),
        episodeCount: rest.reduce((sum, theme) => sum + theme.episodeCount, 0),
        lastActivityAt: rest
          .map((theme) => theme.lastActivityAt)
          .filter(Boolean)
          .sort()
          .at(-1) ?? null,
        facts: rest.flatMap((theme) => theme.facts),
        episodes: rest.flatMap((theme) => theme.episodes),
        references: rest.flatMap((theme) => theme.references),
        conflicts: rest.flatMap((theme) => theme.conflicts),
        summary: `${rest.reduce((sum, theme) => sum + theme.factCount, 0)} facts · ${rest.reduce((sum, theme) => sum + theme.episodeCount, 0)} episodes`,
        episodeGroups: groupEpisodes(rest.flatMap((theme) => theme.episodes)),
      };
      outputThemes = [...kept, other];
    }

    return {
      scope,
      from,
      to,
      days,
      generatedAt: to,
      themeCount: outputThemes.length,
      factCount: facts.length,
      episodeCount: episodes.length,
      themes: outputThemes,
      unthemedEpisodes: unthemedEpisodes.map((episode) => ({
        id: episode.id,
        title: episode.title,
        summary: summarizeValue(episode.summary, 200),
        startedAt: episode.startedAt,
        endedAt: episode.endedAt,
        source: episode.source,
      })),
    };
  }

  /**
   * 產生 session 開始時可注入的精簡 context：目前事實與當日／最近工作。
   *
   * 這是 derived view，不寫入任何資料；host 可把它當成 `additionalContext`
   * 或 session 指令的一部分。
   *
   * @param {{
   *   scope: string,
   *   now?: Date | string,
   *   timeZone?: string,
   *   factLimit?: number,
   *   episodeLimit?: number,
   *   omitIfEmpty?: boolean,
   *   rollupDays?: number,
   * }} input
   * @returns {string}
   */
  renderResume({
    scope,
    now = new Date(),
    timeZone,
    factLimit = 10,
    episodeLimit = 3,
    omitIfEmpty = false,
    rollupDays = 0,
  }) {
    scope = this.resolveScopeAlias(requireText(scope, "scope"));
    if (!Number.isInteger(rollupDays) || rollupDays < 0 || rollupDays > 3650) {
      throw new ValidationError(
        "rollupDays must be an integer between 0 and 3650",
      );
    }
    const zone = requireTimeZone(timeZone);
    const facts = this.recall({ scope, limit: factLimit });
    const today = this.journalToday({
      scope,
      now,
      timeZone: zone,
      limit: episodeLimit,
    });
    const recent =
      today.episodes.length === 0
        ? this.listEpisodes({ scope, limit: episodeLimit })
        : [];

    if (
      omitIfEmpty &&
      facts.length === 0 &&
      today.episodes.length === 0 &&
      recent.length === 0
    ) {
      return "";
    }

    const lines = ["# MemoryKit resume", "", `scope: ${scope}`, "", "## 目前事實", ""];
    if (facts.length === 0) {
      lines.push("（沒有事實）", "");
    } else {
      for (const fact of facts) {
        lines.push(
          `- ${fact.subject}/${fact.predicate}: ${summarizeValue(fact.value)}` +
            `（confidence ${fact.confidence}，自 ${fact.validFrom.slice(0, 10)}）`,
        );
      }
      lines.push("");
    }

    if (today.episodes.length > 0) {
      lines.push(`## 今天 ${today.day}（${zone}）`, "");
      for (const episode of today.episodes) {
        const summary = resumeSummary(episode.summary, 160);
        lines.push(`- ${episode.title}${summary ? `：${summary}` : ""}`);
      }
      lines.push("");
    } else {
      lines.push(`## 最近工作（今天 ${today.day} 尚無紀錄）`, "");
      if (recent.length === 0) {
        lines.push("（沒有工作紀錄）", "");
      } else {
        for (const episode of recent) {
          const summary = resumeSummary(episode.summary, 160);
          lines.push(
            `- ${episode.startedAt.slice(0, 10)} · ${episode.title}` +
              (summary ? `：${summary}` : ""),
          );
        }
        lines.push("");
      }
    }

    if (rollupDays > 0) {
      const rollup = this.buildProjectRollup({
        scope,
        now,
        days: rollupDays,
        limit: Math.min(episodeLimit + 3, 100),
        timeZone: zone,
        includeFacts: false,
        maxChars: 1200,
      });
      const shown = new Set(
        [...today.episodes, ...recent].map((episode) => episode.id),
      );
      const extra = rollup.episodes
        .filter((episode) => !shown.has(episode.id))
        .slice(0, 3);
      if (extra.length > 0) {
        lines.push(`## 專案摘要（近 ${rollupDays} 天）`, "");
        for (const episode of extra) {
          const summary = summarizeValue(episode.summary, 120);
          lines.push(
            `- ${episode.startedAt.slice(0, 10)} · ${episode.title}` +
              (summary ? `：${summary}` : ""),
          );
        }
        lines.push("");
      }
    }

    if (facts.length === 0 && today.episodes.length === 0 && recent.length === 0) {
      const scopes = this.listScopes();      const known = scopes.some((entry) => entry.id === scope);
      lines.push("## 診斷", "");
      lines.push(
        known
          ? `- scope ${scope} 存在，但沒有事實或工作紀錄。`
          : `- scope ${scope} 不存在於此 DB。`,
      );
      if (scopes.length > 0) {
        const listed = scopes
          .slice(0, 10)
          .map(
            (entry) =>
              `\`${entry.id}\`（${entry.facts} facts, ${entry.episodes} episodes）`,
          )
          .join("、");
        lines.push(`- DB 內現有 scopes：${listed}`);
      }
      const similar = findSimilarScopes(
        scope,
        scopes.map((entry) => entry.id),
      );
      if (similar.length > 0) {
        lines.push(
          `- 相近的 scope：${similar
            .map((id) => `\`${id}\``)
            .join("、")}（僅提示，未自動採用）`,
        );
      }
      lines.push("");
    }

    return `${lines.join("\n").trimEnd()}\n`;
  }

  /** 列出所有 scope 與目前事實／episode 筆數，供診斷使用。 */
  listScopes() {
    return this.db
      .prepare(
        `SELECT s.id, s.parent_id, s.created_at,
           (SELECT COUNT(*) FROM facts f
             WHERE f.scope_id = s.id AND f.superseded_by IS NULL) AS fact_count,
           (SELECT COUNT(*) FROM episodes e WHERE e.scope_id = s.id) AS episode_count,
           (SELECT COUNT(*) FROM events ev WHERE ev.scope_id = s.id) AS event_count,
           (SELECT MAX(ev2.occurred_at) FROM events ev2 WHERE ev2.scope_id = s.id) AS last_event_at,
           (SELECT MAX(e2.started_at) FROM episodes e2 WHERE e2.scope_id = s.id) AS last_episode_at,
           (SELECT MAX(f2.recorded_at) FROM facts f2 WHERE f2.scope_id = s.id) AS last_fact_at,
           (SELECT e3.title FROM episodes e3
             WHERE e3.scope_id = s.id
             ORDER BY e3.started_at DESC LIMIT 1) AS last_episode_title
         FROM scopes s
         ORDER BY s.id`,
      )
      .all()
      .map((row) => ({
        id: row.id,
        parentId: row.parent_id,
        createdAt: row.created_at,
        facts: row.fact_count,
        episodes: row.episode_count,
        events: row.event_count,
        lastEventAt: row.last_event_at ?? null,
        lastEpisodeAt: row.last_episode_at ?? null,
        lastFactAt: row.last_fact_at ?? null,
        lastEpisodeTitle: row.last_episode_title ?? null,
        lastActivityAt:
          [row.last_event_at, row.last_episode_at, row.last_fact_at]
            .filter(Boolean)
            .sort()
            .at(-1) ?? null,
      }));
  }

  /**
   * 跨 scope 搜尋事實與 episode；預設只查 `scope`。
   *
   * `allScopes` 或 `scopes` 才跨專案，且一律在結果標明 scope。
   *
   * @param {{
   *   scope: string,
   *   query: string,
   *   allScopes?: boolean,
   *   scopes?: string[] | null,
   *   limit?: number,
   * }} input
   */
  searchMemory({ scope, query, allScopes = false, scopes = null, limit = 10 }) {
    scope = this.resolveScopeAlias(requireText(scope, "scope"));
    requireText(query, "query");
    const text = query.trim();
    if (text === "") {
      throw new ValidationError("query is required");
    }

    const maxRows = normalizeLimit(limit, 10);
    const targets = allScopes
      ? this.listScopes()
          .sort((a, b) => (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? ""))
          .slice(0, 50)
          .map((entry) => entry.id)
      : Array.isArray(scopes) && scopes.length > 0
        ? [...new Set(scopes.map((entry) => requireText(entry, "scope")))].slice(0, 50)
        : [scope];

    if (targets.length === 0) {
      return { query: text, scopes: [], results: [] };
    }

    const placeholders = targets.map(() => "?").join(", ");
    const like = `%${text}%`;
    const nowIso = now();

    const facts = this.db
      .prepare(
        `SELECT * FROM facts
         WHERE scope_id IN (${placeholders})
           AND superseded_by IS NULL
           AND valid_from <= ?
           AND (subject LIKE ? OR predicate LIKE ? OR value_text LIKE ?)
         ORDER BY recorded_at DESC
         LIMIT ?`,
      )
      .all(...targets, nowIso, like, like, like, maxRows)
      .map(factFromRow);

    const episodes = this.db
      .prepare(
        `SELECT * FROM episodes
         WHERE scope_id IN (${placeholders})
           AND (title LIKE ? OR summary LIKE ?)
         ORDER BY started_at DESC
         LIMIT ?`,
      )
      .all(...targets, like, like, maxRows)
      .map((row) => episodeFromRow(row));

    const results = [
      ...facts.map((fact) => ({
        type: "fact",
        scope: fact.scope,
        id: fact.id,
        label: `${fact.subject}/${fact.predicate}`,
        snippet: summarizeValue(fact.value),
        recordedAt: fact.recordedAt,
      })),
      ...episodes.map((episode) => ({
        type: "episode",
        scope: episode.scope,
        id: episode.id,
        label: episode.title,
        snippet: summarizeValue(episode.summary, 200),
        recordedAt: episode.recordedAt,
      })),
    ]
      .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt))
      .slice(0, maxRows);

    const suggestedScopes =
      !allScopes && targets.length === 1 && results.length === 0
        ? this.suggestScopesForQuery({ query: text, exclude: scope })
        : [];

    return { query: text, scopes: targets, results, suggestedScopes };
  }

  /**
   * 在目前 scope 沒有結果時，找出其他有精確命中的 scopes。
   *
   * 只回傳 scope 與筆數，不回傳內容，避免把其他專案的資料自動注入。
   *
   * @param {{ query: string, exclude?: string | null, limit?: number }} input
   */
  suggestScopesForQuery({ query, exclude = null, limit = 10 }) {
    requireText(query, "query");
    const like = `%${query.trim()}%`;
    const maxRows = normalizeLimit(limit, 10);

    const factRows = this.db
      .prepare(
        `SELECT scope_id, COUNT(*) AS count FROM facts
         WHERE superseded_by IS NULL
           AND (subject LIKE ? OR predicate LIKE ? OR value_text LIKE ?)
         GROUP BY scope_id`,
      )
      .all(like, like, like);
    const episodeRows = this.db
      .prepare(
        `SELECT scope_id, COUNT(*) AS count FROM episodes
         WHERE title LIKE ? OR summary LIKE ?
         GROUP BY scope_id`,
      )
      .all(like, like);

    const scopes = new Map();
    for (const row of factRows) {
      scopes.set(row.scope_id, {
        scope: row.scope_id,
        facts: row.count,
        episodes: 0,
      });
    }
    for (const row of episodeRows) {
      const entry = scopes.get(row.scope_id) ?? {
        scope: row.scope_id,
        facts: 0,
        episodes: 0,
      };
      entry.episodes = row.count;
      scopes.set(row.scope_id, entry);
    }
    if (exclude !== null) {
      scopes.delete(exclude);
    }

    return [...scopes.values()]
      .sort((a, b) => b.facts + b.episodes - (a.facts + a.episodes))
      .slice(0, maxRows);
  }

  /**
   * 記錄最近一次 archive，供 `doctor` 判斷備份新鮮度。
   *
   * @param {{ at: string, path: string, hash?: string | null }} input
   */
  recordArchive({ at, path, hash = null }) {
    const timestamp = requireTimestamp(at, "at");
    const archivePath = requireText(path, "path");
    const upsert = this.db.prepare(
      `INSERT INTO meta(key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    );
    upsert.run("last_archive_at", timestamp);
    upsert.run("last_archive_path", archivePath);
    if (hash) {
      upsert.run("last_archive_sha256", requireText(hash, "hash"));
    } else {
      this.db
        .prepare("DELETE FROM meta WHERE key = 'last_archive_sha256'")
        .run();
    }
    return this.getArchiveInfo();
  }

  /** @returns {{ at: string, path: string | null, hash: string | null } | null} */
  getArchiveInfo() {
    const rows = this.db
      .prepare("SELECT key, value FROM meta WHERE key LIKE 'last_archive_%'")
      .all();
    const values = Object.fromEntries(rows.map((row) => [row.key, row.value]));
    if (!values.last_archive_at) {
      return null;
    }
    return {
      at: values.last_archive_at,
      path: values.last_archive_path ?? null,
      hash: values.last_archive_sha256 ?? null,
    };
  }

  /**
   * 唯讀資料審核：找出跨 scope 的同 key 事實、可疑的跨 scope 引用、
   * 沒有來源 event 的 episode，以及尚未 consolidate 的 session。
   *
   * @returns {Record<string, unknown>}
   */
  auditMemory() {
    const sameKeyRows = this.db
      .prepare(
        `SELECT subject, predicate, COUNT(*) AS count,
           COUNT(DISTINCT scope_id) AS scope_count
         FROM facts
         WHERE superseded_by IS NULL
         GROUP BY subject, predicate
         HAVING count > 1
         ORDER BY scope_count DESC, count DESC
         LIMIT 50`,
      )
      .all();
    const sameKey = sameKeyRows.map((group) => ({
      subject: group.subject,
      predicate: group.predicate,
      scopeCount: group.scope_count,
      facts: this.db
        .prepare(
          `SELECT * FROM facts
           WHERE subject = ? AND predicate = ? AND superseded_by IS NULL
           ORDER BY recorded_at DESC`,
        )
        .all(group.subject, group.predicate)
        .map(factFromRow),
    }));

    const crossScopeLinks = [];
    const links = this.db
      .prepare(
        `SELECT * FROM links
         WHERE to_type IN ('project', 'domain')
         ORDER BY created_at DESC
         LIMIT 200`,
      )
      .all();
    for (const link of links) {
      let source = null;
      if (link.from_type === "fact") {
        const fact = this.getFact(link.from_id);
        if (fact) {
          source = {
            scope: fact.scope,
            label: `${fact.subject}/${fact.predicate}`,
          };
        }
      } else if (link.from_type === "episode") {
        const episode = this.getEpisode(link.from_id);
        if (episode) {
          source = { scope: episode.scope, label: episode.title };
        }
      }
      if (!source) continue;
      const target = normalizeScopeId(link.to_id);
      if (source.scope === target) continue;
      crossScopeLinks.push({
        fromType: link.from_type,
        fromId: link.from_id,
        fromScope: source.scope,
        fromLabel: source.label,
        toType: link.to_type,
        toId: target,
        relation: link.relation,
      });
    }

    const episodesWithoutEvents = this.db
      .prepare(
        `SELECT e.id, e.scope_id, e.title, e.started_at, e.source
         FROM episodes e
         WHERE NOT EXISTS (
           SELECT 1 FROM episode_events ee WHERE ee.episode_id = e.id
         )
         ORDER BY e.started_at DESC
         LIMIT 50`,
      )
      .all()
      .map((row) => ({
        id: row.id,
        scope: row.scope_id,
        title: row.title,
        startedAt: row.started_at,
        source: row.source,
      }));

    const episodeWindowMismatches = this.db
      .prepare(
        `SELECT e.id, e.scope_id, e.title, e.started_at, e.ended_at,
           MIN(ev.occurred_at) AS first_event_at,
           MAX(ev.occurred_at) AS last_event_at
         FROM episodes e
         JOIN episode_events ee ON ee.episode_id = e.id
         JOIN events ev ON ev.id = ee.event_id
         GROUP BY e.id
         HAVING MIN(ev.occurred_at) < e.started_at
             OR MAX(ev.occurred_at) > e.ended_at
         ORDER BY e.started_at DESC
         LIMIT 50`,
      )
      .all()
      .map((row) => ({
        id: row.id,
        scope: row.scope_id,
        title: row.title,
        startedAt: row.started_at,
        endedAt: row.ended_at,
        firstEventAt: row.first_event_at,
        lastEventAt: row.last_event_at,
      }));

    const unconsolidatedSessions = this.db
      .prepare(
        `SELECT scope_id, session_id, COUNT(*) AS turns,
           MAX(occurred_at) AS last_at
         FROM events
         WHERE kind = 'turn.summary' AND session_id IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM episodes e
             WHERE e.scope_id = events.scope_id
               AND e.session_id = events.session_id
           )
         GROUP BY scope_id, session_id
         ORDER BY last_at DESC
         LIMIT 50`,
      )
      .all()
      .map((row) => ({
        scope: row.scope_id,
        sessionId: row.session_id,
        turns: row.turns,
        lastAt: row.last_at,
      }));

    const archived = this.db
      .prepare(
        "SELECT COUNT(*) AS count FROM events WHERE payload_archived_at IS NOT NULL",
      )
      .get();

    return {
      generatedAt: now(),
      stats: this.stats(),
      scopes: this.listScopes(),
      aliases: this.listScopeAliases(),
      sameKey,
      crossScopeLinks,
      episodesWithoutEvents,
      episodeWindowMismatches,
      unconsolidatedSessions,
      archivedPayloads: archived.count,
      archive: this.getArchiveInfo(),
    };
  }

  /**
   * 產生 CLI／Web 共用的 StatusSnapshot（DB 部分）。
   *
   * daemon 上線後再補 queue／spool／commit／writes；目前只包含可直接從 DB
   * 觀察的狀態，因此 `degraded` 由呼叫端依是否有 daemon 決定。
   *
   * @param {{ now?: Date | string, scopesLimit?: number }} [input]
   */
  statusSnapshot({ now = new Date(), scopesLimit = 200 } = {}) {
    const instant =
      now instanceof Date ? now : new Date(requireTimestamp(now, "now"));
    if (Number.isNaN(instant.getTime())) {
      throw new ValidationError("now must be a valid date");
    }
    const maxScopes = normalizeLimit(scopesLimit, 200);
    const scopes = this.listScopes();
    const archive = this.getArchiveInfo();
    const warnings = [];

    if (!archive) {
      warnings.push({
        code: "ARCHIVE_MISSING",
        severity: "warning",
        message: "no archive recorded",
      });
    } else {
      const ageDays = (instant.getTime() - Date.parse(archive.at)) / 86_400_000;
      if (!Number.isFinite(ageDays) || ageDays > 30) {
        warnings.push({
          code: "ARCHIVE_STALE",
          severity: "warning",
          message: `last archive is ${Number.isFinite(ageDays) ? ageDays.toFixed(1) : "unknown"} days old`,
        });
      }
    }

    const started = this.db
      .prepare(
        `SELECT * FROM events
         WHERE kind = 'work.started'
           AND payload_archived_at IS NULL
         ORDER BY occurred_at DESC
         LIMIT 100`,
      )
      .all();
    const intents = [];
    for (const row of started) {
      const event = eventFromRow(row);
      const task =
        event.payload && typeof event.payload.task === "string"
          ? event.payload.task
          : null;
      const finished = this.db
        .prepare(
          `SELECT 1 FROM events
           WHERE scope_id = ? AND session_id = ?
             AND kind = 'work.finished'
             AND occurred_at >= ?
             AND (? IS NULL OR json_extract(payload_json, '$.task') = ?)
           LIMIT 1`,
        )
        .get(event.scope, event.sessionId, event.occurredAt, task, task);
      if (finished) continue;

      const lease =
        event.payload && typeof event.payload.leaseUntil === "string"
          ? event.payload.leaseUntil
          : null;
      const ageMs = instant.getTime() - Date.parse(event.occurredAt);
      intents.push({
        scope: event.scope,
        sessionId: event.sessionId,
        task,
        startedAt: event.occurredAt,
        leaseUntil: lease,
        stale:
          !Number.isFinite(ageMs) ||
          ageMs > 86_400_000 ||
          (lease !== null && Date.parse(lease) < instant.getTime()),
      });
    }

    const staleIntents = intents.filter((intent) => intent.stale).length;
    if (staleIntents > 0) {
      warnings.push({
        code: "INTENT_STALE",
        severity: "warning",
        message: `${staleIntents} work.started intent(s) have no recent finish`,
      });
    }

    return {
      apiVersion: STATUS_API_VERSION,
      generatedAt: instant.toISOString(),
      degraded: false,
      db: {
        schemaVersion: this.schemaVersion,
        archive,
      },
      stats: this.stats(),
      scopes: scopes.slice(0, maxScopes),
      scopesTruncated: scopes.length > maxScopes,
      intents: intents.slice(0, 50),
      warnings,
    };
  }

  /** 資料庫目前的 schema 版本。 */
  get schemaVersion() {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
    return Number(row?.value ?? 0);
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
      appliedOps: count("applied_ops"),
      dashboardAudit: count("dashboard_auth_audit"),
    };
  }


  /**
   * 寫入 dashboard 認證／device 稽核紀錄。
   * 不記錄配對碼明文、token、使用者輸入或完整 User-Agent。
   *
   * @param {{ action: string, outcome: string, deviceId?: string | null, codeId?: string | null, ip?: string | null, userAgent?: string | null, detail?: Record<string, unknown> }} input
   */
  recordDashboardAudit({
    action,
    outcome,
    deviceId = null,
    codeId = null,
    ip = null,
    userAgent = null,
    detail = {},
  }) {
    if (typeof action !== "string" || action.trim() === "") {
      throw new ValidationError("audit action is required");
    }
    if (typeof outcome !== "string" || outcome.trim() === "") {
      throw new ValidationError("audit outcome is required");
    }
    const run = () => {
      const id = `audit_${randomUUID()}`;
      const at = now();
      this.db
        .prepare(
          `INSERT INTO dashboard_auth_audit(
            id, at, action, outcome, device_id, code_id, ip, user_agent, detail_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          at,
          action,
          outcome,
          deviceId,
          codeId,
          ip,
          userAgent ? String(userAgent).slice(0, 200) : null,
          asJson(detail ?? {}),
        );
      return { id, at, action, outcome, deviceId, codeId, ip, userAgent, detail };
    };
    return this.inTransaction ? run() : this.transaction(run);
  }

  /**
   * 列出最近的 dashboard 稽核紀錄。
   *
   * @param {{ limit?: number }} [options]
   */
  listDashboardAudit({ limit = 50 } = {}) {
    const size = Math.min(Math.max(Number(limit) || 50, 1), 500);
    return this.db
      .prepare(
        `SELECT id, at, action, outcome, device_id, code_id, ip, user_agent, detail_json
         FROM dashboard_auth_audit
         ORDER BY at DESC, id DESC
         LIMIT ?`,
      )
      .all(size)
      .map((row) => ({
        id: row.id,
        at: row.at,
        action: row.action,
        outcome: row.outcome,
        deviceId: row.device_id,
        codeId: row.code_id,
        ip: row.ip,
        userAgent: row.user_agent,
        detail: parseJson(row.detail_json, {}),
      }));
  }

  /**
   * 產生一次性 dashboard 配對碼。只回傳明文一次，DB 只存 salt＋hash。
   *
   * `replacesDeviceId` 會把配對碼綁定到既有裝置；配對成功後才撤銷舊裝置，
   * 讓「重新配對」不會留下第二組有效 token。
   *
   * @param {{
   *   ttlMinutes?: number,
   *   label?: string | null,
   *   replacesDeviceId?: string | null,
   * }} [options]
   */
  createDashboardPairingCode({ ttlMinutes = 10, label = null, replacesDeviceId = null } = {}) {
    if (!Number.isInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > 60) {
      throw new ValidationError("ttlMinutes must be an integer between 1 and 60");
    }
    const cleanReplacesId =
      replacesDeviceId === null || replacesDeviceId === undefined
        ? null
        : String(replacesDeviceId).trim() || null;
    const replacement = cleanReplacesId
      ? this.db
          .prepare("SELECT id, label FROM dashboard_devices WHERE id = ?")
          .get(cleanReplacesId)
      : null;
    if (cleanReplacesId && !replacement) {
      throw new NotFoundError(`dashboard device not found: ${cleanReplacesId}`);
    }

    const requestedLabel =
      label === null || label === undefined ? null : String(label).trim().slice(0, 80);
    const cleanLabel = requestedLabel || replacement?.label || null;
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const salt = randomBytes(16).toString("hex");
    const createdAt = now();
    const expiresAt = new Date(Date.now() + ttlMinutes * 60_000).toISOString();
    const id = `pair_${randomUUID()}`;
    this.transaction(() => {
      // 同時只保留一個有效配對碼，避免多個舊碼長期可重複嘗試。
      this.db
        .prepare("UPDATE dashboard_pairing_codes SET used_at = ? WHERE used_at IS NULL")
        .run(createdAt);
      this.db
        .prepare(
          `INSERT INTO dashboard_pairing_codes(
            id, code_hash, salt, label, created_at, expires_at, used_at, attempts,
            replaces_device_id
          ) VALUES (?, ?, ?, ?, ?, ?, NULL, 0, ?)`,
        )
        .run(
          id,
          sha256Hex(`${salt}:${code}`),
          salt,
          cleanLabel,
          createdAt,
          expiresAt,
          cleanReplacesId,
        );
      this.recordDashboardAudit({
        action: "pairing.created",
        outcome: "success",
        codeId: id,
        detail: { label: cleanLabel, expiresAt, replacesDeviceId: cleanReplacesId },
      });
    });
    return {
      code,
      expiresAt,
      ttlMinutes,
      label: cleanLabel,
      replacesDeviceId: cleanReplacesId,
    };
  }

  /**
   * 用配對碼建立裝置，回傳一次性 token。
   *
   * @param {{ code: string, label?: string | null, ip?: string | null, userAgent?: string | null }} input
   */
  pairDashboardDevice({ code, label = null, ip = null, userAgent = null }) {
    const value = String(code ?? "").trim();
    if (!/^\d{6}$/.test(value)) {
      throw new ValidationError("pairing code must be 6 digits");
    }
    const active = this.db
      .prepare(
        `SELECT * FROM dashboard_pairing_codes
         WHERE used_at IS NULL AND expires_at > ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(now());
    if (!active) {
      this.recordDashboardAudit({
        action: "pairing.failed",
        outcome: "failed",
        ip,
        userAgent,
        detail: { reason: "no-active-code" },
      });
      throw new ValidationError("pairing code is not active");
    }
    if (active.attempts >= 5) {
      this.transaction(() => {
        this.db
          .prepare("UPDATE dashboard_pairing_codes SET used_at = ? WHERE id = ?")
          .run(now(), active.id);
        this.recordDashboardAudit({
          action: "pairing.failed",
          outcome: "locked",
          codeId: active.id,
          ip,
          userAgent,
          detail: { reason: "too-many-attempts" },
        });
      });
      throw new ConflictError("pairing code has too many failed attempts");
    }
    if (!safeEqualHex(active.code_hash, sha256Hex(`${active.salt}:${value}`))) {
      this.transaction(() => {
        this.db
          .prepare(
            "UPDATE dashboard_pairing_codes SET attempts = attempts + 1 WHERE id = ?",
          )
          .run(active.id);
        this.recordDashboardAudit({
          action: "pairing.failed",
          outcome: "failed",
          codeId: active.id,
          ip,
          userAgent,
          detail: { reason: "invalid-code" },
        });
      });
      throw new ValidationError("invalid pairing code");
    }

    const replacement = active.replaces_device_id
      ? this.db
          .prepare("SELECT id, label, revoked_at FROM dashboard_devices WHERE id = ?")
          .get(active.replaces_device_id)
      : null;

    const deviceId = `dev_${randomUUID()}`;
    const secret = randomBytes(32).toString("base64url");
    const token = `${deviceId}.${secret}`;
    const createdAt = now();
    const requestedLabel =
      label === null || label === undefined || String(label).trim() === ""
        ? null
        : String(label).trim().slice(0, 80);
    const cleanLabel =
      requestedLabel || replacement?.label || `Device ${deviceId.slice(4, 12)}`;
    const permissions = "dashboard:read";
    const replacesDeviceId = active.replaces_device_id ?? null;
    this.transaction(() => {
      this.db
        .prepare("UPDATE dashboard_pairing_codes SET used_at = ? WHERE id = ?")
        .run(createdAt, active.id);
      this.db
        .prepare(
          `INSERT INTO dashboard_devices(
            id, label, token_hash, permissions, created_at,
            last_seen_at, last_ip, user_agent, revoked_at
          ) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)`,
        )
        .run(deviceId, cleanLabel, sha256Hex(secret), permissions, createdAt);
      this.db
        .prepare(
          `UPDATE dashboard_devices
           SET last_seen_at = ?, last_ip = ?, user_agent = ?
           WHERE id = ?`,
        )
        .run(createdAt, ip, userAgent, deviceId);
      this.recordDashboardAudit({
        action: "pairing.succeeded",
        outcome: "success",
        deviceId,
        codeId: active.id,
        ip,
        userAgent,
        detail: { permissions, replacesDeviceId },
      });
      if (replacesDeviceId) {
        const revoked = this.db
          .prepare(
            "UPDATE dashboard_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
          )
          .run(createdAt, replacesDeviceId);
        this.recordDashboardAudit({
          action: "device.revoked",
          outcome: "success",
          deviceId: replacesDeviceId,
          detail: {
            reason: "replaced",
            replacementDeviceId: deviceId,
            alreadyRevoked: revoked.changes === 0,
            missing: !replacement,
          },
        });
      }
    });
    return {
      device: {
        id: deviceId,
        label: cleanLabel,
        permissions,
        createdAt,
        lastSeenAt: createdAt,
        lastIp: ip,
        userAgent,
        revokedAt: null,
      },
      token,
      replacedDeviceId: replacesDeviceId,
    };
  }

  /**
   * 驗證 device token；無效、撤銷或格式錯誤回 null。
   *
   * @param {{ token: string, ip?: string | null, userAgent?: string | null }} input
   */
  authenticateDashboardDevice({ token, ip = null, userAgent = null }) {
    if (typeof token !== "string") return null;
    const separator = token.lastIndexOf(".");
    if (separator <= 0 || separator === token.length - 1) return null;
    const deviceId = token.slice(0, separator);
    const secret = token.slice(separator + 1);
    const row = this.db
      .prepare("SELECT * FROM dashboard_devices WHERE id = ?")
      .get(deviceId);
    if (!row || row.revoked_at) return null;
    if (!safeEqualHex(row.token_hash, sha256Hex(secret))) return null;
    const seenAt = now();
    this.transaction(() => {
      this.db
        .prepare(
          `UPDATE dashboard_devices
           SET last_seen_at = ?, last_ip = ?, user_agent = ?
           WHERE id = ? AND revoked_at IS NULL`,
        )
        .run(seenAt, ip, userAgent, deviceId);
    });
    return {
      id: row.id,
      label: row.label,
      permissions: row.permissions,
      createdAt: row.created_at,
      lastSeenAt: seenAt,
      lastIp: ip,
      userAgent,
      revokedAt: null,
    };
  }

  /** 列出 dashboard devices；不輸出 token hash。 */
  listDashboardDevices() {
    return this.db
      .prepare(
        `SELECT id, label, permissions, created_at, last_seen_at,
                last_ip, user_agent, revoked_at
         FROM dashboard_devices
         ORDER BY created_at DESC`,
      )
      .all()
      .map((row) => ({
        id: row.id,
        label: row.label,
        permissions: row.permissions,
        createdAt: row.created_at,
        lastSeenAt: row.last_seen_at,
        lastIp: row.last_ip,
        userAgent: row.user_agent,
        revokedAt: row.revoked_at,
      }));
  }

  /**
   * 撤銷單一 device；不刪列，保留稽核。
   *
   * @param {string} id
   */
  revokeDashboardDevice(id) {
    const deviceId = String(id ?? "").trim();
    if (!deviceId) throw new ValidationError("device id is required");
    return this.transaction(() => {
      const result = this.db
        .prepare("UPDATE dashboard_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
        .run(now(), deviceId);
      if (result.changes === 0) {
        const row = this.db
          .prepare("SELECT id FROM dashboard_devices WHERE id = ?")
          .get(deviceId);
        if (!row) throw new NotFoundError(`dashboard device not found: ${deviceId}`);
      }
      this.recordDashboardAudit({
        action: "device.revoked",
        outcome: "success",
        deviceId,
        detail: { alreadyRevoked: result.changes === 0 },
      });
      return { id: deviceId, revoked: true };
    });
  }

  /** 撤銷所有仍有效的 device。 */
  revokeAllDashboardDevices() {
    return this.transaction(() => {
      const result = this.db
        .prepare(
          "UPDATE dashboard_devices SET revoked_at = ? WHERE revoked_at IS NULL",
        )
        .run(now());
      this.recordDashboardAudit({
        action: "devices.revoked_all",
        outcome: "success",
        detail: { revoked: result.changes },
      });
      return { revoked: result.changes };
    });
  }

  /** 匯出所有資料列，供備份或檢查。 */
  exportJson() {
    const table = (name) => this.db.prepare(`SELECT * FROM ${name}`).all();
    return {
      schemaVersion: SCHEMA_VERSION,
      scopes: table("scopes"),
      events: table("events"),
      facts: table("facts"),
      links: table("links"),
      episodes: table("episodes"),
      episodeEvents: table("episode_events"),
    };
  }

  /**
   * 匯入 `exportJson()` 的產物；相同 id 保留現值（merge）。
   *
   * @param {Record<string, unknown>} data
   */
  importJson(data) {
    return importJsonData(this.db, data);
  }
}
