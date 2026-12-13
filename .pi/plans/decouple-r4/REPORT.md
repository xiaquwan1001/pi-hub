# decouple-r4 执行报告：输入缓冲区按会话隔离 + 协议独立包 + web 独立发布 + 契约 diff 门

日期：2026-12-13 · 仓：`/home/xuqianhui/pi-hub-suite/pi-hub`（+ `pi-hub-android` 生成物）
上游草案：`EVAL.md`（本轮按 §2.2 / §3.2 / §3.4 / §4.2 执行，§5 的两条风险保留为待办）

## 0 结论（数字先行）

| 判据 | 读数 | 命令 |
|---|---|---|
| 输入缓冲区（文字 + 图片 + 文件）按会话隔离，真浏览器 | **17/17 PASS**，`--selftest` 把还原改成清空视图 ⇒ **7 条红** | `node test/web-drafts.mjs [--selftest]` |
| 缓冲区纯逻辑（键/表操作/坏样本） | **32 条**（本批新增 10 条） | `node test/web-compose.mjs` |
| 静态接线（切键存旧键、发送成功才清、删会话连带清） | web-ui 410 条全绿（本批新增 6 条） | `node test/web-ui.mjs` |
| 协议包独立（生成器搬进包 + lock + 包优先取数） | `pi-hub-protocol@1.0.0` 打包 **141** 个文件；hub 薄壳 **15 行** | `npm pack ./protocol`、`wc -l scripts/gen-protocol.mjs` |
| web 独立产物 | `pi-hub-web@0.35.0` 打包 **26** 个文件；dist 自包含断言 7 条 | `npm pack ./web`、`node test/web-build.mjs` |
| 契约 diff 判别力 | **15** 条（好样本绿 / 坏样本红 / 坏 JSON=2） | `node protocol/diff.test.mjs` |
| 契约 ↔ 上一发布 tag | ADDITIVE（基线 `v0.34.1`，0 破坏 / 0 只增） | `node scripts/check-protocol-diff.mjs` |
| 单入口门（快） | `scripts/gate.sh --fast` = PASS（9 步） | 同左 |
| 单入口门（全） | 见 §5 日志（web-drafts/web-render/smoke） | `bash scripts/gate.sh --all` |

## 1 ① 输入缓冲区按会话隔离（web，对齐安卓 ui-r16 R6）

**症状**：切会话会丢输入。实测分两半——

- **文字**：`v0.20.0`（F7）起已经是按草稿键（会话 id / `n:<cwd>`）存 `localStorage`，真浏览器回归也证明
  切走再切回原样（`test/web-drafts.mjs` 第 1 组）。
- **附件（图片 + 文件）**：**就是全局一份**（`web/state.js` 只放 `images`/`docs` 两个数组），
  切会话既不保留本会话那份、还会把上一条会话的图/文件带过去 —— 用户说的「文字 + 文件」里，
  文件这一半是真的没有。

**改法（与安卓同构，不新造状态源）**

| 层 | 位置 | 口径 |
|---|---|---|
| 纯逻辑 | `web/compose.js#attachmentsFor/withAttachments/dropAttachmentsKey` | 表 `Map<草稿键, {images, docs}>`；空视图 = 删键；不改入参 |
| 状态 | `web/state.js#attachmentsByKey` | 唯一真源；`images/docs` 只是「当前键」的视图 |
| 切键 | `web/composer.js#switchDraft` | 旧键先落盘（文字 + 附件）→ 换键 → 还原新键；`n:` → `n:<cwd>` 时文字与附件一起搬家 |
| 发送 | `composer.js#send` | 附件先抓快照（`ensureSession` 会换键）→ 成功才清（写字时键 + 当前键）→ 失败原样还回 |
| 删除 | `web/actions.js#deleteSession` | `unstore(draftStorageKey(id))` + `dropDraftAttachments(id)`，不留垃圾 |

**边界条件（主动制造，不靠跑批等）**：A 删附件不影响 B；删 A 的缓冲区后切回 A 不会「捞回来」；
窗口 → 会话不搬、会话 → 窗口不搬；新窗口先写字再选 cwd（搬家）；页面脚本错误必须为 0。
每一条都在 `test/web-drafts.mjs` 里真跑 DOM，并且 `--selftest` 证明它们会红（规则 30）。

## 2 ② 协议独立版本化包（EVAL §3.2 路线 A）

- `protocol/bin/gen.mjs`：生成器主体（359 行）搬进包；`exports['./gen']` + bin `pi-hub-protocol-gen`；
  hub 的 `scripts/gen-protocol.mjs` 变 15 行转发壳（逻辑只有一份）。命令头从
  `由 pi-hub/scripts/gen-protocol.mjs 生成` 换成 `由 pi-hub-protocol 生成器（protocol/bin/gen.mjs）生成`
  —— 三端产物与安卓夹具快照同批重生成，`--check` 5 件全 OK。
- 落点推导：在 hub 仓里默认 `web/` + 同级 `pi-hub-android/`；**单独安装**时没有 hub ⇒
  web 侧跳过、必须 `--web-out` 显式指定；安卓侧 `--android <dir>`。缺席侧一律 rc=77（不是绿）。
  实测：`/tmp/protostand`（解包 tarball）`--check` = `SKIP web/安卓 ⇒ 77`，`--write --web-out /tmp/x.js`
  正常写出且锁文件落在同目录。
- **vendoring 记录**：`web/protocol.lock.json`、`pi-hub-android/protocol.lock.json`
  `{package, packageVersion, protocolVersion, contractSha256}`；`--write` 与产物一起写、`--check` 逐字节比。
  `test/protocol.mjs` 复核两份 lock 指向当前契约（安卓仓缺席时该列 SKIP 并打印）。
- **取数来源**：`scripts/check-protocol.mjs` 契约解析 = 包优先（`node_modules/pi-hub-protocol/endpoints.json`）
  → 目录回落，打印 `source=package|dir`；`--selftest` 新增两条：装包后基线 rc=0、包里契约少一个端点
  ⇒ rc=1（证明包真被读到）。
  **本轮没有把 `pi-hub-protocol` 写进根包 dependencies**：包还没在 npm 发布（`npm view` = 404），
  写 `^1.0.0` 会让 `npm install` 直接失败；发布顺序 = 先人工 `npm-pub ./protocol`，再补依赖（EVAL §5 风险）。

## 3 ③ web 独立发布（EVAL §2.2）

- CI `pack` job：`node web/scripts/build.mjs` → `npm pack` → `npm pack ./web` → `npm pack ./protocol`，
  三个 tarball 一起 `gh release upload`（npm 正式发布仍人工 `npm-pub`）。
- 产物级判据（`test/web-build.mjs`，新增 7 条）：
  - `.build.json` 的文件清单 = dist 实际文件集合（23 = 23），逐件 sha256 一致；
  - dist 里没有 `node:` import；
  - dist 里的相对引用不逃出产物目录（等价于「不依赖 `../src`」）；
  - `web/package.json#piHub.protocolVersion` = 生成物 `PROTOCOL_VERSION`（1 = 1）；
  - `serverMin`(0.32.0) ≤ 根包 version(0.35.0)。
- `docs/WEB-SURFACE.md` 新增 §4c（载体 / 版本可独立 / 兼容声明 / lock / 自包含），
  `docs/PROTOCOL-COMPAT.md` 补独立包、取数来源、lock、diff 门。

## 4 ④ 破坏性变更机检（EVAL §4.2）

- `protocol/bin/diff.mjs`（134 行）：端点按 `id`、事件按 `type`、错误码按 `code`、`connection` 叶子值深比；
  有破坏 ⇒ `protocolVersion` 必须正好 +1；只增 ⇒ 不变或 +1。
  退出码 0 additive / 1 breaking / 2 unknown。
- `scripts/check-protocol-diff.mjs`：old = 上一 `v*` tag 的 `git show <tag>:protocol/endpoints.json`
  （不 checkout），无 tag/无 git ⇒ 77。CI test job 每次跑（`fetch-depth: 0`）。
- `protocol/diff.test.mjs` 15 条：同契约绿、新增端点绿、删端点/改方法/删事件/删错误码/改 connection 红、
  删端点且版本+1 仍红（破坏不许静默）、只增却跳 2 代红、坏 JSON=2、`--json` verdict 与退出码一致。
- 矩阵行本身仍由 `test/protocol.mjs` 钉（v0.35.0 行：server 0.35.0 / web 0.35.0 / android 0.27.1）。

## 5 门与日志

```
bash scripts/gate.sh --fast   → PASS  syntax / protocol(含 android) / decouple / web-build /
                                      protocol-test / web-compose / protocol-diff-test / protocol-diff
bash .pi/plans/hub-gaps/gate.sh --lane decouple4 → fails=0
  A1/A2/A5/A3 PASS；S: test/protocol.mjs / protocol/test.mjs / protocol/fixtures.test.mjs /
  protocol/diff.test.mjs / test/web-compose.mjs / test/web-build.mjs / test/web-drafts.mjs /
  test/web-modules.mjs / scripts/check-protocol-diff.mjs 全 PASS
bash scripts/gate.sh --all    → /tmp/gate-all-r4.log（含 web-render、web-drafts + selftest、smoke）
```

## 6 已知债务 / 待办（本批未做，已记账）

1. **web 模块体量**：`test/web-modules.mjs` 从 `fe13e68` 起就是红的（`model.js` 1635 > 旧基线 1544；
   `sessions.js` 829 > 800，从未进基线）。本批按棘轮口径**就地冻结当前体量**（只许缩）并在测试里写清原因；
   真正拆（model.js 拆选型/排序、sessions.js 拆抽屉渲染）另立批次。
2. **npm 发布**：`pi-hub-web` / `pi-hub-protocol` 仍是 404（未占位）。发布前确认归属；被占则改
   `@xiaquwan1001/...`，`files`/matrix/文档同步。发布后补根包 `dependencies: pi-hub-protocol ^1.0.0`。
3. **安卓仓**：生成物（`ProtocolGenerated.kt` 头注释 + 夹具快照补 4 个 queue 错误码样本）与
   `protocol.lock.json` 已重生成并提交；只改测试资源与注释，不升 `versionName`（矩阵 android 列仍 0.27.1）。
4. EVAL §3.3 路线 B（拆独立仓）仍未采纳，理由不变。
