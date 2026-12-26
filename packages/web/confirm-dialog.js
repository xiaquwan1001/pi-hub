// 统一确认框（client-audit 03 W12）：替代 window.confirm 的原生阻塞对话框。
// 为什么需要：自绘 <section class="modal"> 体系里已有 .modal/.modal-card/.modal-actions 样式，
// 但 7 处二次确认仍用 window.confirm（阻塞主线程、样式/焦点/键盘语义与全站不一致）。
// 这里造一个小单例确认框（role="alertdialog" + aria-modal），返回 Promise<boolean>：
//   - Esc / 点遮罩 / 取消键 ⇒ false；确认键 ⇒ true；
//   - 打开记 opener、关闭还焦点；同一时刻只存在一个确认框（后开先解前一个为 false）。
// 不用 <dialog> 标签（web-framework-adapt 的静态断言与既有 14 个 section.modal 体系暂不迁）。
import { t } from "./i18n.js";

let current = null;

function finish(ok) {
  const open = current;
  if (!open) return;
  current = null;
  if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
    document.removeEventListener("keydown", open.onKey, true);
  }
  open.root?.remove?.();
  if (open.opener && typeof open.opener.focus === "function") open.opener.focus();
  open.resolve(Boolean(ok));
}

function onKeyDown(event) {
  if (!current) return;
  if (event?.key === "Escape") {
    event.preventDefault?.();
    event.stopPropagation?.();
    finish(false);
    return;
  }
}

function onClick(event) {
  if (!current) return;
  const target = event?.target;
  if (target === current.root || target === current.backdrop) {
    finish(false);
    return;
  }
  const act = target?.dataset?.confirmAct ?? "";
  if (act === "ok") finish(true);
  else if (act === "cancel") finish(false);
}

/**
 * 打开确认框。
 * @param {{message:string, confirmLabel?:string, cancelLabel?:string, danger?:boolean}} options
 * @returns {Promise<boolean>}
 */
export function confirmDialog(options = {}) {
  if (current) finish(false);
  const doc = typeof document !== "undefined" ? document : null;
  if (!doc) return Promise.resolve(false);
  const opener = doc.activeElement ?? null;
  const root = doc.createElement("section");
  root.className = "modal confirm-dialog";
  root.id = "confirm-dialog";
  root.setAttribute("role", "alertdialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-labelledby", "confirm-dialog-message");
  const card = doc.createElement("div");
  card.className = "modal-card confirm-card";
  const message = doc.createElement("p");
  message.id = "confirm-dialog-message";
  message.className = "confirm-message";
  message.textContent = String(options.message ?? "");
  const actions = doc.createElement("div");
  actions.className = "modal-actions";
  const cancel = doc.createElement("button");
  cancel.type = "button";
  cancel.className = "btn";
  cancel.dataset.confirmAct = "cancel";
  cancel.textContent = options.cancelLabel ?? t("common.cancel");
  const ok = doc.createElement("button");
  ok.type = "button";
  ok.className = "btn " + (options.danger ? "danger" : "primary");
  ok.dataset.confirmAct = "ok";
  ok.textContent = options.confirmLabel ?? t("uiRequest.ok");
  actions.append(cancel, ok);
  card.append(message, actions);
  root.append(card);
  doc.body?.append(root);
  const promise = new Promise((resolve) => {
    current = { root, backdrop: root, opener, resolve, onKey: onKeyDown };
  });
  root.addEventListener("click", onClick);
  // capture：Esc 先关确认框并吃掉事件，避免背后的弹层（如设置面里的插件管理）被同一 Esc 一起关掉
  doc.addEventListener("keydown", onKeyDown, true);
  if (typeof cancel.focus === "function") cancel.focus();
  return promise;
}

/** 当前是否有确认框打开（供测试/上层判态）。 */
export function isConfirmDialogOpen() {
  return Boolean(current);
}
