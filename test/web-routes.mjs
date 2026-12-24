#!/usr/bin/env node
/**
 * Web 路由端到端（假 req/res 的上一级：真 http server 但只监听 127.0.0.1:0，不 spawn pi、不碰公网）。
 * 覆盖：静态路由 + CSP/ETag/304 + 穿越防护 + 登录/会话/CSRF + bearer 优先 + /v1/update 形状。
 * /v1/update 的网络取数用注入的 fetchJson 替身，测试不依赖 GitHub。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import zlib from "node:zlib";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-webroutes-"));
process.env.PI_HUB_CONFIG_DIR = tmp;
delete process.env.PI_HUB_NO_AUTH;

const { createHubServer } = await import("../src/server.mjs");
const { BUNDLED_WEB_ROOT, DIST_ROOT, HOISTED_WEB_DIST, INSTALLED_WEB_DIST, pickWebRoot, resolveStaticPath, webRoot } = await import("../src/static.mjs");
const { HUB_VERSION } = await import("../src/update-check.mjs");

const fakeFetchJson = async (url) =>
  url.includes("pi-hub-android") ? { tag_name: "v9.9.9" } : { tag_name: "v0.4.0" };

const hub = createHubServer({ fetchJson: fakeFetchJson });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const { port } = address;

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

/** 原样发送 path（fetch 会把 `..` 规范化掉，穿越测试必须绕开它）。 */
function rawGet(rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: rawPath, method: "GET" }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

const get = (p, headers = {}) => fetch(base + p, { headers });

/** 原始字节请求：fetch 会自动解压，测压缩协商必须绕开它，显式带 accept-encoding。 */
function rawRequest(rawPath, headers = {}, method = "GET") {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: rawPath, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function login(token) {
  const res = await fetch(`${base}/v1/web/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
  const setCookie = res.headers.getSetCookie?.()[0] ?? res.headers.get("set-cookie") ?? "";
  return { res, body: await res.json(), setCookie, cookie: setCookie.split(";")[0] };
}

try {
  // ---------- 静态托管（C-ROOT 哑托管） ----------
  {
    const res = await get("/");
    const body = await res.text();
    check("GET / → 200 且是 HTML", res.status === 200 && /text\/html/.test(res.headers.get("content-type") ?? ""));
    check("GET / 含登录页骨架", body.includes("login-form") && body.includes("/app.js"));
    check("GET / 带 CSP", (res.headers.get("content-security-policy") ?? "").includes("default-src 'self'"));
    check("GET / 不缓存（no-cache）", res.headers.get("cache-control") === "no-cache");
    check("GET / 有 ETag", Boolean(res.headers.get("etag")));
  }

  for (const [p, type] of [
    ["/index.html", "text/html"],
    ["/app.js", "text/javascript"],
    ["/markdown.js", "text/javascript"],
    ["/model.js", "text/javascript"],
    ["/compose.js", "text/javascript"],
    ["/style.css", "text/css"],
    ["/tutorial.html", "text/html"],
    ["/manifest.webmanifest", "application/manifest+json"],
    ["/sw.js", "text/javascript"],
    ["/icons/icon.svg", "image/svg+xml"],
  ]) {
    const res = await get(p);
    check(`GET ${p} → 200 + ${type}`, res.status === 200 && (res.headers.get("content-type") ?? "").startsWith(type), res.headers.get("content-type") ?? "");
    // 读完 body，避免 keep-alive 连接挂着
    await res.text();
  }

  {
    const res = await get("/tutorial.html");
    const body = await res.text();
    check("GET /tutorial.html → 200 且免鉴权（不带 cookie/bearer）", res.status === 200);
    // 教程页走「经典脚本」本地化（`file://` 离线也跑）：恰好 4 个同源 src 脚本（含 L3 platform-locale.js），
    // 无内联脚本/内联事件 ⇒ CSP `script-src 'self'` 就够，不需额外放宽。
    const scriptTags = [...body.matchAll(/<script\b[^>]*>/gi)].map((m) => m[0]);
    const WANT_SCRIPTS = ["i18n/tutorial.zh-CN.js", "i18n/tutorial.en.js", "platform-locale.js", "tutorial.js"];
    check(
      "教程页恰好 4 个同源经典本地化脚本（无内联脚本/内联事件，CSP 不需额外放宽）",
      scriptTags.length === WANT_SCRIPTS.length &&
        WANT_SCRIPTS.every((src) => scriptTags.some((t) => t.includes(`src="${src}"`))) &&
        !/<script(?![^>]*\bsrc=)/i.test(body) &&
        !/\son[a-z]+=/i.test(body),
      scriptTags.join(" "),
    );
    // 六节场景文案已迁到 zh-CN / en 两份键表（tutorial.html 只留 `data-i18n` 键 + 地址端口骨架）。
    const zhRes = await get("/i18n/tutorial.zh-CN.js");
    const zhTable = await zhRes.text();
    const enRes = await get("/i18n/tutorial.en.js");
    const enTable = await enRes.text();
    check(
      "教程页六节场景文案在 zh-CN / en 键表里（六节锚点齐全，两档都真译）",
      zhRes.status === 200 &&
        enRes.status === 200 &&
        ["id=\"quick\"", "id=\"s1\"", "id=\"s2\"", "id=\"s3\"", "id=\"s4\"", "id=\"s5\"", "id=\"s6\""].every((s) => body.includes(s)) &&
        ["先记住三件事", "本机回环", "局域网同 WiFi", "Tailscale", "SSH 隧道", "反向代理", "端口冲突、换端口、长驻"].every((s) => zhTable.includes(s)) &&
        ["Three things to remember", "Local loopback", "Same-WiFi LAN", "Tailscale", "SSH tunnel", "Reverse proxy", "Port changes"].every((s) => enTable.includes(s)),
    );
    check(
      "教程页地址/端口口径都在（127.0.0.1 / 0.0.0.0 / PI_HUB_HOST）",
      ["127.0.0.1", "0.0.0.0", "PI_HUB_HOST"].every((s) => body.includes(s) || zhTable.includes(s)),
    );
  }

  {
    const res = await get("/app.js");
    check("JS 响应带 CSP", (res.headers.get("content-security-policy") ?? "").includes("script-src 'self'"));
    check("JS 裸 URL 不长缓存（no-cache）", res.headers.get("cache-control") === "no-cache", res.headers.get("cache-control"));
    check("JS 文本类带 vary: accept-encoding", (res.headers.get("vary") ?? "").includes("accept-encoding"));
    await res.text();
  }

  // ---------- 源目录 / dist 回落（C-ROOT） ----------
  {
    const sourceRoot = BUNDLED_WEB_ROOT;
    const distTmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-dist-"));
    fs.writeFileSync(path.join(distTmp, "index.html"), "<!doctype html><title>dist</title>");
    const absent = path.join(distTmp, "missing");
    const search = { installedDist: absent, hoistedDist: absent };
    check("无 dist → root 回落 web/ 源目录", pickWebRoot({ env: {}, distRoot: absent, sourceRoot, ...search }) === sourceRoot);
    check("有 dist → root 优先 dist", pickWebRoot({ env: {}, distRoot: distTmp, sourceRoot, ...search }) === distTmp);
    check("PI_HUB_WEB_ROOT 显式优先", pickWebRoot({ env: { PI_HUB_WEB_ROOT: distTmp }, distRoot: absent, sourceRoot, ...search }) === distTmp);
    const expectedRoot = [INSTALLED_WEB_DIST, HOISTED_WEB_DIST, DIST_ROOT, sourceRoot].find((p) => fs.existsSync(p));
    check("实际 root 与存在候选一致", fs.realpathSync(webRoot()) === fs.realpathSync(expectedRoot));
    fs.rmSync(distTmp, { recursive: true, force: true });
    // dev 形态直接从 web/ 取四个入口文件（不查 ?v=，原样下发）
    for (const p of ["/index.html", "/app.js", "/style.css", "/tutorial.html"]) {
      const res = await get(p);
      const expected = fs.readFileSync(path.join(webRoot(), p.slice(1)), "utf8");
      check(`源目录可直取 ${p}（原样字节）`, res.status === 200 && (await res.text()) === expected);
    }
  }

  // ---------- 静态预压缩 / 内容哈希 ETag ----------
  {
    const identity = await rawRequest("/app.js", { "accept-encoding": "identity" });
    const gz = await rawRequest("/app.js", { "accept-encoding": "gzip" });
    const br = await rawRequest("/app.js", { "accept-encoding": "gzip, br" });
    check("identity：无 content-encoding", !identity.headers["content-encoding"], identity.headers["content-encoding"] ?? "");
    check("gzip：content-encoding=gzip", gz.headers["content-encoding"] === "gzip", gz.headers["content-encoding"]);
    check("gzip：content-length = 实际下发字节", Number(gz.headers["content-length"]) === gz.body.length, `${gz.headers["content-length"]} vs ${gz.body.length}`);
    check("gzip：解码后与原文逐字节相等", zlib.gunzipSync(gz.body).equals(identity.body));
    check("gzip：压缩后更小", gz.body.length < identity.body.length, `${gz.body.length} < ${identity.body.length}`);
    check("br 优先：content-encoding=br", br.headers["content-encoding"] === "br", br.headers["content-encoding"]);
    check("br：解码后与原文逐字节相等", zlib.brotliDecompressSync(br.body).equals(identity.body));
    check("br：比 gzip 更小", br.body.length < gz.body.length, `${br.body.length} < ${gz.body.length}`);
    check("ETag 是内容哈希前 16 位（不是 size-mtime）", /^"[0-9a-f]{16}"$/.test(identity.headers.etag ?? ""), identity.headers.etag);
    check("编码变体 ETag 带后缀（-br / -gz）", /-br"$/.test(br.headers.etag ?? "") && /-gz"$/.test(gz.headers.etag ?? ""), `${br.headers.etag} / ${gz.headers.etag}`);
    const headBr = await rawRequest("/app.js", { "accept-encoding": "br" }, "HEAD");
    check("HEAD：无 body 且 content-length 取协商后长度", headBr.body.length === 0 && Number(headBr.headers["content-length"]) === br.body.length, `${headBr.headers["content-length"]} vs ${br.body.length}`);
    const gz304 = await rawRequest("/app.js", { "accept-encoding": "gzip", "if-none-match": gz.headers.etag });
    check("304：仍带 vary: accept-encoding", (gz304.headers["vary"] ?? "").includes("accept-encoding"), gz304.headers["vary"]);
  }

  // ---------- 哑托管：原样下发 + `?v=` 缓存语义 ----------
  {
    const html = await (await get("/")).text();
    const sourceHtml = fs.readFileSync(path.join(webRoot(), "index.html"), "utf8");
    check("HTML 原样下发（服务端不做 ?v= 注入 / modulepreload 展开）", html === sourceHtml);
    const identity = await rawRequest("/app.js", { "accept-encoding": "identity" });
    check("JS 原样下发（import 未被运行时改写）", identity.body.equals(fs.readFileSync(path.join(webRoot(), "app.js"))));
    const hash10 = identity.headers.etag.replace(/"/g, "").slice(0, 10);
    const imm = await rawRequest(`/app.js?v=${hash10}`, { "accept-encoding": "identity" });
    check("?v= 命中当前内容哈希 → 1 年 immutable", imm.headers["cache-control"] === "public, max-age=31536000, immutable", imm.headers["cache-control"]);
    const stale = await rawRequest("/app.js?v=deadbeef00", { "accept-encoding": "identity" });
    check("?v= 不匹配 → 回落 no-cache", stale.headers["cache-control"] === "no-cache", stale.headers["cache-control"]);
    const sw = await rawRequest("/sw.js", { "accept-encoding": "gzip" });
    check("SW 恒 no-cache", sw.headers["cache-control"] === "no-cache", sw.headers["cache-control"]);
  }

  // ETag / 304
  {
    const first = await get("/style.css");
    const etag = first.headers.get("etag");
    await first.text();
    const second = await get("/style.css", { "if-none-match": etag });
    const body = await second.text();
    check("If-None-Match 命中 → 304 空 body", second.status === 304 && body === "");
  }

  // ---------- 安全不变量：穿越 / 绝对路径 / NUL / 反斜杠 / 目录 / 白名单 ----------
  {
    check("resolveStaticPath 拒绝 ..", resolveStaticPath("/icons/../app.js") === null && resolveStaticPath("/../package.json") === null);
    check("resolveStaticPath 拒绝 root 外文件/未登记名", resolveStaticPath("/package.json") === null && resolveStaticPath("/src/server.mjs") === null);
    check(
      "resolveStaticPath 只放行 root 内白名单文件",
      resolveStaticPath("/app.js") === fs.realpathSync(path.join(webRoot(), "app.js")),
    );
    check("resolveStaticPath 拒绝非白名单扩展名", resolveStaticPath("/package.sh") === null && resolveStaticPath("/icons/icon.pdf") === null);

    for (const p of [
      "/icons/../../package.json",
      "/../src/server.mjs",
      "/icons/..%2f..%2fpackage.json",
      "/%2e%2e/package.json",
      "/../../etc/passwd",
      "//etc/passwd",
      "/%00.html",
      "/..%5c..%5cpackage.json",
    ]) {
      const res = await rawGet(p);
      check(`穿越/越界 ${p} → 404`, res.status === 404 && !res.body.includes('"pi-hub"') && !res.body.includes("root:"), `status=${res.status}`);
    }
    for (const p of ["/icons", "/icons/", "/v1x", "/app.js/"]) {
      const res = await rawGet(p);
      check(`目录/无扩展名 ${p} → 404（不列目录）`, res.status === 404, `status=${res.status}`);
    }
  }

  // ---------- 纯度：任意新文件放进 root 即 200（src 零改动） ----------
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-webroot-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-outside-"));
    fs.writeFileSync(path.join(root, "probe.js"), "export const probe = 1;\n");
    fs.writeFileSync(path.join(root, "probe.sh"), "echo owned\n");
    fs.mkdirSync(path.join(root, "sub"));
    fs.writeFileSync(path.join(root, "sub", "nested.js"), "export const nested = 1;\n");
    fs.writeFileSync(path.join(outside, "escape.html"), "<!doctype html><title>outside</title>");
    fs.symlinkSync(path.join(outside, "escape.html"), path.join(root, "escape.html"));
    const saved = process.env.PI_HUB_WEB_ROOT;
    process.env.PI_HUB_WEB_ROOT = root;
    try {
      const probe = await get("/probe.js");
      const probeBody = await probe.text();
      check("新文件放 root 即 200（服务端不认识文件名）", probe.status === 200 && probeBody.includes("probe"));
      check("根路径 / 无 index.html → 404（不兜底）", (await get("/")).status === 404);
      const sh = await get("/probe.sh");
      await sh.text();
      check("非白名单扩展名 .sh → 404", sh.status === 404);
      const sym = await get("/escape.html");
      const symBody = await sym.text();
      check("symlink 指向 root 外 → 404", sym.status === 404 && !symBody.includes("outside"));
      const dir = await get("/sub/");
      const dirBody = await dir.text();
      check("目录请求 → 404 且不列目录", dir.status === 404 && !dirBody.includes("nested.js"));
      const nested = await get("/sub/nested.js");
      check("root 子目录内白名单文件 → 200", nested.status === 200);
      await nested.text();
    } finally {
      if (saved === undefined) delete process.env.PI_HUB_WEB_ROOT;
      else process.env.PI_HUB_WEB_ROOT = saved;
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  }

  // ---------- PI_HUB_WEB=off：纯 API 部署 ----------
  {
    const saved = process.env.PI_HUB_WEB;
    process.env.PI_HUB_WEB = "off";
    try {
      for (const p of ["/", "/index.html", "/app.js", "/style.css"]) {
        const res = await get(p);
        await res.text();
        check(`PI_HUB_WEB=off：${p} → 404`, res.status === 404, `status=${res.status}`);
      }
      const login = await fetch(`${base}/v1/web/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: hub.token }),
      });
      await login.text();
      check("PI_HUB_WEB=off：POST /v1/web/login → 404", login.status === 404, `status=${login.status}`);
      const sess = await get("/v1/web/session");
      await sess.text();
      check("PI_HUB_WEB=off：GET /v1/web/session → 404", sess.status === 404, `status=${sess.status}`);
      const health = await get("/v1/health", { authorization: `Bearer ${hub.token}` });
      const healthBody = await health.json();
      check("PI_HUB_WEB=off：GET /v1/health 照常 200", health.status === 200 && healthBody.ok === true);
    } finally {
      if (saved === undefined) delete process.env.PI_HUB_WEB;
      else process.env.PI_HUB_WEB = saved;
    }
  }

  // ---------- 未登录 ----------
  {
    const res = await get("/v1/sessions");
    const body = await res.json();
    check("GET /v1/sessions 无凭据 → 401", res.status === 401 && body.error?.code === "unauthorized");
    const sess = await get("/v1/web/session");
    const sessBody = await sess.json();
    check("GET /v1/web/session 未登录 → {ok:false}", sess.status === 200 && sessBody.ok === false);
  }

  // ---------- 登录 ----------
  const bad = await login("wrong-token");
  check("登录错误令牌 → 401 invalid_token", bad.res.status === 401 && bad.body.error?.code === "invalid_token");

  const good = await login(hub.token);
  check("登录成功 → 200 + ok", good.res.status === 200 && good.body.ok === true);
  check("Set-Cookie 是 HttpOnly + SameSite=Strict + Path=/", /HttpOnly/.test(good.setCookie) && /SameSite=Strict/.test(good.setCookie) && /Path=\//.test(good.setCookie));
  check("明文 session 不出现在响应体", !JSON.stringify(good.body).includes("pihub_session"));

  const cookie = { cookie: good.cookie };

  {
    const res = await get("/v1/web/session", cookie);
    const body = await res.json();
    check("cookie 查会话 → {ok:true,expiresAt}", res.status === 200 && body.ok === true && Number.isFinite(Date.parse(body.expiresAt)));
  }
  {
    const res = await get("/v1/sessions", cookie);
    check("cookie 可读会话列表", res.status === 200 && Array.isArray((await res.json()).sessions));
  }

  const csrfRes = await get("/v1/web/csrf", cookie);
  const csrfBody = await csrfRes.json();
  const csrf = csrfBody.csrf;
  check("GET /v1/web/csrf → 32B token", csrfRes.status === 200 && /^[A-Za-z0-9_-]{43}$/.test(csrf ?? ""));

  // ---------- CSRF ----------
  {
    const res = await fetch(`${base}/v1/sessions`, {
      method: "POST",
      headers: { ...cookie, "content-type": "application/json" },
      body: JSON.stringify({ cwd: "/definitely/not/here" }),
    });
    const body = await res.json();
    check("cookie + 非 GET 无 CSRF → 403 csrf", res.status === 403 && body.error?.code === "csrf");
  }
  {
    const res = await fetch(`${base}/v1/sessions`, {
      method: "POST",
      headers: { ...cookie, "content-type": "application/json", "x-pi-csrf": csrf },
      body: JSON.stringify({ cwd: "/definitely/not/here" }),
    });
    const body = await res.json();
    check("cookie + CSRF → 通过鉴权（业务 400）", res.status === 400 && /cwd/.test(body.error?.message ?? ""), `status=${res.status} ${JSON.stringify(body)}`);
  }

  // ---------- /v1/settings（存活上限运行时设置） ----------
  {
    const res = await get("/v1/settings", cookie);
    const body = await res.json();
    check("GET /v1/settings → settings/effective/limits", res.status === 200 && "maxLive" in (body.settings ?? {}) && Number.isInteger(body.effective?.value) && body.limits?.max === 1000000);
    check("GET /v1/settings 给出 live 槽位用量", body.live?.count === 0 && body.live?.cap === body.effective.value);
  }
  {
    const res = await fetch(`${base}/v1/settings`, {
      method: "POST",
      headers: { ...cookie, "content-type": "application/json" },
      body: JSON.stringify({ maxLive: 9 }),
    });
    check("cookie + 无 CSRF 的 POST /v1/settings → 403", res.status === 403);
    await res.text();
  }
  {
    const post = (payload) =>
      fetch(`${base}/v1/settings`, {
        method: "POST",
        headers: { ...cookie, "content-type": "application/json", "x-pi-csrf": csrf },
        body: JSON.stringify(payload),
      });
    const bad = await post({ maxLive: -1 });
    check("POST /v1/settings 非法值 → 400 invalid_max_live", bad.status === 400 && (await bad.json()).error?.code === "invalid_max_live");
    const missing = await post({});
    check("POST /v1/settings 缺字段 → 400", missing.status === 400);
    const ok = await post({ maxLive: 9 });
    const body = await ok.json();
    check("POST /v1/settings → 生效值 9（来源 settings）", ok.status === 200 && body.settings?.maxLive === 9 && body.effective?.value === 9 && body.effective?.source === "settings");
    const health = await (await get("/v1/health", cookie)).json();
    check("/v1/health.liveLimit 同步生效值", health.liveLimit?.value === 9 && health.liveLimit?.source === "settings");
    const reset = await post({ maxLive: null });
    const resetBody = await reset.json();
    check("POST /v1/settings {maxLive:null} → 清除这一项", reset.status === 200 && resetBody.settings?.maxLive === null && resetBody.effective?.source !== "settings");
  }

  // ---------- bearer 优先 / 设备管理 ----------
  {
    const res = await fetch(`${base}/v1/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${hub.token}`, "content-type": "application/json" },
      body: JSON.stringify({ cwd: "/definitely/not/here" }),
    });
    check("bearer 不需要 CSRF", res.status === 400);
    await res.text();
  }
  {
    const res = await get("/v1/devices", cookie);
    const body = await res.json();
    check("cookie 不是主令牌 → /v1/devices 403", res.status === 403 && body.error?.code === "primary_token_required");
    const ok = await get("/v1/devices", { authorization: `Bearer ${hub.token}` });
    check("bearer 可读 /v1/devices", ok.status === 200);
    await ok.text();
  }
  {
    // cookie 与 bearer 同时存在：bearer 优先（坏的 bearer 不该被 cookie 救活）
    const res = await get("/v1/sessions", { ...cookie, authorization: "Bearer wrong" });
    check("坏 bearer + 好 cookie → 401（不回落 cookie）", res.status === 401);
    await res.text();
  }

  // ---------- /v1/update ----------
  {
    const res = await get("/v1/update", cookie);
    const body = await res.json();
    check(
      "/v1/update 形状（C4）",
      res.status === 200 &&
        Number.isFinite(Date.parse(body.checkedAt)) &&
        body.source === "github" &&
        body.error === null &&
        body.server?.current === HUB_VERSION &&
        body.server?.latest === "0.4.0" &&
        body.server?.url === "https://github.com/xiaquwan1001/pi-hub/releases/latest" &&
        body.android?.latest === "9.9.9" &&
        body.android?.url === "https://github.com/xiaquwan1001/pi-hub-android/releases/latest",
      JSON.stringify(body),
    );
    const withAndroid = await (await get("/v1/update?android=0.2.0", cookie)).json();
    check("/v1/update?android= 回填客户端当前版本", withAndroid.android?.current === "0.2.0");
    const unauth = await get("/v1/update");
    check("/v1/update 需要鉴权", unauth.status === 401);
    await unauth.text();
  }

  // ---------- 登出 ----------
  {
    const res = await fetch(`${base}/v1/web/logout`, {
      method: "POST",
      headers: { ...cookie, "x-pi-csrf": csrf, "content-type": "application/json" },
      body: "{}",
    });
    const setCookie = res.headers.getSetCookie?.()[0] ?? res.headers.get("set-cookie") ?? "";
    check("logout → 200 + Max-Age=0", res.status === 200 && /Max-Age=0/.test(setCookie));
    await res.text();
    const after = await get("/v1/sessions", cookie);
    check("logout 后旧 cookie 失效", after.status === 401);
    await after.text();
  }

  // ---------- 登录限速（放最后：会消耗本 IP 的额度） ----------
  {
    let saw429 = false;
    for (let i = 0; i < 12 && !saw429; i += 1) {
      const attempt = await login("wrong-token");
      saw429 = attempt.res.status === 429;
    }
    check("登录每 IP 10 次/分 → 429", saw429);
  }
} catch (err) {
  failures += 1;
  console.log(`FAIL 异常退出 — ${err?.stack ?? err}`);
} finally {
  await hub.close().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures === 0 ? "WEB-ROUTES: OK" : `WEB-ROUTES: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
