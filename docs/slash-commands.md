# 斜杠命令（网页 / 手机端）

口径真源：`packages/web/model-update.js`（客户端路由与补全）、`src/native-commands.mjs`（内置命令表；`/v1/commands` 纯透传 `get_commands`）、
`src/server.mjs`（`/v1/commands` / `/v1/sessions/:id/command`）。协议字段见 `docs/PROTOCOL.md`。

## 路由（什么走命令、什么走普通消息）

- **内置命令**（`GET /v1/commands` 里 `source:"builtin"`，见 `BUILTIN_COMMANDS`）：`/model`、`/thinking`、
  `/name`、`/compact`、`/fork`、`/tree`、`/clone`、`/export`、`/copy`、`/session`、`/clear`、`/abort`、`/help`、
  `/new`、`/resume`、`/settings`、`/changelog`、`/share` 由 hub `POST /v1/sessions/:id/command` 直接执行
  （不需要发给模型）。
- **插件命令**（`source:"extension"`，如 pi-auto 的 `/auto on|off|status`、`/timer list`）：同样走
  `POST /v1/sessions/:id/command`；服务端把完整文本（参数原样，如 `/auto on`、`/foo bar baz`）透传给 pi
  `prompt`，由 pi 的 `_tryExecuteExtensionCommand` 立即执行（`disposition:"handled"`，不触发模型轮）。
  网页端在命令路径里**不建乐观用户气泡、不置流式态**；插件输出经 `ui_notify` SSE 提示。
- **未知 `/xxx`、prompt 模板、skill（`/skill:name`）**：命令表里没有对应行 ⇒ 客户端不拦截，照旧走
  `POST /v1/sessions/:id/prompt`（普通消息）。以 `/` 开头的普通句子不会被误判成命令。
- 带图/附件时不走命令路径（命令无法携带附件）；`POST /v1/sessions/:id/command` 对未知命令回
  `400 unknown_native_command`，对只能在 pi 终端用的内置命令回 `400 unsupported_native_command` + `hint`。

## 子命令补全

- 子命令元数据只来自 pi 宿主 `get_commands` 透传：`/v1/commands` 的 `subcommands` 是 additive 透传字段，
  宿主行自带 `subcommands` 时原样保留；宿主不返回时不带该字段。**hub 不再维护任何插件子命令表**
  （不附加、不覆盖、不改写任何插件行字段）。
- 宿主通用补全 RPC 落地前，客户端只展示命令名/描述，宁缺勿造：收到 `subcommands` 时按既有口径做
  前缀过滤、去重，坏元数据（缺字段/非数组/空串/含空白 value）一律降级为空表不抛错；没有 `subcommands`
  （老服务端或命令表拉取失败）时就只剩命令名/描述，行为不回归。
- 输入 `/auto ` 或 `/auto o` 若服务端给了 `subcommands`：弹出该命令的子命令候选；选中后补全为
  `/auto <子命令> `（尾随空格，可继续输入参数），不立即发送；再按 Enter/发送才执行。
- 已有后续参数（如 `/auto on more`）不再弹子命令候选。内置命令的既有命令名补全（`/` 开头、行首或空白后）
  与 `unsupported` 不占候选位的口径不回归。

## 内置命令 supported 裁定（D22 Phase 2A / Q3）

原则：能用 hub 既有端点/能力表达的内置命令补 `supported:true`（带内部 `action`，走 `/command` 真实执行，
不转成 pi `prompt`）；纯终端/本机操作或 hub 无对应能力的保持 `supported:false` + 中文 `hint`（400
`unsupported_native_command`，不伪造成功）。`/help` 列表与 `GET /v1/commands` 的 builtin 行同源同步。

| 命令 | 裁定 | 映射 / 理由 |
|---|---|---|
| `/model [provider/model]` | supported | 既有 `get_state` / `get_available_models` / `set_model` |
| `/thinking [level]` | supported | 既有推理强度只读/设置 RPC |
| `/name [name]` | supported | 既有 `set_session_name` / `get_state` |
| `/compact [instructions]` | supported | 既有 `compact` RPC（`compact_unavailable` 409 + hint） |
| `/fork <entryId>` | supported | 既有 fork 能力（新会话 + 血缘） |
| `/tree <entryId>` | supported | 既有 hub-tree 扩展原地换叶（缺失则 409 + hint） |
| `/clone` | supported | 既有 clone 能力 |
| `/export` | supported | 既有 `POST /v1/sessions/:id/export` 同源导出逻辑 |
| `/copy` | supported | 既有 `get_last_assistant_text` |
| `/session` | supported | 既有统计（`get_session_stats`） |
| `/clear` | supported | 既有 `clear_queue` |
| `/abort` | supported | 既有 `abort` |
| `/help` | supported | 返回 `builtinCommandRows()`，与 `GET /v1/commands` 同步 |
| `/new` | supported | 复用会话创建能力（当前会话 cwd 新建会话，回 `session` 快照；不放宽 `POST /v1/sessions`，不改变其鉴权/校验） |
| `/resume <sessionId>` | supported | 复用会话恢复能力（按 id 打开已有/离线会话，回 `session` 快照；未知 id 404；无 ui id 时用会话列表） |
| `/settings` | supported | 只读复用 `GET /v1/settings` 同源读数（maxLive + 生效来源），提示修改走设置页；不绕过 `POST /v1/settings` 的 operator 门 |
| `/changelog` | supported | 只读复用本机 CHANGELOG 解析（与 `/v1/update` 的 `currentNotes` 同源），不联网 |
| `/share` | supported | 复用既有导出能力生成可分享文件（`path/size`，下载后转发/分享）；不提供 Pi 云端 viewer 链接 |
| `/hotkeys` | unsupported | 纯终端键盘快捷键，客户端没有 TUI 快捷键表 |
| `/reload` | unsupported | 纯终端/本机主机操作（重载扩展/模板/主题），需在电脑上执行 |
| `/login [provider]` | unsupported | 纯终端服务商登录（凭据交互只在 pi 终端） |
| `/logout` | unsupported | 纯终端服务商登出 |
| `/quit` | unsupported | 纯终端退出 pi（网页/手机停会话走会话菜单/`DELETE /v1/sessions/:id`） |
| `/mcp` | unsupported | 无 hub MCP 管理端点/能力，纯 pi 终端管理 |
| `/trust` | unsupported | 无 hub 项目信任决策能力，纯 pi 终端操作 |
| `/llama` | unsupported | 无 hub llama.cpp 路由模型管理能力 |
| `/scoped-models` | unsupported | 交互循环模型范围配置仅 pi 终端（换模型用 `/model`） |
| `/import <path>` | unsupported | 无 hub JSONL 导入端点/能力（需主机文件系统操作），先在桌面 pi 导入后再从列表打开 |
| `/bug [description]` | unsupported | 私有 bug 报告生成仅 pi 终端，无 hub 对应能力 |
