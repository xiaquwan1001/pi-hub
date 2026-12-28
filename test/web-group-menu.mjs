#!/usr/bin/env node
/**
 * web 分组交互（user-todo-20261222-r2 R1，lane web-group-menu）：
 *   - 新建分组弹层只含新建表单（无已有组管理列表）；
 *   - 已有分组气泡：右键 / 长按（>= ROW_MENU_LONG_PRESS_MS=400ms）弹锚定菜单（重命名/添加工作区/删除）；
 *   - 分组排序 = 拖拽标签（pointer 事件，鼠标/触控均可；拖拽结束吞 click）；
 *   - 重命名在气泡内联输入（Enter/失焦提交、Esc 取消、空名不提交；不弹 window.prompt/中心弹窗）；
 *   - 当前组单击只选中（sessions.js 点击委托不再开中心管理弹层）。
 *
 * 两层判据（零浏览器）：
 *   1) 静态接线：index.html 新建弹层结构 / group-dialog.js 菜单与内联重命名接线 / sessions.js 点击语义 /
 *      dialogs.js bindGroupTabMenu 接线 / style.css 内联输入样式 / i18n 键齐（zh/en 占位符一致）。
 *   2) 假 DOM 行为：直接 import 生产 group-dialog.js / drawer.js / state.js 驱动真实 renderDrawer 与
 *      bindGroupTabMenu，模拟 contextmenu / 长按计时 / 菜单项点击 / 内联 Enter/Esc/blur / 拖拽排序 / 删除确认 /
 *      新建弹层打开，断言 DOM 与 localStorage 真实状态。
 *   - 阴控（默认每跑必做，注入坏源码到临时副本后跑同一套判据必须翻红）：
 *     ① 点当前组改回开中心管理弹窗；② 重命名改回 window.prompt；③ 新建弹层又渲染已有组列表。
 *
 * 用法：node test/web-group-menu.mjs [--selftest]（默认已含阴控；--selftest 等价）
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const HERE = path.dirname(SELF);
const HUB = path.resolve(HERE, "..");
const WEB = process.env.PI_HUB_WEB_REPO ? path.resolve(process.env.PI_HUB_WEB_REPO) : path.resolve(HUB, "packages", "web");
const CHILD = process.env.WEB_GROUP_MENU_CHILD === "1";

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
const regionOf = (text, open, close) => {
  const from = text.indexOf(open);
  const to = from >= 0 ? text.indexOf(close, from + open.length) : -1;
  return from >= 0 && to > from ? text.slice(from, to) : "";
};
const placeholders = (text) => [...String(text).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",");

// ---------------------------------------------------------------- 静态判据（可喂变异源码）
function staticChecks(src) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const gd = stripComments(src.groupDialog);
  const sessions = stripComments(src.sessions);
  const dialogs = stripComments(src.dialogs);
  const popup = stripComments(src.anchoredPopup);
  const modal = regionOf(src.html, '<section id="group-manage-modal"', "</section>");

  add(
    "新建分组弹层只含新建表单：index.html 无 #group-manage-list，标题=drawer.groupCreate，表单/目录多选/错误行齐",
    modal.length > 0 &&
      modal.includes('data-i18n="drawer.groupCreate"') &&
      modal.includes('id="group-manage-new"') &&
      modal.includes('id="group-manage-new-name"') &&
      modal.includes('id="group-dir-picker"') &&
      modal.includes('id="group-manage-error"') &&
      !src.html.includes("group-manage-list") &&
      !src.html.includes("drawer.groupManage"),
  );
  add(
    "group-dialog.js：openGroupManageDialog 始终只开新建表单（标题 drawer.groupCreate + openGroupDirPicker），无管理列表渲染",
    /function openGroupManageDialog\(/.test(gd) &&
      /title\.textContent = t\("drawer\.groupCreate"\)/.test(gd) &&
      /  openGroupDirPicker\(\);/.test(gd) &&
      !gd.includes("renderGroupManageList") &&
      !gd.includes("group-manage-list") &&
      !gd.includes("group-manage-row"),
  );
  add(
    "重命名走气泡内联输入：group-dialog.js 无 window.prompt；group-tab-rename-input 自动 focus/select，Enter/失焦提交、Esc 取消",
    !gd.includes("window.prompt") &&
      !gd.includes("dialogs.groupRenamePrompt") &&
      gd.includes('input.className = "group-tab-rename-input"') &&
      gd.includes('input.addEventListener("keydown"') &&
      gd.includes('event.key === "Enter"') &&
      gd.includes('event.key === "Escape"') &&
      gd.includes('input.addEventListener("blur"') &&
      gd.includes("input.focus();") &&
      gd.includes("input.select?.();"),
  );
  add(
    "内联重命名提交走 renameWorkspaceGroup + saveWorkspaceGroups；空名不提交（trim 守卫）",
    gd.includes("saveWorkspaceGroups(renameWorkspaceGroup(state.workspaceGroups, groupId, input.value));") &&
      gd.includes('if (save && String(input.value ?? "").trim())'),
  );
  add(
    "已有分组气泡菜单：contextmenu + 长按走 anchored-popup.js#bindLongPress（ROW_MENU_LONG_PRESS_MS/400ms/10px）；项序固定 重命名/添加工作区…/删除（无上移/下移）",
    gd.includes('host.addEventListener("contextmenu"') &&
      gd.includes('bindLongPress(host, "[data-group-tab]"') &&
      gd.includes('from "./anchored-popup.js"') &&
      popup.includes("export function bindLongPress(") &&
      popup.includes("ROW_MENU_LONG_PRESS_MS") &&
      popup.includes("rowMenuTrigger(") &&
      popup.includes('if (event.pointerType === "mouse") return;') &&
      popup.includes("LONG_PRESS_MOVE_PX") &&
      /act: "rename"[\s\S]{0,80}act: "add-workspaces"[\s\S]{0,80}act: "delete"/.test(gd) &&
      !gd.includes("groupMoveUp") && !gd.includes("groupMoveDown") &&
      !/act: "up"/.test(gd) && !/act: "down"/.test(gd),
  );
  add(
    "锚定菜单 position:fixed（复用 .ctx-menu 样式）+ anchored-popup 外部销毁（Esc/pointerdown/blur/scroll/resize）；搜索态 hidden 不可触发",
    gd.includes('menu.className = "ctx-menu group-tab-menu"') &&
      gd.includes("openAnchoredPopup(menu, tab, {") &&
      gd.includes('place: "below"') &&
      gd.includes("closeAnchoredPopup(tabMenuEl)") &&
      gd.includes('if (host.hidden) return;') &&
      popup.includes('el.style.position = "fixed"') &&
      popup.includes('document.addEventListener("pointerdown", closeOnOutsidePointer, true)') &&
      popup.includes('window.addEventListener("blur", closeOnWindowChange)') &&
      popup.includes('window.addEventListener("scroll", closeOnWindowChange, true)') &&
      popup.includes('window.addEventListener("resize", closeOnWindowChange)') &&
      popup.includes('event?.key === "Escape"'),
  );
  add(
    "分组排序改为拖拽标签：pointerdown/move/up + moveWorkspaceGroupToIndex + saveWorkspaceGroups + renderDrawer（拖拽后吞 click）；删除仍二次确认",
    gd.includes("function bindGroupTabDrag(host)") &&
      gd.includes('host.addEventListener("pointerdown"') &&
      gd.includes('host.addEventListener("pointermove"') &&
      gd.includes('host.addEventListener("pointerup"') &&
      gd.includes("moveWorkspaceGroupToIndex(state.workspaceGroups, current.id, current.dropIndex)") &&
      gd.includes("saveWorkspaceGroups(next);") &&
      gd.includes("renderDrawer();") &&
      gd.includes("suppressTabClick = true;") &&
      gd.includes('host.addEventListener("click", (event) => {') &&
      gd.includes("await confirmDialog({ message: t(\"dialogs.groupDeleteConfirm\", { name: current.name })") &&
      gd.includes("saveWorkspaceGroups(deleteWorkspaceGroup(state.workspaceGroups, id));"),
  );
  add(
    "sessions.js：单击当前自定义组只选中（设 activeWorkspaceGroupTab + renderDrawer），不再开中心管理弹窗；新建按钮只开 createOnly 表单",
    sessions.includes('state.activeWorkspaceGroupTab = resolveGroupTab(state.workspaceGroups, tab.dataset.groupTab ?? "__all__");') &&
      sessions.includes("openGroupManageDialog({ createOnly: true });") &&
      !sessions.includes('if (next !== "__all__" && next === current)') &&
      !sessions.includes("openGroupManageDialog();"),
  );
  add(
    "dialogs.js：接线 bindGroupTabMenu() 且不再绑定已移除的 #group-manage-list",
    dialogs.includes("bindGroupTabMenu();") &&
      dialogs.includes('from "./group-dialog.js"') &&
      !dialogs.includes('group-manage-list'),
  );
  add("style.css：气泡内联输入样式 .group-tab-rename-input", /\.group-tab-rename-input\s*\{/.test(src.css));
  const usedKeys = [...new Set([...gd.matchAll(/\bt\(\s*"([A-Za-z0-9_.]+)"/g)].map((m) => m[1]))];
  const missingZh = usedKeys.filter((k) => typeof src.zh[k] !== "string");
  const missingEn = usedKeys.filter((k) => typeof src.en[k] !== "string");
  const phDiff = usedKeys.filter((k) => typeof src.zh[k] === "string" && typeof src.en[k] === "string" && placeholders(src.zh[k]) !== placeholders(src.en[k]));
  add(
    "i18n：group-dialog.js 引用的 t() 键在 zh/en 两表齐全且占位符一致",
    usedKeys.length >= 5 && missingZh.length === 0 && missingEn.length === 0 && phDiff.length === 0,
    `used=${usedKeys.length} missingZh=${missingZh} missingEn=${missingEn} phDiff=${phDiff}`,
  );
  return results;
}

// ---------------------------------------------------------------- 假 DOM（够驱动 renderDrawer + bindGroupTabMenu）
class FakeEl {
  constructor(tag, doc) {
    this.tagName = String(tag || "div").toUpperCase();
    this._doc = doc;
    this._id = "";
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.style = {};
    this.attributes = {};
    this.listeners = new Map();
    this.hidden = false;
    this.disabled = false;
    this.value = "";
    this._text = "";
    this.title = "";
    this.type = "";
    this.spellcheck = false;
    this._className = "";
    this.focused = false;
    this.selected = false;
    this.classList = {
      contains: (c) => this._classes().includes(c),
      add: (c) => { if (!this._classes().includes(c)) this._className = [...this._classes(), c].join(" "); },
      remove: (c) => { this._className = this._classes().filter((x) => x !== c).join(" "); },
      toggle: (c, on) => { const has = this._classes().includes(c); const want = on === undefined ? !has : Boolean(on); if (want && !has) this.classList.add(c); if (!want && has) this.classList.remove(c); },
    };
  }
  _classes() { return String(this._className || "").split(/\s+/).filter(Boolean); }
  get className() { return this._className; }
  set className(v) { this._className = String(v ?? ""); }
  get id() { return this._id; }
  set id(v) { this._id = String(v ?? ""); if (this._doc && this._id) this._doc._byId.set(this._id, this); }
  set textContent(v) {
    this._text = String(v ?? "");
    for (const c of this.children) if (c && typeof c === "object") c.parentNode = null;
    this.children = [];
  }
  get textContent() {
    const childText = this.children.map((c) => (typeof c === "string" ? c : c?.textContent ?? "")).join("");
    return `${this._text}${childText}`;
  }
  setAttribute(name, val) {
    const value = String(val ?? "");
    if (name === "id") { this.id = value; return; }
    if (name === "class") { this.className = value; return; }
    if (name === "hidden") { this.hidden = true; return; }
    this.attributes[name] = value;
  }
  getAttribute(name) {
    if (name === "id") return this.id;
    if (name === "class") return this.className;
    if (name === "hidden") return this.hidden ? "" : null;
    return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
  }
  removeAttribute(name) { delete this.attributes[name]; }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    this.listeners.set(type, list.filter((f) => f !== fn));
  }
  append(...nodes) {
    for (const raw of nodes) {
      const node = typeof raw === "string" ? { nodeType: 3, textContent: raw, parentNode: this } : raw;
      if (!node) continue;
      if (node.parentNode && Array.isArray(node.parentNode.children)) {
        node.parentNode.children = node.parentNode.children.filter((c) => c !== node);
      }
      node.parentNode = this;
      this.children.push(node);
    }
  }
  before(node) {
    if (!this.parentNode || !node) return;
    const idx = this.parentNode.children.indexOf(this);
    node.parentNode = this.parentNode;
    this.parentNode.children.splice(idx >= 0 ? idx : 0, 0, node);
  }
  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
    this.parentNode = null;
  }
  contains(node) {
    if (node === this) return true;
    for (const c of this.children) if (c && typeof c === "object" && c.contains?.(node)) return true;
    return false;
  }
  matches(sel) {
    const s = String(sel || "").trim();
    if (!s) return false;
    if (s.startsWith(".")) return this._classes().includes(s.slice(1));
    if (s.startsWith("#")) return this.id === s.slice(1);
    const attr = /^\[([A-Za-z0-9-]+)(?:="([^"]*)")?\]$/.exec(s);
    if (attr) {
      const name = attr[1];
      if (name.startsWith("data-")) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        if (!Object.prototype.hasOwnProperty.call(this.dataset, camel)) return false;
        return attr[2] === undefined || String(this.dataset[camel]) === attr[2];
      }
      if (!Object.prototype.hasOwnProperty.call(this.attributes, name)) return false;
      return attr[2] === undefined || this.attributes[name] === attr[2];
    }
    return this.tagName === s.toUpperCase();
  }
  closest(sel) {
    let node = this;
    while (node && typeof node.matches === "function") {
      if (node.matches(sel)) return node;
      node = node.parentNode;
    }
    return null;
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (node) => {
      for (const c of node.children ?? []) {
        if (!c || typeof c !== "object") continue;
        if (c.matches?.(sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  getBoundingClientRect() { return this._rect ?? { left: 12, top: 24, right: 120, bottom: 56, width: 108, height: 32 }; }
  focus() { this.focused = true; }
  select() { this.selected = true; }
  fire(type, event = {}) {
    const ev = { target: this, preventDefault() {}, stopPropagation() {}, ...event };
    if (ev.target === undefined) ev.target = this;
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }
}

function buildFakeDom() {
  const byId = new Map();
  const docListeners = new Map();
  const winListeners = new Map();
  const storageMap = new Map();
  const storage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(k, String(v)); },
    removeItem: (k) => { storageMap.delete(k); },
  };
  const doc = {
    _byId: byId,
    createElement: (tag) => new FakeEl(tag, doc),
    createElementNS: (_ns, tag) => new FakeEl(tag, doc),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text), parentNode: null }),
    getElementById: (id) => byId.get(id) ?? null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(type, fn) {
      const list = docListeners.get(type) ?? [];
      list.push(fn);
      docListeners.set(type, list);
    },
    removeEventListener() {},
    dispatch(type, event = {}) {
      const ev = { preventDefault() {}, stopPropagation() {}, ...event };
      for (const fn of docListeners.get(type) ?? []) fn(ev);
    },
    documentElement: null,
    body: null,
    visibilityState: "visible",
  };
  doc.documentElement = new FakeEl("html", doc);
  doc.body = new FakeEl("body", doc);
  const win = {
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener(type, fn) {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener() {},
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    prompt: (...args) => { win.promptCalls.push(args); return "PROMPTED"; },
    confirm: (...args) => { win.confirmCalls.push(args); return win.confirmResult; },
    promptCalls: [],
    confirmCalls: [],
    confirmResult: false,
    localStorage: storage,
    location: { href: "http://localhost/" },
  };
  return { doc, win, storage, storageMap, byId };
}

// ---------------------------------------------------------------- 假 DOM 行为判据
async function behaviorChecks() {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const fake = buildFakeDom();
  const { doc, win, storage } = fake;
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    Element: globalThis.Element,
  };
  globalThis.window = win;
  globalThis.document = doc;
  globalThis.localStorage = storage;
  globalThis.Element = FakeEl;
  try {
    const make = (id, tag = "div") => { const el = new FakeEl(tag, doc); el.id = id; return el; };
    const sessionList = make("session-list");
    const host = make("workspace-group-tabs");
    const modal = make("group-manage-modal", "section");
    modal.hidden = true;
    const modalTitle = make("group-manage-title", "h2");
    const modalInput = make("group-manage-new-name", "input");
    // 注意：故意不创建 #group-manage-list（index.html 已移除；若实现还渲染管理列表会创建 .group-manage-row）

    const stateUrl = pathToFileURL(path.join(WEB, "state.js")).href;
    const drawerUrl = pathToFileURL(path.join(WEB, "drawer.js")).href;
    const groupDialogUrl = pathToFileURL(path.join(WEB, "group-dialog.js")).href;
    const i18nUrl = pathToFileURL(path.join(WEB, "i18n.js")).href;
    const { state } = await import(stateUrl);
    const drawer = await import(drawerUrl);
    const groupDialog = await import(groupDialogUrl);
    const i18n = await import(i18nUrl);
    const t = (k, p) => i18n.t(k, p);

    state.workspaces = [];
    state.sessions = [];
    state.sessionId = null;
    state.session = null;
    state.search = "";
    state.pinnedWorkspaces = [];
    state.pinnedSessions = [];
    state.collapsedGroups = [];
    state.expandedGroups = new Set();
    state.readAt = {};
    state.workspaceOrder = [];
    state.workspaceLimit = 0;
    state.workspaceTotal = 0;
    state.workspaceTruncated = false;
    state.workspaceGroups = [
      { id: "g1", name: "工作", paths: ["/a"] },
      { id: "g2", name: "生活", paths: ["/b"] },
      { id: "g3", name: "学习", paths: ["/c"] },
    ];
    state.activeWorkspaceGroupTab = "__all__";
    drawer.renderDrawer();
    groupDialog.bindGroupTabMenu();

    const tabs = () => host.children.filter((c) => c && c.dataset && c.dataset.groupTab);
    const tabById = (id) => tabs().find((c) => c.dataset.groupTab === id) ?? null;
    const tabLabels = () => tabs().map((c) => c.textContent);
    const menu = () => doc.body.children.find((c) => c && c.id === "group-tab-menu") ?? null;
    const menuVisible = () => Boolean(menu() && menu().hidden === false);
    const items = () => (menu() ? menu().children.filter((c) => c.tagName === "BUTTON") : []);
    const itemAct = (act) => items().find((b) => b.dataset.groupTabAct === act) ?? null;
    const storedGroups = () => {
      const raw = storage.getItem("pihub.workspaceGroups");
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed?.groups) ? parsed.groups : [];
    };
    const closeMenu = () => { doc.dispatch("keydown", { key: "Escape" }); };
    const openCtx = (tab) => {
      const flag = { prevented: false };
      host.fire("contextmenu", { target: tab, preventDefault() { flag.prevented = true; } });
      return flag.prevented;
    };
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    const createChip = host.children.find((c) => c.classList?.contains("group-tab-create"));
    add("假 DOM 前置：renderDrawer 画出 未分组/工作/生活/学习/＋ 气泡（D2/D6）", tabs().length === 4 && tabs()[0].textContent === "未分组" && tabs()[1].textContent === "工作" && Boolean(createChip) && createChip.textContent === "＋");

    // 1) 右键已有分组气泡 → 锚定菜单 3 项、顺序固定（排序改拖拽，无上移/下移）
    const prevented = openCtx(tabById("g2"));
    const labels = items().map((b) => b.textContent);
    add(
      "右键已有组气泡：preventDefault + 锚定菜单可见，3 项顺序=重命名/添加工作区…/删除",
      prevented && menuVisible() && items().length === 3 &&
        labels.join(",") === [t("drawer.groupRename"), t("drawer.groupAddWorkspaces"), t("drawer.groupDelete")].join(",") &&
        items().map((b) => b.dataset.groupTabAct).join(",") === "rename,add-workspaces,delete",
      `prevented=${prevented} visible=${menuVisible()} labels=${labels.join(",")}`,
    );
    add(
      "菜单不再有上移/下移项（排序只走拖拽标签）",
      itemAct("up") === null && itemAct("down") === null &&
        (openCtx(tabById("g1")), itemAct("up") === null && itemAct("down") === null),
    );
    closeMenu();
    add("Esc 关闭锚定菜单", menu() !== null && menu().hidden === true);

    // 1b) 分组 chip 不再渲染 ⋯（管理入口只走右键 / 长按）
    state.activeWorkspaceGroupTab = "g1";
    drawer.renderDrawer();
    add(
      "选中态自定义组 chip 不渲染 ⋯（管理入口只走右键/长按）",
      !host.children.some((c) => c.classList?.contains("group-tab-more")),
    );
    state.activeWorkspaceGroupTab = "__all__";
    drawer.renderDrawer();

    // 2) 非自定义组/新建按钮/搜索态 hidden 不触发
    closeMenu();
    const preventedAll = openCtx(tabById("__all__"));
    const createBtn = host.children.find((c) => c.classList?.contains("group-tab-create"));
    const preventedCreate = openCtx(createBtn);
    host.hidden = true;
    const preventedHidden = openCtx(tabById("g2"));
    host.hidden = false;
    add("「未分组」/「新建分组」/搜索态隐藏分组条时右键不弹菜单", !preventedAll && !preventedCreate && !preventedHidden && !menuVisible());

    // 3) 长按（>=400ms）触发；短按不触发
    closeMenu();
    host.fire("pointerdown", { target: tabById("g1"), pointerType: "touch", button: 0, clientX: 5, clientY: 5 });
    await wait(150);
    host.fire("pointerup", {});
    await wait(320);
    const shortOpened = menuVisible();
    const clickBlocked = (id, detail = 1) => {
      let blocked = false;
      host.fire("click", { target: tabById(id), detail, stopPropagation() { blocked = true; } });
      return blocked;
    };
    const shortBlocked = clickBlocked("g1");
    host.fire("pointerdown", { target: tabById("g2"), pointerType: "touch", button: 0, clientX: 5, clientY: 5 });
    await wait(440);
    const longOpened = menuVisible();
    const longItems = items().length;
    host.fire("pointerup", {});
    add("短按允许切组，长按菜单只拦截松手后的那次点击", !shortBlocked && clickBlocked("g2") && !clickBlocked("g2"));
    closeMenu();
    add("长按 >=400ms 弹菜单（3 项）；短按不触发", shortOpened === false && longOpened === true && longItems === 3, `short=${shortOpened} long=${longOpened} items=${longItems}`);

    // 4) 拖拽标签排序（鼠标 + 触控）：改序 + 写回 localStorage + 重画 + 清拖拽态
    const setRect = (tab, left, right) => { tab._rect = { left, right, top: 24, bottom: 56, width: right - left, height: 32 }; };
    const dragOne = (fromTab, toX, pointerType = "mouse", pointerId = 7) => {
      const tabsNow = tabs().filter((c) => c.dataset.groupTab !== "__all__");
      tabsNow.forEach((tab, i) => setRect(tab, 12 + i * 50, 50 + i * 50));
      host.fire("pointerdown", { target: fromTab, pointerId, pointerType, button: 0, clientX: (fromTab._rect.left + fromTab._rect.right) / 2, clientY: 30 });
      host.fire("pointermove", { pointerId, pointerType, clientX: toX, clientY: 30 });
      const dragging = fromTab.classList.contains("group-tab-dragging");
      const dropMarked = tabsNow.some((tab) => tab.classList.contains("group-tab-drop-before") || tab.classList.contains("group-tab-drop-after"));
      host.fire("pointerup", { pointerId, pointerType, clientX: toX, clientY: 30 });
      return { dragging, dropMarked };
    };
    const mouseDrag = dragOne(tabById("g1"), 200, "mouse", 7);
    add("拖拽结束不误切组", clickBlocked("g1"));
    const afterMouse = state.workspaceGroups.map((g) => g.id).join(",");
    const storedMouse = storedGroups().map((g) => g.id).join(",");
    const labelsAfterMouse = tabLabels().join(",");
    // 触控指针把现在的末组拖到最前
    const lastId = state.workspaceGroups[state.workspaceGroups.length - 1].id;
    const touchDrag = dragOne(tabById(lastId), 2, "touch", 9);
    add("触摸拖拽未产生 click 时不阻断键盘切组", !clickBlocked("g2", 0));
    const afterTouch = state.workspaceGroups.map((g) => g.id).join(",");
    add(
      "拖拽标签排序（鼠标/触控）：拖动超过阈值才改序 + saveWorkspaceGroups 落盘 + renderDrawer 重画；拖拽态/落点标记可见并清理",
      mouseDrag.dragging && mouseDrag.dropMarked && afterMouse === "g2,g3,g1" &&
        storedMouse === "g2,g3,g1" && labelsAfterMouse === "未分组,生活,学习,工作" &&
        touchDrag.dragging && afterTouch === "g1,g2,g3" &&
        !host.children.some((c) => c.classList?.contains("group-tab-dragging")) &&
        !host.classList.contains("group-tabs-reordering"),
      `mouse=${JSON.stringify(mouseDrag)} after=${afterMouse}/${storedMouse}/${labelsAfterMouse} touch=${JSON.stringify(touchDrag)} afterTouch=${afterTouch}`,
    );

    // 5) 重命名：气泡内联 input，Enter 提交；不调 window.prompt
    openCtx(tabById("g2"));
    menu().fire("click", { target: itemAct("rename") });
    const renameTab = tabById("g2");
    const renameInput = renameTab?.children.find((c) => c.classList?.contains("group-tab-rename-input")) ?? null;
    add(
      "菜单重命名：不弹 window.prompt，气泡内出现内联 input（自动 focus/select，初值=组名）",
      win.promptCalls.length === 0 && menu().hidden === true && Boolean(renameInput) &&
        renameInput.value === "生活" && renameInput.focused === true && renameInput.selected === true,
      `promptCalls=${win.promptCalls.length} input=${Boolean(renameInput)} focused=${renameInput?.focused} selected=${renameInput?.selected}`,
    );
    renameInput.value = "新名字";
    renameInput.fire("keydown", { key: "Enter" });
    add(
      "内联输入 Enter 提交：renameWorkspaceGroup + saveWorkspaceGroups + 气泡标签更新",
      state.workspaceGroups.find((g) => g.id === "g2")?.name === "新名字" &&
        storedGroups().find((g) => g.id === "g2")?.name === "新名字" &&
        tabById("g2")?.textContent === "新名字" &&
        win.promptCalls.length === 0,
      `name=${state.workspaceGroups.find((g) => g.id === "g2")?.name} label=${tabById("g2")?.textContent}`,
    );

    // 6) Esc 取消（不保存）
    openCtx(tabById("g1"));
    menu().fire("click", { target: itemAct("rename") });
    const escInput = tabById("g1").children.find((c) => c.classList?.contains("group-tab-rename-input"));
    escInput.value = "不该保存";
    escInput.fire("keydown", { key: "Escape" });
    add(
      "内联输入 Esc 取消：不改名且气泡恢复原名",
      state.workspaceGroups.find((g) => g.id === "g1")?.name === "工作" && tabById("g1")?.textContent === "工作",
      `name=${state.workspaceGroups.find((g) => g.id === "g1")?.name} label=${tabById("g1")?.textContent}`,
    );

    // 7) 失焦提交；空名不提交
    openCtx(tabById("g1"));
    menu().fire("click", { target: itemAct("rename") });
    const blurInput = tabById("g1").children.find((c) => c.classList?.contains("group-tab-rename-input"));
    blurInput.value = "失焦名";
    blurInput.fire("blur");
    const blurName = state.workspaceGroups.find((g) => g.id === "g1")?.name;
    openCtx(tabById("g1"));
    menu().fire("click", { target: itemAct("rename") });
    const emptyInput = tabById("g1").children.find((c) => c.classList?.contains("group-tab-rename-input"));
    emptyInput.value = "   ";
    emptyInput.fire("blur");
    add(
      "内联输入失焦提交；空名（仅空白）不提交",
      blurName === "失焦名" && state.workspaceGroups.find((g) => g.id === "g1")?.name === "失焦名" && win.promptCalls.length === 0,
      `blurName=${blurName} afterEmpty=${state.workspaceGroups.find((g) => g.id === "g1")?.name}`,
    );

    // 8) 删除仍二次确认：confirmDialog（非 window.confirm）取消保留；确认后删除并落盘重画
    const confirmRoot = () => doc.body.children.find((c) => c && c.id === "confirm-dialog") ?? null;
    const confirmMessage = () => confirmRoot()?.querySelector(".confirm-message")?.textContent ?? "";
    const clickConfirm = async (act) => {
      const root = confirmRoot();
      const btn = root?.querySelector(`[data-confirm-act="${act}"]`) ?? null;
      root?.fire("click", { target: btn });
      await wait(20);
    };
    openCtx(tabById("g3"));
    menu().fire("click", { target: itemAct("delete") });
    await wait(20);
    const dialogShown = Boolean(confirmRoot());
    const confirmArg = confirmMessage();
    const keptBeforeCancel = state.workspaceGroups.some((g) => g.id === "g3");
    await clickConfirm("cancel");
    const keptAfterCancel = state.workspaceGroups.some((g) => g.id === "g3") && confirmRoot() === null;
    openCtx(tabById("g3"));
    menu().fire("click", { target: itemAct("delete") });
    await wait(20);
    await clickConfirm("ok");
    const removedAfterConfirm = !state.workspaceGroups.some((g) => g.id === "g3");
    add(
      "删除二次确认：confirmDialog 取消保留；确认后删除（deleteWorkspaceGroup + saveWorkspaceGroups + renderDrawer），确认文案走 i18n，不调 window.confirm",
      dialogShown && keptBeforeCancel && keptAfterCancel && removedAfterConfirm && win.confirmCalls.length === 0 &&
        confirmArg === t("dialogs.groupDeleteConfirm", { name: "学习" }) &&
        !storedGroups().some((g) => g.id === "g3") && !tabById("g3"),
      `dialog=${dialogShown} kept=${keptAfterCancel} removed=${removedAfterConfirm} confirmCalls=${win.confirmCalls.length} text=${confirmArg}`,
    );

    // 9) 外部 pointerdown 关闭菜单
    openCtx(tabById("g1"));
    const openedBeforeOutside = menuVisible();
    doc.dispatch("pointerdown", { target: doc.body });
    add("点菜单外部（document capture pointerdown）关闭菜单", openedBeforeOutside === true && menuVisible() === false);

    // 10) 新建分组弹层：只含新建表单，无已有组管理列表；默认参数同样不渲染列表
    const hasManageRow = (el) => el.children.some((c) => (c.classList?.contains("group-manage-row")) || hasManageRow(c));
    groupDialog.openGroupManageDialog({ createOnly: true });
    const createOnly = {
      opened: modal.hidden === false,
      title: modalTitle.textContent,
      listAbsent: doc.getElementById("group-manage-list") === null,
      noRows: !hasManageRow(modal),
      inputFocused: modalInput.focused === true && modalInput.value === "",
    };
    groupDialog.closeGroupModals();
    const closed = modal.hidden === true;
    groupDialog.openGroupManageDialog();
    const defaultOpen = {
      opened: modal.hidden === false,
      title: modalTitle.textContent,
      listAbsent: doc.getElementById("group-manage-list") === null,
      noRows: !hasManageRow(modal),
    };
    groupDialog.closeGroupModals();
    add(
      "新建分组弹层只含新建表单：标题=新建分组、无 #group-manage-list/管理行（createOnly 与默认调用都一样）",
      createOnly.opened && createOnly.title === t("drawer.groupCreate") && createOnly.listAbsent && createOnly.noRows && createOnly.inputFocused &&
        defaultOpen.opened && defaultOpen.title === t("drawer.groupCreate") && defaultOpen.listAbsent && defaultOpen.noRows && closed,
      JSON.stringify({ createOnly, defaultOpen, closed }),
    );
  } finally {
    if (prev.window === undefined) delete globalThis.window; else globalThis.window = prev.window;
    if (prev.document === undefined) delete globalThis.document; else globalThis.document = prev.document;
    if (prev.localStorage === undefined) delete globalThis.localStorage; else globalThis.localStorage = prev.localStorage;
    if (prev.Element === undefined) delete globalThis.Element; else globalThis.Element = prev.Element;
  }
  return results;
}

// ---------------------------------------------------------------- 运行静态 + 行为判据
const zh = (await import(pathToFileURL(path.join(WEB, "i18n.zh-CN.js")).href)).ZH_CN;
const en = (await import(pathToFileURL(path.join(WEB, "i18n.en.js")).href)).EN;
const src = {
  html: read("index.html"),
  css: read("style.css"),
  groupDialog: read("group-dialog.js"),
  anchoredPopup: read("anchored-popup.js"),
  sessions: read("sessions.js"),
  dialogs: read("dialogs.js"),
  zh,
  en,
};
for (const r of staticChecks(src)) check(r.name, r.ok, r.detail);
for (const r of await behaviorChecks()) check(r.name, r.ok, r.detail);

if (!CHILD) {
  // ---------- 阴性控制：注入坏源码到临时副本，子进程跑同一套判据必须翻红 ----------
  const tempCopy = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-group-menu-selftest-"));
    fs.cpSync(WEB, dir, {
      recursive: true,
      filter: (p) => !p.includes(`${path.sep}dist`) && !p.includes(`${path.sep}.git`),
    });
    return dir;
  };
  const controls = [
    {
      label: "点当前组改回开中心管理弹窗（旧形状）",
      file: "sessions.js",
      find: '    state.activeWorkspaceGroupTab = resolveGroupTab(state.workspaceGroups, tab.dataset.groupTab ?? "__all__");\n    invalidateInteractionOrder({ workspace: true, sessions: true });\n    renderDrawer();',
      replace: '    const next = resolveGroupTab(state.workspaceGroups, tab.dataset.groupTab ?? "__all__");\n    const current = resolveGroupTab(state.workspaceGroups, state.activeWorkspaceGroupTab);\n    if (next !== "__all__" && next === current) {\n      openGroupManageDialog();\n      return;\n    }\n    state.activeWorkspaceGroupTab = next;\n    invalidateInteractionOrder({ workspace: true, sessions: true });\n    renderDrawer();',
    },
    {
      label: "重命名改回 window.prompt（旧形状）",
      file: "group-dialog.js",
      find: '  if (act === "rename") {\n    startGroupRename(tab, id);\n    return;\n  }',
      replace: '  if (act === "rename") {\n    const next = window.prompt(t("dialogs.groupRenamePrompt"), current.name);\n    if (next !== null) saveWorkspaceGroups(renameWorkspaceGroup(state.workspaceGroups, id, next));\n    return;\n  }',
    },
    {
      label: "新建分组弹层又渲染已有组管理列表（旧形状）",
      file: "group-dialog.js",
      find: '  openGroupDirPicker();\n  openModal("group-manage-modal");',
      replace: '  openGroupDirPicker();\n  for (const g of state.workspaceGroups) {\n    const row = document.createElement("div");\n    row.className = "group-manage-row";\n    row.textContent = g.name;\n    $("group-manage-modal")?.append(row);\n  }\n  openModal("group-manage-modal");',
    },
  ];
  for (const control of controls) {
    const dir = tempCopy();
    try {
      const target = path.join(dir, control.file);
      const text = fs.readFileSync(target, "utf8");
      if (!text.includes(control.find)) {
        check(`阴控：${control.label}`, false, "注入未命中源码（不假绿）");
        continue;
      }
      fs.writeFileSync(target, text.replace(control.find, control.replace));
      const res = spawnSync(process.execPath, [SELF], {
        env: { ...process.env, PI_HUB_WEB_REPO: dir, WEB_GROUP_MENU_CHILD: "1" },
        encoding: "utf8",
      });
      check(`阴控：${control.label} ⇒ 同套判据翻红`, res.status !== 0, `child rc=${res.status}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

if (failures > 0) {
  console.log(`WEB-GROUP-MENU: FAIL（${failures} 条失败）`);
  process.exit(1);
}
console.log("WEB-GROUP-MENU: OK");
process.exit(0);
