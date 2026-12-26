# 手工部署（systemd 用户单元）

> maintenance-slim-r2 T5 起，**hub 不再写入/启用/重启共享 user 服务**：`pi-hub install` 只生成配置
> （`~/.config/pi-hub/hub.env` / TOTP / TLS / settings 迁移）并打印渲染好的 unit 模板；unit 由你手工安装、
> 手工 `systemctl --user` 管理。旧自动化行为冻结在显式开关 `PI_HUB_ENABLE_FROZEN_SYSTEMD_INSTALL=1` 之后。
> 同时冻结的还有 blue/green 前门热更新（`PI_HUB_ENABLE_FROZEN_HOTUPDATE=1` 才启用旧路径）。

## 1. 生成渲染好的 unit（不落盘、不调 systemctl）

```bash
pi-hub install --dry-run            # 打印 ~/.config/systemd/user/pi-hub.service + hub.env 全文
pi-hub install --host 0.0.0.0 --port 6768   # 只写 hub.env（0600）+ settings 迁移 + 可选 TOTP/TLS
```

`--dry-run` 零落盘、零 `systemctl`/`loginctl`。非 `--dry-run` 的 `install` 也**不会**写
`~/.config/systemd/user/` 或调用任何 `systemctl --user` 变更命令。

## 2. 手工安装 unit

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
- 开机无人登录也要起：`sudo loginctl enable-linger $USER`（手工做，`install` 不代跑 sudo）。

## 3. 启动/停止/升级边界

- 基本 CLI 保留：`pi-hub start` / `stop` / `status` / `web` / `token`（可操作本进程/临时实例）。
- 已装 systemd 单元时，**启停/重启 unit 由你手工执行** `systemctl --user start|stop|restart pi-hub`；
  hub CLI 不再自动调用 `systemctl --user` 变更共享 user 服务（只保留只读探测，用于归属判断与 `status`）。
- 升级：`pi-hub update --yes --no-restart` 装包后，手工 `systemctl --user restart pi-hub`（或自己用
  `pi-hub start/stop` 起 detach 实例）。`POST /v1/admin/restart` 在 hub 自己进程内 reexec（不碰 systemd unit）。
- 前门 blue/green 热更新已冻结：不再安装 `pi-hub-front` / `pi-hub@` / watchdog；需要零停机切色请自备进程管理器
  （旧代码仍在 `scripts/hotupdate/`，仅供显式解冻的旧部署）。

## 4. 卸载

```bash
systemctl --user disable --now pi-hub.service
rm ~/.config/systemd/user/pi-hub.service
systemctl --user daemon-reload
pi-hub uninstall --purge            # 只删 own config：hub.env / update-cache.json
```

`pi-hub uninstall` 默认不删 unit、不调 `systemctl`，只打印上述手工步骤；`token` / `devices.json` /
`settings.json` / `boot-sessions.json` 一律保留（凭据与用户数据不属运维层）。
