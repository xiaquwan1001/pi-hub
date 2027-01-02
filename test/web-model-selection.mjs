#!/usr/bin/env node
// 已存在会话的模型/强度选择器选中项：等于全局默认也落具体项，不在列表补当前项；草稿新会话才用「默认」项。
// 取真实 `session-model-meta.js` + 最小 DOM 打桩（无浏览器、无服务端）。
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB = path.join(ROOT, "packages", "web");

function createOption(text = "", value = "") {
  return { tagName: "OPTION", textContent: String(text), value: String(value), dataset: {}, selected: false };
}

function createSelect(id) {
  const children = [];
  const el = {
    id,
    tagName: "SELECT",
    children,
    dataset: {},
    attrs: {},
    addEventListener(type, fn) { el[type] = fn; },
    _value: "",
    textContent: "",
    get options() {
      return children;
    },
    set textContent(v) {
      children.length = 0;
      el._value = "";
      el._text = String(v ?? "");
    },
    get textContent() {
      return el._text ?? "";
    },
    append(...nodes) {
      for (const node of nodes) if (node) children.push(node);
    },
    querySelector(selector) {
      if (selector === 'option[data-current="1"]') return children.find((o) => o.dataset.current === "1") ?? null;
      if (selector === 'option[value=""]') return children.find((o) => o.value === "") ?? null;
      return null;
    },
    closest() {
      return null;
    },
    setAttribute(name, val) {
      el.attrs[name] = String(val);
    },
    get value() {
      return el._value;
    },
    set value(v) {
      const raw = String(v ?? "");
      el._value = children.some((o) => o.value === raw) ? raw : "";
    },
  };
  return el;
}

const elements = new Map();
const elementOf = (id) => {
  if (!elements.has(id)) {
    const el = createSelect(id);
    if (id === "session-model-meta") {
      Object.assign(el, { hidden: true, htmlFor: "", title: "" });
    } else if (id === "composer-model-toggle") {
      el.checked = false;
    }
    elements.set(id, el);
  }
  return elements.get(id);
};

globalThis.Option = function Option(text, value) {
  return createOption(text, value);
};
globalThis.document = {
  getElementById: (id) => elementOf(id),
  addEventListener(type, fn) { this[type] = fn; },
  createElement: (tag) => (String(tag).toLowerCase() === "option" ? createOption() : { tagName: String(tag).toUpperCase(), dataset: {}, children: [], append() {} }),
  querySelector: () => null,
  documentElement: { classList: { contains: () => false }, lang: "" },
};

const { state } = await import(pathToFileURL(path.join(WEB, "state.js")).href);
const ui = await import(pathToFileURL(path.join(WEB, "session-model-meta.js")).href);

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const modelSelect = elementOf("model-select");
const thinkingSelect = elementOf("thinking-select");
const metaEl = elementOf("session-model-meta");

function resetBase({ sessionId = "s1" } = {}) {
  state.sessionId = sessionId;
  state.session = sessionId ? { id: sessionId, model: "prov/m1" } : null;
  state.items = [];
  state.models = [{ provider: "prov", id: "m1", name: "Model One" }];
  state.defaultModel = "m1";
  state.defaultLevel = "low";
  state.levels = ["off", "low", "high"];
  state.defaultLevels = ["off", "low", "high"];
  state.level = "low";
  state.pendingLevel = "";
  state.pendingModel = "";
  ui.resetSessionModelUi({ expanded: true });
  state.sessionId = sessionId;
  if (sessionId) state.session = { id: sessionId, model: "prov/m1" };
  modelSelect.options.length = 0;
  modelSelect.append(createOption("默认（prov/m1）", ""), createOption("Model One", "prov/m1"));
  modelSelect._value = "";
  thinkingSelect.textContent = "";
}

// 1) 已打开已有会话：模型/档位都等于全局默认，也必须选中具体项（不能停在「默认（…）」第一行）
resetBase();
ui.selectSessionModel(modelSelect, "prov/m1");
check("已有会话模型等于默认也选中具体模型项", modelSelect.value === "prov/m1", `value=${modelSelect.value}`);
ui.renderThinkingOptions(["off", "low", "high"], "low");
check("已有会话强度等于默认也选中具体档位项", thinkingSelect.value === "low", `value=${thinkingSelect.value}`);
state.level = "low";
state.session = { id: "s1", model: "prov/m1" };
ui.renderSessionModelMeta();
check(
  "顶栏已有会话展示具体模型/档位（不显示「默认（…）」）",
  metaEl.textContent.includes("prov/m1") && metaEl.textContent.includes("低") && !metaEl.textContent.includes("默认"),
  metaEl.textContent,
);

// 2) 不在列表的档位/模型补当前项并选中
ui.renderThinkingOptions(["off", "high"], "low");
const currentLevel = [...thinkingSelect.options].find((o) => o.value === "low");
check("强度不在列表时补当前项并选中", thinkingSelect.value === "low" && Boolean(currentLevel) && currentLevel.textContent === "低");
ui.selectSessionModel(modelSelect, "other/m9");
const currentModel = [...modelSelect.options].find((o) => o.dataset.current === "1");
check("模型不在列表时补当前项并选中", modelSelect.value === "other/m9" && Boolean(currentModel) && currentModel.textContent.includes("不在列表"));

// 3) live 推送 thinking_level 落到对应具体项
ui.applyThinkingLevel("high");
check("applyThinkingLevel 选中具体档位项", thinkingSelect.value === "high", `value=${thinkingSelect.value}`);

// 4) 草稿新会话才用「默认」项（空/等于默认 → value=""）
resetBase({ sessionId: null });
state.pendingLevel = "low";
ui.renderThinkingOptions(["off", "low", "high"], "low");
check("草稿强度等于默认时用默认项", thinkingSelect.value === "", `value=${thinkingSelect.value}`);
state.pendingLevel = "high";
ui.renderThinkingOptions(["off", "low", "high"], "high");
check("草稿选了非默认档位时落具体项", thinkingSelect.value === "high", `value=${thinkingSelect.value}`);

// 4) 真实设置绑定 + 网络桩。默认值和草稿、live 选择相互独立；失败、权限与旧版降级。
const panel = await import(pathToFileURL(path.join(WEB, "session-defaults.js")).href);
const model = elementOf("settings-default-model");
const level = elementOf("settings-default-level");
const status = elementOf("settings-default-status");
const change = (el, value) => { el.value = value; return el.change({ target: el }); };
let prefs = { defaultModel: null, defaultThinkingLevel: null };
const defaults = () => ({ ...prefs, model: prefs.defaultModel || "prov/m1", level: prefs.defaultThinkingLevel || "low", levels: ["off", "low", "high"] });
const writes = [];
let fail = null;
let delay = null;
globalThis.fetch = async (url, options) => {
  if (url === "/v1/models") return Response.json({ models: [{ provider: "prov", id: "m1" }, { provider: "other", id: "group/m1" }] });
  if (url === "/v1/thinking") return delay ?? Response.json(defaults());
  if (url !== "/v1/settings/session-defaults" || options.method !== "POST") throw new Error(`unexpected ${url}`);
  const body = JSON.parse(options.body);
  writes.push(body);
  if (fail) return Response.json({ error: { message: "rejected", code: fail } }, { status: 403 });
  prefs = { ...prefs, ...body };
  return Response.json(defaults());
};
panel.bindSessionDefaults();
resetBase({ sessionId: null });
state.pendingLevel = "high";
state.pendingModel = "prov/m1";
// Huawei WebView 11.1.2：启动加载模型和打开设置都不能依赖 ES2022 Object.hasOwn。
const hasOwn = Object.hasOwn;
try {
  Object.hasOwn = undefined;
  await panel.loadSessionDefaults();
  check("旧 WebView 可加载模型并显示新会话默认值", state.supportsSessionDefaults && !elementOf("settings-session-defaults").hidden);
} finally {
  Object.hasOwn = hasOwn;
}
check("跟随 pi 时显示空选项而非写死当前值", model.value === "" && level.value === "" && model.options.length === 3 && !model.disabled);
let resolveOld;
const old = Response.json(defaults());
delay = new Promise((resolve) => { resolveOld = resolve; });
const stale = ui.loadModels();
const saving = change(model, "other/group/m1");
check("保存期间两个控件只读", model.disabled && level.disabled);
await saving;
resolveOld(old);
await stale;
delay = null;
check("只发送被改的模型，旧请求不覆盖新值", JSON.stringify(writes[0]) === '{"defaultModel":"other/group/m1"}' && state.defaultModel === "other/group/m1");
await change(level, "off");
await panel.loadSessionDefaults();
check("重新打开保留覆盖，草稿临时选择不变", model.value === "other/group/m1" && level.value === "off" && state.defaultLevel === "off" && state.pendingModel === "prov/m1" && state.pendingLevel === "high" && thinkingSelect.value === "high");
state.sessionId = "s1";
state.session = { id: "s1", model: "prov/m1" };
ui.selectSessionModel(modelSelect, "prov/m1");
ui.applyThinkingLevel("high");
await change(model, "");
check("单独恢复模型，不清除档位", writes.at(-1).defaultModel === null && state.defaultModel === "prov/m1" && state.defaultLevel === "off");
await change(level, "");
check("恢复 pi 不切换已有会话", writes.at(-1).defaultThinkingLevel === null && state.defaultLevel === "low" && state.level === "high" && modelSelect.value === "prov/m1" && thinkingSelect.value === "high");
delay = Response.json({ ...defaults(), model: null, defaultModel: "gone/missing" });
await panel.loadSessionDefaults();
delay = null;
check("模型不可确认时保留配置并提示，不把它误报为生效项", model.value === "gone/missing" && !model.disabled &&
  state.defaultModel === null && elementOf("settings-default-effective").textContent.includes("pi"));
await change(model, "");
check("模型已移除也能单独恢复跟随 pi", writes.at(-1).defaultModel === null && model.value === "");
fail = "invalid_settings";
await change(level, "high");
check("保存失败回滚并提示", level.value === "" && !level.disabled && status.textContent.includes("rejected") && state.defaultLevel === "low");
fail = "operator_required";
await change(model, "other/group/m1");
check("无 operator 授权时只读", model.disabled && level.disabled && model.value === "" && status.textContent.includes("operator"));
prefs = {};
await panel.loadSessionDefaults();
check("旧服务端无配置字段时不显示可写设置", elementOf("settings-session-defaults").hidden && !state.supportsSessionDefaults);

// 长期开着同一个页面：展开浏览器模型栏 / 薄壳 ＋ 面板、直接使用下拉框时读新目录。
resetBase();
ui.selectSessionModel(modelSelect, "prov/m1");
globalThis.addEventListener = () => {};
const composer = await import(pathToFileURL(path.join(WEB, "composer.js")).href);
composer.bindComposer();
const toggle = elementOf("composer-model-toggle");
const plus = elementOf("composer-panel-toggle");
const requests = [];
let catalog = [...state.models, { provider: "prov", id: "new/model", name: "New" }];
let pending;
globalThis.fetch = async (url, { method }) => {
  requests.push([method, url]);
  return pending ?? Response.json({ models: catalog });
};
toggle.checked = false;
await toggle.change();
check("收起模型栏不发请求", requests.length === 0);
toggle.checked = true;
await toggle.change();
check("展开模型栏即补新模型，保持已有会话选项", modelSelect.options.some((o) => o.value === "prov/new/model") && modelSelect.value === "prov/m1");
const original = modelSelect.options[1];
await Promise.all([modelSelect.pointerdown(), modelSelect.focus()]);
check("同次点按合并读取，目录未变不重建原生选项", requests.length === 2 && original === modelSelect.options[1]);
let release;
pending = new Promise((resolve) => { release = resolve; });
plus.checked = true;
const opening = plus.change();
state.sessionId = null;
state.pendingModel = "prov/new/model";
state.pendingLevel = "high";
catalog = [...catalog, { provider: "prov", id: "mobile" }];
release(Response.json({ models: catalog }));
await opening;
check("＋ 面板刷新晚到按最新草稿恢复，不切模型或强度", modelSelect.value === state.pendingModel && state.pendingLevel === "high" && modelSelect.options.some((o) => o.value === "prov/mobile"));
pending = Response.json({}, { status: 403 });
await modelSelect.pointerdown();
check("刷新失败保留原列表与选择", modelSelect.options.length === 4 && modelSelect.value === "prov/new/model");
pending = null;
catalog = [{ provider: "prov", id: "m1" }];
document.visibilityState = "visible";
await document.visibilitychange();
check("恢复前台刷新，已移除的草稿选择仍明确标注", modelSelect.value === "prov/new/model" && modelSelect.options.some((o) => o.dataset.current === "1"));
check("后台刷新只读模型列表", requests.length === 5 && requests.every(([method, url]) => method === "GET" && url === "/v1/models"));

// 切会话预取，不轮询，不用每次切换都联网。
const now = Date.now;
try {
  const later = now() + 60_000;
  Date.now = () => later;
  catalog = [...state.models, { provider: "prov", id: "prefetched" }];
  ui.resetSessionModelUi();
  await new Promise((resolve) => setImmediate(resolve));
  ui.resetSessionModelUi();
  check("旧页面切换会话预取，快速连切不重复", requests.length === 6 && modelSelect.options.some((o) => o.value === "prov/prefetched"));
} finally {
  Date.now = now;
}

// 手动选中后、POST 确认前，目录更新不能把选项改回上一个模型。
resetBase();
catalog = [...state.models, { provider: "prov", id: "next" }];
await toggle.change();
const switching = new Promise((resolve) => { release = resolve; });
globalThis.fetch = async (url) => url === "/v1/models" ? Response.json({ models: catalog }) : switching;
const changed = change(modelSelect, "prov/next");
catalog.push({ provider: "prov", id: "late" });
await modelSelect.focus();
check("切换模型在途时，刷新不覆盖用户点选", modelSelect.value === "prov/next" && state.session.model === "prov/m1");
release(Response.json({ model: "prov/next" }));
check("切换成功后仍选中目标模型", await changed && state.session.model.id === "next" && modelSelect.value === "prov/next");

console.log(failures === 0 ? "WEB-MODEL-SELECTION: OK" : `WEB-MODEL-SELECTION: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
