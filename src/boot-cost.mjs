// src/boot-cost.mjs —— 「今天这个项目已经花了多少钱」的实测读数（配额判据 `quotaDecision()` 的输入之一）。
//
// 为什么不用一份自己的账：成本是**会话文件的事实**（每条 assistant 消息的 `usage.cost.total`），
// 开机拉起之后它在会话里继续长。自己累加账本会与真实读数分叉（会话被 hub/TUI 共用、模型换了价格表、
// 进程被杀都会漏记）。所以这里每次都**从会话文件重算当天**，只对今天的、本项目的会话付 I/O。
//
// 口径：
//   - 只算 `timestamp >= sinceMs`（sinceMs = 本地零点）的 message 记录；
//   - 只认 `message.role === "assistant"` 且 `usage.cost.total` 是有限数（坏记录跳过，不猜）；
//   - 成本单位是 pi 会话里记录的单位（USD）；**没有读数的项目不进 map**（缺 key = 量不到 ⇒ 不拦）。
//
// 为什么不读文件头/索引：成本只存在于消息行里，索引（`listSessions()`）不聚合 usage。
import fs from "node:fs";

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
 *   realpath  注入点（与 boot 的判定键一致）
 *   readFile  注入点（测试不碰真会话库）
 *   only      `Set<realCwd>`：只算这些项目（配额只对有 `costPerDayUsd` 的条目生效 —— 别为无配额的项目扫盘）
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
