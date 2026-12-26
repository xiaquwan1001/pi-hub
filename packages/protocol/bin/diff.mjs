#!/usr/bin/env node
/**
 * 契约 diff（decouple-r4 §4.2）：把「破坏性变更」从人读矩阵变成机检。
 *
 * 口径来自 `docs/PROTOCOL-COMPAT.md`（只增不算破坏，删/改算）：
 *   - 端点：按 `id` 认同一端点；删 id、改 `method`/`path` = 破坏；新增 id = 只增。
 *   - 事件 / 错误码：按 `type` / `code` 认；删 = 破坏；新增 = 只增。
 *   - 字段 schema（dispatch-r14 P-SCHEMA）：`events[].fields` / `endpoints[].request|response.fields`
 *     按字段路径（数组项记 `[]`）对照；同一路径的 `type/required/nullable` 改了或删掉 = 破坏，新增路径 = 只增。
 *   - `connection`：已发布的叶子值（心跳/静默/环形缓冲/退避/协商）改或删 = 破坏；新增键 = 只增。
 *     `connection.negotiation.capabilities` 是能力清单（客户端按能力探测、只增不升版本）：新增能力 = 只增，
 *     删能力 = 破坏（不再声明已发布能力）。
 *   - `protocolVersion`：有破坏 ⇒ **必须**等于 old+1；无破坏 ⇒ 不变或 +1。
 *
 * 用法：
 *   node protocol/bin/diff.mjs <old.json> <new.json> [--json]
 *
 * 退出码：0=additive（含完全一致）· 1=breaking（或该升版本没升）· 2=读不到/JSON 坏（unknown）。
 *
 * 只读：不联网、不写文件、不 spawn。
 */
import fs from "node:fs";
import path from "node:path";
import { normalizeField, normalizeItem } from "./schema.mjs";

const argv = process.argv.slice(2);
const asJson = argv.includes("--json");
const files = argv.filter((a) => !a.startsWith("--"));

const readContract = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    console.error(`[protocol-diff] FAIL 读不到/解析不了契约 ${file}：${err.message}`);
    process.exit(2);
  }
};

if (files.length !== 2) {
  console.error("用法：node protocol/bin/diff.mjs <old.json> <new.json> [--json]");
  process.exit(2);
}
const oldContract = readContract(path.resolve(files[0]));
const newContract = readContract(path.resolve(files[1]));

/** @type {{kind:"breaking"|"additive", area:string, detail:string}[]} */
const changes = [];
const push = (kind, area, detail) => changes.push({ kind, area, detail });

// ---------- 端点 ----------
const endpointsOf = (doc) => (Array.isArray(doc.endpoints) ? doc.endpoints : []);
const oldById = new Map(endpointsOf(oldContract).map((e) => [e.id, e]));
const newById = new Map(endpointsOf(newContract).map((e) => [e.id, e]));
for (const [id, before] of oldById) {
  const after = newById.get(id);
  if (!after) {
    push("breaking", "endpoint", `删掉端点 ${id}（${before.method} ${before.path}）`);
    continue;
  }
  if (after.method !== before.method) push("breaking", "endpoint", `端点 ${id} 方法改了：${before.method} → ${after.method}`);
  if (after.path !== before.path) push("breaking", "endpoint", `端点 ${id} 路径改了：${before.path} → ${after.path}`);
}
for (const id of newById.keys()) if (!oldById.has(id)) push("additive", "endpoint", `新增端点 ${id}`);

// ---------- 事件 ----------
const typesOf = (doc) => new Set((Array.isArray(doc.events) ? doc.events : []).map((e) => e.type));
const oldTypes = typesOf(oldContract);
const newTypes = typesOf(newContract);
for (const type of oldTypes) if (!newTypes.has(type)) push("breaking", "event", `删掉事件 type=${type}`);
for (const type of newTypes) if (!oldTypes.has(type)) push("additive", "event", `新增事件 type=${type}`);

// ---------- 字段 schema（dispatch-r14 P-SCHEMA） ----------
/** 字段表 → 路径 map（`base.sessions[].inactive` → `{type,required,nullable}` 的 JSON）。 */
function collectFieldMap(fields, base, out) {
  const visitField = (raw, prefix) => {
    const f = normalizeField(raw);
    const p = prefix ? `${prefix}.${f.name}` : f.name;
    out.set(p, JSON.stringify({ type: f.type, required: f.required, nullable: f.nullable }));
    if (f.items) visitItem(f.items, `${p}[]`);
    if (f.fields) for (const child of f.fields) visitField(child, p);
  };
  const visitItem = (raw, prefix) => {
    const it = normalizeItem(raw);
    out.set(prefix, JSON.stringify({ item: true, type: it.type, nullable: it.nullable }));
    if (it.items) visitItem(it.items, `${prefix}[]`);
    if (it.fields) for (const child of it.fields) visitField(child, prefix);
  };
  for (const raw of fields ?? []) visitField(raw, base);
  return out;
}

function compareFieldSchema(label, area, oldFields, newFields) {
  if (oldFields === undefined && newFields === undefined) return;
  if (oldFields === undefined) {
    push("additive", area, `新增${label}字段 schema`);
    return;
  }
  if (newFields === undefined) {
    push("breaking", area, `删掉${label}字段 schema`);
    return;
  }
  const oldMap = collectFieldMap(oldFields, "", new Map());
  const newMap = collectFieldMap(newFields, "", new Map());
  for (const [p, desc] of oldMap) {
    if (!newMap.has(p)) push("breaking", area, `${label}删掉字段 ${p}`);
    else if (newMap.get(p) !== desc) push("breaking", area, `${label}字段 ${p} 改了：${desc} → ${newMap.get(p)}`);
  }
  for (const p of newMap.keys()) if (!oldMap.has(p)) push("additive", area, `${label}新增字段 ${p}`);
}

for (const [id, before] of oldById) {
  const after = newById.get(id);
  if (!after) continue;
  for (const dir of ["request", "response"]) {
    compareFieldSchema(`端点 ${id}.${dir} `, "endpoint-schema", before[dir]?.fields, after[dir]?.fields);
  }
}
for (const id of newById.keys()) {
  if (oldById.has(id)) continue;
  const after = newById.get(id);
  for (const dir of ["request", "response"]) {
    if (after[dir]?.fields !== undefined) {
      push("additive", "endpoint-schema", `新增端点 ${id}.${dir} 字段 schema`);
    }
  }
}
for (const ev of Array.isArray(newContract.events) ? newContract.events : []) {
  const before = (Array.isArray(oldContract.events) ? oldContract.events : []).find((e) => e.type === ev?.type);
  compareFieldSchema(`事件 ${ev?.type} `, "event-schema", before?.fields, ev?.fields);
}

// ---------- 错误码 ----------
const codesOf = (doc) => new Set((Array.isArray(doc.errors) ? doc.errors : []).map((e) => e.code));
const oldCodes = codesOf(oldContract);
const newCodes = codesOf(newContract);
for (const code of oldCodes) if (!newCodes.has(code)) push("breaking", "error", `删掉错误码 ${code}`);
for (const code of newCodes) if (!oldCodes.has(code)) push("additive", "error", `新增错误码 ${code}`);

// ---------- 连接层数值（已发布的语义，改就是破坏） ----------
function flatten(value, prefix = "") {
  const out = new Map();
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const key of Object.keys(value)) {
      for (const [k, v] of flatten(value[key], prefix ? `${prefix}.${key}` : key)) out.set(k, v);
    }
    return out;
  }
  out.set(prefix, JSON.stringify(value));
  return out;
}
const oldConn = flatten(oldContract.connection ?? {}, "connection");
const newConn = flatten(newContract.connection ?? {}, "connection");
const isStringArray = (value) => Array.isArray(value) && value.every((item) => typeof item === "string");
const oldCaps = oldContract.connection?.negotiation?.capabilities;
const newCaps = newContract.connection?.negotiation?.capabilities;
const capsPair = isStringArray(oldCaps) && isStringArray(newCaps) ? { old: oldCaps, new: newCaps } : null;
const CAPS_KEY = "connection.negotiation.capabilities";
for (const [key, value] of oldConn) {
  if (capsPair && key === CAPS_KEY) continue;
  if (!newConn.has(key)) push("breaking", "connection", `删掉连接层字段 ${key}（原值 ${value}）`);
  else if (newConn.get(key) !== value) push("breaking", "connection", `连接层字段 ${key} 改了：${value} → ${newConn.get(key)}`);
}
for (const key of newConn.keys()) {
  if (capsPair && key === CAPS_KEY) continue;
  if (!oldConn.has(key)) push("additive", "connection", `新增连接层字段 ${key}`);
}
if (capsPair) {
  const oldSet = new Set(capsPair.old);
  const newSet = new Set(capsPair.new);
  for (const cap of oldSet) if (!newSet.has(cap)) push("breaking", "connection", `删掉能力 ${cap}`);
  for (const cap of newSet) if (!oldSet.has(cap)) push("additive", "connection", `新增能力 ${cap}`);
}

// ---------- protocolVersion ----------
const oldVersion = Number(oldContract.protocolVersion);
const newVersion = Number(newContract.protocolVersion);
/** 破坏性变更的条数（version 判定之前先数一次；version 判定本身也可能追加一条）。 */
const countBreaking = () => changes.filter((c) => c.kind === "breaking").length;
if (!Number.isInteger(oldVersion) || !Number.isInteger(newVersion)) {
  push("breaking", "version", `protocolVersion 不是整数：${oldVersion} → ${newVersion}`);
} else if (countBreaking() > 0) {
  if (newVersion !== oldVersion + 1) {
    push(
      "breaking",
      "version",
      `有 ${countBreaking()} 处破坏性变更，但 protocolVersion 没 +1（${oldVersion} → ${newVersion}）；` +
        "按 docs/PROTOCOL-COMPAT.md 必须递增并在矩阵加行",
    );
  }
} else if (newVersion !== oldVersion && newVersion !== oldVersion + 1) {
  push("breaking", "version", `只有只增变更，protocolVersion 却从 ${oldVersion} 跳到 ${newVersion}（只允许不变或 +1）`);
}

// version 判定可能刚追加了一条 breaking：最终口径必须重算（否则「只增但跳 2 代」会静默放行）
const breaking = changes.filter((c) => c.kind === "breaking");
const additive = changes.filter((c) => c.kind === "additive");
const result = {
  verdict: breaking.length ? "breaking" : "additive",
  oldProtocolVersion: oldVersion,
  newProtocolVersion: newVersion,
  counts: { breaking: breaking.length, additive: additive.length },
  changes,
};

if (asJson) {
  console.log(JSON.stringify(result, null, 2));
} else {
  for (const c of changes) console.log(`[protocol-diff] ${c.kind === "breaking" ? "BREAKING" : "additive"} ${c.area}｜${c.detail}`);
  console.log(
    `[protocol-diff] ${result.verdict.toUpperCase()}（破坏 ${breaking.length} / 只增 ${additive.length}；` +
      `protocolVersion ${oldVersion} → ${newVersion}）`,
  );
}
process.exit(breaking.length ? 1 : 0);
