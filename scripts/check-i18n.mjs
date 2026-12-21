#!/usr/bin/env node
/**
 * i18n 门（dispatch-r15 W-I18N，冻結口径 = i18n-r1 RESEARCH §6.5 + dispatch-r15 PLAN §0.1）：
 * web 端键表完整性与「已翻面域不得新增硬编码中文」的棘轮。
 *
 * 判据（--web）：
 *   K1 两表键集合双向相等（zh-CN vs en，对称差为空）；
 *   K2 每个键在两种语言里的值都非空（缺值/空串 ⇒ 红）；
 *   K3 每个键两表的 `{name}` 占位符集合一致（防英文表漏占位符运行期残留 `{n}`）；
 *   K4 `error.<code>` 键的 `<code>` ∈ `pi-hub-web/protocol.generated.js` 的 `ERROR_CODES`
 *      （客户端自有错误用 `error.client.<name>`，不受此约束）；
 *   R1 硬编码 CJK 棘轮：web 源（`*.js` + `index.html`/`tutorial.html`，排除键表/生成物/dist/scripts）
 *      按文件统计含 CJK 的字符串字面量 / HTML 文本节点与 aria-label|title|placeholder|alt|label 属性，
 *      逐文件不得高于冻结基线（只许降，不许新增文件/新增量）。基线见 [CJK_BASELINE]。
 * `--shared`：两端同键不同值**白名单门**（android 源码字面量按 Kotlin 转义反转义后与 web 运行期值比较）（dual-client-align-r2 g0，G-2）：
 *   现状 26 条同键不同值逐条登记在 `SHARED_COPY_WHITELIST`（key + lang + 裁定 align/exempt + 原因 + 日期），
 *   另把 R2-15 同义异名键（`drawer.empty*`）登记在 `SHARED_SYNONYM_KEYS`；每轮输出实际差异与白名单逐条对照：
 *   差异未登记 / 白名单条目字段坏（缺原因/日期/坏裁定）⇒ FAIL 退出码 1（不再只告警）；白名单里 align 的项
 *   被 w0 对齐掉只打 INFO 不算红（提示可从白名单清理）；android 键表缺席时诚实提示 SKIP，不失败。
 * `--selftest`：4 类坏样本必须让判定变红 + 1 个好样本必须绿（删 EN 键 / 破占位符 /
 *   往已翻文件注入硬编码中文 / `error.*` 用不存在的 code；另加空值坏样本），并验证坏样本确实
 *   只命中对应判据（证明门不是恒真/恒红）。
 * `--strict-zero`（suite-decouple-ui-i18n-r1 G2/I18NW1）：硬编码 CJK 必须**严格为 0** ——
 *   任何文件读到 >0（哪怕不超 CJK_BASELINE）或基线里还有人没归零，一律 FAIL；不允许用「棘轮基线非 0」
 *   混过门。与 `--web` 同时给时按更严口径判（退出码 1）。
 * `--all`：当前等价 `--web`（android 键表由 `pi-hub-android/scripts/check-i18n.mjs` 自己判；本脚本
 *   不依赖 android 仓）。
 *
 * 退出码：0=全部 PASS / 1=有 FAIL（含 --shared 未登记差异）/ 77=只有 SKIP（android 键表缺席的 --shared 场景）。
 * 用法：node scripts/check-i18n.mjs [--web|--all|--shared|--selftest|--strict-zero]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const HUB = path.resolve(path.dirname(SELF), "..");
const SUITE = path.resolve(HUB, "..");
const WEB_ROOT = process.env.PI_HUB_WEB_REPO || path.join(SUITE, "pi-hub-web");
const ANDROID_ROOT = process.env.PI_HUB_ANDROID_REPO || path.join(SUITE, "pi-hub-android");

/** 扫描面排除：键表（值就是 CJK，含 `i18n.tutorial.*.js` 两个教程数据叶子）、生成物（P-PROTO 拥有）、dist/scripts 产物。 */
const SCAN_EXCLUDE = new Set([
  "i18n.js",
  "i18n.zh-CN.js",
  "i18n.en.js",
  "i18n.tutorial.zh-CN.js",
  "i18n.tutorial.en.js",
  "protocol.generated.js",
]);

/**
 * 硬编码 CJK 基线（本轮开工值 → 收口值，只许降）。
 * 开工快照（2026-12-17，36 文件 / 818 条；不含 tutorial.html 以外新增）见 LANE-W-I18N.md §基线。
 * 收口后按文件写死当前值；index.html 开工 173 + 本轮新增「语言」标签 1 文本 + 1 aria = 175（必需新面，登记一次）。
 * 此后任何文件超出本表基线 ⇒ FAIL；降低基线下降是期望行为（发现更小值请同步改本表）。
 * dispatch-r15 W-SUB 收紧：messages.js 26→23（复制代理/折叠记忆搬进 message-bind.js）、
 * model.js 23→20、panels.js 12→2、subagent.js 23→0（子代理文案全部走 `subagent.*` 键）。
 */
const CJK_BASELINE = {
  "actions.js": 0,
  "app.js": 0,
  "attachments.js": 0,
  "composer.js": 0,
  "dialogs.js": 0,
  "drawer.js": 0,
  "entries-view.js": 0,
  "index.html": 0,
  "inline-edit.js": 0,
  "live-status.js": 0,
  "markdown.js": 0,
  "message-parts.js": 0,
  "messages.js": 0,
  "model-blocks.js": 0,
  "model-delete.js": 0,
  "model-format.js": 0,
  "model-status.js": 0,
  "model-update.js": 0,
  "model-view.js": 0,
  "model.js": 0,
  "net.js": 0,
  "panels.js": 0,
  "pins.js": 0,
  "protocol-path.js": 0,
  "rewind-pending.js": 0,
  "scroll-anchor.js": 0,
  "selection-model.js": 0,
  "selection.js": 0,
  "session-entries.js": 0,
  "sessions.js": 0,
  "state.js": 0,
  "stream.js": 0,
  "subagent.js": 0,
  "timeline.js": 0,
  "tutorial.html": 0,
  "ui-request.js": 0,
  "workspaces.js": 0,
};

/**
 * 共享键文案白名单（dual-client-align-r2 g0，G-2 / R2-22；2026-12-20 冻结）。
 * 现状 26 条同键不同值逐条裁定：`align` = 由 w0 把 web 表值对齐到 android 现值（只改 web 键表，不动调用方），
 * `exempt` = 端适配保留（原因写明，例如 web 调用方占位符名不同 / 文案内嵌返回箭头）。
 * `--shared` 按此表逐条对照：实际差异不在表内 ⇒ FAIL（防止新的同键漂移静默溜过）。
 */
export const SHARED_COPY_WHITELIST = [
  { key: "time.justNow", lang: "en", decision: "align", reason: '同一时间档位文案，统一为 android 现值 "Just now"（w0 改 web 表）', date: "2026-12-20" },
  { key: "drawer.refresh", lang: "en", decision: "align", reason: '同一刷新入口文案，统一为 android 现值 "Refresh sessions"（w0 改 web 表）', date: "2026-12-20" },
  { key: "settings.about", lang: "zh-CN", decision: "align", reason: '同一设置段标题，统一为 android 现值「关于」（w0 改 web 表）', date: "2026-12-20" },
  { key: "settings.about", lang: "en", decision: "align", reason: '同一设置段标题，统一为 android 现值 "About"（w0 改 web 表）', date: "2026-12-20" },
  { key: "settings.maxLiveUnlimited", lang: "en", decision: "align", reason: '同一取值文案，统一为 android 现值 "Unlimited"（w0 改 web 表）', date: "2026-12-20" },
  { key: "subagent.badge", lang: "zh-CN", decision: "exempt", reason: "端适配：占位符名不同（web {active} 由 model.js 传参 / android {running}），对齐需改调用方，不在 w0 写面", date: "2026-12-20" },
  { key: "subagent.badge", lang: "en", decision: "exempt", reason: "端适配：占位符名不同（web {active} / android {running}），对齐需改调用方，不在 w0 写面", date: "2026-12-20" },
  { key: "subagent.panel.empty", lang: "zh-CN", decision: "align", reason: "同一空态文案，统一为 android 现值（含刚启动未落盘说明；w0 改 web 表）", date: "2026-12-20" },
  { key: "subagent.panel.empty", lang: "en", decision: "align", reason: "同一空态文案，统一为 android 现值（w0 改 web 表）", date: "2026-12-20" },
  { key: "subagent.list.empty", lang: "zh-CN", decision: "align", reason: "同一空态文案，统一为 android 现值（含旧服务端 agents[] 说明；w0 改 web 表）", date: "2026-12-20" },
  { key: "subagent.list.empty", lang: "en", decision: "align", reason: "同一空态文案，统一为 android 现值（w0 改 web 表）", date: "2026-12-20" },
  { key: "subagent.child.loading", lang: "en", decision: "align", reason: '同一加载态文案，统一为 android 现值 "Loading…"（w0 改 web 表）', date: "2026-12-20" },
  { key: "subagent.child.empty", lang: "en", decision: "align", reason: "同一空态长句，统一为 android 现值（w0 改 web 表）", date: "2026-12-20" },
  { key: "subagent.child.notPersisted", lang: "en", decision: "align", reason: "同一未落盘提示，统一为 android 现值（w0 改 web 表）", date: "2026-12-20" },
  { key: "subagent.child.loadFailed", lang: "en", decision: "align", reason: '同一失败文案，统一为 android 现值 "Failed to load child session: {message}"（w0 改 web 表）', date: "2026-12-20" },
  { key: "subagent.child.unknownError", lang: "en", decision: "align", reason: '同一未知错误文案，统一为 android 现值 "Unknown error"（w0 改 web 表）', date: "2026-12-20" },
  { key: "subagent.back", lang: "zh-CN", decision: "exempt", reason: "端适配：web 文案内嵌返回箭头「← 返回父会话」，android 用返回图标 +「返回父会话」", date: "2026-12-20" },
  { key: "subagent.back", lang: "en", decision: "exempt", reason: '端适配：web 文案内嵌返回箭头 "← Back to parent"，android 用返回图标 + "Back to parent session"', date: "2026-12-20" },
  { key: "subagent.steer.placeholder", lang: "en", decision: "align", reason: '同一输入占位符，统一为 android 现值 "Add a line for this subagent (live steer)"（w0 改 web 表）', date: "2026-12-20" },
  { key: "subagent.steer.disabled", lang: "en", decision: "align", reason: '同一禁用提示，统一为 android 现值 "Server not wired up"（w0 改 web 表）', date: "2026-12-20" },
  { key: "subagent.steer.sent", lang: "en", decision: "align", reason: '同一已发送提示，统一为 android 现值 "Sent (accepted by server)"（w0 改 web 表）', date: "2026-12-20" },
  { key: "subagent.steer.notAlive", lang: "en", decision: "align", reason: '同一不可插话提示，统一为 android 现值 "This subagent has finished (cannot steer)"（w0 改 web 表）', date: "2026-12-20" },
  { key: "subagent.steer.inputAria", lang: "zh-CN", decision: "align", reason: '同一 aria 文案，统一为 android 现值「steer 输入框」（w0 改 web 表）', date: "2026-12-20" },
  { key: "subagent.steer.inputAria", lang: "en", decision: "align", reason: '同一 aria 文案，统一为 android 现值 "Steer input"（w0 改 web 表）', date: "2026-12-20" },
  { key: "error.unknown_entry", lang: "zh-CN", decision: "align", reason: "同一错误码文案，统一为 android 现值（含正在刷新刻度；w0 改 web 表）", date: "2026-12-20" },
  { key: "error.unknown_entry", lang: "en", decision: "align", reason: "同一错误码文案，统一为 android 现值（w0 改 web 表）", date: "2026-12-20" },
];

/**
 * 同义异名键纳管（dual-client-align-r2 g0，G-2 / R2-15；2026-12-20 冻结）。
 * `--shared` 只比同键值，这几对「同义但键名不同」原先无门纳管；登记后由 w0 把 web 键名/文案向 android
 * 看齐（旧键保留别名不断引用），并在每轮 `--shared` 输出里逐对核对两侧键都存在。
 */
export const SHARED_SYNONYM_KEYS = [
  { webKey: "drawer.emptyNone", androidKey: "drawer.emptyNoSessions", decision: "align", reason: "同义空态键：web 键名/文案向 android 看齐「还没有会话」（旧键保留别名，w0）", date: "2026-12-20" },
  { webKey: "drawer.emptyMatch", androidKey: "drawer.emptyNoMatch", decision: "align", reason: "同义空态键：web 键名/文案向 android 看齐「没有匹配的会话或工作区」（旧键保留别名，w0）", date: "2026-12-20" },
];

const SHARED_DECISIONS = new Set(["align", "exempt"]);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 校验一条白名单条目字段完整（缺原因/日期/坏裁定 ⇒ 返回错误串，否则空串）。 */
export function sharedWhitelistEntryError(entry, idx = 0) {
  if (!entry || typeof entry !== "object") return `第 ${idx + 1} 条不是对象`;
  if (!entry.key && !(entry.webKey && entry.androidKey)) return `第 ${idx + 1} 条缺 key（或 webKey+androidKey）`;
  if (entry.key && !["zh-CN", "en"].includes(entry.lang)) return `${entry.key}: 缺/坏 lang（应 zh-CN|en）`;
  if (!SHARED_DECISIONS.has(entry.decision)) return `${entry.key ?? entry.webKey}: 坏 decision（应 align|exempt）`;
  if (!String(entry.reason ?? "").trim()) return `${entry.key ?? entry.webKey}: 缺 reason`;
  if (!ISO_DATE_RE.test(String(entry.date ?? ""))) return `${entry.key ?? entry.webKey}: 缺/坏 date（应 YYYY-MM-DD）`;
  return "";
}

/**
 * 纯判定（`--shared` 与 selftest 共用）：把实际差异与白名单逐条对照。
 * @param {{key:string, lang:string, web:string, android:string}[]} diffs
 * @param {Array} whitelist
 * @returns {{failures:string[], listed:Array, unlisted:Array, stale:Array}}
 */
export function classifySharedDiffs(diffs, whitelist = SHARED_COPY_WHITELIST) {
  const failures = [];
  const listed = [];
  const unlisted = [];
  const stale = [];
  const byId = new Map();
  whitelist.forEach((entry, index) => {
    const err = sharedWhitelistEntryError(entry, index);
    if (err) failures.push(`白名单条目坏：${err}`);
    else byId.set(`${entry.key}\u0000${entry.lang}`, entry);
  });
  for (const diff of diffs) {
    const entry = byId.get(`${diff.key}\u0000${diff.lang}`);
    if (!entry) {
      unlisted.push(diff);
      failures.push(`未登记的同键不同值：${diff.key} [${diff.lang}] web=${diff.web} / android=${diff.android}`);
    } else {
      listed.push({ ...diff, decision: entry.decision, reason: entry.reason, date: entry.date });
    }
  }
  const present = new Set(diffs.filter((d) => byId.has(`${d.key}\u0000${d.lang}`)).map((d) => `${d.key}\u0000${d.lang}`));
  for (const [id, entry] of byId) {
    if (!present.has(id)) stale.push(entry);
  }
  return { failures, listed, unlisted, stale };
}

const CJK = /[\u4e00-\u9fff]/;
const PLACEHOLDER_RE = /\{(\w+)\}/g;

/**
 * 前一个「有效字符」是否意味着下一个 `/` 开启正则字面量（而不是除号）。
 * `x / y` 是除，`return /re/`、`(/re/)`、`, /re/`、`= /re/` 是正则。
 */
function regexMayStart(prev) {
  if (!prev) return true;
  if (/[(,=:[!&|?{};+\-*%~^<>]/.test(prev)) return true;
  return /\b(?:return|typeof|instanceof|in|of|case|do|else|void|delete|new)$/.test(prev);
}

/** 提取 JS 源码里的字符串字面量（跳过行注释/块注释/正则字面量；含 CJK 的记一条）。 */
export function jsCjkLiterals(code) {
  const out = [];
  let i = 0;
  const n = code.length;
  // 最近一个有效字符（跳过空白）：用于区分 `/` 是正则开头还是除号。
  // 不做这一步的话，markdown.js 的 `` /```[^\n]*\n?([\s\S]*?)```/g `` 里的反引号会被当成模板字面量开头，
  // 把后面整段源码（含中文注释）算成一条 CJK「字符串」——归零迁移时它们全是假阳性。
  let prev = "";
  while (i < n) {
    const ch = code[i];
    const next = code[i + 1];
    if (ch === "\n" || ch === " " || ch === "\t" || ch === "\r") {
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < n && code[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(code[i] === "*" && code[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    if (ch === "/" && regexMayStart(prev)) {
      let j = i + 1;
      let inClass = false;
      while (j < n) {
        const c = code[j];
        if (c === "\\") {
          j += 2;
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) {
          j += 1;
          break;
        } else if (c === "\n") break;
        j += 1;
      }
      prev = ")";
      i = j;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      let j = i + 1;
      let text = "";
      while (j < n) {
        const c = code[j];
        if (c === "\\") {
          text += code[j + 1] ?? "";
          j += 2;
          continue;
        }
        if (c === quote) {
          j += 1;
          break;
        }
        text += c;
        j += 1;
      }
      if (CJK.test(text)) out.push(text);
      prev = ")";
      i = j;
      continue;
    }
    prev = ch;
    i += 1;
  }
  return out;
}

/** 提取 HTML 文件里的 CJK 文本节点 + 常见无障碍/占位属性（去注释）。 */
export function htmlCjkNodes(text) {
  const noComments = text.replace(/<!--[\s\S]*?-->/g, "");
  const out = [];
  for (const m of noComments.matchAll(/>([^<>]+)</g)) {
    const t = m[1].trim();
    if (CJK.test(t)) out.push(t);
  }
  for (const m of noComments.matchAll(/\b(?:aria-label|title|placeholder|alt|label)\s*=\s*"([^"]*)"/g)) {
    if (CJK.test(m[1])) out.push(m[1]);
  }
  return out;
}

/** 扫描 web 源目录（只读），返回 `{ files: {rel: count}, total }`。 */
export function scanWebCjk(webRoot) {
  const files = {};
  const entries = fs.readdirSync(webRoot, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    if (SCAN_EXCLUDE.has(name)) continue;
    if (!name.endsWith(".js") && !name.endsWith(".html")) continue;
    const src = fs.readFileSync(path.join(webRoot, name), "utf8");
    const count = name.endsWith(".html") ? htmlCjkNodes(src).length : jsCjkLiterals(src).length;
    if (count > 0 || Object.prototype.hasOwnProperty.call(CJK_BASELINE, name)) files[name] = count;
  }
  const total = Object.values(files).reduce((a, b) => a + b, 0);
  return { files, total };
}

/** 从 `protocol.generated.js` 读契约 `ERROR_CODES` 集合（生成物，P-PROTO 拥有）。 */
export function readErrorCodes(webRoot) {
  const file = path.join(webRoot, "protocol.generated.js");
  if (!fs.existsSync(file)) return { codes: new Set(), error: `缺 ${file}` };
  const src = fs.readFileSync(file, "utf8");
  const head = src.indexOf("ERROR_CODES");
  const end = head >= 0 ? src.indexOf(");", head) : -1;
  if (head < 0 || end < 0) return { codes: new Set(), error: "protocol.generated.js 里找不到 ERROR_CODES 数组" };
  const body = src.slice(head, end);
  const codes = new Set([...body.matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]));
  return { codes, error: "" };
}

const placeholdersOf = (value) => [...String(value).matchAll(PLACEHOLDER_RE)].map((m) => m[1]).sort().join(",");

/**
 * 纯判定（selftest 直接喂坏样本）：返回 `{ failures: string[], ratchet: {...}, stats: {...} }`。
 * @param {{webRoot: string, zh: Record<string,string>, en: Record<string,string>, errorCodes: Set<string>, baseline?: Record<string,number>, scan?: boolean}} input
 */
export function evaluateI18n({ webRoot, zh, en, errorCodes, baseline = CJK_BASELINE, scan = true, strictZero = false }) {
  const failures = [];
  const zhKeys = Object.keys(zh);
  const enKeys = Object.keys(en);
  const zhSet = new Set(zhKeys);
  const enSet = new Set(enKeys);

  // K1 键集合双向相等
  const onlyZh = zhKeys.filter((k) => !enSet.has(k));
  const onlyEn = enKeys.filter((k) => !zhSet.has(k));
  if (onlyZh.length || onlyEn.length) {
    failures.push(`K1 key set mismatch: zh-only=[${onlyZh.slice(0, 5).join(", ")}] en-only=[${onlyEn.slice(0, 5).join(", ")}]`);
  }

  // K2 值非空
  const empty = [];
  for (const k of zhKeys) if (!String(zh[k] ?? "").trim()) empty.push(`zh:${k}`);
  for (const k of enKeys) if (!String(en[k] ?? "").trim()) empty.push(`en:${k}`);
  if (empty.length) failures.push(`K2 empty value: ${empty.slice(0, 5).join(", ")}`);

  // K3 占位符集合一致
  const placeholderDiffs = [];
  for (const k of zhKeys) {
    if (!enSet.has(k)) continue;
    if (placeholdersOf(zh[k]) !== placeholdersOf(en[k])) placeholderDiffs.push(`${k} (zh={${placeholdersOf(zh[k])}} en={${placeholdersOf(en[k])}})`);
  }
  if (placeholderDiffs.length) failures.push(`K3 placeholder mismatch: ${placeholderDiffs.slice(0, 5).join(" | ")}`);

  // K4 error.<code> ⊆ ERROR_CODES（error.client.* 是客户端自有错误，不在此约束）
  const badCodes = [];
  for (const k of new Set([...zhKeys, ...enKeys])) {
    if (!k.startsWith("error.") || k.startsWith("error.client.")) continue;
    const code = k.slice("error.".length);
    if (!errorCodes.has(code)) badCodes.push(k);
  }
  if (badCodes.length) failures.push(`K4 error key not in ERROR_CODES: ${badCodes.slice(0, 5).join(", ")}`);

  // R1 硬编码 CJK 棘轮
  let ratchet = null;
  if (scan) {
    const scanned = scanWebCjk(webRoot);
    ratchet = scanned;
    const regressed = [];
    const unexpected = [];
    for (const [file, count] of Object.entries(scanned.files)) {
      if (!Object.prototype.hasOwnProperty.call(baseline, file)) {
        if (count > 0) unexpected.push(`${file}=${count}`);
        continue;
      }
      if (count > baseline[file]) regressed.push(`${file}=${count}>${baseline[file]}`);
    }
    if (regressed.length) failures.push(`R1 hardcoded CJK regression: ${regressed.slice(0, 6).join(", ")}`);
    if (unexpected.length) failures.push(`R1 hardcoded CJK in unregistered file: ${unexpected.slice(0, 6).join(", ")}`);
    if (strictZero) {
      // --strict-zero：任何残余（含基线里仍非 0 的条目）都不许过门。
      const remaining = Object.entries(scanned.files)
        .filter(([, count]) => count > 0)
        .map(([file, count]) => `${file}=${count}`);
      if (remaining.length) failures.push(`R2 strict-zero hardcoded CJK remaining: ${remaining.slice(0, 8).join(", ")} (total=${scanned.total})`);
      const nonzeroBaseline = Object.entries(baseline).filter(([, v]) => v !== 0).map(([f, v]) => `${f}=${v}`);
      if (nonzeroBaseline.length) failures.push(`R2 strict-zero baseline not zero: ${nonzeroBaseline.slice(0, 8).join(", ")}`);
    }
  }

  return {
    failures,
    ratchet,
    stats: {
      zhKeys: zhKeys.length,
      enKeys: enKeys.length,
      placeholders: zhKeys.filter((k) => placeholdersOf(zh[k]).length > 0).length,
      errorKeys: zhKeys.filter((k) => k.startsWith("error.")).length,
      cjkTotal: ratchet ? ratchet.total : null,
      cjkBaselineTotal: Object.values(baseline).reduce((a, b) => a + b, 0),
    },
  };
}

async function loadTables(webRoot) {
  const zhMod = await import(pathToFileURL(path.join(webRoot, "i18n.zh-CN.js")).href);
  const enMod = await import(pathToFileURL(path.join(webRoot, "i18n.en.js")).href);
  return { zh: zhMod.ZH_CN ?? {}, en: enMod.EN ?? {} };
}

async function runWeb({ quiet = false, strictZero = false } = {}) {
  const { zh, en } = await loadTables(WEB_ROOT);
  const { codes, error } = readErrorCodes(WEB_ROOT);
  if (error) {
    console.log(`FAIL K4 读取 ERROR_CODES 失败：${error}`);
    return { failures: [error], stats: null };
  }
  const result = evaluateI18n({ webRoot: WEB_ROOT, zh, en, errorCodes: codes, strictZero });
  if (!quiet) {
    console.log(`PASS/FAIL i18n web gate: webRoot=${WEB_ROOT}`);
    console.log(`  zh-CN keys = ${result.stats.zhKeys}, en keys = ${result.stats.enKeys}`);
    console.log(`  placeholders checked = ${result.stats.placeholders}, error keys = ${result.stats.errorKeys} (⊆ ERROR_CODES ${codes.size})`);
    if (result.ratchet) {
      console.log(`  hardcoded CJK: total=${result.stats.cjkTotal} ${result.stats.cjkTotal <= result.stats.cjkBaselineTotal ? "≤" : ">"} baseline=${result.stats.cjkBaselineTotal}（逐文件棘轮${strictZero ? " · --strict-zero 要求严格 0" : ""}）`);
      const reduced = Object.entries(CJK_BASELINE)
        .filter(([f, b]) => result.ratchet.files[f] !== undefined && result.ratchet.files[f] < b)
        .map(([f, b]) => `${f} ${b}→${result.ratchet.files[f]}`);
      if (reduced.length) console.log(`  ratchet headroom: ${reduced.join(", ")}`);
    }
    for (const f of result.failures) console.log(`FAIL ${f}`);
    if (!result.failures.length) console.log("PASS web i18n checks (K1..K4 + R1)");
  }
  return result;
}

/**
 * Kotlin 字符串字面量反转义：`\n` / `\t` / `\r` / `\b` / `\f` / `\\` / `\"` / `\'` / `\$` / `\uXXXX`
 * 还原成**运行期值**。web 表是 JS 模块（`import` 后已是真实换行/退格），android 表只能从 `.kt` 源码
 * 正则抽字面量；不做这一步会把 `{warning}\n\n…` 这类同值多行文案误判成同键不同值
 * （rewind-any-point-r1 `rewind.confirmWarnBody` 首次触发）。
 */
export function unescapeKotlinString(raw) {
  return raw.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_, esc) => {
    if (esc.length === 5 && esc[0] === "u") return String.fromCharCode(parseInt(esc.slice(1), 16));
    switch (esc) {
      case "n": return "\n";
      case "r": return "\r";
      case "t": return "\t";
      case "b": return "\b";
      case "f": return "\f";
      case "\\": return "\\";
      case '"': return '"';
      case "'": return "'";
      case "$": return "$";
      default: return esc;
    }
  });
}

/** 从 Android `Strings*.kt` 源码抽 `"key" to "value"` 键表，并把 Kotlin 转义还原成运行期值。 */
export function parseKtTable(text) {
  return Object.fromEntries(
    [...text.matchAll(/"([^"]+)"\s+to\s+"((?:[^"\\]|\\.)*)"/g)].map((m) => [m[1], unescapeKotlinString(m[2])]),
  );
}

/**
 * 收集双端同键不同值：android 侧键存在且与 web 运行期值不等。
 * Kotlin 字面量转义已在 `parseKtTable` 还原，因此转义同值不会误报（`rewind.confirmWarnBody` 回归）。
 */
export function sharedValueDiffs(webTables, ktZh, ktEn) {
  const diffs = [];
  for (const key of Object.keys(webTables.zh)) {
    if (ktZh[key] !== undefined && webTables.zh[key] !== ktZh[key]) {
      diffs.push({ key, lang: "zh-CN", web: webTables.zh[key], android: ktZh[key] });
    }
    if (ktEn[key] !== undefined && webTables.en[key] !== ktEn[key]) {
      diffs.push({ key, lang: "en", web: webTables.en[key], android: ktEn[key] });
    }
  }
  return diffs;
}

/** `--shared`：双端同键不同值白名单门（G-2 / R2-22 + R2-15 同义异名键）。 */
async function runShared() {
  console.log("[check-i18n] --shared: whitelist gate（未登记差异判红；白名单见 SHARED_COPY_WHITELIST）");
  const zhFile = path.join(ANDROID_ROOT, "app/src/main/java/dev/pi/hub/StringsZhCn.kt");
  const enFile = path.join(ANDROID_ROOT, "app/src/main/java/dev/pi/hub/StringsEn.kt");
  if (!fs.existsSync(zhFile) || !fs.existsSync(enFile)) {
    console.log("[check-i18n] --shared: android StringsZhCn.kt/StringsEn.kt not present — skipped (warning only)");
    return 0;
  }
  const ktZh = parseKtTable(fs.readFileSync(zhFile, "utf8"));
  const ktEn = parseKtTable(fs.readFileSync(enFile, "utf8"));
  const webTables = await loadTables(WEB_ROOT);
  const diffs = sharedValueDiffs(webTables, ktZh, ktEn);
  const whitelist = SHARED_COPY_WHITELIST;
  const result = classifySharedDiffs(diffs, whitelist);
  const aligns = result.listed.filter((d) => d.decision === "align");
  const exempts = result.listed.filter((d) => d.decision === "exempt");
  console.log(
    `[check-i18n] --shared: 实际 ${diffs.length} 条同键不同值；白名单 ${whitelist.length} 条（align=${aligns.length} exempt=${exempts.length}）`
      + `；未登记 ${result.unlisted.length}；已对齐可清理 ${result.stale.length}`,
  );
  for (const d of result.listed) {
    console.log(`  ${d.decision === "exempt" ? "EXEMPT" : "ALIGN "} ${d.key} [${d.lang}]: web=${d.web} / android=${d.android}（${d.reason}，${d.date}）`);
  }
  for (const d of result.unlisted) {
    console.log(`  UNLISTED ${d.key} [${d.lang}]: web=${d.web} / android=${d.android}`);
  }
  for (const entry of result.stale) {
    const label = entry.key ? `${entry.key} [${entry.lang}]` : `${entry.webKey}→${entry.androidKey}`;
    console.log(`  INFO 白名单条目当前已无差异（${entry.decision}，可从白名单清理）：${label}`);
  }
  // R2-15 同义异名键：登记对两侧键存在性逐对核对（缺键 ⇒ FAIL）
  const synFails = [];
  for (const pair of SHARED_SYNONYM_KEYS) {
    const err = sharedWhitelistEntryError(pair, 0);
    if (err) { synFails.push(`同义键条目坏：${err}`); continue; }
    const missing = [];
    if (webTables.zh[pair.webKey] === undefined) missing.push(`web.zh:${pair.webKey}`);
    if (ktZh[pair.androidKey] === undefined) missing.push(`android.zh:${pair.androidKey}`);
    if (missing.length) synFails.push(`同义键登记对缺键：${pair.webKey}↔${pair.androidKey}（${missing.join(", ")}）`);
  }
  console.log(`[check-i18n] --shared: 同义异名键登记 ${SHARED_SYNONYM_KEYS.length} 对（R2-15：${SHARED_SYNONYM_KEYS.map((p) => `${p.webKey}↔${p.androidKey}`).join("；")}）`);
  for (const f of synFails) console.log(`FAIL ${f}`);
  const failures = [...result.failures, ...synFails];
  for (const f of result.failures) console.log(`FAIL ${f}`);
  if (failures.length) {
    console.log(`[check-i18n] --shared: FAIL（${failures.length} 条：未登记差异或白名单条目坏）`);
    return 1;
  }
  console.log(`[check-i18n] --shared: PASS（实际差异与白名单一致：align=${aligns.length} exempt=${exempts.length}）`);
  return 0;
}

async function runSelftest() {
  let failures = 0;
  const check = (name, ok, detail = "") => {
    if (!ok) failures += 1;
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  };
  const { zh, en } = await loadTables(WEB_ROOT);
  const { codes } = readErrorCodes(WEB_ROOT);
  const clone = (obj) => ({ ...obj });
  const ktZhOf = (() => {
    const map = parseKtTable(fs.readFileSync(path.join(ANDROID_ROOT, "app/src/main/java/dev/pi/hub/StringsZhCn.kt"), "utf8"));
    return (key) => map[key];
  })();
  const ktEnOf = (() => {
    const map = parseKtTable(fs.readFileSync(path.join(ANDROID_ROOT, "app/src/main/java/dev/pi/hub/StringsEn.kt"), "utf8"));
    return (key) => map[key];
  })();

  // 好样本必须绿
  const good = await runWeb({ quiet: true });
  check("好样本：真实两表 + 真实源目录通过 K1..K4 + R1", good.failures.length === 0, good.failures.join(" | "));

  // 坏样本 a：删 EN 一个键 ⇒ K1 红
  {
    const badEn = clone(en);
    delete badEn["common.close"];
    const r = evaluateI18n({ webRoot: WEB_ROOT, zh, en: badEn, errorCodes: codes });
    check("坏样本 a：删 EN 键 common.close ⇒ K1 必红", r.failures.some((f) => f.startsWith("K1")), r.failures.join(" | "));
  }

  // 坏样本 b：破占位符（EN 的 time.minutesAgo 去掉 {n}）⇒ K3 红
  {
    const badEn = clone(en);
    badEn["time.minutesAgo"] = "min ago";
    const r = evaluateI18n({ webRoot: WEB_ROOT, zh, en: badEn, errorCodes: codes });
    check("坏样本 b：破占位符 {n} ⇒ K3 必红", r.failures.some((f) => f.startsWith("K3")), r.failures.join(" | "));
  }

  // 坏样本 c：种子临时 web 源，往已翻文件（composer.js）注入一行硬编码中文 ⇒ R1 红
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-i18n-selftest-"));
    try {
      for (const name of fs.readdirSync(WEB_ROOT)) {
        if (!name.endsWith(".js") && !name.endsWith(".html")) continue;
        if (name === "protocol.generated.js") continue;
        fs.copyFileSync(path.join(WEB_ROOT, name), path.join(tmp, name));
      }
      fs.appendFileSync(path.join(tmp, "composer.js"), '\nconst __i18n_selftest = "新的硬编码文案";\n');
      const r = evaluateI18n({ webRoot: tmp, zh, en, errorCodes: codes });
      check("坏样本 c：往已翻文件 composer.js 注入硬编码中文 ⇒ R1 必红", r.failures.some((f) => f.startsWith("R1 hardcoded CJK regression")), r.failures.join(" | "));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 坏样本 d：加一个 ERROR_CODES 里不存在的 error.<code> 键（两表同步加，绕开 K1/K2/K3）⇒ K4 红
  {
    const badZh = clone(zh);
    const badEn = clone(en);
    badZh["error.not_a_real_code_xyz"] = "伪错误";
    badEn["error.not_a_real_code_xyz"] = "fake error";
    const r = evaluateI18n({ webRoot: WEB_ROOT, zh: badZh, en: badEn, errorCodes: codes });
    check("坏样本 d：error.<不存在的 code> ⇒ K4 必红", r.failures.some((f) => f.startsWith("K4")), r.failures.join(" | "));
  }

  // 坏样本 e：英文值空串 ⇒ K2 红
  {
    const badEn = clone(en);
    badEn["settings.title"] = "   ";
    const r = evaluateI18n({ webRoot: WEB_ROOT, zh, en: badEn, errorCodes: codes });
    check("坏样本 e：EN 值空串 ⇒ K2 必红", r.failures.some((f) => f.startsWith("K2")), r.failures.join(" | "));
  }

  // 坏样本 f：--strict-zero 阴控 —— 种子临时 web 源留 1 条 CJK（基线同样是 0）⇒ R2 必红
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-i18n-strict-"));
    try {
      for (const name of fs.readdirSync(WEB_ROOT)) {
        if (!name.endsWith(".js") && !name.endsWith(".html")) continue;
        if (name === "protocol.generated.js") continue;
        fs.copyFileSync(path.join(WEB_ROOT, name), path.join(tmp, name));
      }
      fs.appendFileSync(path.join(tmp, "panels.js"), '\nconst __strict = "还剩一条硬编码";\n');
      const r = evaluateI18n({ webRoot: tmp, zh, en, errorCodes: codes, strictZero: true });
      check("坏样本 f：--strict-zero 下残余 1 条 CJK ⇒ R2 必红", r.failures.some((f) => f.startsWith("R2 strict-zero hardcoded CJK remaining")), r.failures.join(" | "));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  // 坏样本 g：--strict-zero 阴控 —— 基线本身非 0（哪怕源目录已经 0）⇒ R2 必红
  {
    const nonzeroBaseline = { ...CJK_BASELINE, "panels.js": 2 };
    const r = evaluateI18n({ webRoot: WEB_ROOT, zh, en, errorCodes: codes, baseline: nonzeroBaseline, strictZero: true });
    check("坏样本 g：--strict-zero 下基线非 0 ⇒ R2 必红", r.failures.some((f) => f.startsWith("R2 strict-zero baseline not zero")), r.failures.join(" | "));
  }
  // 好样本：真实仓库在 --strict-zero 下必须绿（total=0 且基线全 0）
  {
    const strict = await runWeb({ quiet: true, strictZero: true });
    check("好样本：真实仓库 --strict-zero 通过（total=0）", strict.failures.length === 0 && strict.stats.cjkTotal === 0, strict.failures.join(" | ") || `total=${strict.stats.cjkTotal}`);
  }

  // --shared 白名单门（dual-client-align-r2 g0，G-2）阴控：未登记差异 / 白名单坏条目必红，全登记必绿
  {
    const goodDiff = { key: "time.justNow", lang: "en", web: "just now", android: "Just now" };
    const wl = [{ key: "time.justNow", lang: "en", decision: "align", reason: "统一", date: "2026-12-20" }];
    const okRes = classifySharedDiffs([goodDiff], wl);
    check("好样本：--shared 实际差异全部在白名单 ⇒ 绿", okRes.failures.length === 0 && okRes.listed.length === 1 && okRes.unlisted.length === 0, okRes.failures.join(" | "));
    const unlistedRes = classifySharedDiffs([goodDiff, { ...goodDiff, key: "drawer.refresh" }], wl);
    check("坏样本 h：未登记的同键不同值 ⇒ 必红（退出码 1）", unlistedRes.failures.some((f) => f.startsWith("未登记的同键不同值：drawer.refresh")), unlistedRes.failures.join(" | "));
    const badEntryRes = classifySharedDiffs([goodDiff], [{ key: "time.justNow", lang: "en", decision: "align", reason: "", date: "2026-12-20" }]);
    check("坏样本 i：白名单条目缺 reason ⇒ 必红", badEntryRes.failures.some((f) => f.includes("缺 reason")), badEntryRes.failures.join(" | "));
    const badDateRes = classifySharedDiffs([goodDiff], [{ key: "time.justNow", lang: "en", decision: "align", reason: "统一", date: "today" }]);
    check("坏样本 j：白名单条目坏日期 ⇒ 必红", badDateRes.failures.some((f) => f.includes("坏 date")), badDateRes.failures.join(" | "));
    const staleRes = classifySharedDiffs([], wl);
    check("好样本：白名单条目已对齐无差异 ⇒ 不算红（stale 提示可清理）", staleRes.failures.length === 0 && staleRes.stale.length === 1, JSON.stringify(staleRes));
    // 真实仓库：实际 26 条差异必须与白名单一致（工会），且表内条目本身都合法
    const realRes = classifySharedDiffs(
      Object.keys(zh).flatMap((key) => {
        const out = [];
        if (ktZhOf(key) !== undefined && zh[key] !== ktZhOf(key)) out.push({ key, lang: "zh-CN", web: zh[key], android: ktZhOf(key) });
        if (ktEnOf(key) !== undefined && en[key] !== ktEnOf(key)) out.push({ key, lang: "en", web: en[key], android: ktEnOf(key) });
        return out;
      }),
      SHARED_COPY_WHITELIST,
    );
    const realAlign = realRes.listed.filter((d) => d.decision === "align").length;
    const realExempt = realRes.listed.filter((d) => d.decision === "exempt").length;
    check(
      "真实仓库：--shared 实际差异与 SHARED_COPY_WHITELIST 一致（align=0 / listed=4 / exempt=4 / stale=22）",
      realRes.failures.length === 0 && realRes.unlisted.length === 0 && realAlign === 0 && realExempt === 4
        && realRes.listed.length === 4 && realRes.stale.length === 22 && SHARED_COPY_WHITELIST.length === 26,
      realRes.failures.join(" | ") || `align=${realAlign} exempt=${realExempt} listed=${realRes.listed.length} stale=${realRes.stale.length}`,
    );
  }
  // 好/坏样本：Kotlin 转义串（\n/\t/\"）反转义后与 web 运行期同值才算同值；真差异仍必红
  {
    const kt = parseKtTable('"rewind.confirmWarnBody" to "{warning}\\n\\n仍要回退到此处吗？",\n"quote" to "a \\"b\\" \\t c"');
    check(
      "好样本：Kotlin 转义串反转义后与运行期同值（\\n/\\t/\\\"）",
      kt["rewind.confirmWarnBody"] === "{warning}\n\n仍要回退到此处吗？" && kt["quote"] === 'a "b" \t c',
      JSON.stringify(kt),
    );
    const sameDiffs = sharedValueDiffs(
      { zh: { "rewind.confirmWarnBody": "{warning}\n\n仍要回退到此处吗？", quote: 'a "b" \t c' }, en: {} },
      kt,
      {},
    );
    const sameRes = classifySharedDiffs(sameDiffs, []);
    check(
      "好样本：\n 转义同值不产生 --shared 差异（rewind.confirmWarnBody 回归）",
      sameDiffs.length === 0 && sameRes.failures.length === 0 && sameRes.unlisted.length === 0,
      sameRes.failures.join(" | ") || JSON.stringify(sameDiffs),
    );
    const diffKt = parseKtTable('"rewind.confirmWarnBody" to "{warning}\\n\\n别的文案"');
    const badRes = classifySharedDiffs(
      sharedValueDiffs({ zh: { "rewind.confirmWarnBody": "{warning}\n\n仍要回退到此处吗？" }, en: {} }, diffKt, {}),
      [],
    );
    check(
      "坏样本 k：反转义后真差异仍必红（防抹平）",
      badRes.failures.some((f) => f.startsWith("未登记的同键不同值：rewind.confirmWarnBody")),
      badRes.failures.join(" | "),
    );
  }
  // 反向阴控：清空 EN 表 ⇒ 至少 K1 红（证明门不是只认「有一张表」）
  {
    const r = evaluateI18n({ webRoot: WEB_ROOT, zh, en: {}, errorCodes: codes });
    check("反向阴控：EN 表整表清空 ⇒ K1 必红", r.failures.some((f) => f.startsWith("K1")), r.failures.join(" | "));
  }

  console.log(failures ? `FAIL i18n selftest (${failures})` : "PASS i18n selftest");
  return failures ? 1 : 0;
}

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const strictZero = flag("--strict-zero");
const mode = flag("--selftest") ? "selftest" : flag("--shared") ? "shared" : flag("--web") || flag("--all") ? "web" : "web";

// 仅作为命令行入口执行；被 `test/web-i18n.mjs` 等 import 时只导出纯函数/白名单（不跑门、不 process.exit）。
if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  // P2-5：未知 flag 不再静默落回 web 门（如 --android 由 android 仓脚本负责，这里必须红）。
  const KNOWN_FLAGS = new Set(["--web", "--all", "--shared", "--selftest", "--strict-zero"]);
  const unknown = argv.filter((a) => !KNOWN_FLAGS.has(a));
  if (unknown.length) {
    console.error(`FAIL check-i18n: unknown flag(s) ${unknown.join(" ")}（android i18n 请用 pi-hub-android/scripts/check-i18n.mjs）`);
    process.exit(2);
  }
  if (mode === "selftest") {
    process.exit(await runSelftest());
  } else if (mode === "shared") {
    process.exit(await runShared());
  } else {
    const result = await runWeb({ strictZero });
    process.exit(result.failures.length ? 1 : 0);
  }
}
