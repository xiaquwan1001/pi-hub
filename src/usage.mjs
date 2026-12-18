// usage.mjs —— 只读用量读数（给插件侧调度器算「今天已花」的薄接口）。
//
// 为什么放 hub：成本只在会话消息行的 `usage.cost.total` 里，读取会话库/文件是 hub 的事实面；
// 插件不该直读 hub 会话文件（耦合布局）。所以 hub 只暴露**读数**（GET /v1/usage），
// 阈值/配额判定留插件（原 `src/boot-cost.mjs` 的成本实测函数已并进本文件）。
import fs from "node:fs";
import path from "node:path";

export function localDateKey(ms = Date.now()) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function localDayStartMs(ms = Date.now()) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
}

export function realpathSafe(p, fsImpl = fs) {
  try {
    return fsImpl.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

// ---------- 成本实测（原 boot-cost.mjs，B4 并入本文件） ----------
//
// 为什么不用一份自己的账：成本是**会话文件的事实**（每条 assistant 消息的 `usage.cost.total`），
// 会话跑着就在继续长。自己累加账本会与真实读数分叉（会话被 hub/TUI 共用、模型换了价格表、
// 进程被杀都会漏记）。所以这里每次都**从会话文件重算当天**，只对今天的、本项目的会话付 I/O。
//
// 口径：
//   - 只算 `timestamp >= sinceMs`（sinceMs = 本地零点）的 message 记录；
//   - 只认 `message.role === "assistant"` 且 `usage.cost.total` 是有限数（坏记录跳过，不猜）；
//   - 成本单位是 pi 会话里记录的单位（USD）；**没有读数的项目不进 map**（缺 key = 量不到 ⇒ 不拦）。
//
// 为什么不读文件头/索引：成本只存在于消息行里，索引（`listSessions()`）不聚合 usage。

/** 读一整个会话文件并累加「sinceMs 之后」的成本。返回 { costUsd, messages }。 */
export function costFromSessionFile(file, sinceMs, { readFile = fs.readFileSync, log = () => {} } = {}) {
  let raw;
  try {
    raw = readFile(file, "utf8");
  } catch (err) {
    log({ kind: "unreadable", file, error: String(err?.code ?? err?.message ?? err) });
    return null;
  }
  let costUsd = 0;
  let messages = 0;
  for (const line of raw.split("\n")) {
    // 先做廉价的字面过滤：绝大多数行（thinking/工具结果/system）不需要解析。
    if (!line.includes('"usage"') || !line.includes('"timestamp"')) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (record?.type !== "message") continue;
    const ts = Date.parse(record.timestamp ?? "");
    if (!Number.isFinite(ts) || ts < sinceMs) continue;
    const message = record.message;
    if (message?.role !== "assistant") continue;
    const cost = Number(message?.usage?.cost?.total);
    if (!Number.isFinite(cost) || cost <= 0) continue;
    costUsd += cost;
    messages += 1;
  }
  return { costUsd, messages };
}

/**
 * 按项目（realpath(cwd)）汇总「今天已花」。
 *
 * @param {object} opts
 *   sinceMs   本地零点（ms）
 *   rows      `sessions-index.mjs#listSessions()` 的行（用 `cwd` / `file` / `updatedAtMs`）
 *   realpath  注入点
 *   readFile  注入点（测试不碰真会话库）
 *   only      `Set<realCwd>`：只算这些项目（别为不关心的项目扫盘）
 * @returns {{byCwd: Map<string, number>, costUsd: number, sessions: number, unreadable: number}}
 */
export function costTodayByCwd({
  sinceMs,
  rows = [],
  realpath = (p) => p,
  readFile = fs.readFileSync,
  only = null,
  log = () => {},
} = {}) {
  const byCwd = new Map();
  let total = 0;
  let sessions = 0;
  let unreadable = 0;
  const seen = new Set();
  const candidates = [];
  // 只扫「今天动过」的会话：mtime 早于零点的文件里不可能有今天的消息。
  for (const row of rows) {
    const cwd = row?.cwd;
    const file = row?.file;
    if (typeof cwd !== "string" || !cwd || typeof file !== "string" || !file) continue;
    const ms = Number(row.updatedAtMs ?? Date.parse(row.updatedAt ?? ""));
    if (!Number.isFinite(ms) || ms < sinceMs) continue;
    if (only && !only.has(realpath(cwd))) continue;
    if (seen.has(file)) continue;
    seen.add(file);
    candidates.push({ cwd, file, ms });
  }
  candidates.sort((a, b) => a.ms - b.ms);
  for (const row of candidates) {
    const result = costFromSessionFile(row.file, sinceMs, { readFile, log });
    if (!result) {
      unreadable += 1;
      continue;
    }
    sessions += 1;
    if (result.costUsd <= 0) continue;
    const key = realpath(row.cwd);
    byCwd.set(key, (byCwd.get(key) ?? 0) + result.costUsd);
    total += result.costUsd;
  }
  return { byCwd, costUsd: total, sessions, unreadable };
}

/**
 * 今日成本聚合（只读）。
 * @param {{rows?:any[], sinceMs?:number, only?:Set<string>|null, realpath?:(p:string)=>string, readFile?:any, nowMs?:number, log?:Function}} opts
 * @returns {{since:string,date:string,costUsd:number,sessions:number,unreadable:number,byCwd:Record<string,number>}}
 */
export function usageToday({
  rows = [],
  sinceMs = localDayStartMs(),
  only = null,
  realpath = realpathSafe,
  readFile = fs.readFileSync,
  nowMs = Date.now(),
  log = () => {},
} = {}) {
  const measured = costTodayByCwd({ sinceMs, rows, realpath, readFile, only, log });
  const byCwd = {};
  for (const key of [...measured.byCwd.keys()].sort()) {
    byCwd[key] = measured.byCwd.get(key);
  }
  return {
    since: new Date(sinceMs).toISOString(),
    date: localDateKey(sinceMs),
    costUsd: measured.costUsd,
    sessions: measured.sessions,
    unreadable: measured.unreadable,
    byCwd,
  };
}
