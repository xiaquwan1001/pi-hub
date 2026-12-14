# U-1 复核：`pi-hub update` 交互瘦身（cli-update-r1）

> 角色 reviewer（只读工作区 + 只在 `/tmp/u1-review` 副本上做变异）。日期 2026-12-14。
> 复核对象：`pi-hub/src/cli/update.mjs`、`src/cli/shared.mjs`、`src/server.mjs`、`src/help-text.mjs`、
> `src/update-cache.mjs`、`test/update-cli.mjs`、新 `test/sessions-live-pid.mjs`、`.pi/plans/cli-update-r1/gate.sh`。
> 口径：套件根 `.pi/plans/cli-update-r1/PLAN.md` §1（P1–P4）+ §2（U1–U9 及阴对）。

## 0. 结论

**OK with notes。** 实现与 P1–P4 字面一致，判据有牙（我自己造的 6 组变异全部变红、复原全绿），
契约只增字段（`check-protocol --strict` PASS，`git diff` 无既有键被删/改名）。
无 P0、无 P1；4 条 P2（文档未同步 `pid` 字段、三处阴对只靠源码文本索引、attach 会话的 pid 语义、
`--no-restart` 仍问重建的口径歧义）+ 2 条环境/域外观察。

## 1. 同门重跑（工作区，只跑 u1）

`cd /home/xuqianhui/pi-hub-suite && bash .pi/plans/cli-update-r1/gate.sh --lane u1` → **exit 0**（6/6 PASS，fails=0 skips=0）

| step | 读数 |
|---|---|
| U1–U8 update-cli | PASS（120 PASS / 0 FAIL） |
| U1–U8 update-cli --selftest | PASS（真实实现 28 条全绿 + 5 组坏样本都变红） |
| U9 cli-restart-guard | PASS（CLI-RESTART-GUARD: OK） |
| U9 cli-ask-guard | PASS（cli-ask-guard: OK） |
| U4/P2 sessions live pid | PASS（16 PASS / 0 FAIL） |
| help-surface | PASS（help-surface: OK） |

另（PLAN §2 U9/契约，纯 hub 侧，工作区可跑）：
`node scripts/check-protocol.mjs --root /home/xuqianhui/pi-hub-suite --strict` → **exit 0**（契约 76 = 源码 76；FAIL=0 WARN=1，WARN 为既有 `/v1/admin` 前缀白名单）。

## 2. 判据真有牙（我自造的 6 组变异，全部在 `/tmp/u1-review/pi-hub` 副本上做，跑完从 pristine 复原）

方法：副本 = `cp -a` 的工作区快照（含本 lane 改动），每组用 python 精确替换后跑
`node test/update-cli.mjs` + `node test/sessions-live-pid.mjs`，然后从 pristine 复原并复跑。
（注意：副本里的 `.git` 我删掉了，避免 `git checkout` 把 lane 改动洗回 HEAD。）

| # | 变异（改什么） | 红了哪几条 | 红了几条 | 复原后 |
|---|---|---|---|---|
| A | `prefixNoticeLines` 里 `const ackHit = false`（等价「删掉 ack 读取」，但是**行为**退化，非文本） | U1「第二次只留 1 行」/ U2 ×2 | 3（update-cli） | 120 PASS / 0 FAIL；sessions 16 PASS |
| B | `liveSessionLines` 空 rows 直接 `return []`（删掉兜底行） | U5「rows 空 + count>0 兜底」/ U5「probe 401」/ sessions `阴性控制：rows 空 + count>0 ⇒ 兜底行` | 2 + 1 | 同上 |
| C | `confirmUpgrade` 里先 `await ask(CONTINUE_PROMPT)` 再问重建 | U6 ×3 / U7 ×2 | 5 | 同上 |
| D | 删掉安装前的 `printNotes(plannedNotes…)`，改在 `restartAfterUpgrade` 里打（= 挪回重启后） | U8 WIRING（`notes=12476 print=-1 gate=14948`） | 1 | 同上 |
| E | 把 `writePrefixAck(...)` 提到 `confirmUpgrade` **之前**（取消也写 ack） | U3 WIRING（`gate=15169 ackWrite=15092`） | 1 | 同上 |
| F | 去掉会话行的 `pid`：`server.mjs` 两处 live 行 + `probeLiveSessions` 的 `pid: null` | sessions ×5（合并列表 pid / probe 行 pid / 明细行 pid / 形状正则 / spawn 日志对账）+ update-cli U5「真 hub 形状」 | 5 + 1 | 同上 |
| G | `confirmUpgrade` 忽略显式默认（`--resume` 也照问重建） | U7「--resume 不问重建」/「--no-resume」 | 2 | 同上 |

结论：**6/6 组都真红、复原都回绿**，不是「恒真断言」。其中 A/B/C/F/G 是行为退化（纯函数/真 hub 直测就能抓），
D/E 只能靠源码文本索引抓（见 §4 P2-2）。

## 3. 真机行为冒烟（不碰生产 6768：临时 `PI_HUB_CONFIG_DIR` + `--port 59999` + `PI_HUB_UPDATE_CMD="echo …"`）

| 场景 | 读数 |
|---|---|
| 非 TTY 无 `--yes`（首次、无 ack） | exit 1；打印 2 行前缀块 + 「非交互环境：没有 --yes，所以没有执行」；**命令未执行**（`SHOULD-NOT-RUN` 未出现）；**无 ack 落盘** |
| `--yes --no-restart`（同上配置） | 一条都**不问**，命令执行；**写 ack**（`{prefix, npmPath, at}`，mode 600 / dir 700）；在 PATH 影子检查处 exit 3（旧行为） |
| 第二次跑（ack 命中，非 TTY 无 --yes） | 前缀块退化成 **1 行**（`安装前缀 …（当前 v0.49.1）`） |
| `--verbose` / `PI_HUB_UPDATE_VERBOSE=1` | flag 被接受（不报未知参数），ack 命中仍给完整块（含 `将执行 …`） |
| `writePrefixAck` 遇只读 CONFIG_DIR | 返回 `false`，**不抛**；`readPrefixAck` 对坏 JSON 返回 `null`（宁可再讲一遍） |

## 4. P0/P1/P2 计数

- **P0：0**
- **P1：0**
- **P2：4**（每条都不拦合并，属「发版前顺手补/记录」级别）

1. `pi-hub/docs/PROTOCOL.md:133`（合并列表字段清单 `{id,name,preview,cwd,model,updatedAt,createdAt,live,status,lastStatus,empty,lineage}`）没加 `pid`。
   本 lane 往 `/v1/sessions` 的 live 行加了对外键 `pid`（`src/server.mjs:929,943`），而这份文档是逐字段列全的契约参考；`check-protocol --strict` 只机检路由/事件，抓不到字段清单。
   最小修法：把 133 行的字段清单改成 `…,lineage,pid`（并注「`pid` 只在 live 行出现」）。
   **注意 `docs/` 不在 LANE.md 允许文件域内**，故这是 L0 侧的补丁，不是 worker 越界。
2. 三条阴对只靠源码**文本索引**而非行为：`test/update-cli.mjs` 的「U1 WIRING」（`includes("ack: readPrefixAck(ctx.CONFIG_DIR)")`）、「U3 WIRING」（`indexOf` 先后）、「U8 WIRING」（`indexOf` 先后 + 正则 `/新版本更新（v\$\{notes\.version/`）。
   证据：我的变异 D 里把复核改成 `late.version` 就绕过了「不许打两次」那条正则；把打印挪到「安装后、`--no-restart` 之前」也能过。行为面抓得住的是 §2 的 A/B/C/F/G。
   最小修法：给 `confirmUpgrade`/`upgrade` 抽一个可注入 `install`/`probe` 的薄包装，或至少把 U8 的正则从变量名解耦（`/新版本更新（v/` + 断言 `restartAfterUpgrade` 体内不含 `printNotes`）。
3. `src/server.mjs:929`（`pid: session.pid ?? null`）对 **attach 会话**（`AttachedSession#snapshot()` 的 `pid = owner?.pid`）印出的是**另一个 pi 进程**（写文件的桌面端）的 pid，而 `pi-hub update` 用它当「重启会打断谁」的标识。
   语义上并不会让人杀错东西（update 只重启 hub），但那个 pid 不是 hub 子进程。
   最小修法：`liveSessionLines` 里对 attach 行改用 `ownerPid` 语义的措辞，或在 `mergedSessions` 只对 `mode !== "attached"` 给 `pid`（都属 P2，不改也可）。
4. `src/cli/update.mjs:405-415`：`--no-restart` 下仍会问「重启后是否重建这些会话？」（那一次根本不重启）。
   PLAN P3 字面如此（worker 已在 U-1.md §8.1 主动上报未决），**要改需 L0 改口径**，我不代决。

## 5. 契约与兼容（只增字段）

- `git -C pi-hub diff src/server.mjs`：两处，均**只增**键（`...(session ? { pid: session.pid ?? null } : {})` 与 live-only `rows.push({…, pid: session.pid ?? null, lastStatus, …})`），无既有键被删/改名。
- `src/pi-session.mjs` **未改**（`snapshot()` 本来就有 `pid: this.child?.pid ?? null`；`registry.list()` 返回的就是快照 ⇒ `/v1/sessions?live=1` 的行早就带 pid，本 lane 只是让合并列表跟上）。
- 非 live 行**没有** `pid` 键（条件展开 + `test/sessions-live-pid.mjs` 的 `hasOwnProperty` 断言双保险）。
- `--check` / `--json` 输出形状未动（`criteriaLines`/`updateCheckJson` 无 diff）。
- `check-protocol --strict` PASS（见 §1）。

## 6. 越界核查

`git -C pi-hub diff --stat` / `status --porcelain` 里属本 lane 的：
`src/cli/update.mjs`、`src/cli/shared.mjs`、`src/server.mjs`、`src/help-text.mjs`、`src/update-cache.mjs`、
`test/update-cli.mjs`（改）、`test/sessions-live-pid.mjs`（新）+ 套件根 `.pi/plans/cli-update-r1/gate.sh`。
其余（`web/index.html`、`web/markdown.js`、`web/messages.js`、`web/process-group.js`、`web/style.css`、`web/timeline.js`、
`web/scroll-anchor.js`、`web/rewind-pending.js`、`test/markdown.mjs`、`test/web-render.mjs`、`.pi/plans/web-fix-r2/`）= 另一条 lane，非本 lane 改动。
`src/pi-session.mjs`、`test/cli-restart-guard.mjs`（LANE.md 允许但未改）也未被越界写。

## 7. 我没能验证的项（诚实 SKIP）

1. `bash .pi/plans/cli-update-r1/gate.sh --lane all`：**未跑**。`hub gate --fast` 含 `web-build --check`，工作区同时有 web lane 在改 `web/**`，红了与本 lane 无关（任务书明确禁止）。
   等价替代：`check-protocol --strict` 我单独跑了（PASS），`node test/update-cli.mjs`、`sessions-live-pid`、`help-surface`、`cli-restart-guard`、`cli-ask-guard` 全绿。
2. 真 TTY 交互（真的敲 y/n 看屏序）：没有 pty 自动化，靠 `confirmUpgrade` 的单测（`asked` 序列断言）+ 源码顺序审读。真机那一屏我没眼看过。
3. 真 `npm i -g` 升级链路（安装前后 CHANGELOG 复核是否真的只补打一次）：没有安全的隔离 npm registry，E2E 只跑到 PATH 影子检查（exit 3）就停了，装后复核那一段在真实升级里没被跑到。
4. 生产 hub 上的 `probeLiveSessions`（真 6768 + 真 token）：按任务约束不碰生产，pid 真实性由 `test/sessions-live-pid.mjs` 的**真临时 hub + 假 pi 真子进程 + spawn 日志对账**间接证明。

## 8. 域外/环境观察（不是本 lane 的问题，供 L0 判断）

1. `node test/update-check.mjs` 在工作区**当前就是红的**（`FAIL server.currentNotes 取本机 CHANGELOG 的当前版本段 — "0.49.1"`：`CHANGELOG.md` 的 v0.49.1 段是散段落，bullet 条目 0 条 < 断言要求的 3 条）。
   该测试与 `CHANGELOG.md`、`update-check.mjs` 都**不在本 lane diff 内**（`git diff` 无这三者），`scripts/gate.sh` 也不含它 ⇒ 是 HEAD 上的既有红，与本 lane 无关，但值得单开一条 lane 修。
2. `src/cli/restart.mjs:84` 仍打印 `完整清单：pi-hub update --notes` —— PLAN P4 只要求撤 `shared.mjs` 的常驻提示，`restart.mjs` 不在本 lane 文件域。若「常驻提示不再指 `--notes`」是全仓口径，这里也是同款文案，留给 L0 决定是否顺手撤。
3. 陈旧注释：`src/cli/shared.mjs:103` 仍写「`update.mjs` 自己的 askLine 是历史遗留」，而 update.mjs 的本地 askLine 已删。纯注释，可顺手改。
