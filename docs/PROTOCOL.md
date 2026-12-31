# pi-hub 协议（HTTP JSON + SSE）

> **单一真源**：仓内 `packages/protocol/endpoints.json`（已并入 server，不再是独立仓/独立 npm 包；机检门 `scripts/check-protocol.mjs` 三方对照：
> 服务端路由 ↔ 契约 ↔ web 与 android 消费）。本文是对外说明（字段/错误码/SSE/端点表），
> `README.md` 的「API」段只留入口链接。

<!-- BEGIN generated:protocol-counts -->
契约计数（以 `endpoints.json` 为准）：**95 个端点、40 个 SSE 事件、150 个错误码**，`protocolVersion = 1`。
<!-- END generated:protocol-counts -->

> `protocolVersion`：**1** · 契约生成自 `pi-hub-server/src` + `README@6ad8d0b`。

## 传输

- 普通请求/响应：HTTP/1.1，JSON 体（`content-type: application/json`；错误也是 JSON）。
- 上传：`POST /v1/upload` 收原始二进制（≤32 MB），文件名走 `?name=`。
- 实时：`GET /v1/sessions/:id/events` 是会话级 SSE（`text/event-stream`，带 since 回放）；`GET /v1/events` 是**全局 SSE**（无 replay/seq，只推全局帧）——两者帧格式与事件表见下方「SSE 事件」。
- 下载：`GET|HEAD /v1/files` 支持 `Range`（`206`/`416`）、`etag`、`last-modified`。
- 反向代理只在显式开启（`PI_HUB_TRUST_PROXY=1`）时被信任；未开启时头一律忽略。

## 鉴权模型

四种入口（M1–M4）+ 两个加分项（M5 TOTP、M6 可信代理），详见 [docs/AUTH.md](AUTH.md)。
端点的 `auth` 字段声明**主入口**；端点实际接受的身份集合以 `src/server.mjs` 的 `authenticate`
与各路由首行的 `requireOperator` / `requireAdminToken` 等守卫为准。契约的 `operator: true|false` 声明该路由
是否调 `requireOperator(req, auth)`（`GET /v1/settings` 可读 `operator:false`，`POST /v1/settings` 写 `operator:true`），
`sessionToken: true|false` 声明会话窄令牌是否放行（对照 `src/session-token.mjs` 白名单）；两者都由
`scripts/check-protocol.mjs` 与服务端源码机检对照（`auth` 枚举与 `requireAdminToken` 等其余守卫仍靠代码评审）。

| `auth` | 含义 |
|---|---|
| `none` | 无需鉴权（限速另计；配对兑换、一次性码兑换、网页登录/自检） |
| `web-cookie` | 同源网页会话 cookie（`pihub_session` + double-submit `x-pi-csrf` 管非 GET/HEAD） |
| `primary` | 主令牌 Bearer（`pi-hub token`）；`/v1/admin/*` 与 `/v1/devices` 还接受设备令牌，但不接受 cookie |
| `device` | Bearer 令牌基线面：设备令牌（6 位码配对）为主入口；主令牌同权，网页 cookie 也接受（写操作需 CSRF） |
| `local` | 仅 loopback（`isLocalRequest`）+ 主令牌：本机管理面（配对码/批准、一次性登录码生成） |

- 设备签名（`PI_HUB_REQUIRE_SIGNATURE=1` 时才强制）失败码：`replay` / `stale_timestamp` / `device_revoked`。
- 会话内窄令牌 `PI_HUB_TOKEN` 只放行通用会话窄口：`GET /v1/sessions`（只读探活，回受限最小形状 `{sessions:[],total:0,truncated:false}`；`?live=1` 同形状加 `live:true`，不返回会话行、不扫描索引/磁盘）、`POST /v1/sessions`（通用建/续会话，插件 handoff/spawn 传输用）与 `POST /v1/sessions/:id/{prompt,abort,lease}`；其余 `/v1` 面一律 `403 session_token_forbidden`（含设置、文件、导出、登录/配对、插件、`/v1/commands`、`/v1/sessions/:id/command`、会话详情/删除/历史/SSE，以及已退场的 `/v1/handoff`）。

## 错误封装与错误码

所有错误：`{"error":{"message":"...","code":"..."}}`，状态码语义化；契约顶层 `errorEnvelope` 是它的机读 schema
（`error:{code,message,hint?,data?,retryable?,retryAfterMs?}`，`wrapper:"error"`，错字段名/缺必填由 `check-protocol` 与夹具门校验）。
错误体可选带 `data`（只增字段：`{"error":{...,"data":{...}}}`，不改 `message`/`code`/`hint` 的既有语义；当前 `queue_conflict` 用
`error.data.current` 附当前权威队列快照 `{steering,followUp,items,version,known}`，客户端没有 `data` 时回退到等下一帧或
`GET /v1/sessions/:id/queue`）。**只增（client-audit 04 E8：从 Q8 handoff 专享提升为通用，但只在统一错误封装路径上）**：经统一错误封装路径（`src/server.mjs` 顶层 catch → `src/error-envelope.mjs#errorEnvelopeExtra`，含 `src/web-auth.mjs` 的限速分支）的 JSON 错误响应在 `error`
里带机器可读 `retryable`（boolean）与（仅可重试时）`retryAfterMs`（ms）——429 与 5xx ⇒ `retryable:true` +
`retryAfterMs:5000`（`errorEnvelope.retry.defaultRetryAfterMs`，当前固定值）且 HTTP 响应头带 `Retry-After: 5`
（秒，`ceil(retryAfterMs/1000)`）；400/404/409 等业务拒收 ⇒ `retryable:false`（不带 `retryAfterMs`、不下发 `Retry-After`）；
既有 `{error:{code,message}}` 形状与其它键不变。**少数直写 JSON 错误体的路径不经同一封装、不带 `retryable`**（如 `src/server.mjs` 的
`ip_not_allowed` / `web_disabled`、`src/web-auth.mjs#handleWebLogin` 的非限速分支；boot 端点相关错误码随服务端去插件化退场，仅契约冻结保留）；
客户端不得假设每个 JSON 错误都有 `retryable`（缺省当作不可重试）。唯一不带 `code` 的 HTTP 响应是
`416` Range 非法（`/v1/files` 直接写头，没有 JSON 体）。dispatch-r15 起 `413` 体过大也带 `body_too_large`，
`src/**` 里不再允许无 code 的 `new HttpError(...)`（机检门 `test/error-codes.mjs`，白名单必须写理由）。

### 错误码清单

清单来自 `src/*.mjs`；`code` 是稳定契约的一部分（客户端按它分支），`message` 只供人读。

> **本表是 `packages/protocol/endpoints.json` 的 `errors[]` 副本**：code 集合与 `status`（stable/legacy）
> 由 `node scripts/check-protocol.mjs` 四向对照（源码字面 ↔ 契约 ↔ 本表 ↔ web 与 android 分支）。
> 契约 `errors[].clients` 是**未启用的死字段**（当前 150 条错误码 0 条填写；`check-protocol` 只在该字段被填写时才做「标注 ↔ 实测分支」比对，故 0 条填写时等于不核，当前不产生归属要求），不要依赖它。
> 加/改/删错误码必须同批改 ① `src/` 抛出处 ② 契约 `errors[]` ③ 本表；只改一处必红。
> 契约里的 `http` 是人工核对过的展示值（本表「HTTP」列同源），机检只负责 code 集合与 status。
> `—` = 不在 HTTP 响应体里直接出现（CLI/admin 内部错误对象，或已被上层重新映射）。
> **去插件化（unbind-plugin-server）**：交接 `/v1/handoff`、boot 4 端点、插件管理
> `/v1/plugins/{search,install,remove}` 的服务端实现已删除；这些端点附属错误码（`brief_*`/`from_not_found`/
> `old_busy`/`same_session`/`invalid_boot_content`/`workspace_not_found`/`boot_*_failed`/`boot_validator_unavailable`/
> `invalid_plugin_*`/`plugin_*`）服务端已不再抛出，contract/本表按冻结保留（`check-protocol` 记 WARN）。
> **子代理端点（2026-12-28 用户要求恢复）**：`GET /v1/subagents`、`POST /v1/subagents/:runId/steer` 及
> `src/subagent-runs.mjs` 与 web 右上角子代理徽标/面板/只读页/steer 已恢复；`not_alive`/`not_steerable`/
> `unknown_run`/`server_no_steer`/`steer_rejected`/`read_only_session` 重新由服务端抛出。

| code | HTTP | 何时 |
|---|---|---|
| `invalid_token` | 401 | 主令牌错（`/v1/web/login`、Bearer 校验） |
| `bad_totp` | 401 | 设了 `PI_HUB_TOTP_SECRET` 而 `totp` 缺失/错误 |
| `unauthorized` | 401 | 无 cookie 且无有效 Bearer |
| `bad_signature` / `replay` / `stale_timestamp` / `device_revoked` | 401 | 强制签名模式下的设备签名失败 |
| `primary_token_required` | 403 | 该路由只收主令牌（`/v1/devices`、本机管理面） |
| `local_only` | 403 | 该路由只接受 loopback 请求 |
| `admin_requires_token` | 403 | `/v1/admin/*` 需要主令牌、设备令牌或 operator cookie（本机回环直连 cookie 默认 operator；远端/带代理头的普通 cookie 默认不行；Q6 主机侧只读开关开启后仅只读 GET 放行） |
| `insecure_bridge_transport` | 403 | **legacy（T9：sudo bridge 保留一个发布周期）** sudo 密码答案不满足传输门（`req.socket.encrypted` 或本机直连 `isLocalRequest`，或显式逃生阀 `PI_HUB_ALLOW_PLAINTEXT_SUDO_PASSWORD=1`）；fail-closed 不写回 pi |
| `operator_required` | 403 | 运维写操作需要 operator 授权（主令牌/设备令牌/本机回环直连 web cookie 默认/已完成配对式一次授权的 web 客户端；远端授权入口 = 主机运行 `pi-hub web` 重新打开浏览器）：Q7 三例（`POST /v1/sessions/:id/inactive`、`DELETE /v1/sessions/:id`、`POST /v1/settings`）+ `POST /v1/workspaces/inactive`（同类会话级批量停止/持久偏好写入，复核 P1-1 同门）与 `POST /v1/doctor`、`/v1/admin/*` 写；带代理头/非回环的未授权 cookie 保持只读 |
| `session_token_forbidden` | 403 | 会话窄令牌越权（不在白名单内） |
| `csrf` | 403 | cookie 鉴权下非 GET/HEAD 缺 `x-pi-csrf` 或不匹配 |
| `ip_not_allowed` | 403 | 来源地址不在 `PI_HUB_ALLOW_CIDRS` |
| `path_not_allowed` | 403 | `/v1/files*` 越界/符号链接逃逸（非 operator）、operator 允许根之外，或命中敏感 denylist：`CONFIG_DIR` 整棵、`AGENT_DIR` 除 `state/**` 与根下 `AGENTS.md`（operator 单文件窄口）外整棵（`auth.json`/`models-*`/`mcp.json`/`settings.json`/`trust.json`/`agent-handoff.json`/`wechat-assistant`/`sessions`/`backups` …）与 HOME 级凭据位置（`.ssh`/`.npmrc`/`.netrc`/`.aws`/`.gnupg`/`.kube`/`.docker`/`.config/gcloud`/`.config/gh`/`.git-credentials` 等） |
| `session_files_require_token` | 403 | 非 operator cookie（远端/带代理头）请求会话 cwd 根的文件 |
| `session_files_disabled` | 403 | `PI_HUB_ALLOW_SESSION_FILES=0` 时会话 cwd 根不可用 |
| `attached_read_only` | 409 | attach 模式下该写入口只读（无 relay / relay 断线中 / 插件未声明 `ops:["rewind"]` / owner `no_host_api` 时的 `/tree` 回滚也回它；hint 说明原因） |
| `no_route` | 404 | 未知 `/v1` 路由 |
| `unknown_session` | 404 | 会话 id/文件都不存在 |
| `unknown_entry` | 404 | `?around=` 的检查点已不存在 |
| `unknown_ui_request` | 409 | 扩展 UI 请求未知或已过期 |
| `unknown_bridge_request` | 409 | **legacy（T9）** sudo bridge 请求未知或已过期或已答（首个答案胜出；重复答同样 409） |
| `unknown_restart_id` / `unknown_update_id` | 404 | 运维卡的轮询 id 不认识 |
| `file_not_found` / `not_a_file` / `not_a_dir` | 404 | 文件下载/浏览目标不存在或类型不对 |
| `session_not_found` | 404 | 未知会话 id（网页会话吊销 / `POST /v1/sessions/:id/inactive`） |
| `from_not_found` | 404 | 交接的 `from` 会话不在 live registry 也不在索引里 |
| `not_live` | 404 | 需要 live 会话但会话不在内存（`ui` 回答） |
| `not_alive` | 409 | 子代理 run 已终态（`alive:false` 或 `state` ∉ `running`/`queued`）；已结束的 run 请用 `subagent_resume` |
| `not_steerable` | 409 | 子代理 run 不属于当前会话直接拥有（祖先/其他会话/跨进程 handoff 不继承 pi-subagents ownership），当前会话不能插话；不会向当前 pi 投 `/subagents-steer` |
| `unknown_run` | 404 | 子代理 `runId` 不在该会话的 `agents[]` 里（含非 UUID 形状、别的会话的 run、超出 `limit=100` 上限的那批） |
| `server_no_steer` | 409 | 服务端没有子代理插话通道：`/v1/commands` 里没有 `source:"extension"` 的 `subagents-steer`（旧宿主仅缺 `source` 字段时按名称回退），或目标会话 per-session 关闭了扩展（`extensions:"none"`），或父会话是 attach（桌面持有写权）/非 live |
| `steer_rejected` | 409 | 插话命令被 pi 接住但 `disposition !== "handled"`（未派发给扩展）或 pi 拒绝；文案固定脱敏，不回显 pi 原始 error 文本 |
| `session_locked` | 409 | owner 指针被其它活进程持有（写/删除前）；**或** 0.6.0 的指针临界区锁 `owners/<key>.lock/` 正忙（`GET /v1/sessions/:id/events`、`GET …/thinking` 的 spawn 前守卫也会回它）——**可重试**，hub 最多等约 2 s 后拒绝，绝不在锁里 spawn |
| `read_only_session` | 409 | 子代理会话只读：写/续跑/删除一律由 pi-subagents 的 `subagent_resume` 处理 |
| `stale_history_cursor` | 409 | `/history` 的 `before` 游标失效（压缩/分叉后） |
| `stale_cursor` | 409 | `/entries` 的 `since` 不匹配任何 entry |
| `prompt_rejected` / `follow_up_rejected` | 409 | pi 拒收该 prompt/follow-up |
| `session_closed` / `busy` / `same_session` / `old_busy` | 409 | 会话已关闭 / 正忙 / 交接边界（`busy` 还用于 `/tree` 换叶未生效：`disposition !== "handled"` 或复核 `leafId` 与目标落点 `expectedLeaf`（`landing:"before"` 时为目标 `parentId`，`"at"` 时为 entry 自身 id）不一致，以及 attach relay `rewind` 5s 未确认（未确认 hint）/ 同 session 单飞 in-flight 冲突（hint「上一条回退仍在进行，请稍后重试」，不自动重试）/ owner 报 `busy`|`cancelled`，均带中文 `hint` 说明具体原因） |
| `code_expired` / `code_used` | 410 | 一次性码过期 / 已用 |
| `pair_token_expired` | 410 | legacy 配对 token 重取窗口过期 |
| `invalid_code` | 400/401 | 配对码/一次性码无效（claim 侧是 401） |
| `invalid_name` / `invalid_platform` / `invalid_public_key` / `invalid_pair_id` | 400 | 配对入参不合法 |
| `invalid_limit` / `invalid_before` / `invalid_dir` / `invalid_root` | 400 | 分页/文件浏览参数不合法 |
| `invalid_q` | 400 | 会话正文搜索参数不合法（`GET /v1/sessions/search`：`q` 缺失/空/长度不在 2..200/含控制字符或换行；`scope` 空/含重复 token/含未知 token） |
| `invalid_inactive` / `invalid_path` | 400 | 不活跃标记入参不合法（`POST /v1/workspaces/inactive`：`inactive` 非布尔 / `path` 非非空绝对路径；`POST /v1/sessions/:id/inactive`：`inactive` 非布尔）；`invalid_path` 也用于缺 `path` 的 `GET /v1/files` / `GET /v1/workspace` |
| `invalid_mode` / `invalid_setting` / `invalid_settings` / `invalid_confirm` / `invalid_resume_selection` | 400 | 设置类入参不合法（`invalid_resume_selection` = 重启控制台的 `resumeSessions`/`resumePrompts` 形状不对或超限） |
| `invalid_session` / `invalid_session_id` / `invalid_session_ttl` | 400 | 会话入参/会话有效期不合法（`invalid_session` 也用于 `POST /v1/sessions` 的 `extensions` 非 `"all"`/`"none"`） |
| `invalid_since` | 400 | `GET /v1/usage` 的 `since` 不是合法 ISO 日期时间 |
| `invalid_streaming_behavior` | 400 | `streamingBehavior` 只接受 `steer`/`followUp` |
| `invalid_text` | 400 | 子代理插话的 `text` 为空/纯空白/超 128 KiB（`POST /v1/subagents/:runId/steer`）；也用于 `POST /v1/sessions/:id/steer` 的空/非字符串 `text` |
| `invalid_queue_kind` / `invalid_queue_index` / `invalid_queue_text` / `invalid_queue_move` | 400 | 排队消息操作入参不合法（kind 只接受 steering/followUp；index 越界或非整数；编辑文本为空；move 形状非法/同 kind 省略 `to.index`/目标文本以 `/` 开头） |
| `queue_conflict` | 409 | 队列冲突：`expectedVersion` 过期 / id 已不在 / `expectedText` 不符 / 真实快照与影子不一致；响应体 `error.data.current = {steering,followUp,items,version,known}` |
| `queue_entry_not_movable` | 409 | 目标排队项 `locked:true`（策略预留位；当前 `locked` 恒 false，默认不触发） |
| `queue_rewrite_failed` | 500 | 重投排队消息失败（已尽力回滚原队列；`error.data.current` 带最佳已知快照；见下面 queue 链路说明） |
| `invalid_command_text` / `unknown_native_command` / `unsupported_native_command` / `invalid_command_args` | 400 | 内置斜杠命令校验失败（`unsupported_*` 带 `hint`） |
| `fork_anchor_unresolved` | 400 | `/fork` 明确给了 `entryId`/`userIndex` 但解析不出（**不再静默改锚**成最后一条 user 消息）；也用于两个锚都没给且没有可用的 user 消息 |
| `empty_message` | 400 | 消息正文为空（`POST /v1/sessions/:id/{prompt,follow-up}` 的 `text` 与 `images` 都空） |
| `body_too_large` | 413 | 请求体超过上限（JSON 体 / 上传原始二进制） |
| `empty_body` | 400 | `POST /v1/upload` 的原始二进制体为空 |
| `invalid_json` | 400 | 请求体不是合法 JSON |
| `invalid_enabled` / `invalid_level` / `invalid_model` / `invalid_session_name` / `invalid_ui_answer` | 400 | 会话开关 `enabled` / 推理档位 `level` / 模型 `provider`+`modelId` / 会话名 `name` / 扩展 UI 回答入参不合法 |
| `invalid_bridge_answer` | 400 | **legacy（T9）** sudo bridge 回答须为 `{confirmed:boolean}` / `{password:string(1..1024)}` / `{cancelled:true}` 之一且与请求 kind 匹配 |
| `models_unavailable` / `commands_unavailable` | 503 | 读不到可选模型表（`get_available_models`）/ 可发现命令表（`get_commands`） |
| `entries_failed` / `export_path_invalid` / `fork_failed` | 500 | `/entries` 读条目失败（非游标失效）/ 导出落盘逃出 exports 目录 / fork 没回新会话 id |
| `brief_too_short` / `brief_too_large` / `cwd_missing` | 400 | 交接 brief/cwd 边界（`cwd_missing` 也用于 `POST /v1/sessions` 的 cwd 缺失/不存在） |
| `rate_limited` / `too_many_attempts` / `too_many_codes` / `code_locked` / `too_many_live` | 429 | 限速/上限 |
| `spawn_failed` / `pi_stdin_closed` | 500 | 拉起 pi 失败 / 子进程 stdin 关闭 |
| `devices_file_corrupt` / `native_command_not_implemented` | 500 | `devices.json` 损坏 / 内置命令声称支持但实现缺失（服务端 bug） |
| `code_exhausted` | 503 | 一次性登录码池耗尽（无法签发） |
| `already_approved` / `already_denied` / `ambiguous_device` | 409 | 配对请求重复批准 / 重复拒绝 / 设备令牌对应多台设备 |
| `compact_unavailable` / `nothing_to_export` | 409 | 该会话不支持压缩 / 没有可导出的内容 |
| `unknown_device` | 404 | 设备 id 不存在 |
| `unknown_pair` / `unknown_pair_code` | 404 | legacy 配对请求 / 配对码不存在 |
| `web_disabled` | 404 | `PI_HUB_WEB=off` 时网页面整体关闭 |
| `self_update_disabled` | 403 | `settings.allowSelfUpdate=false` 或 `PI_HUB_ALLOW_SELF_UPDATE=0`（显式关闭）时禁止自更新 |
| `invalid_device` / `invalid_max_live` / `session_required` | 400 | 设备入参 / 存活会话上限 / 缺会话参数 |
| `pair_expired` / `pair_queue_full` / `pair_code_exhausted` | 410/429/503 | legacy 配对：请求过期 / 待批队列满 / 配对码池耗尽（`status: legacy`） |
| `invalid_boot_content` | 400 | 开机名单 / INBOX 写入字段不合法（`PUT /v1/ops/boot-list` 缺 `listContent`/`aliasesContent` 或类型不对、未知字段；`PUT /v1/workspaces/boot-inbox` 缺 `content` 或携带 `pointers` 等只读/未知字段） |
| `workspace_not_found` | 404 | `/v1/workspaces/boot-inbox` 的 `cwd` 不存在/非目录/不在已知工作区集合（不读不写）；`cwd` 非绝对路径/含 `..` → `400 invalid_path` |
| `boot_read_failed` | 500 | 开机名单 / 开机指令读盘失败（CONFIG_DIR 或工作区/boot 目录不可读等非 ENOENT 错误） |
| `boot_write_failed` | 500 | 开机名单 / INBOX 写盘失败（创建目录/备份/临时文件/rename 失败） |
| `boot_validator_unavailable` | — | 外部开机名单校验器不可用（`PI_HUB_BOOT_VALIDATE_BIN` 找不到/旧版/超时/非 JSON/形状不合约；默认本地纯解析校验不会触发）；只作 `validation.error.code`（HTTP 200 由 `validation.available:false, ok:null` 承载），绝不伪造 `ok:true` |
| `boot_config_invalid` | — | **legacy**：开机预约配置不可解析（原 `/v1/admin/boot` 的失败原因）。B4 后服务端已移除（boot 调度迁至 pi-taskboard），保留一个发布周期 |
| `pi_config_invalid` | 400 | pi 网关配置入参不合法（provider id 不匹配 `[A-Za-z0-9._-]{1,64}` / baseUrl 非 http(s) 或含 userinfo / apiKey 与 clearKey 互斥 / apiKey 空串 / models 形状不对） |
| `pi_provider_not_found` | 404 | 目标 provider 不在原生 models.json/auth.json/settings 默认值中且不属于 `custom.*`（未知 built-in/非 custom → 404）；未知 `custom.*` 缺 api 或 models 走 400 `pi_config_invalid` |
| `pi_config_conflict` | 409 | `rev` 与当前 models.json/auth.json 摘要不一致（乐观锁冲突，需重新 GET 摘要再保存） |
| `pi_config_corrupt` | 409 | 原生 pi 配置文件（models.json/auth.json/settings.json）不是合法 JSON 或顶层非对象；不覆盖坏文件，需人工处理 |
| `pi_config_read_failed` | 500 | 读取原生 pi 模型/网关配置失败（非 ENOENT 的读盘错误，如 EACCES；不伪造正常态） |
| `pi_config_write_failed` | 500 | 写原生 pi 配置文件失败（创建目录/备份/临时文件/rename 失败） |
| `invalid_plugin_query` | 400 | 插件搜索 query 不合法（缺 `q` / trim 后为空 / 超 200 字 / 含控制字符或换行 / 以 `-` 开头） |
| `invalid_plugin_source` | 400 | 插件源不合法（仅 `npm:<pkg>[@ver]` 或 GitHub 源 `git:github.com/owner/repo[@ref]` / `https://github.com/owner/repo`；本地路径/空白/控制字符/其它域名/以 `-` 开头一律拒） |
| `plugin_not_installed` | 404 | `POST /v1/plugins/remove` 的源不在当前 settings.json packages 已配置项里 |
| `plugin_operation_busy` | 409 | 已有插件安装/卸载操作在主机串行执行中（并发请求拒绝，稍后重试） |
| `plugin_search_failed` | 502 | 插件搜索探测失败：npm view 与 npm search 均失败，或 GitHub `git ls-remote` 失败/超时/输出不可解析 |
| `plugin_install_failed` | 500 | `pi install <source>` 失败（非零退出/超时/spawn 失败；错误信息截断进 message） |
| `plugin_remove_failed` | 500 | `pi remove <source>` 失败（非零退出/超时/spawn 失败；错误信息截断进 message） |
| `plugins_unavailable` | 503 | 插件管理面不可用：hub 生产组合根未注入插件管理执行器（`POST /v1/plugins/search\|install\|remove` 诚实回 503；`GET /v1/plugins` 只读清单保留） |
| `unknown_anchor` | — | 历史锚点 entry id 不存在；HTTP 层重新映射为 `unknown_entry` |

## 端点表

下表与 `packages/protocol/endpoints.json` 一一对应（`auth`/`clients`/`status` 由契约给出，
`clients` 的 `web`/`android` 两维由机检门对照实测消费；`cli`/`admin` 是人工标注）。
**字段 schema**（dispatch-r14 P-SCHEMA）：字段面端点（`sessions-list` / `workspaces` /
`workspaces-inactive` / `session-inactive`）在契约里另带 `request.fields` / `response.fields`
（字段名/类型/必填/可空，见下方「字段 schema」）；本表的「说明」列仍是散文摘要。

| 方法 | 路径 | 鉴权 | 客户端 | 状态 | 说明 |
|---|---|---|---|---|---|
| GET | `/v1/health` | device | web,android,cli | stable | `{ok, protocolVersion, capabilities:[string], version, liveSessions, parkedLive, waitingLive, liveByLiveness:{active,parked,inactive}, autoStatus, idleMs, listen:{host,port}, sessionLock, piVersion}`（`parkedLive` = 宿主后台工作保活的 live 会话数，`waitingLive` 为只增兼容字段（旧插件等待件已退役 ⇒ 恒 0），`autoStatus` 固定 `"retired"`，`liveByLiveness` 键集合不变（`parked` 计宿主保活）；`capabilities` = 能力协商清单（E7，契约 `connection.negotiation.capabilities`，如 `queue-rewrite`/`bridge-answer`/`session-inactive`/`global-sse`/`handoff`/`session-create-idempotency`/`prompt-idempotency`/`error-retry`/`attach-relay`/`attach-rewind`/`masked-ui-input`）） |
| POST | `/v1/web/login` | none | web | stable | 主令牌换网页会话 cookie：`{token, totp?}` → `{ok,expiresAt}` + `Set-Cookie: pihub_session=…`（`HttpOnly; SameSite=Strict; Path=/`，https 加 `Secure`）；`AUTH_DISABLED` 时直接放行并回 `{ok,authDisabled:true}`；错令牌 `401 invalid_token`（≥250 ms 失败延迟），设了 `PI_HUB_TOTP_SECRET` 而缺/错 `totp` → `401 bad_totp`，每 IP 10 次/分 → `429 rate_limited` |
| GET | `/v1/web/session` | none | web | stable | 网页启动自检：`{ok,expiresAt}`（cookie 有效或带主令牌 Bearer 都算 `ok:true`；未登录也回 200，`ok:false`） |
| GET | `/v1/web/sessions` | web-cookie | cli | stable | 网页会话列表（cookie 会话，或主令牌/可信代理身份）：`{ok,sessions:[{id,createdAt,lastSeenAt,expiresAt,ip,uaHash}],currentId}` |
| DELETE | `/v1/web/sessions/:id` | web-cookie | cli | stable | 吊销一条网页会话 → `{ok:true,id}`；cookie 鉴权需 `x-pi-csrf`，未知 id → `404 session_not_found` |
| POST | `/v1/web/otp` | local | cli | stable | **本机管理**（loopback + 主令牌）：生成一次性登录码 → `201 {code,expiresAt}`；码 2 min、单次、每 IP 10 次/分 |
| POST | `/v1/web/otp/redeem` | none | web | stable | 兑换一次性登录码（**无鉴权**，每 IP 10 次/分）：`{code, totp?, sessionTtlMs?}` → `200 {ok,expiresAt}` + session cookie；`sessionTtlMs` 只覆盖本次会话有效期（60s..90d），码本身仍 2 min；`unknown→400 invalid_code`、`expired→410 code_expired`、`used→410 code_used`、`too_many→429 too_many_attempts` |
| POST | `/v1/web/logout` | web-cookie | web | stable | 删会话并 `Set-Cookie: pihub_session=; Max-Age=0`；cookie 鉴权下仍需 `x-pi-csrf` |
| GET | `/v1/web/csrf` | web-cookie | web | stable | 下发与 cookie 绑定的 CSRF token `{csrf,expiresAt}`；cookie 鉴权下非 GET/HEAD 必须带 `x-pi-csrf`，缺失/不匹配 → `403 {code:"csrf"}` |
| GET | `/v1/update?android=<ver>` | device | web,android,cli | stable | 最新版本（见「更新检查」）：`{checkedAt,source,error,server:{current,latest,url},android:{current,latest,url}}`，缓存 1 h |
| GET | `/v1/models` | device | web,android | stable | `{models:[{provider,id,name,contextWindow,reasoning,input,cost,maxTokens}]}`（缓存 5 min） |
| GET | `/v1/sessions?limit=N&before=ISO[&hide_empty=1][&q=][&cwd=]` | device | web,android,cli | stable | 会话库 + 存活状态合并：`{sessions:[{id,name,preview,cwd,cwdExists,model,updatedAt,createdAt,live,status,lastStatus,empty,lineage}], total, truncated}`；**外部主人（`session-integrity` owner 指针活且 `mode:owner`，如桌面 TUI / taskboard headless / peer CLI）也投影为 live 行（只读、不 attach、不 spawn）：文件尾最后一条 message 未收口（与 attach 同一个 `turnPending`）⇒ `status:"running"/lastStatus:"running"/liveness:"active"`，已收口 ⇒ `status:"idle"/liveness:"inactive"`；`?live=1`、`live_sessions` 快照、`session_live` 对账帧与 `/v1/workspaces.live` 同口径包含这些外部行**；**只增** `pid`（见本行末尾）；`hide_empty=1`（网页用）不列空会话——`empty` = 文件里没有任何 `type=message` 记录且没命名过（刚建还没聊），此时 `total`/`truncated` 与列表同口径；不带该参数行为一字不变；`limit` 默认 200、上限 1000，`before` 为 `updatedAt` 游标（严格小于）。`updatedAt` = 会话文件 mtime/会话内容钟 `lastContentAt`/会话创建时间（live 行同口径，不用 `lastActivity`）。`total` = 去重后的全局会话数（含未落盘 live 行，不受 limit/before 影响），`truncated` = `total` 大于本次返回条数——客户端据此显示「列表被截断」，并用最后一行 `updatedAt` 当 `before` 继续翻（1200 条夹具可一路翻到最旧一条，`test/session-paging.mjs`）；`empty`/`hide_empty` 的验收在 `test/session-empty.mjs`。**只增** `pid`：仅 live 行才有这个键，值是触发该会话的 `pi --mode rpc` 子进程 pid（attach 会话不 spawn ⇒ `null`），`pi-hub update` 列举被打断的会话靠 `id + name + pid`（`test/sessions-live-pid.mjs`）。**只增** `cwd=`（dispatch-r11）：按 **POSIX 归一化后的 `cwd` 精确相等**筛选（与 `/v1/workspaces` 的分组键同口径，所以 `/w/`、`/w//.` 与 `/w` 是同一组；`q` 只是子串，**不能**代替 `cwd`——`q=/w` 会连带 `/w2`、`/w/sub`），在 `q` 之后、`before` 游标之前过滤 ⇒ `total`/`truncated` 变成**该 cwd 口径**（`total` = 该工作区过滤后、游标前的条数），客户端据此在每个工作区组内翻页（`test/session-cwd-page.mjs`）；`cwd` 空或纯空白等价于不带（不抛 400）。**已知限制**：`cwd` 会先 trim 前后空白（与 `q` 先例一致），因此真实路径以空格开头/结尾的工作区无法用 `cwd=` 精确命中（组头数会与该组返回条数不一致；此类路径极少见，暂不支持）。**只增** `lineage`（见下方「会话血缘」）：平铺 `parentId`/`handedOffTo` 保留。**只增** `inactive`（布尔，普通行与 live 行都有，缺省 `false`）：会话被 `POST /v1/sessions/:id/inactive` 标记为不活跃（持久化 `sessions-inactive.json`）；**只增** live 行的 `liveness`（`active\|parked\|inactive`，细粒度判活状态，见下方 `parked` 说明）；**只增** live 行的 `waiting`（boolean）与 `expectWakeCount`（number）：插件侧保活/等待已退役，形状保留为兼容常量（恒 `false` / `0`，不暴露 `ref`/`deadline`；见下方 `parked` 说明；非 live 行不出现这两个键）；`live=1` 分支的行含 `name`（string 或 null，可为空：registry 快照的会话名，客户端活跃清单用；dispatch-r13 §1.4 锁定文档口径，服务端已在快照里返回） |
| GET | `/v1/sessions/search?q=&scope=&limit=&cursor=&cwd=` | device | web | stable | **会话正文搜索**（只增端点，`protocolVersion` 仍 1；**不改** `/v1/sessions?q=`）：`{hits:[{sessionId,name,cwd,cwdExists,updatedAt,live,lastStatus,hitCount,bestRole,matches:[{entryId,role,blockType,turnIndex,messageIndex,snippet,matchStart,matchLen}]}], total, truncated, nextCursor, budget:{filesScanned,bytesRead,skippedLarge}}`。`q` 大小写不敏感子串（整串，不拆词/正则/模糊），trim 后 2..200 字、禁控制字符/换行（非法 → `400 invalid_q`）；`scope` = 逗号分隔 token 白名单 `title,text,id,thinking,tool`，缺省 `title,text`（空/重复/未知 → `400 invalid_q`）：`id` = 会话 ID 子串，`title` = 会话名 + 剥附件尾注的首条用户摘要 + 工作区路径（与 `/v1/sessions?q=` 同口径，`cwdExists:false` 不算），`text` = user+assistant 正文（默认含；附件尾注剥离、`【pi:…】` 系统通知不算正文），`thinking` = assistant thinking 块，`tool` = toolResult 文本 + toolCall 参数/工具名（后两者默认关，仅 scope 显式含才搜）；只搜活动路径（旁支不算）、不搜 subagent 嵌套目录、空会话不命中；`limit` 默认 20/上限 50（越界只夹，非正整数 → `400 invalid_limit`）；`cursor` = base64url(`{u,i}`) 不透明游标（`updatedAt` 倒序/id 升序严格续翻，坏游标 → `400 invalid_before`）；`cwd` 按 POSIX 归一化**精确相等**过滤；每身份 30 次/分（超限 `429 rate_limited` + `Retry-After`），全局单飞 1 个正文搜索（同查询并发复用，不同查询 `429 rate_limited`）；每请求受 200 文件 / 32 MB 字节预算约束，触顶 `truncated:true` + `nextCursor`，且 **`total` 只是本次已遍历窗口内命中的会话数（下界，客户端不得当全量计数）**；单文件 >64 MB 跳过并计入 `budget.skippedLarge`；每会话最多 3 条片段（超出 `truncated:true`）；窗口内排序 `bestRole`（`id` > `user` > `assistant` > `toolResult` > `title`）→ `updatedAt` 倒序 → `sessionId` 升序；`matches[].matchStart/matchLen` 是相对 `snippet` 的高亮偏移（UTF-16 下标，客户端只按偏移切分，不重算）；三层去重（会话级 / 同 `entryId` 一条片段 / 同会话重复文本只留最早一条且 `hitCount` 累加）；缓存只服务端内存 LRU（64 MB / 256 条，仅内存不落盘不写浏览器存储）；验收 `test/sessions-body-search.mjs` |
| GET | `/v1/workspaces?limit=500[&hide_empty=1]` | device | web,android | stable | **工作区汇总**（客户端抽屉分组与新建工作区候选的数据源）：`{workspaces:[{path,name,sessions,live,lastUsedAt}], total, truncated}`。按 **POSIX 归一化 cwd** 分组（去尾 `/`、合并 `//`、消 `.`/`..`，所以 `/w/` 与 `/w` 是同一组），空 cwd 的会话不入表；`sessions` = 该 cwd 的会话文件数，`live` = `registry` 里该 cwd 的活跃会话数 + 外部主人活着的外部会话数（两者独立计数，刚建未落盘是 `sessions:0, live:1`），`lastUsedAt` = max(会话 `updatedAt`, live 的内容 `updatedAt`)（live 的 `updatedAt` = 会话文件 mtime 与会话内容钟 `lastContentAt` 取大者，拿不到回落 `startedAt`；不用 `lastActivity`，避免只读 RPC / lease 把工作区推成最新；都不知时间为 `null`，客户端按 0 处理）；排序 `lastUsedAt` 降序（`null` 排最后）→ `path` 升序；`limit` 默认 500 / 上限 2000（越界只夹不抛，非正整数 `400 invalid_limit`），`truncated` = 组数大于 `limit`；`hide_empty=1` 时与 `/v1/sessions` 同口径（`sessions` 不含空会话，只有空会话的工作区整组不出现）。复用 `/v1/sessions` 的扫描缓存（3 s TTL），不另起一轮全盘扫描；鉴权同其他 `/v1/*`。**只增**每行 `inactive`（布尔，缺省 `false`）：该工作区被用户标记为不活跃（`POST /v1/workspaces/inactive`）；inactive 行仍出现在列表里，`limit`/排序/`truncated` 语义不变（客户端负责折叠，`test/workspace-inactive.mjs`）。**只增**每行 `exists`（布尔，缺省 `true`）：该工作区目录当前是否真实存在（2026-12-24 Bug 1：客户端搜索/分组不把 `exists:false` 的已移动旧工作区当命中） |
| GET | `/v1/usage?since=ISO[&cwd=path]` | device | admin | stable | **只读用量读数**（插件侧 boot 调度器算成本配额用，阈值判定不在 hub）：`since` 缺省本地零点（ISO 日期时间，非法 → `400 invalid_since`）；`cwd` 可选，只扫该工作区。口径 = 会话消息行里 `timestamp >= since` 的 assistant `usage.cost.total` 累加（坏文件只计数不抛）；200 回 `{since,date,costUsd,sessions,unreadable,byCwd}`（`byCwd` key=realpath(cwd)，无成本的工作区不出现；「量不到」≠「超了」，缺 key 由调用方按不拦处理） |
| POST | `/v1/workspaces/inactive` | device | web,android | stable | **工作区不活跃标记**（mobile-ux-r1 契约 A）：请求 `{path, inactive:true|false}`。`path` 必须是非空绝对路径字符串（否则 `400 invalid_path`）；`inactive` 必须是布尔（否则 `400 invalid_inactive`）。`inactive:true`：POSIX 归一化 path 后写入标记（markedAt=now；重复标记幂等更新），并停掉该工作区**全部 live 会话**——与 `DELETE /v1/sessions/:id`（不带 `delete=1`，只 stop 不删文件、不发 `session_deleted`）同一路径（按归一化 cwd 匹配；单条 stop 失败不让整单 500，计入 `failed`）；`inactive:false`：删除标记（幂等，不停会话）。200 回 `{ok:true, path:"<normalized>", inactive:<bool>, stopped:<number>, failed:<number>}`。**Q7 方案 A（统一门，复核 P1-1）**：写路径归 operator（未授权 cookie → `403 operator_required`；主令牌/设备令牌/已授权 web 客户端可写；写仍强制 `x-pi-csrf`）。持久化文件 `~/.config/pi-hub/workspaces-inactive.json`（0600 原子写；读坏按空表）；插件侧调度器（pi-taskboard）对命中不活跃的工作区 `skip reason=inactive` |
| GET | `/v1/ops/boot-list` | device | web | legacy | **服务端路由已退场（去插件化）；legacy（T9：读写/校验语义已迁插件 `pi-auto-boot/contract`，保留一个发布周期，新客户端不要用）** **开机名单只读视图（boot-GUI hub 侧 R3）**：`{ok, dir, files:{list,aliases,sessions}, validation}`；固定读 CONFIG_DIR 下 `boot-list.txt` / `boot-aliases.tsv`（可写展示）与 `boot-sessions.json`（只读），不接受任何客户端路径参数；文件 `{path,exists,content,bytes,mtime,tooLarge,readError}`（符号链接 → `403 path_not_allowed`）；`validation` 默认由 hub 本地纯解析校验给出（`{available,ok,errors,warnings,sessions,exitCode,validator,error}`，`validator.command="local"`；pi-taskboard 0.6+ 已移除 `boot` 子命令），env `PI_HUB_BOOT_VALIDATE_BIN` 非空时可改调外部校验器；外部校验器不可用时 `available:false, ok:null, error.code=boot_validator_unavailable`（绝不伪造 ok:true）。**operator 门**（未授权/带代理头的普通 cookie → `403 operator_required`） |
| PUT | `/v1/ops/boot-list` | device | web | legacy | **服务端路由已退场（去插件化）；legacy（T9）** **开机名单写入**：`{listContent?, aliasesContent?, validateOnly?}`（至少给一个字符串字段，否则 `400 invalid_boot_content`；各 ≤ 64 KiB，超限 `413 body_too_large`）。`validateOnly:true` 只在 `os.tmpdir()` 临时目录试算（缺的字段复制当前真实内容），不写真实文件，回 `{ok:true, saved:false, changed:false, validation, backups:[]}`；保存（`validateOnly:false`/缺省）内容相同不写不备份，有变化先留 `.bak-<YYYYMMDD-HHmmss>`（0600）再同目录 tmp+rename，回 `{ok:true, saved:true, changed, files, validation, backups}`；校验 errors 不阻止保存（`200 saved:true, validation.ok:false`）。**operator 门** + cookie 写仍强制 `x-pi-csrf` |
| GET | `/v1/workspaces/boot-inbox?cwd=<abs>` | device | web | legacy | **服务端路由已退场（去插件化）；legacy（T9）** **工作区一次性开机指令（boot-GUI hub 侧 R3）**：`cwd` 必须是已知工作区（磁盘会话行 cwd ∪ live registry cwd ∪ `boot-sessions.json` 的 `sessions[].cwd`），不存在/非目录/不在集合 → `404 workspace_not_found`；非绝对路径/含 `..` → `400 invalid_path`。读 `<cwd>/.pi/boot/INBOX.md`（`{path,exists,content,bytes,mtime,mtimeMs,state,stale,ageMs,willInject,reason,tooLarge,readError}`）与 `pointers`（只读 `{path,exists,content,bytes,mtime,readOnly:true,tooLarge,readError}`）；`state` ∈ `pending`（存在且 ≤24h，下次带 `PI_HUB_BOOT=1` 的启动会认领并注入）/`stale`（存在但 >24h，会归档但不投指令）/`consumed`（不存在但有 `boot-consumed/<slug>-<sha8>/…-INBOX.md` 归档）/`none`/`unknown`（读盘或消费映射失败，附 `reason`）；`consumption:{mapped,dir,archiveCount,latestArchive,latestConsumedAt,reason}` **只读列归档，不区分「已注入」与「超龄归档未注入」**。`.pi`/`.pi/boot`/`INBOX.md`/`pointers` 符号链接或 realpath 越界（含兄弟前缀 `/ws-evil`）→ `403 path_not_allowed`。**operator 门** |
| PUT | `/v1/workspaces/boot-inbox?cwd=<abs>` | device | web | legacy | **服务端路由已退场（去插件化）；legacy（T9）** **写工作区一次性开机指令**：`{content:string}`（缺失/非字符串 → `400 invalid_boot_content`；`pointers`/`pointersContent` 等只读字段 → `400 invalid_boot_content`；UTF-8 > 256 KiB → `413 body_too_large`）。允许空串（会被认领归档但不注入内容）。写入同目录 tmp+rename（旧 `INBOX.md` 有变化先留 `.bak-<YYYYMMDD-HHmmss>`），保存即刷新 mtime（`inbox.state` 重新变 `pending`）；不改 `pointers`、不触及其它 `.pi/boot/*`。回 `{ok:true, saved:true, changed, backup, …同 GET 读数}`。**operator 门** + cookie 写仍强制 `x-pi-csrf` |
| GET | `/v1/pi/model-config` | device | web,android | stable | 读取原生 pi 模型/网关配置脱敏摘要（`<AGENT_DIR>/models.json` + `auth.json` + `settings.json` 现算）：回 `{ok,rev,defaults:{provider,model},providers:[{id,name,kind:'builtin'\|'custom',baseUrl,api,modelsCount,key:{configured,source:'auth'\|'models'\|'env'\|'none'},auth:{kind:'api_key'\|'oauth'\|'none',ready},writable}],warnings}`；operator 门（未授权 cookie → `403 operator_required`）；永不返回 key/token 明文、掩码尾号或 auth.json 原文；坏 JSON 不伪造正常态 |
| PUT | `/v1/pi/model-config/gateway` | device | web,android | stable | 写原生 pi 网关配置：body `{rev,provider,baseUrl,apiKey?,clearKey?,api?,models?}`；apiKey 省略=保持原 key、`clearKey:true`=显式清除（二者互斥，空串不隐式清）；写 `<AGENT_DIR>/models.json`（只改目标 provider 的 `baseUrl`/`api`/`models`，保留未知键）与 `auth.json`（`api_key` 凭据，0600），同目录 tmp+rename 原子写 + 覆盖前 `.bak-<YYYYMMDD-HHmmss>`；坏 JSON 不覆盖（`409 pi_config_corrupt`）、rev 不匹配 `409 pi_config_conflict`；baseUrl 仅 http/https 且禁 `user:pass@`，provider id 匹配 `[A-Za-z0-9._-]{1,64}`；operator 门 + cookie 写需 `x-pi-csrf`；回同 GET 脱敏摘要 + `changed:{provider,baseUrl,keyAction:'kept'\|'set'\|'cleared'}` + 新 rev |
| POST | `/v1/sessions` | device | web,android,cli | stable | 建/续会话 `{cwd, id?, name?, model?, thinkingLevel?, boot?, clientRequestId?, extensions?}` → 首次 `201 {session, boot, extensions, dedupe:false}` / 短窗幂等命中 `200 {session, boot, extensions, dedupe:true}`（命中回首次完整 value）；**A1**：`cwd` 入口 `realpath` canonical 化并拒绝不存在/非目录（`400 cwd_missing`），会话 cwd 与幂等作用域均用 canonical 目录；同鉴权主体 + canonical cwd + key 在 60 s 内重复/并发只建一次并只广播一次 `session_added`，不同 canonical cwd 即使同 key 亦各自创建、互不命中；`dedupe` 为只增字段（旧服务端缺省按未知/false，不猜命中）；**只增** `extensions`（per-session 扩展模式，Lane P additive）：只接受严格 `"all"`/`"none"`（其它值含 `null` 一律 `400 invalid_session`），只影响新 spawn；`"none"` = `--no-extensions` 但**仍加载 hub 自带** `hub-tree`（不加载 better-custom-provider/用户扩展；`/tree` 仍可用；原 `hub-sudo-gate` 已随去插件化删除），`"all"` = 同 env 默认 all；字段缺省保持进程 `PI_HUB_EXTENSIONS` 旧口径；响应只增顶层 `extensions:{requested,mode,hubExtensions,controllable}` 回显实际生效值（已 live 复用回该会话实际 `mode`；attach 不 spawn ⇒ `controllable:false`/`mode:null`）；**只增** `clientRequestId`（新建会话幂等键，dup-session-send-r1）：仅不带 `id` 的新建路径生效，同鉴权主体 + canonical cwd + 同 key 在 60 s 内重复/并发 `POST` 只 spawn 一次并返回首次的同一 `{session, boot, extensions}`、不重复广播 `session_added`（失败不缓存、可重试；不同 key、不同 auth 或不同 canonical cwd 各自创建；不带该字段行为不变；目标目录/goal/brief 变化应由调用方生成新稳定键）；续会话时 `id` 必填（带 `id` 打开/续会话成功后清掉该会话的不活跃标记）。`model` 形如 `provider/id`，`thinkingLevel` 为 pi 档位；两项各自优先于 Hub 默认，**只在新会话创建时生效**（续会话不改模型，换模型用 `POST /v1/sessions/:id/model`）—— 安卓「无会话时先选模型」就是靠它落地。`boot:true`（只认布尔真值）= 「本次 spawn 由开机拉起」：仅给子进程 env 加 `PI_HUB_BOOT=1`（会话内插件据此注入首轮简报），**不落会话文件、不进 `admin.json` 恢复路径、不进 `snapshot()`**；attach（会话被桌面 TUI 持有、不 spawn）时该位不可达，回显 `boot:false`；老 hub 会静默丢弃该字段 ⇒ 回显缺失（插件侧启动器据此只打告警，不 skip）。新会话（非续接已存在的 `id`）会向所有已连接的 SSE 客户端广播 `session_added`（`reason:"create"`）。**带 `id`+`cwd` 的 resume 是离线唤醒的推荐入口**（不注入额外 user prompt；见下方「离线唤醒入口」） |
| POST | `/v1/sessions/:id/inactive` | device | web,android,cli | stable | **会话不活跃标记**（dispatch-r12 §1.1；**Q7 方案 A**：写路径归 operator，未授权 cookie → `403 operator_required`）：请求 `{inactive:boolean}`（非布尔 → `400 invalid_inactive`；未知会话 → `404 session_not_found`）。`inactive:true`：写入会话级持久化标记（`~/.config/pi-hub/sessions-inactive.json`，0600 原子写，坏文件降级空表；已带标记的会话重复标记幂等回 200 `stopped:0`）并停掉该会话 live 进程——与 `DELETE /v1/sessions/:id`（不带 `delete=1`，只 stop 不删文件、不发 `session_deleted`）同一 stop 路径（`reason:"stopped"`，回收槽位）；`inactive:false`：删除标记（幂等，不 spawn）。200 回 `{ok:true, id, inactive:<bool>, stopped:<number>}`。显式打开/续会话（`POST /v1/sessions` 带 `id`）与 `DELETE /v1/sessions/:id?delete=1` 成功后清标记；hub 重启 resume（`admin.mjs#planResume`）跳过已标记会话（`reason=inactive`） |
| GET | `/v1/handoff` | device | admin | legacy | **服务端路由已退场（去插件化）；legacy（T9：插件主传输已切通用 `GET/POST /v1/sessions`；D17 窄令牌不放宽，仅作冻结回退，新客户端不要用）** **交接能力**（插件据此把 capability 从 `not-tui` 翻转成 `available:true, provider:"hub"`）：`200 {available:true, provider:"hub", mode:"rpc", minBriefChars:40, maxBriefBytes:32768}`。`available` 恒 true 是服务端事实——路由在就有这个能力；`mode` 是 hub 自己起 pi 的模式（serve 恒 `rpc`，含 attach 会话）。**窄令牌不再放行（`sessionToken:false`）：去插件化后插件主传输已走通用 `GET/POST /v1/sessions`，本路由 404，窄令牌调用回 `403 session_token_forbidden`** |
| POST | `/v1/handoff` | device | admin | legacy | **服务端路由已退场（去插件化）；legacy（T9）；窄令牌不再放行（`sessionToken:false`）** **一次调用完成交接**：`{from?, cwd?, brief, goal?, kind?, stopOld?, relation?}` → 新建会话（cwd 与旧会话同源）→ 投 kickoff（与 `/prompt` 同一条 `session.command("prompt",{message})` 路径）→（可选）`stopOld:true` 停旧会话：kickoff 投递成功后先 `abort` 再真正 `stop("stopped")` 让旧会话退出并移出 live（不只 abort；旧行保留 `live:false` + `handedOffTo` 血缘）。首次 `201 {ok:true, dedupe:false, id, parentId, briefHash, cwd, kickoff:"posted", stoppedOld, kind, relation, session}`；幂等键 = `(from, briefHash, relation, stopOld)`（`from` 缺省记 `unattached`），同键 10 min 内重放 ⇒ `200 {dedupe:true, id, parentId, briefHash, relation, …}`（不建第二个会话，幂等只放内存、重启即失效）；跨 `relation` 或跨 `stopOld`（同 `from`+同 `brief`）是**全新请求**（`201 dedupe:false`、新 id、按新 `relation`/`stopOld` 执行，不报 409）；响应 `briefHash` 两条路径均为 `sha256(brief)` 原文。`kind` 接受 `auto|renew|tool|relay`（原样收，`tool`/`relay` 不压成 `renew`；`relay` = 双机夜间接力 `pi-relay take` 的审计标记），与 `goal`（≤200 字）一起落进 `handoffs.json` 的 links 记录。**`relation`（Q2）**接受 `handoff|spawn|relay|fork`（未知/缺省兼容推断：`kind=relay` → `relay`；显式 `stopOld:false` → `spawn`；`stopOld:true` 或未传 `stopOld`（旧 API）→ `handoff`）；**仅 `relation=handoff`** 写 `handedOffTo` 并触发旧会话强制 `inactive`，`spawn|relay|fork` 只保留 `parentId`/childIds 血缘、不算交棒（fork 父会话保持原判据（active/inactive））；`relation` 随边落盘并在响应/lineage 回显。kickoff 形状：首行是冻结前缀 `【pi:handoff:kickoff】 # <goal 或「（未指定目标）」>`、次行 `[交接] 来自会话 <id\|unattached>（cwd: …）`、`goal` 非空时再一行 `目标：<goal>`、空行后**原样**贴 brief。错误码见「交接服务」小节。首次 `201` 广播 `session_added`（`reason:"handoff"`）；`200` 幂等重放**不**重复广播 |
| GET | `/v1/sessions/:id` | device | web,android | stable | `{session, index, live, lineage}`（`lineage` 见下方「会话血缘」，平铺 `parentId`/`handedOffTo` 保留）。**只增** `viewer:{pid,alive:true,mode:"owner"\|"viewer"}`（peek-mode-r1）：有人活生生拿着这份 owner 指针时给出它是谁、是在写（owner）还是只是打开着（viewer）；没指针/死指针/就是本 hub 自己的子进程 ⇒ **不给这个字段**。客户端据此决定连不连 `/events`：`live:true` 或活 `mode:"owner"`（attach，零 spawn）才连；活 `mode:"viewer"` 不连（`/events` 回 `404 not_live`）；都没有 ⇒ 不连（发送才 spawn）。**只增** `session.relay:{connected:boolean, ops:string[]}`（仅 attach 快照带；缺省/旧服务端按未连接、空 ops 处理；`ops` 含 `"rewind"` 才可走 attach 回退）；**只增**顶层 `relay:{connected:boolean, ops:string[]}`（冷 hub `session:null` 但会话 attach-eligible 且 relay 已启动时给出，与 `session.relay` 同形、不透出 epoch；旧服务端无此字段、旧客户端忽略；客户端 peek 首次打开即可判 attachRewind） |
| GET | `/v1/sessions/:id/history?limit=N&before=<entryId>` | device | web,android | stable | live 会话优先用 `get_entries` 的 entries+leafId 按活动树路径回溯（`/tree` 换叶后立刻读到新活动分支；attach 的 `get_entries` 读会话文件并叠加 `pi-undo-pin`/leaf overlay，故历史按回退后分支回溯；`get_entries` 结果按会话做**短 TTL 缓存**（1 s），`/tree` 成功/写入口（prompt/command/queue/compact 等）/会话状态变化（`seq`、status/isStreaming/messageCount 等）都会让它失效，换叶后立刻读新分支），失败/无 leafId 才回落读 `sessionFile`（只吃完整行，带 `fromFile:true`），文件没有消息时退回 RPC `get_messages` → `{source, fromFile?, messages, hasMore, total, nextBefore}`；`before` 取「更旧一页」（页边界对齐 user 消息、不拆轮），游标失效 → `409 stale_history_cursor`；`limit=0`（缺省）= 全部 |
| GET | `/v1/sessions/:id/history?around=<entryId>&limit=N` | device | web,android | stable | 同一路由的**分支**（`limit`/`before` 行为一字不变）：以该 `entryId` 为中心取前后各约 `limit/2` 条（在会话首/尾**夹紧**，不留半页空白；页头仍对齐 user 消息，所以可能比 `limit` 多一条），`limit` 缺省/非正数 → `HISTORY_PAGE_DEFAULT = 60`（与两端首屏一页同口径）→ 既有 `{source, messages, hasMore, total, nextBefore}` **全部保留**，只在 `around` 分支**只增** `anchorIndex`（该条在全文里的下标，0 起）、`hasOlder`、`hasNewer`；`around` 不在该会话里 → `404 unknown_entry`（客户端据此提示「该检查点已不存在」），未知会话 → `404 unknown_session`。用途：右侧进度条跳到**没加载过**的检查点时先取回该条邻域再滚过去（`test/session-paging.mjs`） |
| GET | `/v1/sessions/:id/marks` | device | web,android | stable | **会话全局检查点**（右侧进度条刻度的唯一真源，与服务端/客户端已加载多少页无关）：`{sessionId, total, truncated, marks:[{entryId, kind:"user"\|"ai", preview, turnIndex}]}`，只读、**不 spawn**（live 读 `live.sessionFile`，否则走索引里的会话文件；都没有 → `404 unknown_session`）。口径：一轮 = 一条 user 消息开头，`user` 刻度 = 该轮 user，`ai` 刻度 = 该轮**最后一条有正文**的 assistant（同轮多条取最后一条；空回答不出刻度）；`entryId` 取会话文件里的 `rec.id`（与 `/history.nextBefore` 同源），拿不到 id 的记录**跳过、不伪造**；`turnIndex` 从 0 起、同轮 user/ai 共享；`preview` = 正文首个非空行 ≤40 字 + `…`，无正文（只有附件）→「（附件）」。文件超扫描上限（沿用索引已有的 1 MB 头 + 1 MB 尾窗口策略）→ `truncated:true` 且只给窗口内刻度（客户端标注「旧刻度缺失」）；`total` = 本次实际给出的刻度数（客户端按它均分 N 个刻度，`test/marks.mjs`） |
| GET | `/v1/sessions/:id/events?since=SEQ` | device | web,android | stable | **SSE**，见下表；也接受 `last-event-id` 头；回放结束后写 `: live` 注释行作为新旧事件边界 |
| GET | `/v1/events` | device | web,android,cli | stable | **全局 SSE**（dispatch-r13 U4，只增端点）：不依附任何会话、不 spawn；鉴权 / 心跳（`: ping` + `heartbeat`）/ 关闭清理与 `/v1/sessions/:id/events` 同口径。连接先发 `live` 边界帧（无 `since`、`epoch:null`）与一帧 `live_sessions` 全量快照，之后只推全局帧 `session_live`/`live_sessions`/`session_added`/`session_deleted`；与 per-session SSE 的旧客户端兼容并行广播；**无 replay、无 seq、无 `id:` 行**（不占任何会话的 seq 环形缓冲） |
| POST | `/v1/sessions/:id/prompt` | device | web,android,cli | stable | `{text, images?, streamingBehavior?, clientMessageId?}` → `{disposition:"started"\|"queued"\|"handled", claimed:true, dedupe:boolean}`；只增可选 `clientMessageId`（E9 短窗幂等键：同 `(鉴权主体, sessionId, sha256(clientMessageId))` 10 min 内顺序/并发重复只投递一次并返回首次的同一响应、不重复入队/记首条标题；不同 id 各自生效；失败不缓存）；**A1**：响应只增 `dedupe`（首次 `false`、命中 `true`），首次与命中保持同一 status（200，attach 202）与同一业务字段；调用方只对明确 `dedupe:true` 报告重放，不把 200 泛化成创建成功（`claimed` 只增：这条写已被 hub 接住，可能刚把活 `mode:"viewer"` 指针原子升级成 owner ⇒ 客户端把「只读」提示收掉并接上流；每条成功 prompt 都会带它，客户端不要每发一条都提示「已接管」）；**attach 模式（桌面持有会话）→ `202 {mode:"attached",owner,forwarded:true,disposition:"attached",claimed:true}`**（转信箱，见下文 attach 章节）；`images` 为 `[{type:"image",data:base64,mimeType}]`，最多 4 张，纯图片消息可省略 text；`streamingBehavior` 只接受 `steer`/`followUp`，其它值 → `400 invalid_streaming_behavior` |
| POST | `/v1/sessions/:id/follow-up` | device | admin | stable | `{text, images?}` → 转发 pi `follow_up`（等 agent 说完再处理）→ `{disposition:"queued"\|"handled"}`；**attach → `202 {ok:true,mode:"attached",forwarded:true}`**；非法 `streamingBehavior` → 400 |
| POST | `/v1/upload?name=foo.pdf` | device | web,android | stable | 原始二进制上传（≤32 MB），落盘到 `PI_HUB_UPLOAD_DIR`（默认 `~/.cache/pi-hub/uploads`），返回 `{path,name,size}`；把 path 写进 prompt 让 agent 用 `read` 工具读 |
| POST | `/v1/sessions/:id/steer` | device | admin | stable | `{text}` 流中插话；**attach → `200 {ok:true,mode:"attached",forwarded:true}`**（转信箱） |
| POST | `/v1/sessions/:id/abort` | device | web,android | stable | 停止当前 run。通常等 pi 确认后回 `200 {ok:true}`；仅会话窄令牌停止自身时回 `202 {ok:true}`（已受理，未确认停止） |
| POST | `/v1/sessions/:id/model` | device | web,android | stable | `{provider, modelId}` |
| POST | `/v1/sessions/:id/thinking` | device | web,android | stable | `{level}` |
| POST | `/v1/sessions/:id/name` | device | web,android | stable | `{name}` |
| POST | `/v1/sessions/:id/compact` | device | web,android | stable | 触发压缩 |
| POST | `/v1/sessions/:id/command` | device | web,android | stable | `{text}` 执行 pi 内置斜杠命令（`/model`、`/thinking`、`/name`、`/compact`、`/fork <entryId>`、`/tree <entryId>`、`/clone`、`/export`、`/copy`、`/session`、`/clear`、`/abort`、`/help`），**或** `get_commands` 里 `source:"extension"` 的插件命令（`/auto on`、`/foo bar baz` 等，slash-subcommand-r1）→ 内置回 `{ok:true,command,message?,text?,stats?,session?,entryId?,leafId?,path?,size?,removed?,list?}`；插件命令把 trim 后整段文本（参数原样）经 pi `prompt` 透传执行，回 `{ok:true,command,source:"extension",disposition,message}`（不建普通用户消息；插件输出走 `ui_notify` SSE）；`message` 仅 `disposition==="handled"` 时称「已执行 /<name>」，其它 disposition 称「已转发 /<name>（未确认执行）」（`disposition` 字段原样保留，additive 文案区分）。错误：不以 `/` 开头 `400 invalid_command_text`、不在 builtin 表且不在插件命令表 `400 unknown_native_command`、只能在 pi 终端用 `400 unsupported_native_command`（带 `hint`）、参数不对 `400 invalid_command_args`；插件命令上游拒绝沿用 `409 prompt_rejected` / `session_locked`。`/help` 不需要 live 会话，其余复用 `requireLive`。**`/tree <entryId>`**（hub-rewind-tree-r1；rewind-any-point-r1 放开任意 entry）：同会话原地换叶（不新建会话），`entryId` 可以是**会话树里任意存在的 entry**（不再限当前活动分支或 user 角色）；落点语义对齐 pi 1.10.0 `resolveTreeNavigationTarget`：`type=="message" && role=="user"` 或 `custom_message` ⇒ `landing:"before"`、`leafId` 移到其 `parentId`（根为 `null`）、`text` 为该条正文；其它任何 entry（assistant/toolResult/aborted/label/model_change 等）⇒ `landing:"at"`、`leafId` 移到该 entry 自身、`text:null`。成功回 `{ok:true,command:"tree",entryId,text,leafId,landing,message}`（幂等时不带 prompt、额外带 `unchanged:true`），`warnings?:["dangling_tool_call"]` 只在 `landing:"at"` 落点且路径上有未配对 toolCall 时出现（不阻断；与客户端口径一致）；当前 leaf 已是目标落点 ⇒ 幂等成功 `unchanged:true` 且不发 prompt。attach 只读会话：无 relay 连接 / 插件未声明 `ops:["rewind"]` / 旧插件 ⇒ `409 attached_read_only` + hint（回滚请在桌面端做）；relay 已连接且 `ops` 含 `"rewind"` 时，`/tree` 改经 Unix socket `control{op:"rewind",entryId}` 转发给桌面 owner（5s 等待 `control_result`；owner 成功并回 `leafId===expectedLeaf` 才 200，读侧先按文件 `pi-undo-pin`/overlay 幂等判定；错误映射：`busy`/`cancelled`→`409 busy`，`not_found`/`bad_request`/未知码→`400 invalid_command_args`，`no_host_api`→`409 attached_read_only`，5s 无结果→`409 busy` + hint「桌面尚未确认回退，结果可能已生效，请刷新历史确认」，同 session 单飞 in-flight 冲突→`409 busy` + hint「上一条回退仍在进行，请稍后重试」（不谎称未确认），等待中掉线→`409 attached_read_only` 不重试不 fork）、流式/压缩中 `409 busy` + hint（live 路径；attach 转发不预拒）、扩展未加载 `409 unsupported_native_command` + hint、entry 不存在 `400 invalid_command_args` + hint、**换叶未生效**（prompt 未被扩展处理 `disposition !== "handled"`，或复核 `leafId` 与目标落点不一致）`409 busy` + hint（hint 写明具体原因：未 handled / leafId 不一致）；`/tree` 与 `/clear`、queue/* 共用 per-session `withQueueLock`（FIFO，不交错）。语义与局限见「会话树与回滚」。**`POST /prompt` 语义不变**（不拦 slash，路由由客户端负责） |
| POST | `/v1/sessions/:id/lease` | device | web,android | stable | **通用会话续租端点（非插件能力）**：只续活动时间（重置空闲回收），**绝不 spawn**；回 `{ok,live,status}`；会话内窄令牌 `PI_HUB_TOKEN` 放行该通用端点 |
| POST | `/v1/sessions/:id/auto-compaction` | device | admin | stable | `{enabled:boolean}` 开关自动压缩 |
| POST | `/v1/sessions/:id/auto-retry` | device | admin | stable | `{enabled:boolean}` 开关自动重试 |
| POST | `/v1/sessions/:id/steering-mode` | device | admin | stable | `{mode:"all"\|"one-at-a-time"}` |
| POST | `/v1/sessions/:id/follow-up-mode` | device | admin | stable | `{mode:"all"\|"one-at-a-time"}` |
| POST | `/v1/sessions/:id/ui/:uiId` | device | web,android | stable | 回答扩展 UI 对话框：`{value}` / `{confirmed}` / `{cancelled:true}`；未知或过期 id 回 `409 unknown_ui_request`。`ui_request` 的 `input` 只增 `masked`/`sensitive`（boolean，缺省 `false`；服务端声明能力 `masked-ui-input`，Hub 通过 RPC `client_capabilities` 向 Pi 宿主声明客户端支持，宿主无能力声明时 fail-closed 不下发敏感提示）：`masked:true` 时客户端渲染密码框（`type=password`、不回显、禁自动填充），答案仍只经本端点回 pi，不落日志/不进事件负载；掩码/敏感输入的回答走传输门（TLS 或本机直连 `isLocalRequest`，或显式逃生阀 `PI_HUB_ALLOW_PLAINTEXT_SUDO_PASSWORD=1`），不满足 ⇒ `403 insecure_bridge_transport` 且 pending 以 `cancelled:true` fail-closed 结算（不把答案写回 pi）。**超时 fail-closed**：待答表 TTL = `ui_request.timeout + 5s`（`timeout` 缺省时 15 min）；到期 hub 自动向 pi 回 `extension_ui_response {id, cancelled:true}` 并移出待答表，之后回答一律 409。主兜底 = 扩展自带 timeout（pi 宿主到点返回 `confirm=false`/`select|input|editor=undefined`），hub 为二次兜底（见 `src/pi-session.mjs:374-395`） |
| POST | `/v1/sessions/:id/bridge/:reqId` | device | web,android | legacy | **服务端路由已退场（去插件化）；legacy（T9：sudo bridge 保留一个发布周期，新客户端不要用；密码输入改走 `ui_request` `masked:true` + `POST /v1/sessions/:id/ui/:uiId`）** 回答 sudo bridge 请求（三选一）：`{confirmed:boolean}`（仅 confirm）| `{password:string}`（仅 password，1..1024）| `{cancelled:true}`；成功 `{ok:true}` 不回显密码。未知/过期/已答 → `409 unknown_bridge_request`（首个答案胜出）；形态/kind 不匹配 → `400 invalid_bridge_answer`；password 答案不满足传输门（`req.socket.encrypted` 或本机直连 `isLocalRequest`，或显式逃生阀 `PI_HUB_ALLOW_PLAINTEXT_SUDO_PASSWORD=1`）→ `403 insecure_bridge_transport` 且使 pending fail-closed（不把密码写回 pi）；confirm/cancelled 不受传输门限制 |
| GET\|HEAD | `/v1/files?path=/abs/file[&session=<id>][&download=1]` | device | web,android | stable | 下载文件：**operator**（主令牌/设备令牌/本机回环直连 web cookie 默认/配对授权 cookie）可读该会话 cwd、`PI_HUB_UPLOAD_DIR`、`AGENT_DIR/state/**`、`AGENT_DIR/AGENTS.md`（全局工作说明，realpath 精确相等才放行）与 HOME/系统临时目录下的普通文件（agent 附件与报告）；**非 operator cookie**仍只可用 `PI_HUB_UPLOAD_DIR` 与 handoff briefs 窄口，带 `session=<id>` 一律 `403 session_files_require_token`。**敏感 denylist**：无论哪种身份，`CONFIG_DIR` 整棵（`token`/`devices.json`…）、`AGENT_DIR` 除 `state/**` 与根下 `AGENTS.md`（operator 单文件窄口）外整棵（`auth.json`/`models-*`/`mcp.json`/`settings.json`/`trust.json`/`agent-handoff.json`/`wechat-assistant`/`sessions`/`backups` …）与 HOME 级凭据位置（`.ssh`/`.npmrc`/`.netrc`/`.aws`/`.gnupg`/`.kube`/`.docker`/`.config/gcloud`/`.config/gh`/`.git-credentials` 等）**永不外泄**（含符号链接指向），命中即 `403 path_not_allowed`；operator 读出允许根之外也 `403 path_not_allowed`。支持 `Range`（`206` + `content-range`，语法坏/越界 `416` + `bytes */<size>`）与 `HEAD`；回 `accept-ranges: bytes`、`etag: "<size>-<mtimeMs>"`、`last-modified`、`content-disposition`（ASCII 回落 + `filename*=UTF-8''`）。错误：缺 `path` `400`、越界/命中敏感 denylist `403 path_not_allowed`、非 operator cookie 请求 cwd 根 `403 session_files_require_token`、只命中 cwd 而开关关掉 `403 session_files_disabled`、不存在 `404 file_not_found`、目录 `404 not_a_file`；每次成功下载写一行审计日志 `download <path> <size> <ip> <device:ID\|primary\|cookie>`（不打印文件内容） |
| GET | `/v1/files/list?session=<id>\|root=uploads[&dir=<相对>][&limit=200][&includeHidden=1]` | device | android | stable | 文件浏览：**只列一层**，`{root,dir,parent,entries:[{name,rel,isDir,size,mtime}],truncated}`；排序目录先 → `mtime` 降序 → 名字升序；默认跳过点文件与 `.git`（`includeHidden=1` 放开点文件，`.git` 永远不列）；`limit` 默认 200 / 上限 500；`..` 或绝对 `dir` → `400 invalid_dir`，越界 → `403 path_not_allowed`。**安全边界同上**：`session=<id>` 需 operator（非 operator cookie → `403 session_files_require_token`），`root=uploads` 对 cookie 可用；`CONFIG_DIR`/`AGENT_DIR` 子树 `403 path_not_allowed` 且**不出现在列举里**（目录自身与指向它的符号链接都会被跳过） |
| GET | `/v1/sessions/:id/state` | device | web | stable | `{state, live}`：live 时是子进程快照；**非 live 读会话文件/索引（不 spawn）**，`live:false`，`status:"idle"`、`pid:null` |
| GET | `/v1/subagents?session=<id>` | device | web,android | stable | **本会话的子代理计数**（客户端徽标「N 个（活跃 M）」的唯一真源）：`{session, total, active, states:{running,complete,failed,…,unknown}, degraded:{unversioned}}`。`total` = 本会话直接子代理的 run 数（父会话 `.jsonl` 里 `subagent` toolResult 提到的 runId ∪ 本会话的 `.active-runs` marker，按 `status.json.sessionId` 复核归属——相对路径按 `status.json.cwd` 拼绝对；归属接受**当前会话及其祖先链**（pi 会话头 `parentSession` + hub `handoffs.json` 的 fork/handoff 记录，深度上限 20 防环），所以显式 fork 出的子会话仍看得到父会话的 run；孙代理不算）；`active` = 其中 marker 还在且未被判死的；`states` = 状态直方图，v3 形状的非终态只有 `pid`+`bootId`+`/proc` 核得上活才报 `running`，否则降级 `unknown`（stale marker / `status.json` 缺失或损坏，一律不 500）。`lifecycleArtifactVersion` **缺失/非数字/其它值**的 run：不解析任何版本相关字段（`pid`/`bootId` 不看，既不判活也不判死），只信跨版本稳定的 `state` 值域 `running|complete|failed|partial|paused|stopped|rejected`；值域外的 `state` 报 `unknown`，这批 run 的条数记在 `degraded.unversioned`（只增字段，客户端可忽略）。**只读、不 listdir run 根、不读 `events.jsonl`**，与 `/v1/sessions/:id/stats` 完全解耦（不塞进 stats、不进 SSE emit 路径）；同 session 1 s 内复用同一快照。缺 `session` → `400 invalid_session`，未知会话 → `404 unknown_session`。**V2 面板**：加 `&agents=1&limit=<n>`（limit 缺省 20、上限 100，非法值 `400 invalid_limit`）额外返回 `agents:[{runId,label,agent,state,toolCount,turnCount,durationMs,startedAt,lastActivityAt,failureReason,alive,steerable,ownerSessionId,childSessionId,actions,actionsReason}]`（排序：活着的在前，同组按最近活动降序；缺字段一律 `null`、不填 0；`failureReason` 只在失败态给一行）与 `truncated`/`source`/`scannedAt`；仍与 V1 同一次快照派生、不额外读盘。**只增字段 `steerable`/`ownerSessionId`**（血缘可见 ≠ 可操作）：`ownerSessionId` = `status.json.sessionId` 解析出的归属会话 id（解析不出是 `null`）；`steerable` 只在归属会话 == 当前 `session` 时为 `true`。祖先/fork/handoff 继承来的 run 仍进 `agents[]` 供展示，但 `steerable:false`（跨进程 handoff 下 pi-subagents 不继承 ownership；hub 无从确认同进程 succession，按保守口径判）；终态/非 running 仍由 `alive`/`state` 门与 `POST .../steer` 的 `409 not_alive` 单独拦。**只增字段 `caps`**（dispatch-r6）：`["subagent-steer"]` = 宿主命令表里有 `source:"extension"` 的 `subagents-steer` 且目标会话没有 per-session 关闭扩展（`extensions:"none"` ⇒ 空数组；旧宿主仅在命令行缺 `source` 字段时按名称回退，显式 `null` 不回退）；此位只表示可发现通道，不代表父会话有写权，缓存沿用 `listCommands()` 的 5 min（冷缓存时最多每 5 min 一次 `get_commands` spawn；5 s 轮询本身不新增 spawn）；不置位时是**空数组**（旧服务端缺字段），客户端缺字段/空数组都当不可用。**只增字段 `actions`/`actionsReason`**（D27 第 4 条过渡形状）：每条 `agents[]` 只增多 `actions: string[]`（当前仅含 `"steer"` 或空数组）与 `actionsReason`（复用既有拒绝码集合：可用 `"ok"`；不可用按归属/状态/通道依次为 `"not_steerable"` / `"not_alive"` / `"server_no_steer"`，与 `POST .../steer` 的 409 语义一致）；终态 run 不再含 `steer`；`caps`/`agents[].steerable` 字段照旧保留（客户端有 `actions` 用 `actions`，缺字段回退 `caps+steerable`）。子会话索引登记按**未截断全量快照**做（`limit` 只截断 HTTP 响应 `agents[]`，小 limit 请求不会清掉截断线外的只读子会话登记） |
| POST | `/v1/subagents/:runId/steer` | device | web,android | stable | **子代理插话**（dispatch-r6，通道 A）：`{session:"<父会话 id>", text:"<单行文本>", childId?}` → `202 {accepted:true, runId, channel:"prompt"}`。实现 = 在该 run 的**父 live 会话**上投一条 `/subagents-steer <runId>[ --child <childId>] <text>`，由 pi-subagents 注册的斜杠命令消费（pi 回 `disposition:"handled"`，不触发模型轮）；**不**写 run 目录的 `control/steer-requests/`（插件私有格式）。`runId` 的作用域 = 该 `session` 的 `agents[]`（`limit=100`，超出即 `404 unknown_run`），`runId` 只有 UUID 形状才可能在表里 ⇒ 非 UUID 一律 `404 unknown_run`。`childId` 只认 workflow child key / child run id / `step:<i>`（透传 `--child`，由插件调 `resolveAsyncStatusChild` 解析；不合法时由插件回 `steer_rejected`）。失败码共七个（专属文案 + 兜底见两端 `subagent.steer.*`/`error.*` 键表）：`404 unknown_run`（run 不在该会话 `agents[]`）、`400 invalid_session`（`session` 缺失/空）、`400 invalid_text`（`text` 空/纯空白/超 128 KiB）、`409 not_steerable`（run 的归属会话不是当前 `session`，如祖先/交接前旧会话的 run；**直接拒绝、不向当前 pi 投命令**）、`409 not_alive`（`alive:false` 或 `state` ∉ `running`/`queued`）、`409 server_no_steer`（无 `source:"extension"` 的 `subagents-steer` 命令 / 目标会话 per-session 关闭扩展 / 父会话 attach / 父会话非 live）、`409 steer_rejected`（`disposition !== "handled"` 或 pi 拒绝；错误文案固定脱敏，不回显 pi 原始 error 文本）。仅当前会话**直接拥有**（`agents[].steerable === true`）的 run 才保持原 `202` 路径与逐字节 `/subagents-steer <runId>[ --child <childId>] <text>` 报文。每次 steer 调用按 Q7 写既有 `command-audit` 仅元数据（command/source/sessionId/resultCode/durationMs；绝不记 text/childId/参数原文）。**两条已声明局限（见下方「子代理插话的局限」）** |
| GET | `/v1/sessions/:id/stats` | device | web,android | stable | `{stats:{userMessages,assistantMessages,toolCalls,toolResults,totalMessages,tokens,cost,contextUsage,tokensPerSecond,cacheHitRate}}`：live → `get_session_stats`；**非 live 由会话文件消息聚合，`contextUsage:null`（不 spawn）**。`tokensPerSecond` = `tokens.output / 生成耗时秒`（无 assistant `durationMs` → `null`；live 的耗时同样取自会话文件里 assistant 的 `durationMs`），`cacheHitRate` = `cacheRead/(input+cacheRead)` 的 0..1 数字（分母 0 → `null`），两个字段只增不改 |
| GET | `/v1/sessions/:id/entries?since=&limit=N` | device | admin,web,android | stable | live → 追加顺序的原始条目（含压缩前历史与被放弃分支）→ `{entries,leafId,nextSince}`，`since` 传上次的 `nextSince`，游标失效 → `409 {code:"stale_cursor"}`；**attach（AttachedSession）→ 读会话文件原始记录（过滤 `type:"session"` 头行）**，`leafId` 按记录顺序跟踪（普通带 `id` 记录 ⇒ 该 id；`type:"custom" && customType:"pi-undo-pin"` 且 `data.v===1`、`data.at` 为 `null` 或存在的 entry id ⇒ `leafId=data.at`，坏 pin 忽略；control 成功/leaf_changed 的 leaf overlay 在 tail 读到新记录前优先，新记录落盘后回到文件权威），`since` 不在 entries id 中 ⇒ `409 stale_cursor`（命中则回 `since` 之后追加的记录），`nextSince = leafId ?? since`；**非 live → 不 spawn，读会话文件原始记录（过滤 `type:"session"` 头行）→ `{entries,leafId,nextSince}`**（`leafId` = 文件末条树条目 id，无则兜底取最后一条带 `id` 的非 session 记录，再无不 `null`；`nextSince = leafId ?? since`；无文件/空文件 → 空集不 500） |
| GET | `/v1/commands` | device | web,android | stable | `{commands:[{name,aliases,usage,description,source:"builtin",supported,hint}] + 扩展项}]`：**pi 内置斜杠命令在前**（`source:"builtin"`，`supported:false` 时带中文 `hint`；见 `src/native-commands.mjs` 的 `BUILTIN_COMMANDS`），后面跟原来 `get_commands` 的扩展命令 / prompt 模板 / skill（字段不变；缓存 5 min）。**只增字段 `subcommands`**（slash-subcommand-r1）：宿主 `get_commands` 行若自带 `subcommands:[{value,description?}]` 则原样透传（additive 字段，hub 不附加、不覆盖、不维护任何插件子命令表；宿主不返回则不带该字段）；老客户端忽略即可 |
| GET | `/v1/extensions` | device | android | stable | `{extensions:[{path,ok,error?}],extras:[...],source,mode}`：`extensions` 是显式 `-e` 列表（真源 `pi-args.extensionPaths()`；`ok` = 路径存在），`extras` 是除扩展外的启动参数，`mode` ∈ `all`（默认，不传 `--no-extensions`）/ `explicit`（白名单）/ `none`（`PI_HUB_EXTENSIONS=off`）；单会话覆盖入口见 `POST /v1/sessions {extensions:"all"|"none"}`（`"none"` 仍加载 hub 自带 hub-tree；原 hub-sudo-gate 已删除） |
| GET | `/v1/plugins` | device | android | stable | **主机插件只读清单**：`{host:{agentDir,settingsPackages,extensions,npmPackages,localPackages,counts:{skills,prompts,themes,mcpServers},errors,truncated?},hub:{loaded,extras,source},clientIntegrationPoints}`；字段语义：`settingsPackages` = settings.json `packages[]` 声明的 **pi install 插件**，`extensions` = 本地扩展目录，`localPackages` = 本地包，`npmPackages` = `agentDir/npm/node_modules` 下**未被 settingsPackages 声明**的 **npm 直接装包/依赖**（只读，不是 pi 插件，不计入插件数，不可在此删除；`hasPiManifest` 只认 `package.json` 的 `pi` 字段，`keywords` 含 `pi-package` 不算）；每段 ≤200 条；`hub.loaded` ≡ `/v1/extensions.extensions`；不写任何主机配置、不安装/卸载、不 spawn。**边界：通用 pi 资源只读清单，不是自研插件能力/权限注册表**；不声明 per-plugin 能力/权限/失败语义（插件能力归插件自身）；已退场的 per-plugin 管理路由仍回 `404 no_route` |
| GET | `/v1/plugins/search?q=<query>` | device | web,android | stable | **服务端已退场（去插件化；契约行冻结保留，路由已删除）** **插件候选搜索**（只查不装）：`q` trim 后 1..200 字、禁控制字符/换行、禁以 `-` 开头；operator 门（同 `pi-model-config-gateway-put`，未授权 cookie → `403 operator_required`）；回 `{query, results:[{source,name,kind,version,description}]}`（`kind` ∈ `npm`/`github`，最多 10 条，npm 源 `npm:<name>`，GitHub 源 `git:github.com/<owner>/<repo>`，`version` 可为 `null`）；npm view / npm search 与 GitHub `git ls-remote --heads` 全部固定 argv 无 shell；结果仅候选，安装必须走确认后的 `POST /v1/plugins/install`；错误 `400 invalid_plugin_query`、`502 plugin_search_failed` |
| POST | `/v1/plugins/install` | device | web,android | stable | **服务端已退场（去插件化；契约行冻结保留，路由已删除）** **安装插件/扩展**：body `{source}`（仅 `npm:<pkg>[@ver]` 或 GitHub 源 `git:github.com/owner/repo[@ref]` / `https://github.com/owner/repo`；`github:owner/repo` 规范化为 `git:github.com/owner/repo`）；operator 门 + cookie 写需 `x-pi-csrf` + 主机串行；执行 `pi install <source>`（固定 argv、非交互、`PI_CODING_AGENT_DIR=AGENT_DIR`、硬超时）；回 `{ok:true, source, action:"installed"|"already-installed", outputTail, plugins}`（`plugins` 为 `GET /v1/plugins` 全量快照）；错误 `400 invalid_plugin_source`、`409 plugin_operation_busy`、`500 plugin_install_failed` |
| POST | `/v1/plugins/remove` | device | web,android | stable | **服务端已退场（去插件化；契约行冻结保留，路由已删除）** **卸载已配置插件/扩展**：body `{source}`（源规则同 install，且必须是当前 `settings.json` packages 已配置项，兼容 string 与 `{source}`）；operator 门 + cookie 写需 `x-pi-csrf` + 主机串行；执行 `pi remove <source>`（固定 argv、非交互、`PI_CODING_AGENT_DIR=AGENT_DIR`、硬超时）；回 `{ok:true, source, action:"removed", outputTail, plugins}`；错误 `400 invalid_plugin_source`、`404 plugin_not_installed`、`409 plugin_operation_busy`、`500 plugin_remove_failed` |
| POST | `/v1/sessions/:id/queue/clear` | device | web,android | stable | 清空排队消息 → `{steering,followUp}`（返回被移除的文本）+ 只增 `items`/`version`（清空后 `items:[]`） |
| GET | `/v1/sessions/:id/queue` | device | web,android | stable | **只读**hub 影子队列快照 `{steering,followUp,items,version,known}`：不触发 clear、不 spawn、不写 pi；`known:false` = 该 live 会话还没观测过可信快照（items=[]/version=0，不伪造）；旧服务端 404、旧客户端不发即可 |
| POST | `/v1/sessions/:id/queue/move` | device | web,android | stable | 移动/切换排队消息 kind：请求 `{id?\|from:{kind,index}, expectedText?, to:{kind,index?}, expectedVersion?, opId?}`。`expectedVersion` 缺省或为 `null` 均视为未提供（不做 CAS）。定位：`id` 优先，找不到时用 `from`（都没有/形状错 → `400 invalid_queue_move`）；**`id` 不可解析的错误码取决于是否已有可信快照**：`known:true`（含 `needsReconcile:true` 的影子真值）→ `409 queue_conflict`（`id` 确已不在），`known:false`（首次建快照，尚无 id 可解析）→ `400 invalid_queue_move`（给了 `from` 则回退）。同 kind **先移除源项再按下标插入**（`to.index` 上界 = 删源后长度，`to.index === 删除前长度` 视为末尾；同 kind 省略 `to.index` → `400 invalid_queue_move`）；跨 kind 省略/为 `null` 的 `to.index` → **保持原相对位置** 钳制 `min(fromIndex, 目标组当前长度)`（用户 2026-12-19 裁定）；no-op（同 kind 归一后同位置）在 `clear_queue` 之前直接 200 不触碰 pi；响应 `{steering,followUp,items,version}`；冲突 `409 queue_conflict` 带 `error.data.current`；不可动 `409 queue_entry_not_movable` |
| POST | `/v1/sessions/:id/queue/remove` | device | web,android | stable | `{id? \| kind:"steering"\|"followUp", index}` → `{steering,followUp,items,version}`（撤回一条，返回重投后的新队列）；`kind` 非法 → `400 invalid_queue_kind`，下标越界/非整数 → `400 invalid_queue_index`；`known:false` 下 `id` 不可解析，给了 `kind`+`index` 就回退，否则 `400 invalid_queue_move` |
| POST | `/v1/sessions/:id/queue/update` | device | android | stable | `{id? \| kind,index,text}` → `{steering,followUp,items,version}`（编辑一条）；空/纯空白 `text` → `400 invalid_queue_text`；`known:false` 下 `id` 不可解析同 `remove`（回退 `kind`+`index`，都没给 → `400 invalid_queue_move`） |

**排队消息链路（queue-reorder-r1，服务端虚拟队列层；诚实口径）**：pi RPC 只有 `clear_queue`（一次拿全量并清空），
没有单项删除/修改/改序。hub 用「per-session 队列锁 → 预检 → 冻结影子并置帧保持 → `clear_queue` 拿真实全量 →
内存里改一项（`src/queue-ops.mjs`）→ 按原顺序/原行为（steering→`steer`、followUp→`follow_up`）逐条 `await` 重投 →
校验终快照」实现，并在操作结束/失败后统一 emit **一帧**权威 `queue`（含 `items`/`version`，hold 期间的中间帧一律不泄露）。

- **hub 影子与 id**：每个 live 会话维护 `queueShadow`（`items` 带 hub-scoped id、`source`∈user/system/unknown（不产 `plugin`）、`sourceTag`、`locked`；`version` 每次权威帧/操作成功 +1，首次可信快照为 1）。`GET /queue` 的 `known:false` 如实回 `{items:[],version:0}`。影子只在内存，hub 重启/会话重开后 id 重建（用户 2026-12-19 裁定接受）。
- **锁覆盖**：`queue/clear|remove|update|move`、`POST /command` 的原生 `/clear`、`steer`、`follow-up`、带 `streamingBehavior` 的 `prompt` 共用同一把 per-session FIFO 锁；带队列写入语义的 prompt/steer/follow-up 只持短窗口（默认 5 s，`PI_HUB_QUEUE_LOCK_PROMPT_WAIT_MS` 可配），窗口内收到响应或观测到 `queue` 帧即释放，超时则释放并把影子标 `needsReconcile:true`（下一帧/下次操作取真实快照对账后清掉）。
- **重投校验**：每条重投都校验 pi 响应 `disposition === "queued"`（`handled`/抛错即失败）；全部重投后再比对终快照与期望队列；不等/失败 → `restoreQueue(原快照 ∪ 窗口内观测到的外部新增)` → `500 queue_rewrite_failed`（`error.data.current` 带最佳已知快照）。`queue/move` 与 `queue/update` 若目标文本以 `/` 开头在 `clear_queue` 之前就拒（`400`），不把清空后的队列推进必败路径。
- **残余窗口与丢失面（诚实声明）**：pi 进程内扩展（`sendCustomMessage`/直接 `sendUserMessage`）与 `pi-mailbox` 在 clear→重投之间的注入不受 hub 锁约束（影子对账/回滚会尽量保留观测到的外部新增）；`clear_queue` 不回图片、也清掉不进 `queue_update` 的隐藏项（`sendCustomMessage`）；用户 2026-12-19 裁定本轮接受现状 + 客户端在首次改序/切 kind 前弹确认警告。pi 空闲（无 active run）时重投项可能停在队列里直到下一次 prompt/continue（现状，非本设计引入）。
| POST | `/v1/sessions/:id/retry/abort` | device | admin | stable | 中止正在等待的自动重试 → `{ok:true}` |
| POST | `/v1/sessions/:id/export` | device | web,android | stable | 导出会话 → `{path,size}`；`request.format`：`html`（缺省，pi `export_html`）\|`md`（正文+工具行）\|`txt`（仅用户/助手正文，不含工具）；落 `PI_HUB_UPLOAD_DIR/exports/`，忽略客户端给的 `outputPath` |
| GET | `/v1/sessions/:id/thinking` | device | web,android | stable | `{level, levels, model}`（`get_state` + `get_available_thinking_levels`） |
| GET | `/v1/thinking` | device | web,android | stable | 新会话生效值 `{model,level,levels}`（pi 探测缓存 5 min），另含可选 `defaultModel`、`defaultThinkingLevel`（Hub 配置，`null` 跟随 pi） |
| POST | `/v1/settings/session-defaults` | device | web | stable | operator；`{defaultModel?,defaultThinkingLevel?}` 至少一项，省略不变，`null` 删除对应覆盖。模型须匹配可用的 `provider/id`，档位为 `off/minimal/low/medium/high/xhigh/max`，由 pi 按实际模型调整。非法值 `400 invalid_settings`；回同 GET，含两项配置。不改变 pi 配置或已有会话。 |
| POST | `/v1/sessions/:id/fork` | device | web,android | stable | `{entryId?\|userIndex?}` 分叉或 `{clone:true}` 复制分支；**锚点优先 `entryId`**，`userIndex` 仅在客户端已完整加载历史时可信（服务端经 `get_fork_messages` 按序号解析）。两者都给了锚却解析不出 → `400 fork_anchor_unresolved`（**不再静默改锚**成「最后一条 user 消息」）；两个都没给才回退到「最后一条 user 消息」。响应 `{cancelled, anchor, text, session}`：`anchor` = `"entryId"\|"userIndex"\|"lastUser"`（`clone:true` 时是 `"clone"`）告诉客户端实际用了哪种锚点。返回新 `session`，同一子进程改挂新 id。hub 自己记一条 fork 血缘（`relation:"fork", source:"hub"`，与 pi 会话头 `parentSession` 去重），并向所有 SSE 客户端广播 `session_added`（`reason:"fork"`）。有活跃子代理（`subagent-runs` 的 `active > 0`）时 preflight 回 `409 busy` + hint（等子代理结束或改走回滚）；pi 侧 `session_before_fork` 语义不变 |
| GET | `/v1/workspace?path=/abs/dir` | device | web,android | stable | `{path, exists, isDir}`；加 `&list=1` 额外返回 `{home, entries:[{name,isDir}]}`（只列一级、目录优先、上限 500，移动端路径联想用） |
| DELETE | `/v1/sessions/:id[?delete=1]` | device | web,android | stable | 停进程；`delete=1` 连会话文件一起删（并清掉该会话的不活跃标记）。删除前先读 owner 指针：被其它活进程持有 → `409 session_locked` 且文件保留。**Q7 方案 A**：写路径归 operator（未授权 cookie → `403 operator_required`） |
| POST | `/v1/doctor` | device | admin | internal | 诊断重跑：能否起 pi、模型表能否读到。**session-ops-panel-r1 Phase 1 起归 operator 门**（未授权 cookie → `403 operator_required`）且每身份 5 次/分（`429 rate_limited`）；普通只读走 `GET /v1/admin/diagnostics` 的缓存结果 |
| POST | `/v1/pair/code` | local | cli | stable | **本机管理**（loopback + 主令牌）：生成 6 位配对码 → `201 {code,expiresAt}`；TTL 5 min、单次消费、同时最多 8 个未消费码（第 9 个 `429 too_many_codes`）、每 IP 10 次/分（`429 rate_limited`） |
| POST | `/v1/pair/claim` | none | android | stable | **无鉴权**（每 IP 10 次/分）：`{code, name, platform, token}` → `200 {ok,deviceId,deviceName}`；`token` 由客户端生成（32 B，base64url 43 字符），服务端只存 `tokenSha256`，响应不回显 token；**TLS 开启时响应附 `tlsFingerprint`**（证书 SHA-256，`AB:CD:…` 冒号分隔，与 `/v1/health.tls.fingerprint256` 同值）供 App 落盘后做 pinning，TLS 关时该键不出现；错误：`400 invalid_name/invalid_platform/invalid_token/invalid_code`、`401 invalid_code`、`409 code_used`、`410 code_expired`、`429 code_locked/rate_limited` |
| POST | `/v1/pair/request` | none | admin | legacy | **legacy** 设备配对第一步（**无鉴权**）：`{name, platform, publicKey}`，公钥是 base64 X.509(SPKI) DER 的 EC P-256 → `201 {pairId, code, expiresAt}`；TTL 5 min，每 IP 10 次/分 → `429 rate_limited` |
| GET | `/v1/pair/status?pairId=` | none | cli | legacy | 轮询配对结果（无鉴权）：`{status:"pending"\|"approved"\|"denied"\|"expired", deviceId?, token?, deviceName?}`；token 只交付一次（首取后 60 s 内可重取，之后 `410 pair_token_expired`） |
| GET | `/v1/pair/pending` | local | cli | legacy | **legacy 本机管理**（loopback + 主令牌）：`{pending:[{pairId,code,name,platform,createdAt,expiresAt,status}]}` |
| POST | `/v1/pair/approve` | local | cli | legacy | **legacy 本机管理**：`{code}` → `{id,name,platform,createdAt,lastSeenAt,revoked,fingerprintShort,deviceId,token}`（token 只回这一次） |
| POST | `/v1/pair/deny` | local | cli | legacy | **legacy 本机管理**：`{code}` → `{ok:true}` |
| GET | `/v1/devices` | primary | android,cli | stable | 主令牌：`{devices:[{id,name,platform,createdAt,lastSeenAt,revoked,fingerprintShort}]}` |
| DELETE | `/v1/devices/:id` | primary | android,cli | stable | 主令牌：吊销（`:id` 也可传 name）→ `{ok:true, device}`；已吊销再调幂等 |
| GET | `/v1/settings` | device | web | stable | 读取 hub 设置（`maxLive` 软上限）。回 `{settings, effective, limits, live:{count, cap}, file, error}`，**`live.cap=0` 表示不限**（调用方按容量判定时必须把 0 当 unlimited，不能当 0 槽位）；`effective.value` 是生效上限 |
| POST | `/v1/settings` | device | web | stable | 写入 hub 设置（`maxLive` 软上限）。**Q7 方案 A**：写路径归 operator（未授权 cookie → `403 operator_required`）；`GET /v1/settings` 仍 cookie 可读。`{maxLive:number|null}`（null 删项回落 env/默认，0=不限）；回体同 GET |
| GET | `/v1/reach` | device | web,android | stable | 客户端/网页向导可达性探测（需鉴权，别裸奔内网 IP） |
| GET | `/v1/admin/status` | primary | web,android | stable | 运维卡/重启控制台 + 只读运维面板概览：版本/模式/开关/中断与 live 会话（默认主令牌/设备令牌；**Q6** 主机侧只读开关开启后 cookie GET 只读可读，`updateHint=null`/`canOperate=false`）。**只增**（session-ops-panel-r1 Phase 1）：`service`（版本/skew/pid/listen/mode/restartable/modeReason/systemd/systemdAt）、`counts:{live,working,parked,inactive,revivable}`（聚合范围 = liveSessions 的 live 行；live-only 聚合下 `revivable` 恒 0，全量 closed/external 聚合留 Phase 2，复核 P2-6）、`canOperate`；liveSessions[] 增权威 SessionView 字段 `presence/work/owner/externalOwnerAlive/handedOffTo/parked/revivable/revivableReason`（旧字段逐字段保留）；既有 live 行明细 `preview/cwd/pid/liveness/inactive/meaningful/resumeEligible/resumeSkipReason`（含空会话）；interrupted 行 `resumeSelected`（本次是否勾选重建）/`prompt`（per-session 继续提示）/`continueNotified`/`reason` |
| POST | `/v1/admin/settings` | primary | android | stable | 运维卡设置 `{resumeAfterRestart}`；写路径归 operator（未授权 cookie → `403 operator_required`） |
| POST | `/v1/admin/restart` | primary | android,cli | stable | 重启 hub（`confirm=restart`）→ 202 + restartId。**只增**请求字段：`resumeSessions`（白名单数组，`[]`=一个都不重建，不给=全部可重建）与 `resumePrompts`（`{sessionId: text}` per-session 继续提示覆盖）；响应只增 `selectedSessions`；形状不对 → 400 `invalid_resume_selection` |
| GET | `/v1/admin/restart/:id` | primary | android | stable | 轮询新进程是否 ready |
| POST | `/v1/admin/update` | primary | android | stable | 自更新（`confirm=update`；默认开启，`settings.allowSelfUpdate=false` 或 `PI_HUB_ALLOW_SELF_UPDATE=0` → 403）。**只增**请求字段 `resumeSessions` / `resumePrompts`：重启阶段按重启控制台勾选重建（安装完成时对届时仍 live 的会话生效） |
| GET | `/v1/admin/update/:id` | primary | android | stable | 安装日志尾巴与退出码 |
| GET | `/v1/admin/diagnostics` | primary | web | stable | 运维诊断只读（session-ops-panel-r1 Phase 1）：`{ok,at,operator,redacted?,config:[{key,value,source,file?}],paths:{configDir,sessionsDir,agentDir,logFile},logTail:{file,bytes,text},doctor?,systemd,systemdAt,autoStatus,unknownEvents}`；`?logBytes=8192`（上限 64KB）；永不含主令牌/设备令牌/设备哈希（日志尾巴脱敏 Bearer/长十六进制）。**Q6**：默认 cookie → `403 admin_requires_token`；主机侧只读开关开启后 cookie GET 只读可读但 `redacted:true`（无 `logTail/paths/配置文件路径`；doctor 缓存剥离 `sessionsDir.path`/`pi.sessionFile` 且错误串脱敏，复核 P2-1）；完整诊断恒限 operator。重跑诊断走 `POST /v1/doctor`（operator + 5 次/分），本端点只回缓存结果 |

> **重启重建会话（`interrupted.json` / `resumeAfterRestart`）**：默认开启（三源都未给值即 `true`，显式 `false` 仍生效）；
> 重启后按开关只 `registry.open()` 重建 idle 会话；
> 重建成功（`resumed`）的会话会收到一条系统提示 `【pi:restart:resume】…继续…`（明确告知重启中断了正在运行的子代理、
> 未完成的子代理请重新派发；同一 sessionId 一次，5s 超时，
> 失败记 `continueSkipped` 不拖垮其它会话；skipped/`resume:false` 不投）。更新命令走非交互 env 与短超时。

> **自动标题**：显式名称优先；`preview` / `firstUserText` 按顺序取第一条非空 `role=user` 文本，截到 160 字，不按正文或通知标签选消息。`custom_message` 不是 user。空会话判定与正文搜索仍独立排除系统通知。

> **`GET /v1/sessions?q=`（会话搜索，只增参数，`protocolVersion` 仍为 1）**：`q` 非空白时按**会话名 + 首条用户消息摘要（`preview`，截到 160 字，匹配前剥掉尾部 `[附件] <path>` / `📎 <name>` hub 附件尾注）+ 工作区路径（`cwd`）**做大小写不敏感子串匹配，只返回命中的行；**已移动/已删除工作区的旧会话（行 `cwdExists:false`）不当作搜索命中**（2026-12-24 Bug 1）；`total` 只数命中行、`truncated` = 还有命中未返回，`limit`/`before`/`hide_empty` 的叠加语义一字不变（过滤在 `hide_empty` 之后、`before` 游标之前，所以「加载更早」翻的是命中集）。无 `q` 或 `q` 纯空白 ⇒ 响应与不带该参数**逐字段相同**；`?live=1` 分支不认 `q`（仍是 registry 快照）。行数据全部来自 3 s 扫描缓存（`listSessions` 快照），搜索不触发全库重扫。**只增** 每行 `cwdExists`（布尔，缺省 `true`）：会话头里的工作区目录当前是否真实存在；抽屉非搜索态/搜索态也用它隐藏已移动工作区的旧会话（`false` 不列组）。验收：`test/sessions-query.mjs`（命中/未命中/`limit` 叠加/无 `q` 逐字段相等 + 阴性控制：匹配改成只查会话名 ⇒ 工作区命中用例红）。

> **`GET /v1/sessions/search`（会话正文搜索，只增端点，`protocolVersion` 仍为 1）**：与 `GET /v1/sessions?q=` 彻底分开——后者继续只吃列表行字段（名/首条摘要/工作区路径，响应逐字段不变），本端点才读会话正文。`q` 大小写不敏感子串（整串、不拆词/正则/模糊），trim 后 2..200 字、禁控制字符/换行；`scope` 逗号分隔白名单 `title,text,id,thinking,tool`（缺省 `title,text`；空/重复/未知 token 均 `400 invalid_q`）：`id` 匹配会话 ID 子串（大小写不敏感），`title` 复用 `/v1/sessions?q=` 口径（会话名 + 剥附件尾注的首条摘要 + `cwd`，`cwdExists:false` 不算），`text` = user+assistant 正文（附件尾注剥离、`【pi:…】` 系统通知不算正文），`thinking` = assistant thinking，`tool` = toolResult 文本 + toolCall 参数/工具名；后两者默认关，只有 scope 显式含才搜。只搜活动路径（旁支不算）、不搜 subagent 嵌套目录、空会话与 `cwdExists:false` 不命中。命中行 = 一个会话（三层去重：会话级 / 同 `entryId` 一条片段 / 同会话重复文本只留最早一条且 `hitCount` 累加）；每会话最多 3 条片段（`matches[]` 最多 3 条，ID 命中只返回 ID 片段（`role`/`blockType` 均为 `id`，`entryId`/`turnIndex`/`messageIndex` 为 null，`hitCount` 只计 ID）；否则正文优先，再退回 `blockType:"title"` 的标题片段），片段 = 空白折叠后的单行窗口（±40 字，含省略号总长 ≤140 字）+ `matchStart`/`matchLen` 高亮偏移（相对 `snippet`）。窗口内排序 `bestRole`（`id` > `user` > `assistant` > `toolResult` > `title`）→ `updatedAt` 倒序 → `sessionId` 升序。仅查 `id`、`title` 或二者组合不扫描正文，不消耗正文预算。`cursor` = base64url(`{u,i}`) 不透明游标（按 `updatedAt` 倒序/id 升序严格续翻；坏游标 `400 invalid_before`）；`limit` 默认 20 / 上限 50（越界只夹，非正整数 `400 invalid_limit`）；`cwd` 按 POSIX 归一化精确相等过滤。**每请求预算**：200 文件 / 32 MB 字节（触顶 `truncated:true` + `nextCursor`，`total` 只是本次窗口命中的会话数 = **下界**，客户端不得当全量计数）；单文件 >64 MB 跳过并记入 `budget.skippedLarge`（诚实计数不静默消失）。**限流与单飞**：每身份 30 次/分 → `429 rate_limited` + `Retry-After`；全局单飞 1 个正文搜索（同参数并发复用同一结果，不同参数 `429 rate_limited`）。**缓存**：仅服务端内存 LRU（64 MB / 256 条，键 `(file,mtimeMs,size)` + 口径版本），不落盘、不写浏览器存储；异步读文件并逐文件让出事件循环。常量真源 = 契约 `shared.sessionSearch`（服务端副本 `src/session-search.mjs#SESSION_SEARCH`，`check-protocol` 对齐）。验收：`test/sessions-body-search.mjs`。

`listen` 是**真的在监听**的地址（`server.address()`），不是配置里写的那个：systemd unit 的
`Environment=PI_HUB_HOST` 会覆盖 `listen.json`，`pi-hub status` 以这个字段为准纠正展示
（否则会打出一个没人监听的地址，手机照着填必然连不上）。

### 子代理插话（`/v1/subagents/:runId/steer`，dispatch-r6；**2026-12-28 已恢复**）

> **恢复说明**：`/v1/subagents` 与 `/v1/subagents/:runId/steer` 路由、`src/subagent-runs.mjs` 与
> `test/subagents*.mjs` / `test/subagent-steer.mjs`、web 子代理面板/只读页/steer 已恢复（用户在业务收缩后要求保留子代理适配）。

通道只有一条（可行性依据见 `docs/archive/dispatch-r5/R1-STEER-FEASIBILITY.md`）：hub 在自己 spawn 的
**父 live 会话**上投一条 `/subagents-steer <runId>[ --child <childId>] <text>`，由 pi-subagents 注册的斜杠命令经
pi 的命令派发消费（回 `disposition:"handled"`，**不**触发模型轮，也不往会话里塞用户消息）。
**不**写 run 目录的 `control/steer-requests/*.json`：那是插件内部格式（`requestAsyncSteer` 未导出），
升级可无声改形状，hub 不承担写坏 run 目录的责任。同理，attach（桌面 TUI 持有写权）的父会话走不到命令派发
（hub 的 prompt 在那里只进主人信箱，即用户消息），所以那种情况下端点回 `409 server_no_steer`。

**已声明的两条局限（不假装）**：

1. **多行会被压成一行**：`/subagents-steer` 用 `args.trim().split(/\s+/).join(" ")` 解析参数，换行会被折成空格。
   所以端点只承诺单行语义：`text` 里的换行不保真，客户端应按「一句话插话」用（单行输入框）。
   （工具/文件通道保留换行，但那条路不是 HTTP 入口。）
2. **只承诺 `202 accepted`，不承诺 `delivered`**：`202` 只表示命令被 pi 消费（`disposition:"handled"`），
   `requestId` 由插件内部生成、拿不到；真正的「子代理收到」只能靠插件自己的
   `status.json.steering.recent[]` / `events.jsonl` 里的 `subagent.steer.delivered`，hub 本批不代它承诺。

作用域、血缘与归属（三条独立门，缺一不可）：
- 可见性：`runId` 必须在该 `session` 的 `agents[]` 里（`GET /v1/subagents?agents=1&limit=100` 同一批，
  `limit=100` 是上限）；超出这一批或不是 UUID 形状一律 `404 unknown_run`。
- 归属可操作性：`agents[]` 仍会展示血缘祖先（fork/handoff）发起、当前 session 看得见的 run，但只有
  **当前会话直接拥有**（`status.json.sessionId` 解析出的归属会话 id == 当前 `session`）的 run 才
  `steerable:true`；祖先/其他会话的 run 是 `steerable:false`。`POST .../steer` 对 `steerable !== true`
  直接回 `409 not_steerable`，**绝不**向当前 pi 注入 `/subagents-steer`。为什么保守：pi-subagents 的
  run ownership 只认同进程 succession 链；hub handoff 是新 spawn pi 并停旧进程（跨进程），插件不继承
  ownership 且没有受支持的跨进程继承入口，若照旧投命令会被插件的 `ownsRun` 拒收并落 `isError`，
  hub 却回 202 就是谎报。`owner` 缺失/解析不出同样 `steerable:false`（不靠 `parentSession` 血缘猜归属）。
- 状态门与通道：`alive:true` 且 `state ∈ running|queued` 才可 steer（否则 `409 not_alive`）；
  能力位在 `GET /v1/subagents` 的 `caps:["subagent-steer"]`（= 命令表里有 `source:"extension"` 的
  `subagents-steer` 且目标会话未关闭扩展；旧宿主命令项缺 `source` 字段时按名称回退）。`caps` 仅用于发现，
  不能替代父会话写权和逐行检查。旧服务端缺 `actions` 时，客户端只在 `caps` 含该能力且
  `agents[].steerable !== false` 时允许引导。
  **动作可用性过渡形状（D27 第 4 条，additive）**：`agents[]` 每条只增 `actions: string[]`（当前仅
  `"steer"` 或空数组）与 `actionsReason`（`"ok"` / `"not_steerable"` / `"not_alive"` / `"server_no_steer"`，
  与 409 码同一集合与判定顺序），由服务端按 `alive`/`state`/`steerable`/`caps` 和父会话写权统一算出；
  父会话非 live 或为 attach 时即使 `caps` 仍有能力位，动作也为空（`server_no_steer`）；终态 run 的
  `actions` 不含 `steer`。客户端优先读 `actions`，旧服务端缺字段时回退 `caps+steerable`；详情层在
  `alive` 期间按 ≥5 s 节流重拉既有 `GET /v1/subagents?agents=1`（不新增端点/SSE）刷新选中行状态与
  `actions`。验收：`test/subagent-steer.mjs`
（202 形状 / 七个失败码 / caps 置位与不置位 / 跨会话作用域 / handoffs.json A→B 删除归属闸与
steerable 恒 true 的阴性控制 / 单行逐字节保真）、`test/subagents-fork-lineage.mjs`。

### 会话停止（`POST /v1/sessions/:id/abort`）

会话内工具用自己的窄令牌请求停止本轮时，pi 的 abort RPC 要等工具退出才会完成。
因此 Hub 在通过写保护检查并写出 RPC 后即回 `202 {ok:true}`，写入前的错误仍按原状态码返回。
其他会话的窄令牌、主令牌、设备和网页仍等待 RPC 确认。中止本轮不等于关闭进程。

自停的两阶段结果写入 `command-audit.log`（`source:"self-abort"`，按 `sessionId` 查）：
`dispatch_failed` 表示未派发；`accepted` 后以 `confirmed`（RPC 确认）或 `settled`（先观察到本轮结束）为准。
`failed`、`timeout`、`closed`（确认前关闭）均不能认定中止成功。交接时，新会话创建、首条消息投递和
旧会话停止是独立结果；不能凭 `202` 推断旧会话已经停止，也不应据此重投首条消息。

### 交接服务（`/v1/handoff`，hub-handoff-r1；T9 起 `status: legacy`；**服务端路由已退场**）

> **去插件化（unbind-plugin-server）**：`GET/POST /v1/handoff` 路由、`src/handoff.mjs` 与 `test/handoff*.mjs`
> 已删除，请求回 `404 no_route`；契约 legacy 条目与 `handoff-lineage.mjs`/`handoffs.json` 读写口径按冻结保留。
>
> **T9 迁移口径（2026-12-27）**：`GET/POST /v1/handoff` 两个端点标 `legacy`（保留一个发布周期，新客户端不要用）。
> 插件侧主消费方已改走通用 `GET/POST /v1/sessions` + `POST /v1/sessions/:id/prompt`（`pi-peer-agent@0.9.0` / `pi-agent-handoff@0.15.0`，403/404/405 自动回退本端点）；
> 窄令牌兼容修复（2026-12-28，替代原 D17「不放宽到 `POST /v1/sessions`」）：会话窄令牌改为放行通用会话面 `GET/POST /v1/sessions` + `prompt/abort/lease`，插件主传输不再需要回退本端点（本路由仍为 404，未恢复；契约 handoff 两条 `sessionToken` 改回 `false`）。`handoffs.json` 写侧暂留（仅 fork 路由写，属 hub 自有 legacy 状态，字段面冻结不再扩张）。

为什么存在：hub 固定 `--mode rpc`，会话内没有 TUI，`pi-agent-handoff` 的 `/handoff-new` 在 rpc 下一律
`not-tui` 拒收（2026-12-10 的 `auto_switch handoff` 就是这样静默失败的）。所以「建新会话 + 投 kickoff +
（可选）停旧会话」曾收成**一次可判定**的调用（原逻辑 `src/handoff.mjs`、原路由 `src/server.mjs`，已随去插件化删除；
历史契约与实现口径见 `docs/archive/hub-handoff-r1/PLAN.md` §1）。

请求字段：`from`（旧会话 id，可选；给了就据此取 cwd 与旧会话状态）、`cwd`（可选，`from` 没给时必须给，
两者都有时 `cwd` 优先）、`brief`（必填，≥40 字符且 ≤32768 字节）、`goal`（可选，一行目标）、
`kind`（`renew`|`auto`|`tool`|`relay`，默认 `renew`，只用于回显与审计）、`stopOld`（默认 `false`）、
`relation`（`handoff`|`spawn`|`relay`|`fork`，可选；显式合法值优先，未知/缺省兼容推断：`kind=relay` → `relay`，否则按 `stopOld` 推断：`true`→`handoff`，`false`→`spawn`）。

| 状态 | code | 何时 |
|---|---|---|
| 400 | `brief_too_short` | `brief.trim()` 少于 40 字符 |
| 400 | `brief_too_large` | `brief` 的 UTF-8 字节数超过 32768 |
| 400 | `cwd_missing` | 没有 `from` 也没给 `cwd`；或取到的 `cwd` 不存在（含 `from` 的会话索引里 cwd 为空） |
| 404 | `from_not_found` | `from` 既不在 live registry 也不在会话库索引里 |
| 409 | `old_busy` | `stopOld:false` 且旧会话正在跑（`status` ∈ running/thinking/compacting，或 `isStreaming`/`isCompacting`） |
| 409 | `same_session` | 保留位（`from` 与新会话同 id 这类错用；正常永不触发） |
| 409 | `prompt_rejected` | kickoff 投递被 pi 拒（`message` 里带 pi 的原始 reason） |

错误体（只增，Q8 冻结词表；client-audit 04 E8 起经统一错误封装路径的端点通用）：`error` 上额外带 `retryable`（boolean）与（仅可重试时）`retryAfterMs` —— 429 / 5xx ⇒ `{retryable:true, retryAfterMs:5000}`（当前固定值）+ HTTP `Retry-After` 头；其余 4xx（含 `409 old_busy`、`same_session`、`prompt_rejected`、`session_locked` 及 400/404 各码）⇒ `{retryable:false}`（不带 `retryAfterMs`），供插件/客户端做有限退避重试（最多 3 次后清 keepAlive）；`code`/`message` 不变。

**幂等键（Q8a）**：`key = ${fromId ?? "unattached"}:${briefHash(brief)}:${relation}:${stopOld ? 1 : 0}`（`briefHash` = `sha256(brief)` 十六进制）。同键 10 min 内重放 ⇒ `200 {dedupe:true}` 同 id，且回显同一 `relation`/`stoppedOld`/`session.id`；跨 `relation` 或跨 `stopOld` 为全新请求（`201 dedupe:false`、新 id、按新 `relation`/`stopOld` 执行，不报 409 冲突）；响应 `briefHash` 两条路径均回 `sha256(brief)` 原文（不从幂等键切片）。幂等表为进程内存态（重启/发版丢窗口）。

边界：**不在旧会话里投任何 prompt**（旧会话可能正在跑）；`stopOld:true` 在 kickoff 投递成功后先 `abort`
再真正 `stop("stopped")` 并移出 live（dispatch-r12 §1.2c；旧会话不 live 就是 no-op，`abort`/`stop` 自身的失败
不扩散，只体现为 `stoppedOld:false`）；不做跨工作区搬移、不做 brief 归档；
`stoppedOld` 是「真的调了 stop（或退化路径里 abort 成功）且没抛」的如实回显。原验收 `test/handoff.mjs`
已删除；交棒血缘对判活的影响仍由 `test/liveness-reclaim.mjs` 覆盖（直写 `handoff-lineage`）。

**血缘（`parentId` / `handedOffTo`，Q2 relation 分流）**：响应里 `parentId` = 被交接的旧会话 id（`stopOld:false`
时同样回）并回显 `relation`；`briefHash` = `sha256(brief)` 十六进制（= 幂等键的那一半，插件写进审计可用于对账）。
会话行（`/v1/sessions`、`/v1/sessions/:id`）**只在存在血缘时**加 `parentId` / `handedOffTo`，没有交接过的行
不出现这两个键（行形状对老客户端不变）。**只有 `relation=handoff` 才写 `handedOffTo` 并在 `session-state`
强制 inactive**；`spawn`/`relay`/`fork`（含 `linkFork`）保留 `parentId` 与 `lineage.childIds` 血缘但不写
`handedOffTo`、不强制 inactive（fork 父会话保持原判据（active/parked/inactive））。血缘落 `~/.config/pi-hub/handoffs.json`
（0600、原子写、坏文件当空表），hub 重启后仍能串起来；同 id 既是子又是父（链式 `A→B→C`）时**合并落盘**
（`parentId`/`handedOffTo`/`kind`/`goal` 各自保留，不互相覆盖），每边带 `parentRelation`/`childRelation` 与兼容键
`relation`；它**只记 id 对应关系**，幂等表仍只放内存。
`parentId` 是 **hub 自己的血缘**，不写 pi 会话头的 `parentSession`（CLI 没有这个参数，只有 TUI 的
`newSession({parentSession})` 会写），导出/分享出去的文件里看不到它。

**`stopOld:true` 停机语义**：先调 pi 的 `abort` 让旧会话落 `idle`（不被标成 `lastStatus=error`），
随后 `stop("stopped")` 让子进程退出并由 registry 移出 live（回收槽位；旧行在磁盘会话库里保持 `live:false`，
血缘 `handedOffTo` 不变）；`session_live` 帧按旧 `reason:"stop"` 口径发出。

**窄令牌 `PI_HUB_TOKEN`**：hub spawn `pi` 时 mint 一把并注入子进程 env（`src/session-token.mjs`），
只放行通用会话窄口（去插件化后插件 handoff/spawn 主传输实际需要的面）：
`GET /v1/sessions`（只读探活受限形状：会话窄令牌恒回 `200 {sessions:[],total:0,truncated:false}`，`?live=1` 同形状加 `live:true`；
不返回任何会话行、不扫描索引/磁盘，插件 `hubCapability`/`hubProbe` 只判 200+JSON）、
`POST /v1/sessions`（通用建/续会话：`{cwd,clientRequestId}` 建新会话，`{id,cwd}` resume 同端点语义）与
`POST /v1/sessions/:id/{prompt,abort,lease}`；其它 `/v1` 面一律 `403 session_token_forbidden`（含设置、登录/配对、
文件、导出、插件、`/v1/commands`、`/v1/sessions/:id/command`、会话详情/删除/历史/SSE，以及已退场的 `/v1/handoff`）。
**不重开 `/v1/handoff`**（路由仍 404，契约 handoff 两条 `sessionToken:false`）：只让窄令牌够用通用会话面，
不把主令牌权限整体放开。令牌不进 `snapshot()`、不进任何 API 输出；子进程退出或会话被淘汰即 revoke。
attach 的会话不 spawn ⇒ 不 mint，插件读不到 `PI_HUB_TOKEN` 时退回 `~/.config/pi-hub/token`（主令牌）。
**这不是安全边界**（同一 uid 读得到主令牌），用于把会话内插件的误用/泄漏面收窄。

**插件契约读取边界（owner / mailbox）**：owner 指针的读取/判活/锁残骸判定由 `src/plugin-boundary/contracts.mjs` 加载插件
`pi-session-integrity/core` 契约承担（`CORE_API_VERSION=3` 版本门；缺包/版本不符 fail-open 退到 CLI / 无指针，hub 只读不写锁）；
mailbox 投递经 `pi-mailbox/contract`（唯一薄调用 `contracts.mjs#sendMailboxMessage`，TTL 10 min 是 hub 唯一附加口径）。
两份契约包只在 `package.json#devDependencies` 以宽松 `>=` 下限声明（当前 `pi-mailbox >=0.18.0`、`pi-session-integrity >=0.12.0`），
不随 hub 发布安装，运行期零 npm 依赖；详见 [docs/PLUGIN-BRIDGE.md](PLUGIN-BRIDGE.md)。

**空闲回收与 lease 口径**：旧插件侧 pi-auto 判活策略保持退役（`auto-status.mjs` 不再加载
`pi-auto-unattended/contract`，`autoStatus` 固定 `"retired"`；旧 `OFF_IDLE_MS`/`PARKED_GRACE_MS`/`WAITING_GRACE_MS`/
`STALE_ACTIVE_MS` 已清理；阈值可注入面只剩 `createHubServer({idleMs, reaperIntervalMs})`）。
判活由「前台活跃 + 通用宿主后台保活租约」两部分组成，即时释放、周期回收、容量淘汰与自动更新共用同一判据：

- **宿主后台保活（parked）**：hub 自带扩展（`extensions/hub-tree.js` 装载 `src/plugin-boundary/session-liveness.mjs`）
  在 pi 进程内安装通用 `Symbol.for("@agegr/pi-web/session-liveness/v1")` v1 registry；扩展（如 `pi-subagents`）
  注册当前 sessionId 的 `isActive()` provider，表示「后台任务排队/运行、结果待投递或等待唤醒」。扩展在
  `session_start`/`agent_settled` 及周期轮询（5s）时通过现有有序 RPC `extension_ui_request(setStatus)` 私有键
  向 hub 发 `hold:<sessionId>` / `clear:<sessionId>`；hub 在 `touch()`/事件投影之前按序消费，**不进 ring/SSE/seq/`ui_notify`/未读**。
  租约有效期 `BACKGROUND_LEASE_MS=60s`（单调时钟）；忽略抛错或不属于当前会话的 provider。失联后租约自行过期。
  `session_shutdown` 清理注册表和定时器，fork `rekey` 清旧租约。每次 `agent_settled` 都显式上报当前结果，避免重载后沿用旧租约。
- **活跃就保持不杀**：hub 运行时判定正在干活（`status ∈ {running,thinking,compacting}` 或 `isStreaming` 或
  `isCompacting` 或 `activeTools`/`activeToolEvents` 非空）⇒ 永不因空闲阈值、`MAX_LIVE` 淘汰、周期 reaper、
  自动更新重启或任何超时被 stop（生成中超时 `reapStaleActive` 已移除；`session_live` 旧词 `"stale"` 保留兼容但不再发出）；
  显式停止（`DELETE`）照常。
- **后台保活免回收并显示 `parked`**：非活跃、未交棒且 `hasBackgroundWork` 为真 ⇒ `liveness:"parked"`/`parked:true`，
  `reap`/`evictIdle`/即时释放都不能选中（`#isEvictableIdle` 同一口径；自动更新也视为忙碌）。
- **本轮最终正文汇报完成即释放**：pi `agent_settled` 归一为 `settled`（`agent_end` 之后还可能有重试，以
  `settled` 为准）且会话进入 `idle`、无进行中工具/流式/压缩/后台保活时，`registry` 立即 `stop("idle")` 并移出 live，
  `session_live` 的 `live:false` 帧给既有 reason `"reap"`（`stop`/`evict` 旧词不变）。attach 会话不在此停
  （没有 hub 侧 pi 子进程，跟随外部主人，由 owner 掉线自行收口）。
- **兜底空闲回收**：没有 `settled` 事件的空闲会话（如刚打开未发问）、或后台租约已清除但没有后继 `settled` 的空闲会话，
  按 `PI_HUB_IDLE_MS`（默认 10 min）由周期 reaper（默认 60s）回收；撞 `MAX_LIVE` 时按 `EVICT_IDLE_MS`（30s）
  淘汰最久空闲的一个。
- **旧插件等待件语义不恢复**：`keepAlive`/pending timer/bg/`waiting`/`expectWake` 无限期豁免保持退役，
  `waiting`/`expectWakeCount` 仍恒 `false`/`0`；需要外部续命仍可调通用会话续租端点
  `POST /v1/sessions/:id/lease`（非插件能力，只续 `lastActivity`；会话内窄令牌 `PI_HUB_TOKEN` 放行该端点；
  非 live 会话回 200 `{ok:true,live:false}` 不 spawn）。
- **降级**：`PI_HUB_EXTENSIONS=off/none` 不加载 hub 扩展时无后台租约，回退为 active/inactive；attach 会话没有
  hub 侧扩展桥，同样不产生宿主租约。

### 离线唤醒入口（`POST /v1/sessions` resume，Q3）

- **推荐唤醒入口 = `POST /v1/sessions {id, cwd}` 的 resume**：同 sessionId 续跑，**不注入额外 user prompt**（由新进程 `session_start` 自行 drain pending，无「唤醒 prompt 先到、pending 后到」的顺序竞态），成功回 `201 {session, boot}`。**`POST /v1/sessions/:id/prompt` 不作为纯唤醒入口**（会多注入一条 user 文本，且与 pending drain 有顺序竞态；仅保留为 hub 能力/文档备选）。
- **路由与形状**：`body.id` 作 resumeId；`cwd` 必填且必须存在（缺/不存在 ⇒ `400 cwd_missing`）；查得会话索引时沿用 `entry.cwd`（否则用 body `cwd`）。只有 `body.boot===true` 才透传 `PI_HUB_BOOT=1`（唤醒默认不传 `boot` ⇒ 非 boot）。**未知 id 不报 404**：索引/文件都找不到时会用该 id + body `cwd` 新建一个会话 ⇒ 调用前必须先 `GET /v1/sessions` 确认目标存在。
- **权限**：`POST /v1/sessions` 已在会话窄令牌白名单（`sessionToken:true`；通用建/续会话，插件 handoff/spawn 主传输用），也可用主令牌/设备令牌或 web cookie+`x-pi-csrf`；子会话（`childSessions`）被 `assertWritableSession` 拒 ⇒ `409 read_only_session`。
- **幂等与已 live**：进程内 `registry.open` 对同 id 已有 live 会话直接返回既有实例（不二次 spawn）；resume 路径**不走** `clientRequestId` 短窗口幂等（仅「新建且无 body.id」走）；跨进程并发认领可能冲突（写路径 owner 锁等待）：`409 session_locked` ⇒ 调用方按 409/429 退避重试。
- **副作用与预检**：resume 成功会清掉该会话的不活跃标记（`writeSessionInactive(id, false)`）⇒ hub 不拒绝 `inactive:true` 或 `handedOffTo` 非空的会话；调用方须在调用前用 `GET /v1/sessions`（含 lineage/`handedOffTo`/`inactive`）自查并硬拒。
- **限流/错误体**：`maxLive` 满且无可腾位时 `registry.open` 抛 `429 too_many_live`；E8 起该端点错误体同样带 `retryable:true` + `retryAfterMs:5000` 与 `Retry-After: 5` 头（与经统一错误封装路径的端点同一口径，见上文「错误封装与错误码」）。

### 文件下载与浏览的边界（`/v1/files`）

非 operator 的 cookie 只暴露两个根（`src/files.mjs`，判定只有一处）：`PI_HUB_UPLOAD_DIR` 子树与会话 cwd 子树
（`session=<id>` 先查会话库、再回落 live registry，所以刚建还没落盘的会话也能浏览）。
两者都在 `realpath` 之后按「等于 root 或以 `root+sep` 开头」判边界，所以 `..` 穿越、符号链接逃逸、
同前缀的兄弟目录（`uploads-evil`）一律 `403 path_not_allowed`；目标不存在回 `404 file_not_found`，
目标是目录回 `404 not_a_file`。**operator**（主令牌/设备令牌/本机回环直连 web cookie 默认/配对授权 cookie）
可读会话 cwd 与受控根内的普通文件（agent 附件：`UPLOAD_DIR`、`AGENT_DIR/state/**`、`/tmp` 或 HOME 下报告等）；
允许根之外一律 `403 path_not_allowed`；不想要会话 cwd 面就设 `PI_HUB_ALLOW_SESSION_FILES=0`，只留上传目录；每次成功下载都在日志里留
`download <path> <size> <ip> <身份>`。`Range`/`HEAD`/`ETag` 让大文件不必整块进内存；
`/v1/files/list` 只列一层（不递归）、`limit` 上限 500，避免手机端拉一次几十 MB 的 JSON。

两条额外的硬边界（与上面的根判定同层，`src/files.mjs` 一处实现）：

- **会话 cwd 根需 operator，非 operator cookie 不可用**：`session=<id>` 只接受 operator；带代理头/非回环的
  普通 login cookie 带 `session` 一律 `403 session_files_require_token`；不带 `session` 的
  `PI_HUB_UPLOAD_DIR` 根与 handoff briefs 窄口对非 operator cookie 照旧可用，所以网页的导出/分享下载不回归。
- **`CONFIG_DIR` / `AGENT_DIR` 凭据永不外泄**：会话 cwd 可以是 `$HOME`，那里就有主令牌
  （`~/.config/pi-hub/token`）、设备台账（`devices.json`）与 provider key（`~/.pi/agent/auth.json`）。
  因此无论哪种身份，`realpath` 命中 `CONFIG_DIR` 整棵、`AGENT_DIR` 除 `state/**` 与根下 `AGENTS.md`（operator 单文件窄口）外整棵
  （`auth.json`/`models-*`/`mcp.json`/`settings.json`/`trust.json`/`agent-handoff.json`/`wechat-assistant`/`sessions`/`backups` …，
  含符号链接指向）或 HOME 级凭据位置（`.ssh`/`.npmrc`/`.netrc`/`.aws`/`.gnupg`/`.kube`/`.docker`/`.config/gcloud`/`.config/gh`/
  `.git-credentials` 等）一律 `403 path_not_allowed`；operator 也只在受控根（会话 cwd、`UPLOAD_DIR`、`AGENT_DIR/state/**`、`AGENT_DIR/AGENTS.md`、
  HOME 与系统临时目录）内可读。`/v1/files/list` 同样拒绝 `CONFIG_DIR`/`AGENT_DIR` 两棵树，且它们不会出现在上级目录列表里。
  两个根取自 `src/config.mjs`（`CONFIG_DIR`、`AGENT_DIR`，后者跟 `PI_HUB_AGENT_DIR` / `PI_CODING_AGENT_DIR` / `~/.pi/agent`）。

### `/v1/plugins` 的边界（只读，不安装）

**它不是自研插件能力/权限注册表**：该端点只做通用 pi 资源只读清单——`host` 段只描述主机 pi 资源
（`settingsPackages`/`extensions`/`npmPackages`/`localPackages` 与 skills/prompts/themes/mcpServers 计数），`hub` 段只描述 hub 自己的扩展加载状态，
`clientIntegrationPoints` 只列 hub 通用接缝（`/v1/commands`、`/v1/sessions/:id/ui/:uiId`、`PI_HUB_EXTENSIONS`）。hub 不定义、不存储、不暴露任何
per-plugin 能力/权限/失败语义（插件的命令经通用 `/v1/commands` + `/v1/sessions/:id/command` 原文透传，交互经通用 `ui_request`/`ui_notify`，
插件能力与失败语义归插件自身）；不得在此端点重新加入 per-plugin 能力/权限注册表字段。已退场的 `/v1/plugins/{search,install,remove}`、
boot 端点、`/v1/handoff` 与 sudo bridge 路由仍回 `404 no_route`（契约条目冻结保留）；`/v1/subagents*` 已恢复。

`host.extensions` 描述的是**用户在 `~/.pi/agent/extensions/` 显式声明的条目**，不是「已证明位于 agentDir 内」：
用户把扩展目录做成指向仓库的 symlink 是 pi 的正常用法，所以这类条目允许 realpath 出界，但会带
`realPath` 与 `outsideAgentDir:true`；只解析一跳、不递归、不跟随链中链，`exists:false` 的条目保留并 `ok:false`。
`settingsPackages` / `npmPackages` / `localPackages` 则**严格**限定 realpath 落在 `agentDir` 子树内，出界一律剔除。
`npmPackages` 是「npm 直接装包/依赖」只读桶：已由 settings.json packages 声明的 npm 插件只在 `settingsPackages` 出现一次，不重复列入；其余 node_modules 包按名字列出并用 `hasPiManifest`（仅真实 `pi` 清单字段）区分；`keywords` 含 `pi-package` 只是 npm 画廊发现标签，不是插件判据。web 插件面板把 `settingsPackages`/`localPackages` 归为「pi install 插件」、`extensions` 归为「本地扩展」、`npmPackages` 归为「npm 直接装包（只读）」，npm 包不计入插件数也不给删除按钮。
所有段只 `stat`/读 `package.json` 元数据，不读扩展/技能文件内容，也不写任何主机配置。

### 只读 GET 不会拉起会话

`GET /v1/sessions/:id/state`、`/stats`、`/entries` 对**非 live** 会话只读会话文件/索引：`/state` 返回
`{state:{...},live:false}`（`pid:null`、`status:"idle"`），`/stats` 由消息里的 `usage` 聚合
（`contextUsage:null`），`/entries` 读会话文件原始树记录（过滤 `type:"session"` 头行，不含被放弃分支以外的投影）
返回 `{entries,leafId,nextSince}`（`leafId` = 文件末条树条目 id，无则 `null`；无文件/空文件 → `{entries:[],leafId:null,nextSince:since}`）。
这些请求**不会 spawn `pi --mode rpc`、不查 owner 指针、不会占用 `MAX_LIVE` 槽位**。
写接口与 `/events`、`/export`、`/fork` 仍需 live：会话不在内存时会拉起子进程（本轮 `settled` 且无前后台工作即释放；其余空闲会话按 `PI_HUB_IDLE_MS` 兜底回收）。
仍在写会话文件的桌面客户端会触发 `409 session_locked`。

### 历史里的用量

`/history` 的每条 assistant 消息带 `usage`（input/output/cacheRead/cacheWrite/totalTokens/cost）、
`model`、`provider`、`durationMs`、`entryId`；live 会话的 `assistant_message` 事件同样带这些字段，
客户端可直接算缓存命中率与平均生成速率。`entryId` 在 live 的 `get_messages` 里可能为 null，
分叉**优先用 `entryId`**（历史里的 `entryId` 就是文件 `rec.id`，见下节）；`userIndex` 只在客户端**已完整加载历史**时可信（分页窗口里数出来的下标会偏小 ⇒ 从会话开头分叉），服务端经 `get_fork_messages` 解析，解析不出就 `400 fork_anchor_unresolved`，**不再静默改锚**。

### 历史来源两种形状

`GET /v1/sessions/:id/history`：live 会话**优先**用 `get_entries` 的 entries+leafId 按活动树路径回溯
（`/tree` 换叶只改 pi 内存 leaf、不落盘，文件口径仍是旧分支；同 `parseHistoryText` 口径：从 leafId 沿 parentId
回溯、只输出路径 message、重算 turnIndex/messageIndex）；该 `get_entries` 结果按会话对象做**短 TTL 缓存**
（1 s，REVIEW-DELTA P2-2），失效条件 = TTL 到期、会话状态指纹变化（`seq`/status/isStreaming/isCompacting/
messageCount/id/sessionFile/lastActivity/closed）、写入口（prompt/follow-up/steer/command/queue/compact 等）
与 `/tree` 换叶成功后显式失效——换叶后立刻 `GET /history` 必读新活动分支，不会被旧缓存骗；
`get_entries` 失败/无 leafId/空路径时回落会话文件
（live 也读 `sessionFile`，带 `fromFile:true`），文件读不到/还没有消息时才退回 RPC `get_messages`，
各来源都规整成同一形状 `{entryId, role, text, thinking, toolCallId, toolCalls:[{id,name,args}], ts}`。

优先文件的原因是 `entryId`：pi 的 `get_messages` 消息**不带 id**，退回 RPC 时 `entryId` 只能是 `null`
（客户端据此隐藏「编辑并发送」、分页退化全量重拉）；文件每行的 `id` 才是 `POST /fork {entryId}` 认的
entryId。`source` 仍只表示会话是 `live` 还是纯文件会话；live 会话的历史取自文件时额外带 `fromFile: true`。

### 历史分页（往上翻阅更早内容）

`?limit=N` 只给**最新** N 条；再往上要带 `?limit=N&before=<本页最旧的 entryId>`，响应多三个字段：
`hasMore`（还有更早的）、`total`（整段历史条数）、`nextBefore`（下一页游标，`hasMore=false` 时为 `null`）。
页边界**对齐到 user 消息**（一轮的起点）：客户端按页独立解析，一页若从 `toolResult` 中间开始，
那半轮的工具输出会变成孤立卡片、上一页的 `toolCalls` 又只有输入没有输出。代价是一页可能略多于 `N`
（单个超长轮次整轮返回），这是有意的。`before` 指向已失效的 entryId（压缩/分叉后）→ `409 stale_history_cursor`，
客户端据此退回 `limit=0` 全量重拉。`limit=0` 仍是全部，老客户端行为不变。`thinking` 是思考正文拼接（无则空串）：历史回放也能展开「过程」里的思考，
`toolCallId`（仅 toolResult 有）让多个工具轮次能把输出并回正确的卡片；旧客户端忽略这两个字段。

### 会话树与回滚（`/tree <entryId>`，hub-rewind-tree-r1 / rewind-any-point-r1）

pi 的会话文件是 JSONL 里的 `id`/`parentId` 树；`/tree <entryId>` 是**同会话原地换叶**（可回到任意点位），
与显式「分叉」（`POST /v1/sessions/:id/fork`，新会话文件 + 新 id + 新 sessionRoot + `parentSession` 血缘）语义不同：

- **回滚（`/tree <entryId>`）**：session id、会话文件、目录、sessionRoot 全不变；不 `rekey`、不 `linkFork`、
  不广播 `session_added`/`forked`、不触发 pi-subagents 的 `session_before_fork` 确认框。
  attach 只读会话（写者在桌面）在**无 relay / 未声明 `ops:["rewind"]` / 旧插件**时保持 `409 attached_read_only` + hint「attach 只读跟随：回滚请在桌面端做」（不谎报成功、不 fork）；当桌面 relay 已连接且 `ops` 含 `"rewind"` 时经 control 平面转发（见下节「attach 实时流与 rewind control 平面」）；
  `entryId` 可以是**会话树里任意存在的条目**（活动路径/被放弃分支/user/assistant/toolResult/custom_message/标签条目都行；不存在 → 400 `invalid_command_args` + hint）。
  **落点语义**（对齐 pi 1.10.0 `resolveTreeNavigationTarget`）：
  `type=="message" && role=="user"` 或 `custom_message` ⇒ `landing:"before"`，`leafId` 移到其 `parentId`（根为 `null`）、
  `text` 为该条正文；其它任何 entry ⇒ `landing:"at"`，`leafId` 移到该 entry 自身、`text:null`。
  实现 = 调 pi 扩展命令 `/hub-rewind <entryId>`（`extensions/hub-tree.js` 的 `ctx.navigateTree(id,{summarize:false})`），
  随后用 `get_entries` 复核 `leafId == expectedLeaf`（`before` = 目标 `parentId`，`at` = 目标自身 id）。
  当前 leaf 已是目标落点 ⇒ **幂等成功**（`unchanged:true`，不发 prompt，仍清 `/history` 树缓存并按活动路径 `resetRing`/重算计数；客户端提示 `rewind.alreadyAt`「已在该点位」且不刷新历史/不重复请求）；
  落点路径（leaf 沿 `parentId` 回溯）上 assistant 的 `toolCall` 没有对应 `toolResult` ⇒ 成功响应额外带
  `warnings:["dangling_tool_call"]`（仅 `landing:"at"` 落点且路径有未配对 toolCall；只增字段、不阻断，交客户端二次确认）。
  客户端口径（D1/mobile-menu-r1）：流式生成中用户点编辑/回退或「回退到此处」时先 `POST /v1/sessions/:id/abort` 中止本轮，等 `settled`/非 streaming 后立即走 `/tree <entryId>`（两步由客户端负责；attach relay rewind 可用时由 owner handler abort+waitIdle，客户端跳过前置 abort；abort 失败/超时给 busy hint 不谎报成功）；服务端 `/tree` 仍保留「流式/压缩中 ⇒ `409 busy`」守卫。纯回退成功后若 composer 为空/无行内编辑，客户端按 TUI 口径回填 user/custom_message 原文（有草稿不覆盖、不自动发送）。`user_message.entryId` 让「已发送但 AI 未响应」的本机气泡也立刻可回退/可编辑（attach 只读会话仍 409）。
  发送下一条新消息后它落在新分支，旧分支保留在树里（不删旧枝）。
  换叶未生效不谎报成功：prompt 未返回 `disposition:"handled"` ⇒ `409 busy` + hint（未 handled），或复核
  `leafId` 与 `expectedLeaf` 不一致 ⇒ `409 busy` + hint（leafId 不一致，hint 含 landing 与 expected/actual）；两条都复用既有 `busy` 稳定码，不新增错误码。
  `/tree` 与 `/clear`、queue/* 共用 per-session `withQueueLock`（同一把 FIFO 锁，避免与清队列/另一次换叶交错）。
  扩展随 `extensionPaths()` 在 `all` / `explicit` 模式自动加载；`PI_HUB_EXTENSIONS=off`/`none` 时不加载 ⇒ `409 unsupported_native_command` + hint（不偷偷 fork）。单会话 `POST /v1/sessions {extensions:"none"}` 只关用户/自动发现扩展，仍加载 hub 自带 `hub-tree`（`/tree` 在 none 下仍可用）。
  原内置 `extensions/hub-sudo-gate.js` 与 sudo bridge 已随去插件化删除；密码/确认交互统走 `ui_request`（`masked`/`sensitive` 由客户端渲染密码框，`POST /v1/sessions/:id/ui/:uiId` 回答，掩码答案仍受 TLS/本机传输门）。
- **已知局限（不假装）**：`navigateTree(..., {summarize:false})` 不写分支摘要、不追加条目，所以只换叶不落盘——
  回滚后**若还没发新消息就重开进程/会话**，pi 按文件末条重建 leaf，会回到回滚前的位置（旧分支数据没丢）；
  另外本轮不新增 SSE 事件，其它客户端要靠刷新历史/进入会话后看新活动路径。需要持久分支标记可改走显式 fork。
- **非 live 读树（`GET /entries`，D-N6-1=A）**：非 live 会话不 spawn，直接读会话文件原始记录（过滤 `type:"session"` 头行），
  形状 `{entries,leafId,nextSince}` 与 live 一致；`leafId` = 文件末条树条目 id（无则兜底最后一条带 `id` 的非 session 记录，再无不 `null`），
  `nextSince = leafId ?? since`。老客户端只是从空列表变成有数据（非破坏、只增能力）。
- **历史读取按活动路径（S2）**：`readHistory` / `readHistoryWindowed` / `readFilePreview` / `buildMarks` 同源——
  文件条目带 `id`/`parentId` 时，leaf = 最后一条非 session 头条目，沿 `parentId` 回溯到根，只输出路径上的
  `type=message` 并重算 `turnIndex`/`messageIndex`；环/缺父安全退化（回溯到断点即停）。
  **完全没有** `parentId` 的旧文件/夹具保持线性旧行为。live 会话的 `/history` 也先用 `get_entries` 的
  entries+leafId 走同一路径口径（换叶后立刻反映），`get_entries` 失败/无 leafId 才回落文件（`fromFile:true`）。
  文件超过头+尾窗口（各 1 MB）时 `readHistoryWindowed`
  如实 `truncated:true`：只在头尾窗口内按同一活动路径规则取可验证消息，不把旁支当活动路径（路径跨过被省略中段时
  只给窗口内那段，不猜）。
- **子代理血缘（S5，2026-12-28 恢复）**：`/v1/subagents` 归属与 `childSessionOf` 路径边界接受当前会话及祖先链
  （`parentSession` 头 / `handoffs.json` 的 fork/handoff 记录，深度上限 20 防环）；**血缘可见不等于可操作**——
  `agents[].steerable` 只在归属会话 == 当前会话时为 `true`（祖先/交接前旧会话的 run 仍展示但不可 steer；
  跨进程 handoff 不继承 pi-subagents ownership）；子会话文件允许落在当前或任一祖先
  sessionRoot 内，仍强制 `path.resolve` 前缀匹配 + UUID runId 校验，越界仍拒（视同没有子会话）。
  验收：`test/rewind-tree.mjs`、`test/history-tree.mjs`、`test/subagents-fork-lineage.mjs`。

### attach 实时流与 rewind control 平面（`attach-relay` / `attach-rewind`）

- **ingress**：hub 在本机 Unix socket 监听 relay（POSIX only；win32 不启动）：`PI_HUB_RELAY_SOCKET` >
  `listen.json.relay.socket` > `$XDG_RUNTIME_DIR/pi-hub-relay/relay.sock` > `/tmp/pi-hub-relay-<uid>/relay.sock`；
  token 文件 `listen.json.relay.tokenFile` > `$CONFIG_DIR/relay-token` > `$CONFIG_DIR/token`（缺失时首次生成 32 随机字节 hex，0600 原子写）。
  目录 0700 / socket 0600 / 同 uid / 拒符号链接。生产入口 `pi-hub serve` 默认启动它（POSIX only；`PI_HUB_ATTACH_RELAY=0/off/false` 关闭）；`createHubServer()` 默认不启动（测试/历史调用不 bind）。owner 侧扩展已吸收进本仓 `packages/live-relay/`（根 `pi.extensions` 暴露），`pi install npm:pi-hub-server` 或本地路径即可加载。
- **连接/握手**：每行一个 JSON 帧（≤64KiB，超限回 `error{code:"frame_too_large"}` 后断）；连接后 5s 内必须 `hello`
  （`v:1,token,sessionId,pid?,cwd?,relayVersion:1,ops?:["rewind"]`）；校验顺序 `bad_version` → `bad_token` → `unknown_session`
  （会话须已知、可 attach 且不是 hub spawn 的 live 会话）→ `relay_busy`（每 session 单连接，拒绝不顶替；旧连接断开后可重连）。
  成功回 `ready{sessionId,epoch,maxFrameBytes:65536,replayWindow:0,ops}`（`epoch` 按 session 成功 hello 递增；`ops` = `hello.ops ∩ ["rewind"]`，旧插件缺省 `[]`）。
  之后 `ping` → `ack{relaySeq}`（只记收到 `event.relaySeq`，本 lane 不转发 SSE）、`event` 忽略/记 seq、未知帧与坏 JSON 丢弃不崩。
- **control op `rewind`**（冻结，HUB-CONTRACT §6）：hub → owner `{"v":1,"type":"control","requestId","op":"rewind","entryId"}`；
  owner 回成功 `{"v":1,"type":"control_result","requestId","ok":true,"op":"rewind","entryId","leafId","text","unchanged","pin"}`
  或失败 `{"...,"ok":false,"op":"rewind","error":{"code":"busy|not_found|cancelled|no_host_api|bad_request","message"}}`；
  换叶后（仅 `unchanged:false`）owner 另发 `leaf_changed{entryId,leafId}` 并把 `pi-undo-pin` custom entry
  `{v:1,at:<leafId|null>}` 追加到会话文件。hub 侧每 session 串行单飞、默认 5s 超时；成功时复核 `control_result.leafId === expectedLeaf`，
  记录 leaf overlay 并清 `/history` 树缓存；HTTP 错误映射见端点表 `/command` 行（`busy`/`cancelled`→409 `busy`；`not_found`/`bad_request`/未知码→400 `invalid_command_args`；
  `no_host_api`→409 `attached_read_only`；5s 无结果→409 `busy` + 未确认 hint；等待中掉线→409 `attached_read_only`）。
- **读侧**：`GET /entries` attach 读会话文件 entries（叠加 `pi-undo-pin`/leaf overlay）；`GET /history` 用该 `leafId` 回溯活动路径；
  会话快照只增 `relay:{connected,ops}`；`health.capabilities` 只增 `attach-relay`、`attach-rewind`。

### SSE 事件

> **本表是 `packages/protocol/endpoints.json` 的 `events[]` 副本**：`type` 集合、`clients` 与 `scope`
> （`session`/`global`/`both`，按服务端 emit/`broadcastGlobalEvent`/两条 SSE 边界帧真实投递路径机检）由图门
> `node scripts/check-protocol.mjs` 四向对照（服务端 `type: "x"` 字面 ↔ 契约 ↔ 本表 ↔ web `case` / android `when (type)`）。
> 改名/新增/删除事件必须三处同批改；服务端有、本表没有同样红。
> `forked` 是保留给老客户端的 legacy 事件；`live`/`heartbeat` 不占 `seq`。
> **字段 schema**（dispatch-r14 P-SCHEMA）：每条事件在契约里有 `fields`（`data` 负载字段表：
> 字段名/类型/必填/可空，含 `sessions[].inactive` 这类嵌套路径），本表「关键字段」列是散文摘要；
> 共享夹具逐字段对照 `fields`（`fixtures.test.mjs`），生成物产出 `EVENT_FIELDS`（见下方「字段 schema」）。

会话环形缓冲中的帧带 `id: <seq>` + `data: <json>`（`seq` 每会话单调递增，缓冲 2000 条，重连用 `since` 回放）；每 15 s 一个 `: ping` 注释帧。
连接建立后、回放完缓冲时写两帧边界：注释 `: live` **和** 无 `id:` 的 `data: {"type":"live","since":N}`。
注释行只对自解帧的客户端（安卓）可见，**浏览器 `EventSource` 不交付注释**，所以网页端靠 data 边界帧判断
回放结束位置。网页首次订阅（`since=0`）时缓冲回放、与历史去重并续接未完成消息，不能把回放全部当成新消息。
边界帧不占 `seq`、不进环形缓冲，老客户端按未知类型忽略（向后兼容）。

> 网页端**不用** `EventSource` 的内置重连：它会把 URL 里的 `since` 原样重发，而服务端
> `since ?? last-event-id` 里 `since=0` 会赢 ⇒ 每次重连都从头回放（重复渲染）。`packages/web/stream.js` 自己管游标：
> 断开后关掉连接、按 `since=lastSeq` 重开，并按 `seq` 单调去重。

| `type` | 关键字段 | 说明 |
|---|---|---|
| `ready` | `session` | 子进程就绪（`get_state` 已返回） |
| `user_message` | `text, ts, entryId?, source?` | 用户输入回显。`source` 缺省 = spawn 模式：`message_start(role=user)` 只推进 `turnIndex`，对外事件在 `message_end(role=user)` 时发出（等 pi 把该 user 条目落盘并解析出正式 `entryId`；短重试/缓冲保证先于后续 assistant/tool 事件且同一 user 只发一次；超时降级为不带 `entryId` 的旧行为、不阻塞）；`"attach"` = attach 模式的文件投影（桌面 TUI / pi-auto 插件队列 / 信箱落盘的那句，tail 轮询 ≤500 ms 后到达；`entryId` = 该记录已有的 `rec.id`）。`entryId` 是会话树/`/tree <entryId>` 认可的正式锚点（只增、可空；旧服务端或旧数据缺省不伪造）。**去重由客户端做**：带 `pending` 标记的本机乐观气泡按「文本 + 120 s 窗口」被回显认领（`docs/archive/attach-echo-r1/PLAN.md` §3），不在服务端判重；旧客户端忽略新字段即退回今天的「只 append」行为 |
| `assistant_start` | `ts` | 助手消息开始 |
| `text_delta` | `index, delta` | **流式正文增量**（追加） |
| `thinking_delta` | `index, delta` | 思考增量 |
| `text_end` / `thinking_end` | `index, text` | 该块权威文本（用它替换累计值） |
| `tool_call` | `id, name, args` | 模型发起工具调用 |
| `tool_start` / `tool_end` | `id, name, args/isError, durationMs, preview` | 工具执行生命周期 |
| `assistant_message` | `text, thinking, ts, stopReason` | 一条助手消息的权威全文（覆盖增量） |
| `turn_end` | `usage, durationMs` | 一个 assistant turn 结束（`usage` 真实字段 `input/output/cacheRead/cacheWrite/totalTokens/cost.total`；`durationMs` 是本轮耗时，网页据此算 tok/s） |
| `agent_end` | `willRetry` | 一次底层 run 结束（可能还有重试/压缩） |
| `settled` | `aborted, status` | **本轮真的结束了**（客户端以此解除"生成中"） |
| `status` | `status: running\|thinking\|idle\|compacting` | 状态机 |
| `retry` / `retry_end` | `attempt…` / `success,error` | 自动重试 |
| `compaction_end` | `aborted, tokensBefore` | 压缩结束 |
| `session_renamed` | `name` | 重命名 |
| `live_sessions` | `sessions:[{id,cwd,live:true,status,lastStatus,isStreaming,isCompacting,parked,liveness,waiting,expectWakeCount,updatedAt,inactive}]` | **全局全量快照**（无 `id:` 行、不占 `seq`，连上 `/v1/sessions/:id/events` 或全局 `/v1/events` 的 `live` 边界后发一帧）：客户端全量替换 live 集合；快照里没有的 live 行必须置 `live:false`（断线重连对账）。老客户端忽略 |
| `session_live` | `id, cwd, live, status, lastStatus, isStreaming, isCompacting, parked, liveness, waiting, expectWakeCount, inactive, updatedAt, reason?, ts` | **全局增量帧**（无 `id:` 行、不占 `seq`）：live 会话 open / status 变化（running/thinking/compacting/idle）/ stop / idle reap / evict 时广播；`live:false` 带 `reason:"stop"\|"reap"\|"evict"\|"stale"`（只增；`stale` = 旧生成中超时词已退役、词表保留兼容，不再发出；settled 即时释放沿用 `reap`）且 `cwd` 仍由会话本身给出。客户端据此增量 patch 抽屉行徽标与工作区组头活跃绿点（不整表重拉）；工作区顺序在增量期间不主动重排（`lastUsedAt desc → path asc` 的整表口径在下次 relist 收敛，另由 live 归 0/周期兜底触发一次低频合并刷新）。老客户端忽略 |
| `session_deleted` | `id, reason:"delete"` | **会话被真删除**的全局广播（不带 `id:` 行）：只在 `DELETE /v1/sessions/:id?delete=1` 成功后发；`stop`（不带 `delete=1`）不发。客户端摘行；正打开着它则提示并回空会话视图（不重连）。详见下表后说明 |
| `session_added` | `session, lineage, parentSessionId, reason:"create"\|"fork"\|"handoff"` | **新会话出现**的全局广播（不带 `id:` 行）：`POST /v1/sessions`、fork/clone 路由、原 `POST /v1/handoff` 首次 `201` 后发给所有已连接的 SSE 客户端（handoff 路由已退场，事件形状冻结保留）；`session` 与 `/v1/sessions` 的行同形（含 `lineage`），`lineage` 直接是聚合结果（客户端不用回拉），`parentSessionId` = pi 会话头里解析出的父 id（无则 `null`）。旧事件（如 `forked`）保留 |
| `queue` | `steering, followUp, items, version` | 排队消息（web / android 都消费；客户端据此画「排队 N」与撤回/编辑）。旧字段 `steering`/`followUp` 逐字不变；**只增** `items:[{id,kind,index,text,source,sourceTag,locked}]`（hub id + 来源分类 + 锁定位）与 `version`（每次权威 `queue` 帧递增，用于乐观并发/去重）。契约里这两个新字段标 `required:false`：**本版服务端必发**，但旧服务端（≤1.12.0）的帧没有它们，客户端按缺省降级（`items` 缺省 = 不显示新控件，`version` 缺省 = 按 0 处理、不做乐观并发）。**冻结口径：`items[].index` 永远是「该 kind 内的下标」（0..该 kind 长度-1），不是 `items` 扁平数组下标**；`items` 数组本身顺序是 `[steering..., followUp...]`，客户端按 `kind`+`index` 定位。 |
| `tool_progress` | `id,name,args,preview` | 工具执行中的部分输出（`preview` 截断 2000 字符）；按 `id` 用新值**替换**卡片内容 |
| `usage` | `usage` | 流式期间累计用量，**500 ms 节流**；`text_end`/`assistant_message` 时强制补发最后一次 |
| `summarization_retry` | `phase:"scheduled"\|"attempt_start"\|"finished",attempt,maxAttempts,delayMs,error,source,reason` | 压缩/分支摘要重试 |
| `entry_appended` | `entry` | 扩展追加的自定义条目；序列化超 8 KB 时降级 `{type,id,truncated:true}` |
| `extension_error` | `extensionPath,event,error` | 扩展抛错（不阻断对话） |
| `bridge_request` | `reqId,kind,command,reason,timeout?,toolCallId?` | **legacy（T9：sudo bridge 保留一个发布周期，新客户端不要用）** sudo bridge 请求（`kind` = `confirm` / `password`）：客户端据此显示确认/掩码密码对话框，用 `POST /v1/sessions/:id/bridge/:reqId` 回答。**绝不含密码/秘密**；进环形缓冲可回放 |
| `bridge_resolved` | `reqId,outcome` | **legacy（T9：sudo bridge 保留一个发布周期，新客户端不要用）** sudo bridge 请求已结算（多端 dismiss / 重连一致）：`outcome` ∈ `confirmed`/`declined`/`password_provided`/`cancelled`/`timeout`/`peer_closed`/`error`；无秘密 |
| `ui_request` | `uiId,method,title,message?,options?,placeholder?,prefill?,timeout?,masked?,sensitive?` | 扩展要用户回答（`select`/`confirm`/`input`/`editor`）；用 `POST /v1/sessions/:id/ui/:uiId` 回答。**只增** `masked`/`sensitive`（boolean，缺省 `false`；服务端总会带，旧服务端缺省按 `false`；`input` 上为 true 时客户端渲染密码框不回显，老客户端忽略即可；**A3**：只认显式字段、不按标题猜密码；客户端须同时确认服务端 `health.capabilities` 含 `masked-ui-input`，能力未知/缺失时 fail-closed 拒绝收集敏感输入）。`timeout?` = 扩展传入的毫秒超时（number\|null，缺省 `null`）；超时语义见该端点：扩展自带 timeout 由 pi 宿主先兜底，hub 在 `timeout+5s`（无 timeout 时 15 min）到期后主动回 `extension_ui_response {id, cancelled:true}`（fail-closed 二次兜底）。进环形缓冲可回放 |
| `ui_notify` | `uiId,method,title?,message?,level?,notifyType?,statusKey?,statusText?,widgetKey?,widgetLines?,text?` | 扩展的 fire-and-forget 通知（`notify`/`setStatus`/`setWidget`/`setTitle`/`set_editor_text`），无需回答 |
| `gap` | `epoch, since, oldestSeq, latestSeq, ts` | **无 `id:` 行**的回放缺口帧：请求的 `since` 落在环形缓冲已滚掉的区间或超前已发 seq 时，先发它再发 `live`；此时**不回放**缓冲（`decouple-r2`） |
| `heartbeat` | `ts` | **无 `id:` 行**的 data 心跳（每 15 s，与 `: ping` 注释帧并存）；不占 `seq`，可据此做静默判死 |
| `error` | `message` | 会话级错误 |
| `closed` | `reason` | 子进程退出（客户端应重连/重建）。`reason:"deleted"` 仅由真删除（`DELETE /v1/sessions/:id?delete=1`）发出；`DELETE` 不带 `delete=1`（只 stop，会话可续）发 `reason:"stopped"`；其余原因（`stop`/`idle`/`evicted`/`stale`/`shutdown`/`owner_gone`）按普通收尾处理，未知 reason 一律当「已结束」 |
| `live` | `since, ts, epoch` | **无 `id:` 行**的边界帧（连接建立/重连时发出）：其之前都是回放；`epoch` 变了表示服务端换了 seq 命名空间（重启/会话重建），客户端必须把游标归零 |
| `thinking_level` | `level` | pi 思考等级变化（扩展 `set_thinking_level`）；只增事件，网页端按未知类型忽略 |
| `forked` | `session` | **legacy**：旧版 fork 广播，新代码用 `session_added`（保留给老客户端） |

**`closed` 后的 `/state` 复核（dispatch-r10 裁决：保留，不删）**：客户端收到 `closed.reason:"deleted"` 时仍打一次
`GET /v1/sessions/:id/state`（404 = 真删，200 = 只是被停）—— 因为 ≤0.44.x 的服务端连普通 `stop` 也发
`reason:"deleted"`（dispatch-r8 才修成 `"stopped"`）。只有协议最低支持版本抬到 0.45.0 之后才可省掉这一次复核。

`tool_start`/`tool_progress` 还会以**补状态帧**形式发送：客户端 `since>0` 重连时，仍在跑的工具会先收到带 `replay:true,elapsedMs` 的同名事件（同样无 `id:` 行、不进环形缓冲），避免重连后工具卡片消失。

客户端渲染建议：`text_delta` 追加即可；收到 `text_end`/`assistant_message` 时用权威文本替换累计值；`settled` 才把气泡从"生成中"切到完成（`agent_end` 之后还可能有重试）。

**`parked` / `liveness` / `waiting`（只增字段；旧 pi-auto 判活退役，宿主通用后台保活）**：live 行（`/v1/sessions`、
`/v1/sessions?live=1`、`live_sessions`、`session_live`）只增 `parked:boolean`、`liveness:"active"\|"parked"\|"inactive"`、
`waiting:boolean`、`expectWakeCount:number` 与 `inactive:boolean` 等字段；`protocolVersion=1` 与字段形状保持不变，
旧插件判活策略继续退役（不加载 `pi-auto-unattended/contract`、`autoStatus:"retired"`）；语义为：
- `liveness` 三态：`active` = hub 运行时判定正在干活（`status ∈ {running,thinking,compacting}` 或 `isStreaming`
  或 `isCompacting` 或 `activeTools` 非空），**active 优先**；非 active、未交棒且宿主后台保活租约有效 ⇒ `parked`
  （`parked:true`，如 `pi-subagents` 后台任务排队/运行/结果待投递/等待唤醒）；其余 live 会话为 `inactive`；
  `waiting` 仍恒 `false`、`expectWakeCount` 仍恒 `0`（旧插件等待件字段仅形状兼容）；
- `/v1/health` 只增字段保持形状：`liveByLiveness` 三键集合不变（`active`/`parked`/`inactive` 为真实计数）、
  `parkedLive` = parked 数、`waitingLive:0`、`autoStatus:"retired"`；`/v1/admin/status.liveSessions` 的 `waiting`/
  `expectWakeCount` 同样恒 `false`/`0`，`counts.parked` 计宿主保活；
- **租约来源与降级**：宿主保活只来自 pi 进程内通用 registry 经私有 `setStatus` 位上报（见上方「宿主后台保活」），
  不读插件业务状态文件、不解析输出文本；无扩展/attach 外部会话/扩展失联时无租约，回退 `active`/`inactive`。
- **handoff 联动**：`handedOffTo(id)` 存在（仅 `relation=handoff` 的交棒边）的旧会话非 active 时强制
  `liveness:"inactive"`（`spawn`/`relay`/`fork` 不算交棒）。此处仅读取已有血缘，不恢复旧交棒端点。
- 服务端默认 ~2 s 对账扫描 live 会话（`livenessScanMs`，`0` 关闭；测试可调 `scanLiveness()`）：active/parked/inactive
  变化时广播 `session_live`（不再读取插件状态文件）。

**`session_deleted`（dispatch-r7，只增事件，`protocolVersion` 不升）**：`DELETE /v1/sessions/:id?delete=1`
成功（回 `{deleted:true, file:<bool>}`）之后，向所有已连接的全局 SSE 订阅者（`GET /v1/events` 的 `globalEventClients` 与 per-session SSE 的 `newSessionClients` 并行同帧）广播一帧
`data: {"type":"session_deleted","id":"<会话 id>","reason":"delete"}`：**不带 `id:` 行、不占会话 `seq`**，
与 `session_added` 同层。`file:false`（磁盘上本来就没有这条）也发——客户端照样该把抽屉里的死行摘掉。
**`stop` 不广播**：`DELETE`（不带 `delete=1`）只是停子进程（回 `{stopped:true}`），会话还能续，语义上没被删除。
发送时点紧接着 `invalidateSessionScan()`，因此客户端收到帧后立刻发的 `GET /v1/sessions` 已读到真相。
客户端行为（两端一致）：`state.sessions` 摘掉该行 + 刷新抽屉；若正好打开着它 ⇒ 提示「这个会话已被删除」
并回到空会话视图（不弹重试/错误横幅、不自动重连）。不认识这个类型的老客户端按未知框架丢弃即可。
`session_deleted` 的消费方：web（`packages/web/session-delete.js`）与安卓（`ViewModel.kt` 的 `when(type)` 分支，dispatch-r8 A2）；
契约 `clients` 已标 `["web","android"]`。

### 会话血缘（`lineage`）

会话行（`/v1/sessions`、`GET /v1/sessions/:id`）只增 `lineage` 字段：

```json
{ "parentId": "父 id 或 null", "childIds": ["派生出的 id…"], "relation": "fork|handoff|null",
  "source": "pi|hub|null", "at": "ISO 时间或 null", "depth": 1,
  "kind": "auto|renew|tool|null", "goal": "交接目标（无则 omit）" }
```

- 真源两个：hub 自己的 `handoffs.json`（原 `POST /v1/handoff` 与 fork 路由写，`source:"hub"`，知道 `relation`/`kind`/`goal`；`handoffs.json` 的 `relation` 词表为 `handoff|spawn|relay|fork`）
  与 pi 会话文件头的 `parentSession`（TUI 的 fork/handoff 写父会话文件**绝对路径**，取文件名里 `_<uuid>.jsonl` 的 id，`source:"pi"`）。
- **按边判**（`r6-compat` §6.1）：每一条父边先看 hub 记录、缺了才看会话头；同一行内两者不会同时生效，但混合链（祖边只有 hub、父边只有头）能串起来。
- `kind` 按插件词表原样收 `auto|renew|tool`（`tool` 是工具触发，不压成 `renew`）；`goal` 落盘/输出截断到 200 字，没有时省略 `goal` 键。
- 只有 `parentSession` 时 `relation:"fork"`（pi 原生分不清 fork/handoff，统一按 fork 记）；hub 的 `spawn`/`relay`/`fork` 边在公开 `lineage.relation` 里同样归 `fork`（协议词表只有 `handoff|fork`），只有 `relation=handoff` 的交棒边归 `handoff`。
- `depth` = 往上数祖先层数（父=1），沿父链最多 20 层防环；没有父会话时 `depth:0`、`relation`/`source` 为 `null`。
- 不用全文件扫描：`parentSession` 只从既有的头部窗口（64 KB，必要时 1 MB）读；血缘聚合是纯函数（`sessionLineage`）。
- 原 `POST /v1/handoff` 的 kickoff 首行是冻结前缀 `【pi:handoff:kickoff】 # <goal>`（插件侧 `【pi:<source>[:<kind>]】` 语法），客户端一条正则即可分类，其后仍是 `[交接] 来自会话 …` 人读头。

## 连接（游标 / 边界 / gap / 心跳 / 重连）

> 本节的机检口径是契约顶层 `connection`（`packages/protocol/endpoints.json`）；常量由
> `scripts/check-protocol.mjs`（服务端 ↔ 契约）与 suite 级 `check-conn.mjs`（三端 ↔ 契约）钉死。

- **传输**：`GET /v1/sessions/:id/events?since=N`，`text/event-stream; charset=utf-8`。可回放帧带 `id: <seq>` + `data: <json>`，边界、快照与心跳不占 `seq`。恢复游标同时接受 `Last-Event-ID` 请求头（契约 `connection.stream.resume.header = "last-event-id"`，E5：`since ?? req.headers["last-event-id"]`）。
- **全局事件流**：`GET /v1/events`（dispatch-r13 U4）只推全局帧（`live_sessions`/`session_live`/`session_added`/`session_renamed`/`session_deleted`）：连接先 `: live` + data `live`（`epoch:null`、无 `since`、只增 `sessionsDigest` 轻量游标）+ 一帧 `live_sessions` 快照，之后只发增量；**无 `since`、无回放、无 `id:` 行、不占任何会话 seq**；心跳（`: ping` + `heartbeat`）与关闭清理同会话 SSE。契约 `connection.globalStream = {endpointId:"global-events", replay:false, seq:false, boundaryFrame:"live", snapshotFrame:"live_sessions", cursorField:"sessionsDigest"}`。
- **全局流轻量游标（client-audit 04 E4）**：`live` 边界帧的 `sessionsDigest` = 紧随其后的 `live_sessions` 快照行的摘要 sha256（`src/global-cursor.mjs#sessionsDigest`）；客户端与本地 live 集合摘要比对，不一致就重拉 `/v1/sessions?live=1` 或列表页对账（不引入 replay/seq）。
- **游标**：`since` = 客户端**最后应用**的 `seq`（不是收到的最后一个）；`seq` 每会话单调、环形缓冲 2000 条。
- **命名空间**：`live.epoch` 变了（hub 重启 / 会话对象重建）⇒ 游标归零，客户端不得再按旧 seq 去重。
- **会话流握手顺序**：窗口内先回放 `seq > since` 的帧（可以为空）；窗口外只发 `gap`，不回放。
  然后发注释 `: live` → data `live` → `status` 补帧 → `live_sessions` 快照，再续接实时事件。
  网页首连回放按历史去重；已越过首次边界的会话以非零游标重连时，边界前的回放是断线期间的增量，不能丢弃。
- **边界**：data `live`（`{type:"live",since,epoch,ts}`，无 `id:`）是权威边界；`: live` 注释帧只是 legacy，
  浏览器 `EventSource` 根本不交付注释 ⇒ **不得**只认注释帧。
- **gap 帧**：`data: {type:"gap",epoch,since,oldestSeq,latestSeq,ts}`，无 `id:`、不进环形缓冲。触发条件（服务端唯一口径）：
  `since > 0 && (since < oldestSeq - 1 || since > latestSeq)`，`oldestSeq = ring.length ? ring[0].seq : latestSeq + 1`。
  触发时**不回放** ring：先 `gap`，再 `live`（其 `since` = `latestSeq`）；客户端必须把游标置为 `latestSeq`
  **并全量重拉该会话历史**（复用 `GET /v1/sessions/:id/history`），再应用边界之后的新帧。`since=0` 永不 gap。
  老客户端按未知类型忽略 `gap`（本来就丢的那段仍然丢）⇒ 向后兼容。
- **心跳**：每 15 s 一帧 `: ping` 注释 + 一帧 `{"type":"heartbeat"}` data（注释对 `EventSource` 不可见，
  所以两端都靠 data 帧判死：静默 > 75 s 视为断线）。`PI_HUB_HEARTBEAT_MS` 可覆盖运行时间隔。
- **重连**：`since = lastSeq`；指数退避 `baseMs × factor^n`（2 s/4 s/8 s…）封顶 `maxMs` = 10 s；
  `401/403/404` 停止重连并报错；收到新的 `live` 后退避计数归零。网页与安卓同一公式，常数各自持有（不放契约里下发给客户端：
  断网时客户端要能独立判断）。

## 字段 schema（dispatch-r14 P-SCHEMA）

契约不只有「叫什么」，还声明「长什么样」：`packages/protocol/endpoints.json` 的 `events[].fields` 与
`endpoints[].request|response.fields` 是字段 schema 的唯一真源（机检门与生成器共用
`packages/protocol/bin/schema.mjs` 一份判定，不各写一套）。

**形状**（字段描述项；`required` 缺省 `true`、`nullable` 缺省 `false`，缺省值在契约里可省略）：

```json
{ "name": "sessions", "type": "array",
  "items": { "type": "object", "fields": [
    { "name": "inactive", "type": "boolean" },
    { "name": "status", "type": "string", "nullable": true }
  ] } }
```

- `type` ∈ `string | number | integer | boolean | object | array | any`；
  `object` 可带嵌套 `fields`（**不带 = 开放对象**，键不核）；`array` 可带 `items`（数组项描述
  `{type,nullable?,items?,fields?}`；不带 = 不核元素）。
- `events[].fields` 是 `data` 的字段表（40 条事件全部声明，且必须含 `type:string`）；
  内部事件（`clients` 为空，如 `agent_end`）也声明。
- `endpoints[].request` / `endpoints[].response` = `{ fields: [...] }`，当前覆盖 22 条端点：
  - **X13 只增字段面**（dispatch-r14）：`sessions-list`（`response`：含 `sessions[].inactive/liveness/parked/pid/name/lineage`）、
    `workspaces`（`response`：`workspaces[].inactive`）、`workspaces-inactive`（`request` + `response`）、
    `session-inactive`（`request` + `response`）；
  - **客户端高频端点二期**（dispatch-r15 P-PROTO，17 条）：`health`、`settings-get`、`settings-set`、`models`、
    `commands`、`subagents`、`subagent-steer`、`session-detail`、`session-history`、`session-entries`、
    `session-prompt`、`session-abort`、`session-name`、`session-model`、`session-compact`、`files`、`workspace`；
  - **bridge 回答**（sudo-bridge-r1）：`session-bridge-answer`（`request` + `response`）。
  - **方向语义**：`response.fields` = 成功响应的 JSON body 顶层字段面（非 JSON 响应不声明 —— `files` 的响应是
    二进制流，故意没有 `response`）；`request.fields` = 请求入参字段面：POST = JSON body 顶层字段，
    GET/HEAD = 查询参数（HTTP 查询串线上都是字符串，故声明为 `string`，`required:true` = 必须给出）。
  - **嵌套与透传**：固定嵌套对象逐字段建模（`session-detail.session/index/viewer/lineage`、
    `session-history.messages[]/blocks[]/toolCalls[]`、`health.liveByLiveness/liveLimit/listen/tls`…）；
    服务端透传的上游结构不猜内层键（`session-entries.entries[]` 是 pi 原始条目、开放对象；
    `subagents.states` 是动态状态直方图、开放对象；`models[].cost`/`session-history.messages[].usage` 开放对象）。
    条件出现的字段（attach 分支、`agents=1` 面板、`around` 分支、子会话 index）在契约里标 `required:false`。
  - 其余 58 条端点的 request/response 字段面尚未建模（仍以「端点表」说明列为准，诚实边界）。

**校验**（`node packages/protocol/fixtures.test.mjs` / `node pi-hub-server/scripts/check-protocol.mjs --strict`）：

- 契约结构：字段名合法且同层不重复、`type` 词表内、`required`/`nullable` 为布尔、`items` 只属 `array`、
  `fields` 只属 `object`；clients 非空的事件缺 `fields` = FAIL；X13 字段面端点缺 `request`/`response.fields` = FAIL。
- 夹具：`fixtures/sse/<type>.json` 的 `data` 逐字段对照契约 `fields` —— 必填缺席 / 类型不符 /
  `null` 违反 `nullable` / 样本出现契约未声明的键 = FAIL（`required:false` 可缺席；开放对象与无 `items` 数组不核）。
- 端点夹具（dispatch-r15）：`fixtures/endpoints/<id>.json` 的 `request` / `response` 走同一套逐字段判定 —— 契约声明了
  哪一侧就必须有哪一侧，没声明侧不许出现（`files.response` 出现 = FAIL）；有字段面的端点缺样本也 FAIL。
- 生成物：`protocol.generated.js` 的 `EVENT_FIELDS` / `ENDPOINT_FIELDS` 与契约归一化条目逐项相等；
  `ProtocolGenerated.kt` 的 `EVENT_FIELDS` / `ENDPOINT_FIELDS` 事件键、端点键与 `ProtoField` 元组顺序逐项相等。
- 差异门（`bin/diff.mjs`）：字段路径新增 = 只增；同一路径的 `type`/`required`/`nullable` 改了、
  字段被删、整段 schema 被删 = 破坏（`protocolVersion` 必须 +1 并进兼容矩阵）。

**生成物**（`node packages/protocol/bin/gen.mjs --write`，勿手改）：

- `packages/web/protocol.generated.js`：`EVENT_FIELDS`（事件 type → 冻结字段数组）、
  `ENDPOINT_FIELDS`（端点 id → `{request, response}` 冻结字段数组）。
- `pi-hub-android/.../ProtocolGenerated.kt`：`data class ProtoField` / `EndpointFields` +
  `EVENT_FIELDS: Map<String, List<ProtoField>>` / `ENDPOINT_FIELDS: Map<String, EndpointFields>`。

## 版本与弃用策略

- `protocolVersion`（当前 **1**）只在**破坏性**变更时递增。**服务端在 `GET /v1/health` 里回
  `protocolVersion`**（`protocol-r2` 起；源码常量 `src/protocol.mjs`，由 `scripts/check-protocol.mjs`
  与契约顶层 `protocolVersion` 对齐）。客户端拿它判断「对面这支 hub 支不支持我认的这批字段/事件」，
  不要用 `version`（产品版本号）做协议判断。
- **能力协商（client-audit 04 E7）**：`GET /v1/health` 的响应字段 `capabilities: string[]` 列出本构建声明的能力（契约
  `connection.negotiation.capabilitiesField = "capabilities"` + `connection.negotiation.capabilities[]`，服务端副本
  `src/protocol.mjs#PROTOCOL_CAPABILITIES`，由 `scripts/check-protocol.mjs` 对齐）：`queue-rewrite`、`bridge-answer`、
  `session-inactive`、`global-sse`、`handoff`、`session-create-idempotency`、`prompt-idempotency`、`error-retry`、`attach-relay`、`attach-rewind`、`masked-ui-input`（A3：ui_request input masked/sensitive 透传 + 掩码传输门 + 向 Pi RPC 声明客户端能力）。
  其中 `bridge-answer`、`handoff` 是历史兼容标记，不代表已退场的路由可用。新增能力先在契约登记（只增，不递增 `protocolVersion`）。
- **只增字段**：响应里新增字段允许随时出现，客户端必须忽略不认识的键；不新增删除/改名的字段。
- **老服务端降级**：客户端读到缺字段/旧形状时走降级分支，不把缺失当错误（例如 `empty`/`hide_empty`、
  `lineage`、`failureReason` 都是只增项）。
- **状态三档**：`stable`（对外契约）、`legacy`（保留一个版本，源码已删也允许在契约里留一段，
  机检门只 WARN）、`internal`（运维/诊断面，源码必须存在）。
- **弃用流程**：先标 `legacy` 并保持一个发布周期 → 两端都无消费 → 才从契约删除（删除那一步机检门会红，
  必须与源码一起改）。`legacy` 配对入口（`/v1/pair/{request,status,pending,approve,deny}`）、T9 标 `legacy` 的 boot/handoff 端点与
  sudo bridge 端点/事件/错误码（`session-bridge-answer`、`bridge_request`/`bridge_resolved`、`unknown_bridge_request`/`invalid_bridge_answer`/`insecure_bridge_transport`）当前即按此口径保留。
  **去插件化冻结保留（契约未动、`protocolVersion=1`）**：`GET/POST /v1/handoff`、boot 4 端点、`session-bridge-answer`
  以及 `plugins-search`/`plugins-install`/`plugins-remove` 的服务端路由已删除，契约条目
  与旧客户端消费面保留（`check-protocol` 对源码已无的 stable 端点按 `SERVER_UNBOUND_ENDPOINTS` 记 WARN，而非 FAIL）；
  `subagents`/`subagent-steer` 已于 2026-12-28 恢复（不再在 unbound 名单中）。
- 改端点/加端点时**同一轮**必须改：`src/` 路由、`packages/protocol/endpoints.json`、`docs/PROTOCOL.md`
  （`scripts/check-protocol.mjs` 会同时断言 `clients` 与源码路由）。
- 逐代兼容矩阵（哪一代协议 ↔ 服务端/网页/安卓哪几个版本号互为兼容）在
  [`docs/PROTOCOL-COMPAT.md`](PROTOCOL-COMPAT.md)，数字由 `node test/protocol.mjs` 对照三仓真实读数。

## 夹具与生成物（decouple-r3）

契约只管「叫什么」，不管「长什么样」。帧/错误体的**真实形状样本**与客户端常量都从契约派生：

- **夹具** `packages/protocol/fixtures/`：`sse/<event-type>.json`（事件帧，`data` 带该事件的真实字段）、
  `errors/<code>.json`（`http` + `{error, code}`）、`connection/{live,gap,comment-ping}.json`（边界帧 /
  缺口帧 / `: ping` 注释帧）、`endpoints/<id>.json`（端点 request/response 字段样本，`why` 说明代表的分支）。
  覆盖 = 契约（`events[]` 里 `clients` 非空的每条 + `errors[]` 每条 + 声明了 `request`/`response` 字段面的端点每条），
  缺一条或多一条都由 `node packages/protocol/fixtures.test.mjs` 判红。
- **生成物**（`node packages/protocol/bin/gen.mjs --write`，`--check` 逐字节比对；本仓 `scripts/gen-protocol.mjs` 只是转发壳；**勿手改**）：
  - `packages/web/protocol.generated.js`：`PROTOCOL_VERSION` / `CONNECTION` / `EVENT_TYPES` / `ERROR_CODES` /
    `EVENT_FIELDS` / `ENDPOINT_FIELDS` / `ENDPOINTS`（纯 ESM）；
  - `pi-hub-android/.../ProtocolGenerated.kt`：`object ProtocolGenerated`（const val + Set + 字段 schema
    `ProtoField` / `EVENT_FIELDS` / `ENDPOINT_FIELDS`）；
  - `pi-hub-android/protocol-verifier/src/test/resources/protocol-fixtures.json`：本目录夹具的合并快照（安卓 JVM 验证模块读它）。
  - 三件都带「由协议生成器（packages/protocol/bin/gen.mjs）生成，勿手改」头 + 契约 sha256；`--check` 退出码
    0=同步 / 1=漂移（含缺文件）/ 77=侧仓缺席（诚实 SKIP，不是通过）。
