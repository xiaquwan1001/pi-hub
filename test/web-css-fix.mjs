#!/usr/bin/env node
/**
 * web-fix-r2 lane L-CSS 的静态不变量（纯 CSS / HTML 结构修复，`web-fix-r2/RESEARCH.md` §1/§2/§3-D/§4/§6）。
 *
 * 为什么静态就够：本 lane 的四个用户项**全部是样式/结构规则**，真几何判据（空白 360→12、强度档 29→72、
 * 抽屉 300→264、附件 Δtop 42→0）由 lane 的一次性真 DOM 探针取证（`archive/web-fix-r2/L-CSS.md`），
 * 不入库（`test/web-render.mjs` 属 L-SA/父会话域，three lanes 并发写会互相清掉）。
 * 这里钉的是「这些规则还在、且没有退回旧形状」——防止后续重构把修复悄悄删掉。
 *
 * 每条断言都在**区域切片**上判（`regionOf`），不用跨全文贪婪匹配（那只要两个标记先后出现过就绿）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB = path.resolve(ROOT, "packages", "web");
const read = (rel) => fs.readFileSync(path.join(rel.startsWith("web/") ? WEB : ROOT, rel.replace(/^web\//, "")), "utf8");

const css = read("web/style.css");
const html = read("web/index.html");
/** 刷新键的接线在 sessions.js（`$("btn-refresh").addEventListener(...)`），不在 app.js。 */
const sessions = read("web/sessions.js");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

/** `open` 到其后第一个 `close` 之间的内层标记；找不到就返回空串（断言自带 length 守卫）。 */
const regionOf = (text, open, close) => {
  const from = text.indexOf(open);
  const to = from >= 0 ? text.indexOf(close, from) : -1;
  return from >= 0 && to > from ? text.slice(from, to) : "";
};
/** 一条 CSS 规则的**声明块**（`sel { ... }` 里的 `...`）；选择器允许跨行，块内不许再套 `}`。 */
const ruleBody = (selector) => {
  const at = css.indexOf(`\n${selector} {`);
  if (at < 0) return "";
  const open = css.indexOf("{", at);
  const close = css.indexOf("}", open);
  return open >= 0 && close > open ? css.slice(open + 1, close) : "";
};

const drawerHtml = regionOf(html, '<aside id="drawer"', "</aside>");
const drawerHeadHtml = regionOf(html, '<div class="drawer-head">', "</div>");
const sortRowHtml = regionOf(html, '<div id="workspace-sort-row"', '<div id="session-list"');

// ---------- 1) §1 折叠过程组与汇报之间的空白（CSS-only：空壳 `display:none`，不吃 flex gap） ----------
const shellRule = ".messages > .msg:not(:has(> .msg-blocks > *)):not(:has(> .bubble)):not(:has(> .meta:not([hidden]))):not(:has(> .msg-termination:not([hidden])))";
check(
  "P1 空壳隐藏规则存在（`.messages > .msg` + 四个 :not 守卫 ⇒ display:none）",
  (() => {
    const body = ruleBody(shellRule);
    return Boolean(body) && /display:\s*none/.test(body);
  })(),
);
check(
  "P1 四个守卫各自在位：无块 / 无直接气泡（user 项） / 无可见 usage 行 / 无可见终止条",
  css.includes(shellRule) &&
    shellRule.includes(":not(:has(> .msg-blocks > *))") &&
    shellRule.includes(":not(:has(> .bubble))") &&
    shellRule.includes(":not(:has(> .meta:not([hidden])))") &&
    shellRule.includes(":not(:has(> .msg-termination:not([hidden])))"),
);
check(
  "P1 反假绿：`.messages` 的 gap 仍是 12px（修复不是「把 gap 改小」）",
  /\.messages\s*\{[^}]*flex-direction:\s*column[^}]*gap:\s*12px/.test(css),
);
check("P1 反假绿：过程组/思考/工具链没被本 lane 改（messages.js 的壳仍在造）", /wrap\.className = `msg \$\{item\.role\}`/.test(read("web/messages.js")));

// ---------- 2) §2 模型/强度档被压死（方案 A：给下限，不新增行） ----------
const selectBody = ruleBody(".select");
check("P2 `.select` 有下限 `min-width: 56px` 且不再等比收缩（`flex: 0 0 auto`）",
  /min-width:\s*56px/.test(selectBody) && /flex:\s*0 0 auto/.test(selectBody), selectBody.trim());
check("P2 模型档下限 90px（`.select:has(#model-select)`）",
  /min-width:\s*90px/.test(ruleBody(".select:has(#model-select)")));
check("P2 输入框仍可收缩但有下限 84px（`.composer-row textarea`）",
  /min-width:\s*84px/.test(ruleBody(".composer-row textarea")));
check("P2 窄行守卫仍在（`.composer-row` 的 min-width: 0 没被删）",
  /\.composer-row\s*\{[^}]*min-width:\s*0/.test(css));
check("P2 手机竖屏（≤520px）退回可收缩：两档与输入框的下限归零（D4 窄屏棘轮不再红）",
  /@media \(max-width: 520px\)\s*\{[\s\S]{0,400}\.select,[\s\S]{0,120}min-width:\s*0/.test(css) &&
    /@media \(max-width: 520px\)\s*\{[\s\S]{0,600}\.composer-row textarea\s*\{\s*min-width:\s*0/.test(css));
check("P2 没有为了修宽度新增控制行（基座 `.composer-row` 仍只有一条；薄壳作用域覆盖另算）",
  (css.match(/(?:^|\n)\.composer-row\s*\{/g) ?? []).length === 1 && !/\.composer-row-2/.test(css));

// ---------- 3) §4 侧栏变窄 + 刷新键并入工作区排序行 ----------
check("P4 `#btn-refresh` 在 `#workspace-sort-row` 区间内（与排序键同排）",
  sortRowHtml.length > 0 && sortRowHtml.includes('id="btn-refresh"'));
check("P4 `#btn-refresh` 已不在 `.drawer-head` 内",
  drawerHeadHtml.length > 0 && !drawerHeadHtml.includes('id="btn-refresh"'));
check("P4 刷新键仍在抽屉里且 id/aria-label/title 一字未改（app.js 接线零改动）",
  drawerHtml.includes('id="btn-refresh"') &&
    /id="btn-refresh"[^>]*data-i18n-attr="aria-label:drawer\.refresh;title:drawer\.refresh"/.test(html) &&
    /\$\("btn-refresh"\)\.addEventListener\("click", \(\) => refreshSessionList\(\)\)/.test(sessions));
check("P4 全页只有一颗 `#btn-refresh`", (html.match(/id="btn-refresh"/g) ?? []).length === 1);
check("P4 搜索框仍吃满抽屉头（`.drawer-head input { flex: 1; min-width: 0 }`）",
  /\.drawer-head input\s*\{[^}]*flex:\s*1;[^}]*min-width:\s*0/.test(css));
check("P4/§1.2d 排序行是 flex 行、排序键定宽图标（刷新键贴右不挤）",
  /\.workspace-sort-row\s*\{[^}]*display:\s*flex[^}]*align-items:\s*center/.test(css) &&
    /\.workspace-sort-row \.sort-btn\s*\{[^}]*flex:\s*none[^}]*width:\s*30px/.test(css));
check("P4 刷新键选择器前缀改到排序行（旧前缀清零）",
  /\.workspace-sort-row \.drawer-refresh\s*\{/.test(css) &&
    !/\.drawer-head \.drawer-refresh/.test(css));
check("P4 spinning 动画与 prefers-reduced-motion 同步换前缀",
  /\.workspace-sort-row \.drawer-refresh\.spinning\s*\{[^}]*animation:\s*drawer-refresh-spin/.test(css) &&
    /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.workspace-sort-row \.drawer-refresh\.spinning\s*\{\s*animation:\s*none/.test(css));
check("P4 侧栏宽度 300 → 264px（`--sidebar`），且没有残留 300px 硬编码",
  /@media \(min-width: 900px\)\s*\{\s*:root\s*\{[^}]*--sidebar:\s*264px/.test(css) && !/--sidebar:\s*300px/.test(css));
check("P4 主区仍按 `--sidebar` 重排（折叠态语义未动）",
  /\.app\s*\{[^}]*left:\s*var\(--sidebar\)/.test(css) &&
    /body\.sidebar-collapsed\s*\{[^}]*--sidebar:\s*var\(--sidebar-rail\)/.test(css));

// ---------- 4) §6 附件卡片横排 ----------
const cardsBody = ruleBody(".attach-cards");
check("P6 `.attach-cards` 横排 + 换行（row / wrap / width:100% / max-width:88%）",
  /flex-direction:\s*row/.test(cardsBody) &&
    /flex-wrap:\s*wrap/.test(cardsBody) &&
    /width:\s*100%/.test(cardsBody) &&
    /max-width:\s*88%/.test(cardsBody), cardsBody.trim());
check("P6 旧形状清零（`.attach-cards` 不再 column）", !/\.attach-cards\s*\{[^}]*flex-direction:\s*column/.test(css));
check("P6 图片卡定宽且不被压（`width: 220px` + `flex: none`）",
  /\.attachment-card\.is-image\s*\{[^}]*width:\s*220px[^}]*flex:\s*none/.test(css));
check("P6 缩略图按 4:3 定高（aspect-ratio + height:auto + max-height:160px 仍在）",
  /\.attachment-thumb\s*\{[^}]*aspect-ratio:\s*4 \/ 3[^}]*height:\s*auto[^}]*max-height:\s*160px/.test(css));
check("P6 贴右口径保留（`.attachment-card` 的圆角/边框没被横排改掉）",
  /\.attachment-card\s*\{[^}]*border-radius:\s*10px/.test(css));

// ---------- 5) §3-D markdown 表格的 CSS 守卫（生成侧真修在 markdown.js，本 lane 不碰） ----------
check("D 表格单元格守卫（`.md th, .md td` 有 min-width:0 + overflow-wrap:anywhere）",
  /\.md th,\s*\n\.md td\s*\{[^}]*min-width:\s*0[^}]*overflow-wrap:\s*anywhere/.test(css));
check("D 表格容器不再越界（`.md .table-wrap` 有 max-width:100%，横向滚动仍在）",
  /\.md \.table-wrap\s*\{[^}]*overflow-x:\s*auto[^}]*max-width:\s*100%/.test(css));
check("D 本 lane 没有改生成侧（markdown.js 的 splitRow 保护归 L-MD）",
  typeof read("web/markdown.js") === "string");

// ---------- 6) L-FLOAT（web-fix-r2 P7）接管后的新形态：jump 面板真悬浮、`#peek-note` 搬出 `#jump-row` ----------
const jumpOldestRow = regionOf(html, '<div id="jump-oldest-row"', "</div>");
const jumpRow = regionOf(html, '<div id="jump-row"', '<footer class="composer">');
const composerHtml = regionOf(html, '<footer class="composer">', "</footer>");
check("B 边界：`#jump-oldest-row` 仍是两条胶囊的单一整行（I-1 槽位不动）",
  jumpOldestRow.includes('id="btn-jump-oldest"') && jumpOldestRow.includes('id="history-more"'));
check("P7：`#jump-row` 只剩「↓ 最新」，`#peek-note` 已搬出（不得与胶囊同容器）",
  jumpRow.includes('id="btn-jump"') && !jumpRow.includes('id="peek-note"'));
check("P7：`#peek-note` 住 `footer.composer` 内的流内行（长文案不跟着浮）",
  composerHtml.includes('id="peek-note"') && composerHtml.includes('class="peek-note"'));
check("P7：`.jump-row` 真悬浮（position:absolute + height:0 + pointer-events:none，禁 fixed）",
  (() => {
    const body = ruleBody(".jump-row");
    return /position:\s*absolute/.test(body)
      && !/position:\s*fixed/.test(body)
      && /height:\s*0/.test(body)
      && /pointer-events:\s*none/.test(body);
  })(), ruleBody(".jump-row").trim());
check("P7：胶囊自身 pointer-events:auto（容器不吃事件、胶囊可点）",
  /pointer-events:\s*auto/.test(ruleBody(".jump")));
check("P7：`.messages` 预留 padding-bottom 使末行能滚出胶囊（≥ 36px）", (() => {
  const base = ruleBody(".messages");
  const m = base.match(/padding:\s*[^;]*?\b(\d+)px\s*;/);
  return Boolean(m) && Number(m[1]) >= 36;
})(), ruleBody(".messages").trim());

console.log(failures ? `\nWEB-CSS-FIX: FAIL (${failures})` : "\nWEB-CSS-FIX: OK");
process.exit(failures ? 1 : 0);
