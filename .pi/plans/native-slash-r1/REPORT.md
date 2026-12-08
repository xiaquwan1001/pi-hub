# REPORT: native-slash-r1 / N1（worker，2026-12-07）

## 改动摘要
- 服务端新增 `src/native-commands.mjs`：`BUILTIN_COMMANDS`（12 supported + 17 unsupported，逐条对 PLAN §1.1）、
  `parseNativeSlash` / `checkNativeCommand`（错误码 invalid_command_text / unknown_native_command /
  unsupported_native_command / invalid_command_args）、`runNativeCommand`（`/model` `/thinking` `/name` `/compact`
  `/fork` `/clone` `/export` `/copy` `/session` `/clear` `/abort` `/help`）、`builtinCommandRows` / `mergeCommands`。
- `src/server.mjs`：`GET /v1/commands` 合并 builtin（只增不改扩展项字段）；新增
  `POST /v1/sessions/:id/command`；把 stats / export / fork 三段 inline 逻辑抽成
  `liveSessionStats` / `exportSessionFile` / `forkSession` 供旧路由与新命令共用（`/prompt` 语义未动）。
- 网页：`web/model.js` 新增 `parseNativeSlash` / `nativeSlashRoute` / `slashCandidates` / `slashSourceLabel` /
  `nativeHelpText`；`web/app.js` 在 `send()` 建会话与乐观气泡之前分流，按结果落 toast/剪贴板/新会话/下载/用量条，
  `/help` 本地渲染，候选只列 `supported !== false` 且 builtin 角标「内置」；`ApiError` 带上 `hint`。
- 安卓：新增 `NativeSlash.kt`（同构纯函数）；`Api.kt` 新增 `runNativeCommand` + `NativeCommandResult`，
  `SlashCommand` 增 `aliases/supported/hint/usage`（默认值兼容老 hub）；`ViewModel.send()` 在乐观气泡前分流，
  结果走 uiNotice/剪贴板/`openSession`/导出下载/用量弹窗；`Ui.kt` 候选过滤 + builtin 角标「内置」。
- `README.md`：路由表补 `/v1/sessions/:id/command`、`/v1/commands` 的 builtin 字段，以及网页 slash 行为说明。
- `.pi/plans/hub-gaps/gate.sh`：server lane 白名单补 `src/native-commands.mjs`（**越出 PLAN §2 文件边界**：
  §5 只登记了两个测试文件；不加则 `--lane server` 的 A3「白名单并集之外」必红，属必要门禁登记）。

## 测试计数
- `node test/native-slash.mjs`：35 PASS / 0 FAIL（12 条 supported 分派 payload、17 条 unsupported 逐条 400+hint、
  未知/参数错/非 slash、合并表、接线断言、反向样本）。
- `node test/web-slash.mjs`：25 PASS / 0 FAIL（解析矩阵 name/alias/带参/未知/扩展/null、路由决策 supported/
  unsupported/老服务端、候选过滤、来源文案、/help）。
- `NativeSlashTest`：10 个 @Test 全绿（`./gradlew --offline :app:testDebugUnitTest :app:assembleDebug`，exit=0）。
- `hub-gaps gate --lane server` / `--lane webui` / `--all`：全 PASS（fails=0 skips=0）。
- 临时 HTTP 实测（不依赖 pi）：`/help` 200 且 29 条 builtin、`/tree` 400 + hint、`/nope` 400、`hello` 400。
- master gate：`--lane server|web|android` 全 PASS；`--lane all` 仅 V0/V2 红（N2 的 DEVICE-VERIFY.md + 截图，
  本 lane 禁 adb）。

## 坏样本自证（1 条代表）
- `test/native-slash.mjs`：把 `BUILTIN_COMMANDS` 里 `clone.supported` 临时改成 `false` ⇒ `/clone` 必须抛
  `unsupported_native_command`（判红），恢复后 `/clone` 又能执行；另加一条「server 里去掉
  `mergeCommands(commands)` 必须不满足接线断言」。
- `test/web-slash.mjs`：`nativeSlashRoute` 断言在 supported 表上必须为 command、在同一行改成 `supported:false`
  的表上必须为 unsupported（否则算恒真）；候选过滤断言对「未过滤的原始表」必须判红。

## 未做与原因
- 真机/真浏览器取证（DEVICE-VERIFY.md、截图）：本 lane **禁 adb**，按 PLAN §2 属 N2；`gate.sh --lane all` 因此
  在 V0/V2 红，server/web/android 三 lane 全绿。
- `POST /prompt` 不拦截 slash：按 §1.2 由客户端路由，避免把「用户真想发一句 /path 文本」误判成命令。
- `/help` 安卓用 info 横幅（uiNotice，自动消失）而非阻塞弹窗：符合「不要 blocking 弹窗」，且复用现有提示通道。
- 导出后不自动拉起系统分享：置 `shareFile` 并提示「点分享」，与现有导出（`share=false`）行为一致。
