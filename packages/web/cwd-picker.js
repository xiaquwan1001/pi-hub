// 工作区路径联想与文件夹选择器：
//   - `#new-cwd` 输入时按文件系统列一级目录做前缀补全（`GET /v1/workspace?path=<dir>&list=1`），
//     同时把已有工作区（会话/工作区列表里的 cwd）混在候选里；
//   - 「选择文件夹」按钮打开 `#cwd-picker-modal`，逐级浏览目录并一键回填当前目录。
// 服务端 `/v1/workspace?list=1` 只列一层、`entries` 带 `isDir`；列举失败/超时静默退化成只有已有工作区候选，
// 不把联想区打成报错（断言口径与安卓 mobile-r6 同源）。

import { $, state } from "./state.js";
import { t } from "./i18n.js";
import { cwdSuggestionLabel, mergeCwdSuggestions, normalizeWorkspacePath } from "./workspaces.js";
import { dirChildren, ensureHome, joinDir, knownHome, listHostDir, parentDir, rememberHome, splitInput } from "./dir-browser.js";
import { closeModal, openModal, registerModalCloser } from "./modal-focus.js";

const KNOWN_LIMIT = 8;
const SUGGEST_LIMIT = 40;
const DEBOUNCE_MS = 120;
const PICKER_WALK_UP_MAX = 8;

let sugSeq = 0;
let sugTimer = null;
let skipFocusSuggest = false;
let suggestions = [];
let activeIndex = -1;
let listSeq = 0;
let pickerCurrent = "";
let pickerHome = null;
/** 复用入口的回调（非空时「选择此文件夹」交给调用方，不写回 `#new-cwd`）。 */
let pickerOnPick = null;
/** 复用模式：打开前的焦点源（取消/Esc/选完还焦点，不在已隐藏的 modal 里丢焦）。 */
let pickerOpener = null;

/** 归一化路径用于“自身候选”比较：去首尾空白与尾斜杠（保留根 `/`）。 */
export function stripTrailingSlash(value) {
  const raw = String(value ?? "").trim();
  if (!raw || raw === "/") return raw;
  return raw.replace(/\/+$/, "");
}

/** 候选是否就是当前输入本身（选中/输入完整目录后不该再弹同值气泡；web-group-ux-r1）。 */
export function isSelfSuggestion(value, input) {
  const a = stripTrailingSlash(value);
  return Boolean(a) && a === stripTrailingSlash(input);
}

/** 已有工作区：会话行 cwd + /v1/workspaces 的 path（去重、保持出现顺序）。 */
function knownWorkspaces() {
  const seen = new Set();
  const out = [];
  const push = (p) => {
    const value = String(p ?? "").trim();
    if (!value || seen.has(value)) return;
    seen.add(value);
    out.push(value);
  };
  for (const w of state.workspaces ?? []) push(w?.path);
  for (const s of state.sessions ?? []) push(s?.cwd);
  return out;
}

function hideSuggestions() {
  const box = $("cwd-suggestions");
  if (box) {
    box.hidden = true;
    box.textContent = "";
  }
  const input = $("new-cwd");
  input?.setAttribute("aria-expanded", "false");
  input?.removeAttribute?.("aria-activedescendant");
  suggestions = [];
  activeIndex = -1;
}

function renderSuggestions() {
  const box = $("cwd-suggestions");
  if (!box) return;
  box.textContent = "";
  if (!suggestions.length) {
    box.hidden = true;
    const emptyInput = $("new-cwd");
    emptyInput?.setAttribute("aria-expanded", "false");
    emptyInput?.removeAttribute?.("aria-activedescendant");
    activeIndex = -1;
    return;
  }
  const input = $("new-cwd");
  input?.setAttribute("aria-expanded", "true");
  if (activeIndex >= suggestions.length) activeIndex = suggestions.length - 1;
  suggestions.forEach((item, index) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cwd-suggestion" + (index === activeIndex ? " active" : "");
    btn.id = `cwd-suggestion-${index}`;
    btn.dataset.index = String(index);
    btn.setAttribute("role", "option");
    btn.setAttribute("aria-selected", index === activeIndex ? "true" : "false");
    const label = document.createElement("span");
    label.className = "cwd-suggestion-path";
    label.textContent = item.label || (item.kind === "dir" ? item.name : item.value);
    btn.append(label);
    if (item.kind === "known") {
      const tag = document.createElement("span");
      tag.className = "cwd-suggestion-tag";
      tag.textContent = t("cwdPicker.knownTag");
      btn.append(tag);
    }
    box.append(btn);
  });
  box.hidden = false;
  if (activeIndex >= 0 && suggestions[activeIndex]) input?.setAttribute("aria-activedescendant", `cwd-suggestion-${activeIndex}`);
  else input?.removeAttribute?.("aria-activedescendant");
}

export async function loadCwdSuggestions() {
  const input = $("new-cwd");
  if (!input) return;
  const raw = input.value;
  const seq = ++sugSeq;
  const home = await ensureHome();
  if (seq !== sugSeq) return;
  const { dir, prefix } = splitInput(raw, home);
  const trimmed = raw.trim();
  const known = knownWorkspaces();
  const knownSet = new Set(known.map((p) => normalizeWorkspacePath(p)));

  // 文件系统一级目录（前缀补全）：先取回以拿服务端归一化目录，再用它做相对展示基准。
  let payload = null;
  if (dir) {
    try {
      payload = await listHostDir(dir);
    } catch {
      payload = null;
    }
    if (seq !== sugSeq) return;
  }
  const baseDir = payload?.path || dir;

  // 1) 已有工作区（空输入时给出最近工作区列表，方便直接选回上次项目）
  const matchPrefix = trimmed ? (trimmed.startsWith("/") ? trimmed : joinDir(home, trimmed)) : "";
  const knownItems = [];
  let knownCount = 0;
  for (const p of known) {
    if (knownCount >= KNOWN_LIMIT) break;
    if (isSelfSuggestion(p, trimmed)) continue;
    if (matchPrefix && !p.startsWith(matchPrefix)) continue;
    const value = stripTrailingSlash(p);
    const label = cwdSuggestionLabel(value, baseDir) || value;
    knownItems.push({ kind: "known", value, name: label, label });
    knownCount += 1;
  }

  // 2) 文件系统一级目录：与已有工作区按归一化路径去重归并（known 优先，保留「已有工作区」tag）。
  const dirItems = [];
  if (payload) {
    const resolvedDir = payload.path || dir;
    const dirHits = [];
    for (const item of dirChildren(payload.entries, { includeHidden: prefix.startsWith("."), prefix })) {
      const name = item.name;
      const value = joinDir(resolvedDir, name);
      if (isSelfSuggestion(value, trimmed)) continue;
      const kind = knownSet.has(normalizeWorkspacePath(value)) ? "known" : "dir";
      dirHits.push({ kind, name, value, label: cwdSuggestionLabel(value, baseDir) || name });
    }
    dirItems.push(...dirHits.slice(0, SUGGEST_LIMIT));
  }

  if (seq !== sugSeq) return;
  suggestions = mergeCwdSuggestions(knownItems, dirItems);
  activeIndex = -1;
  renderSuggestions();
}

function applySuggestion(index) {
  const item = suggestions[index];
  if (!item) return;
  const input = $("new-cwd");
  input.value = item.value;
  hideSuggestions();
  if (document.activeElement !== input) skipFocusSuggest = true;
  input.focus();
}

function scheduleSuggestions() {
  if (sugTimer) clearTimeout(sugTimer);
  sugTimer = setTimeout(() => {
    sugTimer = null;
    loadCwdSuggestions().catch(() => {});
  }, DEBOUNCE_MS);
}

function setPickerError(message) {
  const el = $("cwd-picker-error");
  if (!el) return;
  el.textContent = message || "";
  el.hidden = !message;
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
  pickerCurrent = payload.path || target;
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
  return true;
}

/**
 * 打开共享文件夹选择器（`#cwd-picker-modal`）：
 *   - `initialPath`：从该目录（存在则用，否则逐级上溯）或 home 起步；
 *   - `onPick`：非空时「选择此文件夹」把选中的目录交给调用方（不写回 `#new-cwd`），
 *     新建工作区/新建会话不传 onPick，保持写回 `#new-cwd` 的原行为。
 */
export async function openCwdPickerFor({ initialPath = "", onPick = null, opener = null } = {}) {
  const modal = $("cwd-picker-modal");
  if (!modal) return false;
  pickerOnPick = typeof onPick === "function" ? onPick : null;
  pickerOpener = opener ?? (typeof document !== "undefined" ? document.activeElement ?? null : null);
  openModal("cwd-picker-modal", { opener: pickerOpener });
  const home = await ensureHome();
  if (!pickerHome) pickerHome = home;
  setPickerError("");
  $("cwd-picker-path").textContent = "";
  $("cwd-picker-list").textContent = "";
  const raw = String(initialPath ?? "").trim();
  let candidate = raw ? (raw.startsWith("/") ? raw : joinDir(home, raw)) : home;
  if (!candidate.endsWith("/") && candidate !== "/") {
    // 起点可能指向一个已存在目录（直接用它），也可能只是前缀或文件：先试它本身
    candidate = candidate.replace(/\/+$/, "");
  }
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
  if (!ok) {
    ok = await showPickerDir(home);
  }
  const cancelBtn = $("cwd-picker-cancel");
  if (cancelBtn) cancelBtn.focus();
  return ok;
}

function closeCwdPicker() {
  const modal = $("cwd-picker-modal");
  pickerOnPick = null;
  pickerOpener = null;
  if (!modal) return;
  closeModal("cwd-picker-modal");
  listSeq += 1;
}

registerModalCloser("cwd-picker-modal", closeCwdPicker);

function pickCurrentDir() {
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
  hideSuggestions();
  if (document.activeElement !== input) skipFocusSuggest = true;
  input.focus();
}

/** 取消/关闭时把焦点还给 `#new-cwd`（仅默认模式；复用入口交还给调用方页面）。 */
function restoreDefaultPickerFocus() {
  const input = $("new-cwd");
  if (input) input.focus();
}

export function bindCwdPicker() {
  const input = $("new-cwd");
  const box = $("cwd-suggestions");
  const modal = $("cwd-picker-modal");
  if (input) {
    input.addEventListener("input", () => {
      activeIndex = -1;
      scheduleSuggestions();
    });
    input.addEventListener("focus", () => {
      // 选择器/点候选刚写回值时不要立刻再弹候选（尤其同值自身气泡）
      if (skipFocusSuggest) {
        skipFocusSuggest = false;
        return;
      }
      if (input.value.trim()) scheduleSuggestions();
    });
    input.addEventListener("blur", () => {
      setTimeout(() => {
        if (box && !box.contains(document.activeElement)) hideSuggestions();
      }, 120);
    });
    input.addEventListener("keydown", (event) => {
      if (!box || box.hidden) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (!suggestions.length) return;
        event.preventDefault();
        const delta = event.key === "ArrowDown" ? 1 : -1;
        activeIndex = (activeIndex + delta + suggestions.length) % suggestions.length;
        renderSuggestions();
        return;
      }
      if ((event.key === "Enter" || event.key === "Tab") && activeIndex >= 0) {
        event.preventDefault();
        applySuggestion(activeIndex);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        hideSuggestions();
      }
    });
  }
  if (box) {
    // 防止 pointerdown 把焦点从输入框抢走导致候选列表先被 blur 隐藏（W7：统一 Pointer Events）
    box.addEventListener("pointerdown", (event) => event.preventDefault());
    box.addEventListener("click", (event) => {
      const btn = event.target instanceof Element ? event.target.closest(".cwd-suggestion") : null;
      if (!btn) return;
      applySuggestion(Number(btn.dataset.index));
    });
  }
  document.addEventListener("pointerdown", (event) => {
    if (!box || box.hidden) return;
    const target = event.target;
    if (target === input || (target instanceof Node && box.contains(target))) return;
    hideSuggestions();
  });
  const browse = $("btn-cwd-browse");
  if (browse) {
    browse.addEventListener("click", () => {
      openCwdPickerFor({ initialPath: input?.value ?? "" }).catch(() => {});
    });
  }
  if (modal) {
    modal.addEventListener("click", (event) => {
      if (event.target === modal) closeCwdPicker();
    });
    modal.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      const reuse = pickerOnPick !== null;
      closeCwdPicker();
      if (!reuse) restoreDefaultPickerFocus();
    });
    const list = $("cwd-picker-list");
    if (list) {
      list.addEventListener("click", (event) => {
        const btn = event.target instanceof Element ? event.target.closest(".cwd-picker-item") : null;
        if (!btn || !btn.dataset.name) return;
        showPickerDir(joinDir(pickerCurrent, btn.dataset.name)).catch(() => {});
      });
    }
    const up = $("cwd-picker-up");
    if (up) up.addEventListener("click", () => showPickerDir(parentDir(pickerCurrent)).catch(() => {}));
    const home = $("cwd-picker-home");
    if (home) home.addEventListener("click", () => showPickerDir(pickerHome || knownHome() || "/").catch(() => {}));
    const cancel = $("cwd-picker-cancel");
    if (cancel) {
      cancel.addEventListener("click", () => {
        const reuse = pickerOnPick !== null;
        closeCwdPicker();
        if (!reuse) restoreDefaultPickerFocus();
      });
    }
    const select = $("cwd-picker-select");
    if (select) select.addEventListener("click", pickCurrentDir);
  }
}

