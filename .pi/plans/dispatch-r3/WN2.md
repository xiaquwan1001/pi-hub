# WN2：「web 新建会话按一次没反应、必须按两次」—— 修复落地

日期：2026-12-13 · lane WN2（承 WN 取证，只改 web 侧四处 + 两个测试 + 本报告）
用户原话：**「web端的新建会话按钮有时候按一次没反应，必须按两次。检查一下」**
取证报告（根因 + 行号 + 读数）：`pi-hub/.pi/plans/dispatch-r3/WN.md`

## 0. 一句话结论

WN 的三条假设全部按「最小修法」修掉了，判据从「复现缺陷」翻面成「修好版必须成立」：

| # | 修法 | 改前（旧形状） | 改后 |
|---|---|---|---|
| H1 | `actions.js`：`if (creatingSession) return;` 之前先上**可见在飞态**（`#btn-new`/`#btn-rail-new` disabled + `aria-busy`，`<body>` 挂 `creating-session` 让分组 ＋ 变灰），`finally` 收回；表单提交同一份 | 首击 +150ms：`disabled=false`、`aria-busy=null`、`body=""`、分组 ＋ 不透明度 **1**、`#btn-new` 收到 **2** 次 click、第 2 击前后 UI 差异 **0** 项（全静默） | 首击 +150ms：`disabled=true`、`aria-busy="true"`、`body="creating-session"`、分组 ＋ 不透明度 **0.45**；`#btn-new` 只收到 **1** 次 click（第 2 击落在 disabled 按钮上，浏览器不派发）；两次点击共 `POST=1`；落定后全部收回 |
| H2 | `drawer.js`：行元素只写 `data-cwd`/`data-id`，监听改成 `#session-list` 上**一次委托**；**另外**加「按住期间顺延重建」（见 §2，委托单独救不了） | 真抽屉 pointerdown 后一次 `renderDrawer()` ⇒ 分组 ＋ 收到 click **0**、`POST=0`、`sameNode=false` | 同场景：click **1**、`POST=1`、按住期间节点没被换掉（`sameNode=true`），抬起后补画 |
| H3 | `style.css`：遮罩从顶栏下沿开始（`inset: calc(var(--topbar-h) + var(--safe-top)) 0 0`，与 `.topbar{min-height}` 共用同一个数）；抽屉宽 `min(calc(100vw - 92px), 360px)` 给顶栏 ＋ 让位 | **393px**：`elementFromPoint` 命中 `btn-sort-workspaces`（链 `btn-sort-workspaces>drawer-head>drawer>scrim`），两击 `posts=0/0`；**430px**：命中 `scrim`（链 `scrim>btn-new>topbar>app`），第 1 击只关抽屉 `posts=0` | **393px**：命中 `btn-new`（＋ 中心 `(324,24)`、顶栏下沿 48、遮罩顶 48、抽屉右沿 301），点一下 `POST=1`；**430px**：命中 `btn-new`（`(361,24)`、抽屉右沿 338），点一下 `POST=1`；两个宽度上「点遮罩其余区域仍关抽屉」也复验（`drawerHidden=true`、`POST=0`） |

`creatingSession` 的语义**一个字都没改**：仍是同一个模块级开关、同一处拦截、`finally` 复位；
变的只是「用户在等的时候看得见」，以及「行上的 click 不再随节点重画一起消失」。

## 1. H1：静默吞点击 → 可见的在飞态（`web/actions.js` + `web/style.css`）

- 新增 `setCreateBusy(on)`（`actions.js`，`createSessionIn` 上方）：`#btn-new` / `#btn-rail-new` 设
  `disabled` + `aria-busy`，`<body>` 切 `creating-session`。
- `newSessionIn`：`if (creatingSession) return;`（**原样保留**）→ `setCreateBusy(true)` → `try { … }`
  → `finally { setCreateBusy(false); }`。
- 抽屉底部的「新建会话（指定工作区）」表单提交也上同一份在飞态（WN.md §5 残留 2 的「两入口反馈不对称」
  顺手收掉：`setCreateBusy(true)` 调用点 = 2）。
- CSS：`.icon-btn:disabled { opacity:.45; cursor:progress }` + `body.creating-session .group-new { opacity:.45;
  pointer-events:none }`（分组 ＋ 是 `renderDrawer` 每次重画的，挂不了 `disabled`，用 body 标记统一处置）。

为什么这样就够：第 2 击落在 `disabled` 按钮上时**浏览器本就不派发 click**（读数：`#btn-new` 在两次点击里
只收到 1 次 click），比「静默 return」更符合直觉；而 `creatingSession` 的窗口仍是「第一次点击 → finally」，
不会因为 busy 态多建一个会话（读数：两次点击 `POST=1`）。**落定之后再点一次照样建第二个会话**
（读数 `POST=2`）——只挡连点，不挡用户真正的第二次意图。

## 2. H2：每渲染重建的监听 → 委托 + 按住期间顺延重建（`web/drawer.js`、`web/sessions.js`）

### 2.1 委托（WN.md §2 的最小修法，按报告口径落地）

- `drawer.js`：分组 ＋ 只写 `add.dataset.cwd`；会话行 `item.dataset.id`、行内 ⋮ `rowMore.dataset.id`、
  「显示全部」`all.dataset.cwd`；**行上的 4 处 `addEventListener` 全部删掉**。工作区组头 ⋮（`.group-more`）
  同一个容器、同一个重建窗口，一并用 `data-cwd` 交给委托。
- `drawer.js#bindDrawerList()`（新增，导出）在 `#session-list` 上绑**一次** `click`，`closest()` 依次判
  `.group-new` → `.group-more` → `.session-more` → `.show-all` → `.session-item`；由
  `sessions.js#bindSessions()` 调用一次（wire 层装配，`app.js` 不改）。
- **不是** `document` 上的监听：委托挂在容器上，抽屉关着 / 没渲染时不可能误触发。

### 2.2 额外的一条：只改「谁听 click」不够（实测发现的缺口）

委托解决「监听跟着节点一起没了」，但**救不了「事件根本没派发」**。用探针的机制对照实测（同一台无头
Firefox 159，BiDi trusted pointer events，`test/web-new-session.mjs` 的 `[H2] 浏览器事实` 行）：

| 场景（pointerdown → 改 DOM → pointerup） | 容器上的委托收到 click |
|---|---|
| 不换节点（对照） | **1** |
| 把按下目标换成克隆（容器/#head 都保留） | **0** |
| 把整个容器清空重画（= `renderDrawer` 的真实行为） | **0** |
| 按下目标 remove 且不留新节点 | **0**（`pointerup` 的 target 已经是 `HTML`） |

也就是说：`pointerdown` 与 `pointerup` 之间按下目标被摘出文档时，Firefox 连 `document` 都不派发 click
——WN.md §2 的读数（`group-new` 0 次 / `document` 0 次）正是这个事实，它同样证明「只做委托」修不掉这一击。
所以补一条最小护栏：

- `drawer.js#renderDrawer()` 首段：`if (pointerPressed) { renderDeferred = true; return; }`
  —— 有指针按着就不重建列表（只记一笔）。
- `bindDrawerList()` 在**捕获阶段**跟踪 `pointerdown` / `pointerup` / `pointercancel`；抬起时
  `setTimeout(renderDrawer, 0)` 补画（**不能同步**：这次 pointerup 之后浏览器还要在同一个任务里派发
  click，同步重建会把刚救回来的 click 再摘一次）。

这条护栏一次覆盖整个抽屉的重建窗口（`openDrawer()→loadSessions()` 的首次画、SSE `session_added`、
会话在跑时每条 `user_message` 触发的 400ms 定时器 —— 实测 `+407ms`），代价是「按住的时候列表慢一拍」，
最长一个点击的时长。

## 3. H3：窄屏 ＋ 被别的元素盖住 → 遮罩让位 + 抽屉让位（`web/style.css`）

几何真源（WN.md §3）：`.drawer` 宽 `min(86vw,360px)`、顶栏 ＋ 中心在 `W-69px`。

- `--topbar-h: 48px`（实测顶栏高 47px，留 1px 容差），`.topbar { min-height: calc(var(--topbar-h) +
  var(--safe-top)) }` —— 两边同一个数，遮罩才能**恰好**从顶栏下沿开始。
- `.scrim { inset: calc(var(--topbar-h) + var(--safe-top)) 0 0 }`：顶栏（含 ＋ / ⋯）留在遮罩之上可点；
  其余区域照旧铺满 ⇒ 「点遮罩关抽屉」（`dialogs.js` 一字未动）仍然是标准交互（复验见 §0 表 H3 行）。
- `.drawer { width: min(calc(100vw - 92px), 360px) }`：92px = ＋ 那一格（＋ 中心 `W-69`、按钮 34 宽 ⇒
  左沿 `W-44`）+ 48px 呼吸。393px 时抽屉 301（旧 338，越过了 ＋ 中心 324）；430px 时 338（旧 360）。

两条加起来才满足验收口径（`elementFromPoint` 命中 ＋ 自己 **且** 点一下只发 1 次 `POST`）：
只让遮罩让位，393px 仍被抽屉里的排序键吃掉；只改抽屉宽度，430px 仍被遮罩吃掉（读数见表）。

## 4. 判据与读数

`pi-hub/test/web-new-session.mjs`（本轮改写：从「复现探针」变成「修好版的回归判据」）：

| 命令 | 退出码 | 读数 |
|---|---|---|
| `node test/web-new-session.mjs` | **0** | 39 行 PASS（22 静态 + 17 真浏览器）+ 1 行 INFO（浏览器事实，见 §2.2），收尾 `WEB-NEW-SESSION: OK（H1/H2/H3 判据全绿）` |
| `node test/web-new-session.mjs --expect-fixed` | **0** | 同上；`--expect-fixed: OK`，连跑 3 次稳定 |
| `node test/web-new-session.mjs --selftest` | **0**（控制成立） | 把三处修复改回旧形状（去在飞态 / 去按住顺延 / 遮罩恢复 `inset:0` + 抽屉恢复 `86vw`）⇒ **H1/H2/H3 三组各自翻红**，收尾 `SELFTEST: RED ✓` |

`--selftest` 里注入旧形状后翻红的那几条，正好是 WN.md 的原始读数（可对照取证报告复核）：
`#btn-new 收到 click 2 次`、`第 2 击前后 UI 差异=无`、`group-new 收到 click=0 / posts=0`、
`393px 命中 btn-sort-workspaces`、`430px 命中 scrim`、`posts=0`。

静态不变量进了 `pi-hub/test/web-ui.mjs`（新增 WN2 组 11 条 + **9 条 `--selftest` 阴性控制**，每条把对应
修法改回旧形状 ⇒ 必红）：H1 的可见忙碌态（`setCreateBusy` 三件套 / `finally` 收回 / 两入口共用 / 分组 ＋ 置灰）、
H2 的委托写法（行上无监听 / 四个 `closest` / 不是 `document` 监听 / 按住顺延 / 由 `bindSessions` 装配一次）、
H3 的层级与位置（遮罩让位 + 与 `.topbar` 共用 `--topbar-h` / 抽屉 `100vw - 92px` / 遮罩仍关抽屉）。

其它门（全部 PASS，未改判据语义，只跟着 H2 的行级监听搬家改了两条既有断言的判据形状）：

| 命令 | 读数 |
|---|---|
| `node test/web-ui.mjs` / `--selftest` | `WEB-UI: OK` / `WEB-UI: OK`（45 条 selftest 全绿） |
| `node test/web-drafts.mjs` | `WEB-DRAFTS: OK（30 条判据）` |
| `node test/web-compose.mjs` | `WEB-COMPOSE: OK` |
| `node test/web-modules.mjs` | `WEB-MODULES: OK`（drawer.js 648 行 < 800 上限，import 图无环） |
| `node scripts/build-web.mjs` → `--check` | `web-build: 32 files … -> web/dist` → `web-build --check: OK` |
| `node test/web-surface.mjs` / `web-render.mjs` | `WEB-SURFACE: OK` / `[web-render] PASS`（首屏真渲染） |
| `bash scripts/gate.sh --fast` | `PASS syntax/protocol/decouple/web-build/protocol-test/web-compose/protocol-diff-test/protocol-diff/plugin-core-api/session-owner/session-file-path/web-delete/peek-mode/sessions-query/web-search-backfill(+selftest)/plugin-contract-check` ⇒ **`mode=fast FAIL=0 SKIP=0`** |

## 5. 变更清单

改动（本 lane 文件域内，未 commit / 未 push）：

- `pi-hub/web/actions.js`：`setCreateBusy()` + `newSessionIn` / 表单提交两处接线
- `pi-hub/web/drawer.js`：`bindDrawerList()` 事件委托 + 按住期间顺延重建 + 行元素改 `data-cwd`/`data-id`
- `pi-hub/web/sessions.js`：`bindSessions()` 里装配一次委托（`bindDrawerList()` + import）
- `pi-hub/web/style.css`：`--topbar-h` / `.topbar{min-height}` / `.scrim` 让位 / `.drawer` 宽度 / 在飞态置灰
- `pi-hub/test/web-new-session.mjs`：极性翻面（修好版判据 + 三组 `--selftest` 阴性控制）
- `pi-hub/test/web-ui.mjs`：新增 WN2 静态组 11 条 + 9 条阴性控制；两条既有断言跟着行级监听搬家改判据形状
- `pi-hub/.pi/plans/dispatch-r3/WN2.md`：本报告

未改（按任务书边界）：`web/index.html`、`web/app.js`、`web/composer.js`、`web/state.js`、`web/panels.js`、
`web/messages.js`、`web/net.js`、`web/dialogs.js`、`src/**`、`scripts/gate.sh`、`CHANGELOG`、`package.json`。
`web/dist` 由 `scripts/build-web.mjs` 重建（产物，未进 git）。

## 6. 残留风险（都不是本 bug，别当成已修）

1. `openSession` 的 **history 段仍没有** `state.sessionId === id` 守卫（WN.md §5 残留 1，原样保留；
   判据在探针的静态组里盯着「不对称仍在」）。
2. 按住跟踪用的是页面级指针事件：极端情况下（按下后焦点/窗口丢失、pointerup 落到页面外）`pointerPressed`
   可能挂在 true 上，列表要等到下一次指针交互才补画。移动端实测路径（抬起 / `pointercancel`）都已覆盖。
3. 多指同时按：第一根手指抬起就会放开顺延（其余手指仍按着）。只影响「重建时机的精细度」，不影响正确性。
4. 顶栏在窄屏抽屉开着时不再变暗（遮罩从它下沿开始）——这是让 ＋ 可点的代价，也是移动端 AppBar 的常见做法；
   `.scrim` 仍覆盖其余整屏，点一下就关抽屉。
5. 探针**还没接进 `scripts/gate.sh`**（`scripts/gate.sh` 不在本 lane 文件域）。接线方式与 WN.md §6 一致：
   在 `webui/decouple` 名单里加 `test/web-new-session.mjs --expect-fixed`，同时把文件补进
   `pi-hub/.pi/plans/hub-gaps/gate.sh` 的 lane 白名单（否则 A3 判「白名单外改动」）。

## 7. 怎么复跑（给验收 / 回归）

```bash
cd pi-hub
node test/web-new-session.mjs                # 修好版判据全绿（含 393/430px 真点击）
node test/web-new-session.mjs --expect-fixed # 同上，显式模式（未来接门用）
node test/web-new-session.mjs --selftest     # 阴性控制：注入旧形状 ⇒ H1/H2/H3 三组各翻红
node test/web-ui.mjs [--selftest]            # 静态不变量 + 9 条阴性控制
bash scripts/gate.sh --fast                  # 全门（FAIL=0 SKIP=0）
```

人工复看（与 WN.md §7 同口径，现在应该都「一次就成」）：抽屉 → 点「⟳ 刷新会话列表」后**立刻**点分组 ＋；
手机上连续点两下顶栏 ＋（第二下落在灰掉的按钮上）；393 / 430 CSS px 下打开抽屉后点右上 ＋。
