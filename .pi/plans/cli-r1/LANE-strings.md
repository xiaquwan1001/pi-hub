# LANE strings（CLI 命令面收敛批次）— 2026-12-09

结论：运行期文案 + `docs/AUTH.md` + 注释里的旧命令已按 PLAN §2.3 全量换成新命令面；strings gate 0（PASS）。
gate=`bash .pi/plans/cli-r1/gate.sh --lane strings` → **0**（B0 + S1–S4 全 PASS，其它 lane 在飞文件 10 个已按设计忽略）。

## 改了什么（只改字符串/注释/断言期望值，无行为与字段名变化）
- `src/reach.mjs`：`listenFix`→`pi-hub install --host 0.0.0.0`（测试断言的 `action` 值随之）；TOTP 建议→`install --totp`；「要新码」→`token --pair`；两处教程提示→`web --tutorial`；nextStep 同一 WiFi 建议→`install --host 0.0.0.0`；模块头注释→`start`（打码）。`requires:"listen"` 等字段名/判定分支未动。
- `web/model.js`：手机向导「配对码在主机上跑 `pi-hub token --pair`」。
- `web/index.html`：两处「本机也能 `pi-hub web --tutorial`」。
- `docs/AUTH.md`：映射表全量落（pair-code→token --pair、pair --approve→token --pair --approve、devices --revoke→token --devices --revoke、web-sessions→token --web、totp setup/verify→install --totp [--verify]、listen→install --host/--port + status 查看）；TOTP 段改成「install --totp 写 hub.env」。老命令 `web-login` 保留为「老命令」叙述（不带 `pi-hub ` 前缀，gate S1 不误报）。
- 注释：`src/config.mjs`、`src/pairing.mjs`（2 处）、`src/settings.mjs`、`src/static.mjs`、`src/changelog.mjs`（2 处）。
- 测试：`test/reach.mjs`（注释 + 第 144 行 `action` 期望 + 第 207 行 `/pi-hub token --pair/`，断言强度不变）、`test/web-model.mjs`（第 316 行文案 + 用例名）。

## 自验
- `node test/reach.mjs` → `REACH: OK`（exit 0）
- `node test/web-model.mjs` → `WEB-MODEL: OK`（exit 0）
- `npm run --silent check` → `check-syntax: 88/88 files ok`（exit 0）
- 旧命令残留：对 11 个文件 grep `pi-hub (auth|pair-code|pair|devices|doctor|listen|settings|sessions|web-sessions|totp|tutorial|changelog|web-login|server|service)\b` → **0**；`/v1/pair/*` 等 HTTP 路径不计。

## 待裁定分歧
1. `docs/AUTH.md` 第 4 行仍写「`serve --host/--port`」决定监听——`serve` 是 internal 真身（PLAN §2.2），环境链事实未变，故保留；若要求 AUTH.md 只出现对外命令，需父会话裁定。
2. `src/pairing.mjs` 注释把「待批准列表」写成 `pi-hub token --devices`（PLAN §2.3 说待批准并入设备视图），与 `token --pair --approve` 的批准动作分开表述，属文案选择，未改代码。
3. `web/model.js` 向导与 `src/reach.mjs` 的 firstRun 文案是两套并行文案，目前措辞不完全一致（前者「配对码在主机上跑」，后者「要新码」），本 lane 只换命令名、不合并文案。
