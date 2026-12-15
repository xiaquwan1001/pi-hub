// workspace-inactive.mjs —— 工作区「不活跃」标记的持久化（mobile-ux-r1 契约 A，纯函数 + 小 IO）。
//
// 为什么单独一个文件：server 的 `GET/POST /v1/workspaces*`、`pi-hub boot` 的判定、单测三处共用
// 同一份解析/归一化/落盘口径。状态文件与 `boot-sessions.json` 同目录（configDir），形状：
//   { "version": 1, "inactive": { "<normalizedPath>": "<ISO8601 markedAt>" } }
//
// 读坏一律降级成空表（不抛）：标记只是「用户把哪个工作区收起来了」的偏好，坏文件不能把
// 工作区列表 / 开机拉起整条链路挡死。路径归一化复用 workspaces.mjs 的 POSIX 折叠，
// 所以 `/w/` 与 `/w` 是同一组（与 `/v1/workspaces` 的分组键同一把尺子）。
import fs from "node:fs";
import path from "node:path";

import { normalizeWorkspacePath } from "./workspaces.mjs";

export const INACTIVE_FILE = "workspaces-inactive.json";
export const INACTIVE_VERSION = 1;

/** 空状态（Map 新建，调用方改它不会串到别处）。 */
function emptyState() {
  return { version: INACTIVE_VERSION, inactive: new Map() };
}

/**
 * 解析状态文件正文。坏 JSON / 坏版本 / 非对象 / `inactive` 不是对象 → 空表（不抛）。
 * 单条目时间戳坏掉只丢那一条（不让一条坏记录把整张表清空）。
 * @param {unknown} raw
 * @returns {{version:number, inactive:Map<string, number>}}
 */
export function parseInactiveState(raw) {
  const empty = emptyState();
  if (typeof raw !== "string" || raw === "") return empty;
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return empty;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return empty;
  if (data.version !== INACTIVE_VERSION) return empty;
  if (!data.inactive || typeof data.inactive !== "object" || Array.isArray(data.inactive)) return empty;
  const inactive = new Map();
  for (const [key, value] of Object.entries(data.inactive)) {
    const normalized = normalizeWorkspacePath(key);
    if (!normalized) continue;
    const ms = typeof value === "number" ? value : Date.parse(value);
    if (!Number.isFinite(ms)) continue;
    inactive.set(normalized, ms);
  }
  return { version: INACTIVE_VERSION, inactive };
}

/**
 * 读状态文件。文件不存在 / 读失败 / 内容坏 → 空表，绝不抛出（调用方不因此改写退出码）。
 * @returns {{version:number, inactive:Map<string, number>}}
 */
export function readInactiveState(file, { readFile = fs.readFileSync } = {}) {
  let raw;
  try {
    raw = readFile(file, "utf8");
  } catch {
    return emptyState();
  }
  return parseInactiveState(raw);
}

/** 状态文件正文（键排序，输出可复现）。 */
export function inactiveStateContent(state = emptyState()) {
  const inactive = state?.inactive instanceof Map ? state.inactive : new Map();
  const table = {};
  for (const key of [...inactive.keys()].sort()) {
    const ms = inactive.get(key);
    if (Number.isFinite(ms)) table[key] = new Date(ms).toISOString();
  }
  return `${JSON.stringify({ version: INACTIVE_VERSION, inactive: table }, null, 2)}\n`;
}

/**
 * 原子写：同目录 tmp 文件（0600）→ rename 覆盖目标；目录不存在就建。
 * 为什么要 tmp+rename：server / boot 可能并发读到半截 JSON，坏文件虽然会降级成空表，
 * 但那一瞬间的「标记全没了」不是可接受的中间态。
 */
export function writeInactiveState(
  file,
  state,
  { writeFile = fs.writeFileSync, mkdirSync = fs.mkdirSync, renameSync = fs.renameSync } = {},
) {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  writeFile(tmp, inactiveStateContent(state), { mode: 0o600 });
  renameSync(tmp, file);
}

/**
 * 设置/取消标记（不改入参，返回新 state）。路径用 normalizeWorkspacePath 归一；
 * 空/非字符串路径不落账（无法定位工作区）。
 * @param {{inactive:Map<string, number>}} state
 * @param {unknown} rawPath
 * @param {boolean} inactive
 * @param {number} [nowMs]
 */
export function setInactive(state, rawPath, inactive, nowMs = Date.now()) {
  const normalized = normalizeWorkspacePath(rawPath);
  const next = new Map(state?.inactive instanceof Map ? state.inactive : []);
  if (normalized) {
    if (inactive === true) next.set(normalized, Number.isFinite(nowMs) ? nowMs : Date.now());
    else next.delete(normalized);
  }
  return { version: INACTIVE_VERSION, inactive: next };
}

/** 查询标记（同样归一化，`/w/` 与 `/w` 同组）。 */
export function isInactive(state, rawPath) {
  const normalized = normalizeWorkspacePath(rawPath);
  if (!normalized) return false;
  return state?.inactive instanceof Map ? state.inactive.has(normalized) : false;
}
