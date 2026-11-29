import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * 把符合條件的 event payload 寫入冷儲存，再從 DB 移除 payload。
 *
 * 先寫入並驗證 `payloads.jsonl` 與 manifest，通過後才呼叫
 * `store.markEventPayloadsArchived()`；event header、session_id 與
 * episode_events 關聯都保留。
 *
 * @param {{
 *   store: import("@memorykit/core").MemoryStore,
 *   outputDir: string,
 *   before: string,
 *   includeUnconsolidated?: boolean,
 *   now?: Date,
 * }} input
 */
export function applyPayloadPrune({
  store,
  outputDir,
  before,
  includeUnconsolidated = false,
  now = new Date(),
}) {
  const plan = store.planPayloadPrune({ before, includeUnconsolidated });
  if (plan.eligibleCount === 0) {
    return { skipped: true, plan: summarizePlan(plan), manifest: null };
  }

  const stamp = now.toISOString().replace(/[-:.]/g, "");
  const directory = resolve(outputDir, `memorykit-payload-archive-${stamp}`);
  mkdirSync(directory, { recursive: true });

  const entries = plan.events.map((event) => {
    const payloadJson = JSON.stringify(event.payload);
    return {
      eventId: event.id,
      scope: event.scope,
      kind: event.kind,
      occurredAt: event.occurredAt,
      sha256: createHash("sha256").update(payloadJson).digest("hex"),
      payload: event.payload,
    };
  });
  const content = `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
  const fileSha256 = createHash("sha256").update(content).digest("hex");

  const dataPath = join(directory, "payloads.jsonl");
  const manifestPath = join(directory, "manifest.json");
  const manifest = {
    createdAt: now.toISOString(),
    before: plan.before,
    includeUnconsolidated,
    file: "payloads.jsonl",
    sha256: fileSha256,
    bytes: Buffer.byteLength(content, "utf8"),
    eventCount: entries.length,
  };

  writeFileSync(dataPath, content, "utf8");
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  verifyPayloadArchive({ dataPath, sha256: fileSha256, eventCount: entries.length });
  store.markEventPayloadsArchived({
    events: entries.map((entry) => ({
      id: entry.eventId,
      sha256: entry.sha256,
    })),
    archiveRef: dataPath,
  });

  return {
    skipped: false,
    directory,
    manifest,
    plan: summarizePlan(plan),
  };
}

/**
 * 從 payload archive 還原 payload；已還原的事件會跳過。
 *
 * @param {{
 *   store: import("@memorykit/core").MemoryStore,
 *   archivePath: string,
 * }} input
 */
export function restorePayloadArchive({ store, archivePath }) {
  const directory = resolve(archivePath);
  const manifestPath = join(directory, "manifest.json");
  const dataPath = join(directory, "payloads.jsonl");

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new Error(`cannot read ${manifestPath}: ${error.message}`, {
      cause: error,
    });
  }

  const content = readFileSync(dataPath, "utf8");
  const actualHash = createHash("sha256").update(content).digest("hex");
  if (actualHash !== manifest.sha256) {
    throw new Error("payload archive verification failed: sha256 mismatch");
  }

  const entries = parseEntries(content);
  if (entries.length !== manifest.eventCount) {
    throw new Error(
      `payload archive verification failed: expected ${manifest.eventCount} events, got ${entries.length}`,
    );
  }
  for (const entry of entries) {
    const payloadJson = JSON.stringify(entry.payload);
    const hash = createHash("sha256").update(payloadJson).digest("hex");
    if (hash !== entry.sha256) {
      throw new Error(
        `payload archive verification failed: ${entry.eventId} sha256 mismatch`,
      );
    }
  }

  const result = store.restoreEventPayloads({
    events: entries.map((entry) => ({
      id: entry.eventId,
      payload: entry.payload,
    })),
  });
  return { directory, ...result };
}

/**
 * @param {ReturnType<typeof applyPayloadPrune>["plan"] | ReturnType<import("@memorykit/core").MemoryStore["planPayloadPrune"]>} plan
 */
export function summarizePlan(plan) {
  return {
    before: plan.before,
    includeUnconsolidated: plan.includeUnconsolidated,
    totalCandidates: plan.totalCandidates,
    eligible: plan.eligibleCount,
    protected: plan.protectedCount,
    bytes: plan.bytes,
  };
}

/**
 * @param {{ dataPath: string, sha256: string, eventCount: number }} input
 */
function verifyPayloadArchive({ dataPath, sha256, eventCount }) {
  const content = readFileSync(dataPath, "utf8");
  const actualHash = createHash("sha256").update(content).digest("hex");
  if (actualHash !== sha256) {
    throw new Error("payload archive verification failed: sha256 mismatch");
  }
  const entries = parseEntries(content);
  if (entries.length !== eventCount) {
    throw new Error(
      `payload archive verification failed: expected ${eventCount} events, got ${entries.length}`,
    );
  }
}

/** @param {string} content */
function parseEntries(content) {
  return content
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line, index) => {
      try {
        return JSON.parse(line);
      } catch (error) {
        throw new Error(`payload archive line ${index + 1} is invalid JSON`, {
          cause: error,
        });
      }
    });
}
