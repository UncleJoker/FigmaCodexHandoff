// Resolves pasted Figma links exclusively against the locally captured design index.
import fs from "node:fs";
import { dbAll, dbGet, dbRun, withTransaction } from "./database.mjs";
import { resolveProjectPath } from "./paths.mjs";

const figmaUrlPattern = /https?:\/\/(?:www\.)?figma\.com\/[^\s<>'"\]]+/ig;

function normalizeNodeId(value) {
  const normalized = String(value ?? "").trim().replace(/^(\d+)-(\d+)$/, "$1:$2");
  if (!normalized) return null;
  if (!/^\d+:\d+$/.test(normalized)) throw new Error("Figma Node ID 格式无效。");
  return normalized;
}

function extractFigmaUrl(input) {
  const matches = String(input ?? "").match(figmaUrlPattern) ?? [];
  for (const candidate of matches) {
    const cleaned = candidate.replace(/[)）}\]】>,，。；;]+$/u, "");
    try {
      const parsed = new URL(cleaned);
      if (/(^|\.)figma\.com$/i.test(parsed.hostname)) return parsed;
    } catch {
      // Continue to the next URL when surrounding handoff text contains punctuation.
    }
  }
  throw new Error("请粘贴完整的 Figma Design 链接。");
}

export function parseFigmaDesignLink(input) {
  const parsed = extractFigmaUrl(input);
  const match = parsed.pathname.match(/^\/(?:design|file|proto)\/([A-Za-z0-9]+)(?:\/([^/?#]+))?/i);
  if (!match) throw new Error("无法从链接中识别 Figma File Key。");
  const nodeId = normalizeNodeId(parsed.searchParams.get("node-id"));
  let slug = "";
  try { slug = decodeURIComponent(match[2] ?? ""); } catch { slug = match[2] ?? ""; }
  const canonical = new URL(`https://www.figma.com/design/${match[1]}/${encodeURIComponent(slug || "handoff")}`);
  if (nodeId) canonical.searchParams.set("node-id", nodeId.replace(":", "-"));
  return {
    fileKey: match[1],
    nodeId,
    slug: slug.trim(),
    canonicalUrl: canonical.toString(),
  };
}

function flattenElements(elements) {
  const flattened = [];
  function visit(node, depth) {
    if (node?.id) flattened.push({ nodeId: String(node.id), depth });
    for (const child of node?.children ?? []) visit(child, depth + 1);
  }
  for (const root of elements ?? []) visit(root, 0);
  return flattened;
}

export function rebuildElementLocationsForScreen(screenId) {
  const screen = dbGet("SELECT * FROM screens WHERE screen_id = ?", [screenId]);
  if (!screen?.context_path) return 0;
  const contextPath = resolveProjectPath(screen.context_path);
  if (!contextPath || !fs.existsSync(contextPath)) return 0;
  let context;
  try { context = JSON.parse(fs.readFileSync(contextPath, "utf8")); } catch { return 0; }
  const locations = flattenElements(context.elements);
  const indexedAt = new Date().toISOString();
  withTransaction(() => {
    dbRun("DELETE FROM element_locations WHERE screen_id = ?", [screenId]);
    for (const location of locations) {
      dbRun(
        `INSERT OR REPLACE INTO element_locations(file_key, node_id, screen_id, page_id, depth, is_root, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?)`,
        [screen.file_key, location.nodeId, screenId, screen.page_id, location.depth,
          location.nodeId === screen.node_id ? 1 : 0, indexedAt],
      );
    }
  });
  return locations.length;
}

export function backfillElementLocations() {
  const screens = dbAll(
    `SELECT s.screen_id FROM screens s
     WHERE s.archived_at IS NULL AND NOT EXISTS (
       SELECT 1 FROM element_locations location WHERE location.screen_id = s.screen_id
     ) ORDER BY s.updated_at DESC`,
  );
  let indexedScreens = 0;
  for (const screen of screens) {
    if (rebuildElementLocationsForScreen(screen.screen_id) > 0) indexedScreens += 1;
  }
  return indexedScreens;
}

function baseLocation(file) {
  return {
    kind: "file",
    fileKey: file.file_key,
    pageId: null,
    groupId: null,
    screenId: null,
    elementNodeId: null,
  };
}

export function resolveParsedFigmaLink(source) {
  const file = dbGet("SELECT * FROM files WHERE file_key = ?", [source.fileKey]);
  const responseSource = {
    fileKey: source.fileKey,
    nodeId: source.nodeId,
    canonicalUrl: source.canonicalUrl,
  };
  if (!file) return { source: responseSource, status: "missing-file", location: null };
  if (!source.nodeId) return { source: responseSource, status: "file-only", location: baseLocation(file) };

  const page = dbGet(
    "SELECT * FROM pages WHERE file_key = ? AND page_id = ? AND status = 'active'",
    [source.fileKey, source.nodeId],
  );
  if (page) return {
    source: responseSource,
    status: "located",
    location: { ...baseLocation(file), kind: "page", pageId: page.page_id },
  };

  const sectionScreen = dbGet(
    `SELECT s.*, group_member.group_id FROM screens s
     LEFT JOIN design_group_members group_member ON group_member.screen_id = s.screen_id
     WHERE s.file_key = ? AND s.section_id = ? AND s.archived_at IS NULL
     ORDER BY s.updated_at DESC LIMIT 1`,
    [source.fileKey, source.nodeId],
  );
  if (sectionScreen) return {
    source: responseSource,
    status: "located",
    location: {
      ...baseLocation(file), kind: sectionScreen.group_id ? "group" : "page",
      pageId: sectionScreen.page_id, groupId: sectionScreen.group_id ?? null,
    },
  };

  const screen = dbGet(
    `SELECT s.*, group_member.group_id FROM screens s
     LEFT JOIN design_group_members group_member ON group_member.screen_id = s.screen_id
     WHERE s.file_key = ? AND s.node_id = ? AND s.archived_at IS NULL
     ORDER BY s.updated_at DESC LIMIT 1`,
    [source.fileKey, source.nodeId],
  );
  if (screen) return {
    source: responseSource,
    status: "located",
    location: {
      ...baseLocation(file), kind: "screen", pageId: screen.page_id,
      groupId: screen.group_id ?? null, screenId: screen.screen_id,
    },
  };

  const element = dbGet(
    `SELECT location.*, s.updated_at, group_member.group_id FROM element_locations location
     JOIN screens s ON s.screen_id = location.screen_id AND s.archived_at IS NULL
     LEFT JOIN design_group_members group_member ON group_member.screen_id = s.screen_id
     WHERE location.file_key = ? AND location.node_id = ?
     ORDER BY location.is_root DESC, location.depth ASC, s.updated_at DESC LIMIT 1`,
    [source.fileKey, source.nodeId],
  );
  if (element) return {
    source: responseSource,
    status: "located",
    location: {
      ...baseLocation(file), kind: "element", pageId: element.page_id,
      groupId: element.group_id ?? null, screenId: element.screen_id,
      elementNodeId: source.nodeId,
    },
  };
  return { source: responseSource, status: "missing-node", location: baseLocation(file) };
}

export function resolveFigmaLink(input) {
  return resolveParsedFigmaLink(parseFigmaDesignLink(input));
}
