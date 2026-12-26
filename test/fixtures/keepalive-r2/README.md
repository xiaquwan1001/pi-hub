# keepalive-r2 跨仓夹具（hub 侧 H-5 ↔ plugin 侧 P-7 同份样本）

> 真源：`docs/archive/session-keepalive-align-r2/DECISIONS-R2.md` Q1/Q4/Q5/Q6/Q10 + `IMPL-PLAN.md` H-5。
> 消费方：hub `pi-hub-server/test/keepalive-crossrepo-fixtures.mjs`（表驱动，`manifest.json#cases`）；
> plugin 侧真源：`~/pi-plugins/pi-auto-core/test/fixtures/keepalive-r2/`（`fixtures.test.mjs` 消费）。

## 对齐状态（2026-12-21 已对齐）

- **镜像集（19 文件逐字节同份）**：`manifest.json#mirrorForH5` 与 plugin manifest 同名清单完全一致；
  全部 19 文件由 plugin 夹具原样复制，sha256 与 plugin `manifest.json#sha256` 逐一相同
  （`keepalive-crossrepo-fixtures.mjs` 自动探测 plugin 目录并断言 `19/19 mirror files identical`，不再 SKIP）：
  - `waiting/by-session/{sess-fixture-1,sess-null-deadline-valid,sess-stale-null-deadline,sess-bad-expired,sess-bad-json,sess-bad-missing-source,sess-bad-missing-ref,sess-bad-session-mismatch}.json`
  - `waiting/{424242,424243,424244}.json`
  - `pending/sess-fixture-1/{msg-1,msg-bad-json,msg-dup,msg-dup-copy}.json`
  - `outbox/{row,row-sealed}.json`
  - `mailbox-send/{queued,online}.stdout.txt`
- **hub 独有用例样本（8 文件，用于 H-1 判活/回收优先级回归，不属镜像集）**：
  `waiting/by-session/{sess-keepalive-stale,sess-future-timer,sess-mixed,sess-timer-stale,sess-off,sess-bad-waiting-flag,sess-subagent-legacy}.json`、`waiting/999001.json`。
  这些覆盖 keepAlive 永久豁免、未来 timer 短路、混合过期/有效、显式 off 30s 阈值、H3 `waiting:true+entries:[]` fail-open、旧源 `subagent` 读侧容错、pid `procStart` 身份不符。
- `manifest.json#samples` 记录全部 27 个样本 sha256；`#cases` 共 20 行，每行期望 `{parked,liveness,reap,waiting,expectWakeCount}`。

## 形状来源

- 按 **DECISIONS-R2 冻结形状**（以 plugin P-1/P-2/P-3 已实现格式为准）：
  - `waiting/by-session/<sid>.json`、`waiting/<pid>.json`：`{contractVersion:3, sessionId, entries:[{source,ref,since,deadline}]}`（pid 信封另带 `pid`/`procStart`）；`source` 新写方词表＝`mailbox|taskboard`，旧源 `subagent` 只作 hub 读侧容错回归样本（plugin 侧已拒绝）。
  - `pending/<sid>/<id>.json`：`pi-mailbox --queue-if-offline` 落盘件 `{text,from,ts,id,deliverAs,toSessionId}`；`msg-dup.json`/`msg-dup-copy.json` 同 `(sessionId,id)` 重复样本。
  - `outbox/row.json`：`notify_outbox` 行（`message_id=taskboard:task-1:1:done:v2`，退避 15s，deadline 30min）；
    `outbox/row-sealed.json`：`notify.deferred` 封存行（`next_retry_at="9999-12-31T23:59:59.999Z"` 哨兵、`last_error="sealed:deferred"`、`attempts=2`）。
  - `mailbox-send/queued.stdout.txt`：`queued id=msg-1 session=sess-fixture-1 file=.../pending/sess-fixture-1/msg-1.json`；`online.stdout.txt`：无 `queued` 行的在线回执负样本。
- 跨样本一致：waiting `sess-fixture-1` 的 `mailbox/msg-1` ↔ `pending/sess-fixture-1/msg-1.json`（`id`/`since=ts`/`deadline=ts+7d`）↔ queued stdout；`taskboard/task-1` ↔ `outbox/row.json#task_id` 且 `target_value=sess-fixture-1`。

## 时间锚点

样本文件 ISO 时间固定锚在 `manifest.json#anchor`（`2026-12-20T12:00:00.000Z`，与 plugin `fixedNow` 同值）保证 hash 稳定。
`test/keepalive-crossrepo-fixtures.mjs` 加载时按 `now - anchor` 平移所有时间戳（含 `since`/`deadline`/`timerDueAts`），
让「有效 waiting / 过期 / deadline=null 30min 兜底 / timer stale」在任意运行日期语义一致（Registry 内部用真实 `Date.now()`）。

## 同份校验与变更规则

- 脚本自动探测 plugin 夹具目录：env `PI_HUB_KEEPALIVE_PLUGIN_FIXTURES` → `~/pi-plugins/pi-auto-core/test/fixtures/keepalive-r2`
  → 旧路径 `~/pi-plugins/.pi/plans/next-round-20261220/evidence/fixtures/keepalive-r2`（不存在 manifest 时回退）。
- 任一镜像文件或 plugin `manifest.json#sha256` 变动必须同步两仓并重算 `manifest.json`（sha256 + mirrorForH5），否则双方 hash 对拍红。
