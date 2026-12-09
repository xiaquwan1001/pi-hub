// 运行时可改的 hub 设置（`~/.config/pi-hub/settings.json`）。
//
// 为什么要有这一层：`PI_HUB_MAX_LIVE` 以前只能在 systemd unit / shell 里写死，
// 想从 5 改成 8 就得改 unit 再重启 hub（web/App 完全够不着）。现在上限是**用户设置**：
// 优先级 `settings.json` > `PI_HUB_MAX_LIVE` > 默认 3，运行时现读（`registry.open` 每次读），
// 改完不用重启进程就生效；env 只剩「部署默认种子」的作用。
//
// 文件纪律与 listen.json 一致：目录 0700、文件 0600、tmp+rename 原子替换；坏 JSON / 坏字段
// 绝不因此起不来 —— 只当这一层没提供值，并把错误带回去给 `pi-hub status` / `pi-hub install` 显示。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SETTINGS_FILE_NAME = "settings.json";
export const DEFAULT_MAX_LIVE = 3;
/** 上限的取值范围：1 没意义（连首屏都开不了），32 是「本机内存/进程数」的现实天花板。 */
export const MIN_MAX_LIVE = 1;
export const MAX_MAX_LIVE = 32;

export function defaultConfigDir(env = process.env) {
  return env.PI_HUB_CONFIG_DIR || path.join(os.homedir(), ".config", "pi-hub");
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
 * @returns {{file:string, raw:object, maxLive:number|null, error:string|null}}
 *   `error` 只描述文件层的问题（坏 JSON / 字段非法）；不抛异常。
 */
export function readSettings(configDir = defaultConfigDir()) {
  const file = settingsFile(configDir);
  const out = { file, raw: {}, maxLive: null, error: null, corrupt: false };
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
      out.error = `${file} 的 maxLive 非法（需 ${MIN_MAX_LIVE}–${MAX_MAX_LIVE} 的整数）：${JSON.stringify(parsed.maxLive)}`;
    } else {
      out.maxLive = normalized;
    }
  }
  return out;
}

/**
 * 生效上限 + 来源（`settings` / `env` / `default`）。
 * 每次调用都现读文件：改完立即生效，不需要重启 hub（打开会话时判定）。
 */
export function resolveMaxLive({ env = process.env, configDir = defaultConfigDir() } = {}) {
  const settings = readSettings(configDir);
  if (settings.maxLive !== null) return { value: settings.maxLive, source: "settings", file: settings.file, error: settings.error };
  const fromEnv = normalizeMaxLive(env.PI_HUB_MAX_LIVE);
  if (fromEnv !== null) return { value: fromEnv, source: "env", file: settings.file, error: settings.error };
  return { value: DEFAULT_MAX_LIVE, source: "default", file: settings.file, error: settings.error };
}

/**
 * 写设置（浅合并：保留未知键，避免把未来版本的字段冲掉）。
 * @param {{maxLive?:number|string|null}} patch  `maxLive: null` = 删掉这一项（回落到 env/默认）
 * @returns {{file:string, raw:object, maxLive:number|null, effective:{value:number,source:string}}}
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
        throw new Error(`maxLive 必须是 ${MIN_MAX_LIVE}–${MAX_MAX_LIVE} 的整数（收到 ${JSON.stringify(patch.maxLive)}）`);
      }
      raw.maxLive = normalized;
    }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  const effective = resolveMaxLive({ configDir });
  return { file, raw, maxLive: raw.maxLive ?? null, effective };
}
