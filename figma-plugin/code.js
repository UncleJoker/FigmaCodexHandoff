/* global figma, __html__ */
// Reads only the open Figma document and streams each UI to the localhost handoff service.
figma.showUI(__html__, { width: 440, height: 620, themeColors: true });

let pendingApiRequest = null;
let shouldCancel = false;
let requestSequence = 0;
let workerOptions = null;
let workerBusy = false;
let workerTimer = null;
let activeWorkerJobId = null;
const figmaOperationTimeoutMs = 120_000;
const uploadTimeoutMs = 120_000;
const figmaConnectionRetryCount = 3;
const figmaConnectionRetryDelayMs = 3_000;

function withTimeout(operation, timeoutMs, description) {
  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => reject(Object.assign(
      new Error(`${description}超过 ${Math.round(timeoutMs / 1000)} 秒，任务将断点重试。`),
      { captureTimeout: true },
    )), timeoutMs);
    Promise.resolve(operation).then(
      (value) => { clearTimeout(timeoutId); resolve(value); },
      (error) => { clearTimeout(timeoutId); reject(error); },
    );
  });
}

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function isFigmaConnectionError(error) {
  return /Unable to establish connection to Figma after \d+ seconds/i.test(readableErrorMessage(error));
}

// Figma can briefly reject page hydration while a large document is still
// connecting. Retry the native page load before handing recovery to the queue.
async function loadFigmaPage(page) {
  for (let attempt = 1; attempt <= figmaConnectionRetryCount; attempt += 1) {
    try {
      await withTimeout(page.loadAsync(), figmaOperationTimeoutMs, `加载 Page「${page.name}」`);
      return;
    } catch (error) {
      if (!isFigmaConnectionError(error) || attempt === figmaConnectionRetryCount) throw error;
      figma.ui.postMessage({
        type: "worker-recovery",
        message: `Figma 页面连接超时，正在自动重试 ${attempt}/${figmaConnectionRetryCount}`,
      });
      await wait(figmaConnectionRetryDelayMs);
    }
  }
}

function bytesToBase64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

function imageMimeType(bytes) {
  if (bytes.length >= 8 && bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  return "application/octet-stream";
}

function requestApi(pathname, payload, timeoutMs = uploadTimeoutMs) {
  if (pendingApiRequest) return Promise.reject(new Error("上一个本地导入请求尚未完成。"));
  const requestId = String(++requestSequence);
  figma.ui.postMessage({ type: "api-request", requestId, pathname, payload });
  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      if (pendingApiRequest?.requestId !== requestId) return;
      pendingApiRequest = null;
      reject(Object.assign(
        new Error(`上传并保存超过 ${Math.round(timeoutMs / 1000)} 秒，任务将断点重试。`),
        { captureTimeout: true },
      ));
    }, timeoutMs);
    pendingApiRequest = {
      requestId,
      resolve: (value) => { clearTimeout(timeoutId); resolve(value); },
      reject: (error) => { clearTimeout(timeoutId); reject(error); },
    };
  });
}

async function catalogEntries(container, pageMetadata, sectionPath, sectionIds, output, scanState = { visited: 0, deadline: Date.now() + figmaOperationTimeoutMs }) {
  for (const child of container.children || []) {
    scanState.visited += 1;
    if (Date.now() > scanState.deadline) throw new Error(`扫描 Page「${pageMetadata.name}」超过 ${Math.round(figmaOperationTimeoutMs / 1000)} 秒`);
    if (scanState.visited % 200 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
    if (child.type === "SECTION") {
      await catalogEntries(child, pageMetadata, sectionPath.concat(child.name), sectionIds.concat(child.id), output, scanState);
      continue;
    }
    if (child.type === "GROUP") {
      await catalogEntries(child, pageMetadata, sectionPath, sectionIds, output, scanState);
      continue;
    }
    if (child.type === "COMPONENT" || child.type === "COMPONENT_SET") {
      output.push({ page: pageMetadata, node: child, sectionPath, sectionId: sectionIds[sectionIds.length - 1] || null, catalogKind: "component" });
      continue;
    }
    if (child.type === "FRAME" || child.type === "INSTANCE") {
      output.push({ page: pageMetadata, node: child, sectionPath, sectionId: sectionIds[sectionIds.length - 1] || null, catalogKind: "screen" });
    }
  }
}

function snapshotPageMetadata(page) {
  return {
    id: page.id,
    name: String(page.name || "").trim() || `Page ${page.id}`,
    sortOrder: figma.root.children.indexOf(page),
  };
}

async function discoverEntries(scope) {
  const entries = [];
  if (scope === "selection") {
    const pageMetadata = snapshotPageMetadata(figma.currentPage);
    for (const node of figma.currentPage.selection) {
      if (["FRAME", "INSTANCE", "COMPONENT", "COMPONENT_SET"].includes(node.type)) {
        entries.push({
          page: pageMetadata,
          node,
          sectionPath: [],
          sectionId: null,
          catalogKind: ["COMPONENT", "COMPONENT_SET"].includes(node.type) ? "component" : "screen",
        });
      } else if ("children" in node) {
        await catalogEntries(node, pageMetadata, node.type === "SECTION" ? [node.name] : [], node.type === "SECTION" ? [node.id] : [], entries);
      }
    }
    return entries;
  }

  const pages = scope === "page" ? [figma.currentPage] : Array.from(figma.root.children);
  for (const page of pages) {
    await loadFigmaPage(page);
    await catalogEntries(page, snapshotPageMetadata(page), [], [], entries);
  }
  return entries;
}

function versionPartsFromPageName(pageName) {
  const matches = String(pageName || "").match(/(?:^|[^0-9])v?\s*([0-9]+(?:\.[0-9]+)+)(?![0-9])/ig) || [];
  if (!matches.length) return null;
  const versionText = matches[matches.length - 1].match(/[0-9]+(?:\.[0-9]+)+/)?.[0];
  return versionText ? versionText.split(".").map((part) => Number(part)) : null;
}

function compareVersionPartsDescending(left, right) {
  const maximumLength = Math.max(left.versionParts.length, right.versionParts.length);
  for (let index = 0; index < maximumLength; index += 1) {
    const difference = (right.versionParts[index] || 0) - (left.versionParts[index] || 0);
    if (difference) return difference;
  }
  return right.documentOrder - left.documentOrder;
}

async function discoverLatestVersionPageEntries(pageLimit) {
  const versionPages = Array.from(figma.root.children)
    .map((page, documentOrder) => ({ page, documentOrder, versionParts: versionPartsFromPageName(page.name) }))
    .filter((entry) => entry.versionParts)
    .sort(compareVersionPartsDescending)
    .slice(0, Math.max(1, Number(pageLimit) || 3));
  if (!versionPages.length) {
    throw new Error("当前文件没有名称包含版本号的 Page；请将 Page 命名为 1.0、2.1 等格式，或在站点选择具体 Page 同步。");
  }
  const entries = [];
  for (const versionPage of versionPages) {
    await loadFigmaPage(versionPage.page);
    await catalogEntries(versionPage.page, snapshotPageMetadata(versionPage.page), [], [], entries);
  }
  figma.ui.postMessage({
    type: "queue-scope",
    pageNames: versionPages.map((entry) => entry.page.name),
    total: entries.length,
  });
  return entries;
}

async function allDescendants(rootNode, description) {
  const nodes = [];
  const stack = [rootNode];
  const deadline = Date.now() + figmaOperationTimeoutMs;
  while (stack.length) {
    if (Date.now() > deadline) throw new Error(`${description}超过 ${Math.round(figmaOperationTimeoutMs / 1000)} 秒`);
    const node = stack.pop();
    nodes.push(node);
    if (nodes.length % 500 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
    if ("children" in node) {
      for (let index = node.children.length - 1; index >= 0; index -= 1) stack.push(node.children[index]);
    }
  }
  return nodes;
}

async function collectImageAssets(rootNode, reportStage = () => {}) {
  const hashes = new Set();
  for (const node of await allDescendants(rootNode, "扫描图片素材")) {
    for (const field of ["fills", "strokes"]) {
      if (!(field in node) || !Array.isArray(node[field])) continue;
      for (const paint of node[field]) {
        if (paint && paint.type === "IMAGE" && paint.imageHash) hashes.add(paint.imageHash);
      }
    }
  }
  const assets = [];
  let imageIndex = 0;
  for (const imageRef of hashes) {
    imageIndex += 1;
    reportStage(`导出图片素材 ${imageIndex}/${hashes.size}`);
    const image = figma.getImageByHash(imageRef);
    if (!image) continue;
    try {
      const bytes = await withTimeout(image.getBytesAsync(), figmaOperationTimeoutMs, `导出图片素材 ${imageIndex}/${hashes.size}`);
      assets.push({ imageRef, mimeType: imageMimeType(bytes), base64: bytesToBase64(bytes) });
    } catch (error) {
      console.warn(`无法导出图片 ${imageRef}: ${error.message}`);
    }
  }
  return assets;
}

async function collectVectorAssets(rootNode, reportStage = () => {}) {
  const exportableTypes = new Set(["VECTOR", "BOOLEAN_OPERATION", "LINE", "ELLIPSE", "POLYGON", "STAR"]);
  const assets = [];
  const vectorNodes = (await allDescendants(rootNode, "扫描矢量素材"))
    .filter((node) => exportableTypes.has(node.type) && typeof node.exportAsync === "function");
  for (let vectorIndex = 0; vectorIndex < vectorNodes.length; vectorIndex += 1) {
    const node = vectorNodes[vectorIndex];
    reportStage(`导出矢量素材 ${vectorIndex + 1}/${vectorNodes.length}`);
    try {
      const svg = await withTimeout(
        node.exportAsync({ format: "SVG_STRING", svgOutlineText: false, svgIdAttribute: true }),
        figmaOperationTimeoutMs,
        `导出矢量素材 ${vectorIndex + 1}/${vectorNodes.length}`,
      );
      assets.push({ nodeId: node.id, name: node.name, type: node.type, format: "svg", text: svg });
    } catch (error) {
      console.warn(`无法导出矢量 ${node.id}: ${error.message}`);
    }
    if (shouldCancel) break;
  }
  return assets;
}

async function exportEntry(entry, includeElementAssets, reportStage = () => {}) {
  reportStage("读取完整元素树");
  const restExport = await withTimeout(entry.node.exportAsync({ format: "JSON_REST_V1" }), figmaOperationTimeoutMs, `读取「${entry.node.name}」元素树`);
  const document = restExport.document || restExport;
  reportStage("生成 2x 页面截图");
  const preview2x = await withTimeout(
    entry.node.exportAsync({ format: "PNG", constraint: { type: "SCALE", value: 2 } }),
    figmaOperationTimeoutMs,
    `生成「${entry.node.name}」2x 截图`,
  );
  let preview3x = null;
  try {
    reportStage("生成 3x 页面截图");
    preview3x = await withTimeout(
      entry.node.exportAsync({ format: "PNG", constraint: { type: "SCALE", value: 3 } }),
      figmaOperationTimeoutMs,
      `生成「${entry.node.name}」3x 截图`,
    );
  } catch (error) {
    console.warn(`无法导出 ${entry.node.id} 的 3x 图片: ${error.message}`);
  }
  return {
    page: { id: entry.page.id, name: entry.page.name },
    sectionPath: entry.sectionPath,
    sectionId: entry.sectionId,
    catalogKind: entry.catalogKind,
    nodeEntry: {
      document,
      components: restExport.components || {},
      componentSets: restExport.componentSets || {},
      styles: restExport.styles || {},
    },
    components: restExport.components || {},
    componentSets: restExport.componentSets || {},
    styles: restExport.styles || {},
    imageAssets: await collectImageAssets(entry.node, reportStage),
    exportedAssets: includeElementAssets ? await collectVectorAssets(entry.node, reportStage) : [],
    preview2x: bytesToBase64(preview2x),
    preview3x: preview3x ? bytesToBase64(preview3x) : null,
  };
}

async function runExport(options) {
  shouldCancel = false;
  const entries = await discoverEntries(options.scope);
  if (!entries.length) throw new Error("当前范围没有可采集的 Frame、Instance 或 Component。");
  const pages = [];
  const seenPageIds = new Set();
  for (const entry of entries) {
    if (seenPageIds.has(entry.page.id)) continue;
    seenPageIds.add(entry.page.id);
    pages.push(entry.page);
  }
  const version = `desktop-${Date.now()}`;
  const begin = await requestApi("/api/local-import/begin", {
    fileKey: options.fileKey,
    fileName: options.fileName,
    projectName: options.projectName,
    scope: options.scope,
    pages,
    totalScreens: entries.length,
    version,
    lastModified: new Date().toISOString(),
  });
  const sessionId = begin.sessionId;
  try {
    for (let index = 0; index < entries.length; index += 1) {
      if (shouldCancel) throw new Error("用户停止本机采集");
      const entry = entries[index];
      figma.ui.postMessage({ type: "progress", phase: "export", processed: index, total: entries.length, name: entry.node.name });
      const payload = await exportEntry(entry, options.includeElementAssets);
      await requestApi("/api/local-import/screen", { ...payload, sessionId, fileKey: options.fileKey });
      figma.ui.postMessage({ type: "progress", phase: "upload", processed: index + 1, total: entries.length, name: entry.node.name });
    }
    const result = await requestApi("/api/local-import/finish", { sessionId });
    figma.ui.postMessage({ type: "complete", result });
    figma.notify(`本机采集完成：${result.processed} 个 UI，更新 ${result.changed} 个。`);
  } catch (error) {
    try {
      await requestApi("/api/local-import/abort", { sessionId, reason: error.message });
    } catch {
      // The original export error remains the actionable failure.
    }
    throw error;
  }
}

async function discoverWorkerEntries(task) {
  if (task.mode === "file") return {
    entries: await discoverEntries("file"), targetResolutions: [], expandedRequestedNodeIds: [], missingRequestedNodeIds: [],
  };
  if (task.mode === "latest-version-pages") return {
    entries: await discoverLatestVersionPageEntries(task.pageLimit), targetResolutions: [], expandedRequestedNodeIds: [], missingRequestedNodeIds: [],
  };
  if (task.mode === "page") {
    const pageMetadata = task.pages[0];
    const page = figma.root.children.find((candidate) => candidate.id === pageMetadata.id);
    if (!page) throw new Error(`当前文件中找不到 Page：${pageMetadata.name}`);
    await withTimeout(page.loadAsync(), figmaOperationTimeoutMs, `加载 Page「${pageMetadata.name}」`);
    const entries = [];
    await catalogEntries(page, snapshotPageMetadata(page), [], [], entries);
    return { entries, targetResolutions: [], expandedRequestedNodeIds: [], missingRequestedNodeIds: [] };
  }
  const entries = [];
  const targetResolutions = [];
  const expandedRequestedNodeIds = [];
  const missingRequestedNodeIds = [];
  for (const target of task.nodes || []) {
    const requestedNode = await withTimeout(figma.getNodeByIdAsync(target.id), figmaOperationTimeoutMs, `读取节点「${target.name || target.id}」`);
    if (!requestedNode) {
      missingRequestedNodeIds.push(target.id);
      continue;
    }
    let page = requestedNode;
    while (page && page.type !== "PAGE") page = page.parent;
    if (!page || page.type !== "PAGE") continue;
    const pageMetadata = snapshotPageMetadata(page);
    if (requestedNode.type === "PAGE") {
      expandedRequestedNodeIds.push(target.id);
      await withTimeout(requestedNode.loadAsync(), figmaOperationTimeoutMs, `加载 Page「${requestedNode.name}」`);
      await catalogEntries(requestedNode, pageMetadata, [], [], entries);
      continue;
    }
    if (requestedNode.type === "SECTION") {
      expandedRequestedNodeIds.push(target.id);
      await catalogEntries(requestedNode, pageMetadata, [requestedNode.name], [requestedNode.id], entries);
      continue;
    }
    let node = requestedNode;
    while (node.parent && !["PAGE", "SECTION"].includes(node.parent.type)) node = node.parent;
    const sectionPath = [];
    const sectionIds = [];
    let ancestor = node.parent;
    while (ancestor && ancestor.type !== "PAGE") {
      if (ancestor.type === "SECTION") {
        sectionPath.unshift(ancestor.name);
        sectionIds.unshift(ancestor.id);
      }
      ancestor = ancestor.parent;
    }
    if (["FRAME", "INSTANCE", "COMPONENT", "COMPONENT_SET"].includes(node.type)) {
      targetResolutions.push({ requestedNodeId: target.id, captureNodeId: node.id });
      entries.push({
        page: pageMetadata,
        node,
        sectionPath,
        sectionId: sectionIds[sectionIds.length - 1] || null,
        catalogKind: ["COMPONENT", "COMPONENT_SET"].includes(node.type) ? "component" : "screen",
      });
    } else if ("children" in node) {
      const targetSectionPath = node.type === "SECTION" ? sectionPath.concat(node.name) : sectionPath;
      const targetSectionIds = node.type === "SECTION" ? sectionIds.concat(node.id) : sectionIds;
      await catalogEntries(node, pageMetadata, targetSectionPath, targetSectionIds, entries);
    }
  }
  const uniqueEntries = [...new Map(entries.map((entry) => [entry.node.id, entry])).values()];
  return { entries: uniqueEntries, targetResolutions, expandedRequestedNodeIds, missingRequestedNodeIds };
}

function workerRegistration() {
  return {
    workerId: workerOptions.workerId,
    fileKey: workerOptions.fileKey,
    fileName: workerOptions.fileName,
    pageId: figma.currentPage.id,
    pageName: figma.currentPage.name,
    pluginVersion: "12",
  };
}

function readableErrorMessage(error) {
  if (error && typeof error.message === "string" && error.message.trim()) return error.message.trim();
  if (typeof error === "string" && error.trim()) return error.trim();
  try {
    const serialized = JSON.stringify(error);
    if (serialized && serialized !== "{}") return serialized;
  } catch {
    // Fall through to a stable message when Figma throws a non-serializable value.
  }
  return String(error ?? "Figma 插件返回了未知错误");
}

function currentFileStorageKey(prefix) {
  const fileIdentity = typeof figma.fileKey === "string" && figma.fileKey ? figma.fileKey : figma.root.name;
  return `${prefix}:${fileIdentity}`;
}

function scheduleWorkerCycle(delay = 2500) {
  if (workerTimer) clearTimeout(workerTimer);
  if (!workerOptions) return;
  workerTimer = setTimeout(runWorkerCycle, delay);
}

async function executeWorkerJob(claimed) {
  const job = claimed.job;
  const captureVersion = `desktop-${Date.now()}`;
  activeWorkerJobId = job.job_id;
  shouldCancel = false;
  figma.ui.postMessage({
    type: "queue-progress", job, processed: 0, total: 0,
    name: "正在扫描 Figma Page 与顶层 UI",
  });
  const discovery = await discoverWorkerEntries(claimed.task);
  const entries = discovery.entries;
  if (!entries.length) throw new Error("任务范围没有可采集的 Frame、Instance 或 Component。");
  const completedNodeIds = new Set(claimed.task.completedNodeIds || []);
  let completedCount = entries.filter((entry) => completedNodeIds.has(entry.node.id)).length;
  let failureCount = 0;
  const failedEntries = [];
  figma.ui.postMessage({ type: "queue-progress", job, processed: completedCount, total: entries.length, name: "从上次进度继续采集" });
  for (let index = 0; index < entries.length; index += 1) {
    if (shouldCancel) throw new Error("本地 Worker 已停止或任务已取消");
    const entry = entries[index];
    if (completedNodeIds.has(entry.node.id)) continue;
    const reportStage = (stage) => figma.ui.postMessage({
      type: "queue-progress", job, processed: completedCount, total: entries.length,
      name: entry.node.name, stage,
    });
    reportStage("准备采集");
    try {
      // 自动队列只采集核心页面数据。JSON_REST_V1 已包含每个矢量节点的
      // fillGeometry/strokeGeometry，禁止在这里逐叶子调用 SVG exportAsync。
      const payload = await exportEntry(entry, false, reportStage);
      reportStage("上传并保存到内网站点");
      await requestApi(`/api/local-capture/jobs/${encodeURIComponent(job.job_id)}/screen`, {
        ...payload,
        workerId: workerOptions.workerId,
        totalTargets: entries.length,
        processedIndex: index,
        version: captureVersion,
        projectName: workerOptions.projectName,
      });
      completedCount += 1;
      figma.ui.postMessage({ type: "queue-progress", job, processed: completedCount, total: entries.length, name: entry.node.name });
    } catch (error) {
      if (error.captureTimeout || /超过\s*\d+\s*秒/.test(error.message)) throw error;
      failureCount += 1;
      failedEntries.push(`${entry.node.name}（${entry.node.id}）：${error.message}`);
      figma.ui.postMessage({
        type: "queue-progress", job, processed: completedCount, total: entries.length,
        name: entry.node.name, stage: `已跳过失败节点：${error.message}`,
      });
    }
  }
  const completed = await requestApi(`/api/local-capture/jobs/${encodeURIComponent(job.job_id)}/complete`, {
    workerId: workerOptions.workerId,
    totalTargets: entries.length,
    captureVersion,
    partial: failureCount > 0,
    failureCount,
    errorMessage: failedEntries.slice(0, 20).join("\n") || null,
    targetResolutions: discovery.targetResolutions,
    expandedRequestedNodeIds: discovery.expandedRequestedNodeIds,
    missingRequestedNodeIds: discovery.missingRequestedNodeIds,
  });
  figma.ui.postMessage({ type: "queue-complete", result: completed, job });
  figma.notify(completed.retry
    ? `采集结果尚不完整，已保留断点并自动补采：${job.scope_label}`
    : `队列采集完成：${job.scope_label}`);
  activeWorkerJobId = null;
}

async function runWorkerCycle() {
  if (!workerOptions || workerBusy || pendingApiRequest) return scheduleWorkerCycle();
  workerBusy = true;
  try {
    const claimed = await requestApi("/api/local-capture/jobs/claim", workerRegistration());
    figma.ui.postMessage({ type: "worker-state", running: true, registration: workerRegistration(), job: claimed.job });
    if (claimed.job) await executeWorkerJob(claimed);
  } catch (error) {
    const failureMessage = readableErrorMessage(error);
    if (activeWorkerJobId && workerOptions) {
      try {
        await requestApi(`/api/local-capture/jobs/${encodeURIComponent(activeWorkerJobId)}/fail`, {
          workerId: workerOptions.workerId,
          errorMessage: failureMessage,
          retry: !shouldCancel,
        });
      } catch {
        // The queue lease will recover the task if the local service disappeared.
      }
    }
    figma.ui.postMessage({ type: "queue-failed", error: failureMessage, jobId: activeWorkerJobId });
    activeWorkerJobId = null;
  } finally {
    workerBusy = false;
    scheduleWorkerCycle();
  }
}

figma.ui.onmessage = async (message) => {
  if (message.type === "api-response" && pendingApiRequest?.requestId === message.requestId) {
    const pending = pendingApiRequest;
    pendingApiRequest = null;
    if (message.ok) pending.resolve(message.payload);
    else pending.reject(new Error(message.error || "本机导入接口调用失败。"));
    return;
  }
  if (message.type === "cancel") {
    shouldCancel = true;
    return;
  }
  if (message.type === "ui-ready") {
    const savedFileKey = await figma.clientStorage.getAsync(`file-key:${figma.root.name}`).catch(() => "");
    const savedWorkerId = await figma.clientStorage.getAsync(currentFileStorageKey("worker-id")).catch(() => "");
    const workerEnabled = await figma.clientStorage.getAsync(`worker-enabled:${figma.root.name}`).catch(() => false);
    figma.ui.postMessage({
      type: "ready",
      fileKey: typeof figma.fileKey === "string" ? figma.fileKey : "",
      savedFileKey: savedFileKey || "",
      savedWorkerId: savedWorkerId || "",
      workerEnabled: Boolean(workerEnabled),
      fileName: figma.root.name || "Figma 文件",
      currentPage: figma.currentPage.name,
      selectionCount: figma.currentPage.selection.length,
    });
    return;
  }
  if (message.type === "worker-cancel-request") {
    shouldCancel = true;
    return;
  }
  if (message.type === "start-worker") {
    workerOptions = message.options;
    await figma.clientStorage.setAsync(`file-key:${figma.root.name}`, workerOptions.fileKey).catch(() => {});
    await figma.clientStorage.setAsync(currentFileStorageKey("worker-id"), workerOptions.workerId).catch(() => {});
    await figma.clientStorage.setAsync(`worker-enabled:${figma.root.name}`, true).catch(() => {});
    shouldCancel = false;
    figma.ui.postMessage({ type: "worker-state", running: true, registration: workerRegistration(), job: null });
    scheduleWorkerCycle(0);
    return;
  }
  if (message.type === "stop-worker") {
    shouldCancel = true;
    workerOptions = null;
    if (workerTimer) clearTimeout(workerTimer);
    workerTimer = null;
    await figma.clientStorage.setAsync(`worker-enabled:${figma.root.name}`, false).catch(() => {});
    figma.ui.postMessage({ type: "worker-state", running: false, registration: null, job: null });
    return;
  }
  if (message.type !== "start") return;
  try {
    await runExport(message.options);
  } catch (error) {
    figma.ui.postMessage({ type: "failed", error: error.message });
    figma.notify(`采集失败：${error.message}`, { error: true, timeout: 8000 });
  }
};

figma.ui.postMessage({
  type: "ready",
  fileKey: typeof figma.fileKey === "string" ? figma.fileKey : "",
  fileName: figma.root.name || "Figma 文件",
  currentPage: figma.currentPage.name,
  selectionCount: figma.currentPage.selection.length,
});
