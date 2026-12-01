#!/usr/bin/env node
/**
 * 檢查 TypeDoc 產物與 changelogkit API 掛載設定。
 * 這個檢查需要先跑 `npm run docs:api`（或 `npm run docs:api:check`）。
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const indexPath = join(root, "build", "api", "index.html");
const modules = ["core_src.html", "cli_src.html", "daemon_src.html", "mcp_src.html"];
const errors = [];

if (!existsSync(indexPath)) {
  errors.push("missing build/api/index.html; run npm run docs:api");
} else {
  const index = readFileSync(indexPath, "utf8");
  if (!index.includes("Modules")) {
    errors.push("build/api/index.html does not contain Modules");
  }
}

for (const module of modules) {
  const path = join(root, "build", "api", "modules", module);
  if (!existsSync(path)) errors.push(`missing build/api/modules/${module}`);
}

const coreModule = join(root, "build", "api", "modules", "core_src.html");
if (existsSync(coreModule) && !readFileSync(coreModule, "utf8").includes("MemoryStore")) {
  errors.push("core module page does not contain MemoryStore");
}

const changelogPath = join(root, ".changelog.toml");
if (!existsSync(changelogPath)) {
  errors.push("missing .changelog.toml");
} else {
  const toml = readFileSync(changelogPath, "utf8");
  if (!toml.includes("[[tool.changelog.api]]")) {
    errors.push(".changelog.toml is missing [[tool.changelog.api]]");
  }
  if (!toml.includes('html = "build/api"')) {
    errors.push('.changelog.toml API html is not "build/api"');
  }
  if (!toml.includes('mount = "memorykit"')) {
    errors.push('.changelog.toml API mount is not "memorykit"');
  }
}

if (errors.length > 0) {
  for (const error of errors) process.stderr.write(`ERROR ${error}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("API docs: OK\n");
  process.exitCode = 0;
}
