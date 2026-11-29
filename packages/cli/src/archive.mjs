import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * 匯出完整記憶體快照到輸出目錄下的時間戳子目錄。
 *
 * 產物為 `memory.json` 與 `manifest.json`；manifest 記錄筆數與 SHA-256。
 * 寫入後會重新讀取並比對 hash 與筆數，通過才回傳。
 * 這個函式不刪除任何資料，只記錄最近一次 archive 的時間與路徑。
 *
 * @param {{
 *   store: import("@memorykit/core").MemoryStore,
 *   dbPath: string,
 *   outputDir: string,
 *   now?: Date,
 * }} input
 * @returns {{
 *   directory: string,
 *   dataPath: string,
 *   manifestPath: string,
 *   manifest: Record<string, unknown>,
 * }}
 */
export function createArchive({ store, dbPath, outputDir, now = new Date() }) {
  const data = store.exportJson();
  const json = `${JSON.stringify(data, null, 2)}\n`;
  const sha256 = createHash("sha256").update(json).digest("hex");
  const counts = {
    scopes: data.scopes.length,
    events: data.events.length,
    facts: data.facts.length,
    links: data.links.length,
    episodes: data.episodes.length,
    episodeEvents: data.episodeEvents.length,
  };

  const stamp = now.toISOString().replace(/[-:.]/g, "");
  const directory = resolve(outputDir, `memorykit-archive-${stamp}`);
  mkdirSync(directory, { recursive: true });

  const dataPath = join(directory, "memory.json");
  const manifestPath = join(directory, "manifest.json");
  const manifest = {
    createdAt: now.toISOString(),
    db: resolve(dbPath),
    schemaVersion: data.schemaVersion,
    file: "memory.json",
    sha256,
    bytes: Buffer.byteLength(json, "utf8"),
    counts,
  };

  writeFileSync(dataPath, json, "utf8");
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  verifyArchive({ dataPath, sha256, counts });
  store.recordArchive({ at: manifest.createdAt, path: directory, hash: sha256 });

  return { directory, dataPath, manifestPath, manifest };
}

/**
 * 重新讀取 archive 並比對 hash 與每張表的筆數；不一致時丟出錯誤。
 *
 * @param {{
 *   dataPath: string,
 *   sha256: string,
 *   counts: Record<string, number>,
 * }} input
 */
function verifyArchive({ dataPath, sha256, counts }) {
  const written = readFileSync(dataPath, "utf8");
  const actualHash = createHash("sha256").update(written).digest("hex");
  if (actualHash !== sha256) {
    throw new Error("archive verification failed: sha256 mismatch");
  }

  const parsed = JSON.parse(written);
  for (const [key, expected] of Object.entries(counts)) {
    const actual = Array.isArray(parsed[key]) ? parsed[key].length : -1;
    if (actual !== expected) {
      throw new Error(
        `archive verification failed: ${key} expected ${expected}, got ${actual}`,
      );
    }
  }
}
