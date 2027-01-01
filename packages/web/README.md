# pi-hub 网页端（packages/web）

pi-hub 的浏览器端 SPA 源码与构建脚本；repo-slim-r1 G1 起并入 `pi-hub-server/packages/web/`，构建产物 `dist/` 随 server npm 包发布。旧独立仓 [xiaquwan1001/pi-hub-web](https://github.com/xiaquwan1001/pi-hub-web) 不再作为源码副本，仅保留历史。

- **只随 server 发布构建产物 `dist/`**：`package.json#files` 仍是 `["dist/"]`（仅用于 `npm pack` 布局断言）；独立 npm 包 `pi-hub-web` 不再发布，包里没有源码、没有构建工具链。
- 原生 ES module 单页应用：无框架、无 CDN、零运行时依赖。
- i18n 三档语言：`follow`（跟随系统）/ `zh-CN` / `en`，默认 `follow`。
- **T7 / D10（2026-12-27）**：本目录是**唯一第一方客户端业务实现**（状态机/SSE/渲染/i18n/会话交互全在此）；安卓退为薄壳 APK + L3 薄层，WebView 直接加载本目录产物（同源页面），薄壳不内嵌/不复制业务源码。L3 能力（Keystore token/TLS pin/外部分享入/分享出口/TTS/返回/安全区）清单见套件根 `docs/archive/maintenance-slim-r2/T7-L3-INVENTORY.md`。

## 怎么用（服务端已带 / 显式挂载）

**新用户不需要单独安装网页包**：`npm i -g pi-hub-server@latest` 已带上 `packages/web/dist`（server `package.json#dependencies` 不再声明 `pi-hub-web`）；
服务端 `src/static.mjs` 按下列顺序解析 web root：

```
PI_HUB_WEB_ROOT（显式，最优先）
  > <server>/packages/web/dist             （server 自带构建产物）
  > <server>/packages/web                  （源目录 dev 兜底）
  > 旧单仓布局兜底（仅历史兼容，不是发布路径）
```

**在 server 之外显式挂载**（容器 / 反代 / 多实例，指向另一份 C-DIST 产物目录即可）：

```bash
PI_HUB_WEB_ROOT=/srv/pi-hub/dist pi-hub start
```

- 无 web 形态也合法：服务端 `/v1/health` 照常 200，静态面明确 404（`pi-hub-server/scripts/check-pack-install.mjs` R2 实测）；
  `PI_HUB_WEB_ROOT` 指 `dist` 时静态面 200（R3 实测）。
- 外置同源反向代理（nginx root 指向 `dist/`、`PI_HUB_WEB=off` 只出 API）见服务端文档
  [WEB-SURFACE.md](https://github.com/xiaquwan1001/pi-hub/blob/master/docs/WEB-SURFACE.md)；
  `PI_HUB_WEB=off` 时 `/`、`/index.html`、`/v1/web/*` 全部 404。

## 按会话 ID 查找

「复制会话索引信息」会把 `title:` 放在第一行，标题最多保留 12 个汉字的宽度（24 个 ASCII 字符），超长时另加 `…`。第二行是完整的 `pi --session <id>`；没有标题时只复制命令。

把索引粘贴到新会话开头后，可以直接在 UUID 后接中文追问，也可以加空格或换行再写。未命名会话沿用索引中的标题，再次复制只保留一层 `title:` 和当前会话的恢复命令。原消息和手动设置的会话名不变。

打开抽屉搜索框右侧的「高级」。默认搜索标题和正文；粘贴完整 UUID、恢复命令或整段索引（也支持命令在前的旧格式）时，自动只查会话 ID。带追问的索引不会自动切到 ID 搜索。点 ID 搜索结果直接打开对应会话，不跳到提及该 ID 的消息。

只记得 ID 的一部分时，勾选「会话 ID」，至少输入 2 个字符，不区分大小写。可取消标题和正文，只查 ID，不扫描正文文件。

## 会话树

打开已有会话，点顶栏的分支图标，或在无附件的输入框单独发送 `/tree`。浏览和搜索不停止生成，也不改变会话。

- **对话**：实心点是当前路径，空心点是其他分支，当前节点有文字标记。「定位当前」清除搜索，展开当前路径并回到当前节点。**分支概览**只保留岔路、分支起止、标签和当前位置；**仅看提问**和**仅看标签**分别列出提问和有标签的节点；**全部节点**还可选工具结果、模型切换等。搜索跨视图匹配首行摘要、标签、工具名或条目 ID。树中的自定义通知只标记位置，正文不参与搜索、预览或回填。
- 点三角收起或展开一整枝。分支号按当前枝优先排列，例如 `2›1` 是第二枝下的第一枝。切换筛选或搜索会展开折叠项。
- 点节点预览，或在列表中按 ↑↓ 选中，← 收起或上溯段首，→ 展开或前往下一段（也可按 Ctrl/Alt 加左右键）。搜索框按 ↓ 进入结果。底部确认后才切换。选提问会回到这条之前，输入框为空时回填原文；选回答则从它之后继续。生成中会明确提示先停止。按返回或 Esc 关面板，不执行跳转。
- 跳转仍在**同一个会话**内，其他分支不删除，不撤销已执行的文件或工具操作，也不自动发消息。换位置后发送才写入新的后续；只跳转不发送时，重启后的位置取决于宿主是否保存。要另建会话仍用消息菜单里的分叉功能。

## 查看用量

- 顶栏饼图打开会话累计统计。当前上下文只显示服务端提供的估算值，回退后重新获取；未提供时不拿累计 tokens 代替。
- 首条有模型记录的答复，以及每次切换后的首条答复，都会在用量行开头标出实际调用的 `provider/model`。同一模型不重复显示，切换顶栏选项不会改写历史。
- 点回答下方的「用量」查看这一轮的合计。若有多次模型调用，可在弹窗中切换到单次请求，查看输入、输出、缓存、成本和该次请求的上下文。单次上下文按输入加缓存读写计算，不含输出，也不跨请求相加。
- 回答下方的用量行按整轮汇总（包含没有正文的工具调用轮），上下文取最后一次有效请求；纯工具轮只挂一行整轮汇总，不会给每个空正文消息各挂一行。
- 「Pi 轮数」只在会话累计面板显示，取服务端的助手消息数（包含工具调用轮）。未提供时不推算。
- 只统计有用量记录的请求。中断时的全零占位不计入；若本轮跨越已加载的历史边界，弹窗会标明仅统计已加载部分。

## 兼容边界

`package.json#piHub` 声明本包能跟哪种服务端/哪代契约配合：

```json
{ "protocolVersion": 1, "serverMin": "0.51.0" }
```

- `protocolVersion`：本包消费的契约代，必须等于 `packages/protocol/endpoints.json` 的 `protocolVersion`
  与 `protocol.generated.js#PROTOCOL_VERSION`。
- `serverMin`：本包要求的最低服务端版本（旧 hub 缺端点时的兜底声明），必须 ≤ 服务端当前版本；不是同发约束。
- `protocol.lock.json`：记录本份产物由哪一版契约生成（`package` / `packageVersion` / `protocolVersion` / `contractSha256`），
  由生成器与产物一起写、`--check` 逐字节核对。
- 跨仓机检：`node pi-hub-server/scripts/check-compat.mjs`（C3/C4/C5/C6 + `--selftest`）；
  逐代矩阵见 [PROTOCOL-COMPAT.md](https://github.com/xiaquwan1001/pi-hub/blob/master/docs/PROTOCOL-COMPAT.md)。

## i18n 与语言

- 档位 `follow` / `zh-CN` / `en`（默认 `follow`：系统语言首个 `zh*` → `zh-CN`，其余 → `en`）；
  设置面「语言」三档切换即时生效，不整页 reload；持久化 `localStorage["pihub.locale"]`；`<html lang>` 与 manifest 随 locale 更新。
- 键表：`i18n.zh-CN.js` / `i18n.en.js`（键集与占位符集合对称，确切数量以两表为准；`i18n/` 下是按域拆的片段：
  tutorial / rewind / attach-drop，其中 `i18n/tutorial.*.js` 是经典脚本，`tutorial.html` 离线 `file://` 也驱动得起来）。
- 回退链：当前 locale 表 → `zh-CN` 基准表 → key 本身（同一键只 warn 一次）；服务端错误按 `error.<code>` 本地化
  （不改服务端 `err.message`，`tOr` 兜底）；`[附件]` 等协议冻结文案不翻译。
- 格式化：`locale-format.js`（零依赖、`Intl`）统一日期 / 数字 / 百分比 / 金额 / 文件大小 / 相对时间；
  与安卓 `LocaleFormat.kt` 同口径（相对时间分档阈值两端逐值一致）。
- 门：`node pi-hub-server/scripts/check-i18n.mjs --web --strict-zero`（用户可见面硬编码 CJK 为 0）、
  `node pi-hub-server/test/web-i18n.mjs --selftest`。

## 从源码构建

源码只在 `pi-hub-server` 仓内；npm 包里**没有**源码。在 server 仓内改 `packages/web/` 后重建 `dist/`：

```bash
cd packages/web
node scripts/build.mjs             # 源码 → dist/（模块清单自动发现 + ?v= 哈希注入）
node scripts/build.mjs --check     # 临时目录重建并与 dist/ 逐字节比对（漂移/缺失 exit 1）
npm run pack:check                 # 构建 → npm pack（临时目录，不出网）→ 解 tar 断言布局与 .build.json sha256
```

- 产物自包含：`dist/` 内无 `node:` import、无逃出产物目录的相对引用、`.build.json` 文件清单 = 实际文件集合。
- `dist/` 约定（C-DIST，服务端只认这一份契约）：`dist/index.html`（`/style.css?v=<sha10>`、`/app.js?v=<sha10>` + modulepreload）、
  `dist/app.js`（入口薄壳）、`dist/*.js`（域模块 + 纯函数 + `protocol.generated.js`）、`dist/style.css` `sw.js`
  `manifest.webmanifest` `manifest.en.webmanifest` `tutorial.html` `tutorial.js` `icons/*`、`dist/.build.json`
  （`{version, files:{相对路径: sha256 全串}}`，无时间戳，两次构建逐字节相同）。
- 约束（CSP 与运行环境强制，换 Vite/Vue 工具链也要守）：无内联脚本、无 `eval`（`script-src 'self'`）；
  `markdown.js` 应用层转义；Service Worker 只缓存外壳、不缓存 `/v1`。
  `sw.js` 与 `manifest.webmanifest` 必须在 `dist` 根（PWA scope）。

## 许可

MIT，见 [LICENSE](LICENSE)（Copyright (c) 2026 Qianhui Xu）。
