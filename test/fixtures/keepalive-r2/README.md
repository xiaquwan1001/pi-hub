# keepalive-r2 跨仓夹具（hub 侧）

> 真源：`.pi/plans/session-keepalive-align-r2/DECISIONS-R2.md` Q1/Q4/Q5/Q6/Q10 + `.pi/plans/session-keepalive-align-r2/IMPL-PLAN.md` H-5。
> 消费方：`pi-hub-server/test/keepalive-crossrepo-fixtures.mjs`（表驱动，`manifest.json#cases`）。

## 形状来源

- 本目录样本按 **DECISIONS-R2 冻结形状**起草（2026-12-20）：
  - `waiting/by-session/<sid>.json`、`waiting/<pid>.json`：`{contractVersion:3, sessionId, entries:[{source,ref,since,deadline}]}`（pid 信封另带 `pid`/`procStart`）；`source` 新写方词表＝`mailbox|taskboard`，旧源 `subagent` 只作读侧容错回归样本。
  - `pending/<sid>/<id>.json`：`pi-mailbox` `--queue-if-offline` 落盘件 `{text,from,ts,id,deliverAs?,toSessionId?}`，`id` 采用 taskboard 通知 `taskboard:<taskId>:<attempt>:<event>:v<version>`。
  - `outbox/outbox-rows.json`：taskboard `notify_outbox` 行字段 + Q2 封存标记 `state:"sealed"`/`sealed_at`（`notify.deferred`）。
  - 跨样本一致：pending `ts` == waiting `since`，waiting `deadline` == `ts + 7d`（Q6 mailbox 口径），outbox `message_id` == waiting `ref`。
- **对齐状态（待 P-1/P-2 落地后）**：plugin 侧 P-1（by-session 双轨/null-deadline/prune/词表）与 P-2（`notify.deferred` 封存 outbox）尚未落地，本目录为冻结形状草案；plugin P-7 夹具落盘到
  `~/pi-plugins/.pi/plans/next-round-20261220/evidence/fixtures/keepalive-r2/**` 后：
  1. 逐文件对齐同份 JSON 并把新 sha256 写回 `manifest.json#samples`；
  2. `node test/keepalive-crossrepo-fixtures.mjs` 会自动比对 plugin 目录中同路径文件的 sha256（当前目录不存在时打印 SKIP，不阻断）。

## 时间锚点

样本文件里的 ISO 时间固定锚在 `manifest.json#anchor`（`2026-12-20T12:00:00.000Z`），保证文件内容与 sha256 稳定。
`test/keepalive-crossrepo-fixtures.mjs` 在加载时按 `now - anchor` 平移所有时间戳（含 `since`/`deadline`/`timerDueAts`），
让「有效 waiting / 过期 / deadline=null 30min 兜底 / timer stale」在任意运行日期语义一致（Registry 内部用真实 `Date.now()`）。

## 样本清单

| 样本 | 用途 |
|---|---|
| `waiting/by-session/sess-wait-valid.json` | 正样本：mailbox waiting（deadline=queuedAt+7d），与 pending/outbox/stdout 同 id |
| `waiting/by-session/sess-subagent-legacy.json` | 旧源 `subagent` 读侧仍接受（Q6 回归） |
| `waiting/by-session/sess-keepalive-stale.json` | D1：`keepAlive=true` + stale waiting 永久豁免 |
| `waiting/by-session/sess-mixed.json` | 一条过期 + 一条有效：只按有效条目判活（`expectWakeCount=1`） |
| `waiting/by-session/sess-null-within-grace.json` | `deadline=null` 且 `since` 10min（<30min）仍有效 |
| `waiting/by-session/sess-future-timer.json` | D1：未来 timer + stale waiting 仍豁免 |
| `waiting/by-session/sess-stale-deadline.json` | 过期 deadline ⇒ stale 可回收 |
| `waiting/by-session/sess-null-stale.json` | `deadline=null` 且 `since` 35min（>30min）⇒ stale 可回收 |
| `waiting/by-session/sess-timer-stale.json` | 全部 timer 逾期（>5min）⇒ stale parked 可回收 |
| `waiting/by-session/bad-json.json` | 坏 JSON ⇒ fail-open |
| `waiting/by-session/bad-missing-source.json` | 缺 `source` 条目丢弃 ⇒ fail-open |
| `waiting/by-session/bad-missing-ref.json` | 缺 `ref` 条目丢弃 ⇒ fail-open |
| `waiting/by-session/bad-identity.json` | `sessionId` 不符 ⇒ 整封包不归属本会话 ⇒ fail-open |
| `waiting/by-session/sess-bad-waiting-flag.json` | H3：`waiting:true` + `entries:[]` 只看条目 ⇒ fail-open 可回收 |
| `waiting/by-session/sess-off.json` | 显式 off：30s 内保留 / 超过 30s 回收 |
| `waiting/424242.json` | 在线 pid 投影正样本（taskboard waiting） |
| `waiting/999001.json` | pid 身份不符（`procStart` 不匹配）⇒ fail-open |
| `pending/sess-wait-valid/<id>.json` | 离线队列正样本（与 waiting ref 同 id） |
| `pending/sess-wait-valid/bad-json.json` | 坏 JSON pending 件（drain 跳过、GC 7d 清） |
| `pending/queued-mailbox-send-stdout.txt` | `mailbox-send --queue-if-offline` 成功 stdout 样本 |
| `outbox/outbox-rows.json` | taskboard outbox `notify.deferred` 封存行 |
