# PLUGIN-AUDIT：插件语义拆分 + 手机端 "no extension" 根因（只读审计）

> 审计人：A4（researcher，只读）。时间：2026-12-05。**未改仓库、未改 `~/.pi`、未用 adb。**
> 服务端 `pi-hub` HEAD `7a6f3b5`（systemd 进程启动于 2026-12-05 09:54:40，PID 1607941，监听 `0.0.0.0:6768`）；
> 客户端 `pi-hub-android` HEAD `89cdb3d`（`app-debug.apk` 构建于 12-05 10:36，versionName 0.1.0 / versionCode 1）。
> 所有数字均为本机实测（命令见 §5），未估算。

结论先行：**服务端没问题，手机也不是"没拉到"** —— `GET /v1/extensions` 现在返回 1 条真实扩展。
"手机总显示 no extension" 的主因是**语义错配 + 空态文案**：这个接口在设计上只能返回 hub 自己
`-e` 注入的那 1 个扩展路径，主机侧 8 个 pi 包 / 8 个扩展 / 62 个 skill / 2 个 prompt / 1 个 MCP server
在手机上**一个都看不到**，所以"有插件"和"没插件"在 UI 上长得几乎一样。次因是客户端的静默/无限等待路径。

---

## 1 矩阵

### 1.1 三类"插件"的边界

| 类 | 定义 | 权威数据源 | 只读读取方式 | hub 起的 pi 是否生效 | 手机是否可见（现状） |
|---|---|---|---|---|---|
| **A. 主机侧 pi 资源 —— 扩展目录** | `~/.pi/agent/extensions/*.{ts,js}`、`*/index.ts`、`*/package.json` 带 `pi.extensions`（发现只下一层） | 文件系统；pi 文档 `docs/extensions.md:129-134` | `ls -la ~/.pi/agent/extensions`（注意 symlink 与目录） | ❌ 被 `--no-extensions` 关掉（`src/pi-args.mjs:40`） | ❌ 完全不显示 |
| **A. 主机侧 pi 资源 —— pi 包（settings）** | `~/.pi/agent/settings.json` 的 `packages[]`（`npm:` / `git:` / 相对路径） | `settings.json` + `pi list`（`pi --help` 的 `pi list  List installed extensions from settings`） | `pi list`；`jq -r '.packages[]' ~/.pi/agent/settings.json` | ❌（包的扩展也走发现流程，被 `--no-extensions` 关；但**包的 skills/prompts 仍然生效**，实测 `/v1/commands` 里有 65 skill + 8 prompt） | ❌ |
| **A. 主机侧 pi 资源 —— npm 落地包** | `~/.pi/agent/npm/node_modules/**`，pi 包识别 = `package.json` 有 `pi` 字段或 `keywords` 含 `pi-package` | `package.json` 的 `pi`/`keywords` 字段 | 见 §5 的 python 片段（本机命中 **9** 个） | 同上 | ❌ |
| **A. 主机侧 pi 资源 —— local-packages** | `~/.pi/agent/local-packages/`（`pi install -l` 本地目录） | 目录 | `ls ~/.pi/agent/local-packages`（本机 **0** 条） | 同上 | ❌ |
| **A. skills / prompts / themes** | `~/.pi/agent/skills/**/SKILL.md`、`~/.pi/agent/prompts/*.md`、`~/.pi/agent/themes/*.json`；settings 的 `skills/prompts/themes` 数组可叠加（`docs/settings.md:159-163`） | 文件系统 | `find ~/.pi/agent/skills -name SKILL.md \| wc -l` → 62；`ls ~/.pi/agent/prompts \| wc -l` → 2；themes 目录**不存在** → 0 | ✅ skills/prompts **生效**（`--no-extensions` 不管它们）；themes 与本机为 0 | ⚠️ 只能通过 `/v1/commands` 间接看到（slash 候选），插件弹层不显示 |
| **A. MCP** | `~/.pi/agent/mcp.json` 的 `mcpServers` | 该 JSON + `pi mcp list` | `pi mcp list`；`jq '.mcpServers\|keys\|length' ~/.pi/agent/mcp.json` → 1 | ❌ `builtin:mcp` 是内置扩展，被 `--no-extensions` 一并关掉（`docs/settings.md:167`） | ❌ |
| **B. hub 进程实际加载的扩展** | `extensionPaths()` 的结果，逐条做存在性探测 | `src/pi-args.mjs:15-36`（唯一真源）+ `src/server.mjs:167-190`（`describeExtensions()`） | `curl -H "Authorization: Bearer $(cat ~/.config/pi-hub/token)" http://127.0.0.1:6768/v1/extensions` | ✅ 这是唯一生效的扩展集 | ✅ 插件弹层唯一一段内容（1 行绝对路径） |
| **C. 客户端接入点** | ① slash 命令 `/v1/commands`（`server.mjs:659-665`，5 min 缓存 `server.mjs:98-109`）② 扩展 UI 对话框 `POST /v1/sessions/:id/ui/:uiId`（`server.mjs:641-657`，客户端 `Api.kt:425`）③ 模型/推理 chip（`/v1/models` `server.mjs:304`、`/v1/thinking` `server.mjs:680`）④ 附件/分享（`/v1/upload` `server.mjs:667`、`/v1/files` `server.mjs:685`） | 路由表 `src/server.mjs:300-755`；客户端 `Api.kt` | 各路由 `curl`；`curl /v1/commands` 实测 74 条 = 65 skill + 8 prompt + **1 extension** | —（这一层不是"加载扩展"，是"已经被服务端暴露的能力进气口"） | 部分：slash 建议列表、UI 对话框都在用；但**插件弹层把它们混在一起当"插件"讲** |

### 1.2 三个"插件"在 UI 上被压成了一层

- 弹层标题就叫「插件」（`Ui.kt:1029` `title = { Text("插件") }`），正文只有「已加载扩展」一段（`Ui.kt:1033-1076`，`when` 在 1032）；
- 空数组 → 无条件显示「没有加载任何插件。」（`Ui.kt:1034-1035`，`when` 分支在 `Ui.kt:1032-1099`），**不区分**「hub 没 `-e` 加载」与「主机一个包都没装」；
- 失败只在 `extensions == null` 时才显示（`Ui.kt:1077`），若有旧成功值则不报错（判定顺序问题，见 §2）；
- `/v1/commands` 只在**错误分支**里做兜底（`Ui.kt:1079-1098`），且过滤条件 `source == "extension"`（`Ui.kt:722`）→ 本机只有 1 条 `custom-provider`。

---

## 2 P0

> 每条：现象 → 锚点 → 影响 → 建议 → 验收方式。

### P0-1 "no extension"：接口语义只覆盖 1/4 的插件世界（主因）

- **现象**：手机插件弹层永远只有一条形如 `/home/xuqianhui/.pi/agent/npm/node_modules/better-custom-provider/index.ts` 的路径；若 `extensionPaths()` 为空（换机、`npm` 目录被 `pi update` 重装、或 `PI_HUB_EXTENSIONS=""`）则显示「没有加载任何插件。」。用户读到的语义就是 "no extension"。
- **锚点**：`src/pi-args.mjs:23-27`（唯一候选 `better-custom-provider/index.ts`）、`src/pi-args.mjs:40`（`--no-extensions`）、`src/server.mjs:167-190`、`Ui.kt:1034-1035`。
- **影响**：主机真实装了 8 个 pi 包、8 个扩展、62 个 skill、2 个 prompt、1 个 MCP server（§5 实测），手机上看到的是"0 个插件"。
- **建议**：实现 `GET /v1/plugins`（§1 契约 + §2.2 字段表），客户端弹层分三段：**主机已安装（只读）/ 本机 hub 已加载 / 客户端接入点**；空态文案必须分段："本机 hub 未通过 `-e` 注入扩展（正常）" ≠ "主机未安装任何 pi 包"。
- **验收**：`curl /v1/plugins | jq '.host.counts'` 得出 `{"skills":62,"prompts":2,"themes":0,"mcpServers":1}`；真机弹层三段各非空；断开 `/v1/plugins`（改端口）时仍显示 `/v1/extensions` 结果 + 一句"插件清单不可用"。

### P0-2 请求没有超时上限 → 弹层可能永久停在「加载中…」

- **现象**：插件弹层 `when` 的 `else` 分支是"加载中…"（`Ui.kt:1100-1107`），而拉列表用的 OkHttp 客户端是 `readTimeout(0, MILLISECONDS)`（`Api.kt:155`，**0 = 永不超时**），只有连接建立有 12 s 上限（`Api.kt:153`）。
- **锚点**：`Api.kt:152-157`、`ViewModel.kt:1348-1364`、`Ui.kt:1100-1107`。
- **影响**：LAN 抖动/对端半开连接（手机切 Wi-Fi↔流量、tailscale 掉线）时 `execute()` 既不返回也不抛错 → `extensions` 与 `extensionsError` 双双为 null → 永久"加载中…"、无重试、无取消。这同样会被用户描述成"没有插件"。
- **建议**：给非 SSE 请求加 `callTimeout(15, SECONDS)`（SSE 走 `Api.kt:558` 的独立 client，不受影响）。
- **验收**：`adb`（B3 持有）用 `tc`/飞行模式制造半开连接，15 s 内必须出现错误文案而不是"加载中…"；单测：OkHttp 拦截器阻塞 20 s，断言抛 `IOException`。

### P0-3 静默返回：未配置时既不报错也不拉取

- **现象**：`refreshExtensions()` 第一行 `if (!prefs.hasConfig()) return`（`ViewModel.kt:1349`），弹层仍被打开（`Ui.kt:608-610` 先 `refreshExtensions()` 再 `showExtensionsSheet = true`），于是状态永远是"加载中…"。
- **锚点**：`ViewModel.kt:1349`、`Api.kt:669`（`hasConfig = token && baseUrl`）、`Ui.kt:608-610`。
- **影响**：token 被清空/导入配置失败时，弹层无任何提示，用户以为"插件没了"。
- **建议**：`refreshExtensions` 在 `!hasConfig()` 时 `_state.update { it.copy(extensionsError = "未配置服务器地址或令牌") }`。
- **验收**：清空 token 后点插件 chip，弹层出现该文案（check-ui.sh 可 grep 该字符串）。

### P0-4 旧数据吞掉新错误（判定顺序反了）

- **现象**：`when { extensions != null -> ...; extensionsError != null -> ... }`（`Ui.kt:1032-1099`）。第二次拉取失败时 `extensions` 仍是上一次的非空值，`extensionsError` 永不被渲染。
- **影响**：服务端已挂/已换机，弹层照样显示旧列表，用户以为"还是那个样子"。
- **建议**：错误优先（`extensionsError != null` 先判），或成功时清空、失败时同时置 `extensions = null`（保留"上次结果"需另加字段）。
- **验收**：成功一次 → 停 hub → 再点 chip，必须出现错误行。

### P0-5 契约实现必须与 `/v1/extensions` 同源（防漂移）

- **现象**：草案 §3 让 `/v1/plugins.hub.loaded` 与 `/v1/extensions.extensions` 各自描述，容易写出两份逻辑。
- **建议**：`hub` 段直接复用 `describeExtensions()` 返回值（`src/server.mjs:167`），并在 `test/smoke.mjs` 加断言 `plugins.hub === extensions`（字段级相等）。
- **验收**：`node test/smoke.mjs` 新增断言通过；人为改一处（变异测试）必须红。

---

## 3 P1

### P1-1 主机清单只读展示（`GET /v1/plugins` 的 A 段）
- 锚点：`src/server.mjs:313`（现有路由插入点）、`src/server.mjs:167`、`~/.pi/agent/settings.json` 的 `packages`。
- 建议字段见 §3.2 表；上限每段 200 + `truncated`；**绝不读文件内容**，只 `stat`。
- 验收：`curl /v1/plugins` 的 `host.packages` 长度 = 8，`host.extensions` 长度 = 8（不是 9，见 P1-2）。

### P1-2 "目录里有 9 个条目，只有 8 个是插件"
- 现象：`~/.pi/agent/extensions/` 里 7 个 symlink + 1 个真实目录 `subagent/`（只有 `config.json`，**无 `index.ts`，pi 不会加载**）+ 1 个备份文件 `session-lock.ts.orig-20261204`（**不是扩展入口**）。
- 锚点：`docs/extensions.md:131-134`（发现规则：`*.ts/*.js`、`*/index.ts|index.js`、`*/package.json` 带 `pi.extensions`）。
- 建议：每项加 `loadable:boolean` + `reason`（`"no index.ts"` / `"not an entry file"`），映射规则同文档；备份文件用 `loadable:false` 而不是隐藏，方便用户自己清理。
- 验收：`jq '[.host.extensions[]|select(.loadable)]|length'` = 8。

### P1-3 broken symlink 会让 `realpath` 抛错 → 被草案当成"路径不安全"剔掉
- 现象：草案 §3 要求"realpath 后必须落在 `~/.pi/agent` 子树内，否则剔除"。但**本机 8 个扩展里有 7 个是指向 `~/pi-plugins/**` 的 symlink**，realpath 全在 agentDir 之外 → 按草案字面实现会把 8 条全剔成 0；同时 broken symlink 时 `realpathSync` 抛 `ENOENT`，草案未定义。
- 锚点：`ls -la ~/.pi/agent/extensions/`（7 条 `-> /home/xuqianhui/pi-plugins/...`）。
- 建议：白名单改两档 —— (a) `~/.pi/agent` 子树直接放行；(b) `settings.json`/`extensions/` 声明的 symlink 允许出界，但输出 `linkTarget` + `outsideAgentDir:true`，且**不跟随二次 symlink**；用 `lstat` 判 `broken:true` 而不是剔除（仍然 200）。
- 验收：本机 `host.extensions` 里 `outsideAgentDir:true` 计 7；人为 `rm` 一个 symlink 目标 → `broken:true, exists:false`，整体 200。

### P1-4 MCP 只给数字解释不了"为什么没生效"
- 现象：`~/.pi/agent/mcp.json` 有 1 个 server，但 `enabled:false`；且 hub 的 pi 跑 `--no-extensions` 时 `builtin:mcp` 被关（`docs/settings.md:167`）。
- 建议：`counts.mcpServers` 之外给 `mcpServers:[{name, enabled, transport}]`，顶层 hub 段加 `mcpActive:false`（理由字符串）。
- 验收：`jq '.host.mcpServers'` = `[{"name":"coolapk","enabled":false,"transport":"http"}]`。

### P1-5 `/v1/commands` 的条数不能在 `/v1/plugins` 里现拉
- 现象：`listCommands()` 走 `rpcOnce("get_commands")`（`src/server.mjs:98-109`），会 **spawn 一个 pi 子进程**（`src/rpc-once.mjs:14-20`，默认 20–30 s 超时）。若放进 `/v1/plugins`，插件面板会在冷缓存时卡 20 s+，且与 A1/B1 的会话/子进程资源竞争。
- 建议：只读现成 `commandsCache`（有值就带 `counts`，否则 `null` + `cached:false`），契约里写明"不主动生成"。
- 验收：冷启动（`systemctl --user restart pi-hub` 后立刻）`time curl /v1/plugins` < 200 ms，且 `clientIntegrationPoints[0].cached == false`。

### P1-6 契约里没有"服务端能力版本"，客户端又要靠猜
- 建议：顶层加 `contract:"plugins/v1"` + `hubVersion`（复用 `/v1/health` 的 `version`，`src/server.mjs:301`）+ `generatedAt`。客户端据此决定是否显示三段式，而不是靠"404 了再兜底"。
- 验收：旧服务端（`git stash` 到 `ef85ac3^`）上客户端仍走旧兜底且不崩。

### P1-7 弹层的"客户端接入点"段应可点
- 建议：`slash-commands` 一项点击后把 `/` 塞进输入框（现有 `onPickCommand`，`Ui.kt:604`）；`ui-request` 一项只说明"扩展对话框会在会话里弹出"。
- 验收：check-ui.sh grep 三个 `id` 字符串；真机点击后输入框前缀为 `/`。

---

## 4 不改/不值得改

1. **不改 `--no-extensions` 的启动策略**。理由：真源注释写得很清楚（`src/pi-args.mjs:8-13`）——加载 loop/wechat/context-meter 会在手机上被误触发；且 8 个主机扩展里有 `sudo-ttl`、`pi-file-write-guard`、`pi-mailbox`，都不该由手机远程触发。要"用"某个扩展，用 `PI_HUB_EXTENSIONS` 显式注入（`src/pi-args.mjs:16-22`），不要改默认。
2. **不做插件启用/禁用/安装（写操作）**。会写主机 `settings.json`，与"只读审计 + 只读契约"冲突；`pi config`/`pi install` 是 TUI 交互，脱离 TTY 不可靠。
3. **不做扩展热重载（`/reload`）**。pi 的 hot-reload 是 TUI 通道事件，hub 的 RPC 面没有对应命令；要做需先扩 RPC 契约（更大范围）。
4. **不在手机上展示 npm 依赖树**。`~/.pi/agent/npm/node_modules` 有 175 个顶层条目，其中只有 9 个是 pi 包；渲染依赖树既慢又无意义。只展示"pi 包（有 `pi` 字段/`pi-package` 关键字）"。
5. **不把 `local-packages` 目录当"插件来源"重点做**。本机 0 条；给个 `counts.localPackages:0` 即可。
6. **不改 `/v1/extensions` 的响应体**。`Api.kt:518-535` 已按 `{extensions,extras,source}` 解析，改字段名会静默变空（正是本次 bug 的形态）。
7. **不给插件面板加轮询/自动刷新**。弹层是低频入口（`Ui.kt:1812-1813` chip），每次点开拉一次足够（`Ui.kt:608-610`）；加轮询只会放大 P0-2 的挂起概率。
8. **不做 themes 段**。本机 `~/.pi/agent/themes` 不存在；`counts.themes:0` 即可，不单独建段。

---

## 5 证据

### 5.1 命令锚点（全部本机实跑，2026-12-05）

| # | 命令 | 真实输出（节选） |
|---|---|---|
| E1 | `curl -s -H "Authorization: Bearer $(cat ~/.config/pi-hub/token)" http://127.0.0.1:6768/v1/extensions` | `{"extensions":[{"path":"/home/xuqianhui/.pi/agent/npm/node_modules/better-custom-provider/index.ts","ok":true}],"extras":["--mode","rpc","--no-extensions"],"source":"default"}` → **非空，1 条** |
| E2 | `curl -s .../v1/health` | `{"ok":true,"version":"0.2.0","liveSessions":0,"idleMs":600000}` |
| E3 | `systemctl --user is-active pi-hub` + `ps -o lstart= -p <MainPID>` | `active` / `六 12月 5 09:54:40 2026`（进程比 `app-debug.apk` 的 10:36 更早启动，但晚于加路由的 `ef85ac3` 12-04 23:52） |
| E4 | `ss -ltnp \| grep 6768` | 只有 `0.0.0.0:6768` 一个 hub；**无第二个旧实例** |
| E5 | `pi --version` / `pi list` | `1.8.0` / **8 条** `User packages`（5 个 `npm:` + 3 个 `../../pi-plugins/*`），逐条 realpath 均存在 |
| E6 | `jq -r '.packages[]' ~/.pi/agent/settings.json` | 同 8 条，顺序一致（settings 是真源，`pi list` 是同一份的渲染） |
| E7 | `ls -la ~/.pi/agent/extensions/` | 7 个 symlink（firefox-browser-prompt / pi-file-write-guard / pi-mailbox / pi-sub-view / session-lock.ts / sudo-ttl.ts / web-search）+ 目录 `subagent/`（仅 `config.json`）+ 备份 `session-lock.ts.orig-20261204` → **可加载 8，条目 9** |
| E8 | python 扫 `~/.pi/agent/npm/node_modules/**/package.json`（`pi` 字段或 `pi-package` 关键字） | **9 个**：`@agentoom/pi-extension-manager 1.0.1`、`@fanchaozz/provider-manager 1.1.0`、`@inobit/pi-undo 0.1.3`、`@pi-archimedes/core 2.15.0`、`@pi-archimedes/sudo 2.15.0`、`better-custom-provider 2.2.0`、`pi-auto-unattended 0.8.2`、`pi-loop-core 0.5.0`、`pi-subagents 0.90.0`（其中只有 5 个在 settings 里 → 另外 4 个是依赖/残留在 node_modules） |
| E9 | `ls ~/.pi/agent/local-packages` | 空 → **0** |
| E10 | `find ~/.pi/agent/skills -name SKILL.md \| wc -l` / `ls -d ~/.pi/agent/skills/*` | **62** / 10 个分类目录（android, creative, devops, gaming, mlops, networking, note-taking, productivity, research, software-development） |
| E11 | `ls ~/.pi/agent/prompts \| wc -l` | **2**（release.md, wrapup.md） |
| E12 | `ls -d ~/.pi/agent/themes` | `No such file or directory` → **0** |
| E13 | `jq '.mcpServers\|length' ~/.pi/agent/mcp.json` / `pi mcp list` | **1** / `coolapk: disabled (codemode, global)` |
| E14 | `curl -s .../v1/commands \| jq '.commands\|length'` | **74** = `{skill:65, prompt:8, extension:1}`；extension 只有 `custom-provider`；skill 首项 `skill:gsi-device-adaptation`；prompt 含 `release/wrapup/council/review-loop` 等（多于本机 `prompts/` 的 2 个 → 说明**包的 prompts/skills 生效**） |
| E15 | `curl -s .../v1/models` | `HTTP=200 t=0.25s`，模型表正常（→ 排除"models 失败拖垮 `Pair`"这条假设） |
| E16 | `curl -s .../v1/nope` | `HTTP=404 {"error":{"message":"no route: GET /v1/nope","code":"no_route"}}` |

### 5.2 代码锚点

| # | 锚点 | 关键内容 |
|---|---|---|
| C1 | `pi-hub/src/pi-args.mjs:15-27` | `extensionPaths()` 唯一候选 = `~/.pi/agent/npm/node_modules/better-custom-provider/index.ts` |
| C2 | `pi-hub/src/pi-args.mjs:40-42` | `["--mode","rpc","--no-extensions"]` + 逐条 `-e` |
| C3 | `pi-hub/src/server.mjs:167-190` | `describeExtensions()`：`statSync` 存在性 → `{path, ok, error?}` + `extras` + `source` |
| C4 | `pi-hub/src/server.mjs:313-315` | 路由挂载点（`/v1/plugins` 应插在同处） |
| C5 | `pi-hub/src/server.mjs:659-665`、`98-109` | `/v1/commands` 与 5 min 缓存（**spawn pi**） |
| C6 | `pi-hub/src/server.mjs:641-657`、`667`、`685` | 客户端接入点：扩展 UI 对话框、上传、下载 |
| C7 | `pi-hub/src/server.mjs:755` | 未命中路由 = 404 `no_route`（旧服务端表现） |
| C8 | `pi-hub-android/.../Api.kt:518-535` | `extensions()`：`optJSONArray("extensions") ?: JSONArray()` → **字段名不对就静默空数组** |
| C9 | `pi-hub-android/.../Api.kt:152-157` | `connectTimeout 12s` + `readTimeout(0)`（= 无限） |
| C10 | `pi-hub-android/.../Api.kt:669` | `hasConfig() = token.isNotBlank() && baseUrl.isNotBlank()` |
| C11 | `pi-hub-android/.../ViewModel.kt:1348-1364` | `refreshExtensions()`：`!hasConfig()` 静默 return；`Pair(extensions(), models())` 任一失败→只写 `extensionsError` |
| C12 | `pi-hub-android/.../Ui.kt:1032-1035` | 空数组 → 「没有加载任何插件。」（无条件、单段） |
| C13 | `pi-hub-android/.../Ui.kt:1077-1098` | 错误分支 + `/v1/commands` 兜底文案「来源：/v1/commands（旧服务端无 /v1/extensions）」 |
| C14 | `pi-hub-android/.../Ui.kt:608-610`、`1812-1813` | chip 点击先 `refreshExtensions()` 再开弹层（无 await、无重试） |
| C15 | pi 文档 `docs/extensions.md:129-134` | 扩展发现规则（`*.ts/*.js`、`*/index.ts`、`*/package.json` 带 `pi.extensions`，只下一层） |
| C16 | pi 文档 `docs/settings.md:159-167` | `packages/extensions/skills/prompts/themes` 语义；`builtin:mcp` 等内置扩展被 `--no-extensions` 一并关闭 |
| C17 | pi 文档 `docs/packages.md:17`、`40-59` | `pi list` 是"配置的包"的权威视图；无 `pi` 清单时按约定目录发现 resources |

### 5.3 "no extension" 根因排序（含判别命令；**标注需真机确认**）

| 排名 | 假设 | 支持证据 | 反证/边界 | 判别命令 | 置信度 |
|---|---|---|---|---|---|
| **1** | **语义错配（结构性真因）**：`/v1/extensions` 只报 1 条 `-e` 路径，主机 8 包/8 扩展/62 skill 全不可见；空数组时文案是"没有加载任何插件。"，用户读作 "no extension" | C1/C3/C12 + E1（只有 1 条）+ E5/E7/E10 | 无法解释"永远"——若这道那是"永远看起来像没插件"，与观察一致 | `curl /v1/extensions \| jq '.extensions\|length'`（=1）；`grep -c '没有加载任何插件' Ui.kt` | **高**（代码 + 实测，无需真机） |
| **2** | **客户端静默/挂起**：`readTimeout(0)` + `!hasConfig()` 静默 return + 空/错误判定顺序 → 弹层永久「加载中…」或旧数据 | C9/C10/C11/C12/C13 | 无法解释"显示 no extension"字面文案（那种情况显示的是"加载中…"） | 需真机截图确认屏幕上到底是「没有加载任何插件。」还是「加载中…」；`logcat` 看有无 `HubHttpException` | 中（**需真机确认**） |
| **3** | **进程/版本错配**：加路由的 `ef85ac3` 是 12-04 23:52，而 systemd 进程直到 12-05 09:54:40 才重启（unit 注释：重启后 spawn pi ENOENT）。09:54 之前测 → `/v1/extensions` 404 `no_route`，且 `/v1/commands` 也因 spawn 失败 503 → 面板近乎空 | C7 + E3 + systemd unit 注释 `# systemd 默认 PATH 里没有 ~/.pi/agent/bin（重启后 spawn pi ENOENT）` | 现在是好的（E1/E14 均 200），只能解释"曾经总显示" | `systemctl --user show -p ActiveEnterTimestamp pi-hub` 与 `git log -1 --format=%ci ef85ac3` 对比；真机看一下错误行文本是否是 `no route: GET /v1/extensions` | 中（**需真机确认**：用户在 09:54 之前还是之后测的） |

> 已排除的假设（留证，避免下一轮重复猜）：
> - `/v1/models` 失败拖垮 `Pair` → E15 实测 200/0.25 s；
> - 有第二个旧 hub 实例在别的端口 → E4 只有一个监听 + 一个 node 进程；
> - 服务端返回空数组 → E1 非空；
> - 客户端字段名不匹配（如服务端返回 `loaded`）→ `src/server.mjs:186` 确为 `extensions`，`Api.kt:520` 读同名。

### 5.4 `GET /v1/plugins` 契约评审（草案 = PLAN §3）

**草案的问题（逐条）**

| # | 草案位置 | 问题 | 建议 |
|---|---|---|---|
| D1 | `host.settingsPackages[].exists` + "realpath 必须落在 `~/.pi/agent` 子树，否则剔除" | 本机 3 个包是 `../../pi-plugins/*`，7 个扩展是仓外 symlink → 按字面实现会把它们全剔掉，正好剔掉用户最关心的东西 | 白名单分两档：agentDir 子树 + "settings/extensions 里声明过的 source"；后者输出 `outsideAgentDir:true` + `linkTarget`，不跟随二次 symlink |
| D2 | 路径安全只有 realpath | broken symlink 时 `realpathSync` 抛 `ENOENT`，草案未定义 → 实现者多半写成 500 或静默丢弃 | `lstat` 优先：`broken:true, exists:false, error:"ENOENT"`，整体仍 200 |
| D3 | `extensions[].exists` | 只给 exists 会把 `session-lock.ts.orig-20261204` 与 `subagent/`（无 index.ts）算成插件 → 9 ≠ 8 | 加 `loadable` + `reason`（规则见 `docs/extensions.md:131-134`） |
| D4 | `counts.mcpServers` 仅数字 | 1 个但 `enabled:false`，且 hub 侧 `builtin:mcp` 被 `--no-extensions` 关 → 用户会问"那为什么用不了" | 段内给 `mcpServers:[{name,enabled,transport}]`，hub 段给 `mcpActive:false` + `why` |
| D5 | `clientIntegrationPoints[].source:"/v1/commands"` | 没有条数/可用性，且若实现时"顺手"调用 `listCommands()` 会 spawn pi（20–30 s） | 只读 `commandsCache`（`server.mjs:98-109`），输出 `cached:bool` + `counts:number\|null`，契约写明"不生成、不等待" |
| D6 | "每段最多 200 条，超 `truncated:true`" | 没说 `truncated` 挂哪层 | 每段统一 `{items:[], total:int, truncated:bool}` |
| D7 | `errors:[{path,error}]` | 缺 `section`，客户端无法定位是哪一段出错 | `errors:[{section,path,error}]`；`themes` 目录缺失 → `counts:0`，**不算 error** |
| D8 | 兼容关系只写了"`/v1/extensions` 保留" | 没有防漂移断言，两份逻辑迟早不一致 | `hub` 段 = `describeExtensions()` 原样；smoke 加 `plugins.hub === extensions` 断言 + 变异测试 |
| D9 | 顶层缺能力标识 | 客户端只能靠"404 了再兜底" | 加 `contract:"plugins/v1"`、`hubVersion`（取 `/v1/health` 的 `version`）、`generatedAt`、`readOnly:true` |

**最终字段表（L0 裁定用；语义只读、只 `stat` 不读内容）**

```json
{
  "contract": "plugins/v1",
  "readOnly": true,
  "generatedAt": "2026-12-05T…Z",
  "hubVersion": "0.2.0",
  "host": {
    "agentDir": "/home/xuqianhui/.pi/agent",
    "settingsPath": "/home/xuqianhui/.pi/agent/settings.json",
    "packages": { "items": [{"source":"npm:pi-subagents","scope":"user","resolved":"/…","exists":true,"outsideAgentDir":false,"version":"0.90.0"}], "total": 8, "truncated": false },
    "extensions": { "items": [{"path":"/…/extensions/web-search","name":"web-search","kind":"symlink","linkTarget":"/home/xuqianhui/pi-plugins/web-search","outsideAgentDir":true,"broken":false,"exists":true,"loadable":true,"reason":null,"mtime":"…"}], "total": 9, "truncated": false },
    "npmPiPackages": { "items": [{"name":"better-custom-provider","version":"2.2.0","hasPiManifest":true,"keywords":["pi-package"]}], "total": 9, "truncated": false },
    "localPackages": { "items": [], "total": 0, "truncated": false },
    "skills":   { "total": 62, "items": [] },
    "prompts":  { "total": 2,  "items": [] },
    "themes":   { "total": 0,  "items": [] },
    "mcpServers": { "items": [{"name":"coolapk","enabled":false,"transport":"http"}], "total": 1, "truncated": false },
    "counts": { "skills": 62, "prompts": 2, "themes": 0, "mcpServers": 1, "packages": 8, "extensionsLoadable": 8 }
  },
  "hub": {
    "loaded": [{"path":"/…/better-custom-provider/index.ts","ok":true}],
    "extras": ["--mode","rpc","--no-extensions"],
    "source": "default",
    "noExtensions": true,
    "mcpActive": false,
    "mcpWhy": "--no-extensions 同时关闭 builtin:mcp"
  },
  "clientIntegrationPoints": [
    {"id":"slash-commands","name":"斜杠命令","source":"/v1/commands","cached":true,"counts":74,"countsBySource":{"extension":1,"skill":65,"prompt":8},"writable":false},
    {"id":"ui-request","name":"扩展 UI 对话框","source":"POST /v1/sessions/:id/ui/:uiId","writable":false},
    {"id":"hub-extensions","name":"hub 扩展注入","source":"PI_HUB_EXTENSIONS","writable":false}
  ],
  "errors": []
}
```

硬约束（建议保留草案的，并补三条）：
- 每段 ≤200 条，`{items,total,truncated}`；单项字段只有 name/path/version/scope/exists/loadable/mtime，**不读文件内容**；
- `realpath` 失败不 500：`broken/exists:false/error` 三项都出；路径安全按 D1 两档；
- 整体只做 `fs.statSync/lstatSync/readdirSync + readFileSync(settings.json/mcp.json 两个小 JSON)`，**不 spawn 任何子进程**（时延应 < 50 ms）；
- `/v1/extensions` 响应体**逐字节不变**，其 `extensions` 语义 = `plugins.hub.loaded`，smoke 断言相等；
- 客户端三段标题固定为 **主机已安装（只读）** / **本机 hub 已加载** / **客户端接入点**，且**永不**再用「没有加载任何插件。」作为 hub 段空态（改为"本机 hub 未通过 -e 注入扩展（正常）"）。

---

## 6 需真机确认（A3/B3 持有设备，本 lane 禁 adb）

1. 插件弹层上空态的确切文案（「没有加载任何插件。」vs「加载中…」vs 红字错误 + `no route: GET /v1/extensions`）——决定 §5.3 排第 2 还是第 3。
2. 手机上配置的 `baseUrl` 是否就是 `http://192.168.7.9:6768`（或 tailscale 地址），以及 token 是否与 `~/.config/pi-hub/token` 一致——排除"连的是别处/别机"。
3. 首次打开时间点相对 hub 重启（12-05 09:54:40）的先后。
