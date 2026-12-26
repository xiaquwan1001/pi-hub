#!/usr/bin/env node
/**
 * 会话**全局**检查点（右侧进度条刻度）：`buildMarks` 纯函数 + `GET /v1/sessions/:id/marks`。
 *
 * 用户报的错是「进度条只显示已加载页里的轮首」——服务端这份刻度的口径是会话全文，与客户端
 * 已加载多少页无关（`docs/archive/r5-paging-focus/PLAN.md` §0.1/§1.1）。覆盖：
 *   1) 多轮：每轮一条 user 刻度 + 一条 ai 刻度，turnIndex 0 起；
 *   2) 同一轮多条 assistant：只出**最后一条**有正文的（不是第一条、不是全部）；
 *   3) 空回答（正文 trim 为空）不出 ai 刻度；
 *   4) 没有 `rec.id` 的记录跳过、不伪造 entryId，但轮次归属不被带偏；
 *   5) preview = 正文首个非空行，≤40 字 + `…`；只有附件（无正文）→「（附件）」；
 *   6) 文件超扫描上限（头+尾窗口）→ `truncated:true`，只给窗口内刻度；
 *   7) 真服务端路由：字段形状、total = 刻度数、404 unknown_session、空会话。
 *
 * 不 spawn pi、不联网、不碰真实 `~/.config`（同 test/_isolate.mjs 的隔离口径）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-marks-"));
const SESSIONS = path.join(tmp, "sessions");
const PROJECT = path.join(SESSIONS, "--tmp-marks--");
fs.mkdirSync(PROJECT, { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;

// 必须在任何 ../src/*.mjs 之前求值（config.mjs 在 import 期就把路径读成常量）。
await import("./_isolate.mjs");

const { buildMarks, readHistory, readHistoryWindowed, MARK_PREVIEW_MAX } = await import("../src/sessions-index.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
/** 坏样本自证：同一条断言在坏样本上必须为红，否则算恒真。 */
const checkWithBadSample = (name, assertion, good, bad, detail = "") => {
  const green = assertion(good) === true;
  const red = assertion(bad) === false;
  check(`${name}（坏样本自证：${red ? "红" : "恒真 ✗"}）`, green && red, detail);
};

const msg = (entryId, role, text) => ({ entryId, role, text });
const kindsOf = (marks) => marks.map((m) => m.kind).join(",");
const idsOf = (marks) => marks.map((m) => m.entryId).join(",");

// ---------- 1) 多轮：user + ai 交替，turnIndex 0 起 ----------
{
  const marks = buildMarks([
    msg("u1", "user", "第一轮"),
    msg("a1", "assistant", "第一轮回答"),
    msg("t1", "toolResult", "工具输出不该出刻度"),
    msg("u2", "user", "第二轮"),
    msg("a2", "assistant", "第二轮回答"),
    msg("u3", "user", "第三轮"),
    msg("a3", "assistant", "第三轮回答"),
  ]);
  check("多轮：3 user + 3 ai（toolResult 不算）", kindsOf(marks) === "user,ai,user,ai,user,ai", kindsOf(marks));
  check("多轮：entryId 顺序 = 每轮 user + 该轮 ai", idsOf(marks) === "u1,a1,u2,a2,u3,a3", idsOf(marks));
  check("多轮：turnIndex 0 起且同轮共享", marks.map((m) => m.turnIndex).join(",") === "0,0,1,1,2,2",
    marks.map((m) => m.turnIndex).join(","));
  checkWithBadSample("user/ai 比例各占一半", (ms) => ms.filter((m) => m.kind === "ai").length === 3, marks, marks.filter((m) => m.kind === "user"));
}

// ---------- 2) 同一轮多条 assistant：只出最后一条有正文的 ----------
{
  const marks = buildMarks([
    msg("u1", "user", "问一句"),
    msg("a1", "assistant", "初版（不是它）"),
    msg("a2", "assistant", "定稿（就是它）"),
  ]);
  check("同轮多 assistant：只出 1 条 ai 刻度", marks.filter((m) => m.kind === "ai").length === 1, kindsOf(marks));
  check("同轮多 assistant：取最后一条", marks[1]?.entryId === "a2" && marks[1]?.preview === "定稿（就是它）",
    `${marks[1]?.entryId}/${marks[1]?.preview}`);
  check("同轮多 assistant：不是第一条（反假绿）", marks[1]?.entryId !== "a1", `got=${marks[1]?.entryId}`);
}

// ---------- 3) 空回答不出 ai 刻度 ----------
{
  const marks = buildMarks([
    msg("u1", "user", "空回答那轮"),
    msg("a1", "assistant", ""),
    msg("a2", "assistant", "   \n\t "),
    msg("u2", "user", "正常那轮"),
    msg("a3", "assistant", "真回答"),
  ]);
  check("空回答：那轮只有 user 刻度", marks.length === 3 && marks.map((m) => m.entryId).join(",") === "u1,u2,a3",
    idsOf(marks));
  check("空回答：空回答的 ai 不在集合里", !marks.some((m) => m.kind === "ai" && (m.entryId === "a1" || m.entryId === "a2")),
    idsOf(marks));
}

// ---------- 4) 没有 rec.id：跳过、不伪造，但轮次不被带偏 ----------
{
  const marks = buildMarks([
    msg("u1", "user", "有 id 的 user"),
    msg(undefined, "assistant", "没 id 的 assistant"),
    msg(null, "user", "没 id 的 user"),
    msg("a2", "assistant", "有 id 的 assistant"),
  ]);
  check("无 id：只出能点到的刻度", idsOf(marks) === "u1,a2", idsOf(marks));
  check("无 id：不伪造 entryId", marks.every((m) => typeof m.entryId === "string" && m.entryId.length > 0));
  check("无 id：无 id 的 user 仍算一轮（turnIndex=1）", marks[1]?.turnIndex === 1, `turnIndex=${marks[1]?.turnIndex}`);
}

// ---------- 5) preview：首个非空行 / 40 字截断 / 只有附件 ----------
{
  const long = "字".repeat(MARK_PREVIEW_MAX + 10);
  const marks = buildMarks([
    msg("u1", "user", "\n\n  首行之前还有空行  \n第二行不该出现"),
    msg("a1", "assistant", long),
    msg("u2", "user", ""),
    msg("a2", "assistant", "短回答"),
  ]);
  check("preview：取正文首个非空行", marks[0].preview === "首行之前还有空行", JSON.stringify(marks[0].preview));
  check(`preview：>${MARK_PREVIEW_MAX} 字截断加 …`,
    marks[1].preview === `${"字".repeat(MARK_PREVIEW_MAX)}…` && marks[1].preview.length === MARK_PREVIEW_MAX + 1,
    JSON.stringify(marks[1].preview));
  check("preview：无正文（只有附件）→（附件）", marks[2].preview === "（附件）", JSON.stringify(marks[2].preview));
  checkWithBadSample("preview 不等于 40 字原文拼接", (p) => p === `${"字".repeat(MARK_PREVIEW_MAX)}…`,
    marks[1].preview, `${"字".repeat(MARK_PREVIEW_MAX)}`);
}

// ---------- 6) 窗口读：小文件 truncated=false / 超上限 truncated=true 且只给窗口内刻度 ----------
const fixtureFile = path.join(PROJECT, "small.jsonl");
{
  const recs = [
    { type: "session", id: "small-session", cwd: "/tmp/marks" },
    { type: "message", id: "m1", message: { role: "user", content: [{ type: "text", text: "第一轮：先摸清现场" }] } },
    { type: "message", id: "m2", message: { role: "assistant", content: [{ type: "text", text: "初版回答" }], stopReason: "stop" } },
    { type: "message", id: "m3", message: { role: "assistant", content: [{ type: "text", text: "定稿回答" }], stopReason: "stop" } },
    { type: "message", id: "m4", message: { role: "user", content: [{ type: "text", text: "第二轮" }] } },
    { type: "message", id: "m5", message: { role: "assistant", content: [{ type: "text", text: "" }], stopReason: "stop" } },
    { type: "message", id: "m6", message: { role: "assistant", content: [{ type: "text", text: "第二轮真回答" }], stopReason: "stop" } },
    { type: "message", id: "m7", message: { role: "user", content: [{ type: "image", data: "AA==", mimeType: "image/png" }] } },
  ];
  fs.writeFileSync(fixtureFile, `${recs.map((r) => JSON.stringify(r)).join("\n")}\n`);
  const win = readHistoryWindowed(fixtureFile);
  check("小文件：truncated=false", win.truncated === false, `truncated=${win.truncated}`);
  check("小文件：消息与 readHistory 一致", win.messages.length === readHistory(fixtureFile).length,
    `${win.messages.length} vs ${readHistory(fixtureFile).length}`);
  const marks = buildMarks(win.messages);
  check("小文件：刻度 = m1,m3,m4,m6,m7",
    idsOf(marks) === "m1,m3,m4,m6,m7" && kindsOf(marks) === "user,ai,user,ai,user", `${idsOf(marks)} | ${kindsOf(marks)}`);
  check("小文件：只有附件的那轮 preview=（附件）", marks[4].preview === "（附件）", JSON.stringify(marks[4].preview));
}

const bigFile = path.join(PROJECT, "big.jsonl");
{
  const filler = "填".repeat(100 * 1024); // 每条 ~200KB，两个窗口各 1MB 之外才放中段标记
  const line = (id, role, text) => JSON.stringify({ type: "message", id, message: { role, content: [{ type: "text", text }] } });
  const parts = [JSON.stringify({ type: "session", id: "big-session", cwd: "/tmp/marks" })];
  parts.push(line("b-u1", "user", "最早的检查点"));
  parts.push(line("b-a1", "assistant", "最早的回答"));
  for (let i = 0; i < 6; i++) parts.push(line(`b-f${i}`, "assistant", filler));
  parts.push(line("b-u2", "user", "中段标记（应当被窗口切掉）"));
  parts.push(line("b-a2", "assistant", "中段回答"));
  for (let i = 0; i < 6; i++) parts.push(line(`b-g${i}`, "assistant", filler));
  parts.push(line("b-u3", "user", "最新的检查点"));
  parts.push(line("b-a3", "assistant", "最新的回答"));
  fs.writeFileSync(bigFile, `${parts.join("\n")}\n`);
  const size = fs.statSync(bigFile).size;
  const win = readHistoryWindowed(bigFile);
  const marks = buildMarks(win.messages);
  const previews = marks.map((m) => m.preview);
  check(`大文件（${(size / 1024 / 1024).toFixed(1)}MB）：truncated=true`, win.truncated === true, `truncated=${win.truncated}`);
  check("大文件：头窗口刻度在", previews.includes("最早的检查点"), previews.slice(0, 3).join(" | "));
  check("大文件：尾窗口刻度在", previews.includes("最新的检查点"), previews.slice(-3).join(" | "));
  check("大文件：中段刻度确实缺失（只给窗口内）", !previews.includes("中段标记（应当被窗口切掉）"),
    previews.filter((p) => p.startsWith("中段")).join(" | "));
}

// 空会话（只有 session 头行，还没发过话）：必须在 hub 首次扫描会话库之前落盘，
// 否则 3s 索引缓存会让它「不存在」。路由用例见 §7。
{
  const emptyDir = path.join(SESSIONS, "--tmp-empty--");
  fs.mkdirSync(emptyDir, { recursive: true });
  fs.writeFileSync(path.join(emptyDir, "e.jsonl"), `${JSON.stringify({ type: "session", id: "empty-session", cwd: "/tmp/empty" })}\n`);
}

// ---------- 7) 真服务端路由 ----------
const { createHubServer } = await import("../src/server.mjs");
const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };
const getMarks = async (id) => {
  const res = await fetch(`${base}/v1/sessions/${encodeURIComponent(id)}/marks`, { headers: auth });
  return { status: res.status, body: await res.json() };
};

try {
  {
    const { status, body } = await getMarks("small-session");
    check("路由 /marks：200", status === 200, `status=${status}`);
    check("路由 /marks：字段集合 = sessionId,total,truncated,marks",
      Object.keys(body).sort().join(",") === "marks,sessionId,total,truncated", Object.keys(body).join(","));
    check("路由 /marks：sessionId 回显", body.sessionId === "small-session", body.sessionId);
    check("路由 /marks：total = 刻度条数", body.total === 5 && body.marks.length === 5, `total=${body.total} n=${body.marks.length}`);
    check("路由 /marks：truncated=false", body.truncated === false, `truncated=${body.truncated}`);
    check("路由 /marks：刻度 entryId 与文件 rec.id 同源",
      body.marks.map((m) => m.entryId).join(",") === "m1,m3,m4,m6,m7",
      body.marks.map((m) => m.entryId).join(","));
    check("路由 /marks：每条都是 {entryId,kind,preview,turnIndex}",
      body.marks.every((m) => Object.keys(m).sort().join(",") === "entryId,kind,preview,turnIndex"),
      JSON.stringify(body.marks[0]));
  }
  {
    const { status, body } = await getMarks("big-session");
    check("路由 /marks：大文件 truncated=true", status === 200 && body.truncated === true && body.total > 0,
      `status=${status} truncated=${body.truncated} total=${body.total}`);
  }
  {
    const { status, body } = await getMarks("no-such-session");
    check("路由 /marks：未知会话 → 404 unknown_session",
      status === 404 && body.error?.code === "unknown_session", `${status} ${JSON.stringify(body)}`);
  }
  {
    // 空会话（还没发过话）：不给假刻度，如实 0 条。
    const { status, body } = await getMarks("empty-session");
    check("路由 /marks：空会话 → 0 条刻度", status === 200 && body.total === 0 && body.marks.length === 0,
      `${status} ${JSON.stringify(body)}`);
  }
} finally {
  try { await hub.close?.(); } catch { /* ignore */ }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(failures === 0 ? "MARKS: OK" : `MARKS: ${failures} FAILURE(S)`);
assert.equal(failures, 0);
