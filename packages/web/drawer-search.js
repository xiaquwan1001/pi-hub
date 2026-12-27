// 抽屉搜索的纯判据（dispatch-r2 lane W1；从 drawer.js 拆出，理由：drawer.js 撞 800 行模块门）。
// 叶子模块：不碰 DOM / state，node 可直接 import 单测（test/web-search-backfill.mjs）。
// 口径：连续两页对本次 query 零新增命中即停；「最多 5 页 / 400 条」任一先到即停；停了就不再自动补。

import { lastSessionCursor } from "./model.js";
import { t } from "./i18n.js";
import { SHARED } from "./protocol.generated.js";

// ---------- 抽屉搜索：命中判据 + 有界补拉（dispatch-r2 lane W1） ----------
//
// 2026-12-13 用户报「搜 netease 没有匹配的会话」：v0.38.2 只让**工作区汇总**参与匹配
// （`workspaces.js#workspaceHitGroups`），会话行仍然只过滤首屏 `FIRST_PAGE_LIMIT=40` 条 ——
// netease 那三个工作区的会话排在 rank 71 开外，于是「命中了工作区组头、一条会话行都没有」。
// 这里把补拉的**判据**做成纯函数（node 可直接 import 单测，见 `test/web-search-backfill.mjs`），副作用（请求 / 合并 / 重画 / debounce）留在 `sessions.js#scheduleSearchBackfill`。
// 口径：连续两页对本次 query 零新增命中即停；「最多 5 页 / 400 条」任一先到即停；停了就不再自动补。

/** 输入停顿多久才开补拉（≥250 ms：连续敲键期间不许起请求，否则一个词打十次就十次翻页）。 */
export const SEARCH_BACKFILL_DEBOUNCE_MS = SHARED.search.backfill.debounceMs;

/** 每页会话行数：100 条/页 ⇒ 页上限 5（500 行）比「400 条」晚到，两个上限各自可达、互不遮蔽。 */
export const SEARCH_BACKFILL_PAGE_SIZE = SHARED.search.backfill.pageSize;

/** 一次搜索最多补几页。 */
export const SEARCH_BACKFILL_MAX_PAGES = SHARED.search.backfill.maxPages;

/** 一次搜索最多补拉多少会话行（含未命中的，它们也要并进列表才能保住 `before` 游标的连续性）。 */
export const SEARCH_BACKFILL_MAX_ROWS = SHARED.search.backfill.maxRows;

/** 连续几页零新增命中就停（2 = 只容忍一页「擦肩而过」）。 */
export const SEARCH_BACKFILL_ZERO_STREAK_STOP = SHARED.search.backfill.zeroStreak;

const ATTACHMENT_PATH_PREFIX = t("attachment.tag");
const ATTACHMENT_THUMB_PREFIX = "📎";

/**
 * 搜索用的摘要文本：剥掉尾部 hub 附件尾注行（`[附件] <path>` / `📎 <name>` 及其前空行）。
 * 与三天端同口径（server `attachments.mjs#stripAttachmentTail` / android `SessionOrder.kt#searchablePreview`）：
 * 尾注路径落在 `UPLOAD_DIR`（如 `~/.cache/pi-hub/uploads/...`），是 hub 元数据不是用户聊过的内容；
 * 不剥的话搜 `pi-hub` 会把毫不相干的会话（只是带了附件）全匹配出来。展示用 `preview` 不动。
 * @param {unknown} preview
 * @returns {string}
 */
export function searchablePreview(preview) {
  if (typeof preview !== "string" || !preview) return "";
  const lines = preview.split("\n");
  let end = lines.length;
  let stripped = false;
  while (end > 0) {
    const line = lines[end - 1].trim();
    const isAttachment =
      line === ATTACHMENT_PATH_PREFIX ||
      line.startsWith(`${ATTACHMENT_PATH_PREFIX} `) ||
      line === ATTACHMENT_THUMB_PREFIX ||
      line.startsWith(`${ATTACHMENT_THUMB_PREFIX} `);
    if (isAttachment) {
      end -= 1;
      stripped = true;
      continue;
    }
    if (stripped && line === "") {
      end -= 1;
      continue;
    }
    break;
  }
  return lines.slice(0, end).join("\n");
}

/**
 * 工作区名称（cwd 末段，与 drawer.js 组头 `workspaceHeader` 的 name 同口径；根目录返回 `/`）。
 * @param {unknown} cwd
 * @returns {string}
 */
export function workspaceNameOf(cwd) {
  const raw = String(cwd ?? "").trim();
  if (!raw) return "";
  if (raw === "/") return "/";
  const trimmed = raw.replace(/[/\\]+$/, "");
  if (!trimmed) return "/";
  return trimmed.split(/[/\\]/).pop() || "";
}

/**
 * 一行的搜索命中判据（**唯一**一份；简单入口 scope = 会话标题 + 工作区名称）：
 * 只匹配 `row.name` 与 cwd 末段（工作区名称），**不搜正文/preview**（正文搜索走高级搜索面板 /v1/sessions/search）。
 * `renderDrawer` 的过滤与补拉页的「新增命中」计数都走它，否则两边口径一漂，
 * 就会出现「补拉说命中了、列表却不显示」（或反过来无限补拉）。
 * `cwdExists === false`（已移动/已删除的旧工作区会话）不当作搜索命中；旧服务端缺字段 = 仍按原口径。
 * @param {any} row `/v1/sessions` 行
 * @param {string} needle 搜索词（首尾空白忽略）
 */
export function searchRowMatches(row, needle) {
  const n = String(needle ?? "").trim().toLowerCase();
  if (!n) return false;
  if (row?.cwdExists === false) return false;
  return [row?.name, workspaceNameOf(row?.cwd)].filter(Boolean).some((v) => String(v).toLowerCase().includes(n));
}

/**
 * 一次搜索的补拉进度（不可变：每一步都返回新对象，旧对象可安全留作读数/断言）。
 * `cursor` 是自己走的一条游标链，**不从** `state.sessions` 每步反推：补拉中途刷新列表会把
 * `state.sessions` 打回首屏 40 条，反推的话游标会倒退、同一页被打两遍。
 * 起链时给的是「已载入窗口最后一行的 updatedAt」：换一个更长的搜索词不该从 rank 1 重扫一遍
 * （那两页全是已载入的行 ⇒ 新增命中恒 0 ⇒ 于是永远停在窗口边上，更深的命中永远看不到）。
 * @param {string} query 本次搜索词
 * @param {string|null} [cursor] 起链游标（`null` = 从最新一页开始）
 */
export function initialSearchBackfill(query, cursor = null) {
  return { query: String(query ?? ""), pages: 0, rows: 0, hits: 0, zeroStreak: 0, cursor: cursor ?? null, stopped: false, reason: "" };
}

/**
 * 该不该再补一页（纯函数）。停止原因按**优先级**返回，便于读数对齐：
 * 空搜索词 → 已停（不再自动补）→ 连续零新增 → 页上限 → 条数上限 → 继续。
 * @param {ReturnType<typeof initialSearchBackfill>} progress
 * @returns {{proceed:boolean, reason:"backfill"|"empty-query"|"no-new-hits"|"page-cap"|"row-cap"|"exhausted"|"error"}}
 */
export function nextSearchBackfill(progress) {
  const p = progress ?? initialSearchBackfill("");
  if (!String(p.query ?? "").trim()) return { proceed: false, reason: "empty-query" };
  if (p.stopped) return { proceed: false, reason: p.reason || "no-new-hits" };
  if (p.zeroStreak >= SEARCH_BACKFILL_ZERO_STREAK_STOP) return { proceed: false, reason: "no-new-hits" };
  if (p.pages >= SEARCH_BACKFILL_MAX_PAGES) return { proceed: false, reason: "page-cap" };
  if (p.rows >= SEARCH_BACKFILL_MAX_ROWS) return { proceed: false, reason: "row-cap" };
  return { proceed: true, reason: "backfill" };
}

/**
 * 记录一页结果，给出新进度与「本页对本次 query 的新增命中数」。
 * `added` 只数**尚未载入**（`knownIds` 里没有）的命中行：服务端分页重叠、或 3 s 扫描缓存
 * 漂移都可能让同一行出现两遍，按 id 去重才不会把「重复」当成「有新命中」而不停。
 * 空页 ⇒ 服务端没有更早的会话了（`exhausted`），不能再发下一发同样的请求。
 * @param {ReturnType<typeof initialSearchBackfill>} progress
 * @param {Array<any>} pageRows 本页 `/v1/sessions.sessions`
 * @param {Iterable<string>} knownIds 本页之前已载入的会话 id
 * @returns {{progress:ReturnType<typeof initialSearchBackfill>, hits:number, added:number}}
 */
export function recordSearchBackfillPage(progress, pageRows, knownIds = []) {
  const p = progress ?? initialSearchBackfill("");
  const rows = Array.isArray(pageRows) ? pageRows : [];
  const known = new Set(knownIds ?? []);
  let hits = 0;
  let added = 0;
  for (const row of rows) {
    if (!searchRowMatches(row, p.query)) continue;
    hits += 1;
    if (row?.id && !known.has(row.id)) added += 1;
  }
  const next = {
    ...p,
    pages: p.pages + 1,
    rows: p.rows + rows.length,
    hits: p.hits + hits,
    zeroStreak: added > 0 ? 0 : p.zeroStreak + 1,
    cursor: lastSessionCursor(rows) ?? p.cursor,
  };
  if (!rows.length) return { progress: { ...next, stopped: true, reason: "exhausted" }, hits, added };
  const verdict = nextSearchBackfill(next);
  return { progress: verdict.proceed ? next : { ...next, stopped: true, reason: verdict.reason }, hits, added };
}
