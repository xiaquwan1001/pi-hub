#!/usr/bin/env node
/**
 * 网页「开机名单 / 开机指令」面板（boot-GUI hub 侧 R3，user-todo-20261222）。
 *
 * 两层判据（零浏览器；真 DOM 首屏回归由 test/web-render.mjs 跑）：
 *   1) 静态接线：index.html 锚点/弹层结构、panels.js/dialogs.js 接线、boot-panel.js 只走
 *      endpointPath(契约 id)（无 `/v1/...` 字面量）、只在 textContent/value 渲染（无 innerHTML）、
 *      `validateOnly` 试算与「校验器不可用不伪造 ok」分支、errors/warnings 带行号、i18n 键齐（zh/en
 *      片段与主表组合后含全部引用键、占位符一致、无硬编码 CJK）。
 *   2) 假 DOM 行为：直接 import 生产 `boot-panel.js`（state/net/i18n 真模块）驱动 openBootList /
 *      validateOnly / save / openBootInbox / inbox save，断言请求路径/方法/体（PUT 只带 content）与
 *      渲染文本（errors 行号、校验器不可用文案且不出现「试算通过」、stale→pending、归档诚实提示、pointers 只读）。
 *   `--selftest`：对源码做变异（改回路径字面量 / 注入 innerHTML / 删 i18n 键 / 删 validateOnly /
 *      不渲染 errors）⇒ 静态判据必红。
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
  return from >= 0 && to > from ? text.slice(from, to) : "";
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
    "boot-panel.js 走 endpointPath(契约 id)：GET/PUT ops-boot-list + GET/PUT workspaces-boot-inbox（无 /v1 字面量）",
    src.boot.includes('from "./protocol-path.js"') &&
      bootCode.includes('endpointPath("ops-boot-list-get")') &&
      bootCode.includes('endpointPath("ops-boot-list-put")') &&
      bootCode.includes('endpointPath("workspaces-boot-inbox-get")') &&
      bootCode.includes('endpointPath("workspaces-boot-inbox-put")') &&
      !/\/v1\/(?:ops\/boot-list|workspaces\/boot-inbox)/.test(bootCode),
  );
  add(
    "boot-panel.js 渲染只用 textContent/value（无 innerHTML/insertAdjacentHTML/outerHTML）",
    /\.textContent\s*=/.test(bootCode) &&
      /\.value\s*=/.test(bootCode) &&
      !/innerHTML|insertAdjacentHTML|outerHTML/.test(bootCode),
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

  const settingsRegion = regionOf(src.html, '<section id="settings"', "</section>");
  const bootListSection = regionOf(src.html, '<section id="boot-list"', "</section>");
  const bootInboxSection = regionOf(src.html, '<section id="boot-inbox"', "</section>");
  const menuRegion = regionOf(src.html, '<div id="menu"', "</div>");
  const groupMenuRegion = regionOf(src.html, '<div id="group-menu"', "</div>");
  add(
    "index.html：设置弹层「开机名单」入口 + #boot-list 弹层（文本域/试算/保存/关闭/校验区/只读 sessions）",
    settingsRegion.includes('id="btn-boot-list"') &&
      /<section id="boot-list"[^>]*role="dialog"[^>]*aria-modal="true"[^>]*hidden/.test(src.html) &&
      bootListSection.includes('id="boot-list-text"') &&
      bootListSection.includes('id="boot-aliases-text"') &&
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
    "style.css：boot-textarea / boot-pointers / boot-validation / boot-issue 样式",
    [".boot-card", ".boot-textarea", ".boot-validation", ".boot-issue-error", ".boot-issue-warning", ".boot-pointers"].every((sel) => src.css.includes(sel)),
  );

  // i18n：HTML 新面引用的键 + boot-panel 里 t("...") 引用的键 → 必须在 zh/en 组合表里齐，且无硬编码 CJK
  const htmlKeys = new Set([...src.html.matchAll(/data-i18n="((?:bootList|bootInbox)\.[A-Za-z0-9_]+)"/g)].map((m) => m[1]));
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
    usedKeys.length >= 20 && missingZh.length === 0 && missingEn.length === 0,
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
  constructor(id) {
    this.id = id;
    this.hidden = false;
    this._text = "";
    this.value = "";
    this.children = [];
    this.listeners = new Map();
    this.className = "";
    this.dataset = {};
    this.style = {};
  }
  set textContent(value) {
    this._text = String(value ?? "");
    this.children = [];
  }
  get textContent() {
    return this._text;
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
  allText() {
    return [this._text, ...this.children.map((node) => (typeof node === "string" ? node : node.allText ? node.allText() : node.textContent ?? ""))]
      .filter(Boolean)
      .join("\n");
  }
}

const IDS = [
  "boot-list", "boot-list-text", "boot-aliases-text", "boot-list-status", "boot-sessions-body", "boot-validation",
  "boot-list-form", "btn-boot-list", "btn-boot-list-reload", "btn-boot-list-validate", "btn-boot-list-close",
  "boot-inbox", "boot-inbox-path", "boot-inbox-status", "boot-inbox-text", "boot-inbox-consumption-body",
  "boot-inbox-pointers", "boot-inbox-form", "btn-boot-inbox-reload", "btn-boot-inbox-close", "toast",
];
const elements = new Map(IDS.map((id) => [id, new FakeEl(id)]));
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

const FILES_FIXTURE = {
  list: { path: "/cfg/boot-list.txt", exists: true, content: "plugin\n", bytes: 7, mtime: "2026-12-22T00:00:00.000Z", tooLarge: false, readError: null },
  aliases: { path: "/cfg/boot-aliases.tsv", exists: true, content: "plugin\t/tmp/p\n", bytes: 13, mtime: "2026-12-22T00:00:00.000Z", tooLarge: false, readError: null },
  sessions: { path: "/cfg/boot-sessions.json", exists: true, content: "{\"version\":1}", bytes: 13, mtime: "2026-12-22T00:00:00.000Z", readOnly: true, tooLarge: false, readError: null },
};

// 1) 打开开机名单：GET 渲染文件内容 + errors/warnings 带行号
responder = (call) => {
  if (call.url === "/v1/ops/boot-list" && call.method === "GET") {
    return {
      status: 200,
      body: {
        ok: true,
        dir: "/cfg",
        files: FILES_FIXTURE,
        validation: {
          available: true,
          ok: false,
          errors: [{ file: "/cfg/boot-list.txt", line: 2, message: "未知别名 nope", alias: "nope" }],
          warnings: [{ file: "/cfg/boot-list.txt", line: 3, message: "重复项目 plugin 已忽略" }],
          sessions: [],
          exitCode: 2,
          error: null,
        },
      },
    };
  }
  return { status: 500, body: { error: { code: "unexpected", message: call.url } } };
};
elements.get("btn-boot-list").fire("click").catch(() => {});
await waitFor(() => elements.get("boot-list-text").value === "plugin\n", "boot-list GET render");
check("假 DOM：点设置入口 → GET /v1/ops/boot-list（endpointPath 生成路径）", fetchCalls.some((c) => c.url === "/v1/ops/boot-list" && c.method === "GET"));
check("假 DOM：#boot-list 弹层显示，textarea 填真实文件内容（list + aliases）", elements.get("boot-list").hidden === false && elements.get("boot-list-text").value === "plugin\n" && elements.get("boot-aliases-text").value === "plugin\t/tmp/p\n");
const validationText = elements.get("boot-validation").allText();
check(
  "假 DOM：校验 errors 带行号与原样 message，warnings 同行渲染（不隐藏错误）",
  validationText.includes(i18n.t("bootList.lineN", { line: 2 })) &&
    validationText.includes("未知别名 nope") &&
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

// 2) 试算：PUT validateOnly:true；校验器不可用时如实显示不可用且不出现「试算通过」
responder = (call) => {
  if (call.url === "/v1/ops/boot-list" && call.method === "PUT") {
    return {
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
  }
  return { status: 500, body: { error: { code: "unexpected", message: call.url } } };
};
const beforeValidateCalls = fetchCalls.length;
await elements.get("btn-boot-list-validate").fire("click");
await waitFor(() => fetchCalls.length > beforeValidateCalls, "validateOnly PUT");
await waitFor(() => elements.get("boot-validation").allText().includes("validator missing"), "validate unavailable render");
const validateCall = fetchCalls[fetchCalls.length - 1];
check("假 DOM：试算请求为 PUT /v1/ops/boot-list 且体带 validateOnly:true + 两个文本框当前值", validateCall.method === "PUT" && validateCall.body?.validateOnly === true && validateCall.body?.listContent === "plugin\n" && validateCall.body?.aliasesContent === "plugin\t/tmp/p\n", JSON.stringify(validateCall.body));
const unavailableText = elements.get("boot-validation").allText();
check(
  "假 DOM：校验器不可用显示「校验器不可用」原文，且绝不出现「试算通过」（不伪造 ok）",
  unavailableText.includes(i18n.t("bootList.validateUnavailable", { message: "validator missing" })) &&
    !unavailableText.includes(i18n.t("bootList.validateOk")) &&
    !unavailableText.includes(i18n.t("bootList.validateViaSaveOk")),
  unavailableText.replace(/\n/g, " | "),
);

// 3) 保存：form submit → PUT（无 validateOnly）+ toast + 错误行 + 备份提示
responder = (call) => {
  if (call.url === "/v1/ops/boot-list" && call.method === "PUT") {
    return {
      status: 200,
      body: {
        ok: true,
        saved: true,
        changed: true,
        backups: ["/cfg/boot-list.txt.bak-20261222-101500"],
        files: {
          list: { ...FILES_FIXTURE.list, content: "plugin\n" },
          aliases: FILES_FIXTURE.aliases,
          sessions: FILES_FIXTURE.sessions,
        },
        validation: {
          available: true,
          ok: false,
          errors: [{ file: "/cfg/boot-list.txt", line: 7, message: "未知别名 bad-alias" }],
          warnings: [],
          sessions: [],
          exitCode: 2,
          error: null,
        },
      },
    };
  }
  return { status: 500, body: { error: { code: "unexpected", message: call.url } } };
};
elements.get("boot-list-text").value = "plugin bad-alias\n";
const beforeSaveCalls = fetchCalls.length;
await elements.get("boot-list-form").fire("submit", { preventDefault() {} });
await waitFor(() => fetchCalls.length > beforeSaveCalls, "save PUT");
await waitFor(() => elements.get("boot-list-status").allText().includes("boot-list.txt.bak-20261222-101500"), "save status");
const saveCall = fetchCalls[fetchCalls.length - 1];
check("假 DOM：保存 PUT 不带 validateOnly（validateOnly 默认 false）", saveCall.method === "PUT" && saveCall.body?.listContent === "plugin bad-alias\n" && saveCall.body?.validateOnly === undefined, JSON.stringify(saveCall.body));
check(
  "假 DOM：保存成功提示备份路径 + 已保存后的校验错误仍显示（errors 不阻止保存，只提示）",
  elements.get("boot-list-status").textContent.includes(i18n.t("bootList.saved", { backup: "/cfg/boot-list.txt.bak-20261222-101500" })) &&
    elements.get("boot-validation").allText().includes(i18n.t("bootList.lineN", { line: 7 })) &&
    elements.get("boot-validation").allText().includes("未知别名 bad-alias") &&
    elements.get("boot-validation").allText().includes(i18n.t("bootList.validateViaSaveFailed")),
  elements.get("boot-validation").allText().replace(/\n/g, " | "),
);

// 4) 开机指令：会话 cwd → GET 渲染 stale/willInject:false/归档/pointers 只读；PUT 只带 {content} → pending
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
let inboxPutSeen = null;
responder = (call) => {
  if (call.url === `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS_FIXTURE)}` && call.method === "GET") {
    return { status: 200, body: INBOX_GET };
  }
  if (call.url === `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS_FIXTURE)}` && call.method === "PUT") {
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
  return { status: 500, body: { error: { code: "unexpected", message: call.url } } };
};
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

// 5) 无当前会话 cwd：提示且不打开弹层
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

// 6) GET 失败后保存/试算必须被拒（不调 PUT，提示重试）——防止把空 textarea 盖进真实配置文件
responder = (call) => ({ status: 403, body: { error: { code: "operator_required", message: "denied" } } });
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

// 7) INBOX GET 失败后保存同样不得 PUT（openBootInbox 先清空 textarea 更不能写空内容）
state.sessionId = "sess-boot-gui";
state.session = { id: "sess-boot-gui", cwd: WS_FIXTURE };
responder = (call) => ({ status: 403, body: { error: { code: "operator_required", message: "denied" } } });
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
}

if (failures > 0) {
  console.log(`WEB-BOOT-PANEL: FAIL（${failures} 条失败）`);
  process.exit(1);
}
console.log("WEB-BOOT-PANEL: OK");
process.exit(0);
