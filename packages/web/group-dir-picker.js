// 新建分组弹层里的「目录多选」入口：
//   - 只放一个「选择文件夹（可多选）」按钮 + 已选数量，不再内嵌自己的目录浏览器；
//   - 点击打开系统级共享文件夹选择器（cwd-picker.js 的 `#cwd-picker-modal`，multi 模式）：
//     每行原生 checkbox 打钩即加入/移出已选，可切目录继续选，切回/进入目录不丢；
//   - 不单独列出已选路径清单（避免重复路径占空间）；提交时由 group-dialog.js 读 selectedGroupDirPaths() 逐条校验。
import { $ } from "./state.js";
import { applyI18nDom, onLocaleChange, t } from "./i18n.js";
import { normalizeWorkspacePath } from "./workspaces.js";
import { openCwdPickerFor } from "./cwd-picker.js";

const PICKER_ROOT_ID = "group-dir-picker";
const COUNT_ID = "group-dir-picked-count";

let built = false;
let bound = false;
let selected = [];
let startDir = "";

/** 已选目录（归一去重、保选择顺序）：提交时由 group-dialog.js 读取。 */
export function selectedGroupDirPaths() {
  return selected.slice();
}

function renderCount() {
  const count = $(COUNT_ID);
  if (count) count.textContent = t("drawer.groupPickPicked", { n: selected.length });
}

/** 把 DOM 骨架搭进 `#group-dir-picker`（index.html 只留空容器：静态 `<button>` 会撞 A12 入口棘轮）。 */
function build() {
  const root = $(PICKER_ROOT_ID);
  if (!root) return false;
  root.textContent = "";
  const bar = document.createElement("div");
  bar.className = "group-dir-picked-bar";
  const open = document.createElement("button");
  open.type = "button";
  open.className = "btn";
  open.dataset.groupDirAct = "open";
  open.setAttribute("data-i18n", "drawer.groupPickDirs");
  const count = document.createElement("span");
  count.id = COUNT_ID;
  count.className = "hint small group-dir-count";
  bar.append(open, count);
  root.append(bar);
  applyI18nDom(root);
  built = true;
  return true;
}

function renderAll() {
  if (!built && !build()) return;
  applyI18nDom($(PICKER_ROOT_ID));
  renderCount();
}

function openGroupFolderPicker(opener) {
  openCwdPickerFor({
    initialPath: startDir || "",
    opener: opener ?? null,
    multi: true,
    initialPaths: selected,
    onPickMany: (paths) => {
      const seen = new Set();
      selected = [];
      for (const raw of Array.isArray(paths) ? paths : []) {
        const path = normalizeWorkspacePath(raw);
        if (!path || seen.has(path)) continue;
        seen.add(path);
        selected.push(path);
      }
      renderCount();
    },
  }).catch(() => {});
}

function onPickerClick(event) {
  const btn = event.target instanceof Element ? event.target.closest("[data-group-dir-act]") : null;
  if (!btn || btn.disabled) return;
  const act = btn.dataset.groupDirAct || "";
  if (act === "open") openGroupFolderPicker(btn);
}

/**
 * 打开分组新建弹层时调用：清已选/起点，保持入口可见。
 * @param {{start?: string}} [options]
 */
export function openGroupDirPicker(options = {}) {
  const root = $(PICKER_ROOT_ID);
  if (!root) return;
  if (!built) build();
  root.hidden = false;
  selected = [];
  startDir = normalizeWorkspacePath(options?.start || "");
  renderAll();
}

/** 关闭分组弹层 / 提交后：隐藏容器并清状态。 */
export function closeGroupDirPicker() {
  const root = $(PICKER_ROOT_ID);
  selected = [];
  startDir = "";
  if (!root) return;
  root.hidden = true;
  if (built) renderAll();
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
