"use client";

// Provides temporary screenshot hit-testing and node selection for component-level handoff bundles.
import { useEffect, useMemo, useState } from "react";
import type { MouseEvent } from "react";
import { handoffApiBase, handoffApiRequest } from "./handoff-api";
import type { ElementIndexNode, ElementIndexPayload } from "./handoff-types";

type ElementInspectorProps = {
  screenId: string;
  screenName: string;
  initialNodeId?: string | null;
  onClose: () => void;
  onCopy: (nodeIds: string[], screenNodeHash: string) => Promise<void>;
  onSync: (nodeIds: string[], screenNodeHash: string) => Promise<void>;
};

type SelectionMode = "smart" | "precise";

function nodeContainsPoint(node: ElementIndexNode, x: number, y: number, horizontalPadding = 0, verticalPadding = horizontalPadding) {
  const box = node.bounds;
  return Boolean(
    box
    && x >= box.relativeX - horizontalPadding
    && y >= box.relativeY - verticalPadding
    && x <= box.relativeX + box.width + horizontalPadding
    && y <= box.relativeY + box.height + verticalPadding,
  );
}

function percent(value: number, total: number) {
  return `${(value / Math.max(1, total)) * 100}%`;
}

export function ElementInspector({ screenId, screenName, initialNodeId, onClose, onCopy, onSync }: ElementInspectorProps) {
  const [payload, setPayload] = useState<ElementIndexPayload | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const [showAllNodes, setShowAllNodes] = useState(false);
  const [selectionMode, setSelectionMode] = useState<SelectionMode>("smart");
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [hitCandidates, setHitCandidates] = useState<ElementIndexNode[]>([]);
  const [zoom, setZoom] = useState(1);
  const [loadingError, setLoadingError] = useState("");
  const [isCopying, setIsCopying] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [actionError, setActionError] = useState("");

  useEffect(() => {
    let isCancelled = false;
    handoffApiRequest<ElementIndexPayload>(`/api/screens/${encodeURIComponent(screenId)}/elements`)
      .then((value) => {
        if (isCancelled) return;
        setPayload(value);
        if (initialNodeId && value.nodes.some((node) => node.nodeId === initialNodeId)) {
          setSelectedIds(new Set([initialNodeId]));
          setHoveredNodeId(initialNodeId);
          setShowAllNodes(true);
          setQuery(initialNodeId);
        }
      })
      .catch((error) => { if (!isCancelled) setLoadingError(error instanceof Error ? error.message : "元素加载失败"); });
    return () => { isCancelled = true; };
  }, [initialNodeId, screenId]);

  const nodesById = useMemo(() => new Map((payload?.nodes ?? []).map((node) => [node.nodeId, node])), [payload]);
  const selectedNodes = useMemo(() => [...selectedIds].map((nodeId) => nodesById.get(nodeId)).filter(Boolean) as ElementIndexNode[], [nodesById, selectedIds]);
  const hoveredNode = hoveredNodeId ? nodesById.get(hoveredNodeId) : undefined;
  const selectedBreadcrumb = useMemo(() => {
    if (selectedNodes.length !== 1) return [];
    const result: ElementIndexNode[] = [];
    let current: ElementIndexNode | undefined = selectedNodes[0];
    while (current) {
      result.unshift(current);
      current = current.parentId ? nodesById.get(current.parentId) : undefined;
    }
    return result;
  }, [nodesById, selectedNodes]);

  const visibleTreeNodes = useMemo(() => {
    const normalizedQuery = query.trim().toLocaleLowerCase();
    return (payload?.nodes ?? []).filter((node) => {
      if (!node.visible && !showAllNodes) return false;
      if (normalizedQuery) return `${node.name} ${node.type}`.toLocaleLowerCase().includes(normalizedQuery);
      return showAllNodes || node.isSmartContainer || node.nodeId === payload?.screen.rootNodeId;
    }).slice(0, 1200);
  }, [payload, query, showAllNodes]);

  function updateSelection(nodeId: string, additive: boolean) {
    setSelectedIds((current) => {
      if (!additive) return new Set([nodeId]);
      const next = new Set(current);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  }

  function selectableAncestorChain(node: ElementIndexNode) {
    const ancestors: ElementIndexNode[] = [];
    let current: ElementIndexNode | undefined = node;
    while (current && current.nodeId !== payload?.screen.rootNodeId) {
      ancestors.push(current);
      current = current.parentId ? nodesById.get(current.parentId) : undefined;
    }
    return ancestors;
  }

  function isPageSizedContainer(node: ElementIndexNode) {
    if (!payload || !node.bounds) return false;
    const canvasArea = Math.max(1, payload.screen.canvas.width * payload.screen.canvas.height);
    const nodeAreaRatio = (node.bounds.width * node.bounds.height) / canvasArea;
    const coversMostWidth = node.bounds.width / Math.max(1, payload.screen.canvas.width) >= .9;
    const coversMostHeight = node.bounds.height / Math.max(1, payload.screen.canvas.height) >= .72;
    return nodeAreaRatio >= .68 || (coversMostWidth && coversMostHeight);
  }

  function smartCandidates(rawCandidates: ElementIndexNode[]) {
    const primaryChain = rawCandidates[0] ? selectableAncestorChain(rawCandidates[0]) : [];
    const localContainers = primaryChain.filter((node) => node.isSmartContainer && !isPageSizedContainer(node));
    const componentContainer = localContainers.find((node) => ["INSTANCE", "COMPONENT", "COMPONENT_SET"].includes(node.type));
    const preferredNode = componentContainer ?? localContainers[0] ?? primaryChain[0];
    const orderedCandidates = [
      preferredNode,
      ...localContainers,
      primaryChain[0],
      ...primaryChain,
      ...rawCandidates.slice(1, 8),
    ].filter(Boolean) as ElementIndexNode[];
    const seenNodeIds = new Set<string>();
    return orderedCandidates.filter((node) => {
      if (seenNodeIds.has(node.nodeId)) return false;
      seenNodeIds.add(node.nodeId);
      return true;
    }).slice(0, 16);
  }

  function candidatesAtPointer(event: MouseEvent<HTMLButtonElement>) {
    if (!payload) return;
    const rectangle = event.currentTarget.getBoundingClientRect();
    const canvasX = ((event.clientX - rectangle.left) / rectangle.width) * payload.screen.canvas.width;
    const canvasY = ((event.clientY - rectangle.top) / rectangle.height) * payload.screen.canvas.height;
    // Keep the hit area stable in display pixels so tiny vectors remain selectable at every zoom level.
    const horizontalPadding = (10 / Math.max(1, rectangle.width)) * payload.screen.canvas.width;
    const verticalPadding = (10 / Math.max(1, rectangle.height)) * payload.screen.canvas.height;
    const rawCandidates = payload.nodes
      .filter((node) => (
        node.visible
        && node.nodeId !== payload.screen.rootNodeId
        && nodeContainsPoint(node, canvasX, canvasY, horizontalPadding, verticalPadding)
      ))
      .sort((left, right) => {
        if (right.depth !== left.depth) return right.depth - left.depth;
        const leftExact = nodeContainsPoint(left, canvasX, canvasY) ? 1 : 0;
        const rightExact = nodeContainsPoint(right, canvasX, canvasY) ? 1 : 0;
        return rightExact - leftExact || right.order - left.order;
      });

    if (selectionMode === "precise") return rawCandidates.slice(0, 16);
    return smartCandidates(rawCandidates);
  }

  function previewFromCanvas(event: MouseEvent<HTMLButtonElement>) {
    setHoveredNodeId(candidatesAtPointer(event)?.[0]?.nodeId ?? null);
  }

  function selectFromCanvas(event: MouseEvent<HTMLButtonElement>) {
    const candidates = candidatesAtPointer(event) ?? [];
    setHitCandidates(candidates);
    const preferredNode = candidates[0];
    if (preferredNode) updateSelection(preferredNode.nodeId, event.shiftKey);
  }

  async function copySelection() {
    if (!payload || selectedIds.size === 0) return;
    setIsCopying(true);
    setActionError("");
    try {
      await onCopy([...selectedIds], payload.screen.nodeHash);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "组件包生成失败");
    } finally {
      setIsCopying(false);
    }
  }

  async function syncSelection() {
    if (!payload || selectedIds.size === 0) return;
    setIsSyncing(true);
    setActionError("");
    try {
      await onSync([...selectedIds], payload.screen.nodeHash);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "模块同步启动失败");
    } finally {
      setIsSyncing(false);
    }
  }

  const canvas = payload?.screen.canvas;
  return (
    <div className="element-inspector-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className="element-inspector" aria-label={`${screenName} 页面元素检查器`}>
        <header>
          <div><p className="eyebrow">ELEMENT INSPECTOR · 本地数据</p><h2>{screenName}</h2><p>打开和点选直接读取已采集元素，不等待 Figma；悬停可预览，按住 Shift 可组合多个元素。</p></div>
          <div className="element-inspector-tools">
            <button onClick={() => setZoom((value) => Math.max(.55, value - .15))} aria-label="缩小页面">−</button>
            <span>{Math.round(zoom * 100)}%</span>
            <button onClick={() => setZoom((value) => Math.min(2.5, value + .15))} aria-label="放大页面">＋</button>
            <button className="inspector-close" onClick={onClose} aria-label="关闭元素检查器">×</button>
          </div>
        </header>

        {loadingError ? <div className="inspector-loading"><strong>元素加载失败</strong><p>{loadingError}</p></div> : !payload || !canvas ? (
          <div className="inspector-loading"><span className="spinner" /><p>正在读取页面元素…</p></div>
        ) : (
          <div className="element-inspector-body">
            <div className="element-canvas-viewport">
              <button
                className="element-canvas-stage"
                style={{ width: `${Math.max(340, 680 * zoom)}px`, aspectRatio: `${canvas.width} / ${canvas.height}` }}
                onClick={selectFromCanvas}
                onMouseMove={previewFromCanvas}
                onMouseLeave={() => setHoveredNodeId(null)}
                aria-label="点击页面选择模块"
              >
                <img src={`${handoffApiBase()}/api/screens/${encodeURIComponent(screenId)}/preview`} alt={`${screenName} 页面预览`} />
                {hoveredNode?.bounds && !selectedIds.has(hoveredNode.nodeId) && (
                  <span
                    className="element-hover-box"
                    style={{
                      left: percent(hoveredNode.bounds.relativeX, canvas.width),
                      top: percent(hoveredNode.bounds.relativeY, canvas.height),
                      width: percent(hoveredNode.bounds.width, canvas.width),
                      height: percent(hoveredNode.bounds.height, canvas.height),
                    }}
                  ><b>{hoveredNode.name}</b></span>
                )}
                {selectedNodes.map((node) => node.bounds && (
                  <span
                    className="element-selection-box"
                    key={node.nodeId}
                    style={{
                      left: percent(node.bounds.relativeX, canvas.width),
                      top: percent(node.bounds.relativeY, canvas.height),
                      width: percent(node.bounds.width, canvas.width),
                      height: percent(node.bounds.height, canvas.height),
                    }}
                  ><b>{node.name}</b></span>
                ))}
              </button>
            </div>

            <aside className="element-tree-panel">
              <div className="element-tree-scroll-region">
                <div className="element-selection-mode" aria-label="图层选择模式">
                  <button className={selectionMode === "smart" ? "selected" : ""} onClick={() => setSelectionMode("smart")}>智能模块</button>
                  <button className={selectionMode === "precise" ? "selected" : ""} onClick={() => setSelectionMode("precise")}>精确图层</button>
                  <span>{selectionMode === "smart" ? "优先局部 Component / Instance，并自动跳过整页容器" : "直接命中最深文字、图标或矢量"}</span>
                </div>
                <div className="element-tree-search">
                  <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索图层、组件或 Node ID" aria-label="搜索页面元素" />
                  <label><input type="checkbox" checked={showAllNodes} onChange={(event) => setShowAllNodes(event.target.checked)} />全部元素</label>
                </div>
                {selectedBreadcrumb.length > 0 && <nav className="element-breadcrumb" aria-label="选中元素层级">
                  {selectedBreadcrumb.map((node) => <button key={node.nodeId} onClick={() => updateSelection(node.nodeId, false)}>{node.name}</button>)}
                </nav>}
                {hitCandidates.length > 0 && <section className="element-hit-stack">
                  <header><b>此处图层</b><span>{hitCandidates.length} 个候选</span></header>
                  <div>
                    {hitCandidates.map((node, index) => (
                      <button
                        className={selectedIds.has(node.nodeId) ? "selected" : ""}
                        key={node.nodeId}
                        onClick={(event) => updateSelection(node.nodeId, event.shiftKey)}
                        onMouseEnter={() => setHoveredNodeId(node.nodeId)}
                        onMouseLeave={() => setHoveredNodeId(null)}
                        title={`${node.name} · ${node.type} · ${node.nodeId}`}
                      >
                        <span>{index + 1}</span><b>{node.name}</b><em>{node.type} · {Math.round(node.bounds?.width ?? 0)}×{Math.round(node.bounds?.height ?? 0)}</em>
                      </button>
                    ))}
                  </div>
                </section>}
                <div className="element-tree-list">
                  {visibleTreeNodes.map((node) => (
                    <button
                      className={selectedIds.has(node.nodeId) ? "selected" : ""}
                      key={node.nodeId}
                      style={{ paddingLeft: `${12 + Math.min(node.depth, 10) * 13}px` }}
                      onClick={(event) => updateSelection(node.nodeId, event.shiftKey)}
                      onMouseEnter={() => setHoveredNodeId(node.nodeId)}
                      onMouseLeave={() => setHoveredNodeId(null)}
                      title={`${node.name} · ${node.type} · ${node.nodeId}`}
                    >
                      <span>{node.hasChildren ? "▾" : "·"}</span><b>{node.name}</b><em>{node.type}</em>
                    </button>
                  ))}
                </div>
              </div>
              <div className="element-selection-summary">
                <p>{selectedIds.size ? `已选择 ${selectedIds.size} 个节点` : "请在页面或元素树中选择模块"}</p>
                {selectedNodes.slice(0, 4).map((node) => <span key={node.nodeId}>{node.name} · {Math.round(node.bounds?.width ?? 0)}×{Math.round(node.bounds?.height ?? 0)}</span>)}
                {actionError && <strong className="element-action-error">{actionError}</strong>}
                <div className="element-selection-actions">
                  <button className="secondary-action" onClick={syncSelection} disabled={!selectedIds.size || isSyncing || isCopying}>{isSyncing ? "正在加入后台队列…" : "后台补采选中模块"}</button>
                  <button className="primary-action" onClick={copySelection} disabled={!selectedIds.size || isCopying || isSyncing}>{isCopying ? "正在本地生成组件包…" : "复制选中模块给 Codex"}</button>
                </div>
              </div>
            </aside>
          </div>
        )}
      </section>
    </div>
  );
}
