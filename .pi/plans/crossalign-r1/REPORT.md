# 网页端跨端对齐 R1 —— 实现报告（W1 lane，2026-12-07）

契约：`.pi/plans/crossalign-r1/PLAN.md` §0/§3/§6；审计：`pi-hub/.pi/plans/crossalign-r1/WEB-AUDIT.md`（286 行 / 62 锚点）。
边界：`web/{app.js,index.html,style.css,model.js}`、`src/pi-session.mjs`（仅 turn_end +durationMs）、
`test/{web-crossalign.mjs,web-model.mjs,web-ui.mjs,events-passthrough.mjs}`、`README.md`、本文件；N1 的原生斜杠路由原样保留。

## 改动摘要
- `web/model.js`：新增 6 个纯函数 —— `workspacePreviewLimit`（安卓 `Ui.kt:3939` 逐档复刻）、`normalizeWorkspacePath`
  （与 `src/workspaces.mjs:20-36` 逐字等价）、`compareWorkspaceGroups`/`sortWorkspaceGroups`、`turnUsageText`、`statsUsageRows`。
- `web/app.js`：`groupSessions` 改归一化分组 + 服务端计数 + 新组序；首屏 `loadSessions` 的 `Promise.all` 加
  `/v1/workspaces?limit=2000`（`.catch(() => null)`）；抽屉按 limit 截断 + 「显示全部 N 个会话」；会话行 ⋮ 菜单；
  删 `#usage-bar` 与 `renderUsage()`（4 个调用点），改 `.turn-usage` + 用量统计弹层；
  `fetchExport/exportSession/shareSession/forkSession/deleteSession` 全部 `(id = state.sessionId)` 参数化，
  新抽 `renameSession(id)` / `compactSession(id)`；修 `app.js:829-832` 旧 toast 的错误字段名。
- `web/index.html`：删 `#usage-bar/#usage-full/#usage-narrow`；`#menu` 加「用量统计」；新增 `#session-menu`（6 项）与
  `#usage-stats` 弹层。`style.css`：删 `.usage-bar`/`#usage-*` 与 `.rail-btn:last-child{margin-top:auto}`，加会话行/每轮用量样式。
- `src/pi-session.mjs:588-590`：`turn_end` 追加 `durationMs: ev.message?.durationMs ?? null`（只增字段）。
  `test/events-passthrough.mjs` 两条断言随之更新（原 `deepEqual` 钉死了 emit 形状；同属 hub-gaps `session` lane 白名单）。

## W1–W6 逐条

| # | 状态 | 落点与证据 |
|---|---|---|
| W1 | 完成 | `model.js:workspacePreviewLimit`（≤3 全显；3/4/5/6/7；active+1；clamp 3..7）；`app.js` 每组 `limit` 截断 + 尾部「显示全部 N 个会话」→ `state.expandedGroups`（内存 Set，刷新回截断）；搜索态不截断。**语义差异**：安卓「查看全部」是导航二级页（`Ui.kt:974-977`），网页无该路由 ⇒ 按 PLAN §3 就地展开。 |
| W2 | 完成 | 组键 = `normalizeWorkspacePath(cwd)`（`""` = 未分类，固定最后）；组序 `sessions` 降序 → `live` 降序 → `lastUsedAt` 降序 → `path` 升序；**禁止求和**（实证：`Σ sessions=1182 > /v1/sessions 1173`，live 且已落盘者两边各算一次）；组头数字只用服务端 `sessions`（实测 `y700-elden` 组头 249，本地已载入 7）；接口不可达退本地行数、不加假数字。 |
| W3 | 完成 | 每行右侧 `button.session-more`（`⋮`，`stopPropagation`），复用 `openMenuAt(anchor)`；项序固定 重命名 / 复制为新分支 / 导出（HTML）/ 分享 / 删除 / 压缩上下文；删非当前会话只 `loadSessions()+renderDrawer()`，不动当前视图；确认文案带会话名；注释写明非当前会话的 name/export/fork/compact 会 spawn pi（`requireLive`）。 |
| W4 | 完成 | 删常驻 `#usage-bar` 与 `renderUsage()`；每条 assistant `meta` 末尾 `.turn-usage` = 缓存命中 / 本轮上下文（input+cacheRead+cacheWrite，窗口占比来自 stats）/ 速率（output÷durationMs）/ `cost.total`；历史消息同字段渲染；顶栏 ⋯「用量统计」弹层读 `state.stats`（上下文%/tokens/窗口/tok/s/缓存命中/成本/累计）；P0 字段名已改（`input/output/cacheRead/cacheWrite/totalTokens/cost.total`）。 |
| W5 | 只做回归断言 | 实测现状已正确（展开 `display:none`、`[aria-expanded="false"]` 时 `display:inline`）；`test/web-ui.mjs` 两条正则钉死，行为零改动。 |
| W6 | 完成 | 删 `.rail-btn:last-child{margin-top:auto}`；折叠态 4 个 rail 按钮（＋/🔍/⋯/›）顶部连续。真机读数：`rect.top` = 50/90/130/170（<200）。窄屏不变。 |

## 坏样本自证（1 条示例，其余在测试里逐类）

`test/web-crossalign.mjs` 排序段：把「正确序」与「`sessions + live` 求和」两个实现对同一对分组比较 ——
`[{sessions:4,live:0}, {sessions:2,live:3}]` 正确序是 `/many` 在前，求和实现会排成 `/few-but-live` 在前，
测试断言坏样本必须红（`checkWithBadSample`）。分档少算 active+1、归一化只去尾 `/`、旧字段名
`inputTokens/outputTokens` 三类也有同类反例，共 5 组坏样本自证。

## 测试计数（`node <file> | grep -c '^PASS'`）

`test/web-crossalign.mjs` 42 · `test/web-model.mjs` 151 · `test/web-ui.mjs` 237 · `test/web-slash.mjs` 25 ·
`test/events-passthrough.mjs` 54。gate：`hub-gaps/gate.sh --all`=0（fails=0 skips=0）、`crossalign-r1/gate.sh --lane web`=0。

## 真浏览器证据（`/tmp/pi-hub-web-crossalign/`，无头 Firefox + Marionette）

`12-group-truncated.png`（截断组：7 行 + 「显示全部 32 个会话」）、`13-group-expanded.png`（点开后本组全量、无该行）、
`15-two-turn-usage.png`（相邻两轮各自的 `.turn-usage` 数字）、`16-usage-stats.png`（⋯ 用量统计弹层）、
`14-rail-collapsed.png`（折叠态 4 按钮顶部连续）、`17-collapsed-server-count.png`（折叠态组头 249 个会话 = 服务端计数）、
`18-session-rows-more.png`/`19-session-menu.png`（67 行都有 ⋮；菜单 6 项按序、开在非当前行、当前行未变）。
脚本：`crossalign_shots.py`、`crossalign_shots2.py`、`crossalign_shots3.py`（复用审计的 `mari.py`）。
读数：页面无 `#usage-bar`（`getElementById` = null）；刷新后 `showAll` 回到 10（展开态不持久化）。

## 未做与原因

1. `/v1/workspaces` 的 `sessions` 未按 id 去重（磁盘行数）——按审计只修网页端公式，不动 `src/workspaces.mjs`（服务端行为不在本 lane）。
2. 网页没有「工作区二级页」路由：W1 用就地展开，已按要求写进代码注释与本报告（安卓是导航式）。组头数字（服务端全量）与
   「显示全部 N」的 N（本地已载入行数）口径不同，两个数不混用，注释标明。
3. 真浏览器未对非当前会话实际点「分享/删除」（会 spawn pi / 真删用户会话）；改为静态断言 + 菜单在非当前行打开的同屏证据。
4. `pi-hub/.pi/plans/hub-gaps/gate.sh` 未改（本任务边界未列该文件）；`test/web-crossalign.mjs` 已由 crossalign gate 的 W2 直接跑。
5. `src/pi-session.mjs` 的 durationMs 需要重启 hub 才对**实时** SSE 生效（历史消息路径不依赖它）；截图用的是历史回放路径。
