# 鉴权

pi-hub 是单用户、自托管、**无 TLS** 的 HTTP+SSE 后端。默认只监听 `127.0.0.1`；对外必须走
Tailscale / WireGuard（见文末「威胁边界」）。监听地址/端口由 `PI_HUB_HOST/PORT`
（用 `pi-hub install --host/--port` 写进 `hub.env`，0600；systemd unit 自 T5 起改手工模板，见 [DEPLOYMENT.md](DEPLOYMENT.md)）> `~/.config/pi-hub/listen.json` > 默认决定，`pi-hub status` 可查看。本文件是各鉴权方式的选型、失败码、吊销/轮换与边界说明；
实现见 `src/web-auth.mjs`（cookie/CSRF）、`src/pairing.mjs`（6 位码配对 / 设备 token / legacy 签名）、`src/otp.mjs`（一次性码）、
`src/totp.mjs`（TOTP）、`src/proxy-auth.mjs`（反代身份）与 `src/server.mjs` 的接线。

## 选哪种

| 场景 | 用哪个 | 怎么开 |
|---|---|---|
| 个人手机上的 App（薄壳） | **M2** 6 位配对码 + Keystore 设备令牌 → Web 会话 Cookie | 电脑 banner 的配对码（或 `pi-hub token --pair`）→ 薄壳 Web 登录页 claim → `POST /v1/web/login` |
| 旧版 App（至少保留一个版本） | **M2-legacy** 设备令牌 + ECDSA P-256 签名（Android Keystore） | 手机发起配对 → 主机 SSH/TTY 里 `pi-hub token --pair --approve <code>`（无终端的 agent 通道加 `--force`） |
| 浏览器（本机或同网段手机） | **M3** 网页会话 cookie（+ CSRF），配合 **M4** 一次性登录码免抄令牌 | `pi-hub web` 打印 `http://<host>:<port>/#code=XXXX-XXXX`，浏览器输入 8 位码兑换 |
| 已配 Tailscale Serve / Cloudflare Access 隧道 | **M6** 反向代理可信身份头 | hub 环境里设 `PI_HUB_TRUST_PROXY=1` + `PI_HUB_PROXY_SECRET=<shared secret>` |
| curl / CI / 桌面脚本 / 机器对机器 | **M1** 主令牌 Bearer（`~/.config/pi-hub/token`） | `pi-hub token` |
| 想给 cookie/码类登录加第二因子 | **M5** TOTP（RFC 6238） | `pi-hub install --totp` 生成 secret 并写进 hub 启动环境 `PI_HUB_TOTP_SECRET=<base32>` |

硬约束：**主令牌永远可用**（M1 是兜底根凭据，任何新方式出问题都不会把用户锁在外面）。
Passkey/WebAuthn（M7）与 mTLS（M8）本批只有设计，没有实现。

## 主令牌（M1）

```bash
pi-hub token                                  # 只读展示（首次 serve 时生成，0600）
curl -s -H "authorization: Bearer $(pi-hub token)" http://127.0.0.1:6768/v1/sessions
```

恒时比较（`timingSafeEqual`）；关掉鉴权只用 `PI_HUB_NO_AUTH=1`（本机调试）。

## 6 位码配对 + 设备 token（M2，默认）

电脑屏幕上的一次性 6 位码 + 手机自己生成的 32 B 随机 token，一次交互换长期凭据：

1. 电脑：`pi-hub serve` 启动 banner 打印 `配对码 123456（5 分钟内有效，一次性）`；也可随时
   `pi-hub token --pair` 再生成（本机 loopback + 主令牌，agent 可调）。
2. 手机：`token = base64url(SecureRandom(32 B))`（43 字符），然后

```bash
curl -s -X POST http://<host>:<port>/v1/pair/claim \
  -H 'content-type: application/json' \
  -d '{"code":"123456","name":"HUAWEI ELS-AN00","platform":"android","token":"<43 字符>"}'
# 200 {"ok":true,"deviceId":"…","deviceName":"HUAWEI ELS-AN00"}
```

3. 服务端只存 `tokenSha256`（`devices.json`，0600，`source:"code"`，无 `publicKeyPem`），
   码标记已用并立即从可兑换集合移除；响应不回显 token。
4. 薄壳 Web 登录页把设备令牌存入 Keystore（`pihub.<host>.deviceToken`），并用同一令牌调
   `POST /v1/web/login` 换 HttpOnly 会话 Cookie（同 OTP 口径登记 operator，启用 TOTP 时不重复要求 TOTP；
   未知/吊销设备令牌统一 `401 invalid_token`）。Cookie 失效时自动用设备令牌重新换 Cookie；退出登录清本地令牌与登录标记。
5. 设备令牌也可只带 `Authorization: Bearer <token>` 访问。默认**不要求签名**，`x-pi-device`/`x-pi-ts`/
   `x-pi-nonce`/`x-pi-sig` 等头一律忽略。

码的边界：TTL 固定 5 min、单次消费、同时最多 8 个未消费码（第 9 个 `429 too_many_codes`）、
生成与兑换各每 IP 10 次/分；同一码（或同一码字串）失败 5 次即 `429 code_locked`。
失败码见文末失败码表。

### 签名是可选的（`PI_HUB_REQUIRE_SIGNATURE`）

- 默认关：设备 token 只做 `sha256` 恒时比较 + 未吊销判定，通过即放行。
- `PI_HUB_REQUIRE_SIGNATURE=1`：第 3 步之后仍走 `verifyDeviceSignature()`（ts ±180 s、nonce 10 min 去重、
  ECDSA 验签），失败 `401 bad_signature`。这是旧版 App 的口径，保留一个版本。
- 主令牌与网页 cookie 从不要求签名。

## 设备令牌 + ECDSA 签名（M2-legacy）

旧版 App 的链路，协议与配对流程见 README「设备配对（legacy）」。要点：只存 `sha256(token)`，
私钥不可导出，签名覆盖 `METHOD/PATH/TS/NONCE/SHA256(body)`，ts ±180 s、nonce 10 min 去重。
默认已不要求签名；只有 `PI_HUB_REQUIRE_SIGNATURE=1` 时才恢复强制验签。

## 网页会话 cookie（M3）

```bash
pi-hub web                                    # 本机最快路径：确保回环 hub 在跑 + 一次性码 + 打开浏览器
pi-hub web --no-open                          # 只发码，也可直接 POST /v1/web/login {token}
pi-hub token --web                            # id / createdAt / lastSeenAt / expiresAt / ip
pi-hub token --web --revoke <id>              # 吊销一条（浏览器会立即掉线）
pi-hub token --web --revoke all               # 吊销全部
```

- cookie 名 `pihub_session`，`HttpOnly; SameSite=Strict; Path=/`（https 反代时自动加 `Secure`）。
- 服务端内存只存 `sha256(session)`；**hub 重启 = 所有浏览器重新登录**（不落盘就没有 session 文件泄漏面）。
- 默认 30 天，`PI_HUB_WEB_TTL_MS` 改；距到期不足 7 天时滑动续期。
- 非 GET/HEAD 必须带 `x-pi-csrf`（`GET /v1/web/csrf` 下发，与会话绑定，double-submit）。
- 登录失败每 IP 10 次/分 + ≥250 ms 失败延迟；错令牌 `401 invalid_token`，超限 `429 rate_limited`。

### 一次性登录码（M4）

`pi-hub web [--no-open] [--ttl 30m]` 只在 **loopback + 主令牌** 下限时生成（同 `/v1/pair/pending` 口径）：

- 8 位 Crockford base32（`XXXX-XXXX`，40 bit），**固定 2 min TTL、单次消费**、每码最多 5 次失败；
- 每 IP 10 次/分；生成时**不绑定 User-Agent**（码是人工从 TTY 抄到浏览器的，UA 必然不同）；
- **`--ttl` 是兑换出的浏览器会话有效期**（60s..90d，缺省用 `PI_HUB_WEB_TTL_MS`），
  **不是一次性码的有效期**——码永远是 2 min。对应接口参数是 `POST /v1/web/otp/redeem` 的 `sessionTtlMs`。

```bash
pi-hub web --no-open                          # 码默认 2 min，兑换出的会话默认 30 天
pi-hub web --no-open --ttl 30m                # 临时设备：会话 30 分钟后自动失效
pi-hub web --no-open                          # 同一次性码流程，但只打印链接（远程/无桌面环境）
curl -s -X POST http://127.0.0.1:6768/v1/web/otp/redeem \
  -H 'content-type: application/json' -d '{"code":"XXXX-XXXX","sessionTtlMs":1800000}'
```

## TOTP 二因子（M5）

```bash
pi-hub install --totp                         # 生成 base32 secret + otpauth:// URI，并写进 hub.env 的 PI_HUB_TOTP_SECRET
pi-hub install --totp --verify 123456         # 用当前 env 里的 PI_HUB_TOTP_SECRET 校验 → ok/bad
```

`pi-hub install --totp` 会把 secret 写进 `~/.config/pi-hub/hub.env`（0600）的
`PI_HUB_TOTP_SECRET=<base32>`，重启后生效（T5 起 install 不自动调 systemctl：手工装的 unit 请自己
`systemctl --user restart pi-hub`）；手输也行：`systemctl --user edit pi-hub` 加 `Environment=`。设了 `PI_HUB_TOTP_SECRET` 后，
`POST /v1/web/login` 与 `/v1/web/otp/redeem` **都必须带 `totp` 字段**，缺失/错误 → `401 bad_totp`。
未设 env 时完全跳过（向后兼容）。校验用 ±1 步（30 s）窗口 + 进程内已用步号去重（60 s 清理），
所以同一 6 位码不能在同一窗口内用两次。secret 写坏（非 base32）时只停用 TOTP，不会把登录挡死。

## 反向代理可信身份（M6）

hub 启动时读一次 env，请求入口在常规鉴权**之前**尝试解析代理身份；命中即等价主令牌，失败完全不影响
后续的 Bearer / 设备签名 / cookie 鉴权链。

| 变量 | 说明 |
|---|---|
| `PI_HUB_TRUST_PROXY=1` | 总开关（不设 = 完全不看代理头） |
| `PI_HUB_PROXY_SECRET` | 必须与请求头 `x-pi-proxy-secret` 恒时相等；为空直接拒绝 |
| `PI_HUB_PROXY_CIDRS` | 逗号分隔的可信来源网段（裸 IP 视为 /32 或 /128）；不设只允许 loopback |
| `PI_HUB_PROXY_USER_HEADER` | 身份头名，默认 `x-pi-proxy-user` |

命中后 `req.auth = {kind:"proxy", user}`，权限等价主令牌（可读 `/v1/devices`、`/v1/web/sessions` 等）。
`/v1/web/otp` 仍要求 loopback + 主权限，所以反代机器上生成一次性码仍要走本机 CLI。

## 公网模式（Tailscale 不可用时）

Tailscale 装不了、tailnet 掉了、或者只是想把 hub 分享给一个临时浏览器 —— 这时只能把 hub 暴露到公网。
安全前提只有一条：**TLS 必须在某个终止点结束，hub 自己永远只听回环**。

> 结构约束（DECISIONS D7）：**hub 不内建零配置远程可达/relay/tunnel**；远程可达交给外部网络层
> （Tailscale Serve/Funnel、SSH、反代/隧道）或自有 IPv6 + CIDR 白名单 + TLS。下面给出的是外部网络层的
> 安全接线与鉴权边界，不是 hub 内置穿透能力。

### 拓扑

```
客户端（任何设备，无需装 Tailscale）
   │  HTTPS
   ▼
反代/隧道（cloudflared / caddy / nginx / frp）   ← 证书在这里
   │  http://127.0.0.1:6768
   ▼
hub（PI_HUB_HOST=127.0.0.1）
```

### 三条可以过公网的鉴权通道

| 通道 | 公网上能做什么 | 为什么安全 |
|---|---|---|
| 设备配对 M2 | `POST /v1/pair/request` 拿一个 6 位码，`GET /v1/pair/status` 轮询 | 申请匿名但限速（10 次/分/IP）+ 待批准表封顶（`PI_HUB_PAIR_MAX_PENDING`，默认 32）；**批准只能在主机本机做**（`pi-hub token --pair --approve <code>`）；token 只交付一次 |
| 一次性码 M4 | 浏览器直接打开 `https://<域名>/#code=XXXX-XXXX` | 码只能在主机 TTY 生成、8 位/40 bit、2 min、单次、每码 5 次失败上限 |
| 反代身份 M6 | Cloudflare Access / oauth2-proxy 等把用户身份交给 hub | hub 只认 `x-pi-proxy-secret`（恒时比较）+ 来源在 `PI_HUB_PROXY_CIDRS` 内；两者缺一即拒 |

**建议同时开 TOTP（M5）**：`PI_HUB_TOTP_SECRET` 一设，`/v1/web/login` 与 `/v1/web/otp/redeem` 都必须带验证器码，
主令牌 / 一次性码泄漏也不至于直接被用。

### 必须打开的一个开关

```bash
Environment=PI_HUB_TRUST_FORWARDED_FOR=1
Environment=PI_HUB_PROXY_CIDRS=127.0.0.1/32        # 反代跑在本机就这样写
```

原因：反代在本机时 hub 看到的对端恒为 `127.0.0.1`，所有限速器会退化成**全客户端共用一个桶**——
一个人刷 `/v1/web/login` 就能把其他人全部锁在外面（429）。
开启后仅当对端在 `PI_HUB_PROXY_CIDRS` 内才采信 `x-forwarded-for`，且取**最右一跳**：
Caddy / nginx 默认把客户端地址**追加**到已有 XFF 右侧，左边那截是客户端自己送的、可伪造。
多级反代链要按跳数自行收窄。对端不可信或值非法一律回退对端地址（`test/public-proxy.mjs` 逐条钉住）。

> 实测（Tailscale Serve/Funnel）：客户端自己带 `x-forwarded-for: 9.9.9.9` 打进来，hub 记下的仍是真实
> 对端 IP —— Serve 会整个覆盖 XFF，不存在伪造窗口。

`PI_HUB_ALLOW_CIDRS` 保持默认即可：反代从回环进来，对端落在 `127.0.0.0/8` 里。

### 本机反代 **不能** 穿透管理鉴权

`/v1/pair/pending|approve|deny` 与 `/v1/web/otp` 要求的是「**本机直连**」：
对端是回环 **且** 不带任何代理头（`x-forwarded-for` / `x-forwarded-proto` / `x-forwarded-host` / `x-real-ip` / `forwarded`）。

这条区分不是洁癖：cloudflared / caddy 跑在本机时也从 `127.0.0.1` 进来，只判回环地址的话，
公网请求就会被当成「主机 CLI」，从而拿到批准配对、生成一次性码的能力（只要它同时拿到了主令牌）。
`test/public-proxy.mjs` 的两个 403 用例就是钉这个边界。

### 两条实际部署命令

```bash
# A. Cloudflare Tunnel（需要有域名托管在 Cloudflare；隧道是出站的，不用开端口）
cloudflared tunnel --url http://127.0.0.1:6768     # 临时试用
cloudflared tunnel create pi-hub                    # 正式：配 CNAME + ingress 到 127.0.0.1:6768

# B. Caddy（有公网 80/443 或能做 DNS-01 时）
caddy reverse-proxy --from hub.example.com --to 127.0.0.1:6768
```

两者都会自己办证书并带 `x-forwarded-proto: https`（hub 据此给 cookie 加 `Secure`）。
Cloudflare 上建议再叠一层 Access（配合 M6）或至少 WAF 速率限制。

### 暴露后的额外风险

- 这台机器上的 pi 能执行任意命令：公网暴露 = 把 shell 挂到互联网门口。只给可信设备开。
- 无鉴权端点只剩 `/v1/health`、`/v1/pair/claim`、`/v1/pair/request`（legacy）、`/v1/pair/status`（legacy）、
  `/v1/web/login`、`/v1/web/otp/redeem`，全部有限速；配对申请另有待批准表封顶，6 位码另有失败锁定。
- 主令牌一旦泄漏，公网侧立即可用：轮换见下节，`rm ~/.config/pi-hub/token` 后重启即换。

## 失败码表

| 状态 | `error.code` | 出现在 | 含义 |
|---|---|---|---|
| 401 | `unauthorized` | 所有需鉴权路由 | 没带凭据 / cookie 过期或被吊销 |
| 401 | `invalid_token` | `POST /v1/web/login` | 主令牌不对（有 ≥250 ms 失败延迟） |
| 401 | `bad_totp` | `POST /v1/web/login`、`/v1/web/otp/redeem` | 设了 TOTP 但没带 / 码错 / 同窗口重放 |
| 401 | `bad_signature` / `stale_timestamp` / `replay` / `device_revoked` | `PI_HUB_REQUIRE_SIGNATURE=1` 时的设备请求 | 签名不对 / 时间偏差 >180 s / nonce 重放 / 设备已吊销 |
| 400 | `invalid_name` / `invalid_platform` / `invalid_token` / `invalid_code` | `POST /v1/pair/claim` | 字段形状非法（name/platform 空或 >64；token 非 43 字符 base64url；code 非 6 位数字） |
| 401 | `invalid_code` | `POST /v1/pair/claim` | 该 6 位码不存在 |
| 409 | `code_used` | `POST /v1/pair/claim` | 该码已被兑换（单次消费，重放即此码） |
| 410 | `code_expired` | `POST /v1/pair/claim` | 超过 5 min TTL |
| 429 | `code_locked` | `POST /v1/pair/claim` | 该码失败次数达到 5（防暴力猜码） |
| 429 | `too_many_codes` | `POST /v1/pair/code` | 同时未消费的码已达 8 个 |
| 403 | `csrf` | cookie 鉴权的非 GET 请求 | 缺 `x-pi-csrf` 或不匹配 |
| 403 | `primary_token_required` | `/v1/devices`、`/v1/web/otp` | 该动作只给主令牌（设备令牌/cookie 不够） |
| 403 | `local_only` | `/v1/pair/*`（管理路由）、`/v1/web/otp` | 不是「本机直连」：对端非回环，**或带了任何代理头**（防本地反代穿透） |
| 400 | `invalid_code` | `POST /v1/web/otp/redeem` | 一次性码不存在/格式非法 |
| 410 | `code_expired` | `POST /v1/web/otp/redeem` | 一次性码超过 2 min |
| 410 | `code_used` | `POST /v1/web/otp/redeem` | 一次性码已被兑换 |
| 429 | `too_many_attempts` | `POST /v1/web/otp/redeem` | 该码失败次数用尽（≥5），码作废 |
| 429 | `rate_limited` | 登录 / 配对 / OTP | 每 IP 每分钟额度用尽（开了 `PI_HUB_TRUST_FORWARDED_FOR` 时按 xff 首跳分桶） |
| 429 | `pair_queue_full` | `POST /v1/pair/request` | 待批准配对表到顶（`PI_HUB_PAIR_MAX_PENDING`，默认 32），先批准/拒绝再申请 |
| 400 | `invalid_session_ttl` | `POST /v1/web/otp/redeem` | `sessionTtlMs` 不在 60s..90d |
| 404 | `session_not_found` | `DELETE /v1/web/sessions/:id` | 会话 id 不存在（已被吊销/重启后内存清空） |

## 吊销与轮换

```bash
pi-hub token --devices --revoke <id|name>     # 丢手机：吊销设备令牌（下次请求 401 device_revoked）
pi-hub token --web --revoke <id>              # 单个浏览器会话
pi-hub token --web --revoke all               # 全部浏览器会话（等价于让所有人重新登录）
systemctl --user restart pi-hub               # 清空所有网页会话（会话只在内存）
rm ~/.config/pi-hub/token && pi-hub serve     # 轮换主令牌：所有 M1 客户端立刻失效，需重新取 token
pi-hub install --totp                         # 轮换 TOTP：重新生成 secret 并改写 hub.env 的 Environment=
```

主令牌轮换不影响已配对设备；设备吊销不影响主令牌。hub 按 mtime 重载 `devices.json`，
所以外部改文件同样生效。

## 威胁边界

- **无 TLS**：明文 HTTP 在同网段可被嗅探。抓到 `Authorization` 头 ≈ 拿到你的 shell（pi 以当前用户全权限
  执行模型生成的命令）。因此默认只监听 `127.0.0.1`，**出门必须走 Tailscale / WireGuard**；
  不要在共享网络里 `PI_HUB_HOST=0.0.0.0` 裸跑。反代终止 TLS（Cloudflare Access / Tailscale Serve）时
  hub 只信显式配置的代理头 + shared secret，且来源必须在 `PI_HUB_PROXY_CIDRS` 内（默认 loopback）。
- **cookie 无 `Secure`**：明文 http 下浏览器不会给不带 `Secure` 的 cookie 加密传输；`x-forwarded-proto: https`
  时 hub 自动加 `Secure`。
- **配对码 6 位（1e6 空间）**：5 min 窗口 + 单次消费 + 每码 5 次失败锁定 + 每 IP 10 次/分 ⇒
  单 IP 在窗口内命中概率 < 1e-2 且失败即锁码；生成只在 loopback + 主令牌。
- **一次性码 40 bit**：2 min 窗口 + 单次消费 + 每码 5 次失败 + 每 IP 10 次/分 ⇒ 命中概率 < 1e-9；
  但它仍是「短时 bearer」，只应通过 TTY/SSH 生成、不要贴到聊天记录里。
- **TOTP 防的是口令泄漏，不防已控主机**：secret 在 hub 进程环境里，能读 `systemd` unit 或 `/proc/<pid>/environ`
  的攻击者已经拿到主机权限。
- **XSS / CSRF**：内容渲染自研 markdown 已转义；HTML/JS 响应带 CSP `default-src 'self'`；
  cookie `HttpOnly` + `SameSite=Strict` + `x-pi-csrf` double-submit。
- **会话不落盘**：`sha256(session)` 只在内存，重启即清空；这也意味着重启后一次性码全部失效（码同样只在内存）。
