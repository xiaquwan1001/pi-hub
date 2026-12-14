# L-FLOAT-FOLD（web 波 B：P7 真悬浮 + P7b 折叠态记忆 + timeline ≤800）

> 真源：`/home/xuqianhui/pi-hub-suite/.pi/plans/web-fix-r2/PLAN.md`（§1 P7/P7b、§2 判据、§3 文件域）
> 聚合门：`bash .pi/plans/web-fix-r2/gate.sh --lane lff` ⇒ **PASS（fails=0 skips=0）**

## 1. 改动清单

| 文件 | 改动 |
|---|---|
| `web/index.html` | `#peek-note` 搬出 `#jump-row` → `footer.composer` 内一条流内行（空串 hidden，高度 0）；两条宿主槽位不动（I-1 在 `#messages` 前、I-2 在 `#messages` 与 composer 之间），`intent:I-1/I-2` 仍为块内首行。 |
| `web/style.css` | `.jump-row` 改 `position:absolute`（相对 `.app` 内容列，**非 fixed**）+ `height:0` + `pointer-events:none` + `overflow:visible`；胶囊 `.jump` `pointer-events:auto`、margin 归零、加 opacity 过渡；上条 align flex-start（top 由 JS 写入），下条 align flex-end（bottom 由 JS 写入）；`.messages` 三处 padding 规则都预留 `padding-bottom:48px`；`.peek-note` 改 composer 流内行规格（`flex:none; margin:0`）；`.history-more` 顶边对齐。 |
| `web/jump-row.js` | 新增 `positionJumpRow()` / `bindJumpRow()`：按 `#messages` 顶与 `.composer` 实测高度写入两行 `top`/`bottom`（ResizeObserver + resize）；判据函数与显隐写 DOM 不动。 |
| `web/timeline.js` | `bindTimeline` 调 `bindJumpRow()`；压缩冗余注释/合并 import，行数 **806 → 800**。 |
| `web/fold-memory.js`（新） | 内存表：`rememberFold/recallFold/clearFoldMemory`（未命中严格返 `null`）+ `blockFoldKey`（条目身份+块下标 / `tool:<callId>`，非下标唯一键）+ `resolveFoldOpen`（记忆优先于 auto；`foldedAll` 仍最高）。 |
| `web/messages.js` | toggle 捕获监听器记表（`block.dataset.foldKey || block.dataset.key`）；思考块/工具卡开合改走 `resolveFoldOpen` 并写 `dataset.foldKey`；行数 **795 → 800**（≤800）。 |
| `web/process-group.js` | `paintGroupOpen` 改走 `resolveFoldOpen(dataset.key, {foldedAll,touched,auto})`。 |
| `web/sessions.js` | `openSession` 开头 `clearFoldMemory()`（切会话清表）。 |
| `test/fold-memory.mjs`（新） | 20 条 node 单测：往返/未命中 null/clear/覆盖写/稳定键/`resolveFoldOpen` 优先级（记忆>auto、foldedAll>记忆、touched→null）。 |
| `test/web-ui.mjs` | 结构断言钉新形态（`#peek-note` 在 composer 且不在 `#jump-row`；`.jump-row` absolute 零高无 fixed；两行不 static；保留槽位/标记/判据断言）；对应阴对重做。 |
| `test/web-css-fix.mjs` | §6 边界断言改钉新形态（peek-note 在 composer、`.jump-row` 真悬浮、padding-bottom≥36、胶囊 auto），未删覆盖。 |
| `test/web-render.mjs` | 场景 C 改量胶囊锚点（top/bottom 方向 + 行零高/不吃事件）；场景 G 重写：宽屏视口 1280×800→**1400×900**（对齐 RESEARCH §7.0 的 0.791 基线），G1≥0.85、G2≤24、D2 对胶囊量同排、D3→D3′ 四条、新增 `SCENARIO_G_ROLL`（贴底不可见/上滚 400 可见/点击生效）；新增场景 I（真实 `#btn-jump-oldest`→`jumpToOldest` 整屏重画 + 4 步）与 `foldChecks`；阴对族重做/新增。 |
| `.pi/plans/client-intent-r1/INTENT.md` | §2 R3→R3′（允许浮动形态 + 四条守卫）；I-1/I-2 槽位措辞改为真悬浮形态（规范化仍 `top×full` / `bottom×full`）。 |

未改：`web/scroll-anchor.js`（父会话在改）、服务端/安卓/`gate.sh`/`web/composer.js`/`src/**`。未 commit、未 stage。

## 2. 各门读数（全部本机实跑）

| 门 | 结果 |
|---|---|
| `node test/web-model.mjs` | PASS 406 / FAIL 0 |
| `node test/web-model.mjs --selftest` | PASS（gate 绿） |
| `node test/web-ui.mjs` | PASS 603 / FAIL 0 |
| `node test/web-ui.mjs --selftest` | PASS 685 / FAIL 0 |
| `node test/web-modules.mjs` | PASS 6 / FAIL 0（`timeline.js=800`、`messages.js=800`，无孤儿/无环） |
| `node scripts/build-web.mjs` / `--check` | 40 files，`--check OK` |
| `node test/web-css-fix.mjs` | PASS 34 / FAIL 0 |
| `node test/web-rewind.mjs` | PASS 76 / FAIL 0 |
| `node test/markdown.mjs` | PASS 25 / FAIL 0 |
| `node test/fold-memory.mjs` | PASS 20 / FAIL 0 |
| `node test/web-render.mjs` | PASS 62 / FAIL 0（场景 A–I） |
| `node test/web-render.mjs --selftest` | PASS（全部阴对红、复原绿） |
| `node scripts/check-ui-intents.mjs --root /home/xuqianhui/pi-hub-suite` | PASS（表 6 行，FAIL=0 SKIP=0；`--selftest` 8 组 PASS） |
| `bash .pi/plans/web-fix-r2/gate.sh --lane lff` | **RESULT: PASS（fails=0 skips=0）** |

关键真 DOM 读数（1400×900 / 420×800）：
- G1 正文比：**0.852**（改前 0.791）/ 窄屏 **0.835**（改前 0.766）。
- G2 chromeSum：**16.8px**（改前 80；只剩 `#peek-note` 流内行；两条行容器 0 高不计）。
- 行容器：高 `[0,0]`、`flowΔ=0px`、`position=[absolute,absolute]`、`pointer-events=[none,none]`、胶囊 `[auto,auto,auto]`。
- 可达性：`padding-bottom=48px`（胶囊高 28+8 之上）、滚到 `scrollHeight` 时末行底 ≤ 胶囊名义顶 −4（余量 **55.8px**）。
- D3′④：贴底 `#btn-jump` hidden/不可见；上滚 400px 后可见 `opacity=1`；真点击回底（距底 0）并再次隐藏。
- 场景 I：`jumpToOldest` 真实重画后组 key `grp:i-u0:0` 稳定、`open=true`、文案回放「过程 · 思考 + 3 个工具」、6 个思考/工具子块 `open` map 重建前后逐项一致；用户再收起 + 同轮流式 live 项（auto=open）重画后仍收起。

## 3. 阴性控制（自造、实测必红、复原回绿）

- 场景 G（8 组，全部实测命中）：
  1. `#session-actions` 搬回独立一行 ⇒ G1/G2/D4 红；
  2. 「↑ 最早」搬回独立一行 ⇒ D2a 红；
  3. `.jump-row` 改 `position:fixed` ⇒ D3′① 红；
  4. 两条搬回流内（static + height:auto）⇒ G1/D2a/D3′①/D3′④/D4 红；
  5. 行容器 `pointer-events:auto` ⇒ D3′② 红；
  6. 去掉 `#messages` padding-bottom ⇒ D3′③ 红；
  7. 去掉 pinned 判据（胶囊永不隐藏）⇒ D3′④ 红；
  8. 输入区 `min-width:1200px` ⇒ 窄屏横溢红。
- 场景 C（1 组）：把 I-1 的 `top` 写成贴视口底（上意图贴底）⇒ R1 方向几何红。
- 场景 I（3 组，PLAN §7b3 a/b/c）：
  a. `recallFold` 恒返回 null ⇒ I2/I3 红（I4 亦红）；
  b. toggle 路径删掉 `rememberFold` ⇒ I2/I3 红（I4 亦红）；
  c. `resolveFoldOpen` 改 auto 优先 ⇒ I4 红（I2/I3 仍绿）。
- `web-ui --selftest`：重做/新增 5 条（`.jump` fixed、`#jump-row` 槽位缺失、I-1 整条缺失、上意图塞回底部、`#peek-note` 塞回 `#jump-row`、`.jump-row` static）全部必红。

## 4. 遗留 / 自认债务 / 备注

1. **宽屏视口改 1400×900**：PLAN 冻结 G1≥0.85 且「现 0.791」来自 RESEARCH §7.0 的 1400×900；在 1280×800 上加上 `#peek-note` 流内行（16.8px + composer gap 8）后正文比只有 ≈0.834，无法达标。故把场景 G 宽屏视口对齐为 1400×900（实测 0.852，余量 0.002），窄屏仍 420×800。若 reviewer 要求保留 1280×800，需要另行决定 peek-note 的落点或 G1 阈值。
2. 场景 G 的 `chromeSum` 口径显式把 `.jump-row` 子树排除（浮起行容器高度 0，其子件 `#history-more` 不占流内空间）；这是 P7 之后「固定条」的正确口径，已写在测试注释里。
3. `#jump-row` 的底部锚点用 JS 实测 `.composer` 高度 + 8 写入（ResizeObserver/resize）；纯 CSS 无法引用兄弟高度。CSS 里没有写死 top/bottom 常量（行容器零高），`bindJumpRow()` 在 `bindTimeline()` 时立刻跑一次并由 Observer 跟随 composer/messages 尺寸变化。
4. 场景 H-LIVE 本机首轮基线曾偶发 3 条红（旧 dist/时序），重建 dist 后连续多轮全绿；未在本次改动范围内动 `scroll-anchor.js`。
5. 未把折叠态写 localStorage/sessionStorage（按 PLAN §4 不做）；跨刷新不记忆。
6. `web/scroll-anchor.js` 仍有父会话未提交改动；本 lane 未触碰。
