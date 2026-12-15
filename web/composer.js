// 输入区：草稿、附件、发送 / 插队排队、slash 补全、模型与强度选择、扩展 UI 请求的作答框。

import {
  $,
  COMMAND_TTL_MS,
  IMAGE_MAX_EDGE,
  IMAGE_QUALITY,
  clearQueue,
  dequeueAll,
  recordQueuedAttachments,
  state,
  store,
  STORE_KEYS,
  unstore,
} from "./state.js";
import { api, refreshStats, showError, toast } from "./net.js";
import { appendItemEl, removeItem, scrollToBottom } from "./messages.js";
import { applyStats } from "./timeline.js";
import { becomeLive, loadSessions, openSession, setSubText } from "./sessions.js";
import {
  attachmentsFor,
  draftKeyOf,
  draftStorageKey,
  dropAttachmentsKey,
  EMPTY_ATTACHMENTS,
  withAttachments,
} from "./compose.js";
import { optimisticUserItem } from "./echo.js";
import { applyRewindBeforeSend, syncPendingRewind } from "./rewind-pending.js";
import {
  matchModelValue,
  nativeHelpText,
  nativeModelListText,
  nativeSlashRoute,
  slashArgumentCandidates,
  slashCandidates,
  slashCompletionAt,
  slashSourceLabel,
  statsUsageRows,
} from "./model.js";

// 上行回调（打破 import 环）：这些函数住在更上层的模块里，静态 import 会成环，
// 改由 app.js 在 boot() 之前用 link() 注入；模块内的调用写法与普通函数完全一致。
let loadThinking, downloadBlob, openDrawer;

/** 由 app.js 装配：把上层模块的函数注入本模块（boot() 之前一定调用过）。 */
export function link(deps) {
  ({ loadThinking, downloadBlob, openDrawer } = deps);
}

/** 写一份文字草稿：空文本 = 删键（与附件表同口径），不改入参（返回新 Map）。 */
function withDraftText(map, key, text) {
  const out = new Map(map);
  if (key && text) out.set(key, text);
  else out.delete(key);
  return out;
}

/**
 * 存一个草稿键的文字：**内存表是唯一真源**（切会话只读它），localStorage 只是跨刷新镜像。
 * 两份必须一起写：只写 localStorage 的话，存储不可用（隐私模式 / 站点数据被禁 / 配额满）时
 * 它在 `store()` 里静默失败，切走再切回来文字就整段没了 —— 而附件（`attachmentsByKey`，内存）还在。
 */
export function saveDraft(key, text) {
  if (!key) return;
  state.draftsByKey = withDraftText(state.draftsByKey, key, text);
  if (text) store(draftStorageKey(key), text);
  else unstore(draftStorageKey(key));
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
 * 当前键的附件视图（`state.images` / `state.docs`）回写到表里。
 * 所有改附件的地方最后都会 `renderAttachments()`，那里统一调一次，不散落。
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
 * 删一个草稿键的整份输入缓冲区：附件 + 文字（内存表与 localStorage 两份都清）。
 * 删会话时用；函数名沿用早先只管附件时的叫法（调用方 `actions.js#deleteSession` 也直接 unstore 草稿键）。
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
  }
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
  // 回滚 pending 跟着会话/草稿键走（rewind-pending.js）：切走就丢内存那份（chip 消失，不跨会话回滚），
  // 切回该会话或刷新后按 `pihub.pendingRewind.<id>` 读回。
  syncPendingRewind(nextKey);
}

/**
 * 执行态 UI（F9）：发送键**始终**可见可点（agent 跑着也能发 = 服务端排队 follow-up），
 * 额外多出停止键。两键并存，不是以前那样 `hidden = busy` 互斥替换。
 * 一律只改 `hidden`，不碰 `state.stream`/正在流的消息。
 */
export function setStreamingUi(busy) {
  state.streaming = busy;
  $("btn-send").hidden = false;
  $("btn-stop").hidden = !busy;
}

// ---------- UI 对话框（扩展 UI 桥） ----------

// 扩展对话框的兜底占位符：服务端（扩展）给了 ev.placeholder 就用它的；没给才用统一默认文案。
const UI_PLACEHOLDER_DEFAULT = { input: "输入…", editor: "输入多行文本…" };

export function renderUiRequest(ev) {
  const box = $("ui-requests");
  const wrap = document.createElement("div");
  wrap.className = "ui-request";
  const title = document.createElement("div");
  title.textContent = ev.title || ev.message || "需要你的确认";
  wrap.append(title);
  const row = document.createElement("div");
  row.className = "row";
  const answer = async (payload) => {
    try {
      await api(`/v1/sessions/${state.sessionId}/ui/${ev.uiId}`, { method: "POST", body: payload });
      wrap.remove();
      if (!box.children.length) box.hidden = true;
    } catch (err) {
      toast(`回答失败：${err.message}`);
    }
  };
  const button = (label, payload, cls = "btn") => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = cls;
    b.textContent = label;
    b.addEventListener("click", () => answer(payload));
    row.append(b);
  };

  if (ev.method === "select") {
    for (const option of ev.options ?? []) {
      const value = typeof option === "string" ? option : (option.value ?? option.label);
      button(typeof option === "string" ? option : (option.label ?? String(value)), { value: String(value) });
    }
  } else if (ev.method === "confirm") {
    button("确定", { confirmed: true }, "btn primary");
    button("取消", { confirmed: false });
  } else {
    // `editor` 是多行语义（pi 的 editor 请求），必须用 textarea；`input` 仍是单行。
    // 两者都优先用服务端给的 placeholder / prefill，只有 placeholder 缺省时才回退到统一文案。
    const multiline = ev.method === "editor";
    const input = document.createElement(multiline ? "textarea" : "input");
    if (multiline) input.rows = 8;
    else input.type = "text";
    input.placeholder = ev.placeholder || (multiline ? UI_PLACEHOLDER_DEFAULT.editor : UI_PLACEHOLDER_DEFAULT.input);
    input.value = ev.prefill ?? "";
    row.append(input);
    button("提交", null, "btn primary");
    row.lastChild.addEventListener("click", () => answer({ value: input.value }));
  }
  button("取消", { cancelled: true });
  wrap.append(row);
  box.hidden = false;
  box.append(wrap);
}

// ---------- 发送 / 附件 ----------

/**
 * 执行中发送方式（r11-boot-steer 契约 B）：`steer` = 立即插队（默认，pi TUI 原生语义），
 * `followUp` = 等这一轮说完再发（旧行为，留作显式切换）。
 * 服务端 `readStreamingBehavior` 只认这两个值；坏值/缺省一律按 steer。
 */
export function normalizeStreamingSendMode(value) {
  return value === "followUp" ? "followUp" : "steer";
}

/** 把当前发送方式画到发送键左边的切换键上（文案与 aria-label 一起改，读屏可读）。 */
export function renderSendMode() {
  const steer = state.streamingSendMode !== "followUp";
  const label = `运行中发送方式：${steer ? "插队" : "排队"}`;
  const btn = $("btn-send-mode");
  btn.textContent = steer ? "⇥ 插队" : "⏳ 排队";
  btn.setAttribute("aria-label", label);
  btn.title = `${label}（点一下改成${steer ? "排队" : "插队"}）`;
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

export function renderAttachments() {
  // 视图是当前键的唯一真源：每次重画前先回写表（空视图 = 删键），切键/发送/删除后都靠这一手。
  saveAttachments();
  const box = $("attachments");
  box.textContent = "";
  for (const [index, img] of state.images.entries()) {
    const chip = document.createElement("span");
    chip.className = "chip";
    const thumb = document.createElement("img");
    thumb.src = `data:${img.mimeType};base64,${img.data}`;
    thumb.alt = "";
    const label = document.createElement("span");
    label.textContent = `图片 ${index + 1}`;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "✕";
    remove.addEventListener("click", () => {
      state.images.splice(index, 1);
      renderAttachments();
    });
    chip.append(thumb, label, remove);
    box.append(chip);
  }
  for (const [index, doc] of state.docs.entries()) {
    const chip = document.createElement("span");
    chip.className = "chip";
    const label = document.createElement("span");
    label.textContent = doc.name;
    label.title = doc.path;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "✕";
    remove.addEventListener("click", () => {
      state.docs.splice(index, 1);
      renderAttachments();
    });
    chip.append(label, remove);
    box.append(chip);
  }
  box.hidden = !(state.images.length || state.docs.length);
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

export async function addImages(fileList) {
  for (const file of fileList) {
    if (state.images.length >= 4) {
      toast("最多 4 张图片");
      break;
    }
    try {
      state.images.push(await compressImage(file));
    } catch (err) {
      toast(`图片处理失败：${err.message}`);
    }
  }
  renderAttachments();
}

export async function addDoc(file) {
  try {
    const payload = await api(`/v1/upload?name=${encodeURIComponent(file.name)}`, {
      method: "POST",
      raw: true,
      contentType: file.type || "application/octet-stream",
      body: await file.arrayBuffer(),
    });
    state.docs.push({ name: payload.name ?? file.name, path: payload.path });
    renderAttachments();
  } catch (err) {
    toast(`上传失败：${err.message}`);
  }
}

async function ensureSession() {
  if (state.sessionId) return state.sessionId;
  const cwd = store(STORE_KEYS.cwd) || "";
  if (!cwd) {
    openDrawer();
    toast("先选一个工作区并新建会话");
    throw new ApiError(400, "no_workspace", "先新建会话");
  }
  const data = await api("/v1/sessions", { method: "POST", body: { cwd } });
  await openSession(data.session.id);
  return data.session.id;
}

export async function send() {
  const input = $("prompt");
  const text = input.value.trim();
  if (!text && !state.images.length && !state.docs.length) return;
  // 斜杠命令（内置 + 插件，slash-subcommand-r1）：在「建会话 / 加乐观气泡」**之前**分流，
  // 因为命令不是发给模型的用户消息。带图/附件时不当命令（/model 之类没法携带附件）。
  if (text && !state.images.length && !state.docs.length) {
    const route = nativeSlashRoute(text, await loadCommands());
    if (route) {
      await runNativeSlash(route, input);
      return;
    }
  }
  // 发送成功后要清的草稿键：ensureSession 新建会话时 state.draftKey 会换成新会话 id，
  // 所以这里先把「写字时那个键」记下来，两边都清。
  const sentDraftKey = state.draftKey;
  // 附件先抓一份快照：`ensureSession()` 新建会话时会 `switchDraft`（视图换成新键那份），
  // 之后 body 与失败回滚都要用「写字/挂文件时那份」，不能读已经被换掉的视图。
  const images = state.images.slice();
  const docs = state.docs.slice();
  let finalText = text;
  for (const doc of docs) {
    finalText += `${finalText ? "\n\n" : ""}[附件] ${doc.path}`;
  }
  let echoItem = null;
  try {
    // 写时生效（web-fix-r2 §5.2 方案 A）：点「回滚到此处编辑」只置 pending，真正回滚推迟到这一刻——
    // 用户改完点发送才在同会话 `/tree` 换叶（历史已刷新），仍在当前会话发**编辑后的**文本。
    // 回滚失败/被拒 ⇒ 文本与 pending 都保留、这条不发（对齐安卓 editResendPlan 的失败回填）。
    const rewind = await applyRewindBeforeSend();
    if (!rewind.ok) {
      // `blocked` = 生成中不许回滚（复核 P2-1：arm 之后别端又开了流式也算），文案与点击侧同源。
      const hint = rewind.action === "blocked" ? rewind.error.message : `回滚失败：${rewind.error?.message ?? "回滚未生效"}`;
      showError(`${hint}（输入框里的文字还在，pending 也还在）`);
      return;
    }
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
    echoItem = optimisticUserItem(finalText);
    state.items.push(echoItem);
    appendItemEl(echoItem);
    // F9 + r11 契约 B：执行中发送必须显式声明语义（服务端 readStreamingBehavior 只认 steer/followUp，
    // 不传就会被 pi 以 409 prompt_rejected 拒掉，W-VERIFY 实测）。默认插队，只显式「排队」时才用 followUp。
    if (state.streaming) {
      if (state.streamingSendMode === "followUp") body.streamingBehavior = "followUp";
      else body.streamingBehavior = "steer";
    }
    const data = await api(`/v1/sessions/${id}/prompt`, { method: "POST", body });
    // 真的发出去才清附件（失败路径要原样还回去）：写字时那个键 + 现在这个键都清，
    // 因为 ensureSession 新建会话时键会从 `n:<cwd>` 换成新会话 id（两边都不能残留）。
    state.attachmentsByKey = dropAttachmentsKey(state.attachmentsByKey, sentDraftKey);
    state.attachmentsByKey = dropAttachmentsKey(state.attachmentsByKey, state.draftKey);
    state.images = [];
    state.docs = [];
    renderAttachments();
    // 执行中发送（F9 + r11 契约 B）：服务端按上面声明的方式插队/排队，UI 只提示一句，不改 streaming 也不清流
    if (data?.disposition === "queued") {
      // queued：这句话还在服务端队列里（pi 直到真正执行才发 user_message），撤回排队时按这个标记摘气泡；
      // 队列帧只带文本 ⇒ 附件在这里按会话登记，撤回并编辑时原样放回输入区。
      if (echoItem) echoItem.queued = true;
      recordQueuedAttachments(id, { text: finalText, images, docs });
      toast("已排队（正在生成）");
    }
    // 只读会话里发送 = 自己接管（peek-mode-r1）：服务端把 owner 指针升级成 owner 并回 claimed，
    // 本端从此是实时方（becomeLive 已有流时只收提示行，不重连）。
    // 真冲突是 409 session_locked，走 catch。服务端对每条成功 prompt 都回 `claimed:true`，
    // 所以「已接管」只在**本来就只读**（state.peeking，这次没连流）时弹一次；
    // 否则正常实时会话、或桌面 attach 的会话都会每发一条都弹一次假提示。
    if (data?.claimed === true) {
      if (state.peeking) toast("已接管");
      becomeLive();
    }
    setStreamingUi(true);
  } catch (err) {
    // 发送失败：乐观气泡必须删掉（服务端没收到这条，留着就是假消息）
    if (echoItem) removeItem(echoItem);
    input.value = text;
    saveDraft(state.draftKey, text);
    // 附件也还回去：`ensureSession()` 可能已经把键换成新会话 id，视图曾被清空过
    state.images = images;
    state.docs = docs;
    renderAttachments();
    toast(`发送失败：${err.message}`);
  }
}

/**
 * 执行内置命令（native-slash-r1 §1.3）。三条分支：
 * - unsupported：只 toast 服务端给的中文 hint，不发请求（也不弹错误横幅，命令没执行不算故障）；
 * - 无当前会话：toast「先新建会话再执行 /x」；
 * - supported：POST `/v1/sessions/:id/command`，结果按类型落地。
 */
async function runNativeSlash(route, input) {
  const parsed = route.parsed;
  const name = parsed.cmd.name;
  if (route.kind === "unsupported") {
    toast(parsed.cmd.hint || `/${name} 不能在网页上执行`);
    return;
  }
  if (parsed.cmd.source === "builtin" && name === "help") {
    // 本地渲染缓存的命令表，不必为了一个目录去拉起 pi
    toast(nativeHelpText(state.commands ?? []));
    return;
  }
  if (!state.sessionId) {
    toast(`先新建会话再执行 /${name}`);
    return;
  }
  const text = input.value.trim();
  const sentDraftKey = state.draftKey;
  try {
    const result = await api(`/v1/sessions/${state.sessionId}/command`, { method: "POST", body: { text } });
    input.value = "";
    saveDraft(sentDraftKey, "");
    saveDraft(state.draftKey, "");
    hideSlash();
    autosize();
    input.focus();
    await applyNativeResult(result, name);
  } catch (err) {
    // 400 的 code/hint 是契约（unsupported/invalid args）；hint 优于服务端 message
    toast(`/${name} 失败：${err.hint || err.message}`);
  }
}

/** 命令结果落地：text→剪贴板 / session→打开新会话 / path→下载 / stats→用量条 / 其余 toast。 */
async function applyNativeResult(result, name) {
  if (!result) return;
  const command = result.command || name;
  if (typeof result.text === "string" && result.text) {
    try {
      await navigator.clipboard.writeText(result.text);
      toast(result.message || "已复制最后一条回答");
    } catch {
      toast("复制失败（浏览器不允许）");
    }
    return;
  }
  if (result.session?.id || result.session?.sessionId) {
    const newId = result.session.id ?? result.session.sessionId;
    await loadSessions().catch(() => {});
    await openSession(newId);
    toast(result.message || "已新建会话");
    return;
  }
  if (result.path) {
    // /export：文件已经在服务端落盘，走现有 /v1/files 下载链路
    const res = await fetch(`/v1/files?path=${encodeURIComponent(result.path)}`, { credentials: "same-origin" });
    if (!res.ok) throw new Error(`下载失败 ${res.status}`);
    const fileName = result.path.split("/").pop() || "session.html";
    downloadBlob(await res.blob(), fileName);
    toast(result.message || `已导出 ${fileName}`);
    return;
  }
  if (result.stats) {
    applyStats(result.stats);
    toast(result.message || statsUsageRows(result.stats).map(([k, v]) => `${k} ${v}`).join(" · ") || "会话统计已更新");
    return;
  }
  if (command === "model" || command === "thinking" || command === "name") {
    await refreshAfterNativeStateChange(command, result);
    return;
  }
  toast(result.message || `/${command} 已执行`);
}

/** /model /thinking /name 改了会话状态：刷新选择器、标题、用量（都是现有函数，不新增状态源）。 */
async function refreshAfterNativeStateChange(command, result) {
  if (command === "name" && result.name) {
    $("session-title").textContent = result.name;
    $("session-title").title = result.name;
  }
  // 无参 `/model`：服务端回当前模型 + `list`（可选清单）；只 toast「当前模型 X」等于把清单丢了（V-2）。
  if (command === "model" && result.model) {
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
  toast(Array.isArray(modelList) && modelList.length ? nativeModelListText(result.message, modelList) : result.message || "已更新");
}

export async function stop() {
  try {
    await api(`/v1/sessions/${state.sessionId}/abort`, { method: "POST", body: {} });
  } catch (err) {
    toast(`停止失败：${err.message}`);
  }
}

/** 无模型时的占位文案：会话已打开就不再是「模型…」，而是这条会话在用的「默认」模型。 */
export function setModelPlaceholder(select, text) {
  const option = select.querySelector('option[value=""]');
  if (option && option.textContent !== text) option.textContent = text;
}

/**
 * 会话模型落到 `#model-select`：
 * 1. 先按选项 value（`provider/id`）精确/按 id 部分匹配（历史行的 model 是裸 id）；
 * 2. 匹配不上就补一条「当前模型（不在列表）」选项 —— 用户要看到这条会话到底用什么模型，
 *    而不是停在「模型…」占位（R5 实测）。
 * @param {HTMLSelectElement} select
 * @param {string|{provider?:string,id?:string}} model
 */
export function selectSessionModel(select, model) {
  select.querySelector('option[data-current="1"]')?.remove();
  const values = [...select.options].map((option) => option.value).filter((value) => value !== "");
  const matched = matchModelValue(values, model);
  if (matched !== null) {
    select.value = matched;
    return;
  }
  const label = typeof model === "object" ? [model.provider, model.id].filter(Boolean).join("/") : String(model);
  if (!label) return;
  const option = document.createElement("option");
  option.value = label;
  option.textContent = `${label}（不在列表）`;
  option.dataset.current = "1";
  select.append(option);
  select.value = label;
}

export async function loadModels() {
  try {
    const data = await api("/v1/models");
    state.models = data?.models ?? [];
  } catch {
    state.models = [];
  }
  for (const id of ["model-select", "new-model"]) {
    const select = $(id);
    select.textContent = "";
    select.append(new Option(id === "new-model" ? "默认" : "模型…", ""));
    for (const model of state.models) {
      const value = `${model.provider}/${model.id}`;
      select.append(new Option(model.name || model.id, value));
    }
  }
}

// ---------- slash 命令补全（GET /v1/commands）----------

export async function loadCommands() {
  if (state.commands) return state.commands;
  // 客户端缓存 5 min（与 hub 自己的服务端缓存同量级），存在 localStorage 跨刷新复用
  try {
    const raw = store(STORE_KEYS.commands);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed?.at && Date.now() - parsed.at < COMMAND_TTL_MS && Array.isArray(parsed.items)) {
        state.commands = parsed.items;
        return state.commands;
      }
    }
  } catch {
    // 坏缓存当作没有
  }
  try {
    const data = await api("/v1/commands");
    state.commands = data?.commands ?? [];
    store(STORE_KEYS.commands, JSON.stringify({ at: Date.now(), items: state.commands }));
  } catch {
    state.commands = [];
  }
  return state.commands;
}

export function hideSlash() {
  state.slash = { open: false, items: [], active: 0, from: -1, to: -1 };
  const box = $("slash");
  if (box) {
    box.hidden = true;
    box.textContent = "";
  }
}

/** 光标前的 `/token`（命令名）或 `/命令 参数前缀`（子命令）→ 候选列表；行首/空白后 `/` 才触发。 */
export function updateSlash() {
  const ta = $("prompt");
  const pos = ta.selectionStart ?? ta.value.length;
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
    row.setAttribute("role", "option");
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
    // mousedown 而不是 click：click 前 texarea 会先失焦，选区就没了
    row.addEventListener("mousedown", (event) => {
      event.preventDefault();
      applySlash(index);
    });
    box.append(row);
  });
  box.hidden = false;
}

export function moveSlash(delta) {
  const s = state.slash;
  if (!s.open || !s.items.length) return;
  s.active = (s.active + delta + s.items.length) % s.items.length;
  const rows = $("slash").children;
  for (let i = 0; i < rows.length; i += 1) rows[i].classList.toggle("active", i === s.active);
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
    if (event.key === "Escape" && state.slash.open) hideSlash();
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      send();
    }
  });
  $("btn-send").addEventListener("click", send);
  $("btn-stop").addEventListener("click", stop);
  $("btn-send-mode").addEventListener("click", toggleSendMode);
  renderSendMode();
  $("image-input").addEventListener("change", async (event) => {
    await addImages([...event.target.files]);
    event.target.value = "";
  });
  $("doc-input").addEventListener("change", async (event) => {
    for (const file of event.target.files) await addDoc(file);
    event.target.value = "";
  });
  $("model-select").addEventListener("change", async (event) => {
    const [provider, ...rest] = event.target.value.split("/");
    const modelId = rest.join("/");
    if (!provider || !modelId || !state.sessionId) return;
    try {
      await api(`/v1/sessions/${state.sessionId}/model`, { method: "POST", body: { provider, modelId } });
      setSubText([state.session?.cwd, `${provider}/${modelId}`].filter(Boolean).join(" · "));
    } catch (err) {
      toast(`切换模型失败：${err.message}`);
    }
  });
  $("thinking-select").addEventListener("change", async (event) => {
    if (!state.sessionId) return;
    try {
      await api(`/v1/sessions/${state.sessionId}/thinking`, { method: "POST", body: { level: event.target.value } });
    } catch (err) {
      toast(`切换强度失败：${err.message}`);
    }
  });
}
