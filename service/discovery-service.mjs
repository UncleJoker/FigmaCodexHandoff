// Performs metadata-only Figma discovery and delegates changed files to the local capture queue.
import { loadConfig, requireFigmaToken } from "./config.mjs";
import { createCaptureJobs } from "./capture-queue-service.mjs";
import { dbAll, dbGet, dbRun } from "./database.mjs";
import { FigmaClient } from "./figma-client.mjs";
import { classifyFileForSync } from "./sync-cutoff.mjs";

let activeDiscoveryPromise = null;

function directFileKeys(config, discoveredKeys) {
  return [...new Set(config.fileKeys ?? [])].filter((fileKey) => !discoveredKeys.has(fileKey));
}

async function discoverVisibleFiles(client, config, now) {
  const discovered = [];
  if (config.teamId) {
    const projects = await client.getTeamProjects(config.teamId);
    for (const project of projects.projects ?? []) {
      dbRun(
        `INSERT INTO projects(id, name, last_seen_at) VALUES(?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, last_seen_at = excluded.last_seen_at`,
        [project.id, project.name, now],
      );
      const files = await client.getProjectFiles(project.id);
      for (const file of files.files ?? []) {
        if (file.editorType && file.editorType !== "figma") continue;
        discovered.push({ ...file, projectId: project.id });
      }
    }
  }

  const knownKeys = new Set(discovered.map((file) => file.key));
  const supplementalKeys = directFileKeys(config, knownKeys);
  if (supplementalKeys.length) {
    const projectId = config.teamId ? "account-visible-files" : "direct-figma-files";
    const projectName = config.teamId ? "账号可见文件（Drafts / 直接共享）" : "直接链接的 Figma 文件";
    dbRun(
      `INSERT INTO projects(id, name, last_seen_at) VALUES(?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, last_seen_at = excluded.last_seen_at`,
      [projectId, projectName, now],
    );
    for (const fileKey of supplementalKeys) {
      const metadataPayload = await client.getFileMetadata(fileKey);
      const metadata = metadataPayload.file ?? {};
      if (metadata.editorType && metadata.editorType !== "figma") continue;
      discovered.push({
        key: fileKey,
        name: metadata.name ?? fileKey,
        last_modified: metadata.last_touched_at ?? metadata.lastModified ?? metadata.version ?? null,
        projectId,
      });
    }
  }
  return discovered;
}

async function executeDiscovery() {
  const config = loadConfig();
  const client = new FigmaClient(requireFigmaToken());
  const startedAt = new Date().toISOString();
  const run = dbRun(
    "INSERT INTO sync_runs(started_at, status, progress_message) VALUES(?, 'running', '正在检查 Figma 文件变化')",
    [startedAt],
  );
  let changedFiles = 0;
  let filteredFiles = 0;
  try {
    const discovered = await discoverVisibleFiles(client, config, startedAt);
    const seenKeys = new Set(discovered.map((file) => file.key));
    dbRun("UPDATE sync_runs SET discovered_files = ?, progress_message = ? WHERE id = ?",
      [discovered.length, `已发现 ${discovered.length} 个文件，正在比较修改时间`, run.lastInsertRowid]);

    for (const file of discovered) {
      const existing = dbGet("SELECT * FROM files WHERE file_key = ?", [file.key]);
      const classification = classifyFileForSync(file, config);
      if (!classification.allowed) filteredFiles += 1;
      const status = classification.allowed ? (existing?.status === "empty" ? "empty" : "active") : "out_of_range";
      dbRun(
        `INSERT INTO files(file_key, project_id, name, status, pending_last_modified)
         VALUES(?, ?, ?, ?, ?)
         ON CONFLICT(file_key) DO UPDATE SET project_id = excluded.project_id, name = excluded.name,
           status = excluded.status, pending_last_modified = excluded.pending_last_modified`,
        [file.key, file.projectId, file.name, status, file.last_modified ?? null],
      );
      if (!classification.allowed) continue;
      if (existing?.last_modified === file.last_modified || existing?.pending_last_modified === file.last_modified) continue;
      changedFiles += 1;
      createCaptureJobs({ scopeType: "file", fileKey: file.key, priority: 10, source: "automatic-discovery" });
    }

    for (const existing of dbAll("SELECT file_key FROM files WHERE status = 'active'")) {
      if (!seenKeys.has(existing.file_key)) dbRun("UPDATE files SET status = 'archived' WHERE file_key = ?", [existing.file_key]);
    }
    const completedAt = new Date().toISOString();
    dbRun(
      `UPDATE sync_runs SET completed_at = ?, status = 'complete', discovered_files = ?, changed_files = ?,
        filtered_files = ?, progress_message = ? WHERE id = ?`,
      [completedAt, discovered.length, changedFiles, filteredFiles,
        changedFiles ? `发现 ${changedFiles} 个变化文件，已加入本地采集队列` : "文件检查完成，没有新的变化", run.lastInsertRowid],
    );
    return { discoveredFilesCount: discovered.length, changedFilesCount: changedFiles, changedScreensCount: 0 };
  } catch (error) {
    dbRun(
      "UPDATE sync_runs SET completed_at = ?, status = 'failed', error_message = ? WHERE id = ?",
      [new Date().toISOString(), String(error.message).slice(0, 1000), run.lastInsertRowid],
    );
    throw error;
  }
}

export function runDiscovery() {
  if (!activeDiscoveryPromise) {
    activeDiscoveryPromise = executeDiscovery().finally(() => { activeDiscoveryPromise = null; });
  }
  return activeDiscoveryPromise;
}

export function isDiscoveryRunning() {
  return Boolean(activeDiscoveryPromise);
}
