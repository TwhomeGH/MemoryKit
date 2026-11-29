import { createSpool, ensureDaemon } from "@memorykit/daemon";

/**
 * 清理 applied_ops；spool 內尚未 replay 的 opId 一律保留。
 *
 * @param {{
 *   dbPath: string,
 *   before: string,
 *   apply?: boolean,
 *   limit?: number,
 * }} input
 */
export async function runAppliedOpsPrune({
  dbPath,
  before,
  apply = false,
  limit = 1000,
}) {
  const protectedIds = createSpool(dbPath)
    .list()
    .map((entry) => entry.opId)
    .filter((id) => typeof id === "string" && id !== "");

  const client = await ensureDaemon({
    dbPath,
    autoStart: process.env.MEMORYKIT_DAEMON_AUTOSTART !== "0",
  });
  try {
    const response = await client.write("applied_ops.prune", {
      before,
      protectOpIds: protectedIds,
      dryRun: !apply,
      limit,
    });
    return response.result;
  } finally {
    client.close();
  }
}

/** @param {Awaited<ReturnType<typeof runAppliedOpsPrune>>} result */
export function formatAppliedOpsPrune(result) {
  const lines = [
    `before: ${result.before}`,
    `dryRun: ${result.dryRun}`,
    `total older rows: ${result.total}`,
    `eligible: ${result.eligible}`,
    `protected by spool: ${result.protected}`,
    `candidates: ${result.candidates.length}`,
    `remaining after limit: ${result.remaining}`,
    `deleted: ${result.deleted}`,
  ];
  for (const candidate of result.candidates) {
    lines.push(
      `  ${candidate.appliedAt} ${candidate.operation} ${candidate.opId} ${candidate.scope ?? ""}`,
    );
  }
  return `${lines.join("\n")}\n`;
}
