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
//     {version:1, sessions:[{cwd:'/abs', name?, model?, prompt?, enabled?, maxAgeHours?,
//                            at?, every?, windowMinutes?}]}
//   - prompt 缺省 = 只开 idle 会话、不发送任何消息；
//   - maxAgeHours 默认 24：该 cwd **最近一次会话活动**（会话文件 mtime）距今超过它就跳过
//     `expired` —— 断电一整天后再开机不该照样自动烧额度。从未有过会话的目录视为新鲜；
//   - 幂等键 = realpath(cwd) 对 live 集合匹配（v1 不按 sessionId 续接）；
//   - 日志一行一条（unit 直落 journal）：`BOOT ok id=<id> cwd=<real> prompt=sent|none`
//     / `BOOT skip cwd=<real> reason=<reason>`。
//   - 退出码：配置读不了 / JSON 坏 / 字段非法 = 2；其余（含全部 SKIP）= 0。
//
// 预约（R11 契约 A，`at`/`every`/`windowMinutes`）：
//   - 判定抽成纯函数 `scheduleDecision(item, nowMs, lastRunMs)`，落点是 `planBootSessions` 判定链的
//     **第一层**（在任何 openSession/promptSession 之前）：hub 只负责「拉起新会话」，已 live 的会话
//     一律 `live` 跳过、绝不因此发消息（续轮归 pi-auto 的 auto_switch，见 PLAN §3.2 分工契约）。
//   - 去重状态 `~/.config/pi-hub/boot-state.json`：`{version:2, runs:{<realCwd>|<tick>:ISO8601}, days:{<YYYY-MM-DD>:{<realCwd>:{kickoffs:N}}}}`，
//     幂等键 = **realpath(项目根)**，`at` 与 `every` 共用这张表；只在 `BOOT ok` 后写。
//     每天的分项目拉起计数（`days`）就是「今日累计 kickoff」统计，配额判据（`quotaDecision()`）读它；
//     v1（只有 runs）仍然能读 —— 升级不丢去重时间。
//   - tick 分工（PLAN §3.4）：`boot` tick 只跑无 at/every 的条目、`schedule` tick 只跑有 at/every 的，
//     两条 tick 共用同一份状态。
import fs from "node:fs";
import path from "node:path";

import { resumeSkipReason } from "./admin.mjs";
import { normalizeWorkspacePath } from "./workspaces.mjs";
import { INACTIVE_FILE, readInactiveState } from "./workspace-inactive.mjs";

export { INACTIVE_FILE };

export const BOOT_CONFIG_VERSION = 1;
export const BOOT_CONFIG_FILE = "boot-sessions.json";
export const DEFAULT_MAX_AGE_HOURS = 24;
/** 配置问题的退出码（其它一律 0）。 */
export const BOOT_EXIT_CONFIG = 2;

/** 去重状态文件（`at`/`every` 共用，键 = realpath(项目根)）。 */
export const BOOT_STATE_FILE = "boot-state.json";
/** v2 = runs + days（按天分项目的 kickoff 计数）；v1（只有 runs）仍能读。 */
export const BOOT_STATE_VERSION = 2;
export const BOOT_STATE_LEGACY_VERSIONS = [1];
/** 日计数保留天数（超过就 prune）：只用来判「今天」，留一周够查账，不让状态文件长成日志。 */
export const BOOT_DAY_KEEP = 7;

/** 精度窗口：默认 10 min（= `OnCalendar=*:0/5` 的两倍，够吸收一次漏拍）。 */
export const DEFAULT_WINDOW_MINUTES = 10;
export const MIN_WINDOW_MINUTES = 1;
export const MAX_WINDOW_MINUTES = 120;

/** `--tick` 的三个取值：boot=开机那条 timer、schedule=每 5 min 的 timer、all=手工调试。 */
export const BOOT_TICKS = ["boot", "schedule", "all"];

/**
 * 关机跨过 at 窗口后仍补跑一次的时限：**23 h，不是 24 h**。
 * pi-auto 的 BOOT_INBOX_STALE_MS 是 24 h（pi-auto/src/units/boot/index.ts:39），补跑落在 (23h,24h]
 * 会拉起会话但 INBOX 被判陈旧 —— 只有 pointers 没指令 = 空转。所以上界提前 1 h。
 */
export const AT_CATCH_UP_MS = 23 * 3_600_000;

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

/** 工作区不活跃标记文件（与 `boot-sessions.json` 同目录）。 */
export function inactiveStatePath(configDir) {
  return path.join(configDir, INACTIVE_FILE);
}

/**
 * 读不活跃标记，返回归一化路径集合（`planBootSessions` 的 `inactive` 入参）。
 * 文件不存在 / 读坏 / JSON 坏 → 空集合（不阻断 boot）。
 */
export function readInactiveWorkspaces(file) {
  return new Set(readInactiveState(file).inactive.keys());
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

// ---------- 预约：cron / at / 判定纯函数 ----------

/** 5 段 cron 的字段范围（周日既是 0 也是 7，两套写法都收）。 */
const CRON_FIELDS = [
  { name: "分", min: 0, max: 59 },
  { name: "时", min: 0, max: 23 },
  { name: "日", min: 1, max: 31 },
  { name: "月", min: 1, max: 12 },
  { name: "周", min: 0, max: 7 },
];

function cronField(raw, range, label) {
  const set = new Set();
  const parts = String(raw).split(",");
  for (const part of parts) {
    if (!part) throw new BootConfigError(`${label} 的${range.name}段有空项：${JSON.stringify(raw)}`);
    const chunks = part.split("/");
    if (chunks.length > 2) throw new BootConfigError(`${label} 的${range.name}段步长写坏了：${part}`);
    const [base, stepRaw] = chunks;
    let step = 1;
    if (stepRaw !== undefined) {
      if (!/^\d+$/.test(stepRaw) || Number(stepRaw) < 1) {
        throw new BootConfigError(`${label} 的${range.name}段步长必须是正整数：${part}`);
      }
      step = Number(stepRaw);
    }
    let lo;
    let hi;
    if (base === "*") {
      lo = range.min;
      hi = range.max;
    } else if (/^\d+$/.test(base)) {
      lo = Number(base);
      // `5/10` = 从 5 起每 10 分钟到上限（cron 的既有写法）。
      hi = stepRaw === undefined ? lo : range.max;
    } else {
      const m = /^(\d+)-(\d+)$/.exec(base);
      if (!m) throw new BootConfigError(`${label} 的${range.name}段只支持 * / n / a-b（可带 /n）：${part}`);
      lo = Number(m[1]);
      hi = Number(m[2]);
    }
    if (lo < range.min || hi > range.max) {
      throw new BootConfigError(`${label} 的${range.name}段越界（${range.min}-${range.max}）：${part}`);
    }
    if (lo > hi) throw new BootConfigError(`${label} 的${range.name}段起点大于终点：${part}`);
    for (let value = lo; value <= hi; value += step) set.add(value);
  }
  return set;
}

/**
 * 解析 5 段 cron（分 时 日 月 周）。日与周**同时**受限时按 cron 惯例取「或」，
 * 只有一个是 `*` 时按「与」—— 否则 `0 9 1 * 1` 会退化成两者必须同时满足。
 * @returns {{minutes:Set<number>,hours:Set<number>,dom:Set<number>,months:Set<number>,dow:Set<number>,domStar:boolean,dowStar:boolean,spec:string}}
 */
export function parseCronSchedule(spec, label = "every") {
  if (typeof spec !== "string") throw new BootConfigError(`${label} 必须是 5 段 cron 字符串`);
  const fields = spec.trim().split(/\s+/);
  if (spec.trim() === "" || fields.length !== 5) {
    throw new BootConfigError(`${label} 必须是 5 段 cron（分 时 日 月 周），读到 ${fields.length} 段：${JSON.stringify(spec)}`);
  }
  const [minutes, hours, dom, months, dow] = fields.map((raw, i) => cronField(raw, CRON_FIELDS[i], label));
  return { minutes, hours, dom, months, dow, domStar: fields[2] === "*", dowStar: fields[4] === "*", spec: fields.join(" ") };
}

/** 当前这一分钟是否落在 cron 的匹配集合里（**本地时区**，与 systemd 的 OnCalendar 同口径）。 */
export function cronMatches(schedule, date) {
  if (!schedule?.minutes) throw new BootConfigError("cronMatches 需要 parseCronSchedule() 的结果");
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) throw new BootConfigError("cronMatches 需要一个合法 Date");
  if (!schedule.minutes.has(date.getMinutes())) return false;
  if (!schedule.hours.has(date.getHours())) return false;
  if (!schedule.months.has(date.getMonth() + 1)) return false;
  const dow = date.getDay(); // 0=周日
  const dowMatch = schedule.dow.has(dow) || (dow === 0 && schedule.dow.has(7));
  const domMatch = schedule.dom.has(date.getDate());
  if (schedule.domStar || schedule.dowStar) return domMatch && dowMatch;
  return domMatch || dowMatch;
}

/** `YYYY-MM-DDTHH:MM`（本地时区，无秒）→ 绝对毫秒。格式/日期不合法一律 BootConfigError。 */
export function parseAtLocal(text, label = "at") {
  if (typeof text !== "string") throw new BootConfigError(`${label} 必须是 "YYYY-MM-DDTHH:MM" 字符串`);
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(text.trim());
  if (!m) {
    throw new BootConfigError(`${label} 必须形如 YYYY-MM-DDTHH:MM（本地时区，无秒），读到 ${JSON.stringify(text)}`);
  }
  const [year, month, day, hour, minute] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])];
  const date = new Date(year, month - 1, day, hour, minute, 0, 0);
  const valid =
    date.getFullYear() === year &&
    date.getMonth() === month - 1 &&
    date.getDate() === day &&
    date.getHours() === hour &&
    date.getMinutes() === minute;
  if (!valid) throw new BootConfigError(`${label} 不是合法日期时间：${JSON.stringify(text)}`);
  return date.getTime();
}

/**
 * 归一化一条的预约字段（parse 与 scheduleDecision 共用同一份校验，不抄两份）。
 * `at` 与 `every` 同时存在、`windowMinutes` 越界、`at`/cron 解析失败 ⇒ BootConfigError。
 */
export function normalizeSchedule(item, label = "session") {
  const source = item ?? {};
  const hasAt = source.at !== undefined && source.at !== null && source.at !== "";
  const hasEvery = source.every !== undefined && source.every !== null && source.every !== "";
  if (hasAt && hasEvery) {
    throw new BootConfigError(`${label} 不能同时写 at 与 every（一次性 vs 周期，语义冲突）`);
  }
  const windowMinutes = source.windowMinutes ?? DEFAULT_WINDOW_MINUTES;
  if (!Number.isInteger(windowMinutes) || windowMinutes < MIN_WINDOW_MINUTES || windowMinutes > MAX_WINDOW_MINUTES) {
    throw new BootConfigError(
      `${label}.windowMinutes 必须是 ${MIN_WINDOW_MINUTES}-${MAX_WINDOW_MINUTES} 的整数（读到 ${JSON.stringify(source.windowMinutes)}）`,
    );
  }
  return {
    atMs: hasAt ? parseAtLocal(source.at, `${label}.at`) : null,
    every: hasEvery ? parseCronSchedule(source.every, `${label}.every`) : null,
    windowMinutes,
  };
}

/**
 * 配额（日上限）。两个维度都可以单独缺省：`undefined/null` = **不限**（opt-in，默认行为不变）。
 *
 * - `kickoffsPerDay`：该 ciwd 今日累计被 `BOOT ok` 拉起的次数上限（正整数）。
 * - `costPerDayUsd`：该 cwd 今日会话累计成本（USD，取会话文件里 `usage.cost.total`）上限（正数）。
 *
 * `limits`（配置根）是全局默认，条目里的 `quota` 按字段覆盖它（不能字段写成两层真源）。
 *
 * @param {unknown} source
 * @param {string} label
 * @returns {{kickoffsPerDay:number|null, costPerDayUsd:number|null}}
 */
export function normalizeLimits(source, label = "limits") {
  if (source === undefined || source === null) return { kickoffsPerDay: null, costPerDayUsd: null };
  if (typeof source !== "object" || Array.isArray(source)) throw new BootConfigError(`${label} 必须是对象`);
  const kickoffs = source.kickoffsPerDay ?? null;
  if (kickoffs !== null && (!Number.isInteger(kickoffs) || kickoffs < 1)) {
    throw new BootConfigError(`${label}.kickoffsPerDay 必须是 ≥1 的整数（读到 ${JSON.stringify(source.kickoffsPerDay)}）`);
  }
  const cost = source.costPerDayUsd ?? null;
  if (cost !== null && (typeof cost !== "number" || !Number.isFinite(cost) || cost <= 0)) {
    throw new BootConfigError(`${label}.costPerDayUsd 必须是正数（USD，读到 ${JSON.stringify(source.costPerDayUsd)}）`);
  }
  return { kickoffsPerDay: kickoffs, costPerDayUsd: cost };
}

/** 条目配额 = 全局默认 ← 条目 `quota` 逐字段覆盖。 */
export function effectiveLimits(globals = {}, itemQuota = {}, label = "quota") {
  const base = normalizeLimits(globals, "limits");
  const own = normalizeLimits(itemQuota, label);
  return {
    kickoffsPerDay: own.kickoffsPerDay ?? base.kickoffsPerDay,
    costPerDayUsd: own.costPerDayUsd ?? base.costPerDayUsd,
  };
}

/**
 * 纯判定：这一条今天还能不能拉。不碰磁盘/网络，读数全部注入。
 *
 * 口径：先判 kickoff 次数（本地账，必得），再判成本（会话文件实测，`null` = 没有读数 ⇒ **不拦**，
 * 因为「量不到」与「超了」不是一回事；量不到会在调用方落一行 warn）。
 *
 * @param {{limits?: {kickoffsPerDay?: number|null, costPerDayUsd?: number|null}, kickoffsToday?: number, costTodayUsd?: number|null}} opts
 * @returns {{allowed:boolean, reason:"ok"|"quota_kickoffs"|"quota_cost", kickoffsToday:number, costTodayUsd:number|null, limit:{kickoffsPerDay:number|null, costPerDayUsd:number|null}}}
 */
export function quotaDecision({ limits = {}, kickoffsToday: used = 0, costTodayUsd = null } = {}) {
  const norm = normalizeLimits(limits, "quota");
  const count = Number.isFinite(used) ? used : 0;
  const base = { kickoffsToday: count, costTodayUsd, limit: norm };
  if (norm.kickoffsPerDay !== null && count >= norm.kickoffsPerDay) {
    return { ...base, allowed: false, reason: "quota_kickoffs" };
  }
  if (norm.costPerDayUsd !== null && typeof costTodayUsd === "number" && Number.isFinite(costTodayUsd)) {
    if (costTodayUsd >= norm.costPerDayUsd) return { ...base, allowed: false, reason: "quota_cost" };
  }
  return { ...base, allowed: true, reason: "ok" };
}

/** 这条属于哪条 tick（有 at/every ⇒ schedule timer；没有 ⇒ 开机那条）。 */
export function bootTickOf(item = {}) {
  const hasAt = item.at !== undefined && item.at !== null && item.at !== "";
  const hasEvery = item.every !== undefined && item.every !== null && item.every !== "";
  return hasAt || hasEvery ? "schedule" : "boot";
}

/**
 * 去重状态键 = `realCwd|tick`。**不能只用 realCwd**（R-REVIEW P2-2）：同一 cwd 同时配了
 * 「无字段」与「at」两条时，boot tick 写下的 lastRun 会让 at 条目被误判 ran_recently 而永久不补跑。
 * 加 tick 类别后，两类互不抑制；at 与 every 仍共用同一键（契约 §3.3）。
 */
export function bootStateKey(item, realCwd) {
  return `${realCwd}|${bootTickOf(item)}`;
}

/**
 * 纯判定：这一条「现在该不该拉起」。不碰磁盘/网络，时间源全部注入。
 *
 * @param {object} item   `parseBootConfig().sessions[n]`（或任何带 at/every/windowMinutes 的对象）
 * @param {number} nowMs  当前时间
 * @param {number|null} lastRunMs  state 里该 realCwd 的上次成功时间（没有 = null）
 * @returns {{run:boolean, reason:"ok"|"not_due"|"expired_at"|"ran_recently"}}
 *
 * 口径：
 *   - 无 at/every ⇒ 恒 ok（保持 R10 以前的「每次触发都判定」语义）；
 *   - at 未到 ⇒ not_due；已在 [at, at+window) ⇒ ok；窗口已过但 0 < now-at <= 23h ⇒ ok（关机补偿只补一次，
 *     靠 state 的 lastRun>=at 拦住第二次）；now-at>23h ⇒ expired_at；
 *   - every 当前分钟不匹配 ⇒ not_due；匹配但 state 的 lastRun 距 now < window ⇒ ran_recently；
 *   - 跨零点按**绝对毫秒**比较（23:59 + 10min 在次日 00:05 仍在窗口内）。
 */
export function scheduleDecision(item, nowMs = Date.now(), lastRunMs = null) {
  const { atMs, every, windowMinutes } = normalizeSchedule(item, "scheduleDecision");
  const windowMs = windowMinutes * 60_000;
  const last = Number.isFinite(lastRunMs) ? lastRunMs : null;
  if (atMs !== null) {
    if (nowMs < atMs) return { run: false, reason: "not_due" };
    // 这个 at 已经跑过（lastRun 落在 at 之后）⇒ 补跑窗口里也不再拉第二次。
    if (last !== null && last >= atMs) return { run: false, reason: "ran_recently" };
    if (nowMs < atMs + windowMs) return { run: true, reason: "ok" };
    if (nowMs - atMs <= AT_CATCH_UP_MS) return { run: true, reason: "ok" };
    return { run: false, reason: "expired_at" };
  }
  if (every) {
    if (!cronMatches(every, new Date(nowMs))) return { run: false, reason: "not_due" };
    if (last !== null && nowMs - last < windowMs) return { run: false, reason: "ran_recently" };
    return { run: true, reason: "ok" };
  }
  return { run: true, reason: "ok" };
}

// ---------- 去重状态 + 日计数（boot-state.json v2） ----------
//
// v2 = `{version:2, runs:{…}, days:{<YYYY-MM-DD>:{<realCwd>:{kickoffs:N}}}}`。
// `runs` 是 at/every 的去重（语义没变），`days` 是**今日累计 kickoff 的计数账**（配额判据读它）。
// 两者必须同文件原子写（同一个 writeFileSync）：分两个文件就会出现「计数写了、去重没写」的中间态。

export function bootStatePath(configDir) {
  return path.join(configDir, BOOT_STATE_FILE);
}

/** 本地日期键 `YYYY-MM-DD`（配额按**本机时区**跨天，与 `at`/cron 同口径）。 */
export function localDateKey(at = new Date()) {
  const date = at instanceof Date ? at : new Date(at);
  if (!Number.isFinite(date.getTime())) throw new BootConfigError("localDateKey 需要一个合法 Date");
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 本地零点（ms）：日配额与「今天已花」的成本都从这里切。 */
export function localDayStartMs(at = new Date()) {
  const date = at instanceof Date ? at : new Date(at);
  if (!Number.isFinite(date.getTime())) throw new BootConfigError("localDayStartMs 需要一个合法 Date");
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0).getTime();
}

/**
 * 读状态（v2 或 v1）。不存在 / 读不了 / JSON 坏 / 版本不认识 ⇒ 空账（去重与配额都是优化，
 * 读坏不能把开机拉起彻底挡住）；但**调用方应看到这一点**，所以 reason 也回给出去。
 *
 * @returns {{runs: Map<string, number>, days: Record<string, Record<string, {kickoffs:number}>>, version:number|null, ok:boolean, missing:boolean}}
 */
export function readBootLedger(file, { readFile = fs.readFileSync } = {}) {
  const empty = { runs: new Map(), days: {}, version: null, ok: false, missing: false };
  let raw;
  try {
    raw = readFile(file, "utf8");
  } catch (err) {
    // 文件还没生成（首次开机/刚换 state 路径）与「读坏了」必须分开：前者不该刷 warn。
    return { ...empty, missing: err?.code === "ENOENT" };
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return empty;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return empty;
  const accepted = data.version === BOOT_STATE_VERSION || BOOT_STATE_LEGACY_VERSIONS.includes(data.version);
  if (!accepted) return empty;
  const runs = new Map();
  const runsTable = data.runs;
  if (runsTable && typeof runsTable === "object" && !Array.isArray(runsTable)) {
    for (const [key, value] of Object.entries(runsTable)) {
      const ms = typeof value === "number" ? value : Date.parse(value);
      if (key && Number.isFinite(ms)) runs.set(key, ms);
    }
  }
  const days = {};
  const daysTable = data.days;
  if (daysTable && typeof daysTable === "object" && !Array.isArray(daysTable)) {
    for (const [date, byCwd] of Object.entries(daysTable)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      if (!byCwd || typeof byCwd !== "object" || Array.isArray(byCwd)) continue;
      const row = {};
      for (const [cwd, entry] of Object.entries(byCwd)) {
        const n = Number(entry?.kickoffs);
        if (!cwd || !Number.isFinite(n) || n < 0) continue;
        row[cwd] = { kickoffs: Math.floor(n) };
      }
      days[date] = row;
    }
  }
  return { runs, days, version: data.version, ok: true, missing: false };
}

/**
 * 只读去重时间（兼容旧调用点）。
 * @returns {Map<string, number>} key = realpath(项目根)|tick，value = 上次成功毫秒
 */
export function readBootState(file, opts = {}) {
  return readBootLedger(file, opts).runs;
}

/** 状态文件正文（键排序，输出可复现）。`days` 缺省为空对象。 */
export function bootStateContent(runs = new Map(), days = {}) {
  const table = {};
  for (const key of [...runs.keys()].sort()) {
    const ms = runs.get(key);
    if (Number.isFinite(ms)) table[key] = new Date(ms).toISOString();
  }
  const dayTable = {};
  for (const date of Object.keys(days).sort()) {
    const byCwd = days[date] ?? {};
    const row = {};
    for (const cwd of Object.keys(byCwd).sort()) {
      const n = Number(byCwd[cwd]?.kickoffs);
      if (Number.isFinite(n) && n > 0) row[cwd] = { kickoffs: Math.floor(n) };
    }
    if (Object.keys(row).length) dayTable[date] = row;
  }
  return `${JSON.stringify({ version: BOOT_STATE_VERSION, runs: table, days: dayTable }, null, 2)}\n`;
}

/** 只留最近 `BOOT_DAY_KEEP` 天的日计数（跨年也按字符串排序：同一格式下字典序 = 时间序）。 */
export function pruneDays(days = {}, keep = BOOT_DAY_KEEP) {
  const dates = Object.keys(days).sort();
  const drop = Math.max(0, dates.length - Math.max(1, keep));
  const kept = {};
  for (const date of dates.slice(drop)) kept[date] = days[date];
  return kept;
}

/** 当天某个项目的累计 kickoff 数（没有就 0）。 */
export function kickoffsToday(ledger, realCwd, at = new Date()) {
  const row = ledger?.days?.[localDateKey(at)] ?? {};
  return Number(row?.[realCwd]?.kickoffs) || 0;
}

/** 把一次成功的 `BOOT ok` 记进日计数（不改入参，返回新对象）。 */
export function recordKickoff(days = {}, realCwd, at = new Date()) {
  const date = localDateKey(at);
  const byCwd = { ...(days[date] ?? {}) };
  const prev = Number(byCwd[realCwd]?.kickoffs) || 0;
  byCwd[realCwd] = { kickoffs: prev + 1 };
  return pruneDays({ ...days, [date]: byCwd });
}

/** 写状态（0600；目录不存在就建）。失败抛出去 —— 调用方只记一行 warn，不改退出码。 */
export function writeBootState(
  file,
  runs = new Map(),
  { writeFile = fs.writeFileSync, mkdirSync = fs.mkdirSync, days = {} } = {},
) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFile(file, bootStateContent(runs, days), { mode: 0o600 });
}

/**
 * 解析并归一化配置（不碰磁盘）。
 * @param {string} raw
 * @returns {{version:number, sessions:Array<{cwd:string,name:string|null,model:string|null,prompt:string|null,enabled:boolean,maxAgeHours:number,at:string|null,every:string|null,windowMinutes:number}>}}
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
  // 配额：根 `limits` 是全局默认，条目 `quota` 逐字段覆盖（见 effectiveLimits）。
  const globalLimits = normalizeLimits(data.limits, "limits");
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
    // 预约字段在 parse 阶段就校验完（`at` 解析 / cron 段数与范围 / windowMinutes 越界 / 两者并存）：
    // 运行时只做纯判定，配置错误一律 exit 2，不留给「开机后才发现」。
    const schedule = normalizeSchedule(item, `sessions[${index}]`);
    return {
      cwd,
      name: optionalString(item.name, "name", index),
      model: optionalString(item.model, "model", index),
      prompt: optionalString(item.prompt, "prompt", index),
      enabled,
      maxAgeHours,
      at: schedule.atMs === null ? null : String(item.at).trim(),
      every: schedule.every === null ? null : schedule.every.spec,
      windowMinutes: schedule.windowMinutes,
      limits: effectiveLimits(globalLimits, item.quota, `sessions[${index}].quota`),
    };
  });
  return { version, sessions, limits: globalLimits };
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
 *   maxLive   服务端 `MAX_LIVE`（>0 时到达上限的条目判 `too_many_live`；0 = 不限）
 *   nowMs     判定「过期」的当前时间
 *   latestActivity  每个 cwd 的最近活动（`latestActivityByCwd()`）
 *   tick      只判哪一类条目：`boot`=无 at/every、`schedule`=有 at/every、`all`=全部（缺省）
 *   lastRun   去重状态（`readBootState()`）：key = realpath(项目根)|tick
 *   kickoffs  今日已拉起次数：`Map<string, number>`（key = realpath；`readBootLedger()` 的 days 算出来）
 *   costByCwd 今日已花成本 USD：`Map<string, number>`（key = realpath；没读数就不放这个 key）
 *   quotaDate 配额所属日期（只用于落在 decision 里方便查账；缺省取 nowMs 的本地日期）
 *   existsDir / realpath  注入点（测试不碰真实磁盘）
 *   inactive  被标记不活跃的工作区归一化路径（Set<string>）；判定链在 `disabled` 之后、`existsDir` 之前命中即 skip("inactive")
 *
 * 配额在判定链里的位置：`expired` 之后、`too_many_live` 之前 —— 已经在跑的会话报 `live` 更准确，
 * 而全局上限只是排队问题，日配额是本项目自己的硬上限（先报硬上限）。
 */
export function planBootSessions({
  sessions = [],
  live = [],
  maxLive = 0,
  nowMs = Date.now(),
  latestActivity = new Map(),
  existsDir = (p) => fs.existsSync(p),
  realpath = realpathSafe,
  tick = "all",
  lastRun = new Map(),
  kickoffs = new Map(),
  costByCwd = new Map(),
  inactive = new Set(),
} = {}) {
  const inactiveKeys = new Set();
  for (const raw of inactive instanceof Set ? inactive : Array.isArray(inactive) ? inactive : []) {
    const normalized = normalizeWorkspacePath(raw);
    if (normalized) inactiveKeys.add(normalized);
  }
  const liveKeys = new Set();
  for (const row of live) {
    if (typeof row?.cwd === "string" && row.cwd) liveKeys.add(realpath(row.cwd));
  }
  const liveBefore = liveKeys.size;
  let liveCount = liveBefore;
  const decisions = [];
  const counts = { open: 0, skip: 0 };
  for (const [index, item] of sessions.entries()) {
    // tick 分工：开机那条 timer 只跑无 at/every 的条目，每 5 min 那条只跑有 at/every 的。
    // 不属于本 tick 的条目**不进判定清单**（否则 schedule tick 每 5 分钟就往 journal 刷一遍
    // 「开机条目不该由我管」的噪音，而 boot tick 一天只说一次话）。
    if (tick !== "all" && bootTickOf(item) !== tick) continue;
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
    // 预约层放在判定链**最前面**（disabled 之前、任何 openSession/promptSession 之前）：
    // 没到点就不该花 IO 去 existsSync / 也不该碰会话。没有 at/every 时它恒返回 ok（R10 语义不变）。
    const schedule = scheduleDecision(item, nowMs, lastRun.get(bootStateKey(item, realCwd)) ?? null);
    if (!schedule.run) {
      skip(schedule.reason);
      continue;
    }
    if (!item.enabled) {
      skip("disabled");
      continue;
    }
    // 用户主动标记不活跃的工作区：开机/预约都不拉起（mobile-ux-r1 契约 A）。
    // 放在 enabled 之后、existsDir 之前：禁用项仍报 disabled；不活跃项不再花 IO 去 existsSync。
    if (inactiveKeys.has(normalizeWorkspacePath(item.cwd))) {
      skip("inactive");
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
    // 日配额：kickoff 次数是先判的硬上限（本地账必得），成本是实测读数（没读数就不拦）。
    const quota = quotaDecision({
      limits: item.limits ?? {},
      kickoffsToday: kickoffs.get(realCwd) ?? 0,
      costTodayUsd: costByCwd.has(realCwd) ? costByCwd.get(realCwd) : null,
    });
    if (!quota.allowed) {
      counts.skip += 1;
      decisions.push({
        ...base,
        action: "skip",
        reason: quota.reason,
        quota: {
          kickoffsToday: quota.kickoffsToday,
          costTodayUsd: quota.costTodayUsd,
          limit: quota.limit,
        },
      });
      continue;
    }
    if (maxLive > 0 && liveCount >= maxLive) {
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

/** prompt 失败时的重试退避（最多重试 3 次，总等待 3.5 s < 4 s）；sleep 可注入以便单测不真等。 */
export const PROMPT_RETRY_DELAYS = [500, 1000, 2000];

/**
 * 执行判定结果。`openSession` / `promptSession` 注入（CLI 传 HTTP 调用，测试传假实现）。
 *
 * median-boot-forensics-r1：prompt 失败不再直接 continue —— 同一会话重试至多 3 次
 * （`PROMPT_RETRY_DELAYS`），仍失败则调 `stopSession(id)` 停掉本次刚开的会话并返回
 * `skip reason=prompt_rejected`（带 `openedId` / `promptFailed:true`，调用方据此为 one-shot
 * `at` 条目落 runs 去重，避免下一个 5 分钟 tick 反复 spawn）。
 *
 * @param {object} opts
 *   decisions        `planBootSessions().decisions`
 *   openSession      `async ({cwd,name,model,prompt}) => ({id})`
 *   promptSession    `async (id, text) => void`
 *   stopSession      `async (id) => void`：停掉本次刚开的会话（不删文件；CLI 传 `DELETE /v1/sessions/:id`）
 *   sleep            `async (ms) => void`：重试退避（默认真 setTimeout；测试注入假实现）
 *   log              `(line:string) => void`：一行一条，单位是 journal 的原始行
 *   dryRun           true = 一条都不真开，只按判定打日志
 */
export async function executeBoot({
  decisions = [],
  openSession,
  promptSession,
  stopSession = async () => {},
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = () => {},
  dryRun = false,
} = {}) {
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
      session = await openSession({ cwd: decision.cwd, name: decision.name, model: decision.model, prompt: decision.prompt });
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
      let lastErr = null;
      for (let attempt = 0; attempt <= PROMPT_RETRY_DELAYS.length; attempt++) {
        try {
          await promptSession(id, decision.prompt);
          promptSent = true;
          break;
        } catch (err) {
          lastErr = err;
          if (attempt < PROMPT_RETRY_DELAYS.length) await sleep(PROMPT_RETRY_DELAYS[attempt]);
        }
      }
      if (!promptSent) {
        const reason = promptFailureReason(lastErr);
        // 停掉本次刚开的会话：否则它占着 live 位（且按旧指针空转），直到 idle 被 reap。
        try {
          await stopSession(id);
        } catch (err) {
          log(`BOOT warn stop_failed id=${id} err=${err?.message ?? err}`);
        }
        skipped.push({ ...decision, action: "skip", reason, id, openedId: id, promptFailed: true });
        log(`BOOT skip cwd=${decision.realCwd} reason=${reason}`);
        continue;
      }
    }
    opened.push({ ...decision, id, promptSent });
    log(`BOOT ok id=${id ?? "?"} cwd=${decision.realCwd} prompt=${promptSent ? "sent" : "none"}`);
  }
  return { opened, skipped };
}
