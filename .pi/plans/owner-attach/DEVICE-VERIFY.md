# DEVICE-VERIFY: owner-attach 真进程验收（lane B2） — 2026-12-07

> 对象：`pi-hub` 0.14.0（PLAN §1 契约 / REPORT 的 impl 面）。
> 方式：**不改源码**；用一次性 `pi --mode rpc --session-id` 当桌面 writer + 临时 hub 实例（`127.0.0.1:6791`，`PI_HUB_ATTACH=on`）实测。
> 证据目录 `/tmp/pi-hub-owner-attach/`（01–07 号文件 + hub/pi 日志）。用户现有 hub（pid 1579286 / `:6768` / 0.13.0）**未重启、未改**。
> 样本会话 `cf04d8bc-dcf1-41dc-a8bc-7cf92fbed5d3`，writer pid `2725461`，owner 指针 `ae250589bc79e30a997d6d2a5cbc968a.owner.json`；一次性 cwd `/tmp/pi-hub-owner-attach/<id>`。

## 1 矩阵

| # | 断言 | 读数 | 结论 |
|---|---|---|---|
| 1 | 外部 writer 起后 owner 指针出现且 `pid` = 外部 pi | `01-owner-pointer-pgrep.txt`：指针 `pid:2725461`、`startTime:5840392`、`mode:"owner"`、`updatedAt` 每 15 s 刷新；`/proc/2725461` 在 | PASS |
| 1b | `pgrep -fa 'pi --mode rpc.*<id>'` = 1 条 | **pattern 读数为 0**：本机 pi 1.8.0 启动后把 `argv[0]` 改写为 `pi`，`/proc/<pid>/cmdline` 只有 `pi` ⇒ 任何 `pi --mode rpc …` 的 cmdline 匹配都读不到。改用同一事实的三路证据：`mailbox/presence/2725461.json`（`sessionId` 命中）、`readlink /proc/<pid>/cwd` = 样本 cwd、hub 日志 `attach … owned by live pi pid 2725461` | PASS（口径改判，见 §2 Q1） |
| 2 | `POST /v1/sessions {cwd,id}` ⇒ `session.mode=="attached"`、`ownerPid`=外部 pid | `02-attached-session.txt`：`HTTP 201`，`"mode":"attached","ownerPid":2725461,"pid":2725461`；hub 日志两行 `attach … owned by live pi pid 2725461 (alive)` + `attach mode …` | PASS |
| 2b | hub **没有 spawn** pi | `02-*.txt`：session cwd 上的 `pi` 进程只有 `pid=2725461`；`presence` 里该 session 只有 `2725461.json`；hub 日志无 `spawn` 行（spawn 只出现在 §5 的第 5 步） | PASS |
| 2c | 只读投影可读 | 同上：snapshot 里 `sessionFile` 指向 jsonl、`firstUserText:"只回一个词：ready"`、`status:"idle"`、`ready:true`（`get_state` 从文件投影，未起子进程） | PASS |
| 3 | `POST /prompt` ⇒ **202** + `{mode:"attached",owner,forwarded:true}` | `03-prompt-202-mailbox.txt`：`HTTP 202`，body `{"mode":"attached","owner":2725461,"forwarded":true,"disposition":"attached"}` | PASS |
| 3b | `mailbox/inbox/<ownerPid>/*.json` 落盘且 `deliverAs=="steer"` | 同上：`inbox/2725461/1796652928276-mo992n.json`，`0600 107 B`，`{"text":"只回一个词：ok-attach","from":"pi-hub","ts":"…","deliverAs":"steer"}` | PASS |
| 4 | 外部 pi 真消费（mailbox） | `05-consume.txt`：`delivered.log` 落 `{"ts":"…14:15:30.400Z","pid":2725461,"from":"pi-hub","deliverAs":"steer","text":"只回一个词：ok-attach"}`；inbox 被清空（剩 0 件） | PASS |
| 4b | 会话 jsonl 增长 + 外部 pi 生成 assistant | `05-consume.txt`（含 POST-HOC NOTE）/ `pi-rpc.log`：jsonl `mtime 22:15:30.933` 晚于 prompt 202 的 `22:15:28.276`，`45188 → 46096 B`，尾行 `{"role":"assistant","content":[{"text":"ok-attach"}]}`；rpc 事件 `turn_end`/`agent_end`（model `ustc-dsf`，531 ms） | PASS |
| 4c | SSE 出现 `assistant_message`（无 token 流，整条粒度） | `04-sse-attach.log`：`seq:3 assistant_start` → `seq:4 assistant_message {"text":"ok-attach",…,"durationMs":531}` → `seq:5 turn_end` → `seq:6 settled`；无 `text_delta` 类增量帧（attach 边界符合 PLAN §1.3） | PASS |
| 5 | 杀外部 pi ⇒ 指针消失 + attach 退出 | `06-owner-gone.txt`：`kill -TERM 2725461` 后 **1 s** 指针文件消失（插件 shutdown 主动删），`/proc/2725461` 随后 gone；hub 日志 `attach owner gone … no-pointer` | PASS |
| 5b | 之后 `POST /prompt` 不再 202 attached ⇒ 走 spawn | `07-takeover-spawn.txt`：`HTTP 200 {"disposition":"started"}`（非 202）；hub 日志 `spawn pi --mode rpc --session-id cf04d8bc…`；新 writer `pid=2875904`（`presence/2875904.json` 命中同 session，`readlink cwd` 同目录） | PASS |
| 5c | 接管那轮真的落盘 | jsonl `46096 → 47118 B`，尾行 assistant `takeover`（`durationMs:3809`） | PASS |
| 6 | 回归 | `node test/smoke.mjs` → `SMOKE: OK`；`node test/lock-per-turn.mjs` → `5 pass, 0 fail`；`node test/owner-attach.mjs` → `OWNER-ATTACH: OK (29 passed)`；`bash .pi/plans/owner-attach/gate.sh --lane all` → 0 | PASS |

## 2 问题清单

- **Q1（判据不可测，PLAN §1/B1 口径）**：PLAN 与 LANE-B 都把「`pgrep -fa 'pi --mode rpc.*<id>'` 只有桌面那条」当验收读数，但本机 pi 1.8.0 启动即把 `argv` 改写成单字 `pi`（`/proc/2725461/cmdline` = `pi`），该 pattern 对**桌面与 hub 子进程都恒返回 0**（已在 findings-r1 按派单要求把 README/PLAN/gate 的口径改成 presence + `/proc/<pid>/cwd`）（第 2 步、第 5 步两次都读到 0，尽管第 5 步确实有 hub 子进程 2875904）。这条判据在本机没有判别力，不能作为「hub 没 spawn」的正证。
- **Q2（等价替代已落地，供 PLAN 改写）**：`mailbox/presence/<pid>.json` 里有 `sessionId`/`sessionFile`/`mode:"rpc"`/`busy`，且 `readlink /proc/<pid>/cwd` 能区分会话；两路合起来能唯一数出「谁在写这份会话」。本轮全部 pass 用的就是这套等效读数（01/02/07 号证据）。
- **Q3（attach 覆盖不到 0 消息会话）**：`pi --session-id <新 id>` 在没写过任何消息时**不建 jsonl**（实测目录空），此时 `findSession(id)` 查不到 ⇒ `POST /v1/sessions` 的 `entry=null` ⇒ `registry.open` 拿不到 `sessionFile` ⇒ 跳过 `readOwner` 直接 spawn。已在代码路径上确认（`src/server.mjs:1554` → `registry.mjs #create` 的 `opts.sessionFile && …`），未做真机复现（会额外起一个 writer，破坏验收样本）。⇒ 桌面刚开、一句话没说时手机打开同一 id 仍可能双写。
- **Q4（启动环境变量）**：派单里的 `PI_HUB_LISTEN=127.0.0.1` 不是 hub 认识的变量（`src/listen.mjs:148` 只读 `PI_HUB_HOST/PI_HUB_PORT`）。第一次起实例实测绑定 `0.0.0.0:6791`，改用 `PI_HUB_HOST=127.0.0.1` 后才只监听回环。本机回环/局域网都无裸露证据，属口径问题。
- **Q5（锁来源）**：临时实例 banner 是 `session lock: fallback`（`pi-session-lock` 已退役）。本轮 attach 的主源是 owner 指针，不依赖该锁；`lock-per-turn` 5 pass 说明 fallback 未回归。

## 3 P0/P1

- **P0：无。** 契约主链（判定 attach、不 spawn、202 转发、mailbox steer 真消费、SSE assistant_message、owner 死→接管）全部真进程 PASS，且第 6 步回归全绿。
- **P1-1（Q3）**：0 消息会话的 attach 缺口 ⇒ `POST /v1/sessions` 在 `entry=null` 时若同 id 有活 owner 指针却拿不到文件路径，无法判定。建议实现侧补：拿不到 `entry` 时先按 `id` 在 sessions 目录做一次「文件名含 id」的定位（或让客户端传 `sessionFile`），再决定 attach/spawn。
- **P1-2（Q1/Q2）**：PLAN §1/B1 与 gate 的 `pgrep -fa 'pi --mode rpc.*<id>'` 判据在本机恒 0，属**假读数风险**（既不能证明「有」，也不能证明「无」）。建议 gate/文档改成 `presence` + `/proc/<pid>/cwd` 口径，或至少注明本机 argv 改写。
- **P2（Q4）**：派单/文档里的 `PI_HUB_LISTEN` 应为 `PI_HUB_HOST`。

## 4 不改/风险

- **没改任何源码/测试**（本轮只写 `DEVICE-VERIFY.md` 与 `/tmp` 证据）。`REPORT.md` 的 B2 空白由本文件补齐，不改 B1 结论。
- 用户现有 hub（`pid 1579286`，`:6768`，0.13.0）全程未重启；本轮所有 curl 打到 `:6791` 临时实例。收尾时 `:6768` 仍 `ok:true`、`liveSessions:3`（与其自身基线一致，未受本轮影响）。
- **风险 A（低）**：attach 判活依赖 owner 指针 45 s TTL + 15 s 心跳；本轮 `kill -TERM` 是优雅退出（1 s 删指针）。**硬 kill -9 / 断电**场景下指针会残到 45 s 后，那之前手机写请求仍会 202 转发给死人（消息进 inbox 无人消费）。PLAN 已声明 TTL 语义，属已知边界，非本轮新发现。
- **风险 B（低）**：attach 无 token 流（整条消息粒度）已按契约；客户端若依赖增量帧会显得「没反应」，README 已写。
- **风险 C（中）**：Q3 的双写路径未真机复现，只在代码上成立；一旦用户「桌面刚开就问手机」会踩到。
- 一次性件清理：外部 pi（2725461、2875904 由临时 hub 托管）已停；临时 hub（pid 2776387）已 kill；样本会话 jsonl 与一次性 cwd 已删；无 commit、无 staged 变更。

## 5 证据

`/tmp/pi-hub-owner-attach/`（全部为真机原样输出）：

| 文件 | 内容 |
|---|---|
| `01-owner-pointer-pgrep.txt` | 第 1 步：owner 指针 JSON（pid 2725461）、`pgrep -fa 'pi --mode rpc.*<id>'` 读数 0、`/proc/2725461/cmdline` 改写实证、presence JSON |
| `02-attached-session.txt` | 第 2 步：`POST /v1/sessions` = `201` + `"mode":"attached","ownerPid":2725461`；hub 日志 `attach`/`attach mode`；session cwd 上的 pi 进程仅 2725461 |
| `03-prompt-202-mailbox.txt` | 第 3 步：`POST /prompt` = **202** + `{"mode":"attached","owner":2725461,"forwarded":true}`；`inbox/2725461/*.json`（0600、`deliverAs:"steer"`） |
| `04-sse-attach.log` | 第 4 步：SSE 原始帧 `assistant_start` / `assistant_message`（`text":"ok-attach"`）/ `turn_end` / `settled` |
| `05-consume.txt` | 第 4 步：`mailbox/logs/delivered.log` 命中该条、inbox 清空、jsonl 尺寸与 assistant 行；末尾 `POST-HOC NOTE` 解释「size_before 取晚了」并给出 mtime / 接管轮两路干净增长证据（原始读数未改写） |
| `06-owner-gone.txt` | 第 5 步：kill 后 1 s 指针消失、进程 gone |
| `07-takeover-spawn.txt` | 第 5 步：`POST /prompt` = `200 {"disposition":"started"}`、hub 日志 `spawn pi --mode rpc --session-id …`、新 writer pid 2875904 + presence 命中 |
| `hub-temp.log` | 临时实例全量日志（含 `attach` / `attach forward` / `attach owner gone` / `spawn` 时间线） |
| `session-id.txt` / `pi.pid` / `hub.pid` / `sse.pid` | 样本 id 与各 pid，便于复算 |
