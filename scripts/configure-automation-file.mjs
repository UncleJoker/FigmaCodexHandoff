// Pauses or resumes automatic Figma file switching without changing queued jobs.
import fs from "node:fs";
import { localConfigPath } from "../service/paths.mjs";

const [action, fileKey] = process.argv.slice(2);
if (!['pause', 'resume'].includes(action) || !/^[A-Za-z0-9]+$/.test(fileKey ?? "")) {
  console.error("用法：npm run config:automation-file -- pause|resume FILE_KEY");
  process.exit(1);
}
if (!fs.existsSync(localConfigPath)) throw new Error("尚未配置，请先运行 npm run setup。");

const config = JSON.parse(fs.readFileSync(localConfigPath, "utf8"));
const pausedFileKeys = new Set((config.captureAutomationPausedFileKeys ?? []).map(String));
if (action === "pause") pausedFileKeys.add(fileKey);
else pausedFileKeys.delete(fileKey);
config.captureAutomationPausedFileKeys = [...pausedFileKeys].sort();

const temporaryPath = `${localConfigPath}.tmp-${process.pid}`;
fs.writeFileSync(temporaryPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
fs.renameSync(temporaryPath, localConfigPath);
console.log(`${action === "pause" ? "已暂缓" : "已恢复"}自动打开 Figma 文件：${fileKey}`);
