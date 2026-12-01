import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

const root = join(import.meta.dirname, "..");
const outIndex = process.argv.indexOf("--out");
const outDir = outIndex === -1 ? join(root, "packages", "cli", "dist") : process.argv[outIndex + 1];

const assets = [
  {
    from: join(root, "packages", "daemon", "src", "dashboard"),
    to: join(outDir, "dashboard"),
  },
  {
    from: join(root, "packages", "core", "src", "i18n", "lang"),
    to: join(outDir, "lang"),
  },
];

for (const asset of assets) {
  if (!existsSync(asset.from)) {
    process.stderr.write(`cli assets: missing source ${asset.from}\n`);
    process.exit(1);
  }
  rmSync(asset.to, { recursive: true, force: true });
  mkdirSync(dirname(asset.to), { recursive: true });
  cpSync(asset.from, asset.to, { recursive: true });
}

process.stdout.write(`cli assets: dashboard + i18n copied to ${outDir}\n`);
