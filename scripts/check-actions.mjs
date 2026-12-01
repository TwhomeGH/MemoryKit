#!/usr/bin/env node
/**
 * 檢查 GitHub Actions 的 major version 是否已升到 Node 24 runtime。
 *
 * 新增 action 時，把它加到 MINIMUM_MAJOR；否則這個檢查不會知道它該用哪一版。
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const MINIMUM_MAJOR = {
  "actions/checkout": 7,
  "actions/setup-node": 7,
  "actions/setup-python": 7,
  "actions/upload-artifact": 7,
  "actions/configure-pages": 6,
  "actions/upload-pages-artifact": 5,
  "actions/deploy-pages": 5,
};

const root = join(import.meta.dirname, "..", ".github", "workflows");
const files = existsWorkflows(root)
  ? readdirSync(root).filter((name) => /\.ya?ml$/i.test(name))
  : [];
const errors = [];
const warnings = [];

for (const file of files) {
  const text = readFileSync(join(root, file), "utf8");
  for (const match of text.matchAll(
    /^\s*uses:\s*([^@\s#]+)@([^\s#]+)/gm,
  )) {
    const action = match[1];
    const ref = match[2];
    const minimum = MINIMUM_MAJOR[action];
    if (minimum === undefined) continue;
    const major = /^v(\d+)/.exec(ref)?.[1];
    if (major === undefined) {
      warnings.push(`${file}: ${action}@${ref} is not a major tag`);
      continue;
    }
    if (Number(major) < minimum) {
      errors.push(
        `${file}: ${action}@${ref} is below Node 24 major v${minimum}`,
      );
    }
  }
}

for (const warning of warnings) process.stdout.write(`WARN ${warning}\n`);
for (const error of errors) process.stderr.write(`ERROR ${error}\n`);

if (errors.length > 0) {
  process.exitCode = 1;
} else {
  process.stdout.write(
    `actions: OK (${files.length} workflow file${files.length === 1 ? "" : "s"})\n`,
  );
}

function existsWorkflows(path) {
  try {
    readdirSync(path);
    return true;
  } catch {
    return false;
  }
}
