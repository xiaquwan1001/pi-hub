// 交互动作与菜单：气泡长按菜单、锚定菜单定位器、抽屉与侧栏开合、工作区删除。

import { $, state, store, STORE_KEYS, unstore } from "./state.js";
import { isWideScreen, prefersReducedMotion } from "./platform-viewport.js";
import { api, showError, toast } from "./net.js";
import { captureScrollAnchor, closeUsageStats, openUsageStats, restoreScrollAnchor } from "./timeline.js";
import {
  applyProcessFolded,
  loadSessions,
  postWorkspaceInactive,
  processFoldedNow,
  renderDrawer,
  saveWorkspaceGroups,
  syncProcessFoldLabel,
} from "./sessions.js";
import { resetToEmptyView } from "./session-delete.js";
import { endpointPath } from "./protocol-path.js";
import { getLocale, t } from "./i18n.js";
import { abortRunAndWait, forkSession, reconcileLiveEntryIds, renameSession, resetSessionView } from "./actions.js";
import { REWIND_BUSY_HINT } from "./rewind-pending.js";
import { cancelInlineEdit, startInlineEdit } from "./inline-edit.js";
import { bindMsgContextMenu, linkMsgMenu } from "./msg-menu.js";
// rewind-any-point-r1（N6）：任意点位回退弹层 + 直达二次确认（走既有 rewindSessionAt → /tree，不 /fork）。
import { commitRewind, confirmRewindEntry } from "./rewind-picker.js";
import { bindSessionTree } from "./session-tree.js";
import { focusDrawerSearch } from "./drawer-shortcuts.js";
import { bindSelectTextModal, openSelectTextModal } from "./select-text.js";
// T7 切换前置：朗读优先走薄壳 TTS 桥（`speak/stopSpeak`），无桥保持 `window.speechSynthesis`；分享 markdown 走分享桥。
import { shellHasMethod, shellOnSpeakDone, shellSpeak, shellStopSpeak } from "./platform-shell.js";
// 朗读结束要复位每轮操作行按钮（图标/aria-pressed）：turn-actions 不反向依赖 dialogs，直接调它的同步出口。
import { syncTurnActions } from "./turn-actions.js";
import { turnUsageDetail } from "./selection-model.js";
import { workspaceMenuActions } from "./model-menu.js";
import { SETTINGS_STORE_KEYS } from "./model-settings.js";
// D11（dispatch-r14 W-MULTI）：消息菜单「选择此轮」→ 轮次多选态；工具条/预览面板绑定在这里接入（app.js 不动）。
import { bindSelection, startTurnSelection } from "./selection.js";
// drawer.js 的行单击回调由 app.js 从 dialogs 取（app.js 撞 400 行门，不新增 import 行）。
export { toggleSessionSelection } from "./selection.js";
// B-8：桌面快捷键匹配的唯一判据在模型层纯函数里（这里只按返回值分派）。
import { HOTKEY_ACTIONS, hotkeyAction } from "./model-hotkeys.js";
// dispatch-r14 W-PIN：固定工作区（本地 prefs 有序列表，纯逻辑/文案在 pins.js）。
import { pinSessionMenuLabel, pinWorkspaceMenuLabel, serializePinned, togglePinned } from "./pins.js";
import { closeOpsPanel, markOpsOperatorDenied, opsIsOperatorKnown, probeOpsOperator } from "./ops-panel.js";
import { closePiConfigPanel } from "./pi-config-panel.js";
import { closeSettings, dismissFirstRun } from "./panels.js";
import { copyText } from "./clipboard.js";
// 工作区自定义分组弹层（移动到分组 / 管理 / 新建 + N4 目录多选）住在 group-dialog.js（dialogs.js 撞 800 行门）。
import {
  bindGroupTabMenu,
  closeGroupModals,
  groupDialogHandlers,
  openGroupManageDialog,
  openGroupTabMenu,
  openMoveGroupDialog,
} from "./group-dialog.js";
import { bindGroupDirPicker } from "./group-dir-picker.js";
import { bindGroupAddDialog, openAddWorkspacesDialog } from "./group-add-dialog.js";
import { groupOfWorkspace, moveWorkspaceToGroup } from "./workspace-groups.js";
import { closeTopModal } from "./modal-focus.js";
import { openAnchoredPopup, closeAnchoredPopup } from "./anchored-popup.js";
import { confirmDialog } from "./confirm-dialog.js";
import { applySidebarWidth, bindSidebarResize } from "./sidebar-resize.js";

export { openGroupManageDialog, openMoveGroupDialog };
export { openAddWorkspacesDialog, openGroupTabMenu };
import {
  inactiveMenuLabel,
  mergeSessionPages,
  normalizeWorkspacePath,
  olderSessionsQuery,
  speechText,
  toggleCollapsedGroup,
  usageActionTarget,
  workspaceIsInactive,
} from "./model.js";
import { parsePathList, serializePathList } from "./workspaces.js";

/** 这条消息所在那一轮的 user 消息（assistant 往前找最近一条 user；user 自带）。 */
function turnUserFor(item) {
  if (!item) return null;
  if (item.role === "user" && item.messageType !== "custom_message") return item;
  const start = state.items.indexOf(item);
  for (let i = start; i >= 0; i -= 1) {
    if (state.items[i].role === "user" && state.items[i].messageType !== "custom_message") return state.items[i];
  }
  return null;
}

/** 回滚 / 修改（dispatch-r12 §1.2e + R9 D1）：统一进入**行内编辑**—— */
async function rewindTo(item) {
  if (!state.sessionId) return;
  const userItem = turnUserFor(item);
  if (!userItem) {
    toast(t("dialogs.noUserMessage"));
    return;
  }
  // D1：流式中先 abort 当前 run，等 settled/非 streaming 再继续（不再直接拒绝）；
  // attach 且 relay rewind 可用时跳过前置 abort（`/tree` 由 owner handler 自己 abort+waitIdle）。
  if (state.streaming === true && state.attachRewind !== true) {
    const idle = await abortRunAndWait({ id: state.sessionId });
    if (!idle) {
      toast(REWIND_BUSY_HINT);
      return;
    }
  }
  // live 气泡缺 entryId（旧服务端降级）时先按需从 /history 补锚点（N1）；已有 entryId 不拉历史。
  if (!userItem.entryId) await reconcileLiveEntryIds();
  startInlineEdit(userItem);
}

/** 顶栏「回滚」：回滚最后一轮提问（最新一条 user 消息）。 */
export function rewindLastTurn() {
  for (let i = state.items.length - 1; i >= 0; i -= 1) {
    if (state.items[i].role === "user" && state.items[i].messageType !== "custom_message") {
      rewindTo(state.items[i]);
      return;
    }
  }
  toast(t("dialogs.nothingToRewind"));
}

/** 朗读/停止一条 assistant 消息（TTS；与安卓同一交互：进行中再点即停）。
 * 薄壳里有 `speak/stopSpeak` 桥就优先走壳（系统 TTS 引擎）；无桥保持 `window.speechSynthesis`。
 * `state.speakingItem` 语义不变：点中的那条记在这里，再点即停并清空（或播完 onend/onerror / 桥 _onSpeakDone 清空）。 */
function toggleSpeak(item) {
  const bridged = shellHasMethod("speak") && shellHasMethod("stopSpeak");
  const synth = window.speechSynthesis;
  if (!bridged && (!synth || typeof window.SpeechSynthesisUtterance !== "function")) {
    toast(t("dialogs.speakUnsupported"));
    return;
  }
  if (state.speakingItem === item) {
    if (bridged) shellStopSpeak();
    else synth.cancel();
    state.speakingItem = null;
    syncTurnActions();
    return;
  }
  const text = speechText(item.text);
  if (!text) {
    toast(t("dialogs.speakNoText"));
    return;
  }
  if (bridged) {
    shellStopSpeak(); // 换句朗读先停旧句（每次都停，状态里记不记得旧条目都保证不叠音；stop() 已置 onDone=null，旧句不会补发 done）
    state.speakingItem = item;
    shellOnSpeakDone(() => {
      if (state.speakingItem !== item) return; // 换句/停止后旧回调不得误清
      state.speakingItem = null;
      syncTurnActions();
    });
    shellSpeak(text);
    syncTurnActions(); // 立即切「停止朗读」态，不等播完回调
    return;
  }
  synth.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = getLocale();
  utterance.onend = () => {
    if (state.speakingItem === item) state.speakingItem = null;
  };
  utterance.onerror = () => {
    if (state.speakingItem === item) state.speakingItem = null;
  };
  state.speakingItem = item;
  syncTurnActions();
  synth.speak(utterance);
}

export async function runMsgAction(act, item) {
  if (act === "copy") {
    const ok = await copyText(item.text ?? "");
    toast(t(ok ? "dialogs.copiedAll" : "dialogs.copyFailed"));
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
  // mobile-menu-r1：任意可定位 entry 的「回退到此处」——confirmDialog 二次确认后 /tree（含 user before）。
  if (act === "rewindHere") {
    confirmRewindEntry(item?.entryId ?? "", {
      itemKind: item?.rewindKind ?? item?.role ?? null,
      landing: item?.rewindLanding ?? null,
    });
    return;
  }
  // 安卓薄壳专属：弹原始 Markdown 二次窗口（桌面浏览器不显示该菜单项）。
  if (act === "selectText") {
    openSelectTextModal(item?.text ?? "");
    return;
  }
  if (act === "usage") {
    const detail = turnUsageDetail(item, state.items, state.historyHasMore);
    if (!detail) {
      toast(t("dialogs.noUsage"));
      return;
    }
    // B-33/R-6：统一动作去向 = 打开用量统计弹层并定位本轮（不再只 toast 一行）
    const target = usageActionTarget();
    if (target.open === "usage-dialog") openUsageStats(detail);
    if (target.focus === "current-turn") {
      const row = item.el?.querySelector?.(".meta");
      row?.scrollIntoView?.({ block: "center" });
    }
    return;
  }
  if (act === "share") {
    startTurnSelection(item);
    return;
  }
  if (act === "selectTurn") {
    // FIX-B F-2：轮次多选独立入口（旧端「选择此轮」）；「选择文本」不再进入多选而是原始 Markdown 弹窗。
    startTurnSelection(item);
    return;
  }
  if (act === "editAndSend") {
    // B-27：user 气泡的「编辑并发送」= 原地行内编辑（点发送才 /tree 回滚并重发）
    await rewindTo(item);
  }
}

/** 锚定弹出菜单（#menu，R8-F1）：rail ⋯ / 顶栏 ⋯ / 任何「贴着按钮」的菜单都走 openMenuAt(anchor)。 */
export const anchoredMenu = { el: null, anchor: null };

/** @param {HTMLElement} menu @param {HTMLElement} anchor */
export function openMenuAt(menu, anchor) {
  if (anchoredMenu.el && anchoredMenu.el !== menu) closeAnchoredMenu();
  anchoredMenu.el = menu;
  anchoredMenu.anchor = anchor;
  openAnchoredPopup(menu, anchor, {
    onClose: () => {
      if (anchoredMenu.el === menu) {
        anchoredMenu.el = null;
        anchoredMenu.anchor = null;
      }
    },
  });
}

/** @returns {boolean} 这次调用是否真关掉了菜单（Escape 用它决定要不要继续往下处理） */
export function closeAnchoredMenu() {
  const menu = anchoredMenu.el;
  if (!menu || menu.hidden) return false;
  // 先移走焦点再隐藏：焦点若留在将 hidden 的菜单项里，Firefox 会随隐藏丢窗口焦点。
  const active = document.activeElement;
  const anchor = anchoredMenu.anchor;
  if (active && menu.contains(active) && anchor?.isConnected && typeof anchor.focus === "function") anchor.focus();
  closeAnchoredPopup(menu);
  anchoredMenu.el = null;
  anchoredMenu.anchor = null;
  return true;
}

/** 点同一个按钮＝开关；点另一个锚点＝就地改挂到新按钮旁。 */
export function toggleMenuAt(anchor) {
  const menu = $("menu");
  if (anchoredMenu.anchor === anchor && !menu.hidden) closeAnchoredMenu();
  else {
    syncProcessFoldLabel();
    openMenuAt(menu, anchor);
  }
}

/** 组头 ⋮ 菜单当前指向的 cwd（抽屉重画后锚点会换新，选择存这里不掉）。 */
let groupMenuCwd = null;

/** 工作区组头 ⋮：复用同一个 openMenuAt(anchor) 定位器（不另写一套）。 */
/** B-19（w1 冻结项表）：组头菜单上下文（空 path = 未分类，只留 fold）。 */
export function groupMenuCtx() {
  const path = groupMenuCwd ? normalizeWorkspacePath(groupMenuCwd) : "";
  const count = state.sessions.filter((row) => normalizeWorkspacePath(row?.cwd ?? "") === path).length;
  return { path, count, pinned: Boolean(path && state.pinnedWorkspaces.includes(path)), inactive: workspaceIsInactive(state.workspaces, groupMenuCwd), custom: false, grouped: true };
}

/** 把组头菜单按钮（`[data-group-act]`）按 `workspaceMenuActions` 项表显隐（项集/顺序唯一来源）。 */
function syncGroupMenuTable() {
  const ids = new Set(workspaceMenuActions(groupMenuCtx()).map((entry) => entry.id));
  for (const btn of $("group-menu")?.querySelectorAll?.("[data-group-act]") ?? []) btn.hidden = !ids.has(btn.dataset.groupAct);
}

/** B-19 组头菜单新增动作（export/share 的具体行为归 w1 项表接线；这里接 copy-path 与 hide/remove）。 */
export async function runGroupMenuAction(act) {
  const cwd = groupMenuCwd;
  closeAnchoredMenu();
  if (!cwd) return;
  if (act === "copy-path") {
    const ok = await copyText(cwd);
    toast(t(ok ? "dialogs.copiedPath" : "dialogs.copyFailed"));
    return;
  }
  if (act === "hide" || act === "remove") {
    const hidden = parsePathList(store(SETTINGS_STORE_KEYS.hiddenWorkspaces));
    const path = normalizeWorkspacePath(cwd);
    if (!hidden.includes(path)) store(SETTINGS_STORE_KEYS.hiddenWorkspaces, serializePathList([...hidden, path]));
    renderDrawer();
    toast(t("dialogs.hiddenWorkspace", { cwd }));
  }
}

export function toggleGroupMenu(anchor) {
  const menu = $("group-menu");
  if (anchoredMenu.anchor === anchor && !menu.hidden) {
    closeAnchoredMenu();
    return;
  }
  groupMenuCwd = anchor.dataset.cwd ?? null;
  const collapsed = state.collapsedGroups.includes(groupMenuCwd);
  $("btn-group-toggle").textContent = collapsed ? t("dialogs.expandGroup") : t("dialogs.collapseGroup");
  $("btn-group-delete").hidden = !groupMenuCwd;
  const inactive = workspaceIsInactive(state.workspaces, groupMenuCwd);
  const inactiveBtn = $("btn-group-inactive");
  inactiveBtn.hidden = !groupMenuCwd;
  inactiveBtn.textContent = inactiveMenuLabel(inactive);
  applyGroupInactiveOperatorGate(inactiveBtn, Boolean(groupMenuCwd));
  probeOpsOperator().then(syncGroupInactiveGate);
  syncGroupMenuPin();
  syncGroupMenuTable();
  openMenuAt(menu, anchor);
}

/** Q7/P1-2：未授权（非 operator）时把「标记为不活跃」置灰并给主机侧授权提示（工作区写端点同入 operator 门）。 */
function applyGroupInactiveOperatorGate(btn, hasCwd) {
  if (!btn) return;
  const denied = hasCwd && opsIsOperatorKnown() === false;
  btn.disabled = !hasCwd || denied;
  if (denied) btn.title = t("workspaces.markInactiveNeedOperator");
  else btn.removeAttribute("title");
}

function syncGroupInactiveGate() {
  if (!$("group-menu").hidden) applyGroupInactiveOperatorGate($("btn-group-inactive"), Boolean(groupMenuCwd));
}

/** dispatch-r14 W-PIN：固定工作区菜单文案（文案随 state.pinnedWorkspaces 切换；未分类空 cwd 不可固定）。 */
function syncGroupMenuPin() {
  const btn = $("btn-pin-workspace");
  if (!btn) return;
  const path = groupMenuCwd ? normalizeWorkspacePath(groupMenuCwd) : "";
  btn.hidden = !path;
  btn.disabled = !path;
  btn.textContent = pinWorkspaceMenuLabel(Boolean(path && state.pinnedWorkspaces.includes(path)));
  // workspace-groups-r1 G5：未分类（空 cwd）没有可归组的工作区路径 ⇒ 「移动到分组」不可用。
  const moveBtn = $("btn-group-move");
  if (moveBtn) {
    moveBtn.hidden = !path;
    moveBtn.disabled = !path;
  }
  // web-group-ux-r2 D5：仅当该工作区已属于某个自定义分组时显示「移出分组」直达项。
  const removeBtn = $("btn-group-remove");
  if (removeBtn) {
    removeBtn.hidden = !path || !groupOfWorkspace(state.workspaceGroups, path);
    removeBtn.disabled = removeBtn.hidden;
  }
}

/** 会话行 ⋮ 当前指向的会话 id（抽屉重画后锚点会换新，选择存这里不掉）。 */
let sessionMenuId = null;

/** 会话行 ⋮（W3；web-pin-menu-r1 U2 精简）：复用同一个 openMenuAt(anchor) 定位器（不另写一套）。 */
export function toggleSessionMenu(anchor, id) {
  const menu = $("session-menu");
  if (anchoredMenu.anchor === anchor && !menu.hidden) {
    closeAnchoredMenu();
    return;
  }
  sessionMenuId = id ?? null;
  syncSessionMenuInactive();
  syncSessionMenuPin();
  probeOpsOperator().then(() => {
    if (!$("session-menu").hidden) syncSessionMenuInactive();
  });
  openMenuAt(menu, anchor);
}

/** dispatch-r14 W-PIN：固定会话菜单文案（目标在 state.pinnedSessions 里 ⇒ 取消固定会话）。 */
function syncSessionMenuPin() {
  const btn = $("btn-pin-session");
  if (!btn) return;
  const id = sessionMenuTarget();
  btn.textContent = pinSessionMenuLabel(Boolean(id && state.pinnedSessions.includes(id)));
}

/** dispatch-r12 U1：「回收槽位（标记不活跃）」只对 live 会话可见/可用（非 live 没有槽位可回收）。 */
function syncSessionMenuInactive() {
  const btn = $("btn-session-inactive");
  if (!btn) return;
  const id = sessionMenuTarget();
  const live =
    Boolean(id) &&
    ((state.liveSessions ?? []).some((row) => row?.id === id) ||
      (state.sessions ?? []).some((row) => row?.id === id && row.live === true));
  btn.hidden = !live;
  btn.disabled = !live;
  if (live && opsIsOperatorKnown() === false) {
    btn.disabled = true;
    btn.title = t("sessionMenu.reclaimNeedOperator");
  } else if (live) {
    btn.title = t("sessionMenu.reclaimTitle");
  }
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

/** 删除工作区（对齐安卓 mobile-r14 #4）：删该 cwd 下全部会话的记录文件（`?delete=1` 连会话文件），
 *  并移出工作区入口；工作区目录及其中其它文件保留不动。 */
export async function deleteWorkspace() {
  const cwd = groupMenuCwd;
  closeAnchoredMenu();
  if (!cwd) return;
  let rows;
  try {
    toast(t("dialogs.countingSessions"));
    rows = await fetchAllSessions();
  } catch (err) {
    showError(t("dialogs.countFailed", { message: err.message }));
    return;
  }
  const ids = rows.filter((row) => normalizeWorkspacePath(row.cwd) === cwd).map((row) => row.id);
  const ok = await confirmDialog({
    message: t("dialogs.deleteWorkspaceConfirm", { cwd, count: ids.length }),
    confirmLabel: t("groupMenu.deleteWorkspace"),
    danger: true,
  });
  if (!ok) return;
  if (ids.length) toast(t("dialogs.deletingSessions", { count: ids.length }));
  const deletedIds = new Set();
  let failed = 0;
  for (const id of ids) {
    try {
      await api(`${endpointPath("session-delete", { id })}?delete=1`, { method: "DELETE", body: {} });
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
      ? t("dialogs.deletedSomeFailed", { done, failed })
      : t("dialogs.deletedOk", { done }),
  );
}

/** 工作区组头 ⋮ 的「标记为不活跃 / 取消不活跃标记」（mobile-ux-r1 契约 A）： */
export async function toggleWorkspaceInactive() {
  const cwd = groupMenuCwd;
  closeAnchoredMenu();
  if (!cwd) return;
  const inactive = !workspaceIsInactive(state.workspaces, cwd);
  try {
    await postWorkspaceInactive(cwd, inactive);
  } catch (err) {
    if (err?.code === "operator_required") {
      markOpsOperatorDenied();
      toast(t("error.operator_required"));
    } else {
      showError(t("dialogs.markWorkspaceFailed", { message: err.message }));
    }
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
  toast(inactive ? t("dialogs.markedInactive", { cwd }) : t("dialogs.unmarkedInactive", { cwd }));
}

/** 工作区组头 ⋮ 的「固定工作区 / 取消固定工作区」（dispatch-r14 W-PIN）：有序列表写回 localStorage */
export function toggleWorkspacePin() {
  const cwd = groupMenuCwd;
  closeAnchoredMenu();
  const path = cwd ? normalizeWorkspacePath(cwd) : "";
  if (!path) return;
  const next = togglePinned(state.pinnedWorkspaces, path);
  state.pinnedWorkspaces = next;
  store(STORE_KEYS.pinnedWorkspaces, serializePinned(next));
  renderDrawer();
  toast(next.includes(path) ? t("dialogs.pinnedWorkspace") : t("dialogs.unpinnedWorkspace"));
}

export function toggleGroupCollapsed() {
  const cwd = groupMenuCwd;
  closeAnchoredMenu();
  if (!cwd) return;
  state.collapsedGroups = toggleCollapsedGroup(state.collapsedGroups, cwd);
  store(STORE_KEYS.collapsedGroups, JSON.stringify(state.collapsedGroups));
  renderDrawer();
}

// 工作区自定义分组弹层（移动到分组 / 分组管理 / 新建分组 + N4 目录多选）搬到 group-dialog.js：
// dialogs.js 798 行撞 800 行模块门（test/web-modules.mjs S2）。这里只转出入口、保留事件接线。
/** 菜单内容区 pointerdown 隔离（外部销毁由 anchored-popup.js 统一：pointerdown/blur/scroll/resize/Esc）。 */
export function bindAnchoredMenu() {
  for (const menu of [$("menu"), $("group-menu"), $("session-menu"), $("live-menu"), $("agent-panel")]) {
    menu.addEventListener("pointerdown", (event) => event.stopPropagation());
  }
}

/** 移动端视觉 R1-D：薄壳抽屉关闭过渡的回退超时（ms）。animationend 缺失时也保证状态收敛。 */
export const DRAWER_CLOSE_FALLBACK_MS = 220;
let drawerCloseTimer = 0;
let drawerCloseHandler = null;

/** 是否播放薄壳抽屉关闭动画：仅 html.pihub-shell 窄屏且未开启减少动效；否则立即隐藏。 */
export function shellDrawerMotionEnabled(drawer = $("drawer"), scrim = $("scrim")) {
  const root = typeof document !== "undefined" ? document.documentElement : null;
  if (!drawer || !scrim || root?.classList?.contains("pihub-shell") !== true) return false;
  if (isWideScreen() || prefersReducedMotion()) return false;
  return true;
}

/** 取消进行中的关闭动画并清掉过渡态类（重复开合/立即重开时不残留）。 */
function cancelDrawerCloseMotion(drawer = $("drawer"), scrim = $("scrim")) {
  if (drawerCloseTimer) {
    clearTimeout(drawerCloseTimer);
    drawerCloseTimer = 0;
  }
  if (drawerCloseHandler && drawer?.removeEventListener) {
    drawer.removeEventListener("animationend", drawerCloseHandler);
  }
  drawerCloseHandler = null;
  drawer?.classList?.remove?.("drawer-closing");
  scrim?.classList?.remove?.("scrim-closing");
}

/** 立即收敛到关闭态（不依赖动画事件）。 */
function finishDrawerClose(drawer = $("drawer"), scrim = $("scrim")) {
  cancelDrawerCloseMotion(drawer, scrim);
  if (drawer) {
    drawer.classList?.remove?.("drawer-dragging", "drawer-dragged");
    drawer.hidden = true;
  }
  if (scrim) scrim.hidden = true;
}

/** 只让抽屉可见（数据已经在 state 里），不重新拉列表。 */
/** 手势拖拽残留只在从未显示/关闭中重开时清；已显示时（拖拽提交）清类会重播入场动画。 */
function resetDrawerGesture(drawer) {
  if (drawer.hidden !== true && !drawer.classList?.contains?.("drawer-closing")) return;
  drawer.classList?.remove?.("drawer-dragging", "drawer-dragged");
  drawer.style?.removeProperty?.("transition");
  drawer.style?.removeProperty?.("transform");
}

export function showDrawer() {
  cancelDrawerCloseMotion();
  const drawer = $("drawer");
  resetDrawerGesture(drawer);
  drawer.hidden = false;
  $("scrim").hidden = false;
  if (!isWideScreen()) $("btn-drawer")?.setAttribute("aria-expanded", "true");
}

/** 桌面侧栏折叠态落到 DOM：`body.sidebar-collapsed` 只在 `@media (min-width:900px)` */
export function applySidebarCollapsed() {
  closeAnchoredMenu();
  document.body.classList.toggle("sidebar-collapsed", state.sidebarCollapsed);
  // 桌面侧栏宽度偏好也按当前视口回放/收紧（拖窗跨断点时与折叠态同一处重算）
  applySidebarWidth();
  const expanded = isWideScreen() ? !state.sidebarCollapsed : !$("drawer").hidden;
  $("btn-drawer")?.setAttribute("aria-expanded", String(expanded));
  applyTopbarChrome();
}

/** 侧栏开关的唯一入口：`#btn-drawer`（☰，fixed；宽屏在内容区顶栏行，窄屏在抽屉头左侧同一行）。 */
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
  else if ($("drawer").hidden || $("drawer").classList?.contains?.("drawer-closing")) openDrawer();
  else closeDrawer();
}

export function openDrawer() {
  if (isWideScreen() && state.sidebarCollapsed) setSidebarCollapsed(false);
  showDrawer();
  loadSessions().catch(() => {});
}

export function closeDrawer() {
  const drawer = $("drawer");
  const scrim = $("scrim");
  if (!isWideScreen()) $("btn-drawer")?.setAttribute("aria-expanded", "false");
  // 宽屏抽屉常驻（CSS 强制 display），窄屏薄壳才播关闭动画；重复 close 不重启计时。
  if (!shellDrawerMotionEnabled(drawer, scrim) || !drawer || !scrim || drawer.hidden) {
    finishDrawerClose(drawer, scrim);
    return;
  }
  if (drawer.classList?.contains?.("drawer-closing")) return;
  cancelDrawerCloseMotion(drawer, scrim);
  drawer.classList?.add?.("drawer-closing");
  scrim.classList?.add?.("scrim-closing");
  const settle = () => {
    if (drawer.classList?.contains?.("drawer-closing")) finishDrawerClose(drawer, scrim);
  };
  drawerCloseHandler = settle;
  drawer.addEventListener?.("animationend", settle);
  drawerCloseTimer = setTimeout(settle, DRAWER_CLOSE_FALLBACK_MS);
}

/** 菜单与抽屉：侧栏开合、锚定菜单、组菜单、全局键盘、收起全部过程、重命名（由 app.js#wire 调用）。 */
export function bindDialogs() {
  bindSidebarResize();
  $("btn-drawer").addEventListener("click", toggleSidebar);
  // 跨断点拖窗：顶栏入口/☰ 的 aria 语义都跟着宽度变（applySidebarCollapsed 内部会转调 applyTopbarChrome）
  window.addEventListener("resize", applySidebarCollapsed);
  // 图标栏 ⋯ 与顶栏 ⋯ 走同一个定位器：菜单从被点的按钮旁长出（R8-F1）
  $("btn-rail-more").addEventListener("click", () => toggleMenuAt($("btn-rail-more")));
  linkMsgMenu(runMsgAction);
  bindMsgContextMenu();
  bindAnchoredMenu();
  // 组头 ⋮ 菜单（与顶栏 ⋯ 同一个 openMenuAt 定位器）
  $("btn-group-toggle").addEventListener("click", toggleGroupCollapsed);
  $("btn-group-inactive").addEventListener("click", () => toggleWorkspaceInactive());
  $("btn-pin-workspace").addEventListener("click", () => toggleWorkspacePin());
  $("btn-group-move").addEventListener("click", () => {
    closeAnchoredMenu();
    openMoveGroupDialog(groupMenuCwd ?? "");
  });
  $("btn-group-remove").addEventListener("click", () => {
    closeAnchoredMenu();
    const cwd = groupMenuCwd;
    if (!cwd) return;
    saveWorkspaceGroups(moveWorkspaceToGroup(state.workspaceGroups, cwd, ""));
    renderDrawer();
    toast(t("drawer.groupRemoveDone"));
  });
  $("btn-group-delete").addEventListener("click", () => deleteWorkspace());
  // B-19：组头菜单新增项（w1 index.html 的 [data-group-act] 按钮）走同一委托入口
  $("group-menu").addEventListener("click", (event) => {
    const btn = event.target instanceof Element ? event.target.closest("[data-group-act]") : null;
    if (btn) runGroupMenuAction(btn.dataset.groupAct ?? "");
  });
  // workspace-groups-r1：移动弹层（点项即选）+ 分组管理弹层（事件委托容器）
  $("move-group-list").addEventListener("click", (event) => {
    const raw = event.target instanceof Element ? event.target : null;
    if (!raw) return;
    const createNew = raw.closest("[data-move-group-new]");
    if (createNew) {
      groupDialogHandlers.startMoveToNewGroup();
      return;
    }
    const target = raw.closest("[data-target-group]");
    if (!target) return;
    groupDialogHandlers.chooseMoveGroup(target.dataset.targetGroup ?? "");
  });
  $("move-group-cancel").addEventListener("click", closeGroupModals);
  bindGroupTabMenu();
  bindGroupAddDialog();
  $("group-manage-new").addEventListener("submit", groupDialogHandlers.submitNewGroup);
  $("group-manage-close").addEventListener("click", closeGroupModals);
  // N4（user-todo-20261220-r2）：新建分组弹层的目录多选区（动态骨架 + 单一委托 click 监听）。
  bindGroupDirPicker();
  $("scrim").addEventListener("click", closeDrawer);
  // 键盘：Esc 关「更多」菜单 / 窄屏抽屉；Ctrl(⌘)+K 直接跳到会话搜索
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      // 统一单入口（client-audit 02 R3 / 03 W3）：栈顶弹层由 modal-focus.js#closeTopModal 按 LIFO 分派
      // （各模块注册 closer，关闭时同步回收 history 条目）；下面的旧 if 链只作栈外直接 hidden 的兼容兜底。
      if (closeTopModal()) return;
      // 分组弹层开着时 Esc 先关弹层（D12 返回键语义）
      if (!$("move-group-modal").hidden || !$("group-manage-modal").hidden) {
        closeGroupModals();
        return;
      }
      // W-1 部分修复（multiplatform-adapt-r1）：这五个自绘弹层补 Esc 关闭；叠层时上层（子面板）先关。
      if ($("pi-config-panel") && !$("pi-config-panel").hidden) { closePiConfigPanel(); return; }
      if ($("ops-panel") && !$("ops-panel").hidden) { closeOpsPanel(); return; }
      if ($("usage-stats") && !$("usage-stats").hidden) { closeUsageStats(); return; }
      if ($("settings") && !$("settings").hidden) { closeSettings(); return; }
      if ($("first-run") && !$("first-run").hidden) { dismissFirstRun(); return; }
      // 行内编辑先吃 Esc（取消编辑、恢复原气泡；不动底部草稿）：它是最新一次用户动作
      if (cancelInlineEdit()) return;
      if (closeAnchoredMenu()) return;
      // 宽屏下抽屉是常驻侧栏，不接受 Esc 关闭
      if (!isWideScreen() && !$("drawer").hidden) closeDrawer();
      return;
    }
    const action = hotkeyAction(event);
    if (action) {
      event.preventDefault();
      if (action === HOTKEY_ACTIONS.SEARCH) {
        openDrawer();
        focusDrawerSearch();
      } else {
        // Ctrl/⌘+B：折叠/展开侧栏（与参考端 DSH 的 sidebar.left.toggle 同一个键位习惯）
        toggleSidebar();
      }
      return;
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
  // D11（dispatch-r14 W-MULTI）：多选工具条按钮 + 分享预览面板 + 轮次多选单击捕获（app.js 的 wire 不改）
  bindSelection();
  bindSelectTextModal();
  bindSessionTree(commitRewind);
}
