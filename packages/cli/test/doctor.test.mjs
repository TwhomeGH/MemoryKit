import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { MemoryStore } from "@memorykit/core";

import { formatDoctor, runDoctor } from "../src/doctor.mjs";

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "memorykit-doctor-"));
  const repo = join(root, "demo");
  mkdirSync(join(repo, ".git"), { recursive: true });

  const dbPath = join(root, "memory.db");
  const store = new MemoryStore({ path: dbPath });
  store.writeFact({
    scope: "project:demo",
    subject: "storage",
    predicate: "engine",
    value: "sqlite",
  });
  store.recordArchive({
    at: new Date().toISOString(),
    path: join(root, "archive"),
    hash: "test",
  });
  store.close();

  const codexHome = join(root, "codex");
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(
    join(codexHome, "AGENTS.md"),
    "## MemoryKit\n- call memory_session_end with a summary\n",
  );
  writeFileSync(
    join(root, "AGENTS.md"),
    "## MemoryKit\n- call memory_session_end with a summary\n",
  );
  const mcpScript = join(root, "index.mjs");
  writeFileSync(mcpScript, "");
  const startWrapper = join(root, "codex-session-start.cmd");
  const hookWrapper = join(root, "codex-hook.cmd");
  writeFileSync(startWrapper, "@echo off\n");
  writeFileSync(hookWrapper, "@echo off\n");

  return {
    root,
    repo,
    dbPath,
    codexHome,
    mcpScript,
    startWrapper,
    hookWrapper,
    opencodeConfig: join(root, "opencode.jsonc"),
    pluginPath: join(root, "opencode-plugin"),
  };
}

function writeCodexConfig(fixture, { project = null } = {}) {
  const projectLine = project ? `MEMORYKIT_PROJECT = '${project}'\n` : "";
  writeFileSync(
    join(fixture.codexHome, "config.toml"),
    [
      "[mcp_servers.memorykit]",
      `command = '${process.execPath}'`,
      `args = ['${fixture.mcpScript}']`,
      "",
      "[mcp_servers.memorykit.env]",
      `MEMORYKIT_DB = '${fixture.dbPath}'`,
      projectLine,
    ].join("\n"),
  );
}

function writeHooks(fixture) {
  const handler = (wrapper) => [
    {
      type: "command",
      command: `cmd /d /s /c "${wrapper}"`,
    },
  ];
  writeFileSync(
    join(fixture.codexHome, "hooks.json"),
    JSON.stringify(
      {
        hooks: {
          SessionStart: [
            {
              hooks: [
                {
                  type: "command",
                  command: "python.exe C:\\Users\\me\\.codex\\runlog\\codex-runlog-hook.py",
                },
              ],
            },
            { hooks: handler(fixture.startWrapper) },
          ],
          Stop: [{ hooks: handler(fixture.hookWrapper) }],
          SessionEnd: [
            {
              hooks: [
                {
                  type: "command",
                  command: "python.exe C:\\Users\\me\\.codex\\runlog\\codex-runlog-hook.py",
                },
              ],
            },
            { hooks: handler(fixture.hookWrapper) },
          ],
        },
      },
      null,
      2,
    ),
  );
}

function writeOpencodeConfig(fixture, { project = null } = {}) {
  mkdirSync(fixture.pluginPath, { recursive: true });
  writeFileSync(
    fixture.opencodeConfig,
    JSON.stringify(
      {
        mcp: {
          memorykit: {
            type: "local",
            environment: {
              MEMORYKIT_DB: fixture.dbPath,
              ...(project ? { MEMORYKIT_PROJECT: project } : {}),
            },
          },
        },
        plugins: [{ package: fixture.pluginPath }],
      },
      null,
      2,
    ),
  );
}

function statusOf(report, id) {
  return report.checks.find((entry) => entry.id === id)?.status;
}

test("doctor 對健康設定回報 no fail", () => {
  const fixture = createFixture();
  try {
    writeCodexConfig(fixture);
    writeHooks(fixture);
    writeOpencodeConfig(fixture);

    const report = runDoctor({
      dbPath: fixture.dbPath,
      cwd: fixture.repo,
      env: { MEMORYKIT_DB: fixture.dbPath },
      codexHome: fixture.codexHome,
      opencodeConfig: fixture.opencodeConfig,
    });

    assert.equal(report.ok, true);
    assert.equal(report.scope, "project:demo");
    assert.equal(statusOf(report, "db.schema"), "ok");
    assert.equal(statusOf(report, "db.size"), "ok");
    assert.equal(statusOf(report, "archive.age"), "ok");
    assert.equal(statusOf(report, "scope.data"), "ok");
    assert.equal(statusOf(report, "codex.mcp"), "ok");
    assert.equal(statusOf(report, "codex.instructions"), "ok");
    assert.equal(statusOf(report, "codex.hook.Stop"), "ok");
    assert.equal(statusOf(report, "opencode.plugin"), "ok");
    assert.equal(statusOf(report, "opencode.instructions"), "ok");
    assert.match(formatDoctor(report), /MemoryKit doctor/);
    assert.match(formatDoctor(report), /0 fail/);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("doctor 會抓到固定 scope 與缺少 DB", () => {
  const fixture = createFixture();
  try {
    writeCodexConfig(fixture, { project: "project:MemoryKit" });
    writeHooks(fixture);
    writeOpencodeConfig(fixture, { project: "project:MemoryKit" });

    const report = runDoctor({
      dbPath: fixture.dbPath,
      cwd: fixture.repo,
      env: {
        MEMORYKIT_DB: fixture.dbPath,
        MEMORYKIT_PROJECT: "project:pinned",
      },
      codexHome: fixture.codexHome,
      opencodeConfig: fixture.opencodeConfig,
    });

    assert.equal(statusOf(report, "scope.override"), "warn");
    assert.equal(statusOf(report, "codex.scope"), "warn");
    assert.equal(statusOf(report, "opencode.scope"), "warn");
    assert.equal(report.ok, true, "warnings 不應讓 doctor 失敗");

    const missing = runDoctor({
      dbPath: join(fixture.root, "missing.db"),
      cwd: fixture.repo,
      env: {},
      codexHome: fixture.codexHome,
      opencodeConfig: fixture.opencodeConfig,
    });
    assert.equal(missing.ok, false);
    assert.equal(statusOf(missing, "db.exists"), "fail");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
