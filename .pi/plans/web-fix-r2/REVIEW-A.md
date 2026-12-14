# REVIEW-A — 复核 `fc49c70`（web-fix-r2 三条 lane：L-CSS / L-MD / L-REWIND）

> 复核者：reviewer 子代理（只读；变异全部在 `/tmp/mut-*` 副本，源码零改动）。
> 隔离：`git -C pi-hub worktree add /tmp/r2a-review fc49c70`（复核后 `worktree remove --force`）。
> 依据：`.pi/plans/web-fix-r2/RESEARCH.md` §1–§6 + `L-CSS.md` / `L-MD.md` / `L-REWIND.md`。
> 未改任何仓内文件（本报告是唯一新增，untracked）。

## 0 verdict

| lane | verdict | 依据 |
|---|---|---|
| L-CSS | **OK with notes** | 四个用户项各有静态守卫且 4 组变异全红；≤520px 回退把强度档问题留在手机档（P2）；几何判据仍只在 lane 探针里（P2） |
| L-MD | **OK** | 纯函数 L1 真承接；2 组变异全红；代码 span 内 `\|`→`|` 是非严格 GFM 的自认取舍（文档已写，方向合理） |
| L-REWIND | **OK with notes** | 点击只 arm / 发送才 fork / 新会话发编辑后文本 / 失败回填，W1–W7 74 条 + 2 组变异全红；「发送时正在流式」这一分支无落点（P2） |

## 1 同门重跑（worktree `/tmp/r2a-review`，HEAD=fc49c70）

| 门 | 退出码 | 计数 |
|---|---|---|
| `node test/web-css-fix.mjs` | 0 | 31 PASS / 0 FAIL |
| `node test/markdown.mjs` | 0 | 25 PASS |
| `node test/markdown.mjs --selftest` | 0 | 25 PASS + 2 阴对均「→ 红 2 条」 |
| `node test/web-rewind.mjs` | 0 | 74 PASS（W1=10 W2=9 W3=7 W4=6 W5=6 W6=6 W7=9） |
| `node test/web-rewind.mjs --selftest` | 0 | 2 阴对 PASS（点击即 fork ⇒ W1 红 5 条；去会话校验 ⇒ W4 红 2 条） |
| `node test/web-ui.mjs` | 0 | 602 PASS / 0 FAIL（`--selftest` 未跑，见 §6） |
| `node scripts/build-web.mjs --check` | **1（干净工作树）→ 0（build 后）** | `web/dist/` 被 `.gitignore` 掉、不在 commit 里 ⇒ 纯净 checkout 必报 40 处 missing；`node scripts/build-web.mjs` 后 `--check` = OK。**主工作区**（已有 dist）`--check` 直接 **exit 0** |
| 追加（非任务书内）：`node test/web-render.mjs`（真 Firefox，需先 `ln -s` 主仓 `node_modules` 进 worktree） | **0** | 首屏 + 场景 A/B/F + 新 H/H-LIVE 全 PASS，`window.__errs` 空 ⇒ CSS `:has()` 空壳规则没有把过程组 / 附件渲染打坏 |
| 追加：`node test/web-modules.mjs` / `test/check-syntax.mjs` | 0 / 0 | 无孤儿模块（无 import 环）；155/155 语法 ok |

`test/web-css-fix.mjs` **已入 commit**（`fc49c70 --stat` 有 `test/web-css-fix.mjs | 148 +`），L-CSS 报告里写的「`?? test/web-css-fix.mjs` 未 commit」是它当时的现场，父会话已收进来。

## 2 变异表（8 组，全部在 `/tmp/mut-*` 副本上做，均已复原）

| # | lane | 注入（改回旧形状） | 门 | 结果 | 关键读数 |
|---|---|---|---|---|---|
| M1 | L-CSS | 删掉空壳 `display:none` 规则 | web-css-fix | **红 2** | `FAIL P1 空壳隐藏规则存在` / `FAIL P1 三个守卫各自在位` |
| M2 | L-CSS | `.select` 退回 `flex:0 1 auto;min-width:0` + 模型档下限归 0 | web-css-fix | **红 2** | `FAIL P2 .select 有下限` / `FAIL P2 模型档 90px` |
| M3 | L-CSS | `#btn-refresh` 搬回 `.drawer-head`（HTML + 选择器前缀同退） | web-css-fix | **红 4** | 同排 / 不在抽屉头 / 前缀清零 / spinning+reduced-motion 四条各红 |
| M4 | L-CSS | `.attach-cards` 退回 `column` | web-css-fix | **红 2** | 横排判据 + 旧形状清零 |
| M5 | L-MD | `splitRowCells` 去行内代码保护（`if (ch === "\|")`） | markdown | **红 2** | `th=2 td=[2]`→`td=[3]`、`x|y` 列数 3 |
| M6 | L-MD | 停用 `normalizeCells` | markdown | **红 2** | `th=2 td=[3]`、`th=3 td=[1]` |
| M7 | L-REWIND | `rewindTo` 末尾加 `await forkSession({item})`（点击即 fork） | web-rewind | **红 6** | `W1 点 rewind 不发任何 POST /fork — fork=1`、`W1 全程没有任何请求`（另有 W3/W4/W5 连带） |
| M8 | L-REWIND | 去掉 `planRewindSend` 会话校验 + `syncPendingRewind` 丢弃 | web-rewind | **红 3** | `W4 切会话后 pending 被丢弃`、`W4 普通发送仍然发到当前会话`、`pure planRewindSend 别的会话 ⇒ sendOnly+dropped` |

结论：三条 lane 的判据对「退回旧实现」都**真的会红**，不是同义反复。M8 说明「切会话」这条分支的两处校验（`planRewindSend` 与 `syncPendingRewind`）**都是承重的**，不是冗余。

## 3 语义审读

### 3.1 L-REWIND（逐条对 RESEARCH §5.2）

| 要看 | 结论 | 证据 |
|---|---|---|
| pending 是否真在「编辑后发送」才分叉 | ✅ | `dialogs.js#rewindTo` 只 `planRewind`→`armPendingRewind`→回填 `#prompt`→`saveDraft`→`autosize/focus`，**无任何请求**；fork 只在 `composer.js#send` 里 `await applyRewindBeforeSend()`（`ensureSession()` 之前）；M7 反向证明 |
| fork 后用**新** sessionId 发提示 | ✅ | `forkSession` 返回 `nextId` → `openSession(nextId)` 改 `state.sessionId` → `ensureSession()` 回新 id；W2 断言 `POST /v1/sessions/new-1/prompt` |
| 发的文本是编辑后那份 | ✅ | `send()` 开头 `const text = input.value.trim()` 早就捕获；fork 里 `input.value = data.text` 的原文回填随后被 `input.value=""` 清掉，body 用 `finalText`（编辑稿）。W2 `text === edited` |
| fork 失败不切会话、保留文本/pending | ✅ | `applyRewindBeforeSend` 失败分支不 `clearPendingRewind`、不发 `POST /prompt`、`showError` 横幅；`forkSession` 的 3 条失败路径全部 `return null`（含 `data.cancelled`）；W3 全绿且「服务端恢复后重试成功」 |
| 切会话分支 | ✅ | `switchDraft → syncPendingRewind`（内存丢弃、存储镜像保留）+ 发送前 `planRewindSend` 二次校验（**绝不跨会话 fork**） |
| 点两次 | ✅ | 同锚点 `planRewind.kind="cancel"`（toggle），不同锚点覆盖；W5 |
| 流式中 | ⚠️ **arm 侧有落点，send 侧没有** | arm 侧：`planRewind` 的 `streaming` ⇒ `drop` + `toast(REWIND_BUSY_HINT)`；但 `planRewindSend({pending,sessionId})` **没有 streaming 入参**，`send()` 也无 `state.streaming` 守卫 ⇒ 见 P2-1 |
| 刷新 | ✅ | `pihub.pendingRewind.<id>` 镜像（JSON 含 droppedCount/droppedTurns），`switchDraft` 读回并重画 chip；W7 |
| `REWIND_BUSY_HINT` 一字未改 | ✅ | 新常量 `"正在生成，先停止或等这一轮结束再回滚"` 与 `fc49c70^:web/dialogs.js:88` 的 `toast(...)` 字符串逐字相同 |
| 服务端零改动 | ✅ | `fc49c70 --stat` 无 `src/**` / `protocol/**`；`forkSession` 只改返回值 |

### 3.2 L-CSS

- **264px 侧栏下搜索框仍 ≥240**（我独立算）：`--sidebar:264px`、`* { box-sizing: border-box }`（`style.css:33`）、`.drawer-head{padding:10px; gap:8px}`、`.drawer-head input{flex:1;min-width:0}`，且 `⟳` 已搬出 `.drawer-head`（`index.html` 实读：`.drawer-head` 里只剩 `<input id="session-search">`）⇒ 输入框 = 264−20 = **244 ≥ 240** ✅（lane 探针实测 243，差 1 = 抽屉右边框）。
- **≤520px 回退**（`style.css:1783-1794`：`.select`/`.select:has(#model-select)` 回到 `flex:0 1 auto;min-width:0`，`textarea` 回 `min-width:0`）⇒ 手机竖屏（390–430px 是常态档）**强度档照旧被压成 `∨`**（lane 表实测 520 档 23px），与用户「一眼看得见强度」矛盾；方向是「不回归 + 不压 G1/D4」，可接受但必须记账（P2-2）。
- 空壳规则与真实 DOM 结构一致（我核了 `messages.js#buildItemEl` / `appendItemEl`）：user 项 `.bubble` 直挂 `.msg`（守卫 2 保护）、assistant 项 `.msg-blocks`+`.meta`、`.msg` 是 `#messages` 的**直接子节点**（`box.append(el)`）⇒ `.messages > .msg` 前缀成立，不是空转选择器。残留：assistant 项若 `.msg-blocks` 里留着 `hidden` 的空 `.bubble`（例如只有一个空 text 块、且没被 `placeTurnProcess` 收进组）仍会吃一个 12px gap —— 这是 lane 报告 §8.4 已自认的保守方向。
- 越界：`web/{messages,process-group,timeline}.js` 的 diff **全部是 L-SA 的 scroll-anchor 接线**（`beginAnchorBatch` / `beginAnchorWrite` / `compensateFold` / `bindReadAnchor` + 注释重排），没有一处 CSS 或 rewind 内容；`web/style.css` / `web/index.html` 的 diff 也只含四项 + 表格 CSS 守卫。

### 3.3 L-MD

- `splitRowCells`（`markdown.js:35-62`）按反引号奇偶跟踪代码 span，边界正确；`normalizeCells`（`71-80`）「多则并回最后一格 `" | "`、少则补空」与 GFM「行内代码不切分 + 行宽对齐表头」一致；`head.length` 作为唯一列数真源。
- 「代码 span 内 `\|` 被转成 `|`」：严格 GFM 确实是「代码 span 里反斜杠不转义」（会显示 `x\|y`），本实现选「更干净」的方向。**报告 §6.1 的说法正确**，属自认取舍；改动成本是 `splitRowCells` 里 `\\|` 分支加 `!inCode` + 改一条用例期望。**可接受**（P2 不必开单）。
- 边角（未开单）：行内单个不闭合反引号会让该行剩余部分被当成代码 ⇒ 不切分，再被 `normalizeCells` 补齐；退化输入，无现实回归。

## 4 P0 / P1 / P2

- **P0：0**
- **P1：0**
- **P2-1（L-REWIND，发送时正在流式没有落点）**：`web/rewind-pending.js#planRewindSend` 只接 `{pending, sessionId}`、`web/composer.js#send` 在 `applyRewindBeforeSend()` 前不看 `state.streaming`。可复现路径：arm pending（此时 `state.streaming=false`）→ 另一端/另一设备对同一会话发问 ⇒ SSE 置 `state.streaming=true` → 本端点发送 ⇒ `forkSession` + `openSession` **在流式进行中切会话**。RESEARCH §5.2 把这条列为需要落点的分支，L-REWIND 报告 §2 声称由 `planRewind` 的 arm 守卫覆盖，但那只挡「点击」，不挡「发送」。最小修法：`send()` 里 `if (state.streaming && rewindAction==="forkThenSend") { toast(REWIND_BUSY_HINT); return; }`，或在 `planRewindSend` 加入参 `streaming` 返回 `blocked`，并补一条 W6b。证据：`rewind-pending.js:113-118`、`composer.js:412`（流式只在 fork 之后才被读到）。
- **P2-2（L-CSS，≤520px 回退把强度档问题留在手机档）**：`web/style.css:1783-1794`。520 档实测强度档 23px（lane 表），即用户报项在手机竖屏未修。取舍理由（D4 棘轮 `promptMinWidth 60`、不许横溢、发送键在视口内 + 两排方案压 G1）成立且已落注释，故只报 P2；真解在两排布局与第 7 项（跳转条浮起释 80px）同批做。
- **P2-3（L-CSS，四项几何判据只在仓外探针里）**：`test/web-css-fix.mjs` 全部是静态规则断言（31 条），`test/web-render.mjs` 的 `blankTall` 用 `h <= 4` 跳过 0 高空壳、只量元素高度不量兄弟间距 ⇒ **360→12px / 29→72px / Δtop 42→0 / sameLine 这四组几何读数在仓内没有任何门**；探针脚本在 `/tmp/pi-css-probe`（不入库）。现状「规则在位」能防回退，但「规则无效」不会被抓（例如将来给 `.msg` 套一层包装节点 ⇒ 静态门全绿、空白回来）。建议父会话整合时把这四条几何断言并进 `test/web-render.mjs`（真 Firefox 已经跑得动，见 §1）。
- **P2-4（门程序）**：`web/dist/` 被 gitignore ⇒ 纯净 checkout 上 `node scripts/build-web.mjs --check` **必然 exit 1（40 处 missing）**，只有 build 过或主工作区才 0。不是 commit 缺陷，但「版本化验收」里写 `--check` 时必须注明「先 build / 在主工作区跑」。

## 5 用户四个 UI 项 —— 可机检判据承接

| 用户项 | 仓内判据 | 力度 |
|---|---|---|
| ① 过程组后空白 | `test/web-css-fix.mjs` P1（规则 + 三个 `:not` 守卫 + `.messages` gap 仍 12px）；`test/web-render.mjs` 场景 A 证明组渲染没被打坏 | **静态**（几何缺门，P2-3） |
| ② 强度档/模型文字被遮挡 | `test/web-css-fix.mjs` P2（`flex:0 0 auto` + `min-width:56px` + 模型档 90px + 窄档回退在位） | **静态**（≤520 无下限，P2-2） |
| ④ 侧栏 300→264 + ⟳ 并入排序行 | `test/web-css-fix.mjs` P4 共 9 条（HTML 区间归属 / 全页唯一 / id 与 aria-label 未改 / 前缀清零 / spinning + reduced-motion / `--sidebar:264px` 且无 300px 残留 / `.app` 仍随变量重排）；`test/web-ui.mjs` 2 条同步改钉 | **静态**（我另用盒模型算式独立复核 244 ≥ 240 ✅） |
| ⑥ 附件横排 | `test/web-css-fix.mjs` P6（row + wrap + width:100% + 卡 `flex:none` + aspect-ratio）；`web-render` 场景 F 真 DOM 2 卡 + 真图加载 | **静态 + 少量真 DOM** |
| ③ 表格（生成侧） | `test/markdown.mjs` L1 6 组列数用例 + L2 两条（`--selftest` 2 组阴对） | **真承接**（纯函数行为级） |
| ⑤ 回滚写时生效 | `test/web-rewind.mjs` 74 条行为级（真 `dialogs`/`composer`/`sessions`/`actions` 模块 + 打桩 DOM/网络/存储） | **真承接**（行为级 + 2 阴对） |

## 6 诚实 SKIP / 限制

1. **没做真 DOM 重量**：四项 CSS 的几何读数（360→12、29→72、Δtop 42→0、sameLine、抽屉 263/263）我**没有独立复测**（lane 探针 `/tmp/pi-css-probe` 未入库、已不存在）。我做的替代取证：① 通读 `messages.js#buildItemEl/appendItemEl` 确认选择器形状成立；② 自己按盒模型算出搜索框 244px；③ 跑 `test/web-render.mjs`（真 Firefox）确认 CSS 改动没破坏首屏/A/B/F/H。
2. **`web-render.mjs` 需 `node_modules`**：干净 worktree 缺 `pi-mailbox` 依赖（`ERR_MODULE_NOT_FOUND`），我临时把主仓 `node_modules` 软链进 `/tmp/r2a-review` 才跑通；不改仓。`worktree remove` 会连带删掉那个软链，**不会**动主仓 `node_modules`。
3. **没跑 `test/web-ui.mjs --selftest`**（任务书未列；它的阴对 needle 已被本 commit 按 L-CSS §7 的建议修好，但我只做静态核对，没实跑）。
4. **没做真机/真浏览器交互取证**：`#rewind-chip` 的真实视觉（内联样式）、抽屉 264px 下的会话行标题省略号、附件横排在真实会话长列表里的换行，都只有 lane 探针读数，我未复现。
5. 运行环境：Node v24.22.0，本机 Firefox 159（`/usr/bin/firefox`）。
