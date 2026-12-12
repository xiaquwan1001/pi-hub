// 会话列表与切换：工作区分组 / 抽屉、已读与血缘、打开会话（历史 + 流 + 刻度的一套口径）。

import { $, HISTORY_PAGE_SIZE, state, store, STORE_KEYS } from "./state.js";
import { api, connectStream, refreshStats, toast } from "./net.js";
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
import {
  FIRST_PAGE_LIMIT,
  groupCollapsedText,
  guessHome,
  hasOlderSessions,
  historyPageQuery,
  historyToItems,
  lastSessionCursor,
  LINEAGE_CHILD_SHOW_MAX,
  lineageBadge,
  lineageChildRestText,
  lineageCrumbs,
  mergeNewestPage,
  mergeSessionPages,
  modelValueCandidates,
  NEW_BADGE_MS,
  newRowBadge,
  normalizeWorkspacePath,
  notifyTagOf,
  olderSessionsQuery,
  oldestEntryId,
  pickSessionModel,
  processFoldLabel,
  sessionIndicator,
  sessionTitle,
  setProcessFolded,
  shortSessionId,
  sortWorkspaceGroups,
  touchRecentWorkspace,
  workspaceSortLabel,
  workspaceSortModeOf,
  workspaceSortShortLabel,
  nextWorkspaceSortMode,
  DEFAULT_WORKSPACE_SORT,
  toggleCollapsedGroup,
  workspaceHeader,
  workspacePreviewLimit,
} from "./model.js";

// 上行回调（打破 import 环）：这些函数住在更上层的模块里，静态 import 会成环，
// 改由 app.js 在 boot() 之前用 link() 注入；模块内的调用写法与普通函数完全一致。
let hideSlash, selectSessionModel, setModelPlaceholder, setStreamingUi, switchDraft, clearAgentBadge, loadThinking, refreshLiveSettings, refreshSubagents, newSessionIn, setNewSessionOpen, closeDrawer, toggleGroupMenu, toggleSessionMenu;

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
  toggleGroupMenu,
  toggleSessionMenu,
} = deps);
}

// ---------- markdown（渲染器在 web/markdown.js，node 可直接单测） ----------

// ---------- 会话列表 ----------

function formatTime(iso) {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * 会话行标题：`name || preview` 的首行，没有标题退回短 id。
 * handoff 建出来的会话 preview 就是 kickoff 正文（`【pi:handoff:kickoff】 # <goal>`）：
 * 标签当标题读不出任何信息，取标签后面的目标行（`# <goal>`）；手敲消息原样。
 */
function rowTitle(row) {
  const raw = String(row?.name || row?.preview || "").trim();
  if (!raw) return shortSessionId(row?.id);
  const tag = notifyTagOf(raw);
  return ((tag ? tag.body : raw).split("\n")[0] || raw).trim();
}

/** 会话行的短标签（血缘徽标 / 交棒 toast 共用）：`rowTitle` 截到 20 字。 */
function rowLabel(id, row = null) {
  const found = row ?? state.sessions.find((r) => r.id === id) ?? null;
  return rowTitle(found ?? { id }).slice(0, 20);
}

/**
 * 会话 → 工作区分组（W2）：分组键是**归一化 cwd**（与服务端 `normalizeWorkspacePath` 同一套 POSIX 折叠），
 * 组序交给 model.js 的 `sortWorkspaceGroups(groups, mode, ctx)`（ui-r18 T3 / 跨端 X7）：
 * 最近活跃 / 客户端交互 / 工作区体积三档，未分类固定最后。
 * 组头数字只用服务端 `/v1/workspaces.sessions`（磁盘行数口径）；接口不可达时 `sessions: null`，
 * 渲染端退回本地行数，**绝不**把 `sessions + live` 相加（同一 live 会话在两个计数器里各算一次，WEB-AUDIT P1-1）。
 * @param {Array<any>} sessions `/v1/sessions` 的行
 * @param {Array<any>} [workspaces] `/v1/workspaces.workspaces`（不可达时为空数组）
 * @param {{activePath?:string, recentWorkspaces?:string[], previousOrder?:string[]}} [ctx]
 */
function groupSessions(sessions, workspaces = [], ctx = {}) {
  const byPath = new Map();
  for (const s of sessions) {
    // 「未分类」组用空串当键：没有 cwd 的会话不知道属于哪个工作区（与服务端 `normalizeWorkspacePath` 的丢弃口径同源）
    const path = normalizeWorkspacePath(s.cwd);
    if (!byPath.has(path)) byPath.set(path, []);
    byPath.get(path).push(s);
  }
  const server = new Map((workspaces ?? []).map((w) => [normalizeWorkspacePath(w?.path), w]));
  const groups = [...byPath.entries()].map(([path, rows]) => {
    const stat = server.get(path) ?? null;
    const newest = rows.reduce((max, row) => Math.max(max, Date.parse(row.updatedAt) || 0), 0);
    return {
      path,
      // 组头/新建会话用的 cwd：未分类组是空串，`workspaceHeader("")` 会给占位文案
      cwd: path,
      rows: rows.slice().sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)),
      sessions: stat && Number.isFinite(Number(stat.sessions)) ? Number(stat.sessions) : null,
      live: stat && Number.isFinite(Number(stat.live)) ? Number(stat.live) : null,
      lastUsedAt: stat?.lastUsedAt ?? (newest ? new Date(newest).toISOString() : null),
    };
  });
  return sortWorkspaceGroups(groups, ctx.mode ?? DEFAULT_WORKSPACE_SORT, ctx);
}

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

/** 排序键文案：无障碍名 = `排序：<label>`，tooltip 写清三档与当前档。 */
export function applyWorkspaceSortButton() {
  const btn = $("btn-sort-workspaces");
  if (!btn) return;
  const mode = workspaceSortModeOf(state.workspaceSortMode);
  btn.setAttribute("aria-label", workspaceSortLabel(mode));
  btn.title = `${workspaceSortLabel(mode)}（点一下切换：最近活跃 / 客户端交互 / 工作区体积）`;
  btn.dataset.mode = mode;
}

/** 当前会话所在工作区（归一化后）；没有会话/没有 cwd 返回 ""（「未分类」组永远不是 active）。 */
function activeWorkspacePath() {
  const row = state.sessions.find((s) => s.id === state.sessionId);
  return normalizeWorkspacePath(row?.cwd ?? state.session?.cwd ?? "");
}

/**
 * 会话列表分页（lane A/C）：首屏 `FIRST_PAGE_LIMIT`（40 行，慢网下小响应），服务端回 `{sessions,total,truncated}`；
 * `older=true` 用已载入最后一行的 `updatedAt` 当 `before` 游标，追加更早一页。
 * 服务端 total 是全局数（不受 limit/before 影响），所以「还有更早」由 total 判定，
 * 不用「返回条数 < limit」去猜（那会把最后一页误判成还有）。
 * 工作区汇总（W2）与首屏会话**同一个 Promise.all**：两请求共享服务端 3s 扫描缓存，
 * 增量 < 2 ms（WEB-AUDIT 5-W6）；拉不到就 `.catch(() => null)` 降级，不挡聊天。
 */
export async function loadSessions({ older = false } = {}) {
  if (older && state.sessionsLoadingOlder) return;
  if (older) state.sessionsLoadingOlder = true;
  try {
    const query = older
      ? olderSessionsQuery(lastSessionCursor(state.sessions), 200, { hideEmpty: true })
      : olderSessionsQuery(null, FIRST_PAGE_LIMIT, { hideEmpty: true });
    const [data, workspaceData, liveData] = await Promise.all([
      api(query),
      // 组头会话数必须与列表同一口径（都不含空会话），否则会出现「有 N 个会话」却列不出一行的组
      older ? null : api("/v1/workspaces?limit=2000&hide_empty=1").catch(() => null),
      api("/v1/sessions?live=1").catch(() => null),
    ]);
    const incoming = data?.sessions ?? [];
    seedReadAt(incoming);
    if (!older) {
      state.sessions = incoming;
      state.workspaces = Array.isArray(workspaceData?.workspaces) ? workspaceData.workspaces : [];
    } else {
      const before = state.sessions.length;
      state.sessions = mergeSessionPages(state.sessions, incoming);
      // 游标卡住（返回的行都已载入）时停掉翻页，避免连点打同一页
      if (state.sessions.length === before) state.sessionTruncated = false;
    }
    if (Array.isArray(liveData?.sessions)) state.liveSessions = liveData.sessions;
    state.sessionTotal = Number.isFinite(Number(data?.total)) ? Number(data.total) : state.sessions.length;
    if (typeof data?.truncated === "boolean") state.sessionTruncated = data.truncated;
    renderDrawer();
  } finally {
    if (older) state.sessionsLoadingOlder = false;
  }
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
 * 组里有没有活跃会话（组头绿点用）：live 进程 / 续行中 / 当前会话正在生成。
 * 当前会话的 streaming 是内存态（比 `/v1/sessions` 快照新），所以单独判它。
 */
function groupHasActive(group) {
  if (!group.cwd) return false;
  if (state.liveSessions.some((row) => normalizeWorkspacePath(row.cwd) === group.cwd)) return true;
  return group.rows.some((row) =>
    row.id === state.sessionId ? state.streaming || row.live === true : Boolean(row.live) || row.lastStatus === "running",
  );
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

/**
 * 抽屉行的血缘徽标（r6-compat lane C-W；契约 `.pi/plans/r6-compat/PLAN.md` §3.1）。
 * 文案一律由 `model.js#lineageBadge` 定（单测在 test/web-model.mjs），这里只造 DOM + 点击：
 * - 父徽标（`⇄ 交棒自 <父>` / `⑂ 派生自 <父>`，pi 头的边带「（TUI）」）⇒ 点它切到父会话；
 * - 子徽标（`⇄ 交棒给 N` / `⑂ 派生出 N`）⇒ 点它就地展开子会话清单（≤5 条 + 「还有 N 个」）；
 * - 没有血缘的行返回 null：不画空行、也不画占位。
 * @param {any} row `/v1/sessions` 行（含嵌套 `lineage`）
 * @returns {HTMLElement|null}
 */
function buildLineageLine(row) {
  // 子边的 `relation` 契约里不单给：父会话行（自己没有父边）按子行的关系取，问不到再兜底 fork
  const childRelationOf = (id) => state.sessions.find((r) => r.id === id)?.lineage?.relation ?? null;
  const badge = lineageBadge(row.lineage, { childRelationOf });
  if (!badge) return null;
  const wrap = document.createElement("div");
  wrap.className = "session-lineage";
  if (badge.parent) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "lineage-chip" + (badge.parent.tui ? " tui" : "");
    chip.dataset.act = "lineage-parent";
    chip.dataset.lineageId = badge.parent.id;
    chip.textContent = badge.parent.text;
    chip.title = `打开父会话 ${badge.parent.id}`;
    chip.addEventListener("click", (event) => {
      event.stopPropagation();
      openSession(badge.parent.id);
    });
    wrap.append(chip);
  }
  if (badge.children) {
    const open = state.expandedLineage.has(row.id);
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "lineage-chip children";
    chip.dataset.act = "lineage-children";
    chip.dataset.lineageId = row.id;
    chip.textContent = `${badge.children.text} ${open ? "▴" : "▾"}`;
    chip.setAttribute("aria-expanded", String(open));
    chip.title = open ? "收起子会话清单" : "展开子会话清单";
    chip.addEventListener("click", (event) => {
      event.stopPropagation();
      if (open) state.expandedLineage.delete(row.id);
      else state.expandedLineage.add(row.id);
      renderDrawer();
    });
    wrap.append(chip);
    if (open) {
      const list = document.createElement("div");
      list.className = "lineage-children";
      const shown = badge.children.ids.slice(0, LINEAGE_CHILD_SHOW_MAX);
      for (const childId of shown) {
        const link = document.createElement("button");
        link.type = "button";
        link.className = "lineage-child";
        link.dataset.lineageId = childId;
        link.textContent = rowLabel(childId);
        link.title = `打开子会话 ${childId}`;
        link.addEventListener("click", (event) => {
          event.stopPropagation();
          openSession(childId);
        });
        list.append(link);
      }
      const rest = lineageChildRestText(shown.length, badge.children.count);
      if (rest) {
        const more = document.createElement("span");
        more.className = "lineage-rest";
        more.textContent = rest;
        list.append(more);
      }
      wrap.append(list);
    }
  }
  return wrap;
}

export function renderDrawer() {
  const list = $("session-list");
  list.textContent = "";
  const needle = state.search.trim().toLowerCase();
  const filtered = needle
    ? state.sessions.filter((s) =>
        [s.name, s.preview, s.cwd].filter(Boolean).some((v) => String(v).toLowerCase().includes(needle)),
      )
    : state.sessions;

  if (!filtered.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = needle ? "没有匹配的会话" : "还没有会话，下面新建一个";
    list.append(empty);
  }

  let groupIndex = 0;
  // home 从 cwd 里认（对齐安卓 guessHome）：网页拿不到服务端 home，认不出来就按原路径画
  const home = guessHome(state.sessions.map((s) => s.cwd));
  // W1：搜索态不截断（对齐安卓 `searchQuery.isBlank()` 的反面）；
  // `state.expandedGroups` 是内存态，刷新页面回到截断态（与安卓导航式二级页的差异见 WEB-AUDIT P1-2）。
  const searching = Boolean(needle);
  const activePath = activeWorkspacePath();
  // ui-r18 T3（X7）：三档排序都走纯函数；上一版组序作为平手兜底（新组不插队）。
  const sortCtx = {
    mode: state.workspaceSortMode,
    activePath,
    recentWorkspaces: state.recentWorkspaces,
    previousOrder: state.workspaceOrder,
  };
  applyWorkspaceSortButton();
  const visiblePaths = [];
  for (const group of groupSessions(filtered, state.workspaces, sortCtx)) {
    visiblePaths.push(group.path);
    // 分组头可折叠（R8-F3）：状态按 cwd 存 localStorage，刷新后保持；「未分类」组同权
    // （它的 cwd 是空串，`workspaceHeader("")` 给「(未知工作区)」占位文案）。
    const rowsId = `group-rows-${(groupIndex += 1)}`;
    const groupLabel = group.cwd || "未分类";
    // 组头数字口径 = 服务端 `sessions`（磁盘行数）；接口不可达才退回本地行数。
    // 两者不混用、不相加（`sessions + live` 会双计在跑的已落盘会话）。
    const groupTotal = group.sessions ?? group.rows.length;
    const { name: groupName, path: groupPath } = workspaceHeader(group.cwd, home);
    const head = document.createElement("div");
    head.className = "group-title";
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "group-toggle";
    toggle.dataset.cwd = group.cwd;
    toggle.setAttribute("aria-controls", rowsId);
    const cwd = document.createElement("span");
    cwd.className = "cwd";
    // 组头文案 = 名称 + `~` 缩写路径（对齐安卓 WorkspaceHeader）；以前是整条绝对路径大写
    cwd.textContent = groupName;
    cwd.title = groupLabel;
    const path = document.createElement("span");
    path.className = "cwd-path";
    path.textContent = groupPath;
    path.title = groupLabel;
    const count = document.createElement("span");
    count.className = "count";
    count.textContent = groupCollapsedText(groupTotal);
    // 折叠组的活跃标识（用户反馈）：组里只要有 live / 正在生成的会话，就在组头留一个绿点，
    // 否则整个工作区收起后完全看不出「里面有东西在跑」。展开态也显示（同一份判据，不另算）。
    const activeDot = document.createElement("span");
    activeDot.className = "group-live";
    activeDot.hidden = !groupHasActive(group);
    activeDot.title = "该工作区有活跃会话";
    activeDot.setAttribute("aria-label", "该工作区有活跃会话");
    toggle.append(cwd, path, count, activeDot);
    // 同一仓库直接开新会话：不再弹「再选一次工作区」的表单（目标 cwd 已知）
    const add = document.createElement("button");
    add.type = "button";
    add.className = "group-new";
    add.textContent = "＋";
    add.title = `在 ${groupLabel} 新建会话`;
    add.setAttribute("aria-label", `在 ${groupLabel} 新建会话`);
    add.addEventListener("click", (event) => {
      event.stopPropagation();
      newSessionIn(group.cwd);
    });
    // 工作区组头 ⋮（对齐安卓工作区长按菜单）：复用 openMenuAt(anchor) 定点定位
    const more = document.createElement("button");
    more.type = "button";
    more.className = "group-more";
    more.textContent = "⋮";
    more.dataset.cwd = group.cwd;
    more.title = `${groupName} 更多操作`;
    more.setAttribute("aria-label", `${groupName} 更多操作`);
    more.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleGroupMenu(more);
    });
    head.append(toggle, add, more);
    list.append(head);

    const rows = document.createElement("div");
    rows.className = "session-group";
    rows.id = rowsId;
    const applyCollapsed = (collapsed) => {
      toggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
      toggle.title = collapsed ? `展开 ${groupLabel}（${groupCollapsedText(groupTotal)}）` : `折叠 ${groupLabel}`;
      rows.hidden = collapsed;
    };
    applyCollapsed(state.collapsedGroups.includes(group.cwd));
    toggle.addEventListener("click", () => {
      // ui-r18 T3（X7）：点组头 = 一次客户端交互（interaction 档会把它提到前面）。
      if (group.cwd) state.recentWorkspaces = touchRecentWorkspace(state.recentWorkspaces, group.cwd);
      state.collapsedGroups = toggleCollapsedGroup(state.collapsedGroups, group.cwd);
      store(STORE_KEYS.collapsedGroups, JSON.stringify(state.collapsedGroups));
      applyCollapsed(state.collapsedGroups.includes(group.cwd));
    });
    list.append(rows);

    // 预览分档（W1）：`total` 用本地 rows.length（本组实际能显示的行），与服务端的组头总数不是一个口径；
    // active = 当前会话就在这一组（「未分类」组永远不是 active，对齐安卓 `isNotBlank()` 短路）。
    const active = Boolean(group.cwd) && group.cwd === activePath;
    const limit = state.expandedGroups.has(group.cwd)
      ? Infinity
      : workspacePreviewLimit(group.rows.length, active);
    const truncated = !searching && group.rows.length > limit;
    const shown = truncated ? group.rows.slice(0, limit) : group.rows;

    for (const row of shown) {
      const marks = sessionIndicator(row, {
        readAtMs: state.readAt[row.id] ?? 0,
        isCurrent: row.id === state.sessionId,
      });
      const item = document.createElement("div");
      item.className =
        "session-item" +
        (row.id === state.sessionId ? " active" : "") +
        (marks.unread ? " unread" : "");
      // 状态点（对齐安卓抽屉三态）：进行中=绿脉冲、完成未读=蓝点；都没有就不占位
      const mark = document.createElement("span");
      mark.className = "session-mark" + (marks.streaming ? " streaming" : "");
      mark.hidden = !marks.streaming && !marks.unread;
      mark.title = marks.streaming ? "正在生成" : "有未读更新";
      mark.setAttribute("aria-label", mark.title);
      const body = document.createElement("div");
      body.className = "session-body";
      const name = document.createElement("div");
      name.className = "name";
      name.textContent = rowTitle(row);
      const line = document.createElement("div");
      line.className = "line";
      const badge = document.createElement("span");
      badge.className = "badge" + (row.live ? " live" : "");
      badge.textContent = marks.streaming ? "生成中" : row.live ? "运行中" : formatTime(row.updatedAt);
      line.append(badge, document.createTextNode(` ${row.preview || ""}`));
      // `session_added` 刚插进来的行：挂 `new` 徽标 30s（`NEW_BADGE_MS`，过期由定时器重画）
      if (newRowBadge(state.newRows.get(row.id))) {
        const fresh = document.createElement("span");
        fresh.className = "badge new";
        fresh.textContent = "new";
        fresh.title = "刚刚出现的新会话";
        line.append(document.createTextNode(" "), fresh);
      }
      body.append(name, line);
      const lineageLine = buildLineageLine(row);
      if (lineageLine) body.append(lineageLine);
      // 会话行 ⋮（W3）：stopPropagation，点它不触发打开会话
      const rowMore = document.createElement("button");
      rowMore.type = "button";
      rowMore.className = "session-more";
      rowMore.textContent = "⋮";
      rowMore.title = `${name.textContent} 更多操作`;
      rowMore.setAttribute("aria-label", rowMore.title);
      rowMore.addEventListener("click", (event) => {
        event.stopPropagation();
        toggleSessionMenu(rowMore, row.id);
      });
      item.append(mark, body, rowMore);
      item.addEventListener("click", () => openSession(row.id));
      rows.append(item);
    }

    if (truncated) {
      // 被截断的组尾部一个入口：点开就地展开**本组**（内存态），其它组仍然截断
      const all = document.createElement("button");
      all.type = "button";
      all.className = "show-all";
      all.textContent = `显示全部 ${group.rows.length} 个会话`;
      all.addEventListener("click", () => {
        state.expandedGroups.add(group.cwd);
        renderDrawer();
      });
      rows.append(all);
    }
  }
  // ui-r18 T3：记下本次组序，下次渲染作为三档的「上一版相对位置」（新组不插队）。
  state.workspaceOrder = visiblePaths;

  const datalist = $("cwd-options");
  datalist.textContent = "";
  for (const cwd of [...new Set(state.sessions.map((s) => s.cwd).filter(Boolean))]) {
    const option = document.createElement("option");
    option.value = cwd;
    datalist.append(option);
  }

  // 列表被截断时的可见提示 + 「加载更早」入口（不依赖搜索结果，搜索时隐藏避免误导）
  const older = $("btn-load-older");
  if (older) {
    const more = !needle && hasOlderSessions(state.sessionTotal, state.sessions.length);
    older.hidden = !more;
    older.disabled = state.sessionsLoadingOlder;
    older.textContent = state.sessionsLoadingOlder
      ? "加载中…"
      : `加载更早（${state.sessions.length}/${state.sessionTotal}）`;
  }
  // 行集变了 ⇒ 面包屑可能补齐了更上层祖先（父会话行刚载入）
  renderSessionCrumbs();
}

// ---------- 会话切换 ----------

/**
 * 顶栏 `#session-sub` 的状态文字。面包屑是它的**兄弟节点**（`#session-crumbs`），
 * 所以状态文字一律写 `#session-sub-text`，不能 `textContent =` 掉整行（那会把面包屑一起清掉）。
 */
export function setSubText(text) {
  const el = $("session-sub-text");
  if (el) el.textContent = text ?? "";
}

/**
 * 顶栏血缘面包屑（r6-compat lane C-W）：`祖先 › 父 › 当前`，最多 3 段、更多祖先折叠成行首 `…`。
 * 父链完全由抽屉里已载入行的 `lineage.parentId` 走（`model.js#lineageCrumbs` 是纯函数），
 * 每段可点跳转（当前段是纯文本，不冒充链接）。没有父链 ⇒ 整块 `hidden`，不占行高。
 */
export function renderSessionCrumbs() {
  const box = $("session-crumbs");
  if (!box) return;
  box.textContent = "";
  const crumbs = lineageCrumbs(state.sessionId, (id) => state.sessions.find((r) => r.id === id));
  box.hidden = crumbs.length === 0;
  if (!crumbs.length) return;
  crumbs.forEach((seg, i) => {
    if (i) box.append(document.createTextNode("›"));
    if (seg.ellipsis || !seg.id) {
      const dots = document.createElement("span");
      dots.className = "crumb-ellipsis";
      dots.textContent = seg.label;
      box.append(dots);
      return;
    }
    if (seg.current) {
      const cur = document.createElement("span");
      cur.className = "crumb current";
      cur.setAttribute("aria-current", "page");
      cur.textContent = seg.label;
      box.append(cur);
      return;
    }
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "crumb";
    btn.dataset.crumbId = seg.id;
    btn.textContent = seg.label;
    btn.title = `跳到 ${seg.id}`;
    btn.addEventListener("click", () => {
      openSession(seg.id);
    });
    box.append(btn);
  });
}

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

export async function openSession(id) {
  state.sessionId = id;
  // ui-r18 T3（X7）：切会话 = 一次客户端交互 ⇒ 把该会话的工作区提到交互顺序最前。
  const row = state.sessions.find((r) => r.id === id);
  if (row?.cwd) state.recentWorkspaces = touchRecentWorkspace(state.recentWorkspaces, normalizeWorkspacePath(row.cwd));
  // 抽屉里没有这一行（刚建的空会话被隐藏 / 还没落盘）：消息落地后重拉一次列表（见 user_message）
  state.sessionRowMissing = !state.sessions.some((row) => row.id === id);
  // 草稿换成这条会话的副本（F7）：先把上一个键的输入落盘，再载入这里（新建的会话是空草稿）
  switchDraft(draftKeyOf(id, null));
  // 切换会话前清掉旧消息上的增量节流定时器（否则会把已经丢弃的 item 再 patch 一次）
  for (const it of state.items) if (it.flushTimer) clearTimeout(it.flushTimer);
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
  connectStream();
  refreshStats();
  loadThinking(id).catch(() => {});
  // 全局检查点（刻度）：与历史分页并行拉，晚到也不影响首屏
  loadMarks(id).catch(() => {});
  // 会话列表不在这里重拉：start() 已经拉过，改名/新建走 session_renamed 事件与对应入口。
}

/** 会话列表入口：新建、刷新、加载更早、搜索（由 app.js#wire 调用）。 */
export function bindSessions() {
  $("btn-new").addEventListener("click", () => newSessionIn(state.session?.cwd ?? null));
  // 折叠态图标栏（56px）：与侧栏内同名入口等价，没入口就不存在
  $("btn-rail-new").addEventListener("click", () => newSessionIn(state.session?.cwd ?? null));
  $("btn-refresh").addEventListener("click", () => refreshSessionList());
  // ui-r18 T3（X7）：工作区排序三档（最近活跃 / 客户端交互 / 工作区体积）循环切换。
  loadWorkspaceSortMode();
  applyWorkspaceSortButton();
  $("btn-sort-workspaces").addEventListener("click", () => cycleWorkspaceSortMode());
  $("btn-new-session-toggle").addEventListener("click", () => setNewSessionOpen($("new-session").hidden));
  // 会话列表「加载更早」：before=已载入最后一行 updatedAt
  $("btn-load-older").addEventListener("click", () => loadSessions({ older: true }).catch((err) => toast(`加载失败：${err.message}`)));
  $("session-search").addEventListener("input", (event) => {
    state.search = event.target.value;
    renderDrawer();
  });
}
