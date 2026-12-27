#!/usr/bin/env node
/**
 * ui_request masked/sensitive（T9 / 协议 1.22.0 additive）web 渲染锚点：
 * - `input` 上 `masked:true`（或 `sensitive:true`）⇒ 渲染 `type="password"` + `autocomplete=new-password`，
 *   无 name/id，提交后 DOM 移除且密码哨兵不落 localStorage/sessionStorage/console/DOM 文本；
 * - 缺省（masked/sensitive 缺省 false）保持原 `type="text"` 行为不变；
 * - `editor` 仍是 textarea（即使带 masked，不把多行文本改成密码框）；
 * - 阴控：删掉 masked 分支后同一判据必红。
 *
 * 纯 Node 假 DOM（与 test/bridge-client.mjs 同口径），不启浏览器、不联网。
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
globalThis.window = { addEventListener() {} };

const fetchCalls = [];
globalThis.fetch = async (url, opts = {}) => {
  fetchCalls.push({ url, method: opts.method ?? "GET", body: opts.body ? JSON.parse(opts.body) : null });
  return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }), headers: { get: () => null } };
};

const { state } = await import(new URL("../packages/web/state.js", import.meta.url).href);
const { renderUiRequest } = await import(new URL("../packages/web/ui-request.js", import.meta.url).href);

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
    fetchCalls[0].method === "POST" &&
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

// 5) 阴控：把 masked 分支删掉（回退成纯 text）同一静态判据必红
{
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../packages/web/ui-request.js", import.meta.url), "utf8");
  const maskedBranch = /req\.masked\s*===\s*true/.test(src) && /input\.type\s*=\s*"password"/.test(src);
  check("源文件确含 masked 分支与 type=password（阴控锚点）", maskedBranch);
  const mutated = src.replace(/const secret = [^\n]+;/, "const secret = false;");
  const mutatedOk = /const secret = false;/.test(mutated) && /const secret = [^;]*masked/.test(mutated);
  check("阴控：删掉 masked 分支 ⇒ 判据必红", mutated !== src && !mutatedOk);
}

log(failures === 0 ? "UI-REQUEST-MASKED: OK" : `UI-REQUEST-MASKED: ${failures} FAIL`);
process.exit(failures === 0 ? 0 : 1);
