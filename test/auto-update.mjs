#!/usr/bin/env node
/**
 * 服务端自动更新单测（src/auto-update.mjs / settings.autoUpdate / `update --auto-boot` / start 提醒 /
 * install 参数 / systemd ExecStartPre 接线 / 内置 web+protocol 随附组件读数）。
 *
 * 不联网、不 spawn 真 npm/systemctl、不碰真实 ~/.config：
 *   · checkVersions / runUpdateCommand 全部注入；
 *   · 时间用本地 Date 构造；
 *   · 所有状态文件落 mktemp 目录。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TEST_DIR, "..");
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-autoupdate-test-")));
process.env.PI_HUB_CONFIG_DIR = path.join(TMP, "config");
delete process.env.PI_HUB_NO_UPDATE_CHECK;
delete process.env.PI_HUB_UPDATE_TTL_MS;
delete process.env.PI_HUB_AUTO_UPDATE_BOOT;
delete process.env.PI_HUB_AUTO_UPDATE_IDLE;
delete process.env.PI_HUB_AUTO_UPDATE_AT;
delete process.env.PI_HUB_AUTO_UPDATE_IDLE_MINUTES;
delete process.env.PI_HUB_WEB_ROOT;

const {
  deploymentConfigRows,
  formatConfigValue,
  normalizeAutoUpdate,
  readSettings,
  resolveAutoUpdate,
  saveSettings,
} = await import("../src/settings.mjs");
const {
  autoUpdateStatePath,
  createAutoUpdateScheduler,
  idleCondition,
  idleDue,
  localDateKey,
  atMinutesOf,
  patchAutoUpdateState,
  readAutoUpdateState,
  readPromptState,
  shouldRunBoot,
  writePromptState,
} = await import("../src/auto-update.mjs");
const { companionUpdateLine, companionVersionsOf } = await import("../src/update-install.mjs");
const { autoBoot, offerUpdateBeforeStart } = await import("../src/cli/update.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const checkEq = (name, actual, expected) =>
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`);
const tempDir = (name) => fs.mkdtempSync(path.join(TMP, `${name}-`));
const localMs = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi, 0, 0).getTime();
const olderVersion = {
  local: "1.0.0",
  npm: "1.0.0",
  github: null,
  notes: { version: "1.0.0", items: [] },
  publishChainBroken: false,
  checkedAt: Date.now(),
  stale: false,
};
const newerVersion = { ...olderVersion, npm: "2.0.0", notes: { version: "2.0.0", items: ["新功能"] } };
const noopChild = async () => ({ ok: true, exitCode: 0, timedOut: false, error: null, outputTail: "", durationMs: 1 });
const fakeEntry = (dir, version) => {
  const bin = path.join(dir, "bin", "pi-hub.mjs");
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, "// entry\n");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "pi-hub-server", version, dependencies: { "pi-hub-protocol": "^1.18.0" } }));
  return bin;
};

// ---------- 1) settings.autoUpdate 默认/优先级/校验/持久化 ----------
{
  const dir = tempDir("settings-default");
  const r = resolveAutoUpdate({ configDir: dir, env: {} });
  checkEq("默认 autoUpdate = boot off（T5 冻结）/ idle off / 03:00 / 10 分钟", r.value, { boot: false, idle: false, at: "03:00", idleMinutes: 10 });
  check("默认来源都是 default", Object.values(r.sources).every((s) => s === "default"));

  const envR = resolveAutoUpdate({
    configDir: dir,
    env: { PI_HUB_AUTO_UPDATE_BOOT: "off", PI_HUB_AUTO_UPDATE_IDLE: "on", PI_HUB_AUTO_UPDATE_AT: "04:30", PI_HUB_AUTO_UPDATE_IDLE_MINUTES: "5" },
  });
  checkEq("env 种子生效", envR.value, { boot: false, idle: true, at: "04:30", idleMinutes: 5 });
  check("env 来源 = env", Object.values(envR.sources).every((s) => s === "env"));

  saveSettings({ autoUpdate: { boot: false, idle: true, at: "02:15", idleMinutes: 0 } }, dir);
  const settingsR = resolveAutoUpdate({ configDir: dir, env: { PI_HUB_AUTO_UPDATE_BOOT: "on", PI_HUB_AUTO_UPDATE_IDLE: "off", PI_HUB_AUTO_UPDATE_AT: "23:00" } });
  checkEq("settings 逐字段压过 env 种子", settingsR.value, { boot: false, idle: true, at: "02:15", idleMinutes: 0 });
  check("settings 来源 = settings", Object.values(settingsR.sources).every((s) => s === "settings"));
  check("settings.json 权限 0600", process.platform === "win32" || (fs.statSync(path.join(dir, "settings.json")).mode & 0o777) === 0o600);

  saveSettings({ autoUpdate: { at: "05:45" } }, dir);
  check("局部 patch 合并而非覆盖已有 autoUpdate 字段", readSettings(dir).autoUpdate?.boot === false && readSettings(dir).autoUpdate?.at === "05:45", JSON.stringify(readSettings(dir).autoUpdate));
  let threw = false;
  try {
    saveSettings({ autoUpdate: { at: "25:00" } }, dir);
  } catch {
    threw = true;
  }
  check("非法 autoUpdate 值写入被拒", threw);

  const badDir = tempDir("settings-bad");
  fs.writeFileSync(path.join(badDir, "settings.json"), JSON.stringify({ autoUpdate: { boot: "yes", at: "25:00", idleMinutes: -1 }, other: 1 }));
  const bad = readSettings(badDir);
  check("坏 autoUpdate 字段进 warnings 且不抛", bad.warnings.length >= 3 && Object.keys(bad.autoUpdate ?? {}).length === 0, bad.warnings.join(" | "));
  checkEq("坏字段回落默认", resolveAutoUpdate({ configDir: badDir, env: {} }).value, { boot: false, idle: false, at: "03:00", idleMinutes: 10 });
  check("未知顶层键保留", readSettings(badDir).raw.other === 1);

  const rows = deploymentConfigRows({ configDir: dir, env: {} });
  const row = rows.find((x) => x.key === "autoUpdate");
  check("deploymentConfigRows 含 autoUpdate", row && row.source === "settings", JSON.stringify(row));
  check("formatConfigValue 展示 autoUpdate", /boot=off/.test(formatConfigValue(row)) && /idle=on@05:45/.test(formatConfigValue(row)), formatConfigValue(row));
  const norm = normalizeAutoUpdate({ boot: true, idle: false, at: "00:00", idleMinutes: 1440 });
  check("normalizeAutoUpdate 边界值合法", norm.warnings.length === 0 && norm.value.idleMinutes === 1440);
}

// ---------- 2) boot 闸门 / 状态文件 ----------
{
  const dir = tempDir("boot");
  const BOOT_ON = { PI_HUB_AUTO_UPDATE_BOOT: "on" };
  check("T5 冻结：boot 默认关闭（env 未设 ⇒ disabled）", shouldRunBoot({ configDir: dir, env: {}, bootId: "boot-0" }).run === false);
  check("无状态时 boot 默认 due（显式打开）", shouldRunBoot({ configDir: dir, env: BOOT_ON, bootId: "boot-1" }).run === true);
  patchAutoUpdateState(dir, { lastBootId: "boot-1", lastBootStatus: "up_to_date" });
  check("同一 boot_id 第二次不查", shouldRunBoot({ configDir: dir, env: BOOT_ON, bootId: "boot-1" }).run === false);
  check("force 可跳过同 boot 限制", shouldRunBoot({ configDir: dir, env: BOOT_ON, bootId: "boot-1", force: true }).run === true);
  check("换 boot_id 重新检查", shouldRunBoot({ configDir: dir, env: BOOT_ON, bootId: "boot-2" }).run === true);
  patchAutoUpdateState(dir, { lastIdleDate: "2026-06-01", status: "scheduled" });
  check("boot 状态写入保留 idle 字段", readAutoUpdateState(dir).lastIdleDate === "2026-06-01" && readAutoUpdateState(dir).lastBootId === "boot-1");
  check("boot 关闭时不查", shouldRunBoot({ configDir: dir, env: { PI_HUB_AUTO_UPDATE_BOOT: "off" }, bootId: "boot-3" }).run === false);
  check("状态文件权限 0600", process.platform === "win32" || (fs.statSync(autoUpdateStatePath(dir)).mode & 0o777) === 0o600);
  fs.writeFileSync(autoUpdateStatePath(dir), "{ bad json");
  checkEq("坏状态文件当空对象（不抛）", readAutoUpdateState(dir), {});
  writePromptState(dir, { declinedVersion: "9.9.9" });
  check("prompt 状态回读", readPromptState(dir).declinedVersion === "9.9.9");
}

// ---------- 3) 空闲窗口与空闲时长 ----------
{
  check("atMinutesOf 03:30 = 210", atMinutesOf("03:30") === 210);
  check("atMinutesOf 非法 = null", atMinutesOf("24:00") === null && atMinutesOf("x") === null);
  check("localDateKey 本地日期", localDateKey(localMs(2026, 6, 1, 3, 0)) === "2026-06-01");
  check("未到 at → before_time", idleDue({ now: localMs(2026, 6, 1, 2, 59), at: "03:00", state: {} }).reason === "before_time");
  check("到了 at → due", idleDue({ now: localMs(2026, 6, 1, 3, 0), at: "03:00", state: {} }).due === true);
  check("同一天已跑 → already_today", idleDue({ now: localMs(2026, 6, 1, 4, 0), at: "03:00", state: { lastIdleDate: "2026-06-01" } }).reason === "already_today");

  check(
    "流式会话 ⇒ active_sessions",
    idleCondition({ rows: [{ id: "a", isStreaming: true }], now: localMs(2026, 6, 1, 3, 0), hubStartedAt: 0, idleMinutes: 10 }).reason === "active_sessions",
  );
  const now = localMs(2026, 6, 1, 3, 30);
  check(
    "最近活跃未满 idleMinutes ⇒ not_idle_long_enough",
    idleCondition({
      rows: [{ id: "a", status: "idle", lastActivity: new Date(now - 5 * 60_000).toISOString() }],
      now,
      hubStartedAt: 0,
      idleMinutes: 10,
    }).reason === "not_idle_long_enough",
  );
  check(
    "空闲满 idleMinutes ⇒ ok",
    idleCondition({
      rows: [{ id: "a", status: "idle", lastActivity: new Date(now - 20 * 60_000).toISOString() }],
      now,
      hubStartedAt: 0,
      idleMinutes: 10,
    }).ok === true,
  );
  check(
    "无 live 会话从 hubStartedAt 起算",
    idleCondition({ rows: [], now, hubStartedAt: now - 11 * 60_000, idleMinutes: 10 }).ok === true &&
      idleCondition({ rows: [], now, hubStartedAt: now - 5 * 60_000, idleMinutes: 10 }).ok === false,
  );
  check(
    "注入 isBusyRow（parked/waiting）也能挡住",
    idleCondition({ rows: [{ id: "a", status: "idle" }], now, hubStartedAt: 0, idleMinutes: 0, isBusyRow: () => true }).reason === "active_sessions",
  );
}

// ---------- 4) 空闲调度器：触发一次 / 忙时等待 / 失败落状态不刷屏 ----------
{
  const makeScheduler = (over = {}) => {
    const dir = tempDir("sched");
    const scheduled = [];
    const rows = over.rows ?? [];
    const state = {
      admin: {
        updateInProgress: false,
        restartInProgress: false,
        selfUpdateEnabled: () => true,
        scheduleUpdate: (arg) => {
          scheduled.push(arg);
          return { updateId: "upd-1" };
        },
        ...(over.admin ?? {}),
      },
      get scheduled() {
        return scheduled;
      },
      dir,
    };
    const sched = createAutoUpdateScheduler({
      configDir: dir,
      env: over.env ?? { PI_HUB_AUTO_UPDATE_IDLE: "on", PI_HUB_AUTO_UPDATE_AT: "03:00", PI_HUB_AUTO_UPDATE_IDLE_MINUTES: "10" },
      registry: { list: () => rows },
      admin: state.admin,
      now: over.now ?? (() => localMs(2026, 6, 1, 3, 30)),
      hubStartedAt: over.hubStartedAt ?? localMs(2026, 6, 1, 1, 0),
      intervalMs: 0,
      checkVersionsImpl: over.checkVersionsImpl ?? (async () => newerVersion),
      log: () => {},
    });
    return { sched, state, dir };
  };

  {
    const { sched, state, dir } = makeScheduler();
    const r = await sched.checkAndMaybeUpdate();
    check("空闲到期 + 有新版本 ⇒ 调 scheduleUpdate(restart:true)", r.action === "scheduled" && state.scheduled.length === 1 && state.scheduled[0].confirm === "update" && state.scheduled[0].restart === true, JSON.stringify(r));
    check("调度状态落盘 status=scheduled/updateId", readAutoUpdateState(dir).status === "scheduled" && readAutoUpdateState(dir).updateId === "upd-1");
    const again = await sched.checkAndMaybeUpdate();
    check("同一天不重复触发", again.action === "already_today" && state.scheduled.length === 1, JSON.stringify(again));
  }
  {
    const { sched, state, dir } = makeScheduler({ rows: [{ id: "busy", status: "running" }] });
    const r = await sched.checkAndMaybeUpdate();
    check("活跃会话在跑 ⇒ 不更新、当天不落 lastIdleDate（等空闲后重试）", r.action === "active_sessions" && state.scheduled.length === 0 && readAutoUpdateState(dir).lastIdleDate === undefined, JSON.stringify(r));
  }
  {
    const now = localMs(2026, 6, 1, 3, 30);
    const { sched, state } = makeScheduler({ now: () => now, rows: [{ id: "recent", status: "idle", lastActivity: new Date(now - 2 * 60_000).toISOString() }] });
    const r = await sched.checkAndMaybeUpdate();
    check("空闲未满 idleMinutes ⇒ 不更新", r.action === "not_idle_long_enough" && state.scheduled.length === 0, JSON.stringify(r));
  }
  {
    const { sched, state, dir } = makeScheduler({ checkVersionsImpl: async () => olderVersion });
    const r = await sched.checkAndMaybeUpdate();
    check("已是最新 ⇒ 落 up_to_date 不调度", r.action === "up_to_date" && state.scheduled.length === 0 && readAutoUpdateState(dir).status === "up_to_date");
  }
  {
    let calls = 0;
    const { sched, state, dir } = makeScheduler({
      checkVersionsImpl: async () => {
        calls += 1;
        throw new Error("npm down");
      },
    });
    const r = await sched.checkAndMaybeUpdate();
    check("检查失败 ⇒ 落 check_failed 不调度", r.action === "check_failed" && state.scheduled.length === 0 && readAutoUpdateState(dir).status === "check_failed", JSON.stringify(r));
    const again = await sched.checkAndMaybeUpdate();
    check("检查失败后当天不反复联网", again.action === "already_today" && calls === 1, `calls=${calls}`);
  }
  {
    const { sched, state } = makeScheduler({ admin: { selfUpdateEnabled: () => false } });
    const r = await sched.checkAndMaybeUpdate();
    check("allowSelfUpdate=false ⇒ 不调度", r.action === "self_update_disabled" && state.scheduled.length === 0);
  }
  {
    const { sched, state } = makeScheduler({ admin: { updateInProgress: true } });
    const r = await sched.checkAndMaybeUpdate();
    check("更新/重启进行中 ⇒ busy_update 不重复", r.action === "busy_update" && state.scheduled.length === 0);
  }
  {
    const { sched } = makeScheduler({ env: {} });
    const r = await sched.checkAndMaybeUpdate();
    check("idle 默认关闭 ⇒ disabled", r.action === "disabled");
  }
  {
    // 调度抛错也要先落日期（防止每分钟重试风暴）
    const { sched, dir } = makeScheduler({
      admin: {
        scheduleUpdate: () => {
          throw new Error("spawn failed");
        },
      },
    });
    const r = await sched.checkAndMaybeUpdate();
    check("scheduleUpdate 抛错 ⇒ failed 且落 lastIdleDate", r.action === "failed" && readAutoUpdateState(dir).lastIdleDate === "2026-06-01" && readAutoUpdateState(dir).status === "failed");
  }
}

// ---------- 5) 开机自动更新命令（autoBoot） ----------
{
  const dir = tempDir("autoboot");
  const prefix = path.join(dir, "pkg");
  const entry = fakeEntry(prefix, "2.0.0");
  const ctx = { CONFIG_DIR: dir, SELF_ENTRY: entry, has: () => false };
  const logs = [];
  const errs = [];
  const out = { log: (s) => logs.push(String(s)), error: (s) => errs.push(String(s)) };
  let calls = 0;
  let runs = 0;
  const AUTO_ON = { PI_HUB_AUTO_UPDATE_BOOT: "on", PI_HUB_ALLOW_SELF_UPDATE: "1" };
  const r = await autoBoot(ctx, {
    env: AUTO_ON,
    out,
    now: () => localMs(2026, 6, 1, 8, 0),
    bootId: "boot-abc",
    checkVersionsImpl: async () => {
      calls += 1;
      return newerVersion;
    },
    runUpdateCommandImpl: async () => {
      runs += 1;
      return { ok: true, exitCode: 0, outputTail: "", timedOut: false };
    },
  });
  check("autoBoot 有新版本 ⇒ 安装成功 exit 0", r === 0 && runs === 1 && calls === 1, `rc=${r} runs=${runs} calls=${calls}`);
  check("autoBoot 记录 lastBootStatus=updated + 版本", readAutoUpdateState(dir).lastBootStatus === "updated" && readAutoUpdateState(dir).lastBootInstalled === "2.0.0");
  check("autoBoot 输出含随附组件行", logs.concat(errs).some((l) => l.includes("随附组件") && l.includes("packages/web/dist")), logs.concat(errs).join(" | "));
  const second = await autoBoot(ctx, {
    env: AUTO_ON,
    out,
    bootId: "boot-abc",
    checkVersionsImpl: async () => {
      calls += 1;
      return newerVersion;
    },
    runUpdateCommandImpl: async () => {
      runs += 1;
      return { ok: true };
    },
  });
  check("同一 boot 第二次直接跳过（0 网络/0 安装）", second === 0 && calls === 1 && runs === 1, `calls=${calls} runs=${runs}`);
}
{
  const dir = tempDir("autoboot-latest");
  const entry = fakeEntry(path.join(dir, "pkg"), "1.0.0");
  const ctx = { CONFIG_DIR: dir, SELF_ENTRY: entry };
  let runs = 0;
  const r = await autoBoot(ctx, {
    env: { PI_HUB_AUTO_UPDATE_BOOT: "on", PI_HUB_ALLOW_SELF_UPDATE: "1" },
    out: { log() {}, error() {} },
    bootId: "b1",
    checkVersionsImpl: async () => olderVersion,
    runUpdateCommandImpl: async () => {
      runs += 1;
      return { ok: true };
    },
  });
  check("autoBoot 已是最新 ⇒ noop 不执行安装", r === 0 && runs === 0 && readAutoUpdateState(dir).lastBootStatus === "up_to_date");
}
{
  const dir = tempDir("autoboot-fail");
  const entry = fakeEntry(path.join(dir, "pkg"), "1.0.0");
  const ctx = { CONFIG_DIR: dir, SELF_ENTRY: entry };
  let runs = 0;
  const r = await autoBoot(ctx, {
    env: { PI_HUB_AUTO_UPDATE_BOOT: "on", PI_HUB_ALLOW_SELF_UPDATE: "1" },
    out: { log() {}, error() {} },
    bootId: "b1",
    checkVersionsImpl: async () => newerVersion,
    runUpdateCommandImpl: async () => {
      runs += 1;
      return { ok: false, exitCode: 1, timedOut: false, error: "exit 1", outputTail: "npm boom" };
    },
  });
  check("autoBoot 安装失败 ⇒ 非 0 且状态 failed", r !== 0 && runs === 1 && readAutoUpdateState(dir).lastBootStatus === "failed");
  check("autoBoot 安装失败仍记录 lastBootId（同 boot 不重试）", readAutoUpdateState(dir).lastBootId === "b1");
}
{
  const dir = tempDir("autoboot-disabled");
  const entry = fakeEntry(path.join(dir, "pkg"), "1.0.0");
  const ctx = { CONFIG_DIR: dir, SELF_ENTRY: entry };
  let calls = 0;
  const r = await autoBoot(ctx, {
    env: { PI_HUB_AUTO_UPDATE_BOOT: "off" },
    out: { log() {}, error() {} },
    bootId: "b1",
    checkVersionsImpl: async () => {
      calls += 1;
      return newerVersion;
    },
  });
  check("autoBoot 开关关闭 ⇒ 0 网络跳过", r === 0 && calls === 0 && readAutoUpdateState(dir).lastBootId === undefined);
}

// ---------- 6) 首次 CLI start 交互提醒 ----------
{
  const makeCtx = (dir, flags = []) => ({ CONFIG_DIR: dir, SELF_ENTRY: fakeEntry(path.join(dir, "pkg"), "1.0.0"), has: (n) => flags.includes(n) });
  const out = { logs: [], log(s) { this.logs.push(String(s)); }, error(s) { this.logs.push(String(s)); } };
  {
    const dir = tempDir("prompt-nontty");
    let calls = 0;
    const r = await offerUpdateBeforeStart(makeCtx(dir), {
      env: {},
      out,
      isTTY: false,
      checkVersionsImpl: async () => {
        calls += 1;
        return newerVersion;
      },
    });
    check("非 TTY 不检查不打扰", r.action === "skipped" && calls === 0);
  }
  {
    const dir = tempDir("prompt-decline");
    let asked = 0;
    let checks = 0;
    const ctx = makeCtx(dir);
    const checkImpl = async () => {
      checks += 1;
      return newerVersion;
    };
    const r1 = await offerUpdateBeforeStart(ctx, {
      env: {},
      out,
      isTTY: true,
      ask: async () => {
        asked += 1;
        return "n";
      },
      checkVersionsImpl: checkImpl,
    });
    check("首次 start 有新版 ⇒ 弹提醒；答 n 记录 declined", r1.action === "declined" && asked === 1 && readPromptState(dir).declinedVersion === "2.0.0");
    const r2 = await offerUpdateBeforeStart(ctx, {
      env: {},
      out,
      isTTY: true,
      ask: async () => {
        asked += 1;
        return "y";
      },
      checkVersionsImpl: checkImpl,
    });
    check("同一版本已被拒绝 ⇒ 不再追问", r2.action === "skipped" && r2.reason === "already_declined" && asked === 1 && checks === 2, JSON.stringify(r2));
  }
  {
    const dir = tempDir("prompt-accept");
    let runs = 0;
    const ctx = makeCtx(dir);
    fs.mkdirSync(path.join(dir, "pkg"), { recursive: true });
    fs.writeFileSync(path.join(dir, "pkg", "package.json"), JSON.stringify({ version: "2.0.0" }));
    const r = await offerUpdateBeforeStart(ctx, {
      env: { PI_HUB_ALLOW_SELF_UPDATE: "1" },
      out,
      isTTY: true,
      ask: async () => "y",
      checkVersionsImpl: async () => newerVersion,
      runUpdateCommandImpl: async () => {
        runs += 1;
        return { ok: true, exitCode: 0, outputTail: "", timedOut: false };
      },
    });
    check("答 y ⇒ 执行安装并返回 updated", r.action === "updated" && runs === 1 && r.installed === "2.0.0", JSON.stringify(r));
    check("接受后清除 declinedVersion", readPromptState(dir).acceptedVersion === "2.0.0" && readPromptState(dir).declinedVersion === null);
  }
  {
    const dir = tempDir("prompt-temp-instance");
    let asked = 0;
    const r = await offerUpdateBeforeStart(makeCtx(dir, ["--port"]), {
      env: {},
      out,
      isTTY: true,
      ask: async () => {
        asked += 1;
        return "y";
      },
      checkVersionsImpl: async () => newerVersion,
    });
    check("临时实例（--port/--host）不弹提醒", r.action === "skipped" && asked === 0);
  }
  {
    const dir = tempDir("prompt-disabled");
    let runs = 0;
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ allowSelfUpdate: false }));
    const r = await offerUpdateBeforeStart(makeCtx(dir), {
      env: { PI_HUB_ALLOW_SELF_UPDATE: "1" },
      out,
      isTTY: true,
      ask: async () => "y",
      checkVersionsImpl: async () => newerVersion,
      runUpdateCommandImpl: async () => {
        runs += 1;
        return { ok: true };
      },
    });
    check("allowSelfUpdate=false ⇒ 答 y 也不安装", r.action === "skipped" && runs === 0);
  }
}

// ---------- 7) 内置 web / protocol 随附组件版本（repo-slim-r1 G1：web 并入 packages/web；T6 / D5：protocol 并入 packages/protocol） ----------
{
  const root = tempDir("companions");
  const prefix = path.join(root, "lib", "node_modules", "pi-hub-server");
  const entry = fakeEntry(prefix, "1.2.3");
  // web：仓内 packages/web（真实构建产物带 dist/.build.json + package.json 版本）
  fs.mkdirSync(path.join(prefix, "packages", "web", "dist"), { recursive: true });
  fs.writeFileSync(path.join(prefix, "packages", "web", "dist", "index.html"), "<!doctype html>\n");
  fs.writeFileSync(path.join(prefix, "packages", "web", "dist", ".build.json"), JSON.stringify({ version: "build-1", files: ["index.html"] }));
  fs.writeFileSync(path.join(prefix, "packages", "web", "package.json"), JSON.stringify({ version: "9.9.9" }));
  // protocol：仓内 packages/protocol（endpoints.json + package.json 版本；不再走 node_modules 依赖）
  fs.mkdirSync(path.join(prefix, "packages", "protocol"), { recursive: true });
  fs.writeFileSync(path.join(prefix, "packages", "protocol", "endpoints.json"), "{}\n");
  fs.writeFileSync(path.join(prefix, "packages", "protocol", "package.json"), JSON.stringify({ version: "1.20.0" }));
  const info = companionVersionsOf(entry);
  check("随附版本：web 从仓内 packages/web 读", info.web.bundled === true && info.web.installed === "9.9.9", JSON.stringify(info.web));
  check("随附版本：protocol 从仓内 packages/protocol 读", info.protocol.bundled === true && info.protocol.installed === "1.20.0", JSON.stringify(info.protocol));
  const line = companionUpdateLine(entry, {});
  check("随附组件行打印内置 web 与 protocol 版本", line[0].includes("packages/web/dist") && line[0].includes("web v9.9.9") && line[0].includes("packages/protocol") && line[0].includes("protocol v1.20.0"), line.join(" | "));
  const warned = companionUpdateLine(entry, { PI_HUB_WEB_ROOT: "/custom/web" });
  check("PI_HUB_WEB_ROOT 有显式告警", warned.some((l) => l.includes("PI_HUB_WEB_ROOT") && l.includes("不会替换")), warned.join(" | "));
  // 发布形态：tarball 的 packages/web 只带 dist（含 .build.json），没有 packages/web/package.json → 仍判内置、版本为 null（不猜）
  fs.rmSync(path.join(prefix, "packages", "web", "package.json"));
  const released = companionVersionsOf(entry);
  check("随附版本：发布形态仅 dist/.build.json ⇒ 内置且版本不猜", released.web.bundled === true && released.web.installed === null, JSON.stringify(released.web));
  const releasedLine = companionUpdateLine(entry, {});
  check("随附组件行：发布形态显示内置 dist 不标缺", releasedLine[0].includes("packages/web/dist") && releasedLine[0].includes("packages/protocol") && !releasedLine[0].includes("（缺）"), releasedLine.join(" | "));
}

// ---------- 8) CLI install 参数 / 模板 / 接线 ----------
{
  const dry = spawnSync(
    process.execPath,
    [path.join(ROOT, "bin", "pi-hub.mjs"), "install", "--dry-run", "--auto-update-idle", "on", "--auto-update-at", "04:15", "--auto-update-idle-minutes", "20"],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: path.join(TMP, "dry-home"),
        XDG_CONFIG_HOME: path.join(TMP, "dry-xdg"),
        PI_HUB_CONFIG_DIR: path.join(TMP, "dry-cfg"),
        PI_HUB_UPLOAD_DIR: path.join(TMP, "dry-upload"),
        PI_HUB_AUTO_UPDATE_BOOT: "",
        PI_HUB_AUTO_UPDATE_IDLE: "",
        PI_HUB_AUTO_UPDATE_AT: "",
        PI_HUB_AUTO_UPDATE_IDLE_MINUTES: "",
      },
      timeout: 20000,
    },
  );
  check("install --dry-run 接受 auto-update flags（exit 0）", dry.status === 0, (dry.stderr || dry.stdout).split("\n").slice(-3).join(" | "));
  check("dry-run 打印 autoUpdate 计划", dry.stdout.includes('"idle":true') && dry.stdout.includes('"at":"04:15"') && dry.stdout.includes('"idleMinutes":20'), dry.stdout.split("\n").filter((l) => l.includes("autoUpdate")).join(" | "));
  check("dry-run 不写 settings.json", !fs.existsSync(path.join(TMP, "dry-cfg", "settings.json")));
  check("unit 含 ExecStartPre update --auto-boot", /ExecStartPre=-.*update --auto-boot/.test(dry.stdout), dry.stdout.split("\n").find((l) => l.includes("ExecStartPre")) ?? "");
  check("unit 含 TimeoutStartSec=120", /TimeoutStartSec=120/.test(dry.stdout));

  const bad = spawnSync(
    process.execPath,
    [path.join(ROOT, "bin", "pi-hub.mjs"), "install", "--dry-run", "--auto-update-at", "25:99"],
    { encoding: "utf8", env: { ...process.env, HOME: path.join(TMP, "bad-home"), XDG_CONFIG_HOME: path.join(TMP, "bad-xdg"), PI_HUB_CONFIG_DIR: path.join(TMP, "bad-cfg"), PI_HUB_UPLOAD_DIR: path.join(TMP, "bad-upload") }, timeout: 20000 },
  );
  check("非法 --auto-update-at ⇒ exit 2", bad.status === 2 && /HH:MM/.test(bad.stderr), `${bad.status} ${bad.stderr.split("\n")[0]}`);

  const templates = ["pi-hub.service.in", "pi-hub-front.service.in", "pi-hub@.service.in"].map((n) => fs.readFileSync(path.join(ROOT, "systemd", n), "utf8"));
  check("三个 systemd 模板都带 ExecStartPre update --auto-boot", templates.every((t) => t.includes("ExecStartPre=-__NODE__ __ENTRY__ update --auto-boot")));

  const startSrc = fs.readFileSync(path.join(ROOT, "src", "cli", "start.mjs"), "utf8");
  const updateSrc = fs.readFileSync(path.join(ROOT, "src", "cli", "update.mjs"), "utf8");
  const serverSrc = fs.readFileSync(path.join(ROOT, "src", "server.mjs"), "utf8");
  check("start 在 startHub 前调用 offerUpdateBeforeStart", startSrc.includes("offerUpdateBeforeStart(ctx)") && startSrc.indexOf("offerUpdateBeforeStart(ctx)") < startSrc.indexOf("startHub("));
  check("update.run 分派 --auto-boot", /has\("--auto-boot"\)\) return autoBoot\(ctx\)/.test(updateSrc));
  check("server 接 createAutoUpdateScheduler 并传入 admin/registry", serverSrc.includes("createAutoUpdateScheduler({") && serverSrc.includes("autoUpdateScheduler.stop()"));
}

console.log(failures === 0 ? "auto-update: all checks passed" : `auto-update: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
