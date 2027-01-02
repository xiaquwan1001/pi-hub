#!/usr/bin/env node
/**
 * `@pi-hub/protocol` 形状自证（零依赖，退出码 0=全绿 / 1=有红）。
 *
 * 跑什么：
 *   a) 真契约 `validate()` 必绿，且 id/type/code 唯一、枚举合法；
 *   b) `endpointPath()` 正常路径 / 缺占位参数 / 多余参数 / 未知 id；
 *   c) 5 类坏样本（重复 id / 非法 auth / 未声明 client / 缺占位参数 / protocolVersion 非整数）
 *      ——都对 `structuredClone(contract)` 改一处再跑 `validate()`，必须红；
 *   d) `protocol/fixtures.test.mjs` 的退出码（夹具对契约覆盖 100% + 帧归属 + 错误码样本）；
 *   e) 字段 schema（dispatch-r14 P-SCHEMA）：真契约结构合法、40 条事件全有 fields、X13 字段面端点
 *      有 request/response；坏样本（删 events[].fields / 非法 type / 字段名重复 / 删端点 response）必红。
 *   f) 端点字段 schema 二期（dispatch-r15 P-PROTO）：客户端高频 17 条端点的 request/response 字段面、
 *      新生稳定错误码（只增）；坏样本（删生端点 response / 给文件下载端点编 response）必红。
 *
 * `--selftest` 只是别名（PLAN 的 R 门会这么调），本脚本本来就含坏样本，无额外分支。
 * 用法：node protocol/test.mjs [--selftest]
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { contract, endpoints, endpointsByClient, endpoint, endpointPath, events, eventTypes, errors, errorCodes, validate, ENDPOINTS_BY_ID, PROTOCOL_VERSION } from "./index.mjs";
import { validateContractSchema, validateSharedConstants } from "./bin/schema.mjs";

let bad = 0;
const ok = (name, cond, detail = "") => {
  if (!cond) bad++;
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${!cond && detail ? ` —— ${detail}` : ""}`);
};
const throwsRange = (fn) => {
  try {
    fn();
    return null;
  } catch (err) {
    return err instanceof RangeError ? err.message : `不是 RangeError：${err?.name}`;
  }
};

// ---------- a) 真契约 ----------
const real = validate();
ok("真契约 validate() ok", real.ok, JSON.stringify(real.fail));
ok("真契约 validate() 无 fail 条目", real.fail.length === 0, JSON.stringify(real.fail));

const ids = endpoints().map((e) => e.id);
ok("端点 id 唯一", new Set(ids).size === ids.length);
ok("端点 id 全部非空字符串", ids.every((id) => typeof id === "string" && id.length > 0));
ok("端点表非空且计数与契约一致", endpoints().length === contract.endpoints.length && endpoints().length > 0);

const types = eventTypes();
ok("事件 type 唯一", new Set(types).size === types.length);
ok("事件 id 唯一", new Set(events().map((e) => e.id)).size === events().length);

const codes = errorCodes();
ok("错误码 code 唯一", new Set(codes).size === codes.length);
ok("errorCodes() 与契约一致", codes.length === contract.errors.length && codes.length > 0);

const AUTH = ["none", "primary", "device", "web-cookie", "local"];
const SCOPES = ["session", "global", "both"];
const STATUS = ["stable", "legacy", "internal"];
const CLIENTS = ["web", "android", "cli", "admin"];
ok("auth 全部落在允许集合", endpoints().every((e) => AUTH.includes(e.auth)));
ok("端点 operator/sessionToken 全部是布尔", endpoints().every((e) => typeof e.operator === "boolean" && typeof e.sessionToken === "boolean"));
ok("事件 scope 全部落在允许集合", events().every((e) => SCOPES.includes(e.scope)));
ok("端点 status 全部落在允许集合", endpoints().every((e) => STATUS.includes(e.status)));
ok("事件/错误码 status 全部落在允许集合", [...events(), ...errors()].every((e) => ["stable", "legacy"].includes(e.status)));
ok("clients 全部落在允许集合", [...endpoints(), ...events()].every((e) => (e.clients ?? []).every((c) => CLIENTS.includes(c))));

ok("PROTOCOL_VERSION 是正整数且与契约一致", Number.isInteger(PROTOCOL_VERSION) && PROTOCOL_VERSION === contract.protocolVersion);
ok("contract 深冻结（改顶层/嵌套都无效）", Object.isFrozen(contract) && Object.isFrozen(contract.endpoints) && Object.isFrozen(contract.endpoints[0]) && Object.isFrozen(contract.endpoints[0].clients));
ok("ENDPOINTS_BY_ID 是冻结 Map 且覆盖全部端点", ENDPOINTS_BY_ID instanceof Map && Object.isFrozen(ENDPOINTS_BY_ID) && ENDPOINTS_BY_ID.size === endpoints().length);
ok(
  "ENDPOINTS_BY_ID 是只读视图（set/delete/clear 必抛且 size 不变）",
  (() => {
    const before = ENDPOINTS_BY_ID.size;
    const throwers = [
      () => ENDPOINTS_BY_ID.set("hack", {}),
      () => ENDPOINTS_BY_ID.delete([...ENDPOINTS_BY_ID.keys()][0]),
      () => ENDPOINTS_BY_ID.clear(),
    ];
    const allThrow = throwers.every((fn) => {
      try {
        fn();
        return false;
      } catch (err) {
        return err instanceof TypeError;
      }
    });
    return allThrow && ENDPOINTS_BY_ID.size === before && ENDPOINTS_BY_ID.get("hack") === undefined;
  })(),
);

const web = endpointsByClient("web");
ok("endpointsByClient(web) 非空且都标了 web", web.length > 0 && web.every((e) => e.clients.includes("web")));
ok("endpointsByClient(不存在的端) 为空", endpointsByClient("ios").length === 0);
ok("endpoint() 命中 / 未命中", endpoint("health")?.path === "/v1/health" && endpoint("no-such-id") === undefined);

// ---------- b) endpointPath ----------
ok("endpointPath 无占位符", endpointPath("health") === "/v1/health");
ok("endpointPath 填占位符", endpointPath("session-model", { id: "abc" }) === "/v1/sessions/abc/model");
ok("endpointPath 多占位符", endpointPath("session-ui-answer", { id: "s1", uiId: "u9" }) === "/v1/sessions/s1/ui/u9", endpointPath("session-ui-answer", { id: "s1", uiId: "u9" }));
ok("endpointPath 值做 URI 编码", endpointPath("session-detail", { id: "a b" }) === "/v1/sessions/a%20b");

const missMsg = throwsRange(() => endpointPath("session-model", {}));
ok("endpointPath 缺占位参数 → RangeError 且点名缺哪个", typeof missMsg === "string" && missMsg.includes("id"), String(missMsg));
ok("endpointPath 占位参数为空串也算缺", throwsRange(() => endpointPath("session-model", { id: "" })) !== null);
const extraMsg = throwsRange(() => endpointPath("session-model", { id: "abc", nope: 1 }));
ok("endpointPath 多余参数 → RangeError 且点名多余键", typeof extraMsg === "string" && extraMsg.includes("nope"), String(extraMsg));
const unknownMsg = throwsRange(() => endpointPath("no-such-id", { id: "x" }));
ok("endpointPath 未知 id → RangeError 带 id", typeof unknownMsg === "string" && unknownMsg.includes("no-such-id"), String(unknownMsg));

// ---------- c) 5 类坏样本必红（改 clone，不动真契约） ----------
const sample = (mutate) => {
  const doc = structuredClone(contract);
  mutate(doc);
  return validate(doc);
};
const mustFail = (name, res, needle) => {
  const hit = !res.ok && res.fail.some((f) => f.includes(needle));
  ok(`坏样本：${name} → validate() 红`, hit, JSON.stringify(res.fail));
};

mustFail(
  "重复端点 id",
  sample((d) => {
    d.endpoints[1].id = d.endpoints[0].id;
  }),
  "重复",
);
mustFail(
  "非法 auth",
  sample((d) => {
    d.endpoints[0].auth = "token";
  }),
  "auth",
);
mustFail(
  "未声明的 client",
  sample((d) => {
    d.endpoints[0].clients = [...d.endpoints[0].clients, "ios"];
  }),
  "未定义的客户端",
);
mustFail(
  "缺占位参数（path 丢了 :id 留下空段）",
  sample((d) => {
    const i = d.endpoints.findIndex((e) => e.path === "/v1/sessions/:id/model");
    d.endpoints[i].path = "/v1/sessions//model";
  }),
  "path",
);
mustFail(
  "protocolVersion 非整数",
  sample((d) => {
    d.protocolVersion = 1.5;
  }),
  "protocolVersion",
);
mustFail(
  "事件 scope 非法",
  sample((d) => {
    d.events[0].scope = "stream";
  }),
  "scope",
);
mustFail(
  "端点 operator 非布尔",
  sample((d) => {
    d.endpoints[0].operator = "yes";
  }),
  "operator",
);
mustFail(
  "端点 sessionToken 缺失",
  sample((d) => {
    delete d.endpoints[0].sessionToken;
  }),
  "sessionToken",
);

// 真契约没被坏样本污染
ok("坏样本跑完真契约仍绿", validate().ok);

// ---------- e) 字段 schema（dispatch-r14 P-SCHEMA） ----------
const schemaProblems = validateContractSchema(contract);
ok("真契约字段 schema 合法（validateContractSchema）", schemaProblems.length === 0, schemaProblems.slice(0, 5).join("；"));
ok(
  "全部 40 条事件都声明了 fields 且含 type:string",
  events().length === 40 &&
    events().every((e) => Array.isArray(e.fields) && e.fields[0]?.name === "type" && e.fields[0]?.type === "string"),
  `声明 fields 的事件 ${events().filter((e) => Array.isArray(e.fields)).length}/${events().length}`,
);
ok(
  "X13 字段面端点都有 request/response 字段 schema",
  ["sessions-list", "workspaces", "workspaces-inactive", "session-inactive"].every((id) => {
    const ep = endpoint(id);
    if (id === "sessions-list" || id === "workspaces") return Array.isArray(ep?.response?.fields);
    return Array.isArray(ep?.request?.fields) && Array.isArray(ep?.response?.fields);
  }),
);
const schemaBad = (mutate) => {
  const doc = structuredClone(contract);
  mutate(doc);
  return validateContractSchema(doc);
};
ok(
  "坏样本：删掉 clients 非空事件的 fields → schema 校验红",
  schemaBad((d) => {
    delete d.events.find((e) => e.type === "text_delta").fields;
  }).some((p) => p.includes("事件 text_delta 缺 fields")),
);
ok(
  "坏样本：字段 type 非法 → schema 校验红",
  schemaBad((d) => {
    d.events.find((e) => e.type === "text_delta").fields[1].type = "strng";
  }).some((p) => p.includes("type 非法")),
);
ok(
  "坏样本：字段名重复 → schema 校验红",
  schemaBad((d) => {
    const f = d.events.find((e) => e.type === "text_delta").fields;
    f.push({ ...f[1] });
  }).some((p) => p.includes("字段名重复")),
);
ok(
  "坏样本：删掉 session-inactive.response → schema 校验红",
  schemaBad((d) => {
    delete d.endpoints.find((e) => e.id === "session-inactive").response;
  }).some((p) => p.includes("缺 response.fields")),
);
ok("坏样本跑完真契约 schema 仍绿", validateContractSchema(contract).length === 0);

// ---------- f) 端点字段 schema 二期（dispatch-r15 P-PROTO） ----------
const CLIENT_HIGH_FREQ = [
  ["health", false, true],
  ["settings-get", false, true],
  ["settings-set", true, true],
  ["models", false, true],
  ["commands", false, true],
  ["subagents", true, true],
  ["subagent-steer", true, true],
  ["session-detail", false, true],
  ["session-history", true, true],
  ["session-entries", true, true],
  ["session-prompt", true, true],
  ["session-abort", false, true],
  ["session-name", true, true],
  ["session-model", true, true],
  ["session-compact", false, true],
  ["files", true, false],
  ["workspace", true, true],
];
ok(
  "客户端高频 17 条端点都有声明的 request/response 字段面",
  CLIENT_HIGH_FREQ.every(([id, wantReq, wantResp]) => {
    const ep = endpoint(id);
    const hasReq = Array.isArray(ep?.request?.fields) && ep.request.fields.length > 0;
    const hasResp = Array.isArray(ep?.response?.fields) && ep.response.fields.length > 0;
    return hasReq === wantReq && hasResp === wantResp;
  }),
  `缺字段面的：${CLIENT_HIGH_FREQ.filter(([id, wantReq, wantResp]) => {
    const ep = endpoint(id);
    const hasReq = Array.isArray(ep?.request?.fields) && ep.request.fields.length > 0;
    const hasResp = Array.isArray(ep?.response?.fields) && ep.response.fields.length > 0;
    return hasReq !== wantReq || hasResp !== wantResp;
  })
    .map(([id]) => id)
    .join(", ")}`,
);
ok(
  "请求/响应字段面方向已建模（subagent-steer.request.text、session-detail.response.lineage、health.response.tls）",
  endpoint("subagent-steer")?.request?.fields?.some((f) => f.name === "text" && f.type === "string") === true &&
    endpoint("session-detail")?.response?.fields?.some((f) => f.name === "lineage" && Array.isArray(f.fields) && f.fields.length > 0) ===
      true &&
    endpoint("health")?.response?.fields?.some((f) => f.name === "tls" && Array.isArray(f.fields) && f.fields.length > 0) ===
      true,
);
ok(
  "dispatch-r15 新增稳定错误码在契约 errors[] 里",
  [
    "body_too_large",
    "commands_unavailable",
    "empty_body",
    "entries_failed",
    "export_path_invalid",
    "fork_failed",
    "invalid_enabled",
    "invalid_json",
    "invalid_level",
    "invalid_model",
    "invalid_session_name",
    "invalid_ui_answer",
    "models_unavailable",
  ].every((code) => errorCodes().includes(code)),
);
ok(
  "坏样本：删掉客户端高频端点的 response.fields → schema 校验红",
  schemaBad((d) => {
    delete d.endpoints.find((e) => e.id === "health").response;
  }).some((p) => p.includes("端点 health 缺 response.fields")),
);
ok(
  "坏样本：删掉 files.request（文件下载只有查询参数面）→ schema 校验红",
  schemaBad((d) => {
    delete d.endpoints.find((e) => e.id === "files").request;
  }).some((p) => p.includes("端点 files 缺 request.fields")),
);
ok(
  "文件下载端点的响应是二进制流：契约故意不声明 files.response（写错成 JSON 就不在字段面口径里）",
  endpoint("files")?.response === undefined,
);
// ---------- g) client-audit 04 E1：高流量端点字段面补全 ----------
const AUDIT_E1_ENDPOINTS = [
  "session-state",
  "session-stats",
  "sessions-create",
  "admin-status",
  "session-queue-get",
  "session-queue-move",
  "session-queue-remove",
  "session-queue-update",
  "devices-list",
  "thinking-defaults",
  "files-list",
  "session-export",
  "session-fork",
];
ok(
  "client-audit 04 E1 的 13 条高流量端点都有 response.fields",
  AUDIT_E1_ENDPOINTS.every((id) => Array.isArray(endpoint(id)?.response?.fields) && endpoint(id).response.fields.length > 0),
  `缺字段面的：${AUDIT_E1_ENDPOINTS.filter((id) => !Array.isArray(endpoint(id)?.response?.fields)).join(", ")}`,
);
ok(
  "已漂移字段进入 schema：sessions-list 行有 cwdExists 布尔、workspaces 行有 exists 布尔",
  endpoint("sessions-list")?.response?.fields
    ?.find((f) => f.name === "sessions")
    ?.items?.fields?.some((f) => f.name === "cwdExists" && f.type === "boolean") === true &&
    endpoint("workspaces")?.response?.fields
      ?.find((f) => f.name === "workspaces")
      ?.items?.fields?.some((f) => f.name === "exists" && f.type === "boolean") === true,
);
ok(
  "pair-status 的 clients 只剩 cli（android 不用 legacy 三端配对）",
  JSON.stringify(endpoint("pair-status")?.clients) === JSON.stringify(["cli"]),
);
ok(
  "坏样本：删掉 client-audit 04 E1 端点的 response.fields → schema 校验红",
  schemaBad((d) => {
    delete d.endpoints.find((e) => e.id === "session-state").response;
  }).some((p) => p.includes("端点 session-state 缺 response.fields")),
);
// ---------- g2) client-audit 04 E1 二期：剩余高价值端点字段面补全 ----------
const AUDIT_E1_PHASE2 = [
  ["session-command", true, true],
  ["session-lease", false, true],
  ["session-marks", false, true],
  ["session-thinking-get", false, true],
  ["session-thinking-set", true, true],
  ["plugins", false, true],
  ["plugins-search", true, true],
  ["plugins-install", true, true],
  ["plugins-remove", true, true],
  ["extensions", false, true],
  ["reach", false, true],
  ["update-check", true, true],
  ["pi-model-config-get", false, true],
  ["pi-model-config-gateway-put", true, true],
  ["devices-revoke", false, true],
  ["ops-boot-list-get", false, true],
  ["ops-boot-list-put", true, true],
  ["workspaces-boot-inbox-get", true, true],
  ["workspaces-boot-inbox-put", true, true],
  ["usage", true, true],
];
ok(
  "client-audit 04 E1 二期 20 条高价值端点都有声明的 request/response 字段面",
  AUDIT_E1_PHASE2.every(([id, wantReq, wantResp]) => {
    const ep = endpoint(id);
    const hasReq = Array.isArray(ep?.request?.fields) && ep.request.fields.length > 0;
    const hasResp = Array.isArray(ep?.response?.fields) && ep.response.fields.length > 0;
    return hasReq === wantReq && hasResp === wantResp;
  }),
  `缺/方向不符：${AUDIT_E1_PHASE2.filter(([id, wantReq, wantResp]) => {
    const ep = endpoint(id);
    const hasReq = Array.isArray(ep?.request?.fields) && ep.request.fields.length > 0;
    const hasResp = Array.isArray(ep?.response?.fields) && ep.response.fields.length > 0;
    return hasReq !== wantReq || hasResp !== wantResp;
  })
    .map(([id]) => id)
    .join(", ")}`,
);
ok(
  "新会话覆盖字段为可选、可清除，写入限 operator；建会话另支持可选 thinkingLevel",
  endpoint("thinking-defaults-set")?.operator === true && endpoint("thinking-defaults-set")?.sessionToken === false &&
    ["defaultModel", "defaultThinkingLevel"].every((name) =>
      [endpoint("thinking-defaults")?.response, endpoint("thinking-defaults-set")?.request].every((shape) =>
        shape?.fields?.some((f) => f.name === name && f.type === "string" && f.required === false && f.nullable === true)) &&
      endpoint("thinking-defaults-set")?.response?.fields?.some((f) => f.name === name && f.type === "string" && f.nullable === true)) &&
    endpoint("sessions-create")?.request?.fields?.some((f) => f.name === "thinkingLevel" && f.type === "string" && f.required === false),
);
ok(
  "字段面补全后 59/95 端点有 schema（HU-1 增 admin-update/admin-update-state 字段面）",
  contract.endpoints.filter((e) => Array.isArray(e.request?.fields) || Array.isArray(e.response?.fields)).length === 59,
);
ok(
  "坏样本：删掉 E1 二期端点的 response.fields（extensions）→ schema 校验红",
  schemaBad((d) => {
    delete d.endpoints.find((e) => e.id === "extensions").response;
  }).some((p) => p.includes("端点 extensions 缺 response.fields")),
);
ok(
  "session-fork 请求面（entryId/userIndex/clone）进 schema",
  ["entryId", "userIndex", "clone"].every((n) => endpoint("session-fork")?.request?.fields?.some((f) => f.name === n) === true),
);
ok("坏样本跑完真契约 schema 仍绿（dispatch-r15）", validateContractSchema(contract).length === 0);

// ---------- h) client-audit 04 E4/E5/E7/E8/E9：能力协商 / 错误封装 / 幂等键 / 全局流游标 ----------
const healthCaps = endpoint("health")?.response?.fields?.find((f) => f.name === "capabilities");
ok(
  "health.response.fields 声明 capabilities: string[]",
  healthCaps?.type === "array" && healthCaps.items?.type === "string",
  JSON.stringify(healthCaps ?? null),
);
ok(
  "connection.negotiation：capabilitiesField=capabilities + 非空能力清单",
  contract.connection?.negotiation?.capabilitiesField === "capabilities" &&
    Array.isArray(contract.connection?.negotiation?.capabilities) &&
    contract.connection.negotiation.capabilities.length > 0 &&
    contract.connection.negotiation.capabilities.every((c) => typeof c === "string" && c.length > 0),
  JSON.stringify(contract.connection?.negotiation ?? null),
);
ok(
  "connection.stream.resume.header = last-event-id（E5）",
  contract.connection?.stream?.resume?.header === "last-event-id",
  JSON.stringify(contract.connection?.stream?.resume ?? null),
);
const globalStream = contract.connection?.globalStream ?? {};
const liveEvent = events().find((e) => e.type === "live");
ok(
  "connection.globalStream：endpointId=global-events / replay=false / seq=false / cursorField 在 live 字段里（E4）",
  globalStream.endpointId === "global-events" &&
    globalStream.replay === false &&
    globalStream.seq === false &&
    typeof globalStream.cursorField === "string" &&
    liveEvent?.fields?.some((f) => f.name === globalStream.cursorField) === true,
  JSON.stringify(globalStream),
);
ok(
  "顶层 errorEnvelope 声明 error:{code,message,hint?,data?,retryable?,retryAfterMs?}（E8）",
  contract.errorEnvelope?.wrapper === "error" &&
    ["code", "message", "hint", "data", "retryable", "retryAfterMs"].every((n) =>
      contract.errorEnvelope.fields?.some((f) => f.name === n),
    ),
  JSON.stringify(contract.errorEnvelope ?? null),
);
ok(
  "errorEnvelope.retry：429/5xx 可重试 + 默认 5000ms + retry-after 头",
  contract.errorEnvelope?.retry?.defaultRetryAfterMs === 5000 &&
    contract.errorEnvelope?.retry?.header === "retry-after" &&
    JSON.stringify(contract.errorEnvelope?.retry?.retryableStatuses) === JSON.stringify([429, "5xx"]),
  JSON.stringify(contract.errorEnvelope?.retry ?? null),
);
ok(
  "幂等键进契约：sessions-create.request.clientRequestId + session-prompt.request.clientMessageId（E9）",
  endpoint("sessions-create")?.request?.fields?.some((f) => f.name === "clientRequestId") === true &&
    endpoint("session-prompt")?.request?.fields?.some((f) => f.name === "clientMessageId") === true,
);
ok(
  "坏样本：errorEnvelope.wrapper 非法 → schema 校验红",
  schemaBad((d) => {
    d.errorEnvelope.wrapper = "err";
  }).some((p) => p.includes("errorEnvelope.wrapper")),
);
ok(
  "坏样本：删掉 sessions-create.request → schema 校验红",
  schemaBad((d) => {
    delete d.endpoints.find((e) => e.id === "sessions-create").request;
  }).some((p) => p.includes("端点 sessions-create 缺 request.fields")),
);
ok(
  "坏样本：errorEnvelope 不是对象 → validate() 红",
  (() => {
    const doc = structuredClone(contract);
    doc.errorEnvelope = "oops";
    return validate(doc).ok === false;
  })(),
);

// ---------- i) 跨端共享常量（client-audit 02 R2 §6 P0/P1）：顶层 shared 值域 + 正阴控 ----------
const shared = contract.shared;
ok(
  "contract.shared 冻结口径值（图片 1568/82、附件 5/4/32MiB、搜索补拉 5/400/2/100/250、工作区 7/30）",
  shared?.image?.maxEdge === 1568 &&
    shared?.image?.quality === 82 &&
    shared?.attachments?.max === 5 &&
    shared?.attachments?.maxImages === 4 &&
    shared?.attachments?.maxBytes === 32 * 1024 * 1024 &&
    shared?.search?.backfill?.maxPages === 5 &&
    shared?.search?.backfill?.maxRows === 400 &&
    shared?.search?.backfill?.zeroStreak === 2 &&
    shared?.search?.backfill?.pageSize === 100 &&
    shared?.search?.backfill?.debounceMs === 250 &&
    shared?.sessionSearch?.scopes?.join(",") === "title,text,id,thinking,tool" &&
    shared?.sessionSearch?.minQuery === 2 &&
    shared?.sessionSearch?.maxQuery === 200 &&
    shared?.sessionSearch?.limit === 20 &&
    shared?.sessionSearch?.limitMax === 50 &&
    shared?.sessionSearch?.snippetRadius === 40 &&
    shared?.sessionSearch?.snippetMax === 140 &&
    shared?.sessionSearch?.maxSnippets === 3 &&
    shared?.sessionSearch?.maxFilesPerRequest === 200 &&
    shared?.sessionSearch?.maxBytesPerRequest === 32 * 1024 * 1024 &&
    shared?.sessionSearch?.maxFileBytes === 64 * 1024 * 1024 &&
    shared?.sessionSearch?.ratePerMinute === 30 &&
    shared?.sessionSearch?.schemaVersion === 1 &&
    JSON.stringify(shared?.workspace?.tierDays) === JSON.stringify([7, 30]),
  JSON.stringify(shared ?? null),
);
ok("真契约 shared 值域校验（validateSharedConstants）绿", validateSharedConstants(contract).length === 0);
const sharedBad = (mutate) => {
  const doc = structuredClone(contract);
  mutate(doc);
  return validateSharedConstants(doc);
};
const mustSharedFail = (name, mutate, needle) => {
  const problems = sharedBad(mutate);
  ok(`坏样本 shared：${name} → 校验红`, problems.length > 0 && problems.some((p) => p.includes(needle)), problems.join("；"));
};
mustSharedFail("缺顶层 shared", (d) => { delete d.shared; }, "缺顶层 shared");
mustSharedFail("shared.image.maxEdge 越界", (d) => { d.shared.image.maxEdge = 0; }, "shared.image.maxEdge");
mustSharedFail("shared.image.quality 越界", (d) => { d.shared.image.quality = 101; }, "shared.image.quality");
mustSharedFail("shared.attachments.maxBytes 缺失", (d) => { delete d.shared.attachments.maxBytes; }, "shared.attachments.maxBytes");
mustSharedFail("shared.attachments.maxImages 大于 max", (d) => { d.shared.attachments.maxImages = 9; }, "maxImages 不得大于 max");
mustSharedFail("shared.search.backfill.debounceMs 负数", (d) => { d.shared.search.backfill.debounceMs = -1; }, "debounceMs");
mustSharedFail("shared.sessionSearch.scopes 重复", (d) => { d.shared.sessionSearch.scopes.push("id"); }, "shared.sessionSearch.scopes");
mustSharedFail("shared.sessionSearch.minQuery 越界", (d) => { d.shared.sessionSearch.minQuery = 0; }, "shared.sessionSearch.minQuery");
mustSharedFail("shared.sessionSearch.maxQuery 小于 minQuery", (d) => { d.shared.sessionSearch.maxQuery = 1; }, "maxQuery 不得小于 minQuery");
mustSharedFail("shared.sessionSearch.limitMax 小于 limit", (d) => { d.shared.sessionSearch.limitMax = 10; }, "limitMax 不得小于 limit");
mustSharedFail("shared.sessionSearch 缺键", (d) => { delete d.shared.sessionSearch.ratePerMinute; }, "shared.sessionSearch.ratePerMinute");
mustSharedFail("shared.workspace.tierDays 非递增", (d) => { d.shared.workspace.tierDays = [30, 7]; }, "tierDays");
mustSharedFail("shared 未知段", (d) => { d.shared.theme = { accent: "#fff" }; }, "未知段 theme");
mustSharedFail("shared.image 未知键", (d) => { d.shared.image.width = 1; }, "未知键 width");
ok(
  "validate() 也校验 shared：删 shared 顶层 → 红",
  (() => {
    const doc = structuredClone(contract);
    delete doc.shared;
    return validate(doc).fail.some((f) => f.includes("shared"));
  })(),
);
ok("坏样本跑完真契约 shared 仍绿", validateSharedConstants(contract).length === 0);
const genSelftestFile = fileURLToPath(new URL("./bin/gen.mjs", import.meta.url));
const genSelftest = spawnSync(process.execPath, [genSelftestFile, "--selftest"], { encoding: "utf8" });
ok(
  "bin/gen.mjs --selftest rc=0（篡改共享常量/生成物必红 + 缺常量 rc=2）",
  genSelftest.status === 0,
  `${genSelftest.stdout ?? ""}${genSelftest.stderr ?? ""}`.trim().split("\n").slice(-3).join(" | "),
);

// ---------- d) 夹具（decouple-r3 P）：覆盖 100% + 帧归属 + 错误码样本 ----------
const fixturesTest = fileURLToPath(new URL("./fixtures.test.mjs", import.meta.url));
const fx = spawnSync(process.execPath, [fixturesTest], { encoding: "utf8" });
const fxLines = `${fx.stdout ?? ""}${fx.stderr ?? ""}`.trim().split("\n");
const fxFails = fxLines.filter((l) => l.startsWith("FAIL"));
ok(
  "protocol/fixtures.test.mjs rc=0（夹具覆盖 + 帧归属 + 错误码样本）",
  fx.status === 0,
  (fxFails.length ? fxFails.slice(0, 5).join(" / ") : `rc=${fx.status} ${fx.stderr ?? ""}`).trim(),
);
const fxSummary = fxLines.find((l) => l.startsWith("fixtures.test.mjs："));
if (fxSummary) console.log(`     ${fxSummary}`);

console.log(`\nprotocol/test.mjs：${bad === 0 ? "OK" : `FAIL（${bad} 条）`}`);
process.exit(bad === 0 ? 0 : 1);
