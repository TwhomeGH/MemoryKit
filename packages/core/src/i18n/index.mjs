import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

// bundle 後 here 會是 dist；開發時 here 是 core/src/i18n。
// 兩者都要能用，且不得依賴 npm link 或 workspace 絕對路徑。
const candidates = [
  join(here, "lang"),
  join(here, "..", "..", "core", "src", "i18n", "lang"),
];

export const i18nDirectory =
  candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
export const DEFAULT_LOCALE = "zh-TW";
export const SUPPORTED_LOCALES = ["zh-TW", "en"];

const cache = new Map();

/**
 * 把瀏覽器／CLI 的 locale 正規化成支援的 catalog。
 *
 * @param {string | null | undefined} value
 * @returns {"zh-TW" | "en"}
 */
export function resolveLocale(value) {
  const text = String(value ?? "").trim();
  if (text === "") return DEFAULT_LOCALE;
  const normalized = text.replace("_", "-").toLowerCase();
  if (normalized === "zh-tw" || normalized === "zh-hant" || normalized.startsWith("zh-hant-")) {
    return "zh-TW";
  }
  if (normalized === "zh" || normalized === "zh-cn" || normalized === "zh-hans" || normalized.startsWith("zh-hans-")) {
    return "zh-TW";
  }
  if (normalized === "en" || normalized.startsWith("en-")) return "en";
  const exact = SUPPORTED_LOCALES.find((locale) => locale.toLowerCase() === normalized);
  return exact ?? DEFAULT_LOCALE;
}

/** @param {string} locale */
function readCatalog(locale) {
  if (!cache.has(locale)) {
    cache.set(
      locale,
      JSON.parse(readFileSync(join(i18nDirectory, `${locale}.json`), "utf8")),
    );
  }
  return cache.get(locale);
}

/** @param {Record<string, unknown>} base @param {Record<string, unknown>} override */
function merge(base, override) {
  const output = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      base[key] &&
      typeof base[key] === "object" &&
      !Array.isArray(base[key])
    ) {
      output[key] = merge(base[key], value);
    } else {
      output[key] = value;
    }
  }
  return output;
}

/**
 * 讀取 locale，並補上 zh-TW 的缺鍵。
 *
 * @param {string | null | undefined} locale
 */
export function loadCatalog(locale = DEFAULT_LOCALE) {
  const resolved = resolveLocale(locale);
  return merge(readCatalog(DEFAULT_LOCALE), readCatalog(resolved));
}

/** @param {Record<string, unknown>} catalog @param {string} key */
function lookup(catalog, key) {
  return key.split(".").reduce((value, part) => {
    if (!value || typeof value !== "object") return undefined;
    return value[part];
  }, catalog);
}

/** @param {string} text @param {Record<string, unknown>} params */
function format(text, params) {
  return text.replace(/\{(\w+)\}/g, (match, name) =>
    params[name] === undefined ? match : String(params[name]),
  );
}

/**
 * 建立同步 translator；缺 key 時依序回退到 zh-TW 與 key 本身。
 *
 * @param {string | null | undefined} locale
 */
export function createTranslator(locale = DEFAULT_LOCALE) {
  const resolved = resolveLocale(locale);
  const catalog = loadCatalog(resolved);
  const fallback = readCatalog(DEFAULT_LOCALE);
  return (key, params = {}) => {
    const value = lookup(catalog, key) ?? lookup(fallback, key);
    return typeof value === "string" ? format(value, params) : key;
  };
}
