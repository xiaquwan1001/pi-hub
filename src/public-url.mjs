// 公网 / 反代入口（Tailscale Funnel、serve、Caddy、cloudflared…）的发现与归一。
//
// 为什么需要：hub 常常「只听回环 + 由反代终止 TLS」，这时手机能连的地址根本不在网卡上
// （`os.networkInterfaces()` 里没有），`reachPlan` 以前只能给一条占位 `https://<机器名>.<tailnet>.ts.net`
// 且 `usable=false` —— App 的「从服务器获取可用地址」于是永远不推荐这条**实际已经能用**的路，
// 用户只能自己去电脑上抄 hostname。用户反馈原话：「funnel 模式也能用于监听非局域网访问」。
//
// 分层（都能离线测）：`normalizePublicUrl` / `parseServeStatus` / `selectPublicEntry` 是纯函数；
// `detectPublicEntry()` 是唯一会 spawn `tailscale` 的一层，失败一律返回 null（绝不因此起不来）。
import { execFileSync } from "node:child_process";

/** 公网入口候选（`mode` 与 reachPlan 的 mode 同一套词表）。 */
export const PUBLIC_MODES = new Set(["funnel", "tailscale"]);

/**
 * 归一一个公网地址：只收 http(s)，去尾斜杠，没写 scheme 就补 `https://`
 * （公网入口几乎都是 TLS，补 http 会把人带到 80 端口上）。空/非法 → null。
 */
export function normalizePublicUrl(raw) {
  let text = String(raw ?? "").trim();
  if (!text) return null;
  const m = /^(https?):\/\//i.exec(text);
  const scheme = m ? m[1].toLowerCase() : "https";
  if (m) text = text.slice(m[0].length);
  text = text.trim().replace(/\/+$/, "");
  if (!text || /[\s]/.test(text)) return null;
  // 允许带路径（反代常挂在子路径下），但至少要有主机名
  if (!/^[A-Za-z0-9.[\]:_-]+/.test(text)) return null;
  return `${scheme}://${text}`;
}

/**
 * 解析 `tailscale serve status` 的文本。
 * 真实输出（本机实测）：
 *   # Funnel on:
 *   #     - https://xuqianhui.tail7a2807.ts.net
 *
 *   https://xuqianhui.tail7a2807.ts.net (Funnel on)
 *   |-- / proxy http://127.0.0.1:6768
 * 返回 `{ url, funnelOn, targets }`：`targets` 是转发目标里出现的 `host:port`（用于判断代理的是不是本 hub）。
 */
export function parseServeStatus(text) {
  const raw = String(text ?? "");
  if (!raw.trim()) return null;
  const funnelOn = /Funnel on/i.test(raw);
  // 注释行里的 `- https://host` 也算（老版本只打那一行）
  const urls = [...raw.matchAll(/https?:\/\/[A-Za-z0-9.[\]_-]+/g)].map((m) => m[0]);
  const url = urls.map(normalizePublicUrl).find(Boolean) ?? null;
  const targets = [...raw.matchAll(/\b(?:https?:\/\/)?([A-Za-z0-9.[\]_-]+):(\d{1,5})\b/g)]
    .filter((m) => !/^https?$/i.test(m[1]))
    .map((m) => `${m[1]}:${m[2]}`);
  if (!url) return null;
  return { url, funnelOn, targets };
}

/** serve 状态是否把这个端口代理进来了（`127.0.0.1:6768` / `localhost:6768` / 任一网卡 IP:6768）。 */
export function serveTargetsPort(parsed, port) {
  if (!parsed || !Number.isInteger(port)) return false;
  const wanted = `:${port}`;
  return parsed.targets.some((t) => t.endsWith(wanted));
}

/**
 * 选公网入口：`PI_HUB_PUBLIC_URL`（显式配置）优先，其次 `tailscale serve status` 里代理了本端口的那个。
 * 纯函数：exec 结果由调用方喂进来（`detectPublicEntry` 负责跑命令）。
 * @returns {{url:string, mode:"funnel"|"tailscale", source:"env"|"tailscale", funnelOn:boolean}|null}
 */
export function selectPublicEntry({ env = process.env, serveStatusText = "", port } = {}) {
  const envUrl = normalizePublicUrl(env.PI_HUB_PUBLIC_URL);
  if (envUrl) {
    const modeRaw = String(env.PI_HUB_PUBLIC_MODE ?? "").trim().toLowerCase();
    // 默认按公网（funnel）算：显式配了公网地址就不该再被判成「只走 Tailscale 内网」
    const mode = modeRaw === "tailscale" ? "tailscale" : "funnel";
    return { url: envUrl, mode, source: "env", funnelOn: mode === "funnel" };
  }
  const parsed = parseServeStatus(serveStatusText);
  if (!parsed || !serveTargetsPort(parsed, port)) return null;
  return {
    url: parsed.url,
    mode: parsed.funnelOn ? "funnel" : "tailscale",
    source: "tailscale",
    funnelOn: parsed.funnelOn,
  };
}

/** 跑一次 `tailscale serve status`（2 s 硬上限）；没有 tailscale / 没登录 / 超时都算「没有公网入口」。 */
export function readTailscaleServeStatus({ exec = execFileSync, timeoutMs = 2000 } = {}) {
  try {
    return String(
      exec("tailscale", ["serve", "status"], {
        encoding: "utf8",
        timeout: timeoutMs,
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
  } catch {
    return "";
  }
}

/** env + tailscale 探测的合体入口（会 spawn，但只在调用方定好节流时调）。 */
export function detectPublicEntry({ env = process.env, port, exec, timeoutMs } = {}) {
  if (normalizePublicUrl(env.PI_HUB_PUBLIC_URL)) return selectPublicEntry({ env, port });
  return selectPublicEntry({ env, serveStatusText: readTailscaleServeStatus({ exec, timeoutMs }), port });
}

/**
 * 带 TTL 的探测缓存：`/v1/reach` 每次刷新都会问一遍，没必要每次都 spawn tailscale。
 * 60 s 足够跟上「刚 ``tailscale funnel --bg`` 完就回 App 刷」的手速，又不会让 serve 反复跑命令。
 */
export function createPublicEntryCache({
  env = process.env,
  ttlMs = 60_000,
  now = () => Date.now(),
  detect = detectPublicEntry,
} = {}) {
  let cached = null;
  return function get(port) {
    const at = now();
    if (cached && cached.port === port && at - cached.at < ttlMs) return cached.entry;
    const entry = detect({ env, port });
    cached = { port, at, entry };
    return entry;
  };
}
