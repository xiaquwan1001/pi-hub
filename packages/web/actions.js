// 会话动作：新建 / 分叉 / 回滚（同会话原地换叶）/ 导出 / 分享 / 改名 / 删除 / 压缩，以及由此产生的视图复位。
import { $, HISTORY_PAGE_SIZE, state, store, STORE_KEYS, unstore } from "./state.js";
import { isWideScreen } from "./platform-viewport.js";
import { canShareFiles, hasShellShareFile, shareFailureKey, shareFile } from "./platform-share.js";
import { confirmDialog } from "./confirm-dialog.js";
import { closeModal, openModal, registerModalCloser } from "./modal-focus.js";
import { api, refreshStats, showError, stopLease, stopStream, toast } from "./net.js";
import { applyPeek, closeAttachmentOverlays, loadSessions, openSession, renderDrawer, renderSessionCrumbs, renderSessionTopbar, setSubText } from "./sessions.js";
import { explicitModel, waitForModel } from "./session-model-choice.js";
import { resetSessionModelUi, restoreRewindModel, setModelSelectorsExpanded } from "./session-model-meta.js";
import { autosize, dropDraftAttachments, hideSlash, saveDraft, setStreamingUi, switchDraft } from "./composer.js";
import { clearAgentBadge, reclaimSessionSlot, refreshLiveSettings } from "./panels.js";
import { draftCwdOfKey, draftKeyOf, draftStorageKey } from "./compose.js";
import { firstUserTextFromItems, historyPageQuery, oldestEntryId, sessionTitle } from "./model.js";
import { sessionResumeInfoText } from "./model-format.js";
import { planLiveEntryIds } from "./rewind-pending.js";
import { planRewindEditorFill } from "./rewind-points.js";
import { closeSessionTree } from "./session-tree.js";
import { historyTsFloor } from "./model-view.js";
import { drawProgress, progressInvalidate, renderHistoryMore, renderHistoryPreservingLive, resetUsageView, saveHistoryCache } from "./timeline.js";
import { renderMessages } from "./messages.js";
import { clearFoldMemory } from "./fold-memory.js";
import { refreshRunFoldRow } from "./run-fold.js";
import { endpointPath } from "./protocol-path.js";
import { exportFallbackName, exportMime, openExportFormatMenu } from "./export-menu.js";
import { startSessionSelection } from "./selection.js";
import { serializePinned, togglePinned } from "./pins.js";
import { sessionActionIds } from "./model-actions.js";
import { composerPanelItems } from "./model-composer-panel.js";
import { SETTINGS_STORE_KEYS } from "./model-settings.js";
import { mergeWorkspaceList, parsePathList, serializePathList } from "./workspaces.js";
import { t } from "./i18n.js";
import { shellUiActive } from "./platform-shell.js";
import { copyText } from "./clipboard.js";
import { bindDrawerShortcuts, pickWelcomeCwd } from "./drawer-shortcuts.js"; export { pickWelcomeCwd };
let closeAnchoredMenu, sessionMenuTarget, setSidebarCollapsed, showDrawer, closeDrawer;
/** 由 app.js 装配：把上层模块的函数注入本模块（boot() 之前一定调用过）。 */
export function link(deps) {
  ({
  closeAnchoredMenu,
  sessionMenuTarget,
  setSidebarCollapsed,
  showDrawer,
  closeDrawer,
} = deps);
}
export const COMPOSER_PANEL_ITEM_IDS = Object.freeze(composerPanelItems());
/**
 * 这条消息之前最后一个 user 消息的序号（0 基，即 fork 的 `userIndex`）。
 * **窗口内下标**：`state.items` 只是分页已载入的那一段（`historyRaw`/`historyTotal`），历史没翻全时会比会话内全局下标小；只有 `forkAnchorFor` 在历史完整守卫后才敢调它。
 */
function userIndexFor(item) {
  let index = -1;
  for (const it of state.items) {
    if (it === item) return index;
    if (it.role === "user" && it.messageType !== "custom_message") index += 1;
  }
  return index;
}
/** 分叉锚点的 `item`：user 自带；assistant 项往前找最近一条 user（「从这一轮之后分叉」语义不变）。 */
function forkAnchorItemFor(item) {
  if (!item) return null;
  if (item.role === "user" && item.messageType !== "custom_message") return item;
  const start = state.items.indexOf(item);
  for (let i = start; i >= 0; i -= 1) {
    if (state.items[i]?.role === "user" && state.items[i]?.messageType !== "custom_message") return state.items[i];
  }
  return null;
}
/**
 * 分叉请求体：优先 `{entryId}`；无 `entryId` 只在历史完整时发 `{userIndex}`，否则 toast 拒绝（不发窗口内假下标）。
 * @returns {{entryId:string}|{userIndex:number}|null} null = 已 toast 拒绝，调用方直接 return
 */
function forkAnchorFor(item) {
  const anchored = forkAnchorItemFor(item);
  if (anchored?.entryId) return { entryId: anchored.entryId };
  if (!anchored) {
    toast(t("actions.forkNoUserMessage"));
    return null;
  }
  // `userIndex` 是窗口内计数：历史没翻全就等于一个偏小的假下标
  if (state.historyRaw.length < state.historyTotal) {
    toast(t("actions.forkHistoryIncomplete"));
    return null;
  }
  const userIndex = userIndexFor(anchored);
  if (userIndex < 0) {
    toast(t("actions.forkNoUserMessage"));
    return null;
  }
  return { userIndex };
}

/**
 * 分叉会话（`id` 缺省当前会话；`clone=true` 克隆；非 clone 锚点由 `forkAnchorFor` 定，历史不完整绝不发 `userIndex`）。
 * @returns {Promise<string|null>} 新会话 id（成功）；`null` = 取消/失败（失败已 `showError`）。
 */
export async function forkSession({ id = state.sessionId, item = null, clone = false } = {}) {
  if (!id) return null;
  const body = clone ? { clone: true } : forkAnchorFor(item);
  if (!body) return null; // `forkAnchorFor` 已经把拒绝理由 toast 出去
  try {
    const data = await api(endpointPath("session-fork", { id }), { method: "POST", body });
    if (data?.cancelled) {
      toast(t("actions.forkCancelled"));
      return null;
    }
    // 服务端快照的主键是 `id`（会话行/`/v1/sessions` 同一口径）；`sessionId` 只作老版本的兼容回退。
    const nextId = data?.session?.id ?? data?.session?.sessionId ?? null;
    if (!nextId) {
      toast(t("actions.forkNoSession"));
      return null;
    }
    await loadSessions().catch(() => {});
    if (state.sessionId !== nextId) await openSession(nextId);
    // 非 clone 时服务端回传被分叉的那条 user 文本：回填输入框方便改完重问
    if (!clone && data.text) {
      $("prompt").value = data.text;
      saveDraft(state.draftKey, data.text);
      autosize();
      $("prompt").focus();
    }
    toast(t("actions.forkDone"));
    return nextId;
  } catch (err) {
    showError(t("actions.forkFailed", { message: err.message }));
    return null;
  }
}

/** 等本轮 settle 的等待者（D1；`app.js` 收到 settled/closed/status idle 时调 `notifyStreamSettled` 唤醒）。 */
let streamIdleWaiters = [];
/** 通知本轮已结束/非流式：唤醒 `waitForStreamIdle` 的等待者（app.js 的 settled/closed 分支调用）。 */
export function notifyStreamSettled() {
  if (!streamIdleWaiters.length) return;
  const waiters = streamIdleWaiters;
  streamIdleWaiters = [];
  for (const wake of waiters) wake();
}
/** 等待会话本轮离开流式态（`state.streaming !== true`）；超时返回 false（不永久挂起编辑/回退）。 */
export function waitForStreamIdle({ id = state.sessionId, timeoutMs = 5000 } = {}) {
  if (!id || state.sessionId !== id) return Promise.resolve(false);
  if (state.streaming !== true) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    const wake = () => finish(state.sessionId === id && state.streaming !== true);
    function finish(ok) {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      streamIdleWaiters = streamIdleWaiters.filter((w) => w !== wake);
      resolve(ok);
    }
    timer = setTimeout(() => finish(false), timeoutMs);
    streamIdleWaiters.push(wake);
  });
}
/** D1：流式中先 `POST /v1/sessions/:id/abort` 再等 `settled`/非 streaming；abort 失败/超时返回 false（调用方提示 `REWIND_BUSY_HINT`）。 */
export async function abortRunAndWait({ id = state.sessionId, timeoutMs = 5000 } = {}) {
  if (!id) return false;
  try {
    await api(endpointPath("session-abort", { id }), { method: "POST", body: {} });
  } catch (err) {
    toast(t("composer.stopFailed", { message: err?.message ?? String(err) }));
    return false;
  }
  if (state.sessionId !== id) return false;
  if (state.streaming !== true) return true;
  return waitForStreamIdle({ id, timeoutMs });
}

/**
 * 给 live 用户项补回 entryId（N1）：拉最新 `/history` 由 `planLiveEntryIds` 配回；只改内存项，失败/未命中静默返回 0。
 * @returns {Promise<number>} 本次补上的条目数
 */
export async function reconcileLiveEntryIds({ id = state.sessionId } = {}) {
  const needs = (state.items ?? []).some((it) => it?.role === "user" && it.messageType !== "custom_message" && it.live === true && !it.entryId);
  if (!id || !needs) return 0;
  try {
    const hist = await api(historyPageQuery(id, null, HISTORY_PAGE_SIZE));
    if (state.sessionId !== id) return 0;
    const plan = planLiveEntryIds(state.items, hist?.messages ?? []);
    for (const { item, entryId } of plan) item.entryId = entryId;
    return plan.length;
  } catch {
    return 0;
  }
}

let lastRewindFailure = "", lastRewindOutcomeState = null;
/** 上一次回退失败的服务端原因（空串 = 成功或尚未调用）。 */
export function lastRewindError() { return lastRewindFailure; }
export function lastRewindOutcome() { return lastRewindOutcomeState; }

/**
 * 同会话原地回滚到指定点位（`POST /command {text:"/tree <entryId>"}`）：不新建会话、旧分支保留。
 * 幂等 `unchanged:true` 不重复刷新历史；`fillEditor` 时按 TUI 口径给空 composer 回填被回退原文（不自动发送）。
 * @returns {Promise<string|null>} 成功 = 当前会话 id；`null` = 失败（已 `showError`）。
 */
export async function rewindSessionAt({ id = state.sessionId, entryId = "", fillEditor = false, canSubmit = () => true } = {}) {
  if (!id) return null;
  const anchor = String(entryId ?? "");
  if (!anchor) { showError(t("actions.rewindNoEntryId")); return null; }
  if (!(await waitForModel(id)) || !canSubmit()) return null;
  const selected = explicitModel(id);
  let data = null;
  try {
    data = await api(endpointPath("session-command", { id }), { method: "POST", body: { text: `/tree ${anchor}` } });
    lastRewindFailure = "";
  } catch (err) {
    lastRewindOutcomeState = null;
    lastRewindFailure = err.hint || err.message || "";
    showError(t("actions.rewindFailed", { message: lastRewindFailure }));
    return null;
  }
  const outcome = { unchanged: data?.unchanged === true, text: typeof data?.text === "string" ? data.text : null, warnings: Array.isArray(data?.warnings) ? data.warnings : [] };
  if (state.sessionId !== id) return null;
  lastRewindOutcomeState = outcome;
  setModelSelectorsExpanded(true);
  if (!outcome.unchanged) {
    resetUsageView();
    const restored = !selected || await restoreRewindModel(id, selected);
    if (state.sessionId !== id) return null;
    refreshStats(); // 换叶不换 id；统计不阻塞历史刷新或编辑重发。
    if (!restored) return null;
  }
  if (fillEditor) {
    const fill = planRewindEditorFill({
      currentText: $("prompt")?.value ?? "",
      serverText: outcome.text,
      inlineEditing: (state.items ?? []).some((it) => it?.editing === true),
    });
    if (fill.apply) { $("prompt").value = fill.text; saveDraft(state.draftKey, fill.text); autosize(); }
  }
  if (outcome.unchanged) return id;
  try {
    await refreshHistoryAfterRewind(id);
  } catch (err) {
    outcome.refreshFailed = true; // 确认层不再用成功提示覆盖这个错误。
    toast(t("actions.rewindRefreshFailed", { message: err.message }));
  }
  return state.sessionId === id ? id : null;
}

/** 回滚后按活动路径重拉历史并重画（不换会话）；`keepLive: false` 丢弃本页 SSE 旧分支 live 项。 */
async function refreshHistoryAfterRewind(id) {
  if (state.sessionId !== id) return;
  const hist = await api(historyPageQuery(id, null, HISTORY_PAGE_SIZE));
  if (state.sessionId !== id) return;
  const fresh = hist?.messages ?? [];
  // 回放水位取新历史与丢弃旧历史的最大 ts，重连时丢掉旧分支的未匹配帧。
  const discardedFloor = historyTsFloor((state.items ?? []).filter((it) => it && it.live !== true));
  state.replayFloorMs = Math.max(Number(state.replayFloorMs) || 0, historyTsFloor(fresh), discardedFloor);
  state.historyRaw = fresh;
  state.historyTotal = Number.isFinite(Number(hist?.total)) ? Number(hist.total) : fresh.length;
  state.historyNextBefore = hist?.nextBefore ?? oldestEntryId(fresh);
  state.historyHasMore = state.historyRaw.length < state.historyTotal;
  renderHistoryPreservingLive({ keepLive: false });
  renderHistoryMore();
  saveHistoryCache(id, state.historyRaw);
}

/** 生成导出文件并取回 blob + 文件名（导出与分享共用同一条链路）。`id` 缺省 = 当前会话。 */
async function fetchExport(id = state.sessionId, format = "html") {
  if (!id) throw new Error(t("actions.noSession"));
  const data = await api(endpointPath("session-export", { id }), { method: "POST", body: { format } });
  const res = await fetch(`${endpointPath("files")}?path=${encodeURIComponent(data.path)}`, { credentials: "same-origin" });
  if (!res.ok) throw new Error(t("composer.downloadFailed", { status: res.status }));
  const blob = await res.blob();
  const name = data.path.split("/").pop() || exportFallbackName(format);
  return { blob, name, format };
}

function exportFileType(blob, format) {
  return blob.type || exportMime(format);
}

export function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/** 导出指定会话（缺省 = 当前会话；format = html|md|txt）；服务端 `/export` 走 `requireLive()`（非 live 会话会 spawn pi）。薄壳有 `shareFile` 桥走系统分享/保存面板（E-T7-5：`blob:` 下载被 DownloadListener 拒），无桥保持 blob 下载。 */
export async function exportSession(id = state.sessionId, format = "html") {
  if (!id) return;
  try {
    const { blob, name } = await fetchExport(id, format); const file = new File([blob], name, { type: exportFileType(blob, format) });
    if (!hasShellShareFile()) { downloadBlob(blob, name); toast(t("composer.exported", { file: name })); return; }
    const title = name; const shared = await shareFile(file, t("actions.shareTitle", { title }));
    if (shared.ok) toast(t("shell.shareToSystem")); else showError(t("actions.exportFailed", { message: t(shareFailureKey(shared.reason)) }));
  } catch (err) {
    showError(t("actions.exportFailed", { message: err.message }));
  }
}

/** 分享指定会话（缺省当前会话；format = html|md|txt）：导出文件 → 系统分享（platform-share.js）；不支持 Web Share 就下载。 */
export async function shareSession(id = state.sessionId, format = "html") {
  if (!id) return;
  try {
    const { blob, name } = await fetchExport(id, format);
    const row = state.sessions.find((s) => s.id === id);
    const title = sessionTitle(row ?? (id === state.sessionId ? state.session : null), id === state.sessionId ? firstUserTextFromItems(state.items) : "");
    const file = new File([blob], name, { type: exportFileType(blob, format) });
    if (canShareFiles([file])) {
      // 薄壳桥回 ok:false 时按 reason 给可见失败提示（同一次不重复弹两个错）
      const shared = await shareFile(file, t("actions.shareTitle", { title })); if (!shared.ok) showError(t("actions.shareFailed", { message: t(shareFailureKey(shared.reason)) }));
      return;
    }
    downloadBlob(blob, name);
    toast(t("actions.shareDownloaded"));
  } catch (err) {
    // 用户取消系统分享不算错误
    if (err?.name === "AbortError") return;
    showError(t("actions.shareFailed", { message: err.message }));
  }
}

/** 「新建会话」表单默认收起（`open=false` 收起；`cwd` 预填工作区）；D1=A：主按钮不再带下拉/aria-expanded 语义。 */
export function setNewSessionOpen(open, cwd) {
  const form = $("new-session");
  form.hidden = !open;
  if (!open) return;
  if (cwd) $("new-cwd").value = cwd;
  else if (!$("new-cwd").value) $("new-cwd").value = draftCwdOfKey(state.draftKey) || store(STORE_KEYS.cwd) || state.session?.cwd || "";
  $("new-cwd").focus();
}

/** 点击/聚焦落在「新建会话」开关、展开表单或它打开的文件夹选择器里，不视为移开。 */
function isNewSessionSurface(node) {
  if (!(node instanceof Node)) return false;
  const form = $("new-session");
  const toggle = $("btn-new-session-toggle");
  const picker = $("cwd-picker-modal");
  return Boolean(
    (form && form.contains(node)) ||
    (toggle && toggle.contains(node)) ||
    (picker && !picker.hidden && picker.contains(node)),
  );
}

/** 焦点/点击移出「新建会话」去点其他内容时自动折叠展开项（保留同表单内输入与选择器模态）。 */
function bindNewSessionDismiss() {
  document.addEventListener("pointerdown", (event) => {
    const form = $("new-session");
    if (!form || form.hidden) return;
    if (isNewSessionSurface(event.target)) return;
    setNewSessionOpen(false);
  });
  document.addEventListener("focusout", (event) => {
    const form = $("new-session");
    if (!form || form.hidden) return;
    const next = event.relatedTarget;
    if (!next || isNewSessionSurface(next)) return;
    setNewSessionOpen(false);
  }, true);
}

/** 只把「指定工作区」表单露出来（窄屏先拉抽屉，宽屏折叠态先展开侧栏），不动草稿；失败回退走这里。 */
function showNewSessionForm(cwd) {
  if (isWideScreen()) {
    if (state.sidebarCollapsed) setSidebarCollapsed(false);
  } else showDrawer();
  loadSessions().catch(() => {});
  setNewSessionOpen(true, cwd);
}

/** 新会话表单（开一个新窗口）：露出表单 + 把草稿切到 `n:<cwd>` 这份副本。 */
function openNewSession(cwd) {
  showNewSessionForm(cwd);
  // 新会话窗口有自己的草稿副本（F7）：按表单里实际生效的 cwd 取键（`n:<cwd>`，空 cwd 也有一份）
  switchDraft(draftKeyOf(null, $("new-cwd").value.trim()));
}

/** 新建会话请求在飞（防连点建出两个会话）：表单提交与 ＋ 直达共用这一个开关。 */
let creatingSession = false;

/**
 * 在飞态可见面：＋ 进 pending（`disabled` + `aria-busy`），`<body>` 挂 `creating-session` 让抽屉分组 ＋ 一起变灰
 * （`creatingSession` 守卫仍静默丢第二击；这里补可见反馈，不改守卫语义）。
 */
function setCreateBusy(on) {
  for (const id of ["btn-new", "btn-rail-new"]) {
    const btn = $(id);
    if (!btn) continue;
    btn.disabled = on;
    if (on) btn.setAttribute("aria-busy", "true");
    else btn.removeAttribute("aria-busy");
  }
  document.body.classList.toggle("creating-session", on);
}

/**
 * 新建会话的目录校验（顶部/分组 ＋ 直达 与 抽屉表单提交 共用；只校验目录，不 POST /v1/sessions）。
 * @returns {Promise<string>} 校验通过的工作区路径
 */
export async function prepareNewSession(cwd) {
  if (creatingSession) throw new Error(t("actions.createBusy"));
  creatingSession = true;
  try {
    const check = await api(`${endpointPath("workspace")}?path=${encodeURIComponent(cwd)}`);
    if (!check.exists || !check.isDir) throw new Error(t("actions.cwdNotDir", { cwd }));
    // B-17（U9=web 补）：校验通过的目录记入本地工作区列表（按 path 去重，已隐藏则恢复），
    // 抽屉行由 sessions.js#loadSessions 用 workspaces.js#mergeWorkspaceList 合并且去重。
    const path = check.path;
    const local = parsePathList(store(SETTINGS_STORE_KEYS.localWorkspaces));
    if (!local.includes(path)) store(SETTINGS_STORE_KEYS.localWorkspaces, serializePathList([...local, path]));
    const hidden = parsePathList(store(SETTINGS_STORE_KEYS.hiddenWorkspaces));
    if (hidden.includes(path)) store(SETTINGS_STORE_KEYS.hiddenWorkspaces, serializePathList(hidden.filter((p) => p !== path)));
    state.workspaces = mergeWorkspaceList(state.workspaces, parsePathList(store(SETTINGS_STORE_KEYS.localWorkspaces)), parsePathList(store(SETTINGS_STORE_KEYS.hiddenWorkspaces)));
    return path;
  } finally {
    creatingSession = false;
  }
}

/** 把界面切到「该工作区的新会话草稿窗口」（本地草稿态，不建服务端会话；首次发送由 `composer.js#ensureSession` 建会话）。 */
export function resetNewDraft(cwd) {
  stopStream();
  stopLease();
  closeSessionTree();
  state.sessionId = null;
  resetSessionModelUi({ expanded: true });
  state.items = [];
  state.byKey.clear();
  state.cardByCallId.clear();
  state.historyRaw = [];
  state.historyTotal = 0;
  state.historyNextBefore = null;
  state.historyHasMore = false;
  state.historyLoadingOlder = false;
  state.marks = [];
  state.marksTruncated = false;
  state.marksLoading = false;
  state.marksPending = false;
  state.streaming = false;
  resetUsageView();
  state.claimedFor = null;
  state.replayFloorMs = 0;
  hideSlash();
  clearFoldMemory();
  progressInvalidate();
  store(STORE_KEYS.session, "");
  store(STORE_KEYS.cwd, cwd);
  // 薄壳新会话草稿也是「无消息」：重画以落到欢迎态（旧原生 EmptyState 口径）；浏览器维持原空区。
  if (shellUiActive()) renderMessages();
  else $("messages").textContent = "";
  // 先换草稿键再画顶栏：草稿键 n:<cwd> 是草稿标题（工作区名）的唯一来源（0.88.0 回归修复）。
  switchDraft(draftKeyOf(null, cwd));
  renderSessionTopbar();
  setSubText("");
  renderSessionCrumbs();
  setStreamingUi(false);
  applyPeek(null);
  state.peeking = false;
  drawProgress();
  clearAgentBadge();
  refreshRunFoldRow();
  $("session-actions").hidden = true;
  renderHistoryMore();
  setNewSessionOpen(false);
  closeDrawer();
  renderDrawer();
  $("prompt").focus();
}

/**
 * 顶部 / 分组 ＋ 的入口：目标工作区**已知**就切到该工作区的新会话草稿窗口（不建服务端会话），
 * 不再弹抽屉底部那张「再选一次工作区路径」的表单（早期遗留）。
 * 只有不知道 cwd（还没开会话的空白页）或目录校验失败时，才退回表单让人改路径 / 看错误。
 */
export async function newSessionIn(cwd) {
  const target = typeof cwd === "string" ? cwd.trim() : "";
  if (!target) {
    openNewSession(null);
    return;
  }
  if (creatingSession) return;
  $("new-error").hidden = true;
  setCreateBusy(true);
  try {
    const path = await prepareNewSession(target);
    resetNewDraft(path);
  } catch (err) {
    // 失败回退不切草稿（showNewSessionForm）：用户还在原会话里，打了一半的字不能换键
    showNewSessionForm(target);
    const error = $("new-error");
    error.textContent = t("actions.createFailed", { message: err.message });
    error.hidden = false;
  } finally {
    setCreateBusy(false);
  }
}

/**
 * 删除当前会话（H2：网页补齐安卓已有的删除能力）。`?delete=1` 连会话文件一起删；
 * 被其它活进程持锁时服务端回 409 session_locked —— 这时不删文件，提示用户先关掉那个进程。
 * 删除后回到空态；列表里还有会话就打开最新一条，避免停在一个已不存在的会话上。
 */
/**
 * 删除会话（H2）：`?delete=1` 连会话文件一起删；被其它活进程持锁时服务端回 409 session_locked ——
 * 这时不删文件，提示用户先关掉那个进程（这条路径对非当前会话同样透出）。
 * @param {string} [target] 目标会话 id，缺省 = 当前会话（顶栏 ⋯ 行为不变）。
 * 删非当前会话：只刷新列表，当前会话视图（消息/流/统计）完全不动。
 * 删当前会话：回到空态，列表里还有会话就打开最新一条。
 */
export async function deleteSession(target = state.sessionId) {
  if (!target) return;
  const id = target;
  const label = state.sessions.find((s) => s.id === id)?.name || (id === state.sessionId ? state.session?.name : null) || id.slice(0, 8);
  const ok = await confirmDialog({
    message: t("actions.deleteConfirm", { label }),
    confirmLabel: t("menu.deleteSession"),
    danger: true,
  });
  if (!ok) return;
  let fileDeleted = true;
  try {
    const res = await api(`${endpointPath("session-delete", { id })}?delete=1`, { method: "DELETE", body: {} });
    // `file:false` = 服务端没找到会话文件（只停了 live 会话）：不能说「已删除」，否则用户以为没事，
    // 刷新后它又出现（旧版 3 s 扫描缓存还会让「刚建的会话」走这条假删路径）。
    fileDeleted = res?.file !== false;
    toast(fileDeleted ? t("actions.sessionDeleted") : t("actions.sessionDeletedNoFile"));
  } catch (err) {
    if (err.code === "session_locked") showError(t("error.session_locked"));
    else showError(t("actions.deleteFailed", { message: err.message }));
    return;
  }
  // 会话被删 ⇒ 它那份输入缓冲区（草稿文字 + 附件）也删（与安卓 R6 同口径）：
  // 留着只会在 localStorage / 内存里积垃圾，重启 App 也没有那个会话可切回去。
  unstore(draftStorageKey(id));
  dropDraftAttachments(id);
  // 本地先摘掉这一行/这一组（乐观更新）：服务端删除与随后的 `loadSessions()` 之间不再有
  // 「点了删除但行还挂着」的空窗；`sessionTotal` 同减（`加载更早（40/1200）` 不会长期偏 1）。
  pruneSessionRow(id);
  if (id !== state.sessionId) {
    // 删的不是当前会话：只重拉列表（顺带刷新 /v1/workspaces 计数），不动当前视图
    await loadSessions().catch(() => {});
    renderDrawer();
    return;
  }
  await resetSessionView();
}

/**
 * 从抽屉的本地状态里摘掉一条会话（删除后的乐观更新）：`state.sessions` / 计数 / 工作区组头数字。
 *
 * 为什么需要：服务端删文件 → 客户端 `loadSessions()` 之间隔着一次网络往返，旧口径下这段时间
 * 已删的行（和它所在的工作区组）还在 DOM 里，用户能对「空工作区」继续操作；服务端 3 s 扫描缓存
 * 命中时这一步甚至会把死行原样画回来（现在是服务端失效缓存 + 这里的本地摘除双保险）。
 */
function pruneSessionRow(id) {
  const before = state.sessions.length;
  state.sessions = state.sessions.filter((row) => row?.id !== id);
  if (state.sessions.length !== before) state.sessionTotal = Math.max(0, (state.sessionTotal ?? before) - 1);
  renderDrawer();
}

/** 会话改名输入弹层（替掉 window.prompt）：走 modal-focus 单入口（openModal/closeModal/registerModalCloser），取消/空名返回 null。 */
function promptDialog({ message, value = "" } = {}) {
  const doc = typeof document !== "undefined" ? document : null;
  const id = "prompt-dialog";
  if (!doc || (typeof doc.getElementById === "function" && doc.getElementById(id))) return Promise.resolve(null);
  const root = doc.createElement("section");
  const card = doc.createElement("div");
  const label = doc.createElement("label");
  const form = doc.createElement("form");
  const input = doc.createElement("input");
  const ok = doc.createElement("button");
  const cancel = doc.createElement("button");
  root.className = "modal prompt-dialog";
  root.id = id;
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-label", message);
  card.className = "modal-card prompt-card";
  label.className = "prompt-label";
  label.textContent = message;
  form.className = "settings-origin-form";
  input.type = "text";
  input.className = "prompt-input";
  input.value = String(value ?? "");
  input.setAttribute("aria-label", message);
  ok.type = "submit";
  ok.className = "btn primary";
  ok.textContent = t("uiRequest.ok");
  cancel.type = "reset";
  cancel.className = "btn";
  cancel.textContent = t("common.cancel");
  form.append(input, ok, cancel);
  card.append(label, form);
  root.append(card);
  doc.body?.append(root);
  let finish = null;
  const result = new Promise((resolve) => { finish = resolve; });
  const settle = (name) => {
    const done = finish;
    finish = null;
    if (!done) return;
    closeModal(root);
    root.remove?.();
    done(name);
  };
  form.addEventListener("submit", (event) => { event.preventDefault?.(); settle(input.value.trim() || null); });
  form.addEventListener("reset", (event) => { event.preventDefault?.(); settle(null); });
  input.addEventListener("keydown", (event) => { if (event.key === "Escape") { event.preventDefault?.(); event.stopPropagation?.(); settle(null); } });
  registerModalCloser(id, () => settle(null));
  openModal(root, { opener: doc.activeElement ?? null });
  input.focus?.();
  input.select?.();
  return result;
}
/** 当前会话已不存在（被删）时的视图复位：关流、清消息区，回到最新一条会话或空态。 */
export async function resetSessionView() {
  stopStream();
  stopLease();
  closeSessionTree();
  state.sessionId = null; closeAttachmentOverlays();
  $("session-actions").hidden = sessionActionIds(false).length === 0;
  resetSessionModelUi({ expanded: true });
  state.items = [];
  state.byKey.clear();
  state.cardByCallId.clear();
  state.streaming = false;
  resetUsageView();
  store(STORE_KEYS.session, "");
  $("messages").textContent = "";
  state.peek = null;
  const peekNote = $("peek-note"); if (peekNote) { peekNote.textContent = ""; peekNote.hidden = true; }
  renderSessionTopbar();
  setSubText("");
  renderSessionCrumbs();
  setStreamingUi(false);
  await loadSessions().catch(() => {});
  const next = state.sessions[0];
  if (next) await openSession(next.id).catch(() => {});
  else renderDrawer();
}

/**
 * 重命名指定会话（缺省 = 当前会话）。非当前会话只刷新抽屉，不动顶栏标题。
 */
export async function renameSession(id = state.sessionId) {
  if (!id) return;
  const row = state.sessions.find((s) => s.id === id) ?? (id === state.sessionId ? state.session : null);
  const name = await promptDialog({ message: t("actions.renamePrompt"), value: row?.name ?? "" });
  if (!name) return;
  try {
    const renamed = await api(endpointPath("session-name", { id }), { method: "POST", body: { name } });
    // 改名不改变排序，较早分页中的行不一定在刷新返回的首页里。
    const target = state.sessions.find((s) => s.id === id);
    if (target) target.name = renamed.name;
    if (id === state.sessionId) {
      if (state.session) state.session.name = renamed.name;
      renderSessionTopbar();
    }
    renderDrawer();
    await loadSessions().catch(() => {});
  } catch (err) {
    showError(t("actions.renameFailed", { message: err.message }));
  }
}

/**
 * 压缩指定会话上下文（缺省 = 当前会话）。服务端 `POST /v1/sessions/:id/compact` 走 `requireLive()`：
 * 对非当前会话操作会 spawn 一个 pi 子进程（秒级 + 占锁）。
 */
export async function compactSession(id = state.sessionId) {
  if (!id) return;
  try {
    await api(endpointPath("session-compact", { id }), { method: "POST", body: {} });
    toast(t("actions.compactRequested"));
  } catch (err) {
    showError(t("actions.compactFailed", { message: err.message }));
  }
}

/**
 * 固定 / 取消固定会话（dispatch-r14 W-PIN，对齐安卓 `ViewModel.kt#togglePinSession`）：
 * 有序列表写回 localStorage（新固定追加末尾、幂等 toggle），立刻重画抽屉；不动当前会话/SSE。
 */
export function togglePinSession(id = state.sessionId) {
  if (typeof id !== "string" || !id.trim()) return;
  const next = togglePinned(state.pinnedSessions, id);
  state.pinnedSessions = next;
  store(STORE_KEYS.pinnedSessions, serializePinned(next));
  renderDrawer();
  toast(next.includes(id) ? t("actions.pinned") : t("actions.unpinned"));
}

/** 会话动作：新建表单提交、顶栏直达条、会话行 ⋮ 菜单项、删除会话（由 app.js#wire 调用）。 */
/** 复制指定行或当前会话的恢复命令与标题摘要。 */
export async function copySessionInfo(id = state.sessionId) {
  if (!id) {
    toast(t("actions.copySessionInfoFailed"));
    return;
  }
  const stateData = await api(endpointPath("session-state", { id })).catch(() => null);
  const same = state.sessionId === id;
  const snap = stateData?.state ?? (same ? state.session : null) ?? null;
  const row = state.sessions.find((r) => r?.id === id) ?? null;
  const title = [row?.name, row?.preview, snap?.name, snap?.firstUserText]
    .find((v) => typeof v === "string" && v.trim()) ?? "";
  const text = sessionResumeInfoText({ id, title });
  if (await copyText(text)) toast(t("actions.copySessionInfoDone"));
  else toast(t("actions.copySessionInfoFailed"));
}

export function bindSessionActions() {
  bindNewSessionDismiss();
  bindDrawerShortcuts({ newSessionIn, prepareNewSession, setNewSessionOpen, loadSessions, renderDrawer });
  $("new-session").addEventListener("submit", async (event) => {
    event.preventDefault();
    const cwd = $("new-cwd").value.trim();
    const error = $("new-error");
    error.hidden = true;
    // 与 ＋ 直达同一份在飞态：表单提交时 ＋ 也灰着，两个入口的观感不再一边有反馈一边静默
    setCreateBusy(true);
    try {
      // 指定工作区的新建会话也是本地草稿态（`n:<cwd>` 缓冲区），首次发送才建服务端会话。
      // 模型统一只在输入栏 #model-select 选（不再在新建表单重复一份）。
      const path = await prepareNewSession(cwd);
      resetNewDraft(path);
    } catch (err) {
      error.textContent = t("actions.createFailed", { message: err.message });
      error.hidden = false;
    } finally {
      setCreateBusy(false);
    }
  });
  // 会话行 ⋮ 菜单（W3；web-pin-menu-r1 U2 精简）：只保留**列表级**操作（重命名/删除/回收槽位/多选/固定），
  // 每一项都作用于**该行**会话；顶栏 ⋯ / 会话内入口作用于当前会话。
  $("btn-session-rename").addEventListener("click", async () => {
    const id = sessionMenuTarget();
    closeAnchoredMenu();
    await renameSession(id);
  });
  $("btn-session-delete").addEventListener("click", async () => {
    const id = sessionMenuTarget();
    closeAnchoredMenu();
    await deleteSession(id);
  });
  // 回收槽位（dispatch-r12 U1）：POST session-inactive {inactive:true}（停 live 进程 + 写不活跃标记）
  $("btn-session-inactive").addEventListener("click", async () => {
    const id = sessionMenuTarget();
    closeAnchoredMenu();
    await reclaimSessionSlot(id);
  });
  // D11（dispatch-r14 W-MULTI）：多选（选择会话）= 进入会话多选态并选中该行（全选范围锚到该行工作区）
  $("btn-select-sessions").addEventListener("click", () => {
    const id = sessionMenuTarget();
    closeAnchoredMenu();
    startSessionSelection(id);
  });
  // dispatch-r14 W-PIN：固定会话 / 压缩前历史只读视图
  $("btn-pin-session").addEventListener("click", () => {
    const id = sessionMenuTarget();
    closeAnchoredMenu();
    togglePinSession(id);
  });
  // 会话行 ⋮「复制会话索引信息」：作用于该行会话（非当前会话也可复制），复用顶栏同一份 copySessionInfo(id)。
  $("btn-row-copy-session-info").addEventListener("click", async () => {
    const id = sessionMenuTarget();
    closeAnchoredMenu();
    await copySessionInfo(id);
  });
  // 顶栏 ⋯「压缩上下文」（mobile-menu-r1）：单入口 + confirmDialog 二次确认，确认后才 POST compact。
  $("btn-compact").addEventListener("click", async () => {
    closeAnchoredMenu();
    const ok = await confirmDialog({
      message: t("actions.compactConfirm"),
      confirmLabel: t("topbar.compact"),
    });
    if (!ok) return;
    await compactSession();
    refreshLiveSettings({ force: true });
  });
  // ⋯ 菜单的「导出 / 分享」：先选格式（HTML / Markdown / 纯文本），再走同一条
  // 导出 → 支持系统分享就分享、否则下载；顶栏不再另有「导出」或「分享」两颗重复按钮。
  $("btn-export").addEventListener("click", () => {
    // 先开格式子菜单（openAnchoredPopup 会先量锚点 rect 再关旧 ⋯ 菜单），避免关菜单后锚点隐藏、子菜单跑到左上角。
    openExportFormatMenu($("btn-export"), (format) => shareSession(state.sessionId, format));
    closeAnchoredMenu();
  });
  // 顶栏 ⋯「复制会话索引信息」：默认使用当前会话。
  $("btn-copy-session-info").addEventListener("click", async () => {
    closeAnchoredMenu();
    await copySessionInfo();
  });
  $("btn-delete-session").addEventListener("click", async () => {
    closeAnchoredMenu();
    await deleteSession();
  });
}
