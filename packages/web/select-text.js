// 安卓薄壳专属「选择文本」二次窗口（mobile-menu-r1）：展示消息原始 Markdown（textContent，不渲染 HTML），
// 弹窗内 CSS 恢复可选中/复制片段（避开薄壳 .msg 禁选词限制）；桌面浏览器直连不进入（菜单项仅薄壳追加）。
"use strict";

import { $ } from "./state.js";
import { t } from "./i18n.js";
import { copyText } from "./clipboard.js";
import { toast } from "./net.js";
import { closeModal, openModal, registerModalCloser } from "./modal-focus.js";

let bound = false;

/** 打开「选择文本」弹窗并展示该消息的原始 Markdown（非渲染后 HTML）。 */
export function openSelectTextModal(text = "") {
  const body = $("select-text-body");
  if (body) body.textContent = String(text ?? "");
  openModal("select-text-modal");
}

/** 关闭「选择文本」弹窗（不动消息/选中态）。 */
export function closeSelectTextModal() {
  closeModal("select-text-modal");
}

registerModalCloser("select-text-modal", closeSelectTextModal);

/** 一次性绑定弹窗按钮/背景点击（由 dialogs.js#bindDialogs 调用）。 */
export function bindSelectTextModal() {
  if (bound) return;
  bound = true;
  $("select-text-close")?.addEventListener("click", () => closeSelectTextModal());
  $("select-text-copy")?.addEventListener("click", async () => {
    const text = $("select-text-body")?.textContent ?? "";
    const ok = await copyText(text);
    toast(t(ok ? "dialogs.copiedAll" : "dialogs.copyFailed"));
  });
  const modal = $("select-text-modal");
  modal?.addEventListener("click", (event) => {
    if (event.target === modal) closeSelectTextModal();
  });
}
