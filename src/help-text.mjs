// help-text.mjs —— `pi-hub -h/--help` 的全部文案（纯数据，无 import、无副作用）。
//
// 为什么单独一个模块：帮助文案有几百行，塞回 bin/pi-hub.mjs 会把参数解析挤散；
// 而且它是「命令与 flag 的对外口径」，改 flag 时必须在同一条 commit 里改这里（WIRING 有 gate 断言）。
// 占位符 __VERSION__ 由 generalHelp() 用 package.json 的版本替换（不做模板插值，避免与文案里的 $ 冲突）。

/** 通用帮助（`pi-hub -h` / `pi-hub --help`）。 */
const GENERAL = `pi-hub __VERSION__ — 用手机/浏览器遥控本机 pi 的 HTTP + SSE hub

用法
  pi-hub <command> [options]
  pi-hub -h | --help [<command>]        这份说明 / 单个命令的说明
  pi-hub tutorial [--print] [--no-open] 打开网页教程（监听地址、端口、配对怎么配）

命令
  serve          起 hub（最常用；别名 server / start / service）
  web            确保回环 hub 在跑 → 一次性登录码 → 打开浏览器（本机最快路径）
  tutorial       打开网页教程页（web/tutorial.html；--tutorial 是它在 web 下的别名）
  listen         查看 / 写入监听地址与端口（~/.config/pi-hub/listen.json）
  token          打印主令牌
  doctor         自检：pi 二进制 / 会话目录 / token / 可见会话数
  sessions       列出会话文件（--limit N，默认 20）
  pair-code      生成 6 位配对码（手机 App 配对用）
  pair           legacy 配对：列待批准 / --approve <code> / --deny <code> [--force]
  devices        已配对设备 / --revoke <id|name>
  web-login      生成一次性网页登录码（--ttl 30m 改兑换出的浏览器会话有效期）
  web-sessions   网页会话列表 / --revoke <id|all>
  totp           setup [--account U --issuer S] / verify <code>

先看这里：三种常见场景
  1) 本机自用（浏览器和 hub 同一台机器）
       pi-hub web
     → 后台起 hub（若没在跑）+ 一次性码 + 打开浏览器：http://127.0.0.1:6768/

  2) 局域网手机连（手机与电脑同一个 WiFi）
       pi-hub listen --host 0.0.0.0 --port 6768   # 写入 listen.json，下次 serve 生效
       pi-hub serve                               # 或一次性：pi-hub serve --host 0.0.0.0
       pi-hub pair-code                           # 手机 App 里输入这 6 位码
     → 手机填 http://<电脑局域网 IP>:6768/（IP 用 ip -4 addr 或 hostname -I 查）
     ⚠ 明文 HTTP：同网段可嗅探（抓到 Authorization 头 ≈ 拿到你的 shell），只在自己信任的网络里这样做

  3) 外网安全接入（不在同一网络；推荐 Tailscale，其次反代 + HTTPS）
       tailscale serve --bg http://127.0.0.1:6768  # hub 继续只听回环，TLS 由 Tailscale 终止
     → 手机/浏览器打开 https://<节点名>.<tailnet>.ts.net/
     没有 Tailscale：caddy / cloudflared 反代到 127.0.0.1:6768，见 pi-hub tutorial 第 ⑤ 节

监听地址 / 端口怎么定（优先级，高 → 低）
  serve --host/--port > PI_HUB_HOST/PI_HUB_PORT > ~/.config/pi-hub/listen.json
  > 首次交互询问（仅 TTY 且 listen.json 不存在）> 默认 127.0.0.1:6768
  pi-hub listen                          打印生效值 + 来源 + 配置文件路径
  pi-hub listen --host 0.0.0.0 --port N  写入 listen.json（下次 serve 生效；运行中的 hub 要重启）
  pi-hub listen --reset                  删掉 listen.json（回到默认/交互）

常用选项
  --host H     监听地址：127.0.0.1（只本机，默认）/ 0.0.0.0（所有网卡）
  --port N     监听端口：1..65535，默认 6768（管理类命令里它指「hub 在哪个端口」）
  --no-auth    关鉴权（只用于本机调试；serve / web）
  --no-open    只打印链接、不打开浏览器（web / tutorial）；--print 等价
  --ttl 30m    浏览器会话有效期 60s..90d（web / web-login；不是一次性码的有效期）

更多：pi-hub --help <command>；pi-hub doctor 自检；整页场景矩阵见 pi-hub tutorial`;

/** 单命令帮助（`pi-hub --help <command>`）；键是**规范命令名**，别名先经 COMMAND_ALIASES 归一。 */
const COMMANDS = {
  "serve": `pi-hub serve — 起 hub（HTTP + SSE），一个会话一个 pi --mode rpc 子进程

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
一次性码固定 2 分钟、单次使用；码只显示这一次。`,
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
  "devices": `pi-hub devices — 已配对设备（id / 名称 / 平台 / 指纹 / 创建 / 最近使用 / 是否吊销）

用法: pi-hub devices [--port N]
      pi-hub devices --revoke <id|name> [--port N]

  --revoke <id|name>  吊销（id 支持唯一前缀）；手机下一次请求即 401 device_revoked，需重新配对
  --port N            hub 不在跑或换了端口时指定端口；hub 没跑时直接改 devices.json（同样生效）`,
  "web-login": `pi-hub web-login — 生成一次性网页登录码（在主机 TTY 里用；不打印主令牌）

用法: pi-hub web-login [--ttl 30m] [--host H] [--port N]

  --ttl 30m            兑换出的浏览器会话有效期（60s..90d；缺省跟 PI_HUB_WEB_TTL_MS，默认 30 天）
  --host H / --port N  打印链接里用的地址（默认取 listen.json / env / 127.0.0.1:6768）

码是 8 位（XXXX-XXXX，Crockford base32），固定 2 分钟、单次使用；只能在主机本机生成。`,
  "web-sessions": `pi-hub web-sessions — 浏览器会话列表 / 吊销

用法: pi-hub web-sessions [--port N]
      pi-hub web-sessions --revoke <id|all> [--port N]

  不带参数            列出 id / created / lastSeen / expires / ip
  --revoke <id|all>   吊销一条或全部（浏览器立即掉线，需重新登录）

浏览器会话只存在 hub 内存里：hub 重启 = 所有浏览器重新登录（不落盘就没有 session 文件泄漏面）。`,
  "sessions": `pi-hub sessions — 列出会话文件（只读，不 spawn pi）

用法: pi-hub sessions [--limit N]

  --limit N   最多列多少条（默认 20）`,
  "doctor": `pi-hub doctor — 自检：pi 二进制 / 会话目录 / token / 会话锁来源 / 可见会话数

用法: pi-hub doctor

pi 不可用 → 退出码 1 并点名叫出那个坏路径；
会话目录缺失 / 没 token / 会话锁降级只是 WARN（退出码仍 0，全新机器第一次跑属于正常）。`,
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
