# LANE deps — cli-r2 契约 C（依赖减肥）

**结论**：pi-mailbox 0.7.3→0.7.4 加上 `peerDependenciesMeta.optional`，合成消费者从 125 包 / 171 MB / 5.5 s 降到 4 包 / 452 KB / 0.2 s；pi-session-integrity 的 optional 早已在（只补 CHANGELOG 一行）；pi-hub 依赖范围**按指令未动**。gate `--lane deps` = 0（PASS）。

| 项 | 值 |
|---|---|
| 包数 改前 → 改后 | 125 → 4（`npm ls --all --parseable \| wc -l`；改前用 registry `pi-mailbox@0.7.3`，改后用本仓 `npm pack` 出的 tarball） |
| 目录体积 改前 → 改后 | 171M → 452K；装包耗时 5.5 s → 0.2 s |
| 改后残留 peer | 两条都是 `UNMET OPTIONAL DEPENDENCY @earendil-works/pi-coding-agent@>=1.0.0`（不再被自动装） |

## 改动文件
- `/home/xuqianhui/pi-plugins/pi-mailbox/package.json`（version 0.7.4 + `peerDependenciesMeta`）
- `/home/xuqianhui/pi-plugins/pi-mailbox/CHANGELOG.md`（新 0.7.4 段，写理由：宿主自带；只有扩展入口要它；pi-hub 只 import `./contract`）
- `/home/xuqianhui/pi-plugins/pi-session-integrity/CHANGELOG.md`（0.5.3 段回填一行「optional 早已在」，**package.json 未改**，故 version 不动）
- 本文件；**未改** pi-hub `package.json` / `package-lock` / `registry.tsv`。

## 自验（逐条实跑）
- `bash .pi/plans/cli-r2/gate.sh --lane deps; echo gate=$?` → 末行 `RESULT: PASS` / `gate=0`（P1×2 PASS、P2 PASS、P3 PASS 3≤20、B0 无越界）。
- 包数对照：改前 `cd /tmp && npm i pi-mailbox@0.7.3 pi-session-integrity@0.5.3` → `125`；改后 `npm pack` 两包 + `file:` tarball 安装 → `4`。
- exports 解析（在改后安装目录）：`node -e "Promise.all([import('pi-session-integrity/core'),import('pi-mailbox/contract')])..."` → `core keys ok: 9/9   contract fns ok: 2/2`（core：`CORE_API_VERSION=3`、`DEFAULT_TTL_MS`、`STATE_DIRNAME`、`canonicalSessionPath`、`ownerAlive`、`ownerPath`、`ownersDir`、`procStartTime`、`sessionKey`；contract：`mailboxRoot`、`writeMessage`）。
- pi-hub 运行期未坏：`node -e "import('./src/session-owner.mjs')..."` → `CORE_STATUS= ok OWNER_TTL_MS= 45000 STATE_DIRNAME= session-integrity`。

## 发布时该跑的命令（逐字，L0 执行）
```
cd /home/xuqianhui/pi-plugins/pi-mailbox && npm publish
cd /home/xuqianhui/pi-hub-suite/pi-hub && npm pkg set dependencies.pi-mailbox="^0.7.4" && npm install --package-lock-only
```
（pi-session-integrity **无需发布**：已发的 0.5.3 就带 optional；pi-hub 抬 `pi-session-integrity` 到 `^0.5.3` 可随时做，registry 已满足。）

## 待裁定
1. **gate P3 判别力不足**：`file:` 指向目录时 npm 只建符号链接、不装其传递依赖，所以 P3 在**改前也是 3 ≤ 20**（恒绿）。真正的对照值来自 tarball/registry 安装。建议 L0 改 `gate.sh` P3 用 `npm pack` 产物（本 lane 无权改 gate.sh）。
2. **pi-mailbox 版本 bump 撞两条 pi-plugins 仓门**（都在本 lane 禁改范围内）：`bin/contract-check.mjs` 的 C25（registry.tsv `npm:pi-mailbox@0.7.3` ≠ 0.7.4）与 `monorepo-20261206/gate.sh` 的 `A:blob:pi-mailbox`（`pkgjson-expected/pi-mailbox.json` 基线未同步）。发版时必须由 L0 同步这两处 + 写理由。
3. **PLAN §4 与本次指令冲突**：PLAN 写「pi-hub/package.json 依赖范围抬到新版本」，本 lane 按指令**不抬**（两包未发到 npm，抬了 CI `npm install` 会挂）。以指令为准，抬范围留到发布后。
4. pi-session-integrity 的 CHANGELOG 回填只落在源码仓（已发 0.5.3 的 tarball 里没有这行）；要让它出现在 npm 页面须 bump 0.5.4 重发 —— 未做，等 L0 决定。
