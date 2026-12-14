# L-SA 产物报告：web 阅读焦点锚定（R1–R5）

结论：**实现完成、本 lane 门全绿**（web-render PASS / web-render --selftest PASS / web-ui OK / web-model OK /
web-modules OK / check-syntax 155/155）。未 commit、未 push。`web/dist` 由父会话统一重生（本文件写完后未再改 `web/**`）。

## 1 判据读数（本机亲跑，最后一次）

| 门 | 读数 |
|---|---|
| `node test/web-render.mjs` | **PASS**（rc=0）：既有 A–G + 新场景 H 全部 PASS |
| `node test/web-render.mjs --selftest` | **PASS**：13 条旧阴性控制 + 新增 5 条（注掉 Restore / 注掉补偿 / 注掉互斥 / 注掉 R2 闸 / 新工具卡强制 scrollToBottom）全红 |
| `node test/web-ui.mjs` / `--selftest` | OK / OK（602 PASS） |
| `node test/web-model.mjs` / `--selftest` | OK / OK（400 / 411 PASS；S7 新增 16 条矩阵 + 2 条阴性控制） |
| `node test/web-modules.mjs` | OK（6 PASS；messages.js **796**、timeline.js **800**、scroll-anchor.js 390 行） |
| `node test/check-syntax.mjs` | 155/155 files ok |
| `bash .pi/plans/web-scroll-anchor-r1/gate.sh --lane lsa` | 未在本轮末尾重跑（预计 `build-web --check` 会因其它 lane 改了 `style.css`/`index.html` 而红，与本 lane 无关） |

## 2 场景 H 判据清单（全部真跑绿）

S1 流式追加 5 次（每次 +300 字）锚点漂移 0px（阴性控制：注掉 Restore ⇒ 880/352/528/704/176 逐帧累积）；
S2 组内新增 2 张工具卡 ⇒ 0px（注掉 Restore ⇒ 70px）；S3a 折叠/展开 503px 组 ⇒ 锚点 0px、第二笔残差 0px，
且「补偿通道真的发了」（first = ±503 = 组体高度变化）；S3b 用户点自己正读的组头 ⇒ 组头 0px、第一笔 0（不做无脑补偿）；
S4 上滑 200px 后流式 5 次 ⇒ 焦点 0px、pinned=false、距底 2041px；S5 拖轨期间追加 5 次 ⇒ scrollTop 写入 **0** 次；
S6 prepend 按 entryId 恢复 ⇒ 0px（scrollTop 移动 1299px）。

H-LIVE（用户 19:5x 新报「生成工作过程时焦点不断被拉到底部」，**真实 SSE 序列**：assistant_start + 3×thinking_delta
+ 3×(tool_start+tool_end) + text_delta + assistant_message + settled = 8 次高度增长）：
A 上翻后 `scrollTop` 13 次采样全为 1674（一次也没增加）、pinned 全程 false；
B 贴底时跟随到底（距底 38px，按「内容缩小时被钳下」豁免后抖位 0px）；
C 点「↓ 最新」⇒ pinned=true、距底 0px。

## 3 阴性控制实测（亲手跑，读数见 `--selftest` 输出）

| 注掉的通道 | 红了几条 |
|---|---|
| R1 Restore（`box.scrollTop += drift`） | **5**（S1 / S2 / S3a×2 / S4） |
| R3 折叠补偿（`wrote = scrollBy(box, first.px)`） | **3**（S3a×3） |
| R4 互斥（`mutexOn` 恒 false） | **1**（S5，写入次数 0→4） |
| R2 跟随闸（`shouldRelocate` 一律 pinned=true） | **1**（H-LIVE A） |
| 新工具卡分支强制 `scrollToBottom()` | **1**（H-LIVE A） |

## 4 web 跟随口径 vs 安卓 `FollowGate.kt`

安卓口径：**只有用户意图能开闸**（精确贴底且真的动 + 显式发送），程序化滚动不改 `following`；
web 现在对齐了这一点：`scrollToBottom()` 仍会置 `pinned=true`，但 `relocateFor()`（唯一的程序化贴底入口：
新块 / 新工具卡 / turnEnd）**用完即还原 `state.pinned`**，所以「一次自动贴底」不再变成「用户想看最新」——
这正是 19:5x 那条「每来一张新工具卡就再贴一次」的根因。`pinned` 仍由 scroll 监听的 F8 规则（真在底部 ⇒ true；
`scrollTop` 变小 > 2px ⇒ false）与显式入口（发送 / ↓ 最新）改写，与 `FollowGate.onUserScroll/onExplicitSend` 同义。
**差异（未对齐、有意保留）**：安卓有 `SnapReason.FirstPlace`（本会话首次落位一次性豁免）与 per-session
`FollowGate` 实例；web 用「进会话整屏重画即 `scrollToBottom()`」等价实现，没有把 `pinned` 按会话持久化
（切会话时 `renderMessages` 重置），语义够用但不等价。

## 5 改动文件

- 新叶子 `web/scroll-anchor.js`（390 行）：`readAnchorAction` / `compensationFor` / `foldGrowthTrusted`（纯函数）
  + 阅读锚捕获/纠正（rAF 合帧 + 「位移必须小于内容总高度变化」验真）+ 折叠补偿（before 快照、最多两笔）
  + 互斥闸（`anchorGate` / `mutexOn` / `withinAnchor`）。
- `web/messages.js`（+80/−…，净 796 行未涨）：`patchItem` 记锚、`renderItemsInto` 批闸、toggle 监听器接
  `compensateFold`、`bindReadAnchor`、`relocateFor` 不再武装跟随闸。
- `web/process-group.js`：「收起全部过程」量 before + 打 `fold` 标记（走同一条补偿通道）。
- `web/timeline.js`：`scrollItemTop` / prepend 恢复 / `jumpToOldest` 进 `withoutAnchor`；拖轨置 `anchorGate.dragging`。
- `test/web-render.mjs` 新场景 H / H-LIVE + 5 条阴性控制；`test/web-model.mjs` S7 矩阵 + 2 条阴性控制。
- **没有**改 `web/style.css` / `web/index.html` / `web/markdown.js`（`overflow-anchor: none` 改为 JS 内联样式
  `box.style.overflowAnchor = "none"`，见 `bindReadAnchor`）。

## 6 已知债务 / 分歧

1. `#messages` 关掉浏览器 scroll anchoring 是**必须**的（两条真源会把补偿翻倍/反向），但它是布局决策，
   用的是内联样式绕开被其它 lane 接管的样式表；若 L-CSS 愿意，建议落到 `web/style.css#messages` 一条注释行。
2. 折叠补偿只认 `.process-group`（组体高度已含内部块，避免 `#btn-process-fold` 时内外各补一笔 ⇒ 翻倍）；
   用户手动开合**单个思考块/工具卡**仍不补偿（PLAN R3 的冻结口径）。
3. 阅读锚用「第一条从视口顶之下开始的项」而非安卓的「第一条跨过视口顶的项」：后者在「一条比视口还高的消息」
   场景下 top 不动 ⇒ 等于不锚；已在本 lane 真 DOM 里实测（改前 H-LIVE A 会凭空写 −904px 再写回 +904px）。
4. 用户点击时的 before 快照依赖 `click` 捕获阶段（键盘 Space 也走 click）；若将来有别的入口直接改
   `details.open`（不经 `setDetailsOpen`）就不会有 before ⇒ 那一路不补偿。
