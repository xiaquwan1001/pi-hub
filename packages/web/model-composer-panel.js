// 输入区「＋」面板项表（B-11）：共用语义项与标题键，面板形态由各端适配。
// 纯叶：node 可直接 import；渲染层只调用（A14）。
"use strict";

/** 与 composer-panel.json 的七项顺序一致，子代理由 shell-mobile.js 接入。 */
export const COMPOSER_PANEL_IDS = Object.freeze(["image", "file", "usage", "reasoning", "model", "subagent", "plugins"]);

/** 面板项 id 列表（拷贝，防调用方改常量）。 */
export function composerPanelItems() {
  return [...COMPOSER_PANEL_IDS];
}

/** 面板项 id → i18n 标题键 `composer.panel.<id>`。 */
export function composerPanelLabelKey(id) {
  return `composer.panel.${String(id ?? "")}`;
}
