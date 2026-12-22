// 原生 pi 模型/网关配置读写（client-pi-config-r1 服务端 lane）。
// 真源 = <AGENT_DIR>/models.json + <AGENT_DIR>/auth.json（settings.json 只取默认 provider/model）；
// 不另建 hub 配置库。读面只回脱敏摘要（永不返回 key/token 明文、掩码尾号或 auth.json 原文）；
// 写面保留未知键、0600、同目录 tmp+rename 原子替换、覆盖前 `.bak-<YYYYMMDD-HHmmss>`；
// 文件纪律同 boot-config.mjs：符号链接/越界 403 path_not_allowed、单文件 1 MiB 上限、坏 JSON 409
// pi_config_corrupt 且绝不覆盖坏文件。全部 fs 操作同步，单进程请求天然串行。
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { AGENT_DIR } from "./config.mjs";
import { HttpError } from "./registry.mjs";

export const PI_CONFIG_FILE_MAX_BYTES = 1024 * 1024;
const PROVIDER_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_GATEWAY_URL_LEN = 2048;
const MAX_API_KEY_LEN = 8192;
const MODELS_FILE = "models.json";
const AUTH_FILE = "auth.json";
const SETTINGS_FILE = "settings.json";
// 用常量避免 "api_key" 作为属性字面量被协议门的服务端事件抽取误当成 SSE 事件类型。
const AUTH_TYPE_API_KEY = "api_key";
const OAUTH_TOKEN_FIELDS = [
  "access",
  "accessToken",
  "access_token",
  "token",
  "refresh",
  "refreshToken",
  "refresh_token",
  "idToken",
  "id_token",
];
// 常见 built-in provider 的凭据环境变量（通用 `<ID_UPPER_SNAKE>_API_KEY` 之外再补这些别名）。
const KNOWN_PROVIDER_ENV = Object.freeze({
  anthropic: ["ANTHROPIC_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
  google: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  groq: ["GROQ_API_KEY"],
  mistral: ["MISTRAL_API_KEY"],
  xai: ["XAI_API_KEY"],
});

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function localStamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

function errText(err) {
  return err?.code ?? err?.message ?? String(err);
}

// ---------- 纯校验 / 摘要 ----------

/** provider id：trim 后必须匹配 `[A-Za-z0-9._-]{1,64}`；非法返回 null。 */
export function normalizeProviderId(v) {
  if (typeof v !== "string") return null;
  const id = v.trim();
  return PROVIDER_ID_RE.test(id) ? id : null;
}

/** 网关 URL：trim 后仅 http/https、禁内嵌用户名/密码、长度 ≤2048；非法返回 null。 */
export function validateGatewayUrl(v) {
  if (typeof v !== "string") return null;
  const url = v.trim();
  if (!url || url.length > MAX_GATEWAY_URL_LEN) return null;
  if (/[\s\u0000-\u001f\u007f]/.test(url)) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!parsed.hostname) return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  // 空 userinfo（`http://@host`）也要拒：parsed.username/password 都是空串。
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*@/.test(url)) return null;
  return url;
}

/** 配置摘要 rev：对 models/auth 原文稳定求 sha256（缺文件按空串）。 */
export function computeConfigRev({ modelsText, authText } = {}) {
  const hash = createHash("sha256");
  hash.update("pi-model-config-v1\n");
  hash.update(typeof modelsText === "string" ? modelsText : "");
  hash.update("\n--auth--\n");
  hash.update(typeof authText === "string" ? authText : "");
  return `sha256:${hash.digest("hex")}`;
}

// ---------- 安全读盘 ----------

/** 解析 AGENT_DIR 真身：不存在按「目录缺席」；最终项是符号链接或不是目录分别 403/500。 */
function resolveAgentDir(agentDir) {
  const abs = path.resolve(agentDir || AGENT_DIR);
  let lst;
  try {
    lst = fs.lstatSync(abs);
  } catch (err) {
    if (err?.code === "ENOENT") return { dir: abs, exists: false };
    throw new HttpError(500, `cannot access agent dir: ${errText(err)}`, "pi_config_read_failed");
  }
  if (lst.isSymbolicLink()) {
    throw new HttpError(403, "agent dir must not be a symlink", "path_not_allowed");
  }
  if (!lst.isDirectory()) {
    throw new HttpError(500, "agent dir is not a directory", "pi_config_read_failed");
  }
  let real;
  try {
    real = fs.realpathSync(abs);
  } catch (err) {
    throw new HttpError(500, `cannot resolve agent dir: ${errText(err)}`, "pi_config_read_failed");
  }
  return { dir: real, exists: true };
}

/** 读 AGENT_DIR 下固定文件：符号链接/realpath 越界 403；非 ENOENT 读失败 500；超上限 409 corrupt。 */
function readAgentEntry(root, name, maxBytes) {
  const filePath = path.join(root.dir, name);
  const missing = { path: filePath, exists: false, text: null };
  if (!root.exists) return missing;
  let lst;
  try {
    lst = fs.lstatSync(filePath);
  } catch (err) {
    if (err?.code === "ENOENT") return missing;
    throw new HttpError(500, `cannot read ${name}: ${errText(err)}`, "pi_config_read_failed");
  }
  if (lst.isSymbolicLink()) {
    throw new HttpError(403, `${name} must not be a symlink`, "path_not_allowed");
  }
  if (!lst.isFile()) {
    throw new HttpError(500, `cannot read ${name}: not a regular file`, "pi_config_read_failed");
  }
  let real;
  try {
    real = fs.realpathSync(filePath);
  } catch (err) {
    throw new HttpError(500, `cannot resolve ${name}: ${errText(err)}`, "pi_config_read_failed");
  }
  if (real !== filePath) {
    throw new HttpError(403, `${name} resolves outside agent dir`, "path_not_allowed");
  }
  if (lst.size > maxBytes) {
    throw new HttpError(409, `${name} exceeds ${maxBytes} bytes`, "pi_config_corrupt");
  }
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    throw new HttpError(500, `cannot read ${name}: ${errText(err)}`, "pi_config_read_failed");
  }
  return { path: filePath, exists: true, text };
}

function parseJsonObject(text, name) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // 不把 JSON.parse 的报错原文带出（Node 的报错可能引用文件内容片段，避免泄密）。
    throw new HttpError(409, `${name} is not valid JSON`, "pi_config_corrupt");
  }
  if (!isPlainObject(parsed)) {
    throw new HttpError(409, `${name} must be a JSON object`, "pi_config_corrupt");
  }
  return parsed;
}

/** 读三份原生配置：缺失按空对象；坏 JSON/顶层非对象 409 pi_config_corrupt；settings 同纪律。 */
function readConfigDocs({ agentDir }) {
  const root = resolveAgentDir(agentDir);
  const modelsEntry = readAgentEntry(root, MODELS_FILE, PI_CONFIG_FILE_MAX_BYTES);
  const authEntry = readAgentEntry(root, AUTH_FILE, PI_CONFIG_FILE_MAX_BYTES);
  const settingsEntry = readAgentEntry(root, SETTINGS_FILE, PI_CONFIG_FILE_MAX_BYTES);
  const modelsText = modelsEntry.exists ? modelsEntry.text : null;
  const authText = authEntry.exists ? authEntry.text : null;
  const settingsText = settingsEntry.exists ? settingsEntry.text : null;
  const modelsDoc = modelsText === null ? {} : parseJsonObject(modelsText, MODELS_FILE);
  const authDoc = authText === null ? {} : parseJsonObject(authText, AUTH_FILE);
  const settingsDoc = settingsText === null ? {} : parseJsonObject(settingsText, SETTINGS_FILE);
  if (modelsDoc.providers !== undefined && !isPlainObject(modelsDoc.providers)) {
    throw new HttpError(409, "models.json providers must be a JSON object", "pi_config_corrupt");
  }
  return { root, modelsText, authText, settingsText, modelsDoc, authDoc, settingsDoc };
}

// ---------- 脱敏摘要 ----------

function defaultsOf(settingsDoc) {
  const pick = (value) => (nonEmptyString(value) ? value.trim() : null);
  return {
    provider: pick(settingsDoc.defaultProvider),
    model: pick(settingsDoc.defaultModel),
  };
}

function authEntryInfo(entry) {
  if (!isPlainObject(entry)) return { kind: "none", ready: false, hasToken: false };
  if (entry.type === "api_key" || nonEmptyString(entry.key)) {
    const ready = nonEmptyString(entry.key);
    return { kind: "api_key", ready, hasToken: ready };
  }
  for (const field of OAUTH_TOKEN_FIELDS) {
    if (nonEmptyString(entry[field])) return { kind: "oauth", ready: true, hasToken: true };
  }
  return { kind: "none", ready: false, hasToken: false };
}

function envKeysForProvider(id) {
  const names = [];
  const upper = id.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (upper) names.push(`${upper}_API_KEY`);
  for (const extra of KNOWN_PROVIDER_ENV[id.toLowerCase()] ?? []) {
    if (!names.includes(extra)) names.push(extra);
  }
  return names;
}

function envHasKey(id, env) {
  if (!env || typeof env !== "object") return false;
  return envKeysForProvider(id).some((name) => nonEmptyString(env[name]));
}

/** 摘要里的 baseUrl：若旧配置内嵌了 user:pass@，脱掉凭据再回（正常 URL 原样返回）。 */
function redactUrlCredentials(raw) {
  if (!nonEmptyString(raw)) return null;
  const trimmed = raw.trim();
  try {
    const parsed = new URL(trimmed);
    const authority = trimmed.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, "").split(/[/?#]/)[0];
    if (parsed.username || parsed.password || authority.includes("@")) {
      parsed.username = "";
      parsed.password = "";
      return parsed.toString();
    }
  } catch {
    // 非 URL 原样返回（摘要不做二次校验）
  }
  return raw;
}

function providerSummary(id, modelsDoc, authDoc, env) {
  const providers = isPlainObject(modelsDoc.providers) ? modelsDoc.providers : {};
  const provider = Object.prototype.hasOwnProperty.call(providers, id) && isPlainObject(providers[id]) ? providers[id] : null;
  const authEntry = Object.prototype.hasOwnProperty.call(authDoc, id) ? authDoc[id] : undefined;
  const auth = authEntryInfo(authEntry);
  const modelsKey = Boolean(provider && nonEmptyString(provider.apiKey));
  let keySource = "none";
  if (auth.hasToken) keySource = "auth";
  else if (modelsKey) keySource = "models";
  else if (envHasKey(id, env)) keySource = "env";
  const models = provider && Array.isArray(provider.models) ? provider.models : null;
  return {
    id,
    name: provider && nonEmptyString(provider.name) ? provider.name : id,
    kind: id.startsWith("custom.") || Array.isArray(models) ? "custom" : "builtin",
    baseUrl: provider ? redactUrlCredentials(provider.baseUrl) : null,
    api: provider && nonEmptyString(provider.api) ? provider.api : null,
    modelsCount: Array.isArray(models) ? models.length : 0,
    key: { configured: keySource !== "none", source: keySource },
    auth: { kind: auth.kind, ready: auth.ready },
    writable: true,
  };
}

function providerOrder(modelsDoc, authDoc, defaults) {
  const seen = new Set();
  const order = [];
  const add = (id) => {
    if (typeof id !== "string" || !id || seen.has(id)) return;
    seen.add(id);
    order.push(id);
  };
  const providers = isPlainObject(modelsDoc.providers) ? modelsDoc.providers : {};
  for (const id of Object.keys(providers)) add(id);
  for (const id of Object.keys(authDoc)) add(id);
  if (defaults.provider) add(defaults.provider);
  return order;
}

/**
 * 读取原生 pi 模型/网关配置脱敏摘要。
 * @param {{agentDir?:string, env?:object}} [opts]
 */
export function readPiModelConfig({ agentDir = AGENT_DIR, env = process.env } = {}) {
  const docs = readConfigDocs({ agentDir });
  const defaults = defaultsOf(docs.settingsDoc);
  const providers = providerOrder(docs.modelsDoc, docs.authDoc, defaults).map((id) =>
    providerSummary(id, docs.modelsDoc, docs.authDoc, env),
  );
  return {
    ok: true,
    rev: computeConfigRev({ modelsText: docs.modelsText, authText: docs.authText }),
    defaults,
    providers,
    warnings: [],
  };
}

// ---------- 写盘（备份 + 原子替换） ----------

function invalidField(detail) {
  return new HttpError(400, `invalid pi gateway config: ${detail}`, "pi_config_invalid");
}

function validateModelsField(models) {
  if (!Array.isArray(models) || models.length === 0) return null;
  for (const item of models) {
    if (!isPlainObject(item) || typeof item.id !== "string" || item.id.trim().length === 0) return null;
  }
  return models;
}

function backupExisting(filePath, name) {
  let lst;
  try {
    lst = fs.lstatSync(filePath);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw new HttpError(500, `cannot back up ${name}: ${errText(err)}`, "pi_config_write_failed");
  }
  if (lst.isSymbolicLink()) {
    throw new HttpError(403, `${name} must not be a symlink`, "path_not_allowed");
  }
  if (!lst.isFile()) {
    throw new HttpError(500, `cannot back up ${name}: not a regular file`, "pi_config_write_failed");
  }
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const stamp = localStamp();
  let backup = path.join(dir, `${base}.bak-${stamp}`);
  for (let n = 1; fs.existsSync(backup); n++) {
    backup = path.join(dir, `${base}.bak-${stamp}-${n}`);
  }
  try {
    fs.copyFileSync(filePath, backup);
    fs.chmodSync(backup, 0o600);
  } catch (err) {
    throw new HttpError(500, `cannot back up ${name}: ${errText(err)}`, "pi_config_write_failed");
  }
  return backup;
}

/** 写前路径闸：符号链接/越界 403；非普通文件 500 write_failed；缺失允许（随后新建）。 */
function assertWriteTarget(rootDir, name) {
  const filePath = path.join(rootDir, name);
  let lst;
  try {
    lst = fs.lstatSync(filePath);
  } catch (err) {
    if (err?.code === "ENOENT") return { filePath, exists: false };
    throw new HttpError(500, `cannot access ${name}: ${errText(err)}`, "pi_config_write_failed");
  }
  if (lst.isSymbolicLink()) {
    throw new HttpError(403, `${name} must not be a symlink`, "path_not_allowed");
  }
  if (!lst.isFile()) {
    throw new HttpError(500, `cannot write ${name}: not a regular file`, "pi_config_write_failed");
  }
  let real;
  try {
    real = fs.realpathSync(filePath);
  } catch (err) {
    throw new HttpError(500, `cannot resolve ${name}: ${errText(err)}`, "pi_config_write_failed");
  }
  if (real !== filePath) {
    throw new HttpError(403, `${name} resolves outside agent dir`, "path_not_allowed");
  }
  return { filePath, exists: true };
}

/** 同目录 tmp + rename 原子写（0600）；失败清 tmp 并 500 pi_config_write_failed。 */
function writeAtomic(filePath, content, name) {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `${path.basename(filePath)}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // tmp 不存在/已清：忽略
    }
    throw new HttpError(500, `cannot write ${name}: ${errText(err)}`, "pi_config_write_failed");
  }
}

/**
 * 写某 provider 的网关 URL / API key 到原生 models.json + auth.json。
 * @param {{agentDir?:string, rev:string, provider:string, baseUrl:string, apiKey?:string|null,
 *   clearKey?:boolean, api?:string, models?:object[], env?:object}} input
 * @returns {{summary:object, changed:{provider:string, baseUrl:string, keyAction:"kept"|"set"|"cleared"}}}
 */
export function writePiGateway({
  agentDir = AGENT_DIR,
  rev,
  provider,
  baseUrl,
  apiKey,
  clearKey,
  api,
  models,
  env = process.env,
} = {}) {
  const docs = readConfigDocs({ agentDir });
  const currentRev = computeConfigRev({ modelsText: docs.modelsText, authText: docs.authText });
  if (typeof rev !== "string" || rev !== currentRev) {
    throw new HttpError(409, "pi config rev mismatch", "pi_config_conflict");
  }

  const id = normalizeProviderId(provider);
  if (!id) throw invalidField("provider id must match [A-Za-z0-9._-]{1,64}");
  const url = validateGatewayUrl(baseUrl);
  if (!url) throw invalidField("baseUrl must be http/https without credentials");

  const apiKeyPresent = apiKey !== undefined && apiKey !== null;
  if (apiKeyPresent) {
    if (typeof apiKey !== "string") throw invalidField("apiKey must be a string");
    if (apiKey.trim().length === 0) throw invalidField("apiKey must not be empty or whitespace-only");
    if (apiKey.includes("\0")) throw invalidField("apiKey must not contain NUL");
    if (apiKey.length > MAX_API_KEY_LEN) throw invalidField(`apiKey must be at most ${MAX_API_KEY_LEN} chars`);
  }
  let clear = false;
  if (clearKey !== undefined) {
    if (typeof clearKey !== "boolean") throw invalidField("clearKey must be a boolean");
    clear = clearKey;
  }
  if (apiKeyPresent && clear) throw invalidField("apiKey and clearKey:true are mutually exclusive");

  let apiProvided = false;
  let nextApi = null;
  if (api !== undefined) {
    if (!nonEmptyString(api)) throw invalidField("api must be a non-empty string");
    apiProvided = true;
    nextApi = api.trim();
  }
  let modelsProvided = false;
  let nextModelsField = null;
  if (models !== undefined) {
    nextModelsField = validateModelsField(models);
    if (!nextModelsField) throw invalidField("models must be a non-empty array of objects with non-empty string id");
    modelsProvided = true;
  }

  const providersDoc = isPlainObject(docs.modelsDoc.providers) ? docs.modelsDoc.providers : {};
  const defaults = defaultsOf(docs.settingsDoc);
  const exists =
    Object.prototype.hasOwnProperty.call(providersDoc, id) ||
    Object.prototype.hasOwnProperty.call(docs.authDoc, id) ||
    defaults.provider === id;
  if (!exists) {
    if (!id.startsWith("custom.")) {
      throw new HttpError(404, `unknown pi provider: ${id} (only custom.* providers can be created)`, "pi_provider_not_found");
    }
    if (!apiProvided || !modelsProvided) {
      throw invalidField("new custom provider requires api and models");
    }
  }

  const nextModelsDoc = { ...docs.modelsDoc };
  const nextProviders = Object.assign(Object.create(null), providersDoc);
  const prevProvider = isPlainObject(nextProviders[id]) ? nextProviders[id] : {};
  const nextProvider = { ...prevProvider, baseUrl: url };
  if (apiProvided) nextProvider.api = nextApi;
  if (modelsProvided) nextProvider.models = nextModelsField;
  if (clear && Object.prototype.hasOwnProperty.call(nextProvider, "apiKey")) {
    delete nextProvider.apiKey;
  }
  nextProviders[id] = nextProvider;
  nextModelsDoc.providers = nextProviders;

  const nextAuthDoc = Object.assign(Object.create(null), docs.authDoc);
  let authChanged = false;
  let keyAction = "kept";
  if (apiKeyPresent) {
    const prevAuth = isPlainObject(nextAuthDoc[id]) ? nextAuthDoc[id] : {};
    nextAuthDoc[id] = { ...prevAuth, type: AUTH_TYPE_API_KEY, key: apiKey };
    authChanged = true;
    keyAction = "set";
  } else if (clear) {
    if (Object.prototype.hasOwnProperty.call(nextAuthDoc, id)) {
      delete nextAuthDoc[id];
      authChanged = true;
    }
    keyAction = "cleared";
  }

  try {
    if (!docs.root.exists) {
      fs.mkdirSync(docs.root.dir, { recursive: true, mode: 0o700 });
    }
  } catch (err) {
    throw new HttpError(500, `cannot create agent dir: ${errText(err)}`, "pi_config_write_failed");
  }
  const root = resolveAgentDir(agentDir);

  const nextModelsText = `${JSON.stringify(nextModelsDoc, null, 2)}\n`;
  const nextAuthText = authChanged ? `${JSON.stringify(nextAuthDoc, null, 2)}\n` : docs.authText;
  if (Buffer.byteLength(nextModelsText, "utf8") > PI_CONFIG_FILE_MAX_BYTES) {
    throw invalidField(`resulting ${MODELS_FILE} exceeds ${PI_CONFIG_FILE_MAX_BYTES} bytes`);
  }
  if (authChanged && Buffer.byteLength(nextAuthText, "utf8") > PI_CONFIG_FILE_MAX_BYTES) {
    throw invalidField(`resulting ${AUTH_FILE} exceeds ${PI_CONFIG_FILE_MAX_BYTES} bytes`);
  }
  const modelsTarget = assertWriteTarget(root.dir, MODELS_FILE);
  const authTarget = authChanged ? assertWriteTarget(root.dir, AUTH_FILE) : null;

  if (modelsTarget.exists) backupExisting(modelsTarget.filePath, MODELS_FILE);
  if (authTarget?.exists) backupExisting(authTarget.filePath, AUTH_FILE);
  let modelsWritten = false;
  try {
    writeAtomic(modelsTarget.filePath, nextModelsText, MODELS_FILE);
    modelsWritten = true;
    if (authTarget) writeAtomic(authTarget.filePath, nextAuthText, AUTH_FILE);
  } catch (err) {
    if (modelsWritten) {
      try {
        if (modelsTarget.exists && typeof docs.modelsText === "string") {
          writeAtomic(modelsTarget.filePath, docs.modelsText, MODELS_FILE);
        } else if (!modelsTarget.exists) {
          fs.unlinkSync(modelsTarget.filePath);
        }
      } catch {
        // 回滚尽力而为；保留首个写失败错误，备份仍可人工恢复
      }
    }
    throw err;
  }

  return {
    summary: readPiModelConfig({ agentDir: root.dir, env }),
    changed: { provider: id, baseUrl: url, keyAction },
  };
}
