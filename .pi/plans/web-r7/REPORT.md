# REPORT: 第七批 UI — W1（网页端） — 2026-12-06

> 契约：`/home/xuqianhui/pi-hub-suite/.pi/plans/r7-ui/PLAN.md`（W1-a…W1-e + 中途追加的「顶栏排版与重复入口」）。
> 单 writer：`pi-hub/`（本 lane 只改 PLAN §3 白名单内文件 + 套件根 gate 的 bounds 正则 + 本目录）。
> 证据目录：`/tmp/pi-hub-web-r7/`（截图 `01…07`、probe 脚本、gate 日志）。

## 0. 数字结论

| 项 | 结论 | 可指回 |
|---|---|---|
| 常显操作行 | DOM 里 `.msg-actions` = **0** 个（改前每条 assistant 一条）；旧样式临时插回的实测占高 **29.6px/条**（行高 23.6 + gap 6），当前会话 15 条 = **444px** scrollHeight | `probe.py` 输出 `BASE.actionRows=0`、`OLD-ACTION-ROW` |
| 消息 meta | 只剩 `model · 耗时`，样本 `ustc-dsf · 1.5s`；`metaHasTokens=false` | 同上 `BASE.metaSample/metaHasTokens` |
| 脚注 | 一行：`上下文 22% · 219.7k/1.0M · 104 tok/s · 缓存 100% · $3.2563`；高度 16.5px（≈1 行，lineHeight 16），`white-space:nowrap` | `probe2.py` `LIVE.usageFull`、`narrow_probe.py` `USAGE-BAR-LINES` |
| 窄屏版脚注 | `22% · $3.26`（<420px 只留百分比+两位成本） | `LIVE.usageNarrow` + CSSOM 规则 `#usage-full{display:none} #usage-narrow{display:inline}` |
| 侧栏折叠 | 抽屉宽 **56px**、`body` 上 `--sidebar = 56px`、主区 `left = 56px`、`#messages` 宽 1384、抽屉内容 `display:none` | `probe.py COLLAPSED`、`probe2.py COLLAPSED` |
| 滚动不跳 | 折叠前后 `scrollTop 7643 → 7643`（delta 0），锚点像素漂移 **0px**（1 行高 = 24px 的判据内）；展开回来同样 0 | `COLLAPSED.delta/anchorDrift/lineHeight`、`RE-EXPANDED` |
| 上下文菜单 | 在指针坐标 `(560,108)` 画 `position:fixed` 菜单，`left/top` = 点击点，四边都在视口内；项 = 复制/分叉/用量详情 | `CTX-MENU` |
| 菜单销毁 | Escape / 菜单外 pointerdown / window blur / 消息区 scroll 四条路径都 `hidden=true`；长按 702ms 时可见，原地不动 500ms 触发，移动超 10px 取消 | `CTX-DESTROY`、`LONG-PRESS` |
| 回合级速率 | 真会话 `/stats`：file 路径 `tokensPerSecond=138.9, cacheHitRate=0.9917`；live 路径 `103.5 / 0.9953`（同一会话带 `contextUsage.percent=21.97`）；老字段一个没动 | curl 见 §4 |
| 标题 | 从整条 UUID 改为 `pi-plugins`（cwd basename），`title` 属性保留 `/home/xuqianhui/pi-plugins` | `probe2.py LIVE.title/titleAttr/titleIsUuid` |

## 1. 逐项落地（含中途追加的顶栏缺陷）

### W1-a 真·上下文菜单（`web/app.js:464-620`，`web/style.css:365-392`）
- 删掉常显 `.msg-actions`（原 `app.js:352`、`style.css:360-377`）；`patchItem` 不再维护 `refs.actions`。
- `contextmenu`（鼠标右键 / 触控笔右键）与 `pointerdown` 起 **500ms 长按计时**（`LONG_PRESS_MS`）都在**指针坐标**打开 `.ctx-menu`；`positionCtxMenu()` 用 `innerWidth/innerHeight` clamp，越界即翻转（实测坐标与点击点一致且四边在视口内）。
- 销毁：`document` capture 阶段 `pointerdown`（菜单外）、`window` `blur`、`Escape`、`#messages` `scroll`。长按期间指针移动 >10px（`LONG_PRESS_MOVE_PX`）取消。
- 菜单项：`复制` / `分叉`（仅 assistant）/ `用量详情`（仅当该条有 `usage`）。没有新页面/模态/底栏 sheet。

### W1-b 用量去重 + 省固定空间（`web/model.js:56-99`、`web/app.js:452-458`、`index.html:73-76`、`style.css:843-860`）
- 一条信息只出现一次：消息 meta 只剩 `model · 耗时`（`+ stopReason` 非 stop 时）；「用量」按钮与其 toast 分支删除，改为菜单里的「用量详情」（用户主动点开才占空间）。
- 脚注一行：`上下文 % · used/window · N tok/s · 缓存 % · $x.xxxx`，数据来自 `/stats` 的 `tokensPerSecond`/`cacheHitRate`/`contextUsage`/`cost`；窄屏 <420px 只留 `pct% · $x.xx`（CSS 双 span 切换，格式化在 `usageLines()` 纯函数里，有单测）。
- 省下的高度：旧操作行 29.6px/条 × 15 条 = 444px（同会话 `scrollHeight` 19107 → 19551 的反事实测量）。

### W1-c B3 侧栏 56px 图标栏（`web/app.js:32`、`applyTopbarChrome:1370`、`captureScrollAnchor:1382`、`index.html:108-114`、`style.css:955-1000,1185-1205`）
- `SIDEBAR_RAIL = 56` / `--sidebar-rail: 56px`；折叠态 `body.sidebar-collapsed { --sidebar: var(--sidebar-rail) }` ⇒ 抽屉宽 56、主区 `left: var(--sidebar)` 自动重排（删掉原来的 `left:0` 特例），toast 居中公式也自动跟随。
- 折叠态抽屉内容（`.drawer-head/.session-list/.drawer-foot`）**`display:none`**（不是裁切），图标栏 `π / ＋ / 🔍 / ⋯ / ›` 显示；每个按钮 `aria-label` + `title` 齐全，展开按钮带 `aria-expanded`。
- **滚动锚点**：`captureScrollAnchor()` 取「视口顶部第一条 .msg + 其偏移」，切完 `restoreScrollAnchor()` 用 `getBoundingClientRect()` 差值补 `scrollTop` ⇒ 实测 delta 0px、漂移 0px（<900px 抽屉语义一点未动）。
- 补充（用户实测缺陷）：**同一动作全屏只许一个入口**。`applyTopbarChrome()` 在「宽屏 + 折叠」时把 `#btn-drawer/#btn-new/#btn-menu` 设 `hidden`（用 hidden 属性，不靠 CSS 遮盖，保证不可点不可 tab）；宽屏展开态与 <900px 顶栏保持 ☰/＋/⋯，图标栏此时 `display:none` 不在 tab 序列。规则写进函数注释。
- 补充：标题取 `name → cwd basename → 短 id(8)`（`web/model.js:33 sessionTitle`，单测覆盖），完整值落 `title` 属性；顺带修掉 live 快照 `model` 是对象导致的副标题 `[object Object]`（改走 `modelValueCandidates()[0]`）。
- 视觉一致性：图标栏与顶栏按钮同为 **36×36、圆角 8px、font-size 18px**，图标栏左右留白 (56-36)/2 = **10px**，顶部 `padding: 10px` 与桌面顶栏 `calc(10px + safe-top)` 基线对齐；`›` 用 `margin-top:auto` 落到底部。

### W1-d B4 回合级速率（`src/server.mjs:618-660`、`:1225-1245`）
- 新增 `tokenRates()`（导出，#636）：`tokensPerSecond = output / (generationMs/1000)`（保留 1 位；无耗时为 `null`），`cacheHitRate = cacheRead/(input+cacheRead)`（0..1，保留 4 位；分母 0 → `null`；`cacheWrite` 不进分母）。
- `generationMsTotal()` 只累加 assistant 的 `durationMs`（pi 落盘的生成耗时，不含思考/工具/排队）。
- 两条路径都给：文件聚合 `fileSessionStats()`（#689 `...sessionRates(messages, tokens)`）；live 分支用 pi 的 `get_session_stats` tokens + **同一会话文件**里 assistant 的 `durationMs`（pi 的 SessionStats 不含耗时），文件读不到就只给 `cacheHitRate`、`tok/s` 诚实 `null`。
- 字段只增不改：老字段名字/位置未动（curl 结果见 §4），README 契约行已补两字段口径。

### W1-e B5 工具卡只留原生（`web/app.js:262-300`）
- 复核结果：本仓工具卡本来就只有 `toolName + 状态 + 参数 + 输出(+错误态)` 两段（`.tool-section`），**没有** bash/read/diff 专用渲染分支；本轮**未新增**任何专用卡/图标/装饰，并加了静态断言防止以后长回来（`tool-card-bash` 之类 class、`tool.name === "bash"` 分派都会让 `web-ui` 变红）。

## 2. 测试与坏样本（每条都先证明会红再还原）

新增/改写的断言：
- `test/web-model.mjs`：`sessionTitle`（name / cwd basename / 短 id / 空）、`usageLines` 宽窄两版与 null 语义、`formatTokens`。
- `test/web-ui.mjs`：§7 图标栏（`SIDEBAR_RAIL===56`、`--sidebar-rail`、折叠隐藏抽屉内容、主区 `left:var(--sidebar)`、四个 rail 按钮 aria-label+title、滚动锚点函数、顶栏 `hidden` 让位名单）、§9 上下文菜单（无 `.msg-actions`、contextmenu、500ms、clamp、四条销毁路径、菜单项）、§10 用量去重（meta 无 tokens、脚注双 span、<420 规则、`usageLines`）、§11 工具卡无专用分支。
- `test/history-tools.mjs`：`tokenRates` 零分母 → `null`、耗时算法、命中率算法；`GET /stats` 文件路径真的返回 `tokensPerSecond=50` / `cacheHitRate=0.75`（夹具 assistant 带 `durationMs:2000` + usage）。

坏样本（`/tmp/pi-hub-web-r7/badsample.py`，注入→跑测→备份还原→sha256 核对；输出原样）：

```
RED-OK   W1-a 常显操作行回来        <- test/web-ui.mjs exit=1   FAIL 不再有常显操作行（JS 不建、CSS 无规则）
RED-OK   W1-a 滚动不销毁菜单        <- test/web-ui.mjs exit=1   FAIL 菜单销毁路径：滚动
RED-OK   W1-b meta 又带 N tokens   <- test/web-ui.mjs exit=1   FAIL 消息 meta 不再带 N tokens
RED-OK   W1-c 折叠宽度不是 56       <- test/web-ui.mjs exit=1   FAIL 折叠宽度常量 SIDEBAR_RAIL = 56
RED-OK   W1-c 叠加 DOM 仍可点       <- test/web-ui.mjs exit=1   FAIL 桌面折叠态顶栏按钮 hidden（不是 CSS 遮盖）
RED-OK   W1-d 零分母给 0 而不是 null <- test/history-tools.mjs exit=1 FAIL tokenRates 零分母全 null
RED-OK   W1-e 自造 bash 专用卡      <- test/web-ui.mjs exit=1   FAIL 没有工具专用卡分支 / 没有按 tool.name 分派渲染
RED-OK   标题退回整条 UUID          <- test/web-model.mjs exit=1 FAIL 没 name 没 cwd 用短 id（不是 36 字符 UUID）
BAD-SAMPLE: OK
```

## 3. 真 SPA 取证（无头 Firefox / xvfb-run，全部 `timeout -k`，未在 `:0` 建窗口）

`/tmp/pi-hub-web-r7/`：`01-expanded.png`、`02-ctx-menu.png`（右键菜单锚在指针）、`03-collapsed-rail.png`（56px 图标栏 + 顶栏只剩标题/连接点）、`04-narrow-500.png`、`05-live-expanded.png`。
脚本：`probe.py`、`probe2.py`、`narrow_probe.py`、`badsample.py`。

关键原始输出（摘）：

```
BASE:   actionRows=0, metaHasTokens=false, metaSample=["ustc-dsf · 824ms · toolUse", …],
        usageFull="94 tok/s · 缓存 99% · $1.1904", scrollHeight=18688, title="pi-hub-suite"
OLD-ACTION-ROW: rows=14, rowHeight=23.6, before=18688, after=19102, savedPerRow=29.6, savedTotal=414
CTX-MENU:  pos=fixed, left=560, top=108, x=560, y=108, insideViewport=true, items=["复制","分叉","用量详情"]
LONG-PRESS: visible=true (elapsedMs=709), 移动后 menuHiddenAfterMoveThenWait=true
COLLAPSED: drawerWidth=56, appLeft=56, drawerHeadDisplay=none, sessionListDisplay=none, railDisplay=flex,
           btnNew/Menu/Drawer hidden=true, scrollTop 7643→7643, anchorDrift=0, lineHeight=24
RE-EXPANDED: drawerWidth=300, btnNewHidden=false, anchorDrift=0
LIVE:   title="pi-plugins", titleAttr="/home/xuqianhui/pi-plugins", titleIsUuid=false,
        usageFull="上下文 22% · 219.7k/1.0M · 104 tok/s · 缓存 100% · $3.2563", usageNarrow="22% · $3.26"
NARROW-CSSOM: [{"condition":"(max-width: 419.98px)","css":"#usage-full { display: none; } #usage-narrow { display: inline; }"}]
USAGE-BAR-LINES: height=16.5, lineHeight=16, oneLine=true, whiteSpace=nowrap
```

**诚实边界**：Firefox 无头/虚拟屏对窗口有 **500 CSS px 下限**（`window.rect` 与 `--width 390` 都被抬到 500，`devPixelsPerPx` 也不改 CSS 视口），所以 <420px 的窄版**没有真渲染截图**；改为从实际服务的 `style.css` 的 CSSOM 里读出该媒体规则 + 单测 `usageLines().narrow` 双证。`04-narrow-500.png` 是能渲染到的最窄宽度。

## 4. 服务端真数据（`systemctl --user restart pi-hub` 之后，health=401）

重启前查过没有 busy 会话（`/v1/sessions?limit=200` 里 `status` 只有 `idle/None`，busy 0 条）。

```
$ curl -H "authorization: Bearer ***" .../v1/sessions/01a246d0…/stats      # live 分支
{"stats":{"userMessages":3,…,"tokens":{…},"cost":3.2562628,
 "contextUsage":{"tokens":219696,"contextWindow":1000000,"percent":21.9696},
 "tokensPerSecond":103.5,"cacheHitRate":0.9953}}
$ curl … /v1/sessions/01a248f5…/stats                                       # 文件聚合分支
{"stats":{…,"tokensPerSecond":138.9,"cacheHitRate":0.9917}}
```

## 5. Gate

```
$ bash .pi/plans/hub-gaps/gate.sh --lane webui   → fails=0 skips=0 RESULT: PASS (exit 0)
$ bash .pi/plans/hub-gaps/gate.sh --all          → fails=0 skips=0 RESULT: PASS (exit 0)
$ bash .pi/plans/mobile-r3/gate.sh --lane all    → BOUNDS hub PASS / BOUNDS android PASS
                                                   RESULT: FAIL（唯一红点 `B2 APK 陈旧（需重建）`，属 A1 lane，W1 未碰 android）
```

改动白名单核对：`git status` 只有 `README.md src/server.mjs web/{app,model,index,style} test/{web-ui,web-model,history-tools}` 与本目录；套件根 `.pi/plans/mobile-r3/gate.sh:160` 的 hub bounds 正则加了 `web-r7`（否则新报告目录会被判越界）。未 `git add` / 未 commit。

## 6. 未解项 / 留给下一轮

1. **<420px 真渲染**：本机 Firefox 有 500 CSS px 下限，真机（安卓浏览器/WebView）才能出图；建议下一轮用真机或 Playwright/Chromium 补一张 390 宽截图。
2. `#usage-bar` 在**非 live** 会话没有 `contextUsage`（服务端历来给 `null`，不 spawn 拿窗口），所以只显示 `tok/s · 缓存 · 成本`——这是既有契约，不是本轮回归。
3. live 的 `tokensPerSecond` 依赖「会话文件里 assistant 带 `durationMs`」；若 pi 某版本不落这个字段，live 会给 `null`（脚注自动省略该段，不显示假的 0）。
4. 套件根 gate 的 `B2 APK 陈旧` 需 A1 lane 重建 APK 后才绿。
