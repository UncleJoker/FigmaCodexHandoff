// Compares a historical Figma file version with the current tree and queues only changed top-level deliverables.
import crypto from "node:crypto";
import { readKeychainSecret } from "./config.mjs";
import { createExplicitNodeCaptureJob } from "./capture-queue-service.mjs";

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => [key, stableValue(child)]));
}

function nodeHash(node) {
  return crypto.createHash("sha256").update(JSON.stringify(stableValue(node))).digest("hex");
}

async function figmaJson(url, token, attempt = 1) {
  try {
    const response = await fetch(url, {
      headers: { "X-Figma-Token": token, Accept: "application/json" },
      signal: AbortSignal.timeout(10 * 60_000),
    });
    if (response.status === 429 && attempt <= 5) {
      const retryAfterSeconds = Math.max(1, Number(response.headers.get("retry-after") ?? 1));
      await new Promise((resolve) => setTimeout(resolve, retryAfterSeconds * 1000));
      return figmaJson(url, token, attempt + 1);
    }
    if (!response.ok) throw new Error(`Figma 请求失败 (${response.status})：${(await response.text()).slice(0, 300)}`);
    return response.json();
  } catch (error) {
    if (attempt >= 3) throw error;
    await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
    return figmaJson(url, token, attempt + 1);
  }
}

async function versionsUntilCutoff(fileKey, cutoff, token) {
  let nextUrl = `https://api.figma.com/v1/files/${encodeURIComponent(fileKey)}/versions`;
  const versions = [];
  while (nextUrl) {
    const payload = await figmaJson(nextUrl, token);
    versions.push(...(payload.versions ?? []));
    if (versions.some((version) => new Date(version.created_at) <= cutoff)) break;
    nextUrl = payload.pagination?.next_page ?? null;
  }
  return versions;
}

async function filePageSummaries(fileKey, version, token) {
  const query = new URLSearchParams({ depth: "1" });
  if (version) query.set("version", version);
  return figmaJson(`https://api.figma.com/v1/files/${encodeURIComponent(fileKey)}?${query}`, token);
}

async function nodeDocuments(fileKey, nodeIds, version, token, depth = null) {
  if (!nodeIds.length) return new Map();
  const query = new URLSearchParams({ ids: nodeIds.join(",") });
  if (version) query.set("version", version);
  if (depth) query.set("depth", String(depth));
  const payload = await figmaJson(`https://api.figma.com/v1/files/${encodeURIComponent(fileKey)}/nodes?${query}`, token);
  return new Map(nodeIds.map((nodeId) => [nodeId, payload.nodes?.[nodeId]?.document ?? null]));
}

async function discoverPageEntries(fileKey, page, sortOrder, version, token) {
  const entries = [];
  const pendingContainers = [{ id: page.id, sectionPath: [], sectionIds: [] }];
  while (pendingContainers.length) {
    const containerBatch = pendingContainers.splice(0, 25);
    const documents = await nodeDocuments(fileKey, containerBatch.map((container) => container.id), version, token, 1);
    for (const container of containerBatch) {
      const document = documents.get(container.id);
      for (const child of document?.children ?? []) {
        if (child.type === "SECTION") {
          pendingContainers.push({
            id: child.id,
            sectionPath: [...container.sectionPath, child.name],
            sectionIds: [...container.sectionIds, child.id],
          });
        } else if (child.type === "GROUP") {
          pendingContainers.push({ id: child.id, sectionPath: container.sectionPath, sectionIds: container.sectionIds });
        } else if (["FRAME", "INSTANCE", "COMPONENT", "COMPONENT_SET"].includes(child.type)) {
          entries.push({
            id: child.id,
            name: child.name,
            kind: ["COMPONENT", "COMPONENT_SET"].includes(child.type) ? "component" : "screen",
            page: { id: page.id, name: String(page.name || "").trim() || `Page ${page.id}`, sortOrder },
            sectionId: container.sectionIds.at(-1) ?? null,
            sectionPath: container.sectionPath,
          });
        }
      }
    }
  }
  return [...new Map(entries.map((entry) => [entry.id, entry])).values()];
}

async function changedPageEntries(fileKey, currentEntries, baselineEntryIds, baselineVersion, token, onProgress) {
  const changed = [];
  const batchSize = 20;
  for (let offset = 0; offset < currentEntries.length; offset += batchSize) {
    const batch = currentEntries.slice(offset, offset + batchSize);
    const nodeIds = batch.map((entry) => entry.id);
    const currentDocuments = await nodeDocuments(fileKey, nodeIds, null, token);
    const baselineIds = nodeIds.filter((nodeId) => baselineEntryIds.has(nodeId));
    const baselineDocuments = await nodeDocuments(fileKey, baselineIds, baselineVersion, token);
    for (const entry of batch) {
      const currentDocument = currentDocuments.get(entry.id);
      if (!currentDocument) continue;
      const baselineDocument = baselineDocuments.get(entry.id);
      if (!baselineDocument || nodeHash(currentDocument) !== nodeHash(baselineDocument)) changed.push(entry);
    }
    onProgress(Math.min(offset + batch.length, currentEntries.length), changed.length);
  }
  return changed;
}

export async function queueRecentFileChanges({ fileKey, cutoffDate, priority = 100 }) {
  const token = readKeychainSecret("figma-pat");
  if (!token) throw new Error("macOS Keychain 中没有 Figma PAT。");
  const cutoff = new Date(`${cutoffDate}T00:00:00+08:00`);
  if (Number.isNaN(cutoff.getTime())) throw new Error("最近采集起始日期必须是 YYYY-MM-DD。");
  const versions = await versionsUntilCutoff(fileKey, cutoff, token);
  const baseline = versions.filter((version) => new Date(version.created_at) <= cutoff)
    .sort((left, right) => new Date(right.created_at) - new Date(left.created_at))[0];
  if (!baseline) throw new Error(`找不到 ${cutoffDate} 之前的 Figma 历史版本。`);

  const currentSummary = await filePageSummaries(fileKey, null, token);
  const currentPages = currentSummary.document?.children ?? [];
  const currentEntries = [];
  const changedEntries = [];
  for (const [pageIndex, pageSummary] of currentPages.entries()) {
    const pageEntries = await discoverPageEntries(fileKey, pageSummary, pageIndex, null, token);
    currentEntries.push(...pageEntries);
    const baselineEntries = await discoverPageEntries(fileKey, pageSummary, pageIndex, baseline.id, token);
    const baselineEntryIds = new Set(baselineEntries.map((entry) => entry.id));
    const pageChanges = await changedPageEntries(fileKey, pageEntries, baselineEntryIds, baseline.id, token,
      (processed, changed) => console.log(`[recent-capture] ${pageIndex + 1}/${currentPages.length} ${pageSummary.name}：已比较 ${processed}/${pageEntries.length}，变化 ${changed}`));
    changedEntries.push(...pageChanges);
  }
  const result = createExplicitNodeCaptureJob({
    fileKey,
    label: `${cutoffDate} 之后变化 · ${changedEntries.length} 个 UI`,
    nodes: changedEntries,
    dedupeSuffix: `${baseline.id}:${currentSummary.version}`,
    priority,
  });
  return {
    cutoffDate,
    baseline: { id: baseline.id, createdAt: baseline.created_at },
    currentVersion: currentSummary.version,
    totalCurrentEntries: currentEntries.length,
    changedEntries: changedEntries.length,
    job: result.job,
    reused: result.reused,
  };
}
