# web/：pi hub 的浏览器端

原生 ES module 单页应用（无框架、无 CDN、无运行时依赖）。本目录是**源码**；
`web/dist/` 是由 `scripts/build-web.mjs` 生成的构建产物，**不入库**（`.gitignore`），发布前构建。

```bash
node scripts/build-web.mjs            # web/ → web/dist/
node scripts/build-web.mjs --check    # 临时目录重建并与 web/dist 逐字节比对（漂移/缺失 exit 1）
node test/web-build.mjs               # 构建契约测试（可重复性 / ?v= / --check）
```

`--src <dir>` / `--out <dir>` 可覆写输入输出目录；`--quiet` 只在失败时出声。

## dist 契约（C-DIST，服务端只认这一份契约）

| 路径 | 说明 |
|---|---|
| `dist/index.html` | 入口；`/style.css?v=<sha10>`、`/app.js?v=<sha10>`，并展开 modulepreload |
| `dist/app.js` | `./model.js?v=<sha10>` 等静态/动态 import 已由构建注入版本串 |
| `dist/model.js` `compose.js` `markdown.js` | 纯逻辑模块，保持相对 import |
| `dist/style.css` `sw.js` `manifest.webmanifest` `tutorial.html` `icons/*` | 原样拷贝 |
| `dist/.build.json` | `{version, files:{相对路径: sha256 全串}}`；**无时间戳**，同一份源码两次构建逐字节相同 |

版本串 = 目标文件 sha256 前 10 位；注入顺序是拓扑两遍：三个叶子模块先算哈希 → app.js 的
`from "./x.js"` 与 `import("./x.js")` 注入 `?v=` 后再算 app.js 哈希 → index.html 的
`href|src="/x.css|js"` 注入并把 `<!--__PRELOADS__-->` 展开成三个 `<link rel="modulepreload">`
→ 最后算 index.html 哈希（只进 `.build.json`）。`sw.js` 与 `manifest.webmanifest` 内容不改。

`--check` 用于发布前和 CI：`package.json` 的 `prepublishOnly` 会先构建，所以 `files` 里发布的
`web` 一定带新鲜 `web/dist`。

## 独立发布（pi-hub-web 包，decouple-r2 C-WEBPKG）

`web/package.json` 把本目录声明成独立 npm 包 `pi-hub-web`：`files:["dist/"]`、零依赖、`type:"module"`，
**只发构建产物**（`web/` 源文件与工具链不进包）。服务端解析顺序（`src/static.mjs` 的 `pickWebRoot`）：

```
PI_HUB_WEB_ROOT（显式） > <pkg>/node_modules/pi-hub-web/dist > <pkg>/../pi-hub-web/dist（hoisted）
                        > <repo>/web/dist > <repo>/web
```

```bash
node scripts/pack-web.mjs --check   # 构建 → npm pack（临时目录，不出网）→ 解 tar 断言：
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
