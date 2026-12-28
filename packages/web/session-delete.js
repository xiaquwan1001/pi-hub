// SSE `session_deleted` 帧的唯一落地（契约真源 dispatch-r7 PLAN §2.1）。
//
// 服务端只在**真删除**（`DELETE /v1/sessions/:id?delete=1` 成功返回 `{deleted:true}`）之后广播这一帧；
// 不带 `delete=1` 的 `DELETE`（`{stopped:true}`）只是停子进程、会话仍可续，**不广播**。所以收到帧
// 就说明会话已经不存在了，三件事按这个前提做：
//   1. 摘掉 `state.sessions` 里那一行并重画抽屉（纯数据部分见 `model-delete.js#removeSessionRow`）；
//   2. 正打开着它 ⇒ 回空会话视图 + 一行提示「这个会话已被删除」（`#session-sub-text`）；
//   3. **不**弹错误横幅（这不是连接故障）、**不**自动重连（会话已不存在，连上去只会 404）、
//      也**不**自动跳到别的会话（用户没要求切会话）。
//
// 为什么不复用 `actions.js#resetSessionView`：那个入口删完会 `loadSessions()` 再打开最新一条会话
// （= 自动切会话 + 自动重连），与本帧的语义相反。
import { $, STORE_KEYS, state, store } from "./state.js";
import { SESSION_DELETED_NOTE, removeSessionRow } from "./model-delete.js";
import { setStreamingUi } from "./composer.js";
import { resetSessionModelUi } from "./session-model-meta.js";
import { renderMessages } from "./messages.js";
import { stopLease, stopStream } from "./net.js";
import { renderDrawer, renderSessionCrumbs, setSubText } from "./sessions.js";
import { renderUsagePie } from "./timeline.js";
import { shellDisplayTitle } from "./platform-shell.js";

/** 回到空会话视图：关流、清消息区、复位顶栏（只碰视图，不发请求、不连接）。
 * 被 `session_deleted` 帧与「标记工作区不活跃」共用（后者不 DELETE 任何会话）。 */
export function resetToEmptyView() {
  stopStream();
  stopLease();
  state.sessionId = null;
  resetSessionModelUi({ expanded: true });
  state.items = [];
  state.byKey.clear();
  state.cardByCallId.clear();
  state.streaming = false;
  state.stats = null;
  renderUsagePie(null);
  state.usage = null;
  store(STORE_KEYS.session, "");
  $("session-title").textContent = shellDisplayTitle("pi hub");
  $("session-title").title = "";
  // 只读提示行（peek-mode-r1）是**上一个**会话的结论，留着会说自己「另一处打开」一个已删会话
  const peekNote = $("peek-note");
  if (peekNote) {
    peekNote.textContent = "";
    peekNote.hidden = true;
  }
  setStreamingUi(false);
  renderSessionCrumbs();
  // 空态那一行（"从左上角选一个会话，或新建一个。"）由 renderMessages 画，不在这里硬写
  renderMessages();
}

/**
 * 应用一帧 `{type:"session_deleted", id, reason:"delete"}`（app.js 的事件分发入口调用）。
 * @param {{id?:string, reason?:string}} ev SSE 帧（全局帧，不带 `id:` 行、不占会话 seq）
 */
export function applySessionDeleted(ev) {
  const id = typeof ev?.id === "string" ? ev.id : "";
  if (!id) return;
  const plan = removeSessionRow(state.sessions, id, state.sessionTotal);
  if (plan.removed) {
    state.sessions = plan.sessions;
    state.sessionTotal = plan.sessionTotal;
  }
  const current = id === state.sessionId;
  if (current) resetToEmptyView();
  if (plan.removed || current) renderDrawer();
  // 提示行放在顶栏标题下面那行（`sessions.js#setSubText`）：常驻可读，不是 3.2s 就消失的 toast，
  // 更不是错误横幅（`#error-banner` 只给真错误）。
  if (current) setSubText(SESSION_DELETED_NOTE);
}
