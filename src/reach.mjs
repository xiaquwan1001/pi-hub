// 「手机/别的机器该填哪个地址」：候选枚举 + 难度排序文案（纯函数优先，探测单独一层）。
//
// 为什么单独成模块：banner、`pi-hub start`（打出配对码）、`pi-hub status`、`/v1/reach`（网页端新手向导）
// 全都要同一份判断。以前只有 `reachableHost()` 一个函数，取「第一个非回环 IPv4」，
// 在多网卡机器（Tailscale + 有线 + 虚拟网桥）上会挑到 docker0 那种别人根本连不上的地址。
//
// 分层：`isLoopbackHost` / `isTailscaleV4` / `classifyAddress` / `reachPlan` / `formatReachLines`
// 都是纯函数（接口表由调用方传入，测试直接喂夹具）；`probeInterfaces()` 是唯一碰 `os` 的一层。

import os from "node:os";

/** 从易到难：对话方（手机/平板/另一台电脑）连上 hub 的五种接法。 */
export const REACH_MODES = [
  { id: "loopback", rank: 1, label: "本机回环（同一台电脑，浏览器）" },
  { id: "usb", rank: 2, label: "USB 数据线（adb reverse，手机不开任何端口）" },
  { id: "lan", rank: 3, label: "同一 WiFi / 局域网（手机填电脑的 192.168.x.x）" },
  { id: "tailscale", rank: 4, label: "Tailscale 虚拟内网（在外网也能连，端口不用对公网开）" },
  { id: "funnel", rank: 5, label: "Tailscale Funnel / 反向代理 + HTTPS（给没有 Tailscale 的人用）" },
  // 追加在末尾（前面四项的下标被 `REACH_MODES[i].label` 直接引用，不能插队）。
  { id: "v6", rank: 6, label: "公网 IPv6 直连（手机走流量或任意 Wi-Fi 都能连，不占 VPN；需 TLS + 源白名单）" },
  // 同样追加在末尾（不扰动前面的下标）：公网 IPv4 直连——能不能用取决于运营商/校园网是否放行入站。
  { id: "v4public", rank: 7, label: "公网 IPv4 直连（需要公网 IPv4 + 入站放行；多数家宽 NAT / 校园网封入站时不可用）" },
];

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "0:0:0:0:0:0:0:1"]);
const WILDCARD_HOSTS = new Set(["0.0.0.0", "::", "[::]", ""]);
/** docker/veth/br-/virbr/waydroid 这类网桥地址对端连不上，不当候选。 */
const BRIDGE_IFACE_RE = /^(docker|veth|br-|virbr|lxcbr|lxdbr|cni|flannel|cali|tailscale0?$|waydroid)/i;

export function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(String(host ?? "").trim().toLowerCase());
}

export function isWildcardHost(host) {
  return WILDCARD_HOSTS.has(String(host ?? "").trim().toLowerCase());
}

/** Tailscale/CGNAT 段：100.64.0.0/10（100.64.0.1 – 100.127.255.255）。 */
export function isTailscaleV4(address) {
  const parts = String(address ?? "").split(".");
  if (parts.length !== 4) return false;
  const [a, b] = parts.map(Number);
  return a === 100 && b >= 64 && b <= 127;
}

function isPrivateV4(address) {  const parts = String(address ?? "").split(".");
  if (parts.length !== 4) return false;
  const [a, b] = parts.map(Number);
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

/**
 * 公网 IPv6（可被对端直接填的那种）：去掉 scope（`%eth0`）后排除回环/未指定/链路本地/ULA/组播。
 * 为什么要它不是「lan」：它不依赖同一网段，手机走 4G 也能打进来，风险面与「局域网」完全不同。
 */
export function isGlobalV6(address) {
  const a = String(address ?? "").split("%")[0].trim().toLowerCase();
  if (!a.includes(":")) return false;
  if (a === "::1" || a === "::") return false;
  if (a.startsWith("fe80:")) return false;
  if (a.startsWith("fc") || a.startsWith("fd")) return false;
  if (a.startsWith("ff")) return false;
  return true;
}

/**
 * 公网可路由 IPv4（可被对端直接填的那种）：排除私网 / CGNAT / 回环 / 链路本地 / 组播与保留段。
 * 为什么它不能归进 `lan`：它不依赖同网段，风险面与「局域网」完全不同（vivo 实测：校园网 v4
 * 114.214.x 从手机 4G 打过来 100% 丢包、任意端口都超时 ⇒ 有公网 v4 ≠ 入站可达，所以候选文案必须带这句）。
 */
export function isGlobalV4(address) {
  const parts = String(address ?? "").split(".");
  if (parts.length !== 4) return false;
  if (!parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)) return false;
  const [a, b] = parts.map(Number);
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT（含 Tailscale）
  if (a === 198 && (b === 18 || b === 19)) return false; // 基准测试段
  if (a >= 224) return false; // 组播 + 保留
  return true;
}

/**
 * 一个网卡地址的归类：`tailscale` / `lan` / `v6`（公网 IPv6）/ `v4public`（公网 IPv4）/ `bridge` / `other`。
 * 网桥判断必须在 lan/v6 之前：docker0 的 172.17.0.1 也满足「私有 v4」，但它是没人能连的网桥。
 */
export function classifyAddress(name, address) {
  if (isTailscaleV4(address)) return "tailscale";
  if (BRIDGE_IFACE_RE.test(String(name ?? ""))) return "bridge";
  if (isPrivateV4(address)) return "lan";
  if (isGlobalV6(address)) return "v6";
  if (isGlobalV4(address)) return "v4public";
  return "other";
}

/**
 * `os.networkInterfaces()` 形状 → { all:[{name,address,kind}], tailscale, lan, v6 }。
 * `bridge`/`other` 保留在 `all` 里（诊断/调试用），但绝不进候选地址。
 * IPv6 只收**公网**的：链路本地/ULA 要带 scope id，客户端没法照抄。
 */
export function classifyInterfaces(interfaces = {}) {
  const all = [];
  for (const [name, addrs] of Object.entries(interfaces ?? {})) {
    for (const addr of addrs ?? []) {
      if (addr?.internal) continue;
      const family = String(addr?.family ?? "");
      if (family !== "IPv4" && family !== "IPv6") continue;
      if (family === "IPv6" && !isGlobalV6(addr.address)) continue;
      all.push({ name, address: addr.address, kind: classifyAddress(name, addr.address) });
    }
  }
  const pick = (kind) => all.filter((a) => a.kind === kind).map((a) => a.address);
  return { all, tailscale: pick("tailscale"), lan: pick("lan"), v6: pick("v6"), v4public: pick("v4public") };
}

export function probeInterfaces() {
  return classifyInterfaces(os.networkInterfaces());
}

/** 主机侧监听地址 → 对端可用的 IPv4 字面量（用于 `127.0.0.1` 的 curl 示例与 URL 拼接）。 */
export function reachableHost(host, interfaces) {
  if (!isWildcardHost(host)) return host;
  const found = interfaces ?? probeInterfaces();
  return found.lan[0] ?? found.tailscale[0] ?? found.all[0]?.address ?? "127.0.0.1";
}

function urlOf(host, port, scheme = "http") {
  const text = String(host);
  const hasBracket = text.includes(":") && !text.startsWith("[");
  return `${scheme}://${hasBracket ? `[${text}]` : text}:${port}`;
}

/**
 * 生成接入方案。
 * - `host` 是 hub 实际监听的地址：回环 ⇒ 只有本机浏览器能直连（手机要走 USB / Tailscale serve / 反代）
 * - `port` 是实际端口
 * - `publicEntry`（可选）是反代/Funnel 的对外地址（`src/public-url.mjs` 发现的）：
 *   有它就把这条候选标成 `usable=true`，因为它是**唯一一根本不在网卡上**但真能用的路。
 * - 返回 `{ listeningAll, listeningLoopbackOnly, listen, candidates, interfaces, nextStep }`：
 *   `candidates` 按难度升序（loopback → usb → lan → tailscale → funnel），
 *   每项 `{ mode, label, url, usable, hint, reason, requires, action, source }`；
 *   `usable=false` 是「这条路现在没开，得先做一步」，同时给可复制的 `action`。
 *
 * **回环监听的陷阱（用户反馈的原话：「只回当前网址」）**：以前 loopback-only 时根本不列局域网地址，
 * 手机上只看到一个 127.0.0.1。现在网卡上的每个 lan/tailscale 地址都照样列出来，
 * 只是 `usable=false` + `reason:"loopback_only"` + `action`（可复制的修复命令）——
 * 客户端才能说「这台机器有 192.168.7.9，但 hub 没监听它，跑这行就行」。
 * 监听在**具体某个非回环地址**时仍只列那一个：其余地址就算列出来也无药可救（那是另一个地址）。
 */
export function reachPlan({ host, port, interfaces, publicEntry = null, scheme = "http" } = {}) {
  const proto = scheme === "https" ? "https" : "http";
  // 候选 URL 统一走这里：TLS 开启时全部变 https（端口不动，避免与反向代理的 443 习惯混淆）。
  const url = (h, p) => urlOf(h, p, proto);
  const found = interfaces ?? probeInterfaces();
  const loopbackOnly = !isWildcardHost(host) && isLoopbackHost(host);
  const wildcard = isWildcardHost(host);
  const publicish = !isWildcardHost(host) && !isLoopbackHost(host);
  // 监听在具体某个非回环地址时，只有它自己是通的（其余地址都进不来）。
  const boundTo = publicish ? [String(host)] : [];
  const loopbackUrl = url("127.0.0.1", port);
  const listenHost = String(host ?? "");
  const listenFix = "pi-hub install --host 0.0.0.0";
  const serveFix = `tailscale serve --bg http://127.0.0.1:${port}`;
  const funnelFix = `tailscale funnel --bg http://127.0.0.1:${port}`;
  const adbFix = `adb -s <serial> reverse tcp:${port} tcp:${port}`;
  const lanList = wildcard ? found.lan : boundTo.filter((a) => classifyAddress("", a) === "lan");
  const tsList = wildcard ? found.tailscale : boundTo.filter((a) => isTailscaleV4(a));
  const v6Fix = "pi-hub install --host ::";
  const v6List = wildcard ? (found.v6 ?? []) : boundTo.filter((a) => isGlobalV6(a));
  const v4Fix = "pi-hub install --host 0.0.0.0";
  const v4List = wildcard ? (found.v4public ?? []) : boundTo.filter((a) => isGlobalV4(a));
  // 回环监听时把网卡地址也列出来（usable=false）：客户端要能看见「机器其实有这些地址，只是没监听」。
  const lanRows = loopbackOnly ? found.lan : lanList;
  const tsRows = loopbackOnly ? found.tailscale : tsList;
  const v6Rows = loopbackOnly ? (found.v6 ?? []) : v6List;
  const v4Rows = loopbackOnly ? (found.v4public ?? []) : v4List;
  const lanCandidate = (address) => {
    const usable = wildcard || lanList.includes(address);
    return {
      mode: "lan",
      label: REACH_MODES[2].label,
      url: url(address, port),
      usable,
      hint: usable
        ? "手机与这台电脑连同一个 WiFi；连不上多半是电脑防火墙挡了端口"
        : "hub 现在只监听回环，这个局域网地址还没人应答：改监听地址后它才生效",
      reason: usable ? null : "loopback_only",
      requires: usable ? null : "listen",
      action: usable ? null : listenFix,
      source: "interface",
    };
  };
  const tailscaleCandidate = (address) => {
    const usable = wildcard || tsList.includes(address);
    return {
      mode: "tailscale",
      label: REACH_MODES[3].label,
      url: url(address, port),
      usable,
      hint: usable
        ? "手机装 Tailscale 并登录同一账号；地址是 tailscale ip -4 的值"
        : `hub 现在只监听回环：不用改监听地址，跑 ${serveFix} 后填这个地址`,
      reason: usable ? null : "loopback_only",
      requires: usable ? null : "tailscale",
      action: usable ? null : serveFix,
      source: "interface",
    };
  };
  const v6Candidate = (address) => {
    const usable = wildcard || v6List.includes(address);
    return {
      mode: "v6",
      label: REACH_MODES[5].label,
      url: url(address, port),
      usable,
      hint: usable
        ? "手机走流量或任意 Wi-Fi 都能连（不占 VPN）：先把 PI_HUB_ALLOW_CIDRS 限定到你的运营商前缀（如 240e::/20、2409::/16、2408::/16，**别忘了加上本机回环 127.0.0.0/8,::1/128，否则 USB 转发与本机浏览器会被 403 挡住**）、开 TOTP；明文 HTTP 不要长期对外开放"
        : "hub 现在没监听这个公网 IPv6：改成双栈监听后它才生效（改完还要配 PI_HUB_ALLOW_CIDRS + TOTP，否则对端会拿到 403）",
      reason: usable ? null : "loopback_only",
      requires: usable ? null : "listen",
      action: usable ? null : v6Fix,
      source: "interface",
    };
  };
  const v4Candidate = (address) => {
    const usable = wildcard || v4List.includes(address);
    return {
      mode: "v4public",
      label: REACH_MODES[6].label,
      url: url(address, port),
      usable,
      hint: usable
        ? "手机走流量也能填这个地址，但**能不能进来取决于运营商/校园网是否放行入站**（多数家宽是 NAT、校园网常封入站 —— 本机实测 114.214.x 从 4G 打过来任意端口都超时）：以手机侧实测延迟为准；能用时先把 PI_HUB_ALLOW_CIDRS 收到来源前缀（含 127.0.0.0/8,::1/128）并开 TOTP"
        : "hub 没监听这个公网 IPv4：改成 --host 0.0.0.0 后它才生效（改完还要配 PI_HUB_ALLOW_CIDRS + TOTP，否则对端会拿到 403）",
      reason: usable ? null : "loopback_only",
      requires: usable ? null : "listen",
      action: usable ? null : v4Fix,
      source: "interface",
    };
  };
  const candidates = [
    {
      mode: "loopback",
      label: REACH_MODES[0].label,
      url: loopbackUrl,
      usable: true,
      hint: "同一台电脑上的浏览器直接打开；换机器连不上它",
      reason: null,
      requires: null,
      action: null,
      source: "listen",
    },
    {
      mode: "usb",
      label: REACH_MODES[1].label,
      url: loopbackUrl,
      usable: false,
      hint: `一根数据线 + ${adbFix}，然后手机填 ${loopbackUrl}`,
      reason: "usb_adb_required",
      requires: "adb",
      action: adbFix,
      source: "listen",
    },
    ...lanRows.map(lanCandidate),
    ...v4Rows.map(v4Candidate),
    ...v6Rows.map(v6Candidate),
    ...tsRows.map(tailscaleCandidate),
  ];
  if (!tsRows.length) {
    // Tailscale 可以不解绑 0.0.0.0：serve 代理到回环就行；funnel 还能直接给公网。
    candidates.push({
      mode: "tailscale",
      label: REACH_MODES[3].label,
      url: url("100.x.y.z", port),
      usable: false,
      hint: `主机装 Tailscale 后：tailscale ip -4 拿地址；不想开 0.0.0.0 就用 ${serveFix}`,
      reason: "no_tailscale",
      requires: "tailscale",
      action: serveFix,
      source: "listen",
    });
  }
  candidates.push(
    publicEntry?.url
      ? {
          mode: publicEntry.mode === "tailscale" ? "tailscale" : "funnel",
          label: publicEntry.mode === "tailscale" ? "Tailscale serve（HTTPS，装 Tailscale 的设备都能连）" : REACH_MODES[4].label,
          url: publicEntry.url,
          usable: true,
          hint:
            publicEntry.mode === "tailscale"
              ? "tailscale serve 已就绪（只对 tailnet 内有效）：手机装 Tailscale 并登录同一账号后直接填这个地址"
              : "公网 HTTPS 已就绪（Funnel / 反代，任何网络都能连）：建议同时开 TOTP（`pi-hub install --totp`）",
          reason: null,
          requires: null,
          action: null,
          source: "public",
          publicEntry: true,
        }
      : {
          mode: "funnel",
          label: REACH_MODES[4].label,
          url: "https://<机器名>.<tailnet>.ts.net",
          usable: false,
          hint: `${funnelFix}（公网 HTTPS，会同时开 serve）；或自建反代 + 证书`,
          reason: "no_public_entry",
          requires: "funnel",
          action: funnelFix,
          source: "listen",
        },
  );
  const publicUrl = publicEntry?.url ?? null;
  const nextStep = loopbackOnly
    ? publicUrl
      ? `手机要连：填 ${publicUrl}（公网 HTTPS 已就绪，不用改监听地址）`
      : tsList.length
        ? "手机要连：走 USB（adb reverse）或 Tailscale serve（不用改监听地址）"
        : "手机要连：从易到难 = USB 数据线 / 同一 WiFi（pi-hub install --host 0.0.0.0）/ Tailscale"
    : "手机照下面任意一条可用的地址填";
  return {
    listeningAll: wildcard,
    listeningLoopbackOnly: loopbackOnly,
    // 服务端现在到底怎么监听的（客户端据此说「只监听回环」+ 给修复命令，不再自己猜）。
    listen: { host: listenHost, port: Number(port), loopbackOnly, wildcard },
    candidates,
    // `all` 含 bridge/other（诊断用），候选只来自 lan/v4public/v6/tailscale（对端真能连的那几类）。
    interfaces: { lan: found.lan, tailscale: found.tailscale, v6: found.v6 ?? [], v4public: found.v4public ?? [], all: found.all ?? [] },
    publicEntry: publicEntry ?? null,
    nextStep,
  };
}

/** banner/CLI 用的一屏文案（只列「现在能用」的，再补一行「还能怎么接」）。 */
export function formatReachLines(plan, { indent = "  " } = {}) {
  const lines = [];
  const REACH_NAME = {
    loopback: "本机",
    lan: "局域网",
    v6: "IPv6",
    v4public: "公网 IPv4",
    tailscale: "Tailscale",
    funnel: "公网 HTTPS",
  };
  const nameOf = (mode) => REACH_NAME[mode] ?? "公网 HTTPS";
  for (const c of plan.candidates) {
    if (!c.usable) continue;
    lines.push(`${indent}${nameOf(c.mode)}  ${c.url}`);
  }
  // 不可用的按**接法**去重（同一接法多块网卡时一行就够，别把 banner 刷成一片）。
  const later = [];
  const seen = new Set();
  for (const c of plan.candidates) {
    if (c.usable || seen.has(c.mode)) continue;
    seen.add(c.mode);
    later.push(c);
  }
  if (later.length) {
    lines.push(`${indent}还能这样接（从易到难）：`);
    for (const c of later) lines.push(`${indent}  · ${c.label}：${c.hint}`);
  }
  const tutorialBase = plan.publicEntry?.url ?? plan.candidates.find((c) => c.mode === "loopback")?.url ?? "";
  lines.push(`${indent}完整教程：pi-hub web --tutorial（本机）或 ${tutorialBase}/tutorial.html`);
  return lines;
}

/**
 * 首次运行（还没配对过任何设备）时多打一段「下一步做什么」。
 * `phoneUrls` 是 reachPlan 里现在真能用的非回环地址；为空 = 只监听回环，
 * 这时不能说「填上面那个地址」（上面根本没有），要直接给两条不依赖改监听的路。
 */
export function formatFirstRunLines({ loopbackUrl, phoneUrls = [], code } = {}) {
  const base = loopbackUrl ?? "http://127.0.0.1:6768";
  const pair = code ? `，配对码 ${code}` : "（要新码：`pi-hub token --pair`）";
  const lines = [
    "第一次跑？三条路，按容易程度挑：",
    `  1) 就在这台电脑用：浏览器打开 ${base} ，令牌用 \`pi-hub token\``,
    phoneUrls.length
      ? `  2) 手机上用：App 里填 ${phoneUrls.join(" 或 ")}${pair}`
      : `  2) 手机上用：现在只监听回环。最快的两步 = USB 数据线（adb reverse tcp:${new URL(base).port} tcp:${new URL(base).port}）或 Tailscale（tailscale serve --bg ${base}）${pair}`,
    "  3) 外网也要用：Tailscale（内网）或 tailscale funnel（公网 HTTPS），见 `pi-hub web --tutorial` 的 ③④⑤",
  ];
  return lines;
}
