// 工作区路径选择（系统级共享「选择文件夹」弹层）：
//   - `#new-cwd` 保留手输路径；`#btn-cwd-browse` 打开共享弹层 `#cwd-picker-modal`；
//   - 弹层支持单选（默认：回填 `#new-cwd` 或 `onPick(path)`）与多选（`multi: true` + `onPickMany(paths)`）：
//     · 单选：点目录名进入下一级，「选择此文件夹」写回当前目录；
//     · 多选：每行原生 checkbox 打钩即加入/移出已选（跨目录保留），名字进入下一级，当前目录也能打钩，
//       「完成（n）」收尾；不另列重复的已选路径清单。
// 列目录底层统一走 dir-browser.js（`GET /v1/workspace?path=<dir>&list=1`）。
import { $ } from "./state.js";
import { t } from "./i18n.js";
import { normalizeWorkspacePath } from "./workspaces.js";
import { dirChildren, ensureHome, joinDir, knownHome, listHostDir, parentDir, rememberHome } from "./dir-browser.js";
import { closeModal, openModal, registerModalCloser } from "./modal-focus.js";

const PICKER_WALK_UP_MAX = 8;

let listSeq = 0;
let pickerCurrent = "";
let pickerHome = null;
/** 复用入口的回调（非空时选择交给调用方，不写回 `#new-cwd`）。 */
let pickerOnPick = null;
let pickerOnPickMany = null;
let pickerMulti = false;
let pickerSelected = [];
/** 多选模式打开前的焦点源（取消/选完还焦点）。 */
let pickerOpener = null;
let multiControlsBuilt = false;

function setPickerError(message) {
  const el = $("cwd-picker-error");
  if (!el) return;
  el.textContent = message || "";
  el.hidden = !message;
}

function uniquePaths(rawPaths) {
  const out = [];
  for (const raw of Array.isArray(rawPaths) ? rawPaths : []) {
    const path = normalizeWorkspacePath(raw);
    if (path && !out.includes(path)) out.push(path);
  }
  return out;
}

/** 多选模式动态补一个「选择当前文件夹」原生 checkbox 到工具栏（不增加 index.html 静态入口）。 */
function ensureMultiControls() {
  if (multiControlsBuilt) return;
  const modal = $("cwd-picker-modal");
  const toolbar = modal?.querySelector?.(".cwd-picker-toolbar");
  if (!toolbar) return;
  const label = document.createElement("label");
  label.id = "cwd-picker-current-toggle";
  label.className = "cwd-picker-current";
  label.hidden = true;
  const input = document.createElement("input");
  input.type = "checkbox";
  input.id = "cwd-picker-current-input";
  input.className = "cwd-picker-input";
  const box = document.createElement("span");
  box.className = "cwd-picker-box";
  box.setAttribute("aria-hidden", "true");
  const text = document.createElement("span");
  text.textContent = t("cwdPicker.selectCurrent");
  label.append(input, box, text);
  toolbar.append(label);
  multiControlsBuilt = true;
}

function syncMultiFooter() {
  const select = $("cwd-picker-select");
  const title = $("cwd-picker-title");
  const currentLabel = $("cwd-picker-current-toggle");
  if (title) title.textContent = pickerMulti ? t("cwdPicker.titleMulti") : t("cwdPicker.title");
  if (select) {
    if (pickerMulti) {
      select.textContent = t("cwdPicker.done", { n: pickerSelected.length });
      select.disabled = pickerSelected.length === 0;
    } else {
      select.textContent = t("cwdPicker.select");
      select.disabled = false;
    }
  }
  if (currentLabel) {
    currentLabel.hidden = !pickerMulti;
    const input = $("cwd-picker-current-input");
    const text = currentLabel.querySelector?.("span:last-child");
    if (text) text.textContent = t("cwdPicker.selectCurrent");
    if (input && pickerCurrent) {
      input.checked = pickerSelected.includes(normalizeWorkspacePath(pickerCurrent));
      input.dataset.path = pickerCurrent;
      input.setAttribute("aria-label", t("cwdPicker.selectCurrent") + " " + pickerCurrent);
    }
  }
}

function togglePickerSelected(path) {
  const normalized = normalizeWorkspacePath(path);
  if (!normalized) return;
  if (pickerSelected.includes(normalized)) pickerSelected = pickerSelected.filter((p) => p !== normalized);
  else pickerSelected = [...pickerSelected, normalized];
}

/** 列出 picker 当前目录；失败时显示错误并保留原目录（返回 false）。 */
async function showPickerDir(dir) {
  const seq = ++listSeq;
  setPickerError("");
  const target = dir || "/";
  let payload = null;
  try {
    payload = await listHostDir(target);
  } catch (err) {
    if (seq !== listSeq) return false;
    setPickerError(t("cwdPicker.loadFailed", { message: err?.message ?? String(err) }));
    return false;
  }
  if (seq !== listSeq) return false;
  if (!payload?.exists || !payload?.isDir) {
    setPickerError(t("cwdPicker.loadFailed", { message: target }));
    return false;
  }
  if (payload.home) {
    pickerHome = payload.home;
    rememberHome(payload.home);
  }
  pickerCurrent = normalizeWorkspacePath(payload.path || target) || target;
  $("cwd-picker-path").textContent = pickerCurrent;
  const list = $("cwd-picker-list");
  list.textContent = "";
  const dirs = dirChildren(payload.entries);
  if (!dirs.length) {
    const empty = document.createElement("div");
    empty.className = "cwd-picker-empty";
    empty.textContent = t("cwdPicker.empty");
    list.append(empty);
    list.removeAttribute?.("aria-activedescendant");
  } else if (pickerMulti) {
    dirs.forEach((item, index) => {
      const full = joinDir(pickerCurrent, item.name);
      const row = document.createElement("div");
      row.className = "cwd-picker-row";
      row.id = `cwd-picker-option-${index}`;
      row.dataset.path = full;
      row.setAttribute("role", "option");
      const checked = pickerSelected.includes(normalizeWorkspacePath(full));
      row.setAttribute("aria-selected", checked ? "true" : "false");
      const check = document.createElement("label");
      check.className = "cwd-picker-check";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.className = "cwd-picker-input";
      input.dataset.cwdPickPath = full;
      input.checked = checked;
      input.setAttribute("aria-label", full);
      const box = document.createElement("span");
      box.className = "cwd-picker-box";
      box.setAttribute("aria-hidden", "true");
      box.textContent = checked ? "✓" : "";
      check.append(input, box);
      const name = document.createElement("button");
      name.type = "button";
      name.className = "cwd-picker-item cwd-picker-name";
      name.dataset.enter = item.name;
      const icon = document.createElement("span");
      icon.className = "cwd-picker-icon";
      icon.textContent = "▸";
      icon.setAttribute("aria-hidden", "true");
      const label = document.createElement("span");
      label.className = "cwd-picker-name-text";
      label.textContent = item.name;
      name.append(icon, label);
      row.append(check, name);
      list.append(row);
    });
    list.setAttribute("aria-activedescendant", "cwd-picker-option-0");
  } else {
    dirs.forEach((item, index) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "cwd-picker-item";
      btn.id = `cwd-picker-option-${index}`;
      btn.dataset.name = item.name;
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", index === 0 ? "true" : "false");
      const icon = document.createElement("span");
      icon.className = "cwd-picker-icon";
      icon.textContent = "▸";
      icon.setAttribute("aria-hidden", "true");
      const label = document.createElement("span");
      label.className = "cwd-picker-name";
      label.textContent = item.name;
      btn.append(icon, label);
      list.append(btn);
    });
    list.setAttribute("aria-activedescendant", "cwd-picker-option-0");
  }
  syncMultiFooter();
  return true;
}

/**
 * 打开共享文件夹选择器（`#cwd-picker-modal`）：
 *   - `initialPath`：从该目录（存在则用，否则逐级上溯）或 home 起步；
 *   - 单选：`onPick` 非空时「选择此文件夹」把选中的目录交给调用方（不写回 `#new-cwd`）；
 *   - 多选：`multi: true` + `initialPaths` + `onPickMany(paths)`；勾选即入/出已选集合，不显示重复路径清单。
 */
export async function openCwdPickerFor({ initialPath = "", onPick = null, opener = null, multi = false, initialPaths = [], onPickMany = null } = {}) {
  const modal = $("cwd-picker-modal");
  if (!modal) return false;
  ensureMultiControls();
  pickerMulti = Boolean(multi && typeof onPickMany === "function");
  pickerOnPick = typeof onPick === "function" ? onPick : null;
  pickerOnPickMany = pickerMulti ? onPickMany : null;
  pickerSelected = uniquePaths(initialPaths);
  pickerOpener = opener ?? (typeof document !== "undefined" ? document.activeElement ?? null : null);
  openModal("cwd-picker-modal", { opener: pickerOpener });
  const home = await ensureHome();
  if (!pickerHome) pickerHome = home;
  setPickerError("");
  $("cwd-picker-path").textContent = "";
  $("cwd-picker-list").textContent = "";
  syncMultiFooter();
  const raw = String(initialPath ?? "").trim();
  let candidate = raw ? (raw.startsWith("/") ? raw : joinDir(home, raw)) : home;
  if (!candidate.endsWith("/") && candidate !== "/") candidate = candidate.replace(/\/+$/, "");
  let tried = 0;
  let ok = false;
  let next = candidate;
  while (tried < PICKER_WALK_UP_MAX) {
    ok = await showPickerDir(next);
    if (ok) break;
    const up = parentDir(next);
    if (up === next) break;
    next = up;
    tried += 1;
  }
  if (!ok) ok = await showPickerDir(home);
  const cancelBtn = $("cwd-picker-cancel");
  if (cancelBtn) cancelBtn.focus();
  return ok;
}

function closeCwdPicker() {
  const modal = $("cwd-picker-modal");
  pickerOnPick = null;
  pickerOnPickMany = null;
  pickerOpener = null;
  pickerMulti = false;
  pickerSelected = [];
  if (!modal) return;
  closeModal("cwd-picker-modal");
  listSeq += 1;
}

registerModalCloser("cwd-picker-modal", closeCwdPicker);

function pickCurrentDir() {
  if (pickerMulti) {
    const onPickMany = pickerOnPickMany;
    const picked = pickerSelected.slice();
    if (typeof onPickMany !== "function" || !picked.length) return;
    closeCwdPicker();
    onPickMany(picked);
    return;
  }
  if (!pickerCurrent) return;
  const onPick = pickerOnPick;
  const picked = pickerCurrent;
  closeCwdPicker();
  if (typeof onPick === "function") {
    onPick(picked);
    return;
  }
  const input = $("new-cwd");
  if (!input) return;
  input.value = picked;
  input.focus();
}

/** 取消/关闭时把焦点还给 `#new-cwd`（仅默认模式；复用入口交还给调用方页面）。 */
function restoreDefaultPickerFocus() {
  const input = $("new-cwd");
  if (input) input.focus();
}

function onPickerListClick(event) {
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;
  if (pickerMulti) {
    const enter = target.closest("button[data-enter]");
    if (enter && enter.dataset.enter) {
      showPickerDir(joinDir(pickerCurrent, enter.dataset.enter)).catch(() => {});
    }
    return;
  }
  const btn = target.closest(".cwd-picker-item");
  if (!btn || !btn.dataset.name) return;
  showPickerDir(joinDir(pickerCurrent, btn.dataset.name)).catch(() => {});
}

function onPickerListChange(event) {
  if (!pickerMulti) return;
  const input = event.target instanceof Element ? event.target : null;
  const checkbox = input && input.matches?.("input[data-cwd-pick-path]") ? input : null;
  if (!checkbox) return;
  const path = checkbox.dataset.cwdPickPath || "";
  togglePickerSelected(path);
  const row = checkbox.closest(".cwd-picker-row");
  if (row) {
    const selected = pickerSelected.includes(normalizeWorkspacePath(path));
    row.setAttribute("aria-selected", selected ? "true" : "false");
    const box = checkbox.nextElementSibling;
    if (box) box.textContent = selected ? "✓" : "";
  }
  syncMultiFooter();
}

export function bindCwdPicker() {
  const input = $("new-cwd");
  const modal = $("cwd-picker-modal");
  if (modal) {
    modal.addEventListener("click", (event) => {
      if (event.target === modal) closeCwdPicker();
    });
    modal.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      const reuse = pickerOnPick !== null || pickerOnPickMany !== null;
      closeCwdPicker();
      if (!reuse) restoreDefaultPickerFocus();
    });
    const list = $("cwd-picker-list");
    if (list) {
      list.addEventListener("click", onPickerListClick);
      list.addEventListener("change", onPickerListChange);
    }
    const up = $("cwd-picker-up");
    if (up) up.addEventListener("click", () => showPickerDir(parentDir(pickerCurrent)).catch(() => {}));
    const home = $("cwd-picker-home");
    if (home) home.addEventListener("click", () => showPickerDir(pickerHome || knownHome() || "/").catch(() => {}));
    const cancel = $("cwd-picker-cancel");
    if (cancel) {
      cancel.addEventListener("click", () => {
        const reuse = pickerOnPick !== null || pickerOnPickMany !== null;
        closeCwdPicker();
        if (!reuse) restoreDefaultPickerFocus();
      });
    }
    const select = $("cwd-picker-select");
    if (select) select.addEventListener("click", pickCurrentDir);
  }
  const browse = $("btn-cwd-browse");
  if (browse) {
    browse.addEventListener("click", () => {
      openCwdPickerFor({ initialPath: input?.value ?? "" }).catch(() => {});
    });
  }
  document.addEventListener("change", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target || target.id !== "cwd-picker-current-input" || !pickerMulti) return;
    togglePickerSelected(pickerCurrent);
    syncMultiFooter();
    showPickerDir(pickerCurrent).catch(() => {});
  });
}
