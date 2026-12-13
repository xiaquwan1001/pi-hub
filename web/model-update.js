// 新手引导 / 自动更新提示 / pi 内置斜杠命令的纯文案与路由判定。
// 拆自 web/model.js：这几块共用同一批「服务端响应 → 一条可读文案」的判断，抽出来后与历史渲染解耦，node 可直接单测。
"use strict";

// ---------- 新手引导 / 自动更新检查（纯函数，node 可测） ----------

/**
 * 网页端用的版本比较（`x.y.z` + 可选 `-pre`；带 pre 的小于同号正式版）。
 * 服务端有一份严谨实现（src/update-check.mjs），但浏览器不能 import 服务端模块，
 * 这里只做「要不要提示」这一个判断，遇到解析不了的一律当作不比较（返回 null）。
 */
export function compareVersionText(a, b) {
  const parse = (value) => {
    const match = /^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(value ?? "").trim());
    return match ? { n: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] ?? null } : null;
  };
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return null;
  for (let i = 0; i < 3; i += 1) {
    if (left.n[i] !== right.n[i]) return left.n[i] < right.n[i] ? -1 : 1;
  }
  if (left.pre === right.pre) return 0;
  if (left.pre === null) return 1;
  if (right.pre === null) return -1;
  return left.pre < right.pre ? -1 : 1;
}

/** 距上次自动检查是否够久（默认 24 h）；坏时间戳当作「没查过」。 */
export function shouldAutoCheckUpdate(lastCheckedAt, now = Date.now(), ttlMs = 24 * 60 * 60 * 1000) {
  const at = Number(lastCheckedAt);
  if (!Number.isFinite(at) || at <= 0) return true;
  return now - at >= ttlMs;
}

/**
 * `/v1/update` 的响应 → 一条「有新版」横幅文案；没有新版/取数失败/解析不了 → null。
 * 取数失败（`error`）刻意不打扰：新手第一眼最不需要的就是「检查更新失败」。
 */
export function updateNoticeText(payload, { command = "npm i -g pi-hub-server@latest" } = {}) {
  const current = payload?.server?.current;
  const latest = payload?.server?.latest;
  if (!current || !latest) return null;
  const cmp = compareVersionText(current, latest);
  if (cmp === null || cmp >= 0) return null;
  return `服务端有新版本 ${current} → ${latest}（升级：${command}，升级后重启 hub）`;
}

/**
 * `/v1/update` → 更新横幅要显示的内容（`{text, items, all, moreLabel, notesVersion}`）。
 * 条目全部取自 API 的 `server.newer[0]`（本机 CHANGELOG 里比 current 新的段）——
 * 前端不硬编码任何 changelog：服务端解析出什么，三端就显示什么。
 * 没有新版 / 没有条目时返回 `{text, items: [], all: []}`（横幅只显示版本行）。
 */
export function updateBannerView(payload, { maxItems = 3 } = {}) {
  const text = updateNoticeText(payload);
  if (!text) return null;
  const newest = payload?.server?.newer?.[0] ?? null;
  const notes = newest ?? payload?.server?.currentNotes ?? null;
  const all = Array.isArray(newest?.items) ? newest.items : [];
  const items = (all.length ? all : (notes?.items ?? [])).slice(0, maxItems);
  return {
    text,
    items,
    all,
    moreLabel: `展开改了什么（${all.length} 条）`,
    notesVersion: notes?.version ?? null,
  };
}

/**
 * `/v1/update` + `/v1/health` → 设置面板「本版更新 / 关于」的内容。
 * 版本号、日期、条目、运行时长全部来自 API 字段（网页不猜、不写死）。
 */
export function releaseView(update, health = null) {
  const notes = update?.server?.currentNotes ?? null;
  const version = notes?.version ?? update?.server?.current ?? null;
  return {
    version,
    date: notes?.date ?? null,
    title: notes?.title ?? null,
    items: Array.isArray(notes?.items) ? notes.items : [],
    startedAt: health?.startedAt ?? null,
    listen: health?.listen && typeof health.listen === "object" ? health.listen : null,
    liveSessions: Number.isFinite(health?.liveSessions) ? health.liveSessions : null,
    interrupted: Number.isFinite(health?.interrupted) ? health.interrupted : null,
  };
}

/** 运行时长（`startedAt` ISO → 「3 天 2 小时」）；坏时间戳给空串。 */
export function formatUptime(startedAt, now = Date.now()) {
  const ts = Date.parse(startedAt ?? "");
  if (!Number.isFinite(ts)) return "";
  const seconds = Math.max(0, Math.round((now - ts) / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} 小时${minutes % 60 ? ` ${minutes % 60} 分钟` : ""}`;
  return `${Math.floor(hours / 24)} 天${hours % 24 ? ` ${hours % 24} 小时` : ""}`;
}

/**
 * `/v1/reach` 的响应 → 新手引导的条目（`{title, lines[]}`）。
 * 只做文案，不碰 DOM：网页端首启弹窗与 README/教程共用同一套「从易到难」措辞。
 */
export function firstRunGuide(reach) {
  const usable = (reach?.candidates ?? []).filter((c) => c.usable);
  const phoneUrls = usable.filter((c) => c.mode !== "loopback").map((c) => c.url);
  const loopbackUrl = usable.find((c) => c.mode === "loopback")?.url ?? `http://127.0.0.1:${reach?.port ?? 6768}`;
  const lines = [
    `① 这台电脑上：浏览器直接开 ${loopbackUrl}，令牌用主机上的 \`pi-hub token\``,
    phoneUrls.length
      ? `② 手机上：App 里填 ${phoneUrls.join(" 或 ")}；配对码在主机上跑 \`pi-hub token --pair\``
      : `② 手机上：现在只监听回环 —— 最快两步是 USB 数据线（adb reverse）或 Tailscale（tailscale serve --bg ${loopbackUrl}），详见教程 §1/§3`,
    "③ 外网也要用：Tailscale（内网）或 tailscale funnel（公网 HTTPS），见教程 §3/§5",
  ];
  return {
    title: "第一次用 pi hub？从易到难挑一条接法",
    lines,
    tutorialUrl: "/tutorial.html",
    firstRun: reach?.firstRun !== false,
  };
}

// ---------- pi 内置斜杠命令（native-slash-r1）----------
// 这些命令由服务端 `/v1/sessions/:id/command` 执行，**不是**发给模型的普通消息；
// 判定条件见 PLAN §1.3：去空白后以 `/` 开头、首 token 命中 `source === "builtin"` 的 name/alias。

/**
 * `text` → `null` 或 `{name, args, cmd}`。
 * `commands` 是 `GET /v1/commands` 的合并表：没有 builtin 行（老服务端 / 拉取失败）时一律 null，
 * 客户端于是照旧走 `/prompt`，不会把 `/xxx` 文本误拦成命令。
 */
export function parseNativeSlash(text, commands = []) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed.startsWith("/")) return null;
  const tokens = trimmed.split(/\s+/);
  const name = tokens[0].slice(1).toLowerCase();
  if (!name) return null;
  const cmd = (commands ?? []).find(
    (c) =>
      c?.source === "builtin" &&
      (String(c.name ?? "").toLowerCase() === name ||
        (Array.isArray(c.aliases) ? c.aliases : []).some((a) => String(a).toLowerCase() === name)),
  );
  if (!cmd) return null;
  return { name: cmd.name, args: tokens.slice(1).join(" "), cmd };
}

/** 路由决策：null = 走原 `/prompt`；否则 `{kind:"command"|"unsupported", parsed}`。 */
export function nativeSlashRoute(text, commands = []) {
  const parsed = parseNativeSlash(text, commands);
  if (!parsed) return null;
  return { kind: parsed.cmd.supported === false ? "unsupported" : "command", parsed };
}

/** 输入框候选过滤：只列可执行的命令（unsupported 的 builtin 不占候选位）。 */
export function slashCandidates(commands = [], needle = "", limit = 8) {
  const q = String(needle ?? "").toLowerCase();
  return (commands ?? [])
    .filter((c) => c && c.supported !== false)
    .filter((c) => String(c.name ?? "").replace(/^\//, "").toLowerCase().includes(q))
    .slice(0, limit);
}

/** 候选右侧的来源文案（builtin 是「内置」，其余沿用服务端 source）。 */
export function slashSourceLabel(source) {
  if (source === "builtin") return "内置";
  return source ?? "";
}

/** `/help` 的本地渲染（命令表来自 localStorage 缓存，不发请求）。 */
export function nativeHelpText(commands = []) {
  const rows = (commands ?? []).filter((c) => c?.source === "builtin" && c.supported !== false);
  if (!rows.length) return "服务端没有返回内置命令表，请升级 pi-hub";
  return [
    "内置命令（输入框里打 / 也能补全）：",
    ...rows.map((c) => `${c.usage || `/${c.name}`} — ${c.description ?? ""}`.trim()),
  ].join("\n");
}

/**
 * `/model` 无参的返回（`{message, list}`）→ 一条可读摘要：
 * `当前模型 X；可用 8 个：a、b、c、d…`。
 * `message` 是服务端已经写好的「当前模型 X」，这里只补清单，不改它的措辞；
 * 清单按 `maxItems` 截断（toast 一行放不下 8 个模型别名），末尾用 `…` 表示还有。
 * 安卓 `NativeSlash.nativeModelListText` 同口径。
 */
export function nativeModelListText(message, list, { maxItems = 4 } = {}) {
  const head = String(message ?? "").trim() || "当前会话还没选模型";
  const items = (Array.isArray(list) ? list : []).map((v) => String(v ?? "").trim()).filter(Boolean);
  if (!items.length) return head;
  const cap = Number.isFinite(maxItems) && maxItems > 0 ? Math.floor(maxItems) : items.length;
  const shown = items.slice(0, cap).join("、");
  return `${head}；可用 ${items.length} 个：${shown}${items.length > cap ? "…" : ""}`;
}
