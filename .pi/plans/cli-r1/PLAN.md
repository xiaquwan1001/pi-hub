# PLAN: CLI 命令面收敛 + update/install 家族 + systemd 职责划分 — 2026-12-09

> L0（父会话）唯一产物：契约由 L0 定死。L1/L2 只实现，不改本文件；分歧写进各自 `LANE.md` 上报。

## 0. 用户诉求（原话拆成可验收的四条）

1. 命令面收敛到 `status / start / restart / stop / web / token / help(-h) / version(-v)`，去掉重名与旧兼容命令（`auth`、`pair`、`pair-code`、`devices`、`doctor`、`listen`、`settings`、`sessions`、`web-sessions`、`totp`、`tutorial`、`changelog`、`web-login`、`server`、`service`、`sessions-index`）。
2. 新增 `update`：检查 + 升级（含 `--check`）。
3. 命令行日常执行时也要有升级提示（例：`pi-hub start` 结束前一行），且**不许拖慢命令**。
4. 新增 `install` / `uninstall`：装/关开机自动化服务；先定 systemd 与进程内各自的职责。

## 1. 事实基线（L0 实测，2026-12-09 05:4x）

| 事实 | 指回命令 |
|---|---|
| 本机 `pi-hub` 在 PATH 上是 **0.17.6**（fnm v26.13.0 前缀） | `readlink -f $(command -v pi-hub)` → `…/node-versions/v26.13.0/installation/lib/node_modules/pi-hub-server/bin/pi-hub.mjs`；该目录 `package.json` version=0.17.6 |
| npm 全局前缀（当前 shell）是 **fnm v24.22.0**，且 `pi-hub-server` 是指向本仓的 **link** | `npm root -g` → `…/v24.22.0/installation/lib/node_modules`；`npm ls -g pi-hub-server` → `pi-hub-server@0.21.0 -> ../../pi-hub-suite/pi-hub` |
| **npm registry latest = 0.17.6**，GitHub releases latest = **v0.21.0**（0.17.7–0.21.0 从未 publish） | `npm view pi-hub-server version dist-tags` → `{version:"0.17.6"}`；`gh release list --limit 8` → `v0.21.0 Latest` |
| CI 只 `npm pack` + 上传 artifact，**没有 publish job** | `.github/workflows/ci.yml`（`grep -n publish` 只有 `npm pack` 段） |
| `npm i -g` 的 protobufjs 警告与 pi-hub 自身脚本无关 | `pi-hub/package.json` 无 `install/postinstall`（只有 `prepublishOnly/check`）；`npm ls -g protobufjs` → `@agegr/pi-web → pi-ai → @google/genai`（另有 `pi-mailbox → pi-coding-agent → pi-ai`） |
| npm 的 allow-scripts 是**逗号分隔列表**，当前只放行 `@agegr/pi-web` | `~/.npmrc`: `allow-scripts = ["@agegr/pi-web"]`；npm 11.19.1 `definitions.js` 的 `allow-scripts` 说明「Comma-separated list」 |
| 现有 surface：PUBLIC 6 条 + HIDDEN 14 条 + 别名 5 条 | `bin/pi-hub.mjs` 顶部 `PUBLIC_COMMANDS` / `HIDDEN_COMMANDS` / `COMMAND_ALIASES` |
| `serve` 是**真身**（systemd ExecStart 与 start/restart 都 spawn 它），`boot` 是 `pi-hub-boot.service` 的入口 | `bin/pi-hub.mjs` 末尾 `serve` 段；`systemd/pi-hub.service` ExecStart；`src/boot.mjs` 注释 |

**两条 P0 后果**（写进验收，不许绕）：

- **发布链断了**：`update` 若以 GitHub 版本为准，用户执行完 `npm i -g pi-hub-server@latest` 仍拿到 0.17.6 ⇒ 死循环「有新版本但升不上去」。所以 `update` 的**权威可安装版本 = npm registry**；GitHub release 只做 notes 与「发布链告警」。
- **本机 PATH 上的 pi-hub 与 npm 前缀不是同一份**：`install` 的 unit 必须写绝对路径（`process.execPath` + 当前 entry），`update` 必须打印「我更新的是哪个前缀 / PATH 上会生效的是哪一份」，并事后核对 `pi-hub -v`。

## 2. 契约 A：命令面（定稿）

### 2.1 对外命令（`-h` 只列这 10 条）

| 命令 | 职责 | 主要 flag |
|---|---|---|
| `status` | 只读状态（进程/单元、地址、live、版本、令牌路径、生效 maxLive、安装位置）+ 升级提示 | `--json`、`--doctor`（原 doctor 自检，pi 不可用 exit 1）、`--port/--host` |
| `start` | 起 hub 并确认 `/v1/health`（systemd 优先，否则 detach）；**打出 6 位配对码**（原 auth 的默认行为） | `--port/--host/--no-open` |
| `restart` | 停→起→等 health，逐步耗时；版本变了打新版 notes | `--port/--host` |
| `stop` | 停并确认端口无应答 | `--port` |
| `web` | 一旦性登录码 + 打开浏览器；`--tutorial` 打开本地教程页（原 tutorial） | `--ttl/--no-open/--print/--tutorial/--port/--host` |
| `token` | 凭据与设备（原 auth --token / pair / pair-code / devices / web-sessions） | 无参=主令牌；`--pair`；`--devices [--revoke <id\|name>]`；`--web [--revoke <id\|all>]` |
| `update` | 检查/升级（见契约 B） | `--check`、`--json`、`--notes`、`--yes`、`--no-restart`、`--force`、内部 `--refresh-cache` |
| `install` | 安装/更新开机服务与部署配置（见契约 C） | `--dry-run/--print`、`--host/--port`、`--max-live N`、`--totp`、`--boot`、`--restart` |
| `uninstall` | 关掉开机服务并删单元；`--purge` 才删 hub.env | `--dry-run`、`--purge` |
| `help` / `version` | `-h/--help [cmd]`、`-v/--version`（**version 输出加安装路径与 node 版本**，本机双前缀坑的唯一解法） | — |

### 2.2 内部命令（接受、不出现在 `-h`、`--help <name>` 不给文案，文档标注 internal）

| 命令 | 谁用 | 说明 |
|---|---|---|
| `serve` | `pi-hub.service` 的 `ExecStart`、`start/restart` 的 detach 分支、`web` 的后台拉起 | 前台跑 hub。**不是**兼容别名，是真身 |
| `boot` | `pi-hub-boot.service` 的 `ExecStart` | 开机按白名单拉起会话（判定逻辑在 `src/boot.mjs`，不改） |

- 内部命令被用户敲到时：照常执行，只在 stderr 前加一行 `（internal：给 systemd 用，日常请用 pi-hub start）`。
- 其余 16 个旧名/别名**一律 exit 2 + unknown**；unknown 提示里保留编辑距离建议，但建议表只含对外命令。

### 2.3 旧名 → 新入口映射（文档与 CHANGELOG 照这张表写）

| 旧 | 新 |
|---|---|
| `auth` / `pair-code` | `start`（默认已打码）或 `token --pair` |
| `auth --token` | `token` |
| `pair --approve/--deny/--force` | `token --devices`（待批准列表并入设备视图；approve/deny 保留在 `token --pair --approve <code>`）※见 §5 裁定 1 |
| `devices [--revoke]` | `token --devices [--revoke]` |
| `web-sessions [--revoke]` | `token --web [--revoke]` |
| `doctor` | `status --doctor` |
| `listen [--host/--port/--reset]` | `install --host/--port`（systemd）/ `start --host/--port`（临时）；`--reset` 不再提供 |
| `settings [--max-live N]` | `install --max-live N`；读值看 `status` |
| `totp setup/verify` | `install --totp`（生成并写 hub.env）/ `install --totp --verify <code>` |
| `tutorial` | `web --tutorial` |
| `changelog [--since/--json]` | `update --notes [--since <ver>]` / `update --json` |
| `sessions` | 删除（状态与网页/App 列表已覆盖） |
| `web-login` / `server` / `service` / `sessions-index` | 删除（别名） |

## 3. 契约 B：update 家族

### 3.1 版本源与判据（唯一口径）

- **可安装版本**（决定「能不能升上去」）：`https://registry.npmjs.org/pi-hub-server/latest` 的 `version`（8 s 超时，curl 优先、node https 兜底，复用 `src/update-check.mjs` 的取数风格）。
- **发布版本**（决定 notes 与告警）：GitHub releases latest（现有 `getUpdateInfo`）。
- 三态打印（必须区分，不许合成）：

  | 条件 | 输出 |
  |---|---|
  | npm latest ≤ 本地 | `已是最新 v<本地>` |
  | npm latest > 本地 | `有新版 v<本地> → v<npm>；升级：pi-hub update` |
  | GitHub > npm latest | 追加一行 `⚠ 发布链告警：GitHub 有 v<gh>，npm 只有 v<npm> —— 先在主机补发 npm 版本（npm-pub publish）` |

- `--check`：只打印判据，退出码 0=已最新 / 1=有可安装新版 / 2=检查失败（网络）；`--json` 输出 `{local,npm,github,notes:{version,items},updateCommand,publishChainBroken,checkedAt}`。

### 3.2 `pi-hub update` 执行路径

1. 缓存/网络取版本（同 3.1）；`--check` 到此为止。
2. 打印「将执行 `<label>`」（label 来自 `src/admin.mjs` 的 `updateCommandOf(env)`，**不另造一份**：npm 全局装 = `npm i -g pi-hub-server@latest`；git 部署用 `PI_HUB_UPDATE_CMD`）。
3. 非 TTY 且没 `--yes` ⇒ 打印命令并 exit 1（不静默改机器）。
4. 执行（stdio inherit，`timeout -k` 级别的硬超时 10 min）；失败原样退出其退出码。
5. 事后核对：`readlink -f $(command -v pi-hub)` 读到的 `package.json` 版本 vs 期望；**不一致就显式说「PATH 上生效的是 <路径> v<x>（npm 前缀 <prefix> 更新的是另一份）」**，exit 3。
6. `--no-restart` 跳过；默认在 systemd 单元可用时打印 `pi-hub restart` 并**询问**（TTY）后执行；重启成功后打新版 notes（复用 `restart` 现成逻辑）。
7. 内部 `--refresh-cache`：只刷新缓存文件后静默 exit 0（供 §3.3 的后台刷新用，不出现在帮助里）。

### 3.3 升级提示（不许拖慢）

- 新模块 `src/update-cache.mjs`：文件 `$CONFIG_DIR/update-cache.json`（0600），`{checkedAt, local, npm, github, updateCommand}`。
- **热缓存**（写入 < 1 h）：CLI 直接读文件，零网络。
- **冷/过期缓存**：本命令**不等待**，detached spawn `node <entry> update --refresh-cache`（stdio ignore，unref），本次不打印。下一次命令就能看到。
- 打印位置：对外命令**成功收尾前**最后一行（`status/start/restart/stop/web/install/update`；`token` 也打，但 stdout 是令牌、提示走 **stderr**）。
- 抑制条件（任一）：`!process.stdout.isTTY`（管道/脚本）、`PI_HUB_NO_UPDATE_CHECK=1`、`-v/--version`、`--json`、`update` 自身（它已经在讲版本）。
- `serve` 的 `announceUpdate()` 改成写同一份缓存文件 + 打印（服务端仍 1 h 一次），不再单独维护第二个 TTL。

## 4. 契约 C：install / uninstall 与 systemd 职责划分

### 4.1 划分判据（写进 README「部署」段）

> **声明式、无状态、崩溃后可安全重放 → systemd；需要读业务状态（会话/配对/更新）、需要人确认或有交互 → CLI 或 hub 进程。**

| 事项 | 归属 | 落点 |
|---|---|---|
| 进程守护 / 崩溃重启 / 停超时 | systemd | `pi-hub.service`: `Restart=on-failure`、`RestartSec=3`、`TimeoutStopSec=15`、`StartLimitIntervalSec/Burst` |
| 开机自启（无登录会话也行） | systemd + linger | `WantedBy=default.target` + `loginctl enable-linger`（`install` 只**提示** `sudo loginctl enable-linger $USER`，不自己 sudo） |
| 启动环境（PATH/HOST/PORT/IDLE/MAX_LIVE 种子/ALLOW_SELF_UPDATE/TOTP） | systemd（EnvironmentFile） | `%h/.config/pi-hub/hub.env`（0600，`install` 写） + unit 里 `EnvironmentFile=-%h/.config/pi-hub/hub.env`；兼容旧 `environment.d`/drop-in 不强删 |
| 日志 | systemd（journald） | stdout/stderr 由 journald 收；detach 模式仍用 `hub.log`（保留，不新增轮转） |
| 启动顺序 | systemd | `After=network-online.target`、`Wants=network-online.target` |
| 开机拉起会话 | systemd timer → CLI | `pi-hub-boot.timer`（`OnBootSec=90s`）→ `pi-hub-boot.service`（oneshot，`ExecStart=<abs> boot --wait-ready 60s`，`After=pi-hub.service`）；**只在 `boot-sessions.json` 存在时安装** |
| 更新检查 | hub 进程 + CLI 缓存 | 不加 `pi-hub-update.timer`：更新检查无副作用但要联网，放 timer 会把「网络失败」变成 journal 噪声；CLI 冷缓存后台刷新已覆盖 |
| 自我更新（装包） | CLI `update` | hub 内 `/v1/admin/update` 保持原样（`PI_HUB_ALLOW_SELF_UPDATE=1` 才开），本批不改、不推广 |
| 会话白名单判定 | hub 进程 | `src/boot.mjs` 逻辑不动；systemd 只负责定时与重放 |

### 4.2 文件与幂等

- 模板：`systemd/pi-hub.service.in`（新增，含 `__NODE__ __ENTRY__ __HOME__` 占位）+ `systemd/pi-hub-boot.service.in` + `systemd/pi-hub-boot.timer.in`。`systemd/pi-hub.service` 保留为「人肉复制版」（内容与渲染结果同源，gate 断言一致）。
- `install` 写：`~/.config/systemd/user/pi-hub.service`、可选 `pi-hub-boot.{service,timer}`、`~/.config/pi-hub/hub.env`。
- 幂等：写前读旧文件，内容相同则 `SKIP(unchanged)`；不同则打印 diff 摘要再写。**绝不删用户手写的 drop-in**（`pi-hub.service.d/*.conf` 不动）。
- 序列：`systemctl --user daemon-reload` → `enable --now pi-hub.service`（已在跑则只 `enable`，除非 `--restart`：走现成 `restartHub`）。全程 `timeout -k`（systemctl 单次 4 s）。
- `--dry-run/--print`：打印 3~4 个文件的**完整内容**，不执行任何 systemctl。
- `uninstall`：`disable --now pi-hub.service pi-hub-boot.timer`（存在才做）→ 删两个/三个 unit → `daemon-reload`；`--purge` 额外删 `hub.env` 与 `update-cache.json`（**token / devices / settings / boot-sessions 一律保留**）。
- 退出码：0 成功；1 systemctl 失败；2 参数/环境非法（node < 22.19、entry 不可读）。

## 5. 待裁定（L0 已定，L1 不再问）

1. **`pair --approve/--deny` 的去向**：并入 `token --pair`（`--pair --approve <code> [--force]`）；legacy 签名的 `--force` 防线（SSH/TTY 判定）**原样保留**。
2. **`status` 的退出码**保持 0=在跑 / 1=没在跑（脚本兼容）；`--doctor` 时 pi 不可用 → 1，其余 WARN 不影响。
3. **命令实现落点**：`bin/pi-hub.mjs` 只做「argv 归一 + 命令表查表 + 错误兜底 + 通用提示」，每条命令一个模块在 `src/cli/<name>.mjs`（导出 `run(ctx)`），共享 `ctx`（argv、flag/has 解析、CONFIG_DIR、PORT/HOST、版本、输出函数）。**不新增第二个大型 if 链**。
4. 不引入任何 npm 依赖（保持零依赖）。
5. `serve`/`boot` 是 internal，不是兼容别名；不为其写 `--help` 文案，只在 README「维护者」段出现。

## 6. lane 表（派单前置，rule 26）

| lane | 边界（只许改这些） | gate | 依赖 | 资源 |
|---|---|---|---|---|
| `cli` | `bin/pi-hub.mjs`、`src/cli/**`（新）、`src/help-text.mjs`、`test/cli-serve.mjs`、`test/help-surface.mjs`（新） | `gate.sh --lane cli` | — | 无构建 |
| `update` | `src/update-cache.mjs`（新）、`src/update-install.mjs`（新）、`src/cli/update.mjs`、`src/server.mjs`（仅 `announceUpdate` 段落，≤15 行）、`test/update-cli.mjs`（新） | `gate.sh --lane update` | `cli`（要命令表与 ctx） | 无 |
| `install` | `src/systemd-install.mjs`（新）、`src/cli/install.mjs`、`src/cli/uninstall.mjs`、`systemd/*.in`（新）、`systemd/pi-hub.service`、`test/install.mjs`（新） | `gate.sh --lane install` | `cli` | 无（测试用假 systemctl） |
| `docs` | `README.md`、`docs/FIRST-RUN.md`、`docs/MIGRATION.md`、`web/tutorial.html`、`CHANGELOG.md` | `gate.sh --lane docs` | `cli` | 无 |
| `review` | 只读 | `gate.sh --all` 独立重跑 | 全部 | 无 |

- 并行纪律：`cli` **先落**（它定义 `src/cli/*` 的 ctx 与命令表），然后 `update` / `install` / `docs` 并行；三者文件不重叠（`docs` 不碰代码，`update` 不碰 `systemd/`）。
- 每个 lane 收工写 `.pi/plans/cli-r1/LANE-<lane>.md`：改了什么 / gate 输出末 20 行 / 待裁定分歧。
- `review` 由**产出方之外**的 reviewer 跑：① `gate.sh --all`；② 阴性控制：把 `update-cache.json` 的 npm 版本写到低于本地 → 必须打印「已是最新」；把 GitHub 版本写成高于 npm → 必须打印发布链告警；③ 抽样 read 3 个新文件。

## 7. 全局 gate 判据（`.pi/plans/cli-r1/gate.sh`）

0=PASS，1=FAIL，77=SKIP（诚实跳过并打原因）；`--selftest` 必须能自证会红。lane 明细见 gate 脚本内的 `allow_for()` 与断言。

## 7.5 发版链路（L0 自己做，不派 lane）

- `package.json` version → 0.22.0；CHANGELOG 段头 `## v0.22.0 — <date>`（`src/changelog.mjs` 不认前导 `[`，gate D3 已按 `parseChangelog[0].version === package.json.version` 断言）。
- `.github/workflows/ci.yml` 的 unit-test 步骤补 `cli-serve` / `help-surface` / `update-cli` / `install` 四个测试（它们不依赖 pi 二进制、不碰真 systemd）。
- 发布：`npm-pub publish`（keyring，无需 OTP）→ 核实 `npm view pi-hub-server version`；再 commit / push / tag `v0.22.0` / `gh run watch` / `gh release view` 核资产。

## 8. 本批不做

- `pi-hub-android/**` 与 `web/app.js` 的界面改动（它们只消费 `/v1/update`，字段不变）。
- `pi-mailbox → pi-coding-agent` 依赖减肥（另开 lane；本批只记事实）。
- 自动更新 timer、CI 里加 npm publish（需要 secret；本批只把「发布链告警」做进 update，并把补发动作列为收尾待办）。
- 重写 `src/boot.mjs` 判定逻辑。
