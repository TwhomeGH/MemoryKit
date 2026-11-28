/** 時區與日界線計算；供 journal 的 today/range 查詢使用。 */

import { ValidationError } from "./errors.mjs";

/** 目前 host 的 IANA 時區；沒有時區資訊時退回 UTC。 */
export function localTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/**
 * 驗證 IANA 時區名稱；未提供時使用 host 時區。
 *
 * @param {unknown} value
 * @returns {string}
 */
export function requireTimeZone(value) {
  const timeZone = value ?? localTimeZone();
  if (typeof timeZone !== "string" || timeZone.trim() === "") {
    throw new ValidationError("timeZone must be an IANA time zone name");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(0);
  } catch (error) {
    throw new ValidationError(`unknown timeZone: ${timeZone}`, { cause: error });
  }
  return timeZone;
}

/**
 * 某個瞬間在指定時區的日期（YYYY-MM-DD）。
 *
 * @param {Date} date
 * @param {string} timeZone
 * @returns {string}
 */
export function dateInTimeZone(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(
    parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]),
  );
  return `${values.year}-${values.month}-${values.day}`;
}

/**
 * 指定日期在時區中的 UTC 偏移（毫秒）。
 *
 * @param {Date} date
 * @param {string} timeZone
 * @returns {number}
 */
function offsetMs(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(
    parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]),
  );
  const asUtc = Date.UTC(
    Number(values.year),
    Number(values.month) - 1,
    Number(values.day),
    Number(values.hour),
    Number(values.minute),
    Number(values.second),
  );
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/**
 * 把時區中的某日 00:00 換成 UTC 瞬間。
 *
 * 先以 UTC 猜測，再用該瞬間的實際偏移修正一次，可跨 DST 邊界。
 *
 * @param {string} day YYYY-MM-DD
 * @param {string} timeZone
 * @returns {string}
 */
function startOfDayUtc(day, timeZone) {
  const utcGuess = Date.parse(`${day}T00:00:00.000Z`);
  const firstOffset = offsetMs(new Date(utcGuess), timeZone);
  let result = utcGuess - firstOffset;
  const correctedOffset = offsetMs(new Date(result), timeZone);
  if (correctedOffset !== firstOffset) {
    result = utcGuess - correctedOffset;
  }
  return new Date(result).toISOString();
}

/**
 * @param {string} day YYYY-MM-DD
 * @param {number} delta
 * @returns {string}
 */
function shiftDay(day, delta) {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, date + delta)).toISOString().slice(0, 10);
}

/**
 * 某個瞬間所屬的當地日界線，轉成 UTC 的閉區間。
 *
 * `to` 是下一天 00:00 的前 1 毫秒，讓既有的 `<= to` 查詢不需改語意。
 *
 * @param {Date} now
 * @param {string} timeZone
 * @returns {{ day: string, from: string, to: string }}
 */
export function dayWindow(now, timeZone) {
  const day = dateInTimeZone(now, timeZone);
  const from = startOfDayUtc(day, timeZone);
  const nextMidnight = Date.parse(startOfDayUtc(shiftDay(day, 1), timeZone));
  return {
    day,
    from,
    to: new Date(nextMidnight - 1).toISOString(),
  };
}
