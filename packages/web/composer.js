// 输入区：草稿、附件、发送 / 插队排队、slash 补全、模型与强度选择、扩展 UI 请求的作答框。

import {
  $, COMMAND_TTL_MS, IMAGE_MAX_EDGE, IMAGE_QUALITY, clearQueue, dequeueAll, dropQueuedAttachments,
  queuedAttachmentSnapshot, recordQueuedAttachments, restoreRestoredAttachments, state, store, STORE_KEYS, unstore,
} from "./state.js";
import { ApiError, api, refreshStats, toast } from "./net.js";
import { appendItemEl, removeItem, scrollToBottom } from "./messages.js";
import { applyStats } from "./timeline.js";
import { applyLocalLiveStatus, becomeLive, loadSessions, openSession, renderSessionTopbar } from "./sessions.js";
import { applyThinkingLevel, bindModelCatalogRefresh, changeSessionModel, changeSessionThinking, loadModels, refreshPickerLabels, renderSessionModelMeta, selectSessionModel, setModelSelectorsExpanded, setModelPlaceholder } from "./session-model-meta.js";
export { loadModels, selectSessionModel, setModelPlaceholder };
import {
  attachmentsFor, draftCwdOfKey, draftKeyOf, draftStorageKey, dropAttachmentsKey, EMPTY_ATTACHMENTS, withAttachments,
} from "./compose.js";
import { clearModelChoice, explicitModel, modelChangeFor, rememberModel, switchDraftModel, waitForModel } from "./session-model-choice.js";
import { optimisticUserItem } from "./echo.js";
import { renderDraftAttachments } from "./attachments.js";
// 拖拽/多选附件入口接线（高亮层 + 批量 addDoc 汇总 + 目录拒绝提示）；纯判据在 attach-intake.js。
import { bindAttachInputs } from "./drop-zone.js";
// B-36 批量入列计划 / B-32 草稿上限 / B-35 停止取回：纯函数在模型层叶子（这里只调用）
import { planAttachmentAdds } from "./model-attachments.js";
import { abortPlan } from "./model-queue.js";
import { DRAFTS_INDEX_STORE_KEY, capDraftKeys } from "./model-drafts.js";
import { endpointPath } from "./protocol-path.js";
import { clearPromptMessageId, newIdempotencyKey, promptMessageId } from "./protocol-client.js";
import { t, tError } from "./i18n.js";
import { copyText } from "./clipboard.js";
import { openSessionTree, syncTreeAction } from "./session-tree.js";
import {
  nativeHelpText, nativeModelListText, resolveDefaultModel, slashArgumentCandidates,
  slashCandidates, slashCompletionAt, slashSourceLabel, planSlashSend, statsUsageRows,
} from "./model.js";

// 上行回调（打破 import 环）：上层模块函数由 app.js 在 boot() 前用 link() 注入，调用写法不变。
let loadThinking, downloadBlob, openDrawer, rewindSessionAt;

/** 发送在飞锁（单飞）：连点发送 / 连按 Enter 只让第一个 send() 进入；finally 释放（失败不卡死）。 */
let sendInFlight = false;
/** 进行中的建会话 Promise：并发 ensureSession() 共享同一个 `POST /v1/sessions`。 */
let ensureSessionInFlight = null;
/** 本次草稿建会话的幂等键（同 cwd+model 的失败重试复用；成功后清空）。 */
let sessionCreateAttempt = null;
/** 本次 prompt 的幂等键槽（client-audit 04 E9：同会话+正文+发送方式的失败重试复用；成功后清空）。 */
const promptAttempt = { attempt: null };
/** 由 app.js 装配：把上层模块的函数注入本模块（boot() 之前一定调用过）。 */
export function link(deps) {
  ({ loadThinking, downloadBlob, openDrawer, rewindSessionAt } = deps);
}

/** 写一份文字草稿：空文本 = 删键（与附件表同口径），不改入参（返回新 Map）。 */
function withDraftText(map, key, text) {
  const out = new Map(map);
  if (key && text) out.set(key, text);
  else out.delete(key);
  return out;
}

/** 存一个草稿键的文字：内存表是唯一真源、localStorage 是跨刷新镜像；两份一起写（隐私模式 store 静默失败）。 */
export function saveDraft(key, text) {
  if (!key) return;
  state.draftsByKey = withDraftText(state.draftsByKey, key, text);
  if (text) store(draftStorageKey(key), text);
  else unstore(draftStorageKey(key));
  // B-32/R-5：草稿键索引按 40 条上限裁（超出的最早键连 localStorage 镜像一起丢）
  let listed = [];
  try { listed = JSON.parse(store(DRAFTS_INDEX_STORE_KEY) ?? "[]"); } catch { listed = []; }
  const next = (Array.isArray(listed) ? listed : []).filter((item) => item !== key);
  if (text) next.push(key);
  const { kept, dropped } = capDraftKeys(next);
  for (const stale of dropped) unstore(draftStorageKey(stale));
  store(DRAFTS_INDEX_STORE_KEY, JSON.stringify(kept));
}

/** 读一个草稿键的文字：先内存表，再（首次进页/刷新后）用 localStorage 的镜像把它填回来。 */
function loadDraft(key) {
  if (!key) return "";
  const buffered = state.draftsByKey.get(key);
  if (buffered) return buffered;
  const persisted = store(draftStorageKey(key)) || "";
  if (persisted) state.draftsByKey = withDraftText(state.draftsByKey, key, persisted);
  return persisted;
}

/**
 * 当前键的附件视图（`state.images` / `state.docs`）回写到表里；改附件后统一由 `renderAttachments()` 调一次。
 */
export function saveAttachments(key = state.draftKey) {
  if (!key) return;
  state.attachmentsByKey = withAttachments(state.attachmentsByKey, key, {
    images: state.images,
    docs: state.docs,
  });
}

/** 把表里某个键的附件换成当前视图（切键时调用）：拿到的是副本，改视图不会穿透到表）。 */
function restoreAttachments(key) {
  const entry = attachmentsFor(state.attachmentsByKey, key);
  state.images = [...entry.images];
  state.docs = [...entry.docs];
}

/**
 * 删一个草稿键的整份输入缓冲区（附件+文字，内存表与 localStorage 都清）；沿用旧名供 actions#deleteSession 调用。
 */
export function dropDraftAttachments(key) {
  state.attachmentsByKey = dropAttachmentsKey(state.attachmentsByKey, key);
  saveDraft(key, "");
  if (key === state.draftKey) {
    state.images = [];
    state.docs = [];
    // 当前键就是被删的会话：输入框也得跟着空，否则下一次切会话会把还在框里的旧字又存回去（复活）
    $("prompt").value = "";
    autosize();
    renderAttachments();
  }
}

/**
 * 换草稿副本：先把当前键的**文字 + 附件**落盘，再从内存表（首次进页时用 localStorage 镜像）/附件表载入新键。
 * 切会话 / 开新会话窗口都走这里，所以旧会话的字与文件都不会串到新会话里（与安卓 F7/R6 同口径）。
 */
export function switchDraft(nextKey) {
  const input = $("prompt");
  const previous = state.draftKey;
  const text = input.value;
  if (previous && previous !== nextKey) {
    saveDraft(previous, text);
    saveAttachments(previous);
    invalidateCommands();
  }
  switchDraftModel(previous, nextKey);
  if (!state.sessionId) renderSessionModelMeta();
  state.draftKey = nextKey;
  // 切会话/换草稿键：旧会话的排队条不得带进新会话（dispatch-r11 W4）。
  if (previous !== nextKey) clearQueue();
  let next = loadDraft(nextKey);
  // 同一份新会话缓冲的“搬家”：还没选工作区（`n:`）时先打的字/挂的附件，选好 cwd 后要跟着进
  // `n:<cwd>`，否则用户「先打字、再点仓库组的 ＋」时会整段字看着没了。会话 ↔ 窗口之间从不搬。
  const moved = !next && text && previous === draftKeyOf(null, "") && nextKey.startsWith("n:");
  if (moved) {
    next = text;
    saveDraft(nextKey, text);
    // 搬家后旧键不再留副本：否则下次开「还没选工作区」的窗口会把搬走的那段字又捞出来（与附件同口径，
    // 下面 attachmentsByKey 也 drop 了 previous）。previous===nextKey（`n:` 切 `n:`）时当然不能删。
    if (previous !== nextKey) saveDraft(previous, "");
  }
  if (input.value !== next) input.value = next;
  if (previous !== nextKey) {
    restoreAttachments(nextKey);
    if (moved && !state.images.length && !state.docs.length) {
      const from = attachmentsFor(state.attachmentsByKey, previous);
      if (from.images.length || from.docs.length) {
        state.images = [...from.images];
        state.docs = [...from.docs];
        saveAttachments(nextKey);
        state.attachmentsByKey = dropAttachmentsKey(state.attachmentsByKey, previous);
      }
    }
    renderAttachments();
  }
  hideSlash();
  autosize();
}

/** 执行态 UI（F9）：发送键始终可见可点（跑着也能发=排队），额外多出停止键；只改 `hidden`。 */
export function setStreamingUi(busy) {
  state.streaming = busy;
  syncTreeAction();
  $("btn-send").hidden = false;
  $("btn-stop").hidden = !busy;
}

export { renderUiRequest } from "./ui-request.js";

// ---------- 发送 / 附件 ----------

/** 执行中发送方式（r11-boot-steer 契约 B）：`steer` 立即插队（默认）/ `followUp` 等这轮说完；坏值按 steer。 */
export function normalizeStreamingSendMode(value) {
  return value === "followUp" ? "followUp" : "steer";
}

/** 把当前发送方式画到发送键左边的切换键上（文案与 aria-label 一起改，读屏可读）。 */
export function renderSendMode() {
  const steer = state.streamingSendMode !== "followUp";
  const mode = steer ? t("composer.steer") : t("composer.queue");
  const other = steer ? t("composer.queue") : t("composer.steer");
  const btn = $("btn-send-mode"); btn.dataset.mode = steer ? "steer" : "followUp";
  btn.textContent = steer ? t("composer.sendModeSteer") : t("composer.sendModeQueue");
  btn.setAttribute("aria-label", t("composer.sendModeAria", { mode }));
  btn.title = t("composer.sendModeTitle", { mode, other });
}

export function toggleSendMode() {
  state.streamingSendMode = state.streamingSendMode === "followUp" ? "steer" : "followUp";
  store(STORE_KEYS.streamingSendMode, state.streamingSendMode);
  renderSendMode();
}

export function autosize() {
  const el = $("prompt");
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, window.innerHeight * 0.4)}px`;
}

/** 输入区附件视图 → 统一卡片清单（图片本地 data URL 在前、文档路径在后；顺序与发送/尾注一致）。 */
function draftAttachmentList() {
  return [
    ...state.images.map((img, index) => ({
      name: t("composer.imageName", { index: index + 1 }),
      path: null,
      src: `data:${img.mimeType};base64,${img.data}`,
    })),
    ...state.docs.map((doc) => ({ name: doc.name, path: doc.path })),
  ];
}

/**
 * 重画输入区附件卡片（dispatch-r13 U2）：渲染/点击/移除全部走 `attachments.js#renderDraftAttachments`，
 * 与行内编辑框共用同一入口（图片点开全屏查看器、文档点开右侧预览面板，✕ 从视图里移除）。
 */
export function renderAttachments() {
  // 视图是当前键的唯一真源：每次重画前先回写表（空视图 = 删键），切键/发送/删除后都靠这一手。
  saveAttachments();
  renderDraftAttachments($("attachments"), draftAttachmentList(), {
    onRemove: (index) => {
      if (index < state.images.length) state.images.splice(index, 1);
      else state.docs.splice(index - state.images.length, 1);
      renderAttachments();
    },
  });
}

/** 浏览器端压图：长边 1568 / JPEG 0.82，和手机客户端一致。 */
async function compressImage(file) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, IMAGE_MAX_EDGE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  const dataUrl = canvas.toDataURL("image/jpeg", IMAGE_QUALITY);
  return { type: "image", mimeType: "image/jpeg", data: dataUrl.slice(dataUrl.indexOf(",") + 1) };
}

/** B-36 候选：分类由入口定（图片 true / 文档 false），不按扩展名猜。 */
function attachCandidate(file, isImage) { return { isImage, size: file?.size, name: file?.name ?? "" }; }

async function uploadDocFile(file) {
  try {
    const payload = await api(`${endpointPath("upload")}?name=${encodeURIComponent(file.name)}`, {
      method: "POST", raw: true, contentType: file.type || "application/octet-stream", body: await file.arrayBuffer(),
    });
    state.docs.push({ name: payload.name ?? file.name, path: payload.path });
    renderAttachments();
    return { ok: true, name: payload.name ?? file.name };
  } catch (err) {
    return { ok: false, name: file.name, reason: "composer.uploadFailed", message: tError(err) };
  }
}

export async function addImages(fileList) {
  // B-36：每批一次 planAttachmentAdds（跳过被拒继续、按选择顺序、首错仅渲染层本地化）
  const files = Array.from(fileList ?? []);
  const candidates = files.map((file) => attachCandidate(file, true));
  const plan = planAttachmentAdds(state.images.length, state.images.length + state.docs.length, candidates);
  if (plan.error) toast(t(plan.error, { name: candidates[plan.rejected[0].index]?.name ?? "" }));
  for (const index of plan.accepted) {
    try { state.images.push(await compressImage(files[index])); }
    catch (err) { toast(t("composer.imageFailed", { message: tError(err) })); }
  }
  renderAttachments();
  return plan;
}

export async function addDoc(file) {
  // B-36 单文件入口：同一纯函数预检；返回结果对象（批量入口 addDocsBatch 统一汇总提示）
  const plan = planAttachmentAdds(state.images.length, state.images.length + state.docs.length, [attachCandidate(file, false)]);
  const reject = plan.error;
  if (reject) return { ok: false, name: file.name, reason: reject };
  return uploadDocFile(file);
}

export async function addDocs(fileList) {
  // B-36 批量文档入口：一次计划 → accepted 顺序上传（失败不吞其余）→ 首错 key 本地化一次 toast
  const files = Array.from(fileList ?? []);
  const plan = planAttachmentAdds(state.images.length, state.images.length + state.docs.length, files.map((file) => attachCandidate(file, false)));
  if (plan.error) toast(t(plan.error, { name: files[plan.rejected[0].index]?.name ?? "" }));
  for (const index of plan.accepted) {
    const outcome = await uploadDocFile(files[index]);
    if (!outcome.ok) toast(t(outcome.reason, { name: outcome.name, message: outcome.message }));
  }
  return plan;
}

export async function ensureSession() {
  if (state.sessionId) return state.sessionId;
  if (ensureSessionInFlight) return ensureSessionInFlight;
  // 草稿窗口 cwd 取本标签页内存草稿键 `n:<cwd>`；localStorage 仅兜底（配额满/多标签覆盖时不能拿旧工作区）。
  const cwd = draftCwdOfKey(state.draftKey) || store(STORE_KEYS.cwd) || state.session?.cwd || "";
  if (!cwd) {
    openDrawer();
    toast(t("composer.noWorkspace"));
    throw new ApiError(400, "no_workspace", t("composer.noSession"));
  }
  const body = { cwd };
  const pending = String(state.pendingModel ?? "").trim();
  if (pending) body.model = pending;
  const pendingLevel = state.pendingLevel;
  if (pendingLevel && state.supportsSessionDefaults) body.thinkingLevel = pendingLevel;
  const signature = JSON.stringify([cwd, pending, pendingLevel]);
  if (!sessionCreateAttempt || sessionCreateAttempt.signature !== signature) {
    sessionCreateAttempt = { signature, key: newIdempotencyKey("web-create") };
  }
  body.clientRequestId = sessionCreateAttempt.key;
  const run = (async () => {
    const data = await api(endpointPath("sessions-create"), { method: "POST", body });
    if (pendingLevel && !body.thinkingLevel) {
      await api(endpointPath("session-thinking-set", { id: data.session.id }), {
        method: "POST", body: { level: pendingLevel },
      });
    }
    state.pendingModel = "";
    state.pendingLevel = "";
    sessionCreateAttempt = null;
    await openSession(data.session.id);
    return data.session.id;
  })();
  let promise;
  promise = run.finally(() => {
    if (ensureSessionInFlight === promise) ensureSessionInFlight = null;
  });
  ensureSessionInFlight = promise;
  return promise;
}

export async function send() {
  const input = $("prompt");
  const text = input.value.trim();
  if (!text && !state.images.length && !state.docs.length) return;
  if (sendInFlight) return;
  sendInFlight = true;
  try {
    // 加载命令表前记住发送来源。未建会话的工作区都没有 id，要靠草稿键区分。
    const { sessionId: sourceId, draftKey: sentDraftKey } = state;
    const switching = modelChangeFor(sourceId);
    // 斜杠命令（D22 §3.2）：在「建会话 / 加乐观气泡」之前按命令表分流；带图/附件不当命令（不发命令请求）。
    const hasAttachments = state.images.length > 0 || state.docs.length > 0;
    if (!hasAttachments && text === "/tree") {
      if (!sourceId) return openSessionTree();
      input.value = ""; saveDraft(sentDraftKey, ""); hideSlash(); autosize();
      return openSessionTree();
    }
    const slashPlan = text && !hasAttachments ? planSlashSend(text, await loadCommands()) : planSlashSend(text, [], { hasAttachments });
    if (!(await waitForModel(sourceId, switching))) return;
    if (state.sessionId !== sourceId || state.draftKey !== sentDraftKey) return;
    if (slashPlan.action !== "prompt") {
      await runNativeSlash(slashPlan.route, input, slashPlan.text);
      return;
    }
    // 附件先抓一份快照：`ensureSession()` 新建会话时会 `switchDraft`（视图换成新键那份），
    // 之后 body 与失败回滚都要用「写字/挂文件时那份」，不能读已经被换掉的视图。
    const images = state.images.slice();
    const docs = state.docs.slice();
    let finalText = text;
    for (const doc of docs) {
      finalText += `${finalText ? "\n\n" : ""}${t("composer.attachmentRef", { path: doc.path })}`;
    }
    let echoItem = null;
    try {
      const id = await ensureSession();
      input.value = "";
      saveDraft(sentDraftKey, "");
      saveDraft(state.draftKey, "");
      hideSlash();
      autosize();
      // 用户自己发言 = 唯一无条件跟随的时机（F8）：强制贴底并滚到底，焦点回输入框（F7）
      state.pinned = true;
      scrollToBottom();
      input.focus();
      const body = { text: finalText };
      if (images.length) body.images = images;
      // 乐观气泡（attach-echo-r1）：本机这句话立刻上屏，不等服务端回显；`pending` 让后来的
      // `user_message` 认领它（attach 的 tail ≤500 ms、spawn 的即时回显走同一条去重通路，见 web/echo.js）。
      // 同时带本地附件清单（attachment-cross-client-visibility-r1 方案 A）：图片用输入区 dataURL 缩略图
      // （path:null，服务端不回传 base64），文档用已上传 path；回显确认/刷新后由服务端 path 接管。
      const optimisticAttachments = [
        ...images.map((img, index) => ({ type: "image", name: t("composer.imageName", { index: index + 1 }), src: `data:${img.mimeType};base64,${img.data}`, path: null })),
        ...docs.map((doc) => ({ type: "doc", name: doc.name, path: doc.path })),
      ];
      echoItem = optimisticUserItem(finalText, undefined, optimisticAttachments, id);
      state.items.push(echoItem);
      appendItemEl(echoItem);
      renderSessionTopbar();
      // F9 + r11 契约 B：执行中发送必须显式声明语义（服务端 readStreamingBehavior 只认 steer/followUp，
      // 不传就会被 pi 以 409 prompt_rejected 拒掉，W-VERIFY 实测）。默认插队，只显式「排队」时才用 followUp。
      if (state.streaming) {
        if (state.streamingSendMode === "followUp") body.streamingBehavior = "followUp";
        else body.streamingBehavior = "steer";
      }
      // E9：每条新消息一个 clientMessageId；失败重试复用同 id，成功清除（服务端短窗幂等）。
      const promptKey = promptMessageId(promptAttempt, `${id}\n${finalText}\n${body.streamingBehavior ?? ""}`);
      body.clientMessageId = promptKey;
      const selected = explicitModel(id);
      // 回显先于 POST 失败到达：已投递，仍须清理幂等键和附件；不推断队列、接管或流式状态。
      const data = await api(endpointPath("session-prompt", { id }), { method: "POST", body }).catch((err) => {
        if (echoItem.pending !== false) throw err;
        return null;
      });
      clearModelChoice(selected);
      clearPromptMessageId(promptAttempt, promptKey);
      // 队列帧只带文本，先按发送会话登记；即使等回包时已切走，也能撤回并编辑附件。
      if (data?.disposition === "queued") recordQueuedAttachments(id, { text: finalText, images, docs });
      // 真的发出去才清附件（失败路径要原样还回去）：写字时那个键 + 现在这个键都清，
      // 因为 ensureSession 新建会话时键会从 `n:<cwd>` 换成新会话 id（两边都不能残留）。
      state.attachmentsByKey = dropAttachmentsKey(state.attachmentsByKey, sentDraftKey);
      if (state.sessionId !== id) return; // 不能清新会话附件或切回旧草稿。
      setModelSelectorsExpanded(false);
      state.attachmentsByKey = dropAttachmentsKey(state.attachmentsByKey, state.draftKey);
      state.images = [];
      state.docs = [];
      renderAttachments();
      // 新会话窗口（`n:<cwd>`）发出第一条：草稿键归到这条会话 id，后续跟聊草稿按会话存，
      // 不再写回新会话缓冲区（`n:<cwd>` 此刻已清空，下次「新建会话」仍从空开始）。
      // 不调 switchDraft：那会 clearQueue()，把其它排队条误清。
      const homeDraftKey = draftKeyOf(id, null);
      if (state.draftKey !== homeDraftKey) state.draftKey = homeDraftKey;
      if (!data) return;
      // 执行中发送（F9 + r11 契约 B）：服务端按上面声明的方式插队/排队，UI 只提示一句，不改 streaming 也不清流
      if (data?.disposition === "queued") {
        // queued：这句话还在服务端队列里（pi 直到真正执行才发 user_message），只在上方排队条展示；
        // 对话区不能把「尚未发出」的它当已发送气泡留着（真正执行时服务端会发 user_message 再落气泡）。
        if (echoItem) {
          if (echoItem.pending !== false) removeItem(echoItem);
          echoItem = null;
        }
        toast(t("composer.queued"));
      }
      // 只读会话里发送 = 自己接管（peek-mode-r1）：服务端把 owner 指针升级成 owner 并回 claimed，
      // 本端从此是实时方（becomeLive 已有流时只收提示行，不重连）。
      // 真冲突是 409 session_locked，走 catch。服务端对每条成功 prompt 都回 `claimed:true`，
      // 所以「已接管」只在**本来就只读**（state.peeking，这次没连流）时弹一次；
      // 否则正常实时会话、或桌面 attach 的会话都会每发一条都弹一次假提示。
      if (data?.claimed === true) {
        if (state.peeking) toast(t("composer.claimed"));
        becomeLive();
      }
      setStreamingUi(true);
      // 本端刚发出 prompt（流式开始的本地信号）：立刻驱动工作区组头蓝转圈，不等服务端 status/整表重拉。
      applyLocalLiveStatus({ id: state.sessionId, status: "running", streaming: true, compacting: false });
    } catch (err) {
      if (echoItem?.pending !== false) {
        if (echoItem) removeItem(echoItem);
        input.value = text; saveDraft(state.draftKey, text);
        state.images = images;
        state.docs = docs;
        renderAttachments();
        toast(t("composer.sendFailed", { message: tError(err) }));
      }
    }
  } finally {
    sendInFlight = false;
  }
}

/** 执行内置命令（native-slash-r1 §1.3）：unsupported 只 toast / 无会话提示先新建 / supported 走 `/command`。 */
async function runNativeSlash(route, input, rawText = input.value.trim()) {
  const parsed = route.parsed;
  const name = parsed.cmd.name;
  if (route.kind === "unsupported") {
    toast(parsed.cmd.hint || t("composer.nativeUnsupported", { name }));
    return;
  }
  if (parsed.cmd.source === "builtin" && name === "help") {
    // 本地渲染缓存的命令表，不必为了一个目录去拉起 pi
    toast(nativeHelpText(state.commands ?? []));
    return;
  }
  if (!state.sessionId) {
    toast(t("composer.nativeNeedSession", { name }));
    return;
  }
  const text = rawText;
  const sentDraftKey = state.draftKey;
  try {
    // 手输 /tree 也走回退入口；回包的 text 是被撤回的原文，不是 /copy 的剪贴板内容。
    const tree = parsed.cmd.source === "builtin" && name === "tree";
    const result = tree
      ? await rewindSessionAt({ entryId: parsed.args })
      : await api(endpointPath("session-command", { id: state.sessionId }), { method: "POST", body: { text } });
    if (state.draftKey !== sentDraftKey || (tree && !result)) return;
    input.value = "";
    saveDraft(sentDraftKey, "");
    saveDraft(state.draftKey, "");
    hideSlash();
    autosize();
    input.focus();
    if (!tree) await applyNativeResult(result, name);
  } catch (err) {
    // 400 的 code/hint 是契约（unsupported/invalid args）；hint 优于服务端 message
    toast(t("composer.nativeFailed", { name, message: err.hint || tError(err) }));
  }
}

/** 命令结果落地：text→剪贴板 / session→打开新会话 / path→下载 / stats→用量条 / 其余 toast。 */
async function applyNativeResult(result, name) {
  if (!result) return;
  const command = result.command || name;
  if (typeof result.text === "string" && result.text) {
    const ok = await copyText(result.text);
    toast(ok ? result.message || t("composer.copiedLast") : t("composer.copyFailed"));
    return;
  }
  if (result.session?.id || result.session?.sessionId) {
    const newId = result.session.id ?? result.session.sessionId;
    await loadSessions().catch(() => {});
    await openSession(newId);
    toast(result.message || t("composer.newSession"));
    return;
  }
  if (result.path) {
    // /export：文件已经在服务端落盘，走现有 /v1/files 下载链路
    const res = await fetch(`${endpointPath("files")}?path=${encodeURIComponent(result.path)}`, { credentials: "same-origin" });
    if (!res.ok) throw new Error(t("composer.downloadFailed", { status: res.status }));
    const fileName = result.path.split("/").pop() || "session.html";
    downloadBlob(await res.blob(), fileName);
    toast(result.message || t("composer.exported", { file: fileName }));
    return;
  }
  if (result.stats) {
    applyStats(result.stats);
    toast(result.message || statsUsageRows(result.stats).map(([k, v]) => `${k} ${v}`).join(" · ") || t("composer.statsUpdated"));
    return;
  }
  if (command === "model" || command === "thinking" || command === "name") {
    await refreshAfterNativeStateChange(command, result);
    return;
  }
  toast(result.message || t("composer.commandDone", { command }));
}

/** /model /thinking /name 改了会话状态：刷新选择器、标题、用量（都是现有函数，不新增状态源）。 */
async function refreshAfterNativeStateChange(command, result) {
  if (command === "name" && result.name) {
    if (state.session) state.session.name = result.name;
    renderSessionTopbar();
  }
  // 无参 `/model`：服务端回当前模型 + `list`（可选清单）；只 toast「当前模型 X」等于把清单丢了（V-2）。
  if (command === "model" && result.model) {
    const [provider, ...parts] = result.model.split("/");
    if (provider && parts.length) rememberModel(state.sessionId, provider, parts.join("/"));
    const select = $("model-select");
    if (![...select.options].some((o) => o.value === result.model)) {
      select.append(new Option(result.model, result.model));
    }
    select.value = result.model;
  }
  // /state 带回模型别名、标题与推理强度：一次刷新覆盖三处展示
  await loadThinking(state.sessionId).catch(() => {});
  await refreshStats();
  loadSessions().catch(() => {});
  const modelList = command === "model" && !result.model ? result.list : null;
  toast(Array.isArray(modelList) && modelList.length ? nativeModelListText(result.message, modelList) : result.message || t("composer.updated"));
}

/**
 * 停止发送（B-35/R2-28，修 X8 假绿）：**先** `POST /queue/clear` 退队列 → `abortPlan`（复用 B-4 `dequeuePlan`）把队列文本排在草稿前回填输入区 → **再** `POST /session-abort`；clear 失败降级（`degraded`）仍继续 abort，不把停止搭进去。
 * 排队快照必须在 await 之前拍：clear 的权威空队列帧（SSE）先于 HTTP 响应到达时 `state.queue` 已被 `applyQueueFrame` 清空，await 后再读会让 `abortPlan` 看到空队列（count=0）⇒ 暂存排队文本不回填、直接丢失。
 */
export async function stop() {
  const input = $("prompt");
  const queued = { steering: [...(state.queue?.steering ?? [])], followUp: [...(state.queue?.followUp ?? [])] };
  const records = queuedAttachmentSnapshot(state.sessionId);
  let clearOk = true;
  try {
    await api(endpointPath("session-queue-clear", { id: state.sessionId }), { method: "POST", body: {} });
  } catch {
    clearOk = false;
  }
  const plan = abortPlan(queued, { currentText: input?.value ?? "", clearOk, records });
  if (clearOk) {
    clearQueue();
    dropQueuedAttachments(state.sessionId, records.map((record) => record.text));
  }
  if (input && plan.count > 0) {
    input.value = plan.text;
    restoreRestoredAttachments(plan);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  try {
    await api(endpointPath("session-abort", { id: state.sessionId }), { method: "POST", body: {} });
  } catch (err) {
    toast(t("composer.stopFailed", { message: tError(err) }));
  }
}

// ---------- slash 命令补全（GET /v1/commands）----------
// 同一个命令表只拉一次；切换目标后，旧请求既不能回填缓存，也不能清掉新请求。
let pendingCommands = null;
export function invalidateCommands() {
  pendingCommands = null;
  state.commands = null;
  state.commandsAt = 0;
  unstore(STORE_KEYS.commands);
  hideSlash();
}

function commandsFresh(at) {
  const age = Date.now() - at;
  return Number.isFinite(at) && at > 0 && age >= 0 && age < COMMAND_TTL_MS;
}

export async function loadCommands() {
  if (state.commands && commandsFresh(state.commandsAt)) return state.commands;
  if (pendingCommands) return pendingCommands;
  try {
    const cached = JSON.parse(store(STORE_KEYS.commands));
    if (commandsFresh(cached?.at) && Array.isArray(cached.items)) {
      state.commandsAt = cached.at;
      state.commands = cached.items;
      return state.commands;
    }
  } catch { /* 坏缓存当作没有 */ }
  state.commands = null;
  const request = api(endpointPath("commands")).then((data) => {
    if (!Array.isArray(data?.commands)) return [];
    if (pendingCommands === request) {
      state.commands = data.commands;
      state.commandsAt = Date.now();
      store(STORE_KEYS.commands, JSON.stringify({ at: state.commandsAt, items: state.commands }));
    }
    return data.commands;
  }).catch(() => []).finally(() => {
    if (pendingCommands === request) pendingCommands = null;
  });
  pendingCommands = request;
  return request;
}

export function hideSlash() {
  state.slash = { open: false, items: [], active: 0, from: -1, to: -1 };
  const box = $("slash");
  if (box) { box.hidden = true; box.textContent = ""; }
  const ta = $("prompt"); ta?.setAttribute("aria-expanded", "false"); ta?.removeAttribute?.("aria-activedescendant");
}

/** 光标前的 `/token`（命令名）或 `/命令 参数前缀`（子命令）→ 候选列表；行首/空白后 `/` 才触发。 */
export function updateSlash() {
  const ta = $("prompt");
  const pos = ta.selectionStart ?? ta.value.length;
  if ((!state.commands || !commandsFresh(state.commandsAt)) && ta.value.includes("/")) {
    hideSlash();
    const pendingSlash = state.slash;
    loadCommands().then((rows) => {
      if (rows.length && rows === state.commands && state.slash === pendingSlash && document.activeElement === ta) updateSlash();
    });
    return;
  }
  const all = state.commands ?? [];
  if (!all.length) return hideSlash();
  const ctx = slashCompletionAt(ta.value, pos, all);
  if (!ctx) return hideSlash();
  // 命令候选 / 子命令候选：只列可执行项（unsupported 的 builtin 不占候选位）
  const items = ctx.kind === "argument" ? slashArgumentCandidates(ctx.cmd, ctx.prefix) : slashCandidates(all, ctx.needle);
  if (!items.length) return hideSlash();
  renderSlash(items, ctx.from, ctx.to);
}

function renderSlash(items, from, to) {
  const box = $("slash");
  box.textContent = "";
  state.slash = { open: true, items, active: 0, from, to };
  items.forEach((cmd, index) => {
    const row = document.createElement("div");
    row.className = `slash-item${index === 0 ? " active" : ""}`;
    row.id = `slash-item-${index}`; row.setAttribute("role", "option"); row.setAttribute("aria-selected", index === 0 ? "true" : "false");
    row.dataset.index = String(index);
    const name = document.createElement("span");
    name.className = "slash-name";
    name.textContent = cmd?.kind === "argument" ? `/${cmd.command} ${cmd.value}` : `/${String(cmd?.name ?? "").replace(/^\//, "")}`;
    const src = document.createElement("span");
    src.className = "slash-src";
    src.textContent = slashSourceLabel(cmd?.source);
    const desc = document.createElement("span");
    desc.className = "slash-desc";
    desc.textContent = cmd?.description ?? "";
    row.append(name, src, desc);
    // pointerdown 而不是 click：click 前 textarea 会先失焦，选区就没了（W7：统一 Pointer Events）
    row.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      applySlash(index);
    });
    box.append(row);
  });
  box.hidden = false;
  const ta = $("prompt"); ta?.setAttribute("aria-expanded", "true"); ta?.setAttribute("aria-activedescendant", "slash-item-0");
}

export function moveSlash(delta) {
  const s = state.slash;
  if (!s.open || !s.items.length) return;
  s.active = (s.active + delta + s.items.length) % s.items.length;
  const rows = $("slash").children;
  for (let i = 0; i < rows.length; i += 1) { rows[i].classList.toggle("active", i === s.active); rows[i].setAttribute("aria-selected", i === s.active ? "true" : "false"); }
  $("prompt")?.setAttribute("aria-activedescendant", `slash-item-${s.active}`);
}

export function applySlash(index) {
  const s = state.slash;
  const cmd = s.items[index ?? s.active];
  if (!cmd) return;
  const ta = $("prompt");
  const inserted = cmd.kind === "argument" ? `${cmd.value} ` : `/${String(cmd.name ?? "").replace(/^\//, "")} `;
  ta.value = ta.value.slice(0, s.from) + inserted + ta.value.slice(s.to);
  const caret = s.from + inserted.length;
  ta.setSelectionRange(caret, caret);
  hideSlash();
  autosize();
  ta.focus();
}

/** 输入区：草稿边打边存、命令补全导航、发送/停止/发送方式、附件、模型与强度（由 app.js#wire 调用）。 */
export function bindComposer() {
  $("prompt").addEventListener("input", () => {
    autosize();
    updateSlash();
    // 边打边存：切会话/刷新都不丢（F7）；隐私模式下 saveDraft 静默失败
    saveDraft(state.draftKey, $("prompt").value);
  });
  $("prompt").addEventListener("blur", hideSlash);
  $("prompt").addEventListener("keydown", (event) => {
    // 选词时按键交给输入法；部分浏览器确认候选时 isComposing 已复位，只剩 229。
    if (event.isComposing || event.keyCode === 229) return;
    // Alt+↑（TUI `alt+up`）：取回全部排队消息并拼在草稿之前（dispatch-r11 W4）。
    if (event.altKey && event.key === "ArrowUp") {
      event.preventDefault();
      dequeueAll();
      return;
    }
    // 命令补全浮层打开时优先吞掉导航键（不能把 Enter 当发送）
    if (state.slash.open) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        moveSlash(event.key === "ArrowDown" ? 1 : -1);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        applySlash();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        hideSlash();
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      send();
    }
  });
  $("btn-send").addEventListener("click", send);
  $("btn-stop").addEventListener("click", stop);
  $("btn-send-mode").addEventListener("click", toggleSendMode);
  renderSendMode();
  // 附件入口（图片/文档多选 + 全页面拖拽）总装在 drop-zone.js：本模块只提供 addImages/addDoc 两个入口。
  bindAttachInputs({ addImages, addDoc });
  bindModelCatalogRefresh();
  $("model-select").addEventListener("change", (event) => {
    const raw = event.target.value;
    if (!raw) {
      if (!state.sessionId) return changeSessionModel({ provider: "", modelId: "" });
      const defaultModel = resolveDefaultModel(state.defaultModel, state.models);
      if (!defaultModel?.provider || !defaultModel?.id) {
        renderSessionModelMeta();
        return false;
      }
      return changeSessionModel({
        provider: defaultModel.provider, modelId: defaultModel.id,
        onChanged: (id) => loadThinking?.(id).catch(() => {}),
      });
    }
    const [provider, ...rest] = raw.split("/");
    const modelId = rest.join("/");
    return changeSessionModel({ provider, modelId, onChanged: (id) => loadThinking?.(id).catch(() => {}) });
  });
  $("thinking-select").addEventListener("change", (event) => {
    const raw = event.target.value;
    if (!state.sessionId) {
      state.pendingLevel = raw;
      renderSessionModelMeta();
      return true;
    }
    const level = raw || state.defaultLevel || "";
    if (!level) {
      applyThinkingLevel(state.level);
      return false;
    }
    return changeSessionThinking(level);
  });
}
