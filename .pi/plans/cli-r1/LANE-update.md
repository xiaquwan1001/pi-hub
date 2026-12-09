# LANE-update（pi-hub CLI 收敛批次 / update 家族）

**结论：update 家族按 PLAN §3 落地并全绿（gate --lane update = 0）；本机实测 npm 0.17.6 < 本地 0.21.0 → 打印「已是最新 v0.21.0」+「⚠ 发布链告警」（GitHub v0.21.0 > npm v0.17.6），--check 退出码 0。**

## 文件（绝对路径）
- `/home/xuqianhui/pi-hub-suite/pi-hub/src/update-cache.mjs`（新）—— npm/GitHub 取数、`update-cache.json`（0600/0700，TTL 1h，`PI_HUB_UPDATE_TTL_MS` 可覆盖）、`checkVersions` 三态、`refreshInBackground`（detached+unref，绝不 await）、`cliUpdateNotice`（热缓存零网络 / 冷缓存后台刷新返回 null）、`serveUpdateNotice`。
- `/home/xuqianhui/pi-hub-suite/pi-hub/src/update-install.mjs`（新）—— `updateCommandOf` 从 admin.mjs 导入（唯一口径）、`runUpdateCommand`（stdio inherit + 10 min 硬超时 SIGKILL）、`installedVersionAt`、`whichPiHub`（手扫 PATH）、`pathShadowing`。
- `/home/xuqianhui/pi-hub-suite/pi-hub/src/cli/update.mjs`（替换桩）—— `--check`（0/1/2）、`--json`（含 publishChainBroken）、`--notes [--since]`、`--yes/--force/--no-restart`、内部 `--refresh-cache`；退出码语义写在文件头。
- `/home/xuqianhui/pi-hub-suite/pi-hub/src/cli/serve.mjs`（仅 `announceUpdate` + 因之失效的 2 行 import）—— 改调 `serveUpdateNotice({entry, configDir})`，不再有第二个 TTL。
- `/home/xuqianhui/pi-hub-suite/pi-hub/src/help-text.mjs`（仅 update 那一条字符串）—— 补「装完默认重启 + 核对 PATH 哪一份」，并把 `--no-restart` 旧文案「默认会问一句」改成「默认装完直接重启」。
- `/home/xuqianhui/pi-hub-suite/pi-hub/test/update-cli.mjs`（新，62 条断言，不联网/不起真进程/临时 configDir）。
- `/home/xuqianhui/pi-hub-suite/pi-hub/.pi/plans/cli-r1/LANE-update.md`（本文件）。
- **`src/server.mjs` 未改**：`/v1/update` 的 UpdateChecker 自带 1h 缓存、响应字段不动；serve 启动公告写同一份 `update-cache.json`，不需要改路由接线。

## 自验末行
`node test/update-cli.mjs` → `all update-cli tests passed`（exit 0）；`gate.sh --lane update` → `RESULT: PASS`（fails=0 skips=0，exit 0）；`update --check` → `已是最新 v0.21.0` + 发布链告警（exit 0）；`npm run check` → `check-syntax: 93/93 files ok`（exit 0）。另跑 cli lane 既有单测 `test/help-surface.mjs` / `test/cli-serve.mjs` 仍 0（只动了 update 帮助串）。

## 三态判据实测（npm 0.17.6 vs 本地 0.21.0）
```
已是最新 v0.21.0
⚠ 发布链告警：GitHub 有 v0.21.0，npm 只有 v0.17.6 —— 先在主机补发 npm 版本（npm-pub publish）
（--check 退出码 0；--json 里 publishChainBroken=true, checkedAt=ISO）
```
补充实测：非 TTY 无 `--yes` 时 `update --force` 只打印「将执行 npm i -g pi-hub-server@latest / 安装前缀 …」并 exit 1（未改机器）；`PI_HUB_UPDATE_CMD=true … --yes` 走完核对后正确点名「PATH 上生效的是 fnm v26 的 v0.17.6，刚更新的是本仓」→ exit 3；冷缓存下 `status` 0.08 s 返回，后台刷新 ~18 s 后把 0600 缓存写进临时 configDir。

## 与 cli lane ctx 契约
一致：bin 的 `noticeUpdate` 只传 `{entry}`，所以 `cliUpdateNotice` 的 `configDir` 默认取 `src/config.mjs` 的 `CONFIG_DIR`（否则热缓存永远读不到）；`serveUpdateNotice({entry})` 保留 entry 形参（不用，只为与 bin 注释同形）。命令返回数字退出码即可，bin 已处理。

## 待裁定 / 跨 lane 发现
1. **docs lane 的 CHANGELOG 段头写成 `## [0.22.0] — …`，`src/changelog.mjs` 的 `VERSION_HEAD_RE` 不认前导 `[`**，于是 `update --notes` 与 `/v1/update` 的 notes 都看不到 0.22.0（实测：本来要升到比本地新的版本时 notes 为空，只剩版本行）。建议 docs lane 改成 `## v0.22.0 — …`（本批约定写法），或另开 lane 扩 parser；本 lane 不动 changelog.mjs。
2. npm registry 取数在本机偶发超过 8 s（首跑 exit 2 属设计内的「检查失败」；次跑正常）。若要求「一次就成功」，需要提高 `UPDATE_FETCH_TIMEOUT_MS`，但那是 update-check.mjs 的常量，本 lane 无权改。
