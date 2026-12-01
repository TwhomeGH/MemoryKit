#!/usr/bin/env node
import { homedir } from "node:os";
import { join } from "node:path";

import { connectDaemon } from "./client.mjs";
import { startDaemon } from "./server.mjs";

const [command = "status", ...rest] = process.argv.slice(2);
const options = parseOptions(rest);

function parseOptions(args) {
  const out = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith("--")) continue;
    const [name, inline] = arg.slice(2).split("=", 2);
    if (inline !== undefined) {
      out[name] = inline;
    } else {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        out[name] = true;
      } else {
        out[name] = value;
        index += 1;
      }
    }
  }
  return out;
}

function dbPath() {
  return options.db || process.env.MEMORYKIT_DB || join(homedir(), ".memorykit", "memory.db");
}

function fail(error) {
  process.stderr.write(`memorykit-daemon: ${error.message}\n`);
  process.exitCode = 1;
}

async function main() {
  const db = dbPath();

  if (command === "start") {
    const spoolLimitMb = Number(
      options["spool-limit-mb"] || process.env.MEMORYKIT_SPOOL_LIMIT_MB || 64,
    );
    const httpEnabled =
      options["no-http"] !== true && process.env.MEMORYKIT_HTTP !== "0";
    const httpPort = Number(
      options["http-port"] || process.env.MEMORYKIT_DASHBOARD_PORT || 19322,
    );
    const httpHost = options.lan
      ? "0.0.0.0"
      : options["http-host"] ||
        process.env.MEMORYKIT_DASHBOARD_HOST ||
        "127.0.0.1";
    const httpLocalTrust =
      options["no-local-trust"] !== true &&
      process.env.MEMORYKIT_DASHBOARD_LOCAL_TRUST !== "0";
    const httpTrustProxy =
      options["trust-proxy"] === true ||
      process.env.MEMORYKIT_DASHBOARD_TRUST_PROXY === "1";
    const daemon = await startDaemon({
      dbPath: db,
      queueLimit: Number(options["queue-limit"] || 1000),
      spoolLimitBytes: Math.round(spoolLimitMb * 1024 * 1024),
      httpEnabled,
      httpHost,
      httpPort,
      httpLocalTrust,
      httpTrustProxy,
    });
    process.stdout.write(
      `${JSON.stringify(
        {
          endpoint: daemon.endpoint,
          instanceId: daemon.instanceId,
          pid: daemon.pid,
          db,
          http: daemon.http(),
        },
        null,
        2,
      )}\n`,
    );
    const stop = async () => {
      await daemon.close();
      process.exit(0);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    return;
  }

  if (command === "stop") {
    const client = await connectDaemon({ dbPath: db });
    await client.shutdown();
    client.close();
    process.stdout.write("stopped\n");
    return;
  }

  const client = await connectDaemon({ dbPath: db });
  try {
    if (command === "status") {
      const response = await client.status();
      process.stdout.write(`${JSON.stringify(response.result, null, 2)}\n`);
    } else if (command === "pending") {
      const response = await client.pending(options.scope || null);
      process.stdout.write(`${JSON.stringify(response.result, null, 2)}\n`);
    } else {
      throw new Error(`unknown command: ${command}`);
    }
  } finally {
    client.close();
  }
}

main().catch(fail);
