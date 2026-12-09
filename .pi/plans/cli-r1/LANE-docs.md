# LANE docs（CLI 命令面收敛批次）— 2026-12-09

结论：文档已按 PLAN 契约 A/B/C 全量改写（10 命令面、升级、install/uninstall 与 systemd 职责划分、旧命令映射）；D1–D4 全 PASS，gate 退出码 1 只因 B0 列出**其它 lane** 的在飞文件（见下）。

## gate
`bash .pi/plans/cli-r1/gate.sh --lane docs` → `gate=1`
- PASS D1 公开文档无旧命令 / D2 MIGRATION 有旧名映射表 / D4 README 有「声明式」判据 / D3 CHANGELOG 有本批版本段
- FAIL B0 ×6 全是他人在飞：`bin/pi-hub.mjs`、`src/help-text.mjs`、`src/cli/`、`test/cli-serve.mjs`、`test/help-surface.mjs`、`.pi/plans/mobile-r14/`（B0 读整棵工作树，非本 lane）

## 改动文件（绝对路径）
- /home/xuqianhui/pi-hub-suite/pi-hub/README.md
- /home/xuqianhui/pi-hub-suite/pi-hub/docs/FIRST-RUN.md
- /home/xuqianhui/pi-hub-suite/pi-hub/docs/MIGRATION.md
- /home/xuqianhui/pi-hub-suite/pi-hub/web/tutorial.html
- /home/xuqianhui/pi-hub-suite/pi-hub/CHANGELOG.md
- /home/xuqianhui/pi-hub-suite/pi-hub/.pi/plans/cli-r1/LANE-docs.md（本报告）

## 旧命令最终出现位置（README / FIRST-RUN / tutorial）
auth 0 处、pair* 0 处、pair-code 0 处、devices 0 处、doctor 0 处、listen 0 处、settings 0 处、web-sessions 0 处、totp 0 处、tutorial 0 处（`web --tutorial` 代替）、changelog 0 处、web-login 0 处、sessions/server/service/sessions-index 0 处。
白名单内：MIGRATION.md 映射表（每行都带新入口）+ 「行为变化」正文；CHANGELOG `## [0.22.0]` 的「删掉的旧命令与替代入口」小节。

## 待裁定分歧（不阻塞，交 review/父会话）
1. README `/v1/reach` 示例里的 `action` 我写成 `pi-hub install --host 0.0.0.0`；该字符串由 `src/reach.mjs` 生成，本 lane 无权改代码 → 若代码未跟进，文档与接口输出会不一致。
2. CHANGELOG 段标题按任务用 `## [0.22.0] — 2026-12-09`，现有段落是 `## v0.21.0`（风格不一）；段首已注明「未发布，version 仍 0.21.0」。
3. `settings --reset` 取消后，删除 `maxLive` 没有新命令；文档只写「手编 settings.json / POST /v1/settings」。
4. `docs/AUTH.md` 不在本 lane 可改列表，其中可能仍有旧命令名（未核、未改）。
5. flag 拼写取自 PLAN §2.3（`token --pair --approve/--deny`、`install --totp --verify <code>`），需 cli/install lane 实现核对。
