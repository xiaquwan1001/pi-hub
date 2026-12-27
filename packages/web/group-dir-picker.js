// 分组工作区多选的「磁盘目录」入口（新建分组 / 添加工作区到分组共用）：
//   - 两个弹层各挂一个空容器（#group-dir-picker / #add-workspaces-dir），这里统一搭骨架：
//     一个「选择文件夹」按钮 + 已选数量，不再内嵌自己的目录浏览器；
//   - 点击打开系统级共享文件夹选择器（cwd-picker.js 的 `#cwd-picker-modal`，multi 模式）：
//     每行原生 checkbox 打钩即加入/移出已选，可切目录继续选，切回/进入目录不丢；
//   - 不单独列出已选路径清单（避免重复路径占空间）；提交时由调用方读 selectedGroupDirPaths() 逐条校验。
import { $ } from "./state.js";
import { applyI18nDom, onLocaleChange, t } from "./i18n.js";
import { normalizeWorkspacePath } from "./workspaces.js";
import { openCwdPickerFor } from "./cwd-picker.js";

const PICKER_ROOT_ID = "group-dir-picker";
const PICKER_ROOTS = [
  { rootId: "group-dir-picker", countId: "group-dir-picked-count" },
  { rootId: "add-workspaces-dir", countId: "add-workspaces-dir-count" },
];

let bound = false;
let activeRootId = "";
let selected = [];
let startDir = "";
let pickerOnChange = null;

function specOf(rootId) {
  return PICKER_ROOTS.find((item) => item.rootId === rootId) ?? null;
}

function uniquePaths(rawPaths) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(rawPaths) ? rawPaths : []) {
    const path = normalizeWorkspacePath(raw);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    out.push(path);
  }
  return out;
}

/** 已选目录（归一去重、保选择顺序）：提交时由新建分组 / 添加工作区弹层读取。 */
export function selectedGroupDirPaths() {
  return selected.slice();
}

function renderCount(spec) {
  const count = $(spec.countId);
  if (count) count.textContent = t("drawer.groupPickPicked", { n: selected.length });
}

/** 把 DOM 骨架搭进空容器（index.html 只留空容器：静态 `<button>` 会撞 A12 入口棘轮）。 */
function buildRoot(rootId) {
  const spec = specOf(rootId);
  const root = spec ? $(spec.rootId) : null;
  if (!root) return false;
  if (root.dataset?.groupDirBuilt === "1") return true;
  root.textContent = "";
  const bar = document.createElement("div");
  bar.className = "group-dir-picked-bar";
  const open = document.createElement("button");
  open.type = "button";
  open.className = "btn";
  open.dataset.groupDirAct = "open";
  open.setAttribute("data-i18n", "cwdPicker.browse");
  const count = document.createElement("span");
  count.id = spec.countId;
  count.className = "hint small group-dir-count";
  bar.append(open, count);
  root.append(bar);
  if (root.dataset) root.dataset.groupDirBuilt = "1";
  applyI18nDom(root);
  return true;
}

function renderAll() {
  for (const spec of PICKER_ROOTS) {
    const root = $(spec.rootId);
    if (!root) continue;
    if (!buildRoot(spec.rootId)) continue;
    applyI18nDom(root);
    renderCount(spec);
  }
}

function openGroupFolderPicker(opener) {
  const rootId = activeRootId || PICKER_ROOT_ID;
  openCwdPickerFor({
    initialPath: startDir || "",
    opener: opener ?? null,
    multi: true,
    initialPaths: selected,
    onPickMany: (paths) => {
      selected = uniquePaths(paths);
      renderAll();
      if (typeof pickerOnChange === "function") pickerOnChange(selected.slice());
    },
  }).catch(() => {});
}

/** 统一的单 click 委托：只认带 data-group-dir-act 的按钮，按所在容器确定当前激活面板。 */
function onPickerClick(event) {
  const target = event.target instanceof Element ? event.target : null;
  const btn = target ? target.closest("[data-group-dir-act]") : null;
  if (!btn || btn.disabled) return;
  const root = btn.closest(".group-dir-picker");
  const rootId = root?.id || PICKER_ROOT_ID;
  if (rootId && specOf(rootId)) activeRootId = rootId;
  const act = btn.dataset.groupDirAct || "";
  if (act === "open") openGroupFolderPicker(btn);
}

/**
 * 打开分组目录选择面板（显示在指定弹层里）：
 * @param {{start?:string, rootId?:string, initialPaths?:string[], onChange?:(paths:string[])=>void}} [options]
 */
export function openGroupDirPicker(options = {}) {
  const rootId = specOf(options?.rootId) ? options.rootId : PICKER_ROOT_ID;
  const spec = specOf(rootId);
  if (!spec || !$(spec.rootId)) return;
  activeRootId = rootId;
  pickerOnChange = typeof options?.onChange === "function" ? options.onChange : null;
  selected = uniquePaths(options?.initialPaths ?? []);
  startDir = normalizeWorkspacePath(options?.start || "");
  for (const item of PICKER_ROOTS) {
    const root = $(item.rootId);
    if (!root) continue;
    buildRoot(item.rootId);
    root.hidden = item.rootId !== rootId;
  }
  renderAll();
}

/** 关闭分组弹层 / 提交后：隐藏所有目录面板并清状态。 */
export function closeGroupDirPicker() {
  activeRootId = "";
  pickerOnChange = null;
  selected = [];
  startDir = "";
  for (const spec of PICKER_ROOTS) {
    const root = $(spec.rootId);
    if (root) root.hidden = true;
  }
  renderAll();
}

/** app 装配时调一次（dialogs.js#bindDialogs）：搭骨架 + 单一委托 click 监听 + 语言切换重画。 */
export function bindGroupDirPicker() {
  if (bound) return;
  if (!PICKER_ROOTS.some((spec) => $(spec.rootId))) return;
  for (const spec of PICKER_ROOTS) buildRoot(spec.rootId);
  document.addEventListener("click", onPickerClick);
  onLocaleChange(() => renderAll());
  bound = true;
}
