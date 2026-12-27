#!/usr/bin/env node
/**
 * web 弹层生命周期与返回键语义门（client-audit 20261224 02 R3/R4、03 W1-W4）。
 *
 * 为什么需要：12 个弹层各自写 hidden，焦点管理只覆盖 5 个，Esc 是 dialogs.js 的串行 if 白名单，
 * 浏览器/安卓返回键在 web 端无对应语义（只认 Esc）。本轮统一到 modal-focus.js 单入口：
 *   openModal(id) / closeModal(id) / closeTopModal() / isModalOpen(id) / registerModalCloser(id, closer)；
 *   open 压 history.pushState({modal, modalToken})，popstate 关栈顶（{fromHistory:true}），
 *   UI 关闭时 history.back() 回收条目；Esc（dialogs.js）统一先落 closeTopModal。
 *   渐进迁移：4 个低风险弹层（first-run/usage-stats/session-entries/pi-config-panel）改原生 <dialog>，
 *   仍经本单入口（openModal 调 showModal() / closeModal 调 close() / cancel 走 closeTopModal()）；
 *   背景主容器 inert/aria-hidden + Tab 圈定（W2）；anchored-popup.js 的 Popover 渐进增强（F2）。
 *
 * 判据：
 *   S1 dialogs.js Esc 统一先落 closeTopModal（旧 if 链只作栈外兜底）；
 *   S2 12 个弹层 id 在 index.html 存在（4 个原生 <dialog> + 8 个 section.modal），且全部经单入口接线；
 *   S3 12 个弹层根元素的 hidden 不再由业务模块直接切（只在 modal-focus.js 内）；
 *   S4 modal-focus.js 导出全部契约 + 兼容 modalOpened/modalClosed；
 *   S5 openModal 走 historyPushState（内部 history.pushState）；S6 closeTopModal 经注册 closer 分派；
 *   S7 popstate 监听与 closeTopModal({fromHistory:true})；S8 app.js 登录 hash 清理 replaceState 未破坏；
 *   S9 原生 <dialog> 渐进迁移：showModal/close/cancel 接线、无裸 <dialog> 绕过单入口、可访问名（aria-labelledby/aria-label）；
 *   S10 W2：背景 inert/aria-hidden 栈式还原 + Tab 圈定；S11 F2：anchored-popup Popover 渐进增强 + 回退路径；
 *   行为（假 DOM）：Esc 关栈顶 + 还焦点、LIFO 不串、UI 关闭回收历史条目、popstate 关最上层、空栈返回 false、
 *   原生 dialog showModal/close/cancel、背景 inert 还原、Tab 循环、popover 能力存在/缺失两路径。
 *   `--selftest`：静态坏样本（删 pushState / closer 分派 / Esc 落点 / id 接线 / popstate / showModal / close /
 *   cancel / inert / Tab / popover）必红 + 行为坏样本（临时副本删 pushState、删 closer 分派、删 showModal）行为判据必红。
 *
 * 用法：node test/web-modal-history.mjs [--selftest]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.resolve(HERE, "..");
const WEB = process.env.PI_HUB_WEB_REPO ? path.resolve(process.env.PI_HUB_WEB_REPO) : path.resolve(HUB, "packages", "web");
const SELFTEST = process.argv.includes("--selftest");

const MODAL_IDS = [
  "move-group-modal",
  "group-manage-modal",
  "cwd-picker-modal",
  "first-run",
  "settings",
  "ops-panel",
  "pi-config-panel",
  "usage-stats",
  "share-preview",
  "share-card",
  "session-entries",
  "rewind-picker",
];

/** 已渐进迁移到原生 <dialog> 的弹层（W1）：仍由 modal-focus.js 单入口控制 showModal/close/cancel。 */
const NATIVE_DIALOG_IDS = ["usage-stats", "session-entries", "pi-config-panel", "share-preview"];
const DIALOG_TITLE_IDS = { "pi-config-panel": "pi-config-title" };

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const read = (rel) => fs.readFileSync(path.join(WEB, rel), "utf8");
const stripComments = (text) =>
  String(text)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => line.replace(/\/\/.*$/, ""))
    .join("\n");

const fnBody = (text, signature) => {
  const start = text.indexOf(signature);
  if (start < 0) return "";
  const end = text.indexOf("\n}\n", start);
  return end > start ? text.slice(start, end + 2) : "";
};

function jsFiles(root, rel = "") {
  const out = [];
  for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (["dist", "scripts", "node_modules", "i18n"].includes(entry.name)) continue;
      out.push(...jsFiles(root, relPath));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".js")) out.push(relPath);
  }
  return out;
}

function loadSources() {
  const all = new Map(jsFiles(WEB).map((name) => [name, read(name)]));
  return {
    html: read("index.html"),
    modalFocus: read("modal-focus.js"),
    dialogs: read("dialogs.js"),
    app: read("app.js"),
    panels: read("panels.js"),
    timeline: read("timeline.js"),
    popup: read("anchored-popup.js"),
    css: read("style.css"),
    all,
  };
}

/** 纯源码判据（真源码与 --selftest 变异副本共用）。 */
function staticChecks(src) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const modalCode = stripComments(src.modalFocus);
  const dialogsCode = stripComments(src.dialogs);

  // S1 Esc 统一落 closeTopModal
  const escStart = dialogsCode.indexOf('if (event.key === "Escape")');
  const escEnd = dialogsCode.indexOf("const action = hotkeyAction(event);", escStart);
  const escRegion = escStart >= 0 && escEnd > escStart ? dialogsCode.slice(escStart, escEnd) : "";
  const topIdx = escRegion.indexOf("if (closeTopModal()) return;");
  const legacyIdx = escRegion.indexOf('if (!$("move-group-modal").hidden');
  add(
    "S1 dialogs.js Esc 首行统一落 closeTopModal()（import modal-focus.js；旧 if 链只作栈外兜底）",
    topIdx >= 0 &&
      topIdx < (legacyIdx < 0 ? Infinity : legacyIdx) &&
      /import\s*\{[^}]*\bcloseTopModal\b[^}]*\}\s*from\s*["']\.\/modal-focus\.js["']/.test(dialogsCode),
    `topIdx=${topIdx} legacyIdx=${legacyIdx}`,
  );

  // S2 12 个弹层 id 全部经 modal 单入口接线（4 个原生 dialog + 8 个 section.modal）
  const sourceCode = [...src.all.entries()]
    .filter(([name]) => name !== "modal-focus.js")
    .map(([, code]) => stripComments(code))
    .join("\n");
  const expectedTag = (id) => (NATIVE_DIALOG_IDS.includes(id) ? `dialog id="${id}" class="modal"` : `section id="${id}" class="modal"`);
  const missingInHtml = MODAL_IDS.filter((id) => !src.html.includes(`<${expectedTag(id)}`));
  const missingOpen = MODAL_IDS.filter((id) => !sourceCode.includes(`openModal("${id}"`));
  const missingClose = MODAL_IDS.filter((id) => !sourceCode.includes(`closeModal("${id}"`));
  const missingRegister = MODAL_IDS.filter((id) => !sourceCode.includes(`registerModalCloser("${id}"`));
  add(
    "S2 12 个弹层 id 均在 index.html（4 个原生 <dialog> + 8 个 section.modal）且全部接 openModal/closeModal/registerModalCloser",
    MODAL_IDS.length === 12 &&
      NATIVE_DIALOG_IDS.length >= 3 &&
      missingInHtml.length === 0 &&
      missingOpen.length === 0 &&
      missingClose.length === 0 &&
      missingRegister.length === 0,
    `html=${missingInHtml.join(",") || "-"} open=${missingOpen.join(",") || "-"} close=${missingClose.join(",") || "-"} reg=${missingRegister.join(",") || "-"}`,
  );

  // S3 弹层根 hidden 不再由业务模块直接切
  const directHidden = [];
  for (const [name, raw] of src.all) {
    if (name === "modal-focus.js") continue;
    const code = stripComments(raw);
    for (const id of MODAL_IDS) {
      const re = new RegExp(`\\$\\("${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\)\\s*\\.hidden\\s*=`);
      if (re.test(code)) directHidden.push(`${name}:${id}`);
    }
  }
  add(
    "S3 12 个弹层根元素 hidden 只在 modal-focus.js 内切换（业务模块无 $(\"id\").hidden =）",
    directHidden.length === 0,
    directHidden.join(","),
  );

  // S4 契约导出 + 兼容导出
  add(
    "S4 modal-focus.js 导出 openModal/closeModal/closeTopModal/isModalOpen/registerModalCloser + 兼容 modalOpened/modalClosed",
    ["openModal", "closeModal", "closeTopModal", "isModalOpen", "registerModalCloser", "modalOpened", "modalClosed"].every(
      (name) => new RegExp(`export function ${name}\\(`).test(modalCode),
    ) && modalCode.includes("const modalStack = []") && modalCode.includes("const modalClosers = new Map()"),
  );

  // S5 openModal 压历史 + historyPushState 真调 history.pushState
  const openBody = fnBody(src.modalFocus, "export function openModal(");
  const pushHelper = fnBody(src.modalFocus, "function historyPushState(");
  add(
    "S5 openModal 走 historyPushState，且 helper 真调 history.pushState(...)",
    openBody.includes("historyPushState(") && pushHelper.includes("history.pushState("),
    `open=${openBody.includes("historyPushState(")} helper=${pushHelper.includes("history.pushState(")}`,
  );

  // S6 closeTopModal 按 top.id 查注册 closer 并分派
  const closeTopBody = fnBody(src.modalFocus, "export function closeTopModal(");
  add(
    "S6 closeTopModal 按栈顶 id 查 modalClosers 并调用 closer（无注册时兜底 closeModal）",
    closeTopBody.includes("const top = modalStack[modalStack.length - 1]") &&
      closeTopBody.includes("modalClosers.get(top.id)") &&
      closeTopBody.includes("closer();") &&
      closeTopBody.includes("closeModal(top.id"),
  );

  // S7 popstate 监听与 fromHistory 关闭
  const popBody = fnBody(src.modalFocus, "function onPopState(");
  add(
    "S7 modal-focus.js 监听 popstate 并以 closeTopModal({ fromHistory: true }) 关栈顶",
    modalCode.includes('addEventListener("popstate", onPopState)') &&
      popBody.includes("closeTopModal({ fromHistory: true })") &&
      modalCode.includes("typeof history.back"),
  );

  // S8 登录 hash 清理未破坏
  add(
    "S8 app.js 登录 hash 清理仍为 history.replaceState(null, \"\", location.pathname + location.search)",
    stripComments(src.app).includes('history.replaceState(null, "", location.pathname + location.search)'),
  );

  // S9 原生 <dialog> 渐进迁移（W1）：showModal/close/cancel 接线 + 无裸 <dialog> + 可访问名
  const dialogTags = [...src.html.matchAll(/<dialog\b[^>]*>/g)].map((m) => m[0]);
  const sectionModalTags = [...src.html.matchAll(/<section\b[^>]*class="modal"[^>]*>/g)].map((m) => m[0]);
  const accessible = (tag) => /aria-labelledby="[^"]+"/.test(tag) || /aria-label="[^"]+"/.test(tag);
  const dialogHtmlOk =
    dialogTags.length === NATIVE_DIALOG_IDS.length &&
    NATIVE_DIALOG_IDS.every((id) =>
      dialogTags.some((tag) => tag.includes(`id="${id}"`) && tag.includes(`class="modal"`) && tag.includes(`aria-labelledby="${DIALOG_TITLE_IDS[id] ?? `${id}-title`}"`) && !/\s(hidden|open)\b/.test(tag) && !tag.includes('role="dialog"') && !tag.includes('aria-modal=')),
    );
  const staleHiddenConsumers = [...src.all.entries()]
    .filter(([name]) => name !== "modal-focus.js")
    .filter(([, code]) => /querySelectorAll\(["']dialog\.modal/.test(stripComments(code)))
    .map(([name]) => name);
  const initBody = fnBody(src.modalFocus, "function initNativeDialogs(");
  const nativeClosedOk =
    dialogTags.every((tag) => !/\shidden\b/.test(tag)) &&
    initBody.includes('querySelectorAll("dialog.modal")') &&
    initBody.includes("el.hidden = true;") &&
    modalCode.includes("initNativeDialogs();") &&
    staleHiddenConsumers.length === 0;
  const dialogStyleOk =
    /dialog\.modal::backdrop\s*\{[^}]*background:/.test(src.css) &&
    /dialog\.modal:not\(\[open\]\)\s*\{[^}]*display:\s*none/.test(src.css);
  const accessibilityOk = dialogTags.every(accessible) && sectionModalTags.every(accessible);
  const showBody = fnBody(src.modalFocus, "function showModalElement(");
  const hideBody = fnBody(src.modalFocus, "function hideModalElement(");
  const cancelBody = fnBody(src.modalFocus, "function bindNativeDialog(");
  const bareDialogs = [...src.all.entries()]
    .filter(([name]) => name !== "modal-focus.js")
    .filter(([, code]) => stripComments(code).includes(".showModal(") || stripComments(code).includes('createElement("dialog")'))
    .map(([name]) => name);
  add(
    "S9 原生 <dialog>：4 个迁移弹层带 aria-labelledby/aria-label + showModal/close/cancel 接线；无裸 <dialog>/showModal 绕过 modal-focus；section.modal 均有可访问名",
    dialogHtmlOk &&
      nativeClosedOk &&
      dialogStyleOk &&
      accessibilityOk &&
      showBody.includes("el.showModal()") &&
      hideBody.includes("el.close()") &&
      cancelBody.includes('addEventListener("cancel"') &&
      cancelBody.includes("closeTopModal()") &&
      modalCode.includes("bindNativeDialog(el);") &&
      fnBody(src.modalFocus, "export function openModal(").includes("showModalElement(el);") &&
      fnBody(src.modalFocus, "export function closeModal(").includes("hideModalElement(entry.el);") &&
      bareDialogs.length === 0,
    `dialogHtml=${dialogHtmlOk} aria=${accessibilityOk} show=${showBody.includes("el.showModal()")} close=${hideBody.includes("el.close()")} cancel=${cancelBody.includes("closeTopModal()")} bare=${bareDialogs.join(",") || "-"}`,
  );

  // S10 W2：背景 inert/aria-hidden 栈式还原 + Tab 圈定
  const trapBody = fnBody(src.modalFocus, "function trapFocusKeydown(");
  const inertBody = fnBody(src.modalFocus, "function applyBackgroundInert(");
  add(
    "S10 W2：modal-focus.js 背景主容器 inert/aria-hidden（栈式保存/还原）+ Tab 循环留在栈顶弹层内",
    modalCode.includes("const BACKGROUND_IDS = [") &&
      inertBody.includes("el.inert = true;") &&
      inertBody.includes('setAttribute("aria-hidden", "true")') &&
      modalCode.includes("function restoreBackgroundInert(") &&
      modalCode.includes("applyBackgroundInert(el);") &&
      modalCode.includes("restoreBackgroundInert();") &&
      trapBody.includes('event.key !== "Tab"') &&
      trapBody.includes("focusableIn(top.el)") &&
      trapBody.includes("preventDefault") &&
      modalCode.includes("ensureFocusTrapBound()") &&
      modalCode.includes('doc.addEventListener("keydown", trapFocusKeydown)'),
    `inert=${inertBody.includes("el.inert = true;")} tab=${trapBody.includes('event.key !== "Tab"')}`,
  );

  // S11 F2：anchored-popup.js Popover 渐进增强（能力存在走 top-layer，缺失回退现有定位/销毁）
  const popupCode = stripComments(src.popup);
  const popoverLeaks = [...src.all.entries()]
    .filter(([name]) => !["anchored-popup.js"].includes(name))
    .filter(([, code]) => stripComments(code).includes("showPopover") || stripComments(code).includes("hidePopover"))
    .map(([name]) => name);
  add(
    "S11 F2：anchored-popup.js 支持 showPopover/hidePopover 时设 popover=manual 进 top-layer，缺失/抛错回退现有定位与 hidden 销毁（调用方 API 不变）",
    popupCode.includes("export function openAnchoredPopup(") &&
      popupCode.includes("export function closeAnchoredPopup(") &&
      popupCode.includes("export function bindLongPress(") &&
      popupCode.includes("showPopupLayer(el)") &&
      popupCode.includes("hidePopupLayer(current.el, current.usedPopover)") &&
      popupCode.includes("el.showPopover()") &&
      popupCode.includes("el.hidePopover()") &&
      popupCode.includes('setAttribute("popover", "manual")') &&
      popupCode.includes('removeAttribute("popover")') &&
      popupCode.includes('el.style.position = "fixed"') &&
      popupCode.includes("el.hidden = false;") &&
      popupCode.includes("el.hidden = true;") &&
      popupCode.includes("try {") &&
      popoverLeaks.length === 0,
    `popup=${popupCode.includes("el.showPopover()")} leaks=${popoverLeaks.join(",") || "-"}`,
  );

  return results;
}

const srcNow = loadSources();
for (const result of staticChecks(srcNow)) check(result.name, result.ok, result.detail);

// ======================================================================================
// 假 DOM 行为正控：Esc 关最上层 + 还焦点 + UI 关闭回收历史 + popstate 关最上层
// ======================================================================================
class FakeEl {
  constructor(tag = "div") {
    this.tagName = tag;
    this.id = "";
    this.className = "";
    this.children = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this.dataset = {};
    this.style = { setProperty() {}, removeProperty() {} };
    this.classList = { contains: () => false, toggle() {}, add() {}, remove() {} };
    this._text = "";
    this.hidden = false;
    this.disabled = false;
    this.value = "";
    this.focusables = [];
  }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v); }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === "id") this.id = String(value);
  }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  removeAttribute(name) { this.attributes.delete(name); }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  append(...nodes) { this.children.push(...nodes); }
  remove() { this.removed = true; }
  select() {}
  setSelectionRange() {}
  focus() {
    this.focusCount = (this.focusCount ?? 0) + 1;
    globalThis.document.activeElement = this;
  }
  closest() { return null; }
  contains(node) {
    return node === this || this.children.some((child) => child === node || child.contains?.(node));
  }
  querySelector() { return null; }
  querySelectorAll() { return this.focusables; }
  async fire(type, event = { preventDefault() {}, stopPropagation() {} }) {
    for (const fn of this.listeners.get(type) ?? []) await fn(event);
  }
}

class FakeDialog extends FakeEl {
  constructor(id) {
    super("DIALOG");
    this.id = id;
    this.open = false;
    this.showModalCount = 0;
    this.closeCount = 0;
  }
  showModal() {
    this.showModalCount += 1;
    this.open = true;
    this.hidden = false;
  }
  close() {
    this.closeCount += 1;
    this.open = false;
  }
}

const elements = new Map();
const el = (id) => {
  if (!elements.has(id)) elements.set(id, new FakeEl("div"));
  return elements.get(id);
};

const memory = new Map();
const localStorageStub = {
  getItem: (key) => (memory.has(key) ? memory.get(key) : null),
  setItem: (key, value) => memory.set(key, String(value)),
  removeItem: (key) => memory.delete(key),
  clear: () => memory.clear(),
  key: (index) => [...memory.keys()][index] ?? null,
  get length() { return memory.size; },
};

const docListeners = new Map();
const windowListeners = new Map();
const dispatchWindow = (type, event) => {
  for (const fn of windowListeners.get(type) ?? []) fn(event);
};
const locationStub = { href: "http://127.0.0.1:6768/", origin: "http://127.0.0.1:6768" };

// History 模型：entries + 指针；back() 同步派发 popstate（与浏览器落点语义一致，便于断言队列）
const historyEntries = [{ state: null }];
let historyIndex = 0;
const historyStub = {
  get state() { return historyEntries[historyIndex] ? historyEntries[historyIndex].state : null; },
  get length() { return historyEntries.length; },
  pushState(state) {
    historyEntries.splice(historyIndex + 1);
    historyEntries.push({ state });
    historyIndex = historyEntries.length - 1;
  },
  replaceState(state) { historyEntries[historyIndex] = { state }; },
  back() {
    if (historyIndex <= 0) return;
    historyIndex -= 1;
    dispatchWindow("popstate", { state: historyStub.state });
  },
};
globalThis.history = historyStub;

const documentStub = {
  activeElement: null,
  body: new FakeEl("body"),
  documentElement: new FakeEl("html"),
  visibilityState: "visible",
  getElementById: (id) => (elements.has(id) ? elements.get(id) : el(id)),
  createElement: (tag) => new FakeEl(tag),
  createTextNode: (text) => {
    const node = new FakeEl("text");
    node.textContent = String(text);
    return node;
  },
  addEventListener: (type, fn) => {
    const list = docListeners.get(type) ?? [];
    list.push(fn);
    docListeners.set(type, list);
  },
  removeEventListener: () => {},
  querySelector: () => null,
  querySelectorAll: () => [],
  execCommand: () => false,
};
globalThis.Element = FakeEl;
globalThis.Node = FakeEl;
globalThis.document = documentStub;
globalThis.location = locationStub;
globalThis.localStorage = localStorageStub;
globalThis.sessionStorage = localStorageStub;
globalThis.window = {
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  innerWidth: 1200,
  innerHeight: 900,
  addEventListener(type, fn) {
    const list = windowListeners.get(type) ?? [];
    list.push(fn);
    windowListeners.set(type, list);
  },
  removeEventListener() {},
  scrollTo() {},
  location: locationStub,
  localStorage: localStorageStub,
};
const navStub = { clipboard: undefined, languages: ["zh-CN"], language: "zh-CN" };
Object.defineProperty(globalThis, "navigator", { value: navStub, configurable: true, writable: true });
globalThis.fetch = async () => ({ ok: true, status: 200, async text() { return "{}"; } });

const mod = (rel) => import(pathToFileURL(path.join(WEB, rel)).href);
const modal = await mod("modal-focus.js");
const net = await mod("net.js");
net.link({ applyStats() {}, renderHistoryPreservingLive() {}, saveHistoryCache() {}, handleEvent() {}, showLogin() {}, start() {} });
const dialogs = await mod("dialogs.js");
dialogs.bindDialogs();
const docKeydown = docListeners.get("keydown") ?? [];
const fireEsc = async () => {
  const event = { key: "Escape", target: documentStub.body, preventDefault() {}, stopPropagation() {} };
  for (const fn of docKeydown) {
    try {
      await fn(event);
    } catch {
      // 其它模块的 Esc 监听不是本用例目标
    }
  }
};
const makeButton = () => new FakeEl("button");
const resetModals = () => {
  for (const id of MODAL_IDS) {
    const node = el(id);
    node.hidden = true;
    node.focusables = [];
  }
  while (historyIndex > 0) {
    historyIndex -= 1;
  }
  historyEntries.length = 1;
  historyEntries[0].state = null;
};

// 1) open/close 栈不串：LIFO + 返回 false 空栈 + 焦点还回
resetModals();
const baseOpener = makeButton();
documentStub.activeElement = baseOpener;
const settingsFirst = makeButton();
const bootFirst = makeButton();
el("settings").focusables = [settingsFirst];
el("rewind-picker").focusables = [bootFirst];
modal.openModal("settings");
const settingsOpened = !el("settings").hidden && documentStub.activeElement === settingsFirst && modal.isModalOpen("settings");
modal.openModal("rewind-picker");
const bootOpened = !el("rewind-picker").hidden && documentStub.activeElement === bootFirst && modal.isModalOpen("rewind-picker");
// 重复 open 幂等（不重复入栈/压历史）
modal.openModal("rewind-picker");
const idempotent = modal.isModalOpen("settings") && modal.isModalOpen("rewind-picker") && historyIndex === 2;
await fireEsc();
const afterEscBoot = {
  bootClosed: el("rewind-picker").hidden === true,
  settingsStillOpen: el("settings").hidden === false,
  focusBack: documentStub.activeElement === settingsFirst,
  index: historyIndex,
};
await fireEsc();
const afterEscSettings = {
  settingsClosed: el("settings").hidden === true,
  focusBack: documentStub.activeElement === baseOpener,
  index: historyIndex,
  topOnEmpty: modal.closeTopModal(),
};
check(
  "假 DOM：openModal 入栈+聚焦；Esc 按 LIFO 先关最上层并还焦点；重复 open 幂等；空栈 closeTopModal=false",
  settingsOpened && bootOpened && idempotent &&
    afterEscBoot.bootClosed && afterEscBoot.settingsStillOpen && afterEscBoot.focusBack && afterEscBoot.index === 1 &&
    afterEscSettings.settingsClosed && afterEscSettings.focusBack && afterEscSettings.index === 0 && afterEscSettings.topOnEmpty === false,
  `settingsOpened=${settingsOpened} bootOpened=${bootOpened} idem=${idempotent} escBoot=${JSON.stringify(afterEscBoot)} escSettings=${JSON.stringify(afterEscSettings)}`,
);

// 2) Esc 分派顺序由栈决定（后开先关；旧串行 if 顺序是 rewind-picker 先于 settings，这里反序开也应按栈）
resetModals();
const a1 = makeButton();
const b1 = makeButton();
el("rewind-picker").focusables = [a1];
el("settings").focusables = [b1];
documentStub.activeElement = makeButton();
modal.openModal("rewind-picker");
modal.openModal("settings");
await fireEsc();
const reverseEsc = el("settings").hidden === true && el("rewind-picker").hidden === false;
await fireEsc();
const reverseEsc2 = el("rewind-picker").hidden === true;
check(
  "假 DOM：Esc 分派按打开栈 LIFO（先开 rewind-picker 再开 settings ⇒ Esc 先关 settings）",
  reverseEsc && reverseEsc2,
  `settingsClosed=${reverseEsc} bootThenClosed=${reverseEsc2}`,
);

// 3) 浏览器返回（popstate）关最上层，不主动多退；再返一次关下一层；UI 关闭回收自己的历史条目
resetModals();
const p1 = makeButton();
const p2 = makeButton();
el("settings").focusables = [p1];
el("rewind-picker").focusables = [p2];
const userOpener = makeButton();
documentStub.activeElement = userOpener;
modal.openModal("settings");
modal.openModal("rewind-picker");
// 用户按一次返回：history 指针回到 settings 那条，popstate 应关 rewind-picker
if (historyIndex > 0) historyIndex -= 1;
dispatchWindow("popstate", { state: historyStub.state });
const pop1 = {
  bootClosed: el("rewind-picker").hidden === true,
  settingsOpen: el("settings").hidden === false,
  focusBack: documentStub.activeElement === p1,
  index: historyIndex,
  stateTokenMatchesTop: historyStub.state && historyStub.state.modal === "settings",
};
// 再返回一次：关 settings，回到基准页
if (historyIndex > 0) historyIndex -= 1;
dispatchWindow("popstate", { state: historyStub.state });
const pop2 = {
  settingsClosed: el("settings").hidden === true,
  focusBack: documentStub.activeElement === userOpener,
  index: historyIndex,
  state: historyStub.state,
};
check(
  "假 DOM：popstate 关栈顶（settings 仍开、焦点还回）；再 popstate 关 settings 回基准页（无残留历史条目）",
  pop1.bootClosed && pop1.settingsOpen && pop1.focusBack && pop1.index === 1 &&
    pop2.settingsClosed && pop2.focusBack && pop2.index === 0 && (pop2.state === null || pop2.state.modal === undefined),
  `pop1=${JSON.stringify(pop1)} pop2=${JSON.stringify(pop2)}`,
);

// 4) UI 关闭（Esc）回收历史条目：不会残留导致「返回多次才退页」
resetModals();
el("settings").focusables = [makeButton()];
el("rewind-picker").focusables = [makeButton()];
el("usage-stats").focusables = [makeButton()];
documentStub.activeElement = makeButton();
modal.openModal("settings");
modal.openModal("usage-stats");
modal.openModal("rewind-picker");
const depthBefore = historyIndex;
await fireEsc();
await fireEsc();
await fireEsc();
const depthAfter = historyIndex;
modal.openModal("settings");
modal.closeTopModal();
const depthAfterCloseTop = historyIndex;
check(
  "假 DOM：三次打开+三次 Esc（及 closeTopModal）后历史指针回到基准（无残留条目）",
  depthBefore === 3 && depthAfter === 0 && depthAfterCloseTop === 0 && modal.isModalOpen("settings") === false,
  `before=${depthBefore} afterEsc=${depthAfter} afterCloseTop=${depthAfterCloseTop}`,
);

// 5) 嵌套 + 非栈顶关闭：三层弹层 LIFO；先关底层不误伤上层，随后关闭上层时历史条目一并回收
resetModals();
const no1 = makeButton();
const ns1 = makeButton();
const nb1 = makeButton();
const nc1 = makeButton();
el("settings").focusables = [ns1];
el("rewind-picker").focusables = [nb1];
el("cwd-picker-modal").focusables = [nc1];
documentStub.activeElement = no1;
modal.openModal("settings");
modal.openModal("rewind-picker");
modal.openModal("cwd-picker-modal");
const nestedOpened = historyIndex === 3 && modal.isModalOpen("settings") && modal.isModalOpen("rewind-picker") && modal.isModalOpen("cwd-picker-modal");
await fireEsc();
const nested1 = el("cwd-picker-modal").hidden === true && el("rewind-picker").hidden === false && documentStub.activeElement === nb1 && historyIndex === 2;
// 非栈顶关闭：只关底层 settings，不应把栈顶 rewind-picker 带走
modal.closeModal("settings");
const nonTopClosed = el("settings").hidden === true && el("rewind-picker").hidden === false && modal.isModalOpen("rewind-picker") === true;
// 再关栈顶 rewind-picker：历史条目（含被先关的 settings）一并退干净
await fireEsc();
const nestedFinal = el("rewind-picker").hidden === true && modal.isModalOpen("rewind-picker") === false && historyIndex === 0 && historyStub.state === null;
check(
  "假 DOM：三层嵌套按 LIFO 关闭；非栈顶 closeModal 不误伤栈顶，随后关闭栈顶把历史指针退到基准",
  nestedOpened && nested1 && nonTopClosed && nestedFinal,
  `nestedOpened=${nestedOpened} nested1=${nested1} nonTop=${nonTopClosed} final=${nestedFinal} index=${historyIndex} state=${JSON.stringify(historyStub.state)}`,
);

// 6) 原生 <dialog>：openModal 调 showModal()、closeModal 调 close()、cancel 事件走 closeTopModal
resetModals();
{
  const baseOpener = makeButton();
  const focusBtn = makeButton();
  const dialogEl = new FakeDialog("usage-stats");
  dialogEl.hidden = true;
  dialogEl.focusables = [focusBtn];
  documentStub.activeElement = baseOpener;
  modal.openModal(dialogEl, { history: false });
  const opened = dialogEl.hidden === false && dialogEl.open === true && dialogEl.showModalCount === 1 && documentStub.activeElement === focusBtn && modal.isModalOpen(dialogEl);
  modal.closeModal(dialogEl);
  const closed = dialogEl.hidden === true && dialogEl.open === false && dialogEl.closeCount === 1 && documentStub.activeElement === baseOpener && modal.isModalOpen(dialogEl) === false;
  // cancel 事件（Esc 关闭请求）：preventDefault 后统一落 closeTopModal ⇒ close() 且栈清空
  documentStub.activeElement = baseOpener;
  modal.openModal(dialogEl, { history: false });
  const cancelEvent = { prevented: false, preventDefault() { this.prevented = true; } };
  await dialogEl.fire("cancel", cancelEvent);
  const cancelled = cancelEvent.prevented === true && dialogEl.hidden === true && dialogEl.closeCount === 2 && modal.isModalOpen(dialogEl) === false;
  check(
    "假 DOM：原生 <dialog> 经 modal-focus 单入口 open→showModal / close→close / cancel→closeTopModal（焦点与栈同步）",
    opened && closed && cancelled,
    `opened=${opened} closed=${closed} cancelled=${cancelled} show=${dialogEl.showModalCount} close=${dialogEl.closeCount}`,
  );
}

// 7) W2：背景主容器 inert/aria-hidden 栈式还原（预存 aria-hidden 保持原值）
resetModals();
{
  const appBg = el("app");
  appBg.inert = false;
  appBg.removeAttribute("aria-hidden");
  const drawerBg = el("drawer");
  drawerBg.inert = false;
  drawerBg.removeAttribute("aria-hidden");
  const loginBg = el("login");
  loginBg.inert = false;
  loginBg.setAttribute("aria-hidden", "true");
  el("settings").focusables = [makeButton()];
  el("rewind-picker").focusables = [makeButton()];
  documentStub.activeElement = makeButton();
  modal.openModal("settings", { history: false });
  const applied = appBg.inert === true && appBg.getAttribute("aria-hidden") === "true" && drawerBg.inert === true && drawerBg.getAttribute("aria-hidden") === "true" && loginBg.inert === true && loginBg.getAttribute("aria-hidden") === "true";
  modal.openModal("rewind-picker", { history: false });
  modal.closeModal("rewind-picker");
  const heldWhileStacked = appBg.inert === true && appBg.getAttribute("aria-hidden") === "true";
  modal.closeModal("settings");
  const restored = appBg.inert === false && appBg.getAttribute("aria-hidden") === null && drawerBg.inert === false && drawerBg.getAttribute("aria-hidden") === null && loginBg.inert === false && loginBg.getAttribute("aria-hidden") === "true";
  check(
    "假 DOM：W2 首个弹层打开给背景主容器加 inert/aria-hidden；嵌套保持；栈空还原到打开前的值",
    applied && heldWhileStacked && restored,
    `applied=${applied} held=${heldWhileStacked} restored=${restored}`,
  );
}

// 8) W2：Tab 循环留在栈顶弹层内（首尾回绕；焦点在弹层外时拉回）
resetModals();
{
  const t1 = makeButton();
  const t2 = makeButton();
  el("settings").focusables = [t1, t2];
  el("rewind-picker").focusables = [makeButton()];
  documentStub.activeElement = t1;
  modal.openModal("settings", { history: false });
  modal.openModal("rewind-picker", { history: false });
  modal.closeModal("rewind-picker");
  const fireTab = (target, shiftKey) => {
    const event = { key: "Tab", shiftKey, target: documentStub.body, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {} };
    documentStub.activeElement = target;
    for (const fn of docListeners.get("keydown") ?? []) {
      try { fn(event); } catch { /* 其它模块不是本用例目标 */ }
    }
    return event;
  };
  const fwd = fireTab(t2, false);
  const wrapForward = fwd.prevented === true && documentStub.activeElement === t1;
  const back = fireTab(t1, true);
  const wrapBackward = back.prevented === true && documentStub.activeElement === t2;
  const outside = makeButton();
  const pulled = fireTab(outside, false);
  const pulledBack = pulled.prevented === true && documentStub.activeElement === t1;
  check(
    "假 DOM：W2 Tab 在栈顶弹层内循环（末尾 Tab 回首个 / 首个 Shift+Tab 回末尾 / 弹层外焦点被拉回）",
    wrapForward && wrapBackward && pulledBack,
    `fwd=${wrapForward} back=${wrapBackward} pulled=${pulledBack}`,
  );
  modal.closeModal("settings");
}

// 9) F2：anchored-popup Popover 渐进增强（能力存在 / 缺失两条路径）
resetModals();
{
  const popupMod = await mod("anchored-popup.js");
  const makePopupEl = () => {
    const node = new FakeEl("div");
    node.hidden = true;
    node.getBoundingClientRect = () => ({ width: 120, height: 80, left: 0, top: 0, right: 120, bottom: 80 });
    return node;
  };
  const anchorEl = new FakeEl("button");
  anchorEl.id = "btn-menu";
  anchorEl.getBoundingClientRect = () => ({ left: 100, top: 100, right: 180, bottom: 130, width: 80, height: 30 });
  // 能力存在：设 popover=manual + showPopover/hidePopover；关闭清属性
  const capable = makePopupEl();
  let shown = 0;
  let hiddenPop = 0;
  capable.showPopover = () => { shown += 1; };
  capable.hidePopover = () => { hiddenPop += 1; };
  popupMod.openAnchoredPopup(capable, anchorEl, { place: "below" });
  const popoverOpen =
    shown === 1 && capable.hidden === false && capable.getAttribute("popover") === "manual" && capable.style.position === "fixed" && capable.style.left === "100px" && capable.style.top === "134px";
  popupMod.closeAnchoredPopup();
  const popoverClose = hiddenPop === 1 && capable.hidden === true && capable.getAttribute("popover") === null;
  // 能力缺失：不设 popover 属性，回退手动定位 + hidden 开关
  const fallback = makePopupEl();
  popupMod.openAnchoredPopup(fallback, anchorEl, { place: "below" });
  const fallbackOpen =
    fallback.hidden === false && fallback.getAttribute("popover") === null && fallback.style.position === "fixed" && fallback.style.left === "100px" && fallback.style.top === "134px";
  popupMod.closeAnchoredPopup();
  const fallbackClose = fallback.hidden === true && fallback.getAttribute("popover") === null;
  check(
    "假 DOM：F2 Popover 能力存在走 popover=manual + showPopover/hidePopover；能力缺失回退手动定位/hidden（关闭清属性）",
    popoverOpen && popoverClose && fallbackOpen && fallbackClose,
    `open=${popoverOpen} close=${popoverClose} fbOpen=${fallbackOpen} fbClose=${fallbackClose}`,
  );
  // 浮层内部滚动（长清单/拖滚动条）不关；浮层外滚动仍关（回归：子代理面板无法滚动）
  const scrollPopup = makePopupEl();
  const innerList = new FakeEl("div");
  scrollPopup.append(innerList);
  popupMod.openAnchoredPopup(scrollPopup, anchorEl, { place: "below" });
  dispatchWindow("scroll", { type: "scroll", target: innerList });
  const innerScrollKeepsOpen = scrollPopup.hidden === false && popupMod.currentAnchoredPopup() === scrollPopup;
  dispatchWindow("scroll", { type: "scroll", target: documentStub.body });
  const outerScrollCloses = scrollPopup.hidden === true && popupMod.currentAnchoredPopup() === null;
  const blurPopup = makePopupEl();
  popupMod.openAnchoredPopup(blurPopup, anchorEl, { place: "below" });
  dispatchWindow("blur", { type: "blur", target: window });
  const blurCloses = blurPopup.hidden === true && popupMod.currentAnchoredPopup() === null;
  check(
    "假 DOM：浮层内部滚动保持打开、外部滚动与窗口 blur 仍关闭",
    innerScrollKeepsOpen && outerScrollCloses && blurCloses,
    `inner=${innerScrollKeepsOpen} outer=${outerScrollCloses} blur=${blurCloses}`,
  );
  // 锚点在旧浮层内部（⋯ 菜单项 → 导出格式子菜单）：先量锚点 rect 再关旧浮层，子菜单不落左上角
  const outerMenu = makePopupEl();
  const itemInMenu = new FakeEl("button");
  itemInMenu.getBoundingClientRect = () => outerMenu.hidden
    ? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }
    : { left: 900, top: 200, right: 1040, bottom: 228, width: 140, height: 28 };
  popupMod.openAnchoredPopup(outerMenu, anchorEl, { place: "below" });
  const subMenu = makePopupEl();
  popupMod.openAnchoredPopup(subMenu, itemInMenu, { place: "below" });
  const subMenuAnchored = outerMenu.hidden === true && subMenu.style.left === "900px" && subMenu.style.top === "232px";
  popupMod.closeAnchoredPopup();
  check(
    "假 DOM：锚点在旧浮层内部时先量 rect 再关旧浮层（子菜单不落左上角）",
    subMenuAnchored,
    `left=${subMenu.style.left} top=${subMenu.style.top} outerHidden=${outerMenu.hidden}`,
  );
}

// ======================================================================================
// --selftest：静态坏样本必红 + 行为坏样本（临时副本）行为判据必红
// ======================================================================================
if (SELFTEST) {
  const mutateAndCheck = (label, mutate) => {
    const mutated = { ...srcNow, all: new Map(srcNow.all) };
    const snapshot = (value) => JSON.stringify({ ...value, all: [...value.all.entries()] });
    const before = snapshot(mutated);
    mutate(mutated);
    const applied = snapshot(mutated) !== before;
    const results = staticChecks(mutated);
    const failed = results.filter((result) => !result.ok).map((result) => result.name);
    check(`阴控（静态）：${label} ⇒ 静态判据必红`, applied && failed.length > 0, applied ? `failed=${failed[0] ?? "none"}` : "变异未命中");
  };
  mutateAndCheck("删 openModal 里的 historyPushState（pushState）", (m) => {
    m.modalFocus = m.modalFocus.replace(
      'const pushed = options.history !== false ? historyPushState({ modal: id, modalToken: token }) : false;',
      "const pushed = false;",
    );
    m.all.set("modal-focus.js", m.modalFocus);
  });
  mutateAndCheck("删 closeTopModal 的 closer 分派", (m) => {
    m.modalFocus = m.modalFocus.replace("if (typeof closer === \"function\") closer();", "void closer;");
    m.all.set("modal-focus.js", m.modalFocus);
  });
  mutateAndCheck("删 dialogs.js Esc 首行 closeTopModal()", (m) => {
    m.dialogs = m.dialogs.replace("if (closeTopModal()) return;", "/* removed */");
    m.all.set("dialogs.js", m.dialogs);
  });
  mutateAndCheck("删 12 弹层之一（settings）的 openModal 接线", (m) => {
    m.panels = m.panels.replace('  openModal("settings");\n', "");
    m.all.set("panels.js", m.panels);
  });
  mutateAndCheck("删 popstate 监听绑定", (m) => {
    m.modalFocus = m.modalFocus.replace('win.addEventListener("popstate", onPopState);', "// removed");
    m.all.set("modal-focus.js", m.modalFocus);
  });
  mutateAndCheck("改坏 app.js 登录 hash 清理（replaceState）", (m) => {
    m.app = m.app.replace('history.replaceState(null, "", location.pathname + location.search)', "history.replaceState(null, \"\", location.href)");
    m.all.set("app.js", m.app);
  });
  mutateAndCheck("删原生 dialog 的 showModal() 接线", (m) => {
    m.modalFocus = m.modalFocus.replace("if (el.open !== true) el.showModal();", "void el;");
    m.all.set("modal-focus.js", m.modalFocus);
  });
  mutateAndCheck("删原生 dialog 的 close() 接线", (m) => {
    m.modalFocus = m.modalFocus.replace("if (el.open === true) el.close();", "void el;");
    m.all.set("modal-focus.js", m.modalFocus);
  });
  mutateAndCheck("删原生 dialog 的 cancel 事件接线", (m) => {
    m.modalFocus = m.modalFocus.replace('el.addEventListener("cancel", (event) => {', 'el.addEventListener("cancel-removed", (event) => {');
    m.all.set("modal-focus.js", m.modalFocus);
  });
  mutateAndCheck("移除迁移 dialog 的 aria-labelledby（可访问名）", (m) => {
    m.html = m.html.replace(' aria-labelledby="usage-stats-title"', "");
  });
  mutateAndCheck("删背景 inert 标记（W2）", (m) => {
    m.modalFocus = m.modalFocus.replace("el.inert = true;", "void el;");
    m.all.set("modal-focus.js", m.modalFocus);
  });
  mutateAndCheck("删 Tab 圈定（W2）", (m) => {
    m.modalFocus = m.modalFocus.replace('if (!event || event.key !== "Tab") return;', "return;");
    m.all.set("modal-focus.js", m.modalFocus);
  });
  mutateAndCheck("删 Popover 的 showPopover 调用（F2）", (m) => {
    m.popup = m.popup.replace("if (!alreadyOpen) el.showPopover();", "void el;");
    m.all.set("anchored-popup.js", m.popup);
  });

  // 行为阴控：临时副本删 openModal 的 pushState ⇒ 打开后历史不入栈
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-modal-history-"));
  try {
    // modal-focus.js 的副作用依赖（T7 按页防截屏）：临时副本目录里也要有，否则行为阴控 import 会 ERR_MODULE_NOT_FOUND
    for (const dep of ["shell-secure.js", "platform-shell.js"]) {
      fs.copyFileSync(path.join(WEB, dep), path.join(tmpDir, dep));
    }
    const noPushPath = path.join(tmpDir, "modal-focus-nopush.js");
    fs.writeFileSync(
      noPushPath,
      srcNow.modalFocus.replace(
        'const pushed = options.history !== false ? historyPushState({ modal: id, modalToken: token }) : false;',
        "const pushed = false;",
      ),
    );
    const noPush = await import(pathToFileURL(noPushPath).href);
    resetModals();
    el("ops-panel").focusables = [makeButton()];
    const before = historyIndex;
    noPush.openModal("ops-panel");
    const pushedAfter = historyIndex;
    noPush.closeModal("ops-panel");
    check(
      "阴控（行为）：删 openModal 的 pushState 副本 ⇒ 打开不进历史（行为判据必红）",
      pushedAfter === before,
      `before=${before} after=${pushedAfter}`,
    );

    const noCloserPath = path.join(tmpDir, "modal-focus-nocloser.js");
    fs.writeFileSync(
      noCloserPath,
      srcNow.modalFocus.replace("if (typeof closer === \"function\") closer();", "void closer;"),
    );
    const noCloser = await import(pathToFileURL(noCloserPath).href);
    resetModals();
    el("pi-config-panel").focusables = [makeButton()];
    let closerCalls = 0;
    noCloser.registerModalCloser("pi-config-panel", () => { closerCalls += 1; });
    noCloser.openModal("pi-config-panel");
    noCloser.closeTopModal();
    check(
      "阴控（行为）：删 closeTopModal 分派副本 ⇒ 注册 closer 不被调用（行为判据必红）",
      closerCalls === 0,
      `closerCalls=${closerCalls}`,
    );

    const noShowPath = path.join(tmpDir, "modal-focus-noshowmodal.js");
    fs.writeFileSync(
      noShowPath,
      srcNow.modalFocus.replace("if (el.open !== true) el.showModal();", "void el;"),
    );
    const noShow = await import(pathToFileURL(noShowPath).href);
    resetModals();
    const noShowDialog = new FakeDialog("first-run");
    noShowDialog.hidden = true;
    noShowDialog.focusables = [makeButton()];
    noShow.openModal(noShowDialog, { history: false });
    const noShowCalled = noShowDialog.showModalCount;
    noShow.closeModal(noShowDialog);
    check(
      "阴控（行为）：删 showModal() 接线的副本 ⇒ 原生 dialog 未被 showModal（行为判据必红）",
      noShowCalled === 0,
      `showModalCalled=${noShowCalled}`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (failures > 0) {
  console.log(`WEB-MODAL-HISTORY: FAIL（${failures} 条失败）`);
  process.exit(1);
}
console.log("WEB-MODAL-HISTORY: OK");
process.exit(0);
