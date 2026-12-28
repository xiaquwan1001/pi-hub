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

console.log(failures === 0 ? "WEB-MODEL-SELECTION: OK" : `WEB-MODEL-SELECTION: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
