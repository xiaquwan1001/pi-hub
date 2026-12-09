# LANE-cli 报告（CLI 命令面收敛）

**结论：cli lane 交付完成 —— A1–A10 全 PASS（25 条 PASS 无 A 失败）；`gate --lane cli` 退出码 1，唯一失败项是 B0 越界，报的全是别的 lane 的脏文件（README.md / CHANGELOG.md / docs/*.md / web/tutorial.html = docs lane，.pi/plans/mobile-r14/ = 另一批，数量随它们推进而变），本 lane 文件逐个都在边界内（已单独复核）。**

## 自验（本机 `node bin/pi-hub.mjs …`，未用 PATH 上的 0.17.6）
| 命令 | 末行 / 退出码 |
|---|---|
| `node test/help-surface.mjs` | `help-surface: OK`，exit 0 |
| `node test/cli-serve.mjs` | `cli-serve: OK`，exit 0 |
| `bash .pi/plans/cli-r1/gate.sh --lane cli` | `[gate] fails=6` / `RESULT: FAIL`，gate=1（6 条全为 B0 外部文件；25 PASS） |
| `npm run --silent check` | `check-syntax: 88/88 files ok`，exit 0 |
| A7 单跑（gate 因 B0 提前短路而跳过该 branch） | `-h` 逐条含 9 条对外命令：PASS |

## 改动文件
- /home/xuqianhui/pi-hub-suite/pi-hub/bin/pi-hub.mjs —— 206 行薄壳（argv 归一 / 命令表 / help+version / 错误兜底 / `ctx.noticeUpdate` 挂点 / 未知命令 edit-distance）；无 COMMAND_ALIASES。
- /home/xuqianhui/pi-hub-suite/pi-hub/src/cli/shared.mjs —— hubApi / probeHub / printStatus / statusUpdateInfo / printNotes / parseDurationMs / readTtlFlag / phoneUrlsFor / createPairCode / printPairCode。
- /home/xuqianhui/pi-hub-suite/pi-hub/src/cli/{status,start,restart,stop,web,token,serve,boot}.mjs —— 每条命令 `run(ctx)`（doctor 在 status.mjs、tutorial 在 web.mjs、pair/devices/web-sessions 在 token.mjs）。
- /home/xuqianhui/pi-hub-suite/pi-hub/src/cli/{install,uninstall,update}.mjs —— 桩：`not implemented yet（由 lane install|update 落地）` + exit 1。
- /home/xuqianhui/pi-hub-suite/pi-hub/src/help-text.mjs —— 全量重写（10 条命令文案 + 三场景 + `install --host/--port` 口径；COMMAND_NAMES 正好 9 条）。
- /home/xuqianhui/pi-hub-suite/pi-hub/test/cli-serve.mjs（改）、/home/xuqianhui/pi-hub-suite/pi-hub/test/help-surface.mjs（新）。

## ctx 契约（后续 lane 照这个写）
`await run(ctx)`，`ctx` 字段：`command` / `argv` / `flag(name, fallback)`（支持 `--x=v`）/ `has(name)` / `CONFIG_DIR` / `PORT` / `HOST` / `HUB_VERSION` / `SELF_ENTRY` / `noticeUpdate({toStderr, json})`。
`run` 返回数字即退出码（`undefined` = 0）；进程内 `process.exit` 也允许。
升级提示挂点（契约 §3.3，bin 已统一处理抑制条件：非 TTY / `PI_HUB_NO_UPDATE_CHECK=1` / `--json`）：
`src/update-cache.mjs` 需导出 `cliUpdateNotice({entry}) → string|null`（CLI）与 `serveUpdateNotice({entry}) → string[]`（banner，src/cli/serve.mjs 已 `import().catch()` 调用）。
命令表在 bin 的 `PUBLIC_COMMANDS` / `INTERNAL_COMMANDS`（serve、boot），加命令只加一行 loader + help-text 一条。

## 待裁定 / 风险（都要 L0 派活，均在本 lane 边界外）
1. `test/boot-flag.mjs:133,149` 切 `bin/pi-hub.mjs` 里 `if (command === "boot")` 段 → boot 已移到 `src/cli/boot.mjs`，该测试必红（改路径即可）。
2. `test/web-ui.mjs:266` 断言 bin 里仍有 `["web-login","web"]` 别名与 `legacyWebLogin` → 已按要求删除，必红。
3. `test/pairing.mjs:146,264,284` 跑 `pi-hub pair --approve/--deny/--force` → 现应改为 `token --pair --approve|--deny`。
4. `test/fresh-install.sh:60` 跑 `pi-hub doctor` → 应改 `status --doctor`；`package.json` 的 `scripts.doctor` 同理（package.json 不在本 lane 边界）。
5. `systemd/pi-hub.service` 的 ExecStart=serve 仍成立（serve 是 internal 真身），无需改。
