# LANE install — systemd/CLI 职责划分 + install/uninstall

**结论**：install/uninstall 真实现落地并全绿；unit 写绝对 `__NODE__ __ENTRY__`、启动环境进 hub.env、`--dry-run` 零落盘零 systemctl；uninstall 只删自己写的单元，凭据/设置一律保留。

**gate**：`gate.sh --lane install` → **0**（I1 模板+模块齐 / I2 test/install.mjs / I3 `--dry-run` 零落盘 / I4 绝对路径）；`npm run check` → **0**（93/93）；test/install.mjs 末行 `ALL PASS`。

**文件**：`src/systemd-install.mjs`(新)、`src/cli/install.mjs`、`src/cli/uninstall.mjs`、`systemd/pi-hub.service.in`(新)、`systemd/pi-hub-boot.service.in`(新)、`systemd/pi-hub-boot.timer.in`(新)、`systemd/pi-hub.service`、`test/install.mjs`(新)、`src/help-text.mjs`（仅 install 条：`--max-live reset`、`--totp [--force]`）、本文件。

**渲染样本**（`install --dry-run --host 0.0.0.0 --port 6790`，绝对路径按本机）：
```
[Unit]
StartLimitIntervalSec=60
StartLimitBurst=5
[Service]
ExecStart=/home/xuqianhui/.local/share/fnm/node-versions/v24.22.0/installation/bin/node /home/xuqianhui/pi-hub-suite/pi-hub/bin/pi-hub.mjs serve
WorkingDirectory=/home/xuqianhui
Restart=on-failure / RestartSec=3 / TimeoutStopSec=15
EnvironmentFile=-%h/.config/pi-hub/hub.env
Environment=PATH=%h/.pi/agent/bin:…:/bin
Environment=PI_HUB_IDLE_MS=600000
[Install] WantedBy=default.target
```
**hub.env 样本**（首次安装 + `--host/--port`，0600）：
```
# pi-hub 启动环境（由 `pi-hub install` 写；pi-hub.service 用 EnvironmentFile=- 读它）
# 每行 KEY=VALUE；这里写的值优先于 listen.json，改完 systemctl --user restart pi-hub。
PI_HUB_HOST=0.0.0.0
PI_HUB_PORT=6790
```
**职责划分（PLAN §4.1 逐项）**：守护/崩溃重启/停超时 → **PASS**（Restart/TimeoutStopSec/StartLimit*）；开机自启+linger → **PASS**（WantedBy=default.target；只提示 `sudo loginctl enable-linger`，不 sudo）；启动环境 → **PASS**（hub.env + `EnvironmentFile=-`，不删 drop-in/`environment.d`）；日志 → **PASS**（未改：journald / detach 仍 hub.log）；启动顺序 → **PASS**（After/Wants=network-online.target）；开机拉会话 → **PASS**（timer 90s → oneshot `boot --wait-ready 60s`，`Requires=`+`After=pi-hub.service`，仅 boot-sessions.json 存在时装）；更新检查 → **PASS**（未加 update.timer）；自我更新 → **PASS**（unit 只留注释，装包仍归 `pi-hub update`，hub 内 `/v1/admin/update` 未动）；白名单判定 → **PASS**（src/boot.mjs 未动）。

**待裁定分歧**：
1. `--purge` 我按 PLAN §4.2 + 帮助文案删了 `hub.env` **和** `update-cache.json`（任务书只写 hub.env）——若只要 hub.env 请裁定。
2. `--max-live reset` 按裁决只删 settings.json 的 maxLive；若用户曾 `install --max-live N`，hub.env 里的旧种子仍生效（是否要连带删那行，待裁定）。
3. `WorkingDirectory=__HOME__` 渲染成安装时的绝对 $HOME（换用户需重跑 install）；未跑真机 `systemctl`/`loginctl`（测试全用假脚本，未改动本机单元）。
