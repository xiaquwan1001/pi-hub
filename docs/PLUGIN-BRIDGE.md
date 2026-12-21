# PLUGIN-BRIDGE —— hub ↔ plugin 桥接面（2026-12-18）

**口径**：hub 与 `~/pi-plugins` 的插件之间只有两类接缝：① hub **消费**插件发布的契约子路径（真源在插件侧，hub 不复制）；
② 插件（及外部脚本）**消费** hub 的 HTTP 面。本文列出这两类接缝的现状、插件侧 2026-12-18 重构/废置批对本桥接面的影响，以及未决待对接项。
机器检查：`node test/plugin-core-api.mjs`、`node test/pi-auto-contract.mjs`、`node test/auto-waiting.mjs`、`node ~/pi-plugins/tests/contracts/contract-check.mjs`（插件仓级契约门；历史路径 `pi-mailbox/bin/contract-check.mjs` 已随 0.14.0 移出，gate 脚本只保留兼容回退；均在 `bash scripts/gate.sh --fast` 里）。

## 1. 依赖与精确 pin

`pi-hub-server/package.json` 的 `dependencies`（5 个纯 JS 包，前两者是解耦发布包，后三者是插件侧协议真源）：

| 包 | 声明 | 装上的版本 | hub 消费的子路径 | 真源内容（hub 不复制） |
|---|---|---|---|---|
| `pi-mailbox` | `0.14.0` | 0.14.0 | `pi-mailbox/contract` | 信箱根解析（`PI_MAILBOX_DIR` > …、`~` 展开）、投递件字段表、原子写 |
| `pi-session-integrity` | `0.10.1` | 0.10.1 | `pi-session-integrity/core` | owner 指针协议：状态目录名、key 算法、TTL（45 s）、字段表、`/proc` 判活、临界区锁 |
| `pi-auto-unattended` | `7.4.0` | 7.4.0 | `pi-auto-unattended/contract` | 判活视图 `describeSession`/`sessionParked`、auto 状态件形状（`session-<pid>.json` / `timers` / `bg`） |
| `pi-hub-protocol` | `^1.13.0` | 1.13.0 | 契约包（端点/错误码/事件/生成物） | 协议契约 |
| `pi-hub-web` | `0.69.0` | 0.69.0 | 网页 `dist/` 资产 | 网页 SPA |

`pi-plugin-kit` 不是 hub 的直接依赖：`pi-session-integrity 0.10.1` 精确 pin `pi-plugin-kit 0.6.1`（装到顶层 `node_modules/pi-plugin-kit@0.6.1`），
`pi-mailbox 0.14.0`、`pi-session-registry 0.1.7` 与 `pi-auto-unattended 7.4.0`（传递 `pi-auto-core 0.3.0`）各自嵌装 `pi-plugin-kit@0.6.11`；hub 不直接 import kit。
**未加入直接 deps（已被传递引入）**：`pi-session-registry@0.1.7`（由 `pi-mailbox 0.14.0` 传递引入，顶层 `node_modules/pi-session-registry@0.1.7`）、
`pi-session-inject@0.1.1`（由 `pi-mailbox 0.14.0`、`pi-session-registry 0.1.7` 与 `pi-auto-unattended 7.4.0` 传递引入，去重后顶层 `node_modules/pi-session-inject@0.1.1`）。
两包 npm 已可安装（实测 `npm view` = 0.1.7 / 0.1.1），但 hub 代码**不直接消费**它们（既无 import 也不写进 `package.json`），只经 mailbox/auto 传递。

`test/plugin-core-api.mjs` 逐字核对上表的 pin 与装上的版本。

> 口径：`pi-hub-protocol`/`pi-hub-web` 两行以 `pi-hub-server/package.json` 的声明为准（`^1.13.0` / `0.69.0`，与 `package-lock.json` 一致）。
> 遗留漂移（本机 `node_modules` 既有状态，不属本轮）：装上的 `pi-hub-web` 仍为 0.68.0（pin/lock 为 0.68.1），下次整树 `npm ci` 对齐。

## 2. 消费侧桥接面（hub → plugin 真源）

| hub 文件 | 导入 | 用途 / 口径 |
|---|---|---|
| `src/session-owner.mjs` | `pi-mailbox/contract` → `mailboxRoot`、`writeMessage` | attached 模式下把 `prompt`/`steer` 投进主人 pid 的信箱（`sendMailboxMessage`）；`export { mailboxRoot }` 就是契约本体（不是副本）。`test/plugin-core-api.mjs` 断言 `mailboxRoot === contract.mailboxRoot`；0.14.0 的 `MAILBOX_API_VERSION` 仍为 2（抬 pin 不换口径） |
| `src/session-owner.mjs` | `pi-session-integrity/core`（`createRequire` 解析） | 读 owner 指针判「谁在写这份会话」：`REQUIRED_CORE_API = 3`（0.10.1 的 `CORE_API_VERSION` 仍为 3）；用 `ownerPath`/`ownersDir`/`sessionKey`/`canonicalSessionPath`/`procStartTime`/`ownerAlive`/`DEFAULT_TTL_MS`/`STATE_DIRNAME`/`pidAlive`。core 解析不到 ⇒ 退回 CLI `pi-session-integrity owner <session> --json`；版本不符 ⇒ fail-open 判「无指针」 |
| `src/auto-status.mjs` | `pi-auto-unattended/contract`（`createRequire`） | 判活/回收：`SUPPORTED_AUTO_CONTRACT_VERSIONS = [1, 2, 3]`、`REQUIRED_AUTO_CONTRACT_VERSION = 1`（当前 pin 7.4.0 的 `AUTO_API_VERSION` 为 3，v2 仍兼容）；只读 `parked`/`keepAlive`/`pendingTimers`/`pendingBg`/`pendingWork`/`inactive`/`idleDueAt`/`nextWakeAt`，v3 additive `waiting`/`expectWake[]`（缺/坏 fail-open `parked=false` / `waiting:false` / `expectWake:[]`） |
| `src/handoff.mjs` | （无 import） | kickoff 信封（`【pi:handoff:kickoff】`）+ `minBriefChars: 40` / `maxBriefBytes: 32768`；与插件侧 `pi-agent-handoff`/`pi-peer-agent` 的常量由插件仓 `contract-check.mjs` C33 对拍 |
| `src/pi-session.mjs` | （无 import） | 给子进程注入 `PI_HUB`/`PI_HUB_URL`/`PI_HUB_TOKEN`（窄令牌）/`PI_HUB_BOOT=1`（仅 `boot:true` spawn）；转发扩展 UI 对话框 |

hub **不读** mailbox 的 `presence/<pid>.json` 名册（在线/可回收视图来自 hub 自己的 registry + pi RPC 快照），所以 presence 写方在插件侧怎么迁，对 hub 当前代码零影响。

降级语义（都是方向一致的 fail-open，不是静默绿）：
- `CORE_STATUS` / `AUTO_STATUS`（`/v1/health`、`pi-hub status --doctor` 可诊断）；
- `pi-mailbox/contract` 解析失败 ⇒ attached 投递报错而非改走自造路径（`session-owner.mjs` 顶层直接 import，装不上就是启动失败）。

### 2.1 contract v3 的 waiting 契约（plugin-state-sync-r2 Q1/Q4/Q7，additive）

- **版本双读**：hub 接受 `AUTO_API_VERSION ∈ {1,2,3}`（`SUPPORTED_AUTO_CONTRACT_VERSIONS`）；contract 版本 <3 或没有 `waiting`/`expectWake` 字段 ⇒ 行为同 v2（fail-open `waiting:false` / `expectWake:[]`，旧字段语义不变）。
- **v3 字段**（`pi-auto-unattended/contract#describeSession`）：
  `waiting:boolean`（有效 `expectWake` 条数 > 0）、`expectWake:Array<{source:"mailbox"|"taskboard"|"subagent", since:ISO, deadline:ISO|null, ref?:string}>`；
  `parked = keepAlive || pendingWork || waiting`、`inactive = !keepAlive && !pendingWork && !waiting`、`reasons[]` 增 `"waiting"`、`nextWakeAt` 最早候选追加 `expectWake[].deadline`。
  hub 只在 `src/auto-status.mjs#normalizeAutoDetail` 归一（丢弃无 `source` 的坏条目，`parked` 并入 `waiting`，
  `nextWakeAt` 取旧候选与 `expectWake[].deadline` 最早者；`baseNextWakeAt` 保留旧候选供 timer/bg stale 判定），
  **展示与回收共用同一份归一 detail**（不再各算一套）。
- **宽限分两档（Q4）**：
  - timer/bg：`PARKED_GRACE_MS=5min`（`PI_HUB_PARKED_GRACE_MS` 可配），仅看 timer/bg/idleDueAt（不含 `expectWake[].deadline`）；
  - waiting：`WAITING_GRACE_MS=30min`（`PI_HUB_WAITING_GRACE_MS` 可配，`src/config.mjs`，**不复用** 5min）。
    有效 `expectWake`（`deadline` 未到；`deadline=null` 时 `since` 起未超 `WAITING_GRACE_MS`）⇒ `parkedExemptOf` 豁免（`keepAlive=false` 也免回收）；
    全部条目逾期 ⇒ `isStaleWaiting` ⇒ stale 可回收（阈值 0，不等 `IDLE_MS`）；无条目 ⇒ 保守不判 stale。
  - 阴控：非 waiting 的 `keepAlive=false && !pendingWork` 会话仍按 `OFF_IDLE_MS=30s` 回收。
- **实现与回归**：`src/{auto-status,registry,config}.mjs`；`test/auto-waiting.mjs`（+ `--selftest` 4 类坏样本）+ `test/liveness-reclaim.mjs`；`bash scripts/gate.sh --fast`。
  hub **不**直接解析插件侧 waiting 落盘文件（`<autoRoot>/waiting/<pid>.json` 归 `pi-auto-core` 写），只经 contract 读。

## 3. 插件侧 2026-12-18 重构/废置现状与本桥接面的影响

来源：`~/pi-plugins` commits `6cde7a5`（能力归属口径 + kit L0 收 6 基元）、`0f4fa6d`（在线名册独立为 `pi-session-registry`）、
`3c10c92`（注入唯一服务面 `pi-session-inject`）、`a39d86f`/`a84d53e`（降载/废置）、
`e7742df`（发布：`pi-plugin-kit 0.6.3` + `pi-session-registry/inject 0.1.0` 首发 + 8 包依赖迁移补发）、
`b20d124`（公开文档去内部计划路径，不改包面），以及 `.pi/plans/plugin-trim-20261218/{REPORT,RESEARCH}.md`、
`docs/{capabilities,ownership}.md`。

| 插件侧变化 | 对本桥接面的影响 |
|---|---|
| **`pi-session-registry@0.1.0` / `pi-session-inject@0.1.0` 已发 npm（commit `e7742df` 首发）** | hub **仍不加这两个直接依赖**：它们作为 `pi-mailbox` / `pi-auto-unattended 7.4.0` 的传递依赖装到顶层 `node_modules`（2026-12-18 当时为 `pi-mailbox 0.12.3`，属历史值；2026-12-20 抬 pin 到 `0.14.0` 后为 `pi-session-registry 0.1.7` / `pi-session-inject 0.1.1`，现行为准见 §1）。presence 写方从 pi-mailbox 迁到 `pi-session-registry` 的 writer 扩展（磁盘布局仍是 `<mailboxRoot>/presence/<pid>.json`）；hub 不读 presence ⇒ 无需改动。`pi-session-registry/lib` 的读面登记为「可选后续」（§5.2） |
| **presence 写方迁出 mailbox**（历史：`pi-mailbox 0.12.3` 起名册读写收敛到 `pi-session-registry`，mailbox 不再写 presence/心跳/labels） | 名册仍归 mailbox 根下的 `presence/` 子目录；hub 只经 `pi-mailbox/contract` 用 `mailboxRoot()`，根解析不变（历史：2026-12-18 当时 pin `0.12.3`；2026-12-20 已抬到 `0.14.0` 并复跑 `plugin-core-api`/`contract-check` 绿，见 §1） |
| **trim 批：`taskboard` / `reload_runtime` 改 `exposure:"deferred"`** | 只影响 pi 宿主工具暴露面；hub 不调用这两个工具 ⇒ 无影响（hub 仍用 `/v1/sessions`、`boot:true` 与 `pi-auto` 契约） |
| **peer join 通报默认关闭**（`PI_SESSION_SPAWN_PEER_NOTICE` 需显式 `on`） | 只减少注入噪声；hub 不改 |
| **auto 6.1.1（2026-12-18 历史版本；hub 现 pin `pi-auto-unattended 7.4.0`，见 §1）：消息注入改走 `pi-session-inject.injectUserMessage`、kit pin 0.6.1→0.6.3** | 仅插件侧内部注入路径与依赖 pin；`pi-auto-unattended/contract` 导出面与常量零变化（当时 `AUTO_API_VERSION` 为 2，6.1.1 实测；现 pin 7.4.0 为 v3），hub 当时 repin 6.1.1 且 `plugin-core-api`/`pi-auto-contract` 均绿 |
| **auto idle 轻推废弃**（历史：6.1.0 `IDLE_NUDGE_DEFAULT_MS = 0`，deprecated opt-in） | 现行（pin 7.4.0，`AUTO_API_VERSION` 为 3）`parked` 布尔 = `keepAlive || pendingWork || waiting`，**不依赖 idle**；且 keepalive-impl-r1（h1 / D1）起 `keepAlive===true` 对 stale waiting 与 stale parked 均**永久豁免**（展示与回收共用 `parkedStateOf`，见 `docs/PROTOCOL.md`「空闲回收与 lease 口径」），2026-12-18 记录中「keepAlive-only 仍看 `idleDueAt`、按 dead-idle 在 `IDLE_MS` 后可回收」的旧口径已废止 |
| **auto 交接线提醒每条阈值线只触发一次、错误轻推收敛（仅 gateway、默认 max=1）、删 wait-discipline 死代码、boot brief 只发指针** | 同批 6.1.0 降载：`evaluateHandoff` 去 stage2 升级重复提醒（默认模式仍 `remind`，`pi-auto/CHANGELOG.md` 6.1.0）；contract 导出面与版本常量零变化；hub 侧 `auto-status.mjs` 无缺口 |
| **`pi-file-write-guard` 档位 B**（`sed/perl -i`/`redirect`/`tee` 首次阻断、之后模型可见 warn） | 插件侧工具拦截面，hub 不参与 |
| **`pi-agent-handoff` 默认 kickoff 仍为 `pointer` 模式；`PI_AUTO_HANDOFF` 默认 `remind`（每条阈值线一次性）** | hub `POST /v1/handoff` 能力面不变（`available:true, provider:"hub", mode:"rpc", minBriefChars:40, maxBriefBytes:32768`）；hub `docs/PROTOCOL.md` 无过时表述（本轮已核 `pi-auto/src/policy/handoff-policy.ts:21-24`） |

## 4. 要求 hub 侧配合的接口约定

- **`pi-project-rules` 设计稿**（`~/pi-plugins/.pi/plans/project-rules-20261218/PLAN.md` §5/§6）要求：`confirm` / `read_doc_then_confirm` 动作走
  既有扩展 UI confirm 通道（`POST /v1/sessions/:id/ui/:uiId` + `ui_request.timeout`），**扩展侧必带 timeout**，
  「hub rpc 无客户端/断连/超时 ⇒ 扩展 timeout 后拒绝，不悬挂」；v1 **不改 hub 协议**，端点数不变。
- hub 当前实现在 `src/pi-session.mjs`：`extension_ui_request`（`select`/`confirm`/`input`/`editor`）转 `ui_request` 事件（带 `timeout` 字段，缺省 `null`），
  `uiPending` 保留 `timeout + 5000 ms`（扩展没给 timeout 时 15 min）。**两级 fail-closed**：
  ① 主兜底 = 扩展自带 `timeout`（project-rules 默认 `120000`）：pi RPC 宿主 `createDialogPromise` 到点 resolve 默认值
  （`confirm`→`false`，`select`/`input`/`editor`→`undefined`；`editor` 本身不收 timeout，只能靠 ②）；
  ② 二次兜底 = hub 到期（`src/pi-session.mjs:380-391`）从 pending 删除并**主动向 pi 写 `extension_ui_response {id, cancelled:true}`**
  （pi 侧已解决时幂等忽略），随后回答回 `409 unknown_ui_request`。
  回归：`test/ui-confirm-timeout.mjs`（单测：阴性控制未到期/已回答不补 cancelled、阳性到期 4 种对话框全 cancelled、stdin 关闭坏样本）、`test/ui-bridge.mjs`（e2e）。

## 5. 未决待对接项（Wave 2 / 后续）

1. **UI confirm 超时 fail-closed（已收口 2026-12-18 BRIDGE-AUD）**：hub 到期已主动回 `cancelled:true` 作二次兜底；
   120 s 默认值归扩展侧（`ctx.ui.confirm(...,{timeout:120000})`），hub 协议不变（`src/pi-session.mjs:374-395`、`test/ui-confirm-timeout.mjs`）。
   遗留：`README.md`「扩展 UI 桥的实测边界」仍只写 pi 侧自行兜底，待下次改 README 时同步（本轮文件边界未含 README）。
2. **`pi-session-registry` / `pi-session-inject` 已发布并已 repin**：现行版本以 §1 为准（`pi-mailbox 0.14.0`、`pi-auto-unattended 7.4.0`；`pi-session-registry 0.1.7` / `pi-session-inject 0.1.1` 仍只作传递依赖；hub 代码仍**不直接消费**它们，不 import、不进 `package.json`）。
   （2026-12-18 历史记录：`~/pi-plugins` commits `e7742df`（首发 `pi-plugin-kit 0.6.3` +
   `pi-session-registry/inject 0.1.0` + 8 包依赖迁移补发）与 `b20d124`（公开文档去内部计划路径，不改包面）；npm 实测当时
   （历史值 2026-12-18：npm 实测
   `pi-mailbox 0.12.3`（历史） / `pi-auto-unattended 7.4.0`（`pi-auto-core 0.3.0`） / `pi-plugin-kit 0.6.11` / `pi-session-registry 0.1.0` / `pi-session-inject 0.1.0` 当时均可安装；
   hub 当时（历史）repin `pi-mailbox 0.12.3` + `pi-auto-unattended 6.1.1`（`pi-session-integrity` 仍 0.10.1）。）
   **可选后续**：`pi-session-registry/lib` 已导出在线名册读面（`listPresence`/`listLivePresence`/`readPresence`/`presenceDir`/`peersInCwd`/
   `collectPresenceGarbage`/`DEAD_PRESENCE_AGE_MS` 等）；hub 当前在线视图来自自己的 registry + pi RPC 快照，需求明确时再评估是否改用该库作真源（本轮到文档登记为止）。
3. **`pi-plugin-kit` 0.6.1 / 0.6.11 并存**：hub 不直接依赖 kit；消费包 pin 决定装上的版本（`pi-session-integrity 0.10.1` → 顶层 0.6.1；`pi-mailbox 0.14.0` / `pi-session-registry 0.1.7` / `pi-auto-unattended 7.4.0` → 嵌套 0.6.11）。
   是否统一取决于插件侧后续 repin 与发布。
4. **`pi-mailbox` `PI_AUTO_MAILBOX_DIR` 弃用**：按 `src/deprecations.mjs` 登记 `since 0.10.4`、`removeIn 1.0.0`（0.14.0 解析时仍打一次弃用 warn，实测）；`test/plugin-core-api.mjs` 保留回归探针，
   1.0.0 前需决定 hub 侧是否只保留 `PI_MAILBOX_DIR`（`src/session-owner.mjs` 无该 env 逻辑，只透传 contract）。
5. **`session-owner.mjs` 的锁残骸常量**：`OWNER_LOCK_STALE_MS = 5000` 是对插件侧 `staleLock` 的同值镜像（core 未导出该常量），
   插件若改值需同步；属于「未复制协议本体但镜像了一个常量」的既有桥接债。
6. **`src/session-owner.mjs:42` / `src/server.mjs:1092` 的注释仍写「插件 0.6.0」**：只是注释，行为不变；下次改 `src` 时顺手对齐。
