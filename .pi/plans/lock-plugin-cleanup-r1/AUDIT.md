# AUDIT A0：`pi-session-lock` 插件遗留逐文件清点（pi-hub/，只读）

- 日期：2026-12-07
- lane：A0（researcher，只读）。契约：`.pi/plans/lock-plugin-cleanup-r1/PLAN.md` §1（L0 定稿，本报告只核实与补漏，不改契约）。
- 范围：`pi-hub/` 全部现行代码/测试/文档/CI/门禁；`.pi/plans/**` 与 `CHANGELOG.md` 只登记「历史，不改」。
- 基线：`node --check` 对 `src/{session-lock,session-lock-fallback,lock-protocol}.mjs` 全通过（删除前语法基线 OK）。
- L1 口径预检（排除 `node_modules`/`.git`/`.pi/**`/`CHANGELOG.md`）命中 **15 个文件**：
  `bin/pi-hub.mjs`、`src/{session-lock,session-lock-fallback,lock-protocol,pi-session,server}.mjs`、
  `test/{lock-plugins,no-plugin,session-lock-compat,interop-desktop-lock,lock-conformance,lock-per-turn}.mjs`、
  `test/fresh-install.sh`、`README.md`、`docs/PLUGIN-DEPS.md`。
  （`docs/MIGRATION.md`、`docs/FIRST-RUN.md`、`web/`、`systemd/`、`package.json`、`.pi/plans/hub-gaps/{PLAN,REUSE,CLIENT-CONTRACT}.md` 均**无**命中。）

## 1 矩阵

| # | 文件 | 引用行号 | 引用内容摘要 | 分类 | 理由 |
|---|---|---|---|---|---|
| 1 | `src/session-lock.mjs` | 1-35 | 文件头：`plugin/fallback/error` 三态、显式指针错误、四条自动发现顺序、`CORE_API_VERSION` 兼容口径 | 改写 | 整段是插件加载器的设计说明；收敛为「唯一的内置实现」后无对象可述 |
| 2 | `src/session-lock.mjs` | 36-42 | `import fs/path/createRequire/fileURLToPath/pathToFileURL/HOME`、`REQUIRED_CORE_EXPORTS, SUPPORTED_CORE_API, lockCoreCandidates`、`import * as fallbackLock` | 改写 | 只留 `fs/os/path/crypto` 与 `lock-protocol.mjs` 的协议符号；`createRequire`/`pathToFileURL`/`HOME` 随加载器一起走 |
| 3 | `src/session-lock.mjs` | 44-47 | `const HERE`、`const REQUIRED = REQUIRED_CORE_EXPORTS` | 删除 | 只服务「按目录猜 core.mjs」与「7 函数齐全性校验」 |
| 4 | `src/session-lock.mjs` | 49-64 | `export const explicitPointerError`（`PI_HUB_SESSION_LOCK_CORE` 指坏 ⇒ 一行错误） | 删除 | 唯一意义是「用户点名的插件不在」；插件路径没了，这个状态不可达（但注意 §6-7 的向下兼容取舍） |
| 5 | `src/session-lock.mjs` | 66-82 | `resolveInstalled()`（`require.resolve("pi-session-lock/core"／"pi-session-lock")`）、`candidates()` | 删除 | 插件发现入口本体 |
| 6 | `src/session-lock.mjs` | 84-93 | `exists()`、`const foundPath = ...candidates().find(exists)` | 删除 | 只为定位插件文件 |
| 7 | `src/session-lock.mjs` | 95-103 | `readPluginVersion()`（读插件 `package.json` 的 version） | 删除 | 只上报 `pluginVersion` |
| 8 | `src/session-lock.mjs` | 105-118 | `unusedReason`、`withoutPlugin(reason,{loud})`（含 `console.error("没有用上 pi-session-lock 插件")`） | 删除 | 「没用上插件」这个概念消失 |
| 9 | `src/session-lock.mjs` | 120-138 | `loadPlugin()`：动态 import、`CORE_API_VERSION` 版本闸、7 函数齐全性闸 | 删除 | 插件加载/版本校验本体（gate selftest #4 拿它做阴性对照） |
| 10 | `src/session-lock.mjs` | 140-155 | `refusingImplementation()`、`const plugin = await loadPlugin()`、`const impl = ...` 顶层 await | 删除 | 显式指针拒服替身 + 顶层 await（删后本模块不再有 TLA，`test/lock-fallback.mjs` 子脚本可安全直接 import） |
| 11 | `src/session-lock.mjs` | 157-166 | `export const lockSource`(plugin/fallback/error)、`corePath`、`pluginVersion`、`coreApiVersion`、`lockReason` | 改写 | `lockSource` 固定 `"builtin"`；其余四个固定 `null`（键要在，见 §2） |
| 12 | `src/session-lock.mjs` | 167-173 | `lockHint`（`npm i -g pi-session-lock` 提示）、`supportedCoreApi` | 改写 | 提示文案删；`supportedCoreApi` 固定 `null` |
| 13 | `src/session-lock.mjs` | 175-181 | `export const identity/lockDirFor/peek/claim/release/classify/readOwner = impl.*` | 保留 | 内置锁唯一实现的对外面；`pi-session.mjs`、`server.mjs`、3 个测试直接依赖 |
| 14 | `src/session-lock.mjs` | 182-186 | `capabilities`（impl 没有就回退 `{platform,note:explicitPointerError}`） | 保留 | doctor 的平台差异提示要用；回退分支里的 `explicitPointerError` 改成 `null` |
| 15 | `src/session-lock-fallback.mjs` | 整文件（1-227） | 「没装插件时的降级实现」，含 `enabled`/`capabilities`/`identity`/`claim`/`peek`/`release`/`classify`/`readOwner` | 删除 | PLAN §1：content 并入 `src/session-lock.mjs`，本文件消失 |
| 16 | `src/session-lock-fallback.mjs` | 1-19 | 文件头：「降级实现」「与插件共用同一命名空间」「删掉的是插件的额外策略」 | 改写→并入 | 并入后重写为「hub 的会话锁（唯一实现）」；保留「mkdir 原子性 / 只有证明已死才回收 / fail-open」三条不变量说明 |
| 17 | `src/session-lock-fallback.mjs` | 20-38 | `IDENTITY_KEY`/`canonicalSessionPath`/`lockDirFor as protocolLockDirFor`/`ownerPath`/`resolveAgentDir` 导入、`HOST`、`IDENTITY`、`export { resolveAgentDir }` | 改写→并入 | 依赖保留（协议同源）；`resolveAgentDir` re-export 仅在测试/调用方用，并入后可保留或删（无外部 import，见 §4-9） |
| 18 | `src/session-lock-fallback.mjs` | 40-45 | `enabled()`：`PI_SESSION_LOCK=off`（**插件口径**）或 `PI_HUB_NO_SESSION_LOCK=1` 关锁 | 改写 | 删 `PI_SESSION_LOCK` 别名（只认 `PI_HUB_NO_SESSION_LOCK`），或明确保留为兼容 alias —— 见 §4-1 |
| 19 | `src/session-lock-fallback.mjs` | 47-65 | `capabilities()`（linux ⇒ bootId/startTicks 可用，否则一行 note） | 保留 | doctor 唯一能力来源，与插件无关 |
| 20 | `src/session-lock-fallback.mjs` | 67-133 | `/proc` 读取、`isAlive`、`identity()`（`IDENTITY_KEY` 上挂 globalThis 身份）、`lockDirFor = protocolLockDirFor`、`readOwner`、`classify` | 保留 | 互斥/判死/身份复用的核心，一行都不能动 |
| 21 | `src/session-lock-fallback.mjs` | 135-203 | `claim()`：3 次重试、`source: opts.source ?? "pi-hub-fallback"`、`idleYield`、`sessionFile`、`acquiredAt`、`ownerPid` | 改写→并入 | 逻辑保留；默认 `source` 建议改成 `"pi-hub"`（去掉插件命名残留），owner.json 字段集合**保持不变** |
| 22 | `src/session-lock-fallback.mjs` | 205-227 | `peek()`、`release()`（按 `instanceId` 只释放自己的） | 保留 | DELETE `?delete=1` 前置检查与每轮让锁用 |
| 23 | `src/lock-protocol.mjs` | 1-19 | 文件头：「与插件真正共享的是一份落盘协议」「插件仍是独立实现，靠 lock-conformance 比对」「`SUPPORTED_CORE_API`」 | 改写 | 只留协议面（锁目录命名 / owner.json 字段 / 判定取值域 / 身份复用键），删「对外插件契约」措辞 |
| 24 | `src/lock-protocol.mjs` | 25-29 | `export const SUPPORTED_CORE_API = 1`、`export const REQUIRED_CORE_EXPORTS = [...]` | 删除 | 纯插件消费面常量（PLAN §1 明确删） |
| 25 | `src/lock-protocol.mjs` | 31-42 | `IDENTITY_KEY = Symbol.for("pi.session-lock.identity")`、`LOCK_ROOT_DIRNAME`、`LOCK_DIR_SUFFIX`、`OWNER_FILE_NAME`、`OWNER_REQUIRED_FIELDS`、`OWNER_VERDICTS` | 保留 | PLAN §1 点名的保留项；`IDENTITY_KEY` 的字符串值保持 `pi.session-lock.identity`（改值 = 同进程身份失配） |
| 26 | `src/lock-protocol.mjs` | 44-68 | `resolveAgentDir`、`canonicalSessionPath`、`lockDirFor`（注释「与插件逐字一致」）、`ownerPath` | 保留+改写 | 代码全留；只改注释措辞（去掉「与插件一致」） |
| 27 | `src/lock-protocol.mjs` | 70-106 | `lockCoreCandidates({here,home,resolved})`（显式指针 + 4 条安装布局猜测，各带 why） | 删除 | 插件自动发现表；`session-lock.mjs` 是唯一调用方 |
| 28 | `src/pi-session.mjs` | 5 | `import { claim, peek, release } from "./session-lock.mjs"` | 保留 | 调用面不变（PLAN §1「行为不变」） |
| 29 | `src/pi-session.mjs` | 101-129 | `#precheckLock`（`peek` ⇒ 409）、`#claimLock`（`writerPid`/`source:"pi-hub"`/`idleYield:true`） | 保留+改写 | 逻辑全留（并发互斥与每轮让锁的落点）；L117-118 注释里「桌面扩展看到这个标记」可保留（`idleYield` 仍是落盘协议字段），只去掉隐含的插件指向 |
| 30 | `src/pi-session.mjs` | 164-168 | `PI_SESSION_LOCK: "off"` 注入 + 注释「社区插件自己的开关」 | 删除 | PLAN §1 明确删除；注意删后子进程若还加载桌面 session-lock 扩展会自行抢锁（§6-6 风险） |
| 31 | `src/server.mjs` | 11-21 | 从 `./session-lock.mjs` 导入 `peek`/`corePath`/`coreApiVersion`/`lockSource`/`lockReason`/`lockHint`/`explicitPointerError`/`pluginVersion`/`supportedCoreApi` 并全部改名 | 改写 | 删插件五个符号的导入；`peek as peekSessionLock` 与 `lockSource` 保留 |
| 32 | `src/server.mjs` | 308-329 | `sessionLockInfo()`：注释讲 fallback/`hint`/显式指针；正文 8 个键 | 改写 | **键形状保留**；`source` 固定 `"builtin"`，`corePath/pluginVersion/coreApiVersion/supportedCoreApi/reason/hint/explicitPointerError` 固定 `null` |
| 33 | `src/server.mjs` | 1447-1452 | `/v1/health` 体内：注释「plugin = 装插件，fallback = 内置（默认）」+ `sessionLock: sessionLockSource` + `sessionLockInfo: sessionLockInfo()` | 改写 | 值变成 `"builtin"`；键都在，老客户端不受影响 |
| 34 | `src/server.mjs` | 1816 | `const probe = peekSessionLock(entry.file)`（DELETE `?delete=1` 的 409 前置） | 保留 | 内置锁必需行为，`test/smoke.mjs` B1-4 锚点 |
| 35 | `src/server.mjs` | 2117-2119 | `createHubServer()` 返回 `sessionLock: sessionLockInfo()`（「插件路径与版本面」注释） | 保留+改写 | 测试与 banner 的同一口径来源；只改注释 |
| 36 | `src/admin.mjs` | 237-241 | 注释「`sessionLock=plugin` 与内置 fallback 锁行为一致」 | 改写 | 只改注释措辞（`sessionLock="builtin"` 唯一实现） |
| 37 | `src/cli-control.mjs` | 120-141 | `probeHealth()` 透传 `sessionLock` / `sessionLockInfo` | 保留 | 泛型透传，键名不变；`bin/pi-hub.mjs status` 与安卓/网页都靠它 |
| 38 | `bin/pi-hub.mjs` | 92-103 | 从 `../src/session-lock.mjs` 取 `capabilities/coreApiVersion/corePath/lockHint/lockReason/lockSource/explicitPointerError/pluginVersion/supportedCoreApi` | 改写 | 只保留 `capabilities` 与 `lockSource`（其余四个固定 null 的符号可以继续取，也可以不进 bin） |
| 39 | `bin/pi-hub.mjs` | 303-305 | `status`：`health.sessionLockInfo?.pluginVersion ? "sessionLock pluginVersion" : sessionLock` ⇒ `锁 ${lock}` | 改写 | 删 `pluginVersion` 分支，直接打 `health.sessionLock`（`"builtin"`） |
| 40 | `bin/pi-hub.mjs` | 689-694 | `doctor` 注释：`PI_HUB_SESSION_LOCK_CORE` 指坏 ⇒ 非 0；「没用插件（内置锁）⇒ 只 WARN」 | 改写 | 删显式指针一条，保留「内置锁不是故障、退出码 0」 |
| 41 | `bin/pi-hub.mjs` | 701 | `console.log('session lock: ' + lockSource + (lockCorePath ? ' ('+lockCorePath+')' : ''))` | 改写 | 保留这一行（`test/fresh-install.sh:42` 与用户排障都 grep 它），值变 `builtin`、不再带 corePath |
| 42 | `bin/pi-hub.mjs` | 702-704 | `version: plugin=<v> coreApi=<n> (hub supports <n>)` | 删除 | 纯插件版本面 |
| 43 | `bin/pi-hub.mjs` | 705-706 | `lockCapabilities()` ⇒ `WARN 会话锁能力受限：…`（跳过 `error` 态） | 保留 | README:208-209 登记的平台差异提示；删掉 `lockSource !== "error"` 条件后恒打印 note |
| 44 | `bin/pi-hub.mjs` | 707-713 | `if (lockExplicitPointerError) FAIL …` / `else if (lockSource !== "plugin")` ⇒ `built-in lock：<reason>` + `<hint>` | 删除 | 显式指针态与 hint 都随插件消失；可换成一行固定的「内置锁（唯一实现）」或不打 |
| 45 | `bin/pi-hub.mjs` | 734-742 | `if (lockExplicitPointerError) { console.log("显式指针优先于一切自动发现…"); exit 1 }` | 删除 | 不可达态；删除后 doctor 只在 `pi` 不可用时非 0 |
| 46 | `bin/pi-hub.mjs` | 1053 | `probeRunningHub()` 返回 `sessionLock: body.sessionLock ?? null` | 保留 | 端口占用提示用（`cli-serve.mjs` 锚点） |
| 47 | `bin/pi-hub.mjs` | 1063-1068 | 监听前 `if (lockExplicitPointerError) { console.error(); exit 1 }` + 注释「不能拿内置锁顶上」 | 删除 | 不可达态 |
| 48 | `bin/pi-hub.mjs` | 1105-1108 | 端口占用错误里打 `session lock: ${running.sessionLock}` | 保留 | 透传字符串，`"builtin"` 照样成立 |
| 49 | `bin/pi-hub.mjs` | 1147-1153 | serve banner：`session lock: <source> (<corePath>)`、`session lock version: plugin=… coreApi=…`、`if (lockSource !== "plugin") built-in lock: <reason>/<hint>` | 改写 | 保留第一行（打 `builtin`）；删 version 行与 `built-in lock` 两行提示 |
| 50 | `test/lock-plugins.mjs` | 整文件（1-213+） | 插件参与面健壮性 + `sessionLock:"fallback"` 口径 + 显式指针配错口径（`/v1/plugins`、`/v1/extensions` 断链/空目录/权限） | 删除 | PLAN §1 点名删除；其中「断链 symlink / 权限拒绝不 500」的覆盖面见 §4-10（可考虑迁移，非本 lane 决定） |
| 51 | `test/no-plugin.mjs` | 整文件（1-381） | 「无插件矩阵」：fallback/plugin 两模式跑同一批矩阵 + 假 core fixture + import 期不 throw 不变量 | 删除 | PLAN §1 点名删除 |
| 52 | `test/session-lock-compat.mjs` | 整文件（1-160+） | 假 core（v1/v0/缺版本/缺函数/import 抛/仅 `./core`）、tmp 复制清单含 `session-lock-fallback.mjs` | 删除 | PLAN §1 点名删除 |
| 53 | `test/interop-desktop-lock.mjs` | 整文件（1-40+） | 与桌面 session-lock 扩展共用锁命名空间的互操作 | 删除 | PLAN §1 点名删除；`lockSource !== "plugin"` ⇒ SKIP 的逻辑本身已失效 |
| 54 | `test/lock-conformance.mjs` | 整文件（1-360+） | 插件 vs 内置同批夹具比对、`SUPPORTED_CORE_API`/`REQUIRED_CORE_EXPORTS` 同源、`lockCoreCandidates` 形状、显式指针排第一 | 删除 | PLAN §1 点名删除（注意其中「身份复用/`idleYield`」部分断言是唯一覆盖，见 §6-3/6-4） |
| 55 | `test/lock-fallback.mjs` | 2-5, 12, 15-18 | 头注「内置 fallback 锁」「命名空间与插件一致」；`import {...} from "../src/session-lock-fallback.mjs"`；`const FALLBACK`/`FALLBACK_URL` 传给子进程脚本 | 改写 | import 改 `../src/session-lock.mjs`；子脚本 URL 同步改；头注改「hub 的会话锁（唯一实现）」 |
| 56 | `test/lock-fallback.mjs` | 27-32 | `delete env.PI_SESSION_LOCK` / `delete process.env.PI_SESSION_LOCK` | 改写 | 依赖 §4-1 的取舍：删 alias 后这四行只剩 `PI_HUB_NO_SESSION_LOCK` |
| 57 | `test/lock-fallback.mjs` | 82-83 | `check("锁目录沿用插件命名空间", /session-locks[/\\][0-9a-f]{64}\.lock$/)` | 改写 | 断言保留（协议不变量），改文案「锁目录命名空间」 |
| 58 | `test/lock-per-turn.mjs` | 21-22 | `delete process.env.PI_SESSION_LOCK`（逃生阀清理） | 改写 | 同 §4-1 |
| 59 | `test/lock-per-turn.mjs` | 119-133 | 夹具 `owner.json`：`source: "pi-session-lock"`、`instanceId: "desktop-test"`、pid 1 ⇒ 判 live | 改写 | 只把 `source` 换成中性值（如 `"desktop"`）；`instanceId`/pid/bootId/startTicks 是断言的关键，不能动 |
| 60 | `test/lock-and-resume.mjs` | 2-5, 13, 79 | 头注「跨进程锁」、注释提到 `interop-desktop-lock` 同口径、伪造活进程 409 | 改写 | 只改注释（引用了将被删除的文件名）；断言保留 |
| 61 | `test/smoke.mjs` | 534-537 | B1-4：DELETE `?delete=1` 先 `peek()`；`if (PI_HUB_NO_SESSION_LOCK==="1" or PI_SESSION_LOCK==="off") SKIP` | 改写 | 删 `PI_SESSION_LOCK` 半个条件；`lockDirFor` 仍从 `../src/session-lock.mjs` 取（保留） |
| 62 | `test/cli-serve.mjs` | 258, 266 | 假 `/v1/health` 返回 `sessionLock: "plugin"`，断言输出含 `session lock: plugin` | 改写 | 值域收窄后 `"plugin"` 是不可达状态；改 `"builtin"` 并同步断言 |
| 63 | `test/admin.mjs` | 164, 438-443 | `lock_conflict` ⇒ `skipped + reason` | 保留 | 与插件无关（真实锁冲突路径），且是「死锁/占用不阻塞启动」的锚点 |
| 64 | `test/events-passthrough.mjs` | （无锁引用） | 全文无 `lock`/`sessionLock`/`锁` 相关断言（仅 `ui_request options: ["Allow","Block"]` 命中 `lock` 子串） | 保留 | **PLAN §1「保留测试（改引用）」列了它，但实测无需改**；它只在 gate `session` lane 里陪跑 |
| 65 | `test/fresh-install.sh` | 6-8, 42, 53-75 | 头注「默认安装可能带 pi-session-lock → plugin / `--omit=optional` ⇒ fallback」；grep `session lock: (fallback 或 plugin)`；第 2 段整段用 `find -name pi-session-lock` + grep `session lock: fallback` 证明「没装插件」 | 改写 | grep 模式改 `builtin`；第 2 段（`--omit=optional`）语义消失，建议整段替换为「`session lock: builtin` 且 doctor 退出码 0」 |
| 66 | `test/check-syntax.mjs` | 15-24 | 遍历 `src/ bin/ test/` 的 `*.mjs` 做 `node --check` | 保留 | 无硬编码锁文件名，删文件自动生效（CI `npm run check` 与 gate A1 都靠它） |
| 67 | `docs/PLUGIN-DEPS.md` | 整文件（1-175） | §0 一句话结论、§1 依赖契约（7 符号/`SUPPORTED_CORE_API`/3 种安装布局/`PI_HUB_SESSION_LOCK_CORE`）、§2 未用能力、§6 模式矩阵（`plugin/fallback/error`）、§7 复现命令（`PI_SESSION_LOCK_CONFORMANCE_CORE=… node test/lock-conformance.mjs`） | 删除 | PLAN §1「整份删除」；`package.json` 的 `files` 含 `docs`，删后发布包不再带它 |
| 68 | `docs/MIGRATION.md` | 55-64, 69 | §4 会话锁：锁目录位置、`host/bootId/startTicks` 判 `unknown`、删锁目录、`PI_HUB_NO_SESSION_LOCK=1`；§5 自检注释「锁来源」 | 保留 | **L0 说「对应迁移条目」要删，实测没有插件安装条目**（只有锁目录运维），无需改 → §4-8 记为契约偏差 |
| 69 | `docs/FIRST-RUN.md` | （无引用） | 全文无锁插件引用 | 保留 | 无需改 |
| 70 | `README.md` | 108-128 | §前置：「锁插件是可选安装」、`npm i -g pi-session-lock`、`session lock: plugin (<core.mjs>)`、`plugin=/coreApi=`、`sessionLock:"plugin"/"fallback"`、`docs/PLUGIN-DEPS.md` 链接 | 改写 | 标题改「内置会话锁（唯一实现）」；删安装指引与版本面；删 PLUGIN-DEPS 链接；保留「mkdir 原子抢锁 + owner.json 判死」互斥口径句 |
| 71 | `README.md` | 206-209 | Windows/macOS 段：「`pi-session-lock` 插件与 hub 的内置锁都靠 `/proc`」 | 改写 | 删插件半句（capabilities 与 doctor WARN 保留） |
| 72 | `README.md` | 803-823 | §标题「单写者语义（内置锁；装插件则与桌面扩展共用同一份）」；L808-810「自带最小实现并总是用它作为默认；装了插件改成 import 插件 core.mjs」 | 改写 | 标题与两处叙述改为「唯一内置实现」；`claim/peek/release`、按轮持锁、`ownerPid`、fail-open 四条**逐字保留** |
| 73 | `README.md` | 831-854 | §「依赖：**没有**必需插件；会话锁插件是可选互通增强」：两模式表（`fallback`/`plugin`）、`npm i -g` 与 `PI_HUB_SESSION_LOCK_CORE` 两行命令、`sessionLockInfo:{…}` 字段表、显式指针报错段、PLUGIN-DEPS 与 `test/no-plugin.mjs` 链接 | 删除 | 整节以插件为前提；建议替换为 3-4 行「内置锁 + `/v1/health.sessionLock === "builtin"`」 |
| 74 | `README.md` | 505 | 接口表 `/v1/health` 返回 `{ok, version, liveSessions, idleMs, listen, sessionLock, piVersion}` | 保留 | 键形状不变 |
| 75 | `README.md` | 438 | 环境变量表 `PI_HUB_NO_SESSION_LOCK=1` | 保留 | 内置锁逃生阀（非插件项） |
| 76 | `README.md` | 87 | 自测清单 `node test/lock-per-turn.mjs` | 保留 | 保留下来的测试 |
| 77 | `.github/workflows/ci.yml` | 44-48 | step「Provide pi-session-lock core (test-only, not a runtime dependency)」`npm install --no-save --no-package-lock pi-session-lock@0.3.1` | 删除 | 只为了让 `session-lock.mjs` 的 plugin 分支被覆盖；同时它是「零依赖」仓里唯一的 `npm install` 步骤 |
| 78 | `.github/workflows/ci.yml` | 56 | `node test/lock-fallback.mjs` | 保留 | 保留下来的内置锁测试（文件名不变） |
| 79 | `.pi/plans/hub-gaps/gate.sh` | 44 | `plugindeps)` 白名单：`src/session-lock-fallback.mjs docs/PLUGIN-DEPS.md test/{session-lock-compat,lock-plugins,lock-conformance,no-plugin,interop-desktop-lock,lock-and-resume}.mjs` | 删除 | PLAN §1「删除 plugindeps lane 与 allow 项」 |
| 80 | `.pi/plans/hub-gaps/gate.sh` | 64-68 | A2 `check_no_deps`：`if (!node -e '...process.exit("pi-session-lock" in o?1:0)') fail "package.json 又把它声明成依赖…"` + 注释 | 删除 | **L0 未列**：插件废置后「不许再声明依赖」的负向断言失去意义（留着不会红，但文案与口径指向已删的东西）→ §4-2 |
| 81 | `.pi/plans/hub-gaps/gate.sh` | 76, 85 | 两处 lane 循环 `for l in session registry server ui net pubproxy web webui researcher plugindeps` | 删除 | 去掉 `plugindeps` |
| 82 | `.pi/plans/hub-gaps/gate.sh` | 182-185 | `plugindeps)` 分支：`run_node_test plugindeps test/{session-lock-compat,no-plugin,lock-conformance,lock-plugins}.mjs` | 删除 | 4 个测试文件都被删 |
| 83 | `.pi/plans/hub-gaps/gate.sh` | 213-216 | `all)` 分支末尾同样 4 行 `run_node_test plugindeps …` | 删除 | **PLAN 写「5 个测试调用」，实测是 4 个**（`interop-desktop-lock` 与 `lock-and-resume` 从未进 gate 自测）→ §4-3 |
| 84 | `.pi/plans/hub-gaps/gate.sh` | 245-249 | selftest #4：`sed 's/if (typeof api !== "number")/if (false)/' src/session-lock.mjs` ⇒ 期望 `--lane plugindeps` 非 0 | 删除 | 被 sed 的代码行被删后 sed 成为 no-op；而 `--lane plugindeps` 变成未知 lane（`fail "S 未知 lane"`）⇒ **selftest 仍然「OK」但证明力归零**（假绿） |
| 85 | `.pi/plans/hub-gaps/gate.sh` | 251-255 | selftest #5：把 `optionalDependencies.pi-session-lock` 写回 ⇒ 期望 A2 必红（同样跑 `--lane plugindeps`） | 删除 | 与 #4 同因：依赖 A2 断言 + plugindeps lane，两者都删 |
| 86 | `.pi/plans/hub-gaps/gate.sh` | 35 | `session)` 白名单含 `test/lock-per-turn.mjs` | 保留 | 保留的锁测试继续受白名单保护 |
| 87 | `.pi/plans/hub-gaps/gate.sh` | 37 | `server)` 白名单含 `src/lock-protocol.mjs`（无 `session-lock*.mjs`） | 保留 | 本次改动主要在 `session`/`server` 两个 lane 的既有白名单里；`src/session-lock.mjs` 只出现在 `plugindeps` 白名单 → **删 plugindeps 后改它会被 A3 判越界**（§4-4） |
| 88 | `package.json` | 1-49 | 无 `dependencies`/`optionalDependencies`；`files` 含 `docs` | 保留 | 已零依赖；删 `docs/PLUGIN-DEPS.md` 无需改 `files` |
| 89 | `CHANGELOG.md` / `.pi/plans/{plugin-deps,lock-decouple,ci-crossplatform,mobile-r3}/**` | CHANGELOG:105,177-208,274,290-297；plans 多处 | 历史：`optionalDependencies` 升到 `^0.7.1`、新增 PLUGIN-DEPS/各插件测试、`--lane plugindeps`、`npm i -g pi-session-lock` | 保留 | PLAN 纪律：历史记录不改写（`ci-crossplatform/REPORT.md:36` 说「package.json 只有 optionalDependencies」与现状已不符，也属历史） |

矩阵行数：**89 行** —— 保留 25 · 删除 31 · 改写 30 · 保留+改写 3（合计 89；编号连续 1-89，无跳号）。

## 2 保留

> 目标：内置锁成为唯一实现，落盘协议与对外 API 键形状**逐字不变**。

1. **`src/session-lock.mjs`（合并后的唯一实现）**
   - 必须继续导出：`identity`、`lockDirFor`、`peek`、`claim`、`release`、`classify`、`readOwner`（7 个，`pi-session.mjs`/`server.mjs`/测试的调用面）+ `capabilities`（doctor 用）。
   - 固定值导出（键在、值退化为常量）：`lockSource = "builtin"`、`corePath = null`、`pluginVersion = null`、`coreApiVersion = null`、`supportedCoreApi = null`、`lockReason = null`、`lockHint = null`、`explicitPointerError = null`。
     这样 `src/server.mjs` 的 `sessionLockInfo()` 8 个键**一个都不用改形状**，老客户端（安卓/网页读 `sessionLockInfo.*`）拿到 `null` 不会崩。
   - 从 `session-lock-fallback.mjs` 并入后仍要留的**内部**符号：`HOST`、`readBootId`、`readStartTicks`、`isAlive`、`enabled`、`capabilities`、`identity`、`readOwner`、`classify`、`claim`、`peek`、`release`。
     可以删掉的：`resolveAgentDir` 的 re-export（无外部 import，见 §4-9）、`protocolLockDirFor` 别名（可改成直接 `export { lockDirFor }` 语义等价的单一定义）。
   - 合并后本模块**不再有顶层 `await`**：`test/lock-fallback.mjs` 的子进程脚本会直接 `import` 它，TLA 移除后可以同步 import（顺带简化该测试的 URL 注入）。
2. **`src/lock-protocol.mjs` 保留哪些常量**（PLAN §1 逐项对照）：
   - 留：`IDENTITY_KEY = Symbol.for("pi.session-lock.identity")`（值不许改）、`LOCK_ROOT_DIRNAME = "session-locks"`、`LOCK_DIR_SUFFIX = ".lock"`、`OWNER_FILE_NAME = "owner.json"`、`OWNER_REQUIRED_FIELDS = ["v","pid","host","bootId","startTicks","instanceId"]`、`OWNER_VERDICTS = ["self","live","dead","unknown"]`。
   - 留：`resolveAgentDir`、`canonicalSessionPath`、`lockDirFor`、`ownerPath`（纯路径计算，无插件语义）。
   - 删：`SUPPORTED_CORE_API`、`REQUIRED_CORE_EXPORTS`、`lockCoreCandidates`。
3. **owner.json 字段集合不变**（跨版本/跨实现兼容的关键）：必备 `{v,pid,host,bootId,startTicks,instanceId}`，可选 `{source,sessionFile,acquiredAt,ownerPid,idleYield}`。`claim` 写入时 `source` 取 `opts.source`（生产调用方 `pi-session.mjs` 传 `"pi-hub"`），默认值建议由 `"pi-hub-fallback"` 改 `"pi-hub"`。`idleYield/sessionFile/ownerPid` 语义不动。
4. **`src/pi-session.mjs`**：`#precheckLock`（`peek` ⇒ 409 `session_locked`）与 `#claimLock`（`writerPid: child.pid`、`source:"pi-hub"`、`idleYield:true`）原样保留；`#releaseLock` 在 `agent_settled` 与 `shutdown` 两处调用保留。
5. **`src/server.mjs`**：`peekSessionLock` 在 DELETE `?delete=1` 前置检查（L1816）保留；`/v1/health.sessionLock` 与 `sessionLockInfo` 保留（只改值/注释）。
6. **`bin/pi-hub.mjs`**：`doctor` 的 `session lock: <source>` 一行、`capabilities` 的 `WARN 会话锁能力受限` 一行、`status`/端口占用里的锁来源透传、`probeRunningHub` 的 `sessionLock` 透传全部保留（`fresh-install.sh` 与 `cli-serve.mjs` 依赖）。
7. **测试保留清单**：`test/lock-per-turn.mjs`（每轮让锁）、`test/lock-fallback.mjs`（跨进程互斥+SIGKILL 回收）、`test/lock-and-resume.mjs`（复用+跨进程 409，默认 SKIP）、`test/smoke.mjs`（B1-4 删除前 peek）、`test/admin.mjs`（`lock_conflict`）、`test/cli-serve.mjs`、`test/events-passthrough.mjs`（**实测无锁引用，原样不动**）、`test/check-syntax.mjs`、`test/fresh-install.sh`。
8. **门禁保留**：`hub-gaps/gate.sh` 的 `session`/`server` lane（含 `test/lock-per-turn.mjs`、`src/lock-protocol.mjs` 白名单）；`check_syntax` 的目录遍历（自动跟随文件删除）。

## 3 删除

> 精确到文件/行/函数/用例；每条标注删除后**必须同步改的调用点与断言**。

### 3.1 整文件删除（7 个）
| 文件 | 内容 | 删除后必须同步 |
|---|---|---|
| `src/session-lock-fallback.mjs` | 227 行内置实现 | content 并入 `src/session-lock.mjs`；`test/lock-fallback.mjs:12,15-18` 的 import/子脚本 URL 改指向 `session-lock.mjs`；`test/lock-conformance.mjs:23`、`test/no-plugin.mjs:374`、`test/session-lock-compat.mjs:135` 的复制清单（三个测试本身删掉） |
| `test/lock-plugins.mjs` | 插件参与面健壮性（断链 symlink/空目录/chmod 000 的 `/v1/plugins`、`/v1/extensions`）+ `sessionLock:"fallback"` + 显式指针配错 | `gate.sh:44,182-185,213-216` 引用删掉；`README:854` 若引用需删 |
| `test/no-plugin.mjs` | 无插件矩阵（fallback/plugin 双模式、假 core fixture、import 期不 throw） | 同上；`README:854` 尾部「无插件矩阵见 `test/no-plugin.mjs`」删；`CHANGELOG` 历史不动 |
| `test/session-lock-compat.mjs` | 假 core 六变体（v1/v0/缺版本/缺函数/import 抛/仅 `./core`）+ 复制清单 | 同上 |
| `test/interop-desktop-lock.mjs` | 桌面扩展互操作（`lockSource !== "plugin"` 即 SKIP） | 同上；`test/lock-and-resume.mjs:13` 注释提到它，要改文案 |
| `test/lock-conformance.mjs` | 插件 vs 内置同批夹具、`SUPPORTED_CORE_API`/`REQUIRED_CORE_EXPORTS` 同源、`lockCoreCandidates` 形状、显式指针排第一 | 同上；其覆盖的「身份复用 / `idleYield`」断言无替代（§6-3/6-4） |
| `docs/PLUGIN-DEPS.md` | 175 行插件契约台账 | `README.md:128`、`README.md:854` 两处链接删；`package.json files.docs` 无需改 |

### 3.2 函数 / 常量 / 代码块删除
1. `src/session-lock.mjs`：`explicitPointerError`(L55-64)、`resolveInstalled`(L66-77)、`candidates`(L79-82)、`exists`(L84-90)、`foundPath`(L92-93)、`readPluginVersion`(L95-103)、`unusedReason`/`withoutPlugin`(L105-118)、`loadPlugin`(L120-138)、`refusingImplementation`(L140-152)、`const plugin/impl`(L154-155)、`const REQUIRED`(L47)、`HERE`(L44)。
   同步改：`export const lockSource`(L158)、`corePath`(L160)、`pluginVersion`(L162)、`coreApiVersion`(L164)、`lockReason`(L166)、`lockHint`(L168-171)、`supportedCoreApi`(L173) → 固定值；`capabilities` 回退分支里的 `note: explicitPointerError` → `note: null`。
2. `src/session-lock.mjs` L36-42 的 import：删 `createRequire`、`pathToFileURL`、`HOME`、`{REQUIRED_CORE_EXPORTS, SUPPORTED_CORE_API, lockCoreCandidates}`、`import * as fallbackLock`；补 `os`/`crypto`（从 fallback 迁入）。
3. `src/lock-protocol.mjs`：`SUPPORTED_CORE_API`(L26)、`REQUIRED_CORE_EXPORTS`(L29)、`lockCoreCandidates`(L85-106) 及其 40 行文档注释(L70-84)。
4. `src/pi-session.mjs` L168 的 `PI_SESSION_LOCK: "off"` 注入 + L164-167 三行注释（保留 `PI_HUB:"1"`）。
5. `bin/pi-hub.mjs`：L702-704（`version: plugin=…`）、L707-713（`FAIL explicitPointerError` / `built-in lock: reason+hint`）、L739-742（doctor 显式指针退出 1）、L1063-1068（监听前显式指针退出 1）、L1149（banner `session lock version:`）、L1150-1153（banner `built-in lock` 两行）；L304 的 `pluginVersion` 三元分支。
6. `src/server.mjs` L11-21 里 5 个插件符号的 import（`corePath`/`coreApiVersion`/`pluginVersion`/`supportedCoreApi`/`explicitPointerError`）；`sessionLockInfo()` 保留函数与 8 个键，值改常量。
7. `.github/workflows/ci.yml` L44-48 整 step。
8. `.pi/plans/hub-gaps/gate.sh`：L44 `plugindeps)` allow 行；L64-68 A2 的 `optionalDependencies` 负向断言 + 注释；L76/L85 两处 lane 列表里的 `plugindeps`；L182-185 `plugindeps)` case 分支；L213-216 `all)` 里 4 行；L245-249 selftest #4；L251-255 selftest #5。
9. `README.md`：§「依赖：**没有**必需插件；会话锁插件是可选互通增强」整节（L831-854）；L114-128 的安装指引/版本面/PLUGIN-DEPS 链接；L206 的「`pi-session-lock` 插件与」半句；L803 标题的「；装插件则与桌面扩展共用同一份」；L808-810 的「装了插件改成 import 插件 core.mjs」。

### 3.3 `sessionLock: "fallback"` → `"builtin"` 的断言同步（删完插件路径后仍在仓库里的）
| 位置 | 现状 | 改成 |
|---|---|---|
| `test/fresh-install.sh:42` | `grep -Eq 'session lock: (fallback 或 plugin)'`（原正则用 alternation） | `grep -q 'session lock: builtin'` |
| `test/fresh-install.sh:67` | `grep -q 'session lock: fallback'` | `grep -q 'session lock: builtin'` |
| `test/fresh-install.sh:7-8,53-75` | 注释与整段 `--omit=optional` 无插件矩阵 | 段名改「`session lock: builtin` 且 doctor 退出码 0」，删 `find -name pi-session-lock`(L59) 与 L61 的 SKIP 分支 |
| `test/cli-serve.mjs:258` | 假 health 体 `sessionLock: "plugin"` | `sessionLock: "builtin"` |
| `test/cli-serve.mjs:266` | 断言 `/session lock: plugin/` | `/session lock: builtin/` |
| `README.md:123,837,843-844,847` | `fallback`/`plugin` 值域与安装命令 | 随 §3.2-9 一起删/改 |
| （已删文件内，无需改） | `lock-plugins.mjs:136,138`（`"fallback"`）、`no-plugin.mjs:9,340`、`session-lock-compat.mjs:81-153`、`lock-conformance.mjs:38,73,353-357` | — |

## 4 漏网引用

（L0 边界没列、但确实只服务插件，或删了会连带踩坑的项。）

1. **`PI_SESSION_LOCK`（大写，插件侧逃生阀）不在 L1 的 grep 模式里。**
   `src/session-lock-fallback.mjs:40-45` 把 `PI_SESSION_LOCK=off` 当关锁别名；`src/pi-session.mjs:168` 往子进程注入；`test/{lock-fallback:27-32, lock-per-turn:21-22, lock-plugins:59,68, no-plugin:55, smoke:537}` 都在清理这个变量。L1 只 grep `pi-session-lock`/`PI_HUB_SESSION_LOCK_CORE`/`SUPPORTED_CORE_API`/`REQUIRED_CORE_EXPORTS`/`lockCoreCandidates`，因此 **L1 会假绿**。
   建议：`enabled()` 只认 `PI_HUB_NO_SESSION_LOCK`（README:438 已只文档化它），同步删 6 处测试里的 `PI_SESSION_LOCK` 清理；并把 `PI_SESSION_LOCK` 加进 L1 的 grep 模式（或新增一条 L1b）。
2. **`gate.sh:64-68` 的 A2「`optionalDependencies` 里不许出现 `pi-session-lock`」负向断言**（+ L68 的 pass 文案「且不预设会话锁插件」）。插件废置后这条断言再也红不了，留着是死代码；但**它同时是 selftest #5 的唯一靶子** → 与 §4-3 一起处理。
3. **`gate.sh` selftest #4/#5（L245-255）会变成「假绿」**：两者都跑 `--lane plugindeps`，lane 删掉后该值落到 `*) fail "S 未知 lane"`，rc≠0 ⇒ selftest 打印 `SELFTEST OK` 但证明的已不是原来的不变量。必须同批删（若想保留「gate 会红」的自证，需换成新靶子，例如把 `lockSource` 改成 `"plugin"` ⇒ 某条断言必红）。
4. **`src/session-lock.mjs` 只出现在 `plugindeps` 白名单里**（`gate.sh:44`），`session`/`server` 白名单都没有它。删 `plugindeps` 后，C1 改这个文件会被 A3 判越界。
   建议：把 `src/session-lock.mjs`（及并入后的 owner）加进 `session)` 白名单（它服务 `pi-session.mjs`），或在 PLAN 的 lane 边界里显式豁免。
5. **PLAN 说 `--all` 里有「5 个测试调用」，实测是 4 个**（`session-lock-compat`/`no-plugin`/`lock-conformance`/`lock-plugins`；`interop-desktop-lock` 与 `lock-and-resume` 从未进 gate）。删 4 行，不是 5 行。
6. **`test/fresh-install.sh` 第 2 段整段以「没装插件」为被测对象**（L53-75）：`find -name pi-session-lock`(L59)、`--omit=optional` 的 npm 行为注释(L54-55)、`SKIP --omit=optional 仍装上了 pi-session-lock`(L61)。PLAN §1 只写了「断言 `sessionLock:"fallback"` 改 `"builtin"`」，没写这段的处置。
7. **`test/cli-serve.mjs:258,266` 用 `"plugin"` 当 `probeRunningHub` 的夹具值**：值域收窄后这是不可达状态，但测试仍会绿（它只断言字符串透传）→ 会误导后人以为 `plugin` 还合法。
8. **`docs/MIGRATION.md` 没有「插件迁移条目」**（§4 只讲锁目录/判死/删锁），与 PLAN §1「`docs/MIGRATION.md` 对应迁移条目」不符：无需删改，L0 这条是空指向。
9. **`src/session-lock-fallback.mjs:163` 的 `source: opts.source ?? "pi-hub-fallback"`** 会往 `owner.json` 写带 `fallback` 语义的值；`resolveAgentDir` 的 re-export（L38）也没有外部调用方（`rg` 全仓仅本文件）。两处都属命名收敛，PLAN 未列。
10. **`test/lock-plugins.mjs` 里有与插件无关的健壮性覆盖**：断链 symlink / 空目录 / `chmod 000` 下 `/v1/plugins`、`/v1/extensions` 不 500、不误报（文件头 L2-4）。删整个文件会连带丢掉这部分。建议（不阻塞本批）：把该段迁进 `test/admin.mjs` 或 `test/smoke.mjs`；若本批不迁，在 REPORT 里显式登记为「已知覆盖缺口」。
11. **`test/lock-and-resume.mjs:13` 注释与 `test/lock-per-turn.mjs:130` 夹具值 `source:"pi-session-lock"`**：纯字符串残留，L0 未列。
12. **`README.md:128` 与 `README.md:854` 的两处 `docs/PLUGIN-DEPS.md` 链接**（以及 854 的 `test/no-plugin.mjs`）：删文件后成为坏链，PLAN 只在 §1 笼统写了「README 段落」。
13. **`package.json` 无需改**（已无 `optionalDependencies`，`files` 里 `docs` 是目录）；`CHANGELOG.md` 与 `.pi/plans/{plugin-deps,lock-decouple,ci-crossplatform,mobile-r3}/**` 属历史，只登记不改（其中 `ci-crossplatform/REPORT.md:36` 的「package.json 只有 optionalDependencies: pi-session-lock」已与现状矛盾）。

## 5 证据

### 5.1 命令（全部只读，均套 `timeout -k`）
```
cd pi-hub && rg -n --no-heading -g '!node_modules' -g '!.git' \
  'pi-session-lock|PI_HUB_SESSION_LOCK_CORE|SUPPORTED_CORE_API|REQUIRED_CORE_EXPORTS|lockCoreCandidates' .
  → 命中 15 文件（列表见报告头），行号即矩阵 #1-#89 的依据

rg -n --no-heading -g '!node_modules' -g '!.git' 'PI_SESSION_LOCK\b(?!_)' -P .
  → src/session-lock-fallback.mjs:40,42 / src/pi-session.mjs:166,168 /
    test/{lock-fallback:27,29,31, lock-per-turn:21, lock-plugins:59,68, no-plugin:6,55, smoke:537, lock-conformance:27}

rg -n --no-heading 'sessionLock|lockSource|pluginVersion|"fallback"' . -g '!node_modules'
  → 见矩阵 #11,#12,#31,#32,#33,#38,#39,#44,#49,#62 等行

rg -n 'session-lock-fallback|lockDirFor|claim\(|peek\(|release\(' src/ bin/ test/
rg -n 'plugindeps|lock-plugins|no-plugin|session-lock-compat|interop-desktop-lock|lock-conformance|PLUGIN-DEPS' .pi/plans/hub-gaps/gate.sh
  → gate.sh:44,76,85,182-185,213-216,245-249,251-255

timeout -k 5 60 node --check src/session-lock.mjs
timeout -k 5 60 node --check src/session-lock-fallback.mjs
timeout -k 5 60 node --check src/lock-protocol.mjs
  → BASELINE_OK（三文件删除前语法基线通过）

timeout -k 5 30 rg -n 'sessionLock|pi-session-lock' pi-hub-android/ --glob '!**/build/**' --glob '!**/.gradle/**'
  → 0 命中（安卓端不读这两个字段 ⇒ 本批不需要跨仓改动）
```

### 5.2 直接证据（逐字）
- `src/lock-protocol.mjs:26` — `export const SUPPORTED_CORE_API = 1;`
- `src/lock-protocol.mjs:29` — `export const REQUIRED_CORE_EXPORTS = ["identity", "lockDirFor", "peek", "claim", "release", "classify", "readOwner"];`
- `src/lock-protocol.mjs:32` — `export const IDENTITY_KEY = Symbol.for("pi.session-lock.identity");`
- `src/session-lock.mjs:158` — `export const lockSource = explicitPointerError ? "error" : plugin ? "plugin" : "fallback";`
- `src/session-lock.mjs:155` — `const impl = explicitPointerError ? refusingImplementation() : plugin ?? fallbackLock;`
- `src/session-lock-fallback.mjs:163` — `source: opts.source ?? "pi-hub-fallback",`
- `src/session-lock-fallback.mjs:42` — `if ((process.env.PI_SESSION_LOCK ?? "").toLowerCase() === "off") return false;`
- `src/pi-session.mjs:168` — `env: { ...process.env, PI_HUB: "1", PI_SESSION_LOCK: "off" },`
- `src/server.mjs:320-327` — `source/corePath/pluginVersion/coreApiVersion/supportedCoreApi/reason/hint/explicitPointerError`（8 键）
- `src/server.mjs:1816` — `const probe = peekSessionLock(entry.file);`
- `bin/pi-hub.mjs:701` — ``console.log(`session lock: ${lockSource}${lockCorePath ? ` (${lockCorePath})` : ""}`);``
- `bin/pi-hub.mjs:304` — ``const lock = health.sessionLockInfo?.pluginVersion ? `${health.sessionLock} ${health.sessionLockInfo.pluginVersion}` : health.sessionLock;``
- `.github/workflows/ci.yml:48` — `run: npm install --no-save --no-package-lock pi-session-lock@0.3.1`
- `test/fresh-install.sh:42` — `elif ! printf '%s' "$out" | grep -Eq 'session lock: (fallback|plugin)'; then`
- `test/fresh-install.sh:67` — `elif ! printf '%s' "$out" | grep -q 'session lock: fallback'; then`
- `.pi/plans/hub-gaps/gate.sh:218` — `*) fail "S 未知 lane '$1'" ;;`（selftest #4/#5 假绿的机制）
- `test/events-passthrough.mjs` — `rg -ni 'lock'` 仅命中 `options: ["Allow","Block"]`（L413-414）⇒ 无锁断言

### 5.3 解释（interpretation，非原文）
- 「保留 `sessionLockInfo` 8 键 + 值退化为 `null`」是 PLAN §1 的意图（「保留键形状（`source:"builtin"`，已删插件字段给 `null`）」），矩阵 #32 把它落成逐键清单；具体写 `null` 还是省略键，PLAN 只写了「给 null」，本报告按 `null` 列。
- 「`enabled()` 只认 `PI_HUB_NO_SESSION_LOCK`」是本报告的**建议**（依据：README:438 环境变量表只文档化它；`PI_SESSION_LOCK` 的注释自称「插件口径」）。PLAN 未表态 → 列为需 C1 拍板的取舍（§6-8）。
- 「把 `src/session-lock.mjs` 加进 `session` lane 白名单」是**建议**，PLAN lane 表把该文件放在 C1 的文件边界里，但 gate 白名单里它只在 `plugindeps`（§4-4）。

## 6 风险：删插件路径后内置锁必须保持的行为 + 现有锚点

| # | 必须保持的行为 | 现有测试锚点 | 删插件后的暴露 |
|---|---|---|---|
| 1 | **并发互斥**：两个进程抢同一 `session.jsonl`，一个 `owned`、一个 `conflict`，且冲突时不覆盖持锁者 | `test/lock-fallback.mjs`「holder 拿到锁」(L90)、「冲突时不覆盖持锁者」(L99) | 锚点保留；但 `lock-fallback` 要改 import 到 `session-lock.mjs`（§3.1），改错就整条失效 |
| 2 | **死锁回收**：持有者被 SIGKILL 后锁判 `dead` 并被回收再抢到 | `test/lock-fallback.mjs` L101-108（「残留的锁被判 dead」「死锁被回收并重新抢到」） | 锚点在，逻辑随 `claim/classify` 一起搬迁，搬迁时最容易漏 `readStartTicks(writer)` 与 3 次重试 |
| 3 | **同进程身份复用**：`identity()` 挂在 `globalThis[IDENTITY_KEY]`，多次 import / 扩展 reload 不改 `instanceId`，`classify` 判 `self` | `test/lock-per-turn.mjs`（同进程反复 claim ⇒ `already ours` 路径）；原本**唯一**的显式断言在 `test/lock-conformance.mjs`（被删） | **真缺口**：删掉 conformance 后没有测试钉 `IDENTITY_KEY` 与 `identity()===identity()`。建议在 `lock-fallback.mjs`/`lock-per-turn.mjs` 补 2 条断言（`identity() === identity()`、`classify(identity()) === {kind:"self"}`） |
| 4 | **每轮让锁**：`agent_settled` ⇒ `release()`；下一次写前重 `claim()`；桌面占着 ⇒ `409 session_locked`；只读命令永不抢锁 | `test/lock-per-turn.mjs` 场景 A（L114-117 重新认领）、场景 B（L119-139 409）、「只读命令不抢锁」(L142-148)、「关会话让锁 / rekey 重认领」(L150+) | 锚点完整；但 `owner.json` 夹具（L121-133）依赖 `bootId/startTicks/instanceId` 字段名 → 合并时字段不许动 |
| 5 | **owner.json 形状**：必备 6 字段 + 可选 `source/sessionFile/acquiredAt/ownerPid/idleYield` | `test/lock-per-turn.mjs:121-133`（夹具）、`test/lock-fallback.mjs:99`（`readOwner().pid`）、`test/lock-and-resume.mjs:58-59`（`pid` = 写者） | `claim` 的 `source` 默认值若要改（`pi-hub-fallback`→`pi-hub`），只能改默认值，不能动字段集合 |
| 6 | **子进程不抢锁**：hub 注入 `PI_SESSION_LOCK=off` 防止 pi 子进程的 session-lock 扩展先认领（否则 hub 自己永远 conflict） | 无直接断言（`lock-per-turn` 用假 child，不 spawn 真 pi） | **真风险**：PLAN 要删这行注入。若用户机器上仍装着桌面 `session-lock` 扩展且 hub 默认加载全部扩展，spawn 后子进程会先认领 ⇒ hub 后续 `claim` 拿到 conflict（`src/pi-session.mjs:164-165` 的实测注释就是描述这个）。建议：删注入的同时保留 `PI_HUB=1` 并在 REPORT 记录「pi 1.8 无原生锁、扩展侧已废置」的前提；或用 `--no-extensions` 路径验证一次真机 |
| 7 | **`/v1/health.sessionLock === "builtin"`**（L2 硬口径） | **当前无锚点**：唯一断言 `sessionLock` 的测试是 `lock-plugins.mjs:136`、`no-plugin.mjs:340`，两者都要删 | **真缺口**：L2 的验收断言在删除后会失去自动覆盖。建议把 `assert.equal(health.sessionLock, "builtin")` 加到 `test/smoke.mjs`（或 `cli-serve.mjs`）。另：`sessionLockInfo` 8 键 + `null` 也应有 1 条断言 |
| 8 | **逃生阀**：`PI_HUB_NO_SESSION_LOCK=1` 关锁后 `claim.state==="off"`、`peek.state==="off"` | `test/smoke.mjs:537`（跳过分支）、`test/lock-fallback.mjs:27-32`（清理环境防污染） | 若连 `PI_SESSION_LOCK` 别名一起删（§4-1 建议），要确认没有用户的 systemd drop-in 只设了 `PI_SESSION_LOCK=off`；README/CHEANGELOG 无此承诺 ⇒ 可删，但需在 CHANGELOG 写一条 |
| 9 | **`doctor` 的 `session lock: <source>` 行仍存在且值可 grep** | `test/fresh-install.sh:42,67`（grep）、`test/cli-serve.mjs`（不测 doctor） | 删 banner 的 `version:`/`built-in lock:` 行时，别顺手删掉这一行（矩阵 #41 已标注保留） |
| 10 | **删会话前的锁前置检查**：DELETE `?delete=1` 被活进程持有时 409 且不删文件 | `test/smoke.mjs` B1-4（L534-560+） | 该测试用 `lockDirFor` from `../src/session-lock.mjs`（L14）⇒ 导出必须保留 |

### 6.1 残余风险（本 lane 无法消除）
- 本报告只做静态清点：**没有跑** `lock-fallback`/`lock-per-turn`/`smoke`/`fresh-install`，所以「改完仍绿」必须由 C1/V 证明。
- `test/lock-plugins.mjs` 的 `/v1/plugins`、`/v1/extensions` 健壮性覆盖会随文件删除消失（§4-10），是否迁移需 L0/C1 决定。
- 真机/跨进程互通面（与桌面 `session-lock` 扩展共用一把锁）随着插件废置**不再有测试**；这是产品决策的后果，不是本批可修的缺陷，但应在 REPORT 明示「与桌面 pi 同时打开同一会话」不再受支持/不再验证。
