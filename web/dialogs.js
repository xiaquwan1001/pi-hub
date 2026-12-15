// 交互动作与菜单：气泡长按菜单、锚定菜单定位器、抽屉与侧栏开合、工作区删除。

import { $, isWideScreen, LONG_PRESS_MS, state, store, STORE_KEYS, unstore } from "./state.js";
import { api, showError, toast } from "./net.js";
import { captureScrollAnchor, restoreScrollAnchor } from "./timeline.js";
import {
  applyProcessFolded,
  loadSessions,
  postWorkspaceInactive,
  processFoldedNow,
  renderDrawer,
  syncProcessFoldLabel,
} from "./sessions.js";
import { resetToEmptyView } from "./session-delete.js";
import { forkSession, renameSession, resetSessionView, rewindSessionAt } from "./actions.js";
import { autosize, saveDraft } from "./composer.js";
// 回滚「丢多少条」的纯函数住在 model-view.js；「点击只记意图、发送才回滚」的 pending 态住在
// rewind-pending.js（叶子：只 import state.js）。
import { rewindTurnInfo } from "./model-view.js";
import {
  REWIND_BUSY_HINT,
  armPendingRewind,
  cancelPendingRewindIfAny,
  linkRewindAction,
  pendingRewind,
  planRewind,
  resolveRewindItem,
} from "./rewind-pending.js";
import {
  inactiveMenuLabel,
  menuPlacement,
  mergeSessionPages,
  normalizeWorkspacePath,
  olderSessionsQuery,
  speechText,
  toggleCollapsedGroup,
  turnUsageText,
  workspaceIsInactive,
} from "./model.js";

// ---------- 气泡上下文菜单 ----------
// 鼠标右键 / 触摸长按 ≥LONG_PRESS_MS 在**指针坐标**画一个 position:fixed 的小菜单（不是顶层页面、不是底栏 sheet）；
// pointerdown 到菜单外 / 窗口 blur / Escape / 消息区滚动 即销毁（W1-a）。
const LONG_PRESS_MOVE_PX = 10;

/** @type {{el: HTMLElement, hideTimer: number}|null} */
const ctxMenu = { el: null, forItem: null };

/** 当前朗读中的消息项（SpeechSynthesis 全屏只允许一条；再点同一项就是停止）。 */

function ensureCtxMenu() {
  if (ctxMenu.el) return ctxMenu.el;
  const menu = document.createElement("div");
  menu.id = "ctx-menu";
  menu.className = "ctx-menu";
  menu.setAttribute("role", "menu");
  menu.hidden = true;
  menu.addEventListener("pointerdown", (event) => event.stopPropagation());
  menu.addEventListener("click", (event) => {
    const btn = event.target.closest("[data-act]");
    if (!btn || !ctxMenu.forItem) return;
    runMsgAction(btn.dataset.act, ctxMenu.forItem);
    closeCtxMenu();
  });
  document.body.append(menu);
  ctxMenu.el = menu;
  return menu;
}

function msgMenuItems(item) {
  // 文案对齐安卓（`messageMenuActions`）：复制全文 / 朗读 / 分叉会话 / 回滚 / 用量统计
  const items = [{ act: "copy", label: "复制全文" }];
  if (item.role === "assistant") {
    const speaking = state.speakingItem === item;
    items.push({ act: "speak", label: speaking ? "停止朗读" : "朗读" });
    items.push({ act: "fork", label: "分叉会话" });
    items.push({ act: "rewind", label: "回滚这一轮（编辑上一条提问）" });
  } else if (item.role === "user") {
    items.push({ act: "rewind", label: "回滚并编辑这条" });
  }
  if (item.usage) items.push({ act: "usage", label: "用量统计" });
  return items;
}

/** 这条消息所在那一轮的 user 消息（assistant 往前找最近一条 user；user 自带）。 */
function turnUserFor(item) {
  if (!item) return null;
  if (item.role === "user") return item;
  const start = state.items.indexOf(item);
  for (let i = start; i >= 0; i -= 1) {
    if (state.items[i].role === "user") return state.items[i];
  }
  return null;
}

/**
 * 回滚（同会话原地换叶，对齐原版 pi 的 `/tree`；显式分叉仍走 `forkSession`）——**写时生效**
 * （web-fix-r2 §5.2 方案 A，2026-12-15 用户：「点回滚不该立刻回滚」）：
 *
 * 点这一下**只记意图**（`state.pendingRewind` = 回到哪条提问之前重问）+ 把原文回填输入框 +
 * 出一条可取消的 chip（`#rewind-chip`）；不发任何请求、不切会话。真正 `POST .../command {text:"/tree <entryId>"}`
 * 推迟到 `composer.send()`：用户改完点发送时才在同会话换叶（旧分支保留），刷新历史后仍在当前会话
 * 发编辑后的文本（见 rewind-pending.js#applyRewindBeforeSend）。
 *
 * 旧行为（点击即 fork + 立刻切走会话 + 再带一个 `window.confirm`）的确认框由 chip 上的
 * 「之后 N 条保留在旧分支（不发送）」替掉：动作本身现在是可取消的，不必再用模态框挡一次。
 */
async function rewindTo(item) {
  if (!state.sessionId) return;
  const userItem = turnUserFor(item);
  if (!userItem) {
    toast("这条回答之前没有用户消息，无法回滚");
    return;
  }
  const info = rewindTurnInfo(state.items, userItem);
  const plan = planRewind({
    pending: pendingRewind(),
    sessionId: state.sessionId,
    entryId: userItem.entryId,
    text: userItem.text ?? "",
    streaming: state.streaming,
  });
  if (plan.kind === "drop") {
    if (plan.reason === "streaming") toast(REWIND_BUSY_HINT);
    else if (plan.reason === "no_entry") toast("这条提问没有 entryId，无法定位回滚点（请先刷新会话）");
    return;
  }
  // 同锚点再点一次 = 取消（toggle）；取消只清 pending，输入框里的文字原样留着
  if (plan.kind === "cancel") {
    cancelPendingRewindIfAny();
    return;
  }
  armPendingRewind({
    ...plan.pending,
    droppedCount: info.ok ? info.cut : 0,
    droppedTurns: turnsAfter(state.items, userItem),
  });
  const input = $("prompt");
  input.value = plan.pending.text;
  saveDraft(state.draftKey, plan.pending.text);
  autosize();
  input.focus();
}

/** 这条提问之后还有几轮提问（chip 上要说清「丢几条 + 含几轮」，与旧确认框同口径）。 */
function turnsAfter(items, userItem) {
  const list = Array.isArray(items) ? items : [];
  const start = list.indexOf(userItem);
  if (start < 0) return 0;
  return list.slice(start + 1).filter((m) => m?.role === "user").length;
}

/**
 * 发送时落地 pending 回滚：按 pending 里的 `entryId` 在当前渲染项里找回那条 user 提问，再走
 * `actions.js#rewindSessionAt`（同会话 `/tree <entryId>` 原地换叶；不再 fork、不切会话）。
 * 由 `rewind-pending.js` 在上层注入——composer.js 不能静态 import actions.js（`actions → composer`
 * 已成链，反向会成环）。
 * @param {string} entryId
 * @returns {Promise<string|null>} 仍是当前会话 id（失败/被拒时为 null，已 showError）
 */
async function rewindPendingAt(entryId) {
  const userItem = resolveRewindItem(state.items, entryId);
  if (!userItem) {
    showError("回滚失败：当前视图里找不到那条提问（请刷新会话后重试）");
    return null;
  }
  return await rewindSessionAt({ entryId });
}

/** 顶栏「回滚」：回滚最后一轮提问（最新一条 user 消息）。 */
export function rewindLastTurn() {
  for (let i = state.items.length - 1; i >= 0; i -= 1) {
    if (state.items[i].role === "user") {
      rewindTo(state.items[i]);
      return;
    }
  }
  toast("还没有可回滚的提问");
}

/** 朗读/停止一条 assistant 消息（TTS；与安卓同一交互：进行中再点即停）。 */
function toggleSpeak(item) {
  const synth = window.speechSynthesis;
  if (!synth || typeof window.SpeechSynthesisUtterance !== "function") {
    toast("当前浏览器不支持朗读");
    return;
  }
  if (state.speakingItem === item) {
    synth.cancel();
    state.speakingItem = null;
    return;
  }
  const text = speechText(item.text);
  if (!text) {
    toast("这条回答没有可朗读的正文");
    return;
  }
  synth.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = "zh-CN";
  utterance.onend = () => {
    if (state.speakingItem === item) state.speakingItem = null;
  };
  utterance.onerror = () => {
    if (state.speakingItem === item) state.speakingItem = null;
  };
  state.speakingItem = item;
  synth.speak(utterance);
}

/** 在视口内 clamp：菜单贴右边/底部时向左上翻转，永不溢出窗口。 */
function positionCtxMenu(menu, x, y) {
  menu.style.left = "0px";
  menu.style.top = "0px";
  const { width, height } = menu.getBoundingClientRect();
  const left = Math.max(4, Math.min(x, window.innerWidth - width - 4));
  const top = Math.max(4, Math.min(y, window.innerHeight - height - 4));
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
}

function openCtxMenu(item, x, y) {
  const menu = ensureCtxMenu();
  menu.textContent = "";
  for (const { act, label } of msgMenuItems(item)) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.dataset.act = act;
    btn.setAttribute("role", "menuitem");
    btn.textContent = label;
    menu.append(btn);
  }
  ctxMenu.forItem = item;
  menu.hidden = false;
  positionCtxMenu(menu, x, y);
}

function closeCtxMenu() {
  if (!ctxMenu.el || ctxMenu.el.hidden) return;
  ctxMenu.el.hidden = true;
  ctxMenu.forItem = null;
}

export async function runMsgAction(act, item) {
  if (act === "copy") {
    try {
      await navigator.clipboard.writeText(item.text ?? "");
      toast("已复制全文");
    } catch {
      toast("复制失败（浏览器不允许）");
    }
    return;
  }
  if (act === "speak") {
    toggleSpeak(item);
    return;
  }
  if (act === "fork") {
    await forkSession({ item });
    return;
  }
  if (act === "rewind") {
    await rewindTo(item);
    return;
  }
  if (act === "usage") {
    const u = item.usage;
    if (!u) {
      toast("这条回答没有用量数据");
      return;
    }
    // 字段名以 `turn_end.usage` 的真实 JSON 为准（input/output/cacheRead/cacheWrite/cost.total），
    // 以前用的是不存在的 `inputTokens/outputTokens` → 永远「入 0 · 出 0」（WEB-AUDIT P0-1）。
    const text = turnUsageText(u, {
      durationMs: item.durationMs,
      contextWindow: state.stats?.contextUsage?.contextWindow ?? null,
    });
    toast(text ? `本轮用量：${text}` : "这条回答没有用量数据");
  }
}

/** 消息元素 → 渲染项（菜单要拿 item 才能复制/分叉）。 */
function itemForEl(el) {
  const root = el?.closest?.(".msg");
  return root ? state.items.find((it) => it.el === root) ?? null : null;
}

export function bindMsgContextMenu() {
  const box = $("messages");
  let press = null; // {timer, point}

  box.addEventListener("contextmenu", (event) => {
    const item = itemForEl(event.target);
    if (!item) return;
    event.preventDefault();
    openCtxMenu(item, event.clientX, event.clientY);
  });

  const cancel = () => {
    clearTimeout(press?.timer);
    press = null;
  };
  box.addEventListener("pointerdown", (event) => {
    // 鼠标左键/触摸/笔都认；鼠标右键交给 contextmenu（否则会先起长按计时）
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const item = itemForEl(event.target);
    if (!item) return;
    cancel();
    const point = { x: event.clientX, y: event.clientY };
    const timer = setTimeout(() => {
      press = null;
      openCtxMenu(item, point.x, point.y);
    }, LONG_PRESS_MS);
    press = { timer, point };
  });

  box.addEventListener("pointermove", (event) => {
    if (!press) return;
    if (Math.hypot(event.clientX - press.point.x, event.clientY - press.point.y) > LONG_PRESS_MOVE_PX) cancel();
  });
  box.addEventListener("pointerup", cancel);
  box.addEventListener("pointercancel", cancel);
  // 菜单开着时在消息区滚动（滚轮/触摸滑动都会触发 scroll）就销毁
  box.addEventListener("scroll", closeCtxMenu);
  // 点菜单以外任何地方销毁（capture 阶段，免得被 stopPropagation 绕开）
  document.addEventListener("pointerdown", (event) => {
    if (ctxMenu.el && !ctxMenu.el.hidden && !ctxMenu.el.contains(event.target)) closeCtxMenu();
  }, true);
  window.addEventListener("blur", closeCtxMenu);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeCtxMenu();
  });
}

/**
 * 锚定弹出菜单（#menu，R8-F1）：rail ⋯ / 顶栏 ⋯ / 任何「贴着按钮」的菜单都走 openMenuAt(anchor)。
 * 以前 #menu 是 `.menu { position:absolute; top:48px; right:8px }`，挂在折叠态被 `hidden` 的
 * #btn-menu 上 ⇒ 点图标栏 ⋯ 菜单出现在窗口右上角（用户截图）。现在落点现算：fixed + 视口
 * clamp + 下方放不下就上翻 + 左窄栏从按钮右侧长出（menuPlacement 纯函数）。
 */
export const anchoredMenu = { el: null, anchor: null };

/** @param {HTMLElement} menu @param {HTMLElement} anchor */
export function openMenuAt(menu, anchor) {
  // 另一张锚定菜单（顶栏 ⋯ / 组头 ⋮）还开着就先收掉，免得两张菜单叠在一起
  if (anchoredMenu.el && anchoredMenu.el !== menu) anchoredMenu.el.hidden = true;
  menu.hidden = false;
  menu.style.position = "fixed";
  // 先挪到窗口外量尺寸：量完再定位，否则首帧会从旧位置闪一次
  menu.style.left = "-9999px";
  menu.style.top = "0px";
  const size = menu.getBoundingClientRect();
  const pos = menuPlacement(anchor.getBoundingClientRect(), size, {
    width: window.innerWidth,
    height: window.innerHeight,
  });
  menu.style.left = `${Math.round(pos.left)}px`;
  menu.style.top = `${Math.round(pos.top)}px`;
  menu.dataset.placement = pos.placement;
  menu.dataset.anchor = anchor.id;
  anchoredMenu.el = menu;
  anchoredMenu.anchor = anchor;
}

/** @returns {boolean} 这次调用是否真关掉了菜单（Escape 用它决定要不要继续往下处理） */
export function closeAnchoredMenu() {
  const menu = anchoredMenu.el;
  if (!menu || menu.hidden) return false;
  menu.hidden = true;
  delete menu.dataset.anchor;
  anchoredMenu.el = null;
  anchoredMenu.anchor = null;
  return true;
}

/** 点同一个按钮＝开关；点另一个锚点＝就地改挂到新按钮旁。 */
export function toggleMenuAt(anchor) {
  const menu = $("menu");
  if (anchoredMenu.anchor === anchor && !menu.hidden) closeAnchoredMenu();
  else {
    // 菜单每次打开都按当前会话重算「收起/展开全部过程」的文案：状态可能被另一个会话改过
    syncProcessFoldLabel();
    openMenuAt(menu, anchor);
  }
}

/** 组头 ⋮ 菜单当前指向的 cwd（抽屉重画后锚点会换新，选择存这里不掉）。 */
let groupMenuCwd = null;

/**
 * 工作区组头 ⋮：复用同一个 openMenuAt(anchor) 定位器（不另写一套）。
 * 项集合 = 折叠/展开该组（低频）+ 删除工作区（红字，二次确认）。
 * 「查看全部会话」已删：与组尾「显示全部 N 个会话」是同一动作的重复入口。
 */
export function toggleGroupMenu(anchor) {
  const menu = $("group-menu");
  if (anchoredMenu.anchor === anchor && !menu.hidden) {
    closeAnchoredMenu();
    return;
  }
  groupMenuCwd = anchor.dataset.cwd ?? null;
  const collapsed = state.collapsedGroups.includes(groupMenuCwd);
  $("btn-group-toggle").textContent = collapsed ? "展开该组" : "折叠该组";
  // 「未分类」（cwd 空串）不是一个真实工作区：没有可删的 cwd，删除项直接不出
  $("btn-group-delete").hidden = !groupMenuCwd;
  // 契约 A：未标记时「标记为不活跃」，已标记时「取消不活跃标记」（服务端 inactive 字段为准）
  const inactive = workspaceIsInactive(state.workspaces, groupMenuCwd);
  const inactiveBtn = $("btn-group-inactive");
  inactiveBtn.hidden = !groupMenuCwd;
  inactiveBtn.textContent = inactiveMenuLabel(inactive);
  openMenuAt(menu, anchor);
}

/** 会话行 ⋮ 当前指向的会话 id（抽屉重画后锚点会换新，选择存这里不掉）。 */
let sessionMenuId = null;

/**
 * 会话行 ⋮（W3）：复用同一个 openMenuAt(anchor) 定位器（不另写一套）。
 * 菜单项顺序固定：重命名 / 复制为新分支 / 导出（HTML）/ 分享 / 删除 / 压缩上下文（PLAN §3）。
 * 注意 `rename/export/fork/compact` 走服务端 `requireLive()`：对**非当前会话**操作会 spawn
 * 一个 pi 子进程（秒级 + 占会话锁）；`delete` 不 spawn（只删文件，live 时才 stop）。
 */
export function toggleSessionMenu(anchor, id) {
  const menu = $("session-menu");
  if (anchoredMenu.anchor === anchor && !menu.hidden) {
    closeAnchoredMenu();
    return;
  }
  sessionMenuId = id ?? null;
  openMenuAt(menu, anchor);
}

/** 会话行菜单的目标 id（缺省 = 当前会话，顶栏 ⋯ 行为不变）。 */
export function sessionMenuTarget() {
  return sessionMenuId ?? state.sessionId;
}

/** 拉全量会话（删除工作区前统计用）：单页上限 1000，按 updatedAt 游标翻到底（最多 20 页防死循环）。 */
async function fetchAllSessions() {
  const rows = [];
  let before = null;
  for (let page = 0; page < 20; page += 1) {
    const data = await api(olderSessionsQuery(before, 1000));
    const pageRows = Array.isArray(data?.sessions) ? data.sessions : [];
    rows.push(...pageRows);
    if (!data?.truncated || !pageRows.length) break;
    const cursor = pageRows[pageRows.length - 1]?.updatedAt;
    if (!cursor || cursor === before) break;
    before = cursor;
  }
  return mergeSessionPages(rows, []);
}

/**
 * 删除工作区（对齐安卓 mobile-r14 #4）：把该 cwd 下的会话逐个删掉（`?delete=1` 连会话文件），
 * 再清掉本地的折叠/展开/上次 cwd 入口；**磁盘上的目录/文件不动**。
 * 数量先补拉全量再统计 —— 抽屉只载入首页，按已载入行数算会少删（257 个会话的工作区就是这种）。
 */
export async function deleteWorkspace() {
  const cwd = groupMenuCwd;
  closeAnchoredMenu();
  if (!cwd) return;
  let rows;
  try {
    toast("正在统计该工作区的会话…");
    rows = await fetchAllSessions();
  } catch (err) {
    showError(`统计会话失败：${err.message}`);
    return;
  }
  const ids = rows.filter((row) => normalizeWorkspacePath(row.cwd) === cwd).map((row) => row.id);
  const ok = window.confirm(
    `删除工作区「${cwd}」下的 ${ids.length} 个会话？\n\n会话文件会一并删除且不可恢复；不会删除磁盘上的目录/文件。`,
  );
  if (!ok) return;
  if (ids.length) toast(`正在删除 ${ids.length} 个会话…`);
  const deletedIds = new Set();
  let failed = 0;
  for (const id of ids) {
    try {
      await api(`/v1/sessions/${encodeURIComponent(id)}?delete=1`, { method: "DELETE", body: {} });
      deletedIds.add(id);
    } catch {
      // 单条失败（409 被别的进程持锁 / 404）不中断整批，最后一次性报数
      failed += 1;
    }
  }
  // 只有全部删成功才移入口：有失败时工作区里还留着会话，收掉入口等于把它们藏起来
  if (!failed) {
    state.collapsedGroups = state.collapsedGroups.filter((path) => path !== cwd);
    store(STORE_KEYS.collapsedGroups, JSON.stringify(state.collapsedGroups));
    state.expandedGroups.delete(cwd);
    if (normalizeWorkspacePath(store(STORE_KEYS.cwd) || "") === cwd) unstore(STORE_KEYS.cwd);
  }
  // 用「真删成功」的集合判断当前会话：409 持锁时它还在，不能把用户踢出去
  const currentDeleted = Boolean(state.sessionId) && deletedIds.has(state.sessionId);
  if (currentDeleted) await resetSessionView();
  else {
    await loadSessions().catch(() => {});
    renderDrawer();
  }
  const done = deletedIds.size;
  toast(
    failed
      ? `已删除 ${done} 个会话，${failed} 个失败（可能被其它进程持锁；工作区未移除）`
      : `已删除 ${done} 个会话（磁盘目录/文件未动）`,
  );
}

/**
 * 工作区组头 ⋮ 的「标记为不活跃 / 取消不活跃标记」（mobile-ux-r1 契约 A）：
 * 1) POST /v1/workspaces/inactive {path, inactive}；
 * 2) inactive:true 且当前打开的会话属于该工作区 ⇒ 回到空的新会话视图（复用关闭当前会话视图路径，
 *    不发 DELETE）；
 * 3) 刷新 /v1/workspaces + /v1/sessions（loadSessions 一次拉两份列表）。
 */
export async function toggleWorkspaceInactive() {
  const cwd = groupMenuCwd;
  closeAnchoredMenu();
  if (!cwd) return;
  const inactive = !workspaceIsInactive(state.workspaces, cwd);
  try {
    await postWorkspaceInactive(cwd, inactive);
  } catch (err) {
    showError(`标记工作区失败：${err.message}`);
    return;
  }
  const currentPath = normalizeWorkspacePath(
    state.session?.cwd ?? state.sessions.find((row) => row.id === state.sessionId)?.cwd ?? "",
  );
  if (inactive && state.sessionId && currentPath === normalizeWorkspacePath(cwd)) {
    resetToEmptyView();
  }
  await loadSessions().catch(() => {});
  renderDrawer();
  toast(inactive ? `已将「${cwd}」标记为不活跃` : `已取消「${cwd}」的不活跃标记`);
}

export function toggleGroupCollapsed() {
  const cwd = groupMenuCwd;
  closeAnchoredMenu();
  if (!cwd) return;
  state.collapsedGroups = toggleCollapsedGroup(state.collapsedGroups, cwd);
  store(STORE_KEYS.collapsedGroups, JSON.stringify(state.collapsedGroups));
  renderDrawer();
}

/** 销毁路径：外部点击 / 失焦 / 任何滚动（fixed 菜单不跟滚）/ resize（窗口变了就得重算）。 */
export function bindAnchoredMenu() {
  for (const menu of [$("menu"), $("group-menu"), $("session-menu"), $("live-menu"), $("agent-panel")]) {
    menu.addEventListener("pointerdown", (event) => event.stopPropagation());
  }
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (!anchoredMenu.anchor) return;
      // 锚点自己的点击交给 toggle* 入口，否则会「先关再开」
      if (anchoredMenu.el.contains(event.target) || anchoredMenu.anchor.contains(event.target)) return;
      closeAnchoredMenu();
    },
    true,
  );
  window.addEventListener("blur", () => closeAnchoredMenu());
  // 捕获阶段收所有滚动容器（消息区 / 会话列表 / 窗口）的事件
  window.addEventListener("scroll", () => closeAnchoredMenu(), true);
  window.addEventListener("resize", () => closeAnchoredMenu());
}

/** 只让抽屉可见（数据已经在 state 里），不重新拉列表。 */
export function showDrawer() {
  $("drawer").hidden = false;
  $("scrim").hidden = false;
  // 窄屏抽屉的开关语义也落在同一个 ☰ 上（宽屏由 applySidebarCollapsed 管折叠态）
  if (!isWideScreen()) $("btn-drawer")?.setAttribute("aria-expanded", "true");
}

/**
 * 桌面侧栏折叠态落到 DOM：`body.sidebar-collapsed` 只在 `@media (min-width:900px)`
 * 里生效（窄屏抽屉的 hidden/scrim 语义一点不动）；两个按钮的 aria-expanded 跟着走。
 */
export function applySidebarCollapsed() {
  // 折叠/展开会把锚点按钮自己藏起来（rail ⋯ ↔ 顶栏 ⋯），菜单得跟着消失
  closeAnchoredMenu();
  document.body.classList.toggle("sidebar-collapsed", state.sidebarCollapsed);
  // 唯一的开关：宽屏看折叠态，窄屏看抽屉是否真的开着（跨断点 resize 时两者会切换）
  const expanded = isWideScreen() ? !state.sidebarCollapsed : !$("drawer").hidden;
  $("btn-drawer")?.setAttribute("aria-expanded", String(expanded));
  applyTopbarChrome();
}

/**
 * 侧栏开关的唯一入口：`#btn-drawer`（☰，fixed；宽屏在内容区顶栏行，窄屏在抽屉头左侧同一行）。
 * 用户 2026-12-10 提「功能相近的放一起」——抽屉头的 ‹ 与图标栏的 🔍 已删：
 * 收起 = 同一个 ☰，搜索 = 展开列表里的搜索框（`Ctrl/⌘+K` 仍直达）。
 * - 宽屏折叠态：图标栏接管 ＋/⋯ ⇒ 顶栏 ＋/⋯ 让位（`hidden`）。
 * - <900px：图标栏 CSS `display:none`（不在 tab 序列），顶栏保留 ＋/⋯。
 * 用 `hidden` 属性而不是 CSS 遮盖，保证「看不见 = 不可点 = 不可 tab」。
 */
function applyTopbarChrome() {
  const railOnly = isWideScreen() && state.sidebarCollapsed;
  for (const id of ["btn-new", "btn-menu"]) {
    const el = $(id);
    if (el) el.hidden = railOnly;
  }
}

export function setSidebarCollapsed(collapsed) {
  if (collapsed === state.sidebarCollapsed) return;
  const anchor = state.pinned ? null : captureScrollAnchor();
  state.sidebarCollapsed = collapsed;
  store(STORE_KEYS.sidebarCollapsed, collapsed ? "1" : "0");
  applySidebarCollapsed();
  restoreScrollAnchor(anchor);
}

/** 顶栏 ☰ / 侧栏收起按钮：宽屏切折叠态，窄屏还是原来的抽屉开关。 */
export function toggleSidebar() {
  if (isWideScreen()) setSidebarCollapsed(!state.sidebarCollapsed);
  else if ($("drawer").hidden) openDrawer();
  else closeDrawer();
}

export function openDrawer() {
  if (isWideScreen() && state.sidebarCollapsed) setSidebarCollapsed(false);
  showDrawer();
  loadSessions().catch(() => {});
}

export function closeDrawer() {
  $("drawer").hidden = true;
  $("scrim").hidden = true;
  // 宽屏抽屉常驻（CSS 强制 display），只有窄屏才是「真的关了」
  if (!isWideScreen()) $("btn-drawer")?.setAttribute("aria-expanded", "false");
}

/** 菜单与抽屉：侧栏开合、锚定菜单、组菜单、全局键盘、收起全部过程、重命名（由 app.js#wire 调用）。 */
export function bindDialogs() {
  $("btn-drawer").addEventListener("click", toggleSidebar);
  // 跨断点拖窗：顶栏入口/☰ 的 aria 语义都跟着宽度变（applySidebarCollapsed 内部会转调 applyTopbarChrome）
  window.addEventListener("resize", applySidebarCollapsed);
  // 图标栏 ⋯ 与顶栏 ⋯ 走同一个定位器：菜单从被点的按钮旁长出（R8-F1）
  $("btn-rail-more").addEventListener("click", () => toggleMenuAt($("btn-rail-more")));
  bindMsgContextMenu();
  bindAnchoredMenu();
  // 组头 ⋮ 菜单（与顶栏 ⋯ 同一个 openMenuAt 定位器）
  $("btn-group-toggle").addEventListener("click", toggleGroupCollapsed);
  $("btn-group-inactive").addEventListener("click", () => toggleWorkspaceInactive());
  $("btn-group-delete").addEventListener("click", () => deleteWorkspace());
  $("scrim").addEventListener("click", closeDrawer);
  // 回滚 pending 的落地落在发送时（写时生效）：composer.js 通过这层转调 actions.js#rewindSessionAt，
  // 避免 composer ↔ actions 静态 import 成环（与 app.js 里其它 link() 同一手法）。
  linkRewindAction(rewindPendingAt);
  // 键盘：Esc 关「更多」菜单 / 窄屏抽屉；Ctrl(⌘)+K 直接跳到会话搜索
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      // 回滚 chip 先吃 Esc（只清 pending，不清输入框文字）：它是最新一次用户动作
      if (cancelPendingRewindIfAny()) return;
      if (closeAnchoredMenu()) return;
      // 宽屏下抽屉是常驻侧栏，不接受 Esc 关闭
      if (!isWideScreen() && !$("drawer").hidden) closeDrawer();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      openDrawer();
      const search = $("session-search");
      search.focus();
      search.select();
      return;
    }
    // Ctrl/⌘+B：折叠/展开侧栏（与参考端 DSH 的 sidebar.left.toggle 同一个键位习惯）
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "b") {
      event.preventDefault();
      toggleSidebar();
    }
  });
  $("btn-menu").addEventListener("click", () => toggleMenuAt($("btn-menu")));
  // 「收起全部过程 / 展开全部过程」：一个开关，文案与状态都由 processFoldLabel(processFoldedNow()) 决定
  $("btn-process-fold").addEventListener("click", () => {
    closeAnchoredMenu();
    applyProcessFolded(!processFoldedNow());
  });
  $("btn-rename").addEventListener("click", async () => {
    closeAnchoredMenu();
    await renameSession();
  });
}
