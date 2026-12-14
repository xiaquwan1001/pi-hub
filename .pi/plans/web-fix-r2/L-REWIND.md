# L-REWIND — web-fix-r2 波 A（第 5 项：「回滚到此处编辑」改成写时生效）

> 执行者：worker 子代理（lane `L-REWIND`，**重派**：上一 run 开工首步被网关断流打死，零产出）。
> 改动文件只有 5 个：`web/{rewind-pending.js(新), dialogs.js, actions.js, composer.js}` + `test/web-rewind.mjs(新)`。
> **没碰** `web/{messages,process-group,timeline,scroll-anchor,style.css,index.html,markdown}.js`、`web/dist/**`、
> `test/` 下其它文件、`src/**`、`protocol/**`、`pi-hub-android/**`、其它 `.pi/plans/*`；未跑 `build-web`；
> 未 commit / 未 push / 未碰生产 hub。
>
> 服务端**零改动**（契约 sha 不动）：`POST /fork` 语义本来就是「按锚点建新分支并回传原文」，本轮只把它的
> **调用时机**从「点击时」挪到「发送时」（RESEARCH §5.2 方案 A）。

---

## 0 一页结论

| 判据 | 读数 |
|---|---|
| `node test/web-rewind.mjs` | **exit 0**，74 条断言全绿（W1=10 · W2=9 · W3=7 · W4=6 · W5=6 · W6=6 · W7=9 · 纯函数/静态=15） |
| `node test/web-rewind.mjs --selftest` | **exit 0**，两条阴性控制都判红：① 点击即 fork ⇒ W1 红 5 条；② 去掉会话一致性校验 ⇒ W4 红 2 条 |
| `node test/check-syntax.mjs` | **exit 0**（154/154 files ok） |
| 顺带复跑（未改文件，确认无连带）| `web-model` / `web-compose` / `web-echo` / `web-subagent` / `web-modules` / `fork-anchor` 全 ok |

新增行为的一句话：点「回滚到此处编辑」**只记意图**（`state.pendingRewind`）+ 原文回填输入框 + 一条可取消 chip；
用户改完点发送时才 `POST /fork`（锚 = `entryId`），随后在**新分支**上发**编辑后**的文本；fork 失败则文本与
pending 都保留并出错误横幅（对齐安卓 `editResendPlan`）。

---

## 1 代码落点

| 文件 | 内容 |
|---|---|
| `web/rewind-pending.js`（新，297 行） | 叶子（只 import `state.js`）。纯函数 `planRewind` / `planRewindSend` / `rewindChipLabel` / `pendingKey` / `resolveRewindItem`；状态与镜像 `armPendingRewind` / `cancelPendingRewind` / `readPendingRewind` / `writePendingRewind` / `clearPendingRewind` / `syncPendingRewind`；发送时落地 `applyRewindBeforeSend`；chip 渲染 `renderRewindChip`（`#rewind-chip`，内联样式，不新增 CSS）；fork 注入 `linkRewindFork` |
| `web/dialogs.js`（+72/−16） | `rewindTo` 改成 arm（不再 fork、不再 `window.confirm`）；`forkRewindAt(entryId)` = 按 entryId 找回 item 后走**既有** `forkSession({ item })`；`bindDialogs` 里 `linkRewindFork(forkRewindAt)` + Esc 先吃 chip 取消 |
| `web/actions.js`（+8/−4） | `forkSession` 返回新会话 id（`null` = 取消/失败），供发送时落地用。锚点规则、请求体、toast 全不变 |
| `web/composer.js`（+13/−1） | `switchDraft` 末尾 `syncPendingRewind(nextKey)`（切会话丢内存那份 / 切回与刷新读回）；`send()` 在 `ensureSession()` **之前** `await applyRewindBeforeSend()`，失败 ⇒ 错误横幅 + 直接 return（不发这条、不动文本/pending） |
| `test/web-rewind.mjs`（新，662 行） | 真模块 + 最小 DOM/网络/localStorage 打桩；`--selftest` 在临时副本上改坏实现 |

### 为什么 fork 由 dialogs 注入而不是 composer 直接 import actions

`actions.js` 静态 import 了 `composer.js`（`autosize/saveDraft/switchDraft`），`composer.js` 再 import
`actions.js` 就成环。本仓既有解法是 `link()`（`app.js#linkModules`），但 `app.js` 不在本 lane 的文件域内，
所以把注入点放在 `dialogs.js#bindDialogs`（它在 `wire()` 里、一定早于任何 `send()`）。
`test/web-rewind.mjs` 复刻了 `app.js` 的整套 `link()` 装配，所以这条注入路径是**被真跑过**的。

---

## 2 竞态逐条（RESEARCH §5.2 表）

| 场景 | 实现 | 判据 |
|---|---|---|
| 点了却改写别的会话 | `syncPendingRewind`：草稿键 ≠ 当前会话 ⇒ 丢内存 pending（chip 消失）；`planRewindSend` 再校验一次 `pending.sessionId === sessionId`，不等 ⇒ `sendOnly + dropped`（绝**不**跨会话 fork） | W4 |
| pending 期间来了新消息 | 锚是 `entryId`（精确），新尾巴不影响锚点；chip 上写明「之后 N 条（含 M 轮提问）不进新分支」 | W1 文案断言 |
| 点两次 | 同锚点 ⇒ `cancel`（toggle）；不同锚点 ⇒ 覆盖（只留一份） | W5 |
| 取消入口 | chip 的「取消」按钮 / ✕ / `Esc`；三者都只清 pending，**不动**输入框文本 | W1（✕）+ 代码路径 |
| 刷新页面 | `pihub.pendingRewind.<sessionId>` 镜像（JSON `{sessionId, entryId, text, droppedCount, droppedTurns}`）；`switchDraft → syncPendingRewind` 读回并重画 chip | W7 |
| 发送时正在流式 | 保留旧守卫语义：`planRewind` 在 `streaming` 下 `kind="drop"`，文案沿用 `REWIND_BUSY_HINT` = 「正在生成，先停止或等这一轮结束再回滚」 | W6 |
| fork 成功但 prompt 发送失败 | 已在新分支：文本留在输入框（`send()` 的 catch 回填到**新**会话键）、pending 已清（RESEARCH 的既定口径） | 代码路径 |

chip 文案样例（父会话改 `test/web-ui.mjs` 断言时按这个对齐）：

```
将从这里开新分支 · 之后 3 条（含 1 轮提问）不进新分支 · 取消
将从这里开新分支 · 取消                                  （锚点是最后一轮，cut=0）
```

`rewindChipLabel(pending, droppedCount, droppedTurns)`：条数/轮数缺省取 `pending.droppedCount` /
`pending.droppedTurns`（后者由 `dialogs.js#turnsAfter` 在 arm 时算，与旧 `window.confirm` 的「含 N 轮提问」同口径）。

---

## 3 与既有断言的关系（**已由父会话认领**）

`test/web-ui.mjs` 有 2 条静态断言钉的是旧实现，本轮**按任务书禁改域未动它们**，由父会话整合时改：

1. `回滚在生成中拒绝（不抢同一会话）` —— 文案没变（`REWIND_BUSY_HINT` 一字不差），但它现在住在
   `web/rewind-pending.js` 里、经 `toast` 提示，不再是 `rewindTo` 内的 `return`；断言若扫 `dialogs.js` 源码需改指叶子。
2. `回滚到历史某一轮先确认（写清丢多少条/几轮）` —— `window.confirm` 已按用户诉求移除，替换为 chip 上的
   「之后 N 条（含 M 轮提问）不进新分支」；信息量不减，形态从模态框变成可取消 chip。
3. 另有 `check("回滚定位到该轮 user 消息（turnUserFor）", … /await forkSession\(\{ item: userItem \}\)/)` ——
   该调用**仍在** `dialogs.js`（`forkRewindAt` 里 `return await forkSession({ item: userItem })`），这条应保持绿。

---

## 4 已知限制 / 残留风险

1. **`web/dist/**` 未重建**（任务书禁跑 `build-web`）：`web/` 源码改了，dist 产物仍是旧实现，发布前需统一重建。
   若浏览器加载的是 `dist`，本节行为要 build 后才生效（dev 直连 `web/` 源目录则立刻生效）。
2. **切走再切回会复活 chip**：镜像按会话键存（与草稿同口径），切回该会话会读回 pending —— 语义上等同
   「草稿还在」，但用户可能已忘了这回事（chip 的取消入口就在眼前，风险低）。
3. **chip 上的丢弃条数是 arm 时刻的快照**（`droppedCount/droppedTurns` 落进 pending）。pending 期间若别端写入了
   新消息，数字不会实时刷新（真实丢的以 `entryId` 锚点为准，不受影响）。
4. **未做真机/真 DOM 取证**：本 lane 判据是 node + 打桩（按任务书），`test/web-render.mjs`（真 Firefox）未跑、
   也未新增场景 H；chip 的真实视觉（内联样式）未截图确认。
5. `state.pendingRewind` 是动态挂在 `state` 上的字段（`state.js` 不在本 lane 文件域内），读处一律
   `state.pendingRewind ?? null`，`web-modules.mjs` 已复跑通过。
6. 顺带发现（**未修，不在本 lane**）：`test/web-ui.mjs` 的 `rewindChecks` 只扫源码字符串，对「时机」这类改动
   天然不设防 —— 真正的时机判据在本轮新增的 `test/web-rewind.mjs` 里（行为级）。

---

## 5 未决分歧

- 无阻塞性分歧。唯一可再讨论的口径：**取消后是否该把输入框恢复成编辑前的状态**？按 RESEARCH「取消只清 pending，
  不动输入框文本」（用户可能还想发）实现，所以取消后输入框仍是那段原文/编辑稿。
