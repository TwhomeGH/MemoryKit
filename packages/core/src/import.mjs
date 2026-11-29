/**
 * `exportJson()` 的對應匯入器。
 *
 * 採 merge 語意：相同 id 的資料列保留資料庫現值，不覆寫。所有寫入在同一個
 * transaction 內完成；任何參照錯誤都會整批回滾，不會留下半套資料。
 */

import { ImportError, SchemaVersionError } from "./errors.mjs";
import { SCHEMA_VERSION } from "./schema.mjs";

function rows(value, field, { optional = false } = {}) {
  if (value === undefined && optional) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new ImportError(`${field} must be an array`);
  }
  for (const row of value) {
    if (row === null || typeof row !== "object" || Array.isArray(row)) {
      throw new ImportError(`${field} contains a non-object row`);
    }
  }
  return value;
}

function scalar(value, fallback = null) {
  return value === undefined ? fallback : value;
}

/** 從舊版 export 的 payload_json 補出 session_id。 */
function sessionIdOf(row) {
  if (row.session_id !== undefined && row.session_id !== null) {
    return row.session_id;
  }
  try {
    const payload = JSON.parse(row.payload_json ?? "{}");
    return payload && typeof payload.sessionId === "string"
      ? payload.sessionId
      : null;
  } catch {
    return null;
  }
}

/**
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {Record<string, unknown>} data
 * @returns {{ schemaVersion: number, inserted: Record<string, number>, totalInserted: number }}
 */
export function importJson(db, data) {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new ImportError("import data must be a JSON object");
  }

  const version = Number(data.schemaVersion ?? 1);
  if (!Number.isInteger(version) || version < 1) {
    throw new ImportError("schemaVersion must be a positive integer");
  }
  if (version > SCHEMA_VERSION) {
    throw new SchemaVersionError(
      `import schema ${version} is newer than supported ${SCHEMA_VERSION}; upgrade MemoryKit`,
    );
  }

  const scopes = rows(data.scopes, "scopes");
  const events = rows(data.events, "events");
  const facts = rows(data.facts, "facts");
  const links = rows(data.links, "links");
  const episodes = rows(data.episodes, "episodes", { optional: true });
  const episodeEvents = rows(data.episodeEvents, "episodeEvents", {
    optional: true,
  });

  const inserted = {
    scopes: 0,
    events: 0,
    facts: 0,
    links: 0,
    episodes: 0,
    episodeEvents: 0,
  };

  db.exec("BEGIN IMMEDIATE");
  try {
    const insertScope = db.prepare(
      "INSERT OR IGNORE INTO scopes(id, parent_id, created_at) VALUES (?, NULL, ?)",
    );
    const insertedScopes = new Set();
    for (const row of scopes) {
      const result = insertScope.run(row.id, row.created_at);
      if (result.changes === 1) {
        inserted.scopes += 1;
        insertedScopes.add(row.id);
      }
    }

    const setParent = db.prepare(
      "UPDATE scopes SET parent_id = ? WHERE id = ? AND parent_id IS NULL",
    );
    for (const row of scopes) {
      if (insertedScopes.has(row.id) && row.parent_id !== null && row.parent_id !== undefined) {
        setParent.run(row.parent_id, row.id);
      }
    }

    const insertEvent = db.prepare(
      `INSERT OR IGNORE INTO events(
        id, scope_id, kind, source, occurred_at, recorded_at,
        visibility, payload_json, metadata_json, session_id,
        payload_archived_at, payload_archive_ref, payload_sha256
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const row of events) {
      const result = insertEvent.run(
        row.id,
        row.scope_id,
        row.kind,
        row.source,
        row.occurred_at,
        row.recorded_at,
        row.visibility,
        scalar(row.payload_json, "{}"),
        scalar(row.metadata_json, "{}"),
        sessionIdOf(row),
        scalar(row.payload_archived_at, null),
        scalar(row.payload_archive_ref, null),
        scalar(row.payload_sha256, null),
      );
      if (result.changes === 1) {
        inserted.events += 1;
      }
    }

    const insertFact = db.prepare(
      `INSERT OR IGNORE INTO facts(
        id, scope_id, subject, predicate, value_json, value_text,
        source_event_id, confidence, valid_from, recorded_at, visibility,
        superseded_by, superseded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
    );
    const insertedFacts = new Set();
    for (const row of facts) {
      const result = insertFact.run(
        row.id,
        row.scope_id,
        row.subject,
        row.predicate,
        row.value_json,
        row.value_text,
        row.source_event_id ?? null,
        row.confidence,
        row.valid_from,
        row.recorded_at,
        row.visibility,
      );
      if (result.changes === 1) {
        inserted.facts += 1;
        insertedFacts.add(row.id);
      }
    }

    const setSuperseded = db.prepare(
      `UPDATE facts SET superseded_by = ?, superseded_at = ?
       WHERE id = ? AND superseded_by IS NULL`,
    );
    for (const row of facts) {
      if (insertedFacts.has(row.id) && row.superseded_by) {
        setSuperseded.run(row.superseded_by, row.superseded_at ?? null, row.id);
      }
    }

    const insertLink = db.prepare(
      `INSERT OR IGNORE INTO links(
        id, from_type, from_id, to_type, to_id, relation, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const row of links) {
      const result = insertLink.run(
        row.id,
        row.from_type,
        row.from_id,
        row.to_type,
        row.to_id,
        row.relation,
        row.created_at,
      );
      if (result.changes === 1) {
        inserted.links += 1;
      }
    }

    const insertEpisode = db.prepare(
      `INSERT OR IGNORE INTO episodes(
        id, scope_id, title, summary, started_at, ended_at, recorded_at,
        visibility, session_id, source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const row of episodes) {
      const result = insertEpisode.run(
        row.id,
        row.scope_id,
        row.title,
        row.summary,
        row.started_at,
        row.ended_at,
        row.recorded_at,
        row.visibility,
        row.session_id ?? null,
        row.source ?? "manual",
      );
      if (result.changes === 1) {
        inserted.episodes += 1;
      }
    }

    const insertEpisodeEvent = db.prepare(
      "INSERT OR IGNORE INTO episode_events(episode_id, event_id) VALUES (?, ?)",
    );
    for (const row of episodeEvents) {
      const result = insertEpisodeEvent.run(row.episode_id, row.event_id);
      if (result.changes === 1) {
        inserted.episodeEvents += 1;
      }
    }

    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    if (error instanceof ImportError || error instanceof SchemaVersionError) {
      throw error;
    }
    throw new ImportError("import failed; no rows were written", { cause: error });
  }

  const totalInserted = Object.values(inserted).reduce(
    (sum, count) => sum + count,
    0,
  );
  return { schemaVersion: version, inserted, totalInserted };
}
