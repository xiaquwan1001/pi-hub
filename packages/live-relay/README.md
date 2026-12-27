# pi-hub-live-relay

> 已并入 hub：源码位于 `pi-hub-server/packages/live-relay/`，随 `pi-hub-server` 包发布；扩展开销由 hub 仓统一维护（不再在 `pi-plugins-src` 单列）。

**owner 侧 attach 实时流转发（薄扩展）**：在桌面 TUI 的 pi 会话里监听扩展事件，把冻结事件子集通过本机 Unix socket JSONL 转发给 pi-hub 的 relay ingress（attach 会话的实时增量来源）。

- **只转发、不仲裁**：JSONL tail 永远是最终权威；插件不做 replay、不做本地队列、不保存历史。
- **本机 Unix socket only**：不新增远端可写面；连接前检查目录 0700 / socket 0600 / 同 uid / 拒绝符号链接；token 文件 0600 / 同 uid / 拒绝符号链接；不写日志泄漏 token。
- **fail-open**：无 `listen.json`、无 hub socket、无 token、握手失败/断连都不抛进 TUI，异步退避重连（1s→2s→5s 封顶）。
- **薄装配**：协议/发现/索引/客户端逻辑都在 `src/*.mjs`，`extensions/pi-hub-live-relay.ts` 只做宿主事件接线。

## 安装

```bash
# 方式 A：安装 hub 包（根 package.json 的 pi.extensions 指向本目录扩展）
pi install npm:pi-hub-server
# 方式 B：本地检出直接指向本目录
pi install ./pi-hub-server/packages/live-relay
```

零运行时 npm 依赖；宿主 `@earendil-works/pi-coding-agent` 仅作为可选 `peerDependencies`。只在 `ctx.mode === "tui"` 且非 `PI_HUB=1`（hub 自己 spawn 的 live 会话）时启用。

## 协议（HUB-CONTRACT.md §1）

### 发现与鉴权（插件侧读取）

`socket` 优先级：

1. `PI_HUB_RELAY_SOCKET`
2. `<CONFIG_DIR>/listen.json` 的 `relay.socket`（缺失/坏字段按默认层忽略）
3. `$XDG_RUNTIME_DIR/pi-hub-relay/relay.sock`
4. 无 `XDG_RUNTIME_DIR` 时 `/tmp/pi-hub-relay-<uid>/relay.sock`

`CONFIG_DIR` = `PI_HUB_CONFIG_DIR` > `$HOME/.config/pi-hub`（与 `pi-hub-client` 同口径）。

`token` 优先级：

1. `listen.json` 的 `relay.tokenFile`
2. `<CONFIG_DIR>/relay-token`
3. `<CONFIG_DIR>/token`（回退）

每次连接重读 token 文件：hub 轮换 = 原子重写 tokenFile，插件下次重连生效，**不重启 TUI**。token 文件必须 0600、属主当前 uid、非符号链接、非常规文件拒绝；socket 目录必须 0700、socket 必须 0600、同 uid、拒绝符号链接。

### 帧与握手

- UTF-8 JSON Lines，单行硬上限 **64 KiB**（`MAX_FRAME_BYTES = 65536`）；超限由 hub 回 `error{code:"frame_too_large"}` 再断连。插件发送前用 `frameByteLength` 自检：`tool_start` 的超大 `args` 本地降级（截断字符串→`args:null`，保留合法事件形状），其余仍放不下则本地丢弃该帧，绝不发出 >64 KiB 行、不断连、不影响后续帧。
- 连接后发 `hello`（5s 内；插件连接即发）：
  `{"v":1,"type":"hello","token":"…","sessionId":"…","pid":12345,"cwd":"/abs/cwd","relayVersion":1}`
- hub 成功回：`{"v":1,"type":"ready","sessionId":"…","epoch":1,"maxFrameBytes":65536,"replayWindow":0}`
- 失败 `error{code,message}`，码域：`bad_version | bad_token | unknown_session | relay_busy | frame_too_large`。
- 单连接单会话：已有活跃连接时 hub **拒绝不顶替**（`relay_busy`）；旧连接断开后允许重连，`epoch+1`。
- `relaySeq` 每条连接从 **0** 单调递增；重连新连接重新从 0；hub 以 `(sessionId,epoch,relaySeq)` 去重。
- 心跳：插件周期发 `{"v":1,"type":"ping"}`（默认 15s）；hub 回 `ack{relaySeq}`；60s 无任何帧/ack 客户端主动断连重连。
- 背压/写失败：`socket.write` 返回 false 或抛错 ⇒ 立即断连，不缓存、不重发。
- 失败重连退避：`1s → 2s → 5s` 封顶（`DEFAULT_BACKOFF_MS = [1000,2000,5000]`），异步定时器且 `.unref()`；`ready` 后重置为 1s。

### 事件子集（additive 冻结）

只发这 8 种，**不发** `assistant_message` / `user_message` / 历史 / 其他：

- `assistant_start`: `{type, turnIndex, messageIndex, blockIndex:null}`
- `thinking_delta` / `text_delta`: `{type, index, delta, turnIndex, messageIndex, blockIndex}`
- `thinking_end` / `text_end`: `{type, index, text, turnIndex, messageIndex, blockIndex}`
- `tool_start`: `{type, id, name, args, turnIndex, messageIndex, blockIndex}`
- `tool_end`: `{type, id, name, isError, durationMs?, preview, turnIndex, messageIndex, blockIndex}`（`isError`/`preview` 恒给，`durationMs` 可选）
- `turn_end`: `{type, usage?, durationMs?}`（不带索引）

事件帧外层：`{v:1, type:"event", sessionId, relaySeq, ts, event}`。

### 索引口径（严格同 `pi-hub-server/src/pi-session.mjs#normalizeEvent`）

- 新会话初始 `turnIndex=0, messageIndex=0`，session 内全程持久；resume 老会话在 `session_start` 按历史活动路径条目种入（与 hub `sessions-index.mjs#countersFromMessages`/`advanceCounters` 同口径：只统计 `type:"message"` 的 `role:user` ⇒ `turnIndex+1`、`role:assistant` ⇒ `messageIndex+1`，`toolResult`/非消息条目不计数）。
- user `message_start` ⇒ `turnIndex += 1`（一条 user 一轮；同一条消息对象重复 deliver 只推进一次；不单独发事件）。
- assistant `message_start` ⇒ 先 `messageIndex += 1`，再发 `assistant_start{turnIndex, messageIndex:新值, blockIndex:null}`（messageIndex 不按 turn 重置）。
- `blockIndex = assistantMessageEvent.contentIndex`（0 起）；`index` 与 `blockIndex` 同值；缺省允许 `null`（不编造 0）。
- `tool_start`/`tool_end` 的块位置从 `toolcall_end` 或 assistant `message_end` 的 `toolCall` 块反查（`id -> {turnIndex,messageIndex,blockIndex}`）；查不到时 `blockIndex:null`。
- `turn_end` 不带索引；未知 pi 事件类型/坏字段静默忽略且不抛。

### hub 侧消费要点（本包不实现，仅列联调点）

- 归属：只投给 `session.mode === "attached"` 的会话；hub 自己 spawn 的 live 会话对 relay hello 回 `unknown_session`。
- 仲裁：JSONL tail 是最终权威；relay 只产生成中增量与工具进度；同 `messageIndex` 幂等覆盖，tail `message_end` 覆盖校准并关闭 provisional；断连时丢帧由 tail 补齐。
- 本扩展不启动 hub、不写 listen.json/token；token 首次生成与轮换由 hub 负责。

## 控制平面（attach 回退，additive 0.2.0）

hello/ready 可带 `ops:["rewind"]`（宿主有 `ctx.navigateTree` 才声明；旧 hub/fixture 无 ops 字段仍合法）。

- hub → owner：`{"v":1,"type":"control","requestId":"…","op":"rewind","entryId":"…"}`（requestId 幂等，hub 同会话串行）。
- owner → hub 成功：`{"v":1,"type":"control_result","requestId","ok":true,"op":"rewind","entryId","leafId","text","unchanged","pin"}`；失败：`{…"ok":false,"error":{"code":"busy|not_found|cancelled|no_host_api|bad_request","message"}}`。
- owner → hub 换叶通知：`{"v":1,"type":"leaf_changed","entryId","leafId"}`（head 用 overlay 跟叶，断连/重启回读 `pi-undo-pin` 哨兵）。
- owner 侧处理（`src/rewind.mjs`）：守卫对齐 `pi-undo-stack`（非 idle 先 abort+waitForIdle；队列 pending/非空草稿 ⇒ busy；`navigateTree(entryId,{summarize:false})` 后校验 `leafId === 目标落点`）；成功后写 custom 条目 `pi-undo-pin`：`{v:1,at:<实际 leafId 或 null>}`（不进 LLM 上下文）；换叶后按新活动路径重种 `(turnIndex,messageIndex)` 计数器。
- 失败不谎报：owner 缺 API 回 `no_host_api`（hub 映射 409 attached_read_only 提示升级），换叶未生效回 `busy`，不写哨兵。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PI_HUB_RELAY_SOCKET` | 未设 | 覆盖 relay socket 路径（最高优先级） |
| `PI_HUB_CONFIG_DIR` | `$HOME/.config/pi-hub` | `listen.json` / `relay-token` / `token` 所在目录 |
| `XDG_RUNTIME_DIR` | 未设 ⇒ `/tmp/pi-hub-relay-<uid>/relay.sock` | 默认运行时目录 |
| `PI_HUB` | 未设 | 为 `1` 时视为 hub 代管 live 会话，不启动 relay |

代码内可注入（测试用）：`backoffMs`、`pingIntervalMs`、`readTimeoutMs`、`helloTimeoutMs`、`connect`、`scheduler`、`now`。

## 模块

- `src/protocol.mjs`：协议常量、帧构建、JSONL 编解码、`validateRelayFrame` / `validateRelayEvent` 纯校验（8 事件子集 + 负控）。
- `src/discovery.mjs`：socket/token 优先级、token 重读、目录/socket/token 权限安全检查。
- `src/relay-events.mjs`：pi 事件 → relay 事件子集 + `(turnIndex,messageIndex,blockIndex)` 索引状态机。
- `src/relay-client.mjs`：Unix socket 客户端（握手、ops 协商、control 幂等/上行控制帧、心跳、读超时、退避、背压断连、无本地队列）。
- `src/rewind.mjs`：owner 侧 `rewind` 控制处理（落地规则/守卫/哨兵/错误码，纯宿主交互，可离线单测）。
- `extensions/pi-hub-live-relay.ts`：pi 扩展入口（`session_start`/`session_shutdown` + 事件钩子）。

## 测试与阴性控制

```bash
npm test -w pi-hub-live-relay
npm run validate -w pi-hub-live-relay
```

覆盖（真实 Unix socket fake hub 集成测为主，正控 + 阴控共 42 例；`test/helpers/fake-hub.mjs` 是 HUB-CONTRACT.md §1.2–§1.3 的本地契约副本，跨仓 fixture 对拍另见 contract-check C37：hub 侧 fixture 目录不存在时不注册该条、空夹具诚实 SKIP）：

- 单连接拒绝：第二个 hello 收 `relay_busy` 且首连接仍可发事件；旧连接断开后 epoch+1。
- token 轮换：重写 tokenFile 后重连用新 token 成功；旧 token 被 `bad_token` 拒绝。
- `frame_too_large`：raw >64KiB 行 hub 先回 error 再断连；插件侧发帧前自检丢弃超限帧，不断连、不发超限行、后续流正常。
- 索引计数：多轮 user/assistant/thinking/text/tool/turn 事件序列断言（含阴性控制：每轮重置 messageIndex 或漏 user 推进必红）；resume 按历史 user/assistant 条目种入（活动路径优先、空历史仍 0/0，阴控：把 user 计入 messageIndex 必红）。
- 发送前 64KiB 自检：超大 `tool_start.args` 本地降级（截断字符串/保形状）后写出行 ≤65536、连接保持且后续帧正常；正常 args 不被改坏；超限非 `tool_start` 帧本地丢弃且不消耗 relaySeq、不断连。
- 退避：默认 `[1000,2000,5000]` 常量 + 注入调度器断言实际调度语义（非阻塞、封顶、ready 重置）；背压/写失败直接断连不缓存。
- hello/ready、epoch 递增、relaySeq 从 0 递增/重连重置、未知事件/坏字段、错误码（bad_version/bad_token/unknown_session/relay_busy/frame_too_large）。
- 心跳 ping/ack 保活与读超时重连（缩短注入）；无 listen.json / 无 hub / 无 token 时扩展 fail-open 不影响 TUI；非 TUI / `PI_HUB=1` 不连接。
- control 平面：hello/ready ops 协商；control 请求 requestId 幂等（重复请求不重跑 handler）；`control_result`/`leaf_changed` 上行；超长 `text` 预发送截断 ≤64KiB 不断连；坏 control 帧忽略；owner handler 守卫（草稿/队列/生成中/取消/落点不一致/无宿主 API）正控 + 阴控。

### 跨仓契约 fixture（C37 条件注册对拍）

`pi-hub-protocol/fixtures/attach-relay/` 已由 hub 侧交付（9 文件 / 17 帧，2026-12-24），C37 现为 PASS。本包仍保留 `src/protocol.mjs` 的本地 schema/序列化正控+负控锁住协议面；`test/helpers/fake-hub.mjs` 只是 HUB-CONTRACT.md §1.2–§1.3 的本地契约副本（用于集成测），不代表跨仓 fixture。并入 hub 后两端协议/夹具同仓，跨端 C37 已随迁出插件仓退役。

`tests/contracts/contract-check.mjs` 的 C37 **只在 fixture 目录存在时注册**，三态判别力保持：

- 目录不存在（跨仓检查尚未交付）⇒ 不注册该条、不计 SKIP；
- 目录存在但 0 个 `*.json`（空夹具）⇒ 诚实 SKIP（77），不假绿；
- 目录存在但 fixture 坏（非 JSON / 提取不出帧 / 帧不合本地协议）⇒ FAIL；
- 目录存在且 fixture 好 ⇒ 与本地协议面逐帧对拍 PASS。

hub 侧后续更新 fixture 后无需改插件，直接重跑 `node tests/contracts/contract-check.mjs` 即可对拍。覆盖范围（8 事件 / 5 码 / hello / ready 是否齐全）由 hub 侧 `fixtures.test.mjs` 守；C37 只逐帧校验已存在 fixture 与本地协议面一致。

## 限制与已知风险

- `tool_end.preview` 截取 `result.content` 文本前 2000 字符（与 hub live/SSE 口径同式）；单帧仍受 64 KiB 硬上限约束。
- 不做本地持久化、不做离线补发；断连期间丢帧由 JSONL tail 补齐。
- 经 relay 控制帧的 `rewind` 成功后已按新活动路径重种计数器；桌面本地手动 `/undo`、`/tree` 未订阅 `session_tree`，后续帧索引可能滞后，由 hub JSONL tail 权威覆盖校准（待后续版本或契约对齐）。
