// pi hub 网页端 locale 格式化（零依赖 ESM）：数字 / 百分比 / 金额 / 文件大小 / 日期时刻 / 相对时间分档。
// 口径（suite-decouple-ui-i18n-r1 I18NW2）：排版按当前 locale 走，数值算式与旧实现逐字一致
// （`test/web-model.mjs` / `test/web-ui.mjs` 钉住的 `1.60M`、`160.0k`、`98.2%`、`2.0 KB` 不许漂）。
// 为什么单独一层：`model-format.js`（用量/工具卡文案）与 `attachments.js`（大小段）各写一份数字口径
// 就等于两套 locale 行为；这里只放纯函数，**不 import i18n.js / state.js**（叶子），locale 由调用方给。
// 顶层不碰 DOM/window，node 可直接 import 单测。
"use strict";

/** 支持的 locale 标记（与 i18n 两档一致；未知/空值退回 zh-CN 基准）。 */
export const LOCALE_TAGS = ["zh-CN", "en"];

/** 任意语言标记 → 本模块认识的 locale（`zh*` → zh-CN，其余 → en；空值 → zh-CN）。 */
export function localeTagOf(locale) {
  const raw = String(locale ?? "").trim().toLowerCase();
  if (!raw) return "zh-CN";
  if (raw === "zh" || raw.startsWith("zh-") || raw.startsWith("zh_")) return "zh-CN";
  return "en";
}

function numberFormat(locale, options) {
  const NF = typeof Intl !== "undefined" ? Intl.NumberFormat : null;
  if (!NF) return null;
  try {
    return new NF(localeTagOf(locale), options);
  } catch {
    return null;
  }
}

/**
 * 固定小数位的十进制数字（locale 决定小数点/千分位）。非法值返回 ""。
 * @param {any} value
 * @param {number} [digits] 小数位（四舍五入到该位）
 * @param {string} [locale]
 */
export function formatDecimal(value, digits = 0, locale = "zh-CN") {
  if (value === null || value === undefined) return "";
  const n = Number(value);
  if (!Number.isFinite(n)) return "";
  const min = Math.max(0, Math.trunc(Number(digits) || 0));
  const fmt = numberFormat(locale, { minimumFractionDigits: min, maximumFractionDigits: min });
  return fmt ? fmt.format(n) : n.toFixed(min);
}

/**
 * 整数（带千分位）。非法值返回 ""。
 * @param {any} value
 * @param {string} [locale]
 */
export function formatNumber(value, locale = "zh-CN") {
  if (value === null || value === undefined) return "";
  const n = Number(value);
  if (!Number.isFinite(n)) return "";
  const fmt = numberFormat(locale, { maximumFractionDigits: 0 });
  return fmt ? fmt.format(n) : String(Math.round(n));
}

/**
 * 比例（0.982）→ 百分比文本（`98.2%`，小数位按 digits）。非法值返回 ""。
 * @param {any} ratio
 * @param {number} [digits]
 * @param {string} [locale]
 */
export function formatPercent(ratio, digits = 1, locale = "zh-CN") {
  if (ratio === null || ratio === undefined) return "";
  const n = Number(ratio);
  if (!Number.isFinite(n)) return "";
  return `${formatDecimal(n * 100, digits, locale)}%`;
}

/**
 * 金额（`$1.235`；3 位是默认口径，窄屏用 2 位）。非法值返回 ""。
 * @param {any} amount
 * @param {number} [digits]
 * @param {string} [locale]
 */
export function formatCost(amount, digits = 3, locale = "zh-CN") {
  if (amount === null || amount === undefined) return "";
  const n = Number(amount);
  if (!Number.isFinite(n)) return "";
  return `$${formatDecimal(n, digits, locale)}`;
}

/**
 * 文件大小：B / KB / MB / GB / TB（1 KB 以下按整数 B；10 以下保留一位小数，其余取整）。
 * @param {any} bytes
 * @param {string} [locale]
 */
export function formatFileSize(bytes, locale = "zh-CN") {
  if (bytes === null || bytes === undefined) return "";
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1024) return `${formatDecimal(Math.round(n), 0, locale)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = n / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  const text = value < 10 ? formatDecimal(value, 1, locale) : formatDecimal(Math.round(value), 0, locale);
  return `${text} ${units[i]}`;
}

/**
 * 日期时刻拆件（喂 `time.dateFormat` 这类整句模板）：`{ month, day, time }`。
 * zh-CN 用 24 小时制的 `HH:MM`（与旧实现逐字一致）；en 用 Intl 的 12 小时制时钟（`2:05 PM`）。
 * @param {number|string|Date} input epoch ms / ISO / Date
 * @param {string} [locale]
 * @returns {{month: string, day: string, time: string}} 非法输入 → 空值件
 */
export function formatDateParts(input, locale = "zh-CN") {
  const d = input instanceof Date ? input : new Date(typeof input === "number" ? input : Date.parse(String(input ?? "")));
  const ms = d.getTime();
  if (!Number.isFinite(ms)) return { month: "", day: "", time: "" };
  const tag = localeTagOf(locale);
  const month = formatNumber(d.getMonth() + 1, tag);
  const day = formatNumber(d.getDate(), tag);
  if (tag === "zh-CN") {
    const time = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    return { month, day, time };
  }
  const DTF = typeof Intl !== "undefined" ? Intl.DateTimeFormat : null;
  let time = "";
  try {
    time = DTF ? new DTF(tag, { hour: "numeric", minute: "2-digit" }).format(d) : "";
  } catch {
    time = "";
  }
  if (!time) time = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return { month, day, time };
}

/** 相对时间的分档（是否「刚刚 / N 分钟前 / N 小时前」，超出 24h 交给日期模板）。 */
export const RELATIVE_SLOTS = {
  justNowMaxMs: 60_000,
  minutesMaxMs: 3_600_000,
  hoursMaxMs: 86_400_000,
};

/**
 * 距今 `deltaMs` 的相对时间落在哪一档（纯分档，文案由调用方按 locale 查表）。
 * `deltaMs = now - ts`（正数 = 过去）。
 * @param {number} deltaMs
 * @returns {{slot: "justNow"|"minutes"|"hours"|"date", n: number}} `n` 仅 minutes/hours 有意义
 */
export function relativeTimeSlot(deltaMs) {
  const diff = Number(deltaMs);
  if (!Number.isFinite(diff) || diff < RELATIVE_SLOTS.justNowMaxMs) return { slot: "justNow", n: 0 };
  if (diff < RELATIVE_SLOTS.minutesMaxMs) return { slot: "minutes", n: Math.floor(diff / 60_000) };
  if (diff < RELATIVE_SLOTS.hoursMaxMs) return { slot: "hours", n: Math.floor(diff / 3_600_000) };
  return { slot: "date", n: 0 };
}
