# R8 W1 网页缺陷修复报告（F1–F4）

> 仓库：`pi-hub/`（单 writer：本 lane）。证据目录：`/tmp/pi-hub-web-r8/`（截图 `01…10`、`serve.log`、`gate-*.log`、`badsamples.log`）。
> 取证夹具：`.pi/plans/web-r8/make-fixtures.mjs`（**隔离**会话库 `/tmp/pi-hub-web-r8/sessions`，不碰 `~/.pi/agent/sessions`）+ `.pi/plans/web-r8/probe.py`（geckodriver 无头 Firefox，不在用户 `:0` 建窗）。

## 0. 数字结论（每条都能指回一次测量）

| # | 结论 | 证据（命令/截图） |
|---|---|---|
| F1 | rail ⋯ 的菜单**贴住 rail**：`menu.left=56 = railWidth`、`menu.top=130 = btn.top`、`placement="right"`（修复前是 `absolute; top:48px; right:8px` ⇒ 右上角） | `probe.py` `RAIL-MENU`，`05-rail-menu.png` |
| F1 | 四条销毁路径实测都关：Escape / 外部 pointerdown / scroll / window blur → `{escape:true, outside:true, scroll:true, blur:true}` | `probe.py` `MENU-CLOSE` |
| F2 | 收起按钮 `‹`（`aria-label="收起侧栏"`）与折叠态 `›`（`展开侧栏`）成对；新建会话面板 `caret="▾"+aria-expanded=true` ↔ `caret="▸"+aria-expanded=false` | `probe.py` `NEW-SESSION`，`06/07-*.png`，`index.html:118,125` |
| F3 | 折叠一组后抽屉内容高度 **609 → 324 px（Δ285，等于该组 5 行的 285 px）**，折叠行高 0；`aria-expanded=false` 且「5 个会话」可见；刷新后仍是 `false`（localStorage 按 cwd） | `probe.py` `LIST-HEIGHT` / `GROUPS-AFTER-RELOAD`，`01/02/03-*.png` |
| F4 | 拿不到 model 的会话（无 `model_change`，`/state` model=null）：模型选择器 `selectedText="默认"`（修复前是「模型…」）；有 model 的会话仍选中真模型 `custom.ustc-pool/ustc-dsf` | `probe.py` `MODEL` / `MODEL-KNOWN`，`08-model-placeholder.png` / `10-model-from-state.png` |
| 回归 | 56px 图标栏 `railWidth=56, appLeft=56`；右键 `.ctx-menu` 3 项（复制/分叉/用量详情）；用量脚注**单行**（`getClientRects().length=1`，`barHeight=17px`） | `probe.py` `RAIL` / `CTX-MENU` / `USAGE`，`04/09-*.png` |
| gate | `--lane webui` = 0；`--all` = 0；套件根 `--lane all` = 0（BOUNDS hub/android 双 PASS） | `/tmp/pi-hub-web-r8/gate-{webui,all,suite}.log` |

## 1. 改了什么（file:line）

**F1 统一锚定定位器**
- `web/model.js:210` `menuPlacement(anchorRect, menuSize, viewport, gap)`：纯函数定落点 —— 左窄栏（右缘对齐会溢出窗口左边）⇒ 从按钮**右侧**长出；否则下方；下方放不下 ⇒ **上翻**；再不行夹在视口内。返回 `placement: right|below|above|clamped`。
- `web/app.js:653-712` `anchoredMenu` + `openMenuAt(menu, anchor)` / `closeAnchoredMenu()` / `toggleMenuAt(anchor)` / `bindAnchoredMenu()`；位置先量尺寸再摆位（先 `left:-9999px` 防闪）。
- `web/app.js:1716,1867` rail ⋯ 与顶栏 ⋯ 两个入口都调 `toggleMenuAt(...)`（不再各自 `#menu.hidden = !hidden`）；`app.js:1477` 折叠/展开侧栏时关掉菜单（锚点按钮自己被 `hidden`）。
- `web/style.css:279-291` `.menu` 由 `absolute + top:48px + right:8px` 改 `position:fixed`，`z-index:30→45`（必须盖过抽屉 40 / scrim 35）。
- 销毁：外部 pointerdown（捕获，锚点自身点击除外）/ window blur / 任何滚动（捕获阶段）/ Escape。

**F2 提示与图标对称**
- `web/index.html:118` `#btn-drawer-close`：`✕` → `‹`，`aria-label/title="收起侧栏"`。
- `web/index.html:125` `#btn-new-session-toggle`：`＋` → `<span class="caret">`，加 `aria-controls="new-session"`；`web/style.css:1176-1190` `.caret::before` = `▸`，`[aria-expanded="true"]` ⇒ `▾`（单一开关就是 `aria-expanded`，与 `setNewSessionOpen()` 写的那一个值同源）。
- 窄屏抽屉共用同一份 DOM（无第二副本）。

**F3 工作区分组可折叠**
- `web/app.js:176-269` `renderDrawer()`：组头改为 `button.group-toggle`（`aria-expanded` + `aria-controls` + `data-cwd`，CSS chevron `▸` ↻ `rotate(90deg)`），会话行包进 `.session-group`（折叠即 `hidden`）；折叠态显示「N 个会话」。
- 状态：`web/model.js:230,241` `parseCollapsedGroups()` / `toggleCollapsedGroup()`（纯函数，坏 JSON 当没折叠）；`web/app.js:46` `STORE_KEYS.collapsedGroups = "pihub.collapsedGroups"`，`boot()` 里回放；点击时 `store(...)` 落盘。
- 「未分类」组走同一路径（key = `(未知工作区)`），实测可折叠。

**F4 模型占位**
- `web/model.js:256` `pickSessionModel(sessionModel, items)`：会话快照 →（没有就）历史里最后一条带 model 的 assistant 消息 → `null`。
- `web/app.js:1161` `setModelPlaceholder(select, "默认")`；`applySession()` 里先 `pickSessionModel` 再改占位；`openSession()` 一开始就改成「默认」（不等 `/state`）；`/history` 回来后按历史再补一次。
- 首帧（还没开任何会话）仍是「模型…」——这时确实没有「这条会话」可言，行为不变。

## 2. 坏样本自证（每条都会红）

脚本：`bash .pi/plans/web-r8/badsamples.sh`（cp 备份 + `trap` 无条件还原；原样输出见 `/tmp/pi-hub-web-r8/badsamples.log`）：

```
== baseline（未改之前必须全绿）
--- web-ui      WEB-UI: OK
--- web-model   WEB-MODEL: OK

== 坏样本 F1：去掉「左窄栏从按钮右侧长出」分支（menuPlacement 退回一律右对齐+下方）
FAIL rail ⋯ 的菜单在按钮右侧（不是右上角） — {"left":4,"top":146,"placement":"below"}
FAIL rail ⋯ 的菜单竖向贴住按钮 — 146
WEB-MODEL: FAIL (2)

== 坏样本 F2：收起按钮换回「✕」
FAIL 抽屉收起按钮用 ‹
FAIL 不再用 ✕ 图标
WEB-UI: FAIL (2)

== 坏样本 F3：分组折叠不再写 localStorage（刷新就丢）
FAIL 状态按 cwd 存 localStorage
WEB-UI: FAIL (1)

== 坏样本 F4：去掉「默认」占位（拿不到 model 就停在「模型…」）
FAIL 没有模型时占位显示「默认」
FAIL opening 会话立刻改占位（不等 /state）
WEB-UI: FAIL (2)

== 还原后复验
--- web-ui      WEB-UI: OK
--- web-model   WEB-MODEL: OK
```

新增断言：`test/web-model.mjs`（`menuPlacement` 4 例 / 分组折叠 7 例 / `pickSessionModel` 5 例）、`test/web-ui.mjs`（F1 10 条、F2 7 条、F3 9 条、F4 5 条）。

## 3. 截图清单（`/tmp/pi-hub-web-r8/`，1440×900 无头 Firefox）

| 文件 | 证明 |
|---|---|
| `01-groups-expanded.png` | 折叠前：3 个组（alpha 5 / beta 3 / 未分类 1）全展开 |
| `02-group-collapsed.png` | 折叠后：alpha 组 chevron ▸ + 「5 个会话」，列表短 285px |
| `03-group-collapsed-reload.png` | 刷新后仍折叠（localStorage 按 cwd） |
| `04-rail-56.png` | 回归：56px 图标栏，主区 `left:56` |
| `05-rail-menu.png` | F1：rail ⋯ 的菜单在 rail 右侧（x=56, y=130），不是右上角 |
| `06-new-session-open.png` | F2：`▾ 新建会话` + 表单展开 |
| `07-new-session-collapsed.png` | F2：`▸ 新建会话` + 表单收起 |
| `08-model-placeholder.png` | F4：无 model 的会话 ⇒ 模型选择器「默认」 |
| `10-model-from-state.png` | F4 反向：有 model 的会话 ⇒ `ustc-dsf (deepseek-flash)` |
| `09-ctx-menu.png` | 回归：右键 `.ctx-menu`（复制/分叉/用量详情）+ 单行用量脚注 |

## 4. gate 原样输出（尾部）

```
$ bash .pi/plans/hub-gaps/gate.sh --lane webui
[gate] fails=0 skips=0
[gate] RESULT: PASS          # exit=0
$ bash .pi/plans/hub-gaps/gate.sh --all
[gate] fails=0 skips=0
[gate] RESULT: PASS          # exit=0
$ cd ~/pi-hub-suite && bash .pi/plans/mobile-r3/gate.sh --lane all
[gate] PASS BOUNDS hub
[gate] PASS BOUNDS android
[gate] RESULT: PASS          # exit=0
```

配套改动：套件根 `.pi/plans/mobile-r3/gate.sh:160` 的 hub bounds 白名单加入 `web-r8`（否则新报告目录算越界）。

## 5. 诚实边界 / 未解项

1. **「抽屉 ⋮」不存在**：本批没有给会话行加 ⋮ 入口（那等于新增一整套会话级菜单，超出「修四条现象」）。统一定位器已就位，将来任何锚定菜单加一行 `toggleMenuAt(anchor)` 即可；当前只有 rail ⋯ / 顶栏 ⋯ 两个锚点，两者都实测贴按钮。
2. **`starting` 时间窗没有真截到帧**：新建会话会 spawn 真 `pi` 子进程，本 lane 不制造该副作用。F4 用**同一分支**的确定性样本取证——「非 live 且会话文件没有 `model_change`」⇒ `/state` 的 `model=null`、历史也没有 model，正是 `starting` 那几秒的状态；修好后显示「默认」，`10-model-from-state.png` 证明有 model 时仍会选上真模型。
3. 窄屏（<500 CSS px）本次没有真渲染截图：本机 Firefox 有 500px 视口下限（R7 已记录），但 F2/F3 的抽屉 DOM/CSS 与宽屏是同一份（`test/web-ui.mjs` 断言 toggle 只有一处），窄屏没有第二套实现可回归。
4. 夹具会话库是 `/tmp` 隔离目录，服务已停（端口 6788 已释放）；未 `git add` / `git commit`。
