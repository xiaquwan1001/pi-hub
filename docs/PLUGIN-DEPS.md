# hub 对 pi 插件/扩展的依赖与参与面（台账）

> 批次：第十批 lane P1（2026-12-06）。范围：`pi-hub/` 服务端。
> 插件仓 `~/pi-plugins/**` 只读；本文件的 `core.mjs:行` 以**本机 0.7.1（`15fc6c7`）**为准，
> 插件升级后行号会漂，符号名与 `CORE_API_VERSION` 才是契约。
> 机器可执行的断言：`test/session-lock-compat.mjs`（版本闸门）、`test/lock-conformance.mjs`（落盘协议一致性，
> 插件与内置实现跑同一批夹具逐条比对）、`test/no-plugin.mjs`（**无插件矩阵**：隔离副本不带 node_modules
> 跑 import/claim/conflict/release/serve+/v1/health，再用假 fixture 跑同一批证明插件通道没坏）、
> `test/lock-plugins.mjs`（参与面健壮性 + 显式指针配错口径）。

## 0. 一句话结论

hub 只在**一个插件**上有代码级**互通面**：`pi-session-lock` 的 `core.mjs`（进程外 import，不是扩展）。
它**不是依赖**：`package.json` 不声明它，没装时 hub 用自带的 `src/session-lock-fallback.mjs` 完整工作
（hub 内多端/多会话互斥、`409 session_locked`、锁交还全部照常）；装了才多一项能力 —— **与桌面 pi
共用同一份锁**。插件 0.6.0 冻结的 `CORE_API_VERSION` 由 `src/session-lock.mjs` 强制校验，
不匹配就不用插件并打一行原因（`lockSource` 回到 `fallback`）。

**耦合面已经收成两条**（2026-12-06 lane lock-decouple）：①`core.mjs` 的消费面（7 个符号 + API 版本），
②**落盘协议** —— 锁目录命名、`owner.json` 字段、`dead` 才能回收。第 ② 条以前是"两份实现靠人眼对齐"，
现在常量只有一份（`src/lock-protocol.mjs`），差异由 `test/lock-conformance.mjs` 用同一批夹具
（none/live/dead/重启/跨主机/pid 复用/缺 owner/坏 JSON/缺 pid）跑两边逐条比对，漂了就红。
其余 7 个 host 包与 `extensions/` 3 项对 hub **没有代码依赖**：它们只跑在 hub spawn 的 pi
子进程里（`all` 模式由 pi 自己发现），hub 对它们的参与面是「只读清单 + 透传 `-e`」。

## 1. 依赖契约：`pi-session-lock` 的符号

`src/session-lock.mjs` 是唯一转发层；`REQUIRED_CORE_EXPORTS` 要求 7 个函数、
`SUPPORTED_CORE_API = 1` 是 hub 能消费的冻结版本 —— 两个常量现在都只在 `src/lock-protocol.mjs`
定义（fallback 与加载器的同一个真源），`session-lock.mjs` 从那里 import。

**自动发现只认三种安装布局**（`lockProto.lockCoreCandidates`，每条都带理由，`test/lock-conformance.mjs`
钉死这个集合）：①本包依赖解析命中（你自己 `npm i pi-session-lock`）②`<prefix>/lib/node_modules`
并列全局安装 ③pi 自己的包目录 `~/.pi/agent/npm/node_modules`。**不再扫作者本机的仓目录布局**（原先的
`~/pi-plugins/pi-session-lock` 与同级 checkout 两条已删）——发布包不该在用户 home 里找别人的源码仓。
插件只在源码仓里（没装进上述任一位置）时，用 `PI_HUB_SESSION_LOCK_CORE=/path/to/core.mjs` 显式指；
`pi-hub doctor` 与 `serve` banner 在 `fallback` 分支会打出这行提示。

**显式指针 = 用户点名**：`PI_HUB_SESSION_LOCK_CORE` 指到不存在的文件/目录时**不再顺着上面这张表往下猜**，
而是进 `lockSource: "error"`：`serve`/`doctor` 打一行明确错误并以非 0 退出，锁操作（`claim`/`peek`/
`release`/…）抛同一条错误；**绝不静默换成内置锁**（那会让用户以为在共享锁，其实没有）。
import 期仍然不 throw —— `src/session-lock.mjs` 被所有子命令共享，import-time throw 会连带打死
`pi-hub token` / `-h` / `status`；这条不变量由 `test/no-plugin.mjs` + `test/lock-plugins.mjs` 钉住。

| 插件符号（0.7.1） | hub 侧使用点 | hub 缺失时的行为 | 备注 |
|---|---|---|---|
| `CORE_API_VERSION`（`core.mjs:35`） | `src/session-lock.mjs` 校验 | 缺失/≠1 ⇒ 不用插件（内置锁）+ 一行原因 | 0.6.0 起冻结；「不匹配就自己降级，不要猜算法」 |
| `claim(sessionFile, opts)`（`core.mjs:205`） | `src/pi-session.mjs:112`（写前 / spawn 窗口认领） | fallback `claim`（`src/session-lock-fallback.mjs:143`） | owner 带 `source:"pi-hub"`、`idleYield:true`、写者 pid |
| `peek(sessionFile, opts)`（`core.mjs:262`） | `src/pi-session.mjs:98`（attach 前冲突检查）、`src/server.mjs:1517`（删会话前判活） | fallback `peek`（`src/session-lock-fallback.mjs:202`） | 只读，不创建锁目录 |
| `release(dir)`（`core.mjs:278`） | `src/pi-session.mjs:135`（`#releaseLock`）、退出口 `:484` | fallback `release`（`src/session-lock-fallback.mjs:215`） | 只释放自己 claim 的目录 |
| `lockDirFor(sessionFile)`（`core.mjs:170`） | `test/lock-per-turn.mjs:42`、`test/smoke.mjs`（断言锁路径） | fallback `lockDirFor`（`src/session-lock-fallback.mjs:102`） | 生产代码不直接调，但测试与排障要它 |
| `identity()`（`core.mjs:113`） | 无生产调用 | fallback `identity`（`src/session-lock-fallback.mjs:86`） | 保留在 `REQUIRED` 是为了「插件/fallback 可整体互换」 |
| `classify(owner)`（`core.mjs:185`） | 无生产调用（`peek` 内部已用） | fallback `classify`（`src/session-lock-fallback.mjs:123`） | 同上 |
| `readOwner(dir)`（`core.mjs:176`） | 无生产调用；`test/lock-fallback.mjs:91` | fallback `readOwner`（`src/session-lock-fallback.mjs:114`） | 同上 |

**上报口径**（`src/server.mjs` 的 `sessionLockInfo()`，`/v1/health.sessionLockInfo`）：

| 字段 | plugin 分支 | fallback 分支（默认） | error 分支（显式指针配错） |
|---|---|---|---|
| `source` | `"plugin"` | `"fallback"` | `"error"` |
| `corePath` | 实际 import 的 `core.mjs` | `null` | `null` |
| `pluginVersion` | 同目录 `package.json` 的 `version`（本机 `0.7.1`） | `null` | `null` |
| `coreApiVersion` | `1` | `null` | `null` |
| `supportedCoreApi` | `1` | `1` | `1` |
| `reason` | `null` | 一行中性原因（如「没有找到 pi-session-lock 插件（默认用内置锁）」） | 那条配置错误 |
| `hint` | `null` | 一行「要不要装」的可操作提示 | `null` |
| `explicitPointerError` | `null` | `null` | 一行配置错误（与 `reason` 同一条） |

`sessionLock`（字符串）保持旧形状不变，网页/安卓/`probeRunningHub` 不用改。

## 2. 插件提供但 hub **未使用**的能力（登记，不是缺口）

| 能力（0.7.1） | 为什么 hub 不用 |
|---|---|
| `requestYield` / `readYieldRequest` / `clearYieldRequest`（`core.mjs:390/418/438`） | hub 按轮持锁（`agent_settled` 释放，`src/pi-session.mjs:283`），不做长驻空转；见 §5 D6 |
| `readPresence` / `describeActivity`（`core.mjs:458/473`） | 冲突提示只在桌面扩展里用；hub 的 409 只需要 `peek` |
| `pruneLocks` / `maybePruneLocks`（`core.mjs:316/373`） | hub 的锁随子进程生命周期结束（`#shutdown` → `release`，`src/pi-session.mjs:484`）；孤儿锁交给桌面 `/session-lock-gc` |
| `mailboxRoot`（`core.mjs:53`） | hub 不读写 pi-mailbox 名册 |
| `detectPaseo` / `paseoManaged`（`core.mjs:135/143`） | hub 只从环境收 `PI_HUB_*`；paseo 判断属于 pi 进程内扩展 |
| `waitForRelease`（`core.mjs:494`） | hub 冲突时直接 409 让客户端决定（重发 / 换会话），不阻塞 HTTP 请求 |
| `enabled()`（`core.mjs:66`） | hub 没装插件时靠 fallback 的同名逃生阀；装了插件时 `claim` 自己回 `state:"off"` |
| `canonicalSessionPath`（`core.mjs:161`） | 路径规范化由 `claim`/`peek` 内部做 |
| `describeOwner` / `releaseClaimed`（`core.mjs:154/296`） | 诊断/批量释放入口，hub 没有对应命令 |

## 3. 宿主 8 个 `settings.packages` 插件（`~/.pi/agent/settings.json:7-14`）

判定口径：`grep -rn <包名> src bin` 是否命中；hub 只是把这些包透传给子进程 pi
（`src/pi-args.mjs:21`/`:35`/`:60`，默认 `all` 模式不传 `--no-extensions`）。

| 包（版本） | hub 是否依赖 | 依据 / 参与点 |
|---|---|---|
| `npm:pi-subagents`（0.90.0） | 否 | `src/` 零引用；只作为 pi 子进程的扩展加载（`src/pi-args.mjs:64`） |
| `pi-agent-handoff`（0.2.0） | 否 | 零引用；同上是子进程扩展面 |
| `pi-auto`（0.11.4） | 否 | 零引用；`PI_HUB` 环境变量（`src/pi-session.mjs:161`）是插件侧识别 hub 的钩子，hub 不 import |
| `pi-mailbox`（0.4.0） | 否 | 零引用；信箱根由插件 `mailboxRoot` 决定，hub 不参与 |
| `web-search`（0.2.1） | 否 | 零引用；扩展只在 pi 子进程里注册工具 |
| `pi-file-write-guard`（0.3.3） | 否 | 零引用；写保护在 pi 进程内生效 |
| `pi-undo`（0.1.2） | 否 | 零引用；slash 命令由客户端透传 |
| `context-meter`（0.1.3） | 否 | 零引用；hub 自己的上下文口径来自会话文件 / `get_session_stats` |

hub 对这批包的**唯一写死假设**：pi 发现扩展的目录布局（`~/.pi/agent/extensions`、
`~/.pi/agent/npm/node_modules`、`settings.packages`）—— 只用于 `GET /v1/plugins` 只读清单
（`src/server.mjs:431` `resolvePackageDir`、`:447` `collectSettingsPackages`）。

## 4. `~/.pi/agent/extensions/` 3 项

| 条目 | 类型 | hub 是否依赖 | 依据 / 参与点 |
|---|---|---|---|
| `session-lock.ts` | 符号链接 → `~/pi-plugins/pi-session-lock/extensions/session-lock.ts` | **间接**：共用同一份 `core.mjs` 与锁命名空间，但 hub 不让子进程加载它 | `src/pi-session.mjs:158-161`：子进程带 `PI_SESSION_LOCK=off`，hub 自己是进程外锁管理者 |
| `subagent/` | 目录扩展（`index` / `pi.extensions`） | 否 | 零引用；子代理跑在 pi 进程内 |
| `sudo-ttl.ts` | 符号链接 → `~/pi-plugins/sudo-ttl.ts` | 否 | 零引用；只在 pi 进程里管 sudo 凭证 TTL |

`GET /v1/extensions`（`src/server.mjs:1183`）报的是 hub 自己 `-e` 的列表；`GET /v1/plugins`
（`src/server.mjs:1188`）是主机侧只读清单。两者都不断言「插件一定健康」，只给 `ok/exists`。

## 5. 重构影响与时间线（D5）

| 插件侧变化（版本） | hub 现状 | 影响 | 处置 |
|---|---|---|---|
| `CORE_API_VERSION=1` 冻结（0.6.0） | 旧 `src/session-lock.mjs` 只查 7 个函数存在性 | **会 break 的隐患**：插件升到 2 时 hub 会拿未知算法抢锁 | **已改**：先验版本，不匹配就不用插件 + `lockReason` 上报；`test/session-lock-compat.mjs` 有 v0/缺失/缺函数/抛异常 4 个断言 |
| fork + 重放吸收进 `lib/fork.mjs`，`pi-session-fork` 退役（0.7.1） | hub 不 import fork/重放，也不暴露 `/fork-session` | 无 break；hub 的 `/v1/sessions/:id/fork` 走 pi 原生 RPC（`src/server.mjs:1455`） | 登记：hub 的 fork 语义不依赖插件命令 |
| 只读跟随拆到 `pi-session-follow`（0.7.0） | hub 没有跟随功能，也不 import follow | 无影响；`/v1/plugins` 的 npm 清单可能多出 `pi-session-follow` 条目 | 登记：`collectNpmPackages` 只按 `pi` 字段/`pi-package` 关键词收集（`src/server.mjs:489`/`:519`），不硬编码包名 |
| 冲突策略改 ask/fork/follow/block（0.6.x） | hub attach 前只 `peek` → 409（`src/pi-session.mjs:98`） | **缓解 E9**：桌面 TUI 不再「被硬拦」，可弹窗选择 fork/follow（`extensions/session-lock.ts:10-16`） | 登记：hub 继续 409，不实现询问 |
| 让锁协议 `yield-request.json`（0.6.x） | hub 在 `agent_settled` 释放（`:283`），空闲不持锁 | 回合内不让锁（正确）；attach 后首轮前的窗口仍持锁 | **本轮不做**，理由见 D6 |
| 孤儿锁回收 `pruneLocks`（0.7.0） | hub 靠 `#shutdown` 释放 + fallback 判死 | 无 break；hub 崩溃留下的锁由桌面 `/session-lock-gc` 或下次 `claim` 判死回收 | 登记：不重复实现扫描 |
| `owner.sessionFile` 改绝对路径（0.7.0） | hub 写 owner 时只透传 `sessionFile`（`src/pi-session.mjs:112`） | 无 break；hub 的 fallback 与插件写同一字段 | 登记：hub 不做路径重写 |
| 依赖声明从 `^0.3.1` 落后到 `0.7.1` | `package.json` | `npm i --omit=optional` 时 0.3.x 没有 `CORE_API_VERSION` ⇒ 会被判「不匹配」而不用插件（旧行为是静默使用） | **已改（2026-12-06 lane lock-optional）**：`optionalDependencies` **整条删除** —— hub 不预设插件存在，装不装由用户决定 |

**时间线**：0.3.x（hub 最初对齐的版本）→ 0.6.0 冻结 `CORE_API_VERSION` → 0.7.0 拆 follow/fork +
孤儿锁回收 → 0.7.1 吸收 fork 重放。hub 本轮只跟到「读版本 + 决定用不用 + 上报」，不追 fork/follow/yield 功能。

### D6：让锁协议（`requestYield`）/ E9「空闲 attach 是否让锁」——本轮**不做**，理由

1. hub 的持锁窗口已经按轮收敛：写命令前 `#ensureLock`（`src/pi-session.mjs:142`/`:384`），
   `agent_settled` 立即 `#releaseLock`（`:283`）。插件 README 描述的「长驻空转持有者」在 hub 上不成立，
   轮询 `readYieldRequest` 没有可让的窗口。
2. 回合内让锁等于放弃「同一 .jsonl 只有一个写者」的硬约束，不能做。
3. 剩下的真实窗口是 **attach/resume 后、首轮前**（`start()` 认领后一直持到第一轮结束）。
   这会挡住桌面 TUI，但插件 0.7 默认 `ask` 策略已经把它变成「弹窗选 fork / 只读跟随」，
   不再是不可恢复的死锁（`extensions/session-lock.ts:10-16`、`:341`）。
4. 要真正修这个窗口，必须同批改三处（`pi-session` 释放时机 + `test/lock-per-turn.mjs` 断言 +
   `/v1/sessions/:id/state` 的 owner 口径），并需要真机/桌面 TUI 对照验证；r7 曾只改一处
   把 gate 打红后撤回（`84fd858`）。本轮只做依赖治理，不夹带行为变更。
5. 登记为后续独立一轮（E9）：建议实现为「`start()` 的 get_state 返回后、且 `!isStreaming` 时
   `#releaseLock()`；`rekey()` 保持认领（换文件发生在写命令内部）」——**不要在写命令的 response
   回调里释放**，pi 的 response 可能早于 `agent_settled`。

## 6. 模式矩阵（`src/session-lock.mjs`）

| 场景 | `lockSource` | 控制台 | `sessionLockInfo` |
|---|---|---|---|
| 找到 v1 core + 7 函数齐 | `plugin` | 无 | 版本/路径齐全，`reason`/`hint` 皆 null |
| 找不到 core.mjs（**默认**） | `fallback` | **无**（不刷屏） | `reason`=「没有找到…」+ `hint`=「要不要装」那一行 |
| `CORE_API_VERSION` 缺失 | `fallback` | 一行：缺少 CORE_API_VERSION | `reason` 同上，版本字段 null |
| `CORE_API_VERSION` ≠ 1 | `fallback` | 一行：`CORE_API_VERSION=x` 不兼容 | 同上 |
| 缺任一 `REQUIRED` 函数 | `fallback` | 一行：缺少 xxx | 同上 |
| `import` 抛异常 | `fallback` | 一行：加载失败：… | 同上 |
| `PI_HUB_SESSION_LOCK_CORE` 指向坏路径 | `error` | `serve`/`doctor` 一行明确错误 + 非 0 退出 | `reason` = `explicitPointerError`，`hint` null；锁操作抛同一条 |

`fallback` 是**正常状态**，不是「降级事故」：它只影响「判定实现」，不放宽互斥（`mkdir` 原子性 + owner 判死，
`src/session-lock-fallback.mjs:10-14`），与插件共用同一锁目录布局 —— 差异只在「能不能与桌面 pi 互相看见」。

## 7. 复现 / 验证

```bash
node test/session-lock-compat.mjs                 # 6 个假 core 场景（含版本闸门阴性对照）
node test/no-plugin.mjs                           # 无插件矩阵：隔离副本（无 node_modules）+ 假 core 各跑一遍
node test/lock-conformance.mjs                    # 插件 vs 内置：锁目录/判定表/claim/release/owner.json 逐条比对
PI_SESSION_LOCK_CONFORMANCE_CORE=~/pi-plugins/pi-session-lock/core.mjs node test/lock-conformance.mjs  # 指定要比对的插件本体
HOME=$(mktemp -d) node test/lock-conformance.mjs  # 未装插件：只校验内置实现 + 常量表（插件侧逐条 SKIP 并说明）
node test/lock-plugins.mjs                        # 断链/空目录/权限拒绝 + 显式指针配错（serve/doctor 非 0、锁操作报错、其它命令不受影响）
HOME=$(mktemp -d) node bin/pi-hub.mjs doctor                                  # fallback：一行中性原因 + 一行「要不要装」
HOME=$(mktemp -d) PI_HUB_SESSION_LOCK_CORE=/nonexistent node bin/pi-hub.mjs doctor   # error：一行明确错误 + 退出码 1
bash .pi/plans/hub-gaps/gate.sh --lane plugindeps
bash .pi/plans/hub-gaps/gate.sh --lane server
bash .pi/plans/hub-gaps/gate.sh --all
```
