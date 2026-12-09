# LANE-smoke（cli-r2 契约 B：真 systemd 冒烟 + unit 名可注入）

**结论：完成** —— unit 名可注入（`PI_HUB_UNIT_NAME` / 隐藏 `--unit`），冒烟脚本 + 默认 SKIP 的测试壳落地，真冒烟本机 PASS；用户在跑的 `pi-hub` 实例全程未受影响（MainPID 1834730 前后一致）。

**gate**：`bash .pi/plans/cli-r2/gate.sh --lane smoke` → **0（PASS，fails=0 skips=0）**（B0 把其它 lane 的 10 个在飞文件计为忽略，不算越界）。

**文件清单**
- 新 `scripts/systemd-smoke.sh`：install → daemon-reload → start → health ≤20 s → hub.env 生效 → stop（端口无应答 + inactive）→ uninstall（unit 消失、token/settings 保留）；trap 无条件清临时 unit + daemon-reload（`--keep` 保留现场）；失败打 journal 末 30 行；外部命令全带 `timeout -k`。
- 新 `test/systemd-smoke.mjs`：默认打印 `SKIP（需要 PI_HUB_REAL_SYSTEMD=1 与真实 user systemd）` 并 exit 0；开关打开时 spawn 脚本并带回退出码。
- `src/cli-control.mjs`：保留 `export const UNIT = "pi-hub"`，新增 `unitNameOf(env)`；`systemdState/startHub/stopHub/restartHub/statusSnapshot` 默认 unit 改取它（detach lane 的 pidfile 逻辑一行未动）。
- `src/systemd-install.mjs`：`planInstall(opts.unitName)`、`renderUnit(..., unitName)`、`installSteps(unitName)`，新增 `serviceNameOf/bootServiceNameOf/bootTimerNameOf/unitFilesOf`；`SERVICE_NAME`/`UNIT_FILES` 保留为默认值导出。
- `src/cli/install.mjs` / `src/cli/uninstall.mjs`：隐藏 `--unit <name>`（校验 systemd 基本名，非法 exit 2），并落 `PI_HUB_UNIT_NAME` 让 cli-control 同口径。
- `src/help-text.mjs`：install/uninstall 各一行「（隐藏）--unit」（任务显式允许；不在 gate 的 smoke 名单内 → 计为「其它 lane 在飞」）。
- `README.md`：「部署与开机自启」末尾加「真 systemd 冒烟」4 行。`.pi/plans/cli-r2/LANE-smoke.md`（本文件）。

**自验末行**：`--help`→help=0；`node test/systemd-smoke.mjs`→skip=0（打印 SKIP）；`node test/install.mjs`→install=0（ALL PASS）；`gate --lane smoke`→gate=0（RESULT: PASS）；`npm run --silent check`→check=0（94/94 files ok）。另 `test/help-surface.mjs`、`test/cli-serve.mjs` 均 OK。

**真冒烟（跑了，PASS）**：`PI_HUB_REAL_SYSTEMD=1 bash scripts/systemd-smoke.sh` → `RESULT: PASS`（临时单元 `pi-hub-smoke-373483-23137.service`、端口 35147、临时 config；13 项全 PASS：health.listen.port 对、EnvironmentFile 生效、stop 后端口无应答 + inactive、uninstall 后 unit 消失、token/settings 保留）。

**用户实例读数（前/后）**：前 `is-active=active`、`pgrep -af "pi-hub.mjs serve"` = `1834730 .../bin/pi-hub.mjs serve`；后 `is-active=active`、`MainPID=1834730`、`pgrep` 仍只有 1834730（6768 实例未重启/未停止）；`~/.config/systemd/user` 无 `pi-hub-smoke-*` 残留，`list-units 'pi-hub-smoke-*'` 为空。

**待裁定 / 偏差**
1. 契约 §3.1「`systemctl --user show -p Environment` 里可见」在本机 systemd 259 上不成立：`show -p Environment` 只列 unit 自己的 `Environment=`，不含 `EnvironmentFile=` 的值（本机老 `pi-hub.service` 看得到是因为它手写了 `Environment=` 行）。脚本改为等价三重断言：`EnvironmentFiles` 指向临时 hub.env + `show -p Environment` 带值就直接认 + 读 `/proc/<MainPID>/environ`（systemd 合并后的真实进程环境）；`health.listen.port` 另独立证明 hub.env 生效。
2. 冒烟隔离要在 install **之前**把 `PI_HUB_CONFIG_DIR` 写进 `hub.env`：`install` 只写 HOST/PORT，否则临时单元会用 `~/.config/pi-hub` 跑（install 保留未知键）。
3. 一次性痕迹：隔离修好前那次失败运行里，临时单元误用用户 config，在 `~/.config/pi-hub/interrupted.json` 写了一条 `{"at":…,"reason":"SIGTERM","sessions":[]}`（空会话表，`/v1/admin/status` 只报 0 条被中断）；修好后两次重跑均只写临时目录，用户其它文件未动。
4. 未 commit、未发版（本 lane 不做）。
