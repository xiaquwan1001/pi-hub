// web 端 L3 平台尺寸观察适配（client-audit 20261224 03-platform-adapt L-W6）：
// `ResizeObserver` 能力探测统一成 `typeof ResizeObserver === "function"`；不可用（旧浏览器/Node 假 DOM）
// 返回 no-op 清理函数，调用方不用各自写 `if ("ResizeObserver" in window)` 三种探测形式。
"use strict";

/**
 * 观察一个或多个元素的尺寸变化。
 * @param {Element|Element[]|null|undefined} targets 目标元素（null/空忽略）
 * @param {() => void} callback 尺寸变化回调
 * @returns {() => void} 清理函数（断开观察）；ResizeObserver 不可用或无目标时为 no-op
 */
export function observeResize(targets, callback) {
  const list = (Array.isArray(targets) ? targets : [targets]).filter(Boolean);
  if (typeof ResizeObserver !== "function" || !list.length) return () => {};
  const observer = new ResizeObserver(callback);
  for (const target of list) observer.observe(target);
  return () => observer.disconnect();
}
