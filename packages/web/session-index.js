// 会话级渲染索引（state.byKey / state.cardByCallId / progress.entryIndex）的唯一维护点。
// 整屏重画（messages.js#renderMessages）与增量 prepend（scroll-prepend.js#prependHistoryItems）必须同口径重建，
// 否则工具卡收口（cardByCallId）/ 检查点跳转（progress.entryIndex）/ live 续接（byKey）会随路径不同退化。
"use strict";

/**
 * 按 items 重建三张索引（先清空再填）。
 * @param {{items?:Array<any>, byKey?:Map<any,any>, cardByCallId?:Map<any,any>, progress?:{entryIndex?:Map<any,number>}}} input
 */
export function rebuildSessionIndex({ items, byKey, cardByCallId, progress } = {}) {
  const list = Array.isArray(items) ? items : [];
  byKey?.clear?.();
  cardByCallId?.clear?.();
  if (progress) progress.entryIndex = new Map();
  list.forEach((item, index) => {
    if (!item) return;
    if (item.key) byKey?.set?.(item.key, item);
    // 刻度/跳转按 entryId 认条目：拿不到就说明这条检查点还没加载（跳转会走 around 拉页）
    if (item.entryId) progress?.entryIndex?.set?.(item.entryId, index);
    for (const block of item.blocks ?? []) {
      if (block.kind === "toolCall" && block.tool?.id) cardByCallId?.set?.(block.tool.id, { item, block, tool: block.tool });
    }
  });
  return progress?.entryIndex;
}
