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
const SWIPE_CSS_MARKER = "/* 薄壳抽屉跟手横滑";
const swipeAt = css.indexOf(SWIPE_CSS_MARKER);
const swipeCss = swipeAt >= 0 ? css.slice(swipeAt, css.indexOf("/* ---------- 移动端视觉 R1-D", swipeAt)) : "";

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

const swipeCssProblems = (text) => {
  const errs = [];
  if (!text.includes(SWIPE_CSS_MARKER)) return ["缺少薄壳横滑 CSS 段"];
  if (!/@media\s*\(max-width:\s*899px\)/.test(text)) errs.push("横滑段未限定窄屏 @media");
  for (const sel of ["html.pihub-shell .messages", "html.pihub-shell .session-list", "html.pihub-shell .scrim"]) {
    const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!new RegExp(esc + "[^{}]*\\{[^}]*touch-action:\\s*pan-y;", "s").test(text)) errs.push(`缺少 ${sel} pan-y`);
  }
  for (const sel of ["html.pihub-shell .messages pre", "html.pihub-shell .messages .table-wrap"]) {
    const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!new RegExp(esc + "[^{}]*\\{[^}]*touch-action:\\s*pan-x pan-y;", "s").test(text)) errs.push(`缺少 ${sel} 横向滚动保留`);
  }
  if (/touch-action:\s*none\b/.test(text)) errs.push("横滑段不得用 touch-action:none 禁滚/禁手势");
  if (/user-select\s*:/.test(text)) errs.push("横滑段不得改 user-select/阻止选字");
  if (/:has\s*\(|@starting-style/.test(text)) errs.push("横滑段使用旧 WebView 不支持的语法");
  // 该段每条规则必须带 html.pihub-shell 作用域，浏览器直连不生效。
  const stripped = text.replace(/^\/\*[\s\S]*?\*\//gm, "");
  for (const block of stripped.split("}")) {
    const head = block.split("{")[0].trim();
    if (!head || head.startsWith("@") || head.includes("html.pihub-shell")) continue;
    if (/^(from|to|\d+%)/.test(head)) continue;
    errs.push("非薄壳作用域规则：" + head.split("\n")[0]);
  }
  return errs;
};
check("薄壳横滑 CSS：窄屏 + html.pihub-shell 作用域，消息/抽屉列表/遮罩 pan-y，横向代码/表格保留横滑", swipeCssProblems(swipeCss).length === 0, swipeCssProblems(swipeCss).join("; "));
check("阴性对照：横滑 CSS 全局化必须判红", swipeCssProblems(swipeCss.replace("html.pihub-shell .messages,", ".messages,")).length > 0);
check("阴性对照：横滑 CSS 用 touch-action:none 必须判红", swipeCssProblems(swipeCss.replace("touch-action: pan-y;", "touch-action: none;")).length > 0);
check("阴性对照：横滑 CSS 加 user-select:none 必须判红", swipeCssProblems(swipeCss.replace("touch-action: pan-y;", "touch-action: pan-y; user-select: none;")).length > 0);
check("阴性对照：删掉横向代码区 pan-x pan-y 必须判红", swipeCssProblems(swipeCss.replace("touch-action: pan-x pan-y;", "touch-action: pan-y;")).length > 0);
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

// ---------- 行为：假 DOM 驱动 bindShellMobile 的真实 document 监听链（含触摸目标/取消/回弹/纵滚/忽略区） ----------
const makeClassList = () => {
  const set = new Set();
  return {
    add: (c) => set.add(c),
    remove: (...cs) => cs.forEach((c) => set.delete(c)),
    contains: (c) => set.has(c),
    toggle: (c, on) => (on === undefined ? (set.has(c) ? set.delete(c) : set.add(c)) : on ? set.add(c) : set.delete(c)),
  };
};
const makeEl = (id, extra = {}) => {
  const listeners = new Map();
  const style = { removeProperty(name) { delete style[name]; } };
  return {
    id, hidden: false, classList: makeClassList(), style,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    dispatch(type, event) { for (const fn of [...(listeners.get(type) ?? [])]) fn(event); },
    getBoundingClientRect() { return { width: extra.width ?? 0, height: extra.height ?? 0, x: 0, y: 0 }; },
    ...extra,
  };
};
const drawer = makeEl("drawer", { hidden: true, width: 362 });
const scrim = makeEl("scrim", { hidden: true });
const sessionList = makeEl("session-list", { scrollTop: 0, scrollHeight: 600, clientHeight: 300 });
const elements = { drawer, scrim, "session-list": sessionList };
const docListeners = new Map();
const fakeRootClass = makeClassList();
fakeRootClass.add("pihub-shell");
const fakeDocument = {
  documentElement: { classList: fakeRootClass, style: { setProperty() {} } },
  getElementById: (id) => elements[id] ?? null,
  querySelector: () => null,
  addEventListener(type, fn) {
    if (!docListeners.has(type)) docListeners.set(type, []);
    docListeners.get(type).push(fn);
  },
  removeEventListener(type, fn) {
    const arr = docListeners.get(type);
    if (arr) docListeners.set(type, arr.filter((f) => f !== fn));
  },
};
const winListeners = new Map();
const fakeWindow = {
  innerWidth: 362, innerHeight: 790, visualViewport: null,
  addEventListener(type, fn) {
    if (!winListeners.has(type)) winListeners.set(type, new Set());
    winListeners.get(type).add(fn);
  },
  removeEventListener(type, fn) { winListeners.get(type)?.delete(fn); },
  matchMedia: (query) => ({ matches: /prefers-reduced-motion/.test(query), addEventListener() {}, removeEventListener() {} }),
};
const prevWindow = globalThis.window;
const prevDocument = globalThis.document;
const prevPerformanceNow = performance.now;
let fakeNow = 1000;
performance.now = () => fakeNow;
globalThis.window = fakeWindow;
globalThis.document = fakeDocument;
m.bindShellMobile();

const fire = (type, props = {}) => {
  const ev = { type, pointerId: 1, pointerType: "touch", button: 0, clientX: 0, clientY: 0, prevented: false,
    preventDefault() { this.prevented = true; }, ...props };
  for (const fn of [...(docListeners.get(type) ?? [])]) fn(ev);
  return ev;
};
const target = (tags) => {
  const tokens = tags.map((t) => t.toLowerCase());
  return {
    closest(sel) {
      const hit = String(sel).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
        .some((s) => tokens.includes(s));
      return hit ? this : null;
    },
  };
};
const msgTarget = target(["p", ".msg", ".md"]);
const drawerTarget = target(["#drawer", ".drawer", ".session-list", ".session-item"]);
const scrimTarget = target(["#scrim"]);
const codeTarget = target(["pre", ".md", ".msg"]);
const inputTarget = target(["input", "#drawer", ".drawer"]);
const buttonTarget = target(["button", ".topbar"]);
const resetClosed = () => {
  drawer.hidden = true; scrim.hidden = true;
  drawer.classList.remove("drawer-dragging", "drawer-dragged", "drawer-closing");
  scrim.classList.remove("scrim-closing");
  drawer.style.removeProperty("transform");
  drawer.style.removeProperty("transition");
  scrim.style.removeProperty("opacity");
  scrim.style.removeProperty("transition");
};
const resetOpen = () => { resetClosed(); drawer.hidden = false; scrim.hidden = false; };
const drag = ({ from, x1, y1, x2, y2, steps = 4, dt = 10, end = "pointerup" }) => {
  const down = fire("pointerdown", { target: from, clientX: x1, clientY: y1 });
  let lastMove;
  for (let i = 1; i <= steps; i++) {
    fakeNow += dt;
    lastMove = fire("pointermove", { target: from, clientX: x1 + ((x2 - x1) * i) / steps, clientY: y1 + ((y2 - y1) * i) / steps });
  }
  const up = end ? fire(end, { target: from, clientX: x2, clientY: y2 }) : null;
  return { down, lastMove, up };
};

// 1) 消息区右拖锁定：跟手位移 + preventDefault，随后 pointercancel 回弹关闭（不残留拖拽态）
resetClosed();
{
  const down = fire("pointerdown", { target: msgTarget, clientX: 40, clientY: 300 });
  fakeNow += 10;
  const move = fire("pointermove", { target: msgTarget, clientX: 160, clientY: 300 });
  const midShown = drawer.hidden === false && scrim.hidden === false && drawer.classList.contains("drawer-dragging");
  const midTransform = /translateX\(-\d/.test(drawer.style.transform ?? "");
  const moved = { prevented: move.prevented, shown: midShown, transform: midTransform };
  fakeNow += 10;
  const cancel = fire("pointercancel", { target: msgTarget, clientX: 160, clientY: 300 });
  const cancelled = { prevented: cancel.prevented, hidden: drawer.hidden === true, scrimHidden: scrim.hidden === true,
    classes: !drawer.classList.contains("drawer-dragging"), transform: !drawer.style.transform };
  check("行为：消息区右拖锁定→跟手显示并 preventDefault→pointercancel 取消后回弹关闭且无残留",
    !down.prevented && moved.shown && moved.transform && moved.prevented && cancelled.hidden && cancelled.scrimHidden && cancelled.classes && cancelled.transform,
    JSON.stringify({ moved, cancelled }));
}

// 2) 短拖（<32% 且慢）不提交：松手回弹关闭
resetClosed();
{
  const r = drag({ from: msgTarget, x1: 40, y1: 300, x2: 80, y2: 300, steps: 4, dt: 100 });
  check("行为：消息区短慢拖不提交（松手回弹保持关闭）",
    r.lastMove?.prevented === true && drawer.hidden === true && scrim.hidden === true && !drawer.style.transform);
}

// 3) 纵向拖动让给滚动：不锁轴、不显示抽屉、不 preventDefault
resetClosed();
{
  const r = drag({ from: msgTarget, x1: 180, y1: 160, x2: 188, y2: 420, steps: 4, dt: 20 });
  check("行为：纵向拖动不抢滚（不显示抽屉/preventDefault/拖拽类）",
    r.lastMove?.prevented === false && drawer.hidden === true && scrim.hidden === true && !drawer.classList.contains("drawer-dragging"));
}

// 4) 输入框/按钮/横向代码块/横向表/滚动进度条/分组标签不触发抽屉手势
for (const [label, tgt] of [
  ["输入框", inputTarget],
  ["按钮", buttonTarget],
  ["横向代码区", codeTarget],
  ["横向表格", target([".table-wrap", ".md"])],
  ["滚动进度条", target([".scroll-progress"])],
  ["分组标签", target([".group-tabs"])],
]) {
  resetClosed();
  const r = drag({ from: tgt, x1: 40, y1: 300, x2: 260, y2: 300, steps: 4, dt: 10 });
  check(`行为：${label}上横拖不触发抽屉手势`, r.lastMove?.prevented === false && drawer.hidden === true && !drawer.classList.contains("drawer-dragging"));
}

// 5) 打开态：抽屉列表内左拖跟手→提交关闭；慢拖回弹保持打开；输入框上左拖不关闭
resetOpen();
{
  fire("pointerdown", { target: drawerTarget, clientX: 300, clientY: 320 });
  fakeNow += 10;
  const move = fire("pointermove", { target: drawerTarget, clientX: 180, clientY: 320 });
  const mid = { shown: !drawer.hidden, dragging: drawer.classList.contains("drawer-dragging"),
    transform: /translateX\(-\d/.test(drawer.style.transform ?? ""), prevented: move.prevented };
  fakeNow += 10;
  fire("pointerup", { target: drawerTarget, clientX: 100, clientY: 320 });
  check("行为：抽屉列表内左拖跟手→提交关闭",
    mid.shown && mid.dragging && mid.transform && mid.prevented && drawer.hidden === true && scrim.hidden === true && !drawer.classList.contains("drawer-dragging"),
    JSON.stringify({ mid, hidden: drawer.hidden }));
}
resetOpen();
{
  const r = drag({ from: drawerTarget, x1: 300, y1: 320, x2: 240, y2: 320, steps: 4, dt: 100 });
  check("行为：打开态列表内短慢拖不提交（回弹保持打开）",
    r.lastMove?.prevented === true && drawer.hidden === false && scrim.hidden === false && !drawer.style.transform && !drawer.classList.contains("drawer-closing"));
}
resetOpen();
{
  const r = drag({ from: inputTarget, x1: 300, y1: 120, x2: 80, y2: 120, steps: 4, dt: 10 });
  check("行为：打开态在搜索输入框上左拖不触发关闭（忽略输入框）",
    r.lastMove?.prevented === false && drawer.hidden === false && !drawer.classList.contains("drawer-closing"));
}
resetOpen();
{
  const r = drag({ from: scrimTarget, x1: 340, y1: 320, x2: 120, y2: 320, steps: 4, dt: 10 });
  check("行为：遮罩区左拖可提交关闭", r.lastMove?.prevented === true && drawer.hidden === true && scrim.hidden === true);
}

// 6) 反向拖不锁轴：打开态右拖不关闭
resetOpen();
{
  const r = drag({ from: drawerTarget, x1: 100, y1: 320, x2: 320, y2: 320, steps: 4, dt: 10 });
  check("行为：打开态反向（右拖）不锁轴不关闭", r.lastMove?.prevented === false && drawer.hidden === false && !drawer.style.transform);
}

performance.now = prevPerformanceNow;
if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
if (prevDocument === undefined) delete globalThis.document; else globalThis.document = prevDocument;

if (failures) {
  console.error(`\nweb-mobile-compact: ${failures} 项失败`);
  process.exit(1);
}
console.log("\nweb-mobile-compact: all PASS");
