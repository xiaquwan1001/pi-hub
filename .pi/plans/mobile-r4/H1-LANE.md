# H1-web lane 记录（mobile-r4 / Batch 1）

> 角色：worker，唯一写者。cwd `pi-hub/`。边界见 `PLAN.md` §3：`src/server.mjs`、新增 `src/static.mjs`、
> `src/web-auth.mjs`、`src/update-check.mjs`、`web/**`、`test/{web-routes,web-auth,update-check}.mjs`、`README.md`。
> 未动 `package.json`（N1 独占）、未 `git commit`、未装依赖、未操作设备。

## 1. 本次会话实际动作

进入时工作区已有本 lane 的产物（15:08–15:15 生成、未提交、未跟踪），三个测试与 gate 已全绿；
缺的是 **README「网页界面」/「更新检查」两段、`PI_HUB_WEB_TTL_MS` 环境变量行、五个新路由的 API 表行**。
本次补齐 README（唯一编辑），并逐条复核下列实现与契约一致后重跑全部验收命令。

## 2. 文件与契约映射

### `src/static.mjs`（新增，148 行）

- `WEB_ROOT` 相对本模块定位（`node_modules` 安装后同样成立）。
- `MIME_BY_EXT` 唯一持有 mime 表（`server.mjs` 的 `/v1/files` 也从这里取，避免两份表漂移），
  补齐 `.js/.mjs/.css/.webmanifest/.svg/.png`；`mimeForFile()` 未知扩展回落 `application/octet-stream`。
- `CONTENT_SECURITY_POLICY` 常量即 PLAN 指定串，原样下发。
- 路由：`EXACT_ROUTES` 六条（`/`、`/index.html`、`/app.js`、`/style.css`、`/manifest.webmanifest`、`/sw.js`）
  + `ICON_ROUTE = /^\/icons\/[A-Za-z0-9][A-Za-z0-9._-]*$/`。**白名单而非路径拼接**：`..`、绝对路径、
  未登记名一律拿不到文件；`resolveStaticPath()` 仍再复核 `..`/`isAbsolute`/`\0`（防未来改表引入穿越）。
- `serveStatic()`：`realpathSync` 后要求落在 `realpath(WEB_ROOT)` 子树（符号链接出界 = 404，不泄漏是否存在）；
  非普通文件、读失败同样 404；`ETag = "<size16>-<mtimeMs16>"`，`If-None-Match` 命中（含 `*`）→ `304` 空 body；
  `cacheControlFor()`：`.html` → `no-cache`，其余 `public, max-age=300`；HTML/JS/MJS 附 CSP + `referrer-policy: no-referrer`；
  全量响应带 `x-content-type-options: nosniff`，404 带 `cache-control: no-store`。

### `src/web-auth.mjs`（新增，159 行）

- `PI_HUB_WEB_TTL_MS` 覆盖 TTL（默认 30 d），`WebAuth` 支持 `ttlMs` 注入给测试用假时钟。
- `POST /v1/web/login`：`timingSafeEqual` 比对主令牌（长度不等直接 false，不泄漏长度）；
  `AUTH_DISABLED` 时 `login()` 返回 `{ok:true, disabled:true}` 且**不建会话**（server 端回 `{ok:true,authDisabled:true,expiresAt:null}`）。
- cookie：`pihub_session=<32 B base64url>; HttpOnly; SameSite=Strict; Path=/; Max-Age=<ttl>`，https（含 `x-forwarded-proto`）才加 `Secure`；
  `clearSessionCookie()` 同名 + `Max-Age=0`。
- 内存表 key 是 `sha256(session)`，value `{expiresAt, csrf}`；**不存明文 session**（单测逐条断言）。
- CSRF：`csrf` 为 32 B base64url、与会话一一绑定（double-submit），`verifyCsrf()` 用常量时间比较；
  cookie 鉴权下非 GET/HEAD 缺头/不匹配 → `403 {code:"csrf"}`。
- 登录限速：每 IP 60 s 窗口 10 次，第 11 次 `429 rate_limited`；按 IP 隔离、窗口过后恢复。
- 过期会话在读取时清理。

### `src/update-check.mjs`（新增，218 行）

- `compareVersions(a,b)`：`x.y.z` + 可选 `-pre`，`-pre` 小于同号正式版；`-pre` 段逐段比（数值段按数值、`alpha < alpha.1`、数字段 < 字母段）；
  坏输入不抛（返回 0）。`tagToVersion()` 去 `v` 前缀、回落 `name` 字段。
- `getUpdateInfo({fetchJson, now})` 形状严格按 PLAN C4：`{checkedAt, source, error, server:{current,latest,url}, android:{current,latest,url}}`，
  缓存 1 h（缓存命中时 `checkedAt` 保持首次检查时间）。
- 取数顺序：`spawn("curl", ["-fsS","--max-time","8",url])`（`env` 继承宿主 → `HTTPS_PROXY`/`HTTP_PROXY` 生效）
  → 失败再 `https.get` 直连兜底 → 双失败 `error` 字符串（含 curl/https 两边原因），**永不抛、永不 500**，`latest:null`。
- 两仓独立失败隔离：单仓失败不影响另一仓的 `latest`。
- `current` 取本包 `package.json` 的 `version`（唯一真源）；`android.current` 由 `?android=` 回填，缺省 `null`。

### `src/server.mjs`（改）

- 静态路由在**鉴权之前**（登录页不能要求 cookie）；`serveStatic()` 未命中返回 false 继续走 `/v1`。
- 三个 web 路由 + `GET /v1/update?android=` 位于 `/v1/pair/*` 之前、通用鉴权之前（登录/logout/csrf/session 自带判定）。
- 鉴权优先级（`authenticate()`）：Bearer 主令牌 > 设备令牌 + 完整签名 > Web cookie。
  - 带了 Bearer/签名头就只按它判，**失败不回落 cookie**（否则错令牌被静默降级）。
  - cookie 路径：`webAuth.session()` 有效后，非 GET/HEAD 必须 `verifyCsrf()`，否则 `403 {code:"csrf"}`。
  - 登录限速用 `clientIp()`；`/v1/web/login`、`/logout`、`/session`、`/csrf` 均在 `bufferBody` 之后（`req.rawBody` 已存在），
    上传的 32 MB buffer 逻辑未动（`/v1/upload` 上限与 `MAX_BODY` 分支保持原样）。
- CSP 由 `static.mjs` 对 HTML/JS 响应统一下发（不新增 body 处理）。

### `web/**`（新增）

| 文件 | 说明 |
|---|---|
| `index.html` | 登录屏 + 聊天屏 + 会话抽屉三块骨架；`manifest`/`icon`/`apple-mobile-web-app-*`；无内联脚本 |
| `app.js`（1298 行） | 原生 ES module：cookie 鉴权 + 自动取 `x-pi-csrf`（GET 不带），SSE（`EventSource`）+ 重连，自研 markdown 轻渲染（代码块整体 `escapeHtml`、inline 只放行白名单标签），思考折叠、工具卡片合并、模型/推理强度选择、图片与文档上传（`/v1/upload`）、用量/上下文条、停止 |
| `style.css`（12 KB） | 暗色为主，`100dvh` + `env(safe-area-inset-*)`，无外部字体/图标 |
| `manifest.webmanifest` | `name`/`short_name` `pi hub`、`start_url` `/`、`display standalone`、`theme_color #0f1115`、`icons/icon.svg` maskable |
| `sw.js` | 只缓存外壳（`/`、`/index.html`、`/app.js`、`/style.css`、manifest、icon），网络优先失败回落；`/v1/*` 与非 GET 完全不碰 |
| `icons/icon.svg` | 单文件 SVG（any + maskable） |

无 CDN、无框架、无构建步骤；`web/*.js` 过 `node --check`。

### `README.md`（改，本次编辑）

- 新增 `## 网页界面`（启动、登录/令牌、CSRF、PWA 安装、界面能力、静态资源与缓存/CSP 口径）。
- 新增 `## 更新检查`（C4 响应示例、`?android=` 回填、1 h 缓存、200 + `error`、curl→https 顺序与 `HTTPS_PROXY`/`HTTP_PROXY` 继承）。
- 环境变量表 + `PI_HUB_WEB_TTL_MS`（`2592000000` = 30 天）。
- API 表 + 5 行：`POST /v1/web/login`、`GET /v1/web/session`、`POST /v1/web/logout`、`GET /v1/web/csrf`、`GET /v1/update`。
- 未写死家目录/真机 serial（用 `<主机地址>` 占位）；无外链 CDN。

### `test/{web-auth,web-routes,update-check}.mjs`（新增）

- `test/web-auth.mjs`（34 断言）：cookie 属性、https/Secure、建会话/错令牌、32 B base64url、只存 sha256、CSRF 正反例、logout 幂等、TTL、限速、`AUTH_DISABLED`。
- `test/web-routes.mjs`（42 断言）：`createHubServer` + `fetch` 打本机临时端口（非公网）；静态 6 条 + SVG 的 mime/CSP/缓存/304；
  `resolveStaticPath` 与 4 条真实穿越请求（`..`、`/..%2f..`、`%2e%2e`、`/icons/../../package.json`）都拿不到文件；
  鉴权优先级（bearer 优先、坏 bearer + 好 cookie → 401、cookie 不是主令牌 → `/v1/devices` 403）、CSRF 403/放行、`/v1/update` 形状、登录 429。
- `test/update-check.mjs`（34 断言）：`compareVersions` 全边界（含 `-pre` 与反对称）、`tagToVersion`、C4 形状、缓存命中/过期、双仓失败隔离、全失败不抛。

## 3. 验收命令与结果（本会话实测）

```
cd /home/xuqianhui/pi-hub-suite/pi-hub
for f in src/*.mjs web/*.js bin/*.mjs; do node --check "$f" || exit 1; done   # exit 0
node test/web-auth.mjs        # exit 0 — 34 PASS / WEB-AUTH: OK
node test/web-routes.mjs      # exit 0 — 42 PASS / WEB-ROUTES: OK
node test/update-check.mjs    # exit 0 — 34 PASS / UPDATE-CHECK: OK
bash .pi/plans/hub-gaps/gate.sh --all   # exit 0 — fails=0 skips=0 RESULT: PASS
```

补充手工核（临时端口 6799，已停）：`GET /` → 200 `text/html`, 含 `<!doctype html>`；
`GET /app.js` → 200 `text/javascript`, `cache-control: public, max-age=300`, 有 `etag`, 有指定 CSP；
`GET /icons/..%2f..%2fpackage.json` → 401（未命中静态白名单，落到鉴权）；`POST /v1/web/login` 错令牌 → 401。

## 4. 待裁定 / 注意

1. **`/v1/update` 在鉴权之后**：客户端要带 Bearer/设备签名（客户端本来就有），好处是不对外泄漏本机版本。
   若产品口径要求「未鉴权也能问版本」，需 L0 改契约——本 lane 不改。
2. **本机 6768 上的常驻 hub 是旧进程**（`GET /` 仍 401，静态路由未加载）。我没重启它（不属本 lane 边界）；
   需要看网页效果时由 L0/用户重启 `systemctl --user restart pi-hub` 或 `node bin/pi-hub.mjs serve`。
3. **`AUTH_DISABLED` 下不建会话**：登录直接放行、`/v1/web/session` 回 `authDisabled:true`，前端据此进主界面；
   CSRF 在无会话时不下发（也无需，因为 cookie 路径不成立）。这是 PLAN「AUTH_DISABLED 时直接放行并说明」的落地方式。
4. **`source` 字段恒为 `github`**：C4 允许 `github|npm`，实现只走 GitHub API；`npm` 值保留未用（客户端以 hub 为唯一更新源，无影响）。
5. **工作区有其它 lane 的未提交文件**（`package.json`/`.npmignore` 属 N1，`src/{otp,totp,proxy-auth}.mjs` 与对应 test 属 AUTH-*）。
   本 lane 未触碰、未 `git add`；提交由 L0 汇总时逐个 add。
