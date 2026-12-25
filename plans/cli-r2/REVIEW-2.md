## Review
- Correct: P1a 真闭合。独立造场景（临时 config + `hub.json={pid:sleep,port,host}` + 假 systemctl `MainPID=同一 pid`）跑 `stop --port` → **exit 1**、输出含「端口 … 上是 systemd 管的实例（MainPID 相同）」、靶进程**仍活**、假 systemctl 日志**只有 1 条只读 `--user show pi-hub -p LoadState …`**，0 条 start/stop/restart/enable/disable（守卫在 `src/cli-control.mjs:290-310`，判据 `sysd.usable && sysd.mainPid === info.pid`）。
- Correct: P1b 真闭合。`stop --host 127.0.0.1`（无 --port）走 pidfile 分支：无 pidfile → **exit 1** + 「没有临时实例 / 不带 --port 的 pi-hub stop」，且**整个日志文件都未生成**（连探测都没有）；有 pidfile 时真的 SIGTERM 掉靶进程、pidfile 清掉，0 次 `--user stop`。
- Correct: 修复没把正常路径锁死。假 systemctl 报 `MainPID=1`/`999999`（≠ pidfile pid）→ 真 detach 实例被停掉（exit 0、端口无应答、pidfile 已清）；再用**真 systemctl**（MainPID=1834730）跑一次 `start --port/stop --port` 同样 exit 0 并停干净。restart 同源：`restart --port` 在拒绕场景 exit 1 且**不再 spawn**。
- Correct: NB3 `install|uninstall --dry-run --unit`（无值）均 **exit 2** 并给用法话术；NB4 `startHub` 超时后 `cleaned:true`，伪造 hang 替身（永不监听）→ pid 1835900 事后**确实不存在**、`pgrep hang-serve` 为空，configDir 里只留空的 `hub.log`（无 pidfile 残留，因为 serve 只有 listen 成功才写 pidfile）。
- Finding: P2 `src/cli/restart.mjs:19` 文案「临时实例（不碰 systemd 单元）」不完全真实（`stopHub` 仍做一次只读 `systemctl show`），且括号嵌套成「（临时实例（不碰 systemd 单元），端口 4999）」；仅文案，不阻塞。
- Finding: P2 `src/cli/stop.mjs:15-16` systemdOwned 拒绕复用了「停止失败（systemd）→ 看 systemd 日志 journalctl」这条故障分支，读起来像故障排查而非「换个命令」的指路；不阻塞。
- Finding: P2 `src/help-text.mjs:108` 用法行仍写 `pi-hub stop [--port N]`，P1b 修好后 `--host` 也是临时实例口径，文档未同步；不阻塞。
- Finding: P2 `src/cli-control.mjs:290-310` 仍信任 pidfile：`mainPid !== info.pid` 时就 SIGTERM `info.pid`，若旧 `hub.json` 的 pid 已被别的进程复用会误杀无关进程（需「指针进程活着且非 MainPID」，真机不可达，实测 config 里 `hub.json` pid 正是 1834730）；不阻塞，可留作后续。
- Merge verdict: **OK with notes**（P1a/P1b 已实测闭合，无新副作用；4 条 P2 仅文案/低可达性）

VERDICT: PASS —— 两条 BLOCKING 用独立场景 + 真机端口 6768 双向复验为真闭合，未发现新副作用。

CLOSED:
1. P1a stop：`stop --port`（假 systemctl MainPID=sleep pid）→ exit 1 / 「systemd 管的实例」/ 靶进程活 / 日志 0 条变更类 systemctl ✅
2. P1a restart：同场景 `restart --port` → exit 1、靶进程活、无 systemctl stop/restart（只有 1 条只读 show）✅
3. P1b `stop --host 127.0.0.1`（无 --port）→ 走 pidfile 分支，无 pidfile 时 exit 1 + 指路，0 次 `--user stop`；有 pidfile 时真停掉 ✅
4. 正常路径未误锁：假 `MainPID=999999` 与真 systemctl 两种下 `stop --port` 都 exit 0、端口 down、pidfile cleared ✅
5. NB3 `install --dry-run --unit` / `uninstall --dry-run --unit`（无值）→ 均 exit 2 ✅
6. NB4 hang 替身 → `startHub` 15.1 s 超时后 `cleaned:true`，子进程 1835900 事后已消失，无残留（pidfile 不可达：serve 先 listen 后写）✅
7. 红线：MainPID **1834730 → 1834730**，`pgrep -af "pi-hub.mjs serve"` 全程仅 1834730，`is-active=active`；`git status --short` 与开工逐行一致 ✅

EVIDENCE: gate all=**0**（fails=0 skips=0，D1c 新项 PASS）｜selftest=**0**｜cli-serve=**0**｜install=**0**｜check=**0**（94/94）｜真机 `stop --port 6768`=**1**（拒绕，实例 active）｜`restart --port 6768`=**1**（拒绕、未换进程）。
MainPID 前后：**1834730 / 1834730**（`pgrep` 仅 1834730；临时实例/探针均已自行清理，无 `hub-*.json` 残留于真实 config）。