# 迁移到另一台机器（checklist）

> 状态：现行（最后核实 2026-12-07）。适用：换主机 / 重建容器 / 备份恢复。

hub 的状态不在一个目录里：配置、凭据、会话库、上传文件、锁分属不同位置。
**只拷 `~/.config/pi-hub` 不够**，缺一项就会出现「连上了但列表空」「设备要全部重配」这类问题。

## 0. 先决条件（新机器）

1. 装 Node ≥ 20 与 `pi`；`pi` 必须能登录、能列模型（见 README「运行前提」）。
2. 装/启动 hub：`npm i -g pi-hub-server`（或源码 `npm link`）。
3. `pi-hub doctor` 末行出现 `models: N available` 再继续。

## 1. 必须迁移的

| 内容 | 源路径（默认） | 说明 |
|---|---|---|
| 主令牌 | `$PI_HUB_CONFIG_DIR/token` | 客户端 Bearer 的主令牌。**丢了就要重新配对/改客户端** |
| 已配对设备 | `$PI_HUB_CONFIG_DIR/devices.json` | 设备 token 只存 `sha256`，**不可从客户端反推**；丢了所有设备都要重新配对 |
| 监听配置 | `$PI_HUB_CONFIG_DIR/listen.json` | 端口/地址（env 会覆盖它，迁移后确认优先级） |
| 会话库 | `$PI_CODING_AGENT_SESSION_DIR`（默认 `<AGENT_DIR>/sessions`） | 会话 JSONL。**只读**扫描；迁移后确保路径存在且可读 |
| 项目级会话库 | 各项目 `.pi/settings.json` 的 `sessionDir` | 例如 `y700-elden/.pi/sessions`；hub 只对已有项目的 cwd 自动发现，新项目用 `PI_HUB_EXTRA_SESSION_DIRS` 显式列 |
| 上传/导出 | `$PI_HUB_UPLOAD_DIR`（默认 `~/.cache/pi-hub/uploads`） | 历史消息里的附件引用；旧的会被自动回收（默认 7 天），要留档先拷走 |

建议整体打包这两个目录（注意权限 0600/0700）：

```bash
tar -C "$HOME" -czf pi-hub-backup.tgz .config/pi-hub .cache/pi-hub/uploads
```

## 2. 只在 env 里、不落盘的（迁移后要重新设）

- `PI_HUB_TOTP_SECRET`、`PI_HUB_PUBLIC_URL`
- `PI_HUB_PROXY_SECRET` / `PI_HUB_PROXY_CIDRS` / `PI_HUB_PROXY_USER_HEADER` / `PI_HUB_TRUST_PROXY`
- `PI_HUB_ALLOW_CIDRS`、`PI_HUB_TRUST_FORWARDED_FOR`
- `PI_HUB_EXTRA_SESSION_DIRS`、`PI_CODING_AGENT_DIR`（若用了非默认 agent 根）
- `PI_HUB_REQUIRE_SIGNATURE`、`PI_HUB_NO_AUTH`

把用到的写进 systemd unit 的 `Environment=` 或 shell profile，别只留在上一次会话的历史里。

## 3. systemd unit 必须改的地方

出厂 `systemd/pi-hub.service` 是可移植模板，但**装之前**确认：

- `ExecStart` 指向新机器的 `pi-hub`（默认 `/usr/bin/env pi-hub serve`，PATH 里有才行）；
- `WorkingDirectory` 指向实际安装目录（若用源码运行）；
- 需要额外会话库/环境变量时加 `Environment=...` 或 drop-in：
  `~/.config/systemd/user/pi-hub.service.d/10-extra.conf`。

```bash
systemctl --user daemon-reload && systemctl --user restart pi-hub
systemctl --user status pi-hub --no-pager
```

## 4. 会话锁（跨机/容器重建后）

锁目录在 `$AGENT_DIR/session-locks/`（`AGENT_DIR` 见 README 环境变量）。锁的 `owner.json` 里有
`host` / `bootId` / `startTicks`：**换主机名或容器重建后旧锁会被判 `unknown`**，旧会话可能一直 409。
确认没有进程还在用那份会话后，删掉对应锁目录即可；或临时 `PI_HUB_NO_SESSION_LOCK=1` 排查。

```bash
ls "$AGENT_DIR/session-locks/"            # 看锁
rm -rf "$AGENT_DIR/session-locks/<hash>.lock"   # 确认无主后删
```

## 5. 迁移后自检

```bash
pi-hub doctor                          # pi/模型/会话库/锁来源
curl -s -H "authorization: Bearer $(cat "$PI_HUB_CONFIG_DIR/token")" \
  http://127.0.0.1:6768/v1/sessions | head -c 400   # total/truncated + 列表非空
```

客户端侧：确认地址/令牌仍是新机器；安卓/网页各开一个会话发一句话。
