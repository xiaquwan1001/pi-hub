#!/usr/bin/env node
/**
 * 网页「开机名单 / 开机指令」面板（boot-GUI hub 侧 R3 + R4 结构化，user-todo-20261222）。
 *
 * R4 口径（对齐 Android RestartConsoleDialog 的「勾选 + 纯文字输入」）：开机名单 = 勾选式项目单元 + @at 文本输入；
 * 别名表 = 别名名文本输入 + 只读路径展示 + 文件夹选择器（`/v1/workspace?path=&list=1`）写回；注释/保留行原样写回。
 *
 * 两层判据（零浏览器；真 DOM 首屏回归由 test/web-render.mjs 跑）：
 *   1) 静态接线：index.html 锚点/弹层结构、panels.js/dialogs.js 接线、boot-panel.js 只走
 *      endpointPath(契约 id)（无 `/v1/...` 字面量）、只在 textContent/value 渲染（无 innerHTML）、
 *      结构化（checkbox 勾选 + 只读路径 + 选择器写回，非 textarea/手写路径）、`validateOnly` 试算与
 *      「校验器不可用不伪造 ok」分支、errors/warnings 带行号、i18n 键齐（zh/en 片段与主表组合后含全部
 *      引用键、占位符一致、无硬编码 CJK）。
 *   2) 假 DOM 行为：直接 import 生产 `boot-panel.js`（state/net/i18n 真模块）驱动 openBootList /
 *      勾选与取消 / @at 输入 / 文件夹选择器 / validateOnly / 保存 / openBootInbox / inbox save，
 *      断言请求路径/方法/体（PUT 只带 content）与渲染文本（errors 行号、校验器不可用文案且不出现
 *      「试算通过」、stale→pending、归档诚实提示、pointers 只读）。
 *   `--selftest`：对源码做变异（改回路径字面量 / 注入 innerHTML / 删 i18n 键 / 删 validateOnly /
 *      不渲染 errors / 项目勾选改回 textarea 或文本输入 / 别名路径改回纯文本输入 / 去掉选择器端点）
 *      ⇒ 静态判据必红。
 *
 * 用法：node test/web-boot-panel.mjs [--selftest]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.resolve(HERE, "..");
const WEB = process.env.PI_HUB_WEB_REPO ? path.resolve(process.env.PI_HUB_WEB_REPO) : path.resolve(HUB, "..", "pi-hub-web");
const SELFTEST = process.argv.includes("--selftest");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const read = (rel) => fs.readFileSync(path.join(WEB, rel), "utf8");
const regionOf = (text, open, close) => {
  const from = text.indexOf(open);
  const to = from >= 0 ? text.indexOf(close, from) : -1;
  return from >= 0 && to > from ? text.slice(from + open.length, to) : "";
};
const stripComments = (text) =>
  String(text)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => line.replace(/\/\/.*$/, ""))
    .join("\n");

function loadSources() {
  return {
    html: read("index.html"),
    boot: read("boot-panel.js"),
    panels: read("panels.js"),
    dialogs: read("dialogs.js"),
    css: read("style.css"),
    zhMain: read("i18n.zh-CN.js"),
    enMain: read("i18n.en.js"),
    zhFrag: read("i18n/boot-gui.zh-CN.js"),
    enFrag: read("i18n/boot-gui.en.js"),
  };
}

const zh = (await import(pathToFileURL(path.join(WEB, "i18n.zh-CN.js")).href)).ZH_CN;
const en = (await import(pathToFileURL(path.join(WEB, "i18n.en.js")).href)).EN;

/** 静态判据（接受任意源码集合，--selftest 用它喂变异样本）。 */
function staticChecks(src) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const bootCode = stripComments(src.boot);

  add(
    "boot-panel.js 走 endpointPath(契约 id)：ops-boot-list / workspaces-boot-inbox / workspace / workspaces（无 /v1 字面量）",
    src.boot.includes('from "./protocol-path.js"') &&
      bootCode.includes('endpointPath("ops-boot-list-get")') &&
      bootCode.includes('endpointPath("ops-boot-list-put")') &&
      bootCode.includes('endpointPath("workspaces-boot-inbox-get")') &&
      bootCode.includes('endpointPath("workspaces-boot-inbox-put")') &&
      bootCode.includes('endpointPath("workspace")') &&
      bootCode.includes('endpointPath("workspaces")') &&
      !/\/v1\//.test(bootCode),
  );
  add(
    "boot-panel.js 渲染只用 textContent/value（无 innerHTML/insertAdjacentHTML/outerHTML）",
    /\.textContent\s*=/.test(bootCode) &&
      /\.value\s*=/.test(bootCode) &&
      !/innerHTML|insertAdjacentHTML|outerHTML/.test(bootCode),
  );

  const settingsRegion = regionOf(src.html, '<section id="settings"', "</section>");
  const bootListSection = regionOf(src.html, '<section id="boot-list"', "</section>");
  const bootInboxSection = regionOf(src.html, '<section id="boot-inbox"', "</section>");
  const menuRegion = regionOf(src.html, '<div id="menu"', "</div>");
  const groupMenuRegion = regionOf(src.html, '<div id="group-menu"', "</div>");
  const aliasRowRegion = regionOf(src.boot, "function renderAliasRows()", "/** 整块按模型重画");

  add(
    "R4 结构化：项目勾选用 checkbox（toggle-unit / orderedUnits / toggleUnit），#boot-list 不再有 textarea 手写名单",
    bootCode.includes('check.type = "checkbox"') &&
      bootCode.includes('dataset.bootAct = "toggle-unit"') &&
      bootCode.includes("function orderedUnits") &&
      bootCode.includes("function toggleUnit") &&
      src.html.includes('id="boot-list-units"') &&
      bootListSection.includes('id="boot-list-at"') &&
      !/<textarea\b/.test(bootListSection) &&
      !bootListSection.includes('id="boot-list-text"') &&
      !bootListSection.includes('id="boot-aliases-text"'),
  );
  add(
    "R4 别名行：别名名 = 唯一文本输入；路径只读展示（span）+ 文件夹选择器写回（/v1/workspace?path=&list=1）",
      aliasRowRegion.includes('dataset.bootAct = "alias-name"') &&
      (aliasRowRegion.match(/document\.createElement\("input"\)/g) ?? []).length === 1 &&
      aliasRowRegion.includes('mk("span", "boot-alias-path"') &&
      !aliasRowRegion.includes('mk("input"') &&
      aliasRowRegion.includes('dataset.bootAct = "alias-pick"') &&
      bootCode.includes('pickerButton("picker-pick"') &&
      bootCode.includes('dataset.bootAct = "picker-enter"') &&
      bootCode.includes('endpointPath("workspace")}?path=${encodeURIComponent(target)}&list=1') &&
      bootListSection.includes('id="boot-aliases-rows"') &&
      bootListSection.includes('id="boot-dir-picker"'),
  );
  add(
    "R4 原注释/原行保留写回：parseListContent / serializeListContent / parseAliasContent / serializeAliasContent",
    ["parseListContent", "serializeListContent", "parseAliasContent", "serializeAliasContent"].every((name) => bootCode.includes(`export function ${name}`)) &&
      bootCode.includes("model.comments.push(trimmed)") &&
      bootCode.includes("model.preserved.push(trimmed)") &&
      bootCode.includes("AT_PREFIX"),
  );
  add(
    "R4 纯文字只留 @at / 别名名：at 文本框（data-boot-act=at）+ 别名名输入同步回模型",
    bootListSection.includes('id="boot-list-at"') &&
      bootListSection.includes('data-boot-act="at"') &&
      bootListSection.includes('data-i18n="bootList.atLabel"') &&
      bootListSection.includes('data-i18n="bootList.unitsLabel"') &&
      bootCode.includes("syncModelsFromDom") &&
      bootCode.includes('row.alias = String(target.value ?? "")') &&
      bootCode.includes("listModel.at = String(atInput.value ?? \"\").trim()"),
  );
  add(
    "R4 动态按钮都在 JS 里搭：index.html #boot-list 只留既有 4 个 button + 1 个 input（A12 入口计数不增长）",
    (bootListSection.match(/<button\b/g) ?? []).length === 4 &&
      (bootListSection.match(/<input\b/g) ?? []).length === 1 &&
      bootCode.includes("function pickerButton") &&
      bootCode.includes('renderActionButton("boot-list-actions", "add-from-folder"') &&
      bootCode.includes('renderActionButton("boot-alias-actions", "add-alias"') &&
      bootCode.includes("btn.dataset.bootAct = act"),
    `buttons=${(bootListSection.match(/<button\b/g) ?? []).length} inputs=${(bootListSection.match(/<input\b/g) ?? []).length}`,
  );

  add(
    "试算只标 validateOnly:true；校验器不可用走 available!==true 分支且不伪造 ok（无 ?? true / ok:true 兜底）",
    bootCode.includes("payload.validateOnly = true") &&
      bootCode.includes("validation?.available !== true") &&
      bootCode.includes("bootList.validateUnavailable") &&
      !/validation\??\.ok\s*\?\?\s*true/.test(bootCode) &&
      !/ok\s*:\s*true/.test(bootCode),
  );
  add(
    "errors/warnings 如实渲染并带行号（bootList.lineN + error/warning 两类行）",
    bootCode.includes("validation.errors") &&
      bootCode.includes("validation.warnings") &&
      bootCode.includes("bootList.lineN") &&
      bootCode.includes("boot-issue-error") &&
      bootCode.includes("boot-issue-warning"),
  );
  add(
    "INBOX 保存/状态/消费诚实口径/pointers 只读：saved/willInject/noInject/consumedHonest + PUT 体只有 {content}",
    bootCode.includes("bootInbox.saved") &&
      bootCode.includes("bootInbox.willInject") &&
      bootCode.includes("bootInbox.noInject") &&
      bootCode.includes("bootInbox.consumedHonest") &&
      bootCode.includes("inboxStateText") &&
      bootCode.includes("body: { content }") &&
      !bootCode.includes("pointersContent"),
  );
  add(
    "GET 失败兜底：listLoaded/inboxLoaded 仅成功 GET 后置 true，未加载时 save/validateOnly 直接拒绝并提示",
    /let listLoaded = false/.test(bootCode) &&
      /let inboxLoaded = false/.test(bootCode) &&
      /listLoaded = true/.test(bootCode) &&
      /inboxLoaded = true/.test(bootCode) &&
      /if \(!listLoaded\)/.test(bootCode) &&
      /if \(!inboxLoaded\)/.test(bootCode) &&
      bootCode.includes("bootList.notLoaded") &&
      bootCode.includes("bootInbox.notLoaded"),
  );
  add(
    "index.html：设置弹层「开机名单」入口 + #boot-list 弹层（@at 输入/勾选区/别名区/选择器/试算/保存/关闭/校验区/只读 sessions）",
    settingsRegion.includes('id="btn-boot-list"') &&
      /<section id="boot-list"[^>]*role="dialog"[^>]*aria-modal="true"[^>]*hidden/.test(src.html) &&
      bootListSection.includes('id="boot-list-at"') &&
      bootListSection.includes('id="boot-list-units"') &&
      bootListSection.includes('id="boot-aliases-rows"') &&
      bootListSection.includes('id="boot-dir-picker"') &&
      bootListSection.includes('id="boot-list-form"') &&
      bootListSection.includes('id="btn-boot-list-reload"') &&
      bootListSection.includes('id="btn-boot-list-validate"') &&
      bootListSection.includes('id="btn-boot-list-close"') &&
      bootListSection.includes('data-i18n="bootList.save"') &&
      bootListSection.includes('id="boot-validation"') &&
      bootListSection.includes('id="boot-sessions-body"'),
  );
  add(
    "index.html：#boot-inbox 弹层（INBOX 文本域/保存/刷新/关闭/消费归档/只读 pointers）+ 会话 ⋯ 与组头 ⋮ 入口",
    /<section id="boot-inbox"[^>]*role="dialog"[^>]*aria-modal="true"[^>]*hidden/.test(src.html) &&
      bootInboxSection.includes('id="boot-inbox-text"') &&
      bootInboxSection.includes('id="boot-inbox-form"') &&
      bootInboxSection.includes('id="btn-boot-inbox-reload"') &&
      bootInboxSection.includes('id="btn-boot-inbox-close"') &&
      bootInboxSection.includes('id="boot-inbox-consumption-body"') &&
      bootInboxSection.includes('id="boot-inbox-pointers"') &&
      menuRegion.includes('id="btn-boot-inbox"') &&
      groupMenuRegion.includes('id="btn-boot-inbox-group"') &&
      groupMenuRegion.includes('data-group-act="boot-inbox"'),
  );
  add(
    "接线：panels.js import+bindBootPanel；dialogs.js openBootInbox（会话菜单关闭锚定 + 组菜单 act 分派）",
    src.panels.includes('from "./boot-panel.js"') &&
      src.panels.includes("bindBootPanel();") &&
      src.dialogs.includes('from "./boot-panel.js"') &&
      /import \{ openBootInbox \} from "\.\/boot-panel\.js"/.test(src.dialogs) &&
      /\$\("btn-boot-inbox"\)\.addEventListener\("click",[\s\S]{0,120}openBootInbox\(\)/.test(src.dialogs) &&
      /act === "boot-inbox"[\s\S]{0,80}openBootInbox\(cwd\)/.test(src.dialogs),
  );
  add(
    "style.css：boot-textarea / boot-pointers / boot-validation / boot-issue + 结构化勾选/别名/选择器样式",
    [
      ".boot-card",
      ".boot-textarea",
      ".boot-input",
      ".boot-validation",
      ".boot-issue-error",
      ".boot-issue-warning",
      ".boot-pointers",
      ".boot-unit-row",
      ".boot-alias-row",
      ".boot-dir-picker",
    ].every((sel) => src.css.includes(sel)),
  );

  // i18n：HTML 新面引用的键（data-i18n 与 data-i18n-attr）+ boot-panel 里引用的键 → 必须在 zh/en 组合表里齐，且无硬编码 CJK
  const htmlKeys = new Set([
    ...[...src.html.matchAll(/data-i18n="((?:bootList|bootInbox)\.[A-Za-z0-9_]+)"/g)].map((m) => m[1]),
    ...[...src.html.matchAll(/data-i18n-attr="([^"]*)"/g)].flatMap((m) =>
      [...m[1].matchAll(/(?:placeholder|aria-label|title|alt):((?:bootList|bootInbox)\.[A-Za-z0-9_]+)/g)].map((x) => x[1]),
    ),
  ]);
  const jsKeys = new Set(
    [
      ...[...src.boot.matchAll(/\bt\(\s*"((?:bootList|bootInbox)\.[A-Za-z0-9_]+)"/g)].map((m) => m[1]),
      ...[...src.boot.matchAll(/\? "((?:bootList|bootInbox)\.[A-Za-z0-9_]+)"\s*:\s*"((?:bootList|bootInbox)\.[A-Za-z0-9_]+)"/g)].flatMap((m) => [m[1], m[2]]),
      ...[...src.boot.matchAll(/"((?:bootList|bootInbox)\.[A-Za-z0-9_]+)"/g)].map((m) => m[1]),
    ],
  );
  const usedKeys = [...new Set([...htmlKeys, ...jsKeys])];
  const missingZh = usedKeys.filter((k) => typeof zh[k] !== "string");
  const missingEn = usedKeys.filter((k) => typeof en[k] !== "string");
  add(
    "i18n：index.html + boot-panel.js 引用的 bootList.*/bootInbox.* 键在 zh-CN 与 en 表都齐全",
    usedKeys.length >= 40 && missingZh.length === 0 && missingEn.length === 0,
    `used=${usedKeys.length} missingZh=${missingZh.join(",")} missingEn=${missingEn.join(",")}`,
  );
  const fragZhKeys = [...src.zhFrag.matchAll(/"([a-zA-Z0-9_.]+)":/g)].map((m) => m[1]);
  const fragEnKeys = [...src.enFrag.matchAll(/"([a-zA-Z0-9_.]+)":/g)].map((m) => m[1]);
  const placeholders = (text) => [...String(text).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",");
  add(
    "i18n 片段 boot-gui.zh-CN.js / boot-gui.en.js 键集与占位符逐键相等",
    fragZhKeys.length === fragEnKeys.length &&
      fragZhKeys.every((k) => fragEnKeys.includes(k)) &&
      fragEnKeys.every((k) => fragZhKeys.includes(k)) &&
      fragZhKeys.every((k) => {
        const z = new RegExp(`"${k.replace(/\./g, "\\.")}": "([^"]*)"`).exec(src.zhFrag)?.[1] ?? "";
        const e = new RegExp(`"${k.replace(/\./g, "\\.")}": "([^"]*)"`).exec(src.enFrag)?.[1] ?? "";
        return placeholders(z) === placeholders(e);
      }),
  );
  add(
    "boot-panel.js 无硬编码 CJK（去掉注释后零中文）",
    !/[\u4e00-\u9fff]/.test(bootCode),
    (/.*[\u4e00-\u9fff].*/.exec(bootCode) ?? [""])[0],
  );
  return results;
}

const srcNow = loadSources();
for (const result of staticChecks(srcNow)) check(result.name, result.ok, result.detail);

// ---------- 假 DOM 行为面：直接驱动生产 boot-panel.js ----------
class FakeEl {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.id = "";
    this.hidden = false;
    this.className = "";
    this.dataset = {};
    this.style = {};
    this.attributes = new Map();
    this.children = [];
    this.listeners = new Map();
    this._text = "";
    this.value = "";
    this.checked = false;
    this.type = "";
    this.title = "";
    this.placeholder = "";
    this.disabled = false;
  }
  set textContent(value) {
    this._text = String(value ?? "");
    this.children = [];
  }
  get textContent() {
    return this._text;
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === "id") this.id = String(value);
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  async fire(type, event = { preventDefault() {} }) {
    for (const fn of this.listeners.get(type) ?? []) await fn(event);
  }
  descendants() {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (child instanceof FakeEl) {
          out.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }
  allText() {
    return [this._text, ...this.children.map((node) => (typeof node === "string" ? node : node.allText ? node.allText() : node.textContent ?? ""))]
      .filter(Boolean)
      .join("\n");
  }
}

const IDS = [
  "boot-list", "boot-list-at", "boot-list-units", "boot-list-preserved", "boot-list-actions",
  "boot-aliases-rows", "boot-aliases-notes", "boot-alias-actions", "boot-dir-picker",
  "boot-list-status", "boot-sessions-body", "boot-validation",
  "boot-list-form", "btn-boot-list", "btn-boot-list-reload", "btn-boot-list-validate", "btn-boot-list-close",
  "boot-inbox", "boot-inbox-path", "boot-inbox-status", "boot-inbox-text", "boot-inbox-consumption-body",
  "boot-inbox-pointers", "boot-inbox-form", "btn-boot-inbox-reload", "btn-boot-inbox-close", "toast",
];
const elements = new Map(IDS.map((id) => [id, new FakeEl("div")]));
elements.get("boot-dir-picker").hidden = true;
globalThis.document = {
  getElementById: (id) => elements.get(id) ?? null,
  createElement: (tag) => new FakeEl(tag),
};
const fetchCalls = [];
let responder = () => ({ status: 500, body: { error: { code: "no_responder", message: "no responder" } } });
globalThis.fetch = async (url, opts = {}) => {
  const call = {
    url: String(url),
    method: opts.method ?? "GET",
    body: opts.body ? JSON.parse(opts.body) : undefined,
    headers: opts.headers ?? {},
  };
  fetchCalls.push(call);
  const out = responder(call);
  const status = out?.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return JSON.stringify(out?.body ?? out ?? {});
    },
  };
};

const i18n = await import(pathToFileURL(path.join(WEB, "i18n.js")).href);
const { state } = await import(pathToFileURL(path.join(WEB, "state.js")).href);
const bootPanel = await import(pathToFileURL(path.join(WEB, "boot-panel.js")).href);
bootPanel.bindBootPanel();
const waitFor = async (predicate, label, timeoutMs = 1500) => {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const bootRoot = () => elements.get("boot-list");
const clickOn = async (target) => bootRoot().fire("click", { target });
const inputOn = async (target) => bootRoot().fire("input", { target });
const nodesIn = (container) => container.descendants();
const unitChecks = () => nodesIn(elements.get("boot-list-units")).filter((el) => el.dataset.bootAct === "toggle-unit");
const unitLabels = () => nodesIn(elements.get("boot-list-units")).filter((el) => el.className === "boot-unit-name").map((el) => el.textContent);
const aliasRows = () => elements.get("boot-aliases-rows").children.filter((child) => child instanceof FakeEl && child.className === "boot-alias-row");
const aliasRowEl = (rowId) => aliasRows().find((row) => row.dataset.row === String(rowId));
const aliasRowOf = (name) => aliasRows().find((row) => nodesIn(row).some((el) => el.dataset.bootAct === "alias-name" && el.value === name));
const pickerNodes = () => nodesIn(elements.get("boot-dir-picker"));
const pickerPath = () => pickerNodes().find((el) => el.className === "boot-dir-path")?.textContent ?? "";
const pickerButtonOf = (act, match = () => true) => pickerNodes().find((el) => el.dataset.bootAct === act && match(el));
const unitCheckOf = (label) => {
  const box = elements.get("boot-list-units");
  for (const row of box.children) {
    if (!(row instanceof FakeEl)) continue;
    const name = nodesIn(row).find((el) => el.className === "boot-unit-name")?.textContent ?? "";
    if (name !== label) continue;
    return nodesIn(row).find((el) => el.dataset.bootAct === "toggle-unit");
  }
  return null;
};

const FILES_FIXTURE = {
  list: {
    path: "/cfg/boot-list.txt",
    exists: true,
    content: "# daily list\n@at 2026-12-20T09:00\nplugin pi-hub\nlegacy-missing\n",
    bytes: 60,
    mtime: "2026-12-22T00:00:00.000Z",
    tooLarge: false,
    readError: null,
  },
  aliases: {
    path: "/cfg/boot-aliases.tsv",
    exists: true,
    content: "# alias table\nplugin\t/tmp/p\npi-hub\t/tmp/ph\n",
    bytes: 43,
    mtime: "2026-12-22T00:00:00.000Z",
    tooLarge: false,
    readError: null,
  },
  sessions: { path: "/cfg/boot-sessions.json", exists: true, content: "{\"version\":1}", bytes: 13, mtime: "2026-12-22T00:00:00.000Z", readOnly: true, tooLarge: false, readError: null },
};
const DIR_FS = {
  "/tmp/p": {
    exists: true,
    isDir: true,
    path: "/tmp/p",
    home: "/home/tester",
    entries: [{ name: "sub", isDir: true }, { name: ".hidden", isDir: true }, { name: "notes.txt", isDir: false }],
  },
  "/tmp/p/sub": { exists: true, isDir: true, path: "/tmp/p/sub", home: "/home/tester", entries: [{ name: "deep", isDir: true }] },
  "/home/tester": { exists: true, isDir: true, path: "/home/tester", home: "/home/tester", entries: [] },
};
const WORKSPACES_FIXTURE = {
  workspaces: [
    { path: "/tmp/p", name: "p", sessions: 1, live: 0, lastUsedAt: null, inactive: false },
    { path: "/tmp/ws-other", name: "other", sessions: 2, live: 1, lastUsedAt: null, inactive: false },
  ],
  total: 2,
  truncated: false,
};
const WS_FIXTURE = "/tmp/ws-boot-fixture";
const INBOX_GET = {
  ok: true,
  cwd: WS_FIXTURE,
  bootDir: `${WS_FIXTURE}/.pi/boot`,
  inbox: {
    path: `${WS_FIXTURE}/.pi/boot/INBOX.md`,
    exists: true,
    content: "# old inbox\n",
    bytes: 12,
    mtime: "2026-12-20T13:30:42.255Z",
    mtimeMs: 1_766_223_042_255,
    state: "stale",
    stale: true,
    ageMs: 48 * 3_600_000,
    willInject: false,
    reason: null,
    tooLarge: false,
    readError: null,
  },
  pointers: {
    path: `${WS_FIXTURE}/.pi/boot/pointers`,
    exists: true,
    content: "# pointers\nREADME.md:5\n",
    bytes: 22,
    mtime: "2026-12-18T12:07:00.000Z",
    readOnly: true,
    tooLarge: false,
    readError: null,
  },
  consumption: {
    mapped: true,
    dir: "/auto/boot-consumed/tmp_ws-boot-fixture-12345678",
    archiveCount: 2,
    latestArchive: "2026-12-20T01-00-46-321Z-INBOX.md",
    latestConsumedAt: "2026-12-20T01:00:46.321Z",
    reason: null,
  },
};

const validationWith = (over = {}) => ({
  available: true,
  ok: false,
  errors: [],
  warnings: [],
  sessions: [],
  exitCode: 2,
  error: null,
  ...over,
});
let bootGetDenied = false;
let inboxGetDenied = false;
let inboxPutSeen = null;
let validateResponse = {
  status: 200,
  body: { ok: true, saved: false, changed: false, backups: [], validation: validationWith({ errors: [{ file: "/cfg/boot-list.txt", line: 4, message: "未知别名 legacy-missing", alias: "legacy-missing" }] }) },
};
let saveValidation = validationWith({ errors: [{ file: "/cfg/boot-list.txt", line: 7, message: "未知别名 bad-alias" }] });

responder = (call) => {
  const url = call.url;
  if (url === "/v1/ops/boot-list" && call.method === "GET") {
    if (bootGetDenied) return { status: 403, body: { error: { code: "operator_required", message: "denied" } } };
    return {
      status: 200,
      body: {
        ok: true,
        dir: "/cfg",
        files: FILES_FIXTURE,
        validation: validationWith({
          errors: [{ file: "/cfg/boot-list.txt", line: 4, message: "未知别名 legacy-missing", alias: "legacy-missing" }],
          warnings: [{ file: "/cfg/boot-list.txt", line: 3, message: "重复项目 plugin 已忽略" }],
        }),
      },
    };
  }
  if (url === "/v1/ops/boot-list" && call.method === "PUT") {
    if (call.body?.validateOnly === true) return validateResponse;
    return {
      status: 200,
      body: {
        ok: true,
        saved: true,
        changed: true,
        backups: ["/cfg/boot-list.txt.bak-20261222-101500"],
        files: {
          list: { ...FILES_FIXTURE.list, content: call.body.listContent },
          aliases: { ...FILES_FIXTURE.aliases, content: call.body.aliasesContent },
          sessions: FILES_FIXTURE.sessions,
        },
        validation: saveValidation,
      },
    };
  }
  if (url.startsWith("/v1/workspace?path=") && call.method === "GET") {
    const parsed = new URL(url, "http://x");
    const dir = parsed.searchParams.get("path") ?? "";
    const payload = DIR_FS[dir];
    return { status: 200, body: payload ?? { exists: false, isDir: false, path: dir, hidden: [] } };
  }
  if (url.startsWith("/v1/workspaces?") && call.method === "GET") {
    return { status: 200, body: WORKSPACES_FIXTURE };
  }
  if (url === `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS_FIXTURE)}` && call.method === "GET") {
    if (inboxGetDenied) return { status: 403, body: { error: { code: "operator_required", message: "denied" } } };
    return { status: 200, body: INBOX_GET };
  }
  if (url === `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS_FIXTURE)}` && call.method === "PUT") {
    inboxPutSeen = call;
    return {
      status: 200,
      body: {
        ...INBOX_GET,
        saved: true,
        changed: true,
        backup: `${WS_FIXTURE}/.pi/boot/INBOX.md.bak-20261222-101600`,
        inbox: { ...INBOX_GET.inbox, content: call.body.content, state: "pending", stale: false, willInject: true, ageMs: 1000, mtime: "2026-12-22T02:16:00.000Z" },
      },
    };
  }
  return { status: 500, body: { error: { code: "unexpected", message: url } } };
};

// 1) 打开开机名单：结构化渲染（@at 框 / 勾选单元 / 别名行只读路径 / 原注释保留）+ errors/warnings 带行号
elements.get("btn-boot-list").fire("click").catch(() => {});
await waitFor(() => elements.get("boot-list-at").value === "2026-12-20T09:00", "boot-list GET render");
check(
  "假 DOM：点设置入口 → GET /v1/ops/boot-list（endpointPath 生成路径），#boot-list 弹层显示",
  fetchCalls.some((c) => c.url === "/v1/ops/boot-list" && c.method === "GET") && elements.get("boot-list").hidden === false,
);
check(
  "R4 正控：@at 时间进文本框（唯一时间输入），不是整块名单文本域",
  elements.get("boot-list-at").value === "2026-12-20T09:00" && !elements.has("boot-list-text") && !elements.has("boot-aliases-text"),
  elements.get("boot-list-at").value,
);
const checks0 = unitChecks();
check(
  "R4 正控：项目勾选区 = checkbox（别名表两项 + 原名单未登记项），勾选态来自原名单，勾选顺序 = 名单顺序",
  checks0.length === 3 &&
    checks0.every((el) => el.tagName === "INPUT" && el.type === "checkbox" && el.checked === true) &&
    unitLabels().join(",") === "plugin,pi-hub,legacy-missing" &&
    nodesIn(elements.get("boot-list-units")).some((el) => el.className === "boot-unit-unknown" && el.textContent === i18n.t("bootList.unitUnknown")),
  `checks=${checks0.length} labels=${unitLabels().join(",")}`,
);
const rows0 = aliasRows();
const pluginRow = aliasRowOf("plugin");
const pluginRowId = pluginRow?.dataset.row;
const pluginInputs = pluginRow ? nodesIn(pluginRow).filter((el) => el.tagName === "INPUT") : [];
const pluginPathEl = pluginRow ? nodesIn(pluginRow).find((el) => el.className === "boot-alias-path") : null;
check(
  "R4 正控：别名行 = 别名名文本输入 + 路径只读展示（span，无手写路径 input）+ 选择/删除按钮",
  rows0.length === 2 &&
    Boolean(pluginRow) &&
    pluginInputs.length === 1 &&
    pluginInputs[0].dataset.bootAct === "alias-name" &&
    pluginInputs[0].value === "plugin" &&
    Boolean(pluginPathEl) &&
    pluginPathEl.tagName === "SPAN" &&
    pluginPathEl.textContent === "/tmp/p" &&
    nodesIn(pluginRow).some((el) => el.tagName === "BUTTON" && el.dataset.bootAct === "alias-pick") &&
    nodesIn(pluginRow).some((el) => el.tagName === "BUTTON" && el.dataset.bootAct === "alias-remove") &&
    !pluginInputs.some((el) => el.value === "/tmp/p"),
  `rows=${rows0.length} pluginInputs=${pluginInputs.map((el) => `${el.dataset.bootAct}:${el.value}`).join("|")}`,
);
const validationText = elements.get("boot-validation").allText();
check(
  "假 DOM：校验 errors 带行号与原样 message，warnings 同行渲染（不隐藏错误）",
  validationText.includes(i18n.t("bootList.lineN", { line: 4 })) &&
    validationText.includes("未知别名 legacy-missing") &&
    validationText.includes(i18n.t("bootList.lineN", { line: 3 })) &&
    validationText.includes("重复项目 plugin 已忽略") &&
    validationText.includes(i18n.t("bootList.validateFailed")),
  validationText.replace(/\n/g, " | "),
);
check(
  "假 DOM：只读 sessions 渲染原文 + 只读说明",
  elements.get("boot-sessions-body").allText().includes("{\"version\":1}") &&
    elements.get("boot-sessions-body").allText().includes(i18n.t("bootList.sessionsReadOnly")),
);

// 2) 目录选择器：点别名行「选择文件夹」→ /v1/workspace?path=&list=1 逐级浏览 → 选中的路径写回别名行（不进文本输入框）
const beforePicker = fetchCalls.length;
await clickOn(nodesIn(pluginRow).find((el) => el.tagName === "BUTTON" && el.dataset.bootAct === "alias-pick"));
await waitFor(() => pickerNodes().some((el) => el.dataset.bootAct === "picker-enter" && el.dataset.name === "sub"), "dir picker lists /tmp/p");
check(
  "R4 正控：文件夹选择器走 GET /v1/workspace?path=/tmp/p&list=1，只列子目录（隐藏 . 开头与非目录）",
  fetchCalls.slice(beforePicker).some((c) => c.url === `/v1/workspace?path=${encodeURIComponent("/tmp/p")}&list=1` && c.method === "GET") &&
    elements.get("boot-dir-picker").hidden === false &&
    pickerPath() === "/tmp/p" &&
    pickerNodes().filter((el) => el.dataset.bootAct === "picker-enter").map((el) => el.dataset.name).join(",") === "sub" &&
    pickerNodes().some((el) => el.dataset.bootAct === "picker-pick" && el.dataset.path === "/tmp/p/sub") &&
    pickerNodes().some((el) => el.className === "boot-dir-workspace-path" && el.textContent === "/tmp/ws-other"),
  `path=${pickerPath()} entries=${pickerNodes().filter((el) => el.dataset.bootAct === "picker-enter").map((el) => el.dataset.name).join(",")}`,
);
const beforeEnter = fetchCalls.length;
await clickOn(pickerButtonOf("picker-enter", (el) => el.dataset.name === "sub"));
await waitFor(() => pickerPath() === "/tmp/p/sub", "dir picker enters /tmp/p/sub");
check(
  "R4 正控：点目录名进入下一级（GET /v1/workspace?path=/tmp/p/sub&list=1）",
  fetchCalls.slice(beforeEnter).some((c) => c.url === `/v1/workspace?path=${encodeURIComponent("/tmp/p/sub")}&list=1`) &&
    pickerNodes().some((el) => el.dataset.bootAct === "picker-enter" && el.dataset.name === "deep"),
  pickerPath(),
);
await clickOn(pickerButtonOf("picker-pick", (el) => el.dataset.path === undefined));
check(
  "R4 正控：选中的路径写回别名行（只读 span 更新，别名行仍只有 1 个 input，选择器收起）",
  elements.get("boot-dir-picker").hidden === true &&
    aliasRowEl(pluginRowId) !== undefined &&
    nodesIn(aliasRowEl(pluginRowId)).find((el) => el.className === "boot-alias-path")?.textContent === "/tmp/p/sub" &&
    nodesIn(aliasRowEl(pluginRowId)).filter((el) => el.tagName === "INPUT").length === 1,
  nodesIn(aliasRowEl(pluginRowId)).find((el) => el.className === "boot-alias-path")?.textContent,
);

// 3) 取消/重新勾选：勾选顺序即名单顺序；@at 文本框 → 试算 PUT 带 validateOnly:true 且 listContent 按结构生成
const beforeUncheck = fetchCalls.length;
await clickOn(unitCheckOf("pi-hub"));
check(
  "R4 正控：取消勾选 pi-hub ⇒ 勾选态变 false 并排到未勾选区（勾选中的在前，仍可见可重勾）",
  unitLabels().join(",") === "plugin,legacy-missing,pi-hub" &&
    unitChecks().map((el) => el.checked).join(",") === "true,true,false",
  `labels=${unitLabels().join(",")} checked=${unitChecks().map((el) => el.checked).join(",")}`,
);
elements.get("boot-list-at").value = "2026-12-23T08:30";
await inputOn(elements.get("boot-list-at"));
await elements.get("btn-boot-list-validate").fire("click");
await waitFor(() => fetchCalls.length > beforeUncheck, "validateOnly PUT");
const validateCall = fetchCalls[fetchCalls.length - 1];
check(
  "R4 正控：试算 = PUT /v1/ops/boot-list 带 validateOnly:true；listContent 勾选顺序 + @at 正确生成，原注释保留",
  validateCall.method === "PUT" &&
    validateCall.body?.validateOnly === true &&
    validateCall.body?.listContent === "# daily list\n@at 2026-12-23T08:30\nplugin\nlegacy-missing\n" &&
    validateCall.body?.aliasesContent === "# alias table\nplugin\t/tmp/p/sub\npi-hub\t/tmp/ph\n",
  JSON.stringify(validateCall.body),
);
await clickOn(unitCheckOf("pi-hub"));
check(
  "R4 正控：重新勾选 pi-hub 排到名单末尾（勾选顺序即名单顺序）",
  unitLabels().join(",") === "plugin,legacy-missing,pi-hub" && unitChecks().every((el) => el.checked === true),
  `labels=${unitLabels().join(",")} checked=${unitChecks().map((el) => el.checked).join(",")}`,
);

// 4) 试算：校验器不可用如实显示，不伪造 ok
validateResponse = {
  status: 200,
  body: {
    ok: true,
    saved: false,
    changed: false,
    backups: [],
    validation: {
      available: false,
      ok: null,
      errors: [],
      warnings: [],
      sessions: [],
      exitCode: null,
      validator: { command: "taskboard", argv: ["boot", "--validate"], timedOut: false },
      error: { code: "boot_validator_unavailable", message: "validator missing" },
    },
  },
};
const beforeUnavailable = fetchCalls.length;
await elements.get("btn-boot-list-validate").fire("click");
await waitFor(() => fetchCalls.length > beforeUnavailable, "validate invalid PUT");
await waitFor(() => elements.get("boot-validation").allText().includes("validator missing"), "validate unavailable render");
const unavailableText = elements.get("boot-validation").allText();
check(
  "假 DOM：校验器不可用显示「校验器不可用」原文，且绝不出现「试算通过」（不伪造 ok）",
  unavailableText.includes(i18n.t("bootList.validateUnavailable", { message: "validator missing" })) &&
    !unavailableText.includes(i18n.t("bootList.validateOk")) &&
    !unavailableText.includes(i18n.t("bootList.validateViaSaveOk")),
  unavailableText.replace(/\n/g, " | "),
);
validateResponse = {
  status: 200,
  body: { ok: true, saved: false, changed: false, backups: [], validation: validationWith({ errors: [{ file: "/cfg/boot-list.txt", line: 4, message: "未知别名 legacy-missing", alias: "legacy-missing" }] }) },
};

// 5) 从文件夹添加项目：新增别名行 + 已知工作区快捷选择 + 命名 + 勾选 → 保存 listContent/aliasesContent + 备份提示 + errors 行号
const beforeAdd = aliasRows().length;
await clickOn(nodesIn(elements.get("boot-list-actions")).find((el) => el.dataset.bootAct === "add-from-folder"));
await waitFor(() => pickerNodes().some((el) => el.dataset.bootAct === "picker-pick" && el.dataset.path === "/tmp/ws-other"), "dir picker known workspaces");
await waitFor(() => pickerPath() === "/home/tester", "dir picker starts at home");
check(
  "R4 正控：从文件夹添加项目 = 新别名行 + 选择器打开（已知工作区来自 GET /v1/workspaces 快捷可选）",
  aliasRows().length === beforeAdd + 1 && elements.get("boot-dir-picker").hidden === false && fetchCalls.some((c) => c.url.startsWith("/v1/workspaces?")),
);
await clickOn(pickerButtonOf("picker-pick", (el) => el.dataset.path === "/tmp/ws-other"));
const newRow = aliasRows()[aliasRows().length - 1];
const newRowId = newRow?.dataset.row;
const newNameInput = nodesIn(newRow).find((el) => el.dataset.bootAct === "alias-name");
newNameInput.value = "newone";
await inputOn(newNameInput);
check(
  "R4 正控：点已知工作区即写回新别名行路径；命名后勾选区出现新单元（未勾选）",
  elements.get("boot-dir-picker").hidden === true &&
    nodesIn(aliasRowEl(newRowId)).find((el) => el.className === "boot-alias-path")?.textContent === "/tmp/ws-other" &&
    unitLabels().includes("newone") &&
    unitCheckOf("newone")?.checked === false,
  `labels=${unitLabels().join(",")}`,
);
await clickOn(unitCheckOf("newone"));
const beforeSave = fetchCalls.length;
await elements.get("boot-list-form").fire("submit", { preventDefault() {} });
await waitFor(() => fetchCalls.length > beforeSave, "save PUT");
await waitFor(() => elements.get("boot-list-status").allText().includes("boot-list.txt.bak-20261222-101500"), "save status");
const saveCall = fetchCalls[fetchCalls.length - 1];
check(
  "R4 正控：保存 = PUT /v1/ops/boot-list（无 validateOnly）；新勾选别名写进名单、路径写进别名表（tab 分隔）",
  saveCall.method === "PUT" &&
    saveCall.body?.validateOnly === undefined &&
    saveCall.body?.listContent === "# daily list\n@at 2026-12-23T08:30\nplugin\nlegacy-missing pi-hub newone\n" &&
    saveCall.body?.aliasesContent === "# alias table\nplugin\t/tmp/p/sub\npi-hub\t/tmp/ph\nnewone\t/tmp/ws-other\n",
  JSON.stringify(saveCall.body),
);
check(
  "假 DOM：保存成功提示备份路径 + 已保存后的校验错误仍显示（errors 不阻止保存，只提示）",
  elements.get("boot-list-status").textContent.includes(i18n.t("bootList.saved", { backup: "/cfg/boot-list.txt.bak-20261222-101500" })) &&
    elements.get("boot-validation").allText().includes(i18n.t("bootList.lineN", { line: 7 })) &&
    elements.get("boot-validation").allText().includes("未知别名 bad-alias") &&
    elements.get("boot-validation").allText().includes(i18n.t("bootList.validateViaSaveFailed")),
  elements.get("boot-validation").allText().replace(/\n/g, " | "),
);

// 6) 开机指令：会话 cwd → GET 渲染 stale/willInject:false/归档/pointers 只读；PUT 只带 {content} → pending
state.sessionId = "sess-boot-gui";
state.session = { id: "sess-boot-gui", cwd: WS_FIXTURE };
const beforeInboxGet = fetchCalls.length;
bootPanel.openBootInbox();
await waitFor(() => fetchCalls.length > beforeInboxGet && elements.get("boot-inbox-text").value === "# old inbox\n", "boot-inbox GET render");
check(
  "假 DOM：openBootInbox 用当前会话 cwd 调 GET boot-inbox（query 编码），弹层显示且路径/文本填入",
  fetchCalls[fetchCalls.length - 1].url === `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS_FIXTURE)}` &&
    elements.get("boot-inbox").hidden === false &&
    elements.get("boot-inbox-path").textContent === WS_FIXTURE &&
    elements.get("boot-inbox-text").value === "# old inbox\n",
);
const inboxStatus = elements.get("boot-inbox-status").textContent;
check(
  "假 DOM：stale 状态如实显示（stateStale + noInject + mtime/age），不谎称会注入",
  inboxStatus.includes(i18n.t("bootInbox.stateLabel")) &&
    inboxStatus.includes(i18n.t("bootInbox.stateStale")) &&
    inboxStatus.includes(i18n.t("bootInbox.noInject")) &&
    !inboxStatus.includes(i18n.t("bootInbox.willInject")),
  inboxStatus,
);
check(
  "假 DOM：consume 归档按诚实口径显示（archiveCount/latest + 不区分已注入/超龄归档说明）",
  elements.get("boot-inbox-consumption-body").allText().includes(i18n.t("bootInbox.consumedCount", { count: 2, latest: "2026-12-20T01:00:46.321Z" })) &&
    elements.get("boot-inbox-consumption-body").allText().includes(i18n.t("bootInbox.consumedHonest")),
  elements.get("boot-inbox-consumption-body").allText().replace(/\n/g, " | "),
);
check("假 DOM：pointers 只读原文渲染（textContent）", elements.get("boot-inbox-pointers").textContent === "# pointers\nREADME.md:5\n");
elements.get("boot-inbox-text").value = "# new inbox\nbody\n";
const beforeInboxPut = fetchCalls.length;
await elements.get("boot-inbox-form").fire("submit", { preventDefault() {} });
await waitFor(() => fetchCalls.length > beforeInboxPut, "boot-inbox PUT");
await waitFor(() => elements.get("boot-inbox-status").textContent.includes(i18n.t("bootInbox.saved", { mtime: "2026-12-22T02:16:00.000Z", state: i18n.t("bootInbox.statePending") })), "boot-inbox saved status");
check(
  "假 DOM：INBOX 保存 PUT 只带 {content}（无 cwd/pointers 写入字段），保存后显示 pending/willInject",
  inboxPutSeen?.method === "PUT" &&
    JSON.stringify(inboxPutSeen?.body) === JSON.stringify({ content: "# new inbox\nbody\n" }) &&
    elements.get("boot-inbox-status").textContent.includes(i18n.t("bootInbox.statePending")),
  JSON.stringify(inboxPutSeen?.body),
);

// 7) 无当前会话 cwd：提示且不打开弹层
state.sessionId = null;
state.session = null;
state.sessions = [];
elements.get("boot-inbox").hidden = true;
bootPanel.openBootInbox();
check(
  "假 DOM：无会话 cwd 时 openBootInbox 只提示不打开弹层",
  elements.get("boot-inbox").hidden === true && elements.get("toast").textContent === i18n.t("bootInbox.workspaceMissing"),
  elements.get("toast").textContent,
);

// 8) GET 失败后保存/试算必须被拒（不调 PUT，提示重试）——防止把空模型盖进真实配置文件
bootGetDenied = true;
const beforeListFailReload = fetchCalls.length;
elements.get("btn-boot-list-reload").fire("click").catch(() => {});
await waitFor(() => fetchCalls.length > beforeListFailReload, "boot-list failed reload GET");
await waitFor(() => !elements.get("boot-list-status").textContent.includes(i18n.t("bootList.loading")), "boot-list failed reload status");
check(
  "假 DOM：开机名单 GET 失败 → 状态显示读取失败",
  elements.get("boot-list-status").textContent.includes(i18n.t("bootList.readError", { message: i18n.tError({ code: "operator_required", message: "denied" }) })),
  elements.get("boot-list-status").textContent,
);
const beforeListFailSubmit = fetchCalls.length;
await elements.get("boot-list-form").fire("submit", { preventDefault() {} });
await elements.get("btn-boot-list-validate").fire("click");
check(
  "假 DOM：GET 失败后保存与试算均被拒：不发 PUT、状态/提示要求先重新读取",
  fetchCalls.length === beforeListFailSubmit &&
    !fetchCalls.slice(beforeListFailSubmit).some((c) => c.method === "PUT") &&
    elements.get("boot-list-status").textContent === i18n.t("bootList.notLoaded"),
  `newCalls=${fetchCalls.length - beforeListFailSubmit} status=${elements.get("boot-list-status").textContent}`,
);
bootGetDenied = false;

// 9) INBOX GET 失败后保存同样不得 PUT（openBootInbox 先清空 textarea 更不能写空内容）
state.sessionId = "sess-boot-gui";
state.session = { id: "sess-boot-gui", cwd: WS_FIXTURE };
inboxGetDenied = true;
const beforeInboxFailGet = fetchCalls.length;
bootPanel.openBootInbox();
await waitFor(() => fetchCalls.length > beforeInboxFailGet, "boot-inbox failed GET");
await waitFor(() => !elements.get("boot-inbox-status").textContent.includes(i18n.t("bootInbox.loading")), "boot-inbox failed GET status");
check(
  "假 DOM：INBOX GET 失败 → 状态显示读取失败且 textarea 保持空",
  elements.get("boot-inbox-status").textContent.includes(i18n.t("bootInbox.loadFailed", { message: i18n.tError({ code: "operator_required", message: "denied" }) })) &&
    elements.get("boot-inbox-text").value === "",
  elements.get("boot-inbox-status").textContent,
);
const beforeInboxFailSubmit = fetchCalls.length;
await elements.get("boot-inbox-form").fire("submit", { preventDefault() {} });
check(
  "假 DOM：INBOX GET 失败后保存被拒：不发 PUT、状态/提示要求先刷新",
  fetchCalls.length === beforeInboxFailSubmit &&
    !fetchCalls.slice(beforeInboxFailSubmit).some((c) => c.method === "PUT") &&
    elements.get("boot-inbox-status").textContent === i18n.t("bootInbox.notLoaded"),
  `newCalls=${fetchCalls.length - beforeInboxFailSubmit} status=${elements.get("boot-inbox-status").textContent}`,
);

// ---------- --selftest：静态判据对变异源码必红 ----------
if (SELFTEST) {
  const mutateAndCheck = (label, mutate) => {
    const mutated = { ...srcNow };
    const before = JSON.stringify(mutated);
    mutate(mutated);
    const applied = JSON.stringify(mutated) !== before;
    const results = staticChecks(mutated);
    const failed = results.filter((r) => !r.ok).map((r) => r.name);
    check(`阴控：${label} ⇒ 静态判据必红`, applied && failed.length > 0, applied ? `failed=${failed[0] ?? "none"}` : "变异未命中");
  };
  mutateAndCheck("boot-panel 改回 /v1 路径字面量（绕过 endpointPath）", (m) => {
    m.boot = m.boot.replace('endpointPath("ops-boot-list-put")', '"/v1/ops/boot-list"');
  });
  mutateAndCheck("boot-panel 注入 innerHTML 渲染", (m) => {
    m.boot += '\nfunction leak(el) { el.innerHTML = "x"; }\n';
  });
  mutateAndCheck("i18n 片段删掉一个键（bootList.title）", (m) => {
    m.zhFrag = m.zhFrag.replace(/^\s*"bootList\.title":.*\n/m, "");
  });
  mutateAndCheck("去掉 validateOnly 试算标志", (m) => {
    m.boot = m.boot.replace("payload.validateOnly = true;", "payload.validateOnly = false;");
  });
  mutateAndCheck("不渲染 validation.errors（隐藏校验错误）", (m) => {
    m.boot = m.boot.replace('for (const issue of validation.errors ?? []) renderIssue(issue, "boot-issue boot-issue-error");', "");
  });
  mutateAndCheck("去掉开机名单未加载兜底（GET 失败后仍允许保存/试算）", (m) => {
    m.boot = m.boot.replace("if (!listLoaded) {", "if (false) {");
  });
  mutateAndCheck("去掉 INBOX 未加载兜底（GET 失败后仍允许保存）", (m) => {
    m.boot = m.boot.replace("if (!inboxLoaded) {", "if (false) {");
  });
  mutateAndCheck("把项目勾选改回 textarea 手写名单（index.html 塞回 #boot-list-text 文本域）", (m) => {
    m.html = m.html.replace(
      '<div id="boot-list-units" class="boot-units"></div>',
      '<textarea id="boot-list-text" class="boot-textarea" rows="6"></textarea>',
    );
  });
  mutateAndCheck("把项目勾选改回纯文本输入（checkbox → text）", (m) => {
    m.boot = m.boot.replace('check.type = "checkbox";', 'check.type = "text";');
  });
  mutateAndCheck("把别名路径改回纯文本输入（路径 span → input）", (m) => {
    m.boot = m.boot.replace('mk("span", "boot-alias-path"', 'mk("input", "boot-alias-path"');
  });
  mutateAndCheck("去掉文件夹选择器端点（/v1/workspace?path=&list=1 改坏）", (m) => {
    m.boot = m.boot.replace('endpointPath("workspace")}?path=', 'endpointPath("workspace")}?dir=');
  });
  mutateAndCheck("去掉别名行「选择文件夹」入口（alias-pick）", (m) => {
    m.boot = m.boot.replaceAll('dataset.bootAct = "alias-pick"', 'dataset.bootAct = "alias-open"');
  });
}

if (failures > 0) {
  console.log(`WEB-BOOT-PANEL: FAIL（${failures} 条失败）`);
  process.exit(1);
}
console.log("WEB-BOOT-PANEL: OK");
process.exit(0);
