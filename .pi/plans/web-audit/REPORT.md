# 网页版审计 + UI 调整（pi-hub/web） — 2026-12-05

> 需求来源：用户在桌面浏览器实测网页版，报 5 条 UI 缺陷（md 表格没线、思考块没有展开标识且与 bash 之间多一个空行、
> bash 卡片不能展开也没有耗时、仓库右上角没有新建会话入口、抽屉左下新建条目挤占历史列表）。
> 本批 = 一轮**只读审计**（把同类问题一次找齐）+ 修复 + 机检门禁，全部落在 `pi-hub/`（安卓端不动）。

## 一、审计范围与方法

| 面 | 做法 | 结论口径 |
|---|---|---|
| 渲染层 | 读 `web/app.js`（markdown 渲染 / 折叠块 / 工具卡）、`web/style.css` 全部相关段落 | 用户报的现象能不能指回某条规则/某段代码 |
| 数据层 | 对照真会话文件（`~/.pi/agent/sessions/**/*.jsonl`）与 `/v1/sessions/:id/history` 的返回形状 | 客户端拿到的字段够不够画出「耗时/输出」 |
| 交互层 | 走 `web/index.html` 的抽屉/顶栏结构与 `wire()` 绑定 | 入口是否存在、是否挤占空间 |
| 回归面 | 既有 `hub-gaps` gate（A1/A2/A3 + 各 lane 自测） | 改动不许把其它 lane 判红 |

## 二、发现与处置

| # | 现象 | 根因（可指回代码） | 处置 | 等级 |
|---|---|---|---|---|
| 1 | md 表格没有表格线，纯文本糊在一起 | `.md table` 只有 `margin`，全仓没有 `th/td` 边框、padding、表头底色规则；宽表也没有横向滚动容器 | 加 `.md .table-wrap`（横向滚动）+ `border-collapse` + `th/td` 1px 边框 + 表头底色 + 奇偶行；渲染器补 `:---:`/`---:` 对齐 | P0 |
| 2 | 「思考过程」没有展开标识按钮 | `summary` 被 `list-style: none` + `::-webkit-details-marker { display:none }` 关掉默认三角，又没补替代指示器 | `summary::before` 画 `▸`，`[open]` 旋转 90°；右侧加「N 字 / 思考中…」提示 | P0 |
| 3 | 思考块与 bash 卡片之间多一个空行/空框 | 助手正文为空时仍渲染 `.bubble`（有底色+边框），空框就夹在两者之间；思考正文为空时 `thinking-block` 也不隐藏 | `.bubble:empty{display:none}` + JS 侧 `hidden`；思考正文为空整块不画 | P0 |
| 4 | bash 卡片没法展开具体内容，只有「完成」、没有耗时 | ① `readHistory()` 不带 `toolName/isError`，网页端 `historyToItems()` **整行丢弃** `role:"toolResult"` ⇒ 重开会话后卡片既无输出也无 `durationMs`；② 卡片正文只有一个 `<pre>`，展开内容为空时等于白板；③ 状态文案用 `Math.round(ms)+"ms"`，几千毫秒时不好读 | 服务端（`sessions-index.readHistory` / `server.normalizeMessages`）补 `toolName/isError`；`web/model.js` 按 `toolCallId` 把 toolResult 并回卡片；正文拆「参数 / 输出」两段；耗时统一 `formatDuration`（`320ms`/`2.4s`/`1m05s`），运行中显示已跑时长 | P0 |
| 5 | 同一仓库右上角没有新建会话快捷按钮 | 顶栏只有 ☰ / 标题 / 连接点 / ⋯；抽屉里唯一入口是底部那张常驻表单 | 顶栏加 `＋`（预填当前会话 cwd）；每个工作区分组标题右侧加 `＋`（预填该组 cwd） | P1 |
| 6 | 左下「新建会话」几个条目挤占历史浏览窗口 | `.new-session` 是抽屉里常驻的表单（cwd + 模型 + 按钮 + 错误行） | 改成默认收起的折叠块（`btn-new-session-toggle` + `hidden` 表单），点开才占位；列表重新拿回全部高度 | P1 |
| 7 | 程序化展开会被当成「用户手动展开」，之后永远收不起来 | `details.open = x` 也会派发 `toggle`，而 `toggle` 监听器把它记成 `dataset.touched=1` | 新增 `setDetailsOpen()` 打 `dataset.auto` 标记，监听器见到标记只清标记不记 touched | P1（顺手修） |
| 8 | 工具卡流式期间每帧重建正文会丢滚动位置 | 每帧 `pre.textContent = ...` | `renderToolBody()` 用内容签名（`dataset.sig`）比较，变了才重建 | P2 |
| 9 | 历史消息里的 `role:"toolResult"` 行在服务端已被安卓端消费，网页端却丢 | 两端解析口径不一致 | 本批对齐：网页端也并回卡片（同一个 `/history` 形状服务两个客户端，字段只增不改） | P1 |

### 明确没做（记账，不在本批）

- 服务端 `previewText()` 仍按 **2000 字符**截断工具输出：展开后看到的是前 2000 字，要全量得另加 `/v1/tool-output` 类路由（涉及存储，另开批次）。
- markdown 仍不支持嵌套列表 / setext 标题 / 表格内的行内换行（`<br>`）：属渲染器能力缺口，不影响本批 5 条。
- 视觉核对用的是**静态夹具**（真实 `style.css` + 真实 `markdown.js` 输出），不是整页 SPA 真机截图（登录态需要 hub 在跑 + cookie）。

## 三、改动清单

| 文件 | 改动 |
|---|---|
| `web/markdown.js`（新） | 从 `app.js` 抽出的渲染器（无 DOM 依赖，可在 node 单测）；表格加 `.table-wrap` 与对齐 class |
| `web/model.js`（新） | 纯数据层：`formatDuration` / `toolStateText` / `toolInputText` / `historyToItems`（toolResult 按 `toolCallId` 并回） |
| `web/app.js` | 引用上面两个模块；折叠指示器与「N 字」提示；空气泡/空思考块隐藏；工具卡分段正文+签名去抖；`＋` 入口；抽屉表单开合；`setDetailsOpen` |
| `web/style.css` | 表格线/表头/滚动容器；`summary::before` 指示器；`.bubble:empty`；`.tool-section`；`.group-title .group-new`；`.drawer-foot` / `.new-session-toggle` |
| `web/index.html` | 顶栏 `#btn-new`；抽屉底部改折叠块（`#btn-new-session-toggle` + 默认 `hidden` 的表单） |
| `src/static.mjs` | 白名单加 `/markdown.js`、`/model.js`（仍无目录列举、未知路径 404） |
| `src/sessions-index.mjs`、`src/server.mjs` | `readHistory` / `normalizeMessages` 给 toolResult 行补 `toolName`、`isError`（与安卓端口径一致，字段只增） |
| `test/markdown.mjs`（新） | 表格结构/对齐/转义/代码块优先/表格后接正文 |
| `test/web-model.mjs`（新） | 时长格式、状态文案（完成/失败/运行中/排队）、参数文本、toolResult 并回、孤立结果行丢弃、旧 `role:"tool"` 兼容 |
| `test/web-ui.mjs`（新） | 静态不变量：表格边框规则、`▸` 指示器、`.bubble:empty`、工具卡分段、顶栏/分组 `＋`、表单默认收起、静态路由只放行新模块 |
| `test/history-tools.mjs`（新） | 真会话文件形状 → `readHistory` 与 `GET /v1/sessions/:id/history` 都带出 toolResult 全字段 |
| `.pi/plans/hub-gaps/gate.sh` | 新 lane `webui`（白名单 + 4 个自测），并入 `--all` |
| `README.md` | 网页界面一节补「新建会话入口 / 折叠块 / 表格 / 模块切分 / 静态资源白名单」 |

## 四、验收（可复跑）

```bash
# 1) 本批 lane（4 个自测 + A1/A2/A3）
bash .pi/plans/hub-gaps/gate.sh --lane webui          # → RESULT: PASS
# 2) 全量（含 session/registry/server/ui/net/pubproxy/web）
bash .pi/plans/hub-gaps/gate.sh --all                 # → fails=0 skips=0 RESULT: PASS
# 3) 语法
node test/check-syntax.mjs                            # → 51/51 files ok
# 4) 视觉快照（真实 style.css + 真实 markdown 输出）
bash .pi/plans/web-audit/shots/shoot.sh               # → shots/webui-messages.png、shots/webui-drawer.png
```

实测结果（2026-12-05 23:5x）：

- `gate.sh --lane webui` → `fails=0 skips=0 RESULT: PASS`（markdown 17 项 / web-model 26 项 / web-ui 28 项 / history-tools 11 项）
- `gate.sh --all` → 全部 PASS（含 session/registry/server/ui/net/pubproxy/web/webui）
- `node test/check-syntax.mjs` → `51/51 files ok`
- 快照：`shots/webui-messages.png` 表格有线且表头深色、思考块 `▸` + `128 字`、bash 卡 `▾` + `完成 · 2.4s` + 参数/输出两段、空助手轮次不留空框；
  `shots/webui-drawer.png` 顶栏 `＋`、分组标题右侧 `＋`、底部「＋ 新建会话」收起、历史列表吃满高度。

## 五、已知限制 / 后续

1. 视觉核对是静态夹具，未跑整页 SPA（需要 hub + cookie）；真机浏览器回归建议随下一版发布一起做一次。
2. 工具输出 2000 字符截断（见「明确没做」），要全量输出需新路由。
3. 安卓端不读 toolResult 的 `durationMs`（它自己有 `elapsedMs` 口径）：本批字段是新增的，安卓不用改也不会坏。
