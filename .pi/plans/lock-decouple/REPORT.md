# lane lock-decouple / 第 A 步：把会话锁耦合收成可机检的契约

- 分支：`lock-decouple`（worktree `/tmp/wt/lock-decouple`，基底 `master@8193986`）
- 范围：纯加载层 + 测试，**不改任何消费语义**（`pi-session.mjs` 一行未动）
- 目标：hub 与 `pi-session-lock` 之间只剩两条契约 —— ①消费面（7 符号 + `CORE_API_VERSION`）
  ②落盘协议（目录命名 / `owner.json` / 只有 `dead` 可回收），且第 ② 条有闸门

## 改了什么

| 文件 | 变化 |
|---|---|
| `src/lock-protocol.mjs`（新） | 落盘协议唯一常量表：`SUPPORTED_CORE_API`、`REQUIRED_CORE_EXPORTS`、`IDENTITY_KEY`、`LOCK_ROOT_DIRNAME`/`LOCK_DIR_SUFFIX`/`OWNER_FILE_NAME`、`OWNER_REQUIRED_FIELDS`、`OWNER_VERDICTS`、`resolveAgentDir`/`canonicalSessionPath`/`lockDirFor`/`ownerPath` |
| `src/session-lock-fallback.mjs` | 删掉自己那份常量与 `lockDirFor` 实现，改 import 协议；`owner.sessionFile` 与插件同口径写规范绝对路径（原先写调用者传入原文） |
| `src/session-lock.mjs` | `SUPPORTED_CORE_API`/`REQUIRED` 从协议 import（加载逻辑不变） |
| `test/lock-conformance.mjs`（新） | 插件 + 内置实现跑同一批夹具逐条比对 |
| `test/session-lock-compat.mjs` | tmp 复制清单补 `lock-protocol.mjs`（新模块依赖） |
| `.pi/plans/hub-gaps/gate.sh` | plugindeps lane 白名单 + 自测加 `test/lock-conformance.mjs` |
| `docs/PLUGIN-DEPS.md` / `CHANGELOG.md` | 记录两条契约与闸门 |

## 数字

```
node test/lock-conformance.mjs                 → 25 pass, 0 fail, 0 skip（plugin + fallback）
HOME=$(mktemp -d) node test/lock-conformance.mjs → 22 pass, 0 fail, 0 skip（仅 fallback，带未装插件提示）
gate.sh --all                                  → 多次跑均只有 test/smoke.mjs 的既有环境项波动（见下）
gate.sh --lane plugindeps                      → PASS（compat 6 / conformance 25 / plugins 3）
gate.sh --lane session                         → PASS（events 53 / lock-per-turn 5）
check-syntax.mjs                               → 62/62 files ok
```

## 判别力（阴性对照，全部在 `/tmp/negctl` 副本上做，主工作区未受影响）

| 注入的坏改动 | 结果 |
|---|---|
| `lock-protocol.mjs` 哈希 sha256→md5 | FAIL：锁目录命名 4 条全红 |
| fallback `peek` 把 verdict 映射成固定 `live` | FAIL：dead/重启判定用例红 |
| fallback `claim` 把 conflict 当 owned | FAIL：`claim 遇到活着的别人 ⇒ conflict` 红 |
| `SUPPORTED_CORE_API` 改成 2 | FAIL：`session-lock-compat` 两条红（版本闸门生效） |
| fallback `claim` 漏记 `idleYield` | FAIL：`owner.json 字段集` 红（B 步实测，见上） |

## 基线对照（不是本次引入）

`test/interop-desktop-lock.mjs`（1 FAIL）与 `test/lock-and-resume.mjs`（2 FAIL，`file=undefined`
→ 插件 `lockDirFor` 收到 undefined）依赖**正在跑的本机 hub 实例**，在 `master` 的 `git archive`
副本上结果一模一样；`test/smoke.mjs` 的 `plugins host extensions — count=0` 同样在 master 副本上红。
三者都不在 gate 的 lane 里（需活会话/宿主扩展目录），本次未改动相关代码。

`test/smoke.mjs` 的 `plugins host extensions` 判定要求每个 host 扩展条目有 `realPath: string`，
而本机 `~/.pi/agent/extensions/` 现在只剩 `subagent` 目录（`sudo-ttl.ts` 等已按 registry 删除），
条目 `exists:false`、`realPath:null` ⇒ 该断言恒红。与本次改动无关（基线副本同样红、连跑 3 次稳定）。

## 第 B 步（同分支第二提交）：自动发现不再扫本机仓目录

- `lockCoreCandidates({here,home,resolved})` 从 `session-lock.mjs` 挪进 `lock-protocol.mjs`，每条带
  **理由**；删掉 `~/pi-plugins/pi-session-lock` 与同级 checkout 两条「作者本机布局」猜测，
  只留：显式 `PI_HUB_SESSION_LOCK_CORE` > 本包可选依赖解析 > 本包 `node_modules` >
  `<prefix>/lib/node_modules` 并列全局安装 > pi 自己的包目录
- `pi-hub doctor` 降级分支多打一行显式指针提示
- 闸门新增两条：候选集合**形状钉死**（加一条新猜测必须改测试，等于要人签字）、
  显式指针排第一
- 顺带补上 A 步漏掉的一个协议字段：`idleYield`（桌面扩展靠它判断「对面空闲会松手」）。
  **这是新闸门自己抓到的**：B 步改完跑 `--all` 时 `test/lock-per-turn.mjs` 红，
  定位到 fallback 的 `claim` 没记 `idleYield`；`test/lock-conformance.mjs` 现在也断言这个字段

### 本机后果（需要一次配置）

删掉 `~/pi-plugins/**` 猜测后，**本机 hub 会降级到 fallback**（插件只在源码仓里，没装进
`node_modules` / 全局 prefix / `~/.pi/agent/npm`）。互斥口径不变，只是 `/v1/health` 会报
`sessionLock: "fallback"`。要沿用插件：给 hub 的服务环境加一条

```
Environment=PI_HUB_SESSION_LOCK_CORE=%h/pi-plugins/pi-session-lock/core.mjs
```

（`~/.config/systemd/user/pi-hub.service`）。**本次未改这台机器的线上服务**，等确认后再动。

## 第 C 步（锁交还给 pi 子进程）：核查后判定 **不做**

原计划 C = 去掉 `PI_SESSION_LOCK=off`，让子进程里的扩展管锁、hub 只问结果。查了插件 0.7.1
的适配层（`~/pi-plugins/pi-session-lock/extensions/session-lock.ts`）后，收益已经蒸发：

| 事实（行号=0.7.1） | 含义 |
|---|---|
| `:20`（header）：`session_start` 不认领 → `input`/`agent_start` 认领 → `agent_settled` 释放 | 扩展**已经**是「按轮持锁」，与 hub 的 `#ensureLock`/`agent_settled` 释放形状相同，C 不会改变空闲占锁问题（E9 的真正剩余窗口是 `start()` 后首轮前，C 也不解决） |
| `:449` `claim(sessionFile, {source})`、`:619-623` `release(held.dir)`、`:664` `session_shutdown` 释放 | 可被 C 移走的只有 claim/release 两处 |
| 冲突要给 409 必须**写前只读探测** = `peek` + 锁目录布局 + `owner.json` + 「什么算活着」 | 这部分**留不下也移不走**，协议耦合仍在；C 只删掉约 40 行 claim/release |
| 扩展策略默认 `PI_SESSION_LOCK_CONFLICT=ask`（弹窗 fork/跟随），无 TUI 时回退 fork | hub 没有交互界面，C 之后冲突会变成「子进程自己 fork 新会话」——**改变产品语义**（手机端点同一个会话可能被悄悄分叉） |

结论：C 不减少协议耦合、只改行为、还要把插件变成硬依赖（与「开箱即用」冲突）⇒ **不做**。
`docs/PLUGIN-DEPS.md` §5/D6 的 E9（attach 后首轮前不释放锁）仍是独立问题，与拆耦无关。
