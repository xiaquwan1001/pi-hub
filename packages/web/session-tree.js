// Session-scoped, on-demand snapshot. Browsing never changes the chat, stops a run or opens a live session.
import { $, state } from "./state.js";
import { api, toast } from "./net.js";
import { endpointPath } from "./protocol-path.js";
import { closeModal, openModal, registerModalCloser } from "./modal-focus.js";
import { getLocale, t, tError } from "./i18n.js";
import { formatDateParts } from "./locale-format.js";
import { buildSessionTree, sessionTreeRows, sessionTreeTarget } from "./model-session-tree.js";

const PAGE = 100;
let view = null;

function current(v) {
  return v && v === view && v.id === state.sessionId;
}

export function closeSessionTree() {
  if (!view) return;
  view.request?.abort();
  view = null;
  $("tree-list").textContent = $("tree-detail").textContent = $("tree-search").value = "";
  $("tree-status").textContent = $("tree-note").textContent = "";
  closeModal("session-tree");
}
registerModalCloser("session-tree", closeSessionTree);

function describe(row) {
  const point = row.point;
  if (!point) return t("tree.entry");
  const { kind, toolName: name } = point;
  if (kind === "assistant" && name && !point.textPreview) return t("rewind.pickerKindToolCall", { name });
  return t(`rewind.pickerKind${kind[0].toUpperCase()}${kind.slice(1)}`, { name });
}

function span(cls, text) {
  const el = document.createElement("span");
  el.className = cls;
  el.textContent = text;
  return el;
}

function rowButton(row, index) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `tree-row${row.active ? " tree-active" : ""}`;
  button.dataset.index = String(index);
  button.setAttribute("aria-pressed", "false");
  button.tabIndex = -1;
  const line = span("tree-line", row.connector + (row.active ? "●" : "○"));
  line.setAttribute("aria-hidden", "true");
  const caption = [
    row.branches && t("tree.branch", { n: row.index, total: row.branches }),
    describe(row), row.active && !row.current && t("tree.active"),
    formatDateParts(row.timestamp, getLocale()).time, row.label,
  ].filter(Boolean).join(" · ");
  const copy = span("tree-copy", "");
  copy.append(span("tree-meta", caption), span("tree-text", row.point?.textPreview || row.point?.toolName || row.id));
  button.append(line, copy);
  if (row.current) {
    button.setAttribute("aria-current", "true");
    button.append(span("tree-current-badge", t("tree.current")));
  }
  return button;
}

function status(message) {
  $("tree-status").textContent = message;
  $("tree-status").hidden = !message;
}

function showPage(v, index, center = false) {
  const list = $("tree-list"), n = v.rows.length;
  v.start = Math.max(0, Math.floor(index / PAGE) * PAGE);
  v.target = null;
  list.textContent = "";
  const end = Math.min(v.start + PAGE, n);
  for (let i = v.start; i < end; i++) list.append(rowButton(v.rows[i], i));
  $("tree-pages").hidden = n <= PAGE;
  $("tree-range").textContent = `${v.start + 1}–${end} / ${n}`;
  $("tree-prev").disabled = !v.start;
  $("tree-next").disabled = end >= n;
  list.scrollTop = 0;
  v.focused = list.children[center && index >= 0 ? index - v.start : 0];
  if (v.focused) v.focused.tabIndex = 0;
  if (center && index >= 0) v.focused?.scrollIntoView({ block: "center" });
  const tree = v.tree;
  status(!tree.located ? t("tree.unknown") : tree.incomplete ? t("tree.incomplete") :
    !tree.ordered.length ? t("tree.empty") : !n ? t("tree.noMatch") : tree.leafId === null ? t("tree.root") : "");
  syncTreeAction();
}

function refilter(v, locate = false) {
  if (!current(v) || !v.tree || v.saving) return;
  const query = $("tree-search").value;
  $("tree-mode").disabled = Boolean(query.trim());
  v.rows = sessionTreeRows(v.tree, { query, mode: $("tree-mode").value });
  showPage(v, locate ? v.rows.findIndex((r) => r.current) : 0, locate);
}

function selectRow(v, index) {
  if (!current(v) || v.saving || !v.rows[index]) return;
  if (index < v.start || index >= v.start + PAGE) showPage(v, index);
  const row = v.rows[index];
  v.focused.tabIndex = -1;
  v.focused.setAttribute("aria-pressed", "false");
  const button = $("tree-list").children[index - v.start];
  v.focused = button;
  button.tabIndex = 0;
  button.setAttribute("aria-pressed", "true");
  const target = sessionTreeTarget(v.tree, row);
  v.target = target ?? { unavailable: true };
  const detail = $("tree-detail");
  detail.textContent = [describe(row), row.label, row.id].filter(Boolean).join(" · ") + (target?.preview ? `\n${target.preview}` : "");
  detail.scrollTop = 0;
  syncTreeAction();
  button.focus({ preventScroll: true });
  button.scrollIntoView({ block: "nearest" });
}

/** Re-check on selection, streaming/attach changes and immediately before dispatch. */
export function syncTreeAction() {
  const v = view;
  if (!current(v) || !v.tree || v.saving) return false;
  const target = v.target;
  const before = target?.before;
  const reason = state.attachReadOnly ? "tree.readonly" : !target ? "tree.browse" :
    target.unavailable || !v.tree.located ? "rewind.pickerWarnUnsafe" :
    !before && target.landingId === v.tree.leafId ? "tree.here" :
    state.items.some((item) => item?.editing) ? "tree.editing" : "";
  const warn = !reason && target.warning;
  v.stop = !reason && state.streaming === true;
  const note = $("tree-note");
  note.classList.toggle("tree-warn", Boolean(warn || v.stop));
  note.textContent = [reason ? t(reason) : t(target.notice ? "tree.beforeNotice" : before ? "tree.before" : "tree.at"),
    warn && t("rewind.pickerWarnDangling"), v.stop && t("tree.stop")].filter(Boolean).join(" ");
  $("tree-detail").hidden = !target;
  const jump = $("tree-jump");
  jump.hidden = Boolean(reason);
  jump.disabled = Boolean(reason);
  jump.classList.toggle("danger", Boolean(warn || v.stop));
  jump.textContent = t(v.stop ? "tree.confirmStop" : before ? "tree.jumpBefore" : "tree.jumpAt");
  return !reason;
}

async function submit(v, commit) {
  const stopShown = v.stop;
  if (!syncTreeAction() || (v.stop && !stopShown)) return;
  const { id } = v.target;
  v.saving = true;
  $("tree-jump").disabled = true;
  $("tree-search").disabled = $("tree-mode").disabled = true;
  $("tree-note").textContent = t("tree.busy");
  try {
    const outcome = await commit(v.id, id, { stillOpen: () => current(v), fillEditor: !v.target.notice });
    if (!current(v)) return;
    if (outcome) {
      closeSessionTree();
      if (!outcome.refreshFailed) toast(t(outcome.unchanged ? "rewind.alreadyAt" : "tree.jumped"));
      return;
    }
    status(t("tree.failed"));
  } catch (err) {
    if (current(v)) status(tError(err));
  } finally {
    if (current(v)) {
      v.saving = false;
      $("tree-search").disabled = false;
      $("tree-mode").disabled = Boolean($("tree-search").value.trim());
      syncTreeAction();
    }
  }
}

export async function openSessionTree() {
  const id = state.sessionId;
  if (!id) { toast(t("composer.nativeNeedSession", { name: "tree" })); return; }
  if (view?.saving) return;
  view?.request?.abort();
  const request = typeof AbortController === "function" ? new AbortController() : null;
  const v = { id, request, rows: [] };
  view = v;
  $("tree-mode").value = "chat";
  $("tree-mode").disabled = $("tree-search").disabled = false;
  $("tree-search").value = "";
  $("tree-list").textContent = $("tree-detail").textContent = "";
  $("tree-detail").hidden = $("tree-pages").hidden = $("tree-jump").hidden = true;
  $("tree-note").textContent = t("common.loading");
  status("");
  openModal("session-tree");
  try {
    // limit 只截取尾部，since 也不是老分支游标。只在打开/手动刷新时读取完整快照。
    const data = await api(endpointPath("session-entries", { id }), { signal: request?.signal });
    if (!current(v)) return;
    if (!Array.isArray(data?.entries)) { status(t("tree.loadFailed", { message: "" })); return; }
    v.tree = buildSessionTree(data);
    refilter(v, true);
  } catch (err) {
    if (current(v)) status(t("tree.loadFailed", { message: tError(err) }));
  } finally {
    if (current(v) && !v.tree) $("tree-note").textContent = "";
  }
}

export function bindSessionTree(commit) {
  $("act-tree").addEventListener("click", openSessionTree);
  $("tree-search").addEventListener("input", () => refilter(view));
  $("tree-mode").addEventListener("change", () => refilter(view, true));
  $("session-tree").addEventListener("click", ({ target }) => {
    const v = view;
    if (target === $("session-tree") || target === $("tree-close")) { closeSessionTree(); return; }
    if (!current(v) || v.saving) return;
    if (target === $("tree-refresh")) { openSessionTree(); return; }
    if (!v.tree) return;
    if (target === $("tree-current")) {
      $("tree-search").value = "";
      refilter(v, true);
      v.focused?.focus({ preventScroll: true });
    }
    else if (target === $("tree-prev") && v.start) showPage(v, v.start - PAGE);
    else if (target === $("tree-next") && v.start + PAGE < v.rows.length) showPage(v, v.start + PAGE);
    else if (target === $("tree-jump")) submit(v, commit);
    else {
      const button = target.closest(".tree-row");
      if (button) selectRow(v, Number(button.dataset.index));
    }
  });
  $("tree-list").addEventListener("keydown", (event) => {
    if (!current(view) || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    const index = Number(event.target.closest(".tree-row")?.dataset.index);
    const next = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: view.rows.length - 1 }[event.key];
    if (!Number.isInteger(next)) return;
    event.preventDefault();
    selectRow(view, next);
  });
}
