#!/usr/bin/env node
// K3 重启续接（ops-stability-r1 lane V）：意图 / TTL / 开关三源 / open + 重建后投一条继续系统提示。
// 纯函数 + 注入 registry 的 AdminControl；不 spawn 真进程、不碰真配置目录。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-restart-resume-"));
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
// 隔离：子代理 run 根指到本测试 tmp 夹具（绝不读本机真实 run 目录）。
process.env.PI_SUBAGENT_RUNS_DIR = path.join(tmp, "subagent-runs");
process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
delete process.env.PI_HUB_RESUME_AFTER_RESTART;
delete process.env.PI_HUB_RESTART_ID;

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const {
  AdminControl,
  RESTART_INTENT_FILE,
  RESTART_RESUME_PROMPT,
  RESTART_RESUME_MAX_AGE_MS,
  clearRestartIntent,
  readRestartIntent,
  restartIntentFresh,
  resumeEnabled,
  snapshotLiveSessions,
  writeRestartIntent,
} = await import("../src/admin.mjs");
const { readSettings, saveSettings } = await import("../src/settings.mjs");
const { STATE_FILES, statePath } = await import("../src/admin.mjs");

const LIVE = [
  { id: "s1", cwd: "/proj/a", sessionFile: "/proj/a/s1.jsonl", name: "会话一", isStreaming: true },
  { id: "s2", cwd: "/proj/b", sessionFile: "/proj/b/s2.jsonl", name: "会话二", isStreaming: false },
];
const fixedNow = Date.parse("2026-12-11T12:00:00.000Z");

function makeConfigDir() {
  const dir = fs.mkdtempSync(path.join(tmp, "cfg-"));
  return dir;
}

function makeControl({ configDir, now = () => fixedNow, env = {} } = {}) {
  const opened = [];
  const prompts = [];
  const registry = {
    list: () => LIVE.map((s) => ({ ...s })),
    open: async (item) => {
      opened.push(item.id);
      return {
        id: item.id,
        command: async (type, payload) => {
          prompts.push({ id: item.id, type, payload });
        },
      };
    },
  };
  const control = new AdminControl({
    configDir,
    registry,
    version: "1.0.0",
    startedAt: new Date(fixedNow).toISOString(),
    env,
    now,
    spawnImpl: () => ({ on() {}, unref() {} }),
    exitSoon: () => {},
    log: () => {},
  });
  return { control, opened, prompts };
}

function writeSnapshot(configDir, snapshot) {
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(statePath(configDir, STATE_FILES.interrupted), JSON.stringify(snapshot));
}

// ---------- 1) 意图文件：格式 / 新鲜度 / 清理 ----------
{
  const dir = makeConfigDir();
  const written = writeRestartIntent(dir, { source: "cli", resume: false, now: fixedNow });
  check("intent 字段冻结（version/at/pid/source/resume）",
    written.version === 1 && written.at === "2026-12-11T12:00:00.000Z" && written.pid === process.pid && written.source === "cli" && written.resume === false,
    JSON.stringify(written));
  const read = readRestartIntent(dir);
  check("readRestartIntent 读回同一份", read?.at === written.at && read?.resume === false);
  check("新鲜度：0 min → true", restartIntentFresh(read, { now: fixedNow + 60_000 }) === true);
  check("新鲜度：11 min → false", restartIntentFresh(read, { now: fixedNow + RESTART_RESUME_MAX_AGE_MS + 60_000 }) === false);
  check("clearRestartIntent 删除文件", clearRestartIntent(dir) === true && readRestartIntent(dir) === null);
  check("再删一次幂等", clearRestartIntent(dir) === false);
}

// ---------- 2) 开关三源优先级 ----------
{
  const dir = makeConfigDir();
  check("三源都未给值 ⇒ 默认关（maintenance-slim-r2 T5 冻结）", resumeEnabled({ env: {}, configDir: dir }) === false);
  check("legacy admin.json true 生效", resumeEnabled({ env: {}, configDir: dir, settings: { resumeAfterRestart: true } }) === true);
  check("legacy admin.json false 仍生效", resumeEnabled({ env: {}, configDir: dir, settings: { resumeAfterRestart: false } }) === false);
  check("env=1 生效", resumeEnabled({ env: { PI_HUB_RESUME_AFTER_RESTART: "1" }, configDir: dir }) === true);
  check("env=0 压过 legacy", resumeEnabled({ env: { PI_HUB_RESUME_AFTER_RESTART: "0" }, configDir: dir, settings: { resumeAfterRestart: true } }) === false);
  saveSettings({ resumeAfterRestart: true }, dir);
  check("settings.json 压过 env=0", resumeEnabled({ env: { PI_HUB_RESUME_AFTER_RESTART: "0" }, configDir: dir }) === true);
  saveSettings({ resumeAfterRestart: false }, dir);
  check("settings.json false 压过 env=1", resumeEnabled({ env: { PI_HUB_RESUME_AFTER_RESTART: "1" }, configDir: dir }) === false);
  check("readSettings 归一化 resumeAfterRestart", readSettings(dir).resumeAfterRestart === false);
}

// ---------- 3) 普通 stop → 下一次 start 不恢复 ----------
{
  const dir = makeConfigDir();
  const { control, opened } = makeControl({ configDir: dir });
  control.captureInterrupted({ reason: "SIGTERM" });
  const snap = JSON.parse(fs.readFileSync(statePath(dir, STATE_FILES.interrupted), "utf8"));
  check("无意图时快照 intent=stop（仍写快照供 UI 展示）", snap.intent === "stop" && snap.sessions.length === 2, JSON.stringify(snap).slice(0, 120));
  const ready = await control.markReady({ startedAt: new Date(fixedNow).toISOString() });
  check("stop 快照 → 不恢复（opened=0）", opened.length === 0 && ready.resume === false, `opened=${opened.length}`);
  const after = JSON.parse(fs.readFileSync(statePath(dir, STATE_FILES.interrupted), "utf8"));
  check("skipped 原因 = not_a_restart", after.sessions.every((s) => s.reason === "not_a_restart"), after.sessions.map((s) => s.reason).join(","));
}

// ---------- 4) 重启意图 + 开关开 → 重建并通知 ----------
{
  const dir = makeConfigDir();
  saveSettings({ resumeAfterRestart: true }, dir);
  const { control, opened, prompts } = makeControl({ configDir: dir });
  writeRestartIntent(dir, { source: "cli", resume: null, now: fixedNow });
  control.captureInterrupted({ reason: "SIGTERM" });
  const snap = JSON.parse(fs.readFileSync(statePath(dir, STATE_FILES.interrupted), "utf8"));
  check("有意图时快照 intent=restart", snap.intent === "restart", snap.intent);
  const ready = await control.markReady({ startedAt: new Date(fixedNow).toISOString(), host: "127.0.0.1", port: 6768 });
  check("开关开 → 恢复 2 个会话", ready.resume === true && ready.resumed === 2 && opened.length === 2, `resumed=${ready.resumed} opened=${opened.length}`);
  check(
    "每个重建的会话分别收到一条默认续接提示",
    prompts.length === LIVE.length && LIVE.every(({ id }) => prompts.some((p) =>
      p.id === id && p.type === "prompt" && p.payload.message === RESTART_RESUME_PROMPT)),
    JSON.stringify(prompts.map((p) => [p.id, p.type])),
  );
  check("意图文件消费后删除", readRestartIntent(dir) === null);
}

// ---------- 5) 开关关 → 不恢复（reason=resume_disabled） ----------
{
  const dir = makeConfigDir();
  saveSettings({ resumeAfterRestart: false }, dir);
  const { control, opened } = makeControl({ configDir: dir });
  writeRestartIntent(dir, { source: "cli", resume: null, now: fixedNow });
  control.captureInterrupted({ reason: "SIGTERM" });
  const ready = await control.markReady({});
  const after = JSON.parse(fs.readFileSync(statePath(dir, STATE_FILES.interrupted), "utf8"));
  check("开关关 → opened=0", opened.length === 0 && ready.resume === false);
  check("skipped 原因 = resume_disabled", after.sessions.every((s) => s.reason === "resume_disabled"), after.sessions.map((s) => s.reason).join(","));
}

// ---------- 6) 显式 --resume / --no-resume 压过开关 ----------
{
  const dir = makeConfigDir();
  const { control, opened } = makeControl({ configDir: dir });
  writeRestartIntent(dir, { source: "cli", resume: true, now: fixedNow });
  control.captureInterrupted({ reason: "SIGTERM" });
  const ready = await control.markReady({});
  check("意图显式 resume:true → 恢复", ready.resume === true && opened.length === 2);

  const dir2 = makeConfigDir();
  saveSettings({ resumeAfterRestart: true }, dir2);
  const second = makeControl({ configDir: dir2 });
  writeRestartIntent(dir2, { source: "cli", resume: false, now: fixedNow });
  second.control.captureInterrupted({ reason: "SIGTERM" });
  const ready2 = await second.control.markReady({});
  const snap2 = JSON.parse(fs.readFileSync(statePath(dir2, STATE_FILES.interrupted), "utf8"));
  check("意图 resume:false 压过开关开 → 不恢复", ready2.resume === false && second.opened.length === 0);
  check("resume:false 的 skipped 原因 = resume_disabled", snap2.sessions.every((s) => s.reason === "resume_disabled"));

  const dir3 = makeConfigDir();
  const third = makeControl({ configDir: dir3 });
  writeRestartIntent(dir3, { source: "cli", resume: false, now: fixedNow });
  third.control.captureInterrupted({ reason: "SIGTERM" });
  const ready3 = await third.control.markReady({});
  check("意图显式 resume:false → 不恢复", ready3.resume === false && third.opened.length === 0);
}

// ---------- 7) TTL：快照 > 10 min → 不恢复 ----------
{
  const dir = makeConfigDir();
  saveSettings({ resumeAfterRestart: true }, dir);
  const oldAt = new Date(fixedNow - RESTART_RESUME_MAX_AGE_MS - 60_000).toISOString();
  writeSnapshot(dir, { at: oldAt, reason: "SIGTERM", intent: "restart", resume: true, sessions: snapshotLiveSessions({ list: () => LIVE }) });
  const { control, opened } = makeControl({ configDir: dir });
  const ready = await control.markReady({});
  const after = JSON.parse(fs.readFileSync(statePath(dir, STATE_FILES.interrupted), "utf8"));
  check("过期快照 → opened=0", opened.length === 0 && ready.resume === false);
  check("skipped 原因 = expired", after.sessions.every((s) => s.reason === "expired"), after.sessions.map((s) => s.reason).join(","));
}

// ---------- 8) admin 重启记录 matched 但快照 intent=stop → 不恢复 ----------
{
  const dir = makeConfigDir();
  saveSettings({ resumeAfterRestart: true }, dir);
  writeSnapshot(dir, {
    at: new Date(fixedNow).toISOString(),
    reason: "SIGTERM",
    intent: "stop",
    sessions: snapshotLiveSessions({ list: () => LIVE }),
  });
  const { control, opened } = makeControl({ configDir: dir });
  const ready = await control.markReady({});
  check("快照 intent=stop 时即使有开关也不恢复", opened.length === 0 && ready.resume === false);
}

console.log(`\nRESTART-RESUME: ${failures === 0 ? "OK" : `FAIL (${failures})`}`);
process.exit(failures === 0 ? 0 : 1);
