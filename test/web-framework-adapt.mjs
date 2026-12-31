#!/usr/bin/env node
/**
 * web 框架优先适配（multiplatform-adapt-r1 lane web-framework-fix）正控 + 阴控。
 *
 * 覆盖 AUDIT-WEB 的 Top 5 落点：
 *   W-2  剪贴板统一助手 clipboard.js：安全上下文优先 navigator.clipboard.writeText，非安全上下文
 *        （默认局域网 HTTP）回退离屏 textarea + select() + document.execCommand("copy")；9 处复制共用同一入口
 *        （client-audit R1 W6 后 attachments/actions 两处旁路也已收口，不再直调 navigator.clipboard）；
 *   W-13 #toast 补 role="status" aria-live="polite" aria-atomic="true"；
 *   W-10 两处真 URL 输入（#settings-origin-input / #pi-config-baseurl）用 type=url inputmode=url
 *        autocomplete=url，两个表单加 novalidate 保留现有本地化 JS 校验；#pi-config-api 是「API 协议」
 *        （例如 openai-completions）不是 URL，按代码为准保持 type=text（审计 W-10 误判，见报告）；
 *   W-8  设置 chip 点击不再重拉 /v1/update + /v1/health：renderServerInfo() 移出 renderSettings()，
 *        只在 openSettings() 时拉取；
 *   W-1  部分修复（不迁 <dialog>）：settings / ops-panel / pi-config-panel / usage-stats / first-run
 *        补 Esc 关闭（dialogs.js 全局 keydown）+ 打开聚焦首个可交互元素 + 关闭还焦点（modal-focus.js）；
 *   另：index.html 启动名单 entry 过期注释（试算/校验只调 plugin）已更新。
 *
 * 两层判据：
 *   1) 静态正控（源码字符串/函数体切片）；
 *   2) 假 DOM 行为正控：直接 import clipboard.js / modal-focus.js / panels.js / dialogs.js / timeline.js /
 *      ops-panel.js / pi-config-panel.js，验证剪贴板回退、设置 chip 不发 update/health、五个弹层
 *      Esc 关闭 + 焦点移动/还回。
 *   `--selftest`：对源码做变异（删 fallback / 删 aria / type 改回 text / 把 renderServerInfo 塞回
 *      renderSettings / 删 Esc 或还焦点 / 复制改回裸 navigator.clipboard / 迁 <dialog> 等）⇒ 静态判据必红；
 *      另把删掉 fallback 的 clipboard.js 副本放进临时目录真跑一遍 ⇒ 行为阴控必红。
 *
 * 用法：node test/web-framework-adapt.mjs [--selftest]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.resolve(HERE, "..");
const WEB = process.env.PI_HUB_WEB_REPO ? path.resolve(process.env.PI_HUB_WEB_REPO) : path.resolve(HUB, "packages", "web");
const SELFTEST = process.argv.includes("--selftest");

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

/** 顶层函数体切片（从签名到下一个顶层 `\n}\n`）；找不到返回空串。 */
const fnBody = (text, signature) => {
  const start = text.indexOf(signature);
  if (start < 0) return "";
  const end = text.indexOf("\n}\n", start);
  return end > start ? text.slice(start, end + 2) : "";
};

function loadSources() {
  return {
    html: read("index.html"),
    clipboard: read("clipboard.js"),
    modalFocus: read("modal-focus.js"),
    panels: read("panels.js"),
    dialogs: read("dialogs.js"),
    composer: read("composer.js"),
    attachments: read("attachments.js"),
    actions: read("actions.js"),
    state: read("state.js"),
    messageBind: read("message-bind.js"),
    selection: read("selection.js"),
    shareCard: read("share-card.js"),
    opsPanel: read("ops-panel.js"),
    piConfigPanel: read("pi-config-panel.js"),
    timeline: read("timeline.js"),
    // client-audit 03 L-W4..W7：web L3 平台适配层（language/share/observe/sw）
    i18n: read("i18n.js"),
    tutorial: read("tutorial.js"),
    platformIndex: read("platform.js"),
    platformLocale: read("platform-locale.js"),
    platformShare: read("platform-share.js"),
    platformObserve: read("platform-observe.js"),
    platformSw: read("platform-sw.js"),
    platformViewport: read("platform-viewport.js"),
    runFold: read("run-fold.js"),
    jumpRow: read("jump-row.js"),
  };
}

/** 静态判据（接受任意源码集合，--selftest 用它喂变异样本）。 */
function staticChecks(src) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const clip = stripComments(src.clipboard);
  const focusCode = stripComments(src.modalFocus);
  const dialogsCode = stripComments(src.dialogs);
  const copyCallers = [src.composer, src.dialogs, src.messageBind, src.selection, src.shareCard, src.attachments, src.actions].map(stripComments);
  const copyCallCount = copyCallers.reduce((n, code) => n + (code.match(/await copyText\(/g) ?? []).length, 0);

  // ---------- W-2 剪贴板统一入口 + 非安全上下文 fallback ----------
  add(
    "W-2 clipboard.js：secure context 走 navigator.clipboard.writeText；不可用/被拒回退 textarea+select()+execCommand('copy')；返回 boolean",
    clip.includes("export async function copyText(") &&
      clip.includes("navigator.clipboard") &&
      clip.includes("writeText(value)") &&
      clip.includes('doc.createElement("textarea")') &&
      clip.includes("area.select?.()") &&
      clip.includes('execCommand("copy")') &&
      clip.includes("return legacyCopy(value);") &&
      clip.includes("return true;") &&
      clip.includes("return false;"),
  );
  add(
    "W-2 8 处复制调用全部走 copyText（7 个调用方都 import ./clipboard.js，无裸 navigator.clipboard）",
    copyCallCount === 8 &&
      copyCallers.every((code) => code.includes('from "./clipboard.js"') && code.includes("copyText(")) &&
      copyCallers.every((code) => !code.includes("navigator.clipboard")) &&
      stripComments(src.dialogs).includes('copyText(item.text ?? "")') &&
      stripComments(src.dialogs).includes("copyText(cwd)"),
    `callCount=${copyCallCount}`,
  );

  // ---------- W-13 #toast 无障碍 ----------
  add(
    "W-13 #toast 带 role=status / aria-live=polite / aria-atomic=true",
    /<div id="toast" class="toast" role="status" aria-live="polite" aria-atomic="true" hidden><\/div>/.test(src.html),
  );

  // ---------- W-10 URL 输入原生类型 ----------
  add(
    "W-10 金控件 #settings-origin-input 用 type=url inputmode=url autocomplete=url，表单 novalidate 保留 JS 校验",
    src.html.includes('id="settings-origin-input" type="url" inputmode="url" autocomplete="url"') &&
      /<form id="settings-origin-form"[^>]*novalidate/.test(src.html) &&
      stripComments(src.panels).includes('normalizeOrigin($("settings-origin-input").value)'),
  );
  add(
    "W-10 #pi-config-baseurl 用 type=url inputmode=url autocomplete=url，表单 novalidate 保留 JS 校验",
    src.html.includes('id="pi-config-baseurl" type="url" inputmode="url" autocomplete="url"') &&
      /<form id="pi-config-form"[^>]*novalidate/.test(src.html),
  );
  add(
    "W-10 #pi-config-api 是「API 协议」（如 openai-completions）不是 URL：保持 type=text（审计误判按代码为准）",
    src.html.includes('id="pi-config-api" type="text"') && !src.html.includes('id="pi-config-api" type="url"'),
  );

  // ---------- W-8 设置 chip 拆行为 ----------
  const renderSettingsBody = fnBody(src.panels, "export function renderSettings()");
  const openSettingsBody = fnBody(src.panels, "export function openSettings()");
  add(
    "W-8 renderServerInfo() 不在 renderSettings() 里，改由 openSettings() 触发（/v1/update + /v1/health 只在打开设置时拉）",
    renderSettingsBody.length > 0 &&
      !renderSettingsBody.includes("renderServerInfo(") &&
      openSettingsBody.includes("renderServerInfo();") &&
      stripComments(src.panels).includes('Promise.all([api(endpointPath("update-check"))') &&
      stripComments(src.panels).includes('api(endpointPath("health"))'),
  );

  // ---------- W-1 部分修复（Esc + 焦点，不迁 <dialog>） ----------
  add(
    "W-1 modal-focus.js：modalOpened 记住打开前焦点并聚焦首个可见可交互元素；modalClosed 还焦点（已脱离文档不抢）",
    focusCode.includes("export function modalOpened(") &&
      focusCode.includes("export function modalClosed(") &&
      focusCode.includes("FOCUSABLE") &&
      focusCode.includes("activeElement") &&
      focusCode.includes("typeof document !== \"undefined\"") &&
      focusCode.includes("closest(\"[hidden]\")") &&
      focusCode.includes("el.focus()") &&
      focusCode.includes("opener.focus()") &&
      focusCode.includes("opener.isConnected === false"),
  );
  const wiring = [
    ["panels openSettings", fnBody(src.panels, "export function openSettings()"), 'openModal("settings")'],
    ["panels closeSettings", fnBody(src.panels, "export function closeSettings()"), 'closeModal("settings")'],
    ["panels maybeShowFirstRun", fnBody(src.panels, "export async function maybeShowFirstRun()"), 'openModal("first-run")'],
    ["panels dismissFirstRun", fnBody(src.panels, "export function dismissFirstRun()"), 'closeModal("first-run")'],
    ["ops-panel openOpsPanel", fnBody(src.opsPanel, "export async function openOpsPanel()"), 'openModal("ops-panel")'],
    ["ops-panel closeOpsPanel", fnBody(src.opsPanel, "export function closeOpsPanel()"), 'closeModal("ops-panel")'],
    ["pi-config openPiConfigPanel", fnBody(src.piConfigPanel, "export function openPiConfigPanel()"), 'openModal("pi-config-panel")'],
    ["pi-config closePiConfigPanel", fnBody(src.piConfigPanel, "export function closePiConfigPanel()"), 'closeModal("pi-config-panel")'],
    ["timeline openUsageStats", fnBody(src.timeline, "export function openUsageStats("), 'openModal("usage-stats")'],
    ["timeline closeUsageStats", fnBody(src.timeline, "export function closeUsageStats()"), 'closeModal("usage-stats")'],
  ];
  const missingWiring = wiring.filter(([, body, needle]) => !body.includes(needle)).map(([label]) => label);
  add(
    "W-1 五个弹层（settings/ops-panel/pi-config-panel/usage-stats/first-run）开关都接上 openModal / closeModal（modal-focus.js 单入口）",
    missingWiring.length === 0,
    missingWiring.join(", "),
  );
  const escStart = dialogsCode.indexOf('if (event.key === "Escape")');
  const escEnd = dialogsCode.indexOf("const action = hotkeyAction(event);", escStart);
  const escRegion = escStart >= 0 && escEnd > escStart ? dialogsCode.slice(escStart, escEnd) : "";
  const escCloses = ["closePiConfigPanel()", "closeOpsPanel()", "closeUsageStats()", "closeSettings()", "dismissFirstRun()"];
  add(
    "W-1 dialogs.js 全局 Esc 分派关闭这五个弹层（按上层先关：pi-config → ops → usage-stats → settings → first-run）",
    escRegion.length > 0 &&
      escCloses.every((call) => escRegion.includes(call)) &&
      dialogsCode.includes('from "./pi-config-panel.js"') &&
      dialogsCode.includes('from "./panels.js"') &&
      dialogsCode.includes("closeOpsPanel") &&
      dialogsCode.includes("closeUsageStats") &&
      escCloses.every((call) => escRegion.indexOf(call) >= 0) &&
      escRegion.indexOf("closePiConfigPanel()") < escRegion.indexOf("closeSettings()"),
  );
  const migratedDialogs = ["usage-stats", "pi-config-panel", "share-preview", "session-tree"];
  const migratedOk = migratedDialogs.every((id) =>
    new RegExp(`<dialog id="${id}" class="modal" aria-labelledby="${id === "pi-config-panel" ? "pi-config" : id}-title">`).test(src.html),
  );
  const dialogTags = src.html.match(/<dialog\b/g) ?? [];
  add(
    "W-1 原生 <dialog> 渐进迁移：4 个弹层为 <dialog class=modal aria-labelledby>（closed=无 open）；settings 等仍为 section.modal role/aria-modal/hidden（不整体改语义）",
    migratedOk &&
      dialogTags.length === migratedDialogs.length &&
      /<section id="settings" class="modal" role="dialog" aria-modal="true" aria-labelledby="settings-title" hidden>/.test(src.html) &&
      /<section id="ops-panel" class="modal" role="dialog" aria-modal="true"/.test(src.html),
    `migrated=${migratedOk} dialogs=${dialogTags.length}`,
  );

  // ---------- client-audit 03 L-W4..W7：web L3 平台适配层（locale/share/observe/sw） ----------
  {
    const i18nCode = stripComments(src.i18n);
    const tutorialCode = stripComments(src.tutorial);
    const shareCardCode = stripComments(src.shareCard);
    const actionsCode = stripComments(src.actions);
    const dialogsCode2 = stripComments(src.dialogs);
    const stateCode = stripComments(src.state);
    const viewportCode = stripComments(src.platformViewport);
    const runFoldCode = stripComments(src.runFold);
    const jumpRowCode = stripComments(src.jumpRow);
    const timelineCode = stripComments(src.timeline);
    add(
      "L-W4 系统语言唯一出口 platform-locale.js：i18n.js 与经典脚本 tutorial.js 共用（不再各自直读 navigator.languages/language）",
      src.platformLocale.includes("PIHUB_PLATFORM_LOCALE") &&
        src.platformLocale.includes("navigator.languages") &&
        src.platformLocale.includes("navigator.language") &&
        i18nCode.includes('from "./platform.js"') &&
        !i18nCode.includes("navigator.languages") &&
        !i18nCode.includes("navigator.language") &&
        tutorialCode.includes("PIHUB_PLATFORM_LOCALE") &&
        !tutorialCode.includes("navigator.languages") &&
        !tutorialCode.includes("navigator.language"),
    );
    add(
      "L-W5 Web Share 能力探测收进 platform-share.js：share-card.js 与 actions.js 只调 canShareFiles/shareFile（不直呼 navigator.canShare/share）",
      src.platformShare.includes("export function canShareFiles(") &&
        src.platformShare.includes("export async function shareFile(") &&
        shareCardCode.includes('from "./platform-share.js"') &&
        shareCardCode.includes("canShareFiles([file])") &&
        shareCardCode.includes("shareFile(file") &&
        !shareCardCode.includes("navigator.canShare") &&
        !shareCardCode.includes("navigator.share") &&
        actionsCode.includes('from "./platform-share.js"') &&
        actionsCode.includes("canShareFiles([file])") &&
        actionsCode.includes("shareFile(file") &&
        !actionsCode.includes("navigator.canShare") &&
        !actionsCode.includes("navigator.share"),
    );
    add(
      "L-W1 视口断点唯一出口 platform-viewport.js：window.matchMedia + 一次 resize 监听；state 只 re-export，dialogs/actions 从它读",
      viewportCode.includes("export function layoutMode(") &&
        viewportCode.includes("export function isWideScreen(") &&
        viewportCode.includes("window.matchMedia(WIDE_QUERY)") &&
        viewportCode.includes('addEventListener("resize"') &&
        stateCode.includes('export { isWideScreen, layoutMode } from "./platform-viewport.js"') &&
        !stateCode.includes("window.matchMedia") &&
        dialogsCode2.includes('from "./platform-viewport.js"') &&
        !dialogsCode2.includes("window.matchMedia") &&
        actionsCode.includes('from "./platform-viewport.js"') &&
        !actionsCode.includes("window.matchMedia"),
    );
    add(
      "L-W12 actions.js 无 window.confirm/prompt：删除走 confirmDialog，重命名走 promptDialog（modal-focus 单入口）",
      !actionsCode.includes("window.confirm") &&
        !actionsCode.includes("window.prompt") &&
        actionsCode.includes('from "./confirm-dialog.js"') &&
        actionsCode.includes("confirmDialog({") &&
        actionsCode.includes("function promptDialog(") &&
        actionsCode.includes("openModal(root") &&
        actionsCode.includes("closeModal(root)") &&
        actionsCode.includes("registerModalCloser("),
    );
    add(
      "L-W6 ResizeObserver 统一走 platform-observe.js：run-fold/jump-row/timeline 都调 observeResize（不再各自探测/构造）",
      src.platformObserve.includes("export function observeResize(") &&
        src.platformObserve.includes('typeof ResizeObserver === "function"') &&
        runFoldCode.includes("observeResize(") && !runFoldCode.includes("ResizeObserver") &&
        jumpRowCode.includes("observeResize(") && !jumpRowCode.includes("ResizeObserver") &&
        timelineCode.includes("observeResize(") && !timelineCode.includes("ResizeObserver"),
    );
    add(
      "L-W7 Service Worker 注册收进 platform-sw.js（export registerServiceWorker；统一出口 platform.js 可达）",
      src.platformSw.includes("export async function registerServiceWorker(") &&
        src.platformSw.includes("navigator.serviceWorker.register(") &&
        src.platformIndex.includes("registerServiceWorker"),
    );
  }

  return results;
}

const srcNow = loadSources();
for (const result of staticChecks(srcNow)) check(result.name, result.ok, result.detail);

// ======================================================================================
// 假 DOM 行为正控：clipboard fallback / modal-focus / W-8 设置 chip / W-1 五弹层 Esc+焦点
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
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  append(...nodes) { this.children.push(...nodes); }
  remove() { this.removed = true; }
  select() { this.selected = true; }
  setSelectionRange(start, end) { this.selectionRange = [start, end]; }
  focus() { this.focusCount = (this.focusCount ?? 0) + 1; globalThis.document.activeElement = this; }
  closest(selector) {
    if (typeof this.hiddenAncestorFor === "function") return this.hiddenAncestorFor(selector);
    return null;
  }
  querySelector() { return null; }
  querySelectorAll() { return this.focusables; }
  async fire(type, event = { preventDefault() {}, stopPropagation() {} }) {
    for (const fn of this.listeners.get(type) ?? []) await fn(event);
  }
}

const elements = new Map();
const el = (id) => {
  if (!elements.has(id)) elements.set(id, new FakeEl("div"));
  return elements.get(id);
};
for (const id of ["move-group-modal", "group-manage-modal", "ops-panel", "pi-config-panel", "usage-stats", "first-run", "drawer", "settings", "share-preview", "image-viewer"]) {
  el(id).hidden = true;
}

const memory = new Map();
const localStorageStub = {
  getItem: (key) => (memory.has(key) ? memory.get(key) : null),
  setItem: (key, value) => memory.set(key, String(value)),
  removeItem: (key) => memory.delete(key),
  clear: () => memory.clear(),
  key: (index) => [...memory.keys()][index] ?? null,
  get length() { return memory.size; },
};

const createdTextareas = [];
const docListeners = new Map();
const locationStub = { href: "http://127.0.0.1:6768/", origin: "http://127.0.0.1:6768" };
const documentStub = {
  activeElement: null,
  body: new FakeEl("body"),
  documentElement: new FakeEl("html"),
  visibilityState: "visible",
  getElementById: (id) => (elements.has(id) ? elements.get(id) : el(id)),
  createElement: (tag) => {
    const node = new FakeEl(tag);
    if (tag === "textarea") createdTextareas.push(node);
    return node;
  },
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
globalThis.Option = function Option(text, value) {
  return Object.assign(new FakeEl("option"), { textContent: text, value });
};
globalThis.Element = FakeEl;
globalThis.Node = FakeEl;
globalThis.document = documentStub;
globalThis.location = locationStub;
globalThis.localStorage = localStorageStub;
globalThis.sessionStorage = localStorageStub;
const windowListeners = new Map();
globalThis.window = {
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  innerWidth: 1200,
  innerHeight: 900,
  addEventListener(type, fn) {
    if (!windowListeners.has(type)) windowListeners.set(type, new Set());
    windowListeners.get(type).add(fn);
  },
  removeEventListener(type, fn) {
    windowListeners.get(type)?.delete(fn);
  },
  dispatchEvent(ev) {
    for (const fn of [...(windowListeners.get(ev?.type ?? "") ?? [])]) fn(ev);
    return true;
  },
  scrollTo() {},
  location: locationStub,
  localStorage: localStorageStub,
};
const navStub = { clipboard: undefined, languages: ["zh-CN"], language: "zh-CN" };
Object.defineProperty(globalThis, "navigator", { value: navStub, configurable: true, writable: true });

const fetchCalls = [];
let responder = () => ({ status: 200, body: {} });
globalThis.fetch = async (url, opts = {}) => {
  const call = { url: String(url), method: opts.method ?? "GET" };
  fetchCalls.push(call);
  const out = responder(call) ?? { status: 200, body: {} };
  const status = out.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() { return JSON.stringify(out.body ?? {}); },
  };
};

const waitFor = async (predicate, label, timeoutMs = 1500) => {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};
const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
const mod = (rel) => import(pathToFileURL(path.join(WEB, rel)).href);

const clipboard = await mod("clipboard.js");
const modalFocus = await mod("modal-focus.js");
const net = await mod("net.js");
const stateMod = await mod("state.js");
net.link({ applyStats() {}, renderHistoryPreservingLive() {}, saveHistoryCache() {}, handleEvent() {}, showLogin() {}, start() {} });
const panels = await mod("panels.js");
const timeline = await mod("timeline.js");
const opsPanelMod = await mod("ops-panel.js");
const piConfigPanelMod = await mod("pi-config-panel.js");
const dialogs = await mod("dialogs.js");

// ---------- 假 DOM：W-2 剪贴板 fallback ----------
const runExec = async (execResult, text) => {
  const before = createdTextareas.length;
  documentStub.execCommand = () => execResult;
  const ok = await clipboard.copyText(text);
  return { ok, area: createdTextareas[createdTextareas.length - 1], before };
};
navStub.clipboard = undefined;
const legacyOk = await runExec(true, "hello 世界");
check(
  "假 DOM：navigator.clipboard 不可用（局域网 HTTP 非安全上下文）⇒ 回退 textarea + select() + execCommand('copy') 成功",
  legacyOk.ok === true &&
    legacyOk.area &&
    legacyOk.area.value === "hello 世界" &&
    legacyOk.area.selected === true &&
    legacyOk.area.selectionRange?.[1] === "hello 世界".length &&
    legacyOk.area.removed === true &&
    createdTextareas.length === legacyOk.before + 1,
  `ok=${legacyOk.ok} value=${legacyOk.area?.value ?? "-"} removed=${legacyOk.area?.removed ?? "-"}`,
);
const legacyFail = await runExec(false, "x");
check("假 DOM：execCommand 返回 false ⇒ copyText 返回 false（不伪报成功）", legacyFail.ok === false);

const secureWrites = [];
navStub.clipboard = { writeText: async (value) => { secureWrites.push(value); } };
const secureOk = await clipboard.copyText("secure");
check(
  "假 DOM：安全上下文走 navigator.clipboard.writeText（不触碰 execCommand）",
  secureOk === true && secureWrites.length === 1 && secureWrites[0] === "secure" && createdTextareas.length === legacyFail.before + 1,
);
navStub.clipboard = { writeText: async () => { throw new Error("denied"); } };
const afterReject = await runExec(true, "after-reject");
check("假 DOM：writeText 被拒 ⇒ 仍回退 execCommand 且成功", afterReject.ok === true && afterReject.area?.value === "after-reject");
navStub.clipboard = undefined;

// ---------- 假 DOM：W-1 modal-focus helper ----------
const focusModal = new FakeEl("section");
const skippedButton = new FakeEl("button");
skippedButton.hiddenAncestorFor = (selector) => (selector === "[hidden]" ? new FakeEl("div") : null);
const firstButton = new FakeEl("button");
focusModal.focusables = [skippedButton, firstButton];
const opener = new FakeEl("button");
documentStub.activeElement = opener;
modalFocus.modalOpened(focusModal);
check(
  "假 DOM：modalOpened 跳过 [hidden] 内的元素，聚焦弹层里第一个可交互元素",
  firstButton.focusCount === 1 && skippedButton.focusCount === undefined,
  `first=${firstButton.focusCount ?? 0} skipped=${skippedButton.focusCount ?? 0}`,
);
modalFocus.modalClosed(focusModal);
check("假 DOM：modalClosed 把焦点还给打开前的元素", documentStub.activeElement === opener);
const detachedOpener = new FakeEl("button");
detachedOpener.isConnected = false;
documentStub.activeElement = detachedOpener;
modalFocus.modalOpened(focusModal);
modalFocus.modalClosed(focusModal);
check(
  "假 DOM：打开前的元素已脱离文档 ⇒ 关闭时不把焦点抢回去",
  documentStub.activeElement === firstButton,
  `active=${documentStub.activeElement?.tagName ?? "-"}`,
);

// ---------- 假 DOM：W-8 设置 chip 不再拉 /v1/update + /v1/health ----------
const serverInfoUrls = () => fetchCalls.filter((call) => call.url === "/v1/update" || call.url === "/v1/health").map((call) => call.url);
fetchCalls.length = 0;
panels.renderSettings();
await settle(40);
const afterRenderUrls = serverInfoUrls();
check("假 DOM：renderSettings() 不再发 /v1/update、/v1/health", afterRenderUrls.length === 0, afterRenderUrls.join(","));
const themeRadios = el("theme-chips").children.filter((child) => child instanceof FakeEl && child.type === "radio");
let themePickCount = 0;
for (let i = 0; i < 3; i += 1) {
  const input = themeRadios[i % Math.max(1, themeRadios.length)];
  if (!input) continue;
  input.checked = true;
  await input.fire("change");
  themePickCount += 1;
}
await settle(40);
const lastThemeValue = themeRadios.length ? themeRadios[(2) % themeRadios.length].value : "";
check(
  "假 DOM：连切主题 radio chip 3 次（原生 radio + change 本地重画）不发 /v1/update、/v1/health",
  themeRadios.length >= 3 && themePickCount === 3 && serverInfoUrls().length === 0 &&
    documentStub.documentElement.dataset.theme === lastThemeValue,
  `radios=${themeRadios.length} picks=${themePickCount} theme=${documentStub.documentElement.dataset.theme} urls=${serverInfoUrls().join(",")}`,
);

// ---------- 假 DOM：薄壳主题同步（跟随系统 / 显式浅深 / 实时切换 / 冷启） ----------
{
  let systemTheme = "light";
  const themeSyncCalls = [];
  globalThis.window.PiHubNative = {
    systemTheme: () => systemTheme,
    setWebTheme: (mode) => {
      themeSyncCalls.push(mode);
    },
  };
  const lastSync = () => themeSyncCalls[themeSyncCalls.length - 1];
  // 跟随系统：auto 以 systemTheme() 为准，并通知壳 auto 跟随；uiMode 事件触发重算。
  memory.set(stateMod.STORE_KEYS.theme, "auto");
  panels.applyTheme();
  const followLight = documentStub.documentElement.dataset.theme === "light" && lastSync() === "auto";
  systemTheme = "dark";
  globalThis.window.dispatchEvent({ type: "pihub:system-theme" });
  const followDark = documentStub.documentElement.dataset.theme === "dark" && lastSync() === "auto";
  // 显式浅/深覆盖系统：系统深 + 显式浅、系统浅 + 显式深；系统主题事件到来也不改显式结果。
  memory.set(stateMod.STORE_KEYS.theme, "light");
  panels.applyTheme();
  const explicitLight = documentStub.documentElement.dataset.theme === "light" && lastSync() === "light";
  systemTheme = "dark";
  globalThis.window.dispatchEvent({ type: "pihub:system-theme" });
  const explicitLightHolds = documentStub.documentElement.dataset.theme === "light" && lastSync() === "light";
  systemTheme = "light";
  memory.set(stateMod.STORE_KEYS.theme, "dark");
  panels.applyTheme();
  const explicitDark = documentStub.documentElement.dataset.theme === "dark" && lastSync() === "dark";
  // 实时切换：light → dark → light → auto 每次都立即通知壳。
  memory.set(stateMod.STORE_KEYS.theme, "light");
  panels.applyTheme();
  const switchLight = lastSync() === "light" && documentStub.documentElement.dataset.theme === "light";
  memory.set(stateMod.STORE_KEYS.theme, "dark");
  panels.applyTheme();
  const switchDark = lastSync() === "dark" && documentStub.documentElement.dataset.theme === "dark";
  memory.set(stateMod.STORE_KEYS.theme, "auto");
  panels.applyTheme();
  const switchAuto = lastSync() === "auto" && documentStub.documentElement.dataset.theme === "light";
  // 冷启：系统深色 + 已存显式浅色，首次 applyTheme 即按浅色同步并落 dataset。
  systemTheme = "dark";
  memory.set(stateMod.STORE_KEYS.theme, "light");
  panels.applyTheme();
  const coldStart = documentStub.documentElement.dataset.theme === "light" && lastSync() === "light";
  check(
    "薄壳主题同步：跟随系统随 uiMode / 显式浅深覆盖 / 切换实时通知壳 / 冷启即正确",
    followLight && followDark && explicitLight && explicitLightHolds && explicitDark &&
      switchLight && switchDark && switchAuto && coldStart,
    `follow=${followLight}/${followDark} explicit=${explicitLight}/${explicitLightHolds}/${explicitDark} switch=${switchLight}/${switchDark}/${switchAuto} cold=${coldStart}`,
  );
  delete globalThis.window.PiHubNative;
  memory.set(stateMod.STORE_KEYS.theme, "dark");
  panels.applyTheme();
}

// ---------- 假 DOM：W-1 五个弹层打开聚焦 + Esc 关闭 + 还焦点 ----------
dialogs.bindDialogs();
const docKeydown = docListeners.get("keydown") ?? [];
const fireEsc = async () => {
  const event = { key: "Escape", target: documentStub.body, preventDefault() {}, stopPropagation() {} };
  for (const fn of docKeydown) {
    try {
      await fn(event);
    } catch {
      // 其它模块的 Esc 监听不是本用例目标（假 DOM 没有它们的元素）
    }
  }
};
const modalEscCases = [
  { label: "settings", modal: el("settings"), open: async () => { panels.openSettings(); await settle(10); } },
  { label: "ops-panel", modal: el("ops-panel"), open: async () => { await opsPanelMod.openOpsPanel(); } },
  { label: "pi-config-panel", modal: el("pi-config-panel"), open: async () => { piConfigPanelMod.openPiConfigPanel(); await settle(10); } },
  { label: "usage-stats", modal: el("usage-stats"), open: async () => { timeline.openUsageStats(); await settle(5); } },
  {
    label: "first-run",
    modal: el("first-run"),
    open: async () => {
      memory.delete(stateMod.STORE_KEYS.firstRunSeen);
      responder = (call) => (call.url === "/v1/reach"
        ? { status: 200, body: { firstRun: true, port: 6768, candidates: [{ usable: true, mode: "loopback", url: "http://127.0.0.1:6768" }] } }
        : { status: 200, body: {} });
      await panels.maybeShowFirstRun();
      await settle(10);
    },
  },
];
for (const testCase of modalEscCases) {
  for (const other of modalEscCases) other.modal.hidden = true;
  const first = new FakeEl("button");
  testCase.modal.focusables = [first];
  const before = new FakeEl("button");
  documentStub.activeElement = before;
  await testCase.open();
  const openedOk = testCase.modal.hidden === false && first.focusCount === 1 && documentStub.activeElement === first;
  await fireEsc();
  const closedOk = testCase.modal.hidden === true && documentStub.activeElement === before;
  check(
    `假 DOM：${testCase.label} 打开聚焦首个可交互元素，Esc 关闭并把焦点还给打开前元素`,
    openedOk && closedOk,
    `opened=${openedOk} closed=${closedOk}`,
  );
}
// ---------- 假 DOM：P2-1 Esc 叠层（ops-panel 在 settings 之上先关，不连带关 settings） ----------
el("ops-panel").hidden = false;
el("settings").hidden = false;
el("pi-config-panel").hidden = true;
el("usage-stats").hidden = true;
el("first-run").hidden = true;
documentStub.activeElement = new FakeEl("button");
await fireEsc();
const escOverlayClosed = el("ops-panel").hidden === true && el("settings").hidden === false;
await fireEsc();
const escSettingsThenClosed = el("settings").hidden === true;
check(
  "假 DOM：settings 开着时打开 ops-panel，Esc 先关 ops-panel（settings 仍在），再 Esc 才关 settings",
  escOverlayClosed && escSettingsThenClosed,
  `overlayClosed=${escOverlayClosed} settingsClosed=${escSettingsThenClosed}`,
);
responder = () => ({ status: 200, body: {} });

// ======================================================================================
// --selftest：静态判据对变异源码必红 + 行为阴控（删 fallback 的 clipboard 副本必红）
// ======================================================================================
if (SELFTEST) {
  const mutateAndCheck = (label, mutate) => {
    const mutated = { ...srcNow };
    const before = JSON.stringify(mutated);
    mutate(mutated);
    const applied = JSON.stringify(mutated) !== before;
    const results = staticChecks(mutated);
    const failed = results.filter((result) => !result.ok).map((result) => result.name);
    check(`阴控：${label} ⇒ 静态判据必红`, applied && failed.length > 0, applied ? `failed=${failed[0] ?? "none"}` : "变异未命中");
  };
  mutateAndCheck("clipboard.js 删掉 execCommand fallback（只留 navigator.clipboard）", (m) => {
    m.clipboard = m.clipboard.replace("return legacyCopy(value);", "return false;");
  });
  mutateAndCheck("composer 复制改回裸 navigator.clipboard.writeText", (m) => {
    m.composer = m.composer.replace("await copyText(result.text)", "await navigator.clipboard.writeText(result.text)");
  });
  mutateAndCheck("share-card 复制改回裸 navigator.clipboard.writeText", (m) => {
    m.shareCard = m.shareCard.replace("const ok = await copyText(hit.text);", "await navigator.clipboard.writeText(hit.text);");
  });
  mutateAndCheck("dialogs 删掉一处 copyText（runMsgAction 改回裸调用）", (m) => {
    m.dialogs = m.dialogs.replace('const ok = await copyText(item.text ?? "");', 'await navigator.clipboard.writeText(item.text ?? "");');
  });
  mutateAndCheck("attachments 复制改回裸 navigator.clipboard.writeText", (m) => {
    m.attachments = m.attachments.replace("await copyText(text)", "await navigator.clipboard.writeText(text)");
  });
  mutateAndCheck("actions 复制会话信息改回裸 navigator.clipboard.writeText", (m) => {
    m.actions = m.actions.replace("await copyText(text)", "await navigator.clipboard.writeText(text)");
  });
  mutateAndCheck("#toast 删掉 role/aria-live 无障碍属性", (m) => {
    m.html = m.html.replace(' role="status" aria-live="polite" aria-atomic="true"', "");
  });
  mutateAndCheck("#settings-origin-input 类型改回 text", (m) => {
    m.html = m.html.replace('id="settings-origin-input" type="url"', 'id="settings-origin-input" type="text"');
  });
  mutateAndCheck("#pi-config-baseurl 类型改回 text", (m) => {
    m.html = m.html.replace('id="pi-config-baseurl" type="url"', 'id="pi-config-baseurl" type="text"');
  });
  mutateAndCheck("把 #pi-config-api 误改成 type=url", (m) => {
    m.html = m.html.replace('id="pi-config-api" type="text"', 'id="pi-config-api" type="url"');
  });
  mutateAndCheck("settings-origin-form 去掉 novalidate（原生校验会拦本地化 JS 校验）", (m) => {
    m.html = m.html.replace('id="settings-origin-form" class="settings-origin-form" autocomplete="off" novalidate', 'id="settings-origin-form" class="settings-origin-form" autocomplete="off"');
  });
  mutateAndCheck("把 renderServerInfo() 塞回 renderSettings()", (m) => {
    m.panels = m.panels.replace(
      '  applyMaxLiveOperatorGate();\n}\n\n/** 设置面板',
      '  applyMaxLiveOperatorGate();\n  renderServerInfo();\n}\n\n/** 设置面板',
    );
  });
  mutateAndCheck("openSettings 不再触发 renderServerInfo()", (m) => {
    m.panels = m.panels.replace('  // W-8：服务端只读信息（/v1/update + /v1/health）只在打开设置时拉一次，chip 点击只做本地重画。\n  renderServerInfo();\n', "");
  });
  mutateAndCheck("dialogs 删掉 Esc 关 settings 分支", (m) => {
    m.dialogs = m.dialogs.replace('      if ($("settings") && !$("settings").hidden) { closeSettings(); return; }\n', "");
  });
  mutateAndCheck("dialogs 删掉 Esc 关 usage-stats 分支", (m) => {
    m.dialogs = m.dialogs.replace('      if ($("usage-stats") && !$("usage-stats").hidden) { closeUsageStats(); return; }\n', "");
  });
  mutateAndCheck("closeSettings 删掉还焦点（modalClosed）", (m) => {
    m.panels = m.panels.replace('  closeModal("settings");\n', "");
  });
  mutateAndCheck("openUsageStats 删掉打开聚焦（modalOpened）", (m) => {
    m.timeline = m.timeline.replace('  openModal("usage-stats");\n', "");
  });
  mutateAndCheck("modal-focus 删掉聚焦首个可交互元素", (m) => {
    m.modalFocus = m.modalFocus.replace("      el.focus();\n      return;", "      return;");
  });
  mutateAndCheck("index.html 迁 <dialog>（撞既有 role/aria/hidden 断言）", (m) => {
    m.html = m.html.replace('<section id="settings" class="modal"', "<dialog id=\"settings\" class=\"modal\"");
  });
  mutateAndCheck("i18n.js 改回直读 navigator.languages", (m) => {
    m.i18n += "\nconst _systemLangs = navigator.languages;\n";
  });
  mutateAndCheck("share-card 分享改回裸 navigator.canShare/navigator.share", (m) => {
    m.shareCard = m.shareCard.replace("canShareFiles([file])", "navigator.canShare?.({ files: [file] }) && navigator.share")
      .replace("await shareFile(file, t(\"shareCard.title\"));", "await navigator.share({ files: [file], title: t(\"shareCard.title\") });");
  });
  mutateAndCheck("actions 会话分享改回裸 navigator.canShare/navigator.share", (m) => {
    m.actions = m.actions.replace("canShareFiles([file])", "navigator.canShare?.({ files: [file] }) && navigator.share")
      .replace("await shareFile(file, t(\"actions.shareTitle\", { title }));", "await navigator.share({ files: [file], title: t(\"actions.shareTitle\", { title }) });");
  });
  mutateAndCheck("actions 删除确认改回 window.confirm", (m) => {
    m.actions = m.actions.replace("const ok = await confirmDialog({", "const ok = window.confirm(");
  });
  mutateAndCheck("actions 重命名改回 window.prompt", (m) => {
    m.actions = m.actions.replace('const name = await promptDialog({ message: t("actions.renamePrompt"), value: row?.name ?? "" });', 'const name = window.prompt(t("actions.renamePrompt"), row?.name ?? "");');
  });
  mutateAndCheck("state.js 改回直写 window.matchMedia 断点", (m) => {
    m.state += "\nconst _wide = () => window.matchMedia(\"(min-width: 900px)\").matches;\n";
  });
  mutateAndCheck("platform-viewport.js 删掉 layoutMode 导出", (m) => {
    m.platformViewport = m.platformViewport.replace("export function layoutMode(", "function layoutMode(");
  });
  mutateAndCheck("run-fold 改回直接构造 ResizeObserver", (m) => {
    m.runFold += "\nconst _ro = new ResizeObserver(() => {});\n";
  });
  mutateAndCheck("platform-sw 删掉 registerServiceWorker 导出", (m) => {
    m.platformSw = m.platformSw.replace("export async function registerServiceWorker(", "async function registerServiceWorker(");
  });

  // 行为阴控：把删掉 fallback 的 clipboard.js 副本放进临时目录真跑（非安全上下文必失败）。
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wff-clipboard-"));
  try {
    const brokenPath = path.join(tmpDir, "clipboard-broken.js");
    fs.writeFileSync(brokenPath, srcNow.clipboard.replace("return legacyCopy(value);", "return false;"));
    const broken = await import(pathToFileURL(brokenPath).href);
    navStub.clipboard = undefined;
    documentStub.execCommand = () => true;
    const brokenOk = await broken.copyText("fallback-needed");
    check(
      "阴控：删掉 execCommand fallback 的 clipboard 副本在非安全上下文必失败",
      brokenOk === false,
      `brokenOk=${brokenOk}`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  navStub.clipboard = undefined;
}

if (failures > 0) {
  console.log(`WEB-FRAMEWORK-ADAPT: FAIL（${failures} 条失败）`);
  process.exit(1);
}
console.log("WEB-FRAMEWORK-ADAPT: OK");
process.exit(0);
