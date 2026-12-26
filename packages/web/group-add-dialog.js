// 已有工作区多选器（web-group-ux-r2）：
//   - 「添加工作区到分组」弹层（从分组 chip ⋯ / 空组引导卡进入）：多选已有工作区 → 批量 moveWorkspacesToGroup；
//   - 新建分组弹层里的「已有工作区」区：勾选路径随新建分组一并归入新组；
//   - 与 group-dir-picker.js（磁盘目录浏览器）并列，互不替代；提交去重由 createWorkspaceGroupWithPaths 负责。
// 纯逻辑在 workspace-groups.js，这里只做 DOM 与 IO。语言键表在 i18n/group-ux.*.js。
import { $, state } from "./state.js";
import { toast } from "./net.js";
import { t } from "./i18n.js";
import { normalizeWorkspacePath } from "./workspaces.js";
import { guessHome, workspaceHeader } from "./model-view.js";
import { groupOfWorkspace, moveWorkspacesToGroup } from "./workspace-groups.js";
import { saveWorkspaceGroups } from "./session-prefs.js";
import { renderDrawer } from "./drawer.js";
import { closeModal, openModal, registerModalCloser } from "./modal-focus.js";

let bound = false;
let addTargetGroupId = "";
let addSelected = new Set();
let manageSelected = new Set();

/**
 * 当前可用工作区（`state.workspaces` ∪ 会话 cwd；归一化去重，保首次出现顺序）。
 * 展示名取路径末段（`workspaceHeader`）；路径用完整归一化路径。
 * @returns {Array<{path:string,name:string}>}
 */
export function existingWorkspaceOptions() {
  const map = new Map();
  for (const w of state.workspaces) {
    if (!w || w.exists === false) continue;
    const path = normalizeWorkspacePath(w.path);
    if (path && !map.has(path)) map.set(path, { path, rawName: typeof w.name === "string" ? w.name.trim() : "" });
  }
  for (const s of state.sessions) {
    if (!s || s.cwdExists === false) continue;
    const path = normalizeWorkspacePath(s.cwd);
    if (path && !map.has(path)) map.set(path, { path, rawName: "" });
  }
  const paths = [...map.keys()];
  const home = guessHome(paths);
  return paths.map((path) => {
    const raw = map.get(path);
    const header = workspaceHeader(path, home);
    return { path, name: raw.rawName || header.name };
  });
}

function groupNameById(groupId) {
  if (!groupId) return "";
  return state.workspaceGroups.find((g) => g.id === groupId)?.name ?? "";
}

function buildOptionRow(opt, { targetGroupId, selected }) {
  const currentGroupId = groupOfWorkspace(state.workspaceGroups, opt.path);
  const inTarget = Boolean(targetGroupId) && currentGroupId === targetGroupId;
  const checked = !inTarget && selected.has(opt.path);
  const row = document.createElement("label");
  row.className = "group-pick-check" + (inTarget ? " already" : "");
  row.dataset.path = opt.path;
  row.setAttribute("role", "option");
  row.setAttribute("aria-selected", checked ? "true" : "false");
  const input = document.createElement("input");
  input.type = "checkbox";
  input.className = "group-pick-input";
  input.dataset.groupPickPath = opt.path;
  input.checked = checked;
  input.disabled = inTarget;
  input.setAttribute("aria-label", opt.path);
  const body = document.createElement("span");
  body.className = "group-pick-body";
  const name = document.createElement("span");
  name.className = "group-pick-name";
  name.textContent = opt.name;
  const path = document.createElement("span");
  path.className = "group-pick-path";
  path.textContent = opt.path;
  path.title = opt.path;
  body.append(name, path);
  const tag = document.createElement("span");
  tag.className = "group-pick-tag";
  tag.textContent = inTarget
    ? t("drawer.groupInThisGroup", { name: groupNameById(currentGroupId) || opt.name })
    : (groupNameById(currentGroupId) || t("drawer.groupUngrouped"));
  row.append(input, body, tag);
  return row;
}

function renderExistingList(container, options) {
  if (!container) return;
  container.textContent = "";
  const items = existingWorkspaceOptions();
  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "empty group-pick-empty";
    empty.textContent = t("drawer.groupPickExistingEmpty");
    container.append(empty);
    return;
  }
  for (const opt of items) container.append(buildOptionRow(opt, options));
}

function syncRowSelection(input, selected) {
  const row = input && typeof input.closest === "function" ? input.closest(".group-pick-check") : null;
  if (row) row.setAttribute("aria-selected", selected ? "true" : "false");
}

function syncAddConfirm() {
  const btn = $("add-workspaces-confirm");
  if (!btn) return;
  btn.textContent = t("drawer.groupAddConfirm", { n: addSelected.size });
  btn.disabled = addSelected.size === 0;
}

function renderAddList() {
  const targetName = groupNameById(addTargetGroupId);
  renderExistingList($("add-workspaces-list"), { targetGroupId: addTargetGroupId, selected: addSelected });
  const title = $("add-workspaces-title");
  if (title) title.textContent = t("drawer.groupAddWorkspacesTitle", { name: targetName });
  syncAddConfirm();
}

/** 打开「添加工作区到 {name}」多选弹层（目标不存在则忽略）。 */
export function openAddWorkspacesDialog(groupId = "") {
  const group = state.workspaceGroups.find((g) => g.id === groupId);
  if (!group) return false;
  addTargetGroupId = group.id;
  addSelected = new Set();
  renderAddList();
  openModal("add-workspaces-modal");
  return true;
}

/** 关闭「添加工作区」弹层并清空本次选择（Esc / 取消 / 确认后统一走这里）。 */
export function closeAddWorkspacesDialog() {
  closeModal("add-workspaces-modal");
  addTargetGroupId = "";
  addSelected = new Set();
  return true;
}

registerModalCloser("add-workspaces-modal", closeAddWorkspacesDialog);

/** 新建分组弹层里的「已有工作区」区：重置并渲染（预选路径来自「移动到分组 → 新建分组并移入」）。 */
export function resetManageExistingPicker(rawPaths = []) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(rawPaths) ? rawPaths : []) {
    const path = normalizeWorkspacePath(raw);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    out.push(path);
  }
  manageSelected = new Set(out);
  renderExistingList($("group-manage-existing"), { targetGroupId: "", selected: manageSelected });
}

/** 新建分组弹层里已勾选的已有工作区（归一化保序）。 */
export function selectedManageExistingPaths() {
  return [...manageSelected];
}

function confirmAddWorkspaces() {
  if (!addTargetGroupId) return;
  const group = state.workspaceGroups.find((g) => g.id === addTargetGroupId);
  const paths = [...addSelected];
  if (!group || !paths.length) return;
  const next = moveWorkspacesToGroup(state.workspaceGroups, paths, group.id);
  saveWorkspaceGroups(next);
  closeAddWorkspacesDialog();
  renderDrawer();
  toast(t("drawer.groupAddedCount", { n: paths.length }));
}

function onAddListChange(event) {
  const raw = event?.target;
  const input = raw && typeof raw.closest === "function" ? raw.closest("input[data-group-pick-path]") : null;
  if (!input || input.disabled) return;
  const path = input.dataset?.groupPickPath ?? "";
  if (!path) return;
  if (input.checked) addSelected.add(path);
  else addSelected.delete(path);
  syncRowSelection(input, addSelected.has(path));
  syncAddConfirm();
}

function onManageListChange(event) {
  const raw = event?.target;
  const input = raw && typeof raw.closest === "function" ? raw.closest("input[data-group-pick-path]") : null;
  if (!input || input.disabled) return;
  const path = input.dataset?.groupPickPath ?? "";
  if (!path) return;
  if (input.checked) manageSelected.add(path);
  else manageSelected.delete(path);
  syncRowSelection(input, manageSelected.has(path));
}

/** dialogs.js#bindDialogs 调一次：绑定弹层表单/取消/复选变更（单一委托监听）。 */
export function bindGroupAddDialog() {
  if (bound) return;
  const form = $("add-workspaces-form");
  if (form) {
    form.addEventListener("submit", (event) => {
      event.preventDefault?.();
      confirmAddWorkspaces();
    });
  }
  const modal = $("add-workspaces-modal");
  if (modal) {
    modal.addEventListener("click", (event) => {
      const raw = event?.target;
      const cancel = raw && typeof raw.closest === "function" ? raw.closest("#add-workspaces-cancel") : null;
      if (!cancel) return;
      event.preventDefault?.();
      closeAddWorkspacesDialog();
    });
  }
  const addList = $("add-workspaces-list");
  if (addList) addList.addEventListener("change", onAddListChange);
  const manageList = $("group-manage-existing");
  if (manageList) manageList.addEventListener("change", onManageListChange);
  bound = true;
}
