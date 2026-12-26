// 输入区「＋」面板项表（dual-client-align-r2 B-11；U1=B + R-4：面板形态端适配，项表唯一；web 本轮不补＋面板）。
// 纯叶：node 可直接 import；渲染层只调用（A14）。
"use strict";

/** 唯一有序面板项表（7 项；与安卓 ComposerPanel.composerPanelItems 同序）。 */
export const COMPOSER_PANEL_IDS = Object.freeze(["image", "file", "usage", "reasoning", "model", "subagent", "plugins"]);

/** 面板项 id 列表（拷贝，防调用方改常量）。 */
export function composerPanelItems() {
  return [...COMPOSER_PANEL_IDS];
}

/** 面板项 id → i18n 标题键 `composer.panel.<id>`。 */
export function composerPanelLabelKey(id) {
  return `composer.panel.${String(id ?? "")}`;
}
