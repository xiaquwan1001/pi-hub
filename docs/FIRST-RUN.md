# 第一次部署：从易到难挑一条接法

> 这份文档只有一件事：**让一个没配过网络的人，五步之内把手机/浏览器连上 hub。**
> 更细的排障在网页教程 `/tutorial.html`（`pi-hub web --tutorial` 打开，网页版同源；源码在 `packages/web/`），
> 接口契约在 `README.md`。三处顺序一致：同一 WiFi → 热点 → Tailscale → USB → 公网反代/Funnel。

## 0. 先跑起来（所有接法共用）

```bash
npm i -g pi-hub-server@latest   # 或者从源码：git clone 后 npm link
pi-hub status --doctor          # 确认 pi 可执行 + 至少有一个可用模型（models: N available）
pi-hub install                  # 写部署配置 hub.env（0600）+ 打印手工 unit 模板；开机自启按 docs/DEPLOYMENT.md 手工装（T5 冻结：不再代写 unit）
pi-hub start                    # 起 hub，并把 6 位配对码与可用地址打在屏幕上
pi-hub token --pair             # 码过期/用掉后，再要一个 6 位配对码
```

> **pi 必须先能用**：hub 只是 `pi` 的代理。`pi` 装上还不够——先跑一次 `pi` 完成 provider 登录/选模型，
> 否则客户端「新建会话 → 发消息」会失败（hub 本身是健康的）。`pi-hub status --doctor` 的
> `models: ...` 行就是这条判据；`models: 0 available` 只 WARN，不判失败。

第一次 `start` 会打印三段东西，**按顺序读就是答案**：

1. `token: 32 chars (file: ~/.config/pi-hub/token)` —— 本机令牌，`pi-hub token` 随时再查；
2. `配对码 123456（5 分钟内有效，一次性）` —— 给手机薄壳 App 登录页用的 6 位码；
3. 一份**按难度排好**的地址清单：

```
  本机  http://127.0.0.1:6768
  局域网  http://192.168.42.97:6768
  Tailscale  http://100.126.217.90:6768
  还能这样接（从易到难）：
    · USB 数据线（adb reverse，手机不开任何端口）：ssh -L / adb reverse tcp:6768 tcp:6768 …
    · Tailscale Funnel / 反向代理 + HTTPS（给没有 Tailscale 的人用）：tailscale funnel --bg http://127.0.0.1:6768
  完整教程：pi-hub web --tutorial（本机）或 http://127.0.0.1:6768/tutorial.html
```

清单是**实测出来的**，不是猜的：hub 会枚举本机网卡（跳过 `docker0`/`veth` 这类对端根本连不上的虚拟网桥，
单独识别 Tailscale 的 `100.64.0.0/10`），只把真能连的地址列成「可用」；剩下的按难度给一句具体命令
（`src/reach.mjs`，`test/reach.mjs` 钉住）。**手机照着抄这一行就不会填错。**

网页端也有一条同样的引导：还没配对过任何设备时，登录后弹一次「从易到难挑一条接法」，
地址来自 `GET /v1/reach`（同一份探测结果），关掉后不再自动弹。

## 1. 决策表（按容易程度）

| 你的情况 | 用哪节 | 手机/浏览器填 | 要动监听地址吗 | 难度 |
|---|---|---|---|---|
| 只有这台电脑 | ① 本机回环 | `http://127.0.0.1:6768/` | 不用（默认就是回环） | 0 |
| 手机和电脑同一个 WiFi | ② 局域网 | `http://<电脑局域网 IP>:6768/` | `--host 0.0.0.0` | ★ |
| 没有共同 WiFi（手机开热点） | ②b 热点 | `http://<电脑在热点网段的 IP>:6768/` | `--host 0.0.0.0` | ★ |
| 不在同一网络，两台设备都能装 Tailscale | ③ Tailscale | `http://100.x.y.z:6768/` | `--host 0.0.0.0` 或 `--host 100.x.y.z` | ★★ |
| 手机就在手边，不想开任何端口 | ④ USB / SSH | `http://127.0.0.1:6768/`（走转发） | 不用（保持回环） | ★★ |
| 任意网络、任何浏览器都要能开 | ⑤ Funnel / 反代 | `https://<节点名>.<tailnet>.ts.net/` | 不用（反代连回环） | ★★★ |

「难度」不是理论值：`pi-hub start` 打印的顺序、`pi-hub status` 的「手机填」、网页端首次弹窗、
安卓 App 的教程屏，全部使用这张表的顺序。

## 2. ① 本机回环（默认，什么都不用配）

```bash
pi-hub web          # 起（若没在跑）+ 一次性登录码 + 打开浏览器
```

- 判据：浏览器出登录页；`curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:6768/v1/health` 回 `401` = 通的（没带令牌）。
- 常见失败：`EADDRINUSE` —— 已经有一个 hub 在跑，直接用它（`pi-hub status`）。

## 3. ② 局域网（同一 WiFi / 手机热点）

```bash
pi-hub install --host 0.0.0.0 --port 6768   # 长期生效：写 ~/.config/pi-hub/hub.env（0600）
pi-hub restart                             # 不自动调 systemctl；手工装的 unit 请 systemctl --user restart pi-hub
pi-hub token --pair                         # 6 位配对码（地址用 start 打印的那几行）
```

- 判据（在**另一台**设备上执行，别在主机上自测）：

  ```bash
  curl -s -o /dev/null -w '%{http_code}\n' http://192.168.x.x:6768/v1/health    # 期望 401
  ss -ltnp | grep :6768                                                          # 期望 0.0.0.0:6768，不是 127.0.0.1
  ```

- 常见失败，按出现概率：
  1. `ss` 还显示 `127.0.0.1` —— 只改了监听配置没重启（`pi-hub restart`）；
  2. 防火墙拦入站 6768（`sudo ufw allow 6768/tcp` / Windows 防火墙放行 Node）；
  3. 访客 WiFi 或路由器开了 **AP 隔离**：两台设备在各自网段互不可见，换热点试；
  4. 电脑有多个地址（Tailscale + 有线 + 热点）—— 用 `pi-hub start` / `pi-hub status` 列出来的那几行，别用默认路由那条猜。
- 安全：明文 HTTP，同网段可嗅探（抓到一次 `Authorization` ≈ 拿到 shell）。只在自己家网络这样用。

## 4. ③ Tailscale（外网也能连，端口不对公网开）

```bash
tailscale ip -4                              # 100.126.217.90 这种
pi-hub install --host 0.0.0.0 --port 6768    # 或更紧：--host 100.126.217.90
pi-hub restart                              # 手工装的 unit 请 systemctl --user restart pi-hub
```

- 手机装 Tailscale、登录**同一个 tailnet**，地址填 `http://100.x.y.z:6768/`，配对用 6 位码。
- 更省心的一种（hub 继续只听回环，由 Tailscale 提供 HTTPS）：

  ```bash
  tailscale serve --bg http://127.0.0.1:6768
  # 手机上填 https://<节点名>.<tailnet>.ts.net/
  ```

  这条路浏览器 cookie 才拿得到 `Secure`，PWA 也才装得稳。
- 判据：`tailscale status` 两台都在线；`tailscale ping <手机名>` 通；
  Serve 方案再 `tailscale serve status` 看转发目标是 `127.0.0.1:6768`。
- 常见失败：手机地址填了 `127.0.0.1`（那指手机自己）；`tailscale ping` 不通 = 组网问题，不是 hub；
  旧版原生 App（`dev.pi.hub`）能连但新版薄壳（`dev.pi.hub.shell`）连接超时、且服务端访问日志没有对应请求 =
  检查 Tailscale App 的 **App split tunneling**：设为「仅包含指定应用」时须把新版 `dev.pi.hub.shell` 加入（旧版勾选不覆盖新包名），或改为 Exclude 模式。

## 5. ④ USB 数据线 / SSH 隧道（一个端口都不开）

```bash
pi-hub install --host 127.0.0.1 --port 6768
pi-hub start                                  # 后台 detach（systemd unit 手工管理；见 docs/DEPLOYMENT.md）
adb -s <serial> reverse tcp:6768 tcp:6768    # 安卓：手机的 6768 → 电脑的 6768
# 笔记本浏览器用 SSH 转发：ssh -N -L 6768:127.0.0.1:6768 user@host
```

- 手机地址填 `http://127.0.0.1:6768`，配对用 6 位码。断开 USB 转发即失效，重新插上要再 `adb reverse`。
- 判据：`adb reverse --list` 里有 `tcp:6768 tcp:6768`；浏览器在电脑上能开同一个地址。
- 常见失败：`adb devices` 里设备 `unauthorized`（手机上点「允许 USB 调试」）；多设备时漏了 `-s`。

## 6. ⑤ 公网：Tailscale Funnel / 反向代理 + HTTPS

适用：任何网络下都要能开，或者临时给别人用。**硬前提：TLS 在反代终止，hub 只听回环。**

```bash
pi-hub install --host 127.0.0.1 --port 6768
# 写进 hub.env 后重启生效（手工装的 systemd unit：systemctl --user restart pi-hub）：
PI_HUB_TRUST_FORWARDED_FOR=1 PI_HUB_PROXY_CIDRS=127.0.0.1/32 pi-hub restart

# 任选一种反代（都指向 127.0.0.1:6768）
tailscale funnel --bg http://127.0.0.1:6768    # 公网 HTTPS，会同时开 serve；需在 tailnet 控制台启用 Funnel 与 HTTPS 证书
caddy reverse-proxy --from hub.example.com --to 127.0.0.1:6768
cloudflared tunnel --url http://127.0.0.1:6768
```

- 手机/浏览器填 `https://<节点名>.<tailnet>.ts.net/`（Funnel）或自己的 `https://<域名>/`，端口 443 不写。
- **不用手抄这个地址**：hub 现在会自己发现反代入口 —— `tailscale serve status` 里「代理到本端口的那个 https」
  自动算一个候选（Funnel on ⇒ 公网，`serve` ⇒ 只走 tailnet），或显式配置
  `PI_HUB_PUBLIC_URL=https://hub.example.com`（`PI_HUB_PUBLIC_MODE=tailscale` 表示只对内网发布）。
  `pi-hub start` 的地址清单、`pi-hub status`、`pi-hub token --pair` 与 `GET /v1/reach` 都会把它列成
  **可用**地址（客户端「从服务器获取可用地址」一键加进地址表）。发现结果缓存 60 s，命令失败就当没有。
- 配对与一次性码**必须在主机本机**生成：经反代调 `/v1/pair/*`、`/v1/web/otp` 一律 `403 local_only`。
- 强烈建议同时开 TOTP（`pi-hub install --totp`，生成后写进 `hub.env`）；反向代理侧再加一层访问控制（`PI_HUB_TRUST_PROXY=1` + `PI_HUB_PROXY_SECRET`）。
- 判据与失败：
  - `403 ip_not_allowed` —— 来源不在 `PI_HUB_ALLOW_CIDRS`；
  - `429 rate_limited` 且所有人都被限 —— 没开 `PI_HUB_TRUST_FORWARDED_FOR`；
  - cookie 每次都要重登 —— HTTPS 没真正终止（缺 `x-forwarded-proto: https`）；
  - Funnel 报 502 —— `tailscale funnel status` 看转发目标，以及 hub 是否真的在跑。

## 7. ⑥ 公网 IPv6 直连（手机走流量也能连，不占 VPN）

适用：电脑所在的校园网/家宽**有公网 IPv6**，且手机走流量也拿到了 IPv6（国内三大运营商 4G/5G 默认双栈）。
好处：零中继、零元、延迟最低，手机侧不装任何东西，也不占用 Android 唯一的 VPN 槽。
**硬前提（否则等于把自己的 shell 挂上公网）**：先把来源白名单收到运营商前缀，再开双栈监听。

```bash
# 1) 本机有公网 v6 吗（2001:/240e:/2409:/2408: 开头且 scope global 的就是）
ip -6 addr show scope global

# 2) 先收白名单（电信 240e::/20、联通 2409::/16、移动 2408::/16、CERNET 2001:da8::/32）
pi-hub install --host ::    # 双栈：同时听 IPv4 与 IPv6（写进 hub.env）
# 在 ~/.config/pi-hub/hub.env 里加一行（**本机回环必须写进去**，否则 USB 转发配对/本机浏览器/CLI 都会 403）：
#   PI_HUB_ALLOW_CIDRS=127.0.0.0/8,::1/128,240e::/20,2409::/16,2408::/16,2001:da8::/32
pi-hub install --tls-init   # HTTPS（自签 EC P-256，SAN 含本机全部 IP）；也可 --tls-cert/--tls-key 用自有证书
pi-hub install --totp       # 公网入口必备的第二因子
pi-hub restart
```

- 手机填 `http://[<公网 IPv6>]:6768/`（**方括号不能省**；`pi-hub start` 的地址清单会直接打出这一行）。
  开了 TLS 就是 `https://[<公网 IPv6>]:6768/`（`--tls-init` 后地址清单与 `/v1/reach` 自动变 https）。
- 判据：
  - `pi-hub status` 的地址行出现 `http://[2001:…]:6768（手机填 …）`；
  - 手机走流量能打开 `/tutorial.html`（网络层）；
  - 带令牌 `GET /v1/sessions` 回 **200**、不带回 **401**（鉴权层）；
  - 不在白名单的来源回 **`403 ip_not_allowed`** —— 这是**正确行为**，别用 `PI_HUB_ALLOW_CIDRS=*` 图省事。
- 已知限制：
  - `PI_HUB_ALLOW_CIDRS` 一旦写值就是**完全替换**默认集合（默认含回环 + RFC1918 + CGNAT + 链路本地）：
    只写运营商前缀会连本机回环一起取消，`adb reverse` 配对 / 本机浏览器 / CLI 管理路由都会回 `403 ip_not_allowed`；
    hub 启动日志在这种情况下会打 `⚠ PI_HUB_ALLOW_CIDRS 不含本机回环…`。
  - 明文 HTTP（`Authorization` 头在链路上裸奔）——只适合短期验证，长期必须 `--tls-init`（自签 + App 指纹 pinning）
    或 `--tls-cert/--tls-key`（自有证书，App 不用改）。
  - 地址会变：前缀由 RA 下发（本机实测 `valid_lft≈3 天`）、后缀是 EUI-64（跟 MAC 走）；前缀一变就得换地址，长期用要 DDNS。
  - 在校园网对外开端口可能违反 AUP、且会被校内扫描发现，自行确认。

## 8. 配对的三种入口（都对，挑一个）

| 入口 | 命令 | 适合 |
|---|---|---|
| 6 位配对码（默认） | 主机 `pi-hub start`（默认已打码）或 `pi-hub token --pair`；薄壳 Web 登录页输码 | 手机薄壳 App，最常用 |
| 一次性网页码 | `pi-hub web` 打印并直接开浏览器 | 浏览器/PWA |
| 主令牌 | `pi-hub token`，粘到「访问令牌」 | 配对出问题时的回退路径、curl/CI |

## 9. 怎么确认「部署成功」而不是「看着像成功」

1. `pi-hub status` 显示「运行中」，地址与端口对得上；
2. **在要用的那台设备上**打开 `/tutorial.html`（免鉴权静态页）能出教程 = 网络层通了；
3. 打开登录页输令牌/一次性码能进 = 鉴权层通了；
4. 新建一个会话、发一句「只回复两个字：收到」能收到流式输出 = pi 子进程层通了。

三层任一失败，先看它前面那层 —— 顺序反了会浪费很多时间。

## 10. 更新检查

- 服务端：hub 启动时后台查一次（不阻塞、失败静默），有新版在命令收尾行提示一行
  `有新版：pi-hub 0.9.0 → 0.10.0  升级：pi-hub update`。
- 网页端：登录后每 24 h 自动查一次 `/v1/update`，有新版在顶栏下方出一条可关闭的横幅；
  菜单里的「检查更新」随时手动查。
- 安卓端（原生过渡保留/薄壳）：设置页/关于处的手动检查读同一个 `/v1/update`（手机不直连 GitHub）。
- 上游失败（断网/代理坏）一律不提示 —— 新手第一眼最不需要的是「检查更新失败」。
- **更新完想知道改了什么**：`pi-hub update --notes`（本版段 + 有新版时的段；`--since 0.12.0` 只看之后的，
  `--json` 给脚本）。网页横幅「展开改了什么」、手机「关于」页读的是同一份解析结果（安装目录的 `CHANGELOG.md`）。
- **在手机上重启/更新服务端**：设置 → 服务器运维（`/v1/admin/*`，要设备令牌）。
  T5 冻结后：自更新默认**关闭**（要开就 `settings.json` 写 `allowSelfUpdate: true`，或 `PI_HUB_ALLOW_SELF_UPDATE=1`；
  否则 `POST /v1/admin/update` 回 403 并给主机侧命令）；重启只做进程内 reexec，**不再调 `systemctl --user restart`**
  （手工装的 unit 请自己 `systemctl --user restart pi-hub`）；自动更新（boot/idle）默认关。
  从 git 检出跑（不是 `npm -g` 装的）再加 `PI_HUB_UPDATE_CMD="git -C <repo> pull --ff-only"`，
  否则默认的 `npm i -g` 装了也不会被当前 unit 用到。
  重启后的会话续接默认**关闭**（`resumeAfterRestart` 默认 `false`）；要旧行为显式 `settings.resumeAfterRestart: true`
  或 `PI_HUB_RESUME_AFTER_RESTART=1`。即使开启也**不会重发那一轮没答完的 prompt**（只重建 idle 会话 + 一条「继续」提示）。
