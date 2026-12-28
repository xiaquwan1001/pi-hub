// help-text.mjs —— `pi-hub -h/--help` 的全部文案（纯数据，无 import、无副作用）。
//
// 为什么单独一个模块：帮助文案有几百行，塞回 bin/pi-hub.mjs 会把 argv 归一挤散；
// 而且它是「命令与 flag 的对外口径」，改 flag 时必须在同一条 commit 里改这里（gate 断言 COMMAND_NAMES）。
// 占位符 __VERSION__ 由 generalHelp() 用 package.json 的版本替换（不做模板插值，避免与文案里的 $ 冲突）。
//
// 命令面（PLAN §2 契约 A）：对外 10 条 status / start / restart / stop / web / token / update /
// install / uninstall + -h/-v。旧名（auth / pair / pair-code / devices / doctor / listen / settings /
// sessions / web-sessions / totp / tutorial / changelog / web-login / server / service）已全部并入
// 这几条，帮助里不再出现它们；internal 的 serve 只在 README「维护者」段说明。

/** 通用帮助（`pi-hub -h` / `pi-hub --help`）。顺序与 bin 的命令表一致。 */
const GENERAL = `pi-hub __VERSION__ — 用手机/浏览器遥控本机 pi 的 HTTP + SSE hub

用法
  pi-hub -v | --version    版本 + 安装路径 + node 版本（本机可能有多个 node 前缀）
  pi-hub -h | --help       这份说明（pi-hub --help <command> 看单条命令）
  pi-hub <command> [options]

命令
  status         现在在跑吗：地址/端口、systemd 状态（只读探测）、版本、live 会话、生效上限（只读）
  start          起 hub（后台 detach；已手工装 systemd unit 时请自己 systemctl --user start），并打印 6 位配对码
  restart        重启：停 → 起 → 等到 /v1/health 应答，每步耗时都打出来（不自动动 systemd unit）
  stop           停 hub（确认端口不再应答才返回；不自动动 systemd unit）
  web            起（若没在跑）+ 一次性登录码 + 打开浏览器；--tutorial 看本地教程页
  token          凭据与设备：无参=主令牌；--pair 配对码；--devices 设备；--web 浏览器会话
  update         检查 / 升级到 npm 上的最新版（--check 只检查，--notes 看改了什么）
  install        写部署配置 hub.env（0600）+ 打印手工 unit 模板；--write-unit 才写单个 unit 文件（仍零 systemctl）
  uninstall      打印手工卸载步骤；--purge 删 hub.env/update-cache（不删 unit/不调 systemctl）

  不带参数 = status（不会再一上来就抢端口起服务）。

常用选项
  --port N      目标 hub 的端口（默认 PI_HUB_PORT > 保存过的地址 > 6768；长期改端口用 pi-hub install --port N）
  --host H      目标 hub 的监听地址（默认 PI_HUB_HOST > 保存过的地址 > 127.0.0.1；同上）
  --no-open     web / start 不打开浏览器；--print 等价
  --ttl 30m     web 的浏览器会话有效期 60s..90d（不是一次性码的有效期）
  --json        status 输出机器可读结构（update 的 --json 见 pi-hub --help update）

先看这里：三种常见场景
  1) 本机自用（浏览器和 hub 同一台机器）
       pi-hub web
     → 后台起 hub（若没在跑）+ 一次性码 + 打开浏览器：http://127.0.0.1:6768/

  2) 局域网手机连（手机与电脑同一个 WiFi）
       pi-hub install --host 0.0.0.0 --port 6768   # 写进 hub.env（0600）；systemd unit 按 docs/DEPLOYMENT.md 手工装
       pi-hub install --host :: --port 6768        # 或双栈：同时听 IPv4/IPv6（公网 v6 要先收 PI_HUB_ALLOW_CIDRS + 开 TOTP）
       pi-hub restart                             # 让新地址生效（不自动调 systemctl；unit 请手工重启）
       pi-hub token --pair                        # 手机 App 里输入这 6 位码
     → 手机填 http://<电脑局域网 IP>:6768/（IP 用 ip -4 addr 或 hostname -I 查）
     ⚠ 明文 HTTP：同网段可嗅探（抓到 Authorization 头 ≈ 拿到你的 shell），只在自己信任的网络里这样做

  3) 外网安全接入（不在同一网络；推荐 Tailscale，其次反代 + HTTPS）
       tailscale serve --bg http://127.0.0.1:6768  # hub 继续只听回环，TLS 由 Tailscale 终止
     → 手机/浏览器打开 https://<节点名>.<tailnet>.ts.net/
     没有 Tailscale：caddy / cloudflared 反代到 127.0.0.1:6768，见 pi-hub web --tutorial 第 ⑤ 节

地址 / 端口怎么定（优先级，高 → 低）
  命令行 --host/--port > PI_HUB_HOST/PI_HUB_PORT > 保存过的地址配置（~/.config/pi-hub 下）> 默认 127.0.0.1:6768
  长期固定用 pi-hub install --host/--port（写 hub.env，再 pi-hub restart；详见 pi-hub --help install）；
  显式 --port/--host = 临时实例（不碰 systemd 单元，另起一个 detached hub，日志 hub.log），
  只影响这一次操作：长期改端口/监听地址用 pi-hub install --port N --host H。

更多：pi-hub --help <command>；整页场景矩阵见 pi-hub web --tutorial`;

/** 单命令帮助（`pi-hub --help <command>`）；键必须与 bin 的对外命令表逐一对应。 */
const COMMANDS = {
  "status": `pi-hub status — 现在到底什么状态（只读，不会启动/修改任何东西）

用法: pi-hub status [--port N] [--host H] [--json] [--doctor]

打印：版本 / 是否在跑（systemd 单元 active 状态或 pidfile）/ 访问地址 / live 会话数 / 锁来源 /
      令牌路径 / 生效的同时存活会话上限（含来源）/ 安装位置（这份代码的绝对路径 + node 版本）。
退出码：0 = 在跑，1 = 没在跑（方便脚本 if 判）。
  --json    输出机器可读结构（version/running/port/host/systemd/health/maxLive/update…）
  --doctor  自检：pi 二进制 / 会话目录 / token / 会话锁来源 / 可见会话数 / 可用模型。
            pi 不可用 → 退出码 1 并点名叫出那个坏路径；其余只是 WARN（退出码仍 0）。
不带参数运行 pi-hub 就是本命令。`,

  "start": `pi-hub start — 起 hub，确认 /v1/health 应答，并打印 6 位配对码

用法: pi-hub start [--port N] [--host H] [--no-open]

后台 detach 一个 serve（pid 记在 ~/.config/pi-hub/hub-<port>.json，日志追加到 ~/.config/pi-hub/hub.log）。
已手工安装 systemd 用户单元（pi-hub.service）时，hub 不再代你 systemctl --user start/restart（T5 冻结）：
请手工 systemctl --user start pi-hub，或用 --port/--host 起临时实例。
已在跑（health 通）→ 只提醒一句，仍然打印配对码，退出码 0（幂等）。

收尾那行「配对码 NNNNNN」就是手机 App 设置页要的 6 位数字（5 分钟有效、一次性），
同时打印手机该填的地址。要单独再要一个码：pi-hub token --pair。
--port/--host：显式给了任何一个 = 临时实例（不碰 systemd 单元，一律后台 detach 一个 serve，
               自己的 pidfile 是 hub-<port>.json）；长期改端口/监听地址用 pi-hub install --port N --host H
               （写 hub.env，再 pi-hub restart）。不给这两个 flag 时有单元走 systemd、没单元才 detach。
--no-open  兼容旧写法（start 本来就不开浏览器；要看网页用 pi-hub web）。`,

  "restart": `pi-hub restart — 重启，并逐步报「停 / 起 / health」与各自耗时

用法: pi-hub restart [--port N] [--host H] [--resume|--no-resume] [--resume-sessions <id,...>] [--skip-sessions <id,...>] [--resume-prompt <text>] [--yes] [--dry-run]

以前只能手敲 systemctl --user restart：卡 30 s 也不知道成没成。现在（T5 冻结：不自动动共享 user 服务）：
  1) stop：pidfile → SIGTERM（5 s 不退就 SIGKILL）；已手工装 systemd unit 时请自己 systemctl --user restart pi-hub
  2) start：同 pi-hub start
  3) 等 /v1/health 应答（最多 15 s），成功才打 ✓ 并退出 0；否则退出 1 并给出看日志的命令
--port/--host：显式给了 = 只重启这个端口的临时实例（pidfile 缺失 = 没在跑，直接起），
             不碰 systemd 单元；长期改端口/监听地址用 pi-hub install --port N --host H。
活跃会话：live>0 时先列出会打断哪些会话并要求确认。非交互终端没有 --yes 时拒绝并退出码 4；
         --dry-run 只打印计划、绝不发信号。
--resume / --no-resume：重启后是否重建中断的会话并投一条「继续」提示（只 open 重建 idle 会话，
         不重发被中断的那一轮请求、不跑工具；未完成的子代理会被告知重新派发）；
         不给 = 按 settings.json 的 resumeAfterRestart / PI_HUB_RESUME_AFTER_RESTART 开关（T5 冻结默认关）。
--resume-sessions / --skip-sessions：只重建白名单 / 排除黑名单（id 或唯一前缀，逗号分隔）；默认全部可重建。
--resume-prompt：覆盖投给选中会话的「继续」提示（默认用内置冻结文案）。
版本变了（比如刚升级）会顺手打出新版本改了什么。`,

  "stop": `pi-hub stop — 停 hub，确认端口 /v1/health 不再应答才返回

用法: pi-hub stop [--port N] [--host H] [--yes] [--dry-run]

按 pidfile SIGTERM（5 s 不退则 SIGKILL）；不自动调用 systemctl（T5 冻结，已手工装 unit 请自己 systemctl --user stop）。
本来就没在跑 = 退出码 0（幂等）。
--port N / --host H：只停这个端口的临时实例（只认 pidfile，绝不碰 systemd）；没有 pidfile、或查到该端口
          其实是 systemd 管的实例（MainPID 与 pidfile 相同）→ 退出码 1，并指路：用不带 --port（也不带 --host）的
          \`pi-hub stop\` / systemctl --user stop 手工停 unit。
活跃会话：live>0 时先列出会打断哪些会话并要求确认（非交互终端加 --yes；退出码 4 = 需要确认）。
普通 stop 不写重启意图：下一次 start 不会自动恢复这些会话（要重启后恢复请用 pi-hub restart）。
--dry-run 只打印计划，绝不发信号。
长期改端口/监听地址用 pi-hub install --port N --host H（写 hub.env）。`,

  "web": `pi-hub web — 本机最快路径：确保回环 hub 在跑 → 一次性登录码 → 打开浏览器

用法: pi-hub web [--host H] [--port N] [--ttl 30m] [--no-open] [--tutorial]

  --host H / --port N   连哪个 hub（默认取 listen.json / PI_HUB_HOST,PORT / 127.0.0.1:6768）
  --ttl 30m             兑换出的浏览器会话有效期（60s..90d，缺省 30 天；不是码的有效期）
  --no-open / --print   只打印带码的链接，不打开浏览器（远程 / 无桌面环境）
  --tutorial            不启动 hub，打开本地教程页（file://，不需要 hub、不含任何令牌）

hub 没在跑时会后台起一个（日志 ~/.config/pi-hub/hub.log）。
一次性码固定 2 分钟、单次使用；码只显示这一次。`,

  "token": `pi-hub token — 凭据与设备（主令牌 / 配对码 / 设备 / 浏览器会话）

用法: pi-hub token                         打印主令牌（stdout 只有这一行）
      pi-hub token --pair                  生成 6 位配对码（手机 App「设备配对」）
      pi-hub token --pair --approve <code> [--force]   批准 legacy 配对请求
      pi-hub token --pair --deny <code>               拒绝 legacy 配对请求
      pi-hub token --devices [--revoke <id|name>]      已配对设备（含待批准列表）/ 吊销
      pi-hub token --web [--revoke <id|all>]           浏览器会话列表 / 吊销

  主令牌   首次 start 时生成到 ~/.config/pi-hub/token（0600）；给 curl / CI / 网页登录用。
           新装 App 不必手抄令牌：走 6 位码配对（token --pair 或 start 收尾那一行）。
  --approve 批准：生成 deviceId + 令牌（只打印这一次），写 devices.json(0600)
  --deny    拒绝
  --force   跳过「必须在 SSH 会话或主机 TTY 里执行」判定（无终端的主机侧通道用；
            其余防线不变：loopback + 主令牌 + 6 位码 + 5 min TTL）
  --devices 列出 id / 名称 / 平台 / 指纹 / 创建 / 最近使用 / 是否吊销，以及待批准请求
  --web     浏览器会话只存在 hub 内存里：hub 重启 = 所有浏览器重新登录
            （不落盘就没有 session 文件泄漏面）
提示信息一律走 stderr，所以 \`curl -H "authorization: Bearer $(pi-hub token)"\` 可以直接嵌。`,

  "update": `pi-hub update — 检查 / 升级到最新版（可安装版本以 npm registry 为准）

用法: pi-hub update [--check] [--json] [--notes [--since <ver>]] [--yes] [--no-restart] [--resume|--no-resume] [--resume-sessions <id,...>] [--skip-sessions <id,...>] [--resume-prompt <text>] [--verbose]

  --check        只打印判据：退出码 0=已最新 / 1=有可安装新版 / 2=检查失败（网络）
  --json         机器可读 {local,npm,github,notes,updateCommand,publishChainBroken,checkedAt}
  --notes        打印「改了什么」（内容来自安装目录里的 CHANGELOG.md）；--since <ver> 只要该版本之后
  --yes          非交互环境也真的执行升级（没有 TTY 且没 --yes ⇒ 只打印命令并退出 1）
  --no-restart   只装包，不重启 hub（运行中的进程仍是旧版）
  --resume / --no-resume  重启后是否重建中断的会话并投继续提示（同 pi-hub restart；不给就问一句 y/N）
  --resume-sessions / --skip-sessions / --resume-prompt  重启控制台选择（同 pi-hub restart）
  --force        忽略「已是最新」的判据再执行一次
  --verbose      打印完整的安装前缀细节（默认首次确认后只留一行；PI_HUB_UPDATE_VERBOSE=1 同效）

判据分两路：可安装版本 = npm registry 的 latest（能不能真升上去），
发布版本 = GitHub releases latest（只决定 notes 与「发布链告警」）。
确认前先打目标版本「改了什么」（最多 5 条），装完再用新安装目录的 CHANGELOG 复核一次。
升级会重启 hub：先列出全部被打断的会话（名字 + pid + cwd，不再截断），再问「重启后是否重建」（y/N）、最后问「继续？」。
安装前缀只在首次（或换前缀）时讲全，之后只留一行 —— 已确认过的记在 ~/.config/pi-hub/update-prefix-ack.json。
成功装完默认重启 hub 并核对 /v1/health 版本（--no-restart 跳过）。已装 systemd 用户单元时，
仅本次升级调用 systemctl --user restart pi-hub；显式 --port/--host 只重启临时实例。

自动更新（另一条入口，不需要人工确认）：
  · 开机：systemd ExecStartPre 调 \`update --auto-boot\`，同一 boot 只检查一次（T5 冻结默认关）；
    要开就设 settings.autoUpdate.boot=true 或 PI_HUB_AUTO_UPDATE_BOOT=on（off/false 关）。
  · 首次 cli start：交互终端里有新版会问「现在更新再启动？[y/N]」（拒绝后同一版本不再追问）。
  · 空闲时段：settings.autoUpdate.idle=true 时，每日 at 之后且连续空闲 idleMinutes 分钟自动安装并重启。
  · web/protocol：npm 安装 pi-hub-server 自带 packages/web/dist 与 packages/protocol（均已并入服务端，
    不再有独立协议包依赖），更新成功会打印随附组件读数（显式 PI_HUB_WEB_ROOT 覆盖的外部 web 不会被替换）。`,

  "install": `pi-hub install — 写部署配置 hub.env（0600）+ 打印手工 unit 模板（--write-unit 才写单个 unit）

> maintenance-slim-r2 T5 + T10/M2：install **不**调用任何 systemctl/loginctl 变更共享 user 服务
> （daemon-reload/enable/start/stop/restart 默认全部冻结；旧行为需显式 PI_HUB_ENABLE_FROZEN_SYSTEMD_INSTALL=1）；
> 默认仍不写 ~/.config/systemd/user；加 --write-unit 才写**单个** pi-hub.service（0644），
> 仍零 systemctl，已存在且内容不同只写 <unit>.new + diff 不覆盖。blue/green 前门热更新默认停用
> （旧行为需 PI_HUB_ENABLE_FROZEN_HOTUPDATE=1）。手工 unit 模板与步骤见 docs/DEPLOYMENT.md。

用法: pi-hub install [--dry-run | --print [--show-secret]] [--write-unit]
                     [--host H] [--port N] [--max-live N|reset]
                     [--totp [--force] [--verify <code>]] [--restart]
                     [--tls-init [--force] | --tls-cert PEM --tls-key PEM | --tls-off]
                     [--front [--front-port N] [--blue-port N] [--green-port N]]
                     [--auto-update-boot on|off] [--auto-update-idle on|off]
                     [--auto-update-at HH:MM] [--auto-update-idle-minutes N]

写 ~/.config/pi-hub/hub.env（0600），并打印渲染好的 systemd unit 正文
（模板 systemd/pi-hub.service.in，ExecStart 用绝对的 node + 入口路径，不依赖 PATH）；
默认**不写** ~/.config/systemd/user/pi-hub.service（仍零 systemctl）。
  --host H / --port N   写进 hub.env 的 PI_HUB_HOST / PI_HUB_PORT
  --max-live N          同时存活会话上限的部署种子（0–1000000，0=不限；运行时可再改，读值看 pi-hub status）
  --max-live reset      删掉 settings.json 里的 maxLive，回到 hub.env 种子 / 默认 0（不限）
  --totp                生成 TOTP secret 并写进 hub.env（二因子，RFC 6238）；
                        hub.env 已有 secret 时不覆盖（--force 才轮换，旧验证器条目随即失效）；
                        --totp --verify <code> 用现有 PI_HUB_TOTP_SECRET 校验一次
  --tls-init            生成自签证书（EC P-256，SAN 含本机所有 IP 与主机名）到 ~/.config/pi-hub/tls/，
                        并把 PI_HUB_TLS_CERT/KEY 写进 hub.env → 重启后 hub 走 HTTPS；已存在不覆盖（--force 才重生）
  --tls-cert/--tls-key  用你自己的证书（例：Let's Encrypt DNS-01）；两必须同时给，路径写进 hub.env
  --tls-off             从 hub.env 删掉 TLS 两行（重启后回到明文 HTTP，只在可信网络里用）
  --front               【T5 冻结：默认拒绝】blue/green 前门模式（旧路径需 PI_HUB_ENABLE_FROZEN_HOTUPDATE=1）
  --front-port N        前门端口（默认 6768；只在 --front 下生效）
  --blue-port N         蓝色后端端口（默认 6770；写进 ~/.pi-hub/bluegreen/blue.env）
  --green-port N        绿色后端端口（默认 6771；写进 ~/.pi-hub/bluegreen/green.env）
  --auto-update-boot on|off       开机前自动检查并更新（T5 冻结默认 off；同一 boot 只查一次）
  --auto-update-idle on|off       空闲时段自动更新（默认 off）
  --auto-update-at HH:MM          空闲窗口开始时间（本地时间，默认 03:00）
  --auto-update-idle-minutes N    窗口内需连续空闲多久（默认 10 分钟）
  --write-unit          显式写**单个**渲染好的 unit 到 ~/.config/systemd/user/pi-hub.service（0644）；
                        仍不调任何 systemctl/loginctl；目标已存在且内容相同 ⇒ SKIP 不重写；
                        内容不同 ⇒ **不覆盖**，写 pi-hub.service.new（0644）并打印 diff；可重放（幂等）
  --force               只用于 --totp 轮换 / --tls-init 重生，**不**用于覆盖 unit（不能与 --write-unit 同用）
  --dry-run / --print   只打印要写的 hub.env 全文与渲染好的 unit 正文，不执行任何 systemctl、不落盘
  --show-secret         与 --dry-run 连用才打印 hub.env 里真实的 PI_HUB_TOTP_SECRET（默认遮成 <redacted>）
  --restart             【T5 冻结跳过】装完不自动重启 hub（systemd 重启冻结；请手工操作）
  （隐藏）--unit <name>  用临时单元名（只给冒烟脚本用；默认 pi-hub）

幂等：hub.env 内容相同就打 SKIP(unchanged)，不同则覆盖并打印 WROTE；unit 只由 --write-unit 处理
（同内容 SKIP、不同内容只写 .new + diff，永不默默覆盖）。绝不删用户手写的 pi-hub.service.d/*.conf。
写/不写 unit 都仍需手工 \`systemctl --user daemon-reload\` 与 \`systemctl --user enable --now pi-hub.service\`；
开机自启还需要一句（不替你做 sudo）：
  sudo loginctl enable-linger $USER

职责划分：进程守护 / 崩溃重启 / 开机自启 / 启动环境 / 日志 = 你手工管理的 systemd 用户单元
（模板见 docs/DEPLOYMENT.md）；需要读业务状态或要人确认的事（配对、会话、升级）= CLI 或 hub 进程。`,

  "uninstall": `pi-hub uninstall — 打印手工卸载步骤（T5 冻结：不删 unit、不调 systemctl；M2 不改变）

用法: pi-hub uninstall [--dry-run] [--purge]

  默认      打印手工命令：systemctl --user disable --now pi-hub.service → 删 unit → daemon-reload
            （即使 install --write-unit 写过 unit，uninstall 也**不删**它、不调 systemctl）
  --dry-run 只打印手工步骤，不执行任何 systemctl、不删文件
  --purge   额外删 own config：hub.env 与 update-cache.json
            （token / devices.json / settings.json / boot-sessions.json 一律保留）
  （隐藏）--unit <name> 只针对这个单元名（只给冒烟脚本用；默认 pi-hub）

退出码：0 成功；1 删文件失败；2 参数/环境非法。`,
};

/** __VERSION__ 代入后的通用帮助。 */
export function generalHelp(version) {
  return GENERAL.replace("__VERSION__", version);
}

/** 单命令帮助；未知命令（含 internal 的 serve 与已删旧名）返回 null（调用方提示 -h 并退出 2）。 */
export function commandHelp(name) {
  return Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : null;
}

export const COMMAND_NAMES = Object.freeze(Object.keys(COMMANDS));
