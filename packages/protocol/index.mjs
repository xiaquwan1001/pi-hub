/**
 * `@pi-hub/protocol`：`packages/protocol/endpoints.json` 的零依赖消费入口。
 *
 * 契约只有一个真源——同目录的 `endpoints.json`（由 `scripts/check-protocol.mjs` 与服务端路由、
 * 文档表、web/android 消费四向对照钉死）。这里**不做快照**：加载时从磁盘读，契约改一处，
 * 任何 `import` 本包的第三方客户端自动跟到新表。
 *
 * 只用 `node:fs`，无依赖、无副作用（除读一次契约文件）。
 * 浏览器端不适用（浏览器读不到 `node:fs`）：见 README。
 */
import { readFileSync } from "node:fs";
import { validateSharedConstants } from "./bin/schema.mjs";

/** 契约文件位置：相对本模块，不依赖 cwd。 */
const CONTRACT_URL = new URL("./endpoints.json", import.meta.url);

function deepFreeze(value) {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

function loadContract() {
  let text;
  try {
    text = readFileSync(CONTRACT_URL, "utf8");
  } catch (err) {
    throw new Error(`[@pi-hub/protocol] 读不到契约文件 ${CONTRACT_URL.href}：${err.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`[@pi-hub/protocol] 契约文件不是合法 JSON ${CONTRACT_URL.href}：${err.message}`);
  }
}

/** 冻结的原始契约文档（`protocolVersion` / `generatedFrom` / `endpoints` / `events` / `errors`）。 */
export const contract = deepFreeze(loadContract());

/** 契约的协议版本号（`GET /v1/health` 回的 `protocolVersion` 同一个数）。 */
export const PROTOCOL_VERSION = contract.protocolVersion;

const ENDPOINTS = contract.endpoints;
const EVENTS = contract.events;
const ERRORS = contract.errors;

/** `id -> endpoint`。只读视图（见 [readOnlyMap]）；未知 id 用 `endpoint()` 查。 */
export const ENDPOINTS_BY_ID = Object.freeze(readOnlyMap(ENDPOINTS.map((e) => [e.id, e])));

/**
 * `Object.freeze(new Map(...))` 挡不住 `set`/`delete`/`clear`（方法在原型上，不受冻结影响）：
 * 同进程的第三方一写就改了别人的契约缓存。这里返回只读视图：读方法正常，三个写方法直接 `TypeError`。
 */
function readOnlyMap(entries) {
  const inner = new Map(entries);
  const deny = () => {
    throw new TypeError("ENDPOINTS_BY_ID 是只读视图");
  };
  return new Proxy(inner, {
    get(target, prop) {
      if (prop === "set" || prop === "delete" || prop === "clear") return deny;
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const AUTH_VALUES = Object.freeze(["none", "primary", "device", "web-cookie", "local"]);
const SCOPE_VALUES = Object.freeze(["session", "global", "both"]);
const STATUS_VALUES = Object.freeze(["stable", "legacy", "internal"]);
const CLIENT_VALUES = Object.freeze(["web", "android", "cli", "admin"]);
const METHOD_VALUES = Object.freeze(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
/** path 段：普通段或 `:name` 占位符；不许空段（空段 = 占位符被删掉的信号）。 */
const PATH_SHAPE = /^\/v1(?:\/(?:[A-Za-z0-9_.-]+|:[a-z][A-Za-z0-9_]*))*$/;

/** 全部端点（只读）。 */
export function endpoints() {
  return ENDPOINTS;
}

/** 某个客户端面（`web` / `android` / `cli` / `admin`）声明会调的端点。 */
export function endpointsByClient(client) {
  return ENDPOINTS.filter((e) => Array.isArray(e.clients) && e.clients.includes(client));
}

/** 按 id 取端点；未知 id 返回 `undefined`（要抛的用 `endpointPath`）。 */
export function endpoint(id) {
  return ENDPOINTS_BY_ID.get(id);
}

function placeholdersOf(path) {
  return path
    .split("/")
    .filter((seg) => seg.startsWith(":"))
    .map((seg) => seg.slice(1));
}

/**
 * `/v1/sessions/:id/model` + `{id: "abc"}` ⇒ `/v1/sessions/abc/model`。
 * 缺占位参数、多余参数、未知 id 一律 `throw RangeError`（参数名/多余键都写进消息，便于调用方定位）。
 */
export function endpointPath(id, params = {}) {
  const ep = endpoint(id);
  if (!ep) throw new RangeError(`[@pi-hub/protocol] 未知端点 id：${JSON.stringify(id)}`);
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    throw new RangeError(`[@pi-hub/protocol] endpointPath(${JSON.stringify(id)}) 的 params 必须是对象`);
  }
  const names = placeholdersOf(ep.path);
  const missing = names.filter((n) => params[n] === undefined || params[n] === null || params[n] === "");
  if (missing.length) {
    throw new RangeError(
      `[@pi-hub/protocol] 端点 ${id} 缺占位参数：${missing.join(", ")}（path ${ep.path}，需要 ${names.join(", ")}）`,
    );
  }
  const extra = Object.keys(params).filter((k) => !names.includes(k));
  if (extra.length) {
    throw new RangeError(
      `[@pi-hub/protocol] 端点 ${id} 多余参数：${extra.join(", ")}（path ${ep.path} 的占位符是 ${names.join(", ") || "无"}）`,
    );
  }
  return ep.path
    .split("/")
    .map((seg) => (seg.startsWith(":") ? encodeURIComponent(String(params[seg.slice(1)])) : seg))
    .join("/");
}

/** 全部 SSE 事件（只读）。 */
export function events() {
  return EVENTS;
}

/** SSE 事件 `type` 列表（帧里 `type` 字段的取值域）。 */
export function eventTypes() {
  return EVENTS.map((e) => e.type);
}

/** 全部错误码（只读）。 */
export function errors() {
  return ERRORS;
}

/** 错误码列表（响应体 `errorCode` 的取值域）。 */
export function errorCodes() {
  return ERRORS.map((e) => e.code);
}

const httpOkCode = (v) => Number.isInteger(v) && v >= 400 && v <= 599;

function checkList(fail, label, list, { uniqueKey, statusValues }) {
  if (!Array.isArray(list) || list.length === 0) {
    fail.push(`${label} 必须是非空数组`);
    return;
  }
  const seen = new Set();
  for (const item of list) {
    if (item === null || typeof item !== "object") {
      fail.push(`${label} 条目不是对象：${JSON.stringify(item)}`);
      continue;
    }
    const key = item[uniqueKey];
    if (typeof key !== "string" || !key) fail.push(`${label} 条目缺 ${uniqueKey}`);
    else if (seen.has(key)) fail.push(`${label} ${uniqueKey} 重复：${key}`);
    else seen.add(key);
    if (statusValues && !statusValues.includes(item.status)) {
      fail.push(`${label} ${key} 的 status 非法：${JSON.stringify(item.status)}（允许 ${statusValues.join("/")}）`);
    }
    if (item.clients !== undefined) {
      if (!Array.isArray(item.clients)) fail.push(`${label} ${key} 的 clients 不是数组`);
      else {
        for (const c of item.clients) {
          if (!CLIENT_VALUES.includes(c)) fail.push(`${label} ${key} 声明了未定义的客户端：${JSON.stringify(c)}`);
        }
      }
    }
  }
}

/**
 * 契约自检：返回 `{ok, fail[]}`，**不抛**（坏样本只在 `fail` 里出现）。
 * `doc` 可传（深）拷贝来验坏样本，缺省验真契约。
 *
 * 规则：protocolVersion 是正整数；端点 id 唯一、method/auth/status/clients 合法、path 合法且无空段；
 * 事件 id/type 唯一、type 形状合法；错误码 code 唯一、http 是 4xx/5xx（或 null / 多值数组）。
 */
export function validate(doc = contract) {
  const fail = [];
  try {
    if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
      return { ok: false, fail: ["契约顶层不是对象"] };
    }
    if (!Number.isInteger(doc.protocolVersion) || doc.protocolVersion < 1) {
      fail.push(`protocolVersion 必须是正整数：${JSON.stringify(doc.protocolVersion)}`);
    }
    fail.push(...validateSharedConstants(doc));
    checkList(fail, "endpoints", doc.endpoints, {
      uniqueKey: "id",
      statusValues: STATUS_VALUES,
    });
    for (const ep of Array.isArray(doc.endpoints) ? doc.endpoints : []) {
      if (ep === null || typeof ep !== "object") continue;
      const name = ep.id ?? "?";
      if (!METHOD_VALUES.includes(ep.method)) fail.push(`端点 ${name} 的 method 非法：${JSON.stringify(ep.method)}`);
      if (!AUTH_VALUES.includes(ep.auth)) {
        fail.push(`端点 ${name} 的 auth 非法：${JSON.stringify(ep.auth)}（允许 ${AUTH_VALUES.join("/")}）`);
      }
      if (typeof ep.path !== "string" || !PATH_SHAPE.test(ep.path)) {
        fail.push(`端点 ${name} 的 path 非法（须 /v1 前缀、无空段、占位符须有名字）：${JSON.stringify(ep.path)}`);
      }
      for (const flag of ["operator", "sessionToken"]) {
        if (typeof ep[flag] !== "boolean") {
          fail.push(`端点 ${name} 的 ${flag} 必须是布尔：${JSON.stringify(ep[flag])}`);
        }
      }
    }
    checkList(fail, "events", doc.events, {
      uniqueKey: "id",
      statusValues: Object.freeze(["stable", "legacy"]),
    });
    const types = new Set();
    for (const ev of Array.isArray(doc.events) ? doc.events : []) {
      if (ev === null || typeof ev !== "object") continue;
      if (typeof ev.type !== "string" || !/^[a-z][a-z0-9_]*$/.test(ev.type)) {
        fail.push(`事件 ${ev.id ?? "?"} 的 type 形状非法：${JSON.stringify(ev.type)}`);
      } else if (types.has(ev.type)) fail.push(`事件 type 重复：${ev.type}`);
      else types.add(ev.type);
      if (!SCOPE_VALUES.includes(ev.scope)) {
        fail.push(`事件 ${ev.id ?? "?"} 的 scope 非法：${JSON.stringify(ev.scope)}（允许 ${SCOPE_VALUES.join("/")}）`);
      }
    }
    if (doc.errorEnvelope !== undefined) {
      const ee = doc.errorEnvelope;
      if (ee === null || typeof ee !== "object" || Array.isArray(ee)) {
        fail.push("契约 errorEnvelope 不是对象");
      } else if (!Array.isArray(ee.fields) || ee.fields.length === 0) {
        fail.push("契约 errorEnvelope.fields 必须是非空数组");
      } else if (ee.wrapper !== "error") {
        fail.push(`契约 errorEnvelope.wrapper 非法：${JSON.stringify(ee.wrapper)}（应为 "error"）`);
      }
    }
    checkList(fail, "errors", doc.errors, {
      uniqueKey: "code",
      statusValues: Object.freeze(["stable", "legacy"]),
    });
    for (const e of Array.isArray(doc.errors) ? doc.errors : []) {
      if (e === null || typeof e !== "object") continue;
      // http 允许 null（HTTP 层不直接出现，如 boot_config_invalid）与多值数组（如 invalid_code）。
      const http = e.http;
      const httpOk =
        http === null ||
        httpOkCode(http) ||
        (Array.isArray(http) && http.length > 0 && http.every((x) => httpOkCode(x)));
      if (!httpOk) fail.push(`错误码 ${e.code ?? "?"} 的 http 非法：${JSON.stringify(http)}`);
    }
  } catch (err) {
    fail.push(`validate() 内部异常：${err.message}`);
  }
  return { ok: fail.length === 0, fail };
}
