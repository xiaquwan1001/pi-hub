# pi-hub 运维服务层协议（版本可见性 / restart·stop / 重启续接）

> 版本：r1（批次 `ops-stability-r1`，字段名冻结）· 实现：`src/server.mjs`（`/v1/health`）、
> `src/admin.mjs`、`src/settings.mjs`、`src/cli/{restart,stop,status,update}.mjs`。
> HTTP 端点全表见 [PROTOCOL.md](PROTOCOL.md)，鉴权模型见 [AUTH.md](AUTH.md)。
> 本文是**运维语义**的唯一说明；端点字段的机检真源仍是 `pi-hub-protocol` 的 `endpoints.json`。

## 0 范围与边界

运维面只负责三件事：**机械地起停进程**、**让版本/资产错配可见**、**按开关重建 idle 会话**。
网关**不做语义判断**——这是本层最重要的一条边界：

- **不识别内容是否被打断**：不读会话正文，无法判断最后一轮是正常结束还是被打断。
- **不重发用户请求**：恢复只重建会话对象；重建成功后只投**一条**「继续」系统提示
  （`【pi:restart:resume】…继续…`），绝不替用户再发一次原始请求。
- **不跑工具**：恢复过程不发起工具调用（系统提示由会话后续自己决定如何续做）。
- **不做断电内容级恢复**：断电或 SIGKILL 后进程没机会落快照，会话文件的一致性由 pi 自己保证，
  本层不补齐、不修补、不推断「断电前应该在哪」。

推论：运维面**看到**的是 `live`/`interrupted` 计数与版本号，**决定权**始终在用户手里
（`--yes`、`--resume`、网页设置面的开关）。

## 1 R1：版本错配风险分析

用户执行 npm 升级后，服务进程**不会**自动换成新版本——升级只改了磁盘，进程还是老的。
由此产生三类错配：

| 形态 | 触发 | 症状 | 本层给的可见性 |
|---|---|---|---|
| 旧进程 + 新 `packages/web` dist | 升级后没重启；`dist/` 已被新包覆盖 | 「白屏」：HTML/CSS 是新的，`app.js?v=` 与旧进程内存里的资产对不上；或新 JS 调旧进程没有的字段/路由 | `webAssetsVersion` / `webAssetsSkew` |
| 新 CLI + 旧 hub API | 全局 CLI 已升级，进程是旧的 | CLI 调了不存在的路由 → `404 no_route`；字段缺失 → 客户端显示 `?` | `installedVersion` / `versionSkew`，`pi-hub status` 打印「进程 vX ≠ 磁盘 vY」 |
| 旧 CLI + 新 API | 少见（PATH 里是旧 prefix） | 新字段被忽略（只增字段，老客户端安全） | 同上，方向相反也报 |

蓝绿 / 前门（`scripts/hotupdate/switch.sh`，`pi-hub-front` 127.0.0.1:6768）是**例外**：
切换时新色先起、断言 `/v1/health.version` 再翻 `ACTIVE`，所以版本错配在切换瞬间就被拦住；
两色**同时**存在期间每个连接终生绑定一个后端，`versionSkew` 按各自进程判定，不会互相污染。
前门模式下的续接不在 r1 范围（快照只由被 SIGTERM 的那一色写）。

### 1.1 `/v1/health` 新增字段（只增，老客户端忽略未知字段）

```json
{ "ok": true, "version": "0.26.2", "installedVersion": "0.27.0",
  "versionSkew": true, "webAssetsVersion": "f3b9049473b39f36", "webAssetsSkew": false }
```

| 字段 | 类型 | 语义 |
|---|---|---|
| `installedVersion` | `string \| null` | 本进程自己安装前缀里 `<prefix>/package.json` 的 `version`（`update-install.mjs#installedVersionAt(SELF_ENTRY)`）；读不到/坏 JSON → `null` |
| `versionSkew` | `boolean` | `installedVersion` 与 `version` 都存在且不等才 `true`；任一无 → `false`（不制造假警） |
| `webAssetsVersion` | `string \| null` | **启动时**读 web root（`PI_HUB_WEB_ROOT` / `<server>/packages/web/dist` / 源码兜底 `<server>/packages/web`）下 `.build.json` 的 `version`；无 dist → `null` |
| `webAssetsSkew` | `boolean` | **当前** dist 的 `version` ≠ 启动时读到的值（老进程供新资产 = 白屏风险）；无 dist → `false` |

- `webAssetsVersion` 是启动快照；`webAssetsSkew` 每次请求比对当前 dist，当前值最多 **5 s** 缓存
  （每请求读文件会拖慢 health）。读失败一律 `null`/`false`，不 500。

### 1.2 客户端展示建议

- `versionSkew === true`：横幅「进程 vX，磁盘 vY —— **重启生效**」，主按钮 = `restart`（走 §2 的确认流程）。
- `webAssetsSkew === true`：横幅「网页资产已更新，进程未重启 —— 可能白屏，强刷或重启」。
  强刷不能根治（旧进程仍会供旧内存里的 index/路由），所以仍引导到 restart。
- 两者都为 `false` 时不显示任何告警行（避免「每次打开都弹一句没用的」）。
- `installedVersion === null` 只表示「不知道」，不得渲染成「有新版本」。

## 2 R2：restart / stop 的二次确认协议

判据：`GET /v1/sessions?live=1`（主令牌）或 `probeHealth().liveSessions`；**live > 0 才触发**。
`live === 0` 时行为与以前完全一致（不提问、不额外打印）。

清单字段（逐条，至多 6 行）：`id`（完整 id）· 短 id（前 8 位）· `title` · `streaming`（true 时打
`(正在生成)`）。缺 `title` 显示 `(无标题)`，`streaming` 缺失按 `false`。

| 场景 | 行为 | 退出码 |
|---|---|---|
| TTY 交互，live > 0 | 打印「会打断 N 个活跃会话：」+ 清单 + `继续？[y/N]`（默认 N）；答 `y` 才执行 | 答 `y` → 0；其它 → **1**（零动作：不发信号、不写意图文件） |
| 非 TTY 且无 `--yes` | 拒绝执行；stderr 给逐条清单 + `--yes` 提示 | **退出码 4** |
| `--yes` / `-y` | 跳过确认（非 TTY 脚本化的唯一入口） | 0 |
| `--dry-run` | 只打印「会打断谁 + 重启后是否会恢复会话」，**绝不发信号** | 0 |
| live === 0 | 直接执行 | 0 |

- `--dry-run` 与 `--yes` 可同给（dry-run 优先：不执行）。
- `--port/--host`（临时实例）分支的安全语义不变：确认逻辑同样生效。
- `pi-hub update` 的安装前 `继续？[y/N]` 追加同一份 live 清单；非 TTY 仍要求 `--yes`（现状）。
- 安卓 `RestartConfirmDialog` 已自带确认，本层不改其协议；`POST /v1/admin/restart` 的 409 live
  二次确认登记为后续项，r1 不做。
- 脚本/CI 里**不要**写裸 `pi-hub restart`：要么 `--dry-run` 先看，要么显式 `--yes`，
  并按退出码 4 分支（4 的意思是「有人在用，请显式决定」，不是失败）。

## 3 R3：重启续接契约（纯机械，不含语义）

### 3.1 开关（三源，优先级从高到低）

1. `settings.json` 的 `resumeAfterRestart`（bool，默认 `true`，网页设置面可写；`false` 显式关闭）；
2. `PI_HUB_RESUME_AFTER_RESTART`（env，`1`/`0`，显式覆盖文件值）；
3. `admin.json` 的 `resumeAfterRestart`（**legacy**，读兼容；写时与 `settings.json` 同步两份）。

`--resume/--no-resume` 只影响**这一次**重启，写进意图文件，不改持久化开关；两者同给 = 参数冲突（退出码 1）。
显式 env 覆盖开关，但**不**绕过意图/TTL。

### 3.2 意图文件 `restart-intent.json`（字段逐字冻结）

```json
{ "version": 1, "at": "2026-12-11T08:00:00.000Z", "pid": 12345, "source": "cli", "resume": true }
```

| 字段 | 类型 | 语义 |
|---|---|---|
| `version` | `1` | 文件格式版本；其它值视为无意图 |
| `at` | ISO 8601 | 写意图的时刻，TTL 的起点 |
| `pid` | number | 发起重启的进程 pid（诊断用，不参与判定） |
| `source` | `"cli"` \| `"admin"` | `pi-hub restart` / `POST /v1/admin/restart|update(restart:true)` |
| `resume` | `boolean?` | 本次是否恢复（`--resume/--no-resume` 或请求体 `resume`）；缺省 = 按开关 |

写意图的入口只有两个：`pi-hub restart` 与 `POST /v1/admin/restart|update(restart:true)`。

### 3.3 快照 `interrupted.json` 与 TTL

**会话子进程是独立进程组（POSIX `detached`），hub 退出/重启时对整组同步 SIGKILL**（不等 3s 定时器，避免 Gradle/Firefox 类后代留在 service cgroup）；判据 `test/orphan-reap.mjs`。

hub 收到 SIGTERM 时写 `interrupted.json`（含 `at`、`reason`、`sessions[]`；每条
`sessionId`/`title`/`cwd`/`sessionFile`/`wasStreaming`）。
其中 `intent` 字段仅在「意图文件存在且 `at` ≤ **10 min**」时写 `"restart"`；否则不写/写 `"stop"`。

判定（新进程 `markReady`）：

- `snapshot.intent === "restart"` 且 `snapshot.at` ≤ **10 min** 且（开关开 或 本次请求 `resume:true`）→ 执行恢复；
- 否则全部 skipped，`reason` 为 `"not_a_restart"` / `"expired"` / `"resume_disabled"`；
- 单条失败再细分：`no_cwd` / `no_session_file` / `invalid_snapshot` / `lock_conflict` / `file_missing` /
  `permission_denied` / `too_many_live` / `open_failed`。

恢复动作 = `registry.open({id, cwd, name, sessionFile})`（重建 idle 会话，与手动打开同一路径）；
成功重建后（且仅 resumed、同一 sessionId 一次）投一条系统提示 `【pi:restart:resume】…继续…`
（`session.command("prompt", {message})`，单条 5s 超时；失败/超时记 `continueSkipped` 不影响 resumed
计数与其它会话，并在 `interrupted.json` 行标 `continueNotified`）。skipped/`resume:false` 不投。
失败只记 skipped，不影响启动。

**纯 `pi-hub stop` → `start` 不恢复**：快照照样写（供 UI 显示「上次中断了 N 个」），但没有重启意图，
所以 `reason:"not_a_restart"`。TTL 上限（10 min）可用 `RESTART_RESUME_MAX_AGE_MS` 调整；
测试可显式注入 snapshot/intent 来跑「过期」「开关关」的阴性对照。

## 4 退出码（CLI 稳定契约）

| 码 | 含义 |
|---|---|
| **0** | 成功（含 `--dry-run`、本来就没在跑、`--yes` 通过） |
| **1** | 取消/失败（用户答 N、重启失败、参数冲突、systemd 归属不符） |
| **4** | 需要二次确认但当前非交互（live > 0 且无 `--yes`） |

退出码 4 是**稳定契约**：脚本化调用必须显式处理它（补 `--yes`，或改走 `--dry-run` 观察）。

## 5 排障（三条）

1. **升级了但不生效**：`pi-hub status` → 看「进程 vX / 磁盘 vY」。`versionSkew:true` 就 `pi-hub restart`
   （live>0 会先列会话、要 `--yes`）；`webAssetsSkew:true` 先强刷，仍旧白屏就重启。
2. **`pi-hub restart` 退出 4**：不是故障，是有活跃会话且当前非交互。看一眼 stderr 的清单，
   确认可以打断再 `pi-hub restart --yes`；拿不准就先 `--dry-run`。
3. **重启后会话没回来**：看 `interrupted.json` 的 `intent` 与 `at`——
   `intent !== "restart"` = 这次是 stop/start（设计如此）；`at` 超过 10 min = `expired`；
   开关没开 = `resume_disabled`。都没问题还起不来，看该条 `reason`（多为 `lock_conflict`/`file_missing`）。
