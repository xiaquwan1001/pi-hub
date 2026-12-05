# 鉴权

pi-hub 是单用户、自托管、**无 TLS** 的 HTTP+SSE 后端。默认只监听 `127.0.0.1`；对外必须走
Tailscale / WireGuard（见文末「威胁边界」）。本文件是各鉴权方式的选型、失败码、吊销/轮换与边界说明；
实现见 `src/web-auth.mjs`（cookie/CSRF）、`src/pairing.mjs`（设备签名）、`src/otp.mjs`（一次性码）、
`src/totp.mjs`（TOTP）、`src/proxy-auth.mjs`（反代身份）与 `src/server.mjs` 的接线。

## 选哪种

| 场景 | 用哪个 | 怎么开 |
|---|---|---|
| 个人手机上的 App | **M2** 设备令牌 + ECDSA P-256 签名（Android Keystore） | 手机发起配对 → 主机 SSH/TTY 里 `pi-hub pair --approve <code>` |
| 浏览器（本机或同网段手机） | **M3** 网页会话 cookie（+ CSRF），配合 **M4** 一次性登录码免抄令牌 | `pi-hub web-login` 打印 `http://<host>:<port>/#code=XXXX-XXXX`，浏览器输入 8 位码兑换 |
| 已配 Tailscale Serve / Cloudflare Access 隧道 | **M6** 反向代理可信身份头 | hub 环境里设 `PI_HUB_TRUST_PROXY=1` + `PI_HUB_PROXY_SECRET=<shared secret>` |
| curl / CI / 桌面脚本 / 机器对机器 | **M1** 主令牌 Bearer（`~/.config/pi-hub/token`） | `pi-hub token` |
| 想给 cookie/码类登录加第二因子 | **M5** TOTP（RFC 6238） | `pi-hub totp setup` 打印 secret → 写进 hub 启动环境 `PI_HUB_TOTP_SECRET=<base32>` |

硬约束：**主令牌永远可用**（M1 是兜底根凭据，任何新方式出问题都不会把用户锁在外面）。
Passkey/WebAuthn（M7）与 mTLS（M8）本批只有设计，没有实现。

## 主令牌（M1）

```bash
pi-hub token                                  # 只读展示（首次 serve 时生成，0600）
curl -s -H "authorization: Bearer $(pi-hub token)" http://127.0.0.1:6768/v1/sessions
```

恒时比较（`timingSafeEqual`）；关掉鉴权只用 `PI_HUB_NO_AUTH=1`（本机调试）。

## 设备令牌 + 签名（M2）

协议与配对流程见 README「设备配对」。要点：只存 `sha256(token)`，私钥不可导出，
签名覆盖 `METHOD/PATH/TS/NONCE/SHA256(body)`，ts ±180 s、nonce 10 min 去重。

## 网页会话 cookie（M3）

```bash
pi-hub web-login                              # 一次性码（见 M4），也可直接 POST /v1/web/login {token}
pi-hub web-sessions                           # id / createdAt / lastSeenAt / expiresAt / ip
pi-hub web-sessions --revoke <id>             # 吊销一条（浏览器会立即掉线）
pi-hub web-sessions --revoke all              # 吊销全部
```

- cookie 名 `pihub_session`，`HttpOnly; SameSite=Strict; Path=/`（https 反代时自动加 `Secure`）。
- 服务端内存只存 `sha256(session)`；**hub 重启 = 所有浏览器重新登录**（不落盘就没有 session 文件泄漏面）。
- 默认 30 天，`PI_HUB_WEB_TTL_MS` 改；距到期不足 7 天时滑动续期。
- 非 GET/HEAD 必须带 `x-pi-csrf`（`GET /v1/web/csrf` 下发，与会话绑定，double-submit）。
- 登录失败每 IP 10 次/分 + ≥250 ms 失败延迟；错令牌 `401 invalid_token`，超限 `429 rate_limited`。

### 一次性登录码（M4）

`pi-hub web-login [--ttl 30m]` 只在 **loopback + 主令牌** 下限时生成（同 `/v1/pair/pending` 口径）：

- 8 位 Crockford base32（`XXXX-XXXX`，40 bit），**固定 2 min TTL、单次消费**、每码最多 5 次失败；
- 每 IP 10 次/分；生成时**不绑定 User-Agent**（码是人工从 TTY 抄到浏览器的，UA 必然不同）；
- **`--ttl` 是兑换出的浏览器会话有效期**（60s..90d，缺省用 `PI_HUB_WEB_TTL_MS`），
  **不是一次性码的有效期**——码永远是 2 min。对应接口参数是 `POST /v1/web/otp/redeem` 的 `sessionTtlMs`。

```bash
pi-hub web-login                              # 码默认 2 min，兑换出的会话默认 30 天
pi-hub web-login --ttl 30m                    # 临时设备：会话 30 分钟后自动失效
curl -s -X POST http://127.0.0.1:6768/v1/web/otp/redeem \
  -H 'content-type: application/json' -d '{"code":"XXXX-XXXX","sessionTtlMs":1800000}'
```

## TOTP 二因子（M5）

```bash
pi-hub totp setup                             # 打印 base32 secret + otpauth:// URI（不写任何文件）
pi-hub totp verify 123456                     # 用当前 env 里的 PI_HUB_TOTP_SECRET 校验 → ok/bad
```

把 secret 写进 hub 的启动环境（systemd 用户单元：`systemctl --user edit pi-hub`，加
`Environment=PI_HUB_TOTP_SECRET=<base32>`），重启 `pi-hub`。设了 `PI_HUB_TOTP_SECRET` 后，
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

## 失败码表

| 状态 | `error.code` | 出现在 | 含义 |
|---|---|---|---|
| 401 | `unauthorized` | 所有需鉴权路由 | 没带凭据 / cookie 过期或被吊销 |
| 401 | `invalid_token` | `POST /v1/web/login` | 主令牌不对（有 ≥250 ms 失败延迟） |
| 401 | `bad_totp` | `POST /v1/web/login`、`/v1/web/otp/redeem` | 设了 TOTP 但没带 / 码错 / 同窗口重放 |
| 401 | `bad_signature` / `stale_timestamp` / `replay` / `device_revoked` | 所有带设备签名的请求 | 签名不对 / 时间偏差 >180 s / nonce 重放 / 设备已吊销 |
| 403 | `csrf` | cookie 鉴权的非 GET 请求 | 缺 `x-pi-csrf` 或不匹配 |
| 403 | `primary_token_required` | `/v1/devices`、`/v1/web/otp` | 该动作只给主令牌（设备令牌/cookie 不够） |
| 403 | `local_only` | `/v1/pair/*`、`/v1/web/otp` | 非 loopback 来源 |
| 400 | `invalid_code` | `POST /v1/web/otp/redeem` | 一次性码不存在/格式非法 |
| 410 | `code_expired` | `POST /v1/web/otp/redeem` | 一次性码超过 2 min |
| 410 | `code_used` | `POST /v1/web/otp/redeem` | 一次性码已被兑换 |
| 429 | `too_many_attempts` | `POST /v1/web/otp/redeem` | 该码失败次数用尽（≥5），码作废 |
| 429 | `rate_limited` | 登录 / 配对 / OTP | 每 IP 每分钟额度用尽 |
| 400 | `invalid_session_ttl` | `POST /v1/web/otp/redeem` | `sessionTtlMs` 不在 60s..90d |
| 404 | `session_not_found` | `DELETE /v1/web/sessions/:id` | 会话 id 不存在（已被吊销/重启后内存清空） |

## 吊销与轮换

```bash
pi-hub devices --revoke <id|name>             # 丢手机：吊销设备令牌（下次请求 401 device_revoked）
pi-hub web-sessions --revoke <id>             # 单个浏览器会话
pi-hub web-sessions --revoke all              # 全部浏览器会话（等价于让所有人重新登录）
systemctl --user restart pi-hub               # 清空所有网页会话（会话只在内存）
rm ~/.config/pi-hub/token && pi-hub serve     # 轮换主令牌：所有 M1 客户端立刻失效，需重新取 token
pi-hub totp setup                             # 轮换 TOTP：重新生成 secret 并改 systemd Environment=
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
- **一次性码 40 bit**：2 min 窗口 + 单次消费 + 每码 5 次失败 + 每 IP 10 次/分 ⇒ 命中概率 < 1e-9；
  但它仍是「短时 bearer」，只应通过 TTY/SSH 生成、不要贴到聊天记录里。
- **TOTP 防的是口令泄漏，不防已控主机**：secret 在 hub 进程环境里，能读 `systemd` unit 或 `/proc/<pid>/environ`
  的攻击者已经拿到主机权限。
- **XSS / CSRF**：内容渲染自研 markdown 已转义；HTML/JS 响应带 CSP `default-src 'self'`；
  cookie `HttpOnly` + `SameSite=Strict` + `x-pi-csrf` double-submit。
- **会话不落盘**：`sha256(session)` 只在内存，重启即清空；这也意味着重启后一次性码全部失效（码同样只在内存）。
