// boot.mjs —— `pi-hub boot`：开机按白名单拉起会话（纯逻辑 + 可注入执行器）。
//
// 为什么在 hub 侧：pi-auto 1.x 的服务端（systemd + tmux「开机/常驻确保每个目录一个 agent」）
// 2026-12-07 已退役；用户登录后用 pi-hub（手机/网页）访问会话比 tmux 方便，所以「开机拉起」
// 归 hub。CLI 只是一层薄壳：判定（disabled / missing_dir / live / expired / too_many_live）
// 全在这里，执行只做 HTTP 调用（`openSession` / `promptSession` 注入），失败原因复用
// `admin.mjs#resumeSkipReason` —— 与会话锁、MAX_LIVE 的既有口径**一套**，不再抄第二份。
//
// 契约（与 pi-hub-suite 的 server lane 共同约定，2026-12-08）：
//   配置 ~/.config/pi-hub/boot-sessions.json
//     {version:1, sessions:[{cwd:'/abs', name?, model?, prompt?, enabled?, maxAgeHours?}]}
//   - prompt 缺省 = 只开 idle 会话、不发送任何消息；
//   - maxAgeHours 默认 24：该 cwd **最近一次会话活动**（会话文件 mtime）距今超过它就跳过
//     `expired` —— 断电一整天后再开机不该照样自动烧额度。从未有过会话的目录视为新鲜；
//   - 幂等键 = realpath(cwd) 对 live 集合匹配（v1 不按 sessionId 续接）；
//   - 日志一行一条（unit 直落 journal）：`BOOT ok id=<id> cwd=<real> prompt=sent|none`
//     / `BOOT skip cwd=<real> reason=<reason>`。
//   - 退出码：配置读不了 / JSON 坏 / 字段非法 = 2；其余（含全部 SKIP）= 0。
import fs from "node:fs";
import path from "node:path";

import { resumeSkipReason } from "./admin.mjs";

export const BOOT_CONFIG_VERSION = 1;
export const BOOT_CONFIG_FILE = "boot-sessions.json";
export const DEFAULT_MAX_AGE_HOURS = 24;
/** 配置问题的退出码（其它一律 0）。 */
export const BOOT_EXIT_CONFIG = 2;

/** 配置错误：只用于「读不了 / JSON 坏 / 字段非法」，调用方据此 exit 2。 */
export class BootConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "BootConfigError";
    this.code = "boot_config_invalid";
  }
}

export function bootConfigPath(configDir) {
  return path.join(configDir, BOOT_CONFIG_FILE);
}

/** realpath 失败（目录不在、权限）就退回 path.resolve：判定用的是「同一条路径」而不是磁盘事实。 */
export function realpathSafe(p, fsImpl = fs) {
  try {
    return fsImpl.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function optionalString(value, field, index) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new BootConfigError(`sessions[${index}].${field} 必须是字符串`);
  // 全空白等同没写：prompt 为空串会被当成「要发一条空消息」，name 为空串会让列表显示空标题。
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/**
 * 解析并归一化配置（不碰磁盘）。
 * @param {string} raw
 * @returns {{version:number, sessions:Array<{cwd:string,name:string|null,model:string|null,prompt:string|null,enabled:boolean,maxAgeHours:number}>}}
 */
export function parseBootConfig(raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new BootConfigError(`${BOOT_CONFIG_FILE} 不是合法 JSON：${err.message}`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new BootConfigError(`${BOOT_CONFIG_FILE} 顶层必须是对象`);
  }
  const version = data.version ?? BOOT_CONFIG_VERSION;
  if (version !== BOOT_CONFIG_VERSION) {
    throw new BootConfigError(`version 只支持 ${BOOT_CONFIG_VERSION}（读到 ${JSON.stringify(data.version)}）`);
  }
  const list = data.sessions ?? [];
  if (!Array.isArray(list)) throw new BootConfigError("sessions 必须是数组");
  const sessions = list.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new BootConfigError(`sessions[${index}] 必须是对象`);
    }
    const cwd = item.cwd;
    if (typeof cwd !== "string" || !cwd.trim()) throw new BootConfigError(`sessions[${index}].cwd 必填`);
    if (!path.isAbsolute(cwd)) throw new BootConfigError(`sessions[${index}].cwd 必须是绝对路径（读到 ${cwd}）`);
    const enabled = item.enabled ?? true;
    if (typeof enabled !== "boolean") throw new BootConfigError(`sessions[${index}].enabled 必须是布尔`);
    const maxAgeHours = item.maxAgeHours ?? DEFAULT_MAX_AGE_HOURS;
    if (typeof maxAgeHours !== "number" || !Number.isFinite(maxAgeHours) || maxAgeHours <= 0) {
      throw new BootConfigError(`sessions[${index}].maxAgeHours 必须是正数`);
    }
    return {
      cwd,
      name: optionalString(item.name, "name", index),
      model: optionalString(item.model, "model", index),
      prompt: optionalString(item.prompt, "prompt", index),
      enabled,
      maxAgeHours,
    };
  });
  return { version, sessions };
}

/**
 * 读配置文件。**文件不存在 = 空清单**（unit 先装、配置后写也不报错），
 * 其余读失败 / 格式非法一律 BootConfigError（调用方 exit 2）。
 */
export function readBootConfig(configDir, { readFile = fs.readFileSync } = {}) {
  const file = bootConfigPath(configDir);
  return readBootFile(file, { readFile });
}

/** 同 `readBootConfig`，但直接给文件路径（CLI `--config`）。 */
export function readBootFile(file, { readFile = fs.readFileSync } = {}) {
  let raw;
  try {
    raw = readFile(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { version: BOOT_CONFIG_VERSION, sessions: [], file, missing: true };
    }
    throw new BootConfigError(`读不了 ${file}：${err?.code ?? err?.message ?? err}`);
  }
  return { ...parseBootConfig(raw), file, missing: false };
}

/**
 * 每个 cwd 的最近会话活动时间（ms）。输入是 `sessions-index.mjs#listSessions()` 的行。
 * @returns {Map<string, number>} key 是 realpath(cwd)
 */
export function latestActivityByCwd(rows = [], { realpath = realpathSafe } = {}) {
  const map = new Map();
  for (const row of rows) {
    const cwd = row?.cwd;
    if (typeof cwd !== "string" || !cwd) continue;
    const ms = Number(row.updatedAtMs ?? Date.parse(row.updatedAt ?? ""));
    if (!Number.isFinite(ms)) continue;
    const key = realpath(cwd);
    const prev = map.get(key);
    if (prev === undefined || ms > prev) map.set(key, ms);
  }
  return map;
}

/**
 * 纯判定：不 spawn、不发消息、不读配置。
 *
 * @param {object} opts
 *   sessions  `parseBootConfig().sessions`
 *   live      `GET /v1/sessions?live=1` 的行（只需 `cwd`；`registry.list()` 快照）
 *   maxLive   服务端 `MAX_LIVE`（到达上限的条目判 `too_many_live`，不去撞 registry 的 429）
 *   nowMs     判定「过期」的当前时间
 *   latestActivity  每个 cwd 的最近活动（`latestActivityByCwd()`）
 *   existsDir / realpath  注入点（测试不碰真实磁盘）
 */
export function planBootSessions({
  sessions = [],
  live = [],
  maxLive = 3,
  nowMs = Date.now(),
  latestActivity = new Map(),
  existsDir = (p) => fs.existsSync(p),
  realpath = realpathSafe,
} = {}) {
  const liveKeys = new Set();
  for (const row of live) {
    if (typeof row?.cwd === "string" && row.cwd) liveKeys.add(realpath(row.cwd));
  }
  const liveBefore = liveKeys.size;
  let liveCount = liveBefore;
  const decisions = [];
  const counts = { open: 0, skip: 0 };
  for (const [index, item] of sessions.entries()) {
    const realCwd = realpath(item.cwd);
    const base = {
      index,
      cwd: item.cwd,
      realCwd,
      name: item.name ?? null,
      model: item.model ?? null,
      prompt: item.prompt || null,
      action: "open",
      reason: null,
    };
    const skip = (reason) => {
      counts.skip += 1;
      decisions.push({ ...base, action: "skip", reason });
    };
    if (!item.enabled) {
      skip("disabled");
      continue;
    }
    if (!existsDir(item.cwd)) {
      skip("missing_dir");
      continue;
    }
    if (liveKeys.has(realCwd)) {
      skip("live");
      continue;
    }
    const last = latestActivity.get(realCwd);
    if (Number.isFinite(last) && nowMs - last > item.maxAgeHours * 3_600_000) {
      skip("expired");
      continue;
    }
    if (liveCount >= maxLive) {
      skip("too_many_live");
      continue;
    }
    liveCount += 1;
    counts.open += 1;
    decisions.push(base);
  }
  // liveBefore = 判前已有 live 数；liveAfter = 判后（含计划 open）；willOpen = counts.open。
  // 以前只回一个 liveCount（= liveAfter），调用方容易读成「当前 live 数」。
  return { decisions, counts, liveBefore, liveAfter: liveCount, willOpen: counts.open };
}

/** 打开失败的 code → 契约里的 skip reason（会话锁 / MAX_LIVE 与会话恢复共用一套口径）。 */
function openFailureReason(err) {
  return resumeSkipReason(err);
}

/** 发首轮 prompt 失败的 code → skip reason。 */
function promptFailureReason(err) {
  const code = err?.code;
  if (code === "session_locked") return "session_locked";
  if (code === "prompt_rejected") return "prompt_rejected";
  return openFailureReason(err);
}

/**
 * 执行判定结果。`openSession` / `promptSession` 注入（CLI 传 HTTP 调用，测试传假实现）。
 *
 * @param {object} opts
 *   decisions        `planBootSessions().decisions`
 *   openSession      `async ({cwd,name,model}) => ({id})`
 *   promptSession    `async (id, text) => void`
 *   log              `(line:string) => void`：一行一条，单位是 journal 的原始行
 *   dryRun           true = 一条都不真开，只按判定打日志
 */
export async function executeBoot({ decisions = [], openSession, promptSession, log = () => {}, dryRun = false } = {}) {
  const opened = [];
  const skipped = [];
  for (const decision of decisions) {
    if (decision.action !== "open") {
      skipped.push(decision);
      log(`BOOT skip cwd=${decision.realCwd} reason=${decision.reason}`);
      continue;
    }
    if (dryRun) {
      // 判定清单要看的是「真跑会发什么」：保留 decision.prompt 原文，只额外标 wouldPrompt。
      const wouldPrompt = Boolean(decision.prompt);
      opened.push({ ...decision, id: null, wouldPrompt });
      log(`BOOT dry-run cwd=${decision.realCwd} would_prompt=${wouldPrompt ? "yes" : "no"}`);
      continue;
    }
    let session;
    try {
      session = await openSession({ cwd: decision.cwd, name: decision.name, model: decision.model });
    } catch (err) {
      const reason = openFailureReason(err);
      skipped.push({ ...decision, action: "skip", reason });
      log(`BOOT skip cwd=${decision.realCwd} reason=${reason}`);
      continue;
    }
    const id = session?.id ?? session?.session?.id ?? null;
    let promptSent = false;
    if (decision.prompt) {
      if (!id) {
        // 服务端没回 id 就发不了 prompt：按 open_failed 记，不静默当作成功。
        skipped.push({ ...decision, action: "skip", reason: "open_failed", id });
        log(`BOOT skip cwd=${decision.realCwd} reason=open_failed`);
        continue;
      }
      try {
        await promptSession(id, decision.prompt);
        promptSent = true;
      } catch (err) {
        const reason = promptFailureReason(err);
        skipped.push({ ...decision, action: "skip", reason, id });
        log(`BOOT skip cwd=${decision.realCwd} reason=${reason}`);
        continue;
      }
    }
    opened.push({ ...decision, id, promptSent });
    log(`BOOT ok id=${id ?? "?"} cwd=${decision.realCwd} prompt=${promptSent ? "sent" : "none"}`);
  }
  return { opened, skipped };
}
