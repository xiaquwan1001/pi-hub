# L-FLOAT-FOLD 复核（reviewer，产出方之外）

- 复核对象：`pi-hub` commit `bd5ef83`（web-fix-r2 波 B）；隔离 worktree `/tmp/lff-review`（`git worktree add /tmp/lff-review bd5ef83`，`node_modules` 软链，`node scripts/build-web.mjs` 重生 dist）。
- 口径：`.pi/plans/web-fix-r2/PLAN.md`（P7/P7b、§2 判据、§3 文件域）、`RESEARCH.md` §7/§7b。
- 结论：**OK with notes**（P0=0 / P1=1 / P2=6）。用户两诉求的核心行为都钉住了；剩 1 条 P1 是上沿胶囊永久压住首条正文，1 条 P2 是覆盖缺口（`openSession` 清表无测试）。

> 关于 `gate.sh`：`ROOT=$(cd "$SELF_DIR/../../.." && pwd)` 取的是**主仓**路径，在 worktree 里直接 `bash <主仓>/.pi/plans/web-fix-r2/gate.sh --lane lff` 跑的是主仓代码，**不是 worktree**。本复核因此按任务书 fallback：在 worktree 里逐条跑全部门。

## 1. 同门重跑（worktree 独立重跑，不转抄）

| 门 | 结果 | 备注 |
|---|---|---|
| `node test/web-model.mjs` | PASS | OK |
| `node test/web-model.mjs --selftest` | PASS | OK |
| `node test/web-ui.mjs` | PASS | OK |
| `node test/web-ui.mjs --selftest` | PASS | OK |
| `node test/web-modules.mjs` | PASS | `timeline.js=800`、`messages.js=800` |
| `node scripts/build-web.mjs --check` | OK | 40 files |
| `node test/web-css-fix.mjs` | PASS | OK |
| `node test/web-rewind.mjs` | PASS | OK |
| `node test/markdown.mjs` | PASS | OK |
| `node test/fold-memory.mjs` | PASS | 20 条 |
| `node test/web-render.mjs` | PASS | 62 条（A–I + G-ROLL） |
| `node test/web-render.mjs --selftest` | PASS（rc=0） | 全部阴对红、复原绿；H-LIVE/I 阴对均跑满 |
| `node scripts/check-ui-intents.mjs --root /home/xuqianhui/pi-hub-suite` | PASS（表 6 行，FAIL=0 SKIP=0） | 见下方 INTENT.md 位置说明 |

SKIP：无（本机 Firefox 可用；未有环境前提缺失）。

## 2. 自造变异（改 worktree 源码 → build-web → 跑门 → 记录红几条 → `git checkout -- web` 复原）

| # | 变异 | 门 | 红条数 | 命中的判据 |
|---|---|---|---|---|
| M1 | `.jump-row` `position:static` + `height:auto`（真悬浮→占位横条） | web-render | **14** | 场景 C R1 几何 / C 行零高 / G1 / D2a / D3′① / D3′④ / D4×2 + H（消息区变矮导致锚点读数变） |
| M2 | `.jump-row` `pointer-events:auto` | web-render | **3** | 场景 C R3′ 前置 / G D3′② / D4 |
| M3 | 去掉 `#messages` 三条 `padding-bottom`（基线+760+900） | web-render | **2** | G D3′③ / D4 |
| M4 | `.jump-row` `position:fixed` | web-render | **2** | G D3′① / D4 |
| M5 | `recallFold` 恒返回 `null` | web-render | **2** | I2/I3、I4 |
| M6 | toggle 路径删掉 `rememberFold(...)` | web-render | **2** | I2/I3、I4 |
| M7 | `resolveFoldOpen` 改 auto 优先 | web-render | **1** | I4 |
| M8 | **`sessions.js#openSession` 删掉 `clearFoldMemory()`** | web-render | **0（PASS）** | ⚠️ **无门咬住**（P2-3） |
| M9 | `positionJumpRow` 上条 `top` 错位（+8→+400） | web-render | **3** | C R1 几何 / G D2a / D4 |

每条变异后 `git checkout -- web` 复原并重建 dist，末次 `web-render --selftest` 与 `web-render` 均回绿。

## 3. 真 DOM 读数抽验（自己跑出来的，与报告核对）

- 1400×900：`ratio=0.852`（正文 767/900），`chromeSum=16.8`（只 `peek-note`），`topbar=49`，`行高=[0,0]`、`flowΔ=0`、`pos=[absolute,absolute]`、`ptr=[none,none]`、`胶囊ptr=[auto,auto,auto]`、`paddingBottom=48`、`胶囊高=28`、`可达余量=55.8`（末行底 724.2 ≤ 胶囊顶 780−4）。
- 420×800：`ratio=0.835`，`chromeSum=16.8`，`topbar=48`，`可达余量=55.8`，`scrollWidth=420=clientWidth`。
- 场景 C：`oldestTopGap=8`、`latestBottomGap=8.2`（与报告一致）；场景 I：组 key `grp:i-u0:0 → grp:i-u0:0`，`open=true`，label 回放「过程 · 思考 + 3 个工具」，6 个子块 `opens` map 逐项一致；I4 收起后重建 `grp:i-u0:0 open=false`、live 组 `grp:i-u0:1 open=true`。**读数与产出方报告一致。**

## 4. 语义审读

### 4a) 场景 G 视口 1280×800 → 1400×900 与 G1=0.852
- **不算改判据迁就实现**：PLAN P7-ratchet 写「G1 ≥0.85（现 0.791）」，而 0.791 只出现在 RESEARCH §7.0/§7.4 的 **1400×900** 读数里（1280×800 的改前基线是 0.765）；RESEARCH §7.4 也明确「1400×900 与 420×800 各一次」。所以 1400×900 与冻结口径同源。
- **但余量很薄**：0.852 距 0.85 只有 0.002（≈2px）。原因是 `#peek-note` 搬进 `footer.composer` 流内行后在只读会话夹具里多占 16.8px + gap 8 ≈ 24.8px（预期「≈0.88」被吃掉 0.028）。任何 1–2px 的 composer/topbar/peek 行改动都会让 G1 假红。另：若保留旧的 1280×800，实测约 0.834 < 0.85 会红。
- 窄屏 420：PLAN P7-ratchet 只冻「窄屏无横溢不变」，未给窄屏比例阈值；实现把棘轮 0.75 上调到 0.80，实测 0.835 有 0.035 余量，属**收紧**，可接受。

### 4b) `positionJumpRow` 与 `.jump-row` 定位可靠性
- `.jump-row` absolute 的定位祖先是 `#app`（`.screen { position: fixed; inset: 0 }`），即内容列（宽屏 `left: var(--sidebar)`）；`positionJumpRow` 用 `appRect` 算 `top`（消息区顶+8）/`bottom`（`app.bottom - footer.top + 8`），与 CSS 包含块一致，**本身是对的**。
- 触发源：`ResizeObserver` 观测 `#messages` 与 `.composer` + `window resize`。flex column 下任何上方元素（顶栏/横幅）长高都会改 `#messages` 高度从而触发 observer；composer 长高同时改两者。登录页隐藏→显示时尺寸 0→非 0 也会触发。**可靠性够**。唯一小缺口：若某天 `#messages` 顶变化但高度不变（例如上方新增元素同时下方收缩等价），不会被观测；当前布局没有这种元素。`bindJumpRow` 在 `app.js` 隐藏时首跑一次会写入 0，但显示时 ResizeObserver 会补跑。
- `z-index:11` 与遮挡：**有一处真实冲突**（见 P2-2）：`.scroll-progress` z-index 12、右缘 18px 命中区，盖住「↓ 最新」胶囊最右 6px。
- **上沿永久遮挡**（见 P1-1）：上条胶囊底 = 消息区顶+36，而 `#messages` padding-top 只有 20（宽）/16/12（窄）⇒ scrollTop=0 时首条 `.msg` 顶（69 / 60）在胶囊底（85）上方，被压 16px（宽）/25px（窄）。

### 4c) 折叠记忆键
- 过程组键 `grp:<turnKey>:<ordinal>`：历史轮 `turnKey` = user 的 `entryId`，重建后稳定（场景 I 实测 `grp:i-u0:0` 不变）；子块键 `<owner>:t:<index>` / `tool:<callId>`，不以下标当唯一键（`fold-memory.mjs` 有「同下标不撞键」断言）。
- 跨会话：`sessions.js#openSession:344` 调 `clearFoldMemory()`（在任何 `openSession` 调用点之前）；新建/分叉/切会话都走 `openSession`。但**没有任何测试钉住这条接线**（M8 变异全绿，P2-3）。
- `foldedAll` 优先级：`resolveFoldOpen` 在 `foldedAll=true` 时走 `foldOpenFor → false`，记忆不顶开（`fold-memory.mjs` 有断言）；记忆优先于 auto（M7 证明 I4 会咬）。
- **键稳定性缺口**（P2-4）：live user 项无 `entryId`/`key`（`app.js:40`、`echo.js:34`），`turnOf` 退回 `idx:${start}`（`process-group.js:111`）。`loadOlderHistory` prepend 会平移 `state.items` 下标 ⇒ 正在流式的 live 轮过程组键会变，用户手动收起的 live 组记忆 miss 后会被 auto=streaming 重新撑开。场景 I 的 live 组挂在历史 user 轮（有 entryId）下，测不到这条。

### 4d) 既有断言是否被削弱 / 阴对是否咬对
- 逐条核对 `git show bd5ef83 -- test/` 的删除行：每条旧断言都有新形状承接（PLAN §7.3 表格一一对应）——`#peek-note` 在 `#jump-row` → 改钉「在 composer、不在 jump-row」；`.jump*` 禁 absolute → 改钉「禁 fixed + row absolute 零高」；D3 零重叠 → D3′①②③④（更严）；D2 对胶囊量；G2 96→24、G1 0.75→0.85（收紧）；窄屏 0.75→0.8（收紧）。没有静默删覆盖。
- 场景 C 原「I-1 与过程组组头不相交」按 R3′ 允许重叠而改钉行零高/不吃事件，D3′ 四守卫在 G 承接；属 PLAN 允许的替换。
- 阴对命中都是**预期的判据**（M1–M9 表 + selftest 日志）：如 M4 只红 D3′①/D4、M7 只红 I4（I2/I3 仍绿），不是「红在别处」。
- `web-ui.mjs` 里顺手把两条 L-SA 已过期的 scroll 断言（`top < prev - 2` / `state.pinned = pinned`）改钉 `followGateTransition`；覆盖未减（同时钉了调用形态与旧写法不存在），属修既有红灯（TODO 0s 已登记），**不算削弱**，但与本 lane 主题无关（备注）。

### 4e) 越界核查
- `bd5ef83` 13 个文件全部落在任务书给出的域内：`web/{index.html,style.css,timeline.js,messages.js,process-group.js,jump-row.js,fold-memory.js}`、`test/{fold-memory,web-css-fix,web-render,web-ui}.mjs`、`.pi/plans/web-fix-r2/L-FLOAT-FOLD.md`。**不含** `web/scroll-anchor.js`、CLI、服务端、安卓。
- `web/sessions.js`：PLAN §3 的清单漏列，但 PLAN §1 P7b 接线 3 明确要求改它，任务书也列为允许 ⇒ 不算越界（建议把 §3 补上 `sessions.js`）。
- `INTENT.md`：位于**套件根仓** `.pi/plans/client-intent-r1/INTENT.md`（不在 pi-hub 仓），R3′/I-1/I-2 已按要求更新，但提交在套件仓的 `76964a7`，不在 `bd5ef83` 里（产出方报告写「已改」属实，只是提交位置不同，备注）。

## 5. 分级

### P0
- 无。

### P1
- **P1-1 上沿胶囊在 scrollTop=0 时永久压住首条消息顶部**（`web/style.css:905,2689,2767` + `web/jump-row.js:47`）。
  - 证据（真 DOM，本复核亲跑）：1400×900 下 D2a 实测 `下沿=[85,85]`、`messagesTop=49`、`scrollTop=0`、首条 `.msg` 顶=`69` ⇒ 重叠 **16px**；420×800 下首条 `.msg` 顶=`60`、胶囊底=`85` ⇒ 重叠 **25px**。只要 `#history-more`（`historyHasMore` 即有更早历史时长期在场）或 `#btn-jump-oldest` 可见，这 16/25px 就**滚不掉**（scrollTop 不能为负），违反 P7 / R3′「不永久压住内容、正文可达」；D3′③ 只量了底沿可达性。
  - 最小修法：把三处 `.messages` 的 `padding-top` 提到 ≥ 36px（胶囊顶 8 + 高 28；padding 在滚动容器内、不改 `clientHeight`/G1 ratio）；并在 D3′③ 加一条「scrollTop=0 时首条 `.msg` 顶 ≥ 胶囊底 + 4」（阴性控制：改回 padding-top 12/20 必红）。

### P2
- **P2-1（同上 P1-1 附）** 顶部可达性缺判据（与 P1-1 同修）。
- **P2-2 「↓ 最新」胶囊最右 6px 被 `.scroll-progress` 命中区盖住**（`web/style.css:1511 z-index:11` vs `:1557 z-index:12`；`jump-row.js` 下条 `style.bottom`）。几何实测（420×800）：`barRect=[402,420,48,716]`、`pillRect=[343,408,680,708]` ⇒ 重叠 x∈[402,408] 6px、y 全高；`.scroll-progress` 无 `pointer-events:none` 且 `pointerdown` 会 `progressSeek`（timeline.js:488-506，`progressHitTest` 命中 18px 内）。点胶囊右缘最右 6px 会被进度条接管而不是回底。最小修：`.jump-row { z-index: 13 }` 或把 `.jump-row`/胶囊右 padding 加到 ≥18px。
- **P2-3 折叠记忆「切会话清表」接线无测试**：删掉 `sessions.js:344 clearFoldMemory()`（M8）全部门仍绿；`fold-memory.mjs` 只测函数本身。若将来有人删这行，旧会话记忆可能经 `grp:L1:2:0` / 共享 `tool:<callId>` 串到新会话，没有门会报警。最小修：`test/web-ui.mjs` 加静态断言（`openSession` 函数体含 `clearFoldMemory()`，并配 selftest 变异）。
- **P2-4 live 轮过程组键用 `idx:${start}` 不稳**（`web/process-group.js:111` + `web/app.js:40` / `web/echo.js:34` 的 live user 项无 `entryId`/`key`）：`loadOlderHistory` prepend 后下标平移 ⇒ 键变 ⇒ 用户手动收起的流式组记忆 miss、被 auto 重新撑开。最小修：给 live user 项创建时打稳定 `key`（如 `ts:${ts}` 或客户端 uuid），或 `turnOf` 退回用 `head?.ts` 再退 `idx`。
- **P2-5 G1 余量只有 0.002**（767/900=0.852 vs ≥0.85）：`#peek-note` 进 composer 流内行吃掉 16.8+8px。棘轮本身没错（且 1400×900 与 RESEARCH 同源），但任何 2px 级的正常 CSS 调整就会假红；若想稳住，可考虑把 peek-note 行做成 height 0/绝对定位（受 R3′ 同样四守卫）或明确接受薄余量。
- **P2-6 显隐不是 opacity/visibility 过渡**：PLAN §1 P7 写「改用 opacity/visibility 过渡」，实现仍用 `hidden`（display:none）切换，只加了未使用的 `transition: opacity 0.16s ease`（`.jump`）。判据 P7-d 接受 hidden，功能等价；记录为口径偏差。
- 备注（非缺陷）：`web-ui.mjs` 修了两条与 L-SA 相关的过期 scroll 断言；`INTENT.md` 提交在套件仓 `76964a7` 而非 `bd5ef83`；PLAN §3 漏列 `web/sessions.js`。

## 6. 用户两诉求是否钉住

1. **「↑ 最早 / ↓ 最新」真悬浮、不挤占正文**：✅ 钉住——两条行容器 `height=0`、`flowΔ=0`、`pointer-events:none`、`absolute`（禁 fixed）；宽屏正文比 0.791→0.852，chromeSum 80→16.8；`#peek-note` 已搬出浮层。⚠️ 缺口：上沿胶囊仍会在顶部压住首条正文 16/25px（P1-1），胶囊右缘 6px 点击被进度条抢（P2-2）。
2. **折叠展开态在 `jumpToOldest` / `loadOlderHistory` 重建后不丢**：✅ 钉住——场景 I 走真实 `#btn-jump-oldest → jumpToOldest → renderHistoryPreservingLive` 整屏重建，组 open/组头文案/思考+工具子块 open map 逐项回放；记忆优先于 auto、foldedAll 最高；M5/M6/M7 三个阴对分别只红 I2/I3、I2/I3、I4。⚠️ 缺口：live 轮键在 prepend 后可能变（P2-4）、切会话清表无测试（P2-3）。

## 7. 诚实 SKIP

无。所有 13 项门在 worktree 逐条实跑；`web-render --selftest` 完整跑完（rc=0），Firefox 可用，无驱动失败跳过。
