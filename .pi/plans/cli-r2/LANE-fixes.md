# LANE-fixes：REVIEW BLOCK（cli-r2）修复报告

结论：BLOCKING 2 条 + NB1/NB2/NB3/NB4 全修，未加新功能；gate=0、selftest/check/test 全绿、用户 MainPID 未变。

- gate：`bash .pi/plans/cli-r2/gate.sh --all` → **gate=0**（fails=0 skips=0；D1c 新增项 PASS）
- P1a stop --port 误杀 systemd MainPID：`src/cli-control.mjs:294-305`（pidfileOnly 分支只读 `systemdState()`，`mainPid===info.pid` ⇒ 不发信号、返回 `systemdOwned`/错误）；`src/cli/stop.mjs:9` 同口径；restart 经 `stopHub` 继承拒绕，`cli-control.mjs:356-358` 把 `stopped.error` 透传进 steps/返回值。
- P1b stop 忽略 --host：`src/cli/stop.mjs:9` 改为 `ctx.has("--port") || ctx.has("--host")`（与 start/restart 同口径）。
- NB1 unit 名注入：`src/cli/restart.mjs:17` 改 `systemdState({})`（走 `unitNameOf(env)`），文本 `:18` 同步 `unitNameOf()`。
- NB2 文案硬编码：`src/cli/start.mjs:40`、`src/cli/stop.mjs:26` 改 `unitNameOf()`；`UNIT` 不再被这三处引用。
- NB3 `--unit` 无值：`src/cli/install.mjs:74-77`、`src/cli/uninstall.mjs:38-45` → exit 2（末尾无值/后接 flag 都拦）。
- NB4 startHub 超时残留：`src/cli-control.mjs:259-268` detach 失败时 `terminatePid(pid,{timeoutMs:3000})`，返回带 `cleaned:true/false`；成功路径未变。
- 测试：`test/cli-serve.mjs` 新增 4c3b（stop --host 不调 systemctl stop）、4c5（旧 hub.json=假 MainPID → exit 1/含「systemd 管的实例」/sleep 靶进程活着/0 次变更类 systemctl）、4f（install --unit 无值 exit 2）。
- 失败演示（临时改回旧实现后跑 `node test/cli-serve.mjs`）：5 条新断言转红——`stop --host … exit 0 + --user stop pi-hub`；`stop --port … exit 0 已停止（pid 已 SIGTERM）`、靶进程被 SIGTERM；`install --dry-run --unit` exit=0。恢复后 `cli-serve: OK`。`uninstall --dry-run --unit` 旧实现同点验：新实现 exit=2。
- 自验：`node test/cli-serve.mjs`=0；`node test/install.mjs`=0（ALL PASS）；`bash gate.sh --all`=0；`npm run --silent check`=0（94/94）。
- 用户实例：`systemctl --user show pi-hub -p MainPID` **前 1834730 → 后 1834730**；`pgrep -af "pi-hub.mjs serve"` 仍只有 1834730。全部测试在临时 `PI_HUB_CONFIG_DIR` + 假 systemctl 下跑。
- 只读/边界：未 commit，`git diff --cached` 为空；改动限于 cli-control、cli/{stop,restart,start,install,uninstall}、test/cli-serve.mjs、gate.sh（本文件）。
- 待裁定：NB4 只回收进程、不清理可能残留的 pidfile（未在任务清单内，未做）；restart 文案 `restart.mjs:18` 属 NB2 同类，顺手统一为 `unitNameOf()`。
