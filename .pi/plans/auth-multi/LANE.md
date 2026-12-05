# LANE W1-wire — 多鉴权接线（server.mjs / bin/pi-hub.mjs / README / docs/AUTH.md）

状态：**完成**（2026-12-05）。范围：`src/server.mjs`、`bin/pi-hub.mjs`、`README.md`、新增 `docs/AUTH.md`、
新增 `test/auth-wiring.mjs`、本文件。未改 `web/`、`src/static.mjs`、`src/update-check.mjs`、
`src/otp.mjs|totp.mjs|proxy-auth.mjs|web-auth.mjs`（模块归 AUTH-1/2/3）。

## 交付

### 路由（server.mjs）

| 方法 | 路径 | 鉴权 | 行为 |
|---|---|---|---|
| GET | `/v1/web/sessions` | cookie 会话 / 主令牌 / 可信代理身份 | `{ok,sessions:[{id,createdAt,lastSeenAt,expiresAt,ip,uaHash}],currentId}` |
| DELETE | `/v1/web/sessions/:id` | 同上（cookie 需 `x-pi-csrf`） | `{ok:true,id}`；未知 id → `404 session_not_found` |
| POST | `/v1/web/otp` | **仅 loopback + 主令牌**（同 `/v1/pair/pending`） | `201 {code,expiresAt}`，8 位码 2 min、单次；每 IP 10 次/分 |
| POST | `/v1/web/otp/redeem` | 无（每 IP 10 次/分） | `{code,totp?,sessionTtlMs?}` → `200 {ok,expiresAt}` + session cookie；错误码见下 |

- `/v1/web/login` 现在：失败分支加 **≥250 ms 延迟**（只在路由层，AUTH-1 纯函数不阻塞）；设了
  `PI_HUB_TOTP_SECRET` 时校验 `totp`，缺失/错误 → `401 bad_totp`；UA 指纹入台账。
- redeem 失败码：`unknown→400 invalid_code`、`expired→410 code_expired`、`used→410 code_used`、
  `too_many→429 too_many_attempts`。TOTP 先于兑换，错 TOTP **不会消耗**一次性码。
- `sessionTtlMs`（可选，60s..90d）：只覆盖这条兑换出的浏览器会话的 `expiresAt` + cookie `Max-Age`
  （web-auth.mjs 的 `createSession` 没有 per-call TTL，server 建完再改台账条目，模块不改）。
- **代理可信身份**：启动时 `parseTrustProxyEnv(process.env)`；请求入口在常规鉴权前
  `resolveProxyIdentity(req.headers, clientIp(req), cfg)`，命中则 `req.auth={kind:"proxy",user}`、
  权限等价主令牌；未启用/不匹配完全不影响后续鉴权链。
- `/v1/web/*` JSON 全部走 `json()`（`cache-control: no-store`）；静态 HTML 仍是 `no-cache`（static.mjs）。
- TOTP 已用步号：进程内 `Map`（counter→命中时间），60 s 清理，经 `verifyTotp` 的 usedCounters 适配器去重。

### CLI（bin/pi-hub.mjs）

| 命令 | 说明 |
|---|---|
| `pi-hub web-login [--ttl 30m]` | loopback 调 `POST /v1/web/otp`（主令牌，不打印令牌），打印码 + `http://<host>:<port>/#code=XXXX-XXXX` + 码 TTL；`--ttl` = **兑换出的会话**有效期（60s..90d，越界/格式错 exit 1） |
| `pi-hub web-sessions` | 列会话（id / createdAt / lastSeenAt / expiresAt / ip） |
| `pi-hub web-sessions --revoke <id\|all>` | 吊销一条或全部（`all` 先列再逐个 DELETE） |
| `pi-hub totp setup` | 20B 随机 secret → base32 + `otpauth://` URI + `PI_HUB_TOTP_SECRET=…` 写入提示；**不写文件** |
| `pi-hub totp verify <code>` | 用 env secret 校验，打印 `TOTP ok`/`TOTP bad`（exit 0/1） |

顶部 usage 已同步。

### 文档

- 新增 `docs/AUTH.md`：选型指南（M2/M3+M4/M6/M1 + M5 加分项）、失败码表、吊销/轮换命令、威胁边界
  （无 TLS、仅 Tailscale/WireGuard、一次性码熵、TOTP secret 在进程环境、会话不落盘）。
- `README.md`：新增「鉴权：四种入口」小节（指向 docs/AUTH.md）、API 表补 4 条新路由（login 行补 `totp`）、
  环境变量表补 `PI_HUB_TOTP_SECRET` / `PI_HUB_TRUST_PROXY` / `PI_HUB_PROXY_SECRET` / `PI_HUB_PROXY_CIDRS` /
  `PI_HUB_PROXY_USER_HEADER`；H1 的「网页界面」「更新检查」段未改。

## 验收命令与结果（本机，2026-12-05）

```
for f in src/*.mjs bin/*.mjs test/*.mjs; do node --check "$f" || exit 1; done   # 0
node test/web-auth.mjs        # 0
node test/web-routes.mjs      # 0
node test/otp.mjs             # 0
node test/totp.mjs            # 0
node test/proxy-auth.mjs      # 0
node test/update-check.mjs    # 0
node test/auth-wiring.mjs     # 0（新增，26 项断言）
bash ../.pi/plans/auth-multi/gate.sh --lane wire                     # 0
bash ../.pi/plans/mobile-r4/gate.sh --lane web --lane auth           # 0
```

`test/auth-wiring.mjs` 覆盖：`/v1/web/otp` 无/错主令牌=401；redeem 二次=410 code_used；未知码=400；
`sessionTtlMs` 生效且越界不消耗码；sessions 无凭据=401、未知 id=404、吊销后 cookie 失效；
未设 TOTP env 时 login 正常、设了缺 code=401 bad_totp、缺 TOTP 的 redeem 不消耗码；
代理头缺/错 secret 被忽略（401）、命中则等价主令牌。

## 冒烟（本机 systemd hub，已脱敏）

```text
$ systemctl --user restart pi-hub && curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:6768/v1/health
401                                   # hub 已起（health 需要鉴权）

$ node bin/pi-hub.mjs web-login
一次性登录码：XXXX-XXXX（120s 内有效，单次使用）
  浏览器打开：http://127.0.0.1:6768/#code=XXXX-XXXX
  码只显示这一次；兑换接口 POST /v1/web/otp/redeem {code}

$ curl -s -D - -c jar -H 'content-type: application/json' -d '{"code":"XXXX-XXXX"}' \
    http://127.0.0.1:6768/v1/web/otp/redeem
HTTP/1.1 200
set-cookie: pihub_session=<redacted>; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000
{"ok":true,"expiresAt":"2027-01-04T07:47:03.442Z"}

# 同一码二次兑换
HTTP/1.1 410
{"error":{"message":"code already used","code":"code_used"}}

$ node bin/pi-hub.mjs web-sessions
id        created                   lastSeen                  expires                   ip
ead24e3c  2026-12-05T07:47:03.442Z  2026-12-05T07:47:03.442Z  2027-01-04T07:47:03.442Z  127.0.0.1

$ curl -X DELETE -H "authorization: Bearer <token>" .../v1/web/sessions/ead24e3c
{"ok":true,"id":"ead24e3c"}
$ 再删一次（同一个 id）
HTTP/1.1 404
{"error":{"code":"session_not_found","message":"unknown session id"}}
$ node bin/pi-hub.mjs web-sessions
没有网页会话

$ node bin/pi-hub.mjs totp setup            # secret/URI 已在输出里脱敏
TOTP 密钥已生成（20 字节随机，只打印一次；本命令不写任何文件）
  secret:      <redacted>
  otpauth URI: otpauth://totp/pi-hub:<user>?secret=<redacted>&issuer=pi-hub&algorithm=SHA1&digits=6&period=30
  PI_HUB_TOTP_SECRET=<redacted>
$ PI_HUB_TOTP_SECRET=<secret> node bin/pi-hub.mjs totp verify <当前码>   # TOTP ok（exit 0）
$ PI_HUB_TOTP_SECRET=<secret> node bin/pi-hub.mjs totp verify 000000     # TOTP bad（exit 1）
$ node bin/pi-hub.mjs web-login --ttl 45m    # 打印「兑换出的浏览器会话有效期：45m（--ttl，不是码的有效期）」
$ node bin/pi-hub.mjs web-login --ttl 10s    # --ttl 超出范围：60s .. 90d（exit 1）
```

## 待裁定 / 已知缺口

1. 任务书写「API 表补 **6** 个新路由」，实际只新增 4 条真实路由（sessions 列表、revoke、otp、redeem；
   PLAN §3 提到的 `/v1/web/totp/verify` 在派单里没有，未实现——TOTP 校验内联在 login/redeem）。
   已按实际路由补 4 条，未编造路由。
2. `--ttl` 语义已由 supervisor 裁定为「本次兑换出的浏览器会话有效期」（不是码的有效期），实现为 redeem 的
   `sessionTtlMs`；一次性码 TTL 仍是 otp.mjs 的固定 2 min。
3. `web/app.js` 目前**不读取** `#code=` 片段（H1 的登录页只接受粘贴主令牌），所以 `web-login` 打印的
   `/#code=XXXX-XXXX` 链接打开后仍需手动输入码或令牌；前端消费该片段属于 `web/` 的后续任务（不在本 lane 边界）。
4. 会话台账仍是内存态：hub 重启 = 所有网页会话丢失；一次性码同样只在内存。
