/**
 * OpenCode V2 plugin：在 session 的第一個 prompt 注入 MemoryKit resume context。
 *
 * 注入走 `session.instructions.entry`，因此內容會成為 session 的指令區塊，
 * 而不是改寫使用者輸入。任何失敗都只寫 log，不阻斷 session。
 */

import { homedir } from "node:os";
import { join } from "node:path";

import { MemoryStore, createHostLogger, isServicePaused, resolveScope } from "@memorykit/core";

const PLUGIN_ID = "memorykit";
const CONTEXT_KEY = "memorykit-context";

let hostLogger = null;

/** @param {string} level @param {string} code @param {string} message @param {Record<string, unknown>} [fields] */
function log(level, code, message, fields = {}) {
  hostLogger?.[level]?.(code, message, fields);
  process.stderr.write(`[${PLUGIN_ID}] ${message}\n`);
}

function dbPath(options) {
  return (
    options?.dbPath ||
    process.env.MEMORYKIT_DB ||
    join(homedir(), ".memorykit", "memory.db")
  );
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

    const seeded = new Set();
    const registration = await ctx.session.hook("prompt", async (event) => {
      if (isServicePaused(path)) {
        log("warn", "plugin.paused", "service paused; skip injection");
        return;
      }
      if (seeded.has(event.sessionID)) {
        return;
      }
      seeded.add(event.sessionID);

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
        await ctx.session.instructions.entry.put({
          sessionID: event.sessionID,
          key: CONTEXT_KEY,
          value: context,
        });
        log("info", "plugin.injected", `injected scope=${scope} session=${event.sessionID}`, {
          scope,
          sessionId: event.sessionID,
        });
      } catch (error) {
        log("error", "plugin.failed", `injection failed: ${error.message}`, {
          sessionId: event.sessionID,
        });
      }
    });

    return () => {
      registration?.dispose?.();
      store?.close();
    };
  },
};
