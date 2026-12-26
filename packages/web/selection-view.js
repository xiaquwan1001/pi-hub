// 多选态的行内视觉（D11，dispatch-r14 W-MULTI）：只在会话行上挂「选择中 / 选中」类与勾选标记。
// 独立叶子模块：drawer.js 每次整棵重画列表时要调它，而 selection.js 又反向依赖 drawer.js#renderDrawer
// —— 不放这里就会成 import 环（web-modules S3）。

/**
 * 给一行会话元素挂多选态：`selecting` = 抽屉处于会话多选态（露出勾选槽位），`selected` = 本行已选中。
 * 未多选时只清类、不造节点（行文本零变化）。
 * @param {HTMLElement} item `.session-item`
 * @param {{selecting?:boolean, selected?:boolean}} [flags]
 */
export function decorateSessionRow(item, { selecting = false, selected = false } = {}) {
  if (!item) return;
  item.classList.toggle("selecting", Boolean(selecting));
  item.classList.toggle("selected", Boolean(selected));
  if (!selecting) return;
  const check = document.createElement("span");
  check.className = "session-check";
  check.setAttribute("aria-hidden", "true");
  check.textContent = selected ? "✓" : "";
  item.append(check);
}
