# WG：web 全局设置搬进侧边栏（活跃数/上限 + 检查更新）

日期：2026-12-13 · lane WG（改动 + 静态不变量 + 阴性控制）
用户原话：**「顶栏的活跃会话数/会话上限应该是全局的，现在放的位置不对，同理右上角三个点展开里面的
『检查更新』也是全局的，应该放到侧边栏的独立全局设置里面。」**

产物（本 lane 只碰这 5 个文件）：
- `pi-hub/web/index.html`、`pi-hub/web/style.css`、`pi-hub/web/app.js`（改动由同工单上一棒写入树里，本棒只核实）
- `pi-hub/test/web-ui.mjs`（本棒补的静态不变量 + 阴性控制）
- 本报告

## 0. 一句话结论

三件全局件（`#live-slot` 活跃数/上限、`#btn-update` 检查更新、`#btn-settings` 设置）现在**只住在抽屉的
`#global-settings`**，会话操作条与 ⋯ 菜单里一件不剩；折叠态（56px 图标栏）另有 `#btn-rail-settings`（⚙）
与展开态走同一个 `panels.openSettings()`。**换的是位置不是能力**：三个 id 原样保留 ⇒ `web/panels.js` 零改动，
数据源（`/v1/settings`、`/v1/update`）与点击行为（活跃清单弹层 / 改上限 / 检查更新 / 开设置弹层）逐条核对仍在线。

## 1. 入口位置前后对照

| 入口 | 之前（旧位置） | 现在（新位置） | 证据（`web/index.html`） |
|---|---|---|---|
| `#live-slot`（活跃 N/M，点开看清单、清单底部改上限） | `#session-actions`（顶栏会话直达条最右，`margin-left:auto` + `position:sticky` 贴右端） | 抽屉 `#global-settings > .global-settings-row` | 全文 `id="live-slot"` 计数 = 1（:208）；`#session-actions` 切片内 0 命中 |
| `#btn-update`（检查更新） | `#menu`（顶栏右上 ⋯ 第 4 项） | 同上 `.global-settings-row` | 全文计数 = 1（:209）；`#menu` 切片内 0 命中，`#menu` 按钮 7 → 5 |
| `#btn-settings`（设置） | `#menu`（第 5 项） | 同上 `.global-settings-row` | 全文计数 = 1（:210） |
| `#btn-rail-settings`（⚙ 折叠态入口） | **不存在**（⋮ 菜单瘦身后折叠态没有设置入口） | `.rail`（56px 图标栏，＋/⋯/⚙ 三颗） | :188；`web/app.js:269` 绑 `panels.openSettings()` |
| 展开/折叠互斥 | — | 折叠态 `display:none` 掉 `.global-settings`，入口只剩 rail ⚙ ⇒ 两态各一个入口、不同时出现 | `web/style.css` `body.sidebar-collapsed .global-settings {…display:none}` / `body.sidebar-collapsed .rail {display:flex}`（均在 `@media (min-width:900px)`） |

`web/style.css`：`.live-slot` 去掉了搬走后才需要的 `margin-left:auto` / `position:sticky` / 右端遮罩底色
（+ `touch-action:manipulation`）；新增 `.global-settings` / `.global-settings-title` / `.global-settings-row` /
`.global-settings-btn` 四组规则（与 `.drawer-head` 同一左边距刻度，`border-bottom` 与会话列表分隔）。

## 2. 接线核对表（只换位置 ⇒ 行为与数据源零变化）

`web/panels.js` **未改动**（`git status` 无它）；下面每条都在 `test/web-ui.mjs` 里落成断言。

| 能力 | 接线（`web/panels.js` / `web/app.js`） | 结论 |
|---|---|---|
| 活跃数/上限的**数据源** | `refreshLiveSettings()` → `const view = await api("/v1/settings")`（:268）→ `applyLiveLimit(view)` 写 `slot.textContent = `${count}/${cap}``、`.full` 类、`aria-label`/`title` | 在（断言「数字仍来自 /v1/settings」） |
| 点徽标 = **活跃清单弹层** | `$("live-slot").addEventListener("click", () => toggleLiveMenu($("live-slot")))`（:581）；清单行 `openSession`，底部 `#btn-live-settings` → `openSettings()` | 在（断言「live-slot 仍点开活跃会话清单」） |
| 改上限 | `#settings-maxlive-form` submit → `POST /v1/settings {maxLive}` → `applyLiveLimit`（:590-605） | 在（未改动） |
| `#btn-update` = 原**检查更新** | `$("btn-update").addEventListener("click", async () => { closeAnchoredMenu(); store(updateCheckedAt); await checkUpdate(); })`（:566-570）；`checkUpdate()` → `api("/v1/update")` → toast | 在（断言「btn-update 仍调原 checkUpdate()」） |
| `#btn-settings` = 原**设置弹层** | `$("btn-settings").addEventListener("click", () => { closeAnchoredMenu(); openSettings(); })`（:606-609）；`openSettings()` 定义只 1 处（:452） | 在（断言「btn-settings 仍开原设置弹层」） |
| 折叠态 ⚙ | `web/app.js:269` `$("btn-rail-settings").addEventListener("click", () => panels.openSettings())` | 在（断言「⚙ 与展开态『设置』走同一个 panels.openSettings()」） |
| **不重复绑定** | `$("btn-rail-settings").addEventListener` ×1 / `$("btn-settings").addEventListener` ×1 / `export function openSettings(` ×1 | 在（断言「两态各绑一次、不重复绑定」） |
| 锚定弹层不依赖表头 | `toggleLiveMenu` → `openMenuAt(menu, anchor)` 只用 `anchor.getBoundingClientRect()` + 视口夹取（`web/dialogs.js:271`），抽屉里当锚点同样成立 | 在（读码核实） |
| ⋯ 菜单瘦身 | `#menu` 只剩 7→**5** 颗按钮（重命名 / 导出分享 / 收起全部过程 / 删除会话 / 退出登录） | 在（既有语义闸改为 5，本 lane 同时补了「菜单里不许有全局件」的切片断言） |

## 3. 静态不变量（`pi-hub/test/web-ui.mjs`）

新增 `wgChecks({html, css, app})` 一组 **15 条**，区域用切片判（`#session-actions` / `#menu` /
`#global-settings`），不再用跨全文贪婪 `[\s\S]*`：

| # | 断言 |
|---|---|
| 1 | 会话操作条里不再有全局件（活跃数/上限 / 检查更新 / 设置） |
| 2 | ⋯ 菜单里不再有全局件（检查更新 / 设置已搬走） |
| 3 | 三件全局件都在抽屉 `#global-settings` 里（含 `role="group" aria-label="全局设置"`） |
| 4 | 三个全局 id 全文件各只出现一次（不留第二份入口） |
| 5 | 「检查更新」「设置」文案只在全局区（⋮ 里不再有同名键） |
| 6 | 折叠态有独立入口 `#btn-rail-settings`（rail 里的 ⚙，带 aria-label） |
| 7 | ⚙ 与展开态「设置」走同一个 `panels.openSettings()` |
| 8 | 两态各绑一次、不重复绑定（`openSettings` 只有一个定义） |
| 9 | `live-slot` 仍点开活跃会话清单（`toggleLiveMenu`） |
| 10 | `live-slot` 数字仍来自 `/v1/settings`（`applyLiveLimit` 落 `count/cap`） |
| 11 | `btn-update` 仍调原 `checkUpdate()`（`/v1/update` → toast） |
| 12 | `btn-settings` 仍开原设置弹层（`openSettings`） |
| 13 | CSS 有 `.global-settings` / `.global-settings-btn` 规则 |
| 14 | 折叠态隐藏 `.global-settings`（入口只剩 rail ⚙，不重复出现两块） |
| 15 | 搬走后 `.live-slot` 无残留定位（不再 sticky 贴会话条右端） |

同时把 3 条既有断言从「全文贪婪匹配 / 已经不成立的旧形状」收紧或改口径：

- `第25节`「菜单有设置入口」→「设置入口在侧边栏全局区」（切片判 + ⋯ 里不得有）；
- `第28节`「⋯ 菜单保留低频入口」去掉 `btn-update`/`btn-settings`；「正好 7 个按钮」→ **正好 5 个**（语义闸照旧：多/少都红）；
- `r7-subagent` 第 1 条「`#agent-slot` 在 `#session-actions` 内」→ 追加「`#live-slot` 已不在条内」且改走 `#global-settings` 切片。

## 4. 阴性控制（`--selftest`）：15 条，一条断言一根「改回旧位置」

每条把对应实现改回旧形状再跑同一份 `wgChecks`，**要求断言翻红**；替换未命中源码也计 FAIL（不假绿）。

| 阴性控制 | 反向改动 | 结果 |
|---|---|---|
| 会话操作条里不再有全局件 | 把 `<span id="live-slot">` 塞回 `#session-actions` | PASS（断言红） |
| ⋯ 菜单里不再有全局件 | 把 `<button id="btn-update">检查更新</button>` 塞回 `#menu` | PASS（断言红） |
| 三件全局件都在抽屉 | 删掉 `#global-settings` 里的 `#live-slot` | PASS（断言红） |
| 全文件各只出现一次 | 把 `<button id="btn-settings">设置</button>` 再塞回 `#menu`（= 两处入口） | PASS（断言红，`btn-settings=2`） |
| 文案只在全局区 | 往 `#menu` 加一颗「检查更新」 | PASS（断言红） |
| 折叠态有独立入口 | `aria-label="全局设置"` 改回 `"设置"` | PASS（断言红） |
| ⚙ 走同一个 openSettings | 绑定体改成空函数 `() => {}` | PASS（断言红） |
| 不重复绑定 | 给 `#btn-settings` 加第二条 `addEventListener` | PASS（断言红，`settings=2`） |
| live-slot 仍点开活跃会话清单 | 监听体换成 `openSettings`（旧嫌疑接线） | PASS（断言红） |
| 数字仍来自 /v1/settings | 路由改成 `/v1/settings-old` | PASS（断言红） |
| btn-update 仍调原 checkUpdate | 删掉处理器里的 `await checkUpdate();` | PASS（断言红） |
| btn-settings 仍开原设置弹层 | 删掉处理器里的 `openSettings();` | PASS（断言红） |
| CSS 有 .global-settings | 规则名改 `.global-settings-legacy` | PASS（断言红） |
| 折叠态隐藏 .global-settings | 选择器改 `.global-settings-x`（折叠态会同时出现两块入口） | PASS（断言红） |
| 搬走后 .live-slot 无残留定位 | 把 `margin-left:auto; position:sticky; right:0` 加回 `.live-slot` | PASS（断言红） |

**读数：15/15 阴性控制全部 PASS（=对应断言确实翻红），0 条假绿、0 条「替换未命中源码」。**

## 5. 读数

| 命令 | 读数 |
|---|---|
| `node pi-hub/test/web-ui.mjs` | **WEB-UI: OK** · 497 PASS / 0 FAIL（本 lane 前 482 → +15 条 WG 断言） |
| `node pi-hub/test/web-ui.mjs --selftest` | **WEB-UI: OK** · 533 PASS / 0 FAIL（= 497 + 36 条阴性控制；其中 WG 15 条，本 lane 前 21 条） |
| `node pi-hub/test/web-compose.mjs` | **WEB-COMPOSE: OK** |
| `node pi-hub/scripts/build-web.mjs` | `web-build: 32 files, version 1f2ea50e9c5176fd -> web/dist` |
| `node pi-hub/scripts/build-web.mjs --check` | `web-build --check: OK (web/dist)` |
| `bash pi-hub/scripts/gate.sh --fast` | **PASS（mode=fast FAIL=0 SKIP=0）** |

> 首跑 `gate.sh --fast` 曾出现 `FAIL web-build（stale: index.html/jump-row.js/messages.js/net.js/panels.js/sessions.js/state.js/subagent.js/timeline.js…15 处漂移）`。
> 原因**不是本 lane**：`git status` 同一时段出现 `M web/state.js`、`M web/composer.js`（另外两条 lane 在改），
> `?v=` 版本串按依赖图拓扑传播，一处源码变更会让所有引用方一起「漂移」（实测漂移处数 15 → 6 → 0）。
> 重建后 `--check: OK`（`32 files, version daa9164d02772a07`），`gate.sh --fast` 复跑 **FAIL=0 SKIP=0**。
> 结论：`web-build` 这一格的读数随并发 lane 的编辑时刻浮动，与本 lane 改动无关（本 lane 的 `web/index.html` /
> `style.css` / `app.js` 三份源在每次重建里都已计入且哈希一致）。

## 6. 残留风险 / 没动的地方

1. **`#live-slot` 仍按「有会话才显示」**：`web/panels.js#applyLiveLimit` 是 `slot.hidden = !state.sessionId`，
   `refreshLiveSettings` 也有 `if (!state.sessionId && !force) return null`。位置虽然「全局」了（抽屉里、切会话不消失、
   `#session-actions` 的 `hidden` 管不到它），但**没开会话时数字仍是隐藏的** —— 用户报的是位置，这条行为改动
   落在 `web/panels.js`（本 lane 文件域之外），**未改**。若验收要求「没开会话也显示 N/M」，需另派一棒改那两行。
2. **`web/dist/` 是 gitignore 的构建产物**：本 lane 重建过（`32 files`），未提交；生产按 `dist` 优先托管，
   发布时 CI / 安装步骤会自行重建，不需要手工带进 commit。
3. **`#btn-update` / `#btn-settings` 仍先调 `closeAnchoredMenu()`**：搬出 ⋯ 菜单后这句只是「顺手收掉可能开着的
   锚定弹层」（`#menu`/`#live-menu`/`#agent-panel`），无害；`panels.js` 不在文件域内，未清理。
4. 折叠态 ⚙ 只在 `@media (min-width:900px)` 的 `body.sidebar-collapsed` 下可见；窄屏走遮罩抽屉，
   `.global-settings` 正常显示（折叠态规则在媒体查询里，不会误伤手机）。
