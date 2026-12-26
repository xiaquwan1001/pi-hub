// N4（user-todo-20261220-r2）新建分组弹层里的「目录多选」区：
//   - 列当前目录的一级子目录（`GET /v1/workspace?path=<dir>&list=1`，只认 isDir、隐藏 `.` 开头、按名排序）；
//   - 每个子目录带勾选框（勾选 = 立刻加入已选，跨目录累积不丢）；「添加当前目录」把当前目录加入已选；
//   - 已选区列出已选目录（可逐条移除），提交时由 group-dialog.js 读 selectedGroupDirPaths() 校验。
// 与 `cwd-picker.js` 的单目录回填输入框语义完全分开（不改它的行为/断言）：这里只维护自己的多选集合。
// 目录是否存在/是否为目录由提交方逐条查 `/v1/workspace?path=`（本模块只负责浏览与暂存）。
import { $ } from "./state.js";
import { applyI18nDom, onLocaleChange, t } from "./i18n.js";
import { displayPathLabel } from "./model-view.js";
import { normalizeWorkspacePath } from "./workspaces.js";
import { dirChildren, ensureHome, joinDir, knownHome, listHostDir, parentDir, rememberHome } from "./dir-browser.js";

const PICKER_ROOT_ID = "group-dir-picker";
const BROWSER_ID = "group-dir-browser";
const PICKED_ID = "group-dir-picked";
const COUNT_ID = "group-dir-picked-count";
const LIST_ID = "group-dir-list";
const PATH_ID = "group-dir-path";
const ERROR_ID = "group-dir-error";

let built = false;
let bound = false;
let expanded = false;
let currentDir = "";
let entries = [];
let loadedDir = "";
let listSeq = 0;
let selected = [];
let loadError = "";
let activeRowPath = "";

/** 已选目录（归一去重、保选择顺序）：提交时由 group-dialog.js 读取。 */
export function selectedGroupDirPaths() {
  return selected.slice();
}

/** 把 DOM 骨架搭进 `#group-dir-picker`（index.html 只留空容器：静态 `<button>` 会撞 A12 入口棘轮）。 */
function build() {
  const root = $(PICKER_ROOT_ID);
  if (!root) return false;
  root.textContent = "";
  const bar = document.createElement("div");
  bar.className = "group-dir-picked-bar";
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "btn";
  toggle.dataset.groupDirAct = "toggle";
  toggle.setAttribute("aria-controls", BROWSER_ID);
  toggle.setAttribute("data-i18n", "drawer.groupPickDirs");
  const count = document.createElement("span");
  count.id = COUNT_ID;
  count.className = "hint small group-dir-count";
  bar.append(toggle, count);

  const picked = document.createElement("div");
  picked.id = PICKED_ID;
  picked.className = "group-dir-picked";
  picked.setAttribute("role", "list");

  const browser = document.createElement("div");
  browser.id = BROWSER_ID;
  browser.className = "group-dir-browser";
  browser.hidden = true;

  const title = document.createElement("h3");
  title.className = "group-dir-title";
  title.setAttribute("data-i18n", "drawer.groupPickTitle");
  const hint = document.createElement("p");
  hint.className = "hint small";
  hint.setAttribute("data-i18n", "drawer.groupPickMultiHint");

  const toolbar = document.createElement("div");
  toolbar.className = "cwd-picker-toolbar";
  const toolBtn = (act, key) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn";
    btn.dataset.groupDirAct = act;
    btn.setAttribute("data-i18n", key);
    return btn;
  };
  toolbar.append(
    toolBtn("up", "cwdPicker.up"),
    toolBtn("home", "cwdPicker.home"),
    toolBtn("add-current", "drawer.groupAddCurrentDir"),
  );

  const pathRow = document.createElement("div");
  pathRow.id = PATH_ID;
  pathRow.className = "cwd-picker-path";
  const list = document.createElement("div");
  list.id = LIST_ID;
  list.className = "cwd-picker-list group-dir-list";
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-multiselectable", "true");
  list.setAttribute("data-i18n-attr", "aria-label:drawer.groupPickTitle");
  const error = document.createElement("p");
  error.id = ERROR_ID;
  error.className = "error";
  error.hidden = true;
  const actions = document.createElement("div");
  actions.className = "modal-actions";
  const confirm = document.createElement("button");
  confirm.type = "button";
  confirm.className = "btn primary";
  confirm.dataset.groupDirAct = "confirm";
  actions.append(confirm);

  browser.append(title, hint, toolbar, pathRow, list, error, actions);
  root.append(bar, picked, browser);
  applyI18nDom(root);
  built = true;
  return true;
}

function renderPicked() {
  const picked = $(PICKED_ID);
  const count = $(COUNT_ID);
  if (count) count.textContent = t("drawer.groupPickPicked", { n: selected.length });
  if (!picked) return;
  picked.textContent = "";
  for (const path of selected) {
    const row = document.createElement("div");
    row.className = "group-dir-picked-row";
    row.dataset.path = path;
    row.setAttribute("role", "listitem");
    const label = document.createElement("span");
    label.className = "group-dir-picked-path";
    label.textContent = path;
    label.title = path;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "btn small group-dir-remove";
    remove.dataset.groupDirAct = "remove";
    remove.dataset.path = path;
    const removeLabel = t("drawer.groupPickRemove", { path });
    remove.setAttribute("aria-label", removeLabel);
    remove.title = removeLabel;
    remove.textContent = "×";
    row.append(label, remove);
    picked.append(row);
  }
}

function renderList() {
  const list = $(LIST_ID);
  if (!list) return;
  list.textContent = "";
  const dirs = dirChildren(entries);
  if (!dirs.length) {
    activeRowPath = "";
    const empty = document.createElement("div");
    empty.className = "cwd-picker-empty";
    empty.textContent = t("drawer.groupPickEmpty");
    list.append(empty);
    list.removeAttribute?.("aria-activedescendant");
    return;
  }
  let activeId = "";
  dirs.forEach((item, index) => {
    const full = joinDir(currentDir, item.name);
    const row = document.createElement("div");
    row.className = "group-dir-row";
    row.id = `group-dir-option-${index}`;
    row.dataset.path = full;
    row.setAttribute("role", "option");
    const checked = selected.includes(full);
    row.setAttribute("aria-selected", checked ? "true" : "false");
    if (!activeId && (full === activeRowPath || index === 0)) activeId = row.id;
    const check = document.createElement("label");
    check.className = "group-dir-check";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = "group-dir-input";
    input.dataset.groupDirAct = "toggle-pick";
    input.dataset.path = full;
    input.checked = checked;
    input.setAttribute("aria-label", full);
    const box = document.createElement("span");
    box.className = "group-dir-box";
    box.setAttribute("aria-hidden", "true");
    box.textContent = checked ? "✓" : "";
    check.append(input, box);
    const name = document.createElement("button");
    name.type = "button";
    name.className = "group-dir-name";
    name.dataset.groupDirAct = "enter";
    name.dataset.name = item.name;
    name.textContent = item.name;
    row.append(check, name);
    list.append(row);
  });
  if (activeId) list.setAttribute("aria-activedescendant", activeId);
  else list.removeAttribute?.("aria-activedescendant");
}

function renderPath() {
  const pathRow = $(PATH_ID);
  if (!pathRow) return;
  const shown = currentDir ? displayPathLabel(currentDir, knownHome()) : "";
  pathRow.textContent = shown || currentDir;
  pathRow.title = currentDir;
}

function renderError() {
  const error = $(ERROR_ID);
  if (!error) return;
  error.hidden = !loadError;
  error.textContent = loadError || "";
}

function renderConfirm() {
  const confirm = document.querySelector(`#${PICKER_ROOT_ID} [data-group-dir-act="confirm"]`);
  if (!confirm) return;
  confirm.textContent = t("drawer.groupPickConfirm", { n: selected.length });
  confirm.disabled = selected.length === 0;
}

function renderBrowser() {
  const browser = $(BROWSER_ID);
  if (browser) browser.hidden = !expanded;
  const toggle = document.querySelector(`#${PICKER_ROOT_ID} [data-group-dir-act="toggle"]`);
  if (toggle) toggle.setAttribute("aria-expanded", expanded ? "true" : "false");
  renderPath();
  renderError();
  renderList();
  renderConfirm();
}

/** 整块重画（骨架 + 已选区 + 浏览器；语言切换也走这里，动态标签随之更新）。 */
function renderAll() {
  if (!built && !build()) return;
  applyI18nDom($(PICKER_ROOT_ID));
  renderPicked();
  renderBrowser();
}

/** 列一个目录并重画（失败显示 `drawer.groupPickLoadFailed` 并保留原目录）。 */
export async function loadGroupDir(dir) {
  if (!built && !build()) return false;
  const seq = ++listSeq;
  const target = normalizeWorkspacePath(dir || "") || "/";
  loadError = "";
  renderError();
  let payload = null;
  try {
    payload = await listHostDir(target);
  } catch (err) {
    if (seq !== listSeq) return false;
    loadError = t("drawer.groupPickLoadFailed", { message: err?.message ?? String(err) });
    renderError();
    return false;
  }
  if (seq !== listSeq) return false;
  if (!payload?.exists || !payload?.isDir) {
    loadError = t("drawer.groupPickLoadFailed", { message: target });
    renderError();
    return false;
  }
  if (payload.home) rememberHome(payload.home);
  currentDir = normalizeWorkspacePath(payload.path || target);
  loadedDir = currentDir;
  entries = Array.isArray(payload.entries) ? payload.entries : [];
  renderBrowser();
  return true;
}

function addSelected(path) {
  const normalized = normalizeWorkspacePath(path);
  if (!normalized || selected.includes(normalized)) return false;
  selected = [...selected, normalized];
  return true;
}

function removeSelected(path) {
  const normalized = normalizeWorkspacePath(path);
  if (!normalized) return false;
  const next = selected.filter((p) => p !== normalized);
  if (next.length === selected.length) return false;
  selected = next;
  return true;
}

function toggleSelected(path) {
  const normalized = normalizeWorkspacePath(path);
  if (!normalized) return;
  if (selected.includes(normalized)) removeSelected(normalized);
  else addSelected(normalized);
}

async function expandBrowser() {
  expanded = true;
  renderBrowser();
  const home = await ensureHome();
  const dir = currentDir || home;
  if (dir !== loadedDir) await loadGroupDir(dir);
  else renderBrowser();
}

/**
 * 打开分组新建弹层时调用：清已选、收起浏览器、清错误（目录等展开后再列，避免开层就打请求）。
 * @param {{start?: string}} [options]
 */
export function openGroupDirPicker(options = {}) {
  const root = $(PICKER_ROOT_ID);
  if (!root) return;
  if (!built) build();
  root.hidden = false;
  selected = [];
  expanded = false;
  currentDir = "";
  loadedDir = "";
  entries = [];
  loadError = "";
  activeRowPath = "";
  listSeq += 1;
  const start = normalizeWorkspacePath(options?.start || "");
  if (start) currentDir = start;
  renderAll();
}

/** 关闭分组弹层 / 退出 createOnly：隐藏容器并清状态（在飞的列举结果按 listSeq 丢弃）。 */
export function closeGroupDirPicker() {
  const root = $(PICKER_ROOT_ID);
  listSeq += 1;
  selected = [];
  expanded = false;
  currentDir = "";
  loadedDir = "";
  entries = [];
  loadError = "";
  activeRowPath = "";
  if (!root) return;
  root.hidden = true;
  if (built) renderAll();
}

/** 折叠浏览器（保留已选）：`drawer.groupPickConfirm` 按钮 = 收尾并回到已选区。 */
export function confirmGroupDirPicker() {
  expanded = false;
  renderBrowser();
}

function onPickerClick(event) {
  const btn = event.target instanceof Element ? event.target.closest("[data-group-dir-act]") : null;
  if (!btn || btn.disabled) return;
  const act = btn.dataset.groupDirAct || "";
  if (act === "toggle") {
    if (expanded) {
      expanded = false;
      renderBrowser();
    } else {
      expandBrowser().catch(() => {});
    }
    return;
  }
  if (act === "up") {
    loadGroupDir(parentDir(currentDir)).catch(() => {});
    return;
  }
  if (act === "home") {
    ensureHome()
      .then((home) => loadGroupDir(home))
      .catch(() => {});
    return;
  }
  if (act === "add-current") {
    if (!currentDir) return;
    addSelected(currentDir);
    renderPicked();
    renderList();
    renderConfirm();
    return;
  }
  if (act === "enter") {
    if (!btn.dataset.name) return;
    loadGroupDir(joinDir(currentDir, btn.dataset.name)).catch(() => {});
    return;
  }
  if (act === "toggle-pick") {
    activeRowPath = btn.dataset.path || "";
    toggleSelected(btn.dataset.path);
    renderPicked();
    renderList();
    renderConfirm();
    return;
  }
  if (act === "remove") {
    removeSelected(btn.dataset.path);
    renderPicked();
    renderList();
    renderConfirm();
    return;
  }
  if (act === "confirm") confirmGroupDirPicker();
}

/** app 装配时调一次（dialogs.js#bindDialogs）：搭骨架 + 单一委托 click 监听 + 语言切换重画。 */
export function bindGroupDirPicker() {
  if (bound) return;
  const root = $(PICKER_ROOT_ID);
  if (!root) return;
  build();
  root.addEventListener("click", onPickerClick);
  onLocaleChange(() => {
    if (root.hidden) return;
    renderAll();
  });
  bound = true;
}
