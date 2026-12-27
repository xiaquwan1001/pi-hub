# 斜杠命令（网页 / 手机端）

口径真源：`packages/web/model-update.js`（客户端路由与补全）、`src/native-commands.mjs`（内置命令表；`/v1/commands` 纯透传 `get_commands`）、
`src/server.mjs`（`/v1/commands` / `/v1/sessions/:id/command`）。协议字段见 `docs/PROTOCOL.md`。

## 路由（什么走命令、什么走普通消息）

- **内置命令**（`GET /v1/commands` 里 `source:"builtin"`，见 `BUILTIN_COMMANDS`）：`/model`、`/thinking`、
  `/name`、`/compact`、`/fork`、`/tree`、`/clone`、`/export`、`/copy`、`/session`、`/clear`、`/abort`、`/help`
  由 hub `POST /v1/sessions/:id/command` 直接执行（不需要发给模型）。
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
