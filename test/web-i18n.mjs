#!/usr/bin/env node
/**
 * web 端 i18n 运行时单测（dispatch-r15 W-I18N，纯 Node 无浏览器）：
 *   - 缺键返回 key 本身并记入 missing；回退链「当前表 → zh-CN → key」两段都验；
 *   - `resolveLocale` 三支：系统 zh* → zh-CN、非 zh → en、坏档位归一成 follow；
 *   - `normalizeLocaleMode` 坏值 → follow；
 *   - `tOr` 兜底（缺键返回 fallback / 有键走表）；占位符 `{name}` 替换；
 *   - `STORE_KEYS.locale === "pihub.locale"` + setLocale 落盘 / `<html lang>` / manifest 同步；
 *   - `applyI18nDom` 的 `data-i18n` + `data-i18n-attr`（假 DOM 断言 textContent/attr）；
 *   - 两张 manifest（zh-CN / en）`lang` 字段与开关切链。
 * `--selftest`：阴性控制 —— 断言函数对坏实现必须判红（缺键返回空串 / 回退链断掉 / 坏档位不归一 /
 *   tOr 把 fallback 吞掉 / 占位符不替换 / 持久化不写键），证明这些断言不是恒真。
 *
 * 用法：node test/web-i18n.mjs [--selftest]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.resolve(HERE, "..");
const SUITE = path.resolve(HUB, "..");
const WEB = process.env.PI_HUB_WEB_REPO || path.join(SUITE, "pi-hub-web");
const SELFTEST = process.argv.includes("--selftest");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const i18n = await import(pathToFileURL(path.join(WEB, "i18n.js")).href);
const { STORE_KEYS } = await import(pathToFileURL(path.join(WEB, "state.js")).href);
const { ZH_CN } = await import(pathToFileURL(path.join(WEB, "i18n.zh-CN.js")).href);
const { EN } = await import(pathToFileURL(path.join(WEB, "i18n.en.js")).href);

const {
  LOCALE_MODES,
  normalizeLocaleMode,
  resolveLocale,
  setLocale,
  getLocale,
  getLocaleMode,
  t,
  tOr,
  tError,
  missingKeys,
  onLocaleChange,
  applyI18nDom,
} = i18n;

// 可重放的断言谓词（--selftest 会拿坏实现逐条验证它们是红的）
const predicates = {
  missingKey: (translate) => translate("nope.missing.key") === "nope.missing.key",
  fallbackToZh: (translate, enTable, zhTable, key) => {
    const saved = enTable[key];
    delete enTable[key];
    try {
      return translate(key) === zhTable[key];
    } finally {
      enTable[key] = saved;
    }
  },
  badModeFollow: (normalize) => normalize("zh-TW") === "follow" && normalize("bogus") === "follow" && normalize(undefined) === "follow",
  resolveZh: (resolve) => resolve("follow", ["zh-CN"]) === "zh-CN" && resolve("follow", ["zh-Hans"]) === "zh-CN",
  resolveEn: (resolve) => resolve("follow", ["en-US"]) === "en" && resolve("follow", ["ja"]) === "en" && resolve("follow", []) === "en",
  placeholder: (translate) => translate("time.minutesAgo", { n: 3 }).includes("3"),
  tOrFallback: (or) => or("nope.missing.key", "服务端原串") === "服务端原串",
};

if (!SELFTEST) {
  // ---------- 1) 基础面 ----------
  check("LOCALE_MODES = [follow, zh-CN, en]（与冻结口径一致）", JSON.stringify(LOCALE_MODES) === JSON.stringify(["follow", "zh-CN", "en"]));
  check("STORE_KEYS.locale === \"pihub.locale\"", STORE_KEYS.locale === "pihub.locale");
  check("两张键表键集合相等且非空", Object.keys(ZH_CN).length > 0 && JSON.stringify(Object.keys(ZH_CN).sort()) === JSON.stringify(Object.keys(EN).sort()));
  check("默认生效 locale = zh-CN（模块求值期不依赖 node navigator）", getLocale() === "zh-CN");

  // ---------- 2) normalizeLocaleMode 坏值 → follow ----------
  check("normalizeLocaleMode：合法三档原样返回", normalizeLocaleMode("follow") === "follow" && normalizeLocaleMode("zh-CN") === "zh-CN" && normalizeLocaleMode("en") === "en");
  check("normalizeLocaleMode：坏值/大小写错/undefined → follow", predicates.badModeFollow(normalizeLocaleMode) && normalizeLocaleMode("EN") === "follow");
  check("model-view.js 导出的 normalizeLocaleMode/resolveLocale 与 i18n.js 同一份", await (async () => {
    const mv = await import(pathToFileURL(path.join(WEB, "model-view.js")).href);
    return mv.normalizeLocaleMode === normalizeLocaleMode && mv.resolveLocale === resolveLocale;
  })());

  // ---------- 3) resolveLocale 三支 ----------
  check("resolveLocale：follow + 系统 zh* → zh-CN", predicates.resolveZh(resolveLocale));
  check("resolveLocale：follow + 非 zh（en-US/ja/空）→ en", predicates.resolveEn(resolveLocale));
  check("resolveLocale：显式档位不被系统语言覆盖", resolveLocale("zh-CN", ["en-US"]) === "zh-CN" && resolveLocale("en", ["zh-CN"]) === "en");
  check("resolveLocale：坏档位按 follow 处理", resolveLocale("bogus", ["zh-CN"]) === "zh-CN" && resolveLocale("bogus", ["en-US"]) === "en");

  // ---------- 4) 占位符与文案 ----------
  setLocale("zh-CN", { persist: false });
  check("zh-CN 基准：settings.title = 设置（逐字）", t("settings.title") === "设置");
  check("zh-CN 占位符替换：time.minutesAgo {n}", t("time.minutesAgo", { n: 3 }) === "3 分钟前");
  check("zh-CN 多占位符：composer.sendModeTitle", t("composer.sendModeTitle", { mode: "插队", other: "排队" }) === "运行中发送方式：插队（点一下改成排队）");
  setLocale("en", { persist: false, systemLanguages: ["en-US"] });
  check("en：settings.title = Settings", t("settings.title") === "Settings");
  check("en 占位符替换：time.minutesAgo {n}", t("time.minutesAgo", { n: 3 }) === "3 min ago");
  check("en 缺占位符参数时原样保留 {n}（不产 undefined）", t("time.minutesAgo") === "{n} min ago");
  check("getLocaleMode/getLocale：切 en 后正确", getLocaleMode() === "en" && getLocale() === "en");

  // ---------- 5) 缺键 + 回退链 ----------
  check("缺键：返回 key 本身并记入 missingKeys", predicates.missingKey(t) && missingKeys().includes("nope.missing.key"));
  check("回退链第一段：EN 缺键 → 落 zh-CN 基准表", predicates.fallbackToZh(t, EN, ZH_CN, "common.save"));
  {
    const savedEn = EN["common.cancel"];
    const savedZh = ZH_CN["common.cancel"];
    delete EN["common.cancel"];
    delete ZH_CN["common.cancel"];
    try {
      setLocale("en", { persist: false });
      const got = t("common.cancel");
      check("回退链第二段：两表都缺 → 返回 key 本身并记入 missing", got === "common.cancel" && missingKeys().includes("common.cancel"), `got=${got}`);
    } finally {
      EN["common.cancel"] = savedEn;
      ZH_CN["common.cancel"] = savedZh;
    }
  }

  // ---------- 6) tOr / tError ----------
  setLocale("zh-CN", { persist: false });
  check("tOr：缺键返回 fallback（2 参形态）", predicates.tOrFallback(tOr));
  check("tOr：缺键带 params + fallback（3 参形态）", tOr("nope.key2", { a: 1 }, "兜底 {a}") === "兜底 {a}");
  check("tOr：有键走表并替换占位符", tOr("settings.cacheStats", { count: 2, bytes: "1 KB" }, "fallback") === "已缓存 2 个会话历史 · 1 KB");
  setLocale("en", { persist: false });
  check("tOr：error.<code> 有键走英文表", tOr("error.session_locked", "raw") === EN["error.session_locked"]);
  check("tOr：未映射的 error.<code> 退回服务端 message", tOr("error.not_mapped_code", null, "server says busy") === "server says busy");
  check("tError：有 code 走 error.<code>，无 code 透出 message", tError({ code: "session_locked", message: "raw" }) === EN["error.session_locked"] && tError({ message: "raw only" }) === "raw only");

  // ---------- 7) 持久化 + <html lang> + manifest ----------
  const mem = new Map();
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };
  setLocale("en", { systemLanguages: ["zh-CN"] });
  check("setLocale 持久化：写 localStorage[pihub.locale] 为归一化档位 en", mem.get("pihub.locale") === "en" && getLocaleMode() === "en");
  setLocale("bogus", { systemLanguages: ["en-US"] });
  check("setLocale 坏档位：持久化 follow 且生效 en", mem.get("pihub.locale") === "follow" && getLocaleMode() === "follow" && getLocale() === "en");
  {
    const link = { attrs: {}, getAttribute(k) { return this.attrs[k] ?? null; }, setAttribute(k, v) { this.attrs[k] = v; } };
    globalThis.document = { documentElement: { lang: "" }, querySelector: () => link };
    setLocale("zh-CN", { persist: false });
    const zhState = { lang: globalThis.document.documentElement.lang, href: link.attrs.href };
    setLocale("en", { persist: false, systemLanguages: ["zh-CN"] });
    const enState = { lang: globalThis.document.documentElement.lang, href: link.attrs.href };
    delete globalThis.document;
    check("<html lang> 同步：zh-CN / en 两档切换", zhState.lang === "zh-CN" && enState.lang === "en");
    check("manifest 链接同步：zh-CN → /manifest.webmanifest，en → /manifest.en.webmanifest",
      zhState.href === "/manifest.webmanifest" && enState.href === "/manifest.en.webmanifest",
      `zh=${zhState.href} en=${enState.href}`);
  }
  {
    const zhM = JSON.parse(fs.readFileSync(path.join(WEB, "manifest.webmanifest"), "utf8"));
    const enM = JSON.parse(fs.readFileSync(path.join(WEB, "manifest.en.webmanifest"), "utf8"));
    check("两份 manifest 的 lang 与 locale 对应（zh-CN / en）", zhM.lang === "zh-CN" && enM.lang === "en");
  }

  // ---------- 8) onLocaleChange + applyI18nDom ----------
  {
    const seen = [];
    const off = onLocaleChange((locale) => seen.push(locale));
    setLocale("zh-CN", { persist: false });
    setLocale("en", { persist: false, systemLanguages: ["en-US"] });
    off();
    check("onLocaleChange：切换收到通知，退订后不再收", seen.length === 2 && seen[0] === "zh-CN" && seen[1] === "en");
  }
  {
    const makeEl = (attrs) => ({
      attrs: { ...attrs },
      textContent: "",
      getAttribute(k) { return this.attrs[k] ?? null; },
      setAttribute(k, v) { this.attrs[k] = v; },
    });
    const textEl = makeEl({ "data-i18n": "settings.title" });
    const attrEl = makeEl({ "data-i18n-attr": "aria-label:settings.title;title:common.close" });
    const root = { querySelectorAll: (sel) => (sel === "[data-i18n]" ? [textEl] : sel === "[data-i18n-attr]" ? [attrEl] : []) };
    setLocale("en", { persist: false, systemLanguages: ["en-US"] });
    const applied = applyI18nDom(root);
    check("applyI18nDom：data-i18n 写 textContent + data-i18n-attr 写多属性",
      applied === 3 && textEl.textContent === "Settings" && attrEl.attrs["aria-label"] === "Settings" && attrEl.attrs.title === "Close",
      `applied=${applied} text=${textEl.textContent} attr=${attrEl.attrs["aria-label"]}`);
  }

  // ---------- 重置成 zh-CN 默认，避免影响同进程后续 run ----------
  setLocale("zh-CN", { persist: false });
} else {
  // ---------- --selftest：每条谓词配坏实现（必红）+ 好实现（必绿） ----------
  const badTranslateEmpty = () => "";
  const badTranslateRaw = (key) => (key === "nope.missing.key" ? "" : key);
  check("阴控 missingKey：坏实现（缺键返回空串）判红", predicates.missingKey(t) === true && predicates.missingKey(badTranslateRaw) === false);
  check("阴控 fallbackToZh：EN 缺键仍返回 en/空 ⇒ 判红", (() => {
    setLocale("zh-CN", { persist: false });
    const good = predicates.fallbackToZh(t, EN, ZH_CN, "common.save");
    const bad = predicates.fallbackToZh(badTranslateEmpty, EN, ZH_CN, "common.save");
    return good === true && bad === false;
  })());
  check("阴控 badModeFollow：坏实现不归一 ⇒ 判红", predicates.badModeFollow(normalizeLocaleMode) === true && predicates.badModeFollow((v) => v) === false);
  check("阴控 resolveZh/resolveEn：坏实现恒返回 en/zh ⇒ 判红", (() => {
    const alwaysEn = () => "en";
    const alwaysZh = () => "zh-CN";
    return predicates.resolveZh(resolveLocale) === true && predicates.resolveZh(alwaysEn) === false
      && predicates.resolveEn(resolveLocale) === true && predicates.resolveEn(alwaysZh) === false;
  })());
  check("阴控 placeholder：坏实现不替换 {n} ⇒ 判红", predicates.placeholder(t) === true && predicates.placeholder((key) => key) === false);
  check("阴控 tOrFallback：坏实现吞掉 fallback 返回 key ⇒ 判红", predicates.tOrFallback(tOr) === true && predicates.tOrFallback((k) => k) === false);
}

if (failures > 0) {
  console.log(`[web-i18n] FAIL（${failures} 条）`);
  process.exit(1);
}
console.log(`[web-i18n] PASS${SELFTEST ? "（selftest）" : ""}`);
process.exit(0);
