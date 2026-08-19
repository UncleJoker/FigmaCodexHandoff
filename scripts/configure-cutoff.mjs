// Updates only the non-secret file synchronization boundary in the local configuration.
import fs from "node:fs";
import { localConfigPath } from "../service/paths.mjs";
import { parseSyncCutoffDate } from "../service/sync-cutoff.mjs";

const cutoffDate = process.argv[2];
if (!cutoffDate) {
  console.error("用法：npm run config:cutoff -- YYYY-MM-DD");
  process.exit(1);
}
parseSyncCutoffDate(cutoffDate);
if (!fs.existsSync(localConfigPath)) {
  console.error("尚未配置，请先运行 npm run setup。");
  process.exit(1);
}
const config = JSON.parse(fs.readFileSync(localConfigPath, "utf8"));
config.syncCutoffDate = cutoffDate;
fs.writeFileSync(localConfigPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
console.log(`同步起始日期已更新为 ${cutoffDate}（Asia/Shanghai）。`);
