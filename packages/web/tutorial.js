// 离线教程页（tutorial.html）的 i18n 驱动：**经典脚本**（不是 ESM）。
//
// 为什么不用模块：`pi-hub web --tutorial` 以 `file://` 打开本页（这时 hub 往往还没起），浏览器
// 对 `file://` 不加载 `type="module"` 脚本；经典脚本在本地文件与 hub 上都跑得起来。CSP 是
// `script-src 'self'`，所以页面也不写内联脚本，只引本文件 + 两份数据脚本
// （`i18n/tutorial.zh-CN.js` / `i18n/tutorial.en.js`）。
//
// 口径与 SPA 的 `i18n.js` 一致（`test/web-i18n.mjs` 用同一批样本钉住两处同口径）：
//   - 档位读同源 localStorage `pihub.locale`（与 SPA 同一个键）；缺省/坏值 → follow；
//   - follow 取系统语言首个 `zh*` → zh-CN，其余（含空）→ en；
//   - 缺键回退：当前表 → zh-CN 基准表 → key 本身；
//   - 落 `<html lang>`、manifest 链接（`manifest.webmanifest` ↔ `manifest.en.webmanifest`）、
//     `[data-i18n]`（textContent）与 `[data-i18n-attr]`（`attr:key;attr2:key2`）。
(function () {
  "use strict";

  var LOCALE_KEY = "pihub.locale";
  var FALLBACK = "zh-CN";
  var TABLES = { "zh-CN": globalThis.PIHUB_I18N_TUTORIAL_ZH_CN || {}, en: globalThis.PIHUB_I18N_TUTORIAL_EN || {} };
  // 系统语言读取/归一与 SPA 共用 L3 适配（platform-locale.js，由 tutorial.html 先以经典脚本加载）。
  var platformLocale = globalThis.PIHUB_PLATFORM_LOCALE;

  function normalizeMode(mode) {
    return mode === "zh-CN" || mode === "en" ? mode : "follow";
  }

  function systemLanguages() {
    return platformLocale.systemLanguages();
  }

  function resolveLocale(mode, langs) {
    return platformLocale.resolveLocale(normalizeMode(mode), langs);
  }

  function readMode() {
    try {
      return localStorage.getItem(LOCALE_KEY) || "follow";
    } catch (err) {
      return "follow";
    }
  }

  function text(locale, key) {
    var table = TABLES[locale] || {};
    if (typeof table[key] === "string") return table[key];
    var fallback = TABLES[FALLBACK] || {};
    if (typeof fallback[key] === "string") return fallback[key];
    return key;
  }

  function apply() {
    if (typeof document === "undefined" || !document.documentElement) return;
    var locale = resolveLocale(readMode(), systemLanguages());
    document.documentElement.lang = locale;
    var manifest = document.querySelector('link[rel="manifest"]');
    if (manifest) manifest.setAttribute("href", locale === "zh-CN" ? "/manifest.webmanifest" : "/manifest.en.webmanifest");
    var nodes = document.querySelectorAll("[data-i18n]");
    for (var i = 0; i < nodes.length; i += 1) {
      var key = nodes[i].getAttribute("data-i18n");
      if (key) nodes[i].textContent = text(locale, key);
    }
    var attrNodes = document.querySelectorAll("[data-i18n-attr]");
    for (var j = 0; j < attrNodes.length; j += 1) {
      var spec = attrNodes[j].getAttribute("data-i18n-attr") || "";
      var parts = spec.split(";");
      for (var k = 0; k < parts.length; k += 1) {
        var at = parts[k].indexOf(":");
        if (at <= 0) continue;
        var attr = parts[k].slice(0, at).trim();
        var attrKey = parts[k].slice(at + 1).trim();
        if (attr && attrKey) attrNodes[j].setAttribute(attr, text(locale, attrKey));
      }
    }
  }

  globalThis.PIHUB_TUTORIAL_I18N = { normalizeMode: normalizeMode, resolveLocale: resolveLocale, apply: apply };
  apply();
})();
