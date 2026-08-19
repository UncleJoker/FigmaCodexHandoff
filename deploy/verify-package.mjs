// Verifies every packaged payload before Codex installs or executes it.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, "package-manifest.json"), "utf8"));
for (const entry of manifest.files) {
  const filePath = path.join(packageRoot, entry.path);
  if (!fs.existsSync(filePath)) throw new Error(`交付包缺少文件：${entry.path}`);
  const digest = crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  if (digest !== entry.sha256) throw new Error(`SHA-256 不匹配：${entry.path}`);
}
console.log(`交付包校验通过：${manifest.files.length} 个文件。`);
