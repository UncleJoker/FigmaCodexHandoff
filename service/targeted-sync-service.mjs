// Runs bounded Page or design-group refreshes without invoking account-wide discovery.
import { requireFigmaToken } from "./config.mjs";
import { dbAll, dbGet, dbRun } from "./database.mjs";
import { FigmaClient } from "./figma-client.mjs";
import { buildScreenContext, discoverContainerScreens } from "./normalizer.mjs";
import { regroupFile } from "./design-groups.mjs";
import { acquireSyncLock, discoverCompleteFileCatalog, publishHydratedItem, releaseSyncLock } from "./sync-service.mjs";

let activeTargetedSyncPromise = null;

function parseSectionPath(value) {
  try { return JSON.parse(value || "[]"); } catch { return []; }
}

function uniqueItems(items) {
  return [...new Map(items.map((item) => [item.node.id, item])).values()];
}

function imageFillMap(payload) {
  return payload?.meta?.images ?? payload?.images ?? {};
}

function devResources(payload) {
  return payload?.dev_resources ?? payload?.devResources ?? payload?.meta?.dev_resources ?? [];
}

function itemFromScreenRow(screen) {
  return {
    page: { id: screen.page_id, name: screen.page_name },
    sectionPath: parseSectionPath(screen.section_path),
    sectionId: screen.section_id ?? null,
    node: { id: screen.node_id, name: screen.name, devStatus: screen.dev_status },
    catalogKind: screen.kind,
  };
}

async function pageTask(client, fileKey, pageId, updateDiscoveryProgress) {
  const pagePayload = await client.getFilePageIndex(fileKey, pageId);
  const pageDocument = pagePayload.nodes?.[pageId]?.document;
  if (!pageDocument || pageDocument.type !== "CANVAS") throw new Error("Figma 未返回指定 Page。请先执行一次文件目录同步。");
  const page = { id: pageDocument.id, name: pageDocument.name };
  const initial = discoverContainerScreens(pageDocument, { page });
  const catalog = await discoverCompleteFileCatalog(client, fileKey, { pages: [page], ...initial }, updateDiscoveryProgress);
  return {
    fileKey,
    label: `${page.name} Page`,
    items: uniqueItems([
      ...catalog.screens.map((item) => ({ ...item, catalogKind: "screen" })),
      ...catalog.componentNodes.map((item) => ({ ...item, catalogKind: "component" })),
    ]),
  };
}

function groupTasks(groupIds) {
  const placeholders = groupIds.map(() => "?").join(",");
  const rows = dbAll(
    `SELECT DISTINCT s.* FROM screens s
     JOIN design_group_members gm ON gm.screen_id = s.screen_id
     WHERE gm.group_id IN (${placeholders}) AND s.archived_at IS NULL
     ORDER BY s.file_key, s.page_id, s.canvas_y, s.canvas_x`,
    groupIds,
  );
  if (!rows.length) throw new Error("所选设计组没有可同步的 UI。");
  const byFile = new Map();
  for (const row of rows) byFile.set(row.file_key, [...(byFile.get(row.file_key) ?? []), itemFromScreenRow(row)]);
  return [...byFile.entries()].map(([fileKey, items]) => ({ fileKey, label: `${groupIds.length} 个设计组`, items: uniqueItems(items) }));
}

async function refreshTask(client, task, updateProgress) {
  const [devResourcePayload, imageFillPayload] = await Promise.all([
    client.getDevResources(task.fileKey).catch(() => null),
    client.getImageFills(task.fileKey).catch(() => null),
  ]);
  const availableDevResources = devResources(devResourcePayload);
  const availableImageFills = imageFillMap(imageFillPayload);
  let processed = 0;
  let changed = 0;
  const failures = [];

  for (let batchStart = 0; batchStart < task.items.length; batchStart += 5) {
    const batchItems = task.items.slice(batchStart, batchStart + 5);
    let nodePayload;
    try {
      nodePayload = await client.getFileNodes(task.fileKey, batchItems.map((item) => item.node.id));
    } catch (error) {
      processed += batchItems.length;
      failures.push(...batchItems.map((item) => `${item.node.name}: ${error.message}`));
      updateProgress({ processed, changed, message: `${task.label}：已检查 ${processed}/${task.items.length}，实际更新 ${changed}` });
      continue;
    }

    const filePayload = {
      name: nodePayload.name ?? dbGet("SELECT name FROM files WHERE file_key = ?", [task.fileKey])?.name ?? task.fileKey,
      version: nodePayload.version ?? String(Date.now()),
      lastModified: nodePayload.lastModified ?? null,
      components: nodePayload.components ?? {},
      componentSets: nodePayload.componentSets ?? {},
      styles: nodePayload.styles ?? {},
    };
    const changedNodeIds = batchItems.flatMap((item) => {
      const entry = nodePayload.nodes?.[item.node.id];
      if (!entry?.document) return [];
      const draft = buildScreenContext({
        fileKey: task.fileKey,
        filePayload: { ...filePayload, components: entry.components, componentSets: entry.componentSets, styles: entry.styles },
        page: item.page,
        sectionPath: item.sectionPath,
        sectionId: item.sectionId,
        node: entry.document,
        catalogKind: item.catalogKind,
      });
      return dbGet("SELECT node_hash FROM screens WHERE screen_id = ?", [draft.context.screenId])?.node_hash === draft.nodeHash
        ? [] : [item.node.id];
    });
    const rendered2x = changedNodeIds.length ? await client.renderNodes(task.fileKey, changedNodeIds, { scale: 2 }).catch(() => ({})) : {};
    const rendered3x = changedNodeIds.length ? await client.renderNodes(task.fileKey, changedNodeIds, { scale: 3 }).catch(() => ({})) : {};

    for (const item of batchItems) {
      try {
        const entry = nodePayload.nodes?.[item.node.id];
        if (!entry?.document) throw new Error("Figma 未返回节点数据。");
        const published = await publishHydratedItem({
          fileKey: task.fileKey,
          filePayload,
          nodeEntry: entry,
          discoveredItem: item,
          devResources: availableDevResources,
          imageUrlMap: availableImageFills,
          version: String(filePayload.version),
          rendered2x,
          rendered3x,
        });
        if (published.changed) changed += 1;
      } catch (error) {
        failures.push(`${item.node.name}: ${error.message}`);
      }
      processed += 1;
      updateProgress({ processed, changed, message: `${task.label}：已检查 ${processed}/${task.items.length}，实际更新 ${changed}` });
    }
  }
  regroupFile(task.fileKey);
  return { processed, changed, failures };
}

async function executeTargetedSync(label, createTasks) {
  acquireSyncLock();
  const startedAt = new Date().toISOString();
  const run = dbRun("INSERT INTO sync_runs(started_at, status, progress_message) VALUES(?, 'running', ?)", [startedAt, `${label}：准备精确同步`]);
  try {
    const client = new FigmaClient(requireFigmaToken());
    const updateDiscoveryProgress = ({ message }) => dbRun("UPDATE sync_runs SET progress_message = ? WHERE id = ?", [`${label}：${message}`, run.lastInsertRowid]);
    const tasks = await createTasks(client, updateDiscoveryProgress);
    const total = tasks.reduce((sum, task) => sum + task.items.length, 0);
    dbRun("UPDATE sync_runs SET discovered_files = ?, changed_files = ?, total_screens = ?, progress_message = ? WHERE id = ?", [tasks.length, tasks.length, total, `${label}：已选中 ${total} 个 UI`, run.lastInsertRowid]);
    let processed = 0;
    let changed = 0;
    const failures = [];
    for (const task of tasks) {
      const result = await refreshTask(client, task, ({ processed: taskProcessed, changed: taskChanged, message }) => {
        dbRun("UPDATE sync_runs SET processed_screens = ?, changed_screens = ?, progress_message = ? WHERE id = ?", [processed + taskProcessed, changed + taskChanged, message, run.lastInsertRowid]);
      });
      processed += result.processed;
      changed += result.changed;
      failures.push(...result.failures);
    }
    const status = failures.length ? "partial" : "complete";
    dbRun(
      "UPDATE sync_runs SET completed_at = ?, status = ?, processed_screens = ?, changed_screens = ?, progress_message = ?, error_message = ? WHERE id = ?",
      [new Date().toISOString(), status, processed, changed, `${label}：检查完成，实际更新 ${changed} 个 UI`, failures.slice(0, 10).join("；") || null, run.lastInsertRowid],
    );
  } catch (error) {
    dbRun("UPDATE sync_runs SET completed_at = ?, status = 'failed', error_message = ? WHERE id = ?", [new Date().toISOString(), error.message.slice(0, 1000), run.lastInsertRowid]);
    throw error;
  } finally {
    releaseSyncLock();
  }
}

function startTargetedSync(label, createTasks, waitForExistingSync = Promise.resolve()) {
  if (activeTargetedSyncPromise) throw new Error("已有精确同步正在运行，请完成后再试。");
  activeTargetedSyncPromise = Promise.resolve(waitForExistingSync)
    .then(() => executeTargetedSync(label, createTasks))
    .catch(() => {})
    .finally(() => { activeTargetedSyncPromise = null; });
}

export function startPageSync(fileKey, pageId, options = {}) {
  startTargetedSync("单 Page 同步", (client, updateProgress) => pageTask(client, fileKey, pageId, updateProgress).then((task) => [task]), options.waitFor);
}

export function startGroupSync(groupIds, options = {}) {
  if (!Array.isArray(groupIds) || groupIds.length === 0) throw new Error("请至少选择一个设计组。");
  startTargetedSync("设计组同步", async () => groupTasks([...new Set(groupIds)]), options.waitFor);
}

export function isTargetedSyncRunning() {
  return Boolean(activeTargetedSyncPromise);
}
