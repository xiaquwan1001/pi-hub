// 按页防截屏策略（T7 切换前置 / L3-7 `FLAG_SECURE`）：薄壳 WebView 里含令牌/凭据的界面进入时开、
// 离开时关（`PiHubNative.setSecureScreen`；无桥 no-op，浏览器直连行为不变）。
// 敏感面 = 登录页（令牌输入）+ 设置弹层（连接/主机信息）+ 通用 ui_request 掩码密码框（masked/sensitive）。
// 常驻 FLAG_SECURE 会禁掉普通会话页截图/录屏并让最近任务缩略图空白，所以只按页开（与旧端同口径）。
// 调用点：app.js（登录页进出）+ modal-focus.js（弹层开/关，统一入口）。
"use strict";

import { shellSetSecureScreen } from "./platform-shell.js";

/** 打开即视为含凭据的弹层 id（其余弹层不影响截屏）。 */
const SENSITIVE_MODAL_IDS = ["settings"];

function element(id) {
  if (typeof document === "undefined" || typeof document.getElementById !== "function") return null;
  return document.getElementById(id) ?? null;
}

function visible(id) {
  const el = element(id);
  return Boolean(el) && el.hidden === false;
}

/** 通用 ui_request 队首是否为 masked/sensitive（ui-request.js 在 #ui-requests.dataset.sensitive 标 "1"）。 */
function sensitiveUiRequestVisible() {
  const box = element("ui-requests");
  if (!box || box.hidden !== false) return false;
  return box.dataset?.sensitive === "1" || box.getAttribute?.("data-sensitive") === "1";
}

/** 按当前 DOM 判定敏感面是否在场，并把结果同步给薄壳（无桥 no-op）。 */
export function refreshSecureScreen() {
  const sensitive = visible("login") || SENSITIVE_MODAL_IDS.some((id) => visible(id)) || sensitiveUiRequestVisible();
  shellSetSecureScreen(sensitive);
}
