// 扩展 UI 请求的作答框（F9 扩展 UI 桥）：从 composer.js 拆出，composer.js 重导出以保持调用面不变。
// 状态机与载荷语义在 model-ui-request.js（与 android UiRequestState.kt 同规则），本文件只做 DOM 渲染与计时器。

import { $, state } from "./state.js";
import { api, toast } from "./net.js";
import { endpointPath } from "./protocol-path.js";
import { t } from "./i18n.js";
import { refreshSecureScreen } from "./shell-secure.js";
import {
  uiRequestApply,
  uiRequestErrorKey,
  uiRequestExpired,
  uiRequestPayload,
  uiRequestRemainingMs,
  uiRequestSecretPolicy,
} from "./model-ui-request.js";

/** 扩展对话框的兜底占位符：服务端（扩展）给了 ev.placeholder 就用它的；没给才用统一默认文案。 */
function uiPlaceholderDefault(kind) {
  return t(kind === "editor" ? "uiRequest.placeholderEditor" : "uiRequest.placeholderInput");
}

function markSensitive(box, on) {
  if (box.dataset) box.dataset.sensitive = on ? "1" : "0";
  box.setAttribute?.("data-sensitive", on ? "1" : "0");
}

let activeSessionId = null;
let queue = [];
let answered = [];
let ticker = null;

function stopTicker() {
  if (ticker !== null) {
    clearInterval(ticker);
    ticker = null;
  }
}

function resetQueueForSession() {
  if (activeSessionId === state.sessionId) return;
  activeSessionId = state.sessionId;
  queue = [];
  answered = [];
  stopTicker();
}

function queueIds() {
  return queue.map((req) => req.uiId);
}

/** 应用一次纯状态转移，并按结果裁剪本地请求对象队列。 */
function applyQueueOp(op, uiId) {
  const next = uiRequestApply(queueIds(), answered, op, uiId);
  answered = next.answered;
  const keep = new Set(next.queue);
  queue = queue.filter((req) => keep.has(req.uiId));
  return next;
}

function renderHead() {
  const box = $("ui-requests");
  if (!box) return;
  stopTicker();
  box.textContent = "";
  if (!queue.length) {
    box.hidden = true;
    markSensitive(box, false);
    refreshSecureScreen();
    return;
  }
  const req = queue[0];
  const wrap = document.createElement("div");
  wrap.className = "ui-request";
  const title = document.createElement("div");
  title.textContent = req.title || req.message || t("uiRequest.confirmNeeded");
  wrap.append(title);
  if (req.title && req.message && req.message !== req.title) {
    const detail = document.createElement("div");
    detail.className = "ui-request-detail";
    detail.textContent = req.message;
    wrap.append(detail);
  }
  if (queue.length > 1) {
    const queued = document.createElement("div");
    queued.className = "ui-request-queued";
    queued.textContent = t("uiRequest.queued", { count: queue.length - 1 });
    wrap.append(queued);
  }
  let countdown = null;
  if (req.timeoutMs !== null) {
    countdown = document.createElement("div");
    countdown.className = "ui-request-countdown";
    const paint = () => {
      const left = uiRequestRemainingMs(req.receivedAt, req.timeoutMs, Date.now()) ?? 0;
      countdown.textContent = `${Math.ceil(left / 1000)}s`;
    };
    paint();
    wrap.append(countdown);
    ticker = setInterval(() => {
      if (activeSessionId !== state.sessionId) {
        resetQueueForSession();
        renderHead();
        return;
      }
      if (uiRequestExpired(req.receivedAt, req.timeoutMs, Date.now())) {
        applyQueueOp("expire", req.uiId);
        renderHead();
        return;
      }
      paint();
    }, 1000);
  }

  const row = document.createElement("div");
  row.className = "row";
  const answer = (action, value) => {
    if (activeSessionId !== state.sessionId || queue[0] !== req) return;
    if (uiRequestExpired(req.receivedAt, req.timeoutMs, Date.now())) return dismissUiRequest(req.uiId);
    const payload = uiRequestPayload(req.method, action, value);
    if (!payload) return;
    applyQueueOp(action === "cancel" ? "cancel" : "answer", req.uiId);
    renderHead();
    api(endpointPath("session-ui-answer", { id: state.sessionId, uiId: req.uiId }), {
      method: "POST",
      body: payload,
      sensitive: req.masked || req.sensitive,
    }).catch((err) => {
      const key = uiRequestErrorKey(err?.status ?? 0, err?.code ?? null);
      toast(key ? t(key) : t("uiRequest.answerFailed", { message: err?.message ?? String(err) }));
    });
  };
  const button = (label, action, cls = "btn") => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = cls;
    b.textContent = label;
    b.addEventListener("click", () => answer(action));
    row.append(b);
  };

  if (req.method === "select") {
    for (const option of req.options ?? []) {
      const value = typeof option === "string" ? option : (option.value ?? option.label);
      const label = typeof option === "string" ? option : (option.label ?? String(value));
      const b = document.createElement("button");
      b.type = "button";
      b.className = "btn";
      b.textContent = label;
      b.addEventListener("click", () => answer("submit", String(value)));
      row.append(b);
    }
    button(t("common.cancel"), "cancel");
  } else if (req.method === "confirm") {
    button(t("uiRequest.reject"), "reject");
    button(t("uiRequest.allow"), "allow", "btn primary");
  } else {
    // `editor` 是多行语义（pi 的 editor 请求），必须用 textarea；`input` 仍是单行。
    // 两者都优先用服务端给的 placeholder / prefill，只有 placeholder 缺省时才回退到统一文案。
    const multiline = req.method === "editor";
    // T9 / 协议 1.22.0 additive：`input` 上 masked/sensitive 为 true 时渲染密码框（不回显，禁自动填充）；
    // 缺省 false 保持原明文行为不变（`editor` 永远是多行明文）。
    // A3 fail-closed：只认显式字段，不按标题猜密码；字段要求敏感但服务端未声明能力（或能力未知）⇒
    // 不渲染输入框、不收集任何内容，只给说明与取消。
    const policy = uiRequestSecretPolicy(req, state);
    if (policy.secret && (!policy.allowed || window.isSecureContext !== true)) {
      const note = document.createElement("div");
      note.className = "ui-request-note";
      note.textContent = t(policy.allowed ? "uiRequest.secureRequired" : "uiRequest.sensitiveUnsupported");
      row.append(note);
      button(t("common.cancel"), "cancel");
    } else {
      const input = document.createElement(multiline ? "textarea" : "input");
      if (multiline) input.rows = 8;
      else if (policy.secret) {
        input.type = "password";
        input.setAttribute("autocomplete", "new-password");
      } else input.type = "text";
      input.placeholder = req.placeholder || uiPlaceholderDefault(multiline ? "editor" : "input");
      input.value = policy.secret ? "" : (req.prefill ?? "");
      row.append(input);
      const submit = document.createElement("button");
      submit.type = "button";
      submit.className = "btn primary";
      submit.textContent = t("uiRequest.submit");
      submit.addEventListener("click", () => {
        const value = input.value;
        if (policy.secret) input.value = "";
        answer("submit", value);
      });
      row.append(submit);
      button(t("common.cancel"), "cancel");
    }
  }
  wrap.append(row);
  box.hidden = false;
  // 截图保护仍按显式敏感字段（即使能力不足被拒绝收集也不泄露标题/占位符）。
  markSensitive(box, req.masked === true || req.sensitive === true);
  box.append(wrap);
  refreshSecureScreen(); // T7/L3-7：掩码/敏感密码框打开 ⇒ 薄壳按页 FLAG_SECURE（无桥 no-op）
}

export function dismissUiRequest(uiId) {
  resetQueueForSession();
  if (!queue.some(req => req.uiId === uiId)) return;
  const head = queue[0];
  applyQueueOp("expire", uiId);
  if (queue[0] !== head) renderHead();
}

export function clearUiRequests() {
  activeSessionId = null;
  queue = [];
  answered = [];
  renderHead();
}

export function renderUiRequest(ev) {
  resetQueueForSession();
  const uiId = String(ev?.uiId ?? "");
  const next = uiRequestApply(queueIds(), answered, "enqueue", uiId);
  answered = next.answered;
  if (next.queue.length === queue.length) return;
  const timeout = Number(ev?.timeout);
  const timeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : null;
  queue.push({
    uiId,
    method: ev?.method ?? "confirm",
    title: ev?.title,
    message: ev?.message,
    options: Array.isArray(ev?.options) ? ev.options : [],
    placeholder: ev?.placeholder,
    prefill: ev?.prefill,
    masked: ev?.masked === true,
    sensitive: ev?.sensitive === true,
    timeoutMs,
    receivedAt: Date.now(),
  });
  renderHead();
}
