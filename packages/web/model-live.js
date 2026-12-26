// 活跃会话计数入口（dual-client-align-r2 B-14；U8=A：web 保持 #live-slot，纯函数口径双端同值）。
// 纯叶：node 可直接 import；X9 liveness 语义在 model-status.js（liveLivenessOf），这里只管 count/cap 视图。
"use strict";

import { t } from "./i18n.js";

/** 上限来源标签（settings.json / PI_HUB_MAX_LIVE / 默认值）——设置面与徽标 title 共用一份。 */
export const MAX_LIVE_SOURCE_LABEL = { settings: "settings.json", env: "PI_HUB_MAX_LIVE" };
export function maxLiveSourceLabel(source) {
  return source === "default" ? t("settings.maxLiveSourceDefault") : MAX_LIVE_SOURCE_LABEL[source] ?? source;
}

/**
 * 活跃会话计数视图：`text = "<count>/<cap>"`、`full = count >= cap (cap>0)`、`over = count > cap (cap>0)`。
 * cap=0（不限）不产生 NaN，也不判满；坏值按 0。对齐夹具 live-slot-*。
 * @param {number} count
 * @param {number} cap
 * @returns {{text:string, full:boolean, over:boolean}}
 */
export function liveSlotView(count, cap) {
  const n = Number.isFinite(Number(count)) ? Math.max(0, Math.trunc(Number(count))) : 0;
  const c = Number.isFinite(Number(cap)) ? Math.max(0, Math.trunc(Number(cap))) : 0;
  return { text: `${n}/${c}`, full: c > 0 && n >= c, over: c > 0 && n > c };
}
