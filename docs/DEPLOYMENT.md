# 手工部署（systemd 用户单元 · T10/M2 最小化安装）

> maintenance-slim-r2 T5 + T10/M2（D8 §2 窄修订 / D17）：
> - 默认不代管用户服务，**仅显式 `pi-hub update` 装包成功后可重启已装单元**。安装、卸载及独立的
>   `start/stop/restart` 命令仍不变更 systemd 服务（旧自动化行为需显式 `PI_HUB_ENABLE_FROZEN_SYSTEMD_INSTALL=1`）。
> - `pi-hub install` 默认只写 own config（`~/.config/pi-hub/hub.env` 0600 / TOTP / TLS / settings 迁移）并打印
>   渲染好的 unit 正文；**加 `--write-unit` 才把单个 `pi-hub.service`（0644）写进 `~/.config/systemd/user/`**，
>   仍然零 `systemctl`。目标已存在且内容不同**默认不覆盖**，写 `pi-hub.service.new` + 打印 diff。
> - `pi-hub uninstall` 仍只打印手工步骤：**不删 unit、不调 `systemctl`**。
> - blue/green 前门热更新默认停用（`PI_HUB_ENABLE_FROZEN_HOTUPDATE=1` 才恢复旧路径）。

## 1. 生成渲染好的 unit（不落盘、不调 systemctl）

```bash
pi-hub install --dry-run            # 打印渲染好的 pi-hub.service + hub.env 全文（零落盘、零 systemctl）
pi-hub install --dry-run --show-secret   # 同上，但打印 hub.env 里真实的 PI_HUB_TOTP_SECRET
pi-hub install --host 0.0.0.0 --port 6768   # 只写 hub.env（0600）+ settings 迁移 + 可选 TOTP/TLS
pi-hub install --write-unit         # 另外把单个渲染好的 unit 写到 ~/.config/systemd/user/pi-hub.service
```

- `--dry-run`（`--print` 同义）零落盘、零 `systemctl`/`loginctl`；打印 hub.env 时默认把
  `PI_HUB_TOTP_SECRET=<真值>` 遮成 `PI_HUB_TOTP_SECRET=<redacted>`，只有显式 `--show-secret` 才显示真值
  （方便贴工单/截图；`plan` 本身不变）。
- 不加 `--write-unit` 时，非 dry-run 的 `install` 也**不会**写 `~/.config/systemd/user/`，也不会调用任何
  `systemctl --user` 变更命令。

## 2. 安装 unit（M2：`--write-unit` 写文件，仍需手工启用）

### 2.1 自动写文件（推荐，仍零 systemctl）

```bash
pi-hub install --host 0.0.0.0 --port 6768 --write-unit
# 现在 unit 文件已在 ~/.config/systemd/user/pi-hub.service（0644），但服务还没生效 —— 手工执行：
systemctl --user daemon-reload
systemctl --user enable --now pi-hub.service
```

`--write-unit` 的精确语义：

| 目标 `~/.config/systemd/user/pi-hub.service` | 行为 |
|---|---|
| 不存在 | 写入（0644），打印 `WROTE <path>` |
| 已存在且内容相同 | 不重写（权限不符只 `CHMOD`），打印 `SKIP ...（已是同内容，未重写）` |
| 已存在且内容不同 | **不覆盖**，写 `pi-hub.service.new`（0644）+ 打印 unified diff；可重复运行（`.new` 同内容不重写） |

- 看完 diff 自己合并/替换；或删掉旧 unit 后重跑 `pi-hub install --write-unit`。新 unit 再由你手工
  `systemctl --user daemon-reload`。绝不删用户手写的 `pi-hub.service.d/*.conf` drop-in。
- `--write-unit` **不与 `--force` 同用**：`--force` 只表示 `--totp` 轮换 / `--tls-init` 重生（会换 TOTP 凭据或
  TLS 指纹），不会、也不能用来覆盖 unit（两者同用 exit 2）。
- `--write-unit` 仍**不调用任何 `systemctl`/`loginctl`、不做 `daemon-reload`、不 enable/start/stop/restart**。

### 2.2 手工粘贴（不加 `--write-unit`）

把 `pi-hub install --dry-run` 打印的 unit 正文（`__NODE__`/`__ENTRY__`/`__HOME__`/`__CONFIG_DIR__`
已替换成本机绝对路径）写到：

```bash
mkdir -p ~/.config/systemd/user
$EDITOR ~/.config/systemd/user/pi-hub.service      # 粘贴打印出的 [Unit]/[Service]/[Install]
systemctl --user daemon-reload
systemctl --user enable --now pi-hub.service
```

- **不要**把 `ExecStart` 改成 `/usr/bin/env pi-hub`：本机可能有多套 node/pi-hub 前缀，PATH 上那份未必是
  这份代码；绝对路径是安全/排障前提。
- unit 必须显式给 `PATH`（模板已带，与真人 shell 同源；`adb-guard` 排在 `%h/.pi/agent/bin` 之前）。
- `hub.env` 权限保持 **0600**；它由 `EnvironmentFile=-__CONFIG_DIR__/hub.env` 引入，优先级高于 `listen.json`。
- unit 权限 **0644**（不含 secret；secret 只在 `hub.env`）。
- 开机无人登录也要起：`sudo loginctl enable-linger $USER`（手工做，`install` 不代跑 sudo）。

## 3. 守护参数、日志与启动策略

- `Restart=always` + `RestartSec=3` + `StartLimitIntervalSec=60` + `StartLimitBurst=5`
  （不用 `on-failure`：历史上实测崩溃后脱管 28 s）；`TimeoutStopSec=15`（hub 自己有 3 s 硬闸）。
  `systemctl --user stop` 仍能真停（手动 stop 不触发 restart）。
- 模板**不设** `StandardOutput=` ⇒ 默认进 journal：
  `journalctl --user -u pi-hub -n 200 --no-pager`、`journalctl --user -u pi-hub -f`。
- 只有 `pi-hub start` 的 detach 路径才写 `$CONFIG_DIR/hub.log`（0600，带轮转）；两种日志不要混淆。

## 4. 启动/停止/升级/回滚边界

- 基本 CLI 保留：`pi-hub start` / `stop` / `status` / `web` / `token`（可操作本进程/临时实例）。
- 已装 systemd 单元时，日常启停/重启用 `systemctl --user start|stop|restart pi-hub`。
- **升级**：`pi-hub update` 确认、装包、核对 PATH 后，对已装单元执行一次 `systemctl --user restart pi-hub`
  （自定义名取 `PI_HUB_UNIT_NAME`），再等 `/v1/health` 确认运行版本。失败时不会另起后台进程。
  显式 `--port` / `--host` 只针对临时实例；前门模式不重启单实例。
- **需先合并部署配置时**：`pi-hub update --yes --no-restart` 装包 → `pi-hub install --write-unit`（刷新 hub.env/settings，
  unit 模板若变了只写 `pi-hub.service.new`，不覆盖你改过的旧 unit）→ 手工 `systemctl --user restart pi-hub`。
  升级后看 `pi-hub status` 的版本/随附组件读数。
- **回滚**：`npm i -g pi-hub-server@<old-version>` → 手工 `systemctl --user restart pi-hub`。`hub.env` 与 unit 不含
  版本号；settings 只增字段；数据面无 schema 迁移（`token`/`devices.json`/`settings.json`/`boot-sessions.json` 不变）。
- **unit 漂移**：升级后 unit 不会自动覆盖。用 `pi-hub install --dry-run`（默认遮 secret）打印当前模板与已装
  `~/.config/systemd/user/pi-hub.service` 比对；有 `<unit>.new` 就按上面的 diff 流程合并。
- `POST /v1/admin/restart` 在 hub 自己进程内 reexec（不碰 systemd unit）。
- 前门 blue/green 热更新已冻结：不再安装 `pi-hub-front` / `pi-hub@` / watchdog；需要零停机切色请自备进程管理器
  （旧代码仍在 `scripts/hotupdate/`，仅供显式解冻的旧部署）。

## 5. 卸载

```bash
systemctl --user disable --now pi-hub.service
rm ~/.config/systemd/user/pi-hub.service
systemctl --user daemon-reload
pi-hub uninstall --purge            # 只删 own config：hub.env / update-cache.json
```

`pi-hub uninstall` 默认**不删 unit、不调 `systemctl`**，只打印上述手工步骤（即使 unit 是 `install --write-unit`
写的也不删——删除共享 user 单元由你手工确认）；`token` / `devices.json` / `settings.json` /
`boot-sessions.json` 一律保留（凭据与用户数据不属运维层）。

## 6. 冒烟与安全默认

- 单测（假 `systemctl`/`loginctl` + 临时 HOME/XDG/config）：`node test/install.mjs`、`node test/cli-serve.mjs`（含升级重启）。
- 真 systemd 冒烟（**只有显式** `PI_HUB_REAL_SYSTEMD=1` 才跑）：`bash scripts/systemd-smoke.sh`
  ——临时单元名 `pi-hub-smoke-<pid>-<rand>` + 临时 `PI_HUB_CONFIG_DIR` + 随机端口 + `trap` 清理；
  它用 `install --write-unit` 写临时 unit，再由脚本自己 `systemctl --user` 启停临时单元；
  第 5 步验的是「`uninstall` 不删 unit（只打印手工步骤）、token/settings 保留」。
  不对真实 `pi-hub.service` 做 `enable/start/stop/restart`。
