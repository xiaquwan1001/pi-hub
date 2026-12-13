# 协议版本兼容矩阵

> 机检：`node test/protocol.mjs`（在 `pi-hub/` 下跑）。它读本表里当前 `protocolVersion` 那一行，
> 与 ① 契约 `protocol/endpoints.json` 的 `protocolVersion`、② `pi-hub/package.json` 的 `version`、
> ③ `web/package.json` 的 `version`、④ `pi-hub-android/app/build.gradle.kts` 的 `versionName`
> 逐个比对；任一处读不到/对不上就红（安卓源码缺席时该列 SKIP 并打印，不算通过）。
> 所以**发版必须同批更新本表**（版本号改了表不改，门会红）。

## 矩阵

| protocolVersion | 服务端 pi-hub | 网页 pi-hub-web | 安卓 versionName |
|---|---|---|---|
| 1 | 0.38.2 | 0.38.2 | 0.28.1 |

- 一列一仓一产品版本号；同一行 = 同一代协议下「这三份实现互为兼容」的发布组合。
- `protocolVersion` 只描述**线缆形状**（端点/事件/错误码的字段集合），与产品版本号是两件事。
- 新增一行只在 `protocolVersion` 真的递增时发生（当前还没有第 2 行）。

## 为什么只有一行 / 什么算破坏

`protocolVersion = 1` 至今没变过，因为这一轮（decouple-r1/r2/r3）的所有改动都在「只增字段」范围内：

- **只增字段不算破坏**：响应/帧里多出来的键，老客户端按未知键忽略即可（例如 `lineage`、
  `failureReason`、`turn_end.durationMs`、`assistant_message.usage`、`compaction_end.estimatedTokensAfter`）。
  契约里 `connection` 段、`events[].clients`、`errors[].clients` 的增量同理。
- **只增枚举值不算破坏**：新增 SSE 事件 `type`（如 `gap`/`heartbeat`/`thinking_level`）或新增错误码，
  老客户端落到「未知类型」分支忽略/通用兜底，不崩。
- **新增端点不算破坏**：老客户端不调它就不受影响。
- 以下才算破坏，必须让 `protocolVersion` +1 并在本表加行：
  删/改端点路径或方法、删/改事件 `type`、删/改错误码 `code`、改帧的必要字段语义（如 `seq` 不再单调、
  `live` 不再是边界帧）、改 `connection` 里已发布的数值语义（心跳/静默/退避窗口）。

## 三端如何声明自己认哪一代

| 面 | 声明位置 | 机检 |
|---|---|---|
| 契约 | `protocol/endpoints.json` 的 `protocolVersion` | `scripts/check-protocol.mjs`（↔ `src/protocol.mjs` 常量） |
| 服务端 | `GET /v1/health` 回 `protocolVersion`（源码常量 `src/protocol.mjs`） | `scripts/check-protocol.mjs`、`test/protocol.mjs` |
| 网页 | `web/protocol.generated.js` 的 `PROTOCOL_VERSION`（生成物）+ `web/package.json#piHub.protocolVersion` | `node protocol/bin/gen.mjs --check`、`test/web-build.mjs` |
| 安卓 | `app/src/main/java/dev/pi/hub/ProtocolGenerated.kt` 的 `VERSION`（生成物）+ `pi-hub-android/protocol.lock.json` | `node protocol/bin/gen.mjs --check` |

客户端拿 `/v1/health.protocolVersion` 判断「对面这支 hub 认不认我这批字段/事件」，**不要**用产品版本号判断。

## 兼容性靠什么兜住

- 契约 `errors[].status` / `events[].status`：`stable` 对外、`legacy` 保留一个发布周期、`internal` 仅运维面。
- 夹具：`protocol/fixtures/**` 里每条事件/错误码都有真实形状样本，三端单测直接喂它（覆盖与归属由
  `node protocol/fixtures.test.mjs` 机检；安卓侧快照 `app/src/test/resources/protocol-fixtures.json` 由
  `scripts/gen-protocol.mjs` 生成）。
- 生成物：`web/protocol.generated.js`、`ProtocolGenerated.kt` 由契约派生，`node protocol/bin/gen.mjs --check`
  三件产物 + 两份 `protocol.lock.json` 逐字节比对（0=同步 / 1=漂移 / 77=安卓仓缺席，不是通过）。
  生成器住在契约包里（`pi-hub-protocol/gen`），hub 的 `scripts/gen-protocol.mjs` 只剩转发壳。

## 独立版本化包与破坏性变更机检（decouple-r4）

- **契约包**：`protocol/` 是独立包 `pi-hub-protocol@1.x`（`endpoints.json` + `index.mjs` + `fixtures/**`
  + 生成器/`diff` 两个 bin）。`tag v*` 的 CI 会 `npm pack ./protocol` 并附 Release；npm 发布人工 `npm-pub`。
  服务端运行时**不读**它（`src/protocol.mjs` 是常量副本，靠本文件前面的门对齐），所以「包独立」不改运行形态。
- **取数来源**：`scripts/check-protocol.mjs` 的契约解析是**包优先、目录回落**，并打印
  `source=package|dir`——装了包却还在验目录，属于口径事故，必须一眼看出来。
- **客户端 vendoring**：两客户端各有一份 `protocol.lock.json`（`packageVersion` / `protocolVersion` /
  `contractSha256`）。升级 = 重跑 `node protocol/bin/gen.mjs --write`，lock 与产物一起进 diff。
- **破坏性变更门**：`node protocol/bin/diff.mjs <old.json> <new.json>` 按本文件口径判
  `additive`（0）/ `breaking`（1，含「有破坏但 `protocolVersion` 没 +1」）/ `unknown`（2）；
  `node scripts/check-protocol-diff.mjs` 把 old 取成上一 `v*` tag 里的契约（`git show <tag>:...`），
  CI 的 test job 每次跑（没有 tag ⇒ 77，不是通过）。
  所以「改了契约忘了升版本 / 加矩阵行」在 PR 就红；矩阵行本身仍由 `test/protocol.mjs` 钉住。
