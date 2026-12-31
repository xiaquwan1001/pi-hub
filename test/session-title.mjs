#!/usr/bin/env node
/**
 * 未命名会话的标题（列表里的 `preview`）= **首条**用户消息，且不随轮次变化。
 *
 * 用户 2026-12-12 报障：客户端看到的会话标题本来是「用户发的第一句话」，实际却变成了每轮最新
 * 那句用户消息的开头，列表标题每轮都在变。
 *
 * 根因：`src/sessions-index.mjs#parseHead` 扫头部窗口时，每遇到一条 user 消息就覆盖 `preview`
 * ⇒ 64KB 头部窗口里最后一条用户消息成了标题；会话每长一轮，标题就换一次（直到文件超过头部窗口）。
 * 修法：只记**首条**（`if (text && !meta.preview)`）。
 *
 * 覆盖：索引层首条口径 / 追加新一轮后不变（回归点）/ 命名会话的 name 优先 / 路由层透传 /
 * 坏样本自证（「取最后一条用户消息」的实现必须判红）。
 *
 * 不 spawn pi、不联网：会话库用 `PI_CODING_AGENT_SESSION_DIR` 指到 tmp 现造的 jsonl。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-title-"));
const SESSIONS = path.join(tmp, "sessions");
const PROJECT = path.join(SESSIONS, "--tmp-title--");
fs.mkdirSync(PROJECT, { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
/** 坏样本自证：同一条断言在坏样本上必须为红，否则这条断言恒真。 */
const checkWithBadSample = (name, assertion, good, bad, detail = "") => {
  const green = assertion(good) === true;
  const red = assertion(bad) === false;
  check(`${name}（坏样本自证：${red ? "红" : "恒真 ✗"}）`, green && red, detail);
};

const uuid = (n) => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
const BASE = 1_800_000_000_000;
const iso = (n) => new Date(BASE + n * 1000).toISOString();
const userMsg = (text) => ({ role: "user", content: [{ type: "text", text }] });
const asstMsg = (text) => ({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop" });

/** 写会话文件；`turns` 是用户每轮说的话（中间补一条 assistant，模拟真实对话）。 */
function writeSession(n, { cwd = "/tmp/title-a", name = null, turns = [] } = {}) {
  const id = uuid(n);
  const ts = iso(n);
  const recs = [
    { type: "session", id, cwd, timestamp: ts },
    { type: "model_change", model: { id: "claude-sonnet-4" }, timestamp: ts },
  ];
  if (name) recs.push({ type: "session_info", name });
  turns.forEach((text, i) => {
    recs.push({ type: "message", timestamp: iso(n + i * 2), message: userMsg(text) });
    recs.push({ type: "message", timestamp: iso(n + i * 2 + 1), message: asstMsg(`答 ${i + 1}`) });
  });
  const file = path.join(PROJECT, `${String(n).padStart(2, "0")}.jsonl`);
  fs.writeFileSync(file, `${recs.map((r) => JSON.stringify(r)).join("\n")}\n`);
  fs.utimesSync(file, new Date(BASE + n * 1000), new Date(BASE + n * 1000));
  return { id, file };
}

const FIRST = "帮我看看这个登录 bug：手机上点发送没反应";
const SECOND = "再补充一句：只有弱网的时候才复现";
const THIRD = "这个问题在桌面端也是同样的表现吗？";

// 01 三轮对话（未命名）：标题必须是 FIRST。
const conv = writeSession(1, { turns: [FIRST, SECOND, THIRD] });
// 02 命名过的会话：name 优先，preview 仍是首条。
const named = writeSession(2, { name: "登录 bug 排查", turns: [FIRST, SECOND] });
// 03 首条是空白 / 只有空格的消息：跳过空文本，取第一条非空用户消息。
const spaced = writeSession(3, { turns: ["   ", SECOND] });

const goal = "检查通知排序";
const kickoff = `【pi:handoff:kickoff】 # ${goal}\n[交接] 来自父会话\n\n交接正文`;
const reminder = "注意用量";
const task = writeSession(4, { cwd: PROJECT, turns: [kickoff, reminder] });
const reversed = writeSession(5, { turns: [reminder, kickoff] });

const { listSessions } = await import("../src/sessions-index.mjs");
const { LiveSession } = await import("../src/pi-session.mjs");
const { AttachedSession } = await import("../src/attached-session.mjs");
const { createHubServer } = await import("../src/server.mjs");
const { sessionTitle } = await import("../packages/web/model-format.js");

// ---------- 1) 索引层：标题 = 首条用户消息 ----------
{
  const rows = listSessions({ limit: 50, force: true });
  const byId = new Map(rows.map((row) => [row.id, row]));
  check("顺序反转时仍取首条，不给 kickoff 或提醒特殊优先级", byId.get(reversed.id)?.preview === reminder && byId.get(task.id)?.preview === kickoff);
  check("索引层：三轮对话的 preview = 首条用户消息", byId.get(conv.id)?.preview === FIRST, JSON.stringify(byId.get(conv.id)?.preview));
  checkWithBadSample(
    "索引层：preview 不是「最后一轮用户消息」",
    (row) => row?.preview !== THIRD,
    byId.get(conv.id),
    { ...byId.get(conv.id), preview: THIRD },
    `preview=${JSON.stringify(byId.get(conv.id)?.preview)}`,
  );
  check("索引层：命名会话 name 保留 + preview 仍是首条", byId.get(named.id)?.name === "登录 bug 排查" && byId.get(named.id)?.preview === FIRST, JSON.stringify(byId.get(named.id)));
  check("索引层：首条是空白时取第一条非空用户消息", byId.get(spaced.id)?.preview === SECOND, JSON.stringify(byId.get(spaced.id)?.preview));
}

for (const Session of [LiveSession, AttachedSession]) {
  const opts = { id: task.id, cwd: PROJECT, sessionFile: task.file, owner: {} };
  const live = new Session(opts);
  check(`${Session.name}：后续提醒不覆盖首条 user`,
    live.noteUserText(kickoff) && !live.noteUserText(reminder) && live.firstUserText === kickoff);
  const blank = new Session({ ...opts, sessionFile: spaced.file });
  check(`${Session.name}：跳过空白，不跳过有内容的 user`, blank.adoptFirstUserText() && blank.firstUserText === SECOND);
  const resumed = new Session(opts);
  check(`${Session.name}：重新打开仍取首条 user`, resumed.adoptFirstUserText() && resumed.firstUserText === kickoff);
}

const injected = new LiveSession({ id: uuid(6), cwd: PROJECT, noToken: true });
injected.onStdout(JSON.stringify({ type: "message_end", message: userMsg(kickoff) }) + "\n");
check("绕过 HTTP 直接投递的 user 也按到达顺序取首条", !injected.noteUserText(reminder) && injected.snapshot().firstUserText === kickoff);

// ---------- 2) 回归点：追加新一轮用户消息后，标题不变 ----------
{
  // 模拟「用户又发了一轮」：在文件尾部追加 user + assistant，并刷新 mtime。
  const extra = [
    { type: "message", timestamp: iso(9000), message: userMsg("第四轮：能不能加个日志开关？") },
    { type: "message", timestamp: iso(9001), message: asstMsg("可以，加在设置页。") },
  ];
  fs.appendFileSync(conv.file, `${extra.map((r) => JSON.stringify(r)).join("\n")}\n`);
  const now = new Date(BASE + 9_000_000);
  fs.utimesSync(conv.file, now, now);
  const rows = listSessions({ limit: 50, force: true });
  const row = rows.find((r) => r.id === conv.id);
  check("追加第 4 轮后标题仍是首条（列表标题不再每轮变化）", row?.preview === FIRST, JSON.stringify(row?.preview));
}

// ---------- 3) 路由层：/v1/sessions 透传同一个 preview ----------
const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;

try {
  const loginRes = await fetch(`${base}/v1/web/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: hub.token }),
  });
  const raw = loginRes.headers.getSetCookie?.()[0] ?? loginRes.headers.get("set-cookie") ?? "";
  const cookie = raw.split(";")[0];
  const body = await (await fetch(`${base}/v1/sessions?limit=50`, { headers: { cookie } })).json();
  const row = body.sessions.find((r) => r.id === conv.id);
  check("路由层：/v1/sessions 的 preview = 首条用户消息（客户端标题数据源）", row?.preview === FIRST, JSON.stringify(row?.preview));
  const query = await (await fetch(`${base}/v1/sessions?hide_empty=1&q=${encodeURIComponent(goal)}`, { headers: { cookie } })).json();
  const found = query.sessions.find((s) => s.id === task.id);
  check("列表可按首条消息搜索，网页标题显示首行而非后续提醒", found?.preview === kickoff && sessionTitle(found) === `# ${goal}`);
} finally {
  await hub.close?.();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nSESSION-TITLE: ${failures === 0 ? "OK" : `${failures} FAIL`}`);
process.exit(failures === 0 ? 0 : 1);
