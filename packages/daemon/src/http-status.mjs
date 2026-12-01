import http from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { i18nDirectory } from "@memorykit/core";

const DASHBOARD_DIR = join(dirname(fileURLToPath(import.meta.url)), "dashboard");
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

/**
 * 唯讀 HTTP／SSE status API。
 *
 * 只綁 loopback；不提供 mutation endpoint。
 *
 * @param {{
 *   host?: string,
 *   port?: number,
 *   getStatus: () => unknown,
 *   getTasks: (url: URL) => unknown,
 *   getScopes: () => unknown,
 *   getMemory?: (url: URL) => unknown,
 *   getMemoryItem?: (url: URL) => unknown,
 *   getCommitsSince?: (sinceSeq: string) => {
 *     resync: boolean,
 *     commits: Array<Record<string, unknown>>,
 *   },
 *   subscribe: (listener: (event: Record<string, unknown>) => void) => () => void,
 *   logger?: { warn: Function, error: Function } | null,
 * }} input
 */
export async function startHttpStatus({
  host = "127.0.0.1",
  port = 19322,
  getStatus,
  getTasks,
  getScopes,
  getMemory = null,
  getMemoryItem = null,
  getCommitsSince = null,
  subscribe,
  logger = null,
}) {
  const clients = new Set();

  /** @param {http.ServerResponse} res @param {unknown} value @param {number} [status] */
  function sendJson(res, value, status = 200) {
    const body = `${JSON.stringify(value)}\n`;
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "content-length": Buffer.byteLength(body),
    });
    res.end(body);
  }

  /** @param {http.ServerResponse} res @param {unknown} value */
  function sendEvent(res, value) {
    try {
      res.write(`event: ${value.type ?? "message"}\n`);
      res.write(`data: ${JSON.stringify(value)}\n\n`);
    } catch {
      // client 已斷線。
    }
  }

  /** @param {http.ServerResponse} res @param {string} filePath */
  function serveAsset(res, filePath) {
    if (!existsSync(filePath)) {
      sendJson(res, { error: "not found" }, 404);
      return;
    }
    try {
      const body = readFileSync(filePath);
      res.writeHead(200, {
        "content-type": MIME[extname(filePath)] ?? "application/octet-stream",
        "cache-control": "no-cache",
      });
      res.end(body);
    } catch (error) {
      sendJson(res, { error: error.message }, 500);
    }
  }

  const server = http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url ?? "/", `http://${req.headers.host ?? host}`);
    } catch {
      sendJson(res, { error: "bad request" }, 400);
      return;
    }
    if (req.method !== "GET") {
      sendJson(res, { error: "method not allowed" }, 405);
      return;
    }

    if (url.pathname === "/" || url.pathname === "/dashboard") {
      serveAsset(res, join(DASHBOARD_DIR, "index.html"));
      return;
    }
    if (url.pathname.startsWith("/assets/dashboard/")) {
      let relative;
      try {
        relative = decodeURIComponent(
          url.pathname.slice("/assets/dashboard/".length),
        );
      } catch {
        sendJson(res, { error: "bad request" }, 400);
        return;
      }
      const target = resolve(DASHBOARD_DIR, relative);
      if (!target.startsWith(`${DASHBOARD_DIR}${sep}`)) {
        sendJson(res, { error: "not found" }, 404);
        return;
      }
      serveAsset(res, target);
      return;
    }
    if (url.pathname.startsWith("/assets/i18n/")) {
      let relative;
      try {
        relative = decodeURIComponent(url.pathname.slice("/assets/i18n/".length));
      } catch {
        sendJson(res, { error: "bad request" }, 400);
        return;
      }
      const target = resolve(i18nDirectory, relative);
      if (!target.startsWith(`${i18nDirectory}${sep}`)) {
        sendJson(res, { error: "not found" }, 404);
        return;
      }
      serveAsset(res, target);
      return;
    }

    if (url.pathname === "/healthz") {
      try {
        const status = getStatus();
        sendJson(res, { ok: true, uptimeMs: status.daemon?.uptimeMs ?? null });
      } catch (error) {
        sendJson(res, { error: error.message }, 500);
      }
      return;
    }
    if (url.pathname === "/api/version") {
      try {
        const status = getStatus();
        sendJson(res, {
          apiVersion: status.apiVersion,
          daemonVersion: status.daemon?.version ?? null,
          schemaVersion: status.db?.schemaVersion ?? null,
        });
      } catch (error) {
        sendJson(res, { error: error.message }, 500);
      }
      return;
    }
    if (url.pathname === "/api/status") {
      try {
        sendJson(res, getStatus());
      } catch (error) {
        sendJson(res, { error: error.message }, 500);
      }
      return;
    }
    if (url.pathname === "/api/tasks") {
      try {
        sendJson(res, getTasks(url));
      } catch (error) {
        sendJson(res, { error: error.message }, 500);
      }
      return;
    }
    if (url.pathname === "/api/scopes") {
      try {
        sendJson(res, getScopes());
      } catch (error) {
        sendJson(res, { error: error.message }, 500);
      }
      return;
    }
    if (url.pathname === "/api/memory") {
      if (!getMemory) {
        sendJson(res, { error: "not found" }, 404);
        return;
      }
      try {
        sendJson(res, getMemory(url));
      } catch (error) {
        sendJson(res, { error: error.message }, 400);
      }
      return;
    }
    if (url.pathname === "/api/memory/item") {
      if (!getMemoryItem) {
        sendJson(res, { error: "not found" }, 404);
        return;
      }
      try {
        sendJson(res, getMemoryItem(url));
      } catch (error) {
        sendJson(
          res,
          { error: error.message },
          error.code === "NOT_FOUND" ? 404 : 400,
        );
      }
      return;
    }
    if (url.pathname === "/api/events" || url.pathname === "/api/stream") {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      });
      clients.add(res);
      sendEvent(res, { type: "snapshot", ...getStatus() });
      const sinceParam = url.searchParams.get("sinceSeq");
      if (sinceParam !== null && getCommitsSince) {
        const replay = getCommitsSince(sinceParam);
        if (replay.resync) {
          sendEvent(res, {
            type: "resync",
            reason: "sinceSeq is older than retained commits",
            commitSeq: getStatus().commit?.seq ?? null,
          });
        } else {
          for (const commit of replay.commits) sendEvent(res, commit);
        }
      }
      const unsubscribe = subscribe((event) => {
        sendEvent(res, event);
      });
      const heartbeat = setInterval(() => {
        sendEvent(res, { type: "heartbeat", at: new Date().toISOString() });
      }, 15_000);
      heartbeat.unref?.();

      const cleanup = () => {
        clearInterval(heartbeat);
        unsubscribe();
        clients.delete(res);
      };
      req.on("error", cleanup);
      res.on("close", cleanup);
      res.on("error", cleanup);
      return;
    }

    sendJson(res, { error: "not found" }, 404);
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort =
    address && typeof address === "object" ? address.port : port;
  const url = `http://${host}:${actualPort}`;

  return {
    server,
    host,
    port: actualPort,
    url,
    close: () =>
      new Promise((resolve) => {
        for (const res of clients) {
          try {
            res.end();
          } catch {
            // 已斷線。
          }
        }
        clients.clear();
        server.close(() => resolve());
        // 不讓 keep-alive／殘留 SSE 連線拖住 daemon 關閉。
        server.closeAllConnections?.();
      }),
  };
}
