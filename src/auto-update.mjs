// src/auto-update.mjs —— 服务端自动更新的状态文件 / 开机闸门 / 空闲时段调度（唯一口径）。
//
// 三条自动更新路径共用一个状态文件 `$CONFIG_DIR/auto-update.json`（0600）：
//   · 开机（systemd ExecStartPre `pi-hub update --auto-boot`）：按 /proc boot_id 每 boot 只查一次；
//   · 首次 CLI start 交互提醒：独立 `update-prompt.json`，同一可安装版本被拒绝后不再追着问；
//   · 服务端空闲时段（设置 autoUpdate.idle=true）：每日 `at` 后、连续空闲 `idleMinutes` 才触发，
//     通过 AdminControl.scheduleUpdate({confirm:"update", restart:true}) 走已有安装 + 重启链路。
//
// 本模块只做「读设置 / 判窗口 / 判空闲 / 落状态 / 调一次注入的 admin」；真正装包在 update-install，
// 版本判据在 update-cache（可安装版本只认 npm registry）。依赖全可注入，测试不联网、不碰真配置。
import fs from "node:fs";
import path from "node:path";

import { compareVersions } from "./update-check.mjs";
import { checkVersions } from "./update-cache.mjs";
import { resolveAllowSelfUpdate, resolveAutoUpdate } from "./settings.mjs";
import { workingStateOf } from "./auto-status.mjs";

export const AUTO_UPDATE_STATE_FILE = "auto-update.json";
export const UPDATE_PROMPT_STATE_FILE = "update-prompt.json";

export function autoUpdateStatePath(configDir) {
  return path.join(configDir, AUTO_UPDATE_STATE_FILE);
}

export function promptStatePath(configDir) {
  return path.join(configDir, UPDATE_PROMPT_STATE_FILE);
}

function readJsonFile(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

function writeJsonFile(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // 共享/异常文件系统上 chmod 失败不放大成错误：内容已经落盘
    }
    return true;
  } catch {
    return false;
  }
}

/** 读自动更新状态：损坏/缺失一律 {}（调用方按「还没跑过」处理，不抛）。 */
export function readAutoUpdateState(configDir) {
  return readJsonFile(autoUpdateStatePath(configDir)) ?? {};
}

/** 浅合并写状态（保留 boot 与 idle 两部分互不覆盖）。写失败只返回 false。 */
export function patchAutoUpdateState(configDir, patch) {
  const next = { ...readAutoUpdateState(configDir), ...patch };
  return writeJsonFile(autoUpdateStatePath(configDir), next) ? next : null;
}

export function readPromptState(configDir) {
  return readJsonFile(promptStatePath(configDir)) ?? {};
}

export function writePromptState(configDir, patch) {
  const next = { ...readPromptState(configDir), ...patch };
  return writeJsonFile(promptStatePath(configDir), next);
}

/** Linux boot id：同一 boot 内所有 systemd 单元共享；读不到返回 null（调用方退化为每次都查）。 */
export function readBootId({
  file = "/proc/sys/kernel/random/boot_id",
  readFile = (p) => fs.readFileSync(p, "utf8"),
} = {}) {
  try {
    const id = String(readFile(file) ?? "").trim();
    return id || null;
  } catch {
    return null;
  }
}

/**
 * 开机闸门（纯函数）：boot 开关关 → 不查；同一 boot_id 已查过且非 force → 不查。
 * @returns {{run:boolean, reason:string, autoUpdate:object}}
 */
export function shouldRunBoot({ configDir, env = process.env, bootId = null, force = false } = {}) {
  const cfg = resolveAutoUpdate({ env, configDir });
  if (!cfg.value.boot) return { run: false, reason: "disabled", autoUpdate: cfg.value };
  const state = readAutoUpdateState(configDir);
  if (!force && bootId && state.lastBootId === bootId) {
    return { run: false, reason: "already_checked_this_boot", autoUpdate: cfg.value };
  }
  return { run: true, reason: "due", autoUpdate: cfg.value };
}

// ---------- 空闲时段 ----------

/** 本地日期键 YYYY-MM-DD（按传入毫秒的本地时区；测试用本地时间构造 Date 即可）。 */
export function localDateKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** "HH:MM" → 当天分钟数；非法返回 null（settings 已校验，这里兜底）。 */
export function atMinutesOf(at) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(at ?? ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/**
 * 每日窗口是否到期（纯函数）：今天已跑过 / 还没到 at → 不到期；到了 at 之后且今天没跑过 → 到期。
 * 「到时但会话忙」不在这里判，交给 idleCondition 后每分钟重试，直到当天空闲。
 */
export function idleDue({ now = Date.now(), at, state = {} } = {}) {
  const dateKey = localDateKey(now);
  if (state.lastIdleDate === dateKey) return { due: false, reason: "already_today", dateKey };
  const d = new Date(now);
  const target = atMinutesOf(at);
  const current = d.getHours() * 60 + d.getMinutes();
  if (target === null) return { due: false, reason: "invalid_at", dateKey };
  if (current < target) return { due: false, reason: "before_time", dateKey };
  return { due: true, reason: "due", dateKey };
}

/**
 * 会话空闲判定（纯函数）：
 *   · 任意 live 会话还在干活（workingStateOf 或调用方注入 isBusyRow，例如 parked/waiting）⇒ 不空闲；
 *   · 所有 live 会话 + hub 启动时间里最近一次活动距今 < idleMinutes ⇒ 还不够久；
 *   · 无 live 会话时从 hub 启动时间算空闲。
 */
export function idleCondition({
  rows = [],
  now = Date.now(),
  hubStartedAt = NaN,
  idleMinutes = 0,
  isBusyRow = (row) => workingStateOf(row),
} = {}) {
  const busy = [];
  for (const row of rows) {
    if (isBusyRow(row, now)) busy.push(row?.id ?? "?");
  }
  if (busy.length) return { ok: false, reason: "active_sessions", busy, busyCount: busy.length };
  let latest = Number.isFinite(hubStartedAt) ? hubStartedAt : now;
  for (const row of rows) {
    for (const value of [row?.lastActivity, row?.updatedAt, row?.startedAt]) {
      const ms = typeof value === "number" ? value : value ? Date.parse(value) : NaN;
      if (Number.isFinite(ms) && ms > latest) latest = ms;
    }
  }
  const idleMs = Math.max(0, now - latest);
  const needMs = Math.max(0, Number(idleMinutes) || 0) * 60_000;
  if (idleMs < needMs) return { ok: false, reason: "not_idle_long_enough", idleMs, needMs, latest };
  return { ok: true, reason: "idle", idleMs, needMs, latest };
}

/**
 * 服务端空闲时段自动更新调度器。
 * 每分钟 tick 一次（unref，不阻进程退出）；设置每次现读，改 settings.json 不用重启 hub。
 * 真正安装/重启由 `admin.scheduleUpdate` 负责（与 App/网页点「更新」同一条链路）。
 */
export function createAutoUpdateScheduler({
  configDir,
  registry,
  admin,
  env = process.env,
  log = () => {},
  now = () => Date.now(),
  intervalMs = 60_000,
  hubStartedAt = Date.now(),
  checkVersionsImpl = checkVersions,
  isBusyRow = (row) => workingStateOf(row),
} = {}) {
  let timer = null;
  let ticking = false;

  async function checkAndMaybeUpdate() {
    if (ticking) return { action: "busy_ticking" };
    ticking = true;
    try {
      const cfg = resolveAutoUpdate({ env, configDir });
      if (!cfg.value.idle) return { action: "disabled" };
      const at = now();
      const dateKey = localDateKey(at);
      const due = idleDue({ now: at, at: cfg.value.at, state: readAutoUpdateState(configDir) });
      if (!due.due) return { action: due.reason, dateKey };
      if (admin.updateInProgress || admin.restartInProgress) return { action: "busy_update", dateKey };
      const rows = registry?.list?.() ?? [];
      const idle = idleCondition({ rows, now: at, hubStartedAt, idleMinutes: cfg.value.idleMinutes, isBusyRow });
      if (!idle.ok) return { action: idle.reason, dateKey, ...idle };
      if (typeof admin.selfUpdateEnabled === "function" && !admin.selfUpdateEnabled()) {
        return { action: "self_update_disabled", dateKey };
      }
      let info;
      try {
        info = await checkVersionsImpl({ configDir, env, now, force: true });
      } catch (err) {
        const error = String(err?.message ?? err).slice(0, 200);
        patchAutoUpdateState(configDir, { lastIdleDate: dateKey, lastIdleAt: new Date(at).toISOString(), status: "check_failed", error });
        log("auto-update check failed", error);
        return { action: "check_failed", dateKey, error };
      }
      if (!info?.npm || compareVersions(info.npm, info.local) <= 0) {
        patchAutoUpdateState(configDir, {
          lastIdleDate: dateKey,
          lastIdleAt: new Date(at).toISOString(),
          status: "up_to_date",
          local: info?.local ?? null,
          npm: info?.npm ?? null,
        });
        return { action: "up_to_date", dateKey, local: info?.local ?? null, npm: info?.npm ?? null };
      }
      // 二次确认：网络检查可能耗时，期间用户可能刚发了消息。
      if (admin.updateInProgress || admin.restartInProgress) return { action: "busy_update", dateKey };
      const rows2 = registry?.list?.() ?? [];
      const idle2 = idleCondition({ rows: rows2, now: now(), hubStartedAt, idleMinutes: cfg.value.idleMinutes, isBusyRow });
      if (!idle2.ok) return { action: idle2.reason, dateKey, ...idle2 };

      // 先落日期再触发：即使 scheduleUpdate 抛错或更新失败，当天也不再每分钟重试。
      const record = {
        lastIdleDate: dateKey,
        lastIdleAt: new Date(at).toISOString(),
        status: "starting",
        local: info.local,
        npm: info.npm,
      };
      patchAutoUpdateState(configDir, record);
      try {
        const res = await admin.scheduleUpdate({
          confirm: "update",
          restart: true,
          reason: "auto-idle",
          targetVersion: info.npm,
          clientRequestId: `auto-idle-${dateKey}`,
          initiatorKey: "auto",
        });
        patchAutoUpdateState(configDir, { status: "scheduled", updateId: res?.updateId ?? null, error: null });
        log("auto-update scheduled", res?.updateId ?? "", `${info.local} -> ${info.npm}`);
        return { action: "scheduled", dateKey, updateId: res?.updateId ?? null, local: info.local, npm: info.npm };
      } catch (err) {
        const error = String(err?.message ?? err).slice(0, 200);
        patchAutoUpdateState(configDir, { status: "failed", error });
        log("auto-update schedule failed", error);
        return { action: "failed", dateKey, error };
      }
    } finally {
      ticking = false;
    }
  }

  function start() {
    if (timer || !(Number(intervalMs) > 0)) return;
    timer = setInterval(() => {
      checkAndMaybeUpdate().catch((err) => log("auto-update tick error", String(err?.message ?? err)));
    }, Number(intervalMs));
    timer.unref?.();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { start, stop, checkAndMaybeUpdate, resolveConfig: () => resolveAutoUpdate({ env, configDir }), resolveAllow: () => resolveAllowSelfUpdate({ env, configDir }) };
}
