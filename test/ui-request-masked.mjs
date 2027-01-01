#!/usr/bin/env node
/**
 * ui_request masked/sensitive（T9 / 协议 1.22.0 additive）web 渲染锚点：
 * - `input` 上 `masked:true`（或 `sensitive:true`）⇒ 渲染 `type="password"` + `autocomplete=new-password`，
 *   无 name/id，提交后 DOM 移除且密码哨兵不落 localStorage/sessionStorage/console/DOM 文本；
 * - 缺省（masked/sensitive 缺省 false）保持原 `type="text"` 行为不变；
 * - `editor` 仍是 textarea（即使带 masked，不把多行文本改成密码框）；
 * - 阴控：删掉 masked 分支后同一判据必红。
 *
 * 纯 Node 假 DOM，不启浏览器、不联网。
 * 用法：node test/ui-request-masked.mjs
 */
const SENTINEL = "S3NTINEL-UI-MASKED-pw-ui-request";

class FakeEl {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.id = "";
    this.className = "";
    this.type = "";
    this.placeholder = "";
    this.autocomplete = "";
    this.rows = 0;
    this.hidden = false;
    this.value = "";
    this._text = "";
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.style = {};
  }
  get textContent() {
    return this._text;
  }
  set textContent(v) {
    this._text = String(v);
    if (this._text === "") this.children = [];
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === "autocomplete") this.autocomplete = String(value);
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
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  fire(type) {
    for (const fn of this.listeners.get(type) ?? []) fn({ preventDefault() {}, stopPropagation() {} });
  }
  querySelectorAll() {
    const out = [];
    const walk = (node) => {
      for (const child of node.children ?? []) {
        if (child && ["BUTTON", "INPUT", "TEXTAREA"].includes(child.tagName)) out.push(child);
        if (child && child.children) walk(child);
      }
    };
    walk(this);
    return out;
  }
}

const storageCalls = [];
const makeStorage = () => ({
  getItem: () => null,
  setItem: (k, v) => storageCalls.push({ key: k, value: String(v) }),
  removeItem: () => {},
});
globalThis.localStorage = makeStorage();
globalThis.sessionStorage = makeStorage();

const consoleCalls = [];
const origConsole = {};
for (const key of ["log", "warn", "error", "info", "debug"]) {
  origConsole[key] = console[key];
  console[key] = (...args) => {
    consoleCalls.push(args.map(String).join(" "));
    origConsole[key](...args);
  };
}

const uiBox = new FakeEl("div");
uiBox.id = "ui-requests";
const toastStub = new FakeEl("div");
toastStub.id = "toast";
const elementById = new Map([
  ["ui-requests", uiBox],
  ["toast", toastStub],
]);
globalThis.document = {
  createElement: (tag) => new FakeEl(tag),
  getElementById: (id) => elementById.get(id) ?? null,
};
globalThis.window = { isSecureContext: true, addEventListener() {} };

const fetchCalls = [];
globalThis.fetch = async (url, opts = {}) => {
  fetchCalls.push({ url, redirect: opts.redirect, method: opts.method ?? "GET", body: opts.body ? JSON.parse(opts.body) : null });
  return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }), headers: { get: () => null } };
};

const { state } = await import(new URL("../packages/web/state.js", import.meta.url).href);
const { renderUiRequest, dismissUiRequest, clearUiRequests } = await import(new URL("../packages/web/ui-request.js", import.meta.url).href);
const { uiRequestSecretPolicy } = await import(new URL("../packages/web/model-ui-request.js", import.meta.url).href);
const { uiRequestEvent } = await import(new URL("../src/pi-session.mjs", import.meta.url).href);
const { t } = await import(new URL("../packages/web/i18n.js", import.meta.url).href);
const t_ui_unsupported = t("uiRequest.sensitiveUnsupported");

let failures = 0;
const log = (...args) => origConsole.log(...args);
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const controls = () => uiBox.querySelectorAll();
const inputEl = () => controls().find((el) => el.tagName === "INPUT") ?? null;
const textareaEl = () => controls().find((el) => el.tagName === "TEXTAREA") ?? null;
const clickPrimary = () => {
  const btn = controls().find((el) => el.tagName === "BUTTON" && /\bprimary\b/.test(el.className));
  if (!btn) throw new Error(`找不到主按钮：${controls().map((c) => `${c.tagName}:${c.textContent}`).join(",")}`);
  btn.fire("click");
};
const domText = (node) => [node?._text ?? "", ...(node?.children ?? []).map(domText)].join(" ");

state.sessionId = "s-ui-mask";
// A3：正常路径先声明服务端能力（Capability gate），无能力/未知的负例见文末。
state.capabilitiesKnown = true;
state.capabilities = ["masked-ui-input"];

// 1) masked:true ⇒ 密码框；提交只发 {value}；哨兵不进 DOM/storage/console
renderUiRequest({ uiId: "m1", method: "input", title: "sudo 密码", placeholder: "sudo password", masked: true });
let el = inputEl();
check(
  "masked:true 渲染 type=password + autocomplete=new-password + 无 name/id",
  Boolean(el) && el.type === "password" && el.autocomplete === "new-password" && !el.name && !el.id,
  JSON.stringify({ type: el?.type, autocomplete: el?.autocomplete }),
);
check("masked:true 不渲染 textarea", textareaEl() === null);
el.value = SENTINEL;
clickPrimary();
await flush();
check(
  "提交走 session-ui-answer 端点且只带 {value}",
  fetchCalls.length === 1 &&
    fetchCalls[0].url === "/v1/sessions/s-ui-mask/ui/m1" &&
    fetchCalls[0].method === "POST" && fetchCalls[0].redirect === "error" && el.value === "" &&
    JSON.stringify(fetchCalls[0].body) === JSON.stringify({ value: SENTINEL }),
  JSON.stringify(fetchCalls[0]),
);
check("提交后对话框从 #ui-requests 移除", uiBox.hidden === true && domText(uiBox).trim() === "");
check("密码哨兵不落 localStorage/sessionStorage", !JSON.stringify(storageCalls).includes(SENTINEL) && storageCalls.length === 0);
check("密码哨兵不进 console", consoleCalls.every((l) => !l.includes(SENTINEL)), consoleCalls.slice(-2).join(" | "));

// 2) 缺省：input 仍是明文 type=text（既有行为不变）
renderUiRequest({ uiId: "m2", method: "input", title: "普通输入" });
el = inputEl();
check("缺省 input 仍 type=text（行为不变）", Boolean(el) && el.type === "text" && !el.autocomplete);
el.fire("click");
clickPrimary();
await flush();

// 3) sensitive:true（只有这一位）也按密码框渲染
renderUiRequest({ uiId: "m3", method: "input", title: "敏感输入", sensitive: true });
el = inputEl();
check("sensitive:true 渲染 type=password", Boolean(el) && el.type === "password");
clickPrimary();
await flush();

// 4) editor 即使带 masked 仍是 textarea（多行语义优先）
renderUiRequest({ uiId: "m4", method: "editor", title: "多行", masked: true });
check(
  "editor 带 masked 仍是 textarea",
  textareaEl() !== null && inputEl() === null,
  JSON.stringify({ textarea: Boolean(textareaEl()), input: Boolean(inputEl()) }),
);
{
  const m4Cancel = controls().find((b) => b.tagName === "BUTTON" && b.className === "btn");
  m4Cancel?.fire("click");
  await flush();
}

// 5) 阴控：把能力/字段门删掉（回退成纯 text）同一静态判据必红
{
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../packages/web/ui-request.js", import.meta.url), "utf8");
  const maskedBranch = /uiRequestSecretPolicy\(req, state\)/.test(src) && /input\.type\s*=\s*"password"/.test(src);
  check("源文件确含显式字段+能力门与 type=password（阴控锚点）", maskedBranch);
  const mutated = src.replace(/const policy = uiRequestSecretPolicy\(req, state\);/, 'const policy = { secret: req.masked === true || req.sensitive === true, allowed: true };');
  const mutatedOk = /uiRequestSecretPolicy\(req, state\)/.test(mutated);
  check("阴控：删掉能力 fail-closed 门 ⇒ 判据必红", mutated !== src && !mutatedOk);
}

// 6) A3 不按标题猜密码：标题/占位符含 sudo/密码/password 但无显式 masked/sensitive 字段 ⇒ 明文 text，不标敏感
{
  renderUiRequest({ uiId: "m6", method: "input", title: "sudo 密码 password", placeholder: "sudo password", masked: false, sensitive: false });
  el = inputEl();
  check(
    "不按标题猜密码：无显式 masked/sensitive 字段 ⇒ type=text、data-sensitive=0",
    Boolean(el) && el.type === "text" && uiBox.getAttribute("data-sensitive") === "0",
    JSON.stringify({ type: el?.type, sensitive: uiBox.getAttribute("data-sensitive") }),
  );
  const p = uiRequestSecretPolicy({ method: "input", title: "sudo 密码" }, state);
  check("uiRequestSecretPolicy：仅标题不触发 secret", p.secret === false && p.allowed === true, JSON.stringify(p));
  // 清掉该条（取消）
  const cancelBtn = controls().find((b) => b.tagName === "BUTTON" && b.className === "btn");
  cancelBtn?.fire("click");
  await flush();
}

// 7) A3 能力 fail-closed：字段要求敏感但服务端能力缺失/未知 ⇒ 拒绝收集（不渲染输入框），只给说明+取消
{
  let caseIndex = 0;
  for (const caps of [
    { capabilitiesKnown: false, capabilities: [] },
    { capabilitiesKnown: true, capabilities: [] },
    { capabilitiesKnown: true, capabilities: ["prompt-idempotency"] },
    { capabilitiesKnown: "true", capabilities: ["masked-ui-input"] },
  ]) {
    caseIndex += 1;
    state.sessionId = `s-ui-mask-${caseIndex}`;
    state.capabilitiesKnown = caps.capabilitiesKnown;
    state.capabilities = caps.capabilities;
    fetchCalls.length = 0;
    renderUiRequest({ uiId: `m7-${caseIndex}`, method: "input", title: "占位标题", placeholder: "占位", masked: true, sensitive: true });
    const pol = uiRequestSecretPolicy({ method: "input", masked: true }, state);
    check(
      `能力缺失/未知 ⇒ fail-closed 不渲染输入框、不标主按钮（${JSON.stringify({ known: caps.capabilitiesKnown, caps: caps.capabilities })}）`,
      pol.secret === true && pol.allowed === false && inputEl() === null && textareaEl() === null &&
        !controls().some((b) => b.tagName === "BUTTON" && /primary/.test(b.className)) &&
        uiBox.getAttribute("data-sensitive") === "1" &&
        domText(uiBox).includes(t_ui_unsupported) ,
      JSON.stringify({ pol, tags: controls().map((c) => c.tagName), text: domText(uiBox).slice(0, 80) }),
    );
    // 只有取消按钮：点它只发 cancelled，不收集/发送任何 value
    const btn = controls().find((b) => b.tagName === "BUTTON");
    btn?.fire("click");
    await flush();
    check("能力不足时点取消只发 {cancelled:true}、不发送 value", fetchCalls.length === 1 && JSON.stringify(fetchCalls[0].body) === JSON.stringify({ cancelled: true }), JSON.stringify(fetchCalls[0]));
  }
  state.capabilitiesKnown = true;
  state.capabilities = ["masked-ui-input"];
  state.sessionId = "s-ui-mask";
}

// 8) A3 RPC → Hub 字段投影 → Web 渲染链路（真实 uiRequestEvent 纯函数投影；无密码、仅占位输入）
{
  const fromRpc = uiRequestEvent({ type: "extension_ui_request", id: "rpc-1", method: "input", title: "占位标题", placeholder: "占位", masked: true, sensitive: true });
  renderUiRequest({ ...fromRpc.event, uiId: fromRpc.event.uiId });
  el = inputEl();
  check(
    "RPC extension_ui_request(masked/sensitive) → uiRequestEvent 保留两标志 → web 渲染 password",
    fromRpc.event.masked === true && fromRpc.event.sensitive === true && Boolean(el) && el.type === "password" && el.autocomplete === "new-password",
    JSON.stringify({ event: { masked: fromRpc.event.masked, sensitive: fromRpc.event.sensitive }, type: el?.type }),
  );
  clickPrimary();
  await flush();
  const plainRpc = uiRequestEvent({ type: "extension_ui_request", id: "rpc-2", method: "input", title: "sudo 密码" });
  renderUiRequest({ ...plainRpc.event, uiId: plainRpc.event.uiId });
  el = inputEl();
  check(
    "RPC 没有 masked/sensitive 字段（旧宿主投影丢失）→ 事件两位 false → web 渲染明文 text（不猜密码）",
    plainRpc.event.masked === false && plainRpc.event.sensitive === false && Boolean(el) && el.type === "text",
    JSON.stringify({ event: { masked: plainRpc.event.masked, sensitive: plainRpc.event.sensitive }, type: el?.type }),
  );
  const cancelBtn2 = controls().find((b) => b.tagName === "BUTTON" && b.className === "btn");
  cancelBtn2?.fire("click");
  await flush();
}

// A title must never hide the operation being approved. No HTML interpretation.
const details = "$ /usr/bin/id -u\n\nfixture <b>reason</b>";
renderUiRequest({ uiId: "confirm-command", method: "confirm", title: "Review", message: details });
check("确认框同时呈现标题、命令、理由（纯文本）", domText(uiBox).includes("Review") && domText(uiBox).includes(details));
dismissUiRequest("confirm-command");
check("其他客户端已答后移除对应卡片", uiBox.hidden === true);
window.isSecureContext = false;
renderUiRequest({ uiId: "unsafe", method: "input", sensitive: true });
check("不安全网页拒绝收集敏感输入", !inputEl() && domText(uiBox).includes(t("uiRequest.secureRequired")));
clearUiRequests();
window.isSecureContext = true;
renderUiRequest({ uiId: "changed", method: "input", sensitive: true });
const beforeSwitch = fetchCalls.length;
state.sessionId = "another-session";
clickPrimary();
await flush();
check("旧对话框不能发给切换后的会话", fetchCalls.length === beforeSwitch);
clearUiRequests();

log(failures === 0 ? "UI-REQUEST-MASKED: OK" : `UI-REQUEST-MASKED: ${failures} FAIL`);
process.exit(failures === 0 ? 0 : 1);
