// 分组选择面板的「已有工作区」区 + 「添加工作区到分组」弹层（web-group-ux-r2）：
//   - 「添加工作区到分组」弹层（从分组 chip 菜单 / 空组引导卡进入）：多选已有工作区 + 浏览磁盘目录
//     → 确认后批量 moveWorkspacesToGroup（新目录先校验/登记本地工作区）；
//   - 新建分组弹层里的「已有工作区」区：勾选路径随新建分组一并归入新组；
//   - 两个弹层共用同一套已有工作区行渲染与 group-dir-picker.js 磁盘目录入口；提交去重由
//     createWorkspaceGroupWithPaths / moveWorkspacesToGroup 负责。语言键表在 i18n/group-ux.*.js。
import { $, state, store } from "./state.js";
import { api, toast } from "./net.js";
import { endpointPath } from "./protocol-path.js";
import { t } from "./i18n.js";
import { SETTINGS_STORE_KEYS } from "./model-settings.js";
import {
  addLocalWorkspacePaths,
  mergeWorkspaceList,
  normalizeWorkspacePath,
  parsePathList,
  removeHiddenWorkspacePaths,
  serializePathList,
} from "./workspaces.js";
import { guessHome, workspaceHeader } from "./model-view.js";
import { groupOfWorkspace, moveWorkspacesToGroup } from "./workspace-groups.js";
import { saveWorkspaceGroups } from "./session-prefs.js";
import { renderDrawer } from "./drawer.js";
import { closeModal, openModal, registerModalCloser } from "./modal-focus.js";
import { closeGroupDirPicker, openGroupDirPicker, selectedGroupDirPaths } from "./group-dir-picker.js";

/** 逐条校验所选目录（必须存在且 isDir）；任一无效 ⇒ 抛 drawer.groupBadDir（含 path），不半成功。 */
export async function validateWorkspaceDirs(rawPaths) {
  const checked = [];
  for (const raw of rawPaths) {
    const path = normalizeWorkspacePath(raw);
    if (!path) throw new Error(t("drawer.groupBadDir", { path: String(raw ?? "") }));
    let payload = null;
    try {
      payload = await api(`${endpointPath("workspace")}?path=${encodeURIComponent(path)}`);
    } catch {
      throw new Error(t("drawer.groupBadDir", { path }));
    }
    if (!payload?.exists || !payload?.isDir) throw new Error(t("drawer.groupBadDir", { path }));
    const canonical = normalizeWorkspacePath(payload.path || path) || path;
    if (!checked.includes(canonical)) checked.push(canonical);
  }
  return checked;
}

/** 把所选目录登记为本地工作区并清掉同路径的 hidden（口径同 actions.js#prepareNewSession）。 */
export function registerLocalWorkspacePaths(paths) {
  const local = addLocalWorkspacePaths(parsePathList(store(SETTINGS_STORE_KEYS.localWorkspaces)), paths);
  store(SETTINGS_STORE_KEYS.localWorkspaces, serializePathList(local));
  const hidden = removeHiddenWorkspacePaths(parsePathList(store(SETTINGS_STORE_KEYS.hiddenWorkspaces)), paths);
  store(SETTINGS_STORE_KEYS.hiddenWorkspaces, serializePathList(hidden));
  state.workspaces = mergeWorkspaceList(state.workspaces, local, hidden);
}

let bound = false;
let addTargetGroupId = "";
let addSelected = new Set();
let manageSelected = new Set();
let adding = false;

function setAddWorkspacesError(message) {
  const el = $("add-workspaces-error");
  if (!el) return;
  el.textContent = message || "";
  el.hidden = !message;
}

function selectedAddPaths() {
  const seen = new Set();
  const out = [];
  for (const raw of [...addSelected, ...selectedGroupDirPaths()]) {
    const path = normalizeWorkspacePath(raw);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    out.push(path);
  }
  return out;
}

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
  row.title = opt.path;
  body.append(name);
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
  const count = selectedAddPaths().length;
  btn.textContent = t("drawer.groupAddConfirm", { n: count });
  btn.disabled = count === 0 || adding;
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
  adding = false;
  setAddWorkspacesError("");
  openGroupDirPicker({ rootId: "add-workspaces-dir", onChange: () => syncAddConfirm() });
  renderAddList();
  openModal("add-workspaces-modal");
  return true;
}

/** 关闭「添加工作区」弹层并清空本次选择（Esc / 取消 / 确认后统一走这里）。 */
export function closeAddWorkspacesDialog() {
  closeModal("add-workspaces-modal");
  addTargetGroupId = "";
  addSelected = new Set();
  adding = false;
  setAddWorkspacesError("");
  closeGroupDirPicker();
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

function applyAddWorkspaces(group, paths, picked) {
  if (picked.length) registerLocalWorkspacePaths(picked);
  const next = moveWorkspacesToGroup(state.workspaceGroups, paths, group.id);
  saveWorkspaceGroups(next);
  closeAddWorkspacesDialog();
  renderDrawer();
  toast(t("drawer.groupAddedCount", { n: paths.length }));
}

function confirmAddWorkspaces() {
  if (!addTargetGroupId || adding) return;
  const group = state.workspaceGroups.find((g) => g.id === addTargetGroupId);
  const existing = [...addSelected];
  const picked = selectedGroupDirPaths();
  const paths = selectedAddPaths();
  if (!group || !paths.length) return;
  setAddWorkspacesError("");
  if (!picked.length) {
    applyAddWorkspaces(group, paths, []);
    return;
  }
  adding = true;
  syncAddConfirm();
  validateWorkspaceDirs(picked)
    .then((validated) => {
      if (!addTargetGroupId) return;
      const merged = [];
      const seen = new Set();
      for (const raw of [...existing, ...validated]) {
        const path = normalizeWorkspacePath(raw);
        if (!path || seen.has(path)) continue;
        seen.add(path);
        merged.push(path);
      }
      if (!merged.length) return;
      applyAddWorkspaces(group, merged, validated);
    })
    .catch((err) => {
      setAddWorkspacesError(err?.message || t("drawer.groupBadDir", { path: picked[0] ?? "" }));
    })
    .finally(() => {
      adding = false;
      if (addTargetGroupId) syncAddConfirm();
    });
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
