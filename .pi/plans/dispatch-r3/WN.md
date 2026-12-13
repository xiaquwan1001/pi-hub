# WN：「web 新建会话有时候按一次没反应，必须按两次」

日期：2026-12-13 · lane WN（**只取证，不改产品代码**）
用户原话：**「web端的新建会话按钮有时候按一次没反应，必须按两次。检查一下」**

产物：
- 新探针 `pi-hub/test/web-new-session.mjs`（node 可跑；静态 12 条 + 真浏览器 15 条；`--selftest` / `--expect-fixed`）
- 本报告。**没有改任何产品源码**（`git status` 只有 `?? test/web-new-session.mjs` 是本 lane 的）。

## 0. 一句话结论

四条假设**三条成立**，其中两条能独立复现用户那句「按一次没反应、按两次才行」，一条只造成「按了反而干了别的事」：

| # | 假设 | 结论 | 关键读数（探针实测） |
|---|---|---|---|
| H1 | `creatingSession` 静默吞点击 | **成立** | 在飞窗口内点 2 次：`POST /v1/sessions` 只发 **1** 次（`[3915]ms`）；第 2 击前后 **10 个 UI 字段逐一同值**（无 toast / 无 `#new-error` / 按钮不禁用 / 无 aria-busy）；首击→界面切换 **≈720ms**（第 2 击落在 +309ms） |
| H2 | 抽屉/分组 ＋ 的监听是每渲染重建 | **成立（最可能的真凶）** | 机制：down→up 之间换节点 ⇒ click **0** 次（不换节点 ⇒ 1 次）；真抽屉：pointerdown 后一次 `renderDrawer()` ⇒ `group-new` 收到 click **0**、`document` 收到 click **0**（事件根本没派发）、`posts=0`；`user_message` 事件 ⇒ **+406ms** 后整抽屉重建 |
| H3 | 遮罩/弹层吃第一击 | **成立，但只在特定宽度** | 抽屉开着时 ＋ 的位置：**430px → 命中 `#scrim`**，第 1 击 `posts=0`（只关抽屉）、第 2 击 `posts=1` = 「必须按两次」；**393px（用户那台华为 ELS-AN00 的 CSS 宽度）→ 命中 `#btn-sort-workspaces`**，两击都 `posts=0`（点 ＋ 反而切了工作区排序） |
| H4 | 建好后 `openSession` 被并发/世代守卫丢掉 | **不成立** | 建好后 `state.sessionId` / 标题 / 抽屉全跟着走（`openSession` 入口**同步**写 `state.sessionId`，没有异步等待点可丢）。**残留**：只有 peek 段有 `state.sessionId === id` 守卫，history 段没有（见 §5） |

补充读数（不是用户报的那句，但同源）：**两次点击都落在在飞窗口之外 ⇒ 建出两个会话**（`posts=2`，时刻 `[4645, 5348]ms`）——「多按一下就多一个会话」。

## 1. H1：`creatingSession` 静默吞点击 —— 成立

代码事实（已核实）：

- 唯一实现 `web/actions.js#createSessionIn`（`creatingSession` 模块级在飞开关，`actions.js:173`），
  `actions.js:181` 是 `throw new Error("上一个新建请求还在进行，请稍候")`。
- ＋ 直达入口 `web/actions.js#newSessionIn`，`actions.js:207` 是 **`if (creatingSession) return;`** —— 无 toast、无 `#new-error`、不 disable 任何按钮、不设 `aria-busy`。

实测（`--selftest` 里这一条会翻红，见 §6）：

```
首击  t=+0ms     POST /v1/sessions 发出（桩延迟 700ms）
      t=+150ms   快照：posts=1、title="pi hub"（没变）、#new-error.hidden=true、#btn-new.disabled=false  ← 整段请求期零反馈
第 2 击 t=+309ms  POST 计数仍是 1（被 creatingSession 拦下）
      t=+449ms   快照：10 个 UI 字段与第 2 击前**逐一同值** ⇒ 用户看不到任何反应
      t=+720ms   state.sessionId/标题才换到新会话（这才是用户第一次看到反应）
```

两个后果，正好拼出用户那句话：

1. **首击有 ≈0.7–2s 完全无反馈的空窗**（真实环境 = `GET /v1/workspace` RTT + `POST /v1/sessions` RTT + 服务端扫盘，手机/蜂窝网络下常见 0.5–2s）；
2. 用户在这段时间里再点一次 → **被静默吞掉**；若他再多等半秒再点 → **建出两个会话**（实测 `posts=2`）。

最小修法（`web/actions.js`，约 10 行 + 4 行 CSS；**不在本 lane 文件域**，请派给 owned lane）：

- `actions.js:207` 这行 **保留**（防连点建两个会话的初衷不能动），在它**之前**给「在飞」上可见状态、在 `finally` 里收回：

```js
// actions.js:207 附近
  if (creatingSession) return;            // 防连点：不重复 POST（原样保留）
  setCreateBusy(true);                     // 立刻可见：＋ 进 pending 态（disabled + aria-busy + spinner）
  try {
    const session = await createSessionIn(target);
    ...
  } finally {
    setCreateBusy(false);
  }
```

  `setCreateBusy(on)`：`#btn-new` / `#btn-rail-new` 设 `disabled` + `aria-busy`，并给 `<body>` 挂 `creating-session`
  （CSS 让当前 DOM 里的 `.group-new` 也变灰：`body.creating-session .group-new { opacity:.55 }`）。
- 为什么不动 `creatingSession`：它仍然在第一次点击时立刻置真、`finally` 里置假，**同一个开关、同一处守卫**；
  改变的只是「用户在等的时候看得见」。第 2 击落在 disabled 按钮上不派发 click（浏览器语义），
  观感从「按了没反应」变成「按钮灰着，正在建」。
- 不推荐用 toast（`net.toast`）当反馈：3.2s 一闪就没，反而变成噪声；pending 态是安卓端的既有口径。

## 2. H2：分组 ＋ 的监听每渲染重建 —— 成立（最可能的真凶）

代码事实：

- `web/drawer.js:309` `renderDrawer()` 第一件事 `const list = $("session-list"); list.textContent = "";` ——
  **整棵列表节点全换**，然后每组重画、每行重新 `addEventListener`（分组 ＋ 在 `drawer.js:392-399`，
  会话行 `drawer.js:492`，行内 ⋮ `drawer.js:487`，「显示全部」`drawer.js:502`）。
- `renderDrawer()` 的调用点里，凡是「用户刚点下去时可能落地」的都在列表上：
  `loadSessions()` 末尾（`sessions.js:134`，`openDrawer()` 必调一次 `loadSessions`）、
  `session_added` SSE（`app.js:169`）、`noteCurrentRead()` 的 **400ms 定时器**（`sessions.js:243`，由每条
  `user_message` 触发，`app.js:28`）。

真浏览器读数（无头 Firefox + BiDi trusted pointer events）：

| 探针 | 读数 |
|---|---|
| 机制隔离（自造按钮，down→up 之间不换节点） | click **1** 次 |
| 机制隔离（down→up 之间把节点换成克隆） | click **0** 次 |
| 真抽屉 `.group-new`：pointerdown → 一次 `renderDrawer()` → pointerup | `.group-new` 收到 click **0**，`document` 收到 click **0**（**click 事件根本没派发**，不是派给了祖先），`posts=0`；节点同一性 `sameNode=false` |
| 对照：静态 `#btn-new`：pointerdown → 一次 `renderDrawer()` → pointerup | click 照常到达，`posts=1`（顶栏 ＋ 不在重建范围里） |
| 现实世界的重建窗口 | `handleEvent({type:"user_message"})` → **+406ms** 触发 `renderDrawer()`（`sessions.js#noteCurrentRead` 的 400ms 定时器） |

也就是说：**会话在跑的时候，每来一条用户消息就有一个约 400ms 宽、活按钮不可点的窗口**；
刚打开抽屉的那一瞬（`openDrawer()` → `loadSessions()` → `renderDrawer()`，手机上扫盘 100–500ms）
也有同样的窗口。「有时候」= 手指落在这两个窗口里。

最小修法（事件委托，3 处小改；**不改 `creatingSession` 语义**）：

1. `web/drawer.js:392-399`：分组 ＋ 去掉每行监听，改成挂稳定标识
   `add.dataset.cwd = group.cwd;`（与隔壁 `.group-more` 的 `more.dataset.cwd`，`drawer.js:405` 同款）。
2. `web/sessions.js#bindSessions`（`sessions.js:487` 那一段，只绑一次）新增委托：

```js
$("session-list").addEventListener("click", (event) => {
  const add = event.target.closest(".group-new");
  if (!add) return;
  event.stopPropagation();
  newSessionIn(add.dataset.cwd);
});
```

3. 同源问题一起收（否则「点会话没反应」还会回来）：`drawer.js:492` 的会话行、`drawer.js:487` 的 ⋮、
   `drawer.js:502` 的「显示全部」也应改成 `#session-list` 上的委托（`closest(".session-item")` /
   `closest(".session-more")` / `closest(".show-all")` + `data-id` / `data-cwd`）。

为什么这样改不破坏防连点：委托只改「谁听 click」，一次真实点击仍然只派发一次 click、只调一次
`newSessionIn`，`creatingSession` 的窗口与守卫一字未动；换来的只是「节点被重建也不会吞掉这一次点击」。

## 3. H3：遮罩/弹层吃第一击 —— 成立，但只在特定宽度

代码事实：`.scrim`（`web/style.css:2147`，`inset:0`，`z-index:35`）在**窄屏**（<900px）抽屉打开时铺满整屏；
`.drawer` 是 `z-index:40`（`style.css:1582`）；`#app`/`.screen` 是 `position:fixed` 无 `z-index`（`style.css:55`）
⇒ 顶层栏整棵在遮罩之下。宽屏（≥900px）`.scrim{display:none !important}`（`style.css:2305`），不受影响。
点遮罩 = `closeDrawer()`（`web/dialogs.js:541`）。

真浏览器读数（抽屉打开后，点 `#btn-new` 的屏幕位置）：

| 视口宽度 | `elementFromPoint` | 第 1 击 | 第 2 击 | 用户感受 |
|---|---|---|---|---|
| **430px** | `#scrim`（`z=scrim:35`，链 `scrim>btn-new>topbar>app`） | `posts=0`，抽屉被关 | `posts=1`，建会话 | **「按一次没反应，按两次才行」** ✔ |
| **393px**（用户那台 ELS-AN00） | `#btn-sort-workspaces`（`z=drawer:40`，链 `btn-sort-workspaces>drawer-head>drawer>scrim`） | `posts=0`，抽屉不关 | `posts=0` | 点 ＋ 实际**切换了工作区排序**（列表重排，容易看不见）——按几次都不会建会话 |

几何真源：`.drawer` 宽 `min(86vw, 360px)`，顶栏 ＋ 中心在 `W-69px`。`W < 418.6` 时抽屉按 86vw 走，＋ 一定在抽屉底下；
`W ≥ 418.6` 时抽屉封顶 360，`W > 429` 时 ＋ 中心才露到遮罩上。所以两个分支都是「点 ＋ 不建会话」，
只是失效方式不同（吃进抽屉 / 只关抽屉）。

最小修法（**不是本该修的 bug 判据**，是消除「看得见却点不到」的诱饵；1 行；`web/dialogs.js`，不在本 lane 文件域）：

- `web/dialogs.js#applyTopbarChrome`（`dialogs.js:492` 附近）已有「折叠态 rail 接管 ⇒ 顶栏 ＋/⋯ 让位」的口径，
  把条件扩成「窄屏且抽屉真的开着」也隐藏：

```js
const railOnly = isWideScreen() ? state.sidebarCollapsed : !$("drawer").hidden;
```

  `showDrawer()` / `closeDrawer()` 里已有 `applySidebarCollapsed()`/`aria-expanded` 的同类调用，补一次 `applyTopbarChrome()`；
  窄屏抽屉开着时用户本来就有抽屉内的 ＋ 与「新建会话（指定工作区）」入口。
- 不做这条也行（点遮罩关抽屉是标准交互），但至少要接受：`430px+` 的手机上那一格永远是「第一次白按」，
  `393px` 的手机上那一格会把排序切掉。

## 4. H4：建好后 `openSession` 被世代守卫丢掉 —— 不成立

- `web/sessions.js#openSession`（`sessions.js:318`）**第一行就同步写 `state.sessionId = id`**，随后
  标题、抽屉、草稿、`store(STORE_KEYS.session)` 全同步落；没有任何「世代号」能把它丢掉。
  `web/stream.js` 的 epoch 只管 SSE 游标（`stream.js:98-112`），不参与会话切换裁决。
- 实测：建好后 `state.sessionId=00000004-…`、标题已换（`"00000004"` 或晚到的会话名 `"created"`）、`drawer.hidden=true`。
- 唯一带守卫的是 peek 段落：`sessions.js:413` `if (state.sessionId === id && state.claimedFor !== id) applyPeek(peek);` —— 那是**故意**的（切走了就别把只读结论盖回来）。

## 5. 残留风险（不在本 bug 范围，别当成已修）

1. `openSession` 的 **history 段没有** `state.sessionId === id` 守卫：`await api(historyPageQuery(id))` 回来后直接
   `state.items = historyToItems(...)` + `renderMessages()`（`sessions.js:396-401`）。切会话很快时，A 的晚到历史会盖到
   B 的界面上（与 H4 相反方向的同类问题）。判据已写进探针静态断言（现状=通过，即「不对称仍在」）。
2. `web/actions.js` 的 **表单提交入口**（`createSessionIn` 的 throw）与 ＋ 直达（静默 return）对同一个开关的
   反馈不一致 —— H1 的修法里建议一并收成同一份 pending UI。
3. 同一 H2 机制也影响会话行点击、行内 ⋮、「显示全部」（见 §2 第 3 点）。

## 6. 新测试 `test/web-new-session.mjs`

```
node test/web-new-session.mjs                  # 默认：判据绿（REPRO 行 = 缺陷复现成立）
node test/web-new-session.mjs --selftest        # 阴性控制：注入「修好版」⇒ 必红
node test/web-new-session.mjs --expect-fixed    # 修好之后跑这个（今天必红）
```

夹具：临时 `PI_HUB_CONFIG_DIR` / `PI_HUB_UPLOAD_DIR` / `PI_CODING_AGENT_SESSION_DIR` + 随机端口（`createHubServer`，
不碰生产 6768、用完即关）；现造 4 份会话 jsonl（2 个 cwd）当抽屉分组与「建出来的会话」；`POST /v1/sessions`
用页面内 fetch 桩（可调延迟 + 固定返回**真实存在**的会话 id），所以**不 spawn pi**、其余读路径全是真的。
浏览器 = 无头 Firefox + BiDi（`script.evaluate` + `input.performActions` 真鼠标 + `browsingContext.setViewport`）；
缺 Firefox ⇒ 静态断言照跑、浏览器部分 `SKIP 77`（不假绿）。

读数（本机实测，三次运行一致）：

| 命令 | 退出码 | 输出 |
|---|---|---|
| `node test/web-new-session.mjs` | **0** | 27 行判据（21 PASS + 6 REPRO），REPRO = H1 静默 / H2 机制 / H2 真抽屉 / H2 400ms 窗口 / H3 430px / 静态 H1 静默；收尾 `WEB-NEW-SESSION: OK（缺陷复现成立；REPRO 行即读数）` |
| `node test/web-new-session.mjs --selftest` | **0**（控制成立） | `FAIL [静态] H1 在飞时的第二次点击被静默丢弃 — 已不是静默 return`；`PASS [H1] … — UI 变了：errorHidden: true → false；errorText: "" → "上一个新建请求还在进行，请稍候"`；`WEB-NEW-SESSION SELFTEST: RED ✓（1 条判据在注入修复后翻红 ⇒ 断言不恒绿）` |
| `node test/web-new-session.mjs --expect-fixed` | **1** | `FAIL [H1] 在飞时第二次点击被静默丢弃 … 第 2 击前后 10 个 UI 字段逐一同值`（= 还没修，符合预期） |

阴性控制方向说明（**与任务书的字面方向相反，理由在此**）：任务书要求「把静默吞点击改回原样 ⇒ 必红」。
树里**现在就是**静默原样，往回改是空操作、红不了（无判别力）。所以 `--selftest` 往**修好版**注入
（`if (creatingSession) { #new-error 显示"上一个新建请求还在进行" ; return; }`），
同一套判据必须翻红 —— 这等价地证明了「断言能随行为翻面、不恒绿」。等 H1 修好后，
`--expect-fixed` 就是现成的回归门，`--selftest` 也能按任务书的字面方向（改回静默）来做。

不是门的原因：缺陷仍在树里（默认模式是「复现成立」），所以**没有**把它接进 `scripts/gate.sh`；
接线的 lane 需要在 `scripts/gate.sh` 的 webui/decouple 名单里加 `test/web-new-session.mjs --expect-fixed`，
同时把 `pi-hub/.pi/plans/hub-gaps/gate.sh` 的 lane 白名单（A3 越界检查）里补上这个文件，否则 A3 会判「白名单外改动」。

只跑不改的两个既有门（本 lane 的旁证：我的新增没碰它们）：

- `node test/check-syntax.mjs` → `check-syntax: 151/151 files ok`（exit 0）
- `node test/web-ui.mjs` → `WEB-UI: OK`（exit 0）

## 7. 用户怎么最稳地复现（给验收/回归用）

按「最稳 → 较稳」排：

1. **分组 ＋（H2，最稳）**：手机或桌面打开抽屉 → 点「⟳ 刷新会话列表」**然后立刻**点某个分组右侧的 ＋
   （刷新的 `loadSessions` 落地会重建整个列表）。第一次必丢，第二次正常。会话在跑时更稳：
   让任意一端发一条消息（触发 400ms 定时器重建），在 0–400ms 内点分组 ＋。
2. **顶栏 ＋ 连点（H1）**：手机上点右上 ＋，**1 秒内**再点一次 —— 第二次被静默吞掉；若等到界面切换后再点，
   会多建一个会话（抽屉里出现两条同名新会话）。
3. **遮罩（H3）**：视口 ≥ 430 CSS px 时先打开抽屉，再点顶栏 ＋ 的位置 —— 第一次只关抽屉；
   ≤412 px（含用户那台 ELS-AN00）时同一位置命中 `#btn-sort-workspaces`，点 ＋ 会悄悄切换工作区排序。

## 8. 变更清单

- 新增：`pi-hub/test/web-new-session.mjs`（探针；27 条判据 + 3 种模式）
- 新增：`pi-hub/.pi/plans/dispatch-r3/WN.md`（本文件）
- 未改：`web/**`、`src/**`（验证：`cd pi-hub && git status --porcelain` 只有 `?? test/web-new-session.mjs` 属本 lane；
  `web/app.js`、`web/index.html`、`web/style.css`、`test/web-ui.mjs` 的 M 来自别的 lane）
- 未 commit / 未 push；未动生产 hub（临时 config/端口，pid 由探针自管）。
