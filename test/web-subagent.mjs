#!/usr/bin/env node
/**
 * 子代理只读会话页的纯逻辑门（subagent-visibility-r1 lane W；dispatch-r4 W3 扩「同级切换」）。
 *
 * 判据：
 *   1. `subagentRunHeader` 三态（running / complete / failed）+ `alive`：
 *      标题/状态/失败原因/`childSessionId` 全部按服务端字段来，不猜、不编；
 *   2. `subagentChildItems` = 主聊天那一套渲染项（`historyToItems`）：块序按 `blocks[].index`
 *      —— 不是到达序，工具卡按 `toolCallId` 配对并能看到输出；
 *   3. 阴性控制：failed 的 `failureReason` 置空后不得编造原因；把 `blocks[]` 的到达序颠倒后
 *      块序仍必须按 index 排（若实现改成「按到达序」这两组断言必须判红）。
 *
 * W3 新增（`gh` 无关，node 纯逻辑 + 极简 DOM/定时器/`fetch` 桩）：
 *   A. 纯函数：`steerPlan` 四态（能力位缺失 / 为空 / 含位 / 夹坏值）、`subagentSwitchRows`、
 *      `subagentSwitchPlan`（unknown_run / already_open / no_child_session / ok 的四个开关）；
 *   B. 行为（真模块 + DOM 桩）：a→b **一次点击**就地换正文——`GET /v1/sessions/<b>/history` 恰好发一次、
 *      旧 `setTimeout` 已清（在跑定时器仍只有 1 个）、世代号 +1（晚到的 a 响应不许画进 b 的正文）、
 *      层不关不重进（`hidden` 没被写成 true）、正文回顶、`state.sessionId` 不动、退出清全部轮询；
 *   C. 静态不变量：两栏同屏（`#subagent-view-list` 在 `#subagent-view-body` 之前）、窄屏列表横滑、
 *      切换路径里没有 `closeChildSession()`/`openChildSession()`、steer 的写请求只有一条。
 *
 * dispatch-r6 W2（web 端启用 steer）：`caps` 含 `subagent-steer` 才可用——
 *   D. 纯函数：`steerUiState`（caps 缺/空/含位 + 选中行 + 文本）、`steerResultText`（202+
 *      `409 not_alive` / `409 server_no_steer` / `400 invalid_text` / `404 unknown_run` + 表外）；
 *   E. 行为：caps 含位 ⇒ 输入框可用、打字后可点、连点两下只发**一次**
 *      `POST /v1/subagents/<runId>/steer`（body = `{session, text}`）；202 ⇒ 提示 + 清空；
 *      四个失败码各自落行内文案；caps 缺 ⇒ 保持 disabled 且点了也不发请求（旧服务端外观不动）。
 *
 * `--selftest`（阴性控制，规则 30）：把关键实现改回旧形状（①就地换正文改回
 * `closeChildSession()+openChildSession()` ②不清旧轮询 ③去掉世代号守卫 ④删 caps 门（`hasSteerCapability`
 * 恒真）⑤``steerUiState`` 永远 disabled ⑥状态码文案表删一条 ⑦去掉 busy 门），同一套断言必须判红。
 * 改源码副本在临时目录，不碰仓库文件。
 *
 * 与服务端的关系：`agents[]` 的 `childSessionId`/`alive` 由 lane S 的 `GET /v1/subagents` 给（hub v0.35.1）。
 * 用法：node test/web-subagent.mjs [--selftest]（无外部依赖，node 纯逻辑）
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { subagentChildItems, subagentRunHeader } from "../packages/web/model.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB = path.resolve(ROOT, "packages", "web");
const read = (rel) => fs.readFileSync(path.join(rel.startsWith("web/") ? WEB : ROOT, rel.replace(/^web\//, "")), "utf8");
const SELFTEST = process.argv.includes("--selftest");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

// ---------- 1) 页头三态 ----------
const running = subagentRunHeader({
  runId: "aaaa1111-2222",
  label: "r1 W 子代理页",
  agent: "worker",
  state: "running",
  toolCount: 38,
  turnCount: 23,
  durationMs: 65_000,
  alive: true,
  childSessionId: "01a248f5-eb99-767c-a52b-a39162540514",
});
check("running：标题 = 行 label（与面板同源）", running.title === "r1 W 子代理页", running.title);
check("running：meta = agent · 时长 · 工具 · 轮次（面板行同序）", running.meta === "worker · 1m05s · 工具 38 次 · 23 轮", running.meta);
check("running：state 原样、不 failed、无失败原因", running.state === "running" && running.failed === false && running.failure === "");
check("running：childSessionId 透传 + alive 为真", running.childSessionId === "01a248f5-eb99-767c-a52b-a39162540514" && running.alive === true);
check("running：agent 单列给出（页头要写「子代理 · <agent> · <state>」）", running.agent === "worker");

const complete = subagentRunHeader({
  runId: "bbbb3333-4444",
  label: "复核",
  agent: "reviewer",
  state: "complete",
  toolCount: null,
  turnCount: 4,
  durationMs: 1_500,
  alive: false,
  childSessionId: "child-b",
  // 完成后的残留原因（服务端 failureReasonOf 已滤，但客户端也得自己滤）
  failureReason: "旧残留",
});
check("complete：failed=false 且原因不显示（哪怕字段还在）", complete.failed === false && complete.failure === "", complete.failure);
check("complete：alive=false（不轮询）", complete.alive === false);
check("complete：meta 与 subagentRow 完全同口径（toolCount=null 不冒充 0、不显示工具段）", complete.meta === "reviewer · 1.5s · 4 轮", complete.meta);

const failed = subagentRunHeader({
  runId: "cccc5555-6666",
  label: "崩了",
  agent: "worker",
  state: "failed",
  toolCount: 2,
  turnCount: 1,
  durationMs: 320,
  failureReason: "model 429",
  alive: false,
  childSessionId: "child-c",
});
check("failed：failed=true 且带失败原因", failed.failed === true && failed.failure === "model 429", failed.failure);
check("failed：childSessionId 仍可打开（失败也要能看过程）", failed.childSessionId === "child-c");

// 阴性控制 1：failed 但 failureReason 置空 ⇒ failure 必须是空串（谁在这里回退成 state 文案就判红）
const failedBlank = subagentRunHeader({
  runId: "cccc5555-6666",
  label: "崩了",
  agent: "worker",
  state: "failed",
  failureReason: "   ",
  childSessionId: "child-c",
});
check("阴性控制：failed 且原因为空 ⇒ failure 为空（不编造原因）", failedBlank.failed === true && failedBlank.failure === "");

// 解析不到子会话：childSessionId 必须是 null（面板据此不可点），不许拿 runId 冒充
const noChild = subagentRunHeader({ runId: "dddd7777-8888", label: "x", agent: "worker", state: "running", childSessionId: null });
check("childSessionId 为 null ⇒ header 给 null（不拿 runId 冒充会话 id）", noChild.childSessionId === null);
check("childSessionId 非字符串 ⇒ 同样是 null", subagentRunHeader({ state: "running", childSessionId: 42 }).childSessionId === null);
check("坏入参不抛（null / undefined）", subagentRunHeader(null).state === "unknown" && subagentRunHeader(undefined).title === "");

// ---------- 2) 子会话历史 → 渲染项（同一套块模型） ----------
// 夹具：与 test/web-model.mjs 同一格式（`/history` 的 messages：内容块的 index 是 content[] 真序）
const history = [
  { entryId: "u1", role: "user", text: "跑一下子代理", ts: "t0" },
  {
    entryId: "a1",
    role: "assistant",
    // 到达序故意打乱（2/0/1）：块序必须由 index 决定，不是到达序
    blocks: [
      { type: "text", index: 2, text: "结果是 42" },
      { type: "thinking", index: 0, text: "先算一下" },
      { type: "toolCall", index: 1, id: "T1", name: "bash", args: { command: "echo 42" } },
    ],
    model: "ustc-dsf",
    ts: "t1",
  },
  { entryId: "r1", role: "toolResult", toolName: "bash", toolCallId: "T1", text: "42", isError: false, durationMs: 12 },
  { entryId: "a2", role: "assistant", text: "结论：42", ts: "t2" },
];

const items = subagentChildItems(history);
check("item 数 = 用户/助手消息数（toolResult 并回卡片，不单独成条）", items.length === 3, String(items.length));
check("用户消息保留", items[0]?.role === "user" && items[0]?.text === "跑一下子代理");
check("入口带 entryId（与主聊天一致）", items[0]?.entryId === "u1" && items[1]?.entryId === "a1");

const order = items[1].blocks.map((b) => b.kind).join(",");
check("块序 = blocks[].index（思考 → 工具 → 正文）", order === "thinking,toolCall,text", order);
check("工具卡按 tool_use.id 挂在块位置", items[1].blocks[1].tool?.id === "T1" && items[1].blocks[1].tool?.name === "bash");
check("toolResult 并回卡片（输出可见、已收口）", items[1].tools.get("T1")?.preview === "42" && items[1].tools.get("T1")?.state === "done");
check("卡片带耗时", items[1].tools.get("T1")?.durationMs === 12);
check("正文由块聚合而来（与 blocks 同源）", items[1].text === "结果是 42", items[1].text);
check("第二条助手消息各自成 item（不跨 message 合并）", items[2].blocks.map((b) => b.kind).join(",") === "text");

// 阴性控制 2：把到达序整体颠倒——仍必须按 index 得到同一块序（按到达序排队就判红）
const reversedArrival = history.map((m, i) =>
  i === 1 ? { ...m, blocks: [...m.blocks].reverse() } : m,
);
const reversedOrder = subagentChildItems(reversedArrival)[1].blocks.map((b) => b.kind).join(",");
check("阴性控制：blocks 到达序颠倒后块序不变（按到达序会判红）", reversedOrder === "thinking,toolCall,text", reversedOrder);

// 空/坏入参：给空数组，不抛、不造一条假消息
check("空历史给空数组", subagentChildItems(undefined).length === 0 && subagentChildItems(null).length === 0);
check("非数组入参不抛", subagentChildItems("nope").length === 0);
check("孤立 toolResult（没有宿主卡片）不产生消息", subagentChildItems([{ role: "toolResult", toolCallId: "zzz", text: "x" }]).length === 0);

// ---------- 3) W3 夹具：本会话的 agents[] ----------
const agentA = {
  runId: "run-a",
  label: "子代理 A",
  agent: "worker",
  state: "running",
  toolCount: 3,
  turnCount: 7,
  durationMs: 5_000,
  alive: true,
  childSessionId: "child-a",
};
const agentB = {
  runId: "run-b",
  label: "子代理 B",
  agent: "reviewer",
  state: "running",
  toolCount: 1,
  turnCount: 2,
  durationMs: 900,
  alive: true,
  childSessionId: "child-b",
};
/** 子会话文件还没落盘的行：可列出、不可点。 */
const agentC = { runId: "run-c", label: "子代理 C", agent: "worker", state: "running", alive: true, childSessionId: null };
/** 已收工的行：不再是 alive（不轮询）。 */
const agentD = { runId: "run-d", label: "子代理 D", agent: "reviewer", state: "complete", turnCount: 4, alive: false, childSessionId: "child-d" };
const SESSION_AGENTS = [agentA, agentB, agentC, agentD];

// ---------- 4) DOM / 定时器 / fetch 桩（行为断言用；只够本模块用，不是浏览器） ----------
// dispatch-r15 W-SUB：补上了「真树」所需的最小 DOM（append/insertBefore/remove/firstChild/nextSibling/
// 真 classList/style/open），因为折叠记忆、只读图钉、滚动隔离都要**真渲染一帧**才算证据。
const nodes = new Map();
function createEl(id = "") {
  const el = {
    id,
    hidden: false,
    _text: "",
    title: "",
    tabIndex: -1,
    className: "",
    value: "",
    disabled: undefined,
    placeholder: "",
    open: false,
    innerHTML: "",
    style: {},
    parentNode: null,
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    dataset: {},
    attrs: {},
    children: [],
    listeners: {},
    append(...kids) {
      for (const kid of kids) {
        if (kid == null) continue;
        if (kid.parentNode) kid.remove();
        kid.parentNode = this;
        this.children.push(kid);
      }
    },
    insertBefore(kid, ref) {
      if (kid == null) return kid;
      if (kid.parentNode) kid.remove();
      const at = ref ? this.children.indexOf(ref) : -1;
      kid.parentNode = this;
      if (at < 0) this.children.push(kid);
      else this.children.splice(at, 0, kid);
      return kid;
    },
    remove() {
      const parent = this.parentNode;
      if (!parent) return;
      const at = parent.children.indexOf(this);
      if (at >= 0) parent.children.splice(at, 1);
      this.parentNode = null;
    },
    get firstChild() {
      return this.children[0] ?? null;
    },
    get nextSibling() {
      const parent = this.parentNode;
      if (!parent) return null;
      const at = parent.children.indexOf(this);
      return at >= 0 ? parent.children[at + 1] ?? null : null;
    },
    getBoundingClientRect() {
      return { top: 0, bottom: 0, left: 0, right: 0, height: 0, width: 0 };
    },
    setAttribute(name, value) {
      this.attrs[name] = String(value);
    },
    removeAttribute(name) {
      delete this.attrs[name];
    },
    focus() {},
    closest() {
      return null;
    },
    querySelector() {
      return null;
    },
    addEventListener(type, fn) {
      (this.listeners[type] ||= []).push(fn);
    },
  };
  // 真 classList（按 className 分词）：`isFoldElement` / `resolveFoldOpen` 都读它做判断。
  const tokens = () => String(el.className || "").split(/\s+/).filter(Boolean);
  el.classList = {
    add(...names) {
      const set = new Set(tokens());
      names.forEach((name) => set.add(name));
      el.className = [...set].join(" ");
    },
    remove(...names) {
      const set = new Set(tokens());
      names.forEach((name) => set.delete(name));
      el.className = [...set].join(" ");
    },
    toggle(name, force) {
      const set = new Set(tokens());
      const want = force === undefined ? !set.has(name) : Boolean(force);
      if (want) set.add(name);
      else set.delete(name);
      el.className = [...set].join(" ");
      return want;
    },
    contains: (name) => tokens().includes(name),
  };
  // 真 DOM 的 textContent：赋值清子节点，读取拼接子树（断言「正文里有没有某段字」要真口径）
  Object.defineProperty(el, "textContent", {
    get() {
      return this._text + this.children.map((child) => child?.textContent ?? "").join("");
    },
    set(value) {
      this._text = String(value ?? "");
      for (const child of this.children) child.parentNode = null;
      this.children.length = 0;
    },
  });
  return el;
}
/** 在桩树里找第一个满足谓词的节点（真渲染的断言用；不依赖 querySelector）。 */
function walk(root, pred, out = []) {
  if (!root) return out;
  if (pred(root)) out.push(root);
  for (const child of root.children ?? []) walk(child, pred, out);
  return out;
}
/** 渲染后的节点树里唯一的类名命中（折叠卡 / 过程组 / 工具图钉）。 */
const byClass = (root, name) => walk(root, (el) => el.classList?.contains?.(name) ?? false);
const node = (id) => {
  if (!nodes.has(id)) nodes.set(id, createEl(id));
  return nodes.get(id);
};
const viewNode = node("subagent-view");
let viewHiddenWrites = [];
Object.defineProperty(viewNode, "hidden", {
  get() {
    return this._hidden ?? false;
  },
  set(value) {
    viewHiddenWrites.push(value);
    this._hidden = value;
  },
});

const calls = [];
/** 每次 `fetch` 的完整请求（`calls` 只有 URL；这里要判方法/body）。 */
const requests = [];
const pendingFetches = new Map();
let fetchMode = "auto";
/**
 * 响应用 (`respond(url, opts) → {status, body}`)：默认 200 `{messages:[]}`（子会话历史），
 * steer 场景自己改成 202 / 四个失败码。注意 `net.js#request` 只认 `ok/status/text()`。
 */
let respond = () => ({ status: 200, body: { messages: [] } });
const timers = new Set();
/** document 级监听也记下来：Esc（内层先消费）要真派发一次才算行为证据。 */
const docListeners = {};
const fireDocument = (type, event = {}) => {
  for (const fn of [...(docListeners[type] ?? [])]) fn({ preventDefault() {}, ...event });
};
globalThis.document = {
  // 模块只按 id 取这几块固定节点：任何 id 都给一个桩，免得改一处 DOM 就 NPE
  getElementById: (id) => node(id),
  createElement: () => createEl(),
  createDocumentFragment: () => createEl("#fragment"),
  addEventListener(type, fn) {
    (docListeners[type] ||= []).push(fn);
  },
  removeEventListener(type, fn) {
    docListeners[type] = (docListeners[type] ?? []).filter((item) => item !== fn);
  },
};
/** 旁路渲染不该进父会话锚通道：rAF 桩只排队不执行（队列长度就是证据）。 */
const rafQueue = [];
globalThis.requestAnimationFrame = (fn) => {
  rafQueue.push(fn);
  return rafQueue.length;
};
/** 剪贴板桩（复制代理 / 复制全文用）。 */
const clipboardWrites = [];
Object.defineProperty(globalThis, "navigator", {
  value: {
    clipboard: {
      writeText: async (value) => {
        clipboardWrites.push(String(value));
      },
    },
  },
  configurable: true,
  writable: true,
});
globalThis.window = { matchMedia: () => ({ matches: false }) };
globalThis.fetch = (urlPath, opts = {}) => {
  const url = String(urlPath);
  calls.push(url);
  requests.push({ url, method: opts.method ?? "GET", body: opts.body ?? null });
  if (fetchMode === "manual") {
    return new Promise((resolve, reject) => pendingFetches.set(url, { resolve, reject }));
  }
  const { status, body } = respond(url, opts);
  return Promise.resolve({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body ?? null) });
};
// 定时器换成可计数的桩：不真跑（只关心「在跑的有几个 / 旧的是否已清」）
globalThis.setTimeout = (fn, ms) => {
  const handle = { fn, ms };
  timers.add(handle);
  return handle;
};
globalThis.clearTimeout = (handle) => {
  timers.delete(handle);
};

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** 每个场景/每个 mutant 之间把桩位清干净（模块自己是新实例）。 */
function resetHarness() {
  calls.length = 0;
  requests.length = 0;
  pendingFetches.clear();
  timers.clear();
  viewHiddenWrites = [];
  respond = () => ({ status: 200, body: { messages: [] } });
  // 节点表原地清空（断言里拿着的 body/list 引用在下一个场景还得是同一块）。
  // listeners 也要清：mutant 是新模块实例，但节点对象是共享的——不清理会把上一个实例的
  // steer 点击处理器留着（一下点击发两次请求，断言就永远不可信）。
  for (const el of nodes.values()) {
    el._hidden = false;
    el._text = "";
    el.parentNode = null;
    for (const child of el.children) child.parentNode = null;
    el.children.length = 0;
    el.className = "";
    el.title = "";
    el.dataset = {};
    el.attrs = {};
    el.listeners = {};
    el.value = "";
    el.disabled = undefined;
    el.placeholder = "";
    el.open = false;
    el.innerHTML = "";
    el.style = {};
    el.scrollTop = 0;
    el.scrollHeight = 0;
    el.clientHeight = 0;
  }
  for (const key of Object.keys(docListeners)) delete docListeners[key];
  rafQueue.length = 0;
  clipboardWrites.length = 0;
  fetchMode = "auto";
}

/** 触发一个桩元素的监听（真 DOM 里 disabled 不会再派发，但这里要证「客户端门也挡住了」）。 */
function fire(el, type, event = {}) {
  for (const fn of el.listeners[type] ?? []) fn({ preventDefault() {}, ...event });
}

const steerRequests = () => requests.filter((req) => req.url.includes("/steer"));

const callsFor = (childId) => calls.filter((url) => url.includes(`/v1/sessions/${childId}/history`)).length;

// ---------- 5) 断言：纯函数（对任意一份 subagent.js 跑同一套） ----------
/**
 * @param {any} sub `web/subagent.js`（真实实现，或 --selftest 的坏实现）
 * @returns {Array<{name:string, ok:boolean, detail?:string}>}
 */
function pureAssertions(sub) {
  const results = [];
  const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });

  // ---- steerPlan 四态 ----
  const steerMissing = sub.steerPlan({ runId: "run-a", text: "继续" });
  check("steerPlan ①：能力位缺失 ⇒ server_no_steer", steerMissing.ok === false && steerMissing.reason === "server_no_steer", JSON.stringify(steerMissing));
  const steerEmpty = sub.steerPlan({ capabilities: [], runId: "run-a", text: "继续" });
  check("steerPlan ②：能力位为空 ⇒ server_no_steer", steerEmpty.ok === false && steerEmpty.reason === "server_no_steer", JSON.stringify(steerEmpty));
  const steerOn = sub.steerPlan({ capabilities: ["subagent-resume", "subagent-steer"], runId: "run-a", session: "parent-1", text: " 继续 " });
  check(
    "steerPlan ③：能力位含 subagent-steer ⇒ 带 path 的计划（POST + text 去空白）",
    steerOn.ok === true && steerOn.method === "POST" && steerOn.path === "/v1/subagents/run-a/steer" && steerOn.body?.text === "继续",
    JSON.stringify(steerOn),
  );
  check(
    "steerPlan ③-second：body = PLAN §2.1 的线格式 {session, text}（父会话 id 不能漏）",
    steerOn.ok === true && steerOn.body?.session === "parent-1" && Object.keys(steerOn.body ?? {}).join(",") === "session,text",
    JSON.stringify(steerOn.body),
  );
  const steerJunk = sub.steerPlan({ capabilities: ["x", 42, null, { name: "subagent-steer" }], runId: "run-a", session: "parent-1", text: "继续" });
  check("steerPlan ④：能力位夹坏值/对象冒充 ⇒ 不认，仍 server_no_steer", steerJunk.ok === false && steerJunk.reason === "server_no_steer", JSON.stringify(steerJunk));
  check("steerPlan：无 runId ⇒ unknown_run", sub.steerPlan({ capabilities: ["subagent-steer"], session: "p", runId: "  ", text: "x" }).reason === "unknown_run");
  check("steerPlan：会话缺失 ⇒ invalid_session（与服务端 400 invalid_session 同口径）", sub.steerPlan({ capabilities: ["subagent-steer"], runId: "r", text: "x" }).reason === "invalid_session");
  check("steerPlan：文本为空 ⇒ empty_text", sub.steerPlan({ capabilities: ["subagent-steer"], session: "p", runId: "r", text: "   " }).reason === "empty_text");
  check("steerPlan：坏入参不抛（null/undefined/字符串）", sub.steerPlan(null).ok === false && sub.steerPlan(undefined).ok === false && sub.steerPlan("nope").reason === "server_no_steer");
  const steerInherited = sub.steerPlan({ capabilities: ["subagent-steer"], runId: "run-inherited", session: "parent-1", text: "继续", steerable: false });
  check(
    "steerPlan：agents[].steerable=false（祖先/旧会话 run）⇒ 不产出请求计划（not_steerable）",
    steerInherited.ok === false && steerInherited.reason === "not_steerable",
    JSON.stringify(steerInherited),
  );
  check(
    "steerPlan：steerable=true 或缺字段（旧服务端）⇒ 旧行为不变",
    sub.steerPlan({ capabilities: ["subagent-steer"], runId: "run-a", session: "parent-1", text: "继续", steerable: true }).ok === true &&
      sub.steerPlan({ capabilities: ["subagent-steer"], runId: "run-a", session: "parent-1", text: "继续" }).ok === true,
  );

  // ---- steerUiState：caps 三种形状（无字段 / 空数组 / 含位） ----
  const uiMissing = sub.steerUiState({ runId: "run-a", text: "继续" });
  check(
    "steerUiState ①：caps 缺失（旧服务端）⇒ 保持 disabled + 「服务端未接线」",
    uiMissing.enabled === false && uiMissing.canSend === false && uiMissing.sendLabel.includes("服务端未接线") && uiMissing.placeholder === "服务端未接线",
    JSON.stringify(uiMissing),
  );
  const uiEmpty = sub.steerUiState({ caps: [], runId: "run-a", text: "继续" });
  check("steerUiState ②：caps 为空数组 ⇒ 同样 disabled", uiEmpty.enabled === false && uiEmpty.canSend === false);
  const uiOn = sub.steerUiState({ caps: ["subagent-steer"], runId: "run-a", text: " 继续 " });
  check(
    "steerUiState ③：caps 含位 ⇒ 可用，占位/按钮文案 == PLAN §2.3 冻结值",
    uiOn.enabled === true && uiOn.canSend === true && uiOn.placeholder === "给这个子代理补一句（本轮插话）" && uiOn.sendLabel === "发送",
    JSON.stringify(uiOn),
  );
  check(
    "steerUiState：可用但文本空白 ⇒ canSend=false（不允许发空请求）",
    sub.steerUiState({ caps: ["subagent-steer"], runId: "run-a", text: "  " }).canSend === false,
  );
  check(
    "steerUiState：可用但没选中行 ⇒ canSend=false（不往空 runId 发）",
    sub.steerUiState({ caps: ["subagent-steer"], runId: "", text: "x" }).canSend === false,
  );
  check(
    "steerUiState：能力位夹坏值 ⇒ disabled（对象冒充不算声明）",
    sub.steerUiState({ caps: [42, { name: "subagent-steer" }, "subagent-resume"], runId: "r", text: "x" }).enabled === false,
  );
  check("steerUiState：坏入参不抛（null/undefined/字符串）", sub.steerUiState(null).enabled === false && sub.steerUiState("nope").canSend === false);
  const uiInherited = sub.steerUiState({ caps: ["subagent-steer"], runId: "run-inherited", text: "继续", steerable: false });
  check(
    "steerUiState：caps 有但 run steerable=false ⇒ 禁用并提示「旧会话」不能指挥",
    uiInherited.enabled === false &&
      uiInherited.canSend === false &&
      uiInherited.placeholder === "该子代理属于已交接的旧会话，当前会话不能继续指挥" &&
      uiInherited.disabledText === "该子代理属于已交接的旧会话，当前会话不能继续指挥",
    JSON.stringify(uiInherited),
  );
  check(
    "steerUiState：steerable=true 或缺字段（旧服务端）⇒ 仍按 caps 可用（旧行为不变）",
    sub.steerUiState({ caps: ["subagent-steer"], runId: "run-a", text: "继续", steerable: true }).enabled === true &&
      sub.steerUiState({ caps: ["subagent-steer"], runId: "run-a", text: "继续" }).enabled === true,
  );
  check(
    "steerUiState：以旧会话为提示时不再误挂「服务端未接线」只读横幅（caps 仍含位）",
    uiInherited.showReadOnlyNote === false,
    String(uiInherited.showReadOnlyNote),
  );
  check(
    "steerUiState：showReadOnlyNote — steer 可用时隐藏只读提示，旧服务端/坏 caps 显示（对齐安卓）",
    uiMissing.showReadOnlyNote === true && uiEmpty.showReadOnlyNote === true && uiOn.showReadOnlyNote === false &&
      sub.steerUiState({ caps: [42], text: "x" }).showReadOnlyNote === true,
    JSON.stringify({ missing: uiMissing.showReadOnlyNote, empty: uiEmpty.showReadOnlyNote, on: uiOn.showReadOnlyNote }),
  );

  // ---- steerResultText：六个码（5 个有专属文案，steer_rejected 走兜底）+ 表外 ----
  // ---- actions/actionsReason 过渡形状：有 actions 用 actions，缺字段回退旧字段 ----
  const actionPlanOk = sub.steerPlan({ actions: ["steer"], actionsReason: "ok", runId: "run-a", session: "parent-1", text: "继续" });
  check(
    "steerPlan：有 actions=['steer'] 就用 actions（旧 caps 缺字段也放行）",
    actionPlanOk.ok === true &&
      actionPlanOk.body?.session === "parent-1" &&
      actionPlanOk.body?.text === "继续",
    JSON.stringify(actionPlanOk),
  );
  const actionPlanNotAlive = sub.steerPlan({ capabilities: ["subagent-steer"], actions: [], actionsReason: "not_alive", runId: "run-a", session: "parent-1", text: "继续" });
  check(
    "steerPlan：actions 无 steer ⇒ 按 actionsReason 拒绝（not_alive，不再自算/caps 兜底）",
    actionPlanNotAlive.ok === false && actionPlanNotAlive.reason === "not_alive",
    JSON.stringify(actionPlanNotAlive),
  );
  const actionPlanNotSteerable = sub.steerPlan({ actions: [], actionsReason: "not_steerable", runId: "run-a", session: "parent-1", text: "继续" });
  check(
    "steerPlan：actions 无 steer + not_steerable ⇒ reason=not_steerable",
    actionPlanNotSteerable.ok === false && actionPlanNotSteerable.reason === "not_steerable",
    JSON.stringify(actionPlanNotSteerable),
  );
  const actionUiOk = sub.steerUiState({ actions: ["steer"], actionsReason: "ok", runId: "run-a", text: "继续" });
  check(
    "steerUiState：有 actions=['steer'] ⇒ 可用（旧 caps 缺字段也无妨）",
    actionUiOk.enabled === true && actionUiOk.canSend === true && actionUiOk.showReadOnlyNote === false,
    JSON.stringify(actionUiOk),
  );
  const actionUiNotAlive = sub.steerUiState({ caps: ["subagent-steer"], actions: [], actionsReason: "not_alive", runId: "run-a", text: "继续" });
  check(
    "steerUiState：终态 actions=[] / not_alive ⇒ disabled + 终态文案，不挂只读横幅",
    actionUiNotAlive.enabled === false &&
      actionUiNotAlive.canSend === false &&
      actionUiNotAlive.showReadOnlyNote === false &&
      actionUiNotAlive.placeholder === "这个子代理已经结束了（不能插话）",
    JSON.stringify(actionUiNotAlive),
  );
  const actionUiNotSteerable = sub.steerUiState({ caps: ["subagent-steer"], actions: [], actionsReason: "not_steerable", runId: "run-a", text: "继续" });
  check(
    "steerUiState：actions=[] / not_steerable ⇒ disabled + 旧会话文案",
    actionUiNotSteerable.enabled === false &&
      actionUiNotSteerable.placeholder === "该子代理属于已交接的旧会话，当前会话不能继续指挥" &&
      actionUiNotSteerable.showReadOnlyNote === false,
    JSON.stringify(actionUiNotSteerable),
  );
  const actionUiNoChannel = sub.steerUiState({ caps: ["subagent-steer"], actions: [], actionsReason: "server_no_steer", runId: "run-a", text: "继续" });
  check(
    "steerUiState：actions=[] / server_no_steer ⇒ disabled + 「服务端未接线」+ 只读横幅",
    actionUiNoChannel.enabled === false &&
      actionUiNoChannel.placeholder === "服务端未接线" &&
      actionUiNoChannel.showReadOnlyNote === true,
    JSON.stringify(actionUiNoChannel),
  );
  const uiWithoutActions = sub.steerUiState({ caps: ["subagent-steer"], runId: "run-a", text: "继续", steerable: true });
  check(
    "steerUiState 回退：缺 actions 字段 ⇒ 仍按 caps+steerable 可用（旧服务端行为不变）",
    uiWithoutActions.enabled === true && uiWithoutActions.canSend === true && uiWithoutActions.showReadOnlyNote === false,
    JSON.stringify(uiWithoutActions),
  );
  const r202 = sub.steerResultText(202, { accepted: true, runId: "run-a", channel: "prompt" });
  check("steerResultText 202 ⇒ 「已发送（服务端已接受）」且要求清空输入框", r202.ok === true && r202.clear === true && r202.disable === false && r202.text === "已发送（服务端已接受）", JSON.stringify(r202));
  const rNotAlive = sub.steerResultText(409, { error: { code: "not_alive" } });
  check("steerResultText 409 not_alive ⇒ 「这个子代理已经结束了（不能插话）」", rNotAlive.ok === false && rNotAlive.clear === false && rNotAlive.text === "这个子代理已经结束了（不能插话）", JSON.stringify(rNotAlive));
  const rNoSteer = sub.steerResultText(409, { error: { code: "server_no_steer" } });
  check("steerResultText 409 server_no_steer ⇒ 「服务端未接线」且要求退回 disabled", rNoSteer.ok === false && rNoSteer.disable === true && rNoSteer.text === "服务端未接线", JSON.stringify(rNoSteer));
  const rInvalid = sub.steerResultText(400, { error: { code: "invalid_text" } });
  check("steerResultText 400 invalid_text ⇒ 「内容不能为空」", rInvalid.ok === false && rInvalid.text === "内容不能为空", JSON.stringify(rInvalid));
  const rUnknown = sub.steerResultText(404, { error: { code: "unknown_run" } });
  check("steerResultText 404 unknown_run ⇒ 「找不到这个子代理 run」", rUnknown.ok === false && rUnknown.text === "找不到这个子代理 run", JSON.stringify(rUnknown));
  const rNotSteerable = sub.steerResultText(409, { error: { code: "not_steerable" } });
  check(
    "steerResultText 409 not_steerable ⇒ 「该子代理属于已交接的旧会话，当前会话不能继续指挥」",
    rNotSteerable.ok === false && rNotSteerable.clear === false && rNotSteerable.text === "该子代理属于已交接的旧会话，当前会话不能继续指挥",
    JSON.stringify(rNotSteerable),
  );
  check(
    "steerResultText：表外的码（409 steer_rejected / 500 / 502 带码 / 网络）⇒ 带状态码的通用失败（有码就一并带，与安卓同拼写）、不装成功",
    sub.steerResultText(409, { error: { code: "steer_rejected" } }).text === "发送失败（HTTP 409 steer_rejected）" &&
      sub.steerResultText(500, null).text === "发送失败（HTTP 500）" &&
      sub.steerResultText(502, { error: { code: "upstream_error" } }).text === "发送失败（HTTP 502 upstream_error）" &&
      sub.steerResultText(0, null).text === "发送失败（网络错误）" &&
      sub.steerResultText(0, { error: { code: "boom" } }).text === "发送失败（网络错误）" &&
      sub.steerResultText(502, null).ok === false &&
      sub.steerResultText(502, null).clear === false,
  );
  check(
    "steerResultText：坏入参不抛（undefined / 非对象 body）",
    typeof sub.steerResultText(undefined, undefined).text === "string" && sub.steerResultText(409, "nope").ok === false,
  );

  // ---- 列表行 ----
  const rows = sub.subagentSwitchRows(SESSION_AGENTS);
  check("列表行数 = agents[] 条数", rows.length === 4, String(rows.length));
  check(
    "行文案 = label + 状态徽标（复用主会话）+ 「agent · N 轮」（不再重复状态原文）",
    rows[0].label === "子代理 A" && rows[0].detail === "worker · 7 轮" &&
      rows[0].statusText === "生成中" && rows[0].statusClass === "badge live" &&
      rows[3].statusText === "complete" && rows[3].statusClass === "badge",
    `${rows[0].detail}|${rows[0].statusText}|${rows[3].statusText}`,
  );
  check("alive 字段仍透传（只用于轮询/steer，不再参与状态展示）", rows[0].alive === true && rows[3].alive === false);
  check("childSessionId 为空 ⇒ 该行不可点（置灰依据）", rows[2].openable === false && rows[0].openable === true);
  check("列表行空/坏入参安全（不抛、给空数组）", sub.subagentSwitchRows(null).length === 0 && sub.subagentSwitchRows("nope").length === 0);

  // ---- 切换计划 ----
  const planOk = sub.subagentSwitchPlan({ agents: SESSION_AGENTS, currentRunId: "run-a", runId: "run-b" });
  check(
    "切换计划 ok：清旧轮询 + 世代号 +1 + 正文回顶 + 父会话不动",
    planOk.ok === true &&
      planOk.cancelPoll === true &&
      planOk.bumpGeneration === true &&
      planOk.scrollTop === 0 &&
      planOk.keepParentSession === true &&
      planOk.childSessionId === "child-b",
    JSON.stringify(planOk),
  );
  check("切换计划：点的就是当前行 ⇒ already_open", sub.subagentSwitchPlan({ agents: SESSION_AGENTS, currentRunId: "run-a", runId: "run-a" }).reason === "already_open");
  check("切换计划：不在本会话清单里 ⇒ unknown_run", sub.subagentSwitchPlan({ agents: SESSION_AGENTS, currentRunId: "run-a", runId: "run-zzz" }).reason === "unknown_run");
  check("切换计划：该行没有子会话文件 ⇒ no_child_session", sub.subagentSwitchPlan({ agents: SESSION_AGENTS, currentRunId: "run-a", runId: "run-c" }).reason === "no_child_session");
  check("切换计划：空清单 ⇒ no_subagents、坏入参不抛", sub.subagentSwitchPlan({ agents: null, runId: "x" }).reason === "no_subagents" && sub.subagentSwitchPlan().reason === "unknown_run");
  check(
    "世代号纯函数：与安卓 nextSubagentToken 同口径（负数/坏值回到 1）",
    sub.nextSubagentToken(0) === 1 && sub.nextSubagentToken(7) === 8 && sub.nextSubagentToken(-5) === 1,
  );

  return results;
}

// ---------- 6) 断言：静态不变量 ----------
/**
 * @param {{html:string, css:string, js:string, panels:string}} src
 */
function sourceAssertions(src) {
  const results = [];
  const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const { html, css, js, panels, model } = src;
  const view = (() => {
    const from = html.indexOf('<section id="subagent-view"');
    const to = from >= 0 ? html.indexOf("</section>", from) : -1;
    return from >= 0 && to > from ? html.slice(from, to) : "";
  })();
  const listAt = view.indexOf('id="subagent-view-list"');
  const bodyAt = view.indexOf('id="subagent-view-body"');

  check("两栏同屏：列表栏与正文栏都在 #subagent-view 里", listAt >= 0 && bodyAt >= 0);
  check("列表栏在正文栏之前（宽屏左 = 列表 / 窄屏上 = 列表）", listAt >= 0 && bodyAt > listAt);
  check(
    "两栏包在同一个 .subagent-split 里（同层，不是两层视图）",
    /<div class="subagent-split">[\s\S]{0,300}id="subagent-view-list"[\s\S]{0,300}id="subagent-view-body"/.test(view),
  );
  check("返回父会话键仍在（`#subagent-view-back`）", view.includes('id="subagent-view-back"'));
  check(
    "静态默认：steer 输入框与按钮都是 disabled + 「服务端未接线」（旧服务端永远这条外观；文案走 i18n 键）",
    /<input id="subagent-steer-input"[^>]*disabled/.test(view) &&
      /<button id="subagent-steer"[^>]*disabled/.test(view) &&
      view.includes('data-i18n="subagent.steer.button"') &&
      view.includes("placeholder:subagent.steer.disabled") &&
      String(src.i18nZh ?? "").includes('"subagent.steer.disabled": "服务端未接线"') &&
      String(src.i18nZh ?? "").includes('"subagent.steer.button": "steer · 服务端未接线"'),
    "缺 disabled 或键/文案",
  );
  check(
    "输入框是单行（type=\"text\"，不是 textarea：端点只接受单行语义）",
    /<input id="subagent-steer-input"[^>]*type="text"/.test(view),
  );
  check("行内结果行在层里（成功/失败不 toast）", /<p id="subagent-steer-result"/.test(view));
  check(
    "能力位判定只有一处（hasSteerCapability）：steerPlan / steerUiState 不各写一套",
    /function hasSteerCapability\(caps\) \{\s*\n\s*return Array\.isArray\(caps\) && caps\.some\(\(cap\) => cap === SUBAGENT_STEER_CAPABILITY\);\s*\n\}/.test(model) &&
      (model.match(/SUBAGENT_STEER_CAPABILITY/g) ?? []).length === 2,
    `出现 ${(model.match(/SUBAGENT_STEER_CAPABILITY/g) ?? []).length} 次`,
  );
  check(
    "写请求只有一条：POST 走 steerPlan.path（可执行路径模板只拼一次，发送不另拼路径；其余 await api 是只读 GET 历史/roster）",
    (model.match(/path: `\/v1\/subagents\/\$\{encodeURIComponent\(id\)\}\/steer`|path: endpointPath\("subagent-steer", \{ runId: id \}\)/g) ?? []).length === 1 &&
      js.includes("api(plan.path, { method: plan.method, body: plan.body })") &&
      (js.match(/await api\(/g) ?? []).length === 3,
  );
  check(
    "只发一次：busy 门挡住重复点击",
    js.includes('if (view.steer.busy) return { ok: false, reason: "busy" };') && js.includes("view.steer.busy = true;"),
  );
  check(
    "caps 由面板那条 `/v1/subagents` 响应透传进层（不另发一次探活）",
    /openChildSession\(raw, rawAgents, caps\)/.test(panels) && /const caps = Array\.isArray\(data\?\.caps\) \? data\.caps : \[\];/.test(panels),
  );
  check(
    "CSS：steer 输入框与结果行有样式（禁用态按 :disabled 画，不靠 JS 加类）",
    /\.subagent-steer-input\s*\{/.test(css) && /\.subagent-steer-input:disabled\s*\{/.test(css) && /\.subagent-steer-result\s*\{/.test(css),
  );

  check("CSS：两栏容器用 flex", /\.subagent-split\s*\{[^}]*display:\s*flex/.test(css));
  check(
    "CSS：窄屏列表变成一行可横滑（不挡标题：仍在正常流里）",
    /@media \(max-width: 899px\)[\s\S]{0,800}?\.subagent-list\s*\{[^}]*overflow-x:\s*auto/.test(css),
  );
  check("CSS：列表栏不飞出文档流（没有 position:absolute/fixed）", !/\.subagent-list\s*\{[^}]*position:\s*(absolute|fixed)/.test(css));
  check("CSS：当前行高亮 + 不可点行置灰", /\.subagent-item\.active\s*\{[^}]*background/.test(css) && /\.subagent-item\.unopenable\s*\{[^}]*opacity/.test(css));
  check(
    "状态标识复用主会话 badge：不再有子代理专用状态胶囊/绿点样式或节点",
    !/\.subagent-item-state\s*\{/.test(css) && !/\.subagent-item-live\s*\{/.test(css) &&
      !js.includes("subagent-item-live") && js.includes("subagentStatusView(row)") && js.includes("state.className = status.className"),
  );

  check("JS：切换入口 = switchChildSession（就地换正文）", /export function switchChildSession\(/.test(js));
  const switchBody = js.slice(js.indexOf("export function switchChildSession("), js.indexOf("export function openChildSession("));
  check("JS：切换路径里不关层也不重进（没有 closeChildSession()/openChildSession()）", switchBody.length > 0 && !switchBody.includes("closeChildSession(") && !switchBody.includes("openChildSession("));
  check("JS：换正文前清旧轮询（不留双轮询）", js.includes("if (plan.cancelPoll) clearPoll();"));
  check("JS：换正文世代号 +1", js.includes("if (plan.bumpGeneration) generation = nextSubagentToken(generation);"));
  check("JS：晚到的旧响应按世代号丢弃", /const stillCurrent = \(token\) => Boolean\(view\) && token\.gen === generation;/.test(js));
  check("JS：只有一枚轮询定时器（换行/关层都走 clearPoll）", js.includes("let pollTimer = 0;") && js.includes("function clearPoll()"));
  check("JS：不写父会话 state.sessionId（父会话流与草稿不受影响）", !/state\.sessionId\s*=/.test(js));
  check(
    "JS：只读红线没动（子会话只发 GET /history，不开 SSE）",
    (js.includes("/history?limit=") || (js.includes('endpointPath("session-history"') && js.includes("?limit="))) &&
      !js.includes("/events"),
  );
  check("JS：关层清列表与正文（退出视图不留旧行）", /export function closeChildSession\(/.test(js) && js.includes('const list = $("subagent-view-list")'));
  check("JS：面板把本会话完整 agents[] 与 caps 递进层里", /openChildSession\(raw, rawAgents, caps\)/.test(panels));
  check(
    "静态默认：#subagent-view-note 在 HTML 里可见（无 hidden）且带旧服务端只读文案（文案走 i18n 键）",
    /<p id="subagent-view-note"[^>]*data-i18n="subagent\.note\.readOnly"[^>]*>/.test(view) &&
      !/<p id="subagent-view-note"[^>]*\bhidden\b/.test(view) &&
      String(src.i18nZh ?? "").includes('"subagent.note.readOnly"'),
  );
  check(
    "JS：renderSteerUi 按 showReadOnlyNote 隐藏 #subagent-view-note（旧服务端仍显示静态默认）",
    /const note = \$\("subagent-view-note"\);\s*\n\s*if \(note\) note\.hidden = !ui\.showReadOnlyNote;/.test(js),
  );

  return results;
}

// ---------- 7) 断言：行为（真模块 + 桩） ----------
/**
 * @param {any} sub `web/subagent.js`
 * @param {any} state 同一模块图里的 `web/state.js`（要写 `sessionId`）
 */
async function behaviorAssertions(sub, state) {
  const results = [];
  const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const body = node("subagent-view-body");
  const listNode = node("subagent-view-list");

  // ---- 场景 1：打开 a → 点 b（一次点击就换正文） ----
  resetHarness();
  state.sessionId = "parent-1";
  sub.openChildSession(agentA, SESSION_AGENTS);
  await flush();
  const afterOpen = sub.subagentViewStats();
  check("打开 a：只拉 a 的历史（GET /v1/sessions/child-a/history）", callsFor("child-a") === 1 && callsFor("child-b") === 0, calls.join(" | "));
  check("打开 a：列表栏画出本会话 agents[] 的每一行（4 行）", listNode.children.length === SESSION_AGENTS.length, `children=${listNode.children.length}`);
  check("打开 a：当前行 = run-a，层可见", afterOpen.open === true && afterOpen.selectedRunId === "run-a" && viewNode.hidden === false);
  check("打开 a：alive 行只有 1 个在跑定时器", afterOpen.pollPending === 1 && timers.size === 1, `timers=${timers.size}`);
  check("列表选中态在 run-a 行（.subagent-item.active）", listNode.children[0].className.includes("active") && listNode.children[0].dataset.runId === "run-a");

  const generationBefore = afterOpen.generation;
  // 打开时 `openChildSession` 自己会先 close 再 show（两次 hidden 写入）：从切换这一刻起重新计数
  viewHiddenWrites = [];
  body.scrollTop = 400;
  const switchPlan = sub.switchChildSession("run-b");
  await flush();
  const afterSwitch = sub.subagentViewStats();
  check("a→b：一次点击即切换（plan.ok）", switchPlan?.ok === true, JSON.stringify(switchPlan));
  check("a→b：b 的历史恰好发一次（不多不少）", callsFor("child-b") === 1, calls.join(" | "));
  check("a→b：旧轮询已清（在跑定时器仍只有 1 个，不是双轮询）", timers.size === 1 && afterSwitch.pollPending === 1, `timers=${timers.size}`);
  check("a→b：世代号 +1（晚到的旧响应可丢）", afterSwitch.generation === generationBefore + 1, `${generationBefore}→${afterSwitch.generation}`);
  check("a→b：层不关不重进（hidden 没被写成 true）", viewHiddenWrites.filter((v) => v === true).length === 0 && viewNode.hidden === false, JSON.stringify(viewHiddenWrites));
  check("a→b：正文滚回该行顶部", body.scrollTop === 0, String(body.scrollTop));
  check("a→b：父会话 id 不动（state.sessionId 仍是 parent-1）", state.sessionId === "parent-1", state.sessionId);
  check("a→b：正文对应 run-b（列表选中态跟着换）", afterSwitch.selectedRunId === "run-b" && afterSwitch.childSessionId === "child-b");
  check("a→b：列表高亮移到 run-b 行", listNode.children[1].className.includes("active") && !listNode.children[0].className.includes("active"));

  // ---- 场景 2：晚到的旧响应不许画进新行 ----
  resetHarness();
  state.sessionId = "parent-1";
  fetchMode = "manual";
  sub.openChildSession(agentA, SESSION_AGENTS);
  await flush();
  const oldFetch = [...pendingFetches.entries()].find(([url]) => url.includes("child-a"))?.[1];
  sub.switchChildSession("run-b");
  await flush();
  const newFetch = [...pendingFetches.entries()].find(([url]) => url.includes("child-b"))?.[1];
  check("晚到：切换时新旧两行的请求都还在飞（构造出真晚到）", Boolean(oldFetch) && Boolean(newFetch));
  oldFetch?.reject(new Error("late-a"));
  await flush();
  check("晚到：a 的旧响应不画进 b 的正文", !body.textContent.includes("late-a") && body.textContent === "读取中…", body.textContent);
  newFetch?.reject(new Error("b-fail"));
  await flush();
  // dispatch-r15 W-SUB（E3）：错误落顶部横幅，**不**清正文（这里的「读取中…」就是正文现状）。
  const errBanner = node("subagent-error");
  check(
    "晚到：b 自己的失败照样落屏（守卫没把新行也挡掉）——落顶部错误横幅、不动正文",
    errBanner.textContent.includes("b-fail") && errBanner.hidden === false && body.textContent === "读取中…",
    `${errBanner.textContent} / body=${body.textContent}`,
  );
  fetchMode = "auto";

  // ---- 场景 3：退出视图清掉所有轮询 ----
  sub.closeChildSession();
  const afterClose = sub.subagentViewStats();
  check("关层：清所有轮询定时器（在跑 = 0）", timers.size === 0 && afterClose.pollPending === 0, `timers=${timers.size}`);
  check("关层：层隐藏、列表与正文清空", viewNode.hidden === true && listNode.children.length === 0 && body.textContent === "");
  check("关层：父会话 id 仍不动", state.sessionId === "parent-1", state.sessionId);

  // ---- 场景 4（dispatch-r6 W2）：caps 含位 ⇒ 可输入、点一次只发一次 POST；202 ⇒ 提示 + 清空 ----
  const steerInput = node("subagent-steer-input");
  const steerButton = node("subagent-steer");
  const steerResult = node("subagent-steer-result");
  resetHarness();
  state.sessionId = "parent-1";
  respond = () => ({ status: 202, body: { accepted: true, runId: "run-a", channel: "prompt" } });
  sub.openChildSession(agentA, SESSION_AGENTS, ["subagent-steer"]);
  await flush();
  check("caps 含位：输入框可用（不再是 disabled）", steerInput.disabled === false);
  check(
    "caps 含位：占位 = 「给这个子代理补一句（本轮插话）」、按钮文案 = 「发送」",
    steerInput.placeholder === "给这个子代理补一句（本轮插话）" && steerButton.textContent === "发送",
    `${steerInput.placeholder} / ${steerButton.textContent}`,
  );
  check("空文本时发送键不可点（不造 400 invalid_text 的废请求）", steerButton.disabled === true);
  steerInput.value = "  先跑一遍测试  ";
  fire(steerInput, "input");
  check("打字后发送键可点", steerButton.disabled === false);
  requests.length = 0;
  calls.length = 0;
  fire(steerButton, "click");
  fire(steerButton, "click"); // 连点两下：只许发一次（busy 门）
  await flush();
  const sent = steerRequests();
  check("点发送：只发一次 POST /v1/subagents/run-a/steer", sent.length === 1 && sent[0].method === "POST" && sent[0].url === "/v1/subagents/run-a/steer", JSON.stringify(sent));
  check(
    "发送 body = {session, text}（父会话 id + 去空白的单行文本）",
    sent[0]?.body === JSON.stringify({ session: "parent-1", text: "先跑一遍测试" }),
    String(sent[0]?.body),
  );
  check(
    "202 ⇒ 行内「已发送（服务端已接受）」且清空输入框",
    steerResult.textContent === "已发送（服务端已接受）" && steerResult.hidden === false && steerInput.value === "",
    `${steerResult.hidden} / ${steerResult.textContent}`,
  );
  check("202 ⇒ 父会话不动（state.sessionId 仍 parent-1，不切会话）", state.sessionId === "parent-1", state.sessionId);
  check(
    "写请求总数 = 1（子会话历史仍是只读 GET，没有第二条写）",
    requests.filter((req) => req.method !== "GET").length === 1,
    JSON.stringify(requests.map((req) => `${req.method} ${req.url}`)),
  );
  check("202 ⇒ 读数里 steerSent +1、steerEnabled 仍真", sub.subagentViewStats().steerSent === 1 && sub.subagentViewStats().steerEnabled === true);

  // ---- 场景 5：caps 缺失（旧服务端）⇒ 保持 disabled，点了也**不发请求** ----
  resetHarness();
  state.sessionId = "parent-1";
  sub.openChildSession(agentA, SESSION_AGENTS, null);
  await flush();
  check("caps 缺失：输入框与按钮保持 disabled", steerInput.disabled === true && steerButton.disabled === true);
  check("caps 缺失：按钮仍写「服务端未接线」", steerButton.textContent.includes("服务端未接线"), steerButton.textContent);
  requests.length = 0;
  steerInput.value = "强行发一句";
  fire(steerInput, "input");
  fire(steerButton, "click");
  await flush();
  check("caps 缺失：点了也不发 steer 请求（客户端门挡住，不只是 disabled 属性）", steerRequests().length === 0, JSON.stringify(steerRequests()));
  check("caps 缺失：不会谎报已发送", steerResult.textContent !== "已发送（服务端已接受）", steerResult.textContent);

  // ---- 场景 5b：run steerable=false（祖先/交接前旧会话）⇒ 即使 caps 含位也禁用并给明确提示 ----
  resetHarness();
  state.sessionId = "parent-1";
  const inheritedAgent = { ...agentA, runId: "run-inherited", childSessionId: "child-inherited", steerable: false };
  sub.openChildSession(inheritedAgent, [inheritedAgent], ["subagent-steer"]);
  await flush();
  check(
    "steerable=false：输入框与按钮保持 disabled，占位给出旧会话提示",
    steerInput.disabled === true &&
      steerButton.disabled === true &&
      steerInput.placeholder === "该子代理属于已交接的旧会话，当前会话不能继续指挥",
    `${steerInput.disabled} / ${steerInput.placeholder}`,
  );
  check(
    "steerable=false：层内只读横幅不冒充「服务端未接线」（caps 含位，问题在归属）",
    node("subagent-view-note").hidden === true,
    String(node("subagent-view-note").hidden),
  );
  requests.length = 0;
  steerInput.value = "强行指挥旧会话子代理";
  fire(steerInput, "input");
  fire(steerButton, "click");
  await flush();
  check(
    "steerable=false：点了也不发 steer 请求（客户端门挡住，服务端另有 409 not_steerable）",
    steerRequests().length === 0,
    JSON.stringify(steerRequests()),
  );
  check("steerable=false：不会谎报已发送", steerResult.textContent !== "已发送（服务端已接受）", steerResult.textContent);

  // ---- 场景 5c：actions 优先（终态 run 不再亮按钮；即使 caps 含位） ----
  resetHarness();
  state.sessionId = "parent-1";
  const terminalAgent = { ...agentA, state: "complete", alive: false, actions: [], actionsReason: "not_alive" };
  sub.openChildSession(terminalAgent, [terminalAgent], ["subagent-steer"]);
  await flush();
  check(
    "actions 终态：actions=[] / not_alive ⇒ 按钮与输入框 disabled（即使 caps 含位）",
    steerInput.disabled === true && steerButton.disabled === true && steerInput.placeholder === "这个子代理已经结束了（不能插话）",
    `${steerInput.disabled}/${steerButton.disabled}/${steerInput.placeholder}`,
  );
  requests.length = 0;
  steerInput.value = "终态还想发";
  fire(steerInput, "input");
  fire(steerButton, "click");
  await flush();
  check("actions 终态：点了也不发 steer 请求", steerRequests().length === 0, JSON.stringify(steerRequests()));

  // ---- 场景 5d：详情层 alive 轮询按 >=5s 节流刷新选中行 actions；未到点不发 roster 请求 ----
  resetHarness();
  state.sessionId = "parent-1";
  const realDateNow = Date.now;
  let fakeNow = realDateNow();
  Date.now = () => fakeNow;
  try {
    respond = (url) => {
      if (url.includes("/v1/subagents?")) {
        return {
          status: 200,
          body: {
            caps: ["subagent-steer"],
            agents: [{ ...agentA, state: "complete", alive: false, actions: [], actionsReason: "not_alive" }],
          },
        };
      }
      return { status: 200, body: { messages: [] } };
    };
    sub.openChildSession(agentA, SESSION_AGENTS, ["subagent-steer"]);
    await flush();
    check("actions 刷新前：running+steer 可用（输入框 enabled）", steerInput.disabled === false);
    const rosterCount = () => calls.filter((url) => url.includes("/v1/subagents?")).length;
    const firstPoll = [...timers].filter((handle) => handle.ms === 2000).at(-1);
    await firstPoll.fn();
    await flush();
    check("roster 节流：未满 5s 的轮询不重拉 /v1/subagents（仅拉历史）", rosterCount() === 0 && callsFor("child-a") >= 1, `roster=${rosterCount()}`);
    fakeNow += 5001;
    const secondPoll = [...timers].filter((handle) => handle.ms === 2000).at(-1);
    await secondPoll.fn();
    await flush();
    check(
      "roster 节流：>=5s 后重拉现有 /v1/subagents?agents=1 一次并刷新选中行 actions",
      rosterCount() === 1 &&
        calls.some((url) => url.includes("/v1/subagents?session=parent-1&agents=1&limit=100")),
      JSON.stringify(calls),
    );
    check(
      "roster 刷新后：终态 actions 立即落 UI（按钮 disabled + 终态占位），无需等服务端 409",
      steerInput.disabled === true && steerButton.disabled === true && steerInput.placeholder === "这个子代理已经结束了（不能插话）",
      `${steerInput.disabled}/${steerButton.disabled}/${steerInput.placeholder}`,
    );
  } finally {
    Date.now = realDateNow;
  }

  // ---- 场景 6：409 server_no_steer ⇒ 退回 disabled + 「服务端未接线」 ----
  resetHarness();
  sub.openChildSession(agentA, SESSION_AGENTS, ["subagent-steer"]);
  await flush();
  respond = () => ({ status: 409, body: { error: { code: "server_no_steer" } } });
  steerInput.value = "再说一句";
  fire(steerInput, "input");
  fire(steerButton, "click");
  await flush();
  check(
    "409 server_no_steer ⇒ 行内「服务端未接线」且入口退回 disabled",
    steerResult.textContent === "服务端未接线" && steerInput.disabled === true && steerButton.disabled === true,
    `${steerResult.textContent} / ${steerInput.disabled}`,
  );
  check("409 server_no_steer ⇒ 输入框不清空（人还能把文本抄走）", steerInput.value === "再说一句", steerInput.value);

  // 新服务端的 actions 优先于 caps，但不能优先于更新的写侧 409。
  resetHarness();
  const allowed = { ...agentA, actions: ["steer"], actionsReason: "ok" };
  sub.openChildSession(allowed, [allowed], ["subagent-steer"]);
  await flush();
  respond = () => ({ status: 409, body: { error: { code: "server_no_steer" } } });
  steerInput.value = "再说一句";
  await sub.sendSteer();
  await sub.sendSteer();
  check("新动作表：409 后立即禁用、保留输入，重复发送不再 POST",
    steerInput.disabled && steerButton.disabled && steerInput.value === "再说一句" && steerRequests().length === 1);

  for (const code of ["not_alive", "not_steerable"]) {
    resetHarness();
    sub.openChildSession(allowed, [allowed, agentB], ["subagent-steer"]);
    await flush();
    respond = () => ({ status: 409, body: { error: { code } } });
    steerInput.value = "保留我的输入";
    await sub.sendSteer();
    await sub.sendSteer();
    check("行级 409 先于列表刷新即禁用：" + code,
      steerInput.disabled && steerInput.value === "保留我的输入" && steerRequests().length === 1);
    sub.switchChildSession("run-b");
    check("行级 409 不影响同级其他运行：" + code, !steerInput.disabled);
    sub.switchChildSession("run-a");
    check("切回时旧列表不能复活刚被拒绝的操作：" + code, steerInput.disabled);
  }

  // ---- 场景 7：其余失败码各自落行内文案（表外的一律带状态码） ----
  const ERROR_CASES = [
    { status: 409, code: "not_alive", text: "这个子代理已经结束了（不能插话）" },
    { status: 400, code: "invalid_text", text: "内容不能为空" },
    { status: 404, code: "unknown_run", text: "找不到这个子代理 run" },
    { status: 409, code: "steer_rejected", text: "发送失败（HTTP 409 steer_rejected）" },
  ];
  for (const errorCase of ERROR_CASES) {
    resetHarness();
    respond = () => ({ status: errorCase.status, body: { error: { code: errorCase.code } } });
    sub.openChildSession(agentA, SESSION_AGENTS, ["subagent-steer"]);
    await flush();
    steerInput.value = "补一句";
    fire(steerInput, "input");
    fire(steerButton, "click");
    await flush();
    check(`${errorCase.status} ${errorCase.code} ⇒ 「${errorCase.text}」`, steerResult.textContent === errorCase.text, steerResult.textContent);
  }

  // ---- 场景 8：回包在路上时换行/关层 ⇒ 结果不落到别人的行上（守卫不打穿） ----
  resetHarness();
  state.sessionId = "parent-1";
  sub.openChildSession(agentA, SESSION_AGENTS, ["subagent-steer"]);
  await flush();
  fetchMode = "manual";
  steerInput.value = "插一句";
  fire(steerInput, "input");
  fire(steerButton, "click");
  await flush();
  const steerPending = pendingFetches.get("/v1/subagents/run-a/steer");
  check("在飞：steer 请求还没回（构造出真晚到）", Boolean(steerPending));
  sub.switchChildSession("run-b");
  await flush();
  steerPending?.resolve({ ok: false, status: 409, text: async () => JSON.stringify({ error: { code: "not_alive" } }) });
  await flush();
  check(
    "晚到：换行后旧 steer 的结果不落到 b 的行内提示里",
    steerResult.textContent === "" && steerResult.hidden === true && sub.subagentViewStats().steerResult === "",
    `${steerResult.hidden} / ${steerResult.textContent}`,
  );
  check("晚到：换行后 b 的 steer 区可用（busy 已复位，不是被旧请求卡住）", sub.subagentViewStats().steerBusy === false);
  fetchMode = "auto";

  // 同一 run 重新打开，旧请求不能清掉新输入或把新视图禁用。
  resetHarness();
  sub.openChildSession(allowed, [allowed], ["subagent-steer"]);
  await flush();
  fetchMode = "manual";
  steerInput.value = "旧输入";
  const pendingSend = sub.sendSteer();
  await flush();
  const staleReply = pendingFetches.get("/v1/subagents/run-a/steer");
  fetchMode = "auto";
  sub.openChildSession(allowed, [allowed], ["subagent-steer"]);
  steerInput.value = "新输入";
  staleReply?.resolve({ ok: true, status: 202, text: async () => "{}" });
  await pendingSend;
  check("重新打开同一 run 后旧回执不影响新输入", steerInput.value === "新输入" && steerResult.hidden);

  return results;
}

// ---------- 7b) 断言：只读视图交互对齐主会话（dispatch-r15 W-SUB：O1/R1-R5/S1-S3/E2-E4） ----------
/** 子会话历史夹具（一条用户提问 + 一轮工具调用 + 正文）：折叠卡/过程组/复制都能被它驱动。 */
const CHILD_PLAY_HISTORY = [
  { entryId: "u1", role: "user", text: "跑一下" },
  {
    entryId: "a1",
    role: "assistant",
    blocks: [
      { type: "toolCall", index: 0, id: "T1", name: "bash", args: { command: "echo 1" } },
      { type: "text", index: 1, text: "结果是 1" },
    ],
  },
  { entryId: "r1", role: "toolResult", toolName: "bash", toolCallId: "T1", text: "1", isError: false, durationMs: 7 },
];

/**
 * 跑只读交互对齐断言（真模块 + DOM 桩）：纯函数 + 行为两层。
 * @param {string} webDir 真实的 `pi-hub-web`（或 selftest 临时副本）
 */
async function parityAssertions(webDir) {
  const results = [];
  const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const sub = await loadModule(webDir);
  const msgs = await import(pathToFileURL(path.join(webDir, "messages.js")).href);
  const fold = await import(pathToFileURL(path.join(webDir, "fold-memory.js")).href);
  const { state } = await import(pathToFileURL(path.join(webDir, "state.js")).href);
  const body = node("subagent-view-body");
  const jumpBtn = node("subagent-jump-latest");
  const copyAllBtn = node("subagent-copy-all");

  // ---- O1（P0）：只读图钉（纯函数） ----
  const roDefs = msgs.userToolDefs({ readOnly: true });
  const rwDefs = msgs.userToolDefs({ readOnly: false });
  check(
    "O1：userToolDefs({readOnly:true}) 只给 copy（不得出现 ✎「修改」写入口）",
    roDefs.length === 1 && roDefs[0].act === "copy" && !roDefs.some((def) => def.act === "rewind"),
    JSON.stringify(roDefs.map((def) => def.act)),
  );
  check(
    "O1：缺省 / readOnly:false ⇒ copy + rewind（主会话原样）且 icon/文案走共享表",
    rwDefs.map((def) => def.act).join(",") === "copy,rewind" &&
      msgs.userToolDefs().map((def) => def.act).join(",") === "copy,rewind" &&
      roDefs[0].icon === "content-copy" && rwDefs[1].icon === "edit" && roDefs[0].label === "复制这条提问",
    JSON.stringify(rwDefs.map((def) => def.act)),
  );

  // ---- 渲染口径位（纯函数） ----
  const optOn = sub.subagentRenderOpts({ alive: true, childSessionId: "c1" });
  check(
    "口径位：readOnly + running(alive) + foldedAll:false + child:<id>: 折叠前缀 + 不套父会话窗口/模型",
    optOn.readOnly === true && optOn.running === true && optOn.foldedAll === false &&
      optOn.foldKeyPrefix === "child:c1:" && optOn.contextWindow === null && !("sessionModel" in optOn),
    JSON.stringify(optOn),
  );
  check(
    "R5：alive=false ⇒ running=false；坏入参不抛且仍 readOnly",
    sub.subagentRenderOpts({ alive: false, childSessionId: "c2" }).running === false &&
      sub.subagentRenderOpts(null).readOnly === true && sub.subagentRenderOpts("x").foldKeyPrefix === "child::",
  );
  check(
    "S1：subagentJumpVisible — 不贴底才给「↓ 最新」；贴底/滚不动/坏入参不给",
    sub.subagentJumpVisible({ scrollHeight: 1000, scrollTop: 0, clientHeight: 300 }) === true &&
      sub.subagentJumpVisible({ scrollHeight: 1000, scrollTop: 700, clientHeight: 300 }) === false &&
      sub.subagentJumpVisible({ scrollHeight: 200, scrollTop: 0, clientHeight: 300 }) === false &&
      sub.subagentJumpVisible(null) === false,
  );
  const copyText = sub.subagentCopyAllText([
    { role: "user", text: "问一句" },
    { role: "assistant", text: "答一句" },
    { role: "assistant", text: "   " },
  ]);
  check(
    "R4：subagentCopyAllText 拼「角色: 正文」并跳过空正文；空/坏入参给空串",
    copyText === "user:\n问一句\n\nassistant:\n答一句" && sub.subagentCopyAllText(null) === "" && sub.subagentCopyAllText([]) === "",
    copyText,
  );

  // ---- 行为 1（真渲染）：在跑自动展开 + 用户图钉只留 copy ----
  resetHarness();
  fold.clearFoldMemory();
  state.sessionId = "parent-1";
  state.items = [];
  respond = () => ({ status: 200, body: { messages: CHILD_PLAY_HISTORY } });
  sub.openChildSession(agentA, SESSION_AGENTS, ["subagent-steer"]);
  await flush();
  const groups = byClass(body, "process-group");
  check(
    "R5：在跑（alive=true）⇒ 真渲染出的末轮过程组自动展开（running 透传到 turnRunning）",
    groups.length === 1 && groups[0].open === true,
    `groups=${groups.length} open=${groups.map((g) => g.open).join(",")}`,
  );
  const toolActs = byClass(body, "msg-tools").flatMap((row) => row.children.map((btn) => btn.dataset.act));
  check(
    "O1：子代理视图真渲染出的用户气泡只留 copy 图钉（子树里无 data-act=rewind）",
    toolActs.includes("copy") && !toolActs.includes("rewind"),
    JSON.stringify(toolActs),
  );
  check(
    "R4：页头「复制全文」字样走键表（复制全文）",
    copyAllBtn.textContent === "复制全文",
    copyAllBtn.textContent,
  );

  // ---- 行为 2（R2）：折叠记忆存在 child:<id>: 键空间，轮询重画后保留 ----
  const cards = byClass(body, "tool-card");
  check("工具卡：最新块自动展开、且有稳定折叠键", cards.length === 1 && cards[0].open === true && Boolean(cards[0].dataset.foldKey), `cards=${cards.length} open=${cards.map((c) => c.open).join(",")}`);
  const card = cards[0];
  const cardKey = card.dataset.foldKey;
  fire(body, "click", { target: { closest: (sel) => (sel === "summary" ? { parentElement: card } : null) } });
  card.open = false;
  fire(body, "toggle", { target: card });
  check(
    "R2：用户手动折叠记在只读页自己的键空间（child:child-a:<foldKey> = false）",
    fold.recallFold(`child:child-a:${cardKey}`) === false,
    `key=${cardKey} recall=${fold.recallFold(`child:child-a:${cardKey}`)}`,
  );
  check("R2：不污染父会话键空间（裸 foldKey 未命中）", fold.recallFold(cardKey) === null);
  respond = () => ({
    status: 200,
    body: { messages: [...CHILD_PLAY_HISTORY, { entryId: "a2", role: "assistant", text: "又跑了一轮" }] },
  });
  const poll = [...timers].find((handle) => handle.ms === 2000);
  await poll.fn();
  await flush();
  const cardsAfter = byClass(body, "tool-card");
  check(
    "R2：轮询重画后用户折叠态保留（新节点仍 open=false，不被 auto 顶开）",
    cardsAfter.length === 1 && cardsAfter[0].open === false,
    `cards=${cardsAfter.length} open=${cardsAfter.map((c) => c.open).join(",")}`,
  );

  // ---- 行为 3（R1）：共用复制代理在子代理容器生效 ----
  const codeEl = { textContent: "console.log(42)" };
  const codeCard = { querySelector: (sel) => (sel === "code" ? codeEl : null) };
  const copyBtn = {
    textContent: "复制",
    closest: (sel) => (sel === "[data-copy]" ? copyBtn : sel === ".code-card" ? codeCard : null),
  };
  for (const fn of [...(body.listeners.click ?? [])]) await fn({ target: copyBtn });
  check(
    "R1：子代理容器里点 [data-copy] ⇒ 剪贴板收到代码文本、按钮变「已复制」",
    clipboardWrites.includes("console.log(42)") && copyBtn.textContent === "已复制",
    `${JSON.stringify(clipboardWrites)} / ${copyBtn.textContent}`,
  );
  clipboardWrites.length = 0;
  for (const fn of [...(copyAllBtn.listeners.click ?? [])]) await fn({});
  check(
    "R4：页头「复制全文」把整页正文写进剪贴板（只写剪贴板、不发请求）",
    clipboardWrites.length === 1 && clipboardWrites[0].includes("user:\n跑一下") && clipboardWrites[0].includes("assistant:\n又跑了一轮") && copyAllBtn.textContent === "已复制",
    JSON.stringify(clipboardWrites),
  );
  check(
    "只读：这一段交互全程无任何写请求（仍是 GET /history 轮询）",
    requests.filter((req) => req.method !== "GET").length === 0,
    JSON.stringify(requests.map((req) => `${req.method} ${req.url}`)),
  );

  // ---- 行为 3b（M1/W1）：子代理 raw transcript 里 user 报告形内容可见、assistant 报告仍隐藏、复制全文保留原文 ----
  resetHarness();
  state.sessionId = "parent-1";
  const W1_J = JSON.stringify({
    criteriaSatisfied: [{ id: "criterion-1", status: "satisfied", evidence: "W1_ONLY" }],
    changedFiles: [],
    noStagedFiles: true,
    diffSummary: "ok",
  });
  const W1_AR = ["```acceptance-report", W1_J, "```"].join("\n");
  const w1History = [
    { entryId: "w1-paste", role: "user", text: W1_J },
    { entryId: "w1-json", role: "user", text: ["```json", W1_J, "```"].join("\n") },
    { entryId: "w1-bad", role: "user", text: "```acceptance-report\ndemo\n```" },
    { entryId: "w1-report", role: "assistant", text: `结果\n${W1_AR}` },
  ];
  respond = () => ({ status: 200, body: { messages: w1History } });
  sub.openChildSession(agentA, SESSION_AGENTS, []);
  await flush();
  const w1Visible = walk(body, (el) => el.classList?.contains?.("bubble") ?? false)
    .map((el) => el.innerHTML)
    .filter(Boolean);
  const w1Html = w1Visible.join("\n");
  check(
    "M1 子页 W1：user paste/json/bad 渲染可见，assistant 报告仍整块隐藏（只留正文）",
    w1Visible.length === 4 &&
      (w1Html.match(/W1_ONLY/g) ?? []).length === 2 &&
      w1Html.includes("demo") &&
      w1Html.includes("<p>结果</p>") &&
      (w1Html.match(/code-card/g) ?? []).length === 2 &&
      !w1Html.includes("criteriaSatisfied\",\"changedFiles"),
    `bubbles=${w1Visible.length} W1_ONLY=${(w1Html.match(/W1_ONLY/g) ?? []).length} code=${(w1Html.match(/code-card/g) ?? []).length}`,
  );
  const w1Copy = sub.subagentCopyAllText(subagentChildItems(w1History));
  check(
    "M1 子页 W1：复制全文仍取原始 item.text（含 assistant 报告原文，不受渲染隐藏影响）",
    w1Copy.includes(`user:\n${W1_J}`) &&
      w1Copy.includes(`assistant:\n结果\n${W1_AR}`) &&
      (w1Copy.match(/W1_ONLY/g) ?? []).length === 3,
    `W1_ONLY=${(w1Copy.match(/W1_ONLY/g) ?? []).length}`,
  );

  // ---- 行为 4（S1/S2）：「↓ 最新」可见性与回底 ----
  body.scrollHeight = 1000;
  body.clientHeight = 300;
  body.scrollTop = 0;
  fire(body, "scroll");
  check(
    "S1：「↓ 最新」不贴底时可见、文案走键表",
    jumpBtn.hidden === false && jumpBtn.textContent === "↓ 最新",
    `${jumpBtn.hidden} / ${jumpBtn.textContent}`,
  );
  for (const fn of [...(jumpBtn.listeners.click ?? [])]) fn({});
  check(
    "S1：点「↓ 最新」⇒ 滚回底并隐藏（只改子代理自己的容器）",
    body.scrollTop === 1000 && jumpBtn.hidden === true,
    `scrollTop=${body.scrollTop} hidden=${jumpBtn.hidden}`,
  );

  // ---- 行为 5（S3）：子代理渲染绝不改动父会话 #messages.scrollTop ----
  sub.closeChildSession();
  resetHarness();
  fold.clearFoldMemory();
  state.sessionId = "parent-1";
  const parentBox = node("messages");
  parentBox.scrollTop = 100;
  parentBox.clientHeight = 300;
  let parentScrollHeight = 1000;
  Object.defineProperty(parentBox, "scrollHeight", { configurable: true, get: () => parentScrollHeight });
  parentBox.getBoundingClientRect = () => ({ top: 0, bottom: 300, height: 300, left: 0, right: 0, width: 0 });
  state.pinned = false;
  state.lastScrollTop = 100;
  // 父会话正在读的条目（有真源）：如果子代理渲染进了父会话锚通道，一定会排一笔 rAF 纠正
  state.items = [{ entryId: "p1", key: "p1", el: { getBoundingClientRect: () => ({ top: 50, bottom: 200 }) } }];
  respond = () => ({ status: 200, body: { messages: CHILD_PLAY_HISTORY } });
  sub.openChildSession(agentA, SESSION_AGENTS, null);
  await flush();
  parentScrollHeight = 1100;
  const rafCount = rafQueue.length;
  for (const fn of [...rafQueue]) fn();
  check(
    "S3：子代理渲染/重画不进父会话锚通道（无 rAF 纠正）且 #messages.scrollTop 不变",
    parentBox.scrollTop === 100 && rafCount === 0,
    `scrollTop=${parentBox.scrollTop} raf=${rafCount}`,
  );
  delete parentBox.scrollHeight;
  parentBox.scrollHeight = 0;
  parentBox.getBoundingClientRect = () => ({ top: 0, bottom: 0, height: 0, left: 0, right: 0, width: 0 });
  state.items = [];

  // ---- 行为 6（E3/E2）：错误落顶部横幅、不清正文；404 友好文案 ----
  const bodyBefore = body.textContent;
  respond = () => ({ status: 404, body: { error: { code: "not_found", message: "gone" } } });
  await ([...timers].find((handle) => handle.ms === 2000)).fn();
  await flush();
  const errBox = node("subagent-error");
  check(
    "E3：读失败时正文节点仍在（不整块清空），错误落顶部横幅",
    body.textContent === bodyBefore && bodyBefore.length > 0 && byClass(body, "tool-card").length === 1,
    body.textContent.slice(0, 60),
  );
  check(
    "E2：404 ⇒ 友好文案「这个子会话还没有落盘…」而非裸 HTTP 错",
    errBox.hidden === false && errBox.textContent === "这个子会话还没有落盘（子代理还没写出会话文件）；等它跑起来再点一次。",
    errBox.textContent,
  );
  respond = () => ({ status: 500, body: { error: { code: "boom", message: "服务器炸了", retryable: false } } });
  await ([...timers].find((handle) => handle.ms === 2000)).fn();
  await flush();
  check(
    "E2/E3：500 ⇒ 「读取子会话失败：<message>」同样落横幅、正文仍在",
    errBox.textContent === "读取子会话失败：服务器炸了" && body.textContent === bodyBefore,
    errBox.textContent,
  );

  // ---- 行为 7（E4）：Esc 先关内层（图片查看器/附件预览），不把子代理层一起关掉 ----
  const viewer = node("image-viewer");
  node("attach-preview").hidden = true;
  viewer.hidden = false;
  viewHiddenWrites = [];
  fireDocument("keydown", { key: "Escape" });
  check(
    "E4：图片查看器开着时按 Esc ⇒ 子代理层保持打开（内层先消费）",
    sub.subagentViewStats().open === true && viewNode.hidden === false && viewHiddenWrites.length === 0,
    JSON.stringify(viewHiddenWrites),
  );
  viewer.hidden = true;
  fireDocument("keydown", { key: "Escape" });
  check("E4：内层都关着时按 Esc ⇒ 关掉子代理层", sub.subagentViewStats().open === false && viewNode.hidden === true);
  sub.closeChildSession();
  fold.clearFoldMemory();
  return results;
}

// ---------- 8) 汇总 ----------
const report = (results) => {
  for (const r of results) check(r.name, r.ok, r.detail);
  return results.filter((r) => !r.ok).length;
};

const loadModule = (webDir) => import(pathToFileURL(path.join(webDir, "subagent.js")).href);

async function runAll({ webDir, sources }) {
  const sub = await loadModule(webDir);
  // 注意取**导出的对象**（模块命名空间本身是 sealed 的，写不进 `sessionId`）
  const { state } = await import(pathToFileURL(path.join(webDir, "state.js")).href);
  const results = [...pureAssertions(sub), ...sourceAssertions(sources)];
  // 行为断言会改模块内部状态 ⇒ 放最后；每个 mutant 是新模块实例，互相不串
  results.push(...(await behaviorAssertions(sub, state)));
  results.push(...(await parityAssertions(webDir)));
  return results;
}

const sourcesOf = () => ({
  html: read("web/index.html"),
  css: read("web/style.css"),
  js: read("web/subagent.js"),
  model: read("web/model-subagent.js"),
  panels: read("web/panels.js"),
  i18nZh: read("web/i18n.zh-CN.js"),
});

const baseline = await runAll({ webDir: WEB, sources: sourcesOf() });
report(baseline);

// ---------- 9) `--selftest`：把关键实现改回旧形状 ⇒ 上面的断言必须判红 ----------
const MUTANTS = [
  {
    name: "就地换正文改回 closeChildSession()+openChildSession()（旧形状：必须先回父再进）",
    file: "subagent.js",
    find:
      '  const row = view.rows.find((item) => item.runId === plan.childRunId);\n  if (!row) return { ok: false, reason: "unknown_run" };\n  applySelection(row, plan);',
    replace:
      '  const row = view.rows.find((item) => item.runId === plan.childRunId);\n  if (!row) return { ok: false, reason: "unknown_run" };\n  const keepAgents = view.agents;\n  closeChildSession();\n  openChildSession(row.raw, keepAgents);',
  },
  {
    name: "切换时不清旧轮询（双轮询）",
    file: "subagent.js",
    find: "  if (plan.cancelPoll) clearPoll();",
    replace: "  // 坏实现：旧行的轮询定时器留着",
  },
  {
    name: "去掉世代号守卫（晚到的旧响应会画进新行）",
    file: "subagent.js",
    find: "const stillCurrent = (token) => Boolean(view) && token.gen === generation;",
    replace: "const stillCurrent = (token) => Boolean(view);",
  },
  {
    name: "忽略服务端 actions（终态 run 仍按旧 caps 亮按钮）",
    file: "model-subagent.js",
    find: "  const actionList = Array.isArray(actions) ? actions : null;",
    replace: "  const actionList = null; // 坏实现：忽略 actions，退回旧 caps+steerable",
  },
  {
    name: "steerPlan 忽略 actions（服务端算出的拒绝动作不生效）",
    file: "model-subagent.js",
    find: '  if (Array.isArray(actions)) {\n    if (!actions.some((action) => action === "steer")) {',
    replace: '  if (false && Array.isArray(actions)) {\n    if (!actions.some((action) => action === "steer")) {',
  },
  {
    name: "删 caps 门（hasSteerCapability 恒真：新旧服务端一视同仁）",
    file: "model-subagent.js",
    find: "  return Array.isArray(caps) && caps.some((cap) => cap === SUBAGENT_STEER_CAPABILITY);",
    replace: "  return true; // 坏实现：不看服务端能力位",
  },
  {
    name: "改回永远 disabled（入口不看 caps/actions，恒禁用）",
    file: "model-subagent.js",
    find: "  const enabled = actionList ? actionList.some((action) => action === \"steer\") : capability && owned;",
    replace: "  const enabled = false; // 坏实现：入口永远 disabled",
  },
  {
    name: "删掉 steerable=false 门（祖先/旧会话继承的 run 也当可操作）",
    file: "model-subagent.js",
    find: "  const owned = steerable !== false;",
    replace: "  const owned = true; // 坏实现：不看 agents[].steerable",
  },
  {
    name: "状态码文案表删一条（409 not_alive 退化成通用失败）",
    file: "model-subagent.js",
    find: '  "409 not_alive": "subagent.steer.notAlive",\n',
    replace: "",
  },
  {
    name: "去掉 busy 门（连点两下发两次）",
    file: "subagent.js",
    find: '  if (view.steer.busy) return { ok: false, reason: "busy" };',
    replace: "  // 坏实现：不挡重复点击",
  },
  {
    name: "去掉回包守卫（换行后旧 steer 结果落到新行）",
    file: "subagent.js",
    find: "  if (!stillCurrent(token)) return result;",
    replace: "  // 坏实现：不看回包属于哪一行",
  },
  {
    name: "只读提示恒显示（steer 可用仍挂「只读」旧文案）",
    file: "model-subagent.js",
    find: "  const showReadOnlyNote = actionList ? actionsReason === \"server_no_steer\" : !capability;",
    replace: "  const showReadOnlyNote = true; // 坏实现：不看能力位/actions",
  },
  {
    name: "O1：只读渲染不再传 readOnly（子代理视图又带回 ✎「修改」写入口）",
    file: "subagent.js",
    find: "    readOnly: true,",
    replace: "    // 坏实现：readOnly 不再传",
  },
  {
    name: "O1/N5：userToolDefs 去掉 readOnly 守卫（只读视图露出编辑）",
    file: "messages.js",
    find: '  if (!readOnly) defs.push({ act: "rewind", icon: USER_TOOL_ICONS.rewind, label: t("messages.edit") });',
    replace: '  defs.push({ act: "rewind", icon: USER_TOOL_ICONS.rewind, label: t("messages.edit") });',
  },
  {
    name: "R5：渲染口径位 running 恒 false（在跑子代理的过程组永不自动展开）",
    file: "subagent.js",
    find: "    running: alive === true,",
    replace: "    running: false, // 坏实现：不看 alive",
  },
  {
    name: "R2：子代理折叠记忆不带到 child:<id>: 键空间（与父会话撞键）",
    file: "subagent.js",
    find: '      foldKeyPrefix: () => childFoldPrefix(view?.token?.childSessionId),\n      foldedAll: () => false,',
    replace: '      foldKeyPrefix: "", // 坏实现：不隔离键空间\n      foldedAll: () => false,',
  },
  {
    name: "R1：子代理容器不绑共用复制代理（代码块复制又成死链）",
    file: "subagent.js",
    find: "    bindMessageInteractions(box, {",
    replace: "    // 坏实现：不绑 [data-copy] 代理\n    void ({ ",
  },
  {
    name: "S3：patchItem 无条件进父会话锚通道（子代理重画会改写 #messages.scrollTop）",
    file: "messages.js",
    find: "  if (!renderOverride) beginAnchorWrite();",
    replace: "  beginAnchorWrite(); // 坏实现：不区分旁路渲染",
  },
  {
    name: "E3：读失败时改回清空正文（已读内容被错误行替掉）",
    file: "subagent.js",
    find: "    renderErrorBanner(err);",
    replace: '    $("subagent-view-body").textContent = ""; // 坏实现：错误清正文',
  },
  {
    name: "E4：Esc 不先让内层消费（预览/看图开着也把整层关掉）",
    file: "subagent.js",
    find: "  if (innerOverlayOpen()) return; // 内层先消费：不把整层一起关掉",
    replace: "  // 坏实现：不看内层是否开着",
  },
  {
    name: "S1：回底键恒不可见（长内容没有回底入口）",
    file: "subagent.js",
    find: "  const visible = Boolean(view) && subagentJumpVisible(box);",
    replace: "  const visible = false; // 坏实现：不给回底入口",
  },
];

async function selftest() {
  if (baseline.some((r) => !r.ok)) {
    console.error("[selftest] FAIL 真实实现已经是红的（自测只能证明坏样本，先修真实漂移）");
    return 1;
  }
  let bad = 0;
  for (const [index, mutant] of MUTANTS.entries()) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `pi-hub-subagent-${index}-`));
    try {
      fs.cpSync(WEB, tmp, {
        recursive: true,
        filter: (src) => !src.includes(`${path.sep}dist`),
      });
      const real = read(`web/${mutant.file}`);
      if (real.split(mutant.find).length !== 2) {
        console.error(`[selftest] FAIL 坏样本锚点不唯一/不存在：${mutant.name}\n       ← ${mutant.find}`);
        bad++;
        continue;
      }
      const mutated = real.replace(mutant.find, mutant.replace);
      fs.writeFileSync(path.join(tmp, mutant.file), mutated);
      const sources = {
        ...sourcesOf(),
        js: mutant.file === "subagent.js" ? mutated : read("web/subagent.js"),
        model: mutant.file === "model-subagent.js" ? mutated : read("web/model-subagent.js"),
      };
      const results = await runAll({ webDir: tmp, sources });
      const failed = results.filter((r) => !r.ok);
      if (failed.length) {
        console.log(
          `[selftest] OK ${mutant.name} → 红（${failed.length} 条失败：${failed
            .slice(0, 3)
            .map((r) => r.name)
            .join(" / ")}）`,
        );
      } else {
        console.error(`[selftest] FAIL ${mutant.name} → 仍绿（坏实现没被断言抓住）`);
        bad++;
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  if (bad) return 1;
  console.log(`[selftest] OK ${MUTANTS.length} 类坏实现全部必红`);
  return 0;
}

if (SELFTEST) {
  const code = await selftest();
  process.exit(code || (failures ? 1 : 0));
}

console.log(failures ? `\nWEB-SUBAGENT: FAIL (${failures})` : "\nWEB-SUBAGENT: OK");
process.exit(failures ? 1 : 0);
