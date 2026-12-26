# L-Z：web「过程」按轮收起（对齐安卓 buildDisplayItems）+ B-1 usage 行只挂一处

> 裁决来源：用户 2026-12-14 14:39「web 是一趟一趟的思考+工具组合，安卓是整个过程收起，选后者」；
> 追加冻结 B-1（用户 2026-12-14 15:51 截图：一个「过程 · 思考 + 59 个工具」组下面跟 6 条空 usage 行）。
> 基准：`pi-hub-android/.../ViewModel.kt#buildDisplayItems` / `ProcessGroup` / `processGroupKey` / `processLabel`
> （实测读：Kt 6300-6450）。

## 0. 工作区状态（重要）

- 开场 `git status --short`：只有本 lane 的 4 个文件脏（`web/model-blocks.js`、`web/messages.js`、
  `web/process-group.js`、`test/web-ui.mjs`）——是 L-Z 的**半成品轮级分组实现**，全部在**本 lane 文件域内**，
  无跨 lane 文件。已先 `git diff > /tmp/lz-backup/lz-partial.patch` 存底，再在其上续做。
- 执行中途发现**另一个 lane 在同一工作树并发写入**（非本 lane 文件）：
  `src/server.mjs`（fork 锚点 `entryId>userIndex>lastUser`，注释指名 `fork-anchor-r1`）、`web/actions.js`
  （`forkAnchorFor`）。**本 lane 未手改这些文件**。
- `bash scripts/gate.sh --fast` 里的 protocol 生成步骤把 `protocol/endpoints.json`、`docs/PROTOCOL.md`、
  `web/protocol.generated.js`、`web/protocol.lock.json` 按那份并发 `src/server.mjs` **重新生成**（时间戳=gate 运行时刻）。
  生成物与当时 `src/server.mjs` 一致（gate PASS），非本 lane 手工编辑；本 lane 不 stage/commit。

## 1. 改动 file:line

| 文件 | 改动 |
|---|---|
| `web/model-blocks.js:37` | `groupProcessBlocks(ordered, { turnKey, ownerOf })`：入参改为「本轮按时间序的块」；组 key = `` `grp:${turnKey}:${ordinal}` ``（冻结口径，:45）；`items` 记录每块所属渲染项；**正文非空才 flush**，空正文块不收组（:62）。不再用「首条块/首条消息」当 key。 |
| `web/process-group.js:91` | `turnOf(items,item)`：往前回到最近 `user`、往后到下一个 `user` 之前；轮 key = 轮首 user 的 `key`/`entryId`，live user 无身份时退回 `idx:<下标>`。 |
| `web/process-group.js:113` | `isTurnMetaItem(items,item)`（B-1）：该轮**最后一条正文非空且非 streaming** 的 assistant 才挂 meta 行。 |
| `web/process-group.js:142` | `placeTurnProcess(item,hooks)`：按整轮切片 → 平铺块 → `groupProcessBlocks` → 组落点 = 该组**首个过程块所在 item** 的 `.msg-blocks`；组按 `grp:<turnKey>:<ordinal>` 跨 item 复用（:183-:197，`dataset.key` 同步）。正文/usage 永不进组。 |
| `web/messages.js:21` | import `isTurnMetaItem`。 |
| `web/messages.js:616` | `patchItem` 改调 `placeTurnProcess(item, {..., items: renderOverride?.items ?? state.items})`（父/子代理旁路各用自己的 items）。 |
| `web/messages.js:629` | B-1：`showMeta = isTurnMetaItem(...)`；非该条 ⇒ `meta.hidden=true` + 内联 `display:none` + 清 `textContent`/去 `turn-usage` 类（`.meta{display:flex}` 权重高于 UA `[hidden]`，故显式 display:none）。 |
| `test/web-ui.mjs:1183-1191` | 源码双向门：断言 `placeTurnProcess` 接管摆位、组 key = `grp:<turnKey>:<ordinal>` 且不再有 `process:${block.key}`、`turnKey: turn.key`。 |
| `test/web-render.mjs:469/512/532` | 新增场景 E：E_SETUP（1 user + 3×(thinking+tool) + 1 正文 assistant ⇒ 1 组/在正文之上/组内 0 气泡/组头 N=3/B-1 可见 usage=1）、E_REPATCH（重贴帧 sameGroup + key 不变）、E_TWO_TURNS（两轮 2 组不串轮）。 |
| `test/web-render.mjs:737-769` | 5 个 `--selftest` 阴性控制 docdoctor 根（a/b/c/d/e）。 |
| `test/web-render.mjs:855-885` | `--selftest` 实跑 5 条控制，断言各自命中对应 E 判据必红。 |

未改：`web/model-view.js`、`web/state.js`、`web/app.js`、`web/index.html`、`web/style.css`、`web/timeline.js`（不涉过程组）、`protocol/*`、`CHANGELOG.md`、`package.json`、`scripts/*`、`test/protocol.mjs`。未 commit/push/tag。

## 2. 门读数（均 `cd pi-hub` 亲自跑）

| 门 | 读数 |
|---|---|
| `node test/web-ui.mjs` | `WEB-UI: OK` |
| `node test/web-ui.mjs --selftest` | `WEB-UI: OK` |
| `node test/web-render.mjs` | `[web-render] PASS`（首屏 + 场景 A/B/C + **场景 E 6 条全绿**）|
| `node test/web-render.mjs --selftest` | `[web-render] PASS`（8 条控制全按预期红/绿，见 §3）|
| `node test/web-modules.mjs` | `WEB-MODULES: OK`（process-group.js=207 行、model-blocks.js=244、messages.js=787 均 ≤800）|
| `node web/scripts/build.mjs --check` | `web-build --check: OK (web/dist)` |
| `bash scripts/gate.sh --fast` | `PASS（mode=fast FAIL=0 SKIP=0）`，含 `plugin-contract-check` PASS（无环境红）|

场景 E 实测值（`node test/web-render.mjs`）：
- 组数=1、tools=3、thinking=3、label=「过程 · 思考 + 3 个工具」、groupAboveText=true、bubblesInGroup=0、可见 `.turn-usage`=1。
- 重贴帧：`sameGroup=true key=grp:idx:0:0->grp:idx:0:0 sameCard=true`。
- 两轮：`组数=2 turn1=[bash] turn2=[read]`。

## 3. 阴性控制（`--selftest` 实测红 + 见下证据；字节级复原=文档注入的 dist 临时副本，源码未动）

| # | 注入 | 实测结果 |
|---|---|---|
| a | `groupProcessBlocks` owner 一变就收组（=逐消息分组） | **红 2 条**：`场景 E：…恰好 1 个过程组`（组数=3）、`场景 E：组头文案 = 本轮合计…` |
| b | 组 key 改回 `grp:${turnKey}:${block.key}`（首条块 key） | **红 1 条**：`场景 E：流式重贴一帧…data-key 不变`（首条块变⇒组重建）|
| c | `turnOf` 不按 user 切轮（整段会话当一轮 = 换轮不 flush） | **红 1 条**：`场景 E：两条 user 轮 ⇒ 2 个组…`（并成 1 组）|
| d | `processGroupLabel` 的 N 取单条消息（`Math.min(1,工具数)`） | **红 1 条**：`场景 E：组头文案 = 本轮合计…` |
| e | `isTurnMetaItem` 恒 `true`（=每条 assistant 都挂 usage） | **红 1 条**：`场景 E（B-1）：每轮 usage 行只挂一处`（可见=4）|

每条控制都附「注入后页面仍能跑」绿，排除「驱动坏了才判红」。旧有 3 条控制（groupProcessBlocks 恒逐块 / `data` 未定义 / I-1 fixed）仍绿；
其中 ① 的 needle 已随 `groupProcessBlocks` 新签名更新（旧 needle `(ordered) {` 不再命中，会抛「注入未命中」）。

## 4. 与安卓 `buildDisplayItems` 逐条对照

| 口径 | 安卓（ViewModel.kt） | web（本批） | 结论 |
|---|---|---|---|
| 组边界 | `user` ⇒ 先 flush 再换轮（`:6360-6370`）；正文非空 assistant ⇒ `pending += msg; flush(); Single(msg)`（`:6378-6383`）| `turnOf` 按 user 切轮；`groupProcessBlocks` 遇**非空 text** 收组、text 自身成条（`model-blocks.js:60-63`）| 一致 |
| 组 key | `processGroupKey(turnKey, ordinal) = -((turnKey shl 10) or ordinal)`，注释明确否掉「首条/末条消息 key」（`:6327-6336`）| `` `grp:${turnKey}:${ordinal}` ``（字符串，`state.items` key 是字符串），同编码思路 | 一致 |
| 轮内分段 | 每 flush 一次 `turnOrdinal++`；同轮可多组 | 每次新建组 `ordinal++`；同轮可多组 | 一致 |
| 组内容 | 该段 pending 里的 tool/toolResult + 正文空的 assistant + 正文非空带 reasoning 的思考部分 | 该轮所有 `thinking`/`toolCall` 块（正文块除外），按时间序 | 一致（正文永不进组）|
| 组落点 | Process 条目在 flush 处（正文前一行）| **PLAN §1.2 冻结**：该组**首个过程块**所在 item 位置 | 语义一致（组都在正文之上）；落点按 PLAN 冻结口径 |
| 组头 N | `toolCount = pending.count{role=="tool"}`、`reasoningCount = pending.count{reasoning 非空}`（`:6401-6406`）| `blocks` 里 `toolCall`/`thinking` 块计数（`model-blocks.js#processGroupLabel`），入参=**本轮合计** blocks | 一致（本轮合计，非单条）|
| meta/usage 行（B-1）| 只有该轮末条汇报带 usage（`turnTails` 口径）| `isTurnMetaItem`：本轮最后一条正文非空且非 streaming 的 assistant 才挂（`process-group.js:113`）| 一致 |
| 收起全部过程 | —— | `applyProcessFolded`/`foldOpenFor`/`state.processFolded` 语义未改（`placeTurnProcess` 只在组创建/复用时按 `foldedAll`+`touched` 重算）| 不变 |

**已知非逐字一致（不阻断 P1-P6，记风险）**：安卓对「整段 pending 都是正文/思考皆空的 assistant」特判为 Single（避免先闪空组，`:6352-6358`）；web 的 `groupProcessBlocks` 只要遇到 thinking 块就建组（流式首帧可能先出一个「过程 · 思考中…」组，场景 A-5 既有断言要的就是这个）。两者都是流式尾帧的观感差异，不影响定稿轮的判据。

## 5. 遗留风险

1. **并发 lane**：`src/server.mjs` / `web/actions.js`（fork-anchor-r1）与 protocol 生成物在本 lane 执行期间被另一写入者改动；本 lane 未触这些文件，但也因此无法用 `git status` 做「只有我的改动」的自证。提交时必须逐文件 `git add`，禁 `-A`。
2. **live user 轮 key**：live user 项无 `entryId`/`key`，`turnOf` 退回 `idx:<下标>`。若在流式中途发生 **prepend（加载更早）**，live 轮首下标变化 ⇒ 组 key 改变 ⇒ 该组重建一次（展开态/`touched` 丢失一帧）。历史轮用 `entryId` 稳定。属边缘场景，未在判据内。
3. **场景 E 的 repatch 帧**刻意给本轮首条 assistant 补一块「更早的 thinking」以让「首条块」真正变化——这是让阴性控制 b（首条块 key）必红所必需的最小构造；真实流式里首条块通常稳定，但该构造证明了 key 不依赖首条块。
4. **B-1 的显示**：`.meta{display:flex}` 会盖掉 UA `[hidden]`，故用内联 `display:none`（未动 style.css，避免与 `web-layout-r1` 抢文件）。
5. 子代理只读旁路（`renderOverride.items`）已用自带 items 计算轮/meta，但未新增子代理页的 E 场景；靠 `web-modules` + 既有子代理门覆盖。

## 6. verdict

**PASS（本 lane 范围内）**。冻结语义 8 条 + 判据 P1-P5 由场景 E 真 DOM 全绿、P6 由既有场景 A/`web-ui` 回归全绿；B-1 由「可见 `.turn-usage`=1」闭环。5 条阴性控制均实测红。唯余并发 lane 与 live-prepend 边缘风险见 §5。
