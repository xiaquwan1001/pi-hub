# pi-hub

[![CI](https://github.com/xiaquwan1001/pi-hub/actions/workflows/ci.yml/badge.svg)](https://github.com/xiaquwan1001/pi-hub/actions/workflows/ci.yml)

pi 会话的最小自托管后端：**HTTP + SSE**，纯 JS（Node ≥ 22.19 内置模块 + 4 个 npm 依赖；网页 SPA 源码/产物已内置在 `packages/web/`），一个会话一个 `pi --mode rpc` 子进程。
它给手机客户端（Kotlin/Compose，[pi-hub-android](https://github.com/xiaquwan1001/pi-hub-android)）和浏览器当后端，替代 paseo daemon。
手机与桌面 TUI **共用同一批会话文件**（`~/.pi/agent/sessions`）：手机上聊的会话在桌面 `pi --resume` 里能看到，反之亦然。

## 四仓解耦

| 仓 | npm 包 | 是什么 |
|---|---|---|
| [pi-hub](https://github.com/xiaquwan1001/pi-hub)（本仓） | `pi-hub-server` | 服务端 + CLI `pi-hub` |
| [pi-hub-protocol](https://github.com/xiaquwan1001/pi-hub-protocol) | `pi-hub-protocol` | 契约真源 `endpoints.json` + 夹具 + 生成器 |
| ~~pi-hub-web~~（已并入本仓） | —（不再依赖 npm） | 网页 SPA 源码/构建在 `packages/web/`，`packages/web/dist` 随 server 发布；旧仓 [pi-hub-web](https://github.com/xiaquwan1001/pi-hub-web) 只读归档 |
| [pi-hub-android](https://github.com/xiaquwan1001/pi-hub-android) | —（GitHub Release 签名 APK） | 安卓客户端 |

本仓在 `package.json#dependencies` 声明 `pi-hub-protocol`（版本以 `package.json` 为准）；网页 SPA 已并入 `packages/web/`（repo-slim-r1 G1），解耦边界与版本矩阵见 [docs/PROTOCOL-COMPAT.md](docs/PROTOCOL-COMPAT.md)。

## 五分钟快速开始（新手先读这篇）

```bash
npm i -g pi-hub-server@latest
pi-hub install      # 装开机服务与部署配置（Linux/systemd；跳过也行，直接 start）
pi-hub start        # 起 hub，并把 6 位配对码打在屏幕上
```

`start` 打印**按难度排好的地址清单**（枚举本机网卡，跳过 docker0 这类对端连不上的虚拟网桥，单独识别 Tailscale 段）与一次性 6 位配对码
（5 分钟、单次）；网页端在还没配对过设备时弹一次同样的引导（读 `GET /v1/reach`）。完整版在 [docs/FIRST-RUN.md](docs/FIRST-RUN.md)，
网页同源教程是 `pi-hub web --tutorial`。

| 从易到难 | 场景 | 手机/浏览器填 | 动监听地址吗 |
|---|---|---|---|
| ① | 只有这台电脑 | `http://127.0.0.1:6768/` | 不用 |
| ② | 同一 WiFi（或手机热点） | `http://<电脑局域网 IP>:6768/` | `pi-hub install --host 0.0.0.0` |
| ③ | 外网、两端都能装 Tailscale | `http://100.x.y.z:6768/` 或 `https://<节点>.ts.net/` | `--host 0.0.0.0`，或 `tailscale serve`（保持回环） |
| ④ | 手机就在手边、不想开端口 | `http://127.0.0.1:6768/`（`adb reverse` / `ssh -L`） | 不用 |
| ⑤ | 任何浏览器都要能开 | `https://<域名>/`（`tailscale funnel` 或反代） | 不用（反代连回环） |
| ⑥ | 手机走流量/任意 Wi-Fi 也能连，**不占 VPN 槽**（有公网 IPv6） | `http://[<公网 IPv6>]:6768/` | `pi-hub install --host ::` + `PI_HUB_ALLOW_CIDRS`（`docs/FIRST-RUN.md` §7） |

### 公网入口必须开 TLS + TOTP

明文 HTTP 上 `Authorization: Bearer` 在链路上就是裸的，而 pi 以当前用户全权限执行模型生成的命令 —— **上公网前先上证书与二因子**：

```bash
pi-hub install --tls-init      # 自签 EC P-256，SAN 含本机全部 IP/主机名，路径写进 hub.env
pi-hub install --totp          # 二因子（公网入口必备）
pi-hub restart                 # 之后 hub 走 HTTPS（同端口，不混协议）
pi-hub status                  # 地址变 https://…，并多一行 TLS 指纹 sha256
```

- **用自己的证书**（例 Let's Encrypt DNS-01，不用 80/443 入站）：`pi-hub install --tls-cert /path/fullchain.pem --tls-key /path/key.pem`；
  `pi-hub install --tls-off` 回到明文（只在可信网络用）。自签证书对**浏览器**要手动信任；`pi-hub-android` 走证书指纹 pinning
  （`/v1/pair/status` 的 `tlsFingerprint` 与 `pi-hub status` 那行同源）。换证书（`--tls-init --force`）会换指纹，已配对设备要重新配对。
- 公网暴露还要收窄来源网段（`PI_HUB_ALLOW_CIDRS`）；Tailscale 不可用时的两条通道（Cloudflare Tunnel / Caddy）与额外风险见
  [docs/AUTH.md](docs/AUTH.md)「公网模式」。
- 排障与自检：`pi-hub status` 报「未运行」但端口有人时看 `journalctl --user -u pi-hub -n 50` 里 `PI_HUB_TLS_CERT/KEY` 的报错（配一半会拒启）；
  三层自检（顺序反了会浪费时间）：**网络层**（设备上打开 `/tutorial.html`）→ **鉴权层**（登录页能进）→ **pi 层**（新建会话发一句能收到流式输出）。

## 命令（对外 10 条，与 `pi-hub -h` 一致）

`serve` 是给 systemd 用的内部命令（不在 `-h` 里，见「维护者」）；**不加参数 = `status`**（不会再一上来就抢端口起服务）。

| 命令 | 干什么 |
|---|---|
| `status` | 只读状态：进程/单元、地址、live 会话、版本、令牌路径、生效 maxLive、安装位置（末尾一行升级提示） |
| `start` | 起 hub 并确认 `/v1/health`（有 systemd 单元交给 systemd，否则后台 detach）；**打出 6 位配对码** |
| `restart` | 停 → 起 → 等 health，逐步打印每步耗时 |
| `stop` | 停，确认端口不再应答才返回 |
| `web` | 一次性登录码 + 打开浏览器；`--tutorial` 打开本机教程页 |
| `token` | 凭据与设备：无参 = 主令牌、`--pair`、`--devices [--revoke]`、`--web [--revoke]` |
| `update` | 检查/升级（`--check` 只检查、`--notes` 看改了什么，见「升级」） |
| `install` | 装/更新开机服务与部署配置（见「部署与开机自启」） |
| `uninstall` | 关掉开机服务并删单元（`--purge` 才删 `hub.env`） |
| `help` / `version` | `-h/--help [cmd]`、`-v/--version`（version 带安装路径与 node 版本） |

```bash
pi-hub -v                         # 版本号 + 安装路径 + node 版本（不读端口、不碰配置）
pi-hub status                     # 现在在跑吗：地址、systemd 状态、版本、live 会话（只读）；主令牌用 pi-hub token
TOKEN=$(pi-hub token); curl -s -H "authorization: Bearer $TOKEN" http://127.0.0.1:6768/v1/sessions | head -c 400
```

- `start` 默认就把**一次性 6 位配对码**（5 分钟、单次）打在屏幕上；码过期/用掉再 `pi-hub token --pair` 要一个；`token --devices` / `--web` 分别看
  已配对设备与网页会话。`start/restart/stop` 都**以实测为准**（等 `/v1/health` 应答 / 确认端口不再应答，本来没跑也算成功）。
- `restart` / `stop` 在 live 会话 > 0 时会先列出会打断哪些会话并要确认：交互终端问 `继续？[y/N]`；脚本/非交互环境必须加 `--yes`
  （否则退出码 **4**）；`--dry-run` 只打印计划、绝不发信号。`restart` 另接受 `--resume` / `--no-resume`（默认跟随 `settings.json`
  的 `resumeAfterRestart`，**默认开**：只重建 **idle** 会话并投一条「继续」系统提示，不重发被中断的那一轮请求、不跑工具）。
- 监听地址/端口优先级：`--host/--port` > `PI_HUB_HOST/PI_HUB_PORT`（`install` 写进 `hub.env`）> `~/.config/pi-hub/listen.json`（旧版遗留）
  > 默认 `127.0.0.1:6768`。长期生效用 `pi-hub install --host 0.0.0.0 --port 6768` 再 `restart`；显式 `--port/--host` 是**临时实例**
  （一律后台 detach、不碰 systemd 单元，`stop --port N` 只按该端口 pidfile 停）。首次启动生成 `~/.config/pi-hub/token`（0600）。
- 源码仓内自测：`node test/smoke.mjs`（建会话→SSE→prompt→settled）、`node test/cli-serve.mjs`、`node test/lock-per-turn.mjs`（写保护）。
  测试默认经 `test/_isolate.mjs` 指到一次性临时根；`test/lock-and-resume.mjs` 按设计默认 SKIP（要真实会话库时 `PI_HUB_REUSE_REAL=1`）。

## 安装 / 从源码构建

需要 **Node ≥ 22.19**；运行时依赖 4 个纯 JS 包：`pi-hub-protocol` + `pi-mailbox` / `pi-session-integrity` /
`pi-auto-unattended`（缺了会分别退化 attach / 写保护 / 判活，fail-open）；网页 SPA 自带在 `packages/web/dist`（不再依赖 npm `pi-hub-web`）。这些依赖全部声明在 `package.json#dependencies`，
随 `npm i -g pi-hub-server@latest` 自动安装/升级，**无需逐个手动安装**。

```bash
git clone git@github.com:xiaquwan1001/pi-hub.git && cd pi-hub
node bin/pi-hub.mjs status --doctor      # 自检：pi 二进制 / 会话目录 / token / 可见会话数
node bin/pi-hub.mjs install --dry-run    # 看它会写哪几个单元文件（不执行）
node bin/pi-hub.mjs start
```

可以从 npm 装（包名 `pi-hub-server`，CLI 叫 `pi-hub`；`pi-hub-protocol` 会一并装上，网页静态面随包自带 `packages/web/dist`）：

```bash
npm i -g pi-hub-server@latest && pi-hub status --doctor
pi-hub install                  # Linux/systemd：装开机服务；其他平台直接 start
pi-hub start
```

> npm 上的正式名字是 `pi-hub-server`（unscoped 的 `pi-hub` 首发被 npm 相似度策略 403 拒绝；早先的 `@xuqianhui/pi-hub@0.3.1` 已弃用）。
> 推 `v*` tag 时 CI 用 `npm pack` 打 tarball 挂 GitHub Release。

### 前置：`pi` 必须在 PATH；写保护 = owner 指针

- **`pi` 必须在 PATH 里**（`command -v pi`，或已 `npm i -g @earendil-works/pi-coding-agent`）；换二进制用 `PI_HUB_PI_BIN=/path/to/pi`。
  hub 只是 pi 的代理，所以**pi 装上 ≠ 第一句话能成功**：全新机器先手跑一次 `pi` 完成 provider 登录/选模型并说一句话；
  `pi-hub status --doctor` 会 spawn `pi --version`（取不到版本直接**非 0 退出**）与一次模型表探测（末行 `models: N available (…)`，0 只 WARN）。
- **写保护不由 hub 自己实现**：谁在写一份会话由 `pi-session-integrity` 的 **owner 指针**说了算
  （`<agentDir>/session-integrity/owners/<key>.owner.json`）。hub 只**读**它：有活主人 ⇒ `409 session_locked`（attach 开着时改走只读跟随）；
  没有 / 已死 ⇒ spawn 接管。hub **不写指针**，没有自己的锁目录，也没有「回合结束让锁」。
  `pi-hub status --doctor` 与 `serve` banner 打 `write guard: owner pointer`，`/v1/health` 里是 `sessionLock: "owner"`。

## 部署与开机自启（`install` / `uninstall`）

职责判据只有一句：**声明式、无状态、崩溃后可安全重放 → systemd；需要读业务状态、要人确认或有交互 → CLI 或 hub 进程。**
进程守护/崩溃重启/停超时/开机自启/启动环境/日志都归 systemd（每 boot 首次拉起前由 `ExecStartPre=-… update --auto-boot` 检查并安装新版，
同一 boot 只查一次；不加 `pi-hub-update.timer`：放 timer 只会把网络失败变成 journal 噪声）；更新检查与装包归 CLI 与 hub 进程。

### 自动更新（开机 / 首次 start / 空闲时段）

- **开机**：`pi-hub.service` / `pi-hub-front.service` / `pi-hub@.service` 的 `ExecStartPre` 调 `pi-hub update --auto-boot`。
  用 `/proc/sys/kernel/random/boot_id` 去重（同一 boot 只检查一次，失败由 systemd `-` 前缀忽略并继续启动旧版）。
  默认开；`settings.autoUpdate.boot=false` 或 `PI_HUB_AUTO_UPDATE_BOOT=off` 关闭。
- **首次 CLI start**：`pi-hub start` 在 hub 未运行时若发现可安装新版且是交互终端，会问「现在更新再启动？[y/N]」；
  答 y 先装进磁盘再启动新版；拒绝后同一版本不再追问（`update-prompt.json`）；非 TTY / 临时实例（`--port/--host`）不问。
- **空闲时段**：`settings.autoUpdate.idle=true` 时 hub 每分钟判断：每日 `at` 之后、没有活跃/parked 会话且连续空闲 `idleMinutes`
  分钟才自动 `POST /v1/admin/update`（等同点「更新服务端」，装完重启）。当天只触发一次，状态落 `auto-update.json`。
- **配置**：`pi-hub install --auto-update-boot on|off --auto-update-idle on|off --auto-update-at HH:MM --auto-update-idle-minutes N`
  （写进 `settings.json` 的 `autoUpdate`；env 种子 `PI_HUB_AUTO_UPDATE_{BOOT,IDLE,AT,IDLE_MINUTES}`）。
- **web / protocol**：网页 SPA 已并入服务端（`packages/web/dist`），`npm i -g pi-hub-server@latest` 自带；`pi-hub-protocol` 按依赖一并安装/升级，
  更新成功后会打印随附组件读数（`随附组件：…`）。若设了 `PI_HUB_WEB_ROOT` 指向外部 web 目录，服务端不会替换它（更新时会告警提示单独升级）。

```bash
pi-hub install                    # 装/更新单元 + hub.env，然后 daemon-reload → enable --now
pi-hub install --dry-run          # 只把要写的文件全文打出来，不执行任何 systemctl（--print 同义）
pi-hub install --host 0.0.0.0 --port 6768 --max-live 5
pi-hub install --totp             # 生成 TOTP secret 并写进 hub.env（--totp --verify <code> 校验）
pi-hub install --front            # blue/green 前门：装 front + @.service + watchdog，不装单实例 unit
```

落盘三个地方：

- `~/.config/systemd/user/pi-hub.service` —— 进程守护（`ExecStart=<node 绝对路径> <entry> serve`，**不写 `/usr/bin/env pi-hub`**：PATH 上那份可能是
  旧版本；`Restart=on-failure`、`TimeoutStopSec=15`、`After/Wants=network-online.target`）。单元必须显式给 `PATH`（`install` 把
  `%h/.pi/agent/bin` 放最前）：systemd 开机 PATH 不含 pi 的安装目录，缺了重启后报 `spawn pi ENOENT`。
- `~/.config/pi-hub/hub.env`（0600）—— 启动环境（HOST/PORT/IDLE/MAX_LIVE 种子/ALLOW_SELF_UPDATE/TOTP/TLS/PATH/UPLOAD_DIR 等），由单元以
  `EnvironmentFile=-` 引入；`hub.env` 的优先级**高于**旧的 `listen.json`。
- `~/.config/pi-hub/settings.json`（0600）—— 用户级设置 + 部署配置（`install` 把 `hub.env` 里的 `extraSessionDirs` / `updateCommand` / `allowSelfUpdate` 迁进来，已有值不覆盖）。

幂等：写前读旧文件，内容相同打 `SKIP(unchanged)`，不同则覆盖并打印 `WROTE <path>`；**绝不删你自己写的 drop-in**（`pi-hub.service.d/*.conf`
一律不动）。退出码：0 成功 / 1 systemctl 失败 / 2 参数或环境非法。`--front` 额外写 `pi-hub-front.service`、`pi-hub@.service`（两色模板）、
`pi-hub-watchdog.service|.timer` 与 `~/.pi-hub/bluegreen/{blue,green}.env` + `ACTIVE`（已存在不覆盖）；它**不装单实例 `pi-hub.service`**。

**人工步骤 linger**：用户单元默认「登录才开」，要重启后没人登录也自己起来就执行一次（`install` 只提示，不代跑 sudo）：

```bash
sudo loginctl enable-linger $USER   # 人工步骤：不代跑 sudo
pi-hub uninstall            # disable --now pi-hub.service（存在才做）→ 删单元 → daemon-reload
pi-hub uninstall --purge    # 额外删 ~/.config/pi-hub/hub.env 与 update-cache.json
pi-hub uninstall --front    # 前门模式：再删 front / @.service / watchdog 与 ~/.pi-hub/bluegreen/（删前报 ACTIVE）
```

`--purge` 也**不会**删 `token` / `devices.json` / `settings.json` —— 凭据与业务状态不属 systemd 那半边。
`--front` 只删文件、不跑 `systemctl --user enable/start/restart`，跑着的进程要自己停（命令在输出末尾）。

## 升级（`pi-hub update`）/ 自更新 / 前门模式

```bash
pi-hub update --check     # 只打印判据：0=已最新 / 1=有可安装新版 / 2=检查失败（网络）
pi-hub update             # 真升：打印将执行什么 → 执行 → 事后核对 PATH 上生效的是哪一份
pi-hub update --notes     # 只看新版改了什么（--since <ver> 只看之后的）
```

- **两个版本源别混**：可安装版本 = **npm registry**（`pi-hub-server/latest`，这才是 `npm i -g` 能拿到什么）；发布版本 = **GitHub releases**（只负责
  notes 与「发布链告警」：GitHub 有 release 而 npm 没发 → 告警说的是**发布链断了**）。
- 显式 `update` 不吃热缓存（每次现查一次 registry）；1 h 的 `update-cache.json` 只给后台提示条与 `serve` 启动公告用。网络失败时回退旧缓存并明说
  「用的是 x 分钟前的缓存」，不会把「查不到」当成「已是最新」。非 TTY 且没 `--yes` ⇒ 只打印命令并 exit 1。升级后默认询问要不要 `pi-hub restart`
  （`--no-restart` 跳过）；从 git 检出跑的部署用 `PI_HUB_UPDATE_CMD` 覆盖默认的 `npm i -g`。
- **自更新**（手机端「更新服务端」）：`POST /v1/admin/update`，默认开，`settings.allowSelfUpdate=false` 或 `PI_HUB_ALLOW_SELF_UPDATE=0`
  关掉（403 并给出主机侧命令）；日志 `CONFIG_DIR/update.log`，2 min 硬超时。服务端自动更新（开机 / 首次 start / 空闲时段）复用
  同一条安装链路，`web` 与 `protocol` 作为服务端 npm 依赖随同更新并在成功后打印版本。
- **前门（blue/green）模式不要用 `pi-hub restart` 升级**：用 `pi-hub update --yes --no-restart` + `pi-hub/scripts/hotupdate/switch.sh`
  （`--dry-run` / `--status`）：起空闲色 → 断言 `version == package.json` → 翻 `ACTIVE` → 排空 → 停旧色。翻转只影响新连接（在途 SSE 不断）；
  已知限制：旧色停下时它拉起的 pi 子会话会被一起终止 —— v1 语义是「在途流不断 + 客户端无感重连 + replay 补帧」，不是「会话不断」。
- 重启续接协议（`/v1/health` 新字段、二次确认、退出码、`interrupted.json` / `restart-intent.json`）见 [docs/OPS-PROTOCOL.md](docs/OPS-PROTOCOL.md)。

## 鉴权：四种入口

| 入口 | 谁用 | 怎么开 | 要点 |
|---|---|---|---|
| **M1** 主令牌 Bearer | curl / CI / 桌面脚本 | `pi-hub token` | 兜底根凭据，永远可用，从不要求签名 |
| **M2** 6 位码配对 + 设备 token | **手机 App（默认）** | `pi-hub start`（默认已打码）或 `pi-hub token --pair` | 手机自己生成 32 B token，服务端只存 `sha256`；默认只带 `Authorization: Bearer` |
| **M2-legacy** 设备令牌 + ECDSA 签名 | 旧版 App（保留一个版本） | `pi-hub token --pair --approve <code>` | 私钥在 Android Keystore；默认已不要求签名，`PI_HUB_REQUIRE_SIGNATURE=1` 才强制 |
| **M3** 网页会话 cookie | 浏览器（本机/手机） | `POST /v1/web/login` | HttpOnly + SameSite=Strict + CSRF；默认 30 天（`PI_HUB_WEB_TTL_MS`） |
| **M4** 一次性登录码 | 浏览器、临时设备 | `pi-hub web` | 8 位 Crockford base32、2 min、单次；主机 TTY 生成 |

加分项：**M5** TOTP 二因子（`PI_HUB_TOTP_SECRET` + `pi-hub install --totp`）、**M6** 反向代理可信身份（Tailscale Serve / Cloudflare Access，
`PI_HUB_TRUST_PROXY=1` + shared secret）。完整选型指南、失败码表、吊销/轮换、legacy 签名协议
（`PIHUB1\n<METHOD>\n<PATH>\n<TS>\n<NONCE>\n<SHA256(body)>`）与威胁边界见 **[docs/AUTH.md](docs/AUTH.md)**。

命令行：`pi-hub web --no-open` 只打印 `http://<host>:<port>/#code=XXXX-XXXX`（码 2 min 有效、不打印令牌）；`pi-hub token --web` 看网页会话、`--revoke <id|all>` 吊销。
`pi-hub web --no-open --ttl 30m` 的 `--ttl` 是**兑换出的浏览器会话有效期**（60s..90d，缺省跟 `PI_HUB_WEB_TTL_MS`），**不是一次性码的有效期**（码固定 2 min）。

## 网页界面

hub 同源哑托管内置的网页 SPA（原生 ES module、无框架、无 CDN；源码与构建在 `packages/web/`）：

```bash
pi-hub web                       # 确保回环 hub 在跑 + 一次性码 + 开浏览器：http://127.0.0.1:6768/#code=XXXX-XXXX
pi-hub web --no-open             # 只打印链接（远程/无桌面环境）
pi-hub start                     # 同网段手机直接开 http://<主机地址>:6768/
```

- 语言三档 `follow`（跟随系统）/ `zh-CN` / `en`，默认 `follow`；持久化 `localStorage["pihub.locale"]`；服务端错误按 `error.<code>` 本地化；`tutorial.html` 与 manifest 同样本地化；日期/数字走 `locale-format.js`（与安卓 `LocaleFormat.kt` 同口径）。
- 登录：页面粘贴主令牌（`pi-hub token`），成功后浏览器拿到 `HttpOnly; SameSite=Strict` 的 `pihub_session` cookie（内存只存 `sha256(session)`，
  hub 重启 = 重新登录，令牌本身不进 localStorage）。非 GET 必须带 `x-pi-csrf`（`GET /v1/web/csrf` 下发），不匹配回 `403 {code:"csrf"}`；
  cookie 与 bearer 同时存在时 bearer 优先。PWA：菜单「添加到主屏幕」（`manifest.webmanifest` + `/sw.js`，只缓存静态壳）。
- 静态面：白名单路由 + `realpath` 出界即 404，`ETag`/`304`，HTML/JS 带 `content-security-policy`；web root 解析顺序 `PI_HUB_WEB_ROOT` > `<server>/packages/web/dist` > `<server>/packages/web`（源码 dev 兜底）。外置反代 / 纯 API（`PI_HUB_WEB=off`）见 [docs/WEB-SURFACE.md](docs/WEB-SURFACE.md)。`http://` 下 cookie 没有 `Secure` 也是同网段可嗅探的，出门请走 Tailscale/WireGuard。

## 更新检查（`GET /v1/update`）与服务端运维（`/v1/admin/*`）

`GET /v1/update` 是客户端的**唯一更新源**（手机不直连 GitHub）：回 `{checkedAt, source, error, server:{current,latest,url,notes,newer}, android:{…}}`。
缓存 1 h；上游失败仍回 **200**（原因写进 `error`、`latest` 为 `null`，绝不 500）；`?android=<版本>` 回填 `android.current`。「改了什么」来自
**安装目录里的 `CHANGELOG.md`**（离线可用，不是 GitHub），`items` 清洗后纯文本（单条 ≤300 字、最多 12 条）。CLI：`pi-hub update --notes [--since <ver>]` / `--json`。

`/v1/admin/*` 给手机 App 的「服务器运维」卡用（**不接受网页 cookie**，网页只读展示；鉴权 = 主令牌或设备令牌）：

| 路由 | 说明 |
|---|---|
| `GET /v1/admin/status` | 版本 / 运行时长 / 重启模式（`systemd` / `reexec`）/ `canUpdate` / live 会话 / `updateMethod` |
| `POST /v1/admin/restart` | `{"confirm":"restart"}` → 202 `{restartId, mode, etaMs, resume}`；live 会话写进 `interrupted.json` 再退出 |
| `GET /v1/admin/restart/:id` | `{state, mode, resume, resumed, skipped}`；新进程监听成功后 `ready` |
| `POST /v1/admin/update` | `{"confirm":"update"}` → 后台跑 `updateCommand`（10 min 超时），`restart:true` 走同一条重启路径 |
| `GET /v1/admin/update/:id` | `{state: running\|ok\|failed, exitCode, error, logTail}` |
| `POST /v1/admin/settings` | `{"resumeAfterRestart":bool}` → `settings.json` |

重启/更新**互斥**且都要 `confirm` 字面量（写错 400 `invalid_confirm`，并发 409 `busy`）。重启实现自动判定：`PI_HUB_NO_SYSTEMD=1` 一律 reexec；
有 `INVOCATION_ID` 也只算「可能」，还要 `systemctl --user show <unit> -p MainPID,…` 确认 unit `active` 且 MainPID 是当前进程，否则回退 reexec
（**绝不调用 `pi-hub restart` CLI**）。`/v1/health` 增 `startedAt` / `restartId` / `interrupted`。

## settings.json（用户级设置 + 部署配置）

`~/.config/pi-hub/settings.json`（0600，目录 0700）**优先级高于环境变量**，每次打开会话时现读（改完立即生效、不用重启 hub）。

| 键 | 含义 | env 兼容 |
|---|---|---|
| `maxLive` | 同时存活会话上限（`0` = 不限；到上限先淘汰最久空闲的，淘汰不动回 `429 too_many_live`） | `PI_HUB_MAX_LIVE`（部署种子） |
| `extraSessionDirs` | 额外会话库根（数组；`~` 展开、绝对路径、自动去重），**取并集**、运行时现读 | `PI_HUB_EXTRA_SESSION_DIRS` |
| `updateCommand` | 手机端「更新服务端」实际执行的命令（默认 `npm i -g pi-hub-server@latest`） | `PI_HUB_UPDATE_CMD` |
| `allowSelfUpdate` | 是否允许 `POST /v1/admin/update`（默认 `true`） | `PI_HUB_ALLOW_SELF_UPDATE` |
| `resumeAfterRestart` | 重启后是否重建中断的 idle 会话（默认 `true`） | `PI_HUB_RESUME_AFTER_RESTART` |
| `autoUpdate` | 自动更新：`{boot:true, idle:false, at:"03:00", idleMinutes:10}`（见「升级」节的自动更新） | `PI_HUB_AUTO_UPDATE_{BOOT,IDLE,AT,IDLE_MINUTES}` |

优先级：**settings > env > 默认**；`install` 会把 `hub.env` 里的部署项迁进 settings（已有值不覆盖），`pi-hub status [--doctor]` 逐项打配置来源
（`from settings` / `from env` / `默认`）。对应 API（cookie 也能写，非 GET 强制 `x-pi-csrf`；不能重启也不能删数据）：

```text
GET  /v1/settings   → { settings:{maxLive}, effective:{value,source}, limits:{min:0,max:1000000}, live:{count,cap}, file, error }
POST /v1/settings   {"maxLive": 8}   # 也可以 null = 删除这一项
```

`install --max-live N` 改的是**部署种子**（`hub.env`），`settings.json` 仍压它一头（`--max-live reset` 删回种子）。坏 JSON / 非法字段不会被静默覆盖
（`status` 带 WARN，`POST` 回 400）。网页「设置」与手机 App「服务器运维」读同一份数据。

## 环境变量（关键项）

完整默认与说明看 `src/config.mjs`；这里只列日常会动的：

| 变量 | 默认 | 说明 |
|---|---|---|
| `PI_HUB_HOST` / `PI_HUB_PORT`（`--host` / `--port`） | `127.0.0.1` / `6768` | 监听地址与端口（flag > env > 保存的地址 > 默认；长期生效用 `pi-hub install --host/--port`） |
| `PI_HUB_ALLOW_CIDRS` | 回环 + RFC1918 + CGNAT + 链路本地 | **入站来源网段白名单（先于鉴权）**：公网可路由来源回 `403 ip_not_allowed`；`*` = 不限，空串 = 全拒 |
| `PI_HUB_TOTP_SECRET` | 空（不启用） | base32 TOTP secret；设了则登录与一次性码兑换都要带 `totp`（`install --totp` 生成） |
| `PI_HUB_TLS_CERT` / `PI_HUB_TLS_KEY` | 空 | 证书与私钥路径（`install --tls-init/--tls-cert` 写进 hub.env；配一半拒绝启动） |
| `PI_HUB_TRUST_PROXY` / `PI_HUB_PROXY_SECRET` / `PI_HUB_PROXY_CIDRS` / `PI_HUB_PROXY_USER_HEADER` | off / 空 / 仅 loopback / `x-pi-proxy-user` | 反向代理可信身份（M6），见 [docs/AUTH.md](docs/AUTH.md) |
| `PI_HUB_TRUST_FORWARDED_FOR` | off | 反代后面置 `1`：对端在 `PI_HUB_PROXY_CIDRS` 内时用 `x-forwarded-for` **最右一跳**当限速/审计 IP |
| `PI_HUB_MAX_LIVE` / `PI_HUB_IDLE_MS` | `0`（不限） / `600000` | 存活会话上限的部署种子（每个 pi 子进程 RSS ~200–300 MB；`settings.maxLive` 优先）/ 空闲多久杀子进程（会话文件保留） |
| `PI_HUB_PI_BIN` | `pi` | pi 可执行文件 |
| `PI_HUB_EXTENSIONS` | 空 = 允许 pi 发现的全部扩展 | `off`/`none` = `--no-extensions`；冒号分隔路径 = 显式 `-e` 白名单（真源 `src/pi-args.mjs`） |
| `PI_HUB_ATTACH` | on | `off` = 关掉 attach 模式（退回「两个写者」，只排障用） |
| `PI_HUB_REQUIRE_SIGNATURE` | off | `1` = 设备请求仍强制 ECDSA 签名（旧口径；默认只验设备 token 的 `sha256`） |
| `PI_HUB_ALLOW_SELF_UPDATE` / `PI_HUB_RESUME_AFTER_RESTART` | 开 / 开 | `0` = 关自更新 / 不重建中断会话（对应 `settings.*` 优先） |
| `PI_HUB_CONFIG_DIR` | `~/.config/pi-hub` | 配置根（`token` / `devices.json` / `settings.json` / pidfile / `hub.env`）；多实例与测试隔离靠它 |
| `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR` | `~/.pi/agent` / `<AGENT_DIR>/sessions` | pi 的 agent 根与会话库根（owner 指针、扩展发现、只读扫描都从这派生） |
| `PI_HUB_EXTRA_SESSION_DIRS` | 空（冒号分隔） | 额外会话库根；推荐写 `settings.extraSessionDirs`（两者取并集） |
| `PI_HUB_UPLOAD_DIR` | `~/.cache/pi-hub/uploads` | 附件落盘目录与 `GET /v1/files` 默认允许根（`install` 写进 hub.env，pi 子进程继承）；`PI_HUB_ALLOW_SESSION_FILES=0` 只留上传目录（403 `session_files_disabled`） |
| `PI_HUB_NO_AUTH` / `PI_HUB_NO_SYSTEMD` | off | `NO_AUTH=1` 关认证（只本机调试）；`NO_SYSTEMD=1` 强制 detached + reexec 路线（容器/无 systemd） |
| `PI_HUB_ACCESS_LOG` / `PI_HUB_LOG_MAX_BYTES` / `PI_HUB_UPLOAD_{TTL_MS,MAX_FILES,MAX_BYTES}` | off / `0` / `0` | 访问日志、`hub.log` 轮转（`hub.log.1`）、`uploads/` 回收（`0` = 不限）；`PI_HUB_PAIR_MAX_PENDING`（`32`）限待批准配对表 |
| `PI_HUB_TOKEN`（**只注入子进程**） | 每次 spawn 新生成 | 会话内插件的窄令牌：只放行 `GET\|POST /v1/handoff` 与 `POST /v1/sessions/:id/{prompt,abort,lease}`，其它 403 `session_token_forbidden`；**不是** hub 的配置项 |

## 设备配对（6 位码，默认）

手机不需要抄长期令牌，也不需要私钥/签名：**电脑屏幕上的 6 位码 + 手机自己生成的随机 token** 就完成配对。

1. 电脑：`pi-hub start` 打印 `配对码 123456（5 分钟内有效，一次性）`；码过期/用掉后 `pi-hub token --pair` 再生成一个（走本机 loopback + 主令牌，agent 也能调）。
2. 手机（App 设置页）：填服务器地址 + 6 位码 → 配对。客户端生成 `token = base64url(SecureRandom(32 B))`（43 字符）：

```bash
curl -s -X POST http://<host>:<port>/v1/pair/claim -H 'content-type: application/json' \
  -d '{"code":"123456","name":"HUAWEI ELS-AN00","platform":"android","token":"<43 字符>"}'
# → 200 {"ok":true,"deviceId":"…","deviceName":"HUAWEI ELS-AN00"}
```

3. 服务端只存 `sha256(token)`（`devices.json`，0600；`source:"code"`，不写 publicKeyPem），码标记已用并立即作废；响应**不回显 token**。
   之后手机只带 `Authorization: Bearer <token>` 访问 —— 默认不要求任何签名头。失败码：`400 invalid_name/invalid_platform/invalid_token/invalid_code`、
   `401 invalid_code`、`409 code_used`、`410 code_expired`（超过 5 min）、`429 code_locked`（失败 5 次锁定）、`429 rate_limited`（每 IP 10 次/分）。
4. 查看/吊销：`pi-hub token --devices`（hub 没跑时退回直读 `devices.json`，hub 按 mtime 重载）、`pi-hub token --devices --revoke <id|name>`。
   legacy（SSH 一次性批准 `pi-hub token --pair --approve <code>` + Android Keystore 私钥的 ECDSA 签名）与签名协议逐字口径见 [docs/AUTH.md](docs/AUTH.md)。

## 插件 / attach / 单写者（各一段，细节见 docs）

- **插件加载**：hub 拉 `pi --mode rpc` 的默认口径是**允许加载插件**（不传 `--no-extensions`），手机上触发的会话因此能用扩展注册的 slash
  命令/工具，`GET /v1/extensions` 报 `mode:"all"`。`PI_HUB_EXTENSIONS=off` 回退 `--no-extensions`，冒号分隔路径 = 显式 `-e` 白名单；默认模式仍会把
  `better-custom-provider` 作为显式 `-e` 补上（缺了 `--model custom.ustc-pool/*` 报 `Model not found`）。插件真源（`pi-session-integrity` /
  `pi-mailbox` / `pi-auto-unattended`）与桥接面清单见 **[docs/PLUGIN-BRIDGE.md](docs/PLUGIN-BRIDGE.md)**；扩展 UI 桥（对话框阻塞，
  `POST /prompt` 命令响应最长等 5 分钟、`ui_request` 超时）见 [docs/PROTOCOL.md](docs/PROTOCOL.md)。
- **attach 模式**：桌面 `pi` 打开会话 S 时 S 的真正写者是那个 pi 进程，hub 再起一个就是**两个写者**。所以 spawn 前先读 **owner 指针**：
  有活主人且不是 hub 自己 → **attach**（不起子进程，手机只读跟随，`session.mode:"attached"`、`pid` 是桌面那个 pi）；无指针 / 指针已死 /
  指针是 hub 自己 → 正常 spawn 接管。attach 下读接口从 `.jsonl` 投影，`POST /prompt` 回 `202 {mode:"attached", forwarded:true}`（文本投进
  主人信箱，`deliverAs:"steer"`），其余写接口回 `409 attached_read_only`。边界：没有 token 流（只到完整消息粒度，tail 每 500 ms 读 `.jsonl`）；
  `images` 先落盘成 `[附件] <绝对路径>` 再投递；owner 掉线 ⇒ 自动退出 attach。
- **单写者语义**：pi 的 SessionManager 没有并发保护，所以 hub 做两件事 —— hub 内同一 `sessionId` 只允许一个 `LiveSession`（`PI_HUB_MAX_LIVE`
  限总量、空闲回收）；跨进程以 `pi-session-integrity` 的 **owner 指针**为唯一真源。spawn 前与写命令前做同一次判定：有活主人 ⇒ `409 session_locked`
  且不 spawn；只读命令（`get_state`/`get_messages`/`export_html`…）永远不查（手机轮询不会被桌面挡住）；**hub 不持锁、不抢锁、不释放**，没有
  「回合结束让锁」。判活 = `pid` 在 `/proc` + starttime 一致 + 心跳 `updatedAt` 45 s 内；没有插件/没有指针/坏 JSON ⇒ fail-open（宁可多起一个 pi）。

## 维护者：内部命令（`serve`）

`serve` 接受、能跑，但**不出现在 `-h` 里、也没有 `--help` 文案**（stderr 前加一行「internal：日常请用 pi-hub start」）。它被 `pi-hub.service` 的
`ExecStart`、`start/restart` 的 detach 分支、`web` 的后台拉起使用，是前台真身。监听配置只在监听**成功之后**才落盘；端口被占时报一句人话（认出占用者
是不是另一个 pi-hub，不是就给查进程命令与换端口办法）。detached 模式写 `~/.config/pi-hub/hub-<port>.json`（0600，pid/pidStart/port/host）与 `hub.log`。

## 限制

- **无 TLS：明文 HTTP = 同网段 RCE**。pi 以当前用户全权限执行模型生成的命令，抓到一次 `Authorization` 头就等于拿到你的 shell；默认只监听 `127.0.0.1`，**出门必须走 Tailscale / WireGuard，或自签/自有证书 + TOTP**（见「公网入口必须开 TLS + TOTP」）。
- **来源网段闸**：`PI_HUB_ALLOW_CIDRS` 默认只放行回环 + RFC1918 + CGNAT + 链路本地，即使绑了 `0.0.0.0`，公网可路由来源也被 403 挡住；要对外暴露必须显式放开并自己负责前面有反代/TLS。
- 真要 HTTPS：`tailscale serve --bg http://127.0.0.1:6768`（tailnet 先启用 HTTPS Certificates）后访问 `https://<节点名>.<tailnet>.ts.net/`；
  此时把 hub 改回 `PI_HUB_HOST=127.0.0.1` + `PI_HUB_ALLOW_CIDRS=127.0.0.0/8,::1/128`（Serve 从回环转发，LAN/校园网彻底不监听，`adb reverse`
  也是回环不受影响）。没用 Tailscale 的反代另需 `PI_HUB_TRUST_FORWARDED_FOR=1` + `PI_HUB_PROXY_CIDRS=127.0.0.1/32`，见 [docs/AUTH.md](docs/AUTH.md)。
- 无推送：手机端要么前台服务保 SSE/轮询，要么另接 ntfy / UnifiedPush。只驱动 pi：没有多 provider adapter，要 claude-code / codex 就在 pi 里配。
  图片走 `prompt.images` base64（客户端压到长边 1568px / JPEG 82）；文档走 `/v1/upload` 落盘后在 prompt 里给绝对路径；`/v1/sessions/:id/export`
  只写 `PI_HUB_UPLOAD_DIR/exports`（目录 0700、文件 0600），不接受客户端给的路径。
- 协议真源是 `pi-hub-protocol` 的 `endpoints.json`（当前 **93 个端点、40 个 SSE 事件、147 个错误码**，计数以该文件为准；`protocolVersion` 当前 1，
  `GET /v1/health` 回给客户端）。端点表、SSE 事件表、错误码与版本/弃用策略见 [docs/PROTOCOL.md](docs/PROTOCOL.md)；改端点时同一轮改 `src/` 路由、
  契约与 PROTOCOL.md，`node scripts/check-protocol.mjs --strict` 与 `node scripts/check-compat.mjs`（C1..C10）核矩阵。
- Windows：纯 Node 直接可用（无 systemd → `start` 走 detached 模式；`pi` 是 `pi.cmd`，由 `src/pi-spawn.mjs` 走 `cmd.exe` 并逐参数加引号；没有 `/proc`
  时判活降级为 pid 存活检测，方向永远 fail-open）。`systemd/*` 只对 Linux 有意义。

## 许可

MIT，见 [LICENSE](LICENSE)。
