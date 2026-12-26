# L-SA 复核报告：web 阅读焦点锚定（复核对象 `fc49c70`）

复核人：reviewer（只读；变异全部在 `git worktree add /tmp/lsa-review fc49c70` 的副本里做，工作区零改写）。
开工/收工的仓库态：`git status --porcelain` 开工时 0 行；收工时仅本文件（新增未跟踪）。

## 1 同门重跑（worktree 内，独立重跑，非转抄 L-SA 读数）

| 门 | 退出码 | 计数 | 备注 |
|---|---|---|---|
| `node test/web-render.mjs` | **0** | PASS 56 / FAIL 0 / SKIP 0 | 首次跑崩在 `ERR_MODULE_NOT_FOUND: pi-mailbox`（worktree 无 `node_modules`，gitignored）⇒ 软链后正常；此时 `web/dist` 不存在，`pickWebRoot` 退回 `web/` 源码根，判的是**源码** |
| `node test/web-render.mjs --selftest` | **0** | PASS 42 / FAIL 0 | 18 组阴性控制（13 旧 + 5 新），每组另带「注入后页面仍能跑」。**前提**：selftest 注入目标是 `DIST_ROOT`，必须先 `node scripts/build-web.mjs`，否则 `fs.cpSync` 直接 ENOENT（我第一跑就撞了 `lstat web/dist`，非判据问题） |
| `node test/web-ui.mjs --selftest` | **0** | PASS 683 / FAIL 0 | |
| `node test/web-model.mjs --selftest` | **0** | PASS 411 / FAIL 0 | 默认 run：PASS 400 |
| `node test/web-modules.mjs` | **0** | PASS 6 / FAIL 0 | 实读：`messages.js=796`（上限 800）、`scroll-anchor.js=390`、`timeline.js=800` |
| `node scripts/build-web.mjs --check` | **0** | `OK (web/dist)` | 干跑前需先真 build 一次（dist 不入库） |

六个门全绿，与 L-SA.md §1 的读数一致（除它自称没重跑 `build-web --check`）。复原后终点再跑一次
`web-render` = PASS 56，确认「变异→复原」回绿成立。

## 2 变异表（自造 11 组，每组：改什么 → 哪条红 → 红几条 → 复原回绿）

变异协议：改 `web/*.js` → `node scripts/build-web.mjs`（**必须**，判据读 `web/dist`）→ `node test/web-render.mjs`
→ `git checkout -- web` + 重 build。

| # | 变异 | 红 | 条数 | 复原 |
|---|---|---|---|---|
| a | `endAnchorWrite` 注掉 `box.scrollTop += drift`（R1 Restore） | S1 / S2 / S3a（漂移+通道） / S4 | **5** | 回绿 |
| b | 注掉 `wrote = scrollBy(box, first.px)`（R3 补偿） | S3a ×3 | **3** | 回绿 |
| c | `mutexOn = () => false`（R4 互斥失效） | S5（写入 0→非 0） | **1** | 回绿 |
| d1 | `shouldRelocate({pinned:true,...})`（R2 闸恒开） | **H-LIVE A**（scrollTop 开始增长） | **1** | 回绿 |
| d2 | `relocateFor` 删掉 `state.pinned = wasPinned` | **无** | **0** ⚠ | 回绿 |
| e | 新工具卡分支 `if (created) scrollToBottom()` | **H-LIVE A** | **1** | 回绿 |
| f | 删 `box.style.overflowAnchor = "none"`（原生 anchoring 回来） | S3a「补偿通道真的发了」 | **1** | 回绿 |
| j | 删「漂移必须有内容真源」验真门（`|drift| > |heightDelta|`） | **H-LIVE A**（凭空写 scrollTop） | **1** | 回绿 |
| g | 删 `headerTop < -2`（组头在视口内也补） | 无 | 0 | 回绿 |
| g2 | 删 `foldGrowthTrusted(...)` 测量可信门 | 无 | 0 | 回绿 |
| g3 | 同时删 g+g2 两条护栏 | S3b（组头被甩走） | **1** | 回绿 |

结论：PLAN §3 的 S1–S7 与用户症状①的核心判据**有牙**（a/b/c/d1/e/f/j 都能各钉住一条）；两处空档见 P2-4。

## 3 语义审读（与安卓基准逐条对照）

**R2「只有用户意图能改 following」——未真正成立（P2-2）**。安卓 `FollowGate.onUserScroll` 的
`ScrollPos.atBottom` 是「index==0 且 offset==0」，注释明写「32px 容差只留给底部按钮/进度条，**不得穿进这里**」
（`FollowGate.kt` onUserScroll 段）。web 的开闸点仍是 `timeline.js:773-774`
`if (isPinned(box)) state.pinned = true;` —— 32px 容差 + **任何** scroll 事件（含程序化写入
`endAnchorWrite`/`compensateFold`/`restoreScrollAnchor` 与浏览器钳位，例如 `settled` 时过程组按
`foldOpenFor({auto:false})` 自动闭合使 scrollHeight 骤降）都能把 `pinned` 重新置 true，不需要用户意图。
现行判据没钉住这条（A 距底 2041px、B 已 pinned、C 是显式点击），H-LIVE B 的钳位只发生在 `pinned` 本来就是 true 时。
最小修法：开闸要求「朝新内容真的移动过」（安卓 `movedTowardsNew`），例如记录 userGesture 标记或只在
`top > prev` 时开闸。

**`relocateFor` 的 `state.pinned = wasPinned` 是 no-op（P2-1）**。`shouldRelocate` 对 `block`/`turnEnd`
已要求 `pinned`，而全仓没有 `relocateFor("user")` 调用者（只有 `turnEnd`/`block`/`growth`，见
`app.js:92`、`messages.js:220,379`）⇒ 进入 `scrollToBottom()` 时 `wasPinned` 恒为 true，还原等于没还原；
变异 d2 删掉该行 56 条全绿即为证。L-SA.md §4 把这条当作症状①的根因修复，实际功劳在既有 `shouldRelocate`
的 pinned 闸 + R1 的 Restore。反方向还是陷阱：将来若照 PLAN R2 加 `relocateFor("user")`（发送 / ↓ 最新），
这行会把 `pinned` 静默还原成 false。最小修法：`if (reason !== "user") state.pinned = wasPinned;`，并改报告措辞。

**阈值口径一致（Correct）**：0.5px 纠正阈 = `scroll-anchor.js:21`，与 `timeline.js#restoreScrollAnchor`
的 `0.5` 同值；2px 失跟阈 = `scroll-anchor.js:241` 与既有 F8 `timeline.js:774`（`top < prev - 2`）同义；
R2 双闸用 `state.pinned && isPinned(box)`（32px），与 PLAN §1.2 一致。

**R3「最多两笔」成立（Correct）**：`compensateFold` 只有 `first` + 一次 `second`，无循环；第二笔用
`compensationFor(growth, residual)` 只补残差、补过头/残差>期望都不追（`scroll-anchor.js:69-72`）；
超视口组（20000px）第一笔交给浏览器钳位，`scrollBy` 返回**真实**增量（`:146-151`），钳到 0 时残差方向相反
⇒ 不再补，不会出现负 `scrollTop`（web-model 2 条超视口矩阵实测 PASS）。

**零依赖/行数/叶子气密（Correct）**：`scroll-anchor.js` 只 import `./state.js`、`./compose.js`（一方模块，
无第三方）；390 行 < 800，`web-modules` 的 S2/S3/S4/S5/S6 全 PASS；`messages.js` 实读 796 行（未回填基线）。

**监听器无泄漏（Correct）**：`bindMessages()` 只在 `app.js:263` 调一次，`bindReadAnchor` 在其中注册
1 个 `click` 捕获监听 + 内联 `overflowAnchor`；渲染路径（`patchItem`/`renderItemsInto`）不再重复 `addEventListener`。

**`compensating` 无超时兜底（P2-3）**：`noteFoldBefore` 置 `anchorGate.compensating = true`
（`scroll-anchor.js:320`），只有 `compensateFold` 数完 pending（`:337` → `forgetFoldBatch:298-301`）或
`beginAnchorBatch`（`:123`）才清零。若某次 before 之后 toggle 事件没到达 `#messages` 捕获监听
（元素在 toggle 任务派发前被摘除，`details` 的 toggle 是异步任务），`compensating` 会长期为 true ⇒
`gated()` 恒真 ⇒ R1 静默失效（症状①复发），直到下一次整屏重画。建议加 pending 上限/rAF 兜底并打一条 warn。

**偏离冻结字样（P2-5）**：PLAN R3 写 `state.compensating = true`，实现放 `anchorGate.compensating`
（模块内 gate）。更省（不动 `state.js`、不占 `messages.js` 行数），但属偏离，建议在 PLAN/报告登记。

## 4 越界

`git show --stat fc49c70` 含 4 条 lane 的合并在同一 commit（预期）。本 lane 应属文件
`web/{scroll-anchor,messages,process-group,timeline}.js` + `test/{web-render,web-model,web-ui}.mjs` —— 全部在列。
**已确证本 lane 没碰** `web/style.css` / `web/index.html` / `web/markdown.js`：三者 diff 里
grep `anchor|scroll|overflow` 只命中 L-CSS 的 `overflow-wrap: anywhere`，
`overflow-anchor` 全仓唯一出现点是 `scroll-anchor.js:381` 的内联样式（与 L-SA §5 自述一致）。无越界。

## 5 用户原报两症状是否被钉住

| 症状 | 钉住？ | 判据 |
|---|---|---|
| ① 「AI 生成工作过程时会话焦点不断被拉到底部」 | **yes** | H-LIVE A（真 SSE：assistant_start + 3×thinking_delta + 3×(tool_start/tool_end) + text_delta + assistant_message + settled；`scrollTop` 每个事件后采样必须 ≤ 首个值、`pinned` 全程 false、锚点漂移 ≤2px）；阴性控制 d1/e/j 各能把 A 打红。**注意**：A 的上翻让生成发生在视口**下方**，锚点本就不动 ⇒ A 不覆盖 R1，别把它当唯一证据（变异 a 的 5 红里没有 A） |
| ② 「点↑最早后折叠展开态被重置」 | 不在本 lane；**未弄坏** | `jumpToOldest` 只多了 `withoutAnchor(...)+forgetReadAnchor()`，不动 `touched`/`open`；`paintGroupOpen` 新早退（`open===null || group.open===open`）只在「值不变」时省掉一次 `setDetailsOpen`。场景 A/E（组不重建、`touched` 保留）仍 PASS |

## 6 未能验证 / 诚实 SKIP

1. **真机/真浏览器手工体验**未做（本轮只有无头 Firefox 判据）；「用户感知不跳」只有像素读数支撑。
2. **32px 开闸复臂（P2-2）未做真 DOM 复现实验**：结论是代码读出来的（`timeline.js:773-774` + 程序化写入/钳位必然派发 scroll），
   不是跑出来的；要坐实需新写一个「上翻 100px + `settled` 自动折叠钳位」场景（本轮未加，避免改动被测文件）。
3. **`compensating` 卡死（P2-3）无法稳定构造**（要 toggle 任务与节点摘除竞态），故只报 P2 未做变异。
4. **未覆盖的输入形态**：键盘 Space 开合（走 click 事件，垂直方向未单独测）；子代理页的
   `renderItemsInto(renderOverride)` 与父会话滚动锚的交互未单独验；多标签/后台页 rAF 暂停下的锚点陈旧未验。
5. `gate.sh --lane all` 未跑（多 lane 同 commit，其它 lane 的门不在本单范围）；任务书的六门已单独覆盖。
6. 观测口径提醒（非缺陷）：`web/dist` 存在时 `pickWebRoot` 优先用 dist，所以 `web-render` 判的是**构建产物**；
   源码新鲜度靠 `build-web --check`。两者必须成对跑，单跑 render 会在 dist 陈旧时假绿。
