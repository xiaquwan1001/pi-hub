// 多选态（D11，dispatch-r14 W-MULTI）：会话多选（抽屉）+ 轮次多选（会话内）+ 批量生成分享内容 / 批量删除。
// 口径与安卓（真值端）一致，不照搬视觉：
//   - 进入/退出多选：会话行 ⋮ 菜单「多选（选择会话）」/ 消息右键（长按）菜单「选择此轮」；
//   - 全选范围 = 当前组（会话：进入多选时那一行所属工作区；轮次：当前会话全部轮）；
//   - 多选时单击只做选中（不打开会话 / 不抢折叠 / 不触发本轮快捷键）；
//   - 无选中项时工具条隐藏（选中最后一项被取消 = 自动退出多选态）；按钮都有文案（非纯图标）；
//   - 分享 markdown 格式在 selection-model.js（与安卓逐字同源）。
// 依赖方向：import drawer.js 的 renderDrawer 做整树重画；menu/行点击的入口由 dialogs.js / actions.js 调过来。

import { $, state, unstore } from "./state.js";
import { api, showError, toast } from "./net.js";
import { renderDrawer, searchRowMatches } from "./drawer.js";
import { rememberRecentSession } from "./drawer-order.js";
import { loadSessions } from "./sessions.js";
import { resetToEmptyView } from "./session-delete.js";
import { historyPageQuery } from "./model-view.js";
import { firstUserTextFromItems, normalizeWorkspacePath } from "./model.js";
import { draftStorageKey } from "./compose.js";
import { dropDraftAttachments } from "./composer.js";
import { endpointPath } from "./protocol-path.js";
import { t } from "./i18n.js";
import { confirmDialog } from "./confirm-dialog.js";
import { bindShareCard } from "./share-card.js";
import { shareMarkdownText } from "./platform-share.js";
import { copyText } from "./clipboard.js";
import { closeModal, openModal, registerModalCloser } from "./modal-focus.js";
import {
  buildSessionShareMarkdown,
  buildTurnShareMarkdown,
  buildTurns,
  sessionIdsInGroup,
  sessionShareTitle,
  shareFileMarkdownName,
  turnKeyOfItem,
  turnShareTitle,
} from "./selection-model.js";

// ---------- 会话多选（抽屉） ----------

/** 进入会话多选态并选中该会话；全选范围锚定到该行所属工作区（当前组）。 */
export function startSessionSelection(id) {
  if (!id) return;
  const row = state.sessions.find((r) => r?.id === id) ?? null;
  state.sessionSelection = true;
  state.sessionSelectionCwd = normalizeWorkspacePath(row?.cwd ?? "");
  state.selectedSessionIds = new Set([...state.selectedSessionIds, id]);
  rememberRecentSession(id);
  renderDrawer();
  syncSelectionUi();
}

/** 多选态下单击一行：切换该会话的选中态；取消到最后一项 = 退出多选态（工具条随之隐藏）。 */
export function toggleSessionSelection(id) {
  if (!id || !state.sessionSelection) return;
  const next = new Set(state.selectedSessionIds);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  if (!next.size) {
    cancelSessionSelection();
    return;
  }
  state.selectedSessionIds = next;
  rememberRecentSession(id);
  renderDrawer();
  syncSelectionUi();
}

/** 退出会话多选态（取消 / 批量删除完成后）。 */
export function cancelSessionSelection() {
  state.sessionSelection = false;
  state.selectedSessionIds = new Set();
  state.sessionSelectionCwd = "";
  renderDrawer();
  syncSelectionUi();
}

/**
 * 全选当前组：进入多选态的那一行所属工作区（搜索态只选当前筛选下该组的行）。
 * 空组/未分类组没有行时不改选中集合，只提示。
 */
export function selectAllSessions() {
  const needle = String(state.search ?? "").trim().toLowerCase();
  const rows = needle
    ? state.sessions.filter((row) => searchRowMatches(row, needle))
    : state.sessions.filter((row) => row?.cwdExists !== false);
  const ids = sessionIdsInGroup(rows, state.sessionSelectionCwd);
  if (!ids.length) {
    toast(t("selection.groupEmpty"));
    return;
  }
  state.sessionSelection = true;
  state.selectedSessionIds = new Set(ids);
  renderDrawer();
  syncSelectionUi();
}

/** 批量删除选中会话（一次确认；单条失败不中断整批；`?delete=1` 连会话文件一起删）。 */
export async function deleteSelectedSessions() {
  const ids = [...state.selectedSessionIds];
  if (!ids.length) {
    toast(t("selection.nothingSelected"));
    return;
  }
  const ok = await confirmDialog({
    message: t("selection.deleteConfirm", { count: ids.length }),
    confirmLabel: t("selection.deleteSelected"),
    danger: true,
  });
  if (!ok) return;
  toast(t("selection.deleting", { count: ids.length }));
  const deleted = new Set();
  let failed = 0;
  for (const id of ids) {
    try {
      await api(`${endpointPath("session-delete", { id })}?delete=1`, { method: "DELETE", body: {} });
      deleted.add(id);
    } catch {
      // 409 被别的进程持锁 / 404：不中断整批，最后一次性报数（同 deleteWorkspace 口径）
      failed += 1;
    }
  }
  // 会话被删 ⇒ 它那份输入缓冲区（草稿文字 + 附件）也删（与安卓 deleteSelectedSessions 同口径）
  for (const id of deleted) {
    unstore(draftStorageKey(id));
    dropDraftAttachments(id);
  }
  const currentDeleted = Boolean(state.sessionId) && deleted.has(state.sessionId);
  cancelSessionSelection();
  if (currentDeleted) resetToEmptyView();
  await loadSessions().catch(() => {});
  renderDrawer();
  syncSelectionUi();
  toast(
    failed
      ? t("selection.deletedSomeFailed", { done: deleted.size, failed })
      : t("selection.deleted", { done: deleted.size }),
  );
}

/** 批量生成分享内容：每个选中会话一节（`/history` limit=40；单会话失败只记一行），弹预览面板。 */
export async function shareSelectedSessions() {
  const ids = [...state.selectedSessionIds];
  if (!ids.length) {
    toast(t("selection.nothingSelected"));
    return;
  }
  const picked = state.sessions.filter((row) => ids.includes(row?.id));
  toast(t("selection.buildingShare", { count: picked.length }));
  const entries = [];
  for (const row of picked) {
    const entry = {
      id: row.id,
      title: sessionShareTitle(row),
      cwd: row.cwd ?? "",
      updatedAt: row.updatedAt ?? "",
      messages: null,
      error: "",
    };
    try {
      const hist = await api(historyPageQuery(row.id, null, 40));
      entry.messages = Array.isArray(hist?.messages) ? hist.messages : [];
    } catch (err) {
      entry.error = err?.message ?? "";
    }
    entries.push(entry);
  }
  openSharePreview(buildSessionShareMarkdown(entries));
}

// ---------- 轮次多选（会话内） ----------

/** 进入轮次多选态并选中这条消息所在的轮；换会话后旧选择失效（`turnSelectionSessionId` 守卫）。 */
export function startTurnSelection(item) {
  const key = turnKeyOfItem(item, state.items);
  if (!key) return;
  state.turnSelection = true;
  state.turnSelectionSessionId = state.sessionId;
  state.selectedTurnKeys = new Set([...state.selectedTurnKeys, key]);
  syncTurnSelectionMarks();
  syncSelectionUi();
}

/** 多选态下单击一条消息：切换它所在轮的选中态；取消到最后一项 = 退出多选态。 */
export function toggleTurnSelection(item) {
  if (!state.turnSelection) return;
  const key = turnKeyOfItem(item, state.items);
  if (!key) return;
  const next = new Set(state.selectedTurnKeys);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  if (!next.size) {
    cancelTurnSelection();
    return;
  }
  state.selectedTurnKeys = next;
  syncTurnSelectionMarks();
  syncSelectionUi();
}

/** 全选当前会话的全部轮（对齐安卓 `selectAllTurns(turnKeys)`，范围 = 当前会话）。 */
export function selectAllTurns() {
  const keys = buildTurns(state.items).map((turn) => turn.key);
  if (!keys.length) {
    toast(t("selection.noTurns"));
    return;
  }
  state.turnSelection = true;
  state.turnSelectionSessionId = state.sessionId;
  state.selectedTurnKeys = new Set(keys);
  syncTurnSelectionMarks();
  syncSelectionUi();
}

/** 退出轮次多选态（取消 / 生成分享不改选中，需手动取消 —— 与安卓一致）。 */
export function cancelTurnSelection() {
  state.turnSelection = false;
  state.turnSelectionSessionId = null;
  state.selectedTurnKeys = new Set();
  syncTurnSelectionMarks();
  syncSelectionUi();
}

/** 把选中态贴回消息 DOM（`.msg.selected`）；会话切走后旧轮 key 不再有效 ⇒ 自动退出多选态。 */
export function syncTurnSelectionMarks() {
  if (state.turnSelection && state.turnSelectionSessionId !== state.sessionId) {
    state.turnSelection = false;
    state.turnSelectionSessionId = null;
    state.selectedTurnKeys = new Set();
  }
  const keys = state.turnSelection ? state.selectedTurnKeys : null;
  for (const item of state.items ?? []) {
    const el = item?.el;
    if (!el?.classList) continue;
    const key = keys ? turnKeyOfItem(item, state.items) : null;
    el.classList.toggle("selected", Boolean(key && keys.has(key)));
  }
}

/** 生成选中的轮次分享内容（`# <标题> 摘录` + 按原顺序逐轮逐行），弹预览面板。 */
export function shareSelectedTurns() {
  const keys = state.selectedTurnKeys;
  if (!state.turnSelection || !keys.size) {
    toast(t("selection.noTurnSelected"));
    return;
  }
  const shareRow = state.sessions.find((r) => r?.id === state.sessionId) ?? state.session;
  const preview = [shareRow?.preview, shareRow?.firstUserText, firstUserTextFromItems(state.items)].find((v) => typeof v === "string" && v.trim()) ?? "";
  const title = turnShareTitle(sessionShareTitle({ ...(shareRow ?? {}), preview }));
  openSharePreview(buildTurnShareMarkdown(title, state.items, keys));
}

// ---------- 工具条显隐 + 分享预览面板 ----------

/** 两条多选工具条的显隐与「已选 N / 已选 N 轮」：无选中项时整条隐藏（D11 降级口径）。 */
export function syncSelectionUi() {
  const sessionCount = state.sessionSelection ? state.selectedSessionIds.size : 0;
  const sessionBar = $("session-selection-bar");
  if (sessionBar) sessionBar.hidden = sessionCount === 0;
  const sessionLabel = $("session-selection-count");
  if (sessionLabel) sessionLabel.textContent = t("selection.selectedSessions", { count: sessionCount });
  for (const id of ["btn-session-share-selected", "btn-session-delete-selected"]) {
    const btn = $(id);
    if (btn) btn.disabled = sessionCount === 0;
  }
  const turnCount = state.turnSelection ? state.selectedTurnKeys.size : 0;
  const turnBar = $("turn-selection-bar");
  if (turnBar) turnBar.hidden = turnCount === 0;
  const turnLabel = $("turn-selection-count");
  if (turnLabel) turnLabel.textContent = t("selection.selectedTurns", { count: turnCount });
  const turnShare = $("btn-turn-share-selected");
  if (turnShare) turnShare.disabled = turnCount === 0;
}

/** 预览面板里的分享正文（复制/下载用；`closeSharePreview` 清空）。 */
let sharePreviewText = "";

/** 打开分享预览面板（`textContent` 写入，不解析 HTML）：复制的蓝本 = 面板正文。 */
export function openSharePreview(text) {
  sharePreviewText = String(text ?? "");
  const pre = $("share-preview-text");
  if (pre) pre.textContent = sharePreviewText;
  openModal("share-preview");
}

export function closeSharePreview() {
  sharePreviewText = "";
  closeModal("share-preview");
}

registerModalCloser("share-preview", closeSharePreview);

/** 分享/下载分享 markdown（与安卓 `writeShareMarkdown` 的文件名口径一致）。
 * 薄壳里有 `shareMarkdown` 桥 ⇒ 直接交系统分享面板（壳落盘 cache/share + FileProvider）；
 * 无桥或浏览器直连 ⇒ 保持原下载行为（`shared === null`）。 */
export function downloadShareMarkdown() {
  if (!sharePreviewText) return;
  const filename = shareFileMarkdownName();
  const shared = shareMarkdownText(filename, sharePreviewText);
  if (shared === true) return;
  if (shared === false) {
    toast(t("shell.shareFailed"));
    return;
  }
  const blob = new Blob([sharePreviewText], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

// ---------- 接线（由 dialogs.js#bindDialogs 调一次，app.js 的 wire 顺序不变） ----------

export function bindSelection() {
  const on = (id, handler) => {
    const el = $(id);
    if (el) el.addEventListener("click", handler);
  };
  on("btn-session-select-all", () => selectAllSessions());
  on("btn-session-select-cancel", () => cancelSessionSelection());
  on("btn-session-share-selected", () => {
    shareSelectedSessions().catch((err) => showError(t("selection.shareFailed", { message: err.message })));
  });
  on("btn-session-delete-selected", () => {
    deleteSelectedSessions().catch((err) => showError(t("actions.deleteFailed", { message: err.message })));
  });
  on("btn-turn-select-all", () => selectAllTurns());
  on("btn-turn-select-cancel", () => cancelTurnSelection());
  on("btn-turn-share-selected", () => shareSelectedTurns());
  on("share-preview-copy", async () => {
    const ok = await copyText(sharePreviewText);
    toast(t(ok ? "selection.copied" : "dialogs.copyFailed"));
  });
  on("share-preview-download", () => downloadShareMarkdown());
  on("share-preview-close", () => closeSharePreview());
  on("share-preview", (event) => {
    if (event.target === $("share-preview")) closeSharePreview();
  });
  // 轮次多选：多选态下 #messages 里的单击 = 选中/取消这一轮（捕获阶段拦掉折叠与快捷操作行，
  // 即「多选时单击留给选中语义，不能被折叠抢走」）。
  $("messages")?.addEventListener(
    "click",
    (event) => {
      if (!state.turnSelection) return;
      const rootEl = event.target instanceof Element ? event.target.closest(".msg") : null;
      if (!rootEl) return;
      const item = state.items.find((it) => it?.el === rootEl) ?? null;
      if (!item) return;
      event.preventDefault();
      event.stopPropagation();
      toggleTurnSelection(item);
    },
    true,
  );
  // 历史整屏重画 / 新增条目后补回选中态（renderMessages 重建 .msg 壳，`selected` 类不跟新 DOM 走）。
  if (typeof MutationObserver === "function") {
    const box = $("messages");
    if (box) {
      new MutationObserver(() => {
        if (!state.turnSelection) return;
        syncTurnSelectionMarks();
        syncSelectionUi();
      }).observe(box, { childList: true });
    }
  }
  // Esc 先关分享预览（捕获阶段先于 dialogs 的 Esc 分支，避免顺带关抽屉/菜单）。
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape") return;
      const modal = $("share-preview");
      if (!modal || modal.hidden) return;
      event.stopPropagation();
      closeSharePreview();
    },
    true,
  );
  bindShareCard();
  syncSelectionUi();
}
