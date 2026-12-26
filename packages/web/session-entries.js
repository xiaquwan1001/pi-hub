// 「压缩前历史」只读视图的纯逻辑（dispatch-r14 W-PIN；对齐安卓 `Entries.kt` / `Api.kt#entryTextPreview`）。
// `/history` 只给当前分支的可见消息；被压缩掉的、被 merge/放弃掉的条目只有
// `GET /v1/sessions/:id/entries?since=&limit=`（契约 session-entries）看得到。
// 这里不发起网络请求、不碰 DOM：网络在 `entries-view.js`，纯口径可在 node 直接单测。

import { t } from "./i18n.js";

/** `limit` 缺省值 = 不传 limit（服务端 `limit>0` 才取尾部 N 条，否则全量）。 */
export const ENTRIES_LIMIT_NONE = 0;

/** 游标失效（409 stale_cursor）归零重拉的次数上限：**一次**（不循环、不轮询）。 */
export const STALE_CURSOR_MAX_RELOADS = 1;

/** 预览单行上限（字）：超出截断加 `…`，只读列表一行放得下（同安卓 `ENTRY_PREVIEW_MAX`）。 */
export const ENTRY_PREVIEW_MAX = 60;

/** 条目类型 → 键表键（服务端条目的 `type`；不认识的照原样显示，不猜）。 */
const ENTRY_TYPE_KEYS = Object.freeze({
  message: "sessionEntries.typeMessage",
  compaction: "sessionEntries.typeCompaction",
  branch_summary: "sessionEntries.typeBranchSummary",
  model_change: "sessionEntries.typeModelChange",
  thinking_level_change: "sessionEntries.typeThinkingLevelChange",
  session_info: "sessionEntries.typeSessionInfo",
  label: "sessionEntries.typeLabel",
  entry: "sessionEntries.typeEntry",
  "": "sessionEntries.typeEntry",
});

/** 条目类型标签：认识的按当前 locale 取键表、不认识的照原样（空 → 「条目」）。 */
export function entryTypeLabel(type) {
  const key = typeof type === "string" ? type : "";
  return Object.prototype.hasOwnProperty.call(ENTRY_TYPE_KEYS, key) ? t(ENTRY_TYPE_KEYS[key]) : key || t("sessionEntries.typeEntry");
}

/** 条目角色（message.role；非消息条目为空串）。只读列表用它区分 user / assistant / toolResult 等。 */
export function entryRoleOf(obj) {
  const role = obj?.message?.role;
  return typeof role === "string" ? role : "";
}

/**
 * 一条目的单行摘要（同安卓 `entryTextPreview`）：`message.content` 的文本块
 * （字符串或 `[{type:"text",text}]`）首行；压缩摘要 / 被放弃分支摘要取 `summary` 字段；
 * 都没有 ⇒ 空串（列表只显示类型标签，不编内容）。
 */
export function entryTextPreview(obj) {
  const content = obj?.message && typeof obj.message === "object" ? obj.message.content : undefined;
  let text = "";
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    text = content
      .filter((block) => block && typeof block === "object" && block.type === "text")
      .map((block) => String(block.text ?? ""))
      .join(" ");
  } else text = typeof obj?.summary === "string" ? obj.summary : "";
  const line =
    String(text)
      .split(/\r?\n/)
      .map((part) => part.trim())
      .find((part) => part.length > 0) ?? "";
  return line.length > ENTRY_PREVIEW_MAX ? `${line.slice(0, ENTRY_PREVIEW_MAX)}…` : line;
}

/**
 * `get_entries` 的一条 → 只读视图条目。没有 `id` 的记录**跳过**（游标要靠它）。
 * @returns {{id:string,type:string,role:string,preview:string,raw:string}|null}
 */
export function sessionEntryOf(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const id = typeof obj.id === "string" ? obj.id : obj.id == null ? "" : String(obj.id);
  if (id.trim() === "") return null;
  const type = typeof obj.type === "string" && obj.type.trim() ? obj.type : "entry";
  return { id, type, role: entryRoleOf(obj), preview: entryTextPreview(obj), raw: JSON.stringify(obj) };
}

/** 一页 `entries` 响应 → `{entries, leafId, nextSince}`（坏形状归一成空集/空串）。 */
export function normalizeEntriesPage(payload) {
  const rows = Array.isArray(payload?.entries) ? payload.entries : [];
  const entries = [];
  for (const row of rows) {
    const entry = sessionEntryOf(row);
    if (entry) entries.push(entry);
  }
  const leafId = typeof payload?.leafId === "string" && payload.leafId ? payload.leafId : null;
  const nextSince = typeof payload?.nextSince === "string" && payload.nextSince ? payload.nextSince : null;
  return { entries, leafId, nextSince };
}

/**
 * 按 `since` 追加一页，**同 entryId 就地覆盖**（幂等：同一页合并两次结果不变），`nextSince` 跟着推进。
 * - 已在列表里的 entry id 就地覆盖（不重复追加、不改它原来的位置）；
 * - 空页（非 live 会话的诚实空集 / 续页没增量）一条都不丢，游标/leafId 保留上一次的；
 * - 新页没给 `leafId` / `nextSince` 就留上一次的。
 */
export function mergeEntries(prev, page) {
  const base = prev && typeof prev === "object" ? prev : { entries: [], leafId: null, nextSince: null };
  const incoming = page && typeof page === "object" ? page : { entries: [], leafId: null, nextSince: null };
  const prevEntries = Array.isArray(base.entries) ? base.entries : [];
  const pageEntries = Array.isArray(incoming.entries) ? incoming.entries : [];
  const leafId = incoming.leafId ?? base.leafId ?? null;
  const nextSince = incoming.nextSince ?? base.nextSince ?? null;
  if (pageEntries.length === 0) {
    return { entries: prevEntries.slice(), leafId, nextSince };
  }
  const out = [];
  const at = new Map();
  const add = (entry) => {
    const index = at.get(entry.id);
    if (index === undefined) {
      at.set(entry.id, out.length);
      out.push(entry);
    } else out[index] = entry;
  };
  for (const entry of prevEntries) add(entry);
  for (const entry of pageEntries) add(entry);
  return { entries: out, leafId, nextSince };
}

/** 游标失效时的两种决定（同安卓 `StaleCursorAction`）。 */
export const STALE_CURSOR_RELOAD = "reload-from-scratch";
export const STALE_CURSOR_GIVE_UP = "give-up";

/** 游标计划：`stale && attempts < STALE_CURSOR_MAX_RELOADS` ⇒ 重拉一次；其余一律放弃。 */
export function staleCursorPlan(attempts, stale) {
  return stale && attempts < STALE_CURSOR_MAX_RELOADS ? STALE_CURSOR_RELOAD : STALE_CURSOR_GIVE_UP;
}

/** `409 {error:{code:"stale_cursor"}}` 的判据（其它 409 例如 session_locked 不是游标问题）。 */
export function isStaleCursorError(err) {
  return Boolean(err) && err.status === 409 && err.code === "stale_cursor";
}

/**
 * 带着「游标失效归零重拉一次」的口径取一页：`fetchPage(since)` 抛 stale_cursor 就改传
 * `since=null` 再取一次；再失败（或本来就不是游标问题）原样抛出。最多发两次请求。
 */
export async function withStaleCursorRetry(since, fetchPage) {
  let attempts = 0;
  let cursor = since ?? null;
  while (true) {
    try {
      return await fetchPage(cursor);
    } catch (err) {
      if (staleCursorPlan(attempts, isStaleCursorError(err)) === STALE_CURSOR_GIVE_UP) throw err;
      attempts += 1;
      cursor = null;
    }
  }
}

/** 读原始条目失败的提示（对齐安卓 `ViewModel.kt#entriesErrorText`）。 */
export function entriesErrorText(err) {
  if (isStaleCursorError(err)) return t("sessionEntries.staleCursor");
  if (err?.status === 404 || err?.code === "unknown_session") return t("sessionEntries.sessionGone");
  return t("sessionEntries.fetchFailed", { message: err?.message || t("sessionEntries.unknownError") });
}

/** 追加 `since` 查询串（`since` 空 → 无查询串；调用方负责拼 endpointPath）。 */
export function entriesQuerySuffix(since) {
  const cursor = typeof since === "string" ? since.trim() : "";
  return cursor ? `?since=${encodeURIComponent(cursor)}` : "";
}
