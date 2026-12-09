# PLAN: cli-r2 — 临时实例语义 / 真 systemd 冒烟 / 依赖减肥 — 2026-12-09

> 承接 `.pi/plans/cli-r1/REPORT.md` 的「遗留」。L0 定契约，L1/L2 只实现。

## 0. 本批三条（都是 cli-r1 明确留的账）

| # | 事项 | 为什么现在做 |
|---|---|---|
| 1 | **真 force-detach 临时实例**：`start --port/--host` 在装了 systemd 单元时要真的另起一个 detached hub，而不是报错 | cli-r1 只做了「说清楚 + 提前报错」，这是唯一被用户可见能力回退的点 |
| 2 | **真 systemd 冒烟**：一条能验「install 生成 → daemon-reload → start → hub.env 生效 → uninstall 清干净」的脚本 + 默认 SKIP 的测试 | 目前 install 单测全用假 systemctl，真 systemd 语义（EnvironmentFile / cgroup / enable）从没被验过 |
| 3 | **依赖减肥**：`pi-mailbox` / `pi-session-integrity` 把 `@earendil-works/pi-coding-agent` 的 peer 标 optional，pi-hub 的 `npm i -g` 不再拖 125 个包 | 实测 `npm i -g` 8 s / 125 包；pi-hub 只 import 它们的 `./contract`，运行期 peer 由宿主 pi 提供 |

## 1. 事实基线（L0 实测 2026-12-09 16:0x）

| 事实 | 指回命令 |
|---|---|
| pidfile 只有一份 `CONFIG_DIR/hub.json`（多端口实例会互相覆盖） | `src/cli-control.mjs:76-104` |
| `startHub()` 只看 `systemdState().usable`，与显式 `--port/--host` 无关 | `src/cli-control.mjs:207-231` |
| cli-r1 已在 `src/cli/start.mjs:15-23` 加「有单元 + 显式 flag → exit 2」 | `node bin/pi-hub.mjs start --port 6799` → exit 2 |
| pi-mailbox 已有 `peerDependencies.@earendil-works/pi-coding-agent: ">=1.0.0"`，但**没标 optional** ⇒ npm 7+ 自动装整棵树 | `node -e "console.log(require('/home/xuqianhui/pi-plugins/pi-mailbox/package.json').peerDependencies)"` |
| pi-hub 只从 pi-mailbox import `./contract`，从 pi-session-integrity import `./core` | `grep -rn "pi-mailbox\|pi-session-integrity" src/` |
| 本机真 systemd 用户单元已存在（`%h/pi-hub-suite/...`，含 tailscale funnel 环境） | `systemctl --user show pi-hub -p ExecStart` |

## 2. 契约 A：临时实例（force-detach）

**一句话**：显式 `--port` 或 `--host` ⇒ 就是临时实例，**一律 detach，不碰 systemd 单元**；不给这两个 flag ⇒ 维持现状（有单元走 systemd，没单元 detach）。

### 2.1 pidfile 按端口分离

- 新文件名 `CONFIG_DIR/hub-<port>.json`（0600）；`serve` 在自己监听成功后写它（带 `{pid,port,host,startedAt}`）。
- 兼容：读路径先找 `hub-<port>.json`，再回落旧的 `hub.json`（仅当 `hub.json.port === 目标 port` 时采用），读完不迁移、不删旧文件（避免影响在跑的老实例）。
- `clearPidFile` 同理按 port 清；`uninstall --purge` 不清 pidfile（与现状一致）。

### 2.2 行为契约

| 命令 | 有 systemd 单元 | 无单元 |
|---|---|---|
| `start --port P` / `start --host H` | **detach**（`spawnDetachedHub`，日志 `hub.log`，pidfile `hub-<P>.json`），打印一行「临时实例：不碰 systemd 单元（长期改端口用 `pi-hub install --port P`）」 | 同左（本来就是 detach） |
| `start`（无 flag） | systemd | detach（现状） |
| `stop --port P` | 只停该端口的 pidfile 实例；**没有 pidfile** → 不碰 systemd，明确说「端口 P 上没有临时实例；systemd 管的实例请用不带 --port 的 `pi-hub stop`」并 exit 1 | 同左 |
| `stop`（无 flag） | systemctl stop（现状） | pidfile（默认端口） |
| `restart --port P` | 只重启该端口的 detach 实例（pidfile 缺失也算「没在跑」→ 起一个）；**不 systemctl restart** | 同左 |
| `status --port P` | 只探该端口（现状，不改） | 同左 |
| `web --port P` | 已直接 spawn serve（现状），补：pidfile 随之按端口写 | 同左 |

- 端口已被**别的**进程占用：沿用现有 EADDRINUSE 诊断（指认占用者），exit 1。
- 「临时实例」的 pidfile 与 systemd 实例互不踩：即使同一端口，detach 失败也会因为 EADDRINUSE 报「占用者是另一个 pi-hub」而不是杀掉它。

### 2.3 文案

`src/help-text.mjs`（start/stop/restart 三段）、`README.md`、`web/tutorial.html` 统一：「显式 `--port/--host` = 临时实例（不碰 systemd 单元）；长期改端口/监听地址用 `pi-hub install --port N --host H`（写 hub.env）」。

## 3. 契约 B：真 systemd 冒烟

### 3.1 形态：脚本（默认不跑）+ 测试壳

- 新脚本 `scripts/systemd-smoke.sh`：**会真的操作系统 systemd 用户单元**，只在显式要求时跑：
  ```
  PI_HUB_REAL_SYSTEMD=1 bash scripts/systemd-smoke.sh [--keep]
  ```
  步骤（全部用**唯一的临时 unit 名** `pi-hub-smoke-<rand>.service`，`finally` 里清掉）：
  1. `bash scripts/systemd-smoke.sh` 用临时 `PI_HUB_CONFIG_DIR` 调 `pi-hub install --systemd-dir ~/.config/systemd/user`（unit 名派生自 `PI_HUB_UNIT_NAME`，见 3.2）
  2. `systemctl --user daemon-reload` → `start` → 轮询 `/v1/health`（≤20 s）拿到版本
  3. 断言 `hub.env` 里的 `PI_HUB_PORT` 真的生效（health.listen.port == 期望），`systemctl --user show -p Environment` 里能看到 EnvironmentFile 的值
  4. `systemctl --user stop` → 断言端口无应答 + `is-active` = inactive（cgroup 停干净）
  5. `pi-hub uninstall --systemd-dir …` → 断言 unit 文件不存在、`token/settings` 仍保留
  6. 任一步失败：打印 journal 末 30 行 + 退出码 1；`--keep` 保留现场
- 测试壳 `test/systemd-smoke.mjs`：默认打印 `SKIP（需要 PI_HUB_REAL_SYSTEMD=1 与真实 user systemd）` 并 exit 0；`PI_HUB_REAL_SYSTEMD=1` 时 spawn 上面的脚本，把它当集成测试跑。
- CI 不跑真 systemd（GitHub runner 没有可用 user session bus）；本脚本是**本机验收**入口，写进 README「部署」段一行。

### 3.2 为了不炸用户现有单元：unit 名可注入

- `src/cli-control.mjs` 已有 `UNIT = "pi-hub"` 常量：改成 `unitNameOf(env)`（`PI_HUB_UNIT_NAME` 覆盖，默认 `pi-hub`），`systemdState/startHub/stopHub/restartHub` 与 `src/cli/serve.mjs` / `install` / `uninstall` 全部改用它。
- `install`/`uninstall` 要支持 `--unit <name>`（隐藏 flag，冒烟脚本用；默认不变）。
- **红线**：冒烟脚本永不 `systemctl --user disable --now pi-hub`（名字不同），且只删自己创建的 unit 文件。

## 4. 契约 C：依赖减肥（跨仓，只改源码不发版）

- `pi-plugins/pi-mailbox/package.json`、`pi-plugins/pi-session-integrity/package.json`：加
  ```json
  "peerDependenciesMeta": { "@earendil-works/pi-coding-agent": { "optional": true } }
  ```
  版本各 +1 patch（0.7.3→0.7.4 / 0.5.x→下一 patch），CHANGELOG 加一段说明（`pi` 宿主提供 peer；只有要跑扩展时才需要它）。
- `pi-hub/package.json`：`pi-mailbox`/`pi-session-integrity` 的依赖范围抬到新版本；`package-lock` 若无则忽略。
- **不在本 lane 发版**：npm 发布由 L0 在验收后单独做（本机 `pi` 运行时也在用这些包）。
- 验收：在一个空目录 `npm i --prefix /tmp/x pi-hub-server@<本地 tarball>`（`npm pack` 产物）后 `du -sh node_modules` 与包数对比 **发布前 125 → 期望 ≤ 20**；并跑 `node bin/pi-hub.mjs doctor`（contract 可解析）。

## 5. lane 表

| lane | 边界（只许改这些） | gate | 依赖 |
|---|---|---|---|
| `detach` | `src/cli-control.mjs`、`src/cli/{start,stop,restart,web,serve,shared}.mjs`、`src/help-text.mjs`、`README.md`、`web/tutorial.html`、`test/cli-serve.mjs`、`test/help-surface.mjs` | `--lane detach` | — |
| `smoke` | `scripts/systemd-smoke.sh`（新）、`test/systemd-smoke.mjs`（新）、`src/cli-control.mjs`（**只** `unitNameOf` 与三处调用点）、`src/cli/{install,uninstall}.mjs`（只加 `--unit`）、`src/systemd-install.mjs`（unit 名参数化）、`README.md`（只加「冒烟」一行） | `--lane smoke` | `detach`（同改 cli-control） |
| `deps` | `../pi-plugins/pi-mailbox/package.json`+CHANGELOG、`../pi-plugins/pi-session-integrity/package.json`+CHANGELOG、`pi-hub/package.json` | `--lane deps` | — |
| `review` | 只读 | `--all` 独立重跑 | 全部 |

- 冲突仲裁：`detach` 与 `smoke` 都动 `src/cli-control.mjs` ⇒ **串行**：`detach` 先落，`smoke` 再动（只碰 unit 名相关行）。`deps` 与两者无交集，可并行。
- 每条 lane 收工写 `.pi/plans/cli-r2/LANE-<lane>.md`（≤30 行：结论一行 / gate 退出码 / 文件清单 / 自验末行 / 分歧）。

## 6. 全局 gate（`.pi/plans/cli-r2/gate.sh`）

- D1 临时实例：假 systemctl（LoadState=loaded）+ `start --port P` ⇒ 0 次 `systemctl` 调用、pidfile 为 `hub-P.json`、health 通、`stop --port P` 后无应答且 unit 未被动过（假 systemctl 日志不含 stop/restart）。
- D2 pidfile 兼容：预置旧 `hub.json`（port 匹配/不匹配两种）→ 读路径正确、不误杀。
- D3 文案：help/README/tutorial 里「临时实例」口径与契约 A 一致（`grep` 断言 + `start --port` 实测输出）。
- S1 冒烟：`bash scripts/systemd-smoke.sh --help` 打用法并 exit 0；`PI_HUB_REAL_SYSTEMD` 未设时 `node test/systemd-smoke.mjs` 必须打印 SKIP 且 exit 0；脚本里 `grep -c "disable --now pi-hub"` = 0（红线）。
- P1 依赖：两包 `peerDependenciesMeta` 存在且 optional=true；`npm pack` 出的 tarball 在空目录安装后包数 ≤ 20（联网，失败 SKIP）。
- `--selftest` 必须自证会红。

## 7. 本批不做

- npm 发布 pi-plugins 两包（L0 验收后决定，发布前要把本机 `pi` 的包列表考虑进去）。
- 客户端（android/web）改动：本批没有 API 变化。
- 把 `serve` 从「内部命令」改成别的东西。
