// Owns the durable local index; large Figma payloads remain on disk as immutable files.
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { databasePath, resolveProjectPath, storageDirectory } from "./paths.mjs";

fs.mkdirSync(storageDirectory, { recursive: true, mode: 0o700 });

const database = new DatabaseSync(databasePath);
database.exec("PRAGMA journal_mode = WAL");
database.exec("PRAGMA foreign_keys = ON");
database.exec("PRAGMA busy_timeout = 5000");

const schemaStatements = [
  `CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS files (
    file_key TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    name TEXT NOT NULL,
    last_modified TEXT,
    version TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    last_sync_at TEXT,
    error_message TEXT,
    FOREIGN KEY(project_id) REFERENCES projects(id)
  )`,
  `CREATE TABLE IF NOT EXISTS pages (
    file_key TEXT NOT NULL,
    page_id TEXT NOT NULL,
    name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active',
    last_seen_at TEXT NOT NULL,
    PRIMARY KEY(file_key, page_id),
    FOREIGN KEY(file_key) REFERENCES files(file_key)
  )`,
  `CREATE TABLE IF NOT EXISTS screens (
    screen_id TEXT PRIMARY KEY,
    file_key TEXT NOT NULL,
    page_id TEXT NOT NULL,
    page_name TEXT NOT NULL,
    section_path TEXT NOT NULL DEFAULT '[]',
    node_id TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'screen',
    node_hash TEXT NOT NULL,
    dev_status TEXT,
    width REAL,
    height REAL,
    preview_path TEXT,
    preview_hash TEXT,
    context_path TEXT NOT NULL,
    snapshot_version TEXT,
    updated_at TEXT NOT NULL,
    FOREIGN KEY(file_key) REFERENCES files(file_key)
  )`,
  `CREATE TABLE IF NOT EXISTS snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    file_key TEXT NOT NULL,
    version TEXT NOT NULL,
    snapshot_path TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(file_key, version),
    FOREIGN KEY(file_key) REFERENCES files(file_key)
  )`,
  `CREATE TABLE IF NOT EXISTS ai_contexts (
    screen_id TEXT NOT NULL,
    node_hash TEXT NOT NULL,
    status TEXT NOT NULL,
    context_path TEXT,
    source TEXT NOT NULL,
    error_message TEXT,
    generated_at TEXT NOT NULL,
    PRIMARY KEY(screen_id, node_hash),
    FOREIGN KEY(screen_id) REFERENCES screens(screen_id)
  )`,
  `CREATE TABLE IF NOT EXISTS design_groups (
    group_id TEXT PRIMARY KEY,
    file_key TEXT NOT NULL,
    page_id TEXT NOT NULL,
    section_id TEXT,
    section_path TEXT NOT NULL DEFAULT '[]',
    name TEXT NOT NULL,
    original_name TEXT,
    kind TEXT NOT NULL DEFAULT 'collection',
    source TEXT NOT NULL DEFAULT 'spatial',
    confidence REAL NOT NULL DEFAULT 0.5,
    bounds_x REAL,
    bounds_y REAL,
    bounds_width REAL,
    bounds_height REAL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    group_hash TEXT NOT NULL,
    manual_locked INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active',
    updated_at TEXT NOT NULL,
    FOREIGN KEY(file_key) REFERENCES files(file_key)
  )`,
  `CREATE TABLE IF NOT EXISTS design_group_members (
    group_id TEXT NOT NULL,
    screen_id TEXT NOT NULL,
    lane_key TEXT NOT NULL DEFAULT 'default',
    lane_name TEXT NOT NULL DEFAULT '默认',
    lane_order INTEGER NOT NULL DEFAULT 0,
    step_index INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    canvas_x REAL,
    canvas_y REAL,
    canvas_width REAL,
    canvas_height REAL,
    PRIMARY KEY(group_id, screen_id),
    FOREIGN KEY(group_id) REFERENCES design_groups(group_id) ON DELETE CASCADE,
    FOREIGN KEY(screen_id) REFERENCES screens(screen_id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS sync_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT NOT NULL,
    completed_at TEXT,
    status TEXT NOT NULL,
    discovered_files INTEGER NOT NULL DEFAULT 0,
    changed_files INTEGER NOT NULL DEFAULT 0,
    changed_screens INTEGER NOT NULL DEFAULT 0,
    processed_screens INTEGER NOT NULL DEFAULT 0,
    total_screens INTEGER NOT NULL DEFAULT 0,
    filtered_files INTEGER NOT NULL DEFAULT 0,
    override_files INTEGER NOT NULL DEFAULT 0,
    progress_message TEXT,
    error_message TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS mcp_usage (
    usage_day TEXT PRIMARY KEY,
    call_count INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS capture_jobs (
    job_id TEXT PRIMARY KEY,
    dedupe_key TEXT NOT NULL,
    file_key TEXT NOT NULL,
    scope_type TEXT NOT NULL CHECK(scope_type IN ('file', 'page', 'group')),
    scope_label TEXT NOT NULL,
    page_id TEXT,
    priority INTEGER NOT NULL DEFAULT 50,
    source TEXT NOT NULL DEFAULT 'manual',
    capture_mode TEXT NOT NULL DEFAULT 'all',
    capture_limit INTEGER,
    status TEXT NOT NULL DEFAULT 'waiting_file',
    completion_policy TEXT NOT NULL DEFAULT 'best_effort',
    recovery_state TEXT,
    recovery_attempt_count INTEGER NOT NULL DEFAULT 0,
    last_recovery_action TEXT,
    next_retry_at TEXT,
    blocking_reason TEXT,
    request_count INTEGER NOT NULL DEFAULT 1,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    worker_id TEXT,
    lease_expires_at TEXT,
    total_targets INTEGER NOT NULL DEFAULT 0,
    processed_targets INTEGER NOT NULL DEFAULT 0,
    attempt_processed_targets INTEGER NOT NULL DEFAULT 0,
    changed_targets INTEGER NOT NULL DEFAULT 0,
    failure_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    started_at TEXT,
    completed_at TEXT,
    error_message TEXT,
    progress_message TEXT,
    progress_updated_at TEXT,
    verified_file_key TEXT,
    verified_page_id TEXT,
    verified_node_id TEXT,
    captured_node_count INTEGER NOT NULL DEFAULT 0,
    missing_asset_count INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY(file_key) REFERENCES files(file_key)
  )`,
  `CREATE TABLE IF NOT EXISTS capture_job_targets (
    job_id TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    target_label TEXT,
    page_id TEXT,
    node_id TEXT,
    target_metadata TEXT,
    target_order INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(job_id, target_type, target_id),
    FOREIGN KEY(job_id) REFERENCES capture_jobs(job_id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS capture_workers (
    worker_id TEXT PRIMARY KEY,
    file_key TEXT NOT NULL,
    file_name TEXT NOT NULL,
    page_id TEXT,
    page_name TEXT,
    status TEXT NOT NULL DEFAULT 'idle',
    plugin_version TEXT,
    active_job_id TEXT,
    last_seen_at TEXT NOT NULL,
    error_message TEXT,
    FOREIGN KEY(active_job_id) REFERENCES capture_jobs(job_id)
  )`,
  `CREATE TABLE IF NOT EXISTS element_locations (
    file_key TEXT NOT NULL,
    node_id TEXT NOT NULL,
    screen_id TEXT NOT NULL,
    page_id TEXT NOT NULL,
    depth INTEGER NOT NULL DEFAULT 0,
    is_root INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(file_key, node_id, screen_id),
    FOREIGN KEY(file_key) REFERENCES files(file_key),
    FOREIGN KEY(screen_id) REFERENCES screens(screen_id) ON DELETE CASCADE
  )`,
  "CREATE INDEX IF NOT EXISTS idx_files_project_status ON files(project_id, status)",
  "CREATE INDEX IF NOT EXISTS idx_pages_file_status_order ON pages(file_key, status, sort_order)",
  "CREATE INDEX IF NOT EXISTS idx_screens_file_page ON screens(file_key, page_id)",
  "CREATE INDEX IF NOT EXISTS idx_screens_hash ON screens(node_hash)",
  "CREATE INDEX IF NOT EXISTS idx_ai_contexts_screen_hash ON ai_contexts(screen_id, node_hash)",
  "CREATE INDEX IF NOT EXISTS idx_snapshots_file_created ON snapshots(file_key, created_at DESC)",
  "CREATE INDEX IF NOT EXISTS idx_design_groups_file_page ON design_groups(file_key, page_id, sort_order)",
  "CREATE INDEX IF NOT EXISTS idx_group_members_group_order ON design_group_members(group_id, lane_order, step_index)",
  "CREATE INDEX IF NOT EXISTS idx_group_members_screen ON design_group_members(screen_id)",
  "CREATE INDEX IF NOT EXISTS idx_capture_jobs_status_priority ON capture_jobs(status, priority DESC, created_at)",
  "CREATE INDEX IF NOT EXISTS idx_capture_jobs_file_status ON capture_jobs(file_key, status, priority DESC)",
  "CREATE INDEX IF NOT EXISTS idx_capture_targets_job_type ON capture_job_targets(job_id, target_type, target_order)",
  "CREATE INDEX IF NOT EXISTS idx_capture_workers_file_seen ON capture_workers(file_key, last_seen_at DESC)",
  "CREATE INDEX IF NOT EXISTS idx_element_locations_lookup ON element_locations(file_key, node_id, is_root DESC, depth)",
  "CREATE INDEX IF NOT EXISTS idx_element_locations_screen ON element_locations(screen_id)",
];

for (const statement of schemaStatements) database.exec(statement);
const screenColumns = database.prepare("PRAGMA table_info(screens)").all().map((column) => column.name);
if (!screenColumns.includes("kind")) database.exec("ALTER TABLE screens ADD COLUMN kind TEXT NOT NULL DEFAULT 'screen'");
if (!screenColumns.includes("preview_hash")) database.exec("ALTER TABLE screens ADD COLUMN preview_hash TEXT");
if (!screenColumns.includes("canvas_x")) database.exec("ALTER TABLE screens ADD COLUMN canvas_x REAL");
if (!screenColumns.includes("canvas_y")) database.exec("ALTER TABLE screens ADD COLUMN canvas_y REAL");
if (!screenColumns.includes("section_id")) database.exec("ALTER TABLE screens ADD COLUMN section_id TEXT");
if (!screenColumns.includes("group_id")) database.exec("ALTER TABLE screens ADD COLUMN group_id TEXT");
if (!screenColumns.includes("group_order")) database.exec("ALTER TABLE screens ADD COLUMN group_order INTEGER");
if (!screenColumns.includes("variant_lane")) database.exec("ALTER TABLE screens ADD COLUMN variant_lane TEXT");
if (!screenColumns.includes("step_index")) database.exec("ALTER TABLE screens ADD COLUMN step_index INTEGER");
if (!screenColumns.includes("archived_at")) database.exec("ALTER TABLE screens ADD COLUMN archived_at TEXT");
const fileColumns = database.prepare("PRAGMA table_info(files)").all().map((column) => column.name);
if (!fileColumns.includes("pending_last_modified")) database.exec("ALTER TABLE files ADD COLUMN pending_last_modified TEXT");
const captureJobColumns = database.prepare("PRAGMA table_info(capture_jobs)").all().map((column) => column.name);
if (!captureJobColumns.includes("attempt_processed_targets")) {
  database.exec("ALTER TABLE capture_jobs ADD COLUMN attempt_processed_targets INTEGER NOT NULL DEFAULT 0");
}
if (!captureJobColumns.includes("capture_mode")) {
  database.exec("ALTER TABLE capture_jobs ADD COLUMN capture_mode TEXT NOT NULL DEFAULT 'all'");
}
if (!captureJobColumns.includes("capture_limit")) {
  database.exec("ALTER TABLE capture_jobs ADD COLUMN capture_limit INTEGER");
}
if (!captureJobColumns.includes("progress_message")) {
  database.exec("ALTER TABLE capture_jobs ADD COLUMN progress_message TEXT");
}
if (!captureJobColumns.includes("progress_updated_at")) {
  database.exec("ALTER TABLE capture_jobs ADD COLUMN progress_updated_at TEXT");
}
if (!captureJobColumns.includes("completion_policy")) {
  database.exec("ALTER TABLE capture_jobs ADD COLUMN completion_policy TEXT NOT NULL DEFAULT 'best_effort'");
}
if (!captureJobColumns.includes("recovery_state")) {
  database.exec("ALTER TABLE capture_jobs ADD COLUMN recovery_state TEXT");
}
if (!captureJobColumns.includes("recovery_attempt_count")) {
  database.exec("ALTER TABLE capture_jobs ADD COLUMN recovery_attempt_count INTEGER NOT NULL DEFAULT 0");
}
if (!captureJobColumns.includes("last_recovery_action")) {
  database.exec("ALTER TABLE capture_jobs ADD COLUMN last_recovery_action TEXT");
}
if (!captureJobColumns.includes("next_retry_at")) {
  database.exec("ALTER TABLE capture_jobs ADD COLUMN next_retry_at TEXT");
}
if (!captureJobColumns.includes("blocking_reason")) {
  database.exec("ALTER TABLE capture_jobs ADD COLUMN blocking_reason TEXT");
}
if (!captureJobColumns.includes("verified_file_key")) {
  database.exec("ALTER TABLE capture_jobs ADD COLUMN verified_file_key TEXT");
}
if (!captureJobColumns.includes("verified_page_id")) {
  database.exec("ALTER TABLE capture_jobs ADD COLUMN verified_page_id TEXT");
}
if (!captureJobColumns.includes("verified_node_id")) {
  database.exec("ALTER TABLE capture_jobs ADD COLUMN verified_node_id TEXT");
}
if (!captureJobColumns.includes("captured_node_count")) {
  database.exec("ALTER TABLE capture_jobs ADD COLUMN captured_node_count INTEGER NOT NULL DEFAULT 0");
}
if (!captureJobColumns.includes("missing_asset_count")) {
  database.exec("ALTER TABLE capture_jobs ADD COLUMN missing_asset_count INTEGER NOT NULL DEFAULT 0");
}
database.exec("CREATE INDEX IF NOT EXISTS idx_capture_jobs_recovery_ready ON capture_jobs(status, next_retry_at, completion_policy, priority DESC)");
database.exec(`UPDATE capture_jobs SET completion_policy = 'required'
  WHERE scope_type IN ('page', 'group') AND status IN ('queued', 'waiting_file', 'claimed', 'running')`);
const captureTargetColumns = database.prepare("PRAGMA table_info(capture_job_targets)").all().map((column) => column.name);
if (!captureTargetColumns.includes("target_metadata")) {
  database.exec("ALTER TABLE capture_job_targets ADD COLUMN target_metadata TEXT");
}
database.exec("CREATE INDEX IF NOT EXISTS idx_screens_preview_hash ON screens(file_key, page_id, preview_hash)");
database.exec("CREATE INDEX IF NOT EXISTS idx_screens_group_step ON screens(group_id, variant_lane, step_index)");
const screensWithoutPreviewHash = database.prepare(
  "SELECT screen_id, context_path FROM screens WHERE preview_hash IS NULL AND context_path IS NOT NULL",
).all();
const updatePreviewHash = database.prepare("UPDATE screens SET preview_hash = ? WHERE screen_id = ?");
for (const screen of screensWithoutPreviewHash) {
  try {
    const context = JSON.parse(fs.readFileSync(resolveProjectPath(screen.context_path), "utf8"));
    const previewHash = context.imageExports?.find((imageExport) => Number(imageExport.scale) === 2)?.sha256;
    if (previewHash) updatePreviewHash.run(previewHash, screen.screen_id);
  } catch {
    // Missing legacy context stays individually visible until the next successful screen sync repairs it.
  }
}
const syncRunColumns = database.prepare("PRAGMA table_info(sync_runs)").all().map((column) => column.name);
if (!syncRunColumns.includes("processed_screens")) database.exec("ALTER TABLE sync_runs ADD COLUMN processed_screens INTEGER NOT NULL DEFAULT 0");
if (!syncRunColumns.includes("total_screens")) database.exec("ALTER TABLE sync_runs ADD COLUMN total_screens INTEGER NOT NULL DEFAULT 0");
if (!syncRunColumns.includes("progress_message")) database.exec("ALTER TABLE sync_runs ADD COLUMN progress_message TEXT");
if (!syncRunColumns.includes("filtered_files")) database.exec("ALTER TABLE sync_runs ADD COLUMN filtered_files INTEGER NOT NULL DEFAULT 0");
if (!syncRunColumns.includes("override_files")) database.exec("ALTER TABLE sync_runs ADD COLUMN override_files INTEGER NOT NULL DEFAULT 0");
const backfillPages = database.prepare(`SELECT DISTINCT file_key, page_id, page_name
  FROM screens ORDER BY file_key, page_name`).all();
const insertBackfillPage = database.prepare(`INSERT OR IGNORE INTO pages(
  file_key, page_id, name, sort_order, status, last_seen_at
) VALUES(?, ?, ?, ?, 'active', ?)`);
const pageOrderByFile = new Map();
for (const page of backfillPages) {
  const sortOrder = pageOrderByFile.get(page.file_key) ?? 0;
  insertBackfillPage.run(page.file_key, page.page_id, page.page_name, sortOrder, new Date().toISOString());
  pageOrderByFile.set(page.file_key, sortOrder + 1);
}
database.exec("PRAGMA optimize");

export function dbRun(sql, parameters = []) {
  return database.prepare(sql).run(...parameters);
}

export function dbGet(sql, parameters = []) {
  return database.prepare(sql).get(...parameters);
}

export function dbAll(sql, parameters = []) {
  return database.prepare(sql).all(...parameters);
}

export function withTransaction(operation) {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

export function getSyncStatus() {
  const latestRun = dbGet("SELECT * FROM sync_runs ORDER BY id DESC LIMIT 1") ?? null;
  const counts = dbGet(`SELECT
    (SELECT COUNT(*) FROM files WHERE status = 'active' OR
      (status = 'out_of_range' AND EXISTS (SELECT 1 FROM screens WHERE screens.file_key = files.file_key))) AS activeFiles,
    (SELECT COUNT(DISTINCT file_key || ':' || page_id || ':' || COALESCE(preview_hash, screen_id)) FROM screens) AS screens,
    (SELECT COUNT(*) FROM ai_contexts WHERE status = 'ready') AS aiContexts`);
  return { latestRun, counts };
}

export function closeDatabase() {
  database.close();
}
