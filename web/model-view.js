// 视图几何与本地偏好（菜单落点 / 路径标签 / 折叠态 / 会话与历史分页游标 / 历史缓存键 / 字号主题 / 朗读文本）。
// 拆自 web/model.js：都是「读得懂 localStorage 与几何、但不碰 DOM」的纯函数，自成一组；orphan 回归性由 model.js 的兼容转出保证可达。
"use strict";

/**
 * 锚定菜单的落点（F1）：菜单必须从**被点的那一个按钮**旁长出，且永不出窗口。
 * 顺序：左窄栏（图标栏）里右缘对齐会溢出左边 ⇒ 从按钮右侧长出；否则优先下方，
 * 下方放不下就上翻，仍放不下就夹在视口内（clamp）。
 * 纯函数，交给 `test/web-model.mjs` 用假矩形验算；实际测量在 app.js 的 openMenuAt()。
 * @param {{left:number,right:number,top:number,bottom:number}} anchorRect
 * @param {{width:number,height:number}} menuSize
 * @param {{width:number,height:number}} viewport
 * @param {number} [gap] 菜单与按钮之间的缝（px）
 * @returns {{left:number,top:number,placement:"right"|"below"|"above"|"clamped"}}
 */
export function menuPlacement(anchorRect, menuSize, viewport, gap = 10) {
  const EDGE = 4;
  const { right: ar, top: at, bottom: ab } = anchorRect;
  const mw = menuSize.width;
  const mh = menuSize.height;
  const vw = viewport.width;
  const vh = viewport.height;
  const clamp = (v, max) => Math.max(EDGE, Math.min(Math.round(v), Math.round(max)));
  const alignRight = ar - mw;
  // 56px 图标栏：按钮右缘对齐会把菜单推到窗口左边界外，改从按钮右侧长出来
  if (alignRight < EDGE && vw - ar >= mw + gap + EDGE) {
    return { left: ar + gap, top: clamp(at, vh - mh - EDGE), placement: "right" };
  }
  const left = clamp(alignRight, vw - mw - EDGE);
  if (ab + gap + mh <= vh - EDGE) return { left, top: ab + gap, placement: "below" };
  if (at - gap - mh >= EDGE) return { left, top: at - gap - mh, placement: "above" };
  return { left, top: clamp(ab + gap, vh - mh - EDGE), placement: "clamped" };
}

/**
 * 主机 home 的最佳猜测（对齐安卓 `guessHome`）：只认 `/home/<user>`、`/Users/<user>`、`/root`。
 * 猜不到返回 null，路径展示退化为原样 —— 网页拿不到服务端 home，只能从 cwd 里认。
 */
export function guessHome(paths) {
  const re = /^(\/home\/[^/]+|\/Users\/[^/]+|\/root)(\/|$)/;
  for (const path of paths ?? []) {
    const hit = re.exec(String(path ?? "").trim());
    if (hit) return hit[1];
  }
  return null;
}

/** 路径的 `~` 缩写（`/home/me/x` + home=/home/me → `~/x`）。 */
function shortenHome(path, home) {
  const p = String(path ?? "").trim().replace(/[/\\]+$/, "");
  const h = String(home ?? "").trim().replace(/[/\\]+$/, "");
  if (!p) return "";
  if (!h) return p;
  if (p === h) return "~";
  if (p.startsWith(`${h}/`)) return `~${p.slice(h.length)}`;
  return p;
}

/**
 * 窄屏路径标签（对齐安卓 `pathDisplayLabel`）：`~` 缩写后只留末两段（`~/…/foo/bar`）。
 * 末两段以内原样返回，保证「看得出是哪一层」。
 */
export function displayPathLabel(path, home) {
  const raw = String(path ?? "").trim();
  if (!raw) return "";
  if (raw === "/") return "/";
  const shortened = shortenHome(raw, home) || "/";
  if (shortened === "~" || shortened === "/") return shortened;
  const homeBased = shortened.startsWith("~/");
  const body = shortened.replace(/^~\//, "").replace(/^\//, "");
  const segs = body.split("/").filter(Boolean);
  if (segs.length <= 2) return shortened;
  const prefix = homeBased ? "~/" : shortened.startsWith("/") ? "/" : "";
  return `${prefix}…/${segs.slice(-2).join("/")}`;
}

/**
 * 会话组头的两段文案（对齐安卓「名称 + ~ 缩写路径」）：
 * 名称 = cwd 末段，路径 = displayPathLabel；路径与名称相同时不重复画。
 */
export function workspaceHeader(cwd, home) {
  const raw = String(cwd ?? "").trim();
  if (!raw) return { name: "(未知工作区)", path: "" };
  const trimmed = raw.replace(/[/\\]+$/, "");
  const name = trimmed.split(/[/\\]/).pop()?.trim() || raw;
  const path = displayPathLabel(raw, home);
  return { name, path: path === name ? "" : path };
}

/** 工作区分组折叠态存成 JSON 数组（按 cwd 记，含「未分类」组用的那句占位 cwd）。 */
export function parseCollapsedGroups(raw) {
  try {
    const parsed = JSON.parse(raw ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === "string") : [];
  } catch {
    // 坏数据当作没折叠过，不能因为一条 localStorage 就让抽屉渲染不出来
    return [];
  }
}

/** 翻转某个 cwd 的折叠态，返回新数组（不改入参）。 */
export function toggleCollapsedGroup(list, cwd) {
  const current = [...(list ?? [])];
  return current.includes(cwd) ? current.filter((value) => value !== cwd) : [...current, cwd];
}

/**
 * 「全部过程已收起」的会话集合：`{sessionId: 1}`（口径同 readAt：一个 JSON 对象，按会话记）。
 * 坏数据当作没收起过，不能因为一条 localStorage 就让消息区渲染不出来。
 */
export function parseProcessFolded(raw) {
  try {
    const parsed = JSON.parse(raw ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out = {};
    for (const [id, value] of Object.entries(parsed)) if (value) out[id] = 1;
    return out;
  } catch {
    return {};
  }
}

/** 写入/清除某个会话的「全部过程已收起」，返回新对象（不改入参）。 */
export function setProcessFolded(map, sessionId, folded) {
  const next = { ...(map ?? {}) };
  const id = String(sessionId ?? "");
  if (!id) return next;
  if (folded) next[id] = 1;
  else delete next[id];
  return next;
}

/** 顶栏 ⋯ 那一条「一下收起/展开所有过程」的文案（按当前是否全折叠取反）。 */
export function processFoldLabel(folded) {
  return folded ? "展开全部过程" : "收起全部过程";
}

/**
 * 「过程」组（思考块 / 工具卡）该不该自动展开。
 * - `foldedAll`：用户点了「收起全部过程」⇒ 一律关，**连流式新块也不重开**（R4 的核心诉求）
 * - `touched`：用户手动开关过这一组 ⇒ 不再自动覆盖（返回 null = 保持现状）
 * - `auto`：默认口径（思考块看 `item.streaming`、工具卡看 `state === "running"`）
 * @returns {boolean|null} true/false = 强制开/关；null = 保持原样
 */
export function foldOpenFor({ foldedAll = false, touched = false, auto = false } = {}) {
  if (foldedAll) return false;
  if (touched) return null;
  return Boolean(auto);
}

/**
 * 「过程」组的自动开合判据（process-group-fold-r1 P0）：一轮 = 多条 assistant message，
 * 只在「本轮有 item 在流式」上算会让组在每个 message 边界折一次、下一条开流又展开。
 * 口径对齐安卓：会话级 `sessionStreaming` 在**末轮**（本轮最后一条 user 对应的 turn）
 * 期间始终为真 ⇒ 段间（工具执行 / 下一条 message 到来前）保持展开，只在轮收口
 * （settled / 终止，`sessionStreaming=false` 且无 item 流式）折一次；非末轮的旧组
 * 永不被会话级 busy 顶开。
 * @param {{hasStreamingItem?:boolean, isTailTurn?:boolean, sessionStreaming?:boolean}} [opts]
 * @returns {boolean}
 */
export function turnGroupAuto(input) {
  const { hasStreamingItem = false, isTailTurn = false, sessionStreaming = false } = input ?? {};
  return Boolean(hasStreamingItem) || (Boolean(isTailTurn) && Boolean(sessionStreaming));
}

/** 折叠态分组头右侧的会话数（展开态不显示：列表本身就是答案）。 */
export function groupCollapsedText(count) {
  return `${Number(count) || 0} 个会话`;
}

/**
 * 首屏会话行数：手机慢网下 `/v1/sessions?limit=200` 单响应 90 KB（R1-DIAGNOSIS M6），
 * 首屏只要够填满抽屉的一屏即可，更多由「加载更早」（默认 200）继续翻。
 */
export const FIRST_PAGE_LIMIT = 40;

/**
 * 会话列表分页（服务端契约 `{sessions,total,truncated}`，见 README `/v1/sessions`）。
 * 这里只放纯逻辑，`app.js` 负责请求与渲染：
 *   - 游标取「已载入列表最后一行」的 `updatedAt`（服务端语义：严格小于）；
 *   - 合并按 id 去重，保留先到的行（同 id 不重复渲染）；
 *   - `hasOlderSessions` 用 total 判断是否还有更早的（不靠返回值长度猜）。
 */
export function lastSessionCursor(sessions) {
  const last = Array.isArray(sessions) && sessions.length ? sessions[sessions.length - 1] : null;
  if (!last?.updatedAt) return null;
  return Number.isFinite(Date.parse(last.updatedAt)) ? last.updatedAt : null;
}

/**
 * 「加载更早」的请求路径；没有游标时退化为第一页。
 * `opts.hideEmpty` 追加 `hide_empty=1`：网页抽屉不列「没真的聊过」的空会话
 * （服务端同一开关，`total`/`truncated` 都不含这些行，翻页计数才与看到的一致）。
 * `opts.cwd` 追加 `cwd=`（dispatch-r11 W2 组内分页）：服务端按 POSIX 归一化后精确相等过滤，
 * `total`/`truncated` 变成该工作区口径；空/纯空白 cwd 等价不带（不拼参数）。
 * @param {string|null} before `updatedAt` 游标
 * @param {number} [limit]
 * @param {{hideEmpty?:boolean, cwd?:string}} [opts]
 */
export function olderSessionsQuery(before, limit = 200, { hideEmpty = false, cwd = "" } = {}) {
  const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 200;
  const hide = hideEmpty ? "&hide_empty=1" : "";
  const cwdValue = typeof cwd === "string" ? cwd.trim() : "";
  const cwdPart = cwdValue ? `&cwd=${encodeURIComponent(cwdValue)}` : "";
  if (!before) return `/v1/sessions?limit=${cap}${hide}${cwdPart}`;
  return `/v1/sessions?limit=${cap}&before=${encodeURIComponent(before)}${hide}${cwdPart}`;
}

/**
 * 分页/刷新合并：按 id 去重。
 * - 默认（翻页追加）：先到的行保留，旧页在前、新页在后；
 * - `preferIncoming`（dispatch-r11 W2 非翻页刷新）：upsert —— 新页行取新值并排在前面
 *   （新会话在最前、同 id 覆盖旧值），已载入的更早窗口里不在新页的行原样保留在尾部，
 *   所以长度不缩水、刷新不会把用户翻出来的几百行打回首屏 40 行。
 * @param {Array<any>} existing
 * @param {Array<any>} incoming
 * @param {{preferIncoming?:boolean}} [opts]
 */
export function mergeSessionPages(existing, incoming, { preferIncoming = false } = {}) {
  const old = Array.isArray(existing) ? existing : [];
  const inc = Array.isArray(incoming) ? incoming : [];
  if (preferIncoming) {
    const seen = new Set();
    const out = [];
    for (const row of [...inc, ...old]) {
      if (!row || !row.id || seen.has(row.id)) continue;
      seen.add(row.id);
      out.push(row);
    }
    return out;
  }
  const seen = new Set();
  const out = [];
  for (const row of [...old, ...inc]) {
    if (!row || !row.id || seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
  }
  return out;
}

/**
 * 是否还有更早的会话没载入。
 * `truncated`（dispatch-r11 D4，`/v1/sessions.truncated` / `state.sessionTruncated`）为真时
 * 即使 `total` 缺失或不可信也算「还有更早」；否则退回 `total > loaded`。
 */
export function hasOlderSessions(total, loaded, truncated = false) {
  if (truncated) return true;
  return Number.isFinite(Number(total)) && Number(total) > (Number(loaded) || 0);
}

/**
 * 组内会话分页三态（dispatch-r11 W2）：`state.groupPages` 里按归一化 cwd 存
 * `{cursor, total, truncated, loading}`。纯函数只读：缺省/坏值一律退回安全默认（不崩）。
 * @param {Record<string, any>} pages
 * @param {string} cwd 归一化工作区路径
 * @returns {{cursor:string|null,total:number|null,truncated:boolean,loading:boolean}}
 */
export function groupPageOf(pages, cwd) {
  const raw = pages && typeof pages === "object" && typeof cwd === "string" && cwd ? pages[cwd] : null;
  const totalRaw = raw?.total;
  const total =
    totalRaw === null || totalRaw === undefined || !Number.isFinite(Number(totalRaw)) ? null : Number(totalRaw);
  return {
    cursor: typeof raw?.cursor === "string" && raw.cursor ? raw.cursor : null,
    total,
    truncated: raw?.truncated === true,
    loading: raw?.loading === true,
  };
}

/** 写某一组的分页三态（不可变：返回新对象，不改入参；空 cwd 原样返回）。 */
export function setGroupPage(pages, cwd, patch = {}) {
  const base = pages && typeof pages === "object" ? pages : {};
  if (typeof cwd !== "string" || !cwd) return base;
  return { ...base, [cwd]: { ...groupPageOf(base, cwd), ...patch } };
}

/**
 * 组尾「加载更早会话」是否该出现（三态表的唯一判据，dispatch-r11 W2）。
 * - 未分类组（cwd 为空）不能用服务端 `?cwd=` 过滤 ⇒ 永远 false（保留纯客户端预览展开）；
 * - 正在加载 ⇒ 显示（按钮变「加载中…」）；
 * - 服务端口径：优先该组 `page.total`（cwd 分页响应），其次 `/v1/workspaces` 的 `group.sessions`，
 *   都没有时回落全局 `globalHasOlder`（= `hasOlderSessions(sessionTotal, loaded, sessionTruncated)`，
 *   D4 读 `sessionTruncated`）；
 * - `truncated` / `total > loaded` 任一成立即有更早一页。
 * @param {{cwd?:string, sessions?:number|null, rows?:any[]}} group
 * @param {{total?:number|null, truncated?:boolean, loading?:boolean}} [page]
 * @param {{globalHasOlder?:boolean}} [opts]
 */
export function groupHasOlderSessions(group, page = {}, { globalHasOlder = false } = {}) {
  if (!group?.cwd) return false;
  const state = page ?? {};
  if (state.loading === true) return true;
  const loaded = Array.isArray(group.rows) ? group.rows.length : 0;
  let total;
  if (state.total !== null && state.total !== undefined && Number.isFinite(Number(state.total))) {
    total = Number(state.total);
  } else if (group.sessions !== null && group.sessions !== undefined && Number.isFinite(Number(group.sessions))) {
    total = Number(group.sessions);
  } else {
    total = globalHasOlder ? loaded + 1 : loaded;
  }
  return hasOlderSessions(total, loaded, state.truncated === true);
}

/**
 * 组尾「加载更早会话」按钮文案：服务端该组计数未知（`page.total == null && group.sessions == null`）
 * 时不显示 `（x/y）`（避免把本地已载入数当总数的假计数），只显示 `加载更早会话`；
 * 有计数时保持 `加载更早会话（x/y）`。
 * @param {number} loaded 本组当前已载入行数
 * @param {number|null|undefined} total 服务端该组计数；null/坏值 = 未知
 * @returns {string}
 */
export function groupOlderLabel(loaded, total) {
  const n = Number(loaded);
  const loadedCount = Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
  if (total === null || total === undefined) return "加载更早会话";
  const t = Number(total);
  if (!Number.isFinite(t)) return "加载更早会话";
  return `加载更早会话（${loadedCount}/${Math.trunc(t)}）`;
}

/**
 * 「加载更早」提示行（`#load-older-row`）的显隐判据（dispatch-r9 R1；用户 2026-12-14：
 * 「底部的『加载更早』横幅提供关闭按钮」）。
 *
 * 旧形状只有按钮自己 `hidden = !(还有更早)`：被截断的列表永远占着抽屉底部一行，关不掉。
 * 现在的口径是四态合成，兑现在一个纯函数里（`drawer.js#renderDrawer` 只喂状态、只写 DOM）：
 * - `searching`：搜索态不显示（命中的是子集，提示「还有更早」会误导）；
 * - `dismissed`：用户点 × 关闭了本次页面的提示 ⇒ **所有**后续状态都不复活，包括 `loading`；
 * - `hasMore` / `loading`：还有更早一页，或正在拉这一页（按钮文案变「加载中…」）。
 *
 * `dismissed` 是页面级内存态，不是持久偏好：仅剩重置时机由调用方负责（手动刷新 `#btn-refresh` /
 * 重新载入会话列表 / 搜索词变化），三处都是「用户重新表达了要看列表」。
 *
 * @param {{hasMore?:boolean, loading?:boolean, dismissed?:boolean, searching?:boolean}} [input]
 * @returns {boolean} 是否显示整行
 */
export function olderBannerVisible(input = {}) {
  const { hasMore = false, loading = false, dismissed = false, searching = false } = input ?? {};
  if (searching) return false;
  if (dismissed) return false;
  return Boolean(hasMore) || Boolean(loading);
}

/**
 * 「↑ 最早」的显隐判据（WJ，用户 2026-12-13：「点一次就消失，必须切换会话才回来」）。
 *
 * 旧判据只看 `total > loaded`：一旦全量拉到手里，「↑ 最早」就被永久隐藏 —— 可此时用户滚到正文
 * 深处，仍然需要一键回开头，于是按钮只能靠重开会话才回来。现在的口径把滚动位置也算进去：
 *   - 还有更早未载入（`total > loaded`）⇒ 显示（不管贴不贴顶）；
 *   - 全量已在手 ⇒ `scrollTop > tolerancePx`（还滚在正文里）**仍显示**，只有贴顶才隐藏；
 *   - 无会话 / 零条 ⇒ 隐藏（列表空着时没有「最早」可回）。
 * 纯函数：调用方（`timeline.js#refreshJumpRow`）只喂状态、只写 DOM。
 *
 * @param {{sessionId?:string|null, loaded?:number, total?:number, scrollTop?:number}} [input]
 * @param {number} [tolerancePx] 贴顶判定阈值（与滚动容器的布局 px 同单位）
 * @returns {boolean} 是否显示
 */
export function jumpOldestVisibility(input = {}, tolerancePx = 24) {
  const { sessionId, loaded, total, scrollTop } = input ?? {};
  if (!sessionId) return false;
  const totalN = Number(total);
  if (!Number.isFinite(totalN) || totalN <= 0) return false;
  const loadedN = Number(loaded);
  const inHand = Number.isFinite(loadedN) ? Math.max(0, loadedN) : 0;
  if (totalN > inHand) return true; // 还有更早没载入
  const top = Number(scrollTop);
  if (!Number.isFinite(top)) return false;
  const tol = Number.isFinite(Number(tolerancePx)) ? Number(tolerancePx) : 0;
  return top > tol;
}

/**
 * 当前会话**最后一轮**的渲染项：最后一个 `user` 项起到末尾（没有 user 时整段算最后一轮；
 * 空会话 = 空数组）。「收起本轮」只动这一轮（上一轮不能被误折叠）。
 * @param {Array<any>} items
 */
export function lastTurnItems(items) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return [];
  let start = 0;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.role === "user") {
      start = i;
      break;
    }
  }
  return list.slice(start);
}

/**
 * 「收起本轮」的可见性（client-intent-r1 §3.1；mobile-ux-r1 F2 侧边落点）：
 * 当前会话**最后一轮**只要存在至少一个展开态过程组（流式自动展开也算）就显示 pill，
 * 全部折叠 / 没有过程组 / 空会话则隐藏。不看流式状态、不写 prefs、不跨会话记忆。
 * @param {Array<{open?:boolean}>} [groups] 最后一轮的过程组（`<details>` 元素或等价对象）
 * @returns {boolean}
 */
export function collapseRunVisibility(groups) {
  return (Array.isArray(groups) ? groups : []).some((group) => Boolean(group?.open));
}

// ---------- 会话历史分页 / 本地缓存（X5，对齐安卓 HistoryPaging.kt） ----------

/** 一条原始历史消息的 `entryId`；缺失/空串算没有（老会话的 live 消息可能没 id）。 */
export function rawEntryId(msg) {
  const id = msg?.entryId;
  return typeof id === "string" && id ? id : null;
}

/** 已载入历史里最旧一条的 entryId = 下一次 `before` 游标；没有 id 时返回 null。 */
export function oldestEntryId(messages) {
  if (!Array.isArray(messages) || !messages.length) return null;
  return rawEntryId(messages[0]);
}

/**
 * 打开会话时把「首屏最新一页」并到本地缓存上（对齐安卓 `mergeNewestPage`）：
 * - 新页第一条能在缓存里找到（下标 k）⇒ `缓存[0,k) + 新页`，更早的缓存前缀保留；
 * - 找不到（会话被压缩/分叉，或缓存已是另一段历史）⇒ 换成新页，诚实丢掉过期前缀。
 * 不带 id 的消息一律保守处理：找不到就换成新页。
 */
export function mergeNewestPage(cached, fresh) {
  const old = Array.isArray(cached) ? cached : [];
  const next = Array.isArray(fresh) ? fresh : [];
  if (!old.length) return next;
  if (!next.length) return old;
  const head = rawEntryId(next[0]);
  if (!head) return next;
  const k = old.findIndex((m) => rawEntryId(m) === head);
  if (k < 0) return next;
  return [...old.slice(0, k), ...next];
}

/**
 * 更早一页拼到现有历史前面：按 entryId 去重（已有条目为准，避免同一页被点两次时重复插入）。
 * 缺 id 的条目无法去重，保留在页内（服务端分页已按轮对齐，重复概率低）。
 */
export function mergeOlderPage(older, existing) {
  const seen = new Set();
  for (const m of existing ?? []) {
    const id = rawEntryId(m);
    if (id) seen.add(id);
  }
  const out = [];
  for (const m of older ?? []) {
    const id = rawEntryId(m);
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    out.push(m);
  }
  return [...out, ...(Array.isArray(existing) ? existing : [])];
}

/** 历史请求路径；`limit<=0` = 全量（老服务端向后兼容），`before` 为空 = 最新一页。 */
export function historyPageQuery(sessionId, before, limit = 60) {
  const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;
  const base = `/v1/sessions/${encodeURIComponent(sessionId ?? "")}/history`;
  const query = cap ? `?limit=${cap}` : "";
  if (!before) return base + query;
  return `${base}${query ? `${query}&` : "?"}before=${encodeURIComponent(before)}`;
}

/** 历史缓存在 localStorage 里的键（按会话隔离；设置页按前缀统一清理）。 */
export const HISTORY_CACHE_PREFIX = "pihub.history.";
export function historyCacheKey(sessionId) {
  return `${HISTORY_CACHE_PREFIX}${sessionId ?? ""}`;
}

/** 缓存是否过期（按最后写入时刻；`ttlMs <= 0` = 不自动清理）。 */
export function historyCacheExpired(at, now, ttlMs) {
  if (!(ttlMs > 0)) return false;
  const ts = Number(at);
  if (!Number.isFinite(ts) || ts <= 0) return true;
  return now - ts > ttlMs;
}

// ---------- 设置面（X4） ----------

/** 字号档位（对齐安卓 Api.kt fontScale：small/normal/large/xlarge/xxlarge）。 */
export const FONT_SCALE_CHOICES = [
  ["small", "小"],
  ["normal", "标准"],
  ["large", "大"],
  ["xlarge", "特大"],
  ["xxlarge", "特大+"],
];

/** 网页的缩放只作用于阅读区（`.messages`），不缩放固定层/侧栏。 */
const FONT_SCALE_ZOOM = { small: 0.9, normal: 1, large: 1.12, xlarge: 1.25, xxlarge: 1.4 };
export function normalizeFontScale(mode) {
  return Object.prototype.hasOwnProperty.call(FONT_SCALE_ZOOM, mode) ? mode : "normal";
}
export function fontScaleZoom(mode) {
  return FONT_SCALE_ZOOM[normalizeFontScale(mode)];
}

/** 主题：auto（跟随系统）/ light / dark；未知值退回 auto。 */
export const THEME_CHOICES = [
  ["auto", "跟随系统"],
  ["light", "浅色"],
  ["dark", "深色"],
];
export function normalizeTheme(mode) {
  return mode === "light" || mode === "dark" ? mode : "auto";
}

/**
 * 服务端地址重配：接受 `host:port` / `http(s)://host[:port][/path]`，返回同源根地址；
 * 非法（非 http(s)、空、带凭证）返回 null。网页本身由服务端托管，换地址 = 跳到新源重新登录。
 */
export function normalizeOrigin(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const withScheme = /^[a-z]+:\/\//i.test(raw) ? raw : `http://${raw}`;
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (!url.hostname) return null;
  return `${url.protocol}//${url.host}`;
}

/**
 * 朗读用的纯文本：去掉代码围栏/行内代码反引号、标题井号、强调符号与链接语法，保留可读正文。
 * 与安卓 `Tts.kt` 同口径（保留代码内容，只去标记），避免语音把 `**` `[]()` 念出来。
 */
export function speechText(markdown) {
  return String(markdown ?? "")
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(\*|_)(.*?)\1/g, "$2")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .trim();
}

// ---------- 抽屉搜索框「一键清空」按钮（search-clear-r1）----------

/**
 * 搜索框「一键清空」按钮是否可见：搜索词非空（`String(value) !== ""`）即显示，空/纯空白按「非空」显示；
 * `""` / null / undefined 隐藏。与安卓 `Ui.kt` 的 `searchQuery.isNotEmpty()` 同口径（PLAN search-clear-r1 §1）。
 * @param {any} value 搜索框当前值
 * @returns {boolean}
 */
export function searchClearVisible(value) {
  return String(value ?? "") !== "";
}

// ---------- 每轮末尾「回滚 / 撤回本轮」（2026-12-13 用户：「撤回本轮的逻辑需要优化，现在会跳太多」）----------

/**
 * 每轮末尾那颗键的文案：只有**最后一轮**且本轮**没有正文**（被中断的空回答 / 只跑了工具）才叫「撤回本轮」；
 * 其余一律「回滚」——旧实现按「有没有正文」命名，于是历史每个空回答轮都写成「撤回本轮」，
 * 用户看到好几颗同名按钮，点错了就一下子回滚好几轮（用户报的「跳太多」）。
 * @param {{isLast?: boolean, hasText?: boolean}} input
 * @returns {string}
 */
export function turnActionRewindLabel({ isLast = false, hasText = false } = {}) {
  return isLast && !hasText ? "撤回本轮" : "回滚";
}

/**
 * 回滚到某条 user 提问之前要丢多少条：被丢弃的条数 + 是否**最后一轮**（最后一轮不需确认，回退量看得见）。
 * `userItem` 不在 `items` 里（已被替换/属于别的会话）⇒ `{ok:false}`，调用方不弹确认也不动手。
 * @param {any[]} items
 * @param {any} userItem
 * @returns {{ok: boolean, cut: number, isLast: boolean}}
 */
export function rewindTurnInfo(items, userItem) {
  const list = Array.isArray(items) ? items : [];
  const index = list.indexOf(userItem);
  if (index < 0) return { ok: false, cut: 0, isLast: false };
  let lastUserIndex = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.role === "user") {
      lastUserIndex = i;
      break;
    }
  }
  return { ok: true, cut: list.length - 1 - index, isLast: index === lastUserIndex };
}
