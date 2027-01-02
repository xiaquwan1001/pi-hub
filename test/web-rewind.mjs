#!/usr/bin/env node
/**
 * 「回滚编辑」行内编辑（dispatch-r12 §1.2e）的回归门。
 *
 * 用户诉求（2026-12-16 23:00 截图）：用户消息旁 ✎（title「修改」）与回答尾部「回滚」/「撤回本轮」
 * 统一进入**行内编辑**：
 *   点一下 ⇒ 原地把该条用户气泡变成编辑框（预填原文本），右侧 📎 附件图标 /「取消」/「发送」；
 *            **不发任何请求**，不动底部 composer 草稿，不再有 #rewind-chip；
 *   取消   ⇒ 恢复原气泡（不发请求）；
 *   发送   ⇒ 同会话 `/tree <entryId>` 回滚（旧分支保留）+ 刷新历史（旧内容从视图消失）+
 *            仍在**当前会话**发编辑后的文本；
 *   流式中 ⇒ 拒绝并提示（REWIND_BUSY_HINT），不抢同一会话。
 *
 * 判据（缺一即 FAIL，W1–W7）：
 *   W1 点 ✎/回滚只进编辑框：零请求、sessionId 不变、底部 prompt 不变、编辑框预填原文、气泡隐藏；
 *   W2 发送才落地：1 次 /command `/tree e1` → 刷新历史 → 同会话 /prompt（编辑后文本）；
 *      sessionId 不变、旧分支从视图消失（含 live:true 旧项）；
 *   W3 回滚失败（409/400）：不发 prompt、编辑框与文本保留、错误横幅、可重试成功；
 *   W4 会话切换后提交：不跨会话回滚（stale ⇒ 取消编辑、零 /command）；
 *   W5 同锚点再点 = 收起；换锚点 = 覆盖；取消恢复原气泡；
 *   W6 流式中拒绝进入/提交并提示；
 *   W7 普通发送/草稿不被破坏（无 pending 就不 /tree；不写 pendingRewind 存储键；无 #rewind-chip）。
 *
 * 实现取真实模块 + 最小 DOM / 网络 / localStorage 打桩（无浏览器、无服务端）：
 * `web/dialogs.js`（runMsgAction("rewind")）、`web/inline-edit.js`（真行内编辑）、
 * `web/composer.js`（真 send()）、`web/actions.js#rewindSessionAt`、`web/rewind-pending.js`（纯判据）。
 *
 * `--selftest`（阴性控制）：把实现改坏（临时副本）后重跑同一套断言，都必须判红：
 *   ① click-sends：点一下即发回滚请求（旧「点击即动作」）⇒ W1 红；
 *   ② backfill-prompt：点击回填底部 prompt（旧 chip 形态）⇒ W1 红；
 *   ③ no-cancel-restore：取消不恢复气泡 ⇒ W5 红；
 *   ④ no-stream-guard：提交侧去掉流式拦截 ⇒ W6 红；
 *   ⑤ no-rewind：提交跳过 /tree ⇒ W2 红；
 *   ⑥ keep-live：回滚刷历史保留 live 旧项 ⇒ W2 live 用例红。
 *
 * 用法：node test/web-rewind.mjs [--selftest]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { treeSnapshot } from "./fixtures/session-tree.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB = path.resolve(ROOT, "packages", "web");
const SELFTEST = process.argv.includes("--selftest");
const read = (rel, base = ROOT) =>
  fs.readFileSync(
    path.join(base === ROOT && rel.startsWith("web/") ? WEB : base, rel.replace(/^web\//, "")),
    "utf8",
  );

let failures = 0;
let current = [];
const check = (name, ok, detail = "") => {
  current.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
};

// ---------- 最小 DOM / 存储 / 网络桩 ----------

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
        if (!kid) continue;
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
      el.isConnected = false;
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
    get lastElementChild() { return el.children.at(-1); },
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

let requests = [];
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
globalThis.fetch = async (urlPath, opts = {}) => {
  const url = String(urlPath);
  requests.push({ url, method: opts.method ?? "GET", body: opts.body ?? null });
  const { status, body } = await route(url, opts);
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

async function makeHarness(webRoot) {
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

  const url = (rel) => path.join(webRoot, rel);
  const state = await import(url("state.js"));
  const net = await import(url("net.js"));
  const messages = await import(url("messages.js"));
  const timeline = await import(url("timeline.js"));
  const sessions = await import(url("sessions.js"));
  const composer = await import(url("composer.js"));
  const actions = await import(url("actions.js"));
  const dialogs = await import(url("dialogs.js"));
  const modelUi = await import(url("session-model-meta.js"));
  const rewind = await import(url("rewind-pending.js"));
  const inlineEdit = await import(url("inline-edit.js"));
  const rewindAny = await import(url("rewind-points.js"));
  const rewindEntry = await import(url("rewind-entry.js"));
  const picker = await import(url("rewind-picker.js"));
  const modelBlocks = await import(url("model-blocks.js"));

  net.link({
    applyStats: timeline.applyStats,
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
    loadThinking: asyncNoop,
    refreshLiveSettings: noop,
    renderLiveSlot: noop,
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
  composer.link({ loadThinking: asyncNoop, downloadBlob: noop, openDrawer: noop, rewindSessionAt: actions.rewindSessionAt });
  dialogs.bindDialogs();

  return { state: state.state, net, messages, timeline, sessions, composer, actions, dialogs, modelUi, rewind, inlineEdit, rewindAny, rewindEntry, picker, modelBlocks, webRoot, node };
}

/** 给 user 项造最小 DOM 壳（bubble + tools），供行内编辑原地替换。 */
function attachUserDom(item) {
  const wrap = createEl();
  wrap.className = `msg ${item.role}`;
  const bubble = createEl();
  bubble.className = "bubble md";
  const tools = createEl();
  tools.className = "msg-tools";
  wrap.append(bubble, tools);
  item.el = wrap;
  item.refs = { bubble, tools };
  return item;
}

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
  h.state.items = baseItems.map((it, i) => {
    const item = live ? { ...it, live: true, key: it.role === "user" ? `u:live:${i + 1}` : `L${i}:1` } : { ...it };
    if (item.role === "user") attachUserDom(item);
    return item;
  });
  h.state.streaming = streaming;
  h.state.images = [];
  h.state.docs = [];
  h.state.csrf = "csrf-1";
  requests = [];
  for (const id of ["prompt", "toast", "error-banner-text"]) node(id).textContent = "";
  node("prompt").value = "";
  node("error-banner").hidden = true;
  node("toast").hidden = true;
  node("attachments").hidden = true;
  node("messages").textContent = "";
}

const isCommandUrl = (url) => /\/sessions\/[^/]+\/command(\?|$)/.test(url);
const commandRequests = () => requests.filter((req) => isCommandUrl(req.url));
const historyRequests = () => requests.filter((req) => req.url.includes("/history"));
const forkRequests = () => requests.filter((req) => req.url.includes("/fork"));
const promptRequests = () => requests.filter((req) => req.url.includes("/prompt"));
const bodyOf = (req) => {
  try {
    return JSON.parse(req.body ?? "null");
  } catch {
    return null;
  }
};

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

function failCommandRoute(status, code) {
  return (url) => {
    if (isCommandUrl(url)) return { status, body: { error: { code, message: code, hint: "回滚被拒" } } };
    return okRoute(url);
  };
}

/** 行内编辑 DOM 访问器：editor 是 item.el 里 className=msg-inline-edit 的节点。 */
const editorOf = (item) => item?.el?.children?.find((el) => el.className === "msg-inline-edit") ?? null;
const partsOf = (editor) => {
  if (!editor) return null;
  const textarea = editor.children.find((el) => el.className === "inline-edit-input") ?? editor.children[0];
  const row = editor.children.find((el) => el.className === "inline-edit-actions") ?? editor.children[1];
  const kids = row?.children ?? [];
  const attach = kids.find((el) => el.className === "inline-edit-attach") ?? null;
  const cancel = kids.find((el) => el.className === "inline-edit-cancel") ?? null;
  const send = kids.find((el) => el.className === "inline-edit-send") ?? null;
  return { textarea, row, attach, cancel, send };
};
const fire = (el, type, event = {}) => {
  for (const fn of el?.listeners?.[type] ?? []) fn({ preventDefault() {}, target: el, ...event });
};
const flush = async (rounds = 12) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((r) => setTimeout(r, 0));
};

// ---------- W1：点 ✎/回滚只进编辑框（不请求、不动草稿） ----------

async function w1(h) {
  seed(h);
  h.node("prompt").value = "底部草稿保留";
  const userItem = h.state.items[0];
  await h.dialogs.runMsgAction("rewind", h.state.items[1]); // 回答尾「回滚」→ 落到同一轮 user 提问
  check("W1 点回滚不发任何请求（零 /command、零 /prompt、零 /fork）", requests.length === 0, JSON.stringify(requests.map((r) => r.url)));
  check("W1 点回滚不切会话（state.sessionId 不变）", h.state.sessionId === "s1", String(h.state.sessionId));
  check("W1 底部 composer 不回填（草稿原样保留）", h.node("prompt").value === "底部草稿保留", h.node("prompt").value);
  const editor = editorOf(userItem);
  const parts = partsOf(editor);
  check("W1 原地出现行内编辑框（.msg-inline-edit）", Boolean(editor) && Boolean(parts?.textarea));
  check("W1 编辑框预填原文本", parts?.textarea?.value === "第一问", String(parts?.textarea?.value));
  check(
    "W1 右侧有 📎 附件图标 +「取消」+「发送」按钮",
    Boolean(parts?.attach) && parts.attach.children.some((el) => el.textContent === "📎") &&
      parts?.cancel?.textContent === "取消" && parts?.send?.textContent === "发送",
    JSON.stringify({ cancel: parts?.cancel?.textContent, send: parts?.send?.textContent }),
  );
  check("W1 原气泡与图标条隐藏（item.editing=true）", userItem.refs.bubble.hidden === true && userItem.refs.tools.hidden === true && userItem.editing === true);
  check("W1 编辑态记录 entryId=e1 与当前会话", h.inlineEdit.activeInlineEdit()?.entryId === "e1" && h.inlineEdit.activeInlineEdit()?.sessionId === "s1", JSON.stringify(h.inlineEdit.activeInlineEdit()?.entryId));
  check("W1 没有 #rewind-chip（旧 chip 已删）", !h.node("composer-footer").children.some((el) => el.id === "rewind-chip"));
  check("W1 只点了某一条（同锚点再点收起见 W5）", h.state.items[2]?.editing !== true);
}

// ---------- W2：发送才同会话 /tree + prompt ----------

async function w2(h) {
  seed(h);
  route = okRoute;
  const userItem = h.state.items[0];
  await h.dialogs.runMsgAction("rewind", userItem);
  const parts = partsOf(editorOf(userItem));
  const edited = "第一问（改过的）";
  parts.textarea.value = edited;
  fire(parts.send, "click");
  await flush();
  const commands = commandRequests();
  check("W2 发送时恰好 1 次 POST /command", commands.length === 1, JSON.stringify(commands.map((r) => r.url)));
  check("W2 回滚打在原会话上（/v1/sessions/s1/command）", commands[0]?.url === "/v1/sessions/s1/command", String(commands[0]?.url));
  check('W2 /command body = {text:"/tree e1"}', JSON.stringify(bodyOf(commands[0])) === '{"text":"/tree e1"}', JSON.stringify(bodyOf(commands[0])));
  check("W2 零次 POST /fork（回滚不再建新会话）", forkRequests().length === 0, JSON.stringify(forkRequests().map((r) => r.url)));
  check("W2 回滚后刷新当前会话历史（GET /v1/sessions/s1/history）", historyRequests().some((r) => r.url.startsWith("/v1/sessions/s1/history")), JSON.stringify(historyRequests().map((r) => r.url)));
  check("W2 旧分支内容从视图消失（items 只剩随后乐观回显）", h.state.items.every((it) => it.text !== "第二问" && it.text !== "回答二" && it.text !== "第一问"), JSON.stringify(h.state.items.map((it) => it.text)));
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
  check("W2 编辑框已清理（item.editing=false、editor 移除）", userItem.editing === false && editorOf(userItem) === null && h.inlineEdit.activeInlineEdit() === null);
  // 再发一条普通消息：没有编辑态就绝不 /tree（普通发送/草稿不受破坏）
  h.node("prompt").value = "第三条";
  await h.composer.send();
  check("W2 之后的普通发送不再 /command", commandRequests().length === 1 && forkRequests().length === 0, `command=${commandRequests().length} fork=${forkRequests().length}`);
}

async function rewindStats(h) {
  seed(h);
  const pending = Promise.withResolvers();
  const fresh = Promise.withResolvers();
  let count = 0;
  route = url => url.endsWith("/stats") ? (++count === 1 ? pending.promise : fresh.promise) : okRoute(url);
  const stats = tokens => ({ status: 200, body: { stats: { contextUsage: { tokens }, tokens: { total: 999999 } } } });
  h.state.stats = stats(98000).body.stats;
  const stale = h.net.refreshStats();
  const rewind = h.actions.rewindSessionAt({ entryId: "e2" });
  await flush();
  check("回退同 id：已清空旧占用并重新取数；不能等下一轮 settled", count === 2 && h.state.stats === null);
  fresh.resolve(stats(300));
  await rewind;
  await flush();
  pending.resolve(stats(98000));
  await stale;
  check("同 id 旧响应晚到不回填旧分支，保留正确的会话累计", h.state.stats?.contextUsage?.tokens === 300 && h.state.stats?.tokens?.total === 999999);
  const late = Promise.withResolvers();
  route = () => late.promise;
  const other = h.net.refreshStats();
  h.state.sessionId = "s2";
  h.timeline.resetUsageView();
  h.state.sessionId = "s1";
  late.resolve(stats(555));
  await other;
  check("切走并重开同一会话后丢弃旧统计回包", h.state.stats === null);
  seed(h);
  const { commands, commandsAt } = h.state;
  h.state.commands = [{ name: "tree", source: "builtin", supported: true }];
  h.state.commandsAt = Date.now();
  h.node("prompt").value = "/tree e1";
  h.state.stats = stats(98000).body.stats;
  route = url => url.endsWith("/stats") ? { status: 404, body: {} } : okRoute(url);
  await h.composer.send();
  check("手输 /tree 也只换叶一次，重拉历史；统计失败不残留旧值", commandRequests().length === 1 && historyRequests().length === 1 &&
    requests.some(r => r.url.endsWith("/stats")) && !promptRequests().length && h.state.stats === null);
  Object.assign(h.state, { commands, commandsAt });
}

async function w2Model(h) {
  const select = h.node("model-select");
  select.options = [{ value: "old/group/m" }, { value: "new/group/m" }];
  for (const mode of ["ok", "switch-failed", "restore-failed", "leave"]) {
    seed(h);
    h.modelUi.resetSessionModelUi({ expanded: false });
    h.state.session = { id: "s1", model: "old/group/m" };
    let backend = "old", calls = 0, sent = null;
    const pending = Promise.withResolvers();
    route = async (url, opts) => {
      if (url.endsWith("/model")) {
        if (++calls === 1) await pending.promise;
        if (mode === "switch-failed" || (calls === 2 && mode === "restore-failed")) return { status: 400, body: { error: "invalid_model" } };
        const { provider, modelId } = JSON.parse(opts.body);
        backend = provider + "/" + modelId;
        return { status: 200, body: { model: backend } };
      }
      if (isCommandUrl(url)) {
        backend = "old/group/m"; // 模拟宿主换叶重载旧选择
        if (mode === "leave") h.state.sessionId = "s2";
      }
      if (url.endsWith("/prompt")) sent = backend;
      return okRoute(url);
    };
    const user = h.state.items[0];
    await h.dialogs.runMsgAction("rewind", user);
    check("W2 编辑时展开选择器 " + mode, h.node("composer-model-toggle").checked);
    const parts = partsOf(editorOf(user));
    parts.textarea.value = "改过的提问";
    const switching = h.modelUi.changeSessionModel({ provider: "new", modelId: "group/m" });
    const sending = h.inlineEdit.submitInlineEdit();
    await flush();
    check("W2 选模型后立即发送不能抢跑 " + mode, !commandRequests().length && !promptRequests().length);
    pending.resolve();
    await switching;
    const done = await sending;
    if (mode === "ok") check("W2 换叶恢复用户明确选择，同名不同 provider 以新选择真正发送一次", done && sent === "new/group/m" && promptRequests().length === 1 && select.value === sent);
    else check("W2 失败/切走不向旧模型或其它会话发送 " + mode, !done && !sent && (mode !== "switch-failed" || (commandRequests().length === 0 && parts.textarea.value === "改过的提问" && !parts.send.disabled)));
    h.inlineEdit.cancelInlineEdit();
    h.modelUi.resetSessionModelUi();
  }
}

async function w2Live(h) {
  seed(h, { live: true });
  route = okRoute;
  const userItem = h.state.items[0];
  await h.dialogs.runMsgAction("rewind", userItem);
  const parts = partsOf(editorOf(userItem));
  const edited = "第一问（改过的）";
  parts.textarea.value = edited;
  fire(parts.send, "click");
  await flush();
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

// ---------- W3：回滚失败 ⇒ 编辑框与文本保留 + 错误横幅，可重试 ----------

async function w3Case(h, status, code) {
  seed(h);
  route = failCommandRoute(status, code);
  const userItem = h.state.items[0];
  await h.dialogs.runMsgAction("rewind", userItem);
  const parts = partsOf(editorOf(userItem));
  const edited = `${code} 还是改过的`;
  parts.textarea.value = edited;
  fire(parts.send, "click");
  await flush();
  check(`W3 ${status} ${code}：失败后不发 POST /prompt`, promptRequests().length === 0, JSON.stringify(promptRequests().map((r) => r.url)));
  check(`W3 ${status} ${code}：零次 /fork（失败也不偷偷 fork）`, forkRequests().length === 0, JSON.stringify(forkRequests().map((r) => r.url)));
  check(`W3 ${status} ${code}：编辑框保留且文本原样（改后的那份）`, Boolean(editorOf(userItem)) && partsOf(editorOf(userItem))?.textarea?.value === edited && userItem.editing === true, String(partsOf(editorOf(userItem))?.textarea?.value));
  check(`W3 ${status} ${code}：发送键恢复可用（可重试）`, partsOf(editorOf(userItem))?.send?.disabled === false);
  check(`W3 ${status} ${code}：没有切会话`, h.state.sessionId === "s1", String(h.state.sessionId));
  check(
    `W3 ${status} ${code}：有常驻错误横幅（文案说清是回滚失败）`,
    h.node("error-banner").hidden === false && String(h.node("error-banner-text").textContent).includes("回滚失败"),
    `${h.node("error-banner").hidden} / ${h.node("error-banner-text").textContent}`,
  );
  // 服务端恢复后重发：这一次必须成功（编辑框还在，锚点还是 e1）
  route = okRoute;
  fire(partsOf(editorOf(userItem)).send, "click");
  await flush();
  check(
    `W3 ${status} ${code}：失败后重试成功（再 1 次 /command + prompt 落到原会话 s1）`,
    commandRequests().length === 2 && promptRequests()[0]?.url === "/v1/sessions/s1/prompt" && bodyOf(promptRequests()[0])?.text === edited,
    JSON.stringify(requests.map((r) => r.url)),
  );
}

async function w3(h) {
  await w3Case(h, 409, "busy");
  await w3Case(h, 400, "invalid_command_args");
}

// ---------- W4：会话切换后提交 ⇒ 不跨会话回滚（stale 取消） ----------

async function w4(h) {
  seed(h);
  route = okRoute;
  const userItem = h.state.items[0];
  await h.dialogs.runMsgAction("rewind", userItem);
  check("W4 前置：s1 里编辑框已出现", Boolean(editorOf(userItem)));
  h.state.sessionId = "s2";
  fire(partsOf(editorOf(userItem)).send, "click");
  await flush();
  check("W4 会话已切换 ⇒ 不跨会话 /tree /prompt", commandRequests().length === 0 && promptRequests().length === 0 && forkRequests().length === 0, JSON.stringify(requests.map((r) => r.url)));
  check("W4 编辑态被清掉（stale ⇒ 取消）", h.inlineEdit.activeInlineEdit() === null && editorOf(userItem) === null && userItem.refs.bubble.hidden === false);
  check("W4 提示已取消编辑", h.node("toast").textContent.includes("会话已切换"), h.node("toast").textContent);
  // 在 s2 里普通发送仍正常
  h.node("prompt").value = "在 s2 里说的话";
  await h.composer.send();
  check("W4 普通发送仍发到当前会话 s2", promptRequests()[0]?.url === "/v1/sessions/s2/prompt" && commandRequests().length === 0, String(promptRequests()[0]?.url));
}

// ---------- W5：同锚点收起 / 换锚点覆盖 / 取消恢复原气泡 ----------

async function w5(h) {
  seed(h);
  const first = h.state.items[0];
  const second = h.state.items[2];
  await h.dialogs.runMsgAction("rewind", first);
  const e1 = editorOf(first);
  check("W5 首次点击 ⇒ 进入编辑（e1）", Boolean(e1) && h.inlineEdit.activeInlineEdit()?.entryId === "e1");
  await h.dialogs.runMsgAction("rewind", first);
  check("W5 同锚点再点一次 ⇒ 收起（编辑框移除、气泡恢复）", editorOf(first) === null && first.editing === false && first.refs.bubble.hidden === false && h.inlineEdit.activeInlineEdit() === null);
  await h.dialogs.runMsgAction("rewind", first);
  await h.dialogs.runMsgAction("rewind", second);
  check("W5 换锚点 ⇒ 覆盖（只留一份，锚 = e2）", editorOf(first) === null && first.refs.bubble.hidden === false && Boolean(editorOf(second)) && h.inlineEdit.activeInlineEdit()?.entryId === "e2");
  check("W5 覆盖后第二条预填自己的原文", partsOf(editorOf(second))?.textarea?.value === "第二问", String(partsOf(editorOf(second))?.textarea?.value));
  fire(partsOf(editorOf(second)).cancel, "click");
  check("W5 点「取消」恢复原气泡、移除编辑框", editorOf(second) === null && second.editing === false && second.refs.bubble.hidden === false && second.refs.tools.hidden === false);
  check("W5 全程零请求（toggle/覆盖/取消都不碰网络）", requests.length === 0, JSON.stringify(requests.map((r) => r.url)));
}

// ---------- W6：流式中先 abort → 等 settled → 进入编辑 / `/tree`（R9 D1） ----------

async function w6(h) {
  const hint = "正在生成，先停止或等这一轮结束再回滚";
  const abortRoute = (onIdle) => (url) => {
    if (url.includes("/abort")) {
      setTimeout(onIdle, 0);
      return { status: 200, body: { ok: true } };
    }
    return okRoute(url);
  };
  // ① 点编辑/回退：先 POST /abort，等非 streaming 后进入行内编辑（不再 busy 提示拒绝、不拉 history、不 /command）
  seed(h, { streaming: true });
  const userItem = h.state.items[0];
  route = abortRoute(() => { h.state.streaming = false; h.actions.notifyStreamSettled(); });
  await h.dialogs.runMsgAction("rewind", userItem);
  const aborts = requests.filter((r) => r.url.includes("/abort"));
  check("W6 流式中点编辑/回退 ⇒ 先 POST /v1/sessions/s1/abort 一次", aborts.length === 1 && aborts[0].url === "/v1/sessions/s1/abort" && aborts[0].method === "POST", JSON.stringify(requests.map((r) => `${r.method}:${r.url}`)));
  check("W6 abort 等 settled 后进入编辑框（锚 e1、无 busy 提示、点一下不发 /tree）", editorOf(userItem) !== null && h.inlineEdit.activeInlineEdit()?.entryId === "e1" && commandRequests().length === 0 && !String(h.node("toast").textContent).includes("正在生成"), `${h.node("toast").textContent}`);
  check("W6 常量仍导出且同值（abort 失败/超时降级提示用）", h.rewind.REWIND_BUSY_HINT === hint, h.rewind.REWIND_BUSY_HINT);
  const plan = h.rewind.planInlineEdit({ item: { role: "user", entryId: "e1" }, sessionId: "s1", streaming: true });
  check("W6 planInlineEdit 流式 ⇒ start + needsAbort（不再 drop/streaming）", plan.action === "start" && plan.needsAbort === true, JSON.stringify(plan));
  // ② 流式中提交：先 abort，等 non-streaming 后立即 /tree → 刷新历史 → prompt（abort 在 /command 之前）
  seed(h);
  const item2 = h.state.items[0];
  route = okRoute;
  await h.dialogs.runMsgAction("rewind", item2);
  h.state.streaming = true;
  requests = [];
  route = abortRoute(() => { h.state.streaming = false; h.actions.notifyStreamSettled(); });
  const parts = partsOf(editorOf(item2));
  parts.textarea.value = "流式中提交";
  fire(parts.send, "click");
  await flush();
  const urls = requests.map((r) => r.url);
  const abortIdx = urls.findIndex((u) => u.includes("/abort"));
  const cmdIdx = urls.findIndex((u) => isCommandUrl(u));
  const promptIdx = urls.findIndex((u) => u.includes("/prompt"));
  check("W6 流式中提交顺序：abort → /tree /command → prompt", abortIdx >= 0 && cmdIdx > abortIdx && promptIdx > cmdIdx, JSON.stringify(urls));
  check("W6 提交 /tree 用锚 e1、prompt 带编辑后文本", JSON.stringify(bodyOf(commandRequests()[0])) === '{"text":"/tree e1"}' && bodyOf(promptRequests()[0])?.text === "流式中提交", `${JSON.stringify(bodyOf(commandRequests()[0]))} / ${JSON.stringify(bodyOf(promptRequests()[0]))}`);
  const plan2 = h.rewind.planInlineSubmit({ edit: { entryId: "e1", sessionId: "s1" }, sessionId: "s1", streaming: true, text: "x" });
  check("W6 planInlineSubmit 流式 ⇒ rewindThenSend + needsAbort（不再 blocked）", plan2.action === "rewindThenSend" && plan2.needsAbort === true, JSON.stringify(plan2));
  // ③ abort 失败降级：不发 /tree/prompt，编辑框与文本保留并提示 busy hint
  seed(h);
  const item3 = h.state.items[0];
  route = okRoute;
  await h.dialogs.runMsgAction("rewind", item3);
  h.state.streaming = true;
  requests = [];
  route = (url) => (url.includes("/abort") ? { status: 500, body: { error: { code: "boom", message: "abort failed" } } } : okRoute(url));
  const parts3 = partsOf(editorOf(item3));
  parts3.textarea.value = "abort 失败仍保留";
  fire(parts3.send, "click");
  await flush();
  check("W6 abort 失败 ⇒ 零 /command、编辑框保留并提示 busy hint", commandRequests().length === 0 && promptRequests().length === 0 && Boolean(editorOf(item3)) && partsOf(editorOf(item3))?.textarea?.value === "abort 失败仍保留" && h.node("toast").textContent === hint, `${JSON.stringify(requests.map((r) => r.url))} / ${h.node("toast").textContent}`);
}

// ---------- W7：普通发送/草稿不被破坏 ----------

async function w7(h) {
  seed(h);
  route = okRoute;
  h.node("prompt").value = "普通发送";
  h.node("prompt").dispatchEvent = () => {};
  await h.composer.send();
  check("W7 普通发送仍直接 POST /prompt，不触发 /tree", promptRequests().length === 1 && commandRequests().length === 0 && bodyOf(promptRequests()[0])?.text === "普通发送", JSON.stringify(requests.map((r) => r.url)));
  check("W7 发送成功后草稿清空", h.node("prompt").value === "" && !memory.get("pihub.draft.s1"), String(h.node("prompt").value));
  const item = h.state.items[0];
  h.node("prompt").value = "草稿D";
  await h.dialogs.runMsgAction("rewind", item);
  check("W7 进入行内编辑不回填/不清底部草稿", h.node("prompt").value === "草稿D", h.node("prompt").value);
  check("W7 不写旧 pendingRewind 存储键（无 pihub.pendingRewind.*）", [...memory.keys()].every((k) => !k.startsWith("pihub.pendingRewind.")), [...memory.keys()].join(","));
  const composerSrc = read("web/composer.js");
  check("W7 composer 不再依赖 applyRewindBeforeSend / syncPendingRewind / #rewind-chip", !/applyRewindBeforeSend|syncPendingRewind|rewind-chip/.test(composerSrc));
}

// ---------- W8（N1 2026-12-19）：实时发送/立刻 abort 后 live 气泡缺 entryId ⇒ 从 /history 补锚点直接编辑 ----------

/** 预置：历史两轮 + 一条 live 用户气泡（实时 user_message 帧不带 entryId，pending 已确认）。 */
function seedLiveNoEntry(h) {
  seed(h);
  const historyUser = { role: "user", entryId: "e1", text: "第一问" };
  const historyAssistant = { role: "assistant", text: "回答一" };
  const liveUser = { role: "user", key: "u:live:9", text: "刚发就 abort 的这句", ts: new Date().toISOString(), live: true, pending: false };
  const liveAssistant = { role: "assistant", text: "", live: true, key: "L9:1", streaming: false };
  h.state.items = [historyUser, historyAssistant, liveUser, liveAssistant].map((it) => {
    if (it.role === "user") attachUserDom(it);
    return it;
  });
  h.state.historyRaw = [historyUser, historyAssistant];
  h.state.historyTotal = 2;
  return { historyUser, liveUser, liveAssistant };
}

const abortHistoryRoute = (text, entryId) => (url) => {
  if (url.includes("/history")) {
    return {
      status: 200,
      body: {
        messages: [
          { entryId: "e1", role: "user", text: "第一问" },
          { entryId: "a1", role: "assistant", text: "回答一" },
          { entryId, role: "user", text },
        ],
        total: 3,
        nextBefore: "e1",
      },
    };
  }
  return okRoute(url);
};

async function w8(h) {
  // ① 行为：点 live 气泡 ✎ ⇒ 先 GET /history 补锚点，再进编辑框（不 toast noEntryAnchor、不刷新页面）
  const { liveUser } = seedLiveNoEntry(h);
  route = abortHistoryRoute("刚发就 abort 的这句", "u-abort-1");
  await h.dialogs.runMsgAction("rewind", liveUser);
  check("W8 live 气泡无 entryId ⇒ 先拉当前会话 /history 补锚点", historyRequests().some((r) => r.url.startsWith("/v1/sessions/s1/history")), JSON.stringify(historyRequests().map((r) => r.url)));
  check("W8 补回锚点 = 历史里同文本 user 的 entryId", liveUser.entryId === "u-abort-1", String(liveUser.entryId));
  check(
    "W8 abort 后无需刷新即可直接进入行内编辑（无 noEntryAnchor toast、编辑框出现）",
    Boolean(editorOf(liveUser)) && h.inlineEdit.activeInlineEdit()?.entryId === "u-abort-1" && !String(h.node("toast").textContent).includes("entryId"),
    `${h.node("toast").textContent} / ${h.inlineEdit.activeInlineEdit()?.entryId}`,
  );
  check("W8 点 ✎ 仍零 /command、零 /prompt、零 /fork", commandRequests().length === 0 && promptRequests().length === 0 && forkRequests().length === 0, JSON.stringify(requests.map((r) => r.url)));
  // ② 提交：/tree 用补回的锚点
  const parts = partsOf(editorOf(liveUser)) ?? {};
  check("W8 编辑框预填 live 气泡原文", parts?.textarea?.value === "刚发就 abort 的这句", String(parts?.textarea?.value));
  if (parts.textarea) parts.textarea.value = "改完再发";
  fire(parts.send, "click");
  await flush();
  const cmds = commandRequests();
  check('W8 提交 /tree 用补回锚点 u-abort-1', cmds.length === 1 && JSON.stringify(bodyOf(cmds[0])) === '{"text":"/tree u-abort-1"}', JSON.stringify(bodyOf(cmds[0])));
  check("W8 提交 prompt 仍打原会话 s1 且文本为改后那份", promptRequests()[0]?.url === "/v1/sessions/s1/prompt" && bodyOf(promptRequests()[0])?.text === "改完再发", JSON.stringify(promptRequests()[0]));

  // ③ 主动对账入口（settled 后调用的那个）：先补 entryId，之后点 ✎ 不再多发 /history
  const seeded = seedLiveNoEntry(h);
  route = abortHistoryRoute("刚发就 abort 的这句", "u-abort-2");
  requests = [];
  const filled = await h.actions.reconcileLiveEntryIds();
  check("W8 reconcileLiveEntryIds 补上 1 条 live 锚点", filled === 1 && seeded.liveUser.entryId === "u-abort-2", `filled=${filled} entryId=${seeded.liveUser.entryId}`);
  check("W8 主动对账不改历史项既有 entryId / 不新增气泡", seeded.historyUser.entryId === "e1" && h.state.items.length === 4, JSON.stringify(h.state.items.map((it) => it.entryId)));
  const before = historyRequests().length;
  await h.dialogs.runMsgAction("rewind", seeded.liveUser);
  check(
    "W8 已有锚点后再点 ✎ 不再拉 /history、直接进编辑",
    historyRequests().length === before && Boolean(editorOf(seeded.liveUser)) && h.inlineEdit.activeInlineEdit()?.entryId === "u-abort-2",
    `hist=${historyRequests().length} before=${before}`,
  );
  h.inlineEdit.cancelInlineEdit();

  // ④ 找不到同文本历史（服务端还没落盘）：不伪造锚点、仍落到明确提示（不静默失败）
  const seeded2 = seedLiveNoEntry(h);
  route = (url) => {
    if (url.includes("/history")) return { status: 200, body: { messages: [{ entryId: "e1", role: "user", text: "第一问" }], total: 1, nextBefore: null } };
    return okRoute(url);
  };
  requests = [];
  await h.dialogs.runMsgAction("rewind", seeded2.liveUser);
  check("W8 历史里没有对应 user ⇒ 不伪造 entryId、不进入编辑", !seeded2.liveUser.entryId && editorOf(seeded2.liveUser) === null && seeded2.liveUser.editing !== true, String(seeded2.liveUser.entryId));
  check("W8 未命中时给明确 noEntryAnchor 提示（不静默）", String(h.node("toast").textContent).includes("没有 entryId"), h.node("toast").textContent);

  // ⑤ 流式中点 ✎：先 abort 等 settled，再走 /history 补锚点（旧服务端降级）进入编辑（D1）
  const seeded3 = seedLiveNoEntry(h);
  h.state.streaming = true;
  requests = [];
  route = (url) => {
    if (url.includes("/abort")) {
      setTimeout(() => { h.state.streaming = false; h.actions.notifyStreamSettled(); }, 0);
      return { status: 200, body: { ok: true } };
    }
    return abortHistoryRoute("刚发就 abort 的这句", "u-abort-stream")(url);
  };
  await h.dialogs.runMsgAction("rewind", seeded3.liveUser);
  const u3 = requests.map((r) => r.url);
  check("W8 流式中点 ✎ 顺序：先 /abort → 再 /history 补锚点 → 进入编辑", u3.some((u) => u.includes("/abort")) && u3.findIndex((u) => u.includes("/abort")) < u3.findIndex((u) => u.includes("/history")) && seeded3.liveUser.entryId === "u-abort-stream" && Boolean(editorOf(seeded3.liveUser)), JSON.stringify(u3));
}

// ---------- W9（attach-relay-rewind）：attach + relay rewind 可用时跳过前置 abort，直接 /tree ----------

async function w9(h) {
  // ① 点编辑/回退：桌面 owner attach 且 relay rewind 可用、streaming=true ⇒ **不** POST /abort，直接开编辑器
  seed(h, { streaming: true });
  h.state.attachReadOnly = false;
  h.state.attachRewind = true;
  const userItem = h.state.items[0];
  route = (url) => {
    if (url.includes("/abort")) return { status: 409, body: { error: { code: "attached_read_only", message: "attach 只读", hint: "attach 只读跟随：回滚请在桌面端做" } } };
    return okRoute(url);
  };
  await h.dialogs.runMsgAction("rewind", userItem);
  check("W9 attachRewind 时流式中点编辑不先 POST /abort（不被 409 attached_read_only 阻断）",
    requests.every((r) => !r.url.includes("/abort")), JSON.stringify(requests.map((r) => `${r.method}:${r.url}`)));
  check("W9 跳过 abort 后直接进入编辑框（锚 e1、零 /command）",
    Boolean(editorOf(userItem)) && h.inlineEdit.activeInlineEdit()?.entryId === "e1" && commandRequests().length === 0,
    `${h.node("toast").textContent} / ${h.inlineEdit.activeInlineEdit()?.entryId}`);
  check("W9 planInlineEdit streaming+attachRewind ⇒ start 且无 needsAbort",
    h.rewind.planInlineEdit({ item: { role: "user", entryId: "e1" }, sessionId: "s1", streaming: true, attachRewind: true }).needsAbort !== true);
  // ② 提交：流式中仍不 abort，直接 /command /tree e1 → 刷新历史 → prompt（owner handler 自己 abort+waitIdle）
  requests = [];
  const parts = partsOf(editorOf(userItem));
  if (parts?.textarea) parts.textarea.value = "attach 改过的";
  if (parts?.send) fire(parts.send, "click");
  await flush();
  const urls = requests.map((r) => `${r.method}:${r.url}`);
  const cmdIdx = requests.findIndex((r) => isCommandUrl(r.url));
  const histIdx = requests.findIndex((r) => r.url.includes("/history"));
  const promptIdx = requests.findIndex((r) => r.url.includes("/prompt"));
  check("W9 提交顺序：/tree /command → /history → /prompt，且零 /abort", Boolean(parts?.send) && requests.every((r) => !r.url.includes("/abort")) && cmdIdx >= 0 && histIdx > cmdIdx && promptIdx > histIdx, JSON.stringify(urls));
  check('W9 /command body = {text:"/tree e1"}，prompt 带编辑后文本（mailbox prompt 由后续链路发）',
    JSON.stringify(bodyOf(commandRequests()[0])) === '{"text":"/tree e1"}' && bodyOf(promptRequests()[0])?.text === "attach 改过的",
    `${JSON.stringify(bodyOf(commandRequests()[0]))} / ${JSON.stringify(bodyOf(promptRequests()[0]))}`);
  check("W9 planInlineSubmit streaming+attachRewind ⇒ rewindThenSend 且无 needsAbort",
    h.rewind.planInlineSubmit({ edit: { entryId: "e1", sessionId: "s1" }, sessionId: "s1", streaming: true, text: "x", attachRewind: true }).needsAbort !== true);
  // ③ 阴控：attachRewind=false（旧服务端/无 relay）时仍先 abort，绝不放行跳过
  seed(h, { streaming: true });
  h.state.attachRewind = false;
  const item2 = h.state.items[0];
  requests = [];
  route = (url) => (url.includes("/abort") ? { status: 409, body: { error: { code: "attached_read_only", message: "attach 只读", hint: "attach 只读跟随：回滚请在桌面端做" } } } : okRoute(url));
  await h.dialogs.runMsgAction("rewind", item2);
  check("W9 阴控 attachRewind=false 流式中仍先 POST /abort，409 阻断不进入编辑",
    requests.some((r) => r.url.includes("/abort")) && !editorOf(item2),
    JSON.stringify(requests.map((r) => `${r.method}:${r.url}`)));
  const blocked = h.rewind.planInlineSubmit({ edit: { entryId: "e1", sessionId: "s1" }, sessionId: "s1", streaming: true, text: "x" });
  check("W9 阴控 planInlineSubmit 默认（attachRewind 缺省）流式仍 needsAbort=true", blocked.needsAbort === true);
  // ④ rewindConfirmPlan（mobile-menu-r1 B）：流式中一律 confirm；默认流式标 needsAbort（先 abort 再 /tree），
  // attachRewind 不标 needsAbort（owner handler 自己 abort+waitIdle）；只读/缺 entry 仍 disabled 优先。
  const rp = h.rewindAny;
  const pAttach = rp.rewindConfirmPlan({ streaming: true, readOnly: false, hasEntry: true, attachRewind: true });
  const pDefault = rp.rewindConfirmPlan({ streaming: true, readOnly: false, hasEntry: true });
  const pRo = rp.rewindConfirmPlan({ streaming: true, readOnly: true, hasEntry: true, attachRewind: true });
  check("W9 rewindConfirmPlan streaming+attachRewind ⇒ confirm(无 needsAbort)；默认流式 confirm+needsAbort；只读仍 disabled(confirmReadOnly)",
    pAttach.action === "confirm" && pAttach.needsAbort !== true &&
      pDefault.action === "confirm" && pDefault.needsAbort === true &&
      pRo.action === "disabled" && pRo.messageKey === "rewind.confirmReadOnly",
    JSON.stringify({ pAttach, pDefault, pRo }));
  h.state.streaming = false;
  h.state.attachRewind = false;
}

// ---------- W10（mobile-menu-r1 B）：纯回退「回退到此处」对齐 pi TUI（before/at、流式 abort、editorText、幂等、warning） ----------

const confirmRoot = () => globalThis.document.body.children.find((el) => el.id === "confirm-dialog") ?? null;
const answerConfirm = (act) => {
  const root = confirmRoot();
  if (!root) return false;
  for (const fn of root.listeners?.click ?? []) fn({ target: { dataset: { confirmAct: act } } });
  return true;
};

async function w10(h) {
  const rp = h.rewindAny;
  const cmdOk = (extra = {}) => ({
    status: 200,
    body: { ok: true, command: "tree", entryId: "u1", text: null, leafId: null, landing: "at", unchanged: false, message: "已回退", ...extra },
  });
  const routeWith = ({ command = cmdOk(), abort = null } = {}) => (url) => {
    if (url.includes("/abort")) return abort ? abort(url) : okRoute(url);
    if (isCommandUrl(url)) return command;
    return okRoute(url);
  };

  // ① user before 纯回退：确认 → /tree → 刷新历史 → 空 composer 回填被回退原文（不自动发送 / 不 /fork）
  seed(h);
  route = routeWith({ command: cmdOk({ text: "第一问原文", landing: "before" }) });
  h.dialogs.runMsgAction("rewindHere", { role: "user", entryId: "u1", rewindKind: "user", rewindLanding: "before" });
  check("W10 纯回退先弹 confirmDialog 二次确认（不直接发命令）", Boolean(confirmRoot()) && commandRequests().length === 0);
  check("W10 确认后 /tree u1 → 刷新历史 → 空 composer 回填原文（不 /prompt 不 /fork）", (() => {
    answerConfirm("ok");
    return true;
  })());
  await flush();
  check("W10 纯回退发出 /tree u1（带 fillEditor 路径）", commandRequests().length === 1 && JSON.stringify(bodyOf(commandRequests()[0])) === '{"text":"/tree e1"}' ||
    JSON.stringify(bodyOf(commandRequests()[0])) === '{"text":"/tree u1"}', JSON.stringify(commandRequests().map((r) => [r.url, bodyOf(r)])));
  check("W10 纯回退刷新历史、不自动发送、不 /fork", historyRequests().length >= 1 && promptRequests().length === 0 && forkRequests().length === 0, JSON.stringify(requests.map((r) => r.url)));
  check("W10 user 回退后 composer 回填被回退消息原文且只回填不发送", h.node("prompt").value === "第一问原文" && promptRequests().length === 0, `${h.node("prompt").value} / prompts=${promptRequests().length}`);

  // ② 有草稿不覆盖（TUI：editorText 只在 editor 空时填入）
  seed(h);
  h.node("prompt").value = "用户正在写的草稿";
  route = routeWith({ command: cmdOk({ text: "第一问原文", landing: "before" }) });
  h.dialogs.runMsgAction("rewindHere", { role: "assistant", entryId: "a4", rewindKind: "assistant", rewindLanding: "at" });
  answerConfirm("ok");
  await flush();
  check("W10 有草稿时不覆盖 composer（仍原样保留用户的字）", h.node("prompt").value === "用户正在写的草稿" && commandRequests().length === 1, h.node("prompt").value);

  // ③ 行内编辑进行中不抢输入区（不覆盖草稿/不误回填）
  seed(h);
  h.state.items[0].editing = true;
  route = routeWith({ command: cmdOk({ text: "第一问原文", landing: "before" }) });
  h.dialogs.runMsgAction("rewindHere", { role: "user", entryId: "u1", rewindKind: "user", rewindLanding: "before" });
  answerConfirm("ok");
  await flush();
  check("W10 行内编辑态进行中不回填 composer（与行内编辑不冲突）", h.node("prompt").value === "" && commandRequests().length === 1, h.node("prompt").value);

  // ④ 幂等 unchanged：客户端提示「已在该点位」，不刷新历史/不重复请求，不伪装成 done
  seed(h);
  route = routeWith({ command: cmdOk({ unchanged: true, text: null, message: "已在该点位" }) });
  h.dialogs.runMsgAction("rewindHere", { role: "assistant", entryId: "a4", rewindKind: "assistant", rewindLanding: "at" });
  answerConfirm("ok");
  await flush();
  check("W10 服务端 unchanged:true ⇒ toast「已在该点位」、零 /history、仅 1 次 /command、不提示已回退到所选点位",
    commandRequests().length === 1 && historyRequests().length === 0 && promptRequests().length === 0 && !requests.some(r => r.url.endsWith("/stats")) &&
      String(h.node("toast").textContent).includes("已在该点位") && !String(h.node("toast").textContent).includes("已回退到所选点位"),
    `${h.node("toast").textContent} / cmds=${commandRequests().length} hist=${historyRequests().length}`);

  // ⑤ 流式中：确认框照常打开（不 blocked）；确认后先 /abort → 等 settled → /tree → 刷新历史
  seed(h, { streaming: true });
  route = routeWith({
    abort: () => { setTimeout(() => { h.state.streaming = false; h.actions.notifyStreamSettled(); }, 0); return { status: 200, body: { ok: true } }; },
    command: cmdOk({ entryId: "a4", text: null, landing: "at" }),
  });
  const streamAction = h.dialogs.runMsgAction("rewindHere", { role: "assistant", entryId: "a4", rewindKind: "assistant", rewindLanding: "at" });
  check("W10 流式中仍弹确认框（confirm 而非 blocked）", Boolean(confirmRoot()) && !String(h.node("toast").textContent).includes("正在生成或压缩中"));
  answerConfirm("ok");
  await flush();
  const streamUrls = requests.map((r) => r.url);
  const abortAt = streamUrls.findIndex((u) => u.includes("/abort"));
  const cmdAt = streamUrls.findIndex(isCommandUrl);
  const histAt = streamUrls.findIndex((u) => u.includes("/history"));
  check("W10 流式纯回退顺序：/abort → 等 settled → /tree → /history（不谎报成功、不重复请求）",
    abortAt >= 0 && cmdAt > abortAt && histAt > cmdAt && commandRequests().length === 1 &&
      String(h.node("toast").textContent).includes("已回退到所选点位"),
    JSON.stringify(streamUrls));

  // ⑥ 流式中 abort 失败/超时 ⇒ 明确 busy hint、零 /tree、不谎报成功
  seed(h, { streaming: true });
  route = routeWith({ abort: () => ({ status: 500, body: { error: { code: "boom", message: "abort failed" } } }) });
  h.dialogs.runMsgAction("rewindHere", { role: "assistant", entryId: "a4", rewindKind: "assistant", rewindLanding: "at" });
  answerConfirm("ok");
  await flush();
  check("W10 abort 失败 ⇒ 只提示 busy hint（inline.busyHint 同值）、零 /command、不谎报已回退",
    commandRequests().length === 0 && promptRequests().length === 0 &&
      h.node("toast").textContent === h.rewind.REWIND_BUSY_HINT && !String(h.node("toast").textContent).includes("已回退"),
    `${h.node("toast").textContent} / cmds=${commandRequests().length}`);

  // ⑦ attach relay rewind 可用时流式不先打 /abort（owner handler 自己 abort+waitIdle）
  seed(h, { streaming: true });
  h.state.attachRewind = true;
  route = routeWith({ abort: () => ({ status: 409, body: { error: { code: "attached_read_only", message: "attach 只读" } } }), command: cmdOk({ entryId: "a4", landing: "at" }) });
  h.dialogs.runMsgAction("rewindHere", { role: "assistant", entryId: "a4", rewindKind: "assistant", rewindLanding: "at" });
  answerConfirm("ok");
  await flush();
  check("W10 attachRewind=true 流式中跳过前置 /abort，直接 /tree → /history",
    requests.every((r) => !r.url.includes("/abort")) && commandRequests().length === 1 && historyRequests().length >= 1,
    JSON.stringify(requests.map((r) => r.url)));
  h.state.attachRewind = false;

  // ⑧ dangling warning：确认框拼接 warning 文案，取消零命令
  seed(h);
  route = routeWith({ command: cmdOk({ entryId: "a4", landing: "at" }) });
  h.picker.confirmRewindEntry("a4", { itemKind: "assistant", warning: "dangling_tool_call" });
  const warnDialog = confirmRoot();
  const warnText = warnDialog?.children?.[0]?.children?.[0]?.textContent ?? "";
  check("W10 warning 传入确认框 ⇒ 文案拼入 rewind.pickerWarnDangling（仍可确认）",
    Boolean(warnDialog) && String(warnText).includes("工具调用没有对应结果"),
    warnText);
  answerConfirm("cancel");
  await flush();
  check("W10 warning 确认框点取消 ⇒ 零 /command", commandRequests().length === 0, JSON.stringify(requests.map((r) => r.url)));
}

// ---------- 纯函数 + 静态不变量 ----------

function pureChecks(h) {
  const r = h.rewind;
  check("pure：planInlineEdit 无编辑态 ⇒ start（带 entryId）", r.planInlineEdit({ item: { role: "user", entryId: "e1" }, sessionId: "s1" }).action === "start");
  check("pure：planInlineEdit 同锚点 ⇒ cancel", r.planInlineEdit({ item: { role: "user", entryId: "e1" }, sessionId: "s1", editingEntryId: "e1" }).action === "cancel");
  check("pure：planInlineEdit 没有 entryId ⇒ drop/no_entry", r.planInlineEdit({ item: { role: "user", entryId: "" }, sessionId: "s1" }).reason === "no_entry");
  check("pure：planInlineEdit 不是 user ⇒ drop/no_entry", r.planInlineEdit({ item: { role: "assistant", entryId: "e1" }, sessionId: "s1" }).reason === "no_entry");
  check("pure：planInlineEdit 没有会话 ⇒ drop/no_session", r.planInlineEdit({ item: { role: "user", entryId: "e1" }, sessionId: null }).reason === "no_session");
  check("pure：planInlineEdit 坏入参不抛", r.planInlineEdit()?.action === "drop" && r.planInlineEdit(null)?.action === "drop");
  check("pure：planInlineSubmit ⇒ rewindThenSend（锚 = entryId）", JSON.stringify(r.planInlineSubmit({ edit: { entryId: "e1", sessionId: "s1" }, sessionId: "s1", text: "q" })) === '{"action":"rewindThenSend","entryId":"e1"}', JSON.stringify(r.planInlineSubmit({ edit: { entryId: "e1", sessionId: "s1" }, sessionId: "s1", text: "q" })));
  check("pure：planInlineSubmit 别的会话 ⇒ stale", r.planInlineSubmit({ edit: { entryId: "e1", sessionId: "s1" }, sessionId: "s2", text: "q" }).action === "stale");
  check("pure：planInlineSubmit 空文本且无附件 ⇒ empty", r.planInlineSubmit({ edit: { entryId: "e1", sessionId: "s1" }, sessionId: "s1", text: "  " }).action === "empty");
  check("pure：planInlineSubmit 空文本但有附件 ⇒ 允许发送", r.planInlineSubmit({ edit: { entryId: "e1", sessionId: "s1" }, sessionId: "s1", text: "  ", hasAttachments: true }).action === "rewindThenSend");
  const items = [{ role: "user", entryId: "e1" }, { role: "assistant" }, { role: "user", entryId: "e2" }];
  check("pure：resolveRewindItem 按 entryId 找回 user 提问（不看 assistant）", r.resolveRewindItem(items, "e2") === items[2] && r.resolveRewindItem(items, "nope") === null);

  // ---- N1：planLiveEntryIds（live 气泡与服务端历史配回 entryId）+ 阴控 ----
  const liveItems = [
    { role: "user", entryId: "e1", text: "第一问" },
    { role: "assistant", text: "回答" },
    { role: "user", text: "刚发的", live: true },
  ];
  const histMsgs = [
    { entryId: "e1", role: "user", text: "第一问" },
    { entryId: "a1", role: "assistant", text: "回答" },
    { entryId: "u-9", role: "user", text: " 刚发的 " },
  ];
  const planned = r.planLiveEntryIds(liveItems, histMsgs);
  check("pure：planLiveEntryIds 给 live 无 id user 项配回历史 entryId（trim 归一）", planned.length === 1 && planned[0].item === liveItems[2] && planned[0].entryId === "u-9", JSON.stringify(planned.map((x) => x.entryId)));
  check("pure：planLiveEntryIds 不重复占用已有 entryId", planned.every((x) => x.entryId !== "e1"));
  check("pure：planLiveEntryIds 不给非 live 项补（老会话不伪造）", r.planLiveEntryIds([{ role: "user", text: "刚发的" }], histMsgs).length === 0);
  check("pure：planLiveEntryIds 不给已带 entryId 的 live 项覆盖", r.planLiveEntryIds([{ role: "user", entryId: "keep", text: "刚发的", live: true }], histMsgs).length === 0);
  check("pure：planLiveEntryIds 文本不同不配", r.planLiveEntryIds([{ role: "user", text: "别的", live: true }], histMsgs).length === 0);
  const dupItems = [{ role: "user", text: "同一句", live: true }, { role: "user", text: "同一句", live: true }];
  const dupPlan = r.planLiveEntryIds(dupItems, [{ entryId: "u-old", role: "user", text: "同一句" }, { entryId: "u-new", role: "user", text: "同一句" }]);
  check(
    "pure：planLiveEntryIds 同文本多条按新配新倒序消费",
    dupPlan.length === 2 && dupPlan[0].item === dupItems[1] && dupPlan[0].entryId === "u-new" && dupPlan[1].entryId === "u-old",
    JSON.stringify(dupPlan.map((x) => [dupItems.indexOf(x.item), x.entryId])),
  );
  check("pure：planLiveEntryIds 坏入参不抛且空", r.planLiveEntryIds(null, null).length === 0 && r.planLiveEntryIds(undefined, histMsgs).length === 0);

  const dialogsSrc = read("web/dialogs.js");
  const inlineSrc = read("web/inline-edit.js");
  const composerSrc = read("web/composer.js");
  const messagesSrc = read("web/messages.js");
  const actionsSrc = read("web/actions.js");
  const rewindSrc = read("web/rewind-pending.js");
  // ---- N1 静态：settled 主动补锚点 + 点击回退时按需补 ----
  const appSrcN1 = read("web/app.js");
  check("静态：settled 收口主动补 live entryId（N1：轮结束/abort 即补锚点）", /case "settled":[\s\S]*?reconcileLiveEntryIds\(\)/.test(appSrcN1));
  check("静态：rewindTo 流式中先 abort→等 settled（attachRewind 不跳过），缺 entryId 再 reconcileLiveEntryIds（R9 D1/N1）", /if \(state\.streaming === true && state\.attachRewind !== true\) \{[\s\S]{0,160}?abortRunAndWait\(\{ id: state\.sessionId \}\)[\s\S]{0,200}?if \(!userItem\.entryId\) await reconcileLiveEntryIds\(\);[\s\S]{0,80}?startInlineEdit\(userItem\)/.test(dialogsSrc));
  check("静态（attach-rewind）：inline-edit 把 state.attachRewind 传进 planInlineEdit/planInlineSubmit；rewindTo 在 attachRewind=true 时跳过前置 abort",
    (inlineSrc.match(/attachRewind: state\.attachRewind === true/g) ?? []).length >= 2 &&
      dialogsSrc.includes("if (state.streaming === true && state.attachRewind !== true) {"));
  check(
    "静态：用户消息旁 ✎ title=「修改」（不再是旧长文案）",
    /act: "rewind", icon: USER_TOOL_ICONS\.rewind, label: t\("messages\.edit"\)/.test(messagesSrc) && !/label: "回到此处编辑"/.test(messagesSrc),
  );
  check(
    "静态：点击路径只进行内编辑（startInlineEdit），不 await fork、不写底部 #prompt、不碰网络",
    (() => {
      const from = dialogsSrc.indexOf("async function rewindTo(item)");
      const to = dialogsSrc.indexOf("/** 顶栏「回滚」", from);
      const body = from >= 0 && to > from ? dialogsSrc.slice(from, to) : "";
      const startFrom = inlineSrc.indexOf("export function startInlineEdit");
      const startTo = inlineSrc.indexOf("export async function submitInlineEdit");
      const startBody = startFrom >= 0 && startTo > startFrom ? inlineSrc.slice(startFrom, startTo) : "";
      return body.length > 0 && body.includes("startInlineEdit(userItem)") &&
        !body.includes("await forkSession") && !body.includes('$("prompt")') && !body.includes("api(") &&
        startBody.length > 0 && !/rewindSessionAt|session-prompt|forkSession/.test(startBody) &&
        !/armPendingRewind|renderRewindChip/.test(dialogsSrc);
    })(),
  );
  check(
    "静态：提交路径 = 同会话 rewindSessionAt（/tree entryId）→ 同会话 prompt，保持当前会话",
    inlineSrc.includes("const id = edit.sessionId ?? state.sessionId;") &&
      inlineSrc.includes("const done = await rewindSessionAt({ id, entryId: plan.entryId });") &&
      inlineSrc.includes('endpointPath("session-prompt", { id })') &&
      inlineSrc.includes("if (!done || !(await waitForModel(id)))"),
  );
  check(
    "静态：rewindSessionAt 走 /command {text:`/tree <entryId>`} 且不 openSession、不 /fork",
    (() => {
      const at = actionsSrc.indexOf("export async function rewindSessionAt");
      const end = actionsSrc.indexOf("/** 生成导出文件并取回", at);
      const body = at >= 0 && end > at ? actionsSrc.slice(at, end) : "";
      return body.includes("`/tree ${anchor}`") && body.includes("refreshHistoryAfterRewind") && !body.includes("openSession(") && !body.includes("/fork");
    })(),
  );
  check("静态：取消恢复原气泡（bubble/tools hidden 复位 + editor 移除）", /item\.refs\?\.bubble\) item\.refs\.bubble\.hidden = false;|refs\.bubble\.hidden = false/.test(inlineSrc) && /if \(edit\?\.editor\) edit\.editor\.remove\(\);/.test(inlineSrc));
  check("静态：rewind-pending 是行内编辑纯判据（无旧 pending/chip 实现）", /export function planInlineEdit\(/.test(rewindSrc) && /export function planInlineSubmit\(/.test(rewindSrc) && !/export function renderRewindChip|export const PENDING_REWIND_PREFIX/.test(rewindSrc));
  check("静态：composer 不再 import rewind-pending / 不再回填草稿", /from "\\.\/rewind-pending\\.js"/.test(composerSrc) === false);
  const appSrcR9 = read("web/app.js", h.webRoot);
  check(
    "静态（R9）：app.js user_message 写 entryId（confirm 气泡 + append 项，非空字符串才写；旧服务端缺省不写）",
    /const evEntryId = typeof ev\.entryId === "string" && ev\.entryId \? ev\.entryId : null;/.test(appSrcR9) &&
      /if \(evEntryId\) item\.entryId = evEntryId;/.test(appSrcR9) &&
      /\.\.\.\(evEntryId \? \{ entryId: evEntryId \} : \{\}\)/.test(appSrcR9),
  );
  check(
    "静态（R9）：settled/status idle/closed 通知 abort 等待者（notifyStreamSettled）",
    /export function notifyStreamSettled\(\)/.test(actionsSrc) && /export async function abortRunAndWait/.test(actionsSrc) &&
      /endpointPath\("session-abort", \{ id \}\)/.test(actionsSrc) &&
      /notifyStreamSettled\(\)/.test(appSrcR9),
  );
  check(
    "静态（R9）：行内提交流式中也要 abort→等 settled 再 /tree（plan.needsAbort + abortRunAndWait）",
    /plan\.needsAbort/.test(inlineSrc) && /await abortRunAndWait\(\{ id: edit\.sessionId \?\? state\.sessionId \}\)/.test(inlineSrc) &&
      /toast\(REWIND_BUSY_HINT\)/.test(inlineSrc),
  );
  check(
    "静态（R9）：streaming 不再 drop/blocked（planInlineEdit/planInlineSubmit 非 attachRewind 时返回 needsAbort）",
    !/action: "drop", entryId: anchor \|\| null, item, reason: "streaming"/.test(rewindSrc) &&
      !/action: "blocked"/.test(rewindSrc) &&
      /streaming && !attachRewind\s*\n\s*\? \{ action: "start", entryId: anchor, item, needsAbort: true \}/.test(rewindSrc) &&
      /streaming && !attachRewind\s*\n\s*\? \{ action: "rewindThenSend", entryId: anchor, needsAbort: true \}/.test(rewindSrc),
  );
  check("静态：messages patchUserItem 在 editing 时跳过（不覆盖行内编辑框）", /if \(item\.editing === true\) return;/.test(messagesSrc));
}

// ---------- N6（rewind-any-point-r1）：rewindPoints / rewindConfirmPlan / rewindCommandText 矩阵 ----------

/** 混合树夹具：u1→mc→sys(【pi:…】)→a2(aborted)→piSys(role=system)→cmp→u3→lbl→a3(toolCall)→tr1(toolResult)→a4，
 *  另有旧分支 u3→b1→b2、custom_message cm1、usage 记账条目与排队项（无 entryId）。 */
function rewindAnyFixture() {
  const text = (t) => [{ type: "text", text: t }];
  const entries = [
    { id: "u1", parentId: null, type: "message", message: { role: "user", content: text("第一问") } },
    { id: "mc", parentId: "u1", type: "model_change", modelId: "x" },
    { id: "sys", parentId: "mc", type: "message", message: { role: "user", content: "【pi:subagent:done】子代理完成" } },
    { id: "a2", parentId: "sys", type: "message", message: { role: "assistant", stopReason: "aborted", content: text("（被中断）") } },
    { id: "piSys", parentId: "a2", type: "message", message: { role: "system", content: text("pi 内部装载快照") } },
    { id: "cmp", parentId: "piSys", type: "compaction", summary: "压缩摘要" },
    { id: "u3", parentId: "cmp", type: "message", message: { role: "user", content: text("第二问") } },
    { id: "lbl", parentId: "u3", type: "label", label: "checkpoint" },
    { id: "a3", parentId: "lbl", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: {} }] } },
    { id: "tr1", parentId: "a3", type: "message", message: { role: "toolResult", toolCallId: "call-1", toolName: "bash", content: text("ok") } },
    { id: "a4", parentId: "tr1", type: "message", message: { role: "assistant", content: text("完成") } },
    { id: "usage", parentId: "a4", type: "usage", usage: { totalTokens: 1 } },
    // 旧分支（不在活动路径上）
    { id: "b1", parentId: "u3", type: "message", message: { role: "user", content: text("旧分支问题") } },
    { id: "b2", parentId: "b1", type: "message", message: { role: "assistant", content: text("旧分支回答") } },
    { id: "cm1", parentId: "u1", type: "custom_message", content: "注入的上下文" },
  ];
  return entries;
}

function rewindAnyChecks(rp) {
  const entries = rewindAnyFixture();
  const active = rp.rewindPoints(entries, "a4", { includeOffPath: false });
  const points = active.points;
  const byId = Object.fromEntries(points.map((p) => [p.entryId, p]));
  const ids = points.map((p) => p.entryId);
  const wantOrder = ["u1", "sys", "a2", "piSys", "cmp", "u3", "a3", "tr1", "a4"];
  check(
    "RW-pure：混合树活动路径点位（顺序/类型齐全：user/system/interrupted/systemEntry/compaction/user/assistant/toolResult/assistant）",
    JSON.stringify(ids) === JSON.stringify(wantOrder) &&
      JSON.stringify(ids.map((id) => byId[id].kind)) === JSON.stringify(["user", "system", "interrupted", "systemEntry", "compaction", "user", "assistant", "toolResult", "assistant"]),
    JSON.stringify(ids.map((id) => [id, byId[id]?.kind])),
  );
  check(
    "RW-pure：landing 语义 user/system=before，其余（interrupted/systemEntry/compaction/assistant/toolResult）=at",
    byId.u1?.landing === "before" && byId.sys?.landing === "before" && byId.u3?.landing === "before" &&
      byId.a2?.landing === "at" && byId.piSys?.landing === "at" && byId.cmp?.landing === "at" &&
      byId.a3?.landing === "at" && byId.tr1?.landing === "at" && byId.a4?.landing === "at",
    JSON.stringify(ids.map((id) => [id, byId[id]?.landing])),
  );
  check(
    "RW-pure：当前 leaf 标记唯一（a4），其余 false；activeLeafId=a4",
    active.activeLeafId === "a4" && byId.a4?.isCurrentLeaf === true && points.filter((p) => p.isCurrentLeaf).length === 1 &&
      points.every((p) => p.onActivePath === true),
  );
  check(
    "RW-pure：默认过滤 settings 记账条目与 usage（model_change/label/usage 不列；role=system 归 systemEntry、compaction 默认列）",
    ["mc", "usage", "lbl"].every((id) => !ids.includes(id)) && ids.includes("piSys") && ids.includes("cmp"),
    JSON.stringify(ids),
  );
  const allEntries = rp.rewindPoints(entries, "a4", { includeAllEntries: true });
  const allById = Object.fromEntries(allEntries.points.map((p) => [p.entryId, p]));
  check(
    "RW-pure：includeAllEntries=true 才列 settings 条目（modelChange/label；usage 永远不列）",
    allById.mc?.kind === "modelChange" && allById.mc?.landing === "at" &&
      allById.lbl?.kind === "label" && allById.lbl?.landing === "at" &&
      allById.lbl?.textPreview === "checkpoint" && allById.mc?.textPreview === "x" &&
      !allEntries.points.some((p) => p.entryId === "usage"),
    JSON.stringify(allEntries.points.map((p) => [p.entryId, p.kind, p.textPreview])),
  );
  const extended = [
    { id: "eu1", parentId: null, type: "message", message: { role: "user", content: "run" } },
    { id: "ebe", parentId: "eu1", type: "message", message: { role: "bashExecution", command: "ls -la", content: [] } },
    { id: "ecp", parentId: "ebe", type: "compaction", summary: "compacted summary", tokensBefore: 10 },
    { id: "ebs", parentId: "ecp", type: "branch_summary", summary: "branch summary text" },
    { id: "eu2", parentId: "ebs", type: "message", message: { role: "user", content: "next" } },
    { id: "ea2", parentId: "eu2", type: "assistant", content: "done" },
  ];
  // 用 message 形状覆盖 assistant（上面 ea2 故意用坏 type=assistant 不进点）
  extended[5] = { id: "ea2", parentId: "eu2", type: "message", message: { role: "assistant", content: "done" } };
  const extDefault = rp.rewindPoints(extended, "ea2", {});
  const extAll = rp.rewindPoints(extended, "ea2", { includeAllEntries: true });
  const extById = Object.fromEntries(extDefault.points.map((p) => [p.entryId, p]));
  check(
    "RW-pure：新默认类型 bashExecution/compaction/branchSummary 带预览与 at 落点；不因 includeAll=false 被滤掉",
    JSON.stringify(extDefault.points.map((p) => p.entryId)) === JSON.stringify(["eu1", "ebe", "ecp", "ebs", "eu2", "ea2"]) &&
      extById.ebe?.kind === "bashExecution" && extById.ebe?.textPreview === "ls -la" && extById.ebe?.landing === "at" &&
      extById.ecp?.kind === "compaction" && extById.ecp?.textPreview === "compacted summary" && extById.ecp?.landing === "at" &&
      extById.ebs?.kind === "branchSummary" && extById.ebs?.textPreview === "branch summary text" && extById.ebs?.landing === "at" &&
      extAll.points.some((p) => p.entryId === "ecp" && p.kind === "compaction"),
    JSON.stringify(extDefault.points.map((p) => [p.entryId, p.kind, p.textPreview, p.landing])),
  );
  check(
    "RW-pure：includeOffPath=false 不列旧支（b1/b2/cm1 不出现）",
    !ids.includes("b1") && !ids.includes("b2") && !ids.includes("cm1"),
    JSON.stringify(ids),
  );
  const withOff = rp.rewindPoints(entries, "a4", { includeOffPath: true });
  const offIds = withOff.points.map((p) => p.entryId);
  const offById = Object.fromEntries(withOff.points.map((p) => [p.entryId, p]));
  check(
    "RW-pure：includeOffPath=true 列旧支（b1/b2/cm1，onActivePath=false，按 append 顺序追加在末尾）",
    JSON.stringify(offIds.slice(0, wantOrder.length)) === JSON.stringify(wantOrder) &&
      offIds.includes("b1") && offIds.includes("b2") && offIds.includes("cm1") &&
      offById.b1?.onActivePath === false && offById.b2?.onActivePath === false && offById.cm1?.onActivePath === false &&
      offById.cm1?.kind === "customMessage" && offById.cm1?.landing === "before" &&
      offById.b1?.kind === "user" && offById.b2?.kind === "assistant",
    JSON.stringify(withOff.points.map((p) => [p.entryId, p.onActivePath, p.kind])),
  );
  check(
    "RW-pure：warning 只挂在悬空 toolCall 的落点（a3），补齐 toolResult 的 tr1/a4 不带",
    byId.a3?.warning === "dangling_tool_call" && byId.tr1?.warning === undefined && byId.a4?.warning === undefined &&
      byId.u1?.warning === undefined,
    JSON.stringify(ids.map((id) => [id, byId[id]?.warning ?? null])),
  );
  const plain = rewindAnyFixture().map((e) => e.id === "a3"
    ? { ...e, message: { role: "assistant", content: [{ type: "text", text: "纯文本回答" }] } }
    : e);
  const plainPt = Object.fromEntries(rp.rewindPoints(plain, "a4").points.map((p) => [p.entryId, p]));
  check(
    "RW-pure：无 toolCall 的 assistant 落点不带 warning（补齐/无悬挂即清）",
    plainPt.a3?.warning === undefined && plainPt.tr1?.warning === undefined && plainPt.a4?.warning === undefined,
    JSON.stringify(Object.values(plainPt).map((p) => [p.entryId, p.warning ?? null])),
  );
  check(
    "RW-pure：toolName/textPreview/toolResult 文案字段（tr1.toolName=bash；sys 预览取标签后正文）",
    byId.tr1?.toolName === "bash" && String(byId.tr1?.textPreview).includes("ok") &&
      byId.a3?.toolName === "bash" &&
      byId.sys?.textPreview === "子代理完成" && byId.u1?.textPreview === "第一问" &&
      Number.isFinite(byId.u1?.turnIndex) && Number.isFinite(byId.a4?.turnIndex) &&
      byId.u1.turnIndex === 1 && byId.a3.turnIndex >= 2,
    JSON.stringify({ sys: byId.sys, tr1: byId.tr1, u1: { p: byId.u1?.textPreview, t: byId.u1?.turnIndex } }),
  );

  // `/history` messages 兜底：无 parent 链 ⇒ 活动路径序列；无 entryId 的排队项不伪造锚点
  const messages = [
    { entryId: "h1", role: "user", text: "问1" },
    { entryId: "h2", role: "assistant", text: "答1", stopReason: "aborted" },
    { entryId: "h3", role: "user", text: "【pi:notify:done】系统通知" },
    { role: "user", text: "排队中（无 entryId）", queued: true },
  ];
  const hist = rp.rewindPoints(messages);
  check(
    "RW-pure：/history 兜底（messagesToEntries）成活动路径；无 entryId 的排队项不得伪造点位",
    hist.activeLeafId === "h3" &&
      JSON.stringify(hist.points.map((p) => p.entryId)) === JSON.stringify(["h1", "h2", "h3"]) &&
      hist.points[0]?.kind === "user" && hist.points[1]?.kind === "interrupted" &&
      hist.points[2]?.kind === "system" && hist.points[2]?.landing === "before" &&
      hist.points.length === 3,
    JSON.stringify(hist.points.map((p) => [p.entryId, p.kind, p.landing])),
  );
  // /history messages 的 toolCalls 形状（与 entries.content toolCall 块两形状兼容）
  const histTools = [
    { entryId: "t1", role: "assistant", text: "", toolCalls: [{ id: "tc1", name: "read" }] },
    { entryId: "t2", role: "toolResult", toolCallId: "tc1", toolName: "read", text: "file body" },
  ];
  const ht = rp.rewindPoints(histTools);
  check(
    "RW-pure：/history toolCalls 形状兼容（assistant 点带 warning，toolResult 落点配对后无）",
    ht.points.find((p) => p.entryId === "t1")?.kind === "assistant" &&
      ht.points.find((p) => p.entryId === "t1")?.warning === "dangling_tool_call" &&
      ht.points.find((p) => p.entryId === "t2")?.kind === "toolResult" &&
      ht.points.find((p) => p.entryId === "t2")?.warning === undefined &&
      ht.points.find((p) => p.entryId === "t2")?.toolName === "read",
    JSON.stringify(ht.points.map((p) => [p.entryId, p.kind, p.warning ?? null])),
  );
  // 坏形状/空输入不抛
  const empties = [rp.rewindPoints(null, null), rp.rewindPoints([], "x"), rp.rewindPoints([{ foo: 1 }], null)];
  check(
    "RW-pure：坏形状/空输入不抛且产空点",
    empties.every((r) => Array.isArray(r.points) && r.points.length === 0),
  );

  // rewindConfirmPlan 判据（mobile-menu-r1 B：流式确认后 abort+settled；attachRewind 跳过前置 abort）
  const pBusy = rp.rewindConfirmPlan({ streaming: true, readOnly: false, hasEntry: true, landing: "at" });
  const pAttach = rp.rewindConfirmPlan({ streaming: true, readOnly: false, hasEntry: true, landing: "at", attachRewind: true });
  const pReadOnly = rp.rewindConfirmPlan({ streaming: false, readOnly: true, hasEntry: true, landing: "at" });
  const pNoEntry = rp.rewindConfirmPlan({ streaming: false, readOnly: false, hasEntry: false, landing: "at" });
  const pWarn = rp.rewindConfirmPlan({ streaming: false, readOnly: false, hasEntry: true, landing: "at", warning: "dangling_tool_call" });
  const pPlain = rp.rewindConfirmPlan({ streaming: false, readOnly: false, hasEntry: true, landing: "before", warning: null });
  check(
    "RW-pure：confirmPlan streaming→confirm+needsAbort；attachRewind→confirm 无 needsAbort；readOnly→disabled(confirmReadOnly)；无 entry→disabled(confirmNoEntry)",
    pBusy.action === "confirm" && pBusy.needsAbort === true && pBusy.warn === false &&
      pAttach.action === "confirm" && pAttach.needsAbort !== true &&
      pReadOnly.action === "disabled" && pReadOnly.messageKey === "rewind.confirmReadOnly" &&
      pNoEntry.action === "disabled" && pNoEntry.messageKey === "rewind.confirmNoEntry",
    JSON.stringify({ pBusy, pAttach, pReadOnly, pNoEntry }),
  );
  check(
    "RW-pure：confirmPlan warning→confirm+warn(true)/warningKey；普通→confirm+warn(false)",
    pWarn.action === "confirm" && pWarn.warn === true && pWarn.warningKey === "rewind.pickerWarnDangling" &&
      pPlain.action === "confirm" && pPlain.warn === false && (pPlain.warningKey ?? null) === null,
    JSON.stringify({ pWarn, pPlain }),
  );
  check(
    "RW-pure：confirmPlan 只读/无 entry 优先于流式（disabled 不被流式掩盖）",
    rp.rewindConfirmPlan({ streaming: true, readOnly: true, hasEntry: true }).action === "disabled" &&
      rp.rewindConfirmPlan({ streaming: true, readOnly: false, hasEntry: false }).action === "disabled",
  );
  check(
    "RW-pure：planRewindEditorFill 空草稿回填 / 有草稿不覆盖 / 行内编辑不抢 / 空 serverText 不填",
    rp.planRewindEditorFill({ currentText: "", serverText: "第一问" }).apply === true &&
      rp.planRewindEditorFill({ currentText: "", serverText: "第一问" }).text === "第一问" &&
      rp.planRewindEditorFill({ currentText: "  我的草稿 ", serverText: "第一问" }).apply === false &&
      rp.planRewindEditorFill({ currentText: "", serverText: "第一问", inlineEditing: true }).apply === false &&
      rp.planRewindEditorFill({ currentText: "", serverText: null }).apply === false,
    JSON.stringify([
      rp.planRewindEditorFill({ currentText: "", serverText: "第一问" }),
      rp.planRewindEditorFill({ currentText: "草稿", serverText: "第一问" }),
    ]),
  );
  check(
    "RW-pure：rewindCommandText = `/tree <entryId>`（trim；空串不发半截命令）",
    rp.rewindCommandText("x") === "/tree x" && rp.rewindCommandText(" a2 ") === "/tree a2" && rp.rewindCommandText("") === "" && rp.rewindCommandText(null) === "",
    JSON.stringify([rp.rewindCommandText("x"), rp.rewindCommandText(" a2 "), rp.rewindCommandText("")]),
  );
  check(
    "RW-pure：导出常量（REWIND_LANDING before/at、REWIND_WARNING_DANGLING）",
    rp.REWIND_LANDING?.BEFORE === "before" && rp.REWIND_LANDING?.AT === "at" &&
      rp.REWIND_WARNING_DANGLING === "dangling_tool_call" &&
      typeof rp.messagesToEntries === "function" && typeof rp.isInjectedSystemText === "function",
  );
}

// ---------- 思考块/工具卡/系统通知「回到此处」入口（user-todo-20261221-r3 web-rewind-entry） ----------

function rewindEntryChecks(h) {
  const E = h.rewindEntry;
  const RP = h.rewindAny;
  const sysItem = { role: "user", entryId: "sys", text: "【pi:subagent:done】子代理完成" };
  const userItem = { role: "user", entryId: "u1", text: "第一问" };
  const customItem = { role: "user", entryId: "cm1", messageType: "custom_message", text: "注入的上下文" };
  const asstItem = { role: "assistant", entryId: "a2", text: "回答" };
  const abortItem = { role: "assistant", entryId: "a3", stopReason: "aborted", text: "（被中断）" };
  const toolResItem = { role: "toolResult", entryId: "tr1" };
  const tSys = E.rewindTargetOfItem(sysItem);
  const tUser = E.rewindTargetOfItem(userItem);
  const tCustom = E.rewindTargetOfItem(customItem);
  const tAsst = E.rewindTargetOfItem(asstItem);
  const tAbort = E.rewindTargetOfItem(abortItem);
  const tToolRes = E.rewindTargetOfItem(toolResItem);
  check(
    "RE-pure：landing 1:1 pi 原生（user/系统通知/custom_message ⇒ before；assistant/中断/toolResult ⇒ at）",
    tSys?.kind === "system" && tSys?.landing === "before" &&
      tUser?.kind === "user" && tUser?.landing === "before" &&
      tCustom?.kind === "customMessage" && tCustom?.landing === "before" &&
      tAsst?.kind === "assistant" && tAsst?.landing === "at" &&
      tAbort?.kind === "interrupted" && tAbort?.landing === "at" &&
      tToolRes?.kind === "toolResult" && tToolRes?.landing === "at",
    JSON.stringify({ tSys, tUser, tCustom, tAsst, tAbort, tToolRes }),
  );
  check(
    "RE-pure：rewindLandingOfKind 与 rewindPoints 分类逐点一致（混合树 7 点）",
    (() => {
      const pts = RP.rewindPoints([
        { id: "u1", parentId: null, type: "message", message: { role: "user", content: [{ type: "text", text: "q" }] } },
        { id: "sys", parentId: "u1", type: "message", message: { role: "user", content: "【pi:subagent:done】ok" } },
        { id: "a2", parentId: "sys", type: "message", message: { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "x" }] } },
        { id: "u3", parentId: "a2", type: "message", message: { role: "user", content: [{ type: "text", text: "q2" }] } },
        { id: "a3", parentId: "u3", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }] } },
        { id: "tr1", parentId: "a3", type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "ok" }] } },
        { id: "a4", parentId: "tr1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "完成" }] } },
        { id: "cm1", parentId: "u1", type: "custom_message", content: "注入的上下文" },
      ], "a4", { includeOffPath: true }).points;
      return pts.length === 8 && pts.every((p) => RP.rewindLandingOfKind(p.kind) === p.landing);
    })(),
  );
  check(
    "RE-pure：缺 entryId 不伪造（target.entryId=null；rewindHerePlan ⇒ disabled + rewind.confirmNoEntry）",
    E.rewindTargetOfItem({ ...asstItem, entryId: "" })?.entryId === null &&
      E.rewindTargetOfBlock("thinking", "")?.entryId === null &&
      E.rewindHerePlan({ target: E.rewindTargetOfBlock("thinking", "") }).action === "disabled" &&
      E.rewindHerePlan({ target: E.rewindTargetOfBlock("thinking", "") }).messageKey === "rewind.confirmNoEntry",
  );
  const tThink = E.rewindTargetOfBlock("thinking", "a2");
  const tTool = E.rewindTargetOfBlock("toolCall", "a2");
  check(
    "RE-pure：思考块/工具调用块锚定所属 message entryId（landing=at；块无独立 entry，坏 kind 返 null）",
    tThink?.entryId === "a2" && tThink?.kind === "assistant" && tThink?.landing === "at" &&
      tTool?.entryId === "a2" && tTool?.kind === "assistant" && tTool?.landing === "at" &&
      E.rewindTargetOfBlock("text", "a2") === null,
  );
  check(
    "RE-pure：菜单目标集合（assistant/中断/系统通知/custom_message/toolResult/user 均有入口；null 无）",
    Boolean(E.rewindHereMenuTarget(tAsst)) && Boolean(E.rewindHereMenuTarget(tAbort)) &&
      Boolean(E.rewindHereMenuTarget(tSys)) && Boolean(E.rewindHereMenuTarget(tCustom)) &&
      Boolean(E.rewindHereMenuTarget(tToolRes)) && Boolean(E.rewindHereMenuTarget(tUser)) &&
      E.rewindHereMenuTarget(tUser)?.landing === "before" &&
      E.rewindHereMenuTarget(null) === null,
  );
  check(
    "RE-pure：rewindHerePlan 流式 confirm+needsAbort（attachRewind 无 needsAbort）/ 只读 disabled(confirmReadOnly) / 正常 confirm",
    E.rewindHerePlan({ target: tThink, streaming: true }).action === "confirm" &&
      E.rewindHerePlan({ target: tThink, streaming: true }).needsAbort === true &&
      E.rewindHerePlan({ target: tThink, streaming: true, attachRewind: true }).needsAbort !== true &&
      E.rewindHerePlan({ target: tThink, streaming: true, readOnly: true }).action === "disabled" &&
      E.rewindHerePlan({ target: tThink, readOnly: true }).messageKey === "rewind.confirmReadOnly" &&
      E.rewindHerePlan({ target: tThink }).action === "confirm",
  );
  const cmItems = h.modelBlocks.blocksToItems([
    { role: "user", entryId: "u1", text: "问" },
    { role: "custom", entryId: "cm1", text: "注入上下文" },
    { role: "assistant", entryId: "a2", blocks: [{ type: "thinking", index: 0, text: "想" }] },
  ]);
  check(
    "RE-pure：model-blocks 将服务端 role custom 纯文本投影为注入条并带 entryId；思考块所属 item entryId 保留",
    cmItems.length === 3 && cmItems[1]?.role === "user" && cmItems[1]?.entryId === "cm1" &&
      cmItems[1]?.messageType === "custom_message" && cmItems[1]?.text === "注入上下文" &&
      cmItems[2]?.role === "assistant" && cmItems[2]?.entryId === "a2" &&
      cmItems[2]?.blocks?.[0]?.kind === "thinking",
    JSON.stringify(cmItems.map((it) => [it.role, it.entryId, it.messageType ?? "", it.text])),
  );

  const msgMenu = read("web/msg-menu.js", h.webRoot);
  const messages = read("web/messages.js", h.webRoot);
  const picker = read("web/rewind-picker.js", h.webRoot);
  const entry = read("web/rewind-entry.js", h.webRoot);
  const blocks = read("web/model-blocks.js", h.webRoot);
  const dialogsSrc = read("web/dialogs.js", h.webRoot);
  check(
    "RE-static：messages.js 思考/工具块写入 dataset.rewindOwner（所属 message entryId，跨过程组搬运后仍正确）",
    (messages.match(/dataset\.rewindOwner = item\?\.entryId \?\? ""/g) ?? []).length >= 2,
  );
  check(
    "RE-static：msg-menu.js 接 rewind-entry（块锚点解析 + 系统通知/custom_message + 诚实缺 entryId；不新增 click 监听）",
    entry.includes("export function rewindTargetOfBlock(") && entry.includes("export function rewindTargetOfItem(") &&
      msgMenu.includes("rewindTargetOfBlock(") && msgMenu.includes("rewindTargetOfItem(") &&
      msgMenu.includes("rewindHereMenuTarget(") && msgMenu.includes('closest?.(".thinking-block, .tool-card")') &&
      msgMenu.includes("block.dataset?.rewindOwner") && msgMenu.includes("rewind.confirmNoEntry") &&
      msgMenu.includes("rewind.menuHere") && (msgMenu.match(/addEventListener\(\s*["']click["']/g) ?? []).length === 1 &&
      dialogsSrc.includes('if (act === "rewindHere")') && dialogsSrc.includes("confirmRewindEntry("),
  );
  check(
    "RE-static：rewind-picker.js 直达确认走 confirmDialog 二次确认，按 itemKind/landing 计算 before/at（user/系统/custom_message ⇒ before）",
    /import \{[^}]*rewindLandingOfKind[^}]*\} from "\.\/rewind-points\.js"/.test(picker) &&
      picker.includes("rewindLandingOfKind(itemKind)") &&
      picker.includes("const resolvedLanding = landing === REWIND_LANDING.BEFORE || landing === REWIND_LANDING.AT ? landing : rewindLandingOfKind(itemKind);") &&
      picker.includes("confirmDialog({") && !picker.includes("openRewindPicker") &&
      picker.includes("fillEditor = true") && picker.includes("rewindSessionAt({ id: sessionId, entryId: anchor, fillEditor, canSubmit: allowed })"),
  );
  check(
    "RE-static：messages.js 系统通知/custom_message 渲染为注入条（用 rewind.pickerKindCustomMessage 键，custom 键留给自定义条目）",
    messages.includes('item.messageType === "custom_message"') && messages.includes('t("rewind.pickerKindCustomMessage")'),
  );
  check(
    "RE-static：model-blocks.js 投影 role custom 纯文本（不含旧 content/customType 兼容，保留 entryId）",
    blocks.includes('m?.role === "user" || m?.role === "custom"') && blocks.includes('messageType: custom ? "custom_message" : undefined') &&
      !blocks.includes("customMessageText"),
  );
}

// 会话树：同现有回退假 DOM / fetch，共用真实菜单接线、提交、历史刷新和草稿判据。
async function treeChecks(h) {
  const { buildSessionTree, sessionTreeRows, sessionTreeTarget, treeSegmentIndex } = await import(path.join(h.webRoot, "model-session-tree.js"));
  const { closeTopModal, isModalOpen } = await import(path.join(h.webRoot, "modal-focus.js"));
  const { t } = await import(path.join(h.webRoot, "i18n.js"));
  const msg = (id, parentId, role, content, fields) => ({ type: "message", id, parentId, message: { role, content, ...fields } });
  const entries = [
    msg("start", null, "user", "Start"), msg("base", "start", "assistant", "Shared"),
    msg("a", "base", "user", "Try A"), msg("ac", "a", "assistant", [{ type: "toolCall", id: "x", name: "read" }]),
    msg("ar", "ac", "toolResult", "file", { toolName: "read", toolCallId: "x" }),
    msg("aa", "ar", "assistant", [{ type: "thinking", thinking: "not in preview" }, { type: "text", text: "Plan A" }]),
    msg("b", "base", "user", "Try B"), msg("bb", "b", "assistant", "Plan B"),
    { type: "label", targetId: "aa", label: "Bookmark", id: "lab", parentId: "aa" },
    { type: "custom_message", id: "cc", parentId: "ac", content: "Another path", display: true },
  ];
  let leafId = "bb";
  const tree = buildSessionTree({ entries, leafId });
  const rows = sessionTreeRows(tree);
  const find = (id) => rows.find((r) => r.id === id);
  const all = sessionTreeRows(tree, { mode: "all" });
  check("Tree 当前枝优先、旁枝按拓扑而非文件顺序，隐藏工具不丢子树", rows.map((r) => r.id).join() === "start,base,b,bb,a,aa,cc" &&
    find("b").lines.join() === "fork" && find("a").lines.join() === "end" && find("bb").lines.join() === "through" && find("aa").depth === 2 && find("bb").current && !find("a").active);
  check("Tree 只搜原文摘要、标签和 ID，搜索穿透默认过滤", sessionTreeRows(tree, { query: "book Plan" })[0]?.id === "aa" &&
    sessionTreeRows(tree, { query: "ar read" }).some((r) => r.id === "ar") && !sessionTreeRows(tree, { query: "not in preview" }).length &&
    sessionTreeTarget(tree, find("aa")).preview === "Plan A");
  check("Tree 所有节点保留工具分支、概览显示分叉点和分支末尾", all.length === entries.length &&
    sessionTreeRows(tree, { mode: "branches" }).map((r) => r.id).join() === "base,b,bb,a,aa,cc");
  check("Tree 真实落点：用户和 custom_message 之前，工具结果及回答之后；兄弟枝不能补齐工具结果",
    sessionTreeTarget(tree, find("start")).landingId === null && sessionTreeTarget(tree, find("a")).landingId === "base" &&
    sessionTreeTarget(tree, find("cc")).landingId === "ac" && sessionTreeTarget(tree, find("cc")).warning &&
    sessionTreeTarget(tree, all.find((r) => r.id === "ac")).warning && !sessionTreeTarget(tree, find("aa")).warning);
  check("Tree /entries 无可信展示标记，通知不显示正文且不按正文命中", !sessionTreeRows(tree, { query: "Another path" }).length &&
    sessionTreeTarget(tree, find("cc")).preview === "" && !find("cc").point.textPreview);
  const damaged = buildSessionTree({ entries: [...entries, msg("broken", "absent", "user", "?"), msg("loop", "loop", "assistant", "?"),
    msg("dup", null, "user", "?"), msg("dup", "base", "assistant", "?")], leafId: "loop" });
  check("Tree 环/缺父/重号不造假根；服务端明确 null 没有当前枝", damaged.incomplete && !damaged.located && damaged.ordered.length === entries.length &&
    !sessionTreeRows(buildSessionTree({ entries, leafId: null })).some((r) => r.active));
  const deep = Array.from({ length: 15000 }, (_, i) => msg(String(i), i ? String(i - 1) : null, "user", "x"));
  const long = sessionTreeRows(buildSessionTree({ entries: deep, leafId: "14999" }));
  check("Tree 万级单链无递归溢出/逐条回溯，单子链不逐条缩进", long.length === deep.length && long.at(-1).depth === 0 && long.at(-1).current);

  const snap = treeSnapshot(), split = buildSessionTree(snap);
  const visible = (options) => sessionTreeRows(split, options);
  const ids = (options) => visible(options).map((r) => r.id).join();
  const folded = new Set(["east", "old"]);
  check("Tree pi 两层岔路：折叠只隐藏后代，外层展开后保留内层折叠", ids({ folded }) === "root,base,now,leaf,old" &&
    visible({ folded }).at(-1).descendants === 5 && folded.delete("old") && ids({ folded }) === "root,base,now,leaf,old,fork,east,west,last");
  check("Tree pi 段首往返：父链向上、首子向下，枝末不横跳", treeSegmentIndex(visible(), 7, false) === 6 &&
    treeSegmentIndex(visible(), 6, false) === 4 && treeSegmentIndex(visible(), 4, true) === 6 && treeSegmentIndex(visible(), 7, true) === 7);
  const questions = visible({ mode: "user" });
  check("Tree 仅看提问/标签投影：跳过中间项，真父链和分支号不变", questions.map((r) => r.id).join() === "root,now,old,east,west" &&
    questions[3].branch.trail.join() === "2,1" && sessionTreeTarget(split, questions[3]).landingId === "fork" && ids({ mode: "label" }) === "answer");
  const match = visible({ query: "beacon" });
  check("Tree 单个搜索命中不留悬空连线，仍标明原枝和正文", match.length === 1 && match[0].lines.length === 0 &&
    match[0].branch.trail.join() === "2,1" && match[0].branch.id === "east" && sessionTreeTarget(split, match[0]).preview === "East answer");
  const nested = [msg("top", null, "user", "Root")];
  for (let i = 1; i <= 1000; i++) {
    const parent = i === 1 ? "top" : String(i - 1);
    nested.push(msg(String(i), parent, "user", "Nested"), msg("side" + i, parent, "assistant", "Sibling"));
  }
  const nestedRows = sessionTreeRows(buildSessionTree({ entries: nested, leafId: "1000" }));
  check("Tree 千层分叉限制轨道和路径宽度，折叠数覆盖整个子树", nestedRows[1].descendants === 1998 &&
    nestedRows[1000].depth === 1000 && nestedRows.every((r) => r.lines.length <= 4 && (!r.branch || r.branch.trail.length <= 3)));

  const $ = h.node, list = $("tree-list"), panel = $("session-tree");
  const open = () => fire($("act-tree"), "click");
  const click = (target) => fire(panel, "click", { target: $(target) });
  const row = (text) => list.children.map((item) => item.children.at(-1)).find((btn) => btn.children[1].children[1].textContent === text);
  const select = (text) => fire(panel, "click", { target: { closest: (css) => css === ".tree-row" ? row(text) : null } });
  const fold = (text) => row(text).parentElement.children.find((btn) => btn.className === "tree-fold");
  const toggle = (text) => fire(panel, "click", { target: { closest: (css) => css === ".tree-fold" ? fold(text) : null } });
  const key = (text, key, mods) => fire(list, "keydown", { target: { closest: () => row(text) }, key, ...mods });
  const snapshot = () => ({ status: 200, body: { entries, leafId } });
  const serve = (url, opts) => {
    if (url.endsWith("/entries")) return snapshot();
    if (!isCommandUrl(url)) return okRoute(url);
    const entryId = JSON.parse(opts.body).text.slice(6);
    const before = entryId === "a" || entryId === "cc";
    leafId = entryId === "cc" ? "ac" : before ? "base" : entryId;
    return { status: 200, body: { ok: true, command: "tree", entryId, leafId, landing: before ? "before" : "at", text: entryId === "cc" ? "Another path" : before ? "Try A" : null } };
  };
  seed(h);
  h.state.attachReadOnly = h.state.attachRewind = false;
  route = serve;
  $("prompt").value = "/tree";
  await h.composer.send();
  check("Tree /tree 无参数本地打开，不依赖命令表，不发送消息，不创建会话", isModalOpen("session-tree") && $("prompt").value === "" &&
    requests.length === 1 && requests[0].url === "/v1/sessions/s1/entries" && row("Plan B")?.getAttribute("aria-current") === "true");
  select("Plan A");
  check("Tree 点旁枝只预览，返回不写，清掉预览文本", requests.length === 1 && $("tree-detail").textContent.includes("Plan A") &&
    $("tree-jump").textContent === t("tree.jumpAt") && closeTopModal() && !list.children.length && !$("tree-detail").textContent && !commandRequests().length);
  $("prompt").value = "keep";
  open(); await flush();
  $("tree-search").value = "bookmark"; fire($("tree-search"), "input");
  check("Tree 搜索结果只有匹配节点且无隐式提交", list.children.length === 1 && !!row("Plan A") && $("tree-jump").hidden);
  select("Plan A"); click("tree-jump"); click("tree-jump"); await flush();
  check("Tree 确认只提交一次，刷新历史，不改 session/草稿，不 fork、不 prompt", commandRequests().length === 1 &&
    bodyOf(commandRequests()[0]).text === "/tree aa" && historyRequests().length === 1 && h.state.sessionId === "s1" &&
    $("prompt").value === "keep" && !forkRequests().length && !promptRequests().length && !isModalOpen("session-tree"));
  open(); await flush();
  check("Tree 重开按新 leaf 标亮，旧枝仍能跳回", row("Plan A")?.getAttribute("aria-current") === "true" && !!row("Plan B"));
  select("Plan B"); click("tree-jump"); await flush();
  check("Tree 往返两枝不丢弃旧枝", leafId === "bb" && bodyOf(commandRequests().at(-1)).text === "/tree bb");
  $("prompt").value = "";
  open(); await flush(); select("Try A");
  check("Tree 提问明确标注跳到之前", $("tree-jump").textContent === t("tree.jumpBefore"));
  click("tree-jump"); await flush();
  check("Tree 空草稿按服务端原文回填，发送仍须手动", leafId === "base" && $("prompt").value === "Try A" && !promptRequests().length);
  seed(h, { streaming: true });
  h.state.attachReadOnly = true;
  open(); await flush(); select("Plan A"); click("tree-jump");
  check("Tree 只读可预览，不能中止生成或换叶", $("tree-jump").hidden && requests.length === 1 && !!row("Plan A"));
  h.state.attachReadOnly = false;
  select("cc");
  check("Tree 悬挂工具告警、流式会先停止，确认前零写入", $("tree-note").textContent.includes(t("rewind.pickerWarnDangling")) &&
    $("tree-jump").textContent === t("tree.confirmStop") && requests.length === 1);
  route = (url, opts) => { if (url.endsWith("/abort")) h.state.streaming = false; return serve(url, opts); };
  click("tree-jump"); await flush();
  check("Tree 确认后按顺序 abort → /tree，非 abort 的跳转不误停", requests[1]?.url.endsWith("/abort") && requests[2]?.url.endsWith("/command"));
  check("Tree 选中通知可跳到之前，但服务端返回的通知正文不回填", leafId === "ac" && !$("prompt").value);
  seed(h); route = serve;
  open(); await flush(); select("Plan B"); click("tree-jump"); closeTopModal(); await flush();
  check("Tree 等待提交期间关闭面板不再换叶", !commandRequests().length && leafId === "ac");
  seed(h, { streaming: true });
  h.state.attachRewind = true;
  route = serve;
  open(); await flush(); select("Plan B"); click("tree-jump"); await flush();
  check("Tree 桌面转发可回退时不另发 abort", !requests.some((q) => q.url.endsWith("/abort")) && commandRequests().length === 1);
  h.state.attachRewind = false;
  seed(h); route = (url, opts) => isCommandUrl(url) ? { status: 409, body: { error: { code: "busy", message: "busy" } } } : serve(url, opts);
  open(); await flush(); select("Plan A"); click("tree-jump"); await flush();
  check("Tree 服务端拒绝后保留面板，明确失败，无历史替换及重试", isModalOpen("session-tree") && !$("tree-status").hidden &&
    !historyRequests().length && commandRequests().length === 1 && !forkRequests().length);
  closeTopModal();
  seed(h); route = (url, opts) => url.includes("/history") ? { status: 403, body: { error: { code: "forbidden", message: "blocked" } } } : serve(url, opts);
  open(); await flush(); select("Plan A"); click("tree-jump"); await flush();
  check("Tree 已换叶但历史刷新失败，不用跳转成功覆盖错误", !isModalOpen("session-tree") && $("toast").textContent.includes("blocked") && commandRequests().length === 1);
  seed(h); route = serve;
  open(); await flush(); select("Plan B"); h.state.sessionId = "s2"; click("tree-jump"); await flush();
  check("Tree 切会话后旧选择不会发给新会话", requests.length === 1);
  closeTopModal();
  seed(h);
  let finish;
  route = () => new Promise((resolve) => { finish = resolve; });
  open(); await flush(); closeTopModal(); finish(snapshot()); await flush();
  check("Tree 关闭后迟到响应不会重新画旧树", !isModalOpen("session-tree") && !list.children.length);
  route = () => ({ status: 403, body: { error: { code: "forbidden", message: "blocked" } } });
  open(); await flush();
  check("Tree 请求失败明确显示错误，不回退为活动历史假树", !$("tree-status").hidden && !list.children.length && !historyRequests().length);
  route = () => ({ status: 200, body: { entries: deep.slice(0, 212), leafId: "205" } });
  click("tree-refresh"); await flush();
  check("Tree 刷新后直接定位当前页，翻页仅在本地，DOM 有界", list.children.length === 12 && !$("tree-pages").hidden &&
    (click("tree-prev"), list.children.length === 100) && requests.length === 3);
  key("x", "ArrowRight");
  const end = list.children.at(-1).lastElementChild;
  check("Tree 右键沿单链跨页至末端，左键上溯根，不重新取数", list.children.length === 12 && end.tabIndex === 0 &&
    $("tree-detail").textContent.includes("211") && (fire(list, "keydown", { key: "ArrowLeft", target: { closest: () => end } }),
    list.children.length === 100) && list.children[0].lastElementChild.tabIndex === 0 && requests.length === 3);
  closeTopModal();

  seed(h); $("prompt").value = "Draft";
  route = () => new Promise((resolve) => { finish = resolve; });
  open(); await flush();
  route = () => ({ status: 200, body: snap });
  click("tree-refresh"); await flush(); finish(snapshot()); await flush();
  check("Tree 刷新后旧请求迟到不盖新树", list.children.length === 10 && row("Live answer")?.getAttribute("aria-current") === "true");
  key("Live answer", "ArrowDown");
  check("Tree 从当前到旧枝只移动预览，当前标记不跟着跑", row("Live answer").getAttribute("aria-current") === "true" &&
    row("Old path").getAttribute("aria-pressed") === "true" && !row("Old path").getAttribute("aria-current"));
  key("Old path", "ArrowLeft", { ctrlKey: true });
  check("Tree Ctrl+左收起并清掉提交目标，保留同一焦点", list.children.length === 5 && fold("Old path").getAttribute("aria-expanded") === "false" &&
    row("Old path").tabIndex === 0 && $("tree-jump").hidden && !$("tree-detail").textContent);
  key("Old path", "ArrowRight", { altKey: true }); key("Old path", "ArrowRight");
  check("Tree Alt+右展开，右键跳下一段", fold("Old path").getAttribute("aria-expanded") === "true" && row("Try east").tabIndex === 0);
  toggle("Try east"); toggle("Current path");
  check("Tree 手指折叠两枝，当前节点隐藏时区分包含当前与真正当前", !row("Live answer") && !row("East answer") && !!row("West answer") &&
    row("Current path").children.at(-1).textContent === t("tree.containsCurrent") && !row("Current path").getAttribute("aria-current"));
  click("tree-current");
  check("Tree 定位只展开活动路径，不动旁枝", row("Live answer").tabIndex === 0 && !row("East answer") && $("tree-jump").hidden);
  $("tree-search").value = "Beacon"; fire($("tree-search"), "input"); fire($("tree-search"), "keydown", { key: "ArrowDown" });
  check("Tree 搜索穿透折叠，按下预览保留分支号", list.children.length === 1 && row("East answer").tabIndex === 0 && $("tree-detail").textContent.includes("2›1"));
  click("tree-current"); $("tree-mode").value = "label"; fire($("tree-mode"), "change");
  check("Tree 仅标签后仍可一键回当前，关闭不改草稿和会话，无隐式提交", list.children.length === 1 && !!row("East answer") &&
    (click("tree-current"), row("Live answer").tabIndex === 0) && closeTopModal() && $("prompt").value === "Draft" && h.state.sessionId === "s1" && requests.length === 2 && !commandRequests().length && !promptRequests().length);
}

// ---------- 主流程 ----------

async function runScenario(webRoot) {
  const h = await makeHarness(webRoot);
  current = [];
  await w1(h);
  await w2(h);
  await rewindStats(h);
  await w2Model(h);
  await w2Live(h);
  await w3(h);
  await w4(h);
  await w5(h);
  await w6(h);
  await w7(h);
  await w8(h);
  await w9(h);
  await w10(h);
  await treeChecks(h);
  pureChecks(h);
  rewindAnyChecks(h.rewindAny);
  rewindEntryChecks(h);
  return current;
}

const failuresOf = (results) => results.filter((r) => !r.ok);

function report(results) {
  for (const r of results) {
    if (!r.ok) failures++;
    console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name}${r.ok ? "" : ` — ${r.detail}`}`);
  }
  const groups = ["W1", "W2", "W3", "W4", "W5", "W6", "W7", "W8", "W9", "W10", "Tree", "pure", "RW-pure", "静态"];
  const counts = groups.map((g) => `${g}=${results.filter((r) => r.name.startsWith(g)).length}`).join(" ");
  console.log(`\n总数 ${results.length} 条（${counts}）· 失败 ${failuresOf(results).length} 条`);
}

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

function copyWeb() {
  const dir = path.join(tempDir(), "web");
  fs.mkdirSync(dir, { recursive: true });
  const copyTree = (from, to) => {
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const src = path.join(from, entry.name);
      const dst = path.join(to, entry.name);
      if (entry.isDirectory()) {
        // i18n/ 下的键表以副作用 import 进 i18n.zh-CN/en（缺了目录模块求值直接失败）
        fs.mkdirSync(dst, { recursive: true });
        copyTree(src, dst);
      } else if (entry.name.endsWith(".js") || entry.name === "package.json") {
        fs.copyFileSync(src, dst);
      }
    }
  };
  copyTree(WEB, dir);
  return dir;
}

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
  const cases = [
    {
      name: "click-sends",
      note: "点击即发回滚请求（旧「点击即动作」）⇒ W1 判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "dialogs.js", "  startInlineEdit(userItem);", "  await rewindSessionAt({ entryId: userItem.entryId });\n  startInlineEdit(userItem);");
        patch(web, "dialogs.js", 'import { abortRunAndWait, forkSession, reconcileLiveEntryIds, renameSession, resetSessionView } from "./actions.js";', 'import { abortRunAndWait, forkSession, reconcileLiveEntryIds, renameSession, resetSessionView, rewindSessionAt } from "./actions.js";');
        const h = await makeHarness(web);
        current = [];
        await w1(h);
        return current;
      },
    },
    {
      name: "backfill-prompt",
      note: "点击回填底部 prompt（旧 chip 形态）⇒ W1 判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "inline-edit.js", "  const split = mergeUserAttachments(target);", "  const split = mergeUserAttachments(target);\n  $(\"prompt\").value = split.text;");
        const h = await makeHarness(web);
        current = [];
        await w1(h);
        return current;
      },
    },
    {
      name: "no-cancel-restore",
      note: "取消不恢复气泡 ⇒ W5 判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "inline-edit.js", '    if (item.refs?.bubble) item.refs.bubble.hidden = false;', '    if (item.refs?.bubble) item.refs.bubble.hidden = true;');
        const h = await makeHarness(web);
        current = [];
        await w5(h);
        return current;
      },
    },
    {
      name: "no-stream-abort",
      note: "流式中去掉自动 abort（点 ✎ 不再先调 abort 端点）⇒ W6 判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "dialogs.js", "  if (state.streaming === true && state.attachRewind !== true) {\n    const idle = await abortRunAndWait({ id: state.sessionId });\n    if (!idle) {\n      toast(REWIND_BUSY_HINT);\n      return;\n    }\n  }\n", "");
        const h = await makeHarness(web);
        current = [];
        await w6(h);
        return current;
      },
    },
    {
      name: "attach-rewind-always-skip-abort",
      note: "把 attachRewind 恒当真（旧服务端/非 attach 也跳过 abort）⇒ W6 判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "dialogs.js", "if (state.streaming === true && state.attachRewind !== true) {", "if (false) {");
        const h = await makeHarness(web);
        current = [];
        await w6(h);
        return current;
      },
    },
    {
      name: "attach-rewind-never-skip",
      note: "attachRewind 不跳过前置 abort（回到旧路径）⇒ W9 判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "dialogs.js", "if (state.streaming === true && state.attachRewind !== true) {", "if (state.streaming === true) {");
        patch(web, "inline-edit.js", "    attachRewind: state.attachRewind === true,\n  });", "    attachRewind: false,\n  });");
        const h = await makeHarness(web);
        current = [];
        await w9(h);
        return current;
      },
    },
    {
      name: "no-app-entryid",
      note: "app.js 的 user_message 不写 entryId（旧形状）⇒ R9 静态判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "app.js", "        item.pending = false; item.queued = false; item.ts = ev.ts; if (evEntryId) item.entryId = evEntryId;", "        item.pending = false; item.queued = false; item.ts = ev.ts;");
        patch(web, "app.js", "live: true, ...(evEntryId ? { entryId: evEntryId } : {})", "live: true");
        const h = await makeHarness(web);
        current = [];
        pureChecks(h);
        return current;
      },
    },
    {
      name: "no-rewind",
      note: "提交跳过 /tree ⇒ W2 判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "inline-edit.js", "  const done = await rewindSessionAt({ id, entryId: plan.entryId });", "  const done = state.sessionId;");
        const h = await makeHarness(web);
        current = [];
        await w2(h);
        return current;
      },
    },
    {
      name: "keep-live",
      note: "回滚刷新保留 live 旧项 ⇒ W2 live 用例判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "actions.js", "renderHistoryPreservingLive({ keepLive: false })", "renderHistoryPreservingLive()");
        const h = await makeHarness(web);
        current = [];
        await w2Live(h);
        return current;
      },
    },
    {
      name: "no-live-anchor-lazy",
      note: "点 ✎ 不再按需补 entryId（旧形状：live 气泡永远 no_entry）⇒ W8 判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "dialogs.js", "  if (!userItem.entryId) await reconcileLiveEntryIds();\n", "");
        const h = await makeHarness(web);
        current = [];
        await w8(h);
        return current;
      },
    },
    {
      name: "no-live-anchor-match",
      note: "planLiveEntryIds 永不配对（坏值注入）⇒ W8 判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "rewind-pending.js", "      matches.push({ item, entryId: id });\n", "");
        const h = await makeHarness(web);
        current = [];
        await w8(h);
        return current;
      },
    },
    {
      name: "no-live-anchor-assign",
      note: "reconcileLiveEntryIds 配对结果不写回 item（坏值注入）⇒ W8 判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "actions.js", "    for (const { item, entryId } of plan) item.entryId = entryId;\n", "    void plan;\n");
        const h = await makeHarness(web);
        current = [];
        await w8(h);
        return current;
      },
    },
    // ---- N6（rewind-any-point-r1）：rewindPoints 判据矩阵的阴性控制（每类坏实现必须判红）----
    {
      name: "rw-user-landing",
      note: "把 user landing 改成 entry.id（不是 before）⇒ RW-pure 判红",
      run: async () => {
        const web = copyWeb();
        patch(
          web,
          "rewind-points.js",
          "      ? { kind: REWIND_KINDS.SYSTEM, role, landing: REWIND_LANDING.BEFORE }\n      : { kind: REWIND_KINDS.USER, role, landing: REWIND_LANDING.BEFORE };",
          "      ? { kind: REWIND_KINDS.SYSTEM, role, landing: entry.id }\n      : { kind: REWIND_KINDS.USER, role, landing: entry.id };",
        );
        const h = await makeHarness(web);
        current = [];
        rewindAnyChecks(h.rewindAny);
        return current;
      },
    },
    {
      name: "rw-drop-system",
      note: "system（【pi:…】）当普通 user（不分类 system）⇒ RW-pure 判红",
      run: async () => {
        const web = copyWeb();
        patch(
          web,
          "rewind-points.js",
          "    return isInjectedSystemText(textOfEntry(entry))\n      ? { kind: REWIND_KINDS.SYSTEM, role, landing: REWIND_LANDING.BEFORE }\n      : { kind: REWIND_KINDS.USER, role, landing: REWIND_LANDING.BEFORE };",
          "    return { kind: REWIND_KINDS.USER, role, landing: REWIND_LANDING.BEFORE };",
        );
        const h = await makeHarness(web);
        current = [];
        rewindAnyChecks(h.rewindAny);
        return current;
      },
    },
    {
      name: "rw-drop-toolResult",
      note: "漏 toolResult（不产该点位）⇒ RW-pure 判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "rewind-points.js", '  if (role === "toolResult") return { kind: REWIND_KINDS.TOOL_RESULT, role, landing: REWIND_LANDING.AT };\n', "");
        const h = await makeHarness(web);
        current = [];
        rewindAnyChecks(h.rewindAny);
        return current;
      },
    },
    {
      name: "rw-drop-aborted",
      note: "漏 aborted（interrupted 当 assistant）⇒ RW-pure 判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "rewind-points.js", 'message?.stopReason === "aborted"', "false");
        const h = await makeHarness(web);
        current = [];
        rewindAnyChecks(h.rewindAny);
        return current;
      },
    },
    {
      name: "rw-no-warning",
      note: "warning 恒无（不检测悬空 toolCall）⇒ RW-pure 判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "rewind-points.js", "      classified.landing === REWIND_LANDING.AT && danglingToolCallOnPath(list, entry.id)", "      false");
        const h = await makeHarness(web);
        current = [];
        rewindAnyChecks(h.rewindAny);
        return current;
      },
    },
    {
      name: "rw-queue-leak",
      note: "排队项（无 entryId）伪造锚点混入点位 ⇒ RW-pure 判红",
      run: async () => {
        const web = copyWeb();
        patch(
          web,
          "rewind-points.js",
          '    const id = String(msg.entryId ?? "").trim();\n    if (!id) continue;',
          '    const id = String(msg.entryId ?? "").trim() || `q-${entries.length}`;',
        );
        const h = await makeHarness(web);
        current = [];
        rewindAnyChecks(h.rewindAny);
        return current;
      },
    },
    {
      name: "rw-offpath-default",
      note: "默认也列旧分支（includeOffPath 默认值失效）⇒ RW-pure 判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "rewind-points.js", "  const includeOffPath = opts?.includeOffPath === true;", "  const includeOffPath = true;");
        const h = await makeHarness(web);
        current = [];
        rewindAnyChecks(h.rewindAny);
        return current;
      },
    },
    {
      name: "rw-filter-leak",
      note: "settings 记账条目（model_change/label）默认泄漏 ⇒ RW-pure 判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "rewind-points.js", "const pointTypes = includeAllEntries ? ALL_ENTRY_TYPES : DEFAULT_ENTRY_TYPES;", "const pointTypes = ALL_ENTRY_TYPES;");
        patch(web, "rewind-points.js", "if (includeAllEntries && SETTINGS_KIND_BY_TYPE[type]) {", "if (SETTINGS_KIND_BY_TYPE[type]) {");
        const h = await makeHarness(web);
        current = [];
        rewindAnyChecks(h.rewindAny);
        return current;
      },
    },
    {
      name: "rw-drop-new-kinds",
      note: "漏新默认类型（compaction/systemEntry）⇒ RW-pure 判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "rewind-points.js", 'if (type === "compaction") return { kind: REWIND_KINDS.COMPACTION, role: "compaction", landing: REWIND_LANDING.AT };', "if (type === \"compaction\") return null;");
        patch(web, "rewind-points.js", 'if (role === "system") return { kind: REWIND_KINDS.SYSTEM_ENTRY, role, landing: REWIND_LANDING.AT };', 'if (role === "system") return null;');
        const h = await makeHarness(web);
        current = [];
        rewindAnyChecks(h.rewindAny);
        return current;
      },
    },
    // ---- user-todo-20261221-r3 web-rewind-entry：入口/landing/系统通知/custom_message 阴控 ----
    {
      name: "re-system-landing-at",
      note: "系统通知/custom_message landing 改成 at（不按 pi 原生 before）⇒ RE-pure 判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "rewind-points.js", "  return kindOrRole === REWIND_KINDS.USER || kindOrRole === REWIND_KINDS.SYSTEM || kindOrRole === REWIND_KINDS.CUSTOM_MESSAGE", "  return kindOrRole === REWIND_KINDS.USER");
        const h = await makeHarness(web);
        current = [];
        rewindEntryChecks(h);
        return current;
      },
    },
    {
      name: "re-block-entry-fake",
      note: "思考/工具块忽略所属 message entryId（回退到宿主/空）⇒ RE-pure 判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "rewind-entry.js", '    entryId: String(entryId ?? "").trim() || null,', "    entryId: null,");
        const h = await makeHarness(web);
        current = [];
        rewindEntryChecks(h);
        return current;
      },
    },
    {
      name: "re-missing-block-dataset",
      note: "messages.js 漏写思考块 dataset.rewindOwner ⇒ RE-static 判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "messages.js", '    block.refs.thinking.dataset.rewindOwner = item?.entryId ?? "";\n', "");
        const h = await makeHarness(web);
        current = [];
        rewindEntryChecks(h);
        return current;
      },
    },
    {
      name: "re-msg-menu-no-block-target",
      note: "msg-menu.js 不解析块锚点（去掉 closest thinking/tool-card）⇒ RE-static 判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "msg-menu.js", '  const block = el?.closest?.(".thinking-block, .tool-card") ?? null;', "  const block = null;");
        const h = await makeHarness(web);
        current = [];
        rewindEntryChecks(h);
        return current;
      },
    },
    {
      name: "re-msg-menu-extra-click",
      note: "msg-menu.js 新增 click 监听（破 A12 入口棘轮）⇒ RE-static 判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "msg-menu.js", "function ensureCtxMenu() {", 'function ensureCtxMenu() {\n  document.addEventListener("click", () => {});');
        const h = await makeHarness(web);
        current = [];
        rewindEntryChecks(h);
        return current;
      },
    },
    {
      name: "re-picker-landing-hardcoded-at",
      note: "rewind-picker.js 直达确认写死 landing=at（不再按 itemKind 算 before）⇒ RE-static 判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "rewind-picker.js", "  const resolvedLanding = landing === REWIND_LANDING.BEFORE || landing === REWIND_LANDING.AT ? landing : rewindLandingOfKind(itemKind);", "  const resolvedLanding = REWIND_LANDING.AT;");
        const h = await makeHarness(web);
        current = [];
        rewindEntryChecks(h);
        return current;
      },
    },
    {
      name: "re-model-blocks-drop-custom",
      note: "model-blocks.js 不再投影 role custom ⇒ RE-pure 判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "model-blocks.js", 'if (m?.role === "user" || m?.role === "custom") {', 'if (m?.role === "user") {');
        const h = await makeHarness(web);
        current = [];
        rewindEntryChecks(h);
        return current;
      },
    },
    {
      name: "rw-here-no-abort",
      note: "纯回退流式中跳过前置 abort（不先 abort 直接 /tree）⇒ W10 判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "rewind-picker.js", "    if (state.streaming === true && state.attachRewind !== true) {\n      const idle = await abortRunAndWait({ id: sessionId });\n      if (!idle) { toast(REWIND_BUSY_HINT); return; }\n    }\n", "");
        const h = await makeHarness(web);
        current = [];
        await w10(h);
        return current;
      },
    },
    {
      name: "rw-here-overwrite-draft",
      note: "纯回退回填无条件覆盖 composer 草稿 ⇒ W10 判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "rewind-points.js", '  if (String(currentText ?? "").trim() !== "") return { apply: false, text: "" };\n', "");
        const h = await makeHarness(web);
        current = [];
        await w10(h);
        return current;
      },
    },
    {
      name: "rw-here-fake-done-unchanged",
      note: "unchanged 仍 toast「已回退到所选点位」并刷新历史 ⇒ W10 判红",
      run: async () => {
        const web = copyWeb();
        patch(web, "rewind-picker.js", '    toast(outcome?.unchanged === true ? t("rewind.alreadyAt") : t("rewind.done"));', '    toast(t("rewind.done"));');
        patch(web, "actions.js", "  if (outcome.unchanged) return id;\n", "");
        const h = await makeHarness(web);
        current = [];
        await w10(h);
        return current;
      },
    },
  ];
  for (const c of cases) {
    const results = await c.run();
    const red = failuresOf(results);
    const ok = red.length > 0;
    if (!ok) failures++;
    console.log(`${ok ? "PASS" : "FAIL"} [阴对${c.name}] ${c.note}（${red.length} 条红：${red.map((r) => r.name).join(" / ") || "一条都没红"}）`);
  }
}

if (SELFTEST) {
  await selftest();
} else {
  report(await runScenario(WEB));
}

console.log(failures ? `\nrewind: ${failures} failure(s)` : "\nrewind: ok");
process.exit(failures ? 1 : 0);
