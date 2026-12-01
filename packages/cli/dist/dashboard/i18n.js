const DEFAULT_LOCALE = "zh-TW";
const SUPPORTED = ["zh-TW", "en"];

let catalog = {};
let fallback = {};
let locale = DEFAULT_LOCALE;

function normalize(value) {
  const text = String(value ?? "").trim().replace("_", "-").toLowerCase();
  if (text === "zh-tw" || text === "zh-hant" || text.startsWith("zh-hant-")) return "zh-TW";
  if (text === "zh" || text === "zh-cn" || text === "zh-hans" || text.startsWith("zh-hans-")) return "zh-TW";
  if (text === "en" || text.startsWith("en-")) return "en";
  return null;
}

/**
 * 優先序：?lang= → localStorage → navigator.languages → zh-TW。
 */
export function resolveLocale() {
  const query = new URLSearchParams(location.search).get("lang");
  const stored = localStorage.getItem("memorykit.locale");
  for (const candidate of [query, stored]) {
    const resolved = normalize(candidate);
    if (resolved) return resolved;
  }
  for (const candidate of navigator.languages ?? [navigator.language]) {
    const resolved = normalize(candidate);
    if (resolved) return resolved;
  }
  return DEFAULT_LOCALE;
}

async function fetchCatalog(name) {
  const response = await fetch(`/assets/i18n/${name}.json`, {
    headers: { accept: "application/json" },
  });
  if (!response.ok) throw new Error(`catalog ${name}: HTTP ${response.status}`);
  return response.json();
}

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

function lookup(source, key) {
  return key.split(".").reduce((value, part) => {
    if (!value || typeof value !== "object") return undefined;
    return value[part];
  }, source);
}

function format(text, params) {
  return text.replace(/\{(\w+)\}/g, (match, name) =>
    params[name] === undefined ? match : String(params[name]),
  );
}

export async function loadI18n() {
  locale = resolveLocale();
  const [base, target] = await Promise.all([
    fetchCatalog(DEFAULT_LOCALE),
    fetchCatalog(locale),
  ]);
  fallback = base;
  catalog = merge(base, target);
  document.documentElement.lang = locale;
  return locale;
}

export function currentLocale() {
  return locale;
}

export function setLocale(value) {
  if (value === "auto") {
    localStorage.removeItem("memorykit.locale");
  } else if (SUPPORTED.includes(value)) {
    localStorage.setItem("memorykit.locale", value);
  }
  // ?lang= 優先於 localStorage；切換後要移除，否則重新載入會回到舊值。
  const url = new URL(location.href);
  if (url.searchParams.has("lang")) {
    url.searchParams.delete("lang");
    history.replaceState(null, "", url);
  }
  location.reload();
}

export function t(key, params = {}) {
  const value = lookup(catalog, key) ?? lookup(fallback, key);
  return typeof value === "string" ? format(value, params) : key;
}

export function applyI18n(root = document) {
  for (const element of root.querySelectorAll("[data-i18n]")) {
    element.textContent = t(element.dataset.i18n);
  }
  for (const element of root.querySelectorAll("[data-i18n-title]")) {
    element.title = t(element.dataset.i18nTitle);
  }
  for (const element of root.querySelectorAll("[data-i18n-aria-label]")) {
    element.setAttribute("aria-label", t(element.dataset.i18nAriaLabel));
  }
  for (const element of root.querySelectorAll("[data-i18n-placeholder]")) {
    element.placeholder = t(element.dataset.i18nPlaceholder);
  }
}

export function setupLocaleSelector(select) {
  if (!select) return;
  const stored = localStorage.getItem("memorykit.locale");
  select.value = stored && SUPPORTED.includes(stored) ? stored : "auto";
  select.addEventListener("change", () => setLocale(select.value));
}
