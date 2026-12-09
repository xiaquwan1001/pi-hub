# web-msg-r1 · 网页三条反馈的修复报告

> 用户原始诉求（2026-12-09，网页版实机）：
> ① 命令/回答为空时 abort 掉的那一轮**没法撤回**，pi 的 TUI 原生支持（`Esc Esc` / `/tree` 回到该提问）；
> ② 提问（用户消息）一侧**没有可见图标**可以复制 / 回到此处编辑，只能右键或长按才找到菜单；
> ③ 每个工作区「建了会话但一句话没发」时，左栏会多出一行空会话 —— **没真的创建会话就不该显示**。
>
> 本轮未 commit / 未 `git add` / 未重启用户的 hub（6768）/ 未发版（理由见 §5）。

## 1. 根因（都能指回一行代码）

| # | 现象 | 根因 |
|---|---|---|
| ① | 空轮没有任何按键 | `web/model.js#turnTails` 只认「本轮最后一条**有正文**的 assistant」；abort 的空回答 / 只跑了工具的轮找不到宿主 ⇒ 不挂 `.turn-actions`。且空轮常常只有 `settled` 收口（没有 `assistant_message`），`settled` 分支以前不调 `syncTurnActions()`。 |
| ② | 提问侧没有可见入口 | `buildItemEl` 的 user 分支只 append 气泡，复制/回滚只在 `msgMenuItems`（右键/长按）里。 |
| ③ | 空会话占左栏一行 | 服务端列表只按文件 mtime 出所有 `*.jsonl`，没有「这条会话有没有内容」的判据；网页也没有开关。 |
| 附 | 分叉永远失败（截图里的 toast） | `web/app.js` 读 `data.session.sessionId`，而服务端快照（`LiveSession#snapshot`、会话行、`/v1/sessions`）主键是 **`id`** ⇒ 每次都走「分叉失败：服务端没返回新会话」。同一条错也影响 `/command` 的 `/fork`、`/clone` 回包。 |

## 2. 改法

**服务端（只增字段/开关，不带参数时行为一字不变）**

- `src/sessions-index.mjs`：`parseHead` 记录 `hasMessage`（头部窗口里出现过 `type=message` 即算），
  `readFileMeta` 合并 1MB 大窗口的结论；会话行新增 `empty = isEmptyMeta(meta)`（**没有任何 message 记录且没命名过**）。
- `src/server.mjs`：`mergedSessions(registry,{limit,before,hideEmpty})` —— `hideEmpty` 在**去重之后、`total` 之前**过滤，
  所以 `total`/`truncated` 与列表同口径；行上总是带 `empty`。
  `GET /v1/sessions?hide_empty=1`、`GET /v1/workspaces?hide_empty=1`（后者的 `sessions` 计数也过滤，
  否则会出现「组头写 N 个会话但一行都列不出来」）。`hide_empty` 走 `isTruthyParam`（1/true/yes/on），其它值不抛错。

**网页**

- `web/model.js#turnTails`：优先「最后一条**有正文**的定稿 assistant」，一条正文都没有时**退回最后一条定稿 assistant**
  （被 abort 的空轮 / 只跑了工具）；仍在 streaming 的那条照旧不挂。
- `web/app.js#syncTurnActions`：正文为空时隐藏 `复制`/`朗读`，`回滚` 改叫 **`撤回本轮`**（title 写全：分叉到这条提问之前 + 回填原文）。
- `web/app.js` `settled` 分支补 `syncTurnActions()`：空轮只有 settled 收口也能立刻看到撤回键。
- `web/app.js#createUserTools`：用户气泡下方常显两个图标按钮 —— `⧉` 复制这条提问 / `✎` 回到此处编辑
  （都复用既有 `runMsgAction`，带 `title` + `aria-label`）；`web/style.css` 新增 `.msg-tools`（默认 0.75 透明度、hover/聚焦提亮、30px 触控尺寸）。
- `web/app.js` 分叉/命令回包改读 `session.id ?? session.sessionId`；新增 SSE `case "forked"`（其他端发起分叉也跟随）。
- `web/app.js` 抽屉请求带 `hide_empty=1`（首屏 / 翻页 / `/v1/workspaces`），`olderSessionsQuery(before, limit, {hideEmpty})`
  在 `web/model.js` 里追加参数；`openSession` 记住「这一行还不在抽屉里」，**第一条消息落地**后重拉一次列表
  （否则新会话永远不出现）。

## 3. 验收读数（全部本轮实跑）

| 命令 | 读数 |
|---|---|
| `node test/web-model.mjs` | **185 PASS / 0 FAIL**（新增 6 条 turnTails 空轮/工具轮/流式边界 + 2 条 `olderSessionsQuery` hideEmpty） |
| `node test/web-ui.mjs` | **315 PASS / 0 FAIL**（新增 §32 共 13 条：提问侧图标 / 空轮撤回 / `session.id` / `forked` / settled 同步 / `hide_empty` 全链路 / `total` 口径） |
| `node test/session-empty.mjs`（新增） | **17 PASS / 0 FAIL**（索引层 empty 判定 + 命名空会话保留 + 不带参数行为不变 + 列表/分页 total/工作区计数 + 2 条坏样本自证） |
| `bash .pi/plans/hub-gaps/gate.sh --lane webui` | `fails=1` —— 唯一红是 **A3 越界清单**：`src/systemd-install.mjs` `systemd/pi-hub.service.in` `test/install.mjs`（= 工作区里**上一批 mobile-r14/r15 的未提交改动**，不是本轮新增）；S[webui] 8 个自测全 PASS |
| `bash .pi/plans/hub-gaps/gate.sh --lane web` | `fails=1`（同一条 A3）；S[web] `test/web-routes.mjs` PASS |
| `bash .pi/plans/hub-gaps/gate.sh --all` | `fails=2` —— 两条都是**环境性**、与本轮改动无关：`test/cli-stop-guard.mjs`、`test/cli-serve.mjs` 把「`stop --port` 拒发信号」判成 systemd 归属，因为**本 pi 会话本身就跑在 `pi-hub.service` 的 cgroup 里**（`/proc/self/cgroup` = `…/pi-hub.service`），子进程继承同一 cgroup。其余 30 项全 PASS（含新增 `S[webui] test/session-empty.mjs`）。 |
| `node test/session-status.mjs` / `test/session-paging.mjs --small` / `test/history-tools.mjs` / `test/changelog.mjs` | 全 OK（新字段/新参数没有破坏既有断言） |
| `node test/ui-r10.mjs` | 1 FAIL（`F3 live 行按 lastActivity 落位`）—— **HEAD 上同样红**（用 `git clone . /tmp/pi-hub-base` 跑同一测试复现，列表里混进操作者真实会话），属该测试的环境隔离问题，不是本轮引入。 |

**撤回链路（读 pi 源码核对，不是猜）**：

- `getUserMessagesForForking()`（`@earendil-works/pi-coding-agent` `dist/core/agent-session.js:3560`）遍历**全部** `type=message`
  的 user 记录、只按「文本非空」过滤 ⇒ **被 abort 的那一轮的提问也在可 fork 列表里**，所以「撤回本轮」能拿到它的 `entryId`。
- `LiveSession#snapshot()`（`src/pi-session.mjs:449`）与 `/v1/sessions` 行都只发 `id`，没有 `sessionId`
  ⇒ 网页读 `sessionId` 必然失败，这是截图 toast 的直接原因（已改 `session.id ?? session.sessionId`）。
- 想跑「真 fork」端到端取证时遇到夹具门槛：hub 用 `--session-id` 拉起 pi 时，pi 只在自己的 agent 目录里按
  `<ISO>_<id>.jsonl` 命名找会话，夹具必须同时满足目录名（`--<cwd>--`）与文件名两套约定，且需要一份可用的 models 配置；
  连续两次没对齐后放弃这条一次性取证（不影响上面两条源码结论），脚本已删除，未在真实会话库里留下任何文件（`find ~/.pi/agent -name '*aaaaaaaa-*'` 为空）。

负向控制（判据自证）：

- `test/session-empty.mjs` 里「命名过的空会话不算空」「`total` 与列表条数一致」两条各带坏样本（把 `empty` 翻成 `true` / 把 `total` 写成 5）⇒ 断言必红，实测红。
- `test/web-ui.mjs §32` 用源码不变量守：`syncTurnActions()` 必须在 `settled` 分支里、`rewind.textContent` 的两种文案必须在、`session.id ?? session.sessionId` 必须在。

## 4. 改动文件

```
src/sessions-index.mjs    hasMessage/empty 判定 + isEmptyMeta
src/server.mjs            isTruthyParam + mergedSessions(hideEmpty) + 两条路由
web/app.js                用户图标条 / 空轮撤回文案 / settled 同步 / session.id / forked / hide_empty / sessionRowMissing
web/model.js              turnTails 空轮宿主 + olderSessionsQuery(hideEmpty)
web/style.css             .msg-tools
test/web-model.mjs        +8 条断言
test/web-ui.mjs           +13 条断言（§32）
test/session-empty.mjs    新增（17 条）
.pi/plans/hub-gaps/gate.sh webui lane 白名单与自测登记（test/session-empty.mjs）
README.md                 抽屉「空会话不进抽屉」+ 每轮操作行空轮口径 + 两个 API 的参数/字段
CHANGELOG.md              `## 未发布（web-msg-r1，2026-12-09）`
```

## 5. 没做的（等用户决定）

- **未重启 6768 的 hub**：`web/*` 是每次请求从磁盘读（`src/static.mjs` 不缓存内容），刷新浏览器就能看到图标与撤回键；
  但服务端 `hide_empty` 需要**重启 hub** 才生效，重启会中断当前 live 会话，所以没有自作主张。
- **未 commit / 未发版**：`pi-hub` 工作区里还压着上一批（mobile-r14/r15：`src/pi-session.mjs`、`src/attached-session.mjs`、
  `web/app.js` 的块序改动等）**未提交**的改动，且手机真机取证报告里仍有 C/D-1 两条 FAIL。
  按「逐个 add、不在同一提交里裹别的 lane」的仓库规则，本轮不动 git；要发版请先定：是先把上一批收口，还是把本轮单独挑出来提交。
