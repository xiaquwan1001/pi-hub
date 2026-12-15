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
  renderHistoryMore,
  saveHistoryCache,
} from "./timeline.js";
import { draftKeyOf } from "./compose.js";
// web-fix-r2 P7b：切会话清空折叠态内存表（旧会话的展开态不得带进新会话）。
import { clearFoldMemory } from "./fold-memory.js";
import {
  FIRST_PAGE_LIMIT,
  hasOlderSessions,
  historyPageQuery,
  historyToItems,
  lastSessionCursor,
  mergeNewestPage,
  mergeSessionPages,
  modelValueCandidates,
  NEW_BADGE_MS,
  newRowBadge,
  normalizeWorkspacePath,
  olderSessionsQuery,
  oldestEntryId,
  peekState,
  pickSessionModel,
  processFoldLabel,
  sessionTitle,
  setProcessFolded,
  touchRecentWorkspace,
  workspaceSortModeOf,
  nextWorkspaceSortMode,
} from "./model.js";
import { groupPageOf, searchClearVisible, setGroupPage } from "./model-view.js";
import { WORKSPACE_PAGE_SIZE, workspaceIsInactive } from "./workspaces.js";
import { refreshRunFoldRow } from "./run-fold.js";
import {
  applyWorkspaceSortButton,
  bindDrawerList,
  initialSearchBackfill,
  nextSearchBackfill,
  recordSearchBackfillPage,
  renderDrawer,
  renderSessionCrumbs,
  SEARCH_BACKFILL_DEBOUNCE_MS,
  SEARCH_BACKFILL_PAGE_SIZE,
  setSubText,
} from "./drawer.js";

// actions.js / dialogs.js / composer.js 仍按老路径从本模块取这三个（跨域不改 import）；
// 真正的实现在 drawer.js，这里只做转出，别在本文件里再写一份。
export { applyWorkspaceSortButton, renderDrawer, renderSessionCrumbs, setSubText };

// 上行回调（打破 import 环）：这些函数住在更上层的模块里，静态 import 会成环，
// 改由 app.js 在 boot() 之前用 link() 注入；模块内的调用写法与普通函数完全一致。
let hideSlash, selectSessionModel, setModelPlaceholder, setStreamingUi, switchDraft, clearAgentBadge, loadThinking, refreshLiveSettings, refreshSubagents, newSessionIn, setNewSessionOpen, closeDrawer;

/** 由 app.js 装配：把上层模块的函数注入本模块（boot() 之前一定调用过）。 */
export function link(deps) {
  ({
  hideSlash,
  selectSessionModel,
  setModelPlaceholder,
  setStreamingUi,
  switchDraft,
  clearAgentBadge,
  loadThinking,
  refreshLiveSettings,
  refreshSubagents,
  newSessionIn,
  setNewSessionOpen,
  closeDrawer,
} = deps);
}

// ---------- markdown（渲染器在 web/markdown.js，node 可直接单测） ----------

// ---------- 会话列表 ----------

/**
 * 工作区排序三档的当前态（ui-r18 T3，X7）：从 localStorage 读一次，坏值回落 interaction。
 * 持久化键是 [STORE_KEYS.workspaceSort]（与安卓 prefs `drawerSortMode` 语义同）。
 */
export function loadWorkspaceSortMode() {
  state.workspaceSortMode = workspaceSortModeOf(store(STORE_KEYS.workspaceSort));
  return state.workspaceSortMode;
}

/** 切换下一档 + 写盘 + 重画抽屉（保搜索词与滚动位置，机制同 refreshSessionList）。 */
export function cycleWorkspaceSortMode() {
  const next = nextWorkspaceSortMode(state.workspaceSortMode);
  state.workspaceSortMode = next;
  store(STORE_KEYS.workspaceSort, next);
  applyWorkspaceSortButton();
  renderDrawer();
  return next;
}

/**
 * 会话列表分页（lane A/C）：首屏 `FIRST_PAGE_LIMIT`（40 行，慢网下小响应），服务端回 `{sessions,total,truncated}`；
 * `older=true` 用已载入最后一行的 `updatedAt` 当 `before` 游标，追加更早一页。
 * 服务端 total 是全局数（不受 limit/before 影响），所以「还有更早」由 total 判定，
 * 不用「返回条数 < limit」去猜（那会把最后一页误判成还有）。
 * 工作区汇总（W2）与首屏会话**同一个 Promise.all**：两请求共享服务端 3s 扫描缓存，
 * 增量 < 2 ms（WEB-AUDIT 5-W6）；拉不到就 `.catch(() => null)` 降级，不挡聊天。
 */
export async function loadSessions({ older = false, cwd = "" } = {}) {
  const cwdKey = normalizeWorkspacePath(cwd);
  const page = cwdKey ? groupPageOf(state.groupPages, cwdKey) : null;
  if (older && cwdKey && page.loading) return;
  if (older && !cwdKey && state.sessionsLoadingOlder) return;
  // dispatch-r9 R1 → dispatch-r11 D3：**不**在这里清 `olderBannerDismissed`。
  // 14 个自动刷新调用点（改名/删除/新会话第一条消息/SSE…）会把用户刚点的 × 撤销；
  // 现在只在显式刷新 `refreshSessionList()` 与搜索词变化（`bindSessions`）时清。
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
      query = olderSessionsQuery(cursor, 200, { hideEmpty: true, cwd: cwdKey });
    } else if (older) {
      query = olderSessionsQuery(lastSessionCursor(state.sessions), 200, { hideEmpty: true });
    } else {
      query = olderSessionsQuery(null, FIRST_PAGE_LIMIT, { hideEmpty: true });
    }
    const [data, workspaceData, liveData] = await Promise.all([
      api(query),
      // 组头会话数必须与列表同一口径（都不含空会话），否则会出现「有 N 个会话」却列不出一行的组
      older ? null : api("/v1/workspaces?limit=2000&hide_empty=1").catch(() => null),
      api("/v1/sessions?live=1").catch(() => null),
    ]);
    const incoming = data?.sessions ?? [];
    seedReadAt(incoming);
    if (!older) {
      // dispatch-r11 W2：非翻页刷新用 upsert 合并 —— 已载入的更早窗口整块保留，同 id 取新值。
      state.sessions = mergeSessionPages(state.sessions, incoming, { preferIncoming: true });
      state.workspaces = Array.isArray(workspaceData?.workspaces) ? workspaceData.workspaces : [];
      if (Number.isFinite(Number(workspaceData?.total))) state.workspaceTotal = Number(workspaceData.total);
      if (typeof workspaceData?.truncated === "boolean") state.workspaceTruncated = workspaceData.truncated;
      state.sessionTotal = Number.isFinite(Number(data?.total)) ? Number(data.total) : state.sessions.length;
      // dispatch-r11 D4：合并后窗口可能已覆盖 total ⇒ 只有确实还有更早时才保留 truncated
      state.sessionTruncated = hasOlderSessions(state.sessionTotal, state.sessions.length) && data?.truncated === true;
    } else if (cwdKey) {
      const before = state.sessions.length;
      state.sessions = mergeSessionPages(state.sessions, incoming);
      const grew = state.sessions.length > before;
      state.groupPages = setGroupPage(state.groupPages, cwdKey, {
        cursor: lastSessionCursor(incoming) ?? page.cursor,
        total: Number.isFinite(Number(data?.total)) ? Number(data.total) : page.total,
        truncated: grew && data?.truncated === true,
      });
    } else {
      const before = state.sessions.length;
      state.sessions = mergeSessionPages(state.sessions, incoming);
      // 游标卡住（返回的行都已载入）时停掉翻页，避免连点打同一页
      if (state.sessions.length === before) state.sessionTruncated = false;
      const grew = state.sessions.length > before;
      if (grew && typeof data?.truncated === "boolean") state.sessionTruncated = data.truncated;
      if (Number.isFinite(Number(data?.total))) state.sessionTotal = Number(data.total);
    }
    if (Array.isArray(liveData?.sessions)) state.liveSessions = liveData.sessions;
    // 非翻页（首屏/刷新）在这里重画；翻页的重画与复位在 finally 里同批做，见下。
    if (!older) renderDrawer();
  } finally {
    // dispatch-r11 W1（用户报的「一直加载中」）：
    // drawer.js 按 loading 状态写组尾/横幅按钮的 `disabled` 与文案，所以复位必须**先于**重画 ——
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
  if (!normalized) throw new Error("缺少工作区路径");
  return api("/v1/workspaces/inactive", { method: "POST", body: { path: normalized, inactive: Boolean(inactive) } });
}

/**
 * 抽屉头右端的「刷新会话列表」（会话 + 工作区，`loadSessions` 一次拉全部）。
 *
 * 为什么需要手动刷新：网页没有列表轮询，服务端 `session_added` 只为 hub 自己创建的会话广播
 * ⇒ 在 TUI 里新建的会话要等下一次打开抽屉/刷新页面才出现（PLAN F6）。本轮只给手动按钮，
 * 推送/轮询留给 P2（服务端改动不在本 lane）。注意 `hide_empty=1`：一条消息都没有的新会话
 * 刷新也不会列出来，这是既定口径，不是 bug（PLAN F7）。
 *
 * `loadSessions()` 末尾会 `renderDrawer()` 重建整个列表（`scrollTop` 归 0、搜索词来自 `state.search`）。
 * 刷新是「原地更新」：搜索词和滚动位置都必须原样保留，否则用户视野被顶到顶部 = 刷新不可用。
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
  // dispatch-r11 D3：只有**用户显式刷新**与搜索词变化才清一级横幅的关闭标志
  state.olderBannerDismissed = false;
  btn.disabled = true;
  btn.classList.add("spinning");
  try {
    await loadSessions();
    // renderDrawer 按 state.search 重建了列表：滚动位置在这里贴回去（镜头被顶到顶部 = 刷新不可用）
    if (list) list.scrollTop = scrollTop;
  } catch (err) {
    toast(`刷新失败：${err.message}`);
  } finally {
    btn.disabled = false;
    btn.classList.remove("spinning");
  }
}

/**
 * 一级「加载更早工作区（不活跃 N 个）」：再放下 `WORKSPACE_PAGE_SIZE` 个工作区（dispatch-r11 W2）。
 * `/v1/workspaces?limit=2000` 已一次拉全；热区由 `workspaceHotZone` 按当前排序档前 N ∪ 当日活跃算出
 * （subagent-hotzone-fix-r1），`state.workspaceLimit` 只增不减，显式刷新也保持用户已放下的页。
 */
export function loadMoreWorkspaces() {
  const base = Number(state.workspaceLimit) > 0 ? Number(state.workspaceLimit) : WORKSPACE_PAGE_SIZE;
  state.workspaceLimit = base + WORKSPACE_PAGE_SIZE;
  renderDrawer();
}

/** 已读时间戳表：localStorage JSON；坏值/隐私模式一律当空表（不影响聊天）。 */
export function loadReadAt() {
  try {
    const raw = JSON.parse(store(STORE_KEYS.readAt) || "{}");
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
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

/** 标记一条会话为已读（打开会话、或它当前可见时链路有新事件）。 */
function markRead(id) {
  if (!id) return;
  state.readAt[id] = Date.now();
  saveReadAt();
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

/**
 * 给 `session_added` 插入的行挂 `new` 徽标（`NEW_BADGE_MS` = 30s）：
 * 记过期时间戳（调用方随即 renderDrawer 显示徽标）→ 到期再重画一次把徽标摘掉
 * （只重画抽屉，不碰 `#messages` 与滚动位置）。
 */
export function markNewRow(id) {
  state.newRows.set(id, Date.now() + NEW_BADGE_MS);
  setTimeout(() => {
    const expiresAt = state.newRows.get(id);
    if (expiresAt === undefined) return;
    if (newRowBadge(expiresAt)) return;
    state.newRows.delete(id);
    renderDrawer();
  }, NEW_BADGE_MS + 50);
}

// ---------- 会话切换 ----------

export function applySession(session) {
  state.session = session;
  const title = sessionTitle(session, state.sessionId);
  $("session-title").textContent = title;
  // 完整值放 title 属性（标题只显示人读的那段，hover 才能看到全路径/全 id）
  $("session-title").title = session?.name || session?.cwd || session?.id || session?.sessionId || state.sessionId || "";
  const parts = [];
  if (session?.cwd) parts.push(session.cwd);
  // live 快照的 model 是 `{provider,id}` 对象：直接拼字符串会渲染成 `[object Object]`（实测）
  const modelLabel = modelValueCandidates(session?.model)[0];
  if (modelLabel) parts.push(modelLabel);
  if (session?.status) parts.push(session.status);
  setSubText(parts.join(" · "));
  // 顶栏状态文字变了就顺手重算面包屑：父会话行可能刚随后台列表刷新到（crumbs 只读 `state.sessions`）
  renderSessionCrumbs();
  // 快照没有 model 时（`starting` 的新会话）再从历史消息里拿；都没有就显示「默认」，不停在「模型…」
  const model = pickSessionModel(session?.model, state.items);
  if (model) selectSessionModel($("model-select"), model);
  setModelPlaceholder($("model-select"), "默认");
}

/**
 * 把 `peekState` 的结论落到界面与链路（peek-mode-r1）：提示行 + SSE 一起定。
 *
 * `follow` 才 `connectStream()`：没活指针时会话连 `/events` 会被服务端 `requireLive()`
 * **spawn 出 pi 并抢 owner**；而 `live`（hub 在跑）与桌面活写者（attach 分支）都是零 spawn。
 * 不 `follow` 就只走 `/history`（本来就不 spawn），顺手停掉上一个会话留下的流。
 * `peek` 为 null（detail 拿不到）也按不连处理：宁可不实时，也不为一个只看一眼的会话拉起 pi。
 */
export function applyPeek(peek) {
  const note = $("peek-note");
  if (note) {
    note.textContent = peek?.note ?? "";
    note.hidden = !peek?.note;
  }
  // 「只读打开中」= 这次没连流：发送时的「已接管」提示只在这个状态下弹一次。
  state.peeking = !peek?.follow;
  if (peek?.follow) {
    // 已经有流就不再起第二条：becomeLive 在已实时时只收提示行（两路 SSE 会让 seq 去重看到双源）
    if (!state.stream) connectStream();
    return;
  }
  stopStream();
}

/** 发送时被服务端认领（响应 `claimed:true`）：本端从现在起能收实时，接上流并收掉只读提示。
 *  幂等：已经实时（已有 SSE 控制器）时不会重连，只把提示行收掉。 */
export function becomeLive() {
  if (!state.sessionId) return;
  // 本端已接管：晚到的 peek 快照（切会话时先落 null、等历史回来才落真结论）不许再回滚成只读。
  state.claimedFor = state.sessionId;
  applyPeek({ live: true, follow: true, viewer: null, readOnly: false, note: "" });
}

export async function openSession(id) {
  state.sessionId = id;
  // ui-r18 T3（X7）：切会话 = 一次客户端交互 ⇒ 把该会话的工作区提到交互顺序最前。
  const row = state.sessions.find((r) => r.id === id);
  if (row?.cwd) state.recentWorkspaces = touchRecentWorkspace(state.recentWorkspaces, normalizeWorkspacePath(row.cwd));
  // 契约 A：打开/切换到被标记不活跃的工作区会话 = 原生「切换会话 = 重新活跃」：
  // 先 POST inactive:false 再按原路径打开（失败不阻断打开；刷新列表随后台回来把该组放回普通分组）。
  const revivePath = normalizeWorkspacePath(row?.cwd ?? "");
  if (revivePath && workspaceIsInactive(state.workspaces, revivePath)) {
    await postWorkspaceInactive(revivePath, false).catch(() => {});
    loadSessions().catch(() => {});
  }
  // 抽屉里没有这一行（刚建的空会话被隐藏 / 还没落盘）：消息落地后重拉一次列表（见 user_message）
  state.sessionRowMissing = !state.sessions.some((row) => row.id === id);
  // 草稿换成这条会话的副本（F7）：先把上一个键的输入落盘，再载入这里（新建的会话是空草稿）
  switchDraft(draftKeyOf(id, null));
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
  state.stats = null;
  state.usage = null;
  state.slash = { open: false, items: [], active: 0, from: -1, to: -1 };
  hideSlash();
  setStreamingUi(false);
  // 上一个会话的流与只读提示立刻清掉：peek 结论要等 detail 回来（会话切走就不落）
  state.claimedFor = null;
  applyPeek(null);
  $("session-title").textContent = id.slice(0, 8);
  $("session-title").title = id;
  setSubText("");
  renderSessionCrumbs();
  // 会话一打开就先把占位改成「默认」（F4）：`starting` 时 /state 可能还没 model，
  // 等状态/历史到了再由 applySession / 历史回填成真模型。
  setModelPlaceholder($("model-select"), "默认");
  $("session-actions").hidden = false;
  refreshLiveSettings();
  // 子代理徽标跟会话走：先清掉上一个会话的计数，再拉本会话的
  clearAgentBadge();
  refreshSubagents({ force: true });
  $("messages").textContent = "";
  renderHistoryMore();
  refreshRunFoldRow();
  closeDrawer();
  store(STORE_KEYS.session, id);
  // 打开即已读（对齐安卓）：抽屉里这条的蓝点立刻消失
  markRead(id);
  renderDrawer();

  // 本地缓存先出内容（X5）：打开用过的会话不先白屏等网络；随后最新一页到了再合并覆盖。
  const cached = loadHistoryCache(id);
  if (cached.length) {
    state.historyRaw = cached;
    state.items = historyToItems(state.historyRaw);
    renderMessages();
  }

  // 「能不能实时」与历史并行拿（peek-mode-r1）：`/v1/sessions/:id` 给 `live` + 只增字段
  // `viewer`，判定必须先于 `connectStream()`（见 applyPeek）。取不到就当「不连」，不报错。
  const peekPromise = api(`/v1/sessions/${id}`).then(
    (detail) => peekState(detail),
    () => null,
  );

  try {
    const hist = await api(historyPageQuery(id, null, HISTORY_PAGE_SIZE));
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
    state.items = historyToItems(state.historyRaw);
    renderMessages();
    renderHistoryMore();
    saveHistoryCache(id, state.historyRaw);
    // 历史里最后一条 assistant 带 model 就选上（/state 拿不到时的补路，F4）
    const model = pickSessionModel(state.session?.model, state.items);
    if (model) selectSessionModel($("model-select"), model);
  } catch (err) {
    // 有缓存就继续用缓存，只是提示拿不到最新（不让整屏变空）。
    toast(`历史加载失败：${err.message}`);
  }
  // 历史回来后再落 peek 结论：切走了就不落（state.sessionId 已是别人的）；
  // 期间已经「发送即接管」过（state.claimedFor === id）也不落：peek 只是打开那一刻的快照。
  const peek = await peekPromise;
  if (state.sessionId === id && state.claimedFor !== id) applyPeek(peek);
  refreshStats();
  loadThinking(id).catch(() => {});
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
    runSearchBackfill(chain).catch((err) => toast(`搜索更多失败：${err.message}`));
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
  $("btn-new").addEventListener("click", () => newSessionIn(state.session?.cwd ?? null));
  // 折叠态图标栏（56px）：与侧栏内同名入口等价，没入口就不存在
  $("btn-rail-new").addEventListener("click", () => newSessionIn(state.session?.cwd ?? null));
  $("btn-refresh").addEventListener("click", () => refreshSessionList());
  // ui-r18 T3（X7）：工作区排序三档（最近活跃 / 客户端交互 / 工作区体积）循环切换。
  loadWorkspaceSortMode();
  applyWorkspaceSortButton();
  $("btn-sort-workspaces").addEventListener("click", () => cycleWorkspaceSortMode());
  $("btn-new-session-toggle").addEventListener("click", () => setNewSessionOpen($("new-session").hidden));
  // dispatch-r11 W2：一级横幅改语义 = 加载更早工作区（不活跃 N 个）；会话翻页全部下沉到组内。
  $("btn-load-older").addEventListener("click", () => loadMoreWorkspaces());
  // dispatch-r11 W2：组内「加载更早会话（x/y）」委托（按钮只写 data-cwd，见 drawer.js）。
  $("session-list").addEventListener("click", (event) => {
    const btn = event.target instanceof Element ? event.target.closest(".group-older") : null;
    if (!btn || btn.disabled) return;
    const cwd = btn.dataset.cwd ?? "";
    if (!cwd) return;
    // 首次翻页同时放开本地预览截断，否则拉回来的行仍被 workspacePreviewLimit 挡着看不见
    state.expandedGroups.add(cwd);
    loadSessions({ older: true, cwd }).catch((err) => toast(`加载失败：${err.message}`));
  });
  // dispatch-r9 R1：× = 关掉本次页面的一级横幅（不取消数据、不阻止后续加载）；
  // dispatch-r11 D3：重置时机收窄为显式刷新（refreshSessionList）与搜索词变化（见下）。
  $("btn-load-older-close").addEventListener("click", () => {
    state.olderBannerDismissed = true;
    renderDrawer();
  });
  $("session-search").addEventListener("input", (event) => {
    state.search = event.target.value;
    // 搜索词一变（含用空词退回未筛选单）⇒ 提示行按新状态重算，不继承上一次的关闭
    state.olderBannerDismissed = false;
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
    state.olderBannerDismissed = false;
    renderDrawer();
    scheduleSearchBackfill();
    syncSearchClear();
    if (search) search.focus();
  });
  // 初始化：按当前搜索值同步按钮显隐（页面重载/预填后按钮不会残留显示）
  syncSearchClear();
}

/**
 * 抽屉搜索框「一键清空」× 的显隐同步：只看搜索框当前值（判据 = `model-view.js#searchClearVisible`）。
 * 调用点：`bindSessions` 初始化 / input 事件 / 清空 click / focus，以及 `refreshSessionList` 同步值时。
 */
export function syncSearchClear() {
  const btn = $("btn-search-clear");
  const search = $("session-search");
  if (btn) btn.hidden = !searchClearVisible(search ? search.value : "");
}

