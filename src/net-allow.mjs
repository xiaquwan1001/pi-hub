// 入站来源网段白名单（只做「谁能连到这个 hub」这一件事，与鉴权正交）。
//
// 为什么需要：hub 经常以 `PI_HUB_HOST=0.0.0.0` 起在笔记本上，而笔记本会同时挂在
// 校园网/宿舍网/咖啡厅 Wi-Fi 上。pi 以当前用户全权限执行模型生成的命令，明文 HTTP
// 一旦被同网段的人拿到就等 RCE；而 Tailscale/私有网/USB 网络共享这些正常路径全部
// 落在私有地址段里。所以默认只放行「不可能直接路由到公网」的来源：
//   本机回环 + RFC1918 + CGNAT（Tailscale 100.64/10）+ 链路本地
// 真要放开（例如放在已配好的反代后面、或自己的公网测试机）就设 `PI_HUB_ALLOW_CIDRS=*`。
import net from "node:net";

/** 默认放行集合：回环 + RFC1918 + CGNAT + 链路本地（IPv4/IPv6 各一套）。 */
export const DEFAULT_ALLOW_CIDRS = Object.freeze([
  "127.0.0.0/8",
  "::1/128",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "169.254.0.0/16",
  "100.64.0.0/10",
  "fc00::/7",
  "fe80::/10",
]);

/**
 * 解析 `PI_HUB_ALLOW_CIDRS`：逗号分隔，裸 IP 当 /32（v4）或 /128（v6）。
 * `*` 表示不限制（返回 `null`）；解析不了的条目抛错（宁可起不来，也不要静默变成"全放行"）。
 */
export function parseAllowCidrs(raw) {
  if (raw === undefined || raw === null) return DEFAULT_ALLOW_CIDRS.map((c) => parseCidr(c));
  const text = String(raw).trim();
  if (text === "*") return null;
  if (!text) return [];
  return text
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      try {
        return parseCidr(s);
      } catch (err) {
        throw new Error(`PI_HUB_ALLOW_CIDRS 里的 "${s}" 不是合法网段：${err.message}`);
      }
    });
}

/** 单条 CIDR → `{bits, network(BigInt), family}`。 */
export function parseCidr(token) {
  const [addr, prefixRaw] = String(token).split("/");
  const family = net.isIP(addr);
  if (family === 0) throw new Error(`不是 IP：${addr}`);
  const width = family === 4 ? 32 : 128;
  const prefix = prefixRaw === undefined ? width : Number(prefixRaw);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > width) {
    throw new Error(`掩码位数不合法：${prefixRaw}`);
  }
  const value = family === 4 ? ipv4ToBigInt(addr) : ipv6ToBigInt(addr);
  const shift = BigInt(width - prefix);
  const network = shift === 0n ? value : (value >> shift) << shift;
  return { family, prefix, network, width };
}

function ipv4ToBigInt(addr) {
  const parts = addr.split(".").map(Number);
  let out = 0n;
  for (const p of parts) out = (out << 8n) | BigInt(p);
  return out;
}

/** IPv6 → BigInt（支持 `::` 压缩与末尾内嵌 IPv4）。 */
function ipv6ToBigInt(addr) {
  let text = addr.toLowerCase();
  // 末尾内嵌 IPv4：`::ffff:127.0.0.1` 之类
  if (text.includes(".")) {
    const lastColon = text.lastIndexOf(":");
    const v4 = text.slice(lastColon + 1);
    const hex = ipv4ToBigInt(v4).toString(16).padStart(8, "0");
    text = `${text.slice(0, lastColon + 1)}${hex.slice(0, 4)}:${hex.slice(4)}`;
  }
  const [head, tail] = text.split("::");
  const headParts = head ? head.split(":") : [];
  const tailParts = tail === undefined ? [] : tail ? tail.split(":") : [];
  const missing = 8 - headParts.length - tailParts.length;
  if (tail === undefined ? headParts.length !== 8 : missing < 0) throw new Error(`IPv6 形态不合法：${addr}`);
  const groups = [...headParts, ...Array(tail === undefined ? 0 : missing).fill("0"), ...tailParts];
  let out = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) throw new Error(`IPv6 段不合法：${g}`);
    out = (out << 16n) | BigInt(parseInt(g, 16));
  }
  return out;
}

/**
 * 归一化 socket 里拿到的远端地址：去掉 zone、把 IPv4-mapped IPv6 折叠回 IPv4。
 * 返回 `{family, value(BigInt)}`，无法解析返回 null。
 */
export function normalizePeer(raw) {
  if (!raw) return null;
  let addr = String(raw).trim();
  const zoneAt = addr.indexOf("%");
  if (zoneAt >= 0) addr = addr.slice(0, zoneAt);
  if (addr.toLowerCase().startsWith("::ffff:")) {
    const v4 = addr.slice(7);
    if (net.isIP(v4) === 4) return { family: 4, value: ipv4ToBigInt(v4) };
  }
  const family = net.isIP(addr);
  if (family === 0) return null;
  try {
    return family === 4
      ? { family: 4, value: ipv4ToBigInt(addr) }
      : { family: 6, value: ipv6ToBigInt(addr) };
  } catch {
    return null;
  }
}

/** 该来源地址是否在白名单里（`cidrs === null` 表示不限制）。解析不了的地址一律拒绝。 */
export function isPeerAllowed(rawAddr, cidrs) {
  if (cidrs === null) return true;
  const peer = normalizePeer(rawAddr);
  if (!peer) return false;
  for (const c of cidrs) {
    if (c.family !== peer.family) continue;
    const shift = BigInt(c.width - c.prefix);
    const masked = shift === 0n ? peer.value : (peer.value >> shift) << shift;
    if (masked === c.network) return true;
  }
  return false;
}

/** env → 放行集合（`null` = 不限制）。非法配置直接抛错，由调用方决定是否致命。 */
export function allowCidrsFromEnv(env = process.env) {
  return parseAllowCidrs(env.PI_HUB_ALLOW_CIDRS);
}

/**
 * 显式白名单是否覆盖本机回环（`null` = 不限制，算覆盖）。
 *
 * 为什么要这个判据（2026-12-11 vivo 实测）：`PI_HUB_ALLOW_CIDRS` 一旦写值就是「完全替换默认集合」，
 * 按文档把来源收到运营商前缀（`240e::/20,...`）后，本机回环也被一并取消 —— `adb reverse` 配对、
 * 本机浏览器、CLI 管理路由全部回 403 `ip_not_allowed`，而错误文案看起来像“手机网络问题”。
 * 语义不变（显式列表就是显式列表），只把它变成启动时一条显眼的告警。
 */
export function allowCidrsCoverLoopback(cidrs) {
  if (cidrs === null) return true;
  return isPeerAllowed("127.0.0.1", cidrs) && isPeerAllowed("::1", cidrs);
}
