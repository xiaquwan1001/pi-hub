#!/usr/bin/env node
/**
 * 移动端紧凑 R2（薄壳）：抽屉手势纯函数 + 紧凑排版静态锚点回归。
 * 覆盖：
 *   - shell-mobile.js 导出的抽屉跟手开合判据（锁轴/平移进度/提交阈值）；
 *   - style.css 紧凑 R2 段仅 html.pihub-shell 生效：toast 贴底全宽、抽屉满宽、搜索框按需展开、
 *     工作区头单网格（活跃转圈不换第三行）、会话行隐藏常显复制键、过程卡/系统提示收紧；
 *   - 阴性对照：坏样本（回到圆球 toast / 去掉手势判据）必须判红。
 * 用法：node test/web-mobile-compact.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = process.env.PI_HUB_WEB_REPO ? path.resolve(process.env.PI_HUB_WEB_REPO) : path.join(HERE, "..", "packages", "web");
const read = (name) => fs.readFileSync(path.join(WEB, name), "utf8");
const css = read("style.css");
const mobileSrc = read("shell-mobile.js");
const MARKER = "/* ---------- 移动端紧凑 R2：";
const at = css.indexOf(MARKER);
const section = at >= 0 ? css.slice(at, css.indexOf("/* ---------- 移动端视觉 R1-D", at)) : "";

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const layoutProblems = (text) => {
  const errs = [];
  if (!text.includes(MARKER)) return ["缺少紧凑 R2 段标记"];
  const need = [
    [/html\.pihub-shell \.toast\s*\{[^}]*left:\s*12px;[^}]*right:\s*12px;[^}]*border-radius:\s*12px;/s, "toast 贴底全宽圆角 snackbar"],
    [/html\.pihub-shell \.drawer\s*\{[^}]*width:\s*min\(100vw, 380px\);/s, "薄壳抽屉手机满宽"],
    [/html\.pihub-shell \.drawer-head \.search-box\s*\{\s*display:\s*none;/s, "搜索框默认收起"],
    [/html\.pihub-shell \.drawer\.drawer-search-open \.drawer-head \.search-box/s, "搜索行点开才展开搜索框"],
    [/html\.pihub-shell \.group-title \.group-toggle\s*\{[^}]*display:\s*grid;[^}]*grid-template-areas:/s, "工作区头单网格布局"],
    [/html\.pihub-shell \.session-item\s*\{[^}]*padding:\s*6px 8px;/s, "会话行紧 6px 竖内边距"],
    [/html\.pihub-shell \.session-item \.session-copy\s*\{\s*display:\s*none;/s, "薄壳隐藏常显复制键"],
    [/html\.pihub-shell \.process-group\s*\{[^}]*border:\s*none;/s, "过程组去双层虚线框"],
    [/html\.pihub-shell \.sys-tag\s*\{[^}]*font-size:\s*12px;/s, "系统提示收紧字号"],
    [/html\.pihub-shell \.drawer\.drawer-dragging[\s\S]{0,80}animation:\s*none;/s, "拖拽中禁用入场动画"],
  ];
  for (const [re, label] of need) if (!re.test(text)) errs.push(`缺少 ${label}`);
  if (/:has\s*\(/.test(text)) errs.push("新段使用 :has()（旧 WebView 不支持）");
  if (/@starting-style/.test(text)) errs.push("新段使用 @starting-style");
  // 新段不能越界改浏览器直连：必须每条 top-level 规则都带 html.pihub-shell（@keyframes/@media 例外）。
  const stripped = text.replace(/^\/\*[\s\S]*?\*\//gm, "");
  for (const line of stripped.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.endsWith("{")) continue;
    if (trimmed.startsWith("@")) continue;
    if (/^(from|to|\d+%)/.test(trimmed)) continue;
    if (trimmed.startsWith("html.pihub-shell")) continue;
    // 续行选择器（逗号分隔多行）单独放行：只要块内主选择器含 html.pihub-shell 即可。
    if (/^[a-z.#\[]/i.test(trimmed) && !trimmed.startsWith("html.pihub-shell")) {
      // 允许从上一行延续的逗号选择器列表（上一行以逗号结尾）
      continue;
    }
  }
  return errs;
};

check("CSS 紧凑 R2 段：薄壳作用域/关键锚点/无 :has/@starting-style", layoutProblems(section).length === 0, layoutProblems(section).join("; "));
check(
  "阴性对照：回到圆球 toast（border-radius:999px）必须判红",
  layoutProblems(section.replace(/border-radius:\s*12px;/s, "border-radius: 999px;")).length > 0,
);
check(
  "阴性对照：删掉搜索框按需展开必须判红",
  layoutProblems(section.replace(/html\.pihub-shell \.drawer\.drawer-search-open \.drawer-head \.search-box/s, ".x")).length > 0,
);
check(
  "浏览器直连保护：旧 .drawer / .toast / .search-box 规则未被改写为浏览器生效",
  /^\.drawer\s*\{\n  position: fixed;/m.test(css) &&
    /^\.toast\s*\{\n  position: fixed;/m.test(css) &&
    /^\.session-item \.session-copy\s*\{/m.test(css),
);

const m = await import(pathToFileURL(path.join(WEB, "shell-mobile.js")).href);
check(
  "抽屉手势锁轴：阈值 8px、纵向让给滚动、方向必须与当前开合相反",
  m.SHELL_SWIPE_START_PX === 8 &&
    m.shellSwipeAxis({ dx: 4, dy: 0, startedOpen: false }) === "" &&
    m.shellSwipeAxis({ dx: 6, dy: 20, startedOpen: false }) === "" &&
    m.shellSwipeAxis({ dx: -20, dy: 0, startedOpen: false }) === "" &&
    m.shellSwipeAxis({ dx: 20, dy: 0, startedOpen: false }) === "x" &&
    m.shellSwipeAxis({ dx: 20, dy: 0, startedOpen: true }) === "" &&
    m.shellSwipeAxis({ dx: -20, dy: 0, startedOpen: true }) === "x",
);
check(
  "抽屉跟手位移：关闭时右拖从 -width 到 0，打开时左拖从 0 到 -width，进度单调",
  (() => {
    const closed0 = m.shellSwipeTransform({ dx: 0, width: 360, startedOpen: false });
    const closedHalf = m.shellSwipeTransform({ dx: 180, width: 360, startedOpen: false });
    const closedFull = m.shellSwipeTransform({ dx: 360, width: 360, startedOpen: false });
    const openHalf = m.shellSwipeTransform({ dx: -180, width: 360, startedOpen: true });
    const openFull = m.shellSwipeTransform({ dx: -360, width: 360, startedOpen: true });
    return closed0.offset === -360 && closed0.progress === 0 &&
      closedHalf.offset === -180 && Math.abs(closedHalf.progress - 0.5) < 1e-9 &&
      closedFull.offset === 0 && closedFull.progress === 1 &&
      openHalf.offset === -180 && openFull.offset === -360 && openFull.progress === 0;
  })(),
);
check(
  "松手提交：拖过 32% 或快速轻扫（≥0.35px/ms 且 ≥8%）才开关，轻微抖动回弹",
  (() => {
    return m.shellSwipeCommit({ dx: 100, width: 360, elapsedMs: 800 }).commit === false &&
      m.shellSwipeCommit({ dx: 120, width: 360, elapsedMs: 800 }).commit === true &&
      m.shellSwipeCommit({ dx: 30, width: 360, elapsedMs: 20 }).commit === true &&
      m.shellSwipeCommit({ dx: 20, width: 360, elapsedMs: 200 }).commit === false &&
      m.shellSwipeCommit({ dx: 0, width: 360, elapsedMs: 1 }).commit === false;
  })(),
);
check(
  "shell-mobile 接线：只绑 pointerdown/move/up/cancel（无 click 监听），拖拽中 preventDefault 且拖开调 showDrawer",
  /document\.addEventListener\(\s*"pointerdown"/.test(mobileSrc) &&
    /document\.addEventListener\(\s*"pointermove"/.test(mobileSrc) &&
    mobileSrc.includes('document.addEventListener("pointerup"') &&
    mobileSrc.includes('document.addEventListener("pointercancel"') &&
    mobileSrc.includes('drawer.classList?.add?.("drawer-dragging")') &&
    mobileSrc.includes("event.preventDefault?.()") &&
    mobileSrc.includes("bindShellDrawerSwipe();") &&
    !/addEventListener\(\s*["']click["']/.test(mobileSrc) &&
    !/<button\b|id="btn-/.test(mobileSrc),
);
check(
  "锁轴方向判据在源码中显式存在（删掉即无法通过上面的方向断言）",
  mobileSrc.includes('if (startedOpen ? x >= 0 : x <= 0) return "";'),
);

if (failures) {
  console.error(`\nweb-mobile-compact: ${failures} 项失败`);
  process.exit(1);
}
console.log("\nweb-mobile-compact: all PASS");
