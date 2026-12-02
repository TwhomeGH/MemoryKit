/**
 * OpenCode V2 plugin：在 session 的第一個 prompt 注入 MemoryKit resume context。
 *
 * 注入走 `session.instructions.entry`，因此內容會成為 session 的指令區塊，
 * 而不是改寫使用者輸入。任何失敗都只寫 log，不阻斷 session。
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";

import { MemoryStore, createHostLogger, isServicePaused, resolveDbPath, resolveScope } from "@memorykit/core";

const PLUGIN_ID = "memorykit";
const CONTEXT_KEY = "memorykit-context";
const CAPTURE_TIMEOUT_MS = 5000;

let hostLogger = null;

/** @param {string} level @param {string} code @param {string} message @param {Record<string, unknown>} [fields] */
function log(level, code, message, fields = {}) {
  hostLogger?.[level]?.(code, message, fields);
  process.stderr.write(`[${PLUGIN_ID}] ${message}\n`);
}

function dbPath(options) {
  return resolveDbPath({
    explicit: options?.dbPath || null,
    env: process.env,
  });
}

function lastAssistantMessage(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.type !== "assistant") continue;
    // compaction／Magic Context 產生的內部輸出不是工作 turn。
    if (message.summary === true) continue;
    const text = stripContextTag(
      (message.content ?? [])
        .filter((part) => part?.type === "text" && typeof part.text === "string")
        .map((part) => part.text)
        .join("\n"),
    );
    if (text !== "" && !isInternalContextOutput(text)) {
      return {
        id: message.id ?? createHash("sha256").update(text).digest("hex"),
        text,
        model: message.model
          ? `${message.model.providerID}/${message.model.id}`
          : null,
      };
    }
  }
  return null;
}

function isInternalContextOutput(text) {
  return /^<output>\s*<compartments?/i.test(text) || /<compartment\s/i.test(text);
}

function stripContextTag(text) {
  return text.replace(/^§\d+§\s*/, "").trim();
}

function isMachineJson(text) {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === "object";
  } catch {
    return false;
  }
}

/**
 * 把 turn 寫入交給全域 CLI；CLI 再經 daemon 寫入並自動 journal。
 * 不在 plugin 內直接寫 SQLite。
 */
async function captureTurn({ dbPath: path, directory, sessionID, message, messageId, model }) {
  const command =
    process.env.MEMORYKIT_CLI ||
    (process.platform === "win32" ? "memorykit.cmd" : "memorykit");
  const child = spawn(command, ["opencode-hook", "--best-effort"], {
    env: {
      ...process.env,
      MEMORYKIT_DB: path,
      MEMORYKIT_DAEMON: process.env.MEMORYKIT_DAEMON || "auto",
    },
    shell: process.platform === "win32",
    stdio: ["pipe", "ignore", "ignore"],
    windowsHide: true,
  });

  const payload = {
    sessionId: sessionID,
    messageId,
    message,
    model,
    cwd: directory,
    opId: `op_opencode_${messageId}`,
  };
  child.stdin.end(JSON.stringify(payload));

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("opencode-hook timed out"));
    }, CAPTURE_TIMEOUT_MS);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`opencode-hook exited with ${code}`));
    });
  });
}

// OpenCode 2.4.2 的 `Plugin.define()` 只是回傳原物件；這裡直接提供相同形狀，
// 避免為了一個 identity helper 安裝整包 plugin SDK。
export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    const path = dbPath(ctx.options);
    const timeZone = ctx.options?.timeZone;
    hostLogger = createHostLogger({
      dbPath: path,
      component: "memorykit-opencode-plugin",
    });

    let store;
    try {
      store = new MemoryStore({ path });
    } catch (error) {
      log("error", "plugin.db_error", `cannot open database ${path}: ${error.message}`);
      return;
    }

    // 記住每個 session 最後注入的 resume hash；內容變更時刷新，
    // 但空 scope 不算已注入，之後有資料仍可補上。
    const injected = new Map();
    const captured = new Map();
    const registration = await ctx.session.hook("prompt", async (event) => {
      if (isServicePaused(path)) {
        log("warn", "plugin.paused", "service paused; skip injection");
        return;
      }
      try {
        const scope = resolveScope({
          scope: ctx.options?.scope,
          env: process.env,
          directory: ctx.location.project?.canonical || ctx.location.directory,
        });
        const context = store.renderResume({
          scope,
          timeZone,
          omitIfEmpty: true,
        });
        if (context.trim() === "") {
          log("info", "plugin.empty", `no data for scope=${scope}; skip injection`);
          return;
        }
        const hash = createHash("sha256").update(context).digest("hex");
        if (injected.get(event.sessionID) === hash) {
          return;
        }
        const refreshed = injected.has(event.sessionID);
        await ctx.session.instructions.entry.put({
          sessionID: event.sessionID,
          key: CONTEXT_KEY,
          value: context,
        });
        injected.set(event.sessionID, hash);
        if (injected.size > 200) {
          injected.delete(injected.keys().next().value);
        }
        log(
          "info",
          refreshed ? "plugin.refreshed" : "plugin.injected",
          `${refreshed ? "refreshed" : "injected"} scope=${scope} session=${event.sessionID}`,
          { scope, sessionId: event.sessionID },
        );
      } catch (error) {
        log("error", "plugin.failed", `injection failed: ${error.message}`, {
          sessionId: event.sessionID,
        });
      }
    });

    let idleRegistration = null;
    try {
      idleRegistration = await ctx.session.hook("experimental.idle", async (event) => {
        if (isServicePaused(path)) {
          log("warn", "plugin.paused", "service paused; skip journal capture");
          return;
        }
        if (Array.isArray(event.background) && event.background.length > 0) {
          return;
        }
        try {
          const messages = await ctx.session.context({ sessionID: event.sessionID });
          const message = lastAssistantMessage(messages);
          if (!message || isMachineJson(message.text)) return;
          if (captured.get(event.sessionID) === message.id) return;

          const scope = resolveScope({
            scope: ctx.options?.scope,
            env: process.env,
            directory: ctx.location.project?.canonical || ctx.location.directory,
          });
          const capture = ctx.options?.capture ?? captureTurn;
          await capture({
            dbPath: path,
            directory: ctx.location.project?.canonical || ctx.location.directory,
            sessionID: event.sessionID,
            message: message.text,
            messageId: message.id,
            model: message.model,
          });
          captured.set(event.sessionID, message.id);
          if (captured.size > 200) {
            captured.delete(captured.keys().next().value);
          }
          log("info", "plugin.journal", `captured turn for scope=${scope} session=${event.sessionID}`, {
            scope,
            sessionId: event.sessionID,
          });
        } catch (error) {
          log("error", "plugin.capture_failed", `turn capture failed: ${error.message}`, {
            sessionId: event.sessionID,
          });
        }
      });
    } catch (error) {
      log("warn", "plugin.idle_unavailable", `experimental.idle hook unavailable: ${error.message}`);
    }

    return () => {
      registration?.dispose?.();
      idleRegistration?.dispose?.();
      store?.close();
    };
  },
};
