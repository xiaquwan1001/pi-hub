// 会话生命周期与切换：加载/刷新列表、已读与血缘、打开会话（历史 + 流 + 刻度的一套口径）。
// 抽屉/面包屑怎么画在 web/drawer.js（这里只做转出，见下方 export）。
import { $, HISTORY_PAGE_SIZE, state, store, STORE_KEYS } from "./state.js";
import { api, connectStream, refreshStats, stopStream, toast } from "./net.js";
import { patchItem, renderMessages } from "./messages.js";
import {
  loadHistoryCache,
  loadMarks,
  progress,
  progressInvalidate,
  renderHistoryMore, resetUsageView,
  saveHistoryCache,
} from "./timeline.js";
import { draftKeyOf } from "./compose.js";
import { t } from "./i18n.js";
// web-fix-r2 P7b：切会话清空折叠态内存表（旧会话的展开态不得带进新会话）。
import { clearFoldMemory } from "./fold-memory.js";
import { endpointPath } from "./protocol-path.js";
import { closeSessionTree, syncTreeAction } from "./session-tree.js";
import {
  defaultModelOptionLabel, FIRST_PAGE_LIMIT, hasOlderSessions, historyPageQuery, historyToItems, lastSessionCursor, mergeNewestPage,
  mergeSessionPages, NEW_BADGE_MS, newRowBadge, normalizeWorkspacePath, olderSessionsQuery,
  oldestEntryId, peekState, pickSessionModel, processFoldLabel, setProcessFolded,
  touchRecentWorkspace, workspaceSortLabel, workspaceSortModeOf, nextWorkspaceSortMode,
  SESSION_DELETED_NOTE, removeSessionRow,
} from "./model.js";
import { applyThinkingLevel, renderSessionModelMeta, resetSessionModelUi, setModelSelectorsExpanded } from "./session-model-meta.js";
import { applySession, linkSessionApply, renderSessionTopbar } from "./session-apply.js";
export { applyThinkingLevel, renderSessionModelMeta, applySession, renderSessionTopbar };
import { groupPageOf, historyTsFloor, setGroupPage } from "./model-view.js";
import { allReadAt, pruneReadAt, reconcileRefreshedSessions } from "./model-status.js";
import { SETTINGS_STORE_KEYS, normalizeUnreadCleanupDays } from "./model-settings.js";
import { drawerSearchState } from "./model-search.js";
import { sessionActionIds } from "./model-actions.js";
import {
  collectMigratedWorkspaces, mergeWorkspaceList, parsePathList, serializeWorkspaceOrder, workspaceIsInactive,
} from "./workspaces.js";
import { refreshRunFoldRow } from "./run-fold.js";
import { closeAttachmentPreview, closeImageViewer } from "./attachments.js";
import { parsePinned } from "./pins.js";
import { parseWorkspaceGroups, resolveGroupTab, serializeWorkspaceGroups, workspaceGroupPaths } from "./workspace-groups.js";
import { applyLiveEvent, applyLiveSnapshot, applyLocalSessionStatus, patchDrawerLive } from "./live-status.js";
import {
  applyWorkspaceSortButton,
  bindDrawerList, invalidateInteractionOrder, rememberRecentSession,
  initialSearchBackfill,
  nextSearchBackfill,
  recordSearchBackfillPage,
  renderDrawer,
  renderSessionCrumbs,
  SEARCH_BACKFILL_DEBOUNCE_MS,
  SEARCH_BACKFILL_PAGE_SIZE,
  setSubText,
} from "./drawer.js";

import {
  cleanupPlaceholderReferences, currentActiveWorkspacePath, cycleWorkspaceSortMode, loadPinnedPrefsImpl, localWorkspaceRows, newSessionCwd,
  loadWorkspaceGroupPrefs, loadWorkspaceInteractionPrefs, loadWorkspaceSortMode, markNewRow, pruneWorkspaceIndexes,
  refreshWorkspaceSortStateForCurrentMode, resyncDrawerLocalState, saveWorkspaceGroups, setActiveWorkspaceGroupTab, syncRecentActivityAfterLive,
} from "./session-prefs.js";
// 偏好/小件实现的转出（actions/dialogs/app 仍从 sessions.js 取同名导出）。
export {
  cleanupPlaceholderReferences, cycleWorkspaceSortMode, loadWorkspaceGroupPrefs, loadWorkspaceInteractionPrefs,
  loadWorkspaceSortMode, markNewRow, saveWorkspaceGroups,
};
// actions.js / dialogs.js / composer.js 仍按老路径从本模块取这三个（跨域不改 import）；
// 真正的实现在 drawer.js，这里只做转出，别在本文件里再写一份。
export { applyWorkspaceSortButton, renderDrawer, renderSessionCrumbs, setSubText };

// ---------- 活跃工作区细粒度增量（additive SSE：session_live / live_sessions） ----------
// 规则：增量只 patch 受影响的行/组头；遇到本地未知的工作区路径 ⇒ 节流退回整表重拉（记为已知未加载，
// TTL 内不重复触发，重拉后仍未知就停）；某组 live 归 0 或长时间（60s）没整表收敛 ⇒ 5s 合并刷一次，
// 让组序/lastUsedAt 按服务端口径（lastUsedAt desc → path asc）收敛（增量期间不主动重排）。
const LIVE_RELIST_MIN_GAP_MS = 1500;
const LIVE_CONVERGE_DELAY_MS = 5000;
const LIVE_PERIODIC_CONVERGE_MS = 60000;
const LIVE_UNKNOWN_PATH_TTL_MS = 60000;
let liveRelistTimer = null;
let lastLiveRelistAt = 0;
const unknownLivePaths = new Map();

function scheduleLiveRelist(delay = 0) {
  if (liveRelistTimer) return;
  const sinceLast = Date.now() - lastLiveRelistAt;
  const wait = Math.max(delay, Math.max(0, LIVE_RELIST_MIN_GAP_MS - sinceLast));
  liveRelistTimer = setTimeout(() => {
    liveRelistTimer = null;
    lastLiveRelistAt = Date.now();
    loadSessions().catch(() => {});
  }, wait);
}
// 快照、增量与本地状态共用去重后的清单；同一会话忙闲切换不重画计数。
function updateLiveRows(reduce, data) { const before = state.liveSessions?.length; const result = reduce(state, data); if (state.liveSessions?.length !== before) renderLiveSlot(); return result; }
/*** 应用一帧 `session_live` delta：增量 patch；未知路径/归零组按上述节流兜底。 */
export function applyLiveFrame(ev) {
  if (!ev || typeof ev !== "object") return;
  const res = updateLiveRows(applyLiveEvent, ev);
  if (res.changed) { patchDrawerLive(res); renderSessionTopbar(); }
  syncRecentActivityAfterLive();
  const now = Date.now();
  for (const path of res.unknownPaths ?? []) {
    const until = unknownLivePaths.get(path) ?? 0;
    if (until > now) continue;
    unknownLivePaths.set(path, now + LIVE_UNKNOWN_PATH_TTL_MS);
    scheduleLiveRelist();
  }
  if ((res.missingIds ?? []).length) scheduleLiveRelist();
  else if ((res.liveZeroPaths ?? []).length) scheduleLiveRelist(LIVE_CONVERGE_DELAY_MS);
  else if (res.changed && lastLiveRelistAt > 0 && now - lastLiveRelistAt > LIVE_PERIODIC_CONVERGE_MS) {
    scheduleLiveRelist(LIVE_CONVERGE_DELAY_MS);
  }
}
/*** 应用一帧 `live_sessions` 全量快照（断线重连对账）：替换 live 集合并把失踪行置 false。 */
export function applyLiveSessionsSnapshot(sessions) {
  const res = updateLiveRows(applyLiveSnapshot, sessions);
  if (res.changed) { patchDrawerLive(res); renderSessionTopbar(); }
  syncRecentActivityAfterLive();
  return res.changed;
}
/*** 活跃工作区 SSE 增量总入口（app.js 的 session_live/live_sessions 分支）：按 type 分发。 */
export function applyLiveStreamFrame(ev) {
  if (!ev || typeof ev !== "object") return;
  if (ev.type === "live_sessions") applyLiveSessionsSnapshot(ev.sessions);
  else if (ev.type === "session_live") applyLiveFrame(ev);
}
/*** 当前会话本地 status/settled 帧：只 patch 该行徽标与所属工作区组头绿点。 */
export function applyLocalLiveStatus(ev) {
  const res = updateLiveRows(applyLocalSessionStatus, ev);
  if (res.changed) patchDrawerLive(res);
  syncRecentActivityAfterLive(); renderSessionTopbar();
}
/**
 * 拉一次 `GET /v1/sessions?live=1` 全量快照并对账组头（dispatch-r13 U4 的无 SSE 兜底路径）。
 * 与 SSE 的 `live_sessions` 帧同一口径（`applyLiveSnapshot` + `patchDrawerLive`），幂等：
 * 相同快照第二次调用 `changed=false` 不碰 DOM。
 */
export async function refreshLiveSnapshot() {
  try {
    const liveData = await api(`${endpointPath("sessions-list")}?live=1`);
    if (!Array.isArray(liveData?.sessions)) return false;
    return applyLiveSessionsSnapshot(liveData.sessions);
  } catch {
    return false;
  }
}

/**
 * 全局事件流不可用（`/v1/events` 404/连接失败）时的 10s 快照轮询兑底：
 * 有当前会话 SSE 时全局帧也会随之到达，但这个兑底只看全局流可用标记（`state.globalStreamUp`）——
 * 全局流活着就让位给实时推送；登录前未建流不轮询；已声明缺 `global-sse`（`globalStreamUnsupported`）由本轮询兜底。
 */
const LIVE_POLL_MS = 10_000;
let livePollTimer = null;
function startLivePolling() {
  if (typeof window === "undefined" || livePollTimer) return;
  livePollTimer = setInterval(() => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    if (state.globalStreamUp) return;
    if (!state.globalStream && !state.stream && !state.globalStreamUnsupported) return;
    refreshLiveSnapshot().catch(() => {});
  }, LIVE_POLL_MS);
  if (typeof livePollTimer?.unref === "function") livePollTimer.unref();
}

/** 立即对账一次 live 快照（可见性回前台 / 窗口聚焦 / 只读打开会话后）：全局流活着也允许的重对账。 */
export function kickLiveSnapshot() {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  if (!state.globalStream && !state.stream && !state.globalStreamUnsupported) return;
  refreshLiveSnapshot().catch(() => {});
}

// 上行回调（打破 import 环）：这些函数住在更上层的模块里，静态 import 会成环，
// 改由 app.js 在 boot() 之前用 link() 注入；模块内的调用写法与普通函数完全一致。
let hideSlash, selectSessionModel, setModelPlaceholder, setStreamingUi, switchDraft, clearAgentBadge, loadThinking, refreshLiveSettings, renderLiveSlot, refreshSubagents, newSessionIn, setNewSessionOpen, closeDrawer, openGroupManageDialog, openAddWorkspacesDialog, resetToEmptyView;

/** 由 app.js 装配：把上层模块的函数注入本模块（boot() 之前一定调用过）。 */
export function link(deps) {
  ({
    hideSlash, selectSessionModel, setModelPlaceholder, setStreamingUi, switchDraft, clearAgentBadge,
    loadThinking, refreshLiveSettings, renderLiveSlot, refreshSubagents, newSessionIn, setNewSessionOpen, closeDrawer, openGroupManageDialog, openAddWorkspacesDialog, resetToEmptyView,
  } = deps);
  linkSessionApply({ setSubText, renderSessionCrumbs, selectSessionModel, setModelPlaceholder });
}

// ---------- markdown（渲染器在 web/markdown.js，node 可直接单测） ----------
// ---------- 会话列表 ----------

/** 固定会话/固定工作区回放（实现搬到 session-prefs.js；本文件保留同名导出入口）。 */
export function loadPinnedPrefs() { return loadPinnedPrefsImpl(); }

/**
 * 会话列表分页（lane A/C）：首屏 `FIRST_PAGE_LIMIT`（40 行，慢网下小响应），服务端回 `{sessions,total,truncated}`；
 * `older=true` 用已载入最后一行的 `updatedAt` 当 `before` 游标，追加更早一页。
 * 服务端 total 是全局数（不受 limit/before 影响），所以「还有更早」由 total 判定，
 * 不用「返回条数 < limit」去猜（那会把最后一页误判成还有）。
 * 工作区汇总（W2）与首屏会话**同一个 Promise.all**：两请求共享服务端 3s 扫描缓存，
 * 增量 < 2 ms（WEB-AUDIT 5-W6）；拉不到就 `.catch(() => null)` 降级，不挡聊天。
 */
let pruneIndexRequested = false;
export async function loadSessions({ older = false, cwd = "", missing, target, refresh = false } = {}) {
  const expanded = state.expandedGroups;
  const pruneIndex = !older && pruneIndexRequested;
  if (pruneIndex) pruneIndexRequested = false;
  const cwdKey = normalizeWorkspacePath(cwd);
  const page = cwdKey ? groupPageOf(state.groupPages, cwdKey) : null;
  if (older && cwdKey && page.loading) return;
  if (older && !cwdKey && state.sessionsLoadingOlder) return;
  if (older && !cwdKey) state.sessionsLoadingOlder = true;
  if (older && cwdKey) state.groupPages = setGroupPage(state.groupPages, cwdKey, { loading: true });
  // 翻页一开始先画一帧「加载中…」（复位与最终重画同在 finally）
  if (older) renderDrawer();
  try {
    let query;
    if (older && cwdKey) {
      // 组内翻页（dispatch-r11 W2）：游标 = 该组已载入最后一行的 updatedAt（三态 cursor 优先），
      // 服务端 `?cwd=` POSIX 归一化精确过滤，`total`/`truncated` 都是该工作区口径。
      const groupRows = state.sessions.filter((row) => normalizeWorkspacePath(row.cwd) === cwdKey);
      const cursor = page.cursor ?? lastSessionCursor(groupRows);
      query = olderSessionsQuery(cursor, missing, { hideEmpty: true, cwd: cwdKey });
    } else if (older) {
      query = olderSessionsQuery(lastSessionCursor(state.sessions), 200, { hideEmpty: true });
    } else {
      // 显式刷新的窗口至少覆盖已载入行数（上限同服务端 1000），让已删会话在对账时能进 incoming 判定。
      const limit = refresh ? Math.min(1000, Math.max(FIRST_PAGE_LIMIT, state.sessions.length)) : FIRST_PAGE_LIMIT;
      query = olderSessionsQuery(null, limit, { hideEmpty: true });
    }
    const [data, workspaceData, liveData] = await Promise.all([
      api(query),
      // 组头会话数必须与列表同一口径（都不含空会话），否则会出现「有 N 个会话」却列不出一行的组
      older ? null : api(`${endpointPath("workspaces")}?limit=2000&hide_empty=1`).catch(() => null),
      api(`${endpointPath("sessions-list")}?live=1`).catch(() => null),
    ]);
    const incoming = data?.sessions ?? [];
    seedReadAt(incoming);
    if (!older) {
      // dispatch-r11 W2：非翻页刷新用 upsert 合并 —— 已载入的更早窗口整块保留，同 id 取新值。
      const serverRows = Array.isArray(workspaceData?.workspaces) ? workspaceData.workspaces : [];
      // 服务端工作区表不可信（请求失败 workspaceData===null，或旧服务端 supported===false）时
      // 不做破坏性索引裁剪/占位判定：只保留下面 refreshWorkspaceSortStateForCurrentMode 的非破坏性状态更新。
      const workspacesTrusted = workspaceData !== null && workspaceData.supported !== false;
      const localRows = workspacesTrusted ? await localWorkspaceRows(serverRows, pruneIndex) : []; const workspaceRows = [...serverRows, ...localRows];
      const activePath = currentActiveWorkspacePath();
      const mergedSessions = mergeSessionPages(state.sessions, incoming, { preferIncoming: true });
      state.sessions = workspacesTrusted ? reconcileRefreshedSessions(mergedSessions, incoming, serverRows, { activePath, complete: data?.truncated !== true }) : mergedSessions;
      if (pruneIndex && workspacesTrusted) pruneWorkspaceIndexes(workspaceRows, state.sessions, true);
      const localPaths = parsePathList(store(SETTINGS_STORE_KEYS.localWorkspaces)), hiddenPaths = parsePathList(store(SETTINGS_STORE_KEYS.hiddenWorkspaces)), groupPaths = workspaceGroupPaths(state.workspaceGroups);
      state.workspaces = mergeWorkspaceList(workspaceRows, localPaths, hiddenPaths, activePath, state.sessions, groupPaths);
      state.migratedWorkspaces = collectMigratedWorkspaces({ serverRows: workspaceRows, localPaths, sessions: state.sessions, activePath, trusted: workspacesTrusted, groupPaths });
      state.sessionTotal = Number.isFinite(Number(data?.total)) ? Number(data.total) : state.sessions.length;
      // dispatch-r11 D4：合并后窗口可能已覆盖 total ⇒ 只有确实还有更早时才保留 truncated
      state.sessionTruncated = hasOlderSessions(state.sessionTotal, state.sessions.length) && data?.truncated === true;
    } else if (cwdKey) {
      const before = state.sessions.length;
      state.sessions = mergeSessionPages(state.sessions, incoming);
      const grew = state.sessions.length > before;
      const loaded = state.sessions.filter((row) => normalizeWorkspacePath(row.cwd) === cwdKey).length;
      const total = Number.isFinite(data?.total) ? data.total : page.total;
      // truncated 是 total > 本页条数，不能据此在末页继续请求。游标无进展也要停。
      state.groupPages = setGroupPage(state.groupPages, cwdKey, {
        cursor: lastSessionCursor(incoming) ?? page.cursor,
        total: grew ? total : loaded,
        truncated: grew && total === null && data?.truncated === true,
      });
      // 修改设置会替换 Map；在途响应仍可入缓存，但不再展开旧预览。
      if (target && expanded === state.expandedGroups) expanded.set(cwdKey, Math.min(target, loaded));
    } else {
      const before = state.sessions.length;
      state.sessions = mergeSessionPages(state.sessions, incoming);
      // 游标卡住（返回的行都已载入）时停掉翻页，避免连点打同一页
      if (state.sessions.length === before) state.sessionTruncated = false;
      const grew = state.sessions.length > before;
      if (grew && typeof data?.truncated === "boolean") state.sessionTruncated = data.truncated;
      if (Number.isFinite(Number(data?.total))) state.sessionTotal = Number(data.total);
    }
    if (Array.isArray(liveData?.sessions)) {
      // U4：快照行补齐 live:true/liveness/lastStatus（`?live=1` 的 snapshot 行没有 `live` 字段），
      // 与 SSE live_sessions 帧共用同一对账口径（也要把快照外的旧 live 行置假）。
      const res = updateLiveRows(applyLiveSnapshot, liveData.sessions);
      if (res.changed && older) patchDrawerLive(res);
    }
    if (!older) { lastLiveRelistAt = Date.now(); if (pruneIndex) refreshWorkspaceSortStateForCurrentMode(); }
    // 非翻页（首屏/刷新）在这里重画；翻页的重画与复位在 finally 里同批做，见下。
    if (!older) renderDrawer();
    if (!older) renderSessionTopbar();
  } finally {
    // dispatch-r11 W1（用户报的「一直加载中」）：
    // drawer.js 按 loading 状态写组尾按钮的 `disabled` 与文案，所以复位必须**先于**重画 ——
    // 放 finally 里 = 成功/失败两条路径都复位并重画（`api()` 抛错时 try 内的重画走不到）。
    if (older) {
      if (cwdKey) state.groupPages = setGroupPage(state.groupPages, cwdKey, { loading: false });
      else state.sessionsLoadingOlder = false;
      renderDrawer();
    }
  }
}

/**
 * POST /v1/workspaces/inactive {path, inactive}（mobile-ux-r1 契约 A）：
 * 标记不活跃（服务端停掉该工作区 live 会话、不删文件）或取消标记；path 先归一化。
 */
export async function postWorkspaceInactive(path, inactive) {
  const normalized = normalizeWorkspacePath(path);
  if (!normalized) throw new Error(t("sessions.missingWorkspace"));
  return api(endpointPath("workspaces-inactive"), { method: "POST", body: { path: normalized, inactive: Boolean(inactive) } });
}

/**
 * POST /v1/sessions/:id/inactive {inactive}（dispatch-r12 U1 / 契约 §1.1）：
 * `inactive:true` = 写入会话级不活跃标记 + 停掉该会话 live 进程（只 stop 不删文件，回收槽位）；
 * `inactive:false` = 删标记（复活；不 spawn，后面按原路径打开）。两边都幂等。
 */
export async function postSessionInactive(id, inactive) {
  if (!id) throw new Error(t("sessions.missingSessionId"));
  return api(endpointPath("session-inactive", { id }), { method: "POST", body: { inactive: Boolean(inactive) } });
}

/**
 * 显式刷新/全量同步（⟳）：语义等价于 F5 重新从服务端同步，但不重载页面。
 * 本地：按 F5 首屏同口径重读偏好/目录索引，并复位分组 tab 过滤（resyncDrawerLocalState）。
 * 服务端：loadSessions() 一次拉会话列表 + 工作区 + live 快照；当前会话开着再刷统计与刻度。
 * 为什么需要手动刷新：网页没有列表轮询，服务端 `session_added` 只为 hub 自己创建的会话广播
 * ⇒ TUI 新建的会话要等下一次拉取才出现（PLAN F6）；`hide_empty=1` 仍隐藏没聊过的空会话（F7）。
 * 刷新是「原地更新」：搜索词与列表滚动位置原样保留（不把用户视野顶回顶部）。
 */
export async function refreshSessionList() {
  const btn = $("btn-refresh");
  if (!btn || btn.disabled) return;
  const search = $("session-search");
  const searchValue = search ? search.value : state.search;
  const list = $("session-list");
  const scrollTop = list ? list.scrollTop : 0;
  // 先同步搜索态再拉列表：否则将来若是程序化改框，会出现「列表按旧词过滤、框显示新词」的一帧
  // （R-REVIEW P2-3）。正常 input 事件下两者已同步，这一步是幂等的。
  if (search) search.value = searchValue;
  state.search = searchValue;
  // search-clear-r1：程序化/刷新同步搜索值时，清空按钮的显隐一并同步（判据只有 searchClearVisible 一份）。
  syncSearchClear();
  btn.disabled = true;
  btn.classList.add("spinning");
  try {
    resyncDrawerLocalState();
    pruneIndexRequested = true;
    await loadSessions({ refresh: true });
    if (state.sessionId) { refreshStats(); loadMarks(state.sessionId).catch(() => {}); }
    toast(t("sessions.refreshed"), 1500);
    // renderDrawer 按 state.search 重建了列表：滚动位置在这里贴回去（镜头被顶到顶部 = 刷新不可用）
    if (list) list.scrollTop = scrollTop;
  } catch (err) {
    toast(t("sessions.refreshFailed", { message: err.message }));
  } finally {
    btn.disabled = false;
    btn.classList.remove("spinning");
  }
}

/** 已读时间戳表：localStorage JSON；坏值/隐私模式一律当空表（不影响聊天）。 */
export function loadReadAt() {
  try {
    const raw = JSON.parse(store(STORE_KEYS.readAt) || "{}");
    const map = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    const days = normalizeUnreadCleanupDays(store(SETTINGS_STORE_KEYS.unreadCleanupDays));
    return pruneReadAt(map, Date.now(), days);
  } catch {
    return {};
  }
}

function saveReadAt() {
  try {
    store(STORE_KEYS.readAt, JSON.stringify(state.readAt));
  } catch {
    // 隐私模式/配额满：已读标记失效只是多点几个未读点，不挡使用
  }
}

/**
 * 标记一条会话为已读（打开会话、或它当前可见时链路有新事件）。
 * 时间戳取 `max(now, 该行 updatedAt, 旧已读时间)`（纯函数 `model-status.js#allReadAt`，与安卓
 * `Api.kt#withAllReadAt` / `markSessionRead` 同口径）：客户端时钟比服务端慢几秒时，只用 `Date.now()`
 * 会让刚读完的行仍然 `updatedAt > readAt` 一直挂绿点。
 */
function markRead(id) {
  if (!id) return;
  const row = (state.sessions ?? []).find((r) => r?.id === id);
  state.readAt = allReadAt(state.readAt, [{ id, updatedAt: row?.updatedAt }], Date.now());
  saveReadAt();
}

/**
 * 一键已读（platform-intent-r1 B-9）：把当前列表所有会话标成本地已读，落盘并重画抽屉。
 * 时间戳判据在纯函数 `model-status.js#allReadAt`（max(now, updatedAt, 旧值)，与安卓 `Api.kt#withAllReadAt` 同口径）。
 */
export function markAllRead() {
  state.readAt = allReadAt(state.readAt, state.sessions, Date.now());
  saveReadAt();
  renderDrawer();
  toast(t("drawer.markAllRead.done"));
}

/** 当前会话是否处于「全部过程已收起」状态。 */
export function processFoldedNow() {
  return Boolean(state.sessionId && state.processFolded[state.sessionId]);
}

/** 落 localStorage + 重算菜单文案 + 按新状态重贴每一条的折叠态。 */
export function applyProcessFolded(folded) {
  state.processFolded = setProcessFolded(state.processFolded, state.sessionId, folded);
  store(STORE_KEYS.processFolded, JSON.stringify(state.processFolded));
  syncProcessFoldLabel();
  // 只重贴 assistant 项（思考块 / 工具卡的 open 由 patchBlock 根据新状态改写）；不重建 DOM，不碰 scrollTop
  for (const item of state.items ?? []) if (item.role === "assistant" && item.refs) patchItem(item);
}

/** 顶栏 ⋯ 那一条「收起/展开全部过程」的文案：纯函数 processFoldLabel 留在 model.js 可单测。 */
export function syncProcessFoldLabel() {
  const btn = $("btn-process-fold");
  if (btn) btn.textContent = processFoldLabel(processFoldedNow());
}

/**
 * 首次载入的会话行当作「已看过」：没有这步的话，第一次打开网页时所有历史会话
 * 都会因为 readAt 缺省（0）而显示未读蓝点 —— 未读只应该表示「载入之后又更新了」。
 */
function seedReadAt(rows) {
  const now = Date.now();
  let changed = false;
  for (const row of rows ?? []) {
    if (!row?.id || state.readAt[row.id]) continue;
    state.readAt[row.id] = now;
    changed = true;
  }
  if (changed) saveReadAt();
}

/** 当前会话还在眼前时收到新内容 ⇒ 持续刷新已读时间戳（后台标签页不算，否则「未读」永远不亮）。 */
let readRefreshTimer = null;

export function noteCurrentRead() {
  if (!state.sessionId || document.visibilityState === "hidden") return;
  markRead(state.sessionId);
  clearTimeout(readRefreshTimer);
  readRefreshTimer = setTimeout(() => renderDrawer(), 400);
}

// ---------- 会话切换 ----------

/**
 * 把 `peekState` 的结论落到界面与链路（peek-mode-r1）：提示行 + SSE 一起定。
 *
 * `follow` 才 `connectStream()`：没活指针时会话连 `/events` 会被服务端 `requireLive()`
 * **spawn 出 pi 并抢 owner**；而 `live`（hub 在跑）与桌面活写者（attach 分支）都是零 spawn。
 * 不 `follow` 就只走 `/history`（本来就不 spawn），顺手停掉上一个会话留下的流。
 * `peek` 为 null（detail 拿不到）也按不连处理：宁可不实时，也不为一个只看一眼的会话拉起 pi。
 */
export function applyPeek(peek) {
  state.peek = peek ?? null;
  const note = $("peek-note");
  // 底部只保留「另一处打开 / 桌面 attach / 归属未知」的提示；「未运行」已改由顶栏副标题承载（不占这一行）。
  const noteText = peek?.live === false && (peek?.viewer?.alive === true || peek?.ownerUnavailable === true) ? (peek.note ?? "") : "";
  if (note) {
    note.textContent = noteText;
    note.hidden = !noteText;
  }
  // 「只读打开中」= 这次没连流：发送时的「已接管」提示只在这个状态下弹一次。
  // 注意只停当前会话流：全局流（`/v1/events`）始终保留，只读会话也能实时收到全局帧。
  state.peeking = !peek?.follow; state.attachReadOnly = peek?.attachReadOnly === true;
  state.attachRewind = peek?.attachRewind === true;
  syncTreeAction();
  renderSessionTopbar();
  if (peek?.follow) {
    // 已经有流就不再起第二条：becomeLive 在已实时时只收提示行（两路 SSE 会让 seq 去重看到双源）
    if (!state.stream) connectStream();
    return;
  }
  stopStream();
  // 只读/无流打开：主动对账一次 live 快照（组头蓝转圈不依赖点击活跃会话/整表重拉）。
  kickLiveSnapshot();
}

/** 关掉附件预览侧栏与图片查看器（切换/复位会话时自动收起）。 */
export function closeAttachmentOverlays() {
  closeAttachmentPreview();
  closeImageViewer();
}

/** 发送时被服务端认领（响应 `claimed:true`）：本端从现在起能收实时，接上流并收掉只读提示。
 *  幂等：已经实时（已有 SSE 控制器）时不会重连，只把提示行收掉。 */
export function becomeLive() {
  if (!state.sessionId) return;
  // 本端已接管：晚到的 peek 快照（切会话时先落 null、等历史回来才落真结论）不许再回滚成只读。
  state.claimedFor = state.sessionId;
  applyPeek({ live: true, follow: true, viewer: null, readOnly: false, attachReadOnly: false, attachRewind: false, note: "" });
}

export async function openSession(id, draftKey = draftKeyOf(id, null)) {
  closeSessionTree(); stopStream();
  state.sessionId = id;
  resetUsageView();
  // 切换会话先清空上一会话的模型/强度快照：否则历史先回来时会拿旧 state.session.model 回填
  // 选择器与顶栏（用户 2026-12-28 报的「跨会话模型后端串台」）。
  resetSessionModelUi({ expanded: true });
  // ui-r18 T3（X7）：切会话 = 一次客户端交互 ⇒ 把该会话的工作区提到交互顺序最前。
  const row = state.sessions.find((r) => r.id === id);
  if (row?.cwd) {
    state.recentWorkspaces = touchRecentWorkspace(state.recentWorkspaces, normalizeWorkspacePath(row.cwd));
    store(STORE_KEYS.recentWorkspaces, serializeWorkspaceOrder(state.recentWorkspaces));
  }
  if (id) rememberRecentSession(id);
  // 契约 A：打开/切换到被标记不活跃的工作区会话 = 原生「切换会话 = 重新活跃」：
  // 先 POST inactive:false 再按原路径打开（失败不阻断打开；刷新列表随后台回来把该组放回普通分组）。
  const revivePath = normalizeWorkspacePath(row?.cwd ?? "");
  if (revivePath && workspaceIsInactive(state.workspaces, revivePath)) {
    await postWorkspaceInactive(revivePath, false).catch(() => {});
    loadSessions().catch(() => {});
  }
  // dispatch-r12 U1：会话级不活跃标记同理 —— 打开已标记的会话前先 POST session-inactive {inactive:false}
  // 复活（否则会话带着标记被打开/重启后仍被跳过；失败不阻断打开，刷新列表把不活跃徽标摘掉）。
  if (row?.inactive === true || (state.liveSessions ?? []).some((r) => r?.id === id && r?.inactive === true)) {
    await postSessionInactive(id, false).catch(() => {});
    loadSessions().catch(() => {});
  }
  // 抽屉里没有这一行（刚建的空会话被隐藏 / 还没落盘）：消息落地后重拉一次列表（见 user_message）
  state.sessionRowMissing = !state.sessions.some((row) => row.id === id);
  // 草稿换成这条会话的副本（F7）：先把上一个键的输入落盘，再载入这里（新建的会话是空草稿）。
  // 工作区「新建会话」会传 `n:<cwd>`：新会话窗口有自己独立的缓冲区，反复点 ＋ 不清空。
  switchDraft(draftKey);
  // 切换会话前清掉旧消息上的增量节流定时器（否则会把已经丢弃的 item 再 patch 一次）
  for (const it of state.items) if (it.flushTimer) clearTimeout(it.flushTimer);
  clearFoldMemory();
  state.items = [];
  state.byKey.clear();
  state.cardByCallId.clear();
  state.historyRaw = [];
  state.historyTotal = 0;
  state.historyNextBefore = null;
  state.historyHasMore = false;
  state.historyLoadingOlder = false;
  // 刻度是「当前会话」的全局检查点：切会话先清空（旧会话的刻度比没有刻度更糟）
  state.marks = [];
  state.marksTruncated = false;
  progress.entryIndex = new Map();
  progressInvalidate();
  state.streaming = false;
  state.slash = { open: false, items: [], active: 0, from: -1, to: -1 };
  hideSlash();
  setStreamingUi(false);
  // 上一个会话的流与只读提示立刻清掉：peek 结论要等 detail 回来（会话切走就不落）
  state.claimedFor = null;
  applyPeek(null);
  renderSessionTopbar(); setSubText("");
  renderSessionCrumbs();
  // 会话一打开就先把占位改成「默认」（F4）：`starting` 时 /state 可能还没 model，
  // 等状态/历史到了再由 applySession / 历史回填成真模型。
  const modelSelect = $("model-select");
  if (modelSelect) modelSelect.value = "";
  const thinkingSelect = $("thinking-select");
  if (thinkingSelect) thinkingSelect.value = "";
  setModelPlaceholder($("model-select"), defaultModelOptionLabel(state.defaultModel, state.models));
  $("session-actions").hidden = sessionActionIds(Boolean(id)).length === 0;
  refreshLiveSettings();
  // 子代理徽标跟会话走：先清掉上一个会话的计数，再拉本会话的
  clearAgentBadge();
  refreshSubagents({ force: true });
  $("messages").textContent = "";
  renderHistoryMore();
  refreshRunFoldRow();
  closeAttachmentOverlays();
  closeDrawer();
  store(STORE_KEYS.session, id);
  // 打开即已读（对齐安卓）：抽屉里这条的蓝点立刻消失
  markRead(id);
  renderDrawer();

  // 本地缓存先出内容（X5）：打开用过的会话不先白屏等网络；随后最新一页到了再合并覆盖。
  const cached = loadHistoryCache(id);
  // 回放水位（dispatch-r12 U6）：先清成 0，历史到了按历史 `ts` 最大值重算（旧会话的水位不得带进来）
  state.replayFloorMs = 0;
  if (cached.length) {
    state.historyRaw = cached;
    state.replayFloorMs = historyTsFloor(state.historyRaw);
    state.items = historyToItems(state.historyRaw);
    renderMessages(); renderSessionTopbar();
  }
  // 状态/历史与 peek 并行：/state 一到就落模型与强度，别等历史/peek 回来还停在默认第一行。
  loadThinking(id).catch(() => {});

  // 「能不能实时」与历史并行拿（peek-mode-r1）：`/v1/sessions/:id` 给 `live` + 只增字段
  // `viewer`，判定必须先于 `connectStream()`（见 applyPeek）。取不到就当「不连」，不报错。
  const peekPromise = api(endpointPath("session-detail", { id })).then(
    (detail) => peekState(detail),
    () => null,
  );

  try {
    const hist = await api(historyPageQuery(id, null, HISTORY_PAGE_SIZE));
    // 响应晚到：用户已切到别的会话 ⇒ 整包丢弃（否则旧历史/旧模型覆盖当前会话）。
    if (state.sessionId !== id) return;
    const fresh = hist?.messages ?? [];
    if (!state.historyRaw.length) {
      state.historyRaw = fresh;
    } else {
      // 缓存通常比这一页更长（之前往上翻过）：保留更早前缀，重叠段用服务端最新覆盖。
      state.historyRaw = mergeNewestPage(state.historyRaw, fresh);
    }
    state.historyTotal = Number.isFinite(Number(hist?.total)) ? Number(hist.total) : state.historyRaw.length;
    state.historyNextBefore = hist?.nextBefore ?? oldestEntryId(state.historyRaw);
    state.historyHasMore = state.historyRaw.length < state.historyTotal;
    // 载入最新一页时用户没在读旧页（刚打开）：整屏重画并贴底。
    state.replayFloorMs = historyTsFloor(state.historyRaw);
    state.items = historyToItems(state.historyRaw);
    renderMessages(); renderSessionTopbar();
    renderHistoryMore();
    saveHistoryCache(id, state.historyRaw);
    // 历史里最后一条 assistant 带 model 就选上（/state 拿不到时的补路，F4）
    const model = pickSessionModel(state.session?.model, state.items);
    if (model) {
      selectSessionModel($("model-select"), model);
      renderSessionModelMeta();
    }
    // 已经聊过的会话默认收起模型/强度选择器（新草稿空会话保留展开）
    setModelSelectorsExpanded(state.items.length === 0);
  } catch (err) {
    const gone = err?.status === 404 || err?.code === "unknown_session";
    if (gone) { // 死行自愈：摘行、回空视图并提示已被删除，不再把 404 当加载失败报错。
      const plan = removeSessionRow(state.sessions, id, state.sessionTotal);
      if (plan.removed) { state.sessions = plan.sessions; state.sessionTotal = plan.sessionTotal; }
      renderDrawer(); if (state.sessionId === id) { resetToEmptyView?.(); setSubText(SESSION_DELETED_NOTE); } return;
    }
    if (state.sessionId === id) toast(t("sessions.historyFailed", { message: err.message })); // 有缓存继续用，仅提示拿不到最新
  }
  // 历史回来后再落 peek 结论：切走了就不落（state.sessionId 已是别人的）；
  // 期间已经「发送即接管」过（state.claimedFor === id）也不落：peek 只是打开那一刻的快照。
  const peek = await peekPromise;
  if (state.sessionId !== id) return;
  if (state.sessionId === id && state.claimedFor !== id) applyPeek(peek);
  refreshStats();
  // 全局检查点（刻度）：与历史分页并行拉，晚到也不影响首屏
  loadMarks(id).catch(() => {});
  // 会话列表不在这里重拉：start() 已经拉过，改名/新建走 session_renamed 事件与对应入口。
}

// ---------- 抽屉搜索的有界补拉（dispatch-r2 lane W1） ----------
// 判据全在 drawer.js 的纯函数里（`nextSearchBackfill` / `recordSearchBackfillPage`），
// 这里只负责「debounce 起链 → 一页一请求 → 命中不再增长就停」的副作用。

/** 本次搜索的补拉进度（链状态；每步都换成新对象）。 */
let searchBackfill = initialSearchBackfill("");
let searchBackfillTimer = null;
/** 链号：新输入 / 清空搜索时自增，在飞的响应落地时会发现自己过期而直接丢掉。 */
let searchBackfillChain = 0;

/** 起一条新链（旧链的定时器与在飞请求一起作废）；返回新链号。
 *  游标从「已载入窗口的最后一行」结：换更长的搜索词只往后接，不从 rank 1 重扫。 */
function resetSearchBackfill(query = state.search) {
  clearTimeout(searchBackfillTimer);
  searchBackfillTimer = null;
  searchBackfill = initialSearchBackfill(query, lastSessionCursor(state.sessions));
  return ++searchBackfillChain;
}

/**
 * 输入框每次变化：调用方已同步 `state.search` 并重画（已载入的行立即过滤），
 * 这里只安排「停手 `SEARCH_BACKFILL_DEBOUNCE_MS` 后再补拉」。空搜索词不起链（回到未筛选单手算）。
 */
export function scheduleSearchBackfill() {
  const chain = resetSearchBackfill(state.search);
  if (!nextSearchBackfill(searchBackfill).proceed) return;
  searchBackfillTimer = setTimeout(() => {
    searchBackfillTimer = null;
    runSearchBackfill(chain).catch((err) => toast(t("sessions.searchMoreFailed", { message: err.message })));
  }, SEARCH_BACKFILL_DEBOUNCE_MS);
}

/**
 * 补拉链主体：每次拉一页（`before` = 自己游标链上的最后一行），把整页并进 `state.sessions`
 * （**整页**，不只命中行：跳过未命中的行会让 `before` 游标不连续，之后点「加载更早」会跳页），
 * 再把裁决交给 `recordSearchBackfillPage`；纯函数说不补了就不补。
 * 搜索态不写组序由 `renderDrawer` 的 `if (!searching)` 负责，这里不碰 `state.workspaceOrder`。
 */
async function runSearchBackfill(chain) {
  while (chain === searchBackfillChain) {
    if (!nextSearchBackfill(searchBackfill).proceed) return;
    const data = await api(
      olderSessionsQuery(searchBackfill.cursor, SEARCH_BACKFILL_PAGE_SIZE, { hideEmpty: true }),
    ).catch(() => null);
    if (chain !== searchBackfillChain) return;
    if (!data) {
      searchBackfill = { ...searchBackfill, stopped: true, reason: "error" };
      return;
    }
    const incoming = Array.isArray(data?.sessions) ? data.sessions : [];
    const { progress } = recordSearchBackfillPage(
      searchBackfill,
      incoming,
      state.sessions.map((row) => row.id),
    );
    searchBackfill = progress;
    if (incoming.length) {
      state.sessions = mergeSessionPages(state.sessions, incoming);
      // dispatch-r11 W2：带 `q` 的 `total` 是命中数，绝不覆盖全局 `sessionTotal`。
      renderDrawer();
    }
  }
}

/** 会话列表入口：新建、刷新、加载更早、搜索（由 app.js#wire 调用）。 */
export function bindSessions() {
  // 抽屉列表的点击一律走 `#session-list` 上的一次委托（行元素只写 data-cwd/data-id）：
  // renderDrawer 每次整棵重画，行级监听会跟着节点一起没掉（dispatch-r3 WN2 H2）。
  bindDrawerList();
  // 无当前会话（新会话草稿）时用上次工作区（`STORE_KEYS.cwd`，newSessionIn 校验过并写入）：重复点 ＋ 仍落回该工作区草稿
  $("btn-new").addEventListener("click", () => newSessionIn(newSessionCwd()));
  // 折叠态图标栏（56px）：与侧栏内同名入口等价，没入口就不存在
  $("btn-rail-new").addEventListener("click", () => newSessionIn(newSessionCwd()));
  $("btn-refresh").addEventListener("click", () => refreshSessionList());
  $("btn-mark-all-read").addEventListener("click", () => markAllRead());
  // workspace-groups-r1 / web-group-ux-r1 / R1：分组切换条（tab = 过滤工作区；单击只选中该 tab，
  // 当前自定义组也不开中心管理弹窗；末尾「新建分组」= 只开新建表单）。已有分组的右键/长按菜单与
  // 气泡内联重命名由 group-dialog.js#bindGroupTabMenu 接线；监听挂在稳定容器上（委托，重画不丢）。
  $("workspace-group-tabs").addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target || target.closest(".group-tab-rename-input")) return;
    const create = target.closest(".group-tab-create");
    if (create) {
      event.stopPropagation();
      openGroupManageDialog({ createOnly: true });
      return;
    }
    const tab = target.closest("[data-group-tab]");
    if (!tab) return;
    event.stopPropagation();
    setActiveWorkspaceGroupTab(tab.dataset.groupTab ?? "__all__");
    invalidateInteractionOrder({ workspace: true, sessions: true });
    renderDrawer();
  });
  // ui-r18 T3（X7）：工作区排序三档（最近活跃 / 客户端交互 / 工作区体积）循环切换。
  loadWorkspaceSortMode();
  loadWorkspaceInteractionPrefs();
  loadPinnedPrefs();
  loadWorkspaceGroupPrefs();
  applyWorkspaceSortButton();
  $("btn-sort-workspaces").addEventListener("click", () => cycleWorkspaceSortMode());
  // D1=A（web-group-ux-r2）：抽屉主按钮与顶栏 ＋ / rail ＋ 同语义（上下文新建；无 cwd 才展开表单），不再做展开/收起切换。
  $("btn-new-session-toggle").addEventListener("click", () => newSessionIn(newSessionCwd()));
  // 组内缓存不足时才补拉，加载失败不增加展示目标。
  $("session-list").addEventListener("click", (event) => {
    const emptyAdd = event.target instanceof Element ? event.target.closest(".group-empty-add") : null;
    if (emptyAdd) { event.stopPropagation(); openAddWorkspacesDialog(emptyAdd.dataset.groupId ?? ""); return; }
    const btn = event.target instanceof Element ? event.target.closest(".group-older") : null;
    if (!btn || btn.disabled) return;
    const cwd = btn.dataset.cwd ?? "";
    if (!cwd) return;
    const target = Number(btn.dataset.target), missing = Number(btn.dataset.missing);
    invalidateInteractionOrder({ sessionPath: cwd });
    loadSessions({ older: true, cwd, missing, target }).catch((err) => toast(t("sessions.loadFailed", { message: err.message })));
  });
  $("session-search").addEventListener("input", (event) => {
    state.search = event.target.value;
    // search-clear-r1：搜索词非空才显示「一键清空」×（判据 = model-view.js#searchClearVisible）
    syncSearchClear();
    renderDrawer();
    // 已载入的行立刻过滤；「排在首屏之外」的命中行由补拉补进来（W1）
    scheduleSearchBackfill();
  });
  // Ctrl+⌘+K 等程序化聚焦（dialogs.js 只 focus/select，不改值）：聚焦时也同步一次按钮显隐。
  $("session-search").addEventListener("focus", () => syncSearchClear());
  // search-clear-r1（PLAN §1）：一键清空 = 清空输入框、退出搜索态、恢复未筛选列表（同一次搜索退出的完整语义）
  $("btn-search-clear").addEventListener("click", () => {
    const search = $("session-search");
    if (search) search.value = "";
    state.search = "";
    renderDrawer();
    scheduleSearchBackfill();
    syncSearchClear();
    if (search) search.focus();
  });
  // 初始化：按当前搜索值同步按钮显隐（页面重载/预填后按钮不会残留显示）
  syncSearchClear();
  // dispatch-r13 U4：全局流不可用时的 live 快照轮询兑底 + 开页/聚焦/回前台对账。
  startLivePolling();
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") kickLiveSnapshot();
    });
  }
  if (typeof window !== "undefined") window.addEventListener("focus", () => kickLiveSnapshot());
}

/**
 * 抽屉搜索框「一键清空」× 的显隐同步：只看搜索框当前值（判据 = `model-view.js#searchClearVisible`）。
 * 调用点：`bindSessions` 初始化 / input 事件 / 清空 click / focus，以及 `refreshSessionList` 同步值时。
 */
export function syncSearchClear() {
  const btn = $("btn-search-clear");
  const search = $("session-search");
  const view = drawerSearchState({ open: !($("drawer")?.hidden ?? true), query: search ? search.value : "" });
  if (btn) btn.hidden = !view.clearVisible;
  const box = search?.closest?.(".search-box") ?? btn?.closest?.(".search-box") ?? null;
  if (box) box.classList.toggle("has-clear", view.clearVisible);
}
