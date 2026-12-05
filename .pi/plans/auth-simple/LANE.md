# S1 LANE — auth-simple 服务端（C1 六位码配对 / C2 监听地址 / C3 插件加载）

日期：2026-12-05 · 仓：`pi-hub`（Node ESM，零第三方依赖，未 git add/commit）

## 1. 改动文件

| 文件 | 改动 |
|---|---|
| `src/pairing.mjs` | 新增 `codes` 表与 `createCode()` / `claimCode()`（TTL 5 min、单次消费、失败锁定）、`verifyDeviceToken()`（只验 sha256 + 吊销）、`codeRateLimited()` / `redeemRateLimited()`、`requireSignature()`、常量 `PAIR_MAX_ACTIVE_CODES=8` / `PAIR_CODE_FAILURE_LIMIT=5` / `PAIR_CODE_RATE_LIMIT=10` / `PAIR_TOKEN_RE`。旧 `createRequest/status/approveCode/denyCode/verifyDeviceSignature` 全部保留未删 |
| `src/server.mjs` | `authenticate()` 改 §1.3 顺序（主令牌 → 设备 token 只验 sha256 → 可选 `PI_HUB_REQUIRE_SIGNATURE` 验签 → cookie）；新增 `POST /v1/pair/code`（loopback+主令牌+限速）、`POST /v1/pair/claim`（无鉴权+限速）；`/v1/extensions` 增加 `mode`；返回对象加 `pairing`（CLI banner 用） |
| `src/config.mjs` | `HOST/PORT` 改为 `resolveListen({env, configDir})`（env > listen.json > 默认），导出名/类型不变；新增 `LISTEN_SOURCE` |
| `src/listen.mjs`（新） | `listen.json` 读写（0600、tmp+rename）、`resolveListen()` 纯函数、`formatListenUrl()`、`parsePort()`、`SOURCE_LABELS` |
| `src/pi-args.mjs` | `extensionsMode()` ∈ `all`/`explicit`/`none`；默认不再 `--no-extensions`；`PI_HUB_EXTENSIONS=off|none|空串` 回退；显式路径保持 `--no-extensions -e …` |
| `bin/pi-hub.mjs` | serve 走 `resolveListen`（首次 TTY 交互 + 落盘）、banner 打印配对码与 URL、无 TUN 时 stderr 提示；新增 `pair-code`、`listen [--host --port | --reset]`；usage 更新 |
| `test/pair-simple.mjs`（新） | 注入时钟 TTL、单次消费、两种失败锁定、token 形状、devices.json 字段、claim 不回显 token、每 IP 限速、默认 Bearer-only、强制签名开关 |
| `test/listen.mjs`（新） | flag>env>file>交互>默认、0600、坏文件回退、interactive=false 不提问、端口重问一次后退出 1 |
| `test/pi-args.mjs`（新） | 默认无 `--no-extensions`、off/none/空串回退且无 `-e`、显式路径逐个 `-e`、选项透传 |
| `test/pairing.mjs` | 顶部加 `PI_HUB_REQUIRE_SIGNATURE=1`（整套 legacy 签名断言在强制签名模式下跑，断言语义未改） |
| `README.md` / `docs/AUTH.md` | 6 位码 claim 流程与失败码、签名可选开关、`pi-hub listen`、`PI_HUB_EXTENSIONS=off` 回退；旧 M2 段落标 legacy；无真机 serial / 家目录绝对路径 |
| `test/smoke.mjs`（偏差） | 两处旧契约断言按 C3 最小改写（见 §5） |
| `src/pi-session.mjs`（偏差） | spawn env 增 `PI_SESSION_LOCK=off`（见 §5） |

## 2. gate 输出（真跑）

```bash
cd /home/xuqianhui/pi-hub-suite
bash .pi/plans/auth-simple/gate.sh --lane pair --lane listen --lane plugins   # exit 0
bash .pi/plans/auth-simple/gate.sh --lane docs                                # exit 0（额外自查）
bash pi-hub/.pi/plans/hub-gaps/gate.sh --all                                  # exit 0
```

| gate | 结果 | 摘要 |
|---|---|---|
| auth-simple pair | exit 0 | fails=0 skips=0；`test/pair-simple.mjs`、`test/pairing.mjs`、`test/auth-wiring.mjs` 全 PASS；`claim 路径无 publicKey 依赖` PASS |
| auth-simple listen | exit 0 | fails=0 skips=0；`resolveListen`/`listen.json`/CLI `listen`/`pair-code` 全 PASS |
| auth-simple plugins | exit 0 | fails=0 skips=0；含内层 `hub-gaps --all` PASS |
| auth-simple docs | exit 0 | fails=0 skips=0 |
| hub-gaps --all | exit 0 | `fails=0 skips=0`、`RESULT: PASS`、`SMOKE: OK` |

## 3. node 测试（真跑，全部 exit 0）

```bash
cd pi-hub && node test/pair-simple.mjs   # PAIR-SIMPLE: OK      (36 PASS)
node test/listen.mjs                     # LISTEN: OK           (26 PASS)
node test/pi-args.mjs                    # PI-ARGS: OK          (19 PASS)
node test/pairing.mjs                    # RESULT: PASS         (legacy 未回归)
node test/auth-wiring.mjs                # AUTH-WIRING: OK
```

`pair-simple` 关键行：`TTL = 5 min — ttl=300000`、`同一码二次兑换 → 409 code_used`、
`未知码第 5 次 → 429 code_locked`、`devices.json 0600 / version 1 / 只存 tokenSha256 — mode=600`、
`code 设备无 publicKeyPem 且 source=code — ["id","name","platform","tokenSha256","source",…]`、
`claim 响应正文不含 token`、`只带 Bearer（无任何 x-pi-* 头）GET /v1/sessions → 200`、
`PI_HUB_REQUIRE_SIGNATURE=1：只带 Bearer → 401 bad_signature`。

所有测试用 `mkdtemp` 临时 `PI_HUB_CONFIG_DIR`，`finally` 里 `rm -rf` 自清理。

## 4. 端到端手测（临时 config dir + 临时空闲端口，真 curl）

```bash
TMPD=$(mktemp -d); PORT=$(node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close();})')
PI_HUB_CONFIG_DIR=$TMPD node bin/pi-hub.mjs serve --port $PORT </dev/null
```

banner（stdout）：

```
pi-hub listening on http://127.0.0.1:36443
  auth: bearer token
配对码 078828（5 分钟内有效，一次性）
  浏览器/App 打开 http://127.0.0.1:36443
  legacy 设备配对: ssh host 'pi-hub pair'  (见 README「设备配对」)
```

```bash
TOKEN=$(cat $TMPD/token)
curl -s -X POST -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{}' \
  http://127.0.0.1:$PORT/v1/pair/code
# {"code":"938476","expiresAt":"2026-12-05T11:15:52.632Z"}

DTOKEN=$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64url"))')
curl -s -X POST -H 'content-type: application/json' \
  -d "{\"code\":\"938476\",\"name\":\"curl-phone\",\"platform\":\"android\",\"token\":\"$DTOKEN\"}" \
  http://127.0.0.1:$PORT/v1/pair/claim
# {"ok":true,"deviceId":"1d3d6e30-…","deviceName":"curl-phone"}            HTTP 200

curl -s -o /dev/null -w 'HTTP %{http_code}\n' -H "authorization: Bearer $DTOKEN" \
  http://127.0.0.1:$PORT/v1/sessions
# HTTP 200        ← 只带 Bearer，无 x-pi-device/ts/nonce/sig

# 同码二次 claim（重放）
# {"error":{"message":"pairing code was already used","code":"code_used"}}  HTTP 409
```

`devices.json` 实样（无 `publicKeyPem`，`source:"code"`，只存哈希）：

```json
{ "version": 1, "devices": [ { "id": "1d3d6e30-…", "name": "curl-phone", "platform": "android",
  "tokenSha256": "5cafd3f076f07e9cadfe2138b1b2425fa713f55c45ed125f3ce0e9f14f12e883",
  "source": "code", "createdAt": "…", "lastSeenAt": "…", "revoked": false } ] }
```

CLI：

```
$ pi-hub pair-code
配对码 266549（300s 内有效，一次性）
$ pi-hub listen
监听地址：http://127.0.0.1:36443
  来源：环境变量 PI_HUB_HOST/PI_HUB_PORT（host=default, port=env）
  配置文件：…/listen.json（不存在）
```

`pi-hub listen --host 0.0.0.0 --port 7009` → `已保存 …/listen.json`，文件 `0600`；
`pi-hub listen` 回显 `来源：listen.json`；`pi-hub listen --reset` 删除文件。

## 5. 遗留 / 偏差（已同步 `PLAN.md §9`）

1. **`src/session` 锁交互（偏差，必要）**：默认加载全部扩展后，pi 子进程内的 `session-lock`
   扩展会先认领会话锁，hub 再认领即 `409 session_locked`（`test/smoke.mjs` 实测）。修法：
   `src/pi-session.mjs` spawn env 加 `PI_SESSION_LOCK=off`，只关子进程内扩展认领，hub 侧
   `peek/claim/release` 不变。该文件不在 S1 原写入清单。
2. **`test/smoke.mjs` 两处断言（偏差）**：`extras` 必含 `--no-extensions`、`live` 前只能是
   `ready` —— C3 下必然红。改为按 `mode` 判定 + 「live 前含 ready 且无 prompt 正文」。
   该文件不在 S1 原写入清单。
3. **C1.2 失败计数口径**：「码不存在 → 401」与「失败 ≥5 → 429」不能共用同一条记录。
   实现：存在的码把 400 级失败累计到 `record.failures`；不存在的码字串单独计数（10 min、上限 2048），
   第 5 次起 429；两种锁定都有测试。
4. **`web/` 首页显示配对码：SKIP**（§7 允许）。原因：本 lane 写边界不含 `web/`；App 链路是主体，
   网页可用 `POST /v1/pair/code`（同源 cookie 亦可）后续补。
5. **未做**：二维码（§6 非目标）、TLS、Passkey/mTLS；`pi-hub-android/` 一字未动；无 adb 操作。
6. **手测环境**：临时 config dir + 临时空闲端口，结束后进程与目录均已清理；未触碰本机常驻
   `6768`/`6799` hub。
