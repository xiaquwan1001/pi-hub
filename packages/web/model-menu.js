// 菜单项表与长按触发契约（dual-client-align-r2 B-19 / B-20；U10=A / R-6）。
// 纯叶：不碰 DOM；工作区组头菜单唯一 action-id 表（折叠项标 slot:"header"）+ 行长按 400ms 阈值判据。
"use strict";

/** 行长按阈值（与 X1 / state.js#LONG_PRESS_MS 同值 400ms）。 */
export const ROW_MENU_LONG_PRESS_MS = 400;

/**
 * 工作区组头菜单项表（唯一有序 action-id + 槽位）：
 * 空 path（未分类）只留组头折叠项；真实工作区按 export/share/copy-path/move/（已分组时 ungroup）/固定/活跃标记/隐藏或移出/删除 + fold(header)。
 * grouped=true ⇒ 在 move 之后加「移出分组」直达项 ungroup（web-group-ux-r2 D5，仅已分组时出现）；
 * custom=true ⇒ 用 remove（从侧边栏移出自定义工作区）替代 hide；fold 始终 slot:"header"（U10=A）。
 * @param {{path?:string,count?:number,pinned?:boolean,inactive?:boolean,custom?:boolean,grouped?:boolean}} [ctx]
 * @returns {Array<{id:string,slot:"menu"|"header"}>}
 */
export function workspaceMenuActions(ctx = {}) {
  const path = String(ctx?.path ?? "");
  if (!path) return [{ id: "fold", slot: "header" }];
  return [
    { id: "export", slot: "menu" },
    { id: "share", slot: "menu" },
    { id: "copy-path", slot: "menu" },
    { id: "move", slot: "menu" },
    ...(ctx?.grouped ? [{ id: "ungroup", slot: "menu" }] : []),
    { id: ctx?.pinned ? "unpin" : "pin", slot: "menu" },
    { id: ctx?.inactive ? "unmark-inactive" : "mark-inactive", slot: "menu" },
    { id: ctx?.custom ? "remove" : "hide", slot: "menu" },
    { id: "delete", slot: "menu" },
    { id: "fold", slot: "header" },
  ];
}

/**
 * 行长按触发判据（B-20）：按住时长 >= 阈值即触发（边界 400ms 触发、399ms 不触发）；
 * 非数值/负值一律 false（不误触）。与点击 ⋮ 共用同一目标（接线在 drawer.js）。
 * @param {number} pressedMs
 * @param {number} [thresholdMs]
 * @returns {boolean}
 */
export function rowMenuTrigger(pressedMs, thresholdMs = ROW_MENU_LONG_PRESS_MS) {
  const pressed = Number(pressedMs);
  const threshold = Number(thresholdMs);
  if (!Number.isFinite(pressed) || !Number.isFinite(threshold) || pressed < 0 || threshold <= 0) return false;
  return pressed >= threshold;
}
