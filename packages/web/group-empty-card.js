// 空分组引导卡（web-group-ux-r2 §3⑤）：选中自定义分组且可见工作区为 0 时渲染的引导卡。
// 纯 DOM 构造叶子（只依赖 i18n）；点击委托由 sessions.js 在稳定容器 `#session-list` 上处理。
import { t } from "./i18n.js";

/**
 * @param {string} groupId 当前选中的自定义分组 id
 * @returns {HTMLElement}
 */
export function buildEmptyGroupCard(groupId) {
  const card = document.createElement("div");
  card.className = "empty-group-card";
  card.dataset.groupId = groupId;
  const title = document.createElement("p");
  title.className = "empty-group-title";
  title.textContent = t("drawer.groupEmptyTitle");
  const hint = document.createElement("p");
  hint.className = "hint small empty-group-hint";
  hint.textContent = t("drawer.groupEmptyHint");
  const add = document.createElement("button");
  add.type = "button";
  add.className = "btn primary group-empty-add";
  add.dataset.groupId = groupId;
  add.textContent = t("drawer.groupEmptyAdd");
  add.setAttribute("aria-label", t("drawer.groupEmptyAdd"));
  card.append(title, hint, add);
  return card;
}
