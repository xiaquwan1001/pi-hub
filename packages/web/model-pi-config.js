// 原生 pi 模型/网关配置纯模型（client-pi-config-r1 B-PI-1，跨端同参同名）。
// 约束：DOM-free、可 Node 直接 import；`piConfigSummary` 与 `buildGatewayRequest` 的输出形状
// 是跨端对齐的 canonical 口径（android PiConfig.kt 同名同参）。本模块绝不读取或回传 key 明文。

const KEY_LABEL_KEYS = Object.freeze({
  configured: "piConfig.keyConfigured",
  missing: "piConfig.keyMissing",
  unknown: "piConfig.keyUnknown",
});
const KEY_SOURCES = new Set(["auth", "models", "env"]);
const AUTH_KINDS = new Set(["api_key", "oauth"]);
const PROVIDER_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

function unavailableSummary() {
  return {
    available: false,
    errorKey: "piConfig.unavailable",
    defaults: { provider: "", model: "" },
    rows: [],
    warnings: [],
  };
}

/** 与 android `PiConfig.kt#trimmedString` 同口径：字符串 trim，非字符串/缺值归一为空串。 */
function trimmedString(value) {
  return typeof value === "string" ? value.trim() : "";
}

/** 与 android `PiConfig.kt#piConfigSummary` 同口径的 modelsCount 归一：数字截断、数字串解析、负值/坏值归 0。 */
function normalizeModelsCount(value) {
  if (typeof value === "number") return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^[+-]?\d+$/.test(trimmed)) return 0;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? Math.max(0, Math.trunc(parsed)) : 0;
  }
  return 0;
}

function plainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function summaryRow(raw) {
  if (!plainObject(raw)) return null;
  const id = trimmedString(raw.id);
  if (!PROVIDER_ID_RE.test(id)) return null;
  const name = trimmedString(raw.name) || id;
  const kindRaw = trimmedString(raw.kind).toLowerCase();
  const kind = kindRaw === "custom" || (kindRaw !== "builtin" && id.startsWith("custom.")) ? "custom" : "builtin";
  const baseUrl = trimmedString(raw.baseUrl);
  const api = trimmedString(raw.api);
  const modelsCount = normalizeModelsCount(raw.modelsCount);
  const key = plainObject(raw.key) ? raw.key : {};
  const keyState = key.configured === true ? "configured" : key.configured === false ? "missing" : "unknown";
  const keySourceRaw = trimmedString(key.source).toLowerCase();
  const keySource = KEY_SOURCES.has(keySourceRaw) ? keySourceRaw : "none";
  const auth = plainObject(raw.auth) ? raw.auth : {};
  const authKindRaw = trimmedString(auth.kind).toLowerCase();
  const authKind = AUTH_KINDS.has(authKindRaw) ? authKindRaw : "none";
  return {
    id,
    name,
    kind,
    baseUrl,
    api,
    modelsCount,
    keyState,
    keySource,
    keyLabelKey: KEY_LABEL_KEYS[keyState],
    authKind,
    authReady: auth.ready === true,
    writable: raw.writable === true,
  };
}

/**
 * 服务端脱敏摘要 → canonical 展示模型（纯函数）。
 * 不合约输入统一返回 available:false + errorKey:"piConfig.unavailable"（不把坏数据当已配置）。
 * @param {any} input
 */
export function piConfigSummary(input) {
  if (!plainObject(input) || input.ok !== true || !Array.isArray(input.providers)) return unavailableSummary();
  const rawDefaults = plainObject(input.defaults) ? input.defaults : {};
  const defaults = {
    provider: trimmedString(rawDefaults.provider),
    model: trimmedString(rawDefaults.model),
  };
  const rows = [];
  for (const raw of input.providers) {
    const row = summaryRow(raw);
    if (row) rows.push(row);
  }
  const warnings = Array.isArray(input.warnings)
    ? input.warnings.filter((item) => typeof item === "string").map((item) => item.trim()).filter((item) => item !== "")
    : [];
  return { available: true, errorKey: null, defaults, rows, warnings };
}

/** 网关 URL 校验：trim 非空、http/https、无内嵌 user/pass、长度 ≤2048；返回 trim 后 URL 或 null。 */
function validateGatewayUrl(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > 2048 || /[\s\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*@/.test(trimmed)) return null;
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username !== "" || url.password !== "") return null;
  if (!url.hostname) return null;
  return trimmed;
}

/**
 * 面板表单 → PUT /v1/pi/model-config/gateway 请求体（纯函数；canonical 口径）。
 * 校验错误按固定顺序返回 i18n 键：errRev → errProvider → errUrl → errKey → errKeyClearConflict → errApi → errModels。
 * key 语义：apiKey undefined/null/"" = 保持（不写 key 字段）；非空字符串 = 写入；clearKey:true = 显式清除。
 * @param {any} input
 */
export function buildGatewayRequest(input) {
  const src = plainObject(input) ? input : {};
  const errors = [];

  const revRaw = src.rev;
  const rev = trimmedString(revRaw);
  if (typeof revRaw !== "string" || rev === "") errors.push("piConfig.errRev");

  let provider = null;
  if (typeof src.provider === "string") {
    const trimmed = src.provider.trim();
    if (PROVIDER_ID_RE.test(trimmed)) provider = trimmed;
  }
  if (provider === null) errors.push("piConfig.errProvider");

  const baseUrl = validateGatewayUrl(src.baseUrl);
  if (baseUrl === null) errors.push("piConfig.errUrl");

  const rawKey = src.apiKey;
  const keyPresent = rawKey !== undefined && rawKey !== null && rawKey !== "";
  let apiKey = null;
  if (keyPresent) {
    if (typeof rawKey !== "string" || rawKey.trim() === "" || rawKey.length > 8192 || rawKey.includes("\0")) {
      errors.push("piConfig.errKey");
    } else {
      apiKey = rawKey;
    }
  }

  const clearKey = src.clearKey === true;
  if (clearKey && keyPresent) errors.push("piConfig.errKeyClearConflict");

  let api = null;
  const rawApi = src.api;
  if (rawApi !== undefined && rawApi !== null && rawApi !== "") {
    if (typeof rawApi !== "string" || rawApi.trim() === "") errors.push("piConfig.errApi");
    else api = rawApi.trim();
  }

  let models = null;
  const rawModels = src.models;
  if (rawModels !== undefined && rawModels !== null) {
    if (!Array.isArray(rawModels) || rawModels.length === 0) {
      errors.push("piConfig.errModels");
    } else {
      const list = [];
      let valid = true;
      for (const item of rawModels) {
        if (
          !plainObject(item) ||
          typeof item.id !== "string" ||
          item.id.trim() === ""
        ) {
          valid = false;
          break;
        }
        list.push({ id: String(item.id).trim() });
      }
      if (valid) models = list;
      else errors.push("piConfig.errModels");
    }
  }

  if (errors.length) return { ok: false, request: null, errors };
  return {
    ok: true,
    request: {
      rev,
      provider,
      baseUrl,
      ...(keyPresent ? { apiKey } : {}),
      ...(clearKey ? { clearKey: true } : {}),
      ...(api ? { api } : {}),
      ...(models ? { models } : {}),
    },
    errors,
  };
}
