// 高级会话搜索（GET /v1/sessions/search）的 DOM-free 纯逻辑叶子：
// 搜索词校验 / scope 归一 / 查询串拼装 / 响应归一 / 分页合并 / 片段高亮切分 / 结果读数。
// 渲染与网络副作用在 search-advanced.js；抽屉简单搜索的安全高亮走 search-highlight.js。
// 纯叶：不碰 DOM / state，node 可直接 import 单测（test/web-search-hits.mjs）。

import { SHARED } from "./protocol.generated.js";

/** 服务端契约允许的 scope 白名单（顺序即规范序，与契约 summary 一致）。 */
export const SEARCH_SCOPES = SHARED.sessionSearch.scopes;

/** 默认 scope：标题 + 正文（thinking/tool 默认关）。 */
export const DEFAULT_SEARCH_SCOPES = Object.freeze(["title", "text"]);

/** 高级搜索输入防抖（ms；与抽屉补拉同量级，避免连续敲键打请求）。 */
export const SEARCH_ADVANCED_DEBOUNCE_MS = 300;

/** 每页命中上限（契约 shared.sessionSearch.limit；服务端上限 limitMax）。 */
export const SEARCH_ADVANCED_LIMIT = SHARED.sessionSearch.limit;

export const SEARCH_ADVANCED_LIMIT_MAX = SHARED.sessionSearch.limitMax;

/** 搜索词长度边界（契约 shared.sessionSearch；客户端先校验，不送必 400 的请求）。 */
export const SEARCH_QUERY_MIN = SHARED.sessionSearch.minQuery;
export const SEARCH_QUERY_MAX = SHARED.sessionSearch.maxQuery;
const MIN_QUERY = SEARCH_QUERY_MIN;
const MAX_QUERY = SEARCH_QUERY_MAX;
const SCOPES = new Set(SEARCH_SCOPES);

/**
 * scope 列表归一：只留白名单 token、按规范序去重；空/坏值返回空数组（调用方决定默认/拒绝）。
 * @param {unknown} raw
 * @returns {string[]}
 */
export function normalizeSearchScopes(raw) {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
  const seen = new Set();
  for (const item of list) {
    const token = String(item ?? "").trim();
    if (SCOPES.has(token)) seen.add(token);
  }
  return SEARCH_SCOPES.filter((token) => seen.has(token));
}

/**
 * scope 参数串：至少保留默认 title,text；`scopes` 给定时按其规范序输出。
 * @param {unknown} scopes
 * @returns {string}
 */
export function searchScopeParam(scopes) {
  const list = normalizeSearchScopes(scopes);
  return (list.length ? list : DEFAULT_SEARCH_SCOPES).join(",");
}

/**
 * 勾选/取消一个 scope；至少保留一个（取消最后一个返回原集合，不产生空 scope）。
 * @param {unknown} scopes 当前选中
 * @param {string} scope 目标 token
 * @param {boolean} [checked] 目标勾选态；缺省按当前态取反
 * @returns {string[]}
 */
export function toggleSearchScope(scopes, scope, checked) {
  const token = String(scope ?? "").trim();
  const current = normalizeSearchScopes(scopes);
  if (!SCOPES.has(token)) return current;
  const has = current.includes(token);
  const want = typeof checked === "boolean" ? checked : !has;
  if (want === has) return current;
  const next = want ? [...current, token] : current.filter((item) => item !== token);
  if (!next.length) return current;
  return normalizeSearchScopes(next);
}

// type=search 粘贴可能删掉换行。新索引命令在末尾，旧索引命令在开头；只匹配完整索引。
const SESSION_UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const TITLE_FIRST_INDEX = /^title: [^\r\n]+(?:\r?\n)?pi +--session +(\S{36})$/i;
const COMMAND_FIRST_INDEX = /^pi +--session +(\S{36})(?:[ \r\n]*title: *[^\r\n]*)?$/i;

/** 默认范围下输入 UUID 临时只查 ID；恢复命令明确指定 ID。换词时恢复原范围。 */
export function advancedSearchInput(raw, scopes, previousScopes = null) {
  const original = previousScopes ?? scopes;
  const text = raw.trim();
  const command = TITLE_FIRST_INDEX.exec(text) ?? COMMAND_FIRST_INDEX.exec(text);
  const id = command?.[1] ?? text;
  if (SESSION_UUID.test(id) && (command || original.join() === DEFAULT_SEARCH_SCOPES.join())) {
    return { query: id, scopes: ["id"], previousScopes: original };
  }
  return { query: raw, scopes: original, previousScopes: null };
}

/**
 * 搜索词校验（与服务端 normalizeSearchQuery 同口径：trim 后 2..200 码点，禁控制字符/换行）。
 * @param {unknown} raw
 * @returns {{ query: string, length: number, problem: ""|"empty"|"too-short"|"too-long"|"control" }}
 */
export function checkSearchQuery(raw) {
  const text = typeof raw === "string" ? raw : "";
  const query = text.trim();
  if (!query) return { query, length: 0, problem: "empty" };
  if (/[\u0000-\u001f\u007f]/.test(text)) return { query, length: Array.from(query).length, problem: "control" };
  const length = Array.from(query).length;
  if (length < MIN_QUERY) return { query, length, problem: "too-short" };
  if (length > MAX_QUERY) return { query, length, problem: "too-long" };
  return { query, length, problem: "" };
}

/**
 * limit 钳制：非正/非整数退回默认 20，超上限夹到 50（客户端不送非法 limit，避免 400 invalid_limit）。
 * @param {unknown} raw
 * @returns {number}
 */
export function clampSearchLimit(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return SEARCH_ADVANCED_LIMIT;
  return Math.min(SEARCH_ADVANCED_LIMIT_MAX, n);
}

/**
 * 组装 `GET /v1/sessions/search` 的查询串（不含 path；调用方拼 endpointPath("sessions-search")）。
 * 字段顺序固定 q → scope → limit → cursor → cwd，只带非空可选参数。
 * @param {{ q?: unknown, scopes?: unknown, limit?: unknown, cursor?: unknown, cwd?: unknown }} [params]
 * @returns {string}
 */
export function sessionsSearchQuery(params = {}) {
  const query = String(params?.q ?? "").trim();
  const parts = [`q=${encodeURIComponent(query)}`, `scope=${encodeURIComponent(searchScopeParam(params?.scopes))}`];
  const limit = clampSearchLimit(params?.limit);
  if (limit > 0) parts.push(`limit=${limit}`);
  const cursor = typeof params?.cursor === "string" && params.cursor ? params.cursor : "";
  if (cursor) parts.push(`cursor=${encodeURIComponent(cursor)}`);
  const cwd = typeof params?.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : "";
  if (cwd) parts.push(`cwd=${encodeURIComponent(cwd)}`);
  return `?${parts.join("&")}`;
}

function intOf(raw, fallback = 0) {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function normalizeMatch(match) {
  if (!match || typeof match !== "object") return null;
  const snippet = typeof match.snippet === "string" ? match.snippet : "";
  if (!snippet) return null;
  return {
    entryId: typeof match.entryId === "string" && match.entryId ? match.entryId : null,
    role: typeof match.role === "string" && match.role ? match.role : null,
    blockType: typeof match.blockType === "string" ? match.blockType : "",
    turnIndex: Number.isInteger(match.turnIndex) ? match.turnIndex : null,
    messageIndex: Number.isInteger(match.messageIndex) ? match.messageIndex : null,
    snippet,
    matchStart: intOf(match.matchStart, 0),
    matchLen: intOf(match.matchLen, 0),
  };
}

/**
 * 响应归一：坏字段降级为空/默认，不把服务端未知形状带进渲染层。
 * @param {any} data
 * @returns {{hits:any[], total:number, truncated:boolean, nextCursor:string|null, budget:{filesScanned:number,bytesRead:number,skippedLarge:number}}}
 */
export function normalizeSearchResponse(data) {
  const rawHits = Array.isArray(data?.hits) ? data.hits : [];
  const hits = [];
  for (const raw of rawHits) {
    if (!raw || typeof raw !== "object") continue;
    const sessionId = typeof raw.sessionId === "string" && raw.sessionId ? raw.sessionId : "";
    if (!sessionId) continue;
    const matches = (Array.isArray(raw.matches) ? raw.matches : []).map(normalizeMatch).filter(Boolean);
    hits.push({
      sessionId,
      name: typeof raw.name === "string" ? raw.name : null,
      cwd: typeof raw.cwd === "string" ? raw.cwd : null,
      cwdExists: raw.cwdExists !== false,
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null,
      live: raw.live === true,
      lastStatus: typeof raw.lastStatus === "string" ? raw.lastStatus : "done",
      hitCount: intOf(raw.hitCount, matches.length),
      bestRole: typeof raw.bestRole === "string" ? raw.bestRole : "",
      matches,
    });
  }
  const budget = {
    filesScanned: intOf(data?.budget?.filesScanned, 0),
    bytesRead: intOf(data?.budget?.bytesRead, 0),
    skippedLarge: intOf(data?.budget?.skippedLarge, 0),
  };
  return {
    hits,
    total: intOf(data?.total, hits.length),
    truncated: data?.truncated === true,
    nextCursor: typeof data?.nextCursor === "string" && data.nextCursor ? data.nextCursor : null,
    budget,
  };
}

function matchKey(match) {
  return [
    match?.entryId ?? "",
    match?.role ?? "",
    match?.blockType ?? "",
    match?.turnIndex ?? "",
    match?.messageIndex ?? "",
    match?.snippet ?? "",
  ].join("\u0000");
}

/**
 * 追加一页命中：按 sessionId 去重；同会话再次出现时把新片段按 match 键合并（不改原数组）。
 * @param {any[]} existing 已显示命中
 * @param {any[]} incoming 本页新命中
 * @returns {any[]}
 */
export function mergeSearchHits(existing, incoming) {
  const out = (Array.isArray(existing) ? existing : []).map((hit) => ({ ...hit, matches: [...(hit.matches ?? [])] }));
  const indexById = new Map(out.map((hit, index) => [hit.sessionId, index]));
  for (const raw of Array.isArray(incoming) ? incoming : []) {
    if (!raw || !raw.sessionId) continue;
    const currentIndex = indexById.get(raw.sessionId);
    if (currentIndex === undefined) {
      indexById.set(raw.sessionId, out.length);
      out.push({ ...raw, matches: [...(raw.matches ?? [])] });
      continue;
    }
    const current = out[currentIndex];
    const seen = new Set(current.matches.map(matchKey));
    for (const match of raw.matches ?? []) {
      const key = matchKey(match);
      if (seen.has(key)) continue;
      seen.add(key);
      current.matches.push(match);
    }
    current.hitCount = Math.max(current.hitCount ?? 0, raw.hitCount ?? 0);
  }
  return out;
}

/**
 * 命中行的跳转锚点：取第一个带非空 entryId 的片段；会话 ID 或标题命中无 entryId ⇒ null。
 * @param {any} hit
 * @returns {string|null}
 */
export function searchHitEntryId(hit) {
  if (!hit || !Array.isArray(hit.matches)) return null;
  for (const match of hit.matches) {
    if (typeof match?.entryId === "string" && match.entryId) return match.entryId;
  }
  return null;
}

/**
 * 结果读数（诚实口径：truncated 时 total 只是本次窗口下界，不当全量计数）。
 * @param {ReturnType<typeof normalizeSearchResponse>} response
 * @param {number} [loadedCount] 当前已显示会话数（加载更多后可能多于单页）
 */
export function searchResultMeta(response, loadedCount) {
  const hits = Array.isArray(response?.hits) ? response.hits : [];
  const count = Number.isFinite(loadedCount) ? loadedCount : hits.length;
  const truncated = response?.truncated === true;
  const nextCursor = typeof response?.nextCursor === "string" && response.nextCursor ? response.nextCursor : null;
  return {
    count,
    total: intOf(response?.total, count),
    truncated,
    lowerBound: truncated,
    hasMore: Boolean(nextCursor),
    skippedLarge: intOf(response?.budget?.skippedLarge, 0),
    filesScanned: intOf(response?.budget?.filesScanned, 0),
  };
}

/** 错误归类（429 / rate_limited 单独提示；其余走通用失败文案）。 */
export function searchErrorKind(err) {
  if (err && (err.status === 429 || err.code === "rate_limited")) return "rate-limited";
  return "failed";
}

/**
 * 文本按 needle 做大小写不敏感的全部命中切分（无正则，特殊字符安全）。
 * @param {unknown} text
 * @param {unknown} needle
 * @returns {Array<{text:string, hit:boolean}>}
 */
export function highlightParts(text, needle) {
  const source = typeof text === "string" ? text : String(text ?? "");
  if (!source) return [];
  const rawNeedle = typeof needle === "string" ? needle : String(needle ?? "");
  const target = rawNeedle.trim().toLowerCase();
  if (!target) return [{ text: source, hit: false }];
  const lower = source.toLowerCase();
  const out = [];
  let at = 0;
  while (at < source.length) {
    const found = lower.indexOf(target, at);
    if (found < 0) {
      out.push({ text: source.slice(at), hit: false });
      break;
    }
    if (found > at) out.push({ text: source.slice(at, found), hit: false });
    out.push({ text: source.slice(found, found + target.length), hit: true });
    at = found + target.length;
  }
  return out.length ? out : [{ text: source, hit: false }];
}

/**
 * 服务端片段按 matchStart/matchLen 切分（偏移相对 snippet 的 UTF-16 下标）；
 * 坏偏移降级为整段普通文本，不猜不越界。
 * @param {unknown} snippet
 * @param {unknown} matchStart
 * @param {unknown} matchLen
 * @returns {Array<{text:string, hit:boolean}>}
 */
export function snippetParts(snippet, matchStart, matchLen) {
  const source = typeof snippet === "string" ? snippet : "";
  if (!source) return [];
  const start = Number(matchStart);
  const len = Number(matchLen);
  if (!Number.isInteger(start) || !Number.isInteger(len) || start < 0 || len <= 0 || start >= source.length) {
    return [{ text: source, hit: false }];
  }
  const end = Math.min(source.length, start + len);
  const out = [];
  if (start > 0) out.push({ text: source.slice(0, start), hit: false });
  out.push({ text: source.slice(start, end), hit: true });
  if (end < source.length) out.push({ text: source.slice(end), hit: false });
  return out;
}
