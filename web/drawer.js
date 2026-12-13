// 抽屉渲染：工作区分组 / 会话行 + 血缘徽标 / 顶栏状态文字与面包屑（只造 DOM，不碰会话生命周期）。
// 为什么单独一个文件：拆前 sessions.js 829 行已顶到 800 行模块门（decouple-r4）——「怎么把抽屉画出来」
// 与「会话怎么加载/切换/已读」是两件事，渲染搬出来，sessions.js 只剩会话生命周期。

import { $, STORE_KEYS, state, store } from "./state.js";
import {
  DEFAULT_WORKSPACE_SORT,
  groupCollapsedText,
  guessHome,
  hasOlderSessions,
  LINEAGE_CHILD_SHOW_MAX,
  lineageBadge,
  lineageChildRestText,
  lineageCrumbs,
  newRowBadge,
  normalizeWorkspacePath,
  notifyTagOf,
  sessionIndicator,
  shortSessionId,
  sortWorkspaceGroups,
  toggleCollapsedGroup,
  touchRecentWorkspace,
  workspaceHeader,
  workspacePreviewLimit,
  workspaceSortLabel,
  workspaceSortModeOf,
} from "./model.js";
import { workspaceHitGroups } from "./workspaces.js";

// 上行回调（打破 import 环）：这些函数住在更上层（会话生命周期 / 动作 / 弹层）的模块里，
// 静态 import 会成环，改由 app.js 在 boot() 之前用 link() 注入；模块内的调用写法与普通函数完全一致。
let openSession, newSessionIn, toggleGroupMenu, toggleSessionMenu;

/** 由 app.js 装配：把上层模块的函数注入本模块（boot() 之前一定调用过）。 */
export function link(deps) {
  ({ openSession, newSessionIn, toggleGroupMenu, toggleSessionMenu } = deps);
}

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

  if (!filtered.length && !needle) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "还没有会话，下面新建一个";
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
  const sessionGroups = groupSessions(filtered, state.workspaces, sortCtx);
  // 搜索态：已载入会话里没有、但工作区名/路径命中的工作区也要出现（只带组头，数字取服务端口径）。
  // 2026-12-13 用户报「搜 netease 没有匹配的会话」就是这个缺口：命中工作区的会话排在第 71 名开外，
  // 而首屏只载入 40 条；`state.workspaces`（63 条，一次拉全）此前完全不参与匹配。
  const workspaceHits = searching
    ? workspaceHitGroups(state.workspaces, needle, sessionGroups.map((g) => g.path))
    : [];
  if (!filtered.length && !workspaceHits.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = needle ? "没有匹配的会话" : "还没有会话，下面新建一个";
    list.append(empty);
  }
  for (const group of [...sessionGroups, ...workspaceHits]) {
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
  // 搜索态不记：否则搜索一次就把「上一版组序」压成命中子集，清空搜索后组序会抖。
  if (!searching) state.workspaceOrder = visiblePaths;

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
