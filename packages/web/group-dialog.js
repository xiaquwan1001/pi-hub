// 工作区自定义分组弹层（workspace-groups-r1 G5/G6/G7 + N4 user-todo-20261220-r2 + R1 + web-group-ux-r2）：
//   - 「移动到分组」弹层（点项即选；末项「新建分组并移入…」带入当前 cwd）；
//   - 新建分组弹层（名称 + 已有工作区多选 + 目录多选）；N4：提交时逐条校验目录
//     （`GET /v1/workspace?path=`），任一无效就中止并提示 `drawer.groupBadDir`（不半成功）；通过后建组（剥旧组）
//     + 登记本地工作区（清 hidden）+ 切新组 tab（PLAN D-N4-1）；提交路径 = 已有勾选 ∪ 校验通过的新目录；
//   - R2：已有分组气泡右键 / 长按 弹锚定菜单（重命名/添加工作区…/删除）；
//     重命名在气泡内联输入（Enter/失焦提交、Esc 取消，不弹浏览器提示框）；
//   - 分组排序改为拖拽标签（pointer 事件，touch/鼠标均可用；点击选中语义不变）。
// 纯逻辑在 workspace-groups.js / workspaces.js，目录校验/登记复用 group-add-dialog.js 的共享出口。
// 从 dialogs.js 搬出（dialogs.js 撞 800 行模块门）：dialogs.js 只保留转出与 bindDialogs 接线。
import { $, state } from "./state.js";
import { toast } from "./net.js";
import { t } from "./i18n.js";
import { normalizeWorkspacePath } from "./model.js";
import {
  ALL_GROUP_TAB,
  createWorkspaceGroupWithPaths,
  deleteWorkspaceGroup,
  groupOfWorkspace,
  moveWorkspaceGroupToIndex,
  moveWorkspaceToGroup,
  nextActiveGroupTabAfterCreate,
  renameWorkspaceGroup,
} from "./workspace-groups.js";
import { renderDrawer, saveWorkspaceGroups } from "./sessions.js";
import { setActiveWorkspaceGroupTab } from "./session-prefs.js";
import { invalidateInteractionOrder } from "./drawer-order.js";
import { closeGroupDirPicker, openGroupDirPicker, selectedGroupDirPaths } from "./group-dir-picker.js";
import {
  openAddWorkspacesDialog,
  registerLocalWorkspacePaths,
  resetManageExistingPicker,
  selectedManageExistingPaths,
  validateWorkspaceDirs,
} from "./group-add-dialog.js";
import { closeModal, openModal, registerModalCloser } from "./modal-focus.js";
import { bindLongPress, closeAnchoredPopup, openAnchoredPopup } from "./anchored-popup.js";
import { confirmDialog } from "./confirm-dialog.js";

/** 「移动到分组」弹层的目标 cwd。 */
let moveGroupCwd = "";

/** 分组气泡锚定菜单状态（单一实例，懒创建）。 */
let tabMenuEl = null;
let tabMenuGroupId = "";
let tabMenuTab = null;
let tabMenuBound = false;

/** 提交在飞闸：目录校验是 async（逐个请求 `/v1/workspace?path=`），连点不许建出两个组。 */
let creatingGroup = false;

function clearGroupManageError() {
  const el = $("group-manage-error");
  if (!el) return;
  el.hidden = true;
  el.textContent = "";
}

function setGroupManageError(message) {
  const el = $("group-manage-error");
  if (!el) return;
  el.textContent = message || "";
  el.hidden = !message;
}

export function closeGroupModals() {
  closeModal("move-group-modal");
  closeModal("group-manage-modal");
  moveGroupCwd = "";
  creatingGroup = false;
  clearGroupManageError();
  closeGroupDirPicker();
}

registerModalCloser("move-group-modal", closeGroupModals);
registerModalCloser("group-manage-modal", closeGroupModals);

/** 打开「移动到分组」弹层：列出未分组 + 各自定义分组，当前归属项打勾/置灰标记。 */
export function openMoveGroupDialog(cwd = "") {
  moveGroupCwd = cwd ? normalizeWorkspacePath(cwd) : "";
  if (!moveGroupCwd) return;
  const list = $("move-group-list");
  if (!list) return;
  list.textContent = "";
  const current = groupOfWorkspace(state.workspaceGroups, moveGroupCwd);
  const entries = [
    { id: "", name: t("drawer.groupUngrouped") },
    ...state.workspaceGroups.map((g) => ({ id: g.id, name: g.name })),
  ];
  let activeId = "";
  entries.forEach((entry, index) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = `move-group-option-${index}`;
    btn.className = "group-pick-item" + (entry.id === current ? " active" : "");
    btn.dataset.targetGroup = entry.id;
    btn.setAttribute("role", "option");
    btn.setAttribute("aria-selected", entry.id === current ? "true" : "false");
    if (!activeId && entry.id === current) activeId = btn.id;
    btn.textContent = entry.name;
    if (entry.id === current) btn.append(document.createTextNode(` · ${t("drawer.groupCurrent")}`));
    list.append(btn);
  });
  const createAndMove = document.createElement("button");
  createAndMove.type = "button";
  createAndMove.className = "group-pick-item group-pick-new";
  createAndMove.dataset.moveGroupNew = "true";
  createAndMove.setAttribute("role", "option");
  createAndMove.setAttribute("aria-selected", "false");
  createAndMove.textContent = t("drawer.groupCreateAndMove");
  list.append(createAndMove);
  if (!activeId) activeId = entries.length ? "move-group-option-0" : "";
  if (activeId) list.setAttribute("aria-activedescendant", activeId);
  else list.removeAttribute?.("aria-activedescendant");
  openModal("move-group-modal");
}

function chooseMoveGroup(targetGroupId) {
  if (!moveGroupCwd) return;
  const next = moveWorkspaceToGroup(state.workspaceGroups, moveGroupCwd, targetGroupId);
  saveWorkspaceGroups(next);
  renderDrawer();
  closeGroupModals();
  toast(t("dialogs.groupMoved"));
}

/**
 * 新建分组弹层（唯一弹层形态）：只渲染新建表单（名称 + 目录多选），不展示已有分组管理列表。
 * 参数保留 `options.createOnly` 兼容既有调用方；无论是否传入都只开新建表单。
 */
export function openGroupManageDialog(options = {}) {
  creatingGroup = false;
  clearGroupManageError();
  const title = $("group-manage-title");
  if (title) title.textContent = t("drawer.groupCreate");
  const input = $("group-manage-new-name");
  if (input) input.value = "";
  resetManageExistingPicker(options?.selectedPaths ?? []);
  openGroupDirPicker();
  openModal("group-manage-modal");
  if (input) input.focus();
}

/** 事件目标 → 气泡元素与分组记录（只认现有自定义分组；「全部」与「新建分组」不算）。 */
function groupTabHit(event) {
  const raw = event?.target;
  const tab = raw && typeof raw.closest === "function" ? raw.closest("[data-group-tab]") : null;
  if (!tab) return null;
  const id = tab.dataset?.groupTab ?? "";
  const group = state.workspaceGroups.find((g) => g.id === id);
  return group ? { tab, group } : null;
}

function ensureTabMenu() {
  if (tabMenuEl) return tabMenuEl;
  const menu = document.createElement("div");
  menu.id = "group-tab-menu";
  menu.className = "ctx-menu group-tab-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", t("drawer.groupManage"));
  menu.hidden = true;
  menu.addEventListener("pointerdown", (event) => event.stopPropagation());
  menu.addEventListener("click", onTabMenuClick);
  document.body.append(menu);
  tabMenuEl = menu;
  return menu;
}

/** 菜单项表（顺序固定：重命名 / 添加工作区… / 删除；排序改走拖拽标签，不再放上移/下移）。 */
function tabMenuItems(groupId) {
  const groups = state.workspaceGroups;
  if (!groups.some((g) => g.id === groupId)) return [];
  return [
    { act: "rename", label: t("drawer.groupRename") },
    { act: "add-workspaces", label: t("drawer.groupAddWorkspaces") },
    { act: "delete", label: t("drawer.groupDelete") },
  ];
}

function openTabMenu(tab, groupId) {
  if (!tab || !state.workspaceGroups.some((g) => g.id === groupId)) return;
  const menu = ensureTabMenu();
  menu.textContent = "";
  for (const item of tabMenuItems(groupId)) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.dataset.groupTabAct = item.act;
    btn.setAttribute("role", "menuitem");
    btn.textContent = item.label;
    if (item.disabled) btn.disabled = true;
    menu.append(btn);
  }
  tabMenuGroupId = groupId;
  tabMenuTab = tab;
  openAnchoredPopup(menu, tab, {
    place: "below",
    onClose: () => {
      tabMenuGroupId = "";
      tabMenuTab = null;
    },
  });
}

/** 右键 / 长按分组 chip 打开锚定菜单的统一入口。 */
export function openGroupTabMenu(anchor, groupId) {
  openTabMenu(anchor, groupId);
}

export function closeGroupTabMenu() {
  if (!tabMenuEl || tabMenuEl.hidden) return false;
  closeAnchoredPopup(tabMenuEl);
  tabMenuGroupId = "";
  tabMenuTab = null;
  return true;
}

function onTabMenuClick(event) {
  const raw = event?.target;
  const btn = raw && typeof raw.closest === "function" ? raw.closest("[data-group-tab-act]") : null;
  if (!btn || btn.disabled) return;
  const act = btn.dataset?.groupTabAct ?? "";
  const id = tabMenuGroupId;
  const tab = tabMenuTab;
  closeGroupTabMenu();
  handleGroupTabAction(act, id, tab);
}

async function handleGroupTabAction(act, id, tab) {
  const current = state.workspaceGroups.find((g) => g.id === id);
  if (!current) return;
  if (act === "rename") {
    startGroupRename(tab, id);
    return;
  }
  if (act === "add-workspaces") {
    openAddWorkspacesDialog(id);
    return;
  }
  if (act === "delete") {
    if (!(await confirmDialog({ message: t("dialogs.groupDeleteConfirm", { name: current.name }), confirmLabel: t("drawer.groupDelete"), danger: true }))) return;
    saveWorkspaceGroups(deleteWorkspaceGroup(state.workspaceGroups, id));
    renderDrawer();
  }
}

/** 气泡内联重命名：把标签换成 <input>，Enter/失焦提交、Esc 取消、空名不提交（不弹浏览器提示框/中心弹窗）。 */
function startGroupRename(tabEl, groupId) {
  const group = state.workspaceGroups.find((g) => g.id === groupId);
  const chip = tabEl && tabEl.dataset?.groupTab ? tabEl : document.querySelector?.(`#workspace-group-tabs [data-group-tab="${groupId}"]`);
  tabEl = chip || tabEl;
  if (!group || !tabEl) return;
  if (tabEl.querySelector?.(".group-tab-rename-input")) return;
  tabEl.textContent = "";
  const input = document.createElement("input");
  input.type = "text";
  input.className = "group-tab-rename-input";
  input.value = group.name;
  input.setAttribute("aria-label", t("drawer.groupRename"));
  input.spellcheck = false;
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    if (save && String(input.value ?? "").trim()) {
      saveWorkspaceGroups(renameWorkspaceGroup(state.workspaceGroups, groupId, input.value));
    }
    renderDrawer();
  };
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault?.();
      finish(true);
    } else if (event.key === "Escape") {
      event.preventDefault?.();
      event.stopPropagation?.();
      finish(false);
    }
  });
  input.addEventListener("blur", () => finish(true));
  tabEl.append(input);
  input.focus();
  input.select?.();
}

const GROUP_DRAG_THRESHOLD_PX = 6;
let tabDrag = null;
let suppressTabClick = false;

function groupTabsOf(host) {
  return [...(host.children ?? [])].filter((el) => el && el.dataset?.groupTab && el.dataset.groupTab !== ALL_GROUP_TAB);
}

function clearDropMarks(host) {
  for (const el of groupTabsOf(host)) {
    el.classList?.remove?.("group-tab-drop-before");
    el.classList?.remove?.("group-tab-drop-after");
  }
}

/** 拖拽落点 = 移除源组后的剩余组列表里的插入下标（0..n-1）；按指针 x 与各 chip 中心比较。 */
function computeGroupDropIndex(host, clientX, draggedId) {
  const remaining = state.workspaceGroups.filter((g) => g.id !== draggedId);
  if (!remaining.length) return 0;
  for (let i = 0; i < remaining.length; i += 1) {
    const tab = groupTabsOf(host).find((el) => el.dataset?.groupTab === remaining[i].id);
    const rect = tab?.getBoundingClientRect?.();
    if (!rect) continue;
    const center = ((rect.left ?? 0) + (rect.right ?? 0)) / 2;
    if (clientX < center) return i;
  }
  return remaining.length;
}

function markDropTarget(host, draggedId, dropIndex) {
  clearDropMarks(host);
  if (dropIndex == null) return;
  const remaining = state.workspaceGroups.filter((g) => g.id !== draggedId);
  const target = remaining[dropIndex];
  if (target) {
    const tab = groupTabsOf(host).find((el) => el.dataset?.groupTab === target.id);
    tab?.classList?.add?.("group-tab-drop-before");
    return;
  }
  const last = remaining[remaining.length - 1];
  if (!last) return;
  const lastTab = groupTabsOf(host).find((el) => el.dataset?.groupTab === last.id);
  lastTab?.classList?.add?.("group-tab-drop-after");
}

function finishTabDrag(host, commit) {
  if (!tabDrag) return;
  const current = tabDrag;
  tabDrag = null;
  current.tab?.classList?.remove?.("group-tab-dragging");
  clearDropMarks(host);
  host.classList?.remove?.("group-tabs-reordering");
  if (current.pointerId != null) {
    try { current.tab.releasePointerCapture?.(current.pointerId); } catch { /* no active capture */ }
  }
  if (!current.active) return;
  suppressTabClick = true;
  if (!commit || current.dropIndex == null) return;
  const next = moveWorkspaceGroupToIndex(state.workspaceGroups, current.id, current.dropIndex);
  if (JSON.stringify(next) === JSON.stringify(state.workspaceGroups)) return;
  saveWorkspaceGroups(next);
  renderDrawer();
}

/**
 * 分组标签拖拽排序（touch/鼠标均可用）：
 *   - 按下后位移超过阈值才进入拖拽，不抢单击选中；拖动期间阻止默认行为（配合 CSS touch-action: pan-y
 *     只放行纵向滚动，不破坏页面滚动/锚定浮层）；
 *   - 松手时按落点下标改序并写回分组偏好（不动工作区排序档与组内会话顺序）；
 *   - 拖拽结束后吞掉紧随的那一次 click，避免误切 tab。
 */
function bindGroupTabDrag(host) {
  host.addEventListener("pointerdown", (event) => {
    if (host.hidden) return;
    suppressTabClick = false;
    if (event.button != null && event.button !== 0) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target || target.closest?.(".group-tab-rename-input")) return;
    const tab = target.closest?.("[data-group-tab]");
    if (!tab) return;
    const id = tab.dataset?.groupTab ?? "";
    if (!state.workspaceGroups.some((g) => g.id === id)) return;
    tabDrag = {
      pointerId: event.pointerId ?? null,
      id,
      tab,
      startX: event.clientX ?? 0,
      startY: event.clientY ?? 0,
      active: false,
      dropIndex: null,
    };
    if (event.pointerId != null) {
      // 捕获到标签本身：移出标签仍能冒泡到 host 排序，短按的 click 也不会被重定向到分组栏。
      try { tab.setPointerCapture?.(event.pointerId); } catch { /* not capturable */ }
    }
  });
  host.addEventListener("pointermove", (event) => {
    if (!tabDrag) return;
    if (tabDrag.pointerId != null && event.pointerId != null && event.pointerId !== tabDrag.pointerId) return;
    const x = event.clientX ?? 0;
    const y = event.clientY ?? 0;
    if (!tabDrag.active) {
      if (Math.hypot(x - tabDrag.startX, y - tabDrag.startY) < GROUP_DRAG_THRESHOLD_PX) return;
      tabDrag.active = true;
      tabDrag.tab?.classList?.add?.("group-tab-dragging");
      host.classList?.add?.("group-tabs-reordering");
      closeGroupTabMenu();
    }
    event.preventDefault?.();
    const dropIndex = computeGroupDropIndex(host, x, tabDrag.id);
    if (dropIndex !== tabDrag.dropIndex) {
      tabDrag.dropIndex = dropIndex;
      markDropTarget(host, tabDrag.id, dropIndex);
    }
  });
  const end = (event, commit) => {
    if (!tabDrag) return;
    if (tabDrag.pointerId != null && event?.pointerId != null && event.pointerId !== tabDrag.pointerId) return;
    if (commit && tabDrag.active && typeof event?.clientX === "number") {
      tabDrag.dropIndex = computeGroupDropIndex(host, event.clientX, tabDrag.id);
    }
    finishTabDrag(host, commit);
  };
  host.addEventListener("pointerup", (event) => end(event, true));
  host.addEventListener("pointercancel", (event) => end(event, false));
  host.addEventListener("click", (event) => {
    if (!suppressTabClick) return;
    suppressTabClick = false;
    if (event.detail === 0) return; // 手势未产生 click 时，不拦截下一次键盘激活。
    event.preventDefault?.();
    event.stopPropagation?.();
  }, true);
}

/** 已有分组气泡的右键 / 长按锚定菜单 + 拖拽排序接线（dialogs.js#bindDialogs 调一次）；长按与销毁统一走 anchored-popup.js。 */
export function bindGroupTabMenu() {
  if (tabMenuBound) return;
  const host = $("workspace-group-tabs");
  if (!host) return;
  tabMenuBound = true;
  host.addEventListener("contextmenu", (event) => {
    if (host.hidden) return;
    const hit = groupTabHit(event);
    if (!hit) return;
    event.preventDefault?.();
    openTabMenu(hit.tab, hit.group.id);
  });
  bindLongPress(host, "[data-group-tab]", (info) => {
    if (host.hidden) return;
    const hit = groupTabHit({ target: info.target });
    if (!hit) return;
    suppressTabClick = true; // 长按松手可能仍产生 click，打开菜单不应顺带切组。
    openTabMenu(hit.tab, hit.group.id);
  });
  bindGroupTabDrag(host);
}

/** 建组收尾：写分组（唯一入口）→ 登记本地工作区 → 切新组 tab（D-N4-1）→ 重画抽屉 / 关层 / 清表单。 */
function applyCreatedGroup(nextGroups, paths, input) {
  saveWorkspaceGroups(nextGroups);
  if (paths.length) registerLocalWorkspacePaths(paths);
  setActiveWorkspaceGroupTab(nextActiveGroupTabAfterCreate(state.workspaceGroups));
  invalidateInteractionOrder({ workspace: true, sessions: true });
  if (input) input.value = "";
  clearGroupManageError();
  renderDrawer();
  closeGroupModals();
}

/** 带目录的异步提交：全部校验通过才建组（已有勾选 ∪ 校验通过的目录）；失败保留弹层并显示 `drawer.groupBadDir`（不半成功）。 */
async function submitNewGroupWithDirs(name, existing, picked, input) {
  let validated = [];
  try {
    validated = await validateWorkspaceDirs(picked);
  } catch (err) {
    setGroupManageError(err?.message || t("drawer.groupBadDir", { path: "" }));
    return false;
  }
  const paths = [...existing, ...validated];
  if (!paths.length) return false;
  applyCreatedGroup(createWorkspaceGroupWithPaths(state.workspaceGroups, name, paths), paths, input);
  return true;
}

function submitNewGroup(event) {
  event.preventDefault();
  if (creatingGroup) return;
  const input = $("group-manage-new-name");
  const name = input ? input.value : "";
  if (!name.trim()) return;
  clearGroupManageError();
  const existing = selectedManageExistingPaths();
  const picked = selectedGroupDirPaths();
  if (!picked.length) {
    // 无新增目录：同步完成（可只带已有工作区，或旧行为建空组），不引入等待
    const paths = existing;
    applyCreatedGroup(createWorkspaceGroupWithPaths(state.workspaceGroups, name, paths), paths, input);
    return;
  }
  creatingGroup = true;
  submitNewGroupWithDirs(name, existing, picked, input)
    .catch(() => {
      setGroupManageError(t("drawer.groupBadDir", { path: picked[0] ?? "" }));
    })
    .finally(() => {
      creatingGroup = false;
    });
}

/** 「移动到分组 → 新建分组并移入…」：关掉移动弹层，把当前 cwd 作为已选已有工作区带入新建分组弹层。 */
function startMoveToNewGroup() {
  const cwd = moveGroupCwd;
  closeGroupModals();
  openGroupManageDialog({ selectedPaths: cwd ? [cwd] : [] });
}

/** dialogs.js#bindDialogs 的事件接线入口（点击/提交仍挂在原 DOM 上，行数留给 dialogs.js）。 */
export const groupDialogHandlers = {
  submitNewGroup,
  chooseMoveGroup,
  startMoveToNewGroup,
};
