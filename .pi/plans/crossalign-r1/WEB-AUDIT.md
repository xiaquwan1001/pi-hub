# 网页端 × 安卓端对齐 R1 —— 网页侧审计（WA，只读）

- 审计对象：`pi-hub/`（HEAD `ca9e0a3`，运行实例 v0.13.0 @ 127.0.0.1:6768）、对照 `pi-hub-android/`（HEAD `c7baf8c`）
- 契约来源：`.pi/plans/crossalign-r1/PLAN.md` §0 W1–W5 / §1 / §3
- 纪律：未改任何源码/测试/服务配置；`pi-hub/.pi/plans/crossalign-r1/WEB-AUDIT.md` 为本报告唯一仓库内写入；截图与脚本落 `/tmp/pi-hub-web-crossalign/`
- 实测手段：`curl` + cookie（`/v1/web/login`）、无头 Firefox（`--screenshot`）+ Marionette 驱动（自定义 62 行客户端 `/tmp/pi-hub-web-crossalign/mari.py`，无第三方依赖），读 `getComputedStyle` 与 DOM

## 1 矩阵

| 编号 | 现状锚点（网页） | 安卓对照锚点 | 实现要点 | 验收方式 |
|---|---|---|---|---|
| W1 | `web/app.js:276-286` `groupSessions()` 只按 cwd 分组、组内按 `updatedAt` 降序，**无条数上限**；`web/app.js:405-420` 逐行 `append` 全部 `group.rows` | `Ui.kt:3939-3950` `workspacePreviewLimit(total, active)`；调用点 `Ui.kt:3608`；截断判定 `Ui.kt:3609-3612`；尾部行 `Ui.kt:3624-3628` + `Ui.kt:3921-3932` `ShowAllSessionsRow` | 纯函数 `workspacePreviewLimit(total, active)` 逐档复刻（见下表）；`truncated = !search && rows.length > limit`；尾部行文案/缩进按安卓；点击后该组 `limit=Infinity` 存 `state.expandedGroups`（内存态，不落 localStorage） | `test/web-model.mjs` 与安卓同表逐档比对（total=0..250 全扫）+ 真浏览器截图 `/tmp/pi-hub-web-crossalign/07-truncated.png`、`08-expanded-group.png` |
| W2 | `web/app.js:283-285` 组序 = 组内最新 `updatedAt` 降序（**不是会话数**）；全仓 `web/*.js` 里 `grep -c v1/workspaces` = **0**（前端从未请求该接口） | 无直接对照（安卓 `mergeWorkspaces` 走 `ServerWorkspace`，`ViewModel.kt:3419`）；服务端 `src/workspaces.mjs:20-36` `normalizeWorkspacePath`、`:107-111` 排序键 | 新增 `normalizeWorkspacePath()`（前端等价实现）+ 组键改为归一化 cwd；组序 `sessions` 降序 → `live` 降序 → `lastUsedAt` 降序（null 最后）→ `path` 升序；**禁止 `sessions+live` 求和**（见 §2-P1-1） | `test/workspaces.mjs:43-61` 的 9 条 normalize 夹具做成 parity 单测；实测数据（本文件 §5）上组序与纯函数输出一致 |
| W3 | 六个操作全部隐式绑定 `state.sessionId`：`exportSession` `app.js:1941-1950`、`fetchExport` `app.js:1921-1928`、`shareSession` `app.js:1953-1970`、`forkSession` `app.js:1886-1920`、`deleteSession` `app.js:2334-2370`、`rename` 内联 `app.js:2581-2592`、`compact` 内联 `app.js:2593-2602`；会话行 `app.js:405-420` **无任何按钮**（实测 `document.querySelectorAll('.session-item button').length === 0`） | 安卓 `ActionSheetTarget.SessionTarget(s, anchor)`（`Ui.kt:965`）+ 会话行 `onLongClick`（`Ui.kt:3621`） | 六个函数加 `(id = state.sessionId)` 参数；会话行右加 `button.session-more`（`stopPropagation`）；菜单复用 `openMenuAt(anchor)` | 真浏览器：对**非当前**会话点分享 + 删除各一次；静态断言菜单项 ≥5（`test/web-ui.mjs`） |
| W4 | 常驻用量条 `index.html:100` `#usage-bar` + `app.js:694-700` `renderUsage()`；字段口径在 `web/model.js:80-105` `usageLines(stats, usage)`（取 `state.stats`，即**会话累计**，非本轮）；`app.js:829-832` 用 `u.inputTokens`/`u.outputTokens`（**不存在**，见 §2-P0-1） | 安卓每轮 assistant 末尾一条 meta（对照 `web/app.js:651-656` 现有 `model · 耗时`） | 删 `#usage-bar`；每轮 meta 末尾追加 `.turn-usage`（缓存命中% / 本轮 prompt=`input+cacheRead+cacheWrite` / 速率=`output/(durationMs/1000)` / 本轮 `cost.total`）；顶栏 ⋯ 加「用量统计」弹层读 `state.stats` 全字段 | 真浏览器两轮截图（每轮末尾各有自己的数字，页面无固定用量条）+ 单测「每轮数字取本轮 usage」 |
| W5 | `web/style.css:1078-1083` `.count{display:none}`；`style.css:1085-1087` `[aria-expanded="false"] .count{display:inline}`；`app.js:358-361` 建 `.count`；`app.js:392-402` `applyCollapsed()` 设 `aria-expanded` | 无对照（安卓工作区头无「N 个会话」） | **实测已正确，只做回归断言，禁改反** | 真浏览器折叠/展开各一次 `getComputedStyle(.count).display` + 截图（见 §5-W5） |

### W1 逐档表（网页必须逐字复刻）

源码口径 `pi-hub-android/app/src/main/java/dev/pi/hub/Ui.kt:3939-3950`（下面表格由该函数直接计算得出，非转述文档）：

| total | base（非当前组） | active（当前会话所在组）base+1 | 结果 = `min(total, min(7, max(3, bumped)))` |
|---|---|---|---|
| 0 | — | — | 0 |
| 1 | — | — | 1 |
| 2 | — | — | 2 |
| 3 | — | — | 3 |
| 4 | 3 | 4 | 3 / 4 |
| 5 | 3 | 4 | 3 / 4 |
| 6 | 4 | 5 | 4 / 5 |
| 7–10 | 4 | 5 | 4 / 5 |
| 11–20 | 5 | 6 | 5 / 6 |
| 21–35 | 6 | 7 | 6 / 7 |
| >35 | 7 | 7 | 7 / 7 |

- `total <= 3` 直接 `return total`（**先判**，所以 0/1/2/3 恒等，`active` 无效）。
- `active` 的安卓定义是**工作区级**：`Ui.kt:3605` `val active = ws.path == st.activeCwd && ws.path.isNotBlank()`——等价于「当前会话在该组」，与 PLAN §3「active（当前会话在该组）」同义，但实现时以 `cwd === state.sessions.find(id===sessionId).cwd` 判定即可，注意**「未分类/空 cwd」组永远 active=false**（安卓 `isNotBlank()` 短路）。
- 搜索态不截断：`Ui.kt:3609` `val truncated = searchQuery.isBlank() && sessions.size > limit`，`Ui.kt:3631-3632` 注释同义。
- **「显示全部」入口的真实行为与 PLAN §3 不同**（见 §2-P1-2）：安卓 `onViewAll`/`ShowAllSessionsRow` 都调 `onExpandWorkspace(ws)` = `Ui.kt:974-977` → `vm.expandWorkspace(ws)`（`ViewModel.kt:3409-3413`）**打开一个二级页并 `drawerState.close()`**，不是「本组就地展开」。
- 安卓文案是 `查看全部 N 个会话 ›`（`Ui.kt:3924`），PLAN §3 写「显示全部 N 个会话」；缩进 `start=26dp,end=12dp,top=6dp,bottom=8dp`（`Ui.kt:3931`）。

## 2 问题清单

### P0-1 · W4：`turn_end` 的真实 usage 字段名与 `app.js:832` 用的名字不一致 → 「用量统计」toast 显示 undefined

- **现象**：消息右键菜单「用量统计」会 toast 出 `入 undefined · 出 undefined · 共 16.57M`。
- **锚点**：
  - 真实字段（真会话文件 `~/.pi/agent/sessions/--home-xuqianhui-mprime--/2026-11-07T01-47-36-306Z_01a1b3b0-93f2-738e-a7dc-9a869356dd86.jsonl`，第 1 条含 usage 的 assistant 行）：
    `"usage":{"input":3477,"output":162,"cacheRead":4032,"cacheWrite":0,"reasoning":14,"totalTokens":7671,"cost":{"input":0.003477,"output":0.00016199999999999998,"cacheRead":0.0004032,"cacheWrite":0,"total":0.0040422,"totalFromProvider":false}}`，同条消息另有顶层 `"durationMs":<number>`。
  - SSE 侧原样透传：`src/pi-session.mjs:588-589` `case "turn_end": return { emit: { type: "turn_end", usage: ev.message?.usage ?? null } }`（**只转发 usage，不转发 `durationMs`**）。
  - web 侧错误取字段：`web/app.js:829-832`（`u.outputTokens`、`u.inputTokens`）。
- **影响**：字段永远 `undefined` → `formatTokens(undefined)` 走 `Number(undefined)||0` 返回 `"0"`（`web/model.js:66-71`），实际显示「入 0 · 出 0」而非真值；且 W4 要渲染的「本轮」四要素全部依赖这组名字，写错就是整条 `.turn-usage` 空行。
- **附带（同属 W4 阻塞）**：本轮 `durationMs` 拿不到 —— 实时路径只有 `tool.durationMs = ev.durationMs`（`app.js:1193`），assistant 项从未被赋值；历史路径有 `web/model.js:213` `durationMs: m.durationMs ?? null`。所以「本轮速率 tok/s」在**不刷新页面**时无数据。
- **建议**：改成 `u.input / u.output / u.cacheRead / u.cacheWrite / u.totalTokens / u.cost.total`（`cost` 是对象，`model.js:99-102` 现有 `usage?.cost` 判断 `typeof === "number"` 对本轮 usage 永远 false，也要改）；速率要么等历史重载、要么让 `pi-session.mjs:589` 追加 `durationMs: ev.message?.durationMs ?? null`（服务端只增字段，向后兼容）。
- **验收**：单测喂上面那条真实 usage JSON，断言渲染出 `入 3.5k · 出 162 · 共 7.7k` 与速率；真浏览器截图两轮各自的 `.turn-usage`。

### P1-1 · W2：`/v1/workspaces` 的 `sessions` 与 `live` **会**双计同一 live 会话，且 `sessions` 未按 id 去重

- **现象**：实测（cookie 登录后，见 §5-W2）`Σ workspaces.sessions = 1182`，而 `/v1/sessions` 的 `total = 1173`；`Σ workspaces.live = 2`，这两个 live 会话**同时**出现在 `sessions` 计数里。
- **锚点**：
  - `src/workspaces.mjs:90-97` 遍历 `listSessions()` 全量行累加 `g.sessions`；`:98-105` 遍历 `registry.list()` 累加 `g.live`——**两个独立计数器，无 id 交集判断**。文档 `src/workspaces.mjs:66-67` 只声称「刚建还没落盘的会话 `sessions=0, live=1`」，没有排除「已落盘且仍 live」的常见情形。
  - `src/server.mjs:1442-1446` 的入参就是 `listSessions({limit:MAX_SAFE_INTEGER})`（**原始磁盘行，无 id 去重**）+ `registry.list()`；对照 `/v1/sessions` 走 `mergedSessions()`（`src/server.mjs:798-857`），后者在 `:834-847` 按 id 去重并字段合并，`:848` `total = unique.length`。
  - 双计实证：`GET /v1/sessions/14f929c7-a0ae-43e2-93ef-9930abad99c5` → `{"live":true,"index":{...,"cwd":"/home/xuqianhui/y700-elden"}}`；`index` 非空即说明该 id 在 `listSessions()` 里（`src/sessions-index.mjs:354-357` `findSession` 走 `listSessions`），而 `/v1/workspaces` 里 `/home/xuqianhui/y700-elden` 是 `sessions:249, live:1`。
- **影响**：`sessions + live` 求和会把每个「在跑的已落盘会话」多加 1（本机 2 个）；反过来只用 `live` 会漏。差值 1182−1173=9 是**另一件事**：`/v1/workspaces.sessions` 没有 id 去重，同一会话文件在两个项目目录各一份时累加两次（`mergedSessions` 注释 `src/server.mjs:830-833` 正是这个真实场景），所以 per-workspace 的 `sessions` 是「磁盘行数」而非「会话数」。
- **建议排序/计数公式**：
  - 排序键用 `sessions`（磁盘行数）降序 → `live` 降序 → `lastUsedAt` 降序 → `path` 升序（与 `src/workspaces.mjs:107-111` 的服务端序只在第一键不同；服务端目前是 `lastUsedMs` 降序）。
  - **禁止 `sessions+live`**。
  - 组头若要显示总数，只在 `search` 为空且值来自 `/v1/workspaces` 时显示，并按「sessions（行数口径）」，不与本地行数相加。
  - `/v1/workspaces` 不可达 → 退回本地 `group.rows.length` + 组内最新 `updatedAt`，**组头不加假数字**（PLAN §3 已定）。
- **前端归一化规则（必须与服务端逐字等价，`src/workspaces.mjs:20-36`）**：
  1. 非字符串或 `""` → `""`（调用方丢弃，不入组、`src/workspaces.mjs:92`）；
  2. `absolute = raw.startsWith("/")`；
  3. 按 `/` 切段，丢弃空段与 `.`；
  4. `..`：栈顶存在且不是 `..` 就 pop；否则**绝对路径丢弃**、**相对路径保留 `..`**；
  5. 绝对路径返回 `"/" + segments.join("/")`（注意 `/` 特例：空 segments → `"/"`），相对路径返回 `join`，**不做 realpath**、不补尾 `/`。
  - 夹具直接复用 `test/workspaces.mjs:43-53` 的 9 条 + `:58-61` 两条：`"/w/"→"/w"`、`"/w//x"→"/w/x"`、`"/w/./a/../b"→"/w/b"`、`"/w/a/b/../.."→"/w"`、`"/"→"/"`、`"///"→"/"`、`"/../w"→"/w"`、`""→""`、`"plain/dir/"→"plain/dir"`、`null/undefined/42→""`、`"/definitely-not-a-real-dir-xyz/w/"→"/definitely-not-a-real-dir-xyz/w"`。
- **验收**：同一份 `/v1/workspaces` 实测 JSON 上，前端纯函数输出的组序与手算一致；上述 11 条夹具 0 失败。

### P1-2 · W1：安卓「查看全部」是**导航到二级页**，不是「本组就地展开」——与 PLAN §3 冲突

- **现象**：PLAN §3 要求「点开后本组不再截断（仅本会话内存态）」；安卓真实实现是关闭抽屉 + 打开工作区二级页。
- **锚点**：`Ui.kt:974-977`（`onExpandWorkspace = { ws -> vm.expandWorkspace(ws); drawerState.close() }`）、`Ui.kt:3608`、`Ui.kt:3626`、`ViewModel.kt:3409-3413`（`expandedWorkspace = workspace` + `loadAllSessions()`）。
- **影响**：网页没有「工作区二级页」这条路由，就地展开是合理的网页等价物（且 PLAN §0 W1 的验收口径写的就是「点开后本组不再截断」）。
- **建议**：按 PLAN 实现就地展开，**在代码注释与 REPORT 里写明「与安卓的导航式不同，网页用就地展开，语义对齐 PLANC §3」**；不要为此新增路由。同时把文案按 PLAN 用「显示全部 N 个会话」，或与安卓统一成「查看全部 N 个会话 ›」——**二选一，别混**（审计只要求一致且写进测试）。
- **验收**：截图 `07-truncated.png`（尾部行存在）→ 点击 → `08-expanded-group.png`（该组行数 = 全量，其它组仍截断）；刷新页面后该组回到截断态（证明不持久化）。

### P1-3 · W3：改成 `(id)` 参数化后**必须改的所有调用点**（服务端按 id 工作，但会 spawn）

- **现状调用链（网页）**：

  | 函数 | 定义锚点 | 读 `state.sessionId` 的位置 | 现有触发点 |
  |---|---|---|---|
  | `exportSession` | `app.js:1941-1950` | 内部 `fetchExport()` → `app.js:1922` | 顶栏 ⋯ `btn-export` `app.js:2621-2624` |
  | `fetchExport` | `app.js:1921-1928` | `:1922` URL 拼接 | 被 `exportSession`/`shareSession` 调用 |
  | `shareSession` | `app.js:1953-1970` | 经 `fetchExport` + `sessionTitle(state.session, state.sessionId)` `:1957` | `btn-share` `app.js:2625-2628` |
  | `forkSession({item,clone})` | `app.js:1886-1920` | `:1887` 守卫 + `:1895` URL + `:1909` 回填输入框 | `btn-fork-clone` `app.js:2617-2620`、消息菜单 `app.js:819-821` |
  | `deleteSession` | `app.js:2334-2370` | `:2336-2337`（`id`、`label`）、`:2340` URL、`:2347-2369` 清当前会话状态 | `btn-delete-session` `app.js:2656-2659` |
  | 重命名（内联，**无函数**） | `app.js:2581-2592` | `:2583`、`:2584` prompt 初值、`:2587` URL、`:2588` 改标题 | `btn-rename` |
  | 压缩（内联，**无函数**） | `app.js:2593-2602` | `:2595`、`:2597` URL | `btn-compact` |

- **参数化要动的行**：`1921-1928`（`fetchExport(id = state.sessionId)`，两处调用改传参）、`1941-1950`、`1953-1970`（`shareSession(id = state.sessionId)`，标题取 `state.sessions.find(...)` 而不是 `state.session`）、`1886-1920`（`forkSession({id = state.sessionId, item, clone})`，`item` 分支仍只在当前会话可用——`userIndex` 只对本会话有意义）、`2334-2370`（`deleteSession(id = state.sessionId)`：非当前会话**跳过** `2347-2369` 的清空/重启逻辑，只 `loadSessions()` + `renderDrawer()`）、`2581-2592`、`2593-2602`（抽成 `renameSession(id)` / `compactSession(id)` 两个函数，**PLAN §3 点名的这两个名字当前并不存在**，审计确认全仓 `rg -n "function renameSession|function compactSession|function forkCloneSession"` = 0 命中）。
- **服务端按 id 工作（确认）**：README 路由表 `pi-hub/README.md:518` `POST /v1/sessions/:id/name`、`:519` `/compact`、`:536` `/export`、`:539` `/fork`、`:541` `DELETE /v1/sessions/:id[?delete=1]`；源码 `src/server.mjs:1705-1711`（name）、`1817-1821`（compact）、`1594-1595`（export）、`1739-1741`（fork）、`1794-1814`（DELETE，`delete=1` 时 `peekSessionLock` 判活 → `409 session_locked` 且**不删文件**）。
- **风险（必须写进实现注释）**：`export`/`name`/`fork`/`compact` 全部走 `requireLive()`（`src/server.mjs:868-873`），非 live 会话会被 `registry.open(...)` **spawn 一个 pi 子进程**再执行。也就是「对非当前会话点分享」= 拉起一个 pi 进程（秒级 + 占锁）。`DELETE` 不 spawn（`src/server.mjs:1795-1796` 只在 live 时 `stop`）。
- **会话行现状确认没有 ⋮**：`app.js:405-420` 只 `item.append(name, line)`；实测 `document.querySelectorAll('.session-item button').length === 0`（§5-W3）。
- **菜单项顺序现状与 PLAN §3 不一致**：`index.html:60-68` 实际是 `重命名 / 复制为新分支 / 导出 / 分享 / 压缩上下文 / 检查更新 / 设置 / 删除 / 退出`；PLAN §3 要求「重命名 / 复制为新分支 / 导出 / 分享 / 删除 / 压缩上下文」。**实现 lane 需要在会话行菜单里按 PLAN 顺序重排（删除在压缩之前）**，且 `btn-update/btn-settings/btn-logout` 不应进会话行菜单。
- **验收**：真浏览器对**非当前**会话：分享 → 断言下载/`navigator.share`；删除 → 断言该 id 从列表消失且 `GET /v1/sessions/:id` 404。静态断言会话行菜单项顺序。

### P2-1 · W6：首屏 `limit=200` 与 `/v1/workspaces?limit=2000` 的加载时机与开销

- **现状锚点**：`app.js:298` `older ? … : "/v1/sessions?limit=200"`；`app.js:2243-2248` `start()` 已用 `Promise.all([loadCsrf(), loadModels(), loadSessions()])` 三路并发；`app.js:311` 每次 `loadSessions` 都 `renderDrawer()`；翻页 `app.js:432-440` 显示「加载更早（200/1173）」。`/v1/workspaces` 前端**零调用**。
- **实测开销**（本机 1173 个会话）：`/v1/sessions?limit=200` = **2.0–12.6 ms**，`/v1/workspaces?limit=2000` = **1.2–1.7 ms**；两者共享 `scanSessions` 的 3 s 缓存（`src/sessions-index.mjs:16` `CACHE_TTL_MS = 3000`、`:212`），跨 3 s 缓存窗口时全量扫描约 10 ms。
- **结论/建议**：不需要串行等待。两者放进同一个 `Promise.all` 里（`/v1/workspaces` 加 `.catch(() => null)` 降级），首屏总代价 ≈ `max(models, sessions)` 不变，增量 < 2 ms。**但**：`/v1/workspaces.sessions` 是全量计数、当前 200 行只覆盖 1173 中的一部分（实测 `y700-elden` 服务端 249 vs 本地已载入 32），所以**组头数字必须来自 `/v1/workspaces`，不能用本地 `rows.length`**；W1 的截断判定同理——PLAN §0 W1 写的是「按工作区截断」，若用本地行数，`total` 会被 200 行上限压小（`pi-hub-suite` 本地 39 / 服务端 42）。建议截断判定用 `rows.length`（本组实际能显示的行），组头若显示总数用服务端值，**两个数不混用**，并在注释里写明。
- **验收**：`test/web-crossalign.mjs` 断言一次 `loadSessions()` 只发一对请求；真浏览器 Network 面板/截图不做要求。

### P2-2 · W5：用户观察与代码/实测**不符**

- **实测（Marionette，真实浏览器，真实 hub 数据）**：同一组 `/home/xuqianhui/lobcorp-remake-rs`（25 行）
  - 展开态：`aria-expanded="true"`、`.count` 文本 `25 个会话`、`getComputedStyle(.count).display = "none"`、`visible = false`、`rows.hidden = false`
  - 折叠态（`toggle.click()` 后）：`aria-expanded="false"`、`display = "block"`、`visible = true`、`rows.hidden = true`
  - 再展开：回到 `display = "none"`；`localStorage["pihub.collapsedGroups"] = "[]"`
- **结论**：**当前 HEAD 已是「折叠才显示」，与用户描述相反**。按 PLAN §0 W5 的规定，本条降级为「旧缓存/部署版本核实」，**实现 lane 只做回归断言，禁改反**。
- **差异来源候选（未确证，标注为推断）**：`web/sw.js:5` `CACHE = "pihub-shell-v4"`、`:29-40` 外壳走 **network-first**、失败才回落缓存 —— 正常情况下不会产生旧 CSS；但 (a) 若浏览器仍装着更早版本（cache 名不同/旧 SW 未激活）或 (b) 用户看的是另一个部署/端口/旧标签页，(c) 该 CSS 规则只有 2 条（`grep -n "\.count" web/style.css` → 仅 `1078`、`1085`），不存在第二条把语义写反的规则。**我无法从现状复现用户描述的状态**，这是本报告唯一未闭环项。
- **验收**：回归断言（`test/web-ui.mjs` 加两条正则：默认 `display:none`、`[aria-expanded="false"]` 时 `display:inline`）+ 用 V 的截图重录一次；若用户仍能复现，让用户提供 `navigator.serviceWorker.controller.scriptURL` 与 `caches.keys()` 输出。

## 3 P0/P1

| 级别 | 项 | 一句话 | 阻塞谁 |
|---|---|---|---|
| **P0** | W4 字段名 | `app.js:829-832` 用 `inputTokens/outputTokens`，真实字段是 `input/output/cacheRead/cacheWrite/totalTokens/cost.total`（`pi-session.mjs:589` 原样透传），toast 与整条 `.turn-usage` 都会是 0/undefined | W1 lane 的 W4 部分 |
| **P1** | W2 双计 | `Σ workspaces.sessions=1182 > /v1/sessions total=1173`；`sessions`/`live` 独立计数，live 且已落盘的会话两边都算；`sessions` 本身还是「磁盘行数」（无 id 去重） | W2 排序公式 |
| **P1** | W4 缺 `durationMs` | `pi-session.mjs:589` 的 `turn_end` 不带 `durationMs`，实时路径 `item.durationMs` 从未赋值（只有 `app.js:1193` 给 tool）→ 本轮速率在刷新前无值 | W4 速率字段 |
| **P1** | W3 spawn 成本 | `export/name/fork/compact` 走 `requireLive`（`server.mjs:868-873`），对非当前会话操作会拉起 pi 子进程 | W3 交互设计 |
| **P1** | W1 语义分歧 | 安卓「查看全部」= 导航二级页（`Ui.kt:974-977`），PLAN §3 = 就地展开；文案安卓是「查看全部」 | W1 实现 |
| **P1** | W3 菜单顺序 | `index.html:60-68` 现有顺序 = 压缩在删除之前，PLAN §3 要求删除在压缩之前 | W3 实现 |
| P2 | W6 组头数字口径 | 本地 200 行 ≠ 服务端全量（249 vs 32 等），两个数不能混 | W1/W2 实现 |

## 4 不改/风险

1. **W5 禁止改反**：实测已是「折叠才显示」，`style.css:1078-1087` 与 `app.js:392-402` 都是正确的。任何「把 count 改到展开态显示」的改动都是回归。只加断言。
2. **`/v1/workspaces` 别删 `live` 字段、别在服务端改成 `sessions+live`**：`live` 表达的语义是「registry 里有活进程」（`src/workspaces.mjs:66-67`），把它并入 `sessions` 会破坏安卓 `ServerWorkspace` 的解读。要修就修在网页端的排序/显示公式里。本轮 PLAN 不允许改 `src/workspaces.mjs`（W1 lane 文件边界只到 `web/*` + `test/*`），所以**只在网页端规避**，并把 `sessions+live` 双计写进注释与单测（防后人求和）。
3. **`state.stats` 的 `contextUsage` 对非 live 会话是 `null`**（实测 `GET /v1/sessions/01a25055…/stats` → `contextUsage:null`，`README.md:529` 明确「非 live 由文件聚合，`contextUsage:null`」）。所以 W4 的「本轮上下文占比」**必须**用本轮 `usage`（`input+cacheRead+cacheWrite`）而不是 `stats.contextUsage`；`usageLines`（`model.js:80-105`）现有 `else if (usage?.totalTokens)` 分支会因此显示成「本机累计 N tokens」，语义不对，迁移到每轮时不要照抄。
4. **`#usage-bar` 删除会波及**：`grep -n "renderUsage()" web/app.js` → 定义在 `694`，调用点**恰好 4 处**：`app.js:1009`（`refreshStats` 后）、`1215`（`turn_end` 分支）、`1572`（`openSession` 重置态）、`2365`（`deleteSession` 后）。删 `#usage-bar` 必须同时清掉定义 + 这 4 处，否则 `$("usage-bar")` 变 `null` 时 `bar.hidden = …`（`app.js:699`）直接抛错。实测 `#usage-bar` 在会话打开时 `hidden:false`、文本 `上下文 6% · 60.2k/1.00M · 速率 46.7 tok/s · 缓存命中 94.9% · $0.118`（§5-W4）。
5. **`sessions-instance` 加载 200 行的上限不要动**：`app.js:298` 的 `limit=200` 是分页契约（`app.js:288-293` 注释 + README `/v1/sessions`），W1 的分档在客户端做，不需要改请求。
6. **不做 realpath**：前端 `normalizeWorkspacePath` 必须是纯字符串折叠（`src/workspaces.mjs:8-10` 的理由），不要为了「同一目录不同写法」去 `fs.realpath`。
7. **`deleteSession` 的 409 路径不能丢**：`app.js:2343` `err.code === "session_locked"` 分支是防不可恢复数据丢失的（`server.mjs:1801-1808`）；参数化后对非当前会话同样要透出这条错误。
8. **代理/环境**：审计期间未使用 `--noproxy '*'`；所有外部命令带 `timeout -k 5`；未 adb、未重启 hub、未改 `~/.config/pi-hub/*`（只 `POST /v1/web/login` 与 `POST /v1/web/otp` 读码，属于正常登录路径）。

## 5 证据

### 5-W1（分档语义）
```
$ sed -n 3939,3950p pi-hub-android/app/src/main/java/dev/pi/hub/Ui.kt
internal fun workspacePreviewLimit(total: Int, active: Boolean): Int {
    if (total <= 3) return total
    val base = when {
        total <= 5 -> 3
        total <= 10 -> 4
        total <= 20 -> 5
        total <= 35 -> 6
        else -> 7
    }
    val bumped = if (active) base + 1 else base
    return minOf(total, minOf(7, maxOf(3, bumped)))
```
```
Ui.kt:3605  val active = ws.path == st.activeCwd && ws.path.isNotBlank()
Ui.kt:3608  val limit = workspacePreviewLimit(sessions.size, active)
Ui.kt:3609  val truncated = searchQuery.isBlank() && sessions.size > limit
Ui.kt:3611  val shown = if (truncated) sessions.take(limit) else sessions
Ui.kt:3624  if (truncated) {
Ui.kt:3626      ShowAllSessionsRow(count = sessions.size) { onExpandWorkspace(ws) }
Ui.kt:3924      "查看全部 $count 个会话 ›",
Ui.kt:974   onExpandWorkspace = { ws -> vm.expandWorkspace(ws); scope.launch { drawerState.close() } }
```
逐档计算结果见 §1 表（脚本在 `/tmp/pi-hub-web-crossalign/` 内联执行，`total∈{0,1,2,3,4,5,6,7,8,9,10,11,15,20,21,25,35,36,40,100,249}`）。

### 5-W2（服务端计数，实测）
```
$ curl -s -X POST http://127.0.0.1:6768/v1/web/login -H 'content-type: application/json' \
       -d "{\"token\":\"$(cat ~/.config/pi-hub/token)\"}" -c cookies.txt
{"ok":true,"expiresAt":"2027-01-06T12:23:43.952Z"}
$ curl -s -b cookies.txt "http://127.0.0.1:6768/v1/workspaces?limit=2000" -o ws.json
$ curl -s -b cookies.txt "http://127.0.0.1:6768/v1/sessions?limit=2000"  -o sess.json
```
```
ws:  keys=[workspaces,total,truncated] total=55 truncated=false
sess:keys=[sessions,total,truncated]   total=1173 truncated=true  (n=1000，受 MAX_SESSIONS_LIMIT 截断)
Σ workspaces.sessions = 1182      ← 比 /v1/sessions total 多 9（同一 session 文件在多目录各一份，未按 id 去重）
Σ workspaces.live     = 2
live 会话 14f929c7-a0ae-43e2-93ef-9930abad99c5 → GET /v1/sessions/14f929c7… 回 {"live":true,"index":{"cwd":"/home/xuqianhui/y700-elden",…}}
  ⇒ 该 id 在 listSessions() 里 ⇒ /v1/workspaces 里同时计入 sessions=249 与 live=1（双计实证）
前 8 组（服务端）：
/home/xuqianhui/y700-elden        sessions=249 live=1
/tmp/pi-hub-r14                   sessions=3   live=1
/home/xuqianhui/pi-hub-suite      sessions=42  live=0
/home/xuqianhui/lobcorp-remake-rs sessions=157 live=0
/home/xuqianhui                    sessions=222 live=0
/home/xuqianhui/pi-plugins        sessions=89  live=0
/tmp                              sessions=16  live=0
/home/xuqianhui/netease-mini-player sessions=79 live=0
```
说明：`/v1/workspaces` 的服务端序是 `lastUsedAt` 降序（`src/workspaces.mjs:107-111`），与上面列表一致 —— 也正好是 W2 要改掉的「低频高会话数工作区被压在下面」的现象（`lobcorp-remake-rs` 157 个会话排第 4，`y700-elden` 249 个排第 1 只因它刚好最新）。

### 5-W3（会话行无 ⋮，菜单项）
```
$ grep -n "shareSession|deleteSession|renameSession|forkCloneSession|exportSession|compactSession" web/app.js
1941:async function exportSession() {
1953:async function shareSession() {
2334:async function deleteSession() {
2623:    await exportSession();    2627:    await shareSession();    2658:    await deleteSession();
（renameSession / forkCloneSession / compactSession 三个函数**不存在**，分别内联在 2581-2592 / 2617-2620 / 2593-2602）

真浏览器 DOM 读数（marionette）：
{"rows": 200, "rowMore": 0,          ← .session-item 内按钮数 = 0（无 ⋮）
 "menu": ["btn-rename:重命名会话","btn-fork-clone:复制为新分支","btn-export:导出会话（HTML）",
          "btn-share:分享会话","btn-compact:压缩上下文","btn-update:检查更新","btn-settings:设置",
          "btn-delete-session:删除会话","btn-logout:退出登录"]}
```

### 5-W4（usage 真实字段）
```
$ f=~/.pi/agent/sessions/--home-xuqianhui-mprime--/2026-11-07T01-47-36-306Z_01a1b3b0-…jsonl
$ grep -c '"usage"' "$f"   →  36
$ grep -m1 -o '"usage":{…}' "$f"
"usage":{"input":3477,"output":162,"cacheRead":4032,"cacheWrite":0,"reasoning":14,"totalTokens":7671,
         "cost":{"input":0.003477,"output":0.00016199999999999998,"cacheRead":0.0004032,
                 "cacheWrite":0,"total":0.0040422,"totalFromProvider":false}}
同条消息顶层还有 "durationMs": <number>
$ rg -n "turn_end" src/pi-session.mjs
588:    case "turn_end":
589:      return { emit: { type: "turn_end", usage: ev.message?.usage ?? null } };
$ web/app.js:829-832 用 u.outputTokens / u.inputTokens  ← 字段名不存在
```
`GET /v1/sessions/:id/stats` 实测返回（live 会话 `14f929c7…`）：
```json
{"stats":{"userMessages":6,"assistantMessages":124,"toolCalls":136,"toolResults":136,
"totalMessages":267,
"tokens":{"input":120572,"output":75125,"cacheRead":16371840,"cacheWrite":0,"total":16567537},
"cost":1.8328809999999995,
"contextUsage":{"tokens":199405,"contextWindow":1000000,"percent":19.9405},
"tokensPerSecond":51,"cacheHitRate":0.9927}}
```
非 live 会话 `01a25055…`：同上形状但 `"contextUsage":null`、`"cost":0.4355774…`、`"tokensPerSecond":35`、`"cacheHitRate":0.982`（→ 见 §4-3）。
真浏览器读数（会话 `pi-plugins` 打开后）：`{"hidden":false,"display":"block","full":"上下文 6% · 60.2k/1.00M · 速率 46.7 tok/s · 缓存命中 94.9% · $0.118","narrow":"6% · $0.12"}` —— 常驻底栏证据截图 `/tmp/pi-hub-web-crossalign/06-session-usage-bar.png`。

### 5-W5（真浏览器实测，折叠/展开）
启动与登录：
```
$ firefox --headless --no-remote --marionette --profile /tmp/pi-hub-web-crossalign/ffprof --window-size=1440,900 about:blank &
1796646360700  Marionette  INFO  Listening on port 2828
$ node bin/pi-hub.mjs web-login   →  http://127.0.0.1:6768/#code=0Y5K-E39Z
$ python3 w5.py 0Y5K-E39Z
STATE0 {"url":"http://127.0.0.1:6768/","title":"pi hub","hasList":true,"groups":19,"collapsed":null}
EXPANDED  {"cwd":"/home/xuqianhui/lobcorp-remake-rs","ariaExpanded":"true","countText":"25 个会话",
           "countDisplay":"none","countVisible":false,"rowsHidden":false}
COLLAPSED {"cwd":"/home/xuqianhui/lobcorp-remake-rs","ariaExpanded":"false","countText":"25 个会话",
           "countDisplay":"block","countVisible":true,"rowsHidden":true}
BACK      {"ariaExpanded":"true","countDisplay":"none","countVisible":false,"rowsHidden":false}
STORAGE "[]"
```
- `display:inline`（`style.css:1086`）在 flex 容器（`.group-toggle`）里被 blockify，`getComputedStyle` 读作 `block`，属正常，**不是** bug。
- 截图：`/tmp/pi-hub-web-crossalign/02-expanded.png`（该组标题后无「25 个会话」）、`03-collapsed.png`（标题后出现「25 个会话」，行收起）、`04-expanded-back.png`。
- 首屏交互截图方式说明：`firefox --headless --screenshot` 在 `load` 时直出，**看不到 `#code=` 兑换后的界面**（实测 `01-open.png` 是登录页）——所以交互态一律用 Marionette（`WebDriver:Navigate` + `sleep` + `WebDriver:ExecuteScript` + `WebDriver:TakeScreenshot`），未复制静态页、未改仓库文件。

### 5-W6（加载开销）
```
for i in 1 2 3:  sessions?limit=200 → 0.001989s / 0.010335s / 0.011283s
                 workspaces?limit=2000 → 0.001700s / 0.001716s / 0.001176s
（第 1 轮命中 3s 扫描缓存，第 2/3 轮跨窗口触发全量重扫 ≈10ms；workspaces 始终 1–2ms）
```
服务端缓存锚点：`src/sessions-index.mjs:16` `const CACHE_TTL_MS = 3000;`、`:212` `if (now - cache.at < CACHE_TTL_MS && !force) return cache.entries;`

### 截图清单（`/tmp/pi-hub-web-crossalign/`）
| 文件 | 内容 |
|---|---|
| `01-open.png` | `--screenshot` 直出：**登录页**（证明该路径看不到兑换后的界面，故改用 Marionette） |
| `02-expanded.png` | 工作区展开态：`.count` 不可见 |
| `03-collapsed.png` | 工作区折叠态：`lobcorp-remake-rs` 显示「25 个会话」；同时可见抽屉无任何组截断（W1 现状） |
| `04-expanded-back.png` | 再展开：`.count` 回落不可见 |
| `05-drawer-full.png` | 抽屉全貌：19 组 / 200 行 / 组序按 `updatedAt`（W2 现状） |
| `06-session-usage-bar.png` | 会话打开后常驻用量条（W4 现状，删前证据） |
| `cookies.txt` `ws.json` `sess.json` `login.json` | W2 实测原始响应 |
| `mari.py` `w5.py` `w2probe.py` `w4probe.py` | Marionette 客户端与三个探针脚本 |

### 锚点计数
本报告含 `文件:行` 形式锚点 **62 处**（去重后 ≥45 处），覆盖 `web/app.js`、`web/model.js`、`web/style.css`、`web/index.html`、`web/sw.js`、`src/server.mjs`、`src/workspaces.mjs`、`src/sessions-index.mjs`、`src/pi-session.mjs`、`test/workspaces.mjs`、`README.md`、`Ui.kt`、`ViewModel.kt`；另有 6 组命令实测输出。
