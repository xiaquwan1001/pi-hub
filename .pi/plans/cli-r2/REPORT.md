# REPORT: cli-r2 — 临时实例语义 / 依赖减肥 / 真 systemd 冒烟（v0.22.1） — 2026-12-09

## 三条遗留 → 落地

| 事项 | 落地 | 数字/证据 |
|---|---|---|
| 真 force-detach 临时实例 | 显式 `--port/--host` = 临时实例：`start/restart` 一律 detach、`stop --port/--host` 只认该端口 pidfile；查到时 systemd 管的实例（MainPID 相同）则**零信号**、exit 1 指路 | 假 systemctl 下 `start --port` 的变更类 systemctl 调用 **0 次**；`stop --port` 后端口无应答 + pidfile 清 |
| 依赖减肥 | `pi-mailbox` 0.7.4 把 `pi-coding-agent` 的 peer 标 optional；pi-hub 依赖抬 `^0.7.4`/`^0.5.3` | 安装包数 **125 → 5**、`node_modules` **171 MB → 1.7 MB**、装包耗时 5.5 s → 0.2 s |
| 真 systemd 冒烟 | `scripts/systemd-smoke.sh`（`PI_HUB_REAL_SYSTEMD=1`）+ `test/systemd-smoke.mjs`（默认 SKIP，已进 CI） | 本机真跑 PASS：临时单元 `pi-hub-smoke-373483-23137`、13 项全过；用户 `pi-hub` MainPID 1834730 前后一致 |

## 复核（产出方之外，独立重跑）

- `REVIEW.md`（首轮）：**BLOCK** —— ①`stop --port <systemd 端口>` 会绕过 systemctl 直接 SIGTERM 掉 MainPID（旧 `hub.json` 回落 + `pidfileOnly` 只看 pidfile）；②`stop` 忽略 `--host`，与契约不一致
- 修复 lane：pidfileOnly 分支加**一次只读** `systemdState()`，`MainPID === info.pid` ⇒ 不发信号 + exit 1；`stop --host` 同口径；顺带 `--unit` 无值 exit 2、unit 名注入文案同口径、`startHub` 超时回收 detached 子进程
- `REVIEW-2.md`（复检）：**PASS** —— 自己造「旧 hub.json + 假 MainPID」场景验 exit 1 且靶进程活着（日志仅 1 条只读 `systemctl show`）；正常临时实例仍可停；NB4 伪造 hang 替身验 `cleaned:true` 且无残留
- 复检 P2 文案（restart 文案、stop 指路分支、`--help stop` 的 `--host`）已由 L0 一行修掉并实测

## 数字（可指回命令）

- `bash .pi/plans/cli-r2/gate.sh --all` → `fails=0 skips=0 RESULT: PASS`；`--selftest` → 注入「peer 未标 optional」必须 FAIL（自证会红）
- 全部相关单测 0；`npm run check` → `check-syntax: 94/94 files ok`
- `npm view pi-hub-server version` → 0.22.1；`npm view pi-mailbox version` → 0.7.4（peer optional）
- pi-plugins：`36e9e6c` + `de9d95b`，双推 origin/ustc，tag `pi-mailbox@0.7.4`，公开快照 `e733ecf`；`check-release-face` offline 16/0、`--verify-snapshot` 13/0、monorepo gate 33/0/4
- 发版：commit `152976a` → npm `+ pi-hub-server@0.22.1` → tag `v0.22.1` → tag CI **success** + Release `pi-hub-server-0.22.1.tgz`；master push CI success
- registry 全新装（`/tmp/v221`）：`added 4 packages in 856ms`、`npm ls --all` = **5**（含根）、`node_modules` **1.7 MB**、`pi-hub -v` = `pi-hub 0.22.1`、`update --check` → `已是最新 v0.22.1`

## 遗留（本批不做）

1. **旧 `hub.json` 的 pid 复用风险**：若旧 pidfile 里的 pid 已被无关进程复用（`mainPid !== info.pid`），`stop --port` 仍会 SIGTERM 它。真机不可达（当前 `hub.json` 的 pid 正是 MainPID），留待后续（可在 pidfile 里记 `startedAt` + 进程启动时间比对）。
2. `stopHub` 的 `systemdOwned` 拒绕目前只覆盖「mainPid 相同」；drop-in 改了 `ExecStart` 或 `--user` 权限受限时的兜底没覆盖。
3. pi-mailbox 0.7.4 的 `release.sh` 60 s registry 窗口不够（npm 异步处理约 3 min），tag 是手工补的；脚本里这个窗口值应改成「轮询到可见或 5 min」。
4. cli-r1 报告里另两条遗留（npm 0.18–0.21 断档、真 systemd 集成测试）中，断档已用 `npm deprecate 0.17.6` 处置；集成测试由本批冒烟脚本部分覆盖，CI 仍不跑真 systemd（runner 无 user session bus）。
