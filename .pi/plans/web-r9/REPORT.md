# REPORT：web-r9（W2，网页端 7 项一致性对齐）

日期：2026-12-06 ｜ lane：W2（单 writer，只写 `pi-hub/`）｜ 依据：`.pi/plans/r9-consistency/PLAN.md` §0 W2 + `.pi/plans/consistency-audit/AUDIT.md` P1-4/5/7/9/10/11/13
改动文件：`web/model.js` `web/app.js` `web/index.html` `web/style.css` `test/web-model.mjs` `test/web-ui.mjs` `.pi/plans/hub-gaps/gate.sh`（本条只加 `allow_for webui` 的 `.pi/plans/web-r9/REPORT.md`）
未触碰：`pi-hub-android/**`、`src/**`、hub 进程（只改了静态文件，**未重启**；`/v1/health` 仍是 401）。

## 1. 七项落点（file:line）

| AUDIT | 项 | 实现 | 关键位置 |
|---|---|---|---|
| P1-4 | 用量四舍五入对齐安卓 | 速率/命中率 `.toFixed(1)`；`formatTokens` 的 M 两位；成本 `.toFixed(3)`（窄屏 `$1.23` 不变） | `web/model.js:68` `:96` `:98` `:101` |
| P1-5 | 推理强度本地化 | `THINKING_LEVEL_LABELS` + `thinkingLevelLabel()`；option `value` 仍是原始 level | `web/model.js:21-34`、`web/app.js:1316-1325` |
| P1-7 | 组头 = 名称 + `~` 缩写路径 | `guessHome`/`displayPathLabel`/`workspaceHeader`（对齐安卓同名函数），组头画 `.cwd` + `.cwd-path`，CSS 去掉 `text-transform:uppercase` | `web/model.js:257-306`、`web/app.js:201-221`、`web/style.css:1017-1026` `:1067` |
| P1-9 | 错误 toast → 可回看横幅 | `#error-banner`（`role=alert`，✕ 手动关，无定时器）；`exportSession`/`compact`/`forkSession`/`rename` 四个 catch 走 `showError` | `web/index.html:68-72`、`web/app.js:1540-1551` `:1493` `:1515` `:1969` `:1979`、`web/style.css:1248-1292` |
| P1-10 | 消息菜单文案对齐安卓 | 复制全文 / 分叉会话 / 用量统计 | `web/app.js:552-556` |
| P1-11 | 工作区组头 ⋮（查看全部 / 折叠该组） | 组头 `.group-more` + `#group-menu`，**复用 `openMenuAt(anchor)`**（新写 `toggleGroupMenu` 只做开关/文案，定位仍走原函数） | `web/app.js:237-250` `:706-770`、`web/index.html:153-156`、`web/style.css:1107-1130` |
| P1-13 | 网页文案统一 | 脚注 `速率 … / 缓存命中 …%`；思考块本来就叫「思考过程」（未改） | `web/model.js:96-98`、`web/app.js:392` |

实现细节（两条防回归）：
- `openMenuAt` 现在会先收掉另一张锚定菜单（顶栏 ⋯ / 组头 ⋮ 共用一套定位器），`bindAnchoredMenu` 对两张菜单都挂 `pointerdown` 拦截、销毁判定改用 `anchoredMenu.el`。
- `#group-menu` 放在 `.app` 之外：`.app` 是 `position:fixed` 栈上下文，放里面会被抽屉（`z-index:40`）盖住（首轮删图复现过，见 §5 截图 02）。

## 2. 最终文案表（网页侧，供 L0 汇总两端）

| 概念 | 网页最终文案 | 安卓现状（只读核对，未改） |
|---|---|---|
| 速率 | `速率 103.1 tok/s` | `生成速率 74.3 tok/s` → A2 改「速率」 |
| 缓存命中率 | `缓存命中 99.4%` | `缓存命中率 99.4%` → A2 改「缓存命中」（PLAN 口径） |
| 上下文 | `上下文 16% · 160.0k/1.00M` | `上下文占用 27%（268.8k / 1.00M）` |
| 成本 | `$3.331`（3 位） | `费用 $3.087`（3 位） |
| 思考块标题 | `思考过程` / 流式 `思考中…` | `已深度思考` → A2 改「思考过程」 |
| 推理强度 | 关 / 极简 / 低 / 中 / 高 / 极高 / 最大（value = `off/minimal/low/medium/high/xhigh/max`） | `reasoningLabel`：关闭 / 最低 / 低 / 中 / 高 / 极高 / 最大 |
| 消息菜单 | 复制全文 / 分叉会话 / 用量统计 | 复制全文 / 朗读 / 用量统计 / 分叉会话 / 选择此轮 / 分享此轮 |

> ⚠️ 需要 L0 裁定一处跨端措辞：本批任务文字给的映射是「关 / 极简」，安卓 `Ui.kt:3804-3812` 现为「关闭 / 最低」。网页按任务文字落地；安卓若要逐字一致，A2 侧改两个字符串即可（W2 不碰安卓）。

## 3. 验收命令与结果

```
$ bash .pi/plans/hub-gaps/gate.sh --lane webui
[gate] PASS A1 node --check 全部通过
[gate] PASS A2 零第三方依赖
[gate] PASS A3 无白名单外改动
[gate] PASS S[webui] test/markdown.mjs / web-model.mjs / web-ui.mjs / history-tools.mjs / workspace-list.mjs
[gate] fails=0 skips=0
[gate] RESULT: PASS

$ bash .pi/plans/hub-gaps/gate.sh --all
[gate] fails=0 skips=0
[gate] RESULT: PASS

$ git -C pi-hub status --porcelain | awk '{print $NF}' | grep -Ev '<套件根 gate.sh:160 的 hub 白名单>'
（无输出 ⇒ BOUNDS hub 无越界；白名单已加 web-r9）
```

bounds 同步：
- `pi-hub/.pi/plans/hub-gaps/gate.sh:42`：`webui)` 白名单追加 `.pi/plans/web-r9/REPORT.md`
- `.pi/plans/mobile-r3/gate.sh:160`：hub bounds 追加 `|web-r9`

## 4. 坏样本证明（每条新断言都能红；已还原）

命令形态：`cp <src> <src>.bak` → python 改坏 → `node test/*.mjs` → `mv .bak 回`。原始输出在 `/tmp/pi-hub-web-r9/badproof/*.log`。

| 坏样本 | 改坏内容 | exit | 变红的断言（节选） |
|---|---|---|---|
| model-tokens | `toFixed(2)}M` → `toFixed(1)}M` | 1 | `formatTokens 口径：M 两位`、`宽屏一行`、`1000/1000000 档位边界` |
| model-thinking | `low: "低"` → `low: "low"` | 1 | `low/medium/high` |
| model-path | 删掉 `if (segs.length <= 2) return shortened;` 前的早退 | 1 | `超过两段只留末两段`、`无 home 也按绝对路径缩到末两段` |
| model-usage | 速率/命中率回 `Math.round`、`缓存`、成本 `toFixed(4)` | 1 | `宽屏一行：上下文/占用/速率/缓存命中/成本` |
| webui-menulabel | 三条菜单文案改回 复制/分叉/用量详情 | 1 | `菜单项文案对齐安卓 = 复制全文 / 分叉会话 / 用量统计` |
| webui-banner | `exportSession` 的 `showError` 改回 `toast` | 1 | `exportSession 的 catch 走 showError` |
| webui-upper | `.group-title` 加回 `text-transform: uppercase` | 1 | `组头去掉了 text-transform:uppercase` |
| webui-groupmenu | `toggleGroupMenu` 里 `openMenuAt` 换成直接 `menu.hidden=false` | 1 | `组头 ⋮ 复用 openMenuAt(anchor)` |
| webui-tlabel | `option.textContent = thinkingLevelLabel(level)` 改回 `level` | 1 | `强度 option label 走本地化映射` |

新增断言分布（`git diff -U0 | grep -c '^+check('`）：`test/web-model.mjs` +21 行 `check(`、`test/web-ui.mjs` +27 行 `check(`（§16 跨端口径 12、§17 错误横幅 7、§18 组头 ⋮ 6，其中 2 行是旧断言按新文案改口径：菜单项、✕ 图标作用域）。

## 5. 截图与实测值（`/tmp/pi-hub-web-r9/`，headless Firefox 1440×814）

采集方式：`node bin/pi-hub.mjs web-login` 一次性码 → geckodriver + `-headless --width 1440 --height 900`（`/tmp/pi-hub-web-r9/drive.py`，全程无窗口，未碰 `:0`；未改任何会话内容，导出动作被 fetch 拦截成失败以取横幅）。

| 图 | 证明 | 实测 dump |
|---|---|---|
| `01-drawer-group-head.png` | 组头 = 名称 + `~` 路径、⋮ 可见、无大写 | `{"name":"pi-plugins","path":"~/pi-plugins","uppercase":"none"}`；深路径 `~/…/pi-tmp/pi-hub-smoke`；home 本身 `~` |
| `02-group-menu.png` | 组头 ⋮ 菜单贴按钮（复用 `openMenuAt`） | `anchor=[256,75,17,18]`、`menu=[103,103,170,98]`、`pos=fixed`、items=`["查看全部会话（2）","折叠该组"]` |
| `03-composer-thinking.png` | 强度下拉中文、value 不变 | options=`关/off, 极简/minimal, 低/low, 中/medium, 高/high, 极高/xhigh, 最大/max`，`value=low` |
| `04-msg-menu.png` | 消息菜单文案 | `["复制全文","分叉会话","用量统计"]` |
| `05-error-banner.png` | 错误横幅常驻 + ✕ + 不挡输入 | `hidden=false`、`text="导出失败：取证模拟：网络断开"`、`top=56`、`composerTop=682`（横幅在顶栏下，输入框在底部） |
| `06-usage-footer.png` | 用量口径 | `速率 63.5 tok/s · 缓存命中 88.6% · $0.035`；另一会话 `速率 103.1 tok/s · 缓存命中 99.4% · $3.331` |

组折叠回归：`GROUP-COLLAPSE {"collapsed":true,"ariaExpandedWhileCollapsed":"false","restored":true}`。

## 6. 未解项 / 交 L0

1. 措辞裁定：强度「关/极简」vs 安卓「关闭/最低」（§2 末注）。
2. P1-9 只覆盖任务点名的 4 个 catch（导出/压缩/分叉/重命名）；`发送失败`/`上传失败`/`历史加载失败`/SSE `会话错误` 仍走 3.2s toast（未在本批授权范围内）。若要全站统一，下一批改 `toast(` 调用点即可，函数已就绪。
3. P1-11 组头菜单只有「查看全部会话 / 折叠该组」两项（PLAN 指定），安卓的「导出并分享此工作区 / 复制工作区路径 / 隐藏此工作区」未做。
4. 组头 ⋮ 点击命中区 17×18px（与 ＋ 同档，未加大触摸目标），窄屏可用性未做真机验证（本 lane 无设备）。
