#!/usr/bin/env node
/**
 * R9（user-todo-20261222）server 侧契约：**已发送但 AI 未响应的用户消息也有正式 entryId**。
 *
 * 覆盖：
 *  P1 解析竞态：`message_start(user)` 只推进 turnIndex；`message_end(user)` 后 pi 才把条目落盘 ⇒
 *     `user_message` 缓冲后续事件、短重试读会话文件尾窗拿到正式 entryId，且**先于 assistant 事件**、
 *     同一条 user 只发一次；
 *  P2 正常响应不回归（记录已在文件里 ⇒ 同帧序 + entryId）；
 *  P3 超时降级：文件一直没落盘 ⇒ 超时后发不带 entryId 的旧形状 `user_message` 并冲刷缓冲（不阻塞）；
 *  P4 无 assistant 尾条：abort / gateway error / 仅 user 尾条时 user_message 仍带 entryId；
 *  P5 断流/退出：挂起中的 user_message 在 stop 时降级释放、不丢事件（顺序 user → assistant → closed）；
 *  P6 attach tail：`source:"attach"` 的 user_message 带已有 `rec.id` 作 entryId（缺 id 旧格式不伪造）；
 *  P7 `/history` 底层（readHistory / activeHistoryMessages）：尾条只有 user、没有 assistant 也带 entryId；
 *  P8 `/tree <userEntryId>` 语义锚点：user 条目落点 `before`（leaf=parentId），旧分支数据不丢（配合
 *     `test/rewind-tree.mjs` / `test/rewind-any-point.mjs` 的 HTTP 路由回归）。
 *
 * `--selftest` 阴性控制：复制 `src/` 做两种坏实现，子进程重跑本测试必须红：
 *   ① 去掉 entryId 解析（解析恒 null）；② 去掉 `message_end(user)` 发点（message_end 不再产出 user_message）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.join(HERE, "..");
const SELFTEST = process.argv.includes("--selftest") && !process.env.R9_CHILD;
const SRC_ROOT = process.env.R9_SRC ? path.resolve(process.env.R9_SRC) : path.join(HUB, "src");
const SELFTEST_SRC_ROOT = process.env.R9_CHILD ? SRC_ROOT : null;

const TMP_BASE = path.join(HUB, ".tmp-tests");
fs.mkdirSync(TMP_BASE, { recursive: true });
const tmp = fs.mkdtempSync(path.join(TMP_BASE, "user-message-entryid-"));
for (const d of ["config", "uploads", "sessions", "runs", "agent"]) fs.mkdirSync(path.join(tmp, d), { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = path.join(tmp, "sessions");
process.env.PI_SUBAGENT_RUNS_DIR = path.join(tmp, "runs");
process.env.PI_HUB_AGENT_DIR = path.join(tmp, "agent");
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;

const SRC_URL = (rel) => pathToFileURL(path.join(SRC_ROOT, rel)).href;
const { LiveSession } = await import(SRC_URL("pi-session.mjs"));
const { findUserMessageEntryId, readHistory, activeHistoryMessages, treeLandingOf } = await import(SRC_URL("sessions-index.mjs"));
const { AttachedSession } = await import(SRC_URL("attached-session.mjs"));
const core = await import("pi-session-integrity/core");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok || !detail ? "" : ` — ${detail}`}`);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await sleep(10);
  }
  return false;
}

const TS = 1_700_000_000_000;
const tsIso = (ms = TS) => new Date(ms).toISOString();
let seq = 0;
function makeFile(extra = [], { withSession = true } = {}) {
  const file = path.join(tmp, "sessions", `r9-${++seq}.jsonl`);
  const lines = [];
  if (withSession) lines.push({ type: "session", id: `s-${seq}`, cwd: tmp, timestamp: tsIso() });
  for (const rec of extra) lines.push(rec);
  fs.writeFileSync(file, `${lines.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
  return file;
}
const userRec = (id, text, tsMs = TS, parentId = null) => ({
  type: "message",
  id,
  parentId,
  timestamp: tsIso(tsMs),
  message: { role: "user", content: [{ type: "text", text }], timestamp: tsMs },
});
const userEvents = (text, tsMs = TS) => [
  { type: "message_start", message: { role: "user", content: [{ type: "text", text }], timestamp: tsMs } },
  { type: "message_end", message: { role: "user", content: [{ type: "text", text }], timestamp: tsMs } },
];
const assistantEvents = (text, tsMs = TS) => [
  { type: "message_start", message: { role: "assistant", content: [{ type: "text", text }], timestamp: tsMs } },
  { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text } },
  { type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], timestamp: tsMs, stopReason: "end_turn" } },
];
const feed = (session, recs) => {
  for (const rec of recs) session.onStdout(`${JSON.stringify(rec)}\n`);
};
assistantEvents; // (kept for readability in comments)

function makeSession(file, opts = {}) {
  return new LiveSession({
    id: `r9-live-${seq}`,
    cwd: tmp,
    sessionFile: file,
    log: () => {},
    noToken: true,
    userEntryIdTimeoutMs: 120,
    userEntryIdRetryMs: 10,
    ...opts,
  });
}

try {
  // ---------- P1 解析竞态 + 顺序 + 无重复 ----------
  {
    const file = makeFile();
    const session = makeSession(file);
    feed(session, [...userEvents("竞态提问"), ...assistantEvents("竞态回答")]);
    check("P1 message_start(user) 单独不发 user_message、解析期间 assistant 事件被缓冲保序", session.ring.every((e) => e.type !== "user_message" && e.type !== "assistant_start"), JSON.stringify(session.ring.map((e) => e.type)));
    // pi 落盘：message_end(user) 事件之后才 append 会话文件（这里延迟写入模拟竞态）
    await sleep(25);
    fs.appendFileSync(file, `${JSON.stringify(userRec("u-race-1", "竞态提问"))}\n`, "utf8");
    const got = await waitFor(() => session.ring.some((e) => e.type === "user_message"));
    check("P1 竞态下短重试解析到正式 entryId 并放出 user_message", got && session.ring.find((e) => e.type === "user_message")?.entryId === "u-race-1", JSON.stringify(session.ring.filter((e) => e.type === "user_message")));
    const types = session.ring.map((e) => e.type);
    const ui = types.indexOf("user_message");
    const ai = types.indexOf("assistant_start");
    const am = types.indexOf("assistant_message");
    check("P1 顺序：user_message 先于 assistant_start/assistant_message", ui >= 0 && ai > ui && am > ai, JSON.stringify(types));
    check("P1 同一条 user 只发一次 user_message", types.filter((t) => t === "user_message").length === 1, JSON.stringify(types));
    const amEv = session.ring.find((e) => e.type === "assistant_message");
    check("P1 turnIndex 仍由 message_start(user) 推进（assistant 落在轮 1）", amEv?.turnIndex === 1, JSON.stringify(amEv && { t: amEv.turnIndex, m: amEv.messageIndex }));
  }

  // ---------- P2 正常响应不回归 ----------
  {
    const file = makeFile([userRec("u-normal", "正常提问")]);
    const session = makeSession(file);
    feed(session, [...userEvents("正常提问"), ...assistantEvents("正常回答")]);
    const types = session.ring.map((e) => e.type);
    const uEv = session.ring.find((e) => e.type === "user_message");
    check("P2 正常响应：user_message 带 entryId 且先于 assistant", uEv?.entryId === "u-normal" && types.indexOf("user_message") < types.indexOf("assistant_start"), JSON.stringify(types));
    check("P2 正常响应：assistant_message 仍照常到达且只一条 user_message", session.ring.some((e) => e.type === "assistant_message" && e.text === "正常回答") && types.filter((t) => t === "user_message").length === 1, JSON.stringify(types));
  }

  // ---------- P3 超时降级（不阻塞） ----------
  {
    const file = makeFile(); // 文件一直没写该 user 条目
    const session = makeSession(file, { userEntryIdTimeoutMs: 40, userEntryIdRetryMs: 10 });
    feed(session, [...userEvents("永不落盘"), ...assistantEvents("仍要回答")]);
    const got = await waitFor(() => session.ring.some((e) => e.type === "assistant_message"), 1200);
    const uEv = session.ring.find((e) => e.type === "user_message");
    const types = session.ring.map((e) => e.type);
    check("P3 超时降级：user_message 仍发出且不带 entryId（旧形状、不伪造）", Boolean(uEv) && !Object.prototype.hasOwnProperty.call(uEv, "entryId"), JSON.stringify(uEv));
    check("P3 超时降级不阻塞后续事件且保序", got && types.indexOf("user_message") < types.indexOf("assistant_start") && types.indexOf("assistant_start") < types.indexOf("assistant_message"), JSON.stringify(types));
  }

  // ---------- P4 abort / error / 仅 user 尾条 ----------
  {
    const file = makeFile([userRec("u-abort", "被中断的提问")]);
    const session = makeSession(file);
    feed(session, [...userEvents("被中断的提问"), { type: "agent_settled", aborted: true }]);
    const uEv = session.ring.find((e) => e.type === "user_message");
    const types = session.ring.map((e) => e.type);
    check("P4 abort（无 assistant）：user_message 带 entryId 且先于 settled", uEv?.entryId === "u-abort" && types.indexOf("user_message") < types.indexOf("settled"), JSON.stringify(types));
  }
  {
    const file = makeFile([userRec("u-err", "网关断流提问")]);
    const session = makeSession(file);
    feed(session, [
      ...userEvents("网关断流提问"),
      { type: "message_start", message: { role: "assistant", content: [], timestamp: TS } },
      { type: "message_update", assistantMessageEvent: { type: "error", error: { message: "gateway closed" } } },
      { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "" }], timestamp: TS, stopReason: "error", errorMessage: "gateway closed" } },
      { type: "agent_settled", aborted: false },
    ]);
    const uEv = session.ring.find((e) => e.type === "user_message");
    const types = session.ring.map((e) => e.type);
    check("P4 error/网关断流：user_message 带 entryId 且先于 error/assistant_message", uEv?.entryId === "u-err" && types.indexOf("user_message") < types.indexOf("error") && types.indexOf("error") < types.indexOf("assistant_message"), JSON.stringify(types));
    check("P4 error 轮仍有 assistant_message(error) 收尾", session.ring.find((e) => e.type === "assistant_message")?.stopReason === "error", JSON.stringify(session.ring.find((e) => e.type === "assistant_message")));
  }
  {
    const file = makeFile([userRec("u-only", "只有提问没有回答")]);
    const history = readHistory(file);
    const entries = [{ type: "message", id: "u-only", parentId: null, timestamp: tsIso(), message: { role: "user", content: [{ type: "text", text: "只有提问没有回答" }], timestamp: TS } }];
    const active = activeHistoryMessages(entries, "u-only");
    check("/history 尾条只有 user、无 assistant ⇒ readHistory 仍带 entryId", history.length === 1 && history[0].role === "user" && history[0].entryId === "u-only", JSON.stringify(history));
    check("/history 活动路径尾条只有 user ⇒ activeHistoryMessages 仍带 entryId", active.length === 1 && active[0].entryId === "u-only", JSON.stringify(active));
  }

  // ---------- P5 断流/退出：挂起的 user_message 不丢 ----------
  {
    const file = makeFile();
    const session = makeSession(file, { userEntryIdTimeoutMs: 5000, userEntryIdRetryMs: 50 });
    feed(session, [...userEvents("断流提问"), { type: "message_start", message: { role: "assistant", content: [], timestamp: TS } }]);
    check("P5 前提：解析挂起中（尚未 emit user_message/assistant_start）", session.ring.length === 0, JSON.stringify(session.ring.map((e) => e.type)));
    session.stop("exit:1");
    const types = session.ring.map((e) => e.type);
    check("P5 stop/断流时挂起 user_message 降级释放并冲刷缓冲（user → assistant_start → closed）", types[0] === "user_message" && types[1] === "assistant_start" && types[2] === "closed", JSON.stringify(types));
    check("P5 降级释放的 user_message 不伪造 entryId", !Object.prototype.hasOwnProperty.call(session.ring[0] ?? {}, "entryId"), JSON.stringify(session.ring[0]));
  }

  // ---------- P6 attach tail：带 rec.id ----------
  {
    const file = makeFile([userRec("m-seed", "种子")], { withSession: true });
    const claim = core.tryClaimOwner(file, { pid: process.pid, cwd: tmp, token: "fixture" }, { agentDir: process.env.PI_HUB_AGENT_DIR });
    if (!claim.ok) throw new Error(`owner claim failed: ${claim.reason}`);
    const session = new AttachedSession({ id: "r9-attach", cwd: tmp, sessionFile: file, owner: claim.owner, log: () => {} });
    try {
      await session.start();
      fs.appendFileSync(file, `${JSON.stringify(userRec("m-attach-1", "桌面敲的"))}\n`, "utf8");
      await waitFor(() => session.ring.some((e) => e.type === "user_message" && e.text === "桌面敲的"), 2000);
      const ev = session.ring.find((e) => e.type === "user_message" && e.text === "桌面敲的");
      check("P6 attach tail user_message 带 recId 作 entryId（source 仍 attach）", ev?.entryId === "m-attach-1" && ev?.source === "attach", JSON.stringify(ev));
      // 老格式无 id 记录：不伪造 entryId，仍照旧发 user_message
      fs.appendFileSync(file, `${JSON.stringify({ type: "message", timestamp: tsIso(), message: { role: "user", content: [{ type: "text", text: "老格式无id" }], timestamp: TS + 5000 } })}\n`, "utf8");
      await waitFor(() => session.ring.some((e) => e.type === "user_message" && e.text === "老格式无id"), 2000);
      const legacy = session.ring.find((e) => e.type === "user_message" && e.text === "老格式无id");
      check("P6 attach 旧格式（无 rec.id）不伪造 entryId", Boolean(legacy) && !Object.prototype.hasOwnProperty.call(legacy, "entryId"), JSON.stringify(legacy));
    } finally {
      try { session.stop("test"); } catch { /* ignore */ }
    }
  }

  // ---------- P7 findUserMessageEntryId 纯函数（正/负） ----------
  {
    const file = makeFile([userRec("u-a", "同一句", TS), userRec("u-b", "另一句", TS + 1000)]);
    check("findUserMessageEntryId：按 timestamp 精确命中", findUserMessageEntryId(file, { text: "同一句", timestamp: TS }) === "u-a", String(findUserMessageEntryId(file, { text: "同一句", timestamp: TS })));
    check("findUserMessageEntryId：excludeIds 排除旧条目后返回 null（不误认旧消息）", findUserMessageEntryId(file, { text: "同一句", timestamp: TS, excludeIds: new Set(["u-a"]) }) === null);
    check("findUserMessageEntryId：文本/timestamp 不匹配 ⇒ null（不猜）", findUserMessageEntryId(file, { text: "同一句", timestamp: TS + 2000 }) === null);
    check("findUserMessageEntryId：文件不存在 ⇒ null", findUserMessageEntryId(path.join(tmp, "no-such.jsonl"), { text: "x" }) === null);
  }

  // ---------- P8 /tree 落点语义锚点（HTTP 路由回归由 rewind-tree/rewind-any-point 覆盖） ----------
  {
    const userEntry = { type: "message", id: "u-tree", parentId: "a-parent", message: { role: "user", content: [] } };
    check("P8 /tree <userEntryId> 落点 = before（leaf 移到 parentId，旧分支保留）", treeLandingOf(userEntry) === "before" && userEntry.parentId === "a-parent", String(treeLandingOf(userEntry)));
    const assistantEntry = { type: "message", id: "a-tree", parentId: "u-tree", message: { role: "assistant", content: [] } };
    check("P8 /tree <assistantEntryId> 落点 = at（非 user 仍 at，不回归）", treeLandingOf(assistantEntry) === "at", String(treeLandingOf(assistantEntry)));
  }
} catch (err) {
  failures++;
  console.log(`FAIL 抛错：${err?.stack ?? err}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures ? `\nUSER-MESSAGE-ENTRYID: FAIL (${failures})` : "\nUSER-MESSAGE-ENTRYID: OK");

// ---------- --selftest：坏实现必须判红 ----------
if (SELFTEST) {
  const base = path.join(TMP_BASE, `user-message-entryid-selftest-${process.pid}`);
  fs.rmSync(base, { recursive: true, force: true });
  fs.mkdirSync(base, { recursive: true });
  const copySrc = (tag) => {
    const dir = path.join(base, tag);
    fs.cpSync(path.join(HUB, "src"), dir, { recursive: true });
    return dir;
  };
  const runChild = (srcDir) => {
    const res = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
      encoding: "utf8",
      env: { ...process.env, R9_CHILD: "1", R9_SRC: srcDir },
    });
    return { status: res.status, out: `${res.stdout ?? ""}${res.stderr ?? ""}` };
  };
  const patch = (srcDir, from, to) => {
    const file = path.join(srcDir, "pi-session.mjs");
    const src = fs.readFileSync(file, "utf8");
    if (!src.includes(from)) throw new Error(`selftest 变异没命中：${JSON.stringify(from)}`);
    fs.writeFileSync(file, src.replace(from, to));
  };
  let selftestBad = 0;
  // ① 去掉 entryId 解析：解析恒 null ⇒ P1/P2/P4 必红
  const noEntry = copySrc("no-entryid");
  patch(noEntry, "entryId = findUserMessageEntryId(", "entryId = null && findUserMessageEntryId(");
  const r1 = runChild(noEntry);
  if (r1.status !== 0) console.log("PASS selftest：去掉 entryId 解析 ⇒ 必红");
  else { selftestBad++; console.log("FAIL selftest：去掉 entryId 解析仍绿"); }
  // ② 去掉 message_end(user) 发点 ⇒ 完全没有 user_message，必红
  const noEmit = copySrc("no-message-end");
  patch(noEmit, 'if (m.role === "user") {\n        const emit = { type: "user_message", text: extractText(m), ts: tsIso(m) };', 'if (m.role === "user" && false) {\n        const emit = { type: "user_message", text: extractText(m), ts: tsIso(m) };');
  const r2 = runChild(noEmit);
  if (r2.status !== 0) console.log("PASS selftest：去掉 message_end(user) 发点 ⇒ 必红");
  else { selftestBad++; console.log("FAIL selftest：去掉 message_end(user) 发点仍绿"); }
  fs.rmSync(base, { recursive: true, force: true });
  if (selftestBad) {
    failures += selftestBad;
    console.log(`USER-MESSAGE-ENTRYID SELFTEST: FAIL (${selftestBad})`);
  } else {
    console.log("USER-MESSAGE-ENTRYID SELFTEST: OK");
  }
}

process.exit(failures ? 1 : 0);
