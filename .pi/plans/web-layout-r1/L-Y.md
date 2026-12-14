# L-Y：web 会话页「固定框瘦身 / 重排」执行报告（web-layout-r1）

> 任务书 = `.pi/plans/web-layout-r1/PLAN.md` §2 A/B/D/E + §3 D1–D5，文件域
> `web/{index.html,style.css,jump-row.js}` + `test/{web-ui,web-render}.mjs`。
> 只改容器/位置/样式与样式所依赖的判据：**不减功能、不改语义**（判据函数
> `jumpOldestVisibility`、`historyHasMore`、`peekState` 一字未动）。

## 0. 结论（verdict）

**PASS**。四个合并（A/B/D/E）全部落地；真 DOM 棘轮 G1/G2 全部达标并钉住；
D1–D5 全绿；四条阴性控制实测必红（含字节级复原，见 §5）；门全绿（§6）。
无需拍板的缺口（`96px` **可达**，改后 80px），遗留项见 §7。

## 1. 改前 / 改后真 DOM 读数表

口径（`test/web-render.mjs` 的场景 G，无头 Firefox / WebDriver BiDi 真页面）：

- `ratio` = `#messages.clientHeight / window.innerHeight`；
- `固定条合计` = **除 `.topbar` 外**的常驻占位条高度之和（只数最外层：并进顶栏的不另算，
  已并进某条的子元素不重复计）；
- 读数时把「有会话 / 还有更早 / 不在底部 / 只读」四个条件一次性摆出来（动作条、更早条、
  底部条、只读提示**都在场**），这样量的是最坏情况，不是「刚好都藏起来了」的空场。

| 视口 | 指标 | 改前（`git stash` 掉本批 web 改动 + 重建 dist 后实测） | 改后 | 判据 |
|---|---|---|---|---|
| 1280×800 | `#messages` 高 / `ratio` | **466px / 0.583** | **612px / 0.765** | G1：改前 <0.62（不达标）→ 改后 ≥0.75 棘轮 |
| 1280×800 | 固定条明细 | `session-actions:41 + history-more:38 + jump-oldest-row:40 + jump-row:34 + peek-note:16.8 = **169.8px**` | `jump-oldest-row:40 + jump-row:40 = **80px**` | G2：≤96px |
| 1280×800 | 常驻占位条**条数** | **5**（A 一条 / 更早一条 / ↑最早一条 / ↓最新一条 / 只读提示一条） | **2**（B 一条 / D 一条；A 收进顶栏、只读提示进 D 条） | — |
| 1280×800 | `.topbar` 高 | 49px | **49px（未变）** | D1b：A 并进去不许撑成两行 |
| 420×800 | `#messages` 高 / `ratio` | **467px / 0.584** | **613px / 0.766** | G4 |
| 420×800 | 固定条合计 | 169.8px | **80px** | G4 |
| 420×800 | `.topbar` 高 | 48px | 48px | G4 |

补充读数（改后，420×800）：`scrollWidth=420 / clientWidth=420`（无横溢）、
发送键右沿 410 ≤ 视口 420、输入框宽 95px、`.composer-row` 无控件越界。

输入区行数（PLAN §0 第 9 项）：改前 **3 行**（只读提示 / textarea / 控件行）→ 改后 **1 行**
（textarea + 模型 + 强度 + 🖼 + 📎 + ⇥ 插队 + 发送）。这部分高度记在 `composer` 内、不计入
「固定条合计」，它体现在 `#messages` 的 146px 增量里（612 − 466）。

## 2. 落地的合并（PLAN §2）

| 项 | 做法 | 文件 |
|---|---|---|
| **A** | `#session-actions` 从独立整条搬进 `.topbar`（标题块与连接点之间），三颗按钮改成图标（`◱` / `◔` + 子代理徽标），文案进 `title` + `aria-label`；CSS 去边框/去底色/去横滚，`.topbar` 高度不变。**三颗 id 与点击接线零改动**（`actions.js` / `timeline.js` / `panels.js` 未碰）。 | `index.html`、`style.css` |
| **B** | `#history-more` 搬进 `#jump-oldest-row`：左「↑ 最早」、右「加载更早（N/M）」（`.history-more { margin: 6px 0 6px auto }`）。两件各自按自己的判据 hidden；**行容器不再有 hidden 开关** —— 两件都 hidden 时行高自然是 0。 | `index.html`、`style.css` |
| **D** | `#peek-note` 从 `footer.composer` 内搬进 `#jump-row`：左文案（`flex:1` + 省略号截断）、右「↓ 最新」胶囊。`#peek-note` 的显隐仍由 `sessions.js#applyPeek` 写（未碰）。 | `index.html`、`style.css` |
| **E** | `textarea#prompt` 搬进 `.composer-row`，与模型/强度/图片/文档/插队/发送**同一行**；两个 `<select>` 收紧为紧凑下拉（`max-width:132px`，窄屏 84px，`text-overflow:ellipsis`）；`.composer-row` 加 `min-width:0`（窄屏不横溢的守卫）。 | `index.html`、`style.css` |
| 显隐去双开关 | `jump-row.js#refreshJumpRow` 删掉「行容器也 hidden」的两段（B/D 行现在由子元素决定高度）。理由写在模块头注：否则 `#peek-note`（在 `sessions.js` 里写）一显示就会被行容器盖掉，而滚帧之外没有刷新时机。 | `jump-row.js` |

`#attachments` / `#ui-requests` / `#slash` 未改（条件显示）；`#ui-requests` **不需要**改成正文内联卡片
—— 余量判据（§3 G5b）实测：正文再被条件条吃掉 96px 仍剩 0.645 ≥ PLAN G1 的 0.62。

## 3. 五个判据（真 DOM，均 PASS）

| 判据 | 断言 | 实测 |
|---|---|---|
| **D1 基线棘轮** | `ratio ≥ 0.75`（宽屏）/ `≥0.75`（窄屏）；`固定条合计 ≤ 96px`；`topbar ≤ 49px` | 0.765 / 0.766；80px；49px（窄屏 48px） |
| **D2 同排** | B 条「↑ 最早」与「加载更早」`top` 差 ≤2px **且**两者都在 `#messages` 之上（`bottom ≤ messagesTop`）；D 条「↓ 最新」与 peek 文案中线差 ≤4px | B：**top 差 0px**，下沿 83/83 ≤ 正文顶 89；D：**中线差 0px** |
| **D3 零重叠** | A/B/D 任一元素矩形与 `#messages` 矩形不相交；**且**都不是 `position:fixed/absolute`（浮动定位是「下一帧就压住正文」的同一病根，也是阴对 c 要咬住的东西） | 相交 `[]`、浮动定位 `[]` |
| **D4 窄屏 420×800** | 重跑 D1/D2/D3 + `scrollWidth ≤ clientWidth+1` + 发送键在视口内 + 输入框 ≥60px + 行内无控件越界 | 全绿（上表窄屏读数） |
| **D5 功能不减** | `#act-compact` / `#act-usage` / `#agent-slot` / `#btn-load-history` / `#btn-jump-oldest` / `#btn-jump` / `#peek-note` 宽屏与窄屏都「可见（有 rect）+ 未 disabled」 | 缺失/不可点 `[]` / `[]` |

另外两条配套断言：
- **D1b**：`.topbar` 高 ≤49px（窄屏 48px）——A 的合并没有把顶栏撑成两行；
- **G5b（PLAN §2 余量口径）**：`(正文高 − 96px 条件条) / 视口高 ≥ 0.62` ⇒ 0.645 ✓。

GL1 的实现口径：`test/web-render.mjs` 新增场景 G（`SCENARIO_G_MEASURE`）与 `layoutChecks(obs)`，
`render()` 支持 `{ viewport: {width,height} }` 步骤（`browsingContext.setViewport`），同一页在
1280×800 与 420×800 各跑一次同一份量式 —— 同一页面、同一套判据，窄屏不是另写一份。

## 4. 门（亲自跑，读数）

| 命令 | 结果 |
|---|---|
| `node test/web-ui.mjs` | `WEB-UI: OK`（rc=0） |
| `node test/web-ui.mjs --selftest` | `WEB-UI: OK`（rc=0，全部「旧形状必红」PASS） |
| `node test/web-render.mjs` | `[web-render] PASS`（rc=0，42 条，其中场景 G 12 条） |
| `node test/web-render.mjs --selftest` | `[web-render] PASS`（rc=0，含新增阴对 ⑬–⑯） |
| `node test/web-modules.mjs` | `WEB-MODULES: OK` |
| `node web/scripts/build.mjs` + `--check` | `web-build --check: OK (web/dist)` |
| `bash scripts/gate.sh --fast` | `PASS（mode=fast FAIL=0 SKIP=0）` |
| `node scripts/check-ui-intents.mjs --root ..` | `[intent] PASS root=… 表行=6 FAIL=0 SKIP=0` |

**意图门**：`I-1` 仍是 `top × 整条（占位）`、`I-2` 仍是 `bottom × 整条`，`FROZEN_SLOTS`
（`I-1: top×full`、`I-2: bottom×full`）**不需要改**；`INTENT.md` 的 web 列写的是
`index.html#jump-oldest-row`（在 `#messages` 之前）与 `#jump-row` 内右端 —— 合并后仍然逐字成立，
所以 INTENT.md 与 `docs/UI-INTENTS.md` 都**未改**（改了反而与代码脱节）。`intent:I-1` / `intent:I-2`
标记仍在各自宿主元素的内部首行（web-ui 的两条断言照旧绿）。

## 5. 阴性控制（`--selftest`，四条都要实测必红）

| # | 注入（`doctoredWebRoot*` 拷贝 dist 后只改一处） | 结果 | 红在哪 |
|---|---|---|---|
| a | `#session-actions` 整块从 `.topbar` 搬回 `</header>` 之后（独立一行） | **红** | G2（169.8→…超 96）、G1、G5b、D4 |
| b | `↑ 最早` 搬回独立一行（`#messages` 之前单独一条） | **红** | D2a（top 差变大）+ G1/G5b/D4 |
| c | `.jump-row` 加 `position: fixed; left/right: 0; bottom: 0` | **红** | D3（浮动定位）+ D2a + D4 |
| d | `.composer-row` 的 `min-width: 0` 改成 `1200px` | **红** | D4「窄屏无横向溢出」 |

每条都另有「注入后页面仍能跑（不是驱动坏了才判红）」断言，且 `doctoredWebRoot*` 在替换未命中时报错
（不许假绿）。**过程中真抓到过一次假绿**：阴对 d 第一版把 `min-width:1200px` 写在 `.composer-row`
规则块**首**，被块尾的既有 `min-width: 0` 盖掉 ⇒ 注入「生效」但页面没变、判据照绿；改成直接替换
那条 `min-width: 0` 后必红（注释里留了这条教训）。

## 6. web-ui 静态断言的同步（口径变化，不是放宽）

改动只涉及「形状描述」，判据语义一律保留：

- `#jump-row 是流内容器，只装 ↓ 最新` → 现在如实描述 D 条两件（含 `#peek-note`）；
- `I-1 宿主整条在 #messages 之前` → 追加 `#btn-load-history` 同条在场；
- 新增「B/D 两条都没有 hidden 开关」（`app` 里不许再出现 `$("jump-row").hidden`）；
- `refreshJumpRow … 两个容器各按自己的按钮显隐` → 改成「只写两颗按钮的 hidden，行容器不折叠自己」；
- `#peek-note 紧贴 textarea#prompt 上方` → 改成「在 `#jump-row` 内、与 `↓ 最新` 同一行」+
  「不在 `footer.composer` 内」；
- `wjChecks` 的 `--selftest` 旧形状注入同步到新文本（4 条，全部实测必红）。

## 7. 没做到 / 待拍板 / 遗留风险

- **G1/G2 都达到了**，`96px` 在当前版式下**可达**（实测 80px），没有需要拍板的降级。
- 顶栏高度 49px 未变，A 的合并是「白赚」的一行；但顶栏已经比较挤：窄屏 420px 时
  标题 + 2 颗动作图标 + 子代理徽标 + 连接点 + ＋ + ⋯ 都在一行（D1b/无横溢实测绿），
  若后续还要往顶栏加东西，应先复核 D1b。
- `#attachments` / `#ui-requests` 仍是输入区内的条件条（PLAN 允许），只在 G5b 里按「96px 余量」口径
  兜住，没有做成正文内联卡片 —— 真出现超高内容（多行 UI 请求卡）时仍会压缩正文，属未纳入棘轮的已知边界。
- 场景 G 的棘轮值钉在 0.75 / 96 / 49 / 60 / 96（注释里写明改前基线 0.583 / 169.8 / 49），
  是 Firefox 无头在 1280×800 / 420×800 下的实测；换字体族/换浏览器引擎时 `ratio` 可能有 ±1–2% 抖动，
  0.75 已留 1.5% 余量。
- 视觉抽查：`/tmp/r1-wide2.png`（1280×800）、`/tmp/r1-narrow.png`（420×800）—— 顶栏图标行、
  B 条（左 ↑最早 / 右 加载更早）、D 条（左 只读提示 / 右 ↓最新）、输入单行都按预期落位。
