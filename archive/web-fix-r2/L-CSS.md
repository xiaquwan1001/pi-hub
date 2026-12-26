# L-CSS — web-fix-r2 波 A（纯 CSS / HTML 结构四项 + 表格 CSS 守卫）

> 执行者：worker 子代理（lane `L-CSS`）。只改 `web/style.css` + `web/index.html`（drawer / sort-row / composer 控制行 /
> attach 卡片 / md 表格段），新建 `test/web-css-fix.mjs`。**没碰** `web/{messages,process-group,timeline,jump-row,markdown,
> actions,dialogs,composer,scroll-anchor}.js`、`test/{web-ui,web-render,web-model,markdown}.mjs`、`web/dist/**`、`src/**`、
> `protocol/**`、`pi-hub-android/**`。
> 真 DOM 读数全部来自**一次性探针** `/tmp/pi-css-probe/probe.mjs`（起真 server `PI_HUB_NO_AUTH=1` + `127.0.0.1:0`，
> web root = `pi-hub/web` 源目录，无头 Firefox 159 走 BiDi，用生产模块 `historyToItems → renderMessages` 落夹具后量
> `getBoundingClientRect()`）。探针/裁判脚本**不入库**（`/tmp/pi-css-probe/{probe,judge}.mjs`）。
> 视口：1400×900 / 1000×900 / 700×900（必测档）+ 521×900 / 520×900 / 420×800（边界与既有 D4 棘轮档）。

---

## 0 一页结论

| 用户报项 | 改法（文件:规则） | 改前 → 改后（真 DOM） | 判据 |
|---|---|---|---|
| ① 过程组与汇报之间大段空白 | `style.css` 新增 `.messages > .msg:not(:has(> .msg-blocks > *)):not(:has(> .bubble)):not(:has(> .meta:not([hidden]))){display:none}` | `gapGroupToBubble` **360 → 12px**（三档一致）；`maxAdjacentVisibleGap` 360 → 12 | ≤24px ✅ |
| ② 模型/强度档文字被遮挡 | `.select{flex:0 0 auto;min-width:56px}` + `.select:has(#model-select){min-width:90px}` + `.composer-row textarea{min-width:84px}`；`≤520px` 另给回退 | 1000 档：强度 **29 → 72**、模型 132→132、输入框 286→279；700 档：强度 **29 → 72**、输入框 290→247。两档 `rowScrollWidth == rowClientWidth`、发送键在视口内 | 强度 ≥56 / 模型 ≥90 ✅ |
| ③ 侧栏变窄 + ⟳ 并入排序行 | `index.html`：`#btn-refresh` 从 `.drawer-head` 搬进 `#workspace-sort-row`；`style.css`：`--sidebar: 300px → 264px`、`.workspace-sort-row{display:flex}` + `.sort-btn{flex:1 1 auto;min-width:0}`、选择器前缀 `.drawer-head .drawer-refresh` → `.workspace-sort-row .drawer-refresh`（含 `spinning` / `prefers-reduced-motion`） | 抽屉宽 **300 → 264**；搜索框 **241 → 243**；`sameLine` false → **true**；`inSortRow` false→**true**、`inDrawerHead` true→**false**；抽屉不横溢（263/263） | 搜索 ≥240 ✅ / 同排 ✅ / 264±1 ✅ |
| ④ 附件改横排 | `.attach-cards{flex-direction:row;flex-wrap:wrap;justify-content:flex-end;width:100%;max-width:88%}` + `.is-image{flex:none}` + `.attachment-thumb{aspect-ratio:4/3;height:auto}` | 两卡 `Δtop` **42 → 0**（1400/1000/700 三档）；容器宽 220 → 757；单图卡 220px < 消息宽；3 张在 700 档 `tops=[60,60,262]`（真换行） | Δtop ≤2 ✅ |
| ⑤ markdown 表格 CSS 守卫（第 3 项） | `.md th,.md td{min-width:0;overflow-wrap:anywhere}` + `.md .table-wrap{max-width:100%}` | `wrapMaxWidth` **none → 100%**；`tableRight ≤ bubbleRight`、`docOverflow=false`（1000/700/420 一致） | 守卫在位 ✅ |

`node test/web-css-fix.mjs` = **31 条全绿，exit 0**；`node test/check-syntax.mjs` = **exit 0（154/154 files ok）**。

---

## 1 空白（§1，只改 CSS，不动 `messages.js` / `process-group.js`）

真因复述（RESEARCH §1.2，本轮**原样复现**）：30 条中间 assistant 项的 `.msg` 壳在块被 `placeTurnProcess` 搬进
`.process-group` 后高度 0，但 `.messages{gap:12px}` 与子项尺寸无关 ⇒ 29 个 0 高空壳各吃一个 gap = 348 +
边距 ≈ **360px**。

修法：让「空壳」`display:none`（`display:none` 的 flex 子项**不产生 gap**）。三个 `:not()` 是「永不隐藏」守卫：

1. `:not(:has(> .msg-blocks > *))` —— 有任何正文/思考/工具块在容器里就保留；
2. `:not(:has(> .bubble))` —— user 项的 `.bubble` 直接挂在 `.msg` 下（注意：**属性 `hidden` 也算「有气泡」**，
   所以「只有附件、正文为空」的用户消息永远不会被隐藏 —— 保守方向）；
3. `:not(:has(> .meta:not([hidden])))` —— 有可见 usage 行的条目保留。

流式时块到位 ⇒ 规则自动失效，不需要 JS 钩子（`messages.js` 一字未改）。

| 视口 | children | 0 高空壳 | 可见子块 | 组数 | 组头文案 | 可见 usage | `gapGroupToBubble` | `maxAdjacentVisibleGap` |
|---|---|---|---|---|---|---|---|---|
| 1400×900 改前 | 32 | 29 | 3 | 1 | 过程 · 思考 + 30 个工具 | 1 | **360** | 360 |
| 1400×900 改后 | 32 | 29（`display:none`） | 3 | 1 | 同上 | 1 | **12** | 12 |
| 1000×900 改前→后 | 32 | 29 | 3 | 1 | 同上 | 1 | 360 → **12** | 360 → 12 |
| 700×900 改前→后 | 32 | 29 | 3 | 1 | 同上 | 1 | 360 → **12** | 360 → 12 |
| 420×800 改前→后 | 32 | 29 | 3 | 1 | 同上 | 1 | 360 → **12** | 360 → 12 |

反假绿（同帧断言）：`children` 仍 32（不是「把中间消息整条不渲染」）、`groupCount === 1`、组头文案仍含
「30 个工具」、可见 `.turn-usage` 仍 1 行、`.messages` 的 `gap` 仍是 12px（修复不是「把 gap 改小」）。

---

## 2 模型/强度档（§2 方案 A：给下限，不新增行）

改前（`flex:0 1 auto; min-width:0` + `max-width:132px`）没有下限，空间紧时按基准宽等比收缩 ⇒ 基准最小的强度档先死。

| 视口 | | 模型档 | 强度档 | 输入框 | 行 `scroll/client` | 发送键右沿 |
|---|---|---|---|---|---|---|
| 1400×900 | 改前 | 132 | **38** | 461 | 860/860 | 1280 |
| | 改后 | 132 | **72** | 427 | 860/860 | 1262 |
| 1000×900 | 改前 | 132 | **29** | 286 | 676/676 | 988 |
| | 改后 | 132 | **72** | 279 | 712/712（`--sidebar` 264 ⇒ 行更宽） | 988 |
| 700×900 | 改前 | 132 | **29** | 290 | 680/680 | 690 |
| | 改后 | 132 | **72** | 247 | 680/680 | 690 |
| 521×900 | 改后 | 90 | 72 | 127 | 501/501 | 511 |
| 520×900 | 改后 | 84 | 23 | 180 | 500/500 | 510 |
| 420×800 | 改前 | 80 | 13 | 95 | 400/400 | 410 |
| | 改后 | 80 | 13（回退生效） | 95 | 400/400 | 410 |

**偏差（需评审确认，见 §6）**：`≤520px` 追加一条回退（两档与输入框下限归零）。理由：不加回退时 420×800 实测
`rowScrollWidth=458 > clientWidth=400` 且 `#btn-send` 右沿 468 > 视口 420 —— 正是 `test/web-render.mjs` **D4** 棘轮
（`promptMinWidth 60` / 不许横溢 / 发送键在视口内）要判红的形状。方案 B（两排）会 +44px 高、压 G1，本批明确不做；
所以极窄档退回改前行为（**不回归**），下限留给桌面/平板窄窗（用户报项就出在 1000/900 这档）。

---

## 3 侧栏 + 刷新键（§4.2）

- `index.html`：`#btn-refresh`（`class="icon-btn drawer-refresh"`、`aria-label`/`title`/id 一字未改）从 `.drawer-head`
  搬到 `#workspace-sort-row` 内、排序键之后 ⇒ `web/sessions.js:506` 的
  `$("btn-refresh").addEventListener("click", () => refreshSessionList())` 与 `refreshSessionList` 的 spinning 类**零改动**。
- `style.css`：`.workspace-sort-row{display:flex;align-items:center;gap:6px}`、`.sort-btn{flex:1 1 auto;min-width:0}`
  （去掉 `width:100%`）、刷新键四条规则（基样式 / hover+focus-visible / `.spinning` / `:disabled`）与
  `prefers-reduced-motion` 里的 `.spinning{animation:none}` 前缀全部换成 `.workspace-sort-row`。
- `--sidebar: 300px → 264px`（`@media (min-width:900px)`）。

| 视口 | 抽屉宽 | 搜索框 | 刷新键 top / 排序键 top | 同排 | 在排序行 | 在抽屉头 | 抽屉 scroll/client |
|---|---|---|---|---|---|---|---|
| 1400 改前 | 300 | 241 | 18 / 126 | ✗ | ✗ | ✓ | 299/299 |
| 1400 改后 | **264** | **243** | 126 / 126 | **✓** | **✓** | ✗ | 263/263 |
| 1000 改后 | 264 | 243 | 126 / 126 | ✓ | ✓ | ✗ | 263/263 |
| 700 改后（抽屉浮层，`--sidebar:0`） | 360 | 301 | 126 / 126 | ✓ | ✓ | ✗ | 359/359 |

排序行高度仍是 43px（`sortRowH`），没有新增行 ⇒ G1/G2 的纵向口径不变。

---

## 4 附件横排（§6）

`.attach-cards` 由 `column` 改 `row + wrap + width:100%`（`width:100%` 是关键：否则容器被内容收缩到一张卡宽，永远不换行），
卡片 `flex:none` 防被压、缩略图 `aspect-ratio:4/3 + height:auto`（横排后同一行等高，图未加载也不塌成 0）。

| 夹具 | 视口 | 容器方向 | 卡宽×高 | tops | Δtop | 容器宽 | 消息宽 |
|---|---|---|---|---|---|---|---|
| 2 图 改前 | 1400 | column | 220×36 | [69,111] | **42** | 220 | 860 |
| 2 图 改后 | 1400 | **row/wrap** | 220×196 | [69,69] | **0** | 757 | 860 |
| 2 图 改后 | 1000 | row/wrap | 220×196 | [69,69] | **0** | 612 | 696 |
| 2 图 改后 | 700 | row/wrap | 220×196 | [60,60] | **0** | 595 | 676 |
| 2 图 改后 | 420 | row/wrap | 220×196 | [60,262] | 202（物理换行） | 348 | 396 |
| 1 图 改后 | 1400 | row/wrap | 220×196 | [69] | — | 757 | 860 |
| 3 图 改后 | 1400 | row/wrap | 220×196 | [69,69,69] | 0（757 ≥ 672 放得下） | 757 | 860 |
| 3 图 改后 | 700 | row/wrap | 220×196 | [60,60,**262**] | **真换行** | 595 | 676 |

单图 220px < 消息宽（860/696/676）⇒ 「单图不被撑满」；`hostOverflow=false` 全档；`insideBubble=true` 全档。
420 档两张 220 卡塞不进 396 消息 ⇒ 换行是正确物理行为（判据只在 ≥700 档判「同排」）。

---

## 5 表格 CSS 守卫（§3 方案 D，生成侧真修归 L-MD）

`.md th,.md td{min-width:0;overflow-wrap:anywhere}` + `.md .table-wrap{max-width:100%}`（`overflow-x:auto` 保留）。
真 DOM：`wrapMaxWidth` none → **100%**；`tableRight ≤ bubbleRight`、`docOverflow=false`（1000/700/420 均不变差）。
`web/markdown.js` 一字未改（`splitRow` 保护归 L-MD，本轮 `web/markdown.js` 的 M 状态不是本 lane 的改动）。

---

## 6 阴对实证（4 组，各自一份 `PI_HUB_WEB_ROOT` 临时副本，跑同一个探针 + 同一份判据）

| # | 注入（改回旧形状） | 红了几条 | 复原后关键读数 | 说明 |
|---|---|---|---|---|
| ① | 删掉空壳隐藏规则 | **1**（P1 空白 1000 档） | `gapGroupToBubble=360`、`maxAdjacentVisibleGap=360` | 回到改前 360px，其他判据全绿（无连带红） |
| ② | `.select` 退回 `flex:0 1 auto;min-width:0` + 删 90px 下限 + 输入框下限归 0 | **2**（P2 两档，各 1） | 1000：强度 **31**（模型 132、输入框 320）；700：强度 **29** | 与 RESEARCH 实测 27–32 一致 |
| ③ | `#btn-refresh` 搬回 `.drawer-head` | **4**（P4 两条 × 2 视口） | 搜索 **204**（<240）、`sameLine=false`、`inSortRow=false`、`inDrawerHead=true`；抽屉宽仍 264 | 两条判据各自独立（宽度判据仍绿 ⇒ 不是同一条在兜） |
| ④ | `.attach-cards` 整条退回 `column` | **2**（P6 同排 1400/700） | `Δtop=202`、`lefts=[1042,1042]`（重叠成一列） | 202 = 196 卡高 + 6 gap；RESEARCH 的 42 是缩略图高 0 时的读数，方向一致 |

裁判脚本（判据集合）在同一份 JSON 上：**改前 18 条红 / 改后 0 条红**。

---

## 7 验证

```
$ node test/web-css-fix.mjs        # exit 0，31 条 PASS
$ node test/check-syntax.mjs       # exit 0，154/154 files ok
```

`test/web-ui.mjs`（**只读运行，未改**）当前 4 红，其中：
- **2 条是本 lane 的**（选择器前缀改名）：`刷新保留搜索词与列表滚动，并有加载态`（`:209` 的
  `/\.drawer-head \.drawer-refresh\.spinning\s*\{/`）、`刷新按钮有样式（不是裸文本按钮）`（`:212` 的
  `/\.drawer-head \.drawer-refresh\s*\{/`）。替换文案：把这两处 `\.drawer-head ` 改成 `\.workspace-sort-row `。
  （`:210` 的 `prefers-reduced-motion` 正则**前缀无关**，仍绿。）
- **2 条不是本 lane 的**：`回滚在生成中拒绝` / `回滚到历史某一轮先确认` —— 落在 `web/dialogs.js` / `web/model-*.js`，
  属 L-REWIND 的在飞改动。

另有一处**selftest 风险**（只在 `web-ui.mjs --selftest` 跑）：`:2414-2419` 的变异控制用
`'                aria-label="刷新会话列表" title="刷新会话列表">⟳</button>'` 这一行把排序键塞回 `.drawer-head`；
刷新键搬走后该 needle 仍命中，但插进去的位置已不是抽屉头 ⇒「旧形状必红」会变成**假绿 FAIL**。
建议父会话整合时把该 control 的 needle 改成抽屉头那一行（`<input id="session-search" ...`）。

---

## 8 残留风险 / 待确认

1. **`≤520px` 回退是本 lane 相对「方案 A 原文」的唯一偏差**（§2 表）。若不接受，可改走方案 B（两排）——但那要
   同批释放 §7 的 80px 占位条，否则 G1 红。
2. `test/web-ui.mjs` 的 2 条前缀断言 + 1 条 selftest needle 必须由父会话（或 L-SA）同步改；`web-ui.mjs` 不在本 lane 文件域。
3. `web/dist/**` 未重建（三条 lane 并发写 dist 会互相打断）⇒ 父会话整合时必须重跑 `node scripts/build-web.mjs`
   并核 `--check`，否则 `web-render.mjs`（量 dist）看不到本批任何改动。
4. 空壳规则用 `:has()`（FF 121+/Chrome 105+/Safari 15.4+；本机 FF 159 实测生效）。**若某条 assistant 项在
   `.msg-blocks` 里留着一个 `hidden` 的空 `.bubble`**（不是当前 `historyToItems`/`patchBlock` 的形状），该壳仍会吃掉
   一个 12px gap——保守方向，不会误隐藏任何有内容的条目。
5. `display:none` 的 `.msg` 让这些节点矩形变 0：若有代码以 `.msg` 的 rect 当阅读锚（L-SA 的 `scroll-anchor.js`），
   理论上可能选中一个 0 高节点。本批未观测到（探针 `window.__errs` 为空），但 L-SA 落地后值得复跑一次场景 H。
6. 本 lane 执行期间 `web/style.css` 与 `web/index.html` 曾被外部 `git checkout` 回退过一次（L-SA 的并发提醒）。
   本 lane 当时尚未落笔，无改动丢失；最终提交前已用 `git status --porcelain` 逐行核对（见 §9）。
7. `:has()` 选择器只在支持它的浏览器上生效；旧浏览器上症状回到 360px（不会更坏），没有 JS 兜底（本批要求 CSS-only）。

---

## 9 改动清单

```
 M web/style.css      +80 / −19（含注释）
 M web/index.html     +7  / −4
?? test/web-css-fix.mjs  （新增，148 行，31 条断言）
```

`git status --porcelain`（整仓，逐行核过）：本 lane 只引入了上面三行；其余
`src/cli/*`、`src/server.mjs`、`web/{messages,process-group,timeline,actions,composer,dialogs,markdown}.js`、
`web/{rewind-pending,scroll-anchor}.js`、`test/{web-render,web-ui,markdown,update-cli}.mjs`、`test/sessions-live-pid.mjs`
均属其它 lane 在飞改动，未触碰。

未 commit、未 push、未续轮、未跑 `scripts/build-web.mjs`。
