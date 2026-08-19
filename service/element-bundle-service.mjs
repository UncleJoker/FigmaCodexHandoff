// Builds temporary, node-scoped Figma handoff bundles without persisting browser selections.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ZipArchive } from "archiver";
import sharp from "sharp";
import { dbGet } from "./database.mjs";
import { createBundleSignature } from "./bundle-service.mjs";
import { loadConfig, requireBundleSecret } from "./config.mjs";
import { bundlesDirectory, resolveProjectPath, toStoredPath } from "./paths.mjs";
import { sanitizeFilename } from "./normalizer.mjs";
import { pageScopedDirectory } from "./storage-layout.mjs";

const smartContainerTypes = new Set(["FRAME", "GROUP", "COMPONENT", "COMPONENT_SET", "INSTANCE"]);
const vectorTypes = new Set(["VECTOR", "BOOLEAN_OPERATION", "LINE", "ELLIPSE", "POLYGON", "REGULAR_POLYGON", "STAR"]);
const handoffInstructionVersion = "v2-temp-cleanup-no-figma-read";

function readScreenContext(screen) {
  return JSON.parse(fs.readFileSync(resolveProjectPath(screen.context_path), "utf8"));
}

function flattenElementTree(elements) {
  const nodes = [];
  const byId = new Map();
  function visit(node, parentId, depth, order) {
    const entry = { node, parentId, depth, order };
    nodes.push(entry);
    if (node.id) byId.set(node.id, entry);
    (node.children ?? []).forEach((child, index) => visit(child, node.id ?? parentId, depth + 1, index));
  }
  (elements ?? []).forEach((node, index) => visit(node, null, 0, index));
  return { nodes, byId };
}

function boundsFor(node) {
  const bounds = node.bounds ?? node.absoluteBoundingBox;
  if (!bounds) return null;
  return {
    x: Number(bounds.x ?? 0),
    y: Number(bounds.y ?? 0),
    width: Number(bounds.width ?? 0),
    height: Number(bounds.height ?? 0),
    relativeX: Number(bounds.relativeX ?? 0),
    relativeY: Number(bounds.relativeY ?? 0),
  };
}

export function elementIndexForScreen(screenId) {
  const screen = dbGet("SELECT * FROM screens WHERE screen_id = ?", [screenId]);
  if (!screen) return null;
  const context = readScreenContext(screen);
  const { nodes } = flattenElementTree(context.elements);
  const canvasWidth = Number(context.canvas?.width ?? 0);
  const canvasHeight = Number(context.canvas?.height ?? 0);
  return {
    screen: {
      screenId: screen.screen_id,
      name: screen.name,
      nodeHash: screen.node_hash,
      rootNodeId: context.frame?.id ?? screen.node_id,
      canvas: context.canvas,
    },
    nodes: nodes.map(({ node, parentId, depth, order }) => {
      const bounds = boundsFor(node);
      const intersectsCanvas = Boolean(bounds
        && bounds.relativeX < canvasWidth && bounds.relativeY < canvasHeight
        && bounds.relativeX + bounds.width > 0 && bounds.relativeY + bounds.height > 0);
      return {
        nodeId: node.id,
        parentId,
        depth,
        order,
        name: node.name ?? node.id,
        type: node.type ?? "UNKNOWN",
        visible: node.visible !== false && Number(node.opacity ?? 1) > 0 && intersectsCanvas,
        bounds,
        hasChildren: Boolean(node.children?.length),
        isSmartContainer: smartContainerTypes.has(node.type),
      };
    }).filter((node) => Boolean(node.nodeId)),
  };
}

function ancestorIds(entry, byId) {
  const result = [];
  let parentId = entry?.parentId;
  while (parentId) {
    result.push(parentId);
    parentId = byId.get(parentId)?.parentId ?? null;
  }
  return result;
}

function normalizeSelectedEntries(nodeIds, byId) {
  const unique = [...new Set(nodeIds)].map((nodeId) => byId.get(nodeId)).filter(Boolean);
  const selectedIds = new Set(unique.map((entry) => entry.node.id));
  return unique.filter((entry) => !ancestorIds(entry, byId).some((ancestorId) => selectedIds.has(ancestorId)));
}

function subtreeNodeIds(entries) {
  const ids = new Set();
  function visit(node) {
    if (node.id) ids.add(node.id);
    (node.children ?? []).forEach(visit);
  }
  entries.forEach((entry) => visit(entry.node));
  return ids;
}

function unionBounds(entries) {
  const boxes = entries.map((entry) => boundsFor(entry.node)).filter((box) => box && box.width > 0 && box.height > 0);
  if (!boxes.length) return null;
  const left = Math.min(...boxes.map((box) => box.relativeX));
  const top = Math.min(...boxes.map((box) => box.relativeY));
  const right = Math.max(...boxes.map((box) => box.relativeX + box.width));
  const bottom = Math.max(...boxes.map((box) => box.relativeY + box.height));
  return { relativeX: left, relativeY: top, width: right - left, height: bottom - top };
}

function commonAncestor(selectedEntries, byId) {
  if (!selectedEntries.length) return null;
  const chains = selectedEntries.map((entry) => [entry.node.id, ...ancestorIds(entry, byId)]);
  return chains[0].find((nodeId) => chains.every((chain) => chain.includes(nodeId))) ?? null;
}

function layoutSummary(node) {
  if (!node) return null;
  return {
    nodeId: node.id,
    name: node.name,
    type: node.type,
    bounds: boundsFor(node),
    layoutMode: node.layoutMode ?? null,
    layoutWrap: node.layoutWrap ?? null,
    itemSpacing: node.itemSpacing ?? null,
    paddingLeft: node.paddingLeft ?? null,
    paddingRight: node.paddingRight ?? null,
    paddingTop: node.paddingTop ?? null,
    paddingBottom: node.paddingBottom ?? null,
    constraints: node.constraints ?? null,
    primaryAxisAlignItems: node.primaryAxisAlignItems ?? null,
    counterAxisAlignItems: node.counterAxisAlignItems ?? null,
  };
}

function selectionHash(screenHash, entries, parentEntry) {
  const payload = {
    screenHash,
    nodeIds: entries.map((entry) => entry.node.id).sort(),
    nodes: entries.map((entry) => entry.node),
    parent: layoutSummary(parentEntry?.node),
  };
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function selectedImageRefs(entries) {
  const refs = new Set();
  function visit(node) {
    for (const paint of [...(node.fills ?? []), ...(node.strokes ?? [])]) if (paint?.imageRef) refs.add(paint.imageRef);
    (node.children ?? []).forEach(visit);
  }
  entries.forEach((entry) => visit(entry.node));
  return refs;
}

function selectedComponentIds(entries) {
  const ids = new Set();
  function visit(node) {
    if (node.componentId) ids.add(node.componentId);
    if (["COMPONENT", "COMPONENT_SET"].includes(node.type) && node.id) ids.add(node.id);
    (node.children ?? []).forEach(visit);
  }
  entries.forEach((entry) => visit(entry.node));
  return ids;
}

function selectedElementAssets(context, entries, subtreeIds) {
  const assetsByNodeId = new Map(
    (context.elementAssets ?? []).filter((asset) => subtreeIds.has(asset.nodeId)).map((asset) => [asset.nodeId, asset]),
  );
  function visit(node) {
    if (node.id && vectorTypes.has(node.type) && !assetsByNodeId.has(node.id)) {
      assetsByNodeId.set(node.id, {
        nodeId: node.id,
        name: node.name,
        type: node.type,
        visible: node.visible !== false,
        bounds: boundsFor(node),
        fills: node.fills ?? [],
        strokes: node.strokes ?? [],
        fillGeometry: node.fillGeometry ?? [],
        strokeGeometry: node.strokeGeometry ?? [],
        exportSettings: node.exportSettings ?? [],
      });
    }
    (node.children ?? []).forEach(visit);
  }
  entries.forEach((entry) => visit(entry.node));
  return [...assetsByNodeId.values()];
}

function selectionDirectory(screen, hash) {
  return path.join(
    pageScopedDirectory(bundlesDirectory, screen.file_key, screen.page_name, screen.page_id),
    "elements",
    sanitizeFilename(screen.node_id),
    hash.slice(0, 24),
  );
}

export function elementBundlePathFor(screenId, hash, instructionVersion = null) {
  const screen = dbGet("SELECT * FROM screens WHERE screen_id = ?", [screenId]);
  if (!screen) return null;
  return path.join(selectionDirectory(screen, hash), `figma-element-handoff${instructionVersion ? `-${sanitizeFilename(instructionVersion)}` : ""}.zip`);
}

async function createCrop(sourcePath, destinationPath, selectionBounds, canvas) {
  const source = sharp(resolveProjectPath(sourcePath));
  const metadata = await source.metadata();
  const scaleX = Number(metadata.width) / Number(canvas.width);
  const scaleY = Number(metadata.height) / Number(canvas.height);
  const left = Math.max(0, Math.round(selectionBounds.relativeX * scaleX));
  const top = Math.max(0, Math.round(selectionBounds.relativeY * scaleY));
  const right = Math.min(Number(metadata.width), Math.round((selectionBounds.relativeX + selectionBounds.width) * scaleX));
  const bottom = Math.min(Number(metadata.height), Math.round((selectionBounds.relativeY + selectionBounds.height) * scaleY));
  if (right <= left || bottom <= top) throw Object.assign(new Error("选中节点没有可裁剪的可见区域。"), { code: "NO_VISUAL_BOUNDS" });
  await source.extract({ left, top, width: right - left, height: bottom - top }).png().toFile(destinationPath);
  return { left, top, width: right - left, height: bottom - top, sourceWidth: metadata.width, sourceHeight: metadata.height };
}

async function createHighlightedPage(sourcePath, destinationPath, crop) {
  const borderWidth = Math.max(3, Math.round(Math.min(crop.sourceWidth, crop.sourceHeight) / 220));
  const color = { r: 255, g: 77, b: 36, alpha: 0.95 };
  const bars = [
    { left: crop.left, top: crop.top, width: crop.width, height: borderWidth },
    { left: crop.left, top: crop.top + crop.height - borderWidth, width: crop.width, height: borderWidth },
    { left: crop.left, top: crop.top, width: borderWidth, height: crop.height },
    { left: crop.left + crop.width - borderWidth, top: crop.top, width: borderWidth, height: crop.height },
  ];
  const composites = [];
  for (const bar of bars) {
    const input = await sharp({ create: { width: Math.max(1, bar.width), height: Math.max(1, bar.height), channels: 4, background: color } }).png().toBuffer();
    composites.push({ input, left: Math.max(0, bar.left), top: Math.max(0, bar.top) });
  }
  await sharp(resolveProjectPath(sourcePath)).composite(composites).png().toFile(destinationPath);
}

async function ensureSelectionAssets(context, entries, vectorAssets, directory) {
  const assetsDirectory = path.join(directory, "assets");
  fs.mkdirSync(assetsDirectory, { recursive: true, mode: 0o700 });
  const manifest = [];
  const imageRefs = selectedImageRefs(entries);
  const missingImageRefs = [];
  for (const [index, imageRef] of [...imageRefs].entries()) {
    const existing = (context.assets ?? []).find((asset) => asset.imageRef === imageRef && asset.path && fs.existsSync(resolveProjectPath(asset.path)));
    if (existing) {
      manifest.push({ kind: "image-fill", imageRef, nodeId: null, sourcePath: existing.path, bundleName: `assets/image-${String(index + 1).padStart(3, "0")}${path.extname(existing.path) || ".bin"}`, sha256: existing.hash ?? null });
      continue;
    }
    missingImageRefs.push(imageRef);
  }
  if (missingImageRefs.length) {
    throw Object.assign(
      new Error(`选区缺少 ${missingImageRefs.length} 个原始图片素材，请先点击“同步选中模块”后重试。`),
      { code: "ASSET_INCOMPLETE", missingImageRefs },
    );
  }

  const visibleVectorAssets = vectorAssets.filter((asset) => asset.visible !== false);
  for (const [index, asset] of visibleVectorAssets.entries()) {
    if (asset.path && fs.existsSync(resolveProjectPath(asset.path))) {
      const extension = path.extname(asset.path) || ".svg";
      const filename = `vector-${String(index + 1).padStart(3, "0")}-${sanitizeFilename(asset.nodeId)}${extension}`;
      manifest.push({
        kind: "vector-source",
        nodeId: asset.nodeId,
        name: asset.name,
        sourcePath: asset.path,
        bundleName: `assets/${filename}`,
        sha256: asset.sha256 ?? null,
        delivery: "cached-source",
      });
      continue;
    }
    manifest.push({
      kind: "vector-geometry",
      nodeId: asset.nodeId,
      name: asset.name,
      delivery: "element-assets.json",
      geometryAvailable: Boolean(asset.fillGeometry?.length || asset.strokeGeometry?.length),
    });
  }
  return manifest;
}

function cachedSelectionContext(screen) {
  const cached = dbGet(
    `SELECT context_path, source FROM ai_contexts
     WHERE screen_id = ? AND node_hash = ? AND status = 'ready'`,
    [screen.screen_id, screen.node_hash],
  );
  if (cached?.source === "figma-desktop-mcp" && cached.context_path && fs.existsSync(resolveProjectPath(cached.context_path))) {
    return {
      text: fs.readFileSync(resolveProjectPath(cached.context_path), "utf8"),
      source: "cached-figma-desktop-mcp",
    };
  }
  return {
    source: "figma-plugin-context",
    text: [
      "# Figma plugin selection context",
      "",
      "The authoritative selection data is stored in elements.json, parent-context.json and element-assets.json.",
      "No live Figma MCP or REST request was made while creating this bundle.",
    ].join("\n"),
  };
}

async function writeArchive(destinationPath, entries) {
  const temporaryPath = `${destinationPath}.tmp-${process.pid}-${Date.now()}`;
  await new Promise((resolve, reject) => {
    const output = fs.createWriteStream(temporaryPath, { mode: 0o600 });
    const archive = new ZipArchive({ zlib: { level: 9 } });
    output.on("close", resolve);
    output.on("error", reject);
    archive.on("error", reject);
    archive.pipe(output);
    for (const entry of entries) {
      const sourcePath = resolveProjectPath(entry.path);
      if (sourcePath && fs.existsSync(sourcePath)) archive.file(sourcePath, { name: entry.name });
      else archive.append(entry.content ?? "", { name: entry.name });
    }
    archive.finalize();
  });
  fs.renameSync(temporaryPath, destinationPath);
}

function implementationPrompt(context, selection, mcpSource) {
  return `# Implement selected module from ${context.frame.name}\n\nImplement only the selected module while preserving its placement inside the source screen.\n\nDo not call Figma MCP, Figma REST APIs, browser automation, or reopen the Figma source URL. The URL below is provenance only; this downloaded bundle is the authoritative and complete input for this task.\n\n- Read module@2x.png and page-highlighted.png first.\n- Read elements.json, parent-context.json and element-assets.json before coding.\n- Preserve the selected nodes' original spacing, hierarchy, styles and parent constraints.\n- Reuse cached original images and vector sources from assets/.\n- When a vector is delivered as geometry, read its fillGeometry/strokeGeometry from element-assets.json; module@2x.png is the visual reference for the complete logical module.\n- Apply the target repository AGENTS.md and validate the module in its host page.\n\nFigma: ${context.file.sourceUrl}\nSelected nodes: ${selection.nodeIds.join(", ")}\nSelection bounds: ${selection.bounds.width} × ${selection.bounds.height} at (${selection.bounds.relativeX}, ${selection.bounds.relativeY})\nCached context source: ${mcpSource}`;
}

export async function ensureElementBundle(screenId, { nodeIds = [], screenNodeHash = "" } = {}) {
  const screen = dbGet("SELECT * FROM screens WHERE screen_id = ?", [screenId]);
  if (!screen) throw Object.assign(new Error("UI 不存在。"), { code: "NOT_FOUND" });
  if (screenNodeHash && screen.node_hash !== screenNodeHash) throw Object.assign(new Error("页面已更新，请重新打开元素检查器。"), { code: "STALE_SCREEN" });
  const context = readScreenContext(screen);
  const { byId } = flattenElementTree(context.elements);
  const selectedEntries = normalizeSelectedEntries(nodeIds, byId);
  if (!selectedEntries.length) throw Object.assign(new Error("请选择至少一个页面元素。"), { code: "EMPTY_SELECTION" });
  const bounds = unionBounds(selectedEntries);
  if (!bounds) throw Object.assign(new Error("所选元素没有可见坐标，请选择它的父级容器。"), { code: "NO_VISUAL_BOUNDS" });
  const commonAncestorId = commonAncestor(selectedEntries, byId);
  const commonAncestorEntry = commonAncestorId ? byId.get(commonAncestorId) : null;
  const parentEntry = commonAncestorEntry?.parentId ? byId.get(commonAncestorEntry.parentId) : null;
  const hash = selectionHash(screen.node_hash, selectedEntries, parentEntry);
  const directory = selectionDirectory(screen, hash);
  const bundlePath = elementBundlePathFor(screenId, hash, handoffInstructionVersion);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });

  if (!fs.existsSync(bundlePath)) {
    const subtreeIds = subtreeNodeIds(selectedEntries);
    const selection = { schemaVersion: 1, screenId, screenNodeHash: screen.node_hash, selectionHash: hash, nodeIds: selectedEntries.map((entry) => entry.node.id), commonAncestorId, bounds, generatedAt: new Date().toISOString() };
    const ancestors = commonAncestorEntry ? [commonAncestorEntry, ...ancestorIds(commonAncestorEntry, byId).map((nodeId) => byId.get(nodeId)).filter(Boolean)] : [];
    const siblings = parentEntry?.node.children?.filter((node) => !subtreeIds.has(node.id)).map(layoutSummary) ?? [];
    const parentContext = { commonAncestor: layoutSummary(commonAncestorEntry?.node), parent: layoutSummary(parentEntry?.node), ancestors: ancestors.map((entry) => layoutSummary(entry.node)), siblings };
    const selectedComponentIdSet = selectedComponentIds(selectedEntries);
    const elementAssets = selectedElementAssets(context, selectedEntries, subtreeIds);
    const variables = Object.fromEntries(Object.entries(context.variables ?? {}).filter(([nodeId]) => subtreeIds.has(nodeId)));
    const annotations = (context.annotations ?? []).filter((annotation) => subtreeIds.has(annotation.nodeId));
    const components = (context.components ?? []).filter((component) => selectedComponentIdSet.has(component.id));
    const preview2x = context.imageExports?.find((item) => Number(item.scale) === 2)?.path ?? screen.preview_path;
    const preview3x = context.imageExports?.find((item) => Number(item.scale) === 3)?.path ?? null;
    if (!preview2x || !fs.existsSync(resolveProjectPath(preview2x))) throw Object.assign(new Error("页面预览尚未同步完成。"), { code: "ASSET_INCOMPLETE" });
    const module2x = path.join(directory, "module@2x.png");
    const highlighted = path.join(directory, "page-highlighted.png");
    const crop2x = await createCrop(preview2x, module2x, bounds, context.canvas);
    await createHighlightedPage(preview2x, highlighted, crop2x);
    let module3x = null;
    if (preview3x && fs.existsSync(resolveProjectPath(preview3x))) {
      module3x = path.join(directory, "module@3x.png");
      await createCrop(preview3x, module3x, bounds, context.canvas);
    }
    const assetManifest = await ensureSelectionAssets(context, selectedEntries, elementAssets, directory);
    const cachedContext = cachedSelectionContext(screen);
    const mcpText = cachedContext.text;
    const mcpSource = cachedContext.source;
    const entries = [
      { name: "implementation-prompt.md", content: implementationPrompt(context, selection, mcpSource) },
      { name: "selection.json", content: JSON.stringify(selection, null, 2) },
      { name: "elements.json", content: JSON.stringify(selectedEntries.map((entry) => entry.node), null, 2) },
      { name: "parent-context.json", content: JSON.stringify(parentContext, null, 2) },
      { name: "variables.json", content: JSON.stringify(variables, null, 2) },
      { name: "annotations.json", content: JSON.stringify(annotations, null, 2) },
      { name: "components.json", content: JSON.stringify(components, null, 2) },
      { name: "element-assets.json", content: JSON.stringify(elementAssets, null, 2) },
      { name: "asset-manifest.json", content: JSON.stringify(assetManifest.map((item) => Object.fromEntries(Object.entries(item).filter(([key]) => key !== "sourcePath"))), null, 2) },
      { name: "mcp-element-context.md", content: mcpText },
      { name: "module@2x.png", path: toStoredPath(module2x) },
      { name: "page.png", path: preview2x },
      { name: "page-highlighted.png", path: toStoredPath(highlighted) },
    ];
    if (module3x) entries.push({ name: "module@3x.png", path: toStoredPath(module3x) });
    for (const asset of assetManifest) {
      if (asset.bundleName && asset.sourcePath) entries.push({ name: asset.bundleName, path: asset.sourcePath });
    }
    await writeArchive(bundlePath, entries);
  }

  const config = loadConfig();
  const bundleId = Buffer.from(JSON.stringify({ type: "element", screenId, selectionHash: hash, instructionVersion: handoffInstructionVersion }), "utf8").toString("base64url");
  const expires = Math.floor(Date.now() / 1000) + 30 * 60;
  const signature = createBundleSignature(bundleId, expires, requireBundleSecret());
  const downloadUrl = `${String(config.publicBaseUrl).replace(/\/$/, "")}/ai-bundles/${bundleId}?expires=${expires}&signature=${encodeURIComponent(signature)}`;
  const names = selectedEntries.map((entry) => entry.node.name ?? entry.node.id).join("、");
  const copyText = `请实现 Figma 页面「${context.frame.name}」中的模块「${names}」。本次任务只能使用下载的交付包；禁止调用 Figma MCP、Figma REST API、浏览器自动化或重新读取下面的 Figma 原地址。原地址只用于溯源。\n\n先把组件级交付包下载到系统临时目录并解压：\n\n\`\`\`bash\nHANDOFF_TMP_DIR="$(mktemp -d /tmp/figma-element-handoff.XXXXXX)"\ncurl -fL '${downloadUrl}' -o "$HANDOFF_TMP_DIR/handoff.zip"\nmkdir -p "$HANDOFF_TMP_DIR/package"\nunzip -q "$HANDOFF_TMP_DIR/handoff.zip" -d "$HANDOFF_TMP_DIR/package"\nprintf '%s\\n' "$HANDOFF_TMP_DIR/package"\n\`\`\`\n\n记录命令输出的临时目录绝对路径。先读取其中的 implementation-prompt.md、selection.json、page-highlighted.png、module@2x.png、elements.json、parent-context.json、element-assets.json、asset-manifest.json 和 assets/，再开始实现。需要落地的正式资源应复制到目标项目，不能引用临时目录。\n\n实现和验证完成后，使用刚才记录的实际临时目录路径执行 \`rm -rf -- "$HANDOFF_TMP_DIR"\`，删除 ZIP 和解压资源；不要使用通配符，也不要删除已复制到目标项目的正式资源。\n\nFigma source（仅溯源，禁止通过 MCP/REST/浏览器读取）: ${context.file.sourceUrl}\nBundle link expires in 30 minutes.`;
  return { bundleId, bundlePath, expires, signature, downloadUrl, copyText, selectionHash: hash };
}
