# DSH 差分台账（web-r5 / W1）

参考端：DeepSeek Harness `0.2.2-rc.5`（`npx -y @deepseek-ai/dsh web --no-open`，`http://127.0.0.1:3080`）。
包与源码在 `~/.npm/_npx/1e7f6d9597241db0/node_modules/@deepseek-ai/`（下称 `dsh-*`），**未装进本仓**（本仓 `npm ls` 仍为空，gate A2 零依赖通过）。
截图在 `/tmp/dsh-ref/shots/`；本仓截图在 `/tmp/pi-hub-web-r5/`。

标注口径（禁编造）：

- **实测**=真 SPA 打开、真会话里点出来的（截图可查）。
- **读码**=只依据包内 React/TS 源码行；没有对应截图。
- **SKIP**=既没实测也没读到源码（写明原因）。

采集方式：无头 Firefox + geckodriver（`/tmp/pi-hub-web-r5/dsh_probe*.py`、`dsh_session.py`，全部 `timeout -k`），
没有在用户 `:0` 建可见窗口。DSH 的既有会话（`检查一下本地路由和代理` 等）是用户自己的历史，**只读**未触发任何新回合/新花费。

## 总表

| # | 面 | 参考行为（截图 + 源码） | 本仓现状 | 差异 | 处置 |
|---|---|---|---|---|---|
| 1 | 侧栏折叠 | 展开：`/tmp/dsh-ref/shots/01-entry.png`；折叠：`03-sidebar-collapsed.png`（剩 56px 图标栏，logo/Plugins/More 仍在，切换按钮留在侧栏右上角）。源码：`dsh-client-ui-sidebar/src/client/SidebarRoot.tsx:284-302`（`data-sidebar-toggle` + `aria-label` 随 `collapsed` 变「收起/展开」）、`dsh-client-ui-layout/src/client/stores.ts:109-113`（`toggleSidebar`：宽屏 `sidebar = 0 : SIDEBAR_DEFAULT`；窄屏只翻 `narrowExpanded`）、`dsh-client-ui-layout/src/client/columns.ts:19,25`（`SIDEBAR_COLLAPSED=56`、`SIDEBAR_AUTO_COLLAPSE=1024`）、`dsh-client-ui-layout/src/client/index.ts:207-213`（Ctrl/⌘+B 快捷键 **实测**：按钮 aria-label = `Collapse sidebar`）。 | R5 之前：`web/style.css` 桌面段 `.drawer, .drawer[hidden]{display:flex!important}` 且 `#btn-drawer,#btn-drawer-close{display:none}` ⇒ 桌面无任何开合入口。R5 之后：顶栏 ☰ / 侧栏头部 ✕ / Ctrl+⌘+B 三入口可折叠，折叠态进 `localStorage["pihub.sidebarCollapsed"]` 跨刷新保持（`web/app.js` `toggleSidebar()`、`applySidebarCollapsed()`；`web/style.css` `body.sidebar-collapsed` 段）。实测：`/tmp/pi-hub-web-r5/02-sidebar-collapsed.png`（侧栏消失、主区 `left:0`）、`03-collapsed-after-reload.png`（刷新后仍折叠）、`04-sidebar-expanded.png`。 | 折叠深度不同：DSH 折叠是**56px 图标栏**（还能一键展开、仍有 New Session/Plugins 入口），本仓折叠是**完全让位**（0px），靠顶栏 ☰ 展开。 | 保留 0px（本仓侧栏里没有「纯图标即可理解」的功能，做图标栏要重画 6 个入口，超出本批范围）。记账：若后续要做，「图标栏 + hover 展开」列下一轮。 |
| 2 | 模型选择器 | `/tmp/dsh-ref/shots/11-model-menu.png`（**实测**）：触发器始终写着当前值 `deepseek-v4.1-flash`，菜单里 `Model  deepseek-v4.1-flash ›`；只有「根本没有当前模型」时才显示 `Select model`（`dsh-client-ui-model-selection/src/client/ModelSelect.tsx:394-400`：`currentChoice?.model.name ?? t('trigger.fallback')`，`locales.ts:17` `trigger.fallback='请选择模型'`；当前值来自服务端下发的 `{provider, model}` 对，`index.ts:61-63,89-91`）。 | `/v1/sessions` 历史行的 `model` 是裸 id（`ustc-dsf`），option value 是 `provider/id` ⇒ 旧代码 `selectIfPresent` 静默不命中，停在「模型…」占位（用户截图 `/home/xuqianhui/.cache/pi-tmp/pi-clipboard-4226f835-*.png`）。R5 后：`web/model.js` `matchModelValue()` 先精确、再按 id 部分匹配；匹配不到时画一条 `ustc-dsf（不在列表）` 项而不是留占位；打开会话时用 `/state`（不 spawn）补会话模型。实测 `01-session-open.png`：`#model-select` = `custom.ustc-pool/ustc-dsf`，显示 `ustc-dsf (deepseek-flash)`。 | 本仓是**原生 `<select>`**（滚动列表），DSH 是自定义下拉 + 搜索 + effort 二段面板；本仓 option 文案来自 `/v1/models` 的 `name`，与 DSH 的 `provider/model` 两段式不同。 | 交互范式已对齐（当前值必须显示）；搜索/effort 面板不做（原生 select 在移动端更稳，且零依赖手写 DOM 的架构不改）。 |
| 3 | 工具卡展开内容 | `/tmp/dsh-ref/shots/09-trajectory.png`（**实测**）：TOOL 行展开后参数 JSON（`{"command":"…"}`）与结果摘要在同一行内可见；`04-session.png` 里 bash 调用渲染成带语言的代码块卡（可复制/跳转）。源码：`dsh-client-ui-tool/src/client/tool/components/ToolRow.tsx:214-216`（`inputRaw`/`outputText`）、`:415-437`（`ioCard`：`row.input` 段 + 分隔 + `row.output` 段）、`toolviews/bash-sample.tsx:130-155`（bash 的命令参数 + 输出两段）、`dsh-client-ui-conversation/src/client/locales.ts:327-328`（`row.input='输入'`、`row.output='输出'`）。 | R5 之前：`src/sessions-index.mjs` 读 `b.args` 而 pi 落盘键是 `arguments` ⇒ `toolCalls[].args` 恒 null ⇒ 展开只有「输出」段（用户截图 `.../pi-clipboard-9ea2b2ed-*.png` 三张卡只有「完成 · Xms」）。R5 后同口径修 `readHistory` 与 `server.mjs normalizeMessages`；实测真会话 62 条消息/34 个 toolCall **全部** `args !== null`（命令：`curl /v1/sessions/01a248fb…/history` + python 统计），截图 `/tmp/pi-hub-web-r5/05-tool-card-expanded.png`（write 卡：参数 JSON 含 path/content + 输出段）。 | 1) 本仓折叠态只写工具名（`bash`），DSH 折叠态就带一句 summary（命令/描述），不展开也能看出干了什么；2) DSH 有按工具的专用卡（bash/read/diff/search/web），本仓只有「参数/输出」两段纯文本；3) DSH 每段有复制按钮。 | 1) 记账：折叠态 summary 需要 `toolInputText` 的单行摘要（低成本，下一轮）；2) 专用卡不做（零依赖手写 DOM 下收益/维护比不划算）；3) `pre` 已支持选中复制，不加按钮。 |
| 4 | 思考块 | **读码**：`dsh-client-ui-chat/src/client/chat/ReasoningRow.tsx:64-79`——折叠态显示**首行摘要**（流式时取「最近完成段落的首行」），展开后渲染完整 Markdown；流式时用 `TextShimmer` 微光。**SKIP（截图）**：该会话的 reasoning 行在当前展示策略下没出现（`04-session.png` 只有正文），没有可点开的目标，不拿源码冒充实测。 | 本仓 `web/app.js` 的 `.thinking-block`：折叠态显示「思考过程 + N 字」（`thinkingHint()`），展开是纯文本 `<pre>`；流式时提示「思考中…」。实测 `01-session-open.png` 多张「思考过程 550 字/886 字…」。 | 折叠态只有字数、没有内容预览；展开是纯文本不是 Markdown（`web/markdown.js` 只用于正文气泡）。 | 记账：折叠态补「首行预览」（复用 `firstLine` 思路，在 `thinkingHint` 里取首行前 N 字）；展开是否走 markdown 待定（思考里常有代码块，评估后再说）。 |
| 5 | 耗时 / 状态文案 | **实测** `04-session.png`：回合级 `Completed` + `Completed in 9m 36s`、底部统计条 `5 turns 106 steps · 100 tok/s · 5.9M tok · Cache hit 98% · 9%`（`StatsPills.tsx`）；**读码**：单条工具行只有状态词，没有耗时——`ToolRow.tsx:150-158` `stateStatus()` 返回 `row.preparing/running/failed/stopped`，`locales.ts:322-325` = 「正在准备调用/运行中/失败/已停止」。 | 本仓单卡是 `完成 · 2ms` / `运行中… 2.5s` / `失败 · 45ms`（`web/model.js` `toolStateText`，R4 加）；回合级有 `ustc-dsf · 2.0s · 100.3k tokens · toolUse` 元信息 + 底栏 `$0.4488` 成本。 | 本仓把耗时就近挂在**每张卡**上（信息更细，但折叠态一行字变长）；DSH 把耗时放回合级、工具行只留状态色。缓存命中率/tok/s 本仓没有。 | 保留本仓口径（用户上一轮明确要「完成 · Xms」）。回合级 `tok/s`、`Cache hit` 记账：需要服务端 stats 增字段（安卓端也吃同一契约），不在本批。 |
| 6 | 消息级操作 | **实测** `04-session.png` 助手消息下方：复制、👍/👎（反馈）、分叉、`Usage 435K tok`、时间戳 `10/17 12:13`（按钮由 `dsh-client-ui-chat/src/client/chat/MessageIconActions.tsx:54-78` 的 copy/branch/clock 提供，usage 走 `StatsPills`）。 | 本仓 `.msg-actions`：`复制 / 分叉 / 用量` 三个文字按钮，hover 才整体提亮（`web/style.css:355-372`），移动端常显 0.85 透明。实测 `01-session-open.png` 未 hover 时看不见操作行。 | 本仓是文字按钮、无时间戳、无反馈按钮；DSH 是图标按钮 + 时钟 + 反馈投票。 | 保留文字按钮（窄屏可点、零图标资源）；「时间戳」记账（`ts` 已有数据，加一行成本低，下一轮）。 |

## 未做 / 边界说明

- 本仓「零第三方依赖 + 手写 DOM」架构未改：没有引入 DSH 的 React 组件、没有加任何打包步骤（`git status` 无 `node_modules`，gate A2 PASS）。
- DSH 的品牌/配色/图标一律不搬（差分只取交互范式）。
- 采集脚本留在 `/tmp/pi-hub-web-r5/*.py`（临时产物，不入仓）；DSH 跑在 `~/.npm/_npx/` 的 npx 缓存里，本仓未被污染。
