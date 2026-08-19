// Coordinates durable, localhost-only Figma Desktop workers with concurrent intranet requests.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { dbAll, dbGet, dbRun, withTransaction } from "./database.mjs";
import { regroupFile } from "./design-groups.mjs";
import { importCapturedScreen } from "./local-import-service.mjs";
import { sanitizeFilename } from "./normalizer.mjs";
import { resolveProjectPath, snapshotsDirectory, toStoredPath } from "./paths.mjs";

const activeJobStatuses = ["queued", "waiting_file", "claimed", "running"];
const workerOfflineAfterMs = 90_000;
const leaseDurationMs = 90_000;
const maximumConcurrentJobs = 5;
const failedJobRetryDelayMs = 60_000;
const stalledProgressAfterMs = 4 * 60_000;
const lateWorkerRecoveryGraceMs = 2 * 60_000;
const maximumAttempts = 3;
const retainedDesktopSnapshots = 3;
const recoveryStates = new Set([
  "waiting_auth", "recovering_view", "restarting_figma", "waiting_worker",
  "waiting_permission", "blocked_external", "verifying",
]);

function nowIso() {
  return new Date().toISOString();
}

function requireText(value, fieldName) {
  const normalized = String(value ?? "").trim();
  if (!normalized) throw new Error(`缺少 ${fieldName}。`);
  return normalized;
}

function placeholders(values) {
  return values.map(() => "?").join(",");
}

function normalizeScopeType(value) {
  if (!["file", "page", "group"].includes(value)) throw new Error("采集范围必须是 file、page 或 group。");
  return value;
}

function normalizeCaptureMode(value) {
  const normalized = String(value ?? "all");
  if (!["all", "latest-version-pages"].includes(normalized)) throw new Error("文件采集模式无效。");
  return normalized;
}

function normalizeCompletionPolicy(value, scopeType) {
  const normalized = String(value ?? (scopeType === "file" ? "best_effort" : "required"));
  if (!["best_effort", "required"].includes(normalized)) throw new Error("采集完成策略无效。");
  return normalized;
}

function recoveryDelayMs(attemptCount, recoveryState) {
  if (["waiting_permission", "blocked_external"].includes(recoveryState)) return 15 * 60_000;
  return Math.min(10 * 60_000, 30_000 * (2 ** Math.min(5, Math.max(0, attemptCount - 1))));
}

function normalizeRecoveryState(value) {
  const normalized = String(value ?? "recovering_view");
  return recoveryStates.has(normalized) ? normalized : "recovering_view";
}

function normalizedPriority(scopeType, requestedPriority) {
  const fallback = scopeType === "file" ? 50 : 100;
  const parsed = Number(requestedPriority ?? fallback);
  return Number.isFinite(parsed) ? Math.max(0, Math.min(999, Math.round(parsed))) : fallback;
}

function comparableFileName(value) {
  return String(value ?? "").normalize("NFKC").toLocaleLowerCase()
    .replace(/[\s_\-–—·・]+/g, "");
}

function onlineWorkerForFile(fileKey) {
  const cutoff = new Date(Date.now() - workerOfflineAfterMs).toISOString();
  return dbGet(
    `SELECT * FROM capture_workers WHERE file_key = ? AND last_seen_at >= ?
      AND CAST(COALESCE(plugin_version, '0') AS INTEGER) >= 8
      AND COALESCE(error_message, '') != 'restart_required'
     ORDER BY last_seen_at DESC LIMIT 1`,
    [fileKey, cutoff],
  );
}

function workerSupportsJob(worker) {
  if (!worker) return false;
  // Version 8 reports how requested Figma nodes resolve to live top-level
  // capture entries, which is required for Section completeness checks.
  return Number(worker.plugin_version || 0) >= 8;
}

function requiresPluginRestart(errorMessage) {
  return /Unable to establish connection to Figma after \d+ seconds/i.test(String(errorMessage ?? ""));
}

function jobTargets(jobId, targetType = null) {
  if (targetType) {
    return dbAll(
      "SELECT * FROM capture_job_targets WHERE job_id = ? AND target_type = ? ORDER BY target_order, target_id",
      [jobId, targetType],
    );
  }
  return dbAll("SELECT * FROM capture_job_targets WHERE job_id = ? ORDER BY target_order, target_id", [jobId]);
}

function hydrateJob(job) {
  if (!job) return null;
  return { ...job, targets: jobTargets(job.job_id).filter((target) => target.target_type !== "seen_screen") };
}

function jobRow(jobId) {
  return hydrateJob(dbGet(`SELECT j.*, f.name AS file_name,
      w.file_name AS worker_file_name, w.page_name AS worker_page_name, w.last_seen_at AS worker_last_seen_at
    FROM capture_jobs j
    LEFT JOIN files f ON f.file_key = j.file_key
    LEFT JOIN capture_workers w ON w.worker_id = j.worker_id
    WHERE j.job_id = ?`, [jobId]));
}

function dedupeKey({ scopeType, fileKey, pageId, groupIds = [], captureMode = "all", captureLimit = null }) {
  const scopeTarget = scopeType === "file"
    ? `file:${captureMode}:${captureLimit ?? "all"}`
    : scopeType === "page" ? requireText(pageId, "Page ID") : [...new Set(groupIds)].sort().join(",");
  return `${scopeType}:${fileKey}:${scopeTarget}`;
}

function findActiveByDedupe(key) {
  return dbGet(
    `SELECT * FROM capture_jobs WHERE dedupe_key = ? AND status IN (${placeholders(activeJobStatuses)})
     ORDER BY created_at LIMIT 1`,
    [key, ...activeJobStatuses],
  );
}

function findCoveringPageJob(fileKey, pageId) {
  return dbGet(
    `SELECT * FROM capture_jobs WHERE file_key = ? AND page_id = ? AND scope_type = 'page'
     AND status IN (${placeholders(activeJobStatuses)}) ORDER BY created_at LIMIT 1`,
    [fileKey, pageId, ...activeJobStatuses],
  );
}

function createSingleJob({ scopeType, fileKey, pageId = null, groupIds = [], priority, source = "manual",
  captureMode = "all", captureLimit = null, completionPolicy = null }) {
  const normalizedMode = normalizeCaptureMode(captureMode);
  const normalizedCompletionPolicy = normalizeCompletionPolicy(completionPolicy, scopeType);
  const normalizedLimit = normalizedMode === "latest-version-pages"
    ? Math.max(1, Math.min(20, Number(captureLimit) || 3))
    : null;
  const key = dedupeKey({ scopeType, fileKey, pageId, groupIds, captureMode: normalizedMode, captureLimit: normalizedLimit });
  const existing = findActiveByDedupe(key);
  if (existing) {
    dbRun(
      `UPDATE capture_jobs SET request_count = request_count + 1, priority = MAX(priority, ?),
        completion_policy = CASE WHEN ? = 'required' THEN 'required' ELSE completion_policy END, updated_at = ? WHERE job_id = ?`,
      [normalizedPriority(scopeType, priority), normalizedCompletionPolicy, nowIso(), existing.job_id],
    );
    return { job: jobRow(existing.job_id), reused: true };
  }

  if (scopeType !== "file") {
    const coveringFile = dbGet(
      `SELECT * FROM capture_jobs WHERE file_key = ? AND scope_type = 'file' AND capture_mode = 'all'
       AND status IN (${placeholders(activeJobStatuses)}) ORDER BY created_at LIMIT 1`,
      [fileKey, ...activeJobStatuses],
    );
    if (coveringFile) {
      dbRun("UPDATE capture_jobs SET request_count = request_count + 1, updated_at = ? WHERE job_id = ?", [nowIso(), coveringFile.job_id]);
      return { job: jobRow(coveringFile.job_id), reused: true, coveredByFile: true };
    }
  }

  if (scopeType === "group") {
    const groupPages = dbAll(
      `SELECT DISTINCT page_id FROM design_groups WHERE file_key = ? AND group_id IN (${placeholders(groupIds)})`,
      [fileKey, ...groupIds],
    );
    if (groupPages.length === 1) {
      const coveringPage = findCoveringPageJob(fileKey, groupPages[0].page_id);
      if (coveringPage) {
        dbRun("UPDATE capture_jobs SET request_count = request_count + 1, updated_at = ? WHERE job_id = ?", [nowIso(), coveringPage.job_id]);
        return { job: jobRow(coveringPage.job_id), reused: true, coveredByPage: true };
      }
    }
  }

  const createdAt = nowIso();
  const jobId = crypto.randomUUID();
  const initialStatus = onlineWorkerForFile(fileKey) ? "queued" : "waiting_file";
  const file = dbGet("SELECT name FROM files WHERE file_key = ?", [fileKey]);
  if (!file) throw new Error("采集文件尚未进入本地目录，请先完成文件发现。");
  const page = pageId ? dbGet("SELECT name FROM pages WHERE file_key = ? AND page_id = ?", [fileKey, pageId]) : null;
  const scopeLabel = scopeType === "file" ? file.name : scopeType === "page" ? `${page?.name ?? pageId} Page` : `${groupIds.length} 个设计组`;

  withTransaction(() => {
    dbRun(
      `INSERT INTO capture_jobs(job_id, dedupe_key, file_key, scope_type, scope_label, page_id, priority,
        source, capture_mode, capture_limit, status, completion_policy, max_attempts, created_at, updated_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [jobId, key, fileKey, scopeType, scopeLabel, pageId, normalizedPriority(scopeType, priority), source,
        normalizedMode, normalizedLimit, initialStatus, normalizedCompletionPolicy, maximumAttempts, createdAt, createdAt],
    );
    if (scopeType === "page") {
      dbRun(
        `INSERT INTO capture_job_targets(job_id, target_type, target_id, target_label, page_id, target_order)
         VALUES(?, 'page', ?, ?, ?, 0)`,
        [jobId, pageId, page?.name ?? pageId, pageId],
      );
    }
    for (const [index, groupId] of groupIds.entries()) {
      const group = dbGet("SELECT name, page_id FROM design_groups WHERE group_id = ? AND file_key = ?", [groupId, fileKey]);
      if (!group) throw new Error(`设计组不存在或不属于当前文件：${groupId}`);
      dbRun(
        `INSERT INTO capture_job_targets(job_id, target_type, target_id, target_label, page_id, target_order)
         VALUES(?, 'group', ?, ?, ?, ?)`,
        [jobId, groupId, group.name, group.page_id, index],
      );
    }
  });
  return { job: jobRow(jobId), reused: false };
}

export function createExplicitNodeCaptureJob({ fileKey, label, nodes, dedupeSuffix, priority = 100, source = "recent-version-diff" }) {
  const normalizedFileKey = requireText(fileKey, "File Key");
  const file = dbGet("SELECT name FROM files WHERE file_key = ?", [normalizedFileKey]);
  if (!file) throw new Error("采集文件尚未进入本地目录，请先完成文件发现。");
  const uniqueNodes = [...new Map((nodes ?? []).map((node) => [String(node.id), node])).values()];
  if (!uniqueNodes.length) return { job: null, reused: false };
  const key = `nodes:${normalizedFileKey}:${requireText(dedupeSuffix, "差异版本")}`;
  const existing = findActiveByDedupe(key);
  if (existing) {
    dbRun(
      "UPDATE capture_jobs SET request_count = request_count + 1, priority = MAX(priority, ?), updated_at = ? WHERE job_id = ?",
      [normalizedPriority("group", priority), nowIso(), existing.job_id],
    );
    return { job: jobRow(existing.job_id), reused: true };
  }

  const createdAt = nowIso();
  const jobId = crypto.randomUUID();
  withTransaction(() => {
    dbRun(
      `INSERT INTO capture_jobs(job_id, dedupe_key, file_key, scope_type, scope_label, priority,
        source, status, completion_policy, max_attempts, total_targets, created_at, updated_at)
       VALUES(?, ?, ?, 'group', ?, ?, ?, ?, 'required', ?, ?, ?, ?)`,
      [jobId, key, normalizedFileKey, requireText(label, "任务名称"), normalizedPriority("group", priority), source,
        onlineWorkerForFile(normalizedFileKey) ? "queued" : "waiting_file", maximumAttempts, uniqueNodes.length, createdAt, createdAt],
    );
    for (const [index, node] of uniqueNodes.entries()) {
      const page = node.page ?? {};
      const pageId = String(page.id ?? "").trim() || null;
      const pageName = String(page.name ?? "").trim() || null;
      if (pageId && pageName) {
        dbRun(
          `INSERT INTO pages(file_key, page_id, name, sort_order, status, last_seen_at)
           VALUES(?, ?, ?, ?, 'active', ?)
           ON CONFLICT(file_key, page_id) DO UPDATE SET name = excluded.name,
             sort_order = excluded.sort_order, status = 'active', last_seen_at = excluded.last_seen_at`,
          [normalizedFileKey, pageId, pageName, Number(page.sortOrder ?? 0), createdAt],
        );
      }
      dbRun(
        `INSERT INTO capture_job_targets(job_id, target_type, target_id, target_label, page_id, node_id, target_metadata, target_order)
         VALUES(?, 'node', ?, ?, ?, ?, ?, ?)`,
        [jobId, requireText(node.id, "Node ID"), node.name ?? node.id, pageId, node.id,
          JSON.stringify({
            kind: node.kind ?? "screen",
            pageName,
            pageSortOrder: Number(page.sortOrder ?? 0),
            sectionId: node.sectionId ?? null,
            sectionPath: Array.isArray(node.sectionPath) ? node.sectionPath : [],
            expandsToChildren: Boolean(node.expandsToChildren),
          }), index],
      );
    }
  });
  return { job: jobRow(jobId), reused: false };
}

export function createCaptureJobs(payload) {
  const scopeType = normalizeScopeType(payload.scopeType ?? payload.scope);
  if (scopeType === "group") {
    const groupIds = [...new Set((payload.groupIds ?? []).map(String).filter(Boolean))];
    if (!groupIds.length) throw new Error("请至少选择一个设计组。");
    const groups = dbAll(
      `SELECT group_id, file_key FROM design_groups WHERE group_id IN (${placeholders(groupIds)})`,
      groupIds,
    );
    if (groups.length !== groupIds.length) throw new Error("部分设计组不存在，请刷新目录后重试。");
    const groupIdsByFile = new Map();
    for (const group of groups) groupIdsByFile.set(group.file_key, [...(groupIdsByFile.get(group.file_key) ?? []), group.group_id]);
    const jobs = [...groupIdsByFile.entries()].map(([fileKey, fileGroupIds]) => createSingleJob({
      scopeType, fileKey, groupIds: fileGroupIds, priority: payload.priority, source: payload.source,
      completionPolicy: payload.completionPolicy,
    }));
    return { jobs: jobs.map((result) => result.job), reused: jobs.every((result) => result.reused) };
  }

  const fileKey = requireText(payload.fileKey, "File Key");
  const result = createSingleJob({
    scopeType,
    fileKey,
    pageId: scopeType === "page" ? requireText(payload.pageId, "Page ID") : null,
    priority: payload.priority,
    source: payload.source,
    captureMode: payload.captureMode,
    captureLimit: payload.captureLimit,
    completionPolicy: payload.completionPolicy,
  });
  return { jobs: [result.job], reused: result.reused };
}

export function listCaptureJobs({ status = null, limit = 100 } = {}) {
  expireCaptureLeases();
  const boundedLimit = Math.max(1, Math.min(500, Number(limit) || 100));
  const parameters = [];
  const where = status ? "WHERE j.status = ?" : "";
  if (status) parameters.push(status);
  parameters.push(boundedLimit);
  const jobs = dbAll(`SELECT j.*, f.name AS file_name,
      w.file_name AS worker_file_name, w.page_name AS worker_page_name, w.last_seen_at AS worker_last_seen_at
    FROM capture_jobs j
    LEFT JOIN files f ON f.file_key = j.file_key
    LEFT JOIN capture_workers w ON w.worker_id = j.worker_id
    ${where}
    ORDER BY CASE WHEN j.status IN ('running','claimed') THEN 0 WHEN j.status IN ('queued','waiting_file') THEN 1 ELSE 2 END,
      CASE WHEN j.status IN ('running','claimed','queued','waiting_file') THEN j.priority ELSE 0 END DESC,
      CASE WHEN j.status IN ('running','claimed','queued','waiting_file') THEN j.created_at ELSE COALESCE(j.completed_at, j.updated_at) END DESC
    LIMIT ?`, parameters);
  const cutoff = new Date(Date.now() - workerOfflineAfterMs).toISOString();
  // Figma creates another Worker record whenever a plugin instance is reopened.
  // Expose only the newest online instance per file; offline history belongs to
  // job records and must not make the current status panel grow indefinitely.
  const latestOnlineWorkerByFile = new Map();
  for (const worker of dbAll(
    "SELECT * FROM capture_workers WHERE last_seen_at >= ? ORDER BY last_seen_at DESC",
    [cutoff],
  )) {
    if (!latestOnlineWorkerByFile.has(worker.file_key)) {
      latestOnlineWorkerByFile.set(worker.file_key, { ...worker, online: true });
    }
  }
  const workers = [...latestOnlineWorkerByFile.values()];
  return { jobs: jobs.map(hydrateJob), workers };
}

export function getCaptureJob(jobId) {
  expireCaptureLeases();
  return jobRow(jobId);
}

// Returns the highest-priority file that the macOS Figma agent must open.
export function nextCaptureAutomationTarget(excludedFileKeys = []) {
  expireCaptureLeases();
  // Figma keeps a separate plugin Worker for every open file. A heartbeat-only
  // idle Worker may have lost its main capture loop, so only a Worker that owns
  // an active job prevents the automation agent from relaunching the plugin.
  const activeJobs = dbAll(
    `SELECT j.job_id, j.file_key, j.scope_label, j.status, j.progress_message, f.name AS file_name
     FROM capture_jobs j JOIN files f ON f.file_key = j.file_key
     WHERE j.status IN ('claimed','running')
     ORDER BY j.started_at, j.created_at`,
  );
  if (activeJobs.length >= maximumConcurrentJobs) {
    return { target: null, busy: activeJobs, activeCount: activeJobs.length, maximumConcurrentJobs };
  }
  const exclusions = [...new Set(excludedFileKeys.map(String).filter((fileKey) => /^[A-Za-z0-9]+$/.test(fileKey)))];
  const exclusionSql = exclusions.length ? `AND j.file_key NOT IN (${placeholders(exclusions)})` : "";
  const workerCutoff = new Date(Date.now() - workerOfflineAfterMs).toISOString();
  const job = dbGet(
    `SELECT j.*, f.name AS file_name FROM capture_jobs j
     JOIN files f ON f.file_key = j.file_key
     WHERE j.status IN ('queued','waiting_file')
       AND (j.next_retry_at IS NULL OR j.next_retry_at <= ?)
       AND NOT EXISTS (
         SELECT 1 FROM capture_jobs active
         WHERE active.file_key = j.file_key AND active.status IN ('claimed','running')
       )
       AND NOT EXISTS (
         SELECT 1 FROM capture_workers worker
         WHERE worker.file_key = j.file_key AND worker.last_seen_at >= ?
           AND CAST(COALESCE(worker.plugin_version, '0') AS INTEGER) >= 8
           AND COALESCE(worker.error_message, '') != 'restart_required'
           AND worker.status = 'busy' AND worker.active_job_id IS NOT NULL
       )
       AND NOT (
         LOWER(TRIM(f.name)) = 'untitled'
         AND (SELECT COUNT(*) FROM pages p WHERE p.file_key = j.file_key AND p.status != 'archived') <= 1
         AND (SELECT COUNT(*) FROM screens s WHERE s.file_key = j.file_key AND s.archived_at IS NULL) <= 1
       )
       ${exclusionSql}
     ORDER BY CASE WHEN j.completion_policy = 'required' THEN 0 ELSE 1 END,
       CASE WHEN j.processed_targets > 0 OR j.attempt_count > 0 THEN 0 ELSE 1 END,
       j.priority DESC, j.created_at LIMIT 1`,
    [nowIso(), workerCutoff, ...exclusions],
  );
  if (!job) return {
    target: null,
    activeCount: activeJobs.length,
    maximumConcurrentJobs,
  };
  const firstExplicitNode = jobTargets(job.job_id, "node")[0] ?? null;
  const firstScopedTarget = firstExplicitNode ?? jobTargets(job.job_id)[0] ?? null;
  const targetPageId = job.page_id ?? firstScopedTarget?.page_id ?? null;
  const targetNodeId = firstExplicitNode?.node_id ?? targetPageId;
  return {
    activeCount: activeJobs.length,
    maximumConcurrentJobs,
    target: {
      jobId: job.job_id,
      fileKey: job.file_key,
      fileName: job.file_name,
      scopeLabel: job.scope_label,
      priority: job.priority,
      completionPolicy: job.completion_policy,
      recoveryState: job.recovery_state,
      recoveryAttemptCount: job.recovery_attempt_count,
      pageId: targetPageId,
      nodeId: firstExplicitNode?.node_id ?? null,
      designUrl: `https://www.figma.com/design/${job.file_key}/handoff${targetNodeId ? `?node-id=${encodeURIComponent(targetNodeId.replace(":", "-"))}` : ""}`,
    },
  };
}

// Resolves the durable queue task for the Figma document that is already open.
// This avoids assigning a different global queue target when figma.fileKey is
// unavailable to a development plugin on its first run in that document.
export function captureTargetForFileName(fileName) {
  expireCaptureLeases();
  const comparableName = comparableFileName(fileName);
  if (!comparableName) return { target: null };
  const candidates = dbAll(
    `SELECT j.*, f.name AS file_name FROM capture_jobs j JOIN files f ON f.file_key = j.file_key
     WHERE j.status IN ('queued','waiting_file','claimed','running')
     ORDER BY CASE WHEN j.status IN ('claimed','running') THEN 0 ELSE 1 END,
       j.priority DESC, j.created_at`,
  );
  const job = candidates.find((candidate) => comparableFileName(candidate.file_name) === comparableName);
  if (!job) return { target: null };
  return {
    target: {
      jobId: job.job_id,
      fileKey: job.file_key,
      fileName: job.file_name,
      scopeLabel: job.scope_label,
      priority: job.priority,
    },
  };
}

export function updateCaptureJob(jobId, payload) {
  const job = dbGet("SELECT * FROM capture_jobs WHERE job_id = ?", [jobId]);
  if (!job) throw new Error("采集任务不存在。");
  if (!["queued", "waiting_file"].includes(job.status)) throw new Error("只有等待中的任务可以调整优先级。");
  const priority = normalizedPriority(job.scope_type, payload.priority);
  dbRun("UPDATE capture_jobs SET priority = ?, updated_at = ? WHERE job_id = ?", [priority, nowIso(), jobId]);
  return jobRow(jobId);
}

export function cancelCaptureJob(jobId) {
  const job = dbGet("SELECT * FROM capture_jobs WHERE job_id = ?", [jobId]);
  if (!job) throw new Error("采集任务不存在。");
  if (["complete", "partial", "failed", "canceled", "skipped"].includes(job.status)) return jobRow(jobId);
  dbRun(
    `UPDATE capture_jobs SET status = 'canceled', completed_at = ?, updated_at = ?,
      error_message = '用户取消采集任务' WHERE job_id = ?`,
    [nowIso(), nowIso(), jobId],
  );
  if (job.worker_id) dbRun("UPDATE capture_workers SET active_job_id = NULL WHERE worker_id = ? AND active_job_id = ?", [job.worker_id, jobId]);
  return jobRow(jobId);
}

// Restarts a durable job without discarding already imported screens. The old
// plugin session is fenced off so the automation agent can open a fresh Figma
// worker immediately instead of waiting for its lease or retry cooldown.
export function retryCaptureJob(jobId) {
  const job = dbGet("SELECT * FROM capture_jobs WHERE job_id = ?", [jobId]);
  if (!job) throw new Error("采集任务不存在。");
  if (["complete", "partial"].includes(job.status)) throw new Error("已完成的任务无需重试，请重新发起同步。");
  const retriedAt = nowIso();
  withTransaction(() => {
    dbRun(
      `UPDATE capture_jobs SET status = 'waiting_file', worker_id = NULL, lease_expires_at = NULL,
        completed_at = NULL, updated_at = ?, failure_count = 0, attempt_processed_targets = 0,
        error_message = NULL, recovery_state = NULL, next_retry_at = NULL, blocking_reason = NULL,
        last_recovery_action = '用户要求立即重试', progress_message = '已手动重试，正在重新连接 Figma', progress_updated_at = ?
       WHERE job_id = ?`,
      [retriedAt, retriedAt, jobId],
    );
    dbRun(
      `UPDATE capture_workers SET active_job_id = NULL, status = 'offline', error_message = 'restart_required'
       WHERE file_key = ?`,
      [job.file_key],
    );
  });
  return jobRow(jobId);
}

// Ends an automatic task that cannot enter Dev Mode or start the local plugin.
// Existing screen data remains untouched and the terminal record explains why
// the queue moved on to the next file.
export function skipCaptureJob(jobId, payload = {}) {
  const job = dbGet("SELECT * FROM capture_jobs WHERE job_id = ?", [jobId]);
  if (!job) throw new Error("采集任务不存在。");
  if (["complete", "partial", "failed", "canceled", "skipped"].includes(job.status)) return jobRow(jobId);
  if (!["queued", "waiting_file"].includes(job.status)) {
    throw new Error("只有尚未被 Worker 领取的任务可以自动跳过。");
  }
  const skippedAt = nowIso();
  const reason = String(payload.reason ?? "无法进入 Dev Mode 或启动本地采集插件").trim().slice(0, 1000);
  if (job.completion_policy === "required" || Number(job.processed_targets ?? 0) > 0) {
    const recoveryState = normalizeRecoveryState(payload.recoveryState);
    const recoveryAttemptCount = Number(job.recovery_attempt_count ?? 0) + 1;
    const nextRetryAt = new Date(Date.now() + recoveryDelayMs(recoveryAttemptCount, recoveryState)).toISOString();
    const lastRecoveryAction = String(payload.lastRecoveryAction ?? "保留任务并等待自动恢复").trim().slice(0, 500);
    const blockingReason = String(payload.blockingReason ?? reason).trim().slice(0, 1000);
    dbRun(
      `UPDATE capture_jobs SET status = 'waiting_file', updated_at = ?, worker_id = NULL,
        lease_expires_at = NULL, completed_at = NULL, error_message = ?, recovery_state = ?,
        recovery_attempt_count = ?, last_recovery_action = ?, next_retry_at = ?, blocking_reason = ?,
        progress_message = '自动恢复暂未成功，任务保留并将在后台继续重试', progress_updated_at = ?
       WHERE job_id = ? AND status IN ('queued','waiting_file')`,
      [skippedAt, reason, recoveryState, recoveryAttemptCount, lastRecoveryAction,
        nextRetryAt, blockingReason, skippedAt, jobId],
    );
    return jobRow(jobId);
  }
  dbRun(
    `UPDATE capture_jobs SET status = 'skipped', completed_at = ?, updated_at = ?,
      worker_id = NULL, lease_expires_at = NULL, error_message = ?, progress_message = '已跳过，队列继续处理下一个任务'
     WHERE job_id = ? AND status IN ('queued','waiting_file')`,
    [skippedAt, skippedAt, reason, jobId],
  );
  return jobRow(jobId);
}

// Publishes an in-flight macOS recovery step without releasing or completing
// the durable task. The automation agent uses this for live queue feedback.
export function reportCaptureRecovery(jobId, payload = {}) {
  const job = dbGet("SELECT * FROM capture_jobs WHERE job_id = ?", [jobId]);
  if (!job) throw new Error("采集任务不存在。");
  if (!["queued", "waiting_file"].includes(job.status)) return jobRow(jobId);
  const updatedAt = nowIso();
  const recoveryState = normalizeRecoveryState(payload.recoveryState);
  const lastRecoveryAction = String(payload.lastRecoveryAction ?? "正在恢复 Figma 页面").trim().slice(0, 500);
  const blockingReason = String(payload.blockingReason ?? "").trim().slice(0, 1000) || null;
  dbRun(
    `UPDATE capture_jobs SET recovery_state = ?, last_recovery_action = ?, blocking_reason = ?,
      progress_message = ?, progress_updated_at = ?, updated_at = ? WHERE job_id = ?`,
    [recoveryState, lastRecoveryAction, blockingReason, lastRecoveryAction, updatedAt, updatedAt, jobId],
  );
  return jobRow(jobId);
}

// A persisted plugin Worker ID is reused across Figma files. Release its old
// lease before updating the Worker row so a new file can never resume the old job.
function releaseWorkerJobForFileChange(worker, nextFileKey, changedAt) {
  if (!worker?.active_job_id || worker.file_key === nextFileKey) return false;
  withTransaction(() => {
    dbRun(
      `UPDATE capture_jobs SET status = 'queued', worker_id = NULL, lease_expires_at = NULL,
        updated_at = ?, error_message = 'Worker 已切换 Figma 文件，等待原文件重新打开'
       WHERE job_id = ? AND worker_id = ? AND status IN ('claimed','running')`,
      [changedAt, worker.active_job_id, worker.worker_id],
    );
    dbRun(
      "UPDATE capture_workers SET active_job_id = NULL, status = 'idle' WHERE worker_id = ?",
      [worker.worker_id],
    );
  });
  return true;
}

export function registerCaptureWorker(payload) {
  const workerId = requireText(payload.workerId, "Worker ID");
  const fileKey = requireText(payload.fileKey, "File Key");
  const seenAt = nowIso();
  releaseWorkerJobForFileChange(dbGet("SELECT * FROM capture_workers WHERE worker_id = ?", [workerId]), fileKey, seenAt);
  dbRun(
    `INSERT INTO capture_workers(worker_id, file_key, file_name, page_id, page_name, status, plugin_version, last_seen_at)
     VALUES(?, ?, ?, ?, ?, 'idle', ?, ?)
     ON CONFLICT(worker_id) DO UPDATE SET file_key = excluded.file_key, file_name = excluded.file_name,
       page_id = excluded.page_id, page_name = excluded.page_name, status = CASE
         WHEN capture_workers.active_job_id IS NULL THEN 'idle' ELSE capture_workers.status END,
       plugin_version = excluded.plugin_version, last_seen_at = excluded.last_seen_at,
       error_message = CASE WHEN capture_workers.error_message = 'restart_required' AND CAST(excluded.plugin_version AS INTEGER) < 12
         THEN capture_workers.error_message ELSE NULL END`,
    [workerId, fileKey, payload.fileName ?? fileKey, payload.pageId ?? null, payload.pageName ?? null, payload.pluginVersion ?? "1", seenAt],
  );
  const lateWorkerJob = dbGet(
    `SELECT job_id FROM capture_jobs
     WHERE file_key = ? AND status = 'skipped' AND completed_at >= ?
       AND error_message LIKE '%目标文件新版 Worker 未上线%'
     ORDER BY completed_at DESC LIMIT 1`,
    [fileKey, new Date(Date.now() - lateWorkerRecoveryGraceMs).toISOString()],
  );
  if (lateWorkerJob) {
    dbRun(
      `UPDATE capture_jobs SET status = 'queued', completed_at = NULL, updated_at = ?,
        worker_id = NULL, lease_expires_at = NULL, error_message = NULL,
        progress_message = 'Worker 已在宽限期内上线，自动恢复原采集任务', progress_updated_at = ?
       WHERE job_id = ? AND status = 'skipped'`,
      [seenAt, seenAt, lateWorkerJob.job_id],
    );
  }
  // Registration runs before every claim poll. Preserve a future retry time so
  // a verification failure cannot become a tight claim/complete loop.
  dbRun(
    `UPDATE capture_jobs SET status = 'queued', updated_at = ?, recovery_state = NULL,
      next_retry_at = NULL, blocking_reason = NULL, last_recovery_action = '目标 Worker 已上线'
     WHERE file_key = ? AND status = 'waiting_file'
       AND (next_retry_at IS NULL OR next_retry_at <= ?)`,
    [seenAt, fileKey, seenAt],
  );
  if (payload.fileName) {
    dbRun("UPDATE files SET name = ? WHERE file_key = ?", [String(payload.fileName).trim(), fileKey]);
  }
  return { worker: dbGet("SELECT * FROM capture_workers WHERE worker_id = ?", [workerId]) };
}

export function heartbeatCaptureWorker(payload) {
  const workerId = requireText(payload.workerId, "Worker ID");
  const worker = dbGet("SELECT * FROM capture_workers WHERE worker_id = ?", [workerId]);
  if (!worker) return registerCaptureWorker(payload);
  const seenAt = nowIso();
  const fileKey = requireText(payload.fileKey, "File Key");
  releaseWorkerJobForFileChange(worker, fileKey, seenAt);
  const currentWorker = dbGet("SELECT * FROM capture_workers WHERE worker_id = ?", [workerId]);
  dbRun(
    `UPDATE capture_workers SET file_key = ?, file_name = ?, page_id = ?, page_name = ?,
      status = CASE WHEN active_job_id IS NULL THEN 'idle' ELSE status END, last_seen_at = ?,
      error_message = CASE WHEN error_message = 'restart_required' THEN error_message ELSE NULL END
     WHERE worker_id = ?`,
    [fileKey, payload.fileName ?? payload.fileKey, payload.pageId ?? null,
      payload.pageName ?? null, seenAt, workerId],
  );
  if (currentWorker.active_job_id) {
    const currentJob = dbGet("SELECT * FROM capture_jobs WHERE job_id = ?", [currentWorker.active_job_id]);
    const progressMessage = String(payload.progressMessage ?? "").trim().slice(0, 500) || null;
    const progressTotal = Math.max(0, Number(payload.progressTotal) || 0);
    const progressProcessed = Math.max(0, Number(payload.progressProcessed) || 0);
    const progressChanged = Boolean(currentJob) && (
      progressMessage !== currentJob.progress_message
      || progressTotal > Number(currentJob.total_targets ?? 0)
      || progressProcessed > Number(currentJob.attempt_processed_targets ?? 0)
    );
    dbRun(
      `UPDATE capture_jobs SET lease_expires_at = ?, updated_at = ?, status = CASE
        WHEN status = 'claimed' THEN 'running' ELSE status END,
        total_targets = MAX(total_targets, ?),
        attempt_processed_targets = MAX(attempt_processed_targets, ?),
        progress_message = COALESCE(?, progress_message),
        progress_updated_at = CASE WHEN ? THEN ? ELSE COALESCE(progress_updated_at, started_at, updated_at) END
       WHERE job_id = ? AND worker_id = ? AND status IN ('claimed','running')`,
      [new Date(Date.now() + leaseDurationMs).toISOString(), seenAt, progressTotal,
        progressProcessed, progressMessage, progressChanged ? 1 : 0, seenAt, currentWorker.active_job_id, workerId],
    );
  }
  const activeJob = currentWorker.active_job_id
    ? dbGet("SELECT status FROM capture_jobs WHERE job_id = ?", [currentWorker.active_job_id])
    : null;
  return { cancelRequested: activeJob?.status === "canceled" };
}

function resolveClaimTargets(job) {
  const completedNodeIds = jobTargets(job.job_id, "seen_screen").map((target) => target.node_id);
  if (job.scope_type === "file") return {
    mode: job.capture_mode === "latest-version-pages" ? "latest-version-pages" : "file",
    pageLimit: job.capture_mode === "latest-version-pages" ? Number(job.capture_limit || 3) : null,
    pages: [],
    nodes: [],
    completedNodeIds,
  };
  if (job.scope_type === "page") {
    const page = dbGet("SELECT page_id AS id, name, sort_order AS sortOrder FROM pages WHERE file_key = ? AND page_id = ?", [job.file_key, job.page_id]);
    if (!page) throw new Error("指定 Page 已不存在，请刷新目录。");
    return { mode: "page", pages: [page], nodes: [], completedNodeIds };
  }
  const explicitNodeTargets = jobTargets(job.job_id, "node");
  if (explicitNodeTargets.length) {
    const nodes = explicitNodeTargets.map((target) => {
      const metadata = JSON.parse(target.target_metadata || "{}");
      return {
        id: target.node_id,
        name: target.target_label,
        kind: metadata.kind ?? "screen",
        pageId: target.page_id,
        pageName: metadata.pageName ?? target.page_id,
        sectionId: metadata.sectionId ?? null,
        sectionPath: Array.isArray(metadata.sectionPath) ? metadata.sectionPath : [],
        expandsToChildren: Boolean(metadata.expandsToChildren),
      };
    });
    return {
      mode: "nodes",
      pages: [...new Map(nodes.filter((node) => node.pageId).map((node) => [node.pageId, {
        id: node.pageId,
        name: node.pageName,
        sortOrder: JSON.parse(explicitNodeTargets.find((target) => target.page_id === node.pageId)?.target_metadata || "{}").pageSortOrder ?? 0,
      }])).values()],
      nodes,
      completedNodeIds,
    };
  }
  const groupIds = jobTargets(job.job_id, "group").map((target) => target.target_id);
  const rows = dbAll(
    `SELECT DISTINCT s.node_id, s.name, s.kind, s.page_id, s.page_name, s.section_id, s.section_path,
      pg.sort_order AS page_sort_order
     FROM design_group_members gm
     JOIN screens s ON s.screen_id = gm.screen_id
     JOIN pages pg ON pg.file_key = s.file_key AND pg.page_id = s.page_id
     WHERE gm.group_id IN (${placeholders(groupIds)}) AND s.file_key = ?
     ORDER BY pg.sort_order, s.canvas_y, s.canvas_x`,
    [...groupIds, job.file_key],
  );
  return {
    mode: "nodes",
    pages: [...new Map(rows.map((row) => [row.page_id, { id: row.page_id, name: row.page_name, sortOrder: row.page_sort_order }])).values()],
    nodes: rows.map((row) => ({
      id: row.node_id,
      name: row.name,
      kind: row.kind,
      pageId: row.page_id,
      pageName: row.page_name,
      sectionId: row.section_id,
      sectionPath: JSON.parse(row.section_path || "[]"),
    })),
    completedNodeIds,
  };
}

export function claimCaptureJob(payload) {
  expireCaptureLeases();
  const workerId = requireText(payload.workerId, "Worker ID");
  const fileKey = requireText(payload.fileKey, "File Key");
  // Registration is the bootstrap handshake. Let the current plugin version
  // clear a stale restart fence before evaluating it, otherwise the same
  // healthy Worker can be rejected forever after a safe retry.
  registerCaptureWorker(payload);
  const previousWorker = dbGet("SELECT error_message FROM capture_workers WHERE worker_id = ?", [workerId]);
  if (previousWorker?.error_message === "restart_required") {
    return { job: null, restartRequired: true, minimumPluginVersion: "12" };
  }
  const existingWorkerJob = dbGet(
    `SELECT j.* FROM capture_jobs j JOIN capture_workers w ON w.active_job_id = j.job_id
     WHERE w.worker_id = ? AND w.file_key = ? AND j.file_key = ? AND j.status IN ('claimed','running')`,
    [workerId, fileKey, fileKey],
  );
  if (existingWorkerJob) return { job: jobRow(existingWorkerJob.job_id), task: resolveClaimTargets(existingWorkerJob) };

  // Each open Figma file may own one Worker job, up to the capture Mac's fixed
  // concurrency budget. This prevents duplicate work inside the same file.
  const activeJobs = dbAll(
    `SELECT job_id, file_key, status FROM capture_jobs
     WHERE status IN ('claimed','running') ORDER BY started_at, created_at`,
  );
  const activeFileJob = activeJobs.find((activeJob) => activeJob.file_key === fileKey);
  if (activeFileJob) return { job: null, busy: true, activeJobId: activeFileJob.job_id };
  if (activeJobs.length >= maximumConcurrentJobs) {
    return { job: null, busy: true, activeCount: activeJobs.length, maximumConcurrentJobs };
  }

  const candidate = dbGet(
    `SELECT * FROM capture_jobs WHERE file_key = ? AND status IN ('queued','waiting_file')
       AND (failure_count = 0 OR updated_at <= ?)
       AND (next_retry_at IS NULL OR next_retry_at <= ?)
     ORDER BY CASE WHEN completion_policy = 'required' THEN 0 ELSE 1 END, priority DESC, created_at LIMIT 1`,
    [fileKey, new Date(Date.now() - failedJobRetryDelayMs).toISOString(), nowIso()],
  );
  if (!candidate) return { job: null };
  const registeredWorker = dbGet("SELECT * FROM capture_workers WHERE worker_id = ?", [workerId]);
  if (!workerSupportsJob(registeredWorker, candidate)) {
    return { job: null, upgradeRequired: true, minimumPluginVersion: "12" };
  }
  const claimedAt = nowIso();
  withTransaction(() => {
    dbRun(
      `UPDATE capture_jobs SET status = 'claimed', worker_id = ?, attempt_count = attempt_count + 1,
        attempt_processed_targets = 0,
        lease_expires_at = ?, started_at = COALESCE(started_at, ?), updated_at = ?, error_message = NULL,
        recovery_state = NULL, next_retry_at = NULL, blocking_reason = NULL,
        verified_file_key = ?, verified_page_id = ?, verified_node_id = ?,
        progress_message = 'Worker 已领取任务，正在读取 Figma 文件', progress_updated_at = ?
       WHERE job_id = ? AND status IN ('queued','waiting_file')`,
      [workerId, new Date(Date.now() + leaseDurationMs).toISOString(), claimedAt, claimedAt,
        fileKey, candidate.page_id ?? null, jobTargets(candidate.job_id, "node")[0]?.node_id ?? null,
        claimedAt, candidate.job_id],
    );
    dbRun("UPDATE capture_workers SET status = 'busy', active_job_id = ?, last_seen_at = ? WHERE worker_id = ?", [candidate.job_id, claimedAt, workerId]);
  });
  const claimed = dbGet("SELECT * FROM capture_jobs WHERE job_id = ?", [candidate.job_id]);
  return { job: jobRow(candidate.job_id), task: resolveClaimTargets(claimed) };
}

function assertWorkerJob(workerId, jobId) {
  const job = dbGet("SELECT * FROM capture_jobs WHERE job_id = ?", [jobId]);
  if (!job) throw new Error("采集任务不存在。");
  if (job.worker_id !== workerId) throw new Error("采集任务不属于当前 Worker。");
  const worker = dbGet("SELECT file_key FROM capture_workers WHERE worker_id = ?", [workerId]);
  if (!worker || worker.file_key !== job.file_key) throw new Error("Worker 当前 Figma 文件与采集任务不一致。");
  if (job.status === "canceled") throw new Error("采集任务已取消。");
  if (!["claimed", "running"].includes(job.status)) throw new Error("采集任务当前不可写入。");
  return job;
}

export async function recordCaptureJobScreen(workerId, jobId, payload) {
  const job = assertWorkerJob(workerId, jobId);
  const file = dbGet("SELECT name, version FROM files WHERE file_key = ?", [job.file_key]);
  const published = await importCapturedScreen({
    fileKey: job.file_key,
    fileName: file?.name ?? job.file_key,
    version: payload.version ?? file?.version ?? `desktop-${Date.now()}`,
    projectName: payload.projectName,
  }, payload);
  const updatedAt = nowIso();
  const processedIndex = Number(payload.processedIndex);
  const attemptProcessedTargets = Number.isFinite(processedIndex)
    ? processedIndex + 1
    : Number(job.attempt_processed_targets ?? 0) + 1;
  withTransaction(() => {
    const insertedTarget = dbRun(
      `INSERT OR IGNORE INTO capture_job_targets(job_id, target_type, target_id, target_label, page_id, node_id, target_order)
       VALUES(?, 'seen_screen', ?, ?, ?, ?, ?)`,
      [jobId, payload.nodeEntry.document.id, payload.nodeEntry.document.name ?? payload.nodeEntry.document.id,
        payload.page.id, payload.nodeEntry.document.id, Number(payload.processedIndex ?? job.processed_targets)],
    );
    dbRun(
      `UPDATE capture_jobs SET status = 'running', total_targets = MAX(total_targets, ?),
        processed_targets = processed_targets + ?, attempt_processed_targets = MAX(attempt_processed_targets, ?),
        changed_targets = changed_targets + ?,
        lease_expires_at = ?, updated_at = ?, progress_message = ?, progress_updated_at = ? WHERE job_id = ?`,
      [Number(payload.totalTargets ?? 0), Number(insertedTarget.changes ?? 0), attemptProcessedTargets, published.changed ? 1 : 0,
        new Date(Date.now() + leaseDurationMs).toISOString(), updatedAt,
        `已保存 ${attemptProcessedTargets}/${Number(payload.totalTargets ?? 0) || "?"} 个 UI`, updatedAt, jobId],
    );
    dbRun("UPDATE capture_workers SET last_seen_at = ?, status = 'busy' WHERE worker_id = ?", [updatedAt, workerId]);
  });
  return { ...published, job: jobRow(jobId) };
}

function archiveMissingPageScreens(jobId, fileKey, pageId) {
  const seenNodeIds = jobTargets(jobId, "seen_screen").map((target) => target.node_id);
  const parameters = [nowIso(), fileKey, pageId];
  const exclusion = seenNodeIds.length ? `AND node_id NOT IN (${placeholders(seenNodeIds)})` : "";
  parameters.push(...seenNodeIds);
  const missing = dbAll(`SELECT screen_id FROM screens WHERE file_key = ? AND page_id = ? ${exclusion}`, [fileKey, pageId, ...seenNodeIds]);
  if (!missing.length) return 0;
  const ids = missing.map((screen) => screen.screen_id);
  withTransaction(() => {
    dbRun(`DELETE FROM design_group_members WHERE screen_id IN (${placeholders(ids)})`, ids);
    dbRun(
      `UPDATE screens SET archived_at = ?, group_id = NULL, group_order = NULL, variant_lane = NULL, step_index = NULL
       WHERE file_key = ? AND page_id = ? ${exclusion}`,
      parameters,
    );
  });
  return missing.length;
}

function archiveMissingFileScreens(jobId, fileKey) {
  const seenTargets = jobTargets(jobId, "seen_screen");
  const seenNodeIds = seenTargets.map((target) => target.node_id);
  const seenPageIds = [...new Set(seenTargets.map((target) => target.page_id).filter(Boolean))];
  const exclusion = seenNodeIds.length ? `AND node_id NOT IN (${placeholders(seenNodeIds)})` : "";
  const missing = dbAll(
    `SELECT screen_id FROM screens WHERE file_key = ? AND archived_at IS NULL ${exclusion}`,
    [fileKey, ...seenNodeIds],
  );
  const archivedAt = nowIso();
  withTransaction(() => {
    if (missing.length) {
      const screenIds = missing.map((screen) => screen.screen_id);
      dbRun(`DELETE FROM design_group_members WHERE screen_id IN (${placeholders(screenIds)})`, screenIds);
      dbRun(
        `UPDATE screens SET archived_at = ?, group_id = NULL, group_order = NULL, variant_lane = NULL, step_index = NULL
         WHERE file_key = ? AND archived_at IS NULL ${exclusion}`,
        [archivedAt, fileKey, ...seenNodeIds],
      );
    }
    if (seenPageIds.length) {
      dbRun(
        `UPDATE pages SET status = 'archived' WHERE file_key = ? AND page_id NOT IN (${placeholders(seenPageIds)})`,
        [fileKey, ...seenPageIds],
      );
    }
  });
  return missing.length;
}

// Materializes one immutable Desktop-plugin capture so the latest three successful runs remain comparable.
function createDesktopCaptureSnapshot(job, captureVersion, capturedAt) {
  const version = String(captureVersion || `desktop-${Date.now()}`);
  const fileSnapshotRoot = path.join(snapshotsDirectory, encodeURIComponent(job.file_key));
  const finalSnapshotDirectory = path.join(fileSnapshotRoot, sanitizeFilename(version));
  const temporaryDirectory = path.join(fileSnapshotRoot, `.tmp-desktop-${process.pid}-${Date.now()}`);
  const screenDirectory = path.join(temporaryDirectory, "screens");
  fs.mkdirSync(screenDirectory, { recursive: true, mode: 0o700 });

  const screens = dbAll(
    `SELECT screen_id, node_id, node_hash, context_path FROM screens
     WHERE file_key = ? AND archived_at IS NULL ORDER BY page_id, canvas_y, canvas_x`,
    [job.file_key],
  );
  for (const screen of screens) {
    const sourcePath = resolveProjectPath(screen.context_path);
    if (!sourcePath || !fs.existsSync(sourcePath)) continue;
    fs.copyFileSync(sourcePath, path.join(screenDirectory, `${sanitizeFilename(screen.node_id)}.json`));
  }
  fs.writeFileSync(path.join(temporaryDirectory, "capture.json"), JSON.stringify({
    schemaVersion: 1,
    source: "figma-desktop-plugin",
    fileKey: job.file_key,
    jobId: job.job_id,
    version,
    capturedAt,
    screenCount: screens.length,
  }, null, 2), { mode: 0o600 });

  fs.mkdirSync(fileSnapshotRoot, { recursive: true, mode: 0o700 });
  if (fs.existsSync(finalSnapshotDirectory)) fs.rmSync(finalSnapshotDirectory, { recursive: true, force: true });
  fs.renameSync(temporaryDirectory, finalSnapshotDirectory);
  dbRun(
    `INSERT INTO snapshots(file_key, version, snapshot_path, created_at) VALUES(?, ?, ?, ?)
     ON CONFLICT(file_key, version) DO UPDATE SET snapshot_path = excluded.snapshot_path, created_at = excluded.created_at`,
    [job.file_key, version, toStoredPath(finalSnapshotDirectory), capturedAt],
  );
  const olderDesktopSnapshots = dbAll(
    `SELECT id, snapshot_path FROM snapshots WHERE file_key = ? AND version LIKE 'desktop-%'
     ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?`,
    [job.file_key, retainedDesktopSnapshots],
  );
  for (const snapshot of olderDesktopSnapshots) {
    fs.rmSync(resolveProjectPath(snapshot.snapshot_path), { recursive: true, force: true });
    dbRun("DELETE FROM snapshots WHERE id = ?", [snapshot.id]);
  }
  return version;
}

export function completeCaptureJob(workerId, jobId, payload = {}) {
  const job = assertWorkerJob(workerId, jobId);
  const completedAt = nowIso();
  const failureCount = Math.max(0, Number(payload.failureCount ?? 0));
  const requestedNodeTargets = jobTargets(jobId, "node");
  // Explicit targets are resolved against the current Figma document by the
  // Worker. Their live top-level count can differ from the cached count used
  // when the task was created, especially for a Section URL.
  const expectedTargetCount = requestedNodeTargets.length
    ? Math.max(0, Number(payload.totalTargets ?? 0))
    : Math.max(0, Number(payload.totalTargets ?? 0), Number(job.total_targets ?? 0));
  const capturedNodeCount = jobTargets(jobId, "seen_screen").length;
  const missingTargetCount = Math.max(0, expectedTargetCount - capturedNodeCount);
  const requestedNodeIds = requestedNodeTargets.map((target) => target.node_id).filter(Boolean);
  const capturedNodeIds = new Set(jobTargets(jobId, "seen_screen").map((target) => target.node_id));
  const targetResolution = new Map((Array.isArray(payload.targetResolutions) ? payload.targetResolutions : [])
    .map((entry) => [String(entry?.requestedNodeId ?? ""), String(entry?.captureNodeId ?? "")])
    .filter(([requestedNodeId, captureNodeId]) => requestedNodeId && captureNodeId));
  const expandedRequestedNodeIds = new Set((Array.isArray(payload.expandedRequestedNodeIds)
    ? payload.expandedRequestedNodeIds : []).map(String).filter(Boolean));
  const missingRequestedNodeIds = new Set((Array.isArray(payload.missingRequestedNodeIds)
    ? payload.missingRequestedNodeIds : []).map(String).filter(Boolean));
  const requestedNodesArePresent = missingRequestedNodeIds.size === 0 && requestedNodeIds.every((nodeId) => {
    if (expandedRequestedNodeIds.has(nodeId)) return true;
    return capturedNodeIds.has(targetResolution.get(nodeId) ?? nodeId);
  });
  const capturedPagesAreValid = job.scope_type !== "page"
    || jobTargets(jobId, "seen_screen").every((target) => target.page_id === job.page_id);
  const captureIsVerified = expectedTargetCount > 0 && missingTargetCount === 0 && failureCount === 0
    && requestedNodesArePresent && capturedPagesAreValid && !payload.partial;

  if (job.completion_policy === "required" && !captureIsVerified) {
    const verificationReason = String(payload.errorMessage
      ?? `完整性校验未通过：缺少 ${missingTargetCount} 个节点，失败 ${failureCount} 个`).slice(0, 1000);
    const recoveryAttemptCount = Number(job.recovery_attempt_count ?? 0) + 1;
    const nextRetryAt = new Date(Date.now() + recoveryDelayMs(recoveryAttemptCount, "verifying")).toISOString();
    regroupFile(job.file_key);
    withTransaction(() => {
      dbRun(
        `UPDATE capture_jobs SET status = 'waiting_file', completed_at = NULL, updated_at = ?, worker_id = NULL,
          lease_expires_at = NULL, total_targets = MAX(total_targets, ?), failure_count = ?, error_message = ?,
          recovery_state = 'verifying', recovery_attempt_count = ?, last_recovery_action = '完整性校验失败，保留断点补采',
          next_retry_at = ?, blocking_reason = ?, captured_node_count = ?, missing_asset_count = ?,
          progress_message = '采集结果不完整，正在从缺失节点继续补采', progress_updated_at = ? WHERE job_id = ?`,
        [completedAt, expectedTargetCount, failureCount, verificationReason, recoveryAttemptCount,
          nextRetryAt, verificationReason, capturedNodeCount, Math.max(failureCount, missingTargetCount), completedAt, jobId],
      );
      dbRun(
        "UPDATE capture_workers SET status = 'idle', active_job_id = NULL, last_seen_at = ? WHERE worker_id = ?",
        [completedAt, workerId],
      );
    });
    return { job: jobRow(jobId), archived: 0, retry: true, verified: false };
  }

  let archived = 0;
  if (job.scope_type === "page" && !payload.partial) archived = archiveMissingPageScreens(jobId, job.file_key, job.page_id);
  if (job.scope_type === "file" && job.capture_mode === "all" && !payload.partial) {
    archived = archiveMissingFileScreens(jobId, job.file_key);
  }
  regroupFile(job.file_key);
  const status = payload.partial || failureCount > 0 ? "partial" : "complete";
  const captureVersion = status === "complete"
    ? createDesktopCaptureSnapshot(job, payload.captureVersion, completedAt)
    : null;
  withTransaction(() => {
    dbRun(
      `UPDATE capture_jobs SET status = ?, completed_at = ?, updated_at = ?, lease_expires_at = NULL,
        total_targets = MAX(total_targets, ?), failure_count = ?, error_message = ?, progress_message = NULL,
        recovery_state = NULL, next_retry_at = NULL, blocking_reason = NULL,
        captured_node_count = ?, missing_asset_count = ? WHERE job_id = ?`,
      [status, completedAt, completedAt, Number(payload.totalTargets ?? 0), failureCount,
        payload.errorMessage ?? null, capturedNodeCount, Math.max(failureCount, missingTargetCount), jobId],
    );
    dbRun("UPDATE capture_workers SET status = 'idle', active_job_id = NULL, last_seen_at = ? WHERE worker_id = ?", [completedAt, workerId]);
    if (job.scope_type === "file") {
      dbRun(
        `UPDATE files SET last_modified = COALESCE(pending_last_modified, last_modified), version = COALESCE(?, version),
          pending_last_modified = NULL, last_sync_at = ?, error_message = NULL WHERE file_key = ?`,
        [captureVersion, completedAt, job.file_key],
      );
    }
  });
  return { job: jobRow(jobId), archived };
}

export function failCaptureJob(workerId, jobId, payload = {}) {
  const job = assertWorkerJob(workerId, jobId);
  const updatedAt = nowIso();
  // Plugin/export failures are durable pauses, not terminal failures. Only the
  // dedicated cancel endpoint may end a task; all other failures preserve the
  // same job ID and completed node set for automatic resume.
  const retry = true;
  const receivedFailureMessage = String(payload.errorMessage ?? "本地采集失败").slice(0, 1000);
  const mustRestartPlugin = requiresPluginRestart(receivedFailureMessage);
  const status = mustRestartPlugin ? "waiting_file" : (onlineWorkerForFile(job.file_key) ? "queued" : "waiting_file");
  const storedFailureMessage = mustRestartPlugin
    ? "Figma 文件连接超时，正在自动重启采集插件并从断点继续"
    : receivedFailureMessage;
  const recoveryState = mustRestartPlugin ? "restarting_figma" : "waiting_worker";
  const recoveryAttemptCount = Number(job.recovery_attempt_count ?? 0) + 1;
  const nextRetryAt = new Date(Date.now() + recoveryDelayMs(recoveryAttemptCount, recoveryState)).toISOString();
  withTransaction(() => {
    dbRun(
      `UPDATE capture_jobs SET status = ?, worker_id = NULL, lease_expires_at = NULL, updated_at = ?,
        completed_at = CASE WHEN ? = 'failed' THEN ? ELSE NULL END, failure_count = failure_count + 1,
        error_message = ?, recovery_state = ?, recovery_attempt_count = ?, last_recovery_action = ?,
        next_retry_at = ?, blocking_reason = ?, progress_message = ?, progress_updated_at = ? WHERE job_id = ?`,
      [status, updatedAt, status, updatedAt, storedFailureMessage,
        recoveryState, recoveryAttemptCount,
        mustRestartPlugin ? "等待安全重启 Figma 插件" : "等待重新打开原 Figma 文件",
        nextRetryAt, receivedFailureMessage,
        mustRestartPlugin ? "正在自动重启 Figma 插件，从已完成节点继续" : "等待自动重新打开原 Figma 文件，从已完成节点继续",
        updatedAt, jobId],
    );
    dbRun("UPDATE capture_workers SET status = ?, active_job_id = NULL, error_message = ?, last_seen_at = ? WHERE worker_id = ?",
      [mustRestartPlugin ? "offline" : "idle", mustRestartPlugin ? "restart_required" : receivedFailureMessage, updatedAt, workerId]);
  });
  return { job: jobRow(jobId), retry, restartRequired: mustRestartPlugin };
}

export function expireCaptureLeases() {
  const checkedAt = nowIso();
  const expiredJobs = dbAll(
    `SELECT * FROM capture_jobs WHERE status IN ('claimed','running') AND (
      (lease_expires_at IS NOT NULL AND lease_expires_at < ?)
      OR COALESCE(progress_updated_at, started_at, updated_at) < ?
    )`,
    [checkedAt, new Date(Date.now() - stalledProgressAfterMs).toISOString()],
  );
  for (const job of expiredJobs) {
    const stalled = Boolean(job.lease_expires_at && job.lease_expires_at >= checkedAt);
    dbRun(
      `UPDATE capture_jobs SET status = 'waiting_file', worker_id = NULL, lease_expires_at = NULL, updated_at = ?,
        completed_at = NULL, failure_count = failure_count + 1, error_message = ?,
        recovery_state = 'waiting_worker', recovery_attempt_count = recovery_attempt_count + 1,
        last_recovery_action = 'Worker 心跳或进度超时，释放旧租约', next_retry_at = ?, blocking_reason = ?,
        progress_message = '等待重新打开原 Figma 文件，从已完成节点继续', progress_updated_at = ? WHERE job_id = ?`,
      [checkedAt,
        stalled ? "采集阶段长时间无进度，已保留成功数据并从未完成节点续跑" : "Worker 心跳超时，已保留成功数据并等待自动续跑",
        new Date(Date.now() + failedJobRetryDelayMs).toISOString(),
        stalled ? "采集阶段长时间无进度" : "Worker 心跳超时", checkedAt, job.job_id],
    );
    if (job.worker_id) dbRun(
      "UPDATE capture_workers SET status = 'offline', active_job_id = NULL, error_message = 'restart_required' WHERE worker_id = ?",
      [job.worker_id],
    );
  }
  return expiredJobs.length;
}
