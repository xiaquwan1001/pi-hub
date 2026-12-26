// 抽屉渲染：工作区分组 / 会话行 + 血缘徽标 / 顶栏状态文字与面包屑（只造 DOM，不碰会话生命周期）。
// 为什么单独一个文件：拆前 sessions.js 829 行已顶到 800 行模块门（decouple-r4）——「怎么把抽屉画出来」
// 与「会话怎么加载/切换/已读」是两件事，渲染搬出来，sessions.js 只剩会话生命周期。
import { $, STORE_KEYS, state, store } from "./state.js";
import {
  DEFAULT_WORKSPACE_SORT, groupCollapsedText, guessHome, hasOlderSessions, LINEAGE_CHILD_SHOW_MAX, lineageBadge,
  lineageChildRestText, lineageCrumbs, newRowBadge, normalizeWorkspacePath, newestUnreadIdsByWorkspace, commitRecentActivity,
  sortGroupRows, notifyTagOf, sessionBadgeText, sessionIndicator, shortSessionId, sortWorkspaceGroups, toggleCollapsedGroup,
  touchRecentWorkspace, workspaceHeader, workspacePreviewLimit, workspaceSortLabel, workspaceSortModeOf,
} from "./model.js";
import {
  hasOlderWorkspaces,
  inactiveSectionTitle,
  inactiveWorkspaceGroups,
  initialWorkspaceOrder,
  serializeWorkspaceOrder,
  workspaceHitGroups,
  workspaceIsInactive,
  workspaceOlderLabel,
  workspaceOnlyGroups,
  workspaceHotZone,
} from "./workspaces.js";
// dispatch-r9 R1 / dispatch-r11 W2：`olderBannerVisible` 是一级提示行显隐判据；组内三态判据 `groupPageOf/groupHasOlderSessions` 同属分页纯函数面。直连叶子模块而不是经 model.js 转出（model.js 已顶 800 行模块门，见 web-modules S2）。
import { groupHasOlderSessions, groupOlderLabel, groupPageOf, olderBannerVisible } from "./model-view.js";
// D11（dispatch-r14 W-MULTI）：会话行多选态的视觉挂载（独立叶子模块，避免 drawer↔selection 成环）。
import { decorateSessionRow } from "./selection-view.js";
// dispatch-r14 W-PIN：固定会话/工作区在抽屉内稳定置顶（纯逻辑在 pins.js，对齐安卓 Pins.kt）。
import { pinnedFirst } from "./pins.js";
// workspace-groups-r1：工作区自定义分组（本地偏好，纯逻辑在 workspace-groups.js，对齐安卓 WorkspaceGroups.kt）。
import {
  ALL_GROUP_TAB,
  resolveGroupTab,
  workspaceGroupTabs,
  workspaceInGroupTab,
} from "./workspace-groups.js";
import { getLocale, t } from "./i18n.js";
import { renderMigratedSection } from "./migrated-view.js";
import { buildEmptyGroupCard } from "./group-empty-card.js";
import { bindLongPress } from "./anchored-popup.js";
import { formatDateParts, relativeTimeSlot } from "./locale-format.js";
// B-3（platform-intent-r1）：组头指示器判据在模型层叶子 model-indicator.js（A6 DOM-free）；
// 这里只调用，并 re-export 保留既有导入方（live-status.js / 单测）兼容。
import { groupIndicator, workspaceGroupTabIndicator } from "./model-indicator.js";
export { groupHasActive, groupHasUnread, groupIndicator, workspaceGroupTabIndicator } from "./model-indicator.js";
// 上行回调（打破 import 环）：这些函数住在更上层（会话生命周期 / 动作 / 弹层）的模块里，
// 静态 import 会成环，改由 app.js 在 boot() 之前用 link() 注入；模块内的调用写法与普通函数完全一致。
let openSession, newSessionIn, toggleGroupMenu, toggleSessionMenu, toggleSessionSelection, cleanPlaceholders;
/** 由 app.js 装配：把上层模块的函数注入本模块（boot() 之前一定调用过）。 */
export function link(deps) {
  ({ openSession, newSessionIn, toggleGroupMenu, toggleSessionMenu, toggleSessionSelection, cleanPlaceholders } = deps);
}
// ---------- 抽屉搜索 ----------
// 搜索命中判据与有界补拉纯函数在 drawer-search.js（叶子模块，node 可单测）；
// 这里只调用并转出（sessions.js 与测试仍从 drawer.js 取同一批导出）。
import {
  initialSearchBackfill,
  nextSearchBackfill,
  recordSearchBackfillPage,
  searchRowMatches,
  searchablePreview,
  SEARCH_BACKFILL_DEBOUNCE_MS,
  SEARCH_BACKFILL_MAX_PAGES,
  SEARCH_BACKFILL_MAX_ROWS,
  SEARCH_BACKFILL_PAGE_SIZE,
  SEARCH_BACKFILL_ZERO_STREAK_STOP,
} from "./drawer-search.js";
export {
  initialSearchBackfill,
  nextSearchBackfill,
  recordSearchBackfillPage,
  searchRowMatches,
  searchablePreview,
  SEARCH_BACKFILL_DEBOUNCE_MS,
  SEARCH_BACKFILL_MAX_PAGES,
  SEARCH_BACKFILL_MAX_ROWS,
  SEARCH_BACKFILL_PAGE_SIZE,
  SEARCH_BACKFILL_ZERO_STREAK_STOP,
} from "./drawer-search.js";
/** 会话行的更新时间：24h 内走相对时间分档（`locale-format.js#relativeTimeSlot`），更早走日期时刻模板。 */
export function formatTime(iso) {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const slot = relativeTimeSlot(Date.now() - ts);
  if (slot.slot === "justNow") return t("time.justNow");
  if (slot.slot === "minutes") return t("time.minutesAgo", { n: slot.n });
  if (slot.slot === "hours") return t("time.hoursAgo", { n: slot.n });
  return t("time.dateFormat", { ...formatDateParts(ts, getLocale()) });
}
/***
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
/*** 会话行的短标签（血缘徽标 / 交棒 toast 共用）：`rowTitle` 截到 20 字。
 * dispatch-r8：导出给 app.js 的 handoff toast 用（同一份行标题口径），不要各自再写一份。 */
export function rowLabel(id, row = null) {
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
      rows: workspaceSortModeOf(ctx.mode) === "recent"
        ? pinnedFirst(sortGroupRows(rows, ctx), state.pinnedSessions, (row) => row.id)
        : pinnedFirst(rows.slice().sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)), state.pinnedSessions, (row) => row.id),
      sessions: stat && Number.isFinite(Number(stat.sessions)) ? Number(stat.sessions) : null,
      live: stat && Number.isFinite(Number(stat.live)) ? Number(stat.live) : null,
      lastUsedAt: stat?.lastUsedAt ?? (newest ? new Date(newest).toISOString() : null),
    };
  });
  return sortWorkspaceGroups(groups, ctx.mode ?? DEFAULT_WORKSPACE_SORT, ctx);
}
/** 排序键文案：无障碍名 = `排序：<label>`，tooltip 写清三档与当前档。
 * dispatch-r12 §1.2d：按钮本身只留图标（去掉常驻长文案），文案单一真源仍是 `workspaceSortLabel(mode)`；
 * 切换时由 `sessions.js#cycleWorkspaceSortMode` 弹短暂气泡提示当前档位（约 1.5s）。 */
export function applyWorkspaceSortButton() {
  const btn = $("btn-sort-workspaces");
  if (!btn) return;
  const mode = workspaceSortModeOf(state.workspaceSortMode);
  const label = workspaceSortLabel(mode);
  btn.setAttribute("aria-label", label);
  btn.title = t("drawer.sortTitle", { label });
  btn.dataset.mode = mode;
}
/** 当前会话所在工作区（归一化后）；没有会话/没有 cwd 返回 ""（「未分类」组永远不是 active）。 */
function activeWorkspacePath() {
  const row = state.sessions.find((s) => s.id === state.sessionId);
  return normalizeWorkspacePath(row?.cwd ?? state.session?.cwd ?? "");
}
/**
 * 抽屉行的血缘徽标（r6-compat lane C-W；契约 `docs/archive/r6-compat/PLAN.md` §3.1）。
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
    chip.title = t("drawer.openParent", { id: badge.parent.id });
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
    chip.title = open ? t("drawer.collapseChildren") : t("drawer.expandChildren");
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
        link.title = t("drawer.openChild", { id: childId });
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
/**
 * 抽屉列表的事件委托 + 「按住」跟踪：由 sessions.js#bindSessions 调一次（只绑一次，wire 层装配）。
 *
 * 为什么是委托：`renderDrawer()` 每次都 `#session-list.textContent = ""` 整棵重画，挂在行上的监听
 * 会跟着节点一起消失。稳定的是容器本身（index.html 里的 `#session-list` 不换），所以监听只绑它一个，
 * 行元素只写 `data-cwd` / `data-id`。在抽屉外（关着、没渲染）不可能误触发：委托挂在容器上，
 * 不是 `document`。
 */
let rowPressFired = false;
/** B-20（R-6）：行长按 / 组头长按（计时候选在 anchored-popup.js#bindLongPress，>= 400ms 与点 ⋮ 同目标）。 */
function onListLongPress(info) {
  const target = info.target;
  const row = target?.closest?.(".session-item") ?? null;
  const anchor = row ? row.querySelector(".session-more") : target?.closest?.(".group-title")?.querySelector(".group-more") ?? target?.closest?.(".group-more");
  if (!anchor || (row && state.sessionSelection)) return;
  rowPressFired = true;
  if (row) toggleSessionMenu(anchor, row.dataset.id ?? null);
  else toggleGroupMenu(anchor);
}
export function bindDrawerList() {
  // 按住期间的重建顺延（见 renderDrawer 首段）：捕获阶段记「有指针按着」。
  addEventListener("pointerdown", () => {
    pointerPressed = true;
  }, true);
  addEventListener("pointerup", releasePointerPress, true);
  addEventListener("pointercancel", releasePointerPress, true);
  $("session-list").addEventListener("click", onSessionListClick);
  bindLongPress($("session-list"), ".session-item, .group-title", onListLongPress, {
    enabled: (target) => !(target?.closest?.(".session-item") && state.sessionSelection),
  });
}
/** 抽屉列表里的点击：从 `event.target` 往上找最近的那一种行元素（行内 ⋮ 优先于整行）。 */
function onSessionListClick(event) {
  if (rowPressFired) { rowPressFired = false; return; }
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;
  const add = target.closest(".group-new");
  if (add) {
    event.stopPropagation();
    newSessionIn(add.dataset.cwd);
    return;
  }
  const groupMore = target.closest(".group-more");
  if (groupMore) {
    event.stopPropagation();
    toggleGroupMenu(groupMore);
    return;
  }
  const more = target.closest(".session-more");
  if (more) {
    event.stopPropagation();
    toggleSessionMenu(more, more.dataset.id);
    return;
  }
  const all = target.closest(".show-all");
  if (all) {
    // dispatch-r11 W2：组内「加载更早会话」由 sessions.js#bindSessions 的组内委托发 cwd 分页请求
    if (all.classList.contains("group-older")) return;
    state.expandedGroups.add(all.dataset.cwd ?? "");
    renderDrawer();
    return;
  }
  const item = target.closest(".session-item");
  if (!item) return;
  // D11（dispatch-r14 W-MULTI）：多选态下单击 = 选中/取消（不打开会话，不抢其它语义）
  if (state.sessionSelection) toggleSessionSelection(item.dataset.id);
  else openSession(item.dataset.id);
}
/**
 * 按住跟踪的真因：一次点击的 pointerdown→pointerup 之间把按下目标从文档里摘掉，浏览器就**根本不派发**
 * click（Firefox/Blink 一致；实测见 `test/web-new-session.mjs` 的 H2 对照：换节点后 click 0 次，连
 * `document` 都收不到）。现实里这样的窗口每个都会点击丢：`openDrawer()` → `loadSessions()` 的首次画，
 * 以及会话在跑时每条 `user_message` 触发的 400ms 重建（sessions.js#noteCurrentRead）。
 * 所以按住期间只记一笔，抬起来再补画 —— 委托保证监听不丢，这条保证事件不丢，两者缺一不可。
 */
let pointerPressed = false;
let renderDeferred = false;
/** 抬起/取消：补画一次被顺延的渲染。`setTimeout` 不能省：这次 pointerup 之后浏览器还要在同一个任务里
 *  派发 click，同步重建会把刚救回来的 click 再摘掉一次。 */
function releasePointerPress() {
  if (!pointerPressed) return;
  pointerPressed = false;
  if (!renderDeferred) return;
  renderDeferred = false;
  setTimeout(renderDrawer, 0);
}
/** 抽屉「已标记不活跃」折叠段的本屏展开态：默认收起，不写长期 prefs；搜索非空时强制展开。 */
let inactiveSectionExpanded = false;
/**
 * 分组切换条（workspace-groups-r1 + web-group-ux-r1 + web-group-ux-r2）：`未分组` + 自定义组（按序）+ 末尾「＋ 新建分组」按钮。
 * 「未分组」只列未归属任何自定义分组的工作区（已归属分组的不再重复出现在它里面），不画旧的未分组 chip。
 * 选中态自定义组 chip 右侧带 ⋯（D3，aria-label=管理分组「name」，点开同一锚定菜单，不切换 tab）。
 * 只造 DOM；点击由 sessions.js#bindSessions 在稳定容器上委托；⋯ / 右键 / 长按由 group-dialog.js 接线。
 * 每个 chip 可挂状态指示点（与组头同一把尺子，不自动切 tab）：组内有活跃会话 → 蓝点；
 * 否则有已完成未读 → 绿点（活跃压过未读）。
 */
function renderGroupTabs({ searching }) {
  const host = $("workspace-group-tabs");
  if (!host) return;
  host.textContent = "";
  host.hidden = Boolean(searching);
  if (searching) return;
  const tabs = workspaceGroupTabs(state.workspaceGroups);
  const current = resolveGroupTab(state.workspaceGroups, state.activeWorkspaceGroupTab);
  const indicatorCtx = {
    rows: state.sessions,
    liveSessions: state.liveSessions,
    sessionId: state.sessionId,
    streaming: state.streaming,
    readAtMs: state.readAt,
    currentId: state.sessionId,
  };
  for (const tab of tabs) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "group-tab" + (tab.id === current ? " active" : "");
    btn.dataset.groupTab = tab.id;
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", tab.id === current ? "true" : "false");
    btn.setAttribute("aria-pressed", tab.id === current ? "true" : "false");
    const group = tab.kind === "all" ? null : state.workspaceGroups.find((g) => g.id === tab.id);
    if (tab.kind === "all") btn.textContent = t("drawer.groupAll");
    else btn.textContent = group?.name ?? tab.id;
    const indicator = workspaceGroupTabIndicator(state.workspaceGroups, tab.id, indicatorCtx);
    if (indicator !== "none") {
      const dot = document.createElement("span");
      dot.className = "group-tab-dot " + (indicator === "unread" ? "unread" : "active");
      dot.setAttribute("role", "img");
      dot.title = t(indicator === "unread" ? "liveStatus.groupUnread" : "liveStatus.groupActive");
      dot.setAttribute("aria-label", dot.title);
      btn.append(dot);
    }
    host.append(btn);
    if (group && tab.id === current) {
      const more = document.createElement("button");
      more.type = "button";
      more.className = "group-tab-more";
      more.dataset.groupTabMore = tab.id;
      more.textContent = "⋯";
      const moreLabel = t("drawer.groupManageNamed", { name: group.name });
      more.title = moreLabel;
      more.setAttribute("aria-label", moreLabel);
      more.setAttribute("aria-haspopup", "menu");
      host.append(more);
    }
  }
  const create = document.createElement("button");
  create.type = "button";
  create.className = "group-tab group-tab-create";
  create.textContent = t("drawer.groupCreateChip");
  create.title = t("drawer.groupCreate");
  create.setAttribute("aria-label", t("drawer.groupCreate"));
  host.append(create);
}
export function renderDrawer() {
  if (pointerPressed) {
    renderDeferred = true;
    return;
  }
  renderDeferred = false;
  const list = $("session-list");
  list.textContent = "";
  const needle = state.search.trim().toLowerCase();
  // 命中判据只有一份（`searchRowMatches`）：补拉页的「新增命中」计数必须与这里同口径。
  // 非搜索态也把已移动/已删除工作区的旧会话行滤掉（服务端带 cwdExists=false）；旧服务端缺字段 = 不滤。
  const filtered = needle ? state.sessions.filter((s) => searchRowMatches(s, needle)) : state.sessions.filter((s) => s?.cwdExists !== false);
  let groupIndex = 0;
  // home 从 cwd 里认（对齐安卓 guessHome）：网页拿不到服务端 home，认不出来就按原路径画
  const home = guessHome(state.sessions.map((s) => s.cwd));
  // W1：搜索态不截断（对齐安卓 `searchQuery.isBlank()` 的反面）；
  // `state.expandedGroups` 是内存态，刷新页面回到截断态（与安卓导航式二级页的差异见 WEB-AUDIT P1-2）。
  const searching = Boolean(needle);
  const activePath = activeWorkspacePath();
  // workspace-groups-r1：搜索态忽略/隐藏分组 tab（搜索跨全部分组，G4）；非搜索态把选中 tab 归一化。
  const groupTab = searching ? ALL_GROUP_TAB : resolveGroupTab(state.workspaceGroups, state.activeWorkspaceGroupTab);
  // 最近活跃：只在绿色正式汇报出现/更新时提升（工作/工具调用不跳）；其余两档不入此状态。
  const recent = commitRecentActivity(state.recentActivity, state.sessions, { readAtMs: state.readAt, currentId: state.sessionId });
  state.recentActivity = recent.state;
  // 升级后首次加载 / 没有持久交互历史时：上一版组序用「体积优先」初始序预热（与安卓同口径），
  // 不复用空表退回 path 字典序（否则 `~/.../pi-2860-*` 这类零星测试工作区会顶到高频真实工作区前）。
  const previousOrder = state.workspaceOrder.length > 0
    ? state.workspaceOrder
    : initialWorkspaceOrder(state.workspaces, state.sessions);
  const sortCtx = {
    mode: state.workspaceSortMode, activePath,
    recentWorkspaces: state.recentWorkspaces,
    previousOrder,
    recentSessionOrder: recent.state.order, recentSessionRanks: recent.state.ranks,
    recentWorkspaceRanks: recent.state.workspaceRanks,
  };
  applyWorkspaceSortButton();
  renderGroupTabs({ searching });
  const inGroupTab = (group) => searching || workspaceInGroupTab(state.workspaceGroups, groupTab, group.path);
  const visiblePaths = [];
  const sessionGroups = groupSessions(filtered, state.workspaces, sortCtx);
  // 搜索态：已载入会话里没有、但工作区名/路径命中的工作区也要出现（只带组头，数字取服务端口径）。
  // 2026-12-13 用户报「搜 netease 没有匹配的会话」就是这个缺口：命中工作区的会话排在第 71 名开外，
  // 而首屏只载入 40 条；`state.workspaces`（63 条，一次拉全）此前完全不参与匹配。
  const workspaceHits = searching
    ? workspaceHitGroups(state.workspaces, needle, sessionGroups.map((g) => g.path))
    : [];
  // dispatch-r11 W2：首屏只载入 FIRST_PAGE_LIMIT 条会话，其余工作区从 `/v1/workspaces` 补组头
  // （inactive 工作区仍归折叠段，由 inactiveWorkspaceGroups 收口）。
  const workspaceOnly = searching ? [] : workspaceOnlyGroups(state.workspaces, sessionGroups.map((g) => g.path));
  // 契约 A（mobile-ux-r1）：服务端 `inactive==true` 的工作区收进折叠段，普通分组里不再出现；
  // 数据源只信服务端字段（旧服务端缺该字段 ⇒ 全按 false，不崩、不隐藏）。
  const splitByInactive = (groups) => {
    const active = [];
    const inactive = [];
    for (const group of groups) {
      if (workspaceIsInactive(state.workspaces, group.path)) inactive.push(group);
      else active.push(group);
    }
    return { active, inactive };
  };
  const splitSessions = splitByInactive(sessionGroups);
  const splitHits = splitByInactive(workspaceHits);
  const splitWorkspaceOnly = splitByInactive(workspaceOnly);
  let activeGroups = [...splitSessions.active, ...splitHits.active, ...splitWorkspaceOnly.active];
  // workspace-groups-r1 G3：先按分组 tab 过滤，再排序与固定置顶。
  activeGroups = activeGroups.filter(inGroupTab);
  // 非搜索态把「/v1/workspaces 补出来的组头」并进同一套排序（三档 + 上一版组序兜底）；
  // 搜索态维持既有顺序（会话命中在前、工作区命中在后）。
  if (!searching) activeGroups = pinnedFirst(sortWorkspaceGroups(activeGroups, sortCtx.mode, sortCtx), state.pinnedWorkspaces, (g) => g.path);
  const inactiveGroups = [...splitSessions.inactive, ...splitHits.inactive];
  // 非搜索态：首屏还没载入会话的 inactive 工作区也要在折叠段露面（组头数字取服务端 /v1/workspaces 口径）。
  if (!searching) {
    for (const group of inactiveWorkspaceGroups(state.workspaces, sessionGroups.map((g) => g.path))) {
      inactiveGroups.push(group);
    }
    inactiveGroups.splice(0, inactiveGroups.length, ...inactiveGroups.filter(inGroupTab));
    inactiveGroups.splice(0, inactiveGroups.length, ...pinnedFirst(sortWorkspaceGroups(inactiveGroups, sortCtx.mode, sortCtx), state.pinnedWorkspaces, (g) => g.path));
  }
  const inactiveTotal = inactiveGroups.length;
  // web-group-ux-r2 §3⑤：自定义组 tab 内的可见集合（active + inactive，热区截断前）为 0 ⇒ 空组引导卡。
  const currentCustomGroup = groupTab !== ALL_GROUP_TAB ? (state.workspaceGroups.find((g) => g.id === groupTab) ?? null) : null;
  const tabMatchedCount = activeGroups.length + inactiveTotal;
  // subagent-hotzone-fix-r1：一级热区与当前排序同源（不再用独立 lastUsedAt 切片删当前排序在前的工作区）——
  // 可见 = 当前排序 activeGroups 前 limit 条 ∪ 当日活跃（live>0 / lastUsedAt 同日）∪ activePath；
  // 其余收进一级「加载更早工作区」横幅后面。搜索态不截断。
  const workspaceHot = searching
    ? { visible: activeGroups, hidden: [], dormantHidden: [] }
    : workspaceHotZone(activeGroups, state.workspaceLimit, { nowMs: Date.now(), activePath });
  const hiddenWorkspacePaths = new Set(workspaceHot.hidden.map((group) => normalizeWorkspacePath(group.path)));
  if (!searching && hiddenWorkspacePaths.size) {
    activeGroups = activeGroups.filter((group) => !hiddenWorkspacePaths.has(group.path));
  }
  const dormantHiddenCount = workspaceHot.dormantHidden.length;
  const hasMoreWorkspaces =
    !searching &&
    (workspaceHot.hidden.length > 0 ||
      hasOlderWorkspaces(state.workspaceTotal, workspaceHot.visible.length + inactiveTotal, state.workspaceTruncated));
  // dispatch-r11 D4：读 `state.sessionTruncated` 接入 hasMore 判据（组内没有服务端计数时的回落）。
  const sessionHasOlder = hasOlderSessions(state.sessionTotal, state.sessions.length, state.sessionTruncated);
  const emptyGroup = !searching && currentCustomGroup && tabMatchedCount === 0;
  if (emptyGroup) {
    list.append(buildEmptyGroupCard(currentCustomGroup.id));
  } else if (!filtered.length && !activeGroups.length && !inactiveTotal) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = needle ? t("drawer.emptyNoMatch") : t("drawer.emptyNoSessions");
    list.append(empty);
  }
  const renderGroup = (group, host) => {
    visiblePaths.push(group.path);
    // 分组头可折叠（R8-F3）：状态按 cwd 存 localStorage，刷新后保持；「未分类」组同权
    // （它的 cwd 是空串，`workspaceHeader("")` 给「(未知工作区)」占位文案）。
    const rowsId = `group-rows-${(groupIndex += 1)}`;
    const groupLabel = group.cwd || t("drawer.uncategorized");
    // 组头数字口径 = 服务端 `sessions`（磁盘行数）或该组 cwd 分页返回的 total；接口不可达才退回本地行数。
    // 两者不混用、不相加（`sessions + live` 会双计在跑的已落盘会话）。
    const page = groupPageOf(state.groupPages, group.cwd);
    // `groupServiceTotal` 保留「服务端计数未知」（= null），给组尾文案区分假计数；
    // `groupTotal` 仅给组头数字用，未知时退回本地行数（旧口径）。
    const groupServiceTotal =
      page.total !== null
        ? page.total
        : group.sessions === null || group.sessions === undefined
          ? null
          : Number.isFinite(Number(group.sessions))
            ? Number(group.sessions)
            : null;
    const groupTotal = groupServiceTotal !== null ? groupServiceTotal : group.sessions ?? group.rows.length;
    const { name: groupName, path: groupPath } = workspaceHeader(group.cwd, home);
    const head = document.createElement("div");
    head.className = "group-title";
    const groupPinned = Boolean(group.path) && state.pinnedWorkspaces.includes(group.path);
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
    // 组头状态槽位（dispatch-r12 §1.2c，固定 16px 槽位无条件占位）：活跃 ⇒ 蓝转圈；否则已完成未读 ⇒ 绿点；
    // 无状态空槽。旧「绿点闪烁表示活跃」已去掉（绿点只表示已完成且有未读）。
    // dispatch-r13 U4：整表渲染也必须喂完整 state（liveSessions/streaming/sessionId）：
    // 只传 readAt/currentId 会丢 live 快照，活跃会话不在当前行窗口时首屏不亮蓝转圈。
    const indicator = groupIndicator(group, state);
    const activeDot = document.createElement("span");
    activeDot.className =
      "group-live" + (indicator === "streaming" ? " streaming" : indicator === "unread" ? " unread" : "");
    activeDot.title =
      indicator === "streaming" ? t("drawer.groupActive") : indicator === "unread" ? t("drawer.groupUnread") : "";
    activeDot.setAttribute("aria-label", activeDot.title || t("drawer.groupIdle"));
    toggle.append(cwd, path, count, activeDot);
    // 同一仓库直接开新会话：不再弹「再选一次工作区」的表单（目标 cwd 已知）。
    // 行上只写 `data-cwd`，监听挂在稳定的 `#session-list`（见 bindDrawerList）：renderDrawer 每次都把
    // 整棵列表清空重画，行级监听会跟着节点一起没掉（dispatch-r3 WN2 H2）。
    const add = document.createElement("button");
    add.type = "button";
    add.className = "group-new";
    add.dataset.cwd = group.cwd;
    add.textContent = "＋";
    add.title = t("drawer.newSessionIn", { group: groupLabel });
    add.setAttribute("aria-label", t("drawer.newSessionIn", { group: groupLabel }));
    // 工作区组头 ⋮（对齐安卓工作区长按菜单）：复用 openMenuAt(anchor) 定点定位；同一个容器同一个重建窗口
    const more = document.createElement("button");
    more.type = "button";
    more.className = "group-more";
    more.textContent = "⋮";
    more.dataset.cwd = group.cwd;
    more.title = t("drawer.groupMore", { group: groupName });
    more.setAttribute("aria-label", t("drawer.groupMore", { group: groupName }));
    head.append(toggle, add, more);
    // 固定工作区：组头行尾小图钉（android WorkspaceHeader 同位置：⋮ 之后）。
    if (groupPinned) head.append(pinMark("group-pin"));
    host.append(head);
    const rows = document.createElement("div");
    rows.className = "session-group";
    rows.id = rowsId;
    const applyCollapsed = (collapsed) => {
      toggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
      toggle.title = collapsed ? t("drawer.groupExpand", { group: groupLabel, count: groupCollapsedText(groupTotal) }) : t("drawer.groupCollapse", { group: groupLabel });
      rows.hidden = collapsed;
    };
    applyCollapsed(state.collapsedGroups.includes(group.cwd));
    toggle.addEventListener("click", () => {
      // ui-r18 T3（X7）：点组头 = 一次客户端交互（interaction 档会把它提到前面）。
      if (group.cwd) {
        state.recentWorkspaces = touchRecentWorkspace(state.recentWorkspaces, group.cwd);
        store(STORE_KEYS.recentWorkspaces, serializeWorkspaceOrder(state.recentWorkspaces));
      }
      state.collapsedGroups = toggleCollapsedGroup(state.collapsedGroups, group.cwd);
      store(STORE_KEYS.collapsedGroups, JSON.stringify(state.collapsedGroups));
      applyCollapsed(state.collapsedGroups.includes(group.cwd));
    });
    host.append(rows);
    // 预览分档（W1）：`total` 用本地 rows.length（本组实际能显示的行），与服务端的组头总数不是一个口径；
    // active = 当前会话就在这一组（「未分类」组永远不是 active，对齐安卓 `isNotBlank()` 短路）。
    const active = Boolean(group.cwd) && group.cwd === activePath;
    const limit = state.expandedGroups.has(group.cwd)
      ? Infinity
      : workspacePreviewLimit(group.rows.length, active);
    const truncated = !searching && group.rows.length > limit;
    // dispatch-r11 W2：有服务端更早一页时，组尾入口走 `loadSessions({ older: true, cwd })`（组内分页）；
    // 只剩本地预览截断（服务端已全载入）才退回纯客户端展开。
    const groupOlder = !searching && groupHasOlderSessions(group, page, { globalHasOlder: sessionHasOlder });
    const shown = truncated ? group.rows.slice(0, limit) : group.rows;
    // 绿点口径 = 每工作区最新一条已完成未读（安卓 `newestIdsByWorkspace`）；按**整组**算，
    // 折叠预览截断后不会把「最新那条」换成更旧的未读行。
    const unreadIds = newestUnreadIdsByWorkspace([group], {
      readAtMs: state.readAt,
      currentId: state.sessionId,
    });
    for (const row of shown) {
      const marks = sessionIndicator(row, {
        readAtMs: state.readAt[row.id] ?? 0,
        isCurrent: row.id === state.sessionId,
      });
      const unread = unreadIds.has(row.id);
      const item = document.createElement("div");
      item.className =
        "session-item" +
        (row.id === state.sessionId ? " active" : "") +
        (unread ? " unread" : "");
      // 会话行不再前置状态符号/槽位（用户 2026-12-17 追加）：标题不缩进；仅工作区组头用蓝色转圈，
      // 会话行状态只由副行文字徽标（生成中/待唤醒/不活跃）与未读加粗表达。
      const body = document.createElement("div");
      body.className = "session-body";
      const name = document.createElement("div");
      name.className = "name";
      name.textContent = rowTitle(row);
      const line = document.createElement("div");
      line.className = "line";
      const badge = document.createElement("span");
      // inactive && !live 行（dispatch-r12 U1）：挂「不活跃」徽标（文案单一真源在 model-status.js）
      badge.className = "badge" + (row.live ? " live" : row.inactive === true ? " inactive" : "");
      badge.textContent = sessionBadgeText(row, { streaming: marks.streaming, time: formatTime(row.updatedAt) });
      line.append(badge, document.createTextNode(` ${row.preview || ""}`));
      // `session_added` 刚插进来的行：挂 `new` 徽标 30s（`NEW_BADGE_MS`，过期由定时器重画）
      if (newRowBadge(state.newRows.get(row.id))) {
        const fresh = document.createElement("span");
        fresh.className = "badge new";
        fresh.textContent = "new";
        fresh.title = t("drawer.newBadgeTitle");
        line.append(document.createTextNode(" "), fresh);
      }
      body.append(name, line);
      const lineageLine = buildLineageLine(row);
      if (lineageLine) body.append(lineageLine);
      // 会话行 ⋮（W3）：stopPropagation，点它不触发打开会话（同样交给 bindDrawerList 的委托）
      const rowMore = document.createElement("button");
      rowMore.type = "button";
      rowMore.className = "session-more";
      rowMore.textContent = "⋮";
      rowMore.dataset.id = row.id;
      rowMore.title = t("drawer.rowMore", { name: name.textContent });
      rowMore.setAttribute("aria-label", rowMore.title);
      item.dataset.id = row.id;
      decorateSessionRow(item, { selecting: Boolean(state.sessionSelection), selected: state.selectedSessionIds.has(row.id) });
      item.append(body, rowMore);
      // 固定会话：行尾小图钉（android SessionRow 同语义；放在 ⋮ 之前，不改变状态槽位/标题起点）。
      if (state.pinnedSessions.includes(row.id)) rowMore.before(pinMark("row-pin"));
      rows.append(item);
    }

    if (groupOlder || truncated) {
      // 组尾入口：有更早一页 = 「加载更早会话（x/y）」（服务端 cwd 分页，加载中置灰）；
      // 否则被预览截断 = 「显示全部 N 个会话」（纯客户端展开本组，内存态）。
      const all = document.createElement("button");
      all.type = "button";
      all.className = groupOlder ? "show-all group-older" : "show-all";
      all.dataset.cwd = group.cwd;
      all.disabled = groupOlder && page.loading;
      all.textContent = groupOlder
        ? page.loading
          ? t("common.loading")
          : groupOlderLabel(group.rows.length, groupServiceTotal)
        : t("drawer.showAll", { count: group.rows.length });
      rows.append(all);
    }
  };
  for (const group of activeGroups) renderGroup(group, list);
  if (inactiveTotal) {
    // 默认收起（本屏态，不写 localStorage）；搜索非空时强制展开且可被搜到（契约 A）。
    const expanded = searching || inactiveSectionExpanded;
    const sectionHead = document.createElement("button");
    sectionHead.type = "button";
    sectionHead.className = "inactive-toggle";
    sectionHead.dataset.role = "inactive-toggle";
    sectionHead.setAttribute("aria-expanded", expanded ? "true" : "false");
    sectionHead.textContent = inactiveSectionTitle(inactiveTotal);
    sectionHead.addEventListener("click", () => {
      // 搜索态强制展开（与安卓 Ui.kt 搜索守卫同口径）：点段头不改显示，不做无效重画。
      if (!searching) inactiveSectionExpanded = !inactiveSectionExpanded;
      renderDrawer();
    });
    list.append(sectionHead);
    const sectionBody = document.createElement("div");
    sectionBody.className = "inactive-groups";
    sectionBody.hidden = !expanded;
    list.append(sectionBody);
    for (const group of inactiveGroups) renderGroup(group, sectionBody);
  }
  if (!searching) renderMigratedSection(list, state.migratedWorkspaces, cleanPlaceholders);
  // ui-r18 T3：记下本次组序，下次渲染作为三档的「上一版相对位置」（新组不插队）。
  // 搜索态不记：否则搜索一次就把「上一版组序」压成命中子集，清空搜索后组序会抖。
  if (!searching) state.workspaceOrder = visiblePaths;
  if (!searching) store(STORE_KEYS.workspaceOrder, serializeWorkspaceOrder(visiblePaths));

  // 一级横幅：dispatch-r11 D2/W2 —— 改语义为「加载更早工作区（不活跃 N 个）」（会话翻页已下沉到组内）。
  // 隐藏单位仍是整行 `#load-older-row`（右侧 ×）；`dismissed` 只在显式刷新与搜索词变化时清（D3）。
  const older = $("btn-load-older");
  if (older) {
    const row = $("load-older-row");
    const visible = olderBannerVisible({
      hasMore: hasMoreWorkspaces,
      loading: false,
      dismissed: state.olderBannerDismissed,
      searching,
    });
    if (row) row.hidden = !visible;
    older.disabled = false;
    older.textContent = workspaceOlderLabel(dormantHiddenCount);
  }
  // 行集变了 ⇒ 面包屑可能补齐了更上层祖先（父会话行刚载入）
  renderSessionCrumbs();
}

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
    btn.title = t("drawer.jumpTo", { id: seg.id });
    btn.addEventListener("click", () => {
      openSession(seg.id);
    });
    box.append(btn);
  });
}

/**
 * 「已固定」标记（web-pin-menu-r1 U1）：对齐安卓 `Ui.kt` 的 PushPin 行尾徽标（工作区组头 13dp /
 * 会话行 12dp，primary 色，`contentDescription = ui.pinned` = 已固定）。只造 DOM、不改排序/分组；
 * 尺寸与颜色落在 style.css 的 `.pin-mark`（不挤标题：行主体仍 flex:1 + min-width:0 + ellipsis）。
 * @param {"group-pin"|"row-pin"} kind
 * @returns {HTMLElement}
 */
function pinMark(kind) {
  const wrap = document.createElement("span");
  wrap.className = `pin-mark ${kind}`;
  wrap.setAttribute("role", "img");
  wrap.title = t("pins.pinned");
  wrap.setAttribute("aria-label", t("pins.pinned"));
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  // Material push_pin（与安卓 Icons.Outlined.PushPin 同一语义）
  path.setAttribute("d", "M16 9V4h1c.55 0 1-.45 1-1s-.45-1-1-1H7c-.55 0-1 .45-1 1s.45 1 1 1h1v5c0 1.66-1.34 3-3 3v2h5.97v7l1 1 1-1v-7H19v-2c-1.66 0-3-1.34-3-3z");
  svg.append(path);
  wrap.append(svg);
  return wrap;
}
