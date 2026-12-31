#!/usr/bin/env node
/**
 * 空会话 × 系统通知（hub 活跃判定修正）：
 *   1) 只有系统通知的会话仍算空，不能靠标题判断是否聊过；
 *   2) 标题按首条非空 user 消息取，不按内容筛选，列表与续会话同口径；
 *   3) 空会话（无提问/无名字且未在生成）不进重启快照、不恢复（reason=empty）；
 *   4) 阴性控制：真实用户消息 / 有名字 / 正在生成仍算数。
 *
 * `--selftest`：把坏实现写进 src 副本，同一套断言必须判红。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SELF), "..");
const SELFTEST = process.argv.includes("--selftest");

if (SELFTEST) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-empty-selftest-"));
  const run = (name, target, mutate) => {
    const copy = path.join(base, name);
    fs.mkdirSync(copy, { recursive: true });
    for (const f of fs.readdirSync(path.join(REPO, "src"))) {
      if (!f.endsWith(".mjs")) continue;
      let text = fs.readFileSync(path.join(REPO, "src", f), "utf8");
      if (f === target) text = mutate(text);
      fs.writeFileSync(path.join(copy, f), text);
    }
    fs.cpSync(path.join(REPO, "src", "plugin-boundary"), path.join(copy, "plugin-boundary"), { recursive: true });
    const res = spawnSync(process.execPath, [SELF], { env: { ...process.env, PI_HUB_EMPTY_SESSION_SRC: copy }, encoding: "utf8" });
    const red = res.status !== 0;
    console.log(`${red ? "PASS" : "FAIL"} selftest:${name}（坏实现必须判红） rc=${res.status}`);
    if (!red) console.log(res.stdout.split("\n").slice(-6).join("\n"));
    return red ? 0 : 1;
  };
  let bad = 0;
  bad += run("notify-counts-as-chat", "sessions-index.mjs", (t) => t.replace("if (trimmed && isSystemNotifyText(trimmed)) continue;", "if (false) continue;"));
  bad += run("snapshot-keeps-empty", "admin.mjs", (t) => t.replace(".filter(isMeaningfulLiveSession)", ".slice()"));
  try { fs.rmSync(base, { recursive: true, force: true }); } catch {}
  process.exit(bad ? 1 : 0);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-empty-"));
const SESSIONS = path.join(tmp, "sessions");
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
process.env.PI_HUB_WEB = "off";
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;
for (const d of [SESSIONS, process.env.PI_HUB_CONFIG_DIR, process.env.PI_HUB_UPLOAD_DIR]) fs.mkdirSync(d, { recursive: true });

const SRC_DIR = process.env.PI_HUB_EMPTY_SESSION_SRC ? path.resolve(process.env.PI_HUB_EMPTY_SESSION_SRC) : path.join(REPO, "src");
const { listSessions, readFilePreview } = await import(pathToFileURL(path.join(SRC_DIR, "sessions-index.mjs")).href);
const { snapshotLiveSessions, planResume } = await import(pathToFileURL(path.join(SRC_DIR, "admin.mjs")).href);

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const PROJECT = path.join(SESSIONS, "--w--");
fs.mkdirSync(PROJECT, { recursive: true });
const TS = new Date().toISOString();
function writeFile(name, records) {
  const file = path.join(PROJECT, name);
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return file;
}
const sessionRec = (id, cwd = "/w") => ({ type: "session", id, cwd, timestamp: TS });
const userMsg = (id, text) => ({ type: "message", id, timestamp: TS, message: { role: "user", content: [{ type: "text", text }] } });

// 1) 只有系统通知（重启续接）的会话仍算空会话
const notice = "【pi:restart:resume】hub 重启/更新打断了上一轮执行，请检查盘上最新进度并继续。";
const notifyFile = writeFile("notify.jsonl", [sessionRec("s-notify"), userMsg("u1", notice)]);
// 2) 后续提问只改变空会话状态，不改变标题。
const mixedFile = writeFile("notify-then-real.jsonl", [
  sessionRec("s-notify-real"),
  userMsg("u1", "【pi:restart:resume】继续"),
  { type: "custom", data: "x".repeat(65536) }, // 后续真实消息在首个索引窗口以外
  userMsg("u2", "帮我看下这个报错"),
]);
// 3) 普通真实提问（阴性控制）
writeFile("real.jsonl", [sessionRec("s-real"), userMsg("u1", "普通提问正文")]);

const rows = listSessions({ limit: 100 });
const byId = new Map(rows.map((r) => [r.id, r]));

check(
  "仅系统通知的会话 ⇒ empty=true，仍有首条 user 摘要",
  byId.get("s-notify")?.empty === true && byId.get("s-notify")?.preview === notice,
  JSON.stringify({ empty: byId.get("s-notify")?.empty, preview: byId.get("s-notify")?.preview }),
);
check(
  "系统通知 + 真实提问 ⇒ empty=false，标题仍是首条 user",
  byId.get("s-notify-real")?.empty === false && byId.get("s-notify-real")?.preview === "【pi:restart:resume】继续",
  JSON.stringify({ empty: byId.get("s-notify-real")?.empty, preview: byId.get("s-notify-real")?.preview }),
);
check("阴性控制：真实提问会话 empty=false / preview 正确", byId.get("s-real")?.empty === false && byId.get("s-real")?.preview === "普通提问正文");
check("续会话取首条 user，不按标签跳过", readFilePreview(notifyFile) === byId.get("s-notify")?.preview && readFilePreview(mixedFile) === "【pi:restart:resume】继续");

// 4) 重启快照跳过空会话；有名字/正在生成的保留
const LIVE = [
  { id: "empty-idle", cwd: "/w", sessionFile: "/w/e.jsonl", name: null, firstUserText: null, status: "idle", isStreaming: false, isCompacting: false },
  { id: "named", cwd: "/w", sessionFile: "/w/n.jsonl", name: "会话甲", firstUserText: null, status: "idle", isStreaming: false, isCompacting: false },
  { id: "streaming", cwd: "/w", sessionFile: "/w/s.jsonl", name: null, firstUserText: null, status: "running", isStreaming: true, isCompacting: false },
];
const snap = snapshotLiveSessions({ list: () => LIVE }, { at: TS });
check(
  "snapshotLiveSessions 跳过空 idle 会话（保留有名字/流式中）",
  snap.length === 2 && snap.some((r) => r.sessionId === "named") && snap.some((r) => r.sessionId === "streaming") && !snap.some((r) => r.sessionId === "empty-idle"),
  JSON.stringify(snap.map((r) => r.sessionId)),
);

const resumed = snapshotLiveSessions({ list: () => [
  { id: "only-notice", sessionFile: notifyFile, firstUserText: readFilePreview(notifyFile), status: "idle" },
  { id: "also-chat", sessionFile: mixedFile, firstUserText: readFilePreview(mixedFile), status: "idle" },
] });
check("有标题不代表需要重启恢复：只有通知时跳过，后续有对话时保留", resumed.length === 1 && resumed[0].sessionId === "also-chat");

// 5) planResume 跳过旧版快照里的空会话（reason=empty）；阴性控制：有标题仍进候选
const legacy = [
  { sessionId: "old-empty", cwd: "/w", title: null, sessionFile: "/w/e.jsonl", wasStreaming: false },
  { sessionId: "old-named", cwd: "/w", title: "会话乙", sessionFile: "/w/b.jsonl", wasStreaming: false },
];
const plan = planResume({ interrupted: legacy, enabled: true, configDir: path.join(tmp, "cfg-none") });
check(
  "planResume 跳过空快照（reason=empty），有标题会话仍恢复",
  plan.candidates.length === 1 && plan.candidates[0].id === "old-named" &&
    plan.skipped.some((s) => s.sessionId === "old-empty" && s.reason === "empty"),
  JSON.stringify(plan),
);
const planExplicit = planResume({
  interrupted: [{ sessionId: "explicit-empty", cwd: "/w", title: "旧标题", sessionFile: "/w/x.jsonl", wasStreaming: false, empty: true }],
  enabled: true,
});
check("显式 empty:true 的快照不恢复（即便有历史标题）", planExplicit.candidates.length === 0 && planExplicit.skipped.some((s) => s.reason === "empty"), JSON.stringify(planExplicit));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nEMPTY-SESSION: ${failures === 0 ? "OK" : `FAIL (${failures})`}`);
process.exit(failures === 0 ? 0 : 1);
