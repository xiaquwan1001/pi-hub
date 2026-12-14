# L-F 报告：分叉锚点（fork-anchor-r1，hub 侧）

日期：2026-12-14 · lane `L-F` · 仓 `/home/xuqianhui/pi-hub-suite/pi-hub`（master 工作区，未 commit/push/tag）

## 1. 根因复现（改前 web 实际发出的 body）

`web/actions.js#userIndexFor`（改前 = 现在这段逻辑仍在，只是调用点加了守卫）在 `state.items`
（**已载入的分页窗口**）里数 `role==="user"` 的个数：

```js
function userIndexFor(item) {              // 改前 web/actions.js:27-34
  let index = -1;
  for (const it of state.items) {
    if (it === item) return index;
    if (it.role === "user") index += 1;
  }
  return index;
}
```

用「会话共 8 轮 / 已载入窗口 = 最后 3 轮（`historyRaw` 6 < `historyTotal` 16）」实算改前 body
（`node -e` 复现，命令见 §5 第 6 条）：

| 用户操作（窗口内） | 改前发出的 body | 服务端实际落点 |
|---|---|---|
| assistant 项「分叉会话」（窗口第 1 轮 ai） | `{"userIndex":0}` | `get_fork_messages()[0]` = `u1` ⇒ **从第一次对话开头分叉**（用户 15:52 截图报的就是这个） |
| 窗口首条 user「回滚并编辑」 | `{"userIndex":-1}` | `Number.isInteger(-1)` 为真但取不到 ⇒ **静默兜底成 lastUser `u8`**（分叉到末尾，也是错的） |

服务端侧（改前 `src/server.mjs:1147-1157`（HEAD 版本））旧行为实测：把 `src/server.mjs` 换回 `HEAD` 版本后打
`POST /v1/sessions/:id/fork`：

```
{"userIndex":99} → 201 anchor=undefined 实际 fork entryId= u3
{"userIndex":-1} → 201 anchor=undefined 实际 fork entryId= u3
{}               → 201 anchor=undefined 实际 fork entryId= u3     // 只有这一条才是合法兜底
```

即「越界/负数」和「没给锚」在响应上完全一样：**成功但落点错误**，客户端无从分辨。

## 2. 改动 file:line

| 文件 | 改动 |
|---|---|
| `web/actions.js:26-31` | `userIndexFor` 的注释改成「**窗口内下标**」，写明只有 `forkAnchorFor` 在「历史完整」守卫之后才可调用 |
| `web/actions.js:38-52` | 新增 `forkAnchorItemFor(item)`：user 项自带；assistant 项往前找最近一条 user（保住「从这一轮之后分叉」的语义，不让 assistant 的 `entryId` 当锚点） |
| `web/actions.js:54-79` | 新增 `forkAnchorFor(item)`：**优先 `{entryId: anchored.entryId}`**；无 `entryId` 时校验 `state.historyRaw.length >= state.historyTotal`，不满足 → `toast("历史未完整加载，无法定位分叉点（请先向上翻到对话开头）")` + `return null`（**不发假下标**）；满足才 `{userIndex}` |
| `web/actions.js:81-103` | `forkSession`：`const body = clone ? { clone: true } : forkAnchorFor(item);` + `if (!body) return;`；`clone:true` 路径一字未动；jsdoc 标注锚点优先级 |
| `src/server.mjs:1143-1194` | `forkSession`（**只动这一个函数**）：见下 |
| `docs/PROTOCOL.md:182` | fork 行改成「锚点优先 `entryId`；`userIndex` 仅在客户端已完整加载历史时可信；给了锚解析不出 → `400 fork_anchor_unresolved`，不再静默改锚；响应带 `anchor`」 |
| `docs/PROTOCOL.md:322` | 「分叉请用 `userIndex`」→「优先用 `entryId`；`userIndex` 仅在完整历史下可信；解析不出 `400 fork_anchor_unresolved`，不再静默改锚」 |
| `docs/PROTOCOL.md:97`（错误码表） | 新增 `fork_anchor_unresolved \| 400 \| …`（见 §4 说明：契约门要求源码错误码必须在契约与文档表里声明） |
| `protocol/endpoints.json` | fork endpoint `summary` 只改文案；`errors[]` **新增** `fork_anchor_unresolved`（400/stable）；`protocolVersion` 仍是 1 |
| `web/protocol.generated.js` / `web/protocol.lock.json` | `node protocol/bin/gen.mjs --write` 重生成（头注释 sha + `ERROR_CODES` 多一条） |
| （安卓仓，仅生成物）`app/src/main/java/dev/pi/hub/ProtocolGenerated.kt`、`app/src/test/resources/protocol-fixtures.json`、`protocol.lock.json` | 同上重生成；**没改任何手写安卓代码**（`ViewModel.kt`/`ForkAnchor.kt` 的 diff 是 L-FA lane 的，不是本 lane 的） |
| `test/fork-anchor.mjs`（新，约 430 行） | F1/F2/F3/F4 + `--selftest`（3 组服务端坏样本 + 1 组 `web/actions.js` 文本坏样本） |

服务端 `forkSession` 新逻辑（`src/server.mjs:1153-1189`）：

```js
const hasEntryId = body.entryId !== undefined && body.entryId !== null;
const hasUserIndex = body.userIndex !== undefined && body.userIndex !== null;
if (hasEntryId) {
  if (typeof body.entryId !== "string" || !body.entryId) throw new HttpError(400, "...", "fork_anchor_unresolved");
  entryId = body.entryId; anchor = "entryId";
} else if (hasUserIndex) {
  const forkable = Number.isInteger(body.userIndex) ? await session.command("get_fork_messages").catch(() => null) : null;
  entryId = forkable?.messages?.[body.userIndex]?.entryId ?? null;
  if (!entryId) throw new HttpError(400, "...", "fork_anchor_unresolved");   // 不再静默改锚
  anchor = "userIndex";
} else {
  entryId = [...history].reverse().find((m) => m.role === "user")?.entryId ?? null;   // 唯一兜底
  if (!entryId) throw new HttpError(400, "no user message to fork from");
  anchor = "lastUser";
}
data = await session.command("fork", { entryId });
```

成功响应 `{ cancelled: false, anchor, text, session }`；`clone:true` 时 `anchor = "clone"`；
`cancelled` 早退路径保持原形状 `{ cancelled: true }`（不带 anchor，文档里已写明 anchor 是成功/克隆路径的字段）。

## 3. 门读数（本 lane 亲自跑）

| 门 | 命令 | 读数 |
|---|---|---|
| 新测试 | `node test/fork-anchor.mjs` | `FORK-ANCHOR: OK（26 条断言）`，exit 0 |
| 新测试自测 | `node test/fork-anchor.mjs --selftest` | 真实实现 26 条全绿；4 组坏样本各自红，exit 0 |
| 契约产物 | `node protocol/bin/gen.mjs --check` | 5 项全 OK / `PASS（sha256 7e57272c5e61…）`，exit 0 |
| 契约门 | `node scripts/check-protocol.mjs --root .. --strict` | `PASS（FAIL=0 WARN=1）`（WARN 是既有的 `/v1/admin` 前缀白名单），错误码契约 105 / 服务端 105，exit 0 |
| 快速门 | `bash scripts/gate.sh --fast` | `PASS（mode=fast FAIL=0 SKIP=0）`，含 `plugin-contract-check` PASS ⇒ **无环境红** |
| 不回归 | `node test/web-ui.mjs` | `WEB-UI: OK`，exit 0（该文件是 L-Z 在改的，我没碰） |
| 不回归 | `node test/web-render.mjs` | `[web-render] PASS`，exit 0（同上，L-Z 在改） |

`gate.sh --fast` 里没有登记 `test/fork-anchor.mjs`（`scripts/*` 禁止改，见 §4），所以新测试只能靠本轮手工跑；
把新测试接进 gate 的脚本改动留给父会话/后续 lane。

## 4. 三组阴对（坏样本）实测红证据

`node test/fork-anchor.mjs --selftest` 原始输出（节选，`src/` 复制到 tmp 打补丁后逐份 import）：

```
[selftest] 真实实现 26 条断言全绿（坏样本才有意义）
[selftest] OK 无 entryId 优先（entryId 分支死掉 ⇒ 退回 userIndex/lastUser） → 红（7 条失败：entryId=u2 → 201 且 anchor=entryId / entryId 原值透传给 pi 的 fork）
[selftest] OK 越界不再 400（把静默兜底塞回 userIndex 分支） → 红（5 条失败：userIndex=99（只有 3 条 user）→ 400 fork_anchor_unresolved（不是 201） / 越界 userIndex 被拒（而不是静默落到 lastUser）（坏样本自证：红））
[selftest] OK anchor 恒为 lastUser（客户端分辨不出实际用了哪种锚点） → 红（4 条失败：entryId=u2 → 201 且 anchor=entryId / 用了 entryId 锚点（不是退回 userIndex/lastUser）（坏样本自证：红））
[selftest] OK userIndexFor 提到「历史完整」守卫之前（窗口内假下标又回来了） → 红（2 条失败：F4b 锚点顺序 = entryId → 历史完整守卫 → userIndexFor（坏样本自证：红） / F4e 发的锚点是 entryId（`{ entryId: ... }`），不是只发 userIndex）
```

坏样本手法（`SERVER_MUTANTS` / `WEB_MUTANTS`）：
1. `const hasEntryId = false;`（entryId 分支死掉）；
2. 把 `400 fork_anchor_unresolved` 换回「静默兜底成最后一条 user」；
3. `anchor = "entryId"` / `anchor = "userIndex"` 都改成 `"lastUser"`；
4. （F4）把 `userIndexFor(anchored)` 挪到 `historyRaw.length < historyTotal` 守卫之前，并删掉 entryId 优先行（文本坏样本，直接喂 mutate 后的 `web/actions.js` 文本，不跑浏览器）。

## 5. 与安卓侧（L-FA）的口径对齐点

- 锚点优先级一致：`entryId` > `userIndex` > 无锚（仅兼容旧调用）。
- `userIndex` 可信条件：hub 侧用 `state.historyRaw.length >= state.historyTotal`；安卓侧用 `!st.historyTruncated`
  （PLAN §1.2），两边都表达「已载入 = 全量」。
- 不可定位时**客户端显式拒绝**（不发锚）：web 文案「历史未完整加载，无法定位分叉点（请先向上翻到对话开头）」，
  安卓文案请与 L-FA 对齐（建议同义：「历史未完整加载，无法定位分叉点」）。
- 服务端响应 `anchor: "entryId" | "userIndex" | "lastUser"`（clone 为 `"clone"`）：客户端可以据此提示/自检，
  不需要解析别的字段。
- 错误码 `fork_anchor_unresolved`（400）：安卓侧失败提示可直接按该 code 分支，文案不要写成「服务端错误」，
  而是「分叉点已失效，请刷新历史后重试」。

## 6. 遗留风险 / 待确认

1. **契约多了一条 errors[]（`fork_anchor_unresolved`）**：任务书只让改 fork summary 文案，但
   `scripts/check-protocol.mjs` 的口径是「源码出错误码、契约没有 = FAIL」，而任务又明确要求
   `throw new HttpError(400, ..., "fork_anchor_unresolved")`。因此按「源码有、契约必须声明」的既有规则补了
   `protocol/endpoints.json` 的 `errors[]` + `docs/PROTOCOL.md` 错误码表（`protocolVersion` 未变，纯增量）。
   若父会话要求「契约只动 summary」，需要另找口径（否则该门必红）。
2. **安卓生成物变了**：`ProtocolGenerated.kt` / `protocol-fixtures.json` / `protocol.lock.json` 由
   `gen.mjs --write` 重写（只是契约 sha + `ERROR_CODES` 多一条）。这是生成物，不是手写安卓代码；
   但 L-FA 的 diff 也在同一仓未提交工作区，提交时要分清哪些是本 lane 的（生成物 3 个 + lock）。
3. **`.pi/plans/fork-anchor-r1/L-F.md` 之外没有写 `progress.md`**（本任务未要求）。
4. **`fork_anchor_unresolved` 之外的两条边界**：`entryId` 给了但 pi 侧不认（跨会话/已压缩的陈旧 id）仍由 pi 的
   `fork` 命令自己报错（此处不预校验，避免 hub 复制 pi 的 entryId 语义）；`cancelled` 早退路径不带 `anchor`。
5. **web 端未在真机/浏览器点过**：F4 是源码断言，实际 `forkSession` 的 toast 与请求体只经单测（`web-ui.mjs`
   仍绿）；真机取证按 PLAN 属于验收 lane，不在本轮。

## 7. verdict

- F1（entryId 优先、原值透传、不碰 `get_fork_messages`）：**通过**（断言 + 坏样本自证红）。
- F2（越界/非整数 `userIndex` → `400 fork_anchor_unresolved`，不再 200）：**通过**。
- F3（旧调用仍可用 + `anchor` 如实标记 + clone）：**通过**。
- F4（web 不发假下标；`userIndexFor` 在完整历史守卫之后）：**通过**（含文本坏样本）。
- F6（文档 + 契约文案）：**通过**，`gen --check` / `check-protocol --strict` 全绿。
- 门：`test/fork-anchor.mjs`、`--selftest`、`gen --check`、`check-protocol --strict`、`gate.sh --fast`、
  `test/web-ui.mjs`、`test/web-render.mjs` 全 0，**无环境红、无他 lane 中红**。

**VERDICT: L-F 完成（PASS），仅剩 §6.1 的契约增量需父会话知情。**

## 附：复现命令

```bash
cd /home/xuqianhui/pi-hub-suite/pi-hub
node test/fork-anchor.mjs && node test/fork-anchor.mjs --selftest
node protocol/bin/gen.mjs --check
node scripts/check-protocol.mjs --root .. --strict
bash scripts/gate.sh --fast
node test/web-ui.mjs && node test/web-render.mjs
# 旧 userIndexFor 的数值复现（改前 web 实际发出的 body）
node -e 'function u(s,i){let x=-1;for(const it of s.items){if(it===i)return x;if(it.role==="user")x+=1}return x};
const all=[];for(let k=1;k<=8;k++){all.push({role:"user",entryId:"u"+k});all.push({role:"assistant",entryId:"a"+k})}
const s={items:all.slice(10)};console.log(u(s,s.items[1]),u(s,s.items[0]))'   # 0 -1
```
