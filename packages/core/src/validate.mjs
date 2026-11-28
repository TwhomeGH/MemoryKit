/** 輸入驗證的共用規則；所有失敗都拋出 `ValidationError`。 */

import { ValidationError } from "./errors.mjs";

/**
 * 要求非空字串（允許前後空白，但不可全部是空白）。
 *
 * @param {unknown} value
 * @param {string} field 錯誤訊息中使用的欄位名稱
 * @returns {string}
 */
export function requireText(value, field) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ValidationError(`${field} must be a non-empty string`);
  }
  return value;
}

/**
 * 驗證時間字串可被解析；回傳原字串，不改寫格式。
 *
 * 儲存層以字串比較時間，因此呼叫端應使用 ISO 8601。這裡只擋掉無法解析的值，
 * 不強制統一時區，避免拒絕 host 已經在用的格式。
 *
 * @param {unknown} value
 * @param {string} field
 * @returns {string | null}
 */
export function optionalTimestamp(value, field) {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw new ValidationError(`${field} must be an ISO 8601 timestamp`);
  }
  return value;
}

/**
 * 要求時間欄位存在。
 *
 * @param {unknown} value
 * @param {string} field
 * @returns {string}
 */
export function requireTimestamp(value, field) {
  const timestamp = optionalTimestamp(value, field);
  if (timestamp === null) {
    throw new ValidationError(`${field} is required`);
  }
  return timestamp;
}

/**
 * 驗證 confidence 介於 0 與 1 之間。
 *
 * @param {unknown} value
 * @param {number} [fallback]
 * @returns {number}
 */
export function requireConfidence(value, fallback = 1) {
  const confidence = value ?? fallback;
  if (
    typeof confidence !== "number" ||
    !Number.isFinite(confidence) ||
    confidence < 0 ||
    confidence > 1
  ) {
    throw new ValidationError("confidence must be a number between 0 and 1");
  }
  return confidence;
}

/**
 * 驗證值可以被 JSON 序列化；`undefined` 不算合法值。
 *
 * @param {unknown} value
 * @param {string} field
 * @returns {unknown}
 */
export function requireJsonValue(value, field) {
  if (value === undefined) {
    throw new ValidationError(`${field} is required`);
  }
  try {
    JSON.stringify(value);
  } catch (error) {
    throw new ValidationError(`${field} must be JSON-serializable`, { cause: error });
  }
  return value;
}

/**
 * 正規化查詢筆數：整數、1 到 100，非法值回到預設。
 *
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
export function normalizeLimit(value, fallback) {
  const limit = Number(value);
  if (!Number.isFinite(limit)) {
    return fallback;
  }
  return Math.max(1, Math.min(100, Math.trunc(limit)));
}
