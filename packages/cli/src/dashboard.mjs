import { ensureDaemon } from "@memorykit/daemon";

/**
 * 透過 daemon 管理 dashboard 配對碼與 devices，避免 CLI 成為第二個 writer。
 *
 * @param {{
 *   dbPath: string,
 *   action?: string,
 *   target?: string | null,
 *   label?: string | null,
 *   ttlMinutes?: number,
 *   replacesDeviceId?: string | null,
 * }} input
 */
export async function runDashboardCommand({
  dbPath,
  action = "devices",
  target = null,
  label = null,
  ttlMinutes = 10,
  replacesDeviceId = null,
  limit = 50,
}) {
  const client = await ensureDaemon({ dbPath });
  try {
    if (action === "pair") {
      const response = await client.write("dashboard.pairing.create", {
        ttlMinutes,
        label,
        replacesDeviceId,
      });
      return { action, ...response.result };
    }
    if (action === "devices" || action === "list") {
      const response = await client.read("dashboard.devices.list", {});
      return { action: "devices", devices: response.result };
    }
    if (action === "audit") {
      const response = await client.read("dashboard.audit.list", { limit });
      return { action: "audit", entries: response.result };
    }
    if (action === "revoke") {
      if (!target) throw new Error("dashboard revoke requires a device id");
      const response = await client.write("dashboard.device.revoke", {
        id: target,
      });
      return { action, ...response.result };
    }
    if (action === "revoke-all") {
      const response = await client.write("dashboard.devices.revoke_all", {});
      return { action, ...response.result };
    }
    throw new Error(`unknown dashboard action: ${action}`);
  } finally {
    client.close();
  }
}

/** @param {Record<string, any>} result */
export function formatDashboardResult(result) {
  if (result.action === "pair") {
    const lines = [
      `Pairing code: ${result.code}`,
      `Expires: ${result.expiresAt}`,
      "Open /pair on the dashboard device and enter this code.",
    ];
    if (result.replacesDeviceId) {
      lines.push(`After pairing, the old device is revoked: ${result.replacesDeviceId}`);
    }
    return `${lines.join("\n")}\n`;
  }
  if (result.action === "devices") {
    if (result.devices.length === 0) return "No dashboard devices.\n";
    const lines = ["ID\tLABEL\tPERMISSIONS\tCREATED\tLAST SEEN\tREVOKED"];
    for (const device of result.devices) {
      lines.push(
        [
          device.id,
          device.label,
          device.permissions,
          device.createdAt,
          device.lastSeenAt ?? "—",
          device.revokedAt ?? "—",
        ].join("\t"),
      );
    }
    return `${lines.join("\n")}\n`;
  }
  if (result.action === "audit") {
    if (result.entries.length === 0) return "No dashboard audit entries.\n";
    const lines = ["AT\tACTION\tOUTCOME\tDEVICE\tCODE\tIP"];
    for (const entry of result.entries) {
      lines.push(
        [
          entry.at,
          entry.action,
          entry.outcome,
          entry.deviceId ?? "—",
          entry.codeId ?? "—",
          entry.ip ?? "—",
        ].join("\t"),
      );
    }
    return `${lines.join("\n")}\n`;
  }
  if (result.action === "revoke") {
    return `Revoked dashboard device: ${result.id}\n`;
  }
  if (result.action === "revoke-all") {
    return `Revoked ${result.revoked} dashboard device(s).\n`;
  }
  return `${JSON.stringify(result, null, 2)}\n`;
}
