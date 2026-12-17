// session-inactive.mjs —— 会话「不活跃」标记的持久化（dispatch-r12 契约 §1.1，纯函数 + 小 IO）。
//
// 为什么单独一个文件：server 的 `POST /v1/sessions/:id/inactive`、`GET /v1/sessions` 行字段、
// `admin.mjs#planResume` 的恢复过滤、单测四处共用同一份解析/归一化/落盘口径。
// 状态文件与 `workspaces-inactive.json` 同目录（configDir），形状：
//   { "version": 1, "inactive": { "<sessionId>": "<ISO8601 markedAt>" } }
//
// 读坏一律降级成空表（不抛）：标记只是「用户把这个会话收起来了」的偏好，坏文件不能把
// 会话列表 / 启动恢复整条链路挡死。会话 id 只做 trim（UUID / 生成 id 不做路径归一）。
import fs from "node:fs";
import path from "node:path";

export const INACTIVE_FILE = "sessions-inactive.json";
export const INACTIVE_VERSION = 1;

/** 空状态（Map 新建，调用方改它不会串到别处）。 */
function emptyState() {
  return { version: INACTIVE_VERSION, inactive: new Map() };
}

/** 会话 id 归一化：只接受非空字符串（trim 后）；其它一律空串（不落账）。 */
function normalizeSessionId(raw) {
  return typeof raw === "string" ? raw.trim() : "";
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
    const normalized = normalizeSessionId(key);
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
 * 为什么要 tmp+rename：server 可能并发读到半截 JSON，坏文件虽然会降级成空表，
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
 * 设置/取消标记（不改入参，返回新 state）。空/非字符串 id 不落账。
 * @param {{inactive:Map<string, number>}} state
 * @param {unknown} rawId
 * @param {boolean} inactive
 * @param {number} [nowMs]
 */
export function setInactive(state, rawId, inactive, nowMs = Date.now()) {
  const normalized = normalizeSessionId(rawId);
  const next = new Map(state?.inactive instanceof Map ? state.inactive : []);
  if (normalized) {
    if (inactive === true) next.set(normalized, Number.isFinite(nowMs) ? nowMs : Date.now());
    else next.delete(normalized);
  }
  return { version: INACTIVE_VERSION, inactive: next };
}

/** 查询标记（同一把 trim 尺子）。 */
export function isInactive(state, rawId) {
  const normalized = normalizeSessionId(rawId);
  if (!normalized) return false;
  return state?.inactive instanceof Map ? state.inactive.has(normalized) : false;
}
