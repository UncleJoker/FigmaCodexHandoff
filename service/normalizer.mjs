// Converts Figma's broad node format into a stable, AI-oriented ScreenContextV1 tree.
import crypto from "node:crypto";

function stableSort(value) {
  if (Array.isArray(value)) return value.map(stableSort);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, stableSort(child)]),
  );
}

function normalizeBox(box, rootBox) {
  if (!box) return null;
  return {
    x: box.x,
    y: box.y,
    width: box.width,
    height: box.height,
    relativeX: rootBox ? box.x - rootBox.x : box.x,
    relativeY: rootBox ? box.y - rootBox.y : box.y,
  };
}

export function normalizeDevStatus(value) {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return null;
  const candidate = value.type ?? value.status ?? value.state;
  return typeof candidate === "string" ? candidate : null;
}

export function normalizeElement(node, rootBox) {
  const { children, ...nodeFields } = node;
  const normalized = { ...nodeFields };
  if (node.absoluteBoundingBox) normalized.bounds = normalizeBox(node.absoluteBoundingBox, rootBox);
  if (Array.isArray(children)) {
    normalized.children = children.map((child) => normalizeElement(child, rootBox));
  }
  return normalized;
}

function collectByPredicate(node, predicate, results = []) {
  if (predicate(node)) results.push(node);
  for (const child of node.children ?? []) collectByPredicate(child, predicate, results);
  return results;
}

function collectImageReferences(node) {
  const references = new Set();
  collectByPredicate(node, () => true).forEach((candidate) => {
    for (const paint of [...(candidate.fills ?? []), ...(candidate.strokes ?? [])]) {
      if (paint?.imageRef) references.add(paint.imageRef);
    }
  });
  return [...references];
}

function collectVariables(node) {
  const variables = {};
  collectByPredicate(node, () => true).forEach((candidate) => {
    if (candidate.boundVariables && Object.keys(candidate.boundVariables).length) {
      variables[candidate.id] = candidate.boundVariables;
    }
  });
  return variables;
}

function collectAnnotations(node) {
  return collectByPredicate(node, (candidate) => Array.isArray(candidate.annotations) && candidate.annotations.length)
    .flatMap((candidate) => candidate.annotations.map((annotation) => ({ nodeId: candidate.id, nodeName: candidate.name, ...annotation })));
}

function collectInteractions(node) {
  return collectByPredicate(node, (candidate) => Array.isArray(candidate.interactions) && candidate.interactions.length)
    .flatMap((candidate) => candidate.interactions.map((interaction) => ({ nodeId: candidate.id, nodeName: candidate.name, ...interaction })));
}

function collectElementAssets(node, rootBox) {
  const vectorNodeTypes = new Set(["VECTOR", "BOOLEAN_OPERATION", "LINE", "ELLIPSE", "POLYGON", "REGULAR_POLYGON", "STAR"]);
  return collectByPredicate(node, (candidate) => (
    vectorNodeTypes.has(candidate.type) || (Array.isArray(candidate.exportSettings) && candidate.exportSettings.length > 0)
  )).map((candidate) => ({
    nodeId: candidate.id,
    name: candidate.name,
    type: candidate.type,
    visible: candidate.visible !== false,
    bounds: normalizeBox(candidate.absoluteBoundingBox, rootBox),
    relativeTransform: candidate.relativeTransform ?? null,
    fills: candidate.fills ?? [],
    strokes: candidate.strokes ?? [],
    fillGeometry: candidate.fillGeometry ?? [],
    strokeGeometry: candidate.strokeGeometry ?? [],
    exportSettings: candidate.exportSettings ?? [],
    componentId: candidate.componentId ?? null,
  }));
}

function componentSummary(node, components, componentSets) {
  const ids = new Set();
  collectByPredicate(node, (candidate) => Boolean(candidate.componentId)).forEach((candidate) => ids.add(candidate.componentId));
  if (["COMPONENT", "COMPONENT_SET"].includes(node.type)) ids.add(node.id);
  return [...ids].map((id) => ({ id, ...(components?.[id] ?? componentSets?.[id] ?? {}) }));
}

function discoverScreensInContainer(container, page, sectionPath, sectionIds, screens, componentNodes, pendingContainers) {
  for (const child of container.children ?? []) {
    if (child.type === "SECTION") {
      const childSectionPath = [...sectionPath, child.name];
      const childSectionIds = [...sectionIds, child.id];
      if (Array.isArray(child.children) && child.children.length > 0) {
        discoverScreensInContainer(child, page, childSectionPath, childSectionIds, screens, componentNodes, pendingContainers);
      } else {
        pendingContainers.push({ nodeId: child.id, page, sectionPath: childSectionPath, sectionIds: childSectionIds });
      }
      continue;
    }
    if (child.type === "GROUP") {
      if (Array.isArray(child.children) && child.children.length > 0) {
        discoverScreensInContainer(child, page, sectionPath, sectionIds, screens, componentNodes, pendingContainers);
      } else {
        pendingContainers.push({ nodeId: child.id, page, sectionPath, sectionIds });
      }
      continue;
    }
    if (["COMPONENT", "COMPONENT_SET"].includes(child.type)) {
      componentNodes.push({ page, sectionPath, sectionIds, sectionId: sectionIds.at(-1) ?? null, node: child });
      continue;
    }
    if (["FRAME", "INSTANCE"].includes(child.type)) {
      screens.push({ page, sectionPath, sectionIds, sectionId: sectionIds.at(-1) ?? null, node: child });
    }
  }
}

export function discoverFileScreens(filePayload) {
  const screens = [];
  const componentNodes = [];
  const pendingContainers = [];
  const pages = [];
  for (const [sortOrder, page] of (filePayload.document?.children ?? []).entries()) {
    if (page.type !== "CANVAS") continue;
    pages.push({ id: page.id, name: page.name, sortOrder });
    discoverScreensInContainer(page, page, [], [], screens, componentNodes, pendingContainers);
  }
  return { pages, screens, componentNodes, pendingContainers };
}

export function discoverContainerScreens(container, { page, sectionPath = [], sectionIds = [] }) {
  const screens = [];
  const componentNodes = [];
  const pendingContainers = [];
  discoverScreensInContainer(container, page, sectionPath, sectionIds, screens, componentNodes, pendingContainers);
  return { screens, componentNodes, pendingContainers };
}

export function buildScreenContext({
  fileKey,
  filePayload,
  page,
  sectionPath,
  sectionId = null,
  node,
  assetMap = {},
  devResources = [],
  catalogKind = "screen",
}) {
  const screenId = `${fileKey}:${node.id}`;
  const rootBox = node.absoluteBoundingBox ?? { x: 0, y: 0, width: 0, height: 0 };
  const elements = [normalizeElement(node, rootBox)];
  const imageRefs = collectImageReferences(node);
  const assets = imageRefs.map((imageRef) => ({ imageRef, ...(assetMap[imageRef] ?? { status: "missing" }) }));
  const sourceUrl = `https://www.figma.com/design/${fileKey}/handoff?node-id=${encodeURIComponent(node.id.replace(":", "-"))}`;
  const context = {
    schemaVersion: 2,
    screenId,
    file: {
      key: fileKey,
      name: filePayload.name,
      version: filePayload.version,
      lastModified: filePayload.lastModified,
      sourceUrl,
    },
    page: { id: page.id, name: page.name },
    sectionPath,
    sectionId,
    frame: {
      id: node.id,
      name: node.name,
      type: node.type,
      devStatus: normalizeDevStatus(node.devStatus),
      visible: node.visible !== false,
      catalogKind,
    },
    canvas: normalizeBox(rootBox, rootBox),
    elements,
    variables: collectVariables(node),
    assets,
    elementAssets: collectElementAssets(node, rootBox),
    annotations: collectAnnotations(node),
    components: componentSummary(node, filePayload.components, filePayload.componentSets),
    interactions: collectInteractions(node),
    devResources: devResources.filter((resource) => resource.node_id === node.id || resource.nodeId === node.id),
    generatedAt: new Date().toISOString(),
    mcpDesignContext: null,
  };
  const nodeHash = crypto.createHash("sha256").update(JSON.stringify(stableSort(context.elements))).digest("hex");
  context.nodeHash = nodeHash;
  return { context, nodeHash };
}

export function sanitizeFilename(value) {
  return String(value || "screen")
    .normalize("NFKC")
    .split("").filter((character) => character.charCodeAt(0) > 31).join("")
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 100) || "screen";
}
