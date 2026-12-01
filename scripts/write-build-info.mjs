import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

function arg(name, fallback = null) {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1] ?? fallback;
}

function git(args, cwd) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

const packageDir = resolve(arg("--package", process.cwd()));
const outPath = resolve(arg("--out", join(packageDir, "dist", "build-info.json")));
const pkg = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
const repoRoot = git(["rev-parse", "--show-toplevel"], packageDir) ?? packageDir;
const revision = git(["rev-parse", "HEAD"], repoRoot);
const status = git(["status", "--porcelain", "--untracked-files=no"], repoRoot);
const dirty = status !== null && status.length > 0;
const sourceDateEpoch = process.env.SOURCE_DATE_EPOCH;
const builtAt = sourceDateEpoch
  ? new Date(Number(sourceDateEpoch) * 1000).toISOString()
  : new Date().toISOString();

let mcpProtocolVersion = null;
let mcpSdkVersion = null;
try {
  const mcp = await import("@modelcontextprotocol/sdk/types.js");
  mcpProtocolVersion = mcp.LATEST_PROTOCOL_VERSION ?? null;
  const sdk = JSON.parse(
    readFileSync(
      resolve(repoRoot, "node_modules", "@modelcontextprotocol", "sdk", "package.json"),
      "utf8",
    ),
  );
  mcpSdkVersion = sdk.version ?? null;
} catch {
  // MCP 不是 CLI 的 runtime 依賴；缺 SDK 時只省略 protocol 欄位。
}

const info = {
  package: pkg.name,
  version: pkg.version,
  channel: process.env.MEMORYKIT_BUILD_CHANNEL ?? (dirty ? "local-dev" : "local"),
  revision,
  dirty,
  builtAt,
  mcpProtocolVersion,
  mcpSdkVersion,
};

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, `${JSON.stringify(info, null, 2)}\n`);
process.stdout.write(
  `build info: ${pkg.name} ${pkg.version} ${revision ?? "unknown"}${dirty ? " (dirty)" : ""}\n`,
);
