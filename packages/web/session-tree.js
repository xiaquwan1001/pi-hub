// Session-scoped, on-demand snapshot. Browsing never changes the chat, stops a run or opens a live session.
import { $, state } from "./state.js";
import { api, toast } from "./net.js";
import { endpointPath } from "./protocol-path.js";
import { closeModal, openModal, registerModalCloser } from "./modal-focus.js";
import { getLocale, t, tError } from "./i18n.js";
import { formatDateParts } from "./locale-format.js";
import { buildSessionTree, sessionTreeRows, sessionTreeTarget, treeSegmentIndex } from "./model-session-tree.js";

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

function branchName(row) {
  if (!row.branch) return "";
  const { level, trail } = row.branch;
  const path = (level > trail.length ? "…›" : "") + trail.join("›");
  return t("tree.branch", { path });
}

function rowItem(row, index) {
  const item = document.createElement("div");
  item.className = `tree-item${row.active ? " tree-active" : ""}`;
  const rails = span("tree-rails", "");
  rails.setAttribute("aria-hidden", "true");
  if (row.depth > 4) rails.append(span("tree-line", "…"));
  for (const part of row.lines) rails.append(span("tree-line tree-" + part, ""));
  const button = document.createElement("button");
  button.type = "button";
  button.className = "tree-row";
  button.dataset.index = String(index);
  button.setAttribute("aria-pressed", "false");
  button.tabIndex = -1;
  const dot = span("tree-dot", row.active ? "●" : "○");
  dot.setAttribute("aria-hidden", "true");
  const text = row.point?.textPreview || row.point?.toolName || row.id;
  const caption = [
    row.folded && t("tree.hidden", { n: row.descendants }), branchName(row),
    row.label, describe(row), row.active && !row.current && t("tree.active"),
    formatDateParts(row.timestamp, getLocale()).time,
  ].filter(Boolean).join(" · ");
  const copy = span("tree-copy", "");
  copy.append(span("tree-meta", caption), span("tree-text", text));
  button.append(dot, copy);
  if (row.current) button.setAttribute("aria-current", "true");
  if (row.current || (row.folded && row.active)) {
    button.append(span("tree-current-badge", t(row.current ? "tree.current" : "tree.containsCurrent")));
  }
  if (row.count > 1 && !row.folded) dot.className += " tree-split";
  if (row.foldable) {
    const fold = document.createElement("button");
    fold.type = "button";
    fold.className = "tree-fold";
    fold.dataset.index = String(index);
    fold.tabIndex = -1;
    fold.setAttribute("aria-expanded", String(!row.folded));
    fold.setAttribute("aria-label", t(row.folded ? "tree.expand" : "tree.collapse", { text }));
    fold.textContent = row.folded ? "▸" : "▾";
    item.append(fold);
  }
  item.append(rails, button);
  return item;
}

function pageButton(v, index) {
  const item = $("tree-list").children[index - v.start];
  return item?.lastElementChild;
}

function status(message) {
  $("tree-status").textContent = message;
  $("tree-status").hidden = !message;
}

function showPage(v, index, center = false) {
  const list = $("tree-list"), n = v.rows.length;
  v.start = Math.max(0, Math.floor(index / PAGE) * PAGE);
  v.target = null;
  $("tree-detail").textContent = "";
  list.textContent = "";
  const end = Math.min(v.start + PAGE, n);
  for (let i = v.start; i < end; i++) list.append(rowItem(v.rows[i], i));
  $("tree-pages").hidden = n <= PAGE;
  $("tree-range").textContent = `${v.start + 1}–${end} / ${n}`;
  $("tree-prev").disabled = !v.start;
  $("tree-next").disabled = end >= n;
  list.scrollTop = 0;
  v.focused = pageButton(v, Math.max(0, index));
  if (v.focused) v.focused.tabIndex = 0;
  if (center && index >= 0) v.focused?.scrollIntoView({ block: "center" });
  const tree = v.tree;
  status(!tree.located ? t("tree.unknown") : tree.incomplete ? t("tree.incomplete") :
    !tree.ordered.length ? t("tree.empty") : !n ? t("tree.noMatch") : tree.leafId === null ? t("tree.root") : "");
  syncTreeAction();
}

function refilter(v, anchor, focus = false) {
  if (!current(v) || !v.tree || v.saving) return;
  const query = $("tree-search").value;
  $("tree-mode").disabled = Boolean(query.trim());
  v.rows = sessionTreeRows(v.tree, { query, mode: $("tree-mode").value, folded: v.folded });
  const index = v.rows.findIndex((row) => row.id === anchor);
  showPage(v, Math.max(0, index), index >= 0);
  if (focus) v.focused?.focus({ preventScroll: true });
}

function changeFilter(v) {
  if (!current(v) || v.saving) return;
  const anchor = v.rows[Number(v.focused?.dataset.index)]?.id;
  v.folded.clear();
  refilter(v, anchor);
}

function toggleFold(v, index) {
  const row = v.rows[index];
  if (!row?.foldable) return;
  const list = $("tree-list");
  const top = pageButton(v, index).getBoundingClientRect().top;
  if (row.folded) v.folded.delete(row.id);
  else v.folded.add(row.id);
  refilter(v, row.id, true);
  // 在同一点再次轻触可直接展开；不足一屏时滚动量由浏览器自然限幅。
  list.scrollTop += v.focused.getBoundingClientRect().top - top;
}

function selectRow(v, index) {
  if (!current(v) || v.saving || !v.rows[index]) return;
  if (index < v.start || index >= v.start + PAGE) showPage(v, index);
  const row = v.rows[index];
  v.focused.tabIndex = -1;
  v.focused.setAttribute("aria-pressed", "false");
  const button = pageButton(v, index);
  v.focused = button;
  button.tabIndex = 0;
  button.setAttribute("aria-pressed", "true");
  const target = sessionTreeTarget(v.tree, row);
  v.target = target ?? { unavailable: true };
  const detail = $("tree-detail");
  const branchId = row.branch?.id;
  const title = [branchName(row), branchId !== row.id && branchId, describe(row), row.label, row.id].filter(Boolean).join(" · ");
  detail.textContent = target?.preview ? title + "\n" + target.preview : title;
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
  const v = { id, request, rows: [], folded: new Set() };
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
    refilter(v, v.tree.leafId, document.activeElement === $("tree-current"));
  } catch (err) {
    if (current(v)) status(t("tree.loadFailed", { message: tError(err) }));
  } finally {
    if (current(v) && !v.tree) $("tree-note").textContent = "";
  }
}

export function bindSessionTree(commit) {
  $("act-tree").addEventListener("click", openSessionTree);
  $("tree-search").addEventListener("input", () => changeFilter(view));
  $("tree-mode").addEventListener("change", () => changeFilter(view));
  $("tree-search").addEventListener("keydown", (event) => {
    if (event.isComposing || event.key !== "ArrowDown" || !view?.focused) return;
    event.preventDefault();
    selectRow(view, Number(view.focused.dataset.index));
  });
  $("session-tree").addEventListener("click", ({ target }) => {
    const v = view;
    if (target === $("session-tree") || target === $("tree-close")) { closeSessionTree(); return; }
    if (!current(v) || v.saving) return;
    if (target === $("tree-refresh")) { openSessionTree(); return; }
    if (!v.tree) return;
    if (target === $("tree-current")) {
      $("tree-search").value = "";
      if (["user", "label"].includes($("tree-mode").value)) $("tree-mode").value = "chat";
      for (const id of v.folded) if (v.tree.byId.get(id)?.active) v.folded.delete(id);
      refilter(v, v.tree.leafId, true);
    }
    else if (target === $("tree-prev") && v.start) showPage(v, v.start - PAGE);
    else if (target === $("tree-next") && v.start + PAGE < v.rows.length) showPage(v, v.start + PAGE);
    else if (target === $("tree-jump")) submit(v, commit);
    else {
      const fold = target.closest(".tree-fold");
      if (fold) return toggleFold(v, Number(fold.dataset.index));
      const button = target.closest(".tree-row");
      if (button) selectRow(v, Number(button.dataset.index));
    }
  });
  $("tree-list").addEventListener("keydown", (event) => {
    const v = view;
    if (!current(v) || v.saving || event.isComposing || event.metaKey) return;
    const index = Number(event.target.closest("[data-index]")?.dataset.index);
    const row = v.rows[index];
    if (!row) return;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      const right = event.key === "ArrowRight";
      if (row.foldable && row.folded === right) toggleFold(v, index);
      else selectRow(v, treeSegmentIndex(v.rows, index, right));
      return;
    }
    if (event.altKey || event.ctrlKey) return;
    const last = v.rows.length - 1;
    const next = {
      ArrowUp: index ? index - 1 : last, ArrowDown: index === last ? 0 : index + 1,
      Home: 0, End: last, PageUp: Math.max(0, index - PAGE), PageDown: Math.min(last, index + PAGE),
    }[event.key];
    if (!Number.isInteger(next)) return;
    event.preventDefault();
    selectRow(v, next);
  });
}
