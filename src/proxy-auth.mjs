// 反向代理可信身份头（Tailscale Serve / Cloudflare Access / nginx）。
// 设计口径见 docs/archive/auth-multi/PLAN.md M6 与威胁模型「代理头伪造」：
// 只有 PI_HUB_TRUST_PROXY=1 + 共享 secret 命中 + 来源在可信网段里，才认身份头。只用 node 内置模块。
import { createHash, timingSafeEqual } from "node:crypto";

/** 默认身份头名（Node 的 req.headers 恒为小写）。 */
export const DEFAULT_PROXY_USER_HEADER = "x-pi-proxy-user";
/** 共享 secret 头名。 */
export const PROXY_SECRET_HEADER = "x-pi-proxy-secret";

function splitList(value) {
  return String(value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/** 读取 env 配置；`PI_HUB_PROXY_CIDRS` 逗号分隔，裸 IP 视为 /32 或 /128。 */
export function parseTrustProxyEnv(env = process.env) {
  const header = String(env.PI_HUB_PROXY_USER_HEADER ?? "").trim().toLowerCase();
  return {
    enabled: String(env.PI_HUB_TRUST_PROXY ?? "") === "1",
    secret: String(env.PI_HUB_PROXY_SECRET ?? ""),
    allowCidrs: splitList(env.PI_HUB_PROXY_CIDRS),
    userHeader: header || DEFAULT_PROXY_USER_HEADER,
    // 公网反代后面采信 `x-forwarded-for` 首跳做限速/审计用客户端 IP（默认关）。
    trustForwardedFor: String(env.PI_HUB_TRUST_FORWARDED_FOR ?? "") === "1",
  };
}

/** 任何“我是代理”的迹象。用来把「本机 CLI」与「本地反代转进来的公网请求」区分开。 */
export const FORWARDED_HEADERS = Object.freeze([
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-forwarded-host",
  "x-real-ip",
  "forwarded",
]);

export function hasForwardedHeaders(headers) {
  for (const name of FORWARDED_HEADERS) {
    const value = headerValue(headers, name);
    if (value) return true;
  }
  return false;
}

/**
 * 限速/审计用的客户端 IP。
 *
 * 默认只看 socket 对端。公网模式的典型拓扑是「cloudflared / caddy 跑在本机、hub 只听回环」，
 * 这时对端恒为 127.0.0.1 —— 若拿它当限速键，全世界共用一个桶：一个人刷就能把别人锁在外面。
 * 所以 `PI_HUB_TRUST_FORWARDED_FOR=1` 时，**仅当对端在 `PI_HUB_PROXY_CIDRS` 内**才采信
 * `x-forwarded-for`；对端不可信 / 值非法 一律回退到对端地址。
 *
 * 取**最右一跳**而不是最左：Caddy/nginx 默认是把客户端地址**追加**到已有 XFF 右边，
 * 左边那截是客户端自己送的、可伪造（实测 Tailscale Serve/Funnel 会整个覆盖 XFF，
 * 此时最右一跳同样是真实客户端）。多级反代链要按跳数自行收窄，别指望这里猜。
 */
export function resolveClientIp(req, cfg = {}) {
  const peer = normalizeIp(String(req?.socket?.remoteAddress ?? "unknown"));
  const config = cfg ?? parseTrustProxyEnv();
  if (!config.trustForwardedFor) return peer;
  const allowed = config.allowCidrs?.length ? ipInCidrs(peer, config.allowCidrs) : isLoopback(peer);
  if (!allowed) return peer;
  const raw = headerValue(req?.headers, "x-forwarded-for");
  if (!raw) return peer;
  const hops = raw.split(",").map((h) => normalizeIp(h)).filter(Boolean);
  if (!hops.length) return peer;
  // 最右一跳 = 紧邻我们的代理追加的那个地址（左边可能被客户端伪造）。
  const nearest = hops[hops.length - 1];
  return parseIp(nearest) ? nearest : peer;
}

/**
 * 是否为“本机直连”（给 `/v1/pair/*`、`/v1/web/otp` 这类管理路由用）。
 *
 * 只判回环地址不够：cloudflared / caddy 跑在本机时也从 127.0.0.1 进来，
 * 那样公网请求就能冒充“本机 CLI”。所以再要求**不带任何代理头**。
 */
export function isLocalRequest(req) {
  const peer = normalizeIp(String(req?.socket?.remoteAddress ?? ""));
  return isLoopback(peer) && !hasForwardedHeaders(req?.headers);
}

/** 请求来源地址；去掉 IPv4-mapped 前缀，行为与 server.mjs 的 clientIp 一致。 */
export function clientIp(req) {
  return normalizeIp(String(req?.socket?.remoteAddress ?? "unknown"));
}

function normalizeIp(raw) {
  let ip = String(raw ?? "").trim().toLowerCase();
  if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);
  const zone = ip.indexOf("%");
  if (zone >= 0) ip = ip.slice(0, zone);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (mapped) return mapped[1];
  return ip;
}

function parseIpv4(text) {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = (value << 8n) | BigInt(octet);
  }
  return { version: 4, value };
}

function parseIpv6(text) {
  if (!/^[0-9a-f:.]+$/.test(text)) return null;
  // 末尾内嵌 IPv4（::ffff:1.2.3.4 会被 normalizeIp 归一化，这里兜住其它写法）。
  let body = text;
  if (body.includes(".")) {
    const lastColon = body.lastIndexOf(":");
    if (lastColon < 0) return null;
    const embedded = parseIpv4(body.slice(lastColon + 1));
    if (!embedded) return null;
    const high = ((embedded.value >> 16n) & 0xffffn).toString(16);
    const low = (embedded.value & 0xffffn).toString(16);
    body = `${body.slice(0, lastColon + 1)}${high}:${low}`;
  }
  const halves = body.split("::");
  if (halves.length > 2) return null;
  const groupsOf = (part) => {
    if (part === "") return [];
    const groups = [];
    for (const group of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      groups.push(parseInt(group, 16));
    }
    return groups;
  };
  const front = groupsOf(halves[0]);
  const back = halves.length === 2 ? groupsOf(halves[1]) : [];
  if (!front || !back) return null;
  let groups;
  if (halves.length === 2) {
    const missing = 8 - front.length - back.length;
    if (missing < 1) return null; // "::" 至少要压缩一组
    groups = [...front, ...Array(missing).fill(0), ...back];
  } else {
    groups = front;
    if (groups.length !== 8) return null;
  }
  let value = 0n;
  for (const group of groups) value = (value << 16n) | BigInt(group);
  return { version: 6, value };
}

/** 解析 IPv4/IPv6 字面量为 BigInt；无法解析返回 null。 */
function parseIp(raw) {
  const ip = normalizeIp(raw);
  if (ip.includes(":")) return parseIpv6(ip);
  return parseIpv4(ip);
}

/** 本机回环：127.0.0.0/8、::1（含 IPv4-mapped 形式）。 */
export function isLoopback(ip) {
  const normalized = normalizeIp(ip);
  if (normalized === "::1" || normalized === "localhost") return true;
  const parsed = parseIpv4(normalized);
  if (!parsed) return false;
  return (parsed.value >> 24n) === 127n;
}

function parseCidr(entry) {
  const text = String(entry ?? "").trim();
  if (!text) return null;
  const slash = text.lastIndexOf("/");
  const address = slash >= 0 ? text.slice(0, slash) : text;
  const parsed = parseIp(address);
  if (!parsed) return null;
  const bits = parsed.version === 4 ? 32 : 128;
  let prefix = bits;
  if (slash >= 0) {
    const raw = text.slice(slash + 1);
    if (!/^\d{1,3}$/.test(raw)) return null;
    prefix = Number(raw);
    if (prefix > bits) return null;
  }
  return { version: parsed.version, bits, prefix, network: parsed.value };
}

/** 地址是否落在任一 CIDR 里；非法 CIDR 条目忽略（不会放宽信任）。 */
export function ipInCidrs(ip, cidrs) {
  const parsed = parseIp(ip);
  if (!parsed) return false;
  for (const entry of cidrs ?? []) {
    const cidr = parseCidr(entry);
    if (!cidr || cidr.version !== parsed.version) continue;
    const shift = BigInt(cidr.bits - cidr.prefix);
    if (parsed.value >> shift === cidr.network >> shift) return true;
  }
  return false;
}

/** 恒时比较；长度不等时先各自 sha256，避免长度差异成为计时侧信道。 */
function secretMatches(given, expected) {
  const left = Buffer.from(String(given ?? ""));
  const right = Buffer.from(String(expected ?? ""));
  if (left.length === right.length) return timingSafeEqual(left, right);
  const leftHash = createHash("sha256").update(left).digest();
  const rightHash = createHash("sha256").update(right).digest();
  timingSafeEqual(leftHash, rightHash);
  return false;
}

function headerValue(headers, name) {
  const raw = headers?.[name] ?? headers?.[name.toLowerCase()];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" ? value : "";
}

/**
 * 判定代理身份。任何一项不满足都拒绝，`reason` 是稳定的机器码：
 * `disabled` / `ip_not_allowed` / `secret_mismatch` / `identity_missing` / `identity_invalid`。
 */
export function resolveProxyIdentity(headers, remoteIp, cfg) {
  const config = cfg ?? parseTrustProxyEnv();
  if (!config.enabled) return { ok: false, reason: "disabled" };
  const ip = normalizeIp(remoteIp);
  const allowed = config.allowCidrs?.length ? ipInCidrs(ip, config.allowCidrs) : isLoopback(ip);
  if (!allowed) return { ok: false, reason: "ip_not_allowed" };
  if (!config.secret) return { ok: false, reason: "secret_mismatch" };
  if (!secretMatches(headerValue(headers, PROXY_SECRET_HEADER), config.secret)) {
    return { ok: false, reason: "secret_mismatch" };
  }
  const user = headerValue(headers, config.userHeader ?? DEFAULT_PROXY_USER_HEADER).trim();
  if (!user) return { ok: false, reason: "identity_missing" };
  // 身份头会进日志/会话归属，拒绝控制字符与超长值。
  if (user.length > 256 || /[\u0000-\u001f\u007f]/.test(user)) return { ok: false, reason: "identity_invalid" };
  return { ok: true, user };
}
