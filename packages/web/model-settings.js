// 设置项注册表 / 分类（dual-client-align-r2 B-15；U9 逐项见 RULINGS §2：仅 fontFollowSystem 为 android 反向门）。
// 纯叶：不碰 DOM；标题文案走 i18n 键表（w0 落键后即中文/英文，缺键时回退键名）。
"use strict";

import { ZH_CN } from "./i18n.zh-CN.js";
import { EN } from "./i18n.en.js";
import { t } from "./i18n.js";

/** 本机设置偏好持久化键（w1 设置面读写；streamingSendMode 与 state.js#STORE_KEYS 同值）。 */
export const SETTINGS_STORE_KEYS = Object.freeze({
  previewHours: "pihub.previewHours",
  previewLimit: "pihub.previewLimit",
  sendMode: "pi-hub.streamingSendMode",
  cacheEnabled: "pihub.cacheEnabled",
  cacheRetentionDays: "pihub.cacheRetentionDays",
  unreadCleanupDays: "pihub.unreadCleanupDays",
  hiddenWorkspaces: "pihub.hiddenWorkspaces",
  localWorkspaces: "pihub.localWorkspaces",
  updateInterval: "pihub.updateInterval",
  updateAuto: "pihub.updateAuto",
  groupTabsLayout: "pihub.groupTabsLayout",
});

/** 唯一有序设置分类表（id + 标题键；与安卓 SettingsRegistry.settingsSections 同序）。 */
export const SETTINGS_SECTION_TABLE = Object.freeze([
  Object.freeze({ id: "connection", titleKey: "settings.category.connection" }),
  Object.freeze({ id: "display", titleKey: "settings.category.display" }),
  Object.freeze({ id: "data", titleKey: "settings.category.data" }),
  Object.freeze({ id: "gateway", titleKey: "settings.category.gateway" }),
  Object.freeze({ id: "about", titleKey: "settings.category.about" }),
]);

/** 逐项注册表（U9 裁定落成字段表；仅 fontFollowSystem web=false = 仅 android 反向门，2026-12-20）。 */
export const SETTINGS_ITEM_TABLE = Object.freeze([
  Object.freeze({ id: "sendModeDefault", web: true, android: true }),
  Object.freeze({ id: "cacheEnabled", web: true, android: true }),
  Object.freeze({ id: "cacheRetentionDays", web: true, android: true }),
  Object.freeze({ id: "unreadCleanupDays", web: true, android: true }),
  Object.freeze({ id: "hiddenWorkspacesRestore", web: true, android: true }),
  Object.freeze({ id: "fontFollowSystem", web: false, android: true }),
]);

/**
 * 设置分类表（按 locale 取标题；locale 仅认 en，其余按 zh-CN，与 i18n 回退口径一致）。
 * @param {string} [locale]
 * @returns {Array<{id:string,titleKey:string,title:string}>}
 */
export function settingsSections(locale = "zh-CN") {
  const table = locale === "en" ? EN : ZH_CN;
  return SETTINGS_SECTION_TABLE.map((section) => ({
    id: section.id,
    titleKey: section.titleKey,
    title: typeof table[section.titleKey] === "string" ? table[section.titleKey] : section.titleKey,
  }));
}

/** 逐项注册表（拷贝，防调用方改常量）。 */
export function settingsItemRegistry() {
  return SETTINGS_ITEM_TABLE.map((item) => ({ ...item }));
}

const HISTORY_CACHE_DAY_MS = 24 * 60 * 60 * 1000;

/** 缓存开关归一：只有明确 "0" 是关，其余（缺省/坏值）都按开。 */
export function normalizeCacheEnabled(value) {
  return String(value) === "0" ? "0" : "1";
}

/** 缓存保留天数归一：0/7/30 合法，其余（含缺省 null/undefined/空串）回退 7（对齐安卓默认 7 天）。 */
export function normalizeRetentionDays(value) {
  const text = value === null || value === undefined ? "" : String(value).trim();
  const n = text ? Number(text) : NaN;
  return n === 0 || n === 7 || n === 30 ? n : 7;
}

/**
 * 历史缓存策略单一出口：设置面存的字符串 → 读写路径用的 enabled/ttl。
 * 关闭或保留期 0（界面「不保留」）⇒ enabled=false（不读不写、立即清空）；
 * 0 天不得落成底层 ttl=0（那是 historyCacheExpired 的「不自动清理」语义）。
 */
export function historyCachePolicy(enabledValue, retentionDaysValue) {
  const days = normalizeRetentionDays(retentionDaysValue);
  const enabled = normalizeCacheEnabled(enabledValue) === "1" && days > 0;
  return { enabled, days, ttlMs: days * HISTORY_CACHE_DAY_MS };
}

/** 未读定期清理天数归一：0/1/7/30 合法，其余回退 0（不自动清理）。 */
export function normalizeUnreadCleanupDays(value) {
  const n = Number(value);
  return n === 0 || n === 1 || n === 7 || n === 30 ? n : 0;
}

/** 更新检查频率归一：launch/daily/weekly/off，坏值回退 daily（对齐安卓 DEFAULT_UPDATE_INTERVAL）。 */
export function normalizeUpdateInterval(value) {
  const id = String(value ?? "").trim().toLowerCase();
  return id === "launch" || id === "daily" || id === "weekly" || id === "off" ? id : "daily";
}

/** 更新检查频率 → 间隔毫秒（off=0；launch 用 0 表示每次启动/开页都到期）。 */
export function updateIntervalMs(interval) {
  const id = normalizeUpdateInterval(interval);
  if (id === "off" || id === "launch") return 0;
  return id === "weekly" ? 7 * 86_400_000 : 86_400_000;
}

/** 更新检查是否被用户关闭。 */
export function updateOff(interval) {
  return normalizeUpdateInterval(interval) === "off";
}

/** 设置面字号/主题/语言选项的文案键表（panels.js 只调用）。 */
export const FONT_LABEL_KEYS = Object.freeze({
  small: "settings.fontSmall", normal: "settings.fontNormal", large: "settings.fontLarge",
  xlarge: "settings.fontXLarge", xxlarge: "settings.fontXXLarge",
});
export const THEME_LABEL_KEYS = Object.freeze({ auto: "settings.themeAuto", light: "settings.themeLight", dark: "settings.themeDark" });
export const LOCALE_LABEL_KEYS = Object.freeze({ follow: "settings.localeFollow", "zh-CN": "settings.localeZhCn", en: "settings.localeEn" });

/** `[[value], ...]` + 文案键表 → `[[value, 本地化文案], ...]`（panels.renderSettings 建 chip 用）。 */
export function localizedChoices(pairs, labelKeys) {
  return pairs.map(([value]) => [value, t(labelKeys[value] ?? value)]);
}

const PREVIEW_HOURS = ["6", "12", "24", "168", "0"];
const PREVIEW_LIMITS = ["1", "3", "5", "10", "20"];
export function normalizePreviewHours(value) {
  return PREVIEW_HOURS.includes(String(value)) ? String(value) : "12";
}
export function normalizePreviewLimit(value) {
  return PREVIEW_LIMITS.includes(String(value)) ? String(value) : "5";
}

/**
 * 设置面可选组（B-15 U9 逐项 web 补 + B-21 update off/interval）：
 * 每行 = 标签键 + 持久化键 + 可选值 + 归一函数；panels.renderSettingsExtras 只按行建 chip。
 * 值统一为字符串（chip data-value 与 localStorage 同形）；fontFollowSystem 不在此表（仅 android 反向门）。
 */
export function settingsChoiceRows() {
  return [
    {
      id: "previewHours", labelKey: "settings.previewHours", storeKey: SETTINGS_STORE_KEYS.previewHours,
      choices: PREVIEW_HOURS, normalize: normalizePreviewHours,
      labelKeys: { 6: "settings.hours6", 12: "settings.hours12", 24: "settings.hours24", 168: "settings.days7", 0: "settings.anyTime" },
    },
    {
      id: "previewLimit", labelKey: "settings.previewLimit", storeKey: SETTINGS_STORE_KEYS.previewLimit,
      choices: PREVIEW_LIMITS, normalize: normalizePreviewLimit,
    },
    {
      id: "sendModeDefault", labelKey: "settings.sendModeDefault", storeKey: SETTINGS_STORE_KEYS.sendMode,
      choices: ["steer", "followUp"],
      labelKeys: { steer: "settings.sendModeSteer", followUp: "settings.sendModeFollowUp" },
      normalize: (value) => (String(value) === "followUp" ? "followUp" : "steer"),
    },
    {
      id: "cacheEnabled", labelKey: "settings.cacheEnabled", storeKey: SETTINGS_STORE_KEYS.cacheEnabled,
      choices: ["1", "0"], labelKeys: { 1: "settings.cacheOn", 0: "settings.cacheOff" },
      normalize: normalizeCacheEnabled,
    },
    {
      id: "cacheRetentionDays", labelKey: "settings.cacheRetentionDays", storeKey: SETTINGS_STORE_KEYS.cacheRetentionDays,
      choices: ["0", "7", "30"],
      labelKeys: { 0: "settings.days0", 7: "settings.days7", 30: "settings.days30" },
      normalize: (value) => String(normalizeRetentionDays(value)),
    },
    {
      id: "unreadCleanupDays", labelKey: "settings.unreadCleanupDays", storeKey: SETTINGS_STORE_KEYS.unreadCleanupDays,
      choices: ["0", "1", "7", "30"],
      labelKeys: { 0: "settings.unreadDays0", 1: "settings.unreadDays1", 7: "settings.unreadDays7", 30: "settings.unreadDays30" },
      normalize: (value) => String(normalizeUnreadCleanupDays(value)),
    },
    {
      id: "groupTabsLayout", labelKey: "settings.groupTabsLayout", storeKey: SETTINGS_STORE_KEYS.groupTabsLayout,
      choices: ["single", "double"],
      labelKeys: { single: "settings.groupTabsLayoutSingle", double: "settings.groupTabsLayoutDouble" },
      normalize: (value) => (String(value) === "double" ? "double" : "single"),
    },
    {
      id: "updateInterval", labelKey: "settings.updateInterval", storeKey: SETTINGS_STORE_KEYS.updateInterval,
      choices: ["launch", "daily", "weekly", "off"],
      labelKeys: { launch: "update.intervalLaunch", daily: "update.intervalDaily", weekly: "update.intervalWeekly", off: "update.intervalOff" },
      normalize: normalizeUpdateInterval,
    },
  ];
}

/** 字节数 → 可读文本（B / KB / MB；panels 缓存统计用）。 */
export function formatBytes(bytes) {
  const v = Number(bytes) || 0;
  if (v >= 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(1)} MB`;
  if (v >= 1024) return `${(v / 1024).toFixed(0)} KB`;
  return `${v} B`;
}
