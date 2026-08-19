"use client";

// Presents Figma flows and asset sets while keeping single-screen drill-down available.
import { useEffect, useMemo, useState } from "react";
import { handoffApiBase, handoffApiRequest } from "./handoff-api";
import type { DesignGroupMember, DesignGroupRow } from "./handoff-types";

type GroupCatalogProps = {
  groups: DesignGroupRow[];
  members: DesignGroupMember[];
  selectedFileKey: string;
  selectedPageId: string | null;
  query: string;
  readyOnly: boolean;
  catalogFilter: "all" | "screen" | "component";
  selectedGroupId: string | null;
  onSelectGroup: (groupId: string | null) => void;
  onOpenScreen: (screenId: string) => void;
  onNotice: (message: string) => void;
  onReload: () => Promise<void>;
};

function kindLabel(kind: DesignGroupRow["kind"]) {
  return { flow: "UI 流程", "asset-set": "图标套件", "component-set": "组件套件", collection: "设计集合" }[kind];
}

function sourceLabel(source: DesignGroupRow["source"]) {
  return { section: "Figma Section", prototype: "Prototype", spatial: "画布识别", manual: "人工整理" }[source];
}

type CanvasLane = {
  key: string;
  name: string;
  order: number;
  members: DesignGroupMember[];
};

// A visual theme name is not a stable row identity: large Figma Sections can
// contain many separate light or dark rows. Keep the captured lane order as the
// identity so rows never collapse merely because their display names match.
function canvasLanes(members: DesignGroupMember[]): CanvasLane[] {
  const lanes = new Map<number, CanvasLane>();
  for (const member of members) {
    const lane = lanes.get(member.lane_order) ?? {
      key: `${member.lane_order}:${member.lane_key}`,
      name: member.lane_name,
      order: member.lane_order,
      members: [],
    };
    lane.members.push(member);
    lanes.set(member.lane_order, lane);
  }
  return [...lanes.values()]
    .sort((left, right) => left.order - right.order)
    .map((lane) => ({
      ...lane,
      members: lane.members.sort((left, right) =>
        (Number(left.canvas_x) - Number(right.canvas_x)) || left.step_index - right.step_index || left.sort_order - right.sort_order),
    }));
}

function canvasLaneTitle(lane: CanvasLane, lanes: CanvasLane[]) {
  const repeatedName = lanes.filter((candidate) => candidate.name === lane.name).length > 1;
  return repeatedName ? `${lane.name} · 画布第 ${lane.order + 1} 行` : lane.name;
}

export function GroupCatalog(props: GroupCatalogProps) {
  const [busyAction, setBusyAction] = useState("");
  const [editMode, setEditMode] = useState(false);
  const [syncSelectMode, setSyncSelectMode] = useState(false);
  const [lowConfidenceOnly, setLowConfidenceOnly] = useState(false);
  const [selectedGroupIds, setSelectedGroupIds] = useState<Set<string>>(new Set());
  const [selectedScreenIds, setSelectedScreenIds] = useState<Set<string>>(new Set());
  const selectedGroup = props.groups.find((group) => group.group_id === props.selectedGroupId) ?? null;
  const selectedMembers = selectedGroup
    ? props.members.filter((member) => member.group_id === selectedGroup.group_id)
    : [];
  const selectedCanvasLanes = canvasLanes(selectedMembers);
  const [draftName, setDraftName] = useState("");
  const [draftKind, setDraftKind] = useState<DesignGroupRow["kind"]>("flow");
  const [memberDrafts, setMemberDrafts] = useState<Record<string, { laneName: string; stepIndex: number }>>({});

  useEffect(() => {
    if (!selectedGroup) return;
    setDraftName(selectedGroup.name);
    setDraftKind(selectedGroup.kind);
    setSelectedScreenIds(new Set());
    setMemberDrafts(Object.fromEntries(selectedMembers.map((member) => [member.screen_id, {
      laneName: member.lane_name,
      stepIndex: member.step_index,
    }])));
  }, [props.selectedGroupId]); // eslint-disable-line react-hooks/exhaustive-deps

  const filteredGroups = useMemo(() => {
    const normalizedQuery = props.query.trim().toLocaleLowerCase();
    return props.groups.filter((group) => {
      if (props.selectedFileKey !== "all" && group.file_key !== props.selectedFileKey) return false;
      if (props.selectedPageId && group.page_id !== props.selectedPageId) return false;
      if (props.readyOnly && Number(group.ready_count) === 0) return false;
      if (lowConfidenceOnly && Number(group.confidence) >= 0.7) return false;
      if (props.catalogFilter === "component" && group.kind !== "component-set") return false;
      if (props.catalogFilter === "screen" && group.kind === "component-set") return false;
      if (!normalizedQuery) return true;
      const memberNames = props.members.filter((member) => member.group_id === group.group_id).map((member) => member.name);
      return [group.name, group.original_name ?? "", kindLabel(group.kind), ...memberNames]
        .some((value) => value.toLocaleLowerCase().includes(normalizedQuery));
    });
  }, [lowConfidenceOnly, props.catalogFilter, props.groups, props.members, props.query, props.readyOnly, props.selectedFileKey, props.selectedPageId]);

  async function runAction(action: string, operation: () => Promise<void>) {
    setBusyAction(action);
    try { await operation(); } catch (error) {
      props.onNotice(error instanceof Error ? error.message : "操作失败");
    } finally { setBusyAction(""); }
  }

  async function copyGroup(group: DesignGroupRow) {
    await runAction(`copy:${group.group_id}`, async () => {
      const payload = await handoffApiRequest<{ copyText: string }>(`/api/groups/${encodeURIComponent(group.group_id)}/copy-bundle`, { method: "POST" });
      await navigator.clipboard.writeText(payload.copyText);
      props.onNotice(`已复制「${group.name}」整套流程的 Codex 指令`);
    });
  }

  async function mergeSelectedGroups() {
    await runAction("merge", async () => {
      const payload = await handoffApiRequest<{ group: DesignGroupRow }>("/api/groups/merge", {
        method: "POST",
        body: JSON.stringify({ groupIds: [...selectedGroupIds] }),
      });
      setSelectedGroupIds(new Set());
      props.onSelectGroup(payload.group.group_id);
      await props.onReload();
      props.onNotice("设计组已合并，后续同步会保留人工分组");
    });
  }

  async function syncGroups(groupIds: string[]) {
    await runAction("sync-groups", async () => {
      await handoffApiRequest("/api/sync/groups", {
        method: "POST",
        body: JSON.stringify({ groupIds }),
      });
      setSelectedGroupIds(new Set());
      setSyncSelectMode(false);
      props.onNotice(`已将 ${groupIds.length} 个设计组加入本地采集队列`);
      await props.onReload();
    });
  }

  async function saveGroup() {
    if (!selectedGroup) return;
    await runAction("save-group", async () => {
      await handoffApiRequest(`/api/groups/${encodeURIComponent(selectedGroup.group_id)}`, {
        method: "PATCH",
        body: JSON.stringify({ name: draftName, kind: draftKind }),
      });
      await handoffApiRequest(`/api/groups/${encodeURIComponent(selectedGroup.group_id)}/members`, {
        method: "PATCH",
        body: JSON.stringify({ members: Object.entries(memberDrafts).map(([screenId, draft]) => ({ screenId, ...draft })) }),
      });
      await props.onReload();
      props.onNotice("设计组名称、类型和步骤已保存");
    });
  }

  async function splitSelectedScreens() {
    if (!selectedGroup) return;
    await runAction("split", async () => {
      await handoffApiRequest("/api/groups/split", {
        method: "POST",
        body: JSON.stringify({ groupId: selectedGroup.group_id, screenIds: [...selectedScreenIds] }),
      });
      setSelectedScreenIds(new Set());
      props.onSelectGroup(null);
      await props.onReload();
      props.onNotice("所选 UI 已拆成新的设计组");
    });
  }

  return (
    <>
      <div className="group-controls">
        <button className={editMode ? "active" : ""} onClick={() => setEditMode((value) => !value)}>{editMode ? "完成整理" : "整理分组"}</button>
        <button className={syncSelectMode ? "active" : ""} onClick={() => { setSyncSelectMode((value) => !value); setSelectedGroupIds(new Set()); }}>{syncSelectMode ? "取消批量同步" : "选择分组同步"}</button>
        <button className={lowConfidenceOnly ? "active" : ""} onClick={() => setLowConfidenceOnly((value) => !value)}>低置信度</button>
        {editMode && selectedGroupIds.size >= 2 && <button className="merge-action" onClick={mergeSelectedGroups} disabled={busyAction === "merge"}>合并 {selectedGroupIds.size} 组</button>}
        {syncSelectMode && selectedGroupIds.size > 0 && <button className="merge-action" onClick={() => syncGroups([...selectedGroupIds])} disabled={busyAction === "sync-groups"}>同步所选 {selectedGroupIds.size} 组</button>}
      </div>
      {filteredGroups.length === 0 ? (
        <div className="empty-state"><span>00</span><h3>暂无匹配的设计组</h3><p>可以切换到平铺视图查看单张 UI，或取消筛选。</p></div>
      ) : (
        <div className="group-grid">
          {filteredGroups.map((group) => {
            const groupMembers = props.members.filter((member) => member.group_id === group.group_id);
            const lanes = canvasLanes(groupMembers);
            return (
              <article className={`group-card ${selectedGroupIds.has(group.group_id) ? "selected" : ""}`} key={group.group_id}>
                {(editMode || syncSelectMode) && <label className="group-select"><input type="checkbox" checked={selectedGroupIds.has(group.group_id)} onChange={() => setSelectedGroupIds((current) => {
                  const next = new Set(current);
                  if (next.has(group.group_id)) next.delete(group.group_id); else next.add(group.group_id);
                  return next;
                })} /><span>选择</span></label>}
                <button className="group-contact-sheet" onClick={() => props.onSelectGroup(group.group_id)} aria-label={`查看设计组 ${group.name}`}>
                  <img
                    className="group-thumbnail"
                    src={`${handoffApiBase()}/api/groups/${encodeURIComponent(group.group_id)}/thumbnail?v=${encodeURIComponent(`${group.group_hash}-v2`)}`}
                    loading="lazy"
                    decoding="async"
                    alt={`${group.name} 流程缩略图`}
                  />
                </button>
                <div className="group-card-body">
                  <div className="group-heading"><div><p>{kindLabel(group.kind)}</p><h3>{group.name}</h3></div><span>{group.member_count}</span></div>
                  <div className="group-tags"><span>{sourceLabel(group.source)}</span><span>{lanes.length} 个画布行</span><span className={Number(group.confidence) < 0.7 ? "low" : ""}>{Math.round(Number(group.confidence) * 100)}%</span></div>
                  <div className="group-card-actions"><button onClick={() => copyGroup(group)} disabled={busyAction === `copy:${group.group_id}`}>{busyAction === `copy:${group.group_id}` ? "生成中…" : "复制整套给 Codex"}</button><a href={`${handoffApiBase()}/api/groups/${encodeURIComponent(group.group_id)}/screens.zip`}>批量下载页面图</a><button onClick={() => syncGroups([group.group_id])} disabled={busyAction === "sync-groups"}>同步此组</button><button onClick={() => props.onSelectGroup(group.group_id)}>查看流程</button></div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {selectedGroup && (
        <div className="group-detail-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && props.onSelectGroup(null)}>
          <section className="group-detail" aria-label={`${selectedGroup.name} 设计组详情`}>
            <header><div><p className="eyebrow">{kindLabel(selectedGroup.kind)} · {sourceLabel(selectedGroup.source)}</p><h2>{selectedGroup.name}</h2><p>{selectedGroup.member_count} 个 UI · {selectedCanvasLanes.length} 个 Figma 画布行</p></div><button onClick={() => props.onSelectGroup(null)} aria-label="关闭设计组详情">×</button></header>
            {editMode && <div className="group-editor"><label>名称<input value={draftName} onChange={(event) => setDraftName(event.target.value)} /></label><label>类型<select value={draftKind} onChange={(event) => setDraftKind(event.target.value as DesignGroupRow["kind"])}><option value="flow">UI 流程</option><option value="asset-set">图标套件</option><option value="component-set">组件套件</option><option value="collection">设计集合</option></select></label><button onClick={saveGroup} disabled={busyAction === "save-group"}>保存整理</button>{selectedScreenIds.size > 0 && selectedScreenIds.size < selectedMembers.length && <button onClick={splitSelectedScreens} disabled={busyAction === "split"}>拆分所选 {selectedScreenIds.size} 项</button>}</div>}
            <div className="flow-lanes">
              {selectedCanvasLanes.map((lane) => (
                <section className="flow-lane" key={lane.key}><h3>{canvasLaneTitle(lane, selectedCanvasLanes)}</h3><div className="flow-strip">
                  {lane.members.map((member) => (
                    <article className="flow-step" key={member.screen_id}>
                      {editMode && <input className="member-check" type="checkbox" checked={selectedScreenIds.has(member.screen_id)} onChange={() => setSelectedScreenIds((current) => { const next = new Set(current); if (next.has(member.screen_id)) next.delete(member.screen_id); else next.add(member.screen_id); return next; })} />}
                      <button onClick={() => props.onOpenScreen(member.screen_id)}><span>{member.step_index + 1}</span><img src={`${handoffApiBase()}/api/screens/${encodeURIComponent(member.screen_id)}/preview?v=${encodeURIComponent(member.node_hash)}`} loading="lazy" decoding="async" alt={`${member.name} 预览`} /></button><p>{member.name}</p>
                      {editMode && <div className="member-order"><input value={memberDrafts[member.screen_id]?.laneName ?? member.lane_name} onChange={(event) => setMemberDrafts((current) => ({ ...current, [member.screen_id]: { laneName: event.target.value, stepIndex: current[member.screen_id]?.stepIndex ?? member.step_index } }))} aria-label={`${member.name} Variant 行`} /><input type="number" min="1" value={(memberDrafts[member.screen_id]?.stepIndex ?? member.step_index) + 1} onChange={(event) => setMemberDrafts((current) => ({ ...current, [member.screen_id]: { laneName: current[member.screen_id]?.laneName ?? member.lane_name, stepIndex: Math.max(0, Number(event.target.value) - 1) } }))} aria-label={`${member.name} 步骤`} /></div>}
                    </article>
                  ))}
                </div></section>
              ))}
            </div>
            <footer><a className="secondary-action group-screens-download" href={`${handoffApiBase()}/api/groups/${encodeURIComponent(selectedGroup.group_id)}/screens.zip`}>批量下载页面图</a><button className="secondary-action" onClick={() => syncGroups([selectedGroup.group_id])} disabled={busyAction === "sync-groups"}>同步此流程</button><button className="primary-action" onClick={() => copyGroup(selectedGroup)}>复制整套流程给 Codex</button></footer>
          </section>
        </div>
      )}
    </>
  );
}
