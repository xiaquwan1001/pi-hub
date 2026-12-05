#!/usr/bin/env node
// 代理可信身份头模块测试：开关、CIDR、IPv4-mapped、shared secret、身份头覆盖。纯函数，无网络。
import {
  DEFAULT_PROXY_USER_HEADER,
  clientIp,
  ipInCidrs,
  isLoopback,
  parseTrustProxyEnv,
  resolveProxyIdentity,
} from "../src/proxy-auth.mjs";

let failures = 0;
function check(name, ok, detail = "") {
  if (!ok) failures++;
  console.log(`[proxy-auth] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

const SECRET = "s3cr3t-shared-value";
const ENABLED_ENV = { PI_HUB_TRUST_PROXY: "1", PI_HUB_PROXY_SECRET: SECRET };
const trusted = (headers, remoteIp = "127.0.0.1", cfg = parseTrustProxyEnv(ENABLED_ENV)) =>
  resolveProxyIdentity(headers, remoteIp, cfg);
const IDENTITY = { "x-pi-proxy-secret": SECRET, "x-pi-proxy-user": "alice@example.com" };

// ---------- env 解析 ----------
const disabledCfg = parseTrustProxyEnv({});
check("默认未启用", disabledCfg.enabled === false && disabledCfg.secret === "" && disabledCfg.allowCidrs.length === 0);
check("默认身份头", disabledCfg.userHeader === DEFAULT_PROXY_USER_HEADER);
const parsedCfg = parseTrustProxyEnv({
  PI_HUB_TRUST_PROXY: "1",
  PI_HUB_PROXY_SECRET: SECRET,
  PI_HUB_PROXY_CIDRS: " 100.64.0.0/10 , 192.168.0.0/16 ,,  fd7a:115c:a1e0::/48 ",
});
check(
  "CIDR 列表解析（去空白/去空项）",
  parsedCfg.allowCidrs.length === 3 &&
    parsedCfg.allowCidrs[0] === "100.64.0.0/10" &&
    parsedCfg.allowCidrs[2] === "fd7a:115c:a1e0::/48",
  JSON.stringify(parsedCfg.allowCidrs),
);
check(
  "PI_HUB_TRUST_PROXY 只认 '1'",
  parseTrustProxyEnv({ PI_HUB_TRUST_PROXY: "true" }).enabled === false,
);
check(
  "身份头覆盖",
  parseTrustProxyEnv({ PI_HUB_PROXY_USER_HEADER: "X-Authenticated-User" }).userHeader === "x-authenticated-user",
);

// ---------- 未启用一律拒绝 ----------
check("未启用 → disabled", trusted(IDENTITY, "127.0.0.1", disabledCfg).reason === "disabled");
check("未启用即使有 secret 也拒绝", trusted(IDENTITY, "10.0.0.1", disabledCfg).ok === false);
check("启用但无 secret 配置 → 拒绝", resolveProxyIdentity(IDENTITY, "127.0.0.1",
  parseTrustProxyEnv({ PI_HUB_TRUST_PROXY: "1" })).reason === "secret_mismatch");

// ---------- loopback 默认白名单 ----------
check("loopback 命中（默认无 CIDR）", trusted(IDENTITY).ok === true && trusted(IDENTITY).user === "alice@example.com");
check("::1 命中", trusted(IDENTITY, "::1").ok === true);
check("内网地址默认不信任", trusted(IDENTITY, "10.1.2.3").reason === "ip_not_allowed");
check(
  "显式 CIDR 后内网地址被信任",
  trusted(IDENTITY, "10.1.2.3", parseTrustProxyEnv({
    ...ENABLED_ENV,
    PI_HUB_PROXY_CIDRS: "10.0.0.0/8",
  })).ok === true,
);
check(
  "显式 CIDR 后 CIDR 外地址仍拒绝",
  trusted(IDENTITY, "11.1.2.3", parseTrustProxyEnv({
    ...ENABLED_ENV,
    PI_HUB_PROXY_CIDRS: "10.0.0.0/8",
  })).reason === "ip_not_allowed",
);
check(
  "显式 CIDR 收紧后 loopback 不再自动信任",
  trusted(IDENTITY, "127.0.0.1", parseTrustProxyEnv({
    ...ENABLED_ENV,
    PI_HUB_PROXY_CIDRS: "10.0.0.0/8",
  })).reason === "ip_not_allowed",
);

// ---------- CIDR / 地址工具 ----------
check("isLoopback 127.0.0.5", isLoopback("127.0.0.5") === true);
check("isLoopback 10.0.0.1", isLoopback("10.0.0.1") === false);
check("isLoopback ::1", isLoopback("::1") === true);
check("ipInCidrs /24 命中", ipInCidrs("192.168.1.7", ["192.168.1.0/24"]) === true);
check("ipInCidrs /24 不命中", ipInCidrs("192.168.2.7", ["192.168.1.0/24"]) === false);
check("ipInCidrs 裸 IP 视为 /32", ipInCidrs("203.0.113.9", ["203.0.113.9"]) === true);
check("ipInCidrs IPv6 /32", ipInCidrs("fd7a:115c:a1e0::99", ["fd7a:115c:a1e0::/48"]) === true);
check("ipInCidrs IPv6 不命中", ipInCidrs("fd7a:115c:b1e0::99", ["fd7a:115c:a1e0::/48"]) === false);
check("ipInCidrs 非法条目被忽略（不放宽）", ipInCidrs("10.0.0.1", ["not-a-cidr", "10.0.0.0/33"]) === false);
check("ipInCidrs 非法 ip 返回 false", ipInCidrs("definitely-not-an-ip", ["0.0.0.0/0"]) === false);

// ---------- IPv4-mapped IPv6 ----------
check("IPv4-mapped 命中 IPv4 CIDR", ipInCidrs("::ffff:10.0.0.5", ["10.0.0.0/8"]) === true);
check("IPv4-mapped loopback", isLoopback("::ffff:127.0.0.1") === true);
check("IPv4-mapped 来源可解析身份", trusted(IDENTITY, "::ffff:127.0.0.1").ok === true);
check(
  "clientIp 归一化 IPv4-mapped",
  clientIp({ socket: { remoteAddress: "::ffff:192.168.1.9" } }) === "192.168.1.9",
  clientIp({ socket: { remoteAddress: "::ffff:192.168.1.9" } }),
);
check("clientIp 缺 socket 不抛错", clientIp({}) === "unknown");

// ---------- shared secret ----------
check("secret 正确 → 通过", trusted(IDENTITY).ok === true);
check("secret 错误 → secret_mismatch", trusted({ ...IDENTITY, "x-pi-proxy-secret": "wrong" }).reason === "secret_mismatch");
check("secret 缺失 → secret_mismatch", trusted({ "x-pi-proxy-user": "alice" }).reason === "secret_mismatch");
check("secret 长前缀不匹配", trusted({ ...IDENTITY, "x-pi-proxy-secret": `${SECRET}x` }).reason === "secret_mismatch");
check(
  "secret 头为数组时取首值",
  trusted({ ...IDENTITY, "x-pi-proxy-secret": [SECRET, "other"] }).ok === true,
);

// ---------- 身份头 ----------
check("缺身份头 → identity_missing", trusted({ "x-pi-proxy-secret": SECRET }).reason === "identity_missing");
check("空白身份头 → identity_missing", trusted({ "x-pi-proxy-secret": SECRET, "x-pi-proxy-user": "   " }).reason === "identity_missing");
check(
  "身份头含控制字符 → identity_invalid",
  trusted({ "x-pi-proxy-secret": SECRET, "x-pi-proxy-user": "alice\nadmin" }).reason === "identity_invalid",
);
check(
  "身份头覆盖生效（自定义头优先）",
  resolveProxyIdentity(
    { "x-pi-proxy-secret": SECRET, "x-authenticated-user": "bob@example.com", "x-pi-proxy-user": "mallory" },
    "127.0.0.1",
    parseTrustProxyEnv({ ...ENABLED_ENV, PI_HUB_PROXY_USER_HEADER: "X-Authenticated-User" }),
  ).user === "bob@example.com",
);
check(
  "覆盖后默认头被忽略（仅默认头 → identity_missing）",
  resolveProxyIdentity(
    { "x-pi-proxy-secret": SECRET, "x-pi-proxy-user": "mallory" },
    "127.0.0.1",
    parseTrustProxyEnv({ ...ENABLED_ENV, PI_HUB_PROXY_USER_HEADER: "X-Authenticated-User" }),
  ).reason === "identity_missing",
);
check(
  "身份头去首尾空白",
  trusted({ ...IDENTITY, "x-pi-proxy-user": "  carol@example.com  " }).user === "carol@example.com",
);

console.log(`[proxy-auth] ${failures === 0 ? "RESULT: PASS" : `RESULT: FAIL (${failures})`}`);
process.exit(failures === 0 ? 0 : 1);
