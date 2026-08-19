// Defines the browser-facing representation of persisted Figma design groups.
export type DesignGroupRow = {
  group_id: string;
  file_key: string;
  page_id: string;
  section_id: string | null;
  section_path: string;
  name: string;
  original_name: string | null;
  kind: "flow" | "asset-set" | "component-set" | "collection";
  source: "section" | "prototype" | "spatial" | "manual";
  confidence: number;
  member_count: number;
  ready_count: number;
  manual_locked: number;
  sort_order: number;
  group_hash: string;
};

export type DesignGroupMember = {
  group_id: string;
  screen_id: string;
  file_key: string;
  page_id: string;
  name: string;
  kind: "screen" | "component";
  lane_key: string;
  lane_name: string;
  lane_order: number;
  step_index: number;
  sort_order: number;
  canvas_x: number | null;
  canvas_y: number | null;
  canvas_width: number | null;
  canvas_height: number | null;
  preview_path: string | null;
  dev_status: string | null;
  width: number | null;
  height: number | null;
};

export type CaptureJob = {
  job_id: string;
  file_key: string;
  file_name: string;
  scope_type: "file" | "page" | "group";
  scope_label: string;
  priority: number;
  completion_policy: "best_effort" | "required";
  recovery_state: "waiting_auth" | "recovering_view" | "restarting_figma" | "waiting_worker" | "waiting_permission" | "blocked_external" | "verifying" | null;
  recovery_attempt_count: number;
  last_recovery_action: string | null;
  next_retry_at: string | null;
  blocking_reason: string | null;
  status: "queued" | "waiting_file" | "claimed" | "running" | "complete" | "partial" | "failed" | "canceled" | "skipped";
  request_count: number;
  attempt_count: number;
  max_attempts: number;
  total_targets: number;
  processed_targets: number;
  attempt_processed_targets: number;
  changed_targets: number;
  failure_count: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  error_message: string | null;
  progress_message: string | null;
  verified_file_key: string | null;
  verified_page_id: string | null;
  verified_node_id: string | null;
  captured_node_count: number;
  missing_asset_count: number;
  worker_file_name: string | null;
  worker_page_name: string | null;
};

export type CaptureWorker = {
  worker_id: string;
  file_key: string;
  file_name: string;
  page_name: string | null;
  status: string;
  active_job_id: string | null;
  last_seen_at: string;
  error_message: string | null;
  online: boolean;
};

export type FigmaLinkLocation = {
  kind: "file" | "page" | "group" | "screen" | "element";
  fileKey: string;
  pageId: string | null;
  groupId: string | null;
  screenId: string | null;
  elementNodeId: string | null;
};

export type FigmaLinkResolution = {
  source: { fileKey: string; nodeId: string | null; canonicalUrl: string };
  status: "located" | "file-only" | "missing-file" | "missing-node";
  location: FigmaLinkLocation | null;
};

export type ElementIndexNode = {
  nodeId: string;
  parentId: string | null;
  depth: number;
  order: number;
  name: string;
  type: string;
  visible: boolean;
  bounds: {
    x: number;
    y: number;
    width: number;
    height: number;
    relativeX: number;
    relativeY: number;
  } | null;
  hasChildren: boolean;
  isSmartContainer: boolean;
};

export type ElementIndexPayload = {
  screen: {
    screenId: string;
    name: string;
    nodeHash: string;
    rootNodeId: string;
    canvas: { width: number; height: number; relativeX?: number; relativeY?: number };
  };
  nodes: ElementIndexNode[];
};
