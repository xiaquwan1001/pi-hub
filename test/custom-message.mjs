#!/usr/bin/env node
/**
 * W2b（D31 简单重设计）：自定义消息通知默认纯文本详情。
 * 覆盖来源校验（display/id/customType/content/重复/活动树/换叶/隐藏父/根回滚）、
 * 历史（文件+live+get_messages 回落）、实时（LiveSession）、attach、线级 details 哨兵、
 * 搜索/导出/只读子页不扩大、普通同文消息不误伤、页面纯文本渲染无 Markdown。
 */
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.join(HERE, "..");
const TMP_BASE = path.join(HUB, ".tmp-tests");
fs.mkdirSync(TMP_BASE, { recursive: true });
const tmp = fs.mkdtempSync(path.join(TMP_BASE, "custom-message-"));
const SESSIONS = path.join(tmp, "sessions");
fs.mkdirSync(SESSIONS, { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
process.env.PI_CODING_AGENT_DIR = path.join(tmp, "agent");
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;

let failures = 0;
let pass = 0;
function check(name, ok, detail = "") {
  if (ok) { pass++; console.log(`PASS ${name}`); }
  else { failures++; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}
const TS = "2026-01-01T00:00:00.000Z";
const DETAIL = "DETAIL_SENTINEL_W2B";
const DATA = "DATA_SENTINEL_W2B";
const TYPE = "CUSTOMTYPE_SENTINEL_W2B";
const HIDDEN = "HIDDEN_SENTINEL_W2B";
const OLD = "OLD_BRANCH_SENTINEL_W2B";
const ROLE = "ROLE_CUSTOM_SENTINEL_W2B";
const PARTIAL = "PARTIAL_BLOCK_SENTINEL_W2B";
const record = (o) => JSON.stringify(o);
const msg = (id, parentId, role, text) => ({
  type: "message", id, parentId, timestamp: TS,
  message: { role, content: [{ type: "text", text }], ...(role === "assistant" ? { stopReason: "stop" } : {}) },
});
const custom = (id, parentId, content, extra = {}) => ({
  type: "custom_message", id, parentId, timestamp: TS, customType: extra.customType ?? TYPE,
  display: "display" in extra ? extra.display : true, content, details: { note: DETAIL }, ...(extra.more || {}),
});

// ---------- 1) 历史树投影 + 来源规则 ----------
const mainId = "s-custom-main";
const mainFile = path.join(SESSIONS, "custom-main.jsonl");
const cMissing = custom("c_missing", "c_false", HIDDEN + "_MISSING");
delete cMissing.display;
const cUnknown = custom("c_unknown", "dup", "未知");
cUnknown.type = "weird_unknown";
const chain = [
  { type: "session", id: mainId, cwd: tmp, timestamp: TS },
  msg("u1", null, "user", "同一句话"),
  msg("a1", "u1", "assistant", "答一"),
  custom("c1", "a1", [{ type: "text", text: "**粗体**\n第一行" }, { type: "text", text: "<b>二</b>" }]),
  custom("c_false", "c1", "隐藏假", { display: false }),
  cMissing,
  custom("c_string", "c_missing", HIDDEN + "_STRING", { display: "true" }),
  custom("c_num", "c_string", HIDDEN + "_NUM", { display: 1 }),
  custom("c_bad_type", "c_num", HIDDEN + "_EMPTYTYPE", { customType: "" }),
  custom("c_bad_content", "c_bad_type", [{ type: "image", data: "x" }, { type: "text", text: PARTIAL }]),
  custom("c_parent_hidden", "c_bad_content", HIDDEN + "_PARENT", { display: false }),
  custom("c_child", "c_parent_hidden", "子通知"),
  { type: "custom", id: "acct1", parentId: "c_child", timestamp: TS, customType: "pi-note", data: { note: DATA } },
  { type: "message", id: "role_custom", parentId: "acct1", timestamp: TS, message: { role: "custom", customType: TYPE, display: true, content: [{ type: "text", text: ROLE }], details: { note: DETAIL } } },
  { id: "dup", parentId: "role_custom", type: "custom_message", timestamp: TS, customType: TYPE, display: true, content: "重复甲", details: { note: DETAIL } },
  { id: "dup", parentId: "role_custom", type: "custom_message", timestamp: TS, customType: TYPE, display: true, content: "重复乙", details: { note: DETAIL } },
  cUnknown,
  custom("c_old", "a1", OLD), // 旧分支（最后一条后还有活动叶，故不在活动路径）
  custom("c_final", "dup", "活动尾通知"),
];
fs.writeFileSync(mainFile, `${chain.map(record).join("\n")}\n`);

const idx = await import("../src/sessions-index.mjs");
const { readHistory, activeHistoryMessages, treeLandingOf, parseSearchSegments, readFilePreview, buildMarks, sanitizeTreeEntryForWire } = idx;
const history = readHistory(mainFile);
const histIds = history.map((m) => m.entryId);
check("历史投影只含符合条件的 custom_message（c1/c_child/c_final）且普通消息保留", JSON.stringify(histIds) === JSON.stringify(["u1", "a1", "c1", "c_child", "c_final"]), JSON.stringify(histIds));
const c1 = history.find((m) => m.entryId === "c1");
check("custom 历史投影 role=custom、纯文本块按换行拼接", c1?.role === "custom" && c1?.text === "**粗体**\n第一行\n<b>二</b>", JSON.stringify(c1));
check("历史 custom 形状只带协议既有字段：无 details/customType/display/content/blocks 内容", Boolean(c1) && c1.details === undefined && c1.customType === undefined && c1.display === undefined && c1.content === undefined && Array.isArray(c1.blocks) && c1.blocks.length === 0 && c1.thinking === "" && c1.toolCalls.length === 0);
for (const bad of ["c_false", "c_missing", "c_string", "c_num", "c_bad_type", "c_bad_content", "c_parent_hidden", "dup", "c_unknown", "c_old", "acct1", "role_custom"]) {
  check(`不展示不合格条目 ${bad}`, !history.some((m) => m.entryId === bad));
}
check("隐藏父后的合法子通知仍展示（c_child）", history.some((m) => m.entryId === "c_child" && m.text === "子通知"));
check("线级历史响应不含 details/data/customType/隐藏哨兵", !JSON.stringify(history).includes(DETAIL) && !JSON.stringify(history).includes(DATA) && !JSON.stringify(history).includes(TYPE) && !JSON.stringify(history).includes(HIDDEN) && !JSON.stringify(history).includes(OLD) && !JSON.stringify(history).includes(ROLE) && !JSON.stringify(history).includes(PARTIAL));
check("树换叶：旧分支/非活动叶不混入", activeHistoryMessages([
  msg("u1", null, "user", "q"), msg("a1", "u1", "assistant", "a"),
  custom("c_new", "a1", "新叶通知"), custom("c_old2", "a1", OLD),
], "c_old2").every((m) => m.entryId !== "c_new") && activeHistoryMessages([
  msg("u1", null, "user", "q"), msg("a1", "u1", "assistant", "a"),
  custom("c_new", "a1", "新叶通知"), custom("c_old2", "a1", OLD),
], "c_new").some((m) => m.entryId === "c_new"));
check("根回滚（leafId=null）不返回 custom", activeHistoryMessages([msg("u1", null, "user", "q"), custom("c_root", "u1", "根通知")], null).length === 0);
check("custom_message ⇒ before，真实 parentId=null 合法", treeLandingOf({ type: "custom_message", id: "c_root", parentId: null }) === "before");
check("搜索不扩大：parseSearchSegments 不含 custom 文本", !JSON.stringify(parseSearchSegments(fs.readFileSync(mainFile, "utf8"))).includes("粗体"));
check("标题/预览不取 custom 文本", readFilePreview(mainFile) === "同一句话");
check("刻度不新增 custom 刻度", buildMarks(history).every((m) => m.entryId !== "c1" && m.entryId !== "c_final"));
check("sanitizeTreeEntryForWire：custom_message 去 details/customType/display/data，content 仅纯文本", (() => {
  const out = sanitizeTreeEntryForWire({ type: "custom_message", id: "x", parentId: null, customType: TYPE, display: true, details: DETAIL, data: DATA, content: "纯文本" });
  return out.content === "纯文本" && !("details" in out) && !("customType" in out) && !("display" in out) && !("data" in out);
})());
check("sanitizeTreeEntryForWire：坏块不返回未选块/原始 entry", (() => {
  const out = sanitizeTreeEntryForWire({ type: "custom_message", id: "x", content: [{ type: "image", data: "img" }, { type: "text", text: PARTIAL }], details: DETAIL });
  return !("content" in out) && !JSON.stringify(out).includes(PARTIAL) && !JSON.stringify(out).includes(DETAIL);
})());

// ---------- 2) HTTP 线级：/history、/entries、live get_entries / get_messages 回落 / 根回滚 ----------
const { createHubServer } = await import("../src/server.mjs");
const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
const addr = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${addr.port}`;
const auth = { authorization: `Bearer ${hub.token}` };
const getJson = async (p) => {
  const res = await fetch(`${base}${p}`, { headers: auth });
  return { status: res.status, text: await res.text() };
};
try {
  const hres = await getJson(`/v1/sessions/${mainId}/history?limit=0`);
  check("/history HTTP 200 且线级不含 details/data/customType 哨兵", hres.status === 200 && !hres.text.includes(DETAIL) && !hres.text.includes(DATA) && !hres.text.includes(TYPE) && !hres.text.includes(HIDDEN) && !hres.text.includes(OLD));
  const hbody = JSON.parse(hres.text);
  check("/history HTTP 含 c1/c_child/c_final 纯文本", hbody.messages.find((m) => m.entryId === "c1")?.text === "**粗体**\n第一行\n<b>二</b>" && hbody.messages.some((m) => m.entryId === "c_final"));
  const eres = await getJson(`/v1/sessions/${mainId}/entries`);
  const ebody = JSON.parse(eres.text);
  check("/entries HTTP 收窄：无 details/data/customType 哨兵，custom_message content 为纯文本", eres.status === 200 && !eres.text.includes(DETAIL) && !eres.text.includes(DATA) && !eres.text.includes(TYPE) && ebody.entries.find((e) => e.id === "c1")?.content === "**粗体**\n第一行\n<b>二</b>" && !("details" in ebody.entries.find((e) => e.id === "c1")) && !("customType" in ebody.entries.find((e) => e.id === "c1")));
  // fake live：get_entries 活动树投影（含根回滚 leafId=null） + get_messages 回落
  const liveId = "s-custom-live-http";
  const entries = [
    msg("u1", null, "user", "问"),
    msg("a1", "u1", "assistant", "答"),
    custom("cl1", "a1", "实时历史通知"),
    { type: "custom", id: "acct", parentId: "cl1", timestamp: TS, customType: "x", data: { note: DATA } },
  ];
  const fakeLive = (leafId, rpcMessages = []) => ({
    id: liveId, closed: false, sessionFile: null, mode: null,
    snapshot: () => ({ id: liveId, status: "idle" }),
    subscribe: () => () => {},
    stop() {},
    async command(name) {
      if (name === "get_entries") return { entries, leafId };
      if (name === "get_messages") return { messages: rpcMessages };
      return {};
    },
  });
  hub.registry.live.set(liveId, fakeLive("acct"));
  const lres = await getJson(`/v1/sessions/${liveId}/history?limit=0`);
  const lbody = JSON.parse(lres.text);
  check("live /history 走 get_entries 活动树并投影 custom_message", lres.status === 200 && lbody.messages.some((m) => m.entryId === "cl1" && m.text === "实时历史通知") && !lres.text.includes(DETAIL) && !lres.text.includes(DATA));
  hub.registry.live.set(liveId, fakeLive(null, [{ role: "custom", customType: TYPE, display: true, content: "GET_MESSAGES_FALLBACK", details: { note: DETAIL }, timestamp: Date.now() }]));
  const rootRes = await getJson(`/v1/sessions/${liveId}/history?limit=0`);
  const rootBody = JSON.parse(rootRes.text);
  check("根回滚（leafId=null 且 entries 非空）不回落旧分支/custom", rootRes.status === 200 && rootBody.messages.length === 0 && !rootRes.text.includes("GET_MESSAGES_FALLBACK"));
  hub.registry.live.delete(liveId);
  const fbId = "s-custom-fallback";
  const fbLive = {
    id: fbId, closed: false, sessionFile: null,
    snapshot: () => ({ id: fbId, status: "idle" }),
    subscribe: () => () => {},
    stop() {},
    async command(name) {
      if (name === "get_entries") return { entries: [msg("u1", null, "user", "问"), msg("a1", "u1", "assistant", "答")], leafId: "a1" };
      if (name === "get_messages") return { messages: [{ role: "custom", customType: TYPE, display: true, content: "GET_MESSAGES_FALLBACK", details: { note: DETAIL }, timestamp: Date.now() }] };
      return {};
    },
  };
  hub.registry.live.set(fbId, fbLive);
  const fbRes = await getJson(`/v1/sessions/${fbId}/history?limit=0`);
  check("get_messages 回落的 role custom 不新增展示", fbRes.status === 200 && !JSON.parse(fbRes.text).messages.some((m) => m.role === "custom") && !fbRes.text.includes("GET_MESSAGES_FALLBACK") && !fbRes.text.includes(DETAIL));
  hub.registry.live.delete(fbId);
  // 根回滚：真实 POST /command /tree <root custom_message>（parentId=null）→ landing=before/leafId=null/纯文本
  const rootId = "s-custom-root-tree";
  const rootEntry = { type: "custom_message", id: "croot", parentId: null, timestamp: TS, customType: TYPE, display: true, content: "根通知", details: { note: DETAIL }, data: { note: DATA } };
  let rootLeaf = "croot";
  const rootSession = {
    id: rootId, closed: false, sessionFile: null,
    snapshot: () => ({ id: rootId, status: "idle", isStreaming: false, isCompacting: false }),
    subscribe: () => () => {}, stop() {}, resetRing() {},
    async command(name, payload) {
      if (name === "get_entries") return { entries: [rootEntry], leafId: rootLeaf };
      if (name === "get_commands") return { commands: [{ name: "hub-rewind" }] };
      if (name === "prompt" && String(payload?.message ?? "") === "/hub-rewind croot") { rootLeaf = null; return { disposition: "handled" }; }
      return {};
    },
  };
  hub.registry.live.set(rootId, rootSession);
  const treeRes = await fetch(`${base}/v1/sessions/${rootId}/command`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ text: "/tree croot" }) });
  const treeBody = await treeRes.json();
  check("/tree 根 custom_message：landing=before、leafId=null、text 纯文本、无 details 哨兵", treeRes.status === 200 && treeBody.landing === "before" && treeBody.leafId === null && treeBody.text === "根通知" && !JSON.stringify(treeBody).includes(DETAIL) && !JSON.stringify(treeBody).includes(DATA));
  const treeHist = await getJson(`/v1/sessions/${rootId}/history?limit=0`);
  check("根回滚后 /history 为空（不回落旧分支）", treeHist.status === 200 && JSON.parse(treeHist.text).messages.length === 0);
  hub.registry.live.delete(rootId);
} finally {
  await hub.close?.();
}

// ---------- 3) 实时 LiveSession（活动树校验 / 事件正文不采信 / 截短帧忽略 / 同文普通消息不误伤） ----------
const { LiveSession, normalizeEvent } = await import("../src/pi-session.mjs");
const liveFile = path.join(tmp, "live.jsonl");
fs.writeFileSync(liveFile, `${record({ type: "session", id: "s-live", cwd: tmp, timestamp: TS })}\n${record(msg("u1", null, "user", "问"))}\n${record(msg("a1", "u1", "assistant", "答"))}\n`);
const live = new LiveSession({ id: "s-live", cwd: tmp, sessionFile: liveFile, noToken: true, log: () => {} });
const feed = (x) => live.onStdout(`${JSON.stringify(x)}\n`);
const liveCustomEvents = () => live.ring.filter((e) => e.type === "user_message" && e.source === "custom_message");
const appendLive = (rec) => fs.appendFileSync(liveFile, `${record(rec)}\n`);
const cLive = custom("clive", "a1", "树里的实时正文");
appendLive(cLive);
feed({ type: "entry_appended", entry: { ...cLive, content: "EVENT_BODY_SENTINEL", details: { note: DETAIL }, customType: TYPE } });
check("实时 entry_appended 触发活动树投影（不采信事件正文/details）", liveCustomEvents().length === 1 && liveCustomEvents()[0].entryId === "clive" && liveCustomEvents()[0].text === "树里的实时正文" && !JSON.stringify(live.ring).includes("EVENT_BODY_SENTINEL") && !JSON.stringify(live.ring).includes(DETAIL) && !JSON.stringify(live.ring).includes(TYPE));
feed({ type: "entry_appended", entry: cLive });
check("同一条 custom_message 重复触发只发一次", liveCustomEvents().length === 1);
const cHiddenLive = custom("chidden", "clive", "不应展示", { display: false });
appendLive(cHiddenLive);
feed({ type: "entry_appended", entry: cHiddenLive });
check("实时 display:false 不发通知", liveCustomEvents().length === 1);
const cTrunc = custom("ctrunc", "chidden", "截短帧不应展示");
appendLive(cTrunc);
feed({ type: "entry_appended", entry: { type: "custom_message", id: "ctrunc", truncated: true } });
check("实时截短 entry_appended 帧不新增展示", liveCustomEvents().length === 1);
const cMsg = custom("cmsg", "ctrunc", "message_end 树投影正文");
appendLive(cMsg);
feed({ type: "message_start", message: { role: "custom", customType: TYPE, display: true, content: "EVENT_MSG_SENTINEL", details: { note: DETAIL } } });
feed({ type: "message_end", message: { role: "custom", customType: TYPE, display: true, content: "EVENT_MSG_SENTINEL", details: { note: DETAIL } } });
check("实时 message_start/end(role custom) 从活动树取正文且只发一次", liveCustomEvents().length === 2 && liveCustomEvents().at(-1).entryId === "cmsg" && liveCustomEvents().at(-1).text === "message_end 树投影正文" && !JSON.stringify(live.ring).includes("EVENT_MSG_SENTINEL") && !JSON.stringify(live.ring).includes(DETAIL));
// role custom 无树项
const bareFile = path.join(tmp, "bare.jsonl");
fs.writeFileSync(bareFile, `${record({ type: "session", id: "s-bare", cwd: tmp, timestamp: TS })}\n`);
const bareLive = new LiveSession({ id: "s-bare", cwd: tmp, sessionFile: bareFile, noToken: true, log: () => {} });
bareLive.onStdout(`${JSON.stringify({ type: "message_start", message: { role: "custom", customType: TYPE, display: true, content: ROLE } })}\n${JSON.stringify({ type: "message_end", message: { role: "custom", customType: TYPE, display: true, content: ROLE } })}\n`);
check("role:\"custom\" 无树项（无 custom_message 条目）不发通知", bareLive.ring.filter((e) => e.type === "user_message" && e.source === "custom_message").length === 0);
check("normalizeEvent 对 message_end(role custom) 保持纯函数不产出事件", normalizeEvent({ type: "message_end", message: { role: "custom", content: ROLE, display: true } }).emit === null);
// 普通同文消息不误伤
const sameText = "同一句话";
const custSame = custom("csame", "cmsg", sameText);
appendLive(custSame);
feed({ type: "entry_appended", entry: custSame });
const userSame = msg("usame", "csame", "user", sameText);
appendLive(userSame);
feed({ type: "message_start", message: userSame.message });
feed({ type: "message_end", message: { ...userSame.message, timestamp: Date.now() } });
await new Promise((r) => setTimeout(r, 60));
const ordEv = live.ring.find((e) => e.type === "user_message" && !e.source && e.text === sameText);
check("普通同文消息仍按普通 user_message 发出（与 custom 通知各自独立）", Boolean(ordEv) && liveCustomEvents().some((e) => e.entryId === "csame" && e.text === sameText) && ordEv.source !== "custom_message");
check("事件线级无 details/customType 哨兵", !JSON.stringify(live.ring).includes(DETAIL) && !JSON.stringify(live.ring).includes(TYPE));

// ---------- 4) attach 实时 ----------
const { AttachedSession } = await import("../src/attached-session.mjs");
const { tryClaimOwner } = await import("pi-session-integrity/core");
const attachFile = path.join(tmp, "attach.jsonl");
fs.writeFileSync(attachFile, `${record({ type: "session", id: "s-attach", cwd: tmp, timestamp: TS })}\n${record(msg("u1", null, "user", "问"))}\n${record(msg("a1", "u1", "assistant", "答"))}\n`);
const claim = tryClaimOwner(attachFile, { pid: process.pid, cwd: tmp, token: "fixture" }, { agentDir: process.env.PI_CODING_AGENT_DIR });
assert.equal(claim.ok, true, `claim owner: ${claim.reason ?? "?"}`);
const attached = new AttachedSession({ id: "s-attach", cwd: tmp, sessionFile: attachFile, owner: claim.owner, log: () => {} });
await attached.start();
const appendAttach = (rec) => fs.appendFileSync(attachFile, `${record(rec)}\n`);
const waitFor = async (fn, ms = 2500) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
};
const attCustom = () => attached.ring.filter((e) => e.type === "user_message" && e.source === "custom_message");
appendAttach(custom("cat1", "a1", [{ type: "text", text: "attach 通知" }]));
check("attach 实时落盘 custom_message 默认展示", await waitFor(() => attCustom().length === 1) && attCustom()[0].entryId === "cat1" && attCustom()[0].text === "attach 通知" && !JSON.stringify(attached.ring).includes(DETAIL) && !JSON.stringify(attached.ring).includes(TYPE));
appendAttach(custom("cat2", "cat1", "隐藏", { display: false }));
appendAttach(msg("uatt", "cat2", "user", "attach 普通同文"));
check("attach 普通同文消息仍发普通 user_message", await waitFor(() => attached.ring.some((e) => e.type === "user_message" && e.source === "attach" && e.text === "attach 普通同文")) && attCustom().length === 1);
attached.stop();

// ---------- 5) 导出/只读子页/搜索不扩大 ----------
const { buildSessionExportText } = await import("../src/session-export.mjs");
const exportMsgs = readHistory(mainFile);
const md = buildSessionExportText("md", { snap: { name: "n", cwd: tmp }, sessionId: mainId, messages: exportMsgs });
const txt = buildSessionExportText("txt", { snap: { name: "n", cwd: tmp }, sessionId: mainId, messages: exportMsgs });
check("md/txt 导出不扩大到 custom 正文/内部字段", !md.includes("粗体") && !txt.includes("粗体") && !md.includes(DETAIL) && !txt.includes(DATA) && md.includes("同一句话"));

// ---------- 6) Web：纯文本渲染无 Markdown + 同文普通消息区分 + 子页过滤 ----------
function createEl(id = "") {
  const el = {
    id, tagName: "DIV", style: { cssText: "" }, dataset: {}, attrs: {}, listeners: {}, children: [], parentElement: null,
    className: "", value: "", hidden: false, disabled: false, checked: false, rows: 1, files: [], scrollTop: 0, scrollHeight: 100, clientHeight: 100,
    classList: {
      add(...names) { const set = new Set(el.className.split(/\s+/).filter(Boolean)); for (const n of names) set.add(n); el.className = [...set].join(" "); },
      remove(...names) { const set = new Set(el.className.split(/\s+/).filter(Boolean)); for (const n of names) set.delete(n); el.className = [...set].join(" "); },
      toggle(name, force) { const on = force === undefined ? !el.classList.contains(name) : Boolean(force); if (on) el.classList.add(name); else el.classList.remove(name); return on; },
      contains: (name) => el.className.split(/\s+/).includes(name),
    },
    append(...kids) { for (const kid of kids) { if (!kid) continue; kid.parentElement = el; el.children.push(kid); } },
    appendChild(kid) { el.append(kid); return kid; },
    insertBefore(kid, ref) { kid.parentElement = el; const at = el.children.indexOf(ref); if (at < 0) el.children.push(kid); else el.children.splice(at, 0, kid); return kid; },
    remove() { const p = el.parentElement; if (p) { const i = p.children.indexOf(el); if (i >= 0) p.children.splice(i, 1); } el.parentElement = null; },
    setAttribute(name, value) { el.attrs[name] = String(value); }, removeAttribute(name) { delete el.attrs[name]; }, getAttribute: (name) => el.attrs[name] ?? null,
    addEventListener(type, fn) { (el.listeners[type] ??= []).push(fn); }, removeEventListener() {},
    querySelector: () => null, querySelectorAll: () => [], closest: () => null,
    getBoundingClientRect: () => ({ width: 100, height: 20, top: 0, left: 0, bottom: 20, right: 100 }),
    focus() {}, blur() {}, select() {}, click() {}, scrollIntoView() {},
    get nextElementSibling() { return null; },
    set textContent(value) { el._text = String(value ?? ""); el.children.length = 0; },
    get textContent() { return el._text ?? ""; },
    set innerHTML(value) { el._html = String(value ?? ""); },
    get innerHTML() { return el._html ?? ""; },
  };
  return el;
}
const nodes = new Map();
const node = (id) => { if (!nodes.has(id)) nodes.set(id, createEl(id)); return nodes.get(id); };
const memory = new Map();
const storage = { getItem: (k) => (memory.has(k) ? memory.get(k) : null), setItem: (k, v) => memory.set(k, String(v)), removeItem: (k) => memory.delete(k), clear: () => memory.clear() };
globalThis.localStorage = storage;
globalThis.sessionStorage = storage;
globalThis.document = {
  getElementById: (id) => node(id), createElement: () => createEl(), createTextNode: () => createEl(),
  createDocumentFragment: () => { const f = createEl(); f.isFragment = true; return f; },
  addEventListener() {}, removeEventListener() {}, body: createEl("body"), visibilityState: "visible",
  querySelector: () => null, querySelectorAll: () => [], documentElement: createEl("html"),
};
globalThis.window = { matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }), innerHeight: 900, innerWidth: 1400, addEventListener() {}, removeEventListener() {}, confirm: () => true, location: { href: "http://127.0.0.1/", origin: "http://127.0.0.1" }, localStorage: storage };
globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => "{}", headers: new Map() });
Object.defineProperty(globalThis, "navigator", { value: { clipboard: { writeText: async () => {} } }, configurable: true });
const Web = (rel) => import(pathToFileURL(path.join(HUB, "packages", "web", rel)).href);
const webState = await Web("state.js");
const mb = await Web("model-blocks.js");
const messages = await Web("messages.js");
const noop = () => {};
messages.link({ drawProgress: noop, progress: {}, progressInvalidate: noop, scheduleProgress: noop, processFoldedNow: () => false, runMsgAction: noop });
const rawMarkdown = "**粗体** <b>raw</b>\n第二行 `code`";
const webItems = mb.blocksToItems([
  { role: "user", entryId: "wu1", text: "同一句话" },
  { role: "custom", entryId: "wc1", text: rawMarkdown },
  { role: "user", entryId: "wu2", text: "同一句话" },
]);
check("Web historyToItems：custom 通知纯文本保留原字符、普通同文消息独立", webItems.length === 3 && webItems[1].messageType === "custom_message" && webItems[1].entryId === "wc1" && webItems[1].text === rawMarkdown && webItems[0].messageType === undefined && webItems[2].messageType === undefined && webItems[0].text === webItems[2].text);
webState.state.items = webItems;
node("messages").textContent = "";
messages.appendItemEl(webItems[1]);
const customRefs = webItems[1].refs;
check("页面纯文本渲染：details 默认打开、正文走文本节点（无 Markdown/HTML 元素）", customRefs.sysTag?.open === true && customRefs.sysTagBody?.textContent === rawMarkdown && (customRefs.sysTagBody?.children?.length ?? 0) === 0 && !customRefs.sysTagBody?._html);
check("custom 通知隐藏用户气泡/复制编辑图钉（不新增复制/回填入口）", webItems[1].refs.bubble.hidden === true && webItems[1].refs.tools.hidden === true && webItems[1].el.className.includes("tagged"));
const childItems = mb.subagentChildItems([{ role: "user", entryId: "u", text: "问" }, { role: "custom", entryId: "c", text: "子页不应展示" }]);
check("只读子页（subagentChildItems）不展示 custom 通知", childItems.length === 1 && childItems[0].text === "问" && !childItems.some((it) => it.messageType === "custom_message"));
const { firstUserTextFromItems } = await Web("model-format.js");
check("标题首条用户发言跳过 custom 通知", firstUserTextFromItems(webItems) === "同一句话");
// 实时 custom 通知经 appendCustomNotice 走同一纯文本渲染 + entryId 去重
node("messages").textContent = "";
webState.state.items = webItems.slice();
const liveItem = messages.appendCustomNotice({ type: "user_message", source: "custom_message", entryId: "wc2", text: "实时 **纯文本**", ts: TS });
check("Web 实时 custom 通知纯文本渲染（无 Markdown）", Boolean(liveItem) && liveItem.messageType === "custom_message" && liveItem.refs.sysTag?.open === true && liveItem.refs.sysTagBody?.textContent === "实时 **纯文本**" && (liveItem.refs.sysTagBody?.children?.length ?? 0) === 0);
check("Web 实时 custom 通知按 entryId 去重", messages.appendCustomNotice({ type: "user_message", source: "custom_message", entryId: "wc2", text: "重复" }) === null && webState.state.items.filter((it) => it.entryId === "wc2").length === 1);
check("Web 实时 custom 缺 entryId 不展示", messages.appendCustomNotice({ type: "user_message", source: "custom_message", text: "无 ID" }) === null);

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
console.log(failures ? `\nCUSTOM-MESSAGE: FAIL (${failures})` : `\nCUSTOM-MESSAGE: OK（${pass} 条断言）`);
process.exit(failures ? 1 : 0);
