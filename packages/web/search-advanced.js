// 高级会话搜索面板（GET /v1/sessions/search）的 DOM 接线：
// 顶部搜索框 + scope 表单（原生 checkbox）+ 结果列表（标题/日期/高亮片段）+ 分页/截断诚实提示。
// 纯逻辑在 search-hits.js（DOM-free），安全高亮在 search-highlight.js；本文件只管 DOM/网络/弹层生命周期。
import { $, state } from "./state.js";
import { api } from "./net.js";
import { endpointPath } from "./protocol-path.js";
import { t } from "./i18n.js";
import { closeModal, openModal, registerModalCloser } from "./modal-focus.js";
import { openSession } from "./sessions.js";
import { locateEntry } from "./timeline.js";
import { formatTime } from "./drawer.js";
import { appendHighlightedSnippet, appendHighlightedText } from "./search-highlight.js";
import {
  DEFAULT_SEARCH_SCOPES,
  SEARCH_ADVANCED_DEBOUNCE_MS,
  SEARCH_ADVANCED_LIMIT,
  SEARCH_QUERY_MAX,
  SEARCH_QUERY_MIN,
  advancedSearchInput,
  checkSearchQuery,
  mergeSearchHits,
  normalizeSearchResponse,
  normalizeSearchScopes,
  searchErrorKind,
  searchHitEntryId,
  searchResultMeta,
  sessionsSearchQuery,
  toggleSearchScope,
} from "./search-hits.js";

const MODAL_ID = "search-advanced-modal";
const MAX_QUERY = SEARCH_QUERY_MAX;
const MIN_QUERY = SEARCH_QUERY_MIN;

const view = {
  query: "",
  lastQuery: "",
  scopes: [...DEFAULT_SEARCH_SCOPES],
  previousScopes: null,
  hits: [],
  total: 0,
  truncated: false,
  nextCursor: null,
  budget: { filesScanned: 0, bytesRead: 0, skippedLarge: 0 },
  loading: false,
  loadingMore: false,
  searched: false,
  error: "",
  errorKind: "",
};

let bound = false;
let chain = 0;
let timer = null;
let controller = null;

function scopeInputs() {
  const host = $("search-advanced-scopes");
  if (!host) return [];
  return [...host.querySelectorAll('input[type="checkbox"][data-scope]')];
}

function syncScopeInputs() {
  const selected = normalizeSearchScopes(view.scopes);
  const active = selected.length ? selected : [...DEFAULT_SEARCH_SCOPES];
  for (const input of scopeInputs()) input.checked = active.includes(input.dataset.scope);
}

function abortInFlight() {
  if (controller) {
    try {
      controller.abort();
    } catch {
      // 已结束/环境不支持 abort：靠链号丢弃过期响应
    }
    controller = null;
  }
}

function cancelPending() {
  clearTimeout(timer);
  timer = null;
  abortInFlight();
  chain += 1;
  return chain;
}

function hitTitle(hit) {
  const name = typeof hit?.name === "string" ? hit.name.trim() : "";
  if (name) return name;
  const cwd = typeof hit?.cwd === "string" ? hit.cwd.trim() : "";
  return cwd || t("searchAdvanced.untitled");
}

function errorText(err) {
  const kind = searchErrorKind(err);
  const message = String(err?.message ?? "");
  return kind === "rate-limited"
    ? t("searchAdvanced.rateLimited", { message })
    : t("searchAdvanced.failed", { message });
}

function statusText() {
  const check = checkSearchQuery(view.query);
  if (view.loading) return t("searchAdvanced.loading");
  if (check.problem === "empty") return t("searchAdvanced.hint", { min: MIN_QUERY });
  if (check.problem === "too-short") return t("searchAdvanced.queryTooShort", { min: MIN_QUERY });
  if (check.problem === "too-long") return t("searchAdvanced.queryTooLong", { max: MAX_QUERY });
  if (check.problem === "control") return t("searchAdvanced.invalidQuery");
  if (view.error && !view.hits.length) return "";
  if (!view.searched) return t("searchAdvanced.hint", { min: MIN_QUERY });
  if (!view.hits.length) {
    return view.error ? "" : t("searchAdvanced.empty");
  }
  const meta = searchResultMeta(
    { hits: view.hits, total: view.total, truncated: view.truncated, nextCursor: view.nextCursor, budget: view.budget },
    view.hits.length,
  );
  const main = meta.truncated
    ? t("searchAdvanced.resultTruncated", { count: meta.count, total: meta.total })
    : t("searchAdvanced.resultCount", { count: meta.count });
  return meta.skippedLarge > 0 ? `${main} · ${t("searchAdvanced.budgetSkipped", { n: meta.skippedLarge })}` : main;
}

function renderResults() {
  const host = $("search-advanced-results");
  if (!host) return;
  host.textContent = "";
  const needle = view.lastQuery || view.query;
  for (const hit of view.hits) {
    const item = document.createElement("div");
    item.className = "advanced-search-hit";
    item.setAttribute("role", "listitem");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "advanced-search-hit-main";
    button.dataset.sessionId = hit.sessionId;
    const entryId = searchHitEntryId(hit);
    if (entryId) button.dataset.entryId = entryId;
    const top = document.createElement("span");
    top.className = "advanced-search-hit-top";
    const title = document.createElement("span");
    title.className = "advanced-search-hit-title";
    appendHighlightedText(title, hitTitle(hit), needle);
    const date = document.createElement("span");
    date.className = "advanced-search-hit-date";
    date.textContent = hit.updatedAt ? formatTime(hit.updatedAt) : "";
    top.append(title, date);
    button.append(top);
    if (hit.matches?.length) {
      const snippets = document.createElement("span");
      snippets.className = "advanced-search-hit-snippets";
      for (const match of hit.matches) {
        const line = document.createElement("span");
        line.className = "advanced-search-hit-snippet";
        appendHighlightedSnippet(line, match.snippet, match.matchStart, match.matchLen);
        snippets.append(line);
      }
      button.append(snippets);
    }
    item.append(button);
    host.append(item);
  }
}

/** 重画高级搜索面板的当前视图（结果 / 状态行 / 错误行 / 加载更多）。 */
export function renderSearchAdvanced() {
  const errorEl = $("search-advanced-error");
  if (errorEl) {
    errorEl.textContent = view.error || "";
    errorEl.hidden = !view.error;
  }
  const statusEl = $("search-advanced-status");
  if (statusEl) {
    statusEl.textContent = statusText();
    statusEl.hidden = !statusEl.textContent;
  }
  renderResults();
  const more = $("search-advanced-more");
  if (more) {
    const meta = searchResultMeta(
      { hits: view.hits, total: view.total, truncated: view.truncated, nextCursor: view.nextCursor, budget: view.budget },
      view.hits.length,
    );
    more.hidden = !meta.hasMore || view.loading || !view.searched;
    more.disabled = view.loadingMore;
    more.textContent = view.loadingMore ? t("searchAdvanced.loadingMore") : t("searchAdvanced.loadMore");
  }
}

async function runSearch(append, runChain) {
  const check = checkSearchQuery(view.query);
  if (check.problem) return;
  abortInFlight();
  controller = typeof AbortController === "function" ? new AbortController() : null;
  const signal = controller?.signal;
  const params = {
    q: check.query,
    scopes: view.scopes,
    limit: SEARCH_ADVANCED_LIMIT,
    cursor: append ? view.nextCursor : null,
  };
  try {
    const url = `${endpointPath("sessions-search")}${sessionsSearchQuery(params)}`;
    const data = await api(url, { ...(signal ? { signal } : {}), noRetry: true });
    if (runChain !== chain) return;
    const page = normalizeSearchResponse(data);
    view.hits = append ? mergeSearchHits(view.hits, page.hits) : page.hits;
    view.total = append ? Math.max(view.total, page.total, view.hits.length) : page.total;
    view.truncated = page.truncated;
    view.nextCursor = page.nextCursor;
    view.budget = page.budget;
    view.lastQuery = check.query;
    view.searched = true;
    view.error = "";
    view.errorKind = "";
    view.loading = false;
    view.loadingMore = false;
    renderSearchAdvanced();
  } catch (err) {
    if (runChain !== chain || err?.name === "AbortError") return;
    view.loading = false;
    view.loadingMore = false;
    view.error = errorText(err);
    view.errorKind = searchErrorKind(err);
    renderSearchAdvanced();
  }
}

function scheduleSearch() {
  const runChain = cancelPending();
  view.error = "";
  view.errorKind = "";
  view.loadingMore = false;
  view.nextCursor = null;
  const check = checkSearchQuery(view.query);
  if (check.problem) {
    view.hits = [];
    view.total = 0;
    view.truncated = false;
    view.searched = false;
    view.loading = false;
    renderSearchAdvanced();
    return;
  }
  view.loading = true;
  view.hits = [];
  view.total = 0;
  view.truncated = false;
  view.searched = false;
  renderSearchAdvanced();
  timer = setTimeout(() => {
    timer = null;
    if (runChain === chain) runSearch(false, runChain);
  }, SEARCH_ADVANCED_DEBOUNCE_MS);
}

function loadMore() {
  if (view.loading || view.loadingMore || !view.nextCursor) return;
  const runChain = chain;
  view.loadingMore = true;
  view.error = "";
  view.errorKind = "";
  renderSearchAdvanced();
  runSearch(true, runChain);
}

async function openHit(sessionId, entryId) {
  if (!sessionId) return;
  closeSearchAdvanced();
  await openSession(sessionId);
  if (entryId && state.sessionId === sessionId) await locateEntry(entryId);
}

/** 打开高级搜索面板（同步 scope 勾选态 + 淡入焦点由 modal-focus 统一处理）。 */
export function openSearchAdvanced() {
  syncScopeInputs();
  view.scopes = normalizeSearchScopes(view.scopes);
  if (!view.scopes.length) view.scopes = [...DEFAULT_SEARCH_SCOPES];
  const input = $("search-advanced-input");
  if (input && input.value !== view.query) input.value = view.query;
  openModal(MODAL_ID);
  if (!checkSearchQuery(view.query).problem && !view.searched && !view.loading) scheduleSearch();
  else renderSearchAdvanced();
}

/** 关闭高级搜索面板：清定时器 + 中止在飞请求 + 递增链号（过期响应一律丢弃）。 */
export function closeSearchAdvanced() {
  cancelPending();
  view.loading = false;
  view.loadingMore = false;
  closeModal(MODAL_ID);
}

function onScopeChange(event) {
  const target = event?.target ?? null;
  if (!target || target.type !== "checkbox" || !target.dataset?.scope) return;
  const next = toggleSearchScope(view.scopes, target.dataset.scope, Boolean(target.checked));
  view.scopes = next;
  view.previousScopes = null;
  syncScopeInputs();
  scheduleSearch();
}

/** 由 app.js#wire 调用一次：搜索区「高级」入口 + 弹层控件接线。 */
export function bindSearchAdvanced() {
  if (bound) return;
  const modal = $(MODAL_ID);
  const openBtn = $("btn-search-advanced");
  if (!modal || !openBtn) return;
  bound = true;
  registerModalCloser(MODAL_ID, closeSearchAdvanced);
  openBtn.addEventListener("click", openSearchAdvanced);
  $("search-advanced-close")?.addEventListener("click", closeSearchAdvanced);
  modal.addEventListener("click", (event) => {
    if (event.target === modal) closeSearchAdvanced();
  });
  const input = $("search-advanced-input");
  input?.addEventListener("input", (event) => {
    const value = event.target.value;
    Object.assign(view, advancedSearchInput(value, view.scopes, view.previousScopes));
    if (view.query !== value) event.target.value = view.query;
    syncScopeInputs();
    scheduleSearch();
  });
  $("search-advanced-scopes")?.addEventListener("change", onScopeChange);
  $("search-advanced-results")?.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const button = target?.closest(".advanced-search-hit-main");
    if (!button) return;
    openHit(button.dataset.sessionId ?? "", button.dataset.entryId ?? "").catch(() => {});
  });
  $("search-advanced-more")?.addEventListener("click", loadMore);
  syncScopeInputs();
}
