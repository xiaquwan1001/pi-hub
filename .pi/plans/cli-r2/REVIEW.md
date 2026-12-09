# REVIEW cli-r2（独立复核，只读；2026-12-09）

`VERDICT: BLOCK` —— 三条 lane 的 gate/测试我全部独立重跑为绿（deps 的真包数也亲自 `npm pack` 验过），但契约 A 的「`stop --port` 只认 pidfile」在**真机现状**下会绕过 systemd 直接 SIGTERM 掉用户正在跑的 `pi-hub` 主进程（本机 `~/.config/pi-hub/hub.json` 正是 pid 1834730 / port 6768，本 diff 新加的回落读法把它当作「临时实例」）。修一处即可放行。

## BLOCKING
1. **P1 `stop --port <systemd 端口>` 不再走 systemctl，而是 SIGTERM 掉 systemd 的 MainPID** — `src/cli-control.mjs:117`（旧 `hub.json` 端口匹配即采用）+ `:280-283`（`pidfileOnly` 只看 pidfile）+ `src/cli/stop.mjs:8`。证据：`readPidFile(~/.config/pi-hub, 6768)` → `{pid:1834730,...}`；用临时 config 复刻「旧 hub.json 指向一个活进程」后 `stop --port 6955` → **exit 0、0 次 systemctl、假 pid 被 SIGTERM**。真实后果：用户 `pi-hub stop --port 6768`（0.22.0 的 systemd hub 已经写了 `hub.json`）会让 MainPID 1834730 被直接杀掉、cgroup 不清理、systemd 记成「干净退出」不重启，而输出还是「已停止（pid 已 SIGTERM…）」——与本批红线「不许误停用户实例」和「不碰 systemd」的文案相反；`restart --port 6768`（`restart.mjs:12`）同源，会把被守护的服务悄悄换成无守护的 detached 进程。**最小修**：`stopHub` 的 `pidfileOnly` 分支在拿到 `info` 后做**一次只读** `systemdState()`，若 `usable && mainPid === info.pid` 就返回「端口 P 上是 systemd 管的实例（MainPID 相同）→ 用不带 --port 的 pi-hub stop」并 exit 1（只读探测，仍满足 D1「0 次变更类 systemctl」）。
2. **P1 `stop` 忽略 `--host`，与契约 §2「显式 --port **或 --host** = 临时实例」不一致** — `src/cli/stop.mjs:8` 只有 `ctx.has("--port")`（`start.mjs:16` / `restart.mjs:12` 都是两个都看）。`pi-hub stop --host 127.0.0.1` 会落到 `systemctl --user stop pi-hub`。**最小修**：`pidfileOnly = ctx.has("--port") || ctx.has("--host")`，并补一条测试。

## NON-BLOCKING
1. `src/cli/restart.mjs:17` 传 `{ unit: UNIT }` 覆盖了 `unitNameOf(env)`：设了 `PI_HUB_UNIT_NAME=foo` 时提示写 `systemd pi-hub.service`、探测的也是 `pi-hub`，而 `restartHub` 内部用的是 `foo`。改成 `systemdState({})` 同口径。
2. `start.mjs:40` / `stop.mjs:25` 文案硬编码 `UNIT`（同样在 unit 名注入时名不符实，仅文案）。
3. `install --dry-run --unit`（不带值）被静默忽略 → 落回 `pi-hub.service`；同名字面量应 exit 2，与 `--unit ''`/`a/b` 一致。
4. `startHub` 在 `waitHealthy` 超时后不回收已 spawn 的 detached 子进程（`cli-control.mjs:257-262`，closest 到 l.241 起）：失败后端口上可能残留一个半死的 serve。老问题，但 `forceDetach` 成了文档主路径后更容易撞上。
5. `pidFile(configDir, port)` 不做数值校验（`node -e` 直接调 `pidFile(dir,'../../evil')` → 越出 config 目录）。当前所有调用点都经 `Number()`，不可达；建议加 `Number.isInteger` 断言防将来。
6. 非默认 `--unit foo` 时 `hub.env` 的注释仍写 `pi-hub.service`（`renderUnit` 只作用于 unit 模板）——仅注释误导。
7. 任务里的 `node bin/pi-hub.mjs doctor` 已不存在（0.22.0 命令面收敛删掉了，exit 0 + `unknown command`）；我用 `import 'pi-session-integrity/core'`（`CORE_API_VERSION=3`、57 个导出）与 `pi-mailbox/contract`（16 个导出）替代验证。
8. `LANE-deps.md` 的对照值（125→4 包 / 452 KB）与我实测不符（125→**5 包 / 1.7 MB**）；CHANGELOG 写的 5 包 / 1.7 MB 才对，lane 报告该改成实测值。

## EVIDENCE（逐条命令 + 退出码）
- `bash .pi/plans/cli-r2/gate.sh --all` → `fails=0 skips=0 RESULT: PASS`，**gate=0**（14+6+5 项全 PASS，含 D1「0 次 systemctl」）
- `bash .pi/plans/cli-r2/gate.sh --selftest` → `selftest PASS：坏值被拦下`，**selftest=0**（确有判别力）
- `node test/{cli-serve,help-surface,update-cli,install,systemd-smoke,reach,web-model,changelog,update-check}.mjs` → 全 **0**；`channellog` 无此测试（MISSING，非缺陷）
- `npm run --silent check` → `check-syntax: 94/94 files ok`，**check=0**；`node bin/pi-hub.mjs -v` → `pi-hub 0.22.1`
- 阴性 1：临时 `PI_HUB_CONFIG_DIR` + 假 systemctl → `stop --port 6768` **exit=1**、`sctl.log` 空（0 次 systemctl）、未写任何 pidfile；**MainPID 1834730 前后一致**
- 阴性 2：随机端口 41759 + 假 systemctl（LoadState=loaded）→ `start --port` exit=0，**0 次 systemctl**、`hub-41759.json` 0600 存在、health 有应答；`stop --port` exit=0 → 端口无应答、pidfile 已清；6768 仍 `active`
- 阴性 3：`readPidFile` 旧 `hub.json` port 匹配→采用、不匹配→null、新文件优先、不迁移不删，与 PLAN §2.1 一致；坏 JSON / 无 pid → null
- 阴性 4：`install --dry-run` 默认 `pi-hub.service`；`--unit foo` → `foo.service`/`foo-boot.{service,timer}`（`Requires=foo.service`）；`--unit a/b`、`--unit ''`、`--unit .service` 均 **exit 2**；`uninstall --dry-run` 默认仍列 `pi-hub.*`
- 阴性 5：`grep -nE "disable --now pi-hub([^-a-z]|$)" scripts/systemd-smoke.sh` → 无输出（rc=1）；脚本 `PI_HUB_REAL_SYSTEMD != 1` 时先 SKIP + usage exit 0；`node test/systemd-smoke.mjs` → SKIP **0**；**真冒烟实跑** `PI_HUB_REAL_SYSTEMD=1 bash scripts/systemd-smoke.sh` → `RESULT: PASS`（15 项），之后 `~/.config/systemd/user` 无 `*smoke*` 残留、无 wants 悬空链接、无多余 serve 进程
- 阴性 6：`npm pack` → 空目录 `npm i` → `npm ls --all --parseable | wc -l` = **5**（≤20），`du -sh node_modules` = 1.7M；装出来的包 `import 'pi-session-integrity/core'`（CORE_API_VERSION 3）/`'pi-mailbox/contract'` 均解析成功，`./node_modules/.bin/pi-hub -v` = 0.22.1
- 阴性 7：`status --port 6768` exit=0（系统运行中、pid 1834730、v0.22.0 实例）；`token --pair --approve 123456 </dev/null` **exit=1** 且拒绝（无 TTY）
- 发布口径：`parseChangelog[0]` = `0.22.1 / 2026-12-09 / 4 items`，`package.json` = 0.22.1，`update --notes` 首段 `本版 v0.22.1` —— 三者一致
- 只读性：复核后 `git status --short` 与开始时逐行一致，未 commit/checkout/stash，临时目录已删

## INIT / 回归
用户实例 `systemctl --user show pi-hub -p MainPID`：**前 1834730 → 后 1834730**；`pgrep -af "pi-hub.mjs serve"` 全程只有 1834730；`is-active=active` 未变。
