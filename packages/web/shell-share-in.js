// 外部分享入（T7 切换前置 / L3-3）：薄壳把其他 App 分享来的文本交给 web，web 只做一件事——
// 填进**当前**输入草稿（不自动发送、不投别的会话）。当前没开会话时落「新会话」草稿键（composer 的当前草稿）。
// 桥访问（`PiHubShell.onShareIncoming` / `pihub:shell-ready` 竞态 / `takePendingShare()` 兜底）全在
// platform-shell.js；本模块只管语义落点与去重。

import { $, state } from "./state.js";
import { autosize, saveDraft } from "./composer.js";
import { toast } from "./net.js";
import { t } from "./i18n.js";
import { shellBindIncomingShare } from "./platform-shell.js";
// T14：薄壳移动端仿原生交互接线（自动朗读 / ＋面板外部收起与三行入口 / 抽屉顶栏滚动收起）。
import { bindShellMobile } from "./shell-mobile.js";

/** 同一条分享的去重窗口：shim 回调与 pendingShare 兜底理论上互斥，重复到达只可能是同一次投递。 */
const SHARE_DEDUPE_MS = 2000;

let lastKey = "";
let lastAt = 0;

/** 把外部分享文本追加进当前输入草稿（已有草稿非空 ⇒ 换行接在后面，不覆盖用户正在写的字）。 */
function consumeIncomingShare(payload) {
  const text = String(payload?.text ?? "").trim();
  if (!text) return;
  const key = `${String(payload?.subject ?? "")}\u0000${text}`;
  const now = Date.now();
  if (key === lastKey && now - lastAt < SHARE_DEDUPE_MS) return;
  lastKey = key;
  lastAt = now;
  const input = $("prompt");
  if (!input) return;
  const current = String(input.value ?? "");
  const next = current.trim() ? `${current.replace(/\s+$/, "")}\n${text}` : text;
  input.value = next;
  saveDraft(state.draftKey, next);
  autosize();
  toast(t("shell.shareIncoming"));
}

/** 启动接线（app.js#wire 调一次）：注册薄壳外部分享入回调并消费已经排队的分享。 */
export function bindShareIncoming() {
  shellBindIncomingShare(consumeIncomingShare);
  bindShellMobile();
}
