// 「压缩前历史」只读视图（dispatch-r14 W-PIN；INTERACTION-AUDIT §1.2 #10，对齐安卓 `SessionEntriesDialog`）。
// 数据来自 `GET /v1/sessions/:id/entries`（契约 session-entries，经 net/endpointPath）：
// 只读展示原始条目（含压缩前历史与被放弃分支），支持 `nextSince` 续页与关闭；不轮询、不碰当前会话/流/刻度。

import { $, state } from "./state.js";
import { api } from "./net.js";
import { endpointPath } from "./protocol-path.js";
import { t } from "./i18n.js";
import { closeModal, openModal, registerModalCloser } from "./modal-focus.js";
import {
  entriesErrorText,
  entriesQuerySuffix,
  entryTypeLabel,
  mergeEntries,
  normalizeEntriesPage,
  withStaleCursorRetry,
} from "./session-entries.js";

/** 一次 `entries` 读（经 withStaleCursorRetry：行标失效归零重拉一次，最多两次请求）。 */
async function fetchEntriesPage(id, since) {
  return withStaleCursorRetry(since, async (cursor) => {
    const payload = await api(`${endpointPath("session-entries", { id })}${entriesQuerySuffix(cursor)}`);
    return normalizeEntriesPage(payload);
  });
}

/** 拉一页并合并进当前只读视图；视图关了/换了会话：迟到回包整份丢弃。 */
async function loadEntriesPage(id, since) {
  let page = null;
  let failure = null;
  try {
    page = await fetchEntriesPage(id, since);
  } catch (err) {
    failure = entriesErrorText(err);
  }
  const view = state.sessionEntries;
  if (!view || view.sessionId !== id) return;
  if (failure !== null) {
    state.sessionEntries = { ...view, loading: false, loadingMore: false, error: failure };
  } else {
    const merged = mergeEntries(view, page);
    state.sessionEntries = {
      ...view,
      entries: merged.entries,
      leafId: merged.leafId,
      nextSince: merged.nextSince,
      loading: false,
      loadingMore: false,
      error: null,
    };
  }
  renderEntriesDialog();
}

/** 打开指定会话的「压缩前历史」只读视图：打开时拉一次（首屏不传 limit，压缩前历史在最前面）。 */
export function openSessionEntries(id) {
  if (typeof id !== "string" || !id.trim()) return;
  state.sessionEntries = {
    sessionId: id,
    entries: [],
    leafId: null,
    nextSince: null,
    loading: true,
    loadingMore: false,
    error: null,
  };
  renderEntriesDialog();
  loadEntriesPage(id, null).catch(() => {});
}

/** 「加载后续条目」：用上一页的 `nextSince` 续一页（entry id 是持久游标）；没有游标就不再请求。 */
export function loadMoreSessionEntries() {
  const view = state.sessionEntries;
  if (!view || view.loading || view.loadingMore || !view.nextSince) return;
  state.sessionEntries = { ...view, loadingMore: true };
  renderEntriesDialog();
  loadEntriesPage(view.sessionId, view.nextSince).catch(() => {});
}

/** 关闭只读视图（Esc / 关闭键 / 点背景）：清掉视图状态与 DOM。 */
export function closeSessionEntries() {
  state.sessionEntries = null;
  closeModal("session-entries");
  const list = $("session-entries-list");
  if (list) list.textContent = "";
}

registerModalCloser("session-entries", closeSessionEntries);

function renderEntryRow(entry) {
  const row = document.createElement("div");
  row.className = "entry-item";
  row.dataset.entryId = entry.id;
  const head = document.createElement("div");
  head.className = "entry-head";
  const type = document.createElement("span");
  type.className = "entry-type";
  type.textContent = entryTypeLabel(entry.type);
  head.append(type);
  if (entry.role) {
    const role = document.createElement("span");
    role.className = "entry-role";
    role.textContent = entry.role;
    head.append(role);
  }
  const idEl = document.createElement("span");
  idEl.className = "entry-id";
  idEl.textContent = entry.id;
  idEl.title = entry.id;
  head.append(idEl);
  const text = document.createElement("div");
  text.className = "entry-preview";
  text.textContent = entry.preview || entry.id;
  row.append(head, text);
  return row;
}

/** 把 `state.sessionEntries` 画进 #session-entries 弹层（只读：全部 textContent 写入，不渲染 HTML）。 */
export function renderEntriesDialog() {
  const modal = $("session-entries");
  if (!modal) return;
  const view = state.sessionEntries;
  if (!view) {
    closeModal("session-entries");
    return;
  }
  openModal("session-entries");
  const sub = $("session-entries-sub");
  if (sub) sub.textContent = t("entries.subtitle", { count: view.entries.length });
  const errorEl = $("session-entries-error");
  if (errorEl) {
    errorEl.hidden = !view.error;
    errorEl.textContent = view.error || "";
  }
  const list = $("session-entries-list");
  if (list) {
    list.textContent = "";
    if (view.loading) {
      const loading = document.createElement("div");
      loading.className = "entries-status";
      loading.textContent = t("common.loading");
      list.append(loading);
    } else if (!view.error) {
      for (const entry of view.entries) list.append(renderEntryRow(entry));
    }
  }
  const empty = $("session-entries-empty");
  if (empty) empty.hidden = Boolean(view.error || view.loading || view.entries.length > 0);
  const more = $("btn-entries-more");
  if (more) {
    more.hidden = !view.nextSince || view.loading;
    more.disabled = Boolean(view.loadingMore);
    more.textContent = view.loadingMore ? t("common.loading") : t("entries.loadMore");
  }
}

/** 绑定只读视图的关闭/续页/背景/Esc（由 actions.js#bindSessionActions 调一次）。 */
export function bindEntriesView() {
  $("session-entries-close")?.addEventListener("click", () => closeSessionEntries());
  $("btn-entries-more")?.addEventListener("click", () => loadMoreSessionEntries());
  const modal = $("session-entries");
  modal?.addEventListener("click", (event) => {
    if (event.target === modal) closeSessionEntries();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && state.sessionEntries) closeSessionEntries();
  });
}
