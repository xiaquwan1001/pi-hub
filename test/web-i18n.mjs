#!/usr/bin/env node
/**
 * web 端 i18n 运行时单测（dispatch-r15 W-I18N，纯 Node 无浏览器）：
 *   - 缺键返回 key 本身并记入 missing；回退链「当前表 → zh-CN → key」两段都验；
 *   - `resolveLocale` 三支：系统 zh* → zh-CN、非 zh → en、坏档位归一成 follow；
 *   - `normalizeLocaleMode` 坏值 → follow；
 *   - `tOr` 兜底（缺键返回 fallback / 有键走表）；占位符 `{name}` 替换；
 *   - `STORE_KEYS.locale === "pihub.locale"` + setLocale 落盘 / `<html lang>` / manifest 同步；
 *   - `applyI18nDom` 的 `data-i18n` + `data-i18n-attr`（假 DOM 断言 textContent/attr）；
 *   - 两张 manifest（zh-CN / en）`lang` 字段与开关切链；
 *   - suite-decouple-ui-i18n-r1（G2/I18NW2）新增面：
 *     ① `storedLocaleMode()`（读回 `pihub.locale`）与 SPA 的 `applyLocale()` 首帧落法；
 *     ② 切语言**即时生效**（`t()` 立刻返回新 locale 文案、订阅者收到通知、`<html lang>`/manifest 同步）；
 *     ③ 静态 HTML（index.html / tutorial.html）里每个 `data-i18n` / `data-i18n-attr` 键都在**两表里存在**；
 *     ④ 离线教程页经典脚本 `tutorial.js`（file:// 可用）的档位解析与 SPA `resolveLocale` 同口径，
 *        并把 `<html lang>` / manifest / `[data-i18n]` 落到假 DOM；
 *     ⑤ 缺键只 console.warn 一次 + 记入 `missingKeys()`（不刷屏、不抛）；
 *     ⑥ `locale-format.js`（日期/数字/百分比/金额/大小/相对时间分档）在 zh-CN 与 en 两档都不产 NaN、
 *        且 zh-CN 逐字保持旧口径（`1.60M` / `160.0k` / `98.2%` / `2.0 KB`）。
 *   ⑦ G-2（dual-client-align-r2 g0/w0）：`--shared` 同键不同值白名单（`SHARED_COPY_WHITELIST` 26 条 / 同义异名键
 *     `drawer.empty*` 2 对；w0 已把 22 条 align 对齐到 android 现值，故现存差异只剩 exempt 4 条，白名单条目
 *     由 `--shared` 打 stale INFO）；未登记差异/坏白名单条目必红（`--selftest` 阴控）。
 * `--selftest`：阴性控制 —— 断言函数对坏实现必须判红（缺键返回空串 / 回退链断掉 / 坏档位不归一 /
 *   tOr 把 fallback 吞掉 / 占位符不替换 / 持久化不写键），证明这些断言不是恒真。
 *
 * 用法：node test/web-i18n.mjs [--selftest]
 */
import fs from "node:fs";
import vm from "node:vm";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.resolve(HERE, "..");
const SUITE = path.resolve(HUB, "..");
const WEB = process.env.PI_HUB_WEB_REPO || path.join(HUB, "packages", "web");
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
// 教程键表是**经典脚本**（非 ESM，file:// 下也能加载）：副作用 import 同一份文件会挂到 globalThis，
// 下面的 tutorialDriver 再把它们塞进假沙箱里跑 tutorial.js。
await import(pathToFileURL(path.join(WEB, "i18n/tutorial.zh-CN.js")).href);
await import(pathToFileURL(path.join(WEB, "i18n/tutorial.en.js")).href);
const localeFormat = await import(pathToFileURL(path.join(WEB, "locale-format.js")).href);
const i18nGate = await import(pathToFileURL(path.join(HUB, "scripts/check-i18n.mjs")).href);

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

/**
 * 把经典脚本 `tutorial.js` 在干净 vm 作用域里跑一遍（与浏览器 / `file://` 同一执行语义）：
 * 沙箱里只有 `document` / `localStorage` / `navigator` + 两份教程键表（`PIHUB_I18N_TUTORIAL_*`），
 * 不污染本进程的 globalThis。返回沙箱（`PIHUB_TUTORIAL_I18N` 是脚本自己挂出来的解析器）。
 */
const TUT_ZH = globalThis.PIHUB_I18N_TUTORIAL_ZH_CN;
const TUT_EN = globalThis.PIHUB_I18N_TUTORIAL_EN;
// 教程页经典脚本与 SPA 共用 L3 平台语言适配（platform-locale.js）：tutorial.html 先加载它，沙箱同样先跑一遍。
const PLATFORM_LOCALE_SOURCE = fs.readFileSync(path.join(WEB, "platform-locale.js"), "utf8");

function tutorialDriver(source, ctx) {
  const sandbox = {
    document: ctx.document,
    localStorage: ctx.localStorage,
    navigator: ctx.navigator,
    PIHUB_I18N_TUTORIAL_ZH_CN: TUT_ZH,
    PIHUB_I18N_TUTORIAL_EN: TUT_EN,
  };
  vm.createContext(sandbox);
  sandbox.globalThis = sandbox;
  vm.runInContext(PLATFORM_LOCALE_SOURCE, sandbox);
  vm.runInContext(source, sandbox);
  return sandbox.PIHUB_TUTORIAL_I18N;
}
tutorialDriver.resolveLocale = (source, mode, langs) => {
  const api = tutorialDriver(source, {
    document: undefined,
    localStorage: { getItem: () => null },
    navigator: { languages: langs },
  });
  return api.resolveLocale(mode, langs);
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

  // ---------- 9) suite-decouple-ui-i18n-r1 G2：新面（即时生效 / 静态键覆盖 / 教程经典脚本 / 缺键告警 / locale-format）----------
  {
    // ① storedLocaleMode()：读回 localStorage 的档位（坏值/缺省 → follow）
    mem.set("pihub.locale", "en");
    check("storedLocaleMode：读回 localStorage[pihub.locale]（en / 坏值 → follow）",
      i18n.storedLocaleMode() === "en" && (mem.set("pihub.locale", "bogus"), i18n.storedLocaleMode() === "follow") && (mem.delete("pihub.locale"), i18n.storedLocaleMode() === "follow"));
  }
  {
    // ② 即时生效：切 locale 后同一个 t() 立刻给新文案（不 reload、不重导入）
    setLocale("zh-CN", { persist: false });
    const before = t("settings.title");
    setLocale("en", { persist: false, systemLanguages: ["en-US"] });
    const after = t("settings.title");
    const enBody = t("modelStatus.generating");
    setLocale("zh-CN", { persist: false });
    const backZh = t("modelStatus.generating");
    check("切语言即时生效：同一 t() 立刻返回新 locale 文案（中→英→中）",
      before === "设置" && after === "Settings" && enBody === "Generating" && backZh === "生成中",
      `${before} → ${after} / ${enBody} → ${backZh}`);
  }
  {
    // ③ 静态 HTML 的 data-i18n / data-i18n-attr 键必须在两表里都有（防拼错键名/漏补 en）
    const collect = (file) => {
      const html = fs.readFileSync(path.join(WEB, file), "utf8");
      const keys = new Set();
      for (const m of html.matchAll(/data-i18n="([^"]+)"/g)) keys.add(m[1]);
      for (const m of html.matchAll(/data-i18n-attr="([^"]+)"/g)) {
        for (const part of m[1].split(";")) {
          const at = part.indexOf(":");
          if (at > 0) keys.add(part.slice(at + 1).trim());
        }
      }
      return [...keys].filter(Boolean);
    };
    const all = [...new Set([...collect("index.html"), ...collect("tutorial.html")])];
    const missingZh = all.filter((k) => !(k in ZH_CN));
    const missingEn = all.filter((k) => !(k in EN));
    check("静态 HTML（index.html + tutorial.html）的 data-i18n 键在两表里都存在",
      all.length >= 100 && missingZh.length === 0 && missingEn.length === 0,
      `keys=${all.length} zh-missing=[${missingZh.slice(0, 5).join(",")}] en-missing=[${missingEn.slice(0, 5).join(",")}]`);
  }
  {
    // ④ 离线教程页经典脚本 tutorial.js：在假 DOM 里跑一遍，档位解析与 SPA 同口径 + 落 DOM
    const script = fs.readFileSync(path.join(WEB, "tutorial.js"), "utf8");
    const runDriver = (mode, langs) => {
      const store = new Map([["pihub.locale", mode]]);
      const makeEl = (attrs) => ({
        attrs: { ...attrs },
        textContent: "",
        getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
        setAttribute(k, v) { this.attrs[k] = String(v); },
      });
      const titleEl = makeEl({ "data-i18n": "tutorial.head.1" });
      const navEl = makeEl({ "data-i18n-attr": "aria-label:tutorial.nav.aria" });
      const manifest = { href: "", getAttribute() { return this.href; }, setAttribute(k, v) { this.href = v; } };
      const doc = {
        documentElement: { lang: "" },
        querySelector(sel) { return sel === 'link[rel="manifest"]' ? manifest : null; },
        querySelectorAll(sel) { return sel === "[data-i18n]" ? [titleEl] : sel === "[data-i18n-attr]" ? [navEl] : []; },
      };
      const ctx = { document: doc, localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null) }, navigator: { languages: langs } };
      tutorialDriver(script, ctx);
      return { lang: doc.documentElement.lang, manifest: manifest.href, title: titleEl.textContent, nav: navEl.attrs["aria-label"] };
    };
    const zhRun = runDriver("zh-CN", ["en-US"]);
    const enRun = runDriver("en", ["zh-CN"]);
    const followEn = runDriver("follow", ["en-US"]);
    const followZh = runDriver("follow", ["zh-Hans"]);
    check("教程页经典脚本 tutorial.js：zh-CN/en/follow 三档落 <html lang> + manifest + 文案",
      zhRun.lang === "zh-CN" && zhRun.manifest === "/manifest.webmanifest" && zhRun.title === ZH_CN["tutorial.head.1"] && zhRun.nav === ZH_CN["tutorial.nav.aria"]
        && enRun.lang === "en" && enRun.manifest === "/manifest.en.webmanifest" && enRun.title === EN["tutorial.head.1"] && enRun.nav === EN["tutorial.nav.aria"]
        && followEn.lang === "en" && followZh.lang === "zh-CN",
      `zh=${JSON.stringify(zhRun)} en=${JSON.stringify(enRun)}`);
    const drift = ["follow", "zh-CN", "en"].flatMap((mode) => [["en-US"], ["zh-CN"], ["zh-Hans"], []].map((langs) => (
      i18n.resolveLocale(mode, langs) === tutorialDriver.resolveLocale(script, mode, langs)
    )));
    check("教程页与 SPA 的档位解析逐格同口径（3 档 × 4 组系统语言）", drift.every(Boolean), `格子=${drift.length}`);
  }
  {
    // ⑤ 缺键告警：只 warn 一次 + 记入 missingKeys（不刷屏、不抛）
    const warns = [];
    const realWarn = console.warn;
    console.warn = (...args) => warns.push(args.join(" "));
    try {
      setLocale("zh-CN", { persist: false });
      const got = t("zzz.never.defined.1");
      const gotAgain = t("zzz.never.defined.1");
      check("缺键：返回 key 本身、记入 missingKeys、console.warn 同一键只一次",
        got === "zzz.never.defined.1" && gotAgain === got && missingKeys().includes("zzz.never.defined.1")
          && warns.filter((w) => w.includes("zzz.never.defined.1")).length === 1,
        `warns=${warns.length}`);
    } finally {
      console.warn = realWarn;
    }
  }
  {
    // ⑥ locale-format.js：两档都不产 NaN，且 zh-CN 逐字保持旧口径
    const lf = localeFormat;
    const zhSamples = [
      lf.formatDecimal(1.6, 2, "zh-CN") === "1.60",
      lf.formatDecimal(160, 1, "zh-CN") === "160.0",
      lf.formatPercent(0.982, 1, "zh-CN") === "98.2%",
      lf.formatCost(3.0873, 3, "zh-CN") === "$3.087",
      lf.formatFileSize(2048, "zh-CN") === "2.0 KB" && lf.formatFileSize(1536 * 1024, "zh-CN") === "1.5 MB" && lf.formatFileSize(12, "zh-CN") === "12 B",
      lf.formatFileSize(null, "zh-CN") === "" && lf.formatDecimal("x", 2, "zh-CN") === "",
    ];
    const enSamples = [
      lf.formatDecimal(1.6, 2, "en") === "1.60",
      lf.formatPercent(0.982, 1, "en") === "98.2%",
      lf.formatFileSize(2048, "en") === "2.0 KB",
      lf.formatDateParts("2026-12-18T09:05:00", "en").time.length > 0 && lf.formatDateParts("2026-12-18T09:05:00", "zh-CN").time === "09:05",
      lf.relativeTimeSlot(30_000).slot === "justNow" && lf.relativeTimeSlot(180_000).slot === "minutes" && lf.relativeTimeSlot(180_000).n === 3
        && lf.relativeTimeSlot(7_200_000).slot === "hours" && lf.relativeTimeSlot(90_000_000).slot === "date",
    ];
    const nanFree = ["zh-CN", "en"].every((loc) => ![lf.formatDecimal(0, 1, loc), lf.formatPercent(0, 1, loc), lf.formatFileSize(1024, loc), lf.formatCost(1, 3, loc)].some((v) => /NaN|undefined/.test(v)));
    check("locale-format.js：zh-CN 保持旧口径（1.60/160.0/98.2%/2.0 KB）+ en 正常 + 无 NaN",
      zhSamples.every(Boolean) && enSamples.every(Boolean) && nanFree,
      `zh=${zhSamples.filter(Boolean).length}/${zhSamples.length} en=${enSamples.filter(Boolean).length}/${enSamples.length}`);
  }

  // ---------- ⑦ G-2（dual-client-align-r2 g0）：--shared 白名单门 ----------
  {
    const parseKt = (file) => i18nGate.parseKtTable(fs.readFileSync(file, "utf8"));
    const ktZh = parseKt(path.join(SUITE, "pi-hub-android/app/src/main/java/dev/pi/hub/StringsZhCn.kt"));
    const ktEn = parseKt(path.join(SUITE, "pi-hub-android/app/src/main/java/dev/pi/hub/StringsEn.kt"));
    const diffs = [];
    for (const key of Object.keys(ZH_CN)) {
      if (ktZh[key] !== undefined && ZH_CN[key] !== ktZh[key]) diffs.push({ key, lang: "zh-CN", web: ZH_CN[key], android: ktZh[key] });
      if (ktEn[key] !== undefined && EN[key] !== ktEn[key]) diffs.push({ key, lang: "en", web: EN[key], android: ktEn[key] });
    }
    const res = i18nGate.classifySharedDiffs(diffs, i18nGate.SHARED_COPY_WHITELIST);
    check(
      "G-2 --shared 白名单：w0 对齐后实际差异只剩 exempt 4 条（22 条 align 已一致可清理），无未登记差异",
      res.failures.length === 0 && res.unlisted.length === 0 && res.listed.length === 4
        && res.listed.every((d) => d.decision === "exempt")
        && res.stale.length === 22 && res.stale.every((e) => e.decision === "align")
        && i18nGate.SHARED_COPY_WHITELIST.length === 26,
      res.failures.join(" | ") || `listed=${res.listed.length} stale=${res.stale.length} whitelist=${i18nGate.SHARED_COPY_WHITELIST.length}`,
    );
    const wl = i18nGate.SHARED_COPY_WHITELIST;
    const wlAlign = wl.filter((e) => e.decision === "align").length;
    const wlExempt = wl.filter((e) => e.decision === "exempt").length;
    const exemptListed = res.listed.filter((d) => d.decision === "exempt").length;
    check("G-2 --shared 裁定：白名单仍保留 align=22 / exempt=4（全部带 reason + YYYY-MM-DD）；当前 diff 的 exempt=4",
      wlAlign === 22 && wlExempt === 4 && exemptListed === 4
        && wl.every((e) => String(e.reason ?? "").trim() && /^\d{4}-\d{2}-\d{2}$/.test(String(e.date ?? ""))),
      `wl align=${wlAlign} exempt=${wlExempt} listed exempt=${exemptListed}`);
    const syn = i18nGate.SHARED_SYNONYM_KEYS;
    check("G-2 同义异名键：drawer.empty* 2 对登记且两侧键都存在",
      syn.length === 2 && syn.every((pair) => ZH_CN[pair.webKey] !== undefined && ktZh[pair.androidKey] !== undefined),
      JSON.stringify(syn.map((pair) => [pair.webKey, pair.androidKey])));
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
  check("阴控 tutorial.js 经典脚本：坏实现不落 textContent（留空）⇒ 判红", (() => {
    const script = fs.readFileSync(path.join(WEB, "tutorial.js"), "utf8");
    const runWith = (source) => {
      const makeEl = (attrs) => ({ attrs: { ...attrs }, textContent: "", getAttribute(k) { return this.attrs[k] ?? null; }, setAttribute(k, v) { this.attrs[k] = String(v); } });
      const titleEl = makeEl({ "data-i18n": "tutorial.head.1" });
      const doc = { documentElement: { lang: "" }, querySelector: () => null, querySelectorAll: (sel) => (sel === "[data-i18n]" ? [titleEl] : []) };
      tutorialDriver(source, { document: doc, localStorage: { getItem: () => "zh-CN" }, navigator: { languages: ["zh-CN"] } });
      return titleEl.textContent;
    };
    const good = runWith(script);
    const bad = runWith(script.replace("nodes[i].textContent = text(locale, key);", "void key;"));
    return good === ZH_CN["tutorial.head.1"] && bad === "";
  })());
  check("阴控 G-2 --shared：未登记差异必红 / 白名单坏条目必红 / 全登记必绿", (() => {
    const wl = [{ key: "time.justNow", lang: "en", decision: "align", reason: "统一", date: "2026-12-20" }];
    const diff = { key: "time.justNow", lang: "en", web: "just now", android: "Just now" };
    const good = i18nGate.classifySharedDiffs([diff], wl);
    const unlisted = i18nGate.classifySharedDiffs([diff, { ...diff, key: "drawer.query" }], wl);
    const badEntry = i18nGate.classifySharedDiffs([diff], [{ key: "time.justNow", lang: "en", decision: "align", reason: "" }]);
    return good.failures.length === 0 && unlisted.failures.some((f) => /未登记/.test(f)) && badEntry.failures.some((f) => /缺 reason|date/.test(f));
  })());
  check("阴控 check-i18n 未知 flag（--android）必须 rc=2 不静默跑 web 门", (() => {
    const r = spawnSync(process.execPath, [path.join(HUB, "scripts", "check-i18n.mjs"), "--android", "--strict-zero"], { encoding: "utf8" });
    return r.status === 2 && /unknown flag/.test(r.stderr ?? "");
  })());
  check("阴控 locale-format 非法入参：坏实现（裸 toFixed 回 NaN）⇒ 判红", (() => {
    const good = localeFormat.formatDecimal("abc", 2, "zh-CN");
    const bad = Number("abc").toFixed(2);
    return good === "" && /NaN/.test(bad);
  })());
}

if (failures > 0) {
  console.log(`[web-i18n] FAIL（${failures} 条）`);
  process.exit(1);
}
console.log(`[web-i18n] PASS${SELFTEST ? "（selftest）" : ""}`);
process.exit(0);
