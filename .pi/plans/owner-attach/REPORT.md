# REPORT: owner-attach（hub attach 模式） — 2026-12-07

> 结论：PLAN §1 契约**逐条满足**；impl/attach 两条 gate 全绿；B2 真机验收**未做**（见末节）。

## 改动文件（本 lane）

- 新增 `src/session-owner.mjs`（只读主人指针 + `sendMailboxMessage`）、`src/attached-session.mjs`（只读跟随会话）、`test/owner-attach.mjs`（29 断言）、`.pi/plans/owner-attach/{PLAN.md,gate.sh,REPORT.md}`。
- 改 `src/registry.mjs`（§1.2 attach 判定）、`src/session-lock.mjs`（§1.4 peek/claim 先查指针）、`src/server.mjs`（§1.5 202/409）、`src/pi-session.mjs`（turn_end 仅增 `durationMs`）、`README.md`、`CHANGELOG.md`、`package.json`（0.14.0）。
- 收尾复核补一刀：`test/session-lock-compat.mjs` 的 `core-only-layout` 最小运行面加拷 `session-owner.mjs`
  （`session-lock.mjs` 新增静态 import，旧夹具没拷它 ⇒ hub-gaps `S[plugindeps]` 红；补拷后 6 pass / 0 fail）。

## §1 逐条对照（代码 + 测试证据）

| 契约 | 实现 | 证据 |
|---|---|---|
| 1.1 指针路径/判活（pid>0 + /proc + stat#22 startTime + updatedAt ≤45s；self 视为活；坏指针 fail-open） | `session-owner.mjs` `readOwner/pidAlive/OWNER_TTL_MS` | 判活矩阵 8 条（no-pointer/活/pid-gone/starttime-mismatch/stale-heartbeat/updatedAt 缺失/bad-json/self） |
| 1.1 信箱 root 四选一 + 原子 tmp+rename 0600 + 字段 `{text,from,ts,deliverAs?}` | `mailboxRoot/sendMailboxMessage` | `prompt → inbox/<ownerPid>/*.json（0600、deliverAs=steer）`、`原子写不留 tmp` |
| 1.2 活 owner 且非本进程 ⇒ AttachedSession，否则 LiveSession；`PI_HUB_ATTACH=off` 关分支 | `registry.mjs #create/attachEnabled` | `活主人+别的 pid ⇒ attached（spawned=[]）`、`死指针 ⇒ spawn`、`off ⇒ spawn`、`self ⇒ spawn` |
| 1.3 同形接口；只读投影；prompt/steer/follow_up → 信箱；其余写命令 409 attached_read_only | `attached-session.mjs` | `get_state`/`get_session_stats`/`get_messages`/`get_entries`（空集）/thinking levels；`follow_up→followUp`、`steer→steer`；8 个写命令 409；`send()` 也 409 |
| 1.3 tail：500ms、(ino,size) 增量、只吃完整行；assistant→start/message/turn_end，toolCall/toolResult→tool_start/tool_end；**不发 user_message**；增长 running、1.2s 静默 settled | `#tick/#emitRecord` | `tail：追加一条 assistant 行 …`，断言 `user_message` 计数 = 0、`tool_start.id=tc1`、`tool_end.preview=/tmp`、`durationMs=88` |
| 1.3 owner 掉线：复查指针 → settled + `stop("owner_gone")`，registry 移除 | `#tick` 开头 readOwner | `tail：owner 掉线 ⇒ settled + stop(owner_gone)，registry 里被移除` |
| 1.4 peek/claim 先查指针；活 owner 且 `pid !== writerPid && pid !== process.pid` ⇒ live/conflict；fallback 保留 | `session-lock.mjs ownerHolder` | `活主人 → peek{state:live,source:integrity} / claim{ok:false,state:conflict}`；`writerPid=主人 pid 不算冲突`；`死指针透传原实现` |
| 1.5 `/prompt` 202 + `/follow-up` 202 + `/steer` 200；其余写接口自然 409 | `server.mjs` 三处 attached 分支 | gate I3 + README 契约表；`images` 走 `AttachedSession.#forward` 抛 409（单测覆盖） |

B1 可验收项：attach 不 spawn（单测 `spawned=[]`）⇒ presence（`sessionId`）+ `/proc/<pid>/cwd` 两路证明唯一 writer（不用 `pgrep`：pi 1.8 改写 argv，恒 0 假读数）。

## 测试 / gate 数字（全部 0 退出，除注明的 verify lane）

- `bash .pi/plans/owner-attach/gate.sh --lane impl` → 0（I1–I5 全 PASS）
- `bash .pi/plans/owner-attach/gate.sh --lane attach` → 0（owner-attach 29 passed / lock-per-turn 5 pass / smoke OK / syntax 90-90 / README）
- `bash .pi/plans/owner-attach/gate.sh --lane verify` → **1**：V1 缺 `DEVICE-VERIFY.md`、V2 证据 0/3（B2 未做，见下）
- `bash .pi/plans/owner-attach/gate.sh --lane all` → 1 = 仅上面 V1/V2 两条；impl+attach 部分全绿
- `bash .pi/plans/hub-gaps/gate.sh --all` → 0（fails=0 skips=0；含 `session-lock-compat` 6 pass）
- `node test/owner-attach.mjs` → `OWNER-ATTACH: OK (29 passed)`

## 坏样本自证（证明测试不是恒绿）

`test/owner-attach.mjs` 末段把 `src/` 整份拷到临时目录，跑基线 probe（必须 `ATTACHED`），再把
`session-owner.mjs` 的 `alive: true` 改成 `false` 重跑 ⇒ probe 必须非 0 且打印 `NOT ATTACHED`，随后还原。
两条都 PASS；mutate 前后文本断言不等（锚点漂了会直接报「没改到任何一行」）。

## 未做与原因

- **B2 真机验收未做**（PLAN §3）：需外部 `pi --mode rpc --session-id` + 临时 hub 实例（`PI_HUB_PORT=<空闲> PI_HUB_HOST=127.0.0.1`）
  实测 presence/`/proc/<pid>/cwd`/SSE/`inbox/<pid>/*.json`，是另一条 lane（verifier）。本 lane 按纪律不重启现有 hub、不碰真机长跑；
  因此 `DEVICE-VERIFY.md` 与 `/tmp/pi-hub-owner-attach/` 证据为空 ⇒ `verify` lane 故意红，`--lane all` 暂为 1。
- 未 commit（派单纪律）；未改 `~/pi-plugins`、未改 `pi-session-integrity`。
