// 固定会话 / 固定工作区（dispatch-r14 W-PIN）的纯逻辑：对齐安卓 `Pins.kt`（本地 prefs 语义，非协议字段）。
// 固定项存成**有序列表**（列表顺序就是抽屉里的置顶顺序）；本轮不做拖拽手势（REORDER_GESTURE_ENABLED=false），
// 只落「新固定追加末尾 / 幂等 toggle / 坏值回空表 / pinnedFirst 稳定置顶」这一组口径。
// 不碰 DOM / localStorage / 网络，node 可直接 import 单测（test/web-ui.mjs §27 W-PIN）。

import { t } from "./i18n.js";

/**
 * 本轮不出拖拽手势（对齐安卓 `Pins.kt#REORDER_GESTURE_ENABLED`）：`movePinned` 作为下一轮拖拽
 * 落定后的唯一写入口先落好并单测；当前 UI 没有任何 pointer/drag 监听。
 */
export const REORDER_GESTURE_ENABLED = false;

/**
 * 固定项按 `pinnedIds` 的顺序排在前面，其余保持输入顺序（稳定）。
 * 不在 `pinnedIds` 里的条目（已删除的会话 / 重命名过的工作区）当普通项处理，不报错；
 * 空 pins / 空列表原样返回。
 * @template T
 * @param {T[]} items
 * @param {string[]} pinnedIds
 * @param {(item: T) => string} idOf
 * @returns {T[]}
 */
export function pinnedFirst(items, pinnedIds, idOf) {
  if (!Array.isArray(items) || items.length === 0) return items;
  if (!Array.isArray(pinnedIds) || pinnedIds.length === 0) return items;
  const rank = new Map();
  pinnedIds.forEach((id, i) => {
    if (!rank.has(id)) rank.set(id, i);
  });
  const pinned = items.filter((it) => rank.has(idOf(it))).sort((a, b) => rank.get(idOf(a)) - rank.get(idOf(b)));
  if (pinned.length === 0) return items;
  const rest = items.filter((it) => !rank.has(idOf(it)));
  return [...pinned, ...rest];
}

/**
 * 有序列表移动（拖拽落地时唯一的写入口）：把 `from` 处的元素挪到 `to`。
 * 越界 / 非整数 / 同位置 → 原样返回。
 */
export function movePinned(list, from, to) {
  if (!Array.isArray(list) || !Number.isInteger(from) || !Number.isInteger(to)) return list;
  if (from < 0 || to < 0 || from >= list.length || to >= list.length || from === to) return list;
  const out = list.slice();
  out.splice(to, 0, out.splice(from, 1)[0]);
  return out;
}

/**
 * 固定 / 取消固定（幂等）：已在表里再点一次 = 取消；新固定项**追加到末尾**
 * （置顶区内最终顺序由用户后续拖拽决定，见 [REORDER_GESTURE_ENABLED]）。空 id 不改表。
 */
export function togglePinned(list, id) {
  const source = Array.isArray(list) ? list : [];
  if (typeof id !== "string" || id.trim() === "") return source;
  if (source.includes(id)) return source.filter((item) => item !== id);
  return [...new Set(source), id];
}

/**
 * 解析 localStorage 里的 JSON 字符串数组：坏值 / 缺失 / 非数组 / 非字符串元素 → 空表
 * （不崩、不清别人的数据），重复项按首次出现去重保序（对齐 `Pins.kt#parsePinned`）。
 * @param {string|null|undefined} raw
 * @returns {string[]}
 */
export function parsePinned(raw) {
  if (typeof raw !== "string") return [];
  const text = raw.trim();
  if (text.length < 2 || text[0] !== "[" || text[text.length - 1] !== "]") return [];
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed) || parsed.some((value) => typeof value !== "string")) return [];
  return [...new Set(parsed)];
}

/** [parsePinned] 的逆：写成 JSON 字符串数组（去重保序，与写入侧同一口径）。 */
export function serializePinned(list) {
  const items = Array.isArray(list) ? [...new Set(list.filter((value) => typeof value === "string"))] : [];
  return `[${items.map((value) => JSON.stringify(value)).join(",")}]`;
}

/** 会话行菜单的固定项文案（对齐任务口径：固定会话 / 取消固定会话）。 */
export function pinSessionMenuLabel(pinned) {
  return pinned ? t("pins.unpinSession") : t("pins.pinSession");
}

/** 工作区组菜单的固定项文案（固定工作区 / 取消固定工作区）。 */
export function pinWorkspaceMenuLabel(pinned) {
  return pinned ? t("pins.unpinWorkspace") : t("pins.pinWorkspace");
}
