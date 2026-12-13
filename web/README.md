# web/：pi hub 的浏览器端

原生 ES module 单页应用（无框架、无 CDN、无运行时依赖）。本目录是**源码**；
`web/dist/` 是由 `web/scripts/build.mjs` 生成的构建产物，**不入库**（`.gitignore`），发布前构建。
构建/打包工具住在 `web/scripts/` 里（decouple-r3 起 web 自包含）；仓根 `scripts/build-web.mjs` /
`scripts/pack-web.mjs` 只剩 ≤30 行薄壳，供既有入口（package.json / 测试 / CI）不断链。

```bash
node web/scripts/build.mjs            # web/ → web/dist/
node web/scripts/build.mjs --check    # 临时目录重建并与 web/dist 逐字节比对（漂移/缺失 exit 1）
node test/web-build.mjs               # 构建契约测试（可重复性 / ?v= / modulepreload / --check）
node test/web-modules.mjs             # 模块结构门（入口 ≤400 行 / 模块 ≤800 / 无环 / 无孤儿 / 不 import ../src）
node test/web-compose.mjs             # 输入缓冲区纯逻辑（草稿键 / 附件按会话隔离）
node test/web-drafts.mjs              # 真 Firefox：切会话后文字 + 附件按会话保留（--selftest 阴性控制）
```

## 本目录就是一个独立包（decouple-r4）

- `package.json` 的 `name` = `pi-hub-web`，`files` 只有 `dist/`；`tag v*` 的 CI 构建后 `npm pack ./web`
  并附 Release（`pi-hub-web-<ver>.tgz`），npm 正式发布人工 `npm-pub`。
- 版本可独立于根包（`serverMin` ≤ 根包 version 即可）；`piHub.protocolVersion` 必须等于
  `protocol.generated.js` 的 `PROTOCOL_VERSION`（`test/web-build.mjs` 机检）。
- `protocol.lock.json` 记录这份产物是从哪一版契约（包版本 / 协议代 / 契约 sha256）生成的，
  `--write` 与生成物一起写、`--check` 逐字节核对。
- `dist/` 必须自包含：无 `node:` import、无逃出产物目录的相对引用、`.build.json` 清单 = 实际文件集合。

模块清单**不手写**：构建器从入口 `app.js` 的 `import "./x.js"` 图递归发现，产物逐个补齐并打 `?v=`。

`--src <dir>` / `--out <dir>` 可覆写输入输出目录；`--quiet` 只在失败时出声。

## dist 契约（C-DIST，服务端只认这一份契约）

| 路径 | 说明 |
|---|---|
| `dist/index.html` | 入口；`/style.css?v=<sha10>`、`/app.js?v=<sha10>`，并展开 modulepreload |
| `dist/app.js` | 入口薄壳；`./state.js?v=<sha10>` 等静态 import 已由构建注入版本串 |
| `dist/*.js` | 入口 + 域模块（`state` / `net` / `sessions` / `messages` / `timeline` / `composer` / `panels` / `dialogs` / `actions`）+ 纯函数模块（`compose` / `model` / `markdown` / `stream`）+ 生成常量 `protocol.generated.js`；清单从 import 图自动发现 |
| `dist/style.css` `sw.js` `manifest.webmanifest` `tutorial.html` `icons/*` | 原样拷贝 |
| `dist/.build.json` | `{version, files:{相对路径: sha256 全串}}`；**无时间戳**，同一份源码两次构建逐字节相同 |

版本串 = 目标文件 sha256 前 10 位；注入顺序是 import 图的拓扑序：叶子模块先算哈希 → 每个模块的
`from "./x.js"` / `import("./x.js")` 注入 `?v=` 后再算自己的哈希 → index.html 的
`href|src="/x.css|js"` 注入并把 `<!--__PRELOADS__-->` 展开成入口静态 import 的 `<link rel="modulepreload">`
→ 最后算 index.html 哈希（只进 `.build.json`）。`sw.js` 与 `manifest.webmanifest` 内容不改。

`--check` 用于发布前和 CI：`package.json` 的 `prepublishOnly` 会先构建，所以 `files` 里发布的
`web` 一定带新鲜 `web/dist`。

## 独立发布（pi-hub-web 包，decouple-r2 C-WEBPKG）

`web/package.json` 把本目录声明成独立 npm 包 `pi-hub-web`：`files:["dist/"]`、零依赖、`type:"module"`，
**只发构建产物**（`web/` 源文件与工具链不进包）。兼容边界写在 `piHub:{protocolVersion, serverMin}` 里：
网页消费的契约版本必须等于 `protocol/endpoints.json` 的 `protocolVersion`，`serverMin` = 发布时服务端版本
（只增字段不算破坏）。两者由 `bash .pi/plans/decouple-r3/gate.sh --lane w` 机检。服务端解析顺序（`src/static.mjs` 的 `pickWebRoot`）：

```
PI_HUB_WEB_ROOT（显式） > <pkg>/node_modules/pi-hub-web/dist > <pkg>/../pi-hub-web/dist（hoisted）
                        > <repo>/web/dist > <repo>/web
```

```bash
node web/scripts/pack-check.mjs --check   # 构建 → npm pack（临时目录，不出网）→ 解 tar 断言：
                                    # 只含 package/dist/** + 元数据、三件必需文件在、.build.json sha256 一致
```

外置部署（同源反代）见 `docs/WEB-SURFACE.md`。篡改包内任何 dist 文件都会被 `--check` 的哈希断言拒绝。

## 换工具链（Vite + Vue 3）的接缝

接缝就是上面的 dist 契约，**不是**本目录的文件结构：

- Vite 直接 `build.outDir = web/dist` 即可；`index.html` 保留根作用域同名入口。
- 服务端（`src/static.mjs`）只做「root 目录子树 + 扩展名白名单」的哑托管，**不需要任何改动**；
  它不解析构建工具、不认识具体文件名，只按 root 下的路径与扩展名给文件。
- 需要保留的形态：`sw.js` 与 `manifest.webmanifest` 在**根作用域**（`/sw.js`、`/manifest.webmanifest`），
  其余资产落在子路径。

约束（CSP 与运行环境强制，换工具链也要守）：

- **无内联脚本、无 `eval`**：CSP `script-src 'self'`，构建产物不能注入内联 `<script>`。
- `markdown.js` 的转义责任在**应用层**（渲染到 DOM 前自行转义），不靠服务端清洗。
- Service Worker 只缓存外壳、不缓存 `/v1` 响应——这是 `sw.js` 的内容约束，与本构建器无关，但产物必须原样保留。

## dev 不构建时的回落

没有 `web/dist` 时服务端回落到本目录直出源码（由 lane S 的 `src/static.mjs` 实现）：此时
`<!--__PRELOADS__-->` 只是 HTML 注释、引用不带 `?v=`，服务端对这些响应走 `no-cache`。
改了 `web/` 下任何文件后记得 `node scripts/build-web.mjs`，否则 `--check` 会红。
