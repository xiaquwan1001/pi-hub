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
- 发布：`web/scripts/build.mjs` 产出 `web/dist/`（不入库，`prepublishOnly` 构建），存在即优先；
  仓根 `scripts/build-web.mjs` 只是同一实现的薄壳（web 自包含，decouple-r3）。
  `web/dist` 里 `index.html` 引用写成 `/style.css?v=<sha10>`、`/app.js?v=<sha10>`，`sw.js` 与
  `manifest.webmanifest` 必须在 dist 根（PWA scope / CSP 无内联脚本）。
- 想换 Vue/Vite：把工具链输出对齐 C-DIST（`dist/index.html` + 根作用域 `sw.js`/`manifest` + 子路径资产），
  服务端零改动。
- 模块结构由 `test/web-modules.mjs` 机检（入口 ≤400 行、模块 ≤800 行且存量按冻结基线只许缩、import 图无环、
  无孤儿、`web/**` 不 import `../src`）：拆模块不是为了好看，是为了让这条门能钉住「耦合长回来」。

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

## 4b 外置部署（同源反代，decouple-r2 C-WEBPKG）

web 可以单独发版：`pi-hub-web` 包只含 `dist/`，装到任意位置后把 hub 的静态面整体关掉，静态与 API 同域拼装：

```nginx
server {
  listen 443 ssl;
  root /srv/pi-hub-web/dist;              # npm install pi-hub-web 的 dist，或 PI_HUB_WEB_ROOT 指的目录
  location / { try_files $uri =404; }     # 静态面：与 hub 同源（cookie/CSRF/CSP/PWA scope 都不变）
  location /v1/ {
    proxy_pass http://127.0.0.1:6768;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_buffering off;                   # 必须：SSE 逐帧下发，缓冲会把事件攒到断线才一起吐
    proxy_read_timeout 300s;
  }
}
```

```bash
PI_HUB_WEB=off PI_HUB_HOST=127.0.0.1 PI_HUB_PORT=6768 pi-hub   # hub 只出 API，静态面整体 404
```

升级顺序：先 `npm install pi-hub-web@<ver>`（或换 root 目录软链）→ Nginx `reload` 前 `curl` 抽查新
`/index.html` → 再动 hub（web 与 server 版本解耦，可单独回滚 web）。

### 4c 独立发布契约（decouple-r4）

- **载体**：`pi-hub-web@<ver>` 只含 `dist/`；`tag v*` 的 CI `pack` job 会 `node web/scripts/build.mjs`
  后 `npm pack ./web`，把 `pi-hub-web-<ver>.tgz` 与根包、协议包一起挂到 GitHub Release
  （npm 正式发布仍走人工 `npm-pub`，token 不进 CI）。
- **版本**：web 包版本 = `web/package.json#version`，与根包 `version` **不必相同**；同版本只是本仓发版习惯。
  服务端升级不得要求 web 同版本，只要求两边的 `protocolVersion` 兼容。
- **兼容声明可机检**：`web/package.json#piHub` 的 `protocolVersion` 必须等于生成物
  `web/protocol.generated.js#PROTOCOL_VERSION`（`test/web-build.mjs`），`serverMin` ≤ 根包 `version`
  —— 后者是「旧 hub 缺端点」的兜底声明，不是同发约束。
- **vendoring 记录**：`web/protocol.lock.json` 写明 `packageVersion` / `protocolVersion` /
  `contractSha256`；升级 = 改 lock（由生成器写）+ 重生成，一次 diff 可审。
- **产物自包含**：`dist/` 内不得出现 `node:` import、不得引用逃出产物目录的相对路径，
  `.build.json` 的文件清单必须等于实际文件集合（`test/web-build.mjs` 的 W2 段）。

## 5 解耦回归

改服务端/静态面前跑 `bash scripts/gate.sh --fast`（`--all` 追加 web-routes/web-surface/web-build/web-auth/web-render + 冒烟；`web-render` 用本机无头 Firefox 真开一次页面，抓运行时报错，缺 Firefox ⇒ 77）；
`node scripts/check-decouple.mjs --selftest` 是门的坏样本自证（源码塞 `app.js`、off 放行 `/`、白名单放行 `.sh`、files 少一层、D3 跑不起来 —— 全必红）。

- D1 服务端源码不认 web 资产名（例外只 `src/static.mjs` / `src/web-surface.mjs`）；D2 除 `static.mjs` 外不自己拼 `web/` 读盘。
- D3 `PI_HUB_WEB=off` 下 `/`、`/index.html`、`/app.js`、`/style.css`、`/v1/web/session` 全 404，而 `/v1/health` 200。
- D4 白名单外扩展名 / `..` 穿越 / symlink 逃逸 / root 优先级（全量回归仍由 `test/web-routes.mjs` 覆盖）；D5 发布包 `files` 覆盖 protocol/web/docs/bin/src/systemd。
- 退出码 0/1/77：77 = 环境前提缺失（缺 android 源码、缺 slots、未 `npm i`），是灰不是绿（规则 30）。
  依赖预检是集合探测：`pi-mailbox` / `pi-session-integrity` **任一**解析不到 ⇒ 开跑前就 77（2026-12-12 实测，r14 H-6）。
