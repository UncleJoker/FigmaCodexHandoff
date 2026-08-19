// Imports one open Figma Desktop document without replacing unrelated REST-synchronized data.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { dbGet, dbRun, withTransaction } from "./database.mjs";
import { regroupFile } from "./design-groups.mjs";
import { assetsDirectory, resolveProjectPath, toStoredPath } from "./paths.mjs";
import { acquireSyncLock, publishHydratedItem, releaseSyncLock } from "./sync-service.mjs";

const sessionLifetimeMs = 30 * 60_000;
let activeSession = null;

function requireText(value, fieldName) {
  const normalized = String(value ?? "").trim();
  if (!normalized) throw new Error(`缺少 ${fieldName}。`);
  return normalized;
}

function assertSession(sessionId) {
  if (!activeSession || activeSession.id !== sessionId) throw new Error("本地采集会话不存在或已经结束。");
  activeSession.lastSeenAt = Date.now();
  clearTimeout(activeSession.timeout);
  activeSession.timeout = scheduleExpiry(sessionId);
  return activeSession;
}

function endActiveSession() {
  if (!activeSession) return;
  clearTimeout(activeSession.timeout);
  activeSession = null;
  releaseSyncLock();
}

function scheduleExpiry(sessionId) {
  const timeout = setTimeout(() => {
    if (activeSession?.id !== sessionId) return;
    const runId = activeSession.runId;
    dbRun(
      `UPDATE sync_runs SET completed_at = ?, status = 'partial', progress_message = ?, error_message = ?
       WHERE id = ? AND status = 'running'`,
      [new Date().toISOString(), "本地采集会话超时，已保留成功数据", "30 分钟未收到新的采集数据。", runId],
    );
    endActiveSession();
  }, sessionLifetimeMs);
  timeout.unref();
  return timeout;
}

function dataUrl(mimeType, base64) {
  if (!base64) return null;
  return `data:${mimeType};base64,${base64}`;
}

function extensionForAsset(asset) {
  if (asset.format === "svg") return "svg";
  const bytes = asset.base64 ? Buffer.from(asset.base64, "base64") : null;
  if (bytes?.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "png";
  if (bytes?.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return "jpg";
  return "bin";
}

function persistVectorAssets(exportedAssets = []) {
  const records = [];
  fs.mkdirSync(assetsDirectory, { recursive: true, mode: 0o700 });
  for (const asset of exportedAssets) {
    const bytes = asset.format === "svg"
      ? Buffer.from(String(asset.text ?? ""), "utf8")
      : Buffer.from(String(asset.base64 ?? ""), "base64");
    if (!bytes.length) continue;
    const hash = crypto.createHash("sha256").update(bytes).digest("hex");
    const extension = extensionForAsset(asset);
    const destination = path.join(assetsDirectory, `${hash}.${extension}`);
    if (!fs.existsSync(destination)) fs.writeFileSync(destination, bytes, { mode: 0o600 });
    records.push({
      nodeId: asset.nodeId,
      name: asset.name,
      type: asset.type,
      format: asset.format,
      path: toStoredPath(destination),
      sha256: hash,
      byteSize: bytes.length,
    });
  }
  return records;
}

function attachVectorAssets(screenId, assetRecords) {
  if (!assetRecords.length) return;
  const screen = dbGet("SELECT context_path FROM screens WHERE screen_id = ?", [screenId]);
  const contextPath = resolveProjectPath(screen?.context_path);
  if (!contextPath || !fs.existsSync(contextPath)) return;
  const context = JSON.parse(fs.readFileSync(contextPath, "utf8"));
  const recordsByNode = new Map(assetRecords.map((asset) => [asset.nodeId, asset]));
  context.elementAssets = (context.elementAssets ?? []).map((elementAsset) => ({
    ...elementAsset,
    ...(recordsByNode.get(elementAsset.nodeId) ?? {}),
  }));
  const temporaryPath = `${contextPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temporaryPath, JSON.stringify(context), { mode: 0o600 });
  fs.renameSync(temporaryPath, contextPath);
}

export function beginLocalImport(payload) {
  if (activeSession) throw new Error("已有 Figma Desktop 本地采集正在运行。");
  const fileKey = requireText(payload.fileKey, "Figma File Key");
  if (!/^[A-Za-z0-9]+$/.test(fileKey)) throw new Error("Figma File Key 格式无效，请粘贴文件链接中的 Key。");
  const fileName = requireText(payload.fileName, "文件名称");
  const projectName = String(payload.projectName ?? "本机 Figma Desktop").trim() || "本机 Figma Desktop";
  const projectId = String(payload.projectId ?? "local-figma-desktop").trim() || "local-figma-desktop";
  const now = new Date().toISOString();
  acquireSyncLock();
  try {
    const run = dbRun(
      `INSERT INTO sync_runs(started_at, status, discovered_files, changed_files, progress_message)
       VALUES(?, 'running', 1, 1, ?)`,
      [now, `${fileName}：等待 Figma Desktop 发送 UI`],
    );
    withTransaction(() => {
      dbRun(
        `INSERT INTO projects(id, name, last_seen_at) VALUES(?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, last_seen_at = excluded.last_seen_at`,
        [projectId, projectName, now],
      );
      dbRun(
        `INSERT INTO files(file_key, project_id, name, last_modified, version, status, last_sync_at, error_message)
         VALUES(?, ?, ?, ?, ?, 'active', ?, NULL)
         ON CONFLICT(file_key) DO UPDATE SET name = excluded.name, status = 'active', error_message = NULL`,
        [fileKey, projectId, fileName, payload.lastModified ?? now, payload.version ?? `desktop-${Date.now()}`, now],
      );
      for (const page of payload.pages ?? []) {
        dbRun(
          `INSERT INTO pages(file_key, page_id, name, sort_order, status, last_seen_at)
           VALUES(?, ?, ?, ?, 'active', ?)
           ON CONFLICT(file_key, page_id) DO UPDATE SET
             name = excluded.name, sort_order = excluded.sort_order, status = 'active', last_seen_at = excluded.last_seen_at`,
          [fileKey, requireText(page.id, "Page ID"), requireText(page.name, "Page 名称"), Number(page.sortOrder ?? 0), now],
        );
      }
    });
    const sessionId = crypto.randomUUID();
    activeSession = {
      id: sessionId,
      runId: Number(run.lastInsertRowid),
      fileKey,
      fileName,
      version: String(payload.version ?? `desktop-${Date.now()}`),
      total: Number(payload.totalScreens ?? 0),
      processed: 0,
      changed: 0,
      failures: [],
      lastSeenAt: Date.now(),
      timeout: scheduleExpiry(sessionId),
    };
    return { sessionId, fileKey, totalScreens: activeSession.total };
  } catch (error) {
    releaseSyncLock();
    throw error;
  }
}

export async function importCapturedScreen(file, payload) {
  const page = { id: requireText(payload.page?.id, "Page ID"), name: requireText(payload.page?.name, "Page 名称") };
  const nodeEntry = payload.nodeEntry;
  if (!nodeEntry?.document?.id) throw new Error("缺少 Figma 节点数据。");
  const fileKey = requireText(file.fileKey, "Figma File Key");
  const fileName = requireText(file.fileName, "文件名称");
  const projectName = String(file.projectName ?? "本机 Figma Desktop").trim() || "本机 Figma Desktop";
  const projectId = String(file.projectId ?? "local-figma-desktop").trim() || "local-figma-desktop";
  const version = String(file.version ?? `desktop-${Date.now()}`);
  const capturedAt = new Date().toISOString();
  withTransaction(() => {
    dbRun(
      `INSERT INTO projects(id, name, last_seen_at) VALUES(?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, last_seen_at = excluded.last_seen_at`,
      [projectId, projectName, capturedAt],
    );
    dbRun(
      `INSERT INTO files(file_key, project_id, name, last_modified, version, status, last_sync_at, error_message)
       VALUES(?, ?, ?, ?, ?, 'active', ?, NULL)
       ON CONFLICT(file_key) DO UPDATE SET name = excluded.name, version = excluded.version,
         status = 'active', last_sync_at = excluded.last_sync_at, error_message = NULL`,
      [fileKey, projectId, fileName, payload.lastModified ?? capturedAt, version, capturedAt],
    );
    dbRun(
      `INSERT INTO pages(file_key, page_id, name, sort_order, status, last_seen_at)
       VALUES(?, ?, ?, ?, 'active', ?)
       ON CONFLICT(file_key, page_id) DO UPDATE SET name = excluded.name,
         sort_order = excluded.sort_order, status = 'active', last_seen_at = excluded.last_seen_at`,
      [fileKey, page.id, page.name, Number(payload.page?.sortOrder ?? 0), capturedAt],
    );
  });
  const imageUrlMap = Object.fromEntries(
    (payload.imageAssets ?? []).filter((asset) => asset.imageRef && asset.base64)
      .map((asset) => [asset.imageRef, dataUrl(asset.mimeType ?? "application/octet-stream", asset.base64)]),
  );
  const vectorAssetRecords = persistVectorAssets(payload.exportedAssets);
  const filePayload = {
    name: fileName,
    version,
    lastModified: payload.lastModified ?? new Date().toISOString(),
    components: payload.components ?? {},
    componentSets: payload.componentSets ?? {},
    styles: payload.styles ?? {},
  };
  try {
    const nodeId = nodeEntry.document.id;
    const published = await publishHydratedItem({
      fileKey,
      filePayload,
      nodeEntry,
      discoveredItem: {
        page,
        sectionPath: Array.isArray(payload.sectionPath) ? payload.sectionPath : [],
        sectionId: payload.sectionId ?? null,
        catalogKind: payload.catalogKind === "component" ? "component" : "screen",
      },
      devResources: payload.devResources ?? [],
      imageUrlMap,
      version,
      rendered2x: payload.preview2x ? { [nodeId]: dataUrl("image/png", payload.preview2x) } : {},
      rendered3x: payload.preview3x ? { [nodeId]: dataUrl("image/png", payload.preview3x) } : {},
      prewarmAiContext: false,
    });
    attachVectorAssets(published.screenId, vectorAssetRecords);
    return published;
  } catch (error) {
    throw new Error(`${nodeEntry.document.name ?? nodeEntry.document.id}: ${error.message}`);
  }
}

export async function importLocalScreen(sessionId, payload) {
  const session = assertSession(sessionId);
  if (payload.fileKey !== session.fileKey) throw new Error("采集文件与当前会话不一致。");
  try {
    const published = await importCapturedScreen({
      fileKey: session.fileKey,
      fileName: session.fileName,
      version: session.version,
    }, payload);
    session.processed += 1;
    if (published.changed) session.changed += 1;
    dbRun(
      `UPDATE sync_runs SET processed_screens = ?, total_screens = ?, changed_screens = ?, progress_message = ? WHERE id = ?`,
      [session.processed, session.total, session.changed,
        `${session.fileName}：本机已采集 ${session.processed}/${session.total} 个 UI，实际更新 ${session.changed} 个`, session.runId],
    );
    if (session.processed === 1 || session.processed % 10 === 0) regroupFile(session.fileKey);
    return { screenId: published.screenId, changed: published.changed, processed: session.processed, total: session.total };
  } catch (error) {
    session.failures.push(error.message);
    throw error;
  }
}

export function finishLocalImport(sessionId) {
  const session = assertSession(sessionId);
  const completedAt = new Date().toISOString();
  regroupFile(session.fileKey);
  dbRun(
    `UPDATE files SET last_modified = ?, version = ?, status = 'active', last_sync_at = ?, error_message = ? WHERE file_key = ?`,
    [completedAt, session.version, completedAt, session.failures.length ? session.failures.slice(0, 10).join("；") : null, session.fileKey],
  );
  const status = session.failures.length ? "partial" : "complete";
  dbRun(
    `UPDATE sync_runs SET completed_at = ?, status = ?, processed_screens = ?, total_screens = ?, changed_screens = ?,
     progress_message = ?, error_message = ? WHERE id = ?`,
    [completedAt, status, session.processed, session.total, session.changed,
      `${session.fileName}：本机采集完成，检查 ${session.processed} 个 UI，实际更新 ${session.changed} 个`,
      session.failures.length ? session.failures.slice(0, 10).join("；") : null, session.runId],
  );
  const result = { fileKey: session.fileKey, processed: session.processed, changed: session.changed, failures: session.failures.length };
  endActiveSession();
  return result;
}

export function abortLocalImport(sessionId, reason = "用户停止本机采集") {
  const session = assertSession(sessionId);
  dbRun(
    `UPDATE sync_runs SET completed_at = ?, status = 'partial', processed_screens = ?, total_screens = ?,
     changed_screens = ?, progress_message = ?, error_message = ? WHERE id = ?`,
    [new Date().toISOString(), session.processed, session.total, session.changed,
      `${session.fileName}：本机采集已停止，已保留成功数据`, reason, session.runId],
  );
  endActiveSession();
  return { stopped: true };
}

export function isLocalImportRunning() {
  return Boolean(activeSession);
}
