# 协议版本兼容矩阵

> 机检（单一兼容门）：`node pi-hub-server/scripts/check-compat.mjs`（C1..C10，带 `--selftest` 阴控；
> 两锁按四字段集合 + 生成器期望 lock 逐字节核对，web/安卓生成物与夹具快照整文件逐字节核对，不只看头部；
> 默认仍读旧 `app/` 路径，`--protocol-verifier` 显式改核 `protocol-verifier/` 新路径且锁仍在仓根）。
> 它一次核完整张矩阵：契约 `packages/protocol/endpoints.json` ↔ 协议元数据（private `package.json`）↔ 仓内 `packages/web`
> 的 `piHub`/生成物/lock ↔ `pi-hub-android` 的生成物/lock ↔ `pi-hub-server`（内置协议/无独立依赖/内置 web/`PROTOCOL_VERSION`）；
> 任一处读不到/对不上就红（某个仓整体缺席 ⇒ 相关行 SKIP、整体 rc=77，**SKIP 不是通过**）。
> `node pi-hub-server/test/protocol.mjs` 另读本表当前 `protocolVersion` 那一行，与 ① 契约
> `packages/protocol/endpoints.json` 的 `protocolVersion`、② `pi-hub-server/package.json` 的 `version`、
> ③ `packages/web/package.json` 的 `version`、④ `pi-hub-android/app/build.gradle.kts` 的 `versionName`
> 逐个比对。**发版必须同批更新本表**（版本号改了表不改，门会红）。

## 矩阵

| protocolVersion | 服务端 pi-hub-server | 网页 pi-hub-web（packages/web） | 安卓 versionName |
|---|---|---|---|
| 1 | 0.93.13 | 0.93.13 | 0.67.0 |

- 一列一仓一产品版本号；同一行 = 同一代协议下「这三份实现互为兼容」的发布组合。
- **同仓同版本号发布**：`packages/web` 与 `pi-hub-server` 同仓、同一个版本号一起发布（C6 逐字对齐）；所以即使只改
  `packages/web`（不动服务端代码）也必须同步 bump `pi-hub-server` 的 `version`（连同 `packages/web/package.json` 与两处 CHANGELOG），
  否则 `check-compat` C6 必红。
- `protocolVersion` 只描述**线缆形状**（端点/事件/错误码/字段 schema），与产品版本号是两件事。
- 新增一行只在 `protocolVersion` 真的递增时发生（当前还没有第 2 行）。
- 发布形态：npm 单包 `pi-hub-server`（内置 `packages/web/dist` 与 `packages/protocol/`，运行期无 npm 依赖）+ 安卓 GitHub Release（签名 APK）；旧独立 web / protocol 仓只读归档、npm 旧包待 deprecate。

## 为什么只有一行 / 什么算破坏

`protocolVersion = 1` 至今没变过，因为此前所有改动都在「只增字段」范围内：

- **只增字段不算破坏**：响应/帧里多出来的键，老客户端按未知键忽略即可（例如 `lineage`、
  `failureReason`、`turn_end.durationMs`、`assistant_message.usage`、`compaction_end.estimatedTokensAfter`）。
  契约里 `connection` 段、`events[].clients`、`errors[].clients`、字段 schema 新增路径同理。
- **只增枚举值不算破坏**：新增 SSE 事件 `type`（如 `gap`/`heartbeat`/`thinking_level`）或新增错误码，
  老客户端落到「未知类型」分支忽略/通用兜底，不崩。
- **新增端点不算破坏**：老客户端不调它就不受影响。
- 以下才算破坏，必须让 `protocolVersion` +1 并在本表加行：
  删/改端点路径或方法、删/改事件 `type`、删/改错误码 `code`、改/删已有字段 schema（类型/required/nullable）、
  改帧的必要字段语义（如 `seq` 不再单调、`live` 不再是边界帧）、改 `connection` 里已发布的数值语义（心跳/静默/退避窗口）。

## 四端如何声明自己认哪一代（check-compat C1..C10）

| 面 | 声明位置 | 机检 |
|---|---|---|
| 契约 | `packages/protocol/endpoints.json` 的 `protocolVersion`（当前 1；95 端点 / 40 事件 / 150 错误码） | `check-compat` C1；`pi-hub-server/scripts/check-protocol.mjs`（↔ `src/protocol.mjs` 常量） |
| 协议元数据 | `packages/protocol/package.json`（private，`name="@pi-hub/protocol"`）/ `version` | `check-compat` C2；`node packages/protocol/bin/gen.mjs --check` |
| 服务端 | 内置 `packages/protocol/`（`dependencies` 不得再声明独立协议依赖）+ `src/protocol.mjs` 的 `PROTOCOL_VERSION` + `GET /v1/health.protocolVersion` | `check-compat` C9/C10；`check-protocol.mjs`；`test/protocol.mjs` |
| 网页 | `packages/web/protocol.generated.js` 的 `PROTOCOL_VERSION`（生成物）+ `packages/web/package.json#piHub.protocolVersion` 与 `serverMin` + `packages/web/protocol.lock.json`（四字段 + 逐字节内容） | `check-compat` C3/C4/C5（含整文件/锁内容逐字节）；`node packages/protocol/bin/gen.mjs --check`（经 `scripts/gen-protocol.mjs` 补仓内落点）；`test/protocol.mjs`；`test/web-build.mjs` |
| 服务端 ↔ 网页 | server `package.json#files` 含 `packages/web/dist`（与 `packages/protocol`）、`dependencies` 不得声明独立网页/协议包、仓内 `packages/web` 元数据/lock/生成物齐全且版本对齐 | `check-compat` C6/C9 |
| 安卓 | `app/src/main/java/dev/pi/hub/ProtocolGenerated.kt` + `app/src/test/resources/protocol-fixtures.json`（旧默认路径）+ `pi-hub-android/protocol.lock.json`（锁保持原位）；A4 新增显式 `protocol-verifier/` 新落点（`src/main/kotlin/dev/pi/hub/`、`src/test/resources/`） | `check-compat` C7/C8（四字段 + 锁/生成物/夹具逐字节；`--protocol-verifier` 核新路径）；`node packages/protocol/bin/gen.mjs --check`（`--protocol-verifier` 写/核新路径，两锁原位）；`test/protocol.mjs --protocol-verifier`；`node pi-hub-android/scripts/protocol-check.mjs`（`--protocol-verifier` 显式新模式） |

- `serverMin`（web 的 `piHub.serverMin`）是「这份 web 要求的最低服务端版本」（旧 hub 缺端点的兜底声明），
  必须 ≤ 服务端当前版本；web 已并入 server，发布时同仓对齐（C6）。
- **运行期零 npm 依赖**（T6 / D5）：协议已并入 `packages/protocol/`，`package.json#dependencies` 清空，不再锁任何版本（本仓不保留 `package-lock.json`；CI 用 `npm install` 装 devDependencies 跑测试）。`check-compat` C9 核「协议目录在仓内 `packages/protocol/` 且不得重新声明独立协议依赖」；跨版本产物同源由 `check-protocol.mjs`、`gen.mjs --check` 与各 `protocol.lock.json` 兜底。协议与 web 随 server 同仓同版提交，发布只有 `pi-hub-server` 单包。
- 客户端拿 `/v1/health.protocolVersion` 判断「对面这支 hub 认不认我这批字段/事件」，**不要**用产品版本号判断。

## 兼容性靠什么兜住

- 契约 `errors[].status` / `events[].status`：`stable` 对外、`legacy` 保留一个发布周期、`internal` 仅运维面。
- 夹具：`packages/protocol/fixtures/**` 里每条事件/错误码/声明了字段面的端点都有真实形状样本，三端单测直接喂它
  （覆盖与归属由 `node packages/protocol/fixtures.test.mjs` 机检；安卓侧快照
  `app/src/test/resources/protocol-fixtures.json` 由生成器写出）。
- 生成物：`packages/web/protocol.generated.js`、`pi-hub-android/.../ProtocolGenerated.kt` + 夹具快照由契约派生，
  `node packages/protocol/bin/gen.mjs --check` 把三件产物 + 两份 `protocol.lock.json` 逐字节比对；
  A4 并行承接用 `--protocol-verifier` 把同一契约的新旧 KT/夹具逐字节比对、锁仍留仓根（默认旧路径不变，未切换读者）
  （0=同步 / 1=漂移 / 77=侧仓缺席，不是通过）。生成器在 `packages/protocol/bin/gen.mjs`，
  服务端 `scripts/gen-protocol.mjs` 是仓内转发壳。

## 内置协议与破坏性变更机检

- **单包**：只发布 `pi-hub-server@0.x`（运行时 + `packages/web/dist` + `packages/protocol/`）；`packages/protocol/package.json`
  是 private 元数据（`name="@pi-hub/protocol"`、version 供生成器/lock 对拍），**不再有独立 npm 协议包**；旧独立 web/protocol 仓
  仓只读归档、npm 包 deprecate 待人工。服务端运行时**不读**契约 JSON（`src/protocol.mjs` 是常量副本，靠本文件的兼容门对齐）。
- **取数来源**：`pi-hub-server/scripts/check-protocol.mjs` 的契约解析是仓内 `packages/protocol/endpoints.json`
  （`--contract` 显式覆盖），并打印 `source=flag|dir`；不再读 node_modules 里的旧独立包。
- **客户端 vendoring**：`packages/web` 与 `pi-hub-android` 各有一份 `protocol.lock.json`
  （`package` / `packageVersion` / `protocolVersion` / `contractSha256`；`package` = `"@pi-hub/protocol"` 作中性契约谱系标识）。
  升级 = 重跑 `node packages/protocol/bin/gen.mjs --write`，lock 与产物一起进 diff。
- **A4 并行承接（仅新增显式路径，未切换读者）**：`gen.mjs --write --protocol-verifier` 只把 KT/夹具写入
  `pi-hub-android/protocol-verifier/src/{main/kotlin/dev/pi/hub/ProtocolGenerated.kt,test/resources/protocol-fixtures.json}`，
  两锁仍在原位（安卓根 `protocol.lock.json`）；同一契约新旧 KT/夹具与 Web 产物逐字节一致。
  `check-compat.mjs --protocol-verifier`、`pi-hub-android/scripts/protocol-check.mjs --protocol-verifier`、
  `test/protocol.mjs --protocol-verifier` 显式核新路径；缺件、错锁、正文漂移在对应检查红（各自 `--selftest` 有可复跑反例）。
- **破坏性变更门**：`node packages/protocol/bin/diff.mjs <old.json> <new.json>` 按本文件口径判
  `additive`（0）/ `breaking`（1，含「有破坏但 `protocolVersion` 没 +1」）/ `unknown`（2）；
  `node pi-hub-server/scripts/check-protocol-diff.mjs` 取本仓最近一个**含契约**的发布 tag 里的契约
  （优先 `packages/protocol/endpoints.json`，过渡期回退旧 `protocol/endpoints.json`；`git show <tag>:...`），
  CI 的 test job 每次跑（没有可用 tag ⇒ 77，不是通过）。
- **发布形态门**：`node pi-hub-server/scripts/check-pack-install.mjs`（R1 包形状含 `packages/web/dist` 且不含旧
  `web/`/`protocol/` / R2 默认形态 health 200 + 静态面 200 / R3 `PI_HUB_WEB_ROOT=<dist>` 静态面 200 /
  R4 `PI_HUB_WEB=off` 纯 API 404；带 `--selftest`）证明 `pi-hub-server`（自带 web/协议）与安卓 Release
  不依赖旧单仓布局即可发布。
