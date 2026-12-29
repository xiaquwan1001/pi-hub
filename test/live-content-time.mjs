#!/usr/bin/env node
/**
 * live 帧 `updatedAt` = 内容时间（2026-12-23 未读绿点复亮回归根因）。
 *
 * 为什么要有：`live_sessions` / `session_live` 曾把 `updatedAt` 写成 `lastActivity`，而 `lastActivity`
 * 被**任何 pi 子进程 stdout 行**（含 `get_state`/`get_entries`/`get_session_stats` 这些只读 RPC 的
 * response）与 `POST /lease` 的 `touch()` 刷新。客户端（Web `live-status.js` / Android `LiveFrame.kt`）
 * 收到这种帧把行 `updatedAt` 覆盖成「现在」⇒ 刚点过已读的会话（`updatedAt > readAt`）又亮绿点。
 *
 * 口径（修复后）：live 帧的 `updatedAt` 只取内容时间 —— 磁盘内容时间与会话内容钟 `lastContentAt`
 * （只在真实内容/轮次事件推进）取较大者，拿不到才回落 `startedAt`；**绝不**用 `lastActivity` 或「现在」。
 * `lastActivity` 仍保留原语义（`/lease`、心跳、淘汰/staleActiveMs 都需要它），不动淘汰测试。
 *
 * 判据（真 HTTP + 真 SSE + 真 `LiveSession`，不 spawn pi：假 start + 假 stdin 回 response）：
 *   ① 真 `LiveSession`：只读 RPC response 只推 `lastActivity`、不推 `lastContentAt`；真实内容事件
 *      （`user_message`/`assistant_message`/`turn_end`/`settled`）才推 `lastContentAt`；
 *   ② `live_sessions` 快照行 `updatedAt` = 会话文件 mtime（不是 now）；
 *   ③ 调用只读 `GET /v1/sessions/:id/stats`（触发 get_session_stats RPC response → touch）后，
 *      重连 `/v1/events` 的快照与后续 `session_live` delta 的 `updatedAt` 仍不变、不越过 readAt；
 *   ④ `/v1/sessions?live=1` 行 `updatedAt` 同口径（内容时间，不是 lastActivity）；
 *   ⑤ 真实内容事件（assistant_message + settled）后 `updatedAt` 必须前进并越过 readAt（新一轮完成能点亮绿点）；
 *   ⑥ 已读后只改元数据，重扫 /v1/sessions 和 live 内容时间均不变；即使正文相同，新报告仍点亮工作区。
 *
 * `--selftest`（阴性控制，规则 30）：把坏实现写进 src 副本，同一套断言必须判红 ——
 *   ① `live_sessions` 快照退回 `snap.lastActivity`；
 *   ② `session_live` delta 退回 `new Date()`（现在）；
 *   ③ 只读 response 也推进内容钟（`pi-session.mjs`）；
 *   ④ 内容事件不推进内容钟（`pi-session.mjs`）；
 *   ⑤ 工作区回退到 `lastActivity`；⑥ 磁盘报告时间回退到文件 mtime。
 *
 * 用法：`env -u PI_SUBAGENT_CHILD node test/live-content-time.mjs [--selftest]`
 * 内部参数：`PI_HUB_LIVE_CONTENT_SRC=<dir>`（selftest 的 src 副本）。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { allReadAt } from "../packages/web/model-status.js";
import { groupIndicator } from "../packages/web/model-indicator.js";

const SELF = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SELF), "..");
const SELFTEST = process.argv.includes("--selftest");
const SRC_DIR = process.env.PI_HUB_LIVE_CONTENT_SRC ? path.resolve(process.env.PI_HUB_LIVE_CONTENT_SRC) : path.join(REPO, "src");
delete process.env.PI_SUBAGENT_CHILD;

if (SELFTEST) {
  const base = fs.mkdtempSync(path.join(REPO, ".tmp-tests-live-content-selftest-"));
  // server 在 import 时从 src 的上级目录取版本，坏实现也必须跑到断言。
  fs.copyFileSync(path.join(REPO, "package.json"), path.join(base, "package.json"));
  const run = (name, target, mutate) => {
    const copy = path.join(base, name);
    fs.mkdirSync(copy, { recursive: true });
    let applied = false;
    for (const f of fs.readdirSync(SRC_DIR)) {
      if (!f.endsWith(".mjs")) continue;
      const orig = fs.readFileSync(path.join(SRC_DIR, f), "utf8");
      let text = orig;
      if (f === target) {
        text = mutate(orig);
        if (text !== orig) applied = true;
      }
      fs.writeFileSync(path.join(copy, f), text);
    }
    fs.cpSync(path.join(SRC_DIR, "plugin-boundary"), path.join(copy, "plugin-boundary"), { recursive: true });
    if (!applied) {
      console.log(`FAIL selftest:${name}（坏实现改动没命中，锚点失效）`);
      return 1;
    }
    const res = spawnSync(process.execPath, [SELF], {
      env: { ...process.env, PI_HUB_LIVE_CONTENT_SRC: copy },
      encoding: "utf8",
    });
    // 副本启动失败也会非零退出，不能把它误认成捕获了回归。
    const red = res.status === 1 && res.stdout.includes("LIVE-CONTENT-TIME: FAIL") && /^FAIL /m.test(res.stdout);
    console.log(`${red ? "PASS" : "FAIL"} selftest:${name}（坏实现必须判红） rc=${res.status}`);
    if (!red) console.log(res.error?.message ?? res.stderr.split("\n").slice(0, 5).join("\n"));
    return red ? 0 : 1;
  };
  let bad = 0;
  // ① live_sessions 快照退回 lastActivity（旧实现）
  bad += run("snapshot-uses-lastActivity", "server.mjs", (t) =>
    t.replace("updatedAt: liveContentUpdatedAt(snap.id, snap),", "updatedAt: snap.lastActivity ?? null,"),
  );
  // ② session_live delta 退回「现在」（旧实现）
  bad += run("delta-uses-now", "server.mjs", (t) =>
    t.replace(
      "updatedAt: liveContentUpdatedAt(ev.id, ev) ?? (typeof ev.updatedAt === \"string\" ? ev.updatedAt : null),",
      "updatedAt: new Date().toISOString(),",
    ),
  );
  // ③ 只读 RPC response 也推进内容钟 ⇒ 「只读不推进 lastContentAt」必红
  bad += run("response-advances-content-clock", "pi-session.mjs", (t) =>
    t.replace('    if (rec.type === "response") {\n      const key = rec.id;', '    if (rec.type === "response") {\n      this.lastContentAt = Date.now();\n      const key = rec.id;'),
  );
  // ④ 内容事件不推进内容钟 ⇒ 真实内容后 updatedAt 必须前进的断言必红
  bad += run("content-does-not-advance-clock", "pi-session.mjs", (t) =>
    t.replace("    noteContentEvent(this, event);\n", ""),
  );
  // ⑤ /v1/workspaces 退回 lastActivity ⇒ 只读 RPC 后 lastUsedAt 判据必红
  bad += run("workspaces-uses-lastActivity", "server.mjs", (t) =>
    t.replace(
      "liveRows = liveRows.map((row) => ({ ...row, updatedAt: liveContentUpdatedAt(row.id, row), cwdExists: workspaceDirExists(row.cwd) }));",
      "liveRows = liveRows.map((row) => ({ ...row, updatedAt: row.lastActivity }));",
    ),
  );
  bad += run("report-uses-file-mtime", "sessions-index.mjs", (t) =>
    t.replace("return meta.reportAtMs ?? checkpoint?.updatedAtMs ?? stat.mtimeMs;", "return stat.mtimeMs;"),
  );
  try {
    fs.rmSync(base, { recursive: true, force: true });
  } catch {}
  process.exit(bad ? 1 : 0);
}

const TMP_BASE = path.join(REPO, ".tmp-tests");
fs.mkdirSync(TMP_BASE, { recursive: true });
const tmp = fs.mkdtempSync(path.join(TMP_BASE, "live-content-"));
const SESSIONS = path.join(tmp, "sessions");
const CWD = path.join(tmp, "proj");
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
process.env.PI_HUB_WEB = "off";
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;
for (const k of [process.env.PI_HUB_CONFIG_DIR, process.env.PI_HUB_UPLOAD_DIR, SESSIONS, CWD]) fs.mkdirSync(k, { recursive: true });

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { createHubServer } = await import(pathToFileURL(path.join(SRC_DIR, "server.mjs")).href);
const { LiveSession } = await import(pathToFileURL(path.join(SRC_DIR, "pi-session.mjs")).href);

// ---------- ① 真 LiveSession：内容钟只由真实内容/轮次事件推进 ----------
{
  const s = new LiveSession({ id: "unit-clock", cwd: CWD, sessionFile: null, log: () => {}, noToken: true });
  check("新建未收到内容前 lastContentAt=0（不预置「现在」）", s.lastContentAt === 0, String(s.lastContentAt));
  s.lastActivity = 1000;
  s.onStdout(`${JSON.stringify({ type: "response", id: "r1", success: true, data: {} })}\n`);
  check("只读 RPC response：lastActivity 被 touch（淘汰语义不变）、lastContentAt 仍 0", s.lastActivity > 1000 && s.lastContentAt === 0, `a=${s.lastActivity} c=${s.lastContentAt}`);
  s.touch();
  check("touch()（lease/心跳）不推进 lastContentAt", s.lastContentAt === 0);

  await sleep(5);
  s.onStdout(`${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: Date.now(), stopReason: "stop" } })}\n`);
  const afterAssistant = s.lastContentAt;
  check("assistant_message 推进 lastContentAt", afterAssistant > 0, String(afterAssistant));
  await sleep(5);
  s.onStdout(`${JSON.stringify({ type: "turn_end", message: { usage: null, durationMs: 1 } })}\n`);
  check("turn_end 推进 lastContentAt", s.lastContentAt > afterAssistant);
  const afterTurn = s.lastContentAt;
  await sleep(5);
  s.onStdout(`${JSON.stringify({ type: "agent_settled", aborted: false })}\n`);
  check("settled 推进 lastContentAt", s.lastContentAt > afterTurn);
  const afterSettled = s.lastContentAt;
  s.onStdout(`${JSON.stringify({ type: "response", id: "r2", success: true, data: {} })}\n`);
  check("settled 后的只读 response 不再推 lastContentAt（内容时间停在收口时刻）", s.lastContentAt === afterSettled);

  // 同一轮的收口重放、非消息 entry（包括超长时的截断帧）和压缩都不是新报告。
  await sleep(5);
  for (const rec of [
    { type: "turn_end" },
    { type: "agent_end" },
    { type: "agent_settled", aborted: false },
    { type: "entry_appended", entry: { type: "thinking_level_change", thinkingLevel: "high" } },
    { type: "entry_appended", entry: { type: "custom", data: "x".repeat(9000) } },
    { type: "compaction_end", aborted: false },
  ]) {
    s.onStdout(`${JSON.stringify(rec)}\n`);
    check(`① ${rec.entry?.type ?? rec.type} 不刷新已收口的内容钟`, s.lastContentAt === afterSettled);
  }

  // user_message（落盘解析在无 sessionFile 时立即释放）也属于内容事件。
  await sleep(5);
  s.onStdout(`${JSON.stringify({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "问" }], timestamp: Date.now() } })}\n`);
  check("user_message 推进 lastContentAt", s.lastContentAt > afterSettled);
}

// ---------- ② 服务端 live 帧 / 快照 / ?live=1 的 updatedAt = 内容时间 ----------
const SESSION_FILE = path.join(SESSIONS, "s-clock.jsonl");
fs.writeFileSync(SESSION_FILE, `${JSON.stringify({ type: "session", id: "s-clock", cwd: CWD })}\n`);
const contentMs = Date.now() - 120_000;
fs.utimesSync(SESSION_FILE, new Date(contentMs), new Date(contentMs));

const session = new LiveSession({ id: "s-clock", cwd: CWD, name: "clock", sessionFile: SESSION_FILE, log: () => {}, noToken: true });
session.state.sessionFile = SESSION_FILE;
session.start = async () => {
  session.state.status = "idle";
  session.ready = true;
  session.emit({ type: "ready", session: session.snapshot() });
};
// 假 stdin：read-only `get_session_stats` 自动回一条 response（走真实 `#route` → touch()）。
const sentCommands = [];
session.child = {
  pid: 4242,
  stdin: {
    writable: true,
    destroyed: false,
    write(line) {
      const rec = JSON.parse(line);
      sentCommands.push(rec.type);
      if (rec.type === "get_session_stats") {
        setTimeout(
          () => session.onStdout(`${JSON.stringify({ type: "response", id: rec.id, success: true, data: { tokens: null, totalMessages: 0 } })}\n`),
          0,
        );
      }
      return true;
    },
  },
};

const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
hub.registry.createSession = () => session;
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };

async function openGlobalSse() {
  const ac = new AbortController();
  const res = await fetch(`${base}/v1/events`, { headers: auth, signal: ac.signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const queue = [];
  let buf = "";
  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const line = block.split("\n").find((l) => l.startsWith("data: "));
          if (!line) continue;
          try {
            queue.push({ raw: block, event: JSON.parse(line.slice(6)) });
          } catch {}
        }
      }
    } catch {}
  })();
  const next = async (pred, timeoutMs = 2500) => {
    const t0 = Date.now();
    for (;;) {
      const idx = queue.findIndex((f) => pred?.(f.event) ?? true);
      if (idx >= 0) return queue.splice(idx, 1)[0];
      if (Date.now() - t0 > timeoutMs) return null;
      await sleep(20);
    }
  };
  const close = () => {
    ac.abort();
    pump.catch(() => {});
  };
  return { next, close };
}

await hub.registry.open({ id: "s-clock", cwd: CWD, name: "clock" });

const sse1 = await openGlobalSse();
await sse1.next((e) => e.type === "live");
const snap1 = await sse1.next((e) => e.type === "live_sessions");
const row1 = snap1?.event?.sessions?.find((r) => r.id === "s-clock");
check(
  "② live_sessions 快照 updatedAt = 会话文件 mtime（内容时间）",
  row1?.updatedAt === new Date(contentMs).toISOString(),
  `updatedAt=${row1?.updatedAt} mtime=${new Date(contentMs).toISOString()}`,
);

// ③ 只读 /stats（触发 get_session_stats RPC response → touch()）
const readAt = Date.now();
await sleep(5);
const statsRes = await fetch(`${base}/v1/sessions/s-clock/stats`, { headers: auth });
check("③ GET /v1/sessions/:id/stats 200（只读 RPC 已发出）", statsRes.status === 200 && sentCommands.includes("get_session_stats"), `status=${statsRes.status} cmds=${sentCommands.join(",")}`);
check("③ 只读 RPC response 刷新了 lastActivity（touch 生效）但没推进 lastContentAt", session.lastActivity >= readAt && session.lastContentAt === 0, `lastActivity=${session.lastActivity} lastContentAt=${session.lastContentAt}`);

// 重连全局流（客户端打开会话/重连收到的 live_sessions 快照）
const sse2 = await openGlobalSse();
await sse2.next((e) => e.type === "live");
const snap2 = await sse2.next((e) => e.type === "live_sessions");
const row2 = snap2?.event?.sessions?.find((r) => r.id === "s-clock");
check("③ 只读 RPC 后 live_sessions.updatedAt 不变成 now（仍 = 内容时间）", row2?.updatedAt === new Date(contentMs).toISOString(), `updatedAt=${row2?.updatedAt}`);
check("③ 只读 RPC 后 updatedAt 不越过 readAt（已读会话不复亮绿点）", Number.isFinite(Date.parse(row2?.updatedAt)) && Date.parse(row2?.updatedAt) <= readAt, `updatedAt=${row2?.updatedAt} readAt=${new Date(readAt).toISOString()}`);
const wsRO = await (await fetch(`${base}/v1/workspaces`, { headers: auth })).json();
const wsRowRO = (wsRO.workspaces ?? []).find((w) => w.path === CWD);
check("③ 只读 RPC 后 /v1/workspaces lastUsedAt = 内容时间（不是 lastActivity）", wsRowRO?.lastUsedAt === new Date(contentMs).toISOString(), `lastUsedAt=${wsRowRO?.lastUsedAt}`);
sse2.close();

// 状态变化广播的 session_live delta 同样带内容时间（不是 touch 后的 now）
session.state.status = "running";
session.state.isStreaming = true;
session.emit({ type: "status", status: "running" });
const deltaRO = await sse1.next((e) => e.type === "session_live" && e.id === "s-clock" && e.status === "running");
check(
  "③ 只读 RPC 后 session_live delta updatedAt 仍是内容时间（不随 lastActivity 变 now）",
  deltaRO?.event?.updatedAt === new Date(contentMs).toISOString() && Date.parse(deltaRO.event.updatedAt) <= readAt,
  `updatedAt=${deltaRO?.event?.updatedAt}`,
);

// /v1/sessions?live=1 行同口径
const liveRes = await (await fetch(`${base}/v1/sessions?live=1`, { headers: auth })).json();
const liveRow = (liveRes.sessions ?? []).find((r) => r.id === "s-clock");
check("④ /v1/sessions?live=1 行 updatedAt = 内容时间（不是 lastActivity）", liveRow?.updatedAt === new Date(contentMs).toISOString(), `updatedAt=${liveRow?.updatedAt}`);

// ---------- ⑤ 真实内容事件后 updatedAt 必须前进（新一轮完成仍能点亮绿点） ----------
await sleep(20);
const newContentMs = Date.now();
fs.appendFileSync(
  SESSION_FILE,
  `${JSON.stringify({ type: "message", id: "m-done", timestamp: newContentMs, message: { role: "assistant", content: [{ type: "text", text: "本轮已完成" }], timestamp: newContentMs, stopReason: "stop" } })}\n`,
);
fs.utimesSync(SESSION_FILE, new Date(newContentMs), new Date(newContentMs));
session.onStdout(
  `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "本轮已完成" }], timestamp: newContentMs, stopReason: "stop" } })}\n`,
);
// settled 之前新内容已推进内容钟：此时会话仍 live（running），重连快照 updatedAt 已前进。
const sse3 = await openGlobalSse();
await sse3.next((e) => e.type === "live");
const snap3 = await sse3.next((e) => e.type === "live_sessions");
const row3 = snap3?.event?.sessions?.find((r) => r.id === "s-clock");
check(
  "⑤ 新内容后重连快照 updatedAt 也前进（> readAt）",
  Boolean(row3) && Date.parse(row3.updatedAt) > readAt && Date.parse(row3.updatedAt) >= newContentMs,
  `snap=${row3?.updatedAt} readAt=${new Date(readAt).toISOString()} newContentMs=${new Date(newContentMs).toISOString()}`,
);
sse3.close();
// settled = 本轮最终正文汇报完成 ⇒ idle 状态帧（内容时间前进）+ 立即释放（live:false reason=reap）
session.onStdout(`${JSON.stringify({ type: "agent_settled", aborted: false })}\n`);
const deltaDone = await sse1.next((e) => e.type === "session_live" && e.id === "s-clock" && e.status === "idle", 2500);
check(
  "⑤ 真实内容事件（assistant_message + settled）后 session_live updatedAt 前进且越过 readAt",
  Boolean(deltaDone) &&
    deltaDone.event.lastStatus === "done" &&
    Date.parse(deltaDone.event.updatedAt) > readAt &&
    Date.parse(deltaDone.event.updatedAt) >= newContentMs,
  `updatedAt=${deltaDone?.event?.updatedAt} readAt=${new Date(readAt).toISOString()} newContentMs=${new Date(newContentMs).toISOString()}`,
);
const releaseDone = await sse1.next((e) => e.type === "session_live" && e.id === "s-clock" && e.live === false, 2500);
check(
  "⑤ settled 后立即释放：session_live live:false reason=reap 且移出 live",
  Boolean(releaseDone) && releaseDone.event.reason === "reap" && !hub.registry.live.has("s-clock") && session.closed === true,
  JSON.stringify({ frame: releaseDone?.event ?? null, closed: session.closed }),
);

// ⑥ 普通会话（没有 Hub 改名断点）：已读后只改元数据，重扫磁盘列表与 live 对账都不能复亮。
{
  const { listSessions, contentUpdatedAtMs } = await import(pathToFileURL(path.join(SRC_DIR, "sessions-index.mjs")).href);
  const sync = async () => {
    listSessions({ force: true }); // 不等目录快照的 3 秒 TTL
    const res = await fetch(`${base}/v1/sessions`, { headers: auth });
    return (await res.json()).sessions.find((r) => r.id === "s-clock");
  };
  const updated = (ms) => new Date(ms).toISOString();
  const append = (rec, ms) => {
    fs.appendFileSync(SESSION_FILE, JSON.stringify({ ...rec, timestamp: updated(ms) }) + "\n");
    fs.utimesSync(SESSION_FILE, new Date(ms), new Date(ms));
  };
  const report = (id) => ({ type: "message", id, message: { role: "assistant", content: "正式报告", stopReason: "stop", timestamp: contentMs } });
  const t = newContentMs + 1000;
  append(report("report-1"), t);
  const initial = await sync();
  let readAt = allReadAt({}, [initial], t + 500);
  const indicator = (row) => groupIndicator({ cwd: CWD, rows: [row] }, { readAt });
  check("⑥ 读完报告再同步不亮", initial.updatedAt === updated(t) && indicator(await sync()) === "none");
  let at = t + 1000;
  for (const rec of [
    null,
    { type: "thinking_level_change", thinkingLevel: "high" },
    { type: "model_change", modelId: "other" },
    { type: "session_info", name: "改标题" },
    { type: "custom", data: "x".repeat(70_000) }, // 消息退到 64 KiB 窗外
  ]) {
    if (rec) append(rec, at);
    else fs.utimesSync(SESSION_FILE, new Date(at), new Date(at));
    const row = await sync();
    check(`⑥ ${rec?.type ?? "仅 mtime"} 后列表与 live 保持已读`,
      indicator(row) === "none" && row.updatedAt === initial.updatedAt && contentUpdatedAtMs(SESSION_FILE, 0) === t,
      `updatedAt=${row.updatedAt} indicator=${indicator(row)}`);
    at += 1000;
  }
  // 正文甚至生成开始时间都一样，但这是之后完成的另一条报告。
  append(report("report-2"), at);
  append({ type: "custom", data: "同步" }, at + 1000);
  const next = await sync();
  check("⑥ 新报告按落盘条目的时间重新亮绿点", indicator(next) === "unread" && next.updatedAt === updated(at) && contentUpdatedAtMs(SESSION_FILE, 0) === at);
  readAt = allReadAt(readAt, [next], at + 1500);
  append({ type: "compaction", summary: "摘要" }, at + 2000);
  check("⑥ 再次阅读后压缩不复亮", indicator(await sync()) === "none");
}

sse1.close();
await hub.close?.();
try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {}
if (failures) {
  console.log(`\nLIVE-CONTENT-TIME: FAIL (${failures})`);
  process.exit(1);
}
console.log("\nLIVE-CONTENT-TIME: PASS");
process.exit(0);
