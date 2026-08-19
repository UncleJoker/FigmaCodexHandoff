"use client";

// Renders the read-only handoff workspace and triggers only bounded local service actions.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ElementInspector } from "./ElementInspector";
import { CaptureQueuePanel } from "./CaptureQueuePanel";
import { GroupCatalog } from "./GroupCatalog";
import { handoffApiBase as apiBase, handoffApiRequest as apiRequest } from "./handoff-api";
import type { CaptureJob, CaptureWorker, DesignGroupMember, DesignGroupRow, FigmaLinkLocation, FigmaLinkResolution } from "./handoff-types";

type FileRow = {
  file_key: string;
  name: string;
  kind: "screen" | "component";
  project_id: string;
  project_name: string;
  status: string;
  last_modified: string | null;
  last_sync_at: string | null;
  error_message: string | null;
  screen_count: number;
};

type ScreenDiff = {
  available: boolean;
  currentVersion: string;
  previousVersion?: string;
  summary?: { added: number; removed: number; changed: number };
};

type ScreenRow = {
  screen_id: string;
  node_hash: string;
  file_key: string;
  file_name: string;
  project_name: string;
  page_id: string;
  page_name: string;
  section_path: string;
  node_id: string;
  name: string;
  kind: "screen" | "component";
  dev_status: string | null;
  width: number | null;
  height: number | null;
  updated_at: string;
  ai_status: string | null;
  ai_source: string | null;
  ai_error: string | null;
};

type PageRow = {
  file_key: string;
  page_id: string;
  name: string;
  sort_order: number;
  status: string;
  last_seen_at: string;
  screen_count: number;
};

type Health = {
  ok: boolean;
  configured: boolean;
  syncRunning: boolean;
  mcp: { available: boolean; hasDesignContext: boolean; error?: string };
};

type SyncStatus = {
  running: boolean;
  cutoffDate?: string;
  filteredFiles?: number;
  overrideFiles?: number;
  latestRun: {
    status: string;
    started_at: string;
    completed_at: string | null;
    discovered_files: number;
    changed_files: number;
    changed_screens: number;
    processed_screens: number;
    total_screens: number;
    progress_message: string | null;
    error_message: string | null;
  } | null;
  counts: { activeFiles: number; screens: number; aiContexts: number };
};

type CatalogVersion = { token: string };

function formatTime(value?: string | null) {
  if (!value) return "尚未同步";
  return new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date(value));
}

function sectionLabel(screen: ScreenRow) {
  try {
    const sections = JSON.parse(screen.section_path) as string[];
    return sections.length ? sections.join(" / ") : screen.page_name;
  } catch {
    return screen.page_name;
  }
}

function isBrowsableFile(file: FileRow) {
  return file.status === "active" || (file.status === "out_of_range" && Number(file.screen_count) > 0);
}

function containsFigmaLink(value: string) {
  return /https?:\/\/(?:www\.)?figma\.com\/(?:design|file|proto)\//i.test(value);
}

function writeBrowserLocation(location: Partial<FigmaLinkLocation>, mode: "push" | "replace" = "push") {
  const url = new URL(window.location.href);
  for (const key of ["file", "page", "group", "screen", "element"]) url.searchParams.delete(key);
  if (location.fileKey && location.fileKey !== "all") url.searchParams.set("file", location.fileKey);
  if (location.pageId) url.searchParams.set("page", location.pageId);
  if (location.groupId) url.searchParams.set("group", location.groupId);
  if (location.screenId) url.searchParams.set("screen", location.screenId);
  if (location.elementNodeId) url.searchParams.set("element", location.elementNodeId);
  const method = mode === "replace" ? "replaceState" : "pushState";
  if (url.toString() !== window.location.href) window.history[method]({}, "", url);
}

export function HandoffDashboard() {
  const [files, setFiles] = useState<FileRow[]>([]);
  const [pages, setPages] = useState<PageRow[]>([]);
  const [screens, setScreens] = useState<ScreenRow[]>([]);
  const [groups, setGroups] = useState<DesignGroupRow[]>([]);
  const [groupMembers, setGroupMembers] = useState<DesignGroupMember[]>([]);
  const [health, setHealth] = useState<Health | null>(null);
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null);
  const [selectedFileKey, setSelectedFileKey] = useState("all");
  const [selectedPageId, setSelectedPageId] = useState<string | null>(null);
  const [expandedFileKeys, setExpandedFileKeys] = useState<Set<string>>(new Set());
  const [selectedScreen, setSelectedScreen] = useState<ScreenRow | null>(null);
  const [isElementInspectorOpen, setIsElementInspectorOpen] = useState(false);
  const [initialElementNodeId, setInitialElementNodeId] = useState<string | null>(null);
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"groups" | "flat">("groups");
  const [query, setQuery] = useState("");
  const [readyOnly, setReadyOnly] = useState(false);
  const [catalogFilter, setCatalogFilter] = useState<"all" | "screen" | "component">("all");
  const [selectedDiff, setSelectedDiff] = useState<ScreenDiff | null>(null);
  const [busyAction, setBusyAction] = useState("");
  const [notice, setNotice] = useState("");
  const [loadError, setLoadError] = useState("");
  const [captureJobs, setCaptureJobs] = useState<CaptureJob[]>([]);
  const [captureWorkers, setCaptureWorkers] = useState<CaptureWorker[]>([]);
  const [isCaptureQueueOpen, setIsCaptureQueueOpen] = useState(false);
  const [isLinkCaptureOpen, setIsLinkCaptureOpen] = useState(false);
  const [captureUrl, setCaptureUrl] = useState("");
  const [captureProjectName, setCaptureProjectName] = useState("");
  const [unresolvedLink, setUnresolvedLink] = useState("");
  const [pendingLinkInput, setPendingLinkInput] = useState<string | null>(null);
  const [hasLoadedData, setHasLoadedData] = useState(false);
  const [hasInitializedBrowserScope, setHasInitializedBrowserScope] = useState(false);
  const [isCatalogLoading, setIsCatalogLoading] = useState(false);
  const catalogVersionToken = useRef("");
  const catalogRequestId = useRef(0);
  const hasRestoredBrowserLocation = useRef(false);

  const activeCaptureJob = captureJobs.find((job) => {
    if (!["queued", "waiting_file", "claimed", "running"].includes(job.status)) return false;
    return selectedFileKey === "all" || job.file_key === selectedFileKey;
  });
  const blockedCaptureJob = captureJobs.find((job) => ["waiting_permission", "blocked_external"].includes(job.recovery_state ?? ""));
  const syncProgressText = activeCaptureJob
    ? activeCaptureJob.status === "waiting_file"
      ? `${activeCaptureJob.file_name}：等待在 Figma Desktop 打开文件`
      : ["queued", "claimed"].includes(activeCaptureJob.status)
        ? `${activeCaptureJob.file_name}：本地采集已排队`
        : `${activeCaptureJob.file_name}：本轮已检查 ${activeCaptureJob.attempt_processed_targets ?? activeCaptureJob.processed_targets}/${activeCaptureJob.total_targets || "?"} 个 UI，实际更新 ${activeCaptureJob.changed_targets} 个`
    : syncStatus?.running
      ? (syncStatus.latestRun?.progress_message ?? "正在检查 Figma 文件变化")
      : syncStatus?.latestRun?.status === "failed"
        ? `上次同步中断：${syncStatus.latestRun.error_message ?? "请稍后重试"}`
        : `最近同步 ${formatTime(syncStatus?.latestRun?.completed_at)}`;

  const loadData = useCallback(async () => {
    const requestId = ++catalogRequestId.current;
    setIsCatalogLoading(true);
    const scope = new URLSearchParams();
    if (selectedFileKey !== "all") scope.set("fileKey", selectedFileKey);
    if (selectedPageId) scope.set("pageId", selectedPageId);
    const scopeQuery = scope.size ? `?${scope.toString()}` : "";
    try {
      const [healthPayload, filesPayload, statusPayload, groupsPayload, capturePayload, versionPayload] = await Promise.all([
        apiRequest<Health>("/api/health"),
        apiRequest<{ files: FileRow[]; pages: PageRow[]; screens: ScreenRow[] }>(`/api/files${scopeQuery}`),
        apiRequest<SyncStatus>("/api/sync/status"),
        apiRequest<{ groups: DesignGroupRow[]; members: DesignGroupMember[] }>(`/api/groups${scopeQuery}`),
        apiRequest<{ jobs: CaptureJob[]; workers: CaptureWorker[] }>("/api/capture/jobs?limit=30"),
        apiRequest<CatalogVersion>("/api/catalog/version"),
      ]);
      if (requestId !== catalogRequestId.current) return;
      setHealth(healthPayload);
      setFiles(filesPayload.files);
      setPages(filesPayload.pages ?? []);
      setScreens(filesPayload.screens);
      setGroups(groupsPayload.groups ?? []);
      setGroupMembers(groupsPayload.members ?? []);
      setCaptureJobs(capturePayload.jobs ?? []);
      setCaptureWorkers(capturePayload.workers ?? []);
      catalogVersionToken.current = versionPayload.token;
      const activeFileKeys = filesPayload.files.filter(isBrowsableFile).map((file) => file.file_key);
      if (activeFileKeys.length === 1) {
        setExpandedFileKeys((current) => current.has(activeFileKeys[0]) ? current : new Set([...current, activeFileKeys[0]]));
      }
      setSyncStatus(statusPayload);
      setHasLoadedData(true);
      setLoadError("");
    } catch (error) {
      if (requestId !== catalogRequestId.current) return;
      setLoadError(error instanceof Error ? error.message : "无法连接本地服务");
    } finally {
      if (requestId === catalogRequestId.current) setIsCatalogLoading(false);
    }
  }, [selectedFileKey, selectedPageId]);

  const loadRuntimeStatus = useCallback(async () => {
    try {
      const [healthPayload, statusPayload] = await Promise.all([
        apiRequest<Health>("/api/health"),
        apiRequest<SyncStatus>("/api/sync/status"),
      ]);
      setHealth(healthPayload);
      setSyncStatus(statusPayload);
    } catch {
      // The scoped catalog request owns the visible connection error.
    }
  }, []);

  const refreshChangedCatalog = useCallback(async () => {
    try {
      const versionPayload = await apiRequest<CatalogVersion>("/api/catalog/version");
      if (catalogVersionToken.current && versionPayload.token !== catalogVersionToken.current) await loadData();
    } catch {
      // A temporary version-check failure must not clear the last successful catalog.
    }
  }, [loadData]);

  const loadCaptureStatus = useCallback(async () => {
    try {
      const capturePayload = await apiRequest<{ jobs: CaptureJob[]; workers: CaptureWorker[] }>("/api/capture/jobs?limit=30");
      setCaptureJobs(capturePayload.jobs ?? []);
      setCaptureWorkers(capturePayload.workers ?? []);
    } catch {
      // The main data poll owns the visible connection error; queue polling stays lightweight and silent.
    }
  }, []);

  useEffect(() => {
    const parameters = new URL(window.location.href).searchParams;
    const fileKey = parameters.get("file");
    if (fileKey) {
      setSelectedFileKey(fileKey);
      setSelectedPageId(parameters.get("page"));
      setSelectedGroupId(parameters.get("group"));
      setExpandedFileKeys((current) => new Set([...current, fileKey]));
    }
    setHasInitializedBrowserScope(true);
  }, []);

  useEffect(() => {
    if (!hasInitializedBrowserScope) return;
    void loadData();
  }, [hasInitializedBrowserScope, loadData]);

  useEffect(() => {
    if (!hasInitializedBrowserScope) return;
    const timer = window.setInterval(() => {
      void loadRuntimeStatus();
      void refreshChangedCatalog();
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [hasInitializedBrowserScope, loadRuntimeStatus, refreshChangedCatalog]);

  useEffect(() => {
    const timer = window.setInterval(loadCaptureStatus, 2_000);
    return () => window.clearInterval(timer);
  }, [loadCaptureStatus]);

  useEffect(() => {
    if (!selectedScreen) return;
    apiRequest<ScreenDiff>(`/api/screens/${encodeURIComponent(selectedScreen.screen_id)}/diff`)
      .then(setSelectedDiff)
      .catch(() => setSelectedDiff(null));
  }, [selectedScreen]);

  function showScreenDetails(screen: ScreenRow, elementNodeId: string | null = null, historyMode: "push" | "replace" = "push") {
    setPendingLinkInput(null);
    setSelectedDiff(null);
    setSelectedScreen(screen);
    setInitialElementNodeId(elementNodeId);
    setIsElementInspectorOpen(Boolean(elementNodeId));
    writeBrowserLocation({
      fileKey: screen.file_key,
      pageId: screen.page_id,
      groupId: groups.find((group) => groupMembers.some((member) => member.group_id === group.group_id && member.screen_id === screen.screen_id))?.group_id ?? null,
      screenId: screen.screen_id,
      elementNodeId,
    }, historyMode);
  }

  function showScreenById(screenId: string) {
    const screen = screens.find((candidate) => candidate.screen_id === screenId);
    if (screen) showScreenDetails(screen);
  }

  function closeScreenDetails() {
    setIsElementInspectorOpen(false);
    setSelectedScreen(null);
    setInitialElementNodeId(null);
    setSelectedDiff(null);
    writeBrowserLocation({ fileKey: selectedFileKey, pageId: selectedPageId, groupId: selectedGroupId });
  }

  function applyLinkLocation(location: FigmaLinkLocation, historyMode: "push" | "replace" = "push") {
    setQuery("");
    setReadyOnly(false);
    setCatalogFilter("all");
    setSelectedFileKey(location.fileKey);
    setSelectedPageId(location.pageId);
    setSelectedGroupId(location.groupId);
    setExpandedFileKeys((current) => new Set([...current, location.fileKey]));
    const screen = location.screenId ? screens.find((candidate) => candidate.screen_id === location.screenId) : null;
    if (screen) {
      setSelectedDiff(null);
      setSelectedScreen(screen);
      setInitialElementNodeId(location.elementNodeId);
      setIsElementInspectorOpen(location.kind === "element" && Boolean(location.elementNodeId));
    } else {
      setSelectedScreen(null);
      setInitialElementNodeId(null);
      setIsElementInspectorOpen(false);
    }
    writeBrowserLocation(location, historyMode);
  }

  async function resolveAndNavigateFigmaLink(input: string) {
    const resolution = await apiRequest<FigmaLinkResolution>("/api/figma-links/resolve", {
      method: "POST",
      body: JSON.stringify({ input }),
    });
    if (resolution.location && ["located", "file-only"].includes(resolution.status)) {
      applyLinkLocation(resolution.location);
      setUnresolvedLink("");
      setNotice(resolution.status === "file-only" ? "已定位到本地 Figma 文件" : "已定位到链接对应的本地设计位置");
      return;
    }
    setUnresolvedLink(input);
    setNotice(resolution.status === "missing-file" ? "该 Figma 文件尚未采集" : "文件已存在，但该节点尚未采集");
  }

  useEffect(() => {
    if (!hasLoadedData || hasRestoredBrowserLocation.current) return;
    hasRestoredBrowserLocation.current = true;
    const parameters = new URL(window.location.href).searchParams;
    const fileKey = parameters.get("file");
    if (fileKey) {
      const screenId = parameters.get("screen");
      const elementNodeId = parameters.get("element");
      window.setTimeout(() => applyLinkLocation({
          kind: elementNodeId ? "element" : screenId ? "screen" : parameters.get("group") ? "group" : parameters.get("page") ? "page" : "file",
          fileKey,
          pageId: parameters.get("page"),
          groupId: parameters.get("group"),
          screenId,
          elementNodeId,
        }, "replace"), 0);
    }
  }, [hasLoadedData]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    function restoreHistoryLocation() {
      const parameters = new URL(window.location.href).searchParams;
      const fileKey = parameters.get("file");
      if (!fileKey) {
        setSelectedFileKey("all");
        setSelectedPageId(null);
        setSelectedGroupId(null);
        setSelectedScreen(null);
        setIsElementInspectorOpen(false);
        return;
      }
      const screenId = parameters.get("screen");
      const elementNodeId = parameters.get("element");
      applyLinkLocation({
        kind: elementNodeId ? "element" : screenId ? "screen" : parameters.get("group") ? "group" : parameters.get("page") ? "page" : "file",
        fileKey,
        pageId: parameters.get("page"),
        groupId: parameters.get("group"),
        screenId,
        elementNodeId,
      }, "replace");
    }
    window.addEventListener("popstate", restoreHistoryLocation);
    return () => window.removeEventListener("popstate", restoreHistoryLocation);
  });

  useEffect(() => {
    if (!pendingLinkInput) return;
    let cancelled = false;
    const resolvePendingLocation = async () => {
      try {
        const resolution = await apiRequest<FigmaLinkResolution>("/api/figma-links/resolve", {
          method: "POST",
          body: JSON.stringify({ input: pendingLinkInput }),
        });
        if (!cancelled && resolution.status === "located" && resolution.location) {
          applyLinkLocation(resolution.location, "replace");
          setPendingLinkInput(null);
          setNotice("链接范围已更新，并已跳转到对应位置");
        }
      } catch {
        // The durable capture queue remains the visible source of failures while this browser waits.
      }
    };
    resolvePendingLocation();
    const timer = window.setInterval(resolvePendingLocation, 2_000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [pendingLinkInput, screens]); // eslint-disable-line react-hooks/exhaustive-deps

  const projects = useMemo(() => {
    const grouped = new Map<string, FileRow[]>();
    files.filter(isBrowsableFile).forEach((file) => {
      grouped.set(file.project_name, [...(grouped.get(file.project_name) ?? []), file]);
    });
    return [...grouped.entries()];
  }, [files]);

  const selectedPage = useMemo(
    () => pages.find((page) => page.file_key === selectedFileKey && page.page_id === selectedPageId) ?? null,
    [pages, selectedFileKey, selectedPageId],
  );
  const selectedFile = useMemo(
    () => files.find((file) => file.file_key === selectedFileKey) ?? null,
    [files, selectedFileKey],
  );
  const selectedFileUsesLatestVersions = selectedFile?.file_key === "od5IehwMtZHplG6OIosb0l" || selectedFile?.name === "笔记";

  const selectedFilePages = useMemo(
    () => pages.filter((page) => page.file_key === selectedFileKey && page.status === "active")
      .sort((left, right) => left.sort_order - right.sort_order || left.name.localeCompare(right.name, "zh-CN")),
    [pages, selectedFileKey],
  );

  const filteredScreens = useMemo(() => {
    const normalizedQuery = query.trim().toLocaleLowerCase();
    return screens.filter((screen) => {
      if (selectedFileKey !== "all" && screen.file_key !== selectedFileKey) return false;
      if (selectedPageId && screen.page_id !== selectedPageId) return false;
      if (catalogFilter !== "all" && screen.kind !== catalogFilter) return false;
      if (readyOnly && !String(screen.dev_status ?? "").toUpperCase().includes("READY")) return false;
      if (!normalizedQuery) return true;
      return [screen.name, screen.file_name, screen.page_name, screen.project_name, sectionLabel(screen)]
        .some((value) => value.toLocaleLowerCase().includes(normalizedQuery));
    });
  }, [catalogFilter, query, readyOnly, screens, selectedFileKey, selectedPageId]);

  function selectAllScreens() {
    setPendingLinkInput(null);
    setUnresolvedLink("");
    setSelectedFileKey("all");
    setSelectedPageId(null);
    setSelectedGroupId(null);
    writeBrowserLocation({ fileKey: "all" });
  }

  function selectFile(fileKey: string) {
    setPendingLinkInput(null);
    setUnresolvedLink("");
    setSelectedFileKey(fileKey);
    setSelectedPageId(null);
    setSelectedGroupId(null);
    setExpandedFileKeys((current) => new Set([...current, fileKey]));
    writeBrowserLocation({ fileKey });
  }

  function selectPage(fileKey: string, pageId: string) {
    setPendingLinkInput(null);
    setUnresolvedLink("");
    setSelectedFileKey(fileKey);
    setSelectedPageId(pageId);
    setSelectedGroupId(null);
    setExpandedFileKeys((current) => new Set([...current, fileKey]));
    writeBrowserLocation({ fileKey, pageId });
  }

  function toggleFileExpansion(fileKey: string) {
    setExpandedFileKeys((current) => {
      const next = new Set(current);
      if (next.has(fileKey)) next.delete(fileKey);
      else next.add(fileKey);
      return next;
    });
  }

  async function runAction(actionName: string, operation: () => Promise<void>) {
    setBusyAction(actionName);
    setNotice("");
    try {
      await operation();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "操作失败");
    } finally {
      setBusyAction("");
    }
  }

  async function copyForCodex(screen: ScreenRow) {
    await runAction(`copy:${screen.screen_id}`, async () => {
      const payload = await apiRequest<{ copyText: string; aiContextSource: string }>(
        `/api/screens/${encodeURIComponent(screen.screen_id)}/copy-bundle`,
        { method: "POST" },
      );
      await navigator.clipboard.writeText(payload.copyText);
      setNotice(`已复制「${screen.name}」的 Codex 指令；上下文来源：${payload.aiContextSource}`);
      await loadData();
    });
  }

  async function copyElementSelection(screen: ScreenRow, nodeIds: string[], screenNodeHash: string) {
    const payload = await apiRequest<{ copyText: string }>(
      `/api/screens/${encodeURIComponent(screen.screen_id)}/element-bundle`,
      { method: "POST", body: JSON.stringify({ nodeIds, screenNodeHash }) },
    );
    await navigator.clipboard.writeText(payload.copyText);
    setNotice(`已复制「${screen.name}」中 ${nodeIds.length} 个选中节点的 Codex 指令`);
    setIsElementInspectorOpen(false);
  }

  async function syncElementSelection(screen: ScreenRow, nodeIds: string[], screenNodeHash: string) {
    await apiRequest(`/api/screens/${encodeURIComponent(screen.screen_id)}/element-sync`, {
      method: "POST",
      body: JSON.stringify({ nodeIds, screenNodeHash }),
    });
    setNotice(`已将「${screen.name}」中的选中模块加入优先采集队列`);
    setIsElementInspectorOpen(false);
    await loadData();
  }

  async function copyFullJson(screen: ScreenRow) {
    await runAction(`json:${screen.screen_id}`, async () => {
      const payload = await apiRequest<{ context: unknown }>(`/api/screens/${encodeURIComponent(screen.screen_id)}/context`);
      await navigator.clipboard.writeText(JSON.stringify(payload.context, null, 2));
      setNotice(`已复制「${screen.name}」的完整元素 JSON`);
    });
  }

  async function downloadScreenPreview(screen: ScreenRow) {
    setBusyAction(`download:${screen.screen_id}`);
    try {
      const response = await fetch(`${apiBase()}/api/screens/${encodeURIComponent(screen.screen_id)}/preview`);
      if (!response.ok) throw new Error("页面截图尚未采集完成");
      const imageBlob = await response.blob();
      const objectUrl = URL.createObjectURL(imageBlob);
      const safeName = screen.name.normalize("NFKC").split("").filter((character) => character.charCodeAt(0) > 31).join("")
        .replace(/[\\/:*?"<>|]/g, "-").replace(/\s+/g, "-").slice(0, 90) || "figma-screen";
      const downloadLink = document.createElement("a");
      downloadLink.href = objectUrl;
      downloadLink.download = `${safeName}-screen.png`;
      document.body.appendChild(downloadLink);
      downloadLink.click();
      downloadLink.remove();
      URL.revokeObjectURL(objectUrl);
      setNotice(`已下载「${screen.name}」的页面整体截图`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "页面截图下载失败");
    } finally {
      setBusyAction("");
    }
  }

  async function refreshMcp(screen: ScreenRow) {
    await runAction(`mcp:${screen.screen_id}`, async () => {
      const payload = await apiRequest<{ aiContext: { source: string } }>(
        `/api/screens/${encodeURIComponent(screen.screen_id)}/context/refresh`,
        { method: "POST" },
      );
      setNotice(`AI 上下文已刷新：${payload.aiContext.source}`);
      await loadData();
    });
  }

  async function requestSync() {
    await runAction("sync", async () => {
      await apiRequest("/api/sync", { method: "POST" });
      setNotice("同步任务已开始，页面会自动刷新状态");
      await loadData();
    });
  }

  async function requestPageSync() {
    if (!selectedPage) return;
    await runAction("sync-page", async () => {
      await apiRequest("/api/sync/page", {
        method: "POST",
        body: JSON.stringify({ fileKey: selectedPage.file_key, pageId: selectedPage.page_id }),
      });
      setNotice(`已将 Page「${selectedPage.name}」加入本地采集队列`);
      await loadData();
    });
  }

  async function requestFileSync() {
    if (selectedFileKey === "all") return;
    await runAction("sync-file", async () => {
      await apiRequest("/api/sync/file", {
        method: "POST",
        body: JSON.stringify({ fileKey: selectedFileKey }),
      });
      setNotice(selectedFileUsesLatestVersions
        ? "已将「笔记」版本号最高的 3 个 Page 加入本地采集队列"
        : `已将文件「${selectedFile?.name ?? selectedFileKey}」加入本地采集队列`);
      await loadData();
    });
  }

  async function capturePastedLink() {
    await runAction("capture-link", async () => {
      const submittedLink = captureUrl;
      const payload = await apiRequest<{
        file: FileRow;
        source: FigmaLinkResolution["source"];
        location: FigmaLinkLocation;
        syncScope: string;
        job: CaptureJob;
        reused: boolean;
      }>("/api/capture/from-url", {
        method: "POST",
        body: JSON.stringify({ url: captureUrl, projectName: captureProjectName }),
      });
      applyLinkLocation(payload.location);
      if (payload.source.nodeId && payload.location.kind === "file") setPendingLinkInput(submittedLink);
      setUnresolvedLink("");
      setNotice(payload.reused
        ? `已定位「${payload.file.name}」，相同范围正在采集中，已复用现有任务`
        : `已定位「${payload.file.name}」，正在按 ${payload.syncScope} 范围更新`);
      setCaptureUrl("");
      setCaptureProjectName("");
      setIsLinkCaptureOpen(false);
      await loadData();
    });
  }

  return (
    <main className="handoff-shell">
      <header className="topbar">
        <div className="brand-lockup">
          <div className="brand-mark" aria-hidden="true"><span /><span /><span /><span /></div>
          <div>
            <p className="eyebrow">DESIGN DELIVERY</p>
            <h1>Figma → Codex</h1>
          </div>
        </div>
        <div className="system-state">
          <span className={`status-dot ${health?.ok ? "online" : "offline"}`} />
          <div>
            <strong>{health?.ok ? "交付站在线" : "等待本地服务"}</strong>
            <small>{health?.mcp.available ? "Desktop MCP 已连接" : "REST 降级可用"}</small>
          </div>
        </div>
        <div className="topbar-actions">
          <button className="queue-button" onClick={() => setIsLinkCaptureOpen(true)}>添加 Figma 链接</button>
          <button className="queue-button" onClick={() => setIsCaptureQueueOpen(true)}>
            采集队列 <span>{captureJobs.filter((job) => ["queued", "waiting_file", "claimed", "running"].includes(job.status)).length}</span>
          </button>
          <button className="sync-button" onClick={requestSync} disabled={busyAction === "sync" || !health?.configured}>
            <span className={syncStatus?.running ? "spin" : ""}>↻</span>
            {syncStatus?.running ? "检查中" : "检查更新"}
          </button>
        </div>
      </header>

      {blockedCaptureJob && (
        <button className="capture-blocker-banner" onClick={() => setIsCaptureQueueOpen(true)}>
          <strong>{blockedCaptureJob.recovery_state === "waiting_permission" ? "Figma 权限需要处理" : "Figma 登录需要处理"}</strong>
          <span>{blockedCaptureJob.file_name} · {blockedCaptureJob.blocking_reason ?? blockedCaptureJob.last_recovery_action}</span>
          <b>查看采集队列</b>
        </button>
      )}

      <section className="workspace">
        <aside className="sidebar">
          <nav className="sidebar-scroll" aria-label="Figma 文件目录">
            <div className="sidebar-heading">
              <span>文件空间</span>
              <span className="count-pill">{files.filter(isBrowsableFile).length}</span>
            </div>
            <button className={`nav-item ${selectedFileKey === "all" ? "active" : ""}`} onClick={selectAllScreens}>
              <span className="nav-icon">⌘</span><span>全部 UI</span><b>{screens.length}</b>
            </button>
            {projects.map(([projectName, projectFiles]) => (
              <div className="project-group" key={projectName}>
                <p>{projectName}</p>
                {projectFiles.map((file) => {
                  const filePages = pages.filter((page) => page.file_key === file.file_key && page.status === "active")
                    .sort((left, right) => left.sort_order - right.sort_order || left.name.localeCompare(right.name, "zh-CN"));
                  const isExpanded = expandedFileKeys.has(file.file_key);
                  const isFileSelected = selectedFileKey === file.file_key && !selectedPageId;
                  return (
                    <div className="file-tree-node" key={file.file_key}>
                      <div className="file-tree-row">
                        <button
                          className={`file-toggle ${isExpanded ? "expanded" : ""}`}
                          onClick={() => toggleFileExpansion(file.file_key)}
                          aria-label={`${isExpanded ? "折叠" : "展开"}${file.name} Page`}
                          aria-expanded={isExpanded}
                        >›</button>
                        <button className={`nav-item file-nav-item ${isFileSelected ? "active" : ""}`} onClick={() => selectFile(file.file_key)}>
                          <span className="nav-icon file-icon">F</span><span>{file.name}</span><b>{file.screen_count}</b>
                        </button>
                      </div>
                      {isExpanded && (
                        <div className="page-tree" aria-label={`${file.name} 的 Figma Pages`}>
                          {filePages.map((page) => {
                            const pageGroups = groups.filter((group) => group.file_key === file.file_key && group.page_id === page.page_id);
                            const isPageSelected = selectedFileKey === file.file_key && selectedPageId === page.page_id;
                            return <div className="page-tree-node" key={`${page.file_key}:${page.page_id}`}>
                              <button className={`page-nav-item ${isPageSelected && !selectedGroupId ? "active" : ""}`} onClick={() => selectPage(file.file_key, page.page_id)}>
                                <span className="page-branch" aria-hidden="true">└</span><span>{page.name}</span><b>{page.screen_count}</b>
                              </button>
                              {isPageSelected && viewMode === "groups" && <div className="group-tree">
                                {pageGroups.map((group) => <button key={group.group_id} className={selectedGroupId === group.group_id ? "active" : ""} onClick={() => setSelectedGroupId(group.group_id)}><span>{group.kind === "asset-set" ? "◇" : "↳"}</span><span>{group.name}</span><b>{group.member_count}</b></button>)}
                              </div>}
                            </div>;
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
          </nav>
          <div className="sidebar-footer">
            <div><span>文件</span><strong>{syncStatus?.counts.activeFiles ?? 0}</strong></div>
            <div><span>UI</span><strong>{syncStatus?.counts.screens ?? 0}</strong></div>
            <div><span>AI 上下文</span><strong>{syncStatus?.counts.aiContexts ?? 0}</strong></div>
          </div>
        </aside>

        <section className="content-area">
          <div className="content-header">
            <div>
              <p className="eyebrow">HANDOFF LIBRARY</p>
              <h2>{selectedFileKey === "all"
                ? "所有可交付 UI"
                : [files.find((file) => file.file_key === selectedFileKey)?.name, selectedPage?.name,
                  groups.find((group) => group.group_id === selectedGroupId)?.name].filter(Boolean).join(" / ")}</h2>
              <p>{viewMode === "groups"
                ? `${groups.filter((group) => (selectedFileKey === "all" || group.file_key === selectedFileKey) && (!selectedPageId || group.page_id === selectedPageId)).length} 个设计组`
                : `${filteredScreens.length} 个页面`} · {syncProgressText}</p>
              <p className="cutoff-summary">Figma 拉取范围：{syncStatus?.cutoffDate ?? "2026-01-01"} 之后（本机已有缓存继续显示）
                {(syncStatus?.filteredFiles ?? 0) > 0 ? ` · 已过滤 ${syncStatus?.filteredFiles} 个旧文件` : ""}
                {(syncStatus?.overrideFiles ?? 0) > 0 ? ` · ${syncStatus?.overrideFiles} 个直链例外` : ""}
              </p>
            </div>
            <div className="toolbar">
              <div className="view-mode-filter" aria-label="浏览方式">
                <button className={viewMode === "groups" ? "active" : ""} onClick={() => setViewMode("groups")}>流程视图</button>
                <button className={viewMode === "flat" ? "active" : ""} onClick={() => { setViewMode("flat"); setSelectedGroupId(null); }}>平铺视图</button>
              </div>
              {selectedFileKey !== "all" && <button className="secondary-action page-sync-action" onClick={requestFileSync} disabled={busyAction === "sync-file"}>{busyAction === "sync-file" ? "启动中…" : selectedFileUsesLatestVersions ? "同步最高 3 个版本" : "同步此文件"}</button>}
              {selectedPage && <button className="secondary-action page-sync-action" onClick={requestPageSync} disabled={busyAction === "sync-page"}>{busyAction === "sync-page" ? "启动中…" : "同步此 Page"}</button>}
              {selectedFileKey !== "all" && (
                <label className="mobile-page-filter">
                  <span>Figma Page</span>
                  <select
                    value={selectedPageId ?? "all"}
                    onChange={(event) => event.target.value === "all"
                      ? selectFile(selectedFileKey)
                      : selectPage(selectedFileKey, event.target.value)}
                  >
                    <option value="all">全部 Page</option>
                    {selectedFilePages.map((page) => <option key={page.page_id} value={page.page_id}>{page.name}（{page.screen_count}）</option>)}
                  </select>
                </label>
              )}
              <div className="catalog-filter" aria-label="交付类型筛选">
                {(["all", "screen", "component"] as const).map((value) => (
                  <button key={value} className={catalogFilter === value ? "active" : ""} onClick={() => setCatalogFilter(value)}>
                    {{ all: "全部", screen: "页面", component: "组件" }[value]}
                  </button>
                ))}
              </div>
              <label className="search-field">
                <span>⌕</span>
                <input
                  value={query}
                  onChange={(event) => { setQuery(event.target.value); if (!containsFigmaLink(event.target.value)) setUnresolvedLink(""); }}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" || !containsFigmaLink(query)) return;
                    event.preventDefault();
                    runAction("resolve-link", () => resolveAndNavigateFigmaLink(query));
                  }}
                  placeholder="搜索名称，或粘贴 Figma 链接后回车"
                  aria-label="搜索 UI 或定位 Figma 链接"
                />
              </label>
              <label className="ready-filter">
                <input type="checkbox" checked={readyOnly} onChange={(event) => setReadyOnly(event.target.checked)} />
                <span>Ready for Dev</span>
              </label>
            </div>
          </div>

          {unresolvedLink && (
            <div className="link-search-result">
              <div><strong>本地尚无该链接对应的数据</strong><span>搜索不会自动采集；可以将原链接带入采集队列。</span></div>
              <button onClick={() => { setCaptureUrl(unresolvedLink); setIsLinkCaptureOpen(true); }}>添加并采集</button>
            </div>
          )}

          {(!hasLoadedData || isCatalogLoading) && !loadError ? (
            <div className="empty-state">
              <span>···</span><h3>正在加载设计数据</h3><p>正在读取文件、页面和设计组，请稍候。</p>
            </div>
          ) : loadError ? (
            <div className="empty-state error-state">
              <span>!</span><h3>本地服务尚未就绪</h3><p>{loadError}</p><code>npm run dev:service</code>
            </div>
          ) : !health?.configured ? (
            <div className="empty-state">
              <span>01</span><h3>连接你的 Figma Team</h3><p>在项目目录运行初始化向导。Token 只会存入本机 Keychain。</p><code>npm run setup</code>
            </div>
          ) : viewMode === "groups" ? (
            <GroupCatalog
              groups={groups}
              members={groupMembers}
              selectedFileKey={selectedFileKey}
              selectedPageId={selectedPageId}
              query={query}
              readyOnly={readyOnly}
              catalogFilter={catalogFilter}
              selectedGroupId={selectedGroupId}
              onSelectGroup={setSelectedGroupId}
              onOpenScreen={showScreenById}
              onNotice={setNotice}
              onReload={loadData}
            />
          ) : filteredScreens.length === 0 ? (
            <div className="empty-state">
              <span>00</span>
              <h3>{selectedPage ? "该 Page 暂无可交付 UI" : "等待第一批 UI"}</h3>
              <p>{selectedPage
                ? `已发现 Figma Page「${selectedPage.name}」，其中的顶层 Frame 会在同步完成后逐个出现。`
                : "完成配置后点击“立即同步”，Team 下的 Figma Design 文件会出现在这里。"}</p>
            </div>
          ) : (
            <div className="screen-grid">
              {filteredScreens.map((screen) => (
                <article className="screen-card" key={screen.screen_id}>
                  <button className="preview-button" onClick={() => showScreenDetails(screen)} aria-label={`查看 ${screen.name} 详情`}>
                    <img src={`${apiBase()}/api/screens/${encodeURIComponent(screen.screen_id)}/preview?v=${encodeURIComponent(screen.node_hash)}`} loading="lazy" decoding="async" alt={`${screen.name} Figma 预览`} />
                    <span className="preview-overlay">查看元素详情</span>
                  </button>
                  <div className="card-body">
                    <div className="card-title-row">
                      <div><h3>{screen.name}</h3><p>{screen.page_name} · {sectionLabel(screen)}</p></div>
                      {String(screen.dev_status ?? "").toUpperCase().includes("READY") && <span className="ready-badge">READY</span>}
                      {screen.kind === "component" && <span className="component-badge">COMPONENT</span>}
                    </div>
                    <div className="card-meta">
                      <span>{Math.round(screen.width ?? 0)} × {Math.round(screen.height ?? 0)}</span>
                      <span className={`context-source ${screen.ai_source === "figma-desktop-mcp" ? "mcp" : "rest"}`}>
                        {screen.ai_source === "figma-desktop-mcp" ? "MCP" : "REST"}
                      </span>
                    </div>
                    <div className="card-actions">
                      <button className="primary-action" onClick={() => copyForCodex(screen)} disabled={busyAction === `copy:${screen.screen_id}`}>
                        {busyAction === `copy:${screen.screen_id}` ? "生成中…" : "复制给 Codex"}
                      </button>
                      <button className="icon-action" onClick={() => copyFullJson(screen)} disabled={Boolean(busyAction)} aria-label="复制完整元素 JSON" />
                      <a className="icon-action download" href={`${apiBase()}/api/screens/${encodeURIComponent(screen.screen_id)}/bundle`} aria-label="下载完整 ZIP">↓</a>
                    </div>
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
      </section>

      {notice && <button className="toast" onClick={() => setNotice("")}>{notice}<span>×</span></button>}

      {isLinkCaptureOpen && (
        <div className="link-capture-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && setIsLinkCaptureOpen(false)}>
          <section className="link-capture-dialog" role="dialog" aria-modal="true" aria-label="从 Figma 链接采集文件">
            <header><div><p className="eyebrow">DESKTOP CAPTURE</p><h2>添加 Figma 文件链接</h2></div><button onClick={() => setIsLinkCaptureOpen(false)} aria-label="关闭">×</button></header>
            <p>粘贴 Design、Page、Section、Frame 或子元素链接。已有数据会立即打开并在后台按链接范围更新；新文件才会使用下面指定的站点一级目录。</p>
            <label><span>Figma Design 链接</span><input value={captureUrl} onChange={(event) => setCaptureUrl(event.target.value)} placeholder="https://www.figma.com/design/..." /></label>
            <label><span>站点一级目录（可选）</span><input value={captureProjectName} onChange={(event) => setCaptureProjectName(event.target.value)} placeholder="默认：直接链接采集" /></label>
            <footer><button className="secondary-action" onClick={() => setIsLinkCaptureOpen(false)}>取消</button><button className="primary-action" onClick={capturePastedLink} disabled={!captureUrl.trim() || busyAction === "capture-link"}>{busyAction === "capture-link" ? "正在识别…" : "开始自动采集"}</button></footer>
          </section>
        </div>
      )}

      {isCaptureQueueOpen && <CaptureQueuePanel jobs={captureJobs} workers={captureWorkers} onClose={() => setIsCaptureQueueOpen(false)} onReload={loadData} onNotice={setNotice} />}

      {selectedScreen && (
        <div className="drawer-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) closeScreenDetails();
        }}>
          <dialog open className="detail-drawer" aria-modal="true" aria-label={`${selectedScreen.name} 详情`}>
            <button className="drawer-close" onClick={closeScreenDetails} aria-label="关闭详情">×</button>
            <img className="drawer-preview" src={`${apiBase()}/api/screens/${encodeURIComponent(selectedScreen.screen_id)}/preview?v=${encodeURIComponent(selectedScreen.node_hash)}`} decoding="async" alt={`${selectedScreen.name} 完整预览`} />
            <div className="drawer-content">
              <p className="eyebrow">{selectedScreen.project_name} / {selectedScreen.file_name}</p>
              <h2>{selectedScreen.name}</h2>
              <p>{selectedScreen.page_name} · {sectionLabel(selectedScreen)}</p>
              <dl>
                <div><dt>Node ID</dt><dd>{selectedScreen.node_id}</dd></div>
                <div><dt>画布尺寸</dt><dd>{Math.round(selectedScreen.width ?? 0)} × {Math.round(selectedScreen.height ?? 0)}</dd></div>
                <div><dt>AI 上下文</dt><dd>{selectedScreen.ai_source ?? "尚未生成"}</dd></div>
                <div><dt>更新时间</dt><dd>{formatTime(selectedScreen.updated_at)}</dd></div>
                <div><dt>交付类型</dt><dd>{selectedScreen.kind === "component" ? "组件" : "页面"}</dd></div>
              </dl>
              <section className="diff-summary">
                <p className="eyebrow">SNAPSHOT DIFF</p>
                {selectedDiff?.available && selectedDiff.summary ? (
                  <div>
                    <span><b>+{selectedDiff.summary.added}</b> 新增</span>
                    <span><b>~{selectedDiff.summary.changed}</b> 变化</span>
                    <span><b>−{selectedDiff.summary.removed}</b> 移除</span>
                  </div>
                ) : <p>当前是首个可用快照，暂无上一版本。</p>}
              </section>
              {selectedScreen.ai_error && <p className="warning-copy">MCP 暂不可用：{selectedScreen.ai_error}</p>}
              <div className="drawer-actions">
                <button className="primary-action element-inspector-action" onClick={() => setIsElementInspectorOpen(true)}>选择页面模块</button>
                <button className="primary-action" onClick={() => copyForCodex(selectedScreen)}>复制给 Codex</button>
                <button className="secondary-action" onClick={() => downloadScreenPreview(selectedScreen)} disabled={busyAction === `download:${selectedScreen.screen_id}`}>{busyAction === `download:${selectedScreen.screen_id}` ? "正在下载…" : "下载页面整体截图"}</button>
                <button className="secondary-action" onClick={() => refreshMcp(selectedScreen)} disabled={busyAction === `mcp:${selectedScreen.screen_id}`}>刷新 MCP 上下文</button>
                <button className="secondary-action" onClick={() => copyFullJson(selectedScreen)}>复制完整 JSON</button>
              </div>
            </div>
          </dialog>
        </div>
      )}

      {selectedScreen && isElementInspectorOpen && (
        <ElementInspector
          key={`${selectedScreen.screen_id}:${initialElementNodeId ?? "root"}`}
          screenId={selectedScreen.screen_id}
          screenName={selectedScreen.name}
          initialNodeId={initialElementNodeId}
          onClose={() => setIsElementInspectorOpen(false)}
          onCopy={(nodeIds, screenNodeHash) => copyElementSelection(selectedScreen, nodeIds, screenNodeHash)}
          onSync={(nodeIds, screenNodeHash) => syncElementSelection(selectedScreen, nodeIds, screenNodeHash)}
        />
      )}
    </main>
  );
}
