# Web 面部署契约（decouple-r1）

服务端**不认识任何 web 文件名**：静态托管是「目录子树 + 扩展名白名单 + 哑托管」，`/v1/web/*`
的 8 条路由收在 `src/web-surface.mjs`。换构建工具链（Vite/Vue/任意）只改 `web/` 产物，不改 `src/`。

## 1 两个环境变量

| 变量 | 取值 | 语义 |
|---|---|---|
| `PI_HUB_WEB` | 未设 / 任意非 `off` | 正常提供 web 面（静态文件 + `/v1/web/*`） |
| | `off` | **纯 API 部署**：`/`、`/index.html`、所有静态文件、`/v1/web/*` 全部 404；其余 `/v1` 照常 |
| `PI_HUB_WEB_ROOT` | 目录路径 | 静态 root。显式给出时最优先（相对路径按进程 cwd 解析） |

root 优先级：`PI_HUB_WEB_ROOT` > `<repo>/web/dist`（存在时）> `<repo>/web`。
每次请求现读 env，进程内切换/多实例验证不需要重启。

## 2 静态托管规则（C-ROOT）

- `/` 与 `/index.html` → root 下的 `index.html`；其余 pathname 解析到 root 子树内，原样下发。
- **扩展名白名单**：`.html .htm .js .mjs .css .svg .png .jpg .jpeg .webp .ico .json .webmanifest
  .woff2 .woff .ttf .txt .md`；不在表里一律 404（如 `.sh`、`.pdf`）。
- 安全硬线：`..` 段、NUL、反斜杠、绝对路径、目录、`realpath` 逃出 root（symlink）→ 404；
  不列目录、不兜底 index、错误不回绝对路径。`/v1` 前缀交给 API 路由，其余 GET/HEAD 全归静态面。
- 缓存/CSP 不变：HTML 与 `sw.js` 恒 `no-cache`；文本类裸 URL 走 ETag/304；`?v=` 命中当前内容哈希
  → `public, max-age=31536000, immutable`；`vary: accept-encoding` + br/gzip 预压缩协商保留。
  **服务端不再注入 `?v=`**：版本串由构建产物自己写死（见 `pi-hub/web/README.md` 的 C-DIST 契约）。

## 3 dist / 源目录回落

- 开发：不跑构建，root 反正落到 `web/` 源目录，`/index.html /app.js /style.css /tutorial.html` 直接可用。
- 发布：`scripts/build-web.mjs` 产出 `web/dist/`（不入库，`prepublishOnly` 构建），存在即优先。
  `web/dist` 里 `index.html` 引用写成 `/style.css?v=<sha10>`、`/app.js?v=<sha10>`，`sw.js` 与
  `manifest.webmanifest` 必须在 dist 根（PWA scope / CSP 无内联脚本）。
- 想换 Vue/Vite：把工具链输出对齐 C-DIST（`dist/index.html` + 根作用域 `sw.js`/`manifest` + 子路径资产），
  服务端零改动。

## 4 纯 API 部署示例

```bash
# 只跑 API（反向代理/网关只转发 /v1）：web 面整体下线，缩掉浏览器的攻击面
PI_HUB_WEB=off PI_HUB_HOST=127.0.0.1 PI_HUB_PORT=6768 pi-hub

curl -s http://127.0.0.1:6768/v1/health -H "Authorization: Bearer $TOKEN"   # 200
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:6768/            # 404
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:6768/v1/web/session # 404
```

自定义静态目录（CDN 前置 / 容器只挂产物）：

```bash
PI_HUB_WEB_ROOT=/srv/pi-hub-web pi-hub     # 该目录下任何白名单扩展名文件都可被托管
```

`PI_HUB_WEB=off` 时 `PI_HUB_WEB_ROOT` 无意义（静态面整体 404）。
