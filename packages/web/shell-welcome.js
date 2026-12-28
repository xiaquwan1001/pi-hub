// 薄壳空首页/欢迎态（UI-PARITY-R1 P0-4；仅 html.pihub-shell 无消息时由 messages.js#renderMessages 渲染）。
// 参考旧原生 EmptyState：π 圆标 + 「有什么可以帮您的？」 + 两个建议 chip（点选填进 composer 草稿并聚焦，不自动发送）。
// 浏览器直连不创建（renderMessages 仍画原来的 .empty 提示）；点击走 pointerdown/keydown，不新增 click 监听（A12 基线不动）。
import { t } from "./i18n.js";

/** 把建议文案填进输入框草稿并聚焦（input 事件触发原有 saveDraft + autosize；不触发发送）。 */
function fillSuggestion(key) {
  const prompt = typeof document !== "undefined" ? document.getElementById("prompt") : null;
  if (!prompt) return;
  prompt.value = t(key);
  prompt.dispatchEvent(new Event("input", { bubbles: true }));
  prompt.focus();
}

/** 构造薄壳欢迎态 DOM。 */
export function buildShellWelcome() {
  const wrap = document.createElement("div");
  wrap.className = "welcome";
  const logo = document.createElement("div");
  logo.className = "welcome-logo";
  logo.setAttribute("aria-hidden", "true");
  logo.textContent = "π";
  const title = document.createElement("h2");
  title.className = "welcome-title";
  title.textContent = t("shell.welcomeTitle");
  const chips = document.createElement("div");
  chips.className = "welcome-chips";
  for (const key of ["shell.suggestProjects", "shell.suggestToday"]) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "welcome-chip";
    chip.textContent = t(key);
    chip.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      fillSuggestion(key);
    });
    chip.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      fillSuggestion(key);
    });
    chips.append(chip);
  }
  wrap.append(logo, title, chips);
  return wrap;
}
