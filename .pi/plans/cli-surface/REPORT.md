# REPORT: CLI 命令面收敛 + 进程控制实测化（v0.8.0） — 2026-12-06

## 用户报的问题 → 三条改动

| 现象 | 根因（实证） | 修法 |
|---|---|---|
| `pi-hub -h` / 不带参数都只回「端口 6768 已被占用」 | 全局装的是 **0.4.2**（`readlink -f $(which pi-hub)` → v26.13.0 安装目录），那时 `-h` 还没有早拦截；且 `-v` 至今不存在，直接落 `serve` | `-v/--version` 与 `-h` 都在**任何** config/listen 解析之前拦截；无参默认 `status` |
| `restart` 极慢、不知道成没成 | `hub.close()` 只 `server.close()`，SSE 长连接不断 ⇒ 回调不来。journal 实测：SIGTERM `14:18:01.01` → `Stopped 14:18:31.97` = **30.9 s** | `close()` 加 `closeAllConnections()`；SIGTERM 处理加 3 s 硬闸；unit 加 `TimeoutStopSec=15` |
| 命令太杂 | 13 条对外命令 | 对外 6 条 `status/start/restart/stop/web/auth`，其余 12 条转隐藏（功能保留） |

## 数字（可指回命令）

- `node bin/pi-hub.mjs status` → **0.094 s**（`time`）
- `pi-hub restart`（systemd）→ **0.262 s**，输出 `systemctl restart ok / health ok v0.8.0`
- 同一命令修复前：**15.7 s**（旧进程）→ 再前面旧代码 **30.9 s**（journal 时间戳差）
- `bash .pi/plans/hub-gaps/gate.sh --all` → `fails=0 skips=0 RESULT: PASS`
- `node test/cli-serve.mjs` → `cli-serve: OK`（新增 22 条断言：-v/-h 端口无关、无参=status、start 幂等、restart 步骤、auth 6 位码/--token、stop 幂等）
- `npm run check` → `check-syntax: 57/57 files ok`

## 落点

- 新文件 `src/cli-control.mjs`（systemd 判定 / pidfile / probe / waitHealthy / start / stop / restart / status 取数）
- `bin/pi-hub.mjs`（命令面 + 5 个新命令 + pidfile + SIGTERM 硬闸）
- `src/server.mjs`（`close()` 断连接，这是 31 s→0.26 s 的关键一行）
- `src/help-text.mjs`、`README.md`、`web/tutorial.html`、`systemd/pi-hub.service`、`test/cli-serve.mjs`、gate A3/A4

## npm 发版状态（2026-12-06）

- registry 上 `pi-hub-server` 的 `latest` 还是 **0.4.2**（`npm view pi-hub-server version`）—— 0.5–0.7 从未发出，这就是本机
  `pi-hub` 还是老的「`-h` 撞端口」版本的原因。
- `npm-pub whoami` = `xuqianhui`（keyring token 有效），但 `npm-pub publish` 被 **EOTP** 挡住：该 token 是
  AUTH-AND-WRITES，需要一次性验证码。**发版这一步卡在人工 OTP**，命令：
  `npm-pub publish --otp=<6位码>`（或 `npm login` 后在同一窗口发）。
- **根因（用户定位）**：`~/.npmrc` 里那行是**字面旧 token**，把 `npm-pub` 的 keyring 注入盖掉了；改成
  `//registry.npmjs.org/:_authToken=${NPM_TOKEN}` 后 publish 一次通过。EOTP ≠ token 失效。
- **已发布（2026-12-06 15:19 CST）**：`npm view pi-hub-server version` → **0.8.0**，`dist-tags.latest` = 0.8.0；
  发布瞬间回 `Your package is being processed…`、dist-tags 约 3 min 后才动，期间重发会 `E409 Cannot publish over
  previously staged version`（不是失败，别重试别改名）。
- 从 registry 全新安装验证：`npm i -g --prefix $T pi-hub-server@0.8.0` → `pi-hub -v` = `pi-hub 0.8.0`。
- `git tag v0.8.0`（= 486d0a4）已推；CI `pack` job success，Release `v0.8.0` 资产 `pi-hub-server-0.8.0.tgz`；
  `master` push CI success。
