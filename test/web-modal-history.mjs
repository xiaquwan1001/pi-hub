#!/usr/bin/env node
/**
 * web 弹层生命周期与返回键语义门（client-audit 20261224 02 R3/R4、03 W1-W4）。
 *
 * 为什么需要：14 个 section.modal 各自写 hidden，焦点管理只覆盖 5 个，Esc 是 dialogs.js 的串行 if 白名单，
 * 浏览器/安卓返回键在 web 端无对应语义（只认 Esc）。本轮统一到 modal-focus.js 单入口：
 *   openModal(id) / closeModal(id) / closeTopModal() / isModalOpen(id) / registerModalCloser(id, closer)；
 *   open 压 history.pushState({modal, modalToken})，popstate 关栈顶（{fromHistory:true}），
 *   UI 关闭时 history.back() 回收条目；Esc（dialogs.js）统一先落 closeTopModal。
 *
 * 判据：
 *   S1 dialogs.js Esc 统一先落 closeTopModal（旧 if 链只作栈外兜底）；
 *   S2 14 个 section.modal id 在 index.html 存在，且全部经 openModal/closeModal/registerModalCloser 接线；
 *   S3 14 个弹层根元素的 hidden 不再由业务模块直接切（只在 modal-focus.js 内）；
 *   S4 modal-focus.js 导出全部契约 + 兼容 modalOpened/modalClosed；
 *   S5 openModal 走 historyPushState（内部 history.pushState）；S6 closeTopModal 经注册 closer 分派；
 *   S7 popstate 监听与 closeTopModal({fromHistory:true})；S8 app.js 登录 hash 清理 replaceState 未破坏；
 *   行为（假 DOM）：Esc 关栈顶 + 还焦点、LIFO 不串、UI 关闭回收历史条目、popstate 关最上层、空栈返回 false。
 *   `--selftest`：静态坏样本（删 openModal 的 pushState / 删 closeTopModal 分派 / 删 Esc 统一落点 / 删一条 id 接线 /
 *   删 popstate 落点）必红 + 行为坏样本（临时副本删 pushState、删 closer 分派）行为判据必红。
 *
 * 用法：node test/web-modal-history.mjs [--selftest]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.resolve(HERE, "..");
const WEB = process.env.PI_HUB_WEB_REPO ? path.resolve(process.env.PI_HUB_WEB_REPO) : path.resolve(HUB, "..", "pi-hub-web");
const SELFTEST = process.argv.includes("--selftest");

const MODAL_IDS = [
  "move-group-modal",
  "group-manage-modal",
  "cwd-picker-modal",
  "first-run",
  "settings",
  "ops-panel",
  "pi-config-panel",
  "boot-list",
  "boot-inbox",
  "usage-stats",
  "share-preview",
  "share-card",
  "session-entries",
  "rewind-picker",
];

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

  // S2 14 个 section.modal id 全部经 modal 单入口接线
  const sourceCode = [...src.all.entries()]
    .filter(([name]) => name !== "modal-focus.js")
    .map(([, code]) => stripComments(code))
    .join("\n");
  const missingInHtml = MODAL_IDS.filter((id) => !src.html.includes(`<section id="${id}" class="modal"`));
  const missingOpen = MODAL_IDS.filter((id) => !sourceCode.includes(`openModal("${id}"`));
  const missingClose = MODAL_IDS.filter((id) => !sourceCode.includes(`closeModal("${id}"`));
  const missingRegister = MODAL_IDS.filter((id) => !sourceCode.includes(`registerModalCloser("${id}"`));
  add(
    "S2 14 个 section.modal id 均在 index.html 且全部接 openModal/closeModal/registerModalCloser",
    MODAL_IDS.length === 14 &&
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
    "S3 14 个弹层根元素 hidden 只在 modal-focus.js 内切换（业务模块无 $(\"id\").hidden =）",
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
el("boot-list").focusables = [bootFirst];
modal.openModal("settings");
const settingsOpened = !el("settings").hidden && documentStub.activeElement === settingsFirst && modal.isModalOpen("settings");
modal.openModal("boot-list");
const bootOpened = !el("boot-list").hidden && documentStub.activeElement === bootFirst && modal.isModalOpen("boot-list");
// 重复 open 幂等（不重复入栈/压历史）
modal.openModal("boot-list");
const idempotent = modal.isModalOpen("settings") && modal.isModalOpen("boot-list") && historyIndex === 2;
await fireEsc();
const afterEscBoot = {
  bootClosed: el("boot-list").hidden === true,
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

// 2) Esc 分派顺序由栈决定（后开先关；旧串行 if 顺序是 boot-list 先于 settings，这里反序开也应按栈）
resetModals();
const a1 = makeButton();
const b1 = makeButton();
el("boot-list").focusables = [a1];
el("settings").focusables = [b1];
documentStub.activeElement = makeButton();
modal.openModal("boot-list");
modal.openModal("settings");
await fireEsc();
const reverseEsc = el("settings").hidden === true && el("boot-list").hidden === false;
await fireEsc();
const reverseEsc2 = el("boot-list").hidden === true;
check(
  "假 DOM：Esc 分派按打开栈 LIFO（先开 boot-list 再开 settings ⇒ Esc 先关 settings）",
  reverseEsc && reverseEsc2,
  `settingsClosed=${reverseEsc} bootThenClosed=${reverseEsc2}`,
);

// 3) 浏览器返回（popstate）关最上层，不主动多退；再返一次关下一层；UI 关闭回收自己的历史条目
resetModals();
const p1 = makeButton();
const p2 = makeButton();
el("settings").focusables = [p1];
el("boot-list").focusables = [p2];
const userOpener = makeButton();
documentStub.activeElement = userOpener;
modal.openModal("settings");
modal.openModal("boot-list");
// 用户按一次返回：history 指针回到 settings 那条，popstate 应关 boot-list
if (historyIndex > 0) historyIndex -= 1;
dispatchWindow("popstate", { state: historyStub.state });
const pop1 = {
  bootClosed: el("boot-list").hidden === true,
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
el("boot-list").focusables = [makeButton()];
el("usage-stats").focusables = [makeButton()];
documentStub.activeElement = makeButton();
modal.openModal("settings");
modal.openModal("usage-stats");
modal.openModal("boot-list");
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
el("boot-list").focusables = [nb1];
el("cwd-picker-modal").focusables = [nc1];
documentStub.activeElement = no1;
modal.openModal("settings");
modal.openModal("boot-list");
modal.openModal("cwd-picker-modal");
const nestedOpened = historyIndex === 3 && modal.isModalOpen("settings") && modal.isModalOpen("boot-list") && modal.isModalOpen("cwd-picker-modal");
await fireEsc();
const nested1 = el("cwd-picker-modal").hidden === true && el("boot-list").hidden === false && documentStub.activeElement === nb1 && historyIndex === 2;
// 非栈顶关闭：只关底层 settings，不应把栈顶 boot-list 带走
modal.closeModal("settings");
const nonTopClosed = el("settings").hidden === true && el("boot-list").hidden === false && modal.isModalOpen("boot-list") === true;
// 再关栈顶 boot-list：历史条目（含被先关的 settings）一并退干净
await fireEsc();
const nestedFinal = el("boot-list").hidden === true && modal.isModalOpen("boot-list") === false && historyIndex === 0 && historyStub.state === null;
check(
  "假 DOM：三层嵌套按 LIFO 关闭；非栈顶 closeModal 不误伤栈顶，随后关闭栈顶把历史指针退到基准",
  nestedOpened && nested1 && nonTopClosed && nestedFinal,
  `nestedOpened=${nestedOpened} nested1=${nested1} nonTop=${nonTopClosed} final=${nestedFinal} index=${historyIndex} state=${JSON.stringify(historyStub.state)}`,
);

// ======================================================================================
// --selftest：静态坏样本必红 + 行为坏样本（临时副本）行为判据必红
// ======================================================================================
if (SELFTEST) {
  const mutateAndCheck = (label, mutate) => {
    const mutated = { ...srcNow, all: new Map(srcNow.all) };
    const before = JSON.stringify([...mutated.all.entries()]);
    mutate(mutated);
    const applied = JSON.stringify([...mutated.all.entries()]) !== before;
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
  mutateAndCheck("删 14 弹层之一（settings）的 openModal 接线", (m) => {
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

  // 行为阴控：临时副本删 openModal 的 pushState ⇒ 打开后历史不入栈
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-modal-history-"));
  try {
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
