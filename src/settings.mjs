// 运行时可改的 hub 设置（`~/.config/pi-hub/settings.json`）。
//
// 为什么要有这一层：`PI_HUB_MAX_LIVE` 以前只能在 systemd unit / shell 里写死，
// 想从 5 改成 8 就得改 unit 再重启 hub（web/App 完全够不着）。现在上限是**用户设置**：
// 优先级 `settings.json` > `PI_HUB_MAX_LIVE` > 默认 0（不限），运行时现读（`registry.open` 每次读），
// 改完不用重启进程就生效；env 只剩「部署默认种子」的作用。
//
// 同一层还收 r9 的三项部署配置（以前只活在 systemd unit env 里，任何非 systemd 启动都会静默丢）：
// `extraSessionDirs`（额外会话库根）、`updateCommand`（自更新命令）、`allowSelfUpdate`（自更新开关）。
// 优先级统一是 settings.json > env > 默认（env 只是部署种子）；`extraSessionDirs` 例外地取**并集**：
// 老 unit 里的 `PI_HUB_EXTRA_SESSION_DIRS` 继续生效，settings 里新加的目录不用等重启。
//
// 文件纪律与 listen.json 一致：目录 0700、文件 0600、tmp+rename 原子替换；坏 JSON / 坏字段
// 绝不因此起不来 —— 只当这一层没提供值，并把错误带回去给 `pi-hub status` / `pi-hub install` 显示。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveConfigDir } from "./config-dir.mjs";

export const SETTINGS_FILE_NAME = "settings.json";
export const DEFAULT_MAX_LIVE = 0;
/** 自更新开关默认值：D32 恢复手机端主动热更新 → 正常受支持部署默认允许主动更新；显式关闭仍生效。 */
export const DEFAULT_ALLOW_SELF_UPDATE = true;
/** 重启/更新后恢复中断会话的默认值：T5 冻结 → 默认关（显式 resumeAfterRestart=true / PI_HUB_RESUME_AFTER_RESTART=1 才恢复）。 */
export const DEFAULT_RESUME_AFTER_RESTART = false;
/** 上限取值范围：0 = 不限（默认）；1_000_000 只为防误填天文数字，不再是 32 的硬天花板。 */
export const MIN_MAX_LIVE = 0;
export const MAX_MAX_LIVE = 1_000_000;
/**
 * 自动更新默认值：
 *   boot=false       —— T5 冻结：默认关（旧行为 boot on 需显式 settings.autoUpdate.boot=true / PI_HUB_AUTO_UPDATE_BOOT=on）
 *   idle=false       —— 空闲时段自动更新默认关，由用户显式开启
 *   at="03:00"       —— 每日从这时起进入可更新窗口（本地时间）
 *   idleMinutes=10   —— 窗口内还需连续空闲这么久才触发，避免打断刚结束的会话
 */
export const DEFAULT_AUTO_UPDATE = Object.freeze({ boot: false, idle: false, at: "03:00", idleMinutes: 10 });
const AUTO_UPDATE_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const AUTO_UPDATE_MAX_IDLE_MINUTES = 1440;

function normalizeBooleanString(value) {
  const raw = String(value ?? "").trim().toLowerCase();
  if (["1", "true", "on", "yes"].includes(raw)) return true;
  if (["0", "false", "off", "no"].includes(raw)) return false;
  return null;
}

/**
 * 规范化 autoUpdate（只接受认识的字段；非法字段不抛，进 warnings 交由调用方展示）。
 * @returns {{value:{boot?:boolean,idle?:boolean,at?:string,idleMinutes?:number}, warnings:string[]}}
 */
export function normalizeAutoUpdate(value, { file = "settings.json" } = {}) {
  const warnings = [];
  if (value === undefined || value === null) return { value: {}, warnings };
  if (typeof value !== "object" || Array.isArray(value)) {
    warnings.push(`${file} 的 autoUpdate 必须是对象，已忽略：${JSON.stringify(value)}`);
    return { value: {}, warnings };
  }
  const out = {};
  if (Object.prototype.hasOwnProperty.call(value, "boot")) {
    if (typeof value.boot === "boolean") out.boot = value.boot;
    else warnings.push(`${file} 的 autoUpdate.boot 必须是布尔值，已忽略：${JSON.stringify(value.boot)}`);
  }
  if (Object.prototype.hasOwnProperty.call(value, "idle")) {
    if (typeof value.idle === "boolean") out.idle = value.idle;
    else warnings.push(`${file} 的 autoUpdate.idle 必须是布尔值，已忽略：${JSON.stringify(value.idle)}`);
  }
  if (Object.prototype.hasOwnProperty.call(value, "at")) {
    if (typeof value.at === "string" && AUTO_UPDATE_TIME_RE.test(value.at.trim())) out.at = value.at.trim();
    else warnings.push(`${file} 的 autoUpdate.at 必须是 HH:MM（00:00–23:59），已忽略：${JSON.stringify(value.at)}`);
  }
  if (Object.prototype.hasOwnProperty.call(value, "idleMinutes")) {
    const n = typeof value.idleMinutes === "string" && /^\d+$/.test(value.idleMinutes.trim()) ? Number(value.idleMinutes.trim()) : value.idleMinutes;
    if (typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= AUTO_UPDATE_MAX_IDLE_MINUTES) out.idleMinutes = n;
    else warnings.push(`${file} 的 autoUpdate.idleMinutes 必须是 0–${AUTO_UPDATE_MAX_IDLE_MINUTES} 的整数，已忽略：${JSON.stringify(value.idleMinutes)}`);
  }
  return { value: out, warnings };
}

/**
 * 额外会话库根的规范化：接受字符串数组（或冒号分隔的字符串，env 口径）。
 * 每项 `~` 展开 → 必须是绝对路径 → 按真实路径去重；非法项**忽略**并进 `warnings`（不因此报错）。
 * @param {unknown} value
 * @param {{home?:string}} [opts]
 * @returns {{dirs:string[], warnings:string[]}}
 */
export function normalizeExtraSessionDirs(value, { home = os.homedir() } = {}) {
  const warnings = [];
  if (value === undefined || value === null || value === "") return { dirs: [], warnings };
  const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(path.delimiter) : null;
  if (list === null) {
    warnings.push(`extraSessionDirs 必须是字符串数组（收到 ${JSON.stringify(value)}），这一项忽略`);
    return { dirs: [], warnings };
  }
  const dirs = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== "string" || !item.trim()) {
      warnings.push(`extraSessionDirs 里有非字符串/空项（${JSON.stringify(item)}），已忽略`);
      continue;
    }
    let dir = item.trim();
    if (dir === "~") dir = home;
    else if (dir.startsWith("~/")) dir = path.join(home, dir.slice(2));
    if (!path.isAbsolute(dir)) {
      warnings.push(`extraSessionDirs 的 ${dir} 不是绝对路径，已忽略`);
      continue;
    }
    const resolved = path.resolve(dir);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    dirs.push(resolved);
  }
  return { dirs, warnings };
}

export function defaultConfigDir(env = process.env) {
  return resolveConfigDir(env);
}

export function settingsFile(configDir = defaultConfigDir()) {
  return path.join(configDir, SETTINGS_FILE_NAME);
}

/** 宽度口径：接受正整数与纯数字字符串（`"5"`），其它一律 null（调用方决定报错还是忽略）。 */
export function normalizeMaxLive(value) {
  if (typeof value === "string" && /^\d+$/.test(value.trim())) value = Number(value.trim());
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  if (value < MIN_MAX_LIVE || value > MAX_MAX_LIVE) return null;
  return value;
}

export function isThinkingLevel(value) {
  return ["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(value);
}

// 只拆首个斜杠：模型 id 本身可以包含 /。API 写入时还要与 pi 的模型表精确匹配。
export function isModelRef(value) {
  return typeof value === "string" && value.length <= 512 && /^[^/\s\x00-\x1f\x7f]+\/[^\s\x00-\x1f\x7f]+$/u.test(value);
}

const sessionDefaults = { defaultModel: isModelRef, defaultThinkingLevel: isThinkingLevel };

/**
 * 读 settings.json。
 * @returns {{file:string, raw:object, maxLive:number|null, defaultModel:string|null, defaultThinkingLevel:string|null, extraSessionDirs:string[], updateCommand:string|null, allowSelfUpdate:boolean|null, warnings:string[], error:string|null, corrupt:boolean}}
 *   `error` 只描述文件层 + maxLive 的问题（老调用方按它报警）；`warnings` 是其余字段的非法项。不抛异常。
 */
export function readSettings(configDir = defaultConfigDir()) {
  const file = settingsFile(configDir);
  const out = {
    file,
    raw: {},
    maxLive: null,
    defaultModel: null,
    defaultThinkingLevel: null,
    extraSessionDirs: [],
    updateCommand: null,
    allowSelfUpdate: null,
    resumeAfterRestart: null,
    autoUpdate: null,
    warnings: [],
    error: null,
    corrupt: false,
  };
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") out.error = `读不了 ${file}: ${err.message}`;
    return out;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    out.error = `${file} 不是合法 JSON（${err.message}），这一层按空值处理`;
    out.corrupt = true;
    return out;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    out.error = `${file} 顶层必须是对象，这一层按空值处理`;
    out.corrupt = true;
    return out;
  }
  out.raw = parsed;
  for (const [key, valid] of Object.entries(sessionDefaults)) {
    if (parsed[key] == null) continue;
    if (valid(parsed[key])) out[key] = parsed[key];
    else out.warnings.push(`${file} 的 ${key} 非法，已忽略`);
  }
  if (parsed.maxLive !== undefined) {
    const normalized = normalizeMaxLive(parsed.maxLive);
    if (normalized === null) {
      out.error = `${file} 的 maxLive 非法（需 ${MIN_MAX_LIVE}–${MAX_MAX_LIVE} 的整数，0=不限）：${JSON.stringify(parsed.maxLive)}`;
    } else {
      out.maxLive = normalized;
    }
  }
  if (parsed.extraSessionDirs !== undefined) {
    const { dirs, warnings } = normalizeExtraSessionDirs(parsed.extraSessionDirs);
    out.extraSessionDirs = dirs;
    out.warnings.push(...warnings);
  }
  if (parsed.updateCommand !== undefined) {
    const command = typeof parsed.updateCommand === "string" ? parsed.updateCommand.trim() : "";
    if (command) out.updateCommand = command;
    else out.warnings.push(`${file} 的 updateCommand 必须是非空字符串，已忽略：${JSON.stringify(parsed.updateCommand)}`);
  }
  if (parsed.allowSelfUpdate !== undefined) {
    if (typeof parsed.allowSelfUpdate === "boolean") out.allowSelfUpdate = parsed.allowSelfUpdate;
    else out.warnings.push(`${file} 的 allowSelfUpdate 必须是布尔值，已忽略：${JSON.stringify(parsed.allowSelfUpdate)}`);
  }
  if (parsed.resumeAfterRestart !== undefined) {
    if (typeof parsed.resumeAfterRestart === "boolean") out.resumeAfterRestart = parsed.resumeAfterRestart;
    else out.warnings.push(`${file} 的 resumeAfterRestart 必须是布尔值，已忽略：${JSON.stringify(parsed.resumeAfterRestart)}`);
  }
  if (parsed.autoUpdate !== undefined) {
    const { value, warnings } = normalizeAutoUpdate(parsed.autoUpdate, { file });
    out.autoUpdate = value;
    out.warnings.push(...warnings);
  }
  return out;
}

/**
 * 生效上限 + 来源（`settings` / `env` / `default`）。
 * 每次调用都现读文件：改完立即生效，不需要重启 hub（打开会话时判定）。
 */
/**
 * 生效的额外会话库根：env（`PI_HUB_EXTRA_SESSION_DIRS`，冒号分隔，老 unit 兼容）
 * ∪ settings（`extraSessionDirs`，运行时读）。两者都规范化、按真实路径去重，env 在前。
 * **每次调用都现读 settings.json**：写进 settings 后下一次扫描即生效，不需要重启 hub。
 * @returns {{dirs:string[], envDirs:string[], settingsDirs:string[], source:"env+settings"|"settings"|"env"|"default", warnings:string[], file:string}}
 */
export function extraSessionDirs({ env = process.env, configDir = defaultConfigDir() } = {}) {
  const settings = readSettings(configDir);
  const envNormalized = normalizeExtraSessionDirs(env.PI_HUB_EXTRA_SESSION_DIRS ?? "");
  const dirs = [...new Set([...envNormalized.dirs, ...settings.extraSessionDirs])];
  const source = envNormalized.dirs.length
    ? settings.extraSessionDirs.length
      ? "env+settings"
      : "env"
    : settings.extraSessionDirs.length
      ? "settings"
      : "default";
  return {
    dirs,
    envDirs: envNormalized.dirs,
    settingsDirs: settings.extraSessionDirs,
    source,
    warnings: [...envNormalized.warnings, ...settings.warnings],
    file: settings.file,
  };
}

/**
 * 自更新命令：settings.updateCommand > `PI_HUB_UPDATE_CMD` > 默认 npm 全局装（`value:null`）。
 * @returns {{value:string|null, source:"settings"|"env"|"default", file:string}}
 */
export function resolveUpdateCommand({ env = process.env, configDir = defaultConfigDir() } = {}) {
  const settings = readSettings(configDir);
  if (settings.updateCommand !== null) return { value: settings.updateCommand, source: "settings", file: settings.file };
  const fromEnv = String(env.PI_HUB_UPDATE_CMD ?? "").trim();
  if (fromEnv) return { value: fromEnv, source: "env", file: settings.file };
  return { value: null, source: "default", file: settings.file };
}

/**
 * 自更新开关：settings.allowSelfUpdate > `PI_HUB_ALLOW_SELF_UPDATE` > 默认 false（T5 冻结；显式开才允许）。
 * env 只有 `1` 算显式开；其它非空值（`0` 等）算显式关（保持 `!= "1"` 即关闭的旧口径），未设回落默认。
 * @returns {{value:boolean, source:"settings"|"env"|"default", file:string}}
 */
export function resolveAllowSelfUpdate({ env = process.env, configDir = defaultConfigDir() } = {}) {
  const settings = readSettings(configDir);
  // 坏配置/坏字段不得静默当作默认开启：明确拒绝并让调用方讲明原因（旧服务与更新入口保留）。
  if (settings.corrupt) {
    return { value: false, source: "settings", file: settings.file, corrupt: true, error: settings.error ?? "settings.json corrupt" };
  }
  if (settings.allowSelfUpdate !== null) return { value: settings.allowSelfUpdate, source: "settings", file: settings.file };
  const badField = (settings.warnings ?? []).find((w) => String(w).includes("allowSelfUpdate"));
  if (badField) {
    return { value: false, source: "settings", file: settings.file, corrupt: true, error: badField };
  }
  const fromEnv = String(env.PI_HUB_ALLOW_SELF_UPDATE ?? "").trim();
  if (fromEnv) return { value: fromEnv === "1", source: "env", file: settings.file };
  return { value: DEFAULT_ALLOW_SELF_UPDATE, source: "default", file: settings.file };
}

/**
 * 重启后是否恢复中断会话的开关，三源优先级：`settings.json` > `PI_HUB_RESUME_AFTER_RESTART`(1/0) > legacy。
 * `value:null` = 这一层没给值（调用方回落到 legacy admin.json，再回落默认 false，见 DEFAULT_RESUME_AFTER_RESTART）。
 * @returns {{value:boolean|null, source:"settings"|"env"|"default", file:string}}
 */
export function resolveResumeAfterRestart({ env = process.env, configDir = defaultConfigDir() } = {}) {
  const settings = readSettings(configDir);
  if (settings.resumeAfterRestart !== null) return { value: settings.resumeAfterRestart, source: "settings", file: settings.file };
  const fromEnv = String(env.PI_HUB_RESUME_AFTER_RESTART ?? "").trim();
  if (fromEnv === "1") return { value: true, source: "env", file: settings.file };
  if (fromEnv === "0") return { value: false, source: "env", file: settings.file };
  return { value: null, source: "default", file: settings.file };
}

/**
 * 自动更新配置的生效值：settings.autoUpdate 逐字段 > env 种子 > 默认。
 * env：PI_HUB_AUTO_UPDATE_BOOT / PI_HUB_AUTO_UPDATE_IDLE（on/off/1/0）、
 * PI_HUB_AUTO_UPDATE_AT（HH:MM）、PI_HUB_AUTO_UPDATE_IDLE_MINUTES（整数）。
 * @returns {{value:{boot:boolean,idle:boolean,at:string,idleMinutes:number}, sources:{boot:string,idle:string,at:string,idleMinutes:string}, file:string, warnings:string[]}}
 */
export function resolveAutoUpdate({ env = process.env, configDir = defaultConfigDir() } = {}) {
  const settings = readSettings(configDir);
  const fromSettings = settings.autoUpdate ?? {};
  const warnings = [...(settings.warnings ?? [])];
  const pick = (key, envKey, parseEnv, fallback) => {
    if (Object.prototype.hasOwnProperty.call(fromSettings, key)) return { value: fromSettings[key], source: "settings" };
    if (env[envKey] !== undefined && String(env[envKey]).trim() !== "") {
      const parsed = parseEnv(env[envKey]);
      if (parsed !== null) return { value: parsed, source: "env" };
      warnings.push(`${envKey} 非法，已忽略：${JSON.stringify(env[envKey])}`);
    }
    return { value: fallback, source: "default" };
  };
  const boot = pick("boot", "PI_HUB_AUTO_UPDATE_BOOT", normalizeBooleanString, DEFAULT_AUTO_UPDATE.boot);
  const idle = pick("idle", "PI_HUB_AUTO_UPDATE_IDLE", normalizeBooleanString, DEFAULT_AUTO_UPDATE.idle);
  const at = pick(
    "at",
    "PI_HUB_AUTO_UPDATE_AT",
    (v) => (typeof v === "string" && AUTO_UPDATE_TIME_RE.test(v.trim()) ? v.trim() : null),
    DEFAULT_AUTO_UPDATE.at,
  );
  const idleMinutes = pick(
    "idleMinutes",
    "PI_HUB_AUTO_UPDATE_IDLE_MINUTES",
    (v) => {
      const n = Number(v);
      return Number.isInteger(n) && n >= 0 && n <= AUTO_UPDATE_MAX_IDLE_MINUTES ? n : null;
    },
    DEFAULT_AUTO_UPDATE.idleMinutes,
  );
  return {
    value: { boot: boot.value, idle: idle.value, at: at.value, idleMinutes: idleMinutes.value },
    sources: { boot: boot.source, idle: idle.source, at: at.source, idleMinutes: idleMinutes.source },
    file: settings.file,
    warnings,
  };
}

/**
 * `pi-hub status` / `pi-hub install` 的「部署配置来源」表（r9 三项 + autoUpdate；maxLive 另有一行）。
 * 目的是让「少数据」一眼可见：实例没有 unit env 时，这几行会写 `默认` 而不是默默什么都不扫。
 * @returns {Array<{key:string, value:any, source:string, file:string}>}
 */
export function deploymentConfigRows({ env = process.env, configDir = defaultConfigDir() } = {}) {
  const extra = extraSessionDirs({ env, configDir });
  const update = resolveUpdateCommand({ env, configDir });
  const allow = resolveAllowSelfUpdate({ env, configDir });
  const auto = resolveAutoUpdate({ env, configDir });
  const autoSource = Object.values(auto.sources).every((s) => s === "default")
    ? "default"
    : Object.values(auto.sources).some((s) => s === "settings")
      ? Object.values(auto.sources).some((s) => s === "env")
        ? "env+settings"
        : "settings"
      : "env";
  return [
    { key: "extraSessionDirs", value: extra.dirs, source: extra.source, file: extra.file },
    { key: "updateCommand", value: update.value ?? "npm i -g pi-hub-server@latest", source: update.source, file: update.file },
    { key: "allowSelfUpdate", value: allow.value, source: allow.source, file: allow.file },
    { key: "autoUpdate", value: auto.value, source: autoSource, file: auto.file },
  ];
}

/** 一行的值怎么展示（`extraSessionDirs` 报个数，autoUpdate 报开关/时间，其余报原值）。 */
export function formatConfigValue(row) {
  if (row.key === "extraSessionDirs") return `${row.value.length} 个`;
  if (row.key === "autoUpdate") {
    const v = row.value;
    return `boot=${v.boot ? "on" : "off"} idle=${v.idle ? `on@${v.at}(空闲${v.idleMinutes}分钟)` : "off"}`;
  }
  return String(row.value);
}

/** 配置来源的展示口径（status 与 install 用同一套词）。 */
export function describeConfigSource(source) {
  if (source === "settings") return "from settings";
  if (source === "env") return "from env";
  if (source === "env+settings") return "from env+settings";
  return "默认";
}

export function resolveMaxLive({ env = process.env, configDir = defaultConfigDir() } = {}) {
  const settings = readSettings(configDir);
  if (settings.maxLive !== null) return { value: settings.maxLive, source: "settings", file: settings.file, error: settings.error };
  const fromEnv = normalizeMaxLive(env.PI_HUB_MAX_LIVE);
  if (fromEnv !== null) return { value: fromEnv, source: "env", file: settings.file, error: settings.error };
  return { value: DEFAULT_MAX_LIVE, source: "default", file: settings.file, error: settings.error };
}

/**
 * 写设置（浅合并：保留未知键，避免把未来版本的字段冲掉）。
 * @param {{maxLive?:number|string|null, defaultModel?:string|null, defaultThinkingLevel?:string|null, extraSessionDirs?:string[]|null, updateCommand?:string|null, allowSelfUpdate?:boolean|null, resumeAfterRestart?:boolean|null}} patch
 *   传 `null` = 删掉这一项（回落到 env/默认）
 * @returns {{file:string, raw:object, maxLive:number|null, warnings:string[], effective:{value:number,source:string}}}
 */
export function saveSettings(patch = {}, configDir = defaultConfigDir()) {
  const file = settingsFile(configDir);
  const existing = readSettings(configDir);
  // 坏文件不静默覆盖（那是用户/上手写的设置，可能是格式错；让人自己修或删），
  // 只有「字段非法但结构还能读」时才允许就地改写。
  if (existing.corrupt) throw new Error(existing.error);
  const raw = { ...(existing.raw ?? {}) };
  for (const [key, valid] of Object.entries(sessionDefaults)) {
    if (!Object.hasOwn(patch, key)) continue;
    if (patch[key] === null) delete raw[key];
    else if (valid(patch[key])) raw[key] = patch[key];
    else throw new Error(`invalid ${key}`);
  }
  if (Object.prototype.hasOwnProperty.call(patch, "maxLive")) {
    if (patch.maxLive === null) {
      delete raw.maxLive;
    } else {
      const normalized = normalizeMaxLive(patch.maxLive);
      if (normalized === null) {
        throw new Error(`maxLive 必须是 ${MIN_MAX_LIVE}–${MAX_MAX_LIVE} 的整数，0=不限（收到 ${JSON.stringify(patch.maxLive)}）`);
      }
      raw.maxLive = normalized;
    }
  }
  const warnings = [];
  if (Object.prototype.hasOwnProperty.call(patch, "extraSessionDirs")) {
    if (patch.extraSessionDirs === null) {
      delete raw.extraSessionDirs;
    } else {
      const normalized = normalizeExtraSessionDirs(patch.extraSessionDirs);
      warnings.push(...normalized.warnings);
      raw.extraSessionDirs = normalized.dirs;
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, "updateCommand")) {
    if (patch.updateCommand === null) {
      delete raw.updateCommand;
    } else {
      const command = typeof patch.updateCommand === "string" ? patch.updateCommand.trim() : "";
      if (!command) throw new Error(`updateCommand 必须是非空字符串（收到 ${JSON.stringify(patch.updateCommand)}）`);
      raw.updateCommand = command;
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, "allowSelfUpdate")) {
    if (patch.allowSelfUpdate === null) delete raw.allowSelfUpdate;
    else if (typeof patch.allowSelfUpdate === "boolean") raw.allowSelfUpdate = patch.allowSelfUpdate;
    else throw new Error(`allowSelfUpdate 必须是布尔值（收到 ${JSON.stringify(patch.allowSelfUpdate)}）`);
  }
  if (Object.prototype.hasOwnProperty.call(patch, "resumeAfterRestart")) {
    if (patch.resumeAfterRestart === null) delete raw.resumeAfterRestart;
    else if (typeof patch.resumeAfterRestart === "boolean") raw.resumeAfterRestart = patch.resumeAfterRestart;
    else throw new Error(`resumeAfterRestart 必须是布尔值（收到 ${JSON.stringify(patch.resumeAfterRestart)}）`);
  }
  if (Object.prototype.hasOwnProperty.call(patch, "autoUpdate")) {
    if (patch.autoUpdate === null) {
      delete raw.autoUpdate;
    } else {
      if (!patch.autoUpdate || typeof patch.autoUpdate !== "object" || Array.isArray(patch.autoUpdate)) {
        throw new Error(`autoUpdate 必须是对象（收到 ${JSON.stringify(patch.autoUpdate)}）`);
      }
      const { value, warnings: autoWarnings } = normalizeAutoUpdate(patch.autoUpdate, { file });
      if (autoWarnings.length) throw new Error(autoWarnings.join("；"));
      const merged = { ...(raw.autoUpdate && typeof raw.autoUpdate === "object" && !Array.isArray(raw.autoUpdate) ? raw.autoUpdate : {}) };
      for (const key of Object.keys(patch.autoUpdate)) {
        if (Object.prototype.hasOwnProperty.call(value, key)) merged[key] = value[key];
      }
      raw.autoUpdate = merged;
    }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  const effective = resolveMaxLive({ configDir });
  return { file, raw, maxLive: raw.maxLive ?? null, warnings, effective };
}
