/**
 * Codex hook 的事件擷取。
 *
 * 這裡寫 append-only events；Stop／SessionEnd 之後由 CLI 呼叫
 * `session.auto_consolidate`，用 turn.summary 建立／追加 episode。
 * 不解析 transcript，也不自動產生 facts。
 */

import { resolveScope } from "@memorykit/core";

const MAX_MESSAGE = 2000;

const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{10,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)\s*[:=]\s*["']?[^\s"']{6,}/gi,
];

/**
 * 盡力遮蔽常見憑證格式；不是完整的安全邊界。
 *
 * @param {string} text
 * @returns {string}
 */
export function redactSecrets(text) {
  let output = text;
  for (const pattern of SECRET_PATTERNS) {
    output = output.replace(pattern, "[REDACTED]");
  }
  return output;
}

/**
 * @param {string} text
 * @param {number} [limit]
 * @returns {string}
 */
export function clipText(text, limit = MAX_MESSAGE) {
  const trimmed = text.trim();
  return trimmed.length > limit ? `${trimmed.slice(0, limit)}…` : trimmed;
}

/**
 * 由 hook payload 的 cwd 決定 scope。
 *
 * @param {Record<string, unknown>} payload
 * @returns {string}
 */
export function codexHookScope(payload) {
  return resolveScope({
    env: process.env,
    directory:
      typeof payload.cwd === "string" && payload.cwd !== ""
        ? payload.cwd
        : process.cwd(),
  });
}

/**
 * 把 Codex lifecycle hook 寫成 event。
 *
 * 支援 SessionStart／Stop／SessionEnd；其他事件回傳 null。
 * Stop 的訊息受 `MEMORYKIT_CAPTURE_TURNS=0` 控制，預設擷取但會遮蔽與截斷。
 *
 * @param {import("@memorykit/core").MemoryStore} store
 * @param {Record<string, unknown>} payload
 * @param {{ scope?: string, captureTurns?: boolean }} [options]
 * @returns {object | null}
 */
export function recordCodexEvent(
  store,
  payload,
  {
    scope = codexHookScope(payload),
    captureTurns = process.env.MEMORYKIT_CAPTURE_TURNS !== "0",
  } = {},
) {
  const sessionId =
    typeof payload.session_id === "string" ? payload.session_id : null;
  const model = typeof payload.model === "string" ? payload.model : null;

  if (payload.hook_event_name === "SessionStart") {
    return store.appendEvent({
      scope,
      kind: "session.start",
      source: "codex-hook",
      payload: { sessionId, source: payload.source ?? null },
      metadata: { model },
    });
  }

  if (payload.hook_event_name === "Stop") {
    const message =
      typeof payload.last_assistant_message === "string"
        ? payload.last_assistant_message
        : "";
    return store.appendEvent({
      scope,
      kind: "turn.summary",
      source: "codex-hook",
      payload: {
        sessionId,
        turnId: payload.turn_id ?? null,
        message: captureTurns && message !== "" ? clipText(redactSecrets(message)) : null,
        messageChars: message.length,
      },
      metadata: { model, captured: captureTurns },
    });
  }

  if (payload.hook_event_name === "SessionEnd") {
    return store.appendEvent({
      scope,
      kind: "session.end",
      source: "codex-hook",
      payload: {
        sessionId,
        reason: payload.reason ?? null,
        transcriptPath: payload.transcript_path ?? null,
      },
      metadata: { model },
    });
  }

  return null;
}

/**
 * OpenCode idle hook 的最終 assistant 訊息寫成 turn.summary。
 *
 * 只接受插件已整理好的純文字；不解析 OpenCode 內部 transcript。
 *
 * @param {import("@memorykit/core").MemoryStore} store
 * @param {Record<string, unknown>} payload
 * @param {{ scope?: string, opId?: string | null }} [options]
 * @returns {object}
 */
export function recordOpencodeTurn(store, payload, { scope = codexHookScope(payload), opId = null } = {}) {
  const sessionId = typeof payload.sessionId === "string" ? payload.sessionId : null;
  const rawMessage = typeof payload.message === "string" ? payload.message : "";
  const message = rawMessage.replace(/^§\d+§\s*/, "").trim();
  const model = typeof payload.model === "string" ? payload.model : null;
  return store.appendEvent({
    scope,
    kind: "turn.summary",
    source: "opencode",
    payload: {
      sessionId,
      turnId: payload.messageId ?? null,
      message: message !== "" ? clipText(redactSecrets(message)) : null,
      messageChars: rawMessage.length,
    },
    metadata: { model, captured: true },
    opId,
  });
}
