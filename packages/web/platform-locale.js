// web 端 L3 平台语言适配（client-audit 20261224 03-platform-adapt L-W4）：
// 系统语言读取与档位归一只允许在这里写一份（SPA `i18n.js` 与离线教程页 `tutorial.js` 共用）。
//
// 双形态约束：`i18n.js` 作为 ESM 副作用 import 它；离线教程页（`file://` 打开）不能加载 `type="module"`，
// 由 `tutorial.html` 以经典脚本先加载本文件。因此这里不写 `export`，统一挂在 `globalThis.PIHUB_PLATFORM_LOCALE`。
(function (root) {
  "use strict";

  /** 系统语言列表：优先 `navigator.languages`，回退单值 `navigator.language`，无 navigator 返回空数组。 */
  function systemLanguages() {
    if (typeof navigator === "undefined") return [];
    var listed = navigator.languages;
    if (Array.isArray(listed) && listed.length) return listed;
    return navigator.language ? [navigator.language] : [];
  }

  /**
   * 档位 + 系统语言列表 → 生效 locale（"zh-CN" | "en"）：显式档位直出；follow 取首个语言子标签 `zh*` → zh-CN，
   * 其余（含空/坏值）一律 en。与 `i18n.js#resolveLocale` / tutorial 旧实现逐格同口径。
   */
  function resolveLocale(mode, langs) {
    var normalized = mode === "zh-CN" || mode === "en" ? mode : "follow";
    if (normalized !== "follow") return normalized;
    var list = Array.isArray(langs) ? langs : langs ? [langs] : [];
    var first = String(list[0] == null ? "" : list[0]).trim().toLowerCase();
    return first === "zh" || first.indexOf("zh-") === 0 || first.indexOf("zh_") === 0 ? "zh-CN" : "en";
  }

  root.PIHUB_PLATFORM_LOCALE = { systemLanguages: systemLanguages, resolveLocale: resolveLocale };
})(typeof globalThis !== "undefined" ? globalThis : this);
