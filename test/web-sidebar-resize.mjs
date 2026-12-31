#!/usr/bin/env node
/**
 * 侧栏宽度拖拽（桌面宽屏）回归：纯宽度钳制/存储解析 + 静态接线 + 窄屏/折叠/薄壳隐藏。
 *
 * 判据：
 *   1) sidebarWidthRange / clampSidebarWidth / parseStoredSidebarWidth：默认 264、min 200、max 480，
 *      上限随视口收紧且正文至少留 360px；坏值回落默认 264；空存储返回 null（走 CSS 默认）。
 *   2) index.html 抽屉内有 #drawer-resize（role=separator + 键表 aria-title + tabindex），不是 button/btn-*（A12 棘轮不涨）。
 *   3) style.css 宽屏展示、折叠态/薄壳隐藏；宽度仅由 html[data-sidebar-width] 覆盖，默认仍为 --sidebar: 264px。
 *   4) sidebar-resize.js 接 pointerdown/pointermove/pointerup/cancel、dblclick 复位、键盘 ←/→/Home/End，
 *      持久化键 STORE_KEYS.sidebarWidth === "pihub.sidebarWidth"；dialogs.js 绑定并在 applySidebarCollapsed 里回放。
 *   5) i18n 两表有 drawer.resize。
 *
 * 用法：node test/web-sidebar-resize.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.resolve(HERE, "..");
const WEB = process.env.PI_HUB_WEB_REPO ? path.resolve(process.env.PI_HUB_WEB_REPO) : path.join(HUB, "packages", "web");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const mod = await import(pathToFileURL(path.join(WEB, "sidebar-resize.js")).href);
const { STORE_KEYS } = await import(pathToFileURL(path.join(WEB, "state.js")).href);
const { ZH_CN } = await import(pathToFileURL(path.join(WEB, "i18n.zh-CN.js")).href);
const { EN } = await import(pathToFileURL(path.join(WEB, "i18n.en.js")).href);
const css = fs.readFileSync(path.join(WEB, "style.css"), "utf8");
const html = fs.readFileSync(path.join(WEB, "index.html"), "utf8");
const sidebarSrc = fs.readFileSync(path.join(WEB, "sidebar-resize.js"), "utf8");
const dialogsSrc = fs.readFileSync(path.join(WEB, "dialogs.js"), "utf8");
const groupTabsSrc = fs.readFileSync(path.join(WEB, "group-tabs.js"), "utf8");
const panelsSrc = fs.readFileSync(path.join(WEB, "panels.js"), "utf8");
const appSrc = fs.readFileSync(path.join(WEB, "app.js"), "utf8");
const modelSettingsSrc = fs.readFileSync(path.join(WEB, "model-settings.js"), "utf8");

// ---------- 1) 纯函数 ----------
check(
  "默认/范围常量：264 / 200..480 / 正文最小 360",
  mod.SIDEBAR_WIDTH_DEFAULT === 264 && mod.SIDEBAR_WIDTH_MIN === 200 && mod.SIDEBAR_WIDTH_MAX === 480 && mod.SIDEBAR_WIDTH_CONTENT_MIN === 360,
);
check(
  "视口 1000 / 1920 → 范围 200..480",
  JSON.stringify(mod.sidebarWidthRange(1000)) === JSON.stringify({ min: 200, max: 480 }) &&
    JSON.stringify(mod.sidebarWidthRange(1920)) === JSON.stringify({ min: 200, max: 480 }),
  JSON.stringify(mod.sidebarWidthRange(1000)),
);
check(
  "窄视口 700 → 上限收紧到 700-360=340（正文至少留 360px）",
  JSON.stringify(mod.sidebarWidthRange(700)) === JSON.stringify({ min: 200, max: 340 }),
  JSON.stringify(mod.sidebarWidthRange(700)),
);
check(
  "极限窄视口不会让上限低于下限",
  mod.sidebarWidthRange(400).max === mod.SIDEBAR_WIDTH_MIN,
);
check(
  "clampSidebarWidth：低于下限→200、高于上限→480、正常值原样、坏值→264",
  mod.clampSidebarWidth(120, 1000) === 200 &&
    mod.clampSidebarWidth(999, 1000) === 480 &&
    mod.clampSidebarWidth("320", 1000) === 320 &&
    mod.clampSidebarWidth("abc", 1000) === 264 &&
    mod.clampSidebarWidth(undefined, 1000) === 264,
);
check(
  "clampSidebarWidth 随视口收紧：800px 视口下 480 → 440",
  mod.clampSidebarWidth(480, 800) === 440,
);
check(
  "parseStoredSidebarWidth：空/坏值→null，数字串→整数",
  mod.parseStoredSidebarWidth(null) === null &&
    mod.parseStoredSidebarWidth("") === null &&
    mod.parseStoredSidebarWidth("abc") === null &&
    mod.parseStoredSidebarWidth("320") === 320 &&
    mod.parseStoredSidebarWidth(" 288.4 ") === 288,
);

// ---------- 2) HTML 把手 ----------
const drawerHtml = (() => {
  const from = html.indexOf('<aside id="drawer"');
  const to = html.indexOf("</aside>", from);
  return from >= 0 && to > from ? html.slice(from, to) : "";
})();
check("抽屉内有 #drawer-resize 拖拽把手", drawerHtml.includes('id="drawer-resize"'));
check(
  "#drawer-resize 是 role=separator（不是 button / btn-* 前缀，A12 入口棘轮不涨）",
  /id="drawer-resize"[^>]*role="separator"/.test(drawerHtml) &&
    !/id="drawer-resize"[^>]*<button/.test(drawerHtml) &&
    !/id="btn-drawer-resize"/.test(html),
);
check(
  "把手 aria-label/title 走键表 drawer.resize，带 tabindex=0 与 aria-valuemin/max/now",
  /id="drawer-resize"[^>]*data-i18n-attr="aria-label:drawer\.resize;title:drawer\.resize"/.test(drawerHtml) &&
    /id="drawer-resize"[^>]*tabindex="0"/.test(drawerHtml) &&
    /id="drawer-resize"[^>]*aria-valuemin="200"/.test(drawerHtml) &&
    /id="drawer-resize"[^>]*aria-valuemax="480"/.test(drawerHtml) &&
    /id="drawer-resize"[^>]*aria-valuenow="264"/.test(drawerHtml),
);
check("i18n 两表都有非空 drawer.resize 且占位符一致（无占位符）", Boolean(ZH_CN["drawer.resize"]?.trim()) && Boolean(EN["drawer.resize"]?.trim()) && !/\{[a-z]+\}/.test(ZH_CN["drawer.resize"] + EN["drawer.resize"]));

// ---------- 3) CSS ----------
const wideAt = css.indexOf("@media (min-width: 900px) {");
const wideCss = (() => {
  if (wideAt < 0) return "";
  let depth = 0;
  for (let i = css.indexOf("{", wideAt); i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}") {
      depth--;
      if (depth === 0) return css.slice(wideAt, i + 1);
    }
  }
  return "";
})();
check(
  "默认宽度仍保留 `--sidebar: 264px`，自定义宽度只由 html[data-sidebar-width] 覆盖",
  /:root\s*\{\s*\/\*[\s\S]*?\*\/\s*--sidebar:\s*264px;/.test(wideCss) &&
    /:root\[data-sidebar-width\]\s*\{[^}]*--sidebar:\s*var\(--sidebar-width\)/.test(wideCss),
);
check(
  "宽屏显示把手（col-resize、absolute、z-index 在抽屉内），折叠态隐藏",
  /\.drawer-resize\s*\{[^}]*display:\s*block/.test(wideCss) &&
    /\.drawer-resize\s*\{[^}]*position:\s*absolute/.test(wideCss) &&
    /\.drawer-resize\s*\{[^}]*cursor:\s*col-resize/.test(wideCss) &&
    /body\.sidebar-collapsed \.drawer-resize\s*\{[^}]*display:\s*none/.test(wideCss),
);
check(
  "基础（窄屏）隐藏把手；薄壳也显式隐藏把手",
  /(?:^|\n)\.drawer-resize\s*\{[^}]*display:\s*none/.test(css) &&
    /html\.pihub-shell \.drawer-resize\s*\{[^}]*display:\s*none/.test(css),
);
check(
  "薄壳抽屉宽度规则保持原样（不被桌面宽度偏好影响）",
  /html\.pihub-shell \.drawer\s*\{[^}]*width:\s*min\(312px, calc\(100vw - 48px\)\)/.test(css),
);
check(
  "拖拽中禁选中 + col-resize cursor",
  /body\.sidebar-resizing\s*\{[^}]*cursor:\s*col-resize[^}]*user-select:\s*none/.test(wideCss),
);
check(
  "最窄侧栏工具栏保持一行：功能键与活跃会话数气泡不换行（气泡只显示活跃数并留最小点击宽）",
  /\.workspace-sort-row\s*\{[^}]*display:\s*flex[^}]*flex-wrap:\s*nowrap/.test(css) &&
    /\.workspace-sort-row \.live-slot\s*\{[^}]*margin-left:\s*auto/.test(css) &&
    panelsSrc.includes("slot.textContent = shell ? slotView.text : String(count)") &&
    /\.live-slot\s*\{[^}]*min-width:\s*28px/.test(css),
);
check(
  "工作区分组气泡可选两排：设置项 single/double + 持久键 + boot/切换应用 data-group-tabs-layout",
  STORE_KEYS.groupTabsLayout === "pihub.groupTabsLayout" &&
    modelSettingsSrc.includes("groupTabsLayout") &&
    modelSettingsSrc.includes('choices: ["single", "double"]') &&
    groupTabsSrc.includes("export function applyGroupTabsLayout()") &&
    groupTabsSrc.includes("document.documentElement.dataset.groupTabsLayout") &&
    panelsSrc.includes("if (row.id === \"groupTabsLayout\") applyGroupTabsLayout();") &&
    appSrc.includes("applyGroupTabsLayout();") &&
    /:root\[data-group-tabs-layout="double"\] \.group-tabs\s*\{[^}]*flex-wrap:\s*wrap[^}]*overflow-y:\s*auto/.test(css) &&
    Boolean(ZH_CN["settings.groupTabsLayoutDouble"]?.trim()) && Boolean(EN["settings.groupTabsLayoutDouble"]?.trim()),
);


// ---------- 4) JS 接线 ----------
check(
  "STORE_KEYS.sidebarWidth === \"pihub.sidebarWidth\"",
  STORE_KEYS.sidebarWidth === "pihub.sidebarWidth",
);
check(
  "sidebar-resize.js 绑定指针拖拽（pointerdown/move/up/cancel）、双击复位与键盘 ←/→/Home/End",
  sidebarSrc.includes('handle.addEventListener("pointerdown"') &&
    sidebarSrc.includes('handle.addEventListener("pointermove"') &&
    sidebarSrc.includes('handle.addEventListener("pointerup"') &&
    sidebarSrc.includes('handle.addEventListener("pointercancel"') &&
    sidebarSrc.includes('handle.addEventListener("dblclick"') &&
    sidebarSrc.includes('handle.addEventListener("keydown"') &&
    sidebarSrc.includes('event.key === "ArrowLeft"') &&
    sidebarSrc.includes('event.key === "ArrowRight"') &&
    sidebarSrc.includes('event.key === "Home"') &&
    sidebarSrc.includes('event.key === "End"'),
);
check(
  "拖拽仅在宽屏且未折叠时启动，并写 store(STORE_KEYS.sidebarWidth)",
  sidebarSrc.includes("isWideScreen()") &&
    sidebarSrc.includes('document.body.classList.contains("sidebar-collapsed")') &&
    sidebarSrc.includes("store(STORE_KEYS.sidebarWidth") &&
    sidebarSrc.includes("unstore(STORE_KEYS.sidebarWidth)"),
);
check(
  "薄壳不吃桌面宽度偏好（applySidebarWidth 检查 html.pihub-shell）",
  sidebarSrc.includes('document.documentElement.classList.contains("pihub-shell")'),
);
check(
  "正文/输入区随侧栏宽度对称伸缩：宽屏留白按主区百分比（无固定 860px 物理上限）",
  /\.messages\s*\{\s*padding:\s*44px max\(20px,\s*4%\) 48px;/.test(wideCss) &&
    /\.composer\s*\{[^}]*padding-left:\s*max\(12px,\s*4%\);[^}]*padding-right:\s*max\(12px,\s*4%\);/s.test(wideCss) &&
    !wideCss.includes("calc((100% - 860px) / 2)"),
);

check(
  "dialogs.js 绑定把手并在 applySidebarCollapsed 里按视口回放宽度",
  dialogsSrc.includes('from "./sidebar-resize.js"') &&
    dialogsSrc.includes("bindSidebarResize();") &&
    /export function applySidebarCollapsed\(\) \{[\s\S]{0,400}applySidebarWidth\(\);/.test(dialogsSrc),
);
console.log(failures ? `\nWEB-SIDEBAR-RESIZE: FAIL (${failures})` : "\nWEB-SIDEBAR-RESIZE: OK");
process.exit(failures ? 1 : 0);
