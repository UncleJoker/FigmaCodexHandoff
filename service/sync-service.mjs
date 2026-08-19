// Discovers Team files, synchronizes only changed files, and atomically promotes successful snapshots.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadConfig, requireFigmaToken } from "./config.mjs";
import { dbAll, dbGet, dbRun, withTransaction } from "./database.mjs";
import { FigmaClient, downloadBinary } from "./figma-client.mjs";
import { buildScreenContext, discoverContainerScreens, discoverFileScreens, normalizeDevStatus, sanitizeFilename } from "./normalizer.mjs";
import { ensureAiContext } from "./mcp-client.mjs";
import {
  aiContextsDirectory,
  assetsDirectory,
  bundlesDirectory,
  contextsDirectory,
  previewsDirectory,
  resolveProjectPath,
  snapshotsDirectory,
  syncLockPath,
  toStoredPath,
} from "./paths.mjs";
import { migratePageStorageIfIdle, pageFolderName, pageScopedDirectory } from "./storage-layout.mjs";
import { classifyFileForSync } from "./sync-cutoff.mjs";
import { regroupFile } from "./design-groups.mjs";
import { rebuildElementLocationsForScreen } from "./figma-link-service.mjs";

let activeSyncPromise = null;
let syncCancellationRequested = false;

function syncCancelledError() {
  const error = new Error("已切换到精确同步，当前全文件同步在批次边界停止。");
  error.code = "SYNC_CANCELLED";
  return error;
}

export function acquireSyncLock() {
  fs.mkdirSync(path.dirname(syncLockPath), { recursive: true, mode: 0o700 });
  try {
    const descriptor = fs.openSync(syncLockPath, "wx", 0o600);
    fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    fs.closeSync(descriptor);
    return;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }

  let ownerPid = null;
  try {
    ownerPid = Number(JSON.parse(fs.readFileSync(syncLockPath, "utf8")).pid);
  } catch {
    // An unreadable lock cannot identify a live owner and is treated as stale.
  }
  if (Number.isInteger(ownerPid) && ownerPid > 0) {
    try {
      process.kill(ownerPid, 0);
      throw new Error(`已有同步正在运行（PID ${ownerPid}），本次未重复启动。`);
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
  fs.rmSync(syncLockPath, { force: true });
  return acquireSyncLock();
}

export function releaseSyncLock() {
  try {
    const owner = JSON.parse(fs.readFileSync(syncLockPath, "utf8"));
    if (Number(owner.pid) === process.pid) fs.rmSync(syncLockPath, { force: true });
  } catch {
    // A missing lock is already released.
  }
}

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function extensionForMime(mimeType) {
  return ({
    "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif",
    "image/webp": "webp", "image/svg+xml": "svg",
  })[mimeType] ?? "bin";
}

async function cacheRemoteBinary(url, directory, preferredName = "asset") {
  const { bytes, mimeType } = await downloadBinary(url);
  const hash = sha256(bytes);
  const extension = extensionForMime(mimeType);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const destination = path.join(directory, `${sanitizeFilename(preferredName)}-${hash.slice(0, 16)}.${extension}`);
  if (!fs.existsSync(destination)) fs.writeFileSync(destination, bytes, { mode: 0o600 });
  return { hash, mimeType, byteSize: bytes.length, path: destination };
}

async function loadImageFillUrls(client, fileKey) {
  const response = await client.getImageFills(fileKey);
  return response?.meta?.images ?? response?.images ?? {};
}

async function downloadImageFills(imageUrlMap, requiredImageRefs) {
  if (!requiredImageRefs.length) return {};
  const requiredSet = new Set(requiredImageRefs);
  const entries = await Promise.all(Object.entries(imageUrlMap).filter(([imageRef]) => requiredSet.has(imageRef)).map(async ([imageRef, url]) => {
    try {
      const cached = await cacheRemoteBinary(url, assetsDirectory, imageRef);
      return [imageRef, { ...cached, path: toStoredPath(cached.path), status: "ready" }];
    } catch (error) {
      return [imageRef, { status: "error", error: error.message }];
    }
  }));
  return Object.fromEntries(entries);
}

function parseDevResources(payload) {
  if (!payload) return [];
  return payload.dev_resources ?? payload.devResources ?? payload.meta?.dev_resources ?? [];
}

function writeJsonAtomic(destination, value) {
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  const temporaryPath = `${destination}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temporaryPath, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(temporaryPath, destination);
}

function upsertPublishedScreen(prepared, version) {
  const box = prepared.context.canvas ?? {};
  dbRun(
    `INSERT INTO screens(
      screen_id, file_key, page_id, page_name, section_path, node_id, name, kind, node_hash,
      dev_status, width, height, canvas_x, canvas_y, section_id, preview_path, preview_hash,
      context_path, snapshot_version, updated_at
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(screen_id) DO UPDATE SET
      page_id = excluded.page_id,
      page_name = excluded.page_name,
      section_path = excluded.section_path,
      name = excluded.name,
      kind = excluded.kind,
      node_hash = excluded.node_hash,
      dev_status = excluded.dev_status,
      width = excluded.width,
      height = excluded.height,
      canvas_x = excluded.canvas_x,
      canvas_y = excluded.canvas_y,
      section_id = excluded.section_id,
      preview_path = excluded.preview_path,
      preview_hash = excluded.preview_hash,
      context_path = excluded.context_path,
      snapshot_version = excluded.snapshot_version,
      archived_at = NULL,
      updated_at = excluded.updated_at`,
    [
      prepared.context.screenId, prepared.context.file.key, prepared.page.id, prepared.page.name,
      JSON.stringify(prepared.sectionPath), prepared.node.id, prepared.node.name, prepared.catalogKind, prepared.nodeHash,
      normalizeDevStatus(prepared.node.devStatus), box.width ?? null, box.height ?? null, box.x ?? null, box.y ?? null,
      prepared.sectionId ?? null, prepared.previewPath, prepared.previewHash,
      toStoredPath(prepared.contextPath), version, new Date().toISOString(),
    ],
  );
}

export async function publishHydratedItem({
  fileKey, filePayload, nodeEntry, discoveredItem, devResources, imageUrlMap, version,
  rendered2x = {}, rendered3x = {}, prewarmAiContext = true,
}) {
  const { page, sectionPath, sectionId, catalogKind } = discoveredItem;
  const node = nodeEntry.document;
  const contextFilePayload = {
    ...filePayload,
    components: { ...(filePayload.components ?? {}), ...(nodeEntry.components ?? {}) },
    componentSets: { ...(filePayload.componentSets ?? {}), ...(nodeEntry.componentSets ?? {}) },
    styles: { ...(filePayload.styles ?? {}), ...(nodeEntry.styles ?? {}) },
  };
  const draft = buildScreenContext({
    fileKey, filePayload: contextFilePayload, page, sectionPath, sectionId, node, assetMap: {}, devResources, catalogKind,
  });
  const existing = dbGet("SELECT * FROM screens WHERE screen_id = ?", [draft.context.screenId]);
  const isChanged = existing?.node_hash !== draft.nodeHash;
  const existingContextPath = resolveProjectPath(existing?.context_path);
  const previousContext = !isChanged && existingContextPath && fs.existsSync(existingContextPath)
    ? JSON.parse(fs.readFileSync(existingContextPath, "utf8"))
    : null;
  const requiredImageRefs = draft.context.assets.map(({ imageRef }) => imageRef);
  const assetMap = isChanged
    ? await downloadImageFills(imageUrlMap, requiredImageRefs)
    : Object.fromEntries((previousContext?.assets ?? []).map((asset) => [asset.imageRef, asset]));
  const built = buildScreenContext({
    fileKey, filePayload: contextFilePayload, page, sectionPath, sectionId, node, assetMap, devResources, catalogKind,
  });
  let previewPath = existing?.preview_path ?? null;
  let previewHash = existing?.preview_hash
    ?? previousContext?.imageExports?.find((imageExport) => Number(imageExport.scale) === 2)?.sha256
    ?? null;

  if (isChanged) {
    const previewUrl = rendered2x[node.id];
    if (!previewUrl) throw new Error(`Figma 未返回 ${node.name} 的 2x 预览图。`);
    const previewDirectory = pageScopedDirectory(previewsDirectory, fileKey, page.name, page.id);
    const cached2x = await cacheRemoteBinary(previewUrl, previewDirectory, `${node.id}-${built.nodeHash.slice(0, 12)}@2x`);
    previewPath = toStoredPath(cached2x.path);
    previewHash = cached2x.hash;
    built.context.preview = {
      path: toStoredPath(cached2x.path),
      mimeType: cached2x.mimeType,
      byteSize: cached2x.byteSize,
      width: built.context.canvas?.width ?? null,
      height: built.context.canvas?.height ?? null,
    };
    built.context.imageExports = [{
      scale: 2,
      path: toStoredPath(cached2x.path),
      sha256: cached2x.hash,
      byteSize: cached2x.byteSize,
      mimeType: cached2x.mimeType,
      bundleName: "assets/screen@2x.png",
    }];
    const export3xUrl = rendered3x[node.id];
    if (export3xUrl) {
      const cached3x = await cacheRemoteBinary(export3xUrl, previewDirectory, `${node.id}-${built.nodeHash.slice(0, 12)}@3x`);
      built.context.imageExports.push({
        scale: 3,
        path: toStoredPath(cached3x.path),
        sha256: cached3x.hash,
        byteSize: cached3x.byteSize,
        mimeType: cached3x.mimeType,
        bundleName: "assets/screen@3x.png",
      });
    }
  } else if (previousContext) {
    built.context.preview = previousContext.preview ?? null;
    built.context.imageExports = previousContext.imageExports ?? [];
  }

  const contextDirectory = pageScopedDirectory(contextsDirectory, fileKey, page.name, page.id);
  const contextPath = path.join(
    contextDirectory,
    `${sanitizeFilename(node.id)}-${built.nodeHash.slice(0, 16)}-${sanitizeFilename(version)}.json`,
  );
  writeJsonAtomic(contextPath, built.context);
  const prepared = { page, sectionPath, sectionId, node, catalogKind, ...built, contextPath, previewPath, previewHash };
  upsertPublishedScreen(prepared, version);
  rebuildElementLocationsForScreen(built.context.screenId);

  if (prewarmAiContext && isChanged && String(normalizeDevStatus(node.devStatus) ?? "").toUpperCase().includes("READY")) {
    const screen = dbGet("SELECT * FROM screens WHERE screen_id = ?", [built.context.screenId]);
    if (screen) ensureAiContext(screen).catch(() => {});
  }
  return { changed: isChanged, screenId: built.context.screenId };
}

function markFileAsEmpty({ fileKey, name, lastModified = null, version = null }) {
  withTransaction(() => {
    dbRun("DELETE FROM ai_contexts WHERE screen_id IN (SELECT screen_id FROM screens WHERE file_key = ?)", [fileKey]);
    dbRun("DELETE FROM screens WHERE file_key = ?", [fileKey]);
    dbRun("DELETE FROM pages WHERE file_key = ?", [fileKey]);
    dbRun("DELETE FROM snapshots WHERE file_key = ?", [fileKey]);
    dbRun("DELETE FROM design_groups WHERE file_key = ?", [fileKey]);
    dbRun(
      `UPDATE files SET name = COALESCE(?, name), last_modified = COALESCE(?, last_modified),
       version = COALESCE(?, version), status = 'empty', last_sync_at = ?, error_message = NULL
       WHERE file_key = ?`,
      [name, lastModified, version, new Date().toISOString(), fileKey],
    );
  });
  for (const baseDirectory of [previewsDirectory, contextsDirectory, aiContextsDirectory, bundlesDirectory, snapshotsDirectory]) {
    fs.rmSync(path.join(baseDirectory, encodeURIComponent(fileKey)), { recursive: true, force: true });
  }
}

function prunePreviouslyConfirmedEmptyFiles() {
  const emptyFiles = dbAll(
    `SELECT file_key, name, last_modified, version FROM files
     WHERE status = 'active' AND last_sync_at IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM screens WHERE screens.file_key = files.file_key)`,
  );
  for (const file of emptyFiles) markFileAsEmpty({
    fileKey: file.file_key,
    name: file.name,
    lastModified: file.last_modified,
    version: file.version,
  });
}

function appendUniqueCatalogItems(target, candidates, seenNodeIds) {
  for (const candidate of candidates) {
    if (seenNodeIds.has(candidate.node.id)) continue;
    seenNodeIds.add(candidate.node.id);
    target.push(candidate);
  }
}

export async function discoverCompleteFileCatalog(client, fileKey, discovered, onProgress) {
  const screens = [...discovered.screens];
  const componentNodes = [...discovered.componentNodes];
  const seenScreenNodeIds = new Set(screens.map((item) => item.node.id));
  const seenComponentNodeIds = new Set(componentNodes.map((item) => item.node.id));
  const visitedContainerIds = new Set();
  let pendingContainers = discovered.pendingContainers;

  while (pendingContainers.length > 0) {
    const currentContainers = pendingContainers.filter((container) => {
      if (visitedContainerIds.has(container.nodeId)) return false;
      visitedContainerIds.add(container.nodeId);
      return true;
    });
    if (currentContainers.length === 0) break;
    onProgress({
      processed: 0,
      total: 0,
      changed: 0,
      message: `正在展开 ${currentContainers.length} 个 Group/Section，已发现 ${screens.length + componentNodes.length} 个 UI`,
    });
    const containerPayload = await client.getFileNodeChildren(fileKey, currentContainers.map((container) => container.nodeId));
    const nextContainers = [];
    for (const container of currentContainers) {
      const document = containerPayload.nodes?.[container.nodeId]?.document;
      if (!document) continue;
      const nested = discoverContainerScreens(document, container);
      appendUniqueCatalogItems(screens, nested.screens, seenScreenNodeIds);
      appendUniqueCatalogItems(componentNodes, nested.componentNodes, seenComponentNodeIds);
      nextContainers.push(...nested.pendingContainers);
    }
    pendingContainers = nextContainers;
  }

  return { pages: discovered.pages, screens, componentNodes };
}

async function syncChangedFile(client, discoveredFile, { onProgress = () => {}, priorityNodeIds = [] } = {}) {
  const fileKey = discoveredFile.key;
  const filePayload = await client.getFileIndex(fileKey);
  const initialCatalog = discoverFileScreens(filePayload);
  const { pages } = initialCatalog;
  const pageSeenAt = new Date().toISOString();
  for (const page of pages) {
    dbRun(
      `INSERT INTO pages(file_key, page_id, name, sort_order, status, last_seen_at)
       VALUES(?, ?, ?, ?, 'active', ?)
       ON CONFLICT(file_key, page_id) DO UPDATE SET
         name = excluded.name,
         sort_order = excluded.sort_order,
         status = 'active',
         last_seen_at = excluded.last_seen_at`,
      [fileKey, page.id, page.name, page.sortOrder, pageSeenAt],
    );
  }
  const { screens, componentNodes } = await discoverCompleteFileCatalog(client, fileKey, initialCatalog, onProgress);
  migratePageStorageIfIdle({ fileKey });
  const priorityOrder = new Map(priorityNodeIds.map((nodeId, index) => [nodeId, index]));
  const discoveredItems = [
    ...screens.map((item) => ({ ...item, catalogKind: "screen" })),
    ...componentNodes.map((item) => ({ ...item, catalogKind: "component" })),
  ].sort((left, right) => {
    const leftPriority = priorityOrder.get(left.node.id) ?? Number.MAX_SAFE_INTEGER;
    const rightPriority = priorityOrder.get(right.node.id) ?? Number.MAX_SAFE_INTEGER;
    if (leftPriority !== rightPriority) return leftPriority - rightPriority;
    const leftReady = String(normalizeDevStatus(left.node.devStatus) ?? "").toUpperCase().includes("READY") ? 0 : 1;
    const rightReady = String(normalizeDevStatus(right.node.devStatus) ?? "").toUpperCase().includes("READY") ? 0 : 1;
    if (leftReady !== rightReady) return leftReady - rightReady;
    return left.catalogKind === right.catalogKind ? 0 : (left.catalogKind === "screen" ? -1 : 1);
  });
  if (discoveredItems.length === 0) {
    const version = String(filePayload.version ?? discoveredFile.last_modified ?? Date.now());
    markFileAsEmpty({
      fileKey,
      name: filePayload.name ?? discoveredFile.name,
      lastModified: discoveredFile.last_modified ?? filePayload.lastModified,
      version,
    });
    onProgress({ processed: 0, total: 0, changed: 0, message: "空文件已跳过" });
    return { changedScreens: 0, processedScreens: 0, totalScreens: 0, empty: true };
  }
  const [devResourcePayload, imageUrlMap] = await Promise.all([
    client.getDevResources(fileKey),
    loadImageFillUrls(client, fileKey),
  ]);
  const devResources = parseDevResources(devResourcePayload);
  const fileSnapshotRoot = path.join(snapshotsDirectory, encodeURIComponent(fileKey));
  fs.mkdirSync(fileSnapshotRoot, { recursive: true, mode: 0o700 });
  const version = String(filePayload.version ?? discoveredFile.last_modified ?? Date.now());
  const finalSnapshotDirectory = path.join(fileSnapshotRoot, sanitizeFilename(version));
  const temporaryDirectory = path.join(fileSnapshotRoot, `.tmp-${process.pid}-${Date.now()}`);
  fs.mkdirSync(temporaryDirectory, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(temporaryDirectory, "figma-file.json"), JSON.stringify(filePayload), { mode: 0o600 });
  const successfulScreenIds = new Set();
  const itemFailures = [];
  let changedScreens = 0;
  let processedScreens = 0;
  onProgress({ processed: 0, total: discoveredItems.length, changed: 0, message: `已发现 ${discoveredItems.length} 个 UI` });

  const nodeBatchSize = 5;
  for (let batchStart = 0; batchStart < discoveredItems.length; batchStart += nodeBatchSize) {
    const batchItems = discoveredItems.slice(batchStart, batchStart + nodeBatchSize);
    let nodePayload;
    try {
      nodePayload = await client.getFileNodes(fileKey, batchItems.map((item) => item.node.id));
    } catch (error) {
      for (const discoveredItem of batchItems) {
        itemFailures.push(`${discoveredItem.node.name}: ${error.message}`);
        processedScreens += 1;
      }
      onProgress({
        processed: processedScreens,
        total: discoveredItems.length,
        changed: changedScreens,
        message: `已检查 ${processedScreens}/${discoveredItems.length} 个 UI，实际更新 ${changedScreens} 个`,
      });
      continue;
    }

    const changedNodeIds = batchItems.flatMap((discoveredItem) => {
      const nodeEntry = nodePayload.nodes?.[discoveredItem.node.id];
      if (!nodeEntry?.document) return [];
      const contextFilePayload = {
        ...filePayload,
        components: { ...(filePayload.components ?? {}), ...(nodeEntry.components ?? {}) },
        componentSets: { ...(filePayload.componentSets ?? {}), ...(nodeEntry.componentSets ?? {}) },
        styles: { ...(filePayload.styles ?? {}), ...(nodeEntry.styles ?? {}) },
      };
      const draft = buildScreenContext({
        fileKey,
        filePayload: contextFilePayload,
        page: discoveredItem.page,
        sectionPath: discoveredItem.sectionPath,
        sectionId: discoveredItem.sectionId,
        node: nodeEntry.document,
        assetMap: {},
        devResources,
        catalogKind: discoveredItem.catalogKind,
      });
      const existing = dbGet("SELECT node_hash FROM screens WHERE screen_id = ?", [draft.context.screenId]);
      return existing?.node_hash === draft.nodeHash ? [] : [discoveredItem.node.id];
    });
    const rendered2x = changedNodeIds.length
      ? await client.renderNodes(fileKey, changedNodeIds, { format: "png", scale: 2 }).catch(() => ({}))
      : {};
    const rendered3x = changedNodeIds.length
      ? await client.renderNodes(fileKey, changedNodeIds, { format: "png", scale: 3 }).catch(() => ({}))
      : {};

    for (let batchIndex = 0; batchIndex < batchItems.length; batchIndex += 1) {
      const discoveredItem = batchItems[batchIndex];
      const index = batchStart + batchIndex;
      try {
        const nodeEntry = nodePayload.nodes?.[discoveredItem.node.id];
        if (!nodeEntry?.document) throw new Error("Figma 未返回节点数据。");
        const pageBatchDirectory = path.join(
          temporaryDirectory,
          "pages",
          pageFolderName(discoveredItem.page.name, discoveredItem.page.id),
          "node-batches",
        );
        fs.mkdirSync(pageBatchDirectory, { recursive: true, mode: 0o700 });
        fs.writeFileSync(
          path.join(pageBatchDirectory, `${String(index + 1).padStart(4, "0")}-${sanitizeFilename(discoveredItem.node.id)}.json`),
          JSON.stringify({ nodes: { [discoveredItem.node.id]: nodeEntry } }),
          { mode: 0o600 },
        );
        const published = await publishHydratedItem({
          fileKey, filePayload, nodeEntry, discoveredItem, devResources, imageUrlMap, version, rendered2x, rendered3x,
        });
        successfulScreenIds.add(published.screenId);
        if (published.changed) changedScreens += 1;
      } catch (error) {
        itemFailures.push(`${discoveredItem.node.name}: ${error.message}`);
      }
      processedScreens += 1;
      onProgress({
        processed: processedScreens,
        total: discoveredItems.length,
        changed: changedScreens,
        message: `已检查 ${processedScreens}/${discoveredItems.length} 个 UI，实际更新 ${changedScreens} 个`,
      });
    }
    if (processedScreens === batchItems.length || processedScreens % 25 === 0) regroupFile(fileKey);
    if (syncCancellationRequested) throw syncCancelledError();
  }

  if (itemFailures.length) {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    throw new Error(`有 ${itemFailures.length} 个 UI 同步失败：${itemFailures.slice(0, 5).join("；")}`);
  }

  if (fs.existsSync(finalSnapshotDirectory)) fs.rmSync(finalSnapshotDirectory, { recursive: true, force: true });
  fs.renameSync(temporaryDirectory, finalSnapshotDirectory);

  withTransaction(() => {
    const existingScreens = dbAll("SELECT screen_id FROM screens WHERE file_key = ?", [fileKey]);
    for (const existing of existingScreens) {
      if (!successfulScreenIds.has(existing.screen_id)) {
        dbRun("DELETE FROM ai_contexts WHERE screen_id = ?", [existing.screen_id]);
        dbRun("DELETE FROM screens WHERE screen_id = ?", [existing.screen_id]);
      }
    }
    dbRun(
      `UPDATE files SET name = ?, last_modified = ?, version = ?, status = 'active',
       last_sync_at = ?, error_message = NULL WHERE file_key = ?`,
      [filePayload.name ?? discoveredFile.name, discoveredFile.last_modified ?? filePayload.lastModified, version, new Date().toISOString(), fileKey],
    );
    dbRun(
      `INSERT INTO snapshots(file_key, version, snapshot_path, created_at) VALUES(?, ?, ?, ?)
       ON CONFLICT(file_key, version) DO UPDATE SET snapshot_path = excluded.snapshot_path`,
      [fileKey, version, toStoredPath(finalSnapshotDirectory), new Date().toISOString()],
    );
    const discoveredPageIds = new Set(pages.map((page) => page.id));
    for (const existingPage of dbAll("SELECT page_id FROM pages WHERE file_key = ? AND status = 'active'", [fileKey])) {
      if (!discoveredPageIds.has(existingPage.page_id)) {
        dbRun("UPDATE pages SET status = 'archived' WHERE file_key = ? AND page_id = ?", [fileKey, existingPage.page_id]);
      }
    }
  });

  pruneSnapshots(fileKey);
  regroupFile(fileKey);
  return { changedScreens, processedScreens, totalScreens: discoveredItems.length };
}

function pruneSnapshots(fileKey) {
  const snapshots = dbAll("SELECT * FROM snapshots WHERE file_key = ? ORDER BY created_at DESC", [fileKey]);
  for (const snapshot of snapshots.slice(10)) {
    fs.rmSync(resolveProjectPath(snapshot.snapshot_path), { recursive: true, force: true });
    dbRun("DELETE FROM snapshots WHERE id = ?", [snapshot.id]);
  }
}

function removeUnreferencedAssets() {
  const referencedPaths = new Set();
  for (const screen of dbAll("SELECT context_path, preview_path FROM screens")) {
    if (screen.preview_path) referencedPaths.add(path.resolve(resolveProjectPath(screen.preview_path)));
    const contextPath = resolveProjectPath(screen.context_path);
    if (!contextPath || !fs.existsSync(contextPath)) continue;
    try {
      const context = JSON.parse(fs.readFileSync(contextPath, "utf8"));
      for (const asset of context.assets ?? []) {
        if (asset.path) referencedPaths.add(path.resolve(resolveProjectPath(asset.path)));
      }
      for (const imageExport of context.imageExports ?? []) {
        if (imageExport.path) referencedPaths.add(path.resolve(resolveProjectPath(imageExport.path)));
      }
    } catch {
      // A malformed current context is retained for diagnosis and does not block the successful snapshot.
    }
  }
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const visit = (directory) => {
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const candidate = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(candidate);
      else if (!referencedPaths.has(path.resolve(candidate)) && fs.statSync(candidate).mtimeMs < cutoff) fs.rmSync(candidate, { force: true });
    }
  };
  visit(assetsDirectory);
}

function configuredPriorityNodeIds(config) {
  const configured = new Set(config.priorityNodeIds ?? []);
  try {
    const sourceUrl = new URL(config.sourceUrl);
    const nodeId = sourceUrl.searchParams.get("node-id");
    if (nodeId) configured.add(nodeId.replace("-", ":"));
  } catch {
    // Team mode and legacy config may not provide a parseable source URL.
  }
  return [...configured];
}

function prioritizeDiscoveredFiles(discoveredFiles, configuredFileKeys = []) {
  const priorityOrder = new Map(configuredFileKeys.map((fileKey, index) => [fileKey, index]));
  return discoveredFiles
    .map((file, discoveryOrder) => ({ file, discoveryOrder }))
    .sort((left, right) => {
      const leftPriority = priorityOrder.get(left.file.key) ?? Number.MAX_SAFE_INTEGER;
      const rightPriority = priorityOrder.get(right.file.key) ?? Number.MAX_SAFE_INTEGER;
      if (leftPriority !== rightPriority) return leftPriority - rightPriority;
      return left.discoveryOrder - right.discoveryOrder;
    })
    .map(({ file }) => file);
}

async function executeSync() {
  const config = loadConfig();
  const client = new FigmaClient(requireFigmaToken());
  acquireSyncLock();
  prunePreviouslyConfirmedEmptyFiles();
  const startedAt = new Date().toISOString();
  dbRun(
    `UPDATE sync_runs SET completed_at = ?, status = 'failed', error_message = ?
     WHERE status = 'running' AND completed_at IS NULL`,
    [startedAt, "上一次同步进程异常退出，已由新一轮同步接管。"],
  );
  const run = dbRun("INSERT INTO sync_runs(started_at, status) VALUES(?, 'running')", [startedAt]);
  let discoveredFilesCount = 0;
  let changedFilesCount = 0;
  let changedScreensCount = 0;
  let filteredFilesCount = 0;
  let overrideFilesCount = 0;
  const fileFailures = [];
  const failedDiscoveryFileKeys = new Set();

  try {
    const discoveredFiles = [];
    const now = new Date().toISOString();

    if (config.teamId) {
      const projectPayload = await client.getTeamProjects(config.teamId);
      for (const project of projectPayload.projects ?? []) {
        dbRun(
          `INSERT INTO projects(id, name, last_seen_at) VALUES(?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET name = excluded.name, last_seen_at = excluded.last_seen_at`,
          [project.id, project.name, now],
        );
        const filePayload = await client.getProjectFiles(project.id);
        for (const file of filePayload.files ?? []) {
          if (file.editorType && file.editorType !== "figma") continue;
          discoveredFiles.push({ ...file, projectId: project.id });
        }
      }
    }

    const discoveredFileKeys = new Set(discoveredFiles.map((file) => file.key));
    const supplementalFileKeys = [...new Set(config.fileKeys ?? [])].filter((fileKey) => !discoveredFileKeys.has(fileKey));
    if (supplementalFileKeys.length > 0) {
      const directProjectId = config.teamId ? "account-visible-files" : "direct-figma-files";
      const directProjectName = config.teamId ? "账号可见文件（Drafts / 直接共享）" : "直接链接的 Figma 文件";
      dbRun(
        `INSERT INTO projects(id, name, last_seen_at) VALUES(?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, last_seen_at = excluded.last_seen_at`,
        [directProjectId, directProjectName, now],
      );
      for (const fileKey of supplementalFileKeys) {
        try {
          const metadataPayload = await client.getFileMetadata(fileKey);
          const metadata = metadataPayload.file ?? {};
          if (metadata.editorType && metadata.editorType !== "figma") continue;
          discoveredFiles.push({
            key: fileKey,
            name: metadata.name ?? fileKey,
            last_modified: metadata.last_touched_at ?? metadata.lastModified ?? metadata.version,
            projectId: directProjectId,
          });
        } catch (error) {
          if (error.code === "FIGMA_RATE_LIMITED") throw error;
          failedDiscoveryFileKeys.add(fileKey);
          fileFailures.push({ fileKey, name: fileKey, message: `读取文件元数据失败：${error.message}` });
        }
      }
    }

    discoveredFiles.splice(0, discoveredFiles.length, ...prioritizeDiscoveredFiles(discoveredFiles, config.fileKeys));
    discoveredFilesCount = discoveredFiles.length;
    dbRun(
      "UPDATE sync_runs SET discovered_files = ?, progress_message = ? WHERE id = ?",
      [discoveredFilesCount, `已发现 ${discoveredFilesCount} 个文件`, run.lastInsertRowid],
    );
    const existingFilesByKey = new Map(
      discoveredFiles.map((file) => [file.key, dbGet("SELECT * FROM files WHERE file_key = ?", [file.key])]),
    );
    for (const file of discoveredFiles) {
      const existing = existingFilesByKey.get(file.key);
      const classification = classifyFileForSync(file, config);
      const isUnchangedEmpty = existing?.status === "empty" && existing.last_modified === file.last_modified;
      const isUnverifiedUntitled = file.name.trim().toLowerCase() === "untitled"
        && (!existing?.last_sync_at || existing.status === "empty");
      const status = classification.allowed
        ? (isUnchangedEmpty ? "empty" : (isUnverifiedUntitled ? "pending" : "active"))
        : "out_of_range";
      dbRun(
        `INSERT INTO files(file_key, project_id, name, status) VALUES(?, ?, ?, ?)
         ON CONFLICT(file_key) DO UPDATE SET project_id = excluded.project_id,
           name = excluded.name, status = excluded.status`,
        [file.key, file.projectId, file.name, status],
      );
    }
    const seenFileKeys = new Set([...discoveredFiles.map((file) => file.key), ...failedDiscoveryFileKeys]);
    for (const file of discoveredFiles) {
      const existing = existingFilesByKey.get(file.key);
      const classification = classifyFileForSync(file, config);
      if (classification.overridden) overrideFilesCount += 1;
      if (!classification.allowed) {
        filteredFilesCount += 1;
        dbRun(
          "UPDATE sync_runs SET filtered_files = ?, override_files = ?, progress_message = ? WHERE id = ?",
          [filteredFilesCount, overrideFilesCount, `已按 ${config.syncCutoffDate} 过滤 ${filteredFilesCount} 个旧文件`, run.lastInsertRowid],
        );
        continue;
      }
      const isUnchangedEmpty = existing?.status === "empty" && existing.last_modified === file.last_modified;
      const shouldSync = !isUnchangedEmpty
        && (!existing || existing.status !== "active" || existing.last_modified !== file.last_modified);
      if (!shouldSync) continue;
      changedFilesCount += 1;
      dbRun("UPDATE files SET error_message = NULL WHERE file_key = ?", [file.key]);
      dbRun(
        "UPDATE sync_runs SET changed_files = ?, progress_message = ? WHERE id = ?",
        [changedFilesCount, `正在同步文件：${file.name}`, run.lastInsertRowid],
      );
      try {
        const changedBeforeFile = changedScreensCount;
        await syncChangedFile(client, file, {
          priorityNodeIds: configuredPriorityNodeIds(config),
          onProgress: ({ processed, total, changed, message }) => {
            changedScreensCount = changedBeforeFile + changed;
            dbRun(
              `UPDATE sync_runs SET processed_screens = ?, total_screens = ?,
               changed_screens = ?, progress_message = ? WHERE id = ?`,
              [processed, total, changedScreensCount, `${file.name}：${message}`, run.lastInsertRowid],
            );
          },
        });
      } catch (error) {
        if (["FIGMA_RATE_LIMITED", "SYNC_CANCELLED"].includes(error.code)) throw error;
        dbRun("UPDATE files SET error_message = ? WHERE file_key = ?", [error.message.slice(0, 1000), file.key]);
        fileFailures.push({ fileKey: file.key, name: file.name, message: error.message });
      }
    }

    for (const existing of dbAll("SELECT file_key FROM files WHERE status = 'active'")) {
      if (!seenFileKeys.has(existing.file_key)) dbRun("UPDATE files SET status = 'archived' WHERE file_key = ?", [existing.file_key]);
    }

    removeUnreferencedAssets();

    const failureMessage = fileFailures.map((failure) => `${failure.name}: ${failure.message}`).join("\n").slice(0, 4000) || null;
    const finalStatus = fileFailures.length === 0 ? "complete" : (fileFailures.length < Math.max(1, changedFilesCount) ? "partial" : "failed");
    dbRun(
      `UPDATE sync_runs SET completed_at = ?, status = ?, discovered_files = ?,
       changed_files = ?, changed_screens = ?, filtered_files = ?, override_files = ?,
       progress_message = ?, error_message = ? WHERE id = ?`,
      [new Date().toISOString(), finalStatus, discoveredFilesCount, changedFilesCount, changedScreensCount,
        filteredFilesCount, overrideFilesCount,
        fileFailures.length ? "同步完成，但有失败项" : "同步完成", failureMessage, run.lastInsertRowid],
    );
    if (fileFailures.length) {
      const failure = new Error(`同步失败 ${fileFailures.length} 个文件：${failureMessage}`);
      failure.syncRunFinalized = true;
      throw failure;
    }
    return { discoveredFilesCount, changedFilesCount, changedScreensCount };
  } catch (error) {
    if (error.code === "SYNC_CANCELLED") {
      dbRun(
        "UPDATE sync_runs SET completed_at = ?, status = 'partial', progress_message = ?, error_message = NULL WHERE id = ?",
        [new Date().toISOString(), "全文件同步已停止，已保留完成数据并切换到精确同步", run.lastInsertRowid],
      );
      error.syncRunFinalized = true;
    }
    if (!error.syncRunFinalized) {
      dbRun(
        "UPDATE sync_runs SET completed_at = ?, status = 'failed', error_message = ? WHERE id = ?",
        [new Date().toISOString(), error.message.slice(0, 1000), run.lastInsertRowid],
      );
    }
    throw error;
  } finally {
    releaseSyncLock();
  }
}

export function runSync() {
  if (!activeSyncPromise) {
    syncCancellationRequested = false;
    activeSyncPromise = executeSync().finally(() => { activeSyncPromise = null; });
  }
  return activeSyncPromise;
}

export function cancelActiveSync() {
  if (!activeSyncPromise) return Promise.resolve();
  syncCancellationRequested = true;
  return activeSyncPromise.catch(() => {});
}

export function isSyncRunning() {
  return Boolean(activeSyncPromise);
}
