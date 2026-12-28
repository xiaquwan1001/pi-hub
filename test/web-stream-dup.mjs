#!/usr/bin/env node
// Web「同一汇报轮次正文重续/重复两遍」回归（audit-20261223 P1-2 / Lane W）。
//
// 复现口径：用**真实服务端投影**（`readHistory` 生成历史 + `normalizeEvent` 把录制的 pi RPC 记录变成线上帧），
// 喂给**真实 web 模块**（`stream.js` 控制器 / `net.js#consumeReplayFrames` / `app.js#handleEvent` /
// `messages.js` / `history-paging.js` / `model-blocks.js`），断言同一汇报轮次只出现一份正文。
//
// 覆盖场景：
//   A 首连历史已在 + 回放帧（同消息）+ 后续 live delta；历史块在非 0 下标（thinking 后 text:1）
//   B 断线重连 since>0 回放（重复 seq 丢弃、同消息续接）；首连回放段中途断线后重连仍走回放缓冲
//   C 同轮多 text 块（history/replay/legacy 缺 blockIndex/live 双写）不重复、不串块
//   D 重复文本 / 前缀后缀重叠（mergeStreamText + planReplayText 幂等）
//   E assistant_message 定稿与 text_delta/text_end 双写；重复 assistant_message / 键失配重复回放不重复建条
//   F 历史重拉（gap 重连 `renderHistoryPreservingLive`）与 live 项幂等：历史已落盘的汇报不再被 live 副本画第二遍
//   G 切会话后旧分页 / 跳最早的回包不会拼入新历史、污染缓存或释放新请求的锁
//
// 阴性控制（`--selftest`）：把 pi-hub-web 复制到临时目录改出 7 类坏实现后重跑同一套断言，必须判红：
//   ① model-blocks 退回 `Number(null)===0`（缺 blockIndex 当第 0 块）→ C 红
//   ② history-paging 去掉 live 去重（历史项与 live 项直接拼接）→ F 红
//   ③ messages#syncFinalText 去掉多块守卫（定稿聚合串写回末块）→ C 红
//   ④ stream.js 重连 awaitLive 退回 `cursor === 0` → B 红
//   ⑤ net.js consumeReplayFrames 去掉键失配的文本/签名去重 → E 红
//   ⑥ model-blocks#mergeStreamText 退回「重放直接覆盖历史」→ D 红
//   ⑦ 历史分页不区分同一会话重开前后的请求 → G 红
//
// 用法：node test/web-stream-dup.mjs [--selftest]
// 退出码：0=全过 / 1=有 FAIL。不联网、不启服务（DOM/存储/fetch/EventSource 全打桩）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { normalizeEvent } from "../src/pi-session.mjs";
import { readHistory } from "../src/sessions-index.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..", "packages", "web");
const SELFTEST = process.argv.includes("--selftest");

// ---------- 最小 DOM / 存储 / 网络打桩（口径同 test/web-attachments-cross.mjs / web-rewind.mjs） ----------

function createEl(id = "", tag = "DIV") {
  const el = {
    id,
    tagName: String(tag).toUpperCase(),
    style: { cssText: "", height: "", display: "", width: "", setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; } },
    dataset: {},
    attrs: {},
    listeners: {},
    children: [],
    parentElement: null,
    className: "",
    title: "",
    value: "",
    hidden: false,
    disabled: false,
    checked: false,
    rows: 1,
    files: [],
    scrollTop: 0,
    scrollHeight: 100,
    clientHeight: 100,
    classList: {
      add(...names) {
        const set = new Set(el.className.split(/\s+/).filter(Boolean));
        for (const n of names) set.add(n);
        el.className = [...set].join(" ");
      },
      remove(...names) {
        const set = new Set(el.className.split(/\s+/).filter(Boolean));
        for (const n of names) set.delete(n);
        el.className = [...set].join(" ");
      },
      toggle(name, force) {
        const on = force === undefined ? !el.classList.contains(name) : Boolean(force);
        if (on) el.classList.add(name);
        else el.classList.remove(name);
        return on;
      },
      contains: (name) => el.className.split(/\s+/).includes(name),
    },
    append(...kids) {
      for (const kid of kids) {
        if (!kid) continue;
        if (kid.isFragment) {
          for (const k2 of kid.children.splice(0)) {
            if (k2.parentElement) k2.remove();
            k2.parentElement = el;
            el.children.push(k2);
          }
          continue;
        }
        if (kid.parentElement) kid.remove();
        kid.parentElement = el;
        el.children.push(kid);
      }
    },
    appendChild(kid) {
      el.append(kid);
      return kid;
    },
    prepend(kid) {
      const first = el.children[0] ?? null;
      el.insertBefore(kid, first);
    },
    insertBefore(kid, ref) {
      if (!kid) return kid;
      if (kid.isFragment) {
        for (const k2 of [...kid.children]) el.insertBefore(k2, ref);
        return kid;
      }
      if (kid.parentElement) kid.remove();
      kid.parentElement = el;
      const at = ref ? el.children.indexOf(ref) : -1;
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
    setPointerCapture() {},
    releasePointerCapture() {},
    hasPointerCapture: () => false,
    click() {
      for (const fn of el.listeners.click ?? []) fn({ preventDefault() {}, stopPropagation() {}, target: el, currentTarget: el });
    },
    scrollIntoView() {},
    get nextElementSibling() { return null; },
    get nextSibling() {
      const p = el.parentElement;
      if (!p) return null;
      const at = p.children.indexOf(el);
      return at >= 0 ? p.children[at + 1] ?? null : null;
    },
    get firstChild() { return el.children[0] ?? null; },
    set textContent(value) {
      el._text = String(value ?? "");
      for (const child of el.children) child.parentElement = null;
      el.children.length = 0;
    },
    get textContent() {
      return (el._text ?? "") + el.children.map((c) => c.textContent ?? "").join("");
    },
    set innerHTML(value) {
      el._html = String(value ?? "");
      if (!el._html) {
        for (const child of el.children) child.parentElement = null;
        el.children.length = 0;
      }
    },
    get innerHTML() { return el._html ?? ""; },
  };
  return el;
}

let nodes = new Map();
const node = (id) => {
  if (!nodes.has(id)) nodes.set(id, createEl(id));
  return nodes.get(id);
};
const memory = new Map();
const storage = {
  getItem: (key) => (memory.has(key) ? memory.get(key) : null),
  setItem: (key, value) => memory.set(key, String(value)),
  removeItem: (key) => memory.delete(key),
  clear: () => memory.clear(),
};

let requests = [];
let route = () => ({ status: 200, body: {} });
function responseOf(status, bodyText) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => bodyText,
    json: async () => (bodyText ? JSON.parse(bodyText) : null),
    blob: async () => new Blob([bodyText]),
  };
}

globalThis.localStorage = storage;
globalThis.sessionStorage = storage;
globalThis.document = {
  getElementById: (id) => node(id),
  createElement: (tag) => createEl("", tag),
  createTextNode: () => createEl(""),
  createDocumentFragment: () => {
    const frag = createEl("#fragment", "#FRAGMENT");
    frag.isFragment = true;
    return frag;
  },
  addEventListener() {},
  removeEventListener() {},
  body: createEl("body", "BODY"),
  visibilityState: "visible",
  querySelector: () => null,
  querySelectorAll: () => [],
  documentElement: createEl("html", "HTML"),
};
globalThis.window = {
  matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
  innerHeight: 900,
  innerWidth: 1400,
  addEventListener() {},
  removeEventListener() {},
  confirm: () => true,
  localStorage: storage,
};
globalThis.location = { href: "http://127.0.0.1/", origin: "http://127.0.0.1", hash: "", pathname: "/", search: "" };
globalThis.history = { replaceState() {}, pushState() {} };
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.dispatchEvent = () => true;
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
Object.defineProperty(globalThis, "navigator", {
  value: { clipboard: { writeText: async () => {} }, canShare: () => false, languages: ["zh-CN"] },
  configurable: true,
});
globalThis.fetch = async (urlPath, opts = {}) => {
  const url = String(urlPath);
  requests.push({ url, method: opts.method ?? "GET", body: typeof opts.body === "string" ? opts.body : null });
  const { status = 200, body = {}, headers = new Map() } = await route(url, opts);
  const text = typeof body === "string" ? body : JSON.stringify(body ?? null);
  const res = responseOf(status, text);
  if (headers instanceof Map) {
    const orig = res.headers.get;
    res.headers = { get: (name) => headers.get(String(name).toLowerCase()) ?? orig(name) };
  }
  return res;
};

/** 假 EventSource（net.connectStream / 直接 createStream 注入用）。 */
class FakeEventSource {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.closed = false;
    this.onopen = null;
    this.onerror = null;
    this.onmessage = null;
    FakeEventSource.instances.push(this);
  }
  close() { this.closed = true; }
  open() { this.onopen?.({}); }
  fail() { this.onerror?.({ type: "error" }); }
  push(payload, id = "") {
    this.onmessage?.({ data: JSON.stringify(payload), lastEventId: id === "" ? "" : String(id) });
  }
}
globalThis.EventSource = FakeEventSource;

/** 可控时钟（同 test/web-stream.mjs）。 */
function createClock() {
  let now = 0;
  let nextId = 1;
  const timers = [];
  const scheduled = [];
  const setTimeoutImpl = (fn, ms) => {
    const id = nextId++;
    timers.push({ id, at: now + ms, ms, fn });
    scheduled.push(ms);
    return id;
  };
  const clearTimeoutImpl = (id) => {
    const i = timers.findIndex((t) => t.id === id);
    if (i >= 0) timers.splice(i, 1);
  };
  const advance = (ms) => {
    const target = now + ms;
    for (;;) {
      const due = timers.filter((t) => t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      timers.splice(timers.indexOf(due), 1);
      now = due.at;
      due.fn();
    }
    now = target;
  };
  return { now: () => now, setTimeoutImpl, clearTimeoutImpl, advance };
}

// ---------- 录制事件流夹具（真实 pi RPC 记录 → hub 线上帧 / 真实 history 投影） ----------

const TS = 1_700_000_000_000;
const iso = (offsetSec = 0) => new Date(TS + offsetSec * 1000).toISOString();

/**
 * 录制的 pi RPC 事件 → hub 线上帧（逐字走 `pi-session.mjs#normalizeEvent`，与生产同一口径）。
 * @param {Array<any>} records pi RPC 记录
 * @param {{seq?: number, turnIndex?: number, messageIndex?: number}} [start]
 */
function recordFrames(records, start = {}) {
  let seq = start.seq ?? 0;
  let turnIndex = start.turnIndex ?? 0;
  let messageIndex = start.messageIndex ?? 0;
  const frames = [];
  for (const rec of records) {
    const out = normalizeEvent(rec, { turnIndex, messageIndex, now: TS, toolBlocks: new Map() });
    if (out.turnIndex != null) turnIndex = out.turnIndex;
    if (out.messageIndex != null) messageIndex = out.messageIndex;
    if (out.emit) frames.push({ seq: ++seq, ...out.emit });
  }
  return { frames, seq, turnIndex, messageIndex };
}

/** 录制的 pi RPC 记录 → 一份临时 jsonl → 服务端 `readHistory` 真实历史投影（含 turnIndex/messageIndex/blocks/entryId）。 */
const tmpRoots = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}
function cleanupTemp() {
  for (const dir of tmpRoots) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}
process.on("exit", cleanupTemp);

function historyFromRecords(records, { tag = "h" } = {}) {
  const dir = tempDir("pi-hub-web-stream-dup-");
  const file = path.join(dir, `${tag}-${Date.now()}-${Math.random().toString(16).slice(2)}.jsonl`);
  const lines = [{ type: "session", id: `sess-${tag}`, cwd: "/tmp/sess", timestamp: iso(0) }];
  let n = 0;
  for (const rec of records) {
    if (rec.type === "message_start" || rec.type === "message_update") continue;
    const message = rec.message;
    if (!message) continue;
    n += 1;
    lines.push({
      type: "message",
      id: `${tag}-m${n}`,
      timestamp: iso(n),
      message: {
        ...message,
        timestamp: message.timestamp ?? TS + n * 1000,
        stopReason: message.role === "assistant" ? message.stopReason ?? "stop" : undefined,
        model: message.role === "assistant" ? message.model ?? "ustc-dsf" : undefined,
      },
    });
  }
  fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  return readHistory(file);
}

/** 录制一轮：一条用户提问 + 一条带 thinking + 正文的 assistant 汇报。 */
function recordedReport({ userText = "把本周的进展汇报一下", thinking = "先梳理三条进展。", text = "最终汇报正文：三项全部完成。", segmentTitle = "turn1" } = {}) {
  const userMsg = { role: "user", content: [{ type: "text", text: userText }], timestamp: TS + 1000 };
  const assistantMsg = {
    role: "assistant",
    content: [
      { type: "thinking", thinking },
      { type: "text", text },
    ],
    stopReason: "stop",
    model: "ustc-dsf",
    timestamp: TS + 2000,
  };
  const deltas = [];
  // 正文按块增量流式（每 4 字一帧）——录制真实 text_delta 形状
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i += 4) {
    deltas.push({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: chars.slice(i, i + 4).join("") },
    });
  }
  const records = [
    { type: "message_start", message: { role: "user" } },
    { type: "message_end", message: userMsg },
    { type: "message_start", message: assistantMsg },
    { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: thinking } },
    { type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: thinking } },
    ...deltas,
    { type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 1, content: text } },
    { type: "message_end", message: assistantMsg },
  ];
  return { records, userMsg, assistantMsg, tag: segmentTitle };
}

/** 录制的多 text 块一轮（[thinking, text, toolCall, text] → 同轮两个正文块）。 */
function recordedMultiTextReport() {
  const userMsg = { role: "user", content: [{ type: "text", text: "分两段汇报" }], timestamp: TS + 1000 };
  const assistantMsg = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "先想" },
      { type: "text", text: "第一段汇报" },
      { type: "toolCall", id: "t1", name: "bash", arguments: { command: "echo ok" } },
      { type: "text", text: "第二段汇报" },
    ],
    stopReason: "toolUse",
    model: "ustc-dsf",
    timestamp: TS + 2000,
  };
  const records = [
    { type: "message_start", message: { role: "user" } },
    { type: "message_end", message: userMsg },
    { type: "message_start", message: assistantMsg },
    { type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex: 2, toolCall: { id: "t1", name: "bash", arguments: { command: "echo ok" } } } },
    { type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: "先想" } },
    { type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 1, content: "第一段汇报" } },
    { type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 3, content: "第二段汇报" } },
    { type: "message_end", message: assistantMsg },
  ];
  const toolResult = { role: "toolResult", toolCallId: "t1", toolName: "bash", content: [{ type: "text", text: "ok" }], timestamp: TS + 3000 };
  return { userMsg, assistantMsg, toolResult, records };
}

// ---------- 真实模块加载（每次指向一个 web 根；selftest 的坏样本用临时副本） ----------

async function loadWeb(webRoot) {
  nodes = new Map();
  memory.clear();
  requests = [];
  route = () => ({ status: 200, body: {} });
  FakeEventSource.instances.length = 0;
  const modUrl = (rel) => pathToFileURL(path.join(webRoot, rel)).href;
  const stateMod = await import(modUrl("state.js"));
  const mb = await import(modUrl("model-blocks.js"));
  const messages = await import(modUrl("messages.js"));
  const net = await import(modUrl("net.js"));
  const timeline = await import(modUrl("timeline.js"));
  const stream = await import(modUrl("stream.js"));
  const app = await import(modUrl("app.js"));
  // app.js 顶层 linkModules() 同步装配；boot() 走 web-session 未登录分支（showLogin）
  await new Promise((r) => setTimeout(r, 10));
  return { webRoot, state: stateMod.state, mb, messages, net, timeline, stream, app };
}

/** 重置当前 web 会话状态（同一模块实例跑多个场景）。 */
function resetSession(w) {
  const s = w.state;
  s.sessionId = "dup-session";
  s.marks = [];
  s.processFolded = {};
  s.byKey.clear();
  s.cardByCallId.clear();
  s.items = [];
  s.historyRaw = [];
  s.historyTotal = 0;
  s.replayFloorMs = 0;
  s.streaming = false;
  s.activeAssistant = s.usageDetail = null;
  s.stats = null;
  const box = node("messages");
  box.textContent = "";
}

function seedHistory(w, raw) {
  w.state.historyRaw = raw;
  w.state.historyTotal = raw.length;
  w.state.items = w.mb.historyToItems(raw);
  w.messages.renderMessages({ keepScroll: false });
  return w.state.items;
}

/** 渲染树里某条 assistant 消息的正文气泡数 / 正文文本（真实 DOM 桩）。 */
function walk(root, pred, out = []) {
  if (!root) return out;
  if (pred(root)) out.push(root);
  for (const child of root.children ?? []) walk(child, pred, out);
  return out;
}
const hasClass = (el, cls) => (el?.className ?? "").split(/\s+/).includes(cls);
const assistantBubbles = () => {
  const box = node("messages");
  const msgs = walk(box, (el) => hasClass(el, "msg") && hasClass(el, "assistant"));
  return msgs.flatMap((m) => walk(m, (el) => hasClass(el, "bubble")));
};
const countOccurrences = (haystack, needle) => {
  if (!needle) return 0;
  return String(haystack ?? "").split(needle).length - 1;
};
const textBlocksOf = (item) => (item?.blocks ?? []).filter((b) => b.kind === "text");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 断言（对任意 web 根跑同一套） ----------

async function runAssertions(webRoot) {
  const results = [];
  const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const w = await loadWeb(webRoot);
  const { state, mb, messages, net, timeline, stream, app } = w;

  // ================= A) 首连历史已在 + 回放帧 + live delta =================
  {
    const report = recordedReport({ text: "最终汇报正文：三项全部完成。", segmentTitle: "a" });
    const raw = historyFromRecords(report.records, { tag: "a" });
    resetSession(w);
    seedHistory(w, raw);
    const before = state.items.filter((it) => it.role === "assistant");
    const replay = recordFrames(report.records).frames;
    net.consumeReplayFrames(replay);
    await wait(30);
    const after = state.items.filter((it) => it.role === "assistant");
    check(
      "A1 首连历史已在 + 回放同消息：不新增 assistant 条目、正文只出现一次",
      before.length === 1 &&
        after.length === 1 &&
        after[0].text === "最终汇报正文：三项全部完成。" &&
        countOccurrences(after[0].text, "最终汇报正文：三项全部完成。") === 1 &&
        assistantBubbles().length === 1,
      `assistant=${after.length} text=${JSON.stringify(after[0]?.text)} bubbles=${assistantBubbles().length}`,
    );
    // 回放之后 live delta 续接下一条 assistant 消息（L2:1）：历史项不被改写、新消息单独一条
    app.handleEvent({ type: "assistant_start", turnIndex: 2, messageIndex: 2 });
    app.handleEvent({ type: "text_delta", turnIndex: 2, messageIndex: 2, blockIndex: 0, delta: "下一轮汇报" });
    app.handleEvent({ type: "text_end", turnIndex: 2, messageIndex: 2, blockIndex: 0, text: "下一轮汇报" });
    app.handleEvent({ type: "assistant_message", turnIndex: 2, messageIndex: 2, blockIndex: null, text: "下一轮汇报", thinking: "" });
    await wait(120);
    const both = state.items.filter((it) => it.role === "assistant");
    check(
      "A2 回放后 live delta：原汇报保持一份，新消息独立成条（不并进历史、不重复）",
      both.length === 2 &&
        both[0].text === "最终汇报正文：三项全部完成。" &&
        both[1].text === "下一轮汇报" &&
        assistantBubbles().length === 2,
      `assistants=${both.length} texts=${JSON.stringify(both.map((it) => it.text))} bubbles=${assistantBubbles().length}`,
    );
    // A3：同一历史（thinking 0 + text 1）的旧帧回放缺 blockIndex/null → 不能造出 text:0 重复块
    resetSession(w);
    seedHistory(w, raw);
    net.consumeReplayFrames([
      { type: "assistant_start", turnIndex: 1, messageIndex: 1 },
      { type: "thinking_delta", turnIndex: 1, messageIndex: 1, blockIndex: null, delta: "先梳理三条进展。" },
      { type: "text_delta", turnIndex: 1, messageIndex: 1, blockIndex: null, delta: "最终汇报正文：三项全部完成。" },
      { type: "text_end", turnIndex: 1, messageIndex: 1, blockIndex: null, text: "最终汇报正文：三项全部完成。" },
      { type: "assistant_message", turnIndex: 1, messageIndex: 1, blockIndex: null, text: "最终汇报正文：三项全部完成。", thinking: "先梳理三条进展。" },
    ]);
    await wait(30);
    const nullItem = state.items.find((it) => it.role === "assistant");
    check(
      "A3 回放缺 blockIndex(null)：归位 text:1，不新建 text:0 重复正文",
      Boolean(nullItem) &&
        nullItem.text === "最终汇报正文：三项全部完成。" &&
        countOccurrences(nullItem.text, "最终汇报正文：三项全部完成。") === 1 &&
        textBlocksOf(nullItem).map((b) => b.key).join(",") === "text:1",
      `text=${JSON.stringify(nullItem?.text)} keys=${textBlocksOf(nullItem).map((b) => b.key).join(",")}`,
    );
  }

  // ================= B) 断线重连 since>0 回放 =================
  {
    resetSession(w);
    seedHistory(w, historyFromRecords([{ type: "message_end", message: { role: "user", content: [{ type: "text", text: "问题" }], timestamp: TS } }], { tag: "b" }));
    const clock = createClock();
    let replayBuf = [];
    const s = stream.createStream({
      url: "/v1/sessions/s/events",
      since: 0,
      epoch: null,
      EventSourceImpl: FakeEventSource,
      setTimeoutImpl: clock.setTimeoutImpl,
      clearTimeoutImpl: clock.clearTimeoutImpl,
      handlers: {
        onReplay: (p) => replayBuf.push(p),
        onEvent: (p) => app.handleEvent(p),
        onLive: () => {
          if (!replayBuf.length) return;
          const f = replayBuf;
          replayBuf = [];
          net.consumeReplayFrames(f);
        },
        onGap: () => {},
        onReload: () => {},
        onState: () => {},
        onError: () => {},
      },
    });
    FakeEventSource.instances.length = 0;
    s.start();
    const first = FakeEventSource.instances.at(-1);
    first.push({ type: "live", since: 0, epoch: "e1" });
    first.push({ type: "assistant_start", turnIndex: 1, messageIndex: 1 }, 1);
    first.push({ type: "text_delta", turnIndex: 1, messageIndex: 1, blockIndex: 0, delta: "报告前半" }, 2);
    await wait(110);
    first.fail();
    clock.advance(2_000);
    const second = FakeEventSource.instances.at(-1);
    check("B1 断线重连 URL 带 since=游标（2）", second !== first && second?.url === "/v1/sessions/s/events?since=2", second?.url);
    second.open();
    // 重放段（since>0）：重复 seq 丢弃；同消息增量续接；text_end + assistant_message 定稿
    second.push({ type: "text_delta", turnIndex: 1, messageIndex: 1, blockIndex: 0, delta: "报告前半" }, 2); // 重复 seq
    second.push({ type: "text_delta", turnIndex: 1, messageIndex: 1, blockIndex: 0, delta: "。" }, 3);
    second.push({ type: "text_end", turnIndex: 1, messageIndex: 1, blockIndex: 0, text: "报告前半。" }, 4);
    second.push({ type: "assistant_message", turnIndex: 1, messageIndex: 1, blockIndex: null, text: "报告前半。", thinking: "" }, 5);
    second.push({ type: "live", since: 5, epoch: "e1" });
    await wait(120);
    const item1 = state.items.filter((it) => it.role === "assistant");
    check(
      "B1 重连 since>0：重复 seq 不重复追加，同一消息只留一份正文",
      item1.length === 1 && item1[0].text === "报告前半。" && countOccurrences(item1[0].text, "报告前半。") === 1,
      `assistants=${item1.length} text=${JSON.stringify(item1[0]?.text)}`,
    );
    s.close();
  }
  {
    // B2：首连回放段中途断线（还没见到 live 边界）→ 重连仍走回放缓冲；全部 pre-live 帧按序一次性合并
    resetSession(w);
    seedHistory(w, []);
    const clock = createClock();
    let replayBuf = [];
    const s = stream.createStream({
      url: "/v1/sessions/s/events",
      since: 0,
      epoch: null,
      EventSourceImpl: FakeEventSource,
      setTimeoutImpl: clock.setTimeoutImpl,
      clearTimeoutImpl: clock.clearTimeoutImpl,
      handlers: {
        onReplay: (p) => replayBuf.push(p),
        onEvent: (p) => app.handleEvent(p),
        onLive: () => {
          if (!replayBuf.length) return;
          const f = replayBuf;
          replayBuf = [];
          net.consumeReplayFrames(f);
        },
        onGap: () => {},
        onReload: () => {},
        onState: () => {},
        onError: () => {},
      },
    });
    FakeEventSource.instances.length = 0;
    s.start();
    const first = FakeEventSource.instances.at(-1);
    first.push({ type: "assistant_start", turnIndex: 1, messageIndex: 1 }, 1);
    first.push({ type: "text_delta", turnIndex: 1, messageIndex: 1, blockIndex: 0, delta: "报告前" }, 2);
    await wait(110);
    first.fail();
    clock.advance(2_000);
    const second = FakeEventSource.instances.at(-1);
    check("B2 回放段中途断线重连：URL since=2（游标已推进）", second?.url === "/v1/sessions/s/events?since=2", second?.url);
    second.push({ type: "text_delta", turnIndex: 1, messageIndex: 1, blockIndex: 0, delta: "报告中" }, 3);
    second.push({ type: "text_delta", turnIndex: 1, messageIndex: 1, blockIndex: 0, delta: "报告后" }, 4);
    second.push({ type: "live", since: 4, epoch: "e1" });
    await wait(120);
    const item2 = state.items.filter((it) => it.role === "assistant");
    check(
      "B2 回放段中途断线重连：前后帧按序合并成一份（不出现「报告后报告前」乱序/重放）",
      item2.length === 1 && item2[0].text === "报告前报告中报告后" && countOccurrences(item2[0].text, "报告前") === 1,
      `assistants=${item2.length} text=${JSON.stringify(item2[0]?.text)}`,
    );
    s.close();
  }

  // ================= C) 同轮多 text 块 + 定稿双写 =================
  {
    const multi = recordedMultiTextReport();
    const raw = historyFromRecords(multi.records.concat([{ type: "message_end", message: multi.toolResult }]), { tag: "c" });
    resetSession(w);
    seedHistory(w, raw);
    const replay = recordFrames(multi.records).frames;
    net.consumeReplayFrames(replay);
    await wait(30);
    const item = state.items.find((it) => it.role === "assistant");
    check(
      "C1 同轮多 text 块（显式 blockIndex）：历史/replay 合并后两段各一份、块键仍 text:1/text:3",
      Boolean(item) &&
        item.text === "第一段汇报\n第二段汇报" &&
        countOccurrences(item.text, "第一段汇报") === 1 &&
        countOccurrences(item.text, "第二段汇报") === 1 &&
        textBlocksOf(item).map((b) => b.key).join(",") === "text:1,text:3",
      `text=${JSON.stringify(item?.text)} keys=${textBlocksOf(item).map((b) => b.key).join(",")}`,
    );
    // C2：同一多块历史 + 旧帧缺 blockIndex(null 且无 index) → 按 *_end 分段归位，不造重复块
    resetSession(w);
    seedHistory(w, raw);
    net.consumeReplayFrames([
      { type: "assistant_start", turnIndex: 1, messageIndex: 1 },
      { type: "thinking_end", turnIndex: 1, messageIndex: 1, blockIndex: null, text: "先想" },
      { type: "text_delta", turnIndex: 1, messageIndex: 1, blockIndex: null, delta: "第一段汇报" },
      { type: "text_end", turnIndex: 1, messageIndex: 1, blockIndex: null, text: "第一段汇报" },
      { type: "text_delta", turnIndex: 1, messageIndex: 1, blockIndex: null, delta: "第二段汇报" },
      { type: "text_end", turnIndex: 1, messageIndex: 1, blockIndex: null, text: "第二段汇报" },
      { type: "assistant_message", turnIndex: 1, messageIndex: 1, blockIndex: null, text: "第一段汇报\n第二段汇报", thinking: "先想" },
    ]);
    await wait(30);
    const itemNull = state.items.find((it) => it.role === "assistant");
    check(
      "C2 同轮多 text 块（旧帧缺 blockIndex）：分段归位 text:1/text:3，正文不重复",
      Boolean(itemNull) &&
        itemNull.text === "第一段汇报\n第二段汇报" &&
        countOccurrences(itemNull.text, "第一段汇报") === 1 &&
        countOccurrences(itemNull.text, "第二段汇报") === 1 &&
        textBlocksOf(itemNull).map((b) => b.key).join(",") === "text:1,text:3",
      `text=${JSON.stringify(itemNull?.text)} keys=${textBlocksOf(itemNull).map((b) => b.key).join(",")}`,
    );
    // C3：live 多 text 块：delta/text_end + assistant_message 聚合串双写不把聚合串塞回末块
    resetSession(w);
    seedHistory(w, historyFromRecords([{ type: "message_end", message: { role: "user", content: [{ type: "text", text: "分两段" }], timestamp: TS } }], { tag: "c3" }));
    app.handleEvent({ type: "assistant_start", turnIndex: 1, messageIndex: 1 });
    app.handleEvent({ type: "thinking_delta", turnIndex: 1, messageIndex: 1, blockIndex: 0, delta: "先想" });
    app.handleEvent({ type: "thinking_end", turnIndex: 1, messageIndex: 1, blockIndex: 0, text: "先想" });
    app.handleEvent({ type: "tool_call", id: "t1", name: "bash", args: {}, turnIndex: 1, messageIndex: 1, blockIndex: 2 });
    app.handleEvent({ type: "text_delta", turnIndex: 1, messageIndex: 1, blockIndex: 1, delta: "第一段" });
    app.handleEvent({ type: "text_delta", turnIndex: 1, messageIndex: 1, blockIndex: 1, delta: "汇报" });
    app.handleEvent({ type: "text_end", turnIndex: 1, messageIndex: 1, blockIndex: 1, text: "第一段汇报" });
    app.handleEvent({ type: "text_delta", turnIndex: 1, messageIndex: 1, blockIndex: 3, delta: "第二段汇报" });
    app.handleEvent({ type: "text_end", turnIndex: 1, messageIndex: 1, blockIndex: 3, text: "第二段汇报" });
    app.handleEvent({ type: "assistant_message", turnIndex: 1, messageIndex: 1, blockIndex: null, text: "第一段汇报\n第二段汇报", thinking: "先想" });
    await wait(120);
    const liveMulti = state.items.find((it) => it.role === "assistant");
    check(
      "C3 live 多 text 块：delta/text_end/assistant_message 双写后每段各一份（定稿聚合串不写回末块）",
      Boolean(liveMulti) &&
        liveMulti.text === "第一段汇报\n第二段汇报" &&
        countOccurrences(liveMulti.text, "第一段汇报") === 1 &&
        countOccurrences(liveMulti.text, "第二段汇报") === 1 &&
        textBlocksOf(liveMulti).map((b) => b.key).join(",") === "text:1,text:3",
      `text=${JSON.stringify(liveMulti?.text)} keys=${textBlocksOf(liveMulti).map((b) => b.key).join(",")}`,
    );
    // C4：旧帧只有 index（无 blockIndex）的 live 多块也不串到同一块
    resetSession(w);
    seedHistory(w, historyFromRecords([{ type: "message_end", message: { role: "user", content: [{ type: "text", text: "旧帧" }], timestamp: TS } }], { tag: "c4" }));
    app.handleEvent({ type: "assistant_start", turnIndex: 1, messageIndex: 1 });
    app.handleEvent({ type: "text_delta", index: 1, delta: "旧帧第一段" });
    app.handleEvent({ type: "text_end", index: 1, text: "旧帧第一段" });
    app.handleEvent({ type: "text_delta", index: 3, delta: "旧帧第二段" });
    app.handleEvent({ type: "text_end", index: 3, text: "旧帧第二段" });
    app.handleEvent({ type: "assistant_message", turnIndex: 1, messageIndex: 1, text: "旧帧第一段\n旧帧第二段", thinking: "" });
    await wait(120);
    const legacyLive = state.items.find((it) => it.role === "assistant");
    check(
      "C4 live 旧帧只有 index：两个正文块分居 text:1/text:3，不合并/不重复",
      Boolean(legacyLive) &&
        legacyLive.text === "旧帧第一段\n旧帧第二段" &&
        textBlocksOf(legacyLive).map((b) => b.key).join(",") === "text:1,text:3",
      `text=${JSON.stringify(legacyLive?.text)} keys=${textBlocksOf(legacyLive).map((b) => b.key).join(",")}`,
    );
  }

  // ================= D) 重复文本 / 前缀后缀重叠 =================
  {
    const merge = mb.mergeStreamText;
    const base = "汇报：做完了。";
    const suffix = "做完了。补充：还有一项。";
    const merged = merge(base, suffix);
    check(
      "D1 mergeStreamText 前后缀重叠只续一次（重复文本不丢不重）",
      merged === "汇报：做完了。补充：还有一项。" && merge("报告A报告B", "报告B报告C") === "报告A报告B报告C",
      `merged=${JSON.stringify(merged)}`,
    );
    check(
      "D2 mergeStreamText 重复整段/幂等：历史已是最长前缀时不被重放改写",
      merge("总结：A。总结：A。", "总结：A。") === "总结：A。总结：A。" &&
        merge(merge("汇报：做完了。", suffix), suffix) === merge("汇报：做完了。", suffix),
    );
    const report = recordedReport({ text: "汇报：做完了。补充：还有一项。", segmentTitle: "d" });
    const raw = historyFromRecords(report.records, { tag: "d" });
    resetSession(w);
    seedHistory(w, raw);
    // 环形缓冲只剩后缀的重放：delta 从中间开始（前后缀重叠）
    net.consumeReplayFrames([
      { type: "text_delta", turnIndex: 1, messageIndex: 1, blockIndex: 1, delta: "做完了。补充：还有一项。" },
      { type: "text_end", turnIndex: 1, messageIndex: 1, blockIndex: 1, text: "汇报：做完了。补充：还有一项。" },
      { type: "assistant_message", turnIndex: 1, messageIndex: 1, blockIndex: null, text: "汇报：做完了。补充：还有一项。", thinking: "先梳理三条进展。" },
    ]);
    await wait(30);
    const item = state.items.find((it) => it.role === "assistant");
    check(
      "D3 回放只剩后缀（历史=全文）：合并后仍是一份完整正文，不追加第二遍",
      Boolean(item) &&
        item.text === "汇报：做完了。补充：还有一项。" &&
        countOccurrences(item.text, "汇报：做完了。") === 1,
      `text=${JSON.stringify(item?.text)}`,
    );
  }

  // ================= E) assistant_message 定稿与 text_delta/text_end 双写 =================
  {
    resetSession(w);
    seedHistory(w, historyFromRecords([{ type: "message_end", message: { role: "user", content: [{ type: "text", text: "汇报" }], timestamp: TS } }], { tag: "e" }));
    app.handleEvent({ type: "assistant_start", turnIndex: 1, messageIndex: 1 });
    app.handleEvent({ type: "text_delta", turnIndex: 1, messageIndex: 1, blockIndex: 0, delta: "汇报" });
    app.handleEvent({ type: "text_end", turnIndex: 1, messageIndex: 1, blockIndex: 0, text: "汇报成稿。" });
    app.handleEvent({ type: "assistant_message", turnIndex: 1, messageIndex: 1, blockIndex: null, text: "汇报成稿。", thinking: "" });
    // 双写：重复 text_end + 重复 assistant_message（同 key）
    app.handleEvent({ type: "text_end", turnIndex: 1, messageIndex: 1, blockIndex: 0, text: "汇报成稿。" });
    app.handleEvent({ type: "assistant_message", turnIndex: 1, messageIndex: 1, blockIndex: null, text: "汇报成稿。", thinking: "" });
    await wait(120);
    const item1 = state.items.filter((it) => it.role === "assistant");
    check(
      "E1 text_delta/text_end/assistant_message 双写幂等：同一消息只有一条、正文一份",
      item1.length === 1 && item1[0].text === "汇报成稿。" && countOccurrences(item1[0].text, "汇报成稿。") === 1 && assistantBubbles().length === 1,
      `assistants=${item1.length} text=${JSON.stringify(item1[0]?.text)}`,
    );
    // E2：键失配的已完成消息重复回放（进程重启 live key 重置 L1:1 ≠ 历史 L2:2）：按文本/签名认领丢弃
    const report = recordedReport({ text: "最终汇报全文：全部完成。", segmentTitle: "e2" });
    const raw = historyFromRecords(report.records, { tag: "e2" });
    resetSession(w);
    seedHistory(w, raw);
    const replay = recordFrames(report.records).frames; // turnIndex=1,messageIndex=1，与历史 L1:1 同键
    // 人为把重放消息挪到另一个命名空间（模拟重启后 key 重置）
    const shifted = replay.map((f) => (f.turnIndex != null ? { ...f, turnIndex: 9, messageIndex: 9 } : f));
    const beforeCount = state.items.filter((it) => it.role === "assistant").length;
    net.consumeReplayFrames(shifted);
    await wait(30);
    const afterCount = state.items.filter((it) => it.role === "assistant").length;
    check(
      "E2 键失配的已完成消息重复回放：按内容签名/文本去重，不再画第二条",
      beforeCount === 1 && afterCount === 1 && countOccurrences(state.items.find((it) => it.role === "assistant")?.text, "最终汇报全文：全部完成。") === 1,
      `before=${beforeCount} after=${afterCount} text=${JSON.stringify(state.items.find((it) => it.role === "assistant")?.text)}`,
    );
  }

  // E3：网关错误可能没有 assistant_start/turn_end，或补一个全零 turn_end。
  {
    resetSession(w);
    const previous = seedHistory(w, [{ role: "assistant", text: "旧答", usage: { input: 77 }, turnIndex: 1, messageIndex: 1 }])[0];
    app.handleEvent({ type: "turn_end", usage: { totalTokens: 0 } });
    check("孤立 turn_end 不改历史用量", previous.usage.input === 77);
    const key = { turnIndex: 2, messageIndex: 1 };
    app.handleEvent({ type: "assistant_message", ...key, text: "新答", model: "group/m", provider: "new", usage: { input: 300, output: 12 } });
    const reply = state.items.at(-1);
    check("定稿即有用量与模型，不必等 turn_end", reply.usage?.input === 300 && reply.model === "new/group/m");
    app.handleEvent({ type: "turn_end", durationMs: 1234, usage: { input: 0, output: 0 } });
    check("turn_end 只补耗时，不用零占位覆盖定稿", reply.usage?.input === 300 && reply.durationMs === 1234);
    state.stats = { contextUsage: { tokens: 123456 } };
    const pending = Promise.withResolvers();
    route = url => url.endsWith("/stats") ? pending.promise : { body: {} };
    app.handleEvent({ type: "assistant_message", stopReason: "error", errorMessage: "502 Bad Gateway", usage: { input: 0, output: 0 } });
    check("无身份的网关错误另起一条；立即使旧占用失效", state.items.at(-1) !== reply && reply.usage?.input === 300 && state.stats === null);
    pending.resolve({ body: { stats: { contextUsage: null, tokens: { total: 999999 } } } });
    await wait(10);
    check("网关错误即使缺 settled 也刷新统计", state.stats?.tokens?.total === 999999 && !state.stats.contextUsage);
    app.handleEvent({ type: "assistant_start", turnIndex: 3, messageIndex: 1 });
    app.handleEvent({ type: "turn_end", usage: { input: 40 } });
    app.handleEvent({ type: "turn_end", usage: { input: 0 } });
    check("旧帧仅 turn_end 有用量时仍补入当前请求且仅一次", state.items.at(-1).usage?.input === 40);
    route = () => ({ body: {} });
  }

  // ================= F) 历史重拉（gap 重连 renderHistoryPreservingLive）与 live 项幂等 =================
  {
    resetSession(w);
    seedHistory(w, historyFromRecords([{ type: "message_end", message: { role: "user", content: [{ type: "text", text: "问题" }], timestamp: TS } }], { tag: "f" }));
    // 实时流到一条完整汇报（live 项 live=true）
    app.handleEvent({ type: "assistant_start", turnIndex: 1, messageIndex: 1 });
    app.handleEvent({ type: "text_delta", turnIndex: 1, messageIndex: 1, blockIndex: 0, delta: "汇报正文：已落盘。" });
    app.handleEvent({ type: "text_end", turnIndex: 1, messageIndex: 1, blockIndex: 0, text: "汇报正文：已落盘。" });
    app.handleEvent({ type: "assistant_message", turnIndex: 1, messageIndex: 1, blockIndex: null, text: "汇报正文：已落盘。", thinking: "" });
    await wait(120);
    // 历史重拉赶上（消息已落 jsonl）：服务端真实投影里包含同一 key L1:1
    const report = recordedReport({ text: "汇报正文：已落盘。", thinking: "", segmentTitle: "f2" });
    const fresh = historyFromRecords(
      [
        { type: "message_end", message: { role: "user", content: [{ type: "text", text: "问题" }], timestamp: TS } },
        { type: "message_end", message: { ...report.assistantMsg, content: [{ type: "text", text: "汇报正文：已落盘。" }] } },
      ],
      { tag: "f2" },
    );
    const freshKeys = fresh.filter((m) => m.role === "assistant").map((m) => mb.liveMessageKey(m.turnIndex, m.messageIndex));
    check("F0 夹具：历史里的汇报与 live 项同 key（L1:1）", freshKeys[0] === "L1:1" && state.items.some((it) => it.live && it.key === "L1:1"), JSON.stringify(freshKeys));
    state.historyRaw = fresh;
    state.historyTotal = fresh.length;
    timeline.renderHistoryPreservingLive();
    await wait(30);
    const assistants = state.items.filter((it) => it.role === "assistant");
    check(
      "F1 历史重拉与 live 项幂等：已落盘汇报只渲染一份（不出现「历史项 + live 项」两遍）",
      assistants.length === 1 &&
        assistants[0].text === "汇报正文：已落盘。" &&
        countOccurrences(assistants[0].text, "汇报正文：已落盘。") === 1 &&
        assistantBubbles().length === 1,
      `assistants=${assistants.length} texts=${JSON.stringify(assistants.map((it) => it.text))} bubbles=${assistantBubbles().length}`,
    );
    // F2：gap 重连路径（net.reloadAfterGap）：fetch 返回赶上后的历史 → 同样只留一份
    resetSession(w);
    seedHistory(w, historyFromRecords([{ type: "message_end", message: { role: "user", content: [{ type: "text", text: "问题" }], timestamp: TS } }], { tag: "f3" }));
    app.handleEvent({ type: "assistant_start", turnIndex: 1, messageIndex: 1 });
    app.handleEvent({ type: "text_delta", turnIndex: 1, messageIndex: 1, blockIndex: 0, delta: "汇报正文：gap 后。" });
    app.handleEvent({ type: "text_end", turnIndex: 1, messageIndex: 1, blockIndex: 0, text: "汇报正文：gap 后。" });
    app.handleEvent({ type: "assistant_message", turnIndex: 1, messageIndex: 1, blockIndex: null, text: "汇报正文：gap 后。", thinking: "" });
    await wait(120);
    const freshGap = historyFromRecords(
      [
        { type: "message_end", message: { role: "user", content: [{ type: "text", text: "问题" }], timestamp: TS } },
        { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "汇报正文：gap 后。" }], stopReason: "stop", timestamp: TS + 2000 } },
      ],
      { tag: "f3" },
    );
    route = (url) => (String(url).includes("/history") ? { status: 200, body: { messages: freshGap, total: freshGap.length, nextBefore: freshGap[0]?.entryId ?? null } } : { status: 200, body: {} });
    if (typeof net.reloadAfterGap === "function") await net.reloadAfterGap("dup-session");
    else timeline.renderHistoryPreservingLive();
    await wait(30);
    const gapAssistants = state.items.filter((it) => it.role === "assistant");
    check(
      "F2 gap 重连重拉历史（reloadAfterGap）后仍只一份正文",
      gapAssistants.length === 1 &&
        gapAssistants[0].text === "汇报正文：gap 后。" &&
        countOccurrences(gapAssistants[0].text, "汇报正文：gap 后。") === 1 &&
        assistantBubbles().length === 1,
      `assistants=${gapAssistants.length} texts=${JSON.stringify(gapAssistants.map((it) => it.text))} bubbles=${assistantBubbles().length}`,
    );
    route = () => ({ status: 200, body: {} });
  }

  // G：手动控制两次请求返回顺序，覆盖切走、切回同一 id 以及旧游标报错。
  {
    const row = (entryId) => ({ entryId, role: "user", text: entryId });
    const ids = (rows) => rows.map((m) => m.entryId).join(",");
    const open = (id) => {
      resetSession(w);
      state.sessionId = id;
      seedHistory(w, [row(id)]);
      state.historyTotal = 2;
      state.historyHasMore = true;
      state.historyNextBefore = id;
      state.historyLoadingOlder = false;
      timeline.saveHistoryCache(id, state.historyRaw);
    };
    // 重开 A 但还没发起新分页：请求序号没变，旧锁已被切换动作清掉。
    open("A");
    const pending = Promise.withResolvers();
    route = () => pending.promise;
    const loading = timeline.loadOlderHistory();
    open("B");
    open("A");
    pending.resolve({ body: { messages: [row("stale")], total: 2 } });
    await loading;
    check("G0 切回 A 未再次翻页也丢弃旧响应", !state.historyLoadingOlder && ids(state.historyRaw) === "A" && ids(timeline.loadHistoryCache("A")) === "A");

    const jump = () => node("btn-jump-oldest").listeners.click[0]();
    for (const { name, start = timeline.loadOlderHistory, back, staleCursor } of [
      { name: "G1 切到 B" },
      { name: "G2 切回 A", back: true },
      { name: "G3 旧游标失效", staleCursor: true },
      { name: "G4 跳最早后切回 A", start: jump, back: true },
    ]) {
      let reopened = null;
      timeline.link({ openSession: async (id) => { reopened = id; } });
      open("A");
      const old = Promise.withResolvers();
      route = () => old.promise;
      const first = start();
      open("B");
      if (back) open("A");
      const id = state.sessionId;
      const next = Promise.withResolvers();
      route = () => next.promise;
      const second = timeline.loadOlderHistory();
      old.resolve(staleCursor ? { status: 409, body: { error: { code: "stale_history_cursor" } } }
        : { body: { messages: [row("stale")], total: 2 } });
      await first;
      check(name + "：旧请求不重开会话、不改历史和缓存、不提前解锁",
        !reopened && state.historyLoadingOlder && ids(state.historyRaw) === id && ids(state.items) === id &&
        ids(timeline.loadHistoryCache("A")) === "A" && node("btn-load-history").disabled);
      next.resolve({ body: { messages: [row("fresh")], total: 2 } });
      await second;
      check(name + "：当前请求正常拼页并解锁",
        !state.historyLoadingOlder && ids(state.historyRaw) === "fresh," + id && ids(timeline.loadHistoryCache(id)) === "fresh," + id);
    }
    // 对照：当前会话自己的游标失效，仍要清旧缓存并重开。
    open("A");
    let reloaded = null;
    timeline.link({ openSession: async (id) => { reloaded = id; } });
    route = () => ({ status: 409, body: { error: { code: "stale_history_cursor" } } });
    await timeline.loadOlderHistory();
    check("G5 当前游标失效仍清缓存并重开当前会话", reloaded === "A" && !timeline.loadHistoryCache("A").length);
  }
  return results;
}

// ---------- 主流程 + 阴性控制 ----------

/** 复制 pi-hub-web 到临时根（排除 .git/dist/icons —— 仓库体积大头，运行时不需要）。 */
function copyWeb(src, dst) {
  fs.cpSync(src, dst, {
    recursive: true,
    filter: (from) => {
      const rel = path.relative(src, from);
      const parts = rel.split(path.sep);
      if (parts.some((p) => p === ".git" || p === "dist" || p === "icons" || p === "node_modules")) return false;
      return true;
    },
  });
}

const SELFTEST_MUTANTS = [
  {
    name: "分页只核对会话 id、不区分重开前后的请求 → G2/G4 必红",
    file: "history-paging.js",
    expect: ["G2 切回 A", "G4 跳最早后切回 A"],
    replace: [[" && seq === historyLoadSeq", ""]],
  },
  {
    name: "缺 blockIndex 当第 0 块（Number(null)===0 回归）→ C 必红",
    file: "model-blocks.js",
    expect: ["C2 同轮多 text 块（旧帧缺 blockIndex）", "A3 回放缺 blockIndex(null)"],
    replace: [
      [
        /function explicitBlockIndex\(ev\) \{[\s\S]*?\n\}\n/,
        `function explicitBlockIndex(ev) {\n  const n = Number(ev?.blockIndex);\n  return Number.isFinite(n) ? n : null;\n}\n`,
      ],
    ],
  },
  {
    name: "历史重拉去掉 live 去重（历史项 + live 项直接拼接）→ F 必红",
    file: "history-paging.js",
    expect: ["F1 历史重拉与 live 项幂等", "F2 gap 重连重拉历史"],
    replace: [
      [
        /  state\.items = historyItems\.concat\(dropLiveCoveredByHistory\(liveItems, historyItems\)\);/,
        "  state.items = historyItems.concat(liveItems);",
      ],
    ],
  },
  {
    name: "syncFinalText 去掉多块守卫（定稿聚合串写回末块）→ C 必红",
    file: "messages.js",
    expect: ["C3 live 多 text 块"],
    replace: [
      [
        /  if \(item\.blocks\.filter\(\(b\) => b\.kind === kind\)\.length > 1\) return;\n/,
        "",
      ],
    ],
  },
  {
    name: "stream.js 重连 awaitLive 退回 cursor===0 → B2 必红",
    file: "stream.js",
    expect: ["B2 回放段中途断线重连"],
    replace: [
      [
        "    awaitLive = cursor === 0 || (initialSinceZero && !boundarySeen);",
        "    awaitLive = cursor === 0;",
      ],
    ],
  },
  {
    name: "回放键失配去重移除（文本/签名认领）→ E2 必红",
    file: "net.js",
    expect: ["E2 键失配的已完成消息重复回放"],
    replace: [
      [
        "    const sigLeft = sig !== null ? (historyAssistantSigs.get(sig) ?? 0) : 0;",
        "    const sigLeft = 0;",
      ],
      [
        "    const left = full ? (historyAssistantTexts.get(full) ?? 0) : 0;",
        "    const left = 0;",
      ],
    ],
  },
  {
    name: "mergeStreamText 退回重放覆盖历史 → D1/D2 必红",
    file: "model-blocks.js",
    expect: ["D1 mergeStreamText", "D2 mergeStreamText"],
    replace: [
      [
        /export function mergeStreamText\(historyText, replayText\) \{[\s\S]*?\n\}\n/,
        `export function mergeStreamText(historyText, replayText) {\n  return String(replayText ?? "");\n}\n`,
      ],
    ],
  },
];

async function selftest(baseResults) {
  const badBase = baseResults.filter((r) => !r.ok);
  if (badBase.length) {
    console.error("[selftest] FAIL 真实实现已经判红（坏样本不能掩盖真实漂移）");
    for (const r of badBase) console.error(`  - ${r.name}: ${r.detail}`);
    return 1;
  }
  let bad = 0;
  for (const mutant of SELFTEST_MUTANTS) {
    const tmp = tempDir("pi-hub-web-dup-mutant-");
    const root = path.join(tmp, "web");
    copyWeb(WEB, root);
    const file = path.join(root, mutant.file);
    let src = fs.readFileSync(file, "utf8");
    for (const [find, replace] of mutant.replace) {
      if (typeof find === "string") {
        if (src.split(find).length !== 2) {
          console.error(`[selftest] FAIL 坏样本锚点不唯一/不存在：${mutant.name} (${mutant.file})`);
          src = null;
          break;
        }
        src = src.replace(find, replace);
      } else {
        if (!find.test(src)) {
          console.error(`[selftest] FAIL 坏样本锚点不存在：${mutant.name} (${mutant.file})`);
          src = null;
          break;
        }
        src = src.replace(find, replace);
      }
    }
    if (src === null || src === undefined) {
      bad += 1;
      fs.rmSync(tmp, { recursive: true, force: true });
      continue;
    }
    fs.writeFileSync(file, src);
    let failures = [];
    try {
      const results = await runAssertions(root);
      failures = results.filter((r) => !r.ok);
    } catch (err) {
      failures = [{ name: `$(mutant 加载/运行异常) ${err?.stack || err}`, ok: false }];
    }
    fs.rmSync(tmp, { recursive: true, force: true });
    const hit = mutant.expect.every((name) => failures.some((r) => r.name.includes(name)));
    if (hit) {
      console.log(`[selftest] OK ${mutant.name} → 红（${failures.length} 条失败：${failures.map((r) => r.name).join(" / ")}）`);
    } else {
      bad += 1;
      console.error(`[selftest] FAIL ${mutant.name} → 仍绿/未命中期望（红 ${failures.length} 条：${failures.map((r) => r.name).join(" / ") || "无"}）`);
    }
  }
  if (bad) {
    console.error(`[selftest] FAIL ${bad}/${SELFTEST_MUTANTS.length} 个坏样本未被抓住`);
    return 1;
  }
  console.log(`[selftest] OK ${SELFTEST_MUTANTS.length} 类坏实现全部必红`);
  return 0;
}

const results = await runAssertions(WEB);
let failures = 0;
for (const r of results) {
  if (!r.ok) failures += 1;
  console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
}
console.log(`断言 ${results.length} 条`);

if (SELFTEST) {
  const selftestRc = await selftest(results);
  if (failures || selftestRc) process.exit(1);
  console.log("\nWEB-STREAM-DUP: OK (selftest)");
  process.exit(0);
}
console.log(failures ? `\nWEB-STREAM-DUP: FAIL (${failures})` : "\nWEB-STREAM-DUP: OK");
process.exit(failures ? 1 : 0);
