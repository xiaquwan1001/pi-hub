/**
 * 会话正文搜索（`GET /v1/sessions/search` 的纯逻辑 + 有界扫描；只增端点，不改 `/v1/sessions?q=`）。
 *
 * 唯一真源与边界（`docs/PROTOCOL.md`「会话正文搜索」小节）：
 *   - 匹配 = 大小写不敏感子串（整串，不拆词/正则/模糊）；`q` trim 后 2..200 字、禁控制字符/换行；
 *   - `scope` 白名单 `{title,text,id,thinking,tool}`（逗号分隔，默认 `title,text`；空/重复/未知 token 非法）；
 *     `id` 只查会话 ID，`title` 复用会话行既有口径（name + 剥附件尾注的 preview + cwd），`thinking`/`tool` 默认关；
 *   - 正文口径复用 `sessions-index.parseSearchSegments`（活动路径、`【pi:…】` 系统通知不算正文、附件尾注剥离）；
 *     空会话 / `cwdExists:false` 不算命中；不搜 subagent 嵌套目录（扫描根只来自 `scanSessions`）；
 *   - 三层去重（会话级由调用方 `mergedSessions` 完成；这里做 entryId 级与同会话重复文本级，命中数累加）；
 *   - 排序：bestRole 优先（id > user > assistant > toolResult > title）→ updatedAt 倒序 → sessionId 升序；
 *   - 游标 = base64url(`{u,i}`)（updatedAtMs + sessionId，按 updatedAt 倒序/id 升序严格续翻）；
 *   - 每请求预算（文件数/字节数）触顶 ⇒ `truncated:true` + `nextCursor`，`total` 是本次窗口的命中会话数（下界）；
 *     单文件 > `maxFileBytes` 跳过并记入 `budget.skippedLarge`（诚实计数，不静默消失）；
 *   - 缓存仅服务端内存 LRU（64 MB / 256 条，按 `(file, mtimeMs, size)` 键 + 口径版本），不落盘、不写浏览器存储；
 *   - 异步读文件并逐文件让出事件循环（防长会话读盘堵 SSE）；全局单飞 1 个正文搜索（同参数复用，异参数 429）。
 *
 * 服务端常量副本（`SESSION_SEARCH`）由 `scripts/check-protocol.mjs` 与契约 `shared.sessionSearch` 对齐。
 */
import fs from "node:fs";
import { parseSearchSegments, sessionQueryFields } from "./sessions-index.mjs";

/** 协议 `shared.sessionSearch` 的服务端副本（改动必须同步契约/生成物，由 check-protocol 对齐）。 */
export const SESSION_SEARCH = Object.freeze({
  scopes: Object.freeze(["title", "text", "id", "thinking", "tool"]),
  minQuery: 2,
  maxQuery: 200,
  limit: 20,
  limitMax: 50,
  snippetRadius: 40,
  snippetMax: 140,
  maxSnippets: 3,
  maxFilesPerRequest: 200,
  maxBytesPerRequest: 32 * 1024 * 1024,
  maxFileBytes: 64 * 1024 * 1024,
  ratePerMinute: 30,
  schemaVersion: 1,
});

/** 可搜范围白名单（顺序即规范序，供单飞 key 与 scope 归一稳定）。 */
export const SEARCH_SCOPE_TOKENS = SESSION_SEARCH.scopes;
const DEFAULT_SCOPE = Object.freeze(["title", "text"]);

/** 命中角色优先级（一级排序键）：id > user > assistant > toolResult > title。 */
const ROLE_RANK = Object.freeze({ id: 0, user: 1, assistant: 2, toolResult: 3, title: 4 });

/** scope token → 可搜正文段类型（id/title 不走正文段，单独判）。 */
const SEGMENT_SCOPE = Object.freeze({ text: "text", thinking: "thinking", toolCall: "tool", toolResult: "tool" });

/** 元数据搜索无需构建正文文件表，也不消耗正文预算。 */
export function searchNeedsBody(scope) {
  return Object.values(SEGMENT_SCOPE).some((token) => scope.includes(token));
}

/** 正文段 LRU 上限（仅内存；与 sessions-index 的 historyCache 32 份分账，互不挤出）。 */
export const SEARCH_CACHE_MAX_BYTES = 64 * 1024 * 1024;
export const SEARCH_CACHE_MAX_ENTRIES = 256;

/**
 * 搜索词归一：trim 后 2..200 字（按码点）、禁控制字符/换行（`\u0000-\u001f\u007f`）；返回小写 needle 或 null。
 * @param {unknown} raw
 * @returns {string|null}
 */
export function normalizeSearchQuery(raw) {
  if (typeof raw !== "string") return null;
  if (/[\u0000-\u001f\u007f]/.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const length = Array.from(trimmed).length;
  if (length < SESSION_SEARCH.minQuery || length > SESSION_SEARCH.maxQuery) return null;
  return trimmed.toLowerCase();
}

/**
 * `scope` 解析：缺省（参数未出现）⇒ 默认 `["title","text"]`；给了就必须是逗号分隔的非空白名单 token，
 * 未知/空/重复 token 一律返回 null（调用方按输入卫生回 400 invalid_q）。返回规范化顺序数组。
 * @param {string|null|undefined} raw
 * @returns {string[]|null}
 */
export function parseSearchScope(raw) {
  if (raw === null || raw === undefined) return DEFAULT_SCOPE.slice();
  if (typeof raw !== "string") return null;
  if (!raw.trim()) return null;
  const seen = new Set();
  for (const part of raw.split(",")) {
    const token = part.trim();
    if (!token || !SEARCH_SCOPE_TOKENS.includes(token) || seen.has(token)) return null;
    seen.add(token);
  }
  if (!seen.size) return null;
  return SEARCH_SCOPE_TOKENS.filter((t) => seen.has(t));
}

/**
 * 搜索游标编码：base64url(JSON `{u:<updatedAtMs>, i:<sessionId>}`)。
 * @param {{u:number, i:string}} cursor
 * @returns {string}
 */
export function encodeSearchCursor({ u, i }) {
  return Buffer.from(JSON.stringify({ u, i }), "utf8").toString("base64url");
}

/**
 * 搜索游标解码：坏 base64/坏 JSON/字段缺失一律 null（调用方回 400 invalid_before，复用既有分页错误码）。
 * @param {unknown} raw
 * @returns {{u:number, i:string}|null}
 */
export function decodeSearchCursor(raw) {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const obj = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
    if (!Number.isFinite(obj.u) || typeof obj.i !== "string" || !obj.i) return null;
    return { u: obj.u, i: obj.i };
  } catch {
    return null;
  }
}

/** 行排序时钟（ms；无效时间排最后，与 sortSessionRows 同序）。 */
function rowSortMs(row) {
  const ms = Date.parse(row?.updatedAt ?? "");
  return Number.isFinite(ms) ? ms : -9007199254740991;
}

/** 非重叠出现次数（needle 为非空小写串）。 */
function countOccurrences(lowerText, needle) {
  if (!lowerText || !needle) return 0;
  let count = 0;
  let at = 0;
  while (true) {
    const idx = lowerText.indexOf(needle, at);
    if (idx < 0) return count;
    count += 1;
    at = idx + needle.length;
  }
}

/**
 * 生成片段 + 高亮偏移（`matchStart`/`matchLen` 是相对最终 snippet 的 UTF-16 下标）：
 * 先折叠 `\s+`→单空格并 trim（保持单行），再以命中点为中心取 `±snippetRadius` 码点窗口，
 * 总长不超过 `snippetMax`，两侧被截断补 `…`；偏移在最终 snippet 上重新计算（客户端不重算）。
 * @param {string} text 原文（含换行/多空白）
 * @param {string} needle 小写搜索词
 * @returns {{snippet:string, matchStart:number, matchLen:number}|null}
 */
export function buildSnippet(text, needle) {
  if (typeof text !== "string" || !text || !needle) return null;
  const lowerRaw = text.toLowerCase();
  if (lowerRaw.indexOf(needle) < 0) return null;
  let source = text.replace(/\s+/g, " ").trim();
  let matchLenStr = needle.replace(/\s+/g, " ").trim().length;
  let idx = source.toLowerCase().indexOf(needle.replace(/\s+/g, " ").trim());
  if (idx < 0) {
    // 折叠空白后找不到（查询词里带连续空格等）：退回单行原文再找一次，仍找不到则用原串。
    source = text.replace(/[\r\n]+/g, " ");
    matchLenStr = needle.length;
    idx = source.toLowerCase().indexOf(needle);
    if (idx < 0) {
      source = text;
      idx = lowerRaw.indexOf(needle);
    }
  }
  if (idx < 0) return null;
  const chars = Array.from(source);
  const cpIdx = Array.from(source.slice(0, idx)).length;
  const cpLen = Math.max(1, Array.from(source.slice(idx, idx + matchLenStr)).length);
  const radius = SESSION_SEARCH.snippetRadius;
  let start = Math.max(0, cpIdx - radius);
  let end = Math.min(chars.length, cpIdx + cpLen + radius);
  const max = SESSION_SEARCH.snippetMax;
  if (end - start > max) {
    // 预留省略号占位，保证最终 snippet（含 `…`）总长 ≤ snippetMax。
    const prefixCost = start > 0 ? 1 : 0;
    const suffixCost = end < chars.length ? 1 : 0;
    const coreMax = Math.max(1, max - prefixCost - suffixCost);
    if (cpLen >= coreMax) {
      start = cpIdx;
      end = Math.min(chars.length, cpIdx + coreMax);
    } else {
      start = Math.max(0, cpIdx - Math.max(1, Math.floor((coreMax - cpLen) / 2)));
      end = Math.min(chars.length, start + coreMax);
      if (end - start < cpLen) end = Math.min(chars.length, cpIdx + cpLen);
    }
  }
  const prefix = start > 0 ? "…" : "";
  const suffix = end < chars.length ? "…" : "";
  const snippet = prefix + chars.slice(start, end).join("") + suffix;
  const matchStart = prefix.length + chars.slice(start, Math.min(cpIdx, end)).join("").length;
  const matchLen = chars.slice(cpIdx, Math.min(end, cpIdx + cpLen)).join("").length;
  return { snippet, matchStart, matchLen };
}

function metadataMatch(role, text, needle) {
  const snippet = buildSnippet(text, needle);
  return snippet && { entryId: null, role, blockType: role, turnIndex: null, messageIndex: null, ...snippet };
}

/**
 * 单会话命中收集（纯函数）：一层会话内去重（同 entryId 一条 snippet、同文本只留最早一条），
 * `hitCount` 累加所有实际文本匹配次数；`bestRole` 取最高优先级命中角色；`matches` 最多 `maxSnippets` 条，
 * ID 命中只返回 ID 片段；否则优先给正文片段，最后退回 title 片段。
 * @param {any} row 会话列表行（`mergedSessions` 输出形状）
 * @param {Array<{entryId:string|null,role:string,blockType:string,turnIndex:number,messageIndex:number,text:string}>} segments
 * @param {string} needle 小写搜索词
 * @param {string[]} scope 归一化后的 scope token 数组
 * @param {number} [maxSnippets]
 * @returns {{hitCount:number, bestRole:string, matches:any[], snippetOverflow:boolean}|null}
 */
export function collectSessionHit(row, segments, needle, scope, maxSnippets = SESSION_SEARCH.maxSnippets) {
  const scopeSet = new Set(Array.isArray(scope) ? scope : DEFAULT_SCOPE);
  if (scopeSet.has("id")) {
    const match = metadataMatch("id", row.id, needle);
    if (match) {
      return { hitCount: countOccurrences(row.id.toLowerCase(), needle), bestRole: "id", matches: [match], snippetOverflow: false };
    }
  }
  let titleOccurrences = 0;
  let bodyOccurrences = 0;
  let bestRole = null;
  let bestRank = 99;
  const noteRole = (role) => {
    const rank = ROLE_RANK[role] ?? 9;
    if (rank < bestRank) {
      bestRank = rank;
      bestRole = role;
    }
  };
  let titleMatch = null;
  if (scopeSet.has("title")) {
    for (const field of sessionQueryFields(row)) {
      if (typeof field !== "string" || !field) continue;
      const occ = countOccurrences(field.toLowerCase(), needle);
      if (!occ) continue;
      titleOccurrences += occ;
      noteRole("title");
      titleMatch ??= metadataMatch("title", field, needle);
    }
  }
  const seenEntries = new Set();
  const seenTexts = new Set();
  const bodyMatches = [];
  let snippetCandidates = 0;
  const list = Array.isArray(segments) ? segments : [];
  for (let i = 0; i < list.length; i++) {
    const seg = list[i];
    const bucket = SEGMENT_SCOPE[seg?.blockType];
    if (!bucket || !scopeSet.has(bucket)) continue;
    const text = seg.text;
    if (typeof text !== "string" || !text) continue;
    const occ = countOccurrences(text.toLowerCase(), needle);
    if (!occ) continue;
    bodyOccurrences += occ;
    noteRole(seg.role);
    const entryKey = typeof seg.entryId === "string" && seg.entryId ? seg.entryId : `anonymous:${i}`;
    const textKey = text.replace(/\s+/g, " ").trim().toLowerCase();
    if (seenEntries.has(entryKey) || (textKey && seenTexts.has(textKey))) continue;
    seenEntries.add(entryKey);
    if (textKey) seenTexts.add(textKey);
    snippetCandidates += 1;
    if (bodyMatches.length >= maxSnippets) continue;
    const snip = buildSnippet(text, needle);
    if (!snip) continue;
    bodyMatches.push({
      entryId: typeof seg.entryId === "string" && seg.entryId ? seg.entryId : null,
      role: seg.role,
      blockType: seg.blockType,
      turnIndex: Number.isInteger(seg.turnIndex) ? seg.turnIndex : null,
      messageIndex: Number.isInteger(seg.messageIndex) ? seg.messageIndex : null,
      ...snip,
    });
  }
  // hitCount 口径：有正文命中时只数正文段（title 的 preview 就是首条用户消息，重复计数会虚高）；
  // 只有 title 命中（或 scope 仅 title）时数 title 字段匹配次数。
  const hitCount = bodyOccurrences > 0 ? bodyOccurrences : titleOccurrences;
  if (!hitCount || !bestRole) return null;
  const outMatches = bodyMatches.length ? bodyMatches.slice(0, maxSnippets) : titleMatch ? [titleMatch] : [];
  return { hitCount, bestRole, matches: outMatches, snippetOverflow: snippetCandidates > maxSnippets };
}

/** 命中行投影（字段面 = 契约 sessions-search.response.hits[]）。 */
function buildHit(row, hit) {
  return {
    sessionId: String(row.id),
    name: row.name ?? null,
    cwd: row.cwd ?? null,
    cwdExists: row.cwdExists !== false,
    updatedAt: row.updatedAt ?? null,
    live: row.live === true,
    lastStatus: row.lastStatus ?? "done",
    hitCount: hit.hitCount,
    bestRole: hit.bestRole,
    matches: hit.matches,
  };
}

/** 候选行过滤 + 排序（updatedAt 倒序、id 升序；与 mergedSessions 同序，游标续翻依赖它）。 */
function sortedEligibleRows(rows) {
  return (Array.isArray(rows) ? rows : [])
    .filter((r) => r && r.cwdExists !== false && r.empty !== true)
    .sort((a, b) => {
      const diff = rowSortMs(b) - rowSortMs(a);
      if (diff) return diff;
      const ai = String(a.id ?? "");
      const bi = String(b.id ?? "");
      if (ai === bi) return 0;
      return ai < bi ? -1 : 1;
    });
}

/** 游标续翻起点：第一条严格排在游标之后的候选下标（按 updatedAt 倒序 / id 升序）。 */
function findStartAfterCursor(sorted, cursor) {
  const idx = sorted.findIndex((row) => {
    const ms = rowSortMs(row);
    if (ms !== cursor.u) return ms < cursor.u;
    return String(row.id ?? "") > cursor.i;
  });
  return idx < 0 ? sorted.length : idx;
}

/** 命中结果排序：bestRole 优先级 → updatedAt 倒序 → sessionId 升序。 */
function sortHits(hits) {
  hits.sort((a, b) => {
    const rank = (ROLE_RANK[a.bestRole] ?? 9) - (ROLE_RANK[b.bestRole] ?? 9);
    if (rank) return rank;
    const diff = rowSortMs({ updatedAt: b.updatedAt }) - rowSortMs({ updatedAt: a.updatedAt });
    if (diff) return diff;
    if (a.sessionId === b.sessionId) return 0;
    return a.sessionId < b.sessionId ? -1 : 1;
  });
}

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

// ---------- 会话正文缓存（L2，仅内存 LRU，分账于 historyCache） ----------
/** @type {Map<string, {mtimeMs:number,size:number,v:number,segments:any[],bytes:number}>} */
const searchCache = new Map();
let searchCacheBytes = 0;
const cacheCounters = { hits: 0, misses: 0 };

function cacheRemove(file) {
  const entry = searchCache.get(file);
  if (!entry) return;
  searchCache.delete(file);
  searchCacheBytes -= entry.bytes;
}

/**
 * 读一个会话文件的可搜段（带 LRU 缓存）：键 `(file, mtimeMs, size)` + 口径版本 `schemaVersion`；
 * 读取用 `fs.promises.readFile`（不阻塞事件循环线程）。缓存条目超 64 MB / 256 条时淘汰最久未用的。
 * @param {{file:string, mtimeMs?:number, updatedAtMs?:number, updatedAt?:string, size?:number}} fileEntry
 * @returns {Promise<any[]>}
 */
async function loadSearchSegments(fileEntry) {
  const file = fileEntry.file;
  const parsedIso = Date.parse(fileEntry.updatedAt ?? "");
  const fileTime = fileEntry.mtimeMs ?? fileEntry.updatedAtMs;
  const mtimeMs = Number.isFinite(fileTime) ? fileTime : Number.isFinite(parsedIso) ? parsedIso : 0;
  const size = Number.isFinite(fileEntry.size) ? fileEntry.size : -1;
  const cached = searchCache.get(file);
  if (cached && cached.v === SESSION_SEARCH.schemaVersion && cached.mtimeMs === mtimeMs && cached.size === size) {
    // 命中刷新 LRU 位置（Map 保序：删了再插回队尾）。
    searchCache.delete(file);
    searchCache.set(file, cached);
    cacheCounters.hits += 1;
    return cached.segments;
  }
  if (cached) cacheRemove(file);
  cacheCounters.misses += 1;
  let segments = [];
  try {
    const text = await fs.promises.readFile(file, "utf8");
    segments = parseSearchSegments(text);
  } catch {
    segments = [];
  }
  const bytes = segments.reduce((n, s) => n + Buffer.byteLength(s.text ?? "", "utf8") + 96, 0);
  if (bytes <= SEARCH_CACHE_MAX_BYTES) {
    searchCache.set(file, { mtimeMs, size, v: SESSION_SEARCH.schemaVersion, segments, bytes });
    searchCacheBytes += bytes;
    while (searchCache.size > SEARCH_CACHE_MAX_ENTRIES || searchCacheBytes > SEARCH_CACHE_MAX_BYTES) {
      const oldest = searchCache.keys().next().value;
      if (oldest === undefined || oldest === file) break;
      cacheRemove(oldest);
    }
  }
  return segments;
}

/** 正文段缓存可观测计数（测试/诊断用）。 */
export function sessionSearchCacheStats() {
  return { ...cacheCounters, entries: searchCache.size, bytes: searchCacheBytes };
}

/** 清空正文段缓存与计数（测试用；生产不调用）。 */
export function resetSessionSearchCache() {
  searchCache.clear();
  searchCacheBytes = 0;
  cacheCounters.hits = 0;
  cacheCounters.misses = 0;
}

/**
 * 有界扫描 + 命中收集（异步）：按 updatedAt 倒序/id 升序遍历候选行，每请求受文件数/字节预算约束，
 * 预算允许时继续；预算/limit 打断时返回 `truncated:true` 与 `nextCursor`（指向最后一个已处理候选）。
 * `loadSegments` 可注入（纯单测用；默认走带 LRU 缓存的 `fs.promises.readFile`）。
 * @param {object} input
 * @param {any[]} input.rows `mergedSessions` 输出的候选行（本函数会再滤掉 `cwdExists:false`/`empty:true`）
 * @param {Map<string, any>|Record<string, any>} input.filesById sessionId → 扫描条目（含 `file/size/mtimeMs`）
 * @param {string} input.needle 小写搜索词
 * @param {string[]} [input.scope]
 * @param {number} [input.limit]
 * @param {{u:number,i:string}|null} [input.cursor]
 * @param {{maxFilesPerRequest?:number,maxBytesPerRequest?:number,maxFileBytes?:number,maxSnippets?:number}} [input.budget]
 * @param {(fileEntry:any)=>Promise<any[]>} [input.loadSegments]
 * @returns {Promise<{hits:any[], total:number, truncated:boolean, nextCursor:string|null, budget:{filesScanned:number,bytesRead:number,skippedLarge:number}}>}
 */
export async function searchSessions({
  rows = [],
  filesById = new Map(),
  needle,
  scope = DEFAULT_SCOPE,
  limit = SESSION_SEARCH.limit,
  cursor = null,
  budget = {},
  loadSegments = loadSearchSegments,
} = {}) {
  const cfg = {
    maxFilesPerRequest: positiveInt(budget.maxFilesPerRequest, SESSION_SEARCH.maxFilesPerRequest),
    maxBytesPerRequest: positiveInt(budget.maxBytesPerRequest, SESSION_SEARCH.maxBytesPerRequest),
    maxFileBytes: positiveInt(budget.maxFileBytes, SESSION_SEARCH.maxFileBytes),
    maxSnippets: positiveInt(budget.maxSnippets, SESSION_SEARCH.maxSnippets),
  };
  const scopeList = Array.isArray(scope) ? scope : DEFAULT_SCOPE;
  const needBody = searchNeedsBody(scopeList);
  const sorted = sortedEligibleRows(rows);
  const start = cursor ? findStartAfterCursor(sorted, cursor) : 0;
  const files = filesById instanceof Map ? filesById : new Map(Object.entries(filesById ?? {}));
  const cap = positiveInt(limit, SESSION_SEARCH.limit);
  const hits = [];
  let filesScanned = 0;
  let bytesRead = 0;
  let skippedLarge = 0;
  let truncated = false;
  let nextCursor = null;
  let lastDone = null;
  let budgetStopped = false;
  for (let i = start; i < sorted.length; i++) {
    const row = sorted[i];
    const fileEntry = files.get(row.id) ?? null;
    let segments = [];
    if (needBody && fileEntry?.file) {
      if (Number.isFinite(fileEntry.size) && fileEntry.size > cfg.maxFileBytes) {
        // 超大文件：跳过正文读盘，但在 budget.skippedLarge 诚实计数（不静默消失）。
        skippedLarge += 1;
        filesScanned += 1;
      } else {
        if (filesScanned >= cfg.maxFilesPerRequest || bytesRead >= cfg.maxBytesPerRequest) {
          budgetStopped = true;
          break;
        }
        filesScanned += 1;
        segments = await loadSegments(fileEntry);
        bytesRead += Number.isFinite(fileEntry.size) ? fileEntry.size : 0;
        await yieldToEventLoop();
      }
    }
    const hit = collectSessionHit(row, segments, needle, scopeList, cfg.maxSnippets);
    lastDone = row;
    if (hit) {
      hits.push(buildHit(row, hit));
      if (hit.snippetOverflow) truncated = true;
    }
    if (hits.length >= cap) {
      if (i + 1 < sorted.length) {
        truncated = true;
        nextCursor = encodeSearchCursor({ u: rowSortMs(row), i: String(row.id ?? "") });
      }
      break;
    }
  }
  if (budgetStopped) {
    truncated = true;
    nextCursor = lastDone ? encodeSearchCursor({ u: rowSortMs(lastDone), i: String(lastDone.id ?? "") }) : null;
  }
  sortHits(hits);
  return {
    hits,
    total: hits.length,
    truncated,
    nextCursor,
    budget: { filesScanned, bytesRead, skippedLarge },
  };
}

// ---------- 全局单飞（1 个正文搜索；同参数复用同一 Promise，不同参数 429） ----------
let activeSearch = null;

/**
 * 全局单飞包一层：`key` 相同（同一次查询）的并发调用复用同一 Promise/结果；
 * 不同 key 在飞时抛 `code=rate_limited,status=429`（由路由映射成 `429 rate_limited`）。
 * @template T
 * @param {string} key
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function runSessionSearchSingleFlight(key, fn) {
  if (activeSearch) {
    if (activeSearch.key === key) return activeSearch.promise;
    const err = new Error("another session search is already in flight");
    err.code = "rate_limited";
    err.status = 429;
    throw err;
  }
  const promise = Promise.resolve().then(fn);
  activeSearch = { key, promise };
  try {
    return await promise;
  } finally {
    if (activeSearch && activeSearch.promise === promise) activeSearch = null;
  }
}
