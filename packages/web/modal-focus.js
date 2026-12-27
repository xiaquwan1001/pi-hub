// 自绘弹层的生命周期 + 返回键单入口（client-audit 20261224 02 R3/R4、03 W1-W4）。
//
// 14 个弹层：低风险弹层（first-run/usage-stats/session-entries/pi-config-panel）已迁原生 `<dialog>`，
// 其余仍是 `<section class="modal" role="dialog" aria-modal="true" hidden>`。这里统一维护：
//   openModal(id) / closeModal(id) / closeTopModal() / isModalOpen(id) / registerModalCloser(id, closer)
//   - 内部 LIFO 打开栈：open 记住 opener → 聚焦弹层内首个可交互元素 → hidden=false；
//     close 还焦点并按需回收历史条目；closeTopModal 统一 Esc / 浏览器返回分派（各模块注册自己的 closer）。
//   - 原生 <dialog>（W1 渐进迁移）：openModal 调 showModal()（降级为 open 属性），closeModal 调 close()；
//     cancel 事件 preventDefault 后统一走 closeTopModal()（与 Esc/返回键同一条栈与历史）；close 事件兜底同步栈。
//   - 背景 inert + Tab 圈定（W2）：首个弹层打开时给背景主容器加 inert/aria-hidden（栈式保存/还原），
//     Tab 在栈顶弹层内循环（无可用元素时阻止默认）。
//   - 返回键（W4）：open 时 history.pushState({ modal: id, modalToken })，浏览器返回触发 popstate
//     ⇒ closeTopModal({ fromHistory: true })；UI 关闭（Esc / 关闭键 / 提交成功）时用 history.back()
//     回收本次压入的条目（避免残留历史条目造成「返回多次才退页」）。登录 hash 清理在 app.js 的 replaceState，
//     本模块只在需要时 pushState/back，不改它的语义。
//
// 兼容（multiplatform-adapt-r1 W-1）：modalOpened(modal) / modalClosed(modal) 仍保留，
// 只做旧调用点的焦点进入/还回，不碰栈与历史。

// T7 切换前置：敏感弹层开关后同步薄壳按页防截屏（无桥 no-op；只看 DOM，不重入本模块）。
import { refreshSecureScreen } from "./shell-secure.js";

const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

/** 背景主容器：首个弹层打开时加 inert（栈空时还原到打开前的值）。 */
const BACKGROUND_IDS = ["app", "drawer", "btn-drawer", "login", "subagent-view"];

const openerByModal = new WeakMap();
/** 打开栈（LIFO）：{ id, el, opener, token, pushed }。 */
const modalStack = [];
/** id → 关闭器（模块导出自己的 close 函数，统一收口各自副作用）。 */
const modalClosers = new Map();
let tokenSeq = 0;
let popstateBound = false;
let focusTrapBound = false;
/** el → 打开前的 { inert, ariaHidden }；仅在栈从空变非空时捕获。 */
let backgroundInertState = null;
/** 已绑过 cancel/close 的原生 dialog。 */
const nativeDialogBound = new WeakSet();
let closingFromHistory = false;
/** 本模块调用 history.back() 后预期的落点 token 队列：对应 popstate 只消费不关层。 */
const expectedBackTokens = [];
/** 已打开并压入历史的 token 顺序（后进先出；关闭时按它回收条目）。 */
const historyTokenOrder = [];
/** 已关闭（UI 关闭）但历史条目尚未退掉的 token（非栈顶同时关闭时会在稍后随栈顶一起退）。 */
const closedHistoryTokens = new Set();

function currentDocument() {
  return typeof document !== "undefined" ? document : null;
}

function historyPushState(state) {
  if (typeof history === "undefined" || typeof history.pushState !== "function") return false;
  try {
    history.pushState(state, "");
    return true;
  } catch {
    return false;
  }
}

function historyBack() {
  if (typeof history === "undefined" || typeof history.back !== "function") return false;
  try {
    history.back();
    return true;
  } catch {
    return false;
  }
}

function historyModalToken() {
  if (typeof history === "undefined") return null;
  const state = history.state;
  return state && typeof state === "object" && typeof state.modalToken === "string" ? state.modalToken : null;
}

function modalElement(idOrEl) {
  if (!idOrEl) return null;
  if (typeof idOrEl !== "string") return idOrEl;
  const doc = currentDocument();
  return doc && typeof doc.getElementById === "function" ? doc.getElementById(idOrEl) : null;
}

function modalIdOf(idOrEl, el) {
  if (typeof idOrEl === "string") return idOrEl;
  return el && el.id ? el.id : "";
}

function focusFirstIn(modal, opener) {
  if (!modal) return;
  openerByModal.set(modal, opener ?? null);
  if (typeof modal.querySelectorAll !== "function") return;
  for (const el of modal.querySelectorAll(FOCUSABLE)) {
    if (el.disabled === true) continue;
    if (typeof el.closest === "function" && el.closest("[hidden]")) continue;
    if (typeof el.focus === "function") {
      el.focus();
      return;
    }
  }
}

function restoreOpener(modal, opener) {
  if (modal) openerByModal.delete(modal);
  if (!opener || opener.isConnected === false) return;
  if (typeof opener.focus === "function") opener.focus();
}

function isNativeDialog(el) {
  return Boolean(el) && el.tagName === "DIALOG" && typeof el.showModal === "function" && typeof el.close === "function";
}

/** 首屏初始化：原生 dialog 默认无 hidden 属性（closed = 无 open），补 hidden=true 保持旧 `.hidden` 语义。 */
function initNativeDialogs() {
  const doc = currentDocument();
  if (!doc || typeof doc.querySelectorAll !== "function") return;
  for (const el of doc.querySelectorAll("dialog.modal")) {
    if (el && el.open !== true) el.hidden = true;
  }
}

/** 显示弹层元素：原生 dialog 走 showModal()（top-layer/焦点圈定/背景 inert），其余靠 hidden 开关。 */
function showModalElement(el) {
  if (!el || el.tagName !== "DIALOG") return;
  if (typeof el.showModal === "function") {
    try {
      if (el.open !== true) el.showModal();
      return;
    } catch {
      // 非连接/环境不支持：降级为非模态 open 属性（样式仍由 .modal 兜底）。
    }
  }
  if (typeof el.setAttribute === "function") {
    el.setAttribute("open", "");
    if (el.style) el.style.background = "rgba(6, 8, 12, 0.62)";
  }
}

/** 隐藏弹层元素：原生 dialog 走 close() 并移除 open 属性，其它靠 hidden 开关。 */
function hideModalElement(el) {
  if (!el) return;
  if (el.tagName === "DIALOG") {
    if (typeof el.close === "function") {
      try {
        if (el.open === true) el.close();
      } catch {
        // 已关闭/未连接：忽略，后面仍会清 open 属性。
      }
    }
    if (typeof el.removeAttribute === "function") el.removeAttribute("open");
    if (el.style) el.style.background = "";
  }
  el.hidden = true;
}

function backgroundElements(modal) {
  const doc = currentDocument();
  if (!doc || typeof doc.getElementById !== "function") return [];
  const out = [];
  for (const id of BACKGROUND_IDS) {
    const el = doc.getElementById(id);
    if (!el) continue;
    if (el === modal) continue;
    if (typeof el.contains === "function" && el.contains(modal)) continue;
    out.push(el);
  }
  return out;
}

/** 栈从空变非空：给背景主容器加 inert/aria-hidden，并记住原值以便栈空还原。 */
function applyBackgroundInert(modal) {
  if (backgroundInertState || modalStack.length !== 1) return;
  const els = backgroundElements(modal);
  backgroundInertState = new Map();
  for (const el of els) {
    const previous = {
      inert: el.inert === true,
      ariaHidden: typeof el.getAttribute === "function" ? el.getAttribute("aria-hidden") : null,
    };
    backgroundInertState.set(el, previous);
    el.inert = true;
    if (typeof el.setAttribute === "function") el.setAttribute("aria-hidden", "true");
  }
}

function restoreBackgroundInert() {
  if (!backgroundInertState) return;
  for (const [el, previous] of backgroundInertState) {
    el.inert = previous.inert;
    if (previous.ariaHidden === null) {
      if (typeof el.removeAttribute === "function") el.removeAttribute("aria-hidden");
    } else if (typeof el.setAttribute === "function") {
      el.setAttribute("aria-hidden", previous.ariaHidden);
    }
  }
  backgroundInertState = null;
}

/** 栈顶弹层内可聚焦元素（去掉 disabled 与 hidden 子树）。 */
function focusableIn(modal) {
  if (!modal || typeof modal.querySelectorAll !== "function") return [];
  const out = [];
  for (const el of modal.querySelectorAll(FOCUSABLE)) {
    if (!el || el.disabled === true) continue;
    if (typeof el.closest === "function" && el.closest("[hidden]")) continue;
    out.push(el);
  }
  return out;
}

/** Tab 循环留在栈顶弹层内（焦点落在弹层外时拉回首/尾项）。 */
function trapFocusKeydown(event) {
  if (!event || event.key !== "Tab") return;
  const top = modalStack[modalStack.length - 1];
  if (!top) return;
  const list = focusableIn(top.el);
  const doc = currentDocument();
  const active = doc ? doc.activeElement : null;
  if (!list.length) {
    if (typeof event.preventDefault === "function") event.preventDefault();
    return;
  }
  const first = list[0];
  const last = list[list.length - 1];
  const index = list.indexOf(active);
  const shift = event.shiftKey === true;
  if (index < 0) {
    if (typeof event.preventDefault === "function") event.preventDefault();
    const target = shift ? last : first;
    if (typeof target.focus === "function") target.focus();
    return;
  }
  if (shift && active === first) {
    if (typeof event.preventDefault === "function") event.preventDefault();
    if (typeof last.focus === "function") last.focus();
  } else if (!shift && active === last) {
    if (typeof event.preventDefault === "function") event.preventDefault();
    if (typeof first.focus === "function") first.focus();
  }
}

function ensureFocusTrapBound() {
  if (focusTrapBound) return;
  const doc = currentDocument();
  if (!doc || typeof doc.addEventListener !== "function") return;
  doc.addEventListener("keydown", trapFocusKeydown);
  focusTrapBound = true;
}

/** 原生 dialog：cancel（Esc 关闭请求）统一走 closeTopModal；close 兜底同步栈/历史。 */
function bindNativeDialog(el) {
  if (!isNativeDialog(el) || nativeDialogBound.has(el)) return;
  nativeDialogBound.add(el);
  if (typeof el.addEventListener !== "function") return;
  el.addEventListener("cancel", (event) => {
    if (event && typeof event.preventDefault === "function") event.preventDefault();
    closeTopModal();
  });
  el.addEventListener("close", () => {
    if (modalStack.some((entry) => entry.el === el)) closeModal(el);
  });
}

/** 弹层显示后调用：记住打开前的焦点，聚焦弹层里第一个可见的可交互元素（找不到就不抢焦点）。 */
export function modalOpened(modal) {
  const doc = typeof document !== "undefined" ? document : null;
  if (!modal || !doc) return;
  focusFirstIn(modal, doc.activeElement ?? null);
}

/** 弹层隐藏后调用：把焦点还给打开弹层前的元素（已从文档移除就不还）。 */
export function modalClosed(modal) {
  if (!modal) return;
  const opener = openerByModal.get(modal) ?? null;
  restoreOpener(modal, opener);
}

/** 注册弹层关闭器：closeTopModal() 命中栈顶 id 时调用它（由模块在自身 close 函数里 closeModal(id)）。 */
export function registerModalCloser(id, closer) {
  if (typeof id === "string" && typeof closer === "function") modalClosers.set(id, closer);
}

/**
 * 当前是否有任意弹层打开（返回键逐级处理用）：弹层已有 history/popstate 链路，
 * 薄壳返回键处理器看到 true 就不抢返回键，交回壳走 history.back() 关栈顶，保持既有行为。
 */
export function hasOpenModal() {
  return modalStack.length > 0;
}

/** 当前是否打开（以打开栈为准；closeModal 后立刻为 false）。 */
export function isModalOpen(idOrEl) {
  const el = modalElement(idOrEl);
  const id = modalIdOf(idOrEl, el);
  return modalStack.some((entry) => entry.id === id);
}

/**
 * 打开弹层：入栈 + 记录 opener + 聚焦首个可交互元素 + hidden=false + 压一条历史。
 * 已在栈里时不重复入栈/压历史（重复 open 幂等，仍确保 visible）。
 */
export function openModal(idOrEl, options = {}) {
  const el = modalElement(idOrEl);
  const id = modalIdOf(idOrEl, el);
  if (!el || !id) return false;
  el.hidden = false;
  if (modalStack.some((entry) => entry.id === id)) {
    showModalElement(el);
    return true;
  }
  ensurePopStateBound();
  ensureFocusTrapBound();
  const doc = currentDocument();
  const opener = Object.prototype.hasOwnProperty.call(options, "opener")
    ? options.opener
    : doc
      ? doc.activeElement ?? null
      : null;
  const token = `modal-${++tokenSeq}`;
  const pushed = options.history !== false ? historyPushState({ modal: id, modalToken: token }) : false;
  if (pushed) historyTokenOrder.push(token);
  modalStack.push({ id, el, opener, token, pushed });
  applyBackgroundInert(el);
  bindNativeDialog(el);
  showModalElement(el);
  focusFirstIn(el, opener);
  refreshSecureScreen(); // T7/L3-7：敏感弹层（设置/密码审批）打开 ⇒ 薄壳按页 FLAG_SECURE（无桥 no-op）
  return true;
}

/**
 * 关闭指定弹层：出栈 + hidden=true + 还焦点；若它是栈顶且压过历史，回收那一条（history.back）。
 * 不在栈里时仍幂等隐藏，但不碰历史（兼容旧直接 hidden 路径）。
 */
export function closeModal(idOrEl, options = {}) {
  const el = modalElement(idOrEl);
  const id = modalIdOf(idOrEl, el);
  const index = modalStack.findIndex((entry) => entry.id === id);
  if (index < 0) {
    hideModalElement(el);
    refreshSecureScreen();
    return false;
  }
  const [entry] = modalStack.splice(index, 1);
  // 先从栈移除再 close()：原生 dialog 的 close 事件兜底回调看到栈里已无此项，不会重复关闭。
  hideModalElement(entry.el);
  if (modalStack.length === 0) restoreBackgroundInert();
  restoreOpener(entry.el, entry.opener);
  refreshSecureScreen(); // T7/L3-7：敏感弹层关闭 ⇒ 收起薄壳 FLAG_SECURE（其余敏感弹层还开着则保持）
  const fromHistory = options.fromHistory === true || closingFromHistory;
  if (entry.pushed) {
    if (fromHistory) {
      // popstate 已经由浏览器退回：只把它从本地顺序表摘掉，不再 back。
      const at = historyTokenOrder.lastIndexOf(entry.token);
      if (at >= 0) historyTokenOrder.splice(at, 1);
      closedHistoryTokens.delete(entry.token);
    } else {
      closedHistoryTokens.add(entry.token);
      flushClosedHistory();
    }
  }
  return true;
}

/** 统一分派：关闭栈顶弹层（Esc / 浏览器返回共用；有注册 closer 走它，否则兜底 closeModal）。 */
export function closeTopModal(options = {}) {
  const top = modalStack[modalStack.length - 1];
  if (!top) return false;
  const fromHistory = options.fromHistory === true;
  closingFromHistory = fromHistory;
  try {
    const closer = modalClosers.get(top.id);
    if (typeof closer === "function") closer();
    if (modalStack.some((entry) => entry.id === top.id)) closeModal(top.id, { fromHistory });
  } finally {
    closingFromHistory = false;
  }
  return true;
}

/**
 * 回收已关闭弹层占用的历史条目：当前历史指针若停在已关闭的 token 上，就退一条并继续对齐；
 * 非栈顶先关时它的条目留在中间，等上面的栈顶关闭时一起退掉（避免残留导致返回多次才退页）。
 */
function flushClosedHistory() {
  const current = historyModalToken();
  if (!current) {
    while (historyTokenOrder.length && closedHistoryTokens.has(historyTokenOrder[historyTokenOrder.length - 1])) {
      closedHistoryTokens.delete(historyTokenOrder.pop());
    }
    return;
  }
  if (!closedHistoryTokens.has(current)) return;
  while (historyTokenOrder.length && historyTokenOrder[historyTokenOrder.length - 1] !== current) {
    const trailing = historyTokenOrder[historyTokenOrder.length - 1];
    if (!closedHistoryTokens.has(trailing)) break;
    historyTokenOrder.pop();
    closedHistoryTokens.delete(trailing);
  }
  if (historyTokenOrder[historyTokenOrder.length - 1] === current) {
    historyTokenOrder.pop();
    closedHistoryTokens.delete(current);
  }
  const nextToken = historyTokenOrder.length ? historyTokenOrder[historyTokenOrder.length - 1] : null;
  requestHistoryBack(nextToken);
}

function requestHistoryBack(expectedToken) {
  if (typeof history === "undefined" || typeof history.back !== "function") return;
  expectedBackTokens.push(expectedToken);
  if (!historyBack()) expectedBackTokens.pop();
}

function popStateToken(event) {
  const state = event && event.state;
  return state && typeof state === "object" && typeof state.modalToken === "string" ? state.modalToken : null;
}

function ensurePopStateBound() {
  if (popstateBound) return;
  const win = typeof window !== "undefined" ? window : null;
  if (!win || typeof win.addEventListener !== "function") return;
  win.addEventListener("popstate", onPopState);
  popstateBound = true;
}

/** 浏览器返回：关栈顶（不主动再 back）；若落在已关闭/错位的弹层条目上，继续对齐到栈顶或基准页。 */
function onPopState(event) {
  const landed = popStateToken(event);
  if (expectedBackTokens.length && expectedBackTokens[0] === landed) {
    expectedBackTokens.shift();
    flushClosedHistory();
    return;
  }
  if (modalStack.length === 0) {
    // 落在关闭后的残条上（例：非栈顶被关）：主动退到基准页，避免返回多次才退页。
    if (landed && !modalStack.some((entry) => entry.token === landed)) requestHistoryBack(null);
    return;
  }
  const top = modalStack[modalStack.length - 1];
  if (landed === top.token) return;
  closeTopModal({ fromHistory: true });
  const nextTop = modalStack[modalStack.length - 1] ?? null;
  const atToken = historyModalToken() ?? landed;
  if (atToken && (!nextTop || atToken !== nextTop.token)) {
    requestHistoryBack(nextTop && nextTop.pushed ? nextTop.token : null);
  }
}

initNativeDialogs();
ensurePopStateBound();
