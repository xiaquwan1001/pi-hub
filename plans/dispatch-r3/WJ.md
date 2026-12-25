# WJ jump-reach-r2：`↑ 最早` 一次性消失 / 跳转按钮遮挡 / 原生细滚动条

日期：2026-12-13 · 文件域：`web/index.html`、`web/style.css`、`web/timeline.js`、`web/model-view.js`、
`web/model.js`、`test/web-ui.mjs`、`test/web-model.mjs`、`web/dist/**`（生成物，gitignore）。

## 用户报项 → 修法

1. **「点击回到最早会话的按钮只能用一次，然后就消失；必须切换会话才重新出现」**
   旧判据在 `renderHistoryMore`：`oldest = sessionId && historyTotal > loaded`，全量拉到手里后
   `total === loaded` ⇒ 按钮永久隐藏，只有重开会话（重新算出 `hasMore`）才回来。
   现在判据抽成纯函数 `model-view.js#jumpOldestVisibility({sessionId, loaded, total, scrollTop}, tolerancePx=24)`：
   - `total > loaded`（还有更早未载入）⇒ 显示；
   - 全量在手 ⇒ `scrollTop > tolerancePx` **仍显示**（核心修复），贴顶才隐藏；
   - 无会话 / 零条 / 坏入参 ⇒ 隐藏且不抛。
   `timeline.js#refreshJumpRow` 只读 `state` + 写 DOM，`#messages` 的 scroll 监听经
   `scheduleJumpRow()`（`requestAnimationFrame` 合帧，每帧最多碰 `#btn-jump-oldest` + `#jump-row`）
   重算；`renderHistoryMore` 渲染路径也同步调一次。`↓ 最新` 的 pinned 判据未动。

2. **「这两个按钮都是固定在位置，导致对话框内容一长，就遮挡」**
   `index.html` 把两颗按钮包进流内容器 `<div id="jump-row" class="jump-row" hidden>`（位于
   `#messages` 与 `footer.composer` 之间）；CSS 去掉了 `.jump` 的 `position:absolute/right/bottom/z-index`，
   改成流内胶囊（`.jump-row` 是 `flex: none` 的一行，左右 padding 12px 与 `.messages` 对齐，
   `↑ 最早` 停左、`↓ 最新` 停右）。两颗都 `hidden` 时 `#jump-row` 自己也 `hidden`（`refreshJumpRow` 里
   `row.hidden = blank`，条件 `oldest.hidden && latest.hidden`），不白占一条 30px。

3. **「最右侧……还有一个贴近屏幕边缘的细小滑块进度」**
   `#messages` 加 `scrollbar-width: none` + `#messages::-webkit-scrollbar { display: none }`；
   自绘 `.scroll-progress`（带轮次标记点）原样保留，进度轨几何/手势未动。

## 判据 + 阴性控制

新增断言（`--selftest` 每条都有一条「改回旧形状 ⇒ 必红」的控制）：

| # | 断言 | 阴性控制（改回旧形状） | 结果 |
|---|---|---|---|
| 1 | `.jump*` 规则无 `position:absolute` | 在 `.jump {` 里塞回 `position: absolute` | 红 |
| 2 | `#jump-row` 流内容器、两按钮都在其中、位于 `#messages` 与 composer 之间 | 拿掉 `id="jump-row"` | 红 |
| 3 | `#messages` 隐藏原生滚动条 | `#messages::-webkit-scrollbar` 改名 | 红 |
| 4 | 自绘 `.scroll-progress-track` 基础规则仍在 | 基础规则改名 | 红 |
| 5 | scroll 监听合帧调 `scheduleJumpRow`，不在事件里直接写该按钮 | 换成直写 `$("btn-jump-oldest").hidden` | 红 |
| 6 | `scheduleJumpRow` 走 `requestAnimationFrame` | 去掉 rAF 包一层同步箭头 | 红 |
| 7 | `refreshJumpRow` 走纯函数 + `oldest.hidden && latest.hidden` ⇒ `row.hidden` | 调用改成 `Boolean({` | 红 |
| 8 | `renderHistoryMore` 也调 `refreshJumpRow()` | 删掉这一行 | 红 |
| 9 | 纯函数定义在 `model-view.js` 且由 `model.js` 再导出 | 删掉 model.js 转出项 | 红 |

纯函数单测（`test/web-model.mjs`，6 条）：四态（全量在手但 `scrollTop>24` ⇒ 显示 / 贴顶 ⇒ 隐藏 /
未全量 ⇒ 显示 / 无会话·零条 ⇒ 隐藏）+ tolerance 边界 + 坏入参不抛。`--selftest` 把
`jumpOldestVisibility` 换成旧实现 `Boolean(sessionId) && total > loaded` 后**红 2 条**
（核心「全量在手但滚在正文深处 ⇒ 仍显示」+ tolerance 边界），证明这套断言能捕获回退。

## 读数

- `node test/web-ui.mjs`：**471 PASS / 1 FAIL**（FAIL 见「漂移」）
- `node test/web-ui.mjs --selftest`：9 条阴性控制全 PASS（逐条见上表），仍只有那 1 条漂移 FAIL
- `node test/web-model.mjs`：**337 PASS / 0 FAIL**
- `node test/web-model.mjs --selftest`：`PASS SELFTEST 旧形状必红（红 2 条：…）`
- `node scripts/build-web.mjs --check`：`web-build --check: OK (web/dist)`（先跑了一次写盘；
  注意构建器**没有** `--write` 参数，写盘 = 不带参数直接跑）
- `bash scripts/gate.sh --fast`：`PASS（mode=fast FAIL=0 SKIP=0）`（15 项全绿）

## 漂移（非本 lane 文件域，未改）

`test/web-ui.mjs` 里既有的「hide_empty 过滤在 total 之前（total 与列表同口径）」现在红：
S1F lane 未提交的 `src/server.mjs` 把尾部改成了 `total: matched.length`（`q` 过滤），
而该断言还要求 `total: visible.length`。HEAD 版本的 `src/server.mjs` 里这条是绿的，故属 S1F 的
改动与既有断言的口径差，归 S1F / 父会话收尾时同步（本 lane 不动 `src/**`）。

## 已知债务

- `web/dist/` 在 `.gitignore` 里（`.gitignore:6`），任务书说「dist 可提交」但实际被忽略；
  本 lane 已重建 `web/dist` 且 `--check` 干净，未改 `.gitignore`。
- `renderHistoryMore` 在 `#history-more` 缺失时提前 return，此时不会刷新 `#jump-row`（HTML 里该节点恒在）。
