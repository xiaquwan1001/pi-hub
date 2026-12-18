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
/** 自更新开关默认值（dispatch-r17：客户端远程更新/重启默认开）。 */
export const DEFAULT_ALLOW_SELF_UPDATE = true;
/** 重启/更新后恢复中断会话的默认值（dispatch-r17：三源都未给值时也开）。 */
export const DEFAULT_RESUME_AFTER_RESTART = true;
/** 上限取值范围：0 = 不限（默认）；1_000_000 只为防误填天文数字，不再是 32 的硬天花板。 */
export const MIN_MAX_LIVE = 0;
export const MAX_MAX_LIVE = 1_000_000;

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

/**
 * 读 settings.json。
 * @returns {{file:string, raw:object, maxLive:number|null, extraSessionDirs:string[], updateCommand:string|null, allowSelfUpdate:boolean|null, warnings:string[], error:string|null, corrupt:boolean}}
 *   `error` 只描述文件层 + maxLive 的问题（老调用方按它报警）；`warnings` 是其余字段的非法项。不抛异常。
 */
export function readSettings(configDir = defaultConfigDir()) {
  const file = settingsFile(configDir);
  const out = {
    file,
    raw: {},
    maxLive: null,
    extraSessionDirs: [],
    updateCommand: null,
    allowSelfUpdate: null,
    resumeAfterRestart: null,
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
 * 自更新开关：settings.allowSelfUpdate > `PI_HUB_ALLOW_SELF_UPDATE` > 默认 true（dispatch-r17）。
 * env 只有 `1` 算显式开；其它非空值（`0` 等）算显式关（保持 `!= "1"` 即关闭的旧口径），未设回落默认。
 * @returns {{value:boolean, source:"settings"|"env"|"default", file:string}}
 */
export function resolveAllowSelfUpdate({ env = process.env, configDir = defaultConfigDir() } = {}) {
  const settings = readSettings(configDir);
  if (settings.allowSelfUpdate !== null) return { value: settings.allowSelfUpdate, source: "settings", file: settings.file };
  const fromEnv = String(env.PI_HUB_ALLOW_SELF_UPDATE ?? "").trim();
  if (fromEnv) return { value: fromEnv === "1", source: "env", file: settings.file };
  return { value: DEFAULT_ALLOW_SELF_UPDATE, source: "default", file: settings.file };
}

/**
 * 重启后是否恢复中断会话的开关，三源优先级：`settings.json` > `PI_HUB_RESUME_AFTER_RESTART`(1/0) > legacy。
 * `value:null` = 这一层没给值（调用方回落到 legacy admin.json，再回落默认 true，见 DEFAULT_RESUME_AFTER_RESTART）。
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
 * `pi-hub status` / `pi-hub install` 的「部署配置来源」表（只报 r9 的三项；maxLive 另有一行）。
 * 目的是让「少数据」一眼可见：实例没有 unit env 时，这几行会写 `默认` 而不是默默什么都不扫。
 * @returns {Array<{key:string, value:any, source:string, file:string}>}
 */
export function deploymentConfigRows({ env = process.env, configDir = defaultConfigDir() } = {}) {
  const extra = extraSessionDirs({ env, configDir });
  const update = resolveUpdateCommand({ env, configDir });
  const allow = resolveAllowSelfUpdate({ env, configDir });
  return [
    { key: "extraSessionDirs", value: extra.dirs, source: extra.source, file: extra.file },
    { key: "updateCommand", value: update.value ?? "npm i -g pi-hub-server@latest", source: update.source, file: update.file },
    { key: "allowSelfUpdate", value: allow.value, source: allow.source, file: allow.file },
  ];
}

/** 一行的值怎么展示（`extraSessionDirs` 报个数，其余报原值）。 */
export function formatConfigValue(row) {
  if (row.key === "extraSessionDirs") return `${row.value.length} 个`;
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
 * @param {{maxLive?:number|string|null, extraSessionDirs?:string[]|null, updateCommand?:string|null, allowSelfUpdate?:boolean|null, resumeAfterRestart?:boolean|null}} patch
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
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  const effective = resolveMaxLive({ configDir });
  return { file, raw, maxLive: raw.maxLive ?? null, warnings, effective };
}
