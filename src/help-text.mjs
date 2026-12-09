// help-text.mjs —— `pi-hub -h/--help` 的全部文案（纯数据，无 import、无副作用）。
//
// 为什么单独一个模块：帮助文案有几百行，塞回 bin/pi-hub.mjs 会把参数解析挤散；
// 而且它是「命令与 flag 的对外口径」，改 flag 时必须在同一条 commit 里改这里（WIRING 有 gate 断言）。
// 占位符 __VERSION__ 由 generalHelp() 用 package.json 的版本替换（不做模板插值，避免与文案里的 $ 冲突）。

/** 通用帮助（`pi-hub -h` / `pi-hub --help`）。命令面按用户 2026-12-06 的口径收敛到 6 条。 */
const GENERAL = `pi-hub __VERSION__ — 用手机/浏览器遥控本机 pi 的 HTTP + SSE hub

用法
  pi-hub -v | --version    只打印版本号（不读端口、不碰配置、不启动任何东西）
  pi-hub -h | --help       这份说明（pi-hub --help <command> 看单条命令）
  pi-hub <command> [options]

命令
  status         现在在跑吗：地址/端口、systemd 状态、版本、live 会话（只读）
  start          起 hub（有 systemd 用户单元就交给 systemd，否则后台起一个）
  restart        重启：停 → 起 → 等到 /v1/health 应答，每步耗时都打出来
  stop           停 hub（确认端口不再应答才返回）
  web            起（若没在跑）+ 一次性登录码 + 打开浏览器（本机最快路径）
  auth           生成 6 位配对码给手机 App；auth --token 打印主令牌

  不带参数 = status（不会再一上来就抢端口起服务）。

常用选项
  --port N      目标：临时实例的端口 / 要操作的 hub 端口（默认取 PI_HUB_PORT > listen.json > 6768）
  --host H      临时实例监听地址（默认取 PI_HUB_HOST > listen.json > 127.0.0.1）
  --no-open     web / auth 只打印，不开浏览器；--print 等价
  --ttl 30m     web 的浏览器会话有效期 60s..90d（不是一次性码的有效期）
  --token       auth：打印主令牌而不是配对码

先看这里：三种常见场景
  1) 本机自用（浏览器和 hub 同一台机器）
       pi-hub web
     → 后台起 hub（若没在跑）+ 一次性码 + 打开浏览器：http://127.0.0.1:6768/

  2) 局域网手机连（手机与电脑同一个 WiFi）
       pi-hub listen --host 0.0.0.0 --port 6768   # 写进 listen.json（隐藏命令，下次 start 生效）
       pi-hub start
       pi-hub auth                                # 手机 App 里输入这 6 位码
     → 手机填 http://<电脑局域网 IP>:6768/（IP 用 ip -4 addr 或 hostname -I 查）
     ⚠ 明文 HTTP：同网段可嗅探（抓到 Authorization 头 ≈ 拿到你的 shell），只在自己信任的网络里这样做

  3) 外网安全接入（不在同一网络；推荐 Tailscale，其次反代 + HTTPS）
       tailscale serve --bg http://127.0.0.1:6768  # hub 继续只听回环，TLS 由 Tailscale 终止
     → 手机/浏览器打开 https://<节点名>.<tailnet>.ts.net/
     没有 Tailscale：caddy / cloudflared 反代到 127.0.0.1:6768，见 pi-hub tutorial 第 ⑤ 节

监听地址 / 端口怎么定（优先级，高 → 低，只影响 start / web / 临时实例）
  --host/--port > PI_HUB_HOST/PI_HUB_PORT > ~/.config/pi-hub/listen.json > 默认 127.0.0.1:6768

隐藏命令（仍可用，只是不占帮助版面；pi-hub --help <command> 看单条说明）
  serve（前台起，systemd 单元用它）·token·doctor·sessions·boot·listen·tutorial
  pair·pair-code·devices·web-sessions·totp·changelog（这一版改了什么）

更多：pi-hub --help <command>；整页场景矩阵见 pi-hub tutorial`;

/** 单命令帮助（`pi-hub --help <command>`）；键是**规范命令名**，别名先经 COMMAND_ALIASES 归一。 */
const COMMANDS = {
  "status": `pi-hub status — 现在到底什么状态（只读，不会启动/修改任何东西）

用法: pi-hub status [--port N] [--host H]

打印：版本 / 是否在跑（systemd 单元 active 状态或 pidfile）/ 访问地址 / live 会话数 / 锁来源 / 令牌路径。
退出码：0 = 在跑，1 = 没在跑（方便脚本 if 判）。
不带参数运行 pi-hub 就是本命令。`,
  "start": `pi-hub start — 起 hub，并**确认 /v1/health 应答**之后才返回

用法: pi-hub start [--port N] [--host H]

有 systemd 用户单元（pi-hub.service）就 systemctl --user start；没有就后台 detach 一个 serve，
pid 记在 ~/.config/pi-hub/hub.json，日志追加到 ~/.config/pi-hub/hub.log。
已在跑（health 通）→ 只提醒一句，退出码 0（幂等）。
组合 --port N = 临时实例，不碰 systemd 单元。`,
  "restart": `pi-hub restart — 重启，并逐步报「停 / 起 / health」与各自耗时

用法: pi-hub restart [--port N] [--host H]

以前只能手敲 systemctl --user restart：卡 30 s 也不知道成没成。现在：
  1) stop：systemd 走 stop（整 cgroup），否则 pidfile → SIGTERM（5 s 不退就 SIGKILL）
  2) start：同 pi-hub start
  3) 等 /v1/health 应答（最多 15 s），成功才打 ✓ 并退出 0；否则退出 1 并给出看日志的命令`,
  "stop": `pi-hub stop — 停 hub，确认端口 /v1/health 不再应答才返回

用法: pi-hub stop [--port N]

有 systemd 单元走 systemctl --user stop（一次停干净）；否则按 pidfile SIGTERM。
本来就没在跑 = 退出码 0（幂等）。`,
  "auth": `pi-hub auth — 给手机 App 配对的 6 位码

用法: pi-hub auth [--port N] [--host H] [--no-open]
      pi-hub auth --token

hub 没在跑会先 start（配对码只活在 hub 进程内存里，CLI 必须走 HTTP）。
码 5 分钟有效、一次性；同时打印手机该填的地址（监听通配时取本机非回环 IPv4）。
--token  打印主令牌（curl / CI 用），不打印配对码。`,
  "serve": `pi-hub serve — 前台起 hub（HTTP + SSE），一个会话一个 pi --mode rpc 子进程

用法: pi-hub serve [--host H] [--port N] [--no-auth]

  --host H     监听地址（不传则按 PI_HUB_HOST > listen.json > 默认 127.0.0.1）
  --port N     监听端口（不传则按 PI_HUB_PORT > listen.json > 默认 6768）
  --no-auth    关鉴权：只给本机调试用，别在别人能连到的地址上开

启动 banner 会打印：访问地址、token 文件、会话锁来源、一次性 6 位配对码（5 分钟有效）。
端口被占用时不会甩 Node 栈：会指认占用者，并给出两条出路
  pi-hub serve --port 6799     换个端口起这一次
  pi-hub listen --port 6799    长期改掉默认端口（写入 listen.json，重启后生效）`,
  "web": `pi-hub web — 本机最快路径：确保回环 hub 在跑 → 一次性登录码 → 打开浏览器

用法: pi-hub web [--host H] [--port N] [--ttl 30m] [--no-open] [--tutorial]

  --host H / --port N   连哪个 hub（默认取 listen.json / PI_HUB_HOST,PORT / 127.0.0.1:6768）
  --ttl 30m             兑换出的浏览器会话有效期（60s..90d，缺省 30 天；不是码的有效期）
  --no-open / --print   只打印带码的链接，不打开浏览器（远程 / 无桌面环境）
  --tutorial            不启动 hub，等价 pi-hub tutorial

hub 没在跑时会后台起一个（日志 ~/.config/pi-hub/hub.log）。
一次性码固定 2 分钟、单次使用；码只显示这一次。
老命令 web-login 仍然可用，是它的等价别名（= --no-open，只打印码、不开浏览器）。`,
  "tutorial": `pi-hub tutorial — 打开网页教程：监听地址/端口怎么配、不同网络怎么配对

用法: pi-hub tutorial [--print] [--no-open] [--host H] [--port N]

  --print / --no-open  只打印地址，不打开浏览器（可复制到手机/别的机器）
  --host H / --port N  只影响打印出来的「hub 上同一页」的地址

页面文件：<安装目录>/web/tutorial.html（本机直接打开，不需要 hub 在跑、不需要登录）。
hub 在跑时同一页也能从 http://<host>:<port>/tutorial.html 打开，适合发给手机看。
教程页是静态 HTML，不含任何令牌。`,
  "listen": `pi-hub listen — 查看 / 写入监听地址与端口（~/.config/pi-hub/listen.json，0600）

用法: pi-hub listen [--host H] [--port N]
      pi-hub listen --reset

  不带参数           打印生效地址、来源（flag/env/file/prompt/default）与配置文件路径
  --host H --port N  写入 listen.json（缺的字段沿用当前值；下次 serve 生效，运行中的 hub 要重启）
  --reset            删除 listen.json

优先级：serve --host/--port > PI_HUB_HOST/PI_HUB_PORT > listen.json > 首次交互询问 > 127.0.0.1:6768`,
  "pair-code": `pi-hub pair-code — 生成 6 位配对码（手机 App「设备配对」卡片里输入）

用法: pi-hub pair-code [--port N]

码 5 分钟有效、一次性、同时最多 8 个未消费码；要求 hub 在跑（走本机 loopback + 主令牌）。
手机配对成功后只带设备令牌（Bearer），不再要求签名。`,
  "pair": `pi-hub pair — legacy 配对（旧版 App 的「设备令牌 + ECDSA 签名」通道）

用法: pi-hub pair [--port N]
      pi-hub pair --approve <code> [--force] [--port N]
      pi-hub pair --deny <code> [--port N]

  不带参数          列出待批准请求（code / pairId / 设备名 / 平台 / 时间 / 剩余秒）
  --approve <code>  批准：生成 deviceId + 令牌（只打印这一次），写 devices.json(0600)
  --deny <code>     拒绝
  --force           跳过「必须在 SSH 会话或主机 TTY 里执行」判定（无终端的主机侧通道用；
                    其余防线不变：loopback + 主令牌 + 6 位码 + 5 min TTL）

新装 App 不必用这个：默认走 pi-hub pair-code 的 6 位码配对（手机自己生成令牌）。`,
  "settings": `pi-hub settings — 运行时设置（同时存活会话上限 maxLive）

用法: pi-hub settings
      pi-hub settings --max-live N
      pi-hub settings --reset

  不带参数        打印生效上限、来源（settings/env/default）与配置文件路径
  --max-live N    写 ~/.config/pi-hub/settings.json（1–32 的整数；运行中的 hub 立即生效，不用重启）
  --reset         删掉这一项，回落到 PI_HUB_MAX_LIVE / 默认 3

优先级：settings.json > PI_HUB_MAX_LIVE > 3。每个 pi 子进程约 200–300 MB，上限按机器内存定。
网页「设置」面板与手机 App（服务器运维）读的是同一个 /v1/settings。`,
  "devices": `pi-hub devices — 已配对设备（id / 名称 / 平台 / 指纹 / 创建 / 最近使用 / 是否吊销）

用法: pi-hub devices [--port N]
      pi-hub devices --revoke <id|name> [--port N]

  --revoke <id|name>  吊销（id 支持唯一前缀）；手机下一次请求即 401 device_revoked，需重新配对
  --port N            hub 不在跑或换了端口时指定端口；hub 没跑时直接改 devices.json（同样生效）`,
  "web-sessions": `pi-hub web-sessions — 浏览器会话列表 / 吊销

用法: pi-hub web-sessions [--port N]
      pi-hub web-sessions --revoke <id|all> [--port N]

  不带参数            列出 id / created / lastSeen / expires / ip
  --revoke <id|all>   吊销一条或全部（浏览器立即掉线，需重新登录）

浏览器会话只存在 hub 内存里：hub 重启 = 所有浏览器重新登录（不落盘就没有 session 文件泄漏面）。`,
  "sessions": `pi-hub sessions — 列出会话文件（只读，不 spawn pi）

用法: pi-hub sessions [--limit N]

  --limit N   最多列多少条（默认 20）`,
  "boot": `pi-hub boot — 开机按白名单拉起会话（systemd user unit pi-hub-boot.service 调它）

用法: pi-hub boot [--config <path>] [--dry-run] [--json] [--wait-ready 60s] [--port N]

  --config <path>    配置文件（默认 $PI_HUB_CONFIG_DIR/boot-sessions.json）
  --dry-run          只打判定，不开会话、不发消息
  --json             机器可读 {file,missing,dryRun,liveBefore,willOpen,liveAfter,opened,skipped}
                     liveBefore/willOpen/liveAfter 分开给，避免把「判后 live 数」读成「当前 live 数」
  --wait-ready 60s   先轮询 /v1/health 到就绪（After= 只保证顺序，不保证已经能应答）

配置（version 1）
  {"version":1,"sessions":[{"cwd":"/abs","name":"...","model":"...","prompt":"...","enabled":true,"maxAgeHours":24}]}
  prompt 缺省 = 只开 idle 会话，不发送任何消息；maxAgeHours 默认 24（该 cwd 最近一次会话
  活动超过它就跳过 reason=expired，断电一天后再开机不该照样烧额度）。

幂等：按 realpath(cwd) 对 live 集合匹配，已有活会话的目录跳 reason=live。
日志一行一条（unit 直落 journal）：
  BOOT ok id=<id> cwd=<real> prompt=sent|none
  BOOT dry-run cwd=<real> would_prompt=<yes|no>
  BOOT skip cwd=<real> reason=<disabled|missing_dir|live|expired|too_many_live|lock_conflict|session_locked|prompt_rejected|file_missing|permission_denied|open_failed|hub_unreachable|hub_too_old>
退出码：配置读不了 / JSON 坏 / 字段非法 = 2；其余（包括全部 SKIP）= 0。`,
  "doctor": `pi-hub doctor — 自检：pi 二进制 / 会话目录 / token / 会话锁来源 / 可见会话数

用法: pi-hub doctor

pi 不可用 → 退出码 1 并点名叫出那个坏路径；
会话目录缺失 / 没 token / 会话锁降级只是 WARN（退出码仍 0，全新机器第一次跑属于正常）。`,
  "changelog": `pi-hub changelog — 这一版改了什么（内容来自安装目录里的 CHANGELOG.md）

用法: pi-hub changelog [--since <ver>] [--json]

  不带参数        打印本版（package.json 的 version）那一段 + 比它新的段（远端有新版时）
  --since <ver>   只要该版本之后的段（升级完想知道「多了哪些」）
  --json          原样输出 /v1/update 的解析结构（currentNotes / newer / android.notes）

同一份解析结果是网页更新横幅与 /v1/update 的来源，所以 CLI / 网页 / 手机看到的是同一条目。
离线可用：current 段只读本机 CHANGELOG.md；「有新版」才需要网络。`,
  "token": `pi-hub token — 打印主令牌（首次 serve 时生成到 ~/.config/pi-hub/token，0600）

用法: pi-hub token

主令牌给 curl / CI / 网页登录 / 回退用；设备优先走 6 位码配对，不必手抄令牌。
所有请求带 authorization: Bearer <token>。`,
  "totp": `pi-hub totp — TOTP 二因子（RFC 6238）

用法: pi-hub totp setup [--account U] [--issuer S]
      pi-hub totp verify <code>

  setup    打印 base32 secret + otpauth:// URI（只打印，不写任何文件）
  verify   用当前环境里的 PI_HUB_TOTP_SECRET 校验一次 → "TOTP ok" / "TOTP bad"

把 secret 写进 hub 的启动环境（systemd 用户单元：systemctl --user edit pi-hub 加 Environment=）。
设了 PI_HUB_TOTP_SECRET 后，网页登录与一次性码兑换都必须带验证器码。`,
};

/** __VERSION__ 代入后的通用帮助。 */
export function generalHelp(version) {
  return GENERAL.replace("__VERSION__", version);
}

/** 单命令帮助；未知命令返回 null（调用方据此提示 -h 并退出 2）。 */
export function commandHelp(name) {
  return Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : null;
}

export const COMMAND_NAMES = Object.freeze(Object.keys(COMMANDS));
