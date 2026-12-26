// pi hub 网页端 i18n 运行时（零依赖 ESM）：档位解析 / 表查找 / 回退链 / 占位符 / 静态 DOM 应用。
// 冻结口径（i18n-r1 RESEARCH §6.3–6.4 + dispatch-r15 PLAN §0.1）：
//   - 档位 `follow` / `zh-CN` / `en`，默认 follow；follow 取系统语言首个 `zh*` → zh-CN，其余 → en。
//   - 回退链：当前 locale 表 → zh-CN 基准表 → 返回 key 本身并记入 missing（同一键只 console.warn 一次）。
//   - 占位符统一 `{name}`；`tOr` 供「服务端 err.message 直出」兜底（缺键返回 fallback 而不是 key）。
//   - 本模块顶层不碰 DOM/window（node 单测可直接 import）；默认生效 locale = zh-CN（浏览器 boot 时由
//     panels.applyLocale() 按本地偏好/系统语言落定，避免模块求值期的隐式差异）。
// 叶子约束（suite-decouple-ui-i18n-r1 G2 / web-modules S3 无环）：本模块只 import 两张纯数据键表与 L3 平台
// 语言适配 `platform.js`（叶子），不 import `state.js` / `model-view.js`——语言档位解析规则住在这里，
// `model-view.js` 反向再导出同一份。
import { ZH_CN } from "./i18n.zh-CN.js";
import { EN } from "./i18n.en.js";
import { resolveLocale as platformResolveLocale, systemLanguages } from "./platform.js";

/** 语言档位（i18n-r1 §6.2 / dispatch-r15 §0.1）：follow（跟随系统）/ zh-CN / en；坏值退回 follow。 */
export const LOCALE_MODES = ["follow", "zh-CN", "en"];
export function normalizeLocaleMode(mode) {
  return mode === "zh-CN" || mode === "en" ? mode : "follow";
}
/**
 * 档位 + 系统语言列表 → 生效 locale（`"zh-CN" | "en"`）：
 * 显式档位直接返回；follow 取首个语言子标签 `zh*` → zh-CN，其余（含空/坏值）一律 en。
 * 平台读取/归一在 `platform-locale.js`（与离线教程页同一份）。
 */
export function resolveLocale(mode, systemLanguages = []) {
  return platformResolveLocale(normalizeLocaleMode(mode), systemLanguages);
}

/** 持久化键：与 `state.js#STORE_KEYS.locale` 同一字面量（叶子模块不能 import state.js，门 `web-i18n` 钉住同值）。 */
const LOCALE_KEY = "pihub.locale";

/** localStorage 读写（隐私模式不可写时静默降级，口径同 `state.js#store`）。 */
function storeLocale(value) {
  try {
    if (value === undefined) return localStorage.getItem(LOCALE_KEY);
    localStorage.setItem(LOCALE_KEY, value);
  } catch {
    // 隐私模式下 localStorage 可能不可写：语言偏好丢失不算错误
  }
  return null;
}

/** 键表：两表键集合由 `check-i18n.mjs --web` 强制相等。 */
const TABLES = { "zh-CN": ZH_CN, en: EN };
const FALLBACK_LOCALE = "zh-CN";
const PLACEHOLDER_RE = /\{(\w+)\}/g;

let currentMode = "follow";
let currentLocale = FALLBACK_LOCALE;
const listeners = new Set();
const missing = new Set();
const warned = new Set();

/** 当前生效 locale（"zh-CN" | "en"）。 */
export function getLocale() {
  return currentLocale;
}

/** 当前档位（"follow" | "zh-CN" | "en"）。 */
export function getLocaleMode() {
  return currentMode;
}

/** 读回持久化的语言档位（缺省/坏值/隐私模式读不到 → follow）。离线教程页 `tutorial.js` 用它落首屏。 */
export function storedLocaleMode() {
  return normalizeLocaleMode(storeLocale() ?? "follow");
}

/** 至今查不到键的清单（供测试/诊断；返回副本）。 */
export function missingKeys() {
  return [...missing];
}

function lookup(locale, key) {
  const table = TABLES[locale];
  if (!table) return null;
  const value = table[key];
  return typeof value === "string" ? value : null;
}

function format(template, params) {
  if (!params || typeof params !== "object") return template;
  return template.replace(PLACEHOLDER_RE, (match, name) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
  );
}

function syncHtmlLang(locale) {
  if (typeof document === "undefined" || !document.documentElement) return;
  document.documentElement.lang = locale;
}

/** manifest 的 `lang` 同步：按 locale 切到同源静态 manifest（`manifest.webmanifest` / `manifest.en.webmanifest`）。 */
function syncManifestLang(locale) {
  if (typeof document === "undefined") return;
  const link = document.querySelector?.('link[rel="manifest"]');
  if (!link) return;
  const target = locale === "zh-CN" ? "/manifest.webmanifest" : "/manifest.en.webmanifest";
  link.setAttribute("href", target);
}

/**
 * 落定语言：写 `pihub.locale`（持久化）+ 设 `<html lang>` + 同步 manifest + 通知订阅者。
 * @param {string} mode 档位（坏值归一成 follow）
 * @param {{persist?: boolean, systemLanguages?: string[]|null}} [opts]
 * @returns {string} 生效 locale
 */
export function setLocale(mode, opts = {}) {
  const { persist = true, systemLanguages: langs = null } = opts;
  const normalized = normalizeLocaleMode(mode);
  if (persist) storeLocale(normalized);
  currentMode = normalized;
  currentLocale = resolveLocale(normalized, langs ?? systemLanguages());
  syncHtmlLang(currentLocale);
  syncManifestLang(currentLocale);
  for (const listener of [...listeners]) {
    try {
      listener(currentLocale);
    } catch {
      // 订阅者异常不能打断语言切换
    }
  }
  return currentLocale;
}

/**
 * 取键文案。缺键回退链：当前表 → zh-CN 基准表 → 返回 key 本身并记入 missing。
 * @param {string} key
 * @param {Record<string, any>} [params] `{name}` 占位符取值
 */
export function t(key, params) {
  const k = String(key);
  let template = lookup(currentLocale, k);
  if (template === null) template = lookup(FALLBACK_LOCALE, k);
  if (template === null) {
    if (!missing.has(k)) {
      missing.add(k);
      if (!warned.has(k)) {
        warned.add(k);
        if (typeof console !== "undefined") console.warn(`[i18n] missing key: ${k}`);
      }
    }
    return k;
  }
  return format(template, params);
}

/**
 * 带兜底的取键：键存在就按表翻译（可带 params），缺键返回 fallbackText（没有 fallback 时退回 key）。
 * 两种调用形态：`tOr(key, params, fallbackText)` 与 `tOr(key, fallbackText)`。
 * @param {string} key
 * @param {Record<string, any>|string} [paramsOrFallback]
 * @param {string} [fallbackText]
 */
export function tOr(key, paramsOrFallback, fallbackText) {
  const k = String(key);
  let params = paramsOrFallback;
  let fallback = fallbackText;
  if (fallbackText === undefined) {
    if (paramsOrFallback && typeof paramsOrFallback === "object") {
      params = paramsOrFallback;
      fallback = undefined;
    } else {
      params = null;
      fallback = paramsOrFallback;
    }
  }
  let template = lookup(currentLocale, k);
  if (template === null) template = lookup(FALLBACK_LOCALE, k);
  if (template === null) {
    if (fallback === undefined || fallback === null) return k;
    return String(fallback);
  }
  return format(template, params);
}

/**
 * 错误对象 → 可展示文案：有 `err.code` 时先查 `error.<code>`（缺键回退 zh-CN 表再退回 `err.message`），
 * 无 code / 未映射 code 一律原样透出 `err.message`（服务端串直出兜底，不改变今天的行为）。
 * @param {{code?: string|null, message?: string}} err
 */
export function tError(err) {
  const code = err?.code ? `error.${err.code}` : "";
  return tOr(code, null, err?.message ?? "");
}

/** 订阅语言切换（返回取消函数）。 */
export function onLocaleChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * 把静态 HTML 的 `data-i18n`（文本）与 `data-i18n-attr`（`attr:key;attr2:key2`）落到 DOM。
 * 一律 textContent，不拼 HTML。返回处理的节点/属性次数（测试可断言非 0）。
 * @param {Document|Element} [root]
 */
export function applyI18nDom(root = typeof document !== "undefined" ? document : null) {
  if (!root || typeof root.querySelectorAll !== "function") return 0;
  let applied = 0;
  for (const el of root.querySelectorAll("[data-i18n]")) {
    const key = el.getAttribute("data-i18n");
    if (!key) continue;
    el.textContent = t(key);
    applied += 1;
  }
  for (const el of root.querySelectorAll("[data-i18n-attr]")) {
    const spec = el.getAttribute("data-i18n-attr") || "";
    for (const part of spec.split(";")) {
      const idx = part.indexOf(":");
      if (idx <= 0) continue;
      const attr = part.slice(0, idx).trim();
      const key = part.slice(idx + 1).trim();
      if (!attr || !key) continue;
      el.setAttribute(attr, t(key));
      applied += 1;
    }
  }
  return applied;
}
