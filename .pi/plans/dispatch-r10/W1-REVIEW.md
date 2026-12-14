# W1 独立复核（dispatch-r10）· reviewer

日期：2026-12-14 · 仓：`pi-hub`（master，改动在工作区未提交）· 独立重跑，不采信 worker 读数。

verdict：**PASS** · P1 = 0 · P2 = 3

## 1. 越界检查（`git -C …/pi-hub diff --stat` + `git status --short`）

`M`：`docs/PROTOCOL.md`（父会话 §3.3，已知不算越界）、`test/web-model.mjs`、`test/web-render.mjs`、
`test/web-ui.mjs`、`web/messages.js`、`web/model-blocks.js`、`web/model.js`、`web/style.css`；
`??`：`web/process-group.js`（新叶子，落在允许域）、`.pi/plans/dispatch-r10/`（PLAN/W1.md/gate.sh）。
**越界文件：无。** 允许域内 `web/model-view.js` / `sessions.js` / `state.js` / `index.html` 一字未改
⇒ PLAN §2.5「`#btn-process-fold` 的 id/文案/纯函数不改」成立（`test/web-ui.mjs` L1134 段、
`test/web-model.mjs` L1084 段在同一文件里仍绿）。

## 2. 自跑读数（全部本机现跑）

| 命令 | rc | 读数 |
|---|---|---|
| `node test/web-model.mjs` | 0 | 385 PASS / 0 FAIL · `WEB-MODEL: OK` |
| `node test/web-model.mjs --selftest` | 0 | 394 PASS · `WEB-MODEL: OK` |
| `node test/web-ui.mjs` | 0 | 559 PASS / 0 FAIL · `WEB-UI: OK` |
| `node test/web-ui.mjs --selftest` | 0 | 627 PASS · `WEB-UI: OK` |
| `node test/web-modules.mjs` | 0 | 6 PASS · `messages.js=787 model.js=784 model-blocks.js=235 process-group.js=151 app.js=398`，无环/无孤儿 |
| `node scripts/build-web.mjs --check` | 0 | `web-build --check: OK (web/dist)` |
| `node test/web-render.mjs` | 0 | **11 PASS / 0 FAIL**（首屏 + 场景 A 9 条 + 场景 B 1 条） |
| `node test/web-render.mjs --selftest` | 0 | 4 PASS（禁组包装 ⇒ 场景 A 红 8 条；`data` 注入 ⇒ 首屏红） |
| `bash scripts/gate.sh --fast` | **1** | `SUMMARY pass=30 fail=1`（31 步），唯一红 = `plugin-contract-check` C25，见 P2-2 |
| `bash .pi/plans/dispatch-r10/gate.sh --lane w1` | 0 | 8 PASS · `fails=0 skips=0` |

`messages.js` 行数 787（基线 793，净 **-6**，要求 ≤ +7）。

## 3. 自己写的变异（3 组，逐条记红断言名，已完全复原）

复原证据：`sha256sum -c` 9 个文件（含 `web/dist` 构建产物）全 OK；`git diff --stat` 与开工时
（`8 files changed, 635 insertions(+), 42 deletions(-)`）逐字节一致。

- **a) `model-blocks.js#groupProcessBlocks` 恒返回逐块** → `node test/web-model.mjs` rc=1，5 红：
  `groupProcessBlocks：思考 + 2 个工具收成 1 组，正文留在组外 — B(thinking:0)|B(tool:a)|B(tool:b)|B(text:3)` /
  `…中间夹正文时按段落再开一组` / `…同组新增工具时组 key 不变（DOM 复用、展开态不丢） — undefined vs undefined` /
  `processGroupLabel：… — 过程` / `processGroupHeaderLabel：运行中 … — 过程 · 运行 bash…`。
  同变异 + `build-web` 后 `web-render` rc=1，**红 8 条**，首红 `场景 A：一段 thinking + 2 个工具 + 正文只出 1 个过程组（一轮一行） — .process-group=0 块总数=3`。
- **b) `process-group.js` 的 `foldOpenFor({foldedAll,…})` 去掉 `foldedAll`**（组不再读 `processFoldedNow`）→
  `web-ui` rc=1：`FAIL 过程组：开合口径与思考块同源（foldOpenFor 的 foldedAll/touched/auto，foldedAll 来自 processFoldedNow）`；
  `web-model` 仍 OK（预期：纯函数未动）；`web-render` rc=1：`FAIL 场景 A：applyProcessFolded(true) 后组重闭合 + 组头变 `过程 · 已折叠` — folded=true open=true label=「过程 · 思考 + 2 个工具」`。
- **c1) `process-group.js` 的 `blockEl` 改成每次重建元素** → `web-ui` rc=1：
  `FAIL 过程组：组内块元素原样搬进组体（复用 block.el / block.refs，不重建）`；**但 `web-render` 11/11 全 PASS** ⇒ 见 P2-1。
- **c2) `messages.js` 旁路组包装（逐块直接塞 `.msg-blocks`）** → `web-render` rc=1，红 8 条，首红同上
  `…只出 1 个过程组（一轮一行） — .process-group=0 块总数=3`。

## 4. 语义复核（读实现，不看注释信）

- **块元素复用不重建**：`process-group.js:109-116` `blockEl()` 仅 `!block.el` 时造元素，否则复用；
  `place()` 用 `insertBefore` 搬节点（不 clone）⇒ 思考块/工具卡 `refs`、`dataset.touched`、事件绑定随节点走。
  `buildItemEl`（`messages.js:367-370`）整屏重画时本来就清 `block.el`，口径不变。
- **程序化 open 与用户操作隔离**：`setDetailsOpen`（`messages.js:151-155`）先置 `dataset.auto="1"` 再改 `open`，
  toggle 捕获监听器遇 `auto==="1"` 直接消标记不置 `touched`；用户点组头才 `touched="1"` 并调
  `refreshProcessGroupHeader`（`messages.js:776-783`）。`refreshProcessGroupHeader` 只重画文案、不碰 `open` ⇒ 点了不会被当场按回。
- **收起全部过程 ⇒ 全关、流式新组不重开**：`foldOpenFor`（`model-view.js:145-149`）`if (foldedAll) return false;` 先于 touched/auto，组侧传的是 `foldedAll: processFoldedNow()`（`messages.js:616`）。
- **用户点过不被自动口径盖回**：`touched=true && foldedAll=false` ⇒ `foldOpenFor → null` ⇒ `paintGroupOpen` 不改 `open`。
- **正文一定在组外**：`groupProcessBlocks` 只吞 `thinking`/`toolCall`；`place(container, …)` 只放组元素与其余块 ⇒ 场景 A `textOutside=true`。
- **容器清理安全**：`.msg-blocks` 里只有块元素（`grep refs.blocks` 仅 `messages.js:616` 一处写；`meta` 是 `blocks` 的兄弟、`sysTag`/`turn-actions` 挂在 `item.el`），逐个移除未 keep 的子节点不会误删其它结构。
- **组 key 段序债务**（worker 债务 #2）实测不可达：live 块 `index = item.blocks.length`（`messages.js:185`）单调递增，新块永远接在末尾，不会把正文插进已有组中间 ⇒ 组 key 不会重排。保留为文档债务，不需修。

## 5. findings

- **P1：无。**
- **P2-1（唯一有牙的缺口）**：块元素「不重建」只有 `web-ui` 的源码 grep 钉着，**真 DOM 层没有判据** ——
  c1 变异（每次重建）在 `web-render` 下 11/11 全绿。而重建会丢组内思考块/工具卡的展开态与用户 `touched`
  （每帧都重置），正是 PLAN §2.3 冻结的要求。最小修法：`RUNTIME_STEPS` 里加一步——在场景 A 点开/`touched`
  之后 `messages.patchItem(item)` 再查一遍：把 `group.querySelector(".tool-card")` 先存进 `window.__w1.marker`，
  patch 后断言 `=== marker`，并断言 `group.dataset.touched === "1"` 与内部思考块 `open` 未变。
  （同一处也顺手钉住「程序化关组后 `touched` 仍为 false」，今天只被 grep 覆盖。）
- **P2-2（环境，不是 W1 缺陷）**：`bash scripts/gate.sh --fast` 我这边 rc=1、`pass=30 fail=1`，唯一红是
  `plugin-contract-check` → `C25 registry npm 段 ↔ package.json`：`pi-plugins-ecosystem@0.1.0 ≠ package.json 0.1.1`。
  证据：该步跑的是**仓外** `~/pi-plugins/pi-mailbox/bin/contract-check.mjs`（`scripts/gate.sh:101-107`），
  而 `~/pi-plugins` 工作区有未提交的 `pi-plugins-ecosystem/package.json` 改动；与 W1 的 diff 无交集。
  worker 报告里的「24 步全 PASS」在我此刻不可复现（外部仓状态已变），父会话收口前需等 `~/pi-plugins` 干净后重跑，或明确记为环境红。
- **P2-3（文档债务，确认不修）**：组 key 的「段序」在段落重组时会变（worker 债务 #2）。实测 live 路径不可达（见 §4 末条），
  仅当服务端历史把正文排到已有 thinking/tool 之间才会触发；建议保留在 W1 债务里，不加稳定化。

## 6. 结论

PASS（P1=0，P2=3，其中 2 条为环境/文档）。产品代码最终形态未改；未 `git add/commit/push`。
