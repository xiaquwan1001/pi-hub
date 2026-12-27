// 薄壳专用文案/标题覆盖（仅 html.pihub-shell 生效；浏览器直连无副作用）。
// 放独立叶子模块：panels.applyLocale（i18n DOM 落盘后）与 shell-mobile（shell-ready 后）都可调用，
// 不引入 panels ↔ shell-mobile 的 import 环。
import { t } from "./i18n.js";
import { shellUiActive } from "./platform-shell.js";

/** 输入条短占位（旧端「给 Pi 发送消息…」）+ 空标题「Pi」（两处都只在薄壳里改）。 */
export function applyShellLocaleOverrides() {
  if (!shellUiActive()) return;
  const prompt = typeof document !== "undefined" ? document.getElementById("prompt") : null;
  if (prompt) prompt.setAttribute("placeholder", t("shell.promptPlaceholder"));
  const title = typeof document !== "undefined" ? document.getElementById("session-title") : null;
  if (title && title.textContent === "pi hub") title.textContent = "Pi";
}
