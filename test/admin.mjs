#!/usr/bin/env node
/**
 * src/admin.mjs 单测 + 管理路由端到端（PLAN update-settings-r1 §2.3 / §2.4）。
 *
 * 为什么必须注入：restart/update 真的会重启进程、真的会跑 npm；单测里都用假 registry /
 * 假 spawn / 假退出回调，只验「判定 + 落盘 + 调度参数」，不碰真的进程与网络。
 * 端到端那段用真 http server（127.0.0.1:0）+ 注入 exit，验鉴权/confirm/busy/403 门禁。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-admin-"));
process.env.PI_HUB_CONFIG_DIR = tmp;
// 隔离：子代理 run 根指到本测试 tmp 夹具（绝不读本机真实 run 目录）。
process.env.PI_SUBAGENT_RUNS_DIR = path.join(tmp, "subagent-runs");
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_ALLOW_SELF_UPDATE;
delete process.env.PI_HUB_RESTART_ID;
delete process.env.PI_HUB_RESUME_AFTER_RESTART;
// doctor 重跑测试：不真的拉起本机 pi（否则每跑一次要等 rpc 超时），让 spawn 立即失败。
process.env.PI_HUB_PI_BIN = "/nonexistent/pi-missing";

const adminMod = await import("../src/admin.mjs");
const {
  AdminControl,
  applyResume,
  detectSystemdOwnership,
  resumeEligibility,
  LOG_TAIL_CHARS,
  parseSystemdOwnership,
  planResume,
  readAdminSettings,
  readLogTail,
  readState,
  RESTART_RESUME_PROMPT,
  restartModeOf,
  resumeEnabled,
  resumeSkipReason,
  SELF_UPDATE_HINT,
  selfUpdateHint,
  SELF_UPDATE_CUSTOM_HINT,
  snapshotLiveSessions,
  STATE_FILES,
  SYSTEMD_PROBE_TIMEOUT_MS,
  systemdUnitOf,
  updateCommandOf,
  writeAdminSettings,
  writeState,
} = adminMod;
const { HttpError } = await import("../src/registry.mjs");
const { createHubServer } = await import("../src/server.mjs");
const { HUB_VERSION } = await import("../src/update-check.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const checkEq = (name, actual, expected) =>
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`);

/** 假 registry：只记 open() 调用，list() 返回注入的快照。**没有 prompt/steer 任何写接口**。 */
function fakeRegistry({ sessions = [], failWith = null } = {}) {
  const opens = [];
  return {
    opens,
    list: () => sessions,
    async open(opts) {
      opens.push(opts);
      const failure = typeof failWith === "function" ? failWith(opts) : failWith;
      if (failure) throw failure;
      return { id: opts.id, snapshot: () => ({ id: opts.id }) };
    },
  };
}

/** 假子进程：EventEmitter + kill/unref，测试自己 emit("close", code)。 */
function fakeChild() {
  const child = new EventEmitter();
  child.killed = null;
  child.kill = (signal) => {
    child.killed = signal;
    return true;
  };
  child.unref = () => {};
  return child;
}

const LIVE = [
  { id: "s-live-1", cwd: "/tmp/proj", name: "修个 bug", sessionFile: "/tmp/proj/s1.jsonl", isStreaming: true, status: "streaming" },
  { id: "s-idle-2", cwd: "/tmp/proj", name: null, firstUserText: "看下这个报错", sessionFile: null, isStreaming: false, status: "idle" },
];

// ---------- 1) 重启模式判定（env 只算「可能」，真正算数的是 unit 归属） ----------
check("没有 systemd env ⇒ reexec", restartModeOf({}) === "reexec");
check("只有 INVOCATION_ID（继承来的 env）⇒ reexec（保守，不再盲选 systemd）", restartModeOf({ INVOCATION_ID: "abc" }) === "reexec");
check("只有 SYSTEMD_EXEC_PID ⇒ reexec", restartModeOf({ SYSTEMD_EXEC_PID: "1234" }) === "reexec");
check("env + unit 真指向本进程 ⇒ systemd", restartModeOf({ INVOCATION_ID: "abc" }, { owned: true }) === "systemd");
check("env + unit 不指向本进程 ⇒ reexec", restartModeOf({ INVOCATION_ID: "abc" }, { owned: false }) === "reexec");
check("PI_HUB_NO_SYSTEMD=1 强制 reexec（即使 unit 真指向本进程）", restartModeOf({ PI_HUB_NO_SYSTEMD: "1", INVOCATION_ID: "abc" }, { owned: true }) === "reexec");
check("unit 名可覆盖（PI_HUB_SYSTEMD_UNIT）", systemdUnitOf({}) === "pi-hub" && systemdUnitOf({ PI_HUB_SYSTEMD_UNIT: "pi-hub-2" }) === "pi-hub-2");

{
  const ownedOut = `MainPID=${process.pid}\nLoadState=loaded\nActiveState=active`;
  const parsed = parseSystemdOwnership(ownedOut);
  check("parseSystemdOwnership：loaded+active+MainPID=pid ⇒ owned", parsed.owned === true && parsed.mainPid === process.pid && parsed.loadState === "loaded");
  check("parseSystemdOwnership：MainPID 不匹配 ⇒ 不算 owned", parseSystemdOwnership("MainPID=1\nLoadState=loaded\nActiveState=active").owned === false);
  check("parseSystemdOwnership：unit 未加载（not-found）⇒ 不算 owned", parseSystemdOwnership(`MainPID=${process.pid}\nLoadState=not-found\nActiveState=inactive`).owned === false);
  check("parseSystemdOwnership：乱输出 / 空 ⇒ 不算 owned", parseSystemdOwnership("").owned === false && parseSystemdOwnership(null).owned === false && parseSystemdOwnership("garbage").owned === false);

  const calls = [];
  const owned = await detectSystemdOwnership({ unit: "pi-hub", runner: async (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { ok: true, stdout: ownedOut }; } });
  check("detectSystemdOwnership：只查 MainPID,LoadState,ActiveState + 4 s 超时", calls[0]?.cmd === "systemctl" && JSON.stringify(calls[0]?.args) === JSON.stringify(["--user", "show", "pi-hub", "-p", "MainPID,LoadState,ActiveState"]) && calls[0]?.opts?.timeout === SYSTEMD_PROBE_TIMEOUT_MS && SYSTEMD_PROBE_TIMEOUT_MS === 4000, JSON.stringify(calls[0]?.args ?? []));
  check("detectSystemdOwnership：匹配 ⇒ owned 且无 reason", owned.owned === true && owned.reason === null, JSON.stringify(owned));
  const mismatch = await detectSystemdOwnership({ unit: "pi-hub", runner: async () => ({ ok: true, stdout: "MainPID=999999\nLoadState=loaded\nActiveState=active" }) });
  check("detectSystemdOwnership：MainPID 不匹配 ⇒ owned=false + 一行原因", mismatch.owned === false && /MainPID=999999/.test(mismatch.reason ?? ""), mismatch.reason ?? "");
  const failed = await detectSystemdOwnership({ unit: "pi-hub", runner: async () => ({ ok: false, code: 1, stdout: "", stderr: "Failed to connect to bus" }) });
  check("detectSystemdOwnership：命令失败 ⇒ owned=false（不让重启失败）", failed.owned === false && /Failed to connect/.test(failed.reason ?? ""), failed.reason ?? "");
  const thrown = await detectSystemdOwnership({ unit: "pi-hub", runner: async () => { throw new Error("ENOENT systemctl"); } });
  check("detectSystemdOwnership：runner 抛错 ⇒ owned=false（不抛出去）", thrown.owned === false && /ENOENT/.test(thrown.reason ?? ""), thrown.reason ?? "");
}

// ---------- 2) 会话快照 ----------
{
  const rows = snapshotLiveSessions(fakeRegistry({ sessions: LIVE }), { at: "2026-12-07T00:00:00.000Z" });
  checkEq("快照只留重建 idle 会话所需字段（含 sessionFile/wasStreaming）", rows, [
    { sessionId: "s-live-1", title: "修个 bug", cwd: "/tmp/proj", sessionFile: "/tmp/proj/s1.jsonl", wasStreaming: true, at: "2026-12-07T00:00:00.000Z" },
    { sessionId: "s-idle-2", title: "看下这个报错", cwd: "/tmp/proj", sessionFile: null, wasStreaming: false, at: "2026-12-07T00:00:00.000Z" },
  ]);
}

// ---------- 3) 恢复开关与计划 ----------
check("resume 三源都未给值 ⇒ 默认关（T5 冻结）", resumeEnabled({ settings: {}, env: {} }) === false);
check("legacy admin.json false 仍生效", resumeEnabled({ settings: { resumeAfterRestart: false }, env: {} }) === false);
check("env PI_HUB_RESUME_AFTER_RESTART 优先于设置", resumeEnabled({ settings: { resumeAfterRestart: false }, env: { PI_HUB_RESUME_AFTER_RESTART: "1" } }) === true);
check("env =0 也能把设置里的 true 压下去", resumeEnabled({ settings: { resumeAfterRestart: true }, env: { PI_HUB_RESUME_AFTER_RESTART: "0" } }) === false);
check("本次重启请求里的 resume 优先于持久化设置", resumeEnabled({ settings: { resumeAfterRestart: false }, env: {}, pendingRestart: { resume: true } }) === true);
check("本次重启请求里的 resume:false 优先于默认开", resumeEnabled({ settings: {}, env: {}, pendingRestart: { resume: false } }) === false);

{
  const rows = [
    { sessionId: "a", cwd: "/tmp", title: "A", sessionFile: "/tmp/a.jsonl", wasStreaming: true },
    { sessionId: "b", cwd: "/tmp", title: "B", sessionFile: null, wasStreaming: false },
    { sessionId: "c", cwd: null, title: "C", sessionFile: "/tmp/c.jsonl", wasStreaming: false },
    { sessionId: null, cwd: "/tmp", title: "坏行", sessionFile: "/tmp/x.jsonl" },
  ];
  const off = planResume({ interrupted: rows, enabled: false });
  check("关着恢复 ⇒ 计划为空（绝不 spawn 任何会话）", off.enabled === false && off.candidates.length === 0);
  check("关着也照样把结构性坏行标成 skipped（可解释）", off.skipped.map((s) => s.reason).join(",") === "no_session_file,no_cwd,invalid_snapshot", JSON.stringify(off.skipped));
  const on = planResume({ interrupted: rows, enabled: true });
  checkEq("开着恢复 ⇒ 只把「有 sessionFile + 有 cwd」的快照排进计划", on.candidates, [
    { id: "a", cwd: "/tmp", name: "A", sessionFile: "/tmp/a.jsonl" },
  ]);
  check("缺 sessionFile / cwd 的记 skipped", on.skipped.map((s) => `${s.sessionId}:${s.reason}`).join(",") === "b:no_session_file,c:no_cwd,null:invalid_snapshot");
}

// ---------- 3.5) 重启控制台：勾选白名单 + per-session 继续提示 ----------
{
  const rows = [
    { sessionId: "keep", cwd: "/tmp", title: "保留", sessionFile: "/tmp/keep.jsonl", wasStreaming: true, resumeSelected: true, prompt: "自定义继续" },
    { sessionId: "drop", cwd: "/tmp", title: "取消", sessionFile: "/tmp/drop.jsonl", wasStreaming: false, resumeSelected: false },
  ];
  const plan = planResume({ interrupted: rows, enabled: true, configDir: path.join(tmp, "cfg-none") });
  check(
    "planResume：resumeSelected=false 记 skipped reason=deselected（不 open、不重发）",
    plan.skipped.length === 1 && plan.skipped[0].sessionId === "drop" && plan.skipped[0].reason === "deselected",
    JSON.stringify(plan.skipped),
  );
  check(
    "planResume：per-session prompt 带进 candidate.continuePrompt",
    plan.candidates.length === 1 && plan.candidates[0].id === "keep" && plan.candidates[0].continuePrompt === "自定义继续",
    JSON.stringify(plan.candidates),
  );
  const prompts = [];
  const registry = {
    list: () => [],
    async open(opts) {
      return { id: opts.id, command: async (type, payload) => prompts.push({ type, payload }) };
    },
  };
  const applied = await applyResume({ candidates: plan.candidates, registry });
  check("applyResume：投的是自定义继续提示（不是内置冻结文案）", applied.continued.join(",") === "keep" && prompts[0]?.payload?.message === "自定义继续", JSON.stringify(prompts));
  check(
    "resumeEligibility：可重建/缺文件/空会话/inactive 四类原因",
    resumeEligibility({ id: "x", cwd: "/t", sessionFile: "/t/x.jsonl", name: "n", wasStreaming: false }) === null &&
      resumeEligibility({ id: "y", cwd: "/t", sessionFile: null, name: "n" }) === "no_session_file" &&
      resumeEligibility({ id: "z", cwd: "/t", sessionFile: "/t/z.jsonl", name: null, wasStreaming: false }) === "empty" &&
      resumeEligibility({ id: "i", cwd: "/t", sessionFile: "/t/i.jsonl", name: "n" }, { inactiveIds: new Set(["i"]) }) === "inactive",
  );
}

// ---------- 4) 恢复落地：open + 重建后投一条「继续」系统提示 ----------
{
  const registry = fakeRegistry();
  const out = await applyResume({
    candidates: [{ id: "a", cwd: "/tmp", name: "A", sessionFile: "/tmp/a.jsonl" }],
    registry,
    log: () => {},
  });
  checkEq("恢复调用 registry.open 的参数", registry.opens, [{ id: "a", cwd: "/tmp", name: "A", sessionFile: "/tmp/a.jsonl" }]);
  check("恢复成功计入 resumed（假会话无 command ⇒ continueSkipped=no_command，不影响 resumed）", out.resumed.join(",") === "a" && out.skipped.length === 0 && out.continueSkipped[0]?.reason === "no_command", JSON.stringify(out));
}
{
  const mkRegistry = ({ commandImpl = null, failWith = null } = {}) => {
    const prompts = [];
    const opens = [];
    return {
      prompts,
      opens,
      list: () => [],
      async open(opts) {
        opens.push(opts);
        if (failWith) throw failWith;
        return {
          id: opts.id,
          command: async (type, payload, options) => {
            prompts.push({ id: opts.id, type, payload, options });
            if (commandImpl) return commandImpl(opts.id, type, payload, options);
          },
        };
      },
    };
  };
  const registry = mkRegistry();
  const out = await applyResume({
    candidates: [
      { id: "a", cwd: "/tmp", sessionFile: "/tmp/a.jsonl" },
      { id: "b", cwd: "/tmp", sessionFile: "/tmp/b.jsonl" },
      { id: "a", cwd: "/tmp", sessionFile: "/tmp/a.jsonl" },
    ],
    registry,
    log: () => {},
    continueTimeoutMs: 100,
  });
  check("resumed 会话各收到且仅收到 1 条系统提示（重复候选去重）", registry.prompts.length === 2 && out.resumed.length === 2 && out.continued.join(",") === "a,b", JSON.stringify(registry.prompts.map((p) => p.id)));
  check(
    "系统提示文案含 【pi:restart:resume】与「继续」且走 prompt/短超时",
    registry.prompts.every((p) => p.type === "prompt" && p.payload.message.includes("【pi:restart:resume】") && p.payload.message.includes("继续") && p.options.timeoutMs === 100),
    JSON.stringify(registry.prompts[0]),
  );
  const lockedReg = mkRegistry({ failWith: new HttpError(409, "session is locked by another pi process", "session_locked") });
  const lockedOut = await applyResume({ candidates: [{ id: "s", cwd: "/tmp", sessionFile: "/tmp/s.jsonl" }], registry: lockedReg });
  check("open 失败的 skipped 会话不投继续提示", lockedReg.prompts.length === 0 && lockedOut.resumed.length === 0 && lockedOut.skipped[0]?.reason === "lock_conflict");
  const idemReg = mkRegistry();
  const idemOut = await applyResume({ candidates: [{ id: "a", cwd: "/tmp", sessionFile: "/tmp/a.jsonl" }], registry: idemReg, alreadyNotified: new Set(["a"]) });
  check("已通知过的 sessionId 不重投（幂等）", idemReg.prompts.length === 0 && idemOut.resumed.join(",") === "a" && idemOut.continueSkipped[0]?.reason === "already_notified");
  const mixedReg = mkRegistry({
    commandImpl: (id) => {
      if (id === "bad") throw new Error("prompt rejected");
      if (id === "slow") return new Promise(() => {});
    },
  });
  const t0 = Date.now();
  const mixedOut = await applyResume({
    candidates: [
      { id: "bad", cwd: "/tmp", sessionFile: "/tmp/bad.jsonl" },
      { id: "slow", cwd: "/tmp", sessionFile: "/tmp/slow.jsonl" },
      { id: "ok", cwd: "/tmp", sessionFile: "/tmp/ok.jsonl" },
    ],
    registry: mixedReg,
    log: () => {},
    continueTimeoutMs: 20,
  });
  const reasons = Object.fromEntries(mixedOut.continueSkipped.map((s) => [s.sessionId, s.reason]));
  check(
    "prompt 失败/超时：resumed 仍全部计数，其余会话照投，原因入 continueSkipped",
    mixedOut.resumed.length === 3 && mixedOut.continued.join(",") === "ok" && reasons.bad === "prompt_failed" && reasons.slow === "prompt_timeout",
    JSON.stringify({ continued: mixedOut.continued, reasons, elapsed: Date.now() - t0 }),
  );
  check("超时不隔太久（<1s）", Date.now() - t0 < 1000, `elapsed=${Date.now() - t0}`);
}
{
  const locked = new HttpError(409, "session is locked by another pi process", "session_locked");
  const out = await applyResume({ candidates: [{ id: "a", cwd: "/tmp", sessionFile: "/tmp/a.jsonl" }], registry: fakeRegistry({ failWith: locked }) });
  check("锁冲突 ⇒ skipped + reason=lock_conflict（不影响别条/启动）", out.skipped[0]?.reason === "lock_conflict", JSON.stringify(out.skipped));
  const missing = Object.assign(new Error("no such file or directory"), { code: "ENOENT" });
  const miss = await applyResume({ candidates: [{ id: "b", cwd: "/tmp", sessionFile: "/tmp/b.jsonl" }], registry: fakeRegistry({ failWith: missing }) });
  check("会话文件缺失 ⇒ file_missing", miss.skipped[0]?.reason === "file_missing", JSON.stringify(miss.skipped));
  const tooMany = new HttpError(429, "too many live sessions (max 3)", "too_many_live");
  const many = await applyResume({ candidates: [{ id: "c", cwd: "/tmp", sessionFile: "/tmp/c.jsonl" }], registry: fakeRegistry({ failWith: tooMany }) });
  check("超过 MAX_LIVE ⇒ too_many_live", many.skipped[0]?.reason === "too_many_live");
  check("错误分类兜底 open_failed", resumeSkipReason(new Error("boom")) === "open_failed" && resumeSkipReason({ code: "EACCES" }) === "permission_denied");
}

// ---------- 5) 状态文件（0600）与设置 ----------
{
  const dir = fs.mkdtempSync(path.join(tmp, "state-"));
  writeAdminSettings(dir, { resumeAfterRestart: true });
  const file = path.join(dir, STATE_FILES.admin);
  check("admin.json 落盘且 0600", fs.existsSync(file) && (fs.statSync(file).mode & 0o777) === 0o600, `mode=${(fs.statSync(file).mode & 0o777).toString(8)}`);
  check("设置读回", readAdminSettings(dir).resumeAfterRestart === true);
  writeAdminSettings(dir, { resumeAfterRestart: "yes" });
  check("非 true 一律当 false（不猜真值）", readAdminSettings(dir).resumeAfterRestart === false);
  const emptyDir = fs.mkdtempSync(path.join(tmp, "no-admin-"));
  check("admin.json 未给值 ⇒ null（不冒充显式 false）", readAdminSettings(emptyDir).resumeAfterRestart === null);
  check("readState 对缺失文件返回 null（不抛）", readState(dir, "nope.json") === null);
  writeState(dir, "log.txt", { a: 1 });
  check("writeState 写 JSON 且可读回", readState(dir, "log.txt").a === 1);
  const logFile = path.join(dir, "update.log");
  fs.writeFileSync(logFile, "x".repeat(LOG_TAIL_CHARS + 500));
  check(`readLogTail 最多 ${LOG_TAIL_CHARS} 字符（取尾部）`, readLogTail(logFile).length === LOG_TAIL_CHARS && readLogTail(logFile).endsWith("x"));
  check("readLogTail 读不到给 null", readLogTail(path.join(dir, "missing.log")) === null);
}

// ---------- 6) AdminControl：restart 调度 ----------
const NOT_OUR_UNIT = { ok: true, stdout: "MainPID=0\nLoadState=not-found\nActiveState=inactive" };

function makeAdmin({
  env = {},
  registry = fakeRegistry({ sessions: LIVE }),
  spawnImpl = () => fakeChild(),
  runner = async () => NOT_OUR_UNIT,
  dir = null,
  installableProvider = async () => ({ version: "0.94.0", source: "npm-registry", checkedAt: "2026-12-07T00:00:00.000Z", errorCode: null }),
  runHotUpdateImpl = null,
  canSwitch = null,
  acquireWriteFence = null,
  entry = "/tmp/fake-prefix/bin/pi-hub.mjs",
  hotUpdateOptions = null,
} = {}) {
  const configDir = dir ?? fs.mkdtempSync(path.join(tmp, "admin-"));
  const calls = { exit: 0 };
  const control = new AdminControl({
    configDir,
    registry,
    version: HUB_VERSION,
    startedAt: "2026-12-07T00:00:00.000Z",
    log: () => {},
    env,
    now: () => Date.parse("2026-12-07T01:00:00.000Z"),
    spawnImpl,
    runner,
    boundAddress: () => ({ host: "127.0.0.1", port: 6799 }),
    exitSoon: () => {
      calls.exit += 1;
    },
    entry,
    installableProvider,
    runHotUpdateImpl,
    canSwitch,
    acquireWriteFence,
    hotUpdateOptions,
  });
  return { control, configDir, calls, registry };
}

{
  const spawned = [];
  const { control, configDir, calls } = makeAdmin({ env: {}, spawnImpl: (...args) => { spawned.push(args); return fakeChild(); } });
  const result = await control.scheduleRestart({ confirm: "restart", resume: true, reason: "手机点重启" });
  check("202 正文：restartId/mode/etaMs/resume/liveSessions", Boolean(result.restartId) && result.mode === "reexec" && result.etaMs > 0 && result.resume === true && result.liveSessions === 2, JSON.stringify(result));
  check("reexec：同一个 node + 同一份 argv", spawned[0]?.[0] === process.execPath && JSON.stringify(spawned[0]?.[1]) === JSON.stringify(process.argv.slice(1)), JSON.stringify(spawned[0]?.slice(0, 2)));
  const options = spawned[0]?.[2] ?? {};
  check("reexec 传 PI_HUB_WAIT_PORT_FREE/PI_HUB_PORT/PI_HUB_HOST/PI_HUB_RESTART_ID", options.detached === true && options.stdio === "ignore" && options.env.PI_HUB_WAIT_PORT_FREE === "1" && options.env.PI_HUB_PORT === "6799" && options.env.PI_HUB_HOST === "127.0.0.1" && options.env.PI_HUB_RESTART_ID === result.restartId, JSON.stringify({ ...options.env, PATH: undefined }));
  check("不调用 pi-hub restart CLI（argv 里没有 restart 子命令）", !(spawned[0]?.[1] ?? []).includes("restart"));
  const restartState = readState(configDir, STATE_FILES.restart);
  check("restart.json：scheduled + 同一 id + resume 标记 0600", restartState?.state === "scheduled" && restartState.id === result.restartId && restartState.resume === true && (fs.statSync(path.join(configDir, STATE_FILES.restart)).mode & 0o777) === 0o600);
  const interrupted = readState(configDir, STATE_FILES.interrupted);
  check("interrupted.json 记录 live 会话（含 sessionFile/wasStreaming）", interrupted?.sessions?.length === 2 && interrupted.sessions[0].sessionFile === "/tmp/proj/s1.jsonl" && interrupted.sessions[0].wasStreaming === true, JSON.stringify(interrupted?.sessions));
  check("已安排退出（响应后 ~300 ms 由调用方关服务）", calls.exit === 1);
  let busy = null;
  try {
    await control.scheduleRestart({ confirm: "restart" });
  } catch (err) {
    busy = err;
  }
  check("同一时刻只允许一个重启/更新 ⇒ 409 busy", busy?.status === 409 && busy.code === "busy", `${busy?.status} ${busy?.code}`);
  check("restartState 按 id 取回", control.restartState(result.restartId).id === result.restartId);
  let unknown = null;
  try {
    control.restartState("nope");
  } catch (err) {
    unknown = err;
  }
  check("未知 restartId ⇒ 404", unknown?.status === 404 && unknown.code === "unknown_restart_id");
}

{
  // T5 冻结：即使 systemd env 齐、unit 真指向本进程，默认也不 systemctl --user restart（统一 reexec）。
  const spawned = [];
  const probes = [];
  const { control } = makeAdmin({
    env: { INVOCATION_ID: "x", PI_HUB_SYSTEMD_UNIT: "pi-hub-2" },
    spawnImpl: (...args) => { spawned.push(args); return fakeChild(); },
    runner: async (cmd, args, opts) => {
      probes.push({ cmd, args, timeout: opts?.timeout });
      return { ok: true, stdout: `MainPID=${process.pid}\nLoadState=loaded\nActiveState=active` };
    },
  });
  const result = await control.scheduleRestart({ confirm: "restart" });
  check("systemd 冻结默认：unit 归属成立也走 reexec（不 spawn systemctl）", result.mode === "reexec" && spawned[0]?.[0] === process.execPath && !spawned.some((c) => c[0] === "systemctl"), JSON.stringify(spawned[0]?.slice(0, 2)));
  check("systemd 冻结默认：连只读归属探测都不打", probes.length === 0, String(probes.length));
}
{
  // 旧路径（显式 PI_HUB_ENABLE_FROZEN_SYSTEMD_INSTALL=1）：unit 真的指向本进程才走 systemctl（unit 名可覆盖）
  const spawned = [];
  const probes = [];
  const { control, configDir } = makeAdmin({
    env: { INVOCATION_ID: "x", PI_HUB_SYSTEMD_UNIT: "pi-hub-2", PI_HUB_ENABLE_FROZEN_SYSTEMD_INSTALL: "1" },
    spawnImpl: (...args) => { spawned.push(args); return fakeChild(); },
    runner: async (cmd, args, opts) => {
      probes.push({ cmd, args, timeout: opts?.timeout });
      return { ok: true, stdout: `MainPID=${process.pid}\nLoadState=loaded\nActiveState=active` };
    },
  });
  const result = await control.scheduleRestart({ confirm: "restart" });
  check("systemd：systemctl --user restart <unit>（unit 可覆盖）", result.mode === "systemd" && spawned[0]?.[0] === "systemctl" && JSON.stringify(spawned[0]?.[1]) === JSON.stringify(["--user", "restart", "pi-hub-2"]), JSON.stringify(spawned[0]?.slice(0, 2)));
  check("走 systemd 之前先确认 unit 归属（systemctl show <unit> -p MainPID,...）", probes.length === 1 && JSON.stringify(probes[0].args) === JSON.stringify(["--user", "show", "pi-hub-2", "-p", "MainPID,LoadState,ActiveState"]) && probes[0].timeout === SYSTEMD_PROBE_TIMEOUT_MS, JSON.stringify(probes[0]?.args ?? []));
  check("systemd 路径不传 PI_HUB_RESTART_ID（新进程靠时间窗认领）", spawned[0]?.[2]?.env === undefined);
  check("systemd 判定写进 restart.json（客户端轮询看到同一个 mode）", readState(configDir, STATE_FILES.restart)?.mode === "systemd");
}

{
  // 继承 systemd env、但 unit 不指向本进程（手工起的 hub）：必须回退 reexec，绝不 systemctl
  const spawned = [];
  const { control } = makeAdmin({
    env: { INVOCATION_ID: "inherited-from-session" },
    spawnImpl: (...args) => { spawned.push(args); return fakeChild(); },
    runner: async () => ({ ok: true, stdout: "MainPID=2786646\nLoadState=loaded\nActiveState=active" }),
  });
  const result = await control.scheduleRestart({ confirm: "restart" });
  check("MainPID 不匹配 ⇒ 回退 reexec（不碰别人的 unit）", result.mode === "reexec" && spawned[0]?.[0] === process.execPath && JSON.stringify(spawned[0]?.[1]) === JSON.stringify(process.argv.slice(1)), JSON.stringify(spawned[0]?.slice(0, 2)));
  check("status.mode 与真正按下重启的 mode 一致", (await control.status()).mode === "reexec");
}

{
  // unit 未加载 / systemctl 不可用：都回退 reexec，重启照常成功
  for (const [name, runner] of [
    ["unit 未加载", async () => ({ ok: true, stdout: `MainPID=${process.pid}\nLoadState=not-found\nActiveState=inactive` })],
    ["systemctl 失败", async () => ({ ok: false, code: 1, stdout: "", stderr: "Failed to connect to bus" })],
    ["systemctl 不存在", async () => { throw new Error("spawn systemctl ENOENT"); }],
  ]) {
    const spawned = [];
    const { control } = makeAdmin({
      env: { SYSTEMD_EXEC_PID: "2290" },
      spawnImpl: (...args) => { spawned.push(args); return fakeChild(); },
      runner,
    });
    const result = await control.scheduleRestart({ confirm: "restart" });
    check(`${name} ⇒ 回退 reexec（绝不让重启失败）`, result.mode === "reexec" && spawned[0]?.[0] === process.execPath, JSON.stringify(result.mode));
  }
}

{
  // PI_HUB_NO_SYSTEMD=1（容器/无 systemd）：强制 reexec，连探测都不做
  const spawned = [];
  const probes = [];
  const { control } = makeAdmin({
    env: { PI_HUB_NO_SYSTEMD: "1", INVOCATION_ID: "x" },
    spawnImpl: (...args) => { spawned.push(args); return fakeChild(); },
    runner: async (...args) => { probes.push(args); return { ok: true, stdout: `MainPID=${process.pid}\nLoadState=loaded\nActiveState=active` }; },
  });
  const result = await control.scheduleRestart({ confirm: "restart" });
  check("PI_HUB_NO_SYSTEMD=1 ⇒ 强制 reexec", result.mode === "reexec" && spawned[0]?.[0] === process.execPath);
  check("PI_HUB_NO_SYSTEMD=1 时不跑 systemctl 探测（与 cli-control 同一约定）", probes.length === 0, String(probes.length));
}

{
  const { control, configDir, calls } = makeAdmin({ env: {}, spawnImpl: () => { throw new Error("ENOENT npm"); } });
  let failed = null;
  try {
    await control.scheduleRestart({ confirm: "restart" });
  } catch (err) {
    failed = err;
  }
  check("spawn 失败 ⇒ 500 且不退出", failed?.status === 500 && failed.code === "spawn_failed" && calls.exit === 0, `${failed?.status} exit=${calls.exit}`);
  check("spawn 失败也落盘 state=failed（运维面能看见）", readState(configDir, STATE_FILES.restart)?.state === "failed");
  check("spawn 失败后不占着 busy（可以重试）", (await control.status()).restart.inProgress === false);
}

// ---------- 6.5) 重启控制台：status 明细 + 勾选白名单落盘 + 非法值 400 ----------
{
  const { control, configDir } = makeAdmin({ env: {} });
  const status = await control.status();
  const first = status.liveSessions.find((row) => row.id === "s-live-1");
  check(
    "status.liveSessions 带内容/工作区/pid/可重建原因（只增字段）",
    first?.cwd === "/tmp/proj" && first?.resumeEligible === true && first?.resumeSkipReason === null && first?.streaming === true && first?.preview === null,
    JSON.stringify(first),
  );
  const second = status.liveSessions.find((row) => row.id === "s-idle-2");
  check("status.liveSessions：缺 sessionFile 的标 resumeEligible=false + no_session_file", second?.resumeEligible === false && second?.resumeSkipReason === "no_session_file" && second?.preview === "看下这个报错", JSON.stringify(second));
  // 只增（session-ops-panel-r1 Phase 1）：SessionView 权威字段 + service/counts。
  check(
    "status.liveSessions 增 SessionView 字段（presence/work/owner/parked/revivable/revivableReason）",
    first?.presence === "live" && first?.work === "working" && first?.owner === "hub" && first?.parked === false && first?.revivable === false && first?.revivableReason === null && first?.handedOffTo === null && first?.externalOwnerAlive === false,
    JSON.stringify({ presence: first?.presence, work: first?.work, owner: first?.owner, revivable: first?.revivable }),
  );
  check("status.liveSessions 第二行 work=idle/liveness=inactive", second?.work === "idle" && second?.liveness === "inactive" && second?.presence === "live", JSON.stringify({ work: second?.work, liveness: second?.liveness }));
  check(
    "status.service 形状（running/pid/startedAt/version/installedVersion/versionSkew/listen/mode/restartable/modeReason/systemd/systemdAt）",
    status.service?.running === true && status.service?.pid === process.pid && typeof status.service?.startedAt === "string" && status.service?.version === HUB_VERSION && typeof status.service?.installedVersion === "string" && status.service?.versionSkew === false && typeof status.service?.listen?.port === "number" && status.service?.mode === "reexec" && status.service?.restartable === true && Object.hasOwn(status.service, "modeReason") && Object.hasOwn(status.service, "systemd") && Object.hasOwn(status.service, "systemdAt"),
    JSON.stringify(status.service),
  );
  checkEq("status.counts 聚合（live/working/parked/inactive/revivable）", status.counts, { live: 2, working: 1, parked: 0, inactive: 0, revivable: 0 });
  check("status.canOperate 默认 true", status.canOperate === true);
  // 复核 P2-2：`systemdAt` 只在真探测时更新（缓存命中不刷新新鲜度）。
  {
    await control.restartMode();
    const probedFirst = control.systemdProbedAt;
    await new Promise((r) => setTimeout(r, 5));
    await control.restartMode();
    check("systemdAt 只在实际探测时更新（缓存命中不刷新）", typeof probedFirst === "string" && control.systemdProbedAt === probedFirst, `${probedFirst} -> ${control.systemdProbedAt}`);
  }
  const result = await control.scheduleRestart({ confirm: "restart", resume: true, resumeSessions: ["s-live-1"], resumePrompts: { "s-live-1": "只继续这个" } });
  check("scheduleRestart 回显 selectedSessions 计数 + 白名单", result.selectedSessions === 1, JSON.stringify(result));
  const snap = readState(configDir, STATE_FILES.interrupted);
  const kept = snap?.sessions?.find((row) => row.sessionId === "s-live-1");
  const dropped = snap?.sessions?.find((row) => row.sessionId === "s-idle-2");
  check("interrupted.json：白名单内 resumeSelected=true + prompt，白名单外 resumeSelected=false", kept?.resumeSelected === true && kept?.prompt === "只继续这个" && dropped?.resumeSelected === false, JSON.stringify(snap?.sessions));
}
{
  const { control } = makeAdmin({ env: {} });
  let bad = null;
  try {
    await control.scheduleRestart({ confirm: "restart", resumeSessions: "s-live-1" });
  } catch (err) {
    bad = err;
  }
  check("resumeSessions 非数组 ⇒ 400 invalid_resume_selection（不落状态）", bad?.status === 400 && bad.code === "invalid_resume_selection", `${bad?.status} ${bad?.code}`);
  let badPrompt = null;
  try {
    await control.scheduleRestart({ confirm: "restart", resumePrompts: ["x"] });
  } catch (err) {
    badPrompt = err;
  }
  check("resumePrompts 非对象 ⇒ 400 invalid_resume_selection", badPrompt?.status === 400 && badPrompt.code === "invalid_resume_selection", `${badPrompt?.status} ${badPrompt?.code}`);
}

// ---------- 7) confirm 字面量 / update 门禁 / 精确版本 ----------
{
  const { control, calls } = makeAdmin({ env: {} });
  for (const [method, args] of [
    ["restart", { confirm: "RESTART" }],
    ["restart", {}],
    ["update", { confirm: "yes" }],
  ]) {
    let err = null;
    try {
      if (method === "restart") await control.scheduleRestart(args);
      else await control.scheduleUpdate(args);
    } catch (e) {
      err = e;
    }
    check(`${method} confirm 不是字面量 ⇒ 400 invalid_confirm`, err?.status === 400 && err.code === "invalid_confirm", `${err?.status} ${err?.code}`);
  }
  check("confirm 校验失败不退出进程", calls.exit === 0);
  // D32：正常部署默认允许主动更新；显式 env=0 / settings=false / 坏配置仍拒绝。
  const defaultAllowed = await control.scheduleUpdate({ confirm: "update", restart: true, targetVersion: "0.94.0", clientRequestId: "default-on" });
  check("D32 默认允许主动更新 ⇒ 202 accepted", Boolean(defaultAllowed.updateId) && defaultAllowed.restart === true && defaultAllowed.deduped === false, JSON.stringify(defaultAllowed));
  const disabledByEnv = makeAdmin({ env: { PI_HUB_ALLOW_SELF_UPDATE: "0" } });
  let gate = null;
  try {
    await disabledByEnv.control.scheduleUpdate({ confirm: "update", targetVersion: "0.94.0" });
  } catch (err) {
    gate = err;
  }
  check("PI_HUB_ALLOW_SELF_UPDATE=0 显式关闭 ⇒ 403 self_update_disabled", gate?.status === 403 && gate.code === "self_update_disabled", `${gate?.status} ${gate?.code}`);
  check("403 带主机侧命令 hint", gate?.hint === SELF_UPDATE_HINT && SELF_UPDATE_HINT.includes("npm i -g pi-hub-server@latest"), gate?.hint ?? "");
  const disabledStatus = await disabledByEnv.control.status();
  check(
    "显式关闭 ⇒ status.canUpdate=false + 一句原因",
    disabledStatus.canUpdate === false && /PI_HUB_ALLOW_SELF_UPDATE/.test(disabledStatus.updateDisabledReason ?? ""),
    disabledStatus.updateDisabledReason ?? "",
  );
  const settingsOff = makeAdmin({ env: { PI_HUB_ALLOW_SELF_UPDATE: "1" } });
  fs.writeFileSync(path.join(settingsOff.configDir, "settings.json"), JSON.stringify({ allowSelfUpdate: false }));
  let settingsGate = null;
  try {
    await settingsOff.control.scheduleUpdate({ confirm: "update", targetVersion: "0.94.0" });
  } catch (err) {
    settingsGate = err;
  }
  check("settings.allowSelfUpdate=false 显式关闭 ⇒ 403", settingsGate?.status === 403 && settingsGate.code === "self_update_disabled", `${settingsGate?.status} ${settingsGate?.code}`);
  const corrupt = makeAdmin({ env: { PI_HUB_ALLOW_SELF_UPDATE: "1" } });
  fs.writeFileSync(path.join(corrupt.configDir, "settings.json"), "{ bad json");
  let corruptGate = null;
  try {
    await corrupt.control.scheduleUpdate({ confirm: "update", targetVersion: "0.94.0" });
  } catch (err) {
    corruptGate = err;
  }
  const corruptStatus = await corrupt.control.status();
  check(
    "坏配置 settings.json ⇒ 403 self_update_disabled + status 讲明配置损坏",
    corruptGate?.status === 403 && corruptGate.code === "self_update_disabled" && corruptStatus.canUpdate === false && /损坏|非法/.test(corruptStatus.updateDisabledReason ?? ""),
    `${corruptGate?.status} ${corruptStatus.updateDisabledReason ?? ""}`,
  );
  // 主机精确版本核实：未知/检查失败/目标不符一律不提交。
  const unverified = makeAdmin({ installableProvider: async () => ({ version: null, source: "unknown", checkedAt: null, errorCode: "check_failed" }) });
  let unverifiedErr = null;
  try {
    await unverified.control.scheduleUpdate({ confirm: "update", restart: true, targetVersion: "0.94.0", clientRequestId: "unverified-1" });
  } catch (err) {
    unverifiedErr = err;
  }
  check("installable 检查失败/未知 ⇒ 拒绝提交（409 busy，无副作用）", unverifiedErr?.status === 409 && unverifiedErr.code === "busy" && readState(unverified.configDir, STATE_FILES.update) === null, `${unverifiedErr?.status}/${unverifiedErr?.code}`);
  let mismatchErr = null;
  try {
    await control.scheduleUpdate({ confirm: "update", restart: true, targetVersion: "9.9.9", clientRequestId: "mismatch-1" });
  } catch (err) {
    mismatchErr = err;
  }
  check("客户端指定未核实版本 ⇒ 409 busy（不能指定任意包/版本）", mismatchErr?.status === 409 && mismatchErr.code === "busy", `${mismatchErr?.status}/${mismatchErr?.code}`);
  // 自更新命令可被主机覆盖（git 检出 / 自定义部署）：403 的 hint 也要跟着变。
  const gitCmd = "git -C /srv/pi-hub pull --ff-only";
  const gitEnv = { PI_HUB_UPDATE_CMD: gitCmd };
  checkEq("updateCommandOf: 默认 npm 全局装", updateCommandOf({}).label, "npm i -g pi-hub-server@latest");
  checkEq("updateCommandOf: PI_HUB_UPDATE_CMD ⇒ sh -c 自定义命令", updateCommandOf(gitEnv), {
    kind: "custom",
    command: "/bin/sh",
    args: ["-c", gitCmd],
    label: gitCmd,
  });
  checkEq("updateCommandOf: 空白 PI_HUB_UPDATE_CMD 不算覆盖", updateCommandOf({ PI_HUB_UPDATE_CMD: "  " }).kind, "npm");
  check("selfUpdateHint: 自定义命令的 hint 不泄露自定义命令/路径（也不误报 npm）", selfUpdateHint(gitEnv) === SELF_UPDATE_CUSTOM_HINT && !selfUpdateHint(gitEnv).includes(gitCmd) && !selfUpdateHint(gitEnv).includes("/srv/pi-hub") && !selfUpdateHint(gitEnv).includes("npm i -g"), selfUpdateHint(gitEnv));
  let gitGate = null;
  try {
    await makeAdmin({ env: { ...gitEnv, PI_HUB_ALLOW_SELF_UPDATE: "0" } }).control.scheduleUpdate({ confirm: "update", clientRequestId: "git-off-1", targetVersion: "0.94.0" });
  } catch (err) {
    gitGate = err;
  }
  check("403 hint 跟着更新方式走（git 部署不报 npm 且不泄露自定义命令/路径）", gitGate?.status === 403 && gitGate?.hint === SELF_UPDATE_CUSTOM_HINT && !String(gitGate?.hint).includes(gitCmd) && !String(gitGate?.hint).includes("/srv/pi-hub"), gitGate?.hint ?? "");
  const customStatus = await makeAdmin({ env: { PI_HUB_UPDATE_CMD: gitCmd, PI_HUB_ALLOW_SELF_UPDATE: "0" } }).control.status();
  check(
    "status 不泄露自定义更新命令/路径（updateMethod 只给类别，updateHint 给通用指引）",
    customStatus.updateMethod === "custom" && !JSON.stringify(customStatus).includes(gitCmd) && !JSON.stringify(customStatus).includes("/srv/pi-hub") && customStatus.updateHint === SELF_UPDATE_CUSTOM_HINT,
    JSON.stringify({ updateMethod: customStatus.updateMethod, updateHint: customStatus.updateHint }),
  );
  // 主动更新明确拒绝不支持的组合（缺目标 / 缺幂等键 / restart=false），且无副作用。
  const comboDir = fs.mkdtempSync(path.join(tmp, "combo-"));
  let comboRuns = 0;
  const combo = makeAdmin({ dir: comboDir, env: {}, runHotUpdateImpl: async () => { comboRuns += 1; return { ok: false, phase: "failed", terminal: true, errorCode: "install_failed" }; } });
  for (const [label, args] of [
    ["missing targetVersion", { confirm: "update", restart: true, clientRequestId: "combo-no-target" }],
    ["missing clientRequestId", { confirm: "update", restart: true, targetVersion: "0.94.0" }],
    ["blank clientRequestId", { confirm: "update", restart: true, targetVersion: "0.94.0", clientRequestId: "   " }],
    ["restart:false", { confirm: "update", restart: false, targetVersion: "0.94.0", clientRequestId: "combo-no-restart" }],
  ]) {
    let err = null;
    try {
      await combo.control.scheduleUpdate(args);
    } catch (e) {
      err = e;
    }
    check(`主动更新拒绝不支持组合：${label} ⇒ 400 且无副作用`, err?.status === 400 && err.code === "invalid_setting" && comboRuns === 0 && readState(comboDir, STATE_FILES.update) === null, `${err?.status}/${err?.code}`);
  }
}

// ---------- 7.5) HU-1 更新任务：受理持久化 / 去重 / 单次执行 / 查单 / 失败语义 / 脱敏 ----------
{
  const calls = [];
  let releaseRun;
  let configDirRef = () => null;
  const runPromise = new Promise((resolve) => { releaseRun = resolve; });
  const events = [];
  const { control, configDir } = makeAdmin({
    env: {},
    runHotUpdateImpl: async (opts) => {
      calls.push(opts);
      persistedAtRunner = readState(configDirRef(), STATE_FILES.update);
      opts.onPhase?.("installing", { phase: "installing", terminal: false, errorCode: null, versions: { target: opts.targetVersion, installed: null, running: HUB_VERSION, webAssetsVersion: null } });
      const res = await runPromise;
      opts.onPhase?.(res.phase, res);
      events.push("runner-done");
      return res;
    },
  });
  configDirRef = () => configDir;
  let persistedAtRunner = null;
  const first = await control.scheduleUpdate({ confirm: "update", restart: true, targetVersion: "0.94.0", clientRequestId: "click-1", initiatorKey: "primary" });
  const persisted = readState(configDir, STATE_FILES.update);
  check("受理先落盘：update.json 已写入同一任务且非终态", persisted?.id === first.updateId && persisted.terminal === false && ["accepted", "installing"].includes(persisted.phase), JSON.stringify(persisted));
  check("受理响应：202 只表示 accepted（updateId/etaMs/restart/deduped）", Boolean(first.updateId) && first.etaMs > 0 && first.restart === true && first.deduped === false, JSON.stringify(first));
  // 给 runner 一个微任务启动
  await new Promise((r) => setTimeout(r, 5));
  check("只启动一次真实 runHotUpdate，并传精确目标/配置/入口", calls.length === 1 && calls[0].targetVersion === "0.94.0" && calls[0].configDir === configDir, JSON.stringify(calls.map((c) => c.targetVersion)));
  check("副作用开始前已落盘可查（runner 入口读到同一 id 的 accepted 记录）", persistedAtRunner?.id === first.updateId && persistedAtRunner?.phase === "accepted", JSON.stringify(persistedAtRunner));
  const again = await control.scheduleUpdate({ confirm: "update", restart: true, targetVersion: "0.94.0", clientRequestId: "click-1", initiatorKey: "primary" });
  check("重复点击（同发起者/同键/同载荷）⇒ 返回原单 deduped:true，不二次执行", again.updateId === first.updateId && again.deduped === true && calls.length === 1, JSON.stringify(again));
  let conflictPayload = null;
  try {
    await control.scheduleUpdate({ confirm: "update", restart: false, targetVersion: "0.94.0", clientRequestId: "click-1", initiatorKey: "primary" });
  } catch (err) {
    conflictPayload = err;
  }
  check("同键不同载荷 ⇒ 409 busy", conflictPayload?.status === 409 && conflictPayload.code === "busy" && calls.length === 1, `${conflictPayload?.status}/${conflictPayload?.code}`);
  let conflictInflight = null;
  try {
    await control.scheduleUpdate({ confirm: "update", restart: true, targetVersion: "0.94.0", clientRequestId: "click-2", initiatorKey: "primary" });
  } catch (err) {
    conflictInflight = err;
  }
  check("另一在途安装在跑 ⇒ 409 busy（不二次执行）", conflictInflight?.status === 409 && conflictInflight.code === "busy" && calls.length === 1, `${conflictInflight?.status}/${conflictInflight?.code}`);
  const running = control.updateState(first.updateId, { principalKey: "primary" });
  check("查单不调用安装器；运行中 phase=installing terminal=false", calls.length === 1 && running.phase === "installing" && running.terminal === false && running.id === first.updateId, JSON.stringify(running));
  releaseRun({
    ok: true, updateId: first.updateId, phase: "succeeded", terminal: true, errorCode: null,
    versions: { target: "0.94.0", installed: "0.94.0", running: "0.94.0", webAssetsVersion: "wb-0.94.0" },
    rollback: { attempted: false, restoredVersion: null, reasonCode: null }, restartId: first.updateId,
  });
  for (let i = 0; i < 80; i += 1) {
    const row = readState(configDir, STATE_FILES.update);
    if (row?.terminal === true) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  const done = control.updateState(first.updateId, { principalKey: "primary" });
  check(
    "核实成功：phase/terminal/versions/restartId 齐备",
    done.phase === "succeeded" && done.terminal === true && done.errorCode === null && done.versions?.running === "0.94.0" && done.versions?.webAssetsVersion === "wb-0.94.0" && done.restartId === first.updateId,
    JSON.stringify(done),
  );
  const text = JSON.stringify(done);
  check("任务状态不暴露命令/日志/主机路径/秘密", !/npm i -g|logTail|update\.log|command|\/tmp\/pi-hub/.test(text), text);
  const statusSame = await control.status({ principalKey: "primary" });
  check("同发起者 status.update.last 含 id/clientRequestId 线索", statusSame.update.last?.id === first.updateId && statusSame.update.last?.clientRequestId === "click-1", JSON.stringify(statusSame.update.last));
  const statusOther = await control.status({ principalKey: "device:other" });
  check("另一身份 status.update.last=null（不借他人成功）", statusOther.update.last === null, JSON.stringify(statusOther.update.last));
  let otherState = null;
  try {
    control.updateState(first.updateId, { principalKey: "device:other" });
  } catch (err) {
    otherState = err;
  }
  check("另一身份按 ID 查单 ⇒ 404 unknown_update_id", otherState?.status === 404 && otherState.code === "unknown_update_id", `${otherState?.status}/${otherState?.code}`);
  // 丢 202 找回：同请求重试同键仍回原单（已完成也不二次执行）
  const retryAfterDone = await control.scheduleUpdate({ confirm: "update", restart: true, targetVersion: "0.94.0", clientRequestId: "click-1", initiatorKey: "primary" });
  check("完成后重放同键仍返回原单（单次执行）", retryAfterDone.updateId === first.updateId && retryAfterDone.deduped === true && calls.length === 1, JSON.stringify(retryAfterDone));
}

function persistentAccepted(record, id) {
  return record?.id === id && record.phase === "accepted" && record.terminal === false && record.state === "accepted";
}

// 失败语义：安装/切换/回退/版本不符都不得误报成功；进程切换后 journal 收单。
{
  const cases = [
    ["version_mismatch", { phase: "failed", terminal: true, errorCode: "version_mismatch", versions: { target: "0.94.0", installed: "0.93.22", running: "0.93.22", webAssetsVersion: "wb-old" }, rollback: { attempted: true, restoredVersion: "0.93.22", reasonCode: "version_mismatch" } }],
    ["rolled_back", { phase: "rolled_back", terminal: true, errorCode: "switch_failed", versions: { target: "0.94.0", installed: "0.93.22", running: "0.93.22", webAssetsVersion: "wb-old" }, rollback: { attempted: true, restoredVersion: "0.93.22", reasonCode: "switch_failed" } }],
    ["rollback_failed", { phase: "failed", terminal: true, errorCode: "rollback_failed", versions: { target: "0.94.0", installed: "0.94.0", running: null, webAssetsVersion: null }, rollback: { attempted: true, restoredVersion: null, reasonCode: "rollback_failed" } }],
    ["busy", { phase: "installed", terminal: false, errorCode: "busy", versions: { target: "0.94.0", installed: "0.94.0", running: "0.93.22", webAssetsVersion: "wb-new" }, rollback: { attempted: false, restoredVersion: null, reasonCode: null } }],
  ];
  for (const [name, result] of cases) {
    const { control } = makeAdmin({ runHotUpdateImpl: async () => ({ ok: result.phase === "succeeded", updateId: "x", ...result }) });
    const res = await control.scheduleUpdate({ confirm: "update", restart: true, targetVersion: "0.94.0", clientRequestId: `fail-${name}` });
    for (let i = 0; i < 80; i += 1) {
      if (control.updateState(res.updateId).phase === result.phase) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    const got = control.updateState(res.updateId);
    check(
      `失败/延后语义 ${name}：不报成功（phase=${result.phase} terminal=${result.terminal} errorCode=${result.errorCode}）`,
      got.phase === result.phase && got.terminal === result.terminal && got.errorCode === result.errorCode && got.rollback.restoredVersion === (result.rollback.restoredVersion ?? null),
      JSON.stringify(got),
    );
  }
  // 进程切换后单实例交棒返回 switching，旧进程不写终态；新进程按 journal 核实收单。
  {
    const { control, configDir } = makeAdmin({ runHotUpdateImpl: async (opts) => { opts.onPhase?.("switching", { phase: "switching", terminal: false, errorCode: null, mode: "reexec", restartId: "u-handoff", versions: { target: "0.94.0", installed: "0.94.0", running: "0.93.22", webAssetsVersion: null } }); return { ok: false, updateId: opts.updateId, phase: "switching", terminal: false, errorCode: null, mode: "reexec", restartId: "u-handoff", versions: { target: "0.94.0", installed: "0.94.0", running: "0.93.22", webAssetsVersion: null } }; } });
    const res = await control.scheduleUpdate({ confirm: "update", restart: true, targetVersion: "0.94.0", clientRequestId: "handoff-1", initiatorKey: "primary" });
    for (let i = 0; i < 80; i += 1) {
      if (control.updateState(res.updateId, { principalKey: "primary" }).phase === "switching") break;
      await new Promise((r) => setTimeout(r, 5));
    }
    const mid = control.updateState(res.updateId, { principalKey: "primary" });
    check("交棒返回 switching 非终态（旧进程不写终态）", mid.phase === "switching" && mid.terminal === false && mid.errorCode === null, JSON.stringify(mid));
    const journalFile = path.join(configDir, "hotupdate", `journal-${res.updateId}.json`);
    fs.mkdirSync(path.dirname(journalFile), { recursive: true });
    fs.writeFileSync(journalFile, JSON.stringify({ updateId: res.updateId, phase: "succeeded", terminal: true, errorCode: null, versions: { target: "0.94.0", installed: "0.94.0", running: "0.94.0", webAssetsVersion: "wb-0.94.0" }, rollback: { attempted: false, restoredVersion: null, reasonCode: null }, restartId: res.updateId, mode: "reexec", at: new Date().toISOString() }) + "\n");
    const { control: newControl } = makeAdmin({ dir: configDir });
    const final = newControl.updateState(res.updateId, { principalKey: "primary" });
    check("进程更换后按 ID 读 journal 收单：journal succeeded 才终态成功", final.phase === "succeeded" && final.terminal === true && final.versions?.running === "0.94.0", JSON.stringify(final));
  }
  // journal 只到 switching 时保持非终态 busy，不假报成功
  {
    const { control, configDir } = makeAdmin({ runHotUpdateImpl: async () => ({ ok: false, phase: "switching", terminal: false, errorCode: "busy", drain: { drained: false, deferred: true }, versions: { target: "0.94.0", installed: "0.94.0", running: "0.93.22", webAssetsVersion: "wb-0.94.0" } }) });
    const res = await control.scheduleUpdate({ confirm: "update", restart: true, targetVersion: "0.94.0", clientRequestId: "busy-drain-1" });
    for (let i = 0; i < 80; i += 1) {
      const s = control.updateState(res.updateId);
      if (s.phase === "switching") break;
      await new Promise((r) => setTimeout(r, 5));
    }
    const got = control.updateState(res.updateId);
    check("排空未清退（switching+busy）非终态，新连接命中目标也不报成功", got.phase === "switching" && got.terminal === false && got.errorCode === "busy", JSON.stringify(got));
    void configDir;
  }
}

// ---------- 7.6) HU-1R 受理互斥 / 锁交接 / 未决单 / journal 证据 ----------
{
  const { readUpdateLock, journalPath } = await import("../src/hotupdate.mjs");
  const pendingResult = {
    ok: false, updateId: "x", phase: "switching", terminal: false, errorCode: "busy", mode: "bluegreen",
    versions: { target: "0.94.0", installed: "0.94.0", running: "0.93.22", webAssetsVersion: "wb-0.94.0" },
    drain: { drained: false, deferred: true },
    rollback: { attempted: false, restoredVersion: null, reasonCode: null },
  };
  const successResult = (id) => ({
    ok: true, updateId: id, phase: "succeeded", terminal: true, errorCode: null,
    versions: { target: "0.94.0", installed: "0.94.0", running: "0.94.0", webAssetsVersion: "wb-0.94.0" },
    rollback: { attempted: false, restoredVersion: null, reasonCode: null },
  });
  {
    const dir = fs.mkdtempSync(path.join(tmp, "handover-lock-"));
    let lockInside = null;
    let calls = 0;
    const { control } = makeAdmin({
      dir,
      env: {},
      runHotUpdateImpl: async (opts) => {
        calls += 1;
        lockInside = readUpdateLock(dir);
        return successResult(opts.updateId);
      },
    });
    const res = await control.scheduleUpdate({ confirm: "update", restart: true, targetVersion: "0.94.0", clientRequestId: "handover-lock-1", initiatorKey: "primary" });
    for (let i = 0; i < 80; i += 1) {
      if (readState(dir, STATE_FILES.update)?.terminal === true) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    check("受理持共享更新锁贯穿 runner 交接，完成后释放", lockInside?.pid === process.pid && calls === 1 && readUpdateLock(dir) === null && Boolean(res.updateId), JSON.stringify({ lockInside, calls, after: readUpdateLock(dir) }));
  }
  {
    const dir = fs.mkdtempSync(path.join(tmp, "persist-fail-"));
    let calls = 0;
    const { control } = makeAdmin({
      dir,
      env: {},
      runHotUpdateImpl: async () => {
        calls += 1;
        return { ok: false, phase: "failed", terminal: true, errorCode: "install_failed" };
      },
    });
    control.write = () => false;
    let err = null;
    try {
      await control.scheduleUpdate({ confirm: "update", restart: true, targetVersion: "0.94.0", clientRequestId: "persist-fail-1" });
    } catch (e) {
      err = e;
    }
    const leftoverTasks = fs.existsSync(path.join(dir, "hotupdate")) ? fs.readdirSync(path.join(dir, "hotupdate")).filter((name) => name.startsWith("task-")).length : 0;
    check("写盘失败 ⇒ 500、不启动 runner、释放锁且不留任务", err?.status === 500 && calls === 0 && readUpdateLock(dir) === null && readState(dir, STATE_FILES.update) === null && leftoverTasks === 0, JSON.stringify({ status: err?.status, calls, lock: readUpdateLock(dir), leftoverTasks }));
  }
  {
    const dir = fs.mkdtempSync(path.join(tmp, "concurrent-"));
    let calls = 0;
    let gateResolve;
    const gate = new Promise((r) => { gateResolve = r; });
    const { control } = makeAdmin({
      dir,
      env: {},
      runHotUpdateImpl: async (opts) => {
        calls += 1;
        await gate;
        return successResult(opts.updateId);
      },
    });
    const results = await Promise.allSettled([
      control.scheduleUpdate({ confirm: "update", restart: true, targetVersion: "0.94.0", clientRequestId: "conc-a", initiatorKey: "primary" }),
      control.scheduleUpdate({ confirm: "update", restart: true, targetVersion: "0.94.0", clientRequestId: "conc-b", initiatorKey: "primary" }),
    ]);
    const ok = results.filter((r) => r.status === "fulfilled");
    const bad = results.filter((r) => r.status === "rejected");
    gateResolve();
    for (let i = 0; i < 80; i += 1) {
      if (readState(dir, STATE_FILES.update)?.terminal === true) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    check("并发不同键只受理一单（另一个 409 busy）", ok.length === 1 && bad.length === 1 && bad[0].reason?.status === 409 && calls === 1, JSON.stringify({ ok: ok.length, bad: bad.map((x) => x.reason?.status), calls }));
  }
  {
    const dir = fs.mkdtempSync(path.join(tmp, "unresolved-"));
    let calls = 0;
    const { control } = makeAdmin({
      dir,
      env: {},
      runHotUpdateImpl: async (opts) => {
        calls += 1;
        return { ...pendingResult, updateId: opts.updateId };
      },
    });
    const req = { confirm: "update", restart: true, targetVersion: "0.94.0", clientRequestId: "unresolved-1", initiatorKey: "primary" };
    const first = await control.scheduleUpdate(req);
    for (let i = 0; i < 80; i += 1) {
      if (control.updateState(first.updateId, { principalKey: "primary" }).phase === "switching") break;
      await new Promise((r) => setTimeout(r, 5));
    }
    const replay = await control.scheduleUpdate(req);
    let err = null;
    try {
      await control.scheduleUpdate({ ...req, clientRequestId: "unresolved-2" });
    } catch (e) {
      err = e;
    }
    const last = (await control.status({ principalKey: "primary" })).update.last;
    check("未决 switching/busy 禁止其他键替换；同键回原单不重装", calls === 1 && replay.updateId === first.updateId && replay.deduped === true && err?.status === 409 && last?.id === first.updateId, JSON.stringify({ calls, replay, status: err?.status, lastId: last?.id }));
    const before = calls;
    control.updateState(first.updateId, { principalKey: "primary" });
    await control.status({ principalKey: "primary" });
    check("查单/status 不触发安装或停服", calls === before, `calls=${calls - before}`);
  }
  {
    const facts = { target: "0.94.0", installed: "0.94.0", running: "0.94.0", webAssetsVersion: "wb-0.94.0" };
    const req = { confirm: "update", restart: true, targetVersion: "0.94.0", clientRequestId: "journal-1", initiatorKey: "primary" };
    const cases = [
      ["consistent", { phase: "succeeded", terminal: true, errorCode: null, versions: facts, rollback: { attempted: false } }, true],
      ["running contradicts", { phase: "succeeded", terminal: true, errorCode: null, versions: { ...facts, running: "0.93.22" }, rollback: { attempted: false } }, false],
      ["installed contradicts", { phase: "succeeded", terminal: true, errorCode: null, versions: { ...facts, installed: "0.93.22" }, rollback: { attempted: false } }, false],
      ["missing web evidence", { phase: "succeeded", terminal: true, errorCode: null, versions: { ...facts, webAssetsVersion: null }, rollback: { attempted: false } }, false],
      ["rollback contradiction", { phase: "succeeded", terminal: true, errorCode: null, versions: facts, rollback: { attempted: true, restoredVersion: "0.93.22", reasonCode: "switch_failed" } }, false],
      ["id mismatch", { phase: "succeeded", terminal: true, errorCode: null, versions: facts, rollback: { attempted: false }, wrongId: true }, false],
      ["bluegreen drain complete", { phase: "succeeded", terminal: true, errorCode: null, versions: facts, rollback: { attempted: false }, mode: "bluegreen", drain: { drained: true, deferred: false } }, true],
      ["bluegreen drain deferred", { phase: "succeeded", terminal: true, errorCode: null, versions: facts, rollback: { attempted: false }, mode: "bluegreen", drain: { drained: false, deferred: true } }, false],
      ["bluegreen not drained", { phase: "succeeded", terminal: true, errorCode: null, versions: facts, rollback: { attempted: false }, mode: "bluegreen", drain: { drained: false, deferred: false } }, false],
      ["rollback missing attempted", { phase: "succeeded", terminal: true, errorCode: null, versions: facts, rollback: {} }, false],
      ["unknown error code", { phase: "succeeded", terminal: true, errorCode: "other_failure", versions: facts, rollback: { attempted: false } }, false],
    ];
    for (const [name, j, expectSuccess] of cases) {
      const dir = fs.mkdtempSync(path.join(tmp, "journal-case-"));
      const seed = makeAdmin({ dir, env: {}, runHotUpdateImpl: async (opts) => ({ ...pendingResult, updateId: opts.updateId }) });
      const rec = await seed.control.scheduleUpdate(req);
      for (let i = 0; i < 80; i += 1) {
        if (seed.control.updateState(rec.updateId, { principalKey: "primary" }).phase === "switching") break;
        await new Promise((r) => setTimeout(r, 5));
      }
      const { wrongId, ...body } = j;
      fs.mkdirSync(path.join(dir, "hotupdate"), { recursive: true });
      fs.writeFileSync(journalPath(dir, rec.updateId), JSON.stringify({ ...body, updateId: wrongId ? "other-id" : rec.updateId, at: new Date().toISOString() }));
      const nc = makeAdmin({ dir, env: {}, runHotUpdateImpl: async () => { throw new Error("no rerun"); } });
      const detail = nc.control.updateState(rec.updateId, { principalKey: "primary" });
      const last = (await nc.control.status({ principalKey: "primary" })).update.last;
      const replay = await nc.control.scheduleUpdate(req);
      const isSuccess = (x) => x?.phase === "succeeded" && x?.terminal === true;
      check(`journal ${name} ⇒ detail/last/replay ${expectSuccess ? "报成功" : "不报成功"}`, isSuccess(detail) === expectSuccess && isSuccess(last) === expectSuccess && isSuccess({ phase: replay.phase, terminal: replay.terminal }) === expectSuccess, JSON.stringify({ detail: detail.phase, last: last?.phase, replay: { phase: replay.phase, terminal: replay.terminal } }));
    }
    const soloDir = fs.mkdtempSync(path.join(tmp, "journal-solo-"));
    const soloId = "solo-journal-1";
    fs.mkdirSync(path.join(soloDir, "hotupdate"), { recursive: true });
    fs.writeFileSync(journalPath(soloDir, soloId), JSON.stringify({ updateId: soloId, phase: "succeeded", terminal: true, errorCode: null, versions: facts, rollback: { attempted: false }, mode: "reexec", at: new Date().toISOString() }));
    const solo = makeAdmin({ dir: soloDir, env: {} });
    let soloErr = null;
    try {
      solo.control.updateState(soloId, { principalKey: "primary" });
    } catch (e) {
      soloErr = e;
    }
    const soloStatus = await solo.control.status({ principalKey: "primary" });
    check("无发起者证明的 journal-only 不得开放详情/线索（404 + last=null）", soloErr?.status === 404 && soloStatus.update.last === null, JSON.stringify({ status: soloErr?.status, last: soloStatus.update.last }));
  }
  // 旧版 0.93.22 update.json（无 phase/terminal）：ok/failed 是已完成终态，running/未决/未知不得误放。
  for (const [state, expectedFree] of [["ok", true], ["failed", true], ["running", false], ["mystery", false]]) {
    const dir = fs.mkdtempSync(path.join(tmp, "legacy-update-"));
    let calls = 0;
    const legacy = { id: `legacy-${state}`, state, at: "2026-12-07T00:00:00.000Z", restart: true };
    if (state === "ok" || state === "failed") Object.assign(legacy, { finishedAt: "2026-12-07T00:01:00.000Z", exitCode: state === "ok" ? 0 : 1 });
    fs.writeFileSync(path.join(dir, STATE_FILES.update), JSON.stringify(legacy));
    const a = makeAdmin({ dir, env: {}, runHotUpdateImpl: async (opts) => { calls += 1; return successResult(opts.updateId); } });
    const beforeStatus = await a.control.status({ principalKey: "primary" });
    let statusCode = 202;
    let accepted = null;
    try {
      accepted = await a.control.scheduleUpdate({ confirm: "update", restart: true, targetVersion: "0.94.0", clientRequestId: `legacy-${state}-req`, initiatorKey: "primary" });
    } catch (e) {
      statusCode = e?.status ?? 0;
    }
    for (let i = 0; i < 80 && a.control.updateInProgress; i += 1) await new Promise((r) => setTimeout(r, 5));
    if (expectedFree) {
      check(`旧终态 update.json ${state} ⇒ 状态空闲且新单可受理`, beforeStatus.update.inProgress === false && statusCode === 202 && accepted?.deduped === false && calls === 1, JSON.stringify({ inProgress: beforeStatus.update.inProgress, statusCode, calls }));
    } else {
      check(`旧未决/未知 update.json ${state} ⇒ 状态忙且新单 409`, beforeStatus.update.inProgress === true && statusCode === 409 && calls === 0, JSON.stringify({ inProgress: beforeStatus.update.inProgress, statusCode, calls }));
    }
  }
  // runner 返回同一路径：自称成功但矛盾/缺证 ⇒ 落盘与后续查询都降级 unconfirmed。
  for (const [name, patch] of [
    ["bluegreen drain deferred", { mode: "bluegreen", drain: { drained: false, deferred: true } }],
    ["rollback missing attempted", { rollback: {} }],
    ["unknown errorCode", { errorCode: "other_failure" }],
  ]) {
    const dir = fs.mkdtempSync(path.join(tmp, "runner-evidence-"));
    const key = `runner-${name.replace(/[^a-z]+/g, "-")}`;
    const a = makeAdmin({ dir, env: {}, runHotUpdateImpl: async (opts) => ({ ...successResult(opts.updateId), ...patch }) });
    const res = await a.control.scheduleUpdate({ confirm: "update", restart: true, targetVersion: "0.94.0", clientRequestId: key, initiatorKey: "primary" });
    for (let i = 0; i < 80 && a.control.updateInProgress; i += 1) await new Promise((r) => setTimeout(r, 5));
    const detail = a.control.updateState(res.updateId, { principalKey: "primary" });
    const last = (await a.control.status({ principalKey: "primary" })).update.last;
    const replay = await a.control.scheduleUpdate({ confirm: "update", restart: true, targetVersion: "0.94.0", clientRequestId: key, initiatorKey: "primary" });
    const isSuccess = (x) => x?.phase === "succeeded" && x?.terminal === true;
    check(`runner 返回 ${name} ⇒ detail/last/replay 均不报成功`, detail.phase === "unconfirmed" && detail.terminal === false && !isSuccess(detail) && !isSuccess(last) && !isSuccess({ phase: replay.phase, terminal: replay.terminal }), JSON.stringify({ detail: detail.phase, last: last?.phase, replay: replay.phase }));
  }
}

// ---------- 9) markReady：重启后认领 + 恢复（off 不 spawn / on 只 open） ----------
{
  const registry = fakeRegistry({ sessions: LIVE });
  const spawned = [];
  const { control, configDir } = makeAdmin({ registry, env: {}, spawnImpl: (...args) => { spawned.push(args); return fakeChild(); } });
  const scheduled = await control.scheduleRestart({ confirm: "restart", resume: false });
  const ready = await control.markReady({ startedAt: "2026-12-07T02:00:00.000Z", host: "127.0.0.1", port: 6799 });
  const record = readState(configDir, STATE_FILES.restart);
  // skipped=1：s-idle-2 没有 sessionFile（没有历史文件就重建不出会话），恢复关着也照样记原因。
  check("新进程 markReady ⇒ state=ready + startedAt/resumed/skipped", record.state === "ready" && record.startedAt === "2026-12-07T02:00:00.000Z" && record.resumed === 0 && record.skipped === 1, JSON.stringify(record).slice(0, 300));
  check("ready 的记录带 listen（客户端能确认新进程真监听上了）", record.listen?.port === 6799);
  check("markReady 返回 restartId（供 banner/日志）", ready.restartId === scheduled.restartId);
  check("resume=false ⇒ 一个会话都不 open（只报中断）", registry.opens.length === 0);
  const rows = control.interruptedRows();
  check(
    "interrupted 行标成 resume_disabled 且 resumed=false（缺 sessionFile 的另给原因）",
    rows.length === 2 && rows.every((r) => r.resumed === false) && rows[0].reason === "resume_disabled" && rows[1].reason === "no_session_file",
    JSON.stringify(rows),
  );
}
{
  const registry = fakeRegistry({ sessions: LIVE });
  const { control } = makeAdmin({ registry, env: { PI_HUB_RESUME_AFTER_RESTART: "1" } });
  await control.scheduleRestart({ confirm: "restart", resume: true });
  const ready = await control.markReady({ host: "127.0.0.1", port: 6799 });
  check("resume=true ⇒ 只为有 sessionFile 的快照重建 idle 会话", registry.opens.length === 1 && registry.opens[0].sessionFile === "/tmp/proj/s1.jsonl", JSON.stringify(registry.opens));
  const rows = control.interruptedRows();
  check("恢复过的行标 resumed=true，缺 sessionFile 的行给原因", rows[0].resumed === true && rows[1].resumed === false && rows[1].reason === "no_session_file", JSON.stringify(rows));
  check("markReady 计数：resumed=1 skipped=1", ready.resumed === 1 && ready.skipped === 1, JSON.stringify(ready));
}
{
  // 重启控制台：白名单只重建勾选的会话 + per-session 继续提示；未勾选的记 deselected 不 open
  const prompts = [];
  const registry = {
    opens: [],
    list: () => LIVE,
    async open(opts) {
      this.opens.push(opts);
      return { id: opts.id, command: async (type, payload) => { prompts.push({ id: opts.id, type, payload }); } };
    },
  };
  const { control } = makeAdmin({ registry, env: { PI_HUB_RESUME_AFTER_RESTART: "1" } });
  await control.scheduleRestart({
    confirm: "restart",
    resume: true,
    resumeSessions: ["s-live-1"],
    resumePrompts: { "s-live-1": "控制台自定义继续" },
  });
  const ready = await control.markReady({});
  check("markReady + 白名单：只重建/通知勾选的会话，未勾选的记 deselected", ready.resumed === 1 && registry.opens.length === 1 && registry.opens[0].id === "s-live-1", JSON.stringify({ ready, opens: registry.opens.map((o) => o.id) }));
  check("markReady + 自定义提示：投的是控制台给的继续提示", prompts.length === 1 && prompts[0].payload.message === "控制台自定义继续", JSON.stringify(prompts));
  const rows = control.interruptedRows();
  check(
    "interrupted 行保留 resumeSelected/prompt，未勾选行 reason=deselected（不重建）",
    rows[0]?.resumeSelected === true && rows[0]?.prompt === "控制台自定义继续" && rows[0]?.resumed === true && rows[1]?.resumeSelected === false && rows[1]?.reason === "deselected",
    JSON.stringify(rows),
  );
}
{
  // 锁冲突：开着恢复也只记 skipped，不影响启动
  const registry = fakeRegistry({ sessions: LIVE, failWith: () => new HttpError(409, "locked", "session_locked") });
  const { control } = makeAdmin({ registry, env: { PI_HUB_RESUME_AFTER_RESTART: "1" } });
  await control.scheduleRestart({ confirm: "restart" });
  const ready = await control.markReady({});
  check("锁冲突 ⇒ skipped + reason=lock_conflict，resumed=0", ready.resumed === 0 && control.interruptedRows()[0].reason === "lock_conflict", JSON.stringify(ready));
}
{
  // 重建成功 ⇒ 投 1 条继续提示；interrupted.json 标 continueNotified；重复 markReady 不重投
  const prompts = [];
  const registry = {
    opens: [],
    list: () => LIVE,
    async open(opts) {
      this.opens.push(opts);
      return { id: opts.id, command: async (type, payload, options) => { prompts.push({ id: opts.id, type, payload, options }); } };
    },
  };
  const { control } = makeAdmin({ registry, env: { PI_HUB_RESUME_AFTER_RESTART: "1" } });
  await control.scheduleRestart({ confirm: "restart", resume: true });
  const ready = await control.markReady({});
  check("markReady 重建 1 个会话并投 1 条继续提示", ready.resumed === 1 && ready.continued === 1 && prompts.length === 1 && prompts[0].id === "s-live-1", JSON.stringify({ ready, prompts: prompts.map((p) => p.id) }));
  check(
    "继续提示文案冻结（【pi:restart:resume】+ 继续）",
    prompts[0].type === "prompt" && prompts[0].payload.message.includes("【pi:restart:resume】") && prompts[0].payload.message.includes("继续"),
    JSON.stringify(prompts[0]),
  );
  const rows = control.interruptedRows();
  check("interrupted.json 标 continueNotified（resumed=true / skipped=false）", rows[0].continueNotified === true && rows[1].continueNotified === false, JSON.stringify(rows));
  await control.markReady({});
  check("同一快照重复 markReady 不重投继续提示（幂等）", prompts.length === 1, String(prompts.length));
  check(
    "继续提示文案告知子代理被中断、未完成的重新派发 + 继续（无插件命令名）",
    prompts[0].payload.message.includes("子代理") &&
      prompts[0].payload.message.includes("重新派发") &&
      prompts[0].payload.message.includes("继续") &&
      !/auto_switch/i.test(prompts[0].payload.message),
    JSON.stringify(prompts[0].payload),
  );
  check(
    "RESTART_RESUME_PROMPT 文案（前缀 + 子代理重派 + 继续，且不含插件命令名 auto_switch）",
    RESTART_RESUME_PROMPT.startsWith("【pi:restart:resume】") &&
      RESTART_RESUME_PROMPT.includes("子代理") &&
      RESTART_RESUME_PROMPT.includes("重新派发") &&
      RESTART_RESUME_PROMPT.includes("继续") &&
      !/auto_switch/i.test(RESTART_RESUME_PROMPT),
    RESTART_RESUME_PROMPT,
  );
}
{
  // T5 冻结：三源都未给值 ⇒ 重启默认不恢复（resume=false，不 open、不投继续提示）
  const registry = fakeRegistry({ sessions: LIVE });
  const { control } = makeAdmin({ registry, env: {} });
  const scheduled = await control.scheduleRestart({ confirm: "restart" });
  check("未传 resume 且无开关 ⇒ T5 冻结默认 resume=false", scheduled.resume === false, JSON.stringify(scheduled));
  const ready = await control.markReady({});
  check("冻结默认 ⇒ 不重建 live 会话", ready.resume === false && registry.opens.length === 0, JSON.stringify({ resume: ready.resume, opens: registry.opens.length }));
}
{
  // 显式开关开：重启默认恢复并投继续提示（旧行为，保留可开）
  const registry = fakeRegistry({ sessions: LIVE });
  const { control } = makeAdmin({ registry, env: { PI_HUB_RESUME_AFTER_RESTART: "1" } });
  const scheduled = await control.scheduleRestart({ confirm: "restart" });
  check("显式开关开 + 未传 resume ⇒ resume=true", scheduled.resume === true, JSON.stringify(scheduled));
  const ready = await control.markReady({});
  check("开关开 ⇒ 重建 live 会话（只 open）", ready.resume === true && ready.resumed === 1 && registry.opens.length === 1, JSON.stringify(ready));
}
{
  // resume:false（或开关关）：只记 skipped，绝不 open、绝不投继续提示
  const prompts = [];
  const registry = {
    opens: [],
    list: () => LIVE,
    async open(opts) {
      this.opens.push(opts);
      return { id: opts.id, command: async (...args) => prompts.push(args) };
    },
  };
  const { control } = makeAdmin({ registry, env: {} });
  await control.scheduleRestart({ confirm: "restart", resume: false });
  const ready = await control.markReady({});
  check("resume:false ⇒ 不 open 也不投继续提示", ready.resume === false && registry.opens.length === 0 && prompts.length === 0, JSON.stringify({ ready, opens: registry.opens.length, prompts: prompts.length }));
}
{
  // 不是重启起来的新进程（无 env、无 pending 记录）→ 什么都不做
  const registry = fakeRegistry({ sessions: LIVE });
  const { control } = makeAdmin({ registry, env: { PI_HUB_RESUME_AFTER_RESTART: "1" } });
  const ready = await control.markReady({});
  check("普通启动（没有 pending restart）⇒ 不认领、不 spawn", ready.restartId === null && registry.opens.length === 0, JSON.stringify(ready));
}

// ---------- 10) status 形状（§2.3） ----------
{
  const { control } = makeAdmin({ env: {} });
  const status = await control.status();
  for (const key of ["ok", "version", "startedAt", "pid", "mode", "canRestart", "canUpdate", "updateDisabledReason", "resumeAfterRestart", "restart", "update", "interrupted", "liveSessions"]) {
    check(`status.${key} 存在`, Object.hasOwn(status, key), Object.keys(status).join(","));
  }
  check("status.canRestart=true，D32 默认 canUpdate=true（显式关闭才 false）", status.canRestart === true && status.canUpdate === true && status.updateDisabledReason === null, `${status.canUpdate} / ${status.updateDisabledReason}`);
  check("status.resumeAfterRestart 默认 false（T5 冻结）", status.resumeAfterRestart === false, String(status.resumeAfterRestart));
  check("status.restart/update 都是 {inProgress,last}", status.restart.inProgress === false && status.update.inProgress === false && status.restart.last === null);
  check("status.liveSessions 有 id/title/streaming", status.liveSessions.length === 2 && status.liveSessions[0].streaming === true && status.liveSessions[0].id === "s-live-1");
  checkEq("settings 校验：非 boolean ⇒ 400", (() => {
    try {
      control.saveSettings({ resumeAfterRestart: "1" });
      return "no-throw";
    } catch (err) {
      return err.status;
    }
  })(), 400);
  checkEq("saveSettings 落盘并回显", control.saveSettings({ resumeAfterRestart: true }), { ok: true, resumeAfterRestart: true });
}

// ---------- 11) 管理路由端到端（鉴权 / confirm / busy / 403 hint） ----------
async function liveServerTests() {
  const spawnCalls = [];
  const triggers = { exit: 0 };
  let installableVersion = "0.94.0";
  let installableError = null;
  const updateCalls = [];
  const hub = createHubServer({
    fetchJson: async () => ({ tag_name: "v0.0.0" }),
    admin: {
      env: { PI_HUB_NO_SYSTEMD: "1" },
      installableProvider: async () => installableError
        ? { version: null, source: "unknown", checkedAt: null, errorCode: installableError }
        : { version: installableVersion, source: "npm-registry", checkedAt: new Date().toISOString(), errorCode: null },
      runHotUpdateImpl: async (opts) => {
        updateCalls.push(opts);
        opts.onPhase?.("switching", { phase: "switching", terminal: false, errorCode: null, mode: "reexec", restartId: opts.updateId, versions: { target: opts.targetVersion, installed: opts.targetVersion, running: HUB_VERSION, webAssetsVersion: "wb-new" } });
        return { ok: true, updateId: opts.updateId, phase: "succeeded", terminal: true, errorCode: null, mode: "reexec", restartId: opts.updateId, versions: { target: opts.targetVersion, installed: opts.targetVersion, running: opts.targetVersion, webAssetsVersion: "wb-new" }, rollback: { attempted: false, restoredVersion: null, reasonCode: null } };
      },
      exit: () => {
        triggers.exit += 1;
      },
      spawnImpl: (...args) => {
        spawnCalls.push(args);
        return fakeChild();
      },
    },
  });
  const address = await hub.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${address.port}`;
  const bearer = { authorization: `Bearer ${hub.token}`, "content-type": "application/json" };
  const call = async (method, apiPath, { headers = bearer, body } = {}) => {
    const res = await fetch(base + apiPath, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  try {
    const health = await call("GET", "/v1/health");
    check("/v1/health 增 startedAt（ISO）", Number.isFinite(Date.parse(health.body?.startedAt)), health.body?.startedAt ?? "");
    check("/v1/health 增 restartId（无重启时 null）", health.body?.restartId === null);
    check("/v1/health 增 interrupted 计数（网页运维卡只读展示用）", health.body?.interrupted === 0, String(health.body?.interrupted));

    const status = await call("GET", "/v1/admin/status");
    check("GET /v1/admin/status（主令牌）⇒ 200 + ok", status.status === 200 && status.body.ok === true && status.body.version === HUB_VERSION, `${status.status}`);
    check("D32 默认允许主动更新：status.canUpdate=true + updateDisabledReason=null", status.body.canUpdate === true && status.body.updateDisabledReason === null, `${status.body.canUpdate}/${status.body.updateDisabledReason}`);

    const anon = await call("GET", "/v1/admin/status", { headers: {} });
    check("无凭据 ⇒ 401", anon.status === 401);
    const cookieOnly = await call("GET", "/v1/admin/status", { headers: { cookie: "pihub_session=bogus" } });
    check("cookie（网页会话）不被接受 ⇒ 401/403", cookieOnly.status === 401 || cookieOnly.status === 403, String(cookieOnly.status));

    const noConfirm = await call("POST", "/v1/admin/restart", { body: {} });
    check("POST /v1/admin/restart 缺 confirm ⇒ 400 invalid_confirm", noConfirm.status === 400 && noConfirm.body.error?.code === "invalid_confirm", JSON.stringify(noConfirm.body));

    let gate = await call("POST", "/v1/admin/update", { body: { confirm: "update", restart: true, targetVersion: "9.9.9", clientRequestId: "live-mismatch" } });
    check("POST /v1/admin/update 目标与主机核实版本不符 ⇒ 409 不提交", gate.status === 409 && gate.body.error?.code === "busy", JSON.stringify(gate.body));
    installableError = "check_failed";
    const gate2 = await call("POST", "/v1/admin/update", { body: { confirm: "update", restart: true, targetVersion: "0.94.0", clientRequestId: "live-check-fail" } });
    check("installable 检查失败 ⇒ 409 不提交", gate2.status === 409 && gate2.body.error?.code === "busy", JSON.stringify(gate2.body));
    installableError = null;
    const okUpdate = await call("POST", "/v1/admin/update", { body: { confirm: "update", restart: true, targetVersion: "0.94.0", clientRequestId: "live-1" } });
    check("POST /v1/admin/update（operator+核实版本）⇒ 202 accepted + deduped:false", okUpdate.status === 202 && typeof okUpdate.body.updateId === "string" && okUpdate.body.deduped === false, JSON.stringify(okUpdate.body));
    for (let i = 0; i < 80; i++) {
      const st = await call("GET", `/v1/admin/update/${okUpdate.body.updateId}`);
      if (st.body?.terminal === true) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    const queried = await call("GET", `/v1/admin/update/${okUpdate.body.updateId}`);
    check("GET /v1/admin/update/:id（同 operator 主令牌）⇒ 终态 succeeded + 冻结字段", queried.status === 200 && queried.body?.phase === "succeeded" && queried.body?.terminal === true && queried.body?.versions?.running === "0.94.0" && !/npm i -g|logTail|update\.log|command/.test(JSON.stringify(queried.body)), JSON.stringify(queried.body));
    const updateStatus = await call("GET", "/v1/admin/status");
    check("operator status.update.last 含本次 id/clientRequestId 找回线索", updateStatus.body?.update?.last?.id === okUpdate.body.updateId && updateStatus.body?.update?.last?.clientRequestId === "live-1", JSON.stringify(updateStatus.body?.update));
    // 显式禁用仍须尊重
    const offHub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }), admin: { env: { PI_HUB_ALLOW_SELF_UPDATE: "0", PI_HUB_NO_SYSTEMD: "1" }, installableProvider: async () => ({ version: "0.94.0", source: "npm-registry", checkedAt: new Date().toISOString(), errorCode: null }) } });
    const offAddr = await offHub.listen({ port: 0, host: "127.0.0.1" });
    try {
      const res = await fetch(`http://127.0.0.1:${offAddr.port}/v1/admin/update`, { method: "POST", headers: { authorization: `Bearer ${offHub.token}`, "content-type": "application/json" }, body: JSON.stringify({ confirm: "update", restart: true, targetVersion: "0.94.0" }) });
      const json = await res.json();
      const st = await fetch(`http://127.0.0.1:${offAddr.port}/v1/admin/status`, { headers: { authorization: `Bearer ${offHub.token}` } });
      const stj = await st.json();
      check("显式禁用主机 ⇒ 403 self_update_disabled + hint + status.canUpdate=false", res.status === 403 && json.error?.code === "self_update_disabled" && String(json.error?.hint).includes("npm i -g") && stj.canUpdate === false, `${res.status}/${json.error?.code}`);
    } finally {
      await offHub.close().catch(() => {});
    }

    const settings = await call("POST", "/v1/admin/settings", { body: { resumeAfterRestart: true } });
    check("POST /v1/admin/settings ⇒ 200 + 回显，并持久化", settings.status === 200 && settings.body.resumeAfterRestart === true && readAdminSettings(tmp).resumeAfterRestart === true, JSON.stringify(settings.body));

    const restart = await call("POST", "/v1/admin/restart", { body: { confirm: "restart", resume: false, reason: "e2e" } });
    check("POST /v1/admin/restart ⇒ 202 + restartId/mode/liveSessions", restart.status === 202 && typeof restart.body.restartId === "string" && restart.body.liveSessions === 0, JSON.stringify(restart.body));
    check("202 里 mode=reexec（测试环境无 INVOCATION_ID）", restart.body.mode === "reexec");
    const again = await call("POST", "/v1/admin/restart", { body: { confirm: "restart" } });
    check("重启进行中再请求 ⇒ 409 busy", again.status === 409 && again.body.error?.code === "busy", JSON.stringify(again.body));
    const polled = await call("GET", `/v1/admin/restart/${restart.body.restartId}`);
    check("GET /v1/admin/restart/:id ⇒ scheduled 记录", polled.status === 200 && polled.body.state === "scheduled" && polled.body.mode === "reexec", JSON.stringify(polled.body));
    const unknown = await call("GET", "/v1/admin/restart/does-not-exist");
    check("未知 restartId ⇒ 404 unknown_restart_id", unknown.status === 404 && unknown.body.error?.code === "unknown_restart_id");
    const noRoute = await call("GET", "/v1/admin/nope");
    check("未登记的管理子路由 ⇒ 404 no_route", noRoute.status === 404 && noRoute.body.error?.code === "no_route");
    check("restart 路由真的 spawn 了一个新进程（假 spawn 记录到 1 次）", spawnCalls.length === 1, String(spawnCalls.length));
    // 响应已发出；~300 ms 后 exitSoonForRestart 会调注入的 exit（不真的退测试进程）
    const waited = Date.now();
    while (triggers.exit === 0 && Date.now() - waited < 2000) await new Promise((resolve) => setTimeout(resolve, 50));
    check("202 之后 ~300 ms 调用退出回调（注入的空实现，不真的退出）", triggers.exit === 1, String(triggers.exit));
  } finally {
    await hub.close().catch(() => {});
  }
}

/**
 * 阴控：把 src 复制到 tmp 后把「open 成功后投继续提示」那次调用换成必抛，continue 路径应走 prompt_failed 跳过。
 * 锚点不唯一/不存在（有人改了实现）也直接判失败，避免阴控静默失效。
 */
async function resumeContinueNegativeControl() {
  const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
  const HUB_ROOT = path.resolve(SRC, "..");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-admin-mut-"));
  try {
    fs.cpSync(SRC, path.join(dir, "src"), { recursive: true });
    fs.cpSync(path.join(HUB_ROOT, "package.json"), path.join(dir, "package.json"));
    const modules = path.join(HUB_ROOT, "node_modules");
    if (fs.existsSync(modules)) fs.symlinkSync(modules, path.join(dir, "node_modules"), "dir");
    const target = path.join(dir, "src", "admin.mjs");
    const source = fs.readFileSync(target, "utf8");
    const anchor =
      '      const message = custom ?? RESTART_RESUME_PROMPT;\n      await withTimeout(\n        Promise.resolve(session.command("prompt", { message }, { timeoutMs: continueTimeoutMs })),\n        continueTimeoutMs,\n      );';
    if (source.split(anchor).length !== 2) throw new Error("阴控锚点不唯一/不存在（admin.mjs 的 continue prompt 调用被改了）");
    fs.writeFileSync(target, source.replace(anchor, '      throw new Error("negative-control: prompt call removed");'));
    const mutant = await import(pathToFileURL(target).href);
    const prompts = [];
    const registry = {
      list: () => [],
      async open(opts) {
        return { id: opts.id, command: async (type, payload) => prompts.push({ type, payload }) };
      },
    };
    const out = await mutant.applyResume({ candidates: [{ id: "a", cwd: "/tmp", sessionFile: "/tmp/a.jsonl" }], registry });
    check(
      "阴控：把 continue prompt 调用改成必抛 ⇒ applyResume 走 prompt_failed 跳过（prompts=0 / continued=0）",
      prompts.length === 0 && out.continued.length === 0 && out.continueSkipped[0]?.reason === "prompt_failed",
      JSON.stringify({ prompts: prompts.length, continued: out.continued, skipped: out.continueSkipped }),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- 12) 运维面板权限边界（Q6/Q7）+ 诊断契约（session-ops-panel-r1 Phase 1） ----------
async function opsPanelTests() {
  const { createHash } = await import("node:crypto");
  const opsFile = path.join(tmp, "ops-auth.json");
  const rmOps = () => { try { fs.unlinkSync(opsFile); } catch {} };
  rmOps();
  const hub = createHubServer({
    fetchJson: async () => ({ tag_name: "v0.0.0" }),
    admin: { env: { PI_HUB_ALLOW_SELF_UPDATE: "0" }, exit: () => {}, spawnImpl: () => fakeChild() },
  });
  const address = await hub.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${address.port}`;
  const bearer = { authorization: `Bearer ${hub.token}`, "content-type": "application/json" };
  const call = async (method, apiPath, { headers = bearer, body } = {}) => {
    const res = await fetch(base + apiPath, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
  };
  // 真 cookie 会话（主令牌换 cookie）：Q6/Q7 都需要「已登录但未授权的 web 会话」。
  const login = await fetch(base + "/v1/web/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: hub.token }) });
  const setCookie = login.headers.get("set-cookie") ?? "";
  const cookie = setCookie.split(";")[0];
  const cookieValue = cookie.split("=").slice(1).join("=");
  // R1（user-todo-20261222）：本机回环直连 login cookie 默认 operator；Q6/Q7 的 viewer 负控必须带代理头模拟远端。
  const csrfRes = await call("GET", "/v1/web/csrf", { headers: { cookie, "x-forwarded-for": "203.0.113.7" } });
  const csrf = csrfRes.body?.csrf;
  const cookieHeaders = { cookie, "x-forwarded-for": "203.0.113.7", "x-pi-csrf": csrf, "content-type": "application/json" };
  const clientKey = createHash("sha256").update(cookieValue).digest("hex");
  const writeOps = (doc) => fs.writeFileSync(opsFile, JSON.stringify(doc));
  try {
    check("测试前置：cookie 登录成功并拿到 CSRF", cookie.startsWith("pihub_session=") && typeof csrf === "string" && csrf.length > 0, `${cookie ? "cookie ok" : "no cookie"} csrf=${Boolean(csrf)}`);

    // --- Q6 默认：cookie 不能读 /v1/admin/*（保持既有 401/403 断言口径） ---
    const statusDefault = await call("GET", "/v1/admin/status", { headers: cookieHeaders });
    check("Q6 默认：cookie 读 /v1/admin/status ⇒ 403 admin_requires_token", statusDefault.status === 403 && statusDefault.body?.error?.code === "admin_requires_token", `${statusDefault.status} ${JSON.stringify(statusDefault.body)}`);
    const diagDefault = await call("GET", "/v1/admin/diagnostics", { headers: cookieHeaders });
    check("Q6 默认：cookie 读 /v1/admin/diagnostics ⇒ 403 admin_requires_token", diagDefault.status === 403 && diagDefault.body?.error?.code === "admin_requires_token", `${diagDefault.status} ${JSON.stringify(diagDefault.body)}`);

    // --- Q6 授权开启（主机侧只读开关）：cookie GET 只读 200、写仍 403 ---
    writeOps({ version: 1, readOnlyAdmin: true, clients: {} });
    const statusRead = await call("GET", "/v1/admin/status", { headers: cookieHeaders });
    const statusCore = statusRead.body;
    const oldStatusKeys = ["ok", "version", "startedAt", "pid", "mode", "modeReason", "canRestart", "canUpdate", "updateDisabledReason", "updateMethod", "updateMethodSource", "updateHint", "resumeAfterRestart", "restart", "update", "interrupted", "liveSessions"];
    check(
      "Q6 只读开启：cookie 读 /v1/admin/status ⇒ 200（旧字段逐字段保留）",
      statusRead.status === 200 && oldStatusKeys.every((k) => Object.hasOwn(statusCore ?? {}, k)) && Array.isArray(statusCore?.liveSessions) && typeof statusCore?.service === "object" && typeof statusCore?.counts === "object",
      `${statusRead.status} keys=${Object.keys(statusCore ?? {}).join(",")}`,
    );
    check("Q6 只读开启：只读 cookie 不带主机命令/写能力（updateHint=null / canOperate=false）", statusCore?.updateHint === null && statusCore?.canOperate === false, JSON.stringify({ updateHint: statusCore?.updateHint, canOperate: statusCore?.canOperate }));
    const statusToken = await call("GET", "/v1/admin/status", { headers: bearer });
    check("operator（主令牌）拿完整 status（canOperate=true，updateHint 可见）", statusToken.status === 200 && statusToken.body?.canOperate === true && typeof statusToken.body?.updateHint === "string", JSON.stringify({ canOperate: statusToken.body?.canOperate, updateHint: statusToken.body?.updateHint }));
    const diagRead = await call("GET", "/v1/admin/diagnostics", { headers: cookieHeaders });
    check(
      "Q6 只读开启：cookie 读 /v1/admin/diagnostics ⇒ 200 但 redacted（logTail=null / paths=null / config 无 file）",
      diagRead.status === 200 && diagRead.body?.redacted === true && diagRead.body?.logTail === null && diagRead.body?.paths === null && (diagRead.body?.config ?? []).every((r) => !Object.hasOwn(r, "file")) && diagRead.body?.operator === false,
      JSON.stringify({ redacted: diagRead.body?.redacted, logTail: diagRead.body?.logTail, paths: diagRead.body?.paths }).slice(0, 200),
    );
    const writeAsReadOnly = await call("POST", "/v1/admin/settings", { headers: cookieHeaders, body: { resumeAfterRestart: true } });
    check("Q6 只读开启：cookie 写 /v1/admin/settings ⇒ 403 operator_required", writeAsReadOnly.status === 403 && writeAsReadOnly.body?.error?.code === "operator_required", `${writeAsReadOnly.status} ${JSON.stringify(writeAsReadOnly.body)}`);
    // 关闭只读开关 ⇒ 立即回到 403
    writeOps({ version: 1, readOnlyAdmin: false, clients: {} });
    const statusClosed = await call("GET", "/v1/admin/status", { headers: cookieHeaders });
    check("Q6 关闭开关后立即回到 403 admin_requires_token", statusClosed.status === 403 && statusClosed.body?.error?.code === "admin_requires_token", `${statusClosed.status}`);

    // --- Q7 方案 A：既有 cookie 写端点统一 operator 门 ---
    const q7Cases = [
      ["POST /v1/sessions/:id/inactive", "POST", "/v1/sessions/does-not-matter/inactive", { inactive: true }],
      ["DELETE /v1/sessions/:id", "DELETE", "/v1/sessions/does-not-matter", {}],
      ["POST /v1/settings {maxLive}", "POST", "/v1/settings", { maxLive: 5 }],
      // 复核 P1-1：工作区级批量停止 + 持久偏好写入，与上述三例同属 admin/运维写，统一入 operator 门。
      ["POST /v1/workspaces/inactive", "POST", "/v1/workspaces/inactive", { path: "/tmp/ops-q7-ws", inactive: false }],
    ];
    for (const [name, method, apiPath, body] of q7Cases) {
      const unauth = await call(method, apiPath, { headers: cookieHeaders, body });
      check(`Q7：未授权 cookie ${name} ⇒ 403 operator_required`, unauth.status === 403 && unauth.body?.error?.code === "operator_required", `${unauth.status} ${JSON.stringify(unauth.body)}`);
      const okToken = await call(method, apiPath, { headers: bearer, body });
      check(`Q7：主令牌（operator）${name} 不受 operator_required 拦（非 403）`, okToken.status !== 403 && okToken.body?.error?.code !== "operator_required", `${okToken.status} ${JSON.stringify(okToken.body)}`);
    }
    // 已授权 operator cookie（配对式一次授权记录：clientKey=sha256(cookie 值)，未 revoked）
    writeOps({ version: 1, readOnlyAdmin: false, clients: { [clientKey]: { authorizedAt: new Date().toISOString(), revokedAt: null } } });
    const opStatus = await call("GET", "/v1/admin/status", { headers: cookieHeaders });
    check("已授权 operator cookie：/v1/admin/status ⇒ 200 且 canOperate=true", opStatus.status === 200 && opStatus.body?.canOperate === true, `${opStatus.status} ${JSON.stringify(opStatus.body?.canOperate)}`);
    const opSettings = await call("POST", "/v1/settings", { headers: cookieHeaders, body: { maxLive: 5 } });
    check("Q7：已授权 operator cookie POST /v1/settings {maxLive} ⇒ 200 生效", opSettings.status === 200 && opSettings.body?.effective?.value === 5, `${opSettings.status} ${JSON.stringify(opSettings.body)}`);
    const opInactive = await call("POST", "/v1/sessions/does-not-matter/inactive", { headers: cookieHeaders, body: { inactive: true } });
    check("Q7：已授权 operator cookie POST inactive 通过 operator 门（未知会话 ⇒ 404 session_not_found，不是 403）", opInactive.status === 404 && opInactive.body?.error?.code === "session_not_found", `${opInactive.status} ${JSON.stringify(opInactive.body)}`);
    const opDelete = await call("DELETE", "/v1/sessions/does-not-matter", { headers: cookieHeaders, body: {} });
    check("Q7：已授权 operator cookie DELETE /v1/sessions/:id 通过 operator 门（未知 ⇒ 200 stopped:false）", opDelete.status === 200 && opDelete.body?.stopped === false, `${opDelete.status} ${JSON.stringify(opDelete.body)}`);
    const opWsInactive = await call("POST", "/v1/workspaces/inactive", { headers: cookieHeaders, body: { path: "/tmp/ops-q7-ws", inactive: false } });
    check("Q7：已授权 operator cookie POST /v1/workspaces/inactive ⇒ 200（通过 operator 门）", opWsInactive.status === 200 && opWsInactive.body?.ok === true && opWsInactive.body?.inactive === false, `${opWsInactive.status} ${JSON.stringify(opWsInactive.body)}`);
    // 撤销后回到未授权（写 403 / 读 /v1/admin/* 403）
    writeOps({ version: 1, readOnlyAdmin: false, clients: { [clientKey]: { authorizedAt: new Date().toISOString(), revokedAt: new Date().toISOString() } } });
    const revokedWrite = await call("POST", "/v1/settings", { headers: cookieHeaders, body: { maxLive: 5 } });
    const revokedRead = await call("GET", "/v1/admin/status", { headers: cookieHeaders });
    check("撤销（revokedAt）后立即失效：写 403 operator_required、读 /v1/admin/status 403", revokedWrite.status === 403 && revokedWrite.body?.error?.code === "operator_required" && revokedRead.status === 403, `${revokedWrite.status}/${revokedRead.status}`);
    const revokedWsInactive = await call("POST", "/v1/workspaces/inactive", { headers: cookieHeaders, body: { path: "/tmp/ops-q7-ws", inactive: false } });
    check("撤销（revokedAt）后 POST /v1/workspaces/inactive 也立即 403 operator_required", revokedWsInactive.status === 403 && revokedWsInactive.body?.error?.code === "operator_required", `${revokedWsInactive.status} ${JSON.stringify(revokedWsInactive.body)}`);
    // P2-1（复核修复）：本机回环直连（无代理头）cookie 的 clientKey 已撤销也必须失效，回环默认 operator 不绕过 revokedAt。
    const localRevokedHeaders = { cookie, "x-pi-csrf": csrf, "content-type": "application/json" };
    const revokedLocalWrite = await call("POST", "/v1/settings", { headers: localRevokedHeaders, body: { maxLive: 5 } });
    const revokedLocalRead = await call("GET", "/v1/admin/status", { headers: { cookie } });
    check(
      "撤销（revokedAt）后本机回环 cookie 也立即失效：写 403 operator_required、读 /v1/admin/status 403 admin_requires_token",
      revokedLocalWrite.status === 403 && revokedLocalWrite.body?.error?.code === "operator_required" && revokedLocalRead.status === 403 && revokedLocalRead.body?.error?.code === "admin_requires_token",
      `${revokedLocalWrite.status}/${revokedLocalWrite.body?.error?.code} ${revokedLocalRead.status}/${revokedLocalRead.body?.error?.code}`,
    );
    await call("POST", "/v1/settings", { headers: bearer, body: { maxLive: null } });

    // --- 诊断：不含 token/设备哈希；operator 才拿 logTail/paths ---
    fs.writeFileSync(path.join(tmp, "hub.log"), "2026-12-19 hub log line\nAuthorization: Bearer supersecretvalue123\n");
    const diagOp = await call("GET", "/v1/admin/diagnostics?logBytes=4096", { headers: bearer });
    const diagText = JSON.stringify(diagOp.body ?? {});
    check("operator 诊断：200 且带 logTail/paths/config.file", diagOp.status === 200 && typeof diagOp.body?.logTail?.text === "string" && diagOp.body?.paths?.configDir === tmp && (diagOp.body?.config ?? []).some((r) => typeof r.file === "string"), `${diagOp.status} ${JSON.stringify(Object.keys(diagOp.body ?? {}))}`);
    check("诊断：日志尾巴 Bearer 已脱敏", !diagText.includes("supersecretvalue123") && diagText.includes("Bearer ***"), diagOp.body?.logTail?.text ?? "");
    check(
      "诊断不返回主令牌/设备令牌/设备哈希（无 token 字段，正文不含 hub.token）",
      !diagText.includes(hub.token) && !/"token"/i.test(diagText) && !/tokenSha256|deviceHash/i.test(diagText),
      "token leak check",
    );
    check("诊断 config 含 maxLive 来源行", (diagOp.body?.config ?? []).some((r) => r.key === "maxLive" && ["default", "settings", "env"].includes(r.source)), JSON.stringify(diagOp.body?.config));

    // --- POST /v1/doctor：operator 门 + 每身份 5 次/分 + 缓存进 diagnostics ---
    const docCookie = await call("POST", "/v1/doctor", { headers: cookieHeaders, body: {} });
    check("POST /v1/doctor：未授权 cookie ⇒ 403 operator_required", docCookie.status === 403 && docCookie.body?.error?.code === "operator_required", `${docCookie.status} ${JSON.stringify(docCookie.body)}`);
    let lastDoc = null;
    for (let i = 0; i < 6; i += 1) lastDoc = await call("POST", "/v1/doctor", { headers: bearer, body: {} });
    check("POST /v1/doctor：第 6 次（每身份 5 次/分）⇒ 429 rate_limited", lastDoc.status === 429 && lastDoc.body?.error?.code === "rate_limited", `${lastDoc.status} ${JSON.stringify(lastDoc.body)}`);
    const diagCached = await call("GET", "/v1/admin/diagnostics", { headers: bearer });
    check("diagnostics 返回最近一次 doctor 的缓存结果（不重跑）", diagCached.status === 200 && diagCached.body?.doctor && typeof diagCached.body.doctor.at === "string" && diagCached.body.doctor.pi && diagCached.body.doctor.models, JSON.stringify(diagCached.body?.doctor ?? null));
    // 复核 P2-1：非 operator 的 redacted 诊断不得借 doctor 缓存泄露主机路径。
    writeOps({ version: 1, readOnlyAdmin: true, clients: {} });
    const diagViewer = await call("GET", "/v1/admin/diagnostics", { headers: cookieHeaders });
    const viewerDoctor = diagViewer.body?.doctor;
    const viewerDoctorText = JSON.stringify(viewerDoctor ?? null);
    check(
      "Q6 只读 redacted 诊断：doctor 缓存不含主机路径（无 sessionsDir.path / pi.sessionFile）",
      diagViewer.status === 200 && diagViewer.body?.redacted === true && viewerDoctor && typeof viewerDoctor.at === "string" &&
        !Object.hasOwn(viewerDoctor.sessionsDir ?? {}, "path") && !Object.hasOwn(viewerDoctor.pi ?? {}, "sessionFile") &&
        !viewerDoctorText.includes(tmp),
      viewerDoctorText.slice(0, 240),
    );
  } finally {
    rmOps();
    await hub.close().catch(() => {});
  }
}

async function hu1IdentityAndFenceTests() {
  const { createHash } = await import("node:crypto");
  const { createWriteFenceController, updateFencePath } = await import("../src/update-fence.mjs");
  const opsFile = path.join(tmp, "ops-auth.json");
  const fetchJson = async (url) => {
    if (String(url).includes("registry.npmjs.org")) return { version: "0.95.0" };
    if (String(url).includes("pi-hub-android")) return { tag_name: "v9.9.9" };
    return { tag_name: "v0.93.0" };
  };
  let runCount = 0;
  const hub = createHubServer({
    fetchJson,
    admin: {
      env: { PI_HUB_NO_SYSTEMD: "1" },
      installableProvider: async () => ({ version: "0.95.0", source: "npm-registry", checkedAt: new Date().toISOString(), errorCode: null }),
      runHotUpdateImpl: async (opts) => {
        runCount += 1;
        return {
          ok: true, updateId: opts.updateId, phase: "succeeded", terminal: true, errorCode: null,
          mode: "reexec", restartId: opts.updateId,
          versions: { target: "0.95.0", installed: "0.95.0", running: "0.95.0", webAssetsVersion: "wb-0.95.0" },
          rollback: { attempted: false, restoredVersion: null, reasonCode: null },
        };
      },
      exit: () => {},
      spawnImpl: () => fakeChild(),
    },
  });
  const address = await hub.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${address.port}`;
  const bearer = { authorization: `Bearer ${hub.token}`, "content-type": "application/json" };
  const call = async (method, apiPath, { headers = bearer, body } = {}) => {
    const res = await fetch(base + apiPath, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
  };
  const waitTerminal = async (id, headers) => {
    for (let i = 0; i < 100; i += 1) {
      const r = await call("GET", `/v1/admin/update/${id}`, { headers });
      if (r.body?.terminal === true) return r;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return call("GET", `/v1/admin/update/${id}`, { headers });
  };
  try {
    // GET /v1/update installable（npm registry 确认；公告 latest 仍来自 github）
    const upd = await call("GET", "/v1/update");
    check(
      "GET /v1/update 增 server.installable（精确版本/npm-registry/ISO/errorCode=null），公告 latest 仍是 github",
      upd.status === 200 && upd.body?.server?.latest === "0.93.0" && upd.body?.server?.installable?.version === "0.95.0" && upd.body?.server?.installable?.source === "npm-registry" && Number.isFinite(Date.parse(upd.body?.server?.installable?.checkedAt)) && upd.body?.server?.installable?.errorCode === null,
      JSON.stringify(upd.body?.server ?? null),
    );
    const badHub = createHubServer({
      fetchJson: async () => { throw new Error("offline"); },
      admin: { env: { PI_HUB_NO_SYSTEMD: "1" }, runHotUpdateImpl: async () => ({ ok: false, phase: "failed", terminal: true, errorCode: "install_failed" }) },
    });
    const badAddr = await badHub.listen({ port: 0, host: "127.0.0.1" });
    try {
      const r = await fetch(`http://127.0.0.1:${badAddr.port}/v1/update`, { headers: { authorization: `Bearer ${badHub.token}` } });
      const b = await r.json();
      check(
        "GET /v1/update 检查失败 ⇒ installable.version=null + errorCode 非空（不误报已最新/可提交）",
        r.status === 200 && b.server?.installable?.version === null && b.server?.installable?.errorCode === "check_failed" && b.server?.latest === null,
        JSON.stringify(b.server?.installable ?? null),
      );
    } finally {
      await badHub.close().catch(() => {});
    }

    // 配对两个设备：各自 Web 登录为 operator；同一设备重登可继续查原单，另一设备看不到线索/详情
    const tokenA = (await import("node:crypto")).randomBytes(32).toString("base64url");
    const tokenB = (await import("node:crypto")).randomBytes(32).toString("base64url");
    const mkDevice = async (name, token) => {
      const code = await call("POST", "/v1/pair/code", { body: {} });
      const claimed = await call("POST", "/v1/pair/claim", { headers: { "content-type": "application/json" }, body: { code: code.body.code, name, platform: "android", token } });
      return claimed.body.deviceId;
    };
    await mkDevice("HU1-A", tokenA);
    await mkDevice("HU1-B", tokenB);
    const loginDevice = async (token) => {
      const res = await call("POST", "/v1/web/login", { headers: { "content-type": "application/json" }, body: { token } });
      const setCookie = (res.headers.getSetCookie?.()[0] ?? res.headers.get("set-cookie") ?? "").split(";")[0];
      const csrf = (await call("GET", "/v1/web/csrf", { headers: { cookie: setCookie } })).body?.csrf;
      return { cookie: setCookie, csrf, headers: { cookie: setCookie, "x-pi-csrf": csrf, "content-type": "application/json" } };
    };
    const a1 = await loginDevice(tokenA);
    const b1 = await loginDevice(tokenB);
    const sessionA = await call("GET", "/v1/web/session", { headers: { cookie: a1.cookie } });
    check("GET /v1/web/session 返回非秘密 sessionId（不作为凭证）", sessionA.status === 200 && typeof sessionA.body?.sessionId === "string" && sessionA.body.sessionId.length > 0, JSON.stringify(sessionA.body));
    // 缺 CSRF 的 cookie 写拒绝
    const noCsrf = await call("POST", "/v1/admin/update", { headers: { cookie: a1.cookie, "content-type": "application/json" }, body: { confirm: "update", restart: true, targetVersion: "0.95.0", clientRequestId: "a-no-csrf" } });
    check("operator cookie 缺 CSRF 写更新 ⇒ 403 csrf", noCsrf.status === 403 && noCsrf.body?.error?.code === "csrf", `${noCsrf.status}/${noCsrf.body?.error?.code}`);
    const submitted = await call("POST", "/v1/admin/update", { headers: a1.headers, body: { confirm: "update", restart: true, targetVersion: "0.95.0", clientRequestId: "dev-a-1" } });
    check("配对设备 Web 登录（operator+CSRF）可发起更新 ⇒ 202 deduped:false", submitted.status === 202 && submitted.body?.deduped === false && typeof submitted.body?.updateId === "string", JSON.stringify(submitted.body));
    const doneA = await waitTerminal(submitted.body.updateId, { cookie: a1.cookie });
    check("同一配对身份可查结果（phase/terminal/versions）", doneA.status === 200 && doneA.body?.phase === "succeeded" && doneA.body?.terminal === true && doneA.body?.versions?.running === "0.95.0", JSON.stringify(doneA.body));
    const leaked = JSON.stringify(doneA.body);
    check("查单响应不含命令/原始日志/主机路径/秘密", !doneA.body?.error && !/npm i -g|logTail|update\.log|command|\/tmp\/pi-hub/.test(leaked) && !leaked.includes(hub.token), leaked);
    // 同键重放（丢 202 找回）不二次执行
    const replay = await call("POST", "/v1/admin/update", { headers: a1.headers, body: { confirm: "update", restart: true, targetVersion: "0.95.0", clientRequestId: "dev-a-1" } });
    check("丢 202 后同键同载荷重试 ⇒ 返回原单 deduped:true 且只执行一次", replay.status === 202 && replay.body?.updateId === submitted.body.updateId && replay.body?.deduped === true && runCount === 1, JSON.stringify({ replay: replay.body, runCount }));
    const aStatus = await call("GET", "/v1/admin/status", { headers: { cookie: a1.cookie } });
    check("同发起者 status.update.last 可按 clientRequestId 找回原 id", aStatus.body?.update?.last?.id === submitted.body.updateId && aStatus.body?.update?.last?.clientRequestId === "dev-a-1", JSON.stringify(aStatus.body?.update));
    // 另一设备身份：不能查单/不能借 update.last 线索
    const cross = await call("GET", `/v1/admin/update/${submitted.body.updateId}`, { headers: { cookie: b1.cookie } });
    const bStatus = await call("GET", "/v1/admin/status", { headers: { cookie: b1.cookie } });
    check("另一 operator 身份查单 ⇒ 404，status.update.last=null（不借他人成功）", cross.status === 404 && cross.body?.error?.code === "unknown_update_id" && bStatus.body?.update?.last === null, `${cross.status}/${JSON.stringify(bStatus.body?.update)}`);
    // 同设备重登（新 Cookie）仍恢复原授权查单
    const a2 = await loginDevice(tokenA);
    const reloginA = await call("GET", `/v1/admin/update/${submitted.body.updateId}`, { headers: { cookie: a2.cookie } });
    check("同设备重登新 cookie 仍可查原单（principal 稳定，不靠 IP/Cookie 值）", reloginA.status === 200 && reloginA.body?.id === submitted.body.updateId, `${reloginA.status}`);

    // OTP 登录发起 + 重新 OTP 登录查单
    const mkOtp = async () => {
      const created = await call("POST", "/v1/web/otp", { body: {} });
      const redeem = await fetch(base + "/v1/web/otp/redeem", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: created.body.code }) });
      const cookie = (redeem.headers.getSetCookie?.()[0] ?? redeem.headers.get("set-cookie") ?? "").split(";")[0];
      const csrf = (await call("GET", "/v1/web/csrf", { headers: { cookie } })).body?.csrf;
      return { cookie, headers: { cookie, "x-pi-csrf": csrf, "content-type": "application/json" } };
    };
    const otp1 = await mkOtp();
    const otpSubmit = await call("POST", "/v1/admin/update", { headers: otp1.headers, body: { confirm: "update", restart: true, targetVersion: "0.95.0", clientRequestId: "otp-1" } });
    check("OTP 登录 operator 可发起更新 ⇒ 202", otpSubmit.status === 202 && typeof otpSubmit.body?.updateId === "string", JSON.stringify(otpSubmit.body));
    await waitTerminal(otpSubmit.body.updateId, { cookie: otp1.cookie });
    const otp2 = await mkOtp();
    const otpQuery = await call("GET", `/v1/admin/update/${otpSubmit.body.updateId}`, { headers: { cookie: otp2.cookie } });
    check("重新 OTP 登录（新会话/新 Cookie）仍可查原单", otpQuery.status === 200 && otpQuery.body?.id === otpSubmit.body.updateId && otpQuery.body?.terminal === true, `${otpQuery.status}/${JSON.stringify(otpQuery.body)}`);

    // 只读 viewer（远端普通登录 cookie）与撤销后的越权反例
    const primaryLogin = await call("POST", "/v1/web/login", { headers: { "content-type": "application/json" }, body: { token: hub.token } });
    const viewerCookie = (primaryLogin.headers.getSetCookie?.()[0] ?? primaryLogin.headers.get("set-cookie") ?? "").split(";")[0];
    const viewerCsrf = (await call("GET", "/v1/web/csrf", { headers: { cookie: viewerCookie } })).body?.csrf;
    const remoteHeaders = { cookie: viewerCookie, "x-pi-csrf": viewerCsrf, "x-forwarded-for": "203.0.113.9", "content-type": "application/json" };
    const viewerWrite = await call("POST", "/v1/admin/update", { headers: remoteHeaders, body: { confirm: "update", restart: true, targetVersion: "0.95.0", clientRequestId: "viewer-1" } });
    const viewerQuery = await call("GET", `/v1/admin/update/${submitted.body.updateId}`, { headers: remoteHeaders });
    check("远端 viewer cookie：写更新 403 operator_required、查单也 403（不整体放开管理路由）", viewerWrite.status === 403 && viewerWrite.body?.error?.code === "operator_required" && viewerQuery.status === 403 && viewerQuery.body?.error?.code === "operator_required", `${viewerWrite.status}/${viewerQuery.status}/${viewerQuery.body?.error?.code}`);
    // 主机只读开关打开：viewer 可读脱敏 status 但 update.last 无线索、查单仍 403
    const opsBackup = fs.existsSync(opsFile) ? fs.readFileSync(opsFile, "utf8") : null;
    const opsCur = opsBackup ? JSON.parse(opsBackup) : { version: 1, readOnlyAdmin: false, clients: {} };
    fs.writeFileSync(opsFile, JSON.stringify({ ...opsCur, readOnlyAdmin: true }));
    try {
      const viewerStatus = await call("GET", "/v1/admin/status", { headers: { cookie: viewerCookie, "x-forwarded-for": "203.0.113.9" } });
      check("readOnlyAdmin=true：viewer 可读脱敏 status 但 update.last=null（不泄露发起者线索）", viewerStatus.status === 200 && viewerStatus.body?.canOperate === false && viewerStatus.body?.update?.last === null, `${viewerStatus.status}/${JSON.stringify(viewerStatus.body?.update)}`);
    } finally {
      if (opsBackup === null) { try { fs.unlinkSync(opsFile); } catch {} } else fs.writeFileSync(opsFile, opsBackup);
    }
    // 撤销 ops clientKey：原 OTP cookie 立即失去写/查单权限
    const otpCookieValue = otp1.cookie.split("=").slice(1).join("=");
    const otpClientKey = createHash("sha256").update(otpCookieValue).digest("hex");
    const existingOps = opsBackup ? JSON.parse(opsBackup) : { version: 1, readOnlyAdmin: false, clients: {} };
    fs.writeFileSync(opsFile, JSON.stringify({
      ...existingOps,
      clients: { ...(existingOps.clients ?? {}), [otpClientKey]: { authorizedAt: new Date().toISOString(), revokedAt: new Date().toISOString() } },
    }));
    try {
      const revokedWrite = await call("POST", "/v1/admin/update", { headers: otp1.headers, body: { confirm: "update", restart: true, targetVersion: "0.95.0", clientRequestId: "revoked-1" } });
      const revokedQuery = await call("GET", `/v1/admin/update/${otpSubmit.body.updateId}`, { headers: { cookie: otp1.cookie } });
      check("撤销 clientKey 后：写更新 403 operator_required、查单 403（每次现读撤销态）", revokedWrite.status === 403 && revokedWrite.body?.error?.code === "operator_required" && revokedQuery.status === 403, `${revokedWrite.status}/${revokedQuery.status}`);
    } finally {
      if (opsBackup === null) { try { fs.unlinkSync(opsFile); } catch {} } else fs.writeFileSync(opsFile, opsBackup);
    }

    // 写入口栅栏：acquire 后新会话写 409 busy，读接口不受影响；release 后恢复
    const acquired = await hub.updateFence.acquireWriteFence({ updateId: "fence-http", mode: "reexec", targetVersion: "0.95.0" });
    const blockedWrite = await call("POST", "/v1/sessions", { headers: bearer, body: {} });
    const readOk = await call("GET", "/v1/health");
    check("更新栅栏持有时新会话写 ⇒ 409 busy（读接口仍 200）", acquired.ok === true && blockedWrite.status === 409 && blockedWrite.body?.error?.code === "busy" && readOk.status === 200, `${blockedWrite.status}/${readOk.status}`);
    await acquired.release({ activeColour: null, drain: { drained: true, deferred: false } });
    const afterRelease = await call("POST", "/v1/sessions", { headers: bearer, body: {} });
    check("栅栏 release 后写入不再被 busy 拦", afterRelease.status !== 409 && afterRelease.body?.error?.code !== "busy", `${afterRelease.status}/${afterRelease.body?.error?.code}`);
  } finally {
    try { fs.unlinkSync(opsFile); } catch {}
    await hub.close().catch(() => {});
  }

  // 蓝绿栅栏：跨进程按实际 ACTIVE 停旧色；release 不无条件开放；未知 ACTIVE 抛错保持停写
  {
    const dir = fs.mkdtempSync(path.join(tmp, "fence-bg-"));
    const bgDir = path.join(dir, "bluegreen");
    fs.mkdirSync(bgDir, { recursive: true });
    const activeFile = path.join(bgDir, "ACTIVE");
    fs.writeFileSync(activeFile, "green\n");
    const blue = createWriteFenceController({ configDir: dir, env: { PI_HUB_BG_DIR: bgDir, PI_HUB_COLOUR: "blue", PI_HUB_BLUE_PORT: "6770", PI_HUB_GREEN_PORT: "6771" } });
    const green = createWriteFenceController({ configDir: dir, env: { PI_HUB_BG_DIR: bgDir, PI_HUB_COLOUR: "green", PI_HUB_BLUE_PORT: "6770", PI_HUB_GREEN_PORT: "6771" } });
    const f = await blue.acquireWriteFence({ updateId: "bg-1", mode: "bluegreen", targetVersion: "0.95.0" });
    check("蓝绿 acquire：两色都停写", f.ok === true && blue.assertWriteAllowed().ok === false && green.assertWriteAllowed().ok === false);
    await f.release({ activeColour: "green", drain: { drained: false, deferred: true } });
    check("蓝绿 release（drain 未清退）：按 ACTIVE=green 保持旧色 blue 停写、新色 green 可写", blue.assertWriteAllowed().ok === false && green.assertWriteAllowed().ok === true);
    fs.writeFileSync(activeFile, "blue\n");
    check("蓝绿按实际 ACTIVE 变化：ACTIVE=blue 时旧 green 也停写", blue.assertWriteAllowed().ok === true && green.assertWriteAllowed().ok === false);
    const dir2 = fs.mkdtempSync(path.join(tmp, "fence-bg2-"));
    const bg2 = path.join(dir2, "bluegreen");
    fs.mkdirSync(bg2, { recursive: true });
    const c2 = createWriteFenceController({ configDir: dir2, env: { PI_HUB_BG_DIR: bg2, PI_HUB_COLOUR: "blue", PI_HUB_BLUE_PORT: "6770", PI_HUB_GREEN_PORT: "6771" } });
    const f2 = await c2.acquireWriteFence({ updateId: "bg-2", mode: "bluegreen", targetVersion: "0.95.0" });
    let unknownErr = null;
    try {
      await f2.release({ activeColour: null, drain: { drained: false, deferred: true } });
    } catch (err) {
      unknownErr = err;
    }
    check("蓝绿 ACTIVE 未知时 release 抛错且保持停写（不开放写）", unknownErr instanceof Error && c2.assertWriteAllowed().ok === false && c2.readFence()?.blockedAll === true, String(unknownErr?.message ?? ""));
    // 缺失 ACTIVE 不回落 fence.activeColour 缓存
    const dir3 = fs.mkdtempSync(path.join(tmp, "fence-bg3-"));
    const bg3 = path.join(dir3, "bluegreen");
    fs.mkdirSync(bg3, { recursive: true });
    const active3 = path.join(bg3, "ACTIVE");
    fs.writeFileSync(active3, "green\n");
    const c3 = createWriteFenceController({ configDir: dir3, env: { PI_HUB_BG_DIR: bg3, PI_HUB_COLOUR: "green", PI_HUB_BLUE_PORT: "6770", PI_HUB_GREEN_PORT: "6771" } });
    const f3 = await c3.acquireWriteFence({ updateId: "bg-3", mode: "bluegreen", targetVersion: "0.95.0" });
    await f3.release({ activeColour: "green", drain: { drained: true, deferred: false } });
    const releasedGreen = c3.assertWriteAllowed().ok === true;
    fs.unlinkSync(active3);
    check("缺失 ACTIVE 不回落缓存 activeColour（释放后删 ACTIVE 即停写）", releasedGreen && c3.assertWriteAllowed().ok === false, JSON.stringify(c3.assertWriteAllowed()));
    // 空/坏栅栏不得开写；正常无栅栏正控可写
    const dir4 = fs.mkdtempSync(path.join(tmp, "fence-empty-"));
    const c4 = createWriteFenceController({ configDir: dir4, env: {} });
    const normalOk = c4.assertWriteAllowed().ok === true;
    fs.writeFileSync(updateFencePath(dir4), "");
    const emptyDenied = c4.assertWriteAllowed().ok === false;
    fs.writeFileSync(updateFencePath(dir4), "{bad json");
    const corruptDenied = c4.assertWriteAllowed().ok === false;
    fs.writeFileSync(updateFencePath(dir4), JSON.stringify({ version: 1, mode: "reexec" }));
    const badOwnerDenied = c4.assertWriteAllowed().ok === false;
    check("正常无栅栏可写；空/坏/缺 ownerPid 栅栏均不得开写", normalOk && emptyDenied && corruptDenied && badOwnerDenied, JSON.stringify({ normalOk, emptyDenied, corruptDenied, badOwnerDenied }));
    // 释放失败（写栅栏失败）不得开写
    const dir5 = fs.mkdtempSync(path.join(tmp, "fence-release-fail-"));
    const bg5 = path.join(dir5, "bluegreen");
    fs.mkdirSync(bg5, { recursive: true });
    fs.writeFileSync(path.join(bg5, "ACTIVE"), "green\n");
    const c5 = createWriteFenceController({ configDir: dir5, env: { PI_HUB_BG_DIR: bg5, PI_HUB_COLOUR: "green", PI_HUB_BLUE_PORT: "6770", PI_HUB_GREEN_PORT: "6771" } });
    const f5 = await c5.acquireWriteFence({ updateId: "bg-5", mode: "bluegreen", targetVersion: "0.95.0" });
    fs.chmodSync(dir5, 0o500);
    let releaseErr = null;
    try {
      await f5.release({ activeColour: "green", drain: { drained: true, deferred: false } });
    } catch (err) {
      releaseErr = err;
    } finally {
      fs.chmodSync(dir5, 0o700);
    }
    check("栅栏释放写盘失败 ⇒ 抛错且保持停写（不开放写）", releaseErr instanceof Error && c5.assertWriteAllowed().ok === false && c5.readFence()?.blockedAll === true, String(releaseErr?.message ?? ""));
    // reexec 以实际绑定端口/归属（非首个 pidfile）决定旧实例
    const dir6 = fs.mkdtempSync(path.join(tmp, "fence-reexec-owner-"));
    const boundPort = 6937;
    fs.writeFileSync(path.join(dir6, "hub-1111.json"), JSON.stringify({ pid: 999999, port: 1111, host: "127.0.0.1" }));
    fs.writeFileSync(path.join(dir6, `hub-${boundPort}.json`), JSON.stringify({ pid: process.pid, port: boundPort, host: "127.0.0.1" }));
    const c6 = createWriteFenceController({ configDir: dir6, env: {}, boundAddress: () => ({ host: "127.0.0.1", port: boundPort }) });
    const f6 = await c6.acquireWriteFence({ updateId: "reexec-owner", mode: "reexec", targetVersion: "0.95.0" });
    const ownerPid = c6.readFence()?.ownerPid;
    const oldBlocked = c6.assertWriteAllowed().ok === false;
    await f6.release({});
    check("reexec 按实际绑定端口/归属决定旧实例（忽略首个无关 pidfile），释放后恢复可写", f6.ok === true && ownerPid === process.pid && oldBlocked && c6.assertWriteAllowed().ok === true, JSON.stringify({ ownerPid, oldBlocked }));
  }
  // 在途写只在处理器真正结束时释放，不因客户端提前断开连接计为完成
  {
    const hbHub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }), livenessScanMs: 0, autoUpdateIntervalMs: 0, admin: { env: { PI_HUB_NO_SYSTEMD: "1" }, exit: () => {} } });
    const hbAddr = await hbHub.listen({ port: 0, host: "127.0.0.1" });
    const hbBase = `http://127.0.0.1:${hbAddr.port}`;
    const hbBearer = { authorization: `Bearer ${hbHub.token}`, "content-type": "application/json" };
    let releaseOpen;
    let startedResolve;
    const started = new Promise((r) => { startedResolve = r; });
    hbHub.registry.open = async () => {
      startedResolve();
      await new Promise((r) => { releaseOpen = r; });
      return { snapshot: () => ({ id: "in-flight-session" }), boot: false };
    };
    try {
      const ac = new AbortController();
      const pendingFetch = fetch(hbBase + "/v1/sessions", {
        method: "POST",
        headers: hbBearer,
        body: JSON.stringify({ cwd: fs.realpathSync(tmp) }),
        signal: ac.signal,
      }).catch(() => null);
      await started;
      const during = hbHub.updateFence.activeWrites;
      ac.abort();
      await new Promise((r) => setTimeout(r, 30));
      const afterClientClose = hbHub.updateFence.activeWrites;
      releaseOpen?.();
      await pendingFetch;
      await new Promise((r) => setTimeout(r, 30));
      const afterHandlerDone = hbHub.updateFence.activeWrites;
      check("客户端关闭连接不把在途写计为完成（处理器结束才释放）", during === 1 && afterClientClose === 1 && afterHandlerDone === 0, JSON.stringify({ during, afterClientClose, afterHandlerDone }));
    } finally {
      releaseOpen?.();
      await hbHub.close().catch(() => {});
    }
  }
}

try {
  await liveServerTests();
  await hu1IdentityAndFenceTests();
  await opsPanelTests();
  await resumeContinueNegativeControl();
} catch (err) {
  failures += 1;
  console.log(`FAIL 端到端/阴控异常 — ${err?.stack ?? err}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures === 0 ? "ADMIN: OK" : `ADMIN: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
