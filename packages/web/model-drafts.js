// 草稿条数上限与转义编解码（dual-client-align-r2 B-32 / R2-36；R-5 web 补）。
// 口径逐字照安卓 `Drafts.kt`：上限 40 条（丢最早的）、键/正文里 `\` / `\n` / `\t` / `\r` 转义，
// `key \t 正文` 每行一条。纯叶：不碰 DOM/localStorage，node 可直接 import。
"use strict";

/** 草稿表上限：超过就丢最早写入的（同安卓 `DRAFT_MAX_ENTRIES`）。 */
export const DRAFT_MAX_ENTRIES = 40;

/** localStorage 里草稿键顺序索引的键（web 侧按它裁 40 条）。 */
export const DRAFTS_INDEX_STORE_KEY = "pihub.drafts.index";

/** 键/正文 → 单行转义文本（`\` → `\\`、换行 → `\n`、制表 → `\t`、回车 → `\r`）。 */
function escapeDraft(value) {
  return String(value ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t")
    .replace(/\r/g, "\\r");
}

/** 单行转义文本 → 原文（遇未知转义取后一个字符，同安卓 `unescapeDraft`）。 */
function unescapeDraft(value) {
  const src = String(value ?? "");
  let out = "";
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch !== "\\" || i + 1 >= src.length) {
      out += ch;
      continue;
    }
    const next = src[i + 1];
    if (next === "n") out += "\n";
    else if (next === "t") out += "\t";
    else if (next === "r") out += "\r";
    else out += next;
    i += 1;
  }
  return out;
}

/** 输入（`[[key, value], ...]` / `{key:value}` / `Map`）→ 有序 `[key, value]` 对数组。 */
function entriesOf(input) {
  if (input instanceof Map) return [...input.entries()].map(([k, v]) => [String(k), String(v)]);
  if (Array.isArray(input)) {
    return input.filter((e) => Array.isArray(e) && e.length >= 2).map(([k, v]) => [String(k), String(v)]);
  }
  if (input && typeof input === "object") return Object.entries(input).map(([k, v]) => [String(k), String(v)]);
  return [];
}

/**
 * 草稿表 → 持久化文本（B-32）：空白值丢弃 → `takeLast(40)` → `key \t 正文` 每行一条（转义可逆）。
 * @param {Array<[string,string]>|Record<string,string>|Map<string,string>} entries
 * @returns {string}
 */
export function encodeDrafts(entries) {
  const kept = entriesOf(entries)
    .filter(([, value]) => String(value ?? "").trim() !== "")
    .slice(-DRAFT_MAX_ENTRIES);
  return kept.map(([key, value]) => `${escapeDraft(key)}\t${escapeDraft(value)}`).join("\n");
}

/**
 * 持久化文本 → 草稿表（插入有序的普通对象）：坏行（没有 tab / 空键 / 空白正文）跳过。
 * @param {string} raw
 * @returns {Record<string, string>}
 */
export function decodeDrafts(raw) {
  const src = String(raw ?? "");
  if (!src.trim()) return {};
  const out = {};
  for (const line of src.split("\n")) {
    const i = line.indexOf("\t");
    if (i <= 0) continue;
    const key = unescapeDraft(line.slice(0, i));
    const text = unescapeDraft(line.slice(i + 1));
    if (!key || text.trim() === "") continue;
    out[key] = text;
  }
  return out;
}

/**
 * 草稿键顺序裁剪（web 侧索引接线用）：归一（去空/去重保最后出现序）→ 保留末尾 40 个，
 * 返回 `{kept, dropped}`（dropped = 需要从 localStorage 丢掉的旧键）。
 * @param {string[]} keys
 * @returns {{kept:string[], dropped:string[]}}
 */
export function capDraftKeys(keys) {
  const seen = new Set();
  const unique = [];
  for (const raw of Array.isArray(keys) ? keys : []) {
    const key = String(raw ?? "");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(key);
  }
  if (unique.length <= DRAFT_MAX_ENTRIES) return { kept: unique, dropped: [] };
  return { kept: unique.slice(-DRAFT_MAX_ENTRIES), dropped: unique.slice(0, unique.length - DRAFT_MAX_ENTRIES) };
}

// ---------------------------------------------------------------------------
// 内容编辑草稿（client-audit 20261224 / 05-draft-semantics P0）：
// 独立表 `draftEdits`（上限 20，独立配额；不改 composer 的 40 条键空间），只存 message-edit / rewind-edit
// 的 JSON payload（文本 + 文档附件 name/path）。语义层纯函数：不碰 DOM / localStorage，node 可测；
// 与安卓 `Drafts.kt` 同名同夹具（fixtures/intents/draft-records.json）。
// ---------------------------------------------------------------------------

/** 内容编辑草稿表上限（独立配额，不挤 composer 的 40 条）。 */
export const DRAFT_EDIT_MAX_ENTRIES = 20;

/** web 侧内容编辑草稿的 localStorage 键前缀（一条 recordKey 一个键）与索引键。 */
export const DRAFT_EDIT_STORAGE_PREFIX = "pihub.draftedit.";
export const DRAFT_EDIT_INDEX_STORE_KEY = "pihub.draftedit.index";

/** 单条编辑草稿的 payload 文本上限（字符数；超过只留内存、不落盘，绝不截断）。 */
export const DRAFT_EDIT_MAX_TEXT = 8000;

/** TTL：fresh/stale-source 7 天；off-path/orphan 2 天（清扫是 GC，不静默清用户文本）。 */
export const DRAFT_EDIT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const DRAFT_EDIT_ORPHAN_TTL_MS = 2 * 24 * 60 * 60 * 1000;

/** 允许的 kind（composer 不走这张表；queue-edit 留给 P1，但键形先冻结）。 */
export const DRAFT_EDIT_KINDS = Object.freeze(["message-edit", "rewind-edit", "queue-edit"]);

const DRAFT_EDIT_TARGET_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

/**
 * 物理键：`sessionKey + "|" + kind + "|" + targetRef`；任一维不合法返回 null（调用方不存、不伪造锚点）。
 * sessionKey 段整体不解析（cwd 里可能有 `|`），解析时从右往左定长切 targetRef/kind 两段。
 * @param {string|null|undefined} sessionKey
 * @param {string|null|undefined} kind
 * @param {string|null|undefined} targetRef
 * @returns {string|null}
 */
export function draftRecordKey(sessionKey, kind, targetRef) {
  const session = String(sessionKey ?? "");
  const k = String(kind ?? "");
  const target = String(targetRef ?? "");
  if (!session || /[\t\n\r]/.test(session)) return null;
  if (!DRAFT_EDIT_KINDS.includes(k)) return null;
  if (!DRAFT_EDIT_TARGET_RE.test(target)) return null;
  return `${session}|${k}|${target}`;
}

/**
 * 物理键 → `{sessionKey, kind, targetRef}`；坏键返回 null。
 * @param {string|null|undefined} recordKey
 * @returns {{sessionKey:string, kind:string, targetRef:string}|null}
 */
export function parseDraftRecordKey(recordKey) {
  const raw = String(recordKey ?? "");
  const last = raw.lastIndexOf("|");
  if (last <= 0) return null;
  const prev = raw.lastIndexOf("|", last - 1);
  if (prev <= 0) return null;
  const sessionKey = raw.slice(0, prev);
  const kind = raw.slice(prev + 1, last);
  const targetRef = raw.slice(last + 1);
  if (draftRecordKey(sessionKey, kind, targetRef) === null) return null;
  return { sessionKey, kind, targetRef };
}

/**
 * 源消息正文的稳定哈希（FNV-1a 32-bit over UTF-8 → 8 位小写 hex）；与安卓 `draftSourceHash` 同值。
 * 判据：「我编辑时看到的原文」vs「现在读到的原文」是否同一份。
 * @param {string|null|undefined} text
 * @returns {string}
 */
export function draftSourceHash(text) {
  const bytes = new TextEncoder().encode(String(text ?? ""));
  let hash = 0x811c9dc5;
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * 归一 payload v1：`{v:1, kind, sessionId, targetId, text, attachments?[{name,path}], sourceHash, onPathAtSave, savedAt, seq}`。
 * 空 attachments 不写该字段；图片位图/本地 uri 一律不入表（只留文档 name/path）。非法记录返回 null。
 * @param {any} record
 * @returns {any|null}
 */
export function normalizeDraftEditRecord(record) {
  if (!record || typeof record !== "object") return null;
  const kind = String(record.kind ?? "");
  const sessionId = String(record.sessionId ?? "").trim();
  const targetId = String(record.targetId ?? "").trim();
  const text = String(record.text ?? "");
  if (!DRAFT_EDIT_KINDS.includes(kind)) return null;
  if (!sessionId || !targetId) return null;
  // 空正文不落盘（与 android Drafts.kt 同口径：附件-only 编辑态也不存，只留原文）
  if (text.trim() === "") return null;
  const attachments = [];
  if (Array.isArray(record.attachments)) {
    for (const att of record.attachments) {
      if (!att || typeof att !== "object") continue;
      const name = String(att.name ?? "").trim();
      const path = String(att.path ?? "").trim();
      if (!name && !path) continue;
      attachments.push({ name, path });
    }
  }
  const savedAt = Number(record.savedAt);
  const seq = Number(record.seq);
  const out = {
    v: 1,
    kind,
    sessionId,
    targetId,
    text,
  };
  if (attachments.length) out.attachments = attachments;
  out.sourceHash = String(record.sourceHash ?? "");
  out.onPathAtSave = record.onPathAtSave !== false;
  out.savedAt = Number.isFinite(savedAt) ? Math.max(0, Math.trunc(savedAt)) : 0;
  out.seq = Number.isFinite(seq) ? Math.max(0, Math.trunc(seq)) : 0;
  return out;
}

/** payload 对象 → JSON 串（坏记录返回 ""）。 */
export function draftPayloadEncode(record) {
  const normalized = normalizeDraftEditRecord(record);
  return normalized ? JSON.stringify(normalized) : "";
}

/** JSON 串 → payload 对象（坏 JSON / 坏字段返回 null）。 */
export function draftPayloadDecode(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  try {
    return normalizeDraftEditRecord(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * 编辑草稿失效判据（纯函数）：`source = {exists, text, onActivePath} | null`。
 * 返回 `{status, reopen, offer, keepText}`：
 * - fresh：自动恢复（reopen=true, offer="auto"）；
 * - stale-source：预填草稿 + 二选一横幅（reopen=true, offer="choose"）；
 * - off-path / orphan：不自动开编辑器、降级为可回收孤儿（reopen=false, offer="recover"）；
 * - expired：超过 TTL（7 天 / 孤儿 2 天），GC 时删除；
 * - missing：本端无该 record（走原「预填原文」路径）。
 * @param {any} record
 * @param {{exists?:boolean, text?:string, onActivePath?:boolean}|null} source
 * @param {number} now
 * @returns {{status:string, reopen:boolean, offer:string, keepText:boolean}}
 */
export function draftStatus(record, source, now) {
  const rec = normalizeDraftEditRecord(record);
  if (!rec) return { status: "missing", reopen: false, offer: "none", keepText: false };
  const at = Number.isFinite(Number(now)) ? Number(now) : 0;
  let base;
  if (!source || source.exists !== true) base = "orphan";
  else if (source.onActivePath !== true) base = "off-path";
  else if (draftSourceHash(source.text) === rec.sourceHash) base = "fresh";
  else base = "stale-source";
  const ttl = base === "orphan" || base === "off-path" ? DRAFT_EDIT_ORPHAN_TTL_MS : DRAFT_EDIT_TTL_MS;
  if (at - rec.savedAt > ttl) return { status: "expired", reopen: false, offer: "none", keepText: false };
  if (base === "fresh") return { status: "fresh", reopen: true, offer: "auto", keepText: true };
  if (base === "stale-source") return { status: "stale-source", reopen: true, offer: "choose", keepText: true };
  return { status: base, reopen: false, offer: "recover", keepText: true };
}

/**
 * 内容编辑草稿键顺序裁剪（独立 20 条配额，口径同 `capDraftKeys`）：归一（去空/去重保最后出现序）→
 * 保留末尾 20 个，返回 `{kept, dropped}`。
 * @param {string[]} keys
 * @returns {{kept:string[], dropped:string[]}}
 */
export function capDraftEditKeys(keys) {
  const seen = new Set();
  const unique = [];
  for (const raw of Array.isArray(keys) ? keys : []) {
    const key = String(raw ?? "");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(key);
  }
  if (unique.length <= DRAFT_EDIT_MAX_ENTRIES) return { kept: unique, dropped: [] };
  return {
    kept: unique.slice(-DRAFT_EDIT_MAX_ENTRIES),
    dropped: unique.slice(0, unique.length - DRAFT_EDIT_MAX_ENTRIES),
  };
}

/**
 * 清理计划（纯函数）：会话已删 → TTL 过期 → 超 20 条按 savedAt 最早丢；返回 `{kept, dropped}`（保输入序）。
 * record 行：`{key, sessionKey, savedAt, state?}`（state ∈ fresh/stale-source/orphan/off-path，默认 fresh）。
 * @param {Array<{key:string, sessionKey?:string, savedAt?:number, state?:string}>} records
 * @param {{now?:number, max?:number, ttlMs?:number, orphanTtlMs?:number, deletedSessions?:string[]}} [options]
 * @returns {{kept:string[], dropped:string[]}}
 */
export function draftRetentionPlan(records, options = {}) {
  const now = Number(options.now ?? 0);
  const max = Number.isFinite(Number(options.max)) ? Number(options.max) : DRAFT_EDIT_MAX_ENTRIES;
  const ttlMs = Number.isFinite(Number(options.ttlMs)) ? Number(options.ttlMs) : DRAFT_EDIT_TTL_MS;
  const orphanTtlMs = Number.isFinite(Number(options.orphanTtlMs))
    ? Number(options.orphanTtlMs)
    : DRAFT_EDIT_ORPHAN_TTL_MS;
  const deleted = new Set((options.deletedSessions ?? []).map(String));
  const keptRows = [];
  const dropped = [];
  for (const row of Array.isArray(records) ? records : []) {
    if (!row || typeof row !== "object") continue;
    const key = String(row.key ?? row.recordKey ?? "");
    if (!key) continue;
    const sessionKey = String(row.sessionKey ?? "");
    const savedAt = Number.isFinite(Number(row.savedAt)) ? Number(row.savedAt) : 0;
    const state = String(row.state ?? "fresh");
    const ttl = state === "orphan" || state === "off-path" ? orphanTtlMs : ttlMs;
    if (deleted.has(sessionKey)) {
      dropped.push(key);
      continue;
    }
    if (now - savedAt > ttl) {
      dropped.push(key);
      continue;
    }
    keptRows.push({ key, savedAt, index: keptRows.length });
  }
  let kept = keptRows;
  if (keptRows.length > max) {
    const sorted = [...keptRows].sort((a, b) => a.savedAt - b.savedAt || a.index - b.index);
    const doomed = new Set(sorted.slice(0, keptRows.length - max).map((row) => row.key));
    for (const row of keptRows) if (doomed.has(row.key)) dropped.push(row.key);
    kept = keptRows.filter((row) => !doomed.has(row.key));
  }
  return { kept: kept.map((row) => row.key), dropped };
}
