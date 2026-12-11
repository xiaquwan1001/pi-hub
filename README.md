# pi-hub

[![CI](https://github.com/xiaquwan1001/pi-hub/actions/workflows/ci.yml/badge.svg)](https://github.com/xiaquwan1001/pi-hub/actions/workflows/ci.yml)

pi 会话的最小自托管后端：**HTTP + SSE**，纯 JS（只用 Node 内置模块与两个协议真源包），一个会话一个 `pi --mode rpc` 子进程。

用途：给手机客户端（Kotlin/Compose）当后端，替代 paseo daemon。手机与桌面 TUI **共用同一批会话文件**（`~/.pi/agent/sessions`），手机上聊的会话在桌面 `pi --resume` 里能看到，反之亦然。

## 第一次部署（新手先读这篇）

**目标：五分钟内让手机或浏览器连上。** 完整版（每种接法的命令、判据、失败排查）在
[docs/FIRST-RUN.md](docs/FIRST-RUN.md)；网页版同源教程是 `pi-hub web --tutorial`（离线页 `/tutorial.html`）。

```bash
npm i -g pi-hub-server@latest
pi-hub install      # 装开机服务与部署配置（Linux/systemd；跳过也行，直接 start）
pi-hub start        # 起 hub，并把 6 位配对码打在屏幕上
```

第一次启动会打印**按难度排好的地址清单**（枚举本机网卡，跳过 docker0 这类对端连不上的虚拟网桥，
单独识别 Tailscale 段），照抄就行；手机配对码也在同一屏。网页端在还没配对过设备时会弹一次同样的引导。

| 从易到难 | 场景 | 手机/浏览器填 | 动监听地址吗 |
|---|---|---|---|
| ① | 只有这台电脑 | `http://127.0.0.1:6768/` | 不用 |
| ② | 同一 WiFi（或手机热点） | `http://<电脑局域网 IP>:6768/` | `pi-hub install --host 0.0.0.0` |
| ③ | 外网、两端都能装 Tailscale | `http://100.x.y.z:6768/` 或 `https://<节点>.ts.net/` | `--host 0.0.0.0`，或 `tailscale serve`（保持回环） |
| ④ | 手机就在手边、不想开端口 | `http://127.0.0.1:6768/`（`adb reverse` / `ssh -L`） | 不用 |
| ⑤ | 任何浏览器都要能开 | `https://<域名>/`（`tailscale funnel` 或反代） | 不用（反代连回环） |
| ⑥ | 手机走流量/任意 Wi-Fi 也能连，**不占 VPN 槽**（校园网/家宽有公网 IPv6） | `http://[<公网 IPv6>]:6768/` | `pi-hub install --host ::` + `PI_HUB_ALLOW_CIDRS`（见 `docs/FIRST-RUN.md` §7） |

> ⑥ 的实测读数（手机电信 4G → CERNET IPv6 主机）：`/v1/sessions` **200 @ 91 ms**、`ping6` avg 47.9 ms、
> 197 KB 静态资源 728 KB/s；证据 `.pi/plans/remote-access-r1/RESULT-E1-IPV6.md`。它和 ② 的区别是「同一个地址、
> 换任何网络都能连」，代价是**它暴露在公网**：必须先用 `PI_HUB_ALLOW_CIDRS` 收到运营商前缀 + 开 TOTP，
> 且明文 HTTP 只适合短期验证（加密路线见 `.pi/plans/remote-access-r1/COMPETITORS.md` 的 R2/T2）。

### 公网入口必须开 TLS（`--tls-init`）

明文 HTTP 上，`Authorization: Bearer` 在链路上就是裸的。上公网前先给自己一张证书：

```bash
pi-hub install --tls-init      # 自签 EC P-256，SAN 含本机全部 IP/主机名，路径写进 hub.env
pi-hub install --totp          # 二因子（公网入口必备）
pi-hub restart                 # 之后 hub 走 HTTPS（同端口，不混协议）
pi-hub status                  # 地址变 https://… ，并多一行 TLS 指纹 sha256
```

- **用自己的证书**（例：Let's Encrypt DNS-01，不需要 80/443 入站）：
  `pi-hub install --tls-cert /path/fullchain.pem --tls-key /path/key.pem`
- `pi-hub install --tls-off` 删掉两行回到明文（只在可信网络里用）。
- 自签证书对**浏览器**要手动信任；`pi-hub-android` 走证书指纹 pinning（配对载荷 `/v1/pair/status` 里带 `tlsFingerprint`，
  与 `pi-hub status` 印的那行同源）。换证书（`--tls-init --force`）会换指纹，已配对设备要重新配对。
- 诊断：`pi-hub status` 报「未运行」但端口有人 —— CLI 探活会先试 http 再试 https；
  若两个都失败，看 `journalctl --user -u pi-hub -n 50` 里 `PI_HUB_TLS_CERT/KEY` 的报错（配了一半会直接拒绝启动）。

三层自检（顺序反了会浪费很多时间）：**网络层**（在那台设备上打开 `/tutorial.html`）→
**鉴权层**（登录页能进）→ **pi 层**（新建会话发一句能收到流式输出）。

## 快速开始

对外命令就这 10 条（`-h` 只列它们；`serve` / `boot` 是给 systemd 用的内部命令，见「维护者」）；
**不加参数 = `status`**（不会再一上来就抢端口起服务）。

| 命令 | 干什么 |
|---|---|
| `status` | 只读状态：进程/单元、地址、live 会话、版本、令牌路径、生效 maxLive、安装位置（末尾一行升级提示） |
| `start` | 起 hub 并确认 `/v1/health`（有 systemd 单元交给 systemd，否则后台 detach）；**打出 6 位配对码** |
| `restart` | 停 → 起 → 等 health，逐步打印每步耗时 |
| `stop` | 停，确认端口不再应答才返回 |
| `web` | 一次性登录码 + 打开浏览器；`--tutorial` 打开本机教程页 |
| `token` | 凭据与设备：无参 = 主令牌、`--pair`、`--devices [--revoke]`、`--web [--revoke]` |
| `update` | 检查/升级（`--check` 只检查，见「升级」） |
| `install` | 装/更新开机服务与部署配置（见「部署与开机自启」） |
| `uninstall` | 关掉开机服务并删单元（`--purge` 才删 `hub.env`） |
| `help` / `version` | `-h/--help [cmd]`、`-v/--version`（version 带安装路径与 node 版本） |

```bash
pi-hub -v                           # 版本号 + 安装路径 + node 版本（不读端口、不碰配置）
pi-hub -h                           # 全部命令 + 三个常见场景（本机自用 / 局域网手机连 / 外网安全接入）
pi-hub status                       # 现在在跑吗：地址、systemd 状态、版本、live 会话（只读，94 ms 量级）
pi-hub start                        # 起 hub：有 systemd 单元交给 systemd，否则后台 detach 一个
pi-hub restart                      # 停 → 起 → 等到 /v1/health 应答，每步耗时都打出来
pi-hub stop                         # 停，并确认端口不再应答才返回
pi-hub web                          # 本机最快路径：起（若没在跑）+ 一次性登录码 + 开浏览器
pi-hub token --pair                 # 再要一个手机 App 的 6 位配对码（start 默认已经打过一次）
pi-hub token                        # 主令牌（curl / CI 用）
pi-hub update                       # 检查并升级（--check 只判据、不动机器）
pi-hub install                      # 装开机自启与部署配置（Linux/systemd）
```

`start` 默认就把**一次性 6 位配对码**（5 分钟、单次）打在屏幕上；码过期/用掉再 `pi-hub token --pair` 要一个。
`pi-hub token` 无参打主令牌，`pi-hub token --devices` / `--web` 分别看已配对设备与网页会话。

`start/restart/stop` 都**以实测为准**：`start` 等到 `/v1/health` 应答才返回，`restart` 逐步打印
`stop / start / health` 的耗时，`stop` 确认端口不再应答才返回；本来没跑也算成功（幂等）。

> 2026-12-06 实测修复：以前只能手敲 `systemctl --user restart pi-hub`，旧进程的 SSE 长连接不断，
> `server.close()` 要等满 30 s（`journalctl` 里是 `Consuming …` 一路拖到 TimeoutStopSec 前），
> 现在 `close()` 会主动 `closeAllConnections()`，SIGTERM 后再挂 3 s 硬闸 —— **restart 从 31 s 降到 0.26 s**。

`serve` 是前台真身（systemd 单元的 `ExecStart` 与 `start` 的 detach 分支都跑它，属内部命令，见「维护者」）；
监听配置只在监听**成功之后**才落盘，启动失败不会留下一个下次还会撞车的端口配置。端口被占时不会甩 Node 栈，
而是报一句人话：认出占用者是不是另一个 pi-hub（直接用它就行）、不是就给出查进程命令和换端口办法。

首次启动会生成 `~/.config/pi-hub/token`（0600），并在 banner 打印一次性 **6 位配对码**（5 分钟有效）与访问地址。
所有请求带 `authorization: Bearer <token>`。

监听地址/端口的优先级：`--host/--port` > `PI_HUB_HOST/PI_HUB_PORT`（`install` 写进 `hub.env`）
> `~/.config/pi-hub/listen.json`（旧版遗留文件，env 在场时不起作用）> 默认 `127.0.0.1:6768`。

```bash
pi-hub install --host 0.0.0.0 --port 6768   # 长期生效：写单元环境 + ~/.config/pi-hub/hub.env，再 pi-hub restart
pi-hub start --host 0.0.0.0 --port 6768     # 一次性临时实例：不碰 systemd 单元，另起一个 detached hub
pi-hub status                               # 生效值看 status 的 listen 字段（socket 真正绑的地址）
```

```bash
TOKEN=$(pi-hub token)
curl -s -H "authorization: Bearer $TOKEN" http://127.0.0.1:6768/v1/sessions | head -c 400
```

`start` 用 detached 模式时会写 `~/.config/pi-hub/hub-<port>.json`（pid/pidStart/port/host/startedAt，0600）并把日志追加到
`~/.config/pi-hub/hub.log`；`stop` 优先按它精确定位进程（SIGTERM，5 s 不退再 SIGKILL）。
pidfile 按端口分文件，pid/日志互不覆盖；升级前留下的单份 `hub.json` 只在 `port` 与目标端口一致时才被读（不迁移、不删）。

**临时实例（契约 A）**：显式 `--port`/`--host` = 临时实例 —— `start` 一律后台 detach（即使装了 systemd 单元也不碰它），
`stop --port N` 只按该端口 pidfile 停（没有 pidfile → 退出码 1 并指路，不动 systemd），`restart --port N` 只重启该端口。
pidfile 里还记了进程启动时刻（`pidStart`）：pid 被无关进程复用时 `stop --port` **拒绝发信号**（exit 1、清 pidfile）；
pidfile 指向 systemd 管的实例（MainPID 相同，或 `/proc/<pid>/cgroup` 命中 `pi-hub*.service`）时同样拒绕，指路用不带 `--port` 的 `pi-hub stop`。
长期改端口/监听地址用 `pi-hub install --port N --host H`（写 `hub.env`，再 `pi-hub restart`）。

自测与冒烟测试（源码仓内）：

```bash
node bin/pi-hub.mjs status --doctor # 自检：pi 二进制 / 会话目录 / token / 可见会话数
node test/smoke.mjs                 # 端到端冒烟：建会话→SSE→prompt→收到增量→settled
node test/cli-serve.mjs             # CLI：-v/-h/status/start/restart/stop/token + 端口占用人话
node test/lock-per-turn.mjs         # 写保护：活主人 ⇒ 409 / hub 不写指针 / 只读不查 / fail-open
```

## 安装 / 从源码构建

需要 Node ≥ 22.19；运行时依赖只有两个纯 JS 包（`pi-session-integrity` + `pi-mailbox`，见 §依赖），不装它们也能起，只是 attach / 信箱投递会退化：

```bash
git clone git@github.com:xiaquwan1001/pi-hub.git && cd pi-hub
node bin/pi-hub.mjs status --doctor
node bin/pi-hub.mjs install --dry-run    # 看它会写哪几个单元文件（不执行）
node bin/pi-hub.mjs start
```

也可以从 npm 装（包名 `pi-hub-server`，CLI 叫 `pi-hub`）：

```bash
npm i -g pi-hub-server@latest   # 或 npx pi-hub-server start
pi-hub status --doctor
pi-hub install                  # Linux/systemd：装开机服务；其他平台直接 start
pi-hub start
```

### 前置：`pi` 必须在 PATH；写保护 = `pi-session-integrity` 的 owner 指针

- **`pi` 必须在 PATH 里**（`command -v pi` 有输出，或已 `npm i -g @earendil-works/pi-coding-agent`）。
  hub 只是 pi 的代理：`pi-hub status --doctor` 会 spawn `pi --version` 实测并打印 `pi version: x.y.z`，
  取不到版本就直接**非 0 退出**（会话目录缺失、没 token 只算 WARN）。
  想用别的二进制：`PI_HUB_PI_BIN=/path/to/pi`。
- **写保护不由 hub 自己实现**：谁在写一份会话由 `pi-session-integrity` 的 **owner 指针**说了算
  （`<agentDir>/session-integrity/owners/<key>.owner.json`）。hub 只**读**它：有活主人 ⇒ `409 session_locked`
  （attach 开着时改走只读跟随）；没有 / 已死 ⇒ spawn 接管。`pi-hub status --doctor` 与 `serve` banner 打
  `write guard: owner pointer`，`/v1/health` 里是 `sessionLock: "owner"`。
  hub **不写指针**，所以也没有自己的锁目录、没有「回合结束让锁」。

> 为什么不是 `pi-hub`：unscoped 的 `pi-hub` 首发被 npm 相似度策略 403 拒绝（"name too similar"），
> 因此 `pi-hub-server` 才是 npm 上的正式名字；早先的 scoped 包 `@xuqianhui/pi-hub@0.3.1` 已弃用。

推 `v*` tag 时 CI 用 `npm pack` 打 tarball 并挂到 Release：

```bash
npm pack                                                    # 本地打同样一个包
gh release download <tag> -R xiaquwan1001/pi-hub           # 或从 Release 下载
```

## CI

`.github/workflows/ci.yml` 只跑 GitHub 云 runner，矩阵是 **`ubuntu-latest` + `windows-latest` × Node 22 / 24**：
`npm run check`（`node --check` 全量 `src/`、`test/`、`bin/`，由 Node 自己枚举文件，不依赖 shell glob）→
`test/events-passthrough.mjs`、`test/registry-evict.mjs`、`test/pi-spawn.mjs`、`test/lock-fallback.mjs`、
`test/listen.mjs`（都不需要 `pi` 二进制）。

Windows 是**同等的 gate**，不是加分项：服务端要能在 Windows 上直接跑（见下节）。

**不跑** `test/smoke.mjs` / `test/lock-and-resume.mjs`：它们要真 `pi` 可执行文件与会话目录，
云 runner 上没有，跑了只会假红。`concurrency` 同 ref 去重、`timeout-minutes: 15`。

### 本地跑测试会写哪里（先看这里）

- `test/smoke.mjs`、`test/ui-bridge.mjs` 会 **spawn 真 `pi`**。它们现在通过 `test/_isolate.mjs`
  把 config / uploads / session 目录指到一次性临时根（退出即删，`PI_HUB_TEST_KEEP=1` 留现场），
  **不碰**你真实的 `~/.pi/agent/sessions` 与 `~/.config/pi-hub`。
- `test/lock-and-resume.mjs` **按设计**要用真实会话库，所以默认 **SKIP**；确认可接受时显式 opt-in：

  ```bash
  PI_HUB_REUSE_REAL=1 node test/lock-and-resume.mjs
  ```

  在干净机器上跑它会污染真实会话库——这正是过去客户端「一堆测试目录、项目不出现」的成因。

## 部署与开机自启（`install` / `uninstall`）

职责划分的判据只有一句：

> **声明式、无状态、崩溃后可安全重放 → systemd；需要读业务状态（会话/配对/更新）、需要人确认或有交互 → CLI 或 hub 进程。**

落到具体事项：

| 事项 | 归属 | 落点 |
|---|---|---|
| 进程守护 / 崩溃重启 / 停超时 | systemd | `pi-hub.service`：`Restart=on-failure`、`RestartSec=3`、`TimeoutStopSec=15`、`StartLimitIntervalSec/Burst` |
| 开机自启（无登录会话也行） | systemd + linger | `WantedBy=default.target` + `loginctl enable-linger`（`install` 只**提示**这条命令，不自己 sudo） |
| 启动环境（PATH/HOST/PORT/IDLE/MAX_LIVE 种子/ALLOW_SELF_UPDATE/TOTP/UPLOAD_DIR） | systemd（EnvironmentFile） | `~/.config/pi-hub/hub.env`（0600，`install` 写）+ 单元里 `EnvironmentFile=-%h/.config/pi-hub/hub.env`；旧的 `environment.d`/drop-in 不强删 |
| 日志 | systemd（journald） | stdout/stderr 由 journald 收；detach 模式仍用 `hub.log` |
| 启动顺序 | systemd | `After=network-online.target`、`Wants=network-online.target` |
| 开机拉起会话 | systemd timer → CLI | `pi-hub-boot.timer`（`OnBootSec=90s`）→ `pi-hub-boot.service`（oneshot，`ExecStart=<abs> boot --tick boot --wait-ready 60s --desktop-grace 5m`）；**只在 `boot-sessions.json` 存在时安装** |
| 预约拉起会话（`at` / `every`） | systemd timer → CLI | `pi-hub-boot-schedule.timer`（`OnCalendar=*:0/5`、`Persistent=true`）→ `pi-hub-boot-schedule.service`（oneshot，`ExecStart=<abs> boot --tick schedule --wait-ready 60s`，**不带 `--desktop-grace`**：预约优先）；精度 **±5 分钟**；同一份 `boot-state.json` 去重 |
| 人在桌面就不拉会话（防撞车） | CLI（`src/desktop-gate.mjs`） | `--desktop-grace 5m`：开机 5 min 内 `systemctl --user is-active graphical-session.target` 变 `active`（人进了图形桌面）⇒ 整批 `skip reason=desktop_present`，一条都不 spawn；headless 开机则等到 boot+5m 再放行。删掉该参数 = 关闸门 |
| 更新检查 | hub 进程 + CLI 缓存 | 不加 `pi-hub-update.timer`：更新检查无副作用但要联网，放 timer 只会把「网络失败」变成 journal 噪声 |
| 自我更新（装包） | CLI `update` | hub 内 `POST /v1/admin/update` 保持原样（`PI_HUB_ALLOW_SELF_UPDATE=1` 才开） |
| 会话白名单判定 | hub 进程 | `src/boot.mjs` 的逻辑不动；systemd 只负责定时与重放 |

### `pi-hub install` 干什么

```bash
pi-hub install                    # 装/更新单元 + hub.env，然后 daemon-reload → enable --now
pi-hub install --dry-run          # 只把 3~4 个文件的完整内容打出来，不执行任何 systemctl（--print 同义）
pi-hub install --host 0.0.0.0 --port 6768 --max-live 5
pi-hub install --totp             # 生成 TOTP secret 并写进 hub.env（--totp --verify <code> 验证）
pi-hub install --boot             # 允许装两对 boot timer（默认只在 boot-sessions.json 存在时装）
pi-hub install --front            # blue/green 前门：装 front + @.service + watchdog，不装单实例 unit
pi-hub install --front --front-port 6768 --blue-port 6770 --green-port 6771 --dry-run   # 先看要写什么
```

落盘三个地方（`--front` 多两处，见下）：

- `~/.config/systemd/user/pi-hub.service` —— 进程守护（`ExecStart=<node 绝对路径> <entry> serve`，**不写 `/usr/bin/env pi-hub`**：PATH 上那份可能是旧版本）；
- `~/.config/pi-hub/hub.env`（0600）—— 启动环境（HOST/PORT/IDLE/MAX_LIVE 种子/ALLOW_SELF_UPDATE/TOTP/PATH/UPLOAD_DIR 等），由单元以 `EnvironmentFile=-` 引入；`PI_HUB_UPLOAD_DIR` 同时决定 hub 落盘根与 pi 子进程继承值（附件白名单据此校验）；
- `~/.config/pi-hub/settings.json`（0600）—— 用户级设置 + **部署配置**（`maxLive` / `extraSessionDirs` /
  `updateCommand` / `allowSelfUpdate`）；`install` 会把 hub.env 里的后三项迁进来（已有值不覆盖），
  其余未知键原样保留；
- 可选 `~/.config/systemd/user/pi-hub-boot.service` + `pi-hub-boot.timer` —— 开机拉起白名单里的**默认**条目；
- 可选 `~/.config/systemd/user/pi-hub-boot-schedule.service` + `pi-hub-boot-schedule.timer` —— 每 5 分钟判一次
  **预约**条目（`at`/`every`），关机跨过窗口后开机补跑一次。

`--front`（blue/green 热更新）额外写：`pi-hub-front.service`（6768 上的 TCP 泵）、`pi-hub@.service`（blue/green
共用的模板单元）、`pi-hub-watchdog.service` + `.timer`（60s 探活），以及
`~/.pi-hub/bluegreen/{blue,green}.env`（各一行 `PI_HUB_PORT=`）与 `~/.pi-hub/bluegreen/ACTIVE`（当前色，
**已存在就不覆盖**——覆盖等于把正在服务的色换掉）。这一支**不装单实例 `pi-hub.service`**（两个单元抢同一个端口），
也不在 install 里抢 6768：端口还被人占着时只 `enable` 开机自启，并打印交接命令（先 `pi-hub stop --port 6768`）。
升级语义与已知限制见「升级 → 前门（blue/green）模式的升级」。

幂等：写前读旧文件，内容相同打 `SKIP(unchanged)`，不同则覆盖并打印 `WROTE <path>`；**绝不删你自己写的 drop-in**
（`pi-hub.service.d/*.conf` 一律不动）。退出码：0 成功 / 1 systemctl 失败 / 2 参数或环境非法（node < 22.19、entry 不可读）。

### 人工步骤：linger

用户单元默认「登录才开」：重启后没人登录，hub 不会自己起来。要它开机即起（不必登录）就执行一次：

```bash
sudo loginctl enable-linger $USER   # 人工步骤：install 只提示，不代跑 sudo
```

### `pi-hub uninstall`

```bash
pi-hub uninstall            # disable --now 两个单元（存在才做）→ 删单元 → daemon-reload
pi-hub uninstall --purge    # 额外删 ~/.config/pi-hub/hub.env 与 update-cache.json
pi-hub uninstall --front    # 前门模式（install --front 装的）：再删 pi-hub-front.service / pi-hub@.service /
                            # pi-hub-watchdog.service|.timer 与 ~/.pi-hub/bluegreen/（删前报 ACTIVE 当前色）
```

`--front` 只删文件：**不跑 `systemctl --user enable/start/restart`**，跑着的进程要你自己停（命令在输出末尾）。
不传 `--front` 时前门那套一个字都不动（只打一行提示）。

`--purge` 也**不会**删 `token` / `devices.json` / `settings.json` / `boot-sessions.json` —— 凭据与业务状态不属 systemd 那半边。

### 单元里必须显式给 `PATH`

`spawn pi` 用的是 PATH 查找，systemd 开机时的默认 PATH 不含 pi 的安装目录，缺了会在重启后报
`spawn pi ENOENT`（建会话/模型列表全挂），而手工 `systemctl restart` 往往继承登录 shell 的 PATH，症状看不出来。
`install` 渲染的单元会把 `%h/.pi/agent/bin` 放在 PATH 最前，并写绝对路径启动 node。

### 真 systemd 冒烟（`scripts/systemd-smoke.sh`）

单测用假 `systemctl`，验不了真 systemd 语义（`EnvironmentFile` 是否进进程环境、cgroup 停得干净、单元文件真消失）。
本机想验一遍就跑：`PI_HUB_REAL_SYSTEMD=1 bash scripts/systemd-smoke.sh`（或 `PI_HUB_REAL_SYSTEMD=1 node test/systemd-smoke.mjs`）。
它会临时建一个 `pi-hub-smoke-<pid>-<rand>` 用户单元 + 临时 `PI_HUB_CONFIG_DIR` + 随机端口，跑完在 `trap` 里删掉；
**不碰你的 `pi-hub` 单元与 `~/.config/pi-hub`**。不加开关时只打用法 / 打 `SKIP`（CI 不跑真 systemd）。

## 维护者：内部命令（`serve` / `boot`）

这两条接受、能跑，但**不出现在 `-h` 里、也没有 `--help` 文案**（被用户敲到时会照常执行，只在 stderr 前加一行
`（internal：给 systemd 用，日常请用 pi-hub start）`）：

| 命令 | 谁用 | 说明 |
|---|---|---|
| `serve` | `pi-hub.service` 的 `ExecStart`、`start/restart` 的 detach 分支、`web` 的后台拉起 | 前台跑 hub。**不是**兼容别名，是真身 |
| `boot` | `pi-hub-boot.service` / `pi-hub-boot-schedule.service` 的 `ExecStart` | 按白名单拉起会话（判定在 `src/boot.mjs`）；`--tick boot` 只跑无时间字段条目（`--desktop-grace 5m` 走 `src/desktop-gate.mjs` 的人工在场闸门），`--tick schedule` 只跑 `at`/`every` 预约条目（不过闸门），缺省 `--tick all` 都跑 |

### 预约启动：`boot-sessions.json` 的 `at` / `every` / `windowMinutes`

`~/.config/pi-hub/boot-sessions.json` 每条可选三个字段（都不写 = 老语义：每次 timer 触发都判定）：

| 字段 | 类型 | 语义 |
|---|---|---|
| `at` | `YYYY-MM-DDTHH:MM`（本地时区，无秒） | **一次性**：只在 `[at, at+windowMinutes)` 内允许跑；过了窗口但 `now-at <= 23h` 仍**补跑一次**（关机补偿），超过 23h ⇒ `skip reason=expired_at` |
| `every` | 5 段 cron（分 时 日 月 周，本地时区） | **周期**：当前分钟命中且距上次成功 `> windowMinutes` 才跑 |
| `windowMinutes` | 整数 1-120，默认 10 | 精度窗口 + 去重窗口（同一窗口内 timer 第二次触发不重复拉起） |

```json
{
  "version": 1,
  "sessions": [
    { "cwd": "/home/me/proj-a", "at": "2026-12-12T09:00", "windowMinutes": 10 },
    { "cwd": "/home/me/proj-b", "every": "0 9 * * 1-5" }
  ]
}
```

- **精度 ±5 分钟**：`pi-hub-boot-schedule.timer` 是 `OnCalendar=*:0/5`，`at` 的落点误差 ≤ 5 min（不是秒级守护，
  本仓只做判定不做守护）。
- **去重**：`~/.config/pi-hub/boot-state.json`（`{"version":1,"runs":{"<realpath(项目根)>":"<ISO8601>"}}`），
  只在真拉起成功后写；`at` 与 `every` 共用这张表，所以同一窗口内不会重复 `openSession`。
- **只拉起新会话**：已在跑的会话一律 `skip reason=live`，预约到点也**不会**向它发消息（续轮归 pi-auto 的
  `auto_switch`/handoff-watch）。
- `at` 与 `every` 同时写、`windowMinutes` 越界、`at`/cron 格式坏 ⇒ 配置错误，`pi-hub boot` 退出 2。
- 手工验证：`pi-hub boot --dry-run --json --tick schedule`（不写状态、不 spawn）。

模板在 `systemd/*.in`（含 `__NODE__ __ENTRY__ __HOME__` 占位，由 `install` 渲染）；`systemd/pi-hub.service`
保留为「人肉复制版」：不想用 `install` 就

```bash
install -m 644 systemd/pi-hub.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now pi-hub
pi-hub status        # 之后日常就用 status / start / restart / stop，它们会自动走这个单元
```

另外：单元里的 `Environment=` / `hub.env` **优先级高于 `listen.json`**——装完单元后改监听地址用
`pi-hub install --host … --port …`（或直接编辑 `hub.env`），不要写 `listen.json`。

## Windows

hub 本身是纯 Node（纯 JS 依赖、无原生模块），Windows 上直接可用，但有三处平台差异必须知道：

```powershell
npm i -g pi-hub-server@latest
pi-hub status --doctor # 打印 platform: win32 x64 node vX / pi binary / write guard 来源
pi-hub start           # Windows 无 systemd → 自动走 detached 模式（pid 记 hub-<port>.json）
```

- **`pi` 是 `pi.cmd`**：npm 在 Windows 上装出来的是批处理 shim，`spawn("pi")` 会直接 `EINVAL`。
  hub 内部统一经 `src/pi-spawn.mjs`：裸命令名走 `cmd.exe /d /s /c` 并逐参数加引号，
  显式给成 `PI_HUB_PI_BIN=C:\nodejs\node.exe` 之类的 `.exe` 时仍直连（不经 shell）。
  命令行里 `%VAR%` 形式的片段仍会被 cmd 展开 —— 会话名/路径里别用 `%…%`。
- **没有 systemd**：Windows 上 `pi-hub install` 什么也不装（上面那张表里 systemd 那半边在 Windows 不存在）。
  要开机自启就用「任务计划程序」（触发器=登录时，操作=`pi-hub.cmd start`，「起始于」填工作目录），
  或用 pm2 托管。`systemd/*` 只对 Linux 有意义。
- **写保护的平台口子**：判活（pid / starttime / 心跳 TTL）来自 `pi-session-integrity`，它靠 `/proc`。
  Windows/macOS 上没有 `/proc`，starttime 与 pid 复用检测不可用，只剩「pid 还活着吗」——
  方向永远是 fail-open（宁可接管，也不误判成「有人写」）。`pi-hub status --doctor` 会打印
  `session-integrity core: <状态>` 一行，不是故障。
- 其余差异都由代码吸收掉了：`~/.config`、`~/.cache` 这类路径按 `os.homedir()` 拼（Windows 上是
  `C:\Users\<你>`），`chmod 0600/0700` 在 Windows 上是 no-op，Tailscale 检测按网卡名/100.64.0.0/10 判而不读 `/sys/class/net`，
  首次 `serve` 的交互提问在 Windows 控制台读不了同步 stdin 时自动取默认值（不再抛崩）。

## 鉴权：四种入口

| 入口 | 谁用 | 怎么开 | 要点 |
|---|---|---|---|
| **M1** 主令牌 Bearer | curl / CI / 桌面脚本 | `pi-hub token` | 兜底根凭据，永远可用 |
| **M2** 6 位码配对 + 设备 token | **手机 App（默认）** | `pi-hub start`（默认已打码）或 `pi-hub token --pair` | 手机自己生成 32 B token，服务端只存 `sha256`；默认只带 `Authorization: Bearer`，不要求签名 |
| **M2-legacy** 设备令牌 + ECDSA 签名 | 旧版 App（保留一个版本） | `pi-hub token --pair --approve <code>` | 私钥在 Android Keystore；默认已不要求签名，`PI_HUB_REQUIRE_SIGNATURE=1` 才强制 |
| **M3** 网页会话 cookie | 浏览器（本机/手机） | `POST /v1/web/login` | HttpOnly + SameSite=Strict + CSRF；默认 30 天（`PI_HUB_WEB_TTL_MS`） |
| **M4** 一次性登录码 | 浏览器、临时设备 | `pi-hub web` | 8 位 Crockford base32、2 min、单次；主机 TTY 生成 |

加分项：**M5** TOTP 二因子（`PI_HUB_TOTP_SECRET` + `pi-hub install --totp`）、**M6** 反向代理可信身份
（Tailscale Serve / Cloudflare Access，`PI_HUB_TRUST_PROXY=1` + shared secret）。
完整选型指南、失败码表、吊销/轮换与威胁边界见 [docs/AUTH.md](docs/AUTH.md)。

```bash
pi-hub web --no-open             # 打印 http://<host>:<port>/#code=XXXX-XXXX（码 2 min 有效，不打印令牌）
pi-hub token --web               # 网页会话：id / createdAt / lastSeenAt / expiresAt / ip
pi-hub token --web --revoke <id|all>
pi-hub install --totp            # 生成 base32 secret 并写进 hub.env（--totp --verify <code> 验证）
```

> `pi-hub web --no-open --ttl 30m` 的 `--ttl` 是**兑换出的浏览器会话有效期**（60s..90d，缺省跟
> `PI_HUB_WEB_TTL_MS`），**不是一次性码的有效期**（码固定 2 min）。

## 网页界面

hub 自带同源网页 SPA（`web/`，原生 ES module、无框架、无 CDN、无构建步骤），手机浏览器直接开就是客户端：

```bash
# 本机最快路径：一条命令 = 确保回环 hub 在跑（没跑就后台起）+ 一次性码 + 直接打开浏览器
pi-hub web                      # http://127.0.0.1:6768/#code=XXXX-XXXX（码 2 min、单次）
pi-hub web --no-open            # 只打印链接（远程/无桌面环境）
pi-hub web --port 6799 --ttl 30m  # 换端口 + 浏览器会话 30 分钟后过期

pi-hub start                    # 手机与主机在同一 Tailscale/WireGuard 网段时，手机上开 http://<主机地址>:6768/
```

- **登录**：手机页面粘贴主令牌（`pi-hub token` 查看）。`POST /v1/web/login` 成功后浏览器拿到
  `HttpOnly; SameSite=Strict; Path=/` 的 `pihub_session` cookie，默认 **30 天**免登录（`PI_HUB_WEB_TTL_MS` 可改）；
  服务端内存里只存 `sha256(session)`，hub 重启 = 所有浏览器重新登录（不落盘就没有 session 文件泄漏面）。令牌本身不进 localStorage。
- **写操作防 CSRF**：`GET /v1/web/csrf` 下发与 cookie 绑定的 token，非 GET/HEAD 请求必须带 `x-pi-csrf`，不匹配回 `403 {code:"csrf"}`
  （double-submit；Bearer / 设备签名请求不需要）。cookie 与 bearer 同时存在时 bearer 优先，坏 bearer 不会静默降级成 cookie。
- **PWA 安装**：Android Chrome / 华为浏览器打开 `http://<主机>:6768/` → 菜单「添加到主屏幕」。
  页面带 `manifest.webmanifest`（`name`/`short_name` `pi hub`、`start_url` `/`、`display` `standalone`、深色 `theme_color`）、
  `/icons/icon.svg` 与 service worker（`/sw.js`，只缓存静态壳，API/SSE 永远走网络）；装完是独立窗口、无地址栏。
- **界面**：会话抽屉（搜索 / 按时间分组 / 新建会话 + 工作区 cwd 选择）、聊天页（历史回放、SSE 流式、自研 markdown 轻渲染含代码块转义、
  思考折叠、工具卡片合并、发送/停止、模型与推理强度选择、图片与文档上传）；布局用 `100dvh` + `env(safe-area-inset-*)`，暗色为主。
- **抽屉的工作区**（对齐安卓）：分组键是**归一化 cwd**（与 `/v1/workspaces` 同一套 POSIX 折叠），组头数字用服务端
  `/v1/workspaces.sessions`（磁盘行数口径，**不与 `live` 相加**：同一个在跑的会话两边各算一次）；组序 = `sessions` 降序 →
  `live` 降序 → `lastUsedAt` 降序 → `path` 升序，未分类固定最后；每组默认只显示前几行（≤3 全显，之后 3/4/5/6/7 分档，
  当前会话所在组 +1，同安卓 `workspacePreviewLimit`），尾部「显示全部 N 个会话」就地展开（内存态，刷新回到截断）；搜索态不截断。
  组里有 live / 正在生成的会话时，组头点一颗绿点（`/v1/sessions?live=1` 判 cwd），**折叠后也看得见**哪个工作区在忙。
- **每轮用量**：每条 assistant 的 meta 末尾一行 `缓存命中 X% · 本轮上下文 Nk / M% · 速率 X tok/s · $X.XXX`
  （取本轮 `turn_end.usage` = `input/output/cacheRead/cacheWrite/cost.total` 与 `durationMs`）；会话累计用量（上下文%/tokens/窗口/
  速率/缓存命中/成本）在顶栏下方直达条的 `◔ 用量` 弹层里，页面没有常驻用量条。
- **工作区 `⋮`**：折叠/展开该组 + **删除工作区**（红字，二次确认写明会话数与「不删磁盘目录/文件」）——
  删除 = 逐个删该 cwd 下的会话（连会话文件，先补拉全量再统计数量）+ 清掉本地入口；与安卓 mobile-r14 #4 同一口径。
  「查看全部会话」入口已删（与组尾「显示全部 N 个会话」重复）。
- **会话行 `⋮`**：重命名 / 复制为新分支 / 导出（HTML）/ 分享 / 删除 / 压缩上下文，都作用于**该行**会话（非当前会话也能操作）；
  注意 `name/export/fork/compact` 在服务端走 `requireLive()`，对非 live 会话会拉起一个 pi 子进程（秒级），删除不 spawn。
- **新建会话入口**：顶栏右侧 `＋` 与会话抽屉里每个工作区分组右侧的 `＋` 都是**直达**的 —— 目标工作区已知就直接建好并打开，
  不再弹「再选一次工作区路径」的表单；只有还没有任何会话（不知道 cwd）时才退到抽屉底部那张表单。
  该表单现在是低频的「指定工作区」路径（**默认收起**，把高度全留给历史列表）—— 想开一个还没出现在分组里的目录才需要它。
- **消息折叠块**：思考块与工具卡都是 `<details>`，头部带 `▸`/`▾` 指示器（无默认三角），右侧显示状态 ——
  思考块给 `N 字`/`思考中…`，工具卡给 `完成 · 2.4s`/`失败 · 45ms`/`运行中… 12s`。工具卡展开后分「参数 / 输出」两段
  （bash 的单键 `command` 直接显示命令本体）；输出与耗时来自服务端历史里的 `toolResult` 行，重开会话后照样能展开、有时长。
- **markdown 表格**：`|` 表格画完整边框 + 表头底色 + 奇偶行区分，`:---:`/`---:` 对齐生效；宽表外层 `.table-wrap` 横向滚动，不撑破气泡。
- **模块切分**：`web/markdown.js`（渲染器）与 `web/model.js`（历史 → 渲染项、时长/状态文案）是不碰 DOM 的纯模块，
  可在 node 里直接单测（`test/markdown.mjs`、`test/web-model.mjs`）；`web/app.js` 只做事件与 DOM。
- **桌面布局**：`@media (min-width: 900px)` 把会话抽屉变成左侧**常驻侧栏**（300px，无 scrim，登录页在前时整块隐藏），
  正文列居中收窄到 860px；`< 900px` 恢复移动端浮层抽屉语义。侧栏开关全屏只有**一个** `☰`（fixed 在窗口左上角，
  展开 300px / 折叠 56px / 窄屏抽屉三种状态位置不变；`‹`/`›` 两个重复入口已删除），也可用 `Ctrl`(`⌘`)+`B` 切换；
  折叠态记在 `localStorage["pihub.sidebarCollapsed"]` 跨刷新保持（折叠时主区 `left:0`、侧栏完全让位）。
  桌面端断点同时被 `web/app.js` 的 `WIDE_QUERY` 引用（两处必须一致）。
- **键盘**：`Enter` 发送 / `Shift+Enter` 换行；`Ctrl`(`⌘`)+`K` 跳到会话搜索；`Ctrl`(`⌘`)+`B` 折叠/展开桌面侧栏；
  `Esc` 关「更多」菜单，窄屏下再关抽屉（宽屏下抽屉是布局的一部分，`Esc` 不关它）。
- **每轮操作行（常显，对齐安卓 `TurnActions`）**：每轮最后一条回答落定后，正文下方固定挂一行
  `复制` / `朗读` / `分叉` / `回滚` / `用量`（流式中的那条不挂，避免点在半成品上；没有用量数据时 `用量` 隐藏）。
  **本轮没有正文时（abort 掉的空回答、只跑了工具）照样挂**：`复制`/`朗读` 隐藏，`回滚` 改成 **`撤回本轮`** ——
  中止的那一轮必须能撤回（以前这种轮一个按键都没有）。右键/长按仍保留同一套菜单（含「回滚并编辑这条」）。
  `分叉` 走 `POST /v1/sessions/:id/fork`（用 `userIndex` 定位到该回答对应的那条 user 消息），
  新会话名追加 `· 分支`；服务器回包的会话主键是 `session.id`；`回滚` 从这一轮的提问处分叉出新分支
  （原会话不动）并把原文回填输入框，改完直接重发。
- **提问气泡旁的两个常显图标**：`⧉` 复制这条提问 / `✎` 回到此处编辑（= 回滚到这条提问并回填输入框）。
  以前这两个动作只藏在右键/长按菜单里，手机上看不出来；图标条默认半透明、hover/聚焦提亮，`aria-label` 说全含义。
- **会话操作直达条**：顶栏下方的常驻工具条把最常用的六个动作摊开 —— `分叉`（clone 当前分支）/ `回滚`
  （最新一条提问）/ `压缩` / `导出` / `分享` / `用量`，不再需要先点 `⋯` 或右键（同一动作全屏只留这一个入口，`⋯` 里不再重复）；
  右边是 `已用/上限` 槽位徽标，**点开是活跃会话清单**（`/v1/sessions?live=1`：会话名 / 生成中还是运行中 / cwd，点行直接切过去），
  清单底部才是低频的「调整存活上限…」（进设置面）。窄屏横向可滚。
- **空会话不进抽屉**：列表与工作区组头数字都带 `hide_empty=1`（服务端同一开关）——刚建、一句都没发过的会话
  （文件里没有任何 `type=message` 记录且没命名过）不占一行；在一个新工作区里建了会话但没聊，那个工作区组也不会出现。
  发出第一条消息后抽屉自动重拉一次，这一行就出现了。被用户 `/name` 命名过的空会话保留（那就是「真的建过」）。
- **抽屉状态标记（对齐安卓三态）**：会话行首绿点 + `生成中` = 正在跑（`status` 为 running/thinking/compacting）；
  蓝点 + 名称加粗 = 载入之后又有更新（本机已读时间戳存 `localStorage["pihub.readAt"]`，只表示「这个浏览器看过」）；
  当前会话永远不算未读。`运行中` = live 但空闲。
- **更多菜单**（只放低频 / 全局动作）：重命名会话 / 检查更新 / 设置 / 删除会话 / 退出登录；
  分叉、导出、分享、压缩、用量已经在直达条里，菜单不再重复一份。
- **`/` 命令补全与内置命令**：输入框打 `/` 弹候选（`GET /v1/commands`，≤ 8 条，`内置`/`skill`/`prompt`/`extension` 角标），
  `↑`/`↓` 选择、`Enter`/`Tab` 插入、`Esc` 关闭；客户端缓存 5 min（`localStorage`，与服务端缓存同量级）。候选只列
  `supported !== false` 的命令；选中后回车走 `POST /v1/sessions/:id/command` 执行 pi 内置命令（不产生用户气泡），
  只能在终端用的命令（`/tree`、`/login`…）会直接 toast 服务端给的中文 `hint`。
- **静态资源**：`GET /`、`/index.html`、`/app.js`、`/markdown.js`、`/model.js`、`/style.css`、`/tutorial.html`、`/manifest.webmanifest`、`/sw.js`、`/icons/*` 由 hub 直接从 `web/` 读（`/tutorial.html` 是 `pi-hub web --tutorial` 打开的那份离线页，零脚本、免鉴权、不含令牌），
  白名单路由 + `realpath` 出界即 404（路径穿越/符号链接出界都拿不到文件）；`ETag` + `If-None-Match` → `304`，
  `text/html` 回 `no-cache`、其余 `public, max-age=300`；HTML/JS 响应带
  `content-security-policy: default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'`。

> 网页与 API 同源、走同一套鉴权（Bearer / 设备签名 / cookie）。`http://` 下 cookie 没有 `Secure` 也是同网段可嗅探的，
> 出门请走 Tailscale/WireGuard（见「限制」）。

## `/v1/reach`（客户端/网页向导读它）

`GET /v1/reach`（需鉴权！不裸奔内网 IP）返回「这台 hub 现在能从哪些地址连上」：

```json
{ "listeningAll": true, "listeningLoopbackOnly": false, "port": 6768, "host": "0.0.0.0", "firstRun": true,
  "candidates": [
    { "mode": "loopback",  "url": "http://127.0.0.1:6768",     "usable": true,  "hint": "…" },
    { "mode": "usb",       "url": "http://127.0.0.1:6768",     "usable": false, "hint": "… adb -s <serial> reverse tcp:6768 tcp:6768" },
    { "mode": "lan",       "url": "http://192.168.42.97:6768", "usable": true,  "hint": "…" },
    { "mode": "tailscale", "url": "http://100.126.217.90:6768","usable": true,  "hint": "…" },
    { "mode": "funnel",    "url": "https://<机器名>.<tailnet>.ts.net", "usable": false, "hint": "tailscale funnel --bg http://127.0.0.1:6768" }
  ] }
```

- 地址是**实测**的：枚举本机网卡并跳过 `docker0`/`veth`/`br-*` 这类对端连不上的虚拟网桥
  （`src/reach.mjs`），Tailscale 段按 `100.64.0.0/10` 单独识别；`usable:false` 的条目带「先做这一步」的具体命令。
- **反代/Funnel 入口不在网卡上**：`publicEntry` 是它被发现后的样子（`src/public-url.mjs`）——
  `PI_HUB_PUBLIC_URL` 显式配置优先，否则读 `tailscale serve status` 里代理到本端口的那个 https
  （`source: "env" | "tailscale"`，`funnelOn` 区分公网与只走 tailnet），发现结果 60 s 缓存：

  ```json
  "publicEntry": { "url": "https://xuqianhui.tail7a2807.ts.net", "mode": "funnel", "source": "tailscale", "funnelOn": true }
  ```

  发现到就把 funnel 候选标成 `usable: true`（`nextStep` 也会直接说「填这个地址」）；没发现则保持占位与 `false`。
- `firstRun` = 还没配对过任何设备；网页端据此决定是否弹首次运行向导。
- 顺序固定为从易到难：`loopback → usb → lan → tailscale → funnel`（`usb` 永远在 `loopback` 之后、`usable:false`）。
- **响应里还带「为什么连不上」（v0.13.0 起，只增字段）**：

  ```json
  "listen": { "host": "127.0.0.1", "port": 6768, "loopbackOnly": true, "wildcard": false },
  "interfaces": { "lan": ["192.168.7.9"], "tailscale": [], "all": [{ "name": "wlp2s0", "address": "192.168.7.9", "kind": "lan" }] },
  "candidates": [
    { "mode": "lan", "url": "http://192.168.7.9:6768", "usable": false,
      "reason": "loopback_only", "requires": "listen",
      "action": "pi-hub install --host 0.0.0.0", "source": "interface" }
  ]
  ```

  `interfaces.lan` / `interfaces.tailscale` 里**每个地址都有一条候选**（即使 `usable:false`）：
  只监听回环时，客户端仍能看见「这台机器有 192.168.7.9，只是 hub 没监听它」，并给出一行可复制的修复命令。
  `reason` ∈ `loopback_only | no_tailscale | no_public_entry | usb_adb_required | null`，
  `requires` ∈ `listen | tailscale | adb | funnel | null`，`source` ∈ `listen | interface | public`。
  `usable` 的语义不变（网页/App 只挑 `usable`，所以老逻辑不受影响）。

## 更新检查

`GET /v1/update` 是客户端的**唯一更新源**（手机不直连 GitHub；hub 不可达时客户端只显示「无法检查」）：

```json
{ "checkedAt":"2026-12-05T07:00:00.000Z", "source":"github", "error":null,
  "server":  { "current":"0.3.0", "latest":"0.3.0", "url":"https://github.com/xiaquwan1001/pi-hub/releases/latest" },
  "android": { "current":"0.3.0", "latest":"0.3.0", "url":"https://github.com/xiaquwan1001/pi-hub-android/releases/latest" } }
```

- `server.current` 取本包 `package.json` 版本；`?android=<版本>` 回填 `android.current`（客户端传 `BuildConfig.VERSION_NAME`），不传为 `null`。
- 缓存 **1 h**；上游失败仍回 **200**，原因写进 `error`、`latest` 为 `null`，绝不 500（UI 显示「检查失败」而不是打挂页面）。
- 取数顺序：`curl -fsS --max-time 8`（**继承宿主 `HTTPS_PROXY`/`HTTP_PROXY`**，有代理的机器把代理 env 放进 hub 的启动环境，systemd unit 里同样生效）
  → Node `https` 直连兜底。任一路径拿到 JSON 即可，两路都失败才置 `error`。
- 版本比较是纯函数 `compareVersions(a, b)`（`x.y.z` + 可选 `-pre`，`-pre` 小于同号正式版），单测在 `test/update-check.mjs`。
- **「改了什么」也在同一个响应里（v0.13.0 起，只增字段）**：真源是**安装目录里**的 `CHANGELOG.md`
  （`src/changelog.mjs` 解析，离线可用），不是 GitHub：
  - `server.currentNotes` = 本版那一段 `{version, date, title, items}`；
  - `server.newer` = 本机 CHANGELOG 里「比 current 新、且不晚于远端 latest」的段（新→旧，`latest` 取不到时为空）；
  - `android.notes` = 安卓 release body 解析（同一个响应体，不多发一次请求；取不到为 `null`）。
  `items` 是清洗后的纯文本（去 markdown 标记，单条 ≤300 字符、最多 12 条）。
- CLI：`pi-hub update --notes [--since <ver>]` 看清单（`--json` 给脚本）；`pi-hub status` 打「本版更新（vX）」+ 3 条，
  有新版时再打版本行与 `pi-hub update --notes` 入口；`serve` 启动与 `pi-hub restart`（版本变了）同样打前 3 条。
- 网页：更新横幅「前 3 条 + 展开改了什么」，设置面板「关于 / 服务端」常驻「本版更新」列表
  （文案全部来自接口字段，网页不硬编码 changelog）。

**自动检查（不用手动点）**：
- 服务端：`serve` 启动时后台查一次（不阻塞启动、断网/代理坏时静默），结果写同一份 `update-cache.json` 缓存；
- CLI：每条对外命令收尾前最后一行给升级提示（读热缓存、零网络；冷缓存只后台刷新不等待，所以**不会拖慢命令**）。
  管道/脚本（`stdout` 不是 TTY）、`PI_HUB_NO_UPDATE_CHECK=1`、`-v/--version`、`--json`、`update` 自身不提示；
  `token` 打印令牌时提示走 stderr。
- 网页端：登录后每 24 h 查一次，有新版在顶栏下方出可关闭横幅；菜单「检查更新」仍可手动查（同一条路由、同一份 1 h 缓存）。

## 升级（`pi-hub update`）

```bash
pi-hub update --check     # 只打印判据：0=已最新 / 1=有可安装新版 / 2=检查失败（网络）
pi-hub update --check --json   # {local,npm,github,notes:{version,items},updateCommand,publishChainBroken,checkedAt}
pi-hub update             # 真升：打印将执行什么 → 执行 → 事后核对 PATH 上生效的是哪一份
pi-hub update --notes     # 只看新版改了什么（--since <ver> 只看之后的）
```

**两个版本源，各有各的职责（别混）**：

- **可安装版本 → npm registry**（`registry.npmjs.org/pi-hub-server/latest`）。这才是「 `npm i -g` 能拿到什么」；
- **发布版本 → GitHub releases**。它只负责 notes 与「发布链告警」。

三态输出（不合成）：`已是最新 v<x>` / `有新版 v<x> → v<y>；升级：pi-hub update` /
再加一行 `⚠ 发布链告警：GitHub 有 v<gh>，npm 只有 v<npm> —— 先在主机补发 npm 版本（npm-pub publish）`。

**显式命令不吃热缓存**：`update` / `update --check` 每次都**现在查一次** registry（一次网络调用）；
1 h 的 `update-cache.json` 只给后台提示条与 `serve` 启动公告用，命令行里的「已是最新」不再是缓存里的旧结论。
缓存里的 `local` 与本机实际版本不一致（升级后残留的旧缓存）时整份作废、重新取数。
网络失败时**回退到旧缓存**并打印 `⚠ 网络取数失败：用的是 x 分钟前的缓存（不是此刻 registry 的结论）`，
不会静默把「查不到」当成「已是最新」。

**「GitHub 比 npm 新」的告警是什么意思**：GitHub 上有 release、npm 上却没发（或没发到），
此时 `npm i -g pi-hub-server@latest` 装了也拿不到那个新版 —— 告警不是说「你该升级」，而是说**发布链断了**，
得先去主机把 npm 包补发。

`update` 的执行路径：非 TTY 且没 `--yes` ⇒ 只打印命令并 exit 1（不静默改机器）→ 执行（10 min 硬超时）→
事后 `readlink -f $(command -v pi-hub)` 读到的 `package.json` 版本对不上就明说「PATH 上生效的是 <路径> v<x>（npm 前缀更新的是另一份）」并 exit 3
（本机双前缀：PATH 上的 `pi-hub` 与当前 shell 的 npm 前缀可能不是同一份）。
PATH 上的 `npm` 与本次运行的前缀不一致时，执行前先打印两条绝对路径与各自 npm 版本，并优先用**前缀内的 npm**
（`<prefix>/bin/npm`）——否则 `npm i -g` 会装到另一个 node 前缀里；PATH 生效的是 git 检出 / `npm link` 时
额外提示 `npm rm -g pi-hub-server && npm i -g pi-hub-server@latest`。升级后默认询问要不要 `pi-hub restart`，
重启成功再打新版 notes（`--no-restart` 跳过）。从 git 检出跑的部署用 `PI_HUB_UPDATE_CMD` 覆盖默认的 `npm i -g`。

### 前门（blue/green）模式的升级：不重启，翻转 ACTIVE

用 `pi-hub install --front` 安装的机器（6768 上是 `pi-hub-front.service` 这个 TCP 泵，后端是
`pi-hub@blue`(6770) / `pi-hub@green`(6771)）**不要用 `pi-hub restart` 升级**：那会把正在服务的 hub 重建一次、
在途 SSE 白断一轮，而且两色共用一个端口谁也起不来。正确流程是「起空闲色 → 断言版本 → 翻转 → 排空 → 停旧色」：

```bash
pi-hub update --check                    # 先看有没有新版（不动机器）
pi-hub update --yes --no-restart         # 装包：前门模式下 update 会自己跳过 restart 并提示下一步
pi-hub/scripts/hotupdate/switch.sh --dry-run   # 先看会执行什么命令（零动作）
pi-hub/scripts/hotupdate/switch.sh             # 起空闲色 → /v1/health 断言 version == package.json → 翻 ACTIVE → 排空 → 停旧色
pi-hub/scripts/hotupdate/switch.sh --status    # 哪个色、各色端口/版本/在途连接数、前门归属
```

翻转只影响**新连接**：前门在 accept 时读一次 `~/.pi-hub/bluegreen/ACTIVE` 并把这条连接终生绑到那个后端，
所以在途流由旧色答完；撒完旧色要等**排空**——旧色端口上的 established 连接归零（或 `--drain N` 秒到点）才停。
**已知限制（r8 实测）**：`pi-hub@<colour>` 停下时，它的 hub 进程会顺手 SIGTERM 它拉起的 pi 子进程
（journal：`closing hub + child sessions` → `Killing process <pi> with SIGKILL`），所以旧色上**还在跑的子会话会死**，
新色也不认识这些会话 id（`unknown session`）。v1 的真实语义是「切换期间在途流不断 + 客户端无感重连 + replay 补帧」，
不是「会话不断」；要让子会话跨色存活还得把 spawn 改成独立 scope + 让新色 attach 回旧 owner（r8 报告 §3）。

`pi-hub status` / `pi-hub doctor` 会打一行 `front: 6768 → blue(6770)/green(6771)，ACTIVE=…`；
`pi-hub update` 在前门模式下不再重启 hub，只提示上面的 `switch.sh`。

## 服务端运维：`/v1/admin/*`（手机 App 的重启 / 自更新卡读它）

想从手机上一键重启或更新服务端，但**不接受网页 cookie**（网页只读展示）：

| 路由 | 鉴权 | 说明 |
|---|---|---|
| `GET /v1/admin/status` | 主令牌或设备令牌 | 版本 / 运行时长 / 重启模式（`systemd` / `reexec`）/ `canUpdate` / 中断会话 / live 会话 |
| `POST /v1/admin/restart` | 同上 + `{"confirm":"restart"}` | 202 `{restartId, mode, etaMs, resume, liveSessions}`；把 live 会话写进 `interrupted.json`，响应发出后 ~300 ms 关服务退出 |
| `GET /v1/admin/restart/:id` | 同上 | `{id, state, at, mode, resume, startedAt, resumed, skipped}`；新进程监听成功后 state 变 `ready` |
| `POST /v1/admin/update` | 同上 + `{"confirm":"update"}` | 后台 `npm i -g pi-hub-server@latest`，日志 `CONFIG_DIR/update.log`，10 min 超时；`restart:true` 成功后走同一条重启路径 |
| `POST /v1/admin/settings` | 同上 | `{"resumeAfterRestart":bool}` → `CONFIG_DIR/admin.json`（0600） |
| `GET /v1/admin/update/:id` | 同上 | `{id, state: running|ok|failed, exitCode, error, logTail}` |

- **自更新默认关闭**：`PI_HUB_ALLOW_SELF_UPDATE !== "1"` 时 `POST /v1/admin/update` 直接 403
  `{"error":{"code":"self_update_disabled","hint":"在主机上执行：… 然后重启 hub"}}`。
  打开它等于把「能装包」的权限交给带令牌的客户端，自己判断要不要开。
- **更新命令可覆盖**：默认 `npm i -g pi-hub-server@latest`；从 git 检出跑 `bin/pi-hub.mjs` 的部署
  （`npm -g` 装的那份根本不会被 unit 用到）用
  `Environment="PI_HUB_UPDATE_CMD=git -C /path/to/pi-hub pull --ff-only"` 覆盖（非空即走 `/bin/sh -c "<cmd>"`）。
  `GET /v1/admin/status` 的 `updateMethod` 就是这条命令（`updateHint` 在开关关着时给同一口径的主机侧命令），
  手机端「服务器运维」卡直接显示它。
- 重启/更新**互斥**且都要 `confirm` 字面量（写错 → 400 `invalid_confirm`，并发 → 409 `busy`）。
- 重启实现两种，自动判定（`src/admin.mjs` 的 `restartModeOf` + `detectSystemdOwnership`）：
  `PI_HUB_NO_SYSTEMD=1` → 一律 reexec（与 `pi-hub start`/`stop` 同一约定）；
  有 `INVOCATION_ID` / `SYSTEMD_EXEC_PID` **也只算「可能」**——还要
  `systemctl --user show <unit> -p MainPID,LoadState,ActiveState`（4 s 超时）确认该 unit 真
  `loaded`/`active` 且 `MainPID` 就是当前进程，才交给 `systemctl --user restart ${PI_HUB_SYSTEMD_UNIT:-pi-hub}`；
  否则（从 systemd 会话继承 env 的手工 hub / unit 未加载 / MainPID 不符 / 探测失败或超时）回退
  「同一个 node + 同一份 argv 再起一个 `serve`」（带 `PI_HUB_RESTART_ID` / `PI_HUB_WAIT_PORT_FREE=1` /
  同一个 host+port，新进程对 `EADDRINUSE` 最多重试 15 s）。**绝不调用 `pi-hub restart` CLI**；
  探测永远不让重启失败 —— 判不准就 reexec。`GET /v1/admin/status` 的 `mode` / `modeReason` 就是这次判定的结果。
- `/v1/health` 增 `startedAt`（进程启动时间）、`restartId`（reexec 起来的进程才有，否则 `null`）、
  `interrupted`（上次中断的会话数，网页只读展示用）。
- **重启后恢复中断会话（保守，v0.13.0）**：重启请求与 `SIGTERM` 都会把 live 会话写进
  `CONFIG_DIR/interrupted.json`（`sessionId/cwd/title/sessionFile/wasStreaming`）。
  `resumeAfterRestart` 默认 **false**：一个会话都不重建，只在客户端/状态里报「上次中断了 N 个会话」。
  打开（`POST /v1/admin/settings`，或 env `PI_HUB_RESUME_AFTER_RESTART=1`）也只 `registry.open()`
  重建 **idle** 会话（历史还在，可以接着聊），**绝不重发被中断的那一轮 prompt**；
  写保护冲突（有活主人）/ 会话文件缺失 / 超过 `PI_HUB_MAX_LIVE` 只记 `skipped` + 原因，不影响启动。

## 部署配置也在 settings.json（不再只活在 systemd unit env）

同一份 `~/.config/pi-hub/settings.json` 还收三项**以前只能写进 unit / hub.env** 的部署配置：

| 键 | 含义 | env 兼容 |
|---|---|---|
| `extraSessionDirs` | 额外会话库根（字符串数组；`~` 展开、必须绝对路径、自动去重，非法项忽略并在 `status` 报 WARN） | `PI_HUB_EXTRA_SESSION_DIRS`（冒号分隔） |
| `updateCommand` | 手机端「更新服务端」实际执行的命令（默认 `npm i -g pi-hub-server@latest`） | `PI_HUB_UPDATE_CMD` |
| `allowSelfUpdate` | 是否允许 `POST /v1/admin/update`（默认 `false`） | `PI_HUB_ALLOW_SELF_UPDATE=1` |

口径：

- **`extraSessionDirs` 取并集**：env ∪ settings，按真实路径去重 —— 老 unit 里的目录继续生效，
  settings 里新加的目录**不用重启**（扫描时现读，受会话列表 3 s 磁盘缓存影响，最多晚 3 s 出现）。
- `updateCommand` / `allowSelfUpdate` 与 `maxLive` 同口径：**settings > env > 默认**。
- `pi-hub install` 会把 hub.env / unit env 里这三个变量**迁进 settings.json**（已有值不覆盖，
  输出 `已从 unit env 迁移到 settings`）；unit 模板里同名 env 的注释示例保留一版兼容。
- `pi-hub status` / `pi-hub status --doctor` / `pi-hub install` 都逐项打**配置来源**
  （`from settings` / `from env` / `默认`）：实例是手工裸起的（没有 unit env）时，这里会显示
  `extraSessionDirs=0 个（默认）`，一眼看出「工作区少数据」的原因而不是静默扫不到。

```json
{
  "maxLive": 10,
  "extraSessionDirs": ["~/y700-elden/.pi/sessions"],
  "updateCommand": "git -C /home/me/pi-hub pull --ff-only",
  "allowSelfUpdate": true
}
```

## 设置（存活会话上限）

`~/.config/pi-hub/settings.json`（0600，目录 0700）是用户级设置，**优先级高于环境变量**；
读取发生在每次打开会话时，所以改完立即生效、不需重启 hub。

```bash
pi-hub status                  # 读值：生效上限 + 来源（settings/env/default）+ 文件路径
pi-hub install --max-live 8    # 写部署默认值（hub.env 里的 PI_HUB_MAX_LIVE），然后 pi-hub restart
```

两层语义别混：`install --max-live` 改的是**部署默认值**（env 种子）；`settings.json` 仍压它一头，
想临时改就手编（或 `POST /v1/settings`），删掉那一项就回落 `PI_HUB_MAX_LIVE` / 默认 3。

对应 API（cookie 会话也能写，非 GET 已强制 `x-pi-csrf`；它既不能重启也不能删数据，只是软上限）：

```text
GET  /v1/settings   → { settings:{maxLive}, effective:{value,source}, limits:{min:1,max:32}, live:{count,cap}, file, error }
POST /v1/settings   {"maxLive": 8}   # 也可以 null = 删除这一项
```

网页「设置 → 服务端同时存活会话上限」与手机 App（服务器运维）读的是同一份数据；
到达上限时先淘汰最久空闲的会话（`PI_HUB_EVICT_IDLE_MS`），淘汰不动才回 `429 too_many_live`。
坏 JSON / 非法字段不会被静默覆盖（`pi-hub status` 带 WARN，`POST` 回 400）。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PI_HUB_PORT` / `--port` | `6768` | 监听端口（优先级：flag > env > `listen.json` > 默认；长期生效用 `pi-hub install --port N`，显式 `--port` 只起临时实例） |
| `PI_HUB_WEB_TTL_MS` | `2592000000`（30 天） | 网页会话 cookie 有效期（毫秒） |
| `PI_HUB_TOTP_SECRET` | 空（不启用） | base32 TOTP secret；设了则 `/v1/web/login` 与 `/v1/web/otp/redeem` 必须带 `totp`（`pi-hub install --totp` 生成） |
| `PI_HUB_TRUST_PROXY` | off | `1` = 信任反向代理身份头（等价主令牌），见 `PI_HUB_PROXY_*` 与 docs/AUTH.md |
| `PI_HUB_PROXY_SECRET` | 空 | 反代共享 secret，须与请求头 `x-pi-proxy-secret` 相同；为空则拒绝所有代理身份 |
| `PI_HUB_PROXY_CIDRS` | 空（仅 loopback） | 逗号分隔的可信来源网段（裸 IP = /32），如 `100.64.0.0/10,127.0.0.1` |
| `PI_HUB_PROXY_USER_HEADER` | `x-pi-proxy-user` | 承载用户身份的头名（会进日志/审计） |
| `PI_HUB_HOST` / `--host` | `127.0.0.1` | 监听地址（同上优先级；对外必须走 Tailscale/WireGuard，见「限制」） |
| `PI_HUB_NO_AUTH=1` / `--no-auth` | off | 关认证（只用于本机调试） |
| `PI_HUB_TOKEN`（**只注入子进程**） | 每次 spawn 新生成 | hub 给会话内插件的窄令牌：只放行 `GET\|POST /v1/handoff` 与 `POST /v1/sessions/:id/{prompt,abort,lease}`，其它 `/v1` 面 403 `session_token_forbidden`。不是 hub 自己的配置项（不要在 hub.env 里设），不进 `snapshot()`/API 输出，子进程退出即失效 |
| `PI_HUB_UPLOAD_DIR` | `~/.cache/pi-hub/uploads` | 文档附件落盘目录（也是 `GET /v1/files` 的默认允许根）。**写在部署面**：`pi-hub install` 会把它写进 `hub.env`（已有值不覆盖）；hub 拉起的 pi 子进程由 `liveSessionEnv()` 继承同一值，所以会话内附件插件（如 pi-mailbox 白名单）与 hub 落盘根一致；**attached 模式投递给桌面自开的 pi 会话不继承 hub 的 env**，那些会话靠插件侧的兼容根（默认 `~/.cache/pi-hub/uploads`）认文件 |
| `PI_HUB_ALLOW_SESSION_FILES=0` | 开 | `0` = **关掉** `GET /v1/files`/`/v1/files/list` 的「会话 cwd 根」，只留 `PI_HUB_UPLOAD_DIR`（会话文件改回 403 `session_files_disabled`）；上传目录内的下载不受影响 |
| `PI_HUB_CONFIG_DIR` | `~/.config/pi-hub` | hub 自己的配置根（`token`/`devices.json`/`listen.json`/`hub-<port>.json`）；多实例或测试隔离就靠它 |
| `PI_CODING_AGENT_SESSION_DIR` | `<AGENT_DIR>/sessions` | 会话库根（只读扫描；也是 spawn 的 pi 写会话的位置）。不设时跟 `AGENT_DIR` 走，所以设了 `PI_CODING_AGENT_DIR` 不会再把列表变空 |
| `PI_HUB_EXTRA_SESSION_DIRS` | 空 | 额外会话库根（冒号分隔）。pi 允许项目 `.pi/settings.json` 写 `sessionDir`，这类项目的会话不在主库；hub 会对**已有会话的项目**自动发现，从没出现过的新项目须显式列出。**推荐写 `settings.json` 的 `extraSessionDirs`**（运行时读、非 systemd 启动也不丢）；env 保留兼容，两者取并集（如 `PI_HUB_EXTRA_SESSION_DIRS=~/y700-elden/.pi/sessions`） |
| `PI_HUB_IDLE_MS` | `600000` | 空闲多久杀掉子进程（会话文件保留，随时可续） |
| `PI_HUB_MAX_LIVE` | `3` | 同时存活会话数上限的**部署默认值**（每个 pi 子进程 RSS ~200–300 MB）。用户设置 `~/.config/pi-hub/settings.json` 的 `maxLive` 优先，见下节 |
| `PI_HUB_PI_BIN` | `pi` | pi 可执行文件 |
| `PI_HUB_EXTENSIONS` | 空（= 允许 pi 自己发现全部扩展） | `off`/`none` = 回退旧的 `--no-extensions`（不加载任何扩展）；冒号分隔路径 = 显式白名单 `--no-extensions -e a.ts -e b.ts`，见下 |
| `PI_HUB_REQUIRE_SIGNATURE` | off | `1` = 设备请求仍强制 ECDSA 签名（旧口径）；默认只验设备 token 的 `sha256`，`x-pi-device/ts/nonce/sig` 全部忽略 |
| `PI_HUB_AGENT_DIR` | 跟随 `PI_CODING_AGENT_DIR` | hub 自己的 agent 根覆盖（测试隔离/多实例用，优先级最高）；不设则用 `PI_CODING_AGENT_DIR`，再退 `~/.pi/agent` |
| `PI_HUB_ATTACH=off` | on | 关掉 attach 模式（桌面持有会话时也照样 spawn，退回「两个写者」；只用于排障） |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | pi 的标准 agent 根（**单一真源**）：owner 指针目录（`session-integrity/`）、`/v1/plugins`、扩展发现、默认会话库都从这里派生（`resolveAgentDir`/`AGENT_DIR`） |
| `PI_HUB_EVICT_IDLE_MS` / `PI_HUB_HEARTBEAT_MS` | 见 `src/config.mjs` | 淘汰空闲会话阈值 / SSE 心跳间隔（后者主要用于测试压缩间隔） |
| `PI_HUB_NO_SYSTEMD=1` | off | 强制 `start`/`stop` 走 detached + `hub-<port>.json` 路线（容器/无 systemd）；`/v1/admin/restart` 也据此强制 reexec（不探测 systemd） |
| `PI_HUB_ALLOW_CIDRS` | 回环 + RFC1918 + CGNAT + 链路本地 | **入站来源网段白名单**（先于鉴权）：默认 `127.0.0.0/8,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,169.254.0.0/16,100.64.0.0/10,fc00::/7,fe80::/10`，即只放行「不可能直接路由到公网」的来源；公网可路由地址回 `403 ip_not_allowed`。`*` = 不限，空串 = 全拒；写错会让进程起不来 |
| `PI_HUB_TRUST_FORWARDED_FOR` | off | 公网反代后面置 `1`：仅当对端在 `PI_HUB_PROXY_CIDRS` 内时，用 `x-forwarded-for`（取**最右一跳**，左边可被伪造）当限速/审计的客户端 IP（否则全世界共用一个限速桶）；对端不可信或值非法一律回退对端地址 |
| `PI_HUB_ALLOW_SELF_UPDATE` | off（`!= "1"` 即关闭） | `1` = 允许 `POST /v1/admin/update` 在后台跑更新命令（默认关闭，403 会给主机侧命令）。`settings.json` 的 `allowSelfUpdate` 优先，`null`/不写才看 env |
| `PI_HUB_SYSTEMD_UNIT` | `pi-hub` | `/v1/admin/restart` 走 systemd 路径时重启哪个用户单元（多实例/容器可覆盖） |
| `PI_HUB_RESUME_AFTER_RESTART` | off（跟随 `admin.json`） | `1`/`0` 覆盖「重启后重建中断会话」开关；**只重建 idle 会话，绝不重发 prompt** |
| `PI_HUB_WAIT_PORT_FREE` | off | `1` = 绑定端口撞 `EADDRINUSE` 时最多重试 15 s（reexec 重启的新进程会自动带上） |
| `PI_HUB_ACCESS_LOG` | off | `1` = 每个请求打一行 `access <METHOD> <path> <status> <ms>`（量首屏/接口耗时用，默认关） |
| `PI_HUB_LOG_MAX_BYTES` | `5242880`（5 MB） | `hub.log` 单份上限；超过先改名 `hub.log.1`（只留一份历史）再新建 |
| `PI_HUB_UPLOAD_TTL_MS` | `604800000`（7 天） | `uploads/`（含 `exports/`）文件保留时长；启动时清理更旧的 |
| `PI_HUB_UPLOAD_MAX_FILES` | `2000` | `uploads/` 文件总数上限（超出从最旧删） |
| `PI_HUB_UPLOAD_MAX_BYTES` | `524288000`（500 MB） | `uploads/` 总大小上限（超出从最旧删） |
| `PI_HUB_PAIR_MAX_PENDING` | `32` | 待批准配对表上限；满了 `POST /v1/pair/request` 回 `429 pair_queue_full`（公网暴露时防匿名刷内存/刷主机待批准列表） |

## 运行前提：pi 必须先能用（登录 + 模型）

hub 只是 `pi` 的代理：**pi 装上 ≠ 第一句话能成功**。全新机器至少先做一次：

```bash
pi                   # 打开 TUI，完成 provider 登录 / 选模型，发一句话确认能回答
pi-hub status --doctor   # 末行应出现 models: N available (providerA, providerB…)
```

`status --doctor` 会实际向 pi 要一次模型表（10 s 超时）。`models: 0 available` 或 `WARN 模型探测失败`
说明 provider/登录还没配好——此时客户端「新建会话 → 发消息」必然失败，但 hub 本身是健康的。
`status --doctor` 对这种状态只 WARN 不判失败（全新机器还没配 provider 是常态，不能堵住开箱安装）；
pi 本身不可用（`pi --version` 取不到）才 exit 1。

## 日志与上传回收

- **hub.log**：`pi-hub start`/后台模式写 `$PI_HUB_CONFIG_DIR/hub.log`（0600）。启动前按
  `PI_HUB_LOG_MAX_BYTES`（默认 5 MB）检查，超了先改名 `hub.log.1`（只留一份历史），不会无限追加。
- **uploads/exports**：`serve` 启动时递归清理 `$PI_HUB_UPLOAD_DIR`（含 `exports/`）：
  超过 `PI_HUB_UPLOAD_TTL_MS`（默认 7 天）先删，再按 `PI_HUB_UPLOAD_MAX_FILES` / `PI_HUB_UPLOAD_MAX_BYTES`
  从最旧开始删。只删普通文件，不碰目录与符号链接；测试入口默认不清理（避免碰真实上传目录）。

## 插件加载（扩展）

hub 拉 `pi --mode rpc` 的默认口径是 **允许加载插件**：不再传 `--no-extensions`，pi 按自己的规则发现
`~/.pi/agent/extensions/*`、settings 里 `pi install` 的包、npm/local-packages。手机上触发的会话因此能用
扩展注册的 slash 命令/工具，`GET /v1/extensions` 会报 `mode:"all"`。

三种模式（真源 `src/pi-args.mjs`）：

| `PI_HUB_EXTENSIONS` | 模式 | 传给 pi 的参数 |
|---|---|---|
| 未设（默认） | `all` | `--mode rpc [-e <显式补充路径>]`，不加 `--no-extensions` |
| `off` / `none` / 空串 | `none` | `--mode rpc --no-extensions`（旧行为，一行回退） |
| `/path/a.ts:/path/b.ts` | `explicit` | `--mode rpc --no-extensions -e /path/a.ts -e /path/b.ts`（旧白名单语义） |

默认模式仍会把 `better-custom-provider` 作为显式 `-e` 补充进去（它注册本机自定义 provider，
缺了 `--model custom.ustc-pool/*` 会报 `Model not found`）。不想要任何主机扩展：

```bash
PI_HUB_EXTENSIONS=off pi-hub start    # /v1/extensions → {extensions:[], mode:"none"}
```

已知风险（用户明确接受）：loop/wechat 类扩展在手机触发的会话里同样可被触发。

## API

所有错误：`{"error":{"message":"...","code":"..."}}`，状态码语义化。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/v1/health` | `{ok, version, liveSessions, idleMs, listen:{host,port}, sessionLock, piVersion}` |
| POST | `/v1/web/login` | 主令牌换网页会话 cookie：`{token, totp?}` → `{ok,expiresAt}` + `Set-Cookie: pihub_session=…`（`HttpOnly; SameSite=Strict; Path=/`，https 加 `Secure`）；`AUTH_DISABLED` 时直接放行并回 `{ok,authDisabled:true}`；错令牌 `401 invalid_token`（≥250 ms 失败延迟），设了 `PI_HUB_TOTP_SECRET` 而缺/错 `totp` → `401 bad_totp`，每 IP 10 次/分 → `429 rate_limited` |
| GET | `/v1/web/session` | 网页启动自检：`{ok,expiresAt}`（cookie 有效或带主令牌 Bearer 都算 `ok:true`；未登录也回 200，`ok:false`） |
| GET | `/v1/web/sessions` | 网页会话列表（cookie 会话，或主令牌/可信代理身份）：`{ok,sessions:[{id,createdAt,lastSeenAt,expiresAt,ip,uaHash}],currentId}` |
| DELETE | `/v1/web/sessions/:id` | 吊销一条网页会话 → `{ok:true,id}`；cookie 鉴权需 `x-pi-csrf`，未知 id → `404 session_not_found` |
| POST | `/v1/web/otp` | **本机管理**（loopback + 主令牌）：生成一次性登录码 → `201 {code,expiresAt}`；码 2 min、单次、每 IP 10 次/分 |
| POST | `/v1/web/otp/redeem` | 兑换一次性登录码（**无鉴权**，每 IP 10 次/分）：`{code, totp?, sessionTtlMs?}` → `200 {ok,expiresAt}` + session cookie；`sessionTtlMs` 只覆盖本次会话有效期（60s..90d），码本身仍 2 min；`unknown→400 invalid_code`、`expired→410 code_expired`、`used→410 code_used`、`too_many→429 too_many_attempts` |
| POST | `/v1/web/logout` | 删会话并 `Set-Cookie: pihub_session=; Max-Age=0`；cookie 鉴权下仍需 `x-pi-csrf` |
| GET | `/v1/web/csrf` | 下发与 cookie 绑定的 CSRF token `{csrf,expiresAt}`；cookie 鉴权下非 GET/HEAD 必须带 `x-pi-csrf`，缺失/不匹配 → `403 {code:"csrf"}` |
| GET | `/v1/update?android=<ver>` | 最新版本（见「更新检查」）：`{checkedAt,source,error,server:{current,latest,url},android:{current,latest,url}}`，缓存 1 h |
| GET | `/v1/models` | `{models:[{provider,id,name,contextWindow,reasoning,input,cost,maxTokens}]}`（缓存 5 min） |
| GET | `/v1/sessions?limit=N&before=ISO[&hide_empty=1]` | 会话库 + 存活状态合并：`{sessions:[{id,name,preview,cwd,model,updatedAt,createdAt,live,status,lastStatus,empty,lineage}], total, truncated}`；`hide_empty=1`（网页用）不列空会话——`empty` = 文件里没有任何 `type=message` 记录且没命名过（刚建还没聊），此时 `total`/`truncated` 与列表同口径；不带该参数行为一字不变；`limit` 默认 200、上限 1000，`before` 为 `updatedAt` 游标（严格小于）。`total` = 去重后的全局会话数（含未落盘 live 行，不受 limit/before 影响），`truncated` = `total` 大于本次返回条数——客户端据此显示「列表被截断」，并用最后一行 `updatedAt` 当 `before` 继续翻（1200 条夹具可一路翻到最旧一条，`test/session-paging.mjs`）；`empty`/`hide_empty` 的验收在 `test/session-empty.mjs`。**只增** `lineage`（见下方「会话血缘」）：平铺 `parentId`/`handedOffTo` 保留 |
| GET | `/v1/workspaces?limit=500[&hide_empty=1]` | **工作区汇总**（客户端抽屉分组与新建工作区候选的数据源）：`{workspaces:[{path,name,sessions,live,lastUsedAt}], total, truncated}`。按 **POSIX 归一化 cwd** 分组（去尾 `/`、合并 `//`、消 `.`/`..`，所以 `/w/` 与 `/w` 是同一组），空 cwd 的会话不入表；`sessions` = 该 cwd 的会话文件数，`live` = `registry` 里该 cwd 的活跃会话数（两者独立计数，刚建未落盘是 `sessions:0, live:1`），`lastUsedAt` = max(会话 `updatedAt`, live 的 `lastActivity`)（都不知时间为 `null`，客户端按 0 处理）；排序 `lastUsedAt` 降序（`null` 排最后）→ `path` 升序；`limit` 默认 500 / 上限 2000（越界只夹不抛，非正整数 `400 invalid_limit`），`truncated` = 组数大于 `limit`；`hide_empty=1` 时与 `/v1/sessions` 同口径（`sessions` 不含空会话，只有空会话的工作区整组不出现）。复用 `/v1/sessions` 的扫描缓存（3 s TTL），不另起一轮全盘扫描；鉴权同其他 `/v1/*` |
| POST | `/v1/sessions` | 建/续会话 `{cwd, id?, name?, model?, boot?}` → `201 {session, boot}`；续会话时 `id` 必填。`boot:true`（只认布尔真值）= 「本次 spawn 由开机拉起」：仅给子进程 env 加 `PI_HUB_BOOT=1`（会话内插件据此注入首轮简报），**不落会话文件、不进 `admin.json` 恢复路径、不进 `snapshot()`**；attach（会话被桌面 TUI 持有、不 spawn）时该位不可达，回显 `boot:false`；老 hub 会静默丢弃该字段 ⇒ 回显缺失（`pi-hub boot` 对此只打 `BOOT warn boot_env=unsupported`，不 skip）。新会话（非续接已存在的 `id`）会向所有已连接的 SSE 客户端广播 `session_added`（`reason:"create"`） |
| GET | `/v1/handoff` | **交接能力**（插件据此把 capability 从 `not-tui` 翻转成 `available:true, provider:"hub"`）：`200 {available:true, provider:"hub", mode:"rpc", minBriefChars:40, maxBriefBytes:32768}`。`available` 恒 true 是服务端事实——路由在就有这个能力；`mode` 是 hub 自己起 pi 的模式（serve 恒 `rpc`，含 attach 会话） |
| POST | `/v1/handoff` | **一次调用完成交接**：`{from?, cwd?, brief, goal?, kind?, stopOld?}` → 新建会话（cwd 与旧会话同源）→ 投 kickoff（与 `/prompt` 同一条 `session.command("prompt",{message})` 路径）→（可选）abort 旧会话。首次 `201 {ok:true, dedupe:false, id, parentId, briefHash, cwd, kickoff:"posted", stoppedOld, kind, session}`；同一 `(from, brief)` 10 min 内重放 ⇒ `200 {dedupe:true, id, parentId, briefHash, …}`（不建第二个会话，幂等只放内存、重启即失效）。`kind` 接受 `auto|renew|tool`（原样收，`tool` 不压成 `renew`），与 `goal`（≤200 字）一起落进 `handoffs.json` 的 links 记录。kickoff 形状：首行是冻结前缀 `【pi:handoff:kickoff】 # <goal 或「（未指定目标）」>`、次行 `[交接] 来自会话 <id\|unattached>（cwd: …）`、`goal` 非空时再一行 `目标：<goal>`、空行后**原样**贴 brief。错误码见「交接服务」小节。首次 `201` 广播 `session_added`（`reason:"handoff"`）；`200` 幂等重放**不**重复广播 |
| GET | `/v1/sessions/:id` | `{session, index, live, lineage}`（`lineage` 见下方「会话血缘」，平铺 `parentId`/`handedOffTo` 保留） |
| GET | `/v1/sessions/:id/history?limit=N&before=<entryId>` | 优先读会话文件（live 会话也先读 `sessionFile`，只吃完整行），文件没有消息时才退回 RPC `get_messages` → `{source, fromFile?, messages, hasMore, total, nextBefore}`；`before` 取「更旧一页」（页边界对齐 user 消息、不拆轮），游标失效 → `409 stale_history_cursor`；`limit=0`（缺省）= 全部 |
| GET | `/v1/sessions/:id/history?around=<entryId>&limit=N` | 同一路由的**分支**（`limit`/`before` 行为一字不变）：以该 `entryId` 为中心取前后各约 `limit/2` 条（在会话首/尾**夹紧**，不留半页空白；页头仍对齐 user 消息，所以可能比 `limit` 多一条），`limit` 缺省/非正数 → `HISTORY_PAGE_DEFAULT = 60`（与两端首屏一页同口径）→ 既有 `{source, messages, hasMore, total, nextBefore}` **全部保留**，只在 `around` 分支**只增** `anchorIndex`（该条在全文里的下标，0 起）、`hasOlder`、`hasNewer`；`around` 不在该会话里 → `404 unknown_entry`（客户端据此提示「该检查点已不存在」），未知会话 → `404 unknown_session`。用途：右侧进度条跳到**没加载过**的检查点时先取回该条邻域再滚过去（`test/session-paging.mjs`） |
| GET | `/v1/sessions/:id/marks` | **会话全局检查点**（右侧进度条刻度的唯一真源，与服务端/客户端已加载多少页无关）：`{sessionId, total, truncated, marks:[{entryId, kind:"user"\|"ai", preview, turnIndex}]}`，只读、**不 spawn**（live 读 `live.sessionFile`，否则走索引里的会话文件；都没有 → `404 unknown_session`）。口径：一轮 = 一条 user 消息开头，`user` 刻度 = 该轮 user，`ai` 刻度 = 该轮**最后一条有正文**的 assistant（同轮多条取最后一条；空回答不出刻度）；`entryId` 取会话文件里的 `rec.id`（与 `/history.nextBefore` 同源），拿不到 id 的记录**跳过、不伪造**；`turnIndex` 从 0 起、同轮 user/ai 共享；`preview` = 正文首个非空行 ≤40 字 + `…`，无正文（只有附件）→「（附件）」。文件超扫描上限（沿用索引已有的 1 MB 头 + 1 MB 尾窗口策略）→ `truncated:true` 且只给窗口内刻度（客户端标注「旧刻度缺失」）；`total` = 本次实际给出的刻度数（客户端按它均分 N 个刻度，`test/marks.mjs`） |
| GET | `/v1/sessions/:id/events?since=SEQ` | **SSE**，见下表；也接受 `last-event-id` 头；回放结束后写 `: live` 注释行作为新旧事件边界 |
| POST | `/v1/sessions/:id/prompt` | `{text, images?, streamingBehavior?}` → `{disposition:"started"\|"queued"\|"handled"}`；**attach 模式（桌面持有会话）→ `202 {mode:"attached",owner,forwarded:true,disposition:"attached"}`**（转信箱，见下文 attach 章节）；`images` 为 `[{type:"image",data:base64,mimeType}]`，最多 4 张，纯图片消息可省略 text；`streamingBehavior` 只接受 `steer`/`followUp`，其它值 → `400 invalid_streaming_behavior` |
| POST | `/v1/sessions/:id/follow-up` | `{text, images?}` → 转发 pi `follow_up`（等 agent 说完再处理）→ `{disposition:"queued"\|"handled"}`；**attach → `202 {ok:true,mode:"attached",forwarded:true}`**；非法 `streamingBehavior` → 400 |
| POST | `/v1/upload?name=foo.pdf` | 原始二进制上传（≤32 MB），落盘到 `PI_HUB_UPLOAD_DIR`（默认 `~/.cache/pi-hub/uploads`），返回 `{path,name,size}`；把 path 写进 prompt 让 agent 用 `read` 工具读 |
| POST | `/v1/sessions/:id/steer` | `{text}` 流中插话；**attach → `200 {ok:true,mode:"attached",forwarded:true}`**（转信箱） |
| POST | `/v1/sessions/:id/abort` | 停止当前 run |
| POST | `/v1/sessions/:id/model` | `{provider, modelId}` |
| POST | `/v1/sessions/:id/thinking` | `{level}` |
| POST | `/v1/sessions/:id/name` | `{name}` |
| POST | `/v1/sessions/:id/compact` | 触发压缩 |
| POST | `/v1/sessions/:id/command` | `{text}` 执行 pi 内置斜杠命令（`/model`、`/thinking`、`/name`、`/compact`、`/fork <entryId>`、`/clone`、`/export`、`/copy`、`/session`、`/clear`、`/abort`、`/help`）→ `{ok:true,command,message?,text?,stats?,session?,path?,size?,removed?,list?}`；错误：不以 `/` 开头 `400 invalid_command_text`、不在 builtin 表 `400 unknown_native_command`、只能在 pi 终端用 `400 unsupported_native_command`（带 `hint`）、参数不对 `400 invalid_command_args`。`/help` 不需要 live 会话，其余复用 `requireLive`。**`POST /prompt` 语义不变**（不拦 slash，路由由客户端负责） |
| POST | `/v1/sessions/:id/lease` | 只续活动时间（重置空闲回收），**绝不 spawn**；回 `{ok,live,status}` |
| POST | `/v1/sessions/:id/auto-compaction` | `{enabled:boolean}` 开关自动压缩 |
| POST | `/v1/sessions/:id/auto-retry` | `{enabled:boolean}` 开关自动重试 |
| POST | `/v1/sessions/:id/steering-mode` | `{mode:"all"\|"one-at-a-time"}` |
| POST | `/v1/sessions/:id/follow-up-mode` | `{mode:"all"\|"one-at-a-time"}` |
| POST | `/v1/sessions/:id/ui/:uiId` | 回答扩展 UI 对话框：`{value}` / `{confirmed}` / `{cancelled:true}`；未知或过期 id 回 `409 unknown_ui_request` |
| GET\|HEAD | `/v1/files?path=/abs/file[&session=<id>][&download=1]` | 下载**两个允许根**内的文件：`PI_HUB_UPLOAD_DIR` 子树（export 分享走这条），或 `session=<id>` 对应会话的 cwd 子树（相对 `path` 按 cwd 解析）。**安全边界**：cwd 根**只对主令牌/设备令牌**开放（与 `/v1/admin` 同口径），cookie（网页会话）带 `session=<id>` 一律 `403 session_files_require_token`，而不带 `session` 的 `PI_HUB_UPLOAD_DIR` 根对 cookie 照旧可用（网页导出/分享不回归）；且无论哪种身份，`CONFIG_DIR`（`token`/`devices.json`…）与 `AGENT_DIR`（`auth.json` 等 provider key）子树**永不外泄**（含符号链接指向），命中即 `403 path_not_allowed`。支持 `Range`（`206` + `content-range`，语法坏/越界 `416` + `bytes */<size>`）与 `HEAD`；回 `accept-ranges: bytes`、`etag: "<size>-<mtimeMs>"`、`last-modified`、`content-disposition`（ASCII 回落 + `filename*=UTF-8''`）。错误：缺 `path` `400`、越界/符号链接逃逸/命中 CONFIG_DIR\|AGENT_DIR `403 path_not_allowed`、cookie 请求 cwd 根 `403 session_files_require_token`、只命中 cwd 而开关关掉 `403 session_files_disabled`、不存在 `404 file_not_found`、目录 `404 not_a_file`；每次成功下载写一行审计日志 `download <path> <size> <ip> <device:ID\|primary\|cookie>`（不打印文件内容） |
| GET | `/v1/files/list?session=<id>\|root=uploads[&dir=<相对>][&limit=200][&includeHidden=1]` | 文件浏览：**只列一层**，`{root,dir,parent,entries:[{name,rel,isDir,size,mtime}],truncated}`；排序目录先 → `mtime` 降序 → 名字升序；默认跳过点文件与 `.git`（`includeHidden=1` 放开点文件，`.git` 永远不列）；`limit` 默认 200 / 上限 500；`..` 或绝对 `dir` → `400 invalid_dir`，越界 → `403 path_not_allowed`。**安全边界同上**：`session=<id>` 需主令牌/设备令牌（cookie → `403 session_files_require_token`），`root=uploads` 对 cookie 可用；`CONFIG_DIR`/`AGENT_DIR` 子树 `403 path_not_allowed` 且**不出现在列举里**（目录自身与指向它的符号链接都会被跳过） |
| GET | `/v1/sessions/:id/state` | `{state, live}`：live 时是子进程快照；**非 live 读会话文件/索引（不 spawn）**，`live:false`，`status:"idle"`、`pid:null` |
| GET | `/v1/subagents?session=<id>` | **本会话的子代理计数**（客户端徽标「N 个（活跃 M）」的唯一真源）：`{session, total, active, states:{running,complete,failed,…,unknown}, degraded:{unversioned}}`。`total` = 本会话直接子代理的 run 数（父会话 `.jsonl` 里 `subagent` toolResult 提到的 runId ∪ 本会话的 `.active-runs` marker，按 `status.json.sessionId` 复核归属——相对路径按 `status.json.cwd` 拼绝对；孙代理不算）；`active` = 其中 marker 还在且未被判死的；`states` = 状态直方图，v3 形状的非终态只有 `pid`+`bootId`+`/proc` 核得上活才报 `running`，否则降级 `unknown`（stale marker / `status.json` 缺失或损坏，一律不 500）。`lifecycleArtifactVersion` **缺失/非数字/其它值**的 run：不解析任何版本相关字段（`pid`/`bootId` 不看，既不判活也不判死），只信跨版本稳定的 `state` 值域 `running|complete|failed|partial|paused|stopped|rejected`；值域外的 `state` 报 `unknown`，这批 run 的条数记在 `degraded.unversioned`（只增字段，客户端可忽略）。**只读、不 spawn、不 listdir run 根、不读 `events.jsonl`**，与 `/v1/sessions/:id/stats` 完全解耦（不塞进 stats、不进 SSE emit 路径）；同 session 1 s 内复用同一快照。缺 `session` → `400 invalid_session`，未知会话 → `404 unknown_session`。**V2 面板**：加 `&agents=1&limit=<n>`（limit 缺省 20、上限 100，非法值 `400 invalid_limit`）额外返回 `agents:[{runId,label,agent,state,toolCount,turnCount,durationMs,startedAt,lastActivityAt,failureReason,alive}]`（排序：活着的在前，同组按最近活动降序；缺字段一律 `null`、不填 0；`failureReason` 只在失败态给一行）与 `truncated`/`source`/`scannedAt`；仍与 V1 同一次快照派生、不额外读盘 |
| GET | `/v1/sessions/:id/stats` | `{stats:{userMessages,assistantMessages,toolCalls,toolResults,totalMessages,tokens,cost,contextUsage,tokensPerSecond,cacheHitRate}}`：live → `get_session_stats`；**非 live 由会话文件消息聚合，`contextUsage:null`（不 spawn）**。`tokensPerSecond` = `tokens.output / 生成耗时秒`（无 assistant `durationMs` → `null`；live 的耗时同样取自会话文件里 assistant 的 `durationMs`），`cacheHitRate` = `cacheRead/(input+cacheRead)` 的 0..1 数字（分母 0 → `null`），两个字段只增不改 |
| GET | `/v1/sessions/:id/entries?since=&limit=N` | live → 追加顺序的原始条目（含压缩前历史与被放弃分支）→ `{entries,leafId,nextSince}`，`since` 传上次的 `nextSince`，游标失效 → `409 {code:"stale_cursor"}`；**非 live → `{entries:[],leafId:null,nextSince:since}`（不 spawn、不 500）** |
| GET | `/v1/commands` | `{commands:[{name,aliases,usage,description,source:"builtin",supported,hint}] + 扩展项}]`：**pi 内置斜杠命令在前**（`source:"builtin"`，`supported:false` 时带中文 `hint`；见 `src/native-commands.mjs` 的 `BUILTIN_COMMANDS`），后面跟原来 `get_commands` 的扩展命令 / prompt 模板 / skill（字段不变；缓存 5 min） |
| GET | `/v1/extensions` | `{extensions:[{path,ok,error?}],extras:[...],source,mode}`：`extensions` 是显式 `-e` 列表（真源 `pi-args.extensionPaths()`；`ok` = 路径存在），`extras` 是除扩展外的启动参数，`mode` ∈ `all`（默认，不传 `--no-extensions`）/ `explicit`（白名单）/ `none`（`PI_HUB_EXTENSIONS=off`） |
| GET | `/v1/plugins` | **主机插件只读清单**：`{host:{agentDir,settingsPackages,extensions,npmPackages,localPackages,counts:{skills,prompts,themes,mcpServers},errors,truncated?},hub:{loaded,extras,source},clientIntegrationPoints}`；每段 ≤200 条；`hub.loaded` ≡ `/v1/extensions.extensions`；不写任何主机配置、不安装/卸载、不 spawn |
| POST | `/v1/sessions/:id/queue/clear` | 清空排队消息 → `{steering,followUp}`（返回被移除的文本） |
| POST | `/v1/sessions/:id/retry/abort` | 中止正在等待的自动重试 → `{ok:true}` |
| POST | `/v1/sessions/:id/export` | 导出 HTML → `{path,size}`；落 `PI_HUB_UPLOAD_DIR/exports/`，忽略客户端给的 `outputPath` |
| GET | `/v1/sessions/:id/thinking` | `{level, levels, model}`（`get_state` + `get_available_thinking_levels`） |
| GET | `/v1/thinking` | 默认档位/可选档位（未开会话时；缓存 5 min） |
| POST | `/v1/sessions/:id/fork` | `{userIndex?\|entryId?}` 分叉或 `{clone:true}` 复制分支；返回新 `session`，同一子进程改挂新 id。hub 自己记一条 fork 血缘（`relation:"fork", source:"hub"`，与 pi 会话头 `parentSession` 去重），并向所有 SSE 客户端广播 `session_added`（`reason:"fork"`） |
| GET | `/v1/workspace?path=/abs/dir` | `{path, exists, isDir}`；加 `&list=1` 额外返回 `{home, entries:[{name,isDir}]}`（只列一级、目录优先、上限 500，移动端路径联想用） |
| DELETE | `/v1/sessions/:id[?delete=1]` | 停进程；`delete=1` 连会话文件一起删。删除前先读 owner 指针：被其它活进程持有 → `409 session_locked` 且文件保留 |
| POST | `/v1/doctor` | 诊断：能否起 pi、模型表能否读到 |
| POST | `/v1/pair/code` | **本机管理**（loopback + 主令牌）：生成 6 位配对码 → `201 {code,expiresAt}`；TTL 5 min、单次消费、同时最多 8 个未消费码（第 9 个 `429 too_many_codes`）、每 IP 10 次/分（`429 rate_limited`） |
| POST | `/v1/pair/claim` | **无鉴权**（每 IP 10 次/分）：`{code, name, platform, token}` → `200 {ok,deviceId,deviceName}`；`token` 由客户端生成（32 B，base64url 43 字符），服务端只存 `tokenSha256`，响应不回显 token；错误：`400 invalid_name/invalid_platform/invalid_token/invalid_code`、`401 invalid_code`、`409 code_used`、`410 code_expired`、`429 code_locked/rate_limited` |
| POST | `/v1/pair/request` | **legacy** 设备配对第一步（**无鉴权**）：`{name, platform, publicKey}`，公钥是 base64 X.509(SPKI) DER 的 EC P-256 → `201 {pairId, code, expiresAt}`；TTL 5 min，每 IP 10 次/分 → `429 rate_limited` |
| GET | `/v1/pair/status?pairId=` | 轮询配对结果（无鉴权）：`{status:"pending"\|"approved"\|"denied"\|"expired", deviceId?, token?, deviceName?}`；token 只交付一次（首取后 60 s 内可重取，之后 `410 pair_token_expired`） |
| GET | `/v1/pair/pending` | **legacy 本机管理**（loopback + 主令牌）：`{pending:[{pairId,code,name,platform,createdAt,expiresAt,status}]}` |
| POST | `/v1/pair/approve` | **legacy 本机管理**：`{code}` → `{id,name,platform,createdAt,lastSeenAt,revoked,fingerprintShort,deviceId,token}`（token 只回这一次） |
| POST | `/v1/pair/deny` | **legacy 本机管理**：`{code}` → `{ok:true}` |
| GET | `/v1/devices` | 主令牌：`{devices:[{id,name,platform,createdAt,lastSeenAt,revoked,fingerprintShort}]}` |
| DELETE | `/v1/devices/:id` | 主令牌：吊销（`:id` 也可传 name）→ `{ok:true, device}`；已吊销再调幂等 |

`listen` 是**真的在监听**的地址（`server.address()`），不是配置里写的那个：systemd unit 的
`Environment=PI_HUB_HOST` 会覆盖 `listen.json`，`pi-hub status` 以这个字段为准纠正展示
（否则会打出一个没人监听的地址，手机照着填必然连不上）。

### 交接服务（`/v1/handoff`，hub-handoff-r1）

为什么存在：hub 固定 `--mode rpc`，会话内没有 TUI，`pi-agent-handoff` 的 `/handoff-new` 在 rpc 下一律
`not-tui` 拒收（2026-12-10 的 `auto_switch handoff` 就是这样静默失败的）。所以「建新会话 + 投 kickoff +
（可选）停旧会话」收成**一次可判定**的调用：逻辑在 `src/handoff.mjs`，路由在 `src/server.mjs`，
契约与实现口径见 `.pi/plans/hub-handoff-r1/PLAN.md` §1（定稿）。

请求字段：`from`（旧会话 id，可选；给了就据此取 cwd 与旧会话状态）、`cwd`（可选，`from` 没给时必须给，
两者都有时 `cwd` 优先）、`brief`（必填，≥40 字符且 ≤32768 字节）、`goal`（可选，一行目标）、
`kind`（`renew`|`auto`，默认 `renew`，只用于回显与审计）、`stopOld`（默认 `false`）。

| 状态 | code | 何时 |
|---|---|---|
| 400 | `brief_too_short` | `brief.trim()` 少于 40 字符 |
| 400 | `brief_too_large` | `brief` 的 UTF-8 字节数超过 32768 |
| 400 | `cwd_missing` | 没有 `from` 也没给 `cwd`；或取到的 `cwd` 不存在（含 `from` 的会话索引里 cwd 为空） |
| 404 | `from_not_found` | `from` 既不在 live registry 也不在会话库索引里 |
| 409 | `old_busy` | `stopOld:false` 且旧会话正在跑（`status` ∈ running/thinking/compacting，或 `isStreaming`/`isCompacting`） |
| 409 | `same_session` | 保留位（`from` 与新会话同 id 这类错用；正常永不触发） |
| 409 | `prompt_rejected` | kickoff 投递被 pi 拒（`message` 里带 pi 的原始 reason） |

边界：**不在旧会话里投任何 prompt**（旧会话可能正在跑）；`stopOld` 只 `abort`（旧会话不 live 就是 no-op，
`abort` 自身的失败不扩散，只体现为 `stoppedOld:false`）；不做跨工作区搬移、不做 brief 归档；
`stoppedOld` 是「真的调了 abort 且它没抛」的如实回显，不是「旧会话已退出」。验收在 `test/handoff.mjs`。

**血缘（`parentId` / `handedOffTo`）**：响应里 `parentId` = 被交接的旧会话 id（`stopOld:false` 时同样回），
`briefHash` = `sha256(brief)` 十六进制（= 幂等键的那一半，插件写进审计可用于对账）。会话行
（`/v1/sessions`、`/v1/sessions/:id`）**只在存在血缘时**加 `parentId` / `handedOffTo`，没有交接过的行
不出现这两个键（行形状对老客户端不变）。血缘落 `~/.config/pi-hub/handoffs.json`（0600、原子写、
坏文件当空表），hub 重启后仍能串起来；它**只记 id 对应关系**，幂等表仍只放内存。
`parentId` 是 **hub 自己的血缘**，不写 pi 会话头的 `parentSession`（CLI 没有这个参数，只有 TUI 的
`newSession({parentSession})` 会写），导出/分享出去的文件里看不到它。

**`abort → idle`**：`stopOld:true` 只调 pi 的 `abort`，旧会话落 `idle`，不会被标成 `lastStatus=error`
（客户端会把红点当成交接失败），hub 也不 kill 子进程。

**窄令牌 `PI_HUB_TOKEN`**：hub spawn `pi` 时 mint 一把并注入子进程 env（`src/session-token.mjs`），
只放行 `GET|POST /v1/handoff` 与 `POST /v1/sessions/:id/{prompt,abort,lease}`，其它 `/v1` 面一律
`403 session_token_forbidden`（含会话列表、设置、登录/配对、文件、导出）。令牌不进 `snapshot()`、
不进任何 API 输出；子进程退出或会话被淘汰即 revoke。attach 的会话不 spawn ⇒ 不 mint，插件读不到
`PI_HUB_TOKEN` 时退回 `~/.config/pi-hub/token`（主令牌）。**这不是安全边界**（同一 uid 读得到主令牌），
用于把会话内插件的误用/泄漏面收窄。

### 文件下载与浏览的边界（`/v1/files`）

服务端**只**暴露两个根（`src/files.mjs`，判定只有一处）：`PI_HUB_UPLOAD_DIR` 子树与会话 cwd 子树
（`session=<id>` 先查会话库、再回落 live registry，所以刚建还没落盘的会话也能浏览）。
两者都在 `realpath` 之后按「等于 root 或以 `root+sep` 开头」判边界，所以 `..` 穿越、符号链接逃逸、
同前缀的兄弟目录（`uploads-evil`）一律 `403 path_not_allowed`；目标不存在回 `404 file_not_found`，
目标是目录回 `404 not_a_file`。**会话 cwd 根 = 设备令牌就能读该会话项目的全部文件**（和 `read` 工具
同权限），不想要这个面就设 `PI_HUB_ALLOW_SESSION_FILES=0`，只留上传目录；每次成功下载都在日志里留
`download <path> <size> <ip> <身份>`。`Range`/`HEAD`/`ETag` 让大文件不必整块进内存；
`/v1/files/list` 只列一层（不递归）、`limit` 上限 500，避免手机端拉一次几十 MB 的 JSON。

两条额外的硬边界（与上面的根判定同层，`src/files.mjs` 一处实现）：

- **会话 cwd 根需 token，cookie 不可用**：`session=<id>` 只接受主令牌或设备令牌（与 `/v1/admin`
  同一个口径），网页 cookie 带 `session` 一律 `403 session_files_require_token`；不带 `session` 的
  `PI_HUB_UPLOAD_DIR` 根对 cookie 照旧可用，所以网页的导出/分享下载不回归。
- **`CONFIG_DIR` / `AGENT_DIR` 永不外泄**：会话 cwd 可以是 `$HOME`，那里就有主令牌
  （`~/.config/pi-hub/token`）、设备台账（`devices.json`）与 provider key（`~/.pi/agent/auth.json`）。
  因此无论哪种身份，`realpath` 命中这两个目录的子树（含符号链接指向）一律 `403 path_not_allowed`，
  `/v1/files/list` 同样拒绝，且这两棵树不会出现在上级目录列表里。两个根取自 `src/config.mjs`
  （`CONFIG_DIR`、`AGENT_DIR`，后者跟 `PI_HUB_AGENT_DIR` / `PI_CODING_AGENT_DIR` / `~/.pi/agent`）。

### `/v1/plugins` 的边界（只读，不安装）

`host.extensions` 描述的是**用户在 `~/.pi/agent/extensions/` 显式声明的条目**，不是「已证明位于 agentDir 内」：
用户把扩展目录做成指向仓库的 symlink 是 pi 的正常用法，所以这类条目允许 realpath 出界，但会带
`realPath` 与 `outsideAgentDir:true`；只解析一跳、不递归、不跟随链中链，`exists:false` 的条目保留并 `ok:false`。
`settingsPackages` / `npmPackages` / `localPackages` 则**严格**限定 realpath 落在 `agentDir` 子树内，出界一律剔除。
所有段只 `stat`/读 `package.json` 元数据，不读扩展/技能文件内容，也不写任何主机配置。

### 只读 GET 不会拉起会话

`GET /v1/sessions/:id/state`、`/stats`、`/entries` 对**非 live** 会话只读会话文件/索引：`/state` 返回
`{state:{...},live:false}`（`pid:null`、`status:"idle"`），`/stats` 由消息里的 `usage` 聚合
（`contextUsage:null`），`/entries` 诚实返回空集 `{entries:[],leafId:null,nextSince:since}`。
这些请求**不会 spawn `pi --mode rpc`、不查 owner 指针、不会占用 `MAX_LIVE` 槽位**。
写接口与 `/events`、`/export`、`/fork` 仍需 live：会话不在内存时会拉起子进程（用完按 `PI_HUB_IDLE_MS` 回收）。
仍在写会话文件的桌面客户端会触发 `409 session_locked`。

### 历史里的用量

`/history` 的每条 assistant 消息带 `usage`（input/output/cacheRead/cacheWrite/totalTokens/cost）、
`model`、`provider`、`durationMs`、`entryId`；live 会话的 `assistant_message` 事件同样带这些字段，
客户端可直接算缓存命中率与平均生成速率。`entryId` 在 live 的 `get_messages` 里可能为 null，
分叉请用 `userIndex`（服务端经 `get_fork_messages` 解析）。

### 历史来源两种形状

`GET /v1/sessions/:id/history`：**优先**读会话文件（live 会话也一样，只要 `sessionFile` 里已有消息），
文件读不到/还没有消息时才退回 RPC `get_messages`，两种来源都规整成同一形状
`{entryId, role, text, thinking, toolCallId, toolCalls:[{id,name,args}], ts}`。

优先文件的原因是 `entryId`：pi 的 `get_messages` 消息**不带 id**，退回 RPC 时 `entryId` 只能是 `null`
（客户端据此隐藏「编辑并发送」、分页退化全量重拉）；文件每行的 `id` 才是 `POST /fork {entryId}` 认的
entryId。`source` 仍只表示会话是 `live` 还是纯文件会话；live 会话的历史取自文件时额外带 `fromFile: true`。

### 历史分页（往上翻阅更早内容）

`?limit=N` 只给**最新** N 条；再往上要带 `?limit=N&before=<本页最旧的 entryId>`，响应多三个字段：
`hasMore`（还有更早的）、`total`（整段历史条数）、`nextBefore`（下一页游标，`hasMore=false` 时为 `null`）。
页边界**对齐到 user 消息**（一轮的起点）：客户端按页独立解析，一页若从 `toolResult` 中间开始，
那半轮的工具输出会变成孤立卡片、上一页的 `toolCalls` 又只有输入没有输出。代价是一页可能略多于 `N`
（单个超长轮次整轮返回），这是有意的。`before` 指向已失效的 entryId（压缩/分叉后）→ `409 stale_history_cursor`，
客户端据此退回 `limit=0` 全量重拉。`limit=0` 仍是全部，老客户端行为不变。`thinking` 是思考正文拼接（无则空串）：历史回放也能展开「过程」里的思考，
`toolCallId`（仅 toolResult 有）让多个工具轮次能把输出并回正确的卡片；旧客户端忽略这两个字段。

### SSE 事件

每帧 `id: <seq>` + `data: <json>`（`seq` 每会话单调递增，环形缓冲 2000 条，重连用 `since` 回放）；每 15 s 一个 `: ping` 注释帧。
连接建立后、回放完缓冲时写两帧边界：注释 `: live` **和** 无 `id:` 的 `data: {"type":"live","since":N}`。
注释行只对自解帧的客户端（安卓）可见，**浏览器 `EventSource` 不交付注释**，所以网页端靠 data 边界帧判断
「它之前的都是回放」；客户端首次订阅（`since=0`）据此丢弃历史回放，只应用边界之后的新事件。
边界帧不占 `seq`、不进环形缓冲，老客户端按未知类型忽略（向后兼容）。

> 网页端**不用** `EventSource` 的内置重连：它会把 URL 里的 `since` 原样重发，而服务端
> `since ?? last-event-id` 里 `since=0` 会赢 ⇒ 每次重连都从头回放（重复渲染）。`web/app.js` 自己管游标：
> 断开后关掉连接、按 `since=lastSeq` 重开，并按 `seq` 单调去重。

| `type` | 关键字段 | 说明 |
|---|---|---|
| `ready` | `session` | 子进程就绪（`get_state` 已返回） |
| `user_message` | `text, ts` | 用户输入回显 |
| `assistant_start` | `ts` | 助手消息开始 |
| `text_delta` | `index, delta` | **流式正文增量**（追加） |
| `thinking_delta` | `index, delta` | 思考增量 |
| `text_end` / `thinking_end` | `index, text` | 该块权威文本（用它替换累计值） |
| `tool_call` | `id, name, args` | 模型发起工具调用 |
| `tool_start` / `tool_end` | `id, name, args/isError, durationMs, preview` | 工具执行生命周期 |
| `assistant_message` | `text, thinking, ts, stopReason` | 一条助手消息的权威全文（覆盖增量） |
| `turn_end` | `usage, durationMs` | 一个 assistant turn 结束（`usage` 真实字段 `input/output/cacheRead/cacheWrite/totalTokens/cost.total`；`durationMs` 是本轮耗时，网页据此算 tok/s） |
| `agent_end` | `willRetry` | 一次底层 run 结束（可能还有重试/压缩） |
| `settled` | `aborted, status` | **本轮真的结束了**（客户端以此解除"生成中"） |
| `status` | `status: running\|thinking\|idle\|compacting` | 状态机 |
| `retry` / `retry_end` | `attempt…` / `success,error` | 自动重试 |
| `compaction_end` | `aborted, tokensBefore` | 压缩结束 |
| `session_renamed` | `name` | 重命名 |
| `session_added` | `session, lineage, parentSessionId, reason:"create"\|"fork"\|"handoff"` | **新会话出现**的全局广播（不带 `id:` 行）：`POST /v1/sessions`、fork/clone 路由、`POST /v1/handoff` 首次 `201` 后发给所有已连接的 SSE 客户端；`session` 与 `/v1/sessions` 的行同形（含 `lineage`），`lineage` 直接是聚合结果（客户端不用回拉），`parentSessionId` = pi 会话头里解析出的父 id（无则 `null`）。旧事件（如 `forked`）保留 |
| `queue` | `steering, followUp` | 排队消息 |
| `tool_progress` | `id,name,args,preview` | 工具执行中的部分输出（`preview` 截断 2000 字符）；按 `id` 用新值**替换**卡片内容 |
| `usage` | `usage` | 流式期间累计用量，**500 ms 节流**；`text_end`/`assistant_message` 时强制补发最后一次 |
| `summarization_retry` | `phase:"scheduled"\|"attempt_start"\|"finished",attempt,maxAttempts,delayMs,error,source,reason` | 压缩/分支摘要重试 |
| `entry_appended` | `entry` | 扩展追加的自定义条目；序列化超 8 KB 时降级 `{type,id,truncated:true}` |
| `extension_error` | `extensionPath,event,error` | 扩展抛错（不阻断对话） |
| `ui_request` | `uiId,method,title,message?,options?,placeholder?,prefill?,timeout?` | 扩展要用户回答（`select`/`confirm`/`input`/`editor`）；用 `POST /v1/sessions/:id/ui/:uiId` 回答。进环形缓冲可回放 |
| `ui_notify` | `uiId,method,title?,message?,level?,notifyType?,statusKey?,statusText?,widgetKey?,widgetLines?,text?` | 扩展的 fire-and-forget 通知（`notify`/`setStatus`/`setWidget`/`setTitle`/`set_editor_text`），无需回答 |
| `heartbeat` | `ts` | **无 `id:` 行**的 data 心跳（每 15 s，与 `: ping` 注释帧并存）；不占 `seq`，可据此做静默判死 |
| `error` | `message` | 会话级错误 |
| `closed` | `reason` | 子进程退出（客户端应重连/重建） |

`tool_start`/`tool_progress` 还会以**补状态帧**形式发送：客户端 `since>0` 重连时，仍在跑的工具会先收到带 `replay:true,elapsedMs` 的同名事件（同样无 `id:` 行、不进环形缓冲），避免重连后工具卡片消失。

客户端渲染建议：`text_delta` 追加即可；收到 `text_end`/`assistant_message` 时用权威文本替换累计值；`settled` 才把气泡从"生成中"切到完成（`agent_end` 之后还可能有重试）。

### 会话血缘（`lineage`）

会话行（`/v1/sessions`、`GET /v1/sessions/:id`）只增 `lineage` 字段：

```json
{ "parentId": "父 id 或 null", "childIds": ["派生出的 id…"], "relation": "fork|handoff|null",
  "source": "pi|hub|null", "at": "ISO 时间或 null", "depth": 1,
  "kind": "auto|renew|tool|null", "goal": "交接目标（无则 omit）" }
```

- 真源两个：hub 自己的 `handoffs.json`（`POST /v1/handoff` 与 fork 路由写，`source:"hub"`，知道 `relation`/`kind`/`goal`）
  与 pi 会话文件头的 `parentSession`（TUI 的 fork/handoff 写父会话文件**绝对路径**，取文件名里 `_<uuid>.jsonl` 的 id，`source:"pi"`）。
- **按边判**（`r6-compat` §6.1）：每一条父边先看 hub 记录、缺了才看会话头；同一行内两者不会同时生效，但混合链（祖边只有 hub、父边只有头）能串起来。
- `kind` 按插件词表原样收 `auto|renew|tool`（`tool` 是工具触发，不压成 `renew`）；`goal` 落盘/输出截断到 200 字，没有时省略 `goal` 键。
- 只有 `parentSession` 时 `relation:"fork"`（pi 原生分不清 fork/handoff，统一按 fork 记）。
- `depth` = 往上数祖先层数（父=1），沿父链最多 20 层防环；没有父会话时 `depth:0`、`relation`/`source` 为 `null`。
- 不用全文件扫描：`parentSession` 只从既有的头部窗口（64 KB，必要时 1 MB）读；血缘聚合是纯函数（`sessionLineage`）。
- `POST /v1/handoff` 的 kickoff 首行是冻结前缀 `【pi:handoff:kickoff】 # <goal>`（插件侧 `【pi:<source>[:<kind>]】` 语法），客户端一条正则即可分类，其后仍是 `[交接] 来自会话 …` 人读头。

## 设备配对（6 位码，默认）

手机不需要抄长期令牌，也不需要私钥/签名：**电脑屏幕上的 6 位码 + 手机自己生成的随机 token** 就完成配对。

### 流程（默认）

1. 电脑：`pi-hub start` 启动时打印 `配对码 123456（5 分钟内有效，一次性）`；码过期/用掉后
   `pi-hub token --pair` 可再生成一个（走本机 loopback + 主令牌，agent 也能调）。
2. 手机（App 设置页）：填服务器地址 + 6 位码 → 点配对。客户端生成
   `token = base64url(SecureRandom(32 B))`（43 字符）并调用：

```bash
curl -s -X POST http://<host>:<port>/v1/pair/claim \
  -H 'content-type: application/json' \
  -d '{"code":"123456","name":"HUAWEI ELS-AN00","platform":"android","token":"<43 字符>"}'
# → 200 {"ok":true,"deviceId":"…","deviceName":"HUAWEI ELS-AN00"}
```

3. 服务端只存 `sha256(token)`（`devices.json`，0600；`source:"code"`，**不写 publicKeyPem**），
   码标记已用并立即作废；响应**不回显 token**。
4. 之后手机只带 `Authorization: Bearer <token>` 访问 —— 默认不要求任何签名头。

失败码：`400 invalid_name/invalid_platform/invalid_token/invalid_code`、`401 invalid_code`（码不存在）、
`409 code_used`（已用，重放同一码）、`410 code_expired`（超过 5 min）、`429 code_locked`（该码失败 5 次）、
`429 rate_limited`（每 IP 10 次/分）。

### 签名是可选的

- 默认（`PI_HUB_REQUIRE_SIGNATURE` 未设）：`x-pi-device` / `x-pi-ts` / `x-pi-nonce` / `x-pi-sig` **全部忽略**，
  设备 token 只做 `sha256` 恒时比较 + 未吊销判定。
- `PI_HUB_REQUIRE_SIGNATURE=1`：设备 token 校验通过后仍必须带齐签名头并验签成功（旧口径），否则 `401 bad_signature`。
- 主令牌与网页 cookie 从来不要求签名。

```bash
PI_HUB_REQUIRE_SIGNATURE=1 pi-hub start    # 回到「每个设备请求都验 ECDSA」的旧行为
```

### 吊销 / 查看（两种配对共用）

```bash
pi-hub token --devices                     # id / name / platform / createdAt / lastSeenAt / 是否吊销 / 待批准
pi-hub token --devices --revoke <id|name>  # id 支持唯一前缀（≥6 字符）
```

`pi-hub token --devices` 优先问运行中的 hub（`GET /v1/devices`），hub 没跑时退回直读 `~/.config/pi-hub/devices.json`；
hub 按 mtime 重载该文件，所以外部手工吊销/改文件同样生效。

## 设备配对（legacy：SSH 一次性批准 + ECDSA 签名）

> 旧版 App 的链路，服务端至少保留一个版本。新装 App 用上面的 6 位码流程。

手机不再需要抄长期令牌：在主机上执行一次 `pi-hub token --pair --approve <code>`（SSH 会话或主机 TTY；无终端的主机侧通道可显式加 `--force`，见下文），
之后手机用「设备令牌 + Android Keystore 私钥签名」访问。SSH 只用于**批准那一次**，不做隧道/端口转发。

### 流程（legacy）

1. 手机端（设置页）发起配对：`POST /v1/pair/request`，公钥来自 AndroidKeyStore 里不可导出的 EC P-256
   （X.509/SPKI DER，base64）。界面显示 6 位码。
2. 主机上批准（二选一）：

```bash
ssh pi-host 'pi-hub token --devices'                  # 列表：待批准 code / pairId 短码 / 设备名 / 平台 / 时间
ssh pi-host 'pi-hub token --pair --approve 123456'    # 批准：生成 deviceId + 32 B 令牌，写 devices.json(0600)
ssh pi-host 'pi-hub token --pair --deny 123456'       # 拒绝
```

   `pi-hub token --devices` 走本机 loopback 管理路由（`/v1/pair/pending|approve|deny`，仅 loopback + 主令牌），
   因为待批准请求只活在 hub 进程内存里。批准动作还要求 `SSH_CONNECTION || SSH_TTY || isatty(0)`：
   在 cron / CI / 裸管道里执行会直接 `exit 1`（提示「必须在 SSH 会话或主机 TTY 里执行」）。令牌只打印一次。

   无终端的主机侧通道（本机 agent、无头会话、裸管道）可以**逐次显式**加 `--force`：

```bash
pi-hub token --pair --approve 123456 --force   # 跳过「有终端」判定，stderr 会打一条注意行
```

   `--force` 只放宽这一条，其余防线不变：本机 loopback 管理路由 + 主令牌 + 6 位码 + 5 min TTL。
   默认仍是严格模式（不带 flag 就拒绝），也不写任何持久配置——想恢复严格，去掉 flag 即可。
3. 手机轮询 `GET /v1/pair/status?pairId=…` 拿到 `deviceId + token`（token 只交付一次，60 s 后 410），之后所有请求带签名。

### 签名协议（服务端与客户端逐字一致）

请求头：

```
authorization: Bearer <deviceToken>
x-pi-device: <deviceId>
x-pi-ts: <epoch millis>
x-pi-nonce: <base64url 16B>
x-pi-sig: <base64(DER ECDSA-SHA256)>
```

签名原文（UTF-8，`\n` 分隔，末尾无换行）：

```
PIHUB1
<METHOD>
<PATH_WITH_QUERY>
<TS>
<NONCE>
<SHA256_HEX(body)>
```

服务端校验顺序：token 命中设备 → 未吊销 → ts 偏差 ≤180 s → nonce 10 min 未用过 → 公钥验签；
失败回 `401 {"error":{"code":"bad_signature"|"stale_timestamp"|"replay"|"device_revoked"}}`。
body 在请求入口一次性 buffer（签名要覆盖 `SHA256(body)`），上限仍是上传 32 MB / JSON 16 MB。

### 存储（legacy 设备条目）

`~/.config/pi-hub/devices.json`（0600，`{version:1,devices:[…]}`）：legacy 条目含
`id/name/platform/publicKeyPem/tokenSha256/fingerprint/createdAt/lastSeenAt/revoked`；
6 位码条目只含 `id/name/platform/tokenSha256/source:"code"/createdAt/lastSeenAt/revoked`。
**只存令牌的 sha256，不存明文**；待批准请求与配对码只在内存。设备请求成功后 `lastSeenAt` 按 ≥60 s 节流更新。

### 安全边界

- legacy 设备令牌离开签名无效（`PI_HUB_REQUIRE_SIGNATURE` 未设时签名不再是必需项，靠的是 token 保密 + TLS/隧道）。
- 重放（legacy 签名模式）：ts ±180 s + nonce 10 min 去重；改 body 会让 `SHA256(body)` 对不上 → `401 bad_signature`。
- 丢手机：`pi-hub token --devices --revoke <id>`；6 位码配对重新配一次即可（服务端只存哈希，旧 token 吊销后立即失效）。
- 主令牌（`~/.config/pi-hub/token`）继续有效且**不需要签名** —— 配对出问题时 curl / CI 仍能进，不会把用户锁在外面。
- 配对码：6 位数字 + 5 min TTL + 单次消费 + 每码失败 5 次锁定 + 每 IP 10 次/分 + 只允许 loopback 生成。

## attach 模式：桌面在写时，手机只读跟随（一个写者）

桌面 `pi` 打开会话 S 时，S 的真正写者是那个 pi 进程；hub 再起一个 `pi --mode rpc --session S` 就是**两个写者**
（pi 不给会话文件加锁，两边各按自己加载时的 leaf 追加 ⇒ 文件长出两条支）。所以 hub 在 spawn 之前先读
**主人指针**（`pi-session-integrity` 的 `<agentDir>/session-integrity/owners/<key>.owner.json`）：

- **有活主人且不是 hub 自己的子进程 → attach 模式**：hub 不起子进程，手机变成**只读跟随**（`GET /v1/sessions/:id`
  的 `session.mode` 是 `"attached"`，`pid` 是桌面那个 pi）。
  判据用 **presence（`mailbox/presence/<pid>.json` 的 `sessionId`）+ `readlink /proc/<pid>/cwd`** 两路；
  **不要**用 `pgrep -fa 'pi --mode rpc.*<id>'`：pi 1.8.0 启动后把 `argv` 改写成单字 `pi`，该 pattern 对桌面与 hub 子进程都恒 0（假读数）。
- **无指针 / 指针已死 / 指针就是 hub 自己** → 正常 spawn（子进程会自己抢指针成为 owner）＝**接管**。
  判活口径：`pid` 在 `/proc` 里 + starttime 一致 + 心跳 `updatedAt` 在 **45 s** 内；
  坏 JSON / 缺 `updatedAt` / 判不出来一律**当没主人**（宁可多起一个 pi，也不静默把会话变成只读）。
- 运维回退开关：**`PI_HUB_ATTACH=off`** 关掉整个 attach 分支（退回「两个写者」的老行为，只在排障时用）。

attach 下**同一个 HTTP/RPC 接口**，行为按读写分两半：

| 请求 | attach 下的行为 |
|---|---|
| `get_state` / `get_messages` / `get_session_stats` / `get_entries` / `get_available_thinking_levels` | 从会话 `.jsonl` 投影（`get_entries` 诚实返回 `{entries:[],leafId:null}`：attach 没有树节点） |
| `POST /prompt` | **`202`** `{mode:"attached", owner:<桌面 pid>, forwarded:true, disposition:"attached"}`：文本投进主人的信箱（`inbox/<ownerPid>/*.json`，`deliverAs:"steer"` = 本轮插话，不等收尾）。`images` 也收：base64 落到 `PI_HUB_UPLOAD_DIR`（与 `/v1/upload` 同目录/0600/命名），正文追加 `[附件] <绝对路径>`（空行隔开），见下面「图片/文件」条 |
| `POST /follow-up` / `POST /steer` | `202` / `200` + `{ok:true, mode:"attached", forwarded:true}`：分别以 `deliverAs:"followUp"` / `"steer"` 投递 |
| 其余写接口（`/model`、`/thinking`、`/name`、`/abort`、`/compact`、`/fork`、`/export`、`queue/clear`…） | **`409 {code:"attached_read_only"}`**：只读跟随不假装能改别人的会话；要在桌面上做，或先关掉桌面那个会话 |

边界（客户端要照它做 UI，别指望更多）：

- **没有 token 流**：attach 只到「完整消息」粒度。tail 每 500 ms 增量读 `.jsonl`（只吃完整行），
  落盘的 assistant 消息以 `assistant_start` + `assistant_message` + `turn_end` 发出，工具调用细节从
  toolCall/toolResult 投影成 `tool_start` / `tool_end`（没有 `tool_progress` 增量）。
- **不发 `user_message`**：手机自己发的消息客户端已有乐观气泡；桌面自己敲的消息靠刷新历史（重拉 `/messages`），
  否则同一句话会出现两个气泡。
- **图片/文件只传地址**（`prompt` / `follow-up` 的 `images`）：信箱是纯文本协议，所以 hub 先把每张 `{data,mimeType}`
  base64 解码落到 `PI_HUB_UPLOAD_DIR`（默认 `~/.cache/pi-hub/uploads`；目录 0700、文件 0600、
  命名 `<ts36>-<rand6>-attachment<ext>`，扩展名按 mimeType 推，认不出就 `.bin`），再把 `[附件] <绝对路径>`
  拼在用户文本之后（空行隔开）投递；桌面那个 pi 用 `read` 工具自己取图（没有二进制通道）。
  坏条目（缺 `data`/`mimeType`、空数据、写盘失败）**降级跳过**：不 500、不 409，返回体里 `skipped` 计数；
  一条都用不了且没有文本时才 `400 empty_message`。上传目录里的文件按 `/v1/upload` 的老规矩自己轮转清理
  （`PI_HUB_UPLOAD_TTL_MS` / `PI_HUB_UPLOAD_MAX_FILES` / `PI_HUB_UPLOAD_MAX_BYTES`，见 `src/prune-files.mjs`），attach 不额外删。
- **本轮结束看“文件尾部消息的语义”，不看静默时长**（2026-12-08 修）：attach 每 500 ms tail，一句话落盘后用
  `user` / `toolResult` / `assistant(toolUse|含 toolCall)` 判“这一轮还在跑”（`status: thinking|running`，绝不早发 `settled`），
  只有尾部是终态 `assistant`（`stopReason` 不是 `toolUse`、也不带 toolCall）才发 `settled`。
  这里原来用“文件静默 1.2 s 就算结束”：上游模型慢、首 token 几十秒不来时，手机端「思考中…」会提前消失、
  会话被判成“已完成”，看起来像 AI 工作中断了。`isStreaming` 与 `get_state` 的同一字段现在也是这个语义
  （“这一轮还没收口”），只有 owner 活着但 30 min 没有收口记录才兜底收口。
- **owner 掉线 ⇒ 自动退出 attach**：轮询复查指针，主人消失/心跳过期就发 `settled` 再 `stop("owner_gone")`；
  下一次写请求自然改走 spawn（= 主线交接）。
- **重启是人工步骤**：改完这些行为不自动重启 hub（`systemctl --user restart pi-hub` 或 `pi-hub restart` 由你自己决定时机）。

> 版本提醒：主人指针由 `pi-session-integrity` 写。**没装它就没有指针**，hub 一律 spawn（attach 不会触发）——
> hub 不预设邻居装了什么。

## 单写者语义（写保护 = owner 指针）

pi 的 SessionManager 没有并发保护（两个进程共写一个会话文件会长出两棵叉树；compaction 的整文件重写会抹掉对方条目）。hub 因此做两件事：

1. **hub 内**：同一 `sessionId` 只允许一个 `LiveSession`；`PI_HUB_MAX_LIVE` 限制总量；空闲回收。
2. **跨进程**：唯一真源是 `pi-session-integrity` 的 **owner 指针**
   （`<agentDir>/session-integrity/owners/<key>.owner.json`，桌面 pi 与 hub 的子 pi 都写它，hub 只读不写）：
   - **spawn 前**：有活主人且不是本进程 / 本会话的子进程 ⇒ `409 session_locked`，**不 spawn**
     （attach 开着时改走只读跟随，见上一节）；
   - **写命令前**（`prompt` / `follow_up` / `steer` / 改模型…）：做同一次判定；只读命令
     （`get_state` / `get_messages` / `get_entries` / `export_html`…）永远不查 —— 手机端轮询不会被桌面挡住；
   - **hub 不持锁、不抢锁、不释放**：没有「回合结束让锁」这回事。回合结束（`agent_settled`）、
     停会话、`rekey` 都不动指针 —— 指针是插件写的「谁在写这份会话」，不是 hub 的租约；
   - `DELETE ?delete=1` 删文件前也做同一次判定：别的活进程正写着 ⇒ `409 session_locked` 且文件保留。

### 诚实边界

- **没有插件 / 没有指针 ⇒ fail-open**：hub 判「无主人」直接 spawn 接管（attach 不触发）。这是刻意的：
  宁可多起一个 pi，也不静默把会话变成只读。
- **两个 hub 同时抢一个新会话**：判据是「子进程里的插件先认领指针」。spawn → 插件写指针这几百毫秒的窗口里
  两边都可能起来，兜底是插件的 follower 语义（后到的那个按只读跟随），**不再有 hub 侧的 mkdir 锁兜底**。
- 判死只有一个方向：只有能证明「主人已消失」（pid 没了 / starttime 不符 / 心跳过期 > 45 s）才接管；
  坏 JSON / 坏指针 / 跨主机一律按「没有主人」处理（fail-open），绝不永久 409。

### 扩展 UI 桥的实测边界

- pi 的对话框是**阻塞**的：扩展 `await ctx.ui.confirm(...)` 期间，pi 不处理后续命令的响应。所以 `POST /prompt` 的命令响应最长等 **5 分钟**（不是默认 30 s），否则客户端还没看到 `ui_request` 就收到 `409 prompt_rejected`。
- **不要在 `session_start` 里 await 对话框**：实测 pi 1.8.0 会直接退出（exit 0），`get_state` 拿不到响应。命令/工具钩子里的对话框正常。
- 超过 `timeout`（或默认 15 min）未回答的 `ui_request` 会从 pending 表移除，之后回答回 `409 unknown_ui_request`；pi 侧按自己的 `timeout` 自行兜底。

### 依赖：两个协议真源（`pi-session-integrity` + `pi-mailbox`）

`package.json` 的 `dependencies` 只有两个纯 JS 包，都是**协议真源**，hub 不复制它们的常量：

- `pi-session-integrity`（owner 指针协议的**真源**）：hub 用 `require("pi-session-integrity/core")` 读它，
  **不复制**任何一条协议常量（key 算法 / 目录名 / TTL / `/proc` 判活）。
- `pi-mailbox`（信箱投递协议的**真源**）：hub 用 `pi-mailbox/contract` 的 `mailboxRoot` / `writeMessage`
  投递 attach 模式下的 `prompt`/`steer`（原子写 + 字段表 + `~` 展开都在插件侧）。

其余全部是 Node 内置模块（CI 的 `A2` 只放行这两个包，多一个就红）；`node_modules` 也只允许这两个包
（本地开发时可以是 symlink）。

**版本声明与锁文件（2026-12-11）**：两条依赖都按实装的插件版本写（`pi-mailbox ^0.10.1` /
`pi-session-integrity ^0.5.6`，0.x 的 caret 只覆盖同一 minor，写旧了会装不到 `contract`/`core` 的新导出），
`package-lock.json` 按 registry 解析后入库（CI `npm install` 走锁文件，钉住 `pi-plugin-kit 0.5.0` 这条间接依赖）。
本机开发对着 `~/pi-plugins` 工作树测契约时 `node_modules` 是 symlink：**不要在这个仓跑 `npm install`**
（会把 symlink 换回 registry 副本，测的就不是工作树了）；需要恢复就重做 `ln -s ../../../pi-plugins/<pkg> node_modules/<pkg>`。

口径都在明面上：`pi-hub status --doctor` 打 `write guard: owner pointer` 与 `session-integrity core: ok`
（解析不到时给一行 WARN，退出码仍 0）；`serve` banner 同一行；
`/v1/health` 里是 `sessionLock: "owner"`（字符串形状保留，老客户端读它不会崩）。

## 限制

- **无 TLS：明文 HTTP = 同网段 RCE**。pi 以当前用户全权限执行模型生成的命令，抓到一次 `Authorization` 头就等于拿到你的 shell；
  默认只监听 `127.0.0.1`（`PI_HUB_HOST` 未设时），**出门必须走 Tailscale / WireGuard**。
- **来源网段闸**：`PI_HUB_ALLOW_CIDRS` 默认只放行回环 + RFC1918 + CGNAT + 链路本地，所以即使按 systemd unit 绑了
  `0.0.0.0`（给 USB 网络共享 / 手机热点 / Tailscale 用），**公网可路由的来源（校园网/宿舍网直连地址）也会被 403 挡在外面**。
  要对外暴露必须显式 `PI_HUB_ALLOW_CIDRS=*`，并自己负责前面有反代/TLS。
- 真要 HTTPS：`tailscale serve --bg http://127.0.0.1:6768`（需先在 tailnet 控制台启用 HTTPS Certificates），
  之后用 `https://<节点名>.<tailnet>.ts.net/` 访问，cookie 才会带 `Secure`、PWA / service worker 才装得稳。
  此时把 unit 改成 `PI_HUB_HOST=127.0.0.1` + `PI_HUB_ALLOW_CIDRS=127.0.0.0/8,::1/128`：Serve 从本机回环转发进来，
  LAN/校园网彻底不再监听（USB 调试用的 `adb reverse tcp:6768 tcp:6768` 也是回环，不受影响）。
- **TLS 但没有 Tailscale**（cloudflared / caddy / 任何反代）：同一套拓扑（hub 只听回环），
  额外把 `PI_HUB_TRUST_FORWARDED_FOR=1` + `PI_HUB_PROXY_CIDRS=127.0.0.1/32` 打开，否则限速器会退化成
  「全客户端共用一个桶」。三条公网可用通道（设备配对 / 一次性码 / 反代可信身份）、两条部署命令与额外风险见
  **[docs/AUTH.md](docs/AUTH.md)「公网模式（Tailscale 不可用时）」**。
- 无推送：手机端要么前台服务保 SSE/轮询，要么另接 ntfy / UnifiedPush。
- 只驱动 pi：没有多 provider adapter；要 claude-code / codex 就在 pi 里配，或换别的后端。
- 图片走 `prompt.images` base64（客户端压到长边 1568px / JPEG 82）；文档走 `/v1/upload` 落盘后在 prompt 里给绝对路径。
- `/v1/sessions/:id/export` 只写 `PI_HUB_UPLOAD_DIR/exports`（目录 0700、文件 0600），不接受客户端给的路径，避免越权写盘。
- `GET /v1/sessions` 的 live 会话若还没写进会话文件，不能再调 `snapshot()`（registry.list 返回的已是快照）—— 2026-12-05 修。
