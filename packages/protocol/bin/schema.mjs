#!/usr/bin/env node
/**
 * 契约字段 schema（dispatch-r14 P-SCHEMA）：`events[].fields` / `endpoints[].request|response.fields`
 * 的唯一口径实现。生成器（`bin/gen.mjs`）、夹具校验（`fixtures.test.mjs`）、协议门（`check-protocol.mjs`）
 * 都从这里取判定与归一化，不再各写一套。
 *
 * 契约形状（字段描述项，默认 `required=true` / `nullable=false`，缺省值在契约里可省略）：
 *   事件：`events[].fields` 是负载对象（`data`）的字段表；必须含 `type:string`。
 *   端点：`endpoints[].request` / `endpoints[].response` = `{ fields: [...] }`（只给声明了字段面的端点）。
 *     - `response.fields` = 成功响应的 JSON body 顶层字段面（非 JSON 响应不声明，如 `files` 的二进制流）；
 *     - `request.fields` = 请求入参字段面：POST = JSON body 顶层字段；GET/HEAD = 查询参数
 *       （HTTP 查询串线上都是字符串，所以声明为 `string`；`required:true` = 必须给出）。
 *   字段项：`{ name, type, required?, nullable?, items?, fields? }`
 *     - `type` ∈ FIELD_TYPES；`object` 可带嵌套 `fields`（不带=开放对象，键不核）；
 *     - `array` 可带 `items`（数组项描述 `{ type, nullable?, items?, fields? }`；不带=不核元素）。
 *
 * 用法：
 *   - `validateContractSchema(doc)` → 问题数组（空=合法）：结构 + clients 非空事件必须有 fields +
 *     X13 字段面端点必须有 request/response.fields；
 *   - `validatePayloadAgainstFields(fields, data, where)` → 问题数组：必填/类型/nullable/未声明键；
 *   - `schemaEntries(doc)` → 生成物与门比对的归一化表（键序固定）；
 *   - `flattenFields(fields)` → 前序元组表（Kotlin 生成物文本核对用：name/type/required/nullable）。
 *
 * 零依赖：只用 JS 内置；不读盘、不联网、不 spawn。
 */

/** 字段类型词表（生成物里的 `type` 字符串只允许这些）。 */
export const FIELD_TYPES = Object.freeze(["string", "number", "integer", "boolean", "object", "array", "any"]);

const FIELD_KEYS = new Set(["name", "type", "required", "nullable", "items", "fields"]);
const ITEM_KEYS = new Set(["type", "nullable", "items", "fields"]);
const FIELD_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * 字段面端点清单：这些端点的字段 schema 不许缺席（check-protocol 钉）。
 *   - X13 只增字段面（dispatch-r14 P-SCHEMA）：sessions-list / workspaces / workspaces-inactive / session-inactive；
 *   - 客户端高频端点二期（dispatch-r15 P-PROTO）：17 条（health / settings-* / models / commands / subagents* /
 *     session-{detail,history,entries,prompt,abort,name,model,compact} / files / workspace）。
 * 方向语义：`response:false` = 该端点没有 JSON 响应体可建模（`files` 是二进制流）。
 */
export const REQUIRED_ENDPOINT_SCHEMA = Object.freeze([
  { id: "sessions-list", request: false, response: true, why: "X13：live 行 name/liveness/parked/inactive" },
  { id: "workspaces", request: false, response: true, why: "X13：工作区行 inactive" },
  { id: "workspaces-inactive", request: true, response: true, why: "X13：工作区不活跃标记请求/响应" },
  { id: "session-inactive", request: true, response: true, why: "X13：会话不活跃标记请求/响应" },
  { id: "health", request: false, response: true, why: "dispatch-r15：/v1/health 数值/版本/tls/判活计数" },
  { id: "settings-get", request: false, response: true, why: "dispatch-r15：设置面（settings/effective/limits/live/file/error）" },
  { id: "settings-set", request: true, response: true, why: "dispatch-r15：写 maxLive（可 null 清除）" },
  { id: "models", request: false, response: true, why: "dispatch-r15：可选模型表" },
  { id: "commands", request: false, response: true, why: "dispatch-r15：内置 + 扩展命令表（异构行）" },
  { id: "subagents", request: true, response: true, why: "dispatch-r15：子代理计数/面板（查询参数 + agents[]）" },
  { id: "subagent-steer", request: true, response: true, why: "dispatch-r15：子代理插话" },
  { id: "session-detail", request: false, response: true, why: "dispatch-r15：会话详情（snapshot/index/viewer/lineage）" },
  { id: "session-history", request: true, response: true, why: "dispatch-r15：历史分页（limit/before/around + messages[]）" },
  { id: "session-entries", request: true, response: true, why: "dispatch-r15：条目回放（since/limit）" },
  { id: "session-prompt", request: true, response: true, why: "dispatch-r15：发消息（text/images/streamingBehavior + attach 分支）" },
  { id: "session-abort", request: false, response: true, why: "dispatch-r15：停止当前 run" },
  { id: "session-name", request: true, response: true, why: "dispatch-r15：会话改名" },
  { id: "session-model", request: true, response: true, why: "dispatch-r15：会话换模型" },
  { id: "session-compact", request: false, response: true, why: "dispatch-r15：触发压缩" },
  { id: "files", request: true, response: false, why: "dispatch-r15：文件下载（查询参数；响应是二进制流，无 JSON 字段面）" },
  { id: "workspace", request: true, response: true, why: "dispatch-r15：工作区路径校验 + 一级列举" },
  // client-audit 04 E1：高流量且两端实际读取的 13 条端点补 response.fields（字段面不许再缺席）。
  { id: "session-state", request: false, response: true, why: "client-audit 04 E1：会话状态快照（state/live）" },
  { id: "session-stats", request: false, response: true, why: "client-audit 04 E1：消息/工具/用量统计（stats）" },
  { id: "sessions-create", request: true, response: true, why: "client-audit 04 E1/E9：建会话请求（含 clientRequestId 幂等键）与响应（session/boot/extensions）" },
  { id: "admin-status", request: false, response: true, why: "client-audit 04 E1：运维状态（service/counts/liveSessions）" },
  { id: "session-queue-get", request: false, response: true, why: "client-audit 04 E1：队列快照（steering/followUp/items/version/known）" },
  { id: "session-queue-move", request: false, response: true, why: "client-audit 04 E1：队列改序响应（items/version）" },
  { id: "session-queue-remove", request: false, response: true, why: "client-audit 04 E1：队列撤回响应（items/version）" },
  { id: "session-queue-update", request: false, response: true, why: "client-audit 04 E1：队列编辑响应（items/version）" },
  { id: "devices-list", request: false, response: true, why: "client-audit 04 E1：已配对设备列表（devices[]）" },
  { id: "thinking-defaults", request: false, response: true, why: "client-audit 04 E1：默认推理档位（level/levels/model）" },
  { id: "files-list", request: false, response: true, why: "client-audit 04 E1：单层目录列举（entries[]）" },
  { id: "session-export", request: true, response: true, why: "client-audit 04 E1：导出会话（format=html|md|txt；path/size）" },
  { id: "session-fork", request: true, response: true, why: "client-audit 04 E1/E1-2：分叉/克隆请求（entryId/userIndex/clone）与响应（cancelled/anchor/text/session）" },
  // client-audit 04 E1 二期：剩余高价值端点（会话命令/租约/刻度/思考档位、插件面、扩展、可达性、更新、原生配置、设备吊销、开机名单/指令、用量）。
  { id: "session-command", request: true, response: true, why: "client-audit 04 E1 二期：斜杠命令 {text} 与各命令并集响应" },
  { id: "session-lease", request: false, response: true, why: "client-audit 04 E1 二期：续租 {ok,live,status}" },
  { id: "session-marks", request: false, response: true, why: "client-audit 04 E1 二期：检查点刻度 {sessionId,total,truncated,marks[]}" },
  { id: "session-thinking-get", request: false, response: true, why: "client-audit 04 E1 二期：思考档位读数 {level,levels,model}" },
  { id: "session-thinking-set", request: true, response: true, why: "client-audit 04 E1 二期：设置思考档位 {level} → {ok}" },
  { id: "plugins", request: false, response: true, why: "client-audit 04 E1 二期：主机插件只读清单（host/hub/clientIntegrationPoints）" },
  { id: "plugins-search", request: true, response: true, why: "client-audit 04 E1 二期：插件候选搜索 {q} → {query,results[]}" },
  { id: "plugins-install", request: true, response: true, why: "client-audit 04 E1 二期：插件安装 {source} → {ok,source,action,outputTail,plugins}" },
  { id: "plugins-remove", request: true, response: true, why: "client-audit 04 E1 二期：插件卸载 {source} → {ok,source,action,outputTail,plugins}" },
  { id: "extensions", request: false, response: true, why: "client-audit 04 E1 二期：扩展列表/启动参数/来源/模式" },
  { id: "reach", request: false, response: true, why: "client-audit 04 E1 二期：可达性候选/监听/接口/首运" },
  { id: "update-check", request: true, response: true, why: "client-audit 04 E1 二期：更新检查查询 android 与两端版本/说明响应" },
  { id: "pi-model-config-get", request: false, response: true, why: "client-audit 04 E1 二期：原生配置脱敏摘要" },
  { id: "pi-model-config-gateway-put", request: true, response: true, why: "client-audit 04 E1 二期：网关配置写入请求与摘要+changed 响应" },
  { id: "devices-revoke", request: false, response: true, why: "client-audit 04 E1 二期：吊销设备 {ok,device}" },
  { id: "ops-boot-list-get", request: false, response: true, why: "client-audit 04 E1 二期：开机名单三文件读数 + 校验结果" },
  { id: "ops-boot-list-put", request: true, response: true, why: "client-audit 04 E1 二期：开机名单写入/试算请求与响应" },
  { id: "workspaces-boot-inbox-get", request: true, response: true, why: "client-audit 04 E1 二期：开机指令 INBOX 读数（cwd）" },
  { id: "workspaces-boot-inbox-put", request: true, response: true, why: "client-audit 04 E1 二期：开机指令 INBOX 写入（cwd + content）" },
  { id: "usage", request: true, response: true, why: "client-audit 04 E1 二期：今日成本读数（since/cwd → since/date/costUsd/sessions/unreadable/byCwd）" },
]);

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * 顶层 `shared` 节：跨端共享业务常量（图片压缩 / 附件配额 / 搜索补拉 / 工作区档位）的结构与值域校验。
 * 空数组 = 合法；值域固定在这里，`bin/gen.mjs` 生成前与 `fixtures.test.mjs`/`check-protocol.mjs` 共用。
 */
const SHARED_SECTION_KEYS = Object.freeze({
  image: Object.freeze(["maxEdge", "quality"]),
  attachments: Object.freeze(["max", "maxImages", "maxBytes"]),
  search: Object.freeze(["backfill"]),
  workspace: Object.freeze(["tierDays"]),
  sessionSearch: Object.freeze([
    "scopes",
    "minQuery",
    "maxQuery",
    "limit",
    "limitMax",
    "snippetRadius",
    "snippetMax",
    "maxSnippets",
    "maxFilesPerRequest",
    "maxBytesPerRequest",
    "maxFileBytes",
    "ratePerMinute",
    "schemaVersion",
  ]),
});
const SEARCH_BACKFILL_KEYS = Object.freeze(["maxPages", "maxRows", "zeroStreak", "pageSize", "debounceMs"]);

export function validateSharedConstants(doc) {
  const problems = [];
  const shared = doc?.shared;
  if (!isPlainObject(shared)) return ["契约缺顶层 shared 对象（跨端共享常量的单一真源）"];
  const knownSections = new Set(Object.keys(SHARED_SECTION_KEYS));
  for (const key of Object.keys(shared)) {
    if (!knownSections.has(key)) problems.push(`契约 shared 有未知段 ${key}`);
  }
  const checkInt = (value, at, min, max) => {
    if (!Number.isInteger(value) || value < min || (max !== undefined && value > max)) {
      problems.push(`${at} 必须是 ${min}..${max ?? "∞"} 的整数：${JSON.stringify(value)}`);
      return false;
    }
    return true;
  };
  const section = (name) => {
    const obj = shared[name];
    if (!isPlainObject(obj)) {
      problems.push(`契约 shared.${name} 缺失或不是对象`);
      return null;
    }
    for (const key of Object.keys(obj)) {
      if (!SHARED_SECTION_KEYS[name].includes(key)) problems.push(`契约 shared.${name} 有未知键 ${key}`);
    }
    return obj;
  };
  const image = section("image");
  if (image) {
    checkInt(image.maxEdge, "契约 shared.image.maxEdge", 64, 8192);
    checkInt(image.quality, "契约 shared.image.quality", 1, 100);
  }
  const attachments = section("attachments");
  if (attachments) {
    const okMax = checkInt(attachments.max, "契约 shared.attachments.max", 1, 100);
    const okImages = checkInt(attachments.maxImages, "契约 shared.attachments.maxImages", 1, 100);
    if (okMax && okImages && attachments.maxImages > attachments.max) {
      problems.push("契约 shared.attachments.maxImages 不得大于 max");
    }
    checkInt(attachments.maxBytes, "契约 shared.attachments.maxBytes", 1);
  }
  const search = section("search");
  if (search) {
    const backfill = search.backfill;
    if (!isPlainObject(backfill)) {
      problems.push("契约 shared.search.backfill 缺失或不是对象");
    } else {
      for (const key of Object.keys(backfill)) {
        if (!SEARCH_BACKFILL_KEYS.includes(key)) problems.push(`契约 shared.search.backfill 有未知键 ${key}`);
      }
      const okRows = checkInt(backfill.maxRows, "契约 shared.search.backfill.maxRows", 1);
      const okPage = checkInt(backfill.pageSize, "契约 shared.search.backfill.pageSize", 1);
      if (okRows && okPage && backfill.pageSize > backfill.maxRows) {
        problems.push("契约 shared.search.backfill.pageSize 不得大于 maxRows");
      }
      checkInt(backfill.maxPages, "契约 shared.search.backfill.maxPages", 1);
      checkInt(backfill.zeroStreak, "契约 shared.search.backfill.zeroStreak", 1);
      checkInt(backfill.debounceMs, "契约 shared.search.backfill.debounceMs", 0);
    }
  }
  const workspace = section("workspace");
  if (workspace) {
    const days = workspace.tierDays;
    const okDays =
      Array.isArray(days) &&
      days.length === 2 &&
      days.every((d) => Number.isInteger(d) && d >= 1) &&
      days[0] < days[1];
    if (!okDays) {
      problems.push(`契约 shared.workspace.tierDays 必须是两个递增正整数（如 [7,30]），实际 ${JSON.stringify(days)}`);
    }
  }
  const sessionSearch = section("sessionSearch");
  if (sessionSearch) {
    const { scopes } = sessionSearch;
    if (!Array.isArray(scopes) || !scopes.length || new Set(scopes).size !== scopes.length ||
        !scopes.every((s) => typeof s === "string" && /^[a-z]+$/.test(s))) {
      problems.push("契约 shared.sessionSearch.scopes 必须是非空、无重复的小写 token 列表");
    }
    for (const key of [
      ["minQuery", 1],
      ["maxQuery", 1],
      ["limit", 1],
      ["limitMax", 1],
      ["snippetRadius", 0],
      ["snippetMax", 1],
      ["maxSnippets", 1],
      ["maxFilesPerRequest", 1],
      ["maxBytesPerRequest", 1],
      ["maxFileBytes", 1],
      ["ratePerMinute", 1],
      ["schemaVersion", 1],
    ]) {
      checkInt(sessionSearch[key[0]], `契约 shared.sessionSearch.${key[0]}`, key[1]);
    }
    if (sessionSearch.maxQuery < sessionSearch.minQuery) {
      problems.push("契约 shared.sessionSearch.maxQuery 不得小于 minQuery");
    }
    if (sessionSearch.limitMax < sessionSearch.limit) {
      problems.push("契约 shared.sessionSearch.limitMax 不得小于 limit");
    }
    if (sessionSearch.maxBytesPerRequest > sessionSearch.maxFileBytes * 1024) {
      problems.push("契约 shared.sessionSearch.maxBytesPerRequest 明显越界（与 maxFileBytes 不同量级）");
    }
  }
  return problems;
}

/** 字段项归一化：缺省 `required=true` / `nullable=false`；键序固定 name → type → required → nullable → items → fields。 */
export function normalizeField(field) {
  const out = {
    name: field.name,
    type: field.type,
    required: field.required !== false,
    nullable: field.nullable === true,
  };
  if (field.items !== undefined) out.items = normalizeItem(field.items);
  if (field.fields !== undefined) out.fields = field.fields.map(normalizeField);
  return out;
}

/** 数组项归一化：键序 type → nullable → items → fields（数组项没有 name/required）。 */
export function normalizeItem(item) {
  const out = { type: item.type, nullable: item.nullable === true };
  if (item.items !== undefined) out.items = normalizeItem(item.items);
  if (item.fields !== undefined) out.fields = item.fields.map(normalizeField);
  return out;
}

/** 字段表归一化（保留契约顺序）。 */
export function normalizeFields(fields) {
  return (fields ?? []).map(normalizeField);
}

/**
 * 归一化的 schema 条目（生成物与门比对的唯一形状）：
 *   events:     [[type, fields[]], ...]（只收声明了 fields 的事件，契约顺序）
 *   endpoints:  [[id, {request, response}], ...]（只收声明了 request/response 的端点，契约顺序）
 */
export function schemaEntries(doc) {
  const events = (Array.isArray(doc?.events) ? doc.events : [])
    .filter((e) => isPlainObject(e) && e.fields !== undefined)
    .map((e) => [e.type, normalizeFields(e.fields)]);
  const endpoints = (Array.isArray(doc?.endpoints) ? doc.endpoints : [])
    .filter((e) => isPlainObject(e) && (e.request !== undefined || e.response !== undefined))
    .map((e) => [
      e.id,
      { request: normalizeFields(e.request?.fields), response: normalizeFields(e.response?.fields) },
    ]);
  return { events, endpoints };
}

/** 前序元组表（先自身，再 items 子树，再 fields 子树）；数组项节点记 name=`""`、required=true。 */
export function flattenFields(fields) {
  const out = [];
  const visitItem = (item) => {
    const n = normalizeItem(item);
    out.push(["", n.type, true, n.nullable]);
    if (n.items) visitItem(n.items);
    if (n.fields) for (const child of n.fields) visitField(child);
  };
  const visitField = (field) => {
    const n = normalizeField(field);
    out.push([n.name, n.type, n.required, n.nullable]);
    if (n.items) visitItem(n.items);
    if (n.fields) for (const child of n.fields) visitField(child);
  };
  for (const f of fields ?? []) visitField(f);
  return out;
}

function validateItem(item, at, problems) {
  if (!isPlainObject(item)) {
    problems.push(`${at} 不是对象（数组项描述）`);
    return;
  }
  for (const k of Object.keys(item)) if (!ITEM_KEYS.has(k)) problems.push(`${at} 有未知键 ${k}`);
  if (!FIELD_TYPES.includes(item.type)) {
    problems.push(`${at} type 非法：${JSON.stringify(item.type)}（允许 ${FIELD_TYPES.join("/")}）`);
  }
  if (item.nullable !== undefined && typeof item.nullable !== "boolean") {
    problems.push(`${at} nullable 必须是布尔`);
  }
  if (item.items !== undefined) {
    if (item.type !== "array") problems.push(`${at} 只有 array 才能有 items`);
    else validateItem(item.items, `${at}.items`, problems);
  }
  if (item.fields !== undefined) {
    if (item.type !== "object") problems.push(`${at} 只有 object 才能有 fields`);
    else validateFieldList(item.fields, `${at}.fields`, problems);
  }
}

function validateFieldList(fields, where, problems) {
  if (!Array.isArray(fields) || fields.length === 0) {
    problems.push(`${where} 必须是非空数组`);
    return;
  }
  const seen = new Set();
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    const at = `${where}[${i}]`;
    if (!isPlainObject(field)) {
      problems.push(`${at} 不是对象`);
      continue;
    }
    for (const k of Object.keys(field)) if (!FIELD_KEYS.has(k)) problems.push(`${at} 有未知键 ${k}`);
    if (typeof field.name !== "string" || !FIELD_NAME_RE.test(field.name)) {
      problems.push(`${at} 字段名非法：${JSON.stringify(field.name)}`);
    } else if (seen.has(field.name)) {
      problems.push(`${where} 字段名重复：${field.name}`);
    } else {
      seen.add(field.name);
    }
    if (!FIELD_TYPES.includes(field.type)) {
      problems.push(`${at} type 非法：${JSON.stringify(field.type)}（允许 ${FIELD_TYPES.join("/")}）`);
    }
    for (const flag of ["required", "nullable"]) {
      if (field[flag] !== undefined && typeof field[flag] !== "boolean") {
        problems.push(`${at} ${flag} 必须是布尔：${JSON.stringify(field[flag])}`);
      }
    }
    if (field.items !== undefined) {
      if (field.type !== "array") problems.push(`${at} 只有 array 才能有 items`);
      else validateItem(field.items, `${at}.items`, problems);
    }
    if (field.fields !== undefined) {
      if (field.type !== "object") problems.push(`${at} 只有 object 才能有 fields`);
      else validateFieldList(field.fields, `${at}.fields`, problems);
    }
  }
}

/**
 * 契约字段 schema 结构自检（空数组=合法）：
 *   - 事件：clients 非空的事件必须有 `fields`；`fields` 结构合法且含 `type:string`（required、非 nullable）；
 *   - 端点：`request`/`response` 只允许 `{fields}`，结构合法；
 *   - REQUIRED_ENDPOINT_SCHEMA 里的端点必须按声明方向带 `fields`。
 */
export function validateContractSchema(doc) {
  const problems = [];
  if (!isPlainObject(doc)) return ["契约顶层不是对象"];
  problems.push(...validateSharedConstants(doc));
  for (const ev of Array.isArray(doc.events) ? doc.events : []) {
    if (!isPlainObject(ev)) continue;
    const type = ev.type ?? "?";
    if (ev.fields === undefined) {
      if (Array.isArray(ev.clients) && ev.clients.length > 0) {
        problems.push(`事件 ${type} 缺 fields（clients 非空的事件必须声明字段 schema）`);
      }
      continue;
    }
    validateFieldList(ev.fields, `事件 ${type}.fields`, problems);
    if (Array.isArray(ev.fields)) {
      const typeField = ev.fields.find((f) => isPlainObject(f) && f.name === "type");
      if (!typeField || typeField.type !== "string") {
        problems.push(`事件 ${type}.fields 缺 type:string 字段（data.type 判别字段）`);
      } else if (typeField.required === false || typeField.nullable === true) {
        problems.push(`事件 ${type}.fields 的 type 字段必须 required 且非 nullable`);
      }
    }
  }
  // 通用错误封装（client-audit 04 E8）：顶层 `errorEnvelope` 的字段面与重试语义（可选：缺省由 check-protocol 判 FAIL；
  // 有则结构必须合法，字段类型口径与 events/endpoints 的 fields 同源）。
  if (doc.errorEnvelope !== undefined) {
    const ee = doc.errorEnvelope;
    if (!isPlainObject(ee)) {
      problems.push("契约 errorEnvelope 不是对象");
    } else {
      for (const k of Object.keys(ee)) if (!["wrapper", "fields", "retry"].includes(k)) problems.push(`契约 errorEnvelope 有未知键 ${k}`);
      if (ee.wrapper !== "error") problems.push(`契约 errorEnvelope.wrapper 必须是 "error"：${JSON.stringify(ee.wrapper)}`);
      if (!Array.isArray(ee.fields) || ee.fields.length === 0) {
        problems.push("契约 errorEnvelope.fields 必须是非空数组");
      } else {
        validateFieldList(ee.fields, "契约 errorEnvelope.fields", problems);
      }
      if (ee.retry !== undefined) {
        if (!isPlainObject(ee.retry)) problems.push("契约 errorEnvelope.retry 不是对象");
        else {
          for (const k of Object.keys(ee.retry)) {
            if (!["retryableField", "retryAfterField", "retryableStatuses", "defaultRetryAfterMs", "header"].includes(k)) {
              problems.push(`契约 errorEnvelope.retry 有未知键 ${k}`);
            }
          }
          if (typeof ee.retry.defaultRetryAfterMs !== "number" || !(ee.retry.defaultRetryAfterMs > 0)) {
            problems.push("契约 errorEnvelope.retry.defaultRetryAfterMs 必须是正数");
          }
          if (typeof ee.retry.header !== "string" || !ee.retry.header) problems.push("契约 errorEnvelope.retry.header 必须是非空字符串");
        }
      }
    }
  }
  const endpointById = new Map(
    (Array.isArray(doc.endpoints) ? doc.endpoints : []).filter(isPlainObject).map((e) => [e.id, e]),
  );
  for (const ep of endpointById.values()) {
    for (const dir of ["request", "response"]) {
      const shape = ep[dir];
      if (shape === undefined) continue;
      if (!isPlainObject(shape)) {
        problems.push(`端点 ${ep.id} 的 ${dir} 不是对象`);
        continue;
      }
      for (const k of Object.keys(shape)) if (k !== "fields") problems.push(`端点 ${ep.id}.${dir} 有未知键 ${k}`);
      validateFieldList(shape.fields, `端点 ${ep.id}.${dir}.fields`, problems);
    }
  }
  for (const req of REQUIRED_ENDPOINT_SCHEMA) {
    const ep = endpointById.get(req.id);
    if (!ep) {
      problems.push(`REQUIRED_ENDPOINT_SCHEMA 的端点不存在：${req.id}`);
      continue;
    }
    for (const dir of ["request", "response"]) {
      if (req[dir] && ep[dir]?.fields === undefined) {
        problems.push(`端点 ${req.id} 缺 ${dir}.fields（${req.why}）`);
      }
    }
  }
  return problems;
}

/** 值类型判别（null 由调用方先按 nullable 判掉）。 */
function valueMatchesType(type, value) {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "object":
      return isPlainObject(value);
    case "array":
      return Array.isArray(value);
    case "any":
      return true;
    default:
      return false;
  }
}

function validateShape(fields, value, where, problems) {
  const declared = new Set();
  for (const raw of fields ?? []) {
    const f = normalizeField(raw);
    declared.add(f.name);
    const at = `${where}.${f.name}`;
    if (!Object.prototype.hasOwnProperty.call(value, f.name)) {
      if (f.required) problems.push(`${at} 缺必填字段（契约 required=true）`);
      continue;
    }
    const v = value[f.name];
    if (v === null) {
      if (!f.nullable) problems.push(`${at} 为 null 但契约 nullable=false`);
      continue;
    }
    validateValue(f, v, at, problems);
  }
  for (const k of Object.keys(value)) {
    if (!declared.has(k)) problems.push(`${where}.${k} 契约未声明（字段 schema 缺该字段）`);
  }
}

function validateItemValue(item, value, at, problems) {
  const n = normalizeItem(item);
  if (value === null) {
    if (!n.nullable) problems.push(`${at} 为 null 但契约 nullable=false`);
    return;
  }
  if (!valueMatchesType(n.type, value)) {
    problems.push(`${at} 类型不符：契约 ${n.type}，样本 ${Array.isArray(value) ? "array" : value === null ? "null" : typeof value}`);
    return;
  }
  if (n.type === "object" && n.fields) validateShape(n.fields, value, at, problems);
  if (n.type === "array" && n.items) {
    for (let i = 0; i < value.length; i++) validateItemValue(n.items, value[i], `${at}[${i}]`, problems);
  }
}

function validateValue(f, value, at, problems) {
  if (!valueMatchesType(f.type, value)) {
    problems.push(
      `${at} 类型不符：契约 ${f.type}，样本 ${Array.isArray(value) ? "array" : value === null ? "null" : typeof value}`,
    );
    return;
  }
  if (f.type === "object" && f.fields) validateShape(f.fields, value, at, problems);
  if (f.type === "array" && f.items) {
    for (let i = 0; i < value.length; i++) validateItemValue(f.items, value[i], `${at}[${i}]`, problems);
  }
}

/**
 * 负载样本 ↔ 字段 schema 对照（空数组=合规）：
 *   - 必填字段缺席 / 类型不符 / null 违反 nullable / 样本出现契约未声明的键 = 问题；
 *   - `required:false` 的字段缺席不算问题；开放对象（无 `fields`）与无 `items` 的数组不核元素。
 */
export function validatePayloadAgainstFields(fields, value, where) {
  const problems = [];
  if (!isPlainObject(value)) {
    problems.push(`${where} 不是对象`);
    return problems;
  }
  validateShape(fields, value, where, problems);
  return problems;
}
