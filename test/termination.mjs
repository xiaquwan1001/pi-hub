#!/usr/bin/env node
/**
 * 消息意外终止 / 错误收尾的服务端投影单测（user-todo-20261222 R5）。
 *
 * 契约 additive 字段 `errorMessage`（nullable string, required:false）在四条投影链上都必须
 * 原样透传（缺失/正常收尾一律 null，不编造、不截断）：
 *   1) `pi-session.mjs#normalizeEvent(message_end)` → SSE `assistant_message`
 *   2) `attached-session.mjs` tail → SSE `assistant_message`
 *   3) `sessions-index.mjs#messagesFromRecords`（readHistory 文件口径）→ `/history`
 *   4) `server.mjs#normalizeMessages`（RPC get_messages 降级口径）→ `/history`
 *
 * 四类坏样本（用户原话场景）：
 *   - 误触 Esc abort（空正文，`stopReason:"aborted"` + `Operation aborted`）
 *   - 网关/上游断流（502 Bad Gateway / terminated / ECONNREFUSED）
 *   - API 鉴权/端点/key 额度（401 / 402 / 429，原文逐字保留不截关键字）
 *   - 正常 stop / 旧 jsonl 缺字段（必须 null，不伪造）
 * 空 content 的 error 行不许在任何一层被过滤掉（否则客户端整条错误消失）。
 *
 * 阴控（--selftest）：把四条透传各删一处（探针副本），探针必红（rc != 0）。
 *
 * 隔离口径同 test/attachments-cross.mjs：所有目录先指到一次性临时目录，再 import `../src/*.mjs`。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const SELFTEST = process.argv.includes("--selftest");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-termination-"));
process.env.PI_HUB_CONFIG_DIR = path.join(TMP, "config");
process.env.PI_HUB_AGENT_DIR = path.join(TMP, "agent");
process.env.PI_HUB_UPLOAD_DIR = path.join(TMP, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = path.join(TMP, "sessions");
process.env.PI_MAILBOX_DIR = path.join(TMP, "mailbox");
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;

let passes = 0;
let failures = 0;
const check = (name, ok, detail = "") => {
  if (ok) passes++;
  else failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(pred, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await sleep(40);
  }
  return pred();
}

const TS = "2026-12-22T10:00:00.000Z";
const BAD_SAMPLES = [
  ["aborted 空正文（误触 Esc）", "aborted", "Operation aborted"],
  ["网关 502 断流", "error", "502 Bad Gateway"],
  ["上游 terminated", "error", "terminated"],
  ["连接被拒 ECONNREFUSED", "error", "ECONNREFUSED 127.0.0.1:443"],
  ["401 鉴权失败", "error", "401 Unauthorized: invalid api key"],
  ["402 额度不足", "error", "402 Payment Required: insufficient quota"],
  ["429 限流", "error", "429 Too Many Requests: rate limit exceeded"],
];

const { normalizeEvent } = await import("../src/pi-session.mjs");
const { readHistory, activeHistoryMessages, resetHistoryCache } = await import("../src/sessions-index.mjs");
const { normalizeMessages } = await import("../src/server.mjs");
const core = await import("pi-session-integrity/core");
const { AttachedSession } = await import("../src/attached-session.mjs");

// ---------- --selftest：四条透传删除变异，探针必红 ----------
if (SELFTEST) {
  const probeSrc = path.join(TMP, "probe");
  fs.cpSync(path.join(ROOT, "src"), path.join(probeSrc, "src"), { recursive: true });
  for (const f of ["package.json", "CHANGELOG.md"]) {
    if (fs.existsSync(path.join(ROOT, f))) fs.cpSync(path.join(ROOT, f), path.join(probeSrc, f));
  }
  const hubModules = path.join(ROOT, "node_modules");
  if (fs.existsSync(hubModules)) fs.symlinkSync(hubModules, path.join(probeSrc, "node_modules"), "dir");
  const probeRunner = path.join(probeSrc, "probe-runner.mjs");
  fs.writeFileSync(
    probeRunner,
    `import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-term-probe-"));
process.env.PI_HUB_CONFIG_DIR = path.join(TMP, "config");
process.env.PI_HUB_AGENT_DIR = path.join(TMP, "agent");
process.env.PI_HUB_UPLOAD_DIR = path.join(TMP, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = path.join(TMP, "sessions");
const errs = [];
const want = (label, got, expected) => {
  if (got !== expected) errs.push(label + ": got=" + JSON.stringify(got) + " want=" + JSON.stringify(expected));
};
const { normalizeEvent } = await import("./src/pi-session.mjs");
const { readHistory } = await import("./src/sessions-index.mjs");
const { normalizeMessages } = await import("./src/server.mjs");
const core = await import("pi-session-integrity/core");
const { AttachedSession } = await import("./src/attached-session.mjs");
const msg = { role: "assistant", content: [], stopReason: "error", errorMessage: "401 Unauthorized", timestamp: Date.now() };
const ev = normalizeEvent({ type: "message_end", message: msg });
want("pi-session", ev?.emit?.errorMessage, "401 Unauthorized");
const file = path.join(TMP, "probe.jsonl");
fs.writeFileSync(file, JSON.stringify({ type: "session", id: "s-probe", cwd: TMP, timestamp: new Date().toISOString() }) + "\\n" +
  JSON.stringify({ type: "message", id: "a1", timestamp: new Date().toISOString(), message: msg }) + "\\n");
want("sessions-index", readHistory(file).find((m) => m.entryId === "a1")?.errorMessage, "401 Unauthorized");
want("server.normalizeMessages", normalizeMessages([{ ...msg, content: [{ type: "text", text: "" }] }])[0]?.errorMessage, "401 Unauthorized");
const attachFile = path.join(TMP, "attach.jsonl");
fs.writeFileSync(attachFile, JSON.stringify({ type: "session", id: "s-probe-a", cwd: TMP, timestamp: new Date().toISOString() }) + "\\n");
const claim = core.tryClaimOwner(attachFile, { pid: process.ppid, cwd: TMP, token: "probe" }, { agentDir: process.env.PI_HUB_AGENT_DIR });
const session = new AttachedSession({ id: "s-probe-a", cwd: TMP, sessionFile: attachFile, owner: claim.owner, log: () => {} });
const events = [];
session.subscribe((e) => events.push(e));
await session.start();
events.length = 0;
fs.appendFileSync(attachFile, JSON.stringify({ type: "message", id: "a2", timestamp: new Date().toISOString(), message: msg }) + "\\n");
const deadline = Date.now() + 2500;
while (Date.now() < deadline && !events.some((e) => e.type === "assistant_message")) await new Promise((r) => setTimeout(r, 40));
session.stop("probe");
want("attached-session", events.find((e) => e.type === "assistant_message")?.errorMessage, "401 Unauthorized");
if (errs.length) {
  console.error("PROBE FAIL\\n" + errs.join("\\n"));
  process.exit(1);
}
console.log("PROBE OK");
`,
  );
  const runProbe = () => spawnSync(process.execPath, [probeRunner], { cwd: probeSrc, env: { ...process.env }, encoding: "utf8", timeout: 30_000 });
  const good = runProbe();
  check("阴控：基线探针（真源码）全绿", good.status === 0 && good.stdout.includes("PROBE OK"), `rc=${good.status} ${good.stderr.slice(0, 700)}`);
  const targets = [
    ["pi-session.mjs", "        errorMessage: m.errorMessage ?? null,\n"],
    ["attached-session.mjs", "        errorMessage: m.errorMessage ?? null,\n"],
    ["sessions-index.mjs", "      errorMessage: m.errorMessage ?? null,\n"],
    ["server.mjs", "      errorMessage: m.errorMessage ?? null,\n"],
  ];
  for (const [name, line] of targets) {
    const target = path.join(probeSrc, "src", name);
    const original = fs.readFileSync(target, "utf8");
    const mutated = original.replace(line, "");
    check(`阴控：${name} 保留替换锚点（删 errorMessage 透传前的自证）`, mutated !== original);
    if (mutated !== original) {
      fs.writeFileSync(target, mutated);
      try {
        const bad = runProbe();
        check(`阴控：删掉 ${name} 的 errorMessage 透传 ⇒ 探针必红`, bad.status !== 0 && `${bad.stdout}${bad.stderr}`.includes("PROBE FAIL"), `rc=${bad.status}`);
      } finally {
        fs.writeFileSync(target, original);
      }
    }
  }
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\nTERMINATION selftest: ${failures === 0 ? "OK" : `${failures} FAIL`}（${passes} PASS / ${passes + failures} 断言）`);
  process.exit(failures === 0 ? 0 : 1);
}

// ---------- 1) pi-session: normalizeEvent(message_end) ----------
{
  for (const [label, stopReason, errorMessage] of BAD_SAMPLES) {
    const out = normalizeEvent({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "" }], stopReason, errorMessage, timestamp: TS },
    });
    const emit = out?.emit;
    check(
      `pi-session 正控：${label} ⇒ assistant_message 原样带 errorMessage（空正文不丢）`,
      emit?.type === "assistant_message" && emit.stopReason === stopReason && emit.errorMessage === errorMessage && emit.text === "",
      JSON.stringify({ stopReason: emit?.stopReason, errorMessage: emit?.errorMessage }),
    );
  }
  const normal = normalizeEvent({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", timestamp: TS },
  });
  check("pi-session 正控：正常 stop 且缺字段 ⇒ errorMessage=null（不伪造）", normal?.emit?.errorMessage === null, String(normal?.emit?.errorMessage));
  const old = normalizeEvent({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "旧格式" }], timestamp: TS },
  });
  check("pi-session 正控：旧事件缺 errorMessage ⇒ null（且键存在）", old?.emit?.errorMessage === null && Object.prototype.hasOwnProperty.call(old.emit, "errorMessage"));
}

// ---------- 2) sessions-index: readHistory（messagesFromRecords） ----------
{
  const dir = path.join(TMP, "sessions", "--term-tree--");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `2026-12-22T10-00-00-000Z_term-hist.jsonl`);
  const rec = (id, message) => JSON.stringify({ type: "message", id, timestamp: TS, message });
  const lines = [
    JSON.stringify({ type: "session", id: "term-hist", cwd: TMP, timestamp: TS }),
    rec("u1", { role: "user", content: [{ type: "text", text: "问" }], timestamp: Date.parse(TS) }),
    rec("a1", { role: "assistant", content: [{ type: "text", text: "正常答" }], stopReason: "stop", timestamp: Date.parse(TS) }),
    rec("a2", { role: "assistant", content: [], stopReason: "error", errorMessage: "401 Unauthorized: invalid api key", timestamp: Date.parse(TS) }),
    rec("a3", { role: "assistant", content: [], stopReason: "aborted", errorMessage: "Operation aborted", timestamp: Date.parse(TS) }),
    rec("a4", { role: "assistant", content: [], stopReason: "error", errorMessage: "ECONNREFUSED 127.0.0.1:443", timestamp: Date.parse(TS) }),
    rec("a5", { role: "assistant", content: [{ type: "text", text: "" }], stopReason: "stop", timestamp: Date.parse(TS) }),
  ];
  fs.writeFileSync(file, lines.join("\n") + "\n");
  resetHistoryCache();
  const history = readHistory(file);
  const byId = (id) => history.find((m) => m.entryId === id);
  check("sessions-index 正控：空 content error/aborted 行不被过滤（6 条都在）", history.length === 6, `len=${history.length}`);
  check("sessions-index 正控：正常 stop ⇒ errorMessage=null", byId("a1")?.errorMessage === null, String(byId("a1")?.errorMessage));
  check("sessions-index 正控：空正文 401 原文保留", byId("a2")?.text === "" && byId("a2")?.errorMessage === "401 Unauthorized: invalid api key" && byId("a2")?.stopReason === "error");
  check("sessions-index 正控：空正文 aborted 原文保留", byId("a3")?.text === "" && byId("a3")?.errorMessage === "Operation aborted" && byId("a3")?.stopReason === "aborted");
  check("sessions-index 正控：ECONNREFUSED 原文保留", byId("a4")?.errorMessage === "ECONNREFUSED 127.0.0.1:443");
  check("sessions-index 正控：旧 jsonl 缺 errorMessage ⇒ null", byId("a5")?.errorMessage === null);
  const active = activeHistoryMessages([]);
  check("sessions-index 正控：activeHistoryMessages 空条目安全返回空数组", Array.isArray(active) && active.length === 0);
}

// ---------- 3) server.mjs: normalizeMessages（RPC 降级口径） ----------
{
  const msgs = [
    { role: "user", content: [{ type: "text", text: "问" }], timestamp: Date.parse(TS) },
    { role: "assistant", content: [{ type: "text", text: "正常答" }], stopReason: "stop", timestamp: Date.parse(TS) },
    { role: "assistant", content: [], stopReason: "error", errorMessage: "402 Payment Required: insufficient quota", timestamp: Date.parse(TS) },
    { role: "assistant", content: [], stopReason: "aborted", errorMessage: "Operation aborted", timestamp: Date.parse(TS) },
    { role: "assistant", content: [{ type: "text", text: "旧格式" }], timestamp: Date.parse(TS) },
  ];
  const out = normalizeMessages(msgs);
  check("server.normalizeMessages 正控：空 content error/aborted 行保留（5 条）", out.length === 5, `len=${out.length}`);
  check("server.normalizeMessages 正控：正常 stop ⇒ errorMessage=null", out[1]?.errorMessage === null, String(out[1]?.errorMessage));
  check("server.normalizeMessages 正控：空正文 402 原文保留", out[2]?.text === "" && out[2]?.errorMessage === "402 Payment Required: insufficient quota" && out[2]?.stopReason === "error");
  check("server.normalizeMessages 正控：空正文 aborted 原文保留", out[3]?.text === "" && out[3]?.errorMessage === "Operation aborted" && out[3]?.stopReason === "aborted");
  check("server.normalizeMessages 正控：旧形状缺 errorMessage ⇒ null", out[4]?.errorMessage === null);
}

// ---------- 4) attached-session: tail ----------
{
  const attachFile = path.join(TMP, "attach-term.jsonl");
  fs.writeFileSync(attachFile, `${JSON.stringify({ type: "session", id: "s-term-attach", cwd: TMP, timestamp: TS })}\n`);
  const claim = core.tryClaimOwner(attachFile, { pid: process.ppid, cwd: TMP, token: "fixture-term" }, { agentDir: process.env.PI_HUB_AGENT_DIR });
  check("夹具：attach owner 指针写入成功", claim.ok === true, claim.reason ?? "");
  const session = new AttachedSession({ id: "s-term-attach", cwd: TMP, sessionFile: attachFile, owner: claim.owner, log: () => {} });
  const events = [];
  session.subscribe((ev) => events.push(ev));
  await session.start();
  events.length = 0;
  const append = (rec) => fs.appendFileSync(attachFile, `${JSON.stringify(rec)}\n`);
  append({ type: "message", id: "tu1", timestamp: TS, message: { role: "user", content: [{ type: "text", text: "桌面" }] } });
  append({ type: "message", id: "ta1", timestamp: TS, message: { role: "assistant", content: [], stopReason: "error", errorMessage: "502 Bad Gateway" } });
  append({ type: "message", id: "ta2", timestamp: TS, message: { role: "assistant", content: [], stopReason: "aborted", errorMessage: "Operation aborted" } });
  append({ type: "message", id: "ta3", timestamp: TS, message: { role: "assistant", content: [{ type: "text", text: "正常答" }], stopReason: "stop" } });
  await waitFor(() => events.filter((ev) => ev.type === "assistant_message").length >= 3, 4000);
  session.stop("test-done");
  const assists = events.filter((ev) => ev.type === "assistant_message");
  check("attached-session 正控：tail 发出 3 条 assistant_message（空正文也发）", assists.length === 3, `got ${assists.length}`);
  check("attached-session 正控：空正文 502 原文保留", assists[0]?.text === "" && assists[0]?.stopReason === "error" && assists[0]?.errorMessage === "502 Bad Gateway", JSON.stringify(assists[0]));
  check("attached-session 正控：空正文 aborted 原文保留", assists[1]?.text === "" && assists[1]?.stopReason === "aborted" && assists[1]?.errorMessage === "Operation aborted", JSON.stringify(assists[1]));
  check("attached-session 正控：正常 stop 且缺字段 ⇒ errorMessage=null", assists[2]?.text === "正常答" && assists[2]?.stopReason === "stop" && assists[2]?.errorMessage === null, JSON.stringify(assists[2]));
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\nTERMINATION: ${failures === 0 ? "OK" : `${failures} FAIL`}（${passes} PASS / ${passes + failures} 断言）`);
process.exit(failures === 0 ? 0 : 1);
