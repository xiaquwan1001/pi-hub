// 会话动作入口清单（dual-client-align-r2 B-10；U1=B：双端保留现有顶栏直达，项表唯一、入口位置端适配）。
// 纯叶：不碰 DOM/state，node 可直接 import；渲染层只调用（A14）。
"use strict";

/** 唯一有序会话动作项表（fork/export/share/compact/entries/usage；与安卓 SessionActions.kt 同序）。 */
export const SESSION_ACTION_IDS = Object.freeze(["fork", "export", "share", "compact", "entries", "usage"]);

/**
 * 会话动作入口清单：有会话才列入口，无会话返回空表（对齐夹具 session-actions-with-session / no-session）。
 * @param {boolean} hasSession
 * @returns {string[]}
 */
export function sessionActionIds(hasSession) {
  return hasSession === true ? [...SESSION_ACTION_IDS] : [];
}
