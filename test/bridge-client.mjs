#!/usr/bin/env node
/**
 * sudo-bridge-r1 Lane3：web/android 客户端掩码审批 UI 行为 + 静态防回归（含阴控）。
 *
 * 判据：
 *   W1 web `app.js` 消费 `bridge_request` + `bridge_resolved`；`bridge-request.js` 存在；
 *   W2 密码输入必须 `type="password"` + `autocomplete="new-password"`、无 name/id/form；
 *   W3 web 行为（假 DOM）：confirm 展示 command/reason 并提交 `{confirmed:true|false}`；
 *      password 掩码输入提交 `{password}` 后清空并移除；按 reqId 去重 / 队首 + 排队计数；
 *      `bridge_resolved` 立即 dismiss；resolved 先到也不重弹；404/409 移除 + toast；
 *      TTL 到点只本地 dismiss + 提示（不伪造答案）；
 *   W4 密码哨兵红线：除 POST body 外，localStorage/sessionStorage/console/URL/DOM 文本均无哨兵；
 *   A1 android `ViewModel.kt` 消费 `EVENT_BRIDGE_REQUEST` / `EVENT_BRIDGE_RESOLVED`（独立队列）；
 *      `Api.kt#answerBridge` 走 `ProtocolPaths.path("session-bridge-answer", ..., "reqId")`；
 *   A2 `Ui.kt#BridgeRequestDialog` 必须 `PasswordVisualTransformation()` + `KeyboardType.Password` +
 *      `autoCorrect = false`，且密码状态非 `rememberSaveable` / 不用普通 input 明文；
 *   A3 `BridgeRequestState.kt` 暴露 payload/timeout/error-key 纯函数；双端 `bridge.*` / 相关 error 键齐全；
 *   N1 阴控：改回 `type="text"` / 删 `PasswordVisualTransformation` / 删事件消费 / 塞 console.log(password)
 *      同一组静态判据必须判红。
 *
 * 用法：node test/bridge-client.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.resolve(HERE, "..");
const SUITE = path.resolve(HUB, "..");
const WEB = path.join(HUB, "packages", "web");
const ANDROID = path.join(SUITE, "pi-hub-android/app/src/main/java/dev/pi/hub");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
const stripComments = (text) =>
  String(text)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => line.replace(/\/\/.*$/, ""))
    .join("\n");

const appSrc = read(path.join(WEB, "app.js"));
const bridgeSrc = read(path.join(WEB, "bridge-request.js"));
const vmSrc = read(path.join(ANDROID, "ViewModel.kt"));
const uiSrc = read(path.join(ANDROID, "Ui.kt"));
const apiSrc = read(path.join(ANDROID, "Api.kt"));
const stateSrc = read(path.join(ANDROID, "BridgeRequestState.kt"));
const protocolConstSrc = read(path.join(ANDROID, "ProtocolConst.kt"));
const stringsZh = read(path.join(ANDROID, "StringsZhCn.kt"));
const stringsEn = read(path.join(ANDROID, "StringsEn.kt"));
const webZh = read(path.join(WEB, "i18n.zh-CN.js"));
const webEn = read(path.join(WEB, "i18n.en.js"));

function dialogBody(ui) {
  const start = ui.indexOf("private fun BridgeRequestDialog(");
  if (start < 0) return "";
  const end = ui.indexOf("\n/* -------------------------------- Main", start);
  return end > start ? ui.slice(start, end) : ui.slice(start);
}

/** 可复用的静态判据（真源码与阴控变异副本共用）。 */
function staticChecks(src) {
  const webCode = stripComments(src.bridge);
  const appCode = stripComments(src.app);
  const uiDialog = dialogBody(src.ui);
  const uiDialogCode = stripComments(uiDialog);
  const vmCode = stripComments(src.vm);
  return {
    webConsumesEvents:
      appCode.includes('case "bridge_request":') && appCode.includes('case "bridge_resolved":'),
    webPasswordMasked:
      /input\.type\s*=\s*"password"/.test(webCode) &&
      webCode.includes('"new-password"') &&
      !/input\.type\s*=\s*"text"/.test(webCode),
    webPasswordNoAutofill:
      !/<form\b/.test(webCode) &&
      !/createElement\(\s*["']form["']\s*\)/.test(webCode) &&
      !/input\.name\s*=/.test(webCode) &&
      !/input\.id\s*=/.test(webCode) &&
      !/setAttribute\(\s*"name"/.test(webCode),
    webPasswordNoPersistence:
      !/\blocalStorage\b/.test(webCode) &&
      !/\bsessionStorage\b/.test(webCode) &&
      !/\bconsole\s*\./.test(webCode) &&
      !/\bstore\s*\(/.test(webCode),
    webAnswerEndpoint:
      webCode.includes('endpointPath("session-bridge-answer"') &&
      webCode.includes("reqId") &&
      webCode.includes("{ method: \"POST\", body: payload }"),
    webNoPlaintextFallback: !/type\s*=\s*"text"/.test(webCode) && !/<textarea/.test(webCode),
    androidConsumesEvents:
      vmCode.includes("ProtocolConst.EVENT_BRIDGE_REQUEST ->") &&
      vmCode.includes("ProtocolConst.EVENT_BRIDGE_RESOLVED ->") &&
      vmCode.includes("bridgeRequests = it.bridgeRequests + req"),
    androidEndpoint:
      /fun answerBridge\(id: String, reqId: String, payload: JSONObject\)/.test(src.api) &&
      src.api.includes('ProtocolPaths.path("session-bridge-answer", "id" to id, "reqId" to reqId)'),
    androidPasswordMasked:
      uiDialog.includes("PasswordVisualTransformation()") &&
      uiDialog.includes("keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrect = false)"),
    androidPasswordNotSaved:
      uiDialog.length > 0 &&
      !/rememberSaveable/.test(uiDialog) &&
      !/VisualTransformation\.None/.test(uiDialogCode) &&
      uiDialog.includes("onDispose { password = \"\" }") &&
      uiDialog.includes("password = \"\""),
    androidBridgePayloadPure:
      src.state.includes("fun bridgeRequestPayload(") &&
      src.state.includes("fun bridgeRequestErrorKey(") &&
      src.state.includes("fun bridgeRequestTimeoutMs("),
    stringsPresent:
      ["bridge.confirmTitle", "bridge.passwordTitle", "bridge.commandLabel", "bridge.reasonLabel", "bridge.passwordPlaceholder", "bridge.allow", "bridge.reject", "bridge.submit", "bridge.cancel", "bridge.queued", "bridge.expired", "bridge.answerFailed", "error.unknown_bridge_request", "error.invalid_bridge_answer", "error.insecure_bridge_transport"].every(
        (k) => src.webZh.includes(`"${k}"`) && src.webEn.includes(`"${k}"`) && src.stringsZh.includes(`"${k}"`) && src.stringsEn.includes(`"${k}"`),
      ),
  };
}

// ---------- 静态正控 ----------
const base = { app: appSrc, bridge: bridgeSrc, vm: vmSrc, ui: uiSrc, api: apiSrc, state: stateSrc, stringsZh, stringsEn, webZh, webEn };
const baseRes = staticChecks(base);
for (const [name, ok] of Object.entries(baseRes)) check(`静态正控 ${name}`, ok);

// ---------- 静态阴控（坏样本必红） ----------
const negation = {
  "web type=text ⇒ webPasswordMasked 必红": !staticChecks({ ...base, bridge: bridgeSrc.replace('input.type = "password"', 'input.type = "text"') }).webPasswordMasked,
  "web 删 autocomplete=new-password ⇒ webPasswordMasked 必红": !staticChecks({ ...base, bridge: bridgeSrc.replace('input.setAttribute("autocomplete", "new-password")', "") }).webPasswordMasked,
  "web 加 <form> ⇒ webPasswordNoAutofill 必红": !staticChecks({ ...base, bridge: bridgeSrc.replace("const card = document.createElement(\"div\");", "const card = document.createElement(\"form\");") }).webPasswordNoAutofill,
  "web console.log(password) ⇒ webPasswordNoPersistence 必红": !staticChecks({ ...base, bridge: bridgeSrc.replace("const value = input.value;", "const value = input.value; console.log(value);") }).webPasswordNoPersistence,
  "web 写 localStorage ⇒ webPasswordNoPersistence 必红": !staticChecks({ ...base, bridge: bridgeSrc.replace("const value = input.value;", "const value = input.value; localStorage.setItem(\"x\", value);") }).webPasswordNoPersistence,
  "web 删 bridge_request 分支 ⇒ webConsumesEvents 必红": !staticChecks({ ...base, app: appSrc.replace("case \"bridge_request\":", "case \"bridge_unknown\":") }).webConsumesEvents,
  "android 删 PasswordVisualTransformation ⇒ androidPasswordMasked 必红": !staticChecks({ ...base, ui: uiSrc.replace("visualTransformation = PasswordVisualTransformation(),", "") }).androidPasswordMasked,
  "android 改 rememberSaveable ⇒ androidPasswordNotSaved 必红": !staticChecks({ ...base, ui: uiSrc.replace("var password by remember(req.reqId)", "var password by rememberSaveable(req.reqId)") }).androidPasswordNotSaved,
  "android 删 EVENT_BRIDGE_REQUEST 分支 ⇒ androidConsumesEvents 必红": !staticChecks({ ...base, vm: vmSrc.replace("ProtocolConst.EVENT_BRIDGE_REQUEST -> enqueueBridgeRequest(e)", "") }).androidConsumesEvents,
  "android answerBridge 改手写路径 ⇒ androidEndpoint 必红": !staticChecks({ ...base, api: apiSrc.replace('ProtocolPaths.path("session-bridge-answer", "id" to id, "reqId" to reqId)', '"/v1/sessions/$id/bridge/$reqId"') }).androidEndpoint,
};
for (const [name, ok] of Object.entries(negation)) check(`静态阴控 ${name}`, ok);

// ---------- 行为测试（假 DOM + mock fetch；Node 无浏览器） ----------
const SENTINEL = "S3NTINEL-SUDO-PW-bridge-client";
class FakeEl {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.id = "";
    this.className = "";
    this.type = "";
    this.placeholder = "";
    this.textContent = "";
    this.hidden = false;
    this.disabled = false;
    this.value = "";
    this.maxLength = 0;
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.style = {};
    this.classList = { contains: () => false, add() {}, remove() {}, toggle() {} };
  }
  get textContent() {
    return this._text ?? "";
  }
  set textContent(v) {
    this._text = String(v);
    if (this._text === "") this.children = [];
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === "id") this.id = String(value);
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node && typeof node === "object") node.parentNode = this;
      this.children.push(node);
    }
  }
  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
  }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  fire(type, event = { preventDefault() {}, stopPropagation() {} }) {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }
  querySelectorAll() {
    const out = [];
    const walk = (node) => {
      for (const child of node.children ?? []) {
        if (child && ["BUTTON", "INPUT", "TEXTAREA", "SELECT", "A"].includes(child.tagName)) out.push(child);
        if (child && child.children) walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) {
    if (sel === ".bridge-request-password") return this.querySelectorAll().find((el) => el.className === "bridge-request-password") ?? null;
    return null;
  }
  closest() {
    let node = this;
    while (node) {
      if (node.hidden === true) return node;
      node = node.parentNode;
    }
    return null;
  }
  focus() {
    globalThis.document.activeElement = this;
  }
}

const storageCalls = [];
const makeStorage = (name) => ({
  getItem: (k) => (storageCalls.push({ store: name, op: "get", key: k }), null),
  setItem: (k, v) => storageCalls.push({ store: name, op: "set", key: k, value: String(v) }),
  removeItem: (k) => storageCalls.push({ store: name, op: "remove", key: k }),
  clear: () => storageCalls.push({ store: name, op: "clear" }),
});
globalThis.localStorage = makeStorage("local");
globalThis.sessionStorage = makeStorage("session");

const consoleCalls = [];
const origConsole = {};
for (const key of ["log", "warn", "error", "info", "debug"]) {
  origConsole[key] = console[key];
  console[key] = (...args) => {
    consoleCalls.push({ key, args });
    origConsole[key](...args);
  };
}

const toastStub = new FakeEl("div");
toastStub.id = "toast";
const elementById = new Map([["toast", toastStub]]);
const findById = (node, id) => {
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    if (child && typeof child === "object") {
      const hit = findById(child, id);
      if (hit) return hit;
    }
  }
  return null;
};
const body = new FakeEl("body");
const documentStub = {
  activeElement: null,
  body,
  documentElement: new FakeEl("html"),
  visibilityState: "visible",
  createElement: (tag) => new FakeEl(tag),
  getElementById: (id) => {
    if (elementById.has(id)) return elementById.get(id);
    const found = findById(body, id);
    if (found) elementById.set(id, found);
    return found;
  },
};
globalThis.document = documentStub;

const windowListeners = new Map();
globalThis.window = {
  addEventListener: (type, fn) => {
    const list = windowListeners.get(type) ?? [];
    list.push(fn);
    windowListeners.set(type, list);
  },
};
const historyEntries = [null];
let historyIndex = 0;
const emitPop = (state) => {
  for (const fn of windowListeners.get("popstate") ?? []) fn({ state });
};
globalThis.history = {
  get state() {
    return historyEntries[historyIndex];
  },
  pushState(state) {
    historyEntries.splice(historyIndex + 1);
    historyEntries.push(state);
    historyIndex = historyEntries.length - 1;
  },
  replaceState(state) {
    historyEntries[historyIndex] = state;
  },
  back() {
    if (historyIndex <= 0) return;
    historyIndex -= 1;
    emitPop(historyEntries[historyIndex]);
  },
};

// 可控计时器 + 时间（TTL 到点测试不真的等 1s）
let nowMs = 1_000_000;
Date.now = () => nowMs;
let intervalFn = null;
let nextTimer = 1;
globalThis.setInterval = (fn) => {
  intervalFn = fn;
  return nextTimer++;
};
globalThis.clearInterval = () => {
  intervalFn = null;
};
globalThis.setTimeout = () => nextTimer++;
globalThis.clearTimeout = () => {};

const fetchCalls = [];
let responses = [];
globalThis.fetch = async (url, opts = {}) => {
  const bodyObj = opts.body ? JSON.parse(opts.body) : null;
  fetchCalls.push({ url, method: opts.method ?? "GET", body: bodyObj });
  const next = responses.shift() ?? { status: 200, body: { ok: true } };
  return {
    ok: next.status >= 200 && next.status < 300,
    status: next.status,
    text: async () => JSON.stringify(next.body),
  };
};

const { state } = await import(new URL("../packages/web/state.js", import.meta.url).href);
const bridge = await import(new URL("../packages/web/bridge-request.js", import.meta.url).href);

const allText = (node) => {
  if (node == null) return "";
  if (typeof node === "string") return node;
  return [node._text ?? "", ...(node.children ?? []).map(allText)].join(" ");
};
const modalEl = () => documentStub.getElementById("bridge-request-modal");
const clickButton = (label) => {
  const modal = modalEl();
  const btn = (modal?.querySelectorAll() ?? []).find((el) => el.tagName === "BUTTON" && el.textContent === label);
  if (!btn) throw new Error(`找不到按钮: ${label}; buttons=${(modal?.querySelectorAll() ?? []).map((b) => `${b.tagName}:${b.textContent}`).join(",")}`);
  btn.fire("click");
};
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

state.sessionId = "s-bridge-1";
bridge.resetBridgeRequests();

// 1) confirm 卡片：展示原文 command/reason；允许提交 {confirmed:true}；随后关闭
bridge.renderBridgeRequest({ reqId: "br-1", kind: "confirm", command: "systemctl restart pi-hub", reason: "重启 hub 服务", timeout: 120000 });
let modal = modalEl();
check("行为 confirm：弹层打开且显示原文 command/reason", Boolean(modal) && modal.hidden === false && allText(modal).includes("systemctl restart pi-hub") && allText(modal).includes("重启 hub 服务"));
check("行为 confirm：不渲染密码输入框", !modal.querySelectorAll().some((el) => el.tagName === "INPUT"));
clickButton("允许");
await flush();
check(
  "行为 confirm：允许 POST /v1/sessions/s-bridge-1/bridge/br-1 {confirmed:true}",
  fetchCalls.length === 1 &&
    fetchCalls[0].url === "/v1/sessions/s-bridge-1/bridge/br-1" &&
    fetchCalls[0].method === "POST" &&
    JSON.stringify(fetchCalls[0].body) === JSON.stringify({ confirmed: true }),
  JSON.stringify(fetchCalls[0] ?? null),
);
check("行为 confirm：提交后卡片移除/弹层隐藏", modal.hidden === true && modal.children.length === 0);

// 2) 去重 + 队首 + 排队计数 + password 掩码输入
bridge.renderBridgeRequest({ reqId: "br-2", kind: "password", command: "id", reason: "check user", timeout: 120000 });
bridge.renderBridgeRequest({ reqId: "br-2", kind: "password", command: "id", reason: "check user", timeout: 120000 });
bridge.renderBridgeRequest({ reqId: "br-3", kind: "confirm", command: "whoami", reason: "next", timeout: 120000 });
modal = modalEl();
const inputs = modal.querySelectorAll().filter((el) => el.tagName === "INPUT");
const pwInput = inputs[0];
check("行为 password：reqId 去重后仍只 1 条队首（排队计数 1）", inputs.length === 1 && allText(modal).includes("还有 1 条 sudo 请求排队"));
check(
  "行为 password：输入框 type=password / autocomplete=new-password / 无 name/id/form",
  pwInput &&
    pwInput.type === "password" &&
    pwInput.getAttribute("autocomplete") === "new-password" &&
    pwInput.getAttribute("autocapitalize") === "off" &&
    pwInput.getAttribute("spellcheck") === "false" &&
    !pwInput.getAttribute("name") &&
    !pwInput.getAttribute("id") &&
    !modal.querySelectorAll().some((el) => el.tagName === "FORM"),
);
const submitBtn = modal.querySelectorAll().find((el) => el.tagName === "BUTTON" && el.textContent === "提交");
check("行为 password：空串时提交键 disabled", Boolean(submitBtn) && submitBtn.disabled === true);
pwInput.value = SENTINEL;
pwInput.fire("input");
check("行为 password：输入后提交键启用", submitBtn.disabled === false);
const beforeSentinelCalls = fetchCalls.length;
submitBtn.fire("click");
await flush();
const pwCall = fetchCalls[beforeSentinelCalls];
check(
  "行为 password：提交 {password} 到 session-bridge-answer 且输入框值清空、卡片移除",
  Boolean(pwCall) &&
    pwCall.url === "/v1/sessions/s-bridge-1/bridge/br-2" &&
    JSON.stringify(pwCall.body) === JSON.stringify({ password: SENTINEL }) &&
    pwInput.value === "",
  pwCall ? `${pwCall.url} bodyKeys=${Object.keys(pwCall.body ?? {}).join(",")}` : "no call",
);
modal = modalEl();
check("行为 password：提交后队首顶上下一条（br-3）且窗口无哨兵残留", modal.hidden === false && allText(modal).includes("whoami") && !allText(modal).includes(SENTINEL));
check(
  "行为哨兵红线：localStorage/sessionStorage 无哨兵（无写入）",
  storageCalls.every((c) => !JSON.stringify(c).includes(SENTINEL)),
);

// 3) bridge_resolved 立即 dismiss
bridge.resolveBridgeRequest({ reqId: "br-3", outcome: "confirmed" });
check("行为 resolved：同 reqId 卡片立即 dismiss", modalEl().hidden === true && modalEl().children.length === 0);
bridge.resolveBridgeRequest({ reqId: "br-4", outcome: "timeout" });
bridge.renderBridgeRequest({ reqId: "br-4", kind: "confirm", command: "late", reason: "replay", timeout: 120000 });
check("行为 resolved：resolved 先到 / request 后到回放不重弹", modalEl().hidden === true);

// 4) 409 / 404：dismiss + toast（不含提交值）
responses = [{ status: 409, body: { error: { code: "unknown_bridge_request", message: "expired" } } }];
bridge.renderBridgeRequest({ reqId: "br-5", kind: "confirm", command: "id", reason: "x", timeout: 120000 });
clickButton("拒绝");
await flush();
check(
  "行为 409：dismiss 并 toast 错误（拒绝载荷 {confirmed:false} 且提示过期）",
  modalEl().hidden === true && toastStub.textContent === "该 sudo 请求已过期或已处理" && JSON.stringify(fetchCalls.at(-1).body) === JSON.stringify({ confirmed: false }),
  `toast=${toastStub.textContent}`,
);
responses = [{ status: 404, body: { error: { code: "not_live", message: "gone" } } }];
bridge.renderBridgeRequest({ reqId: "br-6", kind: "confirm", command: "id", reason: "x", timeout: 120000 });
clickButton("允许");
await flush();
check("行为 404（fork/rekey 旧 id）：同样 dismiss 并提示", modalEl().hidden === true && toastStub.textContent === "该 sudo 请求已过期或已处理");

// 5) 本地 TTL 到点：只 dismiss + 提示，不发伪造答案
const callsBeforeTimeout = fetchCalls.length;
toastStub.textContent = "";
bridge.renderBridgeRequest({ reqId: "br-7", kind: "password", command: "id", reason: "x", timeout: 1000 });
nowMs += 1001;
if (intervalFn) intervalFn();
check(
  "行为 TTL 到点：本地 dismiss + 提示且不发送伪造答案",
  modalEl().hidden === true && toastStub.textContent === "sudo 请求已超时" && fetchCalls.length === callsBeforeTimeout,
  `toast=${toastStub.textContent} calls=${fetchCalls.length - callsBeforeTimeout}`,
);

// 6) 取消（取消键）发 {cancelled:true}
bridge.renderBridgeRequest({ reqId: "br-8", kind: "password", command: "id", reason: "x", timeout: 120000 });
clickButton("取消");
await flush();
check(
  "行为 password 取消：提交 {cancelled:true} 并移除卡片",
  modalEl().hidden === true && JSON.stringify(fetchCalls.at(-1).body) === JSON.stringify({ cancelled: true }),
  JSON.stringify(fetchCalls.at(-1)?.body ?? null),
);

// 7) 全局哨兵红线：console 不出现哨兵；URL 不含哨兵
const consoleText = JSON.stringify(consoleCalls);
check("行为哨兵红线：console 输出无哨兵", !consoleText.includes(SENTINEL));
check("行为哨兵红线：所有请求 URL 不含哨兵（密码只在 POST body 里）", fetchCalls.every((c) => !c.url.includes(SENTINEL)));

// 恢复 console 并输出结论
for (const key of ["log", "warn", "error", "info", "debug"]) console[key] = origConsole[key];
console.log(failures ? `\nBRIDGE-CLIENT: FAIL (${failures})` : "\nBRIDGE-CLIENT: OK");
process.exit(failures ? 1 : 0);
