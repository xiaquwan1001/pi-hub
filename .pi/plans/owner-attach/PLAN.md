# PLAN: hub attach 模式（一个写者 + 手机只读跟随） — 2026-12-07

> 派单：`~/pi-plugins/.pi/plans/session-owner-follower-20261207/LANE-B.md`（A lane 已落地 `pi-session-integrity` 0.5.0）。
> 目标仓只有 `~/pi-hub-suite/pi-hub`；不碰 `~/pi-plugins`；零新依赖；不自行重启 hub。
> master gate：`bash .pi/plans/owner-attach/gate.sh [--lane impl|attach|verify|all] [--selftest]`（0=PASS/1=FAIL/77=SKIP）。

## 0. 需求 → 可验收项

| # | 需求 | 可验收项 | 口径 |
|---|---|---|---|
| B1 | 起子进程前读 owner 指针；活 owner 且非自家子进程 ⇒ 不 spawn，进 attach | `Registry.open` 在 `sessionFile` 已知时先查指针；attach 时 **presence（`mailbox/presence/<pid>.json` 的 `sessionId`）+ `readlink /proc/<pid>/cwd`** 指向桌面那一条（**不用 `pgrep`**：pi 1.8 改写 argv，该 pattern 恒 0） | `test/owner-attach.mjs` + 验收 lane presence/cwd 读数 |
| B2 | attach 读：tail jsonl 出转录；`get_state/get_messages/get_session_stats` 从文件投影 | 打开 attach 会话能列历史、`/stats` 有 tokens/轮数；SSE 能收到桌面新产出的 assistant 消息（**无 token 流**，整条消息粒度） | 单测夹具 jsonl + 验收 curl SSE |
| B3 | attach 写：prompt/steer/follow-up 走 mailbox 投给 owner，返回 202 + `{mode:"attached",owner,forwarded:true}` | 桌面 TUI 以 steer 出现；hub 返回 202；`inbox/<ownerPid>/*.json` 落盘 | 单测（临时 `PI_MAILBOX_DIR`）+ 验收 |
| B4 | 锁协议收敛：活 owner = `session_locked` 唯一真源；fallback 保留 | 有活 owner 时 `claim` 返回 conflict；`pi-hub doctor` 仍能跑；`lock-per-turn` 不回归 | `test/lock-per-turn.mjs` + `test/no-plugin.mjs` |
| B5 | owner 死了才允许接管/显式 fork | 指针过期/进程消失后下一次写请求 spawn 成功；attach 会话继续只读时能检测 owner 消失并退出 | 单测（假 pid/过期时间）+ 验收 |

## 1. 契约（实现逐字遵守）

### 1.1 指针读取（`src/session-owner.mjs`，只读 A lane 协议）

```
<agentDir>/session-integrity/owners/<sha256(realpath(session))[:32]>.owner.json
{v,token,pid,startTime,sessionFile,cwd,mode,claimedAt,updatedAt}
```
- `agentDir` = 现有 `AGENT_DIR`（`PI_HUB_AGENT_DIR` > `PI_CODING_AGENT_DIR` > `~/.pi/agent`）。
- 判活：`pid>0` + `/proc/<pid>` 存在 + `/proc/<pid>/stat` 第 22 字段 === `startTime` + `Date.now()-Date.parse(updatedAt) <= 45_000`。
  `pid === process.pid` 视为活（自证）；`updatedAt` 缺失/坏 → 不活（fail-open 到 spawn，不静默 attach）。
- 导出：`ownerPath(file)`、`readOwner(file,{now,selfPid})` → `{owner, alive, stalePointer, reason}`、
  `pidAlive(pid,startTime)`、`sendMailboxMessage({pid,text,from,deliverAs})`、`mailboxRoot()`。
- mailbox：`PI_MAILBOX_DIR` > `PI_AUTO_MAILBOX_DIR` > `PI_WECHAT_MAILBOX` > `~/.pi/agent/mailbox`；
  写 `<root>/inbox/<pid>/<ms>-<rand>.json`，字段 `{text,from,ts,deliverAs?}`，tmp+rename 原子写，0600。

### 1.2 attach 判定（`Registry.open`）

```
const st = opts.sessionFile ? readOwner(opts.sessionFile) : null
if (st?.alive && st.owner.pid !== process.pid)  → new AttachedSession({..., owner: st.owner})
else → 现有 LiveSession（子进程会自己抢指针成为 owner；旧 fallback 锁照旧）
```
- `PI_HUB_ATTACH=off` 关闭该分支（运维回退开关，写进 README）。
- 无指针/死指针 ⇒ spawn（=接管）。不“猜”桌面是否活着。

### 1.3 `AttachedSession`（`src/attached-session.mjs`）

对外与 `LiveSession` 同形：`id/cwd/name/model/sessionFile/mode="attached"/owner/state/closed/onClose`、
`start()/command()/send()/subscribe()/emit()/snapshot()/stop()/noteUserText()/adoptFirstUserText()/rekey()`。

- `command(type)` 只读投影：
  - `get_state` → `{sessionId, sessionFile, cwd, sessionName, model, messageCount, isStreaming}`（isStreaming = 最近 1.5s 文件有增长）
  - `get_messages` → `{messages: readHistory(file)}`（原始行形状，供老调用）
  - `get_session_stats` → 由 jsonl 聚合 `{userMessages,assistantMessages,toolCalls,toolResults,totalMessages,tokens:{input,output,cacheRead,cacheWrite,total},cost,contextUsage:null}`
  - `get_entries` → `{entries:[], leafId:null, nextSince:null}`（诚实空集；attach 没有树节点）
  - `get_available_thinking_levels` → `{levels:["off","low","medium","high"]}`
  - `prompt`/`steer`/`follow_up` → `sendMailboxMessage({pid:owner.pid, text, deliverAs: type==="follow_up"?"followUp":"steer"})`，返回 `{mode:"attached",owner,forwarded:true}`
  - 其它（`export_html/set_model/set_thinking_level/set_session_name/compact/fork/clone/abort/clear_queue/...`）→ 抛 `HttpError(409, "...由桌面 pid X 持有...", "attached_read_only")`
- tail：500ms 轮询 `{ino,size}`；只吃**完整行**；从上次 offset 增量解析 `type==="message"`：
  - assistant → `assistant_start` + `assistant_message`（text/thinking/usage/model/durationMs/stopReason）+ `turn_end`（usage/durationMs）
  - assistant 的 toolCall 块 → `tool_start`（id/name/args）；toolResult → `tool_end`（id/name/isError/durationMs/preview）
  - **不发 `user_message`**（客户端发送时已有乐观气泡；桌面自己敲的消息靠刷新历史，避免双气泡——写进 README 边界）
  - 文件增长 → `status running`；静默 1.2s → `settled` + status idle
- owner 掉线：每次轮询复查指针；死 → 发 `settled` 后 `stop("owner_gone")`（`onClose` 从 registry 移除，下一次写请求自然 takeover）。
- `snapshot()`：`mode:"attached"`、`ownerPid`、`pid:owner.pid`、`status`、`sessionFile`、`messageCount`。

### 1.4 锁协议收敛（`src/session-lock.mjs`）

- 包装 `peek/claim`：先查 `readOwner`；活 owner 且 `owner.pid !== writerPid && owner.pid !== process.pid`
  ⇒ `peek` 返回 `{state:"live", owner, source:"integrity"}`；`claim` 返回 `{ok:false,state:"conflict",owner}`。
- 其余情况照原 `impl.peek/claim`（plugin 或 fallback），旧 `session-locks/` 只兼容读。
- 不改 `release` 语义；不新增写入指针（指针由 A lane 插件在 pi 子进程里写）。

### 1.5 服务端

- `POST /prompt`：attached 时返回 **202** `{mode:"attached",owner,forwarded:true,disposition:"attached"}`（不调 pi、不 noteUserText 之外的写操作）。
- `POST /follow-up`、`/steer`：attached 分别返回 202/200 `{ok:true,mode:"attached",forwarded:true}`。
- 其它写接口在 attached 下自然得到 `409 attached_read_only`（透传 AttachedSession 错误）。
- SSE：沿用 `session.subscribe`；`activeToolEvents` 不存在时已有可选链兜底。

## 2. lane 表

| lane | 角色 | 文件边界 | gate |
|---|---|---|---|
| B1 | worker | `pi-hub/src/{session-owner.mjs,attached-session.mjs,registry.mjs,session-lock.mjs,server.mjs,config.mjs}`、`pi-hub/test/{owner-attach.mjs,lock-per-turn.mjs,smoke.mjs}`、`pi-hub/README.md`、`pi-hub/CHANGELOG.md`、`pi-hub/.pi/plans/owner-attach/{gate.sh,REPORT.md}` | `bash .pi/plans/owner-attach/gate.sh --lane all`=0 |
| B2 | verifier | `.pi/plans/owner-attach/DEVICE-VERIFY.md`、`/tmp/pi-hub-owner-attach/**` | 临时 hub 实例 + 外部 pi writer 的 presence/`/proc/<pid>/cwd`/SSE/mailbox 读数 |

B1 独立；B2 在 B1 后，且**不重启**用户现有 hub（用 `PI_HUB_PORT=<空闲> PI_HUB_HOST=127.0.0.1` 临时实例）。

## 3. 验收（B2）

1. 造一个会话文件 S，外部起 `pi --mode rpc --session-id <id>`（A lane 插件写 owner 指针），等指针出现。
2. 临时 hub 实例 `POST /v1/sessions`（同 id）→ 断言 `mode:"attached"`、presence 的 `sessionId` 与 `/proc/<ownerPid>/cwd` 指向外部 writer，且没有第二个 writer（不用 `pgrep`）。
3. `POST /prompt` → 202 + `inbox/<ownerPid>/*.json` 落盘；外部 pi（装 pi-mailbox）以 steer 收到。
4. 外部 pi 退出 → 下一次 `POST /prompt` 走 spawn（新建子进程的 owner 指针 pid 变化 + 其 `/proc/<pid>/cwd` = 会话 cwd）或明确提示接管。
5. `node test/smoke.mjs`、`node test/lock-per-turn.mjs`、`node test/owner-attach.mjs` 全过。

## 4. 纪律

- 不碰 `~/pi-plugins`；不改 `pi-session-integrity`；零新依赖。
- 不 `systemctl --user restart pi-hub`（重启写进 README/CHANGELOG 即可）。
- 版本按仓里口径 bump；CHANGELOG 中文；不 commit。
