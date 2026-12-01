/**
 * `memorykit doctor`：唯讀檢查 MemoryKit 與 host 的接線狀態。
 *
 * 不修改任何設定、不建立缺漏的資料庫。輸出可給人或 `--json` 給程式，
 * 有 `fail` 時 CLI exit code 為 1。
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, dirname, join, normalize } from "node:path";

import { findProjectRoot, MemoryStore, readHostLogs, readServiceState, resolveScope, SCHEMA_VERSION } from "@memorykit/core";
import { readLogEntries } from "@memorykit/daemon";

function check(checks, id, status, message, hint) {
  checks.push({ id, status, message, ...(hint ? { hint } : {}) });
}

function newestMtime(directory) {
  let newest = 0;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const child = join(directory, entry.name);
    newest = Math.max(
      newest,
      entry.isDirectory()
        ? newestMtime(child)
        : statSync(child).mtimeMs,
    );
  }
  return newest;
}

function readText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** 取出 TOML 的單一 section；到下一個 table header 為止。 */
function tomlSection(text, name) {
  const header = `[${name}]`;
  const index = text.indexOf(header);
  if (index < 0) {
    return null;
  }
  const rest = text.slice(index + header.length);
  const next = rest.search(/\n\s*\[/);
  return next < 0 ? rest : rest.slice(0, next);
}

function normalizePath(path) {
  const normalized = normalize(path).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function samePath(a, b) {
  return normalizePath(a) === normalizePath(b);
}

function quotedPaths(text) {
  return [...text.matchAll(/['"]([^'"]+\.(?:exe|mjs|cmd))['"]/gi)].map(
    (match) => match[1],
  );
}

function checkCodex({ checks, codexHome, dbPath }) {
  const configPath = join(codexHome, "config.toml");
  const config = readText(configPath);
  if (config === null) {
    check(checks, "codex.config", "warn", `not found: ${configPath}`);
  } else {
    const mcp = tomlSection(config, "mcp_servers.memorykit");
    if (mcp === null) {
      check(checks, "codex.mcp", "warn", "memorykit MCP entry not found");
    } else {
      check(checks, "codex.mcp", "ok", "memorykit MCP entry found");
      for (const path of quotedPaths(mcp)) {
        if (isAbsolute(path) && !existsSync(path)) {
          check(checks, "codex.mcp.path", "warn", `referenced path missing: ${path}`);
        }
      }
    }

    const env = tomlSection(config, "mcp_servers.memorykit.env");
    if (env?.includes("MEMORYKIT_PROJECT")) {
      check(
        checks,
        "codex.scope",
        "warn",
        "MEMORYKIT_PROJECT is pinned in the MCP env",
        "Remove it so scope follows the session repo root.",
      );
    } else {
      check(checks, "codex.scope", "ok", "no pinned MEMORYKIT_PROJECT");
    }

    const configuredDb = /MEMORYKIT_DB\s*=\s*['"]([^'"]+)['"]/.exec(env ?? "")?.[1];
    if (configuredDb && !samePath(configuredDb, dbPath)) {
      check(
        checks,
        "codex.db",
        "warn",
        `Codex MCP DB differs: ${configuredDb}`,
        `doctor is checking ${dbPath}.`,
      );
    } else if (configuredDb) {
      check(checks, "codex.db", "ok", "Codex MCP DB matches");
    }
  }

  const overridePath = join(codexHome, "AGENTS.override.md");
  const globalPath = join(codexHome, "AGENTS.md");
  const instructionPath = existsSync(overridePath)
    ? overridePath
    : existsSync(globalPath)
      ? globalPath
      : null;
  if (!instructionPath) {
    check(
      checks,
      "codex.instructions",
      "warn",
      "global AGENTS.md not found",
      "Add a MemoryKit section so session_end is called in every project.",
    );
  } else {
    const text = readText(instructionPath) ?? "";
    const complete =
      text.includes("MemoryKit") && text.includes("memory_session_end");
    check(
      checks,
      "codex.instructions",
      complete ? "ok" : "warn",
      complete
        ? `global instructions: ${instructionPath}`
        : `MemoryKit guidance missing or incomplete: ${instructionPath}`,
      complete
        ? undefined
        : "Mention memory_session_end and the no-secrets rule.",
    );
  }

  const hooksPath = join(codexHome, "hooks.json");
  const hooksText = readText(hooksPath);
  if (hooksText === null) {
    check(checks, "codex.hooks", "warn", `not found: ${hooksPath}`);
    return;
  }

  let hooks;
  try {
    hooks = JSON.parse(hooksText);
  } catch (error) {
    check(checks, "codex.hooks", "fail", `invalid JSON: ${hooksPath}`, error.message);
    return;
  }

  for (const event of ["SessionStart", "Stop", "SessionEnd"]) {
    const groups = hooks.hooks?.[event];
    const handlers = Array.isArray(groups)
      ? groups.flatMap((group) => (Array.isArray(group.hooks) ? group.hooks : []))
      : [];
    const marker = event === "SessionStart" ? "codex-session-start" : "codex-hook";
    const handler = handlers.find(
      (entry) =>
        typeof entry.command === "string" && entry.command.includes(marker),
    );
    if (!handler) {
      check(checks, `codex.hook.${event}`, "warn", `no MemoryKit ${event} handler`);
      continue;
    }
    const wrapper = /([A-Za-z]:\\[^"]+\.cmd)/.exec(handler.command)?.[1];
    if (wrapper && !existsSync(wrapper)) {
      check(checks, `codex.hook.${event}`, "warn", `wrapper missing: ${wrapper}`);
    } else {
      check(checks, `codex.hook.${event}`, "ok", "handler present");
    }
  }

  check(
    checks,
    "codex.hookTrust",
    "info",
    "hook trust is hash-based; run /hooks if Codex reports untrusted hooks",
  );
}

function checkOpencode({ checks, configPath }) {
  const config = readText(configPath);
  if (config === null) {
    check(checks, "opencode.config", "warn", `not found: ${configPath}`);
    return;
  }

  if (config.includes('"memorykit"')) {
    check(checks, "opencode.mcp", "ok", "memorykit MCP entry found");
  } else {
    check(checks, "opencode.mcp", "warn", "memorykit MCP entry not found");
  }

  if (config.includes("MEMORYKIT_PROJECT")) {
    check(
      checks,
      "opencode.scope",
      "warn",
      "MEMORYKIT_PROJECT appears in the OpenCode config",
      "Remove it so scope follows the session repo root.",
    );
  } else {
    check(checks, "opencode.scope", "ok", "no pinned MEMORYKIT_PROJECT");
  }

  const globalAgents = join(dirname(configPath), "AGENTS.md");
  const instructions = readText(globalAgents);
  if (instructions === null) {
    check(
      checks,
      "opencode.instructions",
      "warn",
      `global AGENTS.md not found: ${globalAgents}`,
      "Add a MemoryKit section so session_end is called in every project.",
    );
  } else {
    const complete =
      instructions.includes("MemoryKit") &&
      instructions.includes("memory_session_end");
    check(
      checks,
      "opencode.instructions",
      complete ? "ok" : "warn",
      complete
        ? `global instructions: ${globalAgents}`
        : `MemoryKit guidance missing or incomplete: ${globalAgents}`,
      complete
        ? undefined
        : "Mention memory_session_end and the no-secrets rule.",
    );
  }

  const pluginPath = /"package"\s*:\s*"([^"]*opencode-plugin[^"]*)"/.exec(config)?.[1];
  if (!pluginPath) {
    check(checks, "opencode.plugin", "warn", "MemoryKit plugin entry not found");
  } else if (!existsSync(pluginPath)) {
    check(checks, "opencode.plugin", "warn", `plugin path missing: ${pluginPath}`);
  } else {
    check(checks, "opencode.plugin", "ok", "plugin path exists");
    const pluginPackagePath = join(pluginPath, "package.json");
    let pluginPackage = null;
    try {
      pluginPackage = JSON.parse(readFileSync(pluginPackagePath, "utf8"));
    } catch (error) {
      check(
        checks,
        "opencode.plugin.package",
        "warn",
        `cannot read ${pluginPackagePath}`,
        error.message,
      );
    }
    const entry = pluginPackage?.exports?.["."];
    if (typeof entry !== "string") {
      check(
        checks,
        "opencode.plugin.entry",
        "warn",
        "plugin exports are missing",
        "Run npm run build:plugin.",
      );
    } else {
      const entryPath = normalize(join(pluginPath, entry));
      if (!existsSync(entryPath)) {
        check(
          checks,
          "opencode.plugin.entry",
          "fail",
          `plugin entry missing: ${entryPath}`,
          "Run npm run build:plugin.",
        );
      } else {
        check(checks, "opencode.plugin.entry", "ok", `plugin entry: ${entryPath}`);
        const bundle = readFileSync(entryPath, "utf8");
        const hasRuntimeCore = /from\s+["']@memorykit\/core["']/.test(bundle);
        if (entryPath === normalize(join(pluginPath, "dist", "index.js"))) {
          check(
            checks,
            "opencode.plugin.bundle",
            hasRuntimeCore ? "warn" : "ok",
            hasRuntimeCore
              ? "plugin bundle still imports @memorykit/core at runtime"
              : "plugin bundle is self-contained",
            hasRuntimeCore ? "Run npm run build:plugin." : undefined,
          );
          if (!hasRuntimeCore && existsSync(join(pluginPath, "src"))) {
            const sourceMtime = newestMtime(join(pluginPath, "src"));
            const distMtime = statSync(entryPath).mtimeMs;
            if (distMtime + 1000 < sourceMtime) {
              check(
                checks,
                "opencode.plugin.bundle",
                "warn",
                "plugin bundle is older than source",
                "Run npm run build:plugin.",
              );
            }
          }
        } else {
          check(
            checks,
            "opencode.plugin.bundle",
            "warn",
            "plugin entry points to source, not dist/index.js",
            "Run npm run build:plugin and point exports at dist/index.js.",
          );
        }
      }
    }
  }
}

/**
 * @param {{
 *   dbPath: string,
 *   scope?: string | null,
 *   cwd?: string,
 *   env?: Record<string, string | undefined>,
 *   codexHome?: string,
 *   opencodeConfig?: string,
 *   now?: Date | string,
 *   timeZone?: string,
 * }} input
 */
export function runDoctor({
  dbPath,
  scope = null,
  cwd = process.cwd(),
  env = process.env,
  codexHome = join(homedir(), ".codex"),
  opencodeConfig = join(homedir(), ".config", "opencode", "opencode.jsonc"),
  now = new Date(),
  timeZone,
} = {}) {
  const checks = [];
  const derivedScope = resolveScope({ env: {}, directory: cwd });
  const effectiveScope = resolveScope({ scope, env, directory: cwd });
  const repoRoot = findProjectRoot(cwd);
  const pinned =
    typeof env.MEMORYKIT_PROJECT === "string"
      ? resolveScope({ scope: env.MEMORYKIT_PROJECT, env: {}, directory: cwd })
      : "";

  if (pinned) {
    check(
      checks,
      "scope.override",
      pinned === derivedScope ? "ok" : "warn",
      `MEMORYKIT_PROJECT=${pinned}`,
      pinned === derivedScope
        ? undefined
        : `Derived scope is ${derivedScope}; this override pins every project.`,
    );
  } else {
    check(checks, "scope.override", "ok", "no scope override");
  }
  check(checks, "scope.resolved", "info", `scope ${effectiveScope} (repo ${repoRoot})`);

  const service = readServiceState(dbPath);
  check(
    checks,
    "service.state",
    service?.paused === true ? "warn" : "ok",
    service?.paused === true
      ? `service paused: ${service.reason ?? "no reason"}`
      : "service not paused",
    service?.paused === true
      ? "Run memorykit service start when you want writes again."
      : undefined,
  );

  const recentErrors = [
    ...readLogEntries(dbPath, { errorsOnly: true, limit: 200 }),
    ...readHostLogs(dbPath, { errorsOnly: true, limit: 200 }),
  ].filter((entry) => Date.parse(entry.ts) >= Date.now() - 86_400_000);
  check(
    checks,
    "logs.errors",
    recentErrors.length === 0 ? "ok" : "warn",
    `${recentErrors.length} daemon/host errors in the last 24h`,
    recentErrors.length === 0
      ? undefined
      : "Run memorykit logs --errors to inspect.",
  );

  if (!existsSync(dbPath)) {
    check(
      checks,
      "db.exists",
      "fail",
      `database not found: ${dbPath}`,
      "Run a MemoryKit write once, or point --db at an existing database.",
    );
    return {
      ok: false,
      db: dbPath,
      cwd,
      repoRoot,
      derivedScope,
      scope: effectiveScope,
      checks,
    };
  }

  let store;
  try {
    store = new MemoryStore({ path: dbPath });
  } catch (error) {
    check(checks, "db.open", "fail", `cannot open database: ${dbPath}`, error.message);
    return {
      ok: false,
      db: dbPath,
      cwd,
      repoRoot,
      derivedScope,
      scope: effectiveScope,
      checks,
    };
  }

  try {
    check(
      checks,
      "db.schema",
      store.schemaVersion === SCHEMA_VERSION ? "ok" : "warn",
      `schema ${store.schemaVersion} (supported ${SCHEMA_VERSION})`,
    );

    const size = statSync(dbPath).size;
    check(
      checks,
      "db.size",
      size > 500 * 1024 * 1024 ? "warn" : "ok",
      `${(size / 1024 / 1024).toFixed(2)} MB, ${store.stats().events} events`,
      size > 500 * 1024 * 1024
        ? "Consider exporting and pruning old events."
        : undefined,
    );

    const archive = store.getArchiveInfo();
    if (!archive) {
      check(
        checks,
        "archive.age",
        "warn",
        "no archive recorded",
        "Run memorykit archive --output <dir>.",
      );
    } else {
      const days = (Date.now() - Date.parse(archive.at)) / 86_400_000;
      const stale = !Number.isFinite(days) || days > 30;
      check(
        checks,
        "archive.age",
        stale ? "warn" : "ok",
        Number.isFinite(days)
          ? `${days.toFixed(1)} days ago: ${archive.path ?? "unknown"}`
          : `unreadable timestamp: ${archive.at}`,
        stale ? "Run memorykit archive --output <dir>." : undefined,
      );
    }

    const row = store.listScopes().find((entry) => entry.id === effectiveScope);
    if (!row) {
      check(
        checks,
        "scope.data",
        "warn",
        `scope ${effectiveScope} does not exist yet`,
        "First write will create it; resume injection is empty until then.",
      );
    } else {
      check(
        checks,
        "scope.data",
        "ok",
        `${row.facts} facts, ${row.episodes} episodes, ${row.events} events`,
      );
    }

    const resume = store.renderResume({
      scope: effectiveScope,
      now,
      timeZone,
      omitIfEmpty: true,
    });
    if (resume === "") {
      check(checks, "resume.size", "warn", "resume is empty; nothing will be injected");
    } else {
      const tokens = Math.ceil(resume.length / 4);
      check(
        checks,
        "resume.size",
        resume.length > 4000 ? "warn" : "ok",
        `${resume.length} chars (~${tokens} tokens)`,
        resume.length > 4000 ? "Consider lowering fact/episode limits." : undefined,
      );
    }
  } finally {
    store.close();
  }

  checkCodex({ checks, codexHome, dbPath });
  checkOpencode({ checks, configPath: opencodeConfig });

  return {
    ok: !checks.some((entry) => entry.status === "fail"),
    db: dbPath,
    cwd,
    repoRoot,
    derivedScope,
    scope: effectiveScope,
    checks,
  };
}

/** @param {ReturnType<typeof runDoctor>} report */
export function formatDoctor(report) {
  const lines = [
    "MemoryKit doctor",
    "",
    `DB:    ${report.db}`,
    `Scope: ${report.scope} (repo ${report.repoRoot})`,
    "",
  ];
  for (const entry of report.checks) {
    lines.push(`[${entry.status}] ${entry.id}: ${entry.message}`);
    if (entry.hint) {
      lines.push(`       ${entry.hint}`);
    }
  }
  const counts = { ok: 0, warn: 0, fail: 0, info: 0 };
  for (const entry of report.checks) {
    counts[entry.status] += 1;
  }
  lines.push(
    "",
    `Result: ${counts.ok} ok, ${counts.warn} warn, ${counts.fail} fail, ${counts.info} info`,
  );
  return `${lines.join("\n")}\n`;
}
