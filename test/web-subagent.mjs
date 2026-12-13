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
 *      切换路径里没有 `closeChildSession()`/`openChildSession()`、steer 入口可见但禁用且没有请求接线。
 *
 * `--selftest`（阴性控制，规则 30）：把四条关键实现分别改回旧形状（①就地换正文改回
 * `closeChildSession()+openChildSession()` ②不清旧轮询 ③去掉世代号守卫 ④steer 不看能力位），
 * 同一套断言必须判红。改源码副本在临时目录，不碰仓库文件。
 *
 * 与服务端的关系：`agents[]` 的 `childSessionId`/`alive` 由 lane S 的 `GET /v1/subagents` 给（hub v0.35.1）。
 * 用法：node test/web-subagent.mjs [--selftest]（无外部依赖，node 纯逻辑）
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { subagentChildItems, subagentRunHeader } from "../web/model.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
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
check("complete：meta 与 subagentRow 完全同口径（不在这里另算一套）", complete.meta === "reviewer · 1.5s · 工具 0 次 · 4 轮", complete.meta);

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
const nodes = new Map();
function createEl(id = "") {
  const el = {
    id,
    hidden: false,
    _text: "",
    title: "",
    tabIndex: -1,
    className: "",
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    dataset: {},
    attrs: {},
    children: [],
    listeners: {},
    classList: {
      toggle() {},
      add() {},
      remove() {},
      contains: () => false,
    },
    append(...kids) {
      this.children.push(...kids);
    },
    setAttribute(name, value) {
      this.attrs[name] = String(value);
    },
    removeAttribute(name) {
      delete this.attrs[name];
    },
    focus() {},
    addEventListener(type, fn) {
      (this.listeners[type] ||= []).push(fn);
    },
  };
  // 真 DOM 的 textContent：赋值清子节点，读取拼接子树（断言「正文里有没有某段字」要真口径）
  Object.defineProperty(el, "textContent", {
    get() {
      return this._text + this.children.map((child) => child?.textContent ?? "").join("");
    },
    set(value) {
      this._text = String(value ?? "");
      this.children.length = 0;
    },
  });
  return el;
}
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
const pendingFetches = new Map();
let fetchMode = "auto";
const timers = new Set();
globalThis.document = {
  // 模块只按 id 取这几块固定节点：任何 id 都给一个桩，免得改一处 DOM 就 NPE
  getElementById: (id) => node(id),
  createElement: () => createEl(),
  addEventListener() {},
  removeEventListener() {},
};
globalThis.window = { matchMedia: () => ({ matches: false }) };
globalThis.fetch = (urlPath) => {
  const url = String(urlPath);
  calls.push(url);
  if (fetchMode === "manual") {
    return new Promise((resolve, reject) => pendingFetches.set(url, { resolve, reject }));
  }
  return Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify({ messages: [] }) });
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
  pendingFetches.clear();
  timers.clear();
  viewHiddenWrites = [];
  // 节点表原地清空（断言里拿着的 body/list 引用在下一个场景还得是同一块）
  for (const el of nodes.values()) {
    el._hidden = false;
    el._text = "";
    el.children.length = 0;
    el.className = "";
    el.title = "";
    el.dataset = {};
    el.attrs = {};
    el.scrollTop = 0;
    el.scrollHeight = 0;
    el.clientHeight = 0;
  }
  fetchMode = "auto";
}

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
  const steerOn = sub.steerPlan({ capabilities: ["subagent-resume", "subagent-steer"], runId: "run-a", text: " 继续 " });
  check(
    "steerPlan ③：能力位含 subagent-steer ⇒ 带 path 的计划（POST + text 去空白）",
    steerOn.ok === true && steerOn.method === "POST" && steerOn.path === "/v1/subagents/run-a/steer" && steerOn.body?.text === "继续",
    JSON.stringify(steerOn),
  );
  const steerJunk = sub.steerPlan({ capabilities: ["x", 42, null, { name: "subagent-steer" }], runId: "run-a", text: "继续" });
  check("steerPlan ④：能力位夹坏值/对象冒充 ⇒ 不认，仍 server_no_steer", steerJunk.ok === false && steerJunk.reason === "server_no_steer", JSON.stringify(steerJunk));
  check("steerPlan：无 runId ⇒ unknown_run", sub.steerPlan({ capabilities: ["subagent-steer"], runId: "  ", text: "x" }).reason === "unknown_run");
  check("steerPlan：文本为空 ⇒ empty_text", sub.steerPlan({ capabilities: ["subagent-steer"], runId: "r", text: "   " }).reason === "empty_text");
  check("steerPlan：坏入参不抛（null/undefined/字符串）", sub.steerPlan(null).ok === false && sub.steerPlan(undefined).ok === false && sub.steerPlan("nope").reason === "server_no_steer");

  // ---- 列表行 ----
  const rows = sub.subagentSwitchRows(SESSION_AGENTS);
  check("列表行数 = agents[] 条数", rows.length === 4, String(rows.length));
  check(
    "行文案 = label + 「状态 · agent · N 轮」（与面板/页头同源）",
    rows[0].label === "子代理 A" && rows[0].detail === "running · worker · 7 轮",
    rows[0].detail,
  );
  check("alive 行带在跑标记（alive 字段透传）", rows[0].alive === true && rows[3].alive === false);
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

  return results;
}

// ---------- 6) 断言：静态不变量 ----------
/**
 * @param {{html:string, css:string, js:string, panels:string}} src
 */
function sourceAssertions(src) {
  const results = [];
  const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const { html, css, js, panels } = src;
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
    "steer 入口可见但禁用（文案写明服务端未接线）",
    /<button id="subagent-steer"[^>]*disabled/.test(view) && view.includes("服务端未接线"),
    "缺 disabled 或文案",
  );
  check(
    "steer 没有请求接线（不发假请求：subagent.js/panels.js 里没有按 steer 调的 api()）",
    !/api\([^)]*steer/i.test(js) && !/api\([^)]*steer/i.test(panels),
  );

  check("CSS：两栏容器用 flex", /\.subagent-split\s*\{[^}]*display:\s*flex/.test(css));
  check(
    "CSS：窄屏列表变成一行可横滑（不挡标题：仍在正常流里）",
    /@media \(max-width: 899px\)[\s\S]{0,800}?\.subagent-list\s*\{[^}]*overflow-x:\s*auto/.test(css),
  );
  check("CSS：列表栏不飞出文档流（没有 position:absolute/fixed）", !/\.subagent-list\s*\{[^}]*position:\s*(absolute|fixed)/.test(css));
  check("CSS：当前行高亮 + 不可点行置灰", /\.subagent-item\.active\s*\{[^}]*background/.test(css) && /\.subagent-item\.unopenable\s*\{[^}]*opacity/.test(css));

  check("JS：切换入口 = switchChildSession（就地换正文）", /export function switchChildSession\(/.test(js));
  const switchBody = js.slice(js.indexOf("export function switchChildSession("), js.indexOf("export function openChildSession("));
  check("JS：切换路径里不关层也不重进（没有 closeChildSession()/openChildSession()）", switchBody.length > 0 && !switchBody.includes("closeChildSession(") && !switchBody.includes("openChildSession("));
  check("JS：换正文前清旧轮询（不留双轮询）", js.includes("if (plan.cancelPoll) clearPoll();"));
  check("JS：换正文世代号 +1", js.includes("if (plan.bumpGeneration) generation += 1;"));
  check("JS：晚到的旧响应按世代号丢弃", /const stillCurrent = \(token\) => Boolean\(view\) && token\.gen === generation;/.test(js));
  check("JS：只有一枚轮询定时器（换行/关层都走 clearPoll）", js.includes("let pollTimer = 0;") && js.includes("function clearPoll()"));
  check("JS：不写父会话 state.sessionId（父会话流与草稿不受影响）", !/state\.sessionId\s*=/.test(js));
  check("JS：只读红线没动（子会话只发 GET /history，不开 SSE）", js.includes("/history?limit=") && !js.includes("/events"));
  check("JS：关层清列表与正文（退出视图不留旧行）", /export function closeChildSession\(/.test(js) && js.includes('const list = $("subagent-view-list")'));
  check("JS：面板把本会话完整 agents[] 递进层里", /openChildSession\(raw, rawAgents\)/.test(panels));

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
  check("晚到：b 自己的失败照样落屏（守卫没把新行也挡掉）", body.textContent.includes("b-fail"), body.textContent);
  fetchMode = "auto";

  // ---- 场景 3：退出视图清掉所有轮询 ----
  sub.closeChildSession();
  const afterClose = sub.subagentViewStats();
  check("关层：清所有轮询定时器（在跑 = 0）", timers.size === 0 && afterClose.pollPending === 0, `timers=${timers.size}`);
  check("关层：层隐藏、列表与正文清空", viewNode.hidden === true && listNode.children.length === 0 && body.textContent === "");
  check("关层：父会话 id 仍不动", state.sessionId === "parent-1", state.sessionId);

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
  return results;
}

const sourcesOf = () => ({
  html: read("web/index.html"),
  css: read("web/style.css"),
  js: read("web/subagent.js"),
  panels: read("web/panels.js"),
});

const baseline = await runAll({ webDir: path.join(ROOT, "web"), sources: sourcesOf() });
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
    name: "steer 不看能力位（没有端点也给出请求计划）",
    file: "subagent.js",
    find: '  if (!caps.includes(SUBAGENT_STEER_CAPABILITY)) return { ok: false, reason: "server_no_steer" };',
    replace: "  // 坏实现：不看服务端能力位",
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
      fs.cpSync(path.join(ROOT, "web"), tmp, {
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
      const sources = { ...sourcesOf(), js: mutant.file === "subagent.js" ? mutated : read("web/subagent.js") };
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
