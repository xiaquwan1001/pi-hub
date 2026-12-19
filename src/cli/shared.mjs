// src/cli/shared.mjs —— 命令模块共用的取数、打印与参数解析。
//
// 分界：bin/pi-hub.mjs 只做「argv 归一 + 命令表查表 + 错误兜底」；
// 凡是不止一个命令会用到的逻辑都落在这里（避免每条命令各抄一份，
// 也避免收敛命令面时又长回第二条大 if 链）。单命令专属的流程留在 src/cli/<name>.mjs。
import { createInterface } from "node:readline/promises";

import { readToken, tokenFile } from "../config.mjs";
import { probeHealth } from "../cli-control.mjs";
import { clearRestartIntent, readRestartIntent, writeRestartIntent } from "../admin.mjs";
import { SOURCE_LABELS, formatListenUrl, resolveListen } from "../listen.mjs";
import { probeInterfaces, reachPlan, reachableHost as reachableHostFrom } from "../reach.mjs";
import { createPublicEntryCache } from "../public-url.mjs";
import { readTlsConfig } from "../tls.mjs";
import { formatChangelogLines, notesForVersion } from "../changelog.mjs";
import { compareVersions, localChangelogEntries } from "../update-check.mjs";

export { formatDuration } from "../cli-control.mjs";
export { tokenFile };
export { clearRestartIntent, readRestartIntent, writeRestartIntent };

// ---------- 活跃会话闸门（ops-stability-r1 K2） ----------

/** 一行会话怎么展示（标题回退链与服务端/两端 UI 同口径，不暴露裸 id）。 */
export function liveSessionLabel(row) {
  const raw = row?.title ?? row?.name ?? row?.preview ?? null;
  const first = typeof raw === "string" ? raw.split("\n")[0].trim() : "";
  const shortId = String(row?.id ?? "").slice(0, 8) || "?";
  return { id: shortId, title: first ? (first.length > 40 ? `${first.slice(0, 40)}…` : first) : "（未命名）", streaming: row?.streaming === true || row?.status === "running" };
}

/**
 * 至多 N 行清单（TTY 里不刷屏；非 TTY 的 stderr 也够定位）。
 *
 * `pid`：live 行带上会话子进程 pid（`/v1/sessions?live=1` 的会话快照里就有），没有就整段省略
 * ——绝不印 `pid null`。`count`/`reason` 只在「有 live 会话但一行明细都拿不到」时用：
 * 那时必须留一行兜底（2026-12-14 用户实测：「打断 6 个活跃会话：」下面一行明细都没有）。
 */
export function liveSessionLines(rows, { limit = Infinity, count = null, reason = null } = {}) {
  const list = rows ?? [];
  if (!list.length) {
    if (Number(count) > 0) return [`  · （取不到会话明细：${reason || "hub 没有返回会话行"}）`];
    return [];
  }
  const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : list.length;
  const lines = list.slice(0, cap).map((row) => {
    const v = liveSessionLabel(row);
    const pid = Number.isInteger(row?.pid) && row.pid > 0 ? `  pid ${row.pid}` : "";
    const cwd = typeof row?.cwd === "string" && row.cwd.trim() ? `  ${row.cwd.trim()}` : "";
    return `  · ${v.id}  ${v.title}${v.streaming ? "（正在生成）" : ""}${pid}${cwd}`;
  });
  if (list.length > cap) lines.push(`  … 还有 ${list.length - cap} 个`);
  return lines;
}

/**
 * 纯决策（测试直接断言）：live>0 时是否要问、直接做、还是拒绝。
 * - 无 live / --yes / --dry-run → proceed
 * - 交互 TTY → ask
 * - 非交互且没 --yes → refuse（调用方 exit 4）
 */
export function planLiveGuard({ liveCount = 0, isTTY = false, yes = false, dryRun = false } = {}) {
  if (liveCount <= 0) return "proceed";
  if (yes) return "proceed";
  if (dryRun) return "proceed";
  return isTTY ? "ask" : "refuse";
}

/** 读本机 hub 的 live 会话（health 计数 + `/v1/sessions?live=1` 的名称/pid；不可达时只报 0/unknown）。
 *
 * `rows` 为空而 `count > 0` 时 `reason` 说明原因（探活失败 / HTTP 401 / 超时 …），
 * 由 `liveSessionLines` 落成一行兜底 —— 用户看到的那次 update 就是「只有数量、没有明细」。
 */
export async function probeLiveSessions({ port, token = readToken(), timeout = 1500 } = {}) {
  const health = await probeHealth({ port, host: "127.0.0.1", token, timeout });
  if (!health.ok) return { reachable: health.up === true, ok: false, count: 0, rows: [], reason: "hub 没应答（可能没在跑）" };
  const count = health.liveSessions ?? 0;
  let rows = [];
  let reason = null;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/sessions?live=1`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(3000),
    });
    if (res.ok) {
      const data = await res.json();
      // `?live=1` 分支返回的就是「活会话快照」全量（端点只回 live），行里**没有** `live` 字段
      // —— 以前这里 `row.live === true` 过滤，在真 hub 上恒为假 ⇒ rows 恒空 ⇒「打断 N 个」
      // 下面一行明细都没有（2026-12-14 用户实测）。不要再按一个不存在的字段筛。
      rows = (data?.sessions ?? [])
        .filter((row) => typeof row?.id === "string" && row.id)
        .map((row) => ({ id: row.id, title: row.name ?? row.preview ?? null, streaming: row.status === "running", pid: row.pid ?? null, cwd: row.cwd ?? null }));
      if (!rows.length && count > 0) reason = "服务端没有返回 live 行";
    } else {
      reason = `HTTP ${res.status}`;
    }
  } catch (err) {
    // 名称拿不到不影响计数：退回 health.liveSessions，但要说清楚为什么没有明细。
    reason = err?.name === "TimeoutError" || err?.name === "AbortError" ? "请求超时（3s）" : (err?.message ?? String(err));
  }
  return { reachable: true, ok: true, count: count || rows.length, rows, reason };
}

/**
 * 交互确认只此一处（`update.mjs` 自己的 askLine 是历史遗留，行为同口径）。
 * `node:readline` 的 `question` 是回调式（返回 undefined），这里必须用 `node:readline/promises`，
 * 否则 `await` 拿到 undefined ⇒ 任何确认都会被当成「取消」（2026-12-12 现场：`pi-hub stop`
 * 在 TTY 下直接 ReferenceError，因为 `readline` 连 import 都没有）。
 * 读不到输入（Ctrl-D / stdin 关闭 / 非 TTY）一律当「取消」，不抛栈。
 */
export async function askLine(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    // EOF（Ctrl-D / stdin 关闭）时 `question()` 的 promise **永远不会 settle**（Node 只在
    // close 事件里收尾）——直接 await 会让命令挂死或触发 unsettled top-level await（exit 13）。
    // 所以 close 与 question 谁先到用谁，close 一律按「取消」处理。
    return await new Promise((resolve) => {
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      rl.once("close", () => done(""));
      rl.question(question).then(done, () => done(""));
    });
  } finally {
    rl.close();
  }
}

/**
 * restart/stop/update 的统一闸门：live>0 时打印清单并确认。
 * @returns {Promise<{proceed:boolean, code?:number, live?:object}>}
 *   `code` 只在拒绝时给：1 = 用户答 N；4 = 非交互缺 --yes（稳定退出码，脚本可判）。
 */
export async function confirmLiveGuard(ctx, { action = "重启", port, token = readToken(), resumeText = null, out = console, isTTY = process.stdin?.isTTY === true, ask = askLine } = {}) {
  const yes = ctx.has("--yes") || ctx.has("-y");
  const dryRun = ctx.has("--dry-run");
  let live;
  try {
    live = await probeLiveSessions({ port, token });
  } catch {
    live = { reachable: false, ok: false, count: 0, rows: [] };
  }
  const decision = planLiveGuard({ liveCount: live.count, isTTY, yes, dryRun });
  if (decision === "proceed") {
    if (dryRun && live.count > 0) {
      out.log(`${action}会打断 ${live.count} 个活跃会话：`);
      for (const line of liveSessionLines(live.rows, { count: live.count, reason: live.reason })) out.log(line);
      if (resumeText) out.log(resumeText);
    }
    return { proceed: true, live };
  }
  if (decision === "refuse") {
    out.error(`检测到 ${live.count} 个活跃会话（${action}会打断它们）：`);
    for (const line of liveSessionLines(live.rows, { count: live.count, reason: live.reason })) out.error(line);
    if (resumeText) out.error(resumeText);
    out.error(`当前不是交互终端：确认后加 --yes 再跑；--dry-run 只打印计划。`);
    return { proceed: false, code: 4, live };
  }
  out.log(`${action}会打断 ${live.count} 个活跃会话：`);
  for (const line of liveSessionLines(live.rows, { count: live.count, reason: live.reason })) out.log(line);
  if (resumeText) out.log(resumeText);
  let answer = "";
  try {
    answer = await ask("继续？[y/N] ");
  } catch (error) {
    // 终端不可用/读入失败：不能把栈甩给用户，也不能默认执行破坏性动作。
    out.error(`读不到确认输入${error?.message ? `（${error.message}）` : ""}：没有执行${action}。`);
    out.error("  确认要执行请加 --yes（脚本里同理）；只看会打断谁用 --dry-run；先看状态用 pi-hub status。");
    return { proceed: false, code: 4, live };
  }
  if (!/^(y|yes)$/i.test(String(answer ?? "").trim())) {
    out.log("已取消（没有改动任何东西）");
    return { proceed: false, code: 1, live };
  }
  return { proceed: true, live };
}

/** 从 argv 收集可重复的「id 列表」flag（`--name a,b --name=c`）。 */
export function collectFlagTokens(argv = [], name) {
  const out = [];
  const push = (raw) => {
    for (const token of String(raw ?? "").split(/[\s,]+/)) {
      const id = token.trim();
      if (id) out.push(id);
    }
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === name) {
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) push(next);
    } else if (arg.startsWith(`${name}=`)) {
      push(arg.slice(name.length + 1));
    }
  }
  return out;
}

/** 取单个字符串 flag 的值（`--name v` 或 `--name=v`）；没给/下一个是 flag → null。 */
export function flagValueOf(argv = [], name) {
  const inline = argv.find((a) => a.startsWith(`${name}=`));
  if (inline !== undefined) return inline.slice(name.length + 1);
  const i = argv.indexOf(name);
  if (i < 0) return null;
  const next = argv[i + 1];
  if (next === undefined || next.startsWith("-")) return null;
  return next;
}

/**
 * 重启控制台的 CLI 选择：`--resume-sessions <id,...>`（白名单） / `--skip-sessions <id,...>`（黑名单）
 * / `--resume-prompt <text>`（覆盖继续提示）。id 接受完整 id 或唯一前缀（命令行只打 8 位短 id）。
 * @returns {{resumeSessions:string[]|null, resumePrompts:Record<string,string>|null, error?:string}}
 */
export function resolveResumeSelection(argv = [], liveRows = []) {
  const only = collectFlagTokens(argv, "--resume-sessions");
  const skip = collectFlagTokens(argv, "--skip-sessions");
  const promptRaw = flagValueOf(argv, "--resume-prompt");
  if (only.length && skip.length) return { resumeSessions: null, resumePrompts: null, error: "--resume-sessions 与 --skip-sessions 不能同时给" };
  const allIds = (liveRows ?? []).map((row) => row?.id).filter((id) => typeof id === "string" && id);
  const resolve = (tokens) => {
    const out = [];
    for (const token of tokens) {
      if (allIds.includes(token)) {
        out.push(token);
        continue;
      }
      const hits = allIds.filter((id) => id.startsWith(token));
      if (hits.length === 1) out.push(hits[0]);
      else if (hits.length > 1) return { error: `会话 id 前缀 ${token} 命中 ${hits.length} 个，请写长一点` };
      else return { error: `找不到会话 ${token}（先看 --dry-run 的清单）` };
    }
    return { ids: [...new Set(out)] };
  };
  let selection = null;
  if (only.length) {
    const resolved = resolve(only);
    if (resolved.error) return { resumeSessions: null, resumePrompts: null, error: resolved.error };
    selection = resolved.ids;
  } else if (skip.length) {
    const resolved = resolve(skip);
    if (resolved.error) return { resumeSessions: null, resumePrompts: null, error: resolved.error };
    const excluded = new Set(resolved.ids);
    selection = allIds.filter((id) => !excluded.has(id));
  }
  let prompts = null;
  const prompt = typeof promptRaw === "string" ? promptRaw.trim() : "";
  if (prompt) {
    const targets = selection ?? allIds;
    prompts = {};
    for (const id of targets) prompts[id] = prompt;
    if (!Object.keys(prompts).length) prompts = null;
  }
  return { resumeSessions: selection, resumePrompts: prompts };
}

/** `--resume` / `--no-resume`（同给 = 用法错误，返回 `{error:true}`）。 */
export function resolveResumeFlag(ctx) {
  const on = ctx.has("--resume");
  const off = ctx.has("--no-resume");
  if (on && off) return { error: "--resume 与 --no-resume 不能同时给" };
  if (on) return { value: true };
  if (off) return { value: false };
  return { value: undefined };
}

/**
 * `status` 的版本错配行（K1）；老 hub / 读不到磁盘版本时不出噪声。
 *
 * 磁盘版本优先取运行进程自己报的 `health.installedVersion`（它才知道自己安装前缀里是什么），
 * 但**老 hub（< 0.27.0）根本没这个字段** —— 而 CLI 就跑在磁盘上，它自己能读本份 package.json。
 * 所以调用方用 `diskVersion` 把本地读到的那份传进来：否则「npm 升级了但服务没重启」这个
 * 最该被看到的场景会退化成一句误导的「磁盘版本读不到」。
 */
export function printVersionSkew(health, { out = console, diskVersion = null } = {}) {
  if (!health?.ok) return false;
  const running = health.version ?? null;
  const reported = health.installedVersion ?? null;
  const disk = reported ?? (typeof diskVersion === "string" && diskVersion ? diskVersion : null);
  if (!running) return false;
  if (!disk) {
    out.log(`版本  进程 v${running}（磁盘版本读不到）`);
    return true;
  }
  // 进程报的 skew 权威（它比对的是自己启动时与现在）；老 hub 没报就自己比。
  const skew = reported ? health.versionSkew === true : running !== disk;
  if (skew) {
    out.log(`版本  进程 v${running} / 磁盘 v${disk}  ⚠ 版本不一致：重启后生效（pi-hub restart）`);
  } else {
    out.log(`版本  进程 v${running} / 磁盘 v${disk}`);
  }
  if (health.webAssetsSkew) out.log("      ⚠ web 资产已在磁盘上更新（启动后被换）：旧进程正在托管新页面，重启后一致");
  return true;
}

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

/** 配对/设备/网页会话命令打本机 hub：这些状态只活在 hub 进程里，CLI 是另一进程必须走 HTTP。
 *
 * `timeoutMs` 缺省 5 s（只读/瞬时命令的合理上界）。**建会话必须放宽**：`POST /v1/sessions`
 * 会 await `registry.open` 真 spawn 一个 `pi --mode rpc` 并等 ready，实测 5–6 s（2026-12-13
 * 事故：5 s 超时把所有开机条目都判成 open_failed，服务端却已经把会话建起来了）。
 *
 * @param {{timeoutMs?: number}} [opts]
 */
export async function hubApi(ctx, method, apiPath, body, { timeoutMs = 5000 } = {}) {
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
    signal: AbortSignal.timeout(timeoutMs),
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
export function printStatus({ port, host, snap, updateInfo = null, version, entry, configDir, maxLive, diskVersion = null }) {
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
    // K1：进程版本 / 磁盘版本（npm 升级后未重启时这里必须亮）。
    printVersionSkew(health, { diskVersion: diskVersion ?? version });
    console.log(`令牌  ${tokenFile()}`);
  } else if (health.unauthorized) {
    console.log(`端口  ${port} 上有 hub，但不认本机主令牌（HTTP 401）—— 令牌文件 ${tokenFile()}`);
  } else if (health.forbidden) {
    console.log(`端口  ${port} 上有 hub，但拒绝本机来源（HTTP 403，看 PI_HUB_ALLOW_CIDRS）`);
  } else if (snap.pidfile?.pid && !snap.pidAlive) {
    console.log("提示  残留的 pidfile：下次 start 会覆盖（也可 `pi-hub stop` 清掉）");
  }
  // 「最大同时存活会话」的生效值与来源：settings.json > PI_HUB_MAX_LIVE > 0=不限（改法见 pi-hub install --max-live）。
  console.log(`上限  ${maxLive.value === 0 ? "不限" : `${maxLive.value} live`}（来源 ${maxLive.source}）`);
  // 本机双前缀坑：PATH 上的 pi-hub 可能是另一份安装，status 必须说清「我这份在哪」。
  console.log(`安装  ${entry}（node ${process.version}）`);
  // 「改了什么」：本地 CHANGELOG 是磁盘真源（刚装的那版），/v1/update 的 currentNotes 只是
  // 运行中进程自己的版本段 —— 进程没重启时它会比磁盘旧，拿它当「本版」就会打出
  // 「本版更新 v0.26.2 / 有新版 v0.26.2 → v0.27.0」这种自相矛盾的读数。
  const localNotes = localNotesFor(version);
  const currentNotes = localNotes?.items?.length ? localNotes : (updateInfo?.currentNotes ?? localNotes);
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
    console.log("  升级：pi-hub update");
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
