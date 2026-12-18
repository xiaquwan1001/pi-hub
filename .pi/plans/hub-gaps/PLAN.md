# PLAN: pi-hub 服务端缺口补齐（对照 pi 1.8.0 RPC 协议） — 2026-12-04

> **状态：RETIRED 2026-12-18**。本批验收由 `pi-hub-server/scripts/gate.sh --fast` 取代；本目录仅作历史快照。
> `gate.sh` 现只返回诚实 SKIP（exit 77），legacy 判据不再维护（与现状漂移 5 红：依赖白名单/已删 boot 与 desktop-gate 自测/hub-front/internal boot）。

> L0（父会话）唯一产物。契约由 L0 定死，L1 只实现，不改契约。

## 目标与验收

- 目标一句话：把对照 pi RPC 得出的 6 项 P0 缺口补到 `pi-hub` 服务端，保持「零第三方依赖、一个会话一个 `pi --mode rpc` 子进程」不破。
- 基线（L0 实测 2026-12-04 20:50）：`node test/smoke.mjs` → `SMOKE: OK`，12 项 PASS（`git show b5366eb:test/smoke.mjs | grep -c '  check('` = 12）。
- 全局 gate：`.pi/plans/hub-gaps/gate.sh`（0=PASS，1=FAIL，77=SKIP；非 0 一律未验收）
- 不改动声明（本批不碰）：
  - `src/session-lock.mjs`、`src/sessions-index.mjs`、`src/rpc-once.mjs`、`bin/pi-hub.mjs`、`systemd/`
  - `pi-hub-android/**`（客户端后续跟进）
  - 不加任何 npm 依赖（`package.json` 的 `dependencies` 必须保持不存在）
  - 不做：`extension_ui_request` 转发（含 notify/confirm）、`switch_session`、`get_tree`、`bash`、`cycle_*`、TLS —— 记为后续 TODO，不进本批

## 契约（L0 定稿，L1 逐字实现）

### 新路由（server lane）

| 方法 | 路径 | 上游命令 | 响应 |
|---|---|---|---|
| GET | `/v1/sessions/:id/stats` | `get_session_stats` | `{stats:{userMessages,assistantMessages,toolCalls,toolResults,totalMessages,tokens,cost,contextUsage}}` |
| GET | `/v1/commands` | `get_commands` | `{commands:[{name,description,source,sourceInfo}]}`，缓存 5 min |
| GET | `/v1/sessions/:id/entries?since=&limit=` | `get_entries` | `{entries,leafId,nextSince}`；`nextSince = leafId ?? since`；`limit>0` 时取尾部 N 条 |
| POST | `/v1/sessions/:id/queue/clear` | `clear_queue` | `{steering,followUp}` |
| POST | `/v1/sessions/:id/retry/abort` | `abort_retry` | `{ok:true}` |
| POST | `/v1/sessions/:id/export` | `export_html` | `{path,size}`；**忽略客户端给的 outputPath**，一律落 `UPLOAD_DIR/exports/<id>-<ts>.html`（0600），目录 0700 |
| GET | `/v1/sessions?limit=&before=` | — | `limit` 默认 200、上限 1000；`before` 为 `updatedAt` ISO 游标（严格小于） |

- 非 live 会话的 `stats`/`entries` 走现有 `requireLive()`（会 spawn，README 要写明这一点）。
- `get_entries` 的 `since` 不匹配任何 entry id 时 pi 返回 `success:false` → 映射 `409 {error:{code:"stale_cursor"}}`，不得当成 500。

### 新事件（session lane）

| pi 事件 | hub 事件 | 字段 |
|---|---|---|
| `tool_execution_update` | `tool_progress` | `id,name,args,preview`（`partialResult` 文本截断 2000 字符） |
| `entry_appended` | `entry_appended` | `entry`（序列化超 8 KB 时截断为 `{type,id}` + `truncated:true`） |
| `extension_error` | `extension_error` | `extensionPath,event,error` |
| `message_update.usage` | `usage` | `usage`；**节流 ≥500 ms 才发**，`text_end`/`message_end` 时强制发最后一次 |
| `compaction_end` | 扩展现有事件 | 追加 `estimatedTokensAfter, firstKeptEntryId, willRetry, errorMessage` |
| `summarization_retry_scheduled`/`_attempt_start`/`_finished` | `summarization_retry` | `phase:"scheduled"\|"attempt_start"\|"finished", attempt,maxAttempts,delayMs,error,source,reason` |

- `pi-session.mjs` 要把 `#normalize` 的分支抽成 `export function normalizeEvent(ev)`，返回 `{emit, status?, streaming?, compacting?}`，`#route` 只做状态套用；纯函数才可单测。

### registry lane

- `open()` 撞 `MAX_LIVE` 时先 `evictIdle()`：挑 `status==="idle" && !isStreaming && !isCompacting && now-lastActivity >= PI_HUB_EVICT_IDLE_MS(默认 30000)` 中最久空闲的一个，停止后重试一次 open；仍满 → 429，message 带 `evictable` 计数与建议。
- `Registry({log, createSession})` 可注入工厂（默认 `new LiveSession`），测试用 stub。
- `reap()` 复用 `evictIdle(threshold)` 的核心，避免两份阈值逻辑。

## lane 表

| lane | 角色 | 文件边界（越界即退回） | gate 命令 | 依赖 | 资源槽 |
|---|---|---|---|---|---|
| L1-session | worker | `src/pi-session.mjs`、`test/events-passthrough.mjs`(新) | `bash .pi/plans/hub-gaps/gate.sh --lane session` | — | 无（纯单测） |
| L1-registry | worker | `src/registry.mjs`、`src/config.mjs`、`test/registry-evict.mjs`(新) | `bash .pi/plans/hub-gaps/gate.sh --lane registry` | — | 无（纯单测） |
| L1-server | worker | `src/server.mjs`、`README.md`、`test/smoke.mjs`、`package.json` | `bash .pi/plans/hub-gaps/gate.sh --lane server` | — | `mem-slot run pi-hub:smoke --mb 1500 -- node test/smoke.mjs` |
| R-reuse | researcher | `.pi/plans/hub-gaps/REUSE.md`(新) | 交报告即可 | — | 无 |
| R-verify | reviewer | 只读 | `bash .pi/plans/hub-gaps/gate.sh --all` | 上面三条 | 无 |

三 lane 文件互斥，可同批并行；`config.mjs` 归 registry lane，server lane 只许用已 import 的 `UPLOAD_DIR`。

## 复核安排（规则 7）

| 产出 lane | 复核者 | 方式 | 必须回报 |
|---|---|---|---|
| L1-session / L1-registry / L1-server | R-verify（非产出方，新 context） | 独立重跑 `gate.sh --all` + 抽查越界 diff | 退出码、每 lane 日志尾 10 行、`git status --porcelain` 文件清单 |
| R-reuse | L0 自核 | 打开报告中的 3 个链接判活 + 判据是否可验 | 链接可达性、判据是否落到「能否对接 pi RPC」 |

## 契约偏差（L0 裁定，2026-12-04 21:05）

| 项 | 原契约 | 实际 | 裁定 |
|---|---|---|---|
| `summarization_retry_*` 事件名 | `_attempt_start` / `_finished` | pi 真名是 `summarization_retry_attempt_start` / `summarization_retry_finished` | 按 pi 真名实现（契约笔误），已核 `docs/json.md` |
| `export_html` 空会话 | 未定义 | pi 回 `success:false "Nothing to export yet"` | 映射 `409 {code:"nothing_to_export"}`（L0 改，别当 500） |
| `export` 响应 `size` | 契约要求 | pi 只回 `{path}` | 服务端 `statSync` 补 `size`（保留契约） |
| `entries?limit=0` | 默认无上限 | `limit=0` 显式传 → 400 | 保持；`limit` 缺省才是不截断 |
| gate A3 边界判定 | 单 lane 白名单 | 三 lane 并行时工作区必然含别人的合法改动 → 单 lane 比对必假红 | 改为「超出四 lane 白名单并集」判红 + 逐文件打印归属；跨 lane 混改交 reviewer 人工核；selftest 增加对应红测 |

## 本批不做（后续 TODO，勿当成已完成）

`extension_ui_request` 转发（notify/confirm/select，`pi-session.mjs` 现仍一律回 `cancelled`）、`switch_session`、`get_tree`、`bash`/`abort_bash`、`cycle_model`/`cycle_thinking_level`、`set_auto_compaction`/`set_auto_retry`/`set_steering_mode`/`set_follow_up_mode`、`/v1/sessions?cursor=` 不透明游标、SSE 心跳改 data 事件、`connected` 事件回放活跃工具、`POST /v1/sessions/:id/lease`、`sessions-index` 增量 offset 索引（后 5 条来自 `REUSE.md` ⑤）。

## 裁定记录

| 时间 | lane | 决定 | 依据 |
|---|---|---|---|
| 20:52 | L0 | gate 建立并证实会红（selftest 3/3 红） | `gate.sh --selftest` exit 0 + `--lane session` exit 1 |
| 20:59 | L1×3 | 三 lane 全部收下，A3 假红由 L0 修 gate 解决 | `gate.sh --all` exit 0；`sha256` 留档；原 17 个事件名 grep 全在 |
| 21:00 | R-reuse | 采纳「继续自建」结论，借鉴 ⑤ 的 8 条设计进 TODO | 本地锚点实核通过（`internal/workers/manager.go:98 DefaultIdleTTL`、`internal/rpc/stream.go:21`）；5 个仓库 URL 实测 HTTP 200 |
| 21:05 | L0 | 修 `export` 空会话映射 + 重写 A3 为并集判定，`--all` 与 `--selftest` 双绿 | 两条 gate 退出码 0 |
| 21:20 | R-verify | **REJECT**：session ACCEPT；registry 读 `session.status`（真实在 `this.state`）⇒ 生产 evict 恒空操作；smoke stats 断言 `a||b` 空断言；`?before=` 绕过默认 200（实测 1001 行） | 复核者 pull request 级证据：`pi-session.mjs:42` vs `registry.mjs:23`、变异 a 仍绿、实测行数 |
| 21:30 | L0 | 三处全修：`#isEvictableIdle` 走 `state ?? session`；smoke stats 改严格字段断言；`mergedSessions` 一律 `slice(0,cap)`；测试 stub 改嵌套 `state` 形状 + 新增真实 `LiveSession` 回归用例；smoke 增 `before-only capped` 检查 | L0 自跑 3 个变异全红：扁平 status / `contextUsageX` / before 无截断 → exit 1；`gate --all` exit 0（smoke check 数 19→20，全文件 20 项） |

## 复核遗留 P2（不阻塞，已登记未修）

- `test/smoke.mjs` `sessions listed from disk`：仅 `Array.isArray`，返回 0 行也绿。
- `test/smoke.mjs` `queue cleared`：仅校验两个数组存在，未证明「真的清空」（smoke 里没有排队消息可清，证据力上限就在这）。
- `test/smoke.mjs` `before-only capped`：`1..200` 皆过；已把上限钉到 `min(200, 总数)`，但未钉「取的是最前 200 条」。

---

## P1 批次（2026-12-04 21:45 起，L0 自己实现服务端 + 1 个客户端子代理并行）

分工：L0 做服务端（本文件下方 lane P1-server/P1-session 由 L0 兼任），客户端 lane 由 worker 子代理
在 `pi-hub-android` 独立 repo 完成（`7eb3253c`），契约 `CLIENT-CONTRACT.md`，跨 lane 同步走 subagent 消息通道。

| lane | 角色 | 文件边界 | gate | 依赖 |
|---|---|---|---|---|
| P1-session | L0 兼任 | `src/pi-session.mjs`、`test/events-passthrough.mjs` | `gate.sh --lane session` | — |
| P1-server | L0 兼任 | `src/server.mjs`、`README.md`、`test/smoke.mjs` | `gate.sh --lane server` | P1-session 的事件名（先定名后写路由） |
| P1-client | worker 子代理 | `pi-hub-android/**` | `gradle :app:assembleDebug`（build-slot） | CLIENT-CONTRACT |

P1 交付项（服务端）：
1. `GET /v1/files?path=`：限 `UPLOAD_DIR` 子树（realpath 前缀校验），供 export 下载。
2. `POST /v1/sessions/:id/lease`：只 `touch()`，**绝不 spawn**；`{ok,live,status}`。
3. 设置类：`POST /:id/auto-compaction{enabled}`、`/auto-retry{enabled}`、`/steering-mode{mode}`、`/follow-up-mode{mode}`。
4. `extension_ui_request` 转发：`notify`/`setStatus` 等 fire-and-forget → 事件 `ui_notify`；`select|confirm|input|editor` → 事件 `ui_request`（进环形缓冲可回放，pending 表 15 min TTL）+ 回答路由 `POST /v1/sessions/:id/ui/:uiId`（body `{value|confirmed|cancelled}`）。**不再一律回 cancelled**；超时/未知 id 回 409 `unknown_ui_request`。
5. SSE 心跳：保留 `: ping` 注释，另发**无 id** 的 `data:{"type":"heartbeat"}`（不占 seq，不影响 `since` 回放）。
6. 重连补状态：`since>0` 订阅后补发仍在校的工具 `tool_start`/最新 `tool_progress`（带 `replay:true,elapsedMs`，无 `id:` 行，不进环形缓冲）。
7. README + smoke 覆盖；events 单测覆盖 ui_request 转发与 pending 过期。

### P1 实测结论（2026-12-04 21:30）

- **`session_start` 里 await 对话框会让 pi 直接退出（exit 0）**，`get_state` 拿不到响应 → `POST /sessions` 400。
  我一度为此把 readiness 改成非阻塞（`open()` 先回 `starting`），但根因在 pi 侧、非阻塞也救不了该场景，
  且会改变 `POST /sessions` 语义 ⇒ **已回滚**，只保留「续会话时先按已知路径抢锁」+ 快照加 `ready` 字段。
- 命令 / 工具钩子里的对话框正常：pi 会**卡住后续命令响应**直到回答 ⇒ `POST /prompt` 响应超时从 30 s 提到 5 min，
  否则客户端还没看到 `ui_request` 就收到 `409 prompt_rejected`。
- `notify` 的真实字段是 `notifyType`，`setStatus` 是 `statusKey/statusText`，`setWidget` 是 `widgetKey/widgetLines`
  ⇒ `ui_notify` 按真名透传（`level` 作为 `notifyType` 的别名同时给出）。
- 端到端夹具 `test/fixtures/ui-probe.ts` + `test/ui-bridge.mjs`（12 项断言）证明 pi 侧真的收到 `confirmed:true`。

### P1 门禁与变异（2026-12-04 21:40）

- `test/ui-bridge.mjs` 扩到 **16 项断言**：ui_request 字段/回答/pi 侧 confirmed=true/notify/setStatus/409 过期/环形回放、**heartbeat data 帧**、**重连补 tool_start+tool_progress（replay:true,elapsedMs）**、**非 live 会话 lease 不 spawn**。
- 为了让心跳可测，新增 `PI_HUB_HEARTBEAT_MS`（默认 15000）。
- 5 个变异全部红（改坏实现看门禁是否真会报）：
  `ui` 分支改回一律 cancelled、删 `activeToolEvents` 补状态、删 data 心跳帧、`lease` 改成 `requireLive`、`/v1/files` 去掉路径前缀校验。
- `test/lock-and-resume.mjs` 与 `test/interop-desktop-lock.mjs` 仍 OK（先前一次失败的根因是它们按 `cwd.includes("pi-hub-")` 挑目标，误命中本机正在跑的桌面会话 `pi-hub-suite`，被 409 挡住 —— 环境问题，非回归）。

### P1 复核（R-verify，ACCEPT with notes）与 P2 修复

- 复核独立重跑 `gate --all` / `--selftest` 均绿，4/4 变异红（含符号链接越界实测 403、TTL 手工实测生效）。
- P2-1 已修：`ui_request` 漏转发 editor 的 `prefill`（会让手机端覆盖用户原文）→ 事件加 `prefill`，单测 + ui-bridge 端到端各一条。
- P2-2 已修：原先「409 过期」只是替代断言（已回答再答），**真定时器过期无自动化覆盖** → 夹具加 `/probe-timeout`（timeout 1000ms），ui-bridge 实测「等 6.8 s 后回答 → 409」且 `pi 侧拿到 false 不挂住`。
- 顺手加 `/probe-editor`：验证 `prefill` 透传 + `value` 回传（`editor` 回答路径此前未测）。
- ui-bridge 现 **20 项断言**（含 6.8 s TTL 等待，gate 总时长 +7 s）。
