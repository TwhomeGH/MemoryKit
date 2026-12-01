#!/usr/bin/env node
/**
 * i18n catalog 檢查：
 * - 所有 locale 與 canonical zh-TW 的 key 集合一致
 * - 沒有空字串
 * - 同名 key 的 {placeholder} 集合一致
 * - dashboard HTML／JS 使用的 key 都存在
 */

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import {
  DEFAULT_LOCALE,
  i18nDirectory,
  SUPPORTED_LOCALES,
} from "@memorykit/core";

const DASHBOARD_DIR = join(
  import.meta.dirname,
  "..",
  "packages",
  "daemon",
  "src",
  "dashboard",
);

function flatten(value, prefix = "", output = new Map()) {
  for (const [key, entry] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      flatten(entry, path, output);
    } else {
      output.set(path, entry);
    }
  }
  return output;
}

function placeholders(value) {
  return [...String(value).matchAll(/\{(\w+)\}/g)]
    .map((match) => match[1])
    .sort();
}

function readCatalog(locale) {
  return JSON.parse(
    readFileSync(join(i18nDirectory, `${locale}.json`), "utf8"),
  );
}

function sourceKeys() {
  const keys = new Map();
  const files = readdirSync(DASHBOARD_DIR).filter(
    (name) => name.endsWith(".html") || name.endsWith(".js"),
  );
  for (const file of files) {
    const text = readFileSync(join(DASHBOARD_DIR, file), "utf8");
    for (const match of text.matchAll(
      /(?:data-i18n(?:-title|-aria-label|-placeholder)?="([^"]+)"|t\("([^"]+)")/g,
    )) {
      const key = match[1] ?? match[2];
      if (!key || !key.startsWith("dashboard.")) continue;
      keys.set(key, file);
    }
  }
  return keys;
}

function main() {
  const json = process.argv.includes("--json");
  const canonical = flatten(readCatalog(DEFAULT_LOCALE));
  const errors = [];
  const warnings = [];

  for (const locale of SUPPORTED_LOCALES) {
    const catalog = flatten(readCatalog(locale));
    const missing = [...canonical.keys()].filter((key) => !catalog.has(key));
    const extra = [...catalog.keys()].filter((key) => !canonical.has(key));
    for (const key of missing) errors.push(`${locale}: missing key ${key}`);
    for (const key of extra) errors.push(`${locale}: extra key ${key}`);
    for (const [key, value] of catalog) {
      if (typeof value !== "string" || value.trim() === "") {
        errors.push(`${locale}: empty value ${key}`);
        continue;
      }
      const expected = placeholders(canonical.get(key) ?? "");
      const actual = placeholders(value);
      if (expected.join(",") !== actual.join(",")) {
        errors.push(
          `${locale}: placeholder mismatch ${key} (${expected.join(",") || "none"} != ${actual.join(",") || "none"})`,
        );
      }
    }
  }

  for (const [key, file] of sourceKeys()) {
    if (!canonical.has(key)) {
      errors.push(`${file}: used key not in ${DEFAULT_LOCALE}: ${key}`);
    }
  }

  if (json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          locales: SUPPORTED_LOCALES,
          canonicalKeys: canonical.size,
          errors,
          warnings,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    process.stdout.write(
      `i18n: ${SUPPORTED_LOCALES.length} locales, ${canonical.size} canonical keys\n`,
    );
    for (const error of errors) process.stderr.write(`ERROR ${error}\n`);
    for (const warning of warnings) process.stdout.write(`WARN ${warning}\n`);
    if (errors.length === 0) process.stdout.write("i18n: OK\n");
  }
  process.exitCode = errors.length === 0 ? 0 : 1;
}

main();
