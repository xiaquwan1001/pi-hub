#!/usr/bin/env node
// web/echo.js 单测及真实事件链回归（假 DOM，不启浏览器）：attach/ spawn 的 `user_message` 回显怎么落。
//
// 钉的行为（attach-echo-r1 PLAN §3）：
//   同文本 + 本机乐观气泡（`pending`）+ 120 s 窗内 ⇒ `confirm`（认领，不新增气泡）；
//   超窗 / 文本不同 / 历史项（`pending` 缺省）/ 空表 ⇒ `append`；
//   普通正文不区分来源；只有 attach 可按一层信箱前缀对账。
// 每组都带阴性对照：把判据写回坏变体（无时间窗 / 不看 pending / 永不匹配）必须得到相反结论，
// 证明断言真在钉行为；对真实现的三种变异（见本轮回报）也应红。
import {
  MAILBOX_ECHO_PREFIX,
  USER_ECHO_SCAN_MAX,
  USER_ECHO_WINDOW_MS,
  echoRelayBodyOf,
  mailboxRelayBody,
  optimisticUserItem,
  planUserEcho,
  queuedEchoIndex,
} from "../packages/web/echo.js";

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const NOW = Date.parse("2026-12-12T10:00:00.000Z");
const at = (ms) => new Date(NOW - ms).toISOString();
const ev = (text, source) => ({ type: "user_message", text, ts: at(0), ...(source ? { source } : {}) });

// ---------- 1) 同文本窗内 ⇒ 认领 ----------
{
  const bubble = optimisticUserItem("继续实现", at(1_000));
  const items = [bubble];
  const plan = planUserEcho(items, ev("继续实现", "attach"), { nowMs: NOW });
  check("窗内同文本 ⇒ confirm", plan.action === "confirm" && plan.index === 0, JSON.stringify(plan));
  check("confirm 不改动 items（认领由调用方标记，纯函数不副作用）", items.length === 1 && bubble.pending === true);
  check("窗口常量是 120 s", USER_ECHO_WINDOW_MS === 120_000);
  // 文本按 trim() 归一：服务端回显可能带着首尾空白
  check("首尾空白归一后仍认领", planUserEcho([optimisticUserItem("  同一句 \n", at(1_000))], ev("同一句"), { nowMs: NOW }).action === "confirm");
  // 多条同文本的乐观气泡：认领最近那条（从末尾往前扫）
  const older = optimisticUserItem("同一句", at(60_000));
  const newer = optimisticUserItem("同一句", at(1_000));
  const multi = planUserEcho([older, newer], ev("同一句"), { nowMs: NOW });
  check("多条同文本 ⇒ 认领最后一条", multi.action === "confirm" && multi.index === 1, JSON.stringify(multi));
  // 中间的 assistant 项不参与匹配，索引仍按 items 原下标
  const withAssistant = [{ role: "assistant", blocks: [], text: "答" }, optimisticUserItem("问", at(1_000))];
  const indexed = planUserEcho(withAssistant, ev("问"), { nowMs: NOW });
  check("索引是 items 原下标（中间夹 assistant 也不偏移）", indexed.action === "confirm" && indexed.index === 1, JSON.stringify(indexed));
}

// ---------- 2) 超 120 s ⇒ 新增 ----------
{
  const stale = [optimisticUserItem("同一句", at(USER_ECHO_WINDOW_MS + 1_000))];
  check("超 120 s ⇒ append", planUserEcho(stale, ev("同一句"), { nowMs: NOW }).action === "append");
  const edge = [optimisticUserItem("同一句", at(USER_ECHO_WINDOW_MS))];
  check("正好 120 s（窗口边界）仍认领", planUserEcho(edge, ev("同一句"), { nowMs: NOW }).action === "confirm");
  // 阴性对照：把窗口改成无穷大，上面那条超窗断言必须反着来 ⇒ 证明窗是它判出来的
  const noWindow = planUserEcho(stale, ev("同一句"), { nowMs: NOW, windowMs: Infinity });
  check("阴性对照：windowMs=Infinity 会把那条早先的误认领（所以窗口必须留）", noWindow.action === "confirm");
  // 时间戳不可解析的乐观气泡不认领（宁多一条，不吞早先那句）
  check("乐观气泡 ts 不可解析 ⇒ append", planUserEcho([optimisticUserItem("同一句", "not-a-date")], ev("同一句"), { nowMs: NOW }).action === "append");
}

// ---------- 3) 文本不同 ⇒ 新增 ----------
{
  const items = [optimisticUserItem("自己发的这句", at(1_000))];
  check("文本不同 ⇒ append", planUserEcho(items, ev("桌面 TUI 敲的另一句", "attach"), { nowMs: NOW }).action === "append");
  check("空文本也不误配（乐观气泡有字、回显无字）", planUserEcho(items, ev("", "attach"), { nowMs: NOW }).action === "append");
}

// ---------- 4) pending=false / 缺省 的历史项不参与匹配 ----------
{
  const history = [{ role: "user", text: "同一句", ts: at(1_000), el: null, refs: null }];
  check("历史项（pending 缺省）⇒ append", planUserEcho(history, ev("同一句", "attach"), { nowMs: NOW }).action === "append");
  const confirmed = [{ role: "user", text: "同一句", ts: at(1_000), pending: false }];
  check("已确认项（pending=false）⇒ append", planUserEcho(confirmed, ev("同一句", "attach"), { nowMs: NOW }).action === "append");
  // 阴性对照：去掉 pending 判定（只看文本 + 时间窗）⇒ 历史项会被误认领
  const ignorePending = (items, ev2) =>
    items.some((it) => it.role === "user" && String(it.text).trim() === String(ev2.text).trim()) ? { action: "confirm", index: 0 } : { action: "append" };
  check("阴性对照：不看 pending 会把历史项当成乐观气泡", ignorePending(history, ev("同一句")).action === "confirm");
}

// ---------- 5) 空表 ⇒ 新增 ----------
{
  check("空 items ⇒ append", planUserEcho([], ev("任意", "attach"), { nowMs: NOW }).action === "append");
  check("items 不是数组 ⇒ append（防御）", planUserEcho(null, ev("任意"), { nowMs: NOW }).action === "append");
  // 阴性对照：永不匹配的实现会把上面所有 confirm 用例打成 append
  const neverMatch = () => ({ action: "append" });
  check("阴性对照：永不匹配与真实现对同一输入结论相反", neverMatch().action !== planUserEcho([optimisticUserItem("同一句", at(1_000))], ev("同一句"), { nowMs: NOW }).action);
}

// ---------- 6) source 缺省 与 "attach" 行为一致 ----------
{
  const fresh = () => [optimisticUserItem("同一句", at(1_000))];
  const noSource = planUserEcho(fresh(), ev("同一句"), { nowMs: NOW });
  const attach = planUserEcho(fresh(), ev("同一句", "attach"), { nowMs: NOW });
  check("source 缺省（spawn）⇒ confirm", noSource.action === "confirm");
  check("source=attach ⇒ confirm，且与缺省同结果", attach.action === "confirm" && attach.index === noSource.index);
  const stale = () => [optimisticUserItem("同一句", at(USER_ECHO_WINDOW_MS + 1))];
  check(
    "超窗时两种 source 同样 append（去重不看来源）",
    planUserEcho(stale(), ev("同一句"), { nowMs: NOW }).action === "append" &&
      planUserEcho(stale(), ev("同一句", "attach"), { nowMs: NOW }).action === "append",
  );
}

// ---------- 7) 扫描面：只看最近 USER_ECHO_SCAN_MAX 条 ----------
{
  const items = [];
  for (let i = 0; i < USER_ECHO_SCAN_MAX + 5; i += 1) items.push({ role: "assistant", blocks: [], text: `r${i}` });
  items[0] = optimisticUserItem("很久以前的同一句", at(1_000));
  check("早于最近 200 条的乐观气泡不再认领（扫描截断）", planUserEcho(items, ev("很久以前的同一句"), { nowMs: NOW }).action === "append");
}

// ---------- 8) 撤回排队：只摘 queued 乐观气泡（同文本后进先出，一次一条） ----------
{
  const q = (text) => ({ role: "user", text, pending: true, queued: true, el: null, refs: null });
  const plain = { role: "user", text: "x", pending: true, el: null, refs: null };
  const items1 = [q("x"), plain, q("x")];
  const i1 = queuedEchoIndex(items1, "x");
  check("queuedEchoIndex：同文本多条取最近一条 queued", i1 === 2);
  items1.splice(i1, 1);
  check("queuedEchoIndex：摘一条后仍能找到另一条 queued（非 queued 不动）", queuedEchoIndex(items1, "x") === 0 && queuedEchoIndex(items1, "y") === -1);
  items1.splice(0, 1);
  check("queuedEchoIndex：剩下非 queued 乐观气泡不再被摘", queuedEchoIndex(items1, "x") === -1);
  check("queuedEchoIndex：坏入参不抛", queuedEchoIndex(null, "x") === -1 && queuedEchoIndex([], "x") === -1);
  // 阴性对照：不检查 queued 标记会误摘普通乐观气泡
  const noFlag = (list, text) => { for (let i=list.length-1;i>=0;i-=1) if (list[i]?.pending===true && String(list[i].text).trim()===String(text).trim()) return i; return -1; };
  check("阴性对照：不检查 queued 会误摘非排队乐观气泡", noFlag([plain], "x") === 0 && queuedEchoIndex([plain], "x") === -1);
}


// ---------- 9) attach 信箱转送前缀：行为级回归（旧版双显反例 + 正反路径） ----------
{
  const bubble = optimisticUserItem("请继续", at(1_000));
  const relayed = ev("【pi:mailbox】 请继续", "attach");
  const plan = planUserEcho([bubble], relayed, { nowMs: NOW });
  check("attach 信箱前缀包裹同文本 ⇒ confirm（认领原乐观气泡）", plan.action === "confirm" && plan.index === 0, JSON.stringify(plan));
  // 旧版判据只认 trim 后精确相等：对同一条回显返回 append ⇒ 实时界面双显（旧版红反例）。
  const oldMatcher = (items, e) => {
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const it = items[i];
      if (it?.role === "user" && it.pending === true && String(it.text).trim() === String(e?.text ?? "").trim()) return i;
    }
    return -1;
  };
  check("旧版反例：精确相等判据对信箱前缀回显返回 -1 ⇒ 追加第二条", oldMatcher([bubble], relayed) === -1);
  check("前缀常量与 pi-plugin-kit#tagMessage 一致（标签 + 一个空格）", MAILBOX_ECHO_PREFIX === "【pi:mailbox】 ");
  check("mailboxRelayBody 只剥一层前缀", mailboxRelayBody("【pi:mailbox】 原句") === "原句" && mailboxRelayBody("【pi:mailbox】 【pi:mailbox】 原句") === "【pi:mailbox】 原句");
  check("mailboxRelayBody 不裁用户手打的其它前缀/无空格同形", mailboxRelayBody("【pi:auto:timer】 原句") === null && mailboxRelayBody("【pi:mailbox】原句") === null);
  check("echoRelayBodyOf 仅认 source=attach", echoRelayBodyOf(relayed) === "请继续" && echoRelayBodyOf(ev("【pi:mailbox】 请继续")) === null && echoRelayBodyOf(ev("【pi:mailbox】 请继续", "spawn")) === null);
  check("只有 attach 的信箱正文可匹配，普通或其他正文不能认领",
    planUserEcho([optimisticUserItem("请继续")], relayed).action === "confirm" &&
    planUserEcho([optimisticUserItem("请继续")], ev("【pi:mailbox】 请继续")).action === "append" &&
    planUserEcho([optimisticUserItem("请继续")], ev("【pi:mailbox】 别的", "attach")).action === "append");
  check("非 attach source 不按信箱前缀认领（只走精确匹配）", planUserEcho([optimisticUserItem("请继续", at(1_000))], ev("【pi:mailbox】 请继续"), { nowMs: NOW }).action === "append");
  check("只剥一层：双层前缀不误认领", planUserEcho([optimisticUserItem("请继续", at(1_000))], ev("【pi:mailbox】 【pi:mailbox】 请继续", "attach"), { nowMs: NOW }).action === "append");
  check("信箱前缀回显同样受 120s 时间窗约束", planUserEcho([optimisticUserItem("请继续", at(USER_ECHO_WINDOW_MS + 1))], relayed, { nowMs: NOW }).action === "append");
  check("前缀+首尾空白归一后认领", planUserEcho([optimisticUserItem("  请继续 \n", at(1_000))], ev("【pi:mailbox】 请继续", "attach"), { nowMs: NOW }).action === "confirm");
}

// ---------- 10) 前缀原文 / 手打前缀：精确匹配优先，不裁正文 ----------
{
  const typedPrefix = "【pi:mailbox】 原文";
  const withTyped = optimisticUserItem(typedPrefix, at(1_000));
  const withBare = optimisticUserItem("原文", at(1_000));
  const plan = planUserEcho([withTyped, withBare], ev(typedPrefix, "attach"), { nowMs: NOW });
  check("前缀原文：精确匹配优先认领带前缀的那条（不抢裸正文那条）", plan.action === "confirm" && plan.index === 0, JSON.stringify(plan));
  const autoTag = "【pi:auto:timer】 到点";
  const autoPlan = planUserEcho([optimisticUserItem(autoTag, at(1_000))], ev(autoTag, "attach"), { nowMs: NOW });
  check("用户手打其它合法标签：精确匹配照常确认且正文不改", autoPlan.action === "confirm" && autoPlan.index === 0);
  check("前缀原文不被 mailboxRelayBody 当显示文本全局改写", withTyped.text === typedPrefix);
}

// ---------- 11) 同文连发：两次相同正文仍是两条，不被当重放 ----------
{
  const a = optimisticUserItem("同文", at(2_000));
  const b = optimisticUserItem("同文", at(1_000));
  const items = [a, b];
  const p1 = planUserEcho(items, ev("【pi:mailbox】 同文", "attach"), { nowMs: NOW });
  check("同文两条待确认：第一条回显只认领其中一条", p1.action === "confirm" && (p1.index === 0 || p1.index === 1), JSON.stringify(p1));
  items[p1.index].pending = false;
  const p2 = planUserEcho(items, ev("【pi:mailbox】 同文", "attach"), { nowMs: NOW });
  check("同文两条待确认：第二条回显认领剩下那条（仍两条）", p2.action === "confirm" && p2.index !== p1.index && items.length === 2, JSON.stringify(p2));
  items[p2.index].pending = false;
  check("两条都确认后不再认领（重复回显由上层 entryId/回放去重处理）", planUserEcho(items, ev("【pi:mailbox】 同文", "attach"), { nowMs: NOW }).action === "append");
}

// ---------- 12) 普通非转送 / 独立桌面输入：文本与正文不改 ----------
{
  const pending = optimisticUserItem("原句", at(1_000));
  check("桌面独立普通消息（不同文本）⇒ append", planUserEcho([pending], ev("桌面独立一句", "attach"), { nowMs: NOW }).action === "append");
  check("桌面独立带前缀消息（不同文本）⇒ append，不裁前缀", planUserEcho([pending], ev("【pi:mailbox】 桌面另一句", "attach"), { nowMs: NOW }).action === "append");
  check("桌面独立消息即使带同形前缀也不匹配裸正文不同项", planUserEcho([pending], ev("【pi:mailbox】 桌面另一句", "attach"), { nowMs: NOW }).action === "append");
  const spawnNoPrefix = planUserEcho([optimisticUserItem("同一句", at(1_000))], ev("同一句"), { nowMs: NOW });
  check("spawn 普通回显（无 source/无前缀）仍走精确确认", spawnNoPrefix.action === "confirm" && spawnNoPrefix.index === 0);
}

// ---------- 13) 非本会话：严格限于本会话的待确认气泡 ----------
{
  const other = optimisticUserItem("跨会话语", at(1_000), [], "sess-A");
  const relayed = { type: "user_message", text: "【pi:mailbox】 跨会话语", ts: at(0), source: "attach", entryId: "e-cross" };
  check("item.sessionId 与当前会话不同 ⇒ 不认领", planUserEcho([other], relayed, { nowMs: NOW, sessionId: "sess-B" }).action === "append");
  check("同会话 sessionId ⇒ 正常认领", planUserEcho([other], relayed, { nowMs: NOW, sessionId: "sess-A" }).action === "confirm");
  check("事件自带 sessionId 与当前会话不同 ⇒ 不认领", planUserEcho([optimisticUserItem("跨会话语", at(1_000), [], "sess-A")], { ...relayed, sessionId: "sess-X" }, { nowMs: NOW, sessionId: "sess-A" }).action === "append");
}

// ---------- 14) 实际事件/渲染链（真实 app.js#handleEvent + messages + net 回放 + 历史重画，假 DOM） ----------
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
    scrollTop: 0,
    scrollHeight: 100,
    clientHeight: 100,
    classList: {
      add(...names) { const set = new Set(el.className.split(/\s+/).filter(Boolean)); for (const n of names) set.add(n); el.className = [...set].join(" "); },
      remove(...names) { const set = new Set(el.className.split(/\s+/).filter(Boolean)); for (const n of names) set.delete(n); el.className = [...set].join(" "); },
      toggle(name, force) { const on = force === undefined ? !el.classList.contains(name) : Boolean(force); if (on) el.classList.add(name); else el.classList.remove(name); return on; },
      contains: (name) => el.className.split(/\s+/).includes(name),
    },
    append(...kids) {
      for (const kid of kids) {
        if (!kid) continue;
        if (kid.parentElement) kid.remove();
        kid.parentElement = el;
        el.children.push(kid);
      }
    },
    appendChild(kid) { el.append(kid); return kid; },
    prepend(kid) { el.insertBefore(kid, el.children[0] ?? null); },
    insertBefore(kid, ref) {
      if (!kid) return kid;
      if (kid.parentElement) kid.remove();
      kid.parentElement = el;
      const at = ref ? el.children.indexOf(ref) : -1;
      if (at < 0) el.children.push(kid);
      else el.children.splice(at, 0, kid);
      return kid;
    },
    remove() { const p = el.parentElement; if (p) { const at = p.children.indexOf(el); if (at >= 0) p.children.splice(at, 1); } el.parentElement = null; },
    setAttribute(name, value) { el.attrs[name] = String(value); },
    removeAttribute(name) { delete el.attrs[name]; },
    getAttribute: (name) => el.attrs[name] ?? null,
    addEventListener(type, fn) { (el.listeners[type] ??= []).push(fn); },
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    getBoundingClientRect: () => ({ width: 100, height: 20, top: 0, left: 0, bottom: 20, right: 100 }),
    focus() {}, blur() {}, select() {}, click() {}, scrollIntoView() {},
    get nextElementSibling() { return null; },
    get firstChild() { return el.children[0] ?? null; },
    set textContent(value) { el._text = String(value ?? ""); for (const c of el.children) c.parentElement = null; el.children.length = 0; },
    get textContent() { return (el._text ?? "") + el.children.map((c) => c.textContent ?? "").join(""); },
    set innerHTML(value) { el._html = String(value ?? ""); if (!el._html) el.children.length = 0; },
    get innerHTML() { return el._html ?? ""; },
  };
  return el;
}
let nodes = new Map();
const node = (id) => { if (!nodes.has(id)) nodes.set(id, createEl(id)); return nodes.get(id); };
const memory = new Map();
const storageStub = { getItem: (k) => (memory.has(k) ? memory.get(k) : null), setItem: (k, v) => memory.set(k, String(v)), removeItem: (k) => memory.delete(k), clear: () => memory.clear(), get length() { return memory.size; }, key: (i) => [...memory.keys()][i] ?? null };
globalThis.localStorage = storageStub;
globalThis.sessionStorage = storageStub;
globalThis.document = {
  getElementById: (id) => node(id),
  createElement: (tag) => createEl("", tag),
  createTextNode: () => createEl(""),
  createDocumentFragment: () => { const f = createEl("#fragment", "#FRAGMENT"); f.isFragment = true; return f; },
  addEventListener() {}, removeEventListener() {},
  body: createEl("body", "BODY"),
  visibilityState: "visible",
  querySelector: () => null,
  querySelectorAll: () => [],
  documentElement: createEl("html", "HTML"),
};
globalThis.window = { matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }), innerHeight: 900, innerWidth: 1400, addEventListener() {}, removeEventListener() {}, confirm: () => true, localStorage: storageStub };
globalThis.location = { href: "http://127.0.0.1/", origin: "http://127.0.0.1", hash: "", pathname: "/", search: "" };
globalThis.history = { replaceState() {}, pushState() {} };
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.dispatchEvent = () => true;
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
Object.defineProperty(globalThis, "navigator", { value: { clipboard: { writeText: async () => {} }, canShare: () => false, languages: ["zh-CN"] }, configurable: true });
globalThis.fetch = async () => ({
  ok: true,
  status: 200,
  headers: { get: () => null },
  text: async () => "{}",
  json: async () => ({}),
  blob: async () => new Blob(["{}"]),
});

const state = (await import("../packages/web/state.js")).state;
const messages = await import("../packages/web/messages.js");
const mb = await import("../packages/web/model-blocks.js");
const net = await import("../packages/web/net.js");
const timeline = await import("../packages/web/timeline.js");
const app = await import("../packages/web/app.js");
const composer = await import("../packages/web/composer.js");
await new Promise((r) => setTimeout(r, 20));

const walk = (root, pred, out = []) => { if (!root) return out; if (pred(root)) out.push(root); for (const c of root.children ?? []) walk(c, pred, out); return out; };
const hasClass = (el, cls) => el?.className?.split(/\s+/).includes(cls) === true;
const userMsgs = () => walk(node("messages"), (el) => hasClass(el, "msg") && hasClass(el, "user"));
const resetChain = (sessionId = "sess-echo") => {
  state.sessionId = sessionId;
  state.session = { id: sessionId, cwd: "/tmp" };
  state.draftKey = sessionId;
  state.items = [];
  state.historyRaw = [];
  state.historyTotal = 0;
  state.replayFloorMs = 0;
  state.sessionRowMissing = false;
  state.streaming = false;
  state.activeAssistant = null;
  state.byKey?.clear?.();
  state.cardByCallId?.clear?.();
  node("messages").textContent = "";
};
const addPending = (text, sessionId = state.sessionId, ts = new Date().toISOString()) => {
  const item = optimisticUserItem(text, ts, [], sessionId);
  state.items.push(item);
  messages.appendItemEl(item);
  return item;
};

// A：单次提交（手机 → attach 信箱转送）实时只一条、原文不改；同 entryId 重放不重复；重进历史只一条。
{
  resetChain();
  const p = addPending("手机单发");
  app.handleEvent({ type: "user_message", text: "【pi:mailbox】 手机单发", ts: new Date().toISOString(), source: "attach", entryId: "e-a1" });
  check("链 A1 单发实时只一条（认领原乐观气泡，不双显）", state.items.length === 1 && userMsgs().length === 1, `items=${state.items.length} dom=${userMsgs().length}`);
  check("链 A2 confirm 保留本机原文与 DOM 气泡，写服务端 entryId", p.pending === false && p.text === "手机单发" && p.entryId === "e-a1" && p.refs?.bubble?.hidden === false, JSON.stringify({ pending: p.pending, text: p.text, entryId: p.entryId }));
  app.handleEvent({ type: "user_message", text: "【pi:mailbox】 手机单发", ts: new Date().toISOString(), source: "attach", entryId: "e-a1" });
  check("链 A3 同 entryId 重复帧（重放）不再追加", state.items.length === 1 && userMsgs().length === 1, `items=${state.items.length} dom=${userMsgs().length}`);
  net.consumeReplayFrames([{ type: "user_message", text: "【pi:mailbox】 手机单发", ts: new Date().toISOString(), source: "attach", entryId: "e-a1" }]);
  check("链 A4 重连回放同帧不重复", state.items.length === 1 && userMsgs().length === 1);
  resetChain();
  const hist = mb.historyToItems([{ role: "user", entryId: "e-a1", text: "【pi:mailbox】 手机单发", ts: new Date().toISOString() }]);
  state.items = hist;
  messages.renderMessages({ keepScroll: false });
  check("链 A5 重进历史（服务端落盘带前缀正文）只一条且不改原文", state.items.length === 1 && userMsgs().length === 1 && state.items[0].text === "【pi:mailbox】 手机单发");
}

// B：同文连发两次 → 两条；两条回显/回放/历史重画后仍两条。
{
  resetChain();
  const p1 = addPending("同一句话");
  const p2 = addPending("同一句话");
  const t1 = new Date().toISOString();
  app.handleEvent({ type: "user_message", text: "【pi:mailbox】 同一句话", ts: t1, source: "attach", entryId: "e-b1" });
  app.handleEvent({ type: "user_message", text: "【pi:mailbox】 同一句话", ts: t1, source: "attach", entryId: "e-b2" });
  check("链 B1 同文两次实时仍是两条（各认领一条，不互相吞）", state.items.length === 2 && userMsgs().length === 2 && p1.pending === false && p2.pending === false && new Set([p1.entryId, p2.entryId]).size === 2, JSON.stringify({ n: state.items.length, ids: [p1.entryId, p2.entryId] }));
  net.consumeReplayFrames([
    { type: "user_message", text: "【pi:mailbox】 同一句话", ts: t1, source: "attach", entryId: "e-b1" },
    { type: "user_message", text: "【pi:mailbox】 同一句话", ts: t1, source: "attach", entryId: "e-b2" },
  ]);
  check("链 B2 两条带 entryId 回放不增不减", state.items.length === 2 && userMsgs().length === 2, `items=${state.items.length}`);
  net.consumeReplayFrames([
    { type: "user_message", text: "【pi:mailbox】 同一句话", ts: t1, source: "attach" },
    { type: "user_message", text: "【pi:mailbox】 同一句话", ts: t1, source: "attach" },
  ]);
  check("链 B3 旧服务端无 entryId 回放：按信箱正文计数也不重复（仍两条）", state.items.length === 2 && userMsgs().length === 2, `items=${state.items.length}`);
  state.historyRaw = [
    { role: "user", entryId: "e-b1", text: "【pi:mailbox】 同一句话", ts: t1 },
    { role: "user", entryId: "e-b2", text: "【pi:mailbox】 同一句话", ts: t1 },
  ];
  state.historyTotal = 2;
  timeline.renderHistoryPreservingLive();
  check("链 B4 历史重画（含 live 幂等）仍只有两条历史正文", state.items.length === 2 && userMsgs().length === 2 && state.items.every((it) => it.text === "【pi:mailbox】 同一句话"), JSON.stringify(state.items.map((it) => it.text)));
}

// C：用户手打前缀原文：实时确认且正文前缀不丢；精确优先不抢裸正文待确认项。
{
  resetChain();
  const typed = addPending("【pi:mailbox】 原文");
  app.handleEvent({ type: "user_message", text: "【pi:mailbox】 原文", ts: new Date().toISOString(), source: "attach", entryId: "e-c1" });
  check("链 C1 前缀原文确认一次、正文逐字保留（不被当系统前缀裁掉）", state.items.length === 1 && typed.pending === false && typed.text === "【pi:mailbox】 原文", JSON.stringify({ n: state.items.length, text: typed.text }));
  resetChain();
  const prefixed = addPending("【pi:mailbox】 原文");
  const bare = addPending("原文");
  app.handleEvent({ type: "user_message", text: "【pi:mailbox】 原文", ts: new Date().toISOString(), source: "attach", entryId: "e-c2" });
  check("链 C2 精确匹配优先：认领带前缀项，裸正文仍待确认", prefixed.pending === false && bare.pending === true && state.items.length === 2, JSON.stringify({ prefixed: prefixed.pending, bare: bare.pending }));
}

// D：桌面独立消息与正文不改（无/不同待确认）。
{
  resetChain();
  app.handleEvent({ type: "user_message", text: "桌面独立一句", ts: new Date().toISOString(), source: "attach", entryId: "e-d1" });
  check("链 D1 无待确认的桌面独立消息照常追加且正文不改", state.items.length === 1 && state.items[0].text === "桌面独立一句" && userMsgs().length === 1);
  resetChain();
  const pending = addPending("原句");
  app.handleEvent({ type: "user_message", text: "【pi:mailbox】 桌面另一句", ts: new Date().toISOString(), source: "attach", entryId: "e-d2" });
  check("链 D2 桌面独立带前缀消息照常追加（前缀不裁）、不吞待确认气泡", state.items.length === 2 && pending.pending === true && state.items[1].text === "【pi:mailbox】 桌面另一句" && userMsgs().length === 2, JSON.stringify({ n: state.items.length, pending: pending.pending, second: state.items[1]?.text }));
}

// E：非本会话事件不认领当前会话的待确认气泡（sessionId 门）。
{
  resetChain("sess-B");
  const other = addPending("跨会话语", "sess-A");
  app.handleEvent({ type: "user_message", text: "【pi:mailbox】 跨会话语", ts: new Date().toISOString(), source: "attach", entryId: "e-e1" });
  check("链 E1 非本会话待确认项不被认领（追加成新项、原项仍待确认）", state.items.length === 2 && other.pending === true && state.items[1].text === "【pi:mailbox】 跨会话语" && userMsgs().length === 2, JSON.stringify({ n: state.items.length, pending: other.pending }));
}

// F：乱序 / 失败重试 / 旧服务端无 entryId 的历史与回放。
{
  resetChain();
  const failed = addPending("失败重试");
  messages.removeItem(failed);
  check("链 F1 发送失败移除待确认气泡（数据+DOM）", state.items.length === 0 && userMsgs().length === 0);
  const retry = addPending("失败重试");
  app.handleEvent({ type: "user_message", text: "【pi:mailbox】 失败重试", ts: new Date().toISOString(), source: "attach", entryId: "e-f1" });
  check("链 F2 同文重试后一次回显只落一条（认领新气泡）", state.items.length === 1 && retry.pending === false && retry.entryId === "e-f1" && userMsgs().length === 1);

  resetChain();
  const o1 = addPending("乱序同文");
  const o2 = addPending("乱序同文");
  app.handleEvent({ type: "user_message", text: "【pi:mailbox】 乱序同文", ts: new Date().toISOString(), source: "attach", entryId: "e-f3" });
  app.handleEvent({ type: "user_message", text: "【pi:mailbox】 乱序同文", ts: new Date().toISOString(), source: "attach", entryId: "e-f2" });
  check("链 F3 两条乱序回显各自认领不同气泡、仍两条", state.items.length === 2 && o1.pending === false && o2.pending === false && o1.entryId !== o2.entryId && new Set([o1.entryId, o2.entryId]).size === 2, JSON.stringify([o1.entryId, o2.entryId]));

  resetChain();
  const legacy = addPending("旧服务端");
  app.handleEvent({ type: "user_message", text: "【pi:mailbox】 旧服务端", ts: new Date().toISOString(), source: "attach" });
  check("链 F4 无 entryId 的 attach 前缀回显也认领（只一条）", state.items.length === 1 && legacy.pending === false && !legacy.entryId && userMsgs().length === 1);
  net.consumeReplayFrames([{ type: "user_message", text: "【pi:mailbox】 旧服务端", ts: new Date().toISOString(), source: "attach" }]);
  check("链 F5 无 entryId 回放按信箱正文计数去重（不追加第二条）", state.items.length === 1 && userMsgs().length === 1);
  state.historyRaw = [{ role: "user", text: "【pi:mailbox】 旧服务端", ts: new Date().toISOString() }];
  state.historyTotal = 1;
  timeline.renderHistoryPreservingLive();
  check("链 F6 无 entryId 历史重画：live 乐观项被历史覆盖，只剩一条", state.items.length === 1 && userMsgs().length === 1 && state.items[0].text === "【pi:mailbox】 旧服务端", JSON.stringify({ items: state.items.length, texts: state.items.map((it) => it.text) }));
}

// 重连时有 entryId 就不能退回纯文本相等；待确认项也不是已落盘的历史。
{
  const frame = (entryId) => ({ type: "user_message", text: "【pi:mailbox】 重连", source: "attach", ts: new Date().toISOString(), entryId });
  resetChain();
  addPending("重连");
  app.handleEvent(frame("known"));
  net.consumeReplayFrames([frame("known"), frame("new")]);
  check("重放：旧 id 不重复，新 id 同文不丢", state.items.length === 2 && state.items[1]?.entryId === "new" && userMsgs().length === 2);

  resetChain();
  const pending = addPending("重连", state.sessionId, new Date(Date.now() + 5000).toISOString());
  net.consumeReplayFrames([frame("during-gap")]);
  check("重放：待确认项不能当作历史吞掉服务端回执（手机时钟快 5 秒）", !pending.pending && pending.entryId === "during-gap" && state.items.length === 1);

  resetChain();
  addPending("重连");
  app.handleEvent(frame("one"));
  const second = addPending("重连");
  state.historyRaw = [{ role: "user", ...frame("one") }];
  timeline.renderHistoryPreservingLive();
  check("重画：旧 id 已覆盖第一项，不能再吞同文第二项", state.items.length === 2 && state.items.includes(second));

  timeline.renderHistoryPreservingLive();
  check("重画两次：已存在的同文历史仍不能消费新发送", state.items.includes(second));

  resetChain();
  addPending("【pi:mailbox】 重连");
  addPending("重连");
  state.historyRaw = [{ role: "user", ...frame("typed") }];
  timeline.renderHistoryPreservingLive();
  check("重画：一条历史不可同时匹配带前缀和裸正文两项", state.items.length === 2 && state.items.some(it => it.pending && it.text === "重连"));

  resetChain();
  const bare = addPending("重连");
  addPending("【pi:mailbox】 重连");
  state.historyRaw = [{ role: "user", ...frame("typed-first") }];
  timeline.renderHistoryPreservingLive();
  check("重画：裸正文先发送也不能抢走手打前缀项的精确匹配", state.items.length === 2 && state.items.includes(bare));

  resetChain();
  const active = state.activeAssistant = { role: "assistant" };
  app.handleEvent({ ...frame("elsewhere"), sessionId: "other" });
  check("其他会话的回显不进入本页，不中断当前回答", state.items.length === 0 && state.activeAssistant === active);
}

// G：出站→乐观回显→转送→入站完成：POST 响应丢失但回显已确认时，失败路径不误删气泡、不回填草稿。
{
  resetChain();
  state.commands = [];
  state.commandsAt = Date.now();
  state.images = [];
  state.docs = [];
  state.streaming = false;
  state.peeking = false;
  state.sessionRowMissing = false;
  state.attachmentsByKey = new Map();
  state.draftsByKey = new Map();
  const input = node("prompt");
  input.value = "响应丢失重试";
  let releasePrompt;
  const promptSeen = new Promise((resolve) => { releasePrompt = resolve; });
  const posted = [];
  let rejectPrompt = null;
  globalThis.fetch = async (urlPath, opts = {}) => {
    const url = String(urlPath);
    if (url.includes("/prompt")) {
      posted.push(JSON.parse(opts.body).clientMessageId);
      if (posted.length > 1) throw new Error("offline");
      releasePrompt();
      return await new Promise((_resolve, reject) => { rejectPrompt = () => reject(new Error("network lost")); });
    }
    const body = url.includes("/commands") ? { commands: [] } : {};
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body), json: async () => body, blob: async () => new Blob([JSON.stringify(body)]) };
  };
  const sending = composer.send();
  await promptSeen;
  await new Promise((r) => setTimeout(r, 0));
  const opt = state.items.find((it) => it?.text === "响应丢失重试");
  check("链 G1 composer 出站先落本机乐观气泡并带 sessionId/待确认", Boolean(opt) && opt.pending === true && opt.sessionId === state.sessionId && input.value === "", JSON.stringify({ n: state.items.length, pending: opt?.pending, value: input.value }));
  app.handleEvent({ type: "user_message", text: "【pi:mailbox】 响应丢失重试", ts: new Date().toISOString(), source: "attach", entryId: "e-g1" });
  rejectPrompt();
  await sending;
  check("链 G2 回显已确认后 POST 响应丢失：不误删气泡、不回填草稿、不双显", state.items.length === 1 && opt.pending === false && opt.text === "响应丢失重试" && opt.entryId === "e-g1" && input.value === "" && userMsgs().length === 1, JSON.stringify({ n: state.items.length, pending: opt?.pending, text: opt?.text, value: input.value }));
  input.value = "响应丢失重试";
  await composer.send();
  check("链 G3 已回显但 POST 响应丢失后，同文新发送不能复用旧幂等键", posted.length === 2 && posted[1] && posted[0] && posted[0] !== posted[1]);
  check("链 G4 第二条没收到回显且发送失败，仍应还原草稿", input.value === "响应丢失重试" && state.items.length === 1);
  await composer.send();
  check("链 G5 未确认的失败重试仍复用第二条的幂等键", posted.length === 3 && posted[1] === posted[2]);

  resetChain();
  input.value = "带附件";
  state.docs = [{ name: "sample.txt", path: "/tmp/sample.txt" }];
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (!String(url).includes("/prompt")) return fetchBefore(url, opts);
    app.handleEvent({ type: "user_message", text: MAILBOX_ECHO_PREFIX + JSON.parse(opts.body).text,
      ts: new Date().toISOString(), source: "attach", entryId: "e-g6" });
    throw new Error("network lost");
  };
  await composer.send();
  check("链 G6 丢响应但已回显的附件不残留在下一条消息中",
    state.items.length === 1 && state.items[0].entryId === "e-g6" && state.docs.length === 0 && !input.value);
  check("链 G7 回显不能代替响应宣告正在生成", !state.streaming);

  resetChain();
  input.value = "已切换";
  const otherDoc = { name: "other.txt", path: "/tmp/other.txt" };
  globalThis.fetch = async (url, opts) => {
    if (!String(url).includes("/prompt")) return fetchBefore(url, opts);
    app.handleEvent({ type: "user_message", text: "已切换", ts: new Date().toISOString(), entryId: "e-g8" });
    resetChain("other-session");
    input.value = "下一句";
    state.docs = [otherDoc];
    throw new Error("network lost");
  };
  await composer.send();
  check("链 G8 回显后切换会话才丢响应，不破坏新会话草稿和附件",
    state.draftKey === "other-session" && state.docs[0] === otherDoc && input.value === "下一句");
  resetChain("queue-source");
  input.value = "排队";
  state.docs = [{ name: "queued.txt", path: "/tmp/queued.txt" }];
  globalThis.fetch = async (url, opts) => {
    if (!String(url).includes("/prompt")) return fetchBefore(url, opts);
    resetChain("other-session");
    state.docs = [otherDoc];
    return { ok: true, text: async () => JSON.stringify({ disposition: "queued" }) };
  };
  await composer.send();
  check("链 G9 切走后收到排队回执，附件仍登记在发送会话，不清新会话",
    state.queuedAttachments.get("queue-source")?.[0]?.docs[0]?.name === "queued.txt" &&
    state.docs[0] === otherDoc && state.draftKey === "other-session" && !state.streaming);
  globalThis.fetch = fetchBefore;
}

console.log(failures === 0 ? "\nWEB-ECHO: OK" : `\nWEB-ECHO: ${failures} FAIL`);
process.exit(failures === 0 ? 0 : 1);
