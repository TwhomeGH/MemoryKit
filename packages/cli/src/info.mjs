import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  MemoryStore,
  SCHEMA_VERSION,
  STATUS_API_VERSION,
  configFilePath,
} from "@memorykit/core";

const PACKAGE_JSON = new URL("../package.json", import.meta.url);
const BUILD_INFO = new URL("../dist/build-info.json", import.meta.url);
const ENTRY = new URL("../dist/index.mjs", import.meta.url);

function readJson(url) {
  try {
    return JSON.parse(readFileSync(url, "utf8"));
  } catch {
    return null;
  }
}

function readLiveGit(packagePath) {
  try {
    const revision = execFileSync("git", ["-C", packagePath, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const status = execFileSync(
      "git",
      ["-C", packagePath, "status", "--porcelain", "--untracked-files=no"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    return { revision, dirty: status.length > 0 };
  } catch {
    return null;
  }
}

function readDatabaseInfo(path) {
  const info = { path, exists: false, schemaVersion: null, bytes: null };
  if (!existsSync(path)) return info;
  info.exists = true;
  try {
    const store = new MemoryStore({ path, readOnly: true });
    try {
      info.schemaVersion = store.schemaVersion;
    } finally {
      store.close();
    }
  } catch (error) {
    info.error = error instanceof Error ? error.message : String(error);
  }
  try {
    info.bytes = statSync(path).size;
  } catch {
    // 檔案大小只是資訊，讀不到不影響 info。
  }
  return info;
}

/**
 * 收集目前 CLI 的建置與執行環境資訊（不建立 DB、不啟動 daemon）。
 *
 * @param {{ dbPath: string }} input
 */
export function collectInfo({ dbPath }) {
  const pkg = readJson(PACKAGE_JSON) ?? {};
  const build = readJson(BUILD_INFO);
  const packagePath = fileURLToPath(new URL(".", PACKAGE_JSON));
  const liveGit = build === null ? readLiveGit(packagePath) : null;
  const db = readDatabaseInfo(dbPath);
  const warnings = [];
  if (build === null && liveGit === null) {
    warnings.push("build metadata and git revision are both unavailable");
  }
  if (build?.dirty === true) {
    warnings.push("this build was made from a dirty worktree");
  } else if (build === null && liveGit?.dirty === true) {
    warnings.push("current worktree is dirty");
  }
  if (db.exists && db.schemaVersion !== null && db.schemaVersion !== SCHEMA_VERSION) {
    warnings.push(
      `database schema ${db.schemaVersion} differs from code schema ${SCHEMA_VERSION}`,
    );
  }
  if (db.error) {
    warnings.push(`database could not be read: ${db.error}`);
  }

  return {
    name: pkg.name ?? "@memorykit/cli",
    version: build?.version ?? pkg.version ?? "unknown",
    channel: build?.channel ?? "source",
    source: build === null ? "source" : "bundle",
    revision: build?.revision ?? liveGit?.revision ?? null,
    dirty: build?.dirty ?? liveGit?.dirty ?? null,
    builtAt: build?.builtAt ?? null,
    entry: fileURLToPath(build === null ? new URL("../src/index.mjs", import.meta.url) : ENTRY),
    packagePath,
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      execPath: process.execPath,
    },
    protocol: {
      statusApiVersion: STATUS_API_VERSION,
      schemaVersion: SCHEMA_VERSION,
      mcpProtocolVersion: build?.mcpProtocolVersion ?? null,
      mcpSdkVersion: build?.mcpSdkVersion ?? null,
    },
    database: db,
    configPath: configFilePath(),
    warnings,
  };
}

export function formatInfo(info) {
  const lines = [
    `${info.name} ${info.version} (${info.channel})`,
    `source:   ${info.source}`,
    `built:    ${info.builtAt ?? "unknown"}`,
    `revision: ${info.revision ?? "unknown"}${info.dirty ? " (dirty)" : ""}`,
    `entry:    ${info.entry}`,
    `runtime:  node ${info.runtime.node} · ${info.runtime.platform}/${info.runtime.arch}`,
    `protocol: status API ${info.protocol.statusApiVersion} · schema ${info.protocol.schemaVersion}` +
      (info.protocol.mcpProtocolVersion
        ? ` · MCP ${info.protocol.mcpProtocolVersion}`
        : ""),
    `database: ${info.database.path}${info.database.exists ? ` · schema ${info.database.schemaVersion ?? "unknown"}` : " (missing)"}`,
    `config:   ${info.configPath}`,
  ];
  if (info.warnings.length > 0) {
    lines.push("", "warnings:");
    for (const warning of info.warnings) lines.push(`- ${warning}`);
  }
  return `${lines.join("\n")}\n`;
}
