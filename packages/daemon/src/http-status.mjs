import http from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { i18nDirectory } from "@memorykit/core";

import { readBuildInfo } from "./build-info.mjs";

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
 * HTTP／SSE status API 與 dashboard。
 *
 * memory data plane 唯讀；另有配對與本機 admin device 管理端點。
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
 *   getSettings?: () => unknown,
 *   applySettings?: (patch: Record<string, unknown>) => unknown,
 *   auth?: {
 *     localTrust?: boolean,
 *     trustProxy?: boolean,
 *     cookieName?: string,
 *     isLocal: (req: http.IncomingMessage) => boolean,
 *     isAllowedHost?: (req: http.IncomingMessage) => boolean,
 *     authenticate: (token: string, req: http.IncomingMessage) => unknown | null,
 *     pair: (input: { code: string, label: string | null }, req: http.IncomingMessage) => unknown,
 *     getDevices?: () => unknown,
 *     getAudit?: (limit: number) => unknown,
 *     createPairingCode?: (input: {
 *       ttlMinutes: number,
 *       label: string | null,
 *       replacesDeviceId: string | null,
 *     }) => unknown,
 *     revokeDevice?: (id: string) => unknown,
 *     revokeAllDevices?: () => unknown,
 *   } | null,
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
  getSettings = null,
  applySettings = null,
  auth = null,
  logger = null,
}) {
  /** @type {Map<http.ServerResponse, { deviceId: string | null, local: boolean }>} */
  const clients = new Map();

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


  /** @param {http.IncomingMessage} req @param {string} name */
  function cookieValue(req, name) {
    const header = req.headers.cookie;
    if (!header) return null;
    for (const part of header.split(";")) {
      const index = part.indexOf("=");
      if (index < 0) continue;
      if (part.slice(0, index).trim() === name) {
        return part.slice(index + 1).trim();
      }
    }
    return null;
  }

  /** @param {http.IncomingMessage} req */
  function requestIp(req) {
    return req.socket.remoteAddress ?? null;
  }

  /** @param {http.IncomingMessage} req */
  function originAllowed(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
      const parsed = new URL(origin);
      return parsed.host === req.headers.host;
    } catch {
      return false;
    }
  }

  /** @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {string} token */
  function setDeviceCookie(req, res, token) {
    const name = auth?.cookieName ?? "mk_device";
    const secure =
      req.socket.encrypted ||
      (auth?.trustProxy === true &&
        req.headers["x-forwarded-proto"] === "https")
        ? "; Secure"
        : "";
    res.setHeader(
      "set-cookie",
      `${name}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000${secure}`,
    );
  }

  /** @param {http.IncomingMessage} req */
  function readJsonBody(req, limit = 4096) {
    return new Promise((resolve, reject) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        body += chunk;
        if (body.length > limit) {
          reject(new Error("request body too large"));
          req.destroy();
        }
      });
      req.on("end", () => {
        try {
          resolve(body.trim() === "" ? {} : JSON.parse(body));
        } catch (error) {
          reject(new Error(`invalid JSON: ${error.message}`));
        }
      });
      req.on("error", reject);
    });
  }

  const server = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url ?? "/", `http://${req.headers.host ?? host}`);
    } catch {
      sendJson(res, { error: "bad request" }, 400);
      return;
    }
    if (auth?.isAllowedHost && !auth.isAllowedHost(req)) {
      sendJson(res, { error: "forbidden host" }, 403);
      return;
    }
    if (url.pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }

    const pairRoute = url.pathname === "/pair" || url.pathname === "/api/pair";
    const needsAuth =
      url.pathname === "/" ||
      url.pathname === "/dashboard" ||
      url.pathname === "/healthz" ||
      url.pathname.startsWith("/api/");
    const local = auth ? auth.isLocal(req) : true;
    let device = null;
    if (auth) {
      if (local && auth.localTrust !== false) {
        device = {
          id: "local",
          label: "localhost",
          permissions: "dashboard:admin",
          local: true,
        };
      } else if (needsAuth && url.pathname !== "/api/pair") {
        const token = cookieValue(req, auth.cookieName ?? "mk_device");
        device = token ? auth.authenticate(token, req) : null;
      }
    }

    if (req.method === "POST" && url.pathname === "/api/pair") {
      if (!auth?.pair) {
        sendJson(res, { error: "pairing is disabled" }, 404);
        return;
      }
      if (!originAllowed(req)) {
        sendJson(res, { error: "origin not allowed" }, 403);
        return;
      }
      try {
        const body = await readJsonBody(req);
        const result = await auth.pair(
          {
            code: typeof body.code === "string" ? body.code : "",
            label: typeof body.label === "string" ? body.label : null,
          },
          req,
        );
        setDeviceCookie(req, res, result.token);
        sendJson(
          res,
          {
            device: result.device,
            replacedDeviceId: result.replacedDeviceId ?? null,
          },
          201,
        );
      } catch (error) {
        sendJson(res, { error: error.message }, error.code === "CONFLICT" ? 409 : 400);
      }
      return;
    }


    const admin = device?.permissions === "dashboard:admin" || device?.local === true;
    if (req.method === "POST" && url.pathname === "/api/pairing-code") {
      if (!auth?.createPairingCode) {
        sendJson(res, { error: "pairing is disabled" }, 404);
        return;
      }
      if (!admin) {
        sendJson(res, { error: "forbidden" }, 403);
        return;
      }
      if (!originAllowed(req)) {
        sendJson(res, { error: "origin not allowed" }, 403);
        return;
      }
      try {
        const body = await readJsonBody(req);
        const ttlMinutes = Number(body.ttlMinutes ?? 10);
        if (!Number.isInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > 60) {
          throw new Error("ttlMinutes must be an integer between 1 and 60");
        }
        const result = auth.createPairingCode({
          ttlMinutes,
          label: typeof body.label === "string" ? body.label : null,
          replacesDeviceId:
            typeof body.replacesDeviceId === "string" ? body.replacesDeviceId : null,
        });
        sendJson(res, result, 201);
      } catch (error) {
        sendJson(res, { error: error.message }, 400);
      }
      return;
    }

    const revokeMatch = url.pathname.match(/^\/api\/devices\/([^/]+)\/revoke$/);
    if (req.method === "POST" && revokeMatch) {
      if (!auth?.revokeDevice) {
        sendJson(res, { error: "device management is disabled" }, 404);
        return;
      }
      if (!admin) {
        sendJson(res, { error: "forbidden" }, 403);
        return;
      }
      if (!originAllowed(req)) {
        sendJson(res, { error: "origin not allowed" }, 403);
        return;
      }
      try {
        const id = decodeURIComponent(revokeMatch[1]);
        sendJson(res, auth.revokeDevice(id));
      } catch (error) {
        sendJson(res, { error: error.message }, error.code === "NOT_FOUND" ? 404 : 400);
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/devices/revoke-all") {
      if (!auth?.revokeAllDevices) {
        sendJson(res, { error: "device management is disabled" }, 404);
        return;
      }
      if (!admin) {
        sendJson(res, { error: "forbidden" }, 403);
        return;
      }
      if (!originAllowed(req)) {
        sendJson(res, { error: "origin not allowed" }, 403);
        return;
      }
      try {
        sendJson(res, auth.revokeAllDevices());
      } catch (error) {
        sendJson(res, { error: error.message }, 400);
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/settings") {
      if (!applySettings) {
        sendJson(res, { error: "settings are disabled" }, 404);
        return;
      }
      if (!admin) {
        sendJson(res, { error: "forbidden" }, 403);
        return;
      }
      if (!originAllowed(req)) {
        sendJson(res, { error: "origin not allowed" }, 403);
        return;
      }
      try {
        const body = await readJsonBody(req);
        const result = applySettings({
          host: typeof body.host === "string" ? body.host : undefined,
          port: body.port,
          localTrust: body.localTrust,
          trustProxy: body.trustProxy,
        });
        sendJson(res, result, result?.status === "applying" ? 202 : 200);
      } catch (error) {
        sendJson(res, { error: error.message }, 400);
      }
      return;
    }

    if (url.pathname === "/api/settings") {
      if (!getSettings) {
        sendJson(res, { error: "settings are disabled" }, 404);
        return;
      }
      if (!admin) {
        sendJson(res, { error: "forbidden" }, 403);
        return;
      }
      try {
        sendJson(res, { settings: getSettings() });
      } catch (error) {
        sendJson(res, { error: error.message }, 400);
      }
      return;
    }

    if (req.method !== "GET") {
      sendJson(res, { error: "method not allowed" }, 405);
      return;
    }

    if (url.pathname === "/api/devices") {
      if (!auth?.getDevices) {
        sendJson(res, { error: "device management is disabled" }, 404);
        return;
      }
      if (!admin) {
        sendJson(res, { error: "forbidden" }, 403);
        return;
      }
      try {
        sendJson(res, { devices: auth.getDevices() });
      } catch (error) {
        sendJson(res, { error: error.message }, 400);
      }
      return;
    }

    if (url.pathname === "/api/devices/audit") {
      if (!auth?.getAudit) {
        sendJson(res, { error: "device management is disabled" }, 404);
        return;
      }
      if (!admin) {
        sendJson(res, { error: "forbidden" }, 403);
        return;
      }
      try {
        const requested = Number(url.searchParams.get("limit") ?? 20);
        const limit = Number.isInteger(requested)
          ? Math.min(Math.max(requested, 1), 100)
          : 20;
        sendJson(res, { entries: auth.getAudit(limit) });
      } catch (error) {
        sendJson(res, { error: error.message }, 400);
      }
      return;
    }

    if (auth && !device && !pairRoute) {
      if (url.pathname.startsWith("/api/") || url.pathname === "/healthz") {
        sendJson(res, { error: "unauthorized" }, 401);
        return;
      }
      if (url.pathname.startsWith("/assets/")) {
        // pair 頁面與靜態資產不需要 token。
      } else {
        res.writeHead(302, { location: "/pair" });
        res.end();
        return;
      }
    }

    if (url.pathname === "/pair") {
      serveAsset(res, join(DASHBOARD_DIR, "pair.html"));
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
        const build = readBuildInfo();
        sendJson(res, {
          apiVersion: status.apiVersion,
          daemonVersion: status.daemon?.version ?? null,
          schemaVersion: status.db?.schemaVersion ?? null,
          buildSource: build.source,
          build: build.info
            ? {
                version: build.info.version ?? null,
                channel: build.info.channel ?? null,
                revision: build.info.revision ?? null,
                dirty: build.info.dirty ?? null,
                builtAt: build.info.builtAt ?? null,
                mcpProtocolVersion: build.info.mcpProtocolVersion ?? null,
                mcpSdkVersion: build.info.mcpSdkVersion ?? null,
              }
            : null,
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
      clients.set(res, {
        deviceId: device?.id ?? null,
        local: device?.local === true,
      });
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
    /**
     * 撤銷 device 時關閉它的 SSE 連線；下一次 request 也會因 token 失效而 401。
     *
     * @param {string | null} deviceId null 代表全部
     */
    closeDeviceSessions: (deviceId = null) =>
      new Promise((resolve) => {
        let closed = 0;
        for (const [res, meta] of clients) {
          if (deviceId !== null && meta.deviceId !== deviceId) continue;
          try {
            res.end();
          } catch {
            // 已斷線。
          }
          clients.delete(res);
          closed += 1;
        }
        resolve(closed);
      }),
    close: () =>
      new Promise((resolve) => {
        for (const res of clients.keys()) {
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
