# S-REPORT — mobile-r14 LANE S（#3 会话锁退役 / #8 网页搜索提示）

> 结论：**#3 与 #8 已实现并自测通过**。写保护唯一真源 = `pi-session-integrity` 的 owner 指针，
> hub 侧锁实现/协议/逃生阀全部删除；`409 session_locked` 语义保留；`/v1/health.sessionLock="owner"`；
> 网页搜索文案改成「搜索工作区/会话…」。**三条 gate 全绿**（读数见 §3）：
> `gate --lane static`=0、`gate --lane server`=0、`hub-gaps --all`=0；
> S 相关项（S1–S5、W1）全 PASS。
>
> 未 commit、未 `git add`（`git diff --cached` 为空）、未重启用户 hub、未 npm publish。

## 1. 删除/改写清单（#3）

删文件：`src/session-lock.mjs`（282 行）、`src/lock-protocol.mjs`（57 行）。

`src/pi-session.mjs`（13 处 + 1 处新增导出）：
- 删 `claim/peek/release` import 与 `lockDir`/`lockSessionFile` 字段；
- 删 `#precheckLock` / `#claimLock` / `#releaseLock` / `#ensureLock`；
- 新增 `export function ownerConflict(sessionFile, {childPid})`（把「活主人但不是本进程/本会话子进程」
  翻成一个判定），`#assertOwnerFree()` 只在 **spawn 前** 与 **写命令前** 调它；
- `agent_settled` 不再让锁；`rekey()` / `#shutdown()` 不再抢/放锁。

`src/server.mjs`（7 处）：删 `peekSessionLock`/`sessionLockSource` import 与 `sessionLockInfo()`；
`/v1/health.sessionLock` 与 `createHubServer().sessionLock` 都固定 `"owner"`；
`DELETE ?delete=1` 的前置判活改成 `ownerConflict(entry.file)`，文案改成「正被另一个 pi 进程写」。

`bin/pi-hub.mjs`：删 `session-lock.mjs` 的 `capabilities`/`lockSource` import 与 doctor/status/banner 分支；
`doctor` 打 `write guard: owner pointer` + `session-integrity core: <CORE_STATUS>`（非 ok 时 WARN，退出码仍 0）；
`serve` banner 打 `  write guard: owner pointer`；`status` 与端口占用提示同口径。
`src/cli-control.mjs` 删 `sessionLockInfo` 字段（保留 `sessionLock` 键）；
`src/admin.mjs` / `src/registry.mjs` 清理锁命名与注释。

**残留引用读数**（mobile-r14 gate 的 `refs_in` 模式，含单数 `session-lock`）：

```bash
$ cd pi-hub && grep -rEn 'session-locks|session-lock|lock-protocol|PI_HUB_NO_SESSION_LOCK|sessionLockInfo' src bin test | wc -l
0
```

## 2. 测试（owner 指针语义，文件名保留）

| 文件 | 语义 | 读数 | 日志 |
|---|---|---|---|
| `test/owner-attach.mjs` | attach / 判活矩阵 / 只读投影 / 信箱 / tail（2 条锁协议用例改成 `ownerConflict`） | **32 passed** | `/tmp/mobile-r14-owner-attach.log` |
| `test/lock-per-turn.mjs` | 13 条：冲突矩阵 / spawn 前 409 / 写前 409 且不写 stdin / hub 不写指针 / 只读不查 / settled·stop·rekey 不动指针 / **坏样本自证 2 条** | **13 passed** | `/tmp/mobile-r14-owner-per-turn.log` |
| `test/lock-fallback.mjs` | 跨进程：指针命名空间来自插件 / 活主人判冲突 / 后来者 `owned-by-live-process` / SIGKILL→`pid-gone`→fail-open / 心跳过期 / 坏 JSON·坏指针 fail-open | OK（13 条 check） | 直接跑 |
| `test/lock-and-resume.mjs` | 真实会话库 opt-in：指针主人 = pi 子进程 / 停会话后指针失效 / `PI_HUB_ATTACH=off` ⇒ 409 | 默认 SKIP（opt-in，原样保留） | — |
| `test/events-passthrough.mjs` | 事件规整（无锁相关改动，作为回归） | **pass=54 fail=0** | `/tmp/mobile-r14-events-passthrough.log` |
| `test/smoke.mjs` | 端到端：`health.sessionLock="owner"`、旧版本面已删、删除前活 peer 指针 ⇒ 409 且文件保留 | **SMOKE: OK** | `/tmp/r14-s-smoke.log` |
| `test/agent-dir.mjs` | owner 指针目录跟随 `AGENT_DIR`（原 `resolveAgentDir` 来自已删协议文件） | OK | 直接跑 |
| `test/cli-serve.mjs` | 端口占用者提示 `write guard: owner` | OK | 直接跑 |
| `test/fresh-install.sh` | doctor 断言 `write guard: owner pointer` | 用例改写（未跑：需 npm pack + 全局安装） | — |
| `test/web-model.mjs` | 回归 | **154 PASS** | `/tmp/mobile-r14-web-model.log` |
| `test/web-ui.mjs` | 新增「搜索框提示 / 旧提示清零」 | **241 PASS** | `/tmp/mobile-r14-web-ui.log` |

坏样本自证（证明不是恒绿）：`lock-per-turn.mjs` 把 `ownerConflict` 改成恒 `null` ⇒ 409 断言必红（实测红）；
`owner-attach.mjs` 原「判活恒 false ⇒ attach 必红」保留（实测红）。

## 3. gate 读数

```bash
cd ~/pi-hub-suite
bash .pi/plans/mobile-r14/gate.sh --lane static    # fails=0 skips=0 → RESULT: PASS（S1-S5/W1 全 PASS）
bash .pi/plans/mobile-r14/gate.sh --lane server    # fails=0 skips=0 → RESULT: PASS
cd pi-hub && bash .pi/plans/hub-gaps/gate.sh --all # fails=0 skips=0 → RESULT: PASS
bash .pi/plans/hub-gaps/gate.sh --selftest         # 5 项负向控制全红 → SELFTEST: OK
bash .pi/plans/mobile-r14/gate.sh --selftest       # 8 项谓词自证 → 完成
```

- `--lane server` 日志：`/tmp/mobile-r14-{owner-attach,owner-per-turn,events-passthrough,web-model,web-ui}.log`、
  网关 `/tmp/mobile-r14-hubgaps.log`。
- 三轮合并日志：`/tmp/r14-s-final.log`（static → server → hub-gaps --all 顺序跑，三次都是 fails=0 / PASS）。
- 说明：中途 `--lane static` 曾有 2 项 `A10 缺单测 SessionFilesTest.kt / WorkspaceDeleteTest.kt`（A lane 收尾中），
  A lane 落地后已转绿；S 的检查项本身自始至终没有红过。

## 4. gate 的最小同步修改（本 lane 允许范围内的 2 个文件）

1. `pi-hub/.pi/plans/hub-gaps/gate.sh`
   - `A2 零依赖` → **只允许 `pi-session-integrity`**：`dependencies` 里除它之外的键即红；`node_modules`
     只允许该包（+ `.bin`/`.package-lock.json`）。负向控制（塞 `leftpad`）仍必红。
   - `A5 锁来源固定 builtin`（读已删的 `src/session-lock.mjs`）→ **`A5 写保护真源 = owner 指针**：
     `session-owner.mjs` 必须消费 `pi-session-integrity/core`、`pi-session.mjs` 必须 import 它、
     且 `src/session-lock.mjs`/`src/lock-protocol.mjs` 不得复活。负向控制改成
     「把 `pi-session-integrity/core` 改坏 ⇒ A5 必红」（实测红）。
   - `allow_for session/server`：去掉已删的两个文件，`session` 加 `src/session-owner.mjs`、`test/owner-attach.mjs`，
     `server` 加 `src/registry.mjs`；A3 越界检查新增 `retired` 白名单（`src/session-lock.mjs`/`src/lock-protocol.mjs`
     的**删除**是合法改动，不再出现在任何 lane 的可改清单里）。
2. （只读核对，未改）`.pi/plans/mobile-r14/gate.sh` 由 L0 把 `refs_in` 扩到单数 `session-lock`、
   ROOT 改成 `SELF_DIR/../../..`；本 lane 按新谓词清到 0。

## 5. 三段口径

**健康字段**：`GET /v1/health` 仍有 `sessionLock` 键，值固定 `"owner"`（字符串形状对老客户端不变）；
曾经的 `sessionLockInfo` 对象整块删除（`/v1/health` 只剩一个 `sessionLock*` 字段，`smoke.mjs` 断言这条）。
`createHubServer().sessionLock` 同值；`probeHealth()` 保留 `sessionLock` 键、不再透传 `sessionLockInfo`。

**409 语义**：错误码 `session_locked` 原样保留（客户端稳定契约），触发点收敛成两处 + 一处只读检查：
spawn 前的 `#assertOwnerFree()`、写命令前的同一判定、`DELETE ?delete=1` 删文件前。文案统一成
「session &lt;id&gt; 正被另一个 pi 进程写（pid N, &lt;reason&gt;）；关掉那边或 /clone」。
`attached_read_only` 不变：attach 模式下写命令仍 409（`owner-attach` 8 条断言）。只读命令
（`get_state`/`get_messages`/`get_session_stats`/`get_entries`/`get_available_thinking_levels`/`export_html`）
永不检查，手机轮询不会被桌面挡住。

**README / docs 边界**：`README.md` 的前置条件、环境变量表、API 表、单写者语义、依赖段全部改写为
「写保护 = owner 指针」，并新增 **诚实边界** 三条：①没插件/没指针 ⇒ fail-open 到 spawn（可能双写）；
②两个 hub 抢新会话时，spawn→插件写指针这几百毫秒的竞态由插件的 follower 语义兜底，**不再有 hub 侧 mkdir 锁**；
③只有能证明主人已消失（pid 没了 / starttime 不符 / 心跳 > 45 s）才接管，坏 JSON/跨主机一律按无主人处理。
`docs/MIGRATION.md` 第 4 节改成「写保护（跨机/容器重建后）」：看/删 owner 指针的命令、
`pi-session-integrity owner <session> --json` 排查、core 解析不到时的 fail-open 后果。

## 6. 残留风险 / 交接

- **CI 的 unit 步骤会缺依赖**：`.github/workflows/ci.yml` 没有 `npm ci/install`，而
  `test/lock-fallback.mjs` 现在需要 `pi-session-integrity/core`（本机是 symlink 到 `~/pi-plugins`）。
  插件 0.5.0 还没发到 npm（本批明确不发版），所以**现在没法给 CI 一个能绿的安装步骤**：
  建议插件 0.5.0 发布后给 CI 加一行 `npm install --no-save --ignore-scripts`（或等 L0 决定是否 vendor）。
  本轮未改 `ci.yml`（改了也只会红）。
- `web/tutorial.html:506` 还留着一行样例输出 `session lock: …`（教学页的示例文本，功能无关）。
  该文件不在 LANE-S 的可写清单里（只允许 `web/index.html` + `web/app.js`），留给 L0 决定是否顺手改。
- `docs/MIGRATION.md` 的「状态：现行（最后核实 2026-12-07）」日期未改（本批未做全量文档复核）。
- 未跑 `test/fresh-install.sh`（要 `npm pack` + 全局安装；依赖 0.5.0 未发布会 ETARGET），断言已同步成新文案。
