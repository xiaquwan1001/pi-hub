#!/usr/bin/env node
/**
 * 原生 pi 模型/网关配置读写（client-pi-config-r1 服务端 lane）判据。
 *
 * 覆盖：
 *   - 纯函数：normalizeProviderId / validateGatewayUrl / computeConfigRev；
 *   - readPiModelConfig：脱敏摘要（provider 合并/顺序、kind、modelsCount、key source auth/models/env/none、
 *     auth kind/ready、defaults、rev），响应永不出现 key/token 明文或掩码；缺文件按空；坏 JSON 409
 *     pi_config_corrupt；symlink 403 path_not_allowed；非 ENOENT 读失败 500 pi_config_read_failed；1 MiB 上限；
 *   - writePiGateway：新 custom provider（apiKey 写 auth.json 0600、models 保留未知顶层/provider 字段、
 *     备份 .bak-<ts> 0600、tmp+rename 无残留、raw key 原样保留）、省略 apiKey 保持 key、clearKey 清 auth +
 *     models.apiKey、rev 乐观锁 409、字段校验 400/404、坏 JSON 不覆盖不备份、symlink 403；
 *   - 路由端到端（临时 hub，不 spawn pi）：GET/PUT operator 门、未授权 cookie 403 operator_required、
 *     cookie CSRF 403 csrf、primary/device token 可用、响应无 key 明文、conflict/invalid/corrupt 映射、
 *     每身份写限速 10/min → 429 rate_limited；
 *   - --selftest：变异实现副本（provider id 校验/摘要泄 key/去符号链接闸）⇒ 对应断言必红。
 *
 * 用法：node test/pi-config.mjs [--selftest]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.resolve(HERE, "..");
const SRC = path.join(HUB, "src");
const SELFTEST = process.argv.includes("--selftest");

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-pi-config-")));
const CONFIG = path.join(ROOT, "config");
const ROUTE_AGENT = path.join(ROOT, "route-agent");
const SESSIONS = path.join(ROOT, "sessions");
const UPLOADS = path.join(ROOT, "uploads");
for (const dir of [CONFIG, ROUTE_AGENT, SESSIONS, UPLOADS]) fs.mkdirSync(dir, { recursive: true });

// 隔离 env 必须在 import src/* 之前（config.mjs 在 import 期定 AGENT_DIR 等常量）。
process.env.PI_HUB_CONFIG_DIR = CONFIG;
process.env.PI_HUB_AGENT_DIR = ROUTE_AGENT;
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
process.env.PI_HUB_UPLOAD_DIR = UPLOADS;
process.env.PI_HUB_PI_BIN = "/nonexistent/pi-missing";
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_ALLOW_SELF_UPDATE;
delete process.env.PI_HUB_TRUST_PROXY;
delete process.env.PI_HUB_PROXY_SECRET;
delete process.env.PI_HUB_PROXY_CIDRS;
delete process.env.PI_HUB_PROXY_USER_HEADER;
for (const key of [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENROUTER_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "XAI_API_KEY",
]) {
  delete process.env[key];
}

const { HttpError } = await import("../src/registry.mjs");
const { PI_CONFIG_FILE_MAX_BYTES, computeConfigRev, normalizeProviderId, readPiModelConfig, validateGatewayUrl, writePiGateway } =
  await import("../src/pi-config.mjs");
const { createHubServer } = await import("../src/server.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const mk = (name) => {
  const dir = path.join(ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
const writeJson = (dir, name, value) => fs.writeFileSync(path.join(dir, name), `${JSON.stringify(value, null, 2)}\n`);
const writeText = (dir, name, text) => fs.writeFileSync(path.join(dir, name), text);
const readText = (dir, name) => fs.readFileSync(path.join(dir, name), "utf8");
const listBackups = (dir, base) => fs.readdirSync(dir).filter((name) => name.startsWith(`${base}.bak-`)).sort();
const listTemps = (dir) => fs.readdirSync(dir).filter((name) => name.includes(".tmp-"));
const modeOf = (file) => fs.statSync(file).mode & 0o777;

function expectHttp(label, fn, status, code) {
  let err = null;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  const ok = err instanceof HttpError && err.status === status && (code === undefined || err.code === code);
  check(`${label} → ${status} ${code ?? ""}`.trim(), ok, err ? `got ${err.status}/${err.code}: ${err.message}` : "no error thrown");
  return err;
}

// ==========================================================================
// 1) 纯函数
// ==========================================================================
check("normalizeProviderId 接受合法 id（含 custom. / . _ -）", normalizeProviderId(" custom.ustc-pool ") === "custom.ustc-pool" && normalizeProviderId("a.b_c-1") === "a.b_c-1");
check("normalizeProviderId 拒绝非法 id（空/空格/斜杠/超 64/非字符串）", [null, undefined, 5, "", "  ", "bad id", "../x", "a/b", "x".repeat(65)].every((v) => normalizeProviderId(v) === null));

check(
  "validateGatewayUrl 接受 http/https 并 trim",
  validateGatewayUrl("  http://127.0.0.1:4000/v1  ") === "http://127.0.0.1:4000/v1" &&
    validateGatewayUrl("https://gw.example.com/v1") === "https://gw.example.com/v1" &&
    validateGatewayUrl("http://[::1]:4000") === "http://[::1]:4000",
);
check(
  "validateGatewayUrl 拒绝非 http(s)/userinfo/空/超长",
  validateGatewayUrl("ftp://example.com/v1") === null &&
    validateGatewayUrl("file:///etc/passwd") === null &&
    validateGatewayUrl("http://user:pass@example.com/v1") === null &&
    validateGatewayUrl("http://user@example.com/v1") === null &&
    validateGatewayUrl("http://@example.com/v1") === null &&
    validateGatewayUrl("http://example.com/a b") === null &&
    validateGatewayUrl("http://example.com/a\nb") === null &&
    validateGatewayUrl("") === null &&
    validateGatewayUrl("   ") === null &&
    validateGatewayUrl(`https://example.com/${"a".repeat(2048)}`) === null &&
    validateGatewayUrl(null) === null,
);

check(
  "computeConfigRev 稳定 sha256:<hex>，随 models/auth 任一原文变化",
  /^sha256:[0-9a-f]{64}$/.test(computeConfigRev({ modelsText: "{}", authText: "{}" })) &&
    computeConfigRev({ modelsText: "{}", authText: "{}" }) === computeConfigRev({ modelsText: "{}", authText: "{}" }) &&
    computeConfigRev({ modelsText: "{}", authText: "{}" }) !== computeConfigRev({ modelsText: "{\"a\":1}", authText: "{}" }) &&
    computeConfigRev({ modelsText: "{}", authText: "{}" }) !== computeConfigRev({ modelsText: "{}", authText: "{\"a\":1}" }),
);

// ==========================================================================
// 2) readPiModelConfig 正控（脱敏摘要）
// ==========================================================================
const AUTH_SECRET = "sk-auth-secret-AAA111222333";
const MODELS_SECRET = "sk-models-secret-BBB444555666";
const DEEPSEEK_SECRET = "sk-deepseek-secret-CCC777888999";
const OAUTH_SECRET = "oauth-access-secret-DDD000111";
const ENV_SECRET = "env-secret-EEE222333";
const readDir = mk("read");
writeJson(readDir, "models.json", {
  $schema: "https://pi.dev/schemas/models.schema.json",
  unknownTop: { keep: true },
  providers: {
    "custom.gw": {
      name: "My GW",
      baseUrl: "http://127.0.0.1:4000",
      api: "openai-completions",
      compat: { x: 1 },
      models: [{ id: "m1" }, { id: "m2" }],
      apiKey: MODELS_SECRET,
    },
    anthropic: { baseUrl: "https://proxy.example/v1" },
    "custom.modelsonly": {
      baseUrl: "https://models.example/v1",
      api: "openai-responses",
      apiKey: MODELS_SECRET,
      models: [{ id: "mo1" }],
    },
    "custom.envonly": { baseUrl: "https://env.example/v1" },
  },
});
writeJson(readDir, "auth.json", {
  "custom.gw": { type: "api_key", key: AUTH_SECRET },
  deepseek: { type: "api_key", key: DEEPSEEK_SECRET },
  oauthprov: { type: "oauth", access: OAUTH_SECRET, refresh: "r-secret", expires: 9_999_999_999_999 },
  brokencred: { type: "api_key", key: "" },
});
writeJson(readDir, "settings.json", { defaultProvider: "custom.gw", defaultModel: "m1", other: 1 });

const readSummary = readPiModelConfig({ agentDir: readDir, env: {} });
const byId = Object.fromEntries(readSummary.providers.map((p) => [p.id, p]));
const serializedRead = JSON.stringify(readSummary);
check(
  "readPiModelConfig 摘要形状 + provider 合并顺序（models 序 → auth-only → default）",
  readSummary.ok === true &&
    /^sha256:[0-9a-f]{64}$/.test(readSummary.rev) &&
    readSummary.defaults.provider === "custom.gw" &&
    readSummary.defaults.model === "m1" &&
    Array.isArray(readSummary.warnings) &&
    readSummary.providers.map((p) => p.id).join(",") === "custom.gw,anthropic,custom.modelsonly,custom.envonly,deepseek,oauthprov,brokencred",
  readSummary.providers.map((p) => p.id).join(","),
);
check(
  "custom.gw：kind/name/baseUrl/api/modelsCount/key source auth/auth api_key ready",
  byId["custom.gw"]?.kind === "custom" &&
    byId["custom.gw"]?.name === "My GW" &&
    byId["custom.gw"]?.baseUrl === "http://127.0.0.1:4000" &&
    byId["custom.gw"]?.api === "openai-completions" &&
    byId["custom.gw"]?.modelsCount === 2 &&
    byId["custom.gw"]?.key?.configured === true &&
    byId["custom.gw"]?.key?.source === "auth" &&
    byId["custom.gw"]?.auth?.kind === "api_key" &&
    byId["custom.gw"]?.auth?.ready === true &&
    byId["custom.gw"]?.writable === true,
  JSON.stringify(byId["custom.gw"]),
);
check(
  "anthropic：builtin/baseUrl 保留/api/modelsCount 0/无 key/auth none",
  byId.anthropic?.kind === "builtin" &&
    byId.anthropic?.baseUrl === "https://proxy.example/v1" &&
    byId.anthropic?.api === null &&
    byId.anthropic?.modelsCount === 0 &&
    byId.anthropic?.key?.configured === false &&
    byId.anthropic?.key?.source === "none" &&
    byId.anthropic?.auth?.kind === "none" &&
    byId.anthropic?.auth?.ready === false,
  JSON.stringify(byId.anthropic),
);
check(
  "custom.modelsonly：key source models；oauthprov：auth kind oauth ready；brokencred：api_key ready false",
  byId["custom.modelsonly"]?.key?.source === "models" &&
    byId["custom.modelsonly"]?.key?.configured === true &&
    byId["custom.modelsonly"]?.auth?.kind === "none" &&
    byId.oauthprov?.key?.source === "auth" &&
    byId.oauthprov?.auth?.kind === "oauth" &&
    byId.oauthprov?.auth?.ready === true &&
    byId.brokencred?.key?.configured === false &&
    byId.brokencred?.key?.source === "none" &&
    byId.brokencred?.auth?.kind === "api_key" &&
    byId.brokencred?.auth?.ready === false,
  JSON.stringify({ mo: byId["custom.modelsonly"], oauth: byId.oauthprov, broken: byId.brokencred }),
);
check(
  "env 来源：ANTHROPIC_API_KEY / <ID_UPPER_SNAKE>_API_KEY 命中且值绝不进摘要；models key 优先于 env",
  (() => {
    const s = readPiModelConfig({ agentDir: readDir, env: { ANTHROPIC_API_KEY: ENV_SECRET, CUSTOM_ENVONLY_API_KEY: ENV_SECRET } });
    const m = Object.fromEntries(s.providers.map((p) => [p.id, p]));
    const text = JSON.stringify(s);
    return (
      m.anthropic?.key?.configured === true &&
      m.anthropic?.key?.source === "env" &&
      m["custom.envonly"]?.key?.configured === true &&
      m["custom.envonly"]?.key?.source === "env" &&
      m["custom.modelsonly"]?.key?.source === "models" &&
      !text.includes(ENV_SECRET) &&
      !/sk-/.test(text)
    );
  })(),
);
check(
  "摘要不泄露任何 key/token 明文/掩码尾号/原文",
  !serializedRead.includes(AUTH_SECRET) &&
    !serializedRead.includes(MODELS_SECRET) &&
    !serializedRead.includes(DEEPSEEK_SECRET) &&
    !serializedRead.includes(OAUTH_SECRET) &&
    !serializedRead.includes("r-secret") &&
    !/sk-/.test(serializedRead) &&
    !serializedRead.includes("key\":\""),
  "secret scan",
);
check(
  "readPiModelConfig 不返回 auth.json 原文键（无 raw/key 字段泄漏）",
  !("key" in byId["custom.gw"].auth) && !("raw" in byId["custom.gw"]) && !("authRaw" in readSummary),
);

// 缺文件 => 空摘要
const emptyDir = mk("empty");
const emptySummary = readPiModelConfig({ agentDir: emptyDir, env: {} });
check(
  "缺文件：ok:true + 空 providers + defaults null + 稳定 rev",
  emptySummary.ok === true &&
    emptySummary.providers.length === 0 &&
    emptySummary.defaults.provider === null &&
    emptySummary.defaults.model === null &&
    Array.isArray(emptySummary.warnings) &&
    /^sha256:[0-9a-f]{64}$/.test(emptySummary.rev),
  JSON.stringify(emptySummary),
);

// ==========================================================================
// 3) readPiModelConfig 阴控（corrupt / symlink / 读失败 / size cap）
// ==========================================================================
{
  const cdir = mk("read-corrupt");
  writeText(cdir, "models.json", '{"sk-badjson-secret":');
  const err = expectHttp("models.json 坏 JSON", () => readPiModelConfig({ agentDir: cdir, env: {} }), 409, "pi_config_corrupt");
  check("坏 JSON 错误消息不引用文件内容（不泄 sk-badjson-secret）", err && !String(err.message).includes("sk-badjson-secret"), err?.message ?? "");
}
{
  const cdir = mk("read-toparray");
  writeJson(cdir, "auth.json", ["not", "object"]);
  expectHttp("auth.json 顶层非对象", () => readPiModelConfig({ agentDir: cdir, env: {} }), 409, "pi_config_corrupt");
}
{
  const cdir = mk("read-settings-corrupt");
  writeText(cdir, "settings.json", "{bad");
  expectHttp("settings.json 坏 JSON", () => readPiModelConfig({ agentDir: cdir, env: {} }), 409, "pi_config_corrupt");
}
{
  const sdir = mk("read-symlink");
  const outside = path.join(ROOT, "outside-read.json");
  fs.writeFileSync(outside, JSON.stringify({ providers: { evil: { baseUrl: "http://evil.example" } } }));
  fs.symlinkSync(outside, path.join(sdir, "models.json"));
  expectHttp("models.json 为符号链接", () => readPiModelConfig({ agentDir: sdir, env: {} }), 403, "path_not_allowed");
  fs.unlinkSync(path.join(sdir, "models.json"));
  const outsideSettings = path.join(ROOT, "outside-settings.json");
  fs.writeFileSync(outsideSettings, "{}");
  fs.symlinkSync(outsideSettings, path.join(sdir, "settings.json"));
  expectHttp("settings.json 为符号链接", () => readPiModelConfig({ agentDir: sdir, env: {} }), 403, "path_not_allowed");
  const linkDir = path.join(ROOT, "read-agent-link");
  fs.symlinkSync(sdir, linkDir, "dir");
  expectHttp("AGENT_DIR 本身是符号链接", () => readPiModelConfig({ agentDir: linkDir, env: {} }), 403, "path_not_allowed");
}
{
  const fdir = mk("read-failure");
  fs.mkdirSync(path.join(fdir, "models.json"));
  expectHttp("models.json 非普通文件（目录）", () => readPiModelConfig({ agentDir: fdir, env: {} }), 500, "pi_config_read_failed");
}
{
  const bigDir = mk("read-big");
  writeText(bigDir, "models.json", `{"pad":"${"a".repeat(PI_CONFIG_FILE_MAX_BYTES)}"}`);
  expectHttp("models.json 超 1 MiB 上限", () => readPiModelConfig({ agentDir: bigDir, env: {} }), 409, "pi_config_corrupt");
}

// ==========================================================================
// 4) writePiGateway 正控（新 provider / 保留未知键 / 备份 / 0600 / raw key）
// ==========================================================================
const wdir = mk("write");
const EXISTING_AUTH_SECRET = "sk-existing-auth-KKK111";
const EXISTING_MODELS_SECRET = "sk-existing-models-LLL222";
const OTHER_SECRET = "sk-other-provider-MMM333";
const NEW_KEY_RAW = "  sk-newgw-secret-RAW-NNN444  ";
const initialModels = {
  $schema: "https://pi.dev/schemas/models.schema.json",
  unknownTop: { keep: true },
  providers: {
    "custom.existing": {
      name: "Existing",
      baseUrl: "http://127.0.0.1:4000",
      api: "openai-completions",
      compat: { supportsStore: true },
      customField: 42,
      models: [{ id: "old-model", name: "Old" }],
      apiKey: EXISTING_MODELS_SECRET,
    },
    anthropic: { baseUrl: "https://proxy.example/v1" },
  },
};
const initialAuth = {
  "custom.existing": { type: "api_key", key: EXISTING_AUTH_SECRET, env: { A: "B" } },
  "other.provider": { type: "api_key", key: OTHER_SECRET },
};
const initialModelsText = `${JSON.stringify(initialModels, null, 2)}\n`;
const initialAuthText = `${JSON.stringify(initialAuth, null, 2)}\n`;
writeText(wdir, "models.json", initialModelsText);
writeText(wdir, "auth.json", initialAuthText);
writeJson(wdir, "settings.json", { defaultProvider: "custom.existing", defaultModel: "old-model" });

const beforeWrite = readPiModelConfig({ agentDir: wdir, env: {} });
const writeNew = writePiGateway({
  agentDir: wdir,
  env: {},
  rev: beforeWrite.rev,
  provider: "custom.newgw",
  baseUrl: "  https://gw.example/v1/  ",
  apiKey: NEW_KEY_RAW,
  api: "openai-completions",
  models: [{ id: "m1", name: "M1" }, { id: "m2" }],
});
const modelsAfterNew = JSON.parse(readText(wdir, "models.json"));
const authAfterNew = JSON.parse(readText(wdir, "auth.json"));
check(
  "写新 custom provider：changed 回显 + summary 更新 + rev 变化",
  writeNew.changed.provider === "custom.newgw" &&
    writeNew.changed.baseUrl === "https://gw.example/v1/" &&
    writeNew.changed.keyAction === "set" &&
    writeNew.summary.rev !== beforeWrite.rev &&
    writeNew.summary.providers.find((p) => p.id === "custom.newgw")?.key?.configured === true &&
    writeNew.summary.providers.find((p) => p.id === "custom.newgw")?.key?.source === "auth",
  JSON.stringify(writeNew.changed),
);
check(
  "models.json 保留未知顶层/provider 字段，只改目标 provider",
  modelsAfterNew.$schema === "https://pi.dev/schemas/models.schema.json" &&
    modelsAfterNew.unknownTop?.keep === true &&
    modelsAfterNew.providers["custom.existing"]?.compat?.supportsStore === true &&
    modelsAfterNew.providers["custom.existing"]?.customField === 42 &&
    modelsAfterNew.providers["custom.existing"]?.apiKey === EXISTING_MODELS_SECRET &&
    modelsAfterNew.providers.anthropic?.baseUrl === "https://proxy.example/v1" &&
    modelsAfterNew.providers["custom.newgw"]?.baseUrl === "https://gw.example/v1/" &&
    modelsAfterNew.providers["custom.newgw"]?.api === "openai-completions" &&
    modelsAfterNew.providers["custom.newgw"]?.models?.length === 2 &&
    modelsAfterNew.providers["custom.newgw"]?.models?.[0]?.name === "M1" &&
    !("apiKey" in modelsAfterNew.providers["custom.newgw"]),
);
check(
  "auth.json 写入 {type:'api_key', key: raw 原文}，保留其它 provider",
  authAfterNew["custom.newgw"]?.type === "api_key" &&
    authAfterNew["custom.newgw"]?.key === NEW_KEY_RAW &&
    authAfterNew["custom.existing"]?.key === EXISTING_AUTH_SECRET &&
    authAfterNew["other.provider"]?.key === OTHER_SECRET,
);
check(
  "models.json / auth.json 权限 0600 + 均有 .bak-<ts>（0600，旧内容）+ 无 tmp 残留",
  modeOf(path.join(wdir, "models.json")) === 0o600 &&
    modeOf(path.join(wdir, "auth.json")) === 0o600 &&
    listBackups(wdir, "models.json").length >= 1 &&
    listBackups(wdir, "auth.json").length >= 1 &&
    listBackups(wdir, "models.json").every((n) => modeOf(path.join(wdir, n)) === 0o600) &&
    readText(wdir, listBackups(wdir, "models.json")[0]) === initialModelsText &&
    readText(wdir, listBackups(wdir, "auth.json")[0]) === initialAuthText &&
    listTemps(wdir).length === 0,
);
check("write 返回摘要/响应不含任何 key 明文", !JSON.stringify(writeNew).includes("sk-") && !JSON.stringify(writeNew).includes(EXISTING_AUTH_SECRET));

// 省略 apiKey => 保持 key
{
  const cur = readPiModelConfig({ agentDir: wdir, env: {} });
  const kept = writePiGateway({
    agentDir: wdir,
    env: {},
    rev: cur.rev,
    provider: "custom.existing",
    baseUrl: "http://127.0.0.1:5000",
  });
  const modelsNow = JSON.parse(readText(wdir, "models.json"));
  const authNow = JSON.parse(readText(wdir, "auth.json"));
  check(
    "省略 apiKey：keyAction kept，auth key 保留，models 既有字段保留",
    kept.changed.keyAction === "kept" &&
      authNow["custom.existing"]?.key === EXISTING_AUTH_SECRET &&
      authNow["custom.existing"]?.env?.A === "B" &&
      modelsNow.providers["custom.existing"]?.baseUrl === "http://127.0.0.1:5000" &&
      modelsNow.providers["custom.existing"]?.compat?.supportsStore === true &&
      modelsNow.providers["custom.existing"]?.customField === 42 &&
      modelsNow.providers["custom.existing"]?.apiKey === EXISTING_MODELS_SECRET &&
      kept.summary.providers.find((p) => p.id === "custom.existing")?.key?.source === "auth",
  );
}

// 新 provider 不带 key（不写 auth）
{
  const cur = readPiModelConfig({ agentDir: wdir, env: {} });
  const authBeforeNoKey = readText(wdir, "auth.json");
  const noKey = writePiGateway({
    agentDir: wdir,
    env: {},
    rev: cur.rev,
    provider: "custom.nokey",
    baseUrl: "http://127.0.0.1:4100",
    api: "openai-completions",
    models: [{ id: "nk1" }],
  });
  const authNow = readText(wdir, "auth.json");
  const summaryNoKey = noKey.summary.providers.find((p) => p.id === "custom.nokey");
  check(
    "新 provider 不带 apiKey：keyAction kept，auth.json 不新增条目，摘要 key none",
    noKey.changed.keyAction === "kept" &&
      summaryNoKey?.key?.configured === false &&
      summaryNoKey?.key?.source === "none" &&
      authNow === authBeforeNoKey &&
      !JSON.parse(authNow)["custom.nokey"],
  );
}

// clearKey 清 auth + models.apiKey
{
  const cur = readPiModelConfig({ agentDir: wdir, env: {} });
  const cleared = writePiGateway({
    agentDir: wdir,
    env: {},
    rev: cur.rev,
    provider: "custom.existing",
    baseUrl: "http://127.0.0.1:6000",
    clearKey: true,
  });
  const modelsNow = JSON.parse(readText(wdir, "models.json"));
  const authNow = JSON.parse(readText(wdir, "auth.json"));
  const summaryExisting = cleared.summary.providers.find((p) => p.id === "custom.existing");
  check(
    "clearKey:true：keyAction cleared，auth 条目删除、models.apiKey 删除，其它字段/provider 保留",
    cleared.changed.keyAction === "cleared" &&
      !("custom.existing" in authNow) &&
      authNow["other.provider"]?.key === OTHER_SECRET &&
      !("apiKey" in modelsNow.providers["custom.existing"]) &&
      modelsNow.providers["custom.existing"]?.baseUrl === "http://127.0.0.1:6000" &&
      modelsNow.providers["custom.existing"]?.compat?.supportsStore === true &&
      modelsNow.providers["custom.existing"]?.customField === 42 &&
      modelsNow.providers["custom.existing"]?.models?.[0]?.id === "old-model" &&
      modelsNow.unknownTop?.keep === true &&
      summaryExisting?.key?.configured === false &&
      summaryExisting?.key?.source === "none" &&
      summaryExisting?.auth?.kind === "none",
  );
}

// ==========================================================================
// 5) writePiGateway 阴控（字段校验 400/404 / rev 冲突 409 / 不写盘）
// ==========================================================================
{
  const cur = readPiModelConfig({ agentDir: wdir, env: {} });
  const modelsRaw = readText(wdir, "models.json");
  const authRaw = readText(wdir, "auth.json");
  const backupsModels = listBackups(wdir, "models.json").length;
  const backupsAuth = listBackups(wdir, "auth.json").length;
  const base = { agentDir: wdir, env: {}, rev: cur.rev, provider: "custom.existing", baseUrl: "http://127.0.0.1:7000" };
  const cases = [
    ["provider 含空格", { ...base, provider: "bad id" }, 400, "pi_config_invalid"],
    ["provider 含 ../", { ...base, provider: "../escape" }, 400, "pi_config_invalid"],
    ["provider 超 64", { ...base, provider: "a".repeat(65) }, 400, "pi_config_invalid"],
    ["baseUrl ftp", { ...base, baseUrl: "ftp://example.com/v1" }, 400, "pi_config_invalid"],
    ["baseUrl user:pass@", { ...base, baseUrl: "http://user:pass@example.com/v1" }, 400, "pi_config_invalid"],
    ["baseUrl 空 userinfo @", { ...base, baseUrl: "http://@example.com/v1" }, 400, "pi_config_invalid"],
    ["baseUrl 超 2048", { ...base, baseUrl: `https://example.com/${"a".repeat(2048)}` }, 400, "pi_config_invalid"],
    ["baseUrl 空白", { ...base, baseUrl: "   " }, 400, "pi_config_invalid"],
    ["baseUrl 内嵌空白", { ...base, baseUrl: "http://example.com/a b" }, 400, "pi_config_invalid"],
    ["新 custom 缺 api/models", { ...base, provider: "custom.newmissing" }, 400, "pi_config_invalid"],
    ["新 custom 缺 models", { ...base, provider: "custom.newmissing", api: "openai-completions" }, 400, "pi_config_invalid"],
    ["新 custom 缺 api", { ...base, provider: "custom.newmissing", models: [{ id: "m" }] }, 400, "pi_config_invalid"],
    ["新 custom models 空数组", { ...base, provider: "custom.newmissing", api: "openai-completions", models: [] }, 400, "pi_config_invalid"],
    ["新 custom models 缺 id", { ...base, provider: "custom.newmissing", api: "openai-completions", models: [{}] }, 400, "pi_config_invalid"],
    ["新 custom models id 空串", { ...base, provider: "custom.newmissing", api: "openai-completions", models: [{ id: " " }] }, 400, "pi_config_invalid"],
    ["新 custom models 非对象项", { ...base, provider: "custom.newmissing", api: "openai-completions", models: ["m"] }, 400, "pi_config_invalid"],
    ["未知非 custom provider", { ...base, provider: "notcustom", api: "openai-completions", models: [{ id: "m" }] }, 404, "pi_provider_not_found"],
    ["apiKey 空串", { ...base, apiKey: "" }, 400, "pi_config_invalid"],
    ["apiKey 空白串", { ...base, apiKey: "   \t " }, 400, "pi_config_invalid"],
    ["apiKey 非字符串", { ...base, apiKey: 123 }, 400, "pi_config_invalid"],
    ["apiKey 含 NUL", { ...base, apiKey: "sk-a\u0000b" }, 400, "pi_config_invalid"],
    ["apiKey 超 8192", { ...base, apiKey: "a".repeat(8193) }, 400, "pi_config_invalid"],
    ["apiKey + clearKey 互斥", { ...base, apiKey: "sk-x", clearKey: true }, 400, "pi_config_invalid"],
    ["clearKey 非布尔", { ...base, clearKey: "yes" }, 400, "pi_config_invalid"],
    ["clearKey null", { ...base, clearKey: null }, 400, "pi_config_invalid"],
    ["api 空白", { ...base, api: "   " }, 400, "pi_config_invalid"],
    ["已有 provider models 空数组", { ...base, models: [] }, 400, "pi_config_invalid"],
    ["已有 provider models 坏项", { ...base, models: [{ id: "" }] }, 400, "pi_config_invalid"],
    ["旧 rev 冲突", { ...base, rev: `sha256:${"0".repeat(64)}` }, 409, "pi_config_conflict"],
    ["缺 rev", { ...base, rev: undefined }, 409, "pi_config_conflict"],
  ];
  for (const [label, opts, status, code] of cases) {
    const err = expectHttp(`write 阴控（${label}）`, () => writePiGateway(opts), status, code);
    check(`write 阴控（${label}）不泄 key`, !err || !String(err.message).includes("sk-x"));
  }
  check(
    "所有写阴控失败后磁盘未变、无新备份",
    readText(wdir, "models.json") === modelsRaw &&
      readText(wdir, "auth.json") === authRaw &&
      listBackups(wdir, "models.json").length === backupsModels &&
      listBackups(wdir, "auth.json").length === backupsAuth,
  );
}

// 坏 JSON 不覆盖（无备份/无写）
{
  const cdir = mk("write-corrupt");
  const badModels = '{"sk-corrupt-secret-999":';
  const keepAuth = JSON.stringify({ other: { type: "api_key", key: "sk-keep-888" } });
  writeText(cdir, "models.json", badModels);
  writeText(cdir, "auth.json", keepAuth);
  const err = expectHttp(
    "写坏 JSON models.json",
    () =>
      writePiGateway({
        agentDir: cdir,
        rev: "sha256:deadbeef",
        provider: "custom.gw",
        baseUrl: "https://gw.example/v1",
        api: "openai-completions",
        models: [{ id: "m" }],
        apiKey: "sk-new-secret",
      }),
    409,
    "pi_config_corrupt",
  );
  check(
    "坏 JSON 不覆盖：models/auth 原文不变、不生成 .bak、错误消息不含内容",
    readText(cdir, "models.json") === badModels &&
      readText(cdir, "auth.json") === keepAuth &&
      listBackups(cdir, "models.json").length === 0 &&
      listBackups(cdir, "auth.json").length === 0 &&
      err &&
      !String(err.message).includes("sk-corrupt-secret-999"),
  );
  const cdir2 = mk("write-corrupt-auth");
  const goodModels = JSON.stringify({ providers: { "custom.a": { baseUrl: "http://127.0.0.1:1" } } });
  const badAuth = '{"sk-auth-corrupt-777":';
  writeText(cdir2, "models.json", goodModels);
  writeText(cdir2, "auth.json", badAuth);
  expectHttp(
    "写坏 JSON auth.json",
    () =>
      writePiGateway({
        agentDir: cdir2,
        rev: computeConfigRev({ modelsText: goodModels, authText: badAuth }),
        provider: "custom.a",
        baseUrl: "http://127.0.0.1:2",
        clearKey: true,
      }),
    409,
    "pi_config_corrupt",
  );
  check(
    "auth.json 坏 JSON 同样不覆盖 models/auth",
    readText(cdir2, "models.json") === goodModels && readText(cdir2, "auth.json") === badAuth && listBackups(cdir2, "auth.json").length === 0,
  );
}

// 符号链接写目标 → 403 path_not_allowed
{
  const sdir = mk("write-symlink");
  const outside = path.join(ROOT, "outside-write.json");
  const outsideText = JSON.stringify({ providers: {} });
  fs.writeFileSync(outside, outsideText);
  fs.symlinkSync(outside, path.join(sdir, "models.json"));
  expectHttp(
    "写 models.json 符号链接",
    () =>
      writePiGateway({
        agentDir: sdir,
        rev: "sha256:whatever",
        provider: "custom.gw",
        baseUrl: "https://gw.example/v1",
        api: "openai-completions",
        models: [{ id: "m" }],
      }),
    403,
    "path_not_allowed",
  );
  check("符号链接目标未被改写", fs.readFileSync(outside, "utf8") === outsideText && listBackups(sdir, "models.json").length === 0);
}

// ==========================================================================
// 6) 路由端到端（临时 hub，不 spawn pi）
// ==========================================================================
const ROUTE_SECRET = "sk-route-secret-PPP555666777";
const ROUTE_NEW_SECRET = "sk-route-new-QQQ888999000";
writeJson(ROUTE_AGENT, "models.json", {
  $schema: "https://pi.dev/schemas/models.schema.json",
  providers: {
    "custom.routegw": {
      name: "Route GW",
      baseUrl: "http://127.0.0.1:4000",
      api: "openai-completions",
      models: [{ id: "r1" }, { id: "r2" }],
    },
  },
});
writeJson(ROUTE_AGENT, "auth.json", { "custom.routegw": { type: "api_key", key: ROUTE_SECRET } });
writeJson(ROUTE_AGENT, "settings.json", { defaultProvider: "custom.routegw", defaultModel: "r1" });

/** 模拟反向代理/远端来源：回环对端 + 代理头 ⇒ 普通 login cookie 不是 operator。 */
const REMOTE_HEADERS = { "x-forwarded-for": "203.0.113.9" };
const withRemote = (headers = {}) => ({ ...headers, ...REMOTE_HEADERS });

async function bootHub(create = createHubServer) {
  const hub = create({
    fetchJson: async () => ({ tag_name: "v0.0.0" }),
    admin: { env: { PI_HUB_ALLOW_SELF_UPDATE: "0" }, exit: () => {}, spawnImpl: () => ({ on() {}, unref() {} }) },
  });
  const address = await hub.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${address.port}`;
  const login = await fetch(`${base}/v1/web/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: hub.token }),
  });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
  const call = async (method, apiPath, { headers = {}, body, rawBody } = {}) => {
    const res = await fetch(base + apiPath, {
      method,
      headers,
      body: rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    return { status: res.status, body: parsed, text };
  };
  const csrfRes = await call("GET", "/v1/web/csrf", { headers: { cookie } });
  const cookieHeaders = { cookie, "x-pi-csrf": csrfRes.body?.csrf ?? "", "content-type": "application/json" };
  return { hub, base, cookie, cookieHeaders, call };
}

const { hub, base, cookie, cookieHeaders, call } = await bootHub();
try {
  // 6.1 未授权 / operator 门 / CSRF
  const noAuthGet = await call("GET", "/v1/pi/model-config", { headers: {} });
  const noAuthPut = await call("PUT", "/v1/pi/model-config/gateway", { headers: { "content-type": "application/json" }, body: {} });
  check("路由：无凭据 GET/PUT ⇒ 401 unauthorized", noAuthGet.status === 401 && noAuthGet.body?.error?.code === "unauthorized" && noAuthPut.status === 401, `${noAuthGet.status}/${noAuthPut.status}`);

  const modelsBeforeDenied = readText(ROUTE_AGENT, "models.json");
  const remoteGet = await call("GET", "/v1/pi/model-config", { headers: withRemote({ cookie }) });
  const remotePut = await call("PUT", "/v1/pi/model-config/gateway", { headers: withRemote(cookieHeaders), body: { rev: "x", provider: "custom.routegw", baseUrl: "http://127.0.0.1:1" } });
  check(
    "路由：远端 viewer cookie GET/PUT ⇒ 403 operator_required 且文件未变",
    remoteGet.status === 403 && remoteGet.body?.error?.code === "operator_required" && remotePut.status === 403 && remotePut.body?.error?.code === "operator_required" && readText(ROUTE_AGENT, "models.json") === modelsBeforeDenied,
    `${remoteGet.status}/${remotePut.status}`,
  );

  const noCsrf = await call("PUT", "/v1/pi/model-config/gateway", { headers: { cookie, "content-type": "application/json" }, body: { rev: "x", provider: "custom.routegw", baseUrl: "http://127.0.0.1:1" } });
  const wrongCsrf = await call("PUT", "/v1/pi/model-config/gateway", { headers: { cookie, "x-pi-csrf": "wrong", "content-type": "application/json" }, body: { rev: "x", provider: "custom.routegw", baseUrl: "http://127.0.0.1:1" } });
  check(
    "路由：cookie 写缺/错 CSRF ⇒ 403 csrf 且文件未变",
    noCsrf.status === 403 && noCsrf.body?.error?.code === "csrf" && wrongCsrf.status === 403 && wrongCsrf.body?.error?.code === "csrf" && readText(ROUTE_AGENT, "models.json") === modelsBeforeDenied,
    `${noCsrf.status}/${wrongCsrf.status}`,
  );

  // 6.2 primary / local cookie / device token 正控
  const bearer = { authorization: `Bearer ${hub.token}`, "content-type": "application/json" };
  const primaryGet = await call("GET", "/v1/pi/model-config", { headers: bearer });
  const primarySummary = primaryGet.body;
  check(
    "路由：主令牌 GET 200 脱敏摘要（defaults/provider/key source），响应无 key 明文",
    primaryGet.status === 200 &&
      primarySummary?.ok === true &&
      primarySummary?.defaults?.provider === "custom.routegw" &&
      primarySummary?.defaults?.model === "r1" &&
      primarySummary?.providers?.find((p) => p.id === "custom.routegw")?.key?.source === "auth" &&
      /^sha256:[0-9a-f]{64}$/.test(primarySummary?.rev ?? "") &&
      !primaryGet.text.includes(ROUTE_SECRET) &&
      !/sk-/.test(primaryGet.text),
    `${primaryGet.status}`,
  );

  const localCookieGet = await call("GET", "/v1/pi/model-config", { headers: { cookie } });
  check("路由：本机回环 login cookie 默认 operator ⇒ GET 200", localCookieGet.status === 200 && localCookieGet.body?.ok === true, `${localCookieGet.status}`);

  // 设备令牌（走配对 API；不写真实 config 之外的东西，临时 CONFIG）
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const publicKeyB64 = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const pairReq = await fetch(`${base}/v1/pair/request`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "路由测试设备", platform: "test", publicKey: publicKeyB64 }),
  });
  const pairBody = await pairReq.json();
  const approve = await fetch(`${base}/v1/pair/approve`, {
    method: "POST",
    headers: { authorization: `Bearer ${hub.token}`, "content-type": "application/json" },
    body: JSON.stringify({ code: pairBody.code }),
  });
  const approvedBody = await approve.json();
  const deviceHeaders = { authorization: `Bearer ${approvedBody.token}`, "content-type": "application/json" };
  const deviceGet = await call("GET", "/v1/pi/model-config", { headers: deviceHeaders });
  const deviceRev = deviceGet.body?.rev;
  const devicePut = await call("PUT", "/v1/pi/model-config/gateway", {
    headers: deviceHeaders,
    body: { rev: deviceRev, provider: "custom.routegw", baseUrl: "http://127.0.0.1:4100" },
  });
  check(
    "路由：设备令牌 GET 200 + PUT 200（keyAction kept），响应无 key 明文、rev 变化",
    deviceGet.status === 200 &&
      deviceGet.body?.ok === true &&
      devicePut.status === 200 &&
      devicePut.body?.ok === true &&
      devicePut.body?.changed?.keyAction === "kept" &&
      devicePut.body?.changed?.baseUrl === "http://127.0.0.1:4100" &&
      devicePut.body?.rev !== deviceRev &&
      !deviceGet.text.includes(ROUTE_SECRET) &&
      !devicePut.text.includes(ROUTE_SECRET) &&
      !/sk-/.test(devicePut.text),
    `${deviceGet.status}/${devicePut.status}`,
  );

  // primary PUT 新 provider + apiKey
  const revBeforePrimaryPut = devicePut.body.rev;
  const primaryPut = await call("PUT", "/v1/pi/model-config/gateway", {
    headers: bearer,
    body: {
      rev: revBeforePrimaryPut,
      provider: "custom.routenew",
      baseUrl: "https://route-new.example/v1",
      apiKey: ROUTE_NEW_SECRET,
      api: "openai-completions",
      models: [{ id: "n1" }],
    },
  });
  const routeAuthAfter = JSON.parse(readText(ROUTE_AGENT, "auth.json"));
  const routeModelsAfter = JSON.parse(readText(ROUTE_AGENT, "models.json"));
  check(
    "路由：主令牌 PUT 新 custom provider 200 + changed set + 磁盘落盘（0600/备份）+ 响应无明文",
    primaryPut.status === 200 &&
      primaryPut.body?.ok === true &&
      primaryPut.body?.changed?.provider === "custom.routenew" &&
      primaryPut.body?.changed?.keyAction === "set" &&
      primaryPut.body?.providers?.find((p) => p.id === "custom.routenew")?.key?.source === "auth" &&
      routeAuthAfter["custom.routenew"]?.key === ROUTE_NEW_SECRET &&
      routeModelsAfter.providers["custom.routenew"]?.api === "openai-completions" &&
      routeModelsAfter.providers["custom.routegw"]?.baseUrl === "http://127.0.0.1:4100" &&
      routeModelsAfter.$schema === "https://pi.dev/schemas/models.schema.json" &&
      modeOf(path.join(ROUTE_AGENT, "auth.json")) === 0o600 &&
      listBackups(ROUTE_AGENT, "auth.json").length >= 1 &&
      !primaryPut.text.includes(ROUTE_NEW_SECRET) &&
      !/sk-/.test(primaryPut.text),
    `${primaryPut.status}`,
  );

  // 6.3 错误映射（conflict / invalid / invalid_json / body 非对象）
  const conflict = await call("PUT", "/v1/pi/model-config/gateway", {
    headers: bearer,
    body: { rev: `sha256:${"0".repeat(64)}`, provider: "custom.routegw", baseUrl: "http://127.0.0.1:9999" },
  });
  const invalid = await call("PUT", "/v1/pi/model-config/gateway", {
    headers: bearer,
    body: { rev: primaryPut.body?.rev, provider: "bad id", baseUrl: "https://x.example/v1" },
  });
  const badJson = await call("PUT", "/v1/pi/model-config/gateway", { headers: bearer, rawBody: "{" });
  const arrayBody = await call("PUT", "/v1/pi/model-config/gateway", { headers: bearer, rawBody: "[]" });
  check(
    "路由：旧 rev ⇒ 409 pi_config_conflict；坏 provider ⇒ 400 pi_config_invalid；非 JSON ⇒ 400 invalid_json；数组 body ⇒ 400 pi_config_invalid",
    conflict.status === 409 &&
      conflict.body?.error?.code === "pi_config_conflict" &&
      invalid.status === 400 &&
      invalid.body?.error?.code === "pi_config_invalid" &&
      badJson.status === 400 &&
      badJson.body?.error?.code === "invalid_json" &&
      arrayBody.status === 400 &&
      arrayBody.body?.error?.code === "pi_config_invalid",
    `${conflict.status}/${invalid.status}/${badJson.status}/${arrayBody.status}`,
  );

  // 6.4 每身份写限速 10/min（设备桶：前面已用 1 次；再打 9 次无效写，11 次时应 429）
  let rateStatuses = [];
  for (let i = 0; i < 9; i++) {
    const res = await call("PUT", "/v1/pi/model-config/gateway", {
      headers: deviceHeaders,
      body: { rev: `sha256:${"0".repeat(64)}`, provider: "custom.routegw", baseUrl: "http://127.0.0.1:9999" },
    });
    rateStatuses.push(res.status);
  }
  const limited = await call("PUT", "/v1/pi/model-config/gateway", {
    headers: deviceHeaders,
    body: { rev: `sha256:${"0".repeat(64)}`, provider: "custom.routegw", baseUrl: "http://127.0.0.1:9999" },
  });
  check(
    "路由：每身份写限速 10/min ⇒ 第 11 次 429 rate_limited（前 9 次 409 不计错）",
    rateStatuses.every((s) => s === 409) && limited.status === 429 && limited.body?.error?.code === "rate_limited",
    `before=${rateStatuses.join(",")} limited=${limited.status}`,
  );

  // 6.5 坏 JSON 路由映射（GET/PUT 都是 409 pi_config_corrupt 且不覆盖）
  const modelsSnapshot = readText(ROUTE_AGENT, "models.json");
  const badRouteModels = '{"sk-route-corrupt-111":';
  writeText(ROUTE_AGENT, "models.json", badRouteModels);
  const corruptGet = await call("GET", "/v1/pi/model-config", { headers: bearer });
  const corruptPut = await call("PUT", "/v1/pi/model-config/gateway", {
    headers: bearer,
    body: { rev: "sha256:x", provider: "custom.routegw", baseUrl: "http://127.0.0.1:1" },
  });
  check(
    "路由：models.json 坏 JSON ⇒ GET/PUT 409 pi_config_corrupt，文件不被覆盖、响应/错误无 secret",
    corruptGet.status === 409 &&
      corruptGet.body?.error?.code === "pi_config_corrupt" &&
      corruptPut.status === 409 &&
      corruptPut.body?.error?.code === "pi_config_corrupt" &&
      readText(ROUTE_AGENT, "models.json") === badRouteModels &&
      !corruptGet.text.includes("sk-route-corrupt-111") &&
      !corruptPut.text.includes("sk-route-corrupt-111"),
    `${corruptGet.status}/${corruptPut.status}`,
  );
  writeText(ROUTE_AGENT, "models.json", modelsSnapshot);
} finally {
  await hub.close().catch(() => {});
}

// ==========================================================================
// 7) --selftest：变异实现副本 ⇒ 对应断言必红
// ==========================================================================
if (SELFTEST) {
  const editFile = (dir, rel, mutate) => {
    const file = path.join(dir, rel);
    const source = fs.readFileSync(file, "utf8");
    const mutated = mutate(source);
    if (mutated === source) return false;
    fs.writeFileSync(file, mutated);
    return true;
  };
  async function mutateAndProbe(label, mutate, probe) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-pi-config-mut-"));
    try {
      fs.cpSync(SRC, path.join(dir, "src"), { recursive: true });
      fs.copyFileSync(path.join(HUB, "package.json"), path.join(dir, "package.json"));
      const modules = path.join(HUB, "node_modules");
      if (fs.existsSync(modules)) fs.symlinkSync(modules, path.join(dir, "node_modules"), "dir");
      if (!mutate(dir)) throw new Error(`${label}：变异锚点不命中`);
      const mod = await import(pathToFileURL(path.join(dir, "src", "pi-config.mjs")).href);
      const out = await probe(mod);
      check(`阴控：${label} ⇒ 对应断言必红`, out.red === true, out.detail ?? "");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  await mutateAndProbe(
    "provider id 校验放开（bad id 不再 400 pi_config_invalid）",
    (dir) =>
      editFile(dir, "src/pi-config.mjs", (src) =>
        src.includes("  return PROVIDER_ID_RE.test(id) ? id : null;") ? src.replace("  return PROVIDER_ID_RE.test(id) ? id : null;", "  return id;") : src,
      ),
    async (mod) => {
      const d = mk("mut-provider");
      writeJson(d, "models.json", { providers: { "custom.a": { baseUrl: "http://127.0.0.1:1" } } });
      const rev = mod.computeConfigRev({ modelsText: readText(d, "models.json"), authText: null });
      let err = null;
      try {
        mod.writePiGateway({ agentDir: d, rev, provider: "bad id", baseUrl: "https://x.example/v1" });
      } catch (e) {
        err = e;
      }
      const ok = err && err.status === 400 && err.code === "pi_config_invalid";
      return { red: !ok, detail: err ? `status=${err.status} code=${err.code}` : "no error" };
    },
  );

  await mutateAndProbe(
    "摘要泄出 key 明文（auth.raw）",
    (dir) =>
      editFile(dir, "src/pi-config.mjs", (src) =>
        src.includes("    auth: { kind: auth.kind, ready: auth.ready },")
          ? src.replace("    auth: { kind: auth.kind, ready: auth.ready },", "    auth: { kind: auth.kind, ready: auth.ready, raw: authEntry?.key ?? null },")
          : src,
      ),
    async (mod) => {
      const d = mk("mut-leak");
      const secret = "sk-mut-leak-123";
      writeJson(d, "models.json", { providers: { "custom.a": { baseUrl: "http://127.0.0.1:1" } } });
      writeJson(d, "auth.json", { "custom.a": { type: "api_key", key: secret } });
      const summary = mod.readPiModelConfig({ agentDir: d, env: {} });
      return { red: JSON.stringify(summary).includes(secret), detail: "secret leak scan" };
    },
  );

  await mutateAndProbe(
    "去掉符号链接闸（models.json symlink 不再 403 path_not_allowed）",
    (dir) =>
      editFile(dir, "src/pi-config.mjs", (src) => {
        const next = src.split("if (lst.isSymbolicLink()) {").join("if (false) {");
        return next === src ? src : next;
      }),
    async (mod) => {
      const d = mk("mut-symlink");
      const outside = path.join(ROOT, "mut-outside.json");
      fs.writeFileSync(outside, "{}");
      fs.symlinkSync(outside, path.join(d, "models.json"));
      let err = null;
      try {
        mod.readPiModelConfig({ agentDir: d, env: {} });
      } catch (e) {
        err = e;
      }
      return { red: !(err && err.status === 403 && err.code === "path_not_allowed"), detail: err ? `status=${err.status} code=${err.code}` : "no error" };
    },
  );
}

try {
  fs.rmSync(ROOT, { recursive: true, force: true });
} catch {
  /* 清理失败不影响结论 */
}

if (failures > 0) {
  console.log(`PI-CONFIG: FAIL（${failures} 条失败）`);
  process.exit(1);
}
console.log("PI-CONFIG: OK");
