# 迁移到另一台机器（checklist）

> 状态：现行（最后核实 2026-12-18）。适用：换主机 / 重建容器 / 备份恢复。
> 现行发布形态：npm `pi-hub-server`（内置 `packages/web/dist` 与 `packages/protocol/`；运行期无 npm 依赖）+ 安卓 GitHub Release；旧独立 web / protocol 仓已并入 server、只读归档（npm 旧包待 deprecate）。

hub 的状态不在一个目录里：配置、凭据、会话库、上传文件、owner 指针分属不同位置。
**只拷 `~/.config/pi-hub` 不够**，缺一项就会出现「连上了但列表空」「设备要全部重配」这类问题。

## 命令面变更（旧命令 → 新入口）

这一版把 CLI 收敛到 10 条对外命令（`status/start/restart/stop/web/token/update/install/uninstall/help`+`version`）。
旧名一律 `exit 2 + unknown command`，脚本/别名/文档里的旧写法按这张表换：

| 旧名 | 新入口 |
|---|---|
| `pi-hub auth` / `pi-hub pair-code` | `pi-hub start`（默认已打配对码）或 `pi-hub token --pair` |
| `pi-hub auth --token` | `pi-hub token` |
| `pi-hub pair`（待批准列表） | `pi-hub token --devices`（待批准列表并入设备视图） |
| `pi-hub pair --approve/--deny <code> [--force]` | `pi-hub token --pair --approve/--deny <code> [--force]` |
| `pi-hub devices [--revoke]` | `pi-hub token --devices [--revoke <id\|name>]` |
| `pi-hub web-sessions [--revoke]` | `pi-hub token --web [--revoke <id\|all>]` |
| `pi-hub doctor` | `pi-hub status --doctor` |
| `pi-hub listen [--host/--port/--reset]` | `pi-hub install --host/--port`（长期）/ `pi-hub start --host/--port`（临时）；`--reset` 不再提供 |
| `pi-hub settings [--max-live N]` | `pi-hub install --max-live N`；读值看 `pi-hub status` |
| `pi-hub totp setup` / `pi-hub totp verify <code>` | `pi-hub install --totp` / `pi-hub install --totp --verify <code>` |
| `pi-hub tutorial` | `pi-hub web --tutorial` |
| `pi-hub changelog [--since <ver>] [--json]` | `pi-hub update --notes [--since <ver>]` / `pi-hub update --json` |
| `pi-hub sessions` | 删除（状态与网页/App 列表已覆盖） |
| `pi-hub web-login` / `server` / `service` / `sessions-index` | 删除（旧别名） |

### 行为变化（迁移时会撞到的四件事）

- **`start` 现在会打配对码**：以前要单独敲一条命令才出 6 位码；现在 `pi-hub start` 成功收尾就把码打出来，
  过期/用掉后再 `pi-hub token --pair`。
- **`token` 成了凭据/设备命令族**：无参 = 主令牌；`--pair` 生成/批准配对码；`--devices` 设备台账（待批准并入）；
  `--web` 网页会话与吊销。“要凭据”和“配对”不再各占一条命令。
- **`listen` 被 `install` 取代**：监听地址的长期落点从 `listen.json` 变成 `~/.config/pi-hub/hub.env`
  （unit 以 `EnvironmentFile=` 引入）。优先级仍是 env 压 `listen.json`，所以旧文件不会把新配置盖回去，
  但它自己也不再是配置入口：改地址用 `pi-hub install --host … --port …`，临时一次用 `pi-hub start --host … --port …`。
- **`sessions` 命令删了**：命令行不再列会话，看网页抽屉或 App 列表（`GET /v1/sessions` 不变）。

## 0. 先决条件（新机器）

1. 装 Node ≥ 22.19 与 `pi`；`pi` 必须能登录、能列模型（见 README「运行前提」）。
2. 装/启动 hub：`npm i -g pi-hub-server@latest`（网页静态面 `packages/web/dist` 与协议契约 `packages/protocol/` 随包内置；或源码 `npm link`）。
3. `pi-hub status --doctor` 末行出现 `models: N available` 再继续。

## 1. 必须迁移的

| 内容 | 源路径（默认） | 说明 |
|---|---|---|
| 主令牌 | `$PI_HUB_CONFIG_DIR/token` | 客户端 Bearer 的主令牌。**丢了就要重新配对/改客户端** |
| 已配对设备 | `$PI_HUB_CONFIG_DIR/devices.json` | 设备 token 只存 `sha256`，**不可从客户端反推**；丢了所有设备都要重新配对 |
| 监听配置 | `$PI_HUB_CONFIG_DIR/listen.json` | 端口/地址（env 会覆盖它，迁移后确认优先级） |
| 会话库 | `$PI_CODING_AGENT_SESSION_DIR`（默认 `<AGENT_DIR>/sessions`） | 会话 JSONL。**只读**扫描；迁移后确保路径存在且可读 |
| 项目级会话库 | 各项目 `.pi/settings.json` 的 `sessionDir` | 例如 `y700-elden/.pi/sessions`；hub 只对已有项目的 cwd 自动发现，新项目用 `PI_HUB_EXTRA_SESSION_DIRS` 显式列 |
| 上传/导出 | `$PI_HUB_UPLOAD_DIR`（默认 `~/.cache/pi-hub/uploads`） | 历史消息里的附件引用；T5 起自动 TTL/个数/总量回收冻结关闭（固定不自动删，无 env 旋钮）；要清理自行处理 |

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

唯一模板是 `systemd/pi-hub.service.in`（仓库里不再放渲染好的 unit 抄本），**装之前**确认：

- 启动命令与绝对路径由 `pi-hub install` 渲染（`ExecStart=<node> <entry> serve`，不靠 PATH 找命令）；
  手改过 unit 的，新机器上直接 `pi-hub install --dry-run` 看渲染结果（加 `--write-unit` 才落盘到
  `~/.config/systemd/user/pi-hub.service`，已存在且不同只写 `.new`），再用 drop-in 放自己的东西；
- `WorkingDirectory` 指向实际安装目录（若用源码运行）；
- 环境变量进 `~/.config/pi-hub/hub.env`（`install` 写）或 drop-in：
  `~/.config/systemd/user/pi-hub.service.d/10-extra.conf`（`install` 绝不删这类文件）。

```bash
pi-hub install --write-unit        # 写 hub.env + 单个 unit（0644）；仍零 systemctl
systemctl --user daemon-reload && systemctl --user enable --now pi-hub.service   # 手工
systemctl --user status pi-hub --no-pager
```

## 4. 写保护（跨机/容器重建后）

写保护只有一份真源：`pi-session-integrity` 的 **owner 指针**，在
`$AGENT_DIR/session-integrity/owners/<key>.owner.json`（`AGENT_DIR` 见 README 环境变量）。
指针记 `pid` / `startTime` / `updatedAt`（心跳 TTL 45 s）：**换主机名或容器重建后 pid 与 starttime
都对不上，指针会被判死并由新进程接管**（不再有「旧锁把会话永久 409」的情形）。

排查时看指针与 owner 是谁：

```bash
ls "$AGENT_DIR/session-integrity/owners/"                         # 有哪些会话被认领
pi-session-integrity owner <session.jsonl> --json                 # 谁在写（pid / startTime / 新鲜度）
rm -f "$AGENT_DIR/session-integrity/owners/<key>.owner.json"      # 确认无人在写后再删
```

`pi-hub status --doctor` 会打 `write guard: owner pointer` 与 `session-integrity core: <状态>`；
`core` 解析不到时写保护退化为 fail-open（无指针 ⇒ 接管 spawn），此时与桌面**可能双写**，先修依赖。

## 5. 迁移后自检

```bash
pi-hub status --doctor                 # pi/模型/会话库/写保护来源
curl -s -H "authorization: Bearer $(cat "$PI_HUB_CONFIG_DIR/token")" \
  http://127.0.0.1:6768/v1/sessions | head -c 400   # total/truncated + 列表非空
```

客户端侧：确认地址/令牌仍是新机器；安卓/网页各开一个会话发一句话。
