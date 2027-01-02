#!/usr/bin/env node
/**
 * 移动端视觉 R1-A：薄壳抽屉分档顶栏 / 快捷入口滚动折叠纯函数与 CSS 回归。
 * 口径对齐旧端 pi-hub-android v0.67.0 DrawerTopBar.kt：
 *   - stepDrawerTopBarCollapse：48px 阈值、回顶 24px、近底部 220px 余量保护、底部 clamp 不当上滑；
 *   - stepDrawerHeaderLevel：0/1/2 分档（新对话 / 新工作区 / 搜索行常驻）、升档过余量门槛、搜索/多选强制展开。
 * 用法：node test/web-drawer-collapse.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = process.env.PI_HUB_WEB_REPO ? path.resolve(process.env.PI_HUB_WEB_REPO) : path.join(HERE, "..", "packages", "web");
globalThis.window = globalThis.window ?? { addEventListener() {}, removeEventListener() {} };
globalThis.document = globalThis.document ?? { getElementById() { return null; }, addEventListener() {} };

const m = await import(pathToFileURL(path.join(WEB, "shell-mobile.js")).href);
const css = fs.readFileSync(path.join(WEB, "style.css"), "utf8");
let failures = 0;
const check = (name, ok) => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
};
const step = m.stepDrawerTopBar;
const levelStep = m.stepDrawerHeaderLevel;

check("常量对齐旧端：阈值 48 / 回顶 24 / 余量 220", m.DRAWER_TOP_COLLAPSE_PX === 48 && m.DRAWER_TOP_OFFSET_PX === 24 && m.DRAWER_COLLAPSE_ROOM_RESERVE_PX === 220 && m.DRAWER_HEADER_LEVEL2_PX === 138);

// 顶栏：回顶 / 下滚 / 上滑 / 不足阈值 / 近底部
check("回顶（scrollTop ≤ 24）立即展开并把档位归 0、定锚回当前位置", (() => {
  const s = step({ collapsed: true, level: 2, anchor: 200 }, 10, 1000, 500);
  return s.collapsed === false && s.level === 0 && s.anchor === 10;
})());
check("下滚 ≥48px 且余量足够 ⇒ 收起顶栏并升到 1 档", (() => {
  const s = step({ collapsed: false, level: 0, anchor: 0 }, 100, 1000, 500);
  return s.collapsed === true && s.level === 1 && s.anchor === 100;
})());
check("下滚 ≥48px 且越过 138px ⇒ 升到 2 档", (() => {
  const s = step({ collapsed: false, level: 1, anchor: 80 }, 160, 1000, 500);
  return s.collapsed === true && s.level === 2 && s.anchor === 160;
})());
check("上滑 ≥48px ⇒ 展开顶栏（档位按当前 scrollTop 回落而不越级）", (() => {
  const s = step({ collapsed: true, level: 2, anchor: 200 }, 140, 1000, 500);
  return s.collapsed === false && s.level === 2 && s.anchor === 140;
})());
check("位移不足 48px（小抖）⇒ 折叠态/档位/锚点保持", (() => {
  const s = step({ collapsed: true, level: 1, anchor: 100 }, 130, 1000, 500);
  const up = step({ collapsed: true, level: 1, anchor: 100 }, 70, 1000, 500);
  return s.collapsed === true && s.level === 1 && s.anchor === 100 && up.collapsed === true && up.level === 1 && up.anchor === 100;
})());
check("近底部余量 <220px：下滚只重定锚、不收起也不升档", (() => {
  const s = step({ collapsed: false, level: 0, anchor: 0 }, 100, 600, 500);
  return s.collapsed === false && s.level === 0 && s.anchor === 100;
})());
check("近底部已折叠：继续下滚保持折叠但可重定锚", (() => {
  const s = step({ collapsed: true, level: 1, anchor: 50 }, 130, 600, 500);
  return s.collapsed === true && s.level === 1 && s.anchor === 130;
})());
check("底部 clamp 阴控：余量 0 时 scrollTop 回跳不当上滑，不展开也不降档", (() => {
  const s = step({ collapsed: true, level: 2, anchor: 300 }, 260, 700, 440);
  return s.collapsed === true && s.level === 2 && s.anchor === 260;
})());
check("底部 clamp 阴控：未折叠时回跳同样保持原态并重定锚", (() => {
  const s = step({ collapsed: false, level: 1, anchor: 260 }, 220, 720, 500);
  return s.collapsed === false && s.level === 1 && s.anchor === 220;
})());

// 分档顶栏独立纯函数
check("stepDrawerHeaderLevel：24/138 分档阈值", (() => {
  return levelStep(2, 24, 1000, 500) === 0 && levelStep(0, 25, 1000, 500) === 1 &&
    levelStep(1, 137, 1000, 500) === 1 && levelStep(1, 138, 1000, 500) === 2;
})());
check("stepDrawerHeaderLevel：升档受余量门槛保护，降档/回顶不受阻", (() => {
  return levelStep(0, 100, 600, 500) === 0 && levelStep(1, 120, 620, 500) === 1 &&
    levelStep(2, 100, 620, 500) === 1 && levelStep(1, 140, 620, 500) === 1 && levelStep(2, 140, 620, 500) === 2 &&
    levelStep(2, 10, 620, 500) === 0;
})());

// 搜索/多选强制显示
check("drawerTopBarVisible：搜索态/多选态强制显示，普通折叠隐藏", (() => {
  return m.drawerTopBarVisible({ collapsed: true }, { searchActive: false, selecting: false }) === false &&
    m.drawerTopBarVisible({ collapsed: true }, { searchActive: true, selecting: false }) === true &&
    m.drawerTopBarVisible({ collapsed: true }, { searchActive: false, selecting: true }) === true &&
    m.drawerTopBarVisible({ collapsed: false }, {}) === true;
})());

// DOM/CSS 断言：只影响薄壳，最深层搜索入口不消失，不用 :has/@starting-style
const styleBlock = css.slice(css.indexOf("html.pihub-shell .drawer.drawer-top-collapsed .drawer-top"), css.indexOf("/* ＋ 面板入口"));
check("CSS 限定 html.pihub-shell：1 档隐新建工作区，2 档隐新对话 + 搜索框，搜索行入口保留",
  css.includes("html.pihub-shell .drawer.drawer-header-level-1 #btn-drawer-new-workspace") &&
  css.includes("html.pihub-shell .drawer.drawer-header-level-2 #btn-drawer-new-chat") &&
  css.includes("html.pihub-shell .drawer.drawer-header-level-2 .drawer-head") &&
  !/html\.pihub-shell \.drawer\.drawer-header-level-\d[^{]*#btn-drawer-search/.test(styleBlock) &&
  !styleBlock.includes(":has(") && !styleBlock.includes("@starting-style"));
const src = fs.readFileSync(path.join(WEB, "shell-mobile.js"), "utf8");
check("shell-mobile 接线：三档类切换 / 搜索输入与多选条触发 / 不在按下或聚焦入口时移走按钮 / 无 click 监听",
  src.includes("drawer-header-level-1") && src.includes("drawer-header-level-2") &&
  src.includes('["input", "focus", "blur"]') && src.includes("refreshAfterInteraction") && !/\bnew MutationObserver\b/.test(src) &&
  !src.includes('"btn-drawer-search"') && !/addEventListener\(\s*["']click["']/.test(src));

// 模拟二档的 display:none：隐藏状态下 focus 不生效。触摸与键盘必须在聚焦前先显示输入框。
const { bindDrawerShortcuts, focusDrawerSearch } = await import(pathToFileURL(path.join(WEB, "drawer-shortcuts.js")).href);
const classes = new Set();
let clicked, focused, selected;
const button = { closest: () => button };
const nodes = {
  drawer: { classList: { remove: (name) => classes.delete(name) } },
  "drawer-quick-actions": { addEventListener(type, fn) { if (type === "click") clicked = fn; } },
  "btn-drawer-search": button,
  "session-search": {
    focus() { focused = !classes.has("drawer-header-level-2"); },
    select() { selected = focused; },
  },
};
document.getElementById = (id) => nodes[id] ?? null;
bindDrawerShortcuts({});
for (const [label, activate] of [["搜索行单击", () => clicked({ target: button })], ["键盘搜索", focusDrawerSearch]]) {
  classes.add("drawer-header-level-2");
  focused = selected = false;
  activate();
  check(label + "：从二档直接聚焦并选中", focused && selected);
}

console.log(failures ? `FAIL ${failures} 项` : "ALL PASS");
process.exit(failures ? 1 : 0);
