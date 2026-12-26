// 会话删除帧（`session_deleted`）落到抽屉数据层的唯一口径：摘掉一行 + 全量计数同减。
// 为什么单独一个叶子模块：`model.js` 已顶到 800 行模块门（`test/web-modules.mjs` S2），
// 按 `model-status.js` 同口径搬出来；**不 import 任何东西** ⇒ 浏览器与 node 都能直接跑。
// 契约真源：dispatch-r7 PLAN §2.1（服务端 `DELETE /v1/sessions/:id?delete=1` 成功后广播
// `{type:"session_deleted",id,reason:"delete"}`；`stop` 不广播）。
// 会话删除帧（`session_deleted`）落到抽屉数据层的唯一口径：摘掉一行 + 全量计数同减。
// 为什么单独一个叶子模块：`model.js` 已顶到 800 行模块门（`test/web-modules.mjs` S2），
// 按 `model-status.js` 同口径搬出来；只依赖纯叶子 `i18n.js` ⇒ 浏览器与 node 都能直接跑。
// 契约真源：dispatch-r7 PLAN §2.1（服务端 `DELETE /v1/sessions/:id?delete=1` 成功后广播
// `{type:"session_deleted",id,reason:"delete"}`；`stop` 不广播）。
"use strict";

import { onLocaleChange, t } from "./i18n.js";

/** 「这个会话已被删除」提示的唯一文案（空视图复位与单测共用一份，不各写一份）。
 * 导出的 `let` 是**活绑定**：语言切换时由 `onLocaleChange` 刷新，引用方（`session-delete.js`）
 * 读到的永远是当前 locale 的文案。 */
export let SESSION_DELETED_NOTE = t("session.deletedNote");
onLocaleChange(() => {
  SESSION_DELETED_NOTE = t("session.deletedNote");
});

/**
 * 从抽屉列表里摘掉一条会话（`session_deleted` 帧的纯数据部分）。
 *
 * 三态（`test/web-model.mjs` 钉住）：
 * 1. **命中**：返回新数组，不含该 id；其余行顺序与对象引用都不动；`sessionTotal` 减 1（下限 0）。
 * 2. **不命中**（id 不在列表里 / 空 id / 坏入参）：**逐字返回入参那个数组**（同一实例），
 *    `sessionTotal` 原样转出 —— 服务端可能重复广播，重放不许把「加载更早（n/total）」的计数越减越小。
 * 3. `sessionTotal` 缺省/坏值：按已载入行数（`sessions.length`）当基数，仍保证「摘掉一行 ⇒ 计数减 1」。
 *
 * @param {any[]} sessions `state.sessions`（已载入的一页会话行）
 * @param {string} id 被删会话 id
 * @param {number} [sessionTotal] `state.sessionTotal`（服务端全量数）
 * @returns {{sessions:any[], sessionTotal:number, removed:boolean}}
 */
export function removeSessionRow(sessions, id, sessionTotal) {
  const list = Array.isArray(sessions) ? sessions : [];
  const total = Number.isFinite(Number(sessionTotal)) ? Math.max(0, Number(sessionTotal)) : list.length;
  const hit = typeof id === "string" && id !== "" && list.some((row) => row?.id === id);
  if (!hit) return { sessions: list, sessionTotal: total, removed: false };
  return { sessions: list.filter((row) => row?.id !== id), sessionTotal: Math.max(0, total - 1), removed: true };
}
