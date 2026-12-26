// sudo bridge 请求（`bridge_request` / `bridge_resolved`）的确认与掩码密码作答框。
// 独立于 `ui-request.js`（后者有明文 `input.type="text"` 兜底）——密码只存在于本模块的密码输入框：
//   1) 只显示队首 + 排队计数；按 reqId 去重（SSE 回放 / 重连补发不重复弹）；
//   2) `bridge_resolved`（其他端已答/服务端超时/取消）立即 dismiss 同 reqId 卡片；
//   3) 提交走 `endpointPath("session-bridge-answer", { id, reqId })`，成功后清空输入框并移除卡片；
//      404/409（fork/rekey 旧会话 id 或已处理）同样 dismiss + toast；本地倒计时到点只关卡片不发伪造答案；
//   4) 密码绝不进 `state` / localStorage / sessionStorage / URL / console / 日志 / 任何错误文案。
// 弹层复用 `modal-focus.js` 的单入口（openModal/closeModal/registerModalCloser）：Esc/返回键走同一 closer（发 cancelled）。

import { state } from "./state.js";
import { api, toast } from "./net.js";
import { endpointPath } from "./protocol-path.js";
import { t } from "./i18n.js";
import { closeModal, openModal, registerModalCloser } from "./modal-focus.js";

/** 服务端 `bridge_request.timeout` 缺省时的兜底 TTL（DESIGN §3.2.5：默认 120s，小于插件 300s 超时）。 */
export const BRIDGE_DEFAULT_TIMEOUT_MS = 120_000;
const MODAL_ID = "bridge-request-modal";

let sessionId = undefined;
let queue = [];
let answered = [];
let ticker = null;
let modal = null;
let activeInput = null;

function remainingMs(req, now) {
  return req.receivedAt + req.timeoutMs - now;
}

function stopTicker() {
  if (ticker !== null) {
    clearInterval(ticker);
    ticker = null;
  }
}

function dropLocal(reqId, mark) {
  const index = queue.findIndex((req) => req.reqId === reqId);
  if (index >= 0) queue = queue.filter((req) => req.reqId !== reqId);
  if (mark && reqId && !answered.includes(reqId)) answered.push(reqId);
  return index >= 0;
}

function resetForSession() {
  if (sessionId === state.sessionId) return;
  sessionId = state.sessionId;
  queue = [];
  answered = [];
  activeInput = null;
  stopTicker();
  if (modal) {
    modal.textContent = "";
    closeModal(modal);
  }
}

function ensureModal() {
  if (modal) return modal;
  modal = document.createElement("section");
  modal.id = MODAL_ID;
  modal.className = "modal bridge-request-modal";
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("aria-labelledby", "bridge-request-title");
  modal.hidden = true;
  document.body.append(modal);
  registerModalCloser(MODAL_ID, cancelHeadByUser);
  return modal;
}

function makeButton(label, cls, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = cls;
  button.textContent = label;
  button.addEventListener("click", onClick);
  return button;
}

/** 提交答案：先清空/移除本地卡片（密码留在 DOM 输入框里的值也随之清掉），再 POST。 */
function submitAnswer(req, payload) {
  const id = req.sessionId;
  const reqId = req.reqId;
  if (activeInput) activeInput.value = "";
  activeInput = null;
  dropLocal(reqId, true);
  paintHead();
  api(endpointPath("session-bridge-answer", { id, reqId }), { method: "POST", body: payload }).catch((err) => {
    const status = Number(err?.status ?? 0);
    const code = err?.code ?? null;
    if (code === "unknown_bridge_request" || status === 409 || status === 404) {
      toast(t("error.unknown_bridge_request"));
    } else if (code === "insecure_bridge_transport" || status === 403) {
      toast(t("error.insecure_bridge_transport"));
    } else if (code === "invalid_bridge_answer" || status === 400) {
      toast(t("error.invalid_bridge_answer"));
    } else {
      toast(t("bridge.answerFailed", { message: err?.message ?? String(err) }));
    }
  });
}

/** Esc / 浏览器返回（modal-focus closer）：取消当前队首请求（发 `{cancelled:true}`）。 */
function cancelHeadByUser() {
  resetForSession();
  const req = queue[0];
  if (!req) {
    if (modal) {
      modal.textContent = "";
      closeModal(modal);
    }
    return;
  }
  submitAnswer(req, { cancelled: true });
}

function renderCard(req) {
  const card = document.createElement("div");
  card.className = "modal-card bridge-request-card";

  const head = document.createElement("div");
  head.className = "bridge-request-head";
  const title = document.createElement("h2");
  title.id = "bridge-request-title";
  title.textContent = t(req.kind === "password" ? "bridge.passwordTitle" : "bridge.confirmTitle");
  head.append(title);
  const countdown = document.createElement("span");
  countdown.className = "bridge-request-countdown";
  const paintCountdown = () => {
    const left = Math.max(0, Math.ceil(remainingMs(req, Date.now()) / 1000));
    countdown.textContent = `${left}s`;
  };
  paintCountdown();
  head.append(countdown);
  card.append(head);

  if (queue.length > 1) {
    const queued = document.createElement("div");
    queued.className = "bridge-request-queued";
    queued.textContent = t("bridge.queued", { count: queue.length - 1 });
    card.append(queued);
  }

  const commandLabel = document.createElement("div");
  commandLabel.className = "bridge-request-label";
  commandLabel.textContent = t("bridge.commandLabel");
  const command = document.createElement("code");
  command.className = "bridge-request-command";
  command.textContent = req.command;
  card.append(commandLabel, command);

  const reasonLabel = document.createElement("div");
  reasonLabel.className = "bridge-request-label";
  reasonLabel.textContent = t("bridge.reasonLabel");
  const reason = document.createElement("p");
  reason.className = "bridge-request-reason";
  reason.textContent = req.reason;
  card.append(reasonLabel, reason);

  const actions = document.createElement("div");
  actions.className = "modal-actions bridge-request-actions";
  if (req.kind === "password") {
    const input = document.createElement("input");
    input.type = "password";
    input.className = "bridge-request-password";
    input.setAttribute("autocomplete", "new-password");
    input.setAttribute("autocapitalize", "off");
    input.setAttribute("spellcheck", "false");
    input.placeholder = t("bridge.passwordPlaceholder");
    input.maxLength = 1024;
    input.value = "";
    activeInput = input;
    const submit = makeButton(t("bridge.submit"), "btn primary", () => {
      const value = input.value;
      if (value.length === 0) return;
      submitAnswer(req, { password: value });
    });
    submit.disabled = true;
    input.addEventListener("input", () => {
      submit.disabled = input.value.length === 0;
    });
    actions.append(
      input,
      makeButton(t("bridge.cancel"), "btn", () => submitAnswer(req, { cancelled: true })),
      submit,
    );
  } else {
    actions.append(
      makeButton(t("bridge.reject"), "btn", () => submitAnswer(req, { confirmed: false })),
      makeButton(t("bridge.allow"), "btn primary", () => submitAnswer(req, { confirmed: true })),
    );
  }
  card.append(actions);
  return { card, paintCountdown };
}

function paintHead() {
  resetForSession();
  stopTicker();
  activeInput = null;
  if (!queue.length) {
    if (modal) {
      modal.textContent = "";
      closeModal(modal);
    }
    return;
  }
  const box = ensureModal();
  box.textContent = "";
  const head = queue[0];
  const { card, paintCountdown } = renderCard(head);
  box.append(card);
  openModal(box);
  ticker = setInterval(() => {
    if (sessionId !== state.sessionId) {
      resetForSession();
      paintHead();
      return;
    }
    if (!queue.some((req) => req.reqId === head.reqId)) {
      stopTicker();
      return;
    }
    if (remainingMs(head, Date.now()) <= 0) {
      if (dropLocal(head.reqId, true)) toast(t("bridge.expired"));
      paintHead();
      return;
    }
    paintCountdown();
  }, 1000);
}

/** SSE `bridge_request`：按 reqId 去重入队，只显示队首（其余只显示排队计数）。 */
export function renderBridgeRequest(ev) {
  resetForSession();
  const reqId = String(ev?.reqId ?? "");
  if (!reqId) return;
  const kind = ev?.kind === "password" ? "password" : ev?.kind === "confirm" ? "confirm" : "";
  if (!kind) return;
  if (answered.includes(reqId) || queue.some((req) => req.reqId === reqId)) return;
  const rawTimeout = Number(ev?.timeout);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.floor(rawTimeout) : BRIDGE_DEFAULT_TIMEOUT_MS;
  queue.push({
    reqId,
    sessionId: state.sessionId,
    kind,
    command: String(ev?.command ?? ""),
    reason: String(ev?.reason ?? ""),
    timeoutMs,
    receivedAt: Date.now(),
  });
  paintHead();
}

/** SSE `bridge_resolved`：立即移除同 reqId 卡片（也支持 resolved 先于 request 回放：记入已处理）。 */
export function resolveBridgeRequest(ev) {
  resetForSession();
  const reqId = String(ev?.reqId ?? "");
  if (!reqId) return;
  const existed = dropLocal(reqId, true);
  if (existed) paintHead();
}

/** 切会话/退出登录时的强制清理（不发 cancelled）。 */
export function resetBridgeRequests() {
  sessionId = undefined;
  resetForSession();
}
