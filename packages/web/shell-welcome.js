// 薄壳空首页/欢迎态（UI-PARITY-R1 P0-4；仅 html.pihub-shell 无消息时由 messages.js#renderMessages 渲染）。
// 参考旧原生 EmptyState：π 圆标 + 「有什么可以帮您的？」 + 两个建议 chip（点选填进 composer 草稿并聚焦，不自动发送）
// + 当前工作目录 chip（FIX-B P2：点击切换工作目录，复用现有 cwd-picker）。
// 浏览器直连不创建（renderMessages 仍画原来的 .empty 提示）；点击走 pointerdown/keydown，不新增 click 监听（A12 基线不动）。
import { STORE_KEYS, state, store } from "./state.js";
import { t } from "./i18n.js";
import { draftCwdOfKey } from "./compose.js";
import { displayPathLabel } from "./model-view.js";

/** 把建议文案填进输入框草稿并聚焦（input 事件触发原有 saveDraft + autosize；不触发发送）。 */
function fillSuggestion(key) {
  const prompt = typeof document !== "undefined" ? document.getElementById("prompt") : null;
  if (!prompt) return;
  prompt.value = t(key);
  prompt.dispatchEvent(new Event("input", { bubbles: true }));
  prompt.focus();
}

/** 当前欢迎态工作目录：优先当前草稿键 n:<cwd>，其次上次工作区/会话 cwd。 */
function currentWelcomeCwd() {
  const draft = String(draftCwdOfKey(state.draftKey) || "").trim();
  if (draft) return draft;
  const session = String(state.session?.cwd || "").trim();
  if (session) return session;
  return String(store(STORE_KEYS.cwd) || "").trim();
}

/** 构造薄壳欢迎态 DOM。 */
export function buildShellWelcome({ onPickCwd = null } = {}) {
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
  const cwd = currentWelcomeCwd();
  const cwdChip = document.createElement("button");
  cwdChip.type = "button";
  cwdChip.className = "welcome-chip welcome-cwd-chip";
  cwdChip.dataset.cwd = cwd;
  cwdChip.textContent = cwd
    ? t("shell.workdirChip", { path: displayPathLabel(cwd, null) })
    : t("shell.workdirSelect");
  cwdChip.title = cwd || t("shell.workdirSelect");
  const pickCwd = () => {
    if (typeof onPickCwd === "function") onPickCwd(cwdChip);
  };
  cwdChip.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    pickCwd();
  });
  cwdChip.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    pickCwd();
  });
  chips.append(cwdChip);
  wrap.append(logo, title, chips);
  return wrap;
}
