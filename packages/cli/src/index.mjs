#!/usr/bin/env node
/**
 * memorykit — MemoryKit 的本機 CLI。
 *
 * 目前提供 `resume` 與 `status`：讓 host hook 不必自己組合 core API，
 * 也讓使用者可以直接檢查同一個 SQLite。
 */

import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import {
  MemoryStore,
  configFilePath,
  createHostLogger,
  isServicePaused,
  readMemoryKitConfig,
  resolveDashboardConfig,
  resolveDbPath,
  resolveScope,
  writeMemoryKitConfig,
} from "@memorykit/core";

import { ensureDaemon, connectDaemon } from "@memorykit/daemon";

import { codexHookScope, recordCodexEvent, recordOpencodeTurn } from "./hooks.mjs";
import { createArchive } from "./archive.mjs";
import { applyPayloadPrune, restorePayloadArchive, summarizePlan } from "./prune.mjs";
import { formatDoctor, runDoctor } from "./doctor.mjs";
import { formatService, runServiceCommand } from "./service.mjs";
import { formatDashboardResult, runDashboardCommand } from "./dashboard.mjs";
import { formatSpool, runSpoolCommand } from "./spool.mjs";
import { runLogsCommand } from "./logs.mjs";
import { runReport } from "./report.mjs";
import {
  formatAppliedOpsPrune,
  runAppliedOpsPrune,
} from "./applied-ops.mjs";
import { collectStatus, formatStatusSnapshot, watchStatus } from "./observe.mjs";
import { runTail } from "./tail.mjs";
import { collectInfo, formatInfo } from "./info.mjs";
import { openBrowser, startInspectServer } from "./inspect.mjs";

const USAGE = `memorykit <command> [options]

Commands:
  info     Print build revision, protocol versions and runtime details
  inspect  Open a read-only viewer for a report directory or JSONL logs
  resume   Print a compact session-start context (facts + today's journal)
  status   Print DB path, scope, schema version and table counts
  tail     Poll recent events (or daemon tasks) for a scope
  export   Write the full database as JSON (--output <file>, default stdout)
  archive  Write a verified snapshot + manifest to a directory (--output <dir>)
  import   Merge an exported JSON file into the database
  doctor   Check DB, scope, MCP and hook wiring (read-only)
  config   Show or set persistent DB/dashboard settings
  service  Start, stop, restart or inspect the daemon + pause flag
  dashboard  Pair a device, list/revoke devices, or show auth audit
  spool    List or replay daemon spool entries
  logs     Show recent daemon and host logs (--errors for errors)
  report   Write a redacted diagnostic bundle for bug reports
  applied-ops  Prune applied_ops records (dry-run by default)
  audit    Report cross-scope keys, links and gaps (read-only)
  consolidate  Build (and optionally write) an episode from a session's events
  episode   Merge, append to, or repair episode windows (dry-run by default)
  digest   Build a thematic project digest (read-only)
  rollup   Print a project digest from recent episodes (read-only)
  related  Show related objects for a fact, episode or event (read-only)
  scope-alias  Add, list or remove scope aliases
  prune    Offload old event payloads to a cold archive (dry-run by default)
  restore-payloads  Restore payloads from a prune archive
  codex-session-start  Codex SessionStart hook: record event + print resume
  codex-hook           Codex Stop/SessionEnd hook: record event + auto journal
  opencode-hook        OpenCode idle hook: record turn + auto journal

Options:
  --scope <id>        MemoryKit scope (default: project:<repo name>)
  --db <path>         SQLite path (default: MEMORYKIT_DB, config.json, then ~/.memorykit/memory.db)
  --time-zone <tz>    IANA time zone for today's journal (default: host time zone)
  --facts <n>         Max facts in resume (default: 10)
  --episodes <n>      Max episodes in resume (default: 3)
  --days <n>          Lookback window for digest/rollup (default: 90 / 30)
  --max-themes <n>    Max themes in digest (default: 10)
  --limit <n>         Max episodes in rollup, or results in related (default: 20)
  --type <kind>       Object type for related: fact, episode or event
  --id <id>           Object id for related
  --alias <id>        Alias ID for scope-alias
  --list              List scope aliases
  --remove            Remove the scope alias
  --rollup-days <n>   Append a recent-project section to resume (default: off)
  --no-facts          Exclude current facts from rollup
  --output <path>     File for export, directory for archive
  --log-limit <n>     Max log entries in report (default: 1000)
  --port <n>          Port for inspect viewer (default: 19324; 0 = random)
  --host <addr>       Bind address for inspect viewer (default: 127.0.0.1)
  --no-browser        Do not open the inspect viewer in a browser
  --before <iso>      Cutoff timestamp for prune (required)
  --apply             Actually offload payloads (prune) or delete applied_ops
  --include-unconsolidated  Include events without an episode link
  --archive <dir>     Payload archive directory for restore-payloads
  --json              Machine-readable output for doctor
  --watch             Keep printing status until interrupted
  --interval <ms>     Poll interval for status --watch / tail (default: 2000 / 1000)
  --count <n>         Number of snapshots/ticks before exiting (for scripts)
  --tasks             Include daemon pending tasks in tail
  --kind <kind>       Filter tail events by kind
  --reason <text>     Reason recorded by service stop/restart
  --label <text>      Device label for dashboard pair
  --replace <id>      Replace an existing dashboard device after pairing
  --ttl-minutes <n>   Pairing code TTL for dashboard pair (default: 10)
  --limit <n>         Max dashboard audit entries (default: 50)
  --session <id>      Session id for consolidate
  --write             Write the consolidated episode
  --into <id>         Target episode id (or unique prefix) for episode merge
  --from <ids>        Comma-separated source episode ids (or unique prefixes)
  --summary <text>    Summary text to append to an episode
  --event <ids>       Comma-separated event ids to link when appending
  --started-at <iso>  Optional window start for episode append
  --ended-at <iso>    Optional window end for episode append
  --dry-run           Preview episode merge/append/repair; default when --apply is omitted
  --force             Override consolidate overlap or prune minimum age
  --title <text>      Title override for consolidate --write
  --best-effort       Exit 0 on errors (for host hooks; diagnostics go to stderr)
  --errors            Show only error and fatal logs
  --source <name>     Log source for logs: all, daemon or host
  --omit-if-empty    Print nothing when the scope has no facts or episodes (for host hooks)
  -h, --help          Show this help
`;

function defaultScope() {
  return resolveScope({ env: process.env, directory: process.cwd() });
}

function dbPath(value) {
  return resolveDbPath({ explicit: value || null, env: process.env });
}

function isHookCommand(value) {
  return (
    value === "codex-hook" ||
    value === "codex-session-start" ||
    value === "opencode-hook"
  );
}

/** @param {string} level @param {string} code @param {string} message @param {Record<string, unknown>} [fields] */
function hookLog(level, code, message, fields = {}) {
  try {
    const logger = createHostLogger({
      dbPath: db,
      component: `memorykit-${command}`,
    });
    logger[level]?.(code, message, fields);
  } catch {
    // host 日誌失敗不影響 hook。
  }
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
    if (arg === "--json") {
      options.json = true;
      continue;
    }
    if (arg === "--list") {
      options.list = true;
      continue;
    }
    if (arg === "--remove") {
      options.remove = true;
      continue;
    }
    if (arg === "--watch") {
      options.watch = true;
      continue;
    }
    if (arg === "--tasks") {
      options.tasks = true;
      continue;
    }
    if (arg === "--no-browser") {
      options["no-browser"] = true;
      continue;
    }
    if (arg === "--errors") {
      options.errors = true;
      continue;
    }
    if (arg === "--source") {
      options.source = args[++index];
      continue;
    }
    if (arg === "--write") {
      options.write = true;
      continue;
    }
    if (arg === "--force") {
      options.force = true;
      continue;
    }
    if (arg === "--no-facts") {
      options["no-facts"] = true;
      continue;
    }
    if (arg === "--apply") {
      options.apply = true;
      continue;
    }
    if (arg === "--dry-run") {
      options["dry-run"] = true;
      continue;
    }
    if (arg === "--include-unconsolidated") {
      options["include-unconsolidated"] = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      options._ ??= [];
      options._.push(arg);
      continue;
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
 * @param {number} [max]
 * @returns {number}
 */
function integerOption(value, flag, fallback, max = 100) {
  if (value === undefined) {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`--${flag} must be an integer between 1 and ${max}`);
  }
  return parsed;
}

/** @param {ReturnType<import("@memorykit/core").MemoryStore["auditMemory"]> & { db: { path: string, bytes: number } }} report */
function formatAudit(report) {
  const lines = [
    "# MemoryKit audit",
    "",
    `DB: ${report.db.path} (${(report.db.bytes / 1024 / 1024).toFixed(2)} MB)`,
    `Scope inventory: ${report.stats.scopes} scopes, ${report.stats.facts} facts, ${report.stats.episodes} episodes, ${report.stats.events} events`,
  ];
  if (report.archive) {
    lines.push(`Last archive: ${report.archive.at} (${report.archive.path ?? "unknown"})`);
  } else {
    lines.push("Last archive: none");
  }
  if (report.aliases.length > 0) {
    lines.push(
      `Aliases: ${report.aliases
        .map((entry) => `${entry.alias} -> ${entry.scope}`)
        .join("、")}`,
    );
  }

  lines.push("", "## Same-key across scopes", "");
  if (report.sameKey.length === 0) {
    lines.push("（沒有）", "");
  } else {
    for (const group of report.sameKey) {
      lines.push(
        `- ${group.subject}/${group.predicate}（${group.scopeCount} scopes）`,
      );
      for (const fact of group.facts) {
        lines.push(
          `  - ${fact.scope}: ${JSON.stringify(fact.value).slice(0, 160)}`,
        );
      }
    }
    lines.push("");
  }

  lines.push("## Cross-scope links（請確認是否為刻意關聯）", "");
  if (report.crossScopeLinks.length === 0) {
    lines.push("（沒有）", "");
  } else {
    for (const link of report.crossScopeLinks) {
      lines.push(
        `- ${link.fromScope} · ${link.fromLabel} -> ${link.toType}:${link.toId}（${link.relation}）`,
      );
    }
    lines.push("");
  }

  lines.push("## Episodes without events", "");
  if (report.episodesWithoutEvents.length === 0) {
    lines.push("（沒有）", "");
  } else {
    for (const episode of report.episodesWithoutEvents) {
      lines.push(
        `- ${episode.scope} · ${episode.title}（${episode.source}, ${episode.startedAt}）`,
      );
    }
    lines.push("");
  }

  lines.push("## Episodes with window gaps", "");
  if (report.episodeWindowMismatches.length === 0) {
    lines.push("（沒有）", "");
  } else {
    for (const episode of report.episodeWindowMismatches) {
      lines.push(
        `- ${episode.scope} · ${episode.title}（episode ${episode.startedAt} → ${episode.endedAt}；events ${episode.firstEventAt} → ${episode.lastEventAt}）`,
      );
    }
    lines.push("");
  }

  lines.push("## Unconsolidated sessions", "");
  if (report.unconsolidatedSessions.length === 0) {
    lines.push("（沒有）", "");
  } else {
    for (const session of report.unconsolidatedSessions) {
      lines.push(
        `- ${session.scope} · ${session.sessionId}（${session.turns} turns, last ${session.lastAt}）`,
      );
    }
    lines.push("");
  }

  lines.push(`Archived payloads: ${report.archivedPayloads}`);
  return `${lines.join("\n")}\n`;
}

/** @param {ReturnType<import("@memorykit/core").MemoryStore["getRelated"]>} result */
function formatRelated(result) {
  const lines = [
    `${result.subject.type}: ${result.subject.label} (${result.subject.scope})`,
    "",
  ];
  if (result.related.length === 0) {
    lines.push("（沒有相關項目）", "");
  } else {
    for (const item of result.related) {
      const evidence = item.evidence ? `: ${item.evidence}` : "";
      lines.push(
        `- [${item.relation}${evidence}] ${item.type} · ${item.scope ?? "-"} · ${item.label}` +
          (item.snippet ? ` — ${item.snippet}` : ""),
      );
    }
    lines.push("");
  }
  if (result.relatedScopes.length > 0) {
    lines.push(
      `Scopes: ${result.relatedScopes
        .map((entry) => `${entry.scope} (${entry.count})`)
        .join("、")}`,
    );
  }
  return `${lines.join("\n")}\n`;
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
const scope = resolveScope({
  scope: options.scope || null,
  env: process.env,
  directory: process.cwd(),
});

if (
  command !== "import" &&
  command !== "config" &&
  command !== "service" &&
  command !== "dashboard" &&
  command !== "spool" &&
  command !== "applied-ops" &&
  command !== "episode" &&
  command !== "inspect" &&
  options._?.length > 0
) {
  fail(new Error(`unexpected argument: ${options._[0]}`));
  process.exit(1);
}

if (command === "config") {
  const action = options._?.[0] ?? "show";
  try {
    if (action === "show" || action === "init") {
      const stored = readMemoryKitConfig();
      const dashboard = resolveDashboardConfig({
        env: process.env,
        config: stored,
      });
      const result = {
        action: "show",
        path: configFilePath(),
        exists: stored.exists,
        db: resolveDbPath({ env: process.env }),
        dashboard,
        data: stored.data,
      };
      process.stdout.write(
        options.json
          ? `${JSON.stringify(result, null, 2)}\n`
          : [
              `config: ${result.path} (${result.exists ? "exists" : "defaults"})`,
              `db: ${result.db}`,
              `dashboard: ${dashboard.host}:${dashboard.port} localTrust=${dashboard.localTrust} trustProxy=${dashboard.trustProxy}`,
              "",
            ].join("\n"),
      );
      process.exit(0);
    }
    if (action === "set") {
      const key = options._?.[1];
      const value = options._?.[2];
      if (!key || value === undefined) {
        throw new Error("config set requires <key> <value>");
      }
      const patch = {};
      if (key === "db") {
        if (String(value).trim() === "") throw new Error("config db cannot be empty");
        patch.db = value;
      } else if (key === "dashboard.host") {
        if (String(value).trim() === "") throw new Error("dashboard host cannot be empty");
        patch.dashboard = { host: String(value) };
      } else if (key === "dashboard.port") {
        const port = Number(value);
        if (!Number.isInteger(port) || port < 1 || port > 65_535) {
          throw new Error("dashboard.port must be 1-65535");
        }
        patch.dashboard = { port };
      } else if (key === "dashboard.localTrust" || key === "dashboard.trustProxy") {
        if (!["true", "false"].includes(String(value))) {
          throw new Error(`${key} must be true or false`);
        }
        patch.dashboard = { [key.slice("dashboard.".length)]: value === "true" };
      } else {
        throw new Error(`unknown config key: ${key}`);
      }
      const written = writeMemoryKitConfig(patch);
      process.stdout.write(
        options.json
          ? `${JSON.stringify({ action: "set", path: written.path, data: written.data }, null, 2)}\n`
          : `config updated: ${written.path}\n`,
      );
      process.exit(0);
    }
    throw new Error(`unknown config action: ${action}`);
  } catch (error) {
    fail(error);
    process.exit(1);
  }
}

if (command === "service") {
  const action = options._?.[0] ?? "status";
  try {
    const result = await runServiceCommand({
      action,
      dbPath: db,
      reason: options.reason || "user",
    });
    process.stdout.write(
      options.json ? `${JSON.stringify(result, null, 2)}\n` : formatService(result),
    );
    process.exit(0);
  } catch (error) {
    fail(error);
    process.exit(1);
  }
}

if (command === "dashboard") {
  const action = options._?.[0] ?? "devices";
  try {
    const result = await runDashboardCommand({
      dbPath: db,
      action,
      target: options._?.[1] ?? null,
      label: options.label || null,
      ttlMinutes: integerOption(options["ttl-minutes"], "ttl-minutes", 10, 60),
      replacesDeviceId: options.replace || null,
      limit: integerOption(options.limit, "limit", 50, 500),
    });
    process.stdout.write(
      options.json
        ? `${JSON.stringify(result, null, 2)}\n`
        : formatDashboardResult(result),
    );
    process.exit(0);
  } catch (error) {
    fail(error);
    process.exit(1);
  }
}

if (command === "applied-ops") {
  const action = options._?.[0] ?? "prune";
  try {
    if (action !== "prune") {
      throw new Error(`unknown applied-ops action: ${action}`);
    }
    if (!options.before) {
      throw new Error("applied-ops prune requires --before <ISO timestamp>");
    }
    const result = await runAppliedOpsPrune({
      dbPath: db,
      before: options.before,
      apply: options.apply === true,
      limit: integerOption(options.limit, "limit", 1000, 100_000),
    });
    process.stdout.write(
      options.json
        ? `${JSON.stringify(result, null, 2)}\n`
        : formatAppliedOpsPrune(result),
    );
    process.exit(0);
  } catch (error) {
    fail(error);
    process.exit(1);
  }
}

if (command === "report") {
  try {
    const result = await runReport({
      dbPath: db,
      scope,
      output: options.output,
      force: options.force === true,
      logLimit: integerOption(options["log-limit"], "log-limit", 1000, 100_000),
    });
    process.stdout.write(
      options.json
        ? `${JSON.stringify(result, null, 2)}\n`
        : `report: ${result.output}\n`,
    );
    process.exit(0);
  } catch (error) {
    fail(error);
    process.exit(1);
  }
}

if (command === "logs") {
  try {
    process.stdout.write(
      runLogsCommand({
        dbPath: db,
        errorsOnly: options.errors === true,
        limit: integerOption(options.limit, "limit", 50, 1000),
        json: options.json === true,
        source: options.source || "all",
      }),
    );
    process.exit(0);
  } catch (error) {
    fail(error);
    process.exit(1);
  }
}

if (command === "spool") {
  const action = options._?.[0] ?? "list";
  try {
    const result = await runSpoolCommand({ action, dbPath: db });
    process.stdout.write(
      options.json ? `${JSON.stringify(result, null, 2)}\n` : formatSpool(result),
    );
    process.exit(0);
  } catch (error) {
    fail(error);
    process.exit(1);
  }
}

if (command === "status" && options.watch) {
  try {
    await watchStatus({
      dbPath: db,
      scope,
      intervalMs: integerOption(options.interval, "interval", 2000, 3_600_000),
      count:
        options.count === undefined
          ? Infinity
          : integerOption(options.count, "count", 1, 1_000_000),
      json: options.json === true,
    });
    process.exit(0);
  } catch (error) {
    fail(error);
    process.exit(1);
  }
}

if (command === "status") {
  try {
    const snapshot = await collectStatus({ dbPath: db, scope });
    process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
    process.exit(0);
  } catch (error) {
    fail(error);
    process.exit(1);
  }
}

if (command === "info") {
  const info = collectInfo({ dbPath: db });
  process.stdout.write(
    options.json ? `${JSON.stringify(info, null, 2)}\n` : formatInfo(info),
  );
  process.exit(0);
}

if (command === "inspect") {
  try {
    const inputs = options._ ?? [];
    if (inputs.length === 0) {
      throw new Error("inspect requires a report directory or JSONL log path");
    }
    const port = options.port === undefined ? 19324 : Number(options.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error("--port must be an integer between 0 and 65535");
    }
    const viewer = await startInspectServer({
      inputs,
      host: options.host || "127.0.0.1",
      port,
    });
    process.stdout.write(
      `memorykit inspect: ${viewer.url}\n` +
        `input: ${inputs.join(", ")} (${viewer.data.entries.length} log lines)\n` +
        "按 Ctrl+C 停止\n",
    );
    if (options["no-browser"] !== true) openBrowser(viewer.url);
    await new Promise(() => {});
  } catch (error) {
    fail(error);
    process.exit(1);
  }
}

if (command === "tail") {
  try {
    await runTail({
      dbPath: db,
      scope,
      kind: options.kind || null,
      limit: integerOption(options.limit, "limit", 10, 100),
      intervalMs: integerOption(options.interval, "interval", 1000, 3_600_000),
      count:
        options.count === undefined
          ? Infinity
          : integerOption(options.count, "count", 1, 1_000_000),
      json: options.json === true,
      tasks: options.tasks === true,
    });
    process.exit(0);
  } catch (error) {
    fail(error);
    process.exit(1);
  }
}

if (isHookCommand(command) && isServicePaused(db)) {
  hookLog("warn", "hook.paused", "service paused; hook skipped", { command });
  process.stderr.write("[memorykit] service paused; hook skipped\n");
  process.exit(0);
}

if (command === "resume" && isServicePaused(db)) {
  process.exit(0);
}

if (command === "doctor") {
  const report = runDoctor({
    dbPath: db,
    scope: options.scope || null,
    cwd: process.cwd(),
    env: process.env,
    timeZone: options["time-zone"],
  });
  process.stdout.write(
    options.json ? `${JSON.stringify(report, null, 2)}\n` : formatDoctor(report),
  );
  process.exit(report.ok ? 0 : 1);
}

const isHook = isHookCommand(command);
const daemonMode = !["off", "0", "false"].includes(
  String(process.env.MEMORYKIT_DAEMON ?? "off").toLowerCase(),
);

if (isHook && daemonMode) {
  try {
    const payload = readHookPayload();
    const hookScope = codexHookScope(payload);
    const client = await ensureDaemon({
      dbPath: db,
      autoStart: process.env.MEMORYKIT_DAEMON_AUTOSTART !== "0",
    });
    try {
      const sink = {
        appendEvent: (event, opId = null) =>
          client.write("event.append", event, { opId }).then((response) => response.result),
      };
      const event =
        command === "opencode-hook"
          ? await recordOpencodeTurn(sink, payload, {
              scope: hookScope,
              opId: typeof payload.opId === "string" ? payload.opId : null,
            })
          : await recordCodexEvent(sink, payload, { scope: hookScope });
      if (event === null) {
        hookLog("info", "hook.ignored", "hook event ignored", {
          command,
          event: payload.hook_event_name ?? "unknown",
        });
        process.stderr.write(
          `[memorykit-hook] ignored: ${payload.hook_event_name ?? "unknown"}\n`,
        );
      }
      const hookSessionId =
        typeof payload.session_id === "string"
          ? payload.session_id
          : typeof payload.sessionId === "string"
            ? payload.sessionId
            : null;
      if (
        event &&
        hookSessionId &&
        (event.kind === "turn.summary" || event.kind === "session.end")
      ) {
        try {
          await client.write(
            "session.auto_consolidate",
            {
              scope: hookScope,
              sessionId: hookSessionId,
              source: command === "opencode-hook" ? "opencode" : "codex-hook",
            },
            { opId: `op_${randomUUID()}` },
          );
        } catch (error) {
          hookLog(
            "error",
            "hook.auto_failed",
            error instanceof Error ? error.message : String(error),
            { sessionId: payload.session_id },
          );
        }
      }
      if (command === "codex-session-start") {
        const reader = new MemoryStore({ path: db, readOnly: true });
        try {
          process.stdout.write(
            reader.renderResume({
              scope: hookScope,
              timeZone: options["time-zone"],
              factLimit: integerOption(options.facts, "facts", 10),
              episodeLimit: integerOption(options.episodes, "episodes", 3),
              omitIfEmpty: true,
            }),
          );
        } finally {
          reader.close();
        }
      }
    } finally {
      client.close();
    }
    process.exit(0);
  } catch (error) {
    hookLog("error", "hook.failed", error instanceof Error ? error.message : String(error), {
      command,
    });
    fail(error);
    process.exit(options["best-effort"] === true ? 0 : 1);
  }
}

let store;
try {
  store = new MemoryStore({ path: db });
  if (isHook) {
    const payload = readHookPayload();
    const hookScope = codexHookScope(payload);
    const event =
      command === "opencode-hook"
        ? recordOpencodeTurn(store, payload, {
            scope: hookScope,
            opId: typeof payload.opId === "string" ? payload.opId : null,
          })
        : recordCodexEvent(store, payload, { scope: hookScope });
    if (event === null) {
      hookLog("info", "hook.ignored", "hook event ignored", {
        command,
        event: payload.hook_event_name ?? "unknown",
      });
      process.stderr.write(
        `[memorykit-hook] ignored: ${payload.hook_event_name ?? "unknown"}\n`,
      );
    }
    const hookSessionId =
      typeof payload.session_id === "string"
        ? payload.session_id
        : typeof payload.sessionId === "string"
          ? payload.sessionId
          : null;
    if (
      event &&
      hookSessionId &&
      (event.kind === "turn.summary" || event.kind === "session.end")
    ) {
      try {
        store.autoConsolidateSession({
          scope: hookScope,
          sessionId: hookSessionId,
          source: command === "opencode-hook" ? "opencode" : "codex-hook",
        });
      } catch (error) {
        hookLog(
          "error",
          "hook.auto_failed",
          error instanceof Error ? error.message : String(error),
          { sessionId: payload.session_id },
        );
      }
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
        rollupDays: integerOption(
          options["rollup-days"],
          "rollup-days",
          0,
          3650,
        ),
      }),
    );
  } else if (command === "rollup") {
    const rollup = store.buildProjectRollup({
      scope,
      days: integerOption(options.days, "days", 30, 3650),
      limit: integerOption(options.limit, "limit", 20),
      timeZone: options["time-zone"],
      includeFacts: options["no-facts"] !== true,
    });
    process.stdout.write(
      options.json
        ? `${JSON.stringify(rollup, null, 2)}\n`
        : rollup.text,
    );
  } else if (command === "digest") {
    const digest = store.buildProjectDigest({
      scope,
      days: integerOption(options.days, "days", 90, 3650),
      maxThemes: integerOption(options["max-themes"], "max-themes", 10, 100),
    });
    if (options.json) {
      process.stdout.write(`${JSON.stringify(digest, null, 2)}\n`);
    } else {
      const shortValue = (value, max = 160) => {
        const text = typeof value === "string" ? value : JSON.stringify(value);
        return text.length > max ? `${text.slice(0, max - 1)}…` : text;
      };
      const lines = [
        "# 主題 digest",
        "",
        `scope: ${digest.scope}`,
        `期間: ${digest.from.slice(0, 10)} → ${digest.to.slice(0, 10)}（${digest.days} 天）`,
        `主題: ${digest.themeCount} · 事實: ${digest.factCount} · Episode: ${digest.episodeCount}`,
        "",
      ];
      for (const theme of digest.themes) {
        lines.push(
          `## ${theme.title}（${theme.factCount} facts, ${theme.episodeCount} episodes）`,
          "",
          `- ${theme.summary}`,
        );
        for (const group of theme.episodeGroups) {
          if (group.count > 1) {
            lines.push(
              `- 重複 ${group.count} 次 · ${group.title}（${group.firstStartedAt.slice(0, 10)} → ${group.lastEndedAt.slice(0, 10)}）`,
            );
          }
        }
        lines.push("");
        for (const fact of theme.facts) {
          lines.push(
            `- 事實 ${fact.subject}/${fact.predicate}: ${shortValue(fact.value)}`,
          );
        }
        for (const episode of theme.episodes) {
          lines.push(
            `- 工作 ${episode.startedAt.slice(0, 10)} · ${episode.title}` +
              (episode.summary ? `：${shortValue(episode.summary, 200)}` : ""),
          );
        }
        for (const reference of theme.references) {
          lines.push(`- 引用 ${reference.type}:${reference.id}（${reference.count}）`);
        }
        for (const conflict of theme.conflicts) {
          lines.push(
            `- same-key ${conflict.subject}/${conflict.predicate}: ${conflict.facts
              .map((fact) => `${fact.scope}=${shortValue(fact.value, 60)}`)
              .join(" · ")}`,
          );
        }
        lines.push("");
      }
      if (digest.unthemedEpisodes.length > 0) {
        lines.push("## 未分類 episode", "");
        for (const episode of digest.unthemedEpisodes) {
          lines.push(
            `- ${episode.startedAt.slice(0, 10)} · ${episode.title}` +
              (episode.summary ? `：${shortValue(episode.summary, 200)}` : ""),
          );
        }
        lines.push("");
      }
      process.stdout.write(`${lines.join("\n").trimEnd()}\n`);
    }
  } else if (command === "scope-alias") {
    if (options.list) {
      process.stdout.write(
        `${JSON.stringify(store.listScopeAliases({ scope: options.scope || null }), null, 2)}\n`,
      );
    } else if (options.remove) {
      if (!options.alias) {
        throw new Error("scope-alias --remove requires --alias <id>");
      }
      process.stdout.write(
        `${JSON.stringify(store.removeScopeAlias({ alias: options.alias }), null, 2)}\n`,
      );
    } else {
      if (!options.alias || !options.scope) {
        throw new Error(
          "scope-alias requires --alias <id> --scope <target>, or --list",
        );
      }
      process.stdout.write(
        `${JSON.stringify(
          store.addScopeAlias({ alias: options.alias, scope: options.scope }),
          null,
          2,
        )}\n`,
      );
    }
  } else if (command === "related") {
    if (!options.type || !options.id) {
      throw new Error("related requires --type <fact|episode|event> --id <id>");
    }
    const result = store.getRelated({
      type: options.type,
      id: options.id,
      limit: integerOption(options.limit, "limit", 20),
    });
    process.stdout.write(
      options.json ? `${JSON.stringify(result, null, 2)}\n` : formatRelated(result),
    );
  } else if (command === "prune") {
    const before = options.before;
    if (!before) {
      throw new Error("prune requires --before <ISO timestamp>");
    }
    const cutoff = Date.parse(before);
    if (Number.isNaN(cutoff)) {
      throw new Error("--before must be a valid timestamp");
    }
    if (!options.force && cutoff > Date.now() - 7 * 86_400_000) {
      throw new Error(
        "--before must be at least 7 days ago; pass --force to override",
      );
    }

    const includeUnconsolidated = options["include-unconsolidated"] === true;
    if (!options.apply) {
      const plan = store.planPayloadPrune({ before, includeUnconsolidated });
      process.stdout.write(
        `${JSON.stringify({ dryRun: true, ...summarizePlan(plan) }, null, 2)}\n`,
      );
    } else {
      if (!options.output) {
        throw new Error("prune --apply requires --output <dir>");
      }
      const result = applyPayloadPrune({
        store,
        outputDir: options.output,
        before,
        includeUnconsolidated,
      });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    }
  } else if (command === "restore-payloads") {
    if (!options.archive) {
      throw new Error("restore-payloads requires --archive <dir>");
    }
    const result = restorePayloadArchive({
      store,
      archivePath: options.archive,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (command === "audit") {
    const report = store.auditMemory();
    const withDb = {
      ...report,
      db: { path: db, bytes: statSync(db).size },
    };
    process.stdout.write(
      options.json ? `${JSON.stringify(withDb, null, 2)}\n` : formatAudit(withDb),
    );
  } else if (command === "export") {
    const json = `${JSON.stringify(store.exportJson(), null, 2)}\n`;
    if (options.output) {
      mkdirSync(dirname(options.output), { recursive: true });
      writeFileSync(options.output, json, "utf8");
      process.stdout.write(
        `${JSON.stringify(
          { file: options.output, schemaVersion: store.schemaVersion },
          null,
          2,
        )}\n`,
      );
    } else {
      process.stdout.write(json);
    }
  } else if (command === "archive") {
    if (!options.output) {
      throw new Error("archive requires --output <dir>");
    }
    const archived = createArchive({
      store,
      dbPath: db,
      outputDir: options.output,
    });
    process.stdout.write(
      `${JSON.stringify(
        { directory: archived.directory, manifest: archived.manifest },
        null,
        2,
      )}\n`,
    );
  } else if (command === "import") {
    const file = options._?.[0];
    if (!file) {
      throw new Error("import requires a file path");
    }
    if (options._.length > 1) {
      throw new Error(`unexpected argument: ${options._[1]}`);
    }
    let data;
    try {
      data = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      throw new Error(`cannot read ${file}: ${error.message}`, { cause: error });
    }
    process.stdout.write(
      `${JSON.stringify(store.importJson(data), null, 2)}\n`,
    );
  } else if (command === "episode") {
    const action = options._?.[0] ?? "";
    if (action !== "merge" && action !== "append" && action !== "repair-windows") {
      throw new Error(`unknown episode action: ${action || "(none)"}`);
    }
    if (action === "append") {
      if (!options.id) throw new Error("episode append requires --id <episode-id>");
      const appendSummary = typeof options.summary === "string" ? options.summary : "";
      const appendEventIds = options.event
        ? String(options.event)
            .split(/[\s,]+/)
            .map((value) => value.trim())
            .filter(Boolean)
        : [];
      if (appendSummary.trim() === "" && appendEventIds.length === 0) {
        throw new Error("episode append requires --summary or --event");
      }
      if (options.apply === true && options["dry-run"] === true) {
        throw new Error("use either --dry-run or --apply, not both");
      }
      const dryRun = options.apply !== true;
      const payload = {
        episodeId: options.id,
        summary: appendSummary,
        eventIds: appendEventIds,
        startedAt: options["started-at"] || null,
        endedAt: options["ended-at"] || null,
      };
      let result;
      let viaDaemon = false;
      if (dryRun) {
        result = store.appendEpisode({ ...payload, dryRun: true });
      } else {
        try {
          const client = await connectDaemon({ dbPath: db, timeoutMs: 500 });
          try {
            const response = await client.write("episode.append", payload, {
              opId: `op_${randomUUID()}`,
            });
            if (response.status !== "committed" || !response.result) {
              throw new Error(
                `daemon episode.append did not commit: ${response.status}`,
              );
            }
            result = response.result;
            viaDaemon = true;
          } finally {
            client.close();
          }
        } catch (error) {
          if (error.code !== "DAEMON_UNAVAILABLE") throw error;
          result = store.appendEpisode({ ...payload, dryRun: false });
        }
      }
      if (options.json) {
        process.stdout.write(
          `${JSON.stringify({ ...result, dryRun, viaDaemon }, null, 2)}\n`,
        );
      } else {
        const lines = [
          `Episode append (${dryRun ? "dry-run" : "applied"})`,
          `- ${result.scope} · ${result.title}`,
          `- summary appended: ${result.appended ? "yes" : "no"}`,
          `- window: ${result.startedAt} → ${result.endedAt}`,
          `- events: ${result.eventIds.length}`,
        ];
        if (viaDaemon) lines.push("Applied via: daemon");
        process.stdout.write(`${lines.join("\n")}\n`);
      }
      process.exit(0);
    }
    if (action === "repair-windows") {
      if (options.apply === true && options["dry-run"] === true) {
        throw new Error("use either --dry-run or --apply, not both");
      }
      const dryRun = options.apply !== true;
      const repairScope = options.scope || null;
      let result;
      let viaDaemon = false;
      if (dryRun) {
        result = store.repairEpisodeWindows({ scope: repairScope, dryRun: true });
      } else {
        try {
          const client = await connectDaemon({ dbPath: db, timeoutMs: 500 });
          try {
            const response = await client.write(
              "episode.repair_windows",
              { scope: repairScope },
              { opId: `op_${randomUUID()}` },
            );
            if (response.status !== "committed" || !response.result) {
              throw new Error(
                `daemon episode.repair_windows did not commit: ${response.status}`,
              );
            }
            result = response.result;
            viaDaemon = true;
          } finally {
            client.close();
          }
        } catch (error) {
          if (error.code !== "DAEMON_UNAVAILABLE") throw error;
          result = store.repairEpisodeWindows({
            scope: repairScope,
            dryRun: false,
          });
        }
      }
      if (options.json) {
        process.stdout.write(
          `${JSON.stringify({ ...result, viaDaemon }, null, 2)}\n`,
        );
      } else {
        const lines = [
          `Episode window repair (${dryRun ? "dry-run" : "applied"})`,
          `Candidates: ${result.candidates.length}`,
        ];
        for (const row of result.candidates) {
          lines.push(
            `- ${row.scope} · ${row.title}: ${row.previousStartedAt} → ${row.previousEndedAt} ⇒ ${row.startedAt} → ${row.endedAt}`,
          );
        }
        if (viaDaemon) lines.push("Applied via: daemon");
        process.stdout.write(`${lines.join("\n")}\n`);
      }
      process.exit(0);
    }
    if (!options.into) {
      throw new Error("episode merge requires --into <episode-id>");
    }
    if (!options.from) {
      throw new Error("episode merge requires --from <id>[,<id>...]");
    }
    if (options.apply === true && options["dry-run"] === true) {
      throw new Error("use either --dry-run or --apply, not both");
    }
    const from = String(options.from)
      .split(/[\s,]+/)
      .map((value) => value.trim())
      .filter(Boolean);
    const dryRun = options.apply !== true;
    let archive = null;
    if (!dryRun) {
      archive = createArchive({
        store,
        dbPath: db,
        outputDir: options.output || join(dirname(db), "archives"),
      });
    }
    let result;
    let viaDaemon = false;
    if (dryRun) {
      result = store.mergeEpisodes({
        into: options.into,
        from,
        title: options.title || null,
        dryRun: true,
      });
    } else {
      try {
        const client = await connectDaemon({ dbPath: db, timeoutMs: 500 });
        try {
          const response = await client.write(
            "episode.merge",
            { into: options.into, from, title: options.title || null },
            { opId: `op_${randomUUID()}` },
          );
          if (response.status !== "committed" || !response.result) {
            throw new Error(`daemon episode.merge did not commit: ${response.status}`);
          }
          result = response.result;
          viaDaemon = true;
        } finally {
          client.close();
        }
      } catch (error) {
        if (error.code !== "DAEMON_UNAVAILABLE") throw error;
        // 沒有 daemon 時才直接寫；有 daemon 就不繞過單寫入佇列。
        result = store.mergeEpisodes({
          into: options.into,
          from,
          title: options.title || null,
          dryRun: false,
        });
      }
    }
    if (options.json) {
      process.stdout.write(
        `${JSON.stringify({ ...result, archive: archive?.directory ?? null, viaDaemon }, null, 2)}\n`,
      );
    } else {
      const lines = [
        `Episode merge (${dryRun ? "dry-run" : "applied"})`,
        `Into: ${result.into} · ${result.title}`,
        `Window: ${result.startedAt} → ${result.endedAt}`,
        `Events: ${result.eventIds.length}`,
        `Explicit links: ${result.explicitLinks}`,
        "",
        "Sources:",
        ...result.sources.map(
          (episode) =>
            `- ${episode.id} · ${episode.title} (${episode.eventCount} events)`,
        ),
        "",
        "Merged summary:",
        result.summary || "(empty)",
      ];
      if (archive) lines.push("", `Archive: ${archive.directory}`);
      if (viaDaemon) lines.push("Applied via: daemon");
      process.stdout.write(`${lines.join("\n")}\n`);
    }
  } else if (command === "consolidate") {
    const sessionId = options.session;
    if (!sessionId) {
      throw new Error("consolidate requires --session <id>");
    }
    const draft = store.buildSessionDraft({ scope, sessionId });
    if (options.write) {
      if (draft.existingEpisodeId) {
        process.stdout.write(
          `${JSON.stringify(
            {
              alreadyConsolidated: true,
              episode: store.getEpisode(draft.existingEpisodeId),
            },
            null,
            2,
          )}\n`,
        );
      } else {
        if (draft.turnCount === 0) {
          throw new Error("no turn summaries; nothing to consolidate");
        }
        if (draft.overlappingEpisodeId && options.force !== true) {
          throw new Error(
            `overlapping episode exists: ${draft.overlappingEpisodeId}; pass --force to write anyway`,
          );
        }
        const episode = store.createEpisode({
          scope,
          title: options.title || draft.title,
          summary: draft.summary,
          startedAt: draft.startedAt,
          endedAt: draft.endedAt,
          eventIds: draft.eventIds,
          sessionId: draft.sessionId,
          source: "consolidation",
        });
        process.stdout.write(`${JSON.stringify(episode, null, 2)}\n`);
      }
    } else {
      process.stdout.write(
        [
          `Session: ${draft.sessionId}`,
          `Window: ${draft.startedAt} → ${draft.endedAt}`,
          `Turns: ${draft.turnCount}`,
          `Events: ${draft.eventIds.length}`,
          `Existing episode: ${draft.existingEpisodeId ?? "none"}`,
          `Overlapping episode: ${draft.overlappingEpisodeId ?? "none"}`,
          "",
          "## Suggested title",
          draft.title,
          "",
          "## Suggested summary",
          draft.summary || "(no turn summaries)",
        ].join("\n") + "\n",
      );
    }
  } else {
    throw new Error(`unknown command: ${command}`);
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  if (isHook) {
    hookLog("error", "hook.failed", message, { command });
  }
  if (isHook || options["best-effort"] === true) {
    // host hook 不應因記憶損壞而阻斷 session；錯誤留在 stderr 供診斷。
    process.stderr.write(`memorykit: ${message}\n`);
  } else {
    fail(error);
  }
} finally {
  store?.close();
}
