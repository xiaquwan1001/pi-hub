# R1 诊断：手机访问 pi hub 网页版「加载极慢 / 几乎不加载」

> lane P1（只读）。禁改源码/配置、禁重启 hub、禁 adb。真机归 A1，本文所有数字均为**主机侧**实测（loopback / Funnel 公网面 / 走代理 / MagicDNS 四种路径分开写）。
> 采集时间 2026-12-07 21:16–22:05（+08:00）。临时产物在 `/tmp/pi-hub-webperf/`（`matrix.raw.txt`、`wf2.py`、`status.json`、`sess.json`）。

## 0 一句话结论

**主因不是前端体积，而是 Funnel 公网这条链路本身已经接近不可用**：443 端口到公网 Funnel 边缘的 TCP/TLS/TTFB 三段时间都在秒级且抖动极大（`/` TTFB 中位数 3.13 s，5 次里 2 次 20 s 超时；446 B 的小文件 4.81 s–10.92 s，5 次里 3 次直接超时），大响应吞吐掉到 262 B/s–21.7 KB/s。真浏览器实测（强制解析到公网边缘 IP）**120 s 内首屏没有 load，`#boot` 骨架一直在转**。前端「无压缩 + 5 层串行瀑布 + 363 KB 首屏」是放大器，不是扳机。

## 1 矩阵

| 编号 | 现象 | 锚点(file:行 / 命令) | 实测数字 | 影响 | 修复候选 |
|---|---|---|---|---|---|
| M1 | 四条路径 TTFB 差 4 个数量级 | `curl -w 'ttfb=%{time_starttransfer}'`（矩阵见 §5.1） | loopback `/` 0.55 ms；Funnel+代理 918 ms；Funnel 经 MagicDNS 6 ms；Funnel 真公网 3129 ms | 手机上实际走的是哪条，决定「能用」还是「不能用」 | 关 Funnel，改 tailnet-only serve |
| M2 | Funnel 真公网面大量超时 | `curl --noproxy '*' --resolve xuqianhui.tail7a2807.ts.net:443:103.84.155.217 ...` | `/` 5 次：2 次 20 s 超时，中位 3.13 s；`/app.js` 3 次全失败（<1 KB/s 持续 60 s；69 KB/90 s） | 首屏必然失败或极慢 | 见 M1 / M9 |
| M3 | 小文件也付秒级固定开销 | 同上，`/manifest.webmanifest`（446 B）×5 | 4.81 s、10.92 s 成功各 1 次；3 次 20 s 超时 | 每请求约 3–10 s 固定成本，与体积无关 | 减少请求数（合并模块/预加载）只能缓解，不治本 |
| M4 | 无压缩 | `src/static.mjs:73`、`src/static.mjs:140`；`curl -sSI ...` 无 `content-encoding` | 静态首屏 213,044 bytes → gzip 71,004 bytes（省 66.7 %） | 慢链路上多传 3 倍字节 | static 预压缩 + gzip/br |
| M5 | 首屏 5 层串行瀑布 | `web/index.html:13`、`web/index.html:262`、`web/app.js:5`~`web/app.js:7`、`web/app.js:3149`、`web/app.js:2549` | 真浏览器 loopback：css/app.js @29 ms → markdown/compose/model @50 ms → `/v1/web/session` @66 ms → csrf+sessions+models @87 ms → commands/reach/update @515 ms | 每层至少 1 个 RTT；M3 的固定成本 × 5 = 15–50 s | `<link rel=modulepreload>`、把 auth 判定与模块加载并行 |
| M6 | `/v1/sessions?limit=200` 首屏最大单响应 | `web/app.js:349`、`src/server.mjs:800` | 90,034 bytes（200 行 / 全局 1179），gzip 24,200 bytes | 单响应即占静态首屏 42 % | 首屏 limit=40 + 懒加载 |
| M7 | SW 网络优先，二次打开照样全走网络 | `web/sw.js:5`、`web/sw.js:31`、`web/app.js:3145` | `pihub-shell-v4`，fetch 先 `fetch(request)`，失败才回落缓存 | 慢网下「第二次打开」= 第一次 | 改 stale-while-revalidate（HTML 除外） |
| M8 | 缓存只有 5 分钟、文件名无哈希 | `src/static.mjs:73`、`src/static.mjs:67` | `max-age=300`，ETag 用 size+mtime | 5 分钟后每次回源重拉 213 KB | 内容哈希 + immutable |
| M9 | 对外只有 Funnel，tailnet 直连被自己关掉 | `~/.config/systemd/user/pi-hub.service:18`、`ss -ltnp` | 只监听 127.0.0.1:6768；`100.126.217.90:6768` 连接被拒（exit 7，0 ms） | 手机只能走公网 Funnel，绕不开 M2 | serve（tailnet-only）/ 反代 |
| M10 | 无直连路径，全靠 DERP 中继 | `tailscale status --json`、`tailscale netcheck` | 本机 relay=hkg、CurAddr 空；手机 relay=sfo、CurAddr 空；最近 DERP lax 160.7 ms | 「推断」DERP 中继的 TCP 抖动是本轮慢的物理底座 | 换网络/NAT 打洞、或换入口 |
| M11 | 登录统计：3 天日志里没有一次非回环 web 登录 | `journalctl --user -u pi-hub` | 38 次 `web session issued` 全部来源 127.0.0.1 | 「推断」手机侧从未成功完成网页登录（或只用 App token） | 打开 access log 才能定论 |
| M12 | 服务端冷启动串行耗时 | `src/server.mjs:1503`、`src/server.mjs:1929` | `/v1/models` 冷 507 ms，`/v1/commands` 冷 460 ms（热 <1 ms） | 叠在 M5 第五层 | 无害，但会放大首屏 |

## 2 问题清单

1. **入口路径（§2.1 必答）**：`tailscale serve status` 显示唯一对外入口是 `https://xuqianhui.tail7a2807.ts.net (Funnel on) |-- / proxy http://127.0.0.1:6768`；hub 只绑回环（`pi-hub.service:18`，`ss -ltnp` 只有 `127.0.0.1:6768`）。`100.126.217.90:6768` 直连被拒（curl exit 7）⇒ **手机侧最可能路径 = 公网 Funnel URL**。判据补充：项目自己的教程就是这么教的（`pi-hub-android/app/src/main/java/dev/pi/hub/Tutorial.kt:244` 写着 `tailscale funnel --bg http://127.0.0.1:6768  # 给公网`）。反证：`/v1/reach` 会把 funnel 标成可用候选，App 的地址选择器里 funnel 是难度最高的一档（`AddressPick.kt` 中 `"funnel" -> 4`）。「推断」手机在 Tailscale App 开启时也可能命中 MagicDNS（→ 100.126.217.90，本地 6 ms 快路），但那次 `tailscale status` 里手机是 relay=sfo、CurAddr 空，直连并不稳定。
2. **首屏 waterfall**：真浏览器（无头 Firefox + Marionette，`/tmp/pi-hub-webperf/wf2.py`，复用 `/tmp/pi-hub-web-crossalign/mari.py`）loopback 实测 **5 层串行**：`/` →（css + app.js 并行）→（markdown + compose + model，只有在 app.js 解析完才被发现）→ `/v1/web/session`（`web/app.js:3149`）→ `Promise.all([csrf, sessions, models])`（`web/app.js:2549`）→ `commands/reach/update`（@515 ms）。`index.html:262` 是 `type="module"`，且没有任何 `modulepreload`/`preload`（`grep -n preload web/index.html` 无命中）。所以模块层数是 2 层（app.js → 3 个依赖），加上 nav 与 3 层 API，共 5 个串行回合。
3. **压缩与缓存**：`src/static.mjs` 全文无 gzip/br/zlib（只有 `readFileSync` + `res.end`，`src/static.mjs:147`、`src/static.mjs:78`），响应头只有 `content-type / cache-control / etag / nosniff / CSP`（`src/static.mjs:124`~`src/static.mjs:133`）。理论值：213 KB 文本在 1.6 Mbps/300 ms ≈ 1.1 s（这没问题）；10 Mbps ≈ 0.2 s（也没问题）。**问题在于实测吞吐只有 262 B/s–21.7 KB/s**，此时 213 KB 要 9.8 s（21.7 KB/s）到 813 s（262 B/s）。所以压缩是「放大器收窄」，不是根因。
4. **Funnel 路径代价**：见 §5.1。`/` 三种对外测法：走代理中位 918 ms（这条是代理出口，不代表手机）；`--noproxy '*'` 且被 MagicDNS 解析到 100.126.217.90 时中位 6 ms（这是**本机 loopback 短路**，不算真公网）；强制 `--resolve` 到公网 IP 103.84.155.217 时中位 3129 ms、40 % 超时。公网 DNS 返回 `103.84.155.217 / 103.84.155.153`（`dig @223.5.5.5`），AAAA `2403:2500:400:20::e8e`。netcheck：UDP true、MappingVariesByDestIP true、最近 DERP lax 160.7 ms（sea 165.2 / sfo 173.6 / hkg 205.9）。⇒ **每请求固定开销实测 3–10 s，不是 160 ms 的 RTT 级别**。
5. **登录/鉴权成本**：`boot()`（`web/app.js:3129`）先同步画骨架再 `await fetch("/v1/web/session")`（`web/app.js:3149`），未登录直接 `showLogin()`；登录成功后 `start()`（`web/app.js:2544`）才 `Promise.all([loadCsrf(), loadModels(), loadSessions()])`（`web/app.js:2549`）。所以首屏鉴权是 **1 个串行请求 + 1 个并行批**，不是长串。`/v1/reach`（`src/reach.mjs:113`）本身不探主机端口，但会 spawn `tailscale serve status`，超时 2000 ms（`src/public-url.mjs:87`），实测 `/v1/reach` 只 12 ms（有 60 s 缓存），**不是阻塞点**。
6. **Service Worker**：`web/sw.js:5` `CACHE="pihub-shell-v4"`，`web/sw.js:31` 先 `fetch(request)`、失败才回落缓存 ⇒ 慢网下第二次打开仍全量走网。install 阶段故意不预热（`web/sw.js:10`，注释写明是为了不抢带宽）。
7. **其它可疑点**：无 `@import`/外部字体（CSP `default-src 'self'`，`src/static.mjs:34`）；CSP 不阻断；HTTP/2 **被 Funnel 支持**（`ver=2` 实测）；但 h2 多路复用救不了单条 DERP 隧道的丢包；`/v1/sessions/:id/events` 是 SSE 长连接，只在 `openSession` 后建立（`web/app.js:1254`），不在首屏关键路径。
8. **结论**：见文末「根因排序」「最小修复集候选」。

## 3 P0/P1

- **P0-1（入口）**：手机唯一入口是公网 Funnel，而该链路实测不可用（§5.1 M2/M3）。⇒ 立刻可做的止血是「关 Funnel 改 tailnet-only serve」或「手机在家时走 LAN 反代」。风险最低、收益最大。
- **P0-2（证据缺口）**：hub 未开 access log（`PI_HUB_ACCESS_LOG` 未设），3 天日志里 38 次 web 登录全来自 127.0.0.1（`journalctl --user -u pi-hub`）。⇒ 无法确认手机到底命中哪条路径、失败在哪一步。建议下一轮第一件事是开 access log。
- **P1-1（体积）**：静态 213,044 bytes 无压缩，gzip 后 71,004 bytes；应做预压缩 + `content-encoding` 协商（br 优先）。收益 66.7 % 字节，风险极低。
- **P1-2（缓存）**：`max-age=300` 且文件名无哈希（`src/static.mjs:73`）⇒ 每条链路每次重拉。内容哈希 + `immutable`，风险低但要改构建/路由。
- **P1-3（瀑布）**：5 层串行，无 preload（`web/index.html:262`）。加 `modulepreload` 可省 1 个 RTT；把 auth 探测与模块解析并行可再省 1 个。
- **P1-4（首屏 API 体积）**：`/v1/sessions?limit=200` 90,034 bytes（`web/app.js:349`）。首屏只要 20–40 行即可。

## 4 不改/风险

- **不动 `PI_HUB_HOST=127.0.0.1`**（`pi-hub.service:18`）：改成 0.0.0.0 会让 hub 裸奔到校园网/公网，且 `PI_HUB_PROXY_CIDRS=127.0.0.1/32`（`pi-hub.service:22`）的限速桶假设会被打破。要对外就用 serve/反代。
- **不动 SW 到纯 cache-first**：`web/sw.js` 注释（`web/sw.js:7`~`web/sw.js:9`）记录过历史教训——install 预热会与首屏抢带宽。改 SW 只改 fetch 策略，别恢复 `cache.addAll`。
- **不在此 lane 改代码**：本轮只读；下面列的是给实现 lane 的候选。
- **风险：关 Funnel 会影响别的入口**。`/v1/reach` 的 publicEntry 来自 `tailscale serve status`（`src/public-url.mjs:101`）；关掉 Funnel 后 App 的「公网 HTTPS」候选会变成不可用，需要同步更新新手引导文案（`AddressPick.kt` `"funnel" -> "公网 HTTPS"`）。
- **证据边界**：所有 Funnel 数字来自**本机 egress**。本机直连 Cloudflare 是 0.23 s / 1.45 MB/s（对照组），说明本机国际出口本身不差；但 `1.1.1.1:443` 直连 2/2 超时，说明个别海外 IP 被干扰。手机 4G 侧的电平未测（禁 adb），标「待设备空闲补测」。

## 5 证据

### 5.1 三/四路径 TTFB 矩阵（`curl -w`，每项 3 次取中位；D 路径 5 次）

```text
A) http://127.0.0.1:6768（直连）
   /          0.547 ms   /style.css  0.355 ms   /app.js  0.407 ms   /model.js 0.344 ms
B) https://xuqianhui.tail7a2807.ts.net（默认代理 env，127.0.0.1:7890）
   /          918 ms     /style.css  828 ms     /app.js  994 ms     /model.js 770 ms
C) 同 B + --noproxy '*'（本机 MagicDNS 把域名解析成 100.126.217.90 → 命中 tailscaled 的 :443，等于 loopback 短路）
   /          6 ms（5 次中位）      /style.css 915 ms（首轮，解析尚未命中 MagicDNS）
D) 同 B + --noproxy '*' + --resolve ...:443:103.84.155.217（真公网 Funnel 面）
   /          3129 ms（5 次：超时 / 1.019 s / 2.340 s / 4.502 s / 3.129 s，2 次 20 s 超时）
   /style.css 2/2 次 20 s 超时；另 1 次完整 10.48 s（3.1 KB/s）；1 次挂死（<1 KB/s 持续 60 s）
   /app.js    3/3 失败：<1 KB/s 持续 60 s（两次）、69 KB/90 s 后超时；1 次 5.53 s 完成（21.7 KB/s）
   /model.js  8.52 s（4.29 KB/s，36,538 bytes）；另 1 次 60 s 只收到 10,017 bytes
   小文件 /manifest.webmanifest（446 bytes）×5：4.81 s、10.92 s 成功；3 次 20 s 超时
```

命令（逐字）：
`curl -sS --noproxy '*' --resolve xuqianhui.tail7a2807.ts.net:443:103.84.155.217 -o /dev/null -w 'ver=%{http_version} code=%{http_code} tls=%{time_appconnect} ttfb=%{time_starttransfer} total=%{time_total} size=%{size_download} speed_Bps=%{speed_download}\n' https://xuqianhui.tail7a2807.ts.net/app.js`

### 5.2 真浏览器首屏（无头 Firefox + Marionette，`/tmp/pi-hub-webperf/wf2.py`）

- **loopback（已登录）5 层瀑布**：`style.css/app.js start=29 ms` → `markdown.js/compose.js/model.js start=50 ms` → `v1/web/session start=66 ms` → `csrf/sessions/models start=87 ms`（`/v1/models` dur=428 ms 冷启动）→ `commands/reach/update start=515 ms`（`commands` dur=443 ms）。`navTTFB=1 ms, domContentLoaded=80 ms, load=80 ms`。
- **真公网 Funnel 面（`network.dns.forceResolve=103.84.155.217`）**：
  ```text
  URL https://xuqianhui.tail7a2807.ts.net/ | nav: TIMEOUT_OR_ERR:RuntimeError | wall=120.0s
  navTTFB,domContentLoaded,load,transferSize = 10483,0,0,16255
  ready: interactive appHidden=true boot=present
  -- resources --
  style.css start=10488ms dur=77914ms bytes=20480     ← 32,357 bytes 只到 20,480，约 262 B/s
  icon.svg  start=10508ms dur=0ms bytes=0
  ```
  ⇒ 导航 TTFB **10,483 ms**；120 s 时 `readyState` 仍是 `interactive`、`loadEventEnd=0`、`<div id="boot">`（`web/index.html:21`）一直在转；`app.js` 连请求都没发出。这就是用户看到的「几乎不加载」。

### 5.3 体积账（`wc -c web/*`、`gzip -9c`、鉴权后 `curl -b cj.txt`）

```text
index 15,955  style 32,357  app.js 120,213  model 36,538  markdown 6,071  compose 1,910  sw 1,512
静态首屏合计 213,044 bytes → gzip 71,004 bytes（33.3 %，即省 66.7 %）
/v1/web/session              50 bytes
/v1/sessions?limit=200   90,034 bytes（200 行，全局 total 1179，单行均值 369 bytes）→ gzip 24,200 bytes
/v1/workspaces?limit=2000 6,612 bytes
/v1/models                1,903 bytes（冷 507 ms）
/v1/commands             51,746 bytes（冷 460 ms）→ gzip 9,753 bytes
首屏总量 ≈ 363,389 bytes（约 355 KB）
理论耗时：1.6 Mbps → 静态 1.1 s，全量 1.8 s；10 Mbps → 0.2 s / 0.3 s
实测吞吐下单：21.7 KB/s → 静态 9.8 s；262 B/s → 静态 813 s、全量约 1387 s
```

### 5.4 链路/拓扑证据

```text
$ tailscale serve status
https://xuqianhui.tail7a2807.ts.net (Funnel on)
|-- / proxy http://127.0.0.1:6768

$ ss -ltnp | grep 6768
LISTEN 0 511 127.0.0.1:6768 users:(("MainThread",pid=1579286,fd=22))
LISTEN 0 4096 100.126.217.90%tailscale0:443        ← serve/funnel 的 TLS 面（不是 hub）

$ tailscale netcheck
UDP: true | MappingVariesByDestIP: true | Nearest DERP: Los Angeles
lax 160.7ms  sea 165.2ms  sfo 173.6ms  hkg 205.9ms  tok 249.1ms

$ tailscale status --json  （Self relay=hkg, CurAddr="";  V2454A relay=sfo, CurAddr="", Active=false）
$ tailscale ping -c 3 V2454A → 3 次 timed out / no reply
$ tailscale ping -c 2 fd7a:115c:a1e0::4b01:bda1（funnel-ingress-node）→ timed out
$ getent hosts xuqianhui.tail7a2807.ts.net → 100.126.217.90（本机 MagicDNS 命中 tailnet IP）
$ dig +short @223.5.5.5 xuqianhui.tail7a2807.ts.net → 103.84.155.217 / 103.84.155.153
对照组：curl --noproxy '*' https://www.cloudflare.com/ → ttfb 0.20 s–0.23 s，1.45 MB/s–1.72 MB/s
对照组：curl --noproxy '*' https://1.1.1.1/ → 2/2 次 20 s 超时
$ journalctl --user -u pi-hub | grep 'web session issued' | 统计来源 IP → 38 次全部 127.0.0.1（3 天）
```

### 5.5 代码锚点

- `web/index.html:13` 阻塞渲染的 `<link rel="stylesheet" href="/style.css" />`（32,357 bytes，无 preload）
- `web/index.html:262` `<script type="module" src="/app.js">`（120,213 bytes；全页无 `modulepreload`）
- `web/index.html:21` `<div id="boot">` 骨架 —— 慢网下就是它一直转
- `web/app.js:5` / `web/app.js:6` / `web/app.js:7` 三个静态 import（markdown/compose/model）= 第 2 层模块瀑布
- `web/app.js:3149` `await fetch("/v1/web/session")` 阻塞鉴权判定
- `web/app.js:2549` `Promise.all([loadCsrf(), loadModels(), loadSessions()])`
- `web/app.js:349` 首屏 `/v1/sessions?limit=200` + `/v1/workspaces?limit=2000`
- `web/app.js:3145` SW 注册；`web/sw.js:5` `pihub-shell-v4`；`web/sw.js:31` network-first
- `src/static.mjs:73` `max-age=300`（HTML `no-cache`）；`src/static.mjs:67` ETag=size+mtime
- `src/static.mjs:140` 设 content-length 后 `src/static.mjs:147` 整文件 `readFileSync` + `src/static.mjs:78` `res.end(body)`；全文**无** gzip/br
- `src/static.mjs:34` CSP `default-src 'self'`（无外部字体/CDN）
- `src/server.mjs:800` `limit === undefined ? 200` 默认 200 行
- `src/server.mjs:1503` `/v1/models`、`src/server.mjs:1929` `/v1/commands`（冷 507 ms / 460 ms）
- `src/reach.mjs:113` `reachPlan`；`src/public-url.mjs:87` spawn `tailscale` 超时 2000 ms
- `~/.config/systemd/user/pi-hub.service:18` `PI_HUB_HOST=127.0.0.1`；`:22` `PI_HUB_PROXY_CIDRS=127.0.0.1/32`
- `pi-hub-android/app/src/main/java/dev/pi/hub/Tutorial.kt:244` 教程直接把 Funnel 当公网入口

### 5.6 反向验证（压缩收益，未改仓库）

`gzip -9c web/app.js | wc -c` → **38,794 bytes**（原 120,213 bytes，压缩后 32.3 %）。若加 `content-encoding: gzip`，公网 Funnel 面按 262 B/s 的实测最差吞吐，app.js 需要 148 s → 仍不可接受；按 21.7 KB/s 的较好吞吐，5.5 s → 1.8 s。**结论：压缩有确定收益（省 66.7 % 字节），但在 §5.2 那条链路上不足以把「不加载」变成「能用」，必须先修链路。**

## 根因排序

1. **公网 Funnel 链路质量崩溃（贡献度最高，直接决定成败）** —— 实测 `/` TTFB 中位 3129 ms、40 % 请求 20 s 超时、446 B 文件 4.81 s–10.92 s、大文件吞吐 262 B/s–21.7 KB/s；真浏览器 120 s 首屏未完成。判据：`--resolve` 强制走公网边缘 IP 后症状立即出现，而同一瞬间 loopback 是 0.55 ms、MagicDNS 命中 tailnet IP 是 6 ms。**「推断」**物理原因是本机与 funnel-ingress/手机之间没有 WireGuard 直连（`tailscale status --json`：Self relay=hkg、CurAddr 空；手机 relay=sfo、CurAddr 空），全部流量走 DERP 中继（最近 lax 160.7 ms，`tailscale ping` 对手机与 ingress node 均 no reply），高丢包下 TCP/TLS 握手与传输反复重传，表现为秒级 TTFB 与 200 B/s 级吞吐。
2. **对外入口单选 Funnel，hub 只绑回环** —— `pi-hub.service:18` + `ss -ltnp`：没有 LAN/tailnet 直连可用（`100.126.217.90:6768` 被拒），手机没有任何「绕过公网」的退路，所以根因 1 的故障是 100 % 暴露的。
3. **零压缩 + 5 分钟缓存 + 无内容哈希** —— `src/static.mjs:73`、`src/static.mjs:147`：静态首屏 213,044 bytes 原样上链路（gzip 后只要 71,004 bytes），且 5 分钟后重拉；在 200 B/s 级链路上把「慢」放大成「不可能」。
4. **首屏 5 层串行 + 首屏 API 363,389 bytes** —— `web/index.html:262` 无 preload、`web/app.js:5`~`:7` 模块第二层、`web/app.js:3149` + `web/app.js:2549` 三层 API、`web/app.js:349` 单响应 90,034 bytes。每层至少吃一次 3–10 s 的固定开销。
5. **SW network-first** —— `web/sw.js:31`：第二次打开等于第一次，用户感受不到「越用越快」。
6. **可观测性缺口** —— access log 未开，`journalctl` 里 38 次 web 登录全来自 127.0.0.1，无法确认手机命中的路径与失败注入点（P0-2）。

## 最小修复集候选（每条给预期收益 / 风险）

| # | 候选 | 预期收益 | 风险 |
|---|---|---|---|
| F1 | **关 Funnel，改 tailnet-only `tailscale serve`**（手机装 Tailscale，走 `https://xuqianhui.tail7a2807.ts.net` 的 tailnet 面；或家里走 LAN 反代） | 省掉「公网边缘 → DERP」整段；实测同域名经 tailnet 解析 6 ms vs 公网 3129 ms，两个数量级 | 中：手机必须常开 Tailscale（当前 relay=sfo、ping 不通，仍可能是 DERP，收益需真机复测）；`/v1/reach` 的公网候选会失效，需同步改引导文案（`src/public-url.mjs:101`） |
| F2 | **static 预压缩 + gzip/br 协商**（`src/static.mjs:140` 之后按 `accept-encoding` 选 `.br/.gz`） | 静态 213,044 bytes → 71,004 bytes（省 66.7 %）；app.js 120,213 → 38,794 bytes | 低：纯加分，需注意 `vary: accept-encoding` 与 ETag 变体 |
| F3 | **内容哈希文件名 + `immutable` 长缓存**（替掉 `src/static.mjs:73` 的 `max-age=300`） | 二次打开静态资源 0 请求；配 F2 后 5 分钟重拉的成本消失 | 低-中：要改白名单路由（`src/static.mjs:38` 的 `EXACT_ROUTES`）与 HTML 引用 |
| F4 | **`<link rel="modulepreload">` + auth 探测与模块并行** | 少 1–2 个串行 RTT；按 M3 的 3–10 s/请求，等于省 3–20 s | 低：`web/index.html` 加 3 行；auth 并行要注意别闪错屏（`web/app.js:3129` 已有骨架兜底） |
| F5 | **首屏 `/v1/sessions?limit=200` → 40 + 懒加载** | 单响应 90,034 → 约 18,000 bytes；首屏总量 363,389 → 约 291,000 bytes | 低：`web/app.js:349` 改 limit，`src/server.mjs:800` 语义已支持 |
| F6 | **SW 改 stale-while-revalidate（HTML 仍 network-first）** | 二次打开外壳 0 等待（命中缓存立刻画，后台更新） | 中：`web/sw.js` 注释记录过预热抢带宽的历史坑，需保留「不预热」策略并做好版本失效 |
| F7 | **开 `PI_HUB_ACCESS_LOG` + 关键阶段打点** | 让下一轮能直接定位手机侧失败在 DNS/TLS/首字节/传输哪一段 | 低：只加日志；注意别把 access log 写太快 |

> 说明：F2/F4/F5 是「放大器收窄」，单做它们**不能**把手机上「几乎不加载」变成「能用」；F1 才动根因 1/2。建议 F7 与 F1 同批上线，用 F7 的数据验证 F1 是否真的把链路从 DERP 拉回直连。
