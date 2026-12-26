// 桌面快捷键匹配（platform-intent-r1 B-8，纯函数）：Ctrl/⌘+K ⇒ 会话搜索，Ctrl/⌘+B ⇒ 折叠/展开侧栏。
// 为什么单独一个模型层叶子：`dialogs.js` 的 keydown 只按返回值分派（不在这里写第二份键位判定），
// 未匹配的组合键一律 `null`（不 preventDefault，不抢输入法）。
"use strict";

/** 快捷键动作枚举（值即返回值）。 */
export const HOTKEY_ACTIONS = Object.freeze({
  /** Ctrl/⌘+K：打开抽屉并聚焦会话搜索框。 */
  SEARCH: "search",
  /** Ctrl/⌘+B：折叠/展开侧栏（与参考端 sidebar.left.toggle 同一个键位习惯）。 */
  TOGGLE_DRAWER: "toggle-drawer",
});

/**
 * @param {{ctrlKey?: boolean, metaKey?: boolean, key?: string}} event
 * @returns {"search"|"toggle-drawer"|null}
 */
export function hotkeyAction(event) {
  if (!(event?.ctrlKey || event?.metaKey)) return null;
  const key = String(event?.key ?? "").toLowerCase();
  if (key === "k") return HOTKEY_ACTIONS.SEARCH;
  if (key === "b") return HOTKEY_ACTIONS.TOGGLE_DRAWER;
  return null;
}
