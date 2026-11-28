#!/usr/bin/env node
/**
 * memorykit — MemoryKit 的本機 CLI。
 *
 * 目前提供 `resume` 與 `status`：讓 host hook 不必自己組合 core API，
 * 也讓使用者可以直接檢查同一個 SQLite。
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { MemoryStore, resolveScope } from "@memorykit/core";

import { codexHookScope, recordCodexEvent } from "./hooks.mjs";

const USAGE = `memorykit <command> [options]

Commands:
  resume   Print a compact session-start context (facts + today's journal)
  status   Print DB path, scope, schema version and table counts
  codex-session-start  Codex SessionStart hook: record event + print resume
  codex-hook           Codex Stop/SessionEnd hook: record event only

Options:
  --scope <id>        MemoryKit scope (default: project:<cwd name>)
  --db <path>         SQLite path (default: MEMORYKIT_DB or ~/.memorykit/memory.db)
  --time-zone <tz>    IANA time zone for today's journal (default: host time zone)
  --facts <n>         Max facts in resume (default: 10)
  --episodes <n>      Max episodes in resume (default: 3)
  --best-effort       Exit 0 on errors (for host hooks; diagnostics go to stderr)
  --omit-if-empty    Print nothing when the scope has no facts or episodes (for host hooks)
  -h, --help          Show this help
`;

function defaultScope() {
  return resolveScope({ env: process.env, directory: process.cwd() });
}

function dbPath(value) {
  return value || process.env.MEMORYKIT_DB || join(homedir(), ".memorykit", "memory.db");
}

/**
 * @param {string[]} args
 * @returns {Record<string, string | boolean>}
 */
function parseOptions(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "-h" || arg === "--help") {
      options.help = true;
      continue;
    }
    if (arg === "--best-effort") {
      options["best-effort"] = true;
      continue;
    }
    if (arg === "--omit-if-empty") {
      options["omit-if-empty"] = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      throw new Error(`unexpected argument: ${arg}`);
    }
    const [name, inline] = arg.slice(2).split("=", 2);
    if (!name) {
      throw new Error(`invalid option: ${arg}`);
    }
    if (inline === undefined) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`missing value for --${name}`);
      }
      options[name] = value;
      index += 1;
    } else {
      options[name] = inline;
    }
  }
  return options;
}

/**
 * @param {unknown} value
 * @param {string} flag
 * @param {number} fallback
 * @returns {number}
 */
function integerOption(value, flag, fallback) {
  if (value === undefined) {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
    throw new Error(`--${flag} must be an integer between 1 and 100`);
  }
  return parsed;
}

/** @param {unknown} error */
function fail(error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`memorykit: ${message}\n`);
  process.exitCode = 1;
}

/** 從 stdin 讀 Codex lifecycle hook 的 JSON payload。 */
function readHookPayload() {
  let raw = "";
  try {
    raw = readFileSync(0, "utf8");
  } catch {
    raw = "";
  }
  const parsed = raw.trim() === "" ? {} : JSON.parse(raw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("hook payload must be a JSON object");
  }
  return parsed;
}

const [command = "resume", ...rest] = process.argv.slice(2);

let options;
try {
  options = parseOptions(rest);
} catch (error) {
  fail(error);
  process.stderr.write(`Run "memorykit help" for usage.\n`);
  process.exit(1);
}

if (command === "help" || options.help) {
  process.stdout.write(USAGE);
  process.exit(0);
}

const db = dbPath(options.db);
const scope = options.scope || defaultScope();

let store;
const isHook = command === "codex-hook" || command === "codex-session-start";
try {
  store = new MemoryStore({ path: db });
  if (isHook) {
    const payload = readHookPayload();
    const hookScope = codexHookScope(payload);
    const event = recordCodexEvent(store, payload, { scope: hookScope });
    if (event === null) {
      process.stderr.write(
        `[memorykit-hook] ignored: ${payload.hook_event_name ?? "unknown"}\n`,
      );
    }
    if (command === "codex-session-start") {
      process.stdout.write(
        store.renderResume({
          scope: hookScope,
          timeZone: options["time-zone"],
          factLimit: integerOption(options.facts, "facts", 10),
          episodeLimit: integerOption(options.episodes, "episodes", 3),
          omitIfEmpty: true,
        }),
      );
    }
  } else if (command === "resume") {
    process.stdout.write(
      store.renderResume({
        scope,
        timeZone: options["time-zone"],
        factLimit: integerOption(options.facts, "facts", 10),
        episodeLimit: integerOption(options.episodes, "episodes", 3),
        omitIfEmpty: options["omit-if-empty"] === true,
      }),
    );
  } else if (command === "status") {
    const scopes = store.listScopes();
    process.stdout.write(
      `${JSON.stringify(
        {
          db,
          projectScope: scope,
          scopeExists: scopes.some((entry) => entry.id === scope),
          schemaVersion: store.schemaVersion,
          stats: store.stats(),
          scopes,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    throw new Error(`unknown command: ${command}`);
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  if (isHook || options["best-effort"] === true) {
    // host hook 不應因記憶損壞而阻斷 session；錯誤留在 stderr 供診斷。
    process.stderr.write(`memorykit: ${message}\n`);
  } else {
    fail(error);
  }
} finally {
  store?.close();
}
