import { randomUUID } from "node:crypto";
import net from "node:net";

import { daemonEndpoint } from "./endpoint.mjs";
import { DaemonUnavailableError } from "./errors.mjs";
/**
 * 連上既有 daemon。不會自動啟動；呼叫端要決定 auto-start。
 *
 * @param {{ dbPath: string, timeoutMs?: number }} input
 */
export function connectDaemon({ dbPath, timeoutMs = 5000 }) {
  const endpoint = daemonEndpoint(dbPath);
  return new Promise((resolve, reject) => {
    const socket = net.connect(endpoint);
    const pending = new Map();
    let buffer = "";
    let closed = false;

    const failAll = (error, sent = true) => {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        error.sent = sent;
        entry.reject(error);
      }
      pending.clear();
    };

    const client = {
      endpoint,
      socket,
      request(type, op, payload = {}, options = {}) {
        if (closed) {
          const error = new DaemonUnavailableError(
            endpoint,
            new Error("socket closed"),
          );
          error.sent = false;
          return Promise.reject(error);
        }
        const id = `req_${randomUUID()}`;
        const timeout = options.timeoutMs ?? timeoutMs;
        return new Promise((resolveRequest, rejectRequest) => {
          const timer = setTimeout(() => {
            pending.delete(id);
            const error = new DaemonUnavailableError(
              endpoint,
              new Error(`request timed out: ${id}`),
            );
            error.sent = true;
            rejectRequest(error);
          }, timeout);
          pending.set(id, {
            resolve: resolveRequest,
            reject: rejectRequest,
            timer,
          });
          try {
            socket.write(
              `${JSON.stringify({
                apiVersion: 1,
                id,
                type,
                op,
                payload,
                client: options.client ?? null,
                ...(options.opId ? { opId: options.opId } : {}),
                ...(options.acceptSpooled === true
                  ? { acceptSpooled: true }
                  : {}),
                ...(options.action ? { action: options.action } : {}),
              })}\n`,
            );
          } catch (error) {
            pending.delete(id);
            clearTimeout(timer);
            const unavailable = new DaemonUnavailableError(endpoint, error);
            unavailable.sent = false;
            rejectRequest(unavailable);
          }
        });
      },
      write(op, payload, options = {}) {
        return client.request("write", op, payload, {
          timeoutMs: 30_000,
          ...options,
        });
      },
      read(op, payload, options) {
        return client.request("read", op, payload, options);
      },
      pending(scope = null, options) {
        return client.request("pending", "pending", { scope }, options);
      },
      status(options) {
        return client.request("read", "status", {}, options);
      },
      spool(action, options) {
        return client.request("spool", "spool", {}, {
          ...options,
          action,
        });
      },
      shutdown(options) {
        return client.request("shutdown", "shutdown", {}, options);
      },
      close() {
        if (!closed) {
          closed = true;
          socket.destroy();
          failAll(
            new DaemonUnavailableError(endpoint, new Error("client closed")),
            true,
          );
        }
      },
      isConnected() {
        return !closed && !socket.destroyed;
      },
    };

    socket.setEncoding("utf8");
    socket.once("connect", () => resolve(client));
    socket.once("error", (error) => {
      if (!closed) {
        closed = true;
        reject(new DaemonUnavailableError(endpoint, error));
      }
    });
    socket.on("close", () => {
      closed = true;
      failAll(
        new DaemonUnavailableError(endpoint, new Error("daemon disconnected")),
        true,
      );
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line !== "") {
          try {
            const response = JSON.parse(line);
            const entry = pending.get(response.id);
            if (entry) {
              pending.delete(response.id);
              clearTimeout(entry.timer);
              if (response.ok) {
                entry.resolve(response);
              } else {
                const error = new Error(
                  response.error?.message ?? "daemon request failed",
                );
                error.code = response.error?.code ?? "DAEMON_ERROR";
                error.retryAfterMs = response.error?.retryAfterMs ?? null;
                error.response = response;
                entry.reject(error);
              }
            }
          } catch {
            // 壞行不影響其他 request；daemon 會回明確錯誤。
          }
        }
        newline = buffer.indexOf("\n");
      }
    });
  });
}
