# S1 / W1 独立复核（dispatch-r11 波 1，reviewer）

> 仓：`pi-hub`（master，改动未提交）。所有读数由本轮自己跑，worker 报告里的数字只当线索。
> 只读复核：未改产品代码最终形态；所有变异在 `/tmp/r11rev/*.bak` 备份后复原并用 `sha256sum -c` 校验回原值。

## 0. 结论

**verdict = PASS（无 P0/P1；3 条 P2 报告项）**。S1 的 `?cwd=` 与 W1 的 finally 复位+重画都实现了 PLAN §2 冻结契约，
阴性控制（自带 3 条 + 本轮独立 3 条 + W1 独立 2 条）全部按预期变红。

## 1. 越界核查

`git -C pi-hub status --short`（复核前后两次读数相同，说明我未留下改动）：

```
 M docs/PROTOCOL.md          (仅 sessions 行，1 行)
 M protocol/endpoints.json   (仅 sessions-list.summary，1 行；结构/clients/status 未动)
 M src/server.mjs            (+38/-…)
 M test/web-ui.mjs           (+98，含放宽 1 条)
 M web/protocol.generated.js (仅契约 sha256 注释行)
 M web/protocol.lock.json    (仅 contractSha256)
 M web/sessions.js           (13 行)
?? .pi/plans/dispatch-r11/   (S1.md / W1.md / 另 PLAN/RESEARCH/gate.sh 由父会话)
?? test/session-cwd-page.mjs
```

**越界清单：空**。CHANGELOG / package.json / docs/PROTOCOL-COMPAT.md / app/build.gradle.kts 均未被改（父会话尚未起版本段）。

## 2. 门（本轮独立读数）

| 命令 | 退出码 | 读数 |
|---|---|---|
| `node test/session-cwd-page.mjs` | 0 | `SESSION-CWD-PAGE: OK（34 条断言）`（34 PASS / 0 FAIL） |
| `node test/session-cwd-page.mjs --selftest` | 0 | 真实实现 34 条全绿 + 3 类坏样本各自红：子串 19 红 / 挪到 before 之后 17 红 / 去尾斜杠归一化 16 红 |
| `node test/session-paging.mjs` | 0 | `SESSION-PAGING: OK` |
| `node test/web-ui.mjs` | 0 | `WEB-UI: OK`（含 4 条 `R11-W1` 新断言全 PASS） |
| `node test/web-ui.mjs --selftest` | 0 | `WEB-UI: OK` + 3 条 `PASS SELFTEST 旧形状必红：R11-W1 …` |
| `node test/web-modules.mjs` | 0 | `WEB-MODULES: OK` |
| `node scripts/build-web.mjs --check` | 0 | `web-build --check: OK (web/dist)` |
| `node test/web-render.mjs` | 0 | `[web-render] PASS`（场景 A/B） |
| `node test/protocol.mjs` | 0 | `ALL PASS` |
| `node protocol/bin/gen.mjs --check` | 0 | 三件产物 + 两份 lock 同步，`sha256 8c53722cd9c0…` |
| `node scripts/check-protocol.mjs --root … --strict` | 0 | 契约 76 / 路由 76 / web 36 / android 48；`PASS（FAIL=0 WARN=1）` |
| `bash scripts/gate.sh --fast` | 0 | `PASS（mode=fast FAIL=0 SKIP=0）`，22 步全 PASS |
| `bash .pi/plans/dispatch-r11/gate.sh --lane s1` | 0 | 3 步全 PASS，`fails=0 skips=0` |
| `bash .pi/plans/dispatch-r11/gate.sh --lane w1` | 0 | 5 步全 PASS，`fails=0 skips=0` |

注：`gate.sh` 在**套件根** `.pi/plans/dispatch-r11/`，任务书给的 `pi-hub/.pi/plans/...` 路径会 127（我在套件根跑的）。
另跑旁证：`node test/session-empty.mjs` = OK、`node test/sessions-query.mjs` = OK。

## 3. 本轮独立变异（自带 3+3 之外，全部独立构造）

每例：备份 → 改一处 → 跑目标测试 → 复原 → `sha256sum -c` 校验回原值。

| # | 变异 | 必红断言原文 | 结果 |
|---|---|---|---|
| a | `src/server.mjs`：`normalizeWorkspacePath(r.cwd) === cwd` → `String(r.cwd ?? "").includes(cwd)`（我的子串版，与自带版不同） | `FAIL cwd=/w 只回该组 8 条（含 `/w/` 与 `/w//.` 两条写法不同的） — got=…n=11`、`FAIL cwd=/w → total=8（组内数，不是全局 13）且 truncated=false — total=11 truncated=false`、`FAIL cwd 口径不能退化成 q 的子串命中 … cwd.total=11 q.total=11`（共 19 红） | 红 ✅ |
| b | `src/server.mjs`：`scoped` 过滤挪到 `before` 之后（`keptPre → kept`） | `FAIL cwd=/w → total=8（组内数，不是全局 13）且 truncated=false — total=13 truncated=true`、`FAIL 组内翻页时 total 恒为 8（不随游标变小） — 13,13,13`、`FAIL total 不随游标收缩（不是「剩余条数」）（坏样本自证：红）`（共 17 红） | 红 ✅ total 用例红 |
| c | `src/workspaces.mjs`：保留尾斜杠（`if (absolute) return raw.endsWith("/") ? \`/${joined}/\` : \`/${joined}\`;`，我的版本，与自带 `return raw` 不同） | `FAIL cwd="/w/"（尾斜杠）与 /w 同组同 total — status=200 total=1`、`FAIL cwd="/w 只回该组 8 条… n=7`（共 16 红） | 红 ✅ |
| d | `web/sessions.js`：`finally` 只复位、删掉 `renderDrawer()` | `FAIL R11-W1 复位与重画同在 finally（成功与失败两条路径都执行）：sessionsLoadingOlder = false 之后有 renderDrawer() — 复位之后没有 renderDrawer()` | 红 ✅ |
| e | `web/sessions.js`：`finally` 里把 `renderDrawer()` 挪到复位**之前**（旧顺序） | 同上一条同一断言红（`— 复位之后没有 renderDrawer()`） | 红 ✅ |
| f | `src/server.mjs`：`scoped` 的 else 分支换成 `unique`（专攻 web-ui 放宽后的那条既有断言） | **web-ui 仍 OK（未红）**；`session-cwd-page` 红 2 条；`session-empty` 红 4 条（含 `FAIL hide_empty=1：total 与列表同一口径（2 而非 5） — total=5`） | 见 P2-2 |

复原校验：`src/server.mjs bc797c67…`、`src/workspaces.mjs e61e58c7…`、`web/sessions.js 218c7442…`、`test/web-ui.mjs 23b9413b…` 全部 `OK`，`git status --short` 与复核前逐行相同。

## 4. 语义审

### S1（`src/server.mjs:879-891 normalizeSessionCwd`、`:906 mergedSessions`、`:968-982`）

- **不带 cwd 时逐字一致（不是读 diff 推断，做了差分）**：用 `git archive HEAD src package.json` 起了一份 HEAD 版服务端，
  与当前实现对**同一份 7 条夹具**跑 11 种查询（`""`、`?limit=2`、`?hide_empty=1`、`?hide_empty=1&limit=2`、`?q=/w`、
  `?q=Q%201`、`?q=`、`?before=…`、`?hide_empty=1&q=a&limit=1`、`?cwd=`、`?cwd=%20%20`）逐字段比对：**11/11 SAME**。
  机理也对得上：`cwd=""` ⇒ `scoped === matched`（`server.mjs:971`），`total: scoped.length` 与旧 `total: matched.length` 同值。
- **叠加顺序**：代码 `visible(:963) → matched(q)(:969) → scoped(cwd)(:971) → kept(before)(:973) → slice(:975)`，
  与 PLAN §2 冻结的 `dedupe → hide_empty → q → cwd → before → slice` 一致；测试第 8/9 段（`hide_empty` 7 条、`q=alpha` 1 条、
  `cwd=/other&q=alpha` 0 条）实测吻合。
- **默认参数向后兼容**：`cwd = ""` 默认值 ⇒ 另一处旧调用 `mergedSessions(registry)`（`server.mjs:1280`，血缘行兜底）行为不变。
- **空/纯空白不抛 400**：`?cwd=`、`?cwd=%20%20` 与不带 `snap()` 逐字段相等（测试第 4 段 + 上面差分表两行）。
- **`q` 位置未动**：`matchesSessionQuery` 那行原样（`server.mjs:969`），web-ui 旧断言仍能钉住。

### W1（`web/sessions.js:108-152`）

- **失败路径真的覆盖了**：`finally { if (older) { state.sessionsLoadingOlder = false; renderDrawer(); } }`（`:140-149`）
  对 `api()` 抛错同样执行（`btn-load-older` 的 `.catch(toast)` 在 `:511`，在 `loadSessions` 返回之后，不吞 finally）。
- **没有双重 renderDrawer / 没有新增抖动**：每次调用仍**恰好一次**重画 —— 非翻页在 try（`:139` 带 `if (!older)` 守卫），
  翻页在 finally（`:148`）。旧代码是「try 里无条件画一次 + finally 不画」，重画次数与位置等价，`renderDrawer` 的
  `list.textContent = ""` 整棵重建（`web/drawer.js:389-393`）与 `scrollTop` 语义不变 ⇒ 不引入新的滚动跳动。
- **非翻页分支语义未变**：diff 只把 `renderDrawer()` 加了 `if (!older)` 守卫；`olderBannerDismissed` 清理、`state.sessions = incoming`、
  `state.workspaces`、`sessionTruncated` 兜底（`:131-137`）一字未改（`web-ui` 第 4 条断言也钉住 `mergeSessionPages` 后的既有行为）。
- **标志位读取点确认**：`web/drawer.js:615-618` 确实用 `state.sessionsLoadingOlder` 写 `disabled` 与「加载中…」，与 RESEARCH §B 一致。

### `normalizeSessionCwd` 误伤面

- `~`：全链都不做展开（`/v1/workspaces` 的分组键同样只做 POSIX 折叠），所以 `?cwd=~` 只是「匹配不到」，
  与既有口径一致，不另算问题。
- 尾随空格：见 P2-3（真实路径带尾随空格时组头与组内容会不一致）。

## 5. 发现（P2 报告项，均不阻塞）

### P2-1 `gates` 里「W1 真 DOM：加载更早不卡加载中」这一步没有判别力（标签过度声明）
- 位置：`.pi/plans/dispatch-r11/gate.sh`（w1 段，`step "W1 真 DOM：加载更早不卡「加载中」" … node test/web-render.mjs`）；
  W1 报告 `W1.md:120-122` 自述该 DOM 用例未实现并把 `web-render` 当「旁证」。
- 证据：把 `web/sessions.js` 整体退回 HEAD（**真 bug 形状**，`git show HEAD:web/sessions.js`）后跑
  `node test/web-render.mjs` ⇒ `[web-render] PASS`（`web-render.mjs` 里 `加载更早` 只有 `#btn-load-older-close` 场景，
  `grep -n "加载中\|loadSessions\|sessionsLoadingOlder" test/web-render.mjs` 无命中）。同一形状 `web-ui` 会红 2 条。
  即：这一步对「修好了没有」既不能证真也不能证伪，PLAN §3 W1 的「真 DOM：注入 >`FIRST_PAGE_LIMIT` 条 → 点加载更早 →
  `disabled === false` 且文案非「加载中…」」未落地（`web-render.mjs` 不在 W1 声明文件域，属 §1 与 §3 的口径冲突）。
- 最小修法（二选一，都是小改）：① 在 `test/web-render.mjs` 加一个场景——注入 >40 条 `state.sessions` + 让 `api` 返回一页，
  真点 `#btn-load-older`，断言 `older.disabled === false && older.textContent.startsWith("加载更早（")`；
  ② 短期把 gate.sh 该步标签改成「W1 web-render 回归（不含加载更早用例）」，别让台账记成已覆盖。

### P2-2 `test/web-ui.mjs` 放宽的那条既有断言确实掉了判别力（但被同波其他测试兜住）
- 位置：`test/web-ui.mjs:1068-1082`（`const totalFrom = serverSrc.match(/return \{ sessions, total: (\w+)\.length, truncated:/)`
  + `(totalFrom[1] !== "scoped" || /const scoped = cwd \? matched\.filter\(/.test(serverSrc))`）。
- 评估：**核心判别力保留** —— `total` 取 `visible`/`unique`/`sessions` 仍红（`\w+` 白名单只允许 `matched|scoped`，
  且 `scoped` 必须以 `cwd ? matched.filter(` 开头 ⇒ 不能凭空指向 `visible`）。**掉的只有 `scoped` 的 else 分支**：
  变异 f（`: matched` → `: unique`，即无 cwd 时绕过 `hide_empty`、`total` 含空会话）下 `WEB-UI: OK`（未红）。
  该洞**在本波内已被覆盖**：`session-cwd-page` 红 2 条、`session-empty` 红 4 条（`FAIL hide_empty=1：total 与列表同一口径（2 而非 5） — total=5`），
  二者都在 `gate.sh --fast` / 本 lane 门里 ⇒ 不构成可发布风险。
- 最小修法：把该行钉成整句（已验证与当前源码逐字匹配）：
  `/const scoped = cwd \? matched\.filter\(\(r\) => normalizeWorkspacePath\(r\.cwd\) === cwd\) : matched;/`
  —— 一条正则替换回原文判别力，不必改结构。

### P2-3 `normalizeSessionCwd` 先 trim 再归一化 ⇒ 路径带尾随空格的组「组头 N / 组内 0」
- 位置：`src/server.mjs:884-890`（`const trimmed = raw.trim(); return trimmed ? normalizeWorkspacePath(trimmed) : "";`）。
- 证据（自造夹具实测）：会话 `cwd = "/tmp/w "`（真实目录名带尾随空格）时，
  `/v1/workspaces?hide_empty=1` 返回 `[{"path":"/tmp/w ","sessions":1}]`，而
  `/v1/sessions?cwd=%2Ftmp%2Fw%20` → `total 0`、`?cwd=/tmp/w` → `total 0`（不带 cwd 才是 1）。
  这正是 D5 想避免的「组头 21 / 翻页只有 18」同族不一致（客户端组内翻页会永远空页）。
- 属性权衡：不能简单改成「只 trim 判空、值用 raw」——那会让既有断言 `cwd="  /w/  "（前后空白）与 /w 同组` 失效
  （`normalizeWorkspacePath("  /w/  ")` 不做 absolute 分支，得 `"  /w/  "`）。两条需求互斥。
- 最小修法（不改代码，只登记限制）：在 `docs/PROTOCOL.md` sessions 行与 `protocol/endpoints.json` 的 `cwd=` 文案里补一句
  「`cwd` 会先 trim 前后空白，因此真实路径以空格开头/结尾的工作区无法用 `cwd=` 精确命中（组头数会与该组返回条数不一致）」。
  若坚持要支持，需把 trim 收窄成「仅当整串为空白时判空，否则比较 `raw` 与 `normalizeWorkspacePath(raw)` 两条候选」。

## 6. 新增/放宽断言原文（本轮摘录，供台账）

S1 新增 34 条（全 PASS）关键 12 条：
`cwd=/w 只回该组 8 条（含 `/w/` 与 `/w//.` 两条写法不同的）`、`cwd=/w → total=8（组内数，不是全局 13）且 truncated=false`、
`total 是组内数而不是全局数（坏样本自证：红）`、`q=/w 是子串搜索：命中 11 条 > 组内 8（证明 cwd 不能用 q 顶替）`、
`cwd="/w/"（尾斜杠）与 /w 同组同 total`、`cwd="/w//."（重复斜杠+`.`段）与 /w 同组同 total`、
`cwd=纯空白 → 200 且响应与不带逐字段相同`、`空 cwd 等价于不过滤（不是「匹配不到任何行」）（坏样本自证：红）`、
`cwd=/w2（同名前缀）只回自己那 1 条`、`组内翻页时 total 恒为 8（不随游标变小）`、
`cwd=/w&hide_empty=1 → 7 行 / total=7（不含空会话）`、`cwd+q=/w+hide_empty 三者叠加 → 该组非空 7 条`。

W1 新增 4 条（`test/web-ui.mjs`，全 PASS）：
`R11-W1 loadSessions 函数体 + try/finally 块可定位`、
`R11-W1 复位与重画同在 finally（成功与失败两条路径都执行）：sessionsLoadingOlder = false 之后有 renderDrawer()`、
`R11-W1 try 内没有无守卫的 renderDrawer()（标志为 true 时画下的就是「加载中…」；非翻页重画带 if (!older) 守卫）`、
`R11-W1 游标卡住（mergeSessionPages 后行数未变）保持既有 sessionTruncated = false 行为`；
阴性控制 3 条（`--selftest`，全 PASS）：`复位搬回 finally 尾部（= bug 原形状：try 内无守卫 renderDrawer）`、
`成功路径删掉 finally 里的 renderDrawer()（只复位不重画）`、`finally 里把 renderDrawer() 挪到复位之前`。

**放宽 1 条**：`hide_empty 过滤在 total 之前（total 与列表同口径）` —— 旧体 `serverSrc.includes("total: matched.length")`，
新体见 P2-2。方向性判别力（total 取 `visible`/`unique`/`sessions` 必红）保留，仅 `scoped` else 分支松动。

## 7. 待办（不属本轮改动，交父会话）

- 骨架外的 gate 路径：`gate.sh` 在套件根，任务书/文档里若写成 `pi-hub/.pi/plans/dispatch-r11/gate.sh` 会 127。
- P2-1 ②（gate 标签）与 P2-3（文档补一句）都是父会话文件域（`gate.sh`、`docs/PROTOCOL.md` 共享行），一行改动即可。
