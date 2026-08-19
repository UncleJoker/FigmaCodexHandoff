// Reconstructs Figma canvas flows from Section semantics, prototype edges and stable spatial clustering.
import crypto from "node:crypto";
import fs from "node:fs";
import { dbAll, dbGet, dbRun, withTransaction } from "./database.mjs";
import { resolveProjectPath } from "./paths.mjs";

const genericSectionPattern = /^(section\s*\d*|ui|ux|design)$/i;
const assetNamePattern = /(icon|icons|图标|导航|tab\s*bar|navbar|bottom\s*bar|asset)/i;

function parseJson(value, fallback) {
  try { return JSON.parse(value); } catch { return fallback; }
}

function hashId(value, length = 20) {
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, length);
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)];
}

function screenContext(screen) {
  const contextPath = resolveProjectPath(screen.context_path);
  if (!contextPath || !fs.existsSync(contextPath)) return null;
  try { return JSON.parse(fs.readFileSync(contextPath, "utf8")); } catch { return null; }
}

function destinationIds(value, results = new Set()) {
  if (Array.isArray(value)) value.forEach((child) => destinationIds(child, results));
  else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (["destinationId", "destination_id"].includes(key) && typeof child === "string") results.add(child);
      else destinationIds(child, results);
    }
  }
  return results;
}

function boundsFor(screens) {
  const left = Math.min(...screens.map((screen) => Number(screen.canvas_x) || 0));
  const top = Math.min(...screens.map((screen) => Number(screen.canvas_y) || 0));
  const right = Math.max(...screens.map((screen) => (Number(screen.canvas_x) || 0) + (Number(screen.width) || 0)));
  const bottom = Math.max(...screens.map((screen) => (Number(screen.canvas_y) || 0) + (Number(screen.height) || 0)));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function verticalMatch(left, right) {
  const leftTop = Number(left.canvas_y) || 0;
  const rightTop = Number(right.canvas_y) || 0;
  const leftHeight = Number(left.height) || 1;
  const rightHeight = Number(right.height) || 1;
  const overlap = Math.max(0, Math.min(leftTop + leftHeight, rightTop + rightHeight) - Math.max(leftTop, rightTop));
  const centerDistance = Math.abs((leftTop + leftHeight / 2) - (rightTop + rightHeight / 2));
  return overlap / Math.min(leftHeight, rightHeight) >= 0.35
    || centerDistance <= Math.max(80, Math.min(leftHeight, rightHeight) * 0.35);
}

function buildRows(screens) {
  const rows = [];
  for (const screen of [...screens].sort((left, right) => (left.canvas_y - right.canvas_y) || (left.canvas_x - right.canvas_x))) {
    const row = rows.find((candidate) => candidate.some((member) => verticalMatch(member, screen)));
    if (row) row.push(screen);
    else rows.push([screen]);
  }
  return rows.map((row) => row.sort((left, right) => left.canvas_x - right.canvas_x));
}

function splitWideRows(rows) {
  return rows.flatMap((row) => {
    const typicalWidth = Math.max(1, median(row.map((screen) => Number(screen.width) || 0)));
    const segments = [[]];
    for (const screen of row) {
      const current = segments.at(-1);
      const previous = current.at(-1);
      const gap = previous ? screen.canvas_x - (previous.canvas_x + previous.width) : 0;
      if (previous && gap > typicalWidth * 1.8) segments.push([]);
      segments.at(-1).push(screen);
    }
    return segments.filter((segment) => segment.length);
  });
}

function horizontalOverlapRatio(left, right) {
  const leftBounds = boundsFor(left);
  const rightBounds = boundsFor(right);
  const overlap = Math.max(0, Math.min(leftBounds.x + leftBounds.width, rightBounds.x + rightBounds.width) - Math.max(leftBounds.x, rightBounds.x));
  return overlap / Math.max(1, Math.min(leftBounds.width, rightBounds.width));
}

function combineVariantRows(segments) {
  const groups = [];
  for (const segment of segments.sort((left, right) => boundsFor(left).y - boundsFor(right).y)) {
    const candidate = groups.find((group) => {
      const previous = group.at(-1);
      const previousBounds = boundsFor(previous);
      const segmentBounds = boundsFor(segment);
      const typicalHeight = median([...previous, ...segment].map((screen) => Number(screen.height) || 0));
      return Math.abs(previous.length - segment.length) <= 1
        && horizontalOverlapRatio(previous, segment) >= 0.6
        && segmentBounds.y - (previousBounds.y + previousBounds.height) <= typicalHeight * 1.5;
    });
    if (candidate) candidate.push(segment);
    else groups.push([segment]);
  }
  return groups.map((rows) => rows.flat());
}

function connectedPrototypeGroups(screens) {
  const byNodeId = new Map(screens.map((screen) => [screen.node_id, screen]));
  const neighbors = new Map(screens.map((screen) => [screen.screen_id, new Set()]));
  for (const screen of screens) {
    const context = screenContext(screen);
    for (const destinationId of destinationIds(context?.interactions ?? [])) {
      const destination = byNodeId.get(destinationId);
      if (!destination) continue;
      neighbors.get(screen.screen_id).add(destination.screen_id);
      neighbors.get(destination.screen_id).add(screen.screen_id);
    }
  }
  const visited = new Set();
  const groups = [];
  for (const screen of screens) {
    if (visited.has(screen.screen_id) || neighbors.get(screen.screen_id).size === 0) continue;
    const stack = [screen.screen_id];
    const component = [];
    while (stack.length) {
      const screenId = stack.pop();
      if (visited.has(screenId)) continue;
      visited.add(screenId);
      component.push(screens.find((candidate) => candidate.screen_id === screenId));
      neighbors.get(screenId).forEach((neighbor) => stack.push(neighbor));
    }
    if (component.length > 1) groups.push(component);
  }
  return { groups, usedScreenIds: visited };
}

function solidLuminance(context) {
  const fills = context?.elements?.[0]?.fills ?? [];
  const color = fills.find((fill) => fill.type === "SOLID" && fill.visible !== false)?.color;
  if (!color) return null;
  return 0.2126 * color.r + 0.7152 * color.g + 0.0722 * color.b;
}

function graphicNodeCount(value) {
  if (!value || typeof value !== "object") return 0;
  const own = ["VECTOR", "BOOLEAN_OPERATION", "STAR", "LINE", "ELLIPSE", "COMPONENT", "INSTANCE"].includes(value.type) ? 1 : 0;
  return own + (value.children ?? []).reduce((total, child) => total + graphicNodeCount(child), 0);
}

function classifyGroup(name, screens) {
  if (screens.every((screen) => screen.kind === "component")) return "component-set";
  if (assetNamePattern.test(name)) return "asset-set";
  const assetEvidenceCount = screens.filter((screen) => {
    const context = screenContext(screen);
    const aspectRatio = (Number(screen.width) || 0) / Math.max(1, Number(screen.height) || 1);
    return aspectRatio >= 1.6 && graphicNodeCount(context?.elements?.[0]) >= 8;
  }).length;
  if ((screens.length <= 4 && assetEvidenceCount > 0) || assetEvidenceCount / screens.length >= 0.6) return "asset-set";
  return screens.length > 1 ? "flow" : "collection";
}

function displayName(pageName, originalName, kind, groupIndex, screens) {
  if (originalName && !genericSectionPattern.test(originalName)) return originalName;
  if (kind === "asset-set") return `${pageName} · 图标套件 ${groupIndex + 1}`;
  const meaningfulName = screens.map((screen) => screen.name).find((name) => name && !/^frame\s*\d*$/i.test(name));
  return meaningfulName ? `${meaningfulName} · 流程` : `${pageName} · 流程 ${groupIndex + 1}`;
}

function laneAssignments(screens) {
  const rows = buildRows(screens);
  const luminances = rows.map((row) => median(row.map((screen) => solidLuminance(screenContext(screen))).filter(Number.isFinite)));
  return rows.flatMap((row, laneOrder) => {
    let laneName = rows.length === 1 ? "主流程" : `方案 ${String.fromCharCode(65 + laneOrder)}`;
    if (luminances[laneOrder] <= 0.35 && luminances.some((value) => value >= 0.7)) laneName = "深色";
    if (luminances[laneOrder] >= 0.7 && luminances.some((value) => value <= 0.35)) laneName = "浅色";
    return row.map((screen, stepIndex) => ({ screen, laneKey: `lane-${laneOrder + 1}`, laneName, laneOrder, stepIndex }));
  });
}

function groupCandidate({ fileKey, pageId, pageName, sectionId, sectionPath, originalName, source, confidence, screens, groupIndex }) {
  const assignments = laneAssignments(screens);
  const kind = classifyGroup(originalName ?? pageName, screens);
  const anchor = sectionId || sectionPath.join("/") || screens.slice().sort((left, right) => (left.canvas_y - right.canvas_y) || (left.canvas_x - right.canvas_x))[0].screen_id;
  const groupId = `${fileKey}:${pageId}:${source}:${hashId(anchor)}`;
  const bounds = boundsFor(screens);
  const groupHash = hashId(JSON.stringify(assignments.map(({ screen, laneOrder, stepIndex }) => [screen.screen_id, screen.node_hash, laneOrder, stepIndex])), 32);
  return {
    groupId, fileKey, pageId, sectionId, sectionPath,
    name: displayName(pageName, originalName, kind, groupIndex, screens),
    originalName: originalName ?? null, kind, source, confidence, bounds, groupHash, assignments,
  };
}

export function backfillScreenGeometry(fileKey = null) {
  const screens = dbAll(`SELECT * FROM screens WHERE archived_at IS NULL AND (? IS NULL OR file_key = ?)
    AND (canvas_x IS NULL OR canvas_y IS NULL OR section_id IS NULL)`, [fileKey, fileKey]);
  let updated = 0;
  for (const screen of screens) {
    const context = screenContext(screen);
    if (!context) continue;
    dbRun(`UPDATE screens SET canvas_x = COALESCE(canvas_x, ?), canvas_y = COALESCE(canvas_y, ?),
      width = COALESCE(width, ?), height = COALESCE(height, ?), section_id = COALESCE(section_id, ?)
      WHERE screen_id = ?`, [context.canvas?.x ?? 0, context.canvas?.y ?? 0, context.canvas?.width, context.canvas?.height,
      context.sectionId ?? null, screen.screen_id]);
    updated += 1;
  }
  return updated;
}

export function regroupFile(fileKey) {
  backfillScreenGeometry(fileKey);
  const lockedScreenIds = new Set(dbAll(`SELECT gm.screen_id FROM design_group_members gm
    JOIN design_groups g ON g.group_id = gm.group_id WHERE g.file_key = ? AND g.manual_locked = 1`, [fileKey]).map((row) => row.screen_id));
  const screens = dbAll(`SELECT * FROM screens WHERE file_key = ? AND archived_at IS NULL ORDER BY page_id, canvas_y, canvas_x`, [fileKey])
    .filter((screen) => !lockedScreenIds.has(screen.screen_id));
  const candidates = [];
  for (const pageId of [...new Set(screens.map((screen) => screen.page_id))]) {
    const pageScreens = screens.filter((screen) => screen.page_id === pageId);
    const pageName = pageScreens[0]?.page_name ?? "Page";
    const sectionGroups = new Map();
    const unsectioned = [];
    for (const screen of pageScreens) {
      const sectionPath = parseJson(screen.section_path, []);
      const sectionKey = screen.section_id || sectionPath.join("/");
      if (!sectionKey) unsectioned.push(screen);
      else sectionGroups.set(sectionKey, [...(sectionGroups.get(sectionKey) ?? []), screen]);
    }
    for (const [sectionKey, members] of sectionGroups) {
      const sectionPath = parseJson(members[0].section_path, []);
      candidates.push({ pageId, pageName, sectionId: members[0].section_id, sectionPath, originalName: sectionPath.at(-1) ?? null,
        source: "section", confidence: 1, screens: members, anchor: sectionKey });
    }
    const prototype = connectedPrototypeGroups(unsectioned);
    for (const members of prototype.groups) candidates.push({ pageId, pageName, sectionId: null, sectionPath: [], originalName: null,
      source: "prototype", confidence: 0.9, screens: members });
    const remaining = unsectioned.filter((screen) => !prototype.usedScreenIds.has(screen.screen_id));
    const spatialGroups = combineVariantRows(splitWideRows(buildRows(remaining)));
    for (const members of spatialGroups) candidates.push({ pageId, pageName, sectionId: null, sectionPath: [], originalName: null,
      source: "spatial", confidence: members.length > 1 ? 0.72 : 0.45, screens: members });
  }
  const preparedGroups = candidates
    .sort((left, right) => boundsFor(left.screens).y - boundsFor(right.screens).y || boundsFor(left.screens).x - boundsFor(right.screens).x)
    .map((candidate, index) => groupCandidate({ fileKey, groupIndex: index, ...candidate }));
  withTransaction(() => {
    dbRun("DELETE FROM design_groups WHERE file_key = ? AND manual_locked = 0", [fileKey]);
    dbRun(`UPDATE screens SET group_id = NULL, group_order = NULL, variant_lane = NULL, step_index = NULL
      WHERE file_key = ? AND screen_id NOT IN (
        SELECT gm.screen_id FROM design_group_members gm JOIN design_groups g ON g.group_id = gm.group_id WHERE g.manual_locked = 1
      )`, [fileKey]);
    preparedGroups.forEach((group, groupOrder) => {
      dbRun(`INSERT INTO design_groups(group_id, file_key, page_id, section_id, section_path, name, original_name,
        kind, source, confidence, bounds_x, bounds_y, bounds_width, bounds_height, sort_order, group_hash,
        manual_locked, status, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'active', ?)`,
      [group.groupId, group.fileKey, group.pageId, group.sectionId, JSON.stringify(group.sectionPath), group.name,
        group.originalName, group.kind, group.source, group.confidence, group.bounds.x, group.bounds.y,
        group.bounds.width, group.bounds.height, groupOrder, group.groupHash, new Date().toISOString()]);
      group.assignments.forEach(({ screen, laneKey, laneName, laneOrder, stepIndex }, memberOrder) => {
        dbRun(`INSERT INTO design_group_members(group_id, screen_id, lane_key, lane_name, lane_order, step_index,
          sort_order, canvas_x, canvas_y, canvas_width, canvas_height) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [group.groupId, screen.screen_id, laneKey, laneName, laneOrder, stepIndex, memberOrder,
          screen.canvas_x, screen.canvas_y, screen.width, screen.height]);
        dbRun("UPDATE screens SET group_id = ?, group_order = ?, variant_lane = ?, step_index = ? WHERE screen_id = ?",
          [group.groupId, groupOrder, laneName, stepIndex, screen.screen_id]);
      });
    });
  });
  return { groups: preparedGroups.length, screens: screens.length };
}

export function regroupAllFiles() {
  return dbAll("SELECT file_key FROM files WHERE status IN ('active', 'out_of_range')")
    .map(({ file_key: fileKey }) => ({ fileKey, ...regroupFile(fileKey) }));
}

export function groupRows({ fileKey = null, pageId = null } = {}) {
  return dbAll(`SELECT g.*, COUNT(gm.screen_id) AS member_count,
    SUM(CASE WHEN UPPER(COALESCE(s.dev_status, '')) LIKE '%READY%' THEN 1 ELSE 0 END) AS ready_count,
    MIN(s.preview_path) AS representative_preview
    FROM design_groups g
    LEFT JOIN design_group_members gm ON gm.group_id = g.group_id
    LEFT JOIN screens s ON s.screen_id = gm.screen_id
    WHERE g.status = 'active' AND (? IS NULL OR g.file_key = ?) AND (? IS NULL OR g.page_id = ?)
    GROUP BY g.group_id ORDER BY g.file_key, g.page_id, g.sort_order, g.bounds_y, g.bounds_x`,
  [fileKey, fileKey, pageId, pageId]);
}

export function groupMemberRows({ fileKey = null, pageId = null } = {}) {
  return dbAll(`SELECT gm.*, s.file_key, s.page_id, s.name, s.kind, s.node_id, s.node_hash, s.preview_path,
    s.context_path, s.dev_status, s.width, s.height, g.kind AS group_kind
    FROM design_group_members gm
    JOIN design_groups g ON g.group_id = gm.group_id
    JOIN screens s ON s.screen_id = gm.screen_id
    WHERE g.status = 'active' AND (? IS NULL OR g.file_key = ?) AND (? IS NULL OR g.page_id = ?)
    ORDER BY g.sort_order, gm.lane_order, gm.step_index, gm.sort_order`, [fileKey, fileKey, pageId, pageId]);
}

export function groupDetail(groupId) {
  const group = dbGet("SELECT * FROM design_groups WHERE group_id = ?", [groupId]);
  if (!group) return null;
  const members = dbAll(`SELECT gm.*, s.name, s.kind, s.node_id, s.node_hash, s.preview_path, s.context_path,
    s.dev_status, s.page_name, s.file_key, s.width, s.height
    FROM design_group_members gm JOIN screens s ON s.screen_id = gm.screen_id
    WHERE gm.group_id = ? ORDER BY gm.lane_order, gm.step_index, gm.sort_order`, [groupId]);
  return { ...group, members };
}

export function updateGroup(groupId, updates) {
  const existing = dbGet("SELECT * FROM design_groups WHERE group_id = ?", [groupId]);
  if (!existing) throw new Error("设计组不存在。");
  const name = String(updates.name ?? existing.name).trim() || existing.name;
  const kind = ["flow", "asset-set", "component-set", "collection"].includes(updates.kind) ? updates.kind : existing.kind;
  const sortOrder = Number.isInteger(updates.sortOrder) ? updates.sortOrder : existing.sort_order;
  dbRun("UPDATE design_groups SET name = ?, kind = ?, sort_order = ?, manual_locked = 1, source = 'manual', updated_at = ? WHERE group_id = ?",
    [name, kind, sortOrder, new Date().toISOString(), groupId]);
  return groupDetail(groupId);
}

export function mergeGroups(groupIds, name = null) {
  const groups = groupIds.map((groupId) => groupDetail(groupId)).filter(Boolean);
  if (groups.length < 2) throw new Error("至少选择两个设计组进行合并。");
  if (new Set(groups.map((group) => `${group.file_key}:${group.page_id}`)).size !== 1) throw new Error("只能合并同一 Page 内的设计组。");
  const members = groups.flatMap((group) => group.members);
  const sourceScreens = members.map((member) => ({ ...member, canvas_x: member.canvas_x ?? 0, canvas_y: member.canvas_y ?? 0 }));
  const bounds = boundsFor(sourceScreens);
  const groupId = `${groups[0].file_key}:${groups[0].page_id}:manual:${crypto.randomUUID()}`;
  withTransaction(() => {
    dbRun(`INSERT INTO design_groups(group_id, file_key, page_id, section_path, name, kind, source, confidence,
      bounds_x, bounds_y, bounds_width, bounds_height, sort_order, group_hash, manual_locked, status, updated_at)
      VALUES(?, ?, ?, '[]', ?, ?, 'manual', 1, ?, ?, ?, ?, ?, ?, 1, 'active', ?)`,
    [groupId, groups[0].file_key, groups[0].page_id, name || groups.map((group) => group.name).join(" + "),
      groups.some((group) => group.kind === "flow") ? "flow" : groups[0].kind,
      bounds.x, bounds.y, bounds.width, bounds.height, Math.min(...groups.map((group) => group.sort_order)),
      hashId(members.map((member) => member.screen_id).sort().join("|"), 32), new Date().toISOString()]);
    members.forEach((member, index) => {
      dbRun(`INSERT INTO design_group_members(group_id, screen_id, lane_key, lane_name, lane_order, step_index,
        sort_order, canvas_x, canvas_y, canvas_width, canvas_height) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [groupId, member.screen_id, member.lane_key, member.lane_name, member.lane_order, member.step_index,
        index, member.canvas_x, member.canvas_y, member.canvas_width, member.canvas_height]);
      dbRun("UPDATE screens SET group_id = ?, variant_lane = ?, step_index = ? WHERE screen_id = ?",
        [groupId, member.lane_name, member.step_index, member.screen_id]);
    });
    groups.forEach((group) => dbRun("DELETE FROM design_groups WHERE group_id = ?", [group.group_id]));
  });
  return groupDetail(groupId);
}

export function splitGroup(groupId, screenIds, name = null) {
  const group = groupDetail(groupId);
  if (!group) throw new Error("设计组不存在。");
  const selected = group.members.filter((member) => screenIds.includes(member.screen_id));
  if (!selected.length || selected.length === group.members.length) throw new Error("拆分成员必须是当前设计组的非空子集。");
  const newGroupId = `${group.file_key}:${group.page_id}:manual:${crypto.randomUUID()}`;
  const bounds = boundsFor(selected.map((member) => ({ ...member, width: member.canvas_width, height: member.canvas_height })));
  withTransaction(() => {
    dbRun(`INSERT INTO design_groups(group_id, file_key, page_id, section_path, name, kind, source, confidence,
      bounds_x, bounds_y, bounds_width, bounds_height, sort_order, group_hash, manual_locked, status, updated_at)
      VALUES(?, ?, ?, ?, ?, ?, 'manual', 1, ?, ?, ?, ?, ?, ?, 1, 'active', ?)`,
    [newGroupId, group.file_key, group.page_id, group.section_path, name || `${group.name} · 拆分`, group.kind,
      bounds.x, bounds.y, bounds.width, bounds.height, group.sort_order + 1,
      hashId(selected.map((member) => member.screen_id).sort().join("|"), 32), new Date().toISOString()]);
    selected.forEach((member) => {
      dbRun("DELETE FROM design_group_members WHERE group_id = ? AND screen_id = ?", [groupId, member.screen_id]);
      dbRun(`INSERT INTO design_group_members(group_id, screen_id, lane_key, lane_name, lane_order, step_index,
        sort_order, canvas_x, canvas_y, canvas_width, canvas_height) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [newGroupId, member.screen_id, member.lane_key, member.lane_name, member.lane_order, member.step_index,
        member.sort_order, member.canvas_x, member.canvas_y, member.canvas_width, member.canvas_height]);
      dbRun("UPDATE screens SET group_id = ? WHERE screen_id = ?", [newGroupId, member.screen_id]);
    });
    dbRun("UPDATE design_groups SET manual_locked = 1, source = 'manual', updated_at = ? WHERE group_id = ?",
      [new Date().toISOString(), groupId]);
  });
  return { original: groupDetail(groupId), created: groupDetail(newGroupId) };
}

export function updateGroupMembers(groupId, memberUpdates) {
  const group = dbGet("SELECT group_id FROM design_groups WHERE group_id = ?", [groupId]);
  if (!group) throw new Error("设计组不存在。");
  withTransaction(() => {
    for (const update of memberUpdates) {
      const existing = dbGet("SELECT * FROM design_group_members WHERE group_id = ? AND screen_id = ?", [groupId, update.screenId]);
      if (!existing) continue;
      const laneName = String(update.laneName ?? existing.lane_name);
      const laneOrder = Number.isInteger(update.laneOrder) ? update.laneOrder : existing.lane_order;
      const stepIndex = Number.isInteger(update.stepIndex) ? update.stepIndex : existing.step_index;
      const sortOrder = Number.isInteger(update.sortOrder) ? update.sortOrder : existing.sort_order;
      dbRun(`UPDATE design_group_members SET lane_name = ?, lane_order = ?, step_index = ?, sort_order = ?
        WHERE group_id = ? AND screen_id = ?`, [laneName, laneOrder, stepIndex, sortOrder, groupId, update.screenId]);
      dbRun("UPDATE screens SET variant_lane = ?, step_index = ? WHERE screen_id = ?", [laneName, stepIndex, update.screenId]);
    }
    dbRun("UPDATE design_groups SET manual_locked = 1, source = 'manual', updated_at = ? WHERE group_id = ?",
      [new Date().toISOString(), groupId]);
  });
  return groupDetail(groupId);
}

export const designGroupTestHelpers = { buildRows, splitWideRows, combineVariantRows, laneAssignments };
