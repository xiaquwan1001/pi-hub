# PLAN: 网页端 UI 体验第五轮（真实缺陷修复 + DeepSeek Harness 差分） — 2026-12-06

> L0（父会话）唯一产物：契约与本文件定稿后才派 L1/L2；L1 只实现，不改契约。
> 范围只在 `pi-hub/`（服务端 + 网页端），`pi-hub-android/` 不动；`/history` 与 `/v1/sessions*` 契约**只增不改**（安卓端同时在用）。
> 本批 gate：`bash .pi/plans/hub-gaps/gate.sh --lane webui`，全量 `bash .pi/plans/hub-gaps/gate.sh --all`（0=PASS 1=FAIL 77=SKIP）。

## 0. 背景

上一轮 `web-audit`（同工作区未提交改动：`web/*`、`src/sessions-index.mjs`、`src/server.mjs`、`test/web-*.mjs`）修了表格线/折叠指示器/工具卡分段等。
用户在桌面浏览器**重测后仍报 3 条**（截图：`/home/xuqianhui/.cache/pi-tmp/pi-clipboard-9ea2b2ed-*.png`、`...4226f835-*.png`），并新增一条方法论要求：
**派一个子代理单独负责网页 UI，与 DeepSeek Harness 官方页面（`npx @deepseek-ai/dsh web`，默认 `http://127.0.0.1:3080`）做差分测试。**

## 1. 用户需求 → 可验收项

| # | 用户原话 | 本批可验收项 | 验收口径 |
|---|---|---|---|
| 1 | 工具调用展开看不到具体内容，只能看到返回结果 | 历史回放的工具卡展开后**参数段**存在且是真实参数（bash 命令本体、edit 的 path/oldText、write 的 path/content） | `test/history-tools.mjs` + `test/web-model.mjs` 新断言；真实会话 `GET /v1/sessions/:id/history` 的 `toolCalls[0].args` 非 null；截图 |
| 2 | 已有会话不显示之前的模型，是空的模型占位 | 打开历史会话时 `#model-select` 显示该会话模型（或明确「默认」），不留在「模型…」占位 | `test/web-ui.mjs` 断言回退匹配逻辑；真实 SPA 截图 `#model-select` 的 selected value |
| 3 | 左边会话列表没法收起来 | 桌面 ≥900px 时侧栏可收/可开（☰ 或侧栏内按钮），折叠态跨刷新保持 | 两张截图（展开/折叠）+ `test/web-ui.mjs` 静态断言 |
| 4 | 派子代理单独负责网页 UI，与 DeepSeek Harness 官方页面做差分 | `DSH-DIFF.md`：至少 6 个面（侧栏折叠、模型选择器、工具卡展开内容、思考块、耗时/状态文案、消息级操作）逐项「参考行为（截图 + 源码 file:line）→ 本仓现状 → 差异 → 处置」 | 每项有证据；拿不到的标 `SKIP` 并写原因（诚实跳过，禁编造） |

## 2. L0 已定位的根因（开工前实测，L1 可直接采信但要复验）

- **#1 参数消失**：pi 会话 JSONL 的 toolCall 块字段是 `"arguments"`（实测 101462 次），
  而 `src/sessions-index.mjs:165` 读的是 `b.args` ⇒ 历史回放里 `toolCalls[].args` 恒为 `null`
  ⇒ 网页端 `toolInputText()` 返回空 ⇒ 只画「输出」段。上一轮补 `toolResult` 并回是对的，但参数这条腿没接上。
  同时需要核 `src/server.mjs` 的 `normalizeMessages` 与实时事件路径（`tool_call` 事件里 pi 用哪个键），保证「历史 = 实时」同口径。
- **#2 模型占位空**：`/v1/sessions` 的 `model` 来自 `sessions-index` 的 `model_change` 记录，是**裸 id**（如 `ustc-dsf`）；
  而 `#model-select` 的 option value 是 `provider/id`（`loadModels()` 用 `${model.provider}/${model.id}`）。
  `applySession()` 里 `modelValueOf(session.model)` 拼出 `custom.ustc-pool/ustc-dsf` 只在对象形态下对，裸 id 时不匹配 ⇒ `selectIfPresent` 静默不改 ⇒ 停在占位。
- **#3 侧栏收不起来**：`web/style.css` `@media (min-width: 900px)` 里 `.drawer, .drawer[hidden]{display:flex !important}` 且 `#btn-drawer,#btn-drawer-close{display:none}` ⇒ 桌面根本没有开合入口。

## 3. lane 表

| lane | 角色 | 边界（唯一可写） | gate | 资源 |
|---|---|---|---|---|
| W1 | worker（本批主责「网页 UI 负责人」） | `web/app.js` `web/index.html` `web/style.css` `web/model.js` `src/sessions-index.mjs` `src/server.mjs` `src/static.mjs` `test/history-tools.mjs` `test/web-model.mjs` `test/web-ui.mjs` `test/web-routes.mjs` `README.md` `.pi/plans/hub-gaps/gate.sh` `.pi/plans/web-r5/**` | `bash .pi/plans/hub-gaps/gate.sh --lane webui` = 0；改 `gate.sh` 后 `--all` 也要 0 | 无设备；构建无编译；截图用 `timeout -k` 包 |

单 lane 单 writer，不需要 worktree。**禁**在 `pi-hub-android/` 落任何改动。

## 4. 已通过验证的可用入口（省一轮摸索）

```bash
# hub 在跑（systemd 用户服务，端口 6768）
curl -s --noproxy '*' http://127.0.0.1:6768/v1/health      # 需鉴权 ⇒ unauthorized 属正常
cd ~/pi-hub-suite/pi-hub && node bin/pi-hub.mjs web-login   # 打印一次性码 + http://127.0.0.1:6768/#code=XXXX
# 真 SPA 截图：无头 Firefox（本机只有 firefox，无 chromium），必须 --no-remote + 独立 profile
timeout -k 5 120 firefox --headless --no-remote --profile "$(mktemp -d)" \
  --window-size=1440,900 --screenshot=/tmp/pi-hub-web-r5/01-open.png "http://127.0.0.1:6768/#code=XXXX"
# 上一轮的静态夹具截图脚本（真实 style.css + markdown.js）：
bash .pi/plans/web-audit/shots/shoot.sh
```

截图/证据目录：`/tmp/pi-hub-web-r5/`（本仓）与 `/tmp/dsh-ref/`（参考端）。真 SPA 拿不到就退回夹具 + 在 `DSH-DIFF.md`/`REPORT.md` 写 `SKIP` 理由，不许拿夹具冒充实测。

## 5. DeepSeek Harness 参考端（差分测试口径）

- 装法：`npx -y @deepseek-ai/dsh web --no-open`（默认 `127.0.0.1:3080`；装到临时前缀，不许污染本仓 `node_modules`）。
  来源：<https://github.com/deepseek-ai/deepseek-harness>、<https://deepseek-harness.github.io/deepseek-harness/>、<https://deepwiki.com/deepseek-ai/deepseek-harness/6-web-ui>。
- 真跑工具调用需要 DeepSeek API key：**没有就直接读它的 UI 源码**（装下来的包里 React 组件）作为参考行为依据，截图只覆盖登录态外壳，并在文档写清「哪些是实测、哪些是读码」。
- 差分只看**交互范式**（能不能收起、空占位怎么处理、展开显示几段），不照抄品牌/配色；本仓「零依赖手写 DOM」的架构不改。

## 6. 验收（可复跑，L1 回报必须贴这些的原样输出）

```bash
cd ~/pi-hub-suite/pi-hub
bash .pi/plans/hub-gaps/gate.sh --lane webui      # 期望 RESULT: PASS
bash .pi/plans/hub-gaps/gate.sh --all             # 期望 fails=0 skips=0 RESULT: PASS
bash .pi/plans/hub-gaps/gate.sh --selftest        # 期望本 gate 会红
node -e '...'  # 或直接：真会话 history 里 toolCalls[0].args !== null
```

产物：`.pi/plans/web-r5/DSH-DIFF.md`（差分台账）、`.pi/plans/web-r5/REPORT.md`（改了什么/证据/未做记账）、`/tmp/pi-hub-web-r5/*.png`。
