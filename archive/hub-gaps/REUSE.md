# REUSE: 是否有现成开源项目可替代 / 大幅复用 pi-hub 服务端

> R-reuse 调研，2026-12-04。判据：① 能否对接 pi RPC/SDK ② 是否已有 HTTP+SSE 会话协议 ③ 是否现成手机客户端 ④ 迁移成本/许可证/活跃度。
> 数据口径：star 与最近提交来自 GitHub API / shields.io / npm registry（2026-12-04 实测，star 为 shields 四舍五入值）；本地已装包直接读源码。

## ① 一句话结论

**继续自建**：本批 6 项 P0 照 `PLAN.md` 做（估计 3–5 人日，在已有锁+测试的代码里），因为**没有任何候选项目提供我们唯一独有的东西——与桌面扩展共用的跨进程会话锁（`pi-session-lock` core）**；真正可考虑的整机替换只有一个组合：**agegr/pi-web（8.5k★, MIT, 日更）+ 放弃 pi-hub-android 改用其 PWA**，代价是丢掉跨进程锁与 seq 可回放 SSE。若走替换，**不要**选 paseo——它虽是 pi-hub 原本要替代的对象且支持 Pi，但我们已有的 22 条路由契约 + 3372 行 Kotlin 客户端在它上面完全作废，等于把已写完的东西重写一遍。

## ② 候选表

| 项目 | 链接 | star | 最近提交 | 许可证 | 对接 pi RPC/SDK (0–5) | 能省掉我们哪些路由 | 迁移成本 (人日) |
|---|---|---|---|---|---|---|---|
| **agegr/pi-web** | github.com/agegr/pi-web | 8.5k | 2026-12-04（npm 0.20.0 @ 2026-11-28） | MIT | **5**（进程内 pi SDK 1.8.0） | 22/22 全包 + 新增 7 条中 4 条（stats/entries/export/commands），详见 ③ | 放弃 Kotlin 客户端改 PWA：**1–2**；保留 Kotlin 客户端重写 Api 层：**15–25** |
| **getpaseo/paseo** | github.com/getpaseo/paseo | 27k | 活跃（原生 Android/iOS 客户端 + daemon） | **Apache-2.0**（LICENSE：除第三方组件外） | **4**（跑已安装的 `pi` CLI，走 RPC 控制请求） | 全部（连客户端一起） | **0.5–1**（Docker 起 daemon + 子镜像装 pi + 手机配对）；但 22 路由与 Kotlin 客户端全部作废 |
| **jmfederico/pi-web** | github.com/jmfederico/pi-web | 972 | 2026-12-03（npm 1.202611.7 @ 2026-11-30） | MIT | **5**（进程内 pi SDK，独立 sessiond 进程） | 大部分（Fastify REST + WS，未公开完整路由表） | 2–4（PWA 替换客户端）/ 15–25（保 Kotlin） |
| @ygncode/pi-web（本机已装） | github.com/ygncode/pi-web | 120 | 2026-09-28 | MIT | **5**（**真·`pi --mode rpc` 子进程，每会话一个**） | 约 18/22（Go 单二进制，`/api/*` 未版本化） | 0.5 试跑；但 beta、2 个月无提交 |
| svkozak/pi-acp | github.com/svkozak/pi-acp | 803 | 未核实 | 未核实（README 未见，需查 LICENSE） | 4（stdio ACP ↔ `pi --mode rpc`） | 0（无 HTTP/手机端，只给 Zed 类客户端） | 不适用 |
| sst/opencode | github.com/sst/opencode | 231k | 活跃 | MIT | **0**（自有 agent 运行时，不能驱动 pi） | 0 | 不适用（协议设计参考） |
| slopus/happy | github.com/slopus/happy | 25k | 活跃 | 未核实 | **0**（包 claude / codex CLI 的 wrapper，无 pi provider） | 0 | 不适用 |
| BloopAI/vibe-kanban | github.com/BloopAI/vibe-kanban | 29k | 未核实 | 未核实 | 0（自家编排 + claude/codex/amp） | 0 | 不适用 |
| sugyan/claude-code-webui | github.com/sugyan/claude-code-webui | 1.1k | 未核实 | 未核实 | 0（只吃 claude `--output-format stream-json`） | 0 | 不适用 |
| ttyd / gotty / code-server | — | — | — | MIT | **0**（裸 tty 转发，无结构化事件） | 0 | 不适用 |

> 「对接 pi」评分锚点见 ③；0 分项目未做源码级核查，仅按各自 README/文档的能力范围判定（标注为「未核实」的不编造）。

## ③ Top3 详评（可验证锚点）

### 1. agegr/pi-web — 唯一值得认真考虑整机替换的

- **对接方式（直接证据）**：进程内嵌 pi SDK，不是子进程。`package.json` 依赖 `"@earendil-works/pi-coding-agent": "1.8.0"`（与本地 pi 版本一致），`AGENTS.md` 的 Architecture 段写明：`POST /api/agent/[id]` → `startRpcSession()`（`lib/rpc-manager.ts`）用 `createAgentSessionFromServices()` 建 `AgentSession`，`session.send(cmd)` → `session.prompt()`。
- **HTTP+SSE 协议已成型（直接证据）**：`AGENTS.md` 的 `## API Routes` 段列出约 70 条路由，与我们 22 条的映射：
  - `GET /api/sessions` → `/v1/sessions`（**分页只有 offset/limit，无 `updatedAt` 游标**：`app/api/sessions/route.ts` + `AGENTS.md`）
  - `GET /api/sessions/[id]/context?leafId=&tail=&before=` → `/v1/sessions/:id/history` **并在 before 方向翻页**（我们 P0 的 `entries?since` 正好相反：它是向上翻，我们是向下追）
  - `GET /api/agent/[id]/events` → `/v1/sessions/:id/events`（SSE，`app/api/agent/[id]/events/route.ts`，`createAgentEventStream`）
  - `POST /api/agent/[id]` → prompt/steer/abort/model/thinking/name/compact 全部（"POST any command"）
  - `POST /api/sessions/[id]/fork`、`POST /api/sessions/stats`、`GET /api/sessions/[id]/export`（HTML 导出）、`POST /api/agent/[id]/lease`（会话保活）、`GET /api/agent/running`（运行态快照）
  - `POST /api/files?type=upload` → `/v1/upload`
- **重连语义（可抄）**：`docs/agents/sessions.md` 第 83 行——服务端每 30 s 发一条 `{type:"heartbeat"}` **data 事件**（不是 SSE 注释，因为注释对 `EventSource` 不可见），客户端 75 s 无数据判死重连；`connected` 事件回放仍在运行的工具调用（`activeToolEvents`，带 `elapsedMs`）。
- **单写者 / 锁（关键缺口，证据=缺席）**：`docs/agents/sessions.md` 全文只在第 9 行提到进程内 `globalThis.__piSessions` + `globalThis.__piStartLocks`；**未发现任何跨进程锁、`session-locks/` 目录、`owner.json` 机制**；第 52 行只写「idle wrapper the file has moved past (another pi process appended) is ignored」——即它容忍外部写者，不阻止。我们的 `src/session-lock.mjs` + `pi-session-lock/core.mjs` 是它没有的。
- **手机端（直接证据）**：PWA（`public/` + manifest），README 明确按 iOS 16.2/Safari 16.2 降级编译（`AGENTS.md` 的 "Old Safari" 段），`PI_WEB_PASSWORD` 登录且「API clients may use Basic Auth with username `pi`」。
- **成本**：`pi-hub-android` 只有 9 个 Kotlin 文件 / 3372 行，改造成本远低于服务端；但 `/api/*` 是 Next.js 内部路由、未版本化、无公开契约、无 seq 回放，重写等于把 `Api.kt`(+`Stats.kt`) 全部对着不稳定接口做一遍 → **保 Kotlin 客户端 ≈ 15–25 人日，弃客户端 ≈ 1–2 人日**。

### 2. getpaseo/paseo — 功能最全，但等于推倒重来

- **它就是 pi-hub 原本要替代的对象**（`pi-hub/README.md` 第 5 行：「替代 paseo daemon」）。
- **确实支持 Pi（直接证据）**：`https://paseo.sh/docs/supported-providers/pi` ——「Paseo runs Pi through your installed `pi` CLI」「Paseo waits 60 seconds for Pi to answer a control request, such as a request for the model list. If Pi needs longer on your host, raise `rpcTimeoutMs`」「Paseo can import sessions that you started in a terminal. It reads them from `~/.pi/agent/sessions`」→ 走的是 pi 的 RPC 控制协议，并按同一批会话文件工作。
- **手机端（直接证据）**：README ——「The mobile app is the full app, native on iOS and Android」；`https://paseo.sh/docs/docker` ——headless daemon 在 6767，`PASEO_PASSWORD`，反向代理需放行 WebSocket。
- **许可证（直接证据）**：`LICENSE` ——「Except for those third-party components, Paseo is licensed under the Apache License, Version 2.0」。
- **为什么不是首选**：它是 agent 编排平台（worktree、终端、多 provider、插件、relay、hub），我们的 22 条路由契约与 3372 行 Kotlin 客户端在它上面全部作废；它也不带 `pi-session-lock` 语义（未核实，其文档未提跨进程会话独占）。**用 paseo = 项目归零，而不是「补缺口」。**

### 3. jmfederico/pi-web — 架构最像「服务端」，但生态最小

- **对接方式（直接证据）**：`dist/piSdk.js` ——`loadPiSdk()` 从用户已装 pi 载入 `AgentSession / createAgentSessionFromServices / SessionManager`；`dist/server/sessiond.js` 是独立会话守护进程（`bin/pi-web-sessiond`），web 层用 `fastify` + `@fastify/websocket`（`package.json`），即「agent 长在 sessiond，web 服务器可重启」。
- **与我们的差异**：WS 优先而非 SSE；有 `dist/server/sessiond/sessiondStateOwnership.js`（状态归属）与 `pluginBackendChannelRoutes` 等插件通道；未公开路由表（本文档未列 API），第三方客户端只能靠逆向 → 对接成本高于 agegr。
- **手机端**：PWA（README 提供手机截图），无原生 Android。

### 附带：@ygncode/pi-web（本机已装，架构与我们几乎同构）

- **直接证据**：`~/.pi/agent/npm/node_modules/@ygncode/pi-web/internal/workers/manager.go:98` `DefaultIdleTTL = 10 * time.Minute`；`internal/rpc/stream.go:21-36` 累积 `text_delta` / 用 `text_end` 覆盖；`internal/server/events.go:10` `handleEvents` 写 `:ok` 注释帧后逐事件 flush；`internal/server/server.go:331-383` 约 50 条 `/api/*` 路由；README：「`pi --mode rpc` workers handle browser-initiated chat — one per session, reaped after 10 min idle」+ fsnotify 监听 sessions 目录 + Tailscale Serve + VAPID Web Push。
- **结论**：技术上是最省事的「换芯」（Go 单二进制、真 RPC 子进程），但 **120★、最后提交 2026-09-28、自标 beta、README 写「Things will change and break」**，且同样没有跨进程会话锁（`grep -i lock internal/` 只命中 mutex/RWMutex）。只适合当**借鉴样本**，不适合当依赖。

## ④ 明确「不值得换」的理由

1. **唯一独占能力在锁上**：`pi-hub` 的跨进程单写者语义 import 桌面扩展同一份 `pi-session-lock/core.mjs`（README「单写者语义」段：`peek()` 冲突直接 `409 session_locked`、`owner.pid` 记 pi 子进程使 SIGKILL 后锁随写者判死）。**四个候选项目无一提供等价机制**（agegr/ygncode 为「证据缺席」，paseo 未核实）。换掉它 = 主动放弃与桌面 TUI 共用会话文件的安全性，而这正是本项目存在的理由之一。
2. **剩余工作是 3–5 人日，替换是重写**：PLAN 的 6 项 P0 已在 `src/server.mjs` 三条 lane 内可完成，gate 已绿（`SMOKE: OK` 13 项）；而任一替换方案都要重定契约 + 重写 3372 行 Kotlin（除非弃用客户端）。
3. **「零第三方依赖」是我们刻意的取舍**：`pi-hub` 只用 Node 内置模块；agegr 是 Next.js 16 + React + Prism + mermaid 全套、jmfederico 是 Fastify+ws+lit+sqlite、ygncode 是 Go+SQLite(modernc)+fsnotify。采用任一个都意味着接受一个我们自己不控版本的上游（Next 16.4.5 的 gzip 变更曾直接弄坏 `/api/sessions`，见 agegr `docs/agents/sessions.md` 第 78 行——这类升级脆性正是我们要规避的）。
4. **无锁 + 无 seq 回放的 SSE 对手机更差**：agegr 靠「快照 + 心跳 + 工具回放」而非「seq 环形缓冲回放 + `: live` 边界」。我们的 `since=SEQ`（2000 条环形缓冲）+ `settled` 语义对弱网手机更省流量，也是 Kotlin 客户端已实现的部分。
5. **paseo / opencode / happy / vibe-kanban 与「驱动 pi」正交**：opencode(231k★)、happy(25k★)、vibe-kanban(29k★) 驱动的是自家或 Claude/Codex 的运行时，接 pi 需要写 provider（happy/opencode 是各自内部协议），收益不如直接用 pi 原生方案。

## ⑤ 建议借鉴的具体设计（可直接抄，不必换栈）

1. **SSE 心跳用 data 事件而非注释帧**（agegr `docs/agents/sessions.md:83`）：我们每 15 s 发 `: ping` 注释——`EventSource` 看不见注释，客户端只能靠「收到任何帧」判活；改为发 `{"type":"heartbeat"}` 的命名事件，客户端才能做 75 s 静默判死（弱网/代理半开连接）。
2. **`connected` 事件回放活跃工具调用**（同上 + `activeToolEvents`）：重连后先补发仍在跑的 tool 的 start（带 `elapsedMs`）与最新 update，避免手机重连后工具卡片「消失」。这正好补我们 `tool_progress` 只在增量时发送的盲区。
3. **租约式保活分离「页面存活」与「流存活」**（`app/api/agent/[id]/lease/route.ts`）：保活请求 30 s 一次、**不依赖 SSE 是否打开**，回包带 `running / awaitingInput / subagentsActive`。我们可加一条 `POST /v1/sessions/:id/lease`（纯重置 idle 计时器、绝不 spawn），让 Android 前台服务在断流时也不被回收。
4. **「页面隐藏即释放流」的 HTTP/1.1 六连接预算**（agegr `docs/agents/sessions.md:82`）：Android 端同理受限，值得在客户端侧照抄该策略（隐藏 >30 s 且无活动 → 断流，靠租约轮询）。
5. **`?systemPrompt=0` 的状态读瘦身**（`agentStatusUrl()`，见 sessions.md:102 附近）：我们要加的 `stats` 若每次带完整 state（context files/skills 数百 KB），手机上每次 turn 结束都重下一次；给 `/v1/sessions/:id/state` 与 `stats` 加 `?include=lean` 开关。
6. **会话文件增量索引**（agegr `docs/agents/sessions.md:138`：记录「最后一条换行偏移 + inode + 头行 hash + 前 512 字节 hash」，只解析追加部分，150 MiB 会话 260 ms → <1 ms；索引文件最多 5 s 写一次）：我们的 `src/sessions-index.mjs` 可照此加 offset 缓存，`/v1/sessions` 的 `limit/before` 也才有便宜实现。
7. **错误码语义化 + `reason` 字段**（agegr `cwd-missing` / `unsaved` / `empty` / `subagent`）：与 PLAN 的 `stale_cursor` 409 一致，建议把 `get_entries` 的 `success:false` 也带 `reason` 供客户端分支。
8. **游标分页用不透明 cursor**（opencode `session.list` 的 `cursor`/`cursor.next`：cursor 自带过滤与排序，避免客户端拼参数）——比我们计划的 `before=updatedAt ISO` 更抗客户端误用；若要保守可两者兼留（`before` 为人读、`cursor` 为机读）。

## ⑥ 不可达 / 未核实

- 实测 **404 链接 1 个**：`https://paseo.sh/docs/daemon`（Paseo 文档无此页，正确路径是 `/docs/docker`、`/docs/connectivity`）。
- 未核实（不编造）：paseo 的 Pi provider 是否转发 tool 级事件、是否做会话文件独占、其 WebSocket 协议是否有公开文档；jmfederico 的完整路由表与许可证年份之外的细节；pi-acp / vibe-kanban / claude-code-webui 的许可证与最近提交。
- star 数为 shields.io 四舍五入值（27k / 25k / 8.5k / 972 / 803 / 231k / 29k / 1.1k / 120）。
