// src/admin.mjs —— 手机端运维入口（重启 / 自更新 / 中断会话恢复）的服务端实现。
//
// 为什么单独成模块：`server.mjs` 只做鉴权 + 薄接线；这里把「判定 + 落盘 + 调度 + 恢复」
// 收成一份依赖可注入的实现，`test/admin.mjs` 用假 registry / 假 spawn 直接覆盖
// （真 spawn 会重启进程，单元测试绝不能碰真的）。
//
// 硬约束（PLAN update-settings-r1 §1 / §2.3 / §2.4）：
//   · 绝不自动重发被中断的那一轮用户请求：resume 只 `registry.open()` 重建 **idle** 会话，
//     重建成功后再投一条「继续」系统提示（见 applyResume）；
//   · update 默认开启（`settings.allowSelfUpdate=false` 或 `PI_HUB_ALLOW_SELF_UPDATE` 非 `1`
//     → 403 `self_update_disabled` + hint）；
//   · restart / update 互斥（409 `busy`），两者都要 `confirm` 字面量；
//   · 绝不调用 `pi-hub restart` CLI（那会再套一层 systemctl/stop，与调用方意图打结）；
//   · 状态文件都在 CONFIG_DIR，写盘一律 0600。
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { HttpError } from "./registry.mjs";
import { frozenEnabled } from "./frozen.mjs";
// systemctl 的调用口径（带 timeout + SIGKILL）与 cli-control 共用一份，不各写一套。
import { run as runCommand } from "./cli-control.mjs";
// 自更新的命令与开关：settings.json > env > 默认（与 sessions/scan 同一口径，非 systemd 启动不再丢）。
import { defaultConfigDir, DEFAULT_RESUME_AFTER_RESTART, resolveAllowSelfUpdate, resolveResumeAfterRestart, resolveUpdateCommand, saveSettings as saveSettingsFile } from "./settings.mjs";
import {
  INACTIVE_FILE as SESSIONS_INACTIVE_FILE,
  readInactiveState as readSessionInactiveState,
} from "./session-inactive.mjs";
import { isMeaningfulLiveSession } from "./sessions-index.mjs";
import { AGENT_DIR, SESSIONS_DIR } from "./config.mjs";
import { deploymentConfigRows, resolveMaxLive } from "./settings.mjs";
import { deriveSessionState, aggregateSessionCounts, WORK } from "./session-state.mjs";
import { ERROR_CODES, PHASES, acquireUpdateLock, hotupdatePaths, readActiveColour, readHotUpdateJournal, releaseUpdateLock } from "./hotupdate.mjs";
import { readOpsAuth } from "./ops-auth.mjs";

/** 响应发出后多久关服务（先把 202 + restartId 交给客户端，再退出）。 */
export const RESTART_EXIT_DELAY_MS = 300;
/** 客户端等的「多久能重新连上」（纯文案，实际由新进程监听决定）。 */
export const RESTART_ETA_MS = 1500;
/** 自更新默认硬超时（2 min；卡住不能让人干等 10 分钟，`PI_HUB_UPDATE_TIMEOUT_MS` 可覆盖）。 */
export const UPDATE_TIMEOUT_MS = 2 * 60 * 1000;
/** 状态文件里保留的日志尾巴长度。 */
export const LOG_TAIL_CHARS = 2000;
/** `GET /v1/admin/diagnostics` 的日志尾巴默认/上限字节数（DESIGN §3.2.2：?logBytes=8192，上限 64KB）。 */
export const DIAG_LOG_DEFAULT_BYTES = 8192;
export const DIAG_LOG_MAX_BYTES = 64 * 1024;
/** 本进程 package.json（读磁盘已装版本，与 server.mjs 同路径口径）。 */
const SELF_PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");

/** 日志尾巴的敏感词脱敏：Bearer token 与长十六进制串（哈希/令牌）一律打码。 */
export function redactDiagnosticText(text) {
  return String(text ?? "")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1***")
    .replace(/\b[a-f0-9]{32,}\b/gi, "***");
}

/** 读日志文件尾部最多 `maxBytes` 字节（坏路径/缺文件返回空串，不抛）。 */
export function readLogTailBytes(file, maxBytes = DIAG_LOG_DEFAULT_BYTES) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size <= 0) return { file, bytes: 0, text: "" };
    const size = Math.max(0, Math.min(maxBytes, stat.size));
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(size);
      fs.readSync(fd, buf, 0, size, stat.size - size);
      const text = buf.toString("utf8");
      return { file, bytes: Buffer.byteLength(text), text: redactDiagnosticText(text) };
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    return { file, bytes: 0, text: "", error: err?.code ?? String(err?.message ?? err) };
  }
}
/** 探测 unit 归属的上限：systemctl 卡住也不许把重启拖成「点了没反应」。 */
export const SYSTEMD_PROBE_TIMEOUT_MS = 4000;
/** 只有这个时间窗内的 pending 记录才认为「说的是我刚重启」（systemd 路径不传 env）。 */
export const PENDING_RESTART_MAX_AGE_MS = 10 * 60 * 1000;
/** update 关闭时给主机侧的命令（403 响应体的 `hint`；npm 部署的默认口径）。 */
export const SELF_UPDATE_HINT = "在主机上执行：npm i -g pi-hub-server@latest && pi-hub restart";
/** 自定义部署的拒绝提示：不暴露主机自定义命令/路径/秘密，只给通用指引。 */
export const SELF_UPDATE_CUSTOM_HINT = "在主机上按主机配置的更新方式升级，然后重启 hub";
export const UPDATE_COMMAND = ["i", "-g", "pi-hub-server@latest"];
/** 自定义更新命令的执行体（要支持 `git -C … pull` / `a && b` 这类组合）。 */
const UPDATE_SHELL = "/bin/sh";

/**
 * 更新子进程一律非交互：git/ssh/npm 等认证或确认提示在无人值守环境里只会卡到超时。
 * 调用方已有的 GIT_SSH_COMMAND 保留；其余强制关掉终端/askpass 提示。
 */
export function nonInteractiveUpdateEnv(env = process.env) {
  return {
    ...env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: env.GIT_SSH_COMMAND || "ssh -oBatchMode=yes",
    GIT_ASKPASS: env.GIT_ASKPASS || "true",
    SSH_ASKPASS_REQUIRE: env.SSH_ASKPASS_REQUIRE || "never",
    npm_config_yes: env.npm_config_yes || "true",
  };
}

/** 自更新硬超时（`PI_HUB_UPDATE_TIMEOUT_MS` 可覆盖，非法值忽略）。 */
export function updateTimeoutMs(env = process.env) {
  const raw = Number(env.PI_HUB_UPDATE_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : UPDATE_TIMEOUT_MS;
}

/** 杀更新子进程：POSIX 上先杀整个进程组（detached 子进程是组长），再兜底 child.kill。 */
function killUpdateChild(child, signal) {
  let group = false;
  if (Number.isInteger(child?.pid) && process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
      group = true;
    } catch {
      // 进程组不存在/已退：兜底 child.kill
    }
  }
  try {
    child?.kill?.(signal);
  } catch {
    // 已经退了
  }
  return group;
}

/**
 * 自更新实际要跑什么（settings.json 的 `updateCommand` 优先，其次 env，最后 npm 默认）。
 *
 * 默认 `npm i -g pi-hub-server@latest`（绝大多数自托管就是全局装）。
 * 从 git 检出跑的部署（npm link / 直接 node bin/pi-hub.mjs）`npm -g` 装的包根本不生效，
 * 那种主机用 settings 的 `updateCommand` 或 `PI_HUB_UPDATE_CMD="git -C /path/to/pi-hub pull --ff-only"` 覆盖，
 * `label` 原样进状态/日志/客户端，手机端看到的就是真会执行的那条命令。
 * 运行时现读 settings：非 systemd 起的实例（没有 unit env）也能拿到自己的更新命令。
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [configDir] 默认取 `PI_HUB_CONFIG_DIR` / `~/.config/pi-hub`
 */
export function updateCommandOf(env = process.env, configDir = defaultConfigDir()) {
  const resolved = resolveUpdateCommand({ env, configDir });
  const custom = resolved.value;
  if (custom) {
    return { kind: "custom", command: UPDATE_SHELL, args: ["-c", custom], label: custom };
  }
  const args = [...UPDATE_COMMAND];
  return { kind: "npm", command: "npm", args, label: `npm ${args.join(" ")}` };
}

/** 403 的 `hint` 按实际更新方式给，别让 git 部署的机器照着 npm 命令做无用功。 */
export function selfUpdateHint(env = process.env, configDir = defaultConfigDir()) {
  const { kind } = updateCommandOf(env, configDir);
  if (kind === "npm") return SELF_UPDATE_HINT;
  return SELF_UPDATE_CUSTOM_HINT;
}

/** 更新目标版本语法（与 update-install.mjs 的 SAFE_TARGET_VERSION 同口径）。 */
const SAFE_TARGET_VERSION = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/;
const SAFE_TASK_ID = /^[A-Za-z0-9._-]{1,128}$/;
/** 任务状态里的版本/Web 构建值：只允许版本式标识，异常/含路径或秘密的值投影为 null。 */
const SAFE_VERSION_VALUE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,127}$/;
function safeVersionValue(value) {
  return typeof value === "string" && SAFE_VERSION_VALUE.test(value) ? value : null;
}

/** 客户端的更新任务投影：只返回冻结事实，绝不带命令/日志/主机路径/错误原文。 */
export function sanitizeUpdateRecord(record, { includeClue = true } = {}) {
  if (!record || typeof record !== "object") return null;
  const phase = PHASES.includes(record.phase) ? record.phase : (record.state ?? "unconfirmed");
  const versionsRaw = record.versions && typeof record.versions === "object" ? record.versions : {};
  const versions = {
    target: safeVersionValue(versionsRaw.target),
    installed: safeVersionValue(versionsRaw.installed),
    running: safeVersionValue(versionsRaw.running),
    webAssetsVersion: safeVersionValue(versionsRaw.webAssetsVersion),
  };
  const rbRaw = record.rollback && typeof record.rollback === "object" ? record.rollback : {};
  const rollback = {
    attempted: rbRaw.attempted === true,
    restoredVersion: safeVersionValue(rbRaw.restoredVersion),
    reasonCode: ERROR_CODES.includes(rbRaw.reasonCode) ? rbRaw.reasonCode : null,
  };
  const out = {
    id: typeof record.id === "string" && SAFE_TASK_ID.test(record.id) ? record.id : null,
    state: record.state ?? phase,
    at: typeof record.at === "string" && Number.isFinite(Date.parse(record.at)) ? record.at : null,
    phase,
    terminal: record.terminal === true,
    errorCode: ERROR_CODES.includes(record.errorCode) ? record.errorCode : (record.errorCode === null || record.errorCode === undefined ? null : "unconfirmed"),
    versions,
    restartId: typeof record.restartId === "string" && SAFE_TASK_ID.test(record.restartId) ? record.restartId : null,
    rollback,
  };
  if (includeClue) out.clientRequestId = typeof record.clientRequestId === "string" ? record.clientRequestId : null;
  return out;
}

function normalizeFactsDetail(detail = {}) {
  const out = {};
  if (PHASES.includes(detail.phase)) out.phase = detail.phase;
  if (typeof detail.terminal === "boolean") out.terminal = detail.terminal;
  if (detail.errorCode === null || ERROR_CODES.includes(detail.errorCode)) out.errorCode = detail.errorCode;
  // 未知非空错误不得被归一化清空成 null（那会把矛盾误当成功证据）；保守记为 unconfirmed。
  else if (detail.errorCode !== undefined) out.errorCode = "unconfirmed";
  if (detail.versions && typeof detail.versions === "object") {
    out.versions = {
      target: detail.versions.target ?? null,
      installed: detail.versions.installed ?? null,
      running: detail.versions.running ?? null,
      webAssetsVersion: detail.versions.webAssetsVersion ?? null,
    };
  }
  if (detail.rollback && typeof detail.rollback === "object") {
    out.rollback = {
      // 缺 attempted 不得归一化成 false；留 null 让成功证据校验拒绝缺证。
      attempted: typeof detail.rollback.attempted === "boolean" ? detail.rollback.attempted : null,
      restoredVersion: detail.rollback.restoredVersion ?? null,
      reasonCode: detail.rollback.reasonCode ?? null,
    };
  }
  if (typeof detail.restartId === "string" && SAFE_TASK_ID.test(detail.restartId)) out.restartId = detail.restartId;
  if (detail.mode === "reexec" || detail.mode === "bluegreen") out.mode = detail.mode;
  if (detail.drain && typeof detail.drain === "object") {
    out.drain = {
      drained: typeof detail.drain.drained === "boolean" ? detail.drain.drained : null,
      deferred: typeof detail.drain.deferred === "boolean" ? detail.drain.deferred : null,
    };
  }
  return out;
}

/** 成功证据必须完整且与确认的 ID/目标/Web 构建/回退/排空事实一致；矛盾或缺证一律不得报成功。 */
function successFactsConsistent(record, facts) {
  const target = typeof record?.targetVersion === "string" ? record.targetVersion : null;
  if (!target) return false;
  if (!facts || facts.phase !== "succeeded" || facts.terminal !== true) return false;
  if (facts.errorCode !== null) return false;
  if (facts.id !== undefined && facts.id !== null && facts.id !== record.id) return false;
  const v = facts.versions;
  if (!v || typeof v !== "object") return false;
  if (v.target !== target || v.installed !== target || v.running !== target) return false;
  if (typeof v.webAssetsVersion !== "string" || !v.webAssetsVersion.trim()) return false;
  const rb = facts.rollback;
  if (!rb || typeof rb !== "object") return false;
  if (rb.attempted !== false) return false;
  if (rb.restoredVersion !== null && rb.restoredVersion !== undefined) return false;
  if (rb.reasonCode !== null && rb.reasonCode !== undefined) return false;
  if (facts.drain !== undefined && facts.drain !== null) {
    if (typeof facts.drain !== "object" || facts.drain.drained !== true || facts.drain.deferred !== false) return false;
  } else if (facts.mode === "bluegreen") {
    // 蓝绿成功必须带完整排空事实；deferred/未排空/缺证都不得报成功。
    return false;
  }
  return true;
}

function claimsSuccess(record) {
  if (!record) return false;
  if (record.phase === "succeeded") return true;
  return record.terminal === true && record.phase !== "failed" && record.phase !== "rolled_back";
}

function downgradeSuccess(record) {
  return {
    ...record,
    phase: "unconfirmed",
    state: "unconfirmed",
    terminal: false,
    errorCode: "unconfirmed",
  };
}

function factsForCheck(record) {
  return {
    id: record?.id ?? null,
    phase: record?.phase ?? null,
    terminal: record?.terminal === true,
    errorCode: record?.errorCode,
    versions: record?.versions ?? null,
    rollback: record?.rollback ?? null,
    mode: record?.mode ?? null,
    drain: record?.drain ?? null,
  };
}

/** 旧版（0.93.22，无 phase/terminal）update.json 的已完成终态只有 ok/failed。 */
function isLegacyTerminalUpdate(record) {
  if (!record || typeof record !== "object") return false;
  if ("phase" in record || "terminal" in record) return false;
  return record.state === "ok" || record.state === "failed";
}

/** CONFIG_DIR 下的状态文件（全部 0600）。 */
export const STATE_FILES = Object.freeze({
  admin: "admin.json",
  restart: "restart.json",
  update: "update.json",
  interrupted: "interrupted.json",
  updateLog: "update.log",
});

/** `restart.json` / `update.json` 在读的时候允许的中间态（只有这两个会被「新进程」改写成 ready）。 */
const PENDING_STATES = new Set(["scheduled", "starting", "running"]);

/** 带 `hint` 的 HttpError：403 门禁要给主机侧可复制的命令，不只是一个错误码。 */
function httpErrorWithHint(status, message, code, hint = null) {
  const err = new HttpError(status, message, code);
  if (hint) err.hint = hint;
  return err;
}

export function statePath(configDir, file) {
  return path.join(configDir, file);
}

export function readState(configDir, file) {
  try {
    return JSON.parse(fs.readFileSync(statePath(configDir, file), "utf8"));
  } catch {
    return null;
  }
}

/** 写状态文件（0600；目录 0700）。写失败只返回 false：运维面不该因为写不了盘就 500。 */
export function writeState(configDir, file, value) {
  const target = statePath(configDir, file);
  try {
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(target, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    try {
      fs.chmodSync(target, 0o600);
    } catch {
      // 老文件由别的用户/模式创建时 chmod 可能失败：内容已写进去，不在这里放大成错误。
    }
    return true;
  } catch {
    return false;
  }
}

/** 日志文件最后 N 个字符（update.log 的尾巴；读不到给 null）。 */
export function readLogTail(file, maxChars = LOG_TAIL_CHARS) {
  try {
    const text = fs.readFileSync(file, "utf8");
    return text.length > maxChars ? text.slice(-maxChars) : text;
  } catch {
    return null;
  }
}

/** 重启意图文件：CLI 在发信号前写，hub 在 SIGTERM 时读；新进程消费后删。 */
export const RESTART_INTENT_FILE = "restart-intent.json";
/** 意图/快照的有效期：超过 10 min 的重启不再自动拉会话（避免隔夜 start 复活旧会话）。 */
export const RESTART_RESUME_MAX_AGE_MS = 10 * 60 * 1000;

/** 读重启意图；坏文件/不存在一律 null（不阻止重启）。 */
export function readRestartIntent(configDir) {
  const file = path.join(configDir, RESTART_INTENT_FILE);
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!data || typeof data !== "object") return null;
    if (data.version !== 1) return null;
    if (!Number.isFinite(Date.parse(data.at ?? ""))) return null;
    return data;
  } catch {
    return null;
  }
}

/**
 * 写重启意图（CLI 与 admin 走同一格式）：`{version:1, at, pid, source, resume?, resumeSessions?, resumePrompts?}`。
 * `resumeSessions`（只增，重启控制台）：显式白名单 = 新进程只重建这些会话（`[]` = 一个都不重建）；
 * 不给/非数组 = 全部可重建会话。`resumePrompts` = 可选 per-session 继续提示覆盖。
 */
export function writeRestartIntent(configDir, { source = "cli", resume = null, resumeSessions = null, resumePrompts = null, now = Date.now() } = {}) {
  const file = path.join(configDir, RESTART_INTENT_FILE);
  const payload = { version: 1, at: new Date(now).toISOString(), pid: process.pid, source };
  if (typeof resume === "boolean") payload.resume = resume;
  const ids = normalizeResumeSessions(resumeSessions);
  if (ids !== null) payload.resumeSessions = ids;
  const prompts = normalizeResumePrompts(resumePrompts);
  if (prompts !== null) payload.resumePrompts = prompts;
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
  return payload;
}

/** 请求里的继续提示单条上限（字符）：客户端输入框溢出保护，服务端只夹不拒。 */
export const CONTINUE_PROMPT_MAX = 4000;

/**
 * 会话重建选择白名单：`undefined/null` ⇒ null（= 全部，沿用旧行为）；
 * 非数组/元素非字符串 ⇒ 抛 400 `invalid_resume_selection`（不静默吞掉客户端错误）；
 * 数组（含空数组）⇒ trim/去重后的 id 列表（空数组 = 明确一个都不重建）。
 */
export function normalizeResumeSessions(value) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) {
    throw new HttpError(400, "resumeSessions must be an array of session ids", "invalid_resume_selection");
  }
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) {
      throw new HttpError(400, "resumeSessions must contain non-empty strings", "invalid_resume_selection");
    }
    const id = item.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length > 500) {
      throw new HttpError(400, "resumeSessions has too many entries (max 500)", "invalid_resume_selection");
    }
  }
  return out;
}

/**
 * per-session 继续提示覆盖：`undefined/null` ⇒ null；非纯对象/值为非字符串 ⇒ 400
 * `invalid_resume_selection`；值 trim 后为空视为没给；超长夹到 CONTINUE_PROMPT_MAX。
 */
export function normalizeResumePrompts(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "resumePrompts must be an object of sessionId -> prompt", "invalid_resume_selection");
  }
  const out = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw !== "string") {
      throw new HttpError(400, "resumePrompts values must be strings", "invalid_resume_selection");
    }
    const id = String(key).trim();
    const text = raw.trim();
    if (!id || !text) continue;
    out[id] = text.length > CONTINUE_PROMPT_MAX ? text.slice(0, CONTINUE_PROMPT_MAX) : text;
  }
  return Object.keys(out).length ? out : null;
}

/** 删重启意图（消费完成 / 重启失败回滚）；不存在也算成功。 */
export function clearRestartIntent(configDir) {
  try {
    fs.unlinkSync(path.join(configDir, RESTART_INTENT_FILE));
    return true;
  } catch {
    return false;
  }
}

/** 意图是否仍然新鲜（≤10 min）。 */
export function restartIntentFresh(intent, { now = Date.now() } = {}) {
  if (!intent) return false;
  const at = Date.parse(intent.at ?? "");
  return Number.isFinite(at) && now - at <= RESTART_RESUME_MAX_AGE_MS && now >= at - 60_000;
}

/** 读运行中进程自己的安装版本（package.json.version）；读不到 null。 */
export function readPackageVersion(pkgJsonPath) {
  try {
    const data = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
    return typeof data.version === "string" && data.version ? data.version : null;
  } catch {
    return null;
  }
}

/**
 * 读 web 构建产物的版本：root 可能是 `web/dist`（pickWebRoot 命中）也可能是 `web/`（dev）。
 * 无 dist / 坏 .build.json → null。
 */
export function readWebAssetsVersion(root) {
  if (!root) return null;
  const candidates = [path.join(root, ".build.json"), path.join(root, "dist", ".build.json")];
  for (const file of candidates) {
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      if (typeof data.version === "string" && data.version) return data.version;
    } catch {
      // 下一个候选
    }
  }
  return null;
}

/** K1 的纯度判定（纯函数，测试直接断言）：任一无值 → false（不制造假警）。 */
export function versionSkewInfo({ version = null, installedVersion = null, assetsAtBoot = null, assetsNow = null } = {}) {
  return {
    versionSkew: Boolean(version && installedVersion && version !== installedVersion),
    webAssetsSkew: Boolean(assetsAtBoot && assetsNow && assetsAtBoot !== assetsNow),
  };
}

/**
 * K1 版本错配快照（唯一实现）：`/v1/health` 与 `/v1/admin/status.service` 共用，
 * 杜绝同名同义的 `versionSkew` / `webAssetsVersion` / `webAssetsSkew` 两个端点各算一份。
 * `assetsAtBoot` / `assetsNow` 由调用方注入（server.mjs 持有 web 资产版本的 5 s 缓存）。
 */
export function versionSkewSnapshot({ version = null, installedVersion = null, assetsAtBoot = null, assetsNow = null } = {}) {
  const skew = versionSkewInfo({ version, installedVersion, assetsAtBoot, assetsNow });
  return {
    installedVersion,
    versionSkew: skew.versionSkew,
    webAssetsVersion: assetsNow ?? null,
    webAssetsSkew: skew.webAssetsSkew,
  };
}

/** `admin.json`：目前只有 `resumeAfterRestart` 一项（legacy）。未给值返 `null`（不冒充显式 false）。 */
export function readAdminSettings(configDir) {
  const raw = readState(configDir, STATE_FILES.admin) ?? {};
  return { resumeAfterRestart: typeof raw.resumeAfterRestart === "boolean" ? raw.resumeAfterRestart : null };
}

export function writeAdminSettings(configDir, { resumeAfterRestart }) {
  const settings = { resumeAfterRestart: resumeAfterRestart === true };
  writeState(configDir, STATE_FILES.admin, settings);
  return settings;
}

/**
 * `systemctl --user show` 的输出 → 归属判定：这个 unit 现在是不是**指着当前进程**。
 * 只有 loaded + active + `MainPID === process.pid` 才算「我是它」，其余一律不算。
 */
export function parseSystemdOwnership(text, { mainPid = process.pid } = {}) {
  const props = {};
  for (const line of String(text ?? "").split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) props[line.slice(0, i)] = line.slice(i + 1).trim();
  }
  const pid = Number(props.MainPID ?? 0) || null;
  const loadState = props.LoadState ?? null;
  const activeState = props.ActiveState ?? null;
  const owned = loadState === "loaded" && activeState === "active" && pid === Number(mainPid);
  return { owned, mainPid: pid, loadState, activeState };
}

/**
 * 重启实现怎么选（纯函数，探测结果由调用方给出）：
 *   · `PI_HUB_NO_SYSTEMD=1` → 一律 reexec（与 cli-control.mjs 的 start/stop 同一约定）；
 *   · 没有 `INVOCATION_ID` / `SYSTEMD_EXEC_PID` → reexec（不是 systemd 起的）；
 *   · 有那两个 env **也只是「可能」**：从 systemd 会话继承 env 的手工 hub 也会命中。
 *     只有该 unit 真 loaded/active 且 MainPID 就是当前进程（`ownership.owned`）才走 systemd。
 * 走 systemd 的意义：`systemctl --user restart` 一次停干净整个 cgroup（unit 语义不变）；
 * 误判的代价是「去重启一个不是自己的 unit」——所以这里必须保守。
 */
export function restartModeOf(env = process.env, ownership = null) {
  if (env.PI_HUB_NO_SYSTEMD === "1") return "reexec";
  if (!(env.INVOCATION_ID || env.SYSTEMD_EXEC_PID)) return "reexec";
  return ownership?.owned === true ? "systemd" : "reexec";
}

/** 可覆盖的 unit 名（默认 `pi-hub`，容器/多实例可以各用各的）。 */
export function systemdUnitOf(env = process.env) {
  return env.PI_HUB_SYSTEMD_UNIT || "pi-hub";
}

/**
 * 问 systemd「这个 unit 的 MainPID 是谁」。失败/超时/解析不了都只是 `owned:false`
 * （**绝不**让探测失败变成重启失败：盲选 systemd 才是真正的错）。
 */
export async function detectSystemdOwnership({
  unit,
  env = process.env,
  runner = runCommand,
  timeout = SYSTEMD_PROBE_TIMEOUT_MS,
  pid = process.pid,
} = {}) {
  let out;
  try {
    out = await runner("systemctl", ["--user", "show", unit, "-p", "MainPID,LoadState,ActiveState"], { timeout, env });
  } catch (err) {
    return { owned: false, reason: `systemctl show 探测失败：${String(err?.message ?? err).slice(0, 160)}` };
  }
  if (!out?.ok) {
    const detail = String(out?.stderr || out?.stdout || `exit ${out?.code ?? "?"}`).trim().split("\n")[0];
    return { owned: false, reason: `systemctl show 失败：${detail.slice(0, 160)}` };
  }
  const parsed = parseSystemdOwnership(out.stdout, { mainPid: pid });
  return {
    ...parsed,
    reason: parsed.owned
      ? null
      : `unit ${unit}.service 不指向本进程（MainPID=${parsed.mainPid ?? "?"}，${parsed.loadState ?? "?"}/${parsed.activeState ?? "?"}）`,
  };
}

/**
 * live 会话快照 → `interrupted.json` 的条目（只记重建 idle 会话所需的最小集合）。
 * 跳过空会话（无首条提问/无名字且没在生成）：刚建未发过话的会话不该被重启恢复成「活跃会话」。
 */
export function snapshotLiveSessions(registry, { at = new Date().toISOString() } = {}) {
  return (registry.list?.() ?? []).filter(isMeaningfulLiveSession).map((session) => ({
    sessionId: session.id,
    title: session.name ?? session.firstUserText ?? null,
    cwd: session.cwd ?? null,
    sessionFile: session.sessionFile ?? null,
    wasStreaming: session.isStreaming === true,
    at,
  }));
}

/**
 * 单个 live 会话「能不能在重启后被重建」的判据（与 `planResume` 同一套口径，供控制台预览用）：
 * 返回 null = 可重建；否则返回跳过原因（no_cwd / no_session_file / empty / inactive）。
 */
export function resumeEligibility(row, { inactiveIds = new Set() } = {}) {
  if (!row?.id && !row?.sessionId) return "invalid_snapshot";
  const id = row.id ?? row.sessionId;
  if (!row.cwd) return "no_cwd";
  if (!row.sessionFile) return "no_session_file";
  const empty = row.empty === true || (!row.wasStreaming && !row.title && !row.name);
  if (empty) return "empty";
  if (inactiveIds instanceof Set && inactiveIds.has(id)) return "inactive";
  return null;
}

/**
 * 本次重启/更新是否恢复会话（dispatch-r17）：请求里的 `resume` > `settings.json` >
 * `PI_HUB_RESUME_AFTER_RESTART` > legacy `admin.json` > 默认 `true`。显式 false 仍生效。
 */
function resolveResumeFlag(resume, { settings, env, configDir }) {
  if (typeof resume === "boolean") return resume;
  const resolved = resolveResumeAfterRestart({ env, configDir });
  if (resolved.value !== null) return resolved.value;
  if (typeof settings?.resumeAfterRestart === "boolean") return settings.resumeAfterRestart;
  return DEFAULT_RESUME_AFTER_RESTART;
}

/**
 * 重启后要不要恢复：`settings.json` > `PI_HUB_RESUME_AFTER_RESTART` > legacy `admin.json`，
 * 另外显式请求里的 `resume`（`pendingRestart.resume`）最优先。三源都未给值默认 `true`
 * （dispatch-r17）；显式 false 仍不恢复。
 */
export function resumeEnabled({ settings = {}, env = process.env, pendingRestart = null, configDir = null } = {}) {
  if (pendingRestart && typeof pendingRestart.resume === "boolean") return pendingRestart.resume;
  return resolveResumeFlag(undefined, { settings, env, configDir: configDir ?? defaultConfigDir() });
}

/**
 * 恢复计划（纯函数，不 spawn）：只决定「哪些快照值得试一次」。
 * 没有 `sessionFile` 的快照重建不出会话（没有历史文件就没有会话），直接 skipped。
 * 已被用户标记不活跃的会话（`sessions-inactive.json`，dispatch-r12 §1.1）跳过 `reason=inactive`
 *（`inactiveIds` 显式传入优先；否则按 `configDir` 现读状态文件）。
 * 关着恢复时返回空计划 —— 任何情况下都不会有会话被拉起来。
 */
export function planResume({ interrupted = [], enabled = false, configDir = null, inactiveIds = null } = {}) {
  const marked =
    inactiveIds instanceof Set
      ? inactiveIds
      : configDir
        ? new Set(readSessionInactiveState(path.join(configDir, SESSIONS_INACTIVE_FILE)).inactive.keys())
        : new Set();
  const candidates = [];
  const skipped = [];
  for (const row of interrupted ?? []) {
    if (!row?.sessionId) {
      skipped.push({ sessionId: null, reason: "invalid_snapshot" });
      continue;
    }
    // 重启控制台显式取消勾选（只重建选中的）：不 open、不投继续提示。
    if (row.resumeSelected === false) {
      skipped.push({ sessionId: row.sessionId, reason: "deselected" });
      continue;
    }
    if (!row.cwd) {
      skipped.push({ sessionId: row.sessionId, reason: "no_cwd" });
      continue;
    }
    if (!row.sessionFile) {
      skipped.push({ sessionId: row.sessionId, reason: "no_session_file" });
      continue;
    }
    // 旧版快照（没有 empty 字段）按同一内容口径兜底：无标题、未生成 ⇒ 空会话不恢复。
    const empty = row.empty === true || (!row.wasStreaming && !row.title && !row.name);
    if (empty) {
      skipped.push({ sessionId: row.sessionId, reason: "empty" });
      continue;
    }
    if (marked.has(typeof row.sessionId === "string" ? row.sessionId.trim() : row.sessionId)) {
      skipped.push({ sessionId: row.sessionId, reason: "inactive" });
      continue;
    }
    const candidate = { id: row.sessionId, cwd: row.cwd, name: row.title ?? null, sessionFile: row.sessionFile };
    if (typeof row.prompt === "string" && row.prompt.trim()) candidate.continuePrompt = row.prompt.trim();
    // 子代理交接透传（additive）：采集清单与状态机随候选行进 applyResume。
    if (Array.isArray(row.interruptedSubagents)) candidate.interruptedSubagents = row.interruptedSubagents;
    if (typeof row.interruptedSubagentsCapturedAt === "string") candidate.interruptedSubagentsCapturedAt = row.interruptedSubagentsCapturedAt;
    if (row.subagentHandoff && typeof row.subagentHandoff === "object") candidate.subagentHandoff = { ...row.subagentHandoff };
    candidates.push(candidate);
  }
  if (!enabled) return { enabled: false, candidates: [], skipped };
  return { enabled: true, candidates, skipped };
}

/** 打开失败的稳定分类（锁冲突 / 文件缺失 / 超过 MAX_LIVE / 权限）。 */
export function resumeSkipReason(err) {
  const code = err?.code ?? null;
  const text = String(err?.message ?? "");
  if (code === "too_many_live") return "too_many_live";
  if (code === "session_locked") return "lock_conflict";
  if (code === "ENOENT" || code === "file_not_found" || /no such file/i.test(text)) return "file_missing";
  if (code === "EACCES" || code === "EPERM") return "permission_denied";
  return "open_failed";
}

/** 重启重建后投给会话的「继续」系统提示（文案冻结，带 notifyTag 供 web/android 收成系统条）。 */
export const RESTART_RESUME_PROMPT =
  "【pi:restart:resume】hub 重启/更新打断了上一轮执行，正在运行的子代理也被中断；会话已重建，请检查盘上最新进度/未提交改动并继续未完成的工作，未完成的子代理请重新派发，已收口的简述结论即可。";
/** 「继续」提示单条投递上限：慢会话不能把其余会话的重建拖住。 */
export const CONTINUE_PROMPT_TIMEOUT_MS = 5000;
function withTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`prompt timeout after ${ms} ms`);
      err.isPromptTimeout = true;
      reject(err);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * 落地恢复计划：`registry.open()` 重建 idle 会话；成功的会话再投**一条**「继续」系统提示。
 * 走的就是交互式打开会话那条路径，所以与手动打开行为一致（同一份 `registry.open`、
 * 同一份 owner 指针判定）。open 失败只记 `skipped + reason`；prompt 失败/超时只记
 * `continueSkipped`，不影响 resumed 计数，也不拖垮其它会话。同一个快照里已通知过的
 * sessionId 第二次不重投（幂等）。
 */
export async function applyResume({
  candidates = [],
  registry,
  log = () => {},
  alreadyNotified = new Set(),
  continueTimeoutMs = CONTINUE_PROMPT_TIMEOUT_MS,
}) {
  const resumed = [];
  const skipped = [];
  const continued = [];
  const continueSkipped = [];
  const seen = new Set();
  for (const item of candidates) {
    if (!item?.id || seen.has(item.id)) continue;
    seen.add(item.id);
    let session;
    try {
      session = await registry.open(item);
      resumed.push(item.id);
      log("resume session", item.id);
    } catch (err) {
      const reason = resumeSkipReason(err);
      skipped.push({ sessionId: item.id, reason, message: String(err?.message ?? err).slice(0, 200) });
      log("resume skipped", item.id, reason);
      continue;
    }
    if (alreadyNotified.has(item.id)) {
      continueSkipped.push({ sessionId: item.id, reason: "already_notified" });
      log("resume continue skipped", item.id, "already_notified");
      continue;
    }
    if (typeof session?.command !== "function") {
      continueSkipped.push({ sessionId: item.id, reason: "no_command" });
      log("resume continue skipped", item.id, "no_command");
      continue;
    }
    try {
      const custom = typeof item.continuePrompt === "string" && item.continuePrompt.trim() ? item.continuePrompt.trim() : null;
      // 去插件化后不再采集/拼接子代理清单：自定义 prompt 逐字不动，默认文案直接用冻结基文案。
      const message = custom ?? RESTART_RESUME_PROMPT;
      await withTimeout(
        Promise.resolve(session.command("prompt", { message }, { timeoutMs: continueTimeoutMs })),
        continueTimeoutMs,
      );
      continued.push(item.id);
      log("resume continue sent", item.id);
    } catch (err) {
      const msg = String(err?.message ?? err);
      const reason = err?.isPromptTimeout === true || /timeout after \d+ ms|timeout waiting/i.test(msg) ? "prompt_timeout" : "prompt_failed";
      continueSkipped.push({ sessionId: item.id, reason, message: msg.slice(0, 200) });
      log("resume continue skipped", item.id, reason, msg.slice(0, 120));
    }
  }
  return { resumed, skipped, continued, continueSkipped };
}

/** `{inProgress, last}` 的 last 只留客户端真正用的三个字段。 */
function lastSummary(record) {
  if (!record) return null;
  return { id: record.id ?? null, state: record.state ?? null, at: record.at ?? null };
}

/**
 * 运维面的单例：所有落盘路径 / 调度口径都收在这里，`server.mjs` 只负责鉴权与薄接线。
 * 依赖全部可注入（registry / spawn / 退出回调），所以 `test/admin.mjs` 不需要真的重启进程。
 */
export class AdminControl {
  /**
   * @param {object} opts
   *   `configDir` 状态目录（PI_HUB_CONFIG_DIR）
   *   `registry`  真实 Registry 或测试替身（只需要 `list()` / `open()`）
   *   `boundAddress()` 真实绑定值（reexec 要把同一个端口接回来）
   *   `exitSoon()` 重启已 spawn：调用方安排「关服务 + 退出」（测试注入空函数）
   *   `spawnImpl` 只给测试注入（默认 `child_process.spawn`）
   */
  constructor({
    configDir,
    registry,
    version,
    startedAt = new Date().toISOString(),
    log = () => {},
    env = process.env,
    now = () => Date.now(),
    spawnImpl = spawn,
    runner = runCommand,
    boundAddress = () => ({}),
    exitSoon = () => {},
    versionSkewProvider = null,
    entry = null,
    installableProvider = null,
    runHotUpdateImpl = null,
    canSwitch = null,
    acquireWriteFence = null,
    hotUpdateHooks = null,
    hotUpdateOptions = null,
    resumeRecheckIntervalMs = null,
    resumeRecheckMaxAttempts = null,
    resumeRecheckMaxMs = null,
  } = {}) {
    this.configDir = configDir;
    this.registry = registry;
    this.version = version;
    this.startedAt = startedAt;
    this.log = log;
    this.env = env;
    this.now = now;
    this.spawnImpl = spawnImpl;
    this.runner = runner;
    this.boundAddress = boundAddress;
    this.exitSoon = exitSoon;
    // server 注入 K1 快照（与 /v1/health 同一实现）；测试/独立构造时回落到「仅进程 vs 磁盘版本」
    // （无 web 资产读数 ⇒ webAssetsVersion=null / webAssetsSkew=false，不造假警）。
    this.versionSkewProvider = versionSkewProvider;
    this.restartInProgress = false;
    this.updateInProgress = false;
    /** systemd 归属探测结果（MainPID 在一个进程生命周期内不变，探一次就够）。 */
    this.systemdOwnership = null;
    /** 最近一次 spawn 起来的更新子进程（超时/退出回调要用）。 */
    this.updateChild = null;
    /**
     * live 会话明细提供者（server 注入带 liveness / inactive / preview 的行；缺省由 registry.list() 兜底）。
     * 只读；控制台展示用，不影响重启快照口径。
     */
    this.liveSessionProvider = null;
    /** 最近一次 `POST /v1/doctor` 的重跑结果（诊断屏只读走缓存，DESIGN §3.2.2）。 */
    this.lastDoctor = null;
    /** 注入诊断只读字段（server 有 registry / autoStatus 退役常量；测试缺省为 null）。 */
    this.autoStatusProvider = null;
    this.unknownEventsProvider = null;
    /** systemd 归属探测时刻（service.systemdAt 的新鲜度提示）：只在实际探测时更新（复核 P2-2）。 */
    this.systemdProbedAt = null;
    /** HU-1 更新任务：真实切换/写入栅栏/精确版本源只由主机注入，HTTP 不能传入命令/路径/runner。 */
    this.entry = entry;
    this.installableProvider = installableProvider;
    this.runHotUpdateImpl = runHotUpdateImpl;
    this.canSwitchHook = canSwitch;
    this.acquireWriteFenceHook = acquireWriteFence;
    this.hotUpdateHooks = hotUpdateHooks ?? {};
    this.hotUpdateOptions = hotUpdateOptions ?? {};
    this.currentUpdateId = null;
    /** HU-R：原单在忙态解除后的有界、可取消再检查（进程内定时器 + 生命周期入口续办）。 */
    const envPositiveInt = (name, fallback) => {
      const n = Number.parseInt(this.env?.[name] ?? "", 10);
      return Number.isInteger(n) && n > 0 ? n : fallback;
    };
    const pickInt = (value, fallback) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Math.floor(Number(value)) : fallback);
    this.updateResumeIntervalMs = pickInt(resumeRecheckIntervalMs, envPositiveInt("PI_HUB_UPDATE_RESUME_INTERVAL_MS", 1500));
    this.updateResumeMaxAttempts = pickInt(resumeRecheckMaxAttempts, envPositiveInt("PI_HUB_UPDATE_RESUME_MAX_ATTEMPTS", 1200));
    this.updateResumeMaxMs = pickInt(resumeRecheckMaxMs, envPositiveInt("PI_HUB_UPDATE_RESUME_MAX_MS", 30 * 60 * 1000));
    this.updateResume = { active: false, closed: false, id: null, timer: null, attempts: 0, deadline: 0, generation: 0 };
  }

  /** 只读（非 operator）诊断里的 doctor 缓存脱敏（复核 P2-1）：剥掉会话目录/会话文件等主机路径。 */
  redactedDoctor() {
    const doctor = this.lastDoctor;
    if (!doctor || typeof doctor !== "object") return doctor ?? null;
    const stripPaths = (row) => {
      if (!row || typeof row !== "object") return row;
      const { path: _path, sessionFile: _sessionFile, ...rest } = row;
      // 错误字符串可能带绝对路径：脱敏时只留占位说明（排障细节限 operator）。
      if (typeof rest.error === "string") rest.error = "redacted";
      return rest;
    };
    return {
      ...doctor,
      sessionsDir: stripPaths(doctor.sessionsDir),
      pi: stripPaths(doctor.pi),
      models: stripPaths(doctor.models),
    };
  }

  /** `GET /v1/admin/diagnostics`（只读；`operator=false` 时剥离 logTail/paths/配置文件路径，DESIGN §3.2.2 + Q6）。 */
  async diagnostics({ logBytes = DIAG_LOG_DEFAULT_BYTES, operator = true } = {}) {
    const rawBytes = Number(logBytes);
    const bytes = Math.min(
      Math.max(Number.isFinite(rawBytes) && rawBytes > 0 ? Math.floor(rawBytes) : DIAG_LOG_DEFAULT_BYTES, 1),
      DIAG_LOG_MAX_BYTES,
    );
    const configRows = deploymentConfigRows({ env: this.env, configDir: this.configDir });
    const maxLive = resolveMaxLive({ env: this.env, configDir: this.configDir });
    configRows.push({ key: "maxLive", value: maxLive.value, source: maxLive.source, file: maxLive.file });
    const logFile = path.join(this.configDir, "hub.log");
    const service = await this.serviceView();
    const isOperator = operator === true;
    return {
      ok: true,
      at: new Date().toISOString(),
      operator: isOperator,
      ...(isOperator ? {} : { redacted: true }),
      config: configRows.map((row) => ({ key: row.key, value: row.value, source: row.source, ...(isOperator ? { file: row.file ?? null } : {}) })),
      paths: isOperator
        ? { configDir: this.configDir, sessionsDir: SESSIONS_DIR, agentDir: AGENT_DIR, logFile }
        : null,
      logTail: isOperator ? readLogTailBytes(logFile, bytes) : null,
      doctor: isOperator ? this.lastDoctor : this.redactedDoctor(),
      systemd: service.systemd,
      systemdAt: service.systemdAt,
      autoStatus: this.autoStatusProvider ? this.autoStatusProvider() : null,
      unknownEvents: this.unknownEventsProvider ? this.unknownEventsProvider() : null,
    };
  }

  /** 服务状态投影（DESIGN §2.3）：全部现算，不落盘；systemd 复用归属探测缓存（不每请求现探）。 */
  async serviceView() {
    const mode = await this.restartMode();
    const own = this.systemdOwnership;
    const systemd =
      own && (own.mainPid != null || own.loadState != null || own.activeState != null)
        ? {
            active: own.loadState === "loaded" && own.activeState === "active",
            sub: own.activeState ?? null,
            mainPid: own.mainPid ?? null,
            since: null,
            nRestarts: null,
          }
        : null;
    const installedVersion = readPackageVersion(SELF_PKG);
    const versionInfo = this.versionSkewProvider
      ? this.versionSkewProvider()
      : versionSkewSnapshot({ version: this.version, installedVersion });
    return {
      running: true,
      pid: process.pid,
      startedAt: this.startedAt,
      version: this.version,
      installedVersion: versionInfo.installedVersion,
      versionSkew: versionInfo.versionSkew,
      webAssetsVersion: versionInfo.webAssetsVersion,
      webAssetsSkew: versionInfo.webAssetsSkew,
      listen: typeof this.boundAddress === "function" ? this.boundAddress() : null,
      mode,
      restartable: true,
      modeReason: this.systemdOwnership?.reason ?? null,
      systemd,
      systemdAt: systemd ? this.systemdProbedAt : null,
    };
  }

  /** 会话级「不活跃」标记集合（与 planResume 同源）。 */
  inactiveIds() {
    try {
      return new Set(readSessionInactiveState(path.join(this.configDir, SESSIONS_INACTIVE_FILE)).inactive.keys());
    } catch {
      return new Set();
    }
  }

  /**
   * 重启控制台的数据源：每个 live 会话的内容摘要 / 工作区 / pid / 判活 / 是否可重建 + 跳过原因。
   * 含空会话（`meaningful:false`），让用户看见「这些也会被打断，但重建不了」。
   */
  liveSessionDetails() {
    const rows = this.liveSessionProvider ? this.liveSessionProvider() : (this.registry.list?.() ?? []);
    const inactiveIds = this.inactiveIds();
    const out = [];
    for (const row of rows ?? []) {
      if (!row || typeof row.id !== "string" || !row.id) continue;
      const title = row.name ?? row.firstUserText ?? null;
      const sessionFile = row.sessionFile ?? row.session?.sessionFile ?? null;
      const skip = resumeEligibility(
        {
          id: row.id,
          cwd: row.cwd ?? null,
          sessionFile,
          name: row.name ?? null,
          title,
          wasStreaming: row.isStreaming === true || row.streaming === true,
        },
        { inactiveIds },
      );
      const inactive = row.inactive === true || inactiveIds.has(row.id);
      const meaningful = row.meaningful ?? isMeaningfulLiveSession(row);
      // 唯一投影（DESIGN §2.2）：live 行的 liveness/parked/presence/work/owner 全由 deriveSessionState 导出。
      const state = deriveSessionState({
        id: row.id,
        live: true,
        attached: row.sessionAttached === true || row.presence === "attached",
        working: row.work === WORK.working || (row.work == null && (row.liveness === "active" || row.isStreaming === true)),
        parked: row.parked === true || (row.parked == null && row.liveness === "parked"),
        inactive,
        handedOffTo: row.handedOffTo ?? null,
        cwd: row.cwd ?? null,
        sessionFile,
        meaningful,
      });
      out.push({
        id: row.id,
        title,
        preview: row.preview ?? row.firstUserText ?? null,
        cwd: row.cwd ?? null,
        pid: Number.isInteger(row.pid) && row.pid > 0 ? row.pid : null,
        streaming: row.isStreaming === true || row.streaming === true,
        liveness: state.liveness,
        inactive,
        meaningful,
        resumeEligible: skip === null,
        resumeSkipReason: skip,
        // 只增（session-ops-panel-r1 Phase 1）：SessionView 权威字段（旧字段逐字段保留）。
        presence: state.presence,
        work: state.work,
        owner: state.owner,
        externalOwnerAlive: state.externalOwnerAlive,
        handedOffTo: state.handedOffTo,
        parked: state.parked,
        revivable: state.revivable,
        revivableReason: state.revivableReason,
      });
    }
    return out;
  }

  /**
   * 自更新的命令口径（settings.json > env > npm 默认；每次现读，改完不用重启）。
   * 状态与真正的 spawn 共用这一份，客户端看到的 label 就是真会执行的命令。
   */
  get updateCommand() {
    return updateCommandOf(this.env, this.configDir);
  }

  /** 自更新命令的来源（`settings` / `env` / `default`），运维卡上告诉用户「改哪里」。 */
  get updateCommandSource() {
    return resolveUpdateCommand({ env: this.env, configDir: this.configDir }).source;
  }

  /** 自更新开关（settings.allowSelfUpdate > `PI_HUB_ALLOW_SELF_UPDATE` > 默认 true）。 */
  selfUpdateEnabled() {
    return resolveAllowSelfUpdate({ env: this.env, configDir: this.configDir }).value;
  }

  read(file) {
    return readState(this.configDir, file);
  }

  write(file, value) {
    return writeState(this.configDir, file, value);
  }

  get settings() {
    return readAdminSettings(this.configDir);
  }

  /** `interrupted.json` 的条目（数组或 `{at, reason, sessions}` 两种形状都吃）。 */
  interruptedRows() {
    const snapshot = this.read(STATE_FILES.interrupted);
    const rows = Array.isArray(snapshot) ? snapshot : (snapshot?.sessions ?? []);
    return rows.map((row) => ({
      sessionId: row?.sessionId ?? null,
      title: row?.title ?? null,
      cwd: row?.cwd ?? null,
      wasStreaming: row?.wasStreaming === true,
      at: row?.at ?? null,
      resumed: row?.resumed === true,
      continueNotified: row?.continueNotified === true,
      resumeSelected: row?.resumeSelected !== false,
      prompt: typeof row?.prompt === "string" && row.prompt.trim() ? row.prompt.trim() : null,
      reason: row?.reason ?? null,
      // 只增透传（P4 客户端可见的前置，不新开端点）：采集到的子代理清单与状态机。
      interruptedSubagents: Array.isArray(row?.interruptedSubagents) ? row.interruptedSubagents : [],
      interruptedSubagentsTotal: Number.isInteger(row?.interruptedSubagentsTotal) ? row.interruptedSubagentsTotal : 0,
      interruptedSubagentsTruncated: row?.interruptedSubagentsTruncated === true,
      interruptedSubagentsCapHit: row?.interruptedSubagentsCapHit === true,
      subagentHandoff: row?.subagentHandoff && typeof row.subagentHandoff === "object" ? row.subagentHandoff : null,
    }));
  }

  interruptedCount() {
    return this.interruptedRows().length;
  }

  /**
   * 本次重启会走哪条路（`systemd` / `reexec`）。带一次 systemd 归属探测并缓存结果：
   * 客户端在运维卡上看到的 mode 与真按下重启时用的 mode 必须是同一个。
   */
  async restartMode() {
    if (this.systemdOwnership === null) {
      if (this.env.PI_HUB_NO_SYSTEMD === "1" || !frozenEnabled("systemdInstall", this.env)) {
        // T5 冻结：绝不调 systemctl --user restart 共享 user 服务；统一回 reexec（旧行为需显式解冻）。
        this.systemdOwnership = { owned: false, reason: "systemd_frozen" };
      } else if (!(this.env.INVOCATION_ID || this.env.SYSTEMD_EXEC_PID)) {
        this.systemdOwnership = { owned: false, reason: "no_systemd_env" };
      } else {
        this.systemdOwnership = await detectSystemdOwnership({
          unit: systemdUnitOf(this.env),
          env: this.env,
          runner: this.runner,
        });
      }
      // 复核 P2-2：`systemdAt` 是「真探测时刻」的新鲜度字段，缓存命中不刷新它。
      this.systemdProbedAt = new Date().toISOString();
    }
    return restartModeOf(this.env, this.systemdOwnership);
  }

  async status({ principalKey = null, includeClues = true } = {}) {
    const settings = this.settings;
    const allow = resolveAllowSelfUpdate({ env: this.env, configDir: this.configDir });
    const canUpdate = allow.value === true;
    const allowSource = allow.source;
    const liveSessions = this.liveSessionDetails();
    const service = await this.serviceView();
    const rawLatest = this.read(STATE_FILES.update);
    const latest = rawLatest?.id ? this.#reconcileRecord(rawLatest) : null;
    const hasInitiator = Boolean(latest && typeof latest.initiatorKey === "string" && latest.initiatorKey.length > 0);
    const sameInitiator = Boolean(latest) && hasInitiator && (principalKey === null || latest.initiatorKey === principalKey);
    const last = latest && includeClues === true && sameInitiator ? sanitizeUpdateRecord(latest, { includeClue: true }) : null;
    const legacyTerminal = isLegacyTerminalUpdate(latest);
    const inProgress = this.updateInProgress || Boolean(latest && latest.terminal !== true && !legacyTerminal);
    let updateDisabledReason = null;
    if (!canUpdate) {
      updateDisabledReason = allow.corrupt
        ? "自更新已被关闭（settings.json 损坏或 allowSelfUpdate 非法）"
        : `自更新已被关闭（settings.json 的 allowSelfUpdate=false 或 PI_HUB_ALLOW_SELF_UPDATE=0；当前来源 ${allowSource}）`;
    }
    return {
      ok: true,
      version: this.version,
      startedAt: this.startedAt,
      pid: process.pid,
      mode: service.mode,
      modeReason: this.systemdOwnership?.reason ?? null,
      canRestart: true,
      canUpdate,
      updateDisabledReason,
      // 状态与拒绝提示不暴露主机自定义命令/路径/秘密：默认 npm 口径可公开，自定义只显示类别。
      updateMethod: this.updateCommand.kind === "npm" ? `npm ${UPDATE_COMMAND.join(" ")}` : "custom",
      updateMethodSource: this.updateCommandSource,
      updateHint: canUpdate ? null : selfUpdateHint(this.env, this.configDir),
      resumeAfterRestart: resolveResumeFlag(undefined, { settings, env: this.env, configDir: this.configDir }),
      restart: { inProgress: this.restartInProgress, last: lastSummary(this.read(STATE_FILES.restart)) },
      update: { inProgress, last },
      interrupted: this.interruptedRows(),
      // 只增字段（重启控制台）：preview/cwd/pid/liveness/inactive/meaningful/resumeEligible/resumeSkipReason。
      liveSessions,
      // 只增（session-ops-panel-r1 Phase 1，DESIGN §2.3）：服务状态投影 + SessionView 聚合计数 + 操作能力。
      service,
      counts: aggregateSessionCounts(liveSessions),
      canOperate: true,
    };
  }

  /**
   * 把当前 live 会话写进 `interrupted.json`（重启请求与 SIGTERM 都走这里）。
   * 恢复开关关着时快照**照样要写**：客户端靠它说「上次重启中断了 N 个会话」。
   */
  /**
   * 把当前 live 会话写进 `interrupted.json`（重启意图与 SIGTERM 都走这里）。
   * `intent` 区分「重启」与「普通停止」：只有重启意图 + ≤10 min 的快照才会被新进程恢复。
   * 开关关着时快照**照样要写**：UI 靠它说「上次中断了 N 个会话」。
   */
  captureInterrupted({ reason = "restart" } = {}) {
    const at = new Date(this.now()).toISOString();
    const intent = readRestartIntent(this.configDir);
    const fresh = restartIntentFresh(intent, { now: this.now() });
    const selection = fresh && Array.isArray(intent.resumeSessions) ? new Set(intent.resumeSessions) : null;
    const prompts = fresh && intent.resumePrompts && typeof intent.resumePrompts === "object" ? intent.resumePrompts : {};
    const sessions = snapshotLiveSessions(this.registry, { at }).map((row) => ({
      ...row,
      // 重启控制台显式勾选：不给白名单 = 全选（旧行为逐字段不变）。
      resumeSelected: selection ? selection.has(row.sessionId) : true,
      ...(prompts[row.sessionId] ? { prompt: prompts[row.sessionId] } : {}),
      // 去插件化后不再采集子代理清单：字段保留为空默认值以维持 admin-status 契约形状。
      // 不恢复重启子代理交接（D27 第 3 条）：依赖插件私有 status.json，captureSubagentHandoff/
      // recheckSubagentHandoff 保持不接线，也不再宣称「已恢复重启交接」。
      interruptedSubagents: [],
      interruptedSubagentsTotal: 0,
      interruptedSubagentsTruncated: false,
      interruptedSubagentsCapHit: false,
      interruptedSubagentsCapturedAt: at,
      subagentHandoff: null,
      resumed: false,
      reason: null,
    }));
    const payload = { at, reason, intent: fresh ? "restart" : "stop", sessions };
    if (fresh && typeof intent.resume === "boolean") payload.resume = intent.resume;
    if (fresh && Array.isArray(intent.resumeSessions)) payload.resumeSessions = intent.resumeSessions;
    this.write(STATE_FILES.interrupted, payload);
    return sessions;
  }

  /** `POST /v1/admin/settings`：持久化「重启后恢复」开关（settings.json 为准，admin.json 兼容写）。 */
  saveSettings({ resumeAfterRestart } = {}) {
    if (typeof resumeAfterRestart !== "boolean") {
      throw new HttpError(400, "resumeAfterRestart must be a boolean", "invalid_setting");
    }
    // 先写 settings.json（新真源；写失败直接报错），再镜像写 legacy admin.json。
    saveSettingsFile({ resumeAfterRestart }, this.configDir);
    writeAdminSettings(this.configDir, { resumeAfterRestart });
    return { ok: true, resumeAfterRestart };
  }

  /** `POST /v1/admin/restart`：快照 → 落盘 → spawn → 安排退出，返回 202 的正文。 */
  async scheduleRestart({ confirm, resume, reason, resumeSessions, resumePrompts } = {}) {
    if (confirm !== "restart") {
      throw new HttpError(400, 'confirm must be the literal "restart"', "invalid_confirm");
    }
    // 先校验选择白名单（坏请求不落任何状态、不碰 busy）。
    const selection = normalizeResumeSessions(resumeSessions);
    const prompts = normalizeResumePrompts(resumePrompts);
    this.#assertIdle("restart");
    const id = randomUUID();
    // 归属探测在快照之前：探测失败也只是回退 reexec，不该白写一张中断快照。
    const mode = await this.restartMode();
    const at = new Date(this.now()).toISOString();
    // 请求里没给 resume 就按持久化开关走（settings.json > env > legacy > 默认 true）。
    const resumeFlag = resolveResumeFlag(resume, { settings: this.settings, env: this.env, configDir: this.configDir });
    // 意图必须先落盘：captureInterrupted 靠它把快照标成 restart（普通 stop 不恢复）。
    writeRestartIntent(this.configDir, { source: "admin", resume: resumeFlag, resumeSessions: selection, resumePrompts: prompts, now: this.now() });
    // 先快照：spawn 之后 live 会话会开始退，那时候再取就只剩空表。
    const live = this.captureInterrupted({ reason: "restart" });
    const record = {
      id,
      state: "scheduled",
      at,
      mode,
      resume: resumeFlag,
      resumeSessions: selection,
      reason: typeof reason === "string" ? reason.slice(0, 200) : null,
      liveSessions: live.length,
      selectedSessions: live.filter((row) => row.resumeSelected !== false).length,
      pid: process.pid,
    };
    this.restartInProgress = true;
    this.write(STATE_FILES.restart, record);
    try {
      this.#spawnRestart({ id, mode });
    } catch (err) {
      this.restartInProgress = false;
      clearRestartIntent(this.configDir);
      this.write(STATE_FILES.restart, { ...record, state: "failed", error: String(err?.message ?? err).slice(0, 300) });
      throw new HttpError(500, `cannot spawn restart: ${err?.message ?? err}`, "spawn_failed");
    }
    // 响应由调用方随后写出（≤ 同一次事件循环），300 ms 后才真的关服务退出。
    this.exitSoon();
    return {
      ok: true,
      restartId: id,
      mode,
      etaMs: RESTART_ETA_MS,
      resume: resumeFlag,
      liveSessions: live.length,
      selectedSessions: record.selectedSessions,
    };
  }

  restartState(id) {
    const record = this.read(STATE_FILES.restart);
    if (!record || record.id !== id) throw new HttpError(404, `unknown restart id ${id}`, "unknown_restart_id");
    return record;
  }

  #taskPath(id) {
    return path.join(this.configDir, "hotupdate", `task-${id}.json`);
  }

  #readTaskRecord(id) {
    try {
      const data = JSON.parse(fs.readFileSync(this.#taskPath(id), "utf8"));
      return data && typeof data === "object" && !Array.isArray(data) ? data : null;
    } catch {
      return null;
    }
  }

  #writeTaskRecord(record) {
    if (!record?.id || !SAFE_TASK_ID.test(record.id)) return this.write(STATE_FILES.update, record);
    const file = this.#taskPath(record.id);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch {
      return false;
    }
    const okLatest = this.write(STATE_FILES.update, record);
    if (!okLatest) {
      try {
        fs.unlinkSync(file);
      } catch {
        // ignore cleanup failure
      }
      return false;
    }
    return true;
  }

  #loadRecord(id) {
    if (typeof id !== "string" || !SAFE_TASK_ID.test(id)) return null;
    const task = this.#readTaskRecord(id);
    if (task) return task;
    const latest = this.read(STATE_FILES.update);
    if (latest?.id === id) return latest;
    const journal = readHotUpdateJournal(this.configDir, id);
    if (!journal || typeof journal !== "object" || Array.isArray(journal)) return null;
    const facts = normalizeFactsDetail(journal);
    const phase = facts.phase ?? "unconfirmed";
    return {
      id,
      at: typeof journal.at === "string" ? journal.at : null,
      state: phase,
      phase,
      terminal: facts.terminal === true,
      errorCode: "errorCode" in facts ? facts.errorCode : null,
      versions: facts.versions ?? {},
      rollback: facts.rollback ?? {},
      restartId: facts.restartId ?? null,
      mode: facts.mode ?? null,
      drain: facts.drain ?? null,
      // journal 没有发起者/身份证明：不得单凭它开放线索或详情。
      fromJournal: true,
    };
  }

  #reconcileRecord(record) {
    if (!record?.id) return record;
    let merged = { ...record };
    let journalSuccessValid = false;
    const journal = readHotUpdateJournal(this.configDir, record.id);
    if (
      journal &&
      typeof journal === "object" &&
      !Array.isArray(journal) &&
      journal.updateId === record.id &&
      PHASES.includes(journal.phase)
    ) {
      const facts = normalizeFactsDetail(journal);
      if (facts.phase) merged.phase = facts.phase;
      if (typeof facts.terminal === "boolean") merged.terminal = facts.terminal;
      if ("errorCode" in facts) merged.errorCode = facts.errorCode;
      if (facts.versions) merged.versions = facts.versions;
      if (facts.rollback) merged.rollback = facts.rollback;
      if (facts.restartId) merged.restartId = facts.restartId;
      if (facts.mode) merged.mode = facts.mode;
      if (facts.drain) merged.drain = facts.drain;
      merged.state = merged.phase;
      merged.updatedAt = journal.at ?? merged.updatedAt ?? new Date(this.now()).toISOString();
      if (claimsSuccess({ ...merged, phase: facts.phase, terminal: facts.terminal === true })) {
        // 用 journal 自己的证据判成功，避免旧任务记录里的值替缺证/矛盾补洞。
        const journalFacts = {
          id: journal.updateId,
          phase: facts.phase,
          terminal: facts.terminal === true,
          errorCode: "errorCode" in facts ? facts.errorCode : undefined,
          versions: facts.versions ?? null,
          rollback: facts.rollback ?? null,
          mode: facts.mode ?? null,
          drain: "drain" in facts ? facts.drain : null,
        };
        journalSuccessValid = successFactsConsistent(record, journalFacts);
        if (!journalSuccessValid) merged = downgradeSuccess(merged);
      }
    }
    if (!journalSuccessValid && claimsSuccess(merged) && !successFactsConsistent(record, factsForCheck(merged))) {
      merged = downgradeSuccess(merged);
    }
    return merged;
  }

  #applyFacts(id, detail = {}) {
    const existing = this.#loadRecord(id);
    if (!existing) return null;
    const facts = normalizeFactsDetail(detail);
    let merged = { ...existing, ...facts };
    if (merged.phase) merged.state = merged.phase;
    if (!("terminal" in facts) && ["succeeded", "failed", "rolled_back"].includes(merged.phase)) merged.terminal = true;
    if (claimsSuccess(merged)) {
      // 只用本次传入的事实判成功：不继承旧记录里的 rollback/errorCode/drain 补缺证。
      const evidence = {
        id: existing.id,
        phase: facts.phase ?? merged.phase ?? null,
        terminal: "terminal" in facts ? facts.terminal : merged.terminal === true,
        errorCode: "errorCode" in facts ? facts.errorCode : undefined,
        versions: facts.versions ?? null,
        rollback: facts.rollback ?? null,
        mode: "mode" in facts ? facts.mode : (existing.mode ?? null),
        drain: "drain" in facts ? facts.drain : null,
      };
      if (!successFactsConsistent(existing, evidence)) merged = downgradeSuccess(merged);
    }
    merged.updatedAt = new Date(this.now()).toISOString();
    this.#writeTaskRecord(merged);
    return merged;
  }

  #findByRequest(initiatorKey, clientRequestId) {
    if (!clientRequestId) return null;
    const candidates = [];
    const latest = this.read(STATE_FILES.update);
    if (latest?.id) candidates.push(latest);
    try {
      const dir = path.join(this.configDir, "hotupdate");
      for (const name of fs.readdirSync(dir)) {
        if (!/^task-.*\.json$/.test(name)) continue;
        try {
          const rec = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
          if (rec?.id) candidates.push(rec);
        } catch {
          // ignore bad task file
        }
      }
    } catch {
      // ignore
    }
    const seen = new Set();
    const wantedPrincipal = initiatorKey ?? null;
    for (const rec of candidates) {
      if (seen.has(rec.id)) continue;
      seen.add(rec.id);
      if (rec.clientRequestId !== clientRequestId) continue;
      if ((rec.initiatorKey ?? null) !== wantedPrincipal) continue;
      return rec;
    }
    return null;
  }

  #findUnresolved() {
    const candidates = [];
    const seen = new Set();
    const latest = this.read(STATE_FILES.update);
    if (latest?.id) candidates.push(latest);
    try {
      const dir = path.join(this.configDir, "hotupdate");
      for (const name of fs.readdirSync(dir)) {
        if (!/^task-.*\.json$/.test(name)) continue;
        try {
          const rec = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
          if (rec?.id) candidates.push(rec);
        } catch {
          // ignore bad task file
        }
      }
    } catch {
      // ignore
    }
    for (const rec of candidates) {
      if (!rec?.id || seen.has(rec.id)) continue;
      seen.add(rec.id);
      const reconciled = this.#reconcileRecord(rec);
      if (reconciled.terminal === true || isLegacyTerminalUpdate(reconciled)) continue;
      return reconciled;
    }
    return null;
  }

  async #runUpdateTask(id, lockHandle = null, extra = {}) {
    const record = this.#loadRecord(id);
    if (!record) {
      if (lockHandle) releaseUpdateLock(lockHandle);
      this.updateInProgress = false;
      if (this.currentUpdateId === id) this.currentUpdateId = null;
      return null;
    }
    let taskResult = null;
    let runner = this.runHotUpdateImpl;
    try {
      if (!runner) {
        const mod = await import("./update-install.mjs");
        runner = mod.runHotUpdate;
      }
      const opts = {
        ...this.hotUpdateOptions,
        updateId: id,
        targetVersion: record.targetVersion,
        configDir: this.configDir,
        env: this.env,
        ...(lockHandle ? { heldLock: { handle: lockHandle } } : {}),
        ...(this.entry ? { entry: this.entry } : {}),
        ...(typeof this.canSwitchHook === "function" ? { canSwitch: this.canSwitchHook } : {}),
        ...(typeof this.acquireWriteFenceHook === "function" ? { acquireWriteFence: this.acquireWriteFenceHook } : {}),
        ...(extra.resume === true ? { resume: true } : {}),
        ...(typeof extra.isCancelled === "function" ? { isCancelled: extra.isCancelled } : {}),
        onPhase: (phase, detail) => {
          this.#applyFacts(id, { ...(detail ?? {}), phase });
        },
      };
      const result = await runner(opts, { ...this.hotUpdateHooks });
      if (result && typeof result === "object") {
        const claimsOk =
          result.phase === "succeeded" ||
          (result.terminal === true && result.phase !== "failed" && result.phase !== "rolled_back");
        if (result.updateId && result.updateId !== id && claimsOk) {
          taskResult = this.#applyFacts(id, { phase: "unconfirmed", terminal: false, errorCode: "unconfirmed" });
        } else {
          taskResult = this.#applyFacts(id, {
            phase: result.phase,
            terminal: result.terminal,
            errorCode: result.errorCode,
            versions: result.versions,
            rollback: result.rollback,
            restartId: result.restartId,
            mode: result.mode,
            drain: result.drain,
          });
        }
      } else {
        taskResult = this.#applyFacts(id, { phase: "unconfirmed", terminal: false, errorCode: "unconfirmed" });
      }
    } catch (err) {
      this.log("update task error", id, String(err?.message ?? err).slice(0, 120));
      taskResult = this.#applyFacts(id, { phase: "unconfirmed", terminal: false, errorCode: "unconfirmed" });
    } finally {
      // 锁交棒（self-reexec worker 改写 token）后这里 no-op；普通完成/失败在此释放。
      if (lockHandle) releaseUpdateLock(lockHandle);
      if (this.currentUpdateId === id) this.currentUpdateId = null;
      this.updateInProgress = false;
    }
    return taskResult;
  }

  /** `POST /v1/admin/update`：门禁/核实版本/去重落盘后，后台走 runHotUpdate 唯一热更新链路。 */
  async scheduleUpdate({ confirm, restart, resume, resumeSessions, resumePrompts, targetVersion, clientRequestId, initiatorKey = null, reason = null } = {}) {
    if (confirm !== "update") {
      throw new HttpError(400, 'confirm must be the literal "update"', "invalid_confirm");
    }
    const selection = normalizeResumeSessions(resumeSessions);
    const prompts = normalizeResumePrompts(resumePrompts);
    const allow = resolveAllowSelfUpdate({ env: this.env, configDir: this.configDir });
    if (allow.value !== true) {
      throw httpErrorWithHint(
        403,
        allow.corrupt
          ? "self update is disabled on this host (settings.json is corrupt or allowSelfUpdate is invalid)"
          : "self update is disabled on this host (settings.json allowSelfUpdate=false, or PI_HUB_ALLOW_SELF_UPDATE=0)",
        "self_update_disabled",
        selfUpdateHint(this.env, this.configDir),
      );
    }
    // 主动热更新必须带 1-128 字符幂等键；缺键不能退化成每次都执行。
    if (typeof clientRequestId !== "string") {
      throw new HttpError(400, "clientRequestId must be a string of 1-128 characters", "invalid_setting");
    }
    const key = clientRequestId.trim();
    if (!key || key.length > 128) {
      throw new HttpError(400, "clientRequestId must be a string of 1-128 characters", "invalid_setting");
    }
    if (targetVersion !== undefined && targetVersion !== null && typeof targetVersion !== "string") {
      throw new HttpError(400, "targetVersion is invalid", "invalid_setting");
    }
    const restartAfter = restart === true;
    const resumeFlag = resolveResumeFlag(resume, { settings: this.settings, env: this.env, configDir: this.configDir });
    const requestedTarget = typeof targetVersion === "string" && targetVersion.trim() ? targetVersion.trim() : null;
    const payloadCanon = {
      confirm: "update",
      restart: restartAfter,
      resume: resumeFlag,
      resumeSessions: selection,
      resumePrompts: prompts,
      targetVersion: requestedTarget,
    };
    const payloadHash = JSON.stringify(payloadCanon);
    const dedupeReturn = (rec) => {
      const reconciled = this.#reconcileRecord(rec);
      return {
        ok: true,
        updateId: reconciled.id,
        etaMs: updateTimeoutMs(this.env),
        restart: reconciled.restart === true,
        deduped: true,
        phase: reconciled.phase ?? reconciled.state ?? null,
        terminal: reconciled.terminal === true,
      };
    };
    // 同键异载荷优先判冲突（409），所以放在不接受组合校验之前；同键同载荷直接回原单。
    {
      const prior = this.#findByRequest(initiatorKey, key);
      if (prior) {
        if (!prior.payloadHash || prior.payloadHash !== payloadHash) {
          throw new HttpError(409, "clientRequestId already used with a different update request", "busy");
        }
        return dedupeReturn(prior);
      }
    }
    // 主动更新的明确组合：必须 restart:true、确切目标版本（不得替用户选最新）。
    if (restart !== true) {
      throw new HttpError(400, "restart must be true for active update", "invalid_setting");
    }
    if (!requestedTarget) {
      throw new HttpError(400, "targetVersion is required for active update", "invalid_setting");
    }
    if (!SAFE_TARGET_VERSION.test(requestedTarget)) {
      throw new HttpError(400, "targetVersion is invalid", "invalid_setting");
    }
    if (this.restartInProgress || this.updateInProgress) {
      throw new HttpError(409, "another restart/update is already in progress (update)", "busy");
    }
    if (this.#findUnresolved()) {
      throw new HttpError(409, "a previous update is still in progress or unresolved", "busy");
    }
    // 主机精确版本核实：客户端只能提交主机确认过的确切版本。
    if (typeof this.installableProvider === "function") {
      let confirmed;
      try {
        confirmed = await this.installableProvider();
      } catch {
        confirmed = { version: null, source: "unknown", checkedAt: null, errorCode: "check_failed" };
      }
      if (!confirmed || confirmed.errorCode || typeof confirmed.version !== "string" || !confirmed.version) {
        throw new HttpError(409, "no confirmed installable version on this host", "busy");
      }
      if (requestedTarget !== confirmed.version) {
        throw new HttpError(409, "targetVersion is not the confirmed installable version", "busy");
      }
    }
    // await provider 后重新查去重/在途/未决单，避免并发同键或不同键双执行。
    {
      const prior = this.#findByRequest(initiatorKey, key);
      if (prior) {
        if (!prior.payloadHash || prior.payloadHash !== payloadHash) {
          throw new HttpError(409, "clientRequestId already used with a different update request", "busy");
        }
        return dedupeReturn(prior);
      }
    }
    if (this.restartInProgress || this.updateInProgress) {
      throw new HttpError(409, "another restart/update is already in progress (update)", "busy");
    }
    if (this.#findUnresolved()) {
      throw new HttpError(409, "a previous update is still in progress or unresolved", "busy");
    }
    const id = randomUUID();
    // 受理即取得共享更新互斥锁，并贯穿落盘与 runner 交接；runner 完成后释放，self-reexec 由 worker 改 token 接手。
    const lock = acquireUpdateLock(this.configDir, { owner: "admin", updateId: id, env: { ...this.env, PI_HUB_CONFIG_DIR: this.configDir } });
    if (!lock.ok) {
      throw new HttpError(409, "another install/update holds the update lock", "busy");
    }
    const at = new Date(this.now()).toISOString();
    let installed = readPackageVersion(SELF_PKG);
    if (this.entry) {
      try {
        installed = readPackageVersion(path.join(path.dirname(this.entry), "..", "package.json")) ?? installed;
      } catch {
        // keep running package version
      }
    }
    const webAssetsVersion = this.versionSkewProvider ? (this.versionSkewProvider()?.webAssetsVersion ?? null) : null;
    const record = {
      id,
      at,
      state: "accepted",
      phase: "accepted",
      terminal: false,
      errorCode: null,
      targetVersion: requestedTarget,
      clientRequestId: key,
      initiatorKey: initiatorKey ?? null,
      payloadHash,
      restart: true,
      resume: resumeFlag,
      resumeSessions: selection,
      resumePrompts: prompts,
      reason: typeof reason === "string" ? reason.slice(0, 80) : null,
      versions: { target: requestedTarget, installed, running: this.version ?? null, webAssetsVersion },
      rollback: { attempted: false, restoredVersion: null, reasonCode: null },
      restartId: null,
      mode: null,
      drain: null,
      updatedAt: at,
    };
    this.updateInProgress = true;
    this.currentUpdateId = id;
    if (!this.#writeTaskRecord(record)) {
      releaseUpdateLock(lock.handle);
      this.updateInProgress = false;
      this.currentUpdateId = null;
      throw new HttpError(500, "cannot persist update request", "spawn_failed");
    }
    void this.#runUpdateTask(id, lock.handle)
      .then(() => {
        this.#armResumeIfNeeded();
      })
      .catch((err) => this.log("update task crashed", id, String(err?.message ?? err).slice(0, 120)));
    return { ok: true, updateId: id, etaMs: updateTimeoutMs(this.env), restart: true, deduped: false };
  }

  #initiatorAuthorized(initiatorKey) {
    if (typeof initiatorKey !== "string" || !initiatorKey) return false;
    if (initiatorKey === "primary" || initiatorKey === "disabled") return true;
    if (initiatorKey.startsWith("device:")) {
      const id = initiatorKey.slice("device:".length);
      if (!id) return false;
      try {
        const data = JSON.parse(fs.readFileSync(path.join(this.configDir, "devices.json"), "utf8"));
        const list = Array.isArray(data?.devices) ? data.devices : [];
        const device = list.find((row) => row && row.id === id);
        return Boolean(device && device.revoked !== true);
      } catch {
        return false;
      }
    }
    if (initiatorKey.startsWith("cookie:")) {
      const key = initiatorKey.slice("cookie:".length);
      if (!/^[0-9a-f]{64}$/.test(key)) return false;
      try {
        const rec = readOpsAuth(this.configDir).clients?.[key];
        return Boolean(rec && !rec.revokedAt);
      } catch {
        return false;
      }
    }
    if (initiatorKey.startsWith("proxy:")) {
      const user = initiatorKey.slice("proxy:".length);
      if (!user) return false;
      const trust = String(this.env?.PI_HUB_TRUST_PROXY ?? "").trim().toLowerCase();
      return trust === "1" || trust === "true" || trust === "on" || Boolean(String(this.env?.PI_HUB_PROXY_SECRET ?? "").trim());
    }
    // 未知发起者身份（无授权/撤销口径）一律不自动续办。
    return false;
  }

  /** 只读判定原单能否安全续办；返回具体原因，任何未知/矛盾/撤销/禁用都拒绝执行。 */
  #resumeEligibility(record) {
    if (!record || record.fromJournal === true) return { ok: false, reason: "no_accepted_record" };
    if (typeof record.id !== "string" || !SAFE_TASK_ID.test(record.id)) return { ok: false, reason: "invalid_id" };
    if (typeof record.initiatorKey !== "string" || !record.initiatorKey) return { ok: false, reason: "no_initiator" };
    if (record.restart !== true) return { ok: false, reason: "not_active_update" };
    if (typeof record.clientRequestId !== "string" || !record.clientRequestId) return { ok: false, reason: "no_request_key" };
    if (typeof record.targetVersion !== "string" || !SAFE_TARGET_VERSION.test(record.targetVersion)) {
      return { ok: false, reason: "invalid_target" };
    }
    // 旧版（无 phase/terminal）的 ok/failed 是终态；running/未知/缺字段不得被续办。
    if (!("phase" in record) || !("terminal" in record)) return { ok: false, reason: "legacy_unknown" };
    if (record.terminal === true || ["succeeded", "failed", "rolled_back"].includes(record.phase)) {
      return { ok: false, reason: "terminal" };
    }
    if (!["accepted", "installed", "switching"].includes(record.phase)) return { ok: false, reason: "phase_unknown" };
    const allow = resolveAllowSelfUpdate({ env: this.env, configDir: this.configDir });
    if (allow.value !== true) return { ok: false, reason: "disabled" };
    if (!frozenEnabled("hotupdate", this.env)) return { ok: false, reason: "disabled" };
    const journal = readHotUpdateJournal(this.configDir, record.id);
    if (!journal || typeof journal !== "object" || Array.isArray(journal) || journal.updateId !== record.id) {
      return { ok: false, reason: "no_journal" };
    }
    if (journal.terminal === true || ["succeeded", "failed", "rolled_back"].includes(journal.phase)) {
      return { ok: false, reason: "terminal" };
    }
    if (!["accepted", "installed", "switching"].includes(journal.phase)) return { ok: false, reason: "journal_unknown" };
    if (journal.errorCode !== "busy") return { ok: false, reason: "not_deferred" };
    if (journal.phase !== record.phase) return { ok: false, reason: "phase_contradiction" };
    if (journal.versions?.target && journal.versions.target !== record.targetVersion) {
      return { ok: false, reason: "target_contradiction" };
    }
    if (journal.rollback?.attempted === true) return { ok: false, reason: "rollback_contradiction" };
    if (journal.phase === "installed") {
      if (journal.versions?.installed !== record.targetVersion) return { ok: false, reason: "install_contradiction" };
    }
    if (journal.phase === "switching") {
      if (journal.mode !== "bluegreen") return { ok: false, reason: "unsupported_mode" };
      if (
        journal.versions?.running !== record.targetVersion ||
        journal.versions?.installed !== record.targetVersion ||
        typeof journal.versions?.webAssetsVersion !== "string" ||
        !journal.versions.webAssetsVersion ||
        journal.drain?.deferred !== true ||
        journal.drain?.drained === true
      ) {
        return { ok: false, reason: "switch_contradiction" };
      }
      const internal = journal.internal && typeof journal.internal === "object" ? journal.internal : null;
      const oldOk = internal && (internal.oldColour === "blue" || internal.oldColour === "green");
      const newOk = internal && (internal.newColour === "blue" || internal.newColour === "green");
      const prevOk = internal && typeof internal.previousVersion === "string" && internal.previousVersion.length > 0;
      if (!oldOk || !newOk || internal.oldColour === internal.newColour || !prevOk) {
        return { ok: false, reason: "unproven_old_colour" };
      }
      const paths = hotupdatePaths({ configDir: this.configDir, env: this.env });
      const active = readActiveColour(paths.activeFile);
      if (!active || active !== internal.newColour) return { ok: false, reason: "active_mismatch" };
    }
    if (!this.#initiatorAuthorized(record.initiatorKey)) return { ok: false, reason: "initiator_unauthorized" };
    return { ok: true, reason: null };
  }

  #collectUnresolvedRecords() {
    const records = new Map();
    const add = (rec) => {
      if (!rec || typeof rec !== "object" || !rec.id || typeof rec.id !== "string") return;
      const prior = records.get(rec.id);
      if (!prior) {
        records.set(rec.id, rec);
      } else if (prior.fromJournal && !rec.fromJournal) {
        records.set(rec.id, rec);
      } else {
        records.set(rec.id, { ...prior, ...rec });
      }
    };
    try {
      const dir = path.join(this.configDir, "hotupdate");
      for (const name of fs.readdirSync(dir)) {
        if (!/^task-.*\.json$/.test(name)) continue;
        try {
          add(JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")));
        } catch {
          // ignore bad task file
        }
      }
    } catch {
      // ignore missing hotupdate dir
    }
    add(this.read(STATE_FILES.update));
    const unresolved = [];
    for (const rec of records.values()) {
      if (isLegacyTerminalUpdate(rec)) continue;
      if (rec.terminal === true) continue;
      if (["succeeded", "failed", "rolled_back"].includes(rec.phase)) continue;
      unresolved.push(rec);
    }
    // 多个未决单互相矛盾时不做选择，避免替用户挑目标。
    return unresolved.length === 1 ? unresolved[0] : null;
  }

  #findResumableCandidate() {
    const candidate = this.#collectUnresolvedRecords();
    if (!candidate) return null;
    const check = this.#resumeEligibility(candidate);
    return check.ok ? candidate : null;
  }

  /** 生命周期入口可观察的未决原单：只认明确受理过（有发起者/键/目标）的结构，不执行只等待。 */
  #findWatchablePending() {
    const rec = this.#collectUnresolvedRecords();
    if (!rec || rec.fromJournal === true) return null;
    if (!("phase" in rec) || !("terminal" in rec)) return null;
    if (!["accepted", "installed", "switching"].includes(rec.phase)) return null;
    if (typeof rec.initiatorKey !== "string" || !rec.initiatorKey) return null;
    if (typeof rec.clientRequestId !== "string" || !rec.clientRequestId) return null;
    if (typeof rec.targetVersion !== "string" || !SAFE_TARGET_VERSION.test(rec.targetVersion)) return null;
    if (rec.restart !== true) return null;
    const allow = resolveAllowSelfUpdate({ env: this.env, configDir: this.configDir });
    if (allow.value !== true) return null;
    if (!frozenEnabled("hotupdate", this.env)) return null;
    const journal = readHotUpdateJournal(this.configDir, rec.id);
    if (journal && typeof journal === "object" && journal.updateId === rec.id) {
      if (journal.terminal === true || ["succeeded", "failed", "rolled_back"].includes(journal.phase)) return null;
      const check = this.#resumeEligibility(rec);
      if (check.ok) return rec;
      if (check.reason === "not_deferred" || check.reason === "no_journal") return rec;
      if (check.reason === "journal_unknown" && journal.phase === "installing") return rec;
      return null;
    }
    // 尚未落 journal 的受理记录只观察等待，不执行；矛盾/撤权/禁用都不进入观察。
    const check = this.#resumeEligibility(rec);
    return check.ok || check.reason === "no_journal" ? rec : null;
  }

  #stopResume() {
    if (this.updateResume.timer) clearTimeout(this.updateResume.timer);
    this.updateResume.timer = null;
    this.updateResume.active = false;
    this.updateResume.id = null;
    this.updateResume.generation += 1;
  }

  #scheduleResume(delayMs) {
    if (this.updateResume.closed) return;
    if (this.updateResume.timer) clearTimeout(this.updateResume.timer);
    const gen = this.updateResume.generation;
    const timer = setTimeout(() => {
      this.updateResume.timer = null;
      void this.#resumeTick(gen).catch((err) => this.log("update resume tick error", String(err?.message ?? err).slice(0, 120)));
    }, Math.max(0, Number(delayMs) || 0));
    timer.unref?.();
    this.updateResume.timer = timer;
  }

  /** 有界、可取消地续办原授权延后单：同 ID/同目标/同发起者，锁内重读后才执行。 */
  resumePendingUpdate({ immediate = false } = {}) {
    if (this.updateResume.closed) return false;
    if (this.updateResume.active) return true;
    const candidate = this.#findResumableCandidate() ?? this.#findWatchablePending();
    if (!candidate) return false;
    this.updateResume.active = true;
    this.updateResume.id = candidate.id;
    this.updateResume.attempts = 0;
    this.updateResume.deadline = Date.now() + this.updateResumeMaxMs;
    this.updateResume.generation += 1;
    this.#scheduleResume(immediate ? 0 : this.updateResumeIntervalMs);
    return true;
  }

  resumeDeferredUpdate(opts = {}) {
    return this.resumePendingUpdate(opts);
  }

  cancelUpdateResume({ final = false } = {}) {
    this.#stopResume();
    if (final) this.updateResume.closed = true;
    return true;
  }

  #armResumeIfNeeded() {
    if (this.updateResume.closed || this.updateResume.active) return false;
    const candidate = this.#findResumableCandidate() ?? this.#findWatchablePending();
    if (!candidate) return false;
    return this.resumePendingUpdate();
  }

  async #resumeTick(gen) {
    if (!this.updateResume.active || gen !== this.updateResume.generation) return;
    if (this.updateResume.attempts >= this.updateResumeMaxAttempts || Date.now() > this.updateResume.deadline) {
      this.#stopResume();
      return;
    }
    this.updateResume.attempts += 1;
    const targetId = this.updateResume.id;
    const watch = this.#findWatchablePending();
    if (!watch || watch.id !== targetId) {
      this.#stopResume();
      return;
    }
    const candidate = this.#findResumableCandidate();
    if (!candidate || candidate.id !== targetId) {
      // 仍在途/尚未到延后忙态（例如进程交接窗口或锁被 CLI/自动更新持有）：有界再查，不执行。
      this.#scheduleResume(this.updateResumeIntervalMs);
      return;
    }
    if (this.restartInProgress || this.updateInProgress) {
      this.#scheduleResume(this.updateResumeIntervalMs);
      return;
    }
    const lock = acquireUpdateLock(this.configDir, {
      owner: "admin-resume",
      updateId: targetId,
      env: { ...this.env, PI_HUB_CONFIG_DIR: this.configDir },
    });
    if (!lock.ok) {
      // CLI/自动/另一实例持锁：不抢，下一次有界再查。
      this.#scheduleResume(this.updateResumeIntervalMs);
      return;
    }
    // 锁内重读：防止拿锁前状态已被别的进程/请求推进或撤销。
    const fresh = this.#loadRecord(targetId);
    const check = fresh ? this.#resumeEligibility(fresh) : { ok: false, reason: "missing" };
    if (!check.ok) {
      releaseUpdateLock(lock.handle);
      this.#stopResume();
      return;
    }
    this.updateInProgress = true;
    this.currentUpdateId = targetId;
    const isCancelled = () => gen !== this.updateResume.generation || !this.updateResume.active;
    try {
      await this.#runUpdateTask(targetId, lock.handle, { resume: true, isCancelled });
    } catch (err) {
      this.log("update resume error", targetId, String(err?.message ?? err).slice(0, 120));
    }
    if (gen !== this.updateResume.generation || !this.updateResume.active) return;
    const after = this.#findResumableCandidate();
    if (after && after.id === targetId) {
      this.#scheduleResume(this.updateResumeIntervalMs);
    } else {
      this.#stopResume();
    }
  }

  updateState(id, { principalKey = null } = {}) {
    const record = this.#loadRecord(id);
    if (!record) throw new HttpError(404, `unknown update id ${id}`, "unknown_update_id");
    const hasInitiator = typeof record.initiatorKey === "string" && record.initiatorKey.length > 0;
    if (record.fromJournal === true && !hasInitiator) {
      throw new HttpError(404, `unknown update id ${id}`, "unknown_update_id");
    }
    if (principalKey !== null && (!hasInitiator || record.initiatorKey !== principalKey)) {
      throw new HttpError(404, `unknown update id ${id}`, "unknown_update_id");
    }
    const reconciled = this.#reconcileRecord(record);
    const clue = hasInitiator && (principalKey === null || reconciled.initiatorKey === principalKey);
    return sanitizeUpdateRecord(reconciled, { includeClue: clue });
  }

  /**
   * 新进程监听成功后调用：把 pending 的重启记录标成 ready，并按开关重建中断的会话。
   * 认领记录的条件：env `PI_HUB_RESTART_ID` 命中，或者记录还是中间态且在 10 分钟内
   * （systemd 路径不会把 pid 级 env 传到新进程，只能靠时间窗）。
   */
  async markReady({ startedAt = new Date(this.now()).toISOString(), host = null, port = null } = {}) {
    const record = this.read(STATE_FILES.restart);
    const envId = this.env.PI_HUB_RESTART_ID ?? null;
    const recent = record ? this.now() - Date.parse(record.at ?? 0) <= PENDING_RESTART_MAX_AGE_MS : false;
    const matched = Boolean(record) && (envId ? record.id === envId : PENDING_STATES.has(record.state) && recent);
    const snapshot = this.read(STATE_FILES.interrupted);
    const rows = Array.isArray(snapshot) ? snapshot : (snapshot?.sessions ?? []);
    const intent = readRestartIntent(this.configDir);
    // 恢复前提：快照是**重启**留下的（intent:"restart"，或 admin 重启记录 matched），且 ≤10 min。
    const snapshotAt = Date.parse(snapshot?.at ?? "");
    const snapshotAgeOk = Number.isFinite(snapshotAt) && this.now() - snapshotAt <= RESTART_RESUME_MAX_AGE_MS && this.now() >= snapshotAt - 60_000;
    const isRestart = snapshot?.intent === "restart" || (matched && (!snapshot?.intent || snapshot.intent === "restart"));
    const requested = typeof snapshot?.resume === "boolean" ? snapshot.resume : null;
    let enabled = false;
    let skipReason = "not_a_restart";
    if (!isRestart) skipReason = "not_a_restart";
    else if (!snapshotAgeOk) skipReason = "expired";
    else if (requested === false) skipReason = "resume_disabled";
    else if (requested === true) enabled = true;
    else {
      enabled = resumeEnabled({ settings: this.settings, env: this.env, configDir: this.configDir });
      skipReason = enabled ? "not_attempted" : "resume_disabled";
    }
    // 意图一旦被消费（无论恢复与否）就清掉，避免下一次 stop/start 误判。
    if (isRestart || intent) clearRestartIntent(this.configDir);
    const plan = planResume({ interrupted: rows, enabled, configDir: this.configDir });
    const alreadyNotified = new Set(rows.filter((row) => row?.continueNotified === true && row?.sessionId).map((row) => row.sessionId));
    let candidates = plan.candidates;
    const applied = plan.enabled
      ? await applyResume({ candidates, registry: this.registry, log: this.log, alreadyNotified })
      : { resumed: [], skipped: [], continued: [], continueSkipped: [] };
    const skipped = [...plan.skipped, ...applied.skipped];
    if (rows.length) {
      const reasonById = new Map(skipped.map((row) => [row.sessionId, row.reason]));
      const resumedIds = new Set(applied.resumed);
      const continuedIds = new Set(applied.continued);
      const appliedSkipIds = new Set(applied.skipped.map((row) => row.sessionId));
      const continueFailReasons = new Map(applied.continueSkipped.map((row) => [row.sessionId, row.reason]));
      this.write(STATE_FILES.interrupted, {
        at: snapshot?.at ?? startedAt,
        reason: snapshot?.reason ?? "restart",
        intent: snapshot?.intent ?? (matched ? "restart" : "stop"),
        resume: enabled,
        sessions: rows.map((row) => {
          const updated = {
            ...row,
            resumed: resumedIds.has(row.sessionId),
            continueNotified: continuedIds.has(row.sessionId) || row?.continueNotified === true,
            reason: resumedIds.has(row.sessionId) ? null : (reasonById.get(row.sessionId) ?? skipReason),
          };
          if (row?.subagentHandoff && typeof row.subagentHandoff === "object") {
            // 最小状态机：captured → verified → delivered / failed。
            let phase = typeof row.subagentHandoff.phase === "string" ? row.subagentHandoff.phase : "captured";
            const skipReasonForContinue = continueFailReasons.get(row.sessionId);
            if (continuedIds.has(row.sessionId) || row?.continueNotified === true) phase = "delivered";
            else if (["prompt_failed", "prompt_timeout", "no_command"].includes(skipReasonForContinue) || appliedSkipIds.has(row.sessionId)) phase = "failed";
            updated.subagentHandoff = { ...row.subagentHandoff, phase };
          }
          return updated;
        }),
      });
    }
    if (matched) {
      this.write(STATE_FILES.restart, {
        ...record,
        state: "ready",
        startedAt,
        readyAt: new Date(this.now()).toISOString(),
        resumed: applied.resumed.length,
        skipped: skipped.length,
        listen: host && port ? { host, port } : null,
      });
    }
    return {
      restartId: matched ? record.id : null,
      resume: enabled,
      resumed: applied.resumed.length,
      skipped: skipped.length,
      continued: applied.continued.length,
      continueSkipped: applied.continueSkipped.length,
    };
  }

  #assertIdle(action) {
    if (this.restartInProgress || this.updateInProgress) {
      throw new HttpError(409, `another restart/update is already in progress (${action})`, "busy");
    }
  }

  /**
   * 两种重启实现（判定见 `restartModeOf`）：
   *   systemd：`systemctl --user restart <unit>`（整 cgroup 一次停干净，unit 语义不变）；
   *   reexec ：同一份 node + 同一份 argv 再起一个 serve，带上端口与重启 id；
   *            新进程靠 `PI_HUB_WAIT_PORT_FREE=1` 等旧进程把端口放开。
   * **不调用 `pi-hub restart` CLI**：那会再套一层 systemctl/stop，与调用方意图打结。
   */
  #spawnRestart({ id, mode }) {
    if (mode === "systemd") {
      const unit = systemdUnitOf(this.env);
      const child = this.spawnImpl("systemctl", ["--user", "restart", unit], { detached: true, stdio: "ignore" });
      child?.on?.("error", (err) => this.log("restart spawn error", err.message));
      child?.unref?.();
      return child;
    }
    const bound = this.boundAddress?.() ?? {};
    const port = Number(bound.port);
    const host = bound.host ?? this.env.PI_HUB_HOST ?? "127.0.0.1";
    const child = this.spawnImpl(process.execPath, process.argv.slice(1), {
      detached: true,
      stdio: "ignore",
      env: {
        ...this.env,
        PI_HUB_RESTART_ID: id,
        PI_HUB_WAIT_PORT_FREE: "1",
        PI_HUB_PORT: String(port),
        PI_HUB_HOST: String(host),
      },
    });
    child?.on?.("error", (err) => this.log("restart spawn error", err.message));
    child?.unref?.();
    return child;
  }

  /**
   * 后台跑自更新命令（默认 `npm i -g pi-hub-server@latest`，可被 `PI_HUB_UPDATE_CMD` 覆盖）：
   * 非交互 env、日志进 `CONFIG_DIR/update.log`、硬超时（默认 2 min，`PI_HUB_UPDATE_TIMEOUT_MS`
   * 可覆盖）先 SIGTERM 再 SIGKILL 整个进程组。
   */
  #spawnUpdate({ id, restartAfter, resumeFlag, selection = null, prompts = null }) {
    fs.mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
    const logFile = statePath(this.configDir, STATE_FILES.updateLog);
    const out = fs.openSync(logFile, "a", 0o600);
    const timeoutMs = updateTimeoutMs(this.env);
    const { command, args } = this.updateCommand;
    let child;
    try {
      child = this.spawnImpl(command, args, { detached: true, stdio: ["ignore", out, out], env: nonInteractiveUpdateEnv(this.env) });
      fs.appendFileSync(logFile, `[pi-hub] $ ${this.updateCommand.label}\n`);
    } finally {
      fs.closeSync(out);
    }
    this.updateChild = child;
    let timedOut = false;
    let graceTimer = null;
    let killTimer = null;
    // 'error' 与 'close' 都可能来（ENOENT 会两个都发）：只认第一次，别把失败原因覆盖成 "exit ?"。
    let settled = false;
    const settle = (fields) => {
      if (settled) return Promise.resolve(null);
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      clearTimeout(killTimer);
      return this.#finishUpdate({ id, restartAfter, resumeFlag, selection, prompts, ...fields }).catch((err) => {
        this.log("update finish failed", err?.message ?? err);
        return null;
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      this.log("update timeout, killing update command", id, `${timeoutMs}ms`);
      killUpdateChild(child, "SIGTERM");
      graceTimer = setTimeout(() => {
        if (settled) return;
        this.log("update still alive after SIGTERM, sending SIGKILL", id);
        killUpdateChild(child, "SIGKILL");
        killTimer = setTimeout(() => settle({ state: "failed", error: `timeout after ${timeoutMs} ms (killed)` }), 500);
        killTimer.unref?.();
      }, 2000);
      graceTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();
    child?.on?.("error", (err) => settle({ state: "failed", error: `spawn: ${err.message}` }));
    child?.on?.("close", (code, signal) => {
      if (timedOut) return settle({ state: "failed", error: `timeout after ${timeoutMs} ms` });
      if (signal) return settle({ state: "failed", signal, error: `killed by ${signal}` });
      if (code === 0) return settle({ state: "ok", exitCode: 0 });
      return settle({ state: "failed", exitCode: code ?? null, error: `update command exit ${code ?? "?"}` });
    });
    return child;
  }

  /** 更新收尾：写 `update.json`；`restart:true` 且安装成功就走与 restart 完全相同的路径。 */
  async #finishUpdate({ id, state, restartAfter = false, resumeFlag = false, selection = null, prompts = null, exitCode = null, signal = null, error = null }) {
    this.updateInProgress = false;
    const previous = this.read(STATE_FILES.update) ?? {};
    const record = {
      ...previous,
      id,
      state,
      finishedAt: new Date(this.now()).toISOString(),
      exitCode,
      signal,
      error,
      logTail: readLogTail(statePath(this.configDir, STATE_FILES.updateLog)),
    };
    this.write(STATE_FILES.update, record);
    if (state === "ok" && restartAfter) {
      try {
        const restart = await this.scheduleRestart({
          confirm: "restart",
          resume: resumeFlag,
          resumeSessions: selection,
          resumePrompts: prompts,
          reason: `update ${id}`,
        });
        this.write(STATE_FILES.update, { ...record, restartId: restart.restartId });
      } catch (err) {
        this.log("update restart failed", err.message);
        this.write(STATE_FILES.update, { ...record, restartError: String(err?.message ?? err).slice(0, 200) });
      }
    }
    return record;
  }
}
