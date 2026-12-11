#!/usr/bin/env node
/**
 * 入站来源白名单（PI_HUB_ALLOW_CIDRS）：纯函数匹配 + 真 http server 的 403 行为。
 * 不 spawn pi、不碰公网：只在本机 127.0.0.1 与一块临时 socket 上验证。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-netallow-"));
process.env.PI_HUB_CONFIG_DIR = tmp;
process.env.PI_HUB_NO_AUTH = "1";
delete process.env.PI_HUB_ALLOW_CIDRS;

const { DEFAULT_ALLOW_CIDRS, allowCidrsCoverLoopback, isPeerAllowed, parseAllowCidrs, parseCidr, normalizePeer } =
  await import("../src/net-allow.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

// ---------- 默认集合 ----------
const defaults = parseAllowCidrs(undefined);
check("默认集合非空且是对象数组", Array.isArray(defaults) && defaults.length > 0, `n=${defaults.length}`);
check("默认集合与 DEFAULT_ALLOW_CIDRS 同量级", defaults.length === DEFAULT_ALLOW_CIDRS.length);

const table = [
  // [地址, 期望放行, 说明]
  ["127.0.0.1", true, "本机回环"],
  ["::1", true, "IPv6 回环"],
  ["::ffff:127.0.0.1", true, "IPv4-mapped 回环（双栈 socket 上的真实形态）"],
  ["100.126.217.90", true, "Tailscale CGNAT"],
  ["192.168.42.97", true, "USB 网络共享"],
  ["10.46.59.166", true, "手机热点"],
  ["172.20.1.1", true, "RFC1918 172.16/12"],
  ["169.254.3.4", true, "链路本地"],
  ["fe80::1%eno1", true, "IPv6 链路本地（带 zone）"],
  ["fd00::5", true, "IPv6 ULA"],
  ["114.214.178.189", false, "校园网公网可路由地址"],
  ["8.8.8.8", false, "公网"],
  ["172.32.0.1", false, "172.16/12 之外"],
  ["2001:db8::1", false, "公网 IPv6"],
  ["", false, "空地址"],
  ["not-an-ip", false, "非法地址"],
];
for (const [addr, want, note] of table) {
  check(`默认：${JSON.stringify(addr)} → ${want ? "放行" : "拒绝"}`, isPeerAllowed(addr, defaults) === want, note);
}

// ---------- 配置解析 ----------
check("`*` = 不限制", isPeerAllowed("8.8.8.8", parseAllowCidrs("*")));
check("空串 = 全拒", isPeerAllowed("127.0.0.1", parseAllowCidrs("")) === false);
check("裸 IP 当 /32", isPeerAllowed("1.2.3.4", parseAllowCidrs("1.2.3.4")) && !isPeerAllowed("1.2.3.5", parseAllowCidrs("1.2.3.4")));
check(
  "逗号分隔多段",
  isPeerAllowed("10.1.2.3", parseAllowCidrs("127.0.0.1, 10.0.0.0/8")) && !isPeerAllowed("11.0.0.1", parseAllowCidrs("127.0.0.1, 10.0.0.0/8")),
);
check(
  "IPv6 前缀匹配",
  isPeerAllowed("fd12::34", parseAllowCidrs("fd00::/8")) === true &&
    isPeerAllowed("2001:db8::1", parseAllowCidrs("fd00::/7")) === false &&
    isPeerAllowed("fd12::34", parseAllowCidrs("fc00::/7")) === true,
);
let threw = false;
try {
  parseAllowCidrs("10.0.0.0/8,nope");
} catch {
  threw = true;
}
check("非法条目抛错（不静默全放行）", threw);
check("掩码越界抛错", (() => { try { parseCidr("10.0.0.0/33"); return false; } catch { return true; } })());
check("normalizePeer 折叠 mapped", normalizePeer("::ffff:192.168.1.5")?.family === 4);

// ---------- 显式白名单是否覆盖回环（2026-12-11 vivo 实测：收窄到运营商前缀会连回环一起取消） ----------
check("覆盖判据：默认集合含回环", allowCidrsCoverLoopback(parseAllowCidrs(undefined)));
check("覆盖判据：`*` 算覆盖", allowCidrsCoverLoopback(parseAllowCidrs("*")));
check("覆盖判据：只写运营商前缀 → 不含回环（启动时会告警）", allowCidrsCoverLoopback(parseAllowCidrs("240e::/20")) === false);
check(
  "覆盖判据：补上回环就覆盖（文档示例那条串）",
  allowCidrsCoverLoopback(parseAllowCidrs("127.0.0.0/8,::1/128,240e::/20,2001:da8::/32")),
);
check("覆盖判据：只有 v4 回环不算覆盖 v6", allowCidrsCoverLoopback(parseAllowCidrs("127.0.0.0/8")) === false);

// ---------- 真 server：403 ip_not_allowed ----------
const { createHubServer } = await import("../src/server.mjs");

async function withServer(envValue, fn) {
  if (envValue === undefined) delete process.env.PI_HUB_ALLOW_CIDRS;
  else process.env.PI_HUB_ALLOW_CIDRS = envValue;
  const hub = createHubServer();
  const addr = await hub.listen({ port: 0, host: "127.0.0.1" });
  try {
    return await fn(addr.port);
  } finally {
    await hub.close?.();
  }
}

const get = (port, p) =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: p, method: "GET" }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });

await withServer(undefined, async (port) => {
  const health = await get(port, "/v1/health");
  check("默认集合：本机回环可访问", health.status === 200, `status=${health.status}`);
  const index = await get(port, "/");
  check("默认集合：静态页可访问", index.status === 200, `status=${index.status}`);
});

await withServer("10.0.0.0/8", async (port) => {
  const health = await get(port, "/v1/health");
  check("白名单不含回环 → 403", health.status === 403, `status=${health.status}`);
  let code = null;
  try {
    code = JSON.parse(health.body)?.error?.code;
  } catch {}
  check("403 带 ip_not_allowed", code === "ip_not_allowed", `body=${health.body.slice(0, 80)}`);
  const index = await get(port, "/");
  check("静态页同样被拦（白名单先于静态）", index.status === 403, `status=${index.status}`);
});

await withServer("*", async (port) => {
  const health = await get(port, "/v1/health");
  check("`*` 放行回环", health.status === 200, `status=${health.status}`);
});

// ---------- 即使 socket 地址是 IPv4-mapped 也应放行 ----------
await withServer(undefined, async (port) => {
  // 用 IPv6 回环连双栈端口，remoteAddress 会是 ::ffff:127.0.0.1
  const result = await new Promise((resolve) => {
    const req = net.connect({ host: "::1", port }, () => {
      req.write(`GET /v1/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
    });
    let buf = "";
    req.on("data", (c) => (buf += c.toString("utf8")));
    req.on("end", () => resolve(buf.split("\r\n")[0] ?? ""));
    req.on("error", () => resolve("connect-error"));
    setTimeout(() => req.destroy(), 3000);
  });
  // 端口只绑 127.0.0.1 时 ::1 连不上是正常的（跳过不判失败）
  if (result === "connect-error" || result === "") {
    console.log("SKIP ::1 直连（端口只绑 IPv4 回环）");
  } else {
    check("IPv4-mapped 来源放行", / 200 /.test(result), result);
  }
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures === 0 ? "NET-ALLOW: OK" : `NET-ALLOW: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
