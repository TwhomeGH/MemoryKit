import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const CANDIDATES = [
  new URL("./build-info.json", import.meta.url),
  new URL("../../cli/dist/build-info.json", import.meta.url),
];

/**
 * 讀取 daemon 所屬 build 的 metadata。
 *
 * bundle 會把自己旁邊的 build-info.json 包進去；從 workspace 直接跑 daemon 時，
 * fallback 到 CLI 的 dist/build-info.json。找不到時回傳 null，不猜版本。
 */
export function readBuildInfo() {
  for (let index = 0; index < CANDIDATES.length; index += 1) {
    const url = CANDIDATES[index];
    try {
      if (!existsSync(fileURLToPath(url))) continue;
      const info = JSON.parse(readFileSync(url, "utf8"));
      return {
        source: index === 0 ? "bundle" : "workspace",
        info,
      };
    } catch {
      // 壞掉的 build-info 不影響 daemon；換下一個候選。
    }
  }
  return { source: null, info: null };
}
