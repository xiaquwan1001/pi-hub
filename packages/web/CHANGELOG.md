# 变更记录（pi-hub-web）

## v0.93.24 — 2027-01-03（薄壳抽屉横滑与 attach 回显修复）

- 薄壳窄屏消息区、会话列表和遮罩保留纵向滚动，横向拖动交给抽屉手势；代码块与宽表仍可自身横滚，搜索一击聚焦。
- attach 转送的 `【pi:mailbox】 ` 前缀回显只认领本会话待确认气泡：单发只显示一条，同文两次仍显示两条，手打前缀不改写；重连回放与历史重画不重复。详见[服务端变更记录](../../CHANGELOG.md)。

## v0.93.23 — 2027-01-02（薄壳移动端紧凑排版与抽屉手势）

- 薄壳抽屉手机满宽并收紧快捷入口、工作区头、会话行与工具栏；搜索框点开后再展开。
- 长文案提醒改贴底全宽 snackbar；系统提示、过程卡、气泡与输入条收紧，减小窄屏遮挡。
- 新增抽屉右滑打开 / 左滑关闭的跟手手势与回弹，尊重减少动效；浏览器直连不变。详见[服务端变更记录](../../CHANGELOG.md)。

## v0.93.22 — 2027-01-02（用户消息拖选与折叠）

- 在长消息中拖选文字、打开链接或点代码块复制按钮不再误触折叠。折叠后首行完整居中。详见[服务端变更记录](../../CHANGELOG.md)。

## v0.93.21 — 2027-01-02（模型选择器刷新）

- 展开选择器、打开薄壳「＋」面板或返回前台时重新读取可用模型。刷新不覆盖草稿、推理档位或刚点选的模型，失败时保留旧列表。详见[服务端变更记录](../../CHANGELOG.md)。

## v0.93.20 — 2027-01-02（会话树与移动端布局）

- 会话树支持触控和键盘分支导航、折叠、提问与标签筛选，区分预览和当前节点。
- 薄壳欢迎区适配竖屏，抽屉分档收起，输入栏「＋」面板避让软键盘，过渡动画跟随减少动效设置。详见[服务端变更记录](../../CHANGELOG.md)。

## v0.93.13 — 2026-12-31（薄壳内跟随系统深浅色）

- 「跟随系统」主题在薄壳内优先取原生 `systemTheme()`，不再依赖部分旧 WebView 不生效的 `prefers-color-scheme`；系统深浅实时切换会刷新主题。
- 浏览器直连保持原有 `prefers-color-scheme` 行为；显式浅色/深色主题不受影响。详见 `pi-hub-server` 0.93.13 变更记录。

## v0.93.12 — 2026-12-31（连接状态并入设置、窄侧栏活跃会话气泡收紧）

- 连接状态点与详情不再单独占抽屉左上角/独立弹层，信息并入设置面板「连接状态」分组。
- 窄侧栏活跃会话气泡只显示活跃会话数，与列表功能键保持同一行。详见 `pi-hub-server` 0.93.12 变更记录。

## v0.93.11 — 2026-12-31（抽屉会话标题键盘访问与菜单焦点归还）

- 抽屉会话标题改为原生按钮，Tab 可聚焦标题并用 Enter/Space 打开会话；回答行复制与行内操作仍可用键盘激活，新增真实按键回归。
- 关闭锚定菜单前先将焦点归还锚点，避免焦点留在隐藏菜单项导致后续键盘操作失效。详见 `pi-hub-server` 0.93.11 变更记录。

## v0.93.10 — 2026-12-31（自动标题取粘贴索引后的本轮追问）

- 粘贴旧会话索引开新会话并附带追问时，抽屉和顶栏标题取本轮追问，不再只显示旧索引里被截短的标题。首条消息只有索引时仍沿用索引标题。

## v0.93.9 — 2026-12-31（修复本轮用量行漏算无正文工具轮）

- 回答下方用量行按整轮汇总所有有效请求（含无正文的工具调用轮），上下文取最后一次有效请求；纯工具轮只挂一行汇总，空壳消息保持隐藏。详见 `pi-hub-server` 0.93.9 变更记录。

## v0.93.8 — 2026-12-31（修复插件注入提醒的显示顺序）

- 插件注入提醒作为过程组的轮次边界：提醒之后的思考和工具卡不再被并进提醒之前的组、搬到提醒上方，显示顺序与时间顺序一致。详见 `pi-hub-server` 0.93.8 变更记录。

## v0.93.7 — 2026-12-31（窄屏文本附件预览与回答行转发）

- 文本预览的按钮在窄屏上可换行并避开系统栏。薄壳里点回答行「转发」一次即可选中这一轮，不再被同一次点击反选。

## v0.93.6 — 2026-12-31（复制索引时分开恢复命令和同一行追问）

- 把追问接在恢复命令后面，不再让旧命令混进抽屉、顶栏或下一次复制的标题。搜索仍按整段索引识别会话 ID。

## v0.93.5 — 2026-12-31（连接状态点移到侧栏顶部）

- 连接状态点从会话顶栏移到左侧固定抽屉上方（搜索框之上），不再与会话动作按钮混排。
- 窄屏抽屉与桌面折叠图标栏仍可见；点击仍可打开连接状态详情。详见 `pi-hub-server` 0.93.5 变更记录。

## v0.93.4 — 2026-12-31（复制会话索引不再叠加标题标签）

- 以索引开头的会话沿用索引里的标题，再复制只带一层 `title:` 和当前会话的恢复命令。新旧索引都可直接粘贴搜索。

## v0.93.3 — 2026-12-31（自动标题按首条用户消息取）

- 服务端不再跳过第一条带通知标签的用户消息。交接后出现相同提醒的会话，抽屉和顶栏仍显示各自的首行标题。

## v0.93.2 — 2026-12-31（外部运行会话直接显示生成中/活跃）

- 桌面 / taskboard / peer CLI 拉起的会话无需点进去：列表/工作区组头直接显示生成中或空闲，状态变化由全局事件流实时刷新；新出现的外部活跃行会自动补拉会话列表。详见 `pi-hub-server` 0.93.2 变更记录。

## v0.93.1 — 2026-12-31（侧栏窄宽布局与分组气泡两排展示）

- 最窄侧栏下活跃会话数气泡不再溢出；工作区分组气泡可在设置中切换单排/两排；正文宽度随侧栏收放对称变化。行为变更详见 `pi-hub-server` 0.93.1 变更记录。

## v0.93.0 — 2026-12-31（浏览会话树、切换分支）

- 顶栏分支图标和无参数 `/tree` 打开会话树。支持定位、搜索、预览和确认跳转，保留已有分支与草稿。

## v0.92.5 — 2026-12-30（复制会话索引时标题在前）

- 复制索引时先放标题，再放完整恢复命令。标题最多保留 12 个汉字的宽度，超长另加省略号；无标题时只有命令。高级搜索支持直接粘贴新旧两种格式。

## v0.92.4 — 2026-12-30（随服务端统一版本）

- 本版网页代码与 0.92.3 相同，仅随服务端统一版本号；行为变更见 `pi-hub-server` 0.92.4 变更记录。

## v0.92.3 — 2026-12-30（随服务端统一版本）

- 本版网页代码与 0.92.2 相同，仅随服务端统一版本号；行为变更见 `pi-hub-server` 0.92.3 变更记录。

## v0.92.2 — 2026-12-30（随服务端统一版本）

- 自定义消息通知按纯文本详情直接展示；收敛旧兼容渲染与消息菜单入口。行为变更见 `pi-hub-server` 0.92.2 变更记录。

## v0.92.1 — 2026-12-30（随服务端统一版本）

- 本版网页代码与 0.92.0 相同，仅随服务端统一版本号；行为变更见 `pi-hub-server` 0.92.1 变更记录。

## v0.92.0 — 2026-12-30（高级搜索支持会话 ID，统计显示 Pi 轮数）

- 在「高级搜索」里粘贴完整会话 ID、恢复命令或带标题的会话索引，默认直接按 ID 查找。点结果打开对应会话，不会误跳到引用该 ID 的消息。
- 只记得一部分时可勾选「会话 ID」，输入至少两个字符，大小写不限。只查 ID 不扫描正文，旧会话和超大文件也能查到。普通搜索范围不变。
- 会话用量面板增加「Pi 轮数」，按助手消息数显示。零次也显示，缺失不推算；本轮和单次请求明细不变。

## v0.91.2 — 2026-12-30（轮末标注模型切换）

- 网页和安卓薄壳在首条有模型记录的答复及每次切换后的首条答复下方显示实际调用的模型。连续使用相同模型时不重复显示，切换顶栏选项不改写历史。
- 按每轮最终答复比较，避免中间工具调用遮掉切换标记。同一轮出现多段正文时，小字只留在最后一段下方。
- 向上加载更早的消息时自动去重，长模型名可在窄屏换行。

## v0.91.1 — 2026-12-30（薄壳登录态立即保存）

- 网页登录成功即通知薄壳保存 WebView Cookie，不再等待健康检查及重试；登出也会立即保存清除后的 Cookie，避免登录后立即强停偶发回到登录页。

## v0.91.0 — 2026-12-29（桌面侧栏、旧版 WebView 登录与敏感输入）

- 桌面宽屏可拖动侧栏边缘调整宽度，支持方向键微调、双击恢复默认，并在本机记住宽度。手机抽屉不变。
- 修复部分旧 WebView 兑换登录码成功后又回到登录页的问题，恢复模型与新会话默认值的加载。
- 扩展明确要求掩码或敏感输入时，只有服务端声明支持才显示密码框；无法确认能力时只允许取消。

## v0.90.1 — 2026-12-29（已读报告不再重复亮绿点）

- 随服务端修复会话与工作区的未读绿点：已读报告不会因为刷新列表、写入元数据或重复收到轮次结束通知而再次标为未读。

## v0.90.0 — 2026-12-29（新会话默认值、抽屉分页与用量统计）

- 设置面板新增新会话默认模型与默认思考强度，可分别恢复为跟随 pi；输入栏临时选择优先，已有会话不变。
- 抽屉滚动自动加载工作区并移除「加载更早工作区」底栏；每个工作区按可调的最近活动时间与条数预览会话，可逐次展开更多。
- 用量统计面板把上下文合并为一行，新增工具调用/思考总次数与用户对话次数。
- 去掉分组条「隐藏未分组」功能键；修复搜索框占位符被截断。

## v0.89.0 — 2026-12-28（子代理引导、轮次用量与工作区偏好）

- 子代理详情按每个任务的状态显示能否引导，支持切换同级任务。连续点击只发送一次，失败保留输入，返回父会话后保留草稿。命令列表缓存最多 5 分钟，切会话时刷新。
- 用量可按轮次和单次请求查看；回退或中断后刷新上下文。复制会话索引只保留恢复命令和最多 18 字节的标题摘要。
- 抽屉可隐藏未分组工作区。存储空间不足时优先腾出可重建的历史缓存来保存分组偏好。新草稿标题显示工作区名，紧凑顶栏为正文留出更多空间。

## v0.88.0 — 2026-12-28（模型/档位恢复与顶栏运行状态优化）

- 已存在会话恢复时模型与推理档位选择器展示上一轮实际生效值，不再落到「默认」第一行；列表晚到或模型不在可选列表时正确补项。
- 顶栏标题改为首次用户侧发言摘要，去掉工作路径小字；副标题只展示模型、思考档位和运行状态。
- 顶栏运行态点真实反映当前会话（未运行/不活跃为灰点，生成中才是绿点）；连接状态点移到右侧细环；「未运行」不再占用底部提示行。

## v0.87.9 — 2026-12-28（模型/推理选择器显示实际默认值、收成图标按钮）

- 「默认」模型项与顶栏展示带上实际默认模型（默认（provider/id）），图标 title/aria-label 同步报出当前选择。
- 推理强度支持显式「默认（当前默认档位）」选项并显示默认档位；新草稿选择的档位在首次建会话时应用，切到默认项即回全局默认。
- 浏览器直连下模型和强度选择器收成 34px（窄屏 30px）图标按钮，薄壳面板布局保持不变。

## v0.87.8 — 2026-12-28（F5 后保持分组选中）

- 新建分组自动切到的新组 tab 与手动点的自定义分组 tab 均写入本地偏好（`pihub.activeWorkspaceGroupTab`），F5 重载后继续选中该组，不再回到「未分组」；失效/已删分组 tab 自动回落默认。
- 显式刷新按钮仍复位到默认 tab（既有行为不变）。

## v0.87.7 — 2026-12-28（回退编辑模型选择、会话状态与界面改进）

- 回退编辑会话时，主动切换的模型会随当前视图保存并在切走时清除；发送前等待模型切换与 `/tree` 完成并复核，失败保留草稿不误投。
- 修复过期模型回包覆盖新视图、后端同名模型误显示与模型选择器收起等交互；同步会话界面与索引改进、思考档位展示及中英文字段。

## v0.87.6 — 2026-12-28（随 server 同版：恢复 CLI 升级后的自动重启）

- 本版只修复服务端命令行升级流程，网页业务代码和协议不变。

## v0.87.5 — 2026-12-28（随 server 同版：恢复子代理徽标、面板与只读子会话）

- 恢复顶栏右上角本会话子代理徽标（累计/活跃计数）与清单面板：显示 label、状态、agent、时长、工具次数、轮次与失败原因；点条目进入只读子会话页，支持同级切换、复制全文/回到底部与按能力位开关的 steer 输入。
- 恢复窄屏/薄壳 `+` 面板的「子代理」入口和返回键逐级关闭子代理层；样式、i18n 中英文键与跨端白名单同步恢复。

## v0.87.4 — 2026-12-28（随 server 同版：分组切换与首发模型修复）

- 修复分组栏抢走标签点击的问题。切回「未分组」后可再点选新建分组，拖拽和长按保留原先的选中组。
- 新草稿按工作区区分模型选择，首次发送携带所选模型；已有会话发送前等待模型切换完成，切换失败保留草稿不误发。

## v0.87.3 — 2026-12-28（随 server 同版：异步派单后保留父会话）

- 复用已有「待唤醒」状态显示等待后台任务结果的父会话。此次只修复服务端判活，网页业务代码与协议不变。

## v0.87.2 — 2026-12-28（随 server 同版：会话与输入边界修复）

- 发送消息或斜杠命令前，等待命令表后复核会话和草稿键；切换目标后保留草稿，不误发到新会话。
- 上翻历史和跳到最早共用请求归属检查，切走再切回也不会让过期响应写缓存、重开会话或释放新请求的加载锁。
- 单条编辑和撤回优先按队列项 ID 请求，无 ID 时兼容旧下标。编辑只从操作前的快照恢复原文及文档，保留当前草稿，不覆盖已切换到的会话。
- 输入框先识别输入法组合态和键码 229，选词时不拦截回车、补全键或 Alt+↑；普通 Enter 发送、Shift+Enter 换行不变。

## v0.87.1 — 2026-12-28（随 server 同版：P1 边界收口 + 窄令牌通用会话面修复）

> `protocolVersion` 仍 1；与 `pi-hub-server@0.87.1` 同仓同版发布（C6 对齐）；web 业务代码无变化。

- 本版无 web 业务改动：随 server 0.87.1 同步版本号（契约/生成物未变，`dist/` 无需重建）。
- 边界文档与通用命令桥回归测试同步见根 `CHANGELOG.md`；`GET /v1/plugins` 只读清单口径不变。

## v0.87.0 — 2026-12-27（随 server 同版：移除 per-plugin GUI + mobile-menu-r1 A）

> `protocolVersion` 仍 1；与 `pi-hub-server@0.87.0` 同仓同版发布（C6 对齐）。

- 移除 per-plugin GUI：boot 面板、sudo bridge 弹窗、子代理面板、plugin-admin 写 UI 与对应 i18n 键；通用 `ui_request`（含 masked/sensitive 密码框与薄壳 FLAG_SECURE）/`ui_notify`/斜杠命令面保留。
- mobile-menu-r1 A：会话 ⋯ 菜单收敛（压缩二次确认单入口）、消息右键复制为新分支/回退到此处/分享选择此轮等、删除独立 rewind-picker/entries-view、薄壳选择文本弹窗。
- `check-i18n` 共享白名单清空，公共键夹具瘦身；`scripts/check-protocol.mjs` 增 web 退场端点 WARN 白名单。
- `dist/` 已重建。

## v0.86.0 — 2026-12-27（随 server 同版：live-relay 吸收进 hub；web 业务无变更）

> `protocolVersion` 仍 1；与 `pi-hub-server@0.86.0` 同仓同版发布（C6 对齐）。

- 本版 web 业务代码无变化；简单搜索口径沿用 0.85.6（仅会话名 + 工作区名称），仅同步跨端夹具 `search-path.json` 的 3 条旧期望。
## v0.85.6 — 2026-12-27（UI 精简/分组拖拽/状态点左移 + 简单搜索收窄 + 高级正文搜索面板）

> `protocolVersion` 仍 1；`dist/` 已重建。

- 新建会话/新建分组图标化，选择面板统一为共享弹层（已有工作区 + 磁盘目录去重合并）；分组标签支持拖拽排序，右键菜单移除上移/下移；顶栏连接/活跃状态点移到左侧会话标题旁。
- 侧边栏简单搜索只搜工作区名称 + 会话标题，命中文本加粗，搜索态收起副行预览。
- 新增高级正文搜索面板（`search-advanced.js`/`search-hits.js`/`search-highlight.js`）：scope 表单（title/text/thinking/tool，默认 title+text）、正文/标题片段高亮、加载更多、`truncated`/`skippedLarge` 诚实提示、点击结果经 `history?around=` 定位。
- i18n 新增 `i18n/search.{zh-CN,en}.js`（两表同键）；新增 `test/web-search-hits.mjs` 并接入 gate。

## v0.85.5 — 2026-12-27（子代理状态口径 / 交互抽屉排序冻结 / 文件夹统一选择弹层）

> `protocolVersion` 仍 1；`dist/` 已重建。

- 子代理状态徽标复用主会话 `sessionBadgeText` 口径（`subagentStatusView`），去掉 alive 绿点。
- 新增 `drawer-order.js` 冻结交互档抽屉排序，仅在分组/展开/排序档切换时重排。
- 文件夹选择统一为共享弹层（`cwd-picker.js`/`group-dir-picker.js`），打钩即选、去重路径。

## v0.85.4 — 2026-12-27（斜杠发送计划 `planSlashSend` + `ui_notify` 通用处理）

> `protocolVersion` 仍 1；`dist/` 已重建。

- `composer.js`/`model-update.js`/`model.js`/`app.js`：新增 `planSlashSend` 统一四类斜杠分流 + 候选降级/透传；`applyUiNotify` 五类通知通用处理不阻断。
- 新增 `test/web-slash.mjs` 与 `test/web-model.mjs` 表驱动正阴控断言。

## v0.85.3 — 2026-12-27（薄壳作用域 #ctx-menu 禁原生选词）

> `protocolVersion` 仍 1；`dist/` 已重建。

- `style.css`：`html.pihub-shell .ctx-menu, .ctx-menu *` 禁系统选词与 touch-callout，避免消息长按菜单项被 WebView 原生选词条覆盖。

## v0.85.2 — 2026-12-27（点锚定浮层定位/ApiError 导入/用户气泡对比度）

> `protocolVersion` 仍 1；`dist/` 已重建。

- `anchored-popup.js#positionPopup` 修复点锚点提前返回未写回 `left/top`（消息长按/右键菜单恒 `-9999px`）；`composer.js` 导入 `ApiError`（`net.js` 导出）；薄壳 Light 用户气泡显式浅色正文。

## v0.85.1 — 2026-12-27（T14 真机第三轮修复：返回逐级/消息长按/Light 掩码卡）

> `protocolVersion` 仍 1；`dist/` 已重建。

- **返回逐级**：`platform-shell.js#shellBindBack` 绑定 `PiHubShell.onBack`（含 shim 晚注入竞态）；`shell-mobile.js#handleShellBack` 按锚定浮层 → ＋面板 → 子代理层 → 多选 → 窄屏抽屉逐级关闭，弹层层交回既有 history/popstate。
- **消息长按**：`html.pihub-shell` 作用域禁 `.msg`/`.session-item` 原生选词与 touch-callout，避免 WebView 系统选词接管自定义长按菜单（行内编辑输入框保留可选字；桌面划词/右键不变）。
- **Light 主题 masked 卡片**：`.ui-request` 标题/倒计时显式浅色，修复深色卡片上不可读。

## v0.85.0 — 2026-12-27（T9 `ui_request` 掩码输入框 + 分组 chip 去 ⋯；契约锁 protocol 1.22.0）

> `protocolVersion` 仍 1；`dist/` 已重建。

- **`ui_request` 掩码输入**：`packages/web/ui-request.js` 在 `input` 且 `masked:true`/`sensitive:true` 时渲染 `type=password` 密码框（`autocomplete=new-password`、不回显），缺省仍 `type=text`；事件字段仅透传标志。
- **去除分组 chip `⋯`**：`drawer.js` 不再渲染选中分组 chip 的 `⋯`，`group-dialog.js` 移除对应点击处理，`style.css` 清理 `.group-tab-more`；分组管理仍走右键/长按。
- **协议生成物**：`protocol.generated.js`/`protocol.lock.json` 同步 `@pi-hub/protocol` 1.22.0（`ui_request` masked/sensitive + `plugins_unavailable` 错误码 + sudo bridge legacy 标注）。
- **测试**：新增 `test/ui-request-masked.mjs`；`test/web-group-menu.mjs`/`test/web-render.mjs` 断言同步去 `⋯`。

## v0.84.0 — 2026-12-27（T14 移动端仿原生排版细化 + 会话导出格式选择 + 会话索引复制瘦身；契约锁 protocol 1.21.0）

> `protocolVersion` 仍 1；`dist/` 已重建。

- **T14 薄壳移动端排版**：`html.pihub-shell` 作用域顶栏（居中标题/状态、压缩/连接点/⋯/自动朗读/＋）、抽屉顶栏（π+Pi+状态点、⋮设置、滚动收起/上滑唤回）、圆角输入条 + ＋面板（用量/子代理/插件/自动朗读，点外收起）；交互在 `shell-mobile.js`，浏览器窄屏旧布局不变。
- **会话导出格式选择**：`actions.js` ⋮「导出 / 分享…」改为先弹格式菜单（`export-menu.js`：HTML 网页 / Markdown（含工具）/ 纯文本（不含工具）），按所选格式调 `POST /v1/sessions/:id/export` 后分享或下载。
- **会话索引复制瘦身**：`actions.js#copySessionInfo` 只拉 `/state` 补标题/cwd，不再拉 `/stats`；`model-format.js#sessionResumeInfoText` 只输出 `To resume this session:` + `pi --session <id>` + `title` + `cwd`（去掉重复 id、file、messages、model、updated 等冗余字段）；删除 `sessionAgeLabel`。
- **协议生成物**：`protocol.generated.js`/`protocol.lock.json` 同步 `@pi-hub/protocol` 1.21.0（boot/handoff 端点 legacy 标注 + `session-export` 可选 `format` 字段）。
- **测试**：`test/web-model.mjs` / `test/web-ui.mjs` 同步简化后的文本与调用断言及阴控。

## v0.83.0 — 2026-12-26（并入 server 同仓同版本号发布；无功能性 web 源码改动）

> 契约锁不变（protocol 1.20.0，protocolVersion 仍 1）；`dist/` 沿用 v0.82.0 源码构建产物。

- 源码位置迁入 `pi-hub-server/packages/web/`，随 `pi-hub-server@0.83.0` 同版本号发布（`packages/web/dist` 打进 server tarball，不再发独立 npm `pi-hub-web`）；本版 web 源码/样式/i18n 与 v0.82.0 一致。

## v0.82.0 — 2026-12-25（刷新语义升级为全量同步 + 设置面板加宽与统一折叠层级 + boot 校验文案对齐）

> 契约锁不变（protocol 1.20.0，protocolVersion 仍 1）；`dist/` 已重建。

- **显式刷新语义改为“全量同步”**：⟳ 不再只是刷新会话列表——先按 F5 首屏同口径重读本地偏好/索引（折叠组/排序/交互序/固定/分组）并复位分组 tab 过滤（`session-prefs.js#resyncDrawerLocalState`），再 `loadSessions()` 重拉会话/工作区/live 快照；当前会话开着时补刷统计与刻度；成功 toast 改为「已同步会话与工作区」，失败文案改「同步失败」。修复在自定义分组 tab 下 TUI 新开会话点刷新看不到（F5 却可见）的问题。
- **设置面板加宽 + 统一收起/展开与层级缩进**：`.settings-card` 桌面宽度由 460px 放宽到 720px（小屏仍受 `100vw - 24px` 约束）；设置面板全部静态分组改用原生 `<details class="settings-section" open>` + `<summary>` + `.settings-section-body`（分组体左缩进与左侧引导线），插件列表与「关于 → 更新日志」嵌套折叠同样复用该结构；动态设置分组（`panels.js#settingsGroup`）与插件渲染（`plugin-admin.js`）接入同一结构。
- **boot 校验文案对齐**：开机名单说明与校验器错误文案改为「hub 本地纯解析校验（`PI_HUB_BOOT_VALIDATE_BIN` 可换外部校验器）」，不再提已删除的 `taskboard boot --validate`。
- **测试/门**：`test/web-ui.mjs` 新增刷新接线与设置面板结构不变量；`web-recent-activity` 补刷新全量同步断言；`web-modules`/`web-render`/`check-reuse`/`check-i18n` 等全绿。

## v0.81.0 — 2026-12-25（分组/新建入口重设计 + 已迁移工作区清理 + 状态标签去重 + markdown 列表修复）

> 契约锁不变（protocol 1.20.0，protocolVersion 仍 1）；`dist/` 已重建。

- **删除工作区确认文案去矛盾**：明确“这些会话的记录文件会一并删除且不可恢复；工作区目录及其中的其它文件不会被删除”，失败/完成 toast 同步口径。
- **Markdown 列表修复**：有序/无序列表支持缩进嵌套；有序列表保留源起始序号与跳号（`<ol start>` / `<li value>`），空行后同层同类合并，不再出现每个小标题序数全是 1。
- **刷新对账 + 已迁移/占位工作区**：显式刷新对账会话窗口（保留有效旧页、移除已迁移/过期占位行）并更新工作区状态；抽屉新增「已迁移 / 占位工作区」折叠段（已迁移/占位/当前徽标），支持单条「清理占位」与「清理全部占位符」（仅清客户端索引/占位引用，不删会话或磁盘文件）。
- **状态标签语义统一**：会话行/活跃清单 live-idle 由「运行中」改为「空闲」；「生成中」专指 active/streaming；保留待唤醒/不活跃/排队中；工具卡「运行中…」改「执行中…」；ops「工作中」改「生成中」。
- **抽屉分组/新建入口重设计（web-group-ux-r2 D1–D9）**：新建会话单按钮（上下文直建，无上下文才展开表单）；分组 tab 虚拟项统一「未分组」；选中自定义组 chip 右侧 `⋯` 管理入口（不切 tab，右键/长按保留）；新建分组文字 chip「＋ 新建分组」；工作区 ⋮ 加「移出分组」直达项；无分组不显示额外占位。
- **补齐加入现有分组能力**：分组菜单「添加工作区…」已有工作区多选弹层；工作区「移动到分组…」首项未分组、末项「＋ 新建分组并移入…」；新建分组弹层增加已有工作区多选（与目录浏览可叠加）；空分组引导卡 +「添加工作区」CTA 并修复空态判据；新增批量纯函数 `workspace-groups.js#moveWorkspacesToGroup`。
- **测试/门**：新增/更新 `web-model`/`web-ui`/`web-render`/`web-group-menu`/`web-workspace-groups`/`web-recent-activity`/`web-live-status`/`markdown`/`web-modules` 等断言；`check-i18n --web --strict-zero`、`build --check`、cross-platform spec/parity 全绿。

## v0.80.1 — 2026-12-25（subagent acceptance-report 元数据块隐藏 + 模块行数门收尾）

> 契约锁不变（protocol 1.20.0，protocolVersion 仍 1）；`dist/` 已重建。

- **隐藏 subagent acceptance-report 元数据块**：`markdown.js` 识别并整块隐藏给父会话流水线看的结构化报告块（正文前后原样保留、复制按钮/标题不出现）。兼容多种非规范形态：```acceptance-report 围栏（大小写/首尾空白/`~` 围栏）、无语言围栏（首行 `acceptance-report`）、```json 围栏里的整份报告、以及完全无围栏的 `{...}`/`{{...}}` 裸 JSON 与 `acceptanceReport` 包装键；判据只认整份报告（`criteriaSatisfied` + 至少一个报告字段），正文提及字段或普通 JSON 不误伤。
- **模块行数门收尾（≤800）**：`state.js` 中与 `echo.js` 逐字重复的 `queuedEchoIndex` 改为 import 复用（806 → 794 行），`sessions.js` 压缩 `link()` 解构声明（801 → 790 行）；`WEB_MULTI_WHITELIST` 的 W9 待收口项随之移入唯一符号表。`test/web-modules.mjs` 接入 `pi-hub-server/scripts/gate.sh --fast`。
- **测试/门**：`test/markdown.mjs` 新增 14 条 acceptance-report 正/阴控用例与 `--selftest` 7 组阴对；`web-modules`、`web-model`、`web-ui`、`build --check`、`gate.sh --fast`、cross-platform spec/parity 全绿。

## v0.80.0 — 2026-12-25（abort 清空暂存队列修复 + 受保护路径文案去误导；protocol 1.20.0）

> 契约锁 protocol 1.20.0（additive，protocolVersion 仍 1）；`dist/` 已重建。

- **abort 清空暂存队列修复（用户报障 B-35 回归）**：`stop()` 在 await `POST /queue/clear` 之前先拍排队快照（`steering`/`followUp` 浅拷贝）——clear 的权威空队列帧（SSE，先于 HTTP 响应到达）会先把 `state.queue` 清空，旧写法在 await 后读 `state.queue` 让 `abortPlan` 看到空队列（count=0），暂存排队文本不回填而丢失。两种先后时序均验证。
- **`attachment.protectedPath` 文案去误导**：`path_not_allowed`（服务端敏感清单：`CONFIG_DIR`/`AGENT_DIR` 非 `state` 等）只说明「网页端无法预览或下载」，不再附带「运行 `pi-hub web` 重新授权」的误导指引（该指引仅对 `attachment.needToken` 有效）；中英文键表同步。
- **文档/路径迁移**：内部计划路径 `.pi/plans/` → `plans/`；README 安装口径改为 `@latest`（默认随 `pi-hub-server` 安装，仅外部反代/容器挂载时才单独装）。
- **协议同步**：`protocol.lock.json` 同步 `packageVersion` 1.20.0（契约 sha 与生成物不变）。
- **测试/门**：`test/web-model.mjs`（B-35 stop 时序回归 + `--selftest` 阴控）、`test/web-ui.mjs`（R2 403 文案分口径门 + 阴控）、`test/web-render.mjs`、`build --check`、`plans/cross-platform/gate.sh --lane spec/parity` 全绿。

## v0.79.0 — 2026-12-24（审计批次 + 多端适配 + 回退保真；protocol 1.19.0）

> 契约锁 protocol 1.19.0（additive，protocolVersion 仍 1）；`dist/` 已重建。

- **回退保真**：`peekState` 新增 `attachReadOnly`（仅 `!live && viewer.alive && viewer.mode === "owner"`），回退选择器 `isReadOnly()` 改读 `attachReadOnly` 不再读 `peeking`；idle 与 viewer 会话允许回退，只有桌面 owner attach 预拦；默认补齐 `bashExecution`/`compaction`/`branchSummary`/`systemEntry` 点位与预览字段，新增「显示全部条目」开关（`includeAllEntries`）才列 `label`/`modelChange`/`thinkingLevelChange`/`contextEdit`/`custom`/`sessionInfo`；`usage` 与未知类型永不列；`custom_message` 文案改用 `rewind.pickerKindCustomMessage`（注入消息），`pickerKindCustom` 改绑 custom 条目，新增 11 键共 46 键。
- **多端适配 r1**：开机名单复用共享目录选择器（原生 `datetime-local`、原生 checkbox、取消/Esc 还焦点）；剪贴板统一 `clipboard.js`；`modal-focus.js` 弹层聚焦/还焦点与 Esc 叠层先关上层；toast aria；设置 chip 不再重拉 update/health。
- **汇报正文重复修复（P1-2）**：`blockIndex` 解析不再把 null 当 0 块，缺下标重放帧按 `*_end` 分段归位；历史重拉按 key/entryId/内容签名去重，首连回放断线重连走回放缓冲；修复同轮正文重复两遍。
- **搜索/排序修复**：搜索与抽屉过滤已不存在工作区并剥附件尾注；持久化交互排序与旧键迁移，首屏不再退化成 path 序。
- **弹层与平台底座**：14 弹层接入 modal 单入口与 pushState/popstate 返回栈；4 弹层迁原生 `dialog` + inert/focus trap；`anchored-popup` Popover 回退；扩展 UI 请求状态机（超时/去重/队首）；剪贴板/宿主目录浏览器底层复用；平台 locale/share/observe/sw 适配层。
- **协议客户端与能力协商**：消费 `health.capabilities` 三态门控全局流并保留快照轮询兑底；capabilities/version 协商 + retryable 重试 + 幂等键 + digest 重拉；协议生成物/lock 同步 1.19.0。
- **草稿与 sudo bridge**：编辑草稿本地持久化（message/rewind 编辑恢复）；sudo bridge 掩码审批 UI（密码框/去重/resolved/TTL）；`actions` 走 platform-share/confirmDialog/promptDialog。
- **胶囊滚轮修复**：jump-row 行容器 wheel 委托转发滚轮到正文，支持 deltaMode 0/1/2，不破坏点击/焦点/显隐。
- **测试/门**：`web-rewind`/`web-ui`/`web-model`/`web-render`（新增 RW7 场景与 D3′⑤ 滚轮场景）、`web-modules`、`web-protocol-client`、`web-draft-edits`、`web-platform-cleanup`、`web-modal-history`、`web-framework-adapt`、`build --check`、`check-i18n --web --strict-zero`、cross-platform spec/parity 全绿。

## v0.78.0 — 2026-12-23（会话索引复制/子代理归属/绿点回归修复/附件预览侧栏；protocol 1.18.0）

> 契约锁升级 `pi-hub-protocol@1.18.0`（additive，protocolVersion 仍 1）；`dist/` 已按干净 HEAD 重建。

- **会话索引快捷复制**：顶栏 ⋯ 与会话行 ⋮ 均新增「复制会话索引信息」（resume 命令、实际 jsonl 路径、消息数、年龄、标题/cwd/model）；年龄优先文件 mtime（缺回落 lastActivity），对齐 pi TUI 列表口径。
- **同轮恢复终止提示**：同轮中途 error 后又被接上时，终止提示收进过程组，不单独占行；历史/实时空正文 error 仍显示原文。
- **继承子代理归属门**：`GET /v1/subagents` 消费 `steerable`/`ownerSessionId`，交接前旧会话 run 禁用 steer 并提示；`409 not_steerable` 本地化。
- **绿点回归修复**：`patchRowLive` 仅忙态/收口时接受 live 帧 `updatedAt`，`markRead` 加时钟钳制；已读会话移开焦点后不再被只读 RPC/lease 刷新复亮。
- **附件预览侧栏**：支持复制路径/内容、Ctrl+A、保存到本地，切会话自动收起。
- **测试/门**：`web-model` / `web-ui` / `web-live-status` / `web-recent-activity` / `web-subagent` / `web-attachments-cross`、`build --check`、`check-i18n --web --strict-zero`、`cross-platform spec`、server `gate.sh --fast` 全绿。

## v0.77.0 — 2026-12-23（最近活跃排序仅按绿色正式汇报提升 + 刷新索引对账；设置页插件管理与模型网关分类）

> 契约锁升级 `pi-hub-protocol@1.17.0`（additive，protocolVersion 仍 1）；`dist/` 已按干净 HEAD 重建。

- **最近活跃排序提交式提升**：仅当 agent 完成一轮并出现侧边栏绿色正式汇报标记时，才刷新排序并把会话/所属工作区提到前面；工具调用、流式中间进度、完成但无绿点（已读/error/aborted/非最新/当前会话）不触发重排；`interaction`/`size` 两种排序不变。
- **刷新按钮索引对账**：刷新时按当前排序方式重算工作区，并结合主机隔离剔除已不存在/属于其他主机的目录索引；增加服务端工作区表可信守卫（请求失败或旧服务端 `supported:false` 时一条索引都不删，仅做非破坏性排序状态更新）。
- **设置分类插件管理面板**：新增设置页主机插件搜索/安装/删除面板（`plugin-admin.js` / `model-plugins.js` 与双表 i18n）及模型网关分类入口。
- **测试/门**：`web-recent-activity`（28 条，含正/阴控）、`web-model`、`web-ui`、`web-live-status`、`web-attachments-cross`、`web-group-menu`、`build --check`、`check-i18n`、cross-platform spec 全绿。

## v0.76.0 — 2026-12-22（新建会话 cwd 标签栏布局 + 联想去重/相对展示 + 焦点移出折叠）

> 契约锁不变（protocol 1.16.0）；`dist/` 已重建。

- **cwd 标签栏布局**： 「选择文件夹」按钮移到「工作区 cwd」标签同一横栏右对齐，路径输入框独占整行宽度。
- **目录联想去重与相对展示**： 已有工作区与当前目录列举的子目录按归一化路径去重归并（同一路径只留一条并带「已有工作区」tag）；两类候选统一相对当前列举目录展示下级路径，不再从根目录 `/` 开头（纯函数落 `workspaces.js#cwdSuggestionLabel` / `#mergeCwdSuggestions`）。
- **焦点移出自动折叠**： 点击或焦点移到「新建会话」开关、展开表单及其文件夹选择器之外时自动收起展开项；同表单内输入与选择文件夹模态内操作不误折叠。
- **测试/门**： `web-cwd-picker`（B0/S2b/S6/B1/B2/C1–C4）、`web-ui`、`web-new-session`、`web-modules`、`web-render`、`check-i18n --web --strict-zero`、`check-behavior-intents`、`check-ui-intents`、cross-platform `spec` 全绿。

## v0.75.0 — 2026-12-22（新建会话 cwd 修复 + 分组气泡菜单/内联重命名 + boot 名单结构化）

> 契约锁不变（protocol 1.16.0）；`dist/` 已重建。

- **新建会话 cwd 修复**：发送新建会话优先从本标签页草稿键 `n:<cwd>` 还原工作区（`compose.draftCwdOfKey`），不再依赖可能写失败/被其它标签页覆盖的 localStorage `pihub.cwd`；顶栏/侧栏 ＋ 与新建表单默认工作区同口径。
- **分组交互统一（R1）**：新建分组弹层只保留新建表单；已有分组气泡右键/长按（≥400ms）弹锚定菜单（重命名/上移/下移/删除，首末项边界禁用），重命名改为气泡内联输入（Enter/失焦提交、Esc 取消）。
- **开机名单结构化（R4）**：列表改为勾选式项目单元 + `@at` 时间输入；别名表别名名文本输入 + 只读路径展示 + 文件夹选择器（`/v1/workspace?path=&list=1`）写回；原注释/保留行原样写回；保存/试算仍走现有端点。
- **测试/门**：`build --check`、`check-i18n --web --strict-zero`、server `gate.sh --fast`、`web-group-menu(+selftest)`、`web-boot-panel(+selftest)`、`web-new-session --expect-fixed` 全绿。

## v0.74.0 — 2026-12-22（模型与网关配置面板 + 新建会话顶部显示当前工作区名）

> 契约锁升级 `pi-hub-protocol@1.16.0`（additive）；`dist/` 已重建。

- **模型与网关配置面板**：主机设置新增原生 pi `models.json`/`auth.json`/`settings.json` 摘要与网关 URL/key 配置（`model-pi-config.js` DOM-free 纯函数 + `pi-config-panel.js` + `i18n/pi-config.*`）；key 不回显不持久化，留空保持/显式清除，支持新建 `custom.*` provider；OAuth 仅信息占位。
- **新建会话标题**：顶部标题显示当前工作区名称（悬停 title 保留完整 cwd），不再固定占位 `pi hub`。


## v0.73.0 — 2026-12-22（boot-GUI 面板 + 运维/附件授权对齐 + 意外终止 + entryId 即时编辑/回退 + B-37 摘录分享卡片）

> 契约锁升级 `pi-hub-protocol@1.15.0`（additive）；`dist/` 已重建。

- **boot-GUI 面板**：新增 `boot-panel.js` 与 `i18n/boot-gui.{zh-CN,en}.js`，设置页编辑 `boot-list.txt` / `aliases` 与保存/试算，工作区 `INBOX.md` 编辑与 mtime/已消费提示；校验结果全部来自 plugin `taskboard boot --validate --json`（不可用时诚实提示）。
- **运维与附件授权**：本机回环 web cookie 默认 operator 的同时保持 CSRF/非回环 viewer 403/revokedAt 优先；operator 文件读取受控根 + 敏感路径 denylist；非 operator 403 文案指引 `pi-hub web` 一次性码授权。
- **意外终止展示**：SSE/历史 `errorMessage` 空正文终态行 `msg-termination`（纯 textContent + i18n `termination` 片段），空正文不丢不伪装正常回复。
- **user_message entryId**：写入服务端 `entryId` 并按需对账旧服务端；流式中编辑/回退先 `POST abort` 等 settled 再 `/tree`/prompt（D1），队列不伪造 entryId。
- **B-37 摘录分享卡片**：会话内选区浮条 + `model-share-card.js` 统一模型/排版常量（1200 字截断、深色引用卡片）+ `share-card.js` Canvas PNG 预览/下载/分享；`i18n/share-card.{zh-CN,en}.js` 11 键与安卓同值；新增 `share-card-render` 等正/阴控。
- **测试/门**：`build --check`、`check-i18n --web --strict-zero`、server `gate.sh --fast`、cross parity/spec 全绿；server 侧 web-render/web-ui/web-model/自测正阴控全绿。


> 一个 tag = 一个可安装版本；`v*` tag 触发 CI `npm pack` 并把 `dist/` 挂到 GitHub Release
> （资产名 `pi-hub-web-<version>.tgz`）。`package.json` 的 `version` 是唯一真源；`piHub.protocolVersion`
> 声明本包认哪一代线缆形状（当前 1）。发版顺序：**先改 version，再打同名 tag**；npm 发布人工走 `npm-pub publish`。


## v0.72.1 — 2026-12-21（运维授权文案对齐：`pi-hub web` 一次性码兑换即完成一次授权）

> 契约锁不变（protocol 1.14.0）；`dist/` 已重建。

- **授权引导文案**：`settings.operatorRequiredHint` / `workspaces.markInactiveNeedOperator` / `sessionMenu.reclaimNeedOperator` / `settings.liveMenuReclaimNeedOperator` / `ops.needAuth` / `error.operator_required` 双表改为提示「在主机运行 `pi-hub web` 重新打开浏览器完成一次授权」，不再说「后续版本提供」。


## v0.72.0 — 2026-12-21（分享 Markdown 对齐安卓：标题清洗 + 工具摘要；README 精简）

> 契约锁不变（protocol 1.14.0）；`dist/` 已重建。

- **分享文本同步**：`selection-model.js` 新增 `shareHeadingTitle`（取首行/去前导 `#`）与 `shareToolSummary`（args 首行折叠/80 字符截断+`…`）；`shareLineFor`/`shareLinesForRawMessage`/`shareLinesForItem` 透传工具参数并输出 `- 工具: {name} — {summary}`（无 args 回落旧格式）；`buildTurnShareMarkdown` 标题不再叠 `# #`。
- **i18n**：zh-CN/en 同增 `selection.shareLineToolSummary`（保持 800 行门）。
- **测试/门**：`web-model`/`web-ui` 增正控与阴控；`web-modules`/`check-i18n --web --strict-zero`/`build --check` 全绿；README 精简去过期键数。

## v0.71.0 — 2026-12-21（折叠气泡栏修复 + 拖拽/多选附件意图 + 思考/工具/系统通知回到此处 + 文件 chip 鉴权链路 + 单一生成中）

> 契约锁不变（protocol 1.14.0）；`dist/` 已重建。

- **折叠侧栏分组气泡栏**：桌面折叠态隐藏 `.group-tabs`/`.session-selection-bar`，修复分组 chip 泄露到底部。
- **拖拽附件**：全页面拖入文件高亮提示、拦截浏览器默认打开、目录忽略提示，图片/文档按序入列（`drop-zone.js`/`attach-intake.js`）。
- **附件多选 B-36**：`#doc-input multiple`、`model-attachments.js#planAttachmentAdds` 统一约束（顺序/部分失败不连坐/首错 key），`composer.js` addImages/addDocs 接线。
- **回到此处**：思考块/工具调用块右键与 400ms 长按 + 系统通知/`custom_message` 入口；landing 按 pi 原生（user/系统通知/custom_message=before，assistant/tool=at），缺 entryId 诚实提示。
- **文件 chip 鉴权链路**：file chip 点击走已鉴权预览面板（不裸导航 403）；403 按 error.code 区分 `protectedPath` 与 `needToken`。
- **生成中文案**：去掉「等待首个输出」，统一单态 `ui.generating`（生成中…/Generating…）。
- **测试/门**：web-model/web-ui/web-rewind/web-attachments-cross/web-render（含 SIDEBAR/DROP/RW/F-6）/web-modules/build --check/check-i18n --strict-zero 全绿。

## v0.70.0 — 2026-12-21（附件跨端可见：attachments 渲染/回显/编辑回退；契约锁 1.14.0）

> 契约锁同步 `pi-hub-protocol@1.14.0`（attachments additive）；`dist/` 已重建。

- **历史/SSE 附件渲染**：`model-blocks.js` 保留 user 消息 `attachments`（正文 text 不变，纯图空 text 消息保留 item）；`app.js` 在 `user_message` 帧带 attachments 时挂入 item，echo 确认非空替换本地附件、为空保留本地（不双气泡）。
- **乐观气泡与合并去重**：`composer.js` 发送瞬间带本地 image dataURL 与 doc path；`attachments.js#syncUserAttachments` 合并结构化 attachments 与旧 `[附件] path` 尾注按 path 去重、`type=image` 优先判图、本地预览/服务端 path 切换复用既有卡片与查看器。
- **编辑/重发**：`inline-edit.js` 附件来源合并结构化+尾注；结构化 image 仅 path 时以 `[附件] path` 尾注回发（不重新内联视觉图片、不把机器尾注写进 textarea）。
- **测试**：新增 `test/web-attachments-cross.mjs`（36 条正控 + 5 个变异阴控）；web-model/web-compose/web-echo/web-rewind/web-modules 全绿。

## v0.69.1 — 2026-12-21（P2 收尾：每轮操作行拆出 turn-actions.js）

> 行为零变化；契约锁不变（protocol 1.13.0）；`dist/` 已重建（96 files）。

- **P2-4 模块瘦身**：`messages.js`（799/800 余量耗尽）每轮回答末尾操作行 `turnActionDefs`/`syncTurnActions` 原样搬到新模块 `turn-actions.js`；`messages.js` 转出 `syncTurnActions` 保持原导入面（`scroll-prepend.js` / `app.js` / 测试不变），`web-modules` 循环/孤儿/行数门全绿（messages=724 / turn-actions=94）。
- **P2-2/P2-3 规范与阴控**：SPEC X50 anchor 同步到 `turn-actions.js`；`web-render --selftest` 新增 N4 坏 root（提交后不写 localWorkspaces）并把 N5 三个坏 root 指到 `turn-actions.js`；X51 登记客户端 warning 仅 `at` 落点口径。

## v0.69.0 — 2026-12-21（N6 任意点位回退 + N4 分组多选目录 + N5 动作 icon 化 + 用量饼图 + 双端对齐 w1/w2/w0；契约锁 1.13.0）

> 契约锁同步 `pi-hub-protocol@1.13.0`（sudo-bridge Lane2 additive + session-entries summary 文案）；web 未消费 bridge 事件/端点（Lane3 另做）；`dist/` 已重建。

- **N6 回退到任意点位（rewind-any-point-r1 web-rewind-any）**：新增纯模块 `rewind-points.js`（`rewindPoints`/`rewindConfirmPlan`/`rewindCommandText`，分类 user/system/assistant/interrupted/toolResult/customMessage，landing before/at，旧分支开关，dangling_tool_call warning，过滤记账/role=system）与 `rewind-picker.js`（`#rewind-picker` 弹层、当前 leaf/warning/旧分支、二次确认、复用 `rewindSessionAt` → 同会话 `/tree <entryId>`，不 fork）；入口为 ⋯ 菜单 `#btn-open-rewind-picker` 与 assistant/中断条右键/长按「回退到此处」直达；i18n 片段 `i18n/rewind.{zh-CN,en}.js` 冻结 35 键双端同值；旧行内编辑/显式分叉语义不变。
- **N4 新建分组直接多选目录添加分组工作区（user-todo-20261220-r2 n4-web）**：新增 `group-dialog.js`/`group-dir-picker.js`，建组弹层内嵌目录浏览器（多选累积/添加当前目录/移除/校验 `validateGroupDirs` 后写 `prefs.workspaces` 并切新组 tab）；i18n 12 键双端同值。
- **N5 每轮动作 icon 化 + 用户气泡按钮（n5-web）**：新增 `message-icons.js`（`TURN_ACTION_ICONS` 5 键同序 + `USER_TOOL_ICONS`），assistant 动作与用户气泡 ✎/回滚均用内联 SVG + aria-label（保留 ≥40px）；朗读/停止态与回滚 aria 口径；共享语义与 android 对齐（X24/X50）。
- **用量顶栏四等份饼图（usage-pie-r1）**：`#act-usage` 以 25/50/75/100% 基线点亮 4 扇区内联 SVG（`usagePieLitCount` 纯函数 + 正/阴控）。
- **双端对齐 w1/w2/w0（dual-client-align-r2）**：模型层拆出 `model-*.js` 叶子（actions/composer-panel/drafts/filelinks/firstrun/live/menu/plugins/search/settings/speech/status-view）+ 意图 B-10..B-23 行为与 i18n 60 新键对齐；`messages.js=799`、`i18n.zh-CN.js=799`、`i18n.en.js=800` 行额内。
- **测试/门**：`web-rewind` 120（+17 阴控）、`web-ui` 908（+1161 selftest）、`web-model` 656（+714）、`web-render` 197（含 RW1–RW5 真 DOM）、`web-workspace-groups` 47；`web-modules`/`check-i18n --web --strict-zero`/`--shared`/`build-web --check` 全绿。

## v0.68.1 — 2026-12-20（web 上翻靠近顶部加载更早不再抽搐/卡顿；契约锁 1.12.1）

> 契约零变更，`protocol.lock.json` 仍 `pi-hub-protocol@1.12.1`；`dist/` 已重建。

- **锚点采集时机（R-A）**：`loadOlderHistory` 改为 `await` 返回后、DOM 变更前采滚动锚（网络等待期间用户继续上滑不被拉回）；锚点解析按 `entryId → key → item 引用`，删除旧下标回退猜错（R-D）。
- **增量 prepend（R-B）**：新增 `scroll-prepend.js`/`history-paging.js`——只把去重后新增的旧页用 `renderItemsInto`+DocumentFragment prepend 到 `#messages` 头部，不再清空重画全部已加载消息；同步 `state.items/byKey/cardByCallId/progress.entryIndex`、`syncTurnActions`/`refreshRunFoldRow`/`drawProgress`。
- **自动触发闸（R-C）**：`shouldAutoLoadOlder` 移到 `model-view.js`，阈值 600→120、必须向上滚（`top < prev - 1`）、加载后冷却 400ms、scroll ~100ms 防抖；程序化滚动不再误触发；`OLDER_SCROLL_THRESHOLD_PX` 改为转出 `AUTO_LOAD_TOP_PX` 单源。
- **回归探针**：`web-render.mjs` 场景 P（T1 pullBack≤2px / T2 请求=1 无级联 / T3 节点保持 / T4 触发闸 / T5 S6 锚定回归 + selftest 阴控）；`web-model.mjs` 纯函数矩阵 + 阴控；`web-ui.mjs` 静态断言同步；`web-modules` 行额/无环保持；S6 冻结语义不变。

## v0.68.0 — 2026-12-20（N1 abort 后可编辑 + N2 四等份用量饼图 + N3 排队撤回不回填图片；契约锁 1.12.1）

> 契约零变更，`protocol.lock.json` 仍 `pi-hub-protocol@1.12.1`；`dist/` 已重建。

- **N1 abort 后无需刷新即可编辑（user-todo-20261220 lane a）**：实时 `user_message` 帧不带 entryId，新增 `rewind-pending.js#planLiveEntryIds` 与 `actions.reconcileLiveEntryIds()`——`settled` 收口（含 abort）主动拉 `/history` 按文本补回 live 用户气泡锚点，点 ✎/回滚时缺失锚点也按需补；历史未落盘不伪造，仍给原刷新提示；流式中行为不变。逆反拆出 `drawer-search.js`/`session-prefs.js`/`msg-menu.js` 三叶子修复既有 `web-modules` 超限。
- **N2 顶栏「用量」改真四等份饼图（lane b）**：`#act-usage` 由 Unicode `◔` 换成内联 SVG `.usage-pie`（4×80° 扇区 + 10° 细缝，`currentColor` 随主题，`aria-hidden`，保留 `aria-label/title` 与点击开 `#usage-stats`）；不新增文案、顶栏 1 行 49px 棘轮不变。
- **N3 撤回/编辑排队消息图片随之消失（lane c）**：撤回并编辑/全部编辑/停止只回填文本与文档尾注，已发图片不再回填输入区（分支 B，同步 INTERACTION-SPEC X10）；`dequeueAll` 0 条分支与清队列同步消费附件登记，避免同文本残余复现。
- **回归探针**：`web-rewind.mjs`（W8 正控 + 9 组阴控）、`web-ui.mjs`（N2 结构正/阴控）、`web-render.mjs`（场景 G/Q 正控 + 阴控）、`web-model`/`web-echo`/`web-drafts`/`web-modules`；`build-web --check` OK。

## v0.67.0 — 2026-12-19（排队改序/切 kind 与来源徽标 + 一键已读 + 只读运维面板 + 连发幂等；契约锁 1.12.1）

> 依赖 `pi-hub-protocol` 契约锁更新到 **1.12.1**（queue-reorder-r1 / dup-session-send-r1 / session-ops-panel-r1 Phase 1 契约增量，protocolVersion 仍 1）；`dist/` 已重建。

- **queue-reorder-r1 Stage 2**：排队条按 `[steering..., followUp...]` 分组（只渲染非空组），行内 kind 切换 chip（保持相对位置，省略 to.index）、同 kind ↑/↓、来源徽标（user 无徽标 / system 带标签 / unknown 外部）、首次改序丢失面确认警告（不再提示持久化）、旧服务端无 items 帧隐藏新控件、乐观更新+单飞+409 current 回滚与附件按 id 对账。
- **一键已读（B-9，X21）**：抽屉工具栏 `#btn-mark-all-read` 点击把全部已载入会话写成本地已读（`allReadAt` 时间戳 max(now, updatedAt, 旧值)），抽屉最新未读绿点全部消失并 toast「已全部标为已读」；与安卓同口径。
- **只读运维面板（session-ops-panel-r1 Phase 1）**：新增只读运维面板（概览/会话投影/诊断折叠区）+ 403/404 降级 + 授权引导文案；未授权时 maxLive/回收槽位/工作区不活跃控件置灰（复核 P1-2）；`operator_required` 错误本地化与 i18n 双表同步。
- **连点发送单飞（dup-session-send-r1）**：`POST /v1/sessions` 增 `clientRequestId` 幂等键；web 端连点发送单飞锁 + `ensureSession` 并发共享，避免并发双建同名会话。
- **回归探针**：`web-ui`/`web-model`/`web-render` 场景/`web-workspace-groups`/`web-i18n` 等由 `pi-hub-server/scripts/gate.sh --fast` 覆盖；`dist/` 重建与 `pack-check --check` 通过。

## v0.66.2 — 2026-12-19（契约生成物同步：ERROR_CODES 增 invalid_resume_selection + lock 1.12.0）

> 界面源码零改动；仅契约生成物 + `protocol.lock.json` 随 `pi-hub-protocol@1.12.0` 重写，`dist/` 重建。

- `protocol.generated.js` 的 `ERROR_CODES` 增 `invalid_resume_selection`（重启控制台错误码）；`protocol.lock.json` 指向 `pi-hub-protocol@1.12.0`（`protocolVersion` 仍 1）。
- 无新增端点/事件/字段面消费；web 仍按既有安全边界只读展示服务端信息（写操作在手机 App 与 CLI）。

## v0.66.1 — 2026-12-19（分组切换条收敛 / 新建表单去重 / 选择文件夹不弹自身候选）

> 契约零变更，`protocol.lock.json` 仍 `pi-hub-protocol@1.11.0`。

- **分组切换条去「未分组」+ 末按钮改「新建分组」（web-group-ux-r1，X19）**：未归属任何自定义分组的工作区只出现在「全部」，不显示「未分组」chip；无自定义组时仅「全部」；活跃工作区未归属时不打任何 chip 指示点。末按钮「新建分组」只打开新建表单（提交即建组并关层）；完整分组管理（改名/上移下移/删除二次确认）改为再次点击当前已选中的自定义组 chip 进入（对齐安卓）。
- **新建会话/工作区表单去掉重复模型选择（X20）**：删除 `#new-model` 与 `drawer.modelOptional`/`drawer.defaultModel` 文案键；`prepareNewSession(cwd)` 不再收 model 参数；模型唯一入口保留在输入栏 `#model-select`（`pendingModel` 首次建会话带模型语义不变，对齐安卓）。
- **选择文件夹不再冒同值目录名气泡（X20）**：`cwd-picker.js#isSelfSuggestion` 过滤掉与当前输入同值的 known/dir 候选；选完文件夹/点候选后的程序化聚焦不再主动触发联想（对齐安卓 `Ui.kt` 候选排除）。
- **回归探针**：`web-workspace-groups.mjs`（纯函数 + 静态 + `--selftest`）、`web-render.mjs` 场景 WG（无未分组/新建分组 createOnly/再次点当前组开管理）、`web-cwd-picker.mjs`（B3b/B3c/B4d）、`web-new-session.mjs`、`web-ui.mjs`；`dist/` 已重建。

## v0.66.0 — 2026-12-19（工作区自定义分组 / 固定标记 / 列表菜单精简 / 上翻不回拉）

> 契约零变更，`protocol.lock.json` 仍 `pi-hub-protocol@1.11.0`。

- **工作区自定义分组（workspace-groups-r1，X19）**：新增 `workspace-groups.js` 纯函数（坏值归一化、移动剥旧组、分组 CRUD/顺序、tab 过滤口径，对齐安卓 `WorkspaceGroups.kt`）；抽屉顶部加分​​组切换条（全部 / 自定义组 / 未分组 + 管理分组），点 chip 快速过滤切换，非搜索态先过滤再走排序三档与 `pinnedFirst`（活跃工作区所在组 chip 指示点），搜索态隐藏并跨全部分组；工作区组头 ⋮ 加「移动到分组」；管理弹层支持新建/改名/上移下移/删除（二次确认，工作区回未分组）；本地偏好 `pihub.workspaceGroups`（不改协议）。
- **固定会话/工作区可见标记 + 会话列表菜单精简（web-pin-menu-r1 U1/U2）**：抽屉组头/会话行显示主题色图钉「已固定」；列表 ⋮ 只留列表级操作（重命名/删除/回收槽位/多选/固定），内容级操作（复制为新分支/导出分享/压缩上下文/压缩前历史）移入会话内入口。
- **上翻滚动不再被流式写入回拉（U3）**：`scroll-anchor.js` 阅读锚记录 `scrollTop`，用户滚动时帧前/帧间 rebase，`endAnchorWrite` restore 后同步锚；真 DOM 场景 S8 判据 + 阴性控制。
- **回归探针**：`test/web-workspace-groups.mjs`（含 `--selftest` 阴控）、`test/web-render.mjs` 场景 S8/场景 WG、`test/web-ui.mjs`/`web-model.mjs`、`check-i18n --web --strict-zero`、模型层 20 文件 DOM-free；`dist/` 已重建。

## v0.65.0 — 2026-12-18（渲染层隐藏 acceptance-report 报告块）

> 契约零变更，`protocol.lock.json` 仍 `pi-hub-protocol@1.11.0`。

- **用户视图不暴露 acceptance-report 块**：`markdown.js#renderMarkdown` 遇到已闭合的 ```` ```acceptance-report ```` 围栏（info 串大小写不敏感）整块跳过、不渲染代码卡片；与安卓 `Markdown.kt` 同口径，原始会话文件不动。
- **只隐藏闭合围栏**：未闭合的 `acceptance-report` 围栏按普通代码块渲染到文末，避免把后文误吞（新增 `closed` 判定）。
- 回归探针：`pi-hub-server/test/markdown.mjs`（普通 `json` 代码块照常渲染 / 小写与大小写空白隐藏 / 未闭合不吞后文）；`dist/` 已重建。

## v0.64.0 — 2026-12-18（模型层抽离：附件点击/快捷键/组头指示/排队取回；A14 存量清零）

> 计划：`plans/platform-intent-r1/`（IMPL2/IMPL4）。契约零变更，`protocol.lock.json` 仍 `pi-hub-protocol@1.11.0`。

- **附件点击分派与快捷键匹配抽到模型层**：新增 `model-attachments.js`（`attachmentTapAction` 四态真值表，与安卓 `AttachmentIntent.kt` 同口径）与 `model-hotkeys.js`（`hotkeyAction`），`attachments.js`/`dialogs.js` 改为调用纯函数、无行为变化。
- **组头指示与排队取回抽到模型层**：新增 `model-indicator.js`（`groupIndicator` 等，调用点显式传 ctx）与 `model-queue.js`（`dequeuePlan`/`stripQueuedAttachments` 等），`drawer.js`/`state.js` 保留兼容 re-export；模型层 DOM-free 清单 15→19 文件。
- **跨端行为夹具**：与安卓共用 78 条夹具（含新增全选当前组 3 条跨端用例），`model-view.js` 等纯函数输出两端同值。
- **回归探针**：`check-web-model-layer`（19/19 DOM=0）、`web-parity-fixtures`、`web-model`/`web-ui`/`web-live-status` 全绿；硬编码 CJK 保持 0。

## v0.63.0 — 2026-12-18（工作区 cwd 文件系统联想 + 文件夹选择器）

- **新建会话 cwd 联想扩到整个文件系统**：`#new-cwd` 输入时按 `/v1/workspace?path=<dir>&list=1` 列一级目录做前缀补全
  （新模块 `cwd-picker.js`，替换只列已建工作区的 `<datalist>`），同时把已有工作区（`/v1/workspaces` + 会话 cwd）
  混在候选里并标「已有工作区」；支持 ↑/↓/Enter/Tab/Esc 键盘选择、点击补全、防抖与失败静默降级。
- **新增文件夹选择器**：输入框右侧「选择文件夹」按钮打开 `#cwd-picker-modal`，逐级浏览目录
  （只列子目录、隐藏点目录）→ 上一级 / 主目录 / 选择此文件夹写回 `#new-cwd`；Esc / 点背景关闭。
- **i18n**：新增 `cwdPicker.*` 键 8 条（zh-CN = en 对称，硬编码 CJK 保持 0）。
- 回归探针：`pi-hub-server/test/web-cwd-picker.mjs`（静态 + 真 Firefox + 真 server，已接 `scripts/gate.sh --all`）。

## v0.62.0 — 2026-12-18（i18n 全量清零 + locale 格式化 + 交互 X18 同步；解耦兼容门/包身份校订）

> 计划：套件根 `plans/suite-decouple-ui-i18n-r1/`。消费协议包 `pi-hub-protocol@1.11.0`
> （`protocol.lock.json` `packageVersion` 1.10.1 → 1.11.0；契约零变更，`protocolVersion` 仍 1）。

- **i18n 全量清零（硬编码 CJK 778 → 0）**：`index.html`、`tutorial.html`、`tutorial.js`、`manifest*.webmanifest` 与全部 web 模块（`*.js`）改走 `t()`；
  键表扩到 zh-CN = en = 850 键（界面 588 + 教程 262，教程表在 `i18n/tutorial.*.js` 经典脚本、离线 `file://` 可用）；
  `check-i18n --web --strict-zero`（硬编码 0 + 基红线自身 0）与 `--selftest` 阴控全绿。
- **新增 `locale-format.js`（无依赖纯函数）**：数字/百分比/金额/文件大小/日期时刻/相对时间分档按 locale 格式化（zh-CN 逐字不变，en 对齐安卓口径），
  替换各模块里手写的固定格式；切语言即时生效且刷新保留（`pihub.locale` 持久，`onLocaleChange` 活绑定刷导出常量）。
- **X18 悬浮 pill 方向 / 过程中部与安卓对等**：`model-view.js` 的 `jumpControlsVisibility` / `jumpDirectionAfter` / `viewportInExpandedProcessMiddle`
  + `run-fold.js` 合帧量几何；上滚只弹「↑ 最早」、下滚只弹「↓ 最新」、贴底/跟随时收起；「收起本轮」仅在视野落于展开过程组中部时显示；
  `INTERACTION-SPEC` X18 由「仅安卓」改「已统一」+ 两端断言；`test/web-ui.mjs` / `web-model.mjs` / `web-render.mjs` 含阴控。
- **解耦与包身份**：`scripts/build.mjs --check` 与 `pack:check` 仍 dist-only（含新增 `LICENSE`，MIT）；
  `pi-hub-server/scripts/check-compat.mjs`（C3..C6，含 `serverMin ≤ server`）与 `check-pack-install.mjs` 把本包 dist 与 `protocol.lock.json` 纳入发布形态门；
  `package.json` 补 `homepage` / `bugs` / `keywords`，README 重写为 npm 包视角（安装、`PI_HUB_WEB_ROOT`、兼容边界、i18n、构建需源码仓）。

## v0.61.2 — 2026-12-18（新建会话恢复本地草稿态，首次发送才建服务端会话；无会话选模型随建会话生效）

> 注：`v0.61.1` tag 误打在 `package.json` 仍为 0.61.0 的提交上（发版时版本号替换未生效）；按「已发布 tag 不移动」保留为历史，改发 `0.61.2` 修正版本号，内容相同。

> 用户 2026-12-18 反馈回归：「每次新建会话没有发送，侧边出现一个空会话和默认名；且会出现多次」。
> 同步消费协议包 `pi-hub-protocol@1.10.1`（`boot_config_invalid` 标 legacy；`protocol.lock.json` `packageVersion` = 1.10.1）。

- **新建会话改为本地草稿态（不再点 ＋ 就 `POST /v1/sessions`）**：`actions.js` 的 `newSessionIn` / 表单提交经
  `prepareNewSession` 只做 `GET /v1/workspace?path=` 目录校验并 `resetNewDraft(cwd)`（`state.sessionId=null`、清空当前会话视图、
  草稿键切到 `n:<cwd>`、保留草稿缓冲区、关闭表单/抽屉）；重复点 ＋ 不再创建空会话（侧栏不新增行、服务端 0 次 POST）。
- **首次发送才唯一建会话**：`composer.js#ensureSession` 用当前草稿工作区 `STORE_KEYS.cwd` 建会话并立即发 prompt；
  无会话时在 `#model-select` 选的模型记 `state.pendingModel`，随首次 `POST /v1/sessions` 的 `body.model` 带上后清空（对齐安卓 r13 C3）。
- **测试**：`pi-hub-server/test/web-new-session.mjs`、`test/web-drafts.mjs`、`test/web-ui.mjs` 改为判「点 ＋ 0 POST / 发送恰 1 POST」，
  `--selftest` 阴性控制覆盖（注入「点 ＋ 就 POST」必红）。

## v0.61.0 — 2026-12-18（automation-boundaries-r1：同步协议生成物 usage 端点）

> 本仓消费的协议包 `pi-hub-protocol@1.10.0`（`protocol.lock.json` 的 `packageVersion` 1.9.1 → 1.10.0，
> `contractSha256` 随 usage 端点 / invalid_since 同步）。无产品逻辑变更。

- **协议生成物/锁同步**：`protocol.generated.js` 增 `usage` 端点路径与 `invalid_since` 错误码常量；
- **构建**：`node scripts/build.mjs` 重出 `dist/`，`--check` 与 `pack:check` 绿。

## v0.60.1 — 2026-12-18（dispatch-r17：交接 toast 按当前观察工作区收口 + 协议摘要同步）

> 计划与复核：套件根 `plans/dispatch-r17/`（w-bug/s-cont 实现，独立复核 REVIEW-server-web）；
> 本仓 lane 报告 `plans/dispatch-r17/LANE-release.md`。本仓消费的协议包 `pi-hub-protocol@1.9.1`
> （`protocol.lock.json` 的 `packageVersion` 1.9.0 → 1.9.1，`contractSha256` 随 r17 摘要同步）。

- **交接 toast 按当前观察工作区收口（w-bug，用户 2026-12-18 口径 B）**：`model.js` 新增纯函数
  `handoffToastVisible(evRow, observedCwd)`（`normalizeWorkspacePath` 归一后逐字相等且双方非空）；`app.js` `session_added` 的
  `reason==="handoff"` 分支只在事件会话 cwd 与当前观察工作区（当前会话 cwd；无当前会话时工作区选择 `store(cwd)`）匹配时才弹
  「交棒已建立」全局 toast；**插行/标新/重渲抽屉与列表统计仍全局**，别的工作区只静默插行不弹全局浮窗。
- **协议生成物同步（s-cont）**：`protocol.generated.js` / `protocol.lock.json` 随 `pi-hub-protocol@1.9.1`
  端点摘要（`resumeAfterRestart`/`allowSelfUpdate` 默认开）重生成；`node scripts/build.mjs` 重出 `dist/`，
  `--check` 与 `pack:check` 绿。
- **零其它行为变更**：未动 i18n 键表/子代理视图/上限口径；本版无新键、无硬编码 CJK 变动。

## v0.60.0 — 2026-12-18（dispatch-r15 + dispatch-r16：i18n 首期 + 子代理只读视图对齐 + 上限口径不限）

> 计划与复核：套件根 `plans/dispatch-r15/`（四子仓总门 50 PASS / 0 FAIL / rc=0；独立复核 PASS-WITH-NOTES）与
> `plans/dispatch-r16/`（admin-stuck lane）；本仓消费的协议包 `pi-hub-protocol@1.9.0`。

- **i18n 首期（X15）**：新增无依赖 ESM 键表层 `i18n.js`（`t`/`tOr`/`resolveLocale`/`normalizeLocaleMode`/`setLocale`/`applyI18nDom`，
  回退链「当前 locale 表 → zh-CN 基准表 → key 本身 + missing」，占位符 `{name}`）+ `i18n.zh-CN.js` / `i18n.en.js` 手写 zh/en 键表；
  三档 `follow`/`zh-CN`/`en`（默认 `follow`，系统非中文 → `en`），持久化 `pihub.locale`（`STORE_KEYS.locale`）；
  设置面新增语言三档 chip 行，切换即生效（不 `location.reload()`）；已翻面域 settings/drawer/composer/common/time/app/error.<code>
  与静态 HTML `data-i18n*`；`zh-CN` 基准与已验收中文逐字一致；硬编码 CJK 棘轮只降不升（817 → 778）。
- **子代理只读视图对齐主会话（X16）**：只读不变量保持（零写入口、唯一写请求仍是 steer、2s 轮询 + 世代号）；
  消息渲染与过程组折叠（在跑自动展开、用户手动优先、`child:<id>:` 折叠键空间不污染父会话）、复制（代码块复制 / 消息只读复制 /
  头部「复制全文」）、附件点击预览/下载、文件 chip、贴底跟随与「↓ 最新」回底、错误横幅保留已有正文 + 404 友好文案、
  Esc/Back 内层优先（capture 阶段）、可访问性 `aria-live`；新增共用叶子模块 `message-bind.js`，
  `scroll-anchor.js` 只认 `#messages` 容器（旁路渲染不写父会话 `scrollTop`）；`subagent.*` 键补齐 49 个。
- **上限口径不限**：与 server `maxLive = 0`（不限）同口径消费设置面/活跃清单。
- **dispatch-r16（P2-4 死键登记）**：`common.save/cancel/retry`、`app.title`、`drawer.searchClear` 就地注明「预留键，随 dialogs 翻译批次消费」，
  键值/语义不变（`check-i18n --web` 232=232 键，硬编码 778 ≤ 778）。
- **构建**：`node scripts/build.mjs` 重出 `dist/`（57 files，version `611abc79c9fbb5cd`），与 `node scripts/build.mjs --check` 同步。

## v0.59.0 — 2026-12-17（dispatch-r13/r14：过程组/全局实时/附件交互/多选/固定与压缩前历史）

- 过程组续段/组级闩锁、附件输入区/行内编辑卡片与已发附件预览下载、登录即连全局流 + 10s 轮询兜底、
  会话/轮次多选与批量分享删除、固定会话/工作区 + 压缩前历史只读视图。
