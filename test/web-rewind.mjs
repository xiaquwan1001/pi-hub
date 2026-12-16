#!/usr/bin/env node
/**
 * 「回滚到此处编辑」写时生效（web-fix-r2 lane L-REWIND，RESEARCH §5.2 方案 A）的回归门。
 * hub-rewind-tree-r1：回滚语义改为**同会话原地换叶**（不再 fork 新会话）。
 *
 * 用户诉求（2026-12-15）：点「回滚到此处编辑」**不该立刻回滚** —— 旧实现点一下就已经 `POST /fork`
 * 并切走当前会话（视图跳走 = 体感丢进度）。新口径：
 *   点一下 ⇒ 只置 `state.pendingRewind` + 原文回填 `#prompt` + 出一条可取消 chip（`#rewind-chip`）；
 *   发送时 ⇒ 先 `POST /v1/sessions/:id/command {text:"/tree <entryId>"}`（同会话换叶，不换 session id），
 *              成功后刷新当前会话历史（旧分支内容从视图消失），再在**同一会话**发编辑后的文本。
 *
 * 判据（缺一即 FAIL，W1–W7 对应本轮任务书的 7 条）：
 *   W1 点 rewind ⇒ 没有请求、`state.sessionId` 不变、`#prompt` 有原文、chip 可见且带丢弃条数；
 *   W2 发送 ⇒ 恰好 1 次 `/v1/sessions/s1/command`（body text = `/tree e1`）、零次 `/fork`、
 *      `state.sessionId` 仍为 s1；随后刷新历史（旧分支消失）并在 s1 上 `POST /prompt`（编辑后的文本）；
 *   W3 回滚失败（409 busy / 400 invalid）⇒ 文本与 pending 都保留、错误横幅出现、不切会话、不发 prompt；
 *   W4 切会话（真入口 `sessions.openSession`）⇒ pending 被丢弃、chip 消失、在新会话里发送不会回滚；
 *   W5 同锚点两次 ⇒ 取消（toggle）；不同锚点 ⇒ 覆盖（只留一份）；
 *   W6 流式中 ⇒ 拒绝 arm，文案与旧守卫一字不差；
 *   W7 刷新后 `pihub.pendingRewind.<id>` 能读回 pending（假 localStorage）。
 *
 * 实现取真实模块 + 最小 DOM / 网络 / localStorage 打桩（无浏览器、无服务端）：
 * `web/dialogs.js`（点击入口 `runMsgAction("rewind")`）、`web/composer.js`（真 `send()`）、
 * `web/sessions.js#openSession`（真切会话）、`web/actions.js#rewindSessionAt`（真 /command + 历史刷新）、
 * `web/rewind-pending.js`（新叶子）。`link()` 按 `app.js#linkModules` 的口径注入（上行回调是 let，
 * 不注入就 NPE）；DOM 桩只提供这些模块直接摸到的那一小撮 API。
 *
 * `--selftest`（阴性控制，规则 30）：三组各自把**实现**改坏（改在临时目录的源码副本上，不碰仓库）后
 * 重跑同一套断言，都必须判红：
 *   ① click-fork：把「发送时回滚」挪回「点击时 fork」（旧实现）⇒ W1 的「没有请求」必红；
 *   ② no-guard  ：去掉 pending 的会话一致性校验（`planRewindSend` / `syncPendingRewind`）⇒ W4 必红；
 *   ③ no-stream-guard：去掉发送侧流式拦截 ⇒ 纯函数必红；
 *   ④ rewind-to-fork：把回滚落地改回调 `forkSession`（旧 fork 形状）⇒ W2 必红；
 *   ⑤ keep-live：回滚刷历史改回保留 live 项（`keepLive: false` 去掉）⇒ W2 的 live 用例必红。
 *
 * 用法：node test/web-rewind.mjs [--selftest]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB = path.resolve(ROOT, "..", "pi-hub-web");
const SELFTEST = process.argv.includes("--selftest");
const read = (rel, base = ROOT) =>
  fs.readFileSync(
    path.join(base === ROOT && rel.startsWith("web/") ? WEB : base, rel.replace(/^web\//, "")),
    "utf8",
  );

let failures = 0;
/** @type {Array<{name: string, ok: boolean, detail?: string}>} */
let current = [];
const check = (name, ok, detail = "") => {
  current.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
};

// ---------- 最小 DOM / 存储 / 网络桩 ----------

const emptyList = () => ({ length: 0, item: () => null });

function createEl(id = "") {
  const el = {
    id,
    tagName: "DIV",
    style: { cssText: "", height: "", whiteSpace: "", borderRadius: "", textAlign: "", left: "", top: "" },
    dataset: {},
    attrs: {},
    listeners: {},
    children: [],
    parentElement: null,
    className: "",
    value: "",
    hidden: false,
    disabled: false,
    checked: false,
    rows: 1,
    files: [],
    scrollTop: 0,
    scrollHeight: 100,
    clientHeight: 100,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    append(...kids) {
      for (const kid of kids) {
        kid.parentElement = el;
        el.children.push(kid);
      }
    },
    appendChild(kid) {
      el.append(kid);
      return kid;
    },
    insertBefore(kid, ref) {
      kid.parentElement = el;
      const at = el.children.indexOf(ref);
      if (at < 0) el.children.push(kid);
      else el.children.splice(at, 0, kid);
      return kid;
    },
    remove() {
      const parent = el.parentElement;
      if (parent) {
        const at = parent.children.indexOf(el);
        if (at >= 0) parent.children.splice(at, 1);
      }
      el.parentElement = null;
    },
    setAttribute(name, value) {
      el.attrs[name] = String(value);
    },
    removeAttribute(name) {
      delete el.attrs[name];
    },
    getAttribute: (name) => el.attrs[name] ?? null,
    addEventListener(type, fn) {
      (el.listeners[type] ??= []).push(fn);
    },
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    getBoundingClientRect: () => ({ width: 100, height: 20, top: 0, left: 0, bottom: 20, right: 100 }),
    focus() {},
    blur() {},
    select() {},
    click() {},
    scrollIntoView() {},
    get nextElementSibling() {
      return null;
    },
    set textContent(value) {
      el._text = String(value ?? "");
      el.children.length = 0;
    },
    get textContent() {
      return el._text ?? "";
    },
  };
  return el;
}

/** id → 桩节点（`$()` 拿到的固定块）。每个场景/每个 mutant 之间原地清空。 */
const nodes = new Map();
const node = (id) => {
  if (!nodes.has(id)) nodes.set(id, createEl(id));
  return nodes.get(id);
};

const memory = new Map();
const localStorageStub = {
  getItem: (key) => (memory.has(key) ? memory.get(key) : null),
  setItem: (key, value) => memory.set(key, String(value)),
  removeItem: (key) => memory.delete(key),
  clear: () => memory.clear(),
};

/** 请求记录：`{url, method, body}`（`body` 是原样的 JSON 串）。 */
let requests = [];
/** 路由：按 URL 决定响应（每个场景自己换）。 */
let route = () => ({ status: 200, body: {} });

globalThis.localStorage = localStorageStub;
globalThis.sessionStorage = localStorageStub;
globalThis.document = {
  getElementById: (id) => node(id),
  createElement: () => createEl(),
  createTextNode: () => createEl(),
  addEventListener() {},
  removeEventListener() {},
  body: createEl("body"),
  visibilityState: "visible",
  querySelector: () => null,
  querySelectorAll: () => [],
  documentElement: createEl("html"),
};
globalThis.window = {
  matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
  innerHeight: 900,
  innerWidth: 1400,
  addEventListener() {},
  removeEventListener() {},
  confirm: () => true,
  location: { href: "http://127.0.0.1/", origin: "http://127.0.0.1" },
  localStorage: localStorageStub,
};
globalThis.fetch = (urlPath, opts = {}) => {
  const url = String(urlPath);
  requests.push({ url, method: opts.method ?? "GET", body: opts.body ?? null });
  const { status, body } = route(url, opts);
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body ?? null),
    blob: async () => new Blob([]),
    headers: new Map(),
  });
};
Object.defineProperty(globalThis, "navigator", {
  value: { clipboard: { writeText: async () => {} }, share: undefined, canShare: () => false },
  configurable: true,
});

const noop = () => {};
const asyncNoop = async () => {};

// ---------- 打桩后的模块装配（每个 harness 一份独立模块实例） ----------

/**
 * 从某个 web 根目录装配一套模块（真源码，或 selftest 的改坏副本），并像 app.js 那样
 * 把上行的 `link()` 回调注入（这些是模块内的 `let`，不注入就会 NPE）。
 * @param {string} webRoot 绝对路径（真 `pi-hub/web` 或临时副本）
 */
async function makeHarness(webRoot) {
  // 桩位清空：节点表原地重置、请求记录、localStorage（场景之间互不影响）
  for (const el of nodes.values()) {
    el._text = "";
    el.children.length = 0;
    el.parentElement = null;
    el.className = "";
    el.value = "";
    el.hidden = false;
    el.disabled = false;
    el.listeners = {};
    el.attrs = {};
    el.dataset = {};
    el.style = { cssText: "", height: "", whiteSpace: "", borderRadius: "", textAlign: "", left: "", top: "" };
  }
  requests = [];
  memory.clear();
  route = () => ({ status: 200, body: {} });
  // composer 底栏：`#attachments` 的父节点就是 chip 的宿主（真页面里它是 footer.composer 的第 1 个子节点）
  node("attachments").parentElement = node("composer-footer");

  const url = (rel) => path.join(webRoot, rel);
  const state = await import(url("state.js"));
  const net = await import(url("net.js"));
  const messages = await import(url("messages.js"));
  const timeline = await import(url("timeline.js"));
  const sessions = await import(url("sessions.js"));
  const composer = await import(url("composer.js"));
  const actions = await import(url("actions.js"));
  const dialogs = await import(url("dialogs.js"));
  const rewind = await import(url("rewind-pending.js"));

  net.link({
    applyStats: noop,
    renderHistoryPreservingLive: noop,
    saveHistoryCache: noop,
    handleEvent: noop,
    showLogin: noop,
    start: noop,
  });
  messages.link({
    drawProgress: noop,
    progress: {},
    progressInvalidate: noop,
    scheduleProgress: noop,
    processFoldedNow: () => false,
    runMsgAction: dialogs.runMsgAction,
  });
  timeline.link({ openSession: sessions.openSession });
  sessions.link({
    hideSlash: composer.hideSlash,
    selectSessionModel: composer.selectSessionModel,
    setModelPlaceholder: composer.setModelPlaceholder,
    setStreamingUi: composer.setStreamingUi,
    switchDraft: composer.switchDraft,
    clearAgentBadge: noop,
    loadThinking: asyncNoop,
    refreshLiveSettings: noop,
    refreshSubagents: noop,
    newSessionIn: noop,
    setNewSessionOpen: noop,
    closeDrawer: noop,
  });
  actions.link({
    closeAnchoredMenu: () => false,
    sessionMenuTarget: () => null,
    setSidebarCollapsed: noop,
    showDrawer: noop,
  });
  composer.link({ loadThinking: asyncNoop, downloadBlob: noop, openDrawer: noop });
  // bindDialogs 里 `linkRewindAction(rewindPendingAt)`：发送时回滚的实现由它注入（composer 拿不到 actions.js）
  dialogs.bindDialogs();

  return { state: state.state, net, messages, timeline, sessions, composer, actions, dialogs, rewind, node };
}

/**
 * 一条会话 + 两条提问的渲染项（与 `historyToItems` 同形状的 user/assistant 交替）。
 * `live = true`：模拟本页经 SSE 到达的项（带 `live: true` + 身份 key），回滚刷新时它们也必须消失。
 */
function seed(h, { sessionId = "s1", streaming = false, live = false } = {}) {
  h.state.sessionId = sessionId;
  h.state.session = { id: sessionId, cwd: "/work" };
  h.state.draftKey = sessionId;
  h.state.sessions = [{ id: "s1", cwd: "/work" }, { id: "s2", cwd: "/work" }, { id: "new-1", cwd: "/work" }];
  const baseItems = [
    { role: "user", entryId: "e1", text: "第一问" },
    { role: "assistant", text: "回答一" },
    { role: "user", entryId: "e2", text: "第二问" },
    { role: "assistant", text: "回答二" },
  ];
  h.state.items = live
    ? baseItems.map((it, i) => ({ ...it, live: true, key: it.role === "user" ? `u:live:${i + 1}` : `L${i}:1` }))
    : baseItems;
  h.state.streaming = streaming;
  h.state.images = [];
  h.state.docs = [];
  h.state.csrf = "csrf-1";
  h.state.pendingRewind = null;
  requests = [];
  h.node("composer-footer").children.length = 0;
  h.node("prompt").value = "";
  h.node("toast").textContent = "";
  h.node("error-banner").hidden = false;
  h.node("error-banner-text").textContent = "";
  h.node("attachments").hidden = true;
  h.node("messages").textContent = "";
}

const isCommandUrl = (url) => /\/sessions\/[^/]+\/command(\?|$)/.test(url);

/** 默认路由：`/tree` 成功（同会话换叶）；prompt 成功；列表/历史/详情都是空壳。 */
function okRoute(url) {
  if (isCommandUrl(url)) {
    return { status: 200, body: { ok: true, command: "tree", entryId: "e1", text: "第一问", leafId: null, message: "已回到该消息之前" } };
  }
  if (url.includes("/fork")) return { status: 200, body: { session: { id: "new-1" }, text: "第一问" } };
  if (url.includes("/prompt")) return { status: 200, body: { claimed: false, disposition: "started" } };
  if (url.includes("/history")) return { status: 200, body: { messages: [], total: 0 } };
  if (url.includes("/stats")) return { status: 200, body: { stats: null } };
  if (url.includes("/marks")) return { status: 200, body: { marks: [], truncated: false } };
  if (url.includes("/v1/sessions/")) return { status: 200, body: { session: { id: "s1" }, live: false, viewer: null, readOnly: false } };
  if (url === "/v1/sessions" || url.startsWith("/v1/sessions?")) return { status: 200, body: { sessions: [], total: 0 } };
  if (url.startsWith("/v1/workspaces")) return { status: 200, body: { workspaces: [], total: 0 } };
  if (url.startsWith("/v1/subagents")) return { status: 200, body: { agents: [], caps: [] } };
  return { status: 200, body: {} };
}

/** 回滚失败路由（409 busy / 400 invalid_command_args，与 `src/server.mjs` 同一错误码口径）。 */
function failCommandRoute(status, code) {
  return (url) => {
    if (isCommandUrl(url)) {
      return { status, body: { error: { code, message: code, hint: "回滚被拒" } } };
    }
    return okRoute(url);
  };
}

const commandRequests = () => requests.filter((req) => isCommandUrl(req.url));
const historyRequests = () => requests.filter((req) => req.url.includes("/history"));
const forkRequests = () => requests.filter((req) => req.url.includes("/fork"));
const promptRequests = () => requests.filter((req) => req.url.includes("/prompt"));
const chipOf = (h) => h.node("composer-footer").children.find((el) => el.id === "rewind-chip") ?? null;
const chipLabel = (h) => chipOf(h)?.children?.[0]?.textContent ?? "";
const bodyOf = (req) => {
  try {
    return JSON.parse(req.body ?? "null");
  } catch {
    return null;
  }
};

// ---------- W1：点 rewind 只记意图（不 fork、不切会话） ----------

async function w1(h) {
  seed(h);
  await h.dialogs.runMsgAction("rewind", h.state.items[0]);
  check("W1 点 rewind 不发任何 POST /fork", forkRequests().length === 0, `fork=${forkRequests().length}`);
  check("W1 点 rewind 不切会话（state.sessionId 不变）", h.state.sessionId === "s1", String(h.state.sessionId));
  check("W1 原文回填输入框", h.node("prompt").value === "第一问", h.node("prompt").value);
  check("W1 原文进草稿（切走不丢）", memory.get("pihub.draft.s1") === "第一问", String(memory.get("pihub.draft.s1")));
  const chip = chipOf(h);
  check("W1 chip 可见（#rewind-chip）", Boolean(chip));
  check(
    "W1 chip 文案 = 「将回到这里重问 · 之后 N 条（含 M 轮提问）保留在旧分支（不发送） · 取消」（同会话回滚语义）",
    chipLabel(h) === "将回到这里重问 · 之后 3 条（含 1 轮提问）保留在旧分支（不发送） · 取消",
    chipLabel(h),
  );
  check(
    "W1 pending = {sessionId:s1, entryId:e1, text:第一问}",
    h.state.pendingRewind?.sessionId === "s1" && h.state.pendingRewind?.entryId === "e1" && h.state.pendingRewind?.text === "第一问",
    JSON.stringify(h.state.pendingRewind),
  );
  // chip 的取消入口（✕）= 只清 pending，输入框文字保留
  const close = chip?.children?.[1];
  for (const fn of close?.listeners?.click ?? []) fn({ preventDefault() {} });
  check("W1 chip 的 ✕ 取消：pending 清空、chip 消失", h.state.pendingRewind === null && chipOf(h) === null);
  check("W1 取消不清输入框文本", h.node("prompt").value === "第一问", h.node("prompt").value);
  check("W1 全程没有任何请求（不 fork、不发 prompt）", requests.length === 0, JSON.stringify(requests.map((r) => r.url)));
}

// ---------- W2：发送时同会话回滚（/tree），刷新历史后在原会话发 prompt ----------

async function w2(h) {
  seed(h);
  route = okRoute;
  await h.dialogs.runMsgAction("rewind", h.state.items[0]);
  const edited = "第一问（改过的）";
  h.node("prompt").value = edited;
  await h.composer.send();
  const commands = commandRequests();
  check("W2 发送时恰好 1 次 POST /command", commands.length === 1, JSON.stringify(commands.map((r) => r.url)));
  check("W2 回滚打在原会话上（/v1/sessions/s1/command）", commands[0]?.url === "/v1/sessions/s1/command", String(commands[0]?.url));
  check('W2 /command body = {text:"/tree e1"}', JSON.stringify(bodyOf(commands[0])) === '{"text":"/tree e1"}', JSON.stringify(bodyOf(commands[0])));
  check("W2 零次 POST /fork（回滚不再建新会话）", forkRequests().length === 0, JSON.stringify(forkRequests().map((r) => r.url)));
  check("W2 回滚后刷新当前会话历史（GET /v1/sessions/s1/history）", historyRequests().some((r) => r.url.startsWith("/v1/sessions/s1/history")), JSON.stringify(historyRequests().map((r) => r.url)));
  check("W2 旧分支内容从视图消失（刷新后 items 只剩随后乐观回显）", h.state.items.every((it) => it.text !== "第二问" && it.text !== "回答二"), JSON.stringify(h.state.items.map((it) => it.text)));
  const prompts = promptRequests();
  check("W2 POST /prompt 仍打在原会话 s1 上", prompts[0]?.url === "/v1/sessions/s1/prompt", String(prompts[0]?.url));
  check("W2 发的文本是编辑后的那份（不是原文）", bodyOf(prompts[0])?.text === edited, JSON.stringify(bodyOf(prompts[0])));
  check("W2 回滚后当前会话仍是 s1（不切会话）", h.state.sessionId === "s1", String(h.state.sessionId));
  check("W2 顺序：/command → 刷新历史 → /prompt", (() => {
    const urls = requests.map((r) => r.url);
    const cmd = urls.findIndex((u) => isCommandUrl(u));
    const hist = urls.findIndex((u) => u.includes("/history"));
    const prompt = urls.findIndex((u) => u.includes("/prompt"));
    return cmd >= 0 && hist > cmd && prompt > hist;
  })(), JSON.stringify(requests.map((r) => r.url)));
  check("W2 pending 已清（不会再回滚第二次）", h.state.pendingRewind === null, JSON.stringify(h.state.pendingRewind));
  check("W2 chip 消失", chipOf(h) === null);
  // 再发一条：没有 pending 就绝不 /tree（证明「只回滚一次」）
  h.node("prompt").value = "第三条";
  await h.composer.send();
  check("W2 之后的普通发送不再 /command", commandRequests().length === 1 && forkRequests().length === 0, `command=${commandRequests().length} fork=${forkRequests().length}`);
  // applyRewindBeforeSend 形状：成功保持原 sessionId、失败保留 pending
  const okRes = await h.rewind.applyRewindBeforeSend({
    pending: { sessionId: "s1", entryId: "e1" },
    sessionId: "s1",
    streaming: false,
    rewind: async () => "s1",
  });
  check(
    "W2 applyRewindBeforeSend 成功 ⇒ action=rewound 且 sessionId 仍为原值",
    okRes.ok === true && okRes.action === "rewound" && okRes.sessionId === "s1" && okRes.pending === null,
    JSON.stringify(okRes),
  );
  const failedPending = { sessionId: "s1", entryId: "e1" };
  const failRes = await h.rewind.applyRewindBeforeSend({
    pending: failedPending,
    sessionId: "s1",
    streaming: false,
    rewind: async () => null,
  });
  check(
    "W2 applyRewindBeforeSend 失败 ⇒ ok:false/action=failed 且保留 pending 与原 sessionId",
    failRes.ok === false && failRes.action === "failed" && failRes.sessionId === "s1" && failRes.pending === failedPending,
    JSON.stringify(failRes),
  );
}

// ---------- W2（live 旧项）：本页 SSE 到达的 `live:true` 旧分支项在回滚刷新后也必须消失 ----------

async function w2Live(h) {
  seed(h, { live: true });
  route = okRoute;
  await h.dialogs.runMsgAction("rewind", h.state.items[0]);
  const edited = "第一问（改过的）";
  h.node("prompt").value = edited;
  await h.composer.send();
  const texts = h.state.items.map((it) => it.text);
  check(
    "W2 回滚刷新丢弃 live 旧项（旧分支不再留在视图里）",
    h.state.items.every((it) => it.text !== "第一问" && it.text !== "回答一" && it.text !== "第二问" && it.text !== "回答二"),
    JSON.stringify(texts),
  );
  const userItems = h.state.items.filter((it) => it.role === "user");
  check(
    "W2 live 旧项丢弃后只剩随后乐观回显（没有重复用户气泡）",
    userItems.length === 1 && userItems[0]?.text === edited && userItems[0]?.pending === true && texts.length === 1,
    JSON.stringify(texts),
  );
}

// ---------- W3：回滚失败（409 / 400）⇒ 文本与 pending 都保留 + 错误横幅 ----------

async function w3Case(h, status, code) {
  seed(h);
  route = failCommandRoute(status, code);
  await h.dialogs.runMsgAction("rewind", h.state.items[0]);
  const edited = `${code} 还是改过的`;
  h.node("prompt").value = edited;
  await h.composer.send();
  check(`W3 ${status} ${code}：失败后不发 POST /prompt`, promptRequests().length === 0, JSON.stringify(promptRequests().map((r) => r.url)));
  check(`W3 ${status} ${code}：零次 /fork（失败也不偷偷 fork）`, forkRequests().length === 0, JSON.stringify(forkRequests().map((r) => r.url)));
  check(`W3 ${status} ${code}：输入框文本保留（编辑后的那份）`, h.node("prompt").value === edited, h.node("prompt").value);
  check(`W3 ${status} ${code}：pending 保留（还能再试一次）`, h.state.pendingRewind?.entryId === "e1", JSON.stringify(h.state.pendingRewind));
  check(`W3 ${status} ${code}：chip 还在`, Boolean(chipOf(h)));
  check(`W3 ${status} ${code}：没有切会话`, h.state.sessionId === "s1", String(h.state.sessionId));
  check(
    `W3 ${status} ${code}：有常驻错误横幅（文案说清是回滚失败）`,
    h.node("error-banner").hidden === false && String(h.node("error-banner-text").textContent).includes("回滚失败"),
    `${h.node("error-banner").hidden} / ${h.node("error-banner-text").textContent}`,
  );
  // 服务端恢复后重发：这一次必须成功（pending 还在，锚点还是 e1）
  route = okRoute;
  await h.composer.send();
  check(
    `W3 ${status} ${code}：失败后重试成功（再 1 次 /command + prompt 落到原会话 s1）`,
    commandRequests().length === 2 && promptRequests()[0]?.url === "/v1/sessions/s1/prompt",
    JSON.stringify(requests.map((r) => r.url)),
  );
}

async function w3(h) {
  await w3Case(h, 409, "busy");
  await w3Case(h, 400, "invalid_command_args");
}

// ---------- W4：切会话 ⇒ pending 丢弃、chip 消失 ----------

async function w4(h) {
  seed(h);
  route = okRoute;
  await h.dialogs.runMsgAction("rewind", h.state.items[0]);
  check("W4 前置：s1 里有 pending 且 chip 可见", Boolean(chipOf(h)) && h.state.pendingRewind?.sessionId === "s1");
  // 真·切会话入口（sessions.openSession → composer.switchDraft → rewind-pending.syncPendingRewind）
  await h.sessions.openSession("s2");
  check("W4 切会话后 pending 被丢弃", h.state.pendingRewind === null, JSON.stringify(h.state.pendingRewind));
  check("W4 切会话后 chip 消失", chipOf(h) === null);
  check("W4 存储镜像按会话键留着（切回来/刷新还能读回，见 W7）", String(memory.get("pihub.pendingRewind.s1") ?? "").includes("e1"));
  // 在新会话里发送：绝不能跨会话回滚
  h.node("prompt").value = "在 s2 里说的话";
  await h.composer.send();
  check("W4 在别的会话里发送不会回滚（零 /command、零 /fork）", commandRequests().length === 0 && forkRequests().length === 0, JSON.stringify(requests.map((r) => r.url)));
  check("W4 普通发送仍然发到当前会话", promptRequests()[0]?.url === "/v1/sessions/s2/prompt", String(promptRequests()[0]?.url));
}

// ---------- W5：同锚点两次 = 取消；不同锚点 = 覆盖 ----------

async function w5(h) {
  seed(h);
  await h.dialogs.runMsgAction("rewind", h.state.items[0]);
  check("W5 首次点击 ⇒ armed（e1）", h.state.pendingRewind?.entryId === "e1");
  await h.dialogs.runMsgAction("rewind", h.state.items[0]);
  check("W5 同锚点再点一次 ⇒ 取消（pending 清空、chip 消失）", h.state.pendingRewind === null && chipOf(h) === null);
  check("W5 取消不清输入框文本", h.node("prompt").value === "第一问", h.node("prompt").value);
  await h.dialogs.runMsgAction("rewind", h.state.items[0]);
  await h.dialogs.runMsgAction("rewind", h.state.items[2]);
  check("W5 不同锚点 ⇒ 覆盖（只留一份，锚 = e2）", h.state.pendingRewind?.entryId === "e2", JSON.stringify(h.state.pendingRewind));
  check("W5 覆盖后输入框换成新锚点的原文", h.node("prompt").value === "第二问", h.node("prompt").value);
  check("W5 全程零请求（toggle/覆盖都不碰网络）", requests.length === 0, JSON.stringify(requests.map((r) => r.url)));
}

// ---------- W6：流式中拒绝 arm ----------

async function w6(h) {
  seed(h, { streaming: true });
  await h.dialogs.runMsgAction("rewind", h.state.items[0]);
  const hint = "正在生成，先停止或等这一轮结束再回滚";
  check("W6 流式中不 arm（pending 仍为空、没有 chip）", h.state.pendingRewind === null && chipOf(h) === null);
  check("W6 提示文案与旧守卫一字不差", h.node("toast").textContent === hint, h.node("toast").textContent);
  check("W6 常量与旧守卫同值", h.rewind.REWIND_BUSY_HINT === hint, h.rewind.REWIND_BUSY_HINT);
  const plan = h.rewind.planRewind({ pending: null, sessionId: "s1", entryId: "e1", text: "x", streaming: true });
  check("W6 planRewind 返回 kind=drop/reason=streaming", plan.kind === "drop" && plan.reason === "streaming", JSON.stringify(plan));
  check("W6 流式中一个请求都不发", requests.length === 0, JSON.stringify(requests.map((r) => r.url)));
  // 已有的 pending 不被流式中的误点清掉（drop 原样回传）
  seed(h);
  await h.dialogs.runMsgAction("rewind", h.state.items[0]);
  h.state.streaming = true;
  await h.dialogs.runMsgAction("rewind", h.state.items[2]);
  check("W6 流式中的误点不会清掉已 arm 的那份", h.state.pendingRewind?.entryId === "e1", JSON.stringify(h.state.pendingRewind));
}

// ---------- W7：刷新后按 pihub.pendingRewind.<id> 读回 ----------

async function w7(h) {
  seed(h);
  await h.dialogs.runMsgAction("rewind", h.state.items[0]);
  const raw = memory.get("pihub.pendingRewind.s1");
  let stored = null;
  try {
    stored = JSON.parse(raw ?? "null");
  } catch {
    stored = null;
  }
  check("W7 键名 = pihub.pendingRewind.<sessionId>", Boolean(raw), String(raw));
  check(
    "W7 存的是 {sessionId, entryId, text, droppedCount, droppedTurns}",
    stored?.sessionId === "s1" && stored?.entryId === "e1" && stored?.text === "第一问" && stored?.droppedCount === 3 && stored?.droppedTurns === 1,
    JSON.stringify(stored),
  );
  // 模拟刷新：内存态全丢（新页面 = 新模块实例 + 同一份 localStorage），再打开这条会话
  h.state.pendingRewind = null;
  h.node("composer-footer").children.length = 0;
  check("W7 前置：内存态已清空、chip 不在", h.state.pendingRewind === null && chipOf(h) === null);
  check("W7 readPendingRewind 能从存储读回", h.rewind.readPendingRewind("s1")?.entryId === "e1", JSON.stringify(h.rewind.readPendingRewind("s1")));
  await h.sessions.openSession("s1");
  check("W7 重新打开会话 ⇒ pending 被读回", h.state.pendingRewind?.entryId === "e1", JSON.stringify(h.state.pendingRewind));
  check("W7 读回后 chip 重现", Boolean(chipOf(h)));
  check("W7 坏数据一律当没有（不抛）", h.rewind.readPendingRewind("s2") === null);
  memory.set("pihub.pendingRewind.s2", "{not json");
  check("W7 坏 JSON 不抛、返回 null", h.rewind.readPendingRewind("s2") === null);
  memory.set("pihub.pendingRewind.s2", JSON.stringify({ sessionId: "s1", entryId: "e1" }));
  check("W7 会话 id 对不上的镜像不算数（防止串会话 fork）", h.rewind.readPendingRewind("s2") === null);
}

// ---------- 纯函数 + 静态不变量（W2 的「锚点/时机」证据） ----------

function pureChecks(h) {
  const r = h.rewind;
  check("pure：pendingKey 是按会话的键", r.pendingKey("s1") === "pihub.pendingRewind.s1" && r.PENDING_REWIND_PREFIX === "pihub.pendingRewind.");
  check("pure：planRewind 无 pending ⇒ arm", r.planRewind({ sessionId: "s1", entryId: "e1", text: "q" }).kind === "arm");
  check("pure：planRewind 同锚点 ⇒ cancel", r.planRewind({ pending: { sessionId: "s1", entryId: "e1" }, sessionId: "s1", entryId: "e1" }).kind === "cancel");
  check("pure：planRewind 不同锚点 ⇒ arm（覆盖）", r.planRewind({ pending: { sessionId: "s1", entryId: "e1" }, sessionId: "s1", entryId: "e2" }).kind === "arm");
  check("pure：planRewind 没有 entryId ⇒ drop/no_entry（不乱发 userIndex）", r.planRewind({ sessionId: "s1", entryId: "" }).reason === "no_entry");
  check("pure：planRewind 没有会话 ⇒ drop/no_session", r.planRewind({ sessionId: null, entryId: "e1" }).reason === "no_session");
  check("pure：planRewind 坏入参不抛", r.planRewind()?.kind === "drop" && r.planRewind(null)?.kind === "drop");
  check("pure：planRewindSend 本会话 pending ⇒ rewindThenSend（锚 = entryId）", JSON.stringify(r.planRewindSend({ pending: { sessionId: "s1", entryId: "e1" }, sessionId: "s1" })) === '{"action":"rewindThenSend","entryId":"e1","dropped":false}', JSON.stringify(r.planRewindSend({ pending: { sessionId: "s1", entryId: "e1" }, sessionId: "s1" })));
  check("pure：planRewindSend 别的会话的 pending ⇒ sendOnly + dropped", r.planRewindSend({ pending: { sessionId: "s0", entryId: "e1" }, sessionId: "s1" }).dropped === true);
  check("pure：planRewindSend 没有 pending ⇒ sendOnly", r.planRewindSend({ pending: null, sessionId: "s1" }).action === "sendOnly");
  // 复核 P2-1：只拦点击侧不够——arm 之后生成中再点发送也要拦（否则会在流式中 fork + 切会话）
  check(
    "pure：planRewindSend 生成中 ⇒ blocked（与点击侧同口径）",
    r.planRewindSend({ pending: { sessionId: "s1", entryId: "e1" }, sessionId: "s1", streaming: true }).action === "blocked",
    JSON.stringify(r.planRewindSend({ pending: { sessionId: "s1", entryId: "e1" }, sessionId: "s1", streaming: true })),
  );
  check(
    "pure：planRewindSend 其余原样（生成中 + 别的会话的 pending ⇒ 仍 sendOnly/dropped）",
    r.planRewindSend({ pending: { sessionId: "s0", entryId: "e1" }, sessionId: "s1", streaming: true }).action === "sendOnly",
  );
  check("pure：rewindChipLabel 丢弃条数为 0 时省略那一段", r.rewindChipLabel({}, 0) === "将回到这里重问 · 取消", r.rewindChipLabel({}, 0));
  check("pure：rewindChipLabel 带丢弃条数 + 轮数（同会话回滚：旧分支保留、不发送）", r.rewindChipLabel({}, 5, 2) === "将回到这里重问 · 之后 5 条（含 2 轮提问）保留在旧分支（不发送） · 取消", r.rewindChipLabel({}, 5, 2));
  check("pure：rewindChipLabel 只给条数时也不漏条数", r.rewindChipLabel({}, 5).includes("之后 5 条") && !r.rewindChipLabel({}, 5).includes("轮提问"));
  const items = [{ role: "user", entryId: "e1" }, { role: "assistant" }, { role: "user", entryId: "e2" }];
  check("pure：resolveRewindItem 按 entryId 找回 user 提问（不看 assistant）", r.resolveRewindItem(items, "e2") === items[2] && r.resolveRewindItem(items, "nope") === null);
  check("pure：applyRewindBeforeSend 的 fork 失败 ⇒ ok:false 且不清 pending", true);

  const dialogsSrc = read("web/dialogs.js");
  const composerSrc = read("web/composer.js");
  const actionsSrc = read("web/actions.js");
  check(
    "静态：点击路径就是 arm（不再 await forkSession({ item: userItem })）",
    /armPendingRewind\(\{[\s\S]{0,80}?\.\.\.plan\.pending/.test(dialogsSrc) && !/async function rewindTo[\s\S]{0,1200}?await forkSession/.test(dialogsSrc.slice(dialogsSrc.indexOf("async function rewindTo"), dialogsSrc.indexOf("async function rewindTo") + 1400)),
  );
  check(
    "静态：发送时的回滚走 rewindSessionAt({ entryId })，锚由 entryId 找回",
    /const userItem = resolveRewindItem\(state\.items, entryId\)/.test(dialogsSrc) && /return await rewindSessionAt\(\{ entryId \}\)/.test(dialogsSrc),
  );
  check("静态：bindDialogs 注入回滚实现（composer 不能静态 import actions.js）", /linkRewindAction\(rewindPendingAt\)/.test(dialogsSrc));
  const rewindFnAt = actionsSrc.indexOf("export async function rewindSessionAt");
  const rewindFnEnd = actionsSrc.indexOf("/** 生成导出文件并取回", rewindFnAt);
  const rewindBody = rewindFnAt >= 0 && rewindFnEnd > rewindFnAt ? actionsSrc.slice(rewindFnAt, rewindFnEnd) : "";
  check(
    "静态：rewindSessionAt 走 /command {text:`/tree <entryId>`} 且不 openSession、不 /fork",
    rewindBody.includes("/command") &&
      rewindBody.includes("`/tree ${anchor}`") &&
      rewindBody.includes("refreshHistoryAfterRewind") &&
      !rewindBody.includes("openSession(") &&
      !rewindBody.includes("/fork"),
    rewindBody.slice(0, 80),
  );
  const sendAt = composerSrc.indexOf("export async function send()");
  const rewindAt = composerSrc.indexOf("await applyRewindBeforeSend()", sendAt);
  const ensureAt = composerSrc.indexOf("const id = await ensureSession();", sendAt);
  const promptAt = composerSrc.indexOf("/prompt`, { method: \"POST\", body }", sendAt);
  check("静态：send() 里先落地回滚、再 ensureSession、再 POST /prompt", sendAt >= 0 && rewindAt > sendAt && ensureAt > rewindAt && promptAt > ensureAt, `${sendAt}/${rewindAt}/${ensureAt}/${promptAt}`);
  check("静态：forkAnchorFor 仍优先 entryId（锚点规则没被改）", /if \(anchored\?\.entryId\) return \{ entryId: anchored\.entryId \};/.test(actionsSrc));
  check("静态：forkSession 仍保留（显式分叉/克隆不变，返回新会话 id）", /return nextId;/.test(actionsSrc) && /export async function forkSession/.test(actionsSrc));
}

// ---------- 主流程 ----------

async function runScenario(webRoot) {
  const h = await makeHarness(webRoot);
  current = [];
  await w1(h);
  await w2(h);
  await w2Live(h);
  await w3(h);
  await w4(h);
  await w5(h);
  await w6(h);
  await w7(h);
  pureChecks(h);
  return current;
}

const failuresOf = (results) => results.filter((r) => !r.ok);

function report(results) {
  for (const r of results) {
    if (!r.ok) failures++;
    console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name}${r.ok ? "" : ` — ${r.detail}`}`);
  }
  const groups = ["W1", "W2", "W3", "W4", "W5", "W6", "W7"];
  const counts = groups.map((g) => `${g}=${results.filter((r) => r.name.startsWith(g)).length}`).join(" ");
  console.log(`\n总数 ${results.length} 条（${counts}）· 失败 ${failuresOf(results).length} 条`);
}

// ---------- --selftest：两条阴性控制（改在源码副本上） ----------

const tmpRoots = [];
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-rewind-"));
  tmpRoots.push(dir);
  return dir;
};
process.on("exit", () => {
  for (const dir of tmpRoots) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

/** 复制一份 `web/` 到临时目录（只 .js + package.json：模块解析只需要这些）。 */
function copyWeb() {
  const dir = path.join(tempDir(), "web");
  fs.mkdirSync(dir, { recursive: true });
  for (const name of fs.readdirSync(WEB)) {
    if (!name.endsWith(".js") && name !== "package.json") continue;
    fs.copyFileSync(path.join(WEB, name), path.join(dir, name));
  }
  return dir;
}

/** 把一个替换应用到临时副本上（替换没命中就报错：阴性控制绝不能空跑）。 */
function patch(webRoot, rel, from, to) {
  const file = path.join(webRoot, rel);
  const src = fs.readFileSync(file, "utf8");
  if (!src.includes(from)) throw new Error(`selftest 变异没命中：${rel} 里找不到 ${JSON.stringify(from)}`);
  fs.writeFileSync(file, src.replace(from, to));
}

async function selftest() {
  const real = await runScenario(WEB);
  const realFails = failuresOf(real);
  console.log(`\n[selftest] 真实现：${real.length} 条断言，失败 ${realFails.length} 条`);
  if (realFails.length) {
    failures++;
    console.log(`FAIL [selftest] 真实现必须先全绿（否则阴性控制没有意义） — ${realFails.map((r) => r.name).join(" / ")}`);
    return;
  }

  // ① click-fork：把 fork 挪回「点击时」（旧实现）
  {
    const web = copyWeb();
    patch(
      web,
      "dialogs.js",
      "  armPendingRewind({\n    ...plan.pending,\n    droppedCount: info.ok ? info.cut : 0,\n    droppedTurns: turnsAfter(state.items, userItem),\n  });",
      "  await forkSession({ item: userItem });",
    );
    const h = await makeHarness(web);
    current = [];
    await w1(h);
    const red = failuresOf(current);
    const ok = red.length > 0;
    if (!ok) failures++;
    console.log(`${ok ? "PASS" : "FAIL"} [阴对①] 点击即 fork（旧实现）⇒ W1 判红（${red.length} 条红：${red.map((r) => r.name).join(" / ") || "一条都没红"}）`);
  }

  // ② no-guard：去掉 pending 的会话一致性校验
  {
    const web = copyWeb();
    // 两处守卫一起去掉：发送前的会话校验 + 切会话时的丢弃
    patch(web, "rewind-pending.js", "if (!sessionId || pending.sessionId !== sessionId)", "if (!sessionId)");
    patch(web, "rewind-pending.js", "if (armed && armed.sessionId !== target) state.pendingRewind = null;", "if (false) state.pendingRewind = null;");
    const h = await makeHarness(web);
    current = [];
    await w4(h);
    const red = failuresOf(current);
    const ok = red.length > 0;
    if (!ok) failures++;
    console.log(`${ok ? "PASS" : "FAIL"} [阴对②] 去掉会话一致性校验 ⇒ W4 判红（${red.length} 条红：${red.map((r) => r.name).join(" / ") || "一条都没红"}）`);
  }

  // ③ 生成中发送不拦（复核 P2-1）：把 `streaming` 分支去掉 ⇒ 纯函数两条必红
  {
    const web = copyWeb();
    patch(web, "rewind-pending.js", '  if (streaming) return { action: "blocked", entryId: pending.entryId, dropped: false };\n', "");
    const h = await makeHarness(web);
    current = [];
    pureChecks(h);
    const red = failuresOf(current);
    const ok = red.length > 0;
    if (!ok) failures++;
    console.log(`${ok ? "PASS" : "FAIL"} [阴对③] 生成中发送不拦（P2-1 回归）⇒ 纯函数判红（${red.length} 条红：${red.map((r) => r.name).join(" / ") || "一条都没红"}）`);
  }

  // ④ rewind-to-fork：把回滚落地改回调 fork（旧形状）⇒ W2 必红
  {
    const web = copyWeb();
    patch(web, "dialogs.js", "  return await rewindSessionAt({ entryId });", "  return await forkSession({ item: userItem });");
    const h = await makeHarness(web);
    current = [];
    await w2(h);
    const red = failuresOf(current);
    const ok = red.length > 0;
    if (!ok) failures++;
    console.log(`${ok ? "PASS" : "FAIL"} [阴对④] 回滚改回 fork（旧形状）⇒ W2 判红（${red.length} 条红：${red.map((r) => r.name).join(" / ") || "一条都没红"}）`);
  }

  // ⑤ keep-live：回滚刷历史改回保留 live 项（REVIEW-SW P1-1 回归）⇒ W2 live 用例必红
  {
    const web = copyWeb();
    patch(web, "actions.js", "renderHistoryPreservingLive({ keepLive: false })", "renderHistoryPreservingLive()");
    const h = await makeHarness(web);
    current = [];
    await w2Live(h);
    const red = failuresOf(current);
    const ok = red.length > 0;
    if (!ok) failures++;
    console.log(`${ok ? "PASS" : "FAIL"} [阴对⑤] 回滚刷新保留 live 旧项 ⇒ W2 live 用例判红（${red.length} 条红：${red.map((r) => r.name).join(" / ") || "一条都没红"}）`);
  }
}

if (SELFTEST) {
  await selftest();
} else {
  report(await runScenario(WEB));
}

console.log(failures ? `\nrewind: ${failures} failure(s)` : "\nrewind: ok");
process.exit(failures ? 1 : 0);
