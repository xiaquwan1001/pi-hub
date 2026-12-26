// 「回退到任意点位」（rewind-any-point-r1 N6）弹层：读 `GET /v1/sessions/:id/entries`（契约
// `session-entries`，全量首屏 + 游标失效归零重拉一次）→ `rewind-points.js#rewindPoints` 算点 →
// `#rewind-picker` 分组列表（当前 leaf / warning / 旧分支开关）→ 二次确认 →
// `actions.js#rewindSessionAt({id, entryId})`（走既有 `POST /command {text:"/tree <entryId>"}`，不 /fork）。
// 直达（长按/菜单「回退到此处」）走 `confirmRewindEntry`：不拉全量 entries，直接二次确认后同一出口。
// 旧语义不动：user 气泡 ✎/「编辑并发送」仍 `inline-edit.js#startInlineEdit`；显式分叉仍 `/fork`。
// 本模块只做 DOM/网络接线（纯判据在 `rewind-points.js`，可 node 单测）。
"use strict";

import { $, state } from "./state.js";
import { api, showError, toast } from "./net.js";
import { endpointPath } from "./protocol-path.js";
import { t } from "./i18n.js";
import { entriesQuerySuffix, withStaleCursorRetry } from "./session-entries.js";
import { REWIND_LANDING, rewindConfirmPlan, rewindLandingOfKind, rewindPoints } from "./rewind-points.js";
import { lastRewindError, rewindSessionAt } from "./actions.js";
import { closeModal, openModal, registerModalCloser } from "./modal-focus.js";
import { draftStatus } from "./model-drafts.js";
import { listDraftEdits } from "./draft-edits.js";
import { startRewindEdit } from "./inline-edit.js";

/**
 * 弹层视图状态（模块局部持有：不进 `state.js`，避免给共享底座加字段）。
 * @type {null | {sessionId:string, focusEntryId:string|null, includeOffPath:boolean, includeAll:boolean, loading:boolean,
 *   error:string|null, hint:string|null, entries:Array<any>, leafId:string|null, points:Array<any>,
 *   activeLeafId:string|null, confirm:{entryId:string, warning:string|null, warn:boolean, kind:string|null}|null,
 *   busy:boolean, direct:boolean}}
 */
let pickerView = null;
let bound = false;

// 只读预拦只看「桌面 owner attach」；idle/viewer 允许发 /tree（服务端 spawn/接管）。
const isReadOnly = () => state.attachReadOnly === true;

/** 会话是否 live（决定空列表说「没有点位」还是「未激活」）。 */
function isLiveSession(id) {
  if (!id) return false;
  if ((state.liveSessions ?? []).some((row) => row?.id === id)) return true;
  return (state.sessions ?? []).some((row) => row?.id === id && row?.live === true);
}

/** 小元素工厂（一律 textContent 写入，不拼 HTML）。 */
function mk(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

const KIND_LABEL_KEYS = Object.freeze({
  user: "rewind.pickerKindUser",
  system: "rewind.pickerKindSystem",
  interrupted: "rewind.pickerKindInterrupted",
  toolResult: "rewind.pickerKindToolResult",
  customMessage: "rewind.pickerKindCustomMessage",
  bashExecution: "rewind.pickerKindBashExecution",
  compaction: "rewind.pickerKindCompaction",
  branchSummary: "rewind.pickerKindBranchSummary",
  systemEntry: "rewind.pickerKindSystemEntry",
  label: "rewind.pickerKindLabel",
  modelChange: "rewind.pickerKindModelChange",
  thinkingLevelChange: "rewind.pickerKindThinkingLevelChange",
  contextEdit: "rewind.pickerKindContextEdit",
  custom: "rewind.pickerKindCustom",
  sessionInfo: "rewind.pickerKindSessionInfo",
});

/** 点类型文案（§3 键表：toolResult/toolCall 带 {name}；只含 toolCall 的 assistant 点按工具调用显示）。 */
function kindLabel(point) {
  const key = KIND_LABEL_KEYS[point.kind];
  if (key === "rewind.pickerKindToolResult") return t(key, { name: point.toolName || point.entryId });
  if (key) return t(key);
  if (!point.textPreview && point.toolName) return t("rewind.pickerKindToolCall", { name: point.toolName });
  return t("rewind.pickerKindAssistant");
}

function landingLabel(point) {
  return point.landing === REWIND_LANDING.BEFORE ? t("rewind.pickerLandingBefore") : t("rewind.pickerLandingAt");
}

function emptyMessage(view) {
  if (view.loading || view.error || view.direct) return "";
  if (view.points.length > 0) return "";
  if (view.entries.length === 0 && !isLiveSession(view.sessionId)) return t("rewind.pickerInactive");
  return t("rewind.pickerEmpty");
}

function renderPointRow(point) {
  const row = document.createElement("button");
  row.type = "button";
  row.className = "rewind-point";
  row.dataset.rewindEntry = point.entryId;
  row.dataset.kind = point.kind;
  row.dataset.landing = point.landing;
  if (point.isCurrentLeaf) row.classList.add("is-current");
  if (!point.onActivePath) row.classList.add("is-offpath");
  if (point.warning) row.classList.add("has-warning");
  row.append(mk("span", "rewind-kind", kindLabel(point)));
  row.append(mk("span", "rewind-preview", point.textPreview || point.toolName || point.entryId));
  row.append(mk("span", "rewind-action", landingLabel(point)));
  if (point.isCurrentLeaf) row.append(mk("span", "rewind-current", t("rewind.pickerCurrentLeaf")));
  if (point.warning) {
    const bad = mk("span", "rewind-warning", t("rewind.pickerWarnUnsafe"));
    bad.title = t("rewind.pickerWarnDangling");
    row.append(bad);
  }
  // 回退后重编入口（client-audit P0 rewind-edit）：仅 user 点位可「回退并编辑」；
  // 走既有 click 委托（不再新增静态按钮/监听），与纯回退（点行本体）分离（X51 纯回退不产草稿）。
  if (point.kind === "user") {
    const editAction = mk("span", "rewind-edit-action", t("rewind.editFromPoint"));
    editAction.dataset.rewindEditEntry = point.entryId;
    row.append(editAction);
  }
  return row;
}

/** entries 里的条目正文（`message.content` 字符串或 text 块；custom_message 同义）。 */
function entryTextOf(entry) {
  const holder = entry?.type === "custom_message" ? entry : entry?.message;
  const content = holder && typeof holder === "object" ? holder.content : undefined;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((block) => block && block.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("\n");
  }
  return "";
}

/** 当前会话吊有的 rewind-edit 草稿（刷新/切会话后由选择器恢复入口接回）。 */
function rewindEditDraftRows(view) {
  if (!view.entries.length) return [];
  const byId = new Map(view.entries.filter((e) => e && typeof e.id === "string").map((e) => [e.id, e]));
  const onPath = new Map(view.points.map((p) => [p.entryId, p.onActivePath === true]));
  const rows = [];
  for (const { recordKey, record } of listDraftEdits(view.sessionId, "rewind-edit")) {
    const entry = byId.get(record.targetId);
    const status = draftStatus(record, {
      exists: Boolean(entry),
      text: entry ? entryTextOf(entry) : "",
      onActivePath: onPath.get(record.targetId) === true,
    }, Date.now());
    if (status.status === "missing" || status.status === "expired") continue;
    if (status.reopen !== true && status.keepText !== true) continue;
    rows.push({ recordKey, record, status, entryId: record.targetId });
  }
  return rows;
}

function renderDraftRows(list, view) {
  for (const draft of view.draftRows ?? []) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "rewind-draft-row";
    row.dataset.rewindDraftEntry = draft.entryId;
    row.dataset.rewindDraftKey = draft.recordKey;
    row.append(mk("span", "rewind-kind", t("rewind.draftRestore")));
    row.append(mk("span", "rewind-preview", String(draft.record.text ?? "").slice(0, 80)));
    list.append(row);
  }
}

function renderList(list, view) {
  if (view.loading) {
    list.append(mk("div", "rewind-status", t("rewind.pickerLoading")));
    return;
  }
  if (view.direct || view.points.length === 0) return;
  if (view.points.some((point) => point.warning)) {
    const note = mk("p", "rewind-warning-note", t("rewind.pickerWarnDangling"));
    note.setAttribute("role", "note");
    list.append(note);
  }
  renderDraftRows(list, view);
  let groupTurn = null;
  let groupEl = null;
  for (const point of view.points) {
    if (point.turnIndex !== groupTurn) {
      groupTurn = point.turnIndex;
      groupEl = mk("div", "rewind-group");
      groupEl.dataset.turn = String(groupTurn);
      groupEl.append(mk("div", "rewind-group-head", t("rewind.pickerGroupTurn", { n: groupTurn })));
      list.append(groupEl);
    }
    groupEl.append(renderPointRow(point));
  }
}

function renderConfirm(box, view) {
  if (view.hint) {
    box.hidden = false;
    box.append(mk("p", "rewind-hint", view.hint));
    return;
  }
  if (!view.confirm) {
    box.hidden = true;
    return;
  }
  const { entryId, warn } = view.confirm;
  box.hidden = false;
  box.append(mk("h3", "rewind-confirm-title", t("rewind.confirmTitle")));
  const body = warn
    ? t("rewind.confirmWarnBody", { warning: t("rewind.pickerWarnDangling") })
    : t("rewind.confirmBody");
  box.append(mk("p", "rewind-confirm-body", body));
  const actions = mk("div", "rewind-confirm-actions");
  const ok = mk("button", "btn primary rewind-confirm-ok", t("rewind.confirmOk"));
  ok.type = "button";
  ok.dataset.rewindConfirm = entryId;
  ok.disabled = view.busy === true;
  const cancel = mk("button", "btn rewind-confirm-cancel", t("rewind.confirmCancel"));
  cancel.type = "button";
  cancel.dataset.rewindCancel = "1";
  cancel.disabled = view.busy === true;
  actions.append(ok, cancel);
  box.append(actions);
}

function renderPicker() {
  const modal = $("rewind-picker");
  if (!modal) return;
  const view = pickerView;
  if (!view) {
    closeModal("rewind-picker");
    return;
  }
  openModal("rewind-picker");
  const err = $("rewind-picker-error");
  if (err) {
    err.hidden = !view.error;
    err.textContent = view.error || "";
  }
  const empty = $("rewind-picker-empty");
  if (empty) {
    const text = emptyMessage(view);
    empty.hidden = !text;
    empty.textContent = text || "";
  }
  const branches = $("rewind-picker-branches");
  if (branches) {
    branches.checked = view.includeOffPath === true;
    branches.disabled = view.direct === true;
  }
  const allEntries = $("rewind-picker-all");
  if (allEntries) {
    allEntries.checked = view.includeAll === true;
    allEntries.disabled = view.direct === true;
  }
  const list = $("rewind-picker-list");
  if (list) {
    list.textContent = "";
    renderList(list, view);
  }
  const confirmBox = $("rewind-picker-confirm");
  if (confirmBox) {
    confirmBox.textContent = "";
    renderConfirm(confirmBox, view);
  }
}

/** 一页 entries 读（经 withStaleCursorRetry：游标失效归零重拉一次，最多两次请求；首屏不传 limit 全量）。 */
async function fetchEntriesRaw(id) {
  return withStaleCursorRetry(null, async (cursor) => {
    const payload = await api(`${endpointPath("session-entries", { id })}${entriesQuerySuffix(cursor)}`);
    return {
      entries: Array.isArray(payload?.entries) ? payload.entries : [],
      leafId: typeof payload?.leafId === "string" && payload.leafId ? payload.leafId : null,
    };
  });
}

/** 用当前 entries + 开关重算点位（切「显示旧分支」/「显示全部条目」不重新请求）。 */
function applyPoints(view) {
  const result = rewindPoints(view.entries, view.leafId, {
    includeOffPath: view.includeOffPath === true,
    includeAllEntries: view.includeAll === true,
  });
  view.points = result.points;
  view.activeLeafId = result.activeLeafId;
}

function focusView(view) {
  const list = $("rewind-picker-list");
  if (!list || typeof list.querySelector !== "function") return;
  const selector = view.focusEntryId
    ? `[data-rewind-entry="${view.focusEntryId}"]`
    : ".rewind-point";
  const target = list.querySelector(selector) ?? list.querySelector(".rewind-point");
  target?.focus?.();
}

async function refresh() {
  const view = pickerView;
  if (!view) return;
  view.loading = true;
  view.error = null;
  renderPicker();
  let data = null;
  let failure = null;
  try {
    data = await fetchEntriesRaw(view.sessionId);
  } catch (err) {
    failure = t("rewind.pickerError", { message: err?.hint || err?.message || String(err) });
  }
  if (!pickerView || pickerView !== view) return; // 关闭/换会话：迟到回包整份丢弃
  view.loading = false;
  if (failure) {
    view.error = failure;
    view.entries = [];
    view.points = [];
  } else {
    view.entries = data.entries;
    view.leafId = data.leafId;
    applyPoints(view);
    view.draftRows = rewindEditDraftRows(view);
  }
  renderPicker();
  if (!failure) focusView(view);
}

/** 选中一个点：先过确认判据（streaming/readOnly/无锚点 ⇒ 拦下并提示；否则进入二次确认区）。 */
function choosePoint(point) {
  const view = pickerView;
  if (!view || view.busy) return;
  const plan = rewindConfirmPlan({
    streaming: state.streaming === true,
    readOnly: isReadOnly(),
    hasEntry: Boolean(point.entryId),
    landing: point.landing,
    warning: point.warning ?? null,
    kind: point.kind,
    attachRewind: state.attachRewind === true,
  });
  if (plan.action !== "confirm") {
    view.confirm = null;
    view.hint = t(plan.messageKey);
    toast(view.hint);
    renderPicker();
    return;
  }
  view.hint = null;
  view.confirm = {
    entryId: point.entryId,
    warning: point.warning ?? null,
    warn: plan.warn === true,
    kind: point.kind,
  };
  renderPicker();
}

/** 确认区「回退」：调 `rewindSessionAt`（`/tree <entryId>` + 重拉历史）。执行中禁用防重。 */
async function runConfirm() {
  const view = pickerView;
  if (!view || !view.confirm || view.busy) return null;
  const { entryId } = view.confirm;
  view.busy = true;
  view.hint = null;
  renderPicker();
  const id = await rewindSessionAt({ id: view.sessionId, entryId });
  if (!pickerView || pickerView !== view) return id;
  view.busy = false;
  if (!id) {
    const failure = t("rewind.failed", { message: lastRewindError() || "-" });
    view.confirm = null;
    view.error = failure;
    renderPicker();
    showError(failure);
    return null;
  }
  toast(t("rewind.done"));
  closeRewindPicker();
  $("prompt")?.focus?.();
  return id;
}

function onPickerClick(event) {
  const target = event.target instanceof Element ? event.target : null;
  const view = pickerView;
  if (!target || !view) return;
  if (target.id === "rewind-picker") {
    closeRewindPicker();
    return;
  }
  if (target.closest("[data-rewind-close]")) {
    closeRewindPicker();
    return;
  }
  if (target.closest("[data-rewind-confirm]")) {
    if (!view.busy) runConfirm().catch(() => {});
    return;
  }
  if (target.closest("[data-rewind-cancel]")) {
    if (view.busy) return;
    view.confirm = null;
    view.hint = null;
    renderPicker();
    return;
  }
  // 回退后重编（rewind-edit）：先于行点击判定；纯回退（点行本体）不产生任何草稿（X51）。
  const editHit = target.closest("[data-rewind-edit-entry]");
  if (editHit) {
    const entryId = editHit.dataset.rewindEditEntry;
    const item = (state.items ?? []).find((it) => it?.role === "user" && it?.entryId === entryId);
    if (!item) {
      toast(t("inline.notEditable"));
      return;
    }
    closeRewindPicker();
    startRewindEdit(item);
    return;
  }
  // 恢复未完成的 rewind-edit 草稿：刷新/切会话后从这里接回同一条行内编辑。
  const draftHit = target.closest("[data-rewind-draft-entry]");
  if (draftHit) {
    const entryId = draftHit.dataset.rewindDraftEntry;
    const item = (state.items ?? []).find((it) => it?.role === "user" && it?.entryId === entryId);
    if (!item) {
      toast(t("inline.notEditable"));
      return;
    }
    closeRewindPicker();
    startRewindEdit(item);
    return;
  }
  const row = target.closest("[data-rewind-entry]");
  if (!row) return;
  const point = view.points.find((item) => item.entryId === row.dataset.rewindEntry);
  if (point) choosePoint(point);
}

function onBranchesChange(event) {
  const view = pickerView;
  if (!view) return;
  view.includeOffPath = event?.target?.checked === true;
  view.confirm = null;
  view.hint = null;
  if (view.entries.length) applyPoints(view);
  renderPicker();
}

function onAllEntriesChange(event) {
  const view = pickerView;
  if (!view) return;
  view.includeAll = event?.target?.checked === true;
  view.confirm = null;
  view.hint = null;
  if (view.entries.length) applyPoints(view);
  renderPicker();
}

function onPickerKeydown(event) {
  if (event.key !== "Escape" || !pickerView) return;
  // 捕获阶段吃掉 Esc：不穿透到 dialogs.js 的菜单/抽屉关闭逻辑。
  event.stopPropagation();
  if (pickerView.busy) return;
  if (pickerView.confirm) {
    pickerView.confirm = null;
    renderPicker();
  } else closeRewindPicker();
}

/** 一次性绑定弹层事件（动态列表/确认区全部委托在 #rewind-picker 容器上）。 */
function ensureBound() {
  if (bound) return;
  bound = true;
  $("rewind-picker")?.addEventListener("click", onPickerClick);
  $("rewind-picker-branches")?.addEventListener("change", onBranchesChange);
  $("rewind-picker-all")?.addEventListener("change", onAllEntriesChange);
  document.addEventListener("keydown", onPickerKeydown, true);
}

/**
 * 打开「回退到任意点位」选择器：拉一次 `/entries`（不传 limit 全量）→ 列点 → 确认 → `/tree`。
 * @param {{sessionId?:string, focusEntryId?:string|null, includeOffPath?:boolean, includeAll?:boolean}} [opts]
 * @returns {Promise<any>|null} 会话 id 缺省 ⇒ null（什么都没有可开）
 */
export function openRewindPicker({ sessionId = state.sessionId, focusEntryId = null, includeOffPath = false, includeAll = false } = {}) {
  const id = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!id) return null;
  ensureBound();
  pickerView = {
    sessionId: id,
    focusEntryId: typeof focusEntryId === "string" && focusEntryId ? focusEntryId : null,
    includeOffPath: includeOffPath === true,
    includeAll: includeAll === true,
    loading: true,
    error: null,
    hint: null,
    entries: [],
    leafId: null,
    points: [],
    activeLeafId: null,
    confirm: null,
    busy: false,
    direct: false,
    draftRows: [],
  };
  renderPicker();
  return refresh();
}

/**
 * 直达「回退到此处」（长按/右键菜单）：不拉全量 entries；判据通过后直接进入二次确认区，
 * 确认才发 `/tree <entryId>`（不进入行内编辑、不自动发送）。
 * @param {string} entryId
 * @param {{itemKind?:string|null}} [opts]
 * @returns {{action:"blocked"|"disabled"|"confirm", message?:string}}
 */
export function confirmRewindEntry(entryId, { itemKind = null, landing = null } = {}) {
  const anchor = String(entryId ?? "").trim();
  // 落点语义 1:1 对照 pi resolveTreeNavigationTarget：user/系统通知/custom_message ⇒ before；其余 ⇒ at。
  const resolvedLanding = landing === REWIND_LANDING.BEFORE || landing === REWIND_LANDING.AT ? landing : rewindLandingOfKind(itemKind);
  const plan = rewindConfirmPlan({
    streaming: state.streaming === true,
    readOnly: isReadOnly(),
    hasEntry: Boolean(anchor),
    landing: resolvedLanding,
    warning: null,
    kind: itemKind,
    attachRewind: state.attachRewind === true,
  });
  if (plan.action !== "confirm") {
    const message = t(plan.messageKey);
    toast(message);
    return { action: plan.action, message };
  }
  ensureBound();
  pickerView = {
    sessionId: state.sessionId,
    focusEntryId: anchor,
    includeOffPath: false,
    includeAll: false,
    loading: false,
    error: null,
    hint: null,
    entries: [],
    leafId: null,
    points: [],
    activeLeafId: null,
    confirm: { entryId: anchor, warning: null, warn: plan.warn === true, kind: itemKind, landing: resolvedLanding },
    busy: false,
    direct: true,
  };
  renderPicker();
  return { action: "confirm" };
}

/** 关闭选择器（Esc / 关闭键 / 点背景 / 成功后）：清状态与 DOM（不动会话/流/草稿）。 */
export function closeRewindPicker() {
  pickerView = null;
  closeModal("rewind-picker");
  const list = $("rewind-picker-list");
  if (list) list.textContent = "";
  const confirmBox = $("rewind-picker-confirm");
  if (confirmBox) {
    confirmBox.textContent = "";
    confirmBox.hidden = true;
  }
  const err = $("rewind-picker-error");
  if (err) err.hidden = true;
  const empty = $("rewind-picker-empty");
  if (empty) empty.hidden = true;
}

registerModalCloser("rewind-picker", closeRewindPicker);

/** 选择器当前是否打开（测试/诊断用；返回副本）。 */
export function currentRewindPicker() {
  if (!pickerView) return null;
  return { ...pickerView, confirm: pickerView.confirm ? { ...pickerView.confirm } : null };
}
