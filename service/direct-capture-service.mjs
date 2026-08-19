// Registers a pasted Figma link and queues the narrowest safe Desktop-plugin capture scope.
import crypto from "node:crypto";
import { dbGet, dbRun, withTransaction } from "./database.mjs";
import { createCaptureJobs, createExplicitNodeCaptureJob } from "./capture-queue-service.mjs";
import { parseFigmaDesignLink, resolveParsedFigmaLink } from "./figma-link-service.mjs";

const defaultProjectId = "direct-figma-links";
const defaultProjectName = "直接链接采集";

function normalizedLabel(value, fallback) {
  return String(value ?? "").trim() || fallback;
}

export function createCaptureFromUrl(payload) {
  const source = parseFigmaDesignLink(payload.url);
  const { fileKey, slug, nodeId } = source;
  const existingLocation = resolveParsedFigmaLink(source);
  const existing = dbGet(
    `SELECT f.file_key, f.name, f.project_id, p.name AS project_name
     FROM files f JOIN projects p ON p.id = f.project_id WHERE f.file_key = ?`,
    [fileKey],
  );
  const fileName = normalizedLabel(payload.fileName, existing?.name || slug || `Figma-${fileKey.slice(0, 8)}`);
  const requestedProjectName = normalizedLabel(payload.projectName, existing?.project_name || defaultProjectName);
  const projectId = existing?.project_id || (requestedProjectName === defaultProjectName
    ? defaultProjectId
    : `manual-${crypto.createHash("sha256").update(requestedProjectName).digest("hex").slice(0, 16)}`);
  const now = new Date().toISOString();

  withTransaction(() => {
    dbRun(
      `INSERT INTO projects(id, name, last_seen_at) VALUES(?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, last_seen_at = excluded.last_seen_at`,
      [projectId, requestedProjectName, now],
    );
    dbRun(
      `INSERT INTO files(file_key, project_id, name, last_modified, status, error_message)
       VALUES(?, ?, ?, ?, 'active', NULL)
       ON CONFLICT(file_key) DO UPDATE SET project_id = CASE
         WHEN files.project_id = ? THEN excluded.project_id ELSE files.project_id END,
         name = CASE WHEN files.name = files.file_key THEN excluded.name ELSE files.name END,
         status = 'active', error_message = NULL`,
      [fileKey, projectId, fileName, now, defaultProjectId],
    );
  });
  let created;
  let syncScope = "file";
  const location = existingLocation.location ?? { kind: "file", fileKey, pageId: null, groupId: null, screenId: null, elementNodeId: null };
  if (!nodeId) {
    created = createCaptureJobs({
      scopeType: "file",
      fileKey,
      priority: Number(payload.priority ?? 300),
      source: "manual-design-url",
      captureMode: payload.captureMode ?? "all",
      captureLimit: payload.captureLimit ?? null,
    });
  } else if (existingLocation.status === "located" && location.kind === "page") {
    syncScope = "page";
    created = createCaptureJobs({
      scopeType: "page",
      fileKey,
      pageId: location.pageId,
      priority: Number(payload.priority ?? 700),
      source: "manual-page-url",
    });
  } else {
    let nodes = [];
    if (existingLocation.status === "located" && location.kind === "group") {
      const page = dbGet(
        "SELECT page_id AS id, name, sort_order AS sortOrder FROM pages WHERE file_key = ? AND page_id = ?",
        [fileKey, location.pageId],
      );
      // Resolve a Section URL from the live Figma document. Reusing cached
      // child IDs keeps deleted historical nodes in the required target count.
      nodes = [{
        id: nodeId,
        name: `Section ${nodeId}`,
        kind: "container",
        page: page ?? { id: location.pageId, name: location.pageId, sortOrder: 0 },
        sectionId: nodeId,
        sectionPath: [],
        expandsToChildren: true,
      }];
      syncScope = "section";
    } else if (location.screenId) {
      const screen = dbGet(
        `SELECT s.*, pg.sort_order AS page_sort_order FROM screens s
         JOIN pages pg ON pg.file_key = s.file_key AND pg.page_id = s.page_id
         WHERE s.screen_id = ?`,
        [location.screenId],
      );
      if (screen) nodes = [{
        id: screen.node_id, name: screen.name, kind: screen.kind,
        page: { id: screen.page_id, name: screen.page_name, sortOrder: screen.page_sort_order },
        sectionId: screen.section_id,
        sectionPath: JSON.parse(screen.section_path || "[]"),
      }];
      syncScope = location.kind === "element" ? "element" : "screen";
    }
    if (!nodes.length) {
      nodes = [{ id: nodeId, name: `Node ${nodeId}`, kind: "screen", requestedNodeId: nodeId }];
      syncScope = "node";
    }
    created = createExplicitNodeCaptureJob({
      fileKey,
      label: syncScope === "section" ? `${fileName} · Section ${nodeId}` : `${fileName} · Node ${nodeId}`,
      nodes,
      dedupeSuffix: `design-url-${syncScope}:${nodeId}`,
      priority: Number(payload.priority ?? 800),
      source: `manual-${syncScope}-url`,
    });
  }
  const placedFile = dbGet(
    `SELECT f.file_key, f.name, f.project_id, p.name AS project_name
     FROM files f JOIN projects p ON p.id = f.project_id WHERE f.file_key = ?`,
    [fileKey],
  );
  const job = created.job ?? created.jobs[0];
  return {
    file: placedFile,
    source: { fileKey, nodeId, canonicalUrl: source.canonicalUrl },
    syncScope,
    location,
    job,
    jobId: job?.job_id ?? null,
    reused: created.reused,
  };
}
