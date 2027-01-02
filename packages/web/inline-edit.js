// 行内编辑（dispatch-r12 §1.2e）：点用户气泡旁 ✎（title「修改」）或回答尾部「回滚」/「撤回本轮」后，
// 原地把该条用户气泡变成编辑框（预填原文）；点「发送」才同会话 `/tree <entryId>` 回滚并发送编辑后文本。
// 点一下**不发请求**；「取消」恢复原气泡；底部 composer 不再被回填（不再依赖 `#rewind-chip`）。
//
// 依赖方向：本模块在 actions / messages / composer 之上（dialogs 调 startInlineEdit），不反向被它们 import；
// `messages.js#patchUserItem` 只认 item.editing 布尔位（不 import 本模块）⇒ 无环。

import { $, state } from "./state.js";
import { api, showError, toast } from "./net.js";
import { endpointPath } from "./protocol-path.js";
import { optimisticUserItem } from "./echo.js";
import { appendItemEl, removeItem, scrollToBottom } from "./messages.js";
import { mergeUserAttachments, renderDraftAttachments, splitAttachments } from "./attachments.js";
import { abortRunAndWait, rewindSessionAt } from "./actions.js";
import { clearModelChoice, explicitModel, waitForModel } from "./session-model-choice.js";
import { setModelSelectorsExpanded } from "./session-model-meta.js";
import { saveDraft, setStreamingUi } from "./composer.js";
import { REWIND_BUSY_HINT, planInlineEdit, planInlineSubmit } from "./rewind-pending.js";
import { draftRecordKey, draftSourceHash, draftStatus } from "./model-drafts.js";
import { dropDraftEdit, loadDraftEdit, saveDraftEdit } from "./draft-edits.js";
import { t } from "./i18n.js";

/** 内容编辑草稿的写入去抖（与安卓 300ms 同值；停止打字 300ms 后崩溃最多丢 300ms 的输入）。 */
const DRAFT_SAVE_DEBOUNCE_MS = 300;

/** 行内编辑框最大高度占视口比例（超出后内部滚动，长文本默认全展开）。 */
const INLINE_MAX_VIEWPORT_RATIO = 0.6;

/** 行内编辑 textarea 随内容自增高（到视口上限后内部滚动）；jsdom 量不到 scrollHeight 时交回 CSS min-height。 */
function autosizeInlineInput(textarea) {
  if (!textarea?.style) return;
  textarea.style.height = "auto";
  const viewportHeight = Number(globalThis.innerHeight) || 800;
  const maxHeight = Math.max(140, Math.floor(viewportHeight * INLINE_MAX_VIEWPORT_RATIO));
  const contentHeight = Number(textarea.scrollHeight) || 0;
  if (!contentHeight) {
    textarea.style.height = "";
    textarea.style.overflowY = "";
    return;
  }
  textarea.style.height = `${Math.min(contentHeight, maxHeight)}px`;
  textarea.style.overflowY = contentHeight > maxHeight ? "auto" : "hidden";
}

/** 当前行内编辑态：`{ item, kind, recordKey, entryId, sessionId, editor, textarea, sendBtn, cancelBtn, attachments, ... }` 或 null。 */
let active = null;

/** 取仍然有效的编辑态（DOM 被整屏重画/换会话后自动判失效并清掉）。 */
function activeEdit() {
  if (!active) return null;
  if (
    active.item?.editing !== true ||
    active.editor?.isConnected === false ||
    !Array.isArray(state.items) ||
    !state.items.includes(active.item)
  ) {
    active = null;
    return null;
  }
  return active;
}

/** 当前正在行内编辑的 entryId（无则 null）；供测试/调用方读取。 */
export function activeInlineEdit() {
  const edit = activeEdit();
  return edit ? { entryId: edit.entryId, sessionId: edit.sessionId, textarea: edit.textarea } : null;
}

/** 把用户气泡/图标恢复原样并移除编辑框（取消 / 换锚点 / 退出时共用）。 */
function restoreAndClear(item) {
  const edit = active;
  active = null;
  if (edit?.saveTimer) clearTimeout(edit.saveTimer);
  if (edit?.editor) edit.editor.remove();
  if (item) {
    item.editing = false;
    if (item.refs?.bubble) item.refs.bubble.hidden = false;
    if (item.refs?.tools) item.refs.tools.hidden = false;
  }
}

/** 取消行内编辑：恢复原气泡 + 删掉该条编辑草稿（不发请求、不动底部草稿）。 */
export function cancelInlineEdit() {
  const edit = activeEdit();
  if (!edit) return false;
  if (edit.recordKey) dropDraftEdit(edit.recordKey);
  restoreAndClear(edit.item);
  return true;
}

/** 编辑区附件 → 草稿里只存文档 `{name, path}`（图片位图/本地 uri 不落盘，N3 口径）。 */
function draftAttachmentsOf(list) {
  return (list ?? [])
    .filter((att) => att && att.isImage !== true)
    .map((att) => ({ name: String(att.name ?? ""), path: String(att.path ?? "") }))
    .filter((att) => att.name || att.path);
}

/** 草稿里的文档附件 → 编辑区附件条目（path="" 的老式 `📎 name` 还原为 null）。 */
function editAttachmentsOf(recordAttachments) {
  return (Array.isArray(recordAttachments) ? recordAttachments : []).map((att) => ({
    name: String(att.name ?? ""),
    path: att.path ? String(att.path) : null,
  }));
}

/** 源消息的文档附件清单（`split.attachments` → 编辑区条目）。 */
function sourceEditAttachments(list) {
  return (list ?? []).map((att) => ({ name: String(att.name ?? ""), path: att.path ?? null }));
}

/** 读一条编辑草稿并决定初始文本/附件（fresh/stale-source 预填草稿；其余走原文）。 */
function restoreEditDraft(recordKey, kind, sessionId, entryId, sourceText, sourceAtts) {
  const saved = recordKey ? loadDraftEdit(recordKey) : null;
  const status = draftStatus(saved, { exists: true, text: sourceText, onActivePath: true }, Date.now());
  if (status.status === "expired" && recordKey) dropDraftEdit(recordKey);
  if (status.status === "fresh" || status.status === "stale-source") {
    return {
      status,
      text: saved.text,
      attachments: editAttachmentsOf(saved.attachments),
      seq: Number(saved.seq ?? 0),
    };
  }
  return { status, text: sourceText, attachments: sourceEditAttachments(sourceAtts), seq: 0 };
}

/** 在编辑器顶部挂恢复/冲突横幅（fresh：已恢复 + 丢弃；stale-source：用我的草稿 / 用当前原文）。 */
function buildDraftBanner(edit) {
  const status = edit.draftStatus?.status;
  if (status !== "fresh" && status !== "stale-source") return null;
  const banner = document.createElement("div");
  banner.className = "inline-edit-draft-banner";
  banner.dataset.draftStatus = status;
  const text = document.createElement("span");
  text.className = "inline-edit-draft-text";
  text.textContent = t(status === "fresh" ? "draft.restored" : "draft.staleSource");
  banner.append(text);
  const addAction = (action, key) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `inline-edit-draft-${action}`;
    btn.dataset.draftAction = action;
    btn.textContent = t(key);
    banner.append(btn);
  };
  if (status === "stale-source") {
    addAction("use-mine", "draft.useMine");
    addAction("use-source", "draft.useSource");
  } else {
    addAction("discard", "draft.discard");
  }
  banner.addEventListener("click", (event) => {
    const target = event.target;
    const node = target?.closest?.("[data-draft-action]") ?? target;
    const action = node?.dataset?.draftAction;
    if (!action) return;
    if (action === "use-mine") {
      banner.hidden = true;
      return;
    }
    // discard / use-source：把编辑器内容换回当前原文并删掉草稿记录。
    if (edit.textarea) edit.textarea.value = edit.sourceText;
    edit.attachments = sourceEditAttachments(edit.sourceAtts);
    edit.renderAttachments?.();
    banner.hidden = true;
    dropDraftEdit(edit.recordKey);
    if (action === "use-source") {
      edit.seq += 1;
      edit.persistNow?.();
    }
  });
  return banner;
}

/**
 * 进入行内编辑（`dialogs.js#rewindTo` 与上下文菜单的 rewind 动作共用）：
 * 流式中拒绝并提示；没有会话/entryId 拒绝；同一条再点一次 = 收起（toggle）。
 * @param {any} item 用户渲染项（或本轮尾部 assistant——由调用方先换算成 userItem）
 * @returns {boolean} 是否进入了编辑态
 */
export function startInlineEdit(item) {
  return startInlineEditWithKind(item, "message-edit");
}

/** 行内编辑主实现：kind 区分 message-edit / rewind-edit（草稿表 recordKey 分 kind，不改 composer 键）。 */
function startInlineEditWithKind(item, kind) {
  const plan = planInlineEdit({
    item,
    sessionId: state.sessionId,
    streaming: state.streaming === true,
    editingEntryId: activeEdit()?.entryId ?? null,
    attachRewind: state.attachRewind === true,
  });
  if (plan.action === "drop") {
    if (plan.reason === "no_session") toast(t("inline.openSessionFirst"));
    else if (plan.reason === "no_entry") toast(t("inline.noEntryAnchor"));
    return false;
  }
  if (plan.action === "cancel") {
    cancelInlineEdit();
    return false;
  }
  const target = item;
  if (!target?.el || !target.refs?.bubble) {
    toast(t("inline.notEditable"));
    return false;
  }
  // 同一时刻只允许一条消息处于编辑态：先恢复上一条
  if (active) cancelInlineEdit();
  // 编辑框附件来源 = 正文尾注 ∪ 结构化 `target.attachments`（attachment-cross-client-visibility-r1 方案 A：
  // 服务端历史的附件清单，两份按 path 去重；`path=null` 的是老客户端 `📎 name`：仍可点/可删，提交时按 `📎` 回拼）。
  // 结构化图片只有 path（没有本地数据）：提交时以 `[附件] path` 尾注随文本发回，不重新内联视觉图片（N3 分支 B）。
  const split = mergeUserAttachments(target);
  const sourceAtts = split.attachments;
  const sessionId = state.sessionId;
  const recordKey = draftRecordKey(sessionId, kind, plan.entryId);
  const restored = restoreEditDraft(recordKey, kind, sessionId, plan.entryId, split.text, sourceAtts);
  const attachments = restored.attachments;

  setModelSelectorsExpanded(true);
  target.editing = true;
  target.refs.bubble.hidden = true;
  if (target.refs.tools) target.refs.tools.hidden = true;

  const editor = document.createElement("div");
  editor.className = "msg-inline-edit";
  editor.dataset.entryId = plan.entryId;
  editor.dataset.draftKind = kind;
  const textarea = document.createElement("textarea");
  textarea.className = "inline-edit-input";
  textarea.rows = 2;
  textarea.value = restored.text;
  textarea.placeholder = t("inline.placeholder");
  textarea.setAttribute("aria-label", t("inline.ariaLabel"));
  const row = document.createElement("div");
  row.className = "inline-edit-actions";
  const label = document.createElement("label");
  label.className = "inline-edit-attach";
  label.title = t("inline.addAttachment");
  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.multiple = true;
  fileInput.hidden = true;
  const glyph = document.createElement("span");
  glyph.textContent = "📎";
  label.append(fileInput, glyph);
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "inline-edit-cancel";
  cancelBtn.textContent = t("common.cancel");
  const sendBtn = document.createElement("button");
  sendBtn.type = "button";
  sendBtn.className = "inline-edit-send";
  sendBtn.textContent = t("composer.send");
  row.append(label, cancelBtn, sendBtn);
  // dispatch-r13 U2：编辑框输入区里的附件卡片容器 —— 与底部发送框共用 `attachments.js#renderDraftAttachments`
  // （可点预览 + ✕ 移除），不再只把附件存在 `edit.attachments` 里不显示/不可删。
  const attachBox = document.createElement("div");
  attachBox.className = "attachments inline-edit-attachments";
  const edit = {
    item: target, kind, recordKey, entryId: plan.entryId, sessionId, editor, textarea, sendBtn, cancelBtn,
    attachments, attachBox };
  edit.sourceText = split.text;
  edit.sourceAtts = sourceAtts;
  edit.sourceHash = draftSourceHash(split.text);
  edit.draftStatus = restored.status;
  edit.seq = restored.seq;
  edit.saveTimer = null;
  const renderEditAttachments = () => renderDraftAttachments(edit.attachBox, edit.attachments, {
    onRemove: (index) => {
      edit.attachments.splice(index, 1);
      renderEditAttachments();
      schedulePersist();
    },
  });
  edit.renderAttachments = renderEditAttachments;
  const buildRecord = () => ({
    v: 1,
    kind: edit.kind,
    sessionId: edit.sessionId,
    targetId: edit.entryId,
    text: edit.textarea?.value ?? "",
    attachments: draftAttachmentsOf(edit.attachments),
    sourceHash: edit.sourceHash,
    onPathAtSave: true,
    savedAt: Date.now(),
    seq: edit.seq,
  });
  const persistNow = () => {
    edit.saveTimer = null;
    if (!edit.recordKey) return;
    const text = edit.textarea?.value ?? "";
    if (text.trim() === "" && edit.attachments.length === 0) {
      dropDraftEdit(edit.recordKey);
      return;
    }
    edit.seq += 1;
    const result = saveDraftEdit(edit.recordKey, buildRecord());
    if (result && result.saved === false && result.reason === "too-long" && edit.banner) {
      edit.banner.hidden = false;
      const note = edit.banner.querySelector?.(".inline-edit-draft-text");
      if (note) note.textContent = t("draft.tooLong");
    }
  };
  function schedulePersist() {
    if (!edit.recordKey) return;
    if (edit.saveTimer) clearTimeout(edit.saveTimer);
    edit.saveTimer = setTimeout(persistNow, DRAFT_SAVE_DEBOUNCE_MS);
  }
  edit.persistNow = persistNow;
  edit.schedulePersist = schedulePersist;
  const banner = buildDraftBanner(edit);
  editor.append(textarea, attachBox, row);
  if (banner) {
    edit.banner = banner;
    editor.insertBefore(banner, attachBox);
  }
  renderEditAttachments();
  active = edit;

  textarea.addEventListener("input", () => {
    autosizeInlineInput(textarea);
    schedulePersist();
  });
  cancelBtn.addEventListener("click", () => cancelInlineEdit());
  sendBtn.addEventListener("click", () => submitInlineEdit());
  textarea.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      cancelInlineEdit();
      return;
    }
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      submitInlineEdit();
    }
  });
  fileInput.addEventListener("change", async (event) => {
    const files = [...(event.target.files ?? [])];
    event.target.value = "";
    for (const file of files) {
      try {
        const payload = await api(`${endpointPath("upload")}?name=${encodeURIComponent(file.name)}`, {
          method: "POST",
          raw: true,
          contentType: file.type || "application/octet-stream",
          body: await file.arrayBuffer(),
        });
        const path = payload?.path;
        if (!path) continue;
        // 新上传的附件以卡片出现在编辑框输入区（不再把 `[附件] path` 裸文本拼进 textarea）
        edit.attachments.push({ name: payload?.name ?? file.name, path });
        renderEditAttachments();
        schedulePersist();
      } catch (err) {
        toast(t("composer.uploadFailed", { message: err.message }));
      }
    }
  });

  if (target.refs.tools?.parentElement === target.el) target.el.insertBefore(editor, target.refs.tools);
  else target.el.append(editor);
  autosizeInlineInput(textarea);
  textarea.focus?.();
  return true;
}

/**
 * 提交行内编辑：同会话 `/tree <entryId>` 换叶（旧分支保留）→ 刷新历史（旧内容从视图消失）→
 * 在当前会话发编辑后的文本。失败保留编辑框（文本不丢）；流式中拒绝并提示。
 */
export async function submitInlineEdit() {
  const edit = activeEdit();
  if (!edit || edit.sendBtn.disabled) return false;
  const raw = edit.textarea.value;
  const split = splitAttachments(raw);
  // 提交时的附件 = 编辑区剩下的卡片 + 正文里手打的 `[附件]` 尾注（同路径去重：卡片先、尾注后）。
  const parsedAttachments = split.attachments.map((att) => ({ name: att.name, path: att.path ?? null }));
  const allAttachments = [];
  const seenAttachments = new Set();
  for (const att of [...(edit.attachments ?? []), ...parsedAttachments]) {
    const key = att.path ?? `📎 ${att.name}`;
    if (seenAttachments.has(key)) continue;
    seenAttachments.add(key);
    allAttachments.push(att);
  }
  const plan = planInlineSubmit({
    edit,
    sessionId: state.sessionId,
    streaming: state.streaming === true,
    text: split.text,
    hasAttachments: allAttachments.length > 0,
    attachRewind: state.attachRewind === true,
  });
  if (plan.action === "stale") {
    toast(t("inline.editCancelled"));
    restoreAndClear(edit.item);
    return false;
  }
  if (plan.action === "no_entry") {
    toast(t("inline.noEntryAnchor"));
    return false;
  }
  if (plan.action === "empty") {
    toast(t("inline.empty"));
    return false;
  }
  const bodyText = split.text.trim();
  const finalText = [bodyText, ...allAttachments.map((att) => (att.path ? t("composer.attachmentRef", { path: att.path }) : `📎 ${att.name}`))]
    .filter(Boolean)
    .join("\n\n");
  edit.sendBtn.disabled = true;
  edit.cancelBtn.disabled = true;
  // D1：提交时仍在流式 ⇒ 先 abort 本轮，等 settled/非 streaming 后立即 `/tree`（不直接拒绝提交）。
  if (plan.needsAbort) {
    const idle = await abortRunAndWait({ id: edit.sessionId ?? state.sessionId });
    if (!idle) {
      toast(REWIND_BUSY_HINT);
      edit.sendBtn.disabled = false;
      edit.cancelBtn.disabled = false;
      return false;
    }
    if (state.sessionId && edit.sessionId && state.sessionId !== edit.sessionId) {
      toast(t("inline.editCancelled"));
      restoreAndClear(edit.item);
      return false;
    }
  }
  const id = edit.sessionId ?? state.sessionId;
  edit.persistNow?.();
  const done = await rewindSessionAt({ id, entryId: plan.entryId });
  if (!done || !(await waitForModel(id))) {
    // 回滚失败：编辑框与文本原样保留（可再试/取消），不发 prompt
    edit.sendBtn.disabled = false;
    edit.cancelBtn.disabled = false;
    return false;
  }
  // 回滚成功：历史已按活动路径重画，旧内容从视图消失；清掉编辑态（DOM 已随重画消失）
  const item = edit.item;
  restoreAndClear(item);
  const selected = explicitModel(id);
  const echoItem = optimisticUserItem(finalText, undefined, [], id);
  state.items.push(echoItem);
  appendItemEl(echoItem);
  state.pinned = true;
  scrollToBottom();
  try {
    const data = await api(endpointPath("session-prompt", { id }), { method: "POST", body: { text: finalText } });
    clearModelChoice(selected);
    if (data?.disposition === "queued") {
      if (echoItem.pending !== false) removeItem(echoItem);
      toast(t("composer.queued"));
    } else {
      setStreamingUi(true);
    }
  } catch (err) {
    // 已被回显认领 = 服务端已落盘：保留气泡，不回填草稿/不误删。
    if (echoItem.pending === false) {
      if (edit.recordKey) dropDraftEdit(edit.recordKey);
      return true;
    }
    // /tree 成功但 prompt 失败：文本写回 composer 草稿 + 删 edit record（避免同一段字两份）
    if (edit.recordKey) dropDraftEdit(edit.recordKey);
    if (state.sessionId === id && state.draftKey) saveDraft(state.draftKey, finalText);
    removeItem(echoItem);
    showError(t("composer.sendFailed", { message: err.message }));
    return false;
  }
  // /tree 且 prompt 发送成功：删掉这条编辑草稿记录。
  if (edit.recordKey) dropDraftEdit(edit.recordKey);
  return true;
}

/**
 * 回退/回滚重编入口（rewind-picker 的「编辑这条」与历史 rewind-edit 草稿恢复共用）：
 * 与 message-edit 共享同一套行内编辑器，但草稿表里 kind=rewind-edit（recordKey 区分）。
 * @param {any} item 用户渲染项
 * @returns {boolean} 是否进入了编辑态
 */
export function startRewindEdit(item) {
  return startInlineEditWithKind(item, "rewind-edit");
}
