// 新手引导 / 自动更新提示 / pi 内置斜杠命令的纯文案与路由判定。
// 拆自 web/model.js：这几块共用同一批「服务端响应 → 一条可读文案」的判断，抽出来后与历史渲染解耦，node 可直接单测。
"use strict";

import { t } from "./i18n.js";
import { formatNumber } from "./locale-format.js";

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

/**
 * 自动检查更新的决策（B-21 / R-3；跨端夹具 `update-decision-*` 的期望形状 `{due}`）：
 * - `off=true` ⇒ 永不到期（`{due:false}`）；
 * - `lastCheckedAt` 非正 / 非法（从没查过）⇒ 到期；
 * - 时钟回拨（`now < lastCheckedAt`）⇒ 到期（同安卓 `Update.kt#isUpdateDue`：否则回调时间就能让检查停摆）；
 * - 其余 = `now - lastCheckedAt >= intervalMs`（边界相等算到期）。
 * @param {{now?:number, lastCheckedAt?:number, intervalMs?:number, off?:boolean}} [input]
 * @returns {{due:boolean}}
 */
export function updateDecision(input = {}) {
  const { now = Date.now(), lastCheckedAt = 0, intervalMs = 24 * 60 * 60 * 1000, off = false } = input ?? {};
  if (off === true) return { due: false };
  const at = Number(lastCheckedAt);
  if (!Number.isFinite(at) || at <= 0) return { due: true };
  const current = Number(now);
  if (!Number.isFinite(current)) return { due: true };
  if (current < at) return { due: true };
  const ttl = Number(intervalMs);
  if (!Number.isFinite(ttl) || ttl <= 0) return { due: true };
  return { due: current - at >= ttl };
}

/** 距上次自动检查是否够久（默认 24 h）；坏时间戳当作「没查过」。与 `updateDecision` 同一份判定。 */
export function shouldAutoCheckUpdate(lastCheckedAt, now = Date.now(), ttlMs = 24 * 60 * 60 * 1000) {
  return updateDecision({ now, lastCheckedAt, intervalMs: ttlMs, off: false }).due;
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
  return t("modelUpdate.noticeText", { current, latest, command });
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
    moreLabel: t("modelUpdate.moreLabel", { count: all.length }),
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
  if (seconds < 60) return t("modelUpdate.uptimeSeconds", { n: formatNumber(seconds) });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t("modelUpdate.uptimeMinutes", { n: formatNumber(minutes) });
  const hours = Math.floor(minutes / 60);
  if (hours < 48) {
    const rest = minutes % 60 ? t("modelUpdate.uptimeHoursRest", { rest: formatNumber(minutes % 60) }) : "";
    return t("modelUpdate.uptimeHours", { n: formatNumber(hours), rest });
  }
  const rest = hours % 24 ? t("modelUpdate.uptimeDaysRest", { rest: formatNumber(hours % 24) }) : "";
  return t("modelUpdate.uptimeDays", { n: formatNumber(Math.floor(hours / 24)), rest });
}

/**
 * `/v1/reach` 的响应 → 新手引导的条目（`{title, lines[]}`）。
 * 只做文案，不碰 DOM：网页端首启弹窗与 README/教程共用同一套「从易到难」措辞。
 */
export function firstRunGuide(reach) {
  const usable = (reach?.candidates ?? []).filter((c) => c.usable);
  const phoneUrls = usable.filter((c) => c.mode !== "loopback").map((c) => c.url);
  const loopbackUrl = usable.find((c) => c.mode === "loopback")?.url ?? `http://127.0.0.1:${reach?.port ?? 6768}`;
  const separator = t("modelUpdate.orSeparator");
  const lines = [
    t("modelUpdate.guideLocal", { url: loopbackUrl }),
    phoneUrls.length
      ? t("modelUpdate.guidePhone", { urls: phoneUrls.join(separator) })
      : t("modelUpdate.guidePhoneLoopback", { url: loopbackUrl }),
    t("modelUpdate.guideRemote"),
  ];
  return {
    title: t("modelUpdate.guideTitle"),
    lines,
    tutorialUrl: "/tutorial.html",
    firstRun: reach?.firstRun !== false,
  };
}

// ---------- 斜杠命令路由 + 子命令补全（native-slash-r1 / slash-subcommand-r1）----------
// 内置命令（source:"builtin"）与插件命令（source:"extension"）都由服务端
// `/v1/sessions/:id/command` 执行，**不是**发给模型的普通消息；prompt 模板 / skill / 未知 `/xxx`
// 仍返回 null（照旧走 `/prompt`，不误拦）。
// **canonical 规则源**：android `pi-hub-android/.../NativeSlash.kt` 镜像本节的
// `slashCommandName` / `slashNameMatches` / `parseNativeSlash` / `nativeSlashRoute` /
// `slashCandidates` / `slashArgumentCandidates` / `slashCompletionAt`（同一输入同一结果，共享夹具
// `docs/archive/cross-platform/fixtures/intents/slash.json`）。改这里必须同步原生端。

function slashCommandName(cmd) {
  return String(cmd?.name ?? "").replace(/^\/+/, "").toLowerCase();
}

function slashNameMatches(cmd, name) {
  if (slashCommandName(cmd) === name) return true;
  return Array.isArray(cmd?.aliases) && cmd.aliases.some((a) => String(a).toLowerCase() === name);
}

/**
 * `text` → `null` 或 `{name, args, cmd}`。
 * `commands` 是 `GET /v1/commands` 的合并表：老服务端（没有对应行）/ 拉取失败时一律 null，
 * 客户端于是照旧走 `/prompt`，不会把 `/xxx` 文本误拦成命令。
 */
export function parseNativeSlash(text, commands = []) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed.startsWith("/")) return null;
  const tokens = trimmed.split(/\s+/);
  const name = tokens[0].slice(1).toLowerCase();
  if (!name) return null;
  const rows = Array.isArray(commands) ? commands : [];
  const find = (predicate) =>
    rows.find((c) => c && typeof c === "object" && predicate(c) && slashNameMatches(c, name));
  const cmd = find((c) => c.source === "builtin") || find((c) => c.source === "extension");
  if (!cmd) return null;
  return { name: slashCommandName(cmd), args: tokens.slice(1).join(" "), cmd };
}

/** 路由决策：null = 走原 `/prompt`；否则 `{kind:"command"|"unsupported", parsed}`。 */
export function nativeSlashRoute(text, commands = []) {
  const parsed = parseNativeSlash(text, commands);
  if (!parsed) return null;
  return { kind: parsed.cmd.supported === false ? "unsupported" : "command", parsed };
}

/**
 * 输入框发送分流（D22 §3.2；composer.js#send 只消费本纯函数）：
 * - builtin/extension 命中且可执行 → `action:"command"` / `endpoint:"command"`；
 * - builtin `supported:false` → `action:"hint"` / `endpoint:null`（本地 toast hint，不发请求）；
 * - prompt/skill/未知 `/xxx`/普通文本/带图或附件 → `action:"prompt"` / `endpoint:"prompt"`。
 * `text` 仅 trim 首尾，内部空格、引号、参数原文一律不改不拆；带附件时不走命令路径。
 */
export function planSlashSend(text, commands = [], { hasAttachments = false } = {}) {
  const rawText = String(text ?? "").trim();
  if (!rawText || hasAttachments) return { action: "prompt", endpoint: "prompt", text: rawText, route: null };
  const route = nativeSlashRoute(rawText, commands);
  if (!route) return { action: "prompt", endpoint: "prompt", text: rawText, route: null };
  if (route.kind === "unsupported") return { action: "hint", endpoint: null, text: rawText, route };
  return { action: "command", endpoint: "command", text: rawText, route };
}

/** 输入框候选过滤：只列可执行的命令（unsupported 的 builtin 不占候选位）；子串匹配、缺 supported 视为可用。 */
export function slashCandidates(commands = [], needle = "", limit = 8) {
  const q = String(needle ?? "").toLowerCase();
  return (Array.isArray(commands) ? commands : [])
    .filter((c) => c && typeof c === "object")
    .filter((c) => slashCommandName(c).length > 0)
    .filter((c) => c.supported !== false)
    .filter((c) => slashCommandName(c).includes(q))
    .slice(0, limit);
}

/**
 * 参数候选（子命令）：`cmd.subcommands` 由服务端 `/v1/commands` 只增字段透出。
 * 前缀匹配；0 条 / 缺字段 / 非数组 / 坏条目（空串、含空白、非字符串 value）一律跳过并返回 [],
 * 不抛错。返回项带 `kind:"argument"`，供补全浮层与 applySlash 区分「补命令名」还是「补子命令」。
 */
export function slashArgumentCandidates(cmd, prefix = "", limit = 8) {
  const q = String(prefix ?? "").toLowerCase();
  const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 8;
  const raw = Array.isArray(cmd?.subcommands) ? cmd.subcommands : [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const value =
      typeof item === "string" ? item : item && typeof item === "object" && typeof item.value === "string" ? item.value : "";
    const clean = value.trim();
    if (!clean || /\s/.test(clean)) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    if (q && !key.startsWith(q)) continue;
    seen.add(key);
    const description =
      item && typeof item === "object" && typeof item.description === "string" ? item.description : "";
    out.push({
      kind: "argument",
      command: slashCommandName(cmd),
      value: clean,
      description,
      source: cmd?.source ?? null,
    });
    if (out.length >= cap) break;
  }
  return out;
}

/**
 * 光标前的补全上下文：`null` / `{kind:"command", needle, from, to}` /
 * `{kind:"argument", command, cmd, prefix, from, to}`。
 * 命令名只认行首或空白后的 `/`；参数上下文只认「命令名 + 空白 + 第一个参数前缀」，
 * 已进入后续参数（`/auto on more`）不再弹子命令候选。命令必须在命令表里（builtin/extension）。
 */
export function slashCompletionAt(text, caret, commands = []) {
  const value = String(text ?? "");
  const pos = Number.isFinite(caret) ? Math.max(0, Math.min(Math.trunc(caret), value.length)) : value.length;
  const head = value.slice(0, pos);
  const cmdMatch = /(^|\s)\/([A-Za-z0-9_:.-]*)$/.exec(head);
  if (cmdMatch) {
    const needle = cmdMatch[2];
    return { kind: "command", needle, from: pos - needle.length - 1, to: pos };
  }
  const argMatch = /(^|\s)\/([A-Za-z0-9_:.-]+)[ \t]+([^\s]*)$/.exec(head);
  if (!argMatch) return null;
  const name = argMatch[2].toLowerCase();
  const rows = Array.isArray(commands) ? commands : [];
  const cmd = rows.find(
    (c) =>
      c &&
      typeof c === "object" &&
      (c.source === "builtin" || c.source === "extension") &&
      slashNameMatches(c, name),
  );
  if (!cmd) return null;
  const prefix = argMatch[3] ?? "";
  return { kind: "argument", command: slashCommandName(cmd), cmd, prefix, from: pos - prefix.length, to: pos };
}

/** 候选右侧的来源文案（builtin 是「内置」，其余沿用服务端 source）。 */
export function slashSourceLabel(source) {
  if (source === "builtin") return t("modelUpdate.slashBuiltin");
  return source ?? "";
}

/** `/help` 的本地渲染（命令表来自 localStorage 缓存，不发请求）。 */
export function nativeHelpText(commands = []) {
  const rows = (Array.isArray(commands) ? commands : []).filter((c) => c?.source === "builtin" && c.supported !== false);
  if (!rows.length) return t("modelUpdate.helpMissing");
  return [
    t("modelUpdate.helpHeader"),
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
  const head = String(message ?? "").trim() || t("modelUpdate.noModelSelected");
  const items = (Array.isArray(list) ? list : []).map((v) => String(v ?? "").trim()).filter(Boolean);
  if (!items.length) return head;
  const cap = Number.isFinite(maxItems) && maxItems > 0 ? Math.floor(maxItems) : items.length;
  const shown = items.slice(0, cap).join(t("modelUpdate.listSeparator"));
  const more = items.length > cap ? "…" : "";
  return t("modelUpdate.modelList", { head, count: items.length, shown, more });
}

// ---------- 扩展 UI fire-and-forget 通知（D22 §3.4；ui_notify 五类）----------
// notify/setStatus/setWidget/setTitle/set_editor_text 字段原样透传；客户端可渲染可忽略，
// 不得因任意/缺字段/未知 method 抛错，也不得阻断后续事件或输入发送。
/** 该 ui_notify 是否要弹 toast（只有 notify / 旧服务端缺 method 时取 message/text，其余四类忽略）。 */
export function uiNotifyToastText(ev) {
  if (!ev || typeof ev !== "object") return null;
  const method = typeof ev.method === "string" ? ev.method : null;
  if (method !== null && method !== "notify") return null;
  const message = typeof ev.message === "string" && ev.message ? ev.message : null;
  const text = typeof ev.text === "string" && ev.text ? ev.text : null;
  return message ?? text;
}

/**
 * 通用 ui_notify 处理：只对可提示文案调用 toastFn，并吞掉 toast 自身异常，
 * 保证一条 fire-and-forget 通知永远不会打断 SSE 事件循环或命令后的后续发送。
 */
export function applyUiNotify(ev, toastFn = () => {}) {
  const text = uiNotifyToastText(ev);
  if (!text) return { handled: false, toast: null };
  try {
    if (typeof toastFn === "function") toastFn(text);
  } catch {
    // 通知渲染失败只忽略本通知，不向上抛
  }
  return { handled: true, toast: text };
}
