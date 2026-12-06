// 「手机/别的机器该填哪个地址」：候选枚举 + 难度排序文案（纯函数优先，探测单独一层）。
//
// 为什么单独成模块：banner、`pi-hub auth`、`pi-hub status`、`/v1/reach`（网页端新手向导）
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

function isPrivateV4(address) {
  const parts = String(address ?? "").split(".");
  if (parts.length !== 4) return false;
  const [a, b] = parts.map(Number);
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

/**
 * 一个网卡地址的归类：`tailscale` / `lan` / `bridge`（对端连不上的虚拟网桥）/ `other`。
 * 只认 IPv4：手机 App 与 `tailscale ip -4` 都按 v4 填地址，v6 链接要额外套方括号，先不猜。
 */
export function classifyAddress(name, address) {
  if (isTailscaleV4(address)) return "tailscale";
  if (BRIDGE_IFACE_RE.test(String(name ?? ""))) return "bridge";
  if (isPrivateV4(address)) return "lan";
  return "other";
}

/**
 * `os.networkInterfaces()` 形状 → { all:[{name,address,kind}], tailscale, lan }。
 * `bridge`/`other` 保留在 `all` 里（诊断/调试用），但绝不进候选地址。
 */
export function classifyInterfaces(interfaces = {}) {
  const all = [];
  for (const [name, addrs] of Object.entries(interfaces ?? {})) {
    for (const addr of addrs ?? []) {
      if (addr?.family !== "IPv4" || addr.internal) continue;
      all.push({ name, address: addr.address, kind: classifyAddress(name, addr.address) });
    }
  }
  const pick = (kind) => all.filter((a) => a.kind === kind).map((a) => a.address);
  return { all, tailscale: pick("tailscale"), lan: pick("lan") };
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

function url(host, port) {
  const text = String(host);
  const hasBracket = text.includes(":") && !text.startsWith("[");
  return `http://${hasBracket ? `[${text}]` : text}:${port}`;
}

/**
 * 生成接入方案。
 * - `host` 是 hub 实际监听的地址：回环 ⇒ 只有本机浏览器能直连（手机要走 USB / Tailscale serve / 反代）
 * - `port` 是实际端口
 * - `publicEntry`（可选）是反代/Funnel 的对外地址（`src/public-url.mjs` 发现的）：
 *   有它就把这条候选标成 `usable=true`，因为它是**唯一一根本不在网卡上**但真能用的路。
 * - 返回 `{ listeningAll, candidates, nextStep }`：
 *   `candidates` 按难度升序，每项 `{ mode, label, url, usable, hint }`；
 *   `usable=false` 是「这条路现在没开，得先做一步」，不是错误。
 */
export function reachPlan({ host, port, interfaces, publicEntry = null } = {}) {
  const found = interfaces ?? probeInterfaces();
  const loopbackOnly = !isWildcardHost(host) && isLoopbackHost(host);
  const publicish = !isWildcardHost(host) && !isLoopbackHost(host);
  // 监听在具体某个非回环地址时，只有它自己是通的（其余地址都进不来）。
  const boundTo = publicish ? [String(host)] : [];
  const lanList = isWildcardHost(host) ? found.lan : boundTo.filter((a) => classifyAddress("", a) === "lan");
  const tsList = isWildcardHost(host) ? found.tailscale : boundTo.filter((a) => isTailscaleV4(a));
  const loopbackUrl = url("127.0.0.1", port);
  const candidates = [
    {
      mode: "loopback",
      label: REACH_MODES[0].label,
      url: loopbackUrl,
      usable: true,
      hint: "同一台电脑上的浏览器直接打开；换机器连不上它",
    },
    {
      mode: "usb",
      label: REACH_MODES[1].label,
      url: loopbackUrl,
      usable: false,
      hint: `一根数据线 + adb -s <serial> reverse tcp:${port} tcp:${port}，然后手机填 ${loopbackUrl}`,
    },
    ...lanList.map((address) => ({
      mode: "lan",
      label: REACH_MODES[2].label,
      url: url(address, port),
      usable: true,
      hint: "手机与这台电脑连同一个 WiFi；连不上多半是电脑防火墙挡了端口",
    })),
    ...tsList.map((address) => ({
      mode: "tailscale",
      label: REACH_MODES[3].label,
      url: url(address, port),
      usable: true,
      hint: "手机装 Tailscale 并登录同一账号；地址是 tailscale ip -4 的值",
    })),
  ];
  if (!tsList.length) {
    // Tailscale 可以不解绑 0.0.0.0：serve 代理到回环就行；funnel 还能直接给公网。
    candidates.push({
      mode: "tailscale",
      label: REACH_MODES[3].label,
      url: url("100.x.y.z", port),
      usable: false,
      hint: "主机装 Tailscale 后：tailscale ip -4 拿地址；不想开 0.0.0.0 就用 tailscale serve --bg http://127.0.0.1:" + port,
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
              : "公网 HTTPS 已就绪（Funnel / 反代，任何网络都能连）：建议同时开 TOTP（`pi-hub totp setup`）",
          publicEntry: true,
        }
      : {
          mode: "funnel",
          label: REACH_MODES[4].label,
          url: "https://<机器名>.<tailnet>.ts.net",
          usable: false,
          hint: `tailscale funnel --bg http://127.0.0.1:${port}（公网 HTTPS，会同时开 serve）；或自建反代 + 证书`,
        },
  );
  const publicUrl = publicEntry?.url ?? null;
  const nextStep = loopbackOnly
    ? publicUrl
      ? `手机要连：填 ${publicUrl}（公网 HTTPS 已就绪，不用改监听地址）`
      : tsList.length
        ? "手机要连：走 USB（adb reverse）或 Tailscale serve（不用改监听地址）"
        : "手机要连：从易到难 = USB 数据线 / 同一 WiFi（pi-hub listen --host 0.0.0.0）/ Tailscale"
    : "手机照下面任意一条可用的地址填";
  return {
    listeningAll: isWildcardHost(host),
    listeningLoopbackOnly: loopbackOnly,
    candidates,
    interfaces: { lan: found.lan, tailscale: found.tailscale },
    publicEntry: publicEntry ?? null,
    nextStep,
  };
}

/** banner/CLI 用的一屏文案（只列「现在能用」的，再补一行「还能怎么接」）。 */
export function formatReachLines(plan, { indent = "  " } = {}) {
  const lines = [];
  const nameOf = (mode) =>
    mode === "loopback" ? "本机" : mode === "lan" ? "局域网" : mode === "tailscale" ? "Tailscale" : "公网 HTTPS";
  for (const c of plan.candidates) {
    if (!c.usable) continue;
    lines.push(`${indent}${nameOf(c.mode)}  ${c.url}`);
  }
  const later = plan.candidates.filter((c) => !c.usable);
  if (later.length) {
    lines.push(`${indent}还能这样接（从易到难）：`);
    for (const c of later) lines.push(`${indent}  · ${c.label}：${c.hint}`);
  }
  const tutorialBase = plan.publicEntry?.url ?? plan.candidates.find((c) => c.mode === "loopback")?.url ?? "";
  lines.push(`${indent}完整教程：pi-hub tutorial（本机）或 ${tutorialBase}/tutorial.html`);
  return lines;
}

/**
 * 首次运行（还没配对过任何设备）时多打一段「下一步做什么」。
 * `phoneUrls` 是 reachPlan 里现在真能用的非回环地址；为空 = 只监听回环，
 * 这时不能说「填上面那个地址」（上面根本没有），要直接给两条不依赖改监听的路。
 */
export function formatFirstRunLines({ loopbackUrl, phoneUrls = [], code } = {}) {
  const base = loopbackUrl ?? "http://127.0.0.1:6768";
  const pair = code ? `，配对码 ${code}` : "（要新码：`pi-hub auth`）";
  const lines = [
    "第一次跑？三条路，按容易程度挑：",
    `  1) 就在这台电脑用：浏览器打开 ${base} ，令牌用 \`pi-hub token\``,
    phoneUrls.length
      ? `  2) 手机上用：App 里填 ${phoneUrls.join(" 或 ")}${pair}`
      : `  2) 手机上用：现在只监听回环。最快的两步 = USB 数据线（adb reverse tcp:${new URL(base).port} tcp:${new URL(base).port}）或 Tailscale（tailscale serve --bg ${base}）${pair}`,
    "  3) 外网也要用：Tailscale（内网）或 tailscale funnel（公网 HTTPS），见 `pi-hub tutorial` 的 ③④⑤",
  ];
  return lines;
}
