// 内容编辑草稿（draftEdits 表）的 web 存储适配层（client-audit 20261224 / 05-draft-semantics P0）。
// 语义判据全在 `model-drafts.js`（纯叶，node 可测）；本文件只做 localStorage 镜像 + 内存真源接线，
// 供 `inline-edit.js` / `rewind-picker.js` 调用。与 composer 草稿（`pihub.draft.*`）完全分表、分索引。
"use strict";

import { store, unstore } from "./state.js";
import { draftEditStorageKey } from "./compose.js";
import {
  DRAFT_EDIT_INDEX_STORE_KEY,
  DRAFT_EDIT_MAX_ENTRIES,
  DRAFT_EDIT_MAX_TEXT,
  capDraftEditKeys,
  decodeDrafts,
  draftPayloadDecode,
  draftPayloadEncode,
  draftRetentionPlan,
  encodeDrafts,
  normalizeDraftEditRecord,
  parseDraftRecordKey,
} from "./model-drafts.js";

/** 内存真源：recordKey → 归一 payload（localStorage 只是跨刷新镜像，隐私模式下 store 静默失败）。 */
const editDrafts = new Map();

/** 读索引键列表（坏值当空表）。 */
function readIndex() {
  try {
    const parsed = JSON.parse(store(DRAFT_EDIT_INDEX_STORE_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((key) => typeof key === "string" && key) : [];
  } catch {
    return [];
  }
}

/** 写索引（独立 20 条配额；被裁掉的旧键连 localStorage 镜像一起丢）。 */
function writeIndex(keys) {
  const { kept, dropped } = capDraftEditKeys(keys);
  for (const stale of dropped) {
    editDrafts.delete(stale);
    unstore(draftEditStorageKey(stale));
  }
  store(DRAFT_EDIT_INDEX_STORE_KEY, JSON.stringify(kept));
  return { kept, dropped };
}

/**
 * 把一条 payload 写进 localStorage 镜像：value 槽复用 `encodeDrafts` 的行式转义（JSON 串里的
 * 换行/制表/反斜杠可逆），存成 `pihub.draftedit.<recordKey>`。
 */
function writeRecordMirror(recordKey, payloadJson) {
  store(draftEditStorageKey(recordKey), encodeDrafts([[recordKey, payloadJson]]));
}

/** 从 localStorage 镜像读回 payload（坏行/坏 JSON → null）。 */
function readRecordMirror(recordKey) {
  const raw = store(draftEditStorageKey(recordKey));
  if (!raw) return null;
  const decoded = decodeDrafts(raw);
  const payloadJson = decoded[recordKey] ?? Object.values(decoded)[0] ?? "";
  return draftPayloadDecode(payloadJson);
}

/**
 * 读一条编辑草稿：先内存表，再（刷新后/首次）localStorage 镜像回填。
 * @param {string|null|undefined} recordKey
 * @returns {any|null}
 */
export function loadDraftEdit(recordKey) {
  const key = String(recordKey ?? "");
  if (!key) return null;
  const buffered = editDrafts.get(key);
  if (buffered) return buffered;
  const persisted = readRecordMirror(key);
  if (persisted) editDrafts.set(key, persisted);
  return persisted;
}

/**
 * 写一条编辑草稿：空白正文/坏记录 = 删键（同 composer `saveDraft(key,"")` 口径）；
 * 超过 8000 字符只保留在内存、不落盘（返回 `{saved:false, reason:"too-long"}`），绝不静默截断。
 * @param {string|null|undefined} recordKey
 * @param {any} record
 * @returns {{saved:boolean, reason?:string, record?:any}|null}
 */
export function saveDraftEdit(recordKey, record) {
  const key = String(recordKey ?? "");
  if (!key || !parseDraftRecordKey(key)) return null;
  const normalized = normalizeDraftEditRecord(record);
  if (!normalized) {
    dropDraftEdit(key);
    return { saved: false, reason: "empty" };
  }
  editDrafts.set(key, normalized);
  if (normalized.text.length > DRAFT_EDIT_MAX_TEXT) {
    // 过长：内存保留供本次会话继续编辑；盘上旧镜像删掉避免恢复成半截/旧稿。
    unstore(draftEditStorageKey(key));
    return { saved: false, reason: "too-long", record: normalized };
  }
  const payloadJson = draftPayloadEncode(normalized);
  if (!payloadJson) return { saved: false, reason: "encode-failed" };
  writeRecordMirror(key, payloadJson);
  const listed = readIndex().filter((item) => item !== key);
  listed.push(key);
  writeIndex(listed);
  return { saved: true, record: normalized };
}

/** 删一条编辑草稿（取消 / 发送成功 / 丢弃）：内存表 + localStorage 镜像 + 索引一起删。 */
export function dropDraftEdit(recordKey) {
  const key = String(recordKey ?? "");
  if (!key) return false;
  const had = editDrafts.delete(key);
  unstore(draftEditStorageKey(key));
  const listed = readIndex();
  if (listed.includes(key)) {
    store(DRAFT_EDIT_INDEX_STORE_KEY, JSON.stringify(listed.filter((item) => item !== key)));
  }
  return had;
}

/**
 * 列出某会话的编辑草稿（可过滤 kind）；结果按索引顺序（写入顺序）返回 `[{recordKey, record}]`。
 * @param {string} sessionKey
 * @param {string|null} [kind]
 * @returns {Array<{recordKey:string, record:any}>}
 */
export function listDraftEdits(sessionKey, kind = null) {
  const out = [];
  for (const recordKey of readIndex()) {
    const parsed = parseDraftRecordKey(recordKey);
    if (!parsed || parsed.sessionKey !== String(sessionKey ?? "")) continue;
    if (kind && parsed.kind !== kind) continue;
    const record = loadDraftEdit(recordKey);
    if (record) out.push({ recordKey, record });
  }
  return out;
}

/**
 * 清扫过期编辑草稿（启动/写入后顺手调，不新起定时器）：走纯函数 `draftRetentionPlan` 算计划，
 * 再逐条删 recordKey。返回 `{kept, dropped}`。
 * @param {number} [now]
 * @returns {{kept:string[], dropped:string[]}}
 */
export function sweepDraftEdits(now = Date.now()) {
  const rows = [];
  for (const recordKey of readIndex()) {
    const record = loadDraftEdit(recordKey);
    if (!record) continue;
    const parsed = parseDraftRecordKey(recordKey);
    rows.push({
      key: recordKey,
      sessionKey: parsed?.sessionKey ?? "",
      savedAt: record.savedAt,
      state: record.onPathAtSave === false ? "off-path" : "fresh",
    });
  }
  const plan = draftRetentionPlan(rows, { now, max: DRAFT_EDIT_MAX_ENTRIES });
  for (const key of plan.dropped) dropDraftEdit(key);
  return plan;
}

/** 测试/诊断用：当前内存表快照（不触碰 localStorage）。 */
export function draftEditMemorySnapshot() {
  return new Map(editDrafts);
}
