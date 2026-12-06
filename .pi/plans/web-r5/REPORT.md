# REPORT: 网页端 UI 第五轮（W1 lane / webui） — 2026-12-06

lane 边界内的改动 + 证据 + 未做项记账。契约与验收口径见 `PLAN.md`，参考端差分见 `DSH-DIFF.md`。
本 lane 未 `git commit`、未 stage，未碰 `pi-hub-android/`（`git status` 可核）。

## 1. 三条缺陷的根因复验（先复验再改）

| # | PLAN 给的根因 | 复验结论 | 复验命令/证据 |
|---|---|---|---|
| 1 | `src/sessions-index.mjs:165` 读 `b.args`，pi 落盘键是 `arguments` | **成立，且同一根因还在 `src/server.mjs` 的 `normalizeMessages`（live 会话的 `get_messages` RPC 也用 `arguments`：`pi-ai/dist/types.d.ts:288-296` `ToolCall.arguments`）。** 另核实时事件路径：`tool_execution_start.args` 是真有 `args` 键（`pi-agent-core/dist/types.d.ts:483-486`）⇒ 实时卡片的参数一直有，坏的只是历史回放/live 历史的 RPC 规整。 | `grep -rho '"arguments"' --include=*.jsonl ~/.pi/agent/sessions \| wc -l` = 227239；直读一条真会话：`{"type":"toolCall",…,"arguments":{…}}` |
| 2 | `/v1/sessions` 的 model 是裸 id，option value 是 `provider/id` | **成立。** 实测 `/v1/sessions` 返回 `"model":"ustc-dsf"`，而 `/v1/models` 的 option value 是 `custom.ustc-pool/ustc-dsf`。**再加一条 PLAN 没写的**：非 live 会话根本没有 `ready` 帧（`ready` 只在 spawn 后进 SSE 缓冲，客户端首连拿不到）⇒ 打开历史会话时 `applySession()` 从没被调用过，光修匹配还不够。 | `curl -H "authorization: Bearer …" /v1/sessions?limit=3`、`/v1/models`；`src/server.mjs:718-723`（`/events` 走 `requireLive`） |
| 3 | `style.css` ≥900px 段强制常驻并藏掉开关 | **成立。** `@media (min-width:900px)` 里 `.drawer,.drawer[hidden]{display:flex!important}` + `#btn-drawer,#btn-drawer-close{display:none}`。 | 旧 `web/style.css` 该段（本次改动已替换） |

## 2. 改了什么（file:line 是改动后行号）

**缺陷 1（参数消失）**

- `src/sessions-index.mjs:169`：`args: b.arguments ?? b.args ?? null`（历史文件路径）。
- `src/server.mjs:195`：同上（live `get_messages` 的 `normalizeMessages`），保证「历史 = 实时」同口径。
- 契约只增不改：`/history` 与 `/v1/sessions*` 字段形状没变，`toolCalls[].args` 从 `null` 变成真实对象。

**缺陷 2（模型占位空）**

- `web/model.js:47-83`：新增 `modelIdPart()` / `modelValueCandidates()` / `matchModelValue()`（纯函数，可单测）。
- `web/app.js:923-944`：`selectSessionModel()` 取代旧的 `selectIfPresent`/`modelValueOf`；匹配不上时补一条 `xxx（不在列表）` 选项（不再停在「模型…」）。
- `web/app.js:980`：`loadThinking()` 里 `applySession(info.state)` —— 用 `/state`（**不 spawn**）补模型/工作区展示；`web/app.js:912` 的 `applySession` 仍走同一条路。

**缺陷 3（侧栏收不起来）**

- `web/style.css:1088-1160`：桌面段改为 `body.sidebar-collapsed` 驱动（`.drawer` 与 `.drawer[hidden]` 一起 `display:none`、`.app{left:0}`、`.toast{left:50%}`），并删掉「桌面隐藏 `#btn-drawer/#btn-drawer-close`」那条；窄屏规则一行未动。
- `web/app.js:23,49,1217-1240,1287-1288,1407-1408,1431-1435`：`STORE_KEYS.sidebarCollapsed`（localStorage `pihub.sidebarCollapsed`）、`applySidebarCollapsed()` / `setSidebarCollapsed()` / `toggleSidebar()`；顶栏 ☰ 与侧栏 ✕ 都是开合入口，另加 Ctrl/⌘+B；`showApp()` 回放折叠态。
- `web/index.html` 未改（☰ 与 ✕ 已存在，只是以前被桌面 CSS 藏掉）。

**测试（新增断言）**

- `test/history-tools.mjs`：`toolCalls[0].args` 来自 `arguments` 键（非 null）、旧 `args` 键仍兼容、HTTP `/history` 透出 `toolCalls[].args`。
- `test/web-model.mjs`：`modelValueCandidates` / `matchModelValue` 7 条（裸 id 按 id 部分命中、对象精确命中、列表外返回 null、空模型不误命中）。
- `test/web-ui.mjs`：折叠相关 9 条静态不变量（`test/web-ui.mjs:71-86`：折叠让位、主区归 0、桌面不再藏按钮、只在 ≥900px 生效、☰ 绑 `toggleSidebar`、localStorage 键、刷新回放、body class、Ctrl+⌘+B）、模型相关 3 条（`:88-91`）。

## 3. 实测数字与证据

| 项 | 数字/结论 | 证据 |
|---|---|---|
| 真会话 toolCalls 参数 | 会话 `01a248fb-e300-7090-9fbe-2af0e3fa6d35`：62 条消息、34 个 toolCall、**null args = 0** | `curl 127.0.0.1:6799/v1/sessions/<id>/history` → `/tmp/hist.json`，python 统计 |
| 修复前同会话 | `toolCalls[].args` 全为 `null`（改前代码） | 回滚实验：把该行改回 `b.args` ⇒ `HISTORY-TOOLS: FAIL (2)`（见 §4） |
| 网页模型选择器 | 打开历史会话后 `#model-select`.value = `custom.ustc-pool/ustc-dsf`，显示 `ustc-dsf (deepseek-flash)` | 无头 Firefox 实测 `/tmp/pi-hub-web-r5/01-session-open.png` + `drive.py` 输出 `state after open` |
| 工具卡展开 | 首卡 `heads = ["参数","输出"]`，参数段是真实 `write` 内容（path/content） | `/tmp/pi-hub-web-r5/05-tool-card-expanded.png`；`drive2.py` 输出 `expanded card` |
| 侧栏折叠 | `collapsed=true` → `drawerDisplay=none`、`appLeft=0px`、`localStorage=1`；刷新后仍 `collapsed=true`；展开后 `localStorage=0` | `02/03/04-sidebar-*.png` + `drive.py` 三段输出 |
| 窄屏语义不变 | 390×844：关=`drawerDisplay:none`+scrim hidden；开=`display:flex`+`drawer.hidden=false`+scrim 可见 | `/tmp/pi-hub-web-r5/06-narrow-drawer-closed.png`、`07-narrow-drawer-open.png` |

截图目录：`/tmp/pi-hub-web-r5/`（本仓 7 张真 SPA）、`/tmp/dsh-ref/shots/`（参考端 11 张）。
所有 SPA 截图走 `geckodriver` + 无头 Firefox（脚本 `/tmp/pi-hub-web-r5/drive.py`、`drive2.py`），**没有在用户 `:0` 建窗口**；驱动 `/v1` 用的是独立实例 `127.0.0.1:6799 --no-auth`（配置目录 `/tmp/pi-hub-r5-cfg`），没重启用户在跑的 6768 服务。

## 4. 断言「会红」的证据（坏样本各试一次）

```text
# (a) 把 sessions-index 的 args 键改回 b.args
FAIL toolCalls[0].args 取自 arguments 键（不是 null）
FAIL 路由透出 toolCalls[].args（参数段的数据源）
HISTORY-TOOLS: FAIL (2)

# (b) 删掉 matchModelValue 的「按 id 部分匹配」分支
FAIL 裸 id 按 id 部分命中 option
WEB-MODEL: FAIL (1)

# (c) 把 style.css 折叠规则换回旧的「桌面藏按钮」
FAIL 折叠态让侧栏让位（body.sidebar-collapsed）
FAIL 桌面断点不再藏掉开合按钮
FAIL 折叠态只在桌面断点内生效
WEB-UI: FAIL (3)

# (d) 把 ☰ 改回 openDrawer、去掉 /state 补模型
FAIL 顶栏 ☰ 切折叠（不是只开抽屉）
FAIL 打开会话用 /state 补模型（非 live 没有 ready 帧）
WEB-UI: FAIL (2)
```

每次跑完都已从备份还原并用同一命令复跑回绿（`cp /tmp/*.bak` → `node test/*.mjs`）。

## 5. gate 原样输出

`bash .pi/plans/hub-gaps/gate.sh --lane webui`（exit=0）：

```text
[gate] root=/home/xuqianhui/pi-hub-suite/pi-hub lane=webui 2026-12-06T10:05:xx+08:00
[gate] PASS A1 node --check 全部通过
[gate] PASS A2 零第三方依赖
[gate] PASS A3 无白名单外改动
[gate] PASS S[webui] test/markdown.mjs
[gate] PASS S[webui] test/web-model.mjs
[gate] PASS S[webui] test/web-ui.mjs
[gate] PASS S[webui] test/history-tools.mjs
[gate] fails=0 skips=0
[gate] RESULT: PASS
```

`bash .pi/plans/hub-gaps/gate.sh --all`（exit=0）：

```text
[gate] PASS A1 node --check 全部通过
[gate] PASS A2 零第三方依赖
[gate] PASS S[session] test/events-passthrough.mjs
[gate] PASS S[session] test/lock-per-turn.mjs
[gate] PASS S[registry] test/registry-evict.mjs
[gate] PASS S[server] test/smoke.mjs
[gate] PASS S[server] test/cli-serve.mjs
[gate] PASS S[ui] test/ui-bridge.mjs
[gate] PASS S[net] test/net-allow.mjs
[gate] PASS S[pubproxy] test/public-proxy.mjs
[gate] PASS S[web] test/web-routes.mjs
[gate] PASS S[webui] test/markdown.mjs
[gate] PASS S[webui] test/web-model.mjs
[gate] PASS S[webui] test/web-ui.mjs
[gate] PASS S[webui] test/history-tools.mjs
[gate] fails=0 skips=0
[gate] RESULT: PASS
```

`bash .pi/plans/hub-gaps/gate.sh --selftest`（exit=0）：`SELFTEST OK 语法坏必红 / 越界必红 / 缺自测必红 / SELFTEST: OK`。
完整日志留在 `/tmp/gate-webui.log`、`/tmp/gate-all.log`。

## 6. 未做项 / 记账（诚实跳过）

1. **实时事件 `tool_call` 帧的 args 仍是 undefined**：`src/pi-session.mjs:661` 读 `e.toolCall.args`，而 pi 的 `toolcall_end.toolCall` 是 `ToolCall`（键为 `arguments`）。实际不影响显示（紧随其后的 `tool_execution_start` 有正确 `args`），且该文件**不在本 lane 白名单**（属 `session`/`ui` lane），本 lane 未改。留给相应 lane 一行修。
2. **折叠侧栏不做 56px 图标栏**（DSH 有）：本仓侧栏入口都是文字项，改图标栏要重画 6 个入口，超本批范围。
3. **工具卡折叠态不显示参数摘要**（DSH 折叠态就带 summary）：需要 `toolInputText` 的单行摘要，列下一轮。
4. **思考块折叠态只有字数、没有首行预览**（DSH 有）：列下一轮。
5. **回合级 `tok/s`、`Cache hit %` 没有**：要服务端 `/stats` 增字段（安卓端共用契约），不在本批。
6. **消息操作行没有时间戳/反馈按钮**：`ts` 数据已有，加一行 UI 成本低，列下一轮。
7. 所有 SPA 截图来自 `127.0.0.1:6799`（同代码的临时实例），不是用户正在跑的 6768 实例；未重启用户服务。
