# 插件桥接边界（PLUGIN BRIDGE）

**状态**：repo-slim-r1 G2 起，所有 hub ↔ 插件接缝统一从 `pi-hub-server/src/plugin-boundary/` 进出。
本文件只描述边界模块、核心禁入规则、允许债与机检门；不再维护「哪个核心文件散落 import 了哪个插件包」的旧表。

## 1 边界图

```
核心（src/server.mjs / pi-session.mjs / attached-session.mjs / session-owner.mjs / auto-status.mjs …）
    │  只通过 ./plugin-boundary/index.mjs（或业务包装层直连 boundary/contracts.mjs）
    ▼
src/plugin-boundary/
    ├─ index.mjs                唯一 barrel：语义导出 + createPluginBoundary(deps)
    ├─ contracts.mjs            插件契约唯一加载/版本门/诊断（mailbox / integrity core / auto contract）
    ├─ env.mjs                  子进程插件 env 组装与 bridge env 卫生（PI_HUB* / bridge / sudo gate）
    ├─ sudo-bridge.mjs          sudo bridge Unix socket 服务端（原 bridge-server.mjs 协议面）
    │   ├─ sudo-bridge-protocol.mjs  帧常量/回答校验/目录与 socket 卫生
    │   └─ sudo-bridge-request.mjs   request 帧参数/绑定/顺序校验（纯逻辑）
    ├─ attach-relay.mjs         attach live-relay Unix socket 服务端（原 attach-relay-server.mjs）
    │   └─ attach-relay-config.mjs   发现/鉴权/目录/token/帧解析
    ├─ ops.mjs                  插件管理子进程边界（npm/git/pi CLI argv/超时/串行/分类）
    ├─ http.mjs                 插件面 HTTP 薄适配（/v1/handoff、/v1/plugins*、health 插件字段）
    └─ http-error.mjs           共享 HttpError 纯类型（registry.mjs re-export 保持身份）
```

### 边界模块职责（薄适配，不放业务规则）

| 模块 | 职责 | 主要消费方 |
|---|---|---|
| `contracts.mjs` | `pi-mailbox/contract` 静态 import 与身份透出；`pi-session-integrity/core` / `pi-auto-unattended/contract` 的 `createRequire` 解析、版本门、`CORE_STATUS`/`CONTRACT_STATUSES`；core 原语薄包装 | `session-owner.mjs`、`auto-status.mjs`、`index.mjs` |
| `env.mjs` | `stripBridgeEnv`/`bridgeEnvFor`/`sudoBridgeDisabled`/`liveSessionEnv`：无条件剥离继承 bridge env，仅 active 时注入 4 个 bridge env；`PI_HUB`/`PI_HUB_BOOT`/`PI_HUB_URL`/`PI_HUB_TOKEN` 注入与 `PI_HUB_SUDO_BRIDGE` 三态（active/gate/off） | `pi-session.mjs`、`rpc-once.mjs`（经 `index.mjs`）、`index.mjs` |
| `sudo-bridge.mjs` | 连接/帧/绑定/超时/结算生命周期；回答校验与目录卫生在 protocol/request 子模块；日志与 onResolved 永不含密码答案 | `pi-session.mjs`（经 `index.mjs`） |
| `attach-relay.mjs` | per-session 单飞连接、hello epoch、ops 协商、ping/ack、control `rewind` 单飞与超时；路径/token/帧解析在 config 子模块 | `server.mjs`、`attached-session.mjs`（经 `index.mjs`） |
| `ops.mjs` | `GET /v1/plugins/search` 与 `POST /v1/plugins/install|remove` 的唯一子进程出口：固定 argv、`shell:false`、硬超时、非交互 env、主机串行、错误码映射 | `http.mjs`、`index.mjs#createPluginBoundary` |
| `http.mjs` | 请求字段 → 核心调用 → 响应/错误映射；`/v1/handoff` 201/200、`/v1/plugins*` 体校验、`/v1/health` 插件字段；路由/鉴权/CSRF 仍在 `server.mjs` | `server.mjs` |
| `index.mjs` | 唯一 barrel；`createPluginBoundary(deps)` 绑定核心注入（`describePlugins`/`handoff*`/`onHandoffCreated`）后返回 `{ pluginOps, http }` | `server.mjs`、`pi-session.mjs`、`attached-session.mjs` |

**旧入口薄壳**（只 re-export，不含实现；新代码请从 `plugin-boundary/index.mjs` 取）：
`src/bridge-server.mjs` → `sudo-bridge.mjs` + `env.mjs`；`src/attach-relay-server.mjs` → `attach-relay.mjs`；
`src/plugin-ops.mjs` → `ops.mjs`。

**薄层边界口径**：边界 = hub↔插件唯一入口 + 两个本机 Unix socket 协议实现（sudo bridge / attach live-relay）
与插件管理子进程、契约加载、env 组装、HTTP 字段映射；**业务规则仍在核心**（会话归属/回收、handoff 能力与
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
4. 旧入口薄壳（`bridge-server.mjs` / `attach-relay-server.mjs` / `plugin-ops.mjs`）存在时只能
   `export … from`，不得含实现。

## 3 契约口径与降级

- **依赖声明**：`package.json` 对三份插件契约包不锁精确版本（`latest`/范围；当前下限
  `pi-auto-unattended >=7.6.1`、`pi-mailbox >=0.16.1`、`pi-session-integrity >=0.12.0`）；实际装上版本从
  `node_modules` 实测，由 `test/plugin-core-api.mjs` 核对契约常量（不在此写死版本号）。
- **宿主 peer 不随 hub 安装**：hub 闭包内插件包的 `@earendil-works/pi-coding-agent` peer 均标
  `optional`（插件仓 C38 门锁定），`npm install pi-hub-server` 不再拉入 pi-coding-agent 与整套 LLM SDK
  （安装树从 ~178 MB 降到 MB 级）；真实 pi 宿主加载插件不受影响。
- **mailbox**：`mailboxRoot` / `writeMessage` 直接是 `pi-mailbox/contract` 的函数本体（identity 断言）；
  解析失败即启动失败，不退回自造路径。旧 env 别名已移除，只认 `PI_MAILBOX_DIR`。
- **integrity core**：`CORE_API_VERSION` 必须等于 `contracts.mjs#REQUIRED_CORE_API` 才启用；
  解析不到先退回 CLI `pi-session-integrity owner <session> --json`，CLI 也不可用 ⇒ 判「无指针」
  （fail-open 到 spawn）；版本不符 ⇒ 不按旧假设猜协议，同样判「无指针」。
- **auto contract**：`auto-status.mjs` 接受旧版兼容表（`SUPPORTED_AUTO_CONTRACT_VERSIONS`），
  新字段 additive（`waiting`/`expectWake[]`）；坏 contract / 解析失败 / 身份不符 / 坏 JSON
  一律 fail-open（`parked=false`、`exempt=false` 方向回到现状，不因插件没装而误免回收）。
- **owner 指针只读**：`session-owner.mjs` 只读不写；`mode` 只认小写 `owner`/`viewer`，其余未知值
  按 `owner` 并在 `reason` 标记；锁目录残骸（锁龄 >5 s 或 holder pid 已死）只读判定，不改锁本身。

## 4 允许债 / 允许例外

| 项 | 位置 | 理由与边界 |
|---|---|---|
| `OWNER_LOCK_STALE_MS = 5000` / 等待上限 `2000ms` 镜像 | `src/session-owner.mjs` | 插件 core 未导出这两个常量；仅用于只读判残骸/限时等待，抢锁/强夺仍是插件的事；插件改值须同步 |
| CLI 兜底命令字面量 `pi-session-integrity owner --json` | `src/session-owner.mjs` | 仅在 core 模块解析不到时用外部 CLI 拿同一份判定；不是模块加载，不绕过 `contracts.mjs` |
| auto 版本表/最小版本常量留在 `auto-status.mjs` | `src/auto-status.mjs` | 与 `contracts.mjs#loadAutoContract` 分离：版本接受表参与现有变异测试锚点，加载仍在边界 |
| `plugin-boundary/ops.mjs` 使用 `node:child_process#spawn` | `src/plugin-boundary/ops.mjs` | 插件管理 CLI 边界必需；已按 A7 登记在 `scripts/platform-boundary-whitelist-server.txt` |
| `attach-relay-config.mjs` import `../config-dir.mjs` | `src/plugin-boundary/attach-relay-config.mjs` | 唯一允许的相对外部依赖：纯配置目录解析（无业务规则/无平台分支） |
| `http-error.mjs` 由核心 `registry.mjs` re-export | `src/registry.mjs` | core→boundary 单向纯类型依赖（无环），保持 `new HttpError` 的 `instanceof` 身份与既有导出名；边界不反向 import 业务核心 |
| wire 字面量白名单为空 | `scripts/check-plugin-boundary.mjs` | 当前核心零命中；确需豁免时必须在脚本白名单条目写原因并在本节登记 |

## 5 机检门与测试

| 命令 | 判据 |
|---|---|
| `node scripts/check-plugin-boundary.mjs` | 核心零直连 + 边界厚度/预算 + 旧薄壳；违例列 `文件:行` |
| `node scripts/check-plugin-boundary.mjs --selftest` | 临时副本注入三类坏样本（核心直连插件包 / wire 字面量泄漏 / 边界 import 核心）必 rc=1；恢复后 rc=0 |
| `node test/plugin-boundary.mjs` | 契约归一/降级、env 剥离/注入、两个 socket 入口 create/close、HTTP 适配错误映射、旧导出名 identity；不 spawn 真 pi |
| `node test/plugin-core-api.mjs` / `pi-auto-contract.mjs` / `owner-attach.mjs` / `auto-waiting.mjs` / `ui-confirm-timeout.mjs` / `ui-bridge.mjs` | 插件契约与桥接行为真集成（缺依赖/真 pi 按原口径 77，SKIP 不算绿） |
| `node scripts/check-platform-boundary.mjs --side server --root ..` | 平台 API 白名单：`plugin-boundary/ops.mjs` 登记在册 |
| `bash scripts/gate.sh --fast` | 以上边界 step 已并入单入口门 |

`sudo-bridge.mjs` 由 `sudo-bridge-protocol.mjs` / `sudo-bridge-request.mjs` 拆分、`attach-relay.mjs` 由
`attach-relay-config.mjs` 拆分，以满足单文件 ≤500 行预算；`contracts.mjs` 是三份插件契约的唯一加载点，
勿再在核心就地补实现。
