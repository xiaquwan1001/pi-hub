# 插件桥接边界（PLUGIN BRIDGE）

**状态**：repo-slim-r1 G2 起，所有 hub ↔ 插件接缝统一从 `pi-hub-server/src/plugin-boundary/` 进出；
maintenance-slim-r2 T4 起插件依赖收薄（三份契约包降 `devDependencies`，插件管理不再 spawn）。
本文件只描述边界模块、核心禁入规则、允许债与机检门；不再维护「哪个核心文件散落 import 了哪个插件包」的旧表。

## 1 边界图

```
核心（src/server.mjs / pi-session.mjs / attached-session.mjs / session-owner.mjs / auto-status.mjs …）
    │  只通过 ./plugin-boundary/index.mjs（或业务包装层直连 boundary/contracts.mjs）
    ▼
src/plugin-boundary/
    ├─ index.mjs                唯一 barrel：语义导出 + createPluginBoundary(deps)
    ├─ contracts.mjs            插件契约唯一加载/版本门/诊断（mailbox / integrity core / auto contract）
    │                           + 信箱投递薄调用 sendMailboxMessage（T4 从 session-owner 收薄到此）
    ├─ env.mjs                  子进程插件 env 组装与 bridge env 卫生（PI_HUB* / bridge / sudo gate）
    ├─ sudo-bridge.mjs          sudo bridge Unix socket 服务端（**已冻结**；目标迁回插件/独立入口）
    │   ├─ sudo-bridge-protocol.mjs  帧常量/回答校验/目录与 socket 卫生
    │   └─ sudo-bridge-request.mjs   request 帧参数/绑定/顺序校验（纯逻辑）
    ├─ attach-relay.mjs         attach live-relay Unix socket 服务端（**已冻结**；默认不启动）
    │   └─ attach-relay-config.mjs   发现/鉴权/目录/token/帧解析
    ├─ ops.mjs                  插件管理边界：入参归一/argv 计划（**不再 spawn**；无注入执行器 ⇒ 503）
    ├─ http.mjs                 插件面 HTTP 薄适配（/v1/handoff、/v1/plugins*、health 插件字段）
    └─ http-error.mjs           共享 HttpError 纯类型（registry.mjs re-export 保持身份）
```

### 边界模块职责（薄适配，不放业务规则）

| 模块 | 职责 | 主要消费方 |
|---|---|---|
| `contracts.mjs` | 三份契约包统一**可选加载**（`createRequire` + try/catch，无静态 import）：`pi-mailbox/contract` 的 `mailboxRoot`/`writeMessage` + `sendMailboxMessage` 薄调用；`pi-session-integrity/core` / `pi-auto-unattended/contract` 的解析、版本门、`CORE_STATUS`/`MAILBOX_STATUS`/`CONTRACT_STATUSES`；core 原语薄包装 | `session-owner.mjs`、`auto-status.mjs`、`index.mjs` |
| `env.mjs` | `stripBridgeEnv`/`bridgeEnvFor`/`sudoBridgeDisabled`/`liveSessionEnv`：无条件剥离继承 bridge env，仅 active 时注入 4 个 bridge env；`PI_HUB`/`PI_HUB_BOOT`/`PI_HUB_URL`/`PI_HUB_TOKEN` 注入与 `PI_HUB_SUDO_BRIDGE` 三态（active/gate/off） | `pi-session.mjs`、`rpc-once.mjs`（经 `index.mjs`）、`index.mjs` |
| `sudo-bridge.mjs` | **冻结**：连接/帧/绑定/超时/结算生命周期；回答校验与目录卫生在 protocol/request 子模块；日志与 onResolved 永不含密码答案。目标：迁回插件/独立入口，hub 只留通用扩展 UI 对话桥 `ui_request` | `pi-session.mjs`（经 `index.mjs`） |
| `attach-relay.mjs` | **冻结**：per-session 单飞连接、hello epoch、ops 协商、ping/ack、control `rewind` 单飞与超时；路径/token/帧解析在 config 子模块。生产入口仅 `PI_HUB_ATTACH_RELAY=1` 显式启用 | `server.mjs`、`attached-session.mjs`（经 `index.mjs`） |
| `ops.mjs` | 入参归一/白名单与固定 argv 计划；**hub 不再 spawn 管理子进程**（无 `child_process`）：只有调用方注入 `run`/`spawnImpl`（测试或插件侧入口）才执行，生产组合根不注入 ⇒ `search/install/remove` 诚实 503 `plugins_unavailable`；`GET /v1/plugins` 只读清单保留 | `http.mjs`、`index.mjs#createPluginBoundary` |
| `http.mjs` | 请求字段 → 核心调用 → 响应/错误映射；`/v1/handoff` 201/200、`/v1/plugins*` 体校验、`/v1/health` 插件字段；路由/鉴权/CSRF 仍在 `server.mjs` | `server.mjs` |
| `index.mjs` | 唯一 barrel；`createPluginBoundary(deps)` 绑定核心注入（`describePlugins`/`handoff*`/`onHandoffCreated`）后返回 `{ pluginOps, http }` | `server.mjs`、`pi-session.mjs`、`attached-session.mjs` |

**旧入口薄壳已删除（T6）**：`src/bridge-server.mjs` / `src/attach-relay-server.mjs` / `src/plugin-ops.mjs`
已物理移除且门禁禁止恢复；所有消费方直接从 `src/plugin-boundary/index.mjs`（或边界子模块）取。

**薄层边界口径**：边界 = hub↔插件唯一入口 + 两个本机 Unix socket 协议实现（sudo bridge / attach live-relay）
与插件管理边界、契约加载、env 组装、HTTP 字段映射；**业务规则仍在核心**（会话归属/回收、handoff 能力与
提交、路由/鉴权/CSRF 等由 `server.mjs`/`pi-session.mjs` 等注入或直接实现），边界不得反向 import 业务核心。

## 2 核心禁入规则（机检）

`src/**` 除 `src/plugin-boundary/**` 外：

1. 不得加载插件契约包：`pi-mailbox` / `pi-session-integrity` / `pi-auto-unattended` /
   `pi-session-registry` / `pi-session-inject` 的 import / require / `createRequire` 一律违例；
   核心不得出现 `createRequire`（契约解析统一在 `contracts.mjs`）。
2. 不得出现插件 wire 字面量（注释也扫）：`PI_ARCHIMEDES_BRIDGE*`、`PI_SUBAGENT_SOCKET`、
   `PI_HUB_RELAY_SOCKET`、`PI_HUB_SUDO_BRIDGE`、`relay.sock`、`pi-hub-live-relay`、
   `pi-hub-bridge`、`pi-hub-relay`。
3. `src/plugin-boundary/*.mjs` 只依赖 node 内置、边界内模块与纯工具（目前仅 `../config-dir.mjs`）；
   不得 import `../server.mjs` / `../registry.mjs` 等业务核心；单文件行数预算：普通 ≤500，
   `index.mjs` / `http.mjs` ≤700（超预算须拆分并在本文件登记理由）。
4. 旧入口薄壳（`bridge-server.mjs` / `attach-relay-server.mjs` / `plugin-ops.mjs`）已删除（T6）：
   `src/` 下出现任一即 FAIL，不得以 re-export 壳恢复。

## 3 契约口径与降级

- **依赖声明（T4 收薄）**：三份插件契约包在 `package.json#devDependencies` 声明（不锁精确版本：当前下限
  `pi-auto-unattended >=7.6.1`、`pi-mailbox >=0.16.1`、`pi-session-integrity >=0.12.0`），
  **不再是 hub 运行时依赖**，不随 `npm i -g pi-hub-server` 安装；`dependencies` 已清空（T6 / D5：协议
  也并入 `packages/protocol/`，不再是 npm 依赖）。
  实际装上版本从 `node_modules` 实测，由 `test/plugin-core-api.mjs` 核对（不在此写死版本号）。
- **缺包 fail-open**：`contracts.mjs` 对三份契约全部走 `createRequire` + try/catch。缺 `pi-session-integrity/core`
  ⇒ 退回 CLI `pi-session-integrity owner --json`，CLI 也不可用判「无指针」；缺 `pi-auto-unattended/contract`
  ⇒ `parked=false`（照旧允许空闲回收）；缺 `pi-mailbox/contract` ⇒ 只有 inbox 投递调用抛明确错误，启动不受影响。
- **宿主 peer 不随 hub 安装**：hub 闭包内插件包的 `@earendil-works/pi-coding-agent` peer 均标 `optional`
  （插件仓 C38 门锁定）；T4 后插件包连 `dependencies` 都不再进入发布安装树。
- **mailbox**：`mailboxRoot` / `writeMessage` 直接是 `pi-mailbox/contract` 的函数本体（identity 断言）；
  hub 侧唯一信箱调用点是 `contracts.mjs#sendMailboxMessage`（TTL 10min 是 hub 附加口径）。旧 env 别名已移除，只认 `PI_MAILBOX_DIR`。
- **integrity core**：`CORE_API_VERSION` 必须等于 `contracts.mjs#REQUIRED_CORE_API` 才启用；
  解析不到先退回 CLI `pi-session-integrity owner <session> --json`，CLI 也不可用 ⇒ 判「无指针」
  （fail-open 到 spawn）；版本不符 ⇒ 不按旧假设猜协议，同样判「无指针」。
- **auto contract**：`auto-status.mjs` 接受旧版兼容表（`SUPPORTED_AUTO_CONTRACT_VERSIONS`），
  新字段 additive（`waiting`/`expectWake[]`）；坏 contract / 解析失败 / 身份不符 / 坏 JSON
  一律 fail-open（`parked=false`、`exempt=false` 方向回到现状，不因插件没装而误免回收）。
  归一/阈值层为冻结兼容层（policy 真源在插件 contract；迁移见 T4 报告未决项）。
- **owner 指针只读**：`session-owner.mjs` 只读不写；锁实现/抢锁/写 owner 归插件侧 `pi-session-integrity`
  （TODO 旧名 `pi-session-lock`）；`mode` 只认小写 `owner`/`viewer`，其余未知值按 `owner` 并在 `reason` 标记；
  锁目录残骸（锁龄 >5 s 或 holder pid 已死）只读判定，不改锁本身。

## 4 允许债 / 允许例外

| 项 | 位置 | 理由与边界 |
|---|---|---|
| `OWNER_LOCK_STALE_MS = 5000` / 等待上限 `2000ms` 镜像 | `src/session-owner.mjs` | 插件 core 未导出这两个常量；仅用于只读判残骸/限时等待，抢锁/强夺仍是插件的事；插件改值须同步 |
| CLI 兜底命令字面量 `pi-session-integrity owner --json` | `src/session-owner.mjs` | 仅在 core 模块解析不到时用外部 CLI 拿同一份判定；不是模块加载，不绕过 `contracts.mjs` |
| auto 版本表/最小版本常量留在 `auto-status.mjs` | `src/auto-status.mjs` | 与 `contracts.mjs#loadAutoContract` 分离：版本接受表参与现有变异测试锚点，加载仍在边界 |
| `attach-relay-config.mjs` import `../config-dir.mjs` | `src/plugin-boundary/attach-relay-config.mjs` | 唯一允许的相对外部依赖：纯配置目录解析（无业务规则/无平台分支） |
| `http-error.mjs` 由核心 `registry.mjs` re-export | `src/registry.mjs` | core→boundary 单向纯类型依赖（无环），保持 `new HttpError` 的 `instanceof` 身份与既有导出名；边界不反向 import 业务核心 |
| wire 字面量白名单为空 | `scripts/check-plugin-boundary.mjs` | 当前核心零命中；确需豁免时必须在脚本白名单条目写原因并在本节登记 |

> T4 移除了 `plugin-boundary/ops.mjs` 的 `node:child_process` 依赖与平台边界白名单条目
> （`scripts/platform-boundary-whitelist-server.txt` 22 → 21 条）；边界内已无 spawn 管理子进程的许可债。
> T6 删除旧入口薄壳三文件，`check-plugin-boundary` 的「旧入口薄壳」判据收紧为「出现即 FAIL（清零）」。

## 5 机检门与测试

| 命令 | 判据 |
|---|---|
| `node scripts/check-plugin-boundary.mjs` | 核心零直连 + 边界厚度/预算 + 旧薄壳；违例列 `文件:行` |
| `node scripts/check-plugin-boundary.mjs --selftest` | 临时副本注入三类坏样本（核心直连插件包 / wire 字面量泄漏 / 边界 import 核心）必 rc=1；恢复后 rc=0 |
| `node test/plugin-boundary.mjs` | 契约归一/降级、env 剥离/注入、两个 socket 入口 create/close、HTTP 适配错误映射、旧导出名 identity；不 spawn 真 pi |
| `node test/plugin-core-api.mjs` / `pi-auto-contract.mjs` / `owner-attach.mjs` / `auto-waiting.mjs` / `ui-confirm-timeout.mjs` / `ui-bridge.mjs` | 插件契约与桥接行为真集成（测试需本仓 devDependencies 已安装；缺依赖按原口径 77/SKIP 不算绿） |
| `node scripts/check-platform-boundary.mjs --side server --root ..` | 平台 API 白名单：21 条（`ops.mjs` 已移除） |
| `bash scripts/gate.sh --fast` | 以上边界 step 已并入单入口门 |

`sudo-bridge.mjs` 由 `sudo-bridge-protocol.mjs` / `sudo-bridge-request.mjs` 拆分、`attach-relay.mjs` 由
`attach-relay-config.mjs` 拆分，以满足单文件 ≤500 行预算；`contracts.mjs` 是三份插件契约的唯一加载点，
勿再在核心就地补实现。

## 6 T9 迁移状态（插件侧协同，maintenance-slim-r2）

T9 通过 mailbox / peer-session 唤起插件侧协同（插件侧回执会话 `426bb9be-9809-4fd1-b862-0d45a7bcf705`，
mail id `t9-plugin-receipt-426bb9be`；明细与阻塞见 `docs/maintenance-slim-r2/T9-REPORT.md`）。
本批**不动协议契约**（`packages/protocol/**` 与本仓 `check-*.mjs` 均由上层 lane 持有），
所以 hub 侧只做「冻结 / 收薄 / legacy 标记」与不依赖契约的行为收拢：

| 能力 | hub 现状（冻结/收薄） | 插件侧承接（回执） | hub 侧下一协议批次动作 |
|---|---|---|---|
| sudo bridge | `sudo-bridge*.mjs` / bridge env / `/bridge/:reqId` / `bridge_request` 事件 / `extensions/hub-sudo-gate.js` **冻结不动**；通用 `ui_request` 映射保持 | 新增 `pi-sudo-gate`（`ctx.ui.confirm`/`input` 走通用 `ui_request`）；密码 `input` 遮罩需 hub 下一批给 `ui_request` additive 标记 | 删 bridge 三文件 + 4 env + `/bridge/:reqId` + 两事件 + 三个 bridge 错误码（先 legacy 后删）；只留 `ui_request`/`ui_notify` 与 `POST /v1/sessions/:id/ui/:uiId` |
| boot 面板/开机名单 | `boot-config.mjs` + 4 个 boot 端点**冻结**（不扩展；本批不改协议故不删端点） | `pi-auto-boot` 加 `./contract` 出口承接读写/校验语义（计划 `0.1.3 → 0.2.0`） | 插件发版后端点标 legacy → 下一协议版本只读化/删除 |
| handoff/血缘 | `handoff.mjs` 与 `/v1/handoff` **冻结**；血缘**只读派生**（嵌套 `lineage` 与会话行平铺 `parentId` 同源：hub `handoffs.json` 优先，缺了按 pi 会话头 `parentSession`）；`handoffs.json` 视为 hub 自有补充状态 | `pi-peer-agent` / `pi-agent-handoff` 改走通用 `POST /v1/sessions` + prompt/abort/stop（`pi-peer-agent 0.7.4→0.8.0`、`pi-agent-handoff 0.14.7→0.15.0`） | 需先裁定窄令牌放行面（会话令牌现只放 `/v1/handoff*` + prompt/abort/lease），再谈 `/v1/handoff` legacy/删除 |
| auto 判活策略 | `auto-status.mjs` 归一/阈值层**冻结**（现有变异阴控锚点不动）；缺包/版本不符 fail-open | `pi-auto-core/contract` additive 导出 `PARKED_GRACE_MS`/`WAITING_GRACE_MS`/`OFF_IDLE_MS` 与归一/判据函数（`AUTO_API_VERSION 3→4`） | 插件发版后 hub 改薄调用 + `SUPPORTED_AUTO_CONTRACT_VERSIONS` 加 4，并同步改锚点 |
| mailbox 入口 | 唯一薄调用仍在 `contracts.mjs#sendMailboxMessage`（`from` 默认 `pi-hub`、`expiresAt=now+10min`）；无 hub 侧第二实现 | `mailbox-send` 增 `--expires-at` 等完整字段（`pi-mailbox 0.17.0→0.18.0`；契约 `contractVersion: 2` 不变） | 插件发版后 hub 改调插件 CLI/入口（不加回运行时依赖），fail-open/明确报错口径不变 |

