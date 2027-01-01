#!/usr/bin/env node
/**
 * 移动端视觉 R1-D：薄壳交互过渡动画回归（纯 Node，无浏览器）。
 *
 * 覆盖：
 *   - style.css 末尾「移动端视觉 R1-D」动效段：关键选择器/140–220ms 节奏/合成属性关键帧/缓动；
 *   - 旧 WebView 兼容：动效段不含 :has() / @starting-style / anchor positioning；
 *   - prefers-reduced-motion 块存在并禁用 animation/transition；
 *   - dialogs.js 关闭抽屉：animationend + 220ms 超时双兜底，重复 close 不重启，动画中可立即重开；
 *     prefers-reduced-motion / 宽屏 / 非薄壳立即隐藏；shell-mobile 返回键把 closing 视为已关；
 *   - 含阴性对照：坏样本（缺 reduced-motion / 超时长 / 加 :has / 去掉超时兜底）必须判红。
 *
 * 用法：node test/web-motion.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = process.env.PI_HUB_WEB_REPO ? path.resolve(process.env.PI_HUB_WEB_REPO) : path.join(HERE, "..", "packages", "web");
const read = (name) => fs.readFileSync(path.join(WEB, name), "utf8");

const css = read("style.css");
const dialogsSrc = read("dialogs.js");
const shellMobileSrc = read("shell-mobile.js");
const viewportSrc = read("platform-viewport.js");
const MARKER = "/* ---------- 移动端视觉 R1-D";
const EASING = "cubic-bezier(0.2, 0.7, 0.2, 1)";

const motionProblems = (text) => {
  const errs = [];
  const at = text.indexOf(MARKER);
  if (at < 0) return ["缺少 R1-D 动效段标记"];
  const seg = text.slice(at);
  for (const sel of [
    "html.pihub-shell .drawer",
    "html.pihub-shell .scrim",
    "html.pihub-shell .drawer.drawer-closing",
    "html.pihub-shell .scrim.scrim-closing",
    "html.pihub-shell .composer-panel-items",
    "html.pihub-shell .menu",
    "html.pihub-shell .ctx-menu",
    "html.pihub-shell .welcome",
    "html.pihub-shell .selection-bar",
    "html.pihub-shell .queue-bar",
  ]) {
    if (!seg.includes(sel)) errs.push(`缺少选择器 ${sel}`);
  }
  const times = [...seg.matchAll(/(\d+)ms/g)].map((m) => Number(m[1]));
  if (!times.length) errs.push("动效段没有毫秒时长");
  const badTimes = times.filter((n) => n < 140 || n > 220);
  if (badTimes.length) errs.push(`时长超出 140–220ms：${badTimes.join(",")}`);
  if (![140, 160, 180, 200].every((n) => times.includes(n))) errs.push("关键节奏值（140/160/180/200ms）不全");
  if (!seg.includes(EASING)) errs.push("缺少统一缓动 cubic-bezier(0.2, 0.7, 0.2, 1)");
  if (/:has\s*\(/.test(seg)) errs.push("动效段使用 :has()（旧 WebView 不支持）");
  if (/@starting-style/.test(seg)) errs.push("动效段使用 @starting-style（旧 WebView 不支持）");
  if (/anchor-name|position-anchor|anchor\s*\(/.test(seg)) errs.push("动效段使用 anchor positioning（旧 WebView 不支持）");
  const kfRe = /@keyframes\s+([\w-]+)\s*\{([\s\S]*?)\n\}/g;
  const kfs = [...seg.matchAll(kfRe)];
  if (kfs.length < 6) errs.push("关键帧数量不足");
  for (const [, name, body] of kfs) {
    for (const m of body.matchAll(/([a-z-]+)\s*:/g)) {
      if (!["transform", "opacity"].includes(m[1])) errs.push(`关键帧 ${name} 使用了非合成属性 ${m[1]}`);
    }
  }
  const rmAt = seg.lastIndexOf("@media (prefers-reduced-motion: reduce)");
  if (rmAt < 0) errs.push("缺少 prefers-reduced-motion 块");
  else {
    const rm = seg.slice(rmAt);
    if (!/animation:\s*none\s*!important/.test(rm)) errs.push("减少动效未禁用 animation");
    if (!/transition:\s*none\s*!important/.test(rm)) errs.push("减少动效未禁用 transition");
    for (const sel of [".drawer", ".composer-panel-items", ".menu", ".welcome"]) {
      if (!rm.includes(sel)) errs.push(`减少动效未覆盖 ${sel}`);
    }
  }
  return errs;
};

const jsProblems = (dsrc, ssrc, vsrc) => {
  const errs = [];
  const m = dsrc.match(/DRAWER_CLOSE_FALLBACK_MS\s*=\s*(\d+)/);
  if (!m) errs.push("缺少 DRAWER_CLOSE_FALLBACK_MS");
  else if (Number(m[1]) < 140 || Number(m[1]) > 220) errs.push("关闭动画超时不在 140–220ms");
  for (const needle of [
    'classList?.contains("pihub-shell")',
    "prefersReducedMotion()",
    "drawer.addEventListener?.(\"animationend\", settle)",
    "setTimeout(settle, DRAWER_CLOSE_FALLBACK_MS)",
    'classList?.add?.("drawer-closing")',
    'classList?.add?.("scrim-closing")',
    "drawer.hidden = true",
    "scrim.hidden = true",
  ]) {
    if (!dsrc.includes(needle)) errs.push(`dialogs.js 缺少 ${needle}`);
  }
  const toggle = dsrc.slice(dsrc.indexOf("export function toggleSidebar"), dsrc.indexOf("export function openDrawer"));
  if (!toggle.includes('classList?.contains?.("drawer-closing")')) errs.push("toggleSidebar 未把 closing 当作可重开");
  const show = dsrc.slice(dsrc.indexOf("export function showDrawer"), dsrc.indexOf("export function applySidebarCollapsed"));
  if (!show.includes("cancelDrawerCloseMotion()")) errs.push("showDrawer 未取消关闭动画");
  if (/window\.matchMedia/.test(dsrc)) errs.push("dialogs.js 直接使用 window.matchMedia（应走 platform-viewport）");
  if (!vsrc.includes("export function prefersReducedMotion(") || !vsrc.includes('matchMedia("(prefers-reduced-motion: reduce)")')) {
    errs.push("platform-viewport.js 缺少 prefersReducedMotion 出口");
  }
  const back = ssrc.slice(ssrc.indexOf("export function handleShellBack"));
  if (!back.includes('!drawer.classList?.contains?.("drawer-closing")')) errs.push("handleShellBack 未忽略 closing 抽屉");
  return errs;
};

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

// ---------- 静态：CSS 动效层 ----------
const cssErrs = motionProblems(css);
check("R1-D 动效段：薄壳作用域、关键选择器、140–220ms、合成属性、reduced-motion、无 :has/@starting-style", cssErrs.length === 0, cssErrs.join("; "));

// 阴性对照：坏样本必须被同一判据抓出
const rmStart = css.lastIndexOf("@media (prefers-reduced-motion: reduce)");
const mutatedCss = [
  ["缺 prefers-reduced-motion", css.slice(0, rmStart)],
  ["时长超限", css.replace("shell-panel-in 180ms", "shell-panel-in 420ms")],
  ["新增 :has", css + "\nhtml.pihub-shell .foo:has(.bar) { opacity: 0; }\n"],
  ["关键帧动布局属性", css.replace("from { opacity: 0; transform: translateY(8px); }", "from { opacity: 0; height: 0; }")],
];
for (const [label, bad] of mutatedCss) {
  check(`阴性对照（CSS）：${label} 必须判红`, motionProblems(bad).length > 0);
}

// ---------- 静态：JS 关闭状态机 ----------
const jsErrs = jsProblems(dialogsSrc, shellMobileSrc, viewportSrc);
check("抽屉关闭 JS：animationend+超时双兜底、reduced-motion 立即隐藏、closing 可重开/返回键不卡层", jsErrs.length === 0, jsErrs.join("; "));
check(
  "阴性对照（JS）：去掉超时兜底必须判红",
  jsProblems(dialogsSrc.replace("setTimeout(settle, DRAWER_CLOSE_FALLBACK_MS)", "void 0"), shellMobileSrc, viewportSrc).length > 0,
);
check(
  "阴性对照（JS）：返回键忽略 closing 必须判红",
  jsProblems(dialogsSrc, shellMobileSrc.replace('&& !drawer.classList?.contains?.("drawer-closing") ', ""), viewportSrc).length > 0,
);

// ---------- 行为：假 DOM 驱动 dialogs.js#closeDrawer / showDrawer ----------
let wide = false;
let reduced = false;
const makeClassList = () => {
  const set = new Set();
  return {
    add: (c) => set.add(c),
    remove: (c) => set.delete(c),
    contains: (c) => set.has(c),
    toggle: (c, on) => (on === undefined ? (set.has(c) ? set.delete(c) : set.add(c)) : on ? set.add(c) : set.delete(c)),
  };
};
const makeEl = (extra = {}) => {
  const listeners = new Map();
  return {
    hidden: false,
    classList: makeClassList(),
    style: {},
    dataset: {},
    attrs: {},
    setAttribute(k, v) { this.attrs[k] = v; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    dispatch(type) { for (const fn of [...(listeners.get(type) ?? [])]) fn({ type }); },
    listenerCount(type) { return listeners.get(type)?.size ?? 0; },
    contains() { return false; },
    ...extra,
  };
};
const elements = {
  drawer: makeEl({ hidden: false }),
  scrim: makeEl({ hidden: false }),
  "btn-drawer": makeEl({ hidden: false }),
};
globalThis.window = {
  innerWidth: 390,
  innerHeight: 800,
  addEventListener() {},
  removeEventListener() {},
  matchMedia(query) {
    if (String(query).includes("prefers-reduced-motion")) return { matches: reduced, addEventListener() {} };
    if (String(query).includes("min-width: 900px")) return { get matches() { return wide; }, addEventListener() {} };
    return { matches: false, addEventListener() {} };
  },
};
globalThis.document = {
  documentElement: { classList: makeClassList() },
  getElementById: (id) => elements[id] ?? null,
  addEventListener() {},
  removeEventListener() {},
};
globalThis.document.documentElement.classList.add("pihub-shell");

let dialogs = null;
try {
  dialogs = await import(pathToFileURL(path.join(WEB, "dialogs.js")).href);
} catch (err) {
  check("加载 dialogs.js（假 DOM）", false, String(err?.stack || err));
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (dialogs) {
  // A. 正常薄壳窄屏：关闭保留 DOM 播放退出动画，animationend 立即收敛
  elements.drawer.hidden = false;
  elements.scrim.hidden = false;
  dialogs.closeDrawer();
  check(
    "关闭动画：先加 drawer-closing/scrim-closing 且 aria=false，尚未 hidden",
    elements["btn-drawer"].attrs["aria-expanded"] === "false" &&
      elements.drawer.classList.contains("drawer-closing") &&
      elements.scrim.classList.contains("scrim-closing") &&
      elements.drawer.hidden === false && elements.scrim.hidden === false &&
      elements.drawer.listenerCount("animationend") === 1,
  );
  // 重复 close 不重启计时/不叠加监听
  dialogs.closeDrawer();
  check("重复 close 幂等：不叠加 animationend 监听", elements.drawer.listenerCount("animationend") === 1);

  // 关闭动画进行中立刻重开（☰ / showDrawer）：取消关闭类与计时器
  dialogs.showDrawer();
  check(
    "关闭中立即重开：清 closing 类/监听，drawer 保持可见",
    !elements.drawer.classList.contains("drawer-closing") &&
      !elements.scrim.classList.contains("scrim-closing") &&
      elements.drawer.hidden === false && elements.scrim.hidden === false &&
      elements.drawer.listenerCount("animationend") === 0 &&
      elements["btn-drawer"].attrs["aria-expanded"] === "true",
  );
  await sleep(260);
  check("重开后旧关闭计时器不误隐藏", elements.drawer.hidden === false && elements.scrim.hidden === false);

  // animationend 快速路径
  dialogs.closeDrawer();
  elements.drawer.dispatch("animationend");
  check(
    "animationend 快速收敛：立即 hidden 并清类/监听",
    elements.drawer.hidden === true && elements.scrim.hidden === true &&
      !elements.drawer.classList.contains("drawer-closing") && elements.drawer.listenerCount("animationend") === 0,
  );

  // 无 animationend 时超时兜底收敛（不卡死）
  elements.drawer.hidden = false;
  elements.scrim.hidden = false;
  dialogs.closeDrawer();
  await sleep(dialogs.DRAWER_CLOSE_FALLBACK_MS + 60);
  check(
    "超时兜底收敛：无 animationend 也能 hidden 并清类",
    elements.drawer.hidden === true && elements.scrim.hidden === true &&
      !elements.drawer.classList.contains("drawer-closing") &&
      !elements.scrim.classList.contains("scrim-closing"),
  );

  // B. prefers-reduced-motion：立即隐藏，无动画状态残留
  reduced = true;
  elements.drawer.hidden = false;
  elements.scrim.hidden = false;
  dialogs.closeDrawer();
  check(
    "prefers-reduced-motion：关闭立即 hidden，不留 closing 类/监听",
    elements.drawer.hidden === true && elements.scrim.hidden === true &&
      !elements.drawer.classList.contains("drawer-closing") &&
      elements.drawer.listenerCount("animationend") === 0,
  );
  reduced = false;

  // C. 宽屏：不做薄壳抽屉退出动画
  wide = true;
  elements.drawer.hidden = false;
  elements.scrim.hidden = false;
  dialogs.closeDrawer();
  check("宽屏：不做抽屉关闭延迟，立即 hidden", elements.drawer.hidden === true && elements.scrim.hidden === true);
  wide = false;
}

if (failures) {
  console.error(`\n${failures} 项失败`);
  process.exit(1);
}
console.log("\nweb-motion: all PASS");
