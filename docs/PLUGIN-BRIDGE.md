# 插件桥接边界（PLUGIN BRIDGE）

**状态**：repo-slim-r1 G2 起，所有 hub ↔ 插件接缝统一从 `pi-hub-server/src/plugin-boundary/` 进出；
2026-12-27 起 `pi-hub-live-relay` 从 `pi-plugins-src` 吸收并入 `packages/live-relay/`（与 ingress 同仓；`pi-hub-server` 根 `pi.extensions` 暴露扩展入口），`serve` 默认启用 relay ingress；
maintenance-slim-r2 T4 起插件依赖收薄（契约包降 `devDependencies`，插件管理不再 spawn）；T9 起契约曾扩至四份；
2026-12-27 保活简化轮起插件侧判活契约 `pi-auto-unattended/contract` **已退役**（不再加载或声明该依赖）；**2026-12-28 宿主保活轮**新增通用 `session-liveness.mjs` 桥：由 hub 自带扩展在 pi 内安装 `Symbol.for("@agegr/pi-web/session-liveness/v1")` registry，经私有 RPC 位向 hub 报后台工作租约（`parked`），不恢复任何插件的业务面/契约；
**2026-12-27 去插件化收口（unbind-plugin-server）**：服务端删除 per-plugin 运行时能力，边界只余 `contracts.mjs`（mailbox / integrity core 两份契约）/ `env.mjs`（历史 wire env 卫生 + `PI_HUB*` 注入）/ `attach-relay*.mjs` / `http.mjs`（`GET /v1/plugins` 只读清单 + health 插件字段）/ `http-error.mjs`：
`sudo-bridge*.mjs`、`/bridge/:reqId`、4 个 bridge env 注入、`extensions/hub-sudo-gate.js`、`boot-config.mjs`（boot 4 路由）、`handoff.mjs`（`/v1/handoff`）、`plugin-boundary/ops.mjs`（`/v1/plugins/{search,install,remove}`）与对应测试全部物理删除；**例外（2026-12-28 用户要求恢复）**：`src/subagent-runs.mjs` 与 `/v1/subagents*`（子代理徽标/面板/只读页/steer）及 `test/subagents*.mjs`/`test/subagent-steer.mjs` 已恢复；其余这些端点/事件/错误码在 `packages/protocol/endpoints.json` 与 `docs/PROTOCOL.md` 按冻结保留（`protocolVersion=1` 不变，`check-protocol` 按 `SERVER_UNBOUND_ENDPOINTS` / `SERVER_UNBOUND_ERROR_CODES` 记 WARN）；通用 `/v1/commands` + `/v1/sessions/:id/command` 原文透传、`ui_request(masked/sensitive)`/`ui_notify`/回答与 `command-audit` 不退化。

**现行边界（0.87.5 起）**：上面的退场清单是 0.87.0 的历史记录。`src/subagent-runs.mjs` 与 `packages/web/subagent.js` 等已恢复。子代理徽标、面板、只读详情、切换、引导是 TUI 等价体验，不能删除；需要审查的是 Hub 对特定插件落盘格式、命令名及参数的依赖，而不是这些界面。
**`GET /v1/plugins` 是通用 pi 资源只读清单（不是自研插件能力/权限注册表）**：`host` 段只列主机 pi 资源
（`settingsPackages`/`extensions`/`npmPackages`/`localPackages` + `counts`），`hub` 段只列 hub 自己的扩展加载状态，
`clientIntegrationPoints` 只列 hub 通用接缝；hub 不定义、不存储、不暴露任何 per-plugin 能力/权限/失败语义（per-plugin 能力与失败语义归插件自身）；
per-plugin 管理路由（`/v1/plugins/{search,install,remove}` 等）已退场并回 `404 no_route`，不得在该端点重新加入能力/权限注册表。
本文件只描述边界模块、核心禁入规则、允许债与机检门；不再维护「哪个核心文件散落 import 了哪个插件包」的旧表。

## 1 边界图

```
核心（src/server.mjs / pi-session.mjs / attached-session.mjs / session-owner.mjs / auto-status.mjs …）
    │  只通过 ./plugin-boundary/index.mjs（或业务包装层直连 boundary/contracts.mjs）
    ▼
src/plugin-boundary/
    ├─ index.mjs                唯一 barrel：语义导出 + createPluginBoundary(deps)
    ├─ contracts.mjs            插件契约唯一加载/版本门/诊断（mailbox / integrity core）
    │                           + 信箱投递薄调用 sendMailboxMessage（T4 从 session-owner 收薄到此）
    ├─ env.mjs                  子进程插件 env 组装与历史 bridge/子代理 wire env 卫生（PI_HUB* 注入）
    ├─ attach-relay.mjs         attach live-relay Unix socket 服务端（hub 吸收后默认启动，POSIX only；客户端扩展在 packages/live-relay/）
    │   └─ attach-relay-config.mjs   发现/鉴权/目录/token/帧解析
    ├─ subagent-runs-compat.mjs 子代理回执候选、私有状态解码、面板读数和子会话路径基准
    ├─ subagent-steer-compat.mjs 子代理引导命令编码（不负责授权或发送）
    ├─ rewind-pin.mjs           rewind 换叶哨兵（custom entry）编解码唯一真源（核心 attached-session 与 packages/live-relay 扩展共用）
    ├─ http.mjs                 插件面 HTTP 薄适配（GET /v1/plugins 只读清单、health 插件字段）
    └─ http-error.mjs           共享 HttpError 纯类型（registry.mjs re-export 保持身份）
```

### 边界模块职责（薄适配，不放业务规则）

| 模块 | 职责 | 主要消费方 |
|---|---|---|
| `contracts.mjs` | 两份在役契约包统一**可选加载**（`createRequire` + try/catch，无静态 import）：`pi-mailbox/contract` 的 `mailboxRoot`/`writeMessage` + `sendMailboxMessage` 薄调用；`pi-session-integrity/core` 的解析、版本门、`CORE_STATUS`/`MAILBOX_STATUS`/`CONTRACT_STATUSES`（仅 mailbox/integrityCore）与 core 原语薄包装 | `session-owner.mjs`、`index.mjs` |
| `env.mjs` | `stripBridgeEnv`/`liveSessionEnv`：无条件剥离继承的历史 bridge/子代理 wire env（不注入）；`PI_HUB`/`PI_HUB_BOOT`/`PI_HUB_URL`/`PI_HUB_TOKEN` 注入 | `pi-session.mjs`、`rpc-once.mjs`（经 `index.mjs`）、`index.mjs` |
| `session-liveness.mjs` | **通用宿主后台保活桥（2026-12-28）**：`installSessionLiveness(pi)` 在扩展 factory 阶段安装 `Symbol.for("@agegr/pi-web/session-liveness/v1")` v1 registry，聚合当前 sessionId 的 `isActive()` provider；经既有有序 RPC `extension_ui_request(setStatus)` 私有键（`pi-hub:session-liveness/v1`）发 `hold/clear:<sessionId>`，`BACKGROUND_LEASE_MS=60s`、每 5s 续租，`session_shutdown` 清理不覆盖既有宿主 registry。`backgroundSignal(rec, id)` 严格解码/校验来源会话。**只传递通用布尔保活信号，不读/不猜插件业务状态** | `extensions/hub-tree.js`（factory 安装）、`pi-session.mjs`（消费私有帧）、`index.mjs`（barrel） |
| `attach-relay.mjs` | **hub 吸收后默认启用**：per-session 单飞连接、hello epoch、ops 协商、ping/ack、control `rewind` 单飞与超时；路径/token/帧解析在 config 子模块。`pi-hub serve` 默认启动（POSIX only），`PI_HUB_ATTACH_RELAY=0/off/false` 关闭；owner 侧扩展在 `packages/live-relay/` 同仓发行 | `server.mjs`、`attached-session.mjs`（经 `index.mjs`） |
| `subagent-runs-compat.mjs` | 私有布局和版本、判活、状态、workflow 子项、归属 ID 和失败原因。`receiptRunIdCandidates` 只从工具回执提取候选；`agentPanelFields` 解码步骤、标签、计数与时间，缺失计数并非零；`stepSessionFileCandidates` 和 `stepSessionFileBase` 给出子会话路径候选与相对路径基准，**不判断是否允许访问**。保留引导命令名常量。 | `subagent-runs.mjs`、`server.mjs`（经 `index.mjs`），以及边界内编码器 |
| `subagent-steer-compat.mjs` | `encodeSubagentSteer` 只把已校验的 run、可选子项和正文编码为一条命令，不执行、不重试。核心核对归属、活性、通道与父会话写权，单路投递，只把 `handled` 作为命令被处理的回执，不代表子任务已经执行成功。 | `server.mjs`（经 `index.mjs`） |
| `rewind-pin.mjs` | rewind 换叶哨兵（`pi-undo-pin` custom entry `{v:1,at}`）编解码唯一真源（`REWIND_PIN_ENTRY`/`encodeRewindPinData`/`decodeRewindPinData`/`isRewindPinRecord`）；坏 pin/缺 pin 忽略保持上一 leaf 的语义由消费方沿用；不跨包依赖业务核心 | `attached-session.mjs`（经 `index.mjs`）、`packages/live-relay/src/rewind.mjs`（同包相对 import） |
| `http.mjs` | `GET /v1/plugins` 通用 pi 资源只读清单（核心 `describePlugins` 注入；不是 per-plugin 能力/权限注册表）与 `/v1/health` 插件相关字段；路由/鉴权/CSRF 仍在 `server.mjs` | `server.mjs` |
| `index.mjs` | 唯一 barrel；`createPluginBoundary(deps)` 绑定核心注入 `describePlugins` 后返回 `{ http }` | `server.mjs`、`pi-session.mjs`、`attached-session.mjs` |

**旧入口薄壳已删除（T6）**：`src/bridge-server.mjs` / `src/attach-relay-server.mjs` / `src/plugin-ops.mjs`
已物理移除且门禁禁止恢复；所有消费方直接从 `src/plugin-boundary/index.mjs`（或边界子模块）取。

**薄层边界口径**：边界 = hub↔插件唯一入口 + 本机 attach live-relay Unix socket 协议实现、契约加载、env 组装、只读清单 HTTP 映射；**业务规则仍在核心**（会话归属/回收、路由/鉴权/CSRF 等由 `server.mjs`/`pi-session.mjs` 等注入或直接实现），边界不得反向 import 业务核心。

## 2 核心禁入规则（机检）

`src/**` 除 `src/plugin-boundary/**` 外：

1. 不得加载插件契约包：`pi-mailbox` / `pi-session-integrity` / `pi-auto-unattended` /
   `pi-auto-boot` / `pi-session-registry` / `pi-session-inject` 的 import / require / `createRequire` 一律违例；
   核心不得出现 `createRequire`（契约解析统一在 `contracts.mjs`）。
2. 不得出现插件 wire 字面量（注释也扫）：`PI_ARCHIMEDES_BRIDGE*`、`PI_SUBAGENT_SOCKET`、
   `PI_HUB_RELAY_SOCKET`、`PI_HUB_SUDO_BRIDGE`、`relay.sock`、`pi-hub-live-relay`、
   `pi-hub-bridge`、`pi-hub-relay`；批次 B 增补子代理/rewind 私有枚举（真源在边界模块）：
   `pi-subagents`、`subagents-steer`、`async-subagent-runs`、`.active-runs`、
   `lifecycleArtifactVersion`、`pi-tmp/pi-subagents-uid`、`pi-undo-pin`。
3. `src/plugin-boundary/*.mjs` 只依赖 node 内置、边界内模块与纯工具（目前仅 `../config-dir.mjs`）；
   不得 import `../server.mjs` / `../registry.mjs` 等业务核心；单文件行数预算：普通 ≤500，
   `index.mjs` / `http.mjs` ≤700（超预算须拆分并在本文件登记理由）。
4. 旧入口薄壳（`bridge-server.mjs` / `attach-relay-server.mjs` / `plugin-ops.mjs`）已删除（T6）：
   `src/` 下出现任一即 FAIL，不得以 re-export 壳恢复。
5. 子代理 S1/S2 的四处在线接缝必须调用下表中的边界函数。仅保留 import、在注释中提及或在旁边再写一套判断不算收口。

### 子代理兼容面（S4）

宿主还没有提供等价来源。移动的是格式知识，不是权限判断；下列依赖仍然存在：

| 核心调用点 → 边界 | 仍依赖的插件格式 | 核心保留 |
|---|---|---|
| `sessionRunIds` → `receiptRunIdCandidates` | 父会话 JSONL 中 `message` 的 `toolResult`，工具名 `subagent`；正文字符串或文本块中的 UUID（可能混有其他 ID） | 文件读取与缓存，按 run 目录、状态文件、归属与血缘复核。候选不是授权。 |
| `childSessionOf` → `stepSessionFileCandidates` / `stepSessionFileBase` | `status.json` 的 `steps[].sessionFile`；相对路径用绝对 `cwd`，否则用状态文件所在目录 | 校验 run ID、当前或祖先会话目录前缀及子会话头；基准目录不是授权根。 |
| `agentEntry` → `agentPanelFields` | `steps` 长度、首个对象步骤和 run 的 `label` / `title` / `agent`、`toolCount` / `turnCount`、`startedAt` / `lastUpdate` / `lastActivityAt` 和失败原因；缺计数为 `null` | 解码后读数、时长与时间展示、排序、完整索引、截断、归属和动作。 |
| `POST /v1/subagents/:runId/steer` → `encodeSubagentSteer` | 扩展命令 `/subagents-steer <runId>[ --child <childId>] <text>` | 请求校验、命令探测、写权、单次发送、`handled` 判定及脱敏审计。命令名可用于探测和审计，不在路由拼报文。 |

读侧还依赖插件的 run 根布局、`.active-runs` 标记、状态文件版本、`pid` / `bootId`、`sessionId` 和 workflow 容器引用；这些解码也在 `subagent-runs-compat.mjs`，不是公开协议。

**S3 未接线的重启采集与复核单列**：`captureSubagentHandoff` / `recheckSubagentHandoff` 仍保留，未接入 `admin.mjs`。`handoffHasSessionFile` 读取 `cwd`；`isWorkflowDerived` / `handoffModeOf` 读取步骤、工作流父 ID 与模式；`captureHandoffEntry` 读取首步、标签、代理、时间及输出/产物路径。门只在对应函数体内保留这些既有读取（`HANDOFF_READS`），没有为整个 `subagent-runs.mjs` 或整个重启段放行；共用的在线收集仍受检。不得据此恢复重启交接。

S4 是针对当前源码结构的静态回归门：去注释后按函数和子代理路由检查调用点、原始字段访问和拼参特征，区分已解码的 `fields` 与原始 `status`。不全仓禁用 `status`、`steps`、`--child`；原 wire 字面量仍连注释一起扫，白名单仍为空。`server.mjs`、`subagent-runs.mjs`、边界 `index.mjs` 和上述两个编解码模块缺失或为零字节时直接报错。改名、拆分调用点时同步调整锚点和副本用例。静态门不验证实参语义、动态生成的属性或跨函数数据流，仍须代码审查和行为测试。

## 3 契约口径与降级

- **依赖声明（T4/T9 收薄 + 保活简化轮 + 去插件化；0.87.1 复核保持）**：两份在役插件契约包在 `package.json#devDependencies` 声明，**保持宽松 `>=` 下限、不钉精确版本**
  （当前 `pi-mailbox >=0.18.0`、`pi-session-integrity >=0.12.0`，本轮未改下限、未引入新运行时依赖）；`pi-auto-unattended` 判活契约
  **已退役并从 devDependencies 移除**，`pi-auto-boot/contract` 随去插件化退场并移除 devDependencies；
  **不再有 hub 运行时依赖**，不随 `npm i -g pi-hub-server` 安装；`dependencies` 已清空（T6 / D5：协议
  也并入 `packages/protocol/`，不再是 npm 依赖）。
  实际装上版本从 `node_modules` 实测，由 `test/plugin-core-api.mjs` 核对（不在此写死版本号）。
- **缺包 fail-open / 明确报错**：`contracts.mjs` 对两份在役契约走 `createRequire` + try/catch。缺 `pi-session-integrity/core`
  ⇒ 退回 CLI `pi-session-integrity owner --json`，CLI 也不可用判「无指针」；
  缺 `pi-mailbox/contract` ⇒ 只有 inbox 投递调用抛明确错误，启动不受影响。
  插件侧判活契约与 boot 契约已退场，不再有对应 `CONTRACT_STATUSES` 键或加载分支。
- **宿主 peer 不随 hub 安装**：hub 闭包内插件包的 `@earendil-works/pi-coding-agent` peer 均标 `optional`
  （插件仓 C38 门锁定）；T4 后插件包连 `dependencies` 都不再进入发布安装树。
- **mailbox**：`mailboxRoot` / `writeMessage` 直接是 `pi-mailbox/contract` 的函数本体（identity 断言）；
  hub 侧唯一信箱调用点是 `contracts.mjs#sendMailboxMessage`（TTL 10min 是 hub 附加口径）。旧 env 别名已移除，只认 `PI_MAILBOX_DIR`。
- **integrity core**：`CORE_API_VERSION` 必须等于 `contracts.mjs#REQUIRED_CORE_API` 才启用；
  解析不到先退回 CLI `pi-session-integrity owner <session> --json`，CLI 也不可用 ⇒ 判「无指针」
  （fail-open 到 spawn）；版本不符 ⇒ 不按旧假设猜协议，同样判「无指针」。
- **旧插件侧判活保持退役（2026-12-27）＋ 通用宿主后台保活桥（2026-12-28）**：`auto-status.mjs` 仍不加载/薄调用
  `pi-auto-unattended/contract`（`autoStatus:"retired"`，`waiting` 恒 false、`expectWakeCount` 恒 0）；
  新增通用宿主保活：hub 自带扩展 `extensions/hub-tree.js` factory 装载 `session-liveness.mjs`，在 pi 内安装
  `Symbol.for("@agegr/pi-web/session-liveness/v1")` registry，provider 只返回当前会话是否有后台工作；
  扩展在 `session_start`/`agent_settled`/5s 轮询时经既有有序 RPC `extension_ui_request(setStatus)` 私有键发
  `hold/clear:<sessionId>`（`BACKGROUND_LEASE_MS=60s`），hub 在 `touch()` 前消费、不进 ring/SSE/seq/未读。
  非 active、未交棒且有有效租约 ⇒ `liveness:"parked"`/`parked:true`，免 `settled` 即时释放、`reap`、`evictIdle` 与自动更新；
  异常或跨会话 provider 不续租，失联后 60s 过期。协议形状与 `protocolVersion=1` 不变；
  `pi-auto-unattended` 仍不声明于 devDependencies。
- **宿主保活桥验收（可复跑，无真实模型/凭据）**：`node test/host-liveness.mjs`（真实扩展 factory + LiveSession/Registry，
  覆盖租约续期/失效、私有帧不入 ring/SSE、错误会话、provider 异常、fork/reload 清理、自动更新忙碌判定）；
  `node test/host-liveness-rpc.mjs`（隔离 HOME + loopback 假模型，真实 Pi + `pi-subagents` detached 后台派单：
  第一次 `agent_settled` 后 `held true` → 自动唤醒第二轮 → 最终 `held false` → `release settled`；需设置
  `PI_HUB_PI_BIN` 与 `PI_HUB_TEST_PROVIDER`，见测试文件头注释；加 `--long` 让真实后台任务等待超过首次租约期限，核验续期）。
- **sudo bridge / boot 面板 / handoff / 子代理端点已退场（去插件化）**：`sudo-bridge*.mjs`、`boot-config.mjs`、`handoff.mjs`、
  `ops.mjs` 与对应路由全部删除（`subagent-runs.mjs` 与 `/v1/subagents*` 按用户要求恢复，见顶部例外）；密码/确认统一走通用 `ui_request`（`masked`/`sensitive` +
  `POST /v1/sessions/:id/ui/:uiId`，掩码答案仍受 TLS/本机传输门）；`handoff-lineage.mjs` 只读血缘与 `handoffs.json` 口径按冻结保留；
  契约 legacy/stable 条目与 `protocolVersion=1` 不动。
- **owner 指针只读（经 `pi-session-integrity/core` 契约读取）**：`session-owner.mjs` 只读不写；owner/owner 指针的路径解析、
  判活、`mode` 翻译与锁残骸判定全部经 `contracts.mjs` 加载的 `pi-session-integrity/core` 契约（`CORE_API_VERSION === REQUIRED_CORE_API=3` 版本门；
  缺包/版本不符 fail-open 到 CLI `pi-session-integrity owner --json` 或判「无指针」），核心不自行实现指针格式；锁实现/抢锁/写 owner 归插件侧 `pi-session-integrity`
  （TODO 旧名 `pi-session-lock`）；`mode` 只认小写 `owner`/`viewer`，其余未知值按 `owner` 并在 `reason` 标记；
  锁目录残骸（锁龄 >5 s 或 holder pid 已死）只读判定，不改锁本身。
- **mailbox 经 `pi-mailbox/contract`**：`mailboxRoot` / `writeMessage` 直接是 `pi-mailbox/contract` 的函数本体；
  hub 侧唯一信箱调用点是 `contracts.mjs#sendMailboxMessage`（TTL 10min 是 hub 唯一附加口径）；缺包只让投递调用明确报错，启动不受影响。
- **`GET /v1/plugins` 边界**：该端点（`http.mjs#createPluginHttp` + 核心 `describePlugins` 注入）只返回通用 pi 资源只读清单与 hub 通用接缝，
  **不是**自研插件能力/权限/失败语义注册表；`GET /v1/plugins` 不声明也不查询任何插件能力或权限。per-plugin 能力与失败语义归插件自身，
  插件通过通用 `/v1/commands` + `/v1/sessions/:id/command` 原文透传与 `ui_request`/`ui_notify` 接入；已退场的 per-plugin 路由仍回 `404 no_route`。
- **`POST /v1/sessions/:id/lease` 不是插件能力**：它是 hub 核心 `server.mjs` 的**通用会话续租端点**（只续 `lastActivity`/重置空闲回收、绝不 spawn、
  回 `{ok,live,status}`），不经过 plugin-boundary，也不代表任何插件能力/权限；会话内窄令牌 `PI_HUB_TOKEN` 放行该通用端点。

## 4 允许债 / 允许例外

| 项 | 位置 | 理由与边界 |
|---|---|---|
| `OWNER_LOCK_STALE_MS = 5000` / 等待上限 `2000ms` 镜像 | `src/session-owner.mjs` | 插件 core 未导出这两个常量；仅用于只读判残骸/限时等待，抢锁/强夺仍是插件的事；插件改值须同步 |
| CLI 兜底命令字面量 `pi-session-integrity owner --json` | `src/session-owner.mjs` | 仅在 core 模块解析不到时用外部 CLI 拿同一份判定；不是模块加载，不绕过 `contracts.mjs` |
| `attach-relay-config.mjs` import `../config-dir.mjs` | `src/plugin-boundary/attach-relay-config.mjs` | 唯一允许的相对外部依赖：纯配置目录解析（无业务规则/无平台分支） |
| `http-error.mjs` 由核心 `registry.mjs` re-export | `src/registry.mjs` | core→boundary 单向纯类型依赖（无环），保持 `new HttpError` 的 `instanceof` 身份与既有导出名；边界不反向 import 业务核心 |
| 子代理在线读写仍需私有适配 | `src/plugin-boundary/subagent-runs-compat.mjs`、`subagent-steer-compat.mjs` | 宿主尚无等价运行清单与动作来源。核心保留文件读取、路径越界拒绝、归属/血缘、缓存 TTL、limit、排序、完整子会话索引和响应形状。未接线的重启采集仍有私有字段读取，不作为线上状态来源。回归：`test/subagents.mjs`、`test/subagents-child.mjs`、`test/subagent-steer.mjs` 及引导阴控。 |
| `rewind-pin` 编解码集中在边界 + 扩展同包相对 import | `src/plugin-boundary/rewind-pin.mjs`；`packages/live-relay/src/rewind.mjs` | 批次 B（D27 第 5 条）：核心 `attached-session.mjs` 经 barrel 复用，owner 侧扩展用同仓相对路径 `../../../src/plugin-boundary/rewind-pin.mjs` 复用同一真源（发布包 `files` 同时含 `src/` 与 `packages/live-relay/`，不形成双写）；缺 pin/非法 pin 保持上一 leaf 语义不变 |
| wire 字面量白名单为空 | `scripts/check-plugin-boundary.mjs` | 当前核心零命中；确需豁免时必须在脚本白名单条目写原因并在本节登记 |

> T4 移除了 `plugin-boundary/ops.mjs` 的 `node:child_process` 依赖与平台边界白名单条目；去插件化进一步删除
> `ops.mjs` 与 `boot-config.mjs`（`scripts/platform-boundary-whitelist-server.txt` 21 → 20 条）。
> T6 删除旧入口薄壳三文件，`check-plugin-boundary` 的「旧入口薄壳」判据收紧为「出现即 FAIL（清零）」。

## 5 机检门与测试

| 命令 | 判据 |
|---|---|
| `node scripts/check-plugin-boundary.mjs` | 核心零直连 + 子代理在线编解码 + 边界厚度/预算 + 旧薄壳；违例列 `文件:行` |
| `node scripts/check-plugin-boundary.mjs --selftest` | 临时副本分别注入原四类坏样本（核心直连插件包 / wire 字面量泄漏 / 子代理私有字面量泄漏 / 边界 import 核心）和接缝文件缺失、回执判断、面板/路径回读（含括号别名和空对象兜底）、重启例外扩张、路由拼参、移除边界调用；必须 rc=1 且命中对应文件和原因。合法同名用法与恢复后 rc=0。 |
| `node test/plugin-boundary.mjs` | 契约归一/降级、env 卫生/注入、attach-relay socket 入口 create/close、HTTP 只读 manifest/health、子代理编解码、barrel 与旧导出名 identity；不 spawn 真 pi |
| `node test/plugin-core-api.mjs` / `owner-attach.mjs` / `ui-confirm-timeout.mjs` | 插件契约与 UI 请求行为真集成（测试需本仓 devDependencies 已安装；缺依赖按原口径 77/SKIP 不算绿）；判活/等待旧测试已随插件保活退役移除 |
| `node scripts/check-platform-boundary.mjs --side server --root ..` | 平台 API 白名单：20 条（`ops.mjs` / `boot-config.mjs` 已删除） |
| `bash scripts/gate.sh --fast` | 以上边界 step 已并入单入口门（去插件化删除的 bridge/boot/handoff/plugin-ops 测试步骤已移出；子代理 `subagents*`/`subagent-steer`/`web-subagent` 已恢复接入） |

`attach-relay.mjs` 由 `attach-relay-config.mjs` 拆分以满足单文件 ≤500 行预算；`subagent-runs-compat.mjs`、`subagent-steer-compat.mjs` 与 `rewind-pin.mjs` 同在 ≤500 行预算内；`contracts.mjs` 是两份在役插件契约的唯一加载点
（`pi-auto-unattended` 判活契约已退役、`pi-auto-boot` 契约随去插件化退场），勿再在核心就地补实现。

## 6 T9 迁移状态（插件侧协同，maintenance-slim-r2）

> **历史记录（已被 2026-12-27 去插件化收口取代）**：下表记录 T9 当时的落地态；随后 C-2 收口删除了 sudo bridge / boot-config /
> handoff / ops 的服务端实现与路由已删除（subagent-runs 已按用户要求恢复），其余契约条目冻结保留。新状态以本文件顶部与 §1–§5 为准。

**2026-12-27 落地态**：插件侧已实际落盘、提交并推送（`pi-plugins-src` main `018efa4a`），且本轮用 keyring 凭据完成 npm 发版：
`pi-auto-core@0.5.0`、`pi-auto-boot@0.2.0`、`pi-mailbox@0.18.0`、`pi-auto-unattended@7.7.0`、
`pi-peer-agent@0.9.0`、`pi-agent-handoff@0.15.0`、`pi-sudo-gate@0.1.0`、`pi-plugins-ecosystem@0.3.44`；
插件仓 `tools/verify.sh --tests` 11/11 全 PASS（各包实测：sudo-gate 9 / boot 29 / core 51 / auto 151 / peer 73 / handoff 160 / mailbox 165）。
历史规划回执见 `docs/archive/maintenance-slim-r2/T9-REPORT.md`；本轮已完成的 hub 侧消费面与剩余项如下：

| 能力 | hub 本轮落地（2026-12-27） | 插件侧已发版 | 剩余 / 下一协议批次 |
|---|---|---|---|
| auto 判活策略 | **旧插件契约已退役（2026-12-27）＋ 通用宿主保活桥（2026-12-28）**：`src/auto-status.mjs` 不加载 `pi-auto-unattended/contract`；`workingStateOf`/`livenessOf` 判 active/parked/inactive；`src/plugin-boundary/session-liveness.mjs` 安装通用 registry + 私有 RPC 租约（60s TTL、5s 续租），活跃/后台保活均不回收，无待办且本轮 `settled` 即释放（沿用 `reap` reason）；`pi-auto-unattended` 仍不在 devDependencies | `pi-auto-unattended@7.7.0`（仅历史记录，不再是 hub devDependency） | 协议只增字段形状保留（`parked` 计宿主保活、`waiting=false`/`expectWakeCount=0`/`autoStatus:"retired"`）；`pi-subagents@0.91.0` 已实现该通用 registry；下一协议版本再评估是否清理兼容字段 |
| mailbox 入口 | 维持 `contracts.mjs#sendMailboxMessage` 唯一薄调用（`writeMessage` 插件函数本体，`from` 默认 `pi-hub`、`expiresAt=now+10min`）；devDependencies `>=0.18.0`；插件 CLI 已可显式 `--expires-at`（`contractVersion:2` 未变） | `pi-mailbox@0.18.0` | hub 不新增运行时依赖、不改调用形态（继续走 `pi-mailbox/contract` 入口）；无需协议变更 |
| boot 面板/开机名单 | **【已被去插件化取代：`boot-config.mjs` 与 4 个 boot 路由已删除，契约仅冻结保留】** **已改薄调用 + 端点标 legacy（2026-12-27 续作）**：`src/boot-config.mjs` 不再内嵌 1100 行实现，改为经 `contracts.mjs#requireBootContract` 薄调用插件 `pi-auto-boot/contract`，插件 `HttpError` 映射回 hub `HttpError`；4 个 boot 端点在 `packages/protocol/endpoints.json` 标 `status:"legacy"`（`protocol` 1.21.0；`protocolVersion=1` 不变）；`boot-gui.mjs` 6 个阴控锚点改指向临时复制的插件 contract（语义未减，均红）；`pi-auto-boot` 加入插件边界禁直连面与 devDependencies | `pi-auto-boot@0.2.0`（`./contract` 纯 Node 出口：readBootList/saveBootList/readBootInbox/saveBootInbox/validateBootList + BOOT_* 常量） | 下一协议版本再决定 boot 端点只读化/删除；web 侧 boot 面板消费面随后续客户端版本迁移（当前 legacy 仍可用） |
| handoff/血缘 | **【已被去插件化取代：`handoff.mjs` 与 `/v1/handoff` 路由已删除，`handoff-lineage.mjs` 冻结保留】** **`/v1/handoff` 两端点标 legacy（2026-12-27 续作）**：`GET/POST /v1/handoff` 在 `endpoints.json` 标 `status:"legacy"`（保留一个发布周期）；`handoff.mjs` / `handoff-lineage.mjs` 冻结不动；血缘只读派生未动 | `pi-peer-agent@0.9.0` + `pi-agent-handoff@0.15.0`：主传输改通用 `GET/POST /v1/sessions` + `prompt`（含 `hubReadLineage` 只读血缘），403/404/405 自动回退旧 `/v1/handoff` | **窄令牌兼容修复（2026-12-28，替代原 D17）**：去插件化删除 `/v1/handoff` 后窄令牌调用通用 `GET/POST /v1/sessions` 回 403 → 回退 `/v1/handoff` 又 404（`hubProvider` 不可用 / `hub_too_old`）。修复 = `src/session-token.mjs` 白名单改为通用会话面：`GET /v1/sessions`（受限探活形状，不回会话行）/ `POST /v1/sessions`（通用建/续会话）+ 既有 `POST /v1/sessions/:id/{prompt,abort,lease}`；仍禁 settings/files/export/login/pair/plugins/commands/`sessions/:id/command` 等宽面。**不恢复 `/v1/handoff`**（仍 404；契约 handoff 两条 `sessionToken:false`）；`handoffs.json` 写侧暂留（仅 fork 路由写，字段面冻结；hub 交接 spawn 不写 pi 头 `parentSession`，停写会丢 `handedOffTo`/`kind`/`goal` 血缘），待 pi 支持 parentSession 或后续协议批次再定收薄/随端点删除 |
| sudo bridge | **【已被去插件化取代：`sudo-bridge*.mjs` / `/bridge/:reqId` / bridge env / `hub-sudo-gate.js` 已删除；`ui_request` masked/sensitive + 传输门保留】** **第一阶段已落（2026-12-27，协议 1.22.0）**：`ui_request` 的 `input` 加 additive `masked`/`sensitive`（boolean，缺省 false；`src/pi-session.mjs#uiRequestEvent` 只透传标志不碰答案，web `ui-request.js` 在 `masked:true` 渲染 `type=password` 密码框、不回显/禁自动填充）；bridge 端点 `session-bridge-answer`、事件 `bridge_request`/`bridge_resolved`、错误码 `unknown_bridge_request`/`invalid_bridge_answer`/`insecure_bridge_transport` 在契约与 `docs/PROTOCOL.md` 标 `status:"legacy"`（保留一个发布周期，`protocolVersion=1` 不变）；`sudo-bridge*.mjs` / bridge env / `/bridge/:reqId` / `extensions/hub-sudo-gate.js` **仍冻结开启**（安全断言不降级：关掉会隐藏 `sudo_exec`；`test/ui-confirm-timeout.mjs` 补 ui_request 掩码密码不落日志/不进 ring/snapshot 断言，原 bridge 5 套安全回归全保留）；**android 消费端已收口（2026-12-27）**：薄壳只承载服务器同源 web（不内嵌业务副本），`masked/sensitive` 密码框由 web `ui-request.js` 渲染，shell 静态门 S10 锁死零旁路/无旧原生依赖（见下） | `pi-sudo-gate@0.1.0`：两步 `ctx.ui.confirm`→`ctx.ui.input`（additive 传 `masked/sensitive`，老宿主忽略）、不建 socket、拒绝/取消/空密码/超时/非 TLS 非本机 403 一律 fail-closed、密码仅内存+`sudo -S` stdin | 第二阶段（下一协议批次）：删端点/事件/错误码 + `sudo-bridge*.mjs` 三文件 + 4 env + `hub-sudo-gate.js`（安全断言迁到 `ui_request` 路径，不得删；窄令牌范围见 handoff/血缘 行）；C-2 裁定后执行 |


### T9 第二阶段：安全断言迁移与退场准备（2026-12-27）

#### 裁定结论（本批边界）

- **C-1 = 方案 A（已定）**：契约里的 bridge legacy 条目**保留不删**——端点 `session-bridge-answer`
  （`POST /v1/sessions/:id/bridge/:reqId`）、事件 `bridge_request`/`bridge_resolved`、错误码
  `unknown_bridge_request`/`invalid_bridge_answer`/`insecure_bridge_transport` 继续以 `status:"legacy"`
  留在 `packages/protocol/` 与 `docs/PROTOCOL.md`；`protocolVersion=1` 不变，`endpoints.json`/锁文件本轮不动。
- **C-2 未决（本批不得删）**：`src/plugin-boundary/sudo-bridge*.mjs` 三文件、`PI_HUB_SUDO_BRIDGE`、
  4 个 bridge env（`PI_ARCHIMEDES_BRIDGE*`）、`extensions/hub-sudo-gate.js`、`/bridge/:reqId` 路由与
  `bridge-*.mjs`/`sudo-gate.mjs` 五套测试**全部保留运行**；`PI_HUB_SUDO_BRIDGE=gate` 的
  hide+block **fail-closed 降级门不得关闭**（关掉等于隐藏/放开 `sudo_exec`）。删桥与否留待 C-2 决定。

#### 安全断言映射表（bridge → ui_request 路径）

| bridge 断言（原测试） | ui_request 路径落点 | 状态 |
|---|---|---|
| 端点鉴权：无凭据/错凭据拒绝且不消费 pending（`bridge-endpoint` 走 Bearer，其余路由鉴权由通用中间件保证） | `test/ui-answer-endpoint.mjs`：`POST /v1/sessions/:id/ui/:uiId` 无凭据/错 Bearer → 401 `unauthorized`，不消费 pending、不写回 pi | 已覆盖（本轮新增） |
| CSRF：cookie 登录态写缺/错 `x-pi-csrf` → 403 `csrf`（`web-auth` 通用中间件） | `test/ui-answer-endpoint.mjs`：cookie 缺/错 CSRF → 403 `csrf`，不消费 pending；cookie+CSRF 合法回答 → 200 | 已覆盖（本轮新增） |
| 非法体 400 `invalid_bridge_answer`（形态/kind 不符）且不消费 pending（`bridge-endpoint`） | `test/ui-answer-endpoint.mjs`：空对象/非布尔 confirmed/非字符串 value/`cancelled:false` → 400 `invalid_ui_answer`，非 JSON → 400 `invalid_json`，均不消费 pending | 已覆盖（本轮新增） |
| 未知/过期/已答 → 409 `unknown_bridge_request`，首个答案胜出（`bridge-server`/`bridge-endpoint`） | 未知：`test/ui-answer-endpoint.mjs` + `test/smoke.mjs` HTTP 409 `unknown_ui_request`；过期：`test/ui-confirm-timeout.mjs` + `test/ui-bridge.mjs`（真 timeout+5s 后 409）；post-answer 不可重放：`test/ui-answer-endpoint.mjs` + `test/ui-bridge.mjs`（再答 409 + 不产第二帧） | 已覆盖 |
| 超时 fail-closed：到期主动回 cancelled/默认值（`bridge-server` TTL） | `test/ui-confirm-timeout.mjs`：`timeout+5s` 后 hub 主动回 `cancelled:true`（confirm/select/input/editor 全覆盖），无 timeout 默认 15min，stdin 关闭只记日志 | 已覆盖 |
| 密码答案红线：日志/响应体/ring/snapshot/SSE 回放均不含哨兵（`bridge-server`/`bridge-endpoint`/`bridge-e2e`） | `test/ui-confirm-timeout.mjs`（ring/snapshot/日志/ui_request 事件负载）；`test/ui-answer-endpoint.mjs`（HTTP 回答后日志/ring/snapshot 红线）；`test/ui-request-masked.mjs`（web DOM/storage/console 红线） | 已覆盖（本轮补端点面） |
| 答案只写回发起方（不串流） | `test/ui-answer-endpoint.mjs`：确认 pi stdin 仅收到一帧 `extension_ui_response{id,value}`，重放不产第二帧 | 已覆盖（本轮新增） |
| 客户端掩码渲染：`type=password` + `autocomplete=new-password`、无 name/id/form、不落 storage/console/DOM（`bridge-client` W2/W4） | `test/ui-request-masked.mjs`：`masked:true`/`sensitive:true` 渲染密码框；缺省 `type=text`；editor 仍 textarea；源文件阴控锚点 | 已覆盖 |
| 会话非 live/旧 id → 404 `not_live`（`bridge-endpoint` H/I） | `test/ui-answer-endpoint.mjs`：非 live 会话 → 404 `not_live`；fork/rekey 后旧 id 走同一 `registry.get` 判定（未重复单测） | 已覆盖（rekey 未重复） |
| 传输门：密码答案要求 TLS 或本机（`x-forwarded-for` 回环必 403），逃生阀 `PI_HUB_ALLOW_PLAINTEXT_SUDO_PASSWORD` 默认 off（`bridge-endpoint`） | **无直接对应**：`ui_request` 掩码答案当前只受通用 HTTP 鉴权/TLS 部署口径约束，未复刻 bridge 专用 `bridgePasswordTransportAllowed` 门 | 未迁移（待 C-2 决定，见下） |

#### 第二阶段剩余清单（待 C-2 裁定，不擅动）

1. **C-2 决定删桥范围**：是否删除 `sudo-bridge.mjs` / `sudo-bridge-protocol.mjs` / `sudo-bridge-request.mjs`、
   `PI_HUB_SUDO_BRIDGE`（active/gate/off 三态语义）、4 个 bridge env、`extensions/hub-sudo-gate.js`、
   `POST /v1/sessions/:id/bridge/:reqId` 路由与 `bridge-server/endpoint/client/e2e` + `sudo-gate` 测试。
2. **C-2 决定降级门去留**：`PI_HUB_SUDO_BRIDGE=gate` hide+block 是当前唯一的 fail-closed 降级门；
   删桥前必须给出替代（例如依赖 `pi-sudo-gate` 插件统一 gate），否则不得删。
3. **传输门口径**（本轮映射表标「未迁移」项）：若删 bridge，需明确 `ui_request` 掩码答案是否要求
   TLS/本机或沿用通用鉴权，不得静默放宽。
4. ~~**android 消费端**：补 `ui_request` `masked:true` 密码框渲染~~ **已收口（2026-12-27）**：D10/D18 薄壳只承载服务器同源 web，密码框由 web `ui-request.js` 渲染（`type=password` + `autocomplete=new-password`）；薄壳侧零旁路、零旧原生依赖，由 `pi-hub-android/shell/scripts/shell-check.mjs` S10 + `--selftest` 阴控锁死。仍不得删 `ui_request` 路径。
5. **契约清理（下一协议批次）**：仅在 C-2 决定删桥后，才按方案 A 的 legacy 生命周期删
   `session-bridge-answer`/`bridge_request`/`bridge_resolved`/3 个 bridge 错误码；本轮保留不动。

#### 未来删桥前置条件（全部满足才可动手）

1. **C-2 已裁定**（删桥范围 + 降级门替代方案）并落盘记录；
2. android + web 双端均已不依赖 `bridge_request`/`bridge_resolved`/`session-bridge-answer`
   （android 消费面按 T7/D10 口径另有复验）；
3. 安全断言全部迁移并在 fast 门跑绿：`test/ui-answer-endpoint.mjs`、`test/ui-confirm-timeout.mjs`、
   `test/ui-request-masked.mjs`、`test/events-passthrough.mjs` + 原 bridge 断言在删桥前仍全绿；
4. **`node scripts/check-protocol-diff.mjs` 不得报 breaking**：删除契约 legacy 条目必须走下一协议批次评审
   （`protocolVersion=1` 不变口径下，不得在 diff 上出现 breaking；否则先按 additive/兼容方案处理）；
5. `node scripts/check-protocol.mjs`、`bash scripts/gate.sh --fast` 全绿（FAIL=0）；
6. 会话窄令牌范围按「窄令牌兼容修复（2026-12-28）」口径执行（`session-token.mjs` 白名单 = 通用会话探活/建会话/prompt/abort/lease；宽面仍禁，改范围须同批同步契约 `sessionToken`、文档与测试；不再沿用原 D17「不放宽到 `POST /v1/sessions`」）。

#### T9 android 消费端收口（masked/sensitive，2026-12-27）

- **形态**：按 D10/D18，`pi-hub-android/shell` 只加载用户配置的服务器同源 web（`MainActivity.kt`：`wv.loadUrl(base)`；仅 selftest 加载 `assets/smoke.html`），不内嵌/不复制 `packages/web` 业务源码；`assets/` 恰为 `shell-shim.js` / `smoke.html` / `smoke.js`。
- **渲染落点**：`packages/web/ui-request.js`（`masked:true` 或 `sensitive:true` ⇒ `input.type=password` + `autocomplete=new-password`、无 name/id、提交后 DOM 移除、哨兵不落 storage/console）由 `pi-hub-server/test/ui-request-masked.mjs` 覆盖（11 项 PASS，含源文件阴控）。
- **无旁路 / 无旧原生依赖**：`pi-hub-android/shell/scripts/shell-check.mjs` 新增 **S10** 静态门（11/11 PASS，selftest 12 组坏样本必红）：薄壳 Kotlin+assets 零 `ui_request`/`ui-request`/`session-ui-answer`/`masked`/`sensitive`/`type=password` 命中；`assets` 三件固定；`settings.gradle.kts` 仅 `:app`、`build.gradle.kts` 无 `project(...)`、无旧原生包 `import dev.pi.hub.<非shell>`。旧原生 `pi-hub-android`（v1.x 历史，Compose `UiRequestOverlay` 尚无 masked 分支）不在薄壳构建/运行路径内；若未来恢复原生端需单独补掩码渲染，当前不作为发布客户端（复用公开仓出 v2+ 薄壳 APK）。
- **门禁证据**：`bash pi-hub-android/shell/scripts/gate.sh --all` PASS（静态门 + selftest + `:app:testDebugUnitTest` + `:app:assembleDebug`，FAIL=0 SKIP=0）；`node pi-hub-server/test/ui-request-masked.mjs` OK。真机冒烟 `device-smoke.sh` 本次未重跑：P40 Pro（`MDX5T20730009849`）已装正式签名 `dev.pi.hub.shell`，debug 签名覆盖报 `INSTALL_FAILED_UPDATE_INCOMPATIBLE`，按约定不卸载用户既有 App；薄壳路径未改渲染逻辑，以 web 单测 + S10 静态门 + JVM 单测为证。归档摘要见 `docs/archive/maintenance-slim-r2/T9-ANDROID-MASKED-CLOSEOUT.md`。
