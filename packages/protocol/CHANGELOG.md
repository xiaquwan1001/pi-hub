# 变更记录（pi-hub-protocol）

## v1.24.0 — 2026-12-30（按会话 ID 搜索）

- `GET /v1/sessions/search` 增加可选范围 `id`，匹配会话 ID 子串，复用无消息锚点的片段结构。默认仍为 `title,text`，旧列表查询不变，协议代仍为 1。
- `shared.sessionSearch.scopes` 固定范围及顺序，生成 Web、安卓常量并同步命中夹具和协议锁。

## v1.23.0 — 2026-12-29（A1 重放反馈 + A3 敏感输入能力；protocolVersion 仍 1）

> 全部 additive，`protocolVersion` 仍 **1**；契约计数不变（**95 端点 / 40 事件 / 150 错误码**）；Web 与 Android 生成物和两份协议锁同步 `packageVersion` 1.23.0。

- **`POST /v1/sessions` 只增响应字段 `dedupe:boolean`**（required:false）：首次创建 `201 dedupe:false`、短窗口（60 s）幂等命中 `200 dedupe:true` 并回首次完整 value；入口 `cwd` 按 `realpath` canonical 化并拒绝不存在/非目录（`400 cwd_missing`）；幂等作用域 = 鉴权主体 + canonical cwd + `clientRequestId`（两目录即使同 key 也独立）。
- **`POST /v1/sessions/:id/prompt` 只增响应字段 `dedupe:boolean`**（required:false）：保持 200/202 语义，首次与命中同 status 同业务字段（仅 `dedupe` 标明重放）。
- **能力协商新增 `masked-ui-input`**：服务端声明支持 `ui_request` input 的 `masked/sensitive` 透传与掩码答案传输门；Hub 作为 Pi RPC 客户端通过 `client_capabilities` 声明能力，web 在能力未知/缺失时拒绝收集敏感输入，不按标题猜密码。
- **夹具/生成物/文档**：`fixtures/endpoints/{health,sessions-create,session-prompt}.json` 同步；web `protocol.generated.js`/`protocol.lock.json` 重新生成；`docs/PROTOCOL.md` 同步。

## v1.22.0 — 2026-12-27（T9 剩余协议批次：`ui_request` input 只增 `masked`/`sensitive`；`plugins_unavailable` 错误码；sudo bridge 端点/事件/错误码标 `legacy` + web 密码框；`protocolVersion` 仍 1）

> 全部 additive / 状态标注，`protocolVersion` 仍 **1**；契约计数 **93 端点 / 40 事件 / 149 错误码**（+1）；生成物与两份 `protocol.lock.json` 同步 `packageVersion` 1.22.0。

- **`ui_request` 只增 `masked`/`sensitive`**（E-T9-2）：契约 `events[ui_request].fields` 增可选 boolean `masked`/`sensitive`（缺省 `false`，旧服务端缺省按 false）；`src/pi-session.mjs#uiRequestEvent` 只透传标志、不携带答案；web `packages/web/ui-request.js` 在 `input` 且 `masked:true`（或 `sensitive:true`）时渲染 `type=password`（`autocomplete=new-password`、无 name/id、不回显）；夹具 `fixtures/sse/ui_request.json` 同步。
- **新错误码 `plugins_unavailable`**（E-T4-6，+1）：503，插件管理面（`/v1/plugins/search|install|remove`）在 hub 生产组合根未注入执行器时诚实返回；`fixtures/errors/plugins_unavailable.json` + `docs/PROTOCOL.md` 错误表同步。
- **sudo bridge 标 legacy**（T9 第一阶段，随 `pi-sudo-gate@0.1.0` 落地）：`session-bridge-answer` 端点、`bridge_request`/`bridge_resolved` 事件、`unknown_bridge_request`/`invalid_bridge_answer`/`insecure_bridge_transport` 错误码在契约与 `docs/PROTOCOL.md` 标 `status:"legacy"`（保留一个发布周期，不删实现、不删 `extensions/hub-sudo-gate.js`，安全断言不降级）；记录于 `docs/PROTOCOL.md` 与 `docs/PLUGIN-BRIDGE.md` §6。
- **测试/门**：`test/events-passthrough.mjs` / `test/ui-confirm-timeout.mjs` 补 ui_request 掩码正控与「密码不落日志/不进 ring/snapshot/事件负载」断言；新增 `test/ui-request-masked.mjs`（假 DOM：`masked:true` 渲染密码框、缺省仍 `type=text`、回答只发 `{value}`）；`docs/PROTOCOL.md` / `packages/protocol/README.md` / 根 `README.md` 契约计数块与 `docs/PROTOCOL-COMPAT.md` 同步 149。

## v1.21.0 — 2026-12-27（T9 插件侧迁移：boot 4 端点 + `/v1/handoff` 2 端点标 `status:"legacy"`；会话导出新增可选 `request.format`；`protocolVersion` 仍 1）

> T9 部分为状态标注；会话导出为 additive 请求字段（`html`/`md`/`txt`，缺省 `html`）；契约计数不变（**93 端点 / 40 事件 / 148 错误码**）；生成物与两份 `protocol.lock.json` 同步 `packageVersion` 1.21.0。

- **boot 4 端点标 legacy**：`GET/PUT /v1/ops/boot-list`、`GET/PUT /v1/workspaces/boot-inbox` 的读写/校验语义已迁回插件 `pi-auto-boot/contract`（hub `src/boot-config.mjs` 改薄调用；契约测试/阴控同步）。端点在 `protocolVersion=1` 内保留一个发布周期，新客户端不要用；下一协议版本再决定只读化/删除。
- **handoff 2 端点标 legacy**：`GET/POST /v1/handoff` 主消费方插件（`pi-peer-agent@0.9.0` / `pi-agent-handoff@0.15.0`）已改走通用 `GET/POST /v1/sessions` + `prompt`；按 D17 会话窄令牌不放宽，窄令牌下插件仍作冻结回退，端点保留一个发布周期，新客户端不要用。
- **会话导出 additive `request.format`**：`POST /v1/sessions/:id/export` 请求只增可选 `format`（`html|md|txt`，缺省 `html`）；`html` 仍走 pi `export_html`，`md`/`txt` 由 hub 生成；夹具/生成物/文档同步。
- **文档**：`docs/PROTOCOL.md` 端点表同步 `legacy` 状态与导出格式口径；`docs/PLUGIN-BRIDGE.md` §6 记录 boot 薄调用落地。

## v1.20.0 — 2026-12-25（attach-relay control 平面夹具与 attach-relay/attach-rewind capabilities；protocolVersion 仍 1）

> 计划与验收：套件根 `plans/attach-rewind-impl-r1/`、`plans/attach-live-stream-r1/`。全部 additive，`protocolVersion` 仍 **1**；契约计数不变（**93 端点 / 40 事件 / 148 错误码**）；生成物与两份 `protocol.lock.json` 同步 `packageVersion` 1.20.0。

- **能力协商新增 2 项 capability**：`endpoints.json` 的 `GET /v1/health` `capabilities` 增 `attach-relay`（attach 只读会话的 relay control 平面）与 `attach-rewind`（relay 已连且插件声明 `ops:["rewind"]` 时允许 `/tree` 回退经 relay 转发）；两者均为能力清单新增（additive）。
- **`session-detail` 只增可选 `relay: {connected:boolean, ops:string[]}`**：`endpoints.json` 在 `session-detail` 响应的 `session` 内与顶层各声明一份可选 `relay`（attach relay 连接状态与 ops 清单，供 web/android 门控 `/tree` 回退）；不新增错误码。
- **attach-relay control 平面共享夹具（17 文件 / 29 帧）**：`fixtures/attach-relay/` 覆盖 `hello/ready(+ops)`、`control/control_result(ok/unchanged/truncated/5 错误码)`、`leaf_changed` 与事件子集；`fixtures.test.mjs` 自检与阴控同步扩展，供跨仓 C37 对拍。
- **契约 diff 规则**：`bin/diff.mjs` 把能力清单（`health.capabilities`）新增视为 additive、删除才 breaking；`diff.test.mjs` 补正/阴控。
- **文档路径迁移**：本轮将内部计划路径从 `.pi/plans/` 迁到可见的 `plans/`。

## v1.19.0 — 2026-12-24（审计批次 additive：扩展模式/能力协商/端点字段面/共享常量与公共 i18n 真源；protocolVersion 仍 1）

> 计划与验收：套件根 `plans/audit-20261223/`、`plans/client-audit-20261224/`、`plans/rewind-fidelity-r1/`。全部 additive，`protocolVersion` 仍 **1**；契约计数不变（**93 端点 / 40 事件 / 148 错误码**）；生成物与两份 `protocol.lock.json` 同步 `packageVersion` 1.19.0。

- **`POST /v1/sessions` 只增可选 body 字段 `extensions: "all" | "none"`**（只影响新 spawn；非法值 `400 invalid_session`，不新增错误码）：
  - `"none"` = 不加载用户/自动发现扩展（`--no-extensions`），但**仍加载 hub 自带** `hub-tree` 与 `hub-sudo-gate`（`/tree <entryId>` 与 sudo 降级门保持可用；不加载 better-custom-provider/用户扩展）；
  - `"all"` = 与 env 默认 `all` 同口径；字段缺省时保持进程 `PI_HUB_EXTENSIONS` 旧行为（all/explicit/none 不变）；
  - 响应只增顶层 `extensions: {requested, mode, hubExtensions, controllable}` 回显实际生效口径：已 live 复用回该会话实际 `mode`，attach（桌面持有、不 spawn）诚实回 `controllable:false` / `mode:null`。
- **能力协商与客户端语义契约**：`GET /v1/health` 增 `capabilities`；错误封套 `errorEnvelope` + `Retry-After`；请求幂等键 `clientRequestId`/`clientMessageId`；`CONNECTION` 增 `globalStream`/`last-event-id` 与 `sessionsDigest`。
- **端点字段面/事件 scope/权限结构化**：补 12 端点字段面、`events.scope`、operator/sessionToken 权限字段；E1 二期端点字段 schema 扩至 55/93 并配共享夹具。
- **共享常量与 i18n 公共键真源**：`shared` 11 项/12 个数值常量 + `fixtures/i18n/common.{zh-CN,en}.json` 单一真源（183 键，含 rewind-fidelity-r1 新增 11 键与 `rewind.pickerKindCustom` 改绑「自定义条目/Custom entry」）；`bin/check-i18n-common.mjs` 带 6 组阴控，两端键表逐字对齐。
- **客户端同步**：web `protocol.lock.json`/`protocol.generated.js` 与 android `protocol.lock.json`/生成物/夹具快照按 `gen --write` 同步。

## v1.18.0 — 2026-12-23（子代理归属字段 steerable/ownerSessionId + 409 not_steerable；protocolVersion 仍 1）

> 全部 additive，`protocolVersion` 仍 **1**；契约计数 **93 端点 / 40 事件 / 148 错误码**；生成物与两份 `protocol.lock.json` 同步 `packageVersion` 1.18.0。

- **`GET /v1/subagents` 的 `agents[]` 新增可选字段**：`steerable`（boolean，仅当前会话直接拥有的 run 为 true；祖先/交接前旧会话的 run 为 false）与 `ownerSessionId`（string|null，run 的 status.json.sessionId 归属）。
- **新错误码（+1）**：`not_steerable`（409；`POST /v1/subagents/:runId/steer` 对 `steerable=false` 在转发前拒绝）+ `fixtures/errors/not_steerable.json`。
- **测试/门**：`fixtures.test.mjs`、`diff` additive、`gen.mjs --check`、`check-compat` 全绿。

## v1.17.0 — 2026-12-23（插件搜索/安装/删除端点 + 错误码；protocolVersion 仍 1）

> 全部 additive，`protocolVersion` 仍 **1**；契约计数 **93 端点 / 40 事件 / 147 错误码**；生成物与两份 `protocol.lock.json` 同步 `packageVersion` 1.17.0。

- **3 个插件运维端点**：`GET /v1/plugins/search`（候选搜索）、`POST /v1/plugins/install`（安装）、`POST /v1/plugins/remove`（卸载）；operator 门 + CSRF、主机串行、固定 argv；`endpoints.json` 契约声明。
- **新错误码（+7）**：`invalid_plugin_query`、`invalid_plugin_source`、`plugin_not_installed`、`plugin_operation_busy`、`plugin_search_failed`、`plugin_install_failed`、`plugin_remove_failed` + 七份 `fixtures/errors/*.json`。

## v1.16.0 — 2026-12-22（原生 pi 模型/网关配置端点 + 错误码；protocolVersion 仍 1）

> 计划与验收：套件根 `plans/client-pi-config-r1/`。全部 additive，`protocolVersion` 仍 **1**；契约计数 **90 端点 / 40 事件 / 140 错误码**；生成物与两份 `protocol.lock.json` 同步 `packageVersion` 1.16.0。

- **2 个新端点**：`GET /v1/pi/model-config`（脱敏模型/网关摘要）、`PUT /v1/pi/model-config/gateway`（写回网关 URL/key；留空保持、clearKey 显式清、rev 乐观锁）；`endpoints.json` 契约声明。
- **新错误码（+6）**：`pi_config_conflict`、`pi_config_corrupt`、`pi_config_invalid`、`pi_config_read_failed`、`pi_config_write_failed`、`pi_provider_not_found` + 六份 `fixtures/errors/*.json`。


## v1.15.0 — 2026-12-22（boot-GUI 窄端点 + 终止错误字段 + user_message entryId；protocolVersion 仍 1）

> 计划与验收：套件根 `plans/user-todo-20261222/`。全部 additive，`protocolVersion` 仍 **1**；契约计数 **88 端点 / 40 事件 / 134 错误码**；生成物与两份 `protocol.lock.json` 同步 `packageVersion` 1.15.0。

- **boot-GUI 4 端点**：新增 `GET/PUT /v1/ops/boot-list`、`GET/PUT /v1/workspaces/boot-inbox`（operator/CSRF 与窄路径边界；validateOnly 临时试算）；`endpoints.json` 契约声明。
- **新错误码（+5）**：`boot_read_failed`、`boot_validator_unavailable`、`boot_write_failed`、`invalid_boot_content`、`workspace_not_found` + 五份 `fixtures/errors/*.json`。
- **SSE `assistant_message` 只增可选 `errorMessage`**（nullable；空正文异常终止/错误收尾展示；夹具同步）。
- **SSE `user_message` 只增可选 `entryId`**（已发未响应（流式中）即可编辑/回退；夹具同步）；`session-history` 尾条 user 同字段。


> 一个 tag = 一个可安装版本；`v*` tag 触发 CI `npm pack` 并挂到 GitHub Release
> （资产名 `pi-hub-protocol-<version>.tgz`）。`package.json` 的 `version` 是唯一真源；
> `protocolVersion` 是线缆形状代际（契约目前仍是 1），与包版本号是两件事。
> 发版顺序：**先改 version，再打同名 tag**；npm 发布人工走 `npm-pub publish`。

## v1.14.0 — 2026-12-21（附件跨端可见：`attachments` additive 字段，protocolVersion 仍 1）

> 计划与验收：套件根 `plans/attachment-cross-client-visibility-r1/`。全部 additive，`protocolVersion` 仍 **1**；契约计数不变（84 端点 / 40 事件 / 129 错误码）；生成物与两份 `protocol.lock.json` 同步 `packageVersion` 1.14.0。

- **`session-history` 响应 `messages[]` 只增可选 `attachments`**：`[{type:"image"|"doc", name:string, path:string, mimeType?:string}]`；`path` 为 `UPLOAD_DIR` 下绝对路径（经既有 `/v1/files?path=` 取），正文 `text` 不变；夹具 `fixtures/endpoints/session-history.json` 同步 image+doc 样例。
- **SSE `user_message` 只增可选 `attachments`**：同形数组（仅非空时携带）；夹具 `fixtures/sse/user_message.json` 同步 image 样例。
- **旧客户端兼容**：两字段均 `required:false`，旧 web/android 忽略未知键；`attach` 模式文档 `[附件] path` 尾注通道继续兼容。

## v1.13.0 — 2026-12-19（sudo-bridge-r1 Lane2：sudo bridge 转发事件/端点 + 3 错误码，protocolVersion 仍 1）

> 计划与验收：套件根 `plans/sudo-bridge-r1/`（Lane 2：协议 additive + 服务端转发/端点/传输门）。全部 additive，`protocolVersion` 仍 **1**；契约计数 **84 端点 / 40 事件 / 129 错误码**；生成物与两份 `protocol.lock.json` 同步 `packageVersion` 1.13.0。

- **新事件 `bridge_request`**（clients web+android）：字段 `type` / `reqId` / `kind`(`confirm`|`password`) / `command` / `reason` / `timeout`(integer|null) / `toolCallId`(string|null)；**绝不含 password/秘密**；进环形缓冲可回放（夹具 `fixtures/sse/bridge_request.json`）。
- **新事件 `bridge_resolved`**（clients web+android）：字段 `type` / `reqId` / `outcome`（`confirmed`/`declined`/`password_provided`/`cancelled`/`timeout`/`peer_closed`/`error`）；用于多端 dismiss 与重连一致性（无秘密；夹具 `fixtures/sse/bridge_resolved.json`）。
- **新端点 `session-bridge-answer`**：`POST /v1/sessions/:id/bridge/:reqId`（auth device，clients web+android）；请求三选一 `{confirmed:boolean}`（仅 confirm）| `{password:string}`（仅 password，1..1024）| `{cancelled:true}`；响应 `{ok:true}`（不回显密码）；端点夹具 `fixtures/endpoints/session-bridge-answer.json`。
- **新错误码（+3）**：`unknown_bridge_request`（409）、`invalid_bridge_answer`（400）、`insecure_bridge_transport`（403）+ 三条 `fixtures/errors/*.json`。密码答案传输门默认严格（TLS 或本机直连 `isLocalRequest`），显式逃生阀能力接口 `PI_HUB_ALLOW_PLAINTEXT_SUDO_PASSWORD=1` 默认 off。
- **消费侧生成物**：`bin/gen.mjs --write` 同步 web/android 常量、夹具快照与两份 `protocol.lock.json`；web/android 掩码 UI 消费属 Lane 3（`check-protocol.mjs` 的 PENDING 表临时登记，Lane 3 落地后删除）。
- **同轮文案/语义（rewind-any-point-r1 N6，零契约形状变更）**：`session-entries` 的 summary 更新为「非 live 读会话文件原始树记录（不 spawn，形状不变）」；`/tree <entryId>` 放开任意 entry（同会话原地换叶，landing before/at、幂等 unchanged、warnings）为服务端行为与文档同步，未新增端点/事件/错误码。

## v1.12.1 — 2026-12-19（契约包发版：queue-reorder-r1 / dup-session-send-r1 / session-ops-panel-r1 Phase 1 契约增量，protocolVersion 仍 1）

> 本版把仓库内三段「未发版」契约变更一起打包发布（全部 additive，`protocolVersion` 仍 1；契约计数 83 端点 / 38 事件 / 126 错误码）；生成物与两份 `protocol.lock.json` 同步 `packageVersion` 1.12.1。

- queue-reorder-r1：`queue` 事件只增 `items`/`version` + `POST /v1/sessions/:id/queue/move` + `GET /v1/sessions/:id/queue` + `invalid_queue_move`/`queue_conflict`/`queue_entry_not_movable` 错误码与夹具。
- dup-session-send-r1：`POST /v1/sessions` 请求只增可选 `clientRequestId` 幂等键说明。
- session-ops-panel-r1 Phase 1：新端点 `GET /v1/admin/diagnostics`；`GET /v1/admin/status` 只增投影字段；新错误码 `operator_required`（详见下方对应段落）。

## 未发版 — session-ops-panel-r1 Phase 1（状态投影 + 只读运维面板 + 权限边界按 Q1/Q6/Q7）

> `protocolVersion` 仍 **1**（全部 additive）；契约计数 **83 端点 / 38 事件 / 126 错误码**。
> 计划与验收：套件根 `plans/session-ops-panel-r1/`（Phase 1：状态投影收拢 + 只读运维面板 web + 权限边界最小落地）。

- **新端点 `GET /v1/admin/diagnostics`**（只读诊断：配置来源表 / 路径 / 日志尾 `?logBytes=8192` 上限 64KB / 上次 `POST /v1/doctor` 缓存 / systemd / autoStatus / unknownEvents；永不含主令牌、设备令牌或设备哈希）。默认 cookie → `403 admin_requires_token`；**Q6** 主机侧只读开关开启后 cookie GET 只读可读但 `redacted:true`（无 `logTail/paths/配置文件路径`），完整诊断恒限 operator。
- **`GET /v1/admin/status` 只增字段**：`service`（版本/skew/pid/listen/mode/restartable/modeReason/systemd/systemdAt）、`counts:{live,working,parked,inactive,revivable}`（聚合范围 = liveSessions 的 live 行；live-only 聚合下 `revivable` 恒 0，全量聚合留 Phase 2）、`canOperate`；`liveSessions[]` 增权威 SessionView 字段 `presence/work/owner/externalOwnerAlive/handedOffTo/parked/revivable/revivableReason`（旧字段逐字段保留）；`clients` 增 `web`。Q6 只读放行时 `updateHint=null` / `canOperate=false`。
- **新错误码 `operator_required`**（403）+ `fixtures/errors/operator_required.json`：**Q7 方案 A** 统一门——`POST /v1/sessions/:id/inactive`、`DELETE /v1/sessions/:id`、`POST /v1/settings {maxLive}`、`POST /v1/workspaces/inactive`（复核 P1-1：同类会话级批量停止 + 持久偏好写入，同批入 operator 门）的写路径归 operator（未授权 cookie → 403 `operator_required`；主令牌/设备令牌/已完成配对式一次授权的 web 客户端可写）；`POST /v1/doctor` 重跑同归 operator 门且每身份 5 次/分（`429 rate_limited`）；`/v1/admin/*` 写路径同门。
- **Q6 viewer 读 `/v1/admin/*`**：默认仍 403 `admin_requires_token`（`test/admin.mjs` 既有断言保留）；主机侧只读开关开启后仅只读 GET 可读、写仍 403；redacted 诊断的 doctor 缓存同时剥离主机路径（`sessionsDir.path`/`pi.sessionFile`，复核 P2-1）。
- **`live_sessions` SSE 快照行不改形状**（复核 P2-3）：SessionView 权威字段只进 `/v1/sessions` 行与 `/v1/admin/status.liveSessions`；SSE 快照/增量仍只带契约已声明字段（要扩到 SSE 需后续契约 additive）。
- **生成物同步**：`gen --write` 同步 web/android 生成物与两份 `protocol.lock.json`（`packageVersion` 仍 1.12.0，待发版时 bump）。

## 未发版 — dup-session-send-r1（`POST /v1/sessions` 只增 `clientRequestId` 幂等键）

> `protocolVersion` 仍 **1**（additive）；端点 / 事件 / 错误码计数不变（82 端点 / 38 事件 / 125 错误码）。
> 计划与验收：套件根 `plans/dup-session-send-r1/`（修复 2026-12-19 07:34 网页连按 Enter 并发建出两个同名会话）。

- **`POST /v1/sessions` 请求只增可选字段 `clientRequestId`**（字符串；新建会话幂等键）：仅不带 `id` 的新建路径生效，同鉴权主体 + 同 key 在 60 s 内重复/并发只创建一次并返回首次的同一 `{session, boot}`，不重复广播 `session_added`；失败不缓存（可重试）；不同 key / 不同 auth 各自创建；不带该字段保持旧行为（resume 带 `id` 语义不变）。
- **生成物同步**：`gen --write` 同步 web/android 生成物与两份 `protocol.lock.json`（`packageVersion` 仍 1.12.0，待发版时 bump）。

## 未发版 — queue-reorder-r1（排队消息改序/切换 kind：事件扩字段 + 新端点 + 新错误码）

> `protocolVersion` 仍 **1**（全部 additive）；契约计数 **82 端点 / 38 事件 / 125 错误码**。
> 计划与验收：套件根 `plans/queue-reorder-r1/`（Stage 0 契约+纯函数，Stage 1 服务端；web/android 消费另派 Stage 2/3）。

- **事件 `queue` 只增字段**：新增 `items:[{id,kind,index,text,source,sourceTag,locked}]` 与 `version`（`items[].index` 冻结为该 kind 内下标，不是 `items` 数组下标）；`steering`/`followUp` 逐字不变；夹具 `fixtures/sse/queue.json` 同步（含 system/sourceTag 样本）。两个新字段标 `required:false`（additive 语义：旧服务端 ≤1.12.0 的帧没有它们，客户端按缺省降级，不得因为缺字段拒帧）。
- **新端点**：`POST /v1/sessions/:id/queue/move`（同 kind 改序 splice 语义；跨 kind 切属性省略 `to.index` 保持原相对位置钳制 `min(fromIndex,目标组长度)`；`expectedText`/`expectedVersion`/`opId`）与 `GET /v1/sessions/:id/queue`（只读影子快照 `{steering,followUp,items,version,known}`）。既有 `queue/clear|remove|update` 响应只增 `items`/`version`、请求只增可选 `id`/`expectedVersion`/`opId`。
- **新错误码**：`invalid_queue_move`（400）、`queue_conflict`（409，响应体 `error.data.current` 附当前权威队列快照）、`queue_entry_not_movable`（409，策略预留位；用户裁定系统/插件通知不锁，`locked` 默认 false）+ 三条 `fixtures/errors/*.json`；错误体新增可选 `data` 约定（additive，不改 `message/code/hint`）。
- **消费侧生成物**：`gen --write` 同步 web/android 常量、夹具快照与两份 `protocol.lock.json`（`packageVersion` 仍取 `package.json`，待发版时 bump）。web/android 消费由 Stage 2/3 落地（`check-protocol.mjs` 的 `PENDING_CLIENT_ENDPOINTS` 临时登记两新端点）。

## v1.12.0 — 2026-12-19（重启控制台：管理面只增字段 + 新错误码 `invalid_resume_selection`）

> `protocolVersion` 仍 **1**（只增字段/错误码）；契约计数 80 端点 / 38 事件 / 122 错误码。

- **`GET /v1/admin/status` 只增字段**：`liveSessions[]` 增 `preview` / `cwd` / `pid` / `liveness` / `inactive` / `meaningful` / `resumeEligible` / `resumeSkipReason`（含空会话，供重启控制台展示「会打断谁、能不能重建」）；`interrupted[]` 增 `resumeSelected` / `prompt` / `continueNotified` / `reason`。
- **`POST /v1/admin/restart` / `POST /v1/admin/update` 只增请求字段**：`resumeSessions`（显式重建白名单数组；`[]`=一个都不重建，不给=全部可重建）与 `resumePrompts`（`{sessionId: text}` per-session 继续提示覆盖）；restart 响应只增 `selectedSessions`。
- **新错误码**：`invalid_resume_selection`（400，`resumeSessions`/`resumePrompts` 形状不对或超限）+ `fixtures/errors/invalid_resume_selection.json`；生成物与两份 `protocol.lock.json` 由 `gen --write` 同步（`packageVersion` 1.12.0）。

## v1.11.0 — 2026-12-18（解耦收口：npm 元数据补全 + README 重写为独立包视角；契约零变更）

> 计划：套件根 `plans/suite-decouple-ui-i18n-r1/`。**`protocolVersion` 仍 1**——本版不动
> `endpoints.json` 与夹具（80 端点 / 38 事件 / 121 错误码），`contractSha256` 逐字节不变；无 breaking。

- **npm 元数据补全**：`package.json` 补 `homepage` / `bugs` / `keywords` / `engines`（`node >=22.19`），
  `description` 写明「端点 / SSE 事件 / 错误码 / 字段 schema 契约 + 零依赖 Node 消费入口与生成器」——
  npm 包页说明与 GitHub 首页 README 对齐。
- **README 重写为独立包视角**：清掉旧单仓路径（`protocol/endpoints.json`），计数以 `endpoints.json` 实取
  （80 / 38 / 121），说明本包与 `pi-hub-server` / `pi-hub-web` / `pi-hub-android` 的关系与 `gen` / `diff` 两个 bin，
  以及客户端 `protocol.lock.json` 的消费方式。
- **下游解耦/发布形态门以本包为唯一真源**：`pi-hub-server/scripts/check-compat.mjs`（C1..C10 + `--selftest` 阴控）
  与 `check-pack-install.mjs`（R1..R3 + `--selftest`）读本包 `endpoints.json` / `package.json`，
  核协议包版本 ↔ web/android `protocol.lock.json` ↔ server 依赖 pin 与 `PROTOCOL_VERSION` 全部对齐；
  `node bin/gen.mjs --check` 保持三件产物 + 两份 lock 逐字节同步。
- **消费侧生成物同步**：`node bin/gen.mjs --write` 把 web / android 两份 `protocol.lock.json` 的
  `packageVersion` 推到 `1.11.0`（`contractSha256` 不变）；web 与 android 的 i18n 与交互统一不触及契约面。

## v1.10.1 — 2026-12-18（B4 hub 瘦身：`boot_config_invalid` 标 legacy；协议包 1.10.x 补丁）

> `protocolVersion` 仍 1（不删错误码，不判 breaking）；本版为 metadata-only 补丁。

- **`boot_config_invalid` 改 `status: "legacy"`**（`http: null` 不变，夹具 `fixtures/errors/boot_config_invalid.json` 保留）：
  hub 侧 boot 调度/CLI 已迁至 pi-taskboard（B4），`/v1/admin/boot` 与服务端该错误码已移除；
  按 diff 门口径直接删错误码 = breaking，故标 legacy 保留一个发布周期。
- **消费侧生成物**：`node bin/gen.mjs --write` 同步 web/android 常量、夹具快照与两份 `protocol.lock.json`
  （`packageVersion` = 1.10.1，`contractSha256` 随 `endpoints.json` 更新）。
- 计数不变：端点 80、SSE 事件 38、错误码 121。

## v1.10.0 — 2026-12-18（automation-boundaries-r1：GET /v1/usage 薄用量读数端点 + invalid_since 错误码）

> 计划与实现：套件根 `plans/automation-boundaries-r1/`（HUB-REPORT）。
> **`protocolVersion` 仍 1**——只增端点/错误码/夹具，不改既有语义（additive）。

- **新增端点 `GET /v1/usage`**（只读用量读数，依赖 `since`；服务端实现 pi-hub 0.62.0）；
- **新增稳定错误码 `invalid_since`**（400，`since` 参数非法）+ 夹具 `fixtures/errors/invalid_since.json`；
- **计数**：端点 80、错误码 121（README 同步）；
- **消费侧生成物**：`node bin/gen.mjs --write` 同步 web/android 常量、夹具与两份 `protocol.lock.json`（`packageVersion` = 1.10.0）。

## v1.9.1 — 2026-12-18（dispatch-r17：运维卡端点摘要同步续接/自更新默认开）

> 计划与复核：套件根 `plans/dispatch-r17/`（s-cont 实现，独立复核 REVIEW-server-web/a-cont）；
> 本仓 lane 报告 `plans/dispatch-r17/LANE-release.md`。**`protocolVersion` 仍 1**——只改 3 条端点摘要文本，
> 不改路径/字段/事件/错误码语义；契约 sha256 随摘要变更（`df6ff24855c4…`）。

- **端点摘要（只改 `summary` 文案，3 条）**：
  - `admin-status`：标明 `resumeAfterRestart` 与 `allowSelfUpdate` 默认开启；
  - `admin-settings`：标明明示 `{resumeAfterRestart}` 默认 true、显式 false 仍生效；
  - `admin-update`：旧「默认关闭，`PI_HUB_ALLOW_SELF_UPDATE!==1` → 403」改为「默认开启，`settings.allowSelfUpdate=false` 或 `PI_HUB_ALLOW_SELF_UPDATE=0` → 403」。
- **消费侧生成物**：`node bin/gen.mjs --write` 重写 web `protocol.generated.js` / 安卓 `ProtocolGenerated.kt` / `protocol-fixtures.json`
  与两份 `protocol.lock.json`（`packageVersion` = 1.9.1，`contractSha256` 随上述摘要更新）。
- **语义口径**（服务端实现见 `pi-hub-server` 0.61.0）：`resumeAfterRestart`/`allowSelfUpdate` 三源都未给值时为 true；
  settings/env/请求显式 false 仍优先生效；重启续接提示含「未完成的子代理请重新派发」。

## v1.9.0 — 2026-12-18（dispatch-r15：端点字段 schema 二期 + 稳定错误码补齐）

> 计划与复核：套件根 `plans/dispatch-r15/`（四子仓总门 50 PASS / 0 FAIL / rc=0；独立复核 PASS-WITH-NOTES）；
> 本仓 lane 报告 `plans/dispatch-r15/LANE-P-PROTO.md`。**`protocolVersion` 仍 1**——只增字段/错误码/夹具，不改既有语义。

- **端点字段 schema 二期（17 条高频端点）**：`endpoints.json` 给 `health`、`settings-get`、`settings-set`、`models`、`commands`、
  `subagents`、`subagent-steer`、`session-detail`、`session-history`、`session-entries`、`session-prompt`、`session-abort`、
  `session-name`、`session-model`、`session-compact`、`files`、`workspace` 补 `request`/`response.fields`（共 257 个字段节点；
  加上 r14 的 4 条共 21 条端点声明了字段面）；方向语义写进 `bin/schema.mjs` 与 `README.md`（`files` 响应是二进制流 ⇒ 不声明 response）；
  `bin/schema.mjs#REQUIRED_ENDPOINT_SCHEMA` 扩到 21 条（删任一条的 `request.fields`/`response.fields` 都红）；未覆盖的 58 条端点已登记。
- **稳定错误码补齐（+13，只增）**：`body_too_large`(413)、`commands_unavailable`(503)、`empty_body`(400)、`entries_failed`(500)、
  `export_path_invalid`(500)、`fork_failed`(500)、`invalid_enabled`(400)、`invalid_json`(400)、`invalid_level`(400)、
  `invalid_model`(400)、`invalid_session_name`(400)、`invalid_ui_answer`(400)、`models_unavailable`(503)；`errors[]` 107 → 120，
  既有 107 条逐字未变。
- **夹具与校验**：新增 `fixtures/endpoints/*.json`（21 个）与 `fixtures/errors/*.json`（13 个）——端点 21/21、错误码 120/120 全覆盖；
  `fixtures.test.mjs` 允许 `endpoints/` 目录并逐字段对照 + 7 组阴控；`test.mjs` 增 17 端点字段面覆盖 / 新错误码 / 3 组坏样本。
- **消费侧**：`bin/gen.mjs --write` 重写 web `protocol.generated.js`（`ENDPOINT_FIELDS` 21 / `ERROR_CODES` 120）、
  `ProtocolGenerated.kt`、`protocol-fixtures.json` 与两份 `protocol.lock.json`（`packageVersion` = 1.9.0，契约 sha256 未变）。

## v1.8.0 — 2026-12-17（dispatch-r13/r14：global-events + 字段 schema 首期 + session-entries clients 补 web）

- 新增端点 `GET /v1/events` 全局 SSE（`global-events`）；`session-entries.clients` 补 `web`。
- 字段 schema 首期：38 事件 `fields` + `sessions-list`/`workspaces`/`workspaces-inactive`/`session-inactive` 的 `request`/`response.fields`。
