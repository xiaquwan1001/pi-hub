# REPORT: CI action 版本 + 服务端跨平台（Windows） — 2026-12-05

机检入口：`bash .pi/plans/ci-crossplatform/gate.sh`（0=PASS / 1=FAIL / 77=SKIP）
本次实测：`GATE: PASS`（13 条判据全绿）；阴性控制（注入 checkout@v4、裸 `spawn(PI_BIN)`、`/sys/class/net` 读取三处破坏）
→ `GATE: FAIL (3)`，对应三条判据各红一次，非旁路。

## 一、CI 的「Node.js 20 is deprecated」警告

原因：workflow 里用的 action 是 node20 运行时（`actions/checkout@v4`、`actions/setup-node@v4`、
`actions/setup-java@v4`、`gradle/actions/setup-gradle@v4`），GitHub 强制它们在 node24 上跑，于是每个 job 报一条 annotation。

按各 action 当前 major 的 `action.yml` 实测 `runs.using`（`curl raw.githubusercontent.com/<repo>/<ref>/action.yml`）：

| action | node20 时代 | node24 时代 | 本批采用 |
|---|---|---|---|
| actions/checkout | ≤v4 | v5 / v6 / v7 | **v7** |
| actions/setup-node | ≤v4 | v5 / v6 / v7 | **v7** |
| actions/upload-artifact | ≤v5（v5 仍是 node20） | v6 / v7 | **v7** |
| actions/setup-java | ≤v4 | v5 / v6 | **v6** |
| gradle/actions/setup-gradle | ≤v4 | v5 / v6 | **v6** |

改动落点：`pi-hub/.github/workflows/ci.yml`（test + pack 两个 job）、`pi-hub-android/.github/workflows/ci.yml`（assemble + release 两个 job）。
两个仓的 5 处 action 全部升到 node24 major（`gate.sh` A3 逐行核 major，不是核有没有 v4 字样）。

已知行为差异（都不是 bug，按需再做）：
- `checkout@v6+` 把凭据写到单独文件、`v7` 默认拒绝 `pull_request_target`/`workflow_run` 里的 fork PR checkout。两个仓都只用 `push` / `pull_request`，不受影响。
- `upload-artifact@v6+` 要求 runner ≥ 2.327.1（GitHub 云 runner 已满足；本仓明确不跑本地 runner）。
- `setup-java@v6` 默认不再注册 Java problem matcher（编译器告警不再变成 PR 上的 annotation，日志仍有）。

## 二、服务端跨平台能力评估（目标：Windows 直接可用）

结论先行：**底座本来就是可移植的，但代码里有 10 处「只在 Linux 上成立 / Windows 上语义不同」的调用，其中 4 处会直接让 Windows 起不来**。
本次全部收口，Windows 侧从「能不能起」变成「已经能起、且有 CI 在证明」。

底座（无需改动即已跨平台）：
- 零第三方依赖、无原生模块（`package.json` 只有 `optionalDependencies: pi-session-lock`）。
- 路径拼接一律 `path.join` / `path.resolve`，边界比较用 `path.sep`；配置目录走 `os.homedir()`。
- 网络侧只用 `node:net`/`node:http`（`net-allow.mjs` 自己算 CIDR，不调 `ip`/`ifconfig`）。
- `chmod 0600/0700` 在 Windows 上是 no-op（语义退化但不报错），不当故障。

会直接坏掉的（已修）：

| # | 位置（修前） | Windows 上的后果 | 修法 |
|---|---|---|---|
| 1 | `src/pi-session.mjs` `spawn(PI_BIN, …)` | `pi` 是 npm 的 `pi.cmd`，`spawn` 不能执行批处理 → `EINVAL`，**一个会话都建不起来** | 新增 `src/pi-spawn.mjs`：`piSpawnSpec()` 在 win32 上走 `cmd.exe /d /s /c` + 逐参数按 MSVCRT 规则加引号 + `windowsVerbatimArguments`；显式 `.exe` 时仍直连 |
| 2 | `src/rpc-once.mjs` `spawn(PI_BIN, …)` | 同上 → `/v1/models`、命令表全挂 | 同上（同一层） |
| 3 | `src/pi-version.mjs` `spawn` + `/usr/bin/timeout` | `timeout(1)` 不存在（代码已兜底），但 `spawn(pi)` 同样 EINVAL → `doctor` **直接非 0 退出** | 走 `piSpawnSpec`；Windows 上不用 `timeout(1)`，由自身计时器兜底 |
| 4 | `bin/pi-hub.mjs` `readPromptSync` 的 `fs.readSync(0,…)` | Windows 控制台句柄不支持同步读 → `ENXIO`/`EINVAL` 抛出，**首次 `serve` 崩在交互提问上** | 读失败只提示一句并取默认值（`--host/--port`、`PI_HUB_HOST/PORT` 仍可指定） |
| 5 | `bin/pi-hub.mjs` `hasTailscaleTun()` 读 `/sys/class/net` | 永远 false（只是提示错，不致命） | 改 `os.networkInterfaces()`：Linux `tailscale0` / Windows `Tailscale` 适配器按名字命中，macOS 的 utunN 按 100.64.0.0/10 网段命中 |
| 6 | `src/pi-session.mjs`/`rpc-once.mjs`/`pi-version.mjs` 的 `child.kill()` | Windows 无 SIGTERM 语义、`kill()` 只杀直接子进程 → pi 起的 bash/subagent/LSP 变孤儿；`SIGKILL` 那一步也带不走子进程 | `src/pi-spawn.mjs` 的 `killChildTree()`：win32 用 `taskkill /T`（礼）→ 3 s 后 `/T /F`（兵），POSIX 仍原样转发信号；并加 `childExited` 守卫，避免按已回收 pid 发信号（Windows pid 复用会误杀） |

不会坏但会「行为缩水」的（已显式声明，不再静默）：

7. **会话锁的判活能力**：`/proc/sys/kernel/random/boot_id` 与 `/proc/<pid>/stat` 的 starttime 是 Linux 专有。
   Windows/macOS 上这两条判定跳过，只剩「pid 还活着吗」。互斥强度不变（mkdir 原子性不依赖平台），
   但 pid 复用检测不可用；方向永远是 fail-open（宁可 `unknown`，不误判 `dead`）。
   新增 `capabilities()`，`pi-hub doctor` 打印 `WARN 会话锁能力降级：…`，`README` 同步写明。
8. **`systemd/pi-hub.service` 只对 Linux 有意义**：README 新增 Windows 一节，给「任务计划程序 / pm2」的替代做法。
9. **路径大小写**：Windows 文件系统不敏感，`/v1/sessions/:id/export` 里 `path.dirname(exported) !== dir` 的逐字比较会误判 500。
   新增 `samePath()`（win32 比较前小写，POSIX 保持逐字），`pathInside()` 与 export 边界都改用它。
10. **信号**：`process.on("SIGTERM")` 在 Windows 上永不触发；改为按平台注册 `SIGINT`+`SIGBREAK`。

Windows 上仍会被 cmd 展开的已知口子（写进 README）：命令行里的 `%VAR%` 片段。会话名/路径里别用 `%…%`。

## 三、CI 实测（2026-12-05，master 推送后 GitHub 云 runner）

| 仓 | run | 结果 |
|---|---|---|
| `xiaquwan1001/pi-hub` | [47528672956](https://github.com/xiaquwan1001/pi-hub/actions/runs/47528672956) | **success**：`ubuntu-latest/node22`、`ubuntu-latest/node24`、**`windows-latest/node22`**、**`windows-latest/node24`** 四个 job 全绿；run 页 **ANNOTATIONS 段为空**（node20 deprecation 警告已消失） |
| `xiaquwan1001/pi-hub-android` | [47528345929](https://github.com/xiaquwan1001/pi-hub-android/actions/runs/47528345929) | **success**（assembleDebug 3m28s，artifact `app-debug-apk`） |

Windows job 头两次是红的，**红的都是测试自己的 Linux 假设**（这正是加这个 job 的意义）：

1. `test/lock-fallback.mjs`：子脚本用裸绝对路径 `import { … } from "D:\a\…\session-lock-fallback.mjs"`
   → `ERR_UNSUPPORTED_ESM_URL_SCHEME`（Windows 盘符被当成 URL scheme）。改成 `pathToFileURL().href`。
2. `test/listen.mjs`（以及 `smoke.mjs`/`pairing.mjs` 同类断言）：`mode & 0o777 === 0o600`。
   Windows 的 `chmod` 是 no-op（读回恒 `666`），这条在 win32 上**诚实 SKIP/不适用**，不当缺陷。
   顺带确认：`events-passthrough`（53 项）、`registry-evict`、`pi-spawn` 在 windows-latest 上一开始就全绿。

android 仓现在还剩**一条与 node 无关**的 annotation：
`Gradle 8.14.3 is out of date`（gradle/actions v6 的 EOL 检查新加的提示）。
不在本批范围：AGP 8.13.0 不支持 Gradle 9.x，要消掉它得 AGP→9 + Gradle→9 一起升并且过真机回归，属独立任务。

## 四、证据（怎么复核）

```bash
cd pi-hub
bash .pi/plans/ci-crossplatform/gate.sh      # A1–A6 + S1，期望 GATE: PASS
node test/smoke.mjs                          # 端到端：真 pi 子进程（已走 piSpawnSpec）→ SMOKE: OK
```

- 本机实测 `2026-12-05`：
  - `bash .pi/plans/ci-crossplatform/gate.sh` → `GATE: PASS`（13 PASS / 0 FAIL）
  - 阴性控制（临时副本注入 3 处破坏）→ `GATE: FAIL (3)`，A3/A4/A5 各红一条
  - `node test/check-syntax.mjs` → `43/43 files ok`
  - `node test/smoke.mjs` → `SMOKE: OK`（含 `export written` 433486 B、`files outside upload dir 403`、`delete locked session 409`）
- **Windows 判据由 CI 给**：`pi-hub` workflow 的矩阵是 `os: [ubuntu-latest, windows-latest] × node: ["22","24"]`，
  同一个 job 跑语法检查 + `events-passthrough` / `registry-evict` / `pi-spawn` / `lock-fallback` / `listen`（结果见上节）。
- CI 里原来的「bash glob 语法检查」已换成 `npm run check`（`test/check-syntax.mjs`，Node 枚举文件）：
  PowerShell 不展开 glob，旧写法在 Windows 上会静默什么都不查；`prepublishOnly` 一并换成同一脚本。

## 五、剩余待办（未做，按需）

- 真机 Windows 的**手工**验收（`pi-hub serve` + 手机连上建会话）还没做：本机无 Windows，CI 只覆盖到单测层
  （`piSpawnSpec` 的 win32 分支有离线单测，但没有在真 Windows 上跑过真的 `pi.cmd`）。
- android 仓的 Gradle EOL 提示（见上节），要升 AGP 9 才能消。
- Windows 开机自启没有提供脚本（任务计划程序的 XML / pm2 ecosystem 文件），README 只给做法描述。
- `pi-hub-android` 的构建在 Windows 上未验证（不在本批目标内；`gradlew.bat` 已存在）。
