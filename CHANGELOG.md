# 变更记录（pi-hub）

## v0.93.24 — 2027-01-03（薄壳抽屉横滑与 attach 回显修复）

> 矩阵行 | 1 | 0.93.24 | 0.93.24 | 2.0.11 |；内嵌协议 1.25.0，协议代仍为 1。安卓薄壳无需重新安装。

- **抽屉手势**：薄壳窄屏把消息区、会话列表与遮罩的 `touch-action` 收敛为 `pan-y`，横向代码和宽表保留自身横滚；代码、表格、子代理、思考条和选区等区域不抢横滑。vivo V2454A 真机实测消息区右滑打开、列表左滑关闭各三轮，短拖回弹、列表/消息纵滑、搜索一击出键盘、按钮打开/返回关闭和长提示限高均通过；全宽遮罩无暴露条、代码 scrollX 与原生选区 ActionMode 仍缺可观测证据，未算通过。
- **消息回显**：attach 转送只按一层 `【pi:mailbox】 ` 前缀匹配仍待确认的本会话气泡，精确匹配优先且保留用户手打前缀；一次事件最多认领一条，同文连发两次仍显示两条。补齐重连回放、历史重画和旧服务端无 `entryId` 的计数去重；响应丢失但已被回显确认时不误删气泡、不回填重发。vivo V2454A 真机单发实时 1 条、同文独立两次 2 条，重开与落盘一致。
- **回归门**：新增 Firefox 真实触摸 `web-drawer-gesture` 并扩展 `web-echo` 行为链；`gate.sh --fast` 纳入 `web-echo` / `web-stream-dup`，`--all` 纳入 `web-drawer-gesture`。

## v0.93.23 — 2027-01-02（薄壳移动端紧凑排版与抽屉手势）

> 矩阵行 | 1 | 0.93.23 | 0.93.23 | 2.0.11 |；内嵌协议 1.25.0，协议代仍为 1。安卓薄壳无需重新安装。

- **抽屉排版**：手机占满宽度，快捷入口、工作区头、分组条与会话行按旧原生密度收紧；工作区头改单网格，活跃转圈不再单独占一行；隐藏常显复制键，搜索框改为点「搜索」后再展开，顶栏工具改无框图标。
- **消息与提醒**：长文案提醒改为贴底全宽 snackbar，不再变成遮住半屏的深色圆球；系统提示、过程组、工具卡与气泡收紧留白和字号，输入条占位不再被挤换行。
- **手势与动效**：薄壳窄屏支持主界面右滑跟手打开抽屉、抽屉或遮罩左滑跟手关闭，松手按 32% 宽度或轻扫速度提交并回弹；toast 入场、列表按压过渡和抽屉跟手均尊重减少动效设置。浏览器直连与桌面布局不变。

## v0.93.22 — 2027-01-02（用户消息拖选与折叠）

> 矩阵行 | 1 | 0.93.22 | 0.93.22 | 2.0.11 |；内嵌协议 1.25.0，协议代仍为 1。安卓薄壳无需重新安装。

- **拖选文字**：在自己发出的长消息上拖选文字，松开鼠标后保留选区，不再误折叠。单击正文仍可折叠或展开。
- **折叠预览**：首行在气泡内垂直居中，不再裁掉字的下半部分。长行末尾显示省略号，展开后恢复原排版。
- **消息内操作**：单击长消息中的链接或代码块复制按钮时，不再同时折叠消息。

## v0.93.21 — 2027-01-02（模型列表跟随 Pi 配置刷新）

> 矩阵行 | 1 | 0.93.21 | 0.93.21 | 2.0.11 |；内嵌协议 1.25.0，协议代仍为 1。安卓薄壳无需重新安装。

- **模型列表**：Pi 的模型或授权配置变更后，Hub 下次读取时重新查询可用模型，不再等满 5 分钟。相同配置的并发查询只启动一次。
- **浏览器与薄壳**：展开模型栏、打开「＋」面板或回到前台时刷新列表。
- **草稿与选择**：刷新不覆盖草稿里的选择和正在切换的模型，失败时沿用上次的列表。

## v0.93.20 — 2027-01-02（会话树分支导航与薄壳移动布局）

> 矩阵行 | 1 | 0.93.20 | 0.93.20 | 2.0.11 |；内嵌协议 1.25.0，协议代仍为 1。安卓薄壳无需重新安装。

- **会话树**：从顶栏或输入 `/tree` 打开，按真实分叉显示连线和分支号。可触控折叠、用方向键跳转、只看提问或标签，一键返回当前节点。预览和当前路径分开显示，确认前不切换分支，保留草稿。
- **移动端**：欢迎页在窄屏自动换行并可纵向滚动；向下滚动会话列表时逐级收起抽屉快捷入口，保留搜索入口。输入框「＋」面板靠右对齐，随软键盘调整可用高度。抽屉等交互增加短过渡，尊重系统减少动效设置。
- **首次连接**：补充 Tailscale 分应用路由排查说明，检查新薄壳包名是否在 VPN 范围内。

## v0.93.19 — 2027-01-01（整合薄壳交互修复与可选远程 sudo 审批工作树；配套安卓 2.0.10）

> 矩阵行 | 1 | 0.93.19 | 0.93.19 | 2.0.10 |；内嵌协议 1.25.0，协议代仍为 1，无契约变更；安卓薄壳 v2.0.10。

- **合入薄壳工作树（fix/shell-slot-sync）**：短按目录/抽屉新建/切换草稿保留已校验空工作区；欢迎页首次打开抽屉显示活跃会话数与上限；活跃会话计数跟随增量帧、重连快照、手动刷新和登出清理，不重填设置或逐帧请求。
- **合入远程 sudo 审批工作树（fix/remote-approval）**：新增默认关闭的可选 `packages/remote-approval` Pi 适配包与 `src/plugin-boundary/approval.mjs` 本机私有审批通道；复用通用 `ui_request`/`ui_notify`（dismiss）和现有端点鉴权，两步确认绑定同一身份与直连传输，支持服务端可选精确命令清单；移除历史 `/bridge` 路由文档面，补齐离线 peer、RPC 与 masked UI 测试。
- **验证**：`node scripts/build-web.mjs`；`bash scripts/gate.sh --fast` 全 PASS；薄壳仓 `v2.0.10`（超时/HTTP/TLS 失败回配置页）已发布签名 APK。

## v0.93.18 — 2027-01-01（web 刷新对账已删会话死行 + 打开 404 自愈）

> 矩阵行 | 1 | 0.93.18 | 0.93.18 | 2.0.9 |；内嵌协议 1.25.0，协议代仍为 1，无契约变更，安卓薄壳仍为 v2.0.9。

- 修复已删除会话（会话文件被删/移走，或本端错过 `session_deleted`）在点 ⟳ 刷新后仍留在抽屉里、点进去报 `历史加载失败：unknown session …`：显式刷新窗口至少覆盖已载入行数，`reconcileRefreshedSessions` 按 `truncated`（全量）或首屏 `updatedAt` 下界剔除工作区仍存在但服务端已不返回的死行，更早翻页窗口不丢。
- 打开会话遇 `404/unknown_session` 时自愈：从抽屉摘掉该死行、回空视图并提示「这个会话已被删除」，不再当加载失败报错；`web-recent-activity` / `web-ui` 锚点与回归同步。

## v0.93.17 — 2026-12-31（F-1 方案 B：6 位配对码 + Keystore 设备令牌换 Web 会话）

> 矩阵行 | 1 | 0.93.17 | 0.93.17 | 2.0.9 |；内嵌协议 1.25.0（web-login 说明与 pair-claim clients 更新），协议代仍为 1，计数仍 95 端点 / 40 事件 / 150 错误码，安卓薄壳仍为 v2.0.9。

- 薄壳 Web 登录页支持 6 位配对码：生成 32B 设备令牌 → `/v1/pair/claim` → 存 Keystore（含设备 ID/名称与 TLS pin 同步）→ `/v1/web/login` 换 HttpOnly Cookie，与 OTP 同口径 operator 权限且不重复要求 TOTP。
- `/v1/web/login` 接受有效未吊销设备令牌换会话；未知/吊销统一 401；boot 无有效 Cookie 时自动以设备令牌恢复登录，吊销或退出登录清本地设备令牌；设置连接详情展示配对设备信息。
- 首次引导/教程/README/AUTH/FIRST-RUN 文案更新为薄壳 Web 登录页 6 位配对码；新增服务端与 Web 测试覆盖配对、自动恢复、吊销与退出清理。

## v0.93.16 — 2026-12-31（FIX-A/B：系统栏跟随生效主题与 UI 对照差异批次）

> 矩阵行 | 1 | 0.93.16 | 0.93.16 | 2.0.9 |；内嵌协议 1.24.0，协议代仍为 1，无契约变更，需安卓薄壳 v2.0.9。

- 显式主题与系统深浅色不一致时，薄壳状态栏/导航栏图标与窗口底色改为跟随 Web 实际生效主题；新增 L3 桥 `setWebTheme`（第 18 个），主题切换实时同步、冷启正确（与薄壳 v2.0.9 配套）。
- 消息/用户长按菜单「选择文本」改回薄壳原始 Markdown 文本选择弹窗，并新增独立「选择本轮」进入轮次多选；修复顶栏标题被首条用户消息覆盖、空闲副行回归与 ⋯ 菜单重复「压缩上下文」。
- ＋面板推理强度改为「关/低/中/高」分段 chips；薄壳抽屉补「开启新对话 / 新建工作区 / 搜索」三行入口与「工作区 N/M」计数；欢迎态补当前工作目录 chip。

## v0.93.15 — 2026-12-31（M1：仅 assistant 内容按报告形态隐藏）

> 矩阵行 | 1 | 0.93.15 | 0.93.15 | 2.0.8 |；内嵌协议 1.24.0，协议代仍为 1，无契约变更，安卓薄壳仍为 v2.0.8。

- 修复用户粘贴的报告形 JSON、`json` 代码块、示例讲解等被按 acceptance 报告形态整块隐藏：`renderMarkdown` 增加调用方角色语义，只有 assistant 正文按报告形态隐藏，user/system 条按普通内容渲染。
- 保留 assistant 与 raw child transcript 的既有隐藏行为及 acceptance 正/阴控。
- 新增 W1 对应回归（`markdown`、`history-tree`、`web-subagent`、`web-ui`），历史读取仍保留原文。

## v0.93.14 — 2026-12-31（A4 归档：移除旧 Compose 工程与旧对拍门）

> 矩阵行 | 1 | 0.93.14 | 0.93.14 | 2.0.8 |；内嵌协议 1.24.0，协议代仍为 1，无契约变更，安卓薄壳仍为 v2.0.8。

- A4 归档：旧原生 Compose `pi-hub-android/app/` 工程及其构建链、旧 UI 意图对拍门（`check-ui-intents`/`check-behavior-intents` 与 intent 表）和旧验证脚本移除；协议生成/校验/兼容门与跨端规范门统一指向薄壳、`protocol-verifier` 与 `legacy-compat`。
- 服务端运行时行为与 Web 无变化；兼容矩阵安卓版本列对齐当前薄壳 2.0.8。
- 发布包内容仅文档与 CHANGELOG 对齐，仍随 `gate.sh --fast`、`gen --check`、`check-compat --selftest`、跨端规范门与薄壳/协议验证模块验证。

## v0.93.13 — 2026-12-31（薄壳内跟随系统深浅色与 A2-12 修复）

> 矩阵行 | 1 | 0.93.13 | 0.93.13 | 0.67.0 |；内嵌协议 1.24.0，协议代仍为 1，无契约变更，需安卓薄壳 v2.0.8。

- 修复华为 P40 Pro（WebView 11.1.2.334）上系统切深色后页面仍停浅色：薄壳新增 `systemTheme()` L3 桥并在系统深浅切换时通知 Web；Web 的「跟随系统」主题在薄壳内优先取原生系统主题，浏览器直连仍用 `prefers-color-scheme`。
- 系统深浅实时切换与冷启后均跟随，浅色/深色系统栏图标与页面底色一致；显式浅色/深色主题仍优先。
- 同步薄壳 L3 清单（17 个桥方法）与静态门检查，新增 `systemTheme` 单元断言。

## v0.93.12 — 2026-12-31（连接状态并入设置、窄侧栏活跃会话气泡收紧）

> 矩阵行 | 1 | 0.93.12 | 0.93.12 | 0.67.0 |；内嵌协议 1.24.0，协议代仍为 1，无契约变更，安卓薄壳无需升级。

- 左上角原独立连接状态点与其详情弹层并入设置面板的「连接状态」分组：保留状态点、连接状态、服务端地址、令牌持有方式与最后错误信息。
- 窄侧边栏工具栏保持一行：活跃会话气泡改为只显示活跃会话数（上限仍在设置面板与提示文案里），并保证最窄侧栏下功能键与气泡不换行。

## v0.93.11 — 2026-12-31（抽屉会话标题键盘访问与菜单焦点归还）

> 矩阵行 | 1 | 0.93.11 | 0.93.11 | 0.67.0 |；内嵌协议 1.24.0，协议代仍为 1，无契约变更，安卓薄壳无需升级。

- 抽屉会话标题改为原生按钮：窄屏抽屉里 Tab 会先聚焦标题，Enter/Space 可打开会话，鼠标和触摸点击行为不变；复制索引、行菜单仍是独立按钮。
- 回答行的复制按钮在键盘 Enter/Space 下产生可信点击并完成复制，新增 Firefox 真实按键回归覆盖鼠标、触摸与多选态。
- 关闭锚定菜单时先把焦点还回锚点，避免隐藏菜单项带着窗口焦点一起丢失；抽屉重画后键盘操作可继续。

## v0.93.10 — 2026-12-31（自动标题取粘贴索引后的本轮追问）

> 矩阵行 | 1 | 0.93.10 | 0.93.10 | 0.67.0 |；内嵌协议 1.24.0，协议代仍为 1，无契约变更，安卓薄壳无需升级。

- 粘贴旧会话索引开新会话并附带追问时，抽屉和顶栏标题改取本轮追问，不再只显示旧索引里已截短的标题（如「插…」「#…」）。
- 首条消息只有索引、没有追问时仍沿用索引标题；再次复制索引也从本轮追问生成新标题。高级搜索的 ID 识别规则不变。

## v0.93.9 — 2026-12-31（修复本轮用量行漏算无正文工具轮）

> 矩阵行 | 1 | 0.93.9 | 0.93.9 | 0.67.0 |；内嵌协议 1.24.0，协议代仍为 1，无契约变更，安卓薄壳无需升级。

- 修复回答下方用量行只显示最后一条有正文消息那次请求、漏掉同一轮里无正文工具调用的问题：现在按整轮汇总输入/输出/缓存/成本/耗时/速率与命中率，上下文取最后一次有效请求，与「这一轮用量」弹层和顶栏用量统计口径一致。
- 纯工具轮（没有正文汇报）也只在轮末挂一行整轮汇总用量；空壳消息仍隐藏，不会给每个工具调用各挂一行孤立用量。

## v0.93.8 — 2026-12-31（修复插件注入提醒的显示顺序）

> 矩阵行 | 1 | 0.93.8 | 0.93.8 | 0.67.0 |；内嵌协议 1.24.0，协议代仍为 1，无契约变更，安卓薄壳无需升级。

- 修复插件注入提醒（如 pi-auto 自动交接提醒）在聊天里总出现在后续工具卡下方的问题。提醒现在作为轮次边界，提醒之后的思考和工具过程组排在提醒下面，与真实发生顺序一致。
- 提醒前后的工具调用不再合并到同一个过程组，避免提醒后的 session_handoff 等工具卡被搬到提醒上方。
- 分享、用量和回滚仍把注入提醒当系统消息处理，既有口径不变。

## v0.93.7 — 2026-12-31（窄屏文本附件预览与回答行转发）

> 矩阵行 | 1 | 0.93.7 | 0.93.7 | 0.67.0 |；内嵌协议 1.24.0，协议代仍为 1，无契约变更，安卓薄壳无需升级。

- 竖屏预览长文件名的文本附件时，下载、关闭等按钮可换行，不再挤到屏幕外。
- 横屏预览避开系统栏，下载和关闭按钮的点击区域也更大。
- 修复安卓薄壳里点回答行「转发」后立即取消选择的问题。点一次选中这一轮，即可生成分享内容。

## v0.93.6 — 2026-12-31（复制索引时分开恢复命令和同一行追问）

> 矩阵行 | 1 | 0.93.6 | 0.93.6 | 0.67.0 |；内嵌协议 1.24.0，协议代仍为 1，无契约变更，安卓薄壳无需升级。

- 把会话索引贴在消息开头，直接在 UUID 后接中文追问，或加空格再问，抽屉和顶栏都能沿用索引标题。
- 再次复制不把旧命令截进标题，只保留当前会话的完整恢复命令。旧摘要里两次截断之间的命令残片也会去掉，不修改原消息。
- 高级搜索仍要求粘贴完整索引、恢复命令或 UUID；带追问的消息不会自动切换到 ID 搜索。

## v0.93.5 — 2026-12-31（连接状态点移到侧栏顶部）

> 矩阵行 | 1 | 0.93.5 | 0.93.5 | 0.67.0 |；内嵌协议 1.24.0，协议代仍为 1，无契约变更，安卓薄壳无需升级。

- 连接状态点从会话顶栏右侧移到左侧固定抽屉上方（搜索框之上），不再与会话动作按钮混排。
- 窄屏浮层抽屉里与搜索框同样让位左上角菜单键；桌面折叠成图标栏时仍在顶部居中显示。
- 点击状态点照旧打开连接状态详情，连接中/已连接/断开配色不变。

## v0.93.4 — 2026-12-31（复制会话索引不再叠加标题标签）

> 矩阵行 | 1 | 0.93.4 | 0.93.4 | 0.67.0 |；内嵌协议 1.24.0，协议代仍为 1，无契约变更，安卓薄壳无需升级。

- 把会话索引贴到新会话开头时，列表和顶栏显示索引里的标题，不显示层层叠加的 `title:`。手动命名和原消息保持原样。
- 再次复制时，先取回标题，再按 12 个汉字宽截取。只写一层标签和当前会话的完整恢复命令，旧命令不再挤进短标题。
- 兼容命令在前的旧索引和换行被折叠的索引。高级搜索仍只从完整索引或恢复命令提取 ID，不截取夹在普通正文里的命令。

## v0.93.3 — 2026-12-31（自动标题按首条用户消息取）

> 矩阵行 | 1 | 0.93.3 | 0.93.3 | 0.67.0 |；内嵌协议 1.24.0，协议代仍为 1，安卓薄壳无需升级。

- 未命名会话用第一条非空 user 消息作标题，不按标签或文案筛选。先收到 kickoff、再收到同一条提醒的会话，列表仍显示各自的任务首行。
- 实时消息、桌面跟随和重新打开会话使用相同的取标题规则。手动名称继续优先，旧会话无需改文件。
- 标题与空会话判定分开：只有系统通知的空闲会话不因有标题而进入重启恢复。标题搜索能匹配首条消息摘要，正文搜索仍跳过系统通知。

## v0.93.2 — 2026-12-31（外部运行会话直接显示生成中/活跃）

> 矩阵行 | 1 | 0.93.2 | 0.93.2 | 0.67.0 |；内嵌协议 1.24.0，协议代仍为 1，无契约变更，安卓薄壳无需升级。

- 非 hub 创建、由桌面 / taskboard headless / peer CLI 拉起的会话，只要 owner 指针活着就按 live 行投影：文件尾未收口轮次显示「生成中」，已收口显示「空闲」，不再显示成不活跃或必须点进去 attach 才变活跃。
- `/v1/sessions`、`?live=1`、`/v1/workspaces.live` 与 `live_sessions` 快照同口径包含外部活跃行；判活对账扫描发现外部轮次收口/进程消失/新外部会话时广播 `session_live`，客户端列表无需点击即可刷新（新外部行自动补拉列表）。
- 复用既有响应字段面（`live`/`status`/`lastStatus`/`liveness`/`pid`），不新增协议字段；只读 owner 指针，不 attach、不 spawn。

## v0.93.1 — 2026-12-31（侧栏窄宽布局与分组气泡两排展示）

> 矩阵行 | 1 | 0.93.1 | 0.93.1 | 0.67.0 |；内嵌协议 1.24.0，协议代仍为 1，无契约变更，安卓薄壳无需升级。

- 修复侧栏拖到最窄时活跃会话数气泡横向溢出：工具栏行允许换行承接气泡，不再顶出抽屉。
- 设置新增「工作区分组气泡」单排/两排展示选项（本地记住偏好）；两排模式换行铺开，最多两排，超出纵向滚动。
- 正文与输入区宽屏左右留白改按主区宽度百分比：收窄侧栏会让正文对称变宽，增大侧栏则对称变窄，不再出现固定上限导致的不对称。

## v0.93.0 — 2026-12-31（浏览会话树、切换分支）

> 矩阵行 | 1 | 0.93.0 | 0.93.0 | 0.67.0 |；内嵌协议 1.24.0，协议代仍为 1，无契约变更，安卓薄壳无需升级。

- 打开已有会话后，点顶栏分支图标或单独输入 `/tree`，可查看当前路径、其他分支和全部节点。支持搜索摘要、标签、工具名和条目 ID。
- 点节点先预览，确认后才切换。选提问回到它之前，选回答从它之后继续。切换不删除其他分支，也不会自动发送消息。
- 生成时可浏览，跳转前会提示停止；只读会话只能浏览。已有草稿不被覆盖，自定义通知在树中只标记位置，不显示或回填正文。

## v0.92.5 — 2026-12-30（复制会话索引时标题在前）

> 矩阵行 | 1 | 0.92.5 | 0.92.5 | 0.67.0 |；内嵌协议 1.24.0，协议代仍为 1，无契约变更，安卓薄壳无需升级。

- 从顶栏或会话列表复制索引时，第一行是 `title:` 和标题，第二行是完整的 `pi --session <id>`。无标题时只复制命令。
- 标题最多保留 12 个汉字的宽度（24 个 ASCII 字符），超长另加省略号，不拆分组合表情。
- 高级搜索可直接粘贴新旧两种索引，按命令中的会话 ID 查找。

## v0.92.4 — 2026-12-30（修复 Windows 下 session-extensions 自检换行匹配）

> 矩阵行 | 1 | 0.92.4 | 0.92.4 | 0.67.0 |；内嵌协议 1.24.0，协议代仍为 1，无契约变更，安卓薄壳无需升级。

- 修复 Windows 以 CRLF 检出时，`session-extensions.mjs --selftest` 找不到多行替换锚点的问题。
- 自检只对临时副本的内容做换行归一化，按 LF 匹配，不改动检出文件。
- 扩展加载行为和原有自检断言不变，服务端与 Web 保持同版本，安卓薄壳无需升级。

## v0.92.3 — 2026-12-30（修复 Windows 显式扩展路径分隔符）

> 矩阵行 | 1 | 0.92.3 | 0.92.3 | 0.67.0 |；内嵌协议 1.24.0，协议代仍为 1，无契约变更，安卓薄壳无需升级。

- 修复 `PI_HUB_EXTENSIONS` 显式路径在 Windows 上按冒号切分把盘符（如 `D:\...`）截断的问题：改用平台路径分隔符（POSIX `:` / Windows `;`），同步测试夹具；Linux/macOS 行为不变。
- 此前 GitHub Actions `windows-latest` 的 `pi-args` 三条断言（`D/p`、`D/r`、显式列表已含 hub 会话树扩展）因此失败，本版修复。

## v0.92.2 — 2026-12-30（自定义消息通知默认纯文本详情）

> 矩阵行 | 1 | 0.92.2 | 0.92.2 | 0.67.0 |；内嵌协议 1.24.0，协议代仍为 1，无契约变更，安卓薄壳无需升级。

- 会话历史、实时与 attach 中符合条件的 `custom_message` 通知默认直接展示纯文本详情；不再把旧兼容渲染拼进正文，不做二次授权或范围选择（D31）。
- 来源校验：仅活动树上的 `custom_message`、真实唯一 ID、严格 `display === true`、合法纯文本/文本块；不返回 `details`、记账 `data` 或内部字段，`get_messages` 回落后不新增展示。
- 旧通道收窄：`/entries` 与 attach 尾读只返回条目摘要，`entry_appended` 不再原样携带正文；历史回退落点与草稿不变，正文按纯文本渲染（不走 Markdown），不扩大搜索/导出/只读子页。

## v0.92.1 — 2026-12-30（自动补充扩展服从宿主配置，子代理边界收敛）

> 矩阵行 | 1 | 0.92.1 | 0.92.1 | 0.67.0 |；内嵌协议 1.24.0，协议代仍为 1，安卓薄壳无需升级。

- 修复 Hub 自动补充 `better-custom-provider` 扩展时忽略宿主 `packages` 过滤的问题：按全局与项目级 `.pi/settings.json` 判定，项目项覆盖全局，`autoload:false` 作为全局项 delta。被排除的包不再补回，未登记包暂留兼容。
- 会话启动把目标 cwd 传入扩展计划，使项目级过滤生效；显式 `PI_HUB_EXTENSIONS` 的路径、顺序与会话级覆盖保持不变，网页版本随服务端同号更新。
- 子代理在线回执/面板字段解码与引导命令编码收拢到插件兼容边界（行为不变），并补齐协议验证器与 legacy-compat 的并行检查门。

## v0.92.0 — 2026-12-30（高级搜索支持会话 ID，统计显示 Pi 轮数）

> 矩阵行 | 1 | 0.92.0 | 0.92.0 | 0.67.0 |；内嵌协议 1.24.0，协议代仍为 1，安卓薄壳无需升级。

- 在「高级搜索」里粘贴完整会话 ID、恢复命令或带标题的会话索引，默认直接按 ID 查找。点结果打开对应会话，不会误跳到引用该 ID 的消息。
- 只记得一部分时可勾选「会话 ID」，输入至少两个字符，大小写不限。只查 ID 不扫描正文，旧会话和超大文件也能查到。普通搜索范围不变。
- 会话用量面板增加「Pi 轮数」，按助手消息数显示。零次也显示，缺失不推算；本轮和单次请求明细不变。

## v0.91.2 — 2026-12-30（轮末标注模型切换）

> 矩阵行 | 1 | 0.91.2 | 0.91.2 | 0.67.0 |；内嵌协议 1.23.0，协议代仍为 1，无契约变更，安卓薄壳无需升级。

- 网页和安卓薄壳在首条有模型记录的答复及每次切换后的首条答复下方显示实际调用的模型。连续使用相同模型时不重复显示，切换顶栏选项不改写历史。
- 按每轮最终答复比较，避免中间工具调用遮掉切换标记。同一轮出现多段正文时，小字只留在最后一段下方。
- 向上加载更早的消息时自动去重，长模型名可在窄屏换行。

## v0.91.1 — 2026-12-30（薄壳登录态立即保存）

> 矩阵行 | 1 | 0.91.1 | 0.91.1 | 0.67.0 |；内嵌协议 1.23.0，协议代仍为 1，无契约变更。

- 修复安卓薄壳登录后立即强停时偶发回到登录页的问题。网页登录成功即通知薄壳保存 WebView Cookie，不再等待健康检查及重试；登出也会立即保存清除后的 Cookie。
- 薄壳在写入或清除 Keystore 登录标记前同步刷新 WebView Cookie，不读取 Cookie 值，不新增桥方法；登录标记与 Cookie 的存储格式不变。
- 更新网页测试对空会话判定和登录标记写入时机的断言。

## v0.91.0 — 2026-12-29（桌面侧栏、旧版 WebView 登录与敏感输入）

> 矩阵行 | 1 | 0.91.0 | 0.91.0 | 0.67.0 |；内嵌协议 1.23.0，协议代仍为 1，安卓同步生成物，薄壳无需升级。

- 桌面宽屏可拖动侧栏边缘调整宽度，支持方向键微调、双击恢复默认，并在本机记住宽度。手机抽屉不变。
- 修复部分旧 WebView 兑换登录码成功后又回到登录页的问题，恢复模型与新会话默认值的加载。
- 扩展明确要求掩码或敏感输入时，只有服务端声明支持才显示密码框；无法确认能力时只允许取消。
- 新建会话按鉴权主体、真实工作目录与请求键去重。首次返回 201，60 秒内命中返回 200 和原会话；同一目录的符号链接不再重复创建，不同目录互不影响。不存在或非目录的路径返回 400。
- 创建会话和投递消息的响应新增 `dedupe` 标志。消息重试仍保留首次的 200 或 202 状态，不重复投递。

## v0.90.1 — 2026-12-29（已读报告不再重复亮绿点）

> 矩阵行 | 1 | 0.90.1 | 0.90.1 | 0.67.0 |；协议代仍为 1，无契约变更，安卓薄壳无需升级。

- 修复已读报告在刷新会话列表或重新连接后又显示未读绿点的问题。列表和实时会话都依据正常完成的助手消息判断报告时间。
- 写入会话元数据、压缩上下文或重复收到轮次结束通知，不再被当成新报告。
- 会话搜索仍按文件修改时间刷新缓存，修改标题后能搜到新名称，不影响已读状态。

## v0.90.0 — 2026-12-29（新会话默认值、抽屉分页与用量统计）

> 矩阵行 | 1 | 0.90.0 | 0.90.0 | 0.67.0 |；协议代仍为 1，新增新会话默认值端点与 `thinkingLevel` 字段、统计新增 `thinkingBlocks`，安卓同步生成物，薄壳无需升级。

- 设置面板新增新会话默认模型与默认思考强度，可分别恢复为跟随 pi；输入栏临时选择优先，已有及续接会话不受影响。`GET /v1/thinking` 回显配置，`POST /v1/settings/session-defaults` 单独保存或清除，`POST /v1/sessions` 接受 `thinkingLevel`。
- 抽屉去掉「加载更早工作区」底栏：滚动到末尾自动加载下一页，首屏不足也会补满；每个工作区按最近活动时间（默认 12 小时）与条数（默认 5 个）预览会话，点「更多」每次展开 5 个，两项偏好均可在设置面板调节。
- 用量统计面板把上下文合并为「已用 tokens / 上下文窗口总量」一行，新增「工具调用/思考总次数」与「用户对话次数」；服务端统计新增 `thinkingBlocks`，安卓旧原生字段表与测试同步。
- 去掉分组条「隐藏未分组」功能键与相关偏好、过滤和空态提示；搜索框为「高级」胶囊预留宽度，占位符不再被截断，出现清空按钮时再让出位置。
- 离线会话改名不再启动会话、占用槽位或触发未读，保留原状态、更新时间与排序；续跑与槽位回收后仍保留新标题，Hub 立即显示，原生日志在下次真正续开时同步。

## v0.89.0 — 2026-12-28（子代理引导、轮次用量和会话自停）

> 矩阵行 | 1 | 0.89.0 | 0.89.0 | 0.67.0 |；协议代仍为 1，子代理列表新增可选动作信息，安卓同步生成物，薄壳无需升级。

- 子代理详情按每个任务的状态显示能否引导，支持切换同级任务。连续点击只发送一次，失败保留输入，返回父会话后保留草稿。命令列表缓存最多 5 分钟，切会话时刷新。
- 用量可按轮次和单次请求查看；回退或中断后刷新上下文。复制会话索引只保留恢复命令和最多 18 字节的标题摘要。
- 抽屉可隐藏未分组工作区。存储空间不足时优先腾出可重建的历史缓存来保存分组偏好。新草稿标题显示工作区名，紧凑顶栏为正文留出更多空间。
- 服务端核对父会话写权、任务归属与引导通道，完整登记子会话索引。拒绝引导时只记录必要审计信息，重启续接提示不再依赖插件命令。
- 会话内工具用自身窄令牌停止本轮时，派发后返回 HTTP 202 表示已受理，避免工具与 RPC 互相等待。最终结果另记审计，其他调用仍等待确认。
- 全局安装时可从 Pi 个人 npm 目录加载信箱与会话写保护契约，修复向桌面会话转发失败的问题；可用 `pi-hub status --doctor` 检查。

## v0.88.0 — 2026-12-28（模型/档位恢复与顶栏运行状态优化）

> 矩阵行 | 1 | 0.88.0 | 0.88.0 | 0.67.0 |；仅网页界面与单测改动，协议和 Android 薄壳不变。

- 恢复已存在会话时，模型与推理强度选择器展示并选中上一轮实际生效值（不为同值折叠成「默认」第一行；不在列表则补当前项），`/state` 与历史并行加载。
- 顶栏标题改为首次用户侧发言摘要（16 字截断），去掉工作路径；副标题展示模型 + 思考档位 + 运行状态。
- 会话运行态点与连接状态点分离：未运行/不活跃显示灰点，仅生成中显示绿点；「未运行」进入顶栏状态，不再占用底部输入框上方提示行。

## v0.87.9 — 2026-12-28（模型与推理选择器显示实际默认值并收成图标按钮）

> 矩阵行 | 1 | 0.87.9 | 0.87.9 | 0.67.0 |；仅网页界面改动，协议和 Android 薄壳不变。

- 模型下拉的「默认」项、顶栏模型展示和图标提示会带上实际默认模型（默认（provider/id））；推理强度首个选项为「默认（当前默认档位）」，选择它即切回全局默认。
- 新会话草稿中选择的推理档位在首次建会话时生效；会话当前档位等于默认档位时选中默认项。
- 浏览器直连时模型与推理强度下拉收成 34px（窄屏 30px）图标按钮，不再占输入条两条宽栏；薄壳面板布局保持不变。

## v0.87.8 — 2026-12-28（F5 后保持分组选中与新建分组可见）

> 矩阵行 | 1 | 0.87.8 | 0.87.8 | 0.67.0 |；仅网页本地偏好，协议和 Android 薄壳不变。

- 修复新建分组后按 F5 刷新回到「未分组」tab 导致新分组内容和选中态看起来消失的问题：新增分组自动切到的新组 tab 现在会落盘到本地偏好，页面重载后保持选中；点击自定义分组 tab 同样记住，删除分组或持久化的 tab 失效时回落到默认。
- 显式刷新按钮（⟳）仍按既有语义复位到默认 tab，便于看到其他分组里 TUI 新开的会话。

## v0.87.7 — 2026-12-28（回退编辑时按用户主动切换的模型发送，整合会话界面改进）

> 矩阵行 | 1 | 0.87.7 | 0.87.7 | 0.67.0 |；协议仅 additive（会话推理档位字段/夹具），Android 薄壳另发 2.0.3。

- 修复回退到历史点位并编辑发送时仍绑定旧会话模型的问题：显式选择的模型跟随当前编辑视图，换会话即清除；先等待模型切换成功，再回退 `/tree`，复核新叶上的主动选择后才发送一次消息，切换失败保留编辑内容且不误发。
- 会话状态/模型显示改进：过期模型回包不覆盖当前视图，同模型不重复下发；首次发送前以真实状态核对模型是否生效；后端同名模型与选择器收起行为更稳。
- 会话索引对冷快照按活动路径/文件尾窗判断；`/model` 支持带斜杠的模型 id；补全会话推理档位协议字段与夹具，并补齐对应回归测试。

## v0.87.6 — 2026-12-28（恢复命令行升级后的自动重启）

> 矩阵行 | 1 | 0.87.6 | 0.87.6 | 0.67.0 |；协议和 Android 薄壳不变。

- 修复已安装 systemd 用户单元时，pi-hub update 装包成功却因冻结限制无法重启的问题。升级后会重启指定单元并核对运行版本，不必开启旧的安装开关。
- 只装包仍可用 --no-restart。前门模式不重启单实例，显式指定 --port 或 --host 不会重启共享服务。
- 从受影响的旧版首次升级到本版时，旧版命令仍负责最后一步；若提示 frozen，手动执行一次 systemctl --user restart pi-hub 即可，无需重复安装。

## v0.87.5 — 2026-12-28（恢复 Web 子代理徽标、面板与只读子会话）

> 矩阵行 | 1 | 0.87.5 | 0.87.5 | 0.67.0 |；协议和 Android 薄壳不变。

- 恢复 Web 顶栏右上角的本会话子代理徽标与清单面板；点条目可打开只读子会话页，并在能力和归属允许时插话（steer）。
- 恢复服务端 `GET /v1/subagents`、`POST /v1/subagents/:runId/steer`、子会话只读索引与活跃子代理 fork 保护，口径与原实现一致；其余去插件化退场项保持不变。

## v0.87.4 — 2026-12-28（恢复分组点击切换，确认首条消息所用模型）

> 矩阵行 | 1 | 0.87.4 | 0.87.4 | 0.67.0 |；协议和 Android 薄壳不变。

- 修复新建工作区分组后切走就点不回来的问题。鼠标单击和触屏轻点都能切组，拖拽排序、长按打开菜单不会误切换。
- 新会话首条消息发送前，服务端核对所选模型是否真正生效；若被默认模型覆盖，先纠正再确认，失败时不投递消息。
- 不同工作区的新草稿分别保留模型选择。已有会话连续切换模型时按顺序生效，切换失败不向旧模型发送，保留输入内容。

## v0.87.3 — 2026-12-28（异步派单后保留父会话）

> 矩阵行 | 1 | 0.87.3 | 0.87.3 | 0.67.0 |；协议和 Android 薄壳不变。

- 修复派出后台子代理后，父会话在首次汇报结束时被当成空闲进程关闭，导致结果不能自动唤醒父会话的问题。
- 兼容扩展报告有后台工作或结果待投递时，会话显示「待唤醒」而不是「生成中」，空闲清理、容量淘汰和空闲自动更新不会中断它。结果处理完且无其他工作时正常释放。
- 保活信号只在宿主内部传递，不产生未读消息。扩展停止续租后租约在 60 秒内到期，显式停止仍然有效。

## v0.87.2 — 2026-12-28（Web 会话切换、队列编辑与输入法修复）

> 矩阵行 | 1 | 0.87.2 | 0.87.2 | 0.67.0 |；协议和 Android 薄壳不变。

- 命令表加载期间切换会话或新会话草稿时，取消原发送，避免消息和命令发到其他会话。
- 上翻或跳到最早时，过期响应不再覆盖当前历史、缓存或加载状态。
- 编辑或撤回排队消息时按原消息定位，避免队列先更新后误取下一条。
- 输入法选词时不触发发送、命令补全或撤回快捷键，正常回车发送与换行不变。

## v0.87.1 — 2026-12-28（P1 边界收口 + 窄令牌通用会话面兼容修复）

> 矩阵行 | 1 | 0.87.1 | 0.87.1 | 0.67.0 |；protocolVersion 仍 1；契约计数 94 端点 / 40 事件 / 150 错误码不变（仅 4 条端点的 `sessionToken` 布尔与摘要说明变化）。

- **会话窄令牌 `PI_HUB_TOKEN` 兼容修复**：0.87.0 删除 `/v1/handoff` 后，窄令牌调用插件主传输的通用会话面被 403 拦下、回退 `/v1/handoff` 又 404（`pi-agent-handoff` hubProvider 不可用 / `pi-peer-agent` 返回 `hub_too_old`）。最小修复 = `src/session-token.mjs` 白名单从死掉的 `GET|POST /v1/handoff` 改为通用会话面：`GET /v1/sessions`（只读探活）/ `POST /v1/sessions`（建/续会话）+ 既有 `POST /v1/sessions/:id/{prompt,abort,lease}`。**不恢复 `/v1/handoff`**（仍 404，未重新引入 per-plugin 路由）。
- **受限探活形状**：会话窄令牌的 `GET /v1/sessions` 在 `src/server.mjs` 直接回最小形状 `{sessions:[],total:0,truncated:false}`（`?live=1` 加 `live:true`），不返回任何会话行、不扫描索引/磁盘，不泄漏其它会话的 cwd/preview/lineage；主令牌/设备令牌/网页 cookie 的列表行为不变。
- **宽面仍禁**：窄令牌继续禁止 `/v1/settings`、`/v1/files*`、`/v1/sessions/:id/export`、`/v1/web/*`、`/v1/pair/{code,pending,approve,deny}`、`/v1/plugins*`、`/v1/commands`、`/v1/sessions/:id/command`（Q4 维持 `sessionToken:false`）及会话详情/删除/历史/SSE 等；不得按主令牌权限整体放开。
- **边界文档收口**：`GET /v1/plugins` 明确为通用 pi 资源只读清单（host 的 settingsPackages/extensions/npmPackages/localPackages、hub 已加载扩展、通用 clientIntegrationPoints），**不是**自研插件能力/权限注册表；owner/owner 指针经 `pi-session-integrity/core` 契约只读、mailbox 经 `pi-mailbox/contract`；`POST /v1/sessions/:id/lease` 明确为通用会话续租端点（非插件能力）。`docs/PLUGIN-BRIDGE.md` / `docs/PROTOCOL.md` / `README.md` 同步；devDependencies 保持宽松 `>=` 下限（`pi-mailbox >=0.18.0`、`pi-session-integrity >=0.12.0`），无运行期依赖。
- **通用命令桥回归**：`test/command-audit.mjs` 补扩展命令列出与原样透传、`GET /v1/commands` 契约 `sessionToken:false` 与窄令牌 403、已删除 per-plugin 路由（`/v1/plugins/{search,install,remove}`、`/v1/subagents*`、`/v1/handoff`、boot 端点、`/v1/sessions/:id/bridge/:reqId`）仍 `404 no_route`、hub 无 per-plugin 专用路由/GUI 的静态断言；`test/session-token.mjs` 补契约 `sessionToken` 断言。
- **契约/生成物/测试**：`packages/protocol/endpoints.json` 的 `sessions-list`/`sessions-create` `sessionToken:true`、已退场 `handoff`/`handoff-capability` `sessionToken:false`，并同步重生成 `packages/web/protocol.generated.js`+`protocol.lock.json`（安卓生成物由生成器对拍）；`scripts/check-protocol.mjs` selftest 坏样本改用 `sessions-list`；新增 `test/session-token.mjs`（白名单正/阴控 + 窄令牌端到端探活/建会话/prompt/abort/lease + 宽面 403 阴控 + 撤销 401）并接入 `scripts/gate.sh --fast`。

## v0.87.0 — 2026-12-27（去插件化：web 移除 per-plugin GUI + 服务端解绑 per-plugin 能力 + mobile-menu-r1 A）

> 矩阵行 | 1 | 0.87.0 | 0.87.0 | 0.67.0 |；protocolVersion 仍 1；契约计数 94 端点 / 40 事件 / 150 错误码（`endpoints.json` 冻结未改）。

- **架构边界解绑（common-layer-boundary）**：hub 只做通用 TUI 等价能力面（`GET /v1/commands` 发现、`POST /v1/sessions/:id/command` 原文透传、`ui_request`（含 `masked`/`sensitive`）/`ui_notify` 事件与回答、事件流），不再定义/承载 per-plugin 能力/权限/形状或 per-plugin GUI；插件能力与失败语义归插件自身。
- **服务端退场**：删除 `sudo-bridge*.mjs` / `bridge/:reqId` / 4 个 bridge env / `extensions/hub-sudo-gate.js`、`boot-config.mjs`（4 个 boot 路由）、`handoff.mjs`（`/v1/handoff`）、`subagent-runs.mjs`（`/v1/subagents*`）、`plugin-boundary/ops.mjs`（`/v1/plugins/{search,install,remove}`）及对应测试；`plugin-boundary` 只余 mailbox/integrity core 契约、env 卫生、attach-relay、只读插件清单。保留通用命令透传、`ui_request(masked/sensitive)` + 掩码答案 TLS/本机传输门（`403 insecure_bridge_transport` fail-closed）、`command-audit`、owner/mailbox、attach-relay、`handoff-lineage`/`handoffs.json` 冻结口径。契约 legacy/stable 条目按冻结保留，`check-protocol` 以 `SERVER_UNBOUND_*`/`WEB_UNBOUND_*` 精确记 WARN，不改 `protocolVersion=1`。
- **web 薄壳退场 per-plugin GUI**：删除 `boot-panel.js`、`bridge-request.js`、`subagent.js`、`model-subagent.js`、`i18n/boot-gui.*.js`、plugin-admin 写 UI；boot/subagent/bridge 事件与面板入口移除；i18n 公共键夹具同步瘦身，`check-i18n` 共享白名单清空。掩码 `ui_request` 密码框保留并继续纳入薄壳 `FLAG_SECURE` 按页防截屏（`shell-secure.js` + `ui-request.js`）；`web-cwd-picker` 门恢复。
- **mobile-menu-r1 A（peer 包）**：会话 ⋯ 菜单收敛为 7 按钮（压缩上下文单入口 + 二次确认，移除压缩前历史/开机指令/复制为新分支/独立回退任意点位入口）；消息/轮次右键菜单改造（复制为新分支、回退到此处、分享合并选择此轮等）；删除 `entries-view.js` 与独立 rewind-picker 弹层（保留 `session-entries.js` 纯契约与 `rewind-points.js`）；安卓薄壳「选择文本」原始 Markdown 弹窗（`select-text.js` + `select-text-modal`）；`mobile-menu.*` i18n 双表。
- **文档/门**：`docs/PLUGIN-BRIDGE.md`、`docs/PROTOCOL.md`、`README.md`、`packages/protocol/fixtures/i18n/common.*.json`、`scripts/platform-boundary-whitelist-server.txt`（20 条）同步；`docs/archive/cross-platform/INTERACTION-SPEC.md` X16/X57/boot 行标注退场并去掉已删文件锚点。
- **验收**：`bash scripts/gate.sh --fast` PASS（FAIL=0 SKIP=0 ADVISORY=1 存量 behavior-intents）；`gate.sh --all` FAIL=0 SKIP=1（smoke 缺 slots 环境前提）；`check-protocol --root .. --strict` PASS（FAIL=0 WARN=53）；`docs/archive/cross-platform/gate.sh --lane spec` PASS（fails=0）。

## v0.86.0 — 2026-12-27（`pi-hub-live-relay` 吸收进 hub + attach relay 默认启用 + 搜索口径统一）

> 矩阵行 | 1 | 0.86.0 | 0.86.0 | 0.67.0 |；protocolVersion 仍 1；契约计数 94 端点 / 40 事件 / 150 错误码。

- **live-relay 吸收（D24）**：`pi-hub-live-relay` 从 `pi-plugins-src` 并入 `packages/live-relay/`（协议/发现/索引/客户端/rewind/扩展/42 例测试随迁）；根 `package.json#pi.extensions` 暴露扩展入口、`files` 随包发行，包内去掉 `pi-plugin-kit` 依赖（本地 `homeDir`/`readJson` 等价实现）。
- **attach relay ingress 默认启用**：`pi-hub serve` 在 POSIX 上默认启动 relay socket（`PI_HUB_ATTACH_RELAY=0/off/false` 可关）；`createHubServer()` 不传 `attachRelay` 仍不 bind（旧测试/调用口径不变）。`docs/PLUGIN-BRIDGE.md` / `docs/PROTOCOL.md` / `README.md` 同步。
- **测试/发布形态**：`gate.sh --fast` 增 `live-relay`（`node --test packages/live-relay/test`，42 例）；`check-pack-install` R1 增 `packages/live-relay` 必需文件断言。
- **旧遗留对齐**：跨端夹具 `search-path.json` 3 条 preview/cwd 简单搜索期望与安卓旧原生 `SessionOrder.searchRowMatches`/`searchRelevance`、夹具快照统一到新 web 简单搜索口径（仅会话名+工作区名称）。
- **验收**：`bash scripts/gate.sh --fast` PASS（FAIL=0 SKIP=0 ADVISORY=1）；`node test/web-parity-fixtures.mjs` PASS。

## v0.85.6 — 2026-12-27（冷启动 prompt 重投 + Web UI 精简/分组拖拽/状态点 + 会话正文搜索 + 会话保活简化）

> 矩阵行 | 1 | 0.85.6 | 0.85.6 | 0.67.0 |；protocolVersion 仍 1；契约计数 94 端点 / 40 事件 / 150 错误码。

- **`POST /v1/sessions/:id/prompt`**：不活跃会话被发言唤醒时，扩展会在 `session_start` 先注入离线消息
  （mailbox pending 认领 / auto_bg 收货），pi 可能已进入 streaming；网页客户端以为空闲未带 `streamingBehavior`，
  pi 以 `Agent is already processing...` 拒绝（发生在入队前、无副作用）。服务端识别该拒绝后按默认 `steer`
  语义补 `streamingBehavior:"steer"` 重投一次并记 `recordQueueUserText(kind=steering)`；其它拒绝仍 409 `prompt_rejected`。
- **测试**：`test/queue-move.mjs` 新增 L10b（busy 拒 → 200 + 重投带 steer）与 L10c（非 busy 拒绝不重投仍 409）。
- **验收**：`node test/queue-move.mjs` QUEUE-MOVE: OK。
- **Web UI 精简与交互**：新建会话/新建分组收成图标按钮与共享选择面板（已有工作区 + 磁盘目录统一，去重合并）；分组排序改标签拖拽（菜单移除上移/下移）；顶栏连接/活跃状态点移到左侧会话标题旁。
- **会话正文搜索**：新增只增端点 `GET /v1/sessions/search`（`scope` 逗号白名单 `title,text,thinking,tool`，缺省 `title,text`；`limit 20/50`；每请求 200 文件/32MB 预算；>64MB 跳过并诚实计数；30 次/分限流 + 全局单飞；服务端内存 LRU 64MB/256 条；游标分页；`truncated` 时 `total` 为下界；三层去重；片段 UTF-16 高亮偏移）；协议计数 94 端点 / 150 错误码，`shared.sessionSearch` 与 `invalid_q`；安卓生成物/夹具/lock 同步。Web 简单搜索只匹配工作区名称 + 会话标题并高亮；新增高级正文搜索面板（scope 表单、片段高亮、`nextCursor` 加载更多、`history?around=` 跳转）。
- **会话保活简化**：退役 `pi-auto-unattended/contract` 判活依赖，改为 hub 本地口径——活跃会话（streaming/compacting/running/thinking/工具执行中）永不回收；收到 `settled`（最终正文完成、idle 且无进行中工具）即 `stop("idle")` 释放并移出 live；无 `settled` 时按 `IDLE_MS` 兜底。协议兼容字段 `parked:false`/`waiting:false`/`expectWakeCount:0`/`autoStatus:"retired"` 保留形状。
- **验收**：`sessions-body-search`、`hub-auto-liveness`、`liveness-reclaim`、`web-search-hits`、`web-search-backfill`、`web-ui`、`web-render`、`protocol`/`check-protocol --selftest`、`gen --check`、`build-web --check` 通过。

## v0.85.5 — 2026-12-27（合并三条 web 修复工作树：子代理状态口径 / 交互抽屉排序冻结 / 文件夹统一选择弹层）

> 矩阵行 | 1 | 0.85.5 | 0.85.5 | 0.67.0 |；protocolVersion 仍 1；契约计数 93 端点 / 40 事件 / 149 错误码。

- **子代理状态徽标复用主会话口径**：`model-status.js#subagentStatusView` 统一走 `sessionBadgeText`（`running`→生成中、`queued`→待唤醒），去掉 alive 绿点误导；`model-subagent.js`/`panels.js`/`subagent.js`/`style.css` 与 `test/web-model.mjs`/`test/web-subagent.mjs` 同步。
- **交互抽屉顺序冻结**：新增 `drawer-order.js`，`interaction` 档组内会话排序冻结到分组切换/工作区展开折叠/排序档切换触发；`rowIsActive`/`orderInteractionGroupRows` 入 `model-status.js`，`drawer.js`/`workspaces.js`/`sessions.js` 接线，测试补 `test/web-model.mjs`/`test/web-recent-activity.mjs`。
- **文件夹选择统一共享弹层**：`cwd-picker.js` 与 `group-dir-picker.js` 合并为同一共享选择弹层，打钩即选且不重复列路径；`group-add-dialog.js`/`index.html`/`style.css` 与 `test/web-cwd-picker.mjs` 等同步。
- **验收**：`bash scripts/gate.sh --fast` FAIL=0（SKIP=1 为本机插件源码仓缺失，ADVISORY=1 既有 behavior-intents 告警）。

## v0.85.4 — 2026-12-27（D22 Phase 1/2A：`/v1/commands` 纯透传 + web 斜杠分流/`ui_notify` 通用处理 + 内置命令 supported 面；消费 protocol 1.22.0 / web 0.85.4 / android 0.67.0）

> 矩阵行 | 1 | 0.85.4 | 0.85.4 | 0.67.0 |；protocolVersion 仍 1；契约计数 93 端点 / 40 事件 / 149 错误码。

- **服务端斜杠命令透传（D22 Phase 1）**：删除 `EXTENSION_SUBCOMMANDS` 硬编码；`/v1/commands` 纯透传宿主命令行（不再自行拼扩展子命令），`docs/slash-commands.md`/`test/native-slash.mjs` 同步。
- **内置命令 supported 面（D22 Phase 2A）**：`/new` `/resume` `/settings` `/changelog` `/share` 映射既有能力转 supported，其余 11 条保持 unsupported + 中文 hint；`src/native-commands.mjs`/`src/server.mjs`/`test/native-slash.mjs` 覆盖。
- **web 斜杠发送计划与通知通用化（D22 Phase 1）**：新增 `planSlashSend` 统一四类分流 + 候选降级/透传；`applyUiNotify` 五类 `ui_notify` 通用处理不阻断；新增 `test/web-slash.mjs` 与 `test/web-model.mjs` 表驱动正阴控。
- **文档（T9 收口）**：`docs/PLUGIN-BRIDGE.md` 记录 android 消费端 masked 密码框由 web `ui-request.js` 承载的收口结论（薄壳零旁路）。
- **验收**：`bash scripts/gate.sh --fast` FAIL=0（SKIP=1 为本机插件源码仓缺失）。

## v0.85.3 — 2026-12-27（T14 真机 R5 残留修复：薄壳作用域 #ctx-menu 禁原生选词；消费 protocol 1.22.0 / web 0.85.3 / android 0.67.0）

> 矩阵行 | 1 | 0.85.3 | 0.85.3 | 0.67.0 |；protocolVersion 仍 1；契约计数 93 端点 / 40 事件 / 149 错误码。

- **`#ctx-menu` 原生选词修复（真机 R5 根因）**：`html.pihub-shell .ctx-menu, .ctx-menu *` 补 `-webkit-user-select:none; user-select:none; -webkit-touch-callout:none`，修复长按持续 ≥500ms 时 WebView 原生选词命中菜单项文本弹出系统操作条；`web-shell-bridge` 静态锚点同步。
- **测试**：`test/web-shell-bridge.mjs` T14 R3/R5 静态锚点同步检查 `.ctx-menu, .ctx-menu *` 禁选词；`web-render` 点锚点定位断言继续覆盖。
- **验收**：`web-shell-bridge`/`web-render` 与 `gate.sh --fast` FAIL=0；P40 Pro R5 证据落盘（返回逐级/发送停止排队/masked 卡/用户气泡对比度 PASS；消息长按定位已修，选词残留已修待 R6 复验）。

## v0.85.2 — 2026-12-27（T14 真机 R4 根因修复：点锚定浮层定位/ composer ApiError 导入/用户气泡对比度；消费 protocol 1.22.0 / web 0.85.2 / android 0.67.0）

> 矩阵行 | 1 | 0.85.2 | 0.85.2 | 0.67.0 |；protocolVersion 仍 1；契约计数 93 端点 / 40 事件 / 149 错误码。

- **点锚定浮层定位修复（真机 R4 根因）**：`anchored-popup.js#positionPopup` 的指针点锚点分支提前 `return` 导致 `#ctx-menu`（消息长按/右键）恒留在 `left:-9999px`；改为点锚点与元素锚点统一写回 `left/top`，并补 `test/web-render.mjs` RW6 断言。
- **`composer.js` 导入 `ApiError`**（`net.js` 导出）：修复「无会话且无 cwd」路径 `ReferenceError: ApiError is not defined` 导致 toast 报错。
- **用户气泡 Light 主题对比度**：`html.pihub-shell .msg.user .bubble` 固定深底显式浅色正文。
- **验收**：`web-render`/`web-ui`/`web-shell-bridge`/`web-modal-history` 与 `gate.sh --fast` FAIL=0；P40 Pro R4 真机证据已落盘（返回逐级/掩盖卡/发送停止排队 PASS；消息长按定位已修待 R5 复验）。

## v0.85.1 — 2026-12-27（T14 真机第三轮缺陷修复：返回逐级/消息长按/Light 掩码卡对比度；T9 ui_request 安全断言迁移；消费 protocol 1.22.0 / web 0.85.1 / android 0.67.0）

> 矩阵行 | 1 | 0.85.1 | 0.85.1 | 0.67.0 |；protocolVersion 仍 1；契约计数 93 端点 / 40 事件 / 149 错误码。

- **T14 真机缺陷修复（web/薄壳）**：`platform-shell.js` 新增 `shellBindBack`（`PiHubShell.onBack` 绑定 + `pihub:shell-ready` 晚注入竞态），`shell-mobile.js#handleShellBack` 按「锚定浮层 → ＋面板 → 子代理只读层 → 多选条 → 窄屏抽屉」逐级关闭并返回 `"handled"`，弹层交回既有 history/popstate 链；`html.pihub-shell` 作用域对 `.msg`/`.session-item` 禁原生选词（恢复行内输入可选字，桌面划词/右键不变），修复消息长按被原生文本选择接管；Light 主题 `.ui-request` 标题/倒计时显式浅色，修复 masked 卡片不可读。
- **T9 第二阶段安全断言迁移**：新增 `test/ui-answer-endpoint.mjs`（`ui_request` 回答端点鉴权/CSRF/非法体/未知或过期或重放 409/答案只写回发起方/日志-ring-snapshot 不含密码哨兵），并接入 `gate.sh --fast`；`docs/PLUGIN-BRIDGE.md §6` 记录 C-1 方案 A（legacy 契约条目保留）、C-2 未决（bridge 实现与降级门保留，不擅删）、bridge→ui_request 安全断言映射表与退场前置条件。
- **测试**：`test/web-shell-bridge.mjs` 新增 R3 返回逐级/长按禁选词/对比度锚点；`test/web-render.mjs` 新增用户气泡触屏长按出 `#ctx-menu` 回归。
- **验收**：`bash scripts/gate.sh --fast` FAIL=0；`web-shell-bridge`/`web-ui`/`web-render`/`web-group-menu`/`ui-request-masked`/`ui-answer-endpoint`/`check-protocol`/`check-protocol-diff` 全绿。

## v0.85.0 — 2026-12-27（T9 协议批次：`ui_request` 掩码 additive + `plugins_unavailable` + sudo bridge 标 legacy；T10 后续：doctor unit 漂移只读提示 + gate `--all` 补测；web 分组 chip 去 ⋯；消费 protocol 1.22.0 / web 0.85.0 / android 0.67.0）

> 矩阵行 | 1 | 0.85.0 | 0.85.0 | 0.67.0 |；protocolVersion 仍 1；契约计数 93 端点 / 40 事件 / 149 错误码（+1）。

- **T9 协议批次（additive）**：`ui_request` 事件的 `input` 字段面增可选 `masked`/`sensitive`（boolean，缺省 false；`src/pi-session.mjs#uiRequestEvent` 只透传标志、答案不经事件/日志/ring）；web `packages/web/ui-request.js` 在 `masked:true`/`sensitive:true` 时渲染密码框（`type=password` + `autocomplete=new-password`，缺省明文不变）；新增错误码 `plugins_unavailable`（503，插件管理面未注入执行器）；sudo bridge 端点/事件/错误码标 `status:"legacy"`（保留一个发布周期，实现与 `hub-sudo-gate.js` 未删，安全断言不降级）；协议包 `@pi-hub/protocol` 升至 `1.22.0`，夹具/生成物/两份 lock 同步。
- **T10 M2 后续**：`src/cli/status.mjs` 的 `--doctor` 增只读提示：已装 systemd user unit 与当前渲染模板不一致 → WARN、存在 `<unit>.new` → WARN（不写文件/不调变更类 systemctl/不改退出码）；`scripts/gate.sh --all` 补入稳定的 `help-surface`/`cli-serve`/`settings`/`ops-maintenance` 测试（`--fast` 不拉长）。
- **web**：选中分组 chip 右侧不再渲染 `⋯`（分组管理只走右键/长按，`drawer.js`/`group-dialog.js`/`style.css` 与测试同步）；协议生成物/锁同步 1.22.0。
- **门禁/测试**：`test/ui-request-masked.mjs`（新）、`test/ui-confirm-timeout.mjs`/`test/events-passthrough.mjs` 掩码正控与密码不落日志/ring/snapshot 断言；`test/install.mjs` 增 doctor 只读断言；`scripts/check-protocol.mjs --selftest` 临时副本依赖补 `pi-auto-boot`（既有 T9 boot contract 引入，仅修夹具，无断言放宽）。
- **验收**：`bash scripts/gate.sh --fast` FAIL=0；协议 `gen --check`/`check-protocol`/`check-compat`（含 `--selftest`）、`protocol-check`（android）、`build-web --check`、`readme-counts --check` 全绿；Android 协议生成物/夹具/锁已同步。

## v0.84.0 — 2026-12-27（T9 续作：boot 薄调用插件 contract + 6 端点标 legacy；会话导出格式选择 html/md/txt；会话索引复制瘦身；T14 移动端排版；消费 protocol 1.21.0 / web 0.84.0 / android 0.67.0）

> 矩阵行 | 1 | 0.84.0 | 0.84.0 | 0.67.0 |；protocolVersion 仍 1；契约计数 93 端点 / 40 事件 / 148 错误码。

- **T9 boot 收薄**：`src/boot-config.mjs` 从内嵌 1100 行实现改为经 `plugin-boundary/contracts.mjs#requireBootContract` 薄调用插件 `pi-auto-boot/contract`（插件 `HttpError` 映射回 hub `HttpError`，缺契约明确报错不伪造成功）；4 个 boot 端点在契约与 `docs/PROTOCOL.md` 标 `status:"legacy"`；devDependencies 增 `pi-auto-boot >=0.2.0`；`boot-gui.mjs` 6 个变异阴控锚点改指临时复制的插件 contract（语义未减，全红）。
- **T9 handoff 标 legacy**：`GET/POST /v1/handoff` 在契约与文档标 `legacy`（保留一个发布周期；D17 窄令牌不放宽，窄令牌下插件仍回退旧端点）；`test/nightly-relay-contract.mjs` 期望同步；协议包 `@pi-hub/protocol` 升至 `1.21.0`（仅状态标注，无字段/路径/错误码变化）。
- **会话导出格式选择**：`POST /v1/sessions/:id/export` 支持可选 `request.format`（`html` 缺省走 pi `export_html`；`md` 正文+工具行；`txt` 仅用户/助手正文不含工具，新增 `src/session-export.mjs`）；web ⋮「导出 / 分享…」先弹格式选择（`export-menu.js` + `actions.js`）再分享/下载；协议契约/夹具/生成物与锁文件同步 1.21.0（additive）。
- **会话索引复制瘦身**：`actions.js#copySessionInfo` / `model-format.js#sessionResumeInfoText` 只保留 `To resume this session:` + `pi --session <id>` + `title` + `cwd`，去掉重复 session id、file 路径、messages/model/updated 等冗余字段与 `/stats` 请求；安卓 `SessionIndex.kt`/`ViewModel.kt`/`Api.kt` 同步口径与测试。
- **web**：包含 T14 薄壳移动端仿原生排版细化（`html.pihub-shell` 顶栏/抽屉/＋面板，`shell-mobile.js`）与本轮生成物 `protocol.generated.js` 同步 1.21.0。
- **验收**：`bash scripts/gate.sh --fast` FAIL=0；`web-model`/`web-ui`/`nightly-relay-contract`/`boot-gui`（含 `--selftest`）/`plugin-boundary`/`plugin-core-api` 全绿。

## v0.83.0 — 2026-12-26（repo-slim-r1：web 并入 packages/web + 插件侧入口统一 plugin-boundary 薄层；消费 protocol 1.20.0 / android 0.67.0）

> 矩阵行 | 1 | 0.83.0 | 0.83.0 | 0.67.0 |；protocolVersion 仍 1。web 与 server 同仓同版本号发布。

- **G1 网页并入 server**：原独立仓 `pi-hub-web` 源码/构建器/元数据迁入 `packages/web/`（`packages/web/dist` 打进 server tarball；`packages/web/.npmignore` 覆写子目录 `.gitignore` 保 `dist/` 进包）；`package.json#dependencies` 删除 `pi-hub-web`、`files` 含 `packages/web/dist`、`prepublishOnly` 先构建；`src/static.mjs` web root 解析收敛为 `PI_HUB_WEB_ROOT` > `packages/web/dist` > `packages/web`（`PI_HUB_WEB=off` 仍纯 API 404）。旧兄弟仓 `pi-hub-web/` 只读归档、不再被门/脚本读取；`check-compat` C6 重写为仓内 web 元数据/lock/生成物齐全且与 server 版本对齐。
- **G2 插件侧入口统一边界薄层**：新增 `src/plugin-boundary/`（`contracts` 契约归一 / `env` 子进程 env 组装 / `sudo-bridge` 与 `attach-relay` 两个本机 Unix socket 入口 / `ops` 插件管理子进程 / `http` 插件面 HTTP 字段映射 / `http-error` / 唯一 barrel `index.mjs`）；核心 `src/` 下其他文件不得直接加载插件契约包或出现插件 wire 字面量；旧入口 `bridge-server.mjs`/`attach-relay-server.mjs`/`plugin-ops.mjs` 只留薄 re-export；新门 `scripts/check-plugin-boundary.mjs`（+ `--selftest` 三类阴控）与 `test/plugin-boundary.mjs` 接入 `scripts/gate.sh --fast`；边界表/允许债见 `docs/PLUGIN-BRIDGE.md`。
- **门禁/CI/路径收口**：`scripts/repo-paths.mjs#WEB_ROOT` 默认 `packages/web`（`PI_HUB_WEB_REPO` 仅显式覆盖）；跨端 spec/api-parity 把逻辑前缀 `pi-hub-web/` 映射到 `pi-hub-server/packages/web/`；`check-web-model-layer` 支持 `<root>/packages/web`（CI 单仓检出 `--root .` 真正运行，不再静默 SKIP），四个门（web-model-layer/reuse/platform-boundary/behavior-intents）真 suite 根禁用只读归档兄弟仓 legacy 回落（缺失诚实 SKIP 77 而非假绿）；mobile-r3 白名单收窄为 `packages/web/`；`rpc-once.mjs` 改经 `plugin-boundary/index.mjs` 取 `stripBridgeEnv`。
- **文档**：`docs/PROTOCOL-COMPAT.md` 写明 web 与 server 同仓同版本号发布（改 `packages/web` 必须同步 bump server 版本）；`docs/PLUGIN-BRIDGE.md` 重写为边界表 + 允许债；README/migration/ops 路径改 `packages/web`；`pi-hub-protocol@1.20.0`（契约计数 93 端点 / 40 事件 / 148 错误码）不变。
- **验收读数（本机，cwd=套件根）**：`bash plans/repo-slim-r1/gate.sh --lane all` → rc=0 FAIL=0 SKIP=0；`check-plugin-boundary`/`--selftest`、`check-compat`/`--selftest`、`build-web --check`、`check-web-model-layer`/`check-reuse`/`check-platform-boundary`/`check-behavior-intents` 各自 `--selftest` 全绿；`check-pack-install` 证明 tarball 含 `packages/web/dist` 且 `PI_HUB_WEB_ROOT` 覆盖 / `PI_HUB_WEB=off` 形态成立。

## v0.82.0 — 2026-12-25（boot 开机名单校验改为 hub 本地纯解析；消费 protocol 1.20.0 / web 0.82.0 / android 0.67.0）

> 矩阵行 | 1 | 0.82.0 | 0.82.0 | 0.67.0 |；protocolVersion 仍 1。

- **boot 校验器 bug 修复（早上自动 boot 面板报“校验器不可用”）**：根因是本机 pi-taskboard 0.6+ 已删除 `boot` 子命令（0.7.0 的 `taskboard boot --validate --json` 会把 `--json` 当成 `--validate` 的值并报 `--validate needs a value`）。`src/boot-config.mjs` 默认改为 hub 内本地纯解析校验（按 pi-taskboard 0.4.3 的 `parseAliases`/`parseBootList`/`parseAtLocal` 语义复刻，返回同形 `{available,ok,errors,warnings,sessions,exitCode,validator}`，`validator.command="local"`）；env `PI_HUB_BOOT_VALIDATE_BIN` 非空时仍保留固定 argv 外部校验器覆盖，并保持找不到/旧版/超时/非 JSON/形状不合约的 `available:false + ok:null` 诚实降级（绝不伪造 `ok:true`）。
- **文档/门禁同步**：`docs/PROTOCOL.md` 错误码与 `GET /v1/ops/boot-list` 说明、`scripts/platform-boundary-whitelist-server.txt` 白名单理由、`src/server.mjs` 路由注释同步为本地校验口径；`test/boot-gui.mjs` 默认改测本地校验并补外部覆盖正控与本地语义/伪造变异阴控；`test/web-boot-panel.mjs` 不可用 fixture 形状对齐。
- **测试/门**：`TMPDIR=/tmp bash scripts/gate.sh --fast` FAIL=0 SKIP=0；`boot-gui`（含 `--selftest`）/`web-boot-panel` 全绿；真实 `~/.config/pi-hub` 只读/validateOnly 试算验证本地校验 `available:true`。

## v0.81.0 — 2026-12-25（依赖统一 latest/去 lock + npm 单一入口 + AGENTS.md 回环窄口 + 跨端联动；消费 protocol 1.20.0 / web 0.80.0 / android 0.66.1）

> 依赖声明：5 个纯 JS 依赖一律 `latest`（不锁精确版本，也不保留 `package-lock.json`）；矩阵行 | 1 | 0.81.0 | 0.80.0 | 0.66.1 |；protocolVersion 仍 1。

- **依赖统一 latest 与去掉 package-lock**：`package.json#dependencies` 5 项全部 `latest`；删除 `package-lock.json` 并加入 `.gitignore`（不保留依赖锁，CI/本地都用 `npm install` 取当刻 latest）；`docs/PLUGIN-BRIDGE.md` 与 `docs/PROTOCOL-COMPAT.md` 同步口径；`check-compat` C6/C9 改核「不锁精确版本且声明满足并排仓版本」（接受 `latest`/`*`/范围，精确 pin 判红，新增阴控）；`check-decouple` 提示改 `npm install`。
- **npm 单一入口收敛**：`README.md` 明确 `pi-hub-server` 是唯一 npm 安装入口（`npm i -g pi-hub-server@latest` 自动带 `pi-hub-web` / `pi-hub-protocol` / `pi-mailbox` / `pi-session-integrity` / `pi-auto-unattended`，不需逐个手动装）；`docs/PLUGIN-BRIDGE.md` 表同步本次实际安装解析（protocol 1.20.0 / web 0.80.0 / mailbox 0.16.1 / integrity 0.12.0 / auto-unattended 7.6.0）。
- **本机回环窄口（AGENTS.md）**：operator 文件访问在 `AGENT_DIR` 根额外放行全局工作说明 `AGENTS.md`（real 路径精确相等才放行，小写/备份/其余根文件仍 `403 path_not_allowed`）；`src/files.mjs` + `test/files.mjs` 正/阴控覆盖（含符号链接归一与非 operator 仍拒）。
- **测试/夹具联动**：`test/web-model.mjs` 新增 B-35 abort 暂存队列时序回归（await 前拍快照 + `--selftest` 阴控）；`test/web-ui.mjs` R2 403 文案分口径（`needToken` 含授权指引、`protectedPath` 不含并禁止误导）；`test/web-attachments-cross.mjs` / `test/web-crossalign.mjs` / `test/web-render.mjs` 等跟随 web 0.80.0 文案与协议 1.20.0；`scripts/check-protocol.mjs` 等门禁同步路径。
- **文档/路径迁移**：内部计划路径 `.pi/plans/` → `plans/`（README / docs / 脚本 / 测试注释）；`docs/PROTOCOL-COMPAT.md` 契约计数补到 93 端点 / 40 事件 / 148 错误码，矩阵行更新到 0.81.0 / 0.80.0 / 0.66.1；`docs/PROTOCOL.md` / `docs/UI-INTENTS.md` / `docs/WEB-SURFACE.md` / `docs/MIGRATION.md` 同步。
- **测试/门**：`TMPDIR=/tmp bash scripts/gate.sh --fast` FAIL=0 SKIP=0；`plans/cross-platform/gate.sh --lane spec`/`--selftest` 与 `--lane parity` 全绿；`plans/mobile-r3/gate.sh --lane audit` 全绿；`taskboard index --check` 通过。

## v0.80.0 — 2026-12-24（审计批次服务端/门禁 + 自动更新 + 回退保真回归；消费 protocol 1.19.0 / web 0.79.0 / android 0.66.0）

> 依赖 pin：pi-hub-protocol ^1.18.0、pi-hub-web 精确 0.79.0、pi-auto-unattended 7.4.0；矩阵行 | 1 | 0.80.0 | 0.79.0 | 0.66.0 |；protocolVersion 仍 1。

- **回退保真回归与 parity 夹具**：test/rewind-any-point.mjs 增加 compaction/branch_summary/systemEntry/bashExecution/label 正控（22 断言）；新增扩展夹具 rewind-points-extended.json；web-rewind/web-ui/web-model/web-render 更新（新增 RW7 真 DOM 场景：idle 允许确认、attachReadOnly 预拦零命令、includeAll 才列 settings）；parity 支持 includeAllEntries 与 preview 字段，selftest 增 4 组阴控（共 7 组）；INTERACTION-SPEC X51 与 INTENT-B 行号同步。
- **服务端自动更新**：settings.autoUpdate + systemd `ExecStartPre --auto-boot`（同一 boot 去重）+ start 交互提醒 + 空闲调度器 + web/protocol 随附版本报告；`test/auto-update.mjs`。
- **per-session 扩展模式**：`POST /v1/sessions` 支持可选 `extensions: "all"|"none"`（none 保留 hub 自带 hub-tree/hub-sudo-gate），响应/快照只增 `extensions:{requested,mode,hubExtensions,controllable}`，`test/session-extensions.mjs` 正控+4 类阴控。
- **attach 与队列影子**：`AttachedSession` 续接历史按活动路径种入 turnIndex/messageIndex（防 L1:1 撞号，`test/owner-attach.mjs`）；队列影子保留图片重投（userTexts 记 images + reconcileItems 补图 + queueResubmitPlan/restoreQueue 带图）与上传附件清理/TTL 7 天（仅删 UPLOAD_DIR 子树、保留其他队列项引用）。
- **搜索/排序与客户端语义服务端门**：`GET /v1/sessions?q=` 与 `/v1/workspaces` 增 cwdExists/exists 过滤已移动工作区；服务端 `errorEnvelope`/`Retry-After`、`clientRequestId`/`clientMessageId`、全局流游标与 sessionsDigest、`session_renamed` 全局广播；新增 `test/web-stream-dup.mjs`（19 PASS + 6 类阴控）与 `test/prompt-idem.mjs` 等。
- **审计批次门禁**：`check-reuse` 防重复门（13 组阴控）、`check-platform-boundary` web 侧门、A16 斜杠一致性、A17 UI 请求、A18 子代理、A19 草稿 34/34+4 阴控、A20 覆盖率棘轮；web-draft-edits/web-platform-cleanup/web-modal-history/web-protocol-client 接入 gate fast；i18n-common 公共键门（183 键）接入；check-protocol PENDING 例外 8→2。
- **多端适配 r1 测试**：web-boot-panel/web-cwd-picker 跟随共享目录选择器改版；新增 web-framework-adapt（26 正控 + 19 阴控）；web-ui 剪贴板断言改查 `clipboard.js`。
- **测试/门**：rewind-fidelity-r1 总门 PASS 5/0/0；全量 web-render 218 PASS / 0 FAIL；check-compat PASS 10；cross-platform spec 571 断言 rc=0；check-behavior-intents FAIL=0；`scripts/gate.sh --fast` FAIL=0 SKIP=0。

## v0.79.1 — 2026-12-23（工作区 lastUsedAt 内容时间 + P2 测试修复；消费 protocol 1.18.0 / web 0.78.0 / android 0.65.1）

> 依赖 pin：pi-hub-protocol ^1.18.0、pi-hub-web 精确 0.78.0、pi-auto-unattended 7.4.0；矩阵行 | 1 | 0.79.1 | 0.78.0 | 0.65.1 |；protocolVersion 仍 1。

- **工作区 lastUsedAt 内容时间**：`GET /v1/workspaces` 的 live 行 `lastUsedAt` 改用会话文件 mtime/内容钟/startedAt（与 live 帧、`/v1/sessions` 同口径），不再用会被只读 RPC/lease 刷新的 `lastActivity`；旧形状缺 `updatedAt` 才回落；`test/workspaces.mjs` 加坏样本自证，`test/live-content-time.mjs` 扩到 5 条阴控。
- **既有测试 FAIL 清理**：`test/web-ui.mjs --selftest` W-PIN 阴控改 `replaceAll`；`test/web-render.mjs` 场景 L 会话时间改相对当前时间并对准 `/w/r1` 组内按钮。
- **文档**：`docs/PROTOCOL.md` 补 `updatedAt` 来源与 `/v1/workspaces` `lastUsedAt` 口径。
- **测试/门**：`scripts/gate.sh --fast` FAIL=0 SKIP=0；cross-platform spec 565 断言 rc=0。

## v0.79.0 — 2026-12-23（会话索引/子代理归属门/绿点内容时间修复；消费 protocol 1.18.0 / web 0.78.0 / android 0.65.0）

> 依赖 pin：pi-hub-protocol ^1.18.0、pi-hub-web 精确 0.78.0、pi-auto-unattended 7.4.0；矩阵行 | 1 | 0.79.0 | 0.78.0 | 0.65.0 |；protocolVersion 仍 1。

- **子代理归属门**：`GET /v1/subagents` 的 `agents[]` 增 `steerable`/`ownerSessionId`（仅当前会话直接拥有的 run 可 steer；祖先/交接前旧会话 run 可见但 `steerable=false`）；`POST /v1/subagents/:runId/steer` 对非直接拥有 run 在转发前返 `409 not_steerable`，不注入 `/subagents-steer`。
- **绿点回归根因修复**：live 帧 `updatedAt` 改用内容时间（`max(文件 mtime, lastContentAt)`），`lastActivity` 淘汰语义保持不变；只读 RPC/lease 不再刷新会话内容时间，切断已读会话移开焦点后复亮链路。
- **会话索引与年龄口径**：会话行复制索引入口与 mtime 优先年龄测试；适配 agent-utility 新插件仓布局（`PI_HUB_PLUGINS_ROOT` / 新布局候选）。
- **测试/门**：新增 `test/live-content-time.mjs`（17 条 + selftest 4/4 必红）并接入 `gate.sh --fast`；`subagent-steer`/`subagents`/`subagents-fork-lineage`/`web-subagent`/`web-live-status`/`session-live`/`global-events` 全绿；`gate.sh --fast` FAIL=0 SKIP=0；`check-compat` PASS 10；`cross-platform spec` 565 断言 rc=0。

## v0.78.0 — 2026-12-23（插件运维端点/最近活跃门控测试；消费 protocol 1.17.0 / web 0.77.0 / android 0.64.0）

> 依赖 pin：pi-hub-protocol ^1.17.0、pi-hub-web 精确 0.77.0、pi-auto-unattended 7.4.0；矩阵行 | 1 | 0.78.0 | 0.77.0 | 0.64.0 |；protocolVersion 仍 1。

- **主机侧插件搜索/安装/删除与运维门**：新增 `src/plugin-ops.mjs` 与 `GET /v1/plugins/search`、`POST /v1/plugins/install`、`POST /v1/plugins/remove`（operator 门 + CSRF、主机串行、固定 argv、硬超时、`pi install/remove` 执行与全量 plugins 快照）；`test/plugin-ops.mjs` 正/阴控。
- **队列 followUp 对账与 history 树缓存竞态**：强化 `queue-shadow` 对账守卫与 history 树缓存失效语义；`test/queue-move.mjs`、`test/rewind-tree.mjs` 回归。
- **最近活跃排序门控测试**：新增 `test/web-recent-activity.mjs`（28 条，覆盖绿色正式汇报提交式提升、工具调用不重排、三档排序、刷新索引对账与不可信服务端表守卫），接入 `scripts/gate.sh --fast`。
- **规范/意图同步**：`INTENT-B` Android 落点行号与 B-25 web 落点同步（`check-behavior-intents` FAIL=0）。
- **测试/门**：`scripts/gate.sh --fast` FAIL=0（本机缺 `~/pi-plugins` 时 `plugin-contract-check` 诚实 SKIP）；`check-compat` PASS 10；cross-platform spec 565 断言 rc=0。

## v0.77.0 — 2026-12-22（web cwd 联想/布局/折叠回归断言；消费 web 0.76.0 / android 0.63.0）

> 依赖 pin：pi-hub-protocol ^1.16.0、pi-hub-web 精确 0.76.0、pi-auto-unattended 7.4.0；矩阵行 | 1 | 0.77.0 | 0.76.0 | 0.63.0 |；protocolVersion 仍 1。

- **web-cwd-picker 回归**： 新增 B0 标签栏几何、S2b 结构、S6 相对标签/去重纯函数、B1/B2 去重归并、C1–C4 焦点移出折叠断言；同步 `web-cwd-picker.mjs`。
- **规范/意图同步**： `INTERACTION-SPEC` X19/X49 断言 token 与 R1 统一交互口径同步；`INTENT-B` B-10 web 落点行号随 actions.js 更新。
- **测试/门**： `bash scripts/gate.sh --fast` PASS FAIL=0 SKIP=0；cross-platform spec 557 断言 rc=0；check-compat PASS。

## v0.76.0 — 2026-12-22（新建会话 cwd 回归断言 + 分组菜单/boot 结构化测试；消费 web 0.75.0 / android 0.63.0）

> 依赖 pin：pi-hub-protocol ^1.16.0、pi-hub-web 精确 0.75.0、pi-auto-unattended 7.4.0；矩阵行 | 1 | 0.76.0 | 0.75.0 | 0.63.0 |；protocolVersion 仍 1。

- **新建会话 cwd 回归**：`web-compose` 增 `draftCwdOfKey` 单测；`web-new-session` 在 `pihub.cwd` 指向旧工作区时仍按草稿键 cwd 建会话；`web-ui` 顶栏 ＋ 目标断言同步。
- **分组交互统一测试（R1）**：新增 `test/web-group-menu.mjs`（气泡右键/长按/内联重命名/删除二次确认/新建弹层 + 3 条阴控）并接入 `gate.sh --fast`；同步 `web-workspace-groups`/`web-render`/`web-ui`。
- **开机名单结构化测试（R4）**：`test/web-boot-panel.mjs` 覆盖勾选项目/@at/别名行/文件夹选择器/保留行写回与变异阴控。
- **测试/门**：`bash scripts/gate.sh --fast` PASS FAIL=0 SKIP=0；`check-compat` PASS；protocol gen/test/fixtures 同步绿。

## v0.75.0 — 2026-12-22（原生 pi 模型/网关配置 + 新建会话标题断言；消费 protocol 1.16.0 / web 0.74.0 / android 0.62.0）

> 依赖 pin：pi-hub-protocol ^1.16.0、pi-hub-web 精确 0.74.0、pi-auto-unattended 7.4.0；矩阵行 | 1 | 0.75.0 | 0.74.0 | 0.62.0 |；protocolVersion 仍 1。

- **原生 pi 模型/网关配置端点**：新增 `src/pi-config.mjs` 与 `GET /v1/pi/model-config`、`PUT /v1/pi/model-config/gateway`（operator+CSRF、脱敏摘要、key 留空保持/clearKey 显式清、rev 乐观锁、0600/备份/原子写、坏 JSON 不覆盖、1 MiB 上限与回滚）；`test/pi-config.mjs` 正/阴控。
- **新建会话标题**：`test/web-new-session.mjs` 断言改为当前工作区名（`ws-a`/`ws-b`）。
- **测试/门**：`bash scripts/gate.sh --fast` PASS FAIL=0 SKIP=0；protocol gen/test/fixtures、cross-platform spec/api/parity、Android 全量单测 1433/0、`check-ui.sh` 全绿。


## v0.74.0 — 2026-12-22（boot-GUI 窄端点 + operator 文件边界 + 意外终止/entryId 投影 + 消费 protocol 1.15.0 / web 0.73.0 / android 0.61.0）

> 依赖 pin：pi-hub-protocol ^1.15.0、pi-hub-web 精确 0.73.0、pi-auto-unattended 7.4.0；矩阵行 | 1 | 0.74.0 | 0.73.0 | 0.61.0 |；protocolVersion 仍 1。

- **boot-GUI 端点（t-20261221-ee9f2b）**：新增 `src/boot-config.mjs` 与 `GET/PUT /v1/ops/boot-list`、`GET/PUT /v1/workspaces/boot-inbox`（operator+CSRF、固定文件/已知工作区路径闸、符号链接 403、tmp+rename+.bak、大小上限、validateOnly 临时试算）；校验只调 plugin `taskboard boot --validate --json`（`PI_HUB_BOOT_VALIDATE_BIN` 可配，不可用/旧版/超时诚实返回 `boot_validator_unavailable` 不伪造 ok）；`test/boot-gui.mjs` 正/阴控 + `test/web-boot-panel.mjs`。
- **web 运维/附件授权**：本机回环 cookie 默认 operator 并保持 CSRF/非回环 viewer 403；operator 读文件受控根 + 敏感路径 denylist（realpath/符号链接同判）；`test/files.mjs`/`ops-panel-readonly.mjs`/`web-attachments-cross.mjs` 同步。
- **意外终止与 entryId 投影**：`pi-session.mjs`/`attached-session.mjs`/`sessions-index.mjs`/`server.normalizeMessages` 透传 `errorMessage` 与 `user_message.entryId`（`message_end(user)` 发出 + 尾窗解析 + 去重/降级）；`test/termination.mjs`、`test/user-message-entryid.mjs` 正/阴控。
- **B-37 摘录分享卡片配套**：`test/share-card-render.mjs`（假 Canvas 真渲染 + 阴控必红）与 `test/web-ui.mjs`/`web-model.mjs`/`web-parity-fixtures.mjs` 断言同步；`check-behavior-intents.mjs` A12 基线 android 286 / web 293 / 表内 43。
- **测试/门**：`bash scripts/gate.sh --fast` PASS FAIL=0 SKIP=0；protocol gen/test、cross parity 189 / spec 557 断言、Android `scripts/gate.sh --fast` / `check-ui.sh` / 单测 1419 全绿；默认 PATH plugin 升 `pi-taskboard@0.5.0` 后 boot 校验真实 `available:true, ok:true`。


> 一个 tag = 一个可安装版本；`v*` tag 会触发 CI 做 `npm pack` 并把 tarball 挂到 GitHub Release
> （`.github/workflows/ci.yml` 的 `pack` job，资产名 `pi-hub-server-<version>.tgz`）。
> `package.json` 的 `version` 是唯一真源：`src/update-check.mjs` 的 `HUB_VERSION`、`-h` banner、
> `/v1/health` 与 `/v1/update` 的 `server.current` 全部读它。发版顺序：**先改 version，再打同名 tag**。


## v0.73.1 — 2026-12-21（修 web「标记不活跃」按钮不生效：`pi-hub web` OTP 兑换即配对式授权 operator）

> 依赖 pin：pi-hub-protocol ^1.14.0、pi-hub-web 精确 0.72.1、pi-auto-unattended 7.4.0；矩阵行 | 1 | 0.73.1 | 0.72.1 | 0.60.0 |；protocolVersion 仍 1。

- **根因**：普通 web cookie 默认是只读 viewer（Q7 operator 门），而配对式授权入口缺失；`pi-hub web` 的主机侧一次性码（loopback+主令牌生成）兑换后只建 cookie 未写 `ops-auth.json`，导致工作区「标记为不活跃」/回收槽位/maxLive 控件在 web 全部置灰「不生效」。
- **修复**：`src/ops-auth.mjs` 新增 `grantOpsClient`（原子写 0600，保留 readOnlyAdmin/其它客户端）；`src/server.mjs#issueWebSession` 仅在 `reason === "otp"` 时把该会话 clientKey 记入 `ops-auth.json`（authorizedAt/revokedAt=null）；普通 `/v1/web/login` cookie 仍为未授权只读（Q6/Q7 不松）。web 侧 i18n 引导改为「主机运行 `pi-hub web` 重新打开浏览器完成一次授权」。
- **测试/门**：`test/ops-panel-readonly.mjs` 新增配对式授权正控（OTP cookie 可写 + `ops-auth.json` 记录）与普通 login cookie 仍 403 的负控；`gate.sh --fast` FAIL=0 SKIP=0。


## v0.73.0 — 2026-12-21（排队消息投递即清影子 + 消费 web 0.72.0/安卓 0.60.0 + README 精简）

> 依赖 pin：pi-hub-protocol ^1.14.0、pi-hub-web 精确 0.72.0、pi-auto-unattended 7.4.0；矩阵行 | 1 | 0.73.0 | 0.72.0 | 0.60.0 |；protocolVersion 仍 1。

- **排队消息清理（R5）**：`queue-shadow.mjs` 新增 `handleUserMessageDelivered`（`user_message` 到达按 steering→followUp FIFO 移除影子项并 `publishQueueFrame` 权威帧，hold 跳过）；`pi-session.mjs` 在 emit `user_message` 前调用 `queueUserMessageHook`；`test/queue-move.mjs` 新增 L1–L5 正控与阴控。
- **跨端同步**：消费 `pi-hub-web` 0.72.0（分享标题清洗/工具摘要）与安卓 0.60.0；`check-behavior-intents.mjs` A12 基线 android 277→279（新增服务端更新内容 NavRow 与服务端更新成功弹窗按钮）、`INTENT-B.md` 落点行号同步；web-model/web-ui 分享断言补齐。
- **README 精简**：server README 1074→349 行（保留 5 分钟快速开始/10 命令/鉴权/安装更新/运维摘要与 docs 链接，去掉历史流水账），web/protocol README 同步去过期计数与旧 pin。
- **测试/门**：`bash scripts/gate.sh --fast` FAIL=0 SKIP=0；`test/queue-move.mjs` QUEUE-MOVE: OK（L1–L5）；cross spec 557 断言 rc=0。

## v0.72.0 — 2026-12-21（handoff brief 窄口径只读放行 + 本轮跨端门/夹具同步；pin protocol 1.14.0 / web 0.71.0）

> 依赖 pin：pi-hub-protocol ^1.14.0、pi-hub-web 精确 0.71.0、pi-auto-unattended 7.4.0；矩阵行 | 1 | 0.72.0 | 0.71.0 | 0.59.0 |；protocolVersion 仍 1。

- `src/files.mjs` 新增 `resolveBriefDownload`：仅放行 `AGENT_DIR/state/agent-handoff/briefs/` 直接子 `.md`（realpath + 文件名白名单 + 普通文件），同源 cookie/主令牌可只读下载；其它 AGENT_DIR/CONFIG_DIR、非 `.md`、子目录、符号链接逃逸仍 403，session cookie 边界不变；`test/files.mjs` 158/159 PASS 含阴控。
- 本轮跨端实现配套：`check-behavior-intents.mjs` A12 基线与 B-30/B-31/B-36 落点、`test/web-*.mjs` 随 B-36/拖拽/回到此处/文件 chip 403/单态生成中与 7 条 `attach-plan` 夹具同步；`gate.sh --fast` FAIL=0 SKIP=0。
- 兼容矩阵更新为 server 0.72.0 / web 0.71.0 / android 0.59.0（protocol 1.14.0 不变）；`package-lock.json` pin `pi-hub-web@0.71.0`。

## v0.71.0 — 2026-12-21（附件跨端可见 + sudo-bridge Lane4 + acceptance 阶段 2 + P2 收尾；pin protocol 1.14.0 / web 0.70.0）

> 依赖 pin：pi-hub-protocol ^1.14.0、pi-hub-web 精确 0.70.0、pi-auto-unattended 7.4.0；矩阵行 | 1 | 0.71.0 | 0.70.0 | 0.58.0 |；protocolVersion 仍 1。

- 附件跨端可见（attachment-cross-client-visibility-r1）：协议 additive attachments 投影；新增 src/attachments.mjs 内容寻址材料化（上传目录 0700/0600、幂等、单张失败跳过、不泄漏 base64）；history/SSE/attach/RPC 降级同口径挂 attachments，正文 text 不变；新增 test/attachments-cross.mjs（43 正控 + 15 阴控）与 test/web-attachments-cross.mjs（36 正控 + 5 变异阴控）并登记 scripts/gate.sh。
- sudo-bridge-r1 Lane4：新增 extensions/hub-sudo-gate.js（gate 模式 hide+block sudo_exec，active 放行）并在 src/pi-args.mjs 自动加载（all/explicit，none 不加载）；新增 test/sudo-gate.mjs（20）与 test/bridge-e2e.mjs（45 真 pi RPC，本地 mock provider，密码哨兵红线 0 泄漏）；test/_isolate.mjs 补 XDG_RUNTIME_DIR 隔离；登记 scripts/gate.sh。
- acceptance-test-units-r1 阶段 2：test/web-render.mjs 支持 --jobs=N 并行 selftest（默认 min(4,nproc)；串行 875.75s → jobs=4 229s → jobs=8 125s），PASS 名集与基线 160 名严格等价、坏基线必红；新增 test/units/selftest-baseline.names、manifest 136 条。
- P2 收尾：keepalive d1 lane；web-ui 注释与 SPEC X50 token 对齐；bridge-endpoint Lane3 扫描面；web-i18n 未知 --android flag rc=2 回归；docs/PROTOCOL-COMPAT.md 矩阵与 CHANGELOG 纯文本基线修复。
- 测试/门：pi-hub-server/scripts/gate.sh --fast FAIL=0 SKIP=0（含 sudo-gate、bridge-e2e、attachments-cross、web-attachments-cross）；cross spec 501 断言。

## v0.70.3 — 2026-12-21（P2 收尾 + keepalive H-5 夹具与 plugin P-7 同份对齐）

> 依赖 pin：pi-hub-protocol ^1.13.0、pi-hub-web 精确 0.69.1、pi-auto-unattended 7.4.0；矩阵行 | 1 | 0.70.3 | 0.69.1 | 0.57.6 |；protocolVersion 仍 1。

- H-5 跨仓夹具对齐（keepalive-impl-r1）：test/fixtures/keepalive-r2 下全部夹具 镜像 plugin pi-auto-core/test/fixtures/keepalive-r2/manifest.json#mirrorForH5 全量 19 样本（waiting/by-session、waiting/pid、pending、outbox、mailbox-send），test/keepalive-crossrepo-fixtures.mjs 自动探测 plugin 实际路径并逐文件 sha256 对拍（19/19，不再 SKIP）；保留 hub 独有 8 case（20 cases/27 samples）。
- P2 收尾：scripts/check-i18n.mjs 未知 flag（如 --android）rc=2 不再静默跑 web 门；test/bridge-endpoint.mjs Lane3 条件断言（扫 pi-hub-web/*.js）；test/fork-anchor.mjs F4d 接受 t("actions.forkHistoryIncomplete")；test/smoke.mjs B1b 出界 settingsPackages 改隔离夹具（不再依赖本机 settings）；test/web-render.mjs 新增 N4 坏 root 阴控；test/web-ui.mjs/web-i18n.mjs 同步 turn-actions.js 源拼接与未知 flag 阴控。
- D-1 隔离演练脚本（plans/keepalive-impl-r1/drill.sh）已落地并纳入 keepalive gate --lane d1（不在本包）。

## v0.70.2 — 2026-12-21（Windows 单测路径分隔符修复；承载 0.70.0/0.70.1 全部内容）

> 依赖 pin 不变：pi-hub-protocol ^1.13.0、pi-hub-web 精确 0.69.0、pi-auto-unattended 7.4.0；矩阵行 | 1 | 0.70.2 | 0.69.0 | 0.57.5 |；protocolVersion 仍 1。

- **修复 Windows 单测失败**：`test/plugin-core-api.mjs` 在 pi-mailbox 0.14.0 下 `~` 展开在 Windows 返回 `C:\Users\.../x`（分隔符混用），改用 `path.normalize` 等价路径比较（不绑死分隔符，Linux/Windows 同口径）；行为代码未变。
- **0.70.0/0.70.1 内容原样保留**：v0.70.0 / v0.70.1 tag 保留不动（不作为发布版）：sudo-bridge Lane2 + keepalive h1-h6 + N6 任意点位回退 + N4/N5/双端对齐门禁 + 夹具去冒号路径。
- **测试/门**：`node test/plugin-core-api.mjs` OK；`pi-hub-server/scripts/gate.sh --fast` FAIL=0 SKIP=0。

## v0.70.1 — 2026-12-21（Windows 检出修复：keepalive 夹具文件名去冒号；承载 0.70.0 全部内容）

> 依赖 pin 不变：pi-hub-protocol ^1.13.0、pi-hub-web 精确 0.69.0、pi-auto-unattended 7.4.0；矩阵行 | 1 | 0.70.1 | 0.69.0 | 0.57.5 |；protocolVersion 仍 1。

- **修复 Windows CI 检出失败**：`test/fixtures/keepalive-r2/pending/sess-wait-valid/` 下夹具文件名含 `:`（`taskboard:t-77:1:notify.deferred:v3.json`）在 Windows 非法路径，重命名为 `taskboard-t-77-1-notify.deferred-v3.json`，同步 `manifest.json` 与 `test/keepalive-crossrepo-fixtures.mjs`（内容与哈希不变，跨样本断言仍 PASS）。
- **0.70.0 内容原样保留**（v0.70.0 tag 保留不动，不作为发布版；发布以 v0.70.1 为准）：sudo-bridge Lane2 + keepalive h1-h6 + N6 任意点位回退 + N4/N5/双端对齐门禁。
- **测试/门**：`node test/keepalive-crossrepo-fixtures.mjs` PASS；`keepalive-impl-r1/gate.sh --lane all` 28/0/0；`pi-hub-server/scripts/gate.sh --fast` FAIL=0 SKIP=0。

## v0.70.0 — 2026-12-21（sudo-bridge Lane2 + keepalive h1-h6 + N6 任意点位回退 + N4/N5 + 双端对齐；pin protocol ^1.13.0 / web 0.69.0）

> 依赖 pin：pi-hub-protocol ^1.13.0（1.13.0）、pi-hub-web 精确 0.69.0、pi-auto-unattended 精确 7.4.0；矩阵行 | 1 | 0.70.0 | 0.69.0 | 0.57.5 |；protocolVersion 仍 1（只增协议，无破坏）。

- **sudo-bridge-r1 Lane2（协议 1.13.0 additive + 服务端转发）**：`bridge_request`/`bridge_resolved` SSE 事件、`POST /v1/sessions/:id/bridge/:reqId` 端点与 3 新错误码；`src/bridge-server.mjs` codemode 嵌套放宽与 answer/fail 错误码；`src/pi-session.mjs` 转发且密码不进 ring/日志；`src/server.mjs` 路由与传输门（TLS/本机无代理头/逃生阀 `PI_HUB_ALLOW_PLAINTEXT_SUDO_PASSWORD=1` 默认 off，403 fail-closed）；新增 `test/bridge-endpoint.mjs` 正/阴控并登记 `scripts/gate.sh --fast`。
- **keepalive-impl-r1 h1-h6**：contract v3 waiting/expectWake/回收豁免与 handoff relation 幂等/错误体已在 0.69.0；本轮补齐跨仓夹具 `test/keepalive-crossrepo-fixtures.mjs`、观测字段测试、`docs/PROTOCOL.md` 与 `docs/PLUGIN-BRIDGE.md` 口径清理、`scripts/gate.sh` 改接仓级契约门（旧路径兼容回退）。
- **N6 回退到任意点位（rewind-any-point-r1 srv-rewind-any）**：`POST /command {text:"/tree <entryId>"}` 接受会话树任意存在 entry（before/at 落点、幂等 `unchanged`、`warnings:["dangling_tool_call"]`、`/tree` 进 `withQueueLock`）；`GET /entries` 非 live 改为读会话文件原始树记录（不 spawn，形状不变）；`docs/PROTOCOL.md` 同步；`test/rewind-tree.mjs` 改判据 + 新增 `test/rewind-any-point.mjs`（正/阴控）。
- **N4/N5 + dual-client-align-r2 测试与基线**：X49/X50/X51 规范与夹具（`plans/cross-platform/fixtures/intents/` 与 `fixtures/rewind/`）、`web-parity-fixtures.mjs` 读入、`check-behavior-intents.mjs` A11 行号与 A12 基线复审（android 269 / web 259 / tableIds 41）。
- **测试/门**：`bash pi-hub-server/scripts/gate.sh --fast` FAIL=0 SKIP=0；`cross-platform/gate.sh --lane all` rc=0（X1–X51，501 断言）；`keepalive-impl-r1/gate.sh --lane all` 28/0/0；`sudo-bridge-r1/gate.sh --lane lane2` rc=0（提交后复跑）；`dual-client-align-r2/gate.sh --lane all` 23/0/0。

## v0.69.0 — 2026-12-20（plugin-state-sync-r2：contract v3 waiting/回收口径 + handoff relation 分流；pin web 0.68.1 / auto-unattended 7.4.0）

> 依赖 pin：pi-hub-protocol ^1.12.1、pi-hub-web 精确 0.68.1、pi-auto-unattended 精确 7.4.0（contract v3，含 pi-auto-core 0.3.0）；矩阵行 | 1 | 0.69.0 | 0.68.1 | 0.57.4 |；protocolVersion 仍 1（无协议变更）。

- **handoff relation 分流（Q2）**：`POST /v1/handoff` 可选 `relation:"handoff"|"spawn"|"relay"|"fork"`（缺省兼容：kind=relay→relay、显式 stopOld:false→spawn、stopOld:true/未传→handoff）；仅 relation=handoff 写 `handedOffTo` 并强制旧会话 inactive；spawn/relay/fork 保留 parentId 血缘不算交棒，fork 父会话保持 active/parked；`handoffs.json` 同 id 合并（链式 A→B→C 不丢字段）。
- **handoff 错误体 additive（Q8）**：`POST /v1/handoff` 错误响应增 `retryable`/`retryAfterMs`（429/5xx 可重试 + retryAfterMs，4xx 业务拒收 retryable=false），其余端点不变。
- **contract v3 waiting 双读（Q1/Q4/Q7）**：`src/auto-status.mjs` 兼容 AUTO_API_VERSION 1/2/3，归一 `waiting`/`expectWake[]`（缺/坏 fail-open）；`parked = keepAlive || pendingWork || waiting`；`WAITING_GRACE_MS=30min` 独立于 `PARKED_GRACE_MS=5min`，有效 waiting 免回收、全部逾期可回收；pi-auto-lease 侧纳入 waiting 续租（plugin 7.4.0）。
- **插件 pin**：`pi-auto-unattended` 6.1.1→7.4.0（传递 pi-auto-core 0.3.0）；`test/plugin-core-api.mjs` 支持表接受 v1/v2/v3；`docs/PLUGIN-BRIDGE.md` 同步。
- **测试/门**：新增 `test/handoff-relation.mjs`（54 断言 + 源码变异阴控）、`test/auto-waiting.mjs`（v2/v3 双读 + 4 类 selftest 阴控）；`test/{hub-auto-liveness,liveness-reclaim}.mjs` 同步；`bash plans/plugin-state-sync-r2/gate.sh --lane all` rc=0；`scripts/gate.sh --fast` FAIL=0（仅既有 plugin-contract-check SKIP）。

## v0.68.4 — 2026-12-20（消费升级 pi-hub-web 0.68.0；含夜间接力 handoff kind=relay 保留）

> 依赖 pin：pi-hub-protocol ^1.12.1、pi-hub-web 精确 0.68.0；矩阵行 | 1 | 0.68.4 | 0.68.0 | 0.57.4 |；protocolVersion 仍 1（无协议变更）。

- **web 消费升级 0.68.0**：N1 abort 后 `/history` 对账补锚点可直接编辑；N2 顶栏四等份用量饼图；N3 排队消息撤回/编辑不回填图片（双端口径）；`package-lock.json`、`README.md`、`docs/PROTOCOL-COMPAT.md` 矩阵同步。
- **夜间接力契约补齐（nightly-relay-hub-r1，master `ca078f7`）**：`handoff` kind=relay 保留与 lineage 修正，`test/nightly-relay-contract.mjs` 接入 `scripts/gate.sh --fast`。
- **测试/门**：`test/{web-model,web-render,web-rewind,web-search-backfill,web-ui,web-workspace-groups}.mjs` 补 N1/N2/N3 正控+阴控；`bash plans/user-todo-20261220/gate.sh --lane all --fast` rc=0、`web-render` rc=0。

## v0.68.3 — 2026-12-19（重启中断子代理盘点/交接：不假续跑，有界 continuePrompt）

> 依赖 pin 不变：pi-hub-protocol ^1.12.1、pi-hub-web 精确 0.67.0；矩阵行 | 1 | 0.68.3 | 0.67.0 | 0.57.3 |；protocolVersion 仍 1（无协议变更）。

- **重启前采集（captureSubagentHandoff）**：`captureInterrupted` 写入 `interrupted.json` 每会话 additive 字段 `interruptedSubagents/Total/Truncated/CapHit/CapturedAt`；仅收 alive 且非终态（unknown 保留、不写 resumable），次数字段/单行白名单/IO 预算与截断，异常降级不抛。
- **重启后二次判活（recheckSubagentHandoff）**：按 runId 直读 status.json、不过滤终态（stale reconciliation 改写 failed 的 run 保留并标 `terminal` + `resumable`）；verdict 闭合四值 `still_alive|terminal|interrupted|unknown`；`buildContinuePrompt` 无 handoff 时逐字等于冻结基文案，有 handoff 时拼有界清单（≤2400 码点/≤8 条/单行 JSON 转义/workflow 条目硬性「先查再派发」autoResume 指引），客户端自定义 prompt 逐字不动；新增 `subagentHandoff.phase` 状态机。
- **测试/门**：新增 `test/restart-handoff.mjs`（正控 56 项 + `--selftest` 阴控 N1–N8/N10–N13，含 workflow child `parentWorkflowRunId` 端到端与 JSON 转义/长度封顶）；`test/{admin,restart-resume,subagents}.mjs` 隔离 `PI_SUBAGENT_RUNS_DIR`；四测试登记进 `scripts/gate.sh --fast`；`bash plans/restart-subagent-handoff-r1/gate.sh --lane review` rc=0（pass=11 fail=0），reviewer PASS-WITH-NOTES（P1 已关闭）；`scripts/gate.sh --fast` PASS=87 FAIL=0（仅本机 `plugin-contract-check` 既有环境 SKIP rc=77）。

## v0.68.2 — 2026-12-19（消费升级：pi-hub-protocol ^1.12.1 + pi-hub-web 0.67.0；补发上批未保存的版本组合）

> 依赖 pin：pi-hub-protocol ^1.12.1、pi-hub-web 精确 0.67.0；矩阵行 | 1 | 0.68.2 | 0.67.0 | 0.57.2 |；protocolVersion 仍 1（无协议变更）。

- **web 消费升级 0.67.0**：pin `pi-hub-web` 0.66.2 → 0.67.0（queue-reorder 排队改序/切 kind/来源徽标、一键已读、只读运维面板、连点发送单飞）；`package-lock.json`、`README.md`、`docs/PROTOCOL-COMPAT.md` 矩阵同步。
- **protocol pin ^1.12.1**：契约包 1.12.1 打包发布 queue-reorder-r1 / dup-session-send-r1 / session-ops-panel-r1 Phase 1 全部 additive 增量；服务端运行时 `src/protocol.mjs` 常量与生成物保持同步（protocolVersion 1）。
- **说明**：v0.68.1 的验收测试单元化阶段 1（web-render 选择器/清单 + selftest 预算 900）与 session-ops-panel-r1 Phase 1 服务端代码均已含在本版；本版不新增运行时行为。

## v0.68.1 — 2026-12-19（验收测试单元化阶段 1：web-render 选择器/清单 + selftest 预算热修）

> 依赖 pin：pi-hub-protocol ^1.12.0、pi-hub-web 精确 0.66.2；矩阵行 | 1 | 0.68.1 | 0.66.2 | 0.57.1 |；protocolVersion 仍 1（无协议变更）。

- **web-render 选择器（acceptance-test-units-r1 阶段 1）**：`test/web-render.mjs` 新增 `--list [--json]`（单元含 id/kind）、`--only=<id[,id...]>`、`--selftest --only=<id[,id...]>`；默认全量行为/输出/退出码不变，断言谓词原文未动。
- **单元清单**：新增 `test/units/manifest.json` 初版（113 条 = 30 scenario + 83 control，含 id/file/select/covers/controls/tier/timeoutSec）。
- **selftest 预算热修**：`scripts/gate.sh` 的 `web-render:selftest` 单步预算 300→900 秒（当前实测约 668s，旧预算必超时）。
- **实跑读数**：全量 normal 167 PASS 与 baseline diff=0；全量 selftest 130 PASS/0 FAIL（历史 128 + 2 OPS 断言）；3 个坏值注入目标单元红、其余单元绿；`bash plans/acceptance-test-units-r1/gate.sh --lane a` pass=7 fail=0 skip=0。

## v0.68.0 — 2026-12-19（重启控制台：活跃会话全量明细 + 逐会话重建选择 + CLI 不截断）

> 依赖 pin：pi-hub-protocol ^1.12.0、pi-hub-web 精确 0.66.2；矩阵行 | 1 | 0.68.0 | 0.66.2 | 0.57.0 |；protocolVersion 仍 1（只增字段/错误码）。

- 服务端 src/admin.mjs / src/server.mjs：/v1/admin/status 的 liveSessions 全量明细（preview/cwd/pid/liveness/inactive/meaningful/resumeEligible/resumeSkipReason，含空会话）+ interrupted 逐行 resumeSelected/prompt/continueNotified/reason；/v1/admin/restart|update 新增 resumeSessions（重建白名单，空数组=都不重建）与 resumePrompts（per-session 继续提示）并落进 restart-intent.json / interrupted.json；planResume 跳过 resumeSelected:false（reason=deselected）且候选可带 continuePrompt；坏入参 400 invalid_resume_selection。
- CLI src/cli/*.mjs：liveSessionLines 默认不截断（11 个会话全部列出，仍带 pid + 新增 cwd；limit 仅显式传入时生效）；restart / update 新增 --resume-sessions <id,...> / --skip-sessions <id,...> / --resume-prompt <text>（支持唯一前缀），与手机端控制台同口径。
- 判据/门（实跑）：test/admin.mjs（白名单/自定义提示/deselected/非法入参/status 明细，含阴控）、test/cli-restart-guard.mjs（默认不截断 + 选择器）、test/update-cli.mjs/test/sessions-live-pid.mjs 更新；bash scripts/gate.sh --fast FAIL=0 SKIP=0；契约 1.12.0 + gen --write 同步 web/android 生成物与锁；check-behavior-intents A12 基线经复审 247→251（安卓重启控制台 4 个入口，见 plans/platform-intent-r1/A12-BASELINE.md §6）。

## v0.67.3 — 2026-12-19（web 消费升级 0.66.1 + web-group-ux-r1 判据）

> 依赖 pin：`pi-hub-protocol ^1.11.0`、`pi-hub-web` 精确 `0.66.1`；矩阵行 `| 1 | 0.67.3 | 0.66.1 | 0.56.1 |`；协议不变不重发。

- **web 消费升级**：pin `pi-hub-web` 0.66.0 → **0.66.1**（分组切换条无未分组/新建分组按钮/新建表单去模型/选文件夹不弹自身候选），`package-lock.json`、README、`docs/PLUGIN-BRIDGE.md` 与 `docs/PROTOCOL-COMPAT.md` 矩阵同步。
- **web-group-ux-r1 判据**：`test/web-workspace-groups.mjs` 纯函数/接线更新（无未分组 tab、新建表单 createOnly、旧未分组值回落全部）；`test/web-render.mjs` 场景 WG 更新（无未分组 chip / 新建分组 / 再次点当前自定义组开管理）；`test/web-cwd-picker.mjs` 新增选文件夹后不冒同值气泡断言；`test/web-new-session.mjs`/`web-ui.mjs` 断言新建表单无重复模型选择；`INTERACTION-SPEC` X19 更新 + 新增 X20（意图真源 `plans/web-group-ux-r1/INTENT.md`）。
- **门（实跑）**：`bash scripts/gate.sh --fast` FAIL=0 SKIP=0；`check-compat` PASS=10；`check-behavior-intents` FAIL=0 ACCOUNT=0（A12 棘轮 247/234 不变）；`check-i18n --web/--android --strict-zero` PASS；跨平台 spec gate `--lane spec`/`--selftest` PASS。

## v0.67.2 — 2026-12-19（web 消费升级 0.66.0 + workspace-groups-r1 判据/门）

> 依赖 pin：`pi-hub-protocol ^1.11.0`、`pi-hub-web` 精确 `0.66.0`；矩阵行 `| 1 | 0.67.2 | 0.66.0 | 0.56.0 |`；协议不变不重发。

- **web 消费升级**：pin `pi-hub-web` 0.65.0 → **0.66.0**（工作区自定义分组 X19 / 固定标记 / 会话列表菜单精简 / 上翻滚动不回拉），`package-lock.json`、README、`docs/PLUGIN-BRIDGE.md` 与 `docs/PROTOCOL-COMPAT.md` 矩阵同步。
- **workspace-groups-r1 判据**：新增 `test/web-workspace-groups.mjs`（纯函数 + 接线 + 3 条坏实现 `--selftest` 阴控），接入 `scripts/gate.sh --fast`；`test/web-render.mjs` 新增场景 WG（真 DOM：建组→切 tab→组内 `pinnedFirst`→未分组→搜索跨组→删组回落）；`test/web-ui.mjs` 模型层清单补齐 `workspace-groups.js`（模型层 19→20 文件，DOM-free 门同步）。
- **A12 入口基线复审更新**：android 234→247、web 232→234（X19 新增分组切换条/移动/管理弹层入口），同步 `plans/platform-intent-r1/A12-BASELINE.md` §6；B 表落点行号随源码位移更新。
- **门（实跑）**：`bash scripts/gate.sh --fast` FAIL=0 SKIP=0；`check-behavior-intents` PASS（ACCOUNT=0）；`check-web-model-layer` 20/20；web-render（含场景 WG）PASS。

## v0.67.1 — 2026-12-18（configDir 解析单一真源：trim / env.HOME，对齐 pi-hub-client#hubConfigDir）

> 依赖 pin 不变：`pi-hub-protocol ^1.11.0`、`pi-hub-web` 精确 `0.65.0`；矩阵行 `| 1 | 0.67.1 | 0.65.0 | 0.55.0 |`；协议不变不重发。

- **配置目录解析收口**：新增 `src/config-dir.mjs#resolveConfigDir`：`PI_HUB_CONFIG_DIR`（trim 后非空）> `env.HOME`（trim 后非空）> `os.homedir()`，拼 `.config/pi-hub`，与 pi-plugins `pi-hub-client#hubConfigDir` 同口径（暂不引入 `XDG_CONFIG_HOME`）；`src/listen.mjs#defaultConfigDir`、`src/settings.mjs#defaultConfigDir`、`src/config.mjs#CONFIG_DIR` 三处同源。
- **测试**：`test/settings.mjs` 新增 4 条断言（显式值 trim / 空串与空白回落 env.HOME / 缺 HOME 回落 homedir / 三处同源）→ `SETTINGS: OK (48 passed)`。
- **门（实跑）**：`bash scripts/gate.sh --fast` FAIL=0 SKIP=0；`check-compat` PASS=10、`check-decouple` PASS=5、`check-protocol` PASS、`test/changelog.mjs` OK。

## v0.67.0 — 2026-12-18（孤儿进程回收 + keepAlive 永久豁免 + A12 棘轮/web-steer 接入 --fast）

> 依赖 pin：`pi-hub-protocol ^1.11.0`、`pi-hub-web` 精确 `0.65.0`；plugin 契约 pin 不变（`pi-mailbox 0.12.3` / `pi-session-integrity 0.10.1` / `pi-auto-unattended 6.1.1`）；矩阵行 `| 1 | 0.67.0 | 0.65.0 | 0.55.0 |`。

- **会话子进程孤儿回收（P1）**：`src/pi-spawn.mjs` 新增 `processGroupSpawnOptions()`（POSIX `detached` 独立进程组，Windows 保持 `taskkill /T`），`killChildTree` 先按进程组 `process.kill(-pid)` 再兜底 `child.kill`；`src/pi-session.mjs`/`src/registry.mjs`/`src/server.mjs` 的会话关闭与 hub 退出走 `closeAll({force:true})` 整组 SIGKILL，不再把 pi 派生的工具子进程留在 service cgroup；新增 `test/orphan-reap.mjs`（含 `--selftest` 阴控）接入 `scripts/gate.sh --fast` 与 CI。
- **keepAlive 即永久豁免（P4 #6）**：`src/auto-status.mjs#parkedExemptOf` 改为 `pendingTimers>0 || pendingBg>0 || keepAlive`，不再要求 `idleDueAt != null`（pi-auto 6.0.0 起 idle 轻推默认关）；显式 off 仍不豁免，stale parked 是唯一例外；`docs/PROTOCOL.md` 同步，`test/liveness-reclaim.mjs` 覆盖新口径与坏样本。
- **A12 入口基线收紧为棘轮**：`scripts/check-behavior-intents.mjs` 冻结基线 `A12_ENTRY_BASELINE`（android=234 / web=232 / 表内 id=14），任一指标超基线即 `A12-ratchet` 必红（只减不增）；selftest 由 8 坏/4 好扩到 10 坏/5 好（+ A12 棘轮阴控）。
- **web-steer 修现路径并接门**：`test/web-steer.mjs` 改只读并排兄弟仓 `../pi-hub-web`（拆仓后旧 `web/` 目录已删），接入 `scripts/gate.sh --fast` 与 CI；`docs/OPS-PROTOCOL.md` 补会话子进程进程组回收口径。
- **web 消费升级**：pin `pi-hub-web` 0.64.0 → **0.65.0**（渲染层隐藏 acceptance-report 报告块），`test/markdown.mjs` 同步；`package-lock.json`/README/`docs/PLUGIN-BRIDGE.md` 与 `docs/PROTOCOL-COMPAT.md` 矩阵同步。

## v0.66.0 — 2026-12-18（平台可移植性门/跨端夹具 + plugin 桥接对接 + UI confirm 超时兜底）

> 依赖 pin：`pi-hub-protocol ^1.11.0`、`pi-hub-web` 精确 `0.64.0`；plugin 契约 pin `pi-mailbox 0.12.3` / `pi-session-integrity 0.10.1` / `pi-auto-unattended 6.1.1`；矩阵行 `| 1 | 0.66.0 | 0.64.0 | 0.54.0 |`。

- **平台可移植性门（A2/A5/A6/A7/A8/A11–A15）**：新增 `check-web-model-layer.mjs`（模型层 19 文件 DOM-free + Node 无 DOM 导入）、`check-platform-boundary.mjs` + 两份白名单（server 20 文件 / android 20 文件，注释豁免/A5=A7 清单一致断言）、`check-behavior-intents.mjs`（B 级意图表 + 共享解析器 `scripts/lib/intent-table.mjs`：A11 声明定义/调用窗口、A12 入口基线、A14 渲染层同名禁定义存量归零、A15 不做登记）；跨端行为夹具 78 条（`plans/cross-platform/fixtures/intents/`）+ `parity-check.mjs` + `--lane parity`；A2 协议自足默认转绿（`../pi-hub-protocol`）；全部带 `--selftest` 阴性控制。
- **plugin 桥接层对接**：依赖精确 pin 升到 `pi-mailbox 0.12.2→0.12.3`（透传 `pi-session-inject`/`pi-session-registry 0.1.0`）、`pi-session-integrity 0.10.1`、`pi-auto-unattended 6.1.1`；新增 `docs/PLUGIN-BRIDGE.md`（桥接真源/版本表/plugin 侧重构与废置影响/未决待对接项）；契约面零变化，契约门实跑全绿。
- **UI confirm 超时二次兜底**：`src/pi-session.mjs` 在 `ui_request.timeout` 到期（TTL `timeout+5s`/15min）主动回 `extension_ui_response {id,cancelled:true}`，扩展未自带超时也不会永久挂起；新增 `test/ui-confirm-timeout.mjs`（12 断言 + 阴控）并接入 `gate.sh --fast` 与 CI；`PROTOCOL.md`/README 同步。
- **模型层/夹具/文档同步**：`check-web-model-layer` 清单随 web 模型层抽离更新到 19 文件；`test/web-model/web-ui/web-live-status/web-parity-fixtures/web-render` 同步新纯模块路径；`check-subagent-panel` 断言与 i18n/R5 真源同步。
- 回归：`bash scripts/gate.sh --fast` rc=0（FAIL=0 SKIP=0）；`check-compat` PASS=10；`gen.mjs --check`/`check-protocol --strict`/`check-i18n --web|--android --strict-zero` 全 PASS；`check-pack-install --selftest` PASS。

## v0.65.1 — 2026-12-18（空会话不再被当活跃/恢复，系统通知不算聊过）

> 依赖 pin 不变：`pi-hub-protocol ^1.11.0`、`pi-hub-web` 精确 `0.63.0`；矩阵行 `| 1 | 0.65.1 | 0.63.0 | 0.53.0 |`。

- **空会话不再进入重启快照/恢复**：`snapshotLiveSessions` 跳过无提问/无名字且未在生成的空会话；`planResume`
  对旧快照里的空会话给 `reason=empty`（有标题或 `wasStreaming` 的会话仍恢复），避免 hub 重启把新建空会话
  恢复成只有系统条的「活跃会话」。
- **系统通知不算「聊过」**：`parseHead`/`readFilePreview` 跳过 `【pi:<source>…】` 开头的 user 消息（如
  `【pi:restart:resume】`），空会话不会再被系统提示改判成非空或占用标题。
- **回归探针**：新增 `test/empty-session.mjs`（含 2 类坏样本 `--selftest`）并接入 `scripts/gate.sh --fast`。

## v0.65.0 — 2026-12-18（web 工作区 cwd 文件系统联想 + 文件夹选择器）

> 依赖 pin：`pi-hub-protocol ^1.11.0`、`pi-hub-web` 精确 `0.63.0`；矩阵行 `| 1 | 0.65.0 | 0.63.0 | 0.53.0 |`。

- **web 新建会话 cwd 联想扩到文件系统**（`pi-hub-web@0.63.0`）：输入路径按 `/v1/workspace?path=<dir>&list=1`
  做一级目录前缀补全（同时混入已有工作区候选），新增「选择文件夹」逐级浏览选择器；服务端 `/v1/workspace`
  契约零改动（新 web 只消费既有 `list=1` 形态）。
- **回归探针**：`test/web-cwd-picker.mjs`（静态 + 真 Firefox + 真 server；前缀联想 / 已有工作区标记 / 点击补全 /
  选择器进出/上一级/主目录/写回 / 页面无脚本错误），接入 `scripts/gate.sh --all`。
- **发版版本文件**：`package.json` → `0.65.0`（`pi-hub-web` pin `0.63.0`）、`package-lock.json`、本 CHANGELOG、
  `docs/PROTOCOL-COMPAT.md` 矩阵行；协议包 `pi-hub-protocol@1.11.0` 与 `PROTOCOL_VERSION=1` 不变。

## 未发布（B4 hub 瘦身：退役 boot 判定/CLI/单元/`install --boot`）

> 计划：套件根 `plans/boot-slim-b4/PLAN.md`。**不 bump `package.json` 版本**（发版另批）；
> 本版未动生产 systemd/配置。背景：boot 调度已于 2026-12-18 切流到 pi-taskboard（B3）。

- **删除（历史面，约 1,200 行）**：`src/boot.mjs`（770）、`src/cli/boot.mjs`（331）、`src/desktop-gate.mjs`（102），
  以及 `bin/pi-hub.mjs` 的 `boot` internal 命令接线与 `--wait-ready`/`--desktop-grace` 值 flag。
- **systemd 模板与安装面**：删 `systemd/pi-hub-boot{.service,.timer}.in` 与
  `pi-hub-boot-schedule{.service,.timer}.in`（4 个 / 72 行）；`src/systemd-install.mjs` 去掉
  `BOOT_*_NAME`/`boot*NameOf` 与 boot 单元渲染/安装步骤；`src/cli/install.mjs` 去掉 `--boot` 参数、
  boot timer 的 enable/提示与 `BOOT_CONFIG_FILE` import；`src/help-text.mjs` 去掉 `--boot` 与 boot timer 文案。
- **保留口径**：`POST /v1/sessions {boot:true}` 与 `PI_HUB_BOOT=1` 透传（插件启动器依赖）；
  `src/boot-cost.mjs` 的 `costFromSessionFile`/`costTodayByCwd` 并入 `src/usage.mjs`（`GET /v1/usage` 不变，
  `test/usage.mjs` 保持绿）；`uninstall` 的 `KEPT_FILES` 仍保留 `boot-sessions.json`。
- **测试/脚本**：删 `test/{boot,boot-flag,boot-schedule,boot-quota,desktop-gate}.mjs`；
  `test/{install,help-surface,workspace-inactive,hub-api-timeout}.mjs` 去掉已删面引用；
  `scripts/systemd-smoke.sh` 清理行去掉 boot 单元；`scripts/check-protocol.mjs` 移掉
  `NON_WIRE_CODES` 的本地告警码白名单项（机制保留为空表）。
- **文档**：`README.md` boot 章节改为「历史变迁」段（含保留的 `boot:true` 接口与不活跃工作区说明）；
  `docs/PROTOCOL.md` 的 `boot_config_invalid` 标 legacy。
- **协议（pi-hub-protocol）**：`boot_config_invalid` 改 `status: "legacy"`（不删，避免 diff 门判 breaking），
  `node bin/gen.mjs --write` 同步 web/android 生成物与两份 lock。

## v0.64.0 — 2026-12-18（解耦兼容门 + 发布形态门；双端 i18n 全量清零；X17/X18 交互统一；README/npm 元数据校订）

> 计划：套件根 `plans/suite-decouple-ui-i18n-r1/`。依赖 pin：`pi-hub-protocol ^1.11.0`、`pi-hub-web` 精确 `0.62.0`；
> 安卓 `0.53.0`（versionCode 82）；矩阵行 `| 1 | 0.64.0 | 0.62.0 | 0.53.0 |`。

- **单一兼容矩阵门 `scripts/check-compat.mjs`（C1..C10 + `--selftest`）**：一份门核完全部解耦错版面——契约 `protocolVersion`/sha ↔
  `pi-hub-protocol` 包版本 ↔ web/android `protocol.lock.json` + 生成物 ↔ web `piHub.protocolVersion`/`serverMin ≤ server` ↔
  server 依赖 pin 与 `PROTOCOL_VERSION`；坏样本逐类必红、仓库缺席 rc=77（SKIP 不算绿），已接 `gate.sh --fast` 与 CI。
- **发布形态门 `scripts/check-pack-install.mjs`（R1..R3 + `--selftest`）**：`npm pack` 后在无兄弟仓、无 web 的临时目录安装——`/v1/health` 200、
  静态面 404；`PI_HUB_WEB_ROOT=<web/dist>` 时静态面 200，证明旧单仓布局与内置 web 不再是发布必需。
- **双端 i18n 收口（web 硬编码 778 → 0、android 923 → 0）**：`scripts/check-i18n.mjs` web 侧新增 `--strict-zero` 与两条阴控，
  android 侧 `pi-hub-android/scripts/check-i18n.mjs --strict-zero` 同步；`web-i18n.mjs` 覆盖切语言即时生效/持久化/回退链/缺键告警，
  `test/web-*` 中文断言改键化后全绿。
- **双端交互统一与 SPEC（X17/X18）**：`docs/UI-INTENTS.md` 与 `plans/cross-platform/INTERACTION-SPEC.md` 增 X17（i18n 二期/locale 格式化）与 X18
  （悬浮 pill 方向 / 过程中部，web 已同步安卓），`test/web-ui.mjs` / `web-render.mjs` / `web-model.mjs` / `web-subagent.mjs` 补断言与阴控。
- **文档与 npm 元数据**：根/四子仓 README 与 8 份 docs 按四仓解耦重写（旧单仓路径、旧默认值、旧截图说明清零）；
  `package.json` description/keywords 去「内置 web」并指向 GitHub homepage/bugs；npm `readme` 与仓库 README 同源。

## v0.63.2 — 2026-12-18（仅 CI 工作流修正 + CHANGELOG 条目补齐；零产品逻辑变更）

> `v0.63.0`/`v0.63.1` tag 各有一次 CI/版本段校验失败，按「已发布 tag 不移动」保留为历史，改发 `0.63.2`。

- `.github/workflows/ci.yml`：单测步骤把已退役的 `node test/desktop-gate.mjs` 换成 `node test/boot-flag.mjs`（保留位 `boot:true`/`PI_HUB_BOOT` 单测）。
- `test/boot-flag.mjs`：裁剪版保留位单测（registry 透传 / env 只认布尔 true / `POST /v1/sessions` 静态接线），并接入 `scripts/gate.sh --fast`。
- 本版 CHANGELOG 补足当前版本段条目（update-check 的 currentNotes 至少 3 条）；零运行时行为变更。

## v0.63.1 — 2026-12-18（仅 CI 工作流修正：删除已退役的 `test/desktop-gate.mjs`，换成 `test/boot-flag.mjs`）

> `v0.63.0` tag 的 CI 红在 `Cannot find module test/desktop-gate.mjs`（B4 删了该测试但 `.github/workflows/ci.yml:79` 仍引用）；
> 按「已发布 tag 不移动」保留 `v0.63.0` 为历史，改发 `0.63.1` 修正工作流；零产品逻辑变更。

- `.github/workflows/ci.yml`：单测步骤把 `node test/desktop-gate.mjs` 改为 `node test/boot-flag.mjs`（保留位 `boot:true`/`PI_HUB_BOOT` 单测）。

## v0.63.0 — 2026-12-18（B4 hub 瘦身：退役 boot 判定/CLI/单元/`install --boot`；保留 `POST /v1/sessions {boot:true}`）

> 计划：`plans/boot-slim-b4/PLAN.md`；复核：独立 reviewer **PASS-WITH-NOTES**（0 P0 / 1 P1 / 3 P2；P1+P2 已修）。
> 依赖 pin：`pi-hub-protocol ^1.10.1` / `pi-hub-web 0.61.2`；矩阵行 `0.63.0 / 0.61.2 / 0.52.1`。

- **删除**：`src/boot.mjs`、`src/cli/boot.mjs`、`src/desktop-gate.mjs`、`src/boot-cost.mjs`（`costFromSessionFile`/`costTodayByCwd` 并入 `src/usage.mjs`，行为逐行一致）、
  4 个 `systemd/pi-hub-boot*.{service,timer}.in` 模板、`install --boot` 与 boot timer 安装/enable/替换逻辑、`boot` 内部 CLI 子命令、
  `test/{boot,boot-flag(旧),boot-schedule,boot-quota,desktop-gate}.mjs`；README/docs 改为「历史变迁」说明。
- **保留**（pi-taskboard 启动器依赖）：`POST /v1/sessions` 的 `boot:true` 与子进程 `PI_HUB_BOOT=1` 透传（`test/boot-flag.mjs` 裁剪版重新覆盖 registry 透传 / 只认布尔 true / 静态接线，并接入 `scripts/gate.sh --fast`）；`uninstall` 仍保留 `boot-sessions.json`（`test/install.mjs` 补断言）。
- **协议**：`boot_config_invalid` 标 `legacy`（`pi-hub-protocol@1.10.1`，不删错误码、不判 breaking）。
- **复核 P2**：README 部署表被 blockquote 切断已修（移到表后）；`workspace-inactive.mjs` 注释残句修顺。

## v0.62.0 — 2026-12-18（automation-boundaries-r1 + boot 注入单通道收敛；协议包 1.10.0）

> 计划与复核：套件根 `plans/automation-boundaries-r1/`（HUB-REPORT）与 `plans/boot-inbox-converge/`（REVIEW）。
> 依赖 pin：`pi-hub-protocol ^1.10.0` / `pi-hub-web 0.61.0`；`docs/PROTOCOL-COMPAT.md` 矩阵行同步为 0.62.0 / 0.61.0 / 0.51.0。
> 本版**未改** `systemd/**`、未重启生产 hub、未切 boot timer。

- **新增 `GET /v1/usage` 只读用量读数**（`src/usage.mjs` + 路由 + `docs/PROTOCOL.md`；`test/usage.mjs` 13 断言 + 阴控，已接入 `scripts/gate.sh --fast`）。
- **boot 注入单通道收敛**（`src/boot.mjs` / `src/cli/boot.mjs` / `README.md`）：
  - `prompt` 字段 **deprecated**：`parseBootConfig()` 只收集 `warnings`（`prompt_deprecated`），条目保留并归一 `prompt:null`；
  - `executeBoot` 不再发 prompt（移除 `promptSession` / `PROMPT_RETRY_DELAYS` / `stopSession` / `wouldPrompt`），一律 `POST /v1/sessions` 带 `boot:true`，由 pi-auto boot-brief 注入；
  - `src/cli/boot.mjs`：`--json` stdout 纯 JSON，warnings 走 stderr；
  - 测试同步：`test/{boot,boot-flag,boot-schedule,boot-quota,workspace-inactive}.mjs`。
- **协议门白名单**：`scripts/check-protocol.mjs` 把本地告警码 `prompt_deprecated` 归入 `NON_WIRE_CODES`（带理由 + selftest 条数上限），不再当作未声明 HTTP 错误码。

## v0.61.0 — 2026-12-18（dispatch-r17：重启/更新续接与远程自更新默认开 + 子代理重派提示；协议包 1.9.1）

> 计划与复核：套件根 `plans/dispatch-r17/`（s-cont 实现，独立复核 REVIEW-server-web：源码层 OK、0 P0 / 0 P1）；
> 本仓 lane 报告 `plans/dispatch-r17/LANE-release.md`。`protocolVersion` 仍 1；本版**未改** `systemd/**`、未重启生产 hub。

- **`resumeAfterRestart` 默认 true**（用户 2026-12-18 口径 A）：`src/settings.mjs` 的 `DEFAULT_RESUME_AFTER_RESTART` 改 true；
  `src/admin.mjs` 的 `resolveResumeFlag` 三源（请求 boolean > settings > env）都未给值时回落 true；显式 settings/env=0/请求 `resume:false` 仍生效。
- **`allowSelfUpdate` 默认 true**：`src/settings.mjs` 的 `DEFAULT_ALLOW_SELF_UPDATE` 改 true；`src/admin.mjs` 远程更新仅在
  `settings.allowSelfUpdate=false` 或 `PI_HUB_ALLOW_SELF_UPDATE=0` 时 403。
- **`scheduleUpdate` 未显式传 `resume` 时跟随开关/默认**：不再硬编码 `resume===true`，改走 `resolveResumeFlag`。
- **继续提示含子代理重派语义**：`RESTART_RESUME_PROMPT` 明说「正在运行的子代理也被中断…未完成的子代理请重新派发」（admin-status/admin-settings/admin-update 端点摘要同步）。
- **文档/帮助同步**：`README.md`、`docs/{PROTOCOL,FIRST-RUN,OPS-PROTOCOL}.md`、`src/help-text.mjs`、`src/cli/{restart,update,serve}.mjs` 文案与默认值对齐。
- **依赖/矩阵**：`pi-hub-protocol ^1.9.1` / `pi-hub-web 0.60.1`；`docs/PROTOCOL-COMPAT.md` 矩阵行同步为 0.61.0 / 0.60.1 / 0.50.0。
- **测试**：`test/{admin,settings,restart-resume,web-ui}.mjs` 新增默认开 / 显式 false / 摘要文案 / handoff toast 按工作区收口断言。

## v0.60.1 — 2026-12-18（仅测试修正：`status` 上限断言兼容默认 0=不限）

> dispatch-r15 把 `DEFAULT_MAX_LIVE` 改成 0（不限）后，`src/cli/shared.mjs` 的 `status` 在无配置时打印
> `上限  不限（来源 default）`，但 `test/cli-serve.mjs` 的断言仍只认 `\d+ live` ⇒ GitHub CI（无 `PI_HUB_MAX_LIVE` /
> 无本机 `settings.json`）在 r15 与其后发布的 v0.60.0 上红在 `cli-serve`，`npm pack + release` job 被 skip。
> 本版**只改 `test/cli-serve.mjs` 一处断言**（兼容 `不限` 与 `N live` 两种输出），**零产品逻辑/零运行时行为变更**；
> npm 包 `files` 不含 `test/`，v0.60.0 已发布内容不受影响。v0.60.0 的 tag 与其红 run 保留为历史（tag 不移动）。

- test/cli-serve.mjs 的 status 上限断言兼容两种输出：默认 0=不限（上限 不限（来源 default））与显式上限（上限 N live）。
- 零产品逻辑变更：只改测试一处断言，src/ 与运行时行为一字未改（npm 包 files 不含 test/）。
- docs/PROTOCOL-COMPAT.md 矩阵行服务端列同步为 0.60.1（协议包 1.9.0 / web 0.60.0 / android 0.49.0 不变）。

## v0.60.0 — 2026-12-18（dispatch-r15 + dispatch-r16：协议门/错误码补齐 + 上限口径不限 + 客户端 i18n/子代理视图配套；协议包 1.9.0）

> 计划/复核：容器仓 `plans/dispatch-r15/`（四子仓总门 50 PASS / 0 FAIL / rc=0，独立复核 PASS-WITH-NOTES）与
> `plans/dispatch-r16/`（admin-stuck）；`protocolVersion` 仍 1（只增端点字段/错误码，不改既有语义）。
> 本版**未改** update/admin-update 实现与 `systemd/**`（生产 hub 不重启）。

- **协议包 1.9.0**：`pi-hub-protocol` 端点字段 schema 二期（17 条客户端高频端点补 `request`/`response.fields`，字段面端点 4 → 21）
  + 13 个新稳定错误码（`errors[]` 107 → 120）；依赖 pin `pi-hub-protocol ^1.9.0` / `pi-hub-web 0.60.0`。
- **稳定错误码补齐（`src/**` 无 code 的 `new HttpError` 站点实测 23 处 → 0）**：`src/server.mjs` / `src/files.mjs` 13 个新 code
  （`body_too_large`/`commands_unavailable`/`empty_body`/`entries_failed`/`export_path_invalid`/`fork_failed`/`invalid_enabled`/
  `invalid_json`/`invalid_level`/`invalid_model`/`invalid_session_name`/`invalid_ui_answer`/`models_unavailable`）+ 复用既有 10 处；
  `docs/PROTOCOL.md` 错误码表同步；新门 `test/error-codes.mjs`（含 update 窄豁免与 `--selftest`）接入 `scripts/gate.sh --fast`。
- **上限口径默认不限**：`DEFAULT_MAX_LIVE` 3 → **0（不限）**，`MIN_MAX_LIVE`/`MAX_MAX_LIVE` 改 0–1_000_000（`src/settings.mjs`）；
  `GET /v1/sessions?live=1` 快照在 `maxLive>0` 时才截断；`settings-get/set` 文案与 `docs/PROTOCOL.md` 口径同步。
- **协议门加严**：`scripts/check-protocol.mjs` 增字段 schema 结构与生成物漂移校验（web/android 字段常量逐项相等）+ 阴控；
  `scripts/check-protocol-diff.mjs` 字段 schema 新增=只增、改类型/删字段=破坏 + `--selftest`。
- **web i18n 门**：新增 `scripts/check-i18n.mjs`（`--web` / `--web --selftest`：键集合双向相等、占位符一致、`error.<code>` ⊆ `ERROR_CODES`、
  硬编码 CJK 棘轮、`--shared` 报表）与 `test/web-i18n.mjs`，接入 `scripts/gate.sh --fast`。
- **测试/门**：`test/web-ui.mjs` / `test/web-render.mjs` / `test/web-subagent.mjs` / `test/protocol.mjs` 新增断言与阴性控制；
  `pi-hub-server/scripts/gate.sh --fast` 全绿；`docs/PROTOCOL-COMPAT.md` 矩阵行更新为 server 0.60.0 / web 0.60.0 / android 0.49.0。

## v0.59.0 — 2026-12-17（dispatch-r13/r14：全局 SSE 实时状态 + 附件交互 + 协议字段 schema + web 多选/固定/压缩前历史；协议包 1.8.0）

> 计划/复核：容器仓 `plans/dispatch-r13/`、`plans/dispatch-r14/`（双批总门全绿，独立复核 PASS-WITH-NOTES）；`protocolVersion` 仍 1（只增端点/字段/schema）。

- **协议包 1.8.0**：新增端点 `GET /v1/events` 全局 SSE（`global-events`）；`session-entries.clients` 补 `web`；字段 schema 二期（38 事件 `fields` + `sessions-list`/`workspaces`/`workspaces-inactive`/`session-inactive` 的 `request`/`response.fields`，`bin/schema.mjs` 单一口径，生成器产出 web `EVENT_FIELDS`/`ENDPOINT_FIELDS` 与 Android `ProtoField`/`EndpointFields`/`EVENT_FIELDS`/`ENDPOINT_FIELDS`）。
- **服务端全局 SSE（U4 根因）**：`/v1/events` 连接即发 `live_sessions` 快照并广播 `session_live/live_sessions/session_added/session_deleted`，无 `id:`/seq 不占会话回放；兼容 per-session SSE；`test/global-events.mjs`（20 断言 + 3 类阴控）接入 `gate.sh --fast`。
- **协议门**：`check-protocol.mjs` 增 schema 结构与生成物漂移校验（web/android 字段常量逐项相等）+ 阴控；`check-protocol-diff.mjs` 字段 schema 新增=只增、改类型/删字段=破坏 + `--selftest`；`extractAndroidEvents` 收窄为 `when (type/e.type/ev.type/sseFrameType)`，`extractWebEvents` 忽略 `typeof x.type === "string"` 类型守卫。
- **文档/规范**：`docs/PROTOCOL.md` 增字段 schema 节并同步 `session-entries` 客户端列；`docs/UI-INTENTS.md` I-4 android 退役；跨端 spec X10–X14 两端断言 + D11 改回已统一。
- **web 配套（0.59.0）**：过程组续段/组级闩锁、附件输入区/行内编辑卡片与已发附件预览下载、登录即连全局流 + 10s 轮询兜底、U6 设置/活跃气泡位置对调、D11 会话/轮次多选与批量分享删除、固定会话/工作区 + 压缩前历史只读视图。
- **测试/门**：web-ui/web-render/web-live-status/web-model/session-live/session-inactive 等断言与阴性控制；`pi-hub-server/scripts/gate.sh --fast` 50 PASS；`dispatch-r13/gate.sh --lane all` 33 PASS、`dispatch-r14/gate.sh --lane all` 24 PASS。

## v0.58.0 — 2026-12-17（dispatch-r12：会话不活跃/判活三态回收 + U6 服务端根治 + web 细调与行内编辑；协议包 1.7.0）

> 计划与复核：容器仓 `plans/dispatch-r12/`（S1/S2/S3/W1/W2/A1/A2/A3/C1；`gate.sh --lane all` PASS，复核 `REVIEW.md`）；`protocolVersion` 仍 1（契约只增端点/字段/事件 clients）。

- **协议包 1.7.0**：新增端点 `POST /v1/sessions/:id/inactive`（body `{inactive:boolean}`，非布尔 400 `invalid_inactive`、未知会话 404 `session_not_found`）；`settings-get/set` 与 `live_sessions`/`session_live` clients 补 `android`；sessions 摘要行只增 `inactive`/`liveness`。
- **会话级不活跃**：`sessions-inactive.json`（0600 原子写/坏文件降级空表）+ `inactive:true` 写标记并 stop live 进程（只 stop 不删文件/不发 `session_deleted`）+ `inactive:false` 幂等删标记不 spawn；显式打开/续会话与 `DELETE ?delete=1` 成功清标记；`planResume` 跳过已标记会话（reason=`inactive`）。
- **判活三态与回收细化**：`liveness`（active/parked/inactive，active 优先永不当待唤醒/可回收）+ `parked` 仅 idle+parked 为 true；live 行/`session_live`/`live_sessions` 只增 `liveness`，`/v1/health` 只增 `liveByLiveness`；2s 对账扫描变化才广播；`OFF_IDLE_MS`(30s)/`PARKED_GRACE_MS`(5min)/`STALE_ACTIVE_MS`(2h) 可 env 注入，周期 reaper 覆盖显式 off/dead-idle/stale parked/生成中超时（reason=`stale`）；handoff `stopOld:true` 投递成功后真 stop 旧 live 移出，旧行保留 `live:false`+`handedOffTo`，`handedOffTo` 旧会话非 active 强制 inactive；`auto-status` 同时接受 auto contract v1/v2。
- **U6 服务端根治（/tree 回滚显示错乱）**：`LiveSession.resetRing()` 在 `/tree` 成功后清空 ring 并按活动路径重算 `turnIndex/messageIndex`（spawn/resume 由 `adoptCounters` 从活动路径种入；attach tailer 换叶检测 `parentId` 跳变同样 resetRing+重算）；`rewind-live-ring.mjs` 18 断言 + 5 阴控接入 `gate --fast`。
- **web 0.58.0 配套**：会话级不活跃回收/复活入口与徽标；`live-slot` 与搜索栏并列、工具栏一行 + 排序短暂气泡、composer 上下两行三列；组头活跃蓝转圈/未读绿点、会话行去前置转圈/缩进、状态文字徽标（生成中/待唤醒/不活跃）；✎/回滚统一行内编辑（取消/发送，发送才同会话 `/tree`+prompt）；U6 客户端回放水位兜底；依赖 pin `pi-auto-unattended 5.2.0`。

## v0.57.1 — 2026-12-16（客户端消费生成契约端点表 + android I-4 + 跨端门拆仓修复；协议包 1.6.0）

> 计划与复核：容器仓 `plans/protocol-ui-unify-r1/`（W-P/W-A/W-U/W-G/W-F 五 lane + R-1 交互差异审计；独立 reviewer PASS，P1 已修）；`protocolVersion` 仍 1（仅生成器增 `ENDPOINT_PATHS`，契约字节未变）。

- **协议包 1.6.0（生成器）**：`pi-hub-protocol/bin/gen.mjs` 给 `ProtocolGenerated.kt` 增生成物 `ENDPOINT_PATHS: Map<String, String>`（契约 77 条 id→path 模板，按契约顺序）；web 生成物与既有常量逐字节不变；两份 `protocol.lock.json` 的 packageVersion 随包版本更新为 1.6.0。
- **web 端点拼装消费生成表**：新增手写 `protocol-path.js#endpointPath(id, params)`（与契约包同口径：`:name` 占位 `encodeURIComponent`，未知 id/缺参/多参抛 `RangeError`）；13 个模块 56 处调用点从 `/v1/...` 字面量改为契约 endpoint id（查询串与方法不变）；`app.js` 保持 ≤400 行，`composer.js`/`messages.js` 拆出 `ui-request.js`/`message-parts.js` 回落 ≤800 行。新门 `test/web-protocol-paths.mjs`（含 9 类 selftest 坏样本）接入 `scripts/gate.sh --fast` 与 CI。
- **android 端点拼装**：新增 `ProtocolPaths.kt#path(id, ...)`（`URLEncoder` 编码，未知 id/缺参/多参/重复参抛 `IllegalArgumentException`）；`Api.kt` 54 处调用点改走契约 id；`protocol-check.mjs` 增「Api.kt 无契约端点路径字面量残留」判据与 selftest 坏样本；新增 `ProtocolPathsTest` 7 条。
- **android I-4「收起全部过程 / 展开全部过程」**：按会话持久化 prefs `processFolded`；`ProcessExpand.kt` 的 `foldedAll` 为最高优先级（压过 auto 展开与单组态，流式新组继承折叠）；顶栏 ⋯ 菜单项 + `// intent:I-4` 标记；切换走既有回锚通道一次 `scrollToItem`；`ProcessFoldTest` 8 条、`check-ui.sh #102`；`plans/client-intent-r1/INTENT.md` 与 `docs/UI-INTENTS.md` 同步。
- **跨端门修拆仓路径**：`plans/cross-platform` 的 `spec-check`/`api-parity`/`INTERACTION-SPEC.md` 迁到四子仓布局（旧路径兜底映射有 selftest）；`api-parity` 修未定义 `WEB` 并改从 `pi-hub-protocol/endpoints.json` 取 id→path；`check-protocol.mjs`/`api-parity` 均识别 `endpointPath("id")`/`ProtocolPaths.path("id")` 消费形态，未知 id 判红。
- **门/测试**：`web-ui.mjs`/`web-subagent.mjs` 断言升级为同时接受字面量与契约 id 形态；`check-ui-intents.mjs` 修拆仓后 selftest 扫描面回落；`scripts/gate.sh --fast`、跨端 spec/api/selftest、`check-ui.sh`、android 单测 896 tests 全绿。

## v0.57.0 — 2026-12-16（server `/tree` 错误码与 `/history` 树缓存 + web 折叠竞态/过程组稳定）

> 计划与复核：容器仓 `plans/backlog-p2-r1/`（三条 lane：S1/W1/A1，reviewer 独立复核均 PASS）；零协议变更（protocol 1.5.0）；版本组合 server 0.57.0 / web 0.57.0 / android 0.45.0。

- **server `/tree` 两条未生效 409 补稳定 code + hint**：`navigateSessionTree` 的「prompt 未被扩展处理」与「leafId 与目标 parentId 不一致」两分支改回契约已声明的 `busy` 并附中文 `hint`（含具体原因），`docs/PROTOCOL.md` 错误码表/`/command` 段同步；`test/rewind-tree.mjs` R7 断言与 `--selftest` 坏样本同步。
- **server live `/history` 树缓存**：`get_entries`（无 since）1 s TTL 缓存 + 会话状态指纹（id/sessionFile/seq/lastActivity/status/isStreaming/isCompacting/messageCount/closed）失效 + `requireLive` 写入口与 `/tree` 前后显式失效 + generation 防并发旧回填；活动路径/分页/total/响应字段口径不变。新增 R11a–d 缓存断言与 3 个 selftest 坏样本。
- **web `dataset.auto` 消费竞态加固**：`setDetailsOpen` 记目标开合值（保留 `fold` 补偿语义），toggle 处理器按回声归因（`isAutoToggleEcho`），不再把连续程序化翻转误判为用户手动写入 `touched`/`rememberFold`。
- **web 过程组 ordinal 平移修复（Finding-9）**：同一 message 内正文块空→非空不再把后续过程块切到新组/换 key（`grp:<turnKey>:<ordinal>` 稳定、既有 DOM 不重建）。
- **门**：`test/{fold-memory,web-model,web-render}.mjs` 新增断言与阴性控制；`rewind-tree --selftest` / `fold-memory --selftest` / `web-model --selftest` / `web-render --selftest` 全绿，`PI_HUB_WEB_ROOT=pi-hub-web node test/web-render.mjs` 101 PASS。

## v0.56.1 — 2026-12-16（web 工作区「新建会话」独立缓冲区：反复点 ＋ 不清空）

- **web 新建会话缓冲区**：工作区分组 ＋ / 指定工作区表单新建的会话打开时草稿键走 `n:<cwd>`（该工作区的「新会话窗口」缓冲区，含文字 + 附件，与安卓 `newChat(workspace)` 同口径），不再用一次性的新会话 id 做键（空会话在抽屉被 `hide_empty=1` 隐藏 ⇒ 每次点 ＋ 都换新键、缓冲区被清空）。首条消息成功发出后草稿键归到该会话 id（`s:<id>`）并清空 `n:<cwd>`，后续跟聊草稿按会话隔离；`openSession(id, draftKey?)` 支持调用方传草稿键（默认仍 `s:<id>`）。
- **测试/门**：`test/web-drafts.mjs` 新增 4 条判据（新建会话落在 `n:<cwd>`、再点 ＋ 文字与附件仍在、不串已有会话草稿）+ 阴性控制 `newSession`（改回一次性 id 键必红）；`test/web-ui.mjs` / `test/web-new-session.mjs` 的 `openSession` 静态断言随新签名更新。
- **兼容/范围**：零协议变更（protocolVersion 仍 1 / protocol 1.5.0）；安卓 `newChat(workspace)` 早就是 `n:<cwd>` 口径，无需改动；`scripts/gate.sh --fast` / `web-render` / `web-model` / `web-build` / `web-drafts --selftest` 全 PASS；发布 pi-hub-web@0.56.1，server 依赖同步锁到 0.56.1。

## v0.56.0 — 2026-12-16（活跃工作区细粒度增量：additive SSE + web 就地 patch；协议包 1.5.0）

> 计划与复核：容器仓 `plans/workspace-live-status-r1/`（与 pi-plugins 侧 agent 两轮 mailbox 协调：插件侧无改动面，只守 additive/降级边界）；协议包 1.4.1 → 1.5.0（只增事件，protocolVersion 仍 1）。

- **服务端两条 additive 全局 SSE 帧**（无 `id:` 行、不占会话 `seq`，与 `session_added` 同层走 `newSessionClients`）：`live_sessions`（连上 `/events` 的 `live` 边界后补一帧全量快照，断线重连对账）、`session_live`（registry 里 live 会话 open / status 变化 / stop / idle reap / evict 时广播；字段 `id,cwd,live,status,lastStatus,isStreaming,isCompacting,updatedAt,reason?,ts`；`live:false` 的 `reason` 为 `stop|reap|evict` 且 `cwd` 仍取自会话）。registry 新增 `onLiveEvent` 观察口（按 status/isStreaming/isCompacting 去重，重复同状态不刷帧）；`/v1/health`、`/v1/workspaces`、既有帧形状零改动。
- **web 细粒度增量更新**：新增 `web/live-status.js`（纯状态层 + 轻 DOM 层）——收到 `session_live`/`live_sessions` 只 patch 受影响会话行徽标/状态点与该工作区组头 `.group-live` 绿点（组头判据一律按组内行数据 + live 集合 recompute，不做 `±1` 增量计数；同帧重复到达幂等），当前会话自己的 `status`/`settled` 也走同一增量 path，不整表重拉/不整棵重画/不丢滚动与搜索态。`live_sessions` 语义 = 全量替换（快照外的旧 live 行置 `live:false,lastStatus:"done"`）。
- **降级与收敛**：未知工作区路径 / 组 live 归 0 / 60 s 未整表收敛时触发 1.5 s 节流（未知路径另记 60 s TTL，重拉后仍未知不重复触发）的 `loadSessions()` 兜底；老服务端不发新帧 ⇒ 行为与之前完全一致（纯退化）。增量期间不主动重排工作区顺序（`lastUsedAt desc → path asc` 在兜底 relist 收敛），此取舍写进 `docs/PROTOCOL.md`。
- **契约/生成物**：`pi-hub-protocol/endpoints.json` `events[]` 增 `live_sessions`/`session_live`（`clients:["web"]`）+ 两条 `fixtures/sse/*.json`；`docs/PROTOCOL.md` 事件表同步；`gen-protocol --write` 同步 web/android 生成物与两份 `protocol.lock.json`（安卓为生成物机械同步，无行为改动）。
- **hub 判活 × pi-auto 联动（parked ≠ 可回收空闲）**：新增 `src/auto-status.mjs`（只读 `pi-auto-unattended/contract`，版本 `AUTO_API_VERSION=1`；解析不到/版本不符/坏 JSON/身份不符一律 fail-open ⇒ `parked=false` 回到现状，不复制 auto 状态字段表）。`registry.mjs` 的 `#isEvictableIdle` 加 parked 闸（`reap(IDLE_MS)` 与 `evictIdle` 同一口径；只影响 `onlyIdle` 资格，不改 lastActivity 阈值；显式 stop/inactive/delete 照常；429 文案增 `parked N`）；`server.mjs` live 行/`/v1/sessions?live=1`/`session_live`/`live_sessions` 增 `parked:boolean`，`/v1/health` 增 `parkedLive` 与 `autoStatus`（只增字段）；web 对 `live && parked` 行徽标显示「待唤醒」（组头活跃绿点口径不变）。依赖 `pi-auto-unattended@5.1.0`（精确 pin；contract 子路径纯 `.mjs`）。新增 `test/hub-auto-liveness.mjs`（含 `--selftest`）与 `test/pi-auto-contract.mjs`（无 contract 时 77 诚实 SKIP）。
- **门**：新增 `test/session-live.mjs`（真 HTTP+SSE，含 `--selftest` 两条阴控）与 `test/web-live-status.mjs`（纯状态 + 组头判据，含 `--selftest` 两条阴控），接入 `scripts/gate.sh --fast`；`scripts/gate.sh --fast` / `web-render` / `web-model` / `web-ui` 全 PASS。

## v0.55.2 — 2026-12-16（拆仓独立运行 / live turnIndex 对齐 / 回放去重 / 过程组只展开最近块）

> 计划与复核：hi-hub 容器仓 `plans/`（零协议变更，协议包仍 1.4.1 / protocolVersion 1）；三仓各自独立版本（server 0.55.2 / web 0.55.3 / android 0.44.0）。

- **拆仓独立运行**：`pi-hub-protocol` / `pi-hub-web` / `pi-hub-android` 拆成并排独立仓；服务端按兄弟仓路径解析（`PI_HUB_*_REPO` 可覆盖），依赖 `pi-hub-web@0.55.3`，CI 并排 checkout；兼容矩阵同步为 server 0.55.2 / web 0.55.3 / android 0.44.0。
- **live turnIndex 改按 user 消息推进**：`turn_start` 只表达思考状态，不再推进 `turnIndex`（pi 带工具的一轮会发多次）；`user` 的 `message_start` 才推进，与历史/attach 口径一致，避免 live key 漂移导致回放时旧消息被追加到末尾。`test/events-passthrough.mjs` / `test/web-render.mjs` 补断言。
- **web 回放去重按内容签名**：`net.js#consumeReplayFrames` 对已完成 `assistant_message` 按「正文+思考+工具 id」签名认领历史已有消息，仅思考/工具的消息也不再重复追加（避免汇报之后凭空多出过程组）。
- **web 过程组内默认只展开最近一次**：`processLatest` 标记组内最后一块，思考块/工具卡 `auto` 改读此标记；移除 `fold-memory.js` 的 `latchAutoShown` 兜底闩锁与死状态；`test/web-ui.mjs` 断言/阴控同步更新，`test/fold-memory.mjs` 改钉「本轮收起」语义。
- **web 排队消息不再显示为已发送气泡**（web v0.55.2）：`disposition:"queued"` 时移除乐观气泡并只保留排队条；附件登记不变，撤回并编辑仍能还原。
- **门**：`node test/web-ui.mjs` / `--selftest`、`test/fold-memory.mjs`、`test/web-render.mjs`、`test/changelog.mjs`、`scripts/gate.sh --fast` 均 PASS。

## v0.55.1 — 2026-12-16（子代理只读提示对齐 / turnGroupAuto null 安全 / 升级中断信号转发 / 测试漂移）

> 计划与复核：`plans/r14-fixups-r1/`（零协议变更，协议包仍 1.4.1 / protocolVersion 1）。

- **web 子代理只读提示对齐安卓**：`steerUiState` 增 `showReadOnlyNote = !enabled`，`renderSteerUi` 按它隐藏 `#subagent-view-note`——caps 含 `subagent-steer` 时不再显示「只读（续跑请在主机上用 subagent_resume）」旧文案（与安卓 `SubagentPanel.kt:177`/`SubagentUi.kt:245` 同口径）；旧服务端（caps 缺失）仍保留静态默认可见。`test/web-subagent.mjs` 补三态断言 + DOM 接线/静态默认断言 + 阴控，并修 `complete.meta` 漂移断言（toolCount null 不显示工具段）。
- **`turnGroupAuto(null)` 不抛**：`web/model-view.js` 解构改 `input ?? {}`；`test/web-model.mjs` 加 null 样本与第二阴控（无兜底解构必红）。
- **升级命令收到 SIGINT/SIGTERM 转发进程组**：`runUpdateCommand` 接管 `SIGINT`/`SIGTERM`（可注入 `signalTarget`），先向 detached 子进程组发 `SIGTERM`、grace 后 `SIGKILL`，resolve `{ok:false, interrupted, error:"interrupted by …"}` 并摘除监听；CLI `upgrade()` 打印「升级被中断」+ 尾日志，返回 130（SIGINT）/143（SIGTERM）。`test/update-cli.mjs` U9 补转发/中断/SIGKILL 升级/监听清零断言与阴控。
- **测试收口**：`test/admin.mjs` 阴控措辞与实际行为对齐（P2-3）。
- **门**：`r14-fixups-r1/gate.sh --lane all` 11 步 PASS（含 `scripts/gate.sh --fast`），独立 reviewer PASS（P0/P1=0）。

## v0.55.0 — 2026-12-15（子代理热区/过程组标题/排队撤回回显/流式与排队编辑/斜杠子命令/更新重启续接）

> 计划：`plans/{subagent-hotzone-fix-r1,process-stats-dividers-r1,queue-retract-echo-r1,web-stream-queue-edit-r1,slash-subcommand-r1,restart-update-resume-r1}/`（零协议破坏，协议包仍 1.4.1 / protocolVersion 1）。

- **子代理热区与计数**：workflow 容器 run（`mode:"workflow"`）不再与子 run 双计/重复展示；web `turnCount/toolCount=null` 不显示 0；`workspaceHotZone` = 当前排序前 N ∪ live>0 ∪ 当日 lastUsedAt ∪ activePath。
- **web 过程组标题/分隔线**：过程组标题统一 `过程 · 思考 N 轮、调用工具 M 次`（流式草稿实时计数）；`.thinking-body`/`.tool-body` 上下 `1px dashed` 分隔。
- **排队撤回回显**：排队乐观气泡标 `queued`；撤销/清空/队列帧同帧摘对应气泡（`queuedEchoIndex`）；`web-render` 场景 M 回归。
- **流式与排队编辑**：刷新后流式思考前缀不丢（`applyReplayText` / `consumeReplayFrames`），key 失配回放按文本认领并丢弃已落盘汇报重复气泡；排队附件登记/剥离尾注/单条编辑（✎）恢复附件与文字落点，4 条阴控。
- **斜杠子命令**：扩展命令 `/auto on` 等走 `/command` 透传；`/v1/commands` 只增 `subcommands` 字段；web 子命令候选与补全；文档 `docs/slash-commands.md`。
- **更新/重启不再卡 10 分钟**：默认硬超时从 10min 调低到 **2min**（`PI_HUB_UPDATE_TIMEOUT_MS` 可覆盖）；更新命令注入非交互 env（`GIT_TERMINAL_PROMPT=0`、`ssh -oBatchMode=yes`、`npm_config_yes=true`），detached 进程组超时先 SIGTERM 再 SIGKILL，stdout/stderr 实时转发并保留尾日志用于失败诊断，CLI/后台跑都带心跳、阶段与耗时；重启步骤（stop/start/systemd/health）逐条打印耗时，`/v1/health` 等待逐秒报进度、超时明确报错。
- **重启重建会话投「继续」提示**：`applyResume` 对成功 `resumed` 的会话各投一条 `【pi:restart:resume】…继续…` 系统提示（5s 超时、单 sessionId 一次/幂等，失败/超时记 `continueSkipped` 不拖垮其它会话，`interrupted.json` 标 `continueNotified`）；skipped/`resume:false` 不投。
- **测试**：`test/update-cli.mjs --selftest` 7 组坏样本全红（含去 BatchMode / 超时不 SIGKILL 两组新阴控）；`test/admin.mjs`/`test/restart-resume.mjs` 新断言；`web-search-backfill` 正则上限放宽。

## v0.54.0 — 2026-12-15（attach 去重 + 过程组不反复折叠 + 回滚改原地换叶 + 搜索一键清空）

> 计划：`plans/suite-followup-r1/PLAN.md`、`plans/process-group-fold-r1/PLAN.md`、`plans/hub-rewind-tree-r1/PLAN.md`、`plans/search-clear-r1/PLAN.md`（零协议变更，协议包仍 1.4.1）。

- **attach 记录去重（R2）**：`src/attached-session.mjs#emitRecord` 按 `rec.id` 做有界 FIFO 记账（`ATTACH_EMITTED_MAX=4096`），重同步/重读不再重发同一 message（不 emit、不推进 turnIndex/messageIndex/messageCount/state）；无 `rec.id` 旧记录保持旧行为；`test/owner-attach.mjs` 新增 5 用例（52 passed）。
- **web 过程组流式不再反复折叠/展开**：组级 auto 改 `turnGroupAuto({hasStreamingItem,isTailTurn,sessionStreaming})`（`web/model-view.js`）+ `hooks.turnRunning`，末轮跨 message/工具段保持展开、仅在 `settled` 收敛一次；块级思考/工具卡加 `latchAutoShown` 自动展开闩锁（跑完/定稿不再自动收）；`settled` 先 `setStreamingUi(false)` 再 `patchItem`；用户折叠/收起本轮/收起全部优先级不变。`test/web-render.mjs` 新场景 N + selftest 旧形状必红。
- **回滚/回滚并编辑改回「同会话原地换叶」**：新增 hub 扩展 `extensions/hub-tree.js`（`/hub-rewind <entryId>` → `ctx.navigateTree(entryId,{summarize:false})`），builtin `/tree <entryId>` 落地（不换 session id/文件、不写 lineage、不广播 session_added；显式分叉仍走 `/fork`）；`/history` 对 live 会话按 `get_entries` 活动路径回溯（`activeHistoryMessages`，根回滚 leaf==null 返回空历史，attach 回 409 `attached_read_only`）；web 回滚刷新丢 `live:true` 旧项（`renderHistoryPreservingLive({keepLive:false})`）；`EditResend` 失败回填语义保留。
- **fork 子代理血缘**：`src/subagent-runs.mjs` 归属接受当前会话及祖先链（`parentSession` + `hubParentOf`），`childSessionOf` 允许祖先 sessionRoot（越界仍拒）；`forkSession` 有活跃子代理时先返 409 `busy` + hint（避免 pi-subagents `session_before_fork` 确认框 30s 超时）；新增 `test/rewind-tree.mjs`/`test/history-tree.mjs`/`test/subagents-fork-lineage.mjs`。
- **搜索一键清空（web）**：`#session-search` 旁增 `#btn-search-clear`（`aria-label/title="清空搜索"`，仅非空可见），点击清值 + `state.search=""` + `olderBannerDismissed=false` + `renderDrawer()` + `scheduleSearchBackfill()` + 回焦；隐藏 webkit 原生 cancel；`searchClearVisible` 纯函数 + 场景 SC。
- **P2 清理**：删死状态 `searchTotal`；`sessionTruncated` D4 注释留痕；组尾计数未知显示「加载更早会话」；`workspaceOlderLabel(0)` 显示「加载更早工作区」；`package.json#files` 增 `extensions`；`plans/hub-gaps/gate.sh` A2 允许根依赖 `pi-hub-protocol`。
- **门**：hub `gate --fast`、`hub-gaps --all`、`rewind-tree --selftest`、`web-rewind --selftest`、各 lane 门与独立 reviewer 复核均 PASS（P0/P1=0）。

## v0.53.0 — 2026-12-15（web 抽屉分页下沉 + 缓存口径修复 + 排队撤回）

> 计划：`plans/dispatch-r11/PLAN.md`（波 2 W2 + 波 3 W4）。

- **抽屉缓存口径**：非翻页 `loadSessions` 改 upsert 合并（不再整块覆盖已翻窗口）；`olderBannerDismissed` 只在显式刷新/搜索词变化时清；`searchTotal` 与 `sessionTotal` 分离；读 `state.sessionTruncated` 接入横幅判据。
- **会话翻页下沉到工作区组内**：组内「加载更早会话」走 `GET /v1/sessions?cwd=…&before=…&hide_empty=1`（三态 cursor/total/loading，幂等合并）；抽屉一级横幅改语义为「加载更早工作区（不活跃 N 个）」（不活跃口径同 Android `WorkspaceTier` DORMANT 档）。
- **web 排队撤回（D6 / TUI alt+up 语义）**：处理 SSE `queue` 帧入 `state.queue`；输入框上方排队条（每条 `×` → `POST /queue/remove`、「撤回并编辑」→ `POST /queue/clear`）；`Alt+Up` 走 `/queue/clear`，文本按 steering 在前、followUp 在后以空行连接接在现有草稿**之前**回填；toast「已取回 N 条排队消息」/0 条「没有可撤回的排队消息」。
- **协议包 1.4.1**：`/v1/sessions/:id/queue/{clear,remove}` 的 `clients` 增 `web`（只增元数据，protocolVersion 仍 1）；生成物与两份 lock 重生。
- **测试/门**：`web-model`/`web-ui`/`web-render` 新增场景 L/M 与阴性控制（缓存整块覆盖、dismissed 误清、组内退回客户端切片、clear 换 remove、草稿覆盖而非前置、0 条弹错文案）均实测红后复原。

## v0.52.0 — 2026-12-15（hub 空闲回收不杀活跃会话 + 等待件 lease 续活 + 协议夹具补齐与门接线）

> 审计与修复：`plans/suite-triage-r1/PLAN.md`、`plans/decouple-g5-r1/PLAN.md`。

- **空闲回收只回收可回收空闲会话**（`src/registry.mjs#reap`）：改用 `onlyIdle: true`（复用 `#isEvictableIdle`，真实形状走 `state ?? session`），流式中/压缩中会话即使 `lastActivity` 陈旧也不再被 `stop("idle")`；`evictIdle` 口径不变。`docs/PROTOCOL.md` 补充「等待件持有者应周期性 `POST /v1/sessions/:id/lease` 续活」。新增 `test/registry-evict.mjs` 用例（陈旧 streaming/compacting reap=0、陈旧 idle 仍回收、`touch()` 后续活）含阴性控制。
- **协议夹具补齐（G5）**：新增 `protocol/fixtures/errors/{fork_anchor_unresolved,invalid_inactive,invalid_path}.json`（errors 104/107 → 107/107）；`protocol/fixtures.test.mjs`、`protocol/test.mjs`、`test/web-fixtures.mjs`、`scripts/gen-protocol.mjs --check` 接入 `scripts/gate.sh --fast` 与 CI（此前未接门，漏补夹具无人发现）。
- **根包依赖与发布元数据**：根 `package.json` dependencies 补 `pi-hub-protocol ^1.4.0`（`check-protocol` 取数改走 `source=package`）；`pi-hub-protocol` 1.4.0（随包 fixtures 补齐）、`pi-hub-web` 0.52.0（`piHub.serverMin` 上调到 0.51.0，实际已依赖 `/v1/workspaces/inactive`）；`docs/PROTOCOL-COMPAT.md` 矩阵同步。
- **安卓生成物**：夹具快照与 `protocol.lock.json` 随协议包 1.4.0 重生（安卓 app 版本不变）。

## v0.51.0 — 2026-12-15（工作区不活跃标记 + boot 定时竞态修复 + 协议包 1.3.0）

> 用户 2026-12-15 09:1x 口述（计划：`plans/mobile-ux-r1/PLAN.md`、`plans/median-boot-forensics-r1/PLAN.md`）。

- **工作区「不活跃」标记**（mobile-ux-r1 契约 A）：新模块 `src/workspace-inactive.mjs`（`~/.config/pi-hub/workspaces-inactive.json`，0600 原子写，读坏降级空表）；`GET /v1/workspaces` 每行只增 `inactive` 布尔；新路由 `POST /v1/workspaces/inactive {path,inactive}`（400 `invalid_path`/`invalid_inactive`，`true` 时停掉该工作区全部 live 会话——只 stop 不删文件、不发 `session_deleted`，回 `{ok,path,inactive,stopped,failed}`）；`pi-hub boot` 判定链在 `disabled` 后、`existsDir` 前 `skip reason=inactive`。
- **web 侧**：抽屉新增「已标记不活跃（N）」折叠段 + 组菜单「标记为不活跃 / 取消不活跃标记」（切走当前会话、切回自动复活）；I-5「收起本轮」左缘居中浮动 pill（仅折当前轮、后续新块不重开、走 R4 补偿回锚）；意图真源 `INTENT.md`/`UI-INTENTS.md`/`check-ui-intents.mjs` 槽位同步为 `left × center`。
- **协议包 1.3.0**：`endpoints.json` 新增 `POST /v1/workspaces/inactive`、错误码 `invalid_path`/`invalid_inactive`（只增，protocolVersion 仍 1）；生成物与两份 `protocol.lock.json` 重生（sha `2e0d0a7e…`）。
- **boot prompt 失败不再反复拉起**（median-boot-forensics-r1 §2）：有 `prompt` 的条目建会话不再带 `boot:true`（避免 boot-brief 与 prompt 双投 ⇒ 409 `prompt_rejected`）；`executeBoot` 对同一会话重试 prompt 至多 3 次（退避 500/1000/2000ms），仍失败则停掉本次刚开的会话并返回 `skip reason=prompt_rejected`（带 `openedId`）；one-shot `at` 条目 open 成功但 prompt 被拒也写 `boot-state.json` 的 `runs` 去重（不计当天 kickoff 成功数），避免 5 分钟 tick 重复 spawn。

## v0.50.0 — 2026-12-15（web：跳转条真悬浮 + 折叠态记忆 + 阅读焦点锚定 + 六报项修复 + update 瘦身）

用户 2026-12-14 报项（计划：`plans/{web-fix-r2,web-scroll-anchor-r1,cli-update-r1}/PLAN.md`）。

- **跳转条真悬浮**（web-fix-r2 P7）：`↑ 最早` / `↓ 最新` 两条占位横条改 absolute 零高浮层（`pointer-events:none`，胶囊 `auto`，`#messages` 上下预留 44/48px 可达）；正文可视高度比 0.791 → **0.852**，常驻占位条 80px → **16.8px**；只读提示搬回 composer 流内行。
- **折叠态记忆**（web-fix-r2 P7b）：新叶子 `web/fold-memory.js`（`rememberFold/recallFold/clearFoldMemory`，未命中 `null`），点「↑ 最早」/「加载更早」整屏重画后过程组与思考/工具子块展开态逐一回放，切会话清表。
- **阅读焦点锚定**（web-scroll-anchor-r1）：新叶子 `web/scroll-anchor.js`（阅读锚 R1 + 跟随闸 R2 + 折叠补偿 R3 + 互斥 R4 + 纯函数 R5）；真实 SSE 流式 8 次高度增长期间上翻视口 `scrollTop` 恒定、不再被反复拽到底部；折叠补偿兜底定时器防 `compensating` 卡死。
- **六报项修复**：空壳 `.msg` 不再吃 gap（360→12px）、模型/强度档下限 56/90px、markdown 表格行内代码 `|` 不再切列、侧栏 264px 且刷新键并入排序行、回滚「写时生效」（发送才 fork，生成中拒绝）、附件图片横排换行。
- **`pi-hub update` 交互瘦身**（cli-update-r1）：安装前缀只首次确认、被打断会话列名字+pid（live 行只增 `pid`）、先问重建 y/N 再问继续、changelog 在 update 时给出；修 `probeLiveSessions` 按不存在的 `row.live` 筛选导致明细恒空。
- **测试/门**：`install.mjs` 夹具剔除宿主 `PI_HUB_UPLOAD_DIR`、v0.49.1 changelog 补条目、`install`/`update-check` 接进 `gate --fast`；`web-render` 新增场景 H-LIVE D 与 CSS-GEOM 几何门（各带阴性控制）。

## v0.49.1 — 2026-12-14（协议包 1.2.0 重发：契约 sha 已变，旧包对不上）

- v0.49.0 把 fork 错误码 `fork_anchor_unresolved` 写进契约后，`protocol/endpoints.json` 的 sha 从 `8c53722c…` 变成 `7e57272c…`，而 registry 上的 `pi-hub-protocol@1.1.0` 仍带旧契约。
- 安卓 CI 的 `Protocol self-sufficiency` 步（`^1.1.0` + `--require-contract`）因此正确报红；本版把协议包提到 **1.2.0** 重发。
- 两份 `protocol.lock.json` 的 `packageVersion` 跟着重生（契约字节未再变），`docs/PROTOCOL-SYNC.md` 与安卓 CI 的版本范围同步到 `^1.2.0`。

## v0.49.0 — 2026-12-14（web：过程改轮级 + 附件卡片/预览 + 会话页固定框瘦身 + fork 锚点修复）

用户 2026-12-14 14:2x–16:3x 四报项（计划：`plans/{web-process-turn-r1,web-attachments-r1,web-layout-r1,fork-anchor-r1}/PLAN.md`）。

- **「过程」组改轮级（对齐安卓）**：组边界改成 `user`（换轮）与「正文非空的 assistant」（收组）两处；
  组内容 = 本轮所有 thinking + 工具卡，组 key 冻结 `grp:<turnKey>:<ordinal>`（重贴复用同一节点）；
  组头 N = 本轮工具合计。**B-1**：正文为空的中间消息不再挂 meta/usage 行、不留空块高度
  （用户 16:26 截图的一大片空白；实测空块高度 0px）。
- **附件卡片化**：`web/attachments.js#splitAttachments` 只剥尾部 `[附件] <path>` / `📎 <name>` 行（与安卓同口径）；
  气泡之上渲染卡片（图标 + 文件名 + 类型·大小），图片直显缩略图（≤160px）；点非图片 ⇒ `#attach-preview`
  侧栏预览（≤512KB 纯文本，不渲染 HTML），点图片 ⇒ `#image-viewer`（`Esc` 逐层关）；UPLOAD_DIR 之外的路径
  明确降级文案。
- **会话页固定框瘦身**：`#session-actions` 并进顶栏图标区；「加载更早」并入「↑ 最早」同一条；
  「未运行·发送即启动」并入「↓ 最新」同一条；输入区收成一行（紧凑下拉）。真 DOM 棘轮：
  正文可视高度 **466px/0.583 → 612px/0.765**，除顶栏外固定条 **169.8px/5 条 → 80px/2 条**，顶栏仍 49px；
  420px 窄屏 0.766 且无横溢。
- **fork 锚点**（配合安卓 v0.39.0）：web 优先发 `entryId`，`userIndex` 只在历史完整时发出（否则明确拒绝）；
  服务端不再静默把不可解析的锚点改成「最后一条 user 消息」，改回 `400 fork_anchor_unresolved`，
  响应新增 `anchor` 字段。错误码只增，`protocolVersion` 仍 1。
- 读数：`web-ui` OK（含 21 条附件纯函数矩阵）、`web-render` PASS（场景 A–G + 四轮阴对全红）、`web-modules` OK、
  `build-web --check` OK、`fork-anchor` 26 断言 + selftest、`check-protocol --strict` PASS、`gate --fast` FAIL=0 SKIP=0。

## v0.48.0 — 2026-12-14（意图抽象单一真源 + web `↑ 最早` 上提到顶边 + 协议包 1.1.0 重发）

用户 2026-12-14 12:5x / 13:5x：`↑ 最早` 贴在左下与「收起过程」叠在一起；客户端需要「协议独立 + 意图抽象」。
计划与真源：套件根 `plans/client-intent-r1/{INTENT.md,PLAN.md,gate.sh}`。

- **意图抽象（新增机检）**：`docs/UI-INTENTS.md`（人读转写）+ `scripts/check-ui-intents.mjs`（零依赖，T1 表解析 /
  T2 表↔两端代码标记双向核对 / T3 R1 方向一致 / T4 R2 槽位独占 / T4b 冻结槽位锁 / T5 R4 折叠必须回锚）。
  真源仍是 `plans/client-intent-r1/INTENT.md`；新增 `I-5`「收起本轮」词条与 R4 规则（整块折叠必须自带落点判据）。
  接入 `scripts/gate.sh --fast` 的 `ui-intents` 步（android 源码缺席 ⇒ 77 灰，不是绿）。
- **web `I-1` 落点**：`↑ 最早` 从 `#jump-row`（消息区**之下**）上提到 `#messages` **之前**的整条 `#jump-oldest-row`
  （`top × 整条占位`，不浮动、不盖正文）；`#jump-row` 只留 `↓ 最新`（`I-2`）。
  **显隐判据 `jumpOldestVisibility` 一字未改**；`web/jump-row.js` 改成两条容器各按自己的按钮显隐。
  验收：`web-ui` 新增结构断言（宿主位置/不浮动/标记/旧判据仍在场 + 5 条阴对），`web-render` 新增**场景 C**
  真 DOM 几何（`oldest.bottom 83 ≤ messages.top 89`、与 8 个过程组组头矩形不相交）+ 阴对（改成 `position:fixed` 贴左下 ⇒ 红）。
- **协议包重发（`pi-hub-protocol@1.1.0`）**：registry 上的 `1.0.0` 与当前契约不同步（`cwd=` 是其后才加的），
  提 `protocol/package.json` 版本并重发；`gen --write` 重写两份 `protocol.lock.json` 的 `packageVersion`
  （契约字节与 `protocolVersion` 仍 1，未变）。不重发的话安卓仓的 `--require-contract` 会永远是假红。
- 读数：`web-ui` OK（`--selftest` 旧形状全红）、`web-render` PASS（场景 A/B/C + 3 条阴对）、`web-modules` OK、
  `build-web --check` OK、`check-ui-intents` 表行 6 / FAIL 0（`--selftest` 8/8 落预期码）、
  `scripts/gate.sh --fast` 22 步 `FAIL=0 SKIP=0`。独立 reviewer **OK with notes**（`REVIEW.md`，P1=2/P2=4 同轮修完，见 PLAN §5b）。

## v0.47.0 — 2026-12-14（`/v1/sessions?cwd=` 组内分页 + web「加载更早」不再卡在加载中）

用户 11:30 截图（dispatch-r11 波 1，计划 `plans/dispatch-r11/PLAN.md`）。

- **`GET /v1/sessions?cwd=<path>`（只增参数，`protocolVersion` 仍 1）**：先在服务端 trim（空/纯空白 ≡ 不带、不抛 400），
  再用 `/v1/workspaces` 的同一把尺子做 POSIX 归一化（去尾 `/`、合并 `//`、消 `.`/`..`）后**精确相等**筛选；
  过滤顺序 `dedupe → hide_empty → q → cwd → before → slice`，`total`/`truncated` 变成**该 cwd 口径**
  ⇒ 客户端能在每个工作区组内独立翻页。`q` 是子串，**不能**代替 `cwd`（`q=/w` 会连带 `/w2`、`/w/sub`）。
  验收 `test/session-cwd-page.mjs`（34 条断言 + 三组阴性控制：退化成子串 / 挪到 `before` 之后 / 不归一化尾斜杠，各自实测 19/17/16 条变红）。
- **web「点加载更早后一直显示加载中」**：`web/sessions.js#loadSessions` 的 `finally` 里复位
  `sessionsLoadingOlder = false` **之后再** `renderDrawer()`（成功/失败两条路径都回流）。旧形状只在 `try` 成功路径重画，
  失败/早退时 dom 与 state 分叉 ⇒ 按钮永久 `disabled` + 文案卡在「加载中…」。验收 `web-ui` 新增 4 条断言 + 3 条阴性控制。
- **文档**：`docs/PROTOCOL.md` sessions 行补 `cwd=` 的归一化/过滤位次口径与已知限制（`cwd` 先 trim，
  因此真实路径以空格开头/结尾的工作区无法用 `cwd=` 精确命中）；契约 `sessions-list.summary` 同步。
- 读数：`session-cwd-page` 34 PASS；`web-ui` 563 PASS（`--selftest` 3 条旧形状必红）；`web-render` PASS；
  `scripts/gate.sh --fast` `FAIL=0 SKIP=0`；`check-protocol --strict` `FAIL=0 WARN=1`（契约 76 / web 36 / android 48）。
  独立 reviewer **PASS**（P0/P1=0，P2 见 `plans/dispatch-r11/S1W1-REVIEW.md`）。

## v0.46.0 — 2026-12-14（web「过程」收成一行，对齐安卓一键省略工作过程）

用户 2026-12-14 11:30（截图）：「web版缺少安卓那种一键省略工作过程，只展示汇报结果的折叠功能，需要添加」。

- **一轮一条「过程」行**：`web/model-blocks.js` 新增纯函数 `groupProcessBlocks`（连续 `thinking`/`toolCall` 收成
  `{kind:"process",key,blocks}`，正文 `text` 永远留在组外）、`processGroupLabel`（`过程 · 思考 + N 个工具`，
  缺项省略）、`processGroupHeaderLabel`（手动折叠固定 `过程 · 已折叠`、运行中 `过程 · 运行 bash…` /
  `过程 · 思考中…`，与安卓 `processLabel`/`processHeaderLabel`/`processRunningLabel` 逐字对齐）。
- **新叶子模块 `web/process-group.js`（151 行）**：`<details class="process-group">` + `summary > span.process-group-label`
  + `div.process-group-body`；组内块元素**原样搬进**（复用 `block.el`/`block.refs`，思考块/工具卡的展开态、
  `dataset.touched`、事件绑定全保留，不重建）。`web/messages.js` 793 → **787**（净 −6，摆位循环移交给新模块）。
- **开合口径不变**：沿用 `foldOpenFor({foldedAll: processFoldedNow(), touched, auto: item.streaming})`；顶栏 ⋯ 的
  `#btn-process-fold`（`收起全部过程`/`展开全部过程`）id/文案/纯函数**一字未改**——新能力是「收起后一轮只剩一行」。
- **判据**：`web-model` +7 条纯函数用例（分组/文案/稳定形态）、`web-ui` +8 条接线/形状、`web-render`（真 Firefox +
  WebDriver BiDi）9 → **13** 条运行态判据：只出一个过程组、正文在组外、默认闭合、真点组头展开且 2 张工具卡可见、
  **重贴一帧不重建组/块节点且不丢 `touched` 与用户展开态**、`applyProcessFolded(true)` 重闭合、运行中默认展开 +
  组头 `过程 · 思考中…`/`过程 · 运行 bash…`、以及 R1 欠债「`#btn-load-older-close` 真点击后整行 hidden」。
- 复核：独立 reviewer **PASS**（P1=0）；3 组自造变异（分组禁掉 / 去掉 `foldedAll` / 重建块元素）各自必红，
  其中「重建块元素」原先只有源码断言能捕，已按复核 P2-1 补成真 DOM 判据（见 `web-render` 重贴一帧两条）。
- 文档：`docs/PROTOCOL.md` 的 `closed` 段补一条裁决注脚（`/state` 复核**保留不删**，因为 ≤0.44.x 服务端连普通
  `stop` 也发 `reason:"deleted"`；协议最低支持版本抬到 0.45.0 之后才可省）。

## v0.45.0 — 2026-12-14（web 侧边栏对齐安卓 + stop 的 closed reason + handoff toast 修复）

用户 2026-12-14 09:35（截图）：「web 需要调整侧边栏会话以便和安卓交互一致：1. 底部的『加载更早』横幅提供关闭
按钮；2. 顶部的全局信息的：『全局』这个字去掉（只需要代码逻辑知道这一块是全局信息就行，不需要前端展示）；
3. 检查更新按钮放进设置里面；4. 工作区排序逻辑应该移动到工作区列表开始处，并且切换的 icon 旁边带文字解释
（现在只有光标悬浮按钮上才有一句话解释）」。

- **R1 「加载更早」可关闭**：`#btn-load-older` 包进 `#load-older-row`，右侧新增 ×（`#btn-load-older-close`，
  aria-label「关闭加载更早提示」）；显隐统一由纯函数 `olderBannerVisible({hasMore,loading,dismissed,searching})`
  判定（`web/model-view.js`），点 × 只隐藏本次页面的提示行（不动数据/翻页），三处重置：手动刷新、重新载入列表、
  搜索词变化。
- **R2 去掉「全局」字**：删 `.global-settings-title` 元素与 CSS；`#global-settings[role="group"][aria-label="全局设置"]`
  保留（代码与无障碍仍能认出该块语义）。
- **R3 「检查更新」搬进设置**：`#btn-update` 从抽屉全局区移到 `#settings` 弹层的「更新」组（id 与
  `panels.js#checkUpdate` 接线零变化）；全局区只剩 `#live-slot`（活跃数/上限）+ `#btn-settings`。
- **R4 排序键移到工作区列表开头并带文字**：`#btn-sort-workspaces` 从 `.drawer-head` 移到 `#session-list` 前的
  `#workspace-sort-row`，按钮内 `⇅` + `#sort-label`；文案仍由 `applyWorkspaceSortButton()` 用
  `workspaceSortLabel(mode)` 单一真源写入（HTML 只有首帧兜底值）。
- **服务端 `stop` 不再谎称删除**（dispatch-r8 S2）：`DELETE` 带 `delete=1` ⇒ `closed.reason="deleted"`，不带（只停、
  会话可续）⇒ `"stopped"`；`docs/PROTOCOL.md` 的 `closed` 行写清 reason 口径（客户端可不再被迫回打 `/state`）。
- **handoff 帧不再抛 ReferenceError**（dispatch-r8 W2）：`web/drawer.js` 导出 `rowLabel`，`web/app.js` 的 handoff toast
  改走 `drawer.rowLabel(...)`（既有缺陷：此前调的是未导入的裸名）。
- **协议**：`session_deleted.clients` 与 `session-entries.clients` 补 `android`（安卓已消费）；三件产物 + 两份 lock
  重生（`gen --check` PASS）；`protocolVersion` 不升。
- 判据：`web-ui` **551**（selftest 619）、`web-model` **378**（selftest 385）、`web-modules` OK
  （`app.js` 398 / `drawer.js` 673 / `model-view.js` 433 / `model.js` 784）、`web-render` PASS（真 Firefox）；
  `session-deleted` 19 PASS + selftest 三类坏样本；`scripts/gate.sh --fast` **PASS FAIL=0 SKIP=0**。
- 复核：独立 reviewer 同门重跑 + 自造 7 组变异（删安卓 `session_deleted` 分支 / `STALE_CURSOR_MAX_RELOADS=2` /
  删长按菜单入口 / 排序键挪回 `.drawer-head` / 塞回「全局」标题 / `#btn-update` 搬回全局区 / `dismissed` 恒 false）
  全部必红；旧断言未放宽（`web-ui` 删的 14 行均为改后更强的同义改写）。

## v0.44.0 — 2026-12-14（会话删除广播 `session_deleted`）

用户 2026-12-14：「把本项目加入早上开机自启的名单，然后规划任务派发」——本版是随之派出的 dispatch-r7 lane S1/W1 收口。

- **新 SSE 事件 `session_deleted`**：`DELETE /v1/sessions/:id?delete=1` 成功（`{deleted:true,file:<bool>}`）之后，
  向所有全局 SSE 订阅者广播 `data: {"type":"session_deleted","id":"<id>","reason":"delete"}`；
  **不带 `id:` 行、不占会话 `seq`**，与 `session_added` 同层（同一 `newSessionClients` 集合）。
- **`stop` 不广播**（产品裁决）：不带 `delete=1` 的 `DELETE` 只是停子进程（`{stopped:true}`），会话还能续，
  语义上没被删除。`file:false`（磁盘上本来就没有这条）也发——客户端照样该把死行摘掉。
- **广播时点**在 `invalidateSessionScan()` 之后、`return` 之前：客户端收到帧后立刻发的 `GET /v1/sessions` 已读到真相。
- **web 消费**：抽屉摘行（纯函数 `removeSessionRow`，`web/model-delete.js`）；正打开着被删的会话 ⇒
  提示「这个会话已被删除」并回空会话视图，**不**弹重试/错误横幅、不自动重连（`web/session-delete.js`）。
- **协议**：`protocol/endpoints.json` 新增事件（`clients:["web"]`，安卓消费放下波）+ 帧夹具
  `protocol/fixtures/sse/session_deleted.json`；`closed` / `session-state` 的 clients 补 `android`（安卓已消费）；
  `protocolVersion` **不升**（纯增事件）。三件产物 + 两份 lock 已重生（`gen --check` PASS）。
- 判据：`test/session-deleted.mjs` **16 PASS** + `--selftest` 两类坏样本必红（删广播 / 广播挪到 `delete=1` 判断外）；
  `test/web-delete.mjs` 8 → **17**；`web-model` **370**（selftest 376）、`web-ui` **530**（selftest 590）；
  `web-modules` OK（`app.js` 398 行、新叶子模块 31/65 行）；`scripts/gate.sh --fast` **PASS FAIL=0 SKIP=0**
  （`session-deleted` + `:selftest` 已接线）。
- 复核：独立 reviewer 用同一门重跑 + 自造 5 组变异（删广播 / 广播挪位 / 删 web 分支 / 删安卓 `closed` 分支 /
  去掉 `/state` 复核）全部必红；旧断言一条未改（`web-delete +97/-0`、`web-ui +73/-0`、`server.mjs +23/-0`）。

## v0.43.1 — 2026-12-13（dispatch-r6 复核 P2 收尾：两端表外码文案统一 + 测试谓词补盲）

只动 web 一句兜底文案与测试谓词/措辞，**协议无变化**（`protocolVersion` 不升、端点与错误码表不动）。

- **两端「表外码」兜底文案统一**（复核 P2-3）：`web/subagent.js#steerResultText` 的有状态码兜底从
  `发送失败（HTTP 409）` 改成 `发送失败（HTTP 409 steer_rejected）`（有 `error.code` 就一并带），网络失败仍是
  `发送失败（网络错误）`——与安卓 `SubagentRuns.kt#subagentSteerReply` 的两条兜底逐字相同（此前同一场景两端两种呈现）。
- **只读判据补盲**（复核 P2-2）：`test/web-ui.mjs` 里抽取子代理页 `api()` 调用的正则把 `await` 前缀改成**可选**，
  非 `await` 写法的写请求（`void api(...)` / `.then` 链）不再静默漏过；`--selftest` 新增一条阴性控制
  （往源尾塞一条非 `await` 的 POST ⇒ 断言必红），且已实测「把正则退回只认 `await` ⇒ 该控制翻红」，证明放宽有效。
- **措辞**（复核 P2-1 余项）：`test/subagent-steer.mjs` 头注释与 `dispatch-r6/PLAN.md` 的「五个失败码」改「六个失败码」
  （实现与 `docs/PROTOCOL.md`/`protocol/endpoints.json` 在 v0.43.0 已是六个）。
- 判据：`test/web-subagent.mjs` **129 PASS**（含新增 502 带码 / 网络失败带码两条样本）、`web-ui` 全 PASS
  + `--selftest` 全红项齐；`node web/scripts/build.mjs` 重生成 dist 后 `bash scripts/gate.sh --fast` **PASS FAIL=0 SKIP=0**。

## v0.43.0 — 2026-12-13（子代理 steer 端点落地 + `caps` 能力位）

用户 2026-12-13 18:5x：「为后续 subagent 的 steer 接口接线」——dispatch-r4 只留了客户端缝，
dispatch-r5 的可行性报告（`plans/dispatch-r5/R1-STEER-FEASIBILITY.md`）实测出「通道 A」可用，本版落地。

- **新端点** `POST /v1/subagents/:runId/steer {session, text, childId?}` → `202 {accepted:true, runId, channel:"prompt"}`。
  实现 = 通道 A：把 `/subagents-steer <runId>[ --child <id>] <text>` 当作 prompt 投给该 run 的父 live 会话，
  由 pi-subagents 注册的斜杠命令消费（**不**写 run 目录的 `control/steer-requests/`）。
- **失败码六个**（均进契约与文档；其中 5 个有专属文案，`steer_rejected` 走两端兜底）：`404 unknown_run`（非 UUID / 不在该会话 `agents[]` 的 limit=100 内）、
  `400 invalid_session`、`400 invalid_text`（空/超 128 KiB）、`409 not_alive`（`state ∉ {running,queued}` 或 `alive:false`）、
  `409 server_no_steer`（父会话 attached / 非 live / 命令表里没 `subagents-steer`）、`409 steer_rejected`（命令未被 pi 接住）。
- **能力位只增**：`GET /v1/subagents` 响应加 `caps:["subagent-steer"]`（置位条件与 409 同一判据，沿用 `listCommands()` 的 5 min 缓存，不给 5 s 轮询加 spawn）。
  旧服务端无该字段 ⇒ 客户端当空 ⇒ steer 入口保持 disabled。
- **已声明局限**（写进 `docs/PROTOCOL.md`，不假装）：① 斜杠命令会把多行压成一行 ⇒ 端点只承诺单行语义；② 只承诺 `202 accepted`，不承诺 `delivered`。
- **协议闸收口**：`PLANNED_CLIENT_PATHS` 的 `/v1/subagents/*/steer` 计划条目**已删**（表清空），
  `check-protocol --selftest` 改成「合成 planned 条目」验窄口仍受约束（仍能证明：planned 只 WARN / 删条目立刻 FAIL）；
  另修 `test/subagents.mjs` 一条**既有基线红**（`/stats` 读文件数断言是 `readHistory` 缓存命中时序彩票）——
  改为暖机后 A/B 两边都在 HIT 态断言 `0 vs 0`，并加阳性对照（该窗口确实在计量）。
- 判据：`test/subagent-steer.mjs` **19 PASS** + `--selftest` **3/3 坏样本必红**（删作用域校验 / caps 恒真 / 命令名写成 `subagents_steer`）；
  `web-subagent` 129 PASS（`--selftest` 8 类坏实现）；`test/subagents.mjs` 连跑 3 次 ALL PASS（确定性）；`test/protocol.mjs`、`gen --check`、`check-protocol --selftest` 全 0；已接进 `scripts/gate.sh --fast`（`env -u PI_SUBAGENT_CHILD` 跑）。

## v0.42.0 — 2026-12-13（双端对齐：进行中 = 蓝点/蓝环，绿点只给每工作区最新一条未读）

用户 2026-12-13 17:07（截图）：「agent 正在思考/处理任务顶栏用蓝色的点，而不是黄色；会话列表则用蓝色转圈加载，而不是绿色点」。
真源 = 安卓 `Ui.kt#statusBadge()`（`DUAL-CLIENT-ALIGN.md#A1`），本轮只动 web。

- **顶栏「进行中」= 蓝点**：`.dot.busy` 与 `.live-menu-item .live-dot.busy` 从 `--warn`（黄）改 `--accent`（蓝），活跃清单行点与顶栏同一份色。
- **会话行「进行中」= 蓝色细环转圈**：`.session-mark.streaming` 从「绿色脉冲实心点」改成 12px 圆环（`border: 1.5px solid var(--accent)`、右边透明、`@keyframes mark-spin`），与安卓 `CircularProgressIndicator`（12dp / 1.5dp）同义。
- **绿点只给「每工作区最新一条已完成未读」**：新纯函数 `newestUnreadIdsByWorkspace()`（`web/model-status.js`，与安卓 `newestIdsByWorkspace()` + `statusBadge()` 同口径，不追溯）；`sessionIndicator()` 的进行中集合补 `starting`，并补上安卓 `statusBadge()` 规则 1（`lastStatus == "running"` 不看 `live`/`status` 也算进行中 —— 服务端 `rowLastStatus()` 在 `isStreaming` 为真而 `status` 还是 `idle` 时就是这样写的，漏了会出现「安卓在转圈、web 整行无标记」）。
- 顶栏 `status` 事件的 busy 集合补 `starting`（与 `LIVE_RUNNING_STATES` / 安卓同表）。
- 判据：`test/web-model.mjs` 361 → **365**（五态表 + `newestUnread` 正负样本 + `lastStatus==running` 规则），`--selftest` 368（**3 组**阴性控制：删 `starting`、漏 `lastStatus==running`、未读改回「所有未读」，各自必红）；`test/web-ui.mjs` 520 → **522**（§28b 样式**块体**取样：蓝点/蓝环/绿基底/关键帧/抽屉接线 + 两条规则断言），`--selftest` 578（**5 组**阴性控制，含新增两条）。
- 体量：`web/model.js` 799 → 782 行（状态语义搬进新叶子模块 `web/model-status.js` 82 行），全模块回到 800 行门内，`web-modules` 无孤儿/无环。
- 复核：独立 reviewer 用同一 gate 重跑 + 自造 5 组变异（`.dot.busy`→`--warn`、streaming→绿实心、抽屉改回 `marks.unread`、`isCompletedRow` 恒真、主机段塞回弹层面板）全部必红，verdict PASS（`plans/dispatch-r5/REVIEW.md`）。

## v0.41.1 — 2026-12-13（回滚不再「跳太多」：命名与确认）

用户 2026-12-13：「撤回本轮的逻辑需要优化，现在会跳太多」（截图里连着两个轮尾都写着「撤回本轮」）。

- **命名口径**：旧实现按「本轮有没有正文」命名 ⇒ 每个空回答轮（只跑了工具/被中断）都写成「撤回本轮」，
  满屏同名键，点错就一口气回滚好几轮。现在纯函数 `turnActionRewindLabel({isLast, hasText})`：
  **只有最后一轮且本轮无正文**才叫「撤回本轮」，其余一律「回滚」。
- **回滚量可见**：历史轮那颗键的 tooltip 直接写「会丢弃后面 N 条」；点了先 `window.confirm`
  写清「丢弃 N 条（含 M 轮提问），原会话不动」，最后一轮不弹（回退量看得见）。纯函数 `rewindTurnInfo(items, userItem)`。
- 判据：`test/web-model.mjs` +11 条（四态命名 + 丢弃条数/是否末轮 + 坏入参 + 空列表 + 命名阴性控制）；
  `test/web-ui.mjs` 里那条旧形状断言按新口径收口，并新增 4 条 `--selftest` 阴性控制（命名/签名/确认三路各自必红）。

## v0.41.0 — 2026-12-13（web 子代理视图内就地切换 + steer 客户端缝）

用户：「从 subagent a 到 b，必须先返回父，然后进入 b。考虑利用侧边栏会话列表那样的布局，让子代理能列表能选择和切换。
并为后续 subagent 的 steer 接口接线。」（安卓同批 v0.31.0）

- `#subagent-view` 改成**两级同屏**：`#subagent-view-list`（`role=listbox`，行形状照侧边栏会话列表）+ 原只读正文；
  宽屏左右两栏、窄屏页头下一行可横滑；仍在 `.app` 外的覆盖层里，但不遮挡标题/AI 状态。
- 点另一行 = **就地换正文**（不关层、不重进）：`clearPoll()` 先清旧定时器 → `generation` 递增（晚到旧响应丢弃）→
  正文滚顶；父会话 `state.sessionId`/流/草稿一律不动。
- 定时器收敛为单枚 `pollTimer` + `clearPoll()`（关层/Esc/换行三路都清），只读红线未动（不开 SSE、无写入口）。
- steer 只留缝：`subagent.js#steerPlan()` 无能力位 ⇒ `server_no_steer`；UI 是 **disabled** 的「steer · 服务端未接线」，
  **不发任何请求**；建议契约写在 `plans/dispatch-r4/W3.md` §4。
- 判据：`test/web-subagent.mjs` 27 → **63 条**，`--selftest` 4 类坏实现全红（不清旧轮询/去世代守卫/steer 不看能力位等）；
  `test/web-ui.mjs` 4 条旧形状谓词按新形状收口（意图不变，各配阴性控制）。
- 协议门新增 `scripts/check-protocol.mjs#PLANNED_CLIENT_PATHS`（每條 `{path,reason,owner}`，总数上限 2，只出 WARN；
  `--selftest` 证明非 planned 的未声明路径仍 FAIL、删掉 planned 条目后同路径立刻 FAIL）。**端点落地必须删除该条。**

## v0.40.0 — 2026-12-13（顶栏瘦身 + 全局设置搬侧边栏 + 草稿文字丢 + 新建会话按两次）

四件用户 2026-12-13 当天报项（dispatch-r3 WT/WG/WD/WN2），安卓并行发 v0.30.0。

### ① 顶栏瘦身（WT）

用户：「把顶栏重复的按钮移除，比如分叉回滚——他们应该只在每一个调用的末尾出现……导出/分享语义功能重复，
建议收起到三个点的拓展功能」。

- 顶栏 `#session-actions` 只剩 压缩 / 用量 / 活跃会话徒标（已再搬，见 ②）/ 子代理徒标；
- 每轮末尾操作条（`TURN_ACTION_DEFS`）按安卓 `ReplyQuickActions` 同表：复制 / 朗读 / 用量 / 分叉 / 回滚
  （本轮无 user 消息 ⇒ 分叉与回滚隐藏）；
- ⋮ 里只剩一条「导出 / 分享 HTML」（= `shareSession()`：导出 HTML → Web Share → 降级下载）。

### ② 全局信息搬侧边栏全局区（WG）

用户：「顶栏的活跃会话数/会话上限应该是全局的……同理右上角三个点展开里面的『检查更新』也是全局的，
应该放到侧边栏的独立全局设置里面」。

- 新建抽屉全局区 `#global-settings`：`#live-slot`（活跃 N/上限 M，点开清单可改上限）+ `#btn-update` + `#btn-settings`；
- 顶栏与 ⋮ 不再有全局项；**id 保留** ⇒ 数据源（`/v1/settings` / `/v1/update`）与接线零变化；
- 折叠态 56px 图标栏补一颗 ⚙ `#btn-rail-settings`（绑定在 `panels.bindPanels`，入口 `app.js` 不超 400 行）。

### ③ 切会话文字草稿丢（WD）

用户：「切换会话的文件附件在缓冲区输入保留了，文字依然丢」。

根因（真 Firefox 复现）：附件住在 `state.attachmentsByKey`（内存，按 `draftKey`），文字只写
`localStorage["pihub.draft.<key>"]`，而 `state.js#store` 的 `catch {}` 把 `setItem` 失败静默吞掉 ⇒ 存储被拒时
文字零拷贝、切回来 `loadDraft` 读 `null`。修法：新增 `state.draftsByKey`（与附件同键）为真源，
`saveDraft` 写内存 + 尽力镜像 localStorage，`loadDraft` 先读内存并回填镜像；丢弃缓冲时连文字一起丢。
判据 `test/web-drafts.mjs` 16 → **30 条**（真 Firefox 驱动真 `openSession` 接缝），`--selftest` 两条阴性控制
（文字不分键 ⇒ 14 条红；切键不清附件 ⇒ 8 条红）。

### ④ 新建会话「按一次没反应，必须按两次」（WN 取证 + WN2 修）

用户：「web端的新建会话按钮有时候按一次没反应，必须按两次」。三条独立成因（均有机器读数）：

| 成因 | 读数（修前） | 修法 |
|---|---|---|
| H1 在飞期**零反馈**，第二次点击被 `if (creatingSession) return` 静默吞 | 首击→界面切换 ≈720ms；第 2 击前后 10 个 UI 字段逐一同值 | `setCreateBusy(on)`：`#btn-new`/`#btn-rail-new` `disabled` + `aria-busy` + `body.creating-session`（分组 ＋ 变灰）；守卫保留 ⇒ 不会多建 |
| H2 抽屉行监听**每渲染重建**（流式时 ~410ms 就重建一次），pointerdown→up 之间换节点 ⇒ click 根本不派发 | 换节点时 click=0（连 `document` 也 0）；真抽屉按住时一次 `renderDrawer()` ⇒ posts=0 | 行元素只留 `data-cwd`/`data-id`，改 `#session-list` **委托**一次；并在按住期间**顺延** `renderDrawer()`（`pointerup` 后 `setTimeout` 冲） |
| H3 窄屏 ＋ 被盖住 | 393px（用户那台）命中 `#btn-sort-workspaces`；430px 命中 `#scrim` ⇒ 第 1 击只关抽屉 | `--topbar-h` 共享；`.scrim` 从顶栏下沿开始；`.drawer` 宽 `min(calc(100vw - 92px), 360px)` ⇒ 393/430px 都命中 ＋ 自己 |

判据 `test/web-new-session.mjs`：静态 + 真浏览器（`--expect-fixed` 全绿；`--selftest` 三组各自翻红）。已接进 `gate.sh --all`
（缺 Firefox ⇒ 77 诚实 SKIP）。同一批 `web-ui` +15 不变量（WG）+ WN2 新增断言，均配阴性控制。

## v0.39.0 — 2026-12-13（搜索服务端化 + 抽屉有界补拉 + 跳转按钮重做）

三条 lane（dispatch-r2 收尾 + dispatch-r3 第 1 波）合一批，全为用户 2026-12-13 的报项。

### ① 服务端 `GET /v1/sessions?q=`（只增参数）

- 匹配口径：会话名 + 首条用户消息摘要（`preview`）+ 工作区路径（`cwd`）的**大小写不敏感子串**；
  `q` 为空/纯空白/非字符串 ⇒ 与不带 `q` **逐字段相同**（旧客户端零影响）。
- 与 `limit`/`before`/`hide_empty=1` 叠加；`total`/`truncated` 与列表同口径（只数命中行）。
- 命中走现有 3 s 扫描缓存（`listSessions` 快照），不重扫目录：1205 会话夹具，缓存命中 `q=refactor` p50 **1.04 ms** /
  未命中 p50 0.97 ms（冷扫描 6.41 ms）。
- 不搜正文：`preview` 已按 `PREVIEW_MAX` 截断，不为搜索去读会话正文（否则缓存失效变每请求全库重扫）。
- 判据 `test/sessions-query.mjs` **39 条**（临时 config/session 目录 + 临时 hub），阴性控制：只按名字匹配 ⇒
  工作区/摘要用例红；`normalizeSessionQuery` 恒 `null` ⇒ 「非空 q 真在过滤」变绿（反证）。

### ② 抽屉搜索「命中工作区的会话行」有界补拉

- 旧行为：搜索只过滤首屏 40 条会话（netease 那类工作区 rank=71 ⇒ 命中了工作区却没有会话行）。
- 新行为：debounce 251 ms 逐页补拉；连续两页对本次 query **零新增命中**即停；上限 5 页 / 400 条先到即停；
  停止后不再自动补拉；带起链游标时第一页就从窗口尾部之后拉；搜索态不写回组序。
- 判据 `test/web-search-backfill.mjs` **40 条** + `--selftest`（去掉「零新增即停」⇒ 5 条红；去掉两个上限 ⇒ 4 条红）。

### ③ 「↑ 最早」不再只能点一次 / 跳转按钮不再遮挡 / 去掉原生细滚动条

用户：「点击回到最早会话的按钮只能用一次，然后就消失；必须切换会话才重新出现」「这两个按钮都是固定在位置，
导致对话框内容一长，就遮挡」「最右侧……还有一个贴近屏幕边缘的细小滑块进度，可能是以前的遗留」。

- 判据抽成纯函数 `model-view.js#jumpOldestVisibility({sessionId, loaded, total, scrollTop}, tolerancePx=24)`：
  全量已在手但 `scrollTop > 24` **仍显示**（核心修复；旧判据 `total > loaded` 在全量到手后永久隐藏）；
  `#messages` scroll 经 `scheduleJumpRow()` 合帧重算，`renderHistoryMore` 渲染路径也同步一次。
- 两颗按钮从 `position:absolute`（硬编码 `bottom: 96px`，输入区一变高就盖住文字）改为**流内一行**
  `<div id="jump-row">`（`#messages` 与 `footer.composer` 之间）；两颗都 hidden 时该行自己也 hidden。
- `#messages` 隐藏原生滚动条（`scrollbar-width:none` + `::-webkit-scrollbar{display:none}`），自绘带轮次标记的进度轨原样保留。
- 判据：`test/web-model.mjs` +6（四态 + 坏入参）、`test/web-ui.mjs` +9 静态不变量，**每条都有 --selftest 阴性控制**（改回旧形状必红）。

### 协议 / 门

- `protocol/endpoints.json`：`sessions-list` 的 summary 补 `q` 口径；`GET /v1/subagents` 的 `clients` 补 `android`
  （安卓 0.29.0 新增消费）⇒ 5 件派生物重生，`gen --check` 干净、`test/protocol.mjs` 全绿（契约 75 / 源码 75 / web 35 / android 45 / 共用 32）。
- `scripts/gate.sh --fast` 接入 `sessions-query`、`web-search-backfill`（含 selftest）三步；`web-ui` 的
  「hide_empty 过滤在 total 之前」谓词改为跟 `matched` 走（口径不变：`matched` 从 `visible` 派生）。

## v0.38.2 — 2026-12-13（修：删了会话列表还有它 / 空工作区还能操作，只有 F5 才对）

**用户 2026-12-13 报**：web 删一个会话后抽屉里还有它，甚至能对已经空掉（其实已删）的工作区继续操作，
只有 F5 才正确。子代理实测（临时 hub + 临时会话库）：

- `DELETE …?delete=1` 写盘是对的（`200 {deleted:true,file:true}`，文件确实没了）；
- 但 `scanSessions()` 有 **3 s TTL**（`src/sessions-index.mjs`），`findSession`/`listSessions`/`countSessions`/
  `/v1/workspaces` 全吃这一份快照，而删除**不失效缓存** ⇒ 客户端删后那一发 `GET /v1/sessions`
  （`web/actions.js` 里紧跟着的一次 `loadSessions()`）拿回删除前的旧行，抽屉把死行/死组原样画回去，
  之后没有任何轮询兜底 ⇒ 只能等缓存过期后 F5。实测：删后 +2 ms 读仍含 victim，+3206 ms 才不含。
- 同根因的第二个坑（更险）：`findSession` 也吃缓存 ⇒ **刚建不到 3 s 的会话**调 `?delete=1` 会回
  `{deleted:true, file:false}` **静默不删文件**，3 s 后这条会话「复活」。

**修法**

- 服务端：新增 `sessions-index.mjs#invalidateSessionScan()`（清目录快照，`fileCache`/解析缓存按 file+mtime
  键不受影响）；`DELETE …?delete=1` **删前**（防假删）与**删后**（防旧列表）各调一次；`POST /v1/sessions`
  新建成功后也调一次（别的客户端刷新才看得见刚建的会话）。
- 前端：`deleteSession()` 拿到响应后**本地先摘除**该行/该组（`state.sessions` 过滤 + `sessionTotal` 同减 +
  `renderDrawer()`），并检查响应的 `file` 字段——`file:false` 时提示「会话已停止，但没找到会话文件」，
  不再骗用户「已删除」。
- 扫描成本实测：1200 个会话文件强制重扫 **5.2 ms**（缓存命中 0.002 ms），每删一条多一次可忽略。

**门**：新增 `test/web-delete.mjs` 8 条（真 hub + 临时会话库，不 spawn pi）：删后立刻 `GET /v1/sessions`
与 `/v1/workspaces` 都不含它、两个文件真没了、缓存之后才建的新会话也不许假删（`file:true`）+ 两条源码不变量。
**阴性控制**：把 DELETE 的两处 `invalidateSessionScan()` 删掉 ⇒ 5 条红（`listed=true`、工作区 `sessions=1`、
假删 `file:false`）。已接进 `gate.sh --fast` 与 CI。

**同轮第二个用户报**（2026-12-13）：抽屉搜索 `netease` 显示「没有匹配的会话」。查实：搜索只过滤
**首屏已载入的 40 条会话**（`FIRST_PAGE_LIMIT`），而 netease 的会话在服务端排序里最靠前的是第 **71** 名；
同时首屏一次拉全的 63 条工作区汇总（`state.workspaces`，含 3 个 netease 工作区 94/1/1 个会话）**从不参与匹配**
⇒ 会话与工作区双双零命中，只剩空态文案（不是 `hide_empty`，不是大小写）。

- `web/workspaces.js#workspaceHitGroups(workspaces, needle, existingPaths)`（纯函数）：名字/路径命中但
  没载入会话的工作区，给一个**只带组头**的空组（数字取服务端口径，所以「94」是真的；组头 `＋`/`⋮` 照常可用）。
- `web/drawer.js`：搜索分支把命中组拼进同一套组头渲染；空态条件改成「会话与工作区**都**没命中」；
  搜索态不再写 `state.workspaceOrder`（否则搜索一次就把上一版组序压成子集，清空后组序抖）。
- 断言：`web-model` 新增 6 条 `workspaceHitGroups`（尾斜杠归一/大小写/去重/空 needle/坏入参/名字命中）、
  `web-ui` 新增 3 条静态断言（纳入工作区命中、空态双空、搜索态不记组序）。阴性控制：函数改成恒返回 `[]`
  + 空态条件回退 ⇒ `web-model`/`web-ui` 双红。
- 不想只看到组头而想看到该工作区的会话行，属**下一轮**（搜索态有界补拉或服务端 `q=`），本轮不做。

**顺手修**：`test/web-delete.mjs` 的源码不变量路径用 `new URL(...).pathname`，Windows 上会拼成
`D:\D:\a\...`（v0.38.2 首跑 windows runner 红的就是这一条）⇒ 改 `fileURLToPath`。

## v0.38.1 — 2026-12-13（修：交接/新建的 live 会话网页打开空白）

**用户 2026-12-13 报**：y700 那个 `T133` 会话交接以后，**原会话在 web 里打不开**（点进去内容区一片空白，
其它会话正常）。本机复现：`GET /v1/sessions/<id>/history` 卡满 10 s 后 500
（`error ... Error: timeout waiting for get_messages`），会话文件 9.9 MB / 885 行、全部完整行。

**根因**：pi 的 `get_state().sessionFile` 是**相对它自己 cwd** 的路径（`.pi/sessions/<ts>_<id>.jsonl`），
hub 进程的 cwd 是另一个目录。hub 原样存下它之后：

- `GET /history` 用这个相对路径 `readHistory` ⇒ 在 **hub 的 cwd** 下 ENOENT ⇒ 空读被当成「文件还没落盘」⇒
  退回 RPC `get_messages`（大数据量下 10 s 超时 ⇒ 500 ⇒ 网页空白）；
- 同一条相对路径让 `/marks` 读到 0 个刻度、`readFilePreview` 拿不到列表标题、`readOwner` 找错指针位置
  （判活静默失效，属潜在双写风险面）。

**修法**：`pi-session.mjs#resolveSessionFile(cwd, file)` —— 相对路径按**会话 cwd** 解析成绝对路径
（已是绝对的保持原样），在 `LiveSession` 构造、`get_state` 落状态、`rekey`（fork/clone）三处统一归一；
`snapshot()`/`/v1/sessions/:id` 从此只发绝对路径。

**门**：新增 `test/session-file-path.mjs` 7 条（纯函数 4 + 真起 LiveSession/假 pi 回相对路径 3；把
`resolveSessionFile` 换回原样 ⇒ 5 条红，是阴性控制），已接进 `gate.sh --fast` 与 CI（Linux runner）。

**生效条件**：这是服务端修复，本机正在跑的 hub 仍是旧进程 ⇒ 重启 `pi-hub` 后才对**已存在**的 live 会话生效
（新会话立刻生效；网页端无改动）。

## v0.38.0 — 2026-12-13（看一眼不再抢会话：owner 指针 `mode:viewer` / 发送即接管）

**用户 2026-12-13 报**：在 hub Web 里只点进一个会话看一眼，该会话就被标记为活跃并进入写保护
（手机端写命令 `409 attached_read_only`）；pi 原生 TUI 里 resume 进去看一眼，另一端也跟随成只读。
与 pi-plugins 协商定稿的 A 契约见 `plans/peek-mode-r1/PLAN.md`（对方落点
`pi-plugins/.pi/plans/peek-semantics-20261213/`）。

**为什么以前会这样**：`GET /v1/sessions/:id/events` 走 `requireLive()` ⇒ `registry.open()` ⇒ spawn pi
并抢 owner 指针；而 web `openSession()` 无条件 `connectStream()`，所以「只看一眼」必然 live、必然占写权。

**owner 指针只增 `mode:"owner"|"viewer"`（插件侧 0.6.0）**，hub 侧三条行为：

- `mode:"owner"` 且活 ⇒ **attach**（只读跟随，保持原状）；
- `mode:"viewer"` 且活 ⇒ **不 spawn**、不占 `MAX_LIVE`：`/events`、`/thinking` 等 live-only 路由回既有
  `404 not_live`，`/history`、`/marks`、`/entries`、`/state` 与详情继续走文件口径；
- `GET /v1/sessions/:id` **只增** `viewer:{pid,alive,mode}`；`POST …/prompt` 成功响应**只增** `claimed:true`。
- 判据**同源**：`#assertOwnerFree`（409 `session_locked` 的来源）与 `registry` 的 attach/viewer 判定
  只调同一份 `livePlan(readOwner(...))`；写前判定**现读**（接管后指针 pid 会变，不缓存）。
- 向后兼容：指针没有 `mode`（0.5.x）一律按 `owner`，行为与上一版完全一致；只有显式 `viewer` 才走新分支。
- 活 `mode:"owner"` 仍不可接管 ⇒ 保持 `409 session_locked`；viewer 活时首写可接管（插件侧原子升级）。

**web：按需连 SSE + 说清只读**

- `openSession` 先取 `GET /v1/sessions/:id` 的 `live` + `viewer`，**能免代价实时才 `connectStream()`**；
  没有活指针就走 `/history`（本来就不 spawn）。真浏览器实测：非 live 打开 `/events` 请求 **0**，live 打开 **1**。
- `peekState(detail)` 纯函数（`web/model.js`）给出 `follow`（连不连流）与文案：
  - `live:true`（hub 自己在跑）⇒ 连；
  - `viewer{alive:true, mode:"owner"}`（桌面正在写）⇒ **也连**（服务端走 attach 分支，零 spawn）——
    这是既有能力：丢了 web 就看不到桌面在写的会话实时内容。文案「桌面正在写 · 实时跟随（只读）」；
  - `viewer{alive:true, mode:"viewer"}`（另一处只是打开着）⇒ 不连（`/events` 回 `404 not_live`），
    文案「只读（另一处打开）· 发送即接管」；
  - 其余（指针过期 / 缺失 / 老服务端）⇒ 不连，文案「未运行 · 发送即启动」。坏入参稳定降级，不抛。
- 输入区上方常驻提示行；发送成功拿到 `claimed:true` ⇒ 切回 live（`becomeLive()` 幂等，已 live 不重开第二条
  SSE）。「已接管」toast 只在本端**本来就是只读打开中**（`state.peeking`）时弹一次：服务端对每条成功 prompt
  都回 `claimed:true`，无守卫会让正常实时会话每发一条都弹假提示。
- 切会话的短暂窗口里（`peek` 结论要等 detail/历史回来才落）先记 `state.claimedFor`：这期间已经「发送即接管」
  的会话，晚到的 peek 快照不许再把刚接上的流停掉（与安卓 `claimedLive` 同口径）。

**依赖与门**

- 精确 pin：`pi-mailbox@0.10.2`、`pi-session-integrity@0.6.0`（对方已于本轮发布，`npm view` = 0.6.0）；
- **指针临界区锁**（0.6.0 新增 `owners/<key>.lock/` 目录锁）：`requireLive` 在 spawn 前查锁，锁在就限时等
  （≈2 s），等不到回**可重试** `409 session_locked`，绝不在锁里 spawn —— 关住「认领窗口里读到没指针 ⇒
  又 spawn 一个写者」的双写窗口。**残骸锁按插件口径当无锁**（`holder.json` 的 pid 已死，或锁龄 > 5 s）：
  hub 自己不 spawn ⇒ 没有进程会回收那把锁，不判残骸就会让会话永久 409（自愈路径被自己堵死）。
  `test/peek-mode.mjs` 3f/3g 段 7 条断言锁住（锁在零 spawn / 2 s 后 409 / 等待有上限 / 锁释放真的 spawn /
  死持有者的残骸锁 ⇒ 200 spawn 且不空等 2 s）；
  `scripts/gate.sh` 的依赖探针改成探 **hub 实际 import 的子路径**（`pi-mailbox/contract`、
  `pi-session-integrity/core`）—— 0.10.2 的包根导出是 `index.ts`，探根会把「装了」误判成「没装」。
- CI 增 `test/plugin-core-api.mjs`（`CORE_API_VERSION===3` + mailbox contract 导出面）与 `test/session-owner.mjs`；
  跨仓 `contract-check.mjs` 在单仓 checkout 是 77 诚实 SKIP，只在**本机有 `~/pi-plugins`** 时由 `gate.sh` 真跑。

**门**：`peek-mode` 43（真服务端 + 假 pi：viewer 活零 spawn、接管后 pid 现读、无 mode 向后兼容、409 ⇔ attach 同源、
锁段 MAX_LIVE 抬高后判别力不被 429 掩蔽）、`session-owner` 31（含锁残骸三条）、`plugin-core-api` 21、
`owner-attach` 47、`registry-evict`/`lock-*` OK；`web-model` 325（`peekState` 21 条，含桌面 attach 与 viewer 两档）、
`web-ui` 457；`web-modules`/`web-build`/`web-render`/`web-drafts` OK；`scripts/gate.sh --fast` PASS（`peek-mode` 与
`session-owner` 已接进门）、`node protocol/bin/gen.mjs --check` 同步、`protocolVersion` 仍 1。

## v0.37.0 — 2026-12-13（进度滑块有上限 / 一键到最早 / 会话解析缓存）

**用户 2026-12-13**：「web端进度滑块在会话轮次少的时候很长，看起来很笨重，应该设置一个最大长度。
另外客户端没有很方便的回到最早会话开头的方式——用户只能不停地点击『加载更早』。进度滑块往上拖
也会撞到『加载最早』。……活跃的会话应该提前加载本轮，web直接复用磁盘文件，安卓则拉取会话文件到本地，
以便不需要频繁的加载，还需要提供一键回到顶部的服务」。调研读数与取舍见
`pi-hub/plans/history-reach-r1/DRAFT.md`（新目录，含全部实测）。

**进度滑块块高上限（web，纯视觉）**

- 1–3 条刻度的会话，滑块原本恒为轨道 50–55%（桌面 288–317px / 手机 311–343px，本机 `marks≤3` 占 33%）。
  现在 `windowBoxPx` 把块高夹到 `PROGRESS_WINDOW_MAX_PX=96`（`n≤12` 才启用，≥13 条退回纯比例），
  顶部同时夹进 `[0, rail-h]` 到底不溢出。**`markWindow` 的 0.06/0.55 与 `markSeekIndex` 拖拽映射
  一个字没动**（reviewer 用归一化逐函数比对确认字节级相同）⇒ 拖拽精度/18px 命中区/预览零影响。
- 读数：桌面 1 刻度 317.35→**96px**、手机 342.65→**96px**；40 轮会话 43.87px 不变。

**一键到最早（web）**

- 新增 `#btn-jump-oldest`（常驻「↑ 最早」）与 `#history-more` 行内「⤒ 最早」：一次 `?limit=0` 全量
  （本机 p50 0.91MB / p90 1.92MB，92% ≤2MB）+ 体积门 `total ≤ 1200`（超门退回分页并说明），
  落地走 `renderHistoryPreservingLive` —— **流式项不会被覆盖**。
- **拖滑块到轨顶不再是孤岛**：刻度 0 直接走「到最早」，`1..n-1` 仍走 `around`。
  修前实测：400 条夹具拖到顶只剩 60 条、中间 340 条丢失且「加载更早」被隐藏（`hasOlder=false`），
  web 也没有向前分页 ⇒ 找不回来；修后 200 轮夹具拖到顶 **60 → 400 条、首条=第 0 问**。
- 顺手修两处：`#history-more` 的可见性与文案同步（不再「隐藏但写 60/400」）；`jumpToOldest`
  加「不缩水守卫」（服务端回空页/少条数时保留现视图 + 告警，不把已载入内容替成 0 条）。

**服务端：会话解析缓存（web「复用磁盘文件」的真身）**

- `readHistory` 原本每次请求都 `readFileSync` + 全量 `JSON.parse`（同一 URL 连续两次都 81–83ms）。
  现在按 `(file, mtimeMs, size)` 缓存解析结果（LRU 上限 32，文件消失优雅回落 `[]`），
  返回**浅拷贝**（数组级隔离，消息对象共享 —— 已核 9 个调用点全只读）。
- 读数（最大会话 28.26MiB，`/history?limit=60`）：miss **325.7ms** → hit **4.0ms / 2.5ms**（`http-cost` 复跑 130.6→3.5ms）。
- 协议**未动**（`limit/before/around/limit=0` 都已存在；契约不建模查询参数），`protocolVersion` 仍 1。

**安卓 v0.27.3（同口径，versionCode 53）**：`SCROLL_BAR_WINDOW_MAX_PX=96` 块高像素闸（`windowHeightFor`/0.55 未动）、
消息区「↑ 最早」一次到第 0 问（`limit=0` + 体积门 + 复用 `applyAroundPage` 合并语义，不丢中间段）、
全量缓存上限（`FULL_CACHE_MAX_BYTES=4MiB`/`FULL_MAX_ENTRIES=1200` + LRU 预算）。单测 **676/676**。

**门**：`web-model` 304（新增 11 条：块高 96/到底不溢出/比例优先/守卫/体积门）、`web-ui`/`web-modules`/`web-build`/
`web-render`/`web-package`/`web-subagent` OK；`web-drafts` 真 Firefox 16/16（selftest 7 红）；
`history-pages` 36（新增 5 条：命中/失效/消失/上限）、`session-paging`/`history-tools`/`marks`/`live-history-entryid` OK；
`scripts/gate.sh --fast` PASS；`history-reach-r1/gate.sh --lane web|server` FAIL=0。
reviewer 独立复核 PASS，且两条阴性控制都做红（刻度 0 改回 `around` ⇒ 丢中间段复现；缓存键去掉 `mtime/size` ⇒ 读到旧内容）。

## v0.36.0 — 2026-12-13（web 子代理只读会话页：点得开、看得见）

**用户 2026-12-13**：「配合 pi-auto 那边协调插件的展示，尤其是怎么看子代理页面——现在子代理状态对客户端完全不可感知」。
服务端契约在 v0.35.1 已先行（`agents[]` 只增 `childSessionId`/`stepCount`、子会话 `readOnly` + 409 `read_only_session`），
本版把 web 侧接上（安卓下一版）。

**web：子代理面板行可点 → 只读子代理会话页**

- `web/panels.js`：`#agent-panel` 的行按 `childSessionId` 分两态 —— 有 = `button.agent-row.clickable`（点开子代理页），
  没有 = `.unopenable`（title 说明原因）。入口 `openChildSession(row)`，`Esc`/「返回父会话」都能关，
  `syncChildSession(state.sessionId)` 保证切会话即收层。
- `web/subagent.js`（新，169 行）：拉 `GET /v1/sessions/<childSessionId>/history?limit=100` 画进独立的
  `#subagent-view` 覆盖层；页头「子代理 · <agent> · <state>」+「只读（续跑请在主机上用 `subagent_resume`）」；
  `alive` 为真每 2 s 重拉（关层/切会话即停），**不为子会话开 SSE**，404 在层内出文案。
- **只读是结构性的**：覆盖层里没有输入区/发送键，模块只发 GET，且不 import `sessions.js`/`stream.js`/`composer.js`
  ⇒ 不切 `state.sessionId`、不碰 `#messages`、父会话的流不被打断。
- 渲染复用主聊天的同一套渲染项：`web/messages.js` 抽出 `renderItemsInto(box, items, opts)`（`renderMessages`
  改调它，逐字等价），并加「本轮口径覆盖」`renderOverride` —— 子代理页用自己的 items/窗口/默认模型，
  **不会套用父会话的模型名与上下文分母**；旁路渲染也不再触发父会话刻度轨道重建。
- 纯函数在 `web/model.js#subagentRunHeader` + `web/model-blocks.js#subagentChildItems`（node 可测）。

**门**：`test/web-subagent.mjs` 27 条（含 2 条阴性控制）；`test/web-ui.mjs` 429 条（新增 19 条：只读/不切会话/轮询生命周期/旁路口径）；
`web-modules/web-model/web-build/web-render/web-package` 全 OK；`web-drafts` 真 Firefox 16/16（`--selftest` 7 红）；
`scripts/gate.sh --fast` PASS；`subagent-visibility-r1/gate.sh --lane web` FAIL=0 SKIP=0。

## v0.35.1 — 2026-12-13（web 模块体量拆分 + 子代理会话只读契约〔服务端先行〕）

**用户 2026-12-13**：①拆 `web/model.js`（1635 行）与 `web/sessions.js`（829 行）这两处体量债务，
回到统一 800 行上限；②「配合 pi-auto 那边协调插件的展示，尤其是怎么看子代理页面——现在子代理状态对客户端完全不可感知」。

**web 模块体量拆分（decouple-r5，纯搬移、行为零变化）**

- `web/model.js` 1635 → **654** 行：纯函数按域搬进 `model-format.js`（时长/工具态/用量文案）、
  `model-select.js`（模型值匹配与选型）、`model-blocks.js`（block/tool 配对与历史→渲染项）、
  `model-view.js`（路径/组折叠/分页与历史缓存/字号主题）、`model-update.js`（版本、更新文案、
  原生 slash）、`workspaces.js`（工作区三档排序与最近活跃）。`model.js` 保留进度条/血缘/通知与
  子代理面板，并**显式列名转出**搬走的 112 个导出名 ⇒ 9 个 web 模块与 `test/web-model.mjs` 一行未改。
- `web/sessions.js` 829 → **382** 行 + 新建 `web/drawer.js`（471 行）：抽屉渲染（分组/组头/行/⋮/血缘徽标/
  面包屑）与生命周期（loadSessions/openSession/markRead/applySession）分开。回调用 `drawer.link()`
  由 `app.js#linkModules()` 注入（`openSession`/`newSessionIn`/`toggleGroupMenu`/`toggleSessionMenu`），
  **禁止 `drawer.js` import `sessions.js`**（反向即环）；`sessions.js` 保 `renderDrawer/setSubText/
  renderSessionCrumbs` 转出，`actions.js`/`dialogs.js` 未改。
- 结构门 `test/web-modules.mjs` 的 `LEGACY_MAX_LINES` 里 `model.js 1635` / `sessions.js 829` 两条**删除**，
  全部模块回到统一 800 上限（棘轮「只许缩」）。
- 顺手修掉 `test/web-crossalign.mjs` 的三条既有红（fe13e68 起）：工作区排序默认档已改 `interaction`
  （与安卓 `ViewModel.kt#workspaceSortMode` 对齐），那三条断言的是 **size 档**语义，现改为显式传 `mode="size"`，
  产品默认档不动。测试锚点随 `renderDrawer` 搬家同步（`refreshSessionList` / `drawer.js` 单文件切片）。

**子代理会话只读契约（subagent-visibility-r1 lane S：服务端先行，客户端下一版接）**

- `GET /v1/subagents?session=&agents=1` 的 `agents[]` **只增**两个字段：`childSessionId`（子会话自己的
  hub 会话 id，解析不到为 `null`）与 `stepCount`（`steps.length`）。只在 `agents=1` 分支解析，V1 计数路径 0 次读盘。
- 子会话身份从真源 `status.json.steps[].sessionFile` 取，且**校验落在父会话 sessionRoot 内**才认；
  服务端进程内索引 `childSessions`（不进全局会话扫描面、不做目录扫描）供
  `/v1/sessions/:id/{detail,history,marks}` fallback。detail 对子会话回 `readOnly: true`。
- 写路径一律 `409 read_only_session`（prompt/follow-up/steer/abort/compact/command/queue/fork/lease/model/
  thinking/name/auto-*/ui/export、`DELETE`、`POST /v1/sessions` 的 resume）；`GET events` 也不再为子会话
  开 SSE。子代理续跑归 pi-subagents 的 `subagent_resume`，客户端不越权。
- 协议**只增**错误码 `read_only_session`（409，`protocol/endpoints.json` + 夹具 + `docs/PROTOCOL.md` 错误码表），
  `protocolVersion` 仍为 1（只增枚举值不算破坏）；两端生成物与 `protocol.lock.json` 已按新契约重生成。

**安卓 v0.27.2（同日回归修复，与本版同一发布组合）**：切主机后抽屉仍挂着上一台会话列表
（`selectHost()` 清了当前会话但漏了列表状态）—— 详见 `pi-hub-android/CHANGELOG.md` v0.27.2；
兼容矩阵安卓列同步为 0.27.2。

**门**：`test/web-modules/web-ui/web-model/web-crossalign/web-compose/web-slash/web-build/web-render` 全 OK；
`test/web-drafts.mjs` 真 Firefox **16/16**（`--selftest` **7 条红**）；`test/subagents-child.mjs` **35/35**、
`test/subagents.mjs` **50/50**；`scripts/gate.sh --fast` PASS；`node protocol/bin/gen.mjs --check` 同步。

## v0.35.0 — 2026-12-13（输入缓冲区按会话隔离 + 协议独立包 + web 独立发布 + 契约 diff 门）

**用户 2026-12-13**：①网页版没做到安卓那种「每个会话各留一份输入缓冲区（文字 + 文件）」，切会话会丢输入；
②继续做协议独立抽象 + web/服务端解耦（草案 `pi-hub/plans/decouple-r4/EVAL.md`）。

**输入缓冲区按会话隔离（web，对上安卓 ui-r16 R6）**

- 附件（图片 + 文件）以前是**全局一份**：切会话不但不保留自己那份，还会把上一条会话的图/文件带过去。
  现在与草稿文字同键（会话 id / `n:<cwd>`），`attachmentsByKey` 一份表（`web/compose.js` 的
  `attachmentsFor/withAttachments/dropAttachmentsKey`），`switchDraft` 切键时先存旧键、再还原新键；
  新会话窗口选好 cwd 时文字与附件一起搬家（`n:` → `n:<cwd>`），会话 ↔ 窗口之间从不搬。
- 发送成功才清附件（写字时的键 + 当前键都清）；发送失败把快照原样还回去。
  删会话连带删它那份草稿与附件（`unstore` + `dropDraftAttachments`），不留垃圾。
- 新门：`test/web-drafts.mjs` 用真 Firefox 跑 16 条判据（文字/图片/文件各会话独立、互不覆盖、n:→n:<cwd> 搬家、
  删会话只清一条、页面无脚本错误），`--selftest` 把「还原附件」改成清空视图必须判红（阴性控制）；
  `test/web-compose.mjs` 补 10 条纯逻辑断言。纯逻辑进 `scripts/gate.sh --fast`，真浏览器门进 `--all`。

**协议独立成包（`pi-hub-protocol@1.0.0`，decouple-r4 §3）**

- 生成器主体搬进契约包 `protocol/bin/gen.mjs`（`exports ./gen`，bin `pi-hub-protocol-gen`），
  hub 的 `scripts/gen-protocol.mjs` 只剩 ≤15 行转发壳（逻辑只有一份）。装了包就能自己生成，
  不再依赖 hub 仓路径；单独安装时用 `--web-out` / `--android <dir>` 指定落点，缺席侧 SKIP(77) 不是假绿。
- 客户端 vendoring 记录：`web/protocol.lock.json` + `pi-hub-android/protocol.lock.json`
  （包版本 / 协议代 / 契约 sha256），`--write` 与产物一起写、`--check` 逐字节核对。
- `scripts/check-protocol.mjs` 契约取数改成**包优先、目录回落**并打印 `source=package|dir`；
  `--selftest` 新增「包里的契约少一个端点 ⇒ 必红」（证明包真被读到，不会被目录那份掩盖）。
- 契约 diff 门：`protocol/bin/diff.mjs`（additive 0 / breaking 1 / unknown 2，含「有破坏但
  `protocolVersion` 没 +1」）+ `scripts/check-protocol-diff.mjs`（old = 上一 `v*` tag 的契约，
  `git show <tag>:...`；无 tag ⇒ 77）。CI test job 每次跑，PR 级拦「改契约忘升版本」；
  `protocol/diff.test.mjs` 十条判别力样本（好样本绿 / 坏样本红 / 坏 JSON 2）。

**web 独立发布（decouple-r4 §2）**

- CI `pack` job：先构 `web/dist`，再 `npm pack` 根包、`npm pack ./web`、`npm pack ./protocol`，
  三个 tarball 都挂 Release（npm 正式发布仍人工 `npm-pub`，token 不进 CI）。
- `test/web-build.mjs` 新增产物级判据：`dist` 无 `node:` import、相对引用不逃出产物目录、
  `.build.json` 文件清单 = 实际文件集合且哈希逐件一致；`web/package.json#piHub.protocolVersion`
  = 生成物 `PROTOCOL_VERSION`，`serverMin` ≤ 根包 version。
- `test/protocol.mjs` 新增：协议包元数据/入口、两份 lock 与当前契约一致、CI 三个 pack 步骤在场、
  web 包声明的兼容代 = 矩阵当前行。

## v0.34.1 — 2026-12-12（未命名会话标题固定为首条用户消息）

**用户 2026-12-12 报障**：客户端会话列表里未命名会话的标题本来该是「用户发的第一句话」，
实际却变成每轮最新那句用户消息的开头 ⇒ 列表标题每轮都在变。

- 根因：`src/sessions-index.mjs#parseHead` 扫头部窗口时，每遇到一条 user 消息就覆盖 `preview`
  （头部 64KB 里最后一条用户消息成了标题；文件超过头部窗口后才会「稳定」但仍是错的）。
- 修法：`preview` 只记**首条非空**用户消息（`if (trimmed && !meta.preview)`），后续轮次一律不覆盖；
  纯空白消息不算一句。`readFilePreview`（续会话语义）与客户端回退链（name → preview → 新会话）不变。
- 测试：新增 `test/session-title.mjs`（索引层首条口径 / 追加第 4 轮后标题不变 / 命名会话 / 空首句 /
  路由层透传 + 坏样本自证），并接进 `pi-hub/plans/hub-gaps/gate.sh` 的 webui 与 all 两条 lane。

## v0.34.0 — 2026-12-12（工作区排序三档：最近活跃 / 客户端交互 / 工作区体积）

**用户 2026-12-12（ui-r18）**：抽屉工作区列表要能按「最近活跃时间」「客户端最近交互」「工作区体积」
切换排序；判据抽成两端共用的纯函数，网页同样享受。

- `web/model.js` 新增 `WORKSPACE_SORT_MODES`（`recent` / `interaction` / `size`，循环顺序固定）、
  `DEFAULT_WORKSPACE_SORT = "interaction"`、`workspaceSortModeOf()`（坏值回落）、`nextWorkspaceSortMode()`、
  `workspaceSortLabel()` / `workspaceSortShortLabel()`、`touchRecentWorkspace()`（客户端交互 LRU）、
  `compareWorkspaceGroupsBy()` / `sortWorkspaceGroups(groups, mode, ctx)`。
  口径与安卓 `WorkspaceSort.kt` 逐字一致（跨端规范 **X7**）：未分类固定最后，三档都用「上一版相对位置 → path」
  兜底（新组不插队）。`compareWorkspaceGroups(a,b)` 保留为 size 档的兼容别名。
- 网页抽屉头新增排序键 `#btn-sort-workspaces`（与刷新键同族 30×30）：点一下循环三档，
  `aria-label` = `排序：<当前档>`，持久化在 localStorage `pihub.workspaceSort`；
  切会话 / 点工作区组头记一次客户端交互（`state.recentWorkspaces`），每次重画记 `state.workspaceOrder`。
- `web/state.js` 新增 `STORE_KEYS.workspaceSort` 与 `workspaceSortMode` / `recentWorkspaces` / `workspaceOrder` 三个状态位。
- 测试：`test/web-model.mjs` 新增 X7 段 11 条（循环/坏值/三档/未分类最后/确定性/LRU）；`test/web-ui.mjs`
  钉住按钮/持久化/上下文；`plans/ui-r18/check-web-sort.mjs` 在真 Firefox 里点完三档（W1–W5）。

## v0.33.0 — 2026-12-12（开机拉起配额 + 排队消息撤回/编辑）

**开机拉起的统计与配额（今日 kickoff 次数 / 今日成本）**

**`pi-hub boot` 有了「今天最多拉几次」与「今天最多花多少」两个闸门（都不配 = 老行为）**

- `boot-state.json` 升 v2：`runs`（原有去重）+ `days`（`{<YYYY-MM-DD>:{<realpath>:{kickoffs:N}}}`，按本地日期记
  每个项目今天成功拉起几次，只留最近 7 天）。**v1 仍可读**，升级不丢去重时间。
- 配置新增根 `limits` 与条目 `quota`（按字段覆盖）：`kickoffsPerDay`（≥1 整数）、`costPerDayUsd`（正数）。
  到线分别 `skip reason=quota_kickoffs` / `quota_cost`，并在 journal 打一行 `BOOT quota … kickoffs=3/5 cost=$1.230/$1.50`。
- 新增 `src/boot-cost.mjs`：「今天这个项目已花多少」**从会话文件实测**（`timestamp >= 本地零点` 的 assistant
  消息 `usage.cost.total` 求和），不自己记账；只对配了 `costPerDayUsd` 的条目扫盘，读不到的项目按「未知」不拦。
- 判定链位置：`expired` 之后、`too_many_live` 之前（已 live 的仍报 `live`）。
- 用例 `test/boot-quota.mjs`（41 条：配额归一化/判定/日账 v1↔v2/挂点/成本实测，含三条阴性控制）。
- 兼容性：不写 `limits`/`quota` 时行为与 v0.32.2 完全一致（`planBootSessions()` 新参数都有缺省值）。

**排队消息的单项撤回 / 编辑（ui-r17 T4，服务端侧）**
- 新增 `POST /v1/sessions/:id/queue/remove`（`{kind,index}`）与 `POST /v1/sessions/:id/queue/update`
  （`{kind,index,text}`），都回 `{steering,followUp}` = 操作后的真实队列。
- pi RPC 只有全局 `clear_queue`（拿全量并清空），没有删一条/改一条 ⇒ hub 用「clear → 内存里改一项
  （`src/queue-ops.mjs`）→ 按原顺序/原行为重投保留项（steering→`steer`、followUp→`follow_up`）」实现；
  **已知竞态**（clear 与重投之间别的投递会排到后面）与回滚口径写进 `docs/PROTOCOL.md`，客户端不得当原子事务。
- 参数非法（坏 kind / 下标越界或非整数 / 空文本）⇒ 先清、再把原队列原样投回，报 400
  `invalid_queue_kind` / `invalid_queue_index` / `invalid_queue_text`；重投中途失败 ⇒ 清半成品 + 投回原队列，
  回滚本身也失败只能报 500 `queue_rewrite_failed`。
- 用例 `test/queue-ops.mjs`（18 条：归一化/撤回/编辑/重投计划保序/空队列）；契约同步（端点、三个 400 码、
  `queue` 事件的 `clients` 加 android），`web/protocol.generated.js` 由生成器重建。
- 本批**未实现 web 侧 UI**（契约 `clients` 保持 `android`）：网页仍只显示排队，撤回/编辑留给安卓客户端。

## v0.32.2 — 2026-12-12（attach 回声 user_message）

**attach 模式补发 `user_message`（桌面 TUI / 插件队列的话不用 F5 也能看见）**
- `src/attached-session.mjs#emitRecord()` 以前**故意不发** `user_message`（怕与本机乐观气泡重复），
  后果是 attach（桌面 TUI 是写者、hub 只读跟随）下任何在桌面侧落盘的用户消息 —— TUI 手敲、
  pi-auto 的 `【pi:auto:idle】`/`【pi:auto:bg-done】` 轻推、信箱投递、handoff kickoff —— 都不进 SSE，
  网页/App 只有 F5 重拉历史才看得到（`GET /v1/sessions/:id/history` 里明明有）。现在落盘即回显：
  `{type:"user_message", text, ts, source:"attach"}`（`text` 与 `assistant_message` 同一 `textOf` 投影，
  `ts` 取文件那条记录）；spawn 路径（`src/pi-session.mjs`）一字未动，`source` 缺省即 spawn。
- 去重移到客户端（它才知道哪个气泡是自己发的）：网页端新增纯函数 `web/echo.js#planUserEcho()` ——
  只看 `pending` 的本机乐观气泡，按「`trim()` 文本 + 120 s 窗 + 最近 200 条」认领：命中 ⇒ 清 `pending`、
  用服务端 `ts` 覆盖、**不新增 DOM**；未命中 ⇒ append。发送路径（`web/composer.js#send()`）现在自己造乐观气泡
  （`optimisticUserItem()`，`pending:true`；发送失败用 `web/messages.js#removeItem()` 撤掉），
  所以 spawn 模式也不再依赖服务端回显的往返延迟。
- 单测：新增 `test/web-echo.mjs`（22 条：窗内/超窗/异文/历史项/空表/两种 `source`/扫描截断 + 三条阴性对照）；
  `test/owner-attach.mjs` 新增「attach 下 user 记录 ⇒ 恰好一条 `user_message`、`text` 逐字、`source=attach`、
  `ts` 来自文件，且不污染 assistant/turn_end 投影」，原来的「attach 不许发 user_message」断言已改写。
- `docs/PROTOCOL.md` 的 `user_message` 行补 `source?`（缺省 = spawn，`"attach"` = 只读跟随的文件投影；
  attach 的到达延迟 ≤500 ms，因为它是 tail 轮询）。

## v0.32.1 — 2026-12-12（web 首屏回归修复 + 配对交付 TLS 指纹）

**web 打开只剩纯背景（v0.32.0 拆模块注入的 `ReferenceError: data is not defined`）**
- `web/panels.js` 的 `bindPanels()` 开头被粘进一段属于 `checkUpdate()` 的
  `if (data?.error) { toast(…); return; }`（`data` 不在作用域）⇒ `app.js#wire` 抛 ReferenceError，
  首屏骨架停转、登录页/主界面都不画。**v0.32.0 的所有静态门（语法/模块图/构建/路由）都是绿的**——
  静态门看不出「运行时抛异常」。已删掉这段注入碎片并重建 `web/dist`。
- 新增 `test/web-render.mjs`：起真 server（127.0.0.1:0、`PI_HUB_NO_AUTH=1`），用本机无头 Firefox
  走 WebDriver BiDi 打开页面，断言 ①`window.__errs` 为空（error + unhandledrejection）②`#boot` 骨架被摘
  ③主界面可见且有正文；`--selftest` 把同一段注入 bug 塞回临时 web root，必须判红（已验证）。
  缺 Firefox ⇒ 打印 SKIP 并退 **77**，不当 PASS。已接进 `scripts/gate.sh --all` 与 `--selftest`。

**配对响应交付 TLS 指纹（App 侧 pinning 的服务端一半）**
- `POST /v1/pair/claim` 成功响应在 TLS 开启时多一个 `tlsFingerprint`（`AB:CD:…`，与
  `/v1/health.tls.fingerprint256`、`/v1/pair/status.tlsFingerprint` 同一枚 SHA-256），App 落盘后对该主机做
  `CertificatePinner`；TLS 关闭时该键**不出现**，响应形状与今天逐字一致。
- `test/tls-server.mjs` 新增 6 条断言（claim 拿到 200 / 有该键 / 与证书逐字一致 / 形态
  `^[0-9A-F]{2}(:[0-9A-F]{2}){31}$` / 仍不回显 token）；`test/pair-simple.mjs` 加**阴性控制**「明文 hub 的
  claim 响应无 `tlsFingerprint` 键」（把服务端改成恒带该键 ⇒ 该条必红，已实测）。
- `docs/PROTOCOL.md` 的 `/v1/pair/claim` 契约行补上这条响应字段。

## v0.32.0 — 2026-12-12（web 自包含 + 协议夹具/生成器）

**`web/` 不带服务端也能构建；协议从「散文 + 四向对照」长到「夹具 + 生成常量」**

- **web 自包含 + 拆模块**：`web/app.js` 4938 行 → **381 行入口薄壳** + 九个域模块
  （`state/net/sessions/messages/timeline/composer/panels/dialogs/actions`）。构建/打包工具搬进 `web/scripts/`
  （仓根 `scripts/build-web.mjs`、`scripts/pack-web.mjs` 各 14 行薄壳）；**模块清单不再手写**，从入口 import 图自动发现，
  所有模块边（含子目录）都注入 `?v=`。新增 `test/web-modules.mjs`：入口 ≤400 行、模块 ≤800 行（`model.js` 按冻结基线只许缩）、
  import 图无环、无孤儿、`web/**` 不许 import `../src`。
- **协议夹具**：`protocol/fixtures/` 34 个事件样本 + 94 个错误码样本 + 3 个连接样本（`live` / `gap` / `: ping` 注释帧），
  `protocol/fixtures.test.mjs` 钉覆盖与归属（缺/多都红）。
- **协议生成器**：`scripts/gen-protocol.mjs` 从契约生成 `web/protocol.generated.js`、安卓 `ProtocolGenerated.kt`
  与安卓夹具快照；`--check` 逐字节比（漂移/缺文件红，安卓仓缺席 77）。web `stream.js` 的连接常量与安卓帧名/协议版本
  改为消费生成物；`docs/PROTOCOL-COMPAT.md` 兼容矩阵由 `test/protocol.mjs` 机检。
- **网页兼容元数据**：`web/package.json` 的 `piHub:{protocolVersion,serverMin}` 与契约/服务端版本对齐（门禁断言）。
- 顺带修的上游门过期判据：`check-protocol` 认生成常量（映射由契约喂入）并给 web 静默阈值补「字面量或派生」判据；
  `cross-platform` 规范断言路径跟随拆模块；`hub-gaps` A3 白名单支持目录前缀（新增夹具不再逐条列）。
- 门：`bash plans/decouple-r3/gate.sh --lane all` = 0（FAIL=0 SKIP=0），`--selftest` 7 类坏样本必红；
  `bash scripts/gate.sh --all` = 0（13 步含 smoke）；npm 包内含 `protocol/fixtures/`。

## v0.31.2 — 2026-12-12（依赖预检口径落地 + 文案与实测对齐）

- `scripts/gate.sh` 的依赖预检改为**集合探测**并实测三态：`pi-mailbox` / `pi-session-integrity`
  **任一**解析不到 ⇒ 开跑前 `SKIP` + 退出 **77**（原「只探 pi-mailbox」的口径会让只缺另一个包时漏成后续步骤失败）。
  实测：仓内 `--all`=0（12 步含 smoke）、只藏 `pi-session-integrity`=77、只藏 `pi-mailbox`=77（临时改名 + trap 恢复，两包复原已核）。
- 三处「未 `npm i` ⇒ 77」文案（`scripts/gate.sh`、`docs/WEB-SURFACE.md`、`scripts/check-decouple.mjs` 头注释）与实测一致。
- 运行时零改动（`src/` 未动）。

## v0.31.1 — 2026-12-12（门禁收紧 + smoke 判据跟上 gap 契约）

**解耦门的「刻意窄」补上拼接/跨行绕过；decouple-r2 漏跑的 smoke 回归补齐**

- **解耦门 D1/D2 先归一再判**（`scripts/check-decouple.mjs`）：新增纯函数 `normalizeForScan`，把同一表达式里
  连续静态字符串字面量接成一个（`"index" + ".html"`）、把 `.` 开头的续行并回上一行（`fs\n  .readFileSync(`），
  虚拟行号 == 物理行号（命中仍可按 `文件:行` grep）。`WEB_DIR_REFS` 增一条 `"web/…"` 形态（`"web" + "/"` 归一后）。
  `--selftest` 坏样本 6 → 11 条（拼接资产名、拼接 web 目录×2、跨行 readFileSync、模板串静态段）+ 2 条归一纯函数直断。
- **smoke 重连判据 gap 感知**（`test/smoke.mjs`）：游标超前（`since` 远大于最新 seq）必须**先收到 `gap`**
  （带 `oldestSeq`/`latestSeq`、无 `id:`、在 `live` 之前），`live` 与 `status` 各恰好一帧，回放段不得带 `seq`。
  旧判据写死「头帧必须是 `live`」，gap 契约落地后**只要发 gap 就必红**——这是 decouple-r2 只跑 `--fast`
  漏掉 `--all`（含 smoke）留下的回归，本版补齐。
- 运行时零改动（`src/` 未动）；`bash scripts/gate.sh --all` 13 步全 PASS。

## v0.31.0 — 2026-12-12（连接协议规范化：契约 connection / gap 帧 / web 连接层）

**SSE 连接语义从「三处散文 + 三份常量」变成一份契约；环形缓冲滚掉事件时客户端不再静默丢消息**

- **契约 `connection`**（`protocol/endpoints.json` 顶层）：游标 `since`/去重 `seq`/命名空间 `epoch`/
  权威边界 data `live`、心跳 15 s + 静默判死 75 s、环形窗口 2000、重连 `2 s ×2 封顶 10 s`、
  `401/403/404` 停；`src/protocol.mjs` 导出 `CONNECTION`，`HEARTBEAT_MS`/两个 `RING_MAX` 改为从它取，
  `check-protocol` 增加连接常量对照（含 3 类坏样本自测）。
- **`gap` 帧**：`since` 落在环形缓冲已滚掉区间或超前已发 seq 时，服务端先发
  `{"type":"gap",epoch,since,oldestSeq,latestSeq}`（无 `id:`、不回放），再发 `live`（`since=latestSeq`）；
  客户端把游标置为 `latestSeq` 并全量重拉该会话历史。老客户端按未知类型忽略（向后兼容）。
  `test/stream-gap.mjs` 23 条（6 种边界，真实字节流）。
- **web 连接层抽成 `web/stream.js`**：`createStream()`（不碰 DOM、可注入 EventSource/timer）承载首连回放丢弃、
  seq 去重、epoch 归零、gap 重拉、75 s 判死、指数退避；`app.js` 只留视图接线。`test/web-stream.mjs` 51 条 +
  4 类坏实现自测必红。
- **`pi-hub-web` 独立交付**：`web/package.json`（只发 `dist/`）+ `scripts/pack-web.mjs` 解 tar 断言
  （布局/必需文件/清单 sha256）；静态 root 解析新增 `node_modules/pi-hub-web/dist` 与 hoisted 兄弟包；
  `docs/WEB-SURFACE.md` 增外置部署（同源反代，含 SSE 的 `proxy_buffering off`）。
- **`live` 事件 `clients` 补 android**：data `live` 已是两端权威边界（注释帧仅 legacy 兼容）。
- docs：`docs/PROTOCOL.md` 新增「连接（游标 / 边界 / gap / 心跳 / 重连）」一节。

## v0.30.0 — 2026-12-12（web 独立交付 + 交互确认修复）

**web 变成独立可发布制品；`pi-hub stop/restart` 的 TTY 确认不再崩**

- **`pi-hub-web` 独立包**：`web/package.json`（`files:["dist/"]`、零依赖、`build`/`pack:check`）；
  `scripts/pack-web.mjs` 构建 → `npm pack`（临时目录，不出网）→ 解 tar 断言「只含 `package/dist/**` +
  元数据、含 `index.html`/`app.js`/`.build.json`、清单 sha256 与内容一致」；`test/web-package.mjs` 13 条 +
  3 类坏样本必红。服务端静态 root 解析新增外置位：`PI_HUB_WEB_ROOT` > 包内 `node_modules/pi-hub-web/dist` >
  兄弟 hoisted > `web/dist` > `web`。`docs/WEB-SURFACE.md` 增「外置部署（同源反代）」：Nginx 静态 +
  `/v1` 反代 + `PI_HUB_WEB=off`（含 SSE 的 `proxy_buffering off`）。
- **修复 `pi-hub stop` 在 TTY 下的 `ReferenceError: readline is not defined`**：`src/cli/shared.mjs` 的
  `askLine` 改用 `node:readline/promises`；EOF 时 `question()` 的 promise 不会 settle，改为 close/question
  竞速（按取消处理），不再挂死或 exit 13。`confirmLiveGuard` 读不到确认输入时打印会话清单并给
  `--yes` / `--dry-run` / `pi-hub status` 出路（code=4，不执行破坏性动作）。
- **错误兜底不再只甩栈**：`bin/pi-hub.mjs` 默认一行结论 + 下一步（`PI_HUB_DEBUG=1` 才展开栈）；
  `stop`/`restart` 额外提示 `--yes` / `--dry-run`。
- 新增 `test/cli-ask-guard.mjs`（14 条：真 `askLine` 子进程喂 y/n/EOF、ask 抛错、`--yes` 端到端），
  接入 `scripts/gate.sh --all`、CI 与 `hub-gaps --lane server` 名单。

## v0.29.0 — 2026-12-12（r13：协议独立成零依赖包 + 仓内单入口门）

**协议从「仓内 JSON + 脚本」变成第三方可 `import` 的包；解耦与协议检查终于能在产品仓里一条命令复跑**

- **`pi-hub-protocol` 包**：`protocol/` 自带 `package.json`（零依赖、`main`/`exports` 指向 `index.mjs`）与
  `index.mjs`：导出 `PROTOCOL_VERSION` / `contract`（深冻结）/ `endpoints()` / `endpointsByClient()` /
  `endpoint()` / `endpointPath()` / `events()` / `eventTypes()` / `errors()` / `errorCodes()` / `validate()` /
  `ENDPOINTS_BY_ID`（只读 Map 视图：`set`/`delete`/`clear` 必抛 `TypeError`）。**不做快照**：加载时从同目录 `endpoints.json` 读，契约改一处包自动跟。
  `endpointPath(id, params)` 缺占位参数/多余参数/未知 id 都是 `RangeError`（消息带名字）。`protocol/test.mjs`
  33 断言 + 5 类坏样本（重复 id / 非法 auth / 未声明 client / 缺占位参数 / `protocolVersion` 非整数）必红。
- **解耦判据进仓** `scripts/check-decouple.mjs`：D1 服务端源码出现 web 资产名只许在 `static.mjs`/`web-surface.mjs`；
  D2 服务端对 `web/` 读盘只许在 `static.mjs`；D3 `PI_HUB_WEB=off` 下 `/`、`/index.html`、`/app.js`、`/style.css`、
  `/v1/web/session` 全 404 且 `/v1/health` 200（临时 HOME + 随机端口）；D4 静态白名单/穿越/symlink 逃逸/root 优先级；
  D5 `package.json files` 覆盖 `protocol/`/`web/`/`docs/`/`bin/`/`src/`/`systemd/`。`--selftest` 6 类坏样本必红；未 `npm i` 时 gate 整体退 77。
- **仓内单入口门** `bash scripts/gate.sh [--fast|--all|--selftest]`：退出码 **0/1/77**；`--fast` = syntax →
  check-protocol（含 android 侧）→ check-decouple → build-web `--check` → protocol 测试；`--all` 追加 web 四件套 +
  smoke（`slots run`）；**缺 android 源码 ⇒ 77（SKIP 不再当 PASS，规则 30）**。CHANGELOG 里只活在 suite 根的
  `decouple-r1/gate.sh`、`protocol-r2/gate.sh` 不再不可复跑。
- `scripts/check-protocol.mjs` 增 `--strict`：缺 android 源码时退 77 而非 0。
- 门禁：`bash scripts/gate.sh --fast` = 0、`--selftest` = 0、`--all`（smoke 走 slots）= 0；无 android 兄弟目录的副本 `--all` = 77。

## v0.28.0 — 2026-12-11（协议层抽象第二轮：SSE 事件与错误码进契约）

**协议的三块（端点 / 事件 / 错误码）现在都由同一份契约 + 同一道门禁钉住**

- **事件进契约**：`protocol/endpoints.json` 新增 `events[]`（34 条 `type`，带 `clients`/`status`）。
  `scripts/check-protocol.mjs` 做四向对照：服务端 `type: "x"` 字面 ↔ 契约 ↔ `docs/PROTOCOL.md` 事件表 ↔
  web `case "x"` / android `when (type)` 的实测消费。改名/新增/删除事件必须三处同批改，否则门禁红。
  另外把文档漏掉的 `live`（边界帧）/`thinking_level`/`forked`（legacy）三条补进事件表。
- **错误码进契约**：新增 `errors[]`（94 条，`code`/`http`/`status`，按端标注 `clients`）。服务端从
  `HttpError(…, "code")` / `PairingError` / `fail()` / `reject()` / `errorBody()` / `code: "x"` / 错误三元组抽取；
  与客户端的分支（web `code === "x"`、android `errorCode == "x"` 与 `when (…errorCode)`）和文档表三方对照。
  文档表同时补齐 21 条此前漏登记的真实错误码（`already_approved`/`unknown_device`/`web_disabled`/`pair_*` legacy 等）。
- **`/v1/health` 增 `protocolVersion`**：客户端据此判断对面 hub 的契约能力，不再拿产品版本号猜。
  真源是契约顶层 `protocolVersion`；服务端常量在 `src/protocol.mjs`，两者不一致由门禁红。
- **契约随包发布**：`package.json` 的 `files` 补 `protocol`（此前 npm 包里 README 引用的「唯一真源」根本不存在）。
- 门禁：`bash plans/protocol-r2/gate.sh --lane all`；`--selftest` 5 条坏样本（删事件/客户端标注不符/
  客户端用未声明错误码/文档表删行/`files` 去掉 protocol）全部必红。

## v0.27.1 — 2026-12-11（CLI：老 hub 场景的版本错配读数）

**「npm 升级了但服务没重启」不再被误报成「磁盘版本读不到」**

- `pi-hub status` / `update --check`：运行中的 hub 若是 < 0.27.0（`/v1/health` 没有 `installedVersion`），
  旧实现会打出「磁盘版本读不到」—— 而 CLI 自己就装在磁盘上、完全能读本份 `package.json`。
  现在用本地读到的版本兜底，实测（进程 v0.26.2 / 磁盘 v0.27.0）打出
  `版本  进程 v0.26.2 / 磁盘 v0.27.0  ⚠ 版本不一致：重启后生效（pi-hub restart）`。
- `status` 的「本版更新」段改以**本地 CHANGELOG** 为准：运行中进程的 `currentNotes` 会比磁盘旧，
  以前会打出「本版更新 v0.26.2 / 有新版 v0.26.2 → v0.27.0」的自相矛盾读数。
- 测试：`test/cli-restart-guard.mjs` 补两条（老 hub + 本地版本不一致/一致），证明兜底真的生效。

## v0.27.0 — 2026-12-11（服务端↔web 解耦 + 客户端协议独立 + 稳定性运维协议）

**web 变成可替换的构建产物；协议有了单一真源与机检门；重启/停服前先看清会打断谁**

- **服务端不再认识 web 文件名**：`src/static.mjs` 从「11 条精确路由 + 运行时 `?v=` 哈希注入」改成
  「root 子树 + 扩展名白名单 + realpath containment」哑托管；root = `PI_HUB_WEB_ROOT` > `web/dist` > `web/`。
  新增 `PI_HUB_WEB=off`：纯 API 部署（`/` 与 `/v1/web/*` 404，其余 `/v1` 照常）。新增 web 文件不再需要改 `src/`。
- **web 构建器**：`scripts/build-web.mjs`（零依赖、可重复）把 `web/` 构建成 `web/dist/`（内容哈希 `?v=`、
  `modulepreload` 静态展开、`.build.json`）；`npm run build:web` / `--check`；`prepublishOnly` 自动构建。
  `web/README.md` 写明 dist 契约与日后换 Vue/Vite 的接缝（服务端 0 改动，CSP/SW 约束不变）。
- **协议独立**：`protocol/endpoints.json`（73 条端点，method/path/auth/clients/status）+ `docs/PROTOCOL.md`
  （鉴权/错误码/SSE/版本策略）+ `scripts/check-protocol.mjs` 三方对照门（服务端路由 ↔ 契约 ↔ web/android 消费）；
  `--selftest` 证明删端点/拼错/clients 标错必红。README 的 API 段只留入口。
- **K1 版本错配可见性**：`/v1/health` 只增 `installedVersion` / `versionSkew` / `webAssetsVersion` /
  `webAssetsSkew`；`pi-hub status` 打「进程 vX / 磁盘 vY」，npm 升级未重启时提示重启；`status --json` 同步。
- **K2 restart/stop 二次确认**：live>0 时先列出会打断的会话；交互终端提问，非交互必须 `--yes`（否则退出码 **4**），
  `--dry-run` 只打印计划、绝不发信号。`update` 的确认框同样列出 live 清单。
- **K3 重启续接（纯机械）**：开关统一到 `settings.json` 的 `resumeAfterRestart`（> `PI_HUB_RESUME_AFTER_RESTART`
  > legacy `admin.json`）；`restart --resume/--no-resume` 写 `restart-intent.json`；只有**重启意图 + ≤10 min** 的
  `interrupted.json` 快照才会恢复，普通 `stop` → `start` 不恢复；恢复只 `registry.open`（不重发消息、不跑工具）。
  协议与边界：`docs/OPS-PROTOCOL.md`。
- 门禁：`bash plans/decouple-r1/gate.sh --lane all`、`bash plans/ops-stability-r1/gate.sh --lane all`
  均 PASS（含 `--selftest`）；`hub-gaps --lane core/server/web/webui` 与 `cross-platform --lane spec/api` 全绿。

## v0.26.2 — 2026-12-11（依赖声明对齐 + 锁文件）

**两条协议真源的版本声明追上实装；CI 首次带上 `package-lock.json`**

- `dependencies`：`pi-mailbox ^0.7.4 → ^0.10.1`、`pi-session-integrity ^0.5.3 → ^0.5.6`。
  0.x 的 caret 只覆盖同一 minor（`^0.7.4` = `>=0.7.4 <0.8.0`），旧声明在新机器上装的是 0.7.x，
  而 hub 用的 `pi-mailbox/contract`（`mailboxRoot` / `writeMessage`）与 `pi-session-integrity/core`
  都是 0.10.x / 0.5.6 的形状 —— 声明与实装不一致时，「装依赖能起」只是本机 symlink 的假象。
- 新增 `package-lock.json`（按 registry 解析：`pi-mailbox 0.10.1` / `pi-session-integrity 0.5.6` /
  间接 `pi-plugin-kit 0.5.0`）；CI 的 `npm install` 走锁文件，不再每次随 `^` 漂移。
- 本机 dev 的 `node_modules` 仍是指向 `~/pi-plugins` 工作树的 symlink：README §依赖 写明**不要在这个仓跑
  `npm install`**（会换回 registry 副本，契约就测不到工作树了），恢复命令一并写上。
- `hub-gaps` gate 的 `server` lane 边界加 `package-lock.json`（新增文件必须登记，否则越界即 FAIL）。
- 无运行时行为改动：`gate.sh --all` = PASS（零依赖退化路径、owner 指针、attach 投递用例全绿）。

## v0.26.1 — 2026-12-11（公网 IPv4 直连候选 + 白名单回环告警）

**`/v1/reach` 多出「公网 IPv4 直连」一条路，白名单收窄不再静默锁死本机**

- `classifyAddress` 新增 `v4public` 桶（公网可路由 IPv4：排除私网/CGNAT/回环/链路本地/组播/保留段），
  `reachPlan()` 因此多出 `mode:"v4public"` 候选（难度排在 v6 之后），`formatReachLines` 记为「公网 IPv4」。
  文案写明**有公网 v4 ≠ 入站可达**：vivo 实测校园网 `114.214.195.61` 从 4G ping 100% 丢包、
  6768/18090 任意端口都超时（校园网 IPv4 入站被封），所以候选只保证「服务端在这块网卡上监听」，可达性以手机实测为准。
- 新增纯函数 `allowCidrsCoverLoopback(cidrs)`；hub 启动时若 `PI_HUB_ALLOW_CIDRS` 不含 `127.0.0.0/8,::1/128`
  就打一行告警 —— `PI_HUB_ALLOW_CIDRS` 是**完全替换**默认集合，按文档收窄成运营商前缀会把本机回环一起取消，
  于是 `adb reverse` 配对 / 本机浏览器 / CLI 管理路由全变 `403 ip_not_allowed`（vivo 配对时踩到）。
  语义不变（显式列表就是显式列表），只把它变成显眼的告警。
- `docs/FIRST-RUN.md` §7 与 `src/reach.mjs` 的 v6 提示补上 `127.0.0.0/8,::1/128` 与「已知限制」。
- 测试：`test/net-allow.mjs` +6 条（含覆盖判据的四个边界），`test/reach.mjs` +2 条（isGlobalV4 收/不收 + v4public 候选与回环监听下的修复命令）。

## v0.26.0 — 2026-12-11（预约启动 B-1 + 运行中发送 steer B-2）

**`boot-sessions.json` 支持 `at` / `every` / `windowMinutes`，timer 拆成两对**

- 新增可选字段（版本仍为 1）：`at`（`YYYY-MM-DDTHH:MM`，本地时区，一次性）、`every`（5 段 cron，周期）、
  `windowMinutes`（整数 1-120，默认 10）。`at` 与 `every` 同时写 / `windowMinutes` 越界 / 格式坏 = 配置错误（exit 2）。
- 判定抽成纯函数 `scheduleDecision(item, nowMs, lastRunMs)`（`src/boot.mjs` 导出，不碰磁盘/网络）：
  `not_due` / `expired_at` / `ran_recently` / `ok`；落点是 `planBootSessions` 判定链**最前面**（在 live 判定与任何
  `openSession`/`promptSession` 之前）—— 已在跑的会话不会因预约到点而收到消息。
- 去重状态 `~/.config/pi-hub/boot-state.json`（`{version:1,runs:{<realpath(项目根)>:ISO8601}}`）：只在 `BOOT ok` 后写，
  `at` 与 `every` 共用；同一窗口内 timer 二次触发 ⇒ `skip reason=ran_recently`，不重复拉起。
- 补跑上界 **23h**（不是 24h）：pi-auto 的 `BOOT_INBOX_STALE_MS=24h`，(23h,24h] 补跑只会拉起一个空转会话。
- systemd 从一对拆成**两对**（`desktop-gate` 冲突所致：`awaitDesktopGate` 过了 grace 仍先 probe 一次，
  单 timer 加 `OnCalendar` 会让人在电脑前时预约永远不跑）：
  - `pi-hub-boot.{service,timer}`：`OnBootSec=90s` / `Persistent=false` / `ExecStart=… boot --tick boot --wait-ready 60s --desktop-grace 5m`，
    只跑无 `at`/`every` 的条目，保留桌面闸门；
  - `pi-hub-boot-schedule.{service,timer}`（新）：`OnCalendar=*:0/5` / `Persistent=true` /
    `ExecStart=… boot --tick schedule --wait-ready 60s`（**不带** `--desktop-grace`：预约优先），只跑预约条目，精度 ≤ 5 分钟。
- CLI：`pi-hub boot --tick <boot|schedule|all>`（缺省 `all`）。`install` 写 4 个 unit、enable 两个 timer；
  `uninstall` 同步删两个新 unit。
- 测试：新增 `test/boot-schedule.mjs`（12 类边界 + cron/at 解析器 + state 读坏/写失败 + tick 分流），
  `test/boot.mjs` 补「已 live 的条目预约到点 ⇒ reason=live 且一次 HTTP 都不发」，`test/install.mjs` 改两对 unit 断言。

### 客户端：运行中发送默认「插队」（B-2）

- 网页输入栏新增 `#btn-send-mode`（`⇥ 插队` / `⏳ 排队`），默认插队：会话 `status=running` 时发送走
  `prompt` + `streamingBehavior:"steer"`（服务端本来就有，客户端此前硬编码 `followUp`）；
  选「排队」才发 `followUp`。持久化在 `localStorage["pi-hub.streamingSendMode"]`。
- 安卓同款（`Settings.streamingSendMode`，缺省 `steer`；`Api.kt` 的 send 路径与 `Ui.kt` 输入栏切换控件）。
- 测试：新增 `test/web-steer.mjs`（6 条静态断言）；真机取证（MDX5T20730009849，0.17.9 debug）：
  插队 ⇒ SSE `user_message` 落在本轮内（assistant 仍在生成）；排队 ⇒ 落到本轮 `turn_end` 之后。

## v0.25.7 — 2026-12-10

**HTTPS 接线（`pi-hub install --tls-init`）+ 三处真实 bug**

- 新增 `src/tls.mjs`（零新依赖）：证书解析走 `node:crypto` 的 `X509Certificate`，解析不出就拒绝启动；
  自签生成走系统 `openssl`（EC P-256 / SHA-256 / 825 天，SAN 含本机全部 v4/v6 与主机名；
  已存在不覆盖，`--force` 才重生 —— 指纹是 App 的信任锚）。没 openssl 时如实 exit 78，不自己手搮 ASN.1。
- 接线：`PI_HUB_TLS_CERT/KEY` 同时给出才走 `https.createServer`（**只给一半直接拒绝启动**，
  不允许静默退回明文）；`/v1/health.tls` 回指纹/自签/到期；`/v1/pair/status` 带 `tlsFingerprint`
  （信任锚随配对码交付）；`/v1/reach`、banner、`status`、`token --pair` 的地址全部变 `https://`；
  给 pi 子进程改注 `NODE_EXTRA_CA_CERTS` 指向同张证书（插件的 hub provider 回调不再报证书错）。
- 修 bug 1（**真实存在**）：`statusSnapshot()` 调 `probeHealth({port, token})` **漏传 host** ⇒ 绑在具体网卡地址上的
  实例（`--host 192.168.7.9`）永远报「未运行」。现在如实传，且 `probeHealth()` 先试 http、失败再试 https
  （证书校验关掉：这一步只回答「端口上有没有东西应」；可信性靠令牌 + 指纹）。
- 修 bug 2：`formatListenUrl` / `reachPlan` 拿不到 scheme，TLS 开启后仍拼 `http://` —— 现在统一按
  `health.tls` / env 判，候选与提示全部 https。
- 回归：新增 `test/tls.mjs`（7 条，含「只配一半必须抛错」与指纹与 `openssl -fingerprint` 逐字一致）与
  `test/tls-server.mjs`（8 条：不混协议 / health.tls / 候选全 https / 配对交付指纹），均入 `hub-gaps` server lane。

## v0.25.6 — 2026-12-10

**公网 IPv6 直连进候选表（双栈监听 + 手机走流量也能连、不占 VPN）**

- 实测前提（`plans/remote-access-r1/RESULT-E1-IPV6.md`）：手机电信 4G → CERNET IPv6 主机，
  `GET /v1/sessions` **200 @ 91 ms**、`ping6` avg **47.9 ms**、197 KB 静态资源 **728 KB/s**，全程零中继、零 VPN。
- 根因：`classifyInterfaces()` 以前直接丢掉所有 IPv6（`family !== "IPv4"` → continue），于是「绑了具体公网地址」时
  `firstRunGuide` 的 `phoneUrls` 永远为空，首启 banner 误报「现在只监听回环」，用户照着走 USB/Tailscale 而不去试 v6。
- 修法（`src/reach.mjs`）：公网 v6 单独成桶（链路本地/ULA/回环/组播不收、`%eth0` 这类 scope 剥掉），
  `reachPlan()` 新出 `mode:"v6"` 候选（URL 自动套方括号，可用性按 `wildcard || 绑定值` 判，回环时给 `pi-hub install --host ::`），
  banner / `status` / `token --pair` / `GET /v1/reach` 四处一起修好；`PI_HUB_HOST=::` 双栈开始有正经文案。
- 安全默认不动：双栈 + 默认 `PI_HUB_ALLOW_CIDRS` 时，公网来源仍然 **403 ip_not_allowed**（实测手机 4G 打双栈实例回 403）；
  要真放开必须显式写运营商前缀，不能 `*` 图省事。
- 文档：README 接入表加 ⑥、`docs/FIRST-RUN.md` 新增 §7（白名单 / 四条判据 / 明文与 AUP 限制）、`-h` 场景 2 补 `--host ::`。
- 回归：`test/reach.mjs` 新增 4 条（v6 归类边界、v6 桶、绑具体 v6 时 phoneUrls 非空、通配/回环两种要求）；
  旧 15 条全绿。

## v0.25.5 — 2026-12-10

**修多前缀机器上 `pi-hub update` 装进錯的前缀（exit 3「装完还是旧版」）**

- 根因：`<prefix>/bin/npm` 的 shebang 是 `#!/usr/bin/env node`，而 npm 的 globalPrefix 由**跑它的那个 node**
  的安装目录推出，不看 npm 脚本自己在哪里。旧代码只把命令指到前缀内的 npm，node 还是 PATH 上那套
  ⇒ npm 报「changed 4 packages」但包装进了另一套前缀（本机实测：fnm v26 前缀的 npm 被 PATH 上的 node v24 跑，
  装到 v24 的 `lib/node_modules`，v26 那份依旧 0.25.3），随后被事后核对如实报成 exit 3。
- 修法：新增 `npmEnvFor(prefix, env)`，用前缀内 npm 时同时把 `<prefix>/bin` 前置到 PATH（前缀内没 node 就原样返回）；
  `pi-hub update` 的「将执行 …」行会把这次 PATH 前置说出来； exit 3 的提示补一句怎么核对装到哪去了。
- 回归：`test/update-cli.mjs` 新增 5 条 `npmEnvFor` 断言；`check-syntax` 110/110、`hub-gaps --all` = PASS。

## v0.25.4 — 2026-12-10

**修 `pi-hub update` 静默十几秒（看起来像卡死）**

- 根因不在网络本身：`curl` 继承 `~/.curlrc` 的 `retry = 5` + `retry-all-errors`，代理对 `api.github.com` 回
  **403** 时会被退避重试 6 次 —— 实测 `pi-hub update --check` **13.6 s / 12.9 s**，全程零输出，用户按 ^C 判「超时没反应」。
- 命令行显式带上 `--retry 0`（不吃 rc 的重试）+ `--connect-timeout ≤ 3 s`（建链别吃光整份预算）；
  Node `https` 直连兜底本来就能 1.7 s 拿到 200，现在这条路真的轮得到。
- 实测（本机）：取数 14.7 s → **0.68 s**；`pi-hub update --check` 13.6 s → **1.0–1.5 s**；
  整条 `update --yes --force --no-restart`（查版本 → 装 → 核 PATH）**1.08 s**。
- 回归：`test/update-check.mjs` 新增 5 条 `curlArgs` 断言（`--retry 0` / 总时限 / 连接超时 / URL 收尾），
  `node test/check-syntax.mjs` 110/110、`bash plans/hub-gaps/gate.sh --all` = PASS（0 fail 0 skip）。

## v0.25.3 — 2026-12-10

**侧栏排版 / 入口去重 + 会话与工作区手动刷新**

- **折叠态图标栏**：`π` 回到最顶部（删掉给 fixed ☰ 留的 52px 空带）；删掉 `🔍` 入口 —— 它的唯一动作是「展开侧栏 + 聚焦搜索框」，
  而展开后的列表本来就带搜索框（用户：「搜索会话应该被展开会话列表包含」）。
- **展开态抽屉头**：宽屏不再给 ☰ 让 48px（用户：「搜索那一栏左边有一个空的方块状占位」），搜索框吃满抽屉宽度；
  窄屏（<900px）与 ☰ 同一行，仍保留 48px 让位。删掉抽屉头的 `‹`（与 ☰ 同一动作，一个动作全屏只留一个入口）。
- **新增刷新按钮**（抽屉头右端 `⟳`）：网页没有会话列表轮询、`session_added` 只覆盖 hub 自己创建的会话，
  所以 TUI 里新建的会话要等下一次拉取才出现。刷新一次同时拉会话 + 工作区，**保留搜索词与列表滚动位置**，
  刷新中禁用并转圈（`prefers-reduced-motion` 下不转），失败 toast。注：`hide_empty=1` 下一条消息都没有的新会话仍不列（既定口径）。
- **修窄屏 Firefox 收起入口被盖**：`#app` 是 `.screen`（`position:fixed`）⇒ 自成层叠上下文，里面的 fixed `☰`（z42）
  压不过兄弟 `#drawer`（z40）。把 `#btn-drawer` hoist 到 `#app` 外面（`#drawer` 的兄弟），登录页由
  `#login:not([hidden]) ~ #btn-drawer` 隐藏。Firefox 实拍：窄屏 0..48px 带由「命中 div.drawer-head」变为「命中 button#btn-drawer」。
- `sw.js` 缓存壳 `pihub-shell-v6 → v7`。
- 回归：`test/web-ui.mjs` 按新契约重写 8 条旧断言并新增 6 条（π 首位、两个重复入口不存在、宽屏无 48px、
  ☰ 挂在 #app 外面、刷新保留滚动/搜索、登录页隐藏 ☰），整套 0 FAIL；`hub-gaps --lane all` = PASS；
  Firefox BiDi 像素取证 `r1` 的 ①②③④⑤ 全 PASS（含改前 FAIL/改后 PASS 两版）。

## v0.25.2 — 2026-12-10

**侧栏收起入口放到抽屉自己顶部**（用户报「整条会话侧栏没法收起」）

- 原来只有左上角那个 fixed 的 `☰`（8–44px 窄带、视觉上还被抽屉压着）是侧栏开关；抽屉里没有任何收起控件。
  现在 `#btn-drawer-collapse`（`‹`，抽屉头右侧）与它**同一动作**（`toggleSidebar`）：≥900px 切 56px 图标栏、
  <900px 关抽屉；`aria-expanded` 跟着展开态走。往返都用 localStorage 记忆（`pihub.sidebarCollapsed` 不变）。
- `sw.js` 缓存壳 `pihub-shell-v5 → v6`：改了 HTML/CSS/JS 必须让老页面拿到新壳（否则点不到新按钮）。
- 回归：`test/web-ui.mjs` 新增 3 条（按钮存在/已接线/有样式），整套仍 0 FAIL。

## v0.25.1 — 2026-12-10

**修复 SSE 订阅时的两处「客户端只能靠事件流猜状态」缺口（长工具等待没有停止键 / 重启后网页不显示新消息）**

- **`live` 边界帧带 `epoch`**（`pid:uuid`，每个会话对象一个）：seq 是「会话对象内从 1 数」，
  客户端按 `since=lastSeq` 重连并按 seq 去重 ⇒ hub 重启后旧游标比新 seq 大，新事件被**整段丢掉**
  （现象：重启后网页里用户自己发的消息不出现，必须刷新）。网页据此换 epoch 即把游标归零；安卓本就不按 seq 丢弃，无需改。
- **边界之后补「当前状态 + 仍在跑的工具」**：原来这两类补帧写在 `live` 边界**之前**，而网页在边界前一律丢弃
  （回放段）、安卓要求 `boundarySeen` ⇒ 谁都没收到。现在 `status{status,isStreaming,isCompacting,replay:true}`
  与 `activeToolEvents()` 都补在边界之后（无 `id:`、不占 seq）。修掉「脚本还没返回时 web 以为 idle、没有停止/中断键」：
  长工具执行期间 pi 不发任何事件，新开/刷新的客户端只能靠这一帧知道还在跑。
- 回归：新增 `test/sse-restore.mjs`（14 断言，含两条反假绿变异：去掉 epoch / 把补帧挪回边界之前都必红）；
  `test/smoke.mjs` 的重连断言从「只有边界帧」改成「回放里不含带 seq 的会话事件 + 有一帧状态补帧」。
  `hub-gaps/gate.sh --all` = fails 0 / skips 0。

## v0.25.0 — 2026-12-10

**子代理面板 V2（服务端 `agents[]` + 网页徽标/抽屉）· `pi-hub uninstall --front` 补齐**

- **`GET /v1/subagents?session=&agents=1&limit=`**：在 V1 计数之外返回 `agents:[{runId,label,agent,state,toolCount,turnCount,durationMs,startedAt,lastActivityAt,failureReason,alive}]`
  + `truncated`/`source`/`scannedAt`（limit 缺省 20、上限 100，非法值 `400 invalid_limit`）。排序「活着的在前、同组按最近活动降序」；
  缺字段一律 `null`（不填 0）；`failureReason` 只在 `failed`/`error`/`rejected` 给一行（complete 残留不显示）。
  `agents[]` 从同一份 V1 快照派生 ⇒ 不额外读盘、不 listdir run 根、不碰 `events.jsonl`，仍不进 SSE emit 路径（`test/subagents.mjs` 54 断言）。
- **网页**：`#agent-slot` 徽标（`子代理 N 个（活跃 M）`，0 个隐藏、旧服务端静默降级）+ 点开的 `#agent-panel`
  （逐条 label/agent/状态/时长/工具次数/轮数，失败一行；5 s 节流轮询、切会话丢弃回包；文案与阈值全在 `web/model.js` 纯函数里单测）。
- **`pi-hub uninstall --front`**：对称删除 `install --front` 写的四个 unit（`pi-hub-front.service` / `pi-hub@.service` /
  `pi-hub-watchdog.service|.timer`）与 `~/.pi-hub/bluegreen/`（删前先报 ACTIVE 当前色）；只删文件 + 打印 `systemctl --user stop …`，
  不跑 `enable/start/restart`；不传 `--front` 时行为一字不变（只在真发现前门单元时提示一句）。`test/install.mjs` 170 断言全绿。

## v0.24.1 — 2026-12-10

**`pi-hub install --front`：一条命令装 blue/green 前门（升级不再靠手工步骤）**

- `install --front` 渲染并安装 `pi-hub-front.service`（6768 对外）+ `pi-hub@.service`（blue 6770 / green 6771）+ `pi-hub-watchdog.service/.timer`
  + `~/.pi-hub/bluegreen/{blue,green}.env`；端口 `--front-port/--blue-port/--green-port` 可覆盖，与 `scripts/hotupdate/lib.sh` 默认值由测试交叉断言。
- `~/.pi-hub/bluegreen/ACTIVE` 幂等初始化（已存在不覆盖，不会把正在服务的色换掉）；`--front` 路径也走 r9 的 env→settings 迁移。
- `pi-hub status` / `doctor` 报 `front: 6768 → blue(6770)/green(6771)，ACTIVE=…`；`pi-hub update` 在前门模式改为提示 `scripts/hotupdate/switch.sh`，不再直接重启。
- README / `--help install` 写清 front 模式升级流程与**已知限制**：旧色停止时它的 pi 子会话仍会一起死 ⇒ v1 是「客户端无感重连 + replay」，真无缝需会话独立 scope + 新色 attach（后续批）。
- 不传 `--front` 时行为一字不变（老用户不会被装上任何新 unit）。`test/install.mjs` 143 断言全绿。
- 已知缺口：`pi-hub uninstall` 暂不删除 front/两色 unit（留作后续）。

## v0.24.0 — 2026-12-10

**血缘可见、进度条全局化、子代理可见、配置不再只活在 unit env、升级不断流（blue/green）**

- **会话血缘**：`parseHead` 读会话头 `parentSession`（pi 原生 fork/handoff 才写），会话行新增嵌套
  `lineage{parentId,childIds,relation,source,at,depth,goal,kind}`（每条边先看 hub `handoffs.json`，缺了才看会话头）；
  新增 SSE `session_added`（create/fork/handoff，201 才发）。hub kickoff 改用插件冻结语法 `【pi:handoff:kickoff】 # <goal>`。
- **右侧进度条改全会话检查点**：`GET /v1/sessions/:id/marks` 给出整会话刻度；`history?around=<entryId>&limit=` 取某条邻域。
  网页与安卓都改成**按次数均分**（`(k+0.5)/N`），拖到没加载过的检查点会先取回邻域再滚过去。
- **懒加载焦点守恒**：网页 prepend 锚点从 DOM 元素改成 `{entryId,index,offsetPx}`（旧实现拿已被重画掉的元素算位移 ⇒ 视野上移）；
  安卓 ReadAnchor Restore 收紧为「只有已知成因帧才纠」，过程组 key 改按轮稳定。
- **子代理可见（V1）**：`GET /v1/subagents?session=` 返回 `{total,active,states,degraded}`（只读 `status.json` + `.active-runs`，
  不 listdir run 根、不读 `events.jsonl`；轮询 ~1.3 ms）。
- **配置进 settings（不再只靠 systemd env）**：`settings.json` 支持 `extraSessionDirs` / `updateCommand` / `allowSelfUpdate`，
  **扫描时运行时合并**（改 settings 不重启就生效，3 s 扫描缓存过期后）；`pi-hub install` 把 unit env 迁移进 settings（已存在不覆盖）；
  `status` 标注每项配置来源。这一类是 2026-12-10 事故的连带面：手工实例丢掉 `PI_HUB_EXTRA_SESSION_DIRS` 后 Y700 工作区变成 0 条会话。
- **升级不断流（blue/green 前门）**：新增 `src/hub-front.mjs`（连接级读 `ACTIVE` 并终生绑定后端）+ `scripts/hotupdate/{switch,watchdog,lib}.sh`
  + `systemd/{pi-hub-front,pi-hub@,pi-hub-watchdog.timer}.service.in`；`switch.sh` 起空闲色 → 断言 `/v1/health` 版本 → 翻转 → 排空 → 停旧。
  隔离实测：翻转期间在途 SSE 不断（旧色连接数保持）、新连接落新色、连接归零后停旧色 ≈0.41 s。
  **已知限制**：hub 现在 spawn pi 子进程，旧色停止时其子会话会一起被杀 ⇒ v1 是「客户端无感重连 + replay」，不是「会话不断」；
  要真无缝还需会话跑独立 scope + 新色 attach 接管（报告已点名 `serve.mjs`/`pi-session.mjs`/`registry.open`/`attached-session` 四处）。
- **`Restart=always`**：hub 的 SIGTERM 收尾是 `exit(0)`，`Restart=on-failure` 不会拉起——2026-12-10 11:22:40 被子进程误杀后脱管 28 s 就是这条。

## v0.23.3 — 2026-12-10

**修 `pi-hub update` 检测不到新版（热缓存的否定结论）+ 网页 R4 四项反馈**

- **`pi-hub update` 说「已是最新」但其实有新版**（用户报）：`update` / `update --check` 以前也吃 1 h 的
  `update-cache.json`，于是把「发布后才刷新过的旧结论」当成现在的结论，连升级命令都不跑。现改为**显式命令一律现查一次 registry**，
  缓存只服务后台提示条与 `serve` 启动公告；缓存里的 `local` 与本机版本失配（升级后残留）⇒ 整份作废；网络失败时回退到旧缓存并打印
  「用的是 x 分钟前的缓存」。多前缀主机上会点名「PATH 的 npm 前缀 ≠ 本次安装前缀」并优先用前缀内的 npm；PATH 生效的是 npm link/开发检出时，
  直接给 `npm rm -g pi-hub-server && npm i -g pi-hub-server@latest`（`npm i -g` 不会替换软链）。
- **每轮用量行**收敛为一行：`耗时 · 缓存命中 · 本轮上下文 216.2k/1M · 速率 · 费用`；`toolUse` 这类流式阶段标记不再上屏，
  模型名只在变化时出现，上下文按窗口档位（`1M`/`200k`）而不是百分比。
- **检查更新弹层被侧栏挡住**：`#update-banner` 原来在 `section#app.screen` 里，而 `.screen{position:fixed}` 自成层叠上下文，
  弹层写的 `z-index:45` 只在 `#app` 内部生效、整棵 `#app` 被抽屉（`z-index:40`）盖住。现把横幅移到 `<body>` 直接子节点。
- **「收起全部过程」**：顶栏 ⋯ 新增一项（按状态在「收起全部过程/展开全部过程」间取反），按会话持久化；全收起后新流式块也不会重开。
- **生成中视野抖动**：贴底 ≠ 跟随尾部增长。同一个气泡/工具卡变长不再动 `scrollTop`，只有「用户主动 / 新增块 / 轮次结束」三种情况重定位一次。
- 右侧进度条刻度开始区分 **用户发言** 与 **AI 正式回答** 两类（本版仍按会话长度定位；全局检查点 + 按次数均分随后续版本）。
- **新增两个只读接口**（供两端右侧进度条改「全局检查点」用，本版已可用、客户端接在下个版本）：
  `GET /v1/sessions/:id/marks` 返回**整会话**的检查点 `[{entryId, kind:"user"|"ai", preview, turnIndex}]`（一轮一条 user + 该轮最后一条有正文的 ai）；
  `GET /v1/sessions/:id/history?around=<entryId>&limit=N` 取某条附近的一页（只增 `anchorIndex/hasOlder/hasNewer`），
  用于「拖到没加载过的检查点 → 先取回邻域再滚过去」。

## v0.23.2 — 2026-12-10

**发布补号（事后更正）**：发布 v0.23.1 时 registry 在处理窗口内对重试回了 409「previously staged version」，
一度判断同号不可重发，故补了 0.23.2。事后 0.23.1 实际已可见（异步处理约 4 分钟），**两个版本内容完全相同**（`989210b`）；
0.23.2 是当前 `latest`，装 0.23.1 也等价。

- 内容同 v0.23.1：`stop --port` 不再被 cgroup 兜底误拒（身份可核实即放行；不可核实才拒杀）+ 子进程补 `PI_HUB_URL`。

## v0.23.1 — 2026-12-10

**修 `stop --port` 误拒（cgroup 兜底判据太宽）+ 补 `PI_HUB_URL` 注入**

- **`stop --port` 被 systemd 兜底误拒**（真 bug，2026-12-10 报）：`systemdCgroupOwned()` 只看
  「cgroup 落在 `pi-hub*.service` 里 + cmdline 含 serve」就判 systemd 归属，但 **hub 拉起的 pi 会话本身
  就在该 cgroup**（实测 `/proc/self/cgroup` = `.../pi-hub.service`），而 `start --port` detach 出来的临时实例
  双 fork 后父进程同样被 user manager 收养（PPID=2170 = `systemd --user`）⇒ cgroup/ppid 都区分不了
  「systemd 管的」与「本 hub 自己的实例」。后果：会话内任何 `stop --port` 都被拒、`cli-stop-guard` 的临时实例
  全被判成 systemd 管的（并泄漏 serve 进程）。
  新判据：cgroup 命中后还要看 **pidfile 身份是否可核实**（`pidStart` 命中 `stat`，或 `startedAt` 与进程启动
  时间差 ≤120 s）——systemd 路径从不写 pidfile，能核实的一定是本 hub 自己 detach 的实例 ⇒ 放行；
  不可核实（0.22.0 的旧 `hub.json`、拿不到 /proc）⇒ 保留拒杀（保守）。
  `hub-gaps gate --all` 从长期 2 条 FAIL（cli-serve / cli-stop-guard）回到 **fails=0 skips=0**。
- **spawn env 补 `PI_HUB_URL`**（pi-plugins 的 hub provider 只差这一条）：hub listen 成功后算一次
  `http://<真实绑定地址>:<port>`（`0.0.0.0`/`::` 归一成回环），经 `setHubBaseUrl()` 落模块级，
  之后所有 spawn 的会话 env 都带 `PI_HUB_URL`。插件不用再去猜 `listen.json`（那个文件只在 install 时写，
  `serve --port N` 只留 `hub-<port>.json`）。实测：隔离实例 `--port 6795` 拉起的子进程 env =
  `PI_HUB_URL=http://127.0.0.1:6795` + 窄令牌 `PI_HUB_TOKEN` + `PI_HUB=1`。
- 测试：`cli-stop-guard` 补「ppid 也是 manager 但 pidStart 可核实 ⇒ 必须放行」的负控（并保留
  「身份不可核实 ⇒ 拒杀」的 G4），`boot-flag` 补 `PI_HUB_URL` 注入三态（给 URL/不给/给坏串）。

## v0.23.0 — 2026-12-10

**交接服务（`/v1/handoff`）：rpc 下也能「建新会话 + 投 kickoff +（可选）停旧会话」**

### 为什么

hub 固定 `--mode rpc`，会话内没有 TUI，`pi-agent-handoff` 的 `/handoff-new` 在 rpc 下一律 `not-tui` 拒收
（2026-12-10 的 `auto_switch handoff` 就这样静默失败）。以前这条路是「可能成功」，现在收成一次可判定的调用。

### 网页侧边进度条（lane W）

- 消息区右缘常驻一条细轨 + 半透明窗口块：`pointerdown` 起手即 `setPointerCapture`，
  手指/鼠标走 Δy 按 `contentPx / railHeight` **线性**映射到 `scrollTop`（不做段落吸附、无死区，
  p 两端 clamp）；拖拽期间不触发自动贴底与阅读锚点补偿，松手/取消都释放捕获。
- 高度表按条缓存、`rev` 版本号失效；流式正文与工具卡展开只重量那一条。滚动帧只写 `transform/height`
  （不读布局、不重建 DOM），`requestAnimationFrame` 合帧。
- 复核修复（reviewer 只读审查 7 项）：去掉 `drawProgress` 里每帧读 `track.clientHeight` 造成的强制同步布局；
  `ResizeObserver` 里补高度表失效（旋转/改窗口宽度后刻度不陈旧）；`progressInvalidate` 连 `dirty` 一起清；
  拖到最底不再让「回到底部」按钮闪（按 `isPinned` 判）；把「与段集合无关」的弱断言换成
  「两套 segments 布局差值 <1e-9」的真断言。

### 服务端

- 新增 `POST /v1/handoff`：`{from?, cwd?, brief, goal?, kind?, stopOld?}` → 新建会话（cwd 与旧会话同源）
  → 投 kickoff（**复用 `/prompt` 同一条 `session.command("prompt",{message})` 路径**）→（可选）abort 旧会话。
  首次 `201 {ok:true, dedupe:false, id, parentId, briefHash, cwd, kickoff:"posted", stoppedOld, kind, session}`。
- **幂等**：同一 `(from, briefHash)` 10 min 内重放 ⇒ `200 {dedupe:true, id:同一个}`，不会开出第二个会话
  （只放内存，进程重启即失效；不写盘）。
- **错误码固定**（不是「可能成功」）：`400 brief_too_short / brief_too_large / cwd_missing`、
  `404 from_not_found`、`409 old_busy`（`stopOld:false` 且旧会话在跑）、`409 prompt_rejected`
  （`message` 带 pi 原始 reason）、`409 same_session`（保留位）。
- 新增 `GET /v1/handoff`：`{available:true, provider:"hub", mode:"rpc", minBriefChars:40, maxBriefBytes:32768}`
  ——插件据此在 `mode=rpc && PI_HUB=1` 时把 capability 翻转成 `available:true`。
- kickoff 文本形状固定：首行 `[交接] 来自会话 <id|unattached>（cwd: …）`、`goal` 非空时第二行
  `目标：<goal>`、空行后**原样**贴 brief（一个字不改）。逻辑在 `src/handoff.mjs`（纯逻辑，可单测），
  路由只是接线；既有 `/v1/sessions` / `/prompt` / `/abort` 语义一字未改。
- 边界：**不在旧会话里投任何 prompt**；`stopOld` 只 `abort`（旧会话不 live 就 no-op，abort 失败只体现为
  `stoppedOld:false`）；不做跨工作区搬移、不做 brief 归档。
- **交接血缘（`parentId` / `handedOffTo`）**：`POST /v1/handoff` 的 `201/200` 都回 `parentId`
  （= 被交接的旧会话；`stopOld:false` 时同样回）与 `briefHash`（dedupe 用的那个 `sha256(brief)`，
  插件写进审计可用于重放对账）。会话行（`/v1/sessions`、`/v1/sessions/:id`）在**存在血缘时**才加
  `parentId` / `handedOffTo`（没有交接过的行不出现这两个键，行形状对老客户端不变）。
  血缘落 `~/.config/pi-hub/handoffs.json`（0600，原子写；坏文件当空表）⇒ hub 重启后仍串得起来。
  **与 dedupe 无关**：幂等表仍然只在内存（10 min、`(from,briefHash)`），不落盘。
- **会话窄令牌 `PI_HUB_TOKEN`**：hub spawn `pi` 时 mint（`src/session-token.mjs`）并注入子进程 env，
  只放行 `GET|POST /v1/handoff`、`POST /v1/sessions/:id/{prompt,abort,lease}`；其它 `/v1` 面一律
  `403 session_token_forbidden`。令牌不进 `snapshot()`、不进任何 API 输出，子进程退出/会话淘汰即 revoke。
  attach 的会话不 spawn ⇒ 不 mint（插件读不到就退回主令牌）。**这不是安全边界**（同 uid 读得到
  `~/.config/pi-hub/token`），是把误用面收窄。
- **`abort → idle`**：`stopOld:true` 只调 pi 的 `abort`，旧会话落 `idle`，**不会**被标成
  `lastStatus=error`（客户端把红点当交接失败），hub 也不 kill 子进程。
- 验收：`test/handoff.mjs`（87 条：纯逻辑 + 隔离 hub 端到端 + 血缘落盘 0600 + 窄令牌白名单/403/revoke
  + `liveSessionEnv` 注入，全程不 spawn 真 pi），并接入 `plans/hub-gaps/gate.sh` 的 server lane；
  `bash plans/hub-handoff-r1/check.sh` 全 PASS。

## v0.22.3 — 2026-12-09

**开机闸门（人在桌面就不拉会话）+ 网页：空轮可撤回 / 提问侧图标 / 空会话不进抽屉 / 块顺序**

### 开机闸门与部署面

**人已在图形桌面 ⇒ 开机不拉自动化会话（防撞车）**

- `pi-hub boot` 新增 `--desktop-grace <d>`（模板默认 `5m`）：服务在 boot+90s 起，每 5s 探
  `systemctl --user is-active graphical-session.target`；5 min 内变 `active`（人进了桌面）就整批
  `skip reason=desktop_present`、一条会话都不 spawn —— 免得自动化 agent 与人在同一 cwd 撞会话锁/抢 CPU。
  headless/ssh 开机没人进桌面 ⇒ 等到 boot+5m 才放行（宁可晚 3.5 min）。判定与时间轴在 `src/desktop-gate.mjs`。
- `pi-hub-boot.service` 的 `TimeoutStartSec` 120s → 420s：闸门最多等到 boot+300s 再等 60s hub 就绪，
  旧的 120s 会在自己等待期间被 SIGTERM（装了等于没装）。`test/desktop-gate.mjs` 把这条预算做成不变量。
- 顺手修 `test/boot-flag.mjs` 两条静态断言：boot 的 CLI 主体早已挪到 `src/cli/boot.mjs`，旧断言按
  `if (command === "boot")` 切片得到空串（恒 FAIL）。

### 网页（web-msg-r1 + mobile-r15 #3）

**中断的空轮可撤回 + 提问气泡旁的常显图标 + 空会话不进抽屉 + 块顺序由数据决定**

- **分叉一直失败的真因**：服务端回包的会话快照主键是 `id`，网页读的是 `session.id` 里不存在的 `sessionId`
  ⇒ 每次都弹「分叉失败：服务端没返回新会话」。现在读 `session.id`（`sessionId` 只作老版本兼容回退），
  同一条修正也用在 `/command`（`/fork`、`/clone`）的回包上；SSE `forked` 事件也会让网页跟着切到新会话（其他端发起同样跟随）。
- **中断的空轮有按键了**：`turnTails` 以前只认「本轮最后一条**有正文**的 assistant」，被 abort 的空回答 / 只跑了工具的轮
  因此一个按键都没有，撤不回去。现在退回最后一条**定稿** assistant：正文为空时隐藏 `复制`/`朗读`，
  `回滚` 改叫 **`撤回本轮`**（分叉到这条提问之前并把原文回填输入框）。
- **提问气泡旁两个常显图标**：`⧉` 复制这条提问 / `✎` 回到此处编辑（回滚到这条提问 + 回填输入框）。
  以前这两个动作只在右键/长按菜单里，手机上看不出来。
- **空会话不进抽屉**：`GET /v1/sessions` 的行新增 `empty`（文件里没有任何 `type=message` 记录且没命名过），
  新增开关 `?hide_empty=1`：列表与 `total`/`truncated`、`/v1/workspaces?hide_empty=1` 的组头 `sessions`
  同一口径都不含空会话（只增参数，不带时行为一字不变）。网页首屏/翻页/工作区汇总都带这个开关；
  新会话发出第一条消息后抽屉自动重拉一次，那一行就出现。`/name` 命名过的空会话保留（用户确实建过）。
- 门禁：`test/session-empty.mjs` 新增进 webui lane（索引层判定 / 两种口径 / 分页 total / 坏样本自证），
  `test/web-model.mjs` + `test/web-ui.mjs` 补上「空轮撤回 / 提问侧图标 / `session.id` / `hide_empty`」的不变量。

## v0.22.2 — 2026-12-09

**临时实例停服不再误杀 + 重同步丢 pending 不再立刻误收口**

- **`stop --port` 身份核查**：pidfile 现在额外记进程启动时刻（`pidStart`，`/proc/<pid>/stat` 第 22 字段）。
  pid 被无关进程复用时 `stop --port` **拒不发信号**（exit 1、清过期 pidfile、说明原因）；
  无 `pidStart` 时用 `startedAt` 与进程启动时间比对（偏差 >120 s 判复用），拿不到证据则不改变旧行为。
- **systemd 归属兜底**：除 `MainPID` 相同外，`/proc/<pid>/cgroup` 命中 `pi-hub*.service` 且 cmdline 含 `serve`
  也判 systemd 管、拒绕并指路「用不带 `--port` 的 `pi-hub stop`」。`systemctl` 正常路径一字未改。
- **`restart --port` 遇过期 pidfile 不再单次失败**：过期凭据已被清、没有活实例要停，直接起新实例
  （手动 `stop --port` 仍是 exit 1 + 解释，那是结论不是故障）。
- **重同步丢 pending 不立刻收口**：compaction/fork 重写会话文件、尾行不是 message 记录时，
  `#refreshProjection` 不再把「pending 丢失」当收口证据；只有 owner 心跳不活 / 终态 `stopReason` 落地 /
  `ATTACH_PENDING_MAX_MS`（30 min）到期才 settled，新 message 落地恢复正常 running。
- 门禁同步：`hub-gaps` 的 A4/`web-ui` §19 对齐 0.22 命令面（9 条对外命令 + `serve`/`boot` internal 契约，
  `-v` 允许 entry/node 两行但不许碰端口）；`test/cli-stop-guard.mjs` 接入 server lane；
  新增 30 min 兜底与 `restart --port` 过期 pidfile 的回归用例（变异已验证会红）。

## v0.22.1 — 2026-12-09

**临时实例真落地 + 依赖从 125 包降到 5 包 + 真 systemd 冒烟**

- **显式 `--port/--host` = 真临时实例**（cli-r1 里只是提前报错）：`start`/`restart` 在这两个 flag 下**一律 detach**，
  即使装了 systemd 单元也不调 `systemctl`（实测 0 次调用）；`stop --port N` 只停该端口的临时实例，
  没有 pidfile 时明确指路「systemd 管的实例用不带 --port 的 `pi-hub stop`」，不再误停单元。
- **pidfile 按端口分离**：`~/.config/pi-hub/hub-<port>.json`（0600），多个临时实例不再互相覆盖；
  兼容旧 `hub.json`——仅当 `hub.json.port` 与目标端口一致时才采用，不迁移、不删除。
- **依赖减肥**：`pi-mailbox` 0.7.4 把 `@earendil-works/pi-coding-agent` 的 peer 标 optional
  （`pi-session-integrity` 早已如此），pi-hub 依赖抬到 `pi-mailbox ^0.7.4` / `pi-session-integrity ^0.5.3`。
  实测 `npm i` 的包数 **125 → 5**、`node_modules` **171 MB → 1.7 MB**（pi-hub 只 import 两包的 `./contract`/`./core`，
  运行期不需要 pi-coding-agent）。
- **真 systemd 冒烟**：新增 `scripts/systemd-smoke.sh`（`PI_HUB_REAL_SYSTEMD=1` 才跑）——install → daemon-reload →
  start → 健康检查 → `hub.env` 生效 → stop（端口无应答 + inactive）→ uninstall（unit 消失、token/settings 保留），
  全程用临时 unit 名 `pi-hub-smoke-*`（新 `PI_HUB_UNIT_NAME` / 隐藏 `--unit`），`trap` 无条件清理，**不碰你的 `pi-hub` 单元**。
  `test/systemd-smoke.mjs` 默认诚实 SKIP，CI 不会去碰 systemd。

## v0.22.0 — 2026-12-09

**CLI 命令面收敛到 10 条 + `update` / `install` / `uninstall` 家族 + systemd 职责划分**

- **命令面只剩 10 条**（`-h` 就列这 10 条）：`status / start / restart / stop / web / token / update / install / uninstall` +
  `help(-h)` / `version(-v)`。其余旧名/别名一律 `exit 2 + unknown command`（unknown 提示的编辑距离建议也只含对外命令）。
  `serve` / `boot` 转成**内部命令**：能跑、`--help <name>` 不给文案、只在 README「维护者」段出现 ——
  它们分别是 `pi-hub.service` 与 `pi-hub-boot.service` 的 `ExecStart`，不是兼容别名。
- **`start` 默认打配对码**：原来独立配对码命令的默认行为并进 `start`（成功收尾前打出 6 位码、5 min、单次）。
  `token` 成为凭据/设备命令族：无参 = 主令牌、`--pair`、`--devices [--revoke]`、`--web [--revoke]`。
- **新增 `update`**：`--check`（0 已最新 / 1 有可安装新版 / 2 检查失败）、`--json`、`--notes`、`--yes`、`--no-restart`、`--force`。
  **可安装版本的权威源是 npm registry**，GitHub release 只做 notes 与「发布链告警」（GitHub 比 npm 新 ⇒ 显式说发布链断了、先去主机补发）。
  升级后核对 `readlink -f $(command -v pi-hub)` 读到的那份版本，对不上就明「PATH 上生效的是另一份」（本机双前缀坑）。
- **命令行升级提示（不拖慢命令）**：对外命令收尾前最后一行读 `~/.config/pi-hub/update-cache.json` 热缓存、零网络；
  缓存冷了只 detached 后台刷新、本次不等待。`token` 的 stdout 是令牌，提示走 stderr；
  管道/`--json`/`-v`/`PI_HUB_NO_UPDATE_CHECK=1` 不提示。
- **新增 `install` / `uninstall`，并把 systemd 与进程内的职责划清**：判据是「
  **声明式、无状态、崩溃后可安全重放 → systemd；需要读业务状态（会话/配对/更新）、需要人确认或有交互 → CLI 或 hub 进程**」。
  `install` 写 `~/.config/systemd/user/pi-hub.service`（`ExecStart` 用 node 与 entry 的绝对路径，不再 `/usr/bin/env pi-hub`）、
  `~/.config/pi-hub/hub.env`（0600，`EnvironmentFile=-`）与可选的 `pi-hub-boot.{service,timer}`（只在 `boot-sessions.json` 存在时）；
  幂等写（内容相同 `SKIP(unchanged)`）、不删用户 drop-in、`--dry-run` 零落盘；`enable-linger` 只提示不代跑 sudo。
  `uninstall --purge` 才删 `hub.env` 与更新缓存，token/devices/settings/boot-sessions 一律保留。
- **删掉的旧命令与替代入口**：`auth`/`pair-code` → `start` 或 `token --pair`；`auth --token` → `token`；
  `pair --approve/--deny/--force` → `token --pair --approve`；`devices` → `token --devices`；`web-sessions` → `token --web`；
  `doctor` → `status --doctor`；`listen` → `install --host/--port`（长期）/ `start --host/--port`（临时，`--reset` 不再提供）；
  `settings` → `install --max-live N`（读值看 `status`）；`totp setup/verify` → `install --totp [--verify]`；
  `tutorial` → `web --tutorial`；`changelog` → `update --notes`；`sessions` 删除（看网页/App 列表）；
  `web-login` / `server` / `service` / `sessions-index` 删除（旧别名）。完整映射表在 `docs/MIGRATION.md`。

## v0.21.0 — 2026-12-09

**侧栏开关收敛成一个固定位置的 ☰ + 工作区菜单支持删除工作区（对齐安卓 mobile-r14 #4）**

- 侧栏开关从三处入口（顶栏 `☰` / 抽屉头 `‹` / 图标栏 `›`）收敛成**一个** `#btn-drawer`：
  `position: fixed` 在窗口左上角（`top: 8+safe / left: 10`，36×36，`z-index: 42` 压在抽屉 40 上、菜单 45 下），
  展开 300px / 折叠 56px / 窄屏抽屉三种状态位置完全不变；`‹`/`›` 两个 DOM 入口、监听与 CSS 全删。
  顶栏与抽屉头统一让 48px、图标栏让 52px 给这个按钮；窄屏开关抽屉也同步同一个按钮的 `aria-expanded`，
  跨 900px 断点 resize 会按当前形态（宽屏看折叠态 / 窄屏看抽屉是否真开着）重算。
- 工作区 `⋮` 菜单去掉重复的「查看全部会话（N）」（与组尾「显示全部 N 个会话」同一动作），改为
  **删除工作区**（`.danger` 红字 + `window.confirm` 二次确认）：确认文案写明会话数量、不可恢复、
  **不会删除磁盘上的目录/文件**。
- 删除工作区的口径与安卓 mobile-r14 #4 一致：先补拉全量会话（单页 1000、`before` 游标翻到底，最多 20 页）
  按归一化 cwd 统计并逐个 `DELETE /v1/sessions/:id?delete=1`（单条 409/404 不中断，最后一次性报数）。
  只有**全部成功**才清本地入口（折叠态 / 内存展开态 / `pihub.cwd`），部分失败时工作区保留、提示「工作区未移除」；
  当前会话按**真删成功集合**判定（409 持锁时它还在，不把用户踢出会话）；当前会话确实被删则关流并回落到最新一条或空态。
  「未分类」组没有真实 cwd，删除项直接不出。
- 顺手清掉 `.rail` 的重复 CSS 块（同一文件里写了两份）。
- 测试：`test/web-ui.mjs` 更新 ‹/› 相关旧断言，新增「☰ 唯一 + fixed 坐标 + 三类留白」「aria 同步」
  「删除工作区全链路（全量统计 / 确认文案 / 逐个 DELETE 容错 / 本地入口清理 / 未分类隐藏）」共 10 条；
  `bash plans/hub-gaps/gate.sh --all` 与 suite master gate 归零；新增断言做过 6 处变异自证
  （删 `position:fixed` / 删窄屏 aria 守卫 / 删确认文案的「不删磁盘」/ 删入口清理 / 删除集合换回 `ids` /
  给 `.app` 加 `transform` 让 fixed 漂移，各自必红，恢复后绿）。

## v0.20.1 — 2026-12-09

**v0.20.0 复核收尾：建会话防连点下沉、失败回退不切草稿、菜单重定位、宽屏 ☰ 去重**

- `createSessionIn()` 内加唯一在飞守卫（`creatingSession`，`finally` 复位）：组头 ＋ 还在飞时在展开的表单里回车
  不会再发第二次 `POST /v1/sessions`；`＋` 连点仍静默忽略。
- 建会话失败回退改走新的 `showNewSessionForm(cwd)`（只露表单、**不动草稿**）：当前会话还在眼前时，输入框继续是
  这条会话的草稿；正常「开新窗口」路径（`openNewSession`）仍按 F7 切到 `n:<cwd>` 副本。
- 活跃会话清单异步内容落地后重新 `openMenuAt` 量一次落点：长清单/矮窗口不再溢出视口底部。
- 宽屏顶栏 `☰` 恒藏（收/开侧栏由抽屉头 `‹` 与图标栏 `›` 负责）：去掉展开态里两个按钮做同一件事的重复入口；
  `<900px` 的抽屉语义不变。
- 组头 `⋮ → 查看全部会话（N）` 补 `expandedGroups.add(cwd)`：截断组上不再是与尾部行重复的空操作。
- 文案对齐行为：徽标 `title`（点开看清单，底部改上限）、README 的 `◔ 用量` 入口，清理 `⋯ → 用量统计` 漂移；
  `.group-live` 阴影改用 `color-mix(in srgb, var(--ok) 20%, transparent)`，浅色主题跟随。
- 测试加固（`test/web-ui.mjs`）：`#menu` 内按钮数必须正好 5（多一个重复入口即红）、绿点 `hidden = !groupHasActive(group)`、
  `showNewSessionForm(target)` 正向 + 旧 `openNewSession(target)` 负向、宽屏 ☰ 恒藏、清单落地后重定位；
  `bash plans/hub-gaps/gate.sh --lane webui` 归零；守卫三条断言做过变异自证（删在飞抛错 / 删 `finally` 复位 /
删 ＋ 连点静默，各自必红，恢复后绿）。

## v0.20.0 — 2026-12-09

**网页端入口去重与活跃可见性（用户实测反馈 4 条）+ ＋ 直达建会话**

- 右上 `已用/上限` 徽标点开是**活跃会话清单**（新 `#live-menu`，统一 `openMenuAt` 定位器）：每次现取
  `GET /v1/sessions?live=1`，行显示会话名 / 生成中还是运行中 / cwd，点行直接切过去；清单底部才是低频的
  「调整存活上限…」入口（之前点徽标直接跳设置，只能看到数字看不到是谁）。
- 顶栏 `＋`、分组 `＋` 改为**直达建会话**：目标工作区已知就直接 `POST /v1/sessions` 并打开，不再弹抽屉底部
  「再选一次工作区路径」的表单；只有不知道 cwd 或建会话失败时才退回表单（错误就地显示）。表单与 ＋ 共用一份
  `createSessionIn()`（先 `/v1/workspace` 校验再 POST），表单改名「新建会话（指定工作区）」保留为低频路径。
- 折叠工作区可辨活跃：组头新增 `.group-live` 绿点（脉冲），判据 = 该 cwd 在 `/v1/sessions?live=1` 快照里，
  或组内行 live / `lastStatus=running`，或当前会话正在流式（首屏 40 行窗口外的活会话也能标出来）。
- 入口去重（同一动作全屏只留一个入口，低频才进 `⋯`）：`⋯` 菜单删除与直达条重复的 分叉 / 导出 / 分享 / 压缩 /
  用量，只留 重命名 / 检查更新 / 设置 / 删除 / 退出登录；直达条 6 键成为高频会话动作的唯一入口。
- 闸门：`test/web-ui.mjs` 更新 6 条旧断言并新增「入口去重 + 活跃标识」12 条（含防回归：`⋯` 里不得再出现那 5 个 id）；
  `bash plans/hub-gaps/gate.sh --lane web|webui` 归零。

## v0.19.0 — 2026-12-08

**存活会话上限变成用户设置（settings.json > env > 3，运行时不重启生效）+ 网页直达操作与未读标记**

- `PI_HUB_MAX_LIVE` 以前只能写死在 systemd/env 里（本机被 unit 钉成 5）：新增
  `~/.config/pi-hub/settings.json`（0600，tmp+rename 原子写）+ `src/settings.mjs#resolveMaxLive()`，
  优先级 **settings.json > `PI_HUB_MAX_LIVE` > 3**，`registry.open` 每次现读 ⇒ 改完立即生效，不用重启 hub。
  新 CLI `pi-hub settings [--max-live N|--reset]`、`GET/POST /v1/settings`（cookie+CSRF 可写，不含重启/删除面）、
  `/v1/health.liveLimit`、网页「设置 → 服务端同时存活会话上限」与顶栏 `已用/上限` 徽标共用同一份数据；
  坏 JSON 不被静默覆盖（写路径回 400，读路径回落 env/默认并带 `error`）。
- 网页加「会话操作直达条」（顶栏下方常驻 6 个键：分叉 / 回滚 / 压缩 / 导出 / 分享 / 用量）与
  「每轮回答末尾操作行」（复制 / 朗读 / 分叉 / 回滚 / 用量，落点用与安卓同口径的纯函数 `turnTails`）；
  「回滚」= 从该轮提问分叉新分支并把原文回填输入框（原会话不动），生成中拒绝以避免抢同一会话。
  右键/长按菜单保留并补上「回滚」入口。
- 网页抽屉补三态标记（对齐安卓）：`生成中` 绿点脉冲（`status` running/thinking/compacting）、
  载入后又有更新的会话名加粗 + 蓝点（本机已读时间戳 `localStorage["pihub.readAt"]`，跨设备不一致可接受）、
  当前会话永远不算未读；`.app` 由固定三行 grid 改纵向 flex，操作条/分页条这类新在流节点不会再挤扁消息区。
- 新增 `test/settings.mjs`（20 条：取值/优先级/坏文件/权限/registry 真按 settings 判定 + 改完即时生效）与
  `test/web-model.mjs` 的 `turnTails`/`sessionIndicator` 纯函数用例；`test/web-routes.mjs` 增 8 条
  `/v1/settings` 路由断言；`test/web-ui.mjs` 增 22 条静态不变量；`test/registry-evict.mjs` 加 `_isolate`
  垫片（避免本机真实 settings.json 污染判定）。`bash plans/hub-gaps/gate.sh --all` 与 master gate 归零。

## v0.18.0 — 2026-12-08

**`POST /v1/sessions` 增可选 `boot`：只给子进程一个「这次是开机拉起」的标记（消费逻辑不在 hub）**

- `boot:true`（只认布尔真值，`"1"`/`1` 当 false）⇒ spawn env 多一项 `PI_HUB_BOOT=1`（新纯函数 `liveSessionEnv()`），
  给会话内插件一个判据（区分「开机拉起」与「手机/桌面手开」）；**不落会话文件、不进 `admin.json` 恢复路径、不进 `snapshot()`**（会话行形状不变）。
- 201 响应回显 `boot`（真生效值）：老 hub 会静默丢字段 ⇒ 回显缺失，`pi-hub boot` 只打 `BOOT warn boot_env=unsupported` 不改 skip；
  桌面 TUI 持有会话时 hub 走 attached（不 spawn）⇒ 回显 `false` + `BOOT warn boot_env=attached`（该格天然不可达，文档已写）。
- 配置里仍带 `prompt` 时 `pi-hub boot` 多打一条 `BOOT warn prompt_and_boot_flag`（会与会话内首轮简报双投，插件无法检测）；
  用户口径 = prompt 维持全空、临时写了只 warn 不拒绕。
- 新增 `test/boot-flag.mjs`（10 条：registry 透传 / env 真值口径 / 三条接线防漏），接进 `hub-gaps` registry lane；
  `test/boot.mjs` 的 43 条断言零改动（`src/boot.mjs` 一行未改）。

## v0.17.7 — 2026-12-08

**上游慢时不再把「还在等模型」判成本轮结束（attach 收口看尾部语义，不看静默时长）**

- 收口判据从「会话文件静默 1.2 s 就算结束」改成「文件尾部最后一条 message 的语义」（新导出 `turnPending`）：
  `user` / `toolResult` / `assistant(stopReason=toolUse 或含 toolCall)` ⇒ 这一轮还在跑（`status: thinking|running`），
  **绝不**早发 `settled`；只有终态 `assistant`（无 toolCall、stopReason 正常）才 `settled`，且立即收口、不再等静默窗口。
- 修的是用户报的「模型网关上游答复慢时手机端不显示正在思考、会话被判成停止」：旧实现 1.2 s 静默就 emit `settled`，
  安卓按契约清掉 `streaming/statusText`，顶栏「思考中…」消失、会话行变「完成」，看起来像 AI 工作中断。
- `isStreaming` / `get_state` 同义改为「这一轮还没收口」：打开会话时按同一语义定初值（半路进入就显示 thinking/running）；
  只有 owner 活着但 30 min 没有任何收口记录（进程卡死）才兜底收口，正常收口不经过它。
- `test/owner-attach.mjs` 增 5 条回归（慢上游不 settled / toolResult 尾巴 / 终态立即 settled / 半路进会话 / 纯函数矩阵；
  42 passed）；负样本（把 `turnPending` 桩成恒 false）实测 7 FAIL，证明断言不是恒绿；README attach 边界段同步改写。

## v0.17.6 — 2026-12-08

**attach 模式收手机图片/文件：只传地址，不传二进制**

- `attached-session` 的 `#forward()` 不再对 `payload.images` 抛 409：逐张 base64 解码落到 `UPLOAD_DIR`（与 `POST /v1/upload` 同目录 0700 / 文件 0600 / 同命名规则），正文追加 `[附件] <绝对路径>`，仍走原有纯文本 `sendMailboxMessage` 投给 owner，由 owner 用 read 工具取。
- 单附件字节闸 `MAX_ATTACHMENT_BYTES` = 32 MB（与 `MAX_UPLOAD` 同口径）：超限那张计 `skipped` 降级、不写盘，避免绕过 `/v1/upload` 的 body 限制写满盘。
- 返回体新增 `attachments` / `skipped`；无文本只有图时正文即引用行，正文文本原样保留（文档附件的 `[附件] <path>` 不会丢）。
- `test/owner-attach.mjs` 增 4 条正向用例 + 1 条超限降级用例（37 passed）；`README.md` 边界口径同步为「图片/文件只传地址」。

## v0.17.5 — 2026-12-08

**Changelog 门槛收口（v0.17.4 段仍是 2 条）**

- `test/changelog.mjs` 只检查**最新**版本段：v0.17.4 段本身只有 2 条，所以 `hub-gaps --all` 仍红；
  本版段按门槛写满 3 条（这条就是第 1 条）。
- 代码零改动：v0.17.4 的 tag/资产保持不动；本版只为让本地 `hub-gaps --all` 与 master gate 的 `B1 server gate` 归零。
- 复核命令：`node test/changelog.mjs`、`bash plans/hub-gaps/gate.sh --all` 均应为 0；CI tag run 仍只做语法+单测+pack。

## v0.17.4 — 2026-12-08

**Changelog gate：v0.17.3 段补第 3 条（本版段要求日期 + ≥3 条）**

- `test/changelog.mjs` 的硬门槛是「最新版本段必须有日期且 ≥3 条条目」；v0.17.3 只写了 2 条
  ⇒ `hub-gaps --all` / master gate 的 `B1 server gate` 判红（release CI 本身是绿的，因为 CI 不跑 changelog 测试）。
- 本版只补文档段，不改代码；`v0.17.3` 的 tag 与资产保持不动，本版为门禁可过的收口版本。

## v0.17.3 — 2026-12-08

**Windows CI：owner 判活依赖 /proc，跨进程用例改诚实 SKIP**

- `test/lock-fallback.mjs` 的跨进程判活（活主人 ⇒ 409 / SIGKILL / 心跳过期）依赖
  `pi-session-integrity` 的 `/proc` 取证（pid + starttime + boot_id）；Windows 上读不到 ⇒ 插件一律判死
  ⇒ hub fail-open 接管。用例在非 Linux 打印 SKIP 并退出 0（不假装通过），Linux 覆盖不变。
- 这是插件的既有平台边界，不是本仓回归；hub 在 Windows 上仍能起、能写，只是没有跨进程互斥。

## v0.17.2 — 2026-12-08

**Windows CI：lock-fallback 的子进程动态 import 改 file:// URL**

- `test/lock-fallback.mjs` 里 holder 脚本用 `await import("D:\\…\\core.mjs")`，Windows 上 Node 只接受
  `file://` URL ⇒ `ERR_UNSUPPORTED_ESM_URL_SCHEME`（v0.17.1 的 windows-latest 失败点）。
  改用 `pathToFileURL(...).href` 注入；ubuntu/windows 同一份脚本。v0.17.1 的 tag 不重打。

## v0.17.1 — 2026-12-08

**CI 装上两个协议真源依赖（v0.17.0 的 tag run 未出产物）**

- v0.17.0 起 hub 有两个运行时依赖（`pi-session-integrity/core` + `pi-mailbox/contract`），但仓库以前零依赖、
  CI 测试 job 没有 `npm install`，tag run 在 `node test/lock-fallback.mjs` 处 `ERR_MODULE_NOT_FOUND: pi-mailbox`。
- `.github/workflows/ci.yml` 在 syntax/tests 前加 `npm install --no-audit --no-fund`（ubuntu + windows 同一 bash 口径）；
  依赖版本仍由 `package.json` 声明。`v0.17.0` tag 不重打，本版为可安装产物。

## v0.17.0 — 2026-12-08

**投递走 mailbox 契约（不再自抄一份）：`~` 展开与 `expiresAt`（审计 2026-12-08 §3.2 P1-6）**

- `src/session-owner.mjs`：删掉本地 `mailboxRoot()` 与手写「tmp+rename 写 inbox」的实现，改为
  `import { writeMessage } from "pi-mailbox/contract"`；`package.json` 加 `"pi-mailbox": "^0.6.2"`。
- 两处已修的漂移：① `PI_MAILBOX_DIR=~/mbox` 之前 hub 写 `./~/mbox/...`、pi-mailbox 读 `$HOME/mbox/...`
  ⇒ **静默丢信**；现在用契约的 `mailboxRoot()`（会展开 `~`）。② 投递件之前没有 `expiresAt`，绕过了
  pi-mailbox「pid 复用后不把旧指令当新消息」的拦截；现在固定写 `expiresAt = now + 10min`
  （`MAILBOX_TTL_MS`，10 分钟的理由：hub 投的是「现在该干什么」，超时未读就该由人重发，而不是隔夜执行）。
- `test/owner-attach.mjs`：payload 断言加 `expiresAt`，新增「`mailboxRoot()` 展开 `~`」用例（33 passed）。
- 上线依赖：`pi-mailbox@0.6.2`（2026-12-08 已发 npm）。

**主人指针协议不再抄副本：hub 消费 `pi-session-integrity/core`（审计 §2.1）**

- `src/session-owner.mjs`：删掉 `sha256(realpath)[:32]` key、`/proc` starttime 判活、`OWNER_TTL_MS=45_000`
  这三份副本，改为 `require("pi-session-integrity/core")`；`sessionKey` / `canonicalSessionPath` 现在**就是**
  插件导出的那两个函数（不是「算得一样」的副本）。hub 只留自己的三件事：「为什么死」的 reason 翻译
  （attach 日志与 `peek` 告警要可读）、按会话 id 定位 jsonl、往主人 pid 的信箱投递。
- 两条退化路径都 fail-open 到 spawn（= 接管），绝不静默进只读 attach：`CORE_API_VERSION !== 3` ⇒ 不按旧字段
  猜协议；core 解析不到 ⇒ CLI `pi-session-integrity owner <session> --json` 兜底；CLI 也不在 PATH ⇒ 判无指针。
  新增导出 `CORE_STATUS`（`ok` / `api-mismatch(N)` / 解析错误码），一眼分清「协议没变」和「根本没装上」。
- `package.json`：新增 `"dependencies": {"pi-session-integrity": "^0.5.0"}`（0.5.0 起才有 owners 指针 +
  `CORE_API_VERSION=3` + `owner` CLI）。**不用 `file:`** —— hub 是独立发布包，绝对路径会跟着进消费者机器。
- `test/owner-attach.mjs`：夹具改用插件的 `tryClaimOwner` 生成指针（手写「与插件逐字段一致」的 JSON 正是
  隐式依赖的来源），新增 2 条依赖判据（core 可解析且 v3；`sessionKey`/`canonicalSessionPath` 与插件
  reference-equal），坏样本自证保留（把 hub 的 `node_modules` 链进副本，副本才走真依赖而不是 CLI 兜底）。实测 32 passed。
- 上线依赖：`pi-session-integrity@0.5.0` 已于 2026-12-08 发到 npm（registry latest = 0.5.0），不再是 ETARGET。

**会话锁退役：写保护唯一真源 = owner 指针（mobile-r14 #3）**

- **删**：`src/session-lock.mjs`、`src/lock-protocol.mjs`（内置 mkdir 锁 + 落盘协议常量表），
  `pi-session.mjs` 的 `claim/peek/release`、`lockDir/lockSessionFile`、`#precheckLock/#claimLock/#releaseLock/#ensureLock`，
  以及 `PI_HUB_NO_SESSION_LOCK` 逃生阀。hub 现在**不持锁、不抢锁、不释放**，也就没有「回合结束让锁」。
- **写保护只剩一条**：`src/session-owner.mjs` 读 `pi-session-integrity/core` 的 owner 指针。
  spawn 前与每次写命令前做同一次判定（活主人且不是本进程/本会话的子进程 ⇒ `409 session_locked`），
  只读命令（`get_state`/`get_messages`/`get_entries`/`export_html`…）不查；`DELETE ?delete=1` 删文件前也查一次。
  `409 session_locked` 错误码与语义保留（对客户端是稳定契约），文案改成「正被另一个 pi 进程写」。
- **`/v1/health`**：删掉 `sessionLockInfo` 对象；`sessionLock` 保键、值固定 `"owner"`（字符串形状对老客户端不变）。
  `createHubServer().sessionLock` 同值；`pi-hub status` / `serve` banner 打 `write guard: owner pointer`；
  `doctor` 打 `write guard: owner pointer` + `session-integrity core: <CORE_STATUS>`（解析不到 WARN，退出码仍 0）。
- **测试**：`test/lock-per-turn.mjs`（13 条）/ `test/lock-fallback.mjs` / `test/lock-and-resume.mjs` 改成 owner 指针语义
  （夹具一律用插件的 `tryClaimOwner`），`test/lock-per-turn.mjs` 保留「坏样本自证」（把冲突判定改成恒 null ⇒ 必红）；
  `smoke.mjs` 的「删除前 409」夹具改成活 peer 指针；`agent-dir.mjs` 改断言 owner 指针目录跟随 `AGENT_DIR`。
- **诚实边界（写进 README/docs）**：无插件/无指针 ⇒ fail-open 到 spawn（可能双写）；两个 hub 抢新会话时，
  竞态兜底改为插件的 follower 语义，不再有 hub 侧 mkdir 锁兜底。

**网页搜索提示与行为对齐（mobile-r14 #8）**

- `web/index.html`：rail 搜索按钮 `aria-label`/`title` 与搜索框 `placeholder` 统一为「搜索工作区/会话…」
  （实际行为是 `/v1/sessions?q` 同时匹配会话标题与 cwd）。`test/web-ui.mjs` 断言新文案存在、旧文案清零。

## v0.16.2 — 2026-12-08

**自更新命令可被主机覆盖（git 检出部署也能从手机更新）+ 冒烟夹具不受宿主 env 影响**

- `PI_HUB_UPDATE_CMD`：非空时自更新改跑 `/bin/sh -c "<cmd>"`（默认仍是 `npm i -g pi-hub-server@latest`）。
  从 git 检出跑 `bin/pi-hub.mjs` 的部署（`npm -g` 装了也不会被 unit 用到）因此可以从手机「更新服务端」：
  `Environment="PI_HUB_UPDATE_CMD=git -C /path/to/pi-hub pull --ff-only"`。实测 `POST /v1/admin/update` → `update.log` = `已经是最新的。`、`update.json.state=ok`。
- `GET /v1/admin/status` 增 `updateMethod`（真会执行的命令，如 `git -C … pull --ff-only`）与 `updateHint`
  （关着自更新时按部署方式给的主机侧命令）；403 `self_update_disabled` 的 `hint` 同样跟着更新方式走，不再一律给 npm 命令。
  `update.json.command` 记录同一份 label（`/bin/sh` 覆盖时不再谎称跑了 npm）。
- 修 `test/smoke.mjs` 的 host-extensions 夹具：子进程显式 `PI_HUB_ACCESS_LOG=0`。宿主 env（例如从 hub 子进程里跑 gate）
  带着 `PI_HUB_ACCESS_LOG=1` 时，访问日志混进夹具 stdout，`JSON.parse` 失败 → 把 `/v1/plugins` 判成空表（假红）。
- `test/admin.mjs` 新增 11 条断言（默认 npm / 自定义 sh -c / 空白值不算覆盖 / hint 跟随方式 / `status.updateMethod` / `update.json.command`）。

## v0.16.1 — 2026-12-08

**`pi-hub boot` 输出契约修正（只动 boot，无行为变更）**

- `--json` 把原来歧义的 `liveCount` 拆成 `liveBefore` / `willOpen` / `liveAfter`（0 现有 + 3 待开不再读成「3 个 live」）。
- `--dry-run` 的 `opened[]` 不再把 `prompt` 覆盖成 `"dry-run"`：保留配置原文 + `wouldPrompt` 布尔；
  journal 行改为 `BOOT dry-run cwd=<real> would_prompt=<yes|no>`；真跑同样保留原文 + `promptSent` 布尔。
  （dry-run 的意义是「先看清单」，看不到会发什么就失去价值。）
- `test/boot.mjs` 40 条断言（新增 dry-run 不真发、prompt 原文 / promptSent 两组）。

## v0.16.0 — 2026-12-08

**开机拉起会话（pi-hub boot）/ 网页静态层提速（web-mobile-perf R2）**

### 开机拉起会话

- 新增隐藏命令 `pi-hub boot`：读 `~/.config/pi-hub/boot-sessions.json`（`{version:1,sessions:[{cwd,name?,model?,prompt?,enabled?,maxAgeHours?}]}`），
  按 `realpath(cwd)` 对 live 集合幂等拉起；`prompt` 缺省只开 idle，`maxAgeHours`（默认 24）按该目录最近一次会话活动判定，过期 `skip reason=expired`。
- 失败口径：配置坏/字段非法 → exit 2；单条失败（`missing_dir`/`too_many_live`/`lock_conflict`/`prompt_rejected`/`hub_unreachable`/`hub_too_old`…）
  只记 `BOOT skip` 一行、不影响其它条目、整体 exit 0。`--dry-run --json --config --wait-ready` 齐全。
- `GET /v1/sessions?live=1` 只回 `registry.list()` 快照（合并列表 200 行窗口会把 live 但 idle 久的会话挤出去，不能拿来判 live）。
- 典型部署：`pi-hub-boot.timer`（`OnBootSec=90s`）+ oneshot service（`After=pi-hub.service`）。

**手机网页加载提速（静态层放大器的收窄，web-mobile-perf R2）**

- **静态预压缩**：`src/static.mjs` 按 `accept-encoding` 协商 **br 优先 / gzip 兜底**，带 `content-encoding` 与
  `vary: accept-encoding`（200 与 304 都有）；只压文本类（html/js/mjs/css/json/webmanifest/svg/md/txt）且 `size >= 256`，
  按 `(realpath, mtimeMs, size)` 缓存压缩产物。首屏静态 215,042 → **59,966 bytes（br，省 72.1 %）** / 73,088（gzip，省 66.0 %）。
- **内容哈希 ETag + immutable**：ETag 改为 sha256 前 16 位（br/gzip 变体加 `-br`/`-gz` 后缀），不再用 size+mtime；
  文本类带 `?v=<内容哈希前 10 位>` 时下发 `public, max-age=31536000, immutable`，`v` 不匹配或裸 URL 回落 `no-cache`，
  HTML 与 `sw.js` 恒 `no-cache`（图片等非文本维持 `max-age=300`）。
- **宿主端版本注入**：`web/index.html` 只放 `<!--__PRELOADS__-->` 占位，宿主端下发时把 `href/src` 的 `/x.css|/x.js` 补 `?v=`、
  展开成 `markdown.js`/`compose.js`/`model.js` 三条 `modulepreload`；`/app.js` 的静态 `import` 与动态 `import()` 也打 `?v=`
  （依赖换版本 → app.js 的 ETag 也跟着换，不会串版本缓存）。
- **首屏会话 40 行**：`web/model.js` 导出 `FIRST_PAGE_LIMIT = 40`，首屏 `/v1/sessions` 由 `limit=200`（90 KB 响应）降到 40 行；
  「加载更早」翻页仍默认 200 行，服务端语义不变。
- **SW 缓存名递增**：`pihub-shell-v4` → `pihub-shell-v5`（仍 network-first、install 不预热，策略未改）。
- 门禁：`test/web-routes.mjs` 增 br/gzip 解码比对、`vary`、HEAD 长度、内容哈希 ETag、`?v=` immutable、HTML/modulepreload 注入断言；
  `test/web-model.mjs` / `test/web-ui.mjs` 钉 `FIRST_PAGE_LIMIT` 与「首屏无裸 limit=200」。

## v0.15.0 — 2026-12-08

**原生命令可用 / 会话锁内置化 / 网页与手机对齐**

- **原生斜杠命令**：`GET /v1/commands` 改为合并表——pi builtin（`source:"builtin"`，含 `usage`/`supported`/`hint`）+ 既有扩展命令 / 模板 / skill；
  新增 `POST /v1/sessions/:id/command {text}` 执行 `/model`、`/thinking`、`/name`、`/compact`、`/fork`、`/clone`、`/export`、`/copy`、
  `/session`、`/clear`、`/abort`、`/help`（表在 `src/native-commands.mjs`）。只能在本机终端跑的（`/settings`、`/login`、`/quit`、`/tree`…）
  返回 **400 `unsupported_native_command` + 中文 hint**，不再被当普通消息静默发给模型；`POST /prompt` 语义不变。
- **`/compact` 前置条件失败改 409**：pi 回 `Nothing to compact` 时 `/compact` 与 `/command` 两条路径都返回
  **409 `compact_unavailable`**（原来 500），附 hint 说明先有内容再压缩。
- **会话锁内置化（去插件）**：删除 `pi-session-lock` 插件发现/加载/版本校验与 `PI_HUB_SESSION_LOCK_CORE` 逃生阀、
  `src/session-lock-fallback.mjs`（实现并入 `src/session-lock.mjs`）、`docs/PLUGIN-DEPS.md`、5 个插件互通测试与 CI 步骤；
  `/v1/health` 的 `sessionLock` 固定 `"builtin"`，`sessionLockInfo` 保留键形状（插件字段 `null`）。锁协议常量与
  主人指针判活行为不变。
- **网页对齐安卓**：抽屉按工作区分档截断（≤3 全显，3–7 档，当前工作区 +1）+「显示全部 N 个会话」；工作区组按会话总数降序
  （tie：live → 最近使用 → 路径）；会话行 `⋮` 菜单支持**非当前会话**的分享 / 删除 / 压缩；删除常驻用量条，改为每轮 assistant 末尾
  一条用量行，顶栏 `⋯` 增加「用量统计」弹层；侧栏收起/展开入口统一到顶部 rail。
- **运维**：`PI_HUB_ACCESS_LOG=1` 打开逐请求访问日志（一行一请求 + 状态码 + 耗时），用于量化首屏请求瀑布。
- 门禁：`hub-gaps/gate.sh` 删掉 `plugindeps` lane 与 optionalDependencies 死断言，selftest 靶子改为锁来源 / dependencies；
  新增 `A5 锁来源固定 builtin`。`test/lock-fallback.mjs` 补身份复用断言，`test/smoke.mjs` 补 2 条 health 断言。

## v0.14.0 — 2026-12-07

**attach 模式：桌面在写时，手机只读跟随（一个写者）**
- **spawn 之前先读主人指针**（`pi-session-integrity` 的 `session-integrity/owners/<key>.owner.json`，新增 `src/session-owner.mjs`）：
  有活主人且不是 hub 自己的子进程 ⇒ **不起 `pi` 子进程**，改用 `src/attached-session.mjs` 只读跟随；
  无指针/死指针/指针就是本进程 ⇒ 照旧 spawn（子进程自己抢指针成为 owner = 接管）。判活口径与插件逐条一致
  （`/proc` 存在 + starttime 一致 + 心跳 `updatedAt` ≤ 45 s），坏 JSON/缺心跳一律当没主人（fail-open 到 spawn）。
  运维回退开关 `PI_HUB_ATTACH=off`。
- **attach 读**：`get_state`/`get_messages`/`get_session_stats`/`get_entries`/`get_available_thinking_levels` 从会话 `.jsonl` 投影
  （`get_entries` 诚实返回空集）；SSE 每 500 ms 增量 tail（按 `(ino,size)`、只吃完整行），落盘的 assistant 消息发
  `assistant_start`+`assistant_message`+`turn_end`、工具调用发 `tool_start`/`tool_end`，文件增长发 `status running`、静默 1.2 s 发
  `settled`。**没有 token 流、不发 `user_message`**（避免和客户端乐观气泡重复/双气泡）。
- **attach 写**：`prompt`/`steer`/`follow-up` 投进主人信箱（`inbox/<ownerPid>/*.json`，原子 tmp+rename、0600，
  `deliverAs` = `steer`/`followUp`），`POST /prompt` 回 **`202 {mode:"attached",owner,forwarded:true,disposition:"attached"}`**，
  `follow-up`/`steer` 回 `{ok:true,mode:"attached",forwarded:true}`；其余写接口（`/model`、`/abort`、`/compact`、`/fork`、`/export`…）
  一律 `409 attached_read_only`。带 `images` 的 prompt 也 409（信箱只带文本，不静默丢图）。
- **锁协议收敛**：`src/session-lock.mjs` 的 `peek`/`claim` 先查主人指针（活主人 ⇒ `peek` `{state:"live",source:"integrity"}` /
  `claim` `{ok:false,state:"conflict"}`），旧 `session-locks/` 命名空间与 fallback 实现照原样保留（兼容读 + 没装插件也能跑）。
  于是「桌面 TUI 正开着这份会话」终于能被 hub 看见，不再只能靠装了 `pi-session-lock` 的进程写的那把锁。
- **owner 掉线自动退出**：attach 会话每轮复查指针，主人消失/心跳过期就先发 `settled` 再 `stop("owner_gone")`，
  下一次写请求自然改走 spawn。重启 hub 仍是**人工步骤**（不自动重启）。
- 新增 `test/owner-attach.mjs`（29 条断言：判活矩阵 / attach-vs-spawn / 只读投影 / 信箱字段与 0600 / 409 只读 /
  tail 事件 / **坏样本自证**「判活改成恒 false ⇒ attach 断言必须红」），接入 `plans/owner-attach/gate.sh`；
  `test/lock-per-turn.mjs`、`test/smoke.mjs` 不回归。
- README 新增「attach 模式」章节（202 契约、四条边界：无 token 流 / 不发 user_message / 写接口 409 / 重启是人工步骤）。

## 未发布

> 版本策略：这批改动**不动** `package.json` 的 `version`（当前 0.14.0）。发版时由发版流程先把 `version`
> 提到 0.14.1、再把这批条目从「未发布」挪到 `## v0.14.1 — <日期>` 段并打同名 tag。
> 提前写一个 `## v0.14.1` 段会让 `src/changelog.mjs` 把它当成「比本版新的已发布版本」
> （`/v1/update` 的 `server.newer`），客户端会看到并不存在的升级。

**attach 模式也能收图片/文件：落盘成路径再投信箱（只传地址，不传二进制）**
- `src/attached-session.mjs` 的 `#forward` 不再对 `payload.images` 抛 `409 attached_read_only`：每张 `{data,mimeType}`
  base64 解码后写到 `PI_HUB_UPLOAD_DIR`（与 `POST /v1/upload` 同一约定：目录 0700、文件 0600、
  `<ts36>-<rand6>-attachment<ext>`，扩展名按 mimeType 推、认不出 `.bin`），结果是绝对路径。
  正文变成「用户文本 + 空行 + 每张一行 `[附件] <绝对路径>`」（网页端 `/v1/upload` 加附件用的是同一个 `[附件] ` 前缀，
  客户端 UI 不用为 attach 再分支），仍是一条 `sendMailboxMessage`（`deliverAs`/节流/日志不变）。
- **降级**：缺 `data`/`mimeType`、空数据、写盘异常的条目跳过并计入返回体 `skipped`（不 500、不 409）；
  一条都不能用且没有文本时仍是 `400 empty_message`。`#forward` 返回体保留 `forwarded`/`deliverAs`/`file`，
  新增 `attachments:[absPath…]`（`/prompt`、`/follow-up` 的 202 响应体形状不变，server 不透出这两个字段）。
- `test/owner-attach.mjs` 把「prompt 带图 ⇒ 409」改成 4 条正向用例（落盘 0600/.png + 正文含
  `[附件] <绝对路径>`；坏条目降级 `skipped`；无文本只有图仍投递；全不可用且无文本 ⇒ 400），36 passed；
  README 的 attach 章节删掉「图片不转发」，改为「图片/文件只传地址」并写明目录/权限/命名/降级口径。
- 未动 `pi-mailbox`（信箱协议仍是纯文本）与客户端：手机上发图本来就走 `/prompt` 的 `images`，hub 侧补完即可。

**手机能点开服务端文件：会话 cwd 根 + Range/HEAD + 一级文件浏览（服务端侧）**
- **`GET|HEAD /v1/files` 多了「会话 cwd」根**：`session=<id>` 时相对 `path` 按该会话 cwd 解析，绝对 `path` 也必须在
  cwd 或 `PI_HUB_UPLOAD_DIR` 子树内（`session` 先查会话库，再回落 live registry：刚建、还没落盘的会话也能当根）。realpath 之后的路径前缀判定（`root` 或 `root+sep` 开头）挡住 `..` 穿越、
  符号链接逃逸与同前缀兄弟目录；`PI_HUB_ALLOW_SESSION_FILES=0` 可整体关掉 cwd 根（只留上传目录，403 `session_files_disabled`）。
  新增 `src/files.mjs`（根解析 / Range / ETag / 列举的纯函数），`src/server.mjs` 只做薄接线。
- **大文件可断点、不 OOM**：`Range: bytes=a-b|a-|-n` → `206` + `content-range`，语法坏/越界/多段 → `416` + `bytes */<size>`；
  `HEAD` 只回头；新增 `accept-ranges`、`etag`（`"<size>-<mtimeMs>"`）、`last-modified`，`content-disposition` 改成
  「ASCII 回落 + `filename*=UTF-8''`」（中文文件名在手机上不再是百分号乱码）。成功下载写审计日志
  `download <path> <size> <ip> <device:ID|primary|cookie>`（不打印文件内容）。
- **`GET /v1/files/list`（新）**：文件浏览数据源，`session=<id>` 或 `root=uploads`，`dir` 相对路径，只列一层，
  返回 `{root,dir,parent,entries:[{name,rel,isDir,size,mtime}],truncated}`；目录先 → `mtime` 降序 → 名字升序，
  默认跳过点文件与 `.git`，`limit` 默认 200 / 上限 500，`..` 与绝对 `dir` 一律 400。
- 新增 `test/files.mjs`（132 条断言，真临时目录 + 符号链接逃逸 + 坏样本自证），接入 `hub-gaps` 的 server lane 与 `--all`。
- **安全边界（复核 P1）**：`session` 根只对**主令牌/设备令牌**开放（与 `/v1/admin` 同口径）：cookie（网页会话）带
  `session=<id>` 一律 403 `session_files_require_token`，`PI_HUB_UPLOAD_DIR` 根仍对 cookie 可用（网页导出/分享不回归）；
  另外无论哪种身份，命中 hub 自己的 `CONFIG_DIR`（主令牌 / 设备台账）或 `AGENT_DIR`（provider key）子树
  （含符号链接指向）一律 403 `path_not_allowed`，`/v1/files/list` 同样拒绝并不列。会话 cwd 可以是 `$HOME`，
  这条堵住「cwd 根 → 读出 `~/.config/pi-hub/token` 再调 `/v1/admin/*`」的绕过路径。denylist 源于 `src/config.mjs`
  的 `CONFIG_DIR`/`AGENT_DIR`（`PI_HUB_AGENT_DIR`/`PI_CODING_AGENT_DIR`/`~/.pi/agent`），`denyRoots` 可注入便于测试隔离。
- README 补 `/v1/files` 的两个根、Range/HEAD、`/v1/files/list` 形状与 `PI_HUB_ALLOW_SESSION_FILES`、审计日志口径，
  安全边界段补「session 根需 token（cookie 不可用）+ CONFIG_DIR/AGENT_DIR 永不外泄」；测试里的假 HOME /
  CONFIG_DIR / AGENT_DIR / 符号链接全在临时目录，不碰用户真实的 `~/.config` 与 `~/.pi`。

**工作区汇总：手机抽屉能看见「服务端活跃但你还没打开过」的工作区（服务端侧）**
- **`GET /v1/workspaces`（新）**：`{workspaces:[{path,name,sessions,live,lastUsedAt}], total, truncated}`。按 **POSIX 归一化 cwd**
  分组（去尾 `/`、合并 `//`、消 `.`/`..`，所以 `/w/` 与 `/w` 是同一条），空 cwd 的会话不入表；`sessions` 是会话文件数、
  `live` 是 `registry` 里该 cwd 的活跃会话数（两者分开计数：刚建未落盘是 `sessions:0, live:1`），
  `lastUsedAt` = max(会话 `updatedAt`, live 的 `lastActivity`)，都不知道时间时为 `null`（客户端按 0 = 最近，不隐藏）。
  排序 `lastUsedAt` 降序（`null` 排最后）→ `path` 升序，请求之间不抖；`limit` 默认 500 / 上限 2000，`truncated` = 组数大于 `limit`。
- **不新起全盘扫描**：复用 `sessions-index` 的全量扫描与 3 s 缓存（`listSessions({limit: 全量})`），live 一条 `registry.list()`；
  鉴权走现有全局入口，不需要主令牌。新增 `src/workspaces.mjs`（纯函数 `normalizeWorkspacePath` / `aggregateWorkspaces`，
  不做 realpath、不碰文件系统）+ `test/workspaces.mjs`（41 条断言，含坏样本：`/w/` 与 `/w` 同组、`../` 折叠、空 cwd 不入表、
  `limit` 截断、live 合并、`limit` 夹 1..2000），接入 `hub-gaps` 的 server lane 与 `--all`。README API 表补一行。

## v0.13.0 — 2026-12-07

**更新内容看得见 / 手机能重启服务端 / 地址推荐说清「为什么连不上」（服务端侧）**
- **更新完能看见改了什么**：`/v1/update` 新增 `server.currentNotes`（本版那一段）、`server.newer`（比本版新的段）、
  `android.notes`（安卓 release body 解析）。真源是安装目录里的 `CHANGELOG.md`（`src/changelog.mjs` 解析，离线可用），
  所以 CLI / 网页 / 手机显示的是同一条目。新增 `pi-hub changelog [--since <ver>] [--json]`；
  `pi-hub status` 打「本版更新（vX）」+ 3 条，有新版时再打版本行与完整清单入口；网页更新横幅前 3 条 + 「展开改了什么」。
- **手机上的服务端运维**：`GET /v1/admin/status`、`POST /v1/admin/restart`（202 + `restartId`，
  reexec / systemd 两种实现，`PI_HUB_SYSTEMD_UNIT` 可覆盖 unit；**判定不再只看 env**：
  `PI_HUB_NO_SYSTEMD=1` 强制 reexec，有 systemd env 时还要 `systemctl --user show` 确认 unit 的
  `MainPID` 就是当前进程，否则回退 reexec —— 手工起的 hub 不会再跑去重启别人的 unit）、`POST /v1/admin/update`
  （默认关闭：`PI_HUB_ALLOW_SELF_UPDATE=1` 才允许，日志 `CONFIG_DIR/update.log`，10 min 超时）、
  `POST /v1/admin/settings`（`resumeAfterRestart`）。鉴权要主令牌或设备令牌（不接受网页 cookie），
  重启/更新都要 `confirm` 字面量，同一时刻只允许一个（409 `busy`）；`/v1/health` 增 `startedAt` / `restartId`。
- **重载后恢复中断的会话（保守）**：重启请求与 SIGTERM 会把 live 会话写进 `interrupted.json`；
  默认**不**自动重建，只在客户端报「上次中断了 N 个会话」；开关打开也只 `registry.open()` 重建 idle 会话，
  **绝不重发被中断的那一轮 prompt**（锁冲突/文件缺失/超过上限只记 skipped）。
- **地址推荐能看见「为什么连不上」**：`/v1/reach` 增 `listen`（真实监听地址 + 是否只回环）与全量网卡候选；
  只监听回环时局域网 / Tailscale 的每个网卡地址照样列出，带 `reason` / `requires` 与可复制的修复命令
  （`pi-hub listen --host 0.0.0.0`、`tailscale serve --bg …`、`adb reverse …`），客户端才能一句话说清下一步。
- 新增 `src/changelog.mjs`、`src/admin.mjs`、`test/changelog.mjs`、`test/admin.mjs`；README / FIRST-RUN 补
  `PI_HUB_ALLOW_SELF_UPDATE`、`PI_HUB_SYSTEMD_UNIT`、`PI_HUB_RESUME_AFTER_RESTART` 与 resume 语义。

## v0.12.0 — 2026-12-07

**Web 客户端补齐翻页 / 判死 / 删除 / 历史 / TTS / 分享 / 设置（对齐安卓 X1–X5、H2）**
- **会话列表翻页**：`/v1/sessions` 新增 `total` / `truncated`（只增字段，向后兼容），`before` 游标能翻过 1000 条上限；
  `mergedSessions` 去重先于 before 过滤，所以 `total` 全局恒定（含 live 行）。`listSessions` 拆出全量 `scanSessions`，
  新增 `countSessions`；`test/session-paging.mjs` 用 1200 条夹具一路翻到底，带坏样本自证与小语料 `truncated=false`。
  抽屉底部因此有「加载更早（已载入/总数）」，截断对用户可见、防连点；纯函数 `lastSessionCursor` / `olderSessionsQuery` /
  `mergeSessionPages` / `hasOlderSessions`。
- **SSE 心跳判死与续租**：75 s 无帧判死、15 s 探活、断线 30 s 续租（与安卓同值）；`text_delta` / `thinking_delta`
  80 ms 合并重渲，终止事件立即 flush，切会话清掉旧节流定时器（提交信息里的 X2/X3）。
- **删除会话入口**：顶栏菜单 → `DELETE /v1/sessions/:id?delete=1` + 二次确认；409 `session_locked` 给出「先关闭占用进程」
  的可操作提示，删除后清空当前会话态并回到最新一条/空列表。
- **历史消息分页与本地缓存锚定**：`mergeNewestPage` 打开会话时把首屏新页并到本地缓存（能对上 `entryId` 才保留前缀，
  否则诚实丢过期缓存）；`mergeOlderPage` 按 `entryId` 去重往前拼；`oldestEntryId` 作下一次 `before` 游标。
- **TTS / 分享 / 设置面**：回答朗读（浏览器 speechSynthesis）、会话分享、设置面板（对齐安卓 X4/X5）。
- `test/web-model.mjs`、`test/web-ui.mjs` 覆盖纯逻辑与 DOM 接线（含静态断言钉住交互入口）。

**运维面：agentDir 单一真源 + doctor 探针 + 日志轮转/上传回收**
- `AGENT_DIR` 统一解析（`PI_HUB_AGENT_DIR` > `PI_CODING_AGENT_DIR` > `~/.pi/agent`）：会话库跟着 `AGENT_DIR/sessions`，
  锁/插件/扩展同源，不再各处自己拼路径。
- `doctor` 实际探一次模型表（10 s 超时）；0 个模型只 WARN，fresh install 仍退出 0。
- `hub.log` 5 MB 轮转成 `.1`；`serve` 启动时按 7 天 / 2000 个 / 500 MB 回收 `uploads`。
- 新增 `docs/MIGRATION.md`；README / FIRST-RUN / tutorial 补「pi 必须先能用」。
- 新增 `test/agent-dir.mjs`、`test/ops-maintenance.mjs`，接入 gate。

**会话可见性（用户反馈：「活跃项目在客户端始终不出现，测试目录却一大堆」）**
- **项目级 `sessionDir` 现在会被扫描**：pi 允许项目 `.pi/settings.json` 写 `sessionDir`（如 y700-elden 的
  `.pi/sessions`），这类会话不在 `SESSIONS_DIR` 下，以前在任何客户端都不可见。现在：① 对**已有会话的项目**
  自动读它的 `.pi/settings.json` 并并入；② 从未出现过的项目用 `PI_HUB_EXTRA_SESSION_DIRS`（冒号分隔）显式加；
  ③ 同时支持 pi 在该目录下的**平铺** `*.jsonl` 布局（不只是 `--<cwd>--` 子目录）。
- **preview 不再一半为空**：首条 user 消息落在 64KB 之后的会话（y700 实测 33/244）以前没有标题，
  现在缺 preview 时只对那个文件补读 1MB 窗口（结果仍按 mtime+size 缓存）。
- **测试不再污染真实会话库**：`test/smoke.mjs`、`test/ui-bridge.mjs` 经 `test/_isolate.mjs` 把
  config/uploads/session 目录指到一次性临时根（退出即删）；`lock-and-resume` / `interop-desktop-lock`
  按设计要用真实会话，改为默认 SKIP、显式 `PI_HUB_REUSE_REAL=1` / `PI_HUB_INTEROP_REAL=1` 才跑。
  背景：不做隔离时本机真实会话库被塞进 241 个冒烟会话 / 174 个空 uibridge 目录，把客户端列表窗口挤满。
- **systemd 单元可移植**：`ExecStart` 改为 `/usr/bin/env pi-hub serve`，去掉写死的 `~/pi-hub-suite` 与
  fnm 版本号；出厂不再默认 `PI_HUB_HOST=0.0.0.0`（与 README「默认只听回环」对齐，改为注释示例）。
- npm 环境变量表补齐 `PI_HUB_CONFIG_DIR` / `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR` /
  `PI_HUB_EXTRA_SESSION_DIRS` / `PI_HUB_NO_SYSTEMD` / `PI_HUB_EVICT_IDLE_MS` / `PI_HUB_HEARTBEAT_MS`。
- 新增 `test/project-session-dir.mjs`（进 CI 与 gate server lane）。

## v0.11.0 — 2026-12-06

**Funnel / 反代入口变成一等公民（用户反馈：「funnel 模式也能用于监听非局域网访问」）**
- 以前 `reachPlan` 只能给一条占位 `https://<机器名>.<tailnet>.ts.net` 且 `usable=false`：
  hub 是「只听回环 + 反代终止 TLS」时，**实际已经能用的公网地址根本不出现在候选表里**，
  App 的「从服务器获取可用地址」于是永远不推荐它，banner/`status`/`pair-code` 也只说「走 USB 或 Tailscale」。
- 新增 `src/public-url.mjs`：从 `PI_HUB_PUBLIC_URL`（显式配，`PI_HUB_PUBLIC_MODE=tailscale` 可标成只走内网）
  或 `tailscale serve status`（自动认「代理到本端口的那个 https 入口」，Funnel on ⇒ `funnel`，否则 `tailscale`）
  发现公网入口；纯函数 `normalizePublicUrl` / `parseServeStatus` / `selectPublicEntry` + 60 s TTL 缓存
  （`createPublicEntryCache`，避免每次 `/v1/reach` 都 spawn tailscale，2 s 硬上限、失败即「没有」）。
- `reachPlan({..., publicEntry})` 把这条标成 `usable=true` 并给出真实 URL；`nextStep` 从「走 USB / Tailscale」
  变成「手机要连：填 https://…（公网 HTTPS 已就绪，不用改监听地址）」；`formatReachLines` 修掉
  「除本机/局域网外一律打 Tailscale」的标签错，公网那行现在显示「公网 HTTPS」，教程链接也指向公网入口。
- 线上实测（本机 systemd + `tailscale funnel`）：banner 多一行 `公网 HTTPS  https://xuqianhui.tail7a2807.ts.net`，
  `/v1/reach` 的 funnel 候选从 `usable=false` 变 `usable=true`，`publicEntry.source=tailscale`。
- `test/public-url.mjs`（11 条，含 reachPlan 联动与缓存 TTL）进 CI 清单。

## v0.10.1 — 2026-12-06

**`/v1/health` 报真实监听地址 + `pi-hub status` 用它纠偏**
- `/v1/health` 新增 `listen: {host, port}`（取 `server.address()`，即真的在监听的那个地址）。
- 真机踩到：systemd unit 里 `Environment=PI_HUB_HOST=127.0.0.1` 覆盖了 `listen.json` 的 `0.0.0.0`，
  `pi-hub status` 照配置打 `http://0.0.0.0:6768（手机填 192.168…）`——**根本没人监听这个地址**，
  新手照着填必然连不上。现在 `status` 优先读 `health.listen`，实测同一条命令变成
  `http://127.0.0.1:6768（只在回环：手机要连见 pi-hub tutorial）`。
- `test/cli-serve.mjs` 加确定性用例：假 health 回 `listen:{host:"127.0.0.2",port:4242}`，
  `status --host 0.0.0.0` 必须打前者、不许打后者（阴性对照：改回旧逻辑必红）；`test/smoke.mjs` 断言
  `health.listen` 与真实绑定一致。

## v0.10.0 — 2026-12-06

**新手友好的首次部署（lane onboarding-r13）**
- 新增 `src/reach.mjs`：「对端该填哪个地址」的唯一真源。枚举本机网卡时**跳过 `docker0`/`veth`/`br-*` 这类
  对端连不上的虚拟网桥**（旧 `reachableHost()` 取「第一个非回环 IPv4」，多网卡机器上会挑到 docker0），
  并单独识别 Tailscale 段 `100.64.0.0/10`；`reachPlan()` 输出**按难度排序**的候选（loopback → lan →
  tailscale → funnel），每条带 `usable` 与「现在不通就先做这一步」的具体命令。`test/reach.mjs` 钉住。
- `pi-hub serve` 的 banner 改成「从易到难」清单：只列现在真能用的地址（实测端口/网卡），其余给命令提示，
  并指向 `pi-hub tutorial` / `/tutorial.html`；首次运行（还没配对过任何设备）再多打一段三步走。
- `pi-hub auth` 与 `pi-hub status` 的「手机填」改用同一份探测结果（多地址时全列出来，不再只给第一个）。
- 新增 `GET /v1/reach`（需鉴权，不裸奔内网 IP）：返回同一份候选 + 真实绑定端口 + `firstRun` 判据，
  供网页端新手向导与客户端使用。
- 网页端首次运行向导：还没配对过设备时登录后弹一次「从易到难挑一条接法」（地址来自 `/v1/reach`，
  关一次不再自动弹，`localStorage`）；登录页本来就有的教程链接保留。
- 新增 `docs/FIRST-RUN.md`（一页纸：决策表 + 五种接法的命令/判据/失败排查 + 三层自检）；
  README 顶部加「第一次部署」摘要表；`web/tutorial.html` 标注难度顺序并补 `tailscale funnel` 与
  「Serve vs Funnel」的安全边界说明。
- 安卓教程屏同步成同一顺序（见 pi-hub-android CHANGELOG）。

**自动检查更新**
- `pi-hub serve` 启动时后台查一次（不阻塞、断网/代理坏时静默），有新版打一行
  `有新版：pi-hub 0.9.0 → 0.10.0  升级：npm i -g pi-hub-server@latest`；纯函数
  `updateNotice()` 在 `src/update-check.mjs`，`test/update-check.mjs` 覆盖「相等/本地更高/上游失败不提醒」。
- 网页端登录后每 24 h 自动查一次 `/v1/update`，有新版在顶栏下方出一条可关闭横幅（`web/model.js` 的
  `compareVersionText`/`shouldAutoCheckUpdate`/`updateNoticeText` + `test/web-model.mjs` 单测）；
  菜单里的「检查更新」仍是手动入口，两条路共用同一路由与 1 h 缓存。

**测试修复**
- `test/smoke.mjs` 的 `/v1/plugins` host extensions 断言原来依赖作者本机 `~/.pi/agent/extensions` 里有
  指向 `~/pi-plugins` 的软链（扩展改成 npm 包后本机 count=0，gate 直接红）。改成：本机只校验形状，
  「symlink 出界条目不许被剔除」用**临时目录夹具 + 子进程 hub**（`PI_HUB_AGENT_DIR`）确定性验证。

## v0.9.0 — 2026-12-06

- 会话锁插件变成**彻底可选**（lane lock-optional）：`pi-hub` 不再预设 `pi-session-lock` 存在
  - `package.json` 删除 `optionalDependencies: pi-session-lock`：装不装由用户决定
    （想与桌面 pi 共用同一份锁就 `npm i -g pi-session-lock`，或 `PI_HUB_SESSION_LOCK_CORE=/abs/path/core.mjs`）；
    没装时用内置锁，hub 内多端互斥/`409 session_locked`/按轮交还全部照常
  - `PI_HUB_SESSION_LOCK_CORE` 指到不存在的文件/目录 = **配置错误**，不再静默回退：
    进 `sessionLock: "error"`，`serve`/`doctor` 打一行明确错误并以非 0 退出，锁操作抛同一条；
    import 期仍不 throw（`token`/`-h`/`status` 不受影响，`test/no-plugin.mjs` 与
    `test/lock-plugins.mjs` 钉住这条不变量）
  - 文案中性化：`/v1/health`、`doctor`、`serve` banner 不再说「降级到内置实现」，改成
    「内置锁（hub 内多端互斥照常；要与桌面 pi 共享同一份锁需装插件）」+ 一行「要不要装」的提示；
    `sessionLockInfo` 新增 `hint` 与 `explicitPointerError` 两个字段（旧字段形状不变）
  - 新增 `test/no-plugin.mjs`（gate `--lane plugindeps`）：隔离副本（复制 `src/*.mjs` + `package.json`，
    **不带 node_modules**，`HOME`/`PI_CODING_AGENT_DIR` 指临时目录）证明 import 不抛、
    `lockDirFor`/`claim`/`peek`/`release` 正常、跨进程两个 claim 冲突、释放后可 claim、
    `serve` 起来后 `/v1/health.sessionLock === "fallback"` 且带原因与提示；再用假 core fixture
    跑同一批矩阵 ⇒ `"plugin"`（证明插件通道没坏，`fallback` 确实是「没装」而非「加载器坏了」）
  - 插件缺失时既有测试改为诚实 SKIP（打印原因）：`test/lock-conformance.mjs` 的插件比对段逐条
    `SKIP`，`test/interop-desktop-lock.mjs` 在 hub 未用插件 / 桌面没装扩展时 `SKIP`（exit 0）
  - gate `--lane plugindeps` 增加 `test/no-plugin.mjs`，A2 增加「`optionalDependencies` 里不许再出现
    `pi-session-lock`」，selftest 增加对应的阴性对照（把它加回依赖 ⇒ 必红）
  - 文档：README/docs/PLUGIN-DEPS.md 改成「两种模式」口径（默认内置锁 / 装了才互通），
    删掉「找不到 core 就抛错」「插件是唯一实现」这类过时说法
- 会话锁与 `pi-session-lock` 的耦合收成两条可机检的契约（lane lock-decouple）：
  新增 `src/lock-protocol.mjs` 作为落盘协议的**唯一常量表**（锁目录命名 / `owner.json` 必备字段 /
  判定取值域 / `SUPPORTED_CORE_API` / `REQUIRED_CORE_EXPORTS`），`session-lock.mjs` 与
  `session-lock-fallback.mjs` 都从它 import，不再各写一份；内置实现写下的 `owner.sessionFile`
  与插件同口径改为规范绝对路径（`canonicalSessionPath`）
- 插件 `core.mjs` 的**自动发现不再扫作者本机的仓目录布局**：删掉 `~/pi-plugins/pi-session-lock`
  与同级 checkout 两条候选，只保留「本包声明的可选依赖 / `<prefix>/lib/node_modules` 并列全局安装 /
  pi 自己的包目录」三种文档化布局（`lockCoreCandidates`，每条带理由并在闸门里钉死形状）；
  源码仓装法改用 `PI_HUB_SESSION_LOCK_CORE=/path/to/core.mjs` 显式指，`doctor` 降级分支会提示这一行
- 新增 `test/lock-conformance.mjs`（gate `--lane plugindeps`）：插件与内置实现跑同一批夹具
  （none/live/dead/重启/跨主机/pid 复用/缺 owner/坏 JSON/缺 pid）逐条比对 `peek` 判定、
  `lockDirFor` 命名（含相对路径与符号链接）、`claim` 的 conflict/回收语义、`release` 只删自己、
  `owner.json` 字段集；未装插件时降级为「只校验内置实现 + 常量表」并说明不是真比对

- `GET /v1/sessions` 每行新增 `lastStatus`（`running|done|aborted|error`）：非 live 行读会话文件尾部
  最后一条 message 判定（`stopReason=error/aborted`、尾部停在不收尾的工具结果/工具调用 = 进程被杀），
  live 行按运行时状态归一为 `running`；客户端用它显示「进行中/完成未读/异常退出」三态

**网页端（r10）**
- 输入草稿按会话隔离（`localStorage`：会话 id / `n:<cwd>` 新会话窗口）：切会话换副本、发送即清、刷新仍在
- 跟随滚动只认「贴底」（32px）：用户上滑时流式输出不再冲刷当前位置；只有贴底或自己发送才跟随
- 执行中可发送：「发送」键常驻，「停止」键在执行中并存；执行中发送走 follow-up 队列并提示「已排队」；
  发送后焦点回到输入框
- 会话列表新鲜度（服务端）：`/v1/sessions` 按 `updatedAt` 全局降序，live 会话 `lastActivity` 实时；
  未落盘 live 会话的 `preview` 取首条用户消息（客户端标题不再露 UUID）
- `web-login` 并入 `web`（老命令保留为 `web --no-open` 别名）

## v0.8.0 — 2026-12-06

CLI 命令面收敛 + 进程控制变成「实测确认」，`-v/-h` 不再碰端口。

**命令面（用户口径：只留日常真会用的）**
- 对外 6 条：`status` / `start` / `restart` / `stop` / `web` / `auth`；`-v` `-h` 照旧
- **不加参数 = `status`**（以前是 `serve`：什么都不带就抢端口起服务，占用了只甩一段报错）
- `start` 不再等于前台 `serve`：有 systemd 用户单元交给 systemd，否则后台 detach（pid 记
  `~/.config/pi-hub/hub.json`，日志 `hub.log`）；已在跑只提醒一句（幂等）
- `auth` = 给手机 App 的 6 位配对码（hub 没跑先起），`auth --token` 打主令牌
- 其余命令（`serve/token/doctor/listen/pair/pair-code/devices/sessions/tutorial/web-login/web-sessions/totp`）
  仍可用，但已收进**隐藏命令面**：不进 `-h`，`pi-hub --help <command>` 仍可查

**修**
- `-v` / `--version` 新增，且与 `-h` 一样在**任何**配置/端口解析之前拦截：只读 `package.json`。
  以前 `-v` 落到 `serve`，端口被占时用户拿到的是「端口 6768 已被占用」
- `restart` 从 **31 s 降到 0.26 s**：`hub.close()` 以前只 `server.close()`，SSE 长连接不断，
  回调永远不来（systemd 一路等到 30 s 才报 Stopped）。现在 `close()` 主动 `closeAllConnections()`，
  SIGTERM 处理再加 3 s 硬闸兜底；`systemd/pi-hub.service` 补 `TimeoutStopSec=15`
- `start/restart/stop` 都以实测为准：起完等 `/v1/health` 应答才返回，`restart` 逐步打印
  `stop/start/health` 耗时，`stop` 确认端口无应答才返回；没在跑也算成功（幂等）
- `start` 前先落 token 文件：否则 CLI 拿 null 探测一直 401，把「已经起来了」误报成启动失败

**测试**
- `test/cli-serve.mjs` 新增：`-v/--version` 在端口被占时仍只打一行版本、`-h` 不撞端口、
  `status` 未运行退出码 1、无参=status、`start` 幂等、`restart` 步骤输出、`auth` 6 位码 + `--token`、
  `stop` 幂等（全部走 `PI_HUB_NO_SYSTEMD=1` 的 detach 模式）
- gate `A4` 改为校验 6 个对外命令 + 隐藏命令「不占命令区但有单条帮助」+ `-v` 单行版本

## v0.7.0 — 2026-12-06

历史分页（客户端懒加载/本地缓存的服务端契约）。

**新增**
- `GET /v1/sessions/:id/history?limit=N&before=<entryId>`：响应新增 `hasMore` / `total` / `nextBefore`；
  `before` 取「更旧一页」，页边界**对齐 user 消息**（一轮的起点）——客户端按页独立解析，
  一页若从 `toolResult` 中间开始，那半轮的工具输出会变成孤立卡片
- 纯函数 `sliceHistoryPage(messages, {limit, before})`（`src/sessions-index.mjs`），live 与文件两条来源共用
- 游标指向已失效 entryId（压缩/分叉后）→ `409 stale_history_cursor`，客户端据此退回 `limit=0` 全量重拉
- `limit=0`（缺省）仍是全部，老客户端行为不变

**测试**
- 新增 `test/history-pages.mjs`（21 条）：页边界不拆轮、逐页倒走**不重不漏**拼回整段历史、
  游标失效 409、`limit=0` 兼容；已接入 gate `webui` lane

## v0.6.0 — 2026-12-06

跨端一致性修复（网页侧 7 项）+ pi 插件依赖/参与面治理（重点是会话锁）。
对应提交：`e92708c`（网页一致性）+ 本批插件治理（`src/session-lock.mjs` / `docs/PLUGIN-DEPS.md` / 新测试）。

**网页端（按 consistency-audit 的 P1）**
- 用量口径对齐安卓：tokens 两位 M、速率与缓存命中 1 位、成本 3 位
- 推理强度本地化 `off→关 / minimal→极简 / low→低 / medium→中 / high→高 / xhigh→极高 / max→最大`
  （option 的 value 仍是原始 level）
- 会话组头 = 名称 + `~` 缩写路径，去掉 `text-transform:uppercase`
- 错误从 3.2s toast 升级为可回看横幅（export/compact/fork/rename 四个 catch），不挡输入框
- 消息菜单文案对齐安卓；工作区组头加 `⋮`（查看全部 / 折叠该组），复用 `openMenuAt(anchor)`
- 文案统一：缓存命中 / 速率 / 思考过程

**插件治理（会话锁）**
- `src/session-lock.mjs` 先校验插件的 `CORE_API_VERSION`（插件 0.6.0 起冻结 = 1）再校验 8 个必需函数，
  任一失败**显式降级**并打一行原因；新增导出 `pluginVersion` / `coreApiVersion` / `lockReason` / `supportedCoreApi`
- `/v1/health` 新增 `sessionLockInfo`（`sessionLock` 字符串形状不变，老客户端不受影响）；
  `pi-hub doctor` 与 serve banner 打 `plugin=<版本> coreApi=<n>`
- `optionalDependencies`：`pi-session-lock ^0.3.1 → ^0.7.1`（本机与 npm latest 均 0.7.1）；「没装也能跑」仍成立
- 新增 `docs/PLUGIN-DEPS.md`：hub ↔ 插件符号契约（8 个必需 + 9 个未用能力）、宿主 8 个包与 3 个 extension
  的依赖结论、插件重构影响时间线（fork 吸收 / follow 拆分 / 询问式冲突策略 / mailbox 同源 / paseo 轮次锁）
- 新增 `test/session-lock-compat.mjs`（假 core：v1 / v0 / 缺版本 / 缺函数 / import 抛 / 仅 `./core` 导出）
  与 `test/lock-plugins.mjs`（断链 symlink、空目录、`chmod 000` 下 `/v1/plugins`、`/v1/extensions` 不 500）；
  gate 新增 `plugindeps` lane 并接入 `--all` 与 `--selftest`
- **D6（让锁协议 / 空闲 attach 释放）本轮不做**：hub 已按轮持锁，剩余窗口由插件 0.7 的 `ask` 策略缓解；
  改它须同批动 3 处 + 桌面 TUI 对照（r7 曾半改被打红撤回）。理由与实现建议见 `docs/PLUGIN-DEPS.md` §5

## v0.5.0 — 2026-12-06

网页 UI 两批 + 命令帮助/网页教程 + 目录列举。对应提交：`0e4197c` `4b51bba` `84fd858` `0c659ea`。

**新增**
- `pi-hub -h / --help [command]`：全部命令 + 三个「先看这里」场景（本机自用 / 局域网手机连 / 外网安全接入）
  + 监听地址/端口优先级；未知命令退出码 2 并提示用 `-h`（帮助文本源 `src/help-text.mjs`）
- `pi-hub tutorial`（`web --tutorial` 是别名）：打开 `web/tutorial.html`（默认 `file://`，hub 未起也能看；
  `--print/--no-open` 只打印）。该页零脚本、免鉴权，六节接法：回环 / 局域网 / Tailscale / SSH 隧道 /
  反代 + HTTPS / 端口冲突与长驻
- `GET /v1/workspace?path=…&list=1`：一级目录列举（目录优先、上限 500、`home` 供 `~` 缩写；
  文件→`entries:[]`、不存在→404 `file_not_found`、无权限→403 `path_not_allowed`）。
  不带 `list=1` 时行为与旧版逐字相同 —— 移动端路径联想的数据源
- `GET /v1/sessions/:id/stats` 增 `tokensPerSecond` 与 `cacheHitRate`（0..1，零分母为 `null`；live 与
  文件聚合两条路都给）。**字段只增不改**

**网页端**
- 工具卡展开补「参数」段：pi 落盘字段是 `arguments`，`readHistory`/`normalizeMessages` 之前读 `args`
  ⇒ 恒为 null；已按 `arguments ?? args` 同口径修（历史与实时一致）
- 已有会话不再停在「模型…」占位：会话 `model` 是裸 id 而 option value 是 `provider/id` ⇒ 加回退匹配 +
  「不在列表」项；非 live 会话补 `/state`（不 spawn）回填
- 侧栏折叠对齐 DeepSeek Harness：56px 图标栏（π/＋/🔍/⋯/›）+ 抽屉内容真 `display:none` + 主区重排
  （折叠前后 `scrollTop` 不变）；`‹`/`›` 对称、`Ctrl/⌘+B` 快捷键、状态进 localStorage
- 消息操作从常显行改成**锚定指针的上下文菜单**（右键或长按 500ms，`Escape`/外部点击/滚动/blur 四条销毁路径）
- 用量去重：消息 meta 只留 `model · 耗时`，脚注合并一行（上下文 % · tokens · tok/s · 缓存命中 · 成本），
  窄屏降级为 `% · $`
- 抽屉工作区分组可折叠（组头 button + `aria-expanded` + 「N 个会话」，状态按 cwd 进 localStorage）；
  「⋯/⋮」菜单统一用 `openMenuAt(anchor)` 锚定被点按钮（旧实现在折叠态会跑到窗口右上角）
- 无 `model` 可继承的会话，模型选择器显示「默认」而不是空占位

**撤回**
- `84fd858`：撤回 r7 里对 `pi-session` 锁语义的越界改动（`start()`/`rekey()` 各加 `#releaseLock()`），
  它让 `test/lock-per-turn.mjs` 稳定判红；「空闲 attach 是否该让锁」留作独立一轮（需同批改
  `pi-session` 行为 + 断言 + `/v1/sessions/:id/state` 的 owner 口径）

**测试**：新增 `test/{history-tools,markdown,web-model,web-ui,workspace-list,lock-per-turn}.mjs`；
`gate.sh --all` 全绿（`fails=0 skips=0`）。

## v0.4.2 及更早

细节见各 tag 的 GitHub Release 说明（`gh release view v0.4.2`）与 `README.md`。
