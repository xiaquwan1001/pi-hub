import fs from "node:fs";
import path from "node:path";
import { SESSIONS_DIR, EXTRA_SESSION_DIRS } from "./config.mjs";
import { sessionNameAt } from "./session-names.mjs";
// 额外会话库根在**扫描时**合并：env（老 unit 兼容）∪ settings.json（运行时读）。
// 不用 config.mjs 的 import 时常量当唯一真源——那样改 settings 就得重启 hub 才生效（r9）。
import { extraSessionDirs } from "./settings.mjs";
import { workingStateOf } from "./auto-status.mjs";
import { SYSTEM_NOTIFY_TAG_RE } from "./queue-ops.mjs";
import { attachmentsOf, stripAttachmentTail } from "./attachments.mjs";

const HEAD_BYTES = 64 * 1024;
/**
 * 头部里还没见到用户消息时重试一次的窗口。不是所有会话都以用户消息开头：
 * y700-elden 的 `.pi/sessions` 有 33/244 个文件第一条 user 在 64KB 之后（model/thinking 记录很长），
 * 只读 64KB 会让这些会话在客户端显示成「没有标题」。只在 preview 仍为空时才读大窗口。
 */
const HEAD_RETRY_BYTES = 1024 * 1024;
/** 判定 `lastStatus` 只读文件尾部这么多字节：一轮的收尾记录一定在最后，无需整文件扫描。 */
const TAIL_BYTES = 64 * 1024;
/** 尾窗口里没有完整 message 行时（最后一条记录本身 >64KB）重试一次的窗口。 */
const TAIL_RETRY_BYTES = 1024 * 1024;
const CACHE_TTL_MS = 3000;
/** 项目级会话目录的上限：已知 cwd 可能有几百个，只对前这么多做一次 stat/read。 */
const PROJECT_SESSION_DIR_MAX = 200;
/** 会话列表 `preview` 的截断长度：客户端把它当未命名会话的标题，160 字够一眼认出。 */
export const PREVIEW_MAX = 160;

/**
 * 工作区目录是否仍真实存在（`false` = 已删除/已移动）。
 * 空 cwd / 非绝对路径不当作「不存在」（没有工作区可判，或相对路径没有可信基准），返回 `true`。
 * 只用于给会话行/工作区行加 `cwdExists`/`exists` 标记，绝不隐式删行（老客户端行为不变）。
 * @param {unknown} rawCwd
 * @returns {boolean}
 */
export function workspaceDirExists(rawCwd) {
  if (typeof rawCwd !== "string") return true;
  const cwd = rawCwd.trim();
  if (!cwd || !path.isAbsolute(cwd)) return true;
  try {
    return fs.statSync(cwd).isDirectory();
  } catch {
    return false;
  }
}
/** 会话文件名里的 id 段（`<timestamp>_<uuid>.jsonl`）：`parentSession` 也从这条口径取父 id。 */
const FILE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 会话头 `parentSession`（父会话文件的**绝对路径**，pi 的 TUI fork/handoff 才写）→ 父会话 id。
 * 取文件名里 `<timestamp>_<uuid>.jsonl` 的 uuid 段，与扫描时「文件名没有 session 行」的 id 兜底同一口径。
 * 坏值（非字符串/非绝对路径/不是 `.jsonl`/没有 `<uuid>` 段）/null 一律 null：
 * 血缘只用于展示，读者安全优先——不猜、不抛、不因此去读别的文件。
 * @param {unknown} value
 * @returns {string|null}
 */
export function parentSessionIdOf(value) {
  if (typeof value !== "string" || !path.isAbsolute(value) || !value.endsWith(".jsonl")) return null;
  const base = path.basename(value, ".jsonl");
  const idx = base.lastIndexOf("_");
  if (idx <= 0) return null;
  const id = base.slice(idx + 1);
  return FILE_ID_RE.test(id) ? id : null;
}

/**
 * 会话的「内容更新时间」（毫秒）：磁盘内容时间与会话内容钟（`lastContentAt`）取较大者。
 *
 * 为什么两个取最大：
 * - 与 `/v1/sessions` 磁盘行共用完成报告的条目时间，续跑补写元数据不算「刚更新」；
 * - `lastContentAt` 只在真实内容/轮次事件推进，覆盖「事件刚发出、文件还差几毫秒才 flush」的窗口；
 * - 两者都没有（未落盘/测试 stub）返回 0，由调用方回落到 `startedAt`（**绝不**用 `lastActivity`，
 *   它会被只读 RPC response / lease / 心跳 touch，也不允许用当前时间兜底）。
 *
 * @param {string|null|undefined} sessionFile 会话 jsonl 路径
 * @param {number|null|undefined} lastContentAt 会话内容钟（毫秒）
 * @returns {number}
 */
export function contentUpdatedAtMs(sessionFile, lastContentAt) {
  let diskMs = 0;
  if (sessionFile) {
    try {
      const stat = fs.statSync(sessionFile);
      diskMs = diskContentMs(readFileMeta(sessionFile, stat), stat, sessionNameAt(sessionFile, stat));
    } catch {
      // 未落盘或文件刚被删除，仍可用 live 内容钟。
    }
  }
  const contentMs = Number.isFinite(lastContentAt) && lastContentAt > 0 ? lastContentAt : 0;
  return Math.max(diskMs, contentMs);
}

// 只有正常完成的助手回复能提供报告时间。旧日志缺时间、尾窗不完整或非完成态时保留原口径。
function diskContentMs(meta, stat, checkpoint) {
  return meta.reportAtMs ?? checkpoint?.updatedAtMs ?? stat.mtimeMs;
}

/** @type {{at:number, entries:any[]}} */
let cache = { at: 0, entries: [] };

/**
 * 让下一次目录扫描真的读盘（本进程刚新建 / 删除 / fork 过会话文件时调）。
 *
 * 为什么要它：`scanSessions()` 有 3 s TTL（`CACHE_TTL_MS`），而 `findSession` / `listSessions` /
 * `countSessions` / `/v1/workspaces` 全走这一份快照。删除只改磁盘、不动缓存的话：
 *   - 客户端删除后**立刻** `GET /v1/sessions` 会拿到删除前的旧行（web 端 getAll 刷一次就又把死行画回来，
 *     只能等缓存过期+F5 —— 用户 2026-12-13 报的「删了列表还有 / 还能对空工作区操作」）；
 *   - 更险的是 `findSession` 也吃缓存：刚建不到 3 s 的会话还不在快照里 ⇒ `?delete=1` 会
 *     `{deleted:true, file:false}` **静默不删文件**，3 s 后它又「复活」。
 * 只清目录快照（`fileCache`/解析缓存按 file+mtime 键，删掉的文件不会被误用）。
 */
export function invalidateSessionScan() {
  cache = { at: 0, entries: [] };
}
/** file -> {mtimeMs, size, meta} */
const fileCache = new Map();
/**
 * 解析缓存（`readHistory`）：file -> {mtimeMs, size, messages}，键口径与 `fileCache` 相同。
 * 会话文件一页几十 ms 全花在 `readFileSync` + 全量 `JSON.parse` 上（最大会话 81–83ms/次），
 * 而同一 URL 连发两次的读数是同价（history-reach-r1 §3.2）——解析结果按 mtime+size 复用。
 */
const historyCache = new Map();
/** 上限 32 份（LRU）：会话文件最大 28MB、解析后堆放大 2.3×，无界会吃内存；
 *  用 LRU 而不是「超了清空」，避免把当前打开的会话也一起踢掉（清空会让下一次请求又慢一次）。 */
const HISTORY_CACHE_MAX = 32;
const historyCacheCounters = { hits: 0, misses: 0 };

function readHead(file, maxBytes = HEAD_BYTES) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 插件/系统注入消息的标签（与 web `model.js#NOTIFY_TAG_RE` 同一把尺子）：
 * `【pi:<source>(:<kind>)?】正文`。这类消息走 user 通道落盘，但**不是用户聊过**——
 * 例如重启续接提示 `【pi:restart:resume】` 会把空会话误判成「已聊过」。
 * 正则只有一份定义（`queue-ops.mjs`），这里 re-export 供既有调用方使用。
 */
export { SYSTEM_NOTIFY_TAG_RE };

/** 文本是否为系统/插件通知（不是用户提问）。 */
export function isSystemNotifyText(text) {
  return typeof text === "string" && SYSTEM_NOTIFY_TAG_RE.test(text);
}

/** 标题不是「聊过」的证据。首条是通知时，空闲会话按与磁盘列表相同的有界索引判空。 */
export function hasLiveContent(row) {
  if (typeof row?.name === "string" && row.name.trim()) return true;
  if (typeof row?.firstUserText !== "string" || !row.firstUserText.trim()) return false;
  if (!isSystemNotifyText(row.firstUserText) || workingStateOf(row)) return true;
  if (!row.sessionFile) return false;
  try {
    return readFileMeta(row.sessionFile, fs.statSync(row.sessionFile)).hasMessage;
  } catch {
    return false;
  }
}

/**
 * live 会话是否「有内容/真在干活」：有首条用户提问、有名字，或正在生成/压缩。
 * 刚建的空会话（无提问/无名字、idle）不算活跃：重启快照与恢复计划都跳过它，
 * 避免 hub 重启把一个空会话恢复成只有系统提示的「活跃会话」。
 */
export function isMeaningfulLiveSession(row) {
  return workingStateOf(row) || hasLiveContent(row);
}

/**
 * 只解析头部若干行；遇半行/坏行即停（读者安全：不猜）。
 * `hasMessage` = 头部窗口里出现过任意**真实** `type=message` 记录（跳过 `【pi:...】` 系统通知）：
 * 空会话（刚建、还没发过一句话）只有 `session`/`model_change` 之类的元数据行，
 * 客户端据此隐藏「没真的聊过」的会话行。
 */
/** `model_change` 记录里的模型 → 客户端统一的字符串别名（provider/id；缺 provider 时退化为 id）。 */
export function modelChangeAlias(rec) {
  const obj = rec?.model && typeof rec.model === "object" ? rec.model : null;
  const provider = (typeof rec?.provider === "string" ? rec.provider : null) ?? obj?.provider ?? null;
  const id = obj?.id ?? rec?.modelId ?? (typeof rec?.model === "string" ? rec.model : null);
  if (!id) return null;
  return provider ? `${provider}/${id}` : String(id);
}

function parseHead(text) {
  const meta = { id: null, cwd: null, name: null, createdAt: null, preview: null, model: null, thinkingLevel: null, hasMessage: false, parentSessionId: null };
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      break;
    }
    if (rec.type === "session") {
      meta.id = rec.id ?? null;
      meta.cwd = rec.cwd ?? null;
      meta.createdAt = rec.timestamp ?? null;
      // pi 原生派生关系（TUI 的 fork/handoff 写父会话文件绝对路径）；hub spawn 的会话没有这个键。
      meta.parentSessionId = parentSessionIdOf(rec.parentSession);
    } else if (rec.type === "model_change") {
      const alias = modelChangeAlias(rec);
      if (alias) meta.model = alias;
    } else if (rec.type === "thinking_level_change") {
      if (typeof rec.thinkingLevel === "string" && rec.thinkingLevel) meta.thinkingLevel = rec.thinkingLevel;
    } else if (rec.type === "session_info") {
      if (typeof rec.name === "string") meta.name = rec.name.trim() || null;
    } else if (rec.type === "message") {
      const role = rec.message?.role;
      if (role !== "user") {
        meta.hasMessage = true;
        continue;
      }
      const content = rec.message.content;
      const text =
        typeof content === "string"
          ? content
          : (content ?? [])
              .filter((b) => b?.type === "text")
              .map((b) => b.text)
              .join("\n");
      const trimmed = text.trim();
      // 标题只认第一条非空 user，不按正文或标签挑选。是否聊过独立判定。
      if (trimmed && !meta.preview) meta.preview = trimmed.slice(0, PREVIEW_MAX);
      if (trimmed && isSystemNotifyText(trimmed)) continue;
      meta.hasMessage = true;
    }
  }
  return meta;
}

function readTail(file, size, window = TAIL_BYTES) {
  const start = Math.max(0, size - window);
  const length = size - start;
  if (length <= 0) return { text: "", truncated: false };
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(length);
    const n = fs.readSync(fd, buf, 0, length, start);
    return { text: buf.subarray(0, n).toString("utf8"), truncated: start > 0 };
  } finally {
    fs.closeSync(fd);
  }
}

/** assistant 消息是否以工具调用收尾（本轮还没收口：工具结果或下一轮还没落盘）。 */
function hasToolCall(content) {
  if (!Array.isArray(content)) return false;
  return content.some((b) => b?.type === "toolCall");
}

/**
 * 终态 stopReason：出现这些才算「这一轮真的说完了」。
 * 不在集合里（尤其 `toolUse`）或带 toolCall 块 = 还在等工具/等模型 ⇒ 必须判 running。
 */
const TERMINAL_STOP_REASONS = new Set(["stop", "end_turn", "endTurn", "max_tokens", "length", "content_filter", "aborted", "error"]);

/**
 * 一条会话消息对应的「这一轮还在不在跑」（纯函数；attached-session 与磁盘行外部主人判活共用）：
 * - `user`：prompt 已落盘、模型还没出第一个字 ⇒ **等待中**（上游慢也不许收口）；
 * - `toolResult`：工具跑完、等下一次模型调用 ⇒ 等待中；
 * - `assistant`：带 toolCall / stopReason=toolUse ⇒ 等待中；否则按终态 stopReason 收口；
 * - 其它（不认识的消息类型）⇒ `null`（调用方保持现状，不据此改状态）。
 *
 * 为什么不能用「文件静默 1.2s」当收口判据：上游网关慢时首 token 可能几十秒才来，
 * 静默判据会把还在跑的这轮 emit 成 `settled`，手机端「思考中…」消失、会话显示已完成。
 */
export function turnPending(message) {
  const role = message?.role;
  if (role === "user" || role === "toolResult") return true;
  if (role === "assistant") {
    if (message.stopReason === "toolUse" || hasToolCall(message.content)) return true;
    if (message.stopReason == null) return null; // 缺字段：不知道就不知道，别猜
    return !TERMINAL_STOP_REASONS.has(message.stopReason);
  }
  return null;
}

/**
 * 一条 `type=message` 记录对应的会话状态（`running` 只能由 live 状态给出，见 `mergedSessions`）。
 * @param {any} message 会话文件里的 `message` 字段
 * @returns {"done"|"aborted"|"error"}
 */
function statusOfMessage(message) {
  const role = message?.role;
  if (role === "assistant") {
    const stop = message.stopReason;
    if (stop === "error") return "error";
    if (stop === "aborted") return "aborted";
    // stopReason=toolUse 或带 toolCall 块：这一轮在等工具结果，没有收尾记录 ⇒ 进程被杀了。
    if (stop === "toolUse" || hasToolCall(message.content)) return "error";
    // end_turn / stop / max_tokens 等正常结束
    return "done";
  }
  if (role === "toolResult") return "error"; // 工具跑完但助手没回话：中途退出
  if (role === "user") return "error"; // 用户发完就断了，这一轮没开始/没收尾
  return "done";
}

/**
 * 从文件尾部判定 `lastStatus`：取最后一条完整的 `type=message` 记录。
 * 坏行/半行（并发写入被截断）跳过；空会话（没有 message）⇒ `done`。
 * 截断窗口里一条完整 message 都没找到（最后一条记录本身超过窗口）⇒ `null`，调用方换大窗口重试。
 * @param {{text:string, truncated:boolean}} tail `readTail` 的结果
 * 顺便逆查最新 session_info（可能早于最后一条消息，空名表示清除）。
 */
function parseTail(tail) {
  let name, status, reportAtMs, pending = false;
  const lines = tail.text.split("\n");
  // 尾部 64KB 从行中间切进来时，第一行必然不完整，丢掉（与 readHistory 丢弃半行同口径）。
  if (tail.truncated) lines.shift();
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || (status && !line.includes('"session_info"'))) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (name === undefined && rec?.type === "session_info" && typeof rec.name === "string") name = rec.name.trim() || null;
    if (!status && rec?.type === "message" && rec.message) {
      status = statusOfMessage(rec.message);
      pending = turnPending(rec.message) === true;
      if (status === "done" && rec.message.role === "assistant") {
        // Pi 条目的 timestamp 是回复写入日志的时间；message.timestamp 可能早在生成开始时就已设置。
        // 后续 session_info、模型/思考设置、扩展状态乃至单纯 touch 都不应改变这条报告的时间。
        const ts = rec.timestamp;
        const ms = typeof ts === "string" && /^\d{4}-\d{2}-\d{2}T/.test(ts) ? Date.parse(ts) : ts;
        if (Number.isSafeInteger(ms) && ms > 0 && Number.isFinite(new Date(ms).getTime())) reportAtMs = ms;
      }
    }
    if (status && name !== undefined) break;
  }
  // 窗口被截断却一行 message 都没解析出来（最后一条记录 >窗口）：不知道就说不知道，
  // 别把 aborted/error 画成 done（R2 用 100KB 尾记录复现过）。
  return { name, reportAtMs, pending, status: status ?? (tail.truncated ? null : "done") };
}

function readFileMeta(file, stat) {
  const cached = fileCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.meta;
  let meta = { id: null, cwd: null, name: null, createdAt: null, preview: null, model: null, thinkingLevel: null, hasMessage: false, parentSessionId: null, lastStatus: "done", pending: false };
  try {
    meta = parseHead(readHead(file));
    // 只看到通知时已有标题，但后续消息可能在小窗口之外，仍需重试判空。
    if (!meta.preview || !meta.hasMessage) {
      const big = parseHead(readHead(file, HEAD_RETRY_BYTES));
      if (big.preview) meta.preview = big.preview;
      meta.name = big.name;
      if (!meta.id && big.id) meta.id = big.id;
      if (!meta.cwd && big.cwd) meta.cwd = big.cwd;
      if (!meta.model && big.model) meta.model = big.model;
      if (!meta.thinkingLevel && big.thinkingLevel) meta.thinkingLevel = big.thinkingLevel;
      if (!meta.parentSessionId && big.parentSessionId) meta.parentSessionId = big.parentSessionId;
      // 大窗口里见到过 message 记录就不能再判「空会话」（首条用户消息落得很晚的文件）
      if (big.hasMessage) meta.hasMessage = true;
    }
    // 先 64KB，未命中再 1MB；两次都没有完整 message 行才退回 done（空会话/超长单条记录）。
    let tail = parseTail(readTail(file, stat.size, TAIL_BYTES));
    if (!tail.status) tail = parseTail(readTail(file, stat.size, TAIL_RETRY_BYTES));
    meta.lastStatus = tail.status ?? "done";
    meta.pending = tail.pending === true;
    meta.reportAtMs = tail.reportAtMs;
    if (tail.name !== undefined) meta.name = tail.name;
  } catch {
    // 忽略损坏/被并发重写的文件
  }
  fileCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, meta });
  return meta;
}

/** 仅详情读取活动分支，绝不为列表扫描整份日志。大文件与窗口历史一样限制尾窗。
 * 不能只看文件头：回退后 model_change 可能留在旁支，新叶的 assistant 才是实际应答模型。 */
export function sessionSelection(file) {
  const result = { model: null, thinkingLevel: null };
  if (!file) return result;
  try {
    const stat = fs.statSync(file);
    const meta = readFileMeta(file, stat);
    if (meta.selection) return meta.selection;
    const records = parseRecords(readTail(file, stat.size, TAIL_RETRY_BYTES).text);
    for (const entry of activeHistoryRecords(records)) {
      if (entry.type === "model_change") result.model = modelChangeAlias(entry) ?? result.model;
      if (entry.type === "message" && entry.message?.role === "assistant") result.model = modelChangeAlias(entry.message) ?? result.model;
      if (entry.type === "thinking_level_change" && entry.thinkingLevel) result.thinkingLevel = entry.thinkingLevel;
    }
    if (stat.size > TAIL_RETRY_BYTES) result.thinkingLevel ??= meta.thinkingLevel;
    meta.selection = result;
  } catch { /* 文件已被删除或重写 */ }
  return result;
}

/**
 * 「没真的聊过」的会话行（刚建、还没发过一句话）：文件里没有任何 `type=message` 记录，
 * 也没被用户命名过。客户端用它隐藏空会话（用户没真建会话就不该在列表里占一行）。
 * 只增字段：老客户端会忽略它，行为不变。
 * @param {any} meta `readFileMeta` 的结果
 * @returns {boolean}
 */
function isEmptyMeta(meta) {
  return !meta?.hasMessage && !meta?.name;
}

/** 与列表同口径，续接与 attach 从已投影的活动路径取首条。 */
export function firstUserPreview(messages) {
  const first = messages.find((m) => m.role === "user" && typeof m.text === "string" && m.text.trim());
  return first ? first.text.trim().slice(0, PREVIEW_MAX) : null;
}

/**
 * 单个会话文件里首条用户消息的文本（截断 `PREVIEW_MAX`）；文件不存在/坏行/还没有用户消息 → null。
 * 续会话（resume）时 `LiveSession` 用它补 `firstUserText`：pi 不会重放首条用户消息。
 * @param {string} file
 * @returns {string|null}
 */
export function readFilePreview(file) {
  try {
    // 与 readHistory 同源解析（按树活动路径取首条 user 消息）：老线性文件结果与 parseHead 一致，
    // 树文件不会把旁支上的 user 消息当成标题（与列表 preview 的 parseHead 口径相比，这里更严格）。
    return firstUserPreview(readHistory(file));
  } catch {
    return null;
  }
}

/**
 * 会话列表行的唯一排序口径：`updatedAt` 降序，同 timestamp 用 `id` 升序兜底。
 * 稳定且确定：两个 hub 请求之间同 timestamp 的行不会互换位置（客户端列表不会抖）。
 * 原地排序并返回同一个数组（调用方持有 rows 的所有权）。
 * @template {{id:string, updatedAt?:string|null}} T
 * @param {T[]} rows
 * @returns {T[]}
 */
export function sortSessionRows(rows) {
  const at = (row) => {
    const ms = Date.parse(row?.updatedAt ?? "");
    return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
  };
  return rows.sort((a, b) => {
    const diff = at(b) - at(a);
    if (diff) return diff;
    if (a.id === b.id) return 0;
    return a.id < b.id ? -1 : 1;
  });
}

/**
 * 扫描会话库并返回**完整**（已排序、未按 limit 截断）的一级会话文件列表。
 * `listSessions` / `countSessions` 都基于这里：扫描本身是全量的，limit 只影响返回切片，
 * 所以总数（`/v1/sessions` 的 `total`/`truncated`）可以直接用扫描结果长度。
 * @returns {any[]}
 */
function scanSessions(force = false) {
  const now = Date.now();
  if (now - cache.at < CACHE_TTL_MS && !force) return cache.entries;

  const entries = [];
  const seenFiles = new Set();
  const seenRoots = new Set();
  const cwds = new Set();
  const roots = [];
  /** cwd -> 是否仍是真实目录（本次扫描只 stat 一次/工作区） */
  const existsCache = new Map();

  const addRoot = (dir) => {
    try {
      const real = fs.realpathSync(dir);
      if (seenRoots.has(real)) return;
      seenRoots.add(real);
      roots.push(real);
    } catch {
      /* 根不存在（项目被删/未挂载）就跳过，不影响其它根 */
    }
  };

  addRoot(SESSIONS_DIR);
  // 单次扫描只读一次 settings.json：几百个工作区的聚合路径不能每次都读盘。
  const extraRoots = extraSessionDirs();
  for (const d of new Set([...EXTRA_SESSION_DIRS, ...extraRoots.dirs])) addRoot(d);

  /**
   * 扫描一个会话根：既认 `--<cwd>--` 项目子目录（默认布局），也认**平铺**在根下的
   * `*.jsonl`（pi 在 `sessionDir` 显式指向某目录时会这么存，例如 y700-elden 的
   * `.pi/sessions/` 有 244 个顶层 jsonl）。把发现的 cwd 收进 cwds。
   */
  const scanRoot = (root) => {
    let dirents = [];
    try {
      dirents = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      return;
    }

    /** 读一个会话文件并压入 entries（两处布局共用，保证字段口径一致）。 */
    const pushFile = (file, fallbackName, projectDir) => {
      if (seenFiles.has(file)) return;
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        return;
      }
      seenFiles.add(file);
      const meta = readFileMeta(file, stat);
      const id = meta.id ?? fallbackName.replace(/\.jsonl$/, "").split("_").pop();
      const checkpoint = sessionNameAt(file, stat);
      const renamed = checkpoint?.id === id;
      const name = renamed ? checkpoint.name : meta.name;
      const updatedAtMs = diskContentMs(meta, stat, renamed ? checkpoint : null);
      if (meta.cwd) cwds.add(meta.cwd);
      // 同一次扫描里一个 cwd 只 stat 一次（大量会话共享工作区）。
      let cwdExists = true;
      if (meta.cwd) {
        if (!existsCache.has(meta.cwd)) existsCache.set(meta.cwd, workspaceDirExists(meta.cwd));
        cwdExists = existsCache.get(meta.cwd);
      }
      entries.push({
        id,
        cwd: meta.cwd,
        // false = 会话头里的 cwd 已不存在（已移动/已删除的旧工作区）：客户端据此不把它当搜索命中/不列组
        cwdExists,
        name,
        preview: meta.preview,
        model: meta.model,
        createdAt: meta.createdAt,
        // 空会话（没有 message 记录、也没命名）：客户端 `hide_empty=1` 时隐藏
        empty: isEmptyMeta({ hasMessage: meta.hasMessage, name }),
        // 行尾三态图标（进行中/完成未读/异常退出）只有 live 行能判「进行中」，磁盘行看文件尾部。
        lastStatus: meta.lastStatus ?? "done",
        // 内部字段（不进 HTTP 行）：文件尾部最后一条消息是否还是未收口的一轮（外部主人活时用来判 active）。
        pending: meta.pending === true,
        // 会话头 `parentSession` 解析出的父会话 id（pi 原生派生；没有/坏值 = null）
        parentSessionId: meta.parentSessionId ?? null,
        updatedAt: new Date(updatedAtMs).toISOString(),
        updatedAtMs,
        file,
        mtimeMs: stat.mtimeMs, // 正文搜索缓存仍按文件变化失效，不能用报告时间代替。
        size: stat.size,
        projectDir,
      });
    };

    for (const d of dirents) {
      if (d.isFile() && d.name.endsWith(".jsonl")) {
        pushFile(path.join(root, d.name), d.name, null);
        continue;
      }
      if (!d.isDirectory() || !d.name.startsWith("--")) continue;
      const dirPath = path.join(root, d.name);
      const projectDir = d.name.replace(/^--/, "").replace(/--$/, "");
      let files = [];
      try {
        files = fs.readdirSync(dirPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const f of files) {
        if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
        pushFile(path.join(dirPath, f.name), f.name, projectDir);
      }
    }
  };

  for (const root of roots.slice()) scanRoot(root);

  // 二阶段：pi 允许项目级 `.pi/settings.json` 写 `sessionDir`（相对 cwd 解析），
  // 这类项目的会话根本不在 SESSIONS_DIR 里。对**已发现的 cwd** 看一眼它的设置，有就并进来。
  // 只扩一层、且有上限：不让一个畸形 cwd 触发全盘扫描。
  let extra = 0;
  for (const cwd of cwds) {
    if (extra >= PROJECT_SESSION_DIR_MAX) break;
    const dir = projectSessionDir(cwd);
    if (!dir || seenRoots.has(dir)) continue;
    addRoot(dir);
    extra++;
    scanRoot(dir);
  }

  sortSessionRows(entries);
  cache = { at: now, entries };
  return entries;
}

/**
 * 列出会话库里的一级会话文件（不追 subagent 嵌套目录，按 limit 截断）。
 * 每行带 `lastStatus`（`running|done|aborted|error`）：这里只能从文件尾部判出后三种，
 * `running` 由 `mergedSessions` 拿 live 状态补；缓存键仍是 mtime+size（同一文件不改不动）。
 * @param {{limit?:number, force?:boolean}} [opts]
 */
export function listSessions(opts = {}) {
  const limit = opts.limit ?? 200;
  return scanSessions(Boolean(opts.force)).slice(0, limit);
}

/**
 * 会话库中一级会话文件的总数（不受 `listSessions` 的 limit 影响）。
 * 给 `/v1/sessions` 的 `total` 用：扫描已是全量，这里只是不切片。
 * @param {{force?:boolean}} [opts]
 */
export function countSessions(opts = {}) {
  return scanSessions(Boolean(opts.force)).length;
}

/**
 * 搜索用的摘要文本：剥掉尾部 hub 附件尾注（`[附件] <path>` / `📎 <name>`）。
 * 附件路径落在 `UPLOAD_DIR`（如 `~/.cache/pi-hub/uploads/...`），是 hub 元数据不是用户正文；
 * 不剥的话搜 `pi-hub` 会把毫不相干的会话（只是带了一张附件）全匹配出来。展示用 `preview` 不动。
 * @param {unknown} preview
 * @returns {string|null}
 */
function searchablePreview(preview) {
  if (typeof preview !== "string") return null;
  return stripAttachmentTail(preview);
}

/**
 * `GET /v1/sessions?q=` 的匹配字段：**会话名 + 首条用户消息摘要 + 工作区路径**。
 * `preview` 已经是首条用户消息（截到 `PREVIEW_MAX`），所以超出 160 字的正文搜不到——这是有意的：
 * 搜索只吃列表行里已有的字段，不为搜索再去读会话正文（那会把 3 s 缓存变成每请求全库重扫）。
 * 摘要里的附件尾注路径不算用户内容（见 `searchablePreview`）。
 * @param {any} row 会话列表行（`mergedSessions` 的输出形状）
 * @returns {any[]}
 */
export function sessionQueryFields(row) {
  return [row?.name, searchablePreview(row?.preview), row?.cwd];
}

/**
 * `q` 归一：去首尾空白 + 转小写；空串/纯空白/非字符串 ⇒ `null`（= 不过滤）。
 * `null` 是「响应必须与不带 `q` 逐字段相同」的判据：调用方只在非 `null` 时才过滤。
 * @param {unknown} q
 * @returns {string|null}
 */
export function normalizeSessionQuery(q) {
  if (typeof q !== "string") return null;
  const needle = q.trim().toLowerCase();
  return needle ? needle : null;
}

/**
 * 大小写不敏感子串匹配（`needle` 必须是 `normalizeSessionQuery` 的结果；`null` ⇒ 恒真）。
 * 空值字段不参与匹配（`name`/`cwd` 可能是 `null`），所以 `cwd` 缺失的会话只按名/摘要搜。
 * @param {any} row
 * @param {string|null} needle
 * @returns {boolean}
 */
export function matchesSessionQuery(row, needle) {
  if (!needle) return true;
  // 已移动/已删除工作区的旧会话不当作搜索命中（会话头里的 cwd 只是元数据，不代表还在工作区里）。
  if (row?.cwdExists === false) return false;
  return sessionQueryFields(row).some((value) => typeof value === "string" && value.toLowerCase().includes(needle));
}

/**
 * 会话头派生关系索引：`id -> 父 id` / `id -> 子 id 列表`。
 * 与 `scanSessions` 共用同一次目录扫描（按扫描结果数组的引用判新旧），不额外读盘。
 * @type {{entries: any[]|null, parentOf: Map<string,string>, childIds: Map<string,string[]>}}
 */
let lineageIndex = { entries: null, parentOf: new Map(), childIds: new Map() };

function lineageIndexNow() {
  const entries = scanSessions(false);
  if (lineageIndex.entries === entries) return lineageIndex;
  const parentOf = new Map();
  const childIds = new Map();
  for (const entry of entries) {
    const parent = entry.parentSessionId;
    if (!parent || !entry.id) continue;
    parentOf.set(entry.id, parent);
    const kids = childIds.get(parent);
    if (kids) {
      if (!kids.includes(entry.id)) kids.push(entry.id);
    } else {
      childIds.set(parent, [entry.id]);
    }
  }
  lineageIndex = { entries, parentOf, childIds };
  return lineageIndex;
}

/**
 * pi 会话头里写的父会话 id（TUI/原生 fork/handoff）；没有/坏值 → null。
 * 只读会话头（`parseHead` 的头窗口），不追父文件。
 * @param {string} id
 * @returns {string|null}
 */
export function piParentOf(id) {
  return lineageIndexNow().parentOf.get(String(id)) ?? null;
}

/**
 * 会话头里把自己写成父会话的那些 id（可能为空数组）。
 * @param {string} id
 * @returns {string[]}
 */
export function piChildIds(id) {
  return lineageIndexNow().childIds.get(String(id)) ?? [];
}

/**
 * `<cwd>/.pi/settings.json` 的 `sessionDir`（按 pi 的口径相对 cwd 解析）。
 * 不存在/坏 JSON/非字符串 → null（静默降级，不影响主会话库）。
 * @param {string} cwd
 * @returns {string|null}
 */
export function projectSessionDir(cwd) {
  if (!cwd || typeof cwd !== "string") return null;
  try {
    const s = JSON.parse(fs.readFileSync(path.join(cwd, ".pi", "settings.json"), "utf8"));
    if (typeof s?.sessionDir !== "string" || !s.sessionDir.trim()) return null;
    return path.resolve(cwd, s.sessionDir);
  } catch {
    return null;
  }
}

export function findSession(sessionId) {
  const wanted = String(sessionId);
  return listSessions({ limit: 5000 }).find((e) => e.id === wanted) ?? null;
}

/**
 * 一条 message 的 `content[]` → **保序块**（网页/安卓「思考/工具」顺序的唯一真源）。
 *
 * `index` 是 `content[]` 的下标；`turnIndex`/`messageIndex` 是这条 message 在会话里的位置，
 * 由调用方按自己的计数口径传入（spawn 路径 = `turn_start` / assistant `message_start`，
 * attach 与 history 路径 = 落盘记录序）。三者的组合就是「这一块属于哪条消息的哪个位置」，
 * 客户端不再靠事件到达顺序去猜。
 *
 * 空的 text/thinking 块直接跳过（不编空块，客户端「空块不画」才可信）；下标保持原值不动。
 * @param {any} message pi 的 message（`content` 数组或纯字符串）
 * @param {{turnIndex?:number, messageIndex?:number}} [pos]
 * @returns {Array<{type:"thinking"|"text"|"toolCall", index:number, turnIndex:number, messageIndex:number, text?:string, id?:string|null, name?:string|null, args?:any}>}
 */
export function projectMessageBlocks(message, { turnIndex = 0, messageIndex = 0 } = {}) {
  const content = Array.isArray(message?.content) ? message.content : [{ type: "text", text: message?.content ?? "" }];
  const out = [];
  content.forEach((b, index) => {
    if (b?.type === "text") {
      if (b.text) out.push({ type: "text", index, turnIndex, messageIndex, text: b.text });
    } else if (b?.type === "thinking") {
      if (b.thinking) out.push({ type: "thinking", index, turnIndex, messageIndex, text: b.thinking });
    } else if (b?.type === "toolCall") {
      // pi 落盘（以及 RPC get_messages）里的工具参数键是 `arguments`，`args` 只为兼容旧夹具。
      out.push({ type: "toolCall", index, turnIndex, messageIndex, id: b.id ?? null, name: b.name ?? null, args: b.arguments ?? b.args ?? null });
    }
  });
  return out;
}

/**
 * 历史消息里的思考块总数（`blocks[].type === "thinking"`；`/stats.thinkingBlocks` 口径，
 * 文件聚合 / live / attach 三处共用同一计数，避免各写一份口径）。
 * @param {any[]} messages `readHistory` 规整后的消息（可空）
 * @returns {number}
 */
export function countThinkingBlocks(messages) {
  let count = 0;
  for (const m of Array.isArray(messages) ? messages : []) {
    for (const b of Array.isArray(m?.blocks) ? m.blocks : []) if (b?.type === "thinking") count++;
  }
  return count;
}

/**
 * 从会话文件读取历史消息（只读；按完整 JSONL 行解析，半行丢弃）。
 *
 * 解析结果按 `(file, mtimeMs, size)` 缓存在 `historyCache`（同 `readFileMeta` 的 `fileCache` 口径）：
 * 文件改动（mtime/size 变）即失效；文件消失 → 返回 `[]` 不抛（并丢掉旧条目）。
 * 返回的是缓存数组的**浅拷贝**：调用方可以对数组做 `sort/reverse/push` 而不污染缓存；
 * 消息对象本身是共享的，但 `src/` 里的调用方只读（`server.mjs` 走 `sliceHistoryPage/Around`
 * 均是 `slice`，`[...history].reverse()` 也先复制），所以不做深拷贝（591 条深拷贝的成本与重解析同级）。
 * @param {string} file
 * @param {{limit?:number}} [opts]
 */
export function readHistory(file, opts = {}) {
  const limit = opts.limit ?? 0; // 0 = 全部
  const customAttach = hasCustomAttachOptions(opts);
  const attachOpts = attachOptionsOf(opts);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    // 文件不见了：清掉可能残留的条目（否则 entries 里永远挂着死路径），空结果是唯一安全的答案。
    historyCache.delete(file);
    historyCacheCounters.misses++;
    return [];
  }
  const cached = customAttach ? null : historyCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    historyCacheCounters.hits++;
    // 命中即刷新 LRU 位置（Map 保序，删了再插回到队尾）。
    historyCache.delete(file);
    historyCache.set(file, cached);
    // 装饰步骤放在返回前：缓存里存的是未挂 attachments 的消息对象与平行附件清单，
    // 每次返回浅拷贝一条挂 attachments 的副本（纯文本消息对象原样复用 ⇒ 深度相等不变、缓存不被改写）。
    const messages = decorateWithAttachments(cached.messages, cached.attachments);
    return limit > 0 ? messages.slice(-limit) : messages.slice();
  }
  let out;
  try {
    const text = fs.readFileSync(file, "utf8");
    out = customAttach ? parseHistoryTextWithAttachOptions(text, attachOpts) : parseHistoryText(text);
  } catch {
    // 与老行为一致：读不到就是没有历史（含 stat 到 read 之间被删掉的竞态）。
    historyCache.delete(file);
    historyCacheCounters.misses++;
    return [];
  }
  historyCacheCounters.misses++;
  // 把附件清单拆到平行数组、消息本体保持未装饰（缓存不存装饰结果；返回前再挂）。
  const metas = out.map((m) => {
    const atts = m.attachments && m.attachments.length ? m.attachments : null;
    if (Object.prototype.hasOwnProperty.call(m, "attachments")) delete m.attachments;
    return atts;
  });
  const decorated = decorateWithAttachments(out, metas);
  if (!customAttach) {
    historyCache.delete(file);
    historyCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, messages: out, attachments: metas });
    // LRU 淘汰：超上限踢最久未用的那份（`Map.keys()` 首项）。
    while (historyCache.size > HISTORY_CACHE_MAX) historyCache.delete(historyCache.keys().next().value);
  }
  return limit > 0 ? decorated.slice(-limit) : decorated.slice();
}

/** `readHistory` 解析缓存的可观测计数（测试/诊断用；`entries` = 当前缓存份数）。 */
export function historyCacheStats() {
  return { hits: historyCacheCounters.hits, misses: historyCacheCounters.misses, entries: historyCache.size };
}

/** 清空 `readHistory` 解析缓存与计数（测试用；生产不调用）。 */
export function resetHistoryCache() {
  historyCache.clear();
  historyCacheCounters.hits = 0;
  historyCacheCounters.misses = 0;
}

/**
 * 树活动路径：从 `leafId` 沿 `parentId` 回溯到根（root-first）。
 * 环/缺父安全：遇到已访问 id 或父节点缺失即停（不抛、不死循环）。
 * 同时服务两处：S2 文件历史读取（leaf = 最后一条非 session 条目）与 `/tree` 锚点校验（leafId 来自 pi）。
 * @param {any[]} entries 条目列表（get_entries 或文件记录，append 顺序）
 * @param {string|null|undefined} leafId
 * @returns {any[]}
 */
export function activeEntryPath(entries, leafId) {
  const list = Array.isArray(entries) ? entries : [];
  if (leafId === null || leafId === undefined) return [];
  const byId = new Map();
  for (const entry of list) {
    if (typeof entry?.id === "string" && entry.id) byId.set(entry.id, entry);
  }
  const path = [];
  const seen = new Set();
  let cur = byId.get(String(leafId)) ?? null;
  while (cur && typeof cur.id === "string" && !seen.has(cur.id)) {
    seen.add(cur.id);
    path.push(cur);
    const parentId = cur.parentId;
    if (typeof parentId !== "string" || !parentId) break;
    cur = byId.get(parentId) ?? null;
  }
  return path.reverse();
}

/** `custom_message.content` 严格投影：字符串或全为 `{type:"text",text:string}` 的有序块 → 纯文本；否则 null。 */
export function customMessageContentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts = [];
  for (const b of content) {
    if (!b || typeof b !== "object" || b.type !== "text" || typeof b.text !== "string") return null;
    parts.push(b.text);
  }
  return parts.join("\n");
}

/** 树条目里的重复 id（非空字符串；session 头不参与）。重复 id 的 custom_message 不可核实，不投影。 */
export function duplicateEntryIds(entries) {
  const seen = new Set();
  const dup = new Set();
  for (const rec of Array.isArray(entries) ? entries : []) {
    if (!rec || typeof rec !== "object" || rec.type === "session") continue;
    const id = rec.id;
    if (typeof id !== "string" || !id.trim()) continue;
    if (seen.has(id)) dup.add(id);
    else seen.add(id);
  }
  return dup;
}

/**
 * 可展示的 custom_message 条目 → 安全投影 `{entryId,text,ts}`；不返回 details/customType/原始 content。
 * 条件：type=custom_message、id 唯一非空字符串、display 严格 true、customType 非空字符串、content 合法。
 */
export function projectCustomMessage(rec, duplicateIds = null) {
  if (!rec || typeof rec !== "object" || rec.type !== "custom_message") return null;
  const id = rec.id;
  if (typeof id !== "string" || !id.trim()) return null;
  if (duplicateIds instanceof Set && duplicateIds.has(id)) return null;
  if (rec.display !== true) return null;
  if (typeof rec.customType !== "string" || !rec.customType.trim()) return null;
  const text = customMessageContentText(rec.content);
  if (text === null) return null;
  return {
    entryId: id,
    text,
    ts: typeof rec.timestamp === "string" && rec.timestamp ? rec.timestamp : null,
  };
}

/** `/entries` 线级条目收窄：不返回 details/data；custom_message 不返回 customType/display/原始块。 */
export function sanitizeTreeEntryForWire(entry) {
  if (!entry || typeof entry !== "object") return entry;
  const out = { ...entry };
  delete out.details;
  delete out.data;
  delete out.customType;
  delete out.display;
  if (out.message && typeof out.message === "object") {
    const message = { ...out.message };
    delete message.details;
    delete message.data;
    delete message.customType;
    delete message.display;
    out.message = message;
  }
  if (out.type === "custom_message") {
    const text = customMessageContentText(entry.content);
    if (text === null) delete out.content;
    else out.content = text;
  }
  return out;
}

/**
 * `/tree <entryId>` 的落点语义（对齐 pi 1.10.0 `resolveTreeNavigationTarget`）：
 * `type==="message" && role==="user"` 或 `custom_message` ⇒ `"before"`（leaf 移到其 `parentId`，回到这条之前）；
 * 其它任何 entry ⇒ `"at"`（leaf 移到 entry 自身，继续于其后）。
 * @param {any} entry 会话树条目
 * @returns {"before"|"at"}
 */
export function treeLandingOf(entry) {
  const isUserMessage = entry?.type === "message" && entry?.message?.role === "user";
  return isUserMessage || entry?.type === "custom_message" ? "before" : "at";
}

/**
 * 落点路径上的悬挂工具调用警告：从 `leafId` 沿 `parentId` 回溯的路径上，
 * assistant message 的 toolCall 块（content 数组里类型为 toolCall 的块）按 id 收集，
 * 与路径上 `role:"toolResult"` 条目的 `toolCallId` 配对；有未配对 ⇒ `["dangling_tool_call"]`。
 * 不阻断（pi 原生允许），只作为只增字段交客户端二次确认。
 * @param {any[]} entries
 * @param {string|null|undefined} leafId
 * @returns {string[]}
 */
export function danglingToolCallWarnings(entries, leafId) {
  const path = activeEntryPath(entries, leafId);
  if (!path.length) return [];
  const calls = new Set();
  const results = new Set();
  for (const rec of path) {
    if (rec?.type !== "message" || !rec.message) continue;
    const role = rec.message.role;
    if (role === "assistant") {
      const content = Array.isArray(rec.message.content) ? rec.message.content : [];
      for (const b of content) {
        if (b?.type === "toolCall" && typeof b.id === "string" && b.id) calls.add(b.id);
      }
    } else if (role === "toolResult") {
      const id = rec.message.toolCallId;
      if (typeof id === "string" && id) results.add(id);
    }
  }
  for (const id of calls) if (!results.has(id)) return ["dangling_tool_call"];
  return [];
}

/** 文本 → JSON 记录数组（半行/坏行一律丢弃：窗口从行中间切进来时首尾行必然不完整）。 */
function parseRecords(text) {
  const records = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // 半行丢弃
    }
  }
  return records;
}

/**
 * 活动路径上的记录（S2 树语义）：
 * - 文件里**有** `parentId` 字段（pi v2/v3 树；session 头行除外）⇒ leaf = 最后一条非 session 记录，
 *   沿 `parentId` 回溯到根，只保留这条活动路径（旁支/被放弃分支不进历史）；
 *   环/缺父/leaf 缺 id 一律安全退化（回溯到断点即停；完全无可用 leaf 时退回原顺序）。
 * - **完全没有** `parentId` 的旧文件/夹具保持线性旧行为（向后兼容）。
 * @param {any[]} records
 * @returns {any[]}
 */
function activeHistoryRecords(records) {
  const hasTree = records.some(
    (rec) => rec && typeof rec === "object" && rec.type !== "session" && Object.prototype.hasOwnProperty.call(rec, "parentId"),
  );
  if (!hasTree) return records;
  let leaf = null;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i];
    if (rec && typeof rec === "object" && rec.type !== "session") {
      leaf = rec;
      break;
    }
  }
  if (!leaf || typeof leaf.id !== "string" || !leaf.id) return records;
  const path = activeEntryPath(records, leaf.id);
  return path.length ? path : records;
}

/**
 * 顺序三元组计数的一条消息推进（**口径唯一真源**）：一轮 = 一条 user 消息（`turnIndex`），
 * `messageIndex` = 第几条 assistant。历史（`messagesFromRecords`）、live 帧（`pi-session.mjs` / `attached-session.mjs`）
 * 与 `/tree` 换叶后的重算（`server.mjs#navigateSessionTree`）都走这一条尺 —— 各写一套就是 live key
 * （`L<turn>:<msg>`）与历史 key 撞号/错位（dispatch-r12 U6）。
 * @param {{turnIndex:number, messageIndex:number}} counters
 * @param {string|null|undefined} role 消息角色
 * @returns {{turnIndex:number, messageIndex:number}}
 */
export function advanceCounters(counters, role) {
  if (role === "user") return { turnIndex: counters.turnIndex + 1, messageIndex: counters.messageIndex };
  if (role === "assistant") return { turnIndex: counters.turnIndex, messageIndex: counters.messageIndex + 1 };
  return counters;
}

/**
 * 一组活动路径上的规整消息 → 顺序三元组计数（`advanceCounters` 累加到底）。
 * `/tree` 换叶、attach 换叶与 `LiveSession` spawn 种入都按活动路径调它，
 * 不再让 live 计数从 0 起（否则换叶/重启后帧 key 与 `/history` 的 key 撞号）。
 * @param {any[]} messages
 * @returns {{turnIndex:number, messageIndex:number}}
 */
export function countersFromMessages(messages) {
  let counters = { turnIndex: 0, messageIndex: 0 };
  for (const m of Array.isArray(messages) ? messages : []) counters = advanceCounters(counters, m?.role);
  return counters;
}

/** 是否传了测试注入的附件选项（uploadDir/materialize/maxBytes）：自定义路径不进 LRU 缓存。 */
function hasCustomAttachOptions(opts) {
  return Boolean(
    opts &&
      (Object.prototype.hasOwnProperty.call(opts, "uploadDir") ||
        Object.prototype.hasOwnProperty.call(opts, "materialize") ||
        Object.prototype.hasOwnProperty.call(opts, "maxBytes")),
  );
}

/** 从 readHistory 的 opts 里挑出附件投影选项（其余字段如 limit 不往下传）。 */
function attachOptionsOf(opts) {
  const out = {};
  if (!opts) return out;
  if (opts.uploadDir !== undefined) out.uploadDir = opts.uploadDir;
  if (opts.maxBytes !== undefined) out.maxBytes = opts.maxBytes;
  if (opts.materialize !== undefined) out.materialize = opts.materialize;
  return out;
}

/** 未装饰消息 + 平行附件清单 → 返回消息（有附件的浅拷贝并挂 `attachments`，纯文本保持原对象）。 */
function decorateWithAttachments(messages, metas) {
  if (!Array.isArray(metas)) return messages;
  return messages.map((m, i) => {
    const atts = metas[i];
    return atts && atts.length ? { ...m, attachments: atts.slice() } : m;
  });
}

/**
 * 活动记录 → 规整历史（`turnIndex/messageIndex` 按传入路径顺序重算，与 live 口径一致）。
 * 按协议 additive `attachments[]` 投影 user 消息（空数组不写键）；`attachOpts` 可注入
 * uploadDir/materialize（默认走 UPLOAD_DIR 内容寻址材料化）。
 */
function messagesFromRecords(records, attachOpts = {}, meta = {}) {
  const out = [];
  // 会话内位置计数：一轮 = 一条 user 消息；messageIndex = 第几条 assistant（口径 = `advanceCounters`）。
  // 与 `attached-session.mjs` 的实时口径一致，客户端因此能用同一把 key 认消息。
  let counters = { turnIndex: 0, messageIndex: 0 };
  for (const rec of records) {
    if (rec?.type === "custom_message") {
      const custom = projectCustomMessage(rec, meta.duplicateIds ?? null);
      if (!custom) continue;
      out.push({
        entryId: custom.entryId,
        role: "custom",
        text: custom.text,
        thinking: "",
        toolCallId: null,
        toolName: null,
        isError: false,
        toolCalls: [],
        blocks: [],
        turnIndex: counters.turnIndex,
        messageIndex: counters.messageIndex,
        ts: custom.ts,
        usage: null,
        model: null,
        provider: null,
        durationMs: null,
        stopReason: null,
        errorMessage: null,
      });
      continue;
    }
    if (rec?.type !== "message") continue;
    const m = rec.message;
    if (!m) continue;
    // role:"custom" 不是树上的 custom_message 条目（无树项/无法核实）⇒ 不当通知展示。
    if (m.role === "custom") continue;
    if (m.role === "user" || m.role === "assistant") counters = advanceCounters(counters, m.role);
    const { turnIndex, messageIndex } = counters;
    const content = Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content ?? "" }];
    const textParts = [];
    const thinkingParts = [];
    const toolCalls = [];
    for (const b of content) {
      if (b?.type === "text" && b.text) textParts.push(b.text);
      else if (b?.type === "thinking" && b.thinking) thinkingParts.push(b.thinking);
      else if (b?.type === "toolCall") {
        // pi 落盘（以及 RPC get_messages）里的工具参数键是 `arguments`，
        // 以前只读 `b.args` ⇒ 历史回放的 toolCalls[].args 恒为 null，网页端展开工具卡
        // 只剩「输出」段看不到命令本体（R5 实测）。两条键都收，`args` 留着兼容旧夹具。
        toolCalls.push({ id: b.id, name: b.name, args: b.arguments ?? b.args ?? null });
      }
    }
    const outMsg = {
      entryId: rec.id,
      role: m.role,
      text: textParts.join("\n"),
      // 思考正文：以前不回放，客户端「过程」折叠块重开会话后读不到思考内容（R4 实测）。
      // 无 thinking 块时是空串，旧客户端忽略这个字段，契约向后兼容。
      thinking: thinkingParts.join("\n"),
      // toolResult 靠它并回对应工具卡片（多工具轮次里只看「上一条 tool」会堆错位置）。
      toolCallId: m.toolCallId ?? null,
      // toolResult 行才有的字段：客户端拿它显示「完成 · 耗时」与错误色，没有就回退到「完成」。
      toolName: m.toolName ?? null,
      isError: m.isError === true,
      toolCalls,
      // 保序块（additive）：旧客户端忽略它，继续读 text/thinking/toolCalls。
      blocks: projectMessageBlocks(m, { turnIndex, messageIndex }),
      turnIndex,
      messageIndex,
      ts: m.timestamp ? new Date(m.timestamp).toISOString() : rec.timestamp,
      usage: m.usage ?? null,
      model: m.model ?? null,
      provider: m.provider ?? null,
      durationMs: m.durationMs ?? null,
      stopReason: m.stopReason ?? null,
      errorMessage: m.errorMessage ?? null,
    };
    if (m.role === "user") {
      const attachments = attachmentsOf(m, attachOpts);
      if (attachments.length) outMsg.attachments = attachments;
    }
    out.push(outMsg);
  }
  return out;
}

/**
 * live 条目列表 + leafId → 活动路径上的规整历史（与 `parseHistoryText` 同口径，只是 leaf 由调用方给出）。
 * 用于 `GET /v1/sessions/:id/history`：`/tree` 换叶只改 pi 内存 leaf、不追加条目，文件口径读到的仍是旧分支；
 * `get_entries` 的 entries+leafId 才是换叶后的活动树。leafId 缺失或路径为空 ⇒ `[]`（调用方据此回落文件口径）。
 * @param {any[]} entries
 * @param {string|null|undefined} leafId
 * @returns {any[]}
 */
export function activeHistoryMessages(entries, leafId, opts = {}) {
  const path = activeEntryPath(entries, leafId);
  return path.length ? messagesFromRecords(path, attachOptionsOf(opts), { duplicateIds: duplicateEntryIds(entries) }) : [];
}

/**
 * 会话文件 → 原始记录数组（与 `readHistory` 同一次解析口径：半行/坏行丢弃，不投影、不缓存）。
 * attach tailer 在换叶时用 `activeHistoryMessages(records, leafId)` 回溯活动路径（与 `/history` 同源），
 * 只在检测到换叶时读一次（`attached-session.mjs#noteTreeRecord`）。
 * @param {string} file
 * @returns {any[]}
 */
export function readSessionRecords(file) {
  try {
    return parseRecords(fs.readFileSync(file, "utf8"));
  } catch {
    return [];
  }
}

/**
 * 会话文件末条树记录的 `id`：attach tailer 判断「下一记录的 `parentId` 是否跳了」的基线
 * （不读整文件，只读尾窗 `TAIL_RETRY_BYTES`）。读不到 / 空文件 / 没有带 `id` 的非 session 记录 ⇒ null
 * （调用方以第一个见到的记录自建基线，不猜）。
 * @param {string} file
 * @returns {string|null}
 */
/**
 * 按目标找会话文件里最近一条 user message 条目的 `id`（spawn 的 `user_message` 落盘竞态兜底用：
 * pi 在 `message_end(user)` 事件之后才 append 会话文件，hub 收到事件后短重试读尾窗即可拿到正式 entryId）。
 * 只读尾窗（64KB→1MB，与 `lastTreeLeafId` 同口径）；不命中/文件缺失/坏行 ⇒ null（不猜、不伪造）。
 * 匹配条件：`type:"message" && role:"user"`、`id` 非空且不在 `excludeIds`；给了 `text` 就必须正文相等，
 * 给了 `timestamp` 且记录带数字 timestamp 就必须相等（避免同文本旧消息在落盘前被认成新条目的 id）。
 * @param {string} file
 * @param {{text?:string, timestamp?:number|null, excludeIds?:Iterable<string>}} [target]
 * @returns {string|null}
 */
export function findUserMessageEntryId(file, target = {}) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  if (!stat.size) return null;
  const excluded = target.excludeIds instanceof Set ? target.excludeIds : new Set(target.excludeIds ?? []);
  const wantedText = typeof target.text === "string" ? target.text : null;
  const wantedTs = Number.isFinite(target.timestamp) ? target.timestamp : null;
  const matchIn = (text) => {
    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (!line) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue; // 尾窗从行中间切进来：跳过不完整行
      }
      if (rec?.type !== "message" || rec.message?.role !== "user") continue;
      const id = typeof rec.id === "string" && rec.id ? rec.id : "";
      if (!id || excluded.has(id)) continue;
      const m = rec.message;
      if (wantedText !== null) {
        const content = m.content;
        const textOf = typeof content === "string" ? content : (Array.isArray(content) ? content : []).filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
        if (textOf !== wantedText) continue;
      }
      if (wantedTs !== null && Number.isFinite(m.timestamp) && m.timestamp !== wantedTs) continue;
      return id;
    }
    return null;
  };
  for (const window of [TAIL_BYTES, TAIL_RETRY_BYTES]) {
    try {
      const hit = matchIn(readTail(file, stat.size, window).text);
      if (hit) return hit;
    } catch {
      return null;
    }
  }
  return null;
}

export function lastTreeLeafId(file) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  if (!stat.size) return null;
  let text;
  try {
    text = readTail(file, stat.size, TAIL_RETRY_BYTES).text;
  } catch {
    return null;
  }
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue; // 尾窗从行中间切进来：首行不完整，跳过
    }
    if (rec && rec.type !== "session" && typeof rec.id === "string" && rec.id) return rec.id;
  }
  return null;
}

/**
 * 会话文件正文（整段或头/尾窗口）→ 规整历史（`readHistory` 与 `readHistoryWindowed` 共用）。
 * 树文件按活动路径输出（见 `activeHistoryRecords`）；无 `parentId` 的旧文件线性不变。
 * @param {string} text
 * @returns {any[]}
 */
function parseHistoryText(text) {
  const records = parseRecords(text);
  return messagesFromRecords(activeHistoryRecords(records), {}, { duplicateIds: duplicateEntryIds(records) });
}

/** 同 parseHistoryText，但带测试注入的附件选项（自定义 uploadDir/materialize，不进 LRU 缓存）。 */
function parseHistoryTextWithAttachOptions(text, attachOpts) {
  const records = parseRecords(text);
  return messagesFromRecords(activeHistoryRecords(records), attachOpts, { duplicateIds: duplicateEntryIds(records) });
}

/** toolCall 块的可搜文本：工具名 + 参数字符串（对象参数按 JSON 原文）。 */
function toolCallSearchText(name, args) {
  let argsText = "";
  if (typeof args === "string") argsText = args;
  else if (args !== null && args !== undefined) {
    try {
      argsText = JSON.stringify(args);
    } catch {
      argsText = "";
    }
  }
  return [name ?? "", argsText].filter((s) => typeof s === "string" && s).join(" ").trim();
}

/**
 * 会话文件正文 → 可搜文本段（会话正文搜索专用）。
 *
 * 口径与 `/history` 同源（`activeHistoryRecords` 活动路径 + `messagesFromRecords` 规整），
 * 但只投影可搜字段（不挂附件、不 materialize 图片、不写盘）并把 text/thinking/toolCall/toolResult
 * 分成段，供 `src/session-search.mjs` 按 scope 白名单筛选：
 *   - `user` 文本：剥掉尾部 hub 附件尾注（`stripAttachmentTail`）；`【pi:…】` 系统通知不算正文；
 *   - `assistant` text / thinking / toolCall（工具名 + 参数）；
 *   - `toolResult` 文本。
 * 空段直接跳过（不编空段）；`entryId` 保留 `rec.id`（客户端命中跳转 `history?around=` 用）。
 * @param {string} text 会话文件全文
 * @returns {Array<{entryId:string|null, role:string, blockType:"text"|"thinking"|"toolCall"|"toolResult", turnIndex:number, messageIndex:number, text:string}>}
 */
export function parseSearchSegments(text) {
  const records = parseRecords(text);
  const messages = messagesFromRecords(activeHistoryRecords(records), { materialize: null }, { duplicateIds: duplicateEntryIds(records) });
  const segments = [];
  const push = (m, blockType, body) => {
    if (typeof body !== "string" || !body.trim()) return;
    segments.push({
      entryId: typeof m.entryId === "string" && m.entryId ? m.entryId : null,
      role: m.role,
      blockType,
      turnIndex: m.turnIndex,
      messageIndex: m.messageIndex,
      text: body,
    });
  };
  for (const m of messages) {
    if (m.role === "user") {
      const body = stripAttachmentTail(m.text ?? "");
      const trimmed = body.trim();
      if (!trimmed || isSystemNotifyText(trimmed)) continue;
      push(m, "text", body);
      continue;
    }
    if (m.role === "toolResult") {
      push(m, "toolResult", m.text ?? "");
      continue;
    }
    if (m.role !== "assistant") continue;
    const blocks = Array.isArray(m.blocks) ? m.blocks : [];
    for (const block of blocks) {
      if (block?.type === "text") push(m, "text", block.text ?? "");
      else if (block?.type === "thinking") push(m, "thinking", block.text ?? "");
      else if (block?.type === "toolCall") push(m, "toolCall", toolCallSearchText(block.name, block.args));
    }
  }
  return segments;
}

/**
 * 会话文件 → 历史消息 + 「是否只读到窗口」。
 *
 * `/marks` 要给**会话全局**刻度，但会话文件可能几十 MB（长跑会话的 thinking 就占大头）：
 * 沿用 `readFileMeta` 已经用过的那对常量（`HEAD_RETRY_BYTES` + `TAIL_RETRY_BYTES`，各 1 MB）
 * 当扫描上限——文件在头+尾窗口内就整份解析（与 `readHistory` 一致），超了只解析头尾两窗并置
 * `truncated:true`，由客户端标注「旧刻度缺失」。不另造魔数，也不静默把中段刻度说成全量。
 *
 * 树文件窗口口径：头尾两窗的记录合并后仍按 `activeHistoryRecords` 取活动路径（旁支不冒充活动路径）；
 * 路径跨过被省略的中段时只能给出窗口内可验证的那段（不猜），并如实 `truncated:true`。
 * @param {string} file
 * @returns {{messages:any[], truncated:boolean}}
 */
export function readHistoryWindowed(file, opts = {}) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return { messages: [], truncated: false };
  }
  if (stat.size <= HEAD_RETRY_BYTES + TAIL_RETRY_BYTES) {
    return { messages: readHistory(file, opts), truncated: false };
  }
  const head = parseRecords(readHead(file, HEAD_RETRY_BYTES));
  const tail = parseRecords(readTail(file, stat.size, TAIL_RETRY_BYTES).text);
  const records = [...head, ...tail];
  const messages = messagesFromRecords(activeHistoryRecords(records), attachOptionsOf(opts), { duplicateIds: duplicateEntryIds(records) });
  return { messages, truncated: true };
}

/** 刻度 `preview` 的截断长度：正文首个非空行，40 字够认出是哪一句。 */
export const MARK_PREVIEW_MAX = 40;
/** 无正文时的刻度预览（只有附件/只有图片的消息，正文是空串）。 */
export const MARK_PREVIEW_EMPTY = "（附件）";

/**
 * 一条消息的正文 → 刻度预览：首个非空行，超过 `MARK_PREVIEW_MAX` 字截断加 `…`。
 * 按码点切（CJK/emoji 不会被腰斩）。正文为空（只有附件）→ `MARK_PREVIEW_EMPTY`。
 * @param {string|null|undefined} text
 * @returns {string}
 */
function markPreview(text) {
  const line = String(text ?? "")
    .split("\n")
    .map((s) => s.trim())
    .find(Boolean);
  if (!line) return MARK_PREVIEW_EMPTY;
  const chars = Array.from(line);
  return chars.length <= MARK_PREVIEW_MAX ? line : `${chars.slice(0, MARK_PREVIEW_MAX).join("")}…`;
}

/**
 * 会话全局检查点（右侧进度条刻度）——纯函数，输入就是 `readHistory` 的规整历史。
 *
 * 口径（两端逐字一致，见 `docs/archive/r5-paging-focus/PLAN.md` §0.1/§1.1）：
 * - 一轮 = 一条 user 消息开头；`user` 刻度 = 该轮的 user 消息。
 * - `ai` 刻度 = 该轮**最后一条有正文**的 assistant（同一轮多条 assistant 取最后一条，
 *   流式中那条不落盘所以不在集合里）；空回答（正文 trim 为空）不出 ai 刻度。
 * - `entryId` 只认会话文件里的 `rec.id`（与 `sliceHistoryPage` 的 `nextBefore` 同源）；
 *   没有 id 的记录**跳过、不伪造**（但它仍然算作一条 user/assistant，轮次归属不被它带偏）。
 * - `turnIndex` 从 0 起，一条 user 消息 +1；同一轮的 user/ai 刻度共享同一个 `turnIndex`。
 * @param {Array<{role?:string, entryId?:string|null, text?:string}>} historyMessages 按时间升序
 * @returns {Array<{entryId:string, kind:"user"|"ai", preview:string, turnIndex:number}>}
 */
export function buildMarks(historyMessages) {
  const all = Array.isArray(historyMessages) ? historyMessages : [];
  const marks = [];
  let turnIndex = -1; // 第一条 user 之前是 -1（那之前的 assistant 不成轮）
  let aiAt = -1; // 本轮已出的 ai 刻度下标；后来的 assistant 就地覆盖它
  for (const m of all) {
    if (!m) continue;
    if (m.role === "user") {
      turnIndex += 1;
      aiAt = -1;
      if (!m.entryId) continue; // 没 id：这一轮仍计数，只是点不到它（不伪造 entryId）
      marks.push({ entryId: m.entryId, kind: "user", preview: markPreview(m.text), turnIndex });
    } else if (m.role === "assistant") {
      if (turnIndex < 0) continue; // 首个 user 之前的 assistant（极少见）不划进任何一轮
      if (!String(m.text ?? "").trim()) continue; // 空回答不出刻度
      if (!m.entryId) continue;
      const mark = { entryId: m.entryId, kind: "ai", preview: markPreview(m.text), turnIndex };
      if (aiAt >= 0) marks[aiAt] = mark;
      else {
        aiAt = marks.length;
        marks.push(mark);
      }
    }
  }
  return marks;
}

/**
 * `around` 缺省页大小：与两端首屏一页同口径（网页 `historyPageQuery` 默认 60、安卓 `HISTORY_PAGE = 60`）。
 * 只在 `GET /v1/sessions/:id/history?around=` 不带 `limit` 时使用；`before` 路径的「缺省 = 全部」不变。
 */
export const HISTORY_PAGE_DEFAULT = 60;

/**
 * 历史分页切片（「更早一页」）。live 与文件两条来源共用同一份语义。
 *
 * - `before` 缺省：返回**最新** `limit` 条（`limit<=0` = 全部，向后兼容老客户端）。
 * - `before=<entryId>`：返回该条之前（更旧）的一页，找不到该 entryId 抛 `code=stale_cursor`
 *   （客户端会话被压缩/分叉后游标会失效，必须能区分「没有更早的了」和「游标错了」）。
 *
 * 页边界一律**对齐到 user 消息**（一轮的起点）：
 * 客户端按页独立解析历史，若一页从 `toolResult` 中间开始，那半轮的工具输出会变成孤立卡片、
 * 对应的 `toolCalls` 在上一页又只有输入没有输出（真机可见）。因此 `start` 只会往「更旧」方向
 * 退到一个 user 消息；代价是一页可能略多于 `limit` 条（单个超长轮次会整轮返回），这是有意的。
 *
 * @param {Array<{role?:string, entryId?:string|null}>} messages 按时间升序的规整历史
 * @param {{limit?:number, before?:string|null}} [opts]
 * @returns {{messages:Array, hasMore:boolean, total:number, nextBefore:string|null}}
 */
export function sliceHistoryPage(messages, opts = {}) {
  const all = Array.isArray(messages) ? messages : [];
  const total = all.length;
  const limit = Number(opts.limit ?? 0);
  const before = opts.before == null || opts.before === "" ? null : String(opts.before);
  let end = total;
  if (before != null) {
    const idx = all.findIndex((m) => m && m.entryId === before);
    if (idx < 0) {
      const err = new Error(`unknown history cursor ${before}`);
      err.code = "stale_cursor";
      throw err;
    }
    end = idx;
  }
  if (limit <= 0) return { messages: all.slice(0, end), hasMore: false, total, nextBefore: null };
  let start = Math.max(0, end - limit);
  while (start > 0 && all[start]?.role !== "user") start--;
  const page = all.slice(start, end);
  return {
    messages: page,
    hasMore: start > 0,
    total,
    // 客户端下一次 `before`：本页最旧一条的 entryId；为 null 说明这条没有 id（老会话），
    // 客户端必须退回「全量重拉」，不能拿 null 当游标。
    nextBefore: start > 0 ? (page[0]?.entryId ?? null) : null,
  };
}

/**
 * 以 `entryId` 为中心的一页（`GET /v1/sessions/:id/history?around=<entryId>`）。
 *
 * 「进度条跳到没加载过的检查点」的唯一取数路径：客户端拿到这一页后把它并进已加载历史，
 * 再滚到该条。窗口 = `[anchor - floor((limit-1)/2), anchor + …]`，在会话首/尾处**夹紧**而不是
 * 留半页空白（跳到最旧一条时必须能看到最新内容，反之亦然）。`limit` 缺省用
 * `HISTORY_PAGE_DEFAULT`；`limit<=0` 也按缺省处理（`around` 要的是邻域，不是全量）。
 *
 * 与 `sliceHistoryPage` 一样把**页头**对齐到 user 消息（一轮的起点）：否则一页从 `toolResult`
 * 中间开始，那半轮的工具输出会变成孤立卡片。代价同前——一页可能略多于 `limit` 条。
 * @param {Array<{role?:string, entryId?:string|null}>} messages 按时间升序的规整历史
 * @param {string} entryId 锚点（会话文件里的 `rec.id`）
 * @param {number} [limit] 页大小（缺省/非正数 → `HISTORY_PAGE_DEFAULT`）
 * @returns {{messages:Array, hasMore:boolean, total:number, nextBefore:string|null, anchorIndex:number, hasOlder:boolean, hasNewer:boolean}}
 */
export function sliceHistoryAround(messages, entryId, limit) {
  const all = Array.isArray(messages) ? messages : [];
  const total = all.length;
  const wanted = entryId == null ? "" : String(entryId);
  const anchorIndex = wanted ? all.findIndex((m) => m && m.entryId === wanted) : -1;
  if (anchorIndex < 0) {
    const err = new Error(`unknown history anchor ${wanted}`);
    err.code = "unknown_anchor";
    throw err;
  }
  const size = Number(limit) > 0 ? Math.floor(Number(limit)) : HISTORY_PAGE_DEFAULT;
  // 前后各约一半：先按锚点居中，再整体夹进 [0, total)（夹紧后仍是连续的一页）。
  let start = Math.max(0, anchorIndex - Math.floor((size - 1) / 2));
  const end = Math.min(total, start + size);
  start = Math.max(0, end - size);
  while (start > 0 && all[start]?.role !== "user") start--;
  const page = all.slice(start, end);
  const hasOlder = start > 0;
  return {
    messages: page,
    // 老字段保持旧语义：「还有更早的」（与 sliceHistoryPage.hasMore 一致）。
    hasMore: hasOlder,
    total,
    nextBefore: hasOlder ? (page[0]?.entryId ?? null) : null,
    anchorIndex,
    hasOlder,
    hasNewer: end < total,
  };
}
