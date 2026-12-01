import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

import { readHostLogs } from "@memorykit/core";
import { createSpool, readLogEntries } from "@memorykit/daemon";

import { runDoctor } from "./doctor.mjs";
import { collectStatus } from "./observe.mjs";
import { collectInfo } from "./info.mjs";

const REPORT_VERSION = 1;

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function safeSpoolEntries(spool) {
  return spool.list().map((entry) => ({
    file: entry.file,
    line: entry.line,
    opId: entry.opId ?? null,
    op: entry.op ?? null,
    scope: entry.payload?.scope ?? null,
    createdAt: entry.createdAt ?? null,
    invalid: entry.invalid === true,
  }));
}

/**
 * 產生可附在 bug report 的本機診斷包。
 *
 * 不收集 event／fact payload、transcript 或 token。
 *
 * @param {{
 *   dbPath: string,
 *   scope: string,
 *   output?: string,
 *   force?: boolean,
 * }} input
 */
export async function runReport({ dbPath, scope, output, force = false }) {
  const directory = output
    ? resolve(output)
    : join(dirname(resolve(dbPath)), "reports", `memorykit-report-${stamp()}`);

  if (existsSync(directory) && !force) {
    throw new Error(`report directory already exists: ${directory} (use --force)`);
  }
  if (existsSync(directory) && force) {
    rmSync(directory, { recursive: true, force: true });
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });

  const files = {};

  const info = collectInfo({ dbPath });
  writeJson(join(directory, "info.json"), info);
  files.info = "info.json";

  let status;
  try {
    status = await collectStatus({ dbPath, scope });
  } catch (error) {
    status = { error: error.message };
  }
  writeJson(join(directory, "status.json"), status);
  files.status = "status.json";

  let doctor;
  try {
    doctor = runDoctor({
      dbPath,
      scope,
      cwd: process.cwd(),
      env: process.env,
    });
  } catch (error) {
    doctor = { error: error.message };
  }
  writeJson(join(directory, "doctor.json"), doctor);
  files.doctor = "doctor.json";

  const logs = [
    ...readLogEntries(dbPath, {
      limit: 200,
      levels: ["warn", "error", "fatal"],
    }),
    ...readHostLogs(dbPath, {
      limit: 200,
      levels: ["warn", "error", "fatal"],
    }),
  ]
    .sort((a, b) => String(b.ts).localeCompare(String(a.ts)))
    .slice(0, 200);
  writeFileSync(
    join(directory, "logs.jsonl"),
    logs.map((entry) => JSON.stringify(entry)).join("\n") +
      (logs.length > 0 ? "\n" : ""),
    { encoding: "utf8", mode: 0o600 },
  );
  files.logs = "logs.jsonl";

  const spool = createSpool(dbPath);
  let spoolInfo;
  try {
    spoolInfo = {
      stats: spool.stats(),
      entries: safeSpoolEntries(spool),
    };
  } catch (error) {
    spoolInfo = { error: error.message };
  }
  writeJson(join(directory, "spool.json"), spoolInfo);
  files.spool = "spool.json";

  const whitelist = [
    "MEMORYKIT_DB",
    "MEMORYKIT_PROJECT",
    "MEMORYKIT_DAEMON",
    "MEMORYKIT_DAEMON_AUTOSTART",
    "MEMORYKIT_ACCEPT_SPOOLED",
    "MEMORYKIT_SPOOL_LIMIT_MB",
  ];
  const config = {
    db: dbPath,
    cwd: process.cwd(),
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    scope,
    env: Object.fromEntries(
      whitelist
        .filter((key) => process.env[key] !== undefined)
        .map((key) => [key, process.env[key]]),
    ),
  };
  writeJson(join(directory, "config.redacted.json"), config);
  files.config = "config.redacted.json";

  const manifest = {
    reportVersion: REPORT_VERSION,
    generatedAt: new Date().toISOString(),
    db: dbPath,
    scope,
    build: {
      version: info.version,
      channel: info.channel,
      revision: info.revision,
      dirty: info.dirty,
      builtAt: info.builtAt,
    },
    files: Object.fromEntries(
      Object.entries(files).map(([key, name]) => [
        key,
        { name, sha256: sha256(join(directory, name)) },
      ]),
    ),
  };
  writeJson(join(directory, "manifest.json"), manifest);
  files.manifest = "manifest.json";

  return { output: directory, files };
}
