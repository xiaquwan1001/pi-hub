# WT 顶栏瘦身（web）：分叉/回滚搬到「每轮末尾」，导出/分享收进 ⋮

用户原话（2026-12-13 16:46，截图 `Screenshot 2026-12-13 16-44-36.png`）：
「把顶栏重复的按钮移除，比如分叉回滚——他们应该只在每一个调用的末尾出现，更加直观且客户端统一。
并且顶栏的导出/分享语义功能重复，建议收起到三个点的拓展功能。」

文件域：`web/index.html`、`web/style.css`、`web/actions.js`、`web/app.js`、`web/messages.js`、
`test/web-ui.mjs` + 本报告。（`web/panels.js` 在本 lane 域内但无需改动 —— ⋮ 里的「检查更新 / 设置」
沿用 panels.js 既有接线。）未改 `web/{state,composer,sessions,net}.js`、未改 `src/**`、`scripts/gate.sh`、
`CHANGELOG`、`package.json`；未 commit/push。

## 1. 改动前后键清单

### 顶栏会话操作条 `#session-actions`（对齐安卓「会话页顶部动作」）

| | 改前 | 改后 |
|---|---|---|
| 1 | ⑂ 分叉 `#act-fork` | ◱ 压缩 `#act-compact` |
| 2 | ↺ 回滚 `#act-rewind` | ◔ 用量 `#act-usage` |
| 3 | ◱ 压缩 `#act-compact` | 活跃会话徽标 `#live-slot` |
| 4 | ↧ 导出 `#act-export` | 子代理徽标 `#agent-slot` |
| 5 | ⇪ 分享 `#act-share` | |
| 6 | ◔ 用量 `#act-usage` | |
| 7 | 活跃会话徽标 `#live-slot` | |
| 8 | 子代理徽标 `#agent-slot` | |

只留**本会话级**的键：分叉/回滚是「某一轮」的动作（搬去每轮末尾），导出/分享是低频且语义重叠（收进 ⋮）。

### ⋮ 菜单 `#menu`

改前 6 项：重命名会话 / 收起全部过程 / 检查更新 / 设置 / 删除会话 / 退出登录。
改后 7 项：重命名会话 / **导出 / 分享 HTML**（`#btn-export`，新增）/ 收起全部过程 / 检查更新 / 设置 / 删除会话 / 退出登录。

`#btn-export` 一条入口承载两个语义：`shareSession()` = 导出 HTML → 支持 Web Share 就弹系统分享 →
否则下载（与安卓 H2「导出 HTML → 系统分享，不支持就下载」同口径）。**不再有** `#btn-share` 这类第二颗重复键。

### 每轮回答末尾操作条 `.turn-actions`（`web/messages.js#TURN_ACTION_DEFS`）

改前顺序：复制 / 朗读 / 分叉 / 回滚 / 用量。
改后顺序（对齐安卓 `TurnActions.kt#ReplyQuickActions`）：**复制 / 朗读 / 用量 / 分叉 / 回滚**。
宿主 = `model.js#turnTails` 选出的一轮内最后一条**定稿** assistant（该条还在流式 ⇒ 整轮不挂；
空会话 ⇒ 不挂）。显示条件：`copy`/`speak` 无正文时隐藏、`usage` 无 usage 时隐藏、
**`fork`/`rewind` 本轮没有 user 消息时隐藏**（新增，对齐安卓 `canFork` / `rollbackEntryId`）。
空轮（abort）文案 `回滚` → `撤回本轮`（既有行为，未动）。

### 与安卓逐条对照

| 安卓 `ReplyQuickActions`（每轮末尾） | web `.turn-actions`（本 lane 后） | 备注 |
|---|---|---|
| 复制 | 复制 | 一致 |
| 转发（`onForward`，可选） | — | web 没有「转发单轮」能力（会话级分享在 ⋮ / 抽屉行 ⋮），不新增功能 |
| 朗读 / 停止朗读 | 朗读 / 停止 | 一致（`state.speakingItem` 同口径） |
| 用量统计 | 用量 | 一致（web 无 usage 时隐藏，安卓常显但点了也只报本轮） |
| 分叉会话（`canFork`） | 分叉 | 条件对齐：本轮无 user ⇒ 隐藏 |
| 回滚编辑 | 回滚（空轮=撤回本轮） | 安卓弹 `RollbackEditDialog`；web 走 fork + 原文回填输入框（既有链路） |

## 2. 机检判据（`test/web-ui.mjs`）

新增 `wtChecks({html, css, actions, messages})` 一组 11 条断言（可接受任意一份源文本，`--selftest`
换成旧形状源再跑同一组）：

1. 顶栏会话条只剩本会话级两键（`barIds == [act-compact, act-usage]`）
2. 顶栏会话条不再常驻分叉/回滚（HTML 切片 + `actions.js` 里都不再有 `$("act-fork"/"act-rewind")` 接线）
3. 顶栏会话条不再有导出/分享键（同上，`act-export` / `act-share`）
4. 导出/分享收敛为 ⋮ 里**一条**入口（`menuIds` 里 export|share 只有 `btn-export`，文案 `导出 / 分享 HTML`）
5. 这条入口接在 `shareSession`（HTML → Web Share → 降级下载）
6. 每轮末尾有操作条且五键齐全（`copy/speak/usage/fork/rewind`，正好 5 条）
7. 键序与安卓同表（`copy,speak,usage,fork,rewind`）
8. 操作行挂在回答元素尾部（`row.className = "turn-actions"` + `item.el.append(row)` + 宿主由
   `turnTails(state.items, { streaming: state.streaming })` 算）
9. 分叉/回滚只在本轮有 user 消息时出现（`fork.hidden = !tail.user` / `rewind.hidden = !tail.user`）
10. CSS 保留 `.turn-actions` / `.turn-actions button`
11. 能力没丢：抽屉会话行 ⋮ 仍有分叉/导出/分享且都接线（只是不在顶栏）

同时按新形状重写了既有 5 条过时断言（它们钉的是用户这次要求**改掉**的旧形状）：
「会话操作条 6 个直达键」→「只留 2 个会话级键」、「直达键全部接线」→「两个会话级键都接线」、
「⋯ 菜单不再重复分叉/导出/分享/压缩/用量」→ 去掉导出/分享（现在就在 ⋮）、
「⋯ 菜单正好 6 个按钮」→ **7**、「直达条 6 项仍是高频动作的唯一入口」→「只留会话级两项」；
删掉 1 条与新口径直接矛盾的「分享入口在直达条（act-share）」。

## 3. 读数

```
$ node test/web-ui.mjs              → PASS 482 条，WEB-UI: OK（rc=0）
$ node test/web-ui.mjs --selftest   → 21 条 SELFTEST 全 PASS，WEB-UI: OK（rc=0）
                                      其中 WT 新增 12 条阴性控制（11 条断言 + 分叉/回滚接线两条）
$ node test/markdown.mjs            → MARKDOWN: OK（rc=0）
$ node test/web-compose.mjs         → WEB-COMPOSE: OK（rc=0）
$ node test/check-syntax.mjs        → check-syntax: 149/149 files ok
$ node scripts/build-web.mjs        → web-build: 32 files, version 3f9a9ee0b8ca6e41 -> web/dist
$ node scripts/build-web.mjs --check→ web-build --check: OK (web/dist)
$ bash scripts/gate.sh --fast       → PASS（mode=fast FAIL=0 SKIP=0，17 步全绿）
```

阴性控制明细（`--selftest`，每条都是「改回旧形状 ⇒ 目标断言必红」，替换未命中源码也判 FAIL）：

| 控制 | 旧形状 | 读数 |
|---|---|---|
| WT 顶栏会话条只剩本会话级两键 | 把 `#act-fork` 塞回会话条 | PASS（必红） |
| WT 不再常驻分叉/回滚（HTML） | 把 `#act-rewind` 塞回会话条 | PASS（必红） |
| WT 不再常驻分叉/回滚（actions.js） | 恢复 `$("act-fork").addEventListener` | PASS（必红） |
| WT 顶栏会话条不再有导出/分享键 | 把 `#act-share` 塞回会话条 | PASS（必红） |
| WT 导出/分享收敛为 ⋮ 里一条入口 | 从 ⋮ 删掉 `#btn-export` | PASS（必红） |
| WT 这条入口接在 shareSession | 把 `$("btn-export")` 改成 `$("btn-export-legacy")` | PASS（必红） |
| WT 五键 | 从 `TURN_ACTION_DEFS` 删掉 `rewind` | PASS（必红） |
| WT 键序与安卓同表 | usage 与 fork 对调 | PASS（必红） |
| WT 操作行挂在回答元素尾部 | `streaming: state.streaming` → `streaming: false` | PASS（必红） |
| WT 分叉/回滚只在本轮有 user 时才出现 | `fork.hidden = !tail.user` → `false` | PASS（必红） |
| WT CSS 保留每轮操作条样式 | `.turn-actions {` → `.turn-actions-legacy {` | PASS（必红） |
| WT 抽屉会话行 ⋮ 仍保留分叉/导出/分享 | 删掉 `#btn-session-fork` | PASS（必红） |

## 4. 已知债务 / 给父会话

1. `web/dialogs.js#rewindLastTurn` 现在**没有调用方**了（顶栏那颗「回滚」是它唯一入口）。dialogs.js 不在
   本 lane 文件域，函数体与 `export` 保留原样，只在 `web/actions.js#link()` 与 `web/app.js#linkModules()`
   里撤掉了这条注入。建议父会话下一轮（WG 或收尾轮）顺手删掉这个死导出。
2. `#act-compact` / `#act-usage` 留在会话条（用户第 3 点：只搬「真正的全局键」）。但注意 WG lane 要把
   「活跃会话数/上限」「检查更新」搬去全局设置 —— 搬完后 `#session-actions` 只剩「压缩 / 用量」两键 +
   `#agent-slot`，届时本 lane 的「正好两键」断言需要 WG 一并复核（WG 改前先看本报告 §2-1）。
3. 未做真浏览器截图取证（本 lane 判据全是静态不变量 + 既有纯函数单测）；如需视觉确认，父会话可在
   收尾轮用临时 `PI_HUB_CONFIG_DIR` + 随机端口跑一次 `test/web-render.mjs`。
4. `web/dist` 已按新源重建（`--check` 干净）；dist 不入 git，无额外提交面。
