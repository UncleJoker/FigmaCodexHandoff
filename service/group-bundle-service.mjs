// Builds visual group contact sheets and immutable multi-screen Codex handoff archives.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ZipArchive } from "archiver";
import sharp from "sharp";
import { loadConfig } from "./config.mjs";
import { createBundleSignature } from "./bundle-service.mjs";
import { requireBundleSecret } from "./config.mjs";
import { groupDetail } from "./design-groups.mjs";
import { groupBundlesDirectory, groupPreviewsDirectory, resolveProjectPath } from "./paths.mjs";
import { sanitizeFilename } from "./normalizer.mjs";

const handoffInstructionVersion = "v3-canvas-lane-identity";
const groupThumbnailVersion = "v2";
const groupThumbnailJobs = new Map();

function groupDirectory(baseDirectory, group) {
  return path.join(baseDirectory, encodeURIComponent(group.file_key), encodeURIComponent(group.page_id));
}

export function groupPreviewPathFor(groupId) {
  const group = groupDetail(groupId);
  if (!group) return null;
  return path.join(groupDirectory(groupPreviewsDirectory, group), `${sanitizeFilename(group.group_id)}-${group.group_hash.slice(0, 16)}.png`);
}

export function groupThumbnailPathFor(groupId) {
  const group = groupDetail(groupId);
  if (!group) return null;
  return path.join(groupDirectory(groupPreviewsDirectory, group), `${sanitizeFilename(group.group_id)}-${group.group_hash.slice(0, 16)}-card-${groupThumbnailVersion}.webp`);
}

async function buildGroupThumbnail(group, destinationPath) {
  const canvasWidth = 640;
  const canvasHeight = 375;
  const padding = 20;
  const scale = Math.min(
    (canvasWidth - padding * 2) / Math.max(1, group.bounds_width),
    (canvasHeight - padding * 2) / Math.max(1, group.bounds_height),
  );
  const originLeft = (canvasWidth - Math.max(1, group.bounds_width) * scale) / 2;
  const originTop = (canvasHeight - Math.max(1, group.bounds_height) * scale) / 2;
  const composites = [];
  for (const member of group.members) {
    const previewPath = resolveProjectPath(member.preview_path);
    if (!previewPath || !fs.existsSync(previewPath)) continue;
    const width = Math.max(1, Math.round((member.canvas_width || member.width || 1) * scale));
    const height = Math.max(1, Math.round((member.canvas_height || member.height || 1) * scale));
    const input = await sharp(previewPath).resize({ width, height, fit: "contain" }).webp({ quality: 72 }).toBuffer();
    composites.push({
      input,
      left: Math.max(0, Math.round(originLeft + ((member.canvas_x || 0) - (group.bounds_x || 0)) * scale)),
      top: Math.max(0, Math.round(originTop + ((member.canvas_y || 0) - (group.bounds_y || 0)) * scale)),
    });
  }
  fs.mkdirSync(path.dirname(destinationPath), { recursive: true, mode: 0o700 });
  const temporaryPath = `${destinationPath}.tmp-${process.pid}-${Date.now()}`;
  await sharp({ create: { width: canvasWidth, height: canvasHeight, channels: 4, background: "#eef2ee" } })
    .composite(composites)
    .webp({ quality: 76, effort: 5 })
    .toFile(temporaryPath);
  fs.renameSync(temporaryPath, destinationPath);
  return destinationPath;
}

// Generates one immutable card image per group hash and shares concurrent first requests.
export async function ensureGroupThumbnail(groupId) {
  const group = groupDetail(groupId);
  if (!group) throw new Error("设计组不存在。");
  const destinationPath = groupThumbnailPathFor(groupId);
  if (fs.existsSync(destinationPath)) return destinationPath;
  if (groupThumbnailJobs.has(destinationPath)) return groupThumbnailJobs.get(destinationPath);
  const thumbnailJob = buildGroupThumbnail(group, destinationPath).finally(() => groupThumbnailJobs.delete(destinationPath));
  groupThumbnailJobs.set(destinationPath, thumbnailJob);
  return thumbnailJob;
}

export function groupBundlePathFor(groupId, groupHash = null, instructionVersion = null) {
  const group = groupDetail(groupId);
  if (!group) return null;
  return path.join(groupDirectory(groupBundlesDirectory, group), `${sanitizeFilename(group.group_id)}-${(groupHash ?? group.group_hash).slice(0, 16)}${instructionVersion ? `-${sanitizeFilename(instructionVersion)}` : ""}.zip`);
}

export function groupScreensPathFor(groupId, groupHash = null) {
  const group = groupDetail(groupId);
  if (!group) return null;
  return path.join(groupDirectory(groupBundlesDirectory, group), `${sanitizeFilename(group.group_id)}-${(groupHash ?? group.group_hash).slice(0, 16)}-screens.zip`);
}

export async function ensureGroupPreview(groupId) {
  const group = groupDetail(groupId);
  if (!group) throw new Error("设计组不存在。");
  const destinationPath = groupPreviewPathFor(groupId);
  if (fs.existsSync(destinationPath)) return destinationPath;
  const canvasWidth = 1400;
  const canvasHeight = 820;
  const padding = 44;
  const scale = Math.min(
    1,
    (canvasWidth - padding * 2) / Math.max(1, group.bounds_width),
    (canvasHeight - padding * 2) / Math.max(1, group.bounds_height),
  );
  const composites = [];
  for (const member of group.members) {
    const previewPath = resolveProjectPath(member.preview_path);
    if (!previewPath || !fs.existsSync(previewPath)) continue;
    const width = Math.max(1, Math.round((member.canvas_width || member.width || 1) * scale));
    const height = Math.max(1, Math.round((member.canvas_height || member.height || 1) * scale));
    const input = await sharp(previewPath).resize({ width, height, fit: "contain" }).png().toBuffer();
    composites.push({
      input,
      left: Math.max(0, Math.round(padding + ((member.canvas_x || 0) - (group.bounds_x || 0)) * scale)),
      top: Math.max(0, Math.round(padding + ((member.canvas_y || 0) - (group.bounds_y || 0)) * scale)),
    });
  }
  fs.mkdirSync(path.dirname(destinationPath), { recursive: true, mode: 0o700 });
  const temporaryPath = `${destinationPath}.tmp-${process.pid}-${Date.now()}`;
  await sharp({ create: { width: canvasWidth, height: canvasHeight, channels: 4, background: "#eef2ee" } })
    .composite(composites)
    .png({ compressionLevel: 9 })
    .toFile(temporaryPath);
  fs.renameSync(temporaryPath, destinationPath);
  return destinationPath;
}

function readContext(member) {
  const contextPath = resolveProjectPath(member.context_path);
  return contextPath && fs.existsSync(contextPath) ? JSON.parse(fs.readFileSync(contextPath, "utf8")) : null;
}

function flowPrompt(group) {
  const canvasLanes = [...new Map(group.members
    .slice()
    .sort((left, right) => left.lane_order - right.lane_order || left.step_index - right.step_index)
    .map((member) => [member.lane_order, {
      laneKey: member.lane_key,
      laneName: member.lane_name,
      laneOrder: member.lane_order,
    }])).values()];
  return `# Implement Figma design group: ${group.name}

This archive is the complete handoff for one UI flow or asset set. Do not implement only the first screenshot.

Do not call Figma MCP, Figma REST APIs, browser automation, or reopen any Figma source URL found in the bundle. Those URLs are provenance only; this downloaded bundle is the authoritative and complete input for this task.

## Required workflow

1. Read group.json and inspect contact-sheet.png to understand the complete canvas arrangement.
2. Read every screen context under screens/ in canvas-row and step order.
3. Preserve navigation, state transitions, prototype relationships and the original canvas-row identity. Repeated labels such as light/dark are display themes, not row identifiers.
4. Reuse assets/ by content hash; do not redraw Figma assets.
5. Follow the target repository AGENTS.md and applicable skills before editing.

## Group

- Type: ${group.kind}
- Source: ${group.source}
- Canvas rows: ${canvasLanes.map((lane) => `${lane.laneOrder + 1}:${lane.laneName} (${lane.laneKey})`).join(", ")}
- Screens: ${group.members.length}
- Figma file: ${group.file_key}
- Page: ${group.page_id}

For KCLiOS, use UIKit, SnapKit, a single design scale, AppFont/AppTheme, transparent @2x/@3x assets and accessibility identifiers. Validate the complete flow on small and large supported devices.`;
}

async function writeArchive(destinationPath, entries) {
  fs.mkdirSync(path.dirname(destinationPath), { recursive: true, mode: 0o700 });
  const temporaryPath = `${destinationPath}.tmp-${process.pid}-${Date.now()}`;
  await new Promise((resolve, reject) => {
    const output = fs.createWriteStream(temporaryPath, { mode: 0o600 });
    const archive = new ZipArchive({ zlib: { level: 9 } });
    output.on("close", resolve);
    output.on("error", reject);
    archive.on("error", reject);
    archive.pipe(output);
    for (const entry of entries) {
      if (entry.path && fs.existsSync(resolveProjectPath(entry.path))) archive.file(resolveProjectPath(entry.path), { name: entry.name });
      else archive.append(entry.content ?? "", { name: entry.name });
    }
    archive.finalize();
  });
  fs.renameSync(temporaryPath, destinationPath);
}

export async function ensureGroupScreensArchive(groupId) {
  const group = groupDetail(groupId);
  if (!group) throw new Error("设计组不存在。");
  const destinationPath = groupScreensPathFor(groupId, group.group_hash);
  if (fs.existsSync(destinationPath)) return destinationPath;
  const missingMembers = group.members.filter((member) => {
    const previewPath = resolveProjectPath(member.preview_path);
    return !previewPath || !fs.existsSync(previewPath);
  });
  if (missingMembers.length) {
    throw Object.assign(new Error(`该流程还有 ${missingMembers.length} 个页面截图未采集完成，请先同步此组。`), { code: "GROUP_PREVIEW_INCOMPLETE" });
  }
  const entries = group.members
    .slice()
    .sort((left, right) => left.lane_order - right.lane_order || left.step_index - right.step_index)
    .map((member) => ({
      name: `${String(member.lane_order + 1).padStart(2, "0")}-${sanitizeFilename(member.lane_name)}/${String(member.step_index + 1).padStart(2, "0")}-${sanitizeFilename(member.name)}-${sanitizeFilename(member.node_id)}.png`,
      path: member.preview_path,
    }));
  await writeArchive(destinationPath, entries);
  return destinationPath;
}

export async function ensureGroupBundle(groupId) {
  const group = groupDetail(groupId);
  if (!group) throw new Error("设计组不存在。");
  const previewPath = await ensureGroupPreview(groupId);
  const destinationPath = groupBundlePathFor(groupId, group.group_hash, handoffInstructionVersion);
  if (!fs.existsSync(destinationPath)) {
    const entries = [
      { name: "flow-implementation-prompt.md", content: flowPrompt(group) },
      { name: "group.json", content: JSON.stringify({ schemaVersion: 1, ...group }, null, 2) },
      { name: "contact-sheet.png", path: previewPath },
    ];
    const assetPaths = new Map();
    group.members.forEach((member) => {
      const context = readContext(member);
      if (!context) return;
      const memberDirectory = `screens/${String(member.lane_order + 1).padStart(2, "0")}-${sanitizeFilename(member.lane_name)}/${String(member.step_index + 1).padStart(2, "0")}-${sanitizeFilename(member.name)}`;
      entries.push({ name: `${memberDirectory}/context.json`, content: JSON.stringify(context, null, 2) });
      entries.push({ name: `${memberDirectory}/elements.json`, content: JSON.stringify(context.elements ?? [], null, 2) });
      if (member.preview_path) entries.push({ name: `${memberDirectory}/screen.png`, path: member.preview_path });
      for (const asset of [...(context.assets ?? []), ...(context.imageExports ?? [])]) {
        const assetPath = resolveProjectPath(asset.path);
        if (!assetPath || !fs.existsSync(assetPath)) continue;
        const assetHash = asset.sha256 || asset.hash || crypto.createHash("sha256").update(fs.readFileSync(assetPath)).digest("hex");
        assetPaths.set(assetHash, assetPath);
      }
    });
    [...assetPaths.entries()].forEach(([assetHash, assetPath]) => {
      entries.push({ name: `assets/${assetHash.slice(0, 24)}${path.extname(assetPath) || ".bin"}`, path: assetPath });
    });
    await writeArchive(destinationPath, entries);
  }
  const bundleId = Buffer.from(JSON.stringify({ type: "group", groupId, groupHash: group.group_hash, instructionVersion: handoffInstructionVersion }), "utf8").toString("base64url");
  const expires = Math.floor(Date.now() / 1000) + 30 * 60;
  const signature = createBundleSignature(bundleId, expires, requireBundleSecret());
  const baseUrl = String(loadConfig().publicBaseUrl).replace(/\/$/, "");
  const downloadUrl = `${baseUrl}/ai-bundles/${bundleId}?expires=${expires}&signature=${encodeURIComponent(signature)}`;
  const copyText = `请实现完整 Figma 设计组「${group.name}」，不要只实现其中一张页面。本次任务只能使用下载的交付包；禁止调用 Figma MCP、Figma REST API、浏览器自动化或读取包内记录的 Figma 原地址，原地址只用于溯源。\n\n把完整流程包下载到系统临时目录并解压：\n\n\`\`\`bash\nHANDOFF_TMP_DIR="$(mktemp -d /tmp/figma-flow-handoff.XXXXXX)"\ncurl -fL '${downloadUrl}' -o "$HANDOFF_TMP_DIR/handoff.zip"\nmkdir -p "$HANDOFF_TMP_DIR/package"\nunzip -q "$HANDOFF_TMP_DIR/handoff.zip" -d "$HANDOFF_TMP_DIR/package"\nprintf '%s\\n' "$HANDOFF_TMP_DIR/package"\n\`\`\`\n\n记录命令输出的临时目录绝对路径。先读取其中的 flow-implementation-prompt.md、group.json、contact-sheet.png、screens/ 和 assets/，再严格按 lane_order、lane_key 与 step_index 还原 Figma 画布行并验收；相同的浅色/深色名称不代表同一行。需要落地的正式资源应复制到目标项目，不能引用临时目录。\n\n实现和验证完成后，使用刚才记录的实际临时目录路径执行 \`rm -rf -- "$HANDOFF_TMP_DIR"\`，删除 ZIP 和解压资源；不要使用通配符，也不要删除已复制到目标项目的正式资源。\n\nBundle link expires in 30 minutes.`;
  return { bundleId, bundlePath: destinationPath, expires, signature, downloadUrl, copyText };
}
