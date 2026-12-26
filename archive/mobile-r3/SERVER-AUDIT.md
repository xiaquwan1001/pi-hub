# pi-hub 服务端只读审计（RPC 能力矩阵 / 性能资源 / 安全）

审计对象：`src/server.mjs`(786 行)、`src/pi-session.mjs`(634 行)、`src/registry.mjs`、`src/sessions-index.mjs`、`src/config.mjs`、`src/pi-args.mjs`、`bin/pi-hub.mjs`，对照 pi 1.8.0 文档 `docs/rpc-commands.md`、`docs/json.md`、`docs/rpc-extension-ui.md`、`docs/security.md`。

审计方式：只读代码 + 线上实例（systemd user `pi-hub`，pid 1607941，`127.0.0.1:6768`）的只读/可回收调用。**未改仓库任何文件，未跑 `test/smoke.mjs`**。为测 RSS，用 `POST /v1/sessions` 在 `/tmp/audit-hub-*` 新建了 8 个空会话、`DELETE ?delete=1` 全部删除（pi 未落盘会话文件，返回 `file:false`），审计结束后 `liveSessions=0`、hub fd 从 52 回到 26，`~/.pi/agent/sessions/--tmp-audit-hub*--` 与 `/tmp/audit-hub-*` 已清理。

> 重要口径修正：任务书说 `/v1/sessions/:id/state` 是「不 spawn 的」，**实测相反**——它是 `requireLive` 路由，会给非 live 会话起 `pi --mode rpc` 子进程（见 P0-1）。

---

## 1 矩阵

### 1.1 RPC 命令（33 条，逐个锚点核实）

| # | RPC 命令 | 状态 | hub 路由 / 锚点 | 备注 |
|---|---|---|---|---|
| 1 | prompt | 已暴露 | `src/server.mjs:459-470` | `streamingBehavior` 原样透传（含非法值），超时 5min |
| 2 | steer | 已暴露 | `src/server.mjs:473-479` | 不支持 `images`（pi 支持） |
| 3 | follow_up | **缺**（仅间接） | 无路由；`src/server.mjs:464` 只能 `prompt`+`streamingBehavior:"followUp"` | 无 `disposition` 回传校验、无独立语义 |
| 4 | abort | 已暴露 | `src/server.mjs:482-486` | |
| 5 | clear_queue | 已暴露 | `src/server.mjs:399-404` | 返回 steering/followUp 文本 |
| 6 | new_session | **缺**（可绕过） | 无路由 | 可用 `POST /v1/sessions`（新随机 id）等价替代，`src/server.mjs:326-345` |
| 7 | get_state | 已暴露（有副作用） | `src/server.mjs:517-520` | GET 会 spawn，见 P0-1 |
| 8 | get_messages | 部分 | `src/server.mjs:357-367` + `:68-105` | 归一化丢 thinking 块与真实 `entryId`（只留 `m.id`） |
| 9 | set_model | 已暴露 | `src/server.mjs:489-497` | 只回 id 字符串，不回完整 model |
| 10 | cycle_model | **缺**（不值得） | 无路由 | 客户端可用 `/v1/models`+`/model` 自行算环 |
| 11 | get_available_models | 已暴露 | `src/server.mjs:305-311`（`rpc-once.mjs:443`） | 走 `--no-session` 的一次性 rpcOnce，缓存 5min |
| 12 | set_thinking_level | 已暴露 | `src/server.mjs:500-506` | 不校验 level 取值 |
| 13 | cycle_thinking_level | **缺**（不值得） | 无路由 | 同上，客户端可算 |
| 14 | get_available_thinking_levels | 已暴露 | `src/server.mjs:522-535`、`:129-144` | |
| 15 | set_steering_mode | 已暴露 | `src/server.mjs:628-637` | 校验 all / one-at-a-time |
| 16 | set_follow_up_mode | 已暴露（空转） | `src/server.mjs:628-637` | 但 `follow_up` 本身缺，开关作用面受限 |
| 17 | compact | 部分 | `src/server.mjs:607-611` | 不透传 `customInstructions`，不回收 compaction 结果 |
| 18 | set_auto_compaction | 已暴露 | `src/server.mjs:618-626` | |
| 19 | set_auto_retry | 已暴露 | `src/server.mjs:618-626` | |
| 20 | abort_retry | 已暴露 | `src/server.mjs:406-410` | |
| 21 | bash | **缺** | 无路由 | 也没有 `bash_execution_update` 事件落地 |
| 22 | abort_bash | **缺** | 无路由 | 与 21 同源 |
| 23 | get_session_stats | 部分 | `src/server.mjs:370-390` | 只挑 8 个字段，丢 `sessionFile/sessionId` |
| 24 | export_html | 部分 | `src/server.mjs:420-444` | 忽略客户端 `outputPath`，固定写 `UPLOAD_DIR/exports`；无对外的 HTML 分发路由（仅 `/v1/files` 可拼） |
| 25 | switch_session | **缺** | 无路由 | 无替代（fork 是新会话，不是加载旧文件） |
| 26 | fork | 已暴露 | `src/server.mjs:537-588` | 含 userIndex→get_fork_messages 解析 |
| 27 | clone | 已暴露（合并到 fork） | `src/server.mjs:544-552`（`body.clone===true`） | 无独立 `/clone` 端点 |
| 28 | get_fork_messages | 部分 | `src/server.mjs:553-557` 内部使用 | 无只读端点，客户端无法先渲染「可 fork 的消息列表」 |
| 29 | get_entries | 已暴露 | `src/server.mjs:392-418` | `since` 失效映射 409 `stale_cursor`，设计正确 |
| 30 | get_tree | **缺** | 无路由 | 分支树无任何 API，fork 后手机端只能靠 id 猜 |
| 31 | get_last_assistant_text | **缺**（不值得） | 无路由 | 可由 `/history` 尾条或 SSE `assistant_message` 得到 |
| 32 | set_session_name | 已暴露 | `src/server.mjs:509-514` | |
| 33 | get_commands | 已暴露 | `src/server.mjs:651-656`、`:95-108` | 缓存 5min，但缓存的是全局（不分 cwd/会话） |

**统计（33 条）**：已暴露 18、部分 6、缺 9。

- 缺 9 条：`follow_up`(P1-1)、`new_session`(P1-2，可用 `POST /v1/sessions` 新 id 绕过)、`cycle_model`(不值得)、`cycle_thinking_level`(不值得)、`bash`(P1-4)、`abort_bash`(P1-4)、`switch_session`(P1-2，无替代)、`get_tree`(P1-3)、`get_last_assistant_text`(不值得)。
- 部分 6 条：`get_messages`（丢 thinking / 真实 entryId）、`compact`（不透传 customInstructions）、`get_session_stats`（只挑 8 字段）、`export_html`（忽略 outputPath、无分发路由）、`get_fork_messages`（仅 fork 内部用）、`clone`（合并进 `/fork {clone:true}`，无独立端点）。
- 需补 6 条：follow_up、bash、abort_bash、switch_session、get_tree、new_session；另 3 条缺口判定「不值得」（第 4 节）。

### 1.2 json.md 事件（22 类）

`normalizeEvent`（`src/pi-session.mjs:407-505`）覆盖：`agent_start`、`agent_end`、`agent_settled`、`turn_start`、`turn_end`、`message_start`、`message_update`(text/thinking/toolcall 全 6 种 delta)、`message_end`、`tool_execution_start/update/end`、`queue_update`、`entry_appended`、`session_info_changed`、`thinking_level_changed`、`compaction_start/end`、`auto_retry_start/end`、`summarization_retry_*`（3 种）、`extension_error`，另有 `extension_ui_request` 子协议（`pi-session.mjs:512-554`）与 hub 自造事件（`ready`、`heartbeat`、`forked`、`closed`、`usage`）。

**唯一缺：`bash_execution_update`**（`docs/json.md` RPC-only 事件），原因是没有 `bash` 命令路由（矩阵 #21），属同一条缺口。

---

## 2 P0

### P0-1 只读 GET 会 spawn 一个 100MB+ 的 pi 子进程并抢会话锁

- **现象**：对**非 live** 会话调 `GET /v1/sessions/:id/state`，服务端起 `pi --mode rpc`：`liveSessions` 4→5，新增子进程 RSS 121 564 kB，响应 223 ms（第二次 0.43 ms）；journal 同一毫秒出现 `spawn pi --mode rpc ...`。同一 `requireLive` 还覆盖 `/stats`、`/entries`、`/thinking`、`/events`、`/export`、`/fork`、`/compact` 以及全部写接口。实测对 cwd 已删的会话直接 400 `pi failed to start: session closed: spawn_error`。
- **锚点**：`src/server.mjs:253-258`（requireLive 里 `registry.open(...)`）、`src/server.mjs:517-519`（GET state）、`src/server.mjs:446-449`（GET events）、`src/pi-session.mjs:86-148`（start→spawn）、命令：`journalctl --user -u pi-hub --since "-40 s" | grep spawn`。
- **影响**：手机端列表/详情页任何一次「拿状态」都会拉起完整 agent 进程：内存瞬间 +100~120MB、抢占 `pi-session-lock`（导致桌面 TUI 打不开该会话）、把 5 个 MAX_LIVE 槽位吃掉后让别的会话拿 429；只读语义被破坏，还会因为 `--session-id` 而真的落盘/改会话文件。
- **建议**：拆出 `requireLiveRead()`：`/state`、`/stats`、`/entries`、`/thinking` 优先读会话文件 + 缓存元数据；仅当 `live` 存在时转发 RPC。确需起进程的读接口改成显式 `POST /v1/sessions/:id/wake`（客户端自愿付费），并对「唤醒」加去重（同 id 并发合并成一个 promise）。
- **验收**：`liveSessions=0` 时连续 `curl GET /v1/sessions/<old-id>/state` 与 `/entries` 各 5 次，`curl /v1/health` 仍为 0，journal 无新增 `spawn`；`ps --ppid <hub>` 无子进程。

### P0-2 明文 HTTP + `0.0.0.0` + token 等价「本用户完整 shell」

- **现象**：`ss -ltn` 显示 `0.0.0.0:6768`；`src/config.mjs:16` 默认 `0.0.0.0`；无 TLS、无 IP 白名单、无速率限制；pi 以当前用户全权限运行、无沙箱（`docs/security.md:3`：模型生成的命令以启动账号权限执行、不逐条确认）。同时 `POST /v1/sessions` 接受任意已存在 `cwd`（`src/server.mjs:328-333`）。
- **锚点**：`src/config.mjs:16`；`src/server.mjs:328-333`（任意 cwd）；`src/server.mjs:28-37`（唯一鉴权=Bearer）；`docs/security.md:3,15`。
- **影响**：同一 LAN（校园网/宿舍网）内任何人抓到一次请求头或 token 就能：新建会话→prompt→让 agent 执行任意命令 = 以你的身份 RCE；也能读你所有会话历史与上传文件。token 24 字节随机本身够强，但**传输面是明文**，等于把 root-ish 凭据贴在共享介质上。
- **建议**：默认 `127.0.0.1`；对外一律要求 HTTPS（Caddy/nginx 反代或 `node:https`）；增加 token 轮换（`pi-hub token --rotate`）、每 IP 失败计数限速、可选 `X-Forwarded-For` 白名单；对 `cwd` 加允许根目录列表。
- **验收**：`ss -ltn | grep 6768` 只出现 `127.0.0.1:6768`（或 TLS 终结端口）；`curl http://<LAN-IP>:6768/v1/health` 连接被拒；`curl -k https://...` 200；连发 100 次错 token 后出现 429。

### P0-3 token 明文写进 journald

- **现象**：启动 banner 直接打印 token：`journalctl --user -u pi-hub | grep -c "token:"` = **20 行**（每次重启一行，含当前有效 token 明文）。
- **锚点**：`bin/pi-hub.mjs:55`（`console.log(\`  token: ${token} ...\`)`）、`bin/pi-hub.mjs:17`（`pi-hub token` 子命令，这个是有意的 CLI 输出，可保留）；证据命令同上。
- **影响**：任何能读用户 journal 的东西（日志采集、`journalctl` 转发、备份、崩溃报告）都拿到长期有效凭据；配合 P0-2 就是远程接管。systemd 环境里还会被 `systemctl --user status` 直接回显。
- **建议**：banner 只打 `token: (loaded from ~/.config/pi-hub/token, len=32)`；如需首次生成提示，写「已生成，请 `pi-hub token` 查看」。同时把当前 journal 里的旧 token 视为已泄漏 → 轮换一次。
- **验收**：`journalctl --user -u pi-hub | grep -cE 'token: [A-Za-z0-9_-]{20,}'` = 0；重启后 `systemctl --user status pi-hub` 不含明文 token。

### P0-4 `DELETE ?delete=1` 不做会话锁检查就删会话文件

- **现象**：删除分支只 `findSession()` → `fs.rmSync(entry.file)`，全程没有 `peek()`/`claim()`（对比：打开会话时 `pi-session.mjs:59-84` 有 precheckLock/claimLock）。
- **锚点**：`src/server.mjs:594-601`（`fs.rmSync(entry.file, { force: true })`）、`src/pi-session.mjs:59-71`。
- **影响**：桌面 TUI 正开着该会话时，手机一次误触即可删掉正在写的 jsonl → 不可恢复的数据丢失；也不会先 `stop` 其它持有者（只能 stop 本 hub 自己的 live）。
- **建议**：删除前 `peek(sessionFile)`，`state==="live"` 且 owner 不是本 hub → 409 `session_locked`；或改为软删除（`rename` 到 `trash/`，保留 7 天）；`delete=1` 改成两步（先返回确认 token）。
- **验收**：桌面 `pi --session-id X` 打开中，`curl -X DELETE ".../v1/sessions/X?delete=1"` 返回 409 且文件仍在；关闭后同一命令返回 `{"deleted":true,"file":true}`。

---

## 3 P1

### P1-1 `follow_up` 无端点，只能靠 prompt 的 `streamingBehavior` 间接表达

- **现象**：无 `/follow_up` 路由（实测 `POST /v1/sessions/<id>/follow_up` → 404 `no_route`）；`prompt` 把 `body.streamingBehavior` 原值透传给 pi，不校验取值也不回 `disposition` 语义区分。
- **锚点**：`src/server.mjs:464`；`docs/rpc-commands.md#follow_up`。
- **影响**：手机端「排队等它说完再做」只能伪造 prompt；一旦客户端传了拼错的值，pi 拒绝，hub 一律 `409 prompt_rejected`（`src/server.mjs:465-468`），错误原因与「真正被拒」不可区分；`set_follow_up_mode` 也无法被产品化使用。
- **建议**：加 `POST /v1/sessions/:id/follow-up`（转发 `follow_up`，支持 images），`streamingBehavior` 收敛为白名单 `{steer, followUp}`；把 pi 的 `disposition` 与错误码分开返回。
- **验收**：`curl -X POST .../follow-up -d '{"text":"等会儿补充"}'` 返回 200 且 SSE 出现 `queue` 事件（`followUp` 数组含该文本）；传 `{"streamingBehavior":"bogus"}` 返回 400 而非 409。

### P1-2 `new_session` / `switch_session` 缺失，多会话切换语义不完整

- **现象**：两条命令均 404。新建只能 `POST /v1/sessions`（新随机 id，`src/server.mjs:326-345`），切换没有任何入口；`new_session` 的「扩展 `session_before_switch` 可取消」语义完全丢失。
- **锚点**：`src/server.mjs:326-345`；`docs/rpc-commands.md#new_session`、`#switch_session`。
- **影响**：手机上「在同一个 cwd 里开一个干净会话」可以凑合，但「切到另一个历史会话继续」必须新建进程 + 客户端重连 SSE，且拿不到 `cancelled` 分支（扩展拦截会静默失效）。
- **建议**：`POST /v1/sessions/:id/switch {sessionPath}` 与 `POST /v1/sessions/:id/new`，内部调 RPC 后复用 `fork` 那套 `rekey`（`src/server.mjs:566-586`）改挂 id 并 `emit({type:"forked"})`。
- **验收**：切到另一个会话后 `GET /v1/sessions/:id/state` 的 `sessionFile` 变为目标文件，既有 SSE 连接收到 id 变更事件且不需要重连。

### P1-3 `get_tree` 缺失：分支树在 API 层不存在

- **现象**：`GET /v1/sessions/:id/tree` 404；`fork` 只返回新会话快照（`src/server.mjs:581-587`），旧分支与新分支的关系没有任何可读表示。
- **锚点**：`src/server.mjs:392-418`（只有扁平的 entries）；`docs/rpc-commands.md#get_tree`。
- **影响**：手机端无法做「分支列表 / 回到某分支」，fork 之后用户只能看到一串平级会话名（`· 分支` 后缀），分支关系不可见。
- **建议**：加 `GET /v1/sessions/:id/tree` 直转 `get_tree`（注意对大库做节点数上限，超限只回 `leafId` + 顶层）。
- **验收**：对做过 2 次 fork 的会话，返回的 `tree` 有 ≥2 个 `children` 分支且 `leafId` 与 `get_entries` 的 `leafId` 一致。

### P1-4 `bash` / `abort_bash` 缺失，连带的 `bash_execution_update` 事件无处落地

- **现象**：两条命令 404；`normalizeEvent` 里没有 `bash_execution_update`（`src/pi-session.mjs:407-505` 全表核对）。agent 仍可通过工具调 bash，但那是模型侧、不可即时中断。
- **锚点**：`src/pi-session.mjs:409-504`；`docs/json.md#rpc-only-events`。
- **影响**：手机端做不了「立即跑一条命令并流式看输出」「中断正在跑的命令」；如果后续要面板化的快速操作（git status、装包）只能用 prompt 让模型代跑，慢且不可控。
- **建议**：加 `POST /v1/sessions/:id/bash {command, excludeFromContext?}` 与 `/bash/abort`；把 `bash_execution_update` 映射成 hub 事件 `bash_delta`（带 `id` 关联），注意按 `id` 做节流合并避免 SSE 洪泛。
- **验收**：`curl -X POST .../bash -d '{"command":"for i in 1 2 3; do echo $i; sleep 1; done"}'` 期间能收到 ≥3 个 `bash_delta`，`/bash/abort` 后响应 `cancelled:true`。

### P1-5 SSE：无背压、无连接上限、会话关闭后不结束响应

- **现象**：`write` 直接 `res.write(...)` 忽略返回值（无 `drain` 等待/丢弃策略）；`sse()` 里没有订阅者/连接数上限；`#shutdown` 只 `emit({type:"closed"})`（`src/pi-session.mjs:391`），`sse()` 收到 `closed` 也不会 `res.end()`，于是心跳 `setInterval` 继续跑。实测 10 条并发 SSE：fd 42→52→42（正常回收），RSS 50 852→50 892 kB（10 连接成本可忽略）；单连接 18s 收到 888 B（`ready` 700B + `: live` + 2 段心跳）。
- **锚点**：`src/server.mjs:267`（write）、`src/server.mjs:273-276`（heartbeat）、`src/server.mjs:278-286`（cleanup）、`src/pi-session.mjs:322-334`（emit 循环里同步调用订阅者）、`src/pi-session.mjs:391`。
- **影响**：token 流 + 工具 preview（`previewText` 上限 2000 字符，`pi-session.mjs:624-631`）在弱网手机上会堆积在 Node 侧 `res` 缓冲区，内存随「事件量 × 慢客户端数」增长；会话被 reap/evict/删除后，客户端若不自知，连接会永久挂着空转心跳（每连接一个 15s 定时器 + 一个 socket）。
- **建议**：`emit` 里检查 `res.writableLength`，超过阈值（如 4MB）就断开该订阅者（回 `id:` 让客户端从 `since` 重连）；`closed` 事件后 `res.end()`；README 里写明「重连必须带 `Last-Event-ID`」；给 `subscribers.size` 设上限（如 8/会话）并 429。
- **验收**：`closed` 后 `curl` 的 SSE 在 1s 内 EOF；人为把客户端读速降到 1KB/s，hub RSS 不超过基线 +20MB（当前逻辑会无界增长）。

### P1-6 会话索引：每次缓存过期全量同步扫盘，阻塞事件循环

- **现象**：`listSessions` 在 3s TTL 过期后同步 `readdir` 全部 `--*--` 目录 + 每文件 `statSync` + 每文件 `readHead(64KB)`，`findSession` 直接 `listSessions({limit:5000})`。实测（独立进程冷跑，`/tmp/coldscan.mjs`，`force:true`）：1132 个 jsonl、119 个项目目录 → **228 ms**、heap 67.2 MB、RSS 213 MB；同进程第二次（fileCache 热）**5.4 ms**。线上 HTTP：首次 19.4 ms，TTL 内 0.9–1.2 ms，间隔 3.5s 的三次分别 13.3/16.8/11.2 ms（每次都 miss）。
- **锚点**：`src/sessions-index.mjs:6`（TTL 3000）、`:76-79`、`:84-105`（readdir+stat）、`:128-130`（limit 5000）；命令：`node /tmp/coldscan.mjs`。
- **影响**：单线程 hub，228ms 的同步扫盘期间所有 SSE 心跳、prompt 响应、其他 GET 全部停顿；会话库越大越糟（2.8GB / 1132 文件当前规模），手机端一进列表页就可能触发一次扫描（每个客户端一条 TTL miss）。
- **建议**：把扫描改成 `fs.promises` + 分批 `await`（每 50 文件让出事件循环）；索引落地成 `index.json`（mtime 变更增量更新）；`findSession` 直接按 `id` 拼路径或用 id→file 的 Map，不要 `limit:5000` 全量；TTL 提到 10–30s 并加「写操作后主动失效」。
- **验收**：`node --experimental-*` 不需要；用 `curl -w '%{time_total}'` 在 1000+ 库上冷请求 P95 ≤ 50 ms，且扫描期间并发的 SSE 心跳间隔抖动 < 2×。

### P1-7 无访问日志，线上出现「同 id 连续三次 spawn」无法归因

- **现象**：`log()` 只在 `status>=500` 时记录（`src/server.mjs:758`），无 per-request 日志。journal 里观察到异常：`03:31:30.954 / .957 / .993` 同一个 `--session-id e2e-pi-handoff` 连续 3 次 spawn（间隔 43ms，中间无 `exit`、无 `error`）；`03:39:48` 同样 3 次。我用 2 个并发 `POST /v1/sessions`（同 id）**未能复现**（只 spawn 1 次，第二个请求 15ms 内拿 201），因此根因未知。
- **锚点**：`src/server.mjs:758`；`src/registry.mjs:83-101`（open 的查重与 `live.set` 顺序）；证据命令：`journalctl --user -u pi-hub --since "2026-12-05 11:31:25" --until "2026-12-05 11:31:45"`。
- **影响**：如果这是真泄漏（旧 LiveSession 被 `live.set` 覆盖但子进程仍在），每个事件会永久多驻留一个 100MB pi 且占着会话锁；目前无法从日志区分「重试」「失败重启」「覆盖泄漏」。
- **建议**：加结构化访问日志（method、路径、状态码、耗时、sessionId、是否 spawn，**不记 token/body**）；`registry.open` 里对 `live.set` 覆盖已有对象的情况打 warn 并在覆盖前 `old.stop("superseded")`；spawn/exit/kill 三条日志统一带 `pid`。
- **验收**：复现窗口内每条 spawn 日志都能找到对应的请求行；连续 50 次客户端冷启动压测后 `ps --ppid <hub> | wc -l` 等于 `liveSessions`。

### P1-8 `/v1/workspace` 是任意路径存在性探测器（含敏感文件）

- **现象**：`GET /v1/workspace?path=/etc/shadow` → `{"path":"/etc/shadow","exists":true,"isDir":false}`；`path=/home/xuqianhui/.ssh/id_rsa` → `exists:true`。接口只做 `path.resolve`+`statSync`，无根目录限制。
- **锚点**：`src/server.mjs:719-730`。
- **影响**：拿到 token 的攻击者可把 hub 当文件系统 oracle 批量探测（哪些凭据/目录存在），为后续 prompt 注入选目标；信息价值不高但完全免费、无速率限制。
- **建议**：限制到「会话 cwd 及其子目录」或干脆删掉该接口（客户端只需校验自己选的目录）；至少把 `exists` 收敛成 `{ok:false}` 不区分原因。
- **验收**：`path=/etc/shadow` 返回 403；`path=<会话 cwd>/sub` 返回 200。

### P1-9 错误信息与日志泄漏绝对路径

- **现象**：`{"message":"cwd does not exist: /tmp/audit-hub-b"}`（实测）、`file not found: ../src/server.mjs`、`pi failed to start: session closed: spawn_error`；`log("error", ..., err.stack)` 把堆栈（含 `/home/xuqianhui/pi-hub-suite/...`）写 journal；spawn 日志含扩展绝对路径与 cwd。
- **锚点**：`src/server.mjs:332`、`:699`、`:758`；`src/pi-session.mjs:122-125`（stderr 尾巴拼进错误）。
- **影响**：错误体直接进手机 UI/崩溃上报，泄露家目录结构、用户名、项目布局；对 LAN 攻击者是免费的侦察信息。
- **建议**：对外错误只回 `code` + 人类可读短句，路径放在服务端日志（并做家目录脱敏 `~`）；`err.stack` 只进 debug 级日志。
- **验收**：所有 4xx/5xx 响应体不含 `/home/` 前缀（`curl ... | grep -c '/home/'` = 0）。

### P1-10 上传目录无配额/无清理，`MAX_LIVE` 口径在代码与 unit 间漂移

- **现象**：`~/.cache/pi-hub/uploads` 里 12 月的文件仍在（`mx8vnboa-…-note.txt`），每次上传永久落盘（0600，无 TTL/配额/总数上限，单文件 32MB）；`MAX_BODY` 16MB / `MAX_UPLOAD` 32MB 分别实测 413（49ms / 16ms）。另：`src/config.mjs:18` 默认 `MAX_LIVE=3`，而 `systemd/pi-hub.service` 设 `PI_HUB_MAX_LIVE=5`，实际生效 5。
- **锚点**：`src/server.mjs:11-12`、`:668-680`、`src/config.mjs:17-21`、`systemd/pi-hub.service`（`Environment=PI_HUB_MAX_LIVE=5`、`PI_HUB_IDLE_MS=600000`）。
- **影响**：受信客户端可把磁盘写满；默认值与部署值不一致会让「本地复现」与「线上行为」不同（本地 3 个就 429，线上 5 个），排障耗时。
- **建议**：上传加每日配额 + 7 天 TTL 清理（启动时扫一次 + 每小时一次）；`config.mjs` 默认值改成与 unit 一致，或在 `/v1/health` 回显 `maxLive`（当前只回 `idleMs`）。
- **验收**：`curl /v1/health` 含 `maxLive:5`；`POST /v1/upload` 第 51 个文件被拒或旧文件被清理。

---

## 4 不改/不值得改

| 项 | 结论 | 理由（锚点） |
|---|---|---|
| `cycle_model` / `cycle_thinking_level` | 不值得 | 客户端有 `/v1/models` + `GET /thinking`（`server.mjs:522-535`），环序可本地算；加端点只多一份状态真相 |
| `get_last_assistant_text` | 不值得 | `/history?limit=1` 或 SSE `assistant_message` 已覆盖（`server.mjs:357-367`、`pi-session.mjs:426-439`）；新增端点会引入"最后一条是谁"歧义 |
| `compact` 的 `customInstructions` | 暂不改 | 手机端不做「带指令压缩」也够用；透传只需一行（`server.mjs:607-611`），等真有需求再加 |
| `export_html` 的 `outputPath` | 不改（现在的收紧是对的） | 忽略客户端路径 + `dirname` 校验 + 0600/0700（`server.mjs:420-444`）是刻意防穿越，别为了「导出到下载目录」退化 |
| CORS | 不加 | 无 CORS 头 → 浏览器跨域预检失败，反而挡住了 Web 侧 CSRF；手机 native + `Last-Event-ID` 不需要 CORS。若要 Web 客户端才加，且必须白名单 Origin |
| `get_messages` 缺 thinking | 低优先 | SSE 的 `assistant_message` 已带 thinking（`pi-session.mjs:428`），历史回放丢 thinking 只影响「重进会话看到思考过程」这一处 |
| `steer` 不支持 images | 低优先 | prompt 支持 images（`server.mjs:460-463`），steer 带图是少见组合 |
| `/v1/files` 路径穿越 | 不用改 | 实测 `/etc/passwd` → 403 `path outside upload dir`，`realpathSync` + 前后缀比较（`server.mjs:691-703`）正确，符号链接也被 realpath 化解 |
| `/v1/upload` 文件名穿越 | 不用改 | `path.basename()` + 字符白名单 + `slice(-120)`，实测 `name=../../evil.sh` 落成 `uploads/<rand>-evil.sh`（`server.mjs:670-672`） |
| token 恒时比较 | 不用改 | `timingSafeEqual` + 长度先比（`server.mjs:28-37`）；长度泄漏无实害 |
| SSE 心跳双帧（注释 + data） | 不用改 | 注释帧保活老客户端、data 帧让 EventSource 类客户端判死（`server.mjs:273-277`），15s 间隔合理 |

---

## 5 证据

### 5.1 实测数据（全部在本机线上实例跑出）

| 指标 | 数值 | 命令 |
|---|---|---|
| hub 进程 RSS / fd（0 live） | 50 836 kB / 26（5 live 时 42） | `grep VmRSS /proc/1607941/status`；`ls /proc/1607941/fd | wc -l` |
| 每个空闲 pi 子进程 RSS（5 个样本） | 101 860 / 102 500 / 102 648 / 103 308 / 121 564 kB | `ps -eo pid,ppid,rss,args --forest | awk '$2==1607941'` |
| `GET /v1/sessions`（默认 200） | 首次 19.4 ms，TTL 内 0.9–1.2 ms，3.5s 间隔三次 13.3/16.8/11.2 ms，74 133 B，197 行 | `curl -w '%{time_total} %{size_download}'` |
| `GET /v1/sessions?limit=1000` | 3.1 ms，381 390 B，995 行（磁盘 1126 行去重后） | 同上 |
| `GET /v1/sessions?before=2027-01-01` | 6.2 ms，75 465 B，200 行（内部扫 1000 行） | 同上 |
| 索引冷扫（独立进程，force） | 228.4 ms，1126 行，heap 67.2 MB，RSS 213 MB；二次 5.4 ms | `node /tmp/coldscan.mjs` |
| 会话库规模 | 1132 个 jsonl / 119 个项目目录 / 2.8 GB | `find ~/.pi/agent/sessions -maxdepth 2 -name '*.jsonl' | wc -l`；`du -sh` |
| MAX_LIVE=5 生效 | 第 6 个 `POST /v1/sessions` → 429 `too many live sessions (max 5); evictable 0, idle 5 (eviction needs 30000ms idle)` | `curl -d '{"cwd":...}'` |
| 空闲淘汰（EVICT_IDLE_MS=30s） | 5 个 idle 会话中最早的空闲者被 evict 后操作成功 | 同上，间隔 30s |
| IDLE_MS 实际回收 | journal：`reap <id> idle 607s`、`idle 658s`（600s 阈值 + 60s 巡检粒度） | `journalctl --user -u pi-hub | grep reap` |
| SSE 单连接 | 18s 收 888 B：`ready`(~700B) + `: live` + 心跳(15s) | `curl --max-time 18 -D- .../events?since=0` |
| SSE 10 并发 | fd 42→52→42，RSS 50 852→50 892 kB | `for i in $(seq 10); do curl ... & done` |
| `GET /state` 会 spawn | 223 ms，liveSessions 4→5，子进程 +121 564 kB；二次调用 0.43 ms | `curl -w '%{time_total}'` + `ps` + `journalctl | grep spawn` |
| 上传/请求体上限 | 33 MB → 413 (49ms)；17 MB JSON → 413 (16ms) | `curl --data-binary @/tmp/big.bin` |
| 缺项路由确认 | `follow_up/new_session/bash/abort_bash/switch_session/tree/last-assistant-text` 全部 404 `no_route` | `for p in ...; do curl -X POST ...; done` |
| token 泄漏 | journal 中 `token:` 明文 20 行 | `journalctl --user -u pi-hub | grep -c "token:"` |
| 监听面 | `LISTEN 0 511 0.0.0.0:6768` | `ss -ltnp | grep 6768` |
| 鉴权行为 | 无头 401 / 错 token 401 / 正确 token 200（0.6 ms） | `curl -o /dev/null -w '%{http_code}'` |

### 5.2 关键代码锚点（file:line）

- 鉴权：`src/server.mjs:28-37`（Bearer 正则 + `timingSafeEqual`）、`:296`（每请求校验，唯一入口）。
- 只读 GET 触发 spawn：`src/server.mjs:253-258`、`:517-519`、`:446-449`、`:370-372`、`:392-395`、`:522-525`。
- SSE：`src/server.mjs:260-286`（write/heartbeat/cleanup）、`src/pi-session.mjs:322-341`（emit 同步分发 + ring 回放）、`src/pi-session.mjs:365-393`（`#shutdown` 只 emit closed）。
- 环形缓冲：`src/pi-session.mjs:6`（`RING_MAX = 2000`）、`:324-325`（`splice` 裁剪）、`:15`（`ENTRY_APPENDED_MAX_BYTES = 8192`）、`:624-631`（preview 截 2000 字符）。
- 删除会话：`src/server.mjs:594-601`。
- 上传/下载：`src/server.mjs:668-680`、`:682-712`（realpath 校验在 `:691-703`）、`:719-730`（workspace 无限制）。
- 错误与日志：`src/server.mjs:758`（仅 5xx 记 stack）、`:332`、`:699`；`bin/pi-hub.mjs:55`（token banner）。
- 索引：`src/sessions-index.mjs:6,76-79,84-105,128-130`；内存 fileCache `:68` 只增不删（当前 1126 条，随文件数线性增长，可忽略但无上限）。
- 并发上限：`src/registry.mjs:83-95`；`src/config.mjs:16-21`（默认 0.0.0.0 / IDLE 600s / MAX_LIVE 3 / EVICT 30s）。
- 子进程生命周期：`src/pi-session.mjs:86-148`（spawn + 首次 get_state）、`:365-393`（SIGTERM→3s SIGKILL）、`:279-299`（write/command 超时 30s）。

### 5.3 未测项与原因

| 未测 | 原因 |
|---|---|
| 环形缓冲真实内存（2000 事件的字节数） | 需要真实流式流量填充 ring；为避免烧 API 额度/干扰用户会话未造流量。按代码上限推算：`ready` 700 B、`text_delta` ~120–200 B、`tool_end` preview ≤2000 字符 → 单会话 ring 约 0.3–4 MB，最坏（2000 条全为 2000 字符 preview）≈ 4 MB |
| 1000+ 库下并发压力 P95 | 只做了串行单请求测量；并发压测会扰动线上会话与配额 |
| SSE 连接数极限（多少条会 OOM） | 只测到 10 条（线性 fd 增长、RSS 无变化），未做破坏性压测 |
| journal 中 3 次同 id spawn 的根因 | 受控并发测试未复现（2 并发只 spawn 1 次）；缺访问日志无法归因 → 见 P1-7 |
| `node --prof` | 任务明确不要求 |

### 5.4 复现脚本（临时，未入库）

- `/tmp/coldscan.mjs`：`import { listSessions } from ".../src/sessions-index.mjs"`，`force:true` 冷扫计时 + `process.memoryUsage()`。
- 记一笔踩坑：`~/.curlrc` 里有 `retry = 5` + `retry-all-errors` + `retry-delay = 2`，会把单个 429 在输出里显示成 5 段（一度误判为服务端重复写响应）。做单次计时/计数必须 `curl --retry 0`，或像本审计这样用 python raw socket 复核（复核结果：一个请求只回 1 个响应）。
