// Keeps all screen-owned runtime files under a readable, collision-safe Figma Page directory.
import fs from "node:fs";
import path from "node:path";
import { dbAll, dbRun, withTransaction } from "./database.mjs";
import { discoverFileScreens, sanitizeFilename } from "./normalizer.mjs";
import {
  aiContextsDirectory,
  bundlesDirectory,
  contextsDirectory,
  legacyUnmappedDirectory,
  previewsDirectory,
  resolveProjectPath,
  snapshotsDirectory,
  syncLockPath,
  toStoredPath,
} from "./paths.mjs";

export function pageFolderName(pageName, pageId) {
  return `${sanitizeFilename(pageName)}--${sanitizeFilename(pageId)}`;
}

export function pageScopedDirectory(baseDirectory, fileKey, pageName, pageId) {
  return path.join(baseDirectory, encodeURIComponent(fileKey), "pages", pageFolderName(pageName, pageId));
}

function writeJsonAtomic(destination, value) {
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  const temporaryPath = `${destination}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temporaryPath, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(temporaryPath, destination);
}

function moveFileVerified(source, destination) {
  if (!source) return destination;
  const sourcePath = resolveProjectPath(source);
  if (path.resolve(sourcePath) === path.resolve(destination)) return destination;
  if (!fs.existsSync(sourcePath)) return fs.existsSync(destination) ? destination : sourcePath;
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  if (!fs.existsSync(destination)) {
    const temporaryPath = `${destination}.tmp-${process.pid}-${Date.now()}`;
    fs.copyFileSync(sourcePath, temporaryPath);
    if (fs.statSync(sourcePath).size !== fs.statSync(temporaryPath).size) {
      fs.rmSync(temporaryPath, { force: true });
      throw new Error(`迁移校验失败：${path.basename(sourcePath)}`);
    }
    fs.renameSync(temporaryPath, destination);
  }
  if (fs.statSync(sourcePath).size !== fs.statSync(destination).size) {
    throw new Error(`目标文件大小不一致：${path.basename(sourcePath)}`);
  }
  fs.rmSync(sourcePath, { force: true });
  return destination;
}

function moveContextImages(context, destinationDirectory) {
  const movedPaths = new Map();
  const relocate = (source) => {
    if (!source) return source;
    if (movedPaths.has(source)) return movedPaths.get(source);
    const destination = path.join(destinationDirectory, path.basename(source));
    const moved = toStoredPath(moveFileVerified(source, destination));
    movedPaths.set(source, moved);
    return moved;
  };
  if (context.preview?.path) context.preview.path = relocate(context.preview.path);
  for (const imageExport of context.imageExports ?? []) {
    if (imageExport.path) imageExport.path = relocate(imageExport.path);
  }
  return context;
}

function migrateScreenStorage(screen) {
  if (!screen.context_path) return;
  const resolvedContextPath = resolveProjectPath(screen.context_path);
  const contextDirectory = pageScopedDirectory(contextsDirectory, screen.file_key, screen.page_name, screen.page_id);
  const destinationContextPath = path.join(contextDirectory, path.basename(resolvedContextPath));
  const sourceContextPath = fs.existsSync(resolvedContextPath) ? resolvedContextPath : destinationContextPath;
  if (!fs.existsSync(sourceContextPath)) return;
  const context = JSON.parse(fs.readFileSync(sourceContextPath, "utf8"));
  if (context.page) context.page.name = screen.page_name;
  const previewDirectory = pageScopedDirectory(previewsDirectory, screen.file_key, screen.page_name, screen.page_id);
  moveContextImages(context, previewDirectory);
  for (const asset of context.assets ?? []) {
    if (asset.path) asset.path = toStoredPath(resolveProjectPath(asset.path));
  }
  writeJsonAtomic(destinationContextPath, context);
  if (path.resolve(sourceContextPath) !== path.resolve(destinationContextPath)) fs.rmSync(sourceContextPath, { force: true });

  const previewPath = context.preview?.path ?? toStoredPath(resolveProjectPath(screen.preview_path));
  withTransaction(() => {
    dbRun(
      "UPDATE screens SET page_name = ?, preview_path = ?, context_path = ? WHERE screen_id = ?",
      [screen.page_name, previewPath, toStoredPath(destinationContextPath), screen.screen_id],
    );
    for (const aiContext of dbAll("SELECT * FROM ai_contexts WHERE screen_id = ?", [screen.screen_id])) {
      const resolvedAiPath = resolveProjectPath(aiContext.context_path);
      if (!resolvedAiPath || !fs.existsSync(resolvedAiPath)) continue;
      const aiDirectory = pageScopedDirectory(aiContextsDirectory, screen.file_key, screen.page_name, screen.page_id);
      const destinationAiPath = path.join(aiDirectory, path.basename(resolvedAiPath));
      moveFileVerified(resolvedAiPath, destinationAiPath);
      dbRun(
        "UPDATE ai_contexts SET context_path = ? WHERE screen_id = ? AND node_hash = ?",
        [toStoredPath(destinationAiPath), screen.screen_id, aiContext.node_hash],
      );
    }
  });

  const legacyBundlePath = path.join(
    bundlesDirectory,
    encodeURIComponent(screen.file_key),
    `${sanitizeFilename(screen.node_id)}-${screen.node_hash.slice(0, 16)}.zip`,
  );
  if (fs.existsSync(legacyBundlePath)) {
    const bundleDirectory = pageScopedDirectory(bundlesDirectory, screen.file_key, screen.page_name, screen.page_id);
    moveFileVerified(legacyBundlePath, path.join(bundleDirectory, path.basename(legacyBundlePath)));
  }
}

function migrateSnapshotBatches(fileKey) {
  const fileSnapshotRoot = path.join(snapshotsDirectory, encodeURIComponent(fileKey));
  if (!fs.existsSync(fileSnapshotRoot)) return;
  for (const versionEntry of fs.readdirSync(fileSnapshotRoot, { withFileTypes: true })) {
    if (!versionEntry.isDirectory()) continue;
    const versionDirectory = path.join(fileSnapshotRoot, versionEntry.name);
    const indexPath = path.join(versionDirectory, "figma-file.json");
    const nodeBatchDirectory = path.join(versionDirectory, "node-batches");
    if (!fs.existsSync(indexPath) || !fs.existsSync(nodeBatchDirectory)) continue;
    let discovered;
    try {
      discovered = discoverFileScreens(JSON.parse(fs.readFileSync(indexPath, "utf8")));
    } catch {
      continue;
    }
    const pageByNodeId = new Map(
      [...discovered.screens, ...discovered.componentNodes].map((item) => [item.node.id, item.page]),
    );
    for (const batchEntry of fs.readdirSync(nodeBatchDirectory, { withFileTypes: true })) {
      if (!batchEntry.isFile()) continue;
      const source = path.join(nodeBatchDirectory, batchEntry.name);
      let nodeId = null;
      try {
        const payload = JSON.parse(fs.readFileSync(source, "utf8"));
        nodeId = Object.values(payload.nodes ?? {})[0]?.document?.id ?? null;
      } catch {
        // Malformed or partial batches are isolated below instead of blocking current data migration.
      }
      const page = pageByNodeId.get(nodeId);
      const destination = page
        ? path.join(versionDirectory, "pages", pageFolderName(page.name, page.id), "node-batches", batchEntry.name)
        : path.join(legacyUnmappedDirectory, "snapshots", encodeURIComponent(fileKey), versionEntry.name, batchEntry.name);
      moveFileVerified(source, destination);
    }
    if (fs.readdirSync(nodeBatchDirectory).length === 0) fs.rmdirSync(nodeBatchDirectory);
  }
}

function relocateLooseFiles(baseDirectory, category, fileKey) {
  const fileDirectory = path.join(baseDirectory, encodeURIComponent(fileKey));
  if (!fs.existsSync(fileDirectory)) return;
  for (const entry of fs.readdirSync(fileDirectory, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    moveFileVerified(
      path.join(fileDirectory, entry.name),
      path.join(legacyUnmappedDirectory, category, encodeURIComponent(fileKey), entry.name),
    );
  }
}

function liveSyncOwnsLock() {
  if (!fs.existsSync(syncLockPath)) return false;
  try {
    const ownerPid = Number(JSON.parse(fs.readFileSync(syncLockPath, "utf8")).pid);
    if (Number.isInteger(ownerPid) && ownerPid > 0) {
      process.kill(ownerPid, 0);
      return ownerPid !== process.pid;
    }
  } catch (error) {
    if (error.code !== "ESRCH") return false;
  }
  fs.rmSync(syncLockPath, { force: true });
  return false;
}

export function migratePageStorageIfIdle({ fileKey = null } = {}) {
  if (liveSyncOwnsLock()) return { migrated: false, reason: "sync-running" };
  const parameters = fileKey ? [fileKey] : [];
  const predicate = fileKey ? "WHERE s.file_key = ?" : "";
  const screens = dbAll(`SELECT s.*, COALESCE(p.name, s.page_name) AS page_name
    FROM screens s LEFT JOIN pages p ON p.file_key = s.file_key AND p.page_id = s.page_id ${predicate}`, parameters);
  const fileKeys = new Set();
  for (const screen of screens) {
    migrateScreenStorage(screen);
    fileKeys.add(screen.file_key);
  }
  for (const currentFileKey of fileKeys) {
    migrateSnapshotBatches(currentFileKey);
    relocateLooseFiles(previewsDirectory, "previews", currentFileKey);
    relocateLooseFiles(contextsDirectory, "contexts", currentFileKey);
    relocateLooseFiles(aiContextsDirectory, "ai-contexts", currentFileKey);
    relocateLooseFiles(bundlesDirectory, "bundles", currentFileKey);
  }
  const snapshotParameters = fileKey ? [fileKey] : [];
  const snapshotPredicate = fileKey ? "WHERE file_key = ?" : "";
  for (const snapshot of dbAll(`SELECT id, snapshot_path FROM snapshots ${snapshotPredicate}`, snapshotParameters)) {
    if (!snapshot.snapshot_path) continue;
    dbRun("UPDATE snapshots SET snapshot_path = ? WHERE id = ?", [
      toStoredPath(resolveProjectPath(snapshot.snapshot_path)),
      snapshot.id,
    ]);
  }
  return { migrated: true, screens: screens.length };
}
