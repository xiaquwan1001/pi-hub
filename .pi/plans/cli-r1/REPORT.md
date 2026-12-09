# REPORT: CLI 命令面收敛 + update/install 家族 + systemd 职责划分（v0.22.0） — 2026-12-09

## 用户诉求 → 落地

| 诉求 | 落地 | 证据 |
|---|---|---|
| 去掉重名/旧兼容命令，只留 status/start/restart/stop/web/token/help/version | 对外 **9 条子命令 + -h/-v**（token 扩成凭据命令族）；被删 16 个旧名一律 `exit 2 + unknown` | `node bin/pi-hub.mjs auth` → exit 2；gate A1/A2 |
| 新增 `update` 检查升级 | `update` / `--check`（0/1/2）/ `--json` / `--notes` / `--yes` / `--no-restart`；可安装版本以 **npm registry 为权威源**，GitHub 只做 notes + 发布链告警 | `update --check --json` → `{local:0.22.0,npm:0.22.0,github:0.22.0,publishChainBroken:false}` |
| 命令行也要有升级提示 | `update-cache.json`（0600，TTL 1h）热缓存零网络；冷缓存 detached 刷新不等待；失败落冷却标记 | 冷缓存 `status` 耗时 **0.059 s**（reviewer 实测）、fetch/spawn 次数 0 |
| `install` / `uninstall` + 职责划分 | 模板渲染绝对路径 unit、hub.env（幂等合并/`--max-live reset` 同步清键）、可选 boot timer、`--dry-run` 零落盘；uninstall 保留凭据 | `gate --lane install` PASS；`install --dry-run` 临时 HOME 下 `find` 无文件 |

## 命令面（定稿）

- 对外：`status` `start` `restart` `stop` `web` `token` `update` `install` `uninstall`，`-h/--help`、`-v/--version`
- 内部（不进帮助、`--help <name>` 无文案）：`serve`（pi-hub.service ExecStart）、`boot`（pi-hub-boot.service ExecStart）
- 能力搬迁：`auth`/`pair-code`→`start` 或 `token --pair`；`auth --token`→`token`；`pair --approve`→`token --pair --approve`（SSH/TTY 防线保留）；`devices`/`web-sessions`→`token --devices`/`token --web`；`doctor`→`status --doctor`；`listen`/`settings`/`totp`→`install --host/--port`、`install --max-live N|reset`、`install --totp [--verify]`；`tutorial`→`web --tutorial`；`changelog`→`update --notes`；`sessions` 删除

## systemd 与进程内职责（判据：声明式/无状态/崩溃可重放 → systemd；读业务状态/需人确认 → CLI 或 hub）

| 事项 | 归属 | 落点 |
|---|---|---|
| 守护/崩溃重启/停超时 | systemd | `Restart=on-failure`、`RestartSec=3`、`TimeoutStopSec=15`、`StartLimitIntervalSec=60`/`Burst=5` |
| 开机自启 | systemd + linger | `WantedBy=default.target`；`install` 只提示 `sudo loginctl enable-linger $USER` |
| 启动环境 | systemd | `~/.config/pi-hub/hub.env`（0600） + `EnvironmentFile=-`（渲染成 configDir 绝对路径，`PI_HUB_CONFIG_DIR` 换目录也一致） |
| 日志 / 启动顺序 | systemd | journald；`After/Wants=network-online.target` |
| 开机拉会话 | timer → CLI | `pi-hub-boot.timer`(OnBootSec=90s) → oneshot `boot --wait-ready 60s`，仅 `boot-sessions.json` 存在时装 |
| 更新检查 | hub 进程 + CLI 缓存 | **不加** update.timer（联网失败会变 journal 噪声） |
| 装包升级 | CLI `update` | hub 内 `/v1/admin/update` 原样保留（env 门禁） |

## 数字（可指回命令）

- `bash .pi/plans/cli-r1/gate.sh --all` → `fails=0 skips=0 RESULT: PASS`；`--selftest` → 注入 `auth` 后 A1 FAIL（**0**，退出码 0 = 自证会红）
- 本地 12 个 CI 单测全 0；`npm run check` → `check-syntax: 93/93 files ok`
- `npm view pi-hub-server version` → **0.22.0**（`latest`）；registry 全新装 → `pi-hub -v` = `pi-hub 0.22.0`，`systemd/` 4 个模板随包
- CI：master push run **success**、tag `v0.22.0` run **success**（含 pack job）；Release 资产 `pi-hub-server-0.22.0.tgz`
- `pi-hub start --port N`（已装单元）→ **0.030 s** exit 2 + 「install --port」提示（改前会等 health 15 s 后报「启动失败」）

## 复核（产出方之外，独立重跑）

- REVIEW.md（第一轮）：**BLOCK** — 5 条阻塞（CHANGELOG 段头不被 parseChangelog 识别 ⇒ 本批说明在 `update --notes` 里消失；`start --port` 文案与实现矛盾；`uninstall --dry-run` 误列 purge 文件；`--totp` dry-run 假「已写」；install 帮助的 diff 说法）
- REVIEW-2.md（复检）：8/9 闭合，剩 README 一句「diff 摘要」；已由 L0 一行修掉并实测 `WROTE`/`SKIP` 与文案一致

## 遗留（本批不做）

1. **真 force-detach「临时实例」**：`start --port` 在装了单元时现在明确报错；要真临时实例得动 `cli-control.startHub/stop/pidfile` 语义 → 另开 lane。
2. **npm 0.18–0.21 从未发布**（`npm view versions` 里只有 …0.17.6, 0.22.0）：`update` 以 npm 为准所以不会误导；但历史上的 GitHub release 与 npm 版本号不连续，`npm deprecate 0.17.6` 或补发需另议。
3. `pi-mailbox → pi-coding-agent` 依赖树拖进 125 个包（`npm i -g` 8 s，protobufjs 警告来自 `@google/genai`，与本项目脚本无关）。
4. 真 systemd 集成测试（当前 install 单测全用假 systemctl）；`update --check` 偶发 >8 s 的超时值需要放宽时另议。
