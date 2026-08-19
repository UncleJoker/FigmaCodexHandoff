// Exposes the read-only intranet API, SSO boundary, and signed Codex bundle downloads.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import { loadConfig } from "./config.mjs";
import { dbAll, dbGet, getSyncStatus } from "./database.mjs";
import { ensureAiContext, inspectMcpStatus } from "./mcp-client.mjs";
import { bundlePathFor, decodeBundleId, ensureScreenBundle, verifyBundleSignature } from "./bundle-service.mjs";
import { sanitizeFilename } from "./normalizer.mjs";
import { resolveProjectPath } from "./paths.mjs";
import { deduplicateVisualScreens } from "./screen-dedup.mjs";
import { isSyncRunning } from "./sync-service.mjs";
import { isDiscoveryRunning, runDiscovery } from "./discovery-service.mjs";
import { isTargetedSyncRunning } from "./targeted-sync-service.mjs";
import { groupDetail, groupMemberRows, groupRows, mergeGroups, splitGroup, updateGroup, updateGroupMembers } from "./design-groups.mjs";
import { ensureGroupBundle, ensureGroupPreview, ensureGroupScreensArchive, ensureGroupThumbnail, groupBundlePathFor } from "./group-bundle-service.mjs";
import { elementBundlePathFor, elementIndexForScreen, ensureElementBundle } from "./element-bundle-service.mjs";
import { createCaptureFromUrl } from "./direct-capture-service.mjs";
import { resolveFigmaLink } from "./figma-link-service.mjs";
import { appendChunkedJsonUpload, consumeChunkedJsonUpload } from "./chunked-json-upload.mjs";
import {
  abortLocalImport,
  beginLocalImport,
  finishLocalImport,
  importLocalScreen,
  isLocalImportRunning,
} from "./local-import-service.mjs";
import {
  cancelCaptureJob,
  captureTargetForFileName,
  claimCaptureJob,
  completeCaptureJob,
  createExplicitNodeCaptureJob,
  createCaptureJobs,
  failCaptureJob,
  getCaptureJob,
  heartbeatCaptureWorker,
  listCaptureJobs,
  nextCaptureAutomationTarget,
  recordCaptureJobScreen,
  reportCaptureRecovery,
  registerCaptureWorker,
  retryCaptureJob,
  skipCaptureJob,
  updateCaptureJob,
} from "./capture-queue-service.mjs";

const pausedLegacyNoteFileKey = "od5IehwMtZHplG6OIosb0l";
const preferredNoteIntegrationFileKey = "w18J9SVjl585unAvE5XBYS";

function json(response, status, payload, extraHeaders = {}) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...extraHeaders });
  response.end(JSON.stringify(payload));
}

function clientIp(request) {
  const forwarded = request.headers["x-forwarded-for"];
  const value = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(",")[0]?.trim();
  return String(value || request.socket.remoteAddress || "").replace(/^::ffff:/, "");
}

function ipv4Number(address) {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  return parts.reduce((result, part) => ((result << 8) | part) >>> 0, 0);
}

export function matchesCidr(address, cidr) {
  if (address === "::1") address = "127.0.0.1";
  const [network, prefixValue = "32"] = cidr.split("/");
  const ip = ipv4Number(address);
  const base = ipv4Number(network);
  const prefix = Number(prefixValue);
  if (ip === null || base === null || prefix < 0 || prefix > 32) return false;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (ip & mask) === (base & mask);
}

function isInternalRequest(request, config) {
  return config.allowedCidrs.some((cidr) => matchesCidr(clientIp(request), cidr));
}

function isSsoAuthorized(request, config) {
  if (config.authMode === "cidr-only") return isInternalRequest(request, config);
  const ip = clientIp(request);
  if (config.allowLocalhostWithoutSso && ["127.0.0.1", "::1"].includes(ip)) return true;
  return Boolean(request.headers[String(config.trustedUserHeader).toLowerCase()]);
}

function corsHeaders(request) {
  const origin = request.headers.origin;
  if (origin && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin)) {
    return { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Headers": "content-type", "Access-Control-Allow-Methods": "GET,POST,PATCH,OPTIONS" };
  }
  return {};
}

function importCorsHeaders(requestUrl) {
  if (!requestUrl.pathname.startsWith("/api/local-import/") && !requestUrl.pathname.startsWith("/api/local-capture/")) return {};
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "content-type, content-encoding, x-upload-total, x-upload-encoding",
    "Access-Control-Allow-Methods": "POST,OPTIONS",
  };
}

function sendFile(response, filePath, contentType, downloadName = null, cacheControl = "private, max-age=300") {
  const resolvedPath = resolveProjectPath(filePath);
  if (!resolvedPath || !fs.existsSync(resolvedPath)) return json(response, 404, { error: "文件不存在" });
  const stat = fs.statSync(resolvedPath);
  const headers = { "Content-Type": contentType, "Content-Length": String(stat.size), "Cache-Control": cacheControl };
  if (downloadName) headers["Content-Disposition"] = `attachment; filename="${downloadName.replace(/"/g, "")}"`;
  response.writeHead(200, headers);
  fs.createReadStream(resolvedPath).pipe(response);
}

async function readJsonBody(request, { maximumBytes = 1024 * 1024, allowGzip = false } = {}) {
  const chunks = [];
  let byteSize = 0;
  for await (const chunk of request) {
    byteSize += chunk.length;
    if (byteSize > maximumBytes) throw new Error("请求内容过大。");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const compressed = Buffer.concat(chunks);
  const encoding = String(request.headers["content-encoding"] ?? "").toLowerCase();
  const bytes = allowGzip && encoding === "gzip" ? zlib.gunzipSync(compressed) : compressed;
  if (bytes.length > maximumBytes * 8) throw new Error("解压后的请求内容过大。");
  return JSON.parse(bytes.toString("utf8"));
}

function screenRows({ fileKey = null, pageId = null } = {}) {
  const rows = dbAll(`SELECT s.*, f.name AS file_name, f.project_id, f.last_modified AS file_last_modified,
    p.name AS project_name,
    a.status AS ai_status, a.source AS ai_source, a.error_message AS ai_error
    FROM screens s
    JOIN files f ON f.file_key = s.file_key
    JOIN projects p ON p.id = f.project_id
    LEFT JOIN ai_contexts a ON a.screen_id = s.screen_id AND a.node_hash = s.node_hash
    WHERE f.status IN ('active', 'out_of_range') AND s.archived_at IS NULL
      AND (? IS NULL OR s.file_key = ?) AND (? IS NULL OR s.page_id = ?)
    ORDER BY CASE WHEN UPPER(COALESCE(s.dev_status, '')) LIKE '%READY%' THEN 0 ELSE 1 END,
      p.name, f.name, s.page_name, s.name, s.updated_at DESC`, [fileKey, fileKey, pageId, pageId]);
  return deduplicateVisualScreens(rows);
}

function catalogVersion() {
  const version = dbGet(`SELECT
    (SELECT COUNT(*) FROM files) AS file_count,
    (SELECT COALESCE(MAX(COALESCE(last_sync_at, last_modified, '')), '') FROM files) AS file_updated_at,
    (SELECT COUNT(*) FROM pages WHERE status = 'active') AS page_count,
    (SELECT COALESCE(MAX(last_seen_at), '') FROM pages) AS page_updated_at,
    (SELECT COUNT(*) FROM screens WHERE archived_at IS NULL) AS screen_count,
    (SELECT COALESCE(MAX(updated_at), '') FROM screens WHERE archived_at IS NULL) AS screen_updated_at,
    (SELECT COUNT(*) FROM design_groups WHERE status = 'active') AS group_count,
    (SELECT COALESCE(MAX(updated_at), '') FROM design_groups WHERE status = 'active') AS group_updated_at`);
  return { token: Object.values(version).join(":"), ...version };
}

function fileRows() {
  return dbAll(`SELECT f.*, p.name AS project_name,
      COUNT(DISTINCT CASE WHEN s.preview_hash IS NULL THEN s.screen_id ELSE s.page_id || ':' || s.preview_hash END) AS screen_count
    FROM files f JOIN projects p ON p.id = f.project_id
    LEFT JOIN screens s ON s.file_key = f.file_key AND s.archived_at IS NULL
    GROUP BY f.file_key ORDER BY p.name, f.name`);
}

function pageRows() {
  return dbAll(`SELECT pg.file_key, pg.page_id, pg.name, pg.sort_order, pg.status,
      pg.last_seen_at,
      COUNT(DISTINCT CASE WHEN s.preview_hash IS NULL THEN s.screen_id ELSE s.preview_hash END) AS screen_count
    FROM pages pg
    LEFT JOIN screens s ON s.file_key = pg.file_key AND s.page_id = pg.page_id AND s.archived_at IS NULL
    WHERE pg.status = 'active'
    GROUP BY pg.file_key, pg.page_id
    ORDER BY pg.file_key, pg.sort_order, pg.name`);
}

function flattenElements(elements, result = new Map()) {
  for (const element of elements ?? []) {
    if (element.id) result.set(element.id, element);
    flattenElements(element.children, result);
  }
  return result;
}

function previousScreenContext(screen) {
  const snapshots = dbAll(
    "SELECT version, snapshot_path, created_at FROM snapshots WHERE file_key = ? AND version <> ? ORDER BY created_at DESC",
    [screen.file_key, screen.snapshot_version],
  );
  for (const snapshot of snapshots) {
    const contextPath = path.join(resolveProjectPath(snapshot.snapshot_path), "screens", `${sanitizeFilename(screen.node_id)}.json`);
    if (fs.existsSync(contextPath)) return { snapshot, context: JSON.parse(fs.readFileSync(contextPath, "utf8")) };
  }
  return null;
}

function screenDiff(screen) {
  const current = JSON.parse(fs.readFileSync(resolveProjectPath(screen.context_path), "utf8"));
  const previous = previousScreenContext(screen);
  if (!previous) return { available: false, currentVersion: screen.snapshot_version };
  const currentNodes = flattenElements(current.elements);
  const previousNodes = flattenElements(previous.context.elements);
  const added = [...currentNodes.keys()].filter((nodeId) => !previousNodes.has(nodeId));
  const removed = [...previousNodes.keys()].filter((nodeId) => !currentNodes.has(nodeId));
  const changed = [...currentNodes.keys()].filter((nodeId) => {
    if (!previousNodes.has(nodeId)) return false;
    return JSON.stringify(currentNodes.get(nodeId)) !== JSON.stringify(previousNodes.get(nodeId));
  });
  return {
    available: true,
    currentVersion: screen.snapshot_version,
    previousVersion: previous.snapshot.version,
    previousCreatedAt: previous.snapshot.created_at,
    summary: { added: added.length, removed: removed.length, changed: changed.length },
    nodes: { added: added.slice(0, 200), removed: removed.slice(0, 200), changed: changed.slice(0, 200) },
  };
}

export function createHandoffServer() {
  return http.createServer(async (request, response) => {
    const config = loadConfig({ required: false });
    const requestUrl = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
    const cors = { ...corsHeaders(request), ...importCorsHeaders(requestUrl) };
    if (request.method === "OPTIONS") {
      response.writeHead(204, cors);
      response.end();
      return;
    }

    try {
      const bundleMatch = requestUrl.pathname.match(/^\/ai-bundles\/([^/]+)$/);
      if (bundleMatch) {
        if (!isInternalRequest(request, config)) return json(response, 403, { error: "仅允许公司内网访问" });
        const bundleId = bundleMatch[1];
        const expires = Number(requestUrl.searchParams.get("expires"));
        const signature = requestUrl.searchParams.get("signature");
        const verification = verifyBundleSignature(bundleId, expires, signature);
        if (verification.expired) return json(response, 410, { error: "下载链接已过期" });
        if (!verification.valid) return json(response, 403, { error: "下载签名无效" });
        const decoded = decodeBundleId(bundleId);
        if (!decoded) return json(response, 400, { error: "Bundle ID 无效" });
        const bundlePath = decoded.type === "group"
          ? groupBundlePathFor(decoded.groupId, decoded.groupHash, decoded.instructionVersion)
          : decoded.type === "element"
            ? elementBundlePathFor(decoded.screenId, decoded.selectionHash, decoded.instructionVersion)
            : bundlePathFor(decoded.screenId, decoded.nodeHash, decoded.instructionVersion);
        const downloadName = decoded.type === "group"
          ? "figma-flow-handoff.zip"
          : decoded.type === "element" ? "figma-element-handoff.zip" : "figma-codex-handoff.zip";
        return sendFile(response, bundlePath, "application/zip", downloadName);
      }

      const localImportRequest = requestUrl.pathname.startsWith("/api/local-import/");
      const localCaptureRequest = requestUrl.pathname.startsWith("/api/local-capture/");
      const localhostOnlyRequest = localImportRequest || localCaptureRequest;
      if (localhostOnlyRequest && !["127.0.0.1", "::1"].includes(clientIp(request))) {
        return json(response, 403, { error: "本机采集接口只允许 Figma Desktop 访问 localhost。" }, cors);
      }
      if (!localhostOnlyRequest && !isSsoAuthorized(request, config)) return json(response, 401, { error: "缺少可信 SSO 身份" }, cors);

      if (requestUrl.pathname === "/api/local-capture/workers/register" && request.method === "POST") {
        return json(response, 200, registerCaptureWorker(await readJsonBody(request, { allowGzip: true })), cors);
      }
      if (requestUrl.pathname === "/api/local-capture/workers/heartbeat" && request.method === "POST") {
        return json(response, 200, heartbeatCaptureWorker(await readJsonBody(request, { allowGzip: true })), cors);
      }
      if (requestUrl.pathname === "/api/local-capture/automation/next" && request.method === "GET") {
        const temporaryExclusions = requestUrl.searchParams.getAll("excludeFileKey");
        return json(response, 200, nextCaptureAutomationTarget([
          ...(config.captureAutomationPausedFileKeys ?? []),
          ...temporaryExclusions,
        ]), cors);
      }
      if (requestUrl.pathname === "/api/local-capture/automation/current-file" && request.method === "GET") {
        return json(response, 200, captureTargetForFileName(requestUrl.searchParams.get("fileName")), cors);
      }
      const automationSkipMatch = requestUrl.pathname.match(/^\/api\/local-capture\/automation\/jobs\/([^/]+)\/skip$/);
      if (automationSkipMatch && request.method === "POST") {
        return json(response, 200, skipCaptureJob(
          decodeURIComponent(automationSkipMatch[1]),
          await readJsonBody(request, { allowGzip: true }),
        ), cors);
      }
      const automationRecoveryMatch = requestUrl.pathname.match(/^\/api\/local-capture\/automation\/jobs\/([^/]+)\/recovery$/);
      if (automationRecoveryMatch && request.method === "POST") {
        return json(response, 200, reportCaptureRecovery(
          decodeURIComponent(automationRecoveryMatch[1]),
          await readJsonBody(request, { allowGzip: true }),
        ), cors);
      }
      if (requestUrl.pathname === "/api/local-capture/jobs/claim" && request.method === "POST") {
        return json(response, 200, claimCaptureJob(await readJsonBody(request, { allowGzip: true })), cors);
      }
      const chunkUploadMatch = requestUrl.pathname.match(/^\/api\/local-capture\/uploads\/([^/]+)\/chunks\/(\d+)$/);
      if (chunkUploadMatch && request.method === "POST") {
        const upload = await appendChunkedJsonUpload(
          request,
          decodeURIComponent(chunkUploadMatch[1]),
          Number(chunkUploadMatch[2]),
        );
        return json(response, 200, upload, cors);
      }
      const localCaptureJobMatch = requestUrl.pathname.match(/^\/api\/local-capture\/jobs\/([^/]+)\/(screen|complete|fail)$/);
      if (localCaptureJobMatch && request.method === "POST") {
        const requestBody = await readJsonBody(request, {
          maximumBytes: localCaptureJobMatch[2] === "screen" ? 32 * 1024 * 1024 : 1024 * 1024,
          allowGzip: true,
        });
        const body = localCaptureJobMatch[2] === "screen" && requestBody.chunkUploadId
          ? consumeChunkedJsonUpload(requestBody.chunkUploadId)
          : requestBody;
        const jobId = decodeURIComponent(localCaptureJobMatch[1]);
        if (localCaptureJobMatch[2] === "screen") return json(response, 200, await recordCaptureJobScreen(body.workerId, jobId, body), cors);
        if (localCaptureJobMatch[2] === "complete") return json(response, 200, completeCaptureJob(body.workerId, jobId, body), cors);
        return json(response, 200, failCaptureJob(body.workerId, jobId, body), cors);
      }

      if (requestUrl.pathname === "/api/local-import/begin" && request.method === "POST") {
        if (isSyncRunning() || isTargetedSyncRunning() || isLocalImportRunning()) {
          return json(response, 409, { error: "已有同步或本地采集正在运行，请完成后再开始。" }, cors);
        }
        const body = await readJsonBody(request, { maximumBytes: 4 * 1024 * 1024, allowGzip: true });
        return json(response, 201, beginLocalImport(body), cors);
      }
      if (requestUrl.pathname === "/api/local-import/screen" && request.method === "POST") {
        const body = await readJsonBody(request, { maximumBytes: 32 * 1024 * 1024, allowGzip: true });
        return json(response, 200, await importLocalScreen(body.sessionId, body), cors);
      }
      if (requestUrl.pathname === "/api/local-import/finish" && request.method === "POST") {
        const body = await readJsonBody(request, { maximumBytes: 1024 * 1024, allowGzip: true });
        return json(response, 200, finishLocalImport(body.sessionId), cors);
      }
      if (requestUrl.pathname === "/api/local-import/abort" && request.method === "POST") {
        const body = await readJsonBody(request, { maximumBytes: 1024 * 1024, allowGzip: true });
        return json(response, 200, abortLocalImport(body.sessionId, body.reason), cors);
      }

      if (requestUrl.pathname === "/api/health" && request.method === "GET") {
        const mcp = await inspectMcpStatus();
        return json(response, 200, {
          ok: true,
          configured: Boolean(config.teamId || config.fileKeys?.length),
          syncRunning: isDiscoveryRunning() || isSyncRunning() || isTargetedSyncRunning() || isLocalImportRunning(),
          mcp,
          time: new Date().toISOString(),
        }, cors);
      }
      if (requestUrl.pathname === "/api/sync/status" && request.method === "GET") {
        const status = getSyncStatus();
        return json(response, 200, {
          ...status,
          running: isDiscoveryRunning() || isSyncRunning() || isTargetedSyncRunning() || isLocalImportRunning(),
          cutoffDate: config.syncCutoffDate,
          filteredFiles: status.latestRun?.filtered_files ?? 0,
          overrideFiles: status.latestRun?.override_files ?? 0,
        }, cors);
      }
      if (requestUrl.pathname === "/api/catalog/version" && request.method === "GET") {
        return json(response, 200, catalogVersion(), cors);
      }
      if (requestUrl.pathname === "/api/sync" && request.method === "POST") {
        if (!config.teamId && !config.fileKeys?.length) return json(response, 409, { error: "请先运行 npm run setup" }, cors);
        if (config.captureMode === "figma-plugin") {
          const files = dbAll("SELECT file_key FROM files WHERE status = 'active' AND file_key <> ? ORDER BY name", [pausedLegacyNoteFileKey]);
          const jobs = files.flatMap((file) => createCaptureJobs({ scopeType: "file", fileKey: file.file_key, priority: 20, source: "manual-plugin-sync" }).jobs);
          return json(response, 202, { accepted: true, captureMode: "figma-plugin", queuedFiles: jobs.length }, cors);
        }
        runDiscovery().catch(() => {});
        return json(response, 202, { accepted: true }, cors);
      }
      if (requestUrl.pathname === "/api/sync/file" && request.method === "POST") {
        const body = await readJsonBody(request);
        if (!body.fileKey) return json(response, 400, { error: "缺少 fileKey。" }, cors);
        const file = dbGet("SELECT name FROM files WHERE file_key = ?", [body.fileKey]);
        const isNoteFile = body.fileKey === pausedLegacyNoteFileKey || file?.name === "笔记";
        const isPreferredIntegrationFile = body.fileKey === preferredNoteIntegrationFileKey
          || file?.name === "自由笔记设计整合-2025/12/25";
        const created = createCaptureJobs({
          scopeType: "file",
          fileKey: body.fileKey,
          priority: isPreferredIntegrationFile ? 600 : isNoteFile ? 500 : 150,
          source: "manual-file-sync",
          captureMode: body.captureMode ?? "all",
          captureLimit: body.captureLimit ?? null,
        });
        return json(response, 202, { accepted: true, scope: "file", jobId: created.jobs[0].job_id, reused: created.reused }, cors);
      }
      if (requestUrl.pathname === "/api/sync/page" && request.method === "POST") {
        const body = await readJsonBody(request);
        if (!body.fileKey || !body.pageId) return json(response, 400, { error: "缺少 fileKey 或 pageId。" }, cors);
        const created = createCaptureJobs({ scopeType: "page", fileKey: body.fileKey, pageId: body.pageId, priority: 100 });
        return json(response, 202, { accepted: true, scope: "page", jobId: created.jobs[0].job_id, reused: created.reused }, cors);
      }
      if (requestUrl.pathname === "/api/sync/groups" && request.method === "POST") {
        const body = await readJsonBody(request);
        const created = createCaptureJobs({ scopeType: "group", groupIds: body.groupIds ?? [], priority: 100 });
        return json(response, 202, {
          accepted: true, scope: "groups", groupCount: body.groupIds?.length ?? 0,
          jobId: created.jobs[0]?.job_id ?? null, jobIds: created.jobs.map((job) => job.job_id), reused: created.reused,
        }, cors);
      }
      if (requestUrl.pathname === "/api/capture/from-url" && request.method === "POST") {
        return json(response, 202, createCaptureFromUrl(await readJsonBody(request)), cors);
      }
      if (requestUrl.pathname === "/api/figma-links/resolve" && request.method === "POST") {
        const body = await readJsonBody(request);
        return json(response, 200, resolveFigmaLink(body.input), cors);
      }

      if (requestUrl.pathname === "/api/capture/jobs" && request.method === "GET") {
        return json(response, 200, listCaptureJobs({ status: requestUrl.searchParams.get("status"), limit: requestUrl.searchParams.get("limit") }), cors);
      }
      if (requestUrl.pathname === "/api/capture/jobs" && request.method === "POST") {
        return json(response, 202, createCaptureJobs(await readJsonBody(request)), cors);
      }
      const captureJobCancelMatch = requestUrl.pathname.match(/^\/api\/capture\/jobs\/([^/]+)\/cancel$/);
      if (captureJobCancelMatch && request.method === "POST") {
        return json(response, 200, { job: cancelCaptureJob(decodeURIComponent(captureJobCancelMatch[1])) }, cors);
      }
      const captureJobRetryMatch = requestUrl.pathname.match(/^\/api\/capture\/jobs\/([^/]+)\/retry$/);
      if (captureJobRetryMatch && request.method === "POST") {
        return json(response, 200, { job: retryCaptureJob(decodeURIComponent(captureJobRetryMatch[1])) }, cors);
      }
      const captureJobMatch = requestUrl.pathname.match(/^\/api\/capture\/jobs\/([^/]+)$/);
      if (captureJobMatch && request.method === "GET") {
        const job = getCaptureJob(decodeURIComponent(captureJobMatch[1]));
        return job ? json(response, 200, { job }, cors) : json(response, 404, { error: "采集任务不存在" }, cors);
      }
      if (captureJobMatch && request.method === "PATCH") {
        return json(response, 200, { job: updateCaptureJob(decodeURIComponent(captureJobMatch[1]), await readJsonBody(request)) }, cors);
      }
      if (requestUrl.pathname === "/api/files" && request.method === "GET") {
        const filter = { fileKey: requestUrl.searchParams.get("fileKey"), pageId: requestUrl.searchParams.get("pageId") };
        return json(response, 200, { files: fileRows(), pages: pageRows(), screens: screenRows(filter) }, cors);
      }

      if (requestUrl.pathname === "/api/groups" && request.method === "GET") {
        const filter = { fileKey: requestUrl.searchParams.get("fileKey"), pageId: requestUrl.searchParams.get("pageId") };
        return json(response, 200, { groups: groupRows(filter), members: groupMemberRows(filter) }, cors);
      }

      if (requestUrl.pathname === "/api/groups/merge" && request.method === "POST") {
        const body = await readJsonBody(request);
        return json(response, 200, { group: mergeGroups(body.groupIds ?? [], body.name) }, cors);
      }

      if (requestUrl.pathname === "/api/groups/split" && request.method === "POST") {
        const body = await readJsonBody(request);
        return json(response, 200, splitGroup(body.groupId, body.screenIds ?? [], body.name), cors);
      }

      const groupPreviewMatch = requestUrl.pathname.match(/^\/api\/groups\/(.+)\/preview$/);
      if (groupPreviewMatch && request.method === "GET") {
        const previewPath = await ensureGroupPreview(decodeURIComponent(groupPreviewMatch[1]));
        const cacheControl = requestUrl.searchParams.has("v") ? "public, max-age=31536000, immutable" : undefined;
        return sendFile(response, previewPath, "image/png", null, cacheControl);
      }

      const groupThumbnailMatch = requestUrl.pathname.match(/^\/api\/groups\/(.+)\/thumbnail$/);
      if (groupThumbnailMatch && request.method === "GET") {
        const thumbnailPath = await ensureGroupThumbnail(decodeURIComponent(groupThumbnailMatch[1]));
        const cacheControl = requestUrl.searchParams.has("v") ? "public, max-age=31536000, immutable" : undefined;
        return sendFile(response, thumbnailPath, "image/webp", null, cacheControl);
      }

      const groupScreensMatch = requestUrl.pathname.match(/^\/api\/groups\/(.+)\/screens\.zip$/);
      if (groupScreensMatch && request.method === "GET") {
        const archivePath = await ensureGroupScreensArchive(decodeURIComponent(groupScreensMatch[1]));
        return sendFile(response, archivePath, "application/zip", "figma-flow-screens.zip");
      }

      const groupCopyMatch = requestUrl.pathname.match(/^\/api\/groups\/(.+)\/copy-bundle$/);
      if (groupCopyMatch && request.method === "POST") {
        const result = await ensureGroupBundle(decodeURIComponent(groupCopyMatch[1]));
        return json(response, 200, result, cors);
      }

      const groupMembersMatch = requestUrl.pathname.match(/^\/api\/groups\/(.+)\/members$/);
      if (groupMembersMatch && request.method === "PATCH") {
        const body = await readJsonBody(request);
        return json(response, 200, { group: updateGroupMembers(decodeURIComponent(groupMembersMatch[1]), body.members ?? []) }, cors);
      }

      const groupMatch = requestUrl.pathname.match(/^\/api\/groups\/(.+)$/);
      if (groupMatch && request.method === "GET") {
        const group = groupDetail(decodeURIComponent(groupMatch[1]));
        if (!group) return json(response, 404, { error: "设计组不存在" }, cors);
        return json(response, 200, { group }, cors);
      }
      if (groupMatch && request.method === "PATCH") {
        const body = await readJsonBody(request);
        return json(response, 200, { group: updateGroup(decodeURIComponent(groupMatch[1]), body) }, cors);
      }

      const previewMatch = requestUrl.pathname.match(/^\/api\/screens\/(.+)\/preview$/);
      if (previewMatch && request.method === "GET") {
        const screen = dbGet("SELECT preview_path FROM screens WHERE screen_id = ?", [decodeURIComponent(previewMatch[1])]);
        const cacheControl = requestUrl.searchParams.has("v") ? "public, max-age=31536000, immutable" : undefined;
        return sendFile(response, screen?.preview_path, "image/png", null, cacheControl);
      }

      const elementsMatch = requestUrl.pathname.match(/^\/api\/screens\/(.+)\/elements$/);
      if (elementsMatch && request.method === "GET") {
        const index = elementIndexForScreen(decodeURIComponent(elementsMatch[1]));
        if (!index) return json(response, 404, { error: "UI 不存在" }, cors);
        return json(response, 200, index, cors);
      }

      const elementBundleMatch = requestUrl.pathname.match(/^\/api\/screens\/(.+)\/element-bundle$/);
      if (elementBundleMatch && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await ensureElementBundle(decodeURIComponent(elementBundleMatch[1]), body);
        return json(response, 200, result, cors);
      }

      const elementSyncMatch = requestUrl.pathname.match(/^\/api\/screens\/(.+)\/element-sync$/);
      if (elementSyncMatch && request.method === "POST") {
        const screenId = decodeURIComponent(elementSyncMatch[1]);
        const body = await readJsonBody(request);
        const screen = dbGet("SELECT * FROM screens WHERE screen_id = ?", [screenId]);
        if (!screen) return json(response, 404, { error: "UI 不存在" }, cors);
        if (body.screenNodeHash !== screen.node_hash) return json(response, 409, { error: "页面数据已更新，请重新打开元素检查器。" }, cors);
        const index = elementIndexForScreen(screenId);
        const availableNodeIds = new Set(index?.nodes.map((node) => node.nodeId) ?? []);
        const requestedNodeIds = [...new Set((body.nodeIds ?? []).map(String).filter(Boolean))];
        if (!requestedNodeIds.length || requestedNodeIds.some((nodeId) => !availableNodeIds.has(nodeId))) {
          return json(response, 400, { error: "选中的模块已不存在，请重新选择。" }, cors);
        }
        const created = createExplicitNodeCaptureJob({
          fileKey: screen.file_key,
          label: `${screen.name} · ${requestedNodeIds.length} 个模块`,
          nodes: [{
            id: screen.node_id,
            name: screen.name,
            kind: screen.kind,
            page: { id: screen.page_id, name: screen.page_name, sortOrder: 0 },
            sectionId: screen.section_id,
            sectionPath: JSON.parse(screen.section_path || "[]"),
          }],
          dedupeSuffix: `module:${screen.screen_id}:${screen.node_hash}:${requestedNodeIds.sort().join(",")}`,
          priority: 220,
          source: "manual-module-sync",
        });
        return json(response, 202, { accepted: true, scope: "module", jobId: created.job?.job_id, reused: created.reused }, cors);
      }

      const contextRefreshMatch = requestUrl.pathname.match(/^\/api\/screens\/(.+)\/context\/refresh$/);
      if (contextRefreshMatch && request.method === "POST") {
        const screenId = decodeURIComponent(contextRefreshMatch[1]);
        const screen = dbGet("SELECT * FROM screens WHERE screen_id = ?", [screenId]);
        if (!screen) return json(response, 404, { error: "UI 不存在" }, cors);
        const aiContext = await ensureAiContext(screen, { force: true });
        return json(response, 200, { aiContext }, cors);
      }

      const contextMatch = requestUrl.pathname.match(/^\/api\/screens\/(.+)\/context$/);
      if (contextMatch && request.method === "GET") {
        const screenId = decodeURIComponent(contextMatch[1]);
        const screen = dbGet("SELECT * FROM screens WHERE screen_id = ?", [screenId]);
        if (!screen) return json(response, 404, { error: "UI 不存在" }, cors);
        const context = JSON.parse(fs.readFileSync(resolveProjectPath(screen.context_path), "utf8"));
        const aiContext = dbGet("SELECT * FROM ai_contexts WHERE screen_id = ? AND node_hash = ?", [screenId, screen.node_hash]);
        return json(response, 200, { screen, context, aiContext }, cors);
      }

      const diffMatch = requestUrl.pathname.match(/^\/api\/screens\/(.+)\/diff$/);
      if (diffMatch && request.method === "GET") {
        const screen = dbGet("SELECT * FROM screens WHERE screen_id = ?", [decodeURIComponent(diffMatch[1])]);
        if (!screen) return json(response, 404, { error: "UI 不存在" }, cors);
        return json(response, 200, screenDiff(screen), cors);
      }

      const copyMatch = requestUrl.pathname.match(/^\/api\/screens\/(.+)\/copy-bundle$/);
      if (copyMatch && request.method === "POST") {
        const result = await ensureScreenBundle(decodeURIComponent(copyMatch[1]));
        return json(response, 200, result, cors);
      }

      const directBundleMatch = requestUrl.pathname.match(/^\/api\/screens\/(.+)\/bundle$/);
      if (directBundleMatch && request.method === "GET") {
        const result = await ensureScreenBundle(decodeURIComponent(directBundleMatch[1]));
        return sendFile(response, result.bundlePath, "application/zip", "figma-codex-handoff.zip");
      }

      const screenMatch = requestUrl.pathname.match(/^\/api\/screens\/(.+)$/);
      if (screenMatch && request.method === "GET") {
        const screen = dbGet("SELECT * FROM screens WHERE screen_id = ?", [decodeURIComponent(screenMatch[1])]);
        if (!screen) return json(response, 404, { error: "UI 不存在" }, cors);
        return json(response, 200, { screen, diff: screenDiff(screen) }, cors);
      }

      return json(response, 404, { error: "Not found" }, cors);
    } catch (error) {
      const status = error.code === "NOT_FOUND" ? 404
        : error.code === "STALE_SCREEN" ? 409
          : ["EMPTY_SELECTION", "NO_VISUAL_BOUNDS"].includes(error.code) ? 422
            : error.code === "ASSET_INCOMPLETE" ? 502 : 500;
      return json(response, status, { error: error.message }, cors);
    }
  });
}
