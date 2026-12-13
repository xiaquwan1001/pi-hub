// 抽屉会话行的状态语义（双端对齐 A1）：进行中 = 蓝色细环/蓝点，未读 = 每工作区最新一条绿点。
// 为什么单独一个叶子模块：真源是安卓 `Ui.kt#statusBadge()` + `newestIdsByWorkspace()`，
// 这组口径既要给抽屉渲染用、又要在 node 里单测（`test/web-model.mjs`）；`model.js` 已顶到
// 800 行模块门（`test/web-modules.mjs` S2），按「超了就拆域叶子模块」的口径搬出来。
// 不 import 任何东西：纯函数，浏览器与 node 都能直接跑。
"use strict";

/**
 * 抽屉会话行的状态标记（网页版的「进行中 / 完成未读」）：
 * - `streaming`：live 且状态 ∈ starting/running/thinking/compacting ⇒ 蓝色细环转圈
 *   （与安卓 `Ui.kt#statusBadge()` 的 SPINNER 同表；`starting` 是两轮之间的瞬态，漏了会让行首空一下）；
 *   **安卓规则 1 的一比一对应**：`lastStatus == "running"` 不看 `live`/`status` 也算进行中
 *   （`src/server.mjs#rowLastStatus()` 在 `isStreaming/isCompacting` 为真而 `status` 还是 `idle` 时
 *   就写 `lastStatus = "running"`，漏了这条会出现「安卓在转圈、web 整行无标记」）。
 * - `unread`：**单行的**「更新晚于本机已读」事实。抽屉**不直接**用它上色：绿点口径是
 *   「每个工作区最新一条已完成未读」，由 `newestUnreadIdsByWorkspace()` 收窄后才画
 *   （安卓同一条：`newestIdsByWorkspace()` 归一，旧会话不追溯）。
 *
 * 已读时间戳只存 localStorage（`pihub.readAt`）：跨设备不一致是可接受的，
 * 服务端没有「谁读过」的口径，也不该为这个加接口。
 */
export function sessionIndicator(row, { readAtMs = 0, isCurrent = false } = {}) {
  const status = String(row?.status ?? "").trim().toLowerCase();
  const last = String(row?.lastStatus ?? "").trim().toLowerCase();
  const live = Boolean(row?.live);
  const streaming = (live && ["starting", "running", "thinking", "compacting"].includes(status)) || last === "running";
  const updated = Date.parse(row?.updatedAt ?? "");
  const seen = Number(readAtMs) || 0;
  const unread = !streaming && !isCurrent && Number.isFinite(updated) && updated > seen;
  return { streaming, unread };
}

/**
 * 「已完成」三态：`lastStatus` 缺失/空（老服务端不报这个字段）与 `done` 都算完成；
 * `running`/`error`/`aborted` 都不算（对齐安卓 `statusBadge()` 的 `last == null || last == "done"`）。
 */
function isCompletedRow(row) {
  const last = String(row?.lastStatus ?? "").trim().toLowerCase();
  return last === "" || last === "done";
}

/**
 * 每个工作区**最新一条已完成未读**会话的 id 集合（抽屉绿点的唯一口径）。
 *
 * 与安卓 `Ui.kt#newestIdsByWorkspace()` + `statusBadge()` 同义：绿点不追溯——同工作区里更旧的那些
 * 即使未读也不给绿（用户 R2），这样「有新东西」不会被历史噪声长期点亮。判定链：
 * 1. 组内按 `updatedAt` 取最大者（同值取 id 字典序最小 ⇒ 与输入顺序无关）；
 * 2. 该条不是当前会话、不是进行中（`sessionIndicator().streaming`）、`lastStatus` 是完成态；
 * 3. `updatedAt` 晚于本机已读时间戳。
 *
 * @param {Array<{rows?:Array<any>}>} groups 抽屉分组（`drawer.js#groupSessions` 的产物，只读 `rows`）
 * @param {{readAtMs?:Record<string,number>|Map<string,number>|((id:string)=>number), currentId?:string|null}} [opts]
 *   `readAtMs` = 已读时间戳映射（就是 localStorage `pihub.readAt`：会话 id → 毫秒）
 * @returns {Set<string>}
 */
export function newestUnreadIdsByWorkspace(groups, { readAtMs = {}, currentId = null } = {}) {
  const out = new Set();
  const readOf = (id) => {
    let v;
    if (typeof readAtMs === "function") v = readAtMs(id);
    else if (readAtMs instanceof Map) v = readAtMs.get(id);
    else v = readAtMs?.[id];
    return Number(v) || 0;
  };
  const ms = (row) => Date.parse(row?.updatedAt ?? "");
  for (const group of Array.isArray(groups) ? groups : []) {
    const rows = Array.isArray(group?.rows) ? group.rows : [];
    let newest = null;
    for (const row of rows) {
      if (!row || typeof row !== "object" || !row.id) continue;
      const at = ms(row);
      if (!Number.isFinite(at)) continue;
      if (!newest) {
        newest = row;
        continue;
      }
      const prev = ms(newest);
      if (at > prev || (at === prev && String(row.id) < String(newest.id))) newest = row;
    }
    if (!newest || newest.id === currentId) continue;
    if (!isCompletedRow(newest)) continue;
    if (sessionIndicator(newest).streaming) continue;
    if (ms(newest) > readOf(newest.id)) out.add(newest.id);
  }
  return out;
}
