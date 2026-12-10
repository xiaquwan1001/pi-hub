// src/cli/shared.mjs —— 命令模块共用的取数、打印与参数解析。
//
// 分界：bin/pi-hub.mjs 只做「argv 归一 + 命令表查表 + 错误兜底」；
// 凡是不止一个命令会用到的逻辑都落在这里（避免每条命令各抄一份，
// 也避免收敛命令面时又长回第二条大 if 链）。单命令专属的流程留在 src/cli/<name>.mjs。
import { readToken, tokenFile } from "../config.mjs";
import { SOURCE_LABELS, formatListenUrl, resolveListen } from "../listen.mjs";
import { probeInterfaces, reachPlan, reachableHost as reachableHostFrom } from "../reach.mjs";
import { createPublicEntryCache } from "../public-url.mjs";
import { readTlsConfig } from "../tls.mjs";
import { formatChangelogLines, notesForVersion } from "../changelog.mjs";
import { compareVersions, localChangelogEntries } from "../update-check.mjs";

export { formatDuration } from "../cli-control.mjs";
export { tokenFile };

/** `--ttl` 的会话有效期上下界（与 server.mjs 的 sessionTtlMs 校验一致）。 */
export const SESSION_TTL_MIN_MS = 60 * 1000;
export const SESSION_TTL_MAX_MS = 90 * 24 * 60 * 60 * 1000;

/** `60s` / `30m` / `2h` / `90d` → 毫秒；无法解析返回 null。 */
export function parseDurationMs(text) {
  const match = /^(\d+)(s|m|h|d)$/i.exec(String(text ?? "").trim());
  if (!match) return null;
  const unit = { s: 1000, m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 }[match[2].toLowerCase()];
  const value = Number(match[1]) * unit;
  return Number.isSafeInteger(value) ? value : null;
}

export function describeDuration(ms) {
  if (ms % 86400000 === 0) return `${ms / 86400000}d`;
  if (ms % 3600000 === 0) return `${ms / 3600000}h`;
  if (ms % 60000 === 0) return `${ms / 60000}m`;
  return `${Math.round(ms / 1000)}s`;
}

/** `--ttl` 缺省返回 null（让 hub 用 PI_HUB_WEB_TTL_MS 默认值）；越界/格式错直接退出 1。 */
export function readTtlFlag(ctx) {
  const raw = ctx.flag("--ttl", null);
  if (raw === null) return null;
  const value = parseDurationMs(raw);
  if (value === null) {
    console.error("--ttl 格式：60s / 30m / 2h / 90d");
    process.exit(1);
  }
  if (value < SESSION_TTL_MIN_MS || value > SESSION_TTL_MAX_MS) {
    console.error(`--ttl 超出范围：60s .. ${describeDuration(SESSION_TTL_MAX_MS)}`);
    process.exit(1);
  }
  return value;
}

/** ctx 上的目标端口（`--port` 显式给了就是临时实例，只影响这一次操作）。 */
export function apiPort(ctx) {
  return Number(ctx.flag("--port", ctx.PORT));
}

/** 配对/设备/网页会话命令打本机 hub：这些状态只活在 hub 进程里，CLI 是另一进程必须走 HTTP。 */
export async function hubApi(ctx, method, apiPath, body) {
  const token = readToken();
  if (!token) throw new Error("token 不存在：先运行一次 pi-hub start 生成 token 文件");
  const port = apiPort(ctx);
  const res = await fetch(`http://127.0.0.1:${port}${apiPath}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { ok: res.ok, status: res.status, data };
}

export function reportHubError(status, data, fallback) {
  const code = data?.error?.code ? ` ${data.error.code}` : "";
  console.error(`${fallback}（HTTP ${status}${code}）：${data?.error?.message ?? ""}`.trim());
  process.exit(1);
}

/**
 * 探活 `GET /v1/health`。返回 `{up, ok, version, status}`：
 * - `up=false`：连不上（没有进程在听这个端口）；
 * - `up=true, ok=false`：端口有人，但不认当前令牌（AUTH_DISABLED 的 hub 不带令牌也回 200，
 *   所以再打一次无凭据请求，用来区分「关了鉴权」与「令牌对不上」）。
 */
export async function probeHub(apiBase, token) {
  const attempt = async (headers) => {
    const res = await fetch(`${apiBase}/v1/health`, { headers, signal: AbortSignal.timeout(1500) });
    if (!res.ok) return { up: true, ok: false, status: res.status };
    const data = await res.json().catch(() => null);
    return { up: true, ok: data?.ok === true, status: res.status, version: data?.version ?? null };
  };
  try {
    const first = await attempt(token ? { authorization: `Bearer ${token}` } : {});
    if (first.ok || first.status !== 401) return first;
    return await attempt({});
  } catch {
    return { up: false, ok: false, status: null };
  }
}

/** 手机该填哪个地址：监听通配时取本机第一个非回环 IPv4，否则用监听地址。 */
export function reachableHost(host) {
  return reachableHostFrom(host, probeInterfaces());
}

/** 公网入口（Funnel / 反代）：env 优先，其次 `tailscale serve status`；60 s 缓存，失败即「没有」。 */
export const publicEntryFor = createPublicEntryCache({});

/**
 * 本进程应当按 http 还是 https 说话：跟 hub 进程读同一对 env（`PI_HUB_TLS_CERT/KEY`）。
 * 读不了（只配了一半、文件没了）就如实退成 null，不把 CLI 弄崩 —— 真出错会在 hub 启动时报。
 */
export function tlsStateFor(env = process.env) {
  try {
    const t = readTlsConfig(env);
    return t.enabled ? t : null;
  } catch {
    return null;
  }
}

/** `https` 只在真的配了证书时用（否则 CLI 会拼出一个不存在的 https 地址）。 */
export function schemeFor(tls = tlsStateFor()) {
  return tls?.enabled ? "https" : "http";
}

/** 手机真能连上的地址（排除 loopback / 连不上的虚拟网桥，见 src/reach.mjs）。 */
export function phoneUrlsFor(host, port, scheme = schemeFor()) {
  const reach = reachPlan({ host, port, interfaces: probeInterfaces(), publicEntry: publicEntryFor(port), scheme });
  return reach.candidates.filter((c) => c.usable && c.mode !== "loopback").map((c) => c.url);
}

/** 监听地址/端口的来源（只在没有 systemd 单元时打印：那时才由 listen.json/env 决定）。 */
export function listenSourceText(configDir) {
  const current = resolveListen({ env: process.env, configDir, interactive: false });
  return `来源 ${SOURCE_LABELS[current.source] ?? current.source}（${current.sources.host}/${current.sources.port}）`;
}

/** 本机 CHANGELOG 里某一版的段（离线可用；`/v1/update` 的 `currentNotes` 是同一份解析）。 */
export function localNotesFor(version) {
  return notesForVersion(localChangelogEntries(), version);
}

/**
 * 打印一段「改了什么」：标题 + 最多 N 条（内容全部来自 CHANGELOG 解析，这里不写死文案）。
 * 默认按终端宽度截断（一眼扫过）；`maxChars: 0` = 完整条目不截断。
 */
export function printNotes(heading, notes, { maxItems = 3, maxChars = 110 } = {}) {
  const lines = formatChangelogLines(notes, { maxItems, maxChars });
  if (!lines.length) return false;
  console.log(heading);
  for (const line of lines) console.log(line);
  return true;
}

/**
 * `status` 的更新内容：本版段直接读本机 CHANGELOG（离线、零网络）；
 * 「有新版」需要远端版本号，优先问**本机 hub**（它自己 1 h 缓存，通常是毫秒级回环请求）。
 * hub 没跑就只给本版段 —— 不在 status 里现发两个 GitHub 请求（断网时会白等 8 s）。
 */
export async function statusUpdateInfo({ port, token, version }) {
  const fallback = { latest: null, currentNotes: localNotesFor(version), newer: [], error: null };
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/update`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return fallback;
    const data = await res.json();
    return {
      latest: data?.server?.latest ?? null,
      currentNotes: data?.server?.currentNotes ?? fallback.currentNotes,
      newer: Array.isArray(data?.server?.newer) ? data.server.newer : [],
      error: data?.error ?? null,
    };
  } catch {
    return fallback;
  }
}

/** `status` 的一屏输出；返回是否在跑（调用方拿去定退出码）。 */
export function printStatus({ port, host, snap, updateInfo = null, version, entry, configDir, maxLive }) {
  const svc = snap.svc;
  const health = snap.health;
  const running = health.up;
  // 服务真的绑在哪个地址上以 /v1/health.listen 为准：systemd 的 PI_HUB_HOST 会覆盖
  // listen.json，以前 status 打的是「配置里写的」，可能根本没人在监听（新手照着填就错）。
  if (running && health.listen && typeof health.listen.host === "string") {
    host = health.listen.host;
    port = Number(health.listen.port) || port;
  }
  const svcText = svc.usable
    ? `systemd ${svc.unit}.service ${svc.active}/${svc.sub}${svc.mainPid ? `，pid ${svc.mainPid}` : ""}`
    : `${svc.reason ?? "无 systemd 单元"}${snap.pidfile?.pid ? `；pidfile pid ${snap.pidfile.pid}${snap.pidAlive ? "（进程在）" : "（进程已退，残留）"}` : ""}`;
  console.log(`pi-hub ${version}`);
  console.log(`状态  ${running ? "运行中" : "未运行"}  —  ${svcText}`);
  const scheme = health?.tls?.enabled ? "https" : schemeFor();
  const phoneUrls = phoneUrlsFor(host, port, scheme);
  console.log(
    `地址  ${formatListenUrl(host, port, scheme)}${phoneUrls.length ? `（手机填 ${phoneUrls.join(" 或 ")}）` : "（只在回环：手机要连同网/反代，见 pi-hub web --tutorial）"}`,
  );
  const tls = health?.tls?.enabled ? health.tls : tlsStateFor();
  if (tls?.enabled !== false && tls?.fingerprint256) {
    console.log(`TLS   ${tls.selfSigned ? "自签" : "CA 签发"}  指纹 sha256 ${tls.fingerprint256}${tls.validTo ? `  到期 ${tls.validTo}` : ""}`);
  }
  if (!svc.usable) console.log(`监听  ${listenSourceText(configDir)}`);
  if (health.ok) {
    console.log(`会话  ${health.liveSessions ?? "?"} live${health.piVersion ? `  —  pi ${health.piVersion}` : ""}  —  write guard: ${health.sessionLock === "owner" ? "owner pointer" : health.sessionLock ?? "?"}`);
    console.log(`令牌  ${tokenFile()}`);
  } else if (health.unauthorized) {
    console.log(`端口  ${port} 上有 hub，但不认本机主令牌（HTTP 401）—— 令牌文件 ${tokenFile()}`);
  } else if (health.forbidden) {
    console.log(`端口  ${port} 上有 hub，但拒绝本机来源（HTTP 403，看 PI_HUB_ALLOW_CIDRS）`);
  } else if (snap.pidfile?.pid && !snap.pidAlive) {
    console.log("提示  残留的 pidfile：下次 start 会覆盖（也可 `pi-hub stop` 清掉）");
  }
  // 「最大同时存活会话」的生效值与来源：settings.json > PI_HUB_MAX_LIVE > 3（改法见 pi-hub install --max-live）。
  console.log(`上限  ${maxLive.value} live（来源 ${maxLive.source}）`);
  // 本机双前缀坑：PATH 上的 pi-hub 可能是另一份安装，status 必须说清「我这份在哪」。
  console.log(`安装  ${entry}（node ${process.version}）`);
  // 「改了什么」：本版段（离线）+ 有新版时的版本行。内容来自 CHANGELOG.mjs，和 /v1/update 同源。
  const currentNotes = updateInfo?.currentNotes ?? localNotesFor(version);
  const currentVersion = currentNotes?.version ?? version;
  if (currentNotes?.items?.length) {
    const heading = `\n本版更新（v${currentVersion}${currentNotes.date ? ` — ${currentNotes.date}` : ""}）`;
    printNotes(heading, currentNotes, { maxItems: 3 });
  }
  const latest = updateInfo?.latest ?? null;
  if (latest && compareVersions(latest, currentVersion) > 0) {
    console.log(`有新版 v${currentVersion} → v${latest}`);
    const newerNotes = updateInfo?.newer?.[0] ?? null;
    printNotes(`  新版本改了什么（v${newerNotes?.version ?? latest}）`, newerNotes ?? currentNotes, { maxItems: 3 });
    console.log("  完整改动：pi-hub update --notes    升级：pi-hub update");
  }
  console.log(running ? `\n启停  pi-hub restart / pi-hub stop；手机配对码：pi-hub token --pair` : `\n启动  pi-hub start（或 pi-hub web 直接开浏览器）`);
  return running;
}

/** 生成一次性 6 位配对码（走 hub HTTP；hub 没跑就说清楚）。 */
export async function createPairCode(ctx) {
  let result;
  try {
    result = await hubApi(ctx, "POST", "/v1/pair/code");
  } catch (err) {
    console.error(`无法连接 hub（127.0.0.1:${apiPort(ctx)}）：${err.message}`);
    process.exit(1);
  }
  if (!result.ok) reportHubError(result.status, result.data, "生成配对码失败");
  const code = result.data?.code ?? "";
  const expiresAt = Date.parse(result.data?.expiresAt ?? "");
  const seconds = Number.isFinite(expiresAt) ? Math.max(0, Math.round((expiresAt - Date.now()) / 1000)) : 0;
  return { code, seconds };
}

/** 配对码 + 手机该填的地址（原 `pi-hub auth` 的默认输出，现在是 `start` 的收尾）。 */
export async function printPairCode(ctx, { port, host }) {
  const { code, seconds } = await createPairCode(ctx);
  console.log(`配对码 ${code}（${seconds}s 内有效，一次性）`);
  const phoneUrls = phoneUrlsFor(host, port, schemeFor());
  const hint = phoneUrls.length ? phoneUrls.join(" 或 ") : `${formatListenUrl("127.0.0.1", port, schemeFor())}（仅回环；手机要用见 pi-hub web --tutorial 的 USB/Tailscale 两种接法）`;
  console.log(`  App 里填地址：${hint}`);
  const tls = tlsStateFor();
  if (tls) console.log(`  TLS 指纹（自签证书时手动核对）：sha256 ${tls.fingerprint256}`);
  console.log("  设置页「设备配对」输入上面这 6 位数字");
  console.log("  主令牌（curl/CI 用）：pi-hub token");
}
