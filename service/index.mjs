// Starts the local API and schedules one serialized incremental sync every ten minutes.
import fs from "node:fs";
import { loadConfig, readKeychainSecret } from "./config.mjs";
import { createHandoffServer } from "./server.mjs";
import { runDiscovery } from "./discovery-service.mjs";
import { aiContextsDirectory, assetsDirectory, bundlesDirectory, contextsDirectory, groupBundlesDirectory, groupPreviewsDirectory, logsDirectory, previewsDirectory, snapshotsDirectory } from "./paths.mjs";
import { migratePageStorageIfIdle } from "./storage-layout.mjs";
import { regroupAllFiles } from "./design-groups.mjs";
import { dbRun } from "./database.mjs";
import { backfillElementLocations } from "./figma-link-service.mjs";

for (const directory of [aiContextsDirectory, assetsDirectory, bundlesDirectory, contextsDirectory, groupBundlesDirectory, groupPreviewsDirectory, logsDirectory, previewsDirectory, snapshotsDirectory]) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
}

const migration = migratePageStorageIfIdle();
if (!migration.migrated && migration.reason === "sync-running") {
  console.log("Page storage migration deferred until the active sync completes.");
}
regroupAllFiles();
const indexedScreens = backfillElementLocations();
if (indexedScreens > 0) console.log(`Indexed Figma element locations for ${indexedScreens} existing screens.`);
dbRun(
  `UPDATE sync_runs SET completed_at = ?, status = 'failed', error_message = ?
   WHERE status = 'running' AND completed_at IS NULL`,
  [new Date().toISOString(), "服务重启时任务尚未完成，已保留成功写入的数据。"],
);

const config = loadConfig({ required: false });
const server = createHandoffServer();
server.listen(config.servicePort, "127.0.0.1", () => {
  console.log(`Figma Codex Handoff API listening on http://127.0.0.1:${config.servicePort}`);
});

function scheduleSync() {
  const runtimeConfig = loadConfig({ required: false });
  if (runtimeConfig.captureMode === "figma-plugin") return;
  if ((!runtimeConfig.teamId && !runtimeConfig.fileKeys?.length) || !readKeychainSecret("figma-pat")) return;
  runDiscovery().catch((error) => console.error(`Discovery failed: ${error.message}`));
}

// Delay account-wide discovery until the first interval so Page/group refreshes can be requested after startup.
const interval = setInterval(scheduleSync, Math.max(1, config.syncIntervalMinutes) * 60_000);
interval.unref();

function shutdown() {
  clearInterval(interval);
  server.close(() => process.exit(0));
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
