# pi-hub

[![CI](https://github.com/xiaquwan1001/pi-hub/actions/workflows/ci.yml/badge.svg)](https://github.com/xiaquwan1001/pi-hub/actions/workflows/ci.yml)

pi 会话的最小自托管后端：**HTTP + SSE**，零第三方依赖（只用 Node 内置模块），一个会话一个 `pi --mode rpc` 子进程。

用途：给手机客户端（Kotlin/Compose）当后端，替代 paseo daemon。手机与桌面 TUI **共用同一批会话文件**（`~/.pi/agent/sessions`），手机上聊的会话在桌面 `pi --resume` 里能看到，反之亦然。

## 快速开始

```bash
cd ~/pi-hub-suite/pi-hub
node bin/pi-hub.mjs doctor          # 自检：pi 二进制 / 会话目录 / token / 可见会话数
node bin/pi-hub.mjs serve           # 默认 127.0.0.1:6768（token 不落日志，用 pi-hub token 查看）
node test/smoke.mjs                 # 端到端冒烟：建会话→SSE→prompt→收到增量→settled
node test/lock-and-resume.mjs       # 会话复用 + 跨进程锁冲突
```

首次启动会生成 `~/.config/pi-hub/token`（0600）。所有请求带 `authorization: Bearer <token>`。

```bash
TOKEN=$(node bin/pi-hub.mjs token)
curl -s -H "authorization: Bearer $TOKEN" http://127.0.0.1:6768/v1/sessions | head -c 400
```

## 安装 / 从源码构建

需要 Node ≥ 22.19，零第三方依赖（不 `npm install` 也能跑）：

```bash
git clone git@github.com:xiaquwan1001/pi-hub.git && cd pi-hub
node bin/pi-hub.mjs doctor
node bin/pi-hub.mjs serve
```

推 `v*` tag 时 CI 用 `npm pack` 打 tarball 并挂到 Release：

```bash
npm pack                                                    # 本地打同样一个包
gh release download <tag> -R xiaquwan1001/pi-hub           # 或从 Release 下载
```

## CI

`.github/workflows/ci.yml` 只跑 GitHub 云 runner（`ubuntu-latest`）：Node 22 / 24 矩阵 →
`node --check` 全量（`src/`、`test/`、`bin/`）→ `node test/events-passthrough.mjs` +
`node test/registry-evict.mjs`（纯函数单测，不需要 `pi` 二进制）。

**不跑** `test/smoke.mjs` / `test/lock-and-resume.mjs`：它们要真 `pi` 可执行文件与会话目录，
云 runner 上没有，跑了只会假红。`concurrency` 同 ref 去重、`timeout-minutes: 15`。

## systemd 用户服务

```bash
install -m 644 systemd/pi-hub.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now pi-hub
```

unit 里必须显式给 `PATH`（`%h/.pi/agent/bin` 打头）：`spawn pi` 用的是 PATH 查找，
systemd 开机时的默认 PATH 不含 pi 的安装目录，缺了会在重启后报 `spawn pi ENOENT`（建会话/模型列表全挂），
而手工 `systemctl restart` 往往继承登录 shell 的 PATH，症状看不出来。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PI_HUB_PORT` / `--port` | `6768` | 监听端口 |
| `PI_HUB_HOST` / `--host` | `127.0.0.1` | 监听地址（对外必须走 Tailscale/WireGuard，见「限制」） |
| `PI_HUB_NO_AUTH=1` / `--no-auth` | off | 关认证（只用于本机调试） |
| `PI_HUB_UPLOAD_DIR` | `~/.cache/pi-hub/uploads` | 文档附件落盘目录 |
| `PI_HUB_IDLE_MS` | `600000` | 空闲多久杀掉子进程（会话文件保留，随时可续） |
| `PI_HUB_MAX_LIVE` | `3` | 同时存活会话数上限（每个 pi 子进程 RSS ~200–300 MB） |
| `PI_HUB_PI_BIN` | `pi` | pi 可执行文件 |
| `PI_HUB_EXTENSIONS` | 自动探测 `better-custom-provider` | 冒号分隔的 `-e` 路径列表，见下 |
| `PI_HUB_AGENT_DIR` | `~/.pi/agent` | `/v1/plugins` 扫描的主机 pi 资源根（只读） |
| `PI_HUB_NO_SESSION_LOCK=1` | off | 关掉跨进程会话锁（不建议） |

## 为什么必须显式加载一个扩展

hub 用 `--no-extensions` 启动 pi，避免把桌面那套扩展（loop / wechat / context-meter / nightly）带进手机会话。但本机的自定义 provider（`custom.ustc-pool`、`custom.nexavlinks-com`）是由扩展 **`better-custom-provider`** 注册的 —— 不加载它，`--model custom.ustc-pool/ustc-dsf` 会直接报 `Model not found`（实测）。

默认自动加载 `~/.pi/agent/npm/node_modules/better-custom-provider/index.ts`；要换用别的，设 `PI_HUB_EXTENSIONS=/path/a.ts:/path/b.ts`（空串 = 不加载任何扩展）。

## API

所有错误：`{"error":{"message":"...","code":"..."}}`，状态码语义化。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/v1/health` | `{ok, version, liveSessions, idleMs}` |
| GET | `/v1/models` | `{models:[{provider,id,name,contextWindow,reasoning,input,cost,maxTokens}]}`（缓存 5 min） |
| GET | `/v1/sessions?limit=N&before=ISO` | 会话库 + 存活状态合并：`{sessions:[{id,name,preview,cwd,model,updatedAt,createdAt,live,status}]}`；`limit` 默认 200、上限 1000，`before` 为 `updatedAt` 游标（严格小于） |
| POST | `/v1/sessions` | 建/续会话 `{cwd, id?, name?, model?}` → `201 {session}`；续会话时 `id` 必填 |
| GET | `/v1/sessions/:id` | `{session, index, live}` |
| GET | `/v1/sessions/:id/history?limit=N` | live → 走 `get_messages`；否则读会话文件（只吃完整行）→ `{source, messages}` |
| GET | `/v1/sessions/:id/events?since=SEQ` | **SSE**，见下表；也接受 `last-event-id` 头；回放结束后写 `: live` 注释行作为新旧事件边界 |
| POST | `/v1/sessions/:id/prompt` | `{text, images?, streamingBehavior?}` → `{disposition:"started"\|"queued"\|"handled"}`；`images` 为 `[{type:"image",data:base64,mimeType}]`，最多 4 张，纯图片消息可省略 text；`streamingBehavior` 只接受 `steer`/`followUp`，其它值 → `400 invalid_streaming_behavior` |
| POST | `/v1/sessions/:id/follow-up` | `{text, images?}` → 转发 pi `follow_up`（等 agent 说完再处理）→ `{disposition:"queued"\|"handled"}`；非法 `streamingBehavior` → 400 |
| POST | `/v1/upload?name=foo.pdf` | 原始二进制上传（≤32 MB），落盘到 `PI_HUB_UPLOAD_DIR`（默认 `~/.cache/pi-hub/uploads`），返回 `{path,name,size}`；把 path 写进 prompt 让 agent 用 `read` 工具读 |
| POST | `/v1/sessions/:id/steer` | `{text}` 流中插话 |
| POST | `/v1/sessions/:id/abort` | 停止当前 run |
| POST | `/v1/sessions/:id/model` | `{provider, modelId}` |
| POST | `/v1/sessions/:id/thinking` | `{level}` |
| POST | `/v1/sessions/:id/name` | `{name}` |
| POST | `/v1/sessions/:id/compact` | 触发压缩 |
| POST | `/v1/sessions/:id/lease` | 只续活动时间（重置空闲回收），**绝不 spawn**；回 `{ok,live,status}` |
| POST | `/v1/sessions/:id/auto-compaction` | `{enabled:boolean}` 开关自动压缩 |
| POST | `/v1/sessions/:id/auto-retry` | `{enabled:boolean}` 开关自动重试 |
| POST | `/v1/sessions/:id/steering-mode` | `{mode:"all"\|"one-at-a-time"}` |
| POST | `/v1/sessions/:id/follow-up-mode` | `{mode:"all"\|"one-at-a-time"}` |
| POST | `/v1/sessions/:id/ui/:uiId` | 回答扩展 UI 对话框：`{value}` / `{confirmed}` / `{cancelled:true}`；未知或过期 id 回 `409 unknown_ui_request` |
| GET | `/v1/files?path=/abs/file` | 下载 `PI_HUB_UPLOAD_DIR` 子树内的文件（export 分享用）；子目录外回 `403 path_not_allowed`，不存在回 `404 file_not_found` |
| GET | `/v1/sessions/:id/state` | `{state, live}`：live 时是子进程快照；**非 live 读会话文件/索引（不 spawn）**，`live:false`，`status:"idle"`、`pid:null` |
| GET | `/v1/sessions/:id/stats` | `{stats:{userMessages,assistantMessages,toolCalls,toolResults,totalMessages,tokens,cost,contextUsage}}`：live → `get_session_stats`；**非 live 由会话文件消息聚合，`contextUsage:null`（不 spawn）** |
| GET | `/v1/sessions/:id/entries?since=&limit=N` | live → 追加顺序的原始条目（含压缩前历史与被放弃分支）→ `{entries,leafId,nextSince}`，`since` 传上次的 `nextSince`，游标失效 → `409 {code:"stale_cursor"}`；**非 live → `{entries:[],leafId:null,nextSince:since}`（不 spawn、不 500）** |
| GET | `/v1/commands` | `{commands:[{name,description,source,sourceInfo}]}`：扩展命令 / prompt 模板 / skill（缓存 5 min） |
| GET | `/v1/extensions` | `{extensions:[{path,ok,error?}],extras:[...],source}`：本实例真正加载的扩展（`--no-extensions -e <path>`，真源 `pi-args.extensionPaths()`；`ok` = 路径存在）+ 除扩展外的启动参数 |
| GET | `/v1/plugins` | **主机插件只读清单**：`{host:{agentDir,settingsPackages,extensions,npmPackages,localPackages,counts:{skills,prompts,themes,mcpServers},errors,truncated?},hub:{loaded,extras,source},clientIntegrationPoints}`；每段 ≤200 条；`hub.loaded` ≡ `/v1/extensions.extensions`；不写任何主机配置、不安装/卸载、不 spawn |
| POST | `/v1/sessions/:id/queue/clear` | 清空排队消息 → `{steering,followUp}`（返回被移除的文本） |
| POST | `/v1/sessions/:id/retry/abort` | 中止正在等待的自动重试 → `{ok:true}` |
| POST | `/v1/sessions/:id/export` | 导出 HTML → `{path,size}`；落 `PI_HUB_UPLOAD_DIR/exports/`，忽略客户端给的 `outputPath` |
| GET | `/v1/sessions/:id/thinking` | `{level, levels, model}`（`get_state` + `get_available_thinking_levels`） |
| GET | `/v1/thinking` | 默认档位/可选档位（未开会话时；缓存 5 min） |
| POST | `/v1/sessions/:id/fork` | `{userIndex?\|entryId?}` 分叉或 `{clone:true}` 复制分支；返回新 `session`，同一子进程改挂新 id |
| GET | `/v1/workspace?path=/abs/dir` | `{path, exists, isDir}` |
| DELETE | `/v1/sessions/:id[?delete=1]` | 停进程；`delete=1` 连会话文件一起删。删除前 `peek()` 会话锁：被其它活进程持有 → `409 session_locked` 且文件保留 |
| POST | `/v1/doctor` | 诊断：能否起 pi、模型表能否读到 |

### `/v1/plugins` 的边界（只读，不安装）

`host.extensions` 描述的是**用户在 `~/.pi/agent/extensions/` 显式声明的条目**，不是「已证明位于 agentDir 内」：
用户把扩展目录做成指向仓库的 symlink 是 pi 的正常用法，所以这类条目允许 realpath 出界，但会带
`realPath` 与 `outsideAgentDir:true`；只解析一跳、不递归、不跟随链中链，`exists:false` 的条目保留并 `ok:false`。
`settingsPackages` / `npmPackages` / `localPackages` 则**严格**限定 realpath 落在 `agentDir` 子树内，出界一律剔除。
所有段只 `stat`/读 `package.json` 元数据，不读扩展/技能文件内容，也不写任何主机配置。

### 只读 GET 不会拉起会话

`GET /v1/sessions/:id/state`、`/stats`、`/entries` 对**非 live** 会话只读会话文件/索引：`/state` 返回
`{state:{...},live:false}`（`pid:null`、`status:"idle"`），`/stats` 由消息里的 `usage` 聚合
（`contextUsage:null`），`/entries` 诚实返回空集 `{entries:[],leafId:null,nextSince:since}`。
这些请求**不会 spawn `pi --mode rpc`、不会抢会话锁、不会占用 `MAX_LIVE` 槽位**。
写接口与 `/events`、`/export`、`/fork` 仍需 live：会话不在内存时会拉起子进程（用完按 `PI_HUB_IDLE_MS` 回收）。
仍在写会话文件的桌面客户端会触发 `409 session_locked`。

### 历史里的用量

`/history` 的每条 assistant 消息带 `usage`（input/output/cacheRead/cacheWrite/totalTokens/cost）、
`model`、`provider`、`durationMs`、`entryId`；live 会话的 `assistant_message` 事件同样带这些字段，
客户端可直接算缓存命中率与平均生成速率。`entryId` 在 live 的 `get_messages` 里可能为 null，
分叉请用 `userIndex`（服务端经 `get_fork_messages` 解析）。

### 历史来源两种形状

`GET /v1/sessions/:id/history`：会话不在内存时读会话文件、在内存时走 RPC `get_messages`，
两种来源都规整成同一形状 `{entryId, role, text, toolCalls:[{id,name,args}], ts}`，
客户端不需要区分 `source`。

### SSE 事件

每帧 `id: <seq>` + `data: <json>`（`seq` 每会话单调递增，环形缓冲 2000 条，重连用 `since` 回放）；每 15 s 一个 `: ping` 注释帧。
连接建立后、回放完缓冲时写一行 `: live`：客户端首次订阅（`since=0`）可据此丢弃历史回放，只应用边界之后的新事件。

| `type` | 关键字段 | 说明 |
|---|---|---|
| `ready` | `session` | 子进程就绪（`get_state` 已返回） |
| `user_message` | `text, ts` | 用户输入回显 |
| `assistant_start` | `ts` | 助手消息开始 |
| `text_delta` | `index, delta` | **流式正文增量**（追加） |
| `thinking_delta` | `index, delta` | 思考增量 |
| `text_end` / `thinking_end` | `index, text` | 该块权威文本（用它替换累计值） |
| `tool_call` | `id, name, args` | 模型发起工具调用 |
| `tool_start` / `tool_end` | `id, name, args/isError, durationMs, preview` | 工具执行生命周期 |
| `assistant_message` | `text, thinking, ts, stopReason` | 一条助手消息的权威全文（覆盖增量） |
| `turn_end` | `usage` | 一个 assistant turn 结束 |
| `agent_end` | `willRetry` | 一次底层 run 结束（可能还有重试/压缩） |
| `settled` | `aborted, status` | **本轮真的结束了**（客户端以此解除"生成中"） |
| `status` | `status: running\|thinking\|idle\|compacting` | 状态机 |
| `retry` / `retry_end` | `attempt…` / `success,error` | 自动重试 |
| `compaction_end` | `aborted, tokensBefore` | 压缩结束 |
| `session_renamed` | `name` | 重命名 |
| `queue` | `steering, followUp` | 排队消息 |
| `tool_progress` | `id,name,args,preview` | 工具执行中的部分输出（`preview` 截断 2000 字符）；按 `id` 用新值**替换**卡片内容 |
| `usage` | `usage` | 流式期间累计用量，**500 ms 节流**；`text_end`/`assistant_message` 时强制补发最后一次 |
| `summarization_retry` | `phase:"scheduled"\|"attempt_start"\|"finished",attempt,maxAttempts,delayMs,error,source,reason` | 压缩/分支摘要重试 |
| `entry_appended` | `entry` | 扩展追加的自定义条目；序列化超 8 KB 时降级 `{type,id,truncated:true}` |
| `extension_error` | `extensionPath,event,error` | 扩展抛错（不阻断对话） |
| `ui_request` | `uiId,method,title,message?,options?,placeholder?,prefill?,timeout?` | 扩展要用户回答（`select`/`confirm`/`input`/`editor`）；用 `POST /v1/sessions/:id/ui/:uiId` 回答。进环形缓冲可回放 |
| `ui_notify` | `uiId,method,title?,message?,level?,notifyType?,statusKey?,statusText?,widgetKey?,widgetLines?,text?` | 扩展的 fire-and-forget 通知（`notify`/`setStatus`/`setWidget`/`setTitle`/`set_editor_text`），无需回答 |
| `heartbeat` | `ts` | **无 `id:` 行**的 data 心跳（每 15 s，与 `: ping` 注释帧并存）；不占 `seq`，可据此做静默判死 |
| `error` | `message` | 会话级错误 |
| `closed` | `reason` | 子进程退出（客户端应重连/重建） |

`tool_start`/`tool_progress` 还会以**补状态帧**形式发送：客户端 `since>0` 重连时，仍在跑的工具会先收到带 `replay:true,elapsedMs` 的同名事件（同样无 `id:` 行、不进环形缓冲），避免重连后工具卡片消失。

客户端渲染建议：`text_delta` 追加即可；收到 `text_end`/`assistant_message` 时用权威文本替换累计值；`settled` 才把气泡从"生成中"切到完成（`agent_end` 之后还可能有重试）。

## 单写者语义（与桌面扩展共用一份实现）

pi 的 SessionManager 没有并发保护（两个进程共写一个会话文件会长出两棵叉树；compaction 的整文件重写会抹掉对方条目）。hub 因此做两件事：

1. **hub 内**：同一 `sessionId` 只允许一个 `LiveSession`；`PI_HUB_MAX_LIVE` 限制总量；空闲回收。
2. **跨进程**：锁实现**不是 hub 自己的副本**，而是 import 插件 `~/pi-plugins/pi-session-lock/core.mjs`（与桌面扩展 `~/.pi/agent/extensions/session-lock.ts` 同一个 core），命名空间 `<agentDir>/session-locks/<sha256(realpath(session))>.lock/owner.json`：
   - 续会话前 `peek()`：若被另一个活进程持有 → `409 session_locked`（附 pid 与建议），**不 spawn**；
   - `get_state` 拿到文件路径后 `claim()`（mkdir 原子抢占），hub 在写 `owner.json` 时带 `source:"pi-hub"`；
   - 子进程退出/删除/空闲回收时 `release()`。
   - `owner.pid` 记的是 **pi 子进程**（真正写盘的那个），`ownerPid` 记 hub 自己 —— 这样 hub 被 SIGKILL 后锁会随写者一起判死，不会留下「锁死了但孤儿还在写」的洞。
   - 判定沿用扩展的口径：只有能证明「另一个活进程」时才判冲突，跨主机 / owner.json 残缺 / boot_id 不符一律 fail-open。

已知边界：spawn 到 `get_state` 之间（几百毫秒）pi 会先写 `model_change`/`thinking_level_change` 元数据，这段窗口内锁尚未落地（续会话时先按已知文件路径抢锁，新会话只能等 `get_state`）。

### 扩展 UI 桥的实测边界

- pi 的对话框是**阻塞**的：扩展 `await ctx.ui.confirm(...)` 期间，pi 不处理后续命令的响应。所以 `POST /prompt` 的命令响应最长等 **5 分钟**（不是默认 30 s），否则客户端还没看到 `ui_request` 就收到 `409 prompt_rejected`。
- **不要在 `session_start` 里 await 对话框**：实测 pi 1.8.0 会直接退出（exit 0），`get_state` 拿不到响应。命令/工具钩子里的对话框正常。
- 超过 `timeout`（或默认 15 min）未回答的 `ui_request` 会从 pending 表移除，之后回答回 `409 unknown_ui_request`；pi 侧按自己的 `timeout` 自行兜底。

### 依赖

`src/session-lock.mjs` 是转发层，按以下顺序找 core：
`PI_HUB_SESSION_LOCK_CORE` → `~/pi-plugins/pi-session-lock/core.mjs` → `~/.pi/agent/npm/node_modules/pi-session-lock/core.mjs`。
找不到就直接抛错（宁可起不来，也不要无锁写会话文件）。

## 限制

- **无 TLS：明文 HTTP = 同网段 RCE**。pi 以当前用户全权限执行模型生成的命令，抓到一次 `Authorization` 头就等于拿到你的 shell；
  默认只监听 `127.0.0.1`（`PI_HUB_HOST` 未设时），**出门必须走 Tailscale / WireGuard**，别在共享网络（宿舍网/校园网/咖啡厅）里
  用 `PI_HUB_HOST=0.0.0.0` 裸跑（systemd unit 显式设了 `0.0.0.0`，那是给已配好的 Tailscale 机器用的）。
- 无推送：手机端要么前台服务保 SSE/轮询，要么另接 ntfy / UnifiedPush。
- 只驱动 pi：没有多 provider adapter；要 claude-code / codex 就在 pi 里配，或换别的后端。
- 图片走 `prompt.images` base64（客户端压到长边 1568px / JPEG 82）；文档走 `/v1/upload` 落盘后在 prompt 里给绝对路径。
- `/v1/sessions/:id/export` 只写 `PI_HUB_UPLOAD_DIR/exports`（目录 0700、文件 0600），不接受客户端给的路径，避免越权写盘。
- `GET /v1/sessions` 的 live 会话若还没写进会话文件，不能再调 `snapshot()`（registry.list 返回的已是快照）—— 2026-12-05 修。
