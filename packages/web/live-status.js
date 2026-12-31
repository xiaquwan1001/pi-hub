// 活跃工作区的细粒度状态增量（additive SSE：session_live / live_sessions）。
//
// 为什么要单独一层：抽屉原来只在 loadSessions() 整表重拉后才知道哪个工作区有 live 会话；
// SSE 只连当前会话，status/settled 也不改抽屉。这里把「收到增量 → 改本地状态 → 只 patch 受影响的
// 行/组头」收成纯状态层 + 轻 DOM 层，整表重拉退为兜底（未知工作区 / 老服务端）。
//
// 口径（与协议 docs/PROTOCOL.md 同源）：
// - `live_sessions` = 全量快照（快照里没有的 live 行必须置 false）；
// - `session_live`  = 按 id 的 delta（重复到达幂等，不漂）；
// - 组头绿点一律**从组内行数据 + live 快照 recompute**，不做增量计数（丢帧/重复帧不漂）。
import { state as sharedState } from "./state.js";
import { normalizeWorkspacePath } from "./workspaces.js";
import { sessionIndicator, newestUnreadIdsByWorkspace, sessionBadgeText, liveLivenessOf } from "./model-status.js";
import { formatTime, groupIndicator, workspaceGroupTabIndicator } from "./drawer.js";
import { t } from "./i18n.js";

/** 进行中的状态集合（与 model-status.js / 安卓 statusBadge 同表）。 */
export const LIVE_BUSY_STATES = ["starting", "running", "thinking", "compacting"];

function isBusy(status) {
  return LIVE_BUSY_STATES.includes(String(status ?? "").trim().toLowerCase());
}

/** 把一帧 live 行规整成客户端内部形状（坏帧返回 null，不抛）。 */
export function normalizeLiveRow(ev) {
  const id = typeof ev?.id === "string" ? ev.id.trim() : "";
  if (!id) return null;
  const live = ev.live !== false;
  const status = live ? (typeof ev.status === "string" ? ev.status : null) : null;
  const isStreaming = live && Boolean(ev.isStreaming);
  const isCompacting = live && Boolean(ev.isCompacting);
  const lastStatus = live
    ? (typeof ev.lastStatus === "string" && ev.lastStatus
      ? ev.lastStatus
      : isStreaming || isCompacting || isBusy(status) ? "running" : "done")
    : "done";
  // 判活细粒度状态（dispatch-r12 U4）：正在干活 ⇒ active（陈旧 parked 不得盖过）；
  // 反之用服务端 `liveness`（只认三态合法值），旧服务端只有 `parked` 布尔时按它兼容派生。
  const busy = live && (isStreaming || isCompacting || isBusy(status));
  const rawLiveness = typeof ev.liveness === "string" ? ev.liveness.trim().toLowerCase() : "";
  const explicitLiveness = rawLiveness === "active" || rawLiveness === "parked" || rawLiveness === "inactive" ? rawLiveness : null;
  const liveness = !live ? null : busy ? "active" : explicitLiveness ?? (ev.parked === true ? "parked" : "inactive");
  return {
    id,
    cwd: typeof ev.cwd === "string" ? ev.cwd : "",
    name: typeof ev.name === "string" ? ev.name : null,
    live,
    status,
    lastStatus,
    isStreaming,
    isCompacting,
    parked: live && liveness === "parked",
    liveness,
    // 会话级不活跃标记（只增量字段；未提供时 null = 不改行上的旧值）
    inactive: typeof ev.inactive === "boolean" ? ev.inactive : null,
    updatedAt: typeof ev.updatedAt === "string" ? ev.updatedAt : typeof ev.lastActivity === "string" ? ev.lastActivity : null,
  };
}

function knownPathsOf(st) {
  const known = new Set();
  for (const w of st.workspaces ?? []) {
    const p = normalizeWorkspacePath(w?.path);
    if (p) known.add(p);
  }
  for (const s of st.sessions ?? []) {
    const p = normalizeWorkspacePath(s?.cwd);
    if (p) known.add(p);
  }
  return known;
}

function patchRowLive(row, norm) {
  // 行时间戳（updatedAt）的接受条件要在覆盖状态字段之前取旧态：
  // 只接受「真实轮次推进」的帧 —— 本轮在跑（running / streaming / compacting）或从非 done 收口到 done；
  // 其余（idle/done 的同态帧，比如被只读 RPC response / lease 刷过 lastActivity 的旧服务端或对账帧）
  // 即使帧里 updatedAt 更大也不写回 —— 否则刚点过已读的会话会被推成未读绿点（2026-12-23 回归）。
  // 真正的 settled（running → done）仍然推进 updatedAt，新一轮完成照常点亮绿点。
  const prevLastStatus = row.lastStatus ?? null;
  const wasBusy = prevLastStatus === "running" || row.isStreaming === true || row.isCompacting === true || isBusy(row.status);
  const nextBusy = norm.lastStatus === "running" || norm.isStreaming === true || norm.isCompacting === true || isBusy(norm.status);
  const settledToDone = (prevLastStatus ?? "") !== (norm.lastStatus ?? "") && norm.lastStatus === "done";
  let changed = false;
  const nextLive = norm.live === true;
  if (Boolean(row.live) !== nextLive) {
    row.live = nextLive;
    changed = true;
  }
  const nextStatus = nextLive ? norm.status ?? null : null;
  if ((row.status ?? null) !== nextStatus) {
    row.status = nextStatus;
    changed = true;
  }
  if ((row.lastStatus ?? null) !== norm.lastStatus) {
    row.lastStatus = norm.lastStatus;
    changed = true;
  }
  if (Boolean(row.isStreaming) !== Boolean(norm.isStreaming)) {
    row.isStreaming = Boolean(norm.isStreaming);
    changed = true;
  }
  if (Boolean(row.isCompacting) !== Boolean(norm.isCompacting)) {
    row.isCompacting = Boolean(norm.isCompacting);
    changed = true;
  }
  if (Boolean(row.parked) !== Boolean(norm.parked)) {
    row.parked = Boolean(norm.parked);
    changed = true;
  }
  if (typeof norm.inactive === "boolean" && Boolean(row.inactive) !== norm.inactive) {
    row.inactive = norm.inactive;
    changed = true;
  }
  const nextLiveness = nextLive ? norm.liveness ?? liveLivenessOf(row) : null;
  if ((row.liveness ?? null) !== nextLiveness) {
    row.liveness = nextLiveness;
    changed = true;
  }
  // 完成轮次的时间戳要传回抽屉行：绿色正式汇报标记（newestUnreadIdsByWorkspace）按 updatedAt 判读。
  // 只接受真实轮次推进（见函数头）：同态 idle/done 帧不把行推成未读。
  if (norm.updatedAt && String(norm.updatedAt) > String(row.updatedAt ?? "") && (wasBusy || nextBusy || settledToDone)) {
    row.updatedAt = norm.updatedAt;
    changed = true;
  }
  return changed;
}

function patchLiveSessionsDelta(st, norm) {
  const list = Array.isArray(st.liveSessions) ? st.liveSessions.slice() : [];
  const idx = list.findIndex((r) => r?.id === norm.id);
  // 未提供的只增量字段（name/inactive）用 null 占位：合并时不得把旧值盖掉。
  const patch = { ...norm };
  if (patch.name == null) delete patch.name;
  if (patch.inactive == null) delete patch.inactive;
  if (norm.live) {
    if (idx >= 0) list[idx] = { ...list[idx], ...patch, live: true };
    else list.push({ ...patch, live: true });
  } else if (idx >= 0) {
    list.splice(idx, 1);
  }
  st.liveSessions = list;
}

function syncWorkspaceStat(st, path, updatedAt) {
  if (!path) return { changed: false, liveNow: null };
  const liveNow = (st.liveSessions ?? []).filter((r) => normalizeWorkspacePath(r?.cwd) === path).length;
  let changed = false;
  for (const w of st.workspaces ?? []) {
    if (normalizeWorkspacePath(w?.path) !== path) continue;
    if (Number(w.live ?? 0) !== liveNow) {
      w.live = liveNow;
      changed = true;
    }
    if (updatedAt && (!w.lastUsedAt || String(updatedAt) > String(w.lastUsedAt))) {
      w.lastUsedAt = updatedAt;
      changed = true;
    }
  }
  return { changed, liveNow };
}

function applyDelta(st, ev) {
  const result = { changed: false, paths: new Set(), ids: new Set(), unknownPaths: [], liveZeroPaths: [], missingIds: [] };
  const id = typeof ev?.id === "string" ? ev.id.trim() : "";
  if (!id) return result;
  const norm = normalizeLiveRow(ev);
  if (!norm) return result;
  const path = normalizeWorkspacePath(norm.cwd);
  if (path) result.paths.add(path);
  result.ids.add(id);
  patchLiveSessionsDelta(st, norm);
  const row = (st.sessions ?? []).find((r) => r?.id === id);
  if (row) {
    if (patchRowLive(row, norm)) result.changed = true;
  } else if (norm.live) {
    result.changed = true;
    result.missingIds.push(id);
  }
  if (path) {
    const before = (st.workspaces ?? []).find((w) => normalizeWorkspacePath(w?.path) === path);
    const prevLive = before ? Number(before.live ?? 0) : null;
    // 工作区 lastUsedAt 只用行上被接受的内容时间（同态只读帧不推 updatedAt ⇒ 也不推工作区排序）。
    const stat = syncWorkspaceStat(st, path, norm.live ? row?.updatedAt ?? norm.updatedAt : null);
    if (stat.changed) result.changed = true;
    if (prevLive !== null && prevLive > 0 && stat.liveNow === 0) result.liveZeroPaths.push(path);
    if (norm.cwd) {
      const known = knownPathsOf(st);
      if (!known.has(path)) result.unknownPaths.push(path);
    }
  }
  // delta 若让某个工作区 live 数变化，即使没有命中本地行也算有状态变化（驱动收敛刷）
  if (norm.live && !row) result.changed = true;
  return result;
}

/** 应用一帧 `session_live` delta（就地改 st）。返回 {changed, paths, ids, unknownPaths, liveZeroPaths}。 */
export function applyLiveEvent(st, ev) {
  return applyDelta(st, ev);
}

/**
 * 应用一帧 `live_sessions` 全量快照：**替换** live 集合；快照里没有的本地 live 行必须失活。
 * 返回 {changed, paths, ids, unknownPaths:[]}（快照不触发未知路径兜底：live 会话可能来自未加载段）。
 */
export function applyLiveSnapshot(st, sessions) {
  const result = { changed: false, paths: new Set(), ids: new Set(), unknownPaths: [], liveZeroPaths: [] };
  const raw = Array.isArray(sessions) ? sessions : [];
  const next = [];
  const byId = new Map();
  for (const ev of raw) {
    const norm = normalizeLiveRow({ ...ev, live: true });
    if (!norm) continue;
    if (!byId.has(norm.id)) {
      next.push(norm);
      byId.set(norm.id, norm);
    }
  }
  // 前后 live 集合是否真变化（相同快照幂等 ⇒ changed=false，不反复刷 DOM/重算）。
  const prev = Array.isArray(st.liveSessions) ? st.liveSessions : [];
  const sig = (r) =>
    `${r?.id}|${normalizeWorkspacePath(r?.cwd)}|${r?.name ?? ""}|${r?.live ? 1 : 0}|${r?.status ?? ""}|${r?.lastStatus ?? ""}|${r?.isStreaming ? 1 : 0}|${r?.isCompacting ? 1 : 0}|${r?.parked ? 1 : 0}|${r?.liveness ?? ""}|${r?.inactive ?? ""}|${r?.updatedAt ?? ""}`;
  const prevSigs = prev.map(sig).sort().join("\n");
  const nextSigs = next.map(sig).sort().join("\n");
  st.liveSessions = next;
  result.changed = prevSigs !== nextSigs;
  for (const norm of next) {
    result.ids.add(norm.id);
    const path = normalizeWorkspacePath(norm.cwd);
    if (path) result.paths.add(path);
  }
  for (const row of st.sessions ?? []) {
    const norm = byId.get(row.id);
    if (norm) {
      if (patchRowLive(row, norm)) result.changed = true;
    } else if (row.live || row.lastStatus === "running" || isBusy(row.status)) {
      const off = { id: row.id, cwd: row.cwd ?? "", live: false, status: null, lastStatus: "done", isStreaming: false, isCompacting: false, parked: false, liveness: null, updatedAt: null };
      if (patchRowLive(row, off)) result.changed = true;
      const path = normalizeWorkspacePath(row.cwd);
      if (path) result.paths.add(path);
      result.ids.add(row.id);
    }
  }
  // 工作区 live 计数按快照统一 recompute（所有已加载组）
  for (const w of st.workspaces ?? []) {
    const path = normalizeWorkspacePath(w?.path);
    if (!path) continue;
    const liveNow = next.filter((r) => normalizeWorkspacePath(r.cwd) === path).length;
    if (Number(w.live ?? 0) !== liveNow) {
      w.live = liveNow;
      result.changed = true;
      result.paths.add(path);
    }
  }
  for (const norm of next) {
    const path = normalizeWorkspacePath(norm.cwd);
    if (!path) continue;
    const row = (st.sessions ?? []).find((r) => r?.id === norm.id);
    syncWorkspaceStat(st, path, row?.updatedAt ?? norm.updatedAt);
  }
  return result;
}

/**
 * 当前会话自己的 `status`/`settled` 增量（本地 SSE 帧）：同样只 patch 该行 + 所属组头。
 * @param {any} st
 * @param {{id?:string, status?:string|null, streaming?:boolean, compacting?:boolean|null}} ev
 */
export function applyLocalSessionStatus(st, ev) {
  const id = typeof ev?.id === "string" ? ev.id : st.sessionId;
  if (!id) return { changed: false, paths: new Set(), ids: new Set(), unknownPaths: [], liveZeroPaths: [] };
  const busy = isBusy(ev?.status) || ev?.streaming === true || ev?.compacting === true;
  const status = ev?.status ?? (busy ? "running" : "idle");
  const row = (st.sessions ?? []).find((r) => r?.id === id);
  const cwd = row?.cwd ?? st.session?.cwd ?? "";
  // `live` 是「registry 里有这个进程」的语义：status/settled 只改状态，不改 live（进程还活着，
  // 空闲回收/stop 的 live:false 由 session_live 帧负责）。
  const norm = normalizeLiveRow({
    id,
    cwd,
    live: true,
    status,
    lastStatus: busy ? "running" : "done",
    isStreaming: busy,
    isCompacting: Boolean(ev?.compacting),
  });
  const out = { changed: false, paths: new Set(), ids: new Set([id]), unknownPaths: [], liveZeroPaths: [] };
  if (!norm) return out;
  // 本地 status 帧不带 liveness：保留当前值（真正的 liveness 由服务端 session_live/live_sessions 帧给）；
  // 正在干活时强制 active（不因陈旧 parked 显示「待唤醒」）；收敛到 idle 时不再宣称 active。
  const prevLiveness = row?.liveness ?? (st.liveSessions ?? []).find((r) => r?.id === id)?.liveness ?? null;
  norm.liveness = busy ? "active" : prevLiveness === "parked" ? "parked" : "inactive";
  norm.parked = norm.liveness === "parked";
  const path = normalizeWorkspacePath(cwd);
  if (path) out.paths.add(path);
  const prevLive = (st.liveSessions ?? []).find((r) => r?.id === id) ?? null;
  const trackedLive =
    Boolean(prevLive) || row?.live === true || busy;
  if (trackedLive) {
    norm.live = true;
    patchLiveSessionsDelta(st, norm);
  }
  const nextLive = (st.liveSessions ?? []).find((r) => r?.id === id) ?? null;
  if (
    (prevLive?.status ?? null) !== (nextLive?.status ?? null) ||
    (prevLive?.liveness ?? null) !== (nextLive?.liveness ?? null) ||
    Boolean(prevLive?.isStreaming) !== Boolean(nextLive?.isStreaming)
  ) {
    out.changed = true;
  }
  if (row) {
    const patched = patchRowLive(row, { ...norm, live: row.live === true || busy || trackedLive });
    if (patched) out.changed = true;
  }
  if (path) {
    const stat = syncWorkspaceStat(st, path, null);
    if (stat.changed) out.changed = true;
  }
  return out;
}

/** 把组头槽位更新成当前指示器（dispatch-r12 §1.2c：streaming 蓝转圈 / unread 绿点 / 空槽）。 */
function applyGroupIndicator(dot, cwd, rows, st) {
  if (!dot) return;
  const indicator = groupIndicator(
    { cwd, rows },
    { liveSessions: st.liveSessions, sessionId: st.sessionId, streaming: Boolean(st.streaming), readAtMs: st.readAt, currentId: st.sessionId },
  );
  dot.className = "group-live" + (indicator === "streaming" ? " streaming" : indicator === "unread" ? " unread" : "");
  dot.title = indicator === "streaming" ? t("liveStatus.groupActive") : indicator === "unread" ? t("liveStatus.groupUnread") : "";
  dot.setAttribute("aria-label", dot.title || t("liveStatus.groupIdle"));
}

/**
 * 只就地 patch 受影响的抽屉 DOM（不重建列表、不丢滚动/搜索/展开态）：
 * - 组头 `.group-live` 槽位按当前 state recompute（`groupIndicator`，与整表渲染同一判据）；
 * - 受影响会话行的 `.badge`（绿点口径同 `newestUnreadIdsByWorkspace`；会话行无前置状态槽位）。
 */
export function patchDrawerLive(result, st = sharedState) {
  if (typeof document === "undefined") return;
  const list = document.getElementById("session-list");
  if (!list) return;
  const paths = result?.paths instanceof Set ? result.paths : new Set();
  const ids = result?.ids instanceof Set ? result.ids : new Set();
  if (!paths.size && !ids.size) return;
  const ctx = {
    rows: st.sessions,
    liveSessions: st.liveSessions,
    sessionId: st.sessionId,
    streaming: Boolean(st.streaming),
    readAtMs: st.readAt,
    currentId: st.sessionId,
  };
  const tabsHost = document.getElementById("workspace-group-tabs");
  if (tabsHost) {
    for (const btn of tabsHost.querySelectorAll(".group-tab[data-group-tab]")) {
      const indicator = workspaceGroupTabIndicator(st.workspaceGroups, btn.dataset.groupTab, ctx);
      const old = btn.querySelector(".group-tab-dot");
      if (indicator === "none") {
        if (old) old.remove();
        continue;
      }
      const dot = old ?? document.createElement("span");
      dot.className = "group-tab-dot " + (indicator === "unread" ? "unread" : "active");
      dot.setAttribute("role", "img");
      dot.title = t(indicator === "unread" ? "liveStatus.groupUnread" : "liveStatus.groupActive");
      dot.setAttribute("aria-label", dot.title);
      if (!old) btn.append(dot);
    }
  }
  for (const toggle of list.querySelectorAll(".group-toggle[data-cwd]")) {
    const cwd = normalizeWorkspacePath(toggle.dataset.cwd || "");
    if (!paths.has(cwd)) continue;
    const rows = (st.sessions ?? []).filter((r) => normalizeWorkspacePath(r?.cwd) === cwd);
    applyGroupIndicator(toggle.querySelector(".group-live"), cwd, rows, st);
  }
  for (const item of list.querySelectorAll(".session-item[data-id]")) {
    const id = item.dataset.id;
    if (!ids.has(id)) continue;
    const row = (st.sessions ?? []).find((r) => r?.id === id);
    if (!row) continue;
    const marks = sessionIndicator(row, {
      readAtMs: st.readAt?.[row.id] ?? 0,
      isCurrent: row.id === st.sessionId,
    });
    const badge = item.querySelector(".line .badge");
    if (badge) {
      badge.className = "badge" + (row.live ? " live" : row.inactive === true ? " inactive" : "");
      badge.textContent = sessionBadgeText(row, { streaming: marks.streaming, time: formatTime(row.updatedAt) });
    }
  }
  // 未读绿点（整组最新一条已完成未读）与组头指示器：只在受影响组里重算，避免整表重画。
  const togglesByCwd = new Map();
  for (const t of list.querySelectorAll(".group-toggle[data-cwd]")) {
    togglesByCwd.set(normalizeWorkspacePath(t.dataset.cwd || ""), t);
  }
  for (const cwd of paths) {
    const toggle = togglesByCwd.get(cwd);
    if (!toggle) continue;
    const rows = (st.sessions ?? []).filter((r) => normalizeWorkspacePath(r?.cwd) === cwd);
    applyGroupIndicator(toggle.querySelector(".group-live"), cwd, rows, st);
    const unread = newestUnreadIdsByWorkspace([{ rows }], {
      readAtMs: st.readAt,
      currentId: st.sessionId,
    });
    const rowsId = toggle.getAttribute("aria-controls");
    const host = rowsId ? document.getElementById(rowsId) : null;
    if (!host) continue;
    for (const item of host.querySelectorAll(".session-item[data-id]")) {
      const id = item.dataset.id;
      const row = (st.sessions ?? []).find((r) => r?.id === id);
      if (!row) continue;
      const isUnread = unread.has(id);
      item.classList.toggle("unread", isUnread);
    }
  }
}

