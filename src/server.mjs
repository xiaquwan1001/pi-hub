import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  AGENT_DIR,
  AUTH_DISABLED,
  CONFIG_DIR,
  HEARTBEAT_MS,
  HOME,
  HOST,
  IDLE_MS,
  PI_BIN,
  PORT,
  SESSIONS_DIR,
  UPLOAD_DIR,
  ensureToken,
  readToken,
} from "./config.mjs";
import { HISTORY_PAGE_DEFAULT, PREVIEW_MAX, activeHistoryMessages, buildMarks, contentUpdatedAtMs, countersFromMessages, countThinkingBlocks, customMessageContentText, danglingToolCallWarnings, findSession, hasLiveContent, invalidateSessionScan, isMeaningfulLiveSession, listSessions, matchesSessionQuery, normalizeSessionQuery, piChildIds, piParentOf, projectMessageBlocks, readHistory, readHistoryWindowed, readSessionRecords, sanitizeTreeEntryForWire, sessionSelection, sliceHistoryAround, sliceHistoryPage, sortSessionRows, treeLandingOf, workspaceDirExists } from "./sessions-index.mjs";
import { SESSION_SEARCH, decodeSearchCursor, normalizeSearchQuery, parseSearchScope, runSessionSearchSingleFlight, searchNeedsBody, searchSessions } from "./session-search.mjs";
import { attachmentsOf, removeUploadFiles, tailAttachmentPaths } from "./attachments.mjs";
import { findSessionFileById, livePlan, ownerLockHeld, ownerUnavailableMessage, readOwner, waitOwnerLockFree } from "./session-owner.mjs";
import { externalLiveOwners } from "./external-sessions.mjs";
import { HttpError, Registry } from "./registry.mjs";
import { ownerConflict, setHubBaseUrl } from "./pi-session.mjs";
import { SUBAGENTS_STEER_COMMAND, createAttachRelayServer, createPluginBoundary, encodeSubagentSteer, relaySummaryOf } from "./plugin-boundary/index.mjs";
import { effectiveLeafIdFromRecords } from "./attached-session.mjs";
import { aggregateWorkspaces, normalizeWorkspacePath } from "./workspaces.mjs";
import { AUTO_STATUS, LIVENESS, livenessOf, workingStateOf } from "./auto-status.mjs";
import { INACTIVE_FILE, readInactiveState, setInactive, writeInactiveState } from "./workspace-inactive.mjs";
import {
  INACTIVE_FILE as SESSIONS_INACTIVE_FILE,
  isInactive as isSessionInactive,
  readInactiveState as readSessionInactiveState,
  setInactive as setSessionInactiveState,
  writeInactiveState as writeSessionInactiveState,
} from "./session-inactive.mjs";
import { forgetSessionName, nameCheckpoint, saveSessionName } from "./session-names.mjs";
import { agentActions, subagentChildIndex, subagentSummary, STEERABLE_RUN_STATES, DEFAULT_AGENT_LIMIT, MAX_AGENT_LIMIT } from "./subagent-runs.mjs";
import { listModels, rpcOnce } from "./rpc-once.mjs";
import { extensionPaths, extensionsMode, isSessionExtensions, piArgs } from "./pi-args.mjs";
import { PairingStore, publicDevice, requireSignature } from "./pairing.mjs";
import { mimeForFile, serveStatic, webEnabled, webRoot } from "./static.mjs";
// 协议版本（`/v1/health.protocolVersion`）：真源是 `protocol/endpoints.json`，此处由门禁对齐。
import { PROTOCOL_CAPABILITIES, PROTOCOL_VERSION } from "./protocol.mjs";
import { createWebSurface } from "./web-surface.mjs";
import { contentDisposition, etagFor, listFiles, rangeFor, resolveDownloadRoot, resolveListRoot } from "./files.mjs";
import { WebAuth, clearSessionCookie, handleWebSessionRevoke, handleWebSessionsList, isSecureRequest, sessionCookie } from "./web-auth.mjs";
import { createOtpStore } from "./otp.mjs";
import { base32Decode, verifyTotp } from "./totp.mjs";
import { isLocalRequest, parseTrustProxyEnv, resolveClientIp, resolveProxyIdentity } from "./proxy-auth.mjs";
import { allowCidrsCoverLoopback, allowCidrsFromEnv, isPeerAllowed } from "./net-allow.mjs";
import { HUB_VERSION, UpdateChecker } from "./update-check.mjs";
import { AdminControl, RESTART_EXIT_DELAY_MS, readPackageVersion, readWebAssetsVersion, versionSkewSnapshot } from "./admin.mjs";
import { createAutoUpdateScheduler } from "./auto-update.mjs";
import { probeInterfaces, reachPlan } from "./reach.mjs";
import { createPublicEntryCache } from "./public-url.mjs";
import { readTlsConfig } from "./tls.mjs";
import {
  QUEUE_KINDS,
  QueueOpError,
  applyQueueMove,
  applyQueueRemove,
  applyQueueUpdate,
  normalizeQueue,
  queueMoveNoop,
  queueResubmitPlan,
  reconcileItems,
} from "./queue-ops.mjs";
import {
  appendQueueItems,
  attachQueueShadow,
  beginQueueHold,
  endQueueHold,
  ensureQueueState,
  externalQueueItems,
  lookupQueueOp,
  publishQueueFrame,
  queueEquals,
  queueFromItems,
  queueItemsEqualSnapshot,
  queueKnownImages,
  queueKnownTexts,
  queueOpResponse,
  queueSnapshot,
  queueStateOf,
  recordQueueUserText,
  rememberQueueOp,
} from "./queue-shadow.mjs";
import { acquireQueueLock, withQueueLock } from "./queue-lock.mjs";
import { piVersionSnapshot, startPiVersionRefresh } from "./pi-version.mjs";
import {
  checkNativeCommand,
  mapCompactFailure,
  mergeCommands,
  parseExtensionCommand,
  parseNativeSlash,
  runNativeCommand,
} from "./native-commands.mjs";
import { isModelRef, isThinkingLevel, MAX_MAX_LIVE, MIN_MAX_LIVE, normalizeMaxLive, readSettings, resolveMaxLive, saveSettings } from "./settings.mjs";
import { readPiModelConfig, writePiGateway } from "./pi-config.mjs";
import { deriveSessionState } from "./session-state.mjs";
import { createWriteFenceController } from "./update-fence.mjs";
import { grantOpsClient, isOpsOperator, isOpsReadOnlyAdminOpen, opsClientKeyOfCookie } from "./ops-auth.mjs";
import { errorEnvelopeExtra, retryAfterHeaders } from "./error-envelope.mjs";
import { sessionsDigest } from "./global-cursor.mjs";
import { createPromptIdempotency } from "./prompt-idem.mjs";
import { authIdempotencyKey, createSessionCreateIdempotency } from "./session-create-idem.mjs";
import { handedOffTo, hubChildIds, hubParentOf, linkFork, sessionLineage } from "./handoff-lineage.mjs";
import { sessionTokenAllows, verifySessionToken } from "./session-token.mjs";
import { commandAuditRecord, writeCommandAudit } from "./command-audit.mjs";
import { localDayStartMs, realpathSafe as usageRealpathSafe, usageToday } from "./usage.mjs";
import { buildSessionExportText, exportExtension, normalizeExportFormat } from "./session-export.mjs";

const MAX_BODY = 16 * 1024 * 1024; // prompt 里带 base64 图片
// /v1/workspace?list=1 一级列举上限：目录可能有几万条（node_modules），联想只需要前几百。
const WORKSPACE_LIST_MAX = 500;
const MAX_UPLOAD = 32 * 1024 * 1024;

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

/** 命令调用审计（D22 Phase 3 / Q7）：只记元数据，不记参数原文/秘密。 */
function auditCommandCall(input) {
  const record = commandAuditRecord(input);
  log("command_audit", JSON.stringify(record));
  writeCommandAudit(record);
}

/**
 * 掩码/敏感 UI 答案传输门（承接原 sudo bridge 传输门口径）：TLS（`req.socket.encrypted`）或本机直连
 * （`isLocalRequest(req)`：回环地址且不带任何代理头）或显式逃生阀 `PI_HUB_ALLOW_PLAINTEXT_SUDO_PASSWORD=1`
 * （默认 off）。不满足即 fail-closed：不把答案写回 pi，并让 pending 以 cancelled 结算。
 */
export function maskedUiAnswerTransportAllowed(req) {
  if (req?.socket?.encrypted === true) return true;
  if (isLocalRequest(req)) return true;
  return String(process.env.PI_HUB_ALLOW_PLAINTEXT_SUDO_PASSWORD ?? "") === "1";
}

/**
 * 公网入口（Funnel / 反代）的发现缓存：/v1/reach 每次刷新都问一遍，
 * 但 `tailscale serve status` 是 spawn，60 s 内复用同一结果。
 */
const publicEntryFor = createPublicEntryCache({});

// API 响应一律 no-store；content-security-policy 只对 HTML/JS document 有意义，
// 由 src/static.mjs 的 serveStatic 下发（这里不重复加）。
function json(res, status, value, extraHeaders = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

function bearerToken(req) {
  const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "");
  return match ? match[1].trim() : null;
}

/** 登录失败延迟：只在路由层加，AUTH-1 的纯函数保持不阻塞（单测不被拖慢）。 */
const LOGIN_FAILURE_DELAY_MS = 250;
const OTP_RATE_LIMIT = 10;
const OTP_RATE_WINDOW_MS = 60 * 1000;
const TOTP_COUNTER_TTL_MS = 60 * 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 固定窗口限速：每 ip 每 windowMs 最多 limit 次；返回 true 表示本次被拒（不计数）。 */
function slidingWindowLimiter({ limit = OTP_RATE_LIMIT, windowMs = OTP_RATE_WINDOW_MS } = {}) {
  const hits = new Map();
  return (ip) => {
    const key = ip || "unknown";
    const now = Date.now();
    const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
    if (recent.length >= limit) {
      hits.set(key, recent);
      return true;
    }
    recent.push(now);
    hits.set(key, recent);
    return false;
  };
}

/** base32 secret → Buffer；坏值只停用 TOTP（绝不因此把用户挡在门外）。 */
function loadTotpSecret(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  try {
    const secret = base32Decode(text);
    if (secret.length) return secret;
    log("PI_HUB_TOTP_SECRET 为空密钥，TOTP 已停用");
  } catch (err) {
    log("PI_HUB_TOTP_SECRET 不是合法 base32，TOTP 已停用:", err.message);
  }
  return null;
}

/** 主令牌：恒时比较（长度也参与判定，行为与旧实现一致）。 */
function matchesPrimaryToken(given, token) {
  if (typeof given !== "string" || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token ?? "");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * 鉴权优先级（PLAN auth-simple §1.3）：主令牌（Bearer）> 设备令牌（只验 sha256）> Web 会话 cookie。
 * - 带了 Bearer 就只按 Bearer/设备令牌判（失败不回落 cookie，否则令牌错误会被静默降级）。
 * - 设备令牌默认只比 `sha256(token)` + 未吊销，**不要求任何签名头**；
 *   `PI_HUB_REQUIRE_SIGNATURE=1` 时才额外走旧的 `verifyDeviceSignature()`（ts/nonce/sig 齐全）。
 * - cookie 只承载「浏览器登录态」，因此非 GET/HEAD 必须再带 `x-pi-csrf`（与 cookie 绑定）。
 * 设备签名覆盖 SHA256(body)，所以调用前 req.rawBody 必须已就绪。
 */
function authenticate(req, token, rawBody, pairing, webAuth, { requireSignature: needSignature = false } = {}) {
  if (AUTH_DISABLED) return { ok: true, primary: true, device: null, via: "disabled" };
  const given = bearerToken(req);
  if (given) {
    if (matchesPrimaryToken(given, token)) return { ok: true, primary: true, device: null, via: "bearer" };
    const tokenVerdict = pairing.verifyDeviceToken(given);
    const signed = () =>
      pairing.verifyDeviceSignature({
        method: req.method ?? "GET",
        path: req.url ?? "/",
        headers: req.headers,
        rawBody,
        token: given,
      });
    if (!needSignature) {
      if (tokenVerdict.ok) return { ok: true, primary: false, device: tokenVerdict.device, via: "device" };
      // 会话窄令牌（`PI_HUB_TOKEN`，hub spawn pi 时注入）：只够调通用会话探活/建会话/投话/abort/续租。
      // 放在设备令牌之后：两种令牌撞车时以设备令牌（显式配对过）为准。
      const sessionVerdict = verifySessionToken(given);
      if (sessionVerdict.ok) {
        return { ok: true, primary: false, device: null, via: "session", scope: "session", sessionId: sessionVerdict.sessionId };
      }
      return { ok: false, code: tokenVerdict.code ?? "unauthorized", message: tokenVerdict.message ?? "unauthorized" };
    }
    // 强制签名模式（旧口径）：签名失败的错误码（replay/stale_timestamp/device_revoked）保持不变。
    const verdict = signed();
    if (!verdict.ok) return { ok: false, code: verdict.code, message: verdict.message };
    return { ok: true, primary: false, device: verdict.device, via: "device_signature" };
  }
  const cookie = webAuth.cookieValue(req);
  const web = webAuth.session(cookie);
  if (!web.ok) return { ok: false, code: "unauthorized", message: "unauthorized" };
  const method = (req.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD" && !webAuth.verifyCsrf(cookie, req.headers["x-pi-csrf"])) {
    return { ok: false, status: 403, code: "csrf", message: "x-pi-csrf header required" };
  }
  return { ok: true, primary: false, device: null, via: "cookie" };
}

/**
 * 管理面鉴权口径：主令牌或设备令牌，**不接受 cookie**（网页会话只读展示）。
 * 单独成函数是为了让每条路由第一行都是同一个判定，不靠人记。
 */
function tokenIdentity(auth) {
  return Boolean(auth.primary || auth.device);
}

function requireAdminToken(auth) {
  if (!tokenIdentity(auth)) {
    throw new HttpError(403, "primary token or device token required", "admin_requires_token");
  }
}

/** 请求入口一次性读完整 body：设备签名要算 SHA256(body)，鉴权前拿不到原文就没法验签。 */
async function bufferBody(req, max) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > max) throw new HttpError(413, "body too large", "body_too_large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function readRawBody(req, max = MAX_UPLOAD) {
  const body = req.rawBody ?? Buffer.alloc(0);
  if (body.length > max) throw new HttpError(413, "body too large", "body_too_large");
  return body;
}

function readJsonBody(req) {
  const raw = readRawBody(req, MAX_BODY);
  if (!raw.length) return {};
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid JSON body", "invalid_json");
  }
}


/** 把 RPC get_messages 的 content 数组规整成与会话文件相同的历史形状。 */
export function normalizeMessages(messages, limit = 0) {
  const out = [];
  // 与 `sessions-index.readHistory` 同一口径的顺序计数（两条来源的 blocks[] 必须能对齐）。
  let turnIndex = 0;
  let messageIndex = 0;
  for (const m of messages ?? []) {
    if (!m || !m.role) continue;
    if (m.role === "custom") continue; // get_messages 回落无树 ID/可核树，不新增 custom 通知展示
    if (m.role === "user") turnIndex += 1;
    else if (m.role === "assistant") messageIndex += 1;
    const content = Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content ?? "" }];
    const parts = [];
    const thinkingParts = [];
    const toolCalls = [];
    for (const b of content) {
      if (b?.type === "text" && b.text) parts.push(b.text);
      else if (b?.type === "thinking" && b.thinking) thinkingParts.push(b.thinking);
      else if (b?.type === "toolCall") {
        // 与 sessions-index.readHistory 同口径：pi 的 toolCall 块字段是 `arguments`（RPC get_messages 亦然）。
        toolCalls.push({ id: b.id, name: b.name, args: b.arguments ?? b.args ?? null });
      }
    }
    const ts = typeof m.timestamp === "number" ? new Date(m.timestamp).toISOString() : (m.timestamp ?? null);
    const msg = {
      entryId: m.id ?? null,
      role: m.role,
      text: parts.join("\n"),
      // 与会话文件路径（sessions-index.readHistory）同口径：思考正文回放给客户端「过程」折叠块。
      thinking: thinkingParts.join("\n"),
      toolCallId: m.toolCallId ?? null,
      // 与 sessions-index.readHistory 同口径：toolResult 行的工具名与失败标记。
      toolName: m.toolName ?? null,
      isError: m.isError === true,
      toolCalls,
      // 保序块（additive）：与文件路径同一个投影函数，旧客户端忽略。
      blocks: projectMessageBlocks(m, { turnIndex, messageIndex }),
      turnIndex,
      messageIndex,
      ts,
      usage: m.usage ?? null,
      model: m.model ?? null,
      provider: m.provider ?? null,
      durationMs: m.durationMs ?? null,
      stopReason: m.stopReason ?? null,
      errorMessage: m.errorMessage ?? null,
    };
    if (m.role === "user") {
      // additive `attachments[]`：/history 的 RPC 降级路径（get_messages）与文件口径同一投影。
      const attachments = attachmentsOf(m);
      if (attachments.length) msg.attachments = attachments;
    }
    out.push(msg);
  }
  return limit > 0 ? out.slice(-limit) : out;
}

let commandsCache = { at: 0, value: null };
/** 可发现的斜杠命令（扩展 / prompt 模板 / skill），缓存 5 分钟。 */
async function listCommands() {
  if (Date.now() - commandsCache.at < 5 * 60 * 1000 && commandsCache.value) return commandsCache.value;
  const data = await rpcOnce("get_commands", {}, { timeoutMs: 30000 });
  // 原样保留宿主行字段（含 additive 字段如 subcommands）：/v1/commands 只做纯透传。
  const commands = (data?.commands ?? []).map((c) => (c && typeof c === "object" ? { ...c } : c));
  commandsCache = { at: Date.now(), value: commands };
  return commands;
}

/** `GET /v1/subagents` 的能力位（与两端 `SUBAGENT_STEER_CAPABILITY` 同字，客户端按它开关 steer 输入框）。 */
const SUBAGENT_STEER_CAPABILITY = "subagent-steer";
/** steer 文本上限：与插件的 steer 请求校验同值（128 KiB）。 */
const MAX_STEER_TEXT_BYTES = 128 * 1024;

/**
 * 子代理 steer 的通道前提（判据只有一份，`caps` 位与 `409 server_no_steer` 共用）：
 * `listCommands()` 的命令表里有该 steer 命令名。缓存沿用 `listCommands()` 的 5 min，
 * 所以 5 s 轮询路径不会因此新增 spawn；取不到命令表（pi 缺席 / `PI_HUB_EXTENSIONS=off`）一律当「没有」。
 * @returns {Promise<boolean>}
 */
async function hasSubagentSteerCommand() {
  const commands = await listCommands().catch(() => null);
  if (!Array.isArray(commands)) return false;
  // pi 的命令名既可能带前导 `/` 也可能不带：只比名字本身，别让两种写法变成两个概念。
  // 命令来源：只认 plugin extension；同名 builtin/prompt/skill 不算（避免通用发现误报）。
  // 旧宿主命令表行可能没有 `source` 字段：缺失时保留兼容回退（仍按名字命中）。
  return commands.some((c) => {
    if (String(c?.name ?? "").replace(/^\/+/, "") !== SUBAGENTS_STEER_COMMAND) return false;
    return !Object.hasOwn(c, "source") || c.source === "extension";
  });
}

/** 目标会话的扩展口径快照（live/attach 同形；取不到返回 null）。 */
function sessionExtensionsSnapshot(session) {
  if (!session) return null;
  try {
    if (typeof session.extensionsSnapshot === "function") return session.extensionsSnapshot();
    return session.snapshot?.()?.extensions ?? null;
  } catch {
    return null;
  }
}

/** 目标会话是否显式禁用了扩展（per-session `extensions:"none"`）：禁用时 steer 命令不可能被加载。 */
function sessionExtensionsDisabled(session) {
  const ext = sessionExtensionsSnapshot(session);
  if (!ext || typeof ext !== "object") return false;
  return ext.mode === "none" || ext.requested === "none";
}

/**
 * 子代理 steer 通道可用性（判据只有一份：`caps`/`actions` 与 `409 server_no_steer` 共用）：
 * 命令表里有 extension 来源的 steer 命令，且目标会话没有 per-session 关闭扩展。
 * 缓存沿用 `listCommands()` 的 5 min（5 s 轮询不新增 spawn）；取不到命令表一律当「没有」。
 * @returns {Promise<boolean>}
 */
async function hasSubagentSteerChannel(session) {
  if (sessionExtensionsDisabled(session)) return false;
  return hasSubagentSteerCommand();
}

/** 只用于真正的新会话。草稿逐项优先；没有覆盖时不传启动参数，让 pi 解析自身配置。 */
function newSessionSelection(body = {}) {
  const { defaultModel, defaultThinkingLevel } = readSettings();
  if (body.thinkingLevel !== undefined && !isThinkingLevel(body.thinkingLevel)) {
    throw new HttpError(400, "invalid thinkingLevel", "invalid_session");
  }
  return {
    model: typeof body.model === "string" && body.model.trim() ? body.model : defaultModel,
    thinkingLevel: body.thinkingLevel ?? defaultThinkingLevel,
  };
}

let thinkingCache = null;
/** 只缓存同一对覆盖值的 pi 探测，不缓存 settings.json。返回原始配置供面板区分「跟随」和同值覆盖。 */
async function defaultThinking({ defaultModel, defaultThinkingLevel } = readSettings()) {
  const cached = thinkingCache?.value;
  if (cached && cached.defaultModel === defaultModel && cached.defaultThinkingLevel === defaultThinkingLevel &&
      Date.now() - thinkingCache.at < 5 * 60 * 1000) return cached;
  const opts = { timeoutMs: 30000, model: defaultModel, thinkingLevel: defaultThinkingLevel };
  const [state, levels] = await Promise.all([
    rpcOnce("get_state", {}, opts).catch(() => null),
    rpcOnce("get_available_thinking_levels", {}, opts).catch(() => null),
  ]);
  const model = state?.model;
  const probed = model?.provider && model.id ? `${model.provider}/${model.id}` : (model?.id ?? null);
  // pi 的 --model 可以模糊匹配；模型被移除后，不把近似项误报为已生效，也不缓存它的档位。
  const matches = !defaultModel || probed === defaultModel;
  const available = matches ? levels?.levels?.filter(isThinkingLevel) : null;
  const value = {
    defaultModel, defaultThinkingLevel,
    level: (matches ? state?.thinkingLevel : null) ?? defaultThinkingLevel ?? "medium",
    levels: available?.length ? available : ["off", "low", "medium", "high"],
    model: matches ? probed : null,
  };
  if (state && available?.length) thinkingCache = { at: Date.now(), value };
  return value;
}

async function saveSessionDefaults(body) {
  const patch = {};
  if (body?.defaultThinkingLevel !== undefined) {
    if (body.defaultThinkingLevel !== null && !isThinkingLevel(body.defaultThinkingLevel)) {
      throw new HttpError(400, "invalid defaultThinkingLevel", "invalid_settings");
    }
    patch.defaultThinkingLevel = body.defaultThinkingLevel;
  }
  if (body?.defaultModel !== undefined) {
    if (body.defaultModel !== null) {
      if (!isModelRef(body.defaultModel)) throw new HttpError(400, "expected provider/id", "invalid_settings");
      const models = await listModels().catch((err) => {
        throw new HttpError(503, `cannot list models: ${err.message}`, "models_unavailable");
      });
      if (!models.some(({ provider, id }) => `${provider}/${id}` === body.defaultModel)) {
        throw new HttpError(400, "unknown defaultModel", "invalid_settings");
      }
    }
    patch.defaultModel = body.defaultModel;
  }
  if (!Object.keys(patch).length) throw new HttpError(400, "session defaults required", "invalid_settings");
  try {
    saveSettings(patch);
  } catch (err) {
    throw new HttpError(400, err.message, "invalid_settings");
  }
  return defaultThinking();
}

const MAX_SESSIONS_LIMIT = 1000;
/**
 * 会话快照里的 `model` 是完整对象（id/name/provider/baseUrl…），
 * 但列表接口对外约定是字符串别名（客户端直接拿它做筛选/展示）。
 * 不转换时客户端 `JSONObject.optString("model")` 会拿到整段 JSON，
 * 底栏模型 chip 就变成「…/127.0.0.1」（实测）。
 */
function modelAlias(model) {
  if (!model) return null;
  if (typeof model === "string") return model;
  if (model.provider && model.id) return `${model.provider}/${model.id}`;
  return model.id ?? null;
}
/** pi 的会话 id 是 UUID（大小写不论）；用来把「文件名被误当 id」的 artifact 行筛掉。 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// 写保护：`/v1/health.sessionLock` 的取值
// ---------------------------------------------------------------------------

/**
 * 写保护的唯一真源是 `pi-session-integrity` 的 **owner 指针**（`session-integrity/owners/*.owner.json`）。
 * 键名 `sessionLock` 保留字符串形式（老客户端读它不会崩），值固定 `"owner"`；
 * 曾经那个带 `source`/`corePath` 字段的对象随内置锁退役一起删除。
 */
const WRITE_GUARD = "owner";

/**
 * `GET /v1/extensions` 的正文：当前进程拉 pi 时真正会加载的扩展。
 * 默认 mode: "all"（不传 --no-extensions，pi 自己发现扩展）；PI_HUB_EXTENSIONS=off ⇒ mode: "none"；
 * 显式路径 ⇒ mode: "explicit"（--no-extensions + 每个 -e，旧白名单语义）。
 * `extensions` 是 `-e` 显式列表（真源 pi-args.extensionPaths()）；extras 是除扩展之外的启动参数。
 */
function describeExtensions() {
  const mode = extensionsMode();
  const extensions = extensionPaths().map((p) => {
    try {
      if (!fs.statSync(p).isFile()) return { path: p, ok: false, error: "not a file" };
      return { path: p, ok: true };
    } catch (err) {
      return { path: p, ok: false, error: err.code === "ENOENT" ? "not found" : err.message };
    }
  });
  const args = piArgs({});
  const extras = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-e") {
      i++;
      continue;
    }
    extras.push(args[i]);
  }
  return {
    extensions,
    extras,
    source: process.env.PI_HUB_EXTENSIONS === undefined ? "default" : "env",
    mode,
  };
}

// ---------------------------------------------------------------------------
// GET /v1/plugins —— 主机侧 pi 资源的只读清单（契约见 PLAN §3）
// ---------------------------------------------------------------------------

/* 主机侧 pi 资源根统一由 config.mjs 解析（AGENT_DIR，见 E2）。 */
/** 每段最多返回多少条；超出时 host.truncated 标出段名。 */
const PLUGIN_SEGMENT_MAX = 200;
const EXTENSION_FILE_RE = /\.(?:ts|js|mjs|cjs)$/;

function safeStat(p, { lstat = false } = {}) {
  try {
    return lstat ? fs.lstatSync(p) : fs.statSync(p);
  } catch {
    return null;
  }
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Windows 的盘符/路径大小写不敏感，比较前统一小写（POSIX 上保持逐字比较，避免把不同目录混为一谈）。 */
function samePath(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function pathInside(root, real) {
  return samePath(real, root) || real.startsWith(root + path.sep);
}

/** pi 的扩展发现规则（docs/extensions.md）：`*.ts/js` 文件、含 `index.*` 的目录、`pi.extensions` 非空的包。 */
function isExtensionEntry(abs) {
  const stat = safeStat(abs);
  if (!stat) return false;
  if (stat.isFile()) return EXTENSION_FILE_RE.test(abs);
  if (!stat.isDirectory()) return false;
  if (["index.ts", "index.js", "index.mjs"].some((name) => safeStat(path.join(abs, name))?.isFile())) return true;
  const pkg = readJsonFile(path.join(abs, "package.json"));
  return Array.isArray(pkg?.pi?.extensions) && pkg.pi.extensions.length > 0;
}

/**
 * `agentDir/extensions/` 的一级条目。按 A4-P1-3 的两档判定：
 * 用户在这里声明的 symlink 允许 realpath 出界（`outsideAgentDir:true` + `realPath`），
 * 但只解析一跳、不递归、不跟随链中链；出界条目不会被当作路径泄露删掉，否则本机 7 条扩展全消失。
 */
function collectHostExtensions(root, errors) {
  const dir = path.join(AGENT_DIR, "extensions");
  const out = [];
  let dirents = [];
  try {
    dirents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const dirent of dirents) {
    if (dirent.name.startsWith(".")) continue;
    const abs = path.join(dir, dirent.name);
    if (!isExtensionEntry(abs)) continue; // 备份文件 / 无 entry 的目录不是扩展
    const link = safeStat(abs, { lstat: true })?.isSymbolicLink() ?? false;
    const stat = safeStat(abs);
    let realPath = null;
    if (link) {
      try {
        const target = path.resolve(dir, fs.readlinkSync(abs));
        // 链中链：只记录第一跳，不再展开（避免跟随攻击者链条）
        realPath = target;
      } catch {
        realPath = null;
      }
    } else {
      realPath = safeRealpath(abs);
    }
    if (realPath === null && stat) errors.push({ path: abs, error: "unresolvable path" });
    out.push({
      path: abs,
      name: dirent.name.replace(EXTENSION_FILE_RE, ""),
      kind: "local",
      exists: Boolean(stat),
      ok: Boolean(stat),
      mtime: stat ? stat.mtime.toISOString() : null,
      realPath,
      outsideAgentDir: realPath !== null && !pathInside(root, realPath),
    });
  }
  return out;
}

/** `npm:@scope/pkg@1.2.3` → `@scope/pkg`；非 npm: 源或空名返回 null。 */
function npmPackageNameOf(source) {
  if (typeof source !== "string" || !source.startsWith("npm:")) return null;
  const spec = source.slice(4);
  const at = spec.lastIndexOf("@");
  const name = at > 0 ? spec.slice(0, at) : spec;
  return name || null;
}

/** settings.json 的 `packages[]`：npm 包解析到 `agentDir/npm/node_modules`，本地路径相对 agentDir。 */
function resolvePackageDir(source) {
  const npmName = npmPackageNameOf(source);
  if (npmName) return path.join(AGENT_DIR, "npm", "node_modules", ...npmName.split("/"));
  if (/^(?:git|github|https?):/.test(source)) return null; // 远程源没有本地落地路径
  return path.resolve(AGENT_DIR, source);
}

/**
 * settingsPackages：声明项全保留（B1b）。`npm:`/远程源维持原逻辑，仅当 realpath 落在
 * agentDir 内才算存在；相对路径按 settings.json 所在目录解析，出界也保留并标
 * `path`/`realPath`/`outsideAgentDir`（与 extensions 同口径：只 realpath 一次、不递归）。
 */
function collectSettingsPackages(root, errors) {
  const file = path.join(AGENT_DIR, "settings.json");
  const settings = readJsonFile(file);
  const out = [];
  if (!settings) {
    if (safeStat(file)) errors.push({ path: file, error: "settings.json is not valid JSON" });
    return out;
  }
  const settingsDir = path.dirname(file);
  const list = Array.isArray(settings.packages) ? settings.packages : [];
  for (const raw of list) {
    const source = typeof raw === "string" ? raw : raw?.source;
    const scope = typeof raw === "object" && typeof raw?.scope === "string" ? raw.scope : "user";
    if (typeof source !== "string" || !source) {
      errors.push({ path: file, error: `invalid packages entry: ${JSON.stringify(raw)}` });
      continue;
    }
    const isNpm = source.startsWith("npm:");
    const isRemote = /^(?:git|github|https?):/.test(source);
    if (isNpm || isRemote) {
      const dir = resolvePackageDir(source);
      const real = dir ? safeRealpath(dir) : null;
      if (real && !pathInside(root, real)) continue; // npm 包仍严格限定在 agentDir 内
      out.push({ source, scope, exists: Boolean(real) });
      continue;
    }
    const abs = path.resolve(settingsDir, source);
    const real = safeRealpath(abs);
    const outsideAgentDir = real !== null && !pathInside(root, real);
    out.push({
      source,
      scope,
      exists: real !== null,
      path: abs,
      ...(real ? { realPath: real } : {}),
      outsideAgentDir,
    });
  }
  return out;
}

/** settings.json packages 里声明的 npm 包名（去 `npm:` 前缀与 `@version`）。 */
function declaredNpmPackageNames() {
  const settings = readJsonFile(path.join(AGENT_DIR, "settings.json"));
  const names = new Set();
  if (!settings) return names;
  const list = Array.isArray(settings.packages) ? settings.packages : [];
  for (const raw of list) {
    const source = typeof raw === "string" ? raw : raw?.source;
    const name = npmPackageNameOf(source);
    if (name) names.add(name);
  }
  return names;
}

/**
 * npmPackages：`agentDir/npm/node_modules` 下的 npm 直接装包/依赖（只读，不是 pi install 插件）。
 * - 已由 settings.json packages 声明的 npm 插件已在 `settingsPackages` 列出，这里不重复列；
 * - `hasPiManifest` 只认真实 `pi` 字段（`keywords` 含 `pi-package` 只对画廊发现有效，不能当插件）；
 * - 出界的 symlink 包剔除（realpath 必须落在 agentDir 内）。
 */
function collectNpmPackages(root, declaredNpmNames) {
  const base = path.join(root, "npm", "node_modules");
  const out = [];
  let dirents = [];
  try {
    dirents = fs.readdirSync(base, { withFileTypes: true });
  } catch {
    return out;
  }
  const packageDirs = [];
  for (const dirent of dirents) {
    if (dirent.name.startsWith(".")) continue;
    const abs = path.join(base, dirent.name);
    if (dirent.name.startsWith("@")) {
      let scoped = [];
      try {
        scoped = fs.readdirSync(abs, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const s of scoped) packageDirs.push(path.join(abs, s.name));
    } else {
      packageDirs.push(abs);
    }
  }
  for (const dir of packageDirs) {
    const real = safeRealpath(dir);
    if (!real || !pathInside(root, real)) continue;
    const pkg = readJsonFile(path.join(dir, "package.json"));
    if (!pkg) continue;
    const name = pkg.name ?? path.basename(dir);
    if (declaredNpmNames?.has(name)) continue;
    const hasPiManifest = Boolean(pkg.pi) && typeof pkg.pi === "object" && !Array.isArray(pkg.pi) && Object.keys(pkg.pi).length > 0;
    out.push({ name, version: pkg.version ?? null, hasPiManifest });
  }
  out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return out;
}

/** localPackages：`agentDir/local-packages/*`（`pi install -l`），同样限定在 agentDir 内。 */
function collectLocalPackages(root) {
  const base = path.join(AGENT_DIR, "local-packages");
  const out = [];
  let dirents = [];
  try {
    dirents = fs.readdirSync(base, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const dirent of dirents) {
    if (dirent.name.startsWith(".")) continue;
    const abs = path.join(base, dirent.name);
    const real = safeRealpath(abs);
    if (!real || !pathInside(root, real)) continue;
    const pkg = readJsonFile(path.join(abs, "package.json"));
    out.push({ path: abs, name: pkg?.name ?? dirent.name });
  }
  return out;
}

function countFiles(dir, predicate) {
  let total = 0;
  const walk = (current, depth) => {
    if (depth > 8) return;
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) walk(abs, depth + 1);
      else if (entry.isFile() && predicate(abs, entry.name)) total++;
    }
  };
  walk(dir, 0);
  return total;
}

function countEntries(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !e.name.startsWith(".") && e.isFile()).length;
  } catch {
    return 0;
  }
}

/** `GET /v1/plugins` 正文：主机已安装资源（只读）+ hub 已加载扩展 + 客户端接入点。 */
function describePlugins() {
  const root = safeRealpath(AGENT_DIR) ?? path.resolve(AGENT_DIR);
  const errors = [];
  const trim = (list) => {
    if (list.length <= PLUGIN_SEGMENT_MAX) return { list, truncated: false };
    return { list: list.slice(0, PLUGIN_SEGMENT_MAX), truncated: true };
  };
  const settings = trim(collectSettingsPackages(root, errors));
  const extensions = trim(collectHostExtensions(root, errors));
  const npm = trim(collectNpmPackages(root, declaredNpmPackageNames()));
  const local = trim(collectLocalPackages(root));
  const truncated = {};
  for (const [name, segment] of [
    ["settingsPackages", settings],
    ["extensions", extensions],
    ["npmPackages", npm],
    ["localPackages", local],
  ]) {
    if (segment.truncated) truncated[name] = true;
  }
  const mcp = readJsonFile(path.join(AGENT_DIR, "mcp.json"));
  const describe = describeExtensions();
  return {
    host: {
      agentDir: AGENT_DIR,
      settingsPackages: settings.list,
      extensions: extensions.list,
      npmPackages: npm.list,
      localPackages: local.list,
      counts: {
        skills: countFiles(path.join(AGENT_DIR, "skills"), (_abs, name) => name === "SKILL.md"),
        prompts: countEntries(path.join(AGENT_DIR, "prompts")),
        themes: countEntries(path.join(AGENT_DIR, "themes")),
        mcpServers: Object.keys(mcp?.mcpServers ?? {}).length,
      },
      errors,
      ...(Object.keys(truncated).length ? { truncated } : {}),
    },
    hub: { loaded: describe.extensions, extras: describe.extras, source: describe.source },
    clientIntegrationPoints: [
      { id: "slash-commands", name: "斜杠命令", source: "/v1/commands", writable: false },
      { id: "ui-request", name: "扩展 UI 对话框", source: "/v1/sessions/:id/ui/:uiId", writable: false },
      { id: "extensions", name: "hub 扩展加载", source: "PI_HUB_EXTENSIONS", writable: false },
    ],
  };
}

/** 非 live 会话的状态快照：形状与 live `snapshot()` 一致的最小集，全部来自会话文件/索引。 */
function fileSessionSnapshot(entry) {
  const selection = sessionSelection(entry.file);
  return {
    id: entry.id,
    cwd: entry.cwd,
    name: entry.name,
    model: selection.model ?? entry.model,
    thinkingLevel: selection.thinkingLevel,
    status: "idle",
    ready: false,
    isStreaming: false,
    isCompacting: false,
    sessionFile: entry.file,
    pid: null,
    startedAt: entry.createdAt,
    lastActivity: entry.updatedAt,
  };
}

/**
 * 生成耗时合计：只认 assistant 消息自带的 `durationMs`（pi 落盘的生成耗时）。
 * live 与文件两条 stats 路径共用，口径一致：思考/工具/排队时间不进分母。
 */
function generationMsTotal(messages) {
  let ms = 0;
  for (const m of messages ?? []) {
    if (m.role === "assistant" && m.usage && Number.isFinite(m.durationMs)) ms += m.durationMs;
  }
  return ms;
}

/**
 * 回合级速率（W1-d）：`tokensPerSecond` = 输出 token / 生成耗时秒数（无耗时 → null）；
 * `cacheHitRate` = cacheRead / (input + cacheRead)，0..1（分母 0 → null）。
 * cacheWrite 单列、不进命中率分母（与 DSH 的 Cache hit 口径一致）。
 * 字段只增不改：老客户端忽略两个新字段即可。
 */
export function tokenRates({ outputTokens = 0, generationMs = 0, inputTokens = 0, cacheReadTokens = 0 } = {}) {
  const seconds = generationMs / 1000;
  const tokensPerSecond = seconds > 0 && outputTokens > 0 ? Math.round((outputTokens / seconds) * 10) / 10 : null;
  const denom = inputTokens + cacheReadTokens;
  const cacheHitRate = denom > 0 ? Math.round((cacheReadTokens / denom) * 10000) / 10000 : null;
  return { tokensPerSecond, cacheHitRate };
}

/**
 * 会话消息 + 已聚合的 tokens → 两个速率字段。file 路径传自己聚合的 tokens，
 * live 路径传 pi `get_session_stats` 的 tokens（分母同源，不混两套账）。
 */
function sessionRates(messages, tokens) {
  return tokenRates({
    outputTokens: tokens?.output ?? 0,
    generationMs: generationMsTotal(messages),
    inputTokens: tokens?.input ?? 0,
    cacheReadTokens: tokens?.cacheRead ?? 0,
  });
}

/** 从会话文件的消息聚合出 `get_session_stats` 的同一字段集；`contextUsage` 需要模型上下文窗口，非 live 时给 null。 */
function fileSessionStats(entry) {
  const messages = readHistory(entry.file);
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  let cost = 0;
  let userMessages = 0;
  let assistantMessages = 0;
  let toolCalls = 0;
  let toolResults = 0;
  for (const m of messages) {
    if (m.role === "user") userMessages++;
    else if (m.role === "assistant") assistantMessages++;
    else if (m.role === "toolResult") toolResults++;
    toolCalls += m.toolCalls?.length ?? 0;
    if (m.role !== "assistant" || !m.usage) continue;
    const u = m.usage;
    tokens.input += u.input ?? 0;
    tokens.output += u.output ?? 0;
    tokens.cacheRead += u.cacheRead ?? 0;
    tokens.cacheWrite += u.cacheWrite ?? 0;
    tokens.total += u.totalTokens ?? (u.input ?? 0) + (u.output ?? 0);
    cost += u.cost?.total ?? 0;
  }
  return {
    userMessages,
    assistantMessages,
    toolCalls,
    toolResults,
    thinkingBlocks: countThinkingBlocks(messages),
    totalMessages: messages.length,
    tokens,
    cost,
    contextUsage: null,
    ...sessionRates(messages, tokens),
  };
}

/** `prompt`/`follow-up` 共用的 streamingBehavior 白名单：pi 只认这两个值。 */
function readStreamingBehavior(body) {
  if (body.streamingBehavior === undefined) return undefined;
  if (body.streamingBehavior !== "steer" && body.streamingBehavior !== "followUp") {
    throw new HttpError(400, 'streamingBehavior must be "steer" or "followUp"', "invalid_streaming_behavior");
  }
  return body.streamingBehavior;
}

/**
 * `POST /v1/sessions` 的 per-session 扩展模式（additive）：省略 = 走进程 env `PI_HUB_EXTENSIONS`；
 * 只接受严格 `"all"` / `"none"`（含 null / 非字符串在内的其它值一律 400 `invalid_session`）。
 */
function readSessionExtensions(body) {
  if (!Object.prototype.hasOwnProperty.call(body, "extensions") || body.extensions === undefined) return undefined;
  if (!isSessionExtensions(body.extensions)) {
    throw new HttpError(400, 'extensions must be "all" or "none"', "invalid_session");
  }
  return body.extensions;
}

/** `POST /v1/sessions` 回显该会话实际生效的扩展口径（`requested` = 本次请求；attached ⇒ controllable:false）。 */
function sessionExtensionsEcho(session, requested) {
  const actual =
    typeof session.extensionsSnapshot === "function"
      ? session.extensionsSnapshot()
      : session.snapshot?.()?.extensions ?? null;
  return {
    requested: requested ?? null,
    mode: actual?.mode ?? null,
    hubExtensions: actual?.hubExtensions ?? null,
    controllable: actual?.controllable === true,
  };
}

/** 布尔查询参数：`1`/`true`/`yes`/`on` 算真（缺省/其它值算假，不抛错——只增开关，老链接不受影响）。 */
function isTruthyParam(value) {
  if (typeof value !== "string") return false;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

/**
 * live 会话的标题来源：`firstUserText`（prompt/follow-up 记录或 resume 时从文件补）截到 160。
 * 拿不到就 null —— 客户端回退到「新会话」。
 */
function livePreview(session) {
  const text = typeof session?.firstUserText === "string" ? session.firstUserText.trim() : "";
  return text ? text.slice(0, PREVIEW_MAX) : null;
}

/**
 * live 状态里算「还在跑」的那几个：客户端行尾要转圈。
 * `starting` 是刚 spawn 还没收到第一条事件（同样不该显示成「完成」），`idle`/`closed` 落到文件行。
 */
const LIVE_RUNNING_STATES = new Set(["starting", "running", "thinking", "compacting"]);

/**
 * 会话行的 `lastStatus`：live 会话能判「进行中」，其余（含 idle）回落到文件尾部的判定，
 * 没有文件的行（刚建、未落盘）当 `done`。
 * @param {{status?:string}|null|undefined} session registry 快照
 * @param {"done"|"aborted"|"error"|undefined} diskLastStatus 同 id 的磁盘行判定
 * @returns {"running"|"done"|"aborted"|"error"}
 */
function rowLastStatus(session, diskLastStatus) {
  // 只在状态字段上判会漏掉「prompt 已到、pi 的 status 事件还没到」的瞬时空窗：
  // 那时磁盘尾行是刚写入的 user 消息，会被判成 error 红点。isStreaming/isCompacting 一并对齐。
  if (session && (LIVE_RUNNING_STATES.has(session.status) || session.isStreaming || session.isCompacting)) {
    return "running";
  }
  return diskLastStatus ?? "done";
}

/**
 * 血缘上下文：hub 来源（`handoffs.json` / fork 路由）+ pi 原生来源（会话头 `parentSession`）。
 * `sessionLineage` 本身是纯函数，真源全部从这里注入（测试用假 ctx 直接单测聚合）。
 */
const LINEAGE_CTX = {
  hubParentOf,
  hubChildIdsOf: hubChildIds,
  piParentOf,
  piChildIdsOf: piChildIds,
};

/** 会话行的嵌套 `lineage` 字段（PLAN §3.1）；平铺 `parentId`/`handedOffTo` 继续保留。 */
const lineageFor = (id) => sessionLineage(id, LINEAGE_CTX);

/**
 * 会话行的平铺血缘字段（老客户端用；只增字段，没有血缘时不出现这两个键）：
 * 与嵌套 `lineage` 同一份只读派生 —— hub 的 `handoffs.json` 记录优先，缺了按 pi 会话头
 * `parentSession` 派生（maintenance-slim-r2 T9：血缘只读派生自 pi 文件）；`handedOffTo` 仍只有
 * hub 的 relation=handoff 记录能给（pi 会话头没有交棒语义）。
 * @param {string} id
 * @returns {{lineage: object, parentId?: string, handedOffTo?: string}}
 */
const lineageForRow = (id) => {
  const lineage = lineageFor(id);
  const out = { lineage };
  if (lineage.parentId) out.parentId = lineage.parentId;
  const child = handedOffTo(id);
  if (child) out.handedOffTo = child;
  return out;
};

/**
 * 子会话索引（**进程内**，不塞 registry）：`childId -> {file, parentId, runId, mtimeMs}`。
 *
 * 为什么不进全局会话扫描面：`sessions-index` 只列一级会话文件（数千文件的目录扫描是热点），
 * 子会话 `<父会话>.jsonl/<childRunId>/run-0/session.jsonl` 不该被扫进来。子会话身份只能从
 * 真源（`status.json.steps[].sessionFile`，由边界模块提取候选）按需解析，登记在这里，`/v1/sessions/:id/{detail,history,marks}`
 * 在这一处 fallback。
 * 维护规则：`GET /v1/subagents?...&agents=1` 响应时把本次解析到的登记进来（文件 mtime 变了就更新），
 * 文件消失/越界（解析返回 null）或 run 不再出现就删除。`runId` 不对外，只用于同一次登记里
 * 把「本次没解析到」的旧条目清掉（否则越界后旧文件还在时会在索引里留幽灵）。
 * @type {Map<string,{file:string, parentId:string|null, runId:string, mtimeMs:number}>}
 */
const childSessions = new Map();

/** 子会话一律只读：任何写路径按 409 `read_only_session` 拒绝（不 spawn、不 attach、不落盘）。 */
function assertWritableSession(sessionId) {
  if (childSessions.has(String(sessionId))) {
    throw new HttpError(409, `session ${sessionId} is a read-only subagent session`, "read_only_session");
  }
}

function fileMtimeMs(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

/** 把某个 run 在本父会话下的旧子会话登记逐条删掉（用于解析失败/文件消失的失效路径）。 */
function dropChildSessionRuns(parentId, runId) {
  for (const [childId, info] of childSessions) {
    if (info.parentId === parentId && info.runId === runId) childSessions.delete(childId);
  }
}

/**
 * 把一次**未截断全量**子会话映射（`subagentChildIndex`）登记进 `childSessions`：
 * - 每条只做 upsert/更新 mtime；解析不到（status.json 缺失/无效、越界、文件没了）⇒ 逐条失效，
 *   把该 run 之前的登记删掉（不留幽灵）；
 * - 全量映射里已经不再出现的 run（被清掉/不再归属）⇒ 差集删旧条目。
 * 入参必须是完整快照而不是按 `limit` 截断后的 `agents[]`：否则小 limit 请求会把截断线外的
 * 子会话登记误删，另一端已打开的 detail/history 会 404。
 */
function syncChildSessions(parentId, entries) {
  /** 本次全量快照认领的 runId：同一父会话里没出现在这里的旧登记一律删。 */
  const resolvedRuns = new Set();
  for (const entry of Array.isArray(entries) ? entries : []) {
    const runId = entry?.runId;
    if (typeof runId !== "string" || !runId) continue;
    resolvedRuns.add(runId);
    const resolved = entry?.resolved ?? null;
    const mtimeMs = resolved ? fileMtimeMs(resolved.file) : null;
    if (!resolved || mtimeMs === null) {
      dropChildSessionRuns(parentId, runId);
      continue;
    }
    childSessions.set(resolved.childSessionId, { file: resolved.file, parentId, runId, mtimeMs });
  }
  // 文件消失/越界/run 被清掉：旧条目不能留在索引里（否则客户端会点开一个不存在的只读会话）。
  for (const [childId, info] of childSessions) {
    if (info.parentId === parentId && !resolvedRuns.has(info.runId)) childSessions.delete(childId);
  }
}

/**
 * `GET /v1/sessions?cwd=` 的过滤值：先 trim（空/纯空白 ⇒ 空串 ⇒ 等价于不带，与 `q` 先例一致，不抛 400），
 * 再用 `/v1/workspaces` 的同一把尺子做 POSIX 归一化（去尾 `/`、合并 `//`、消 `.`/`..`），
 * 否则 `/w/` 与 `/w` 会分家、客户端组内翻页会翻到另一组。
 * @param {unknown} raw URLSearchParams 原始串（没有该参数时是 `null`）
 * @returns {string} 归一化后的路径；`""` = 不过滤
 */
function normalizeSessionCwd(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  return trimmed ? normalizeWorkspacePath(trimmed) : "";
}

/**
 * 行级等待观测（Q10/H-4 只增字段兼容）：旧 pi-auto 等待件已退役，`waiting` 恒 false、
 * `expectWakeCount` 恒 0（形状保留，客户端解析不破坏）。
 */
const WAITING_NONE = Object.freeze({ waiting: false, expectWakeCount: 0 });

/**
 * 会话库 + 存活状态合并。
 * `limit` 省略时保持旧行为（磁盘侧 200 条 + 未落盘的 live 行，不做合并截断）；
 * `before` 是 `updatedAt` ISO 游标，只保留严格早于它的条目。
 * `hideEmpty` 时丢掉「空会话」（没有 message 记录、也没命名过；见 `sessions-index.isEmptyMeta`）：
 * 网页每次新建工作区会话都会先落一个空文件，用户没真发过话就不该在抽屉里占一行。
 * `query` 是 `normalizeSessionQuery(q)` 的 needle（`null` = 不过滤）：只保留命中的行，
 * 匹配口径见 `sessions-index.matchesSessionQuery`（名 + 首条用户消息摘要 + cwd）。
 * `cwd` 是 `normalizeSessionCwd` 的结果（`""` = 不过滤）：按 POSIX 归一化后的路径**精确相等**筛选，
 * 不能退化成上面的子串搜索（`q=/w` 会连带 `/w2`、`/w/sub`），这是客户端「每个工作区组内翻页」的判据。
 * 过滤顺序固定：dedupe → hideEmpty → query → cwd → before → slice；`total` 与列表同一口径。
 * 结果全局按 `updatedAt` 降序（同 timestamp 用 id 兜底，见 `sortSessionRows`）：
 * 主机侧新建/刚活动的会话必须能把位置顶到前面，不能靠「live 行前插」这种偶然顺序。
 */
function mergedSessions(
  registry,
  { limit, before, hideEmpty = false, query = null, cwd = "", inactiveIds = new Set(), liveLiveness = null, externalOwners = null, uncapped = false } = {},
) {
  // `uncapped`（只给 /v1/sessions/search 用）：返回全量去重行，不受 MAX_SESSIONS_LIMIT 切片限制。
  const cap = uncapped ? Number.MAX_SAFE_INTEGER : limit === undefined ? 200 : Math.min(limit, MAX_SESSIONS_LIMIT);
  const cutoff = before ? Date.parse(before) : null;
  if (before && !Number.isFinite(cutoff)) throw new HttpError(400, "before must be an ISO timestamp", "invalid_before");
  const live = new Map(registry.list().map((s) => [s.id, s]));
  /** live 行的判活状态：优先用 server 注入的同一口径（含 sessionStateOfLive）；缺省也区分后台保活。 */
  const resolveLiveness = (snap, sessionObj = null) =>
    typeof liveLiveness === "function"
      ? liveLiveness(snap, sessionObj)
      : livenessOf({ active: workingStateOf(snap) || workingStateOf(sessionObj), parked: sessionObj?.hasBackgroundWork });
  // 全量扫描：total/truncated 需要全局计数，且 `before` 游标翻到底时不能被 MAX_SESSIONS_LIMIT 卡住
  // （验收夹具就是 1200 条会话，翻到第 1 条必须能扫过 1000）。limit 只在最后切片时生效。
  const diskRows = listSessions({ limit: Number.MAX_SAFE_INTEGER });
  const rows = diskRows.map((entry) => {
    const session = live.get(entry.id);
    const liveObj = session ? registry.live?.get?.(entry.id) ?? null : null;
    // 外部主人（桌面 TUI / taskboard headless）活着且在写：不在 registry 里，但会话列表要显示成
    // live（pending 轮次 ⇒ 生成中；空闲 ⇒ 空闲），否则会一直挂「不活跃」直到用户点进去 attach。
    const external = !session && externalOwners instanceof Map ? externalOwners.get(path.resolve(entry.file)) ?? null : null;
    const externalLive = Boolean(external);
    const externalPending = externalLive && entry.pending === true;
    const rowInput = session
      ? { id: entry.id, pid: session.pid ?? null, cwd: entry.cwd, status: session.status, isStreaming: session.isStreaming, isCompacting: session.isCompacting }
      : externalLive
        ? { id: entry.id, pid: external.pid ?? null, cwd: entry.cwd, status: externalPending ? "running" : "idle", isStreaming: externalPending, isCompacting: false }
        : null;
    const liveness = rowInput ? resolveLiveness(rowInput, liveObj) : null;
    const waiting = WAITING_NONE;
    const liveLike = Boolean(session) || externalLive;
    return {
      id: entry.id,
      name: session?.name ?? entry.name,
      // 文件里已解析出首条用户消息就用它；还没写盘（刚建会话/首轮未 flush）用 live 记录的兜底。
      preview: entry.preview ?? livePreview(session),
      cwd: entry.cwd,
      // 只增字段：会话头里的工作区目录是否仍存在（false = 已移动/已删除的旧工作区）。
      cwdExists: entry.cwdExists !== false,
      model: modelAlias(session?.model ?? entry.model),
      updatedAt: entry.updatedAt,
      createdAt: entry.createdAt,
      live: liveLike,
      status: session?.status ?? (externalLive ? (externalPending ? "running" : "idle") : null),
      // 只增字段：会话级不活跃标记（普通行与 live 行都有；缺省 false）。
      inactive: inactiveIds instanceof Set ? inactiveIds.has(entry.id) : false,
      // 只增字段（只有 live 行才有）：会话子进程 pid —— `pi-hub update` 列举被打断的会话时
      // 要落到名字 + pid（用户 2026-12-14 报：只报数量、明细一行都没有）。
      // parked（宿主保活，只增）：仅 liveness==="parked" 为 true（active 干活中永不为 true）。
      ...(liveLike ? { pid: session?.pid ?? external?.pid ?? null, parked: liveness === LIVENESS.parked, liveness, ...waiting } : {}),
      lastStatus: rowLastStatus(session ?? (externalLive ? rowInput : null), entry.lastStatus),
      // 交接血缘（只增字段，没有血缘的行不出现这两个键）：平铺 + 嵌套同一份只读派生
      // （pi 的 parentSession 与 hub 的 handoffs.json 聚合）
      ...lineageForRow(entry.id),
      // 只增字段：`empty` = 这条会话没真的聊过（磁盘没有 message 记录、live 也没首条提问、没命名）
      empty: Boolean(entry.empty) && !externalPending && !hasLiveContent(session),
    };
  });
  for (const [id, session] of live) {
    if (rows.some((r) => r.id === id)) continue;
    // registry.list() 返回的已经是快照，不要再调 .snapshot()
    // 未进磁盘列表的 live 行：`updatedAt` 取内容时间（内容钟/磁盘内容时间），拿不到才回落 startedAt；
    // **不能**用 `lastActivity`（只读 RPC / lease 会刷新它）—— 否则刚读过的会话会重新变未读。
    const liveObj = registry.live?.get?.(id) ?? null;
    const rowInput = { id, pid: session.pid ?? null, cwd: session.cwd, status: session.status, isStreaming: session.isStreaming, isCompacting: session.isCompacting };
    const liveness = resolveLiveness(rowInput, liveObj);
    const waiting = WAITING_NONE;
    const contentMs = contentUpdatedAtMs(session.sessionFile ?? liveObj?.sessionFile, liveObj?.lastContentAt);
    const liveUpdatedAt = contentMs > 0 ? new Date(contentMs).toISOString() : (typeof session.startedAt === "string" ? session.startedAt : null);
    rows.push({ id, name: session.name, preview: livePreview(session), cwd: session.cwd, cwdExists: workspaceDirExists(session.cwd), model: modelAlias(session.model), updatedAt: liveUpdatedAt, createdAt: session.startedAt, live: true, status: session.status, pid: session.pid ?? null, parked: liveness === LIVENESS.parked, liveness, ...waiting, inactive: inactiveIds instanceof Set ? inactiveIds.has(id) : false, lastStatus: rowLastStatus(session, null), empty: !hasLiveContent(session), ...lineageForRow(id) });
  }
  // 全局降序：排序必须在去重之前，同一 id 多行时才保留「先到（更新）」那行作为排序位。
  sortSessionRows(rows);
  // 去重：同一个会话文件可能在多个项目目录里各有一份（扫出来 id 相同）；
  // 子代理 artifact（*_worker_transcript.jsonl）会被文件名解析成 id "transcript" 这种非会话行。
  // 不去重的话客户端 LazyColumn 直接崩（Key was already used），且 findSession 会拿到错的会话。
  // 去重必须在 before 过滤**之前**：`total` 是全局数，翻页时不能被游标越翻越小。
  const seen = new Map();
  const unique = [];
  for (const r of rows) {
    if (!UUID_RE.test(r.id) && !r.cwd && !r.createdAt && !r.name && !r.preview) continue;
    const prev = seen.get(r.id);
    if (!prev) {
      seen.set(r.id, r);
      unique.push(r);
      continue;
    }
    // 同一 id 多行：字段级合并（空值被非空覆盖），排序位保留先到（更新）那行。
    // 真例：同一会话文件在两个项目目录各一份，其中一份是空文件——只丢掉它会让会话变成幽灵行。
    for (const k of ["name", "preview", "cwd", "model", "createdAt"]) if (!prev[k] && r[k]) prev[k] = r[k];
  }
  const total = unique.length;
  // 空会话过滤在去重之后、`total` 之前：`total`/`truncated` 必须与真正的列表同一口径，
  // 否则抽屉会显示「加载更早（40/1200）」却永远翻到已隐藏的空行。
  const visible = hideEmpty ? unique.filter((r) => !r.empty) : unique;
  // `q` 过滤在空会话过滤之后、游标之前：`total`/`truncated` 与列表同一口径（都只数命中的行）。
  // 行数据全在 3 s 扫描缓存里（`listSessions` 的快照），命中不重扫目录。
  const matched = query ? visible.filter((r) => matchesSessionQuery(r, query)) : visible;
  // `cwd` 过滤在 `q` 之后、游标之前：`total`/`truncated` 变成「该工作区口径」，客户端据此在组内翻页。
  // 两侧都过 POSIX 归一化再比，`/w/`、`/w//.` 与 `/w` 才算同一组（与 /v1/workspaces 的分组键同口径）。
  // 没有 cwd 的会话（归一化后空串）不会命中任何非空 `cwd`。
  const scoped = cwd ? matched.filter((r) => normalizeWorkspacePath(r.cwd) === cwd) : matched;
  // 游标对所有行生效（包括未落盘的 live 行），保证「严格小于 updatedAt」
  const kept = cutoff === null ? scoped : scoped.filter((r) => Date.parse(r.updatedAt) < cutoff);
  // 无论是否带 before，都按 cap 截断：否则 `?before=...` 会绕过默认 200（实测曾回 1001 行）
  const sessions = kept.slice(0, cap);
  // 契约（只增字段，向后兼容）：
  //   total     = 去重后的全局会话数（含未落盘的 live 行，不受 limit/before 影响；`hide_empty=1` 时不含空会话；
  //               带 `q` 时只数命中行；带 `cwd` 时只数该工作区的行）
  //   truncated = 已加载窗口之外还有会话（total > 本次返回条数）
  // 客户端据此显示「列表被截断」，并用返回最后一行的 updatedAt 当 `before` 游标继续翻。
  return { sessions, total: scoped.length, truncated: scoped.length > sessions.length };
}

async function resolveTarget(registry, sessionId) {
  const live = registry.get(sessionId);
  if (live) return { live, entry: findSession(sessionId) };
  let entry = findSession(sessionId);
  if (!entry) {
    // 0 消息的桌面会话：pi 还没建 jsonl（或头部没有 session 行）⇒ findSession 扫不到。
    // 指针里写着 sessionFile，按 id 兜底定位一次；拿到文件才能判 attach，否则又会 spawn 双写。
    const file = findSessionFileById(sessionId);
    if (file) entry = { id: sessionId, cwd: null, name: null, file };
  }
  if (!entry) throw new HttpError(404, `unknown session ${sessionId}`, "unknown_session");
  return { live: null, entry };
}

/**
 * 详情页的「谁打开着」投影（peek-mode-r1，`GET /v1/sessions/:id` 的只增字段 `viewer`）。
 * 与 attach/viewer 判定同一个口（`readOwner` → `livePlan`）：
 *   - 没指针 / 死指针 / 就是本 hub 自己的子进程 ⇒ null（不给这个字段）；
 *   - 活着的外部持有者 ⇒ `{pid, alive:true, mode}`，`mode` 告诉客户端它是真在写（owner）还是只打开着（viewer）。
 * 这里是**纯信息**，不随 `PI_HUB_ATTACH` 回退开关变（那个开关只影响 `registry.open` 的 spawn/attach 决策）。
 * @param {object|null} live registry 里的会话（LiveSession 或 AttachedSession）
 * @param {{file?:string}|null} entry 会话库索引行
 * @returns {{pid:number, alive:boolean, mode:"owner"|"viewer"}|null}
 */
function ownerPeek(live, entry) {
  const file = live?.sessionFile ?? entry?.file ?? null;
  if (!file) return { holder: null, ownerUnavailable: false };
  // 本 hub 自己的写者不算「外部持有者」：只排除 LiveSession 的 pi 子进程 pid。
  // AttachedSession 的 `owner` 是**别人**（桌面那个写者），必须照实报出去。
  const childPid = live?.child?.pid ?? null;
  const plan = livePlan(readOwner(file), { childPid });
  if (plan.kind === "spawn") {
    // 判据不可用只对「外部归属未知」的已有会话上报；本 hub 自有子进程（LiveSession）、
    // 确认无指针/死指针（ownerUnavailable=false）与子会话都不走这里。
    const ownLive = Boolean(childPid) || Boolean(live && live.mode !== "attached");
    return { holder: null, ownerUnavailable: plan.ownerUnavailable && !ownLive };
  }
  return { holder: { pid: plan.owner.pid, alive: true, mode: plan.mode }, ownerUnavailable: false };
}

function peekHolder(live, entry) {
  return ownerPeek(live, entry).holder;
}

// pi 的 abort RPC 要等当前工具退出才会回包。工具自己调 /abort 时，HTTP 只能等到写入，
// 不能再等 RPC；保留 command 的 owner/写入检查、超时和错误处理，不伪造空闲或强杀子进程。
function dispatchSelfAbort(session) {
  const sessionId = session.id;
  const start = performance.now();
  const audit = (resultCode) => auditCommandCall({
    command: "abort", source: "self-abort", sessionId, resultCode, durationMs: performance.now() - start,
  });
  let pending;
  try {
    pending = session.command("abort", {});
  } catch (err) {
    audit("dispatch_failed");
    throw err;
  }
  audit("accepted");
  // settled 可能先于 RPC 回包触发 registry 回收；只认本次派发后的帧，终态只记一次。
  let finished = false;
  const finish = (resultCode) => {
    if (finished) return;
    finished = true;
    unsubscribe();
    audit(resultCode);
  };
  const unsubscribe = session.subscribe((ev) => {
    if (ev.type === "settled") finish("settled");
  }, Number.MAX_SAFE_INTEGER);
  pending.then(
    () => finish("confirmed"),
    (err) => finish(err?.timedOut ? "timeout" : session.closed ? "closed" : "failed"),
  );
}

async function requireLive(registry, sessionId, { readOnly = false } = {}) {
  // 写路径的统一闸门：子会话一律只读（见 `childSessions`）。必须在校验之前：
  // 否则 `resolveTarget` 会尝试 attach 一个不属于 hub 的会话文件。
  assertWritableSession(sessionId);
  const live = registry.get(sessionId);
  // 写入口（非 readOnly）一进来就让 /history 的 get_entries 树缓存失效（prompt/command/queue/compact 等）；
  // GET 只读路径（events/thinking）不动缓存，保证连续翻页/刷新能命中短 TTL 缓存。
  if (live) {
    if (!readOnly) invalidateHistoryTreeCache(live);
    return live;
  }
  const { entry } = await resolveTarget(registry, sessionId);
  // 指针临界区（pi-session-integrity@0.6.0 的 `owners/<key>.lock/`）：认领期间读侧会短暂看到「没有指针」。
  // 这时 spawn 就是和正在认领的进程抢同一份 jsonl（双写）⇒ 限时等锁释放；等不到回可重试的 409。
  if (entry.file && ownerLockHeld(entry.file) && !(await waitOwnerLockFree(entry.file))) {
    throw new HttpError(409, `session ${sessionId} 的 owner 指针锁正忙（另一进程正在认领），请重试`, "session_locked");
  }
  // `readOnly` = 只是读（GET）：活 `mode:viewer` 指针 ⇒ `registry.open` 抛既有 404 not_live，不 spawn。
  return registry.open({ id: entry.id, cwd: entry.cwd, name: entry.name, model: null, sessionFile: entry.file, readOnly });
}

/**
 * 把一份队列按原顺序/原行为投回去（steering → `steer`，followUp → `follow_up`）。
 * 每条都读 pi 响应并校验 `disposition === "queued"`（DESIGN §4.4 / 复核 P1-3）：
 * `handled`（被 input handler 吞掉）或抛错 = 该条没入队 ⇒ 抛错走回滚，不静默丢消息。
 */
async function resubmitQueue(session, queue, { items = [] } = {}) {
  const plan = queueResubmitPlan(queue, { items });
  for (let i = 0; i < plan.length; i++) {
    const step = plan[i];
    const payload = step.images ? { message: step.message, images: step.images } : { message: step.message };
    const res = await session.command(step.command, payload);
    if (res?.disposition !== "queued") {
      const id = items[i]?.id ?? `item#${i}`;
      const err = new Error(
        `resubmit ${step.command} (${id}) returned disposition=${JSON.stringify(res?.disposition ?? null)} (expected "queued")`,
      );
      err.disposition = res?.disposition ?? null;
      err.itemId = items[i]?.id ?? null;
      throw err;
    }
  }
}

/**
 * 尽力回滚：先再清一次（丢掉半投进去的项），再把原队列逐条投回（best-effort：单条失败不阻断后续，
 * 失败不掩盖原始错误）。
 */
async function restoreQueue(session, original, { items = [] } = {}) {
  await session.command("clear_queue").catch(() => {});
  for (const step of queueResubmitPlan(original, { items })) {
    try {
      const payload = step.images ? { message: step.message, images: step.images } : { message: step.message };
      await session.command(step.command, payload);
    } catch {
      /* best-effort 回滚：继续投剩下的 */
    }
  }
}

/** 排队操作的错误码（HTTP 状态随码走；字面量同时是 scripts/check-protocol.mjs 的源码真源）。 */
const QUEUE_OP_ERRORS = {
  invalid_queue_kind: { status: 400, code: "invalid_queue_kind" },
  invalid_queue_index: { status: 400, code: "invalid_queue_index" },
  invalid_queue_text: { status: 400, code: "invalid_queue_text" },
  invalid_queue_move: { status: 400, code: "invalid_queue_move" },
  queue_conflict: { status: 409, code: "queue_conflict" },
  queue_entry_not_movable: { status: 409, code: "queue_entry_not_movable" },
  queue_rewrite_failed: { status: 500, code: "queue_rewrite_failed" },
};

/** 短窗口（DESIGN §4.4）：带 streamingBehavior 的 prompt / steer / follow-up 持队列锁最多这么久。 */
const DEFAULT_QUEUE_LOCK_PROMPT_WAIT_MS = 5000;
const QUEUE_LOCK_PROMPT_WAIT_MS = (() => {
  const raw = Number(process.env.PI_HUB_QUEUE_LOCK_PROMPT_WAIT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_QUEUE_LOCK_PROMPT_WAIT_MS;
})();

function queueBodyOf(body) {
  return body && typeof body === "object" && !Array.isArray(body) ? body : {};
}

/** 乐观并发版本：`expectedVersion` 缺省或显式 `null` 都按「未提供」处理（不做 CAS，DESIGN §4.4）。 */
function queueExpectedVersion(body) {
  const v = queueBodyOf(body).expectedVersion;
  return v === undefined || v === null ? null : v;
}

/** QueueOpError → HttpError（queue_conflict 带 error.data.current 当前权威快照）。 */
function mapQueueOpError(err, state) {
  if (!(err instanceof QueueOpError)) return err;
  const mapped = QUEUE_OP_ERRORS[err.code] ?? QUEUE_OP_ERRORS.invalid_queue_move;
  if (mapped.code === "queue_conflict") {
    return new HttpError(mapped.status, err.message, mapped.code, { current: queueSnapshot(state) });
  }
  return new HttpError(mapped.status, err.message, mapped.code);
}

/** 请求形状校验（不碰 pi）：kind 枚举、整数下标、move 的 id/from/to 组合与同 kind 必须给 to.index。 */
function validateQueueRequestShape(op, body) {
  const b = queueBodyOf(body);
  if (op === "clear") return;
  if (op === "move") {
    if (b.id !== undefined && b.id !== null && b.id !== "" && typeof b.id !== "string") {
      throw new QueueOpError("invalid_queue_move", "id must be a non-empty string");
    }
    const hasId = typeof b.id === "string" && b.id.length > 0;
    const hasFrom = b.from !== undefined && b.from !== null;
    if (!hasId && !hasFrom) throw new QueueOpError("invalid_queue_move", "queue move requires id or from{kind,index}");
    if (hasFrom) {
      if (typeof b.from !== "object" || Array.isArray(b.from)) {
        throw new QueueOpError("invalid_queue_move", "from must be {kind,index}");
      }
      if (!QUEUE_KINDS.includes(b.from.kind)) {
        throw new QueueOpError("invalid_queue_kind", 'from.kind must be "steering" or "followUp"');
      }
      if (!Number.isInteger(b.from.index) || b.from.index < 0) {
        throw new QueueOpError("invalid_queue_index", `from.index ${b.from.index} is invalid`);
      }
    }
    if (!b.to || typeof b.to !== "object" || Array.isArray(b.to)) {
      throw new QueueOpError("invalid_queue_move", "to{kind,index?} is required");
    }
    if (!QUEUE_KINDS.includes(b.to.kind)) {
      throw new QueueOpError("invalid_queue_kind", 'to.kind must be "steering" or "followUp"');
    }
    if (b.to.index !== undefined && b.to.index !== null && !Number.isInteger(b.to.index)) {
      throw new QueueOpError("invalid_queue_index", `to.index ${b.to.index} is invalid`);
    }
    if (hasFrom && b.from.kind === b.to.kind && (b.to.index === undefined || b.to.index === null)) {
      throw new QueueOpError("invalid_queue_move", "to.index is required when moving within the same kind");
    }
    return;
  }
  // remove / update
  if (b.id !== undefined && b.id !== null && typeof b.id !== "string") {
    throw new QueueOpError("invalid_queue_index", "id must be a string");
  }
  const hasId = typeof b.id === "string" && b.id.length > 0;
  if (!hasId) {
    if (!QUEUE_KINDS.includes(b.kind)) throw new QueueOpError("invalid_queue_kind", 'kind must be "steering" or "followUp"');
    if (!Number.isInteger(b.index) || b.index < 0) {
      throw new QueueOpError("invalid_queue_index", `queue index ${b.index} is invalid`);
    }
  } else if (b.kind !== undefined && !QUEUE_KINDS.includes(b.kind)) {
    throw new QueueOpError("invalid_queue_kind", 'kind must be "steering" or "followUp"');
  }
  if (op === "update" && (typeof b.text !== "string" || !b.text.trim())) {
    throw new QueueOpError("invalid_queue_text", "text is required");
  }
}

/**
 * 在当前真实快照（items + queue）上解析操作并算出下一份队列（纯函数，不碰 pi）。
 * `allowId:false` = 首次建可信快照（known:false）：请求里的 id 不可解析（move 回退 `from`，
 * remove/update 回退 `kind`+`index`，两者都没给才 400 invalid_queue_move）。
 */
function resolveQueueOperation(op, body, items, queue, { allowId = true } = {}) {
  const b = queueBodyOf(body);
  if (op === "move") {
    let from = null;
    let item = null;
    if (typeof b.id === "string" && b.id) {
      if (allowId) {
        item = (items ?? []).find((it) => it && it.id === b.id) ?? null;
        if (item) {
          from = { kind: item.kind, index: item.index };
        } else if (!b.from) {
          throw new QueueOpError("queue_conflict", `queue item ${b.id} no longer exists`);
        }
      } else if (!b.from) {
        // known:false 首次建可信快照：请求里的 id 不可解析（§4.4 专条），有 from 时回退 from。
        throw new QueueOpError("invalid_queue_move", `queue item ${b.id} cannot be resolved before a trusted snapshot exists`);
      }
    }
    if (!from) {
      if (!b.from || typeof b.from !== "object" || Array.isArray(b.from)) {
        throw new QueueOpError("invalid_queue_move", "queue move requires id or from{kind,index}");
      }
      const kind = b.from.kind;
      const index = b.from.index;
      if (!QUEUE_KINDS.includes(kind)) {
        throw new QueueOpError("invalid_queue_kind", 'from.kind must be "steering" or "followUp"');
      }
      const list = queue[kind];
      if (!Number.isInteger(index) || index < 0 || index >= list.length) {
        throw new QueueOpError("invalid_queue_index", `queue index ${index} out of range (0..${list.length - 1})`);
      }
      from = { kind, index };
      item = (items ?? []).find((it) => it && it.kind === kind && it.index === index) ?? null;
    }
    if (b.expectedText !== undefined && (typeof b.expectedText !== "string" || item?.text !== b.expectedText)) {
      throw new QueueOpError("queue_conflict", "expectedText does not match the current queue item");
    }
    if (item && item.locked === true) {
      // 用户 2026-12-19 裁定：系统/插件通知不锁（locked 恒 false）；保留策略位与错误码，默认不触发。
      throw new QueueOpError("queue_entry_not_movable", "queue item is locked and cannot be moved");
    }
    if (typeof item?.text === "string" && item.text.startsWith("/")) {
      throw new QueueOpError("invalid_queue_move", "queue item text starting with '/' cannot be requeued");
    }
    const next = applyQueueMove(queue, {
      from,
      to: { kind: b.to.kind, index: b.to.index === null ? null : b.to.index },
    });
    return { next, from, item };
  }
  if (op === "remove" || op === "update") {
    let kind = b.kind;
    let index = b.index;
    let item = null;
    if (typeof b.id === "string" && b.id) {
      if (!allowId) {
        // known:false 首次建可信快照：请求里的 id 不可解析（§4.4 专条），有 kind/index 时回退。
        if (b.kind === undefined && (b.index === undefined || b.index === null)) {
          throw new QueueOpError("invalid_queue_move", `queue item ${b.id} cannot be resolved before a trusted snapshot exists`);
        }
      } else {
        item = (items ?? []).find((it) => it && it.id === b.id) ?? null;
        if (item) {
          kind = item.kind;
          index = item.index;
        } else if (b.kind === undefined && (b.index === undefined || b.index === null)) {
          throw new QueueOpError("queue_conflict", `queue item ${b.id} no longer exists`);
        }
      }
    }
    if (!item) {
      if (!QUEUE_KINDS.includes(kind)) throw new QueueOpError("invalid_queue_kind", 'kind must be "steering" or "followUp"');
      const list = queue[kind];
      if (!Number.isInteger(index) || index < 0 || index >= list.length) {
        throw new QueueOpError("invalid_queue_index", `queue index ${index} out of range (0..${list.length - 1})`);
      }
      item = (items ?? []).find((it) => it && it.kind === kind && it.index === index) ?? null;
    }
    if (op === "update") {
      const value = typeof b.text === "string" ? b.text : "";
      if (!value.trim()) throw new QueueOpError("invalid_queue_text", "text is required");
      if (value.startsWith("/")) throw new QueueOpError("invalid_queue_text", "text starting with '/' cannot be requeued");
      return { next: applyQueueUpdate(queue, kind, index, value), item };
    }
    return { next: applyQueueRemove(queue, kind, index), item };
  }
  return { next: { steering: [], followUp: [] }, item: null };
}

/**
 * 队列事务外壳（DESIGN §4.4）：per-session 锁 → 预检 → 冻结影子/置 hold → clear_queue →
 * 改序/切 kind/撤回/编辑/清空 → 逐条重投（校验 disposition）→ 终快照比对 → 成功/回滚统一 emit 一帧权威 queue。
 * 早退（trusted no-op）不触碰 pi；hold 的释放只在 finally。
 */
async function rewriteQueueOrThrow(session, op, body) {
  const state = ensureQueueState(session);
  return withQueueLock(session, async () => {
    const b = queueBodyOf(body);
    const opId = typeof b.opId === "string" && b.opId ? b.opId : null;
    const cached = lookupQueueOp(state, opId);
    if (cached) return cached;
    const trusted = state.known && !state.needsReconcile;
    const preKnown = state.known;
    const wantVersion = queueExpectedVersion(b);
    if (trusted) {
      if (wantVersion !== null && wantVersion !== state.version) {
        throw new HttpError(
          409,
          `queue version conflict: expected ${wantVersion}, current ${state.version}`,
          "queue_conflict",
          { current: queueSnapshot(state) },
        );
      }
      try {
        validateQueueRequestShape(op, b);
      } catch (err) {
        throw mapQueueOpError(err, state);
      }
      if (op === "move") {
        const shadowQueue = queueFromItems(state.items);
        try {
          const resolved = resolveQueueOperation("move", b, state.items, shadowQueue, { allowId: true });
          // no-op 前置保护：必须在 clear_queue 之前判定并早退（不调任何 pi 命令）
          if (queueMoveNoop(shadowQueue, { from: resolved.from, to: { kind: b.to.kind, index: b.to.index ?? null } })) {
            return rememberQueueOp(state, opId, queueOpResponse(state));
          }
        } catch (err) {
          throw mapQueueOpError(err, state);
        }
      } else if (op === "remove" || op === "update") {
        const shadowQueue = queueFromItems(state.items);
        try {
          resolveQueueOperation(op, b, state.items, shadowQueue, { allowId: true });
        } catch (err) {
          throw mapQueueOpError(err, state);
        }
      }
    } else {
      if (state.known && state.needsReconcile && wantVersion !== null && wantVersion !== state.version) {
        throw new HttpError(
          409,
          `queue version conflict: expected ${wantVersion}, current ${state.version}`,
          "queue_conflict",
          { current: queueSnapshot(state) },
        );
      }
      try {
        validateQueueRequestShape(op, b);
      } catch (err) {
        throw mapQueueOpError(err, state);
      }
    }
    const bump = preKnown;
    const allowId = preKnown;
    // 冻结 baseItems = 此刻的 state.items（hold 期间 hook 不改写 items/version；
    // 只有 known:false 首次拿真实快照后按 §4.4 专条换成新建的 items）。
    beginQueueHold(state);
    try {
      const cleared = normalizeQueue(await session.command("clear_queue"));
      // known:false 首次拿到可信快照：version 置 1；影子用这份真实快照建（后续对账沿用同一套 id）。
      if (!state.known) {
        state.items = reconcileItems([], cleared, { knownTexts: queueKnownTexts(state), knownImages: queueKnownImages(state) });
        state.known = true;
        state.version = 1;
      }
      const alignedItems = reconcileItems(state.items, cleared, { knownTexts: queueKnownTexts(state), knownImages: queueKnownImages(state) });
      if (trusted) {
        if (!queueItemsEqualSnapshot(state.items, cleared)) {
          // 真实快照与影子对不上（clear 前被消费/外部注入）→ 还原真实快照 + 409 带当前快照
          await restoreQueue(session, cleared, { items: alignedItems });
          publishQueueFrame(session, state, cleared, { bump: true });
          throw new HttpError(
            409,
            "queue changed concurrently (shadow no longer matches the real queue)",
            "queue_conflict",
            { current: queueSnapshot(state) },
          );
        }
      } else {
        state.needsReconcile = false;
      }
      // known:false：操作前 version 为 0；客户端带 expectedVersion≠0 → 还原并 409（data.current version=1）
      if (!preKnown && wantVersion !== null && wantVersion !== 0) {
        await restoreQueue(session, cleared, { items: alignedItems });
        publishQueueFrame(session, state, cleared, { bump: false });
        throw new HttpError(
          409,
          `queue version conflict: expected ${wantVersion}, current 1`,
          "queue_conflict",
          { current: queueSnapshot(state) },
        );
      }
      if (op === "clear") {
        const removed = cleared;
        publishQueueFrame(session, state, { steering: [], followUp: [] }, { bump });
        const cleanupPaths = [...removed.steering, ...removed.followUp].flatMap((text) => tailAttachmentPaths(text));
        if (cleanupPaths.length) removeUploadFiles(cleanupPaths, UPLOAD_DIR);
        const resp = { steering: removed.steering, followUp: removed.followUp, items: [], version: state.version };
        return rememberQueueOp(state, opId, resp);
      }
      let next;
      try {
        next = normalizeQueue(resolveQueueOperation(op, b, alignedItems, cleared, { allowId }).next);
      } catch (err) {
        await restoreQueue(session, cleared, { items: alignedItems });
        publishQueueFrame(session, state, cleared, { bump });
        throw mapQueueOpError(err, state);
      }
      if (op === "move" && queueEquals(next, cleared)) {
        // clear 之后才发现等价（known:false / needsReconcile）：必须 restore 真实快照再 200，不得清空后直接返回。
        await restoreQueue(session, cleared, { items: alignedItems });
        publishQueueFrame(session, state, cleared, { bump });
        return rememberQueueOp(state, opId, queueOpResponse(state));
      }
      const nextItems = reconcileItems(state.items, next, { knownTexts: queueKnownTexts(state), knownImages: queueKnownImages(state) });
      let resubmitError = null;
      try {
        await resubmitQueue(session, next, { items: nextItems });
      } catch (err) {
        resubmitError = err;
      }
      const finalSnapshot = state.pendingSnapshot ?? normalizeQueue(next);
      const finalOk = !resubmitError && queueEquals(next, finalSnapshot);
      if (!finalOk) {
        // 回滚保留窗口内观测到的外部新增（追加到原快照之后）
        const external = externalQueueItems(state.holdObserved, cleared, next);
        const restoredQueue = appendQueueItems(cleared, external);
        const restoredItems = reconcileItems(state.items, restoredQueue, { knownTexts: queueKnownTexts(state), knownImages: queueKnownImages(state) });
        await restoreQueue(session, restoredQueue, { items: restoredItems });
        publishQueueFrame(session, state, restoredQueue, { bump });
        const detail = resubmitError ? resubmitError.message : "final queue does not match the resubmit plan";
        throw new HttpError(500, `queue rewrite failed: ${detail}`, "queue_rewrite_failed", {
          current: queueSnapshot(state),
        });
      }
      publishQueueFrame(session, state, finalSnapshot, { bump });
      if (op === "remove" || op === "update") {
        let oldText = "";
        try {
          oldText = resolveQueueOperation(op, b, alignedItems, cleared, { allowId }).item?.text ?? "";
        } catch {
          oldText = "";
        }
        const keep = new Set([...next.steering, ...next.followUp].flatMap((text) => tailAttachmentPaths(text)).map((p) => path.resolve(p)));
        const drop = tailAttachmentPaths(oldText).filter((p) => !keep.has(path.resolve(p)));
        if (drop.length) removeUploadFiles(drop, UPLOAD_DIR);
      }
      return rememberQueueOp(state, opId, queueOpResponse(state));
    } finally {
      endQueueHold(state);
    }
  });
}

/**
 * 队列写入短窗口锁（DESIGN §4.4）：prompt(带 streamingBehavior)/steer/follow-up 与队列事务共用同一把
 * per-session 锁；窗口内收到 pi 响应、观测到 queue 帧，或窗口超时即释放（超时同时标 needsReconcile）。
 */
async function runQueueWriteWindow(session, start) {
  const state = ensureQueueState(session);
  const lock = await acquireQueueLock(session);
  let released = false;
  let resolveFrame;
  const frameSeen = new Promise((resolve) => {
    resolveFrame = resolve;
  });
  const release = () => {
    if (released) return;
    released = true;
    lock.release();
  };
  state.frameWaiters.add(resolveFrame);
  const timer = setTimeout(() => {
    if (released) return;
    state.needsReconcile = true;
    release();
  }, QUEUE_LOCK_PROMPT_WAIT_MS);
  timer.unref?.();
  frameSeen.then(() => {
    if (!released) release();
  });
  try {
    const pending = start();
    try {
      return await pending;
    } finally {
      if (!released) release();
    }
  } finally {
    clearTimeout(timer);
    state.frameWaiters.delete(resolveFrame);
    if (!released) release();
  }
}

/**
 * live 会话的统计聚合（`GET /v1/sessions/:id/stats` 与 `/session` 命令共用一份口径）。
 * 速率字段：tokens 直接用 pi 的聚合，生成耗时长从会话文件里的 assistant `durationMs` 求和
 * （pi 的 SessionStats 不带耗时）。文件读不到就只靠 tokens 算缓存命中率，tok/s 诚实地 null。
 */
async function liveSessionStats(live) {
  const data = await live.command("get_session_stats");
  const file = live.sessionFile;
  const history = file ? readHistory(file) : [];
  const rates = sessionRates(history, data?.tokens ?? null);
  return {
    userMessages: data?.userMessages ?? 0,
    assistantMessages: data?.assistantMessages ?? 0,
    toolCalls: data?.toolCalls ?? 0,
    toolResults: data?.toolResults ?? 0,
    // pi 的 `get_session_stats` 不带思考块计数：与速率同源从会话文件聚合（读不到 ⇒ 0）。
    thinkingBlocks: countThinkingBlocks(history),
    totalMessages: data?.totalMessages ?? 0,
    tokens: data?.tokens ?? null,
    cost: data?.cost ?? 0,
    contextUsage: data?.contextUsage ?? null,
    ...rates,
  };
}

/**
 * 导出会话到 `UPLOAD_DIR/exports`（`POST /export` 与 `/export` 命令共用一份逻辑）。
 * `format = "html"` 走 pi 内置 `export_html`；`md` / `txt` 由 hub 从活动会话历史生成轻量文本。
 */
async function exportSessionFile(session, sessionId, formatRaw = "html") {
  const format = normalizeExportFormat(formatRaw);
  if (!format) throw new HttpError(400, `unsupported export format: ${JSON.stringify(formatRaw)}`, "invalid_text");
  const dir = path.resolve(UPLOAD_DIR, "exports");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const file = path.join(dir, `${path.basename(sessionId)}-${Date.now()}.${exportExtension(format)}`);
  if (format === "html") {
    const data = await session.command("export_html", { outputPath: file }).catch((err) => {
      // pi 对空会话回 success:false "Nothing to export yet"（无 data），别当 500
      if (err.command === "export_html" && /nothing to export/i.test(err.message)) {
        throw new HttpError(409, err.message, "nothing_to_export");
      }
      throw err;
    });
    const exported = path.resolve(data?.path ?? file);
    // pi 回给我们的路径可能是不同大小写（Windows 文件系统不敏感），别用 !== 直接判。
    if (!samePath(path.dirname(exported), dir)) throw new HttpError(500, `export wrote outside exports dir: ${exported}`, "export_path_invalid");
    // pi 按默认 umask 落盘（0644），统一收紧到 0600
    fs.chmodSync(exported, 0o600);
    const stat = fs.statSync(exported);
    log("export", exported, stat.size);
    return { path: exported, size: stat.size };
  }
  const snap = session.snapshot();
  const messages = snap?.sessionFile ? readHistory(snap.sessionFile) : [];
  if (!messages.length) throw new HttpError(409, "Nothing to export yet", "nothing_to_export");
  const text = buildSessionExportText(format, { snap, sessionId, messages });
  fs.writeFileSync(file, text, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  const stat = fs.statSync(file);
  log("export", file, stat.size);
  return { path: file, size: stat.size };
}

/**
 * 分叉 / 克隆（`POST /v1/sessions/:id/fork` 与 `/fork`、`/clone` 命令共用一份逻辑）。
 * fork：从某条 user 消息处分叉（新会话不含该消息，返回其文本供编辑）；clone：复制当前分支到末尾。
 *
 * 锚点优先级（docs/PROTOCOL.md「fork」）：`entryId` > `userIndex` > 无锚（旧调用/`/fork` 命令）。
 * 给了锚就必须解析成功：旧实现解析不出会**静默**退回「最后一条 user 消息」，客户端于是拿到一次
 * 成功但落点错误的 fork（用户实测「从第一次对话开头直接分叉」，PLAN fork-anchor-r1 §0）——比 400 更坏。
 * 响应带 `anchor` 告诉客户端实际用了哪一种（`"entryId" | "userIndex" | "lastUser"`，clone 为 `"clone"`）。
 */
async function forkSession(registry, session, body = {}, onForked = null) {
  const snap = session.snapshot();
  // 有活跃子代理时先拒绝：子代理插件把 `session_before_fork` 接到「switch sessions?」确认框，
  // RPC 下没人回答 ⇒ 卡到 hub 的 30 s 命令超时。回滚（`/tree`）是原地换叶、不触发它，所以让用户改走回滚。
  if (snap.sessionFile) {
    const active = subagentSummary(snap.sessionFile, { force: true }).active;
    if (active > 0) {
      const err = new HttpError(409, `会话还有 ${active} 个子代理在运行，先不要分叉`, "busy");
      err.hint = "有子代理在运行：等它们结束，或用回滚（同会话原地换叶）";
      throw err;
    }
  }
  const clone = body.clone === true;
  const history = snap.sessionFile ? readHistory(snap.sessionFile) : [];
  const firstUserText = history.find((m) => m.role === "user")?.text ?? null;
  let entryId = null;
  let anchor;
  let data;
  if (clone) {
    data = await session.command("clone", {});
    anchor = "clone";
  } else {
    const hasEntryId = body.entryId !== undefined && body.entryId !== null;
    const hasUserIndex = body.userIndex !== undefined && body.userIndex !== null;
    if (hasEntryId) {
      if (typeof body.entryId !== "string" || !body.entryId) {
        throw new HttpError(400, `entryId 不是可用的字符串：${JSON.stringify(body.entryId)}`, "fork_anchor_unresolved");
      }
      entryId = body.entryId;
      anchor = "entryId";
    } else if (hasUserIndex) {
      // live 会话的 get_messages 不带 entryId，用 pi 的 get_fork_messages 按序号解析
      const forkable = Number.isInteger(body.userIndex)
        ? await session.command("get_fork_messages").catch(() => null)
        : null;
      entryId = forkable?.messages?.[body.userIndex]?.entryId ?? null;
      if (!entryId) {
        throw new HttpError(400, `userIndex=${JSON.stringify(body.userIndex)} 在 get_fork_messages 里解析不出 entryId`, "fork_anchor_unresolved");
      }
      anchor = "userIndex";
    } else {
      // 两个锚都没给 = 旧调用：唯一的兜底，且必须在响应里说清用的是 lastUser。
      entryId = [...history].reverse().find((m) => m.role === "user")?.entryId ?? null;
      if (!entryId) throw new HttpError(400, "no user message to fork from", "fork_anchor_unresolved");
      anchor = "lastUser";
    }
    data = await session.command("fork", { entryId });
  }
  if (data?.cancelled) return { cancelled: true };
  const state = await session.command("get_state");
  const newId = state?.sessionId;
  if (!newId) throw new HttpError(500, "fork did not return a new session id", "fork_failed");
  const oldId = session.rekey({
    id: newId,
    sessionFile: state?.sessionFile ?? null,
    name: state?.sessionName ?? snap.name,
    cwd: state?.cwd ?? snap.cwd,
    model: state?.model ?? null,
  });
  registry.rekey(oldId, newId, session);
  // hub 自己的 fork 也记血缘（relation:"fork", source:"hub"）；
  // 与 pi 会话头的 `parentSession` 是同一对父子时，聚合按 hub 优先去重（见 sessionLineage）。
  linkFork(oldId, newId);
  {
    const base = (snap.name || firstUserText || "会话").trim().slice(0, 44);
    const name = base.endsWith("· 分支") ? base : `${base} · 分支`;
    await session.command("set_session_name", { name }).then(() => {
      session.name = name;
      session.state.sessionName = name;
    }).catch(() => {});
  }
  // 已连着的 SSE 客户端不用重连：直接告诉它 id 变了
  session.emit({ type: "forked", from: oldId, session: session.snapshot() });
  // 其它客户端的抽屉靠全局 `session_added` 才能知道多了一条 fork 出来的会话
  onForked?.(newId);
  log("fork", oldId, "->", newId);
  return { cancelled: false, anchor, text: data?.text ?? null, session: session.snapshot() };
}

/** 扩展命令名（`extensions/hub-tree.js` 注册）：`/tree <entryId>` 经它调 `ctx.navigateTree`。 */
const HUB_REWIND_COMMAND = "hub-rewind";

/** 取一条 pi message 的纯文本（`/tree` 回传被回滚那条用户消息的原文）。 */
function messageTextOf(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  return (Array.isArray(content) ? content : [])
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

/**
 * live `/history` 的 `get_entries` 短 TTL 缓存（REVIEW-DELTA P2-2）：每次请求都全量 RPC
 * `get_entries({})` 对长会话/向上翻页/刷新是纯浪费，这里按会话对象（WeakMap）缓存最近一次的 tree 结果。
 * 失效条件（三条缺一不可，见 `test/rewind-tree.mjs` R11 的阴性控制）：
 *   ① TTL = `HISTORY_TREE_TTL_MS`（短窗口，兜底住任何未及显式失效的变化）；
 *   ② 会话可观测状态指纹变化：`seq`（任何 emit 递增，含 status/user_message/assistant_message/settled）、
 *      `state.status/isStreaming/isCompacting/messageCount`、`id`/`sessionFile`/`lastActivity`/`closed`；
 *   ③ 写入口与 `/tree` 成功后显式失效（`invalidateHistoryTreeCache`）——换叶只改 pi 内存 leaf、不 emit 事件，
 *      必须显式清；`generation` 计数让「失效前发出的 get_entries 在失效后才返回」也不得回填旧缓存。
 */
export const HISTORY_TREE_TTL_MS = 1000;
/** session -> {at, fingerprint, tree} */
const historyTreeCache = new WeakMap();
/** session -> number：显式失效的代数（防并发在途响应回填旧缓存）。 */
const historyTreeGeneration = new WeakMap();

const historyTreeGenerationOf = (session) => historyTreeGeneration.get(session) ?? 0;

function historyTreeFingerprint(session, { activity = true } = {}) {
  const st = session?.state ?? {};
  return JSON.stringify([
    session?.id ?? null,
    session?.sessionFile ?? null,
    session?.seq ?? null,
    // `lastActivity` 在每次 stdout 行都会刷新（含 get_entries 自己的 response 行）——
    // 并发竞态检查（before/after）排除它，否则响应自身必变导致缓存永不写入；
    // 读命中时（activity=true）仍看它，任何新帧都会让缓存失效。
    activity ? (session?.lastActivity ?? null) : null,
    st.status ?? session?.status ?? null,
    st.isStreaming ?? session?.isStreaming ?? null,
    st.isCompacting ?? session?.isCompacting ?? null,
    st.messageCount ?? null,
    session?.closed === true,
  ]);
}

/** 显式失效：`/tree` 成功、任何写入口（`requireLive` 非 readOnly）、fork/rekey 等调用。 */
export function invalidateHistoryTreeCache(session) {
  if (!session) return;
  historyTreeCache.delete(session);
  historyTreeGeneration.set(session, historyTreeGenerationOf(session) + 1);
}

function readHistoryTreeCache(session) {
  const cached = historyTreeCache.get(session);
  if (!cached) return null;
  if (Date.now() - cached.at >= HISTORY_TREE_TTL_MS || cached.fingerprint !== historyTreeFingerprint(session)) {
    historyTreeCache.delete(session);
    return null;
  }
  return cached.tree;
}

function writeHistoryTreeCache(session, tree) {
  historyTreeCache.set(session, { at: Date.now(), fingerprint: historyTreeFingerprint(session), tree });
}

/**
 * `/tree <entryId>`：**同会话原地换叶**到会话树里**任意存在的 entry**（不新建会话、不换 id/文件/目录、
 * 不写血缘、不广播 `session_added`/`forked`）。
 *
 * 为什么走扩展命令：pi RPC 没有 `navigate_tree`，但扩展命令上下文有 `ctx.navigateTree`
 * （`extensions/hub-tree.js` 注册 `/hub-rewind`），与子代理 steer 命令同一条 prompt 通道。
 * 落点语义对齐 pi 1.10.0 `resolveTreeNavigationTarget`（`sessions-index.mjs#treeLandingOf`）：
 * user 消息 / `custom_message` ⇒ `landing:"before"`（leaf 移到其 `parentId`）；其它任何 entry ⇒ `landing:"at"`（leaf 移到 entry 自身）。
 * 校验口径（错误码全部复用既有契约，零协议变更；两个「换叶未生效」分支也落在既有 409 `busy` + hint，
 * hint 写清是 disposition 未 handled 还是 leafId 对不上）：
 * - attach 会话（只读跟随，写者在桌面）⇒ 409 `attached_read_only` + hint（不谎报成功、不 fork）；
 * - 流式/压缩中 ⇒ 409 `busy` + hint；
 * - `entryId` 必须是会话树里存在的条目（不再限活动路径/user）否则 400 `invalid_command_args` + hint；
 * - 命令表里没有 `hub-rewind`（扩展未加载，如 `PI_HUB_EXTENSIONS=off`）⇒ 409 `unsupported_native_command` + hint（诚实降级，不偷偷 fork）；
 * - 当前 leaf 已是目标落点 ⇒ 幂等成功（`unchanged:true`，不发 prompt）；
 * - 执行后用 `get_entries` 复核 `leafId === expectedLeaf`；不一致/未 handled ⇒ 409 `busy` + hint，不谎报成功。
 * 只增字段：`landing`、`unchanged`、`warnings`（落点路径上有未配对 toolCall ⇒ `["dangling_tool_call"]`，不阻断）。
 * 已知限制（与 `navigateTree` 一致）：不生成分支摘要、不追加条目；若回滚后没有发新消息就重开进程，
 * leaf 会按 pi 的加载口径回到文件末条（旧分支数据仍在，不丢）。
 */
/** 桌面未在 5s 内发回 control_result 的诚实 hint（契约 §6.4：未确认，不谎报成功、不自动重试）。 */
const ATTACH_REWIND_UNCONFIRMED_HINT = "桌面尚未确认回退，结果可能已生效，请刷新历史确认";

/** control_result{ok:false} 的错误码 → HTTP（HUB-CONTRACT.md §6.4）。 */
function mapAttachControlError(error) {
  const rawCode = typeof error?.code === "string" ? error.code : "";
  const code = rawCode || "bad_request";
  const message = typeof error?.message === "string" && error.message ? error.message : "";
  const suffix = message ? `：${message}` : "";
  if (code === "busy" || code === "cancelled") {
    const err = new HttpError(409, `桌面拒绝回退（${code}）${suffix}`, "busy");
    err.hint =
      code === "cancelled"
        ? "桌面端取消了这次换叶（session_before_tree hook 取消）；可稍后重试"
        : "桌面会话正忙：等当前轮次结束、清空编辑器草稿或排队消息后重试";
    return err;
  }
  if (code === "no_host_api") {
    const err = new HttpError(409, `桌面端不支持回退（no_host_api）${suffix}`, "attached_read_only");
    err.hint = "桌面 pi 版本缺 navigateTree/sessionManager API；只能在桌面升级 pi 后回退";
    return err;
  }
  // not_found / bad_request / 未知码降级（契约§6.2：非枚举码统一降级 bad_request）
  const err = new HttpError(400, `桌面拒绝回退（${code}）${suffix}`, "invalid_command_args");
  err.hint = "entryId 必须是该会话树里存在的条目（可用 /v1/sessions/:id/entries 或 /history 返回的 entryId）";
  return err;
}

/** relay.rewind 抛出的传输/超时/单飞错误 → HTTP（§6.4）：timeout→409 busy+未确认 hint；掉线→409 attached_read_only。 */
function mapAttachRelayError(error) {
  const code = typeof error?.code === "string" ? error.code : "";
  const message = typeof error?.message === "string" ? error.message : "";
  if (code === "relay_timeout") {
    const err = new HttpError(409, `桌面在等待窗口内未确认回退（${message || "timeout"}）`, "busy");
    err.hint = ATTACH_REWIND_UNCONFIRMED_HINT;
    return err;
  }
  if (code === "busy" || code === "relay_busy") {
    const err = new HttpError(409, message || "桌面正在处理另一条回退请求", "busy");
    err.hint = "上一条回退仍在进行，请稍后重试";
    return err;
  }
  if (code === "relay_disconnected") {
    const err = new HttpError(409, "桌面 relay 连接已断开，回退未确认（临时退回只读）", "attached_read_only");
    err.hint = "attach 只读跟随：桌面连接已断开，请刷新历史确认；不会自动重试";
    return err;
  }
  if (code === "relay_unavailable") {
    const err = new HttpError(409, "attach 会话只读跟随，不能在 hub 端回滚", "attached_read_only");
    err.hint = "attach 只读跟随：回滚请在桌面端做";
    return err;
  }
  return mapAttachControlError({ code, message });
}

/**
 * attach `/tree <entryId>`：经 owners 的 relay control 平面转发 `rewind`（不 spawn、不 fork）。
 * 读侧先按会话文件 + leaf overlay/rewind 哨兵校验 target 与幂等；成功复核 leafId === expectedLeaf；
 * 失败按 HUB-CONTRACT.md §6.4 映射 HTTP（无 relay/ops 无 rewind ⇒ 现状 409 attached_read_only）。
 */
async function navigateAttachedSessionTree(session, entryId, { timeoutMs } = {}) {
  const waitMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : Number.isFinite(session.attachRelayRewindTimeoutMs) && session.attachRelayRewindTimeoutMs > 0
        ? session.attachRelayRewindTimeoutMs
        : 5000;
  const relay = session.attachRelay ?? null;
  const relayStatus = typeof relay?.status === "function" ? relay.status(session.id) : null;
  const relayOps = Array.isArray(relayStatus?.ops) ? relayStatus.ops : [];
  if (!relay || relayStatus?.connected !== true || !relayOps.includes("rewind")) {
    const err = new HttpError(409, "attach 会话只读跟随，不能在 hub 端回滚", "attached_read_only");
    err.hint = "attach 只读跟随：回滚请在桌面端做";
    throw err;
  }
  const before = await session.command("get_entries");
  const entries = Array.isArray(before?.entries) ? before.entries : [];
  const leafIdBefore = before?.leafId ?? null;
  const target = entries.find((entry) => entry && entry.id === entryId) ?? null;
  if (!target) {
    const err = new HttpError(400, `entryId=${JSON.stringify(entryId)} 不存在于该会话树`, "invalid_command_args");
    err.hint = "entryId 必须是该会话树里存在的条目（可用 /v1/sessions/:id/entries 或 /history 返回的 entryId）";
    throw err;
  }
  const landing = treeLandingOf(target);
  const expectedLeaf = landing === "before" ? (target.parentId ?? null) : target.id;
  const text = landing === "before" ? (target.type === "custom_message" ? customMessageContentText(target.content) : messageTextOf(target.message)) : null;
  const warnings = landing === "at" ? danglingToolCallWarnings(entries, expectedLeaf) : [];
  if (expectedLeaf === leafIdBefore) {
    // 幂等早退：当前 leaf 已是目标落点（读侧 overlay/pin 已反映），不发 control、不谎报成功。
    invalidateHistoryTreeCache(session);
    if (typeof session.resetRing === "function") {
      session.resetRing(countersFromMessages(activeHistoryMessages(entries, leafIdBefore)));
    }
    return {
      entryId,
      text,
      leafId: leafIdBefore,
      landing,
      unchanged: true,
      ...(warnings.length ? { warnings } : {}),
      message: "已在该点位",
    };
  }
  let result;
  try {
    result = await relay.rewind(session.id, entryId, { timeoutMs: waitMs });
  } catch (err) {
    throw mapAttachRelayError(err);
  }
  if (!result || result.ok !== true) throw mapAttachControlError(result?.error);
  const leafId = result.leafId ?? null;
  if (leafId !== expectedLeaf) {
    const err = new HttpError(
      409,
      `桌面回退落点不一致：leafId=${JSON.stringify(leafId)} 与目标落点（landing=${landing}）的 expectedLeaf=${JSON.stringify(expectedLeaf)} 不一致`,
      "busy",
    );
    err.hint = "换叶未确认（leafId 与目标落点不一致）：请刷新 /history 确认当前活动分支后重试";
    throw err;
  }
  try {
    session.applyLeafOverlay?.(entryId, leafId);
  } catch {
    /* overlay 只是读侧加速；写失败不谎报回退失败 */
  }
  invalidateHistoryTreeCache(session);
  const unchanged = result.unchanged === true;
  return {
    entryId,
    text,
    leafId,
    landing,
    unchanged,
    ...(warnings.length ? { warnings } : {}),
    message: unchanged
      ? "已在该点位"
      : landing === "before"
        ? "已回到该消息之前（同会话原地换叶；发送新内容后落在新分支）"
        : "已回退到该点位之后（同会话原地换叶；发送新内容后落在新分支）",
  };
}

async function navigateSessionTree(session, entryId, opts = {}) {
  if (session?.mode === "attached") return navigateAttachedSessionTree(session, entryId, opts);
  const snap = session.snapshot();
  if (snap.isStreaming || snap.isCompacting || LIVE_RUNNING_STATES.has(snap.status)) {
    const err = new HttpError(409, "会话正在生成或压缩中，不能切换历史位置", "busy");
    err.hint = "等这一轮结束（或先 /abort 停止生成）后再回滚";
    throw err;
  }
  const before = await session.command("get_entries");
  const entries = Array.isArray(before?.entries) ? before.entries : [];
  const leafIdBefore = before?.leafId ?? null;
  const target = entries.find((entry) => entry?.id === entryId) ?? null;
  if (!target) {
    const err = new HttpError(400, `entryId=${JSON.stringify(entryId)} 不存在于该会话树`, "invalid_command_args");
    err.hint = "entryId 必须是该会话树里存在的条目（可用 /v1/sessions/:id/entries 或 /history 返回的 entryId）";
    throw err;
  }
  const commands = await session.command("get_commands").catch(() => null);
  const list = Array.isArray(commands?.commands) ? commands.commands : [];
  const hasRewind = list.some((c) => String(c?.name ?? "").replace(/^\/+/, "") === HUB_REWIND_COMMAND);
  if (!hasRewind) {
    const err = new HttpError(409, "服务端没有加载会话树扩展（/tree 暂不可用）", "unsupported_native_command");
    err.hint = "pi 启动时需加载 hub-tree 扩展（PI_HUB_EXTENSIONS=off 时不加载扩展）；显式新建分支请用 /fork <entryId>";
    throw err;
  }
  const landing = treeLandingOf(target);
  const expectedLeaf = landing === "before" ? target.parentId ?? null : target.id;
  const text = landing === "before" ? (target.type === "custom_message" ? customMessageContentText(target.content) : messageTextOf(target.message)) : null;
  const warnings = landing === "at" ? danglingToolCallWarnings(entries, expectedLeaf) : [];
  if (leafIdBefore === expectedLeaf) {
    // 幂等早退：当前 leaf 已是目标落点（重复点击/超时重试/「已在 parent」），不发 prompt、不重排帧；
    // 仍按活动路径同步 ring/计数（与 TUI 无操作后的回放口径一致，幂等不残留旧窗）。
    invalidateHistoryTreeCache(session);
    if (typeof session.resetRing === "function") {
      session.resetRing(countersFromMessages(activeHistoryMessages(entries, leafIdBefore)));
    }
    return {
      entryId,
      text,
      leafId: leafIdBefore,
      landing,
      unchanged: true,
      ...(warnings.length ? { warnings } : {}),
      message: "已在该点位",
    };
  }
  const result = await session.command("prompt", { message: `/${HUB_REWIND_COMMAND} ${entryId}` });
  // 换叶只改 pi 内存 leaf、不 emit 事件：prompt 一返回就显式清 /history 树缓存（两条失败分支也一样，
  // 因为 prompt 可能已部分生效）；紧随其后的复核/GET /history 必须重新读 pi 的真相。
  invalidateHistoryTreeCache(session);
  if (result?.disposition !== "handled") {
    const err = new HttpError(409, "pi 没有把 /hub-rewind 交给扩展执行（树导航未发生）", "busy");
    err.hint = `prompt 未被扩展处理（disposition=${JSON.stringify(result?.disposition ?? null)} ≠ "handled"）：请重试一次；仍失败请检查 /hub-rewind 扩展是否已加载`;
    throw err;
  }
  const after = await session.command("get_entries");
  const leafId = after?.leafId ?? null;
  if (leafId !== expectedLeaf) {
    const err = new HttpError(409, `树导航未生效：leafId=${JSON.stringify(leafId)} 与目标落点（landing=${landing}）的 expectedLeaf=${JSON.stringify(expectedLeaf)} 不一致`, "busy");
    err.hint = "换叶未生效（leafId 与目标落点不一致）：请刷新 /history 确认当前活动分支后重试，或改用 /fork <entryId> 显式新建分支";
    throw err;
  }
  // 换叶后的两件收尾（dispatch-r12 U6 根治）：
  //   ① 回放窗口失效：换叶只改 pi 内存 leaf、不 emit 事件 ⇒ 旧分支的事件全留在 ring 里，
  //      页面刷新/重连（`since=0`）整段回放，旧分支消息重新出现在列表底部。`resetRing` 丢掉旧窗口
  //      （换叶前的帧不再回放；`seq` 仍单调，不新增 SSE 帧类型——新事件需先在协议仓 events 声明）。
  //   ② 三元组计数按活动路径重算（与 `/history` 同一把尺 `countersFromMessages`）：否则 live key
  //      （`L<turn>:<msg>`）与历史 key 撞号/错位（下一条新消息的 turnIndex 接着旧分支数）。
  // 假会话（既有单测的 FakeSession）没有 `resetRing`：按可选调用降级，不编造 ring 行为。
  if (typeof session.resetRing === "function") {
    session.resetRing(countersFromMessages(activeHistoryMessages(after?.entries, leafId)));
  }
  invalidateHistoryTreeCache(session);
  return {
    entryId,
    text,
    leafId,
    landing,
    unchanged: false,
    ...(warnings.length ? { warnings } : {}),
    message: landing === "before" ? "已回到该消息之前（同会话原地换叶；发送新内容后落在新分支）" : "已回退到该点位之后（同会话原地换叶；发送新内容后落在新分支）",
  };
}

/**
 * gap 判定（契约 `connection.stream.replay.gapFrame` 的唯一触发口径）：
 * 客户端游标落在「环形缓冲已滚掉的区间」或超前本进程已发的 seq 时，中间那段已经不可回放。
 * `since=0` 是首次订阅（客户端还没有游标），永不算 gap。
 * @param {number} since 客户端游标（它最后应用的 seq）
 * @param {{oldestSeq:number, latestSeq:number}} win `session.replayWindow()`
 */
function gapFrom(since, win) {
  if (!(since > 0)) return false;
  return since < win.oldestSeq - 1 || since > win.latestSeq;
}

function sse(req, res, session, since, newSessionClients, liveSnapshot = null, approver = null) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  const visible = (ev) => {
    if (ev.type !== "ui_request" || !session.approval) return true;
    const entry = session.uiPending.get(ev.uiId);
    if (!entry) return false; // never re-open a resolved card from the ring
    return !entry.respond || (approver && (!entry.actor || entry.actor === approver));
  };
  const write = (ev) => {
    if (visible(ev)) res.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
  };
  // 回放窗口只有会话对象才知道（ring + seq）；没有它的会话（测试假对象）按老行为纯回放，不发 gap。
  const win = typeof session.replayWindow === "function" ? session.replayWindow() : null;
  const gap = win ? gapFrom(since, win) : false;
  if (gap) {
    // `gap` 帧先于边界帧，无 `id:`、不进环形缓冲：告诉客户端「你要的那段已经滚掉了，游标作废」。
    // **不回放** ring 是有意的：回放会给出不连续的 seq，客户端会把缺失区间当成「什么都没发生」。
    res.write(`data: ${JSON.stringify({ type: "gap", epoch: win.epoch, since, oldestSeq: win.oldestSeq, latestSeq: win.latestSeq, ts: Date.now() })}\n\n`);
  }
  // 有 gap 时从 latestSeq 订阅（ring 里没有比它更大的 seq ⇒ 自然不回放），否则照旧从请求游标回放。
  const cursor = gap ? win.latestSeq : since;
  const unsubscribe = session.subscribe(write, cursor);
  // 全局帧（`session_added`）不带 `id:`，不占会话的 seq 环形缓冲：新会话不属于当前订阅的会话。
  const writeGlobal = newSessionClients ? (frame) => res.write(frame) : null;
  if (writeGlobal) newSessionClients.add(writeGlobal);
  // 回放结束的边界：客户端首次订阅时用它区分「历史回放」与「新事件」。
  // 注释帧只对自解帧的客户端（安卓）可见；EventSource 的内置解析器不交付注释，
  // 所以再补一帧无 `id:` 的 data 边界（不占 seq、不进环形缓冲，老客户端按未知类型忽略）。
  res.write(": live\n\n");
  // `epoch` = seq 的命名空间（本进程 + 本会话对象）。hub 重启后 seq 从 1 重数，而客户端按
  // `since=lastSeq` 重连并按 seq 去重 ⇒ 游标比新 seq 大，新事件会被整段丢掉（重启后网页里
  // 用户消息不出现，必须刷新）。客户端看到 epoch 变了就把游标归零。
  // 发过 gap 时 `since` = 当时的 latestSeq：客户端的游标作废点就是这里（它随后全量重拉历史）。
  res.write(`data: ${JSON.stringify({ type: "live", since: cursor, ts: Date.now(), epoch: session.epoch ?? null })}\n\n`);
  // 边界**之后**立刻补「当前状态 + 仍在跑的工具」：长工具执行期间没有任何新事件，新订阅的
  // 客户端只能靠这两帧知道「还在跑」，否则会显示空闲、没有停止键（脚本没返回时 web 以为 idle）。
  // 别写回边界之前：网页在 `live` 之前的帧一律丢弃（回放段），安卓同样要求 `boundarySeen`。
  const snap = session.snapshot?.() ?? {};
  res.write(`data: ${JSON.stringify({ type: "status", status: snap.status ?? null, isStreaming: snap.isStreaming ?? null, isCompacting: snap.isCompacting ?? null, replay: true })}\n\n`);
  // additive 全局快照（live_sessions）：每次订阅边界之后补一帧全部 live 会话，供客户端断线对账；
  // 无 id: 行、不占会话 seq；老客户端按未知类型忽略。
  if (writeGlobal && typeof liveSnapshot === "function") {
    try {
      res.write(`data: ${JSON.stringify({ type: "live_sessions", sessions: liveSnapshot() })}\n\n`);
    } catch {
      // 快照构造失败不影响流（下一帧/重连再对账）
    }
  }
  for (const ev of session.activeToolEvents?.() ?? []) res.write(`data: ${JSON.stringify(ev)}\n\n`);
  // EventSource inherits the preceding id even across the live boundary. Clear it for unsequenced dialogs.
  for (const ev of session.activeUiEvents?.() ?? []) {
    if (visible(ev)) res.write(`id:\ndata: ${JSON.stringify(ev)}\n\n`);
  }
  const heartbeat = setInterval(() => {
    // 注释帧给老客户端保活；data 帧给 EventSource 类客户端做静默判死（注释对它是不可见的）
    res.write(": ping\n\n");
    res.write(`data: ${JSON.stringify({ type: "heartbeat", ts: Date.now() })}\n\n`);
  }, HEARTBEAT_MS);
  const cleanup = () => {
    clearInterval(heartbeat);
    unsubscribe();
    if (writeGlobal) newSessionClients.delete(writeGlobal);
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
}

/**
 * 全局 SSE（`GET /v1/events`，dispatch-r13 U4）：不依附任何会话的全局帧订阅口。
 * 与 `sse()` 同一套响应头 / 心跳 / 关闭清理口径，但没有 replay/seq：不读 since、
 * 不写 `id:` 行、不碰任何会话的环形缓冲。连接先写 `live` 边界帧（web/android 现有
 * parser 都要求边界之后才交付帧）与一帧 `live_sessions` 全量快照，之后由
 * `broadcastGlobalFrame` 推 `session_live` / `live_sessions` / `session_added` / `session_renamed` / `session_deleted`。
 * @param {any} req
 * @param {any} res
 * @param {Set<(frame: string) => void>} globalClients 全局订阅写入口集合（`globalEventClients`）
 * @param {null | (() => any[])} [liveSnapshot]
 */
function sseGlobal(req, res, globalClients, liveSnapshot = null) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  const write = (frame) => res.write(frame);
  // 轻量游标（client-audit 04 E4）：live 边界帧带 sessionsDigest = 这份 live_sessions 快照的摘要 sha256；
  // 与快照用同一份 rows 计算，保证「边界帧的摘要 == 紧随其后的快照」（客户端据此对账，无需 replay/seq）。
  let snapRows = null;
  if (typeof liveSnapshot === "function") {
    try {
      snapRows = liveSnapshot();
    } catch {
      snapRows = null; // 快照构造失败不影响流（下一帧/重连再对账）
    }
  }
  const digest = Array.isArray(snapRows) ? sessionsDigest(snapRows) : null;
  res.write(": live\n\n");
  res.write(`data: ${JSON.stringify({ type: "live", epoch: null, ts: Date.now(), ...(digest ? { sessionsDigest: digest } : {}) })}\n\n`);
  if (Array.isArray(snapRows)) {
    const snapFrame = `data: ${JSON.stringify({ type: "live_sessions", sessions: snapRows })}\n\n`;
    res.write(snapFrame);
  }
  globalClients.add(write);
  const heartbeat = setInterval(() => {
    // 注释帧给老客户端保活；data 帧给 EventSource 类客户端做静默判死（注释对它是不可见的）
    res.write(": ping\n\n");
    res.write(`data: ${JSON.stringify({ type: "heartbeat", ts: Date.now() })}\n\n`);
  }, HEARTBEAT_MS);
  const cleanup = () => {
    clearInterval(heartbeat);
    globalClients.delete(write);
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
}

/**
 * @param {{fetchJson?:Function, admin?:{exit?:Function, spawnImpl?:Function, now?:Function, env?:object}}} [opts]
 *   T5 起启动不再自动清理 UPLOAD_DIR（附件自动 TTL 已冻结关闭）。
 *   `admin` 只给测试注入（`exit` 换成空函数，否则一次重启路由就把测试进程退了）。
 */
export function createHubServer({
  fetchJson,
  admin: adminOptions = {},
  livenessScanMs = 2000,
  idleMs = IDLE_MS,
  reaperIntervalMs = 60000,
  autoUpdateIntervalMs = 60000,
  autoUpdate: autoUpdateOptions = {},
  attachRelay = null,
  now = Date.now,
} = {}) {
  // attach relay ingress 默认不启动（测试/历史调用共享真实 XDG_CONFIG/XDG_RUNTIME，自动 bind 会有副作用）；
  // 生产入口 `src/cli/serve.mjs` 显式传 `attachRelay: true`。对象形式支持 {enabled, socketPath, tokenFile, timeoutMs, ...}。
  const attachRelayOptions = attachRelay === true ? { enabled: true } : attachRelay && typeof attachRelay === "object" ? attachRelay : null;
  const attachRelayEnabled = Boolean(attachRelayOptions && attachRelayOptions.enabled !== false);
  const attachRelayRewindTimeoutMs = Number.isFinite(attachRelayOptions?.timeoutMs) && attachRelayOptions.timeoutMs > 0 ? attachRelayOptions.timeoutMs : 5000;
  const adminDeps = { exit: (code) => process.exit(code), ...adminOptions };
  /** 会话不活跃标记文件（与 workspaces-inactive.json 同目录；dispatch-r12 §1.1）。 */
  const sessionInactiveStateFile = path.join(CONFIG_DIR, SESSIONS_INACTIVE_FILE);
  const readSessionInactiveIds = () => new Set(readSessionInactiveState(sessionInactiveStateFile).inactive.keys());
  /** 设置/清除会话不活跃标记；清除时没标记就不写盘（幂等无副作用）。 */
  const writeSessionInactive = (id, inactive) => {
    const state = readSessionInactiveState(sessionInactiveStateFile);
    if (inactive === false && !isSessionInactive(state, id)) return;
    writeSessionInactiveState(sessionInactiveStateFile, setSessionInactiveState(state, id, inactive, Date.now()));
  };
  /** Q10/H-4 等待观测（只增兼容）：插件侧等待已退役，恒 false / 0。 */
  const rowWaiting = () => WAITING_NONE;
  /**
   * live 会话的唯一投影（DESIGN §2.2）：`deriveSessionState()` 是唯一计算点。
   * 后台保活只在非 active、未交棒时显示 parked；旧 pi-auto 判活仍退役。
   */
  const sessionStateOfLive = (snap, sessionObj = null, inactiveIds = null) => {
    const id = snap?.id ?? sessionObj?.id ?? null;
    const active = workingStateOf(snap) || workingStateOf(sessionObj);
    // 已交棒出去（handedOffTo 只对 relation=handoff 有值）的旧会话非 active ⇒ 强制 inactive
    // （DESIGN §2.2 P1-3 #1；spawn/relay/fork 不写 handedOffTo，父会话保持原判据）。
    const handoff = id ? handedOffTo(id) : null;
    return deriveSessionState({
      id,
      live: true,
      attached: sessionObj?.mode === "attached",
      working: active,
      parked: sessionObj?.hasBackgroundWork === true,
      inactive: inactiveIds instanceof Set ? inactiveIds.has(id) : false,
      handedOffTo: handoff,
      cwd: snap?.cwd ?? sessionObj?.cwd ?? null,
      sessionFile: snap?.sessionFile ?? sessionObj?.sessionFile ?? null,
      meaningful: snap ? isMeaningfulLiveSession(snap) : false,
    });
  };
  /** 判活三态（dispatch-r12 §1.2）：legacy alias，由唯一投影导出（不再另算一份）。 */
  const livenessFor = (snap, sessionObj = null) => sessionStateOfLive(snap, sessionObj, null).liveness;
  /**
   * 已连接的 SSE 写入口（`/v1/sessions/:id/events`）。
   * `session.emit` 只给该会话自己的订阅者；新会话出现时必须广播给**所有**连着的客户端，
   * 否则抽屉里看不到 handoff/fork 刚派生出的那一条（PLAN r6-compat F4）。
   * @type {Set<(frame: string) => void>}
   */
  const newSessionClients = new Set();
  /**
   * 全局 SSE 写入口（`GET /v1/events`，dispatch-r13 U4）：不依附任何会话，无 replay/seq。
   * 只收全局帧（live_sessions/session_live/session_added/session_renamed/session_deleted）；心跳/关闭同 `sse()`。
   * @type {Set<(frame: string) => void>}
   */
  const globalEventClients = new Set();
  /**
   * 全局帧统一投递口：per-session SSE 的老客户端（`newSessionClients`）与全局流
   * （`globalEventClients`）都发同一帧，旧客户端兼容与 U4 实时性并行成立。
   * @param {string} frame
   */
  const broadcastGlobalFrame = (frame) => {
    for (const write of [...newSessionClients, ...globalEventClients]) {
      try {
        write(frame);
      } catch {
        // 断掉的连接由各自 SSE 的 cleanup 移除，不因为一个死连接拖垮整个广播
      }
    }
  };
  /**
   * 全局事件帧统一入口（`broadcastGlobalEvent(type, body)`）：把 `{ type, ...body }` 序列化成无 `id:`
   * 的全局帧，经 `broadcastGlobalFrame` 同时投给会话流（`newSessionClients`）与全局流（`globalEventClients`）。
   * 搭成独立 helper 是为了让 `check-protocol` 能从调用点静态抽出「哪些事件走全局投递」（事件 scope 机检）。
   */
  const broadcastGlobalEvent = (type, body = {}) => {
    broadcastGlobalFrame(`data: ${JSON.stringify({ type, ...body })}\n\n`);
  };
  /** 取 registry 里的真会话对象（为了读 activeTools / state；快照里没有 activeTools）。 */
  const sessionObjectFor = (id) => (registry.live instanceof Map ? registry.live.get(id) ?? null : null);
  /**
   * live 帧行的「内容更新时间」：未读绿点（`updatedAt > readAt`）与最近活跃排序的判据。
   *
   * 优先级：磁盘内容时间 / 会话内容钟（`lastContentAt`，只在真实内容/轮次事件推进）取较大者 →
   * `startedAt`（会话创建时间；不随时间漂移）。**绝不**用 `lastActivity`（只读 RPC response / lease /
   * 心跳都会 touch 它）或 `new Date()` 当「现在」：那会把刚读过的会话重新推成已完成未读（2026-12-23 回归）。
   * @param {string} id
   * @param {any} [snap] registry 事件/快照（可缺 sessionFile）
   * @returns {string|null}
   */
  const liveContentUpdatedAt = (id, snap = null) => {
    const sessionObj = sessionObjectFor(id);
    const file = snap?.sessionFile ?? sessionObj?.sessionFile ?? sessionObj?.state?.sessionFile ?? null;
    const contentMs = contentUpdatedAtMs(file, sessionObj?.lastContentAt);
    if (contentMs > 0) return new Date(contentMs).toISOString();
    const startedAt = snap?.startedAt ?? sessionObj?.startedAt;
    if (typeof startedAt === "string" && startedAt) return startedAt;
    if (Number.isFinite(startedAt)) return new Date(startedAt).toISOString();
    return null;
  };
  /** live_sessions 快照行的同一口径（server 内部帧；与 /v1/sessions 行只保留活跃状态所需字段）。
   * `inactive`（dispatch-r13 §1.4）：会话级不活跃标记，布尔缺省 false；快照与 delta 同口径。 */
  const liveRowOfSnapshot = (snap, inactiveIds = null) => {
    const sessionObj = sessionObjectFor(snap.id);
    const state = sessionStateOfLive(snap, sessionObj, inactiveIds);
    const waiting = rowWaiting(snap, sessionObj);
    return {
      id: snap.id,
      cwd: snap.cwd ?? "",
      live: true,
      status: snap.status ?? null,
      lastStatus: rowLastStatus(snap, null),
      isStreaming: Boolean(snap.isStreaming),
      isCompacting: Boolean(snap.isCompacting),
      parked: state.parked,
      liveness: state.liveness,
      waiting: waiting.waiting,
      expectWakeCount: waiting.expectWakeCount,
      updatedAt: liveContentUpdatedAt(snap.id, snap),
      inactive: inactiveIds instanceof Set ? inactiveIds.has(snap.id) : false,
      // 注意：`live_sessions` 帧行形状由契约 events.fields 冻结（复核 P2-3）。SessionView 权威字段
      //（presence/work/owner/revivable…）只进 `/v1/sessions` 行与 `/v1/admin/status.liveSessions`；
      // 若要扩到 SSE 快照/增量，须先在 endpoints.json + fixture + PROTOCOL.md 声明（Phase 2）。
    };
  };
  const liveRowsSnapshot = () => {
    const inactiveIds = readSessionInactiveIds();
    return [
      ...registry.list().map((snap) => liveRowOfSnapshot(snap, inactiveIds)),
      ...externalLiveRows().map(externalLiveSnapshotRow),
    ];
  };
  /** 最近一次已广播的 liveness（对账扫描只看变化，避免每 2 s 刷屏）。 */
  const lastLiveLiveness = new Map();
  /** 外部主人的最近一次已广播状态签名（含 cwd，供消失时补 live:false 帧）。 */
  const lastExternalLive = new Map();
  /** 广播一帧 session_live（status 事件与 liveness 对账扫描共用同一份构造/广播口径）。 */
  const broadcastSessionLive = (ev) => {
    const live = ev.live !== false;
    const sessionObj = live ? sessionObjectFor(ev.id) : null;
    const liveness = live ? ev.liveness ?? livenessFor(ev, sessionObj) : LIVENESS.inactive;
    const waiting = live ? rowWaiting(ev, sessionObj) : { waiting: false, expectWakeCount: 0 };
    if (live) lastLiveLiveness.set(ev.id, liveness);
    else lastLiveLiveness.delete(ev.id);
    const payload = {
      id: ev.id,
      cwd: ev.cwd ?? "",
      live,
      status: ev.status ?? null,
      lastStatus: live ? ev.lastStatus ?? rowLastStatus(ev, null) : "done",
      isStreaming: Boolean(ev.isStreaming),
      isCompacting: Boolean(ev.isCompacting),
      parked: live && liveness === LIVENESS.parked,
      liveness,
      waiting: waiting.waiting,
      expectWakeCount: waiting.expectWakeCount,
      // 只增字段（dispatch-r13 §1.4）：会话级不活跃标记（live:false 帧也带真实标记，供客户端回收槽位/徽标）。
      inactive: readSessionInactiveIds().has(ev.id),
      // 内容时间（磁盘内容时间/内容钟/startedAt），不是 lastActivity：见 liveContentUpdatedAt。
      updatedAt: liveContentUpdatedAt(ev.id, ev) ?? (typeof ev.updatedAt === "string" ? ev.updatedAt : null),
      ...(live ? {} : { reason: ev.reason ?? "stop" }),
      ts: Date.now(),
    };
    broadcastGlobalEvent("session_live", payload);
  };
  // 存活会话状态变化（additive 全局 SSE：session_live）；registry 在下面构造，回调延迟执行。
  const onRegistryLiveEvent = (ev) => {
    broadcastSessionLive(ev);
  };
  /** attach relay server（仅 attachRelay 启用时构造；默认 null）。 */
  let attachRelayServer = null;
  const registry = new Registry({
    log,
    onLiveEvent: onRegistryLiveEvent,
    // 队列影子/帧保持在会话创建时就位（DESIGN §4.4）：首帧 queue 起就带 items/version。
    // 会话改名走全局广播（client-audit 04 E2）：pi-session 的 emit() 优先调 globalFrameHook，
    // 经 broadcastGlobalEvent 同时投递会话流（newSessionClients）与全局流（globalEventClients）。
    onSession: (session) => {
      attachQueueShadow(session);
      if (attachRelayServer && session?.mode === "attached") {
        session.attachRelay = attachRelayServer;
        session.attachRelayRewindTimeoutMs = attachRelayRewindTimeoutMs;
      }
      session.globalFrameHook = (event) => {
        if (event?.type !== "session_renamed") return false;
        broadcastGlobalEvent("session_renamed", { name: event.name ?? null });
        return true;
      };
    },
  });
  /**
   * 外部主人活着（不属于 registry）的 live 行（桌面 TUI / taskboard headless / peer CLI）。
   * pending 由文件尾最后一条 message 的语义判定（与 attach 同一个 `turnPending`），不 attach 不 spawn。
   */
  const externalLiveRows = () => {
    const owners = externalLiveOwners({ agentDir: AGENT_DIR });
    if (!owners.size) return [];
    const liveIds = new Set(registry.list().map((row) => row.id));
    const inactiveIds = readSessionInactiveIds();
    const out = [];
    for (const entry of listSessions({ limit: Number.MAX_SAFE_INTEGER })) {
      if (liveIds.has(entry.id)) continue;
      const ext = owners.get(path.resolve(entry.file));
      if (!ext) continue;
      const pending = entry.pending === true;
      out.push({
        id: entry.id,
        name: entry.name,
        preview: entry.preview,
        firstUserText: entry.preview,
        cwd: entry.cwd,
        cwdExists: entry.cwdExists,
        model: entry.model,
        updatedAt: entry.updatedAt,
        createdAt: entry.createdAt,
        live: true,
        status: pending ? "running" : "idle",
        lastStatus: pending ? "running" : (entry.lastStatus ?? "done"),
        isStreaming: pending,
        isCompacting: false,
        parked: false,
        liveness: pending ? LIVENESS.active : LIVENESS.inactive,
        pid: ext.pid,
        inactive: inactiveIds.has(entry.id),
        empty: entry.empty && !pending,
        pending,
      });
    }
    return out;
  };
  /** live_sessions / session_live 帧行（字段面受契约冻结，只挑既有键）。 */
  const externalLiveSnapshotRow = (row) => ({
    id: row.id,
    cwd: row.cwd,
    live: true,
    status: row.status,
    lastStatus: row.lastStatus,
    isStreaming: Boolean(row.isStreaming),
    isCompacting: Boolean(row.isCompacting),
    parked: false,
    liveness: row.liveness,
    waiting: false,
    expectWakeCount: 0,
    updatedAt: row.updatedAt,
    inactive: row.inactive === true,
  });
  /** /v1/sessions?live=1 的完整行（与 mergedSessions 行同形，供客户端把外部行并入列表）。 */
  const externalLiveListRow = (row) => ({
    id: row.id,
    name: row.name ?? null,
    preview: row.preview ?? null,
    cwd: row.cwd ?? "",
    cwdExists: row.cwdExists !== false,
    model: row.model ?? null,
    updatedAt: row.updatedAt,
    createdAt: row.createdAt,
    live: true,
    status: row.status,
    pid: row.pid ?? null,
    parked: false,
    liveness: row.liveness,
    waiting: false,
    expectWakeCount: 0,
    inactive: row.inactive === true,
    lastStatus: row.lastStatus,
    empty: row.empty === true,
    ...lineageForRow(row.id),
  });
  /** attach-eligible 判据（relay hello 校验与冷 hub `GET /v1/sessions/:id` 顶层 relay 同口径）：
   *  已 open 的会话必须是 AttachedSession；否则文件存在且 `readOwner`→`livePlan` 为 attach（不是 hub spawn live）；未知一律 false。 */
  const isAttachEligibleSession = (sessionId) => {
    const live = registry.get(sessionId);
    if (live) return live.mode === "attached";
    const entry = findSession(sessionId);
    const file = entry?.file ?? findSessionFileById(sessionId);
    if (!file) return false;
    try {
      return livePlan(readOwner(file), { childPid: null }).kind === "attach";
    } catch {
      return false;
    }
  };
  if (attachRelayEnabled) {
    attachRelayServer = createAttachRelayServer({
      configDir: attachRelayOptions.configDir ?? CONFIG_DIR,
      env: attachRelayOptions.env ?? process.env,
      listenInfo: attachRelayOptions.listenInfo,
      socketPath: attachRelayOptions.socketPath,
      tokenFile: attachRelayOptions.tokenFile,
      token: attachRelayOptions.token,
      timeoutMs: attachRelayOptions.timeoutMs,
      helloTimeoutMs: attachRelayOptions.helloTimeoutMs,
      isAttachEligible: isAttachEligibleSession,
      onLeafChanged: (sessionId, entryId, leafId) => {
        const session = registry.get(sessionId);
        if (!session) return;
        try {
          session.applyLeafOverlay?.(entryId, leafId);
        } catch {
          /* ignore */
        }
        invalidateHistoryTreeCache(session);
      },
      log: (...args) => log("attach relay", ...args),
    });
  }

  /** 判活对账扫描：宿主保活续期、失效等不一定伴随 pi RPC status 事件。 */
  const scanLiveness = () => {
    const changed = [];
    for (const [id, session] of registry.live) {
      if (session?.closed) continue;
      const snap = typeof session?.snapshot === "function" ? session.snapshot() : session;
      const liveness = livenessFor({ ...snap, id: snap?.id ?? id }, session);
      if (lastLiveLiveness.get(id) === liveness) continue;
      broadcastSessionLive({
        id,
        cwd: snap?.cwd ?? session?.cwd ?? "",
        live: true,
        status: snap?.status ?? null,
        isStreaming: snap?.isStreaming,
        isCompacting: snap?.isCompacting,
        pid: snap?.pid ?? session?.pid ?? null,
        updatedAt: liveContentUpdatedAt(id, snap),
        liveness,
      });
      changed.push(id);
    }
    for (const id of [...lastLiveLiveness.keys()]) if (!registry.live.has(id)) lastLiveLiveness.delete(id);
    // 外部主人（不在 registry）：出现/轮次状态变化/消失也发 session_live，客户端列表无需点击即可刷新。
    const external = externalLiveRows();
    const externalById = new Map(external.map((row) => [row.id, row]));
    for (const row of external) {
      if (registry.live.has(row.id)) continue;
      const sig = `${row.liveness}|${row.status ?? ""}|${row.lastStatus ?? ""}|${row.isStreaming ? 1 : 0}|${row.inactive ? 1 : 0}|${row.cwd ?? ""}`;
      const prev = lastExternalLive.get(row.id);
      if (prev?.sig === sig) continue;
      lastExternalLive.set(row.id, { sig, cwd: row.cwd ?? "" });
      broadcastSessionLive({
        id: row.id,
        cwd: row.cwd ?? "",
        live: true,
        status: row.status ?? null,
        lastStatus: row.lastStatus ?? null,
        isStreaming: row.isStreaming === true,
        isCompacting: row.isCompacting === true,
        pid: row.pid ?? null,
        updatedAt: row.updatedAt,
        liveness: row.liveness,
      });
      changed.push(row.id);
    }
    for (const id of [...lastExternalLive.keys()]) {
      if (registry.live.has(id)) {
        lastExternalLive.delete(id);
        continue;
      }
      if (externalById.has(id)) continue;
      const prev = lastExternalLive.get(id);
      lastExternalLive.delete(id);
      broadcastSessionLive({ id, cwd: prev?.cwd ?? "", live: false, reason: "stop" });
      changed.push(id);
    }
    return changed;
  };
  const livenessTimer =
    Number(livenessScanMs) > 0
      ? setInterval(() => {
          try {
            scanLiveness();
          } catch (err) {
            log("liveness scan error", err?.message ?? String(err));
          }
        }, Number(livenessScanMs))
      : null;
  livenessTimer?.unref?.();

  /**
   * 广播一条新会话（`{type:"session_added", session, reason}`）。
   * `reason`：`create`（`POST /v1/sessions`）/ `fork`（fork/clone 路由）/ `handoff`（历史 `/v1/handoff`，路由已退场）。
   * `session` 行与 `/v1/sessions` 同一形状（含嵌套 `lineage`）；在枚举后构建，避免连接在手变时抛。
   * @param {string} id
   * @param {"create"|"fork"|"handoff"} reason
   */
  const broadcastSessionAdded = (id, reason) => {
    if (!id) return;
    const row =
      mergedSessions(registry, { inactiveIds: readSessionInactiveIds(), liveLiveness: (snap, obj) => livenessFor(snap, obj), externalOwners: externalLiveOwners({ agentDir: AGENT_DIR }) }).sessions.find((r) => r.id === id) ??
      { id, inactive: false, lineage: lineageFor(id) };
    // payload 直接带聚合好的血缘 + pi 会话头的父 id：客户端插行时不用再回拉一次详情。
    broadcastGlobalEvent("session_added", {
      session: row,
      lineage: row.lineage,
      parentSessionId: piParentOf(id),
      reason,
    });
    log("session_added", id, reason);
  };

  /**
   * 广播一条会话被真删除（`{type:"session_deleted", id, reason:"delete"}`）。
   * 只由 `DELETE /v1/sessions/:id?delete=1` 的成功路径调用：**stop 不算删除**（不带 `delete=1`
   * 只是停子进程，会话还能续），所以 stop 分支不广播。帧形状与 `session_added` 同层：
   * 走 `broadcastGlobalFrame`（`newSessionClients` + `globalEventClients`），`data:` 帧不带 `id:` 行、不占会话 seq。
   * @param {string} id
   */
  const broadcastSessionDeleted = (id) => {
    if (!id) return;
    broadcastGlobalEvent("session_deleted", { id, reason: "delete" });
    log("session_deleted", id);
  };
  // maintenance-slim-r2 T5：附件/导出自动回收已冻结（默认关闭）；不再在启动时扫 UPLOAD_DIR 删文件。
  const token = AUTH_DISABLED ? null : (readToken() ?? ensureToken());
  const pairing = new PairingStore({ configDir: CONFIG_DIR, log });
  // 工作区「不活跃」标记（mobile-ux-r1 契约 A）：与 boot-sessions.json 同目录（configDir）。
  const inactiveStateFile = path.join(CONFIG_DIR, INACTIVE_FILE);
  // 签名口径在进程启动时读一次 env：默认只验设备 token 的 sha256；=1 才强制 ECDSA。
  const needSignature = requireSignature(process.env);
  // Web 会话只在内存：hub 重启 = 所有浏览器重新登录（不落盘就没有 session 文件泄漏面）
  const webAuth = new WebAuth({ token, log });
  // 独立运维控制权限域（Q1/Q6/Q7，session-ops-panel-r1 Phase 1）：只在特权路由上被动询问；
  // 不活动时不影响现有鉴权链（普通会话/聊天路由不经过它）。
  const cookieForOps = (req, auth) => (auth?.via === "cookie" ? webAuth.cookieValue(req) : null);
  // R1（user-todo-20261222）：本机回环直连（isLocalRequest：回环对端且无代理头）的 web cookie 默认 operator；
  // 带任何代理头/非回环来源的普通 login cookie 仍是 viewer（负控）；OTP/主令牌/设备令牌口径不变。
  const isOperator = (req, auth) =>
    isOpsOperator({ configDir: CONFIG_DIR, auth, cookieValue: cookieForOps(req, auth), localRequest: isLocalRequest(req) });
  const requireOperator = (req, auth) => {
    if (!isOperator(req, auth)) throw new HttpError(403, "operator authorization required", "operator_required");
  };
  /**
   * `/v1/admin/*` 只读 GET 的鉴权（Q6）：operator（主令牌/设备令牌/已授权 cookie）恒放行（true）；
   * 主机侧开关开启时 cookie 只读放行（false，路由据此剥离 logTail/updateHint 等主机命令）；
   * 其余仍按旧门 403 `admin_requires_token`（未授权 cookie 默认拒）。
   */
  const requireAdminRead = (req, auth) => {
    if (isOperator(req, auth)) return true;
    if (isOpsReadOnlyAdminOpen({ configDir: CONFIG_DIR, auth, cookieValue: cookieForOps(req, auth), localRequest: isLocalRequest(req) })) return false;
    requireAdminToken(auth);
    return false;
  };
  // 建会话短窗口幂等（客户端 `clientRequestId`）：连点发送/并发重试不重复 spawn 同名会话。
  const sessionCreateIdem = createSessionCreateIdempotency({ now });
  // 投 prompt 短窗口幂等（客户端 `clientMessageId`，client-audit 04 E9）：10 min 内同键重复/并发只投递一次。
  const promptIdem = createPromptIdempotency({ now });
  // 一次性登录码（M4）：只在内存，单次消费、2 min TTL（otp.mjs 的 OTP_TTL_MS）
  const otpStore = createOtpStore();
  const otpCreateLimited = slidingWindowLimiter();
  const otpRedeemLimited = slidingWindowLimiter();
  // 原生 pi 网关配置写限速（每身份 10 次/分）：主令牌/设备/配对 cookie 各自独立桶。
  const piGatewayWriteLimited = slidingWindowLimiter({ limit: 10, windowMs: 60 * 1000 });
  const piGatewayIdentity = (req, auth) => {
    if (auth.primary) return "primary";
    if (auth.device?.id) return `device:${auth.device.id}`;
    if (auth.via === "cookie") {
      const cookieKey = opsClientKeyOfCookie(cookieForOps(req, auth));
      return `cookie:${cookieKey ?? peerIp(req)}`;
    }
    if (auth.user) return `proxy:${auth.user}`;
    return `ip:${peerIp(req)}`;
  };
  // 会话正文搜索限速（每身份 30 次/分，契约 shared.sessionSearch.ratePerMinute）：与网关写限速分桶。
  const sessionSearchLimited = slidingWindowLimiter({ limit: SESSION_SEARCH.ratePerMinute, windowMs: 60 * 1000 });
  // 反代可信身份（M6）与 TOTP（M5）在进程启动时各读一次 env：
  // PI_HUB_TRUST_PROXY / PI_HUB_PROXY_SECRET / PI_HUB_PROXY_CIDRS / PI_HUB_PROXY_USER_HEADER、PI_HUB_TOTP_SECRET
  const proxyTrust = parseTrustProxyEnv(process.env);
  // 入站来源网段白名单（独立于鉴权）：默认只放行回环 + RFC1918 + CGNAT + 链路本地，
  // `PI_HUB_ALLOW_CIDRS=*` 关闭限制。写错了就让进程起不来，不要静默变成“全放行”。
  let allowCidrs;
  try {
    allowCidrs = allowCidrsFromEnv(process.env);
  } catch (err) {
    log("PI_HUB_ALLOW_CIDRS invalid:", err.message);
    throw err;
  }
  // 显式白名单是「完全替换默认集合」：按文档收窄成运营商前缀后，本机回环也会被一并取消 ——
  // 那会让 adb reverse 配对 / 本机浏览器 / CLI 管理路由全回 403，而用户只会看到“连不上”。
  // 只告警不改语义（显式就是显式）。
  if (!allowCidrsCoverLoopback(allowCidrs)) {
    log(
      "⚠ PI_HUB_ALLOW_CIDRS 不含本机回环（127.0.0.0/8,::1/128）：USB 转发配对、本机浏览器、CLI 管理路由都会回 403 ip_not_allowed",
    );
  }
  /**
   * 限速/审计用的客户端 IP。默认是 socket 对端；`PI_HUB_TRUST_FORWARDED_FOR=1` 且对端在
   * `PI_HUB_PROXY_CIDRS` 内时改用 `x-forwarded-for` 首跳（公网反代场景，否则全世界共用一个桶）。
   * 注意：`PI_HUB_ALLOW_CIDRS` 的判定仍用**对端**地址，不受这里影响。
   */
  const peerIp = (req) => resolveClientIp(req, proxyTrust);
  // 重诊断限速（DESIGN §3.2.2 P2-5）：`POST /v1/doctor` 每身份 5 次/分；普通只读走缓存结果。
  const doctorLimited = slidingWindowLimiter({ limit: 5, windowMs: 60 * 1000 });
  const operatorIdentityOf = (req, auth) => {
    if (auth?.primary) return "primary";
    if (auth?.device?.id) return `device:${auth.device.id}`;
    if (auth?.via === "cookie") return `cookie:${opsClientKeyOfCookie(webAuth.cookieValue(req)) ?? "unknown"}`;
    return `ip:${peerIp(req)}`;
  };
  /** 更新任务归属用的稳定非秘密 principal：OTP/主令牌 = primary；设备登录 = device:<id>；其余 cookie 按哈希。 */
  const opsPrincipalKeyOf = (req, auth) => {
    if (auth?.primary || auth?.via === "disabled") return "primary";
    if (auth?.device?.id) return `device:${auth.device.id}`;
    if (auth?.via === "proxy") return auth.user ? `proxy:${auth.user}` : "proxy";
    if (auth?.via === "cookie") {
      const web = webAuth.session(webAuth.cookieValue(req));
      if (web.ok && web.principal) return web.principal;
      const key = opsClientKeyOfCookie(webAuth.cookieValue(req));
      return key ? `cookie:${key}` : "cookie:unknown";
    }
    return "unknown";
  };
  // Bind both steps to the same authenticated endpoint identity. No extra
  // operator grant, pairing or login. Never collapse distinct proxy users.
  const approvalActor = (req, auth) => {
    if (auth.via === "proxy") return auth.user ? "proxy:" + auth.user : null;
    if (auth.via === "bearer" || auth.device?.id || auth.via === "cookie") return operatorIdentityOf(req, auth);
    return null;
  };
  const totpSecret = loadTotpSecret(process.env.PI_HUB_TOTP_SECRET);
  /** TOTP 已用步号（防同窗口重放）：步号 → 命中时间，60 s 清理。 */
  const totpCounters = new Map();
  const checkTotp = (code) => {
    if (!totpSecret) return true;
    const now = Date.now();
    for (const [counter, at] of totpCounters) if (now - at > TOTP_COUNTER_TTL_MS) totpCounters.delete(counter);
    return verifyTotp(totpSecret, code, {
      usedCounters: {
        has: (counter) => totpCounters.has(counter),
        add: (counter) => totpCounters.set(counter, now),
      },
    });
  };
  /**
   * 建网页会话 + 下发 cookie。`ttlMs` 只用于一次性码兑换（`sessionTtlMs`）：
   * web-auth.mjs 的 createSession 没有 per-call TTL，这里建完再改台账条目的 expiresAt，
   * 保证 cookie Max-Age 与台账一致（模块本身不改，归 AUTH-1）。
   */
  function issueWebSession(req, res, { ip = null, ttlMs = null, reason = "web", principal = null } = {}) {
    const issued = webAuth.createSession({ ip, ua: req.headers["user-agent"] ?? null, principal });
    // 配对式一次授权（Q1）：OTP 只能由主机侧 loopback+主令牌生成，兑换成功即把该浏览器会话
    // 记进 ops-auth.json（operator、默认信任、可撤销）；普通 login 表单换的 cookie 仍是只读 viewer。
    if (reason === "otp" || reason === "device") {
      const clientKey = createHash("sha256").update(issued.session).digest("hex");
      const granted = grantOpsClient({ configDir: CONFIG_DIR, clientKey, now: Date.now() });
      if (!granted.ok) log("web ops authorize skipped", ip ?? "unknown", granted.error ?? "unknown");
      else log("web ops authorized", ip ?? "unknown", clientKey.slice(0, 12));
    }
    let expiresAt = issued.expiresAt;
    if (ttlMs !== null) {
      expiresAt = Date.now() + ttlMs;
      const entry = webAuth.sessions.get(createHash("sha256").update(issued.session).digest("hex"));
      if (entry) entry.expiresAt = expiresAt;
    }
    log("web session issued", reason, ip ?? "unknown", ttlMs === null ? "default-ttl" : `${ttlMs}ms`);
    return json(
      res,
      200,
      { ok: true, sessionId: issued.id, expiresAt: new Date(expiresAt).toISOString() },
      {
        "set-cookie": sessionCookie(issued.session, {
          secure: isSecureRequest(req),
          maxAgeSeconds: ttlMs === null ? webAuth.ttlSeconds : Math.floor(ttlMs / 1000),
        }),
      },
    );
  }
  // /v1/web/* 的 8 条处理体在 src/web-surface.mjs（decouple-r1 S2）；这里只注入依赖。
  const webSurface = createWebSurface({
    webAuth,
    otpStore,
    otpCreateLimited,
    otpRedeemLimited,
    matchesPrimaryToken,
    checkTotp,
    verifyDeviceToken: (presented) => pairing.verifyDeviceToken(presented),
    peerIp,
    readJsonBody,
    issueWebSession,
    sleep,
    loginFailureDelayMs: LOGIN_FAILURE_DELAY_MS,
    token,
    authDisabled: AUTH_DISABLED,
    bearerToken,
    isLocalRequest,
    isSecureRequest,
    sessionCookie,
    clearSessionCookie,
    handleWebSessionsList,
    handleWebSessionRevoke,
    json,
    log,
  });
  const updates = new UpdateChecker(fetchJson ? { fetchJson } : {});
  // pi 版本可见性（PLAN 约束 5）：后台探测一次并每 10 min 刷新，`/v1/health` 读快照。
  // 不 await：pi 挂死时 health 不能跟着挂；拿不到版本就只是字段为 null。
  startPiVersionRefresh(PI_BIN);
  // 周期回收兜底（60s）：只清没有 settled 或后台租约结束后没有下一轮的空闲会话。
  const reaper = setInterval(() => {
    try {
      registry.reap(idleMs);
    } catch (err) {
      log("reaper error", err?.message ?? String(err));
    }
  }, reaperIntervalMs);
  reaper.unref();

  /** 进程启动时间（`/v1/health.startedAt`；客户端靠它算「重启成功了没」/运行时长）。 */
  const startedAt = new Date().toISOString();
  // K1 版本错配可见性：本进程安装前缀里的 package.json（磁盘版本）与启动时的 web 资产版本。
  // 磁盘被 `npm i -g` 换过而进程没重启时，这两个字段就会亮；不读会话内容、不写盘。
  const SELF_PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
  const installedVersionAtBoot = readPackageVersion(SELF_PKG);
  const assetsAtBoot = readWebAssetsVersion(webRoot());
  // 当前 dist 版本最多缓存 5 s：health 是高频轮询，每次读文件会拖慢。
  let assetsNowCache = { at: 0, value: assetsAtBoot };
  const currentAssetsVersion = () => {
    const now = Date.now();
    if (now - assetsNowCache.at < 5000) return assetsNowCache.value;
    const value = readWebAssetsVersion(webRoot());
    assetsNowCache = { at: now, value };
    return value;
  };
  /** K1 读数（`/v1/health` 与 `AdminControl.serviceView` 共用同一份，避免同名同义两答案）。 */
  const currentVersionSkew = () =>
    versionSkewSnapshot({
      version: HUB_VERSION,
      installedVersion: readPackageVersion(SELF_PKG),
      assetsAtBoot,
      assetsNow: currentAssetsVersion(),
    });

  let exitingForRestart = false;
  /**
   * 重启已 spawn：响应发出后 ~300 ms 关服务并退出，让新进程接过端口。
   * 关之前必须清掉 SSE 长连接（`closeAllConnections`），否则 server.close() 会一直等下去。
   */
  function exitSoonForRestart() {
    if (exitingForRestart) return;
    exitingForRestart = true;
    setTimeout(() => {
      try {
        clearInterval(reaper);
        if (livenessTimer) clearInterval(livenessTimer);
        autoUpdateScheduler.stop();
        registry.closeAll({ force: true });
        server.close();
        server.closeAllConnections();
      } catch (err) {
        log("restart exit error", err.message);
      }
      adminDeps.exit(0);
    }, RESTART_EXIT_DELAY_MS);
  }

  // 更新写入栅栏/唯一热更新链路（HU-1）：真实 canSwitch 与 acquireWriteFence 接到写入口与
  // runHotUpdate；服务端只注入主机内实现，HTTP 永远不能传命令/路径/runner。
  let fenceController = null;
  let resolveInstallable = null;
  const updateBusyReason = () => {
    if (admin?.restartInProgress) return { reasonCode: "busy" };
    const rows = admin?.liveSessionDetails ? admin.liveSessionDetails() : registry.list();
    for (const row of rows) {
      if (workingStateOf(row) || row.streaming === true || row.work === "working") return { reasonCode: "busy" };
      if (row.parked === true) return { reasonCode: "busy" };
      const session = sessionObjectFor(row.id);
      if (!session) continue;
      if (workingStateOf(session)) return { reasonCode: "busy" };
      if (session.hasBackgroundWork === true) return { reasonCode: "busy" };
      if (session.uiPending && typeof session.uiPending.size === "number" && session.uiPending.size > 0) return { reasonCode: "busy" };
      const qs = queueStateOf(session);
      if (qs) {
        if (Array.isArray(qs.items) && qs.items.length > 0) return { reasonCode: "busy" };
        if (qs.held === true) return { reasonCode: "busy" };
        if (qs.pendingSnapshot && ((qs.pendingSnapshot.steering?.length ?? 0) > 0 || (qs.pendingSnapshot.followUp?.length ?? 0) > 0)) return { reasonCode: "busy" };
      }
    }
    return null;
  };
  // 管理面（手机端运维卡）：鉴权在下面的路由里，落盘/调度/恢复全在 admin.mjs。
  let admin = null;
  admin = new AdminControl({
    configDir: CONFIG_DIR,
    registry,
    version: HUB_VERSION,
    startedAt,
    log,
    env: adminOptions.env,
    now: adminOptions.now,
    spawnImpl: adminOptions.spawnImpl,
    exitSoon: exitSoonForRestart,
    versionSkewProvider: currentVersionSkew,
    entry: adminOptions.entry ?? (process.argv[1] ? path.resolve(process.argv[1]) : null),
    installableProvider: async () => {
      if (typeof adminOptions.installableProvider === "function") return adminOptions.installableProvider();
      return resolveInstallable ? resolveInstallable() : { version: null, source: "unknown", checkedAt: null, errorCode: "unverified" };
    },
    runHotUpdateImpl: adminOptions.runHotUpdateImpl ?? null,
    hotUpdateHooks: adminOptions.hotUpdateHooks ?? null,
    hotUpdateOptions: adminOptions.hotUpdateOptions ?? null,
    canSwitch: () => (fenceController ? fenceController.canSwitch() : Promise.resolve({ ok: false, reasonCode: "busy" })),
    acquireWriteFence: (ctx) => (fenceController ? fenceController.acquireWriteFence(ctx) : Promise.resolve({ ok: false, reasonCode: "busy" })),
    boundAddress: () => {
      const bound = server.address() ?? {};
      return {
        host: typeof bound.address === "string" ? bound.address : HOST,
        port: typeof bound.port === "number" ? bound.port : PORT,
      };
    },
  });
  fenceController = createWriteFenceController({
    configDir: CONFIG_DIR,
    env: adminOptions.env ?? process.env,
    boundAddress: () => {
      const bound = server.address() ?? {};
      return { host: typeof bound.address === "string" ? bound.address : HOST, port: typeof bound.port === "number" ? bound.port : PORT };
    },
    canSwitchBusy: async () => updateBusyReason(),
    log,
    now: adminOptions.now ?? (() => Date.now()),
  });
  resolveInstallable = async () => {
    const settingsFile = readSettings(CONFIG_DIR);
    if (settingsFile.corrupt) return { version: null, source: "unknown", checkedAt: null, errorCode: "config_invalid" };
    const env = admin.env ?? process.env;
    const command = admin.updateCommand;
    return updates.installable({ commandKind: command?.kind ?? "npm", env, configDir: CONFIG_DIR });
  };
  // 空闲时段自动更新（settings.autoUpdate.idle）：每分钟判一次，真正安装/重启走 admin.scheduleUpdate。
  // 测试可传 autoUpdateIntervalMs:0 关闭定时器，直接调用 autoUpdateScheduler.checkAndMaybeUpdate()。
  const autoUpdateNow = adminOptions.now ?? (() => Date.now());
  const autoUpdateScheduler = createAutoUpdateScheduler({
    configDir: CONFIG_DIR,
    registry,
    admin,
    env: adminOptions.env ?? process.env,
    log,
    now: autoUpdateNow,
    intervalMs: autoUpdateIntervalMs,
    hubStartedAt: autoUpdateNow(),
    checkVersionsImpl: autoUpdateOptions.checkVersions,
    // 自动更新会重启整个服务，不能打断后台工作或待投递的唤醒。
    isBusyRow: (row) => workingStateOf(row) || sessionObjectFor(row.id)?.hasBackgroundWork === true,
  });
  autoUpdateScheduler.start();

  // 诊断只读字段（GET /v1/admin/diagnostics 用；与 /v1/health 同一口径）。
  admin.autoStatusProvider = () => AUTO_STATUS;
  admin.unknownEventsProvider = () => registry.unknownEvents();
  // 重启控制台的数据源：带 liveness / inactive / preview 的 live 行（admin.mjs 只做判定与形状）。
  admin.liveSessionProvider = () => {
    const inactiveIds = readSessionInactiveIds();
    return registry.list().map((row) => {
      const sessionObj = sessionObjectFor(row.id);
      const state = sessionStateOfLive(row, sessionObj, inactiveIds);
      return {
        ...row,
        title: row.name ?? row.firstUserText ?? null,
        preview: livePreview(row),
        pid: row.pid ?? null,
        liveness: state.liveness,
        inactive: inactiveIds.has(row.id),
        meaningful: isMeaningfulLiveSession(row),
        streaming: row.isStreaming === true,
        sessionAttached: state.presence === "attached",
        presence: state.presence,
        work: state.work,
        owner: state.owner,
        externalOwnerAlive: state.externalOwnerAlive,
        handedOffTo: state.handedOffTo,
        parked: state.parked,
        revivable: state.revivable,
        revivableReason: state.revivableReason,
      };
    });
  };

  // 可选访问日志（`PI_HUB_ACCESS_LOG=1`）：一行一个请求，带状态码与耗时。
  // 只用来量首屏到底发了多少请求、哪几个是串行的；默认关。
  const accessLog = process.env.PI_HUB_ACCESS_LOG === "1";

  /**
   * `session=<id>` → 会话行（文件下载/浏览的第二个允许根）。
   * 先查会话库（历史会话），再回落 live registry：刚建、还没落盘的会话也得能当根
   * （PLAN file-download-r1 §2.1：「live 或历史均可」）。两个来源都只需 `cwd` 一个字段。
   */
  const sessionForFiles = (id) => findSession(id) ?? registry.get(id) ?? null;

  // 公网入口（尤其公网 IPv6）不能拿明文 HTTP 跑：配了指纹/证书就走 https。
  // 配错（只给半张、文件不存在）一律**快速失败**：静默退回明文比起不来危险得多。
  const tlsConfig = readTlsConfig(process.env);
  if (tlsConfig.enabled && !process.env.NODE_EXTRA_CA_CERTS) {
    // hub 拉起对话子进程，插件的 hub provider 要回调本服务（PI_HUB_URL 已是 https）：
    // 自签证书得让子进程也认，否则它会当作证书错误。显式设过的值不覆盖。
    process.env.NODE_EXTRA_CA_CERTS = tlsConfig.certPath;
  }
  const childScheme = tlsConfig.enabled ? "https" : "http";

  /** 给 hub 拉起的 pi 子进程注入的 `PI_HUB_URL`：插件靠它找 hub 的通用 HTTP 面，
   * 不用去猜 `listen.json`（那个文件只在 install 时写，`serve --port N` 只留 `hub-<port>.json`）。
   * 用**真实绑定地址**（`server.address()`），通配监听（0.0.0.0/::）归一成回环。
   */
  const childBaseUrl = () => {
    const bound = server.address() ?? {};
    let host = typeof bound.address === "string" && bound.address ? bound.address : HOST;
    if (host === "0.0.0.0" || host === "::" || host === "") host = "127.0.0.1";
    const port = typeof bound.port === "number" ? bound.port : PORT;
    const shown = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    return `${childScheme}://${shown}:${port}`;
  };

  // 插件边界唯一边界组合根：插件面只读清单 + health 插件字段（per-plugin 运行时能力已退场）。
  const pluginBoundary = createPluginBoundary({ describePlugins });

  const requestListener = async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const parts = url.pathname.split("/").filter(Boolean);
    const method = req.method ?? "GET";
    const t0 = accessLog ? process.hrtime.bigint() : 0n;
    /** 本次受保护写在途计数结束函数：只在处理器真正结束时调用，不因客户端关闭连接提前算完成。 */
    let endProtectedWrite = null;
    if (accessLog) {
      res.on("finish", () => {
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        log("access", method, url.pathname, res.statusCode, `${ms.toFixed(1)}ms`);
      });
    }
    try {
      // 来源网段白名单：先于静态资源与鉴权（明文 HTTP 下“谁连得上”比“令牌对不对”更靠前）。
      // 默认只放行回环 + RFC1918 + CGNAT + 链路本地，公网可路由的地址一律 403。
      if (!isPeerAllowed(req.socket?.remoteAddress, allowCidrs)) {
        log("peer not allowed", req.socket?.remoteAddress ?? "unknown", url.pathname);
        return json(res, 403, { error: { message: "peer address not in PI_HUB_ALLOW_CIDRS", code: "ip_not_allowed" } });
      }
      // 静态资源必须先于鉴权：登录页本身不能要求 cookie（否则浏览器永远进不来）。
      // 哑托管在 src/static.mjs：/v1 之外的 GET/HEAD 全归它裁决（root 子树 + 扩展名白名单）。
      // `PI_HUB_WEB=off` 是纯 API 部署：静态面与 /v1/web/* 一律 404，其余 /v1 照常。
      const apiPath = url.pathname === "/v1" || url.pathname.startsWith("/v1/");
      if (webEnabled()) {
        if (serveStatic(req, res, url)) return;
      } else if (!apiPath || url.pathname === "/v1/web" || url.pathname.startsWith("/v1/web/")) {
        return json(res, 404, { error: { message: "web surface disabled", code: "web_disabled" } });
      }

      // 入口一次性 buffer：设备签名覆盖 SHA256(body)。上限按路由定：上传 32 MB，其余 JSON 16 MB。
      req.rawBody =
        method === "GET" || method === "HEAD"
          ? Buffer.alloc(0)
          : await bufferBody(req, url.pathname === "/v1/upload" ? MAX_UPLOAD : MAX_BODY);

      // 反向代理可信身份（M6）：命中就等价主令牌，未启用或头不匹配时完全不影响后面的鉴权链。
      // 代理身份的可信度按**对端**地址判（不是 xff 里的客户端地址），否则采信 xff 后就永远对不上 CIDR。
      const proxyIdentity = resolveProxyIdentity(req.headers, req.socket?.remoteAddress, proxyTrust);
      if (proxyIdentity.ok) req.auth = { kind: "proxy", user: proxyIdentity.user };

      // ---------- 同源 Web 会话（cookie 注入鉴权，PLAN C5） ----------
      // 8 条处理体全在 src/web-surface.mjs；鉴权前先走六条（登录页不能要求 cookie）。
      if (await webSurface.handleUnauthenticated(req, res, url, parts, method, proxyIdentity)) return;

      // POST /v1/pair/request  (无鉴权；TTL 5 min；每 IP 10 次/分)
      if (method === "POST" && url.pathname === "/v1/pair/request") {
        if (pairing.rateLimited(peerIp(req))) {
          throw new HttpError(429, "too many pairing requests", "rate_limited");
        }
        const body = readJsonBody(req);
        return json(res, 201, pairing.createRequest({ name: body.name, platform: body.platform, publicKey: body.publicKey }));
      }

      // GET /v1/pair/status?pairId=  (无鉴权；token 只交付一次)
      if (method === "GET" && url.pathname === "/v1/pair/status") {
        const pairId = url.searchParams.get("pairId");
        if (!pairId) throw new HttpError(400, "pairId is required", "invalid_pair_id");
        // TLS 的指纹跟配对结果一起交付：信任锚（配对码/扫码）本来就该携带它，
        // 否则 App 没法在第一次连接时分辨「自签证书」和「中间人」。
        const status = pairing.status(pairId);
        return json(res, 200, tlsConfig.enabled ? { ...status, tlsFingerprint: tlsConfig.fingerprint256 } : status);
      }

      // POST /v1/pair/claim  (无鉴权；每 IP 10 次/分；客户端自生成 token，响应不回显)
      if (method === "POST" && url.pathname === "/v1/pair/claim") {
        if (pairing.redeemRateLimited(peerIp(req))) {
          throw new HttpError(429, "too many pairing claims", "rate_limited");
        }
        const body = readJsonBody(req);
        const claimed = pairing.claimCode({
          code: body.code,
          name: body.name,
          platform: body.platform,
          token: body.token,
        });
        log("pair claim", claimed.deviceId, body.name);
        // 配对通道交付信任锚：App 落盘 tlsFingerprint 后对该主机做 pinning，
        // 否则第一次连自签 HTTPS 时分不清「就是这台电脑」和「中间人」。TLS 关时这个键不出现。
        return json(res, 200, tlsConfig.enabled ? { ...claimed, tlsFingerprint: tlsConfig.fingerprint256 } : claimed);
      }

      const auth = proxyIdentity.ok
        ? { ok: true, primary: true, device: null, via: "proxy", user: proxyIdentity.user }
        : authenticate(req, token, req.rawBody, pairing, webAuth, { requireSignature: needSignature });
      if (!auth.ok) throw new HttpError(auth.status ?? 401, auth.message, auth.code);
      // 窄令牌白名单：`PI_HUB_TOKEN` 只允许通用会话探活（GET /v1/sessions）/建会话（POST /v1/sessions）
      // 与投话/abort/续租，其余 /v1 面一律 403（含设置、登录/配对、文件、导出、插件、命令行 —— 见 src/session-token.mjs）。
      if (auth.scope === "session" && !sessionTokenAllows(method, url.pathname)) {
        throw new HttpError(403, `session token may not call ${method} ${url.pathname}`, "session_token_forbidden");
      }
      // 更新写入栅栏：切换期间所有会话/工作区写入口拒绝新写（admin/web/状态查询不受影响）。
      {
        const isProtectedWrite =
          method !== "GET" &&
          method !== "HEAD" &&
          !url.pathname.startsWith("/v1/admin") &&
          !url.pathname.startsWith("/v1/web") &&
          (url.pathname === "/v1/sessions" ||
            url.pathname.startsWith("/v1/sessions/") ||
            url.pathname === "/v1/workspaces/inactive" ||
            (url.pathname.startsWith("/v1/subagents/") && url.pathname.endsWith("/steer")));
        if (isProtectedWrite && fenceController) {
          const verdict = fenceController.assertWriteAllowed();
          if (!verdict.ok) throw new HttpError(409, "update switch in progress; session writes are temporarily blocked", "busy");
          endProtectedWrite = fenceController.beginWrite();
        }
      }

      // POST /v1/pair/code：生成 6 位配对码（仅 loopback + 主令牌，与 /v1/pair/pending 同口径）
      if (method === "POST" && url.pathname === "/v1/pair/code") {
        if (!isLocalRequest(req)) throw new HttpError(403, "pairing admin routes are local-only", "local_only");
        if (!auth.primary) throw new HttpError(403, "primary token required", "primary_token_required");
        if (pairing.codeRateLimited(peerIp(req))) {
          throw new HttpError(429, "too many pairing code requests", "rate_limited");
        }
        const created = pairing.createCode();
        log("pair code created", peerIp(req));
        return json(res, 201, created);
      }

      // 本地管理路由（仅 loopback + 主令牌，给 CLI 用；pending 只在 hub 内存）
      if (url.pathname === "/v1/pair/pending" || url.pathname === "/v1/pair/approve" || url.pathname === "/v1/pair/deny") {
        if (!isLocalRequest(req)) throw new HttpError(403, "pairing admin routes are local-only", "local_only");
        if (!auth.primary) throw new HttpError(403, "primary token required", "primary_token_required");
        if (method === "GET" && url.pathname === "/v1/pair/pending") {
          return json(res, 200, { pending: pairing.listPending() });
        }
        if (method === "POST" && url.pathname === "/v1/pair/approve") {
          const body = readJsonBody(req);
          const code = typeof body.code === "string" ? body.code.trim() : "";
          if (!code) throw new HttpError(400, "code is required", "invalid_code");
          const { device, token: deviceToken } = pairing.approveCode(code);
          log("pair approve", device.id, device.name);
          return json(res, 200, { ...publicDevice(device), deviceId: device.id, token: deviceToken });
        }
        if (method === "POST" && url.pathname === "/v1/pair/deny") {
          const body = readJsonBody(req);
          const code = typeof body.code === "string" ? body.code.trim() : "";
          if (!code) throw new HttpError(400, "code is required", "invalid_code");
          pairing.denyCode(code);
          log("pair deny", code);
          return json(res, 200, { ok: true });
        }
        throw new HttpError(404, `no route: ${method} ${url.pathname}`, "no_route");
      }

      // POST /v1/web/otp：生成一次性登录码（仅 loopback + 主令牌；处理体在 src/web-surface.mjs）
      if (webSurface.handleAuthenticated(req, res, url, parts, method, auth)) return;

      // GET /v1/devices  (仅主令牌)
      if (method === "GET" && url.pathname === "/v1/devices") {
        if (!auth.primary) throw new HttpError(403, "primary token required", "primary_token_required");
        return json(res, 200, { devices: pairing.listDevices() });
      }

      // DELETE /v1/devices/:id  (仅主令牌；已吊销再调是幂等的)
      if (method === "DELETE" && parts[0] === "v1" && parts[1] === "devices" && parts[2]) {
        if (!auth.primary) throw new HttpError(403, "primary token required", "primary_token_required");
        const device = pairing.revokeDevice(decodeURIComponent(parts[2]));
        log("device revoke", device.id, device.name);
        return json(res, 200, { ok: true, device });
      }

      // 设备请求成功：刷新 lastSeenAt（节流 ≥60 s；吊销检查已在验签里每次都做）
      if (auth.device) pairing.touchDevice(auth.device.id);

      // ---------- 管理面（手机端运维卡；PLAN update-settings-r1 §2.3） ----------
      // 鉴权 = 主令牌或设备令牌：**不接受 cookie**。网页只读展示，写操作必须在手机 App
      // 或主机 CLI 里做（少一条跨站请求就能重启 hub 的路）。
      //   GET  /v1/admin/status      版本 / 模式 / 开关 / 中断与 live 会话
      //   POST /v1/admin/restart     {"confirm":"restart"} → 202 + restartId（系统重启或 reexec）
      //   GET  /v1/admin/restart/:id 轮询新进程是否 ready
      //   POST /v1/admin/update      {"confirm":"update"}；默认开启（settings.allowSelfUpdate=false 或 PI_HUB_ALLOW_SELF_UPDATE=0 → 403+hint）
      //   GET  /v1/admin/update/:id  安装日志尾巴与退出码
      //   POST /v1/admin/settings    {"resumeAfterRestart":bool}
      // 判定与落盘都在 src/admin.mjs；这里只做鉴权 + 薄接线。
      if (url.pathname === '/v1/admin/status' && method === "GET") {
        const operator = requireAdminRead(req, auth);
        const principalKey = operator ? opsPrincipalKeyOf(req, auth) : null;
        const body = await admin.status({ principalKey, includeClues: operator });
        body.update = body.update && typeof body.update === "object" ? body.update : { inProgress: false, last: null };
        // Q10/H-4：liveSessions 只增 waiting/expectWakeCount（形状由 admin.mjs 固定，退化为常量）。
        body.liveSessions = (Array.isArray(body.liveSessions) ? body.liveSessions : []).map((row) => ({
          ...row,
          ...WAITING_NONE,
        }));
        if (!operator) {
          // Q6：只读开放给 cookie 时也不吐主机命令/运维提示（updateHint 恒限 operator）。
          body.updateHint = null;
          body.canOperate = false;
        }
        return json(res, 200, body);
      }
      if (url.pathname === '/v1/admin/diagnostics' && method === "GET") {
        const operator = requireAdminRead(req, auth);
        return json(res, 200, await admin.diagnostics({ logBytes: url.searchParams.get("logBytes"), operator }));
      }
      if (url.pathname === '/v1/admin/settings' && method === "POST") {
        requireOperator(req, auth);
        const body = readJsonBody(req);
        return json(res, 200, admin.saveSettings({ resumeAfterRestart: body.resumeAfterRestart }));
      }
      if (url.pathname === '/v1/admin/restart' && method === "POST") {
        requireOperator(req, auth);
        const body = readJsonBody(req);
        const result = await admin.scheduleRestart({
          confirm: body.confirm,
          resume: body.resume,
          reason: body.reason,
          resumeSessions: body.resumeSessions,
          resumePrompts: body.resumePrompts,
        });
        log("admin restart", result.restartId, result.mode, `resume=${result.resume}`);
        return json(res, 202, result);
      }
      if (url.pathname === '/v1/admin/update' && method === "POST") {
        requireOperator(req, auth);
        const body = readJsonBody(req);
        const result = await admin.scheduleUpdate({
          confirm: body.confirm,
          restart: body.restart,
          resume: body.resume,
          resumeSessions: body.resumeSessions,
          resumePrompts: body.resumePrompts,
          targetVersion: body.targetVersion,
          clientRequestId: body.clientRequestId,
          initiatorKey: opsPrincipalKeyOf(req, auth),
        });
        log("admin update", result.updateId, `restart=${result.restart}`);
        return json(res, 202, result);
      }
      if (parts[0] === "v1" && parts[1] === "admin" && parts[2] === "update" && parts[3] && method === "GET") {
        requireOperator(req, auth);
        const id = decodeURIComponent(parts[3]);
        return json(res, 200, admin.updateState(id, { principalKey: opsPrincipalKeyOf(req, auth) }));
      }
      if (parts[0] === "v1" && parts[1] === "admin" && parts[3]) {
        requireAdminToken(auth);
        const id = decodeURIComponent(parts[3]);
        if (parts[2] === "restart" && method === "GET") return json(res, 200, admin.restartState(id));
      }
      if (parts[0] === "v1" && parts[1] === "admin") {
        requireAdminToken(auth);
        throw new HttpError(404, `no route: ${method} ${url.pathname}`, "no_route");
      }

      // GET /v1/health
      if (method === "GET" && url.pathname === "/v1/health") {
        const piVersion = piVersionSnapshot();
        const versionInfo = currentVersionSkew();
        const liveByLiveness = { active: 0, parked: 0, inactive: 0 };
        const liveRows = registry.list();
        for (const row of liveRows) {
          const sessionObj = sessionObjectFor(row.id);
          const lv = livenessFor(row, sessionObj);
          if (Object.prototype.hasOwnProperty.call(liveByLiveness, lv)) liveByLiveness[lv] += 1;
        }
        return json(res, 200, {
          ok: true,
          // 协议契约的版本（`protocol/endpoints.json`）：客户端据此判断能不能用某批字段/事件；
          // 只增字段不递增，破坏性变更才 +1（docs/PROTOCOL.md「版本与弃用策略」）。
          protocolVersion: PROTOCOL_VERSION,
          // 能力协商（client-audit 04 E7）：本构建真实提供的能力清单；真源是契约
          // `connection.negotiation.capabilities`，服务端副本 `PROTOCOL_CAPABILITIES` 由门禁对齐。
          capabilities: [...PROTOCOL_CAPABILITIES],
          version: HUB_VERSION,
          // K1（只增）：旧进程 + 新磁盘包 / 新 dist 的错配可见性。任一无值 → false，不造假警。
          installedVersion: versionInfo.installedVersion,
          versionSkew: versionInfo.versionSkew,
          webAssetsVersion: versionInfo.webAssetsVersion,
          webAssetsSkew: versionInfo.webAssetsSkew,
          liveSessions: registry.list().length,
          // 插件面状态（边界 http.mjs 适配）：parked/waiting/liveByLiveness/autoStatus/sessionLock。
          ...pluginBoundary.http.health.fields({
            autoStatus: AUTO_STATUS,
            parkedLive: liveByLiveness.parked,
            waitingLive: 0,
            liveByLiveness,
          }),
          // 存活会话上限的生效值与来源（settings/env/default）：网页设置面与 `pi-hub status` 共用。
          liveLimit: resolveMaxLive(),
          idleMs,
          // 升级后第一眼看见契约漂移：不认识的事件数（进程级累计）。
          unknownEvents: registry.unknownEvents(),
          // pi 实测版本（后台探测）；未探到时为 null。
          piVersion: piVersion.version,
          piVersionCheckedAt: piVersion.checkedAt,
          // 本进程何时起的（客户端算运行时长 / 确认重启真的换了进程）。
          startedAt,
          // 这次进程是不是由 `/v1/admin/restart` 拉起来的（reexec 会传 PI_HUB_RESTART_ID）。
          restartId: process.env.PI_HUB_RESTART_ID ?? null,
          // 上次重启/停止时被中断的会话数（网页设置面「服务器运维」只读展示用）：
          // /v1/admin/status 要主令牌/设备令牌，cookie 会话读不到，这里给个计数。
          interrupted: admin.interruptedCount(),
          // 真实绑定值（`server.address()`）：CLI `status` 以前显示 listen.json 里的值，
          // 被 systemd 的 PI_HUB_HOST 覆盖时就报了一个没人监听的地址（新手会照着填）。
          listen: (() => {
            const bound = server.address() ?? {};
            return {
              host: typeof bound.address === "string" ? bound.address : HOST,
              port: typeof bound.port === "number" ? bound.port : PORT,
            };
          })(),
          // 本进程是 http 还是 https，以及证书指纹（App 用它做 pinning；老客户端忽略未知字段）。
          tls: tlsConfig.enabled
            ? {
                enabled: true,
                fingerprint256: tlsConfig.fingerprint256,
                subject: tlsConfig.subject,
                validTo: tlsConfig.validTo,
                selfSigned: tlsConfig.selfSigned,
              }
            : { enabled: false },
        });
      }

      // GET /v1/settings   运行时设置的当前值 + 生效来源 + 合法范围（网页/App 设置面用）
      // POST /v1/settings  {"maxLive":N} 写 settings.json（N=null 删掉这一项，回落 env/默认）
      // 为什么允许 cookie 会话写：它既不能重启也不能删数据，只改「同时存活会话数」这个软上限；
      // 非 GET 的 CSRF 校验已经在 authenticate() 里强制（cookie 必须带 x-pi-csrf）。
      if (url.pathname === "/v1/settings" && method === "GET") {
        const effective = resolveMaxLive();
        const file = readSettings();
        return json(res, 200, {
          settings: { maxLive: file.maxLive },
          effective,
          limits: { min: MIN_MAX_LIVE, max: MAX_MAX_LIVE },
          live: { count: registry.list().length, cap: effective.value },
          file: file.file,
          error: file.error,
        });
      }
      if (url.pathname === "/v1/settings" && method === "POST") {
        // Q7 方案 A（统一门）：`maxLive` 从 cookie 可写改为 operator 门（未授权 cookie → 403 operator_required）。
        requireOperator(req, auth);
        const body = await readJsonBody(req);
        if (!Object.prototype.hasOwnProperty.call(body, "maxLive")) {
          throw new HttpError(400, "maxLive is required", "invalid_settings");
        }
        if (body.maxLive !== null && normalizeMaxLive(body.maxLive) === null) {
          throw new HttpError(400, `maxLive must be an integer ${MIN_MAX_LIVE}–${MAX_MAX_LIVE} (0 = unlimited)`, "invalid_max_live");
        }
        let saved;
        try {
          saved = saveSettings({ maxLive: body.maxLive });
        } catch (err) {
          throw new HttpError(400, err.message, "invalid_settings");
        }
        log("settings", "maxLive", String(saved.maxLive), `effective=${saved.effective.value}(${saved.effective.source})`);
        return json(res, 200, {
          settings: { maxLive: saved.maxLive },
          effective: saved.effective,
          limits: { min: MIN_MAX_LIVE, max: MAX_MAX_LIVE },
          live: { count: registry.list().length, cap: saved.effective.value },
          file: saved.file,
          error: null,
        });
      }

      // GET /v1/reach  这台 hub 现在能从哪些地址连上（网页端新手向导用；需鉴权，别裸奔内网 IP）
      if (method === "GET" && url.pathname === '/v1/reach') {
        // 用真实绑定值（`listen({port:0})` 与 --port 覆盖时 HOST/PORT 常量会对不上）。
        const bound = server.address() ?? {};
        const boundPort = typeof bound.port === "number" ? bound.port : PORT;
        const boundHost = typeof bound.address === "string" ? bound.address : HOST;
        const plan = reachPlan({
          host: boundHost,
          port: boundPort,
          interfaces: probeInterfaces(),
          // TLS 开启时候选 URL 全部变 https（端口不变），客户端不用自己拼 scheme。
          scheme: childScheme,
          // Funnel / 反代入口不在网卡上：从 env 或 `tailscale serve status` 发现（60 s 缓存）
          publicEntry: publicEntryFor(boundPort),
        });
        return json(res, 200, {
          ...plan,
          port: boundPort,
          host: boundHost,
          // 还没配对过任何设备 = 第一次上手，前端据此把引导展开（已配对的人不该每次都被挡）。
          firstRun: pairing.listDevices().length === 0,
        });
      }

      // GET /v1/update[?android=<当前客户端版本>]  最新版本（缓存 1 h；上游失败也回 200 + error）
      if (method === "GET" && url.pathname === "/v1/update") {
        const androidCurrent = url.searchParams.get("android") || null;
        const info = await updates.get({ androidCurrent });
        const installable = resolveInstallable
          ? await resolveInstallable()
          : { version: null, source: "unknown", checkedAt: null, errorCode: "unverified" };
        return json(res, 200, { ...info, server: { ...info.server, installable } });
      }
      // GET /v1/models
      if (method === "GET" && url.pathname === "/v1/models") {
        const models = await listModels().catch((err) => {
          throw new HttpError(503, `cannot list models: ${err.message}`, "models_unavailable");
        });
        return json(res, 200, { models });
      }

      // GET /v1/extensions  (当前实例实际加载的扩展 + 除扩展外的启动参数)
      if (method === "GET" && url.pathname === "/v1/extensions") {
        return json(res, 200, describeExtensions());
      }

      // GET /v1/plugins  (主机已安装的 pi 资源只读清单 + hub 已加载扩展 + 客户端接入点)
      if (method === "GET" && url.pathname === "/v1/plugins") {
        return json(res, 200, pluginBoundary.http.plugins.manifest());
      }

      // GET /v1/events  全局 SSE（dispatch-r13 U4）：不依附会话，连接即 live_sessions 快照 + 全局增量
      if (method === "GET" && url.pathname === "/v1/events") {
        return sseGlobal(req, res, globalEventClients, liveRowsSnapshot);
      }

      // GET /v1/usage[?since=<ISO>][&cwd=<path>]  —— 只读用量读数（插件侧调度器算成本配额用）。
      // 口径：只读会话文件里 `since` 之后的 assistant 消息 `usage.cost.total`（缺省本地零点）；
      // `cwd` 可选，给了只扫该工作区；阈值/配额判定不在 hub（薄接口只回读数）。
      if (method === "GET" && url.pathname === "/v1/usage") {
        const sinceRaw = url.searchParams.get("since");
        const nowMs = Date.now();
        let sinceMs = localDayStartMs(nowMs);
        if (typeof sinceRaw === "string" && sinceRaw.trim() !== "") {
          const parsed = Date.parse(sinceRaw.trim());
          if (!Number.isFinite(parsed)) {
            throw new HttpError(400, "since must be a valid ISO date-time", "invalid_since");
          }
          sinceMs = parsed;
        }
        const cwdRaw = url.searchParams.get("cwd");
        const cwd = typeof cwdRaw === "string" && cwdRaw.trim() ? path.resolve(cwdRaw.trim()) : null;
        const only = cwd ? new Set([usageRealpathSafe(cwd)]) : null;
        const rows = listSessions({ limit: Number.MAX_SAFE_INTEGER });
        const logFn = (line) => log("usage cost read failed", line.file, line.error);
        return json(res, 200, usageToday({ rows, sinceMs, only, log: logFn }));
      }

      // 会话窄令牌的 GET /v1/sessions 是受限探活形状：插件 hubCapability/hubProbe 只判 200+JSON，
      // 不需要任何会话行。这里直接回最小形状，不扫描索引/磁盘、不泄漏其它会话的 cwd/preview/lineage。
      if (method === "GET" && url.pathname === "/v1/sessions" && auth.scope === "session") {
        const liveProbe = url.searchParams.get("live") === "1";
        return json(res, 200, { sessions: [], total: 0, truncated: false, ...(liveProbe ? { live: true } : {}) });
      }

      // GET /v1/sessions?live=1  只回 registry 快照（maxLive>0 时 ≤ MAX_LIVE 行；0=不限，含 cwd/status）
      // 为什么单开一支：合并列表按 updatedAt 降序且只给 200 行窗口，live 但 idle 久的会话
      // 会被挤出窗口；插件侧调度器靠它判「这个 cwd 已经有活会话」就不可靠。
      if (method === "GET" && url.pathname === "/v1/sessions" && url.searchParams.get("live") === "1") {
        const inactiveIds = readSessionInactiveIds();
        const live = registry.list().map((row) => {
          const sessionObj = sessionObjectFor(row.id);
          const liveness = livenessFor(row, sessionObj);
          const waiting = WAITING_NONE;
          // `updatedAt` 给内容时间（与 live_sessions 帧同口径）：客户端 `?live=1` 对账也不得把
          // lastActivity（被只读 RPC/lease 刷新）当成行更新时间。
          return { ...row, updatedAt: liveContentUpdatedAt(row.id, row), parked: liveness === LIVENESS.parked, liveness, ...waiting, inactive: inactiveIds.has(row.id) };
        });
        const liveIds = new Set(live.map((row) => row.id));
        const external = externalLiveRows().filter((row) => !liveIds.has(row.id)).map(externalLiveListRow);
        const all = [...live, ...external];
        return json(res, 200, { sessions: all, total: all.length, truncated: false, live: true });
      }

      // GET /v1/sessions?limit=&before=[&hide_empty=1][&q=][&cwd=]
      // GET | /v1/sessions?limit=&before=&hide_empty=1
      // `hide_empty=1`（网页用）：不列「没真的聊过」的空会话（无 message 记录、未命名），
      // `total`/`truncated` 与列表同口径；不带这个参数时行为与以前一字不变（老客户端不受影响）。
      // `q`（只增参数）：会话名 + 首条用户消息摘要 + 工作区路径的大小写不敏感子串搜索，与
      // `limit`/`before`/`hide_empty` 叠加；空/纯空白与不带 `q` 等价（响应逐字段相同）。
      // `cwd`（只增参数）：POSIX 归一化后**精确相等**的工作区筛选（不能用 `q` 代替，它是子串），
      // 在 `q` 之后、`before` 游标之前过滤 ⇒ `total`/`truncated` 变成该工作区口径，
      // 客户端据此做「每个工作区组内加载更早会话」；空/纯空白与不带 `cwd` 等价（不抛 400）。
      if (method === "GET" && url.pathname === "/v1/sessions") {
        const limitParam = url.searchParams.get("limit");
        const limit = limitParam === null ? undefined : Number(limitParam);
        if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) {
          throw new HttpError(400, "limit must be a positive integer", "invalid_limit");
        }
        const hideEmpty = isTruthyParam(url.searchParams.get("hide_empty"));
        const query = normalizeSessionQuery(url.searchParams.get("q"));
        const cwd = normalizeSessionCwd(url.searchParams.get("cwd"));
        const page = mergedSessions(registry, {
          limit,
          before: url.searchParams.get("before"),
          hideEmpty,
          query,
          cwd,
          inactiveIds: readSessionInactiveIds(),
          liveLiveness: (snap, obj) => livenessFor(snap, obj),
          externalOwners: externalLiveOwners({ agentDir: AGENT_DIR }),
        });
        return json(res, 200, { sessions: page.sessions, total: page.total, truncated: page.truncated });
      }

      // GET /v1/sessions/search?q=&scope=&limit=&cursor=&cwd= —— 会话正文搜索（只增端点）
      // 路由必须在 `/v1/sessions/:id` 路由族之前（否则被 :id 当 sessionId="search" 吃掉）。
      // 口径与预算/游标/去重/排序见 src/session-search.mjs 文件头与 docs/PROTOCOL.md「会话正文搜索」。
      if (method === "GET" && url.pathname === "/v1/sessions/search") {
        const needle = normalizeSearchQuery(url.searchParams.get("q"));
        if (!needle) {
          throw new HttpError(400, "q must be 2..200 chars without control characters", "invalid_q");
        }
        const scope = parseSearchScope(url.searchParams.get("scope"));
        if (!scope) {
          throw new HttpError(400, `scope must be comma-separated tokens from ${SESSION_SEARCH.scopes.join(",")}`, "invalid_q");
        }
        const limitParam = url.searchParams.get("limit");
        let limit = SESSION_SEARCH.limit;
        if (limitParam !== null) {
          const parsed = Number(limitParam);
          if (!Number.isInteger(parsed) || parsed <= 0) {
            throw new HttpError(400, "limit must be a positive integer", "invalid_limit");
          }
          limit = Math.min(parsed, SESSION_SEARCH.limitMax);
        }
        const cursorParam = url.searchParams.get("cursor");
        const cursor = cursorParam ? decodeSearchCursor(cursorParam) : null;
        if (cursorParam && !cursor) {
          throw new HttpError(400, "cursor is not a valid search cursor", "invalid_before");
        }
        const cwd = normalizeSessionCwd(url.searchParams.get("cwd"));
        if (sessionSearchLimited(piGatewayIdentity(req, auth))) {
          throw new HttpError(429, `too many session searches (limit ${SESSION_SEARCH.ratePerMinute}/min)`, "rate_limited");
        }
        const singleFlightKey = JSON.stringify([needle, scope.join(","), limit, cursor, cwd]);
        let result;
        try {
          result = await runSessionSearchSingleFlight(singleFlightKey, async () => {
            // 复用 /v1/sessions 的合并行（含 live 行与去重）；hide_empty=1 同口径剔除空会话，cwd 精确相等过滤。
            const page = mergedSessions(registry, {
              hideEmpty: true,
              cwd,
              uncapped: true,
              inactiveIds: readSessionInactiveIds(),
              liveLiveness: (snap, obj) => livenessFor(snap, obj),
              externalOwners: externalLiveOwners({ agentDir: AGENT_DIR }),
            });
            const filesById = new Map();
            if (searchNeedsBody(scope)) {
              for (const entry of listSessions({ limit: Number.MAX_SAFE_INTEGER })) {
                if (!filesById.has(entry.id)) filesById.set(entry.id, entry);
              }
            }
            return searchSessions({ rows: page.sessions, filesById, needle, scope, limit, cursor });
          });
        } catch (err) {
          if (err?.code === "rate_limited" && err?.status === 429) {
            throw new HttpError(429, err.message, "rate_limited");
          }
          throw err;
        }
        return json(res, 200, result);
      }

      // GET /v1/workspaces?limit=  工作区汇总（客户端抽屉 / 新建工作区候选的数据源）
      // 复用 `listSessions` 的全量扫描（内部 3 s 缓存），**不**另起一套目录遍历；
      // live 计数来自 registry 快照。鉴权与其他 `/v1/*` 同一入口，不需要主令牌。
      if (method === "GET" && url.pathname === "/v1/workspaces") {
        const limitParam = url.searchParams.get("limit");
        const limit = limitParam === null ? 500 : Number(limitParam);
        if (!Number.isInteger(limit) || limit <= 0) {
          throw new HttpError(400, "limit must be a positive integer", "invalid_limit");
        }
        // `hide_empty=1` 与 /v1/sessions 同口径：组头会话数不能把已隐藏的空会话算进去
        // （否则抽屉里会出现「N 个会话」的组却一行都列不出来）。
        const hideEmpty = isTruthyParam(url.searchParams.get("hide_empty"));
        let diskRows = listSessions({ limit: Number.MAX_SAFE_INTEGER });
        let liveRows = registry.list();
        if (hideEmpty) {
          diskRows = diskRows.filter((row) => !row.empty);
          liveRows = liveRows.filter(hasLiveContent);
        }
        // live 行用内容时间（磁盘内容时间/内容钟/startedAt）而不是 lastActivity，与 /v1/sessions 同口径。
        // cwdExists 由这里补上（registry 快照没有磁盘扫描字段），供 aggregateWorkspaces 产出 `exists`。
        const registryLiveIds = new Set(liveRows.map((row) => row.id));
        const externalWorkspaceRows = externalLiveRows()
          .filter((row) => !registryLiveIds.has(row.id) && (!hideEmpty || !row.empty))
          .map((row) => ({ id: row.id, cwd: row.cwd, updatedAt: row.updatedAt, cwdExists: row.cwdExists, name: row.name, firstUserText: row.preview }));
        liveRows = liveRows.map((row) => ({ ...row, updatedAt: liveContentUpdatedAt(row.id, row), cwdExists: workspaceDirExists(row.cwd) }));
        liveRows = liveRows.concat(externalWorkspaceRows);
        // 行只增 `inactive` 布尔（缺省 false）；inactive 的行仍留在列表里（客户端负责折叠）。
        const inactive = new Set(readInactiveState(inactiveStateFile).inactive.keys());
        return json(res, 200, aggregateWorkspaces(diskRows, liveRows, { limit, inactive }));
      }

      // POST /v1/workspaces/inactive  {path, inactive} —— 工作区「不活跃」标记（mobile-ux-r1 契约 A）
      // inactive:true ⇒ 归一化后写标记（markedAt=now，重复标记幂等更新），并停掉该工作区**全部 live 会话**
      //（与 DELETE /v1/sessions/:id 不带 delete=1 同一路径：只 stop 不删文件、不广播 session_deleted）；
      // inactive:false ⇒ 删除标记（幂等）。单条 stop 失败不让整单 500，计入 `failed`。
      // Q7 方案 A（统一门，复核 P1-1）：这是会话级批量停止 + 持久偏好写入，与 `POST /v1/sessions/:id/inactive`
      // 同类写法，写路径统一归 operator（未授权 cookie → 403 operator_required；CSRF 仍由 authenticate 强制）。
      if (method === "POST" && url.pathname === "/v1/workspaces/inactive") {
        requireOperator(req, auth);
        const rawBody = await readJsonBody(req);
        const body = rawBody && typeof rawBody === "object" && !Array.isArray(rawBody) ? rawBody : {};
        const rawPath = body.path;
        const normalizedPath = typeof rawPath === "string" ? normalizeWorkspacePath(rawPath) : "";
        if (typeof rawPath !== "string" || rawPath.trim() === "" || !rawPath.startsWith("/") || !normalizedPath) {
          throw new HttpError(400, "path must be a non-empty absolute path", "invalid_path");
        }
        if (typeof body.inactive !== "boolean") {
          throw new HttpError(400, "inactive must be a boolean", "invalid_inactive");
        }
        const nextState = setInactive(readInactiveState(inactiveStateFile), normalizedPath, body.inactive, Date.now());
        writeInactiveState(inactiveStateFile, nextState);
        let stopped = 0;
        let failed = 0;
        if (body.inactive) {
          for (const row of registry.list()) {
            if (normalizeWorkspacePath(row?.cwd) !== normalizedPath) continue;
            try {
              const live = registry.get(row.id);
              if (!live) continue;
              live.stop("stopped");
              stopped += 1;
            } catch (err) {
              failed += 1;
              log("workspace inactive stop error", row?.id ?? "?", err?.message ?? String(err));
            }
          }
        }
        log("workspace", body.inactive ? "inactive" : "active", normalizedPath, `stopped=${stopped} failed=${failed}`);
        return json(res, 200, {
          ok: true,
          path: normalizedPath,
          inactive: body.inactive,
          stopped,
          failed,
        });
      }

      // GET /v1/pi/model-config —— 原生 pi 模型/网关配置脱敏摘要（operator 门；绝不回 key/token 明文）。
      if (method === "GET" && url.pathname === "/v1/pi/model-config") {
        requireOperator(req, auth);
        return json(res, 200, readPiModelConfig({ agentDir: AGENT_DIR }));
      }
      // PUT /v1/pi/model-config/gateway —— 写回 <AGENT_DIR>/models.json + auth.json：operator + CSRF（authenticate 已强制）
      // + rev 乐观锁 + 每身份 10 次/分；响应只回脱敏摘要 + changed（不含 key 明文）。
      if (method === "PUT" && url.pathname === "/v1/pi/model-config/gateway") {
        requireOperator(req, auth);
        if (piGatewayWriteLimited(piGatewayIdentity(req, auth))) {
          throw new HttpError(429, "too many pi gateway config writes", "rate_limited");
        }
        const body = readJsonBody(req);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          throw new HttpError(400, "body must be a JSON object", "pi_config_invalid");
        }
        const result = writePiGateway({
          agentDir: AGENT_DIR,
          rev: body.rev,
          provider: body.provider,
          baseUrl: body.baseUrl,
          apiKey: body.apiKey,
          clearKey: body.clearKey,
          api: body.api,
          models: body.models,
        });
        log("pi gateway config", result.changed.provider, `key=${result.changed.keyAction}`);
        return json(res, 200, { ok: true, ...result.summary, changed: result.changed });
      }

      // GET /v1/subagents?session=<id> —— 本会话的子代理计数（客户端徽标「N 个（活跃 M）」）。
      // 只读、不 spawn、不进 SSE emit 路径：真源是插件落的 `<runDir>/status.json` 与
      // `<runsRoot>/<活跃 marker 目录>` marker（口径全在 src/subagent-runs.mjs 与边界模块）。鉴权同其他 `/v1/*`。
      // 与 `/v1/sessions/:id/stats` 完全解耦：stats 的 live 分支是一次 RPC 往返，徽标 5 s 轮询不许挂上去。
      if (method === "GET" && url.pathname === "/v1/subagents") {
        const sessionId = (url.searchParams.get("session") ?? "").trim();
        if (!sessionId) throw new HttpError(400, "session is required", "invalid_session");
        const live = registry.get(sessionId);
        let file = live?.sessionFile ?? null;
        if (!file) {
          const entry = findSession(sessionId);
          if (!entry) throw new HttpError(404, `unknown session ${sessionId}`, "unknown_session");
          file = entry.file;
        }
        // V2 面板：`&agents=1&limit=<n>` 额外返回 `agents[]`（同一次快照派生，不额外读盘）。
        // limit 缺省 20、上限 100；非法值 400（与其它 `/v1/*` 的参数风格一致）。
        const wantAgents = isTruthyParam(url.searchParams.get("agents"));
        let limit = DEFAULT_AGENT_LIMIT;
        const limitParam = url.searchParams.get("limit");
        if (limitParam !== null) {
          const parsed = /^\d+$/.test(limitParam.trim()) ? Number(limitParam.trim()) : NaN;
          if (!Number.isInteger(parsed) || parsed <= 0 || parsed > MAX_AGENT_LIMIT) {
            throw new HttpError(400, `limit must be an integer in 1..${MAX_AGENT_LIMIT}`, "invalid_limit");
          }
          limit = parsed;
        }
        const summary = subagentSummary(file, wantAgents ? { agents: true, limit } : undefined);
        // 子会话登记用**未截断的全量快照**（limit 只截断 HTTP 响应 agents[]）：避免小 limit 请求
        // 把截断线外的子会话登记删掉；逐条重解析失败（status.json 缺失/无效/文件没了）仍逐条失效。
        if (wantAgents) syncChildSessions(summary.session ?? sessionId, subagentChildIndex(file));
        // 只增字段 `caps`（dispatch-r6）：`["subagent-steer"]` = 这条会话的 pi 有子代理 steer 命令
        // 只表示通道发现，不代表父会话有写权或所选 run 仍可引导；具体见每行的 actions。
        // 判据与端点的 409 server_no_steer 同一份（`hasSubagentSteerChannel()`：命令表 + 目标会话扩展模式），
        // 走 listCommands 的 5 min 缓存。
        const steerCapability = await hasSubagentSteerChannel(live);
        summary.caps = steerCapability ? [SUBAGENT_STEER_CAPABILITY] : [];
        // 只增字段 `actions`/`actionsReason`（D27 第 4 条）：每条 run 由服务端统一算出可用动作与原因码；
        // 旧字段 `steerable` 与顶层 `caps` 照旧保留（等价来源落地前的过渡形状）。
        if (Array.isArray(summary.agents)) {
          // caps 保留旧的发现语义；动作还要求父会话持有写权，与 POST 的非 live / attach 拒绝对齐。
          const canSteer = steerCapability && !!live && live.mode !== "attached";
          summary.agents = summary.agents.map((agent) => ({ ...agent, ...agentActions(agent, canSteer) }));
        }
        return json(res, 200, summary);
      }

      // 子代理族：`/v1/subagents/:runId/...`（GET `/v1/subagents` 是另一条独立路由）
      if (parts[0] === "v1" && parts[1] === "subagents" && parts[2]) {
        const runId = parts[2];
        const leaf = parts[3];

        // POST /v1/subagents/:runId/steer  {session, text, childId?} → 202 {accepted, runId, channel:"prompt"}
        // 实现 = 通道 A：在**父会话**（hub 自己 spawn 的 live 会话）上投一条子代理 steer 命令，
        // 由子代理插件注册的斜杠命令消费（pi 回 `disposition:"handled"`，不触发模型轮）。
        // **不**写 run 目录的 `control/steer-requests/`（那是插件私有格式，本批不用）⇒ 也不需要有写权限。
        // 已声明局限（docs/PROTOCOL.md 同文）：① 斜杠命令把多行压成一行；② 只承诺 202 accepted，不承诺 delivered。
        if (method === "POST" && leaf === "steer") {
          const auditStart = process.hrtime.bigint();
          const audit = { command: SUBAGENTS_STEER_COMMAND, source: "subagent-steer", sessionId: null, resultCode: "ok" };
          try {
            const body = await readJsonBody(req);
            const sessionId = typeof body.session === "string" ? body.session.trim() : "";
            audit.sessionId = sessionId || null;
            if (!sessionId) throw new HttpError(400, "session is required", "invalid_session");
            const text = typeof body.text === "string" ? body.text.trim() : "";
            if (!text || Buffer.byteLength(text, "utf8") > MAX_STEER_TEXT_BYTES) {
              throw new HttpError(400, `text must be non-empty and at most ${MAX_STEER_TEXT_BYTES} bytes`, "invalid_text");
            }
            const childId = typeof body.childId === "string" ? body.childId.trim() : "";
            // 作用域校验（run 归属的唯一判据）：runId 必须在**这个会话**的 `agents[]` 里。
            // 取 limit=MAX_AGENT_LIMIT（100）：超出该上限的 run 一律 404（见 PROTOCOL.md 端点说明）。
            const file = registry.get(sessionId)?.sessionFile ?? findSession(sessionId)?.file ?? null;
            const agents = file ? subagentSummary(file, { agents: true, limit: MAX_AGENT_LIMIT }).agents : [];
            const agent = agents.find((entry) => entry.runId === runId) ?? null;
            if (!agent) throw new HttpError(404, `unknown run ${runId} for session ${sessionId}`, "unknown_run");
            // 归属闸（与 agents[].steerable 同一判定）：只有**当前会话直接拥有**的 run 才允许投
            // 子代理 steer 命令。祖先/fork/handoff 血缘来的 run 在 agents[] 里仍可展示，但子代理插件
            // 的 run ownership 只在同进程 succession 链里继承；hub handoff 新 spawn pi 并停旧进程 ⇒
            // 跨进程不继承 ownership，插件会 ownsRun 拒收并落 isError，hub 若照旧回 202 就是谎报。
            // 无权时直接 409 not_steerable，绝不向当前 pi 注入子代理 steer 命令。
            if (agent.steerable !== true) {
              throw new HttpError(409, `run ${runId} is not owned by session ${sessionId} and cannot be steered`, "not_steerable");
            }
            // 插件侧门限：只有 running/queued 能 steer，终态要 `subagent_resume`。
            if (agent.alive !== true || !STEERABLE_RUN_STATES.has(String(agent.state))) {
              throw new HttpError(409, `run ${runId} is ${agent.state} and cannot be steered`, "not_alive");
            }
            // 通道前提两项，同一错误码：命令表里没有该 steer 命令（或目标会话关闭了扩展），
            // 或父会话不是本 hub 的写者（attach = 桌面持有写权，命令在那边执行也不会被派发，见通道 B 结论）。
            const session = registry.get(sessionId) ?? null;
            if (!(await hasSubagentSteerChannel(session))) {
              throw new HttpError(409, `hub cannot steer subagents (${SUBAGENTS_STEER_COMMAND} command is unavailable)`, "server_no_steer");
            }
            if (!session || session.mode === "attached") {
              throw new HttpError(409, "hub cannot steer subagents (parent session is not live or is attached)", "server_no_steer");
            }
            const message = encodeSubagentSteer({ runId, childId, text });
            // 扩展命令可能 await 一个对话框（插件会先校验 run 状态），沿用 prompt 路由的 5 min 超时。
            const data = await session.command("prompt", { message }, { timeoutMs: 5 * 60 * 1000 }).catch(() => {
              // Q7 阴控：不回显 pi 原始 error 文本（可能带参数原文/秘密），七码冻结不加 session_locked。
              throw new HttpError(409, "子代理插话被 pi 拒绝（会话已关闭或正忙）", "steer_rejected");
            });
            // 只认 `handled`：其它 disposition 意味着命令没被派发（例如被当成普通消息排队）。
            if (data?.disposition !== "handled") {
              throw new HttpError(409, "子代理插话被 pi 拒绝（会话已关闭或正忙）", "steer_rejected");
            }
            return json(res, 202, { accepted: true, runId, channel: "prompt" });
          } catch (err) {
            audit.resultCode =
              typeof err?.code === "string" && err.code
                ? err.code
                : `http_${err?.status ?? err?.statusCode ?? 500}`;
            throw err;
          } finally {
            const durationMs = Number(process.hrtime.bigint() - auditStart) / 1e6;
            auditCommandCall({ ...audit, durationMs });
          }
        }
      }

      // POST /v1/sessions
      if (method === "POST" && url.pathname === "/v1/sessions") {
        const body = await readJsonBody(req);
        const rawCwd = typeof body.cwd === "string" && body.cwd ? path.resolve(body.cwd) : null;
        if (!rawCwd) throw new HttpError(400, "cwd is required", "cwd_missing");
        // A1（W1 冻结）：入口 canonical 化 cwd（realpath）并拒绝不存在/非目录；会话 cwd 与幂等作用域名都用它。
        let cwd;
        try {
          cwd = fs.realpathSync(rawCwd);
        } catch {
          throw new HttpError(400, `cwd does not exist: ${rawCwd}`, "cwd_missing");
        }
        let cwdStat;
        try {
          cwdStat = fs.statSync(cwd);
        } catch {
          throw new HttpError(400, `cwd does not exist: ${cwd}`, "cwd_missing");
        }
        if (!cwdStat.isDirectory()) throw new HttpError(400, `cwd is not a directory: ${cwd}`, "cwd_missing");
        const resumeId = typeof body.id === "string" && body.id ? body.id : null;
        // 续跑（resume）也是写：子会话只能由子代理插件的 `subagent_resume` 处理。
        if (resumeId) assertWritableSession(resumeId);
        let entry = resumeId ? findSession(resumeId) : null;
        if (resumeId && !entry) {
          // 同 resolveTarget：0 消息桌面会话还没有可被 findSession 扫到的 jsonl，按 id 找文件后再判 owner。
          const file = findSessionFileById(resumeId);
          if (file) entry = { id: resumeId, cwd: null, name: null, file };
        }
        // `boot` 只从 spawn 时刻透传（插件侧启动器用）：注册成子进程 env 的 `PI_HUB_BOOT=1`，
        // 给会话内插件一个「这次是开机拉起」的判据。只认布尔 true（`"1"`/`1` 当 false，不新增错误码）；
        // 不落会话文件、不进 admin 恢复路径。attach（桌面持有会话）不 spawn ⇒ echo 会回 false。
        const wantBoot = body.boot === true;
        const sessionExtensions = readSessionExtensions(body);
        const createOnce = async () => {
          const id = resumeId ?? randomUUID();
          const session = await registry.open({
            id,
            cwd: entry?.cwd ?? cwd,
            name: typeof body.name === "string" ? body.name : (entry?.name ?? null),
            explicitName: typeof body.name === "string",
            ...(resumeId ? { model: null } : newSessionSelection(body)),
            sessionFile: entry?.file ?? null,
            boot: wantBoot,
            extensions: sessionExtensions,
          });
          // 回显的是「真生效了吗」：不发/不看该字段的客户端不受影响，插件侧启动器靠它区分
          // 「hub 太老（字段被静默丢弃）→ 无 echo」与「attached → echo=false」。
          // 新会话广播（resume 已知会话不重复发「新增」）：其它客户端的抽屉靠它即时看到新行。
          // 新会话还没有落盘（首轮未写）或刚落盘不到 3 s：让扫描下次真读盘，别的客户端刷新才看得见。
          if (!entry) invalidateSessionScan();
          if (!entry) broadcastSessionAdded(session.snapshot().id, "create");
          // 显式打开/续会话（带 id）成功 ⇒ 清掉会话不活跃标记（dispatch-r12 §1.1）。
          if (resumeId) writeSessionInactive(resumeId, false);
          return {
            session: session.snapshot(),
            boot: session.boot === true,
            // 只增字段：实际生效的扩展口径（attach ⇒ controllable:false；已 live 复用 ⇒ 回该会话实际 mode）。
            extensions: sessionExtensionsEcho(session, sessionExtensions),
          };
        };
        // 幂等：只在「新建」（不带 body.id）且带 `clientRequestId` 时走短窗口去重；
        // resume（带 id）语义不变（本来就不新建）。重放/并发同 key 返回首次的同一响应，不二次 spawn/广播。
        const clientRequestId = typeof body.clientRequestId === "string" ? body.clientRequestId : "";
        if (resumeId || !clientRequestId.trim()) {
          return json(res, 201, { ...(await createOnce()), dedupe: false });
        }
        // A1（W1 冻结）：201=首次创建、200=短窗幂等命中；响应带 `dedupe`，命中回首次完整 value。
        // 幂等作用域含 canonical cwd：同 clientRequestId 跨两目录互不命中（不同目标必须独立）。
        const outcome = await sessionCreateIdem.run(authIdempotencyKey(req, auth), clientRequestId, createOnce, cwd);
        if (outcome.dedupe) log("sessions create dedupe", outcome.value?.session?.id ?? null);
        return json(res, outcome.dedupe ? 200 : 201, { ...outcome.value, dedupe: outcome.dedupe });
      }

      if (parts[0] === "v1" && parts[1] === "sessions" && parts[2]) {
        const sessionId = parts[2];
        const leaf = parts[3];

        // GET /v1/sessions/:id
        if (method === "GET" && !leaf) {
          // 子会话：只能从进程内索引认（不做目录扫描），一律回只读（只增字段 `readOnly`）。
          const child = !registry.get(sessionId) && !findSession(sessionId) ? childSessions.get(sessionId) ?? null : null;
          if (child) {
            return json(res, 200, {
              session: null,
              index: { id: sessionId, name: null, cwd: null, file: undefined },
              live: false,
              readOnly: true,
              ...lineageForRow(sessionId),
            });
          }
          const { live, entry } = await resolveTarget(registry, sessionId);
          // peek-mode-r1（只增字段）：有人活生生地拿着这份会话（`mode` = owner 或 viewer）时
          // 告诉客户端它打开了 —— 没有指针 / 不活 / 就是本 hub 的子进程 ⇒ 不给这个字段。
          // LIVE-1R：外部归属判据不可用时只增顶层 `ownerUnavailable:true`，发送前就明确未知归属，
          // 不冒充「未运行/发送即启动」（不改协议代、不新增事件或写权限）。
          const { holder, ownerUnavailable } = ownerPeek(live, entry);
          // attach-rewind（REVIEW P1-1）：冷 hub 首次 peek（registry 还没有 AttachedSession ⇒ `session:null`）
          // 但会话 attach-eligible 且 relay 已启动时，只增顶层 `relay:{connected,ops}`（与 session.relay 同形，
          // 不透出 epoch）⇒ 客户端首次打开即可判 attachRewind，不必等 `/events` 建连/二次 peek。
          // 旧服务端无该字段、旧客户端忽略；GET 只读不 open/spawn。
          const coldRelay =
            !live && attachRelayServer && typeof attachRelayServer.status === "function" && isAttachEligibleSession(sessionId)
              ? relaySummaryOf(attachRelayServer.status(sessionId))
              : null;
          // 交接血缘也挂在单条会话上（插件/客户端从详情页也能看出「谁交棒给谁」）。
          // `lineage` 是嵌套聚合（hub 优先，其次 pi 的 `parentSession`）；平铺字段保留给老客户端。
          return json(res, 200, { session: live ? live.snapshot() : null, index: entry ? { ...entry, file: undefined } : null, live: Boolean(live), ...(ownerUnavailable ? { ownerUnavailable: true } : {}), ...(holder ? { viewer: holder } : {}), ...(coldRelay ? { relay: coldRelay } : {}), ...lineageForRow(sessionId) });
        }

        // GET /v1/sessions/:id/history?limit=N&before=<entryId>[&around=<entryId>]
        // limit 缺省/0 = 全部（老客户端）；before 走「更早一页」，见 sessions-index.sliceHistoryPage。
        // around 走「以该检查点为中心的一页」（`before` 不受影响），见 sliceHistoryAround。
        if (method === "GET" && leaf === "history") {
          const limit = Number(url.searchParams.get("limit") ?? 0);
          const before = url.searchParams.get("before");
          const around = url.searchParams.get("around");
          const live = registry.get(sessionId);
          let source = "live";
          let fromFile = false;
          let all;
          if (live) {
            // hub-rewind-tree-r1（REVIEW-CA P1）：`/tree` 换叶只改 pi 内存 leaf、不追加条目 ⇒ 只读会话文件
            // 拿到的仍是换叶前的旧分支（回滚后立刻 GET /history 旧尾巴不消失）。live 会话优先用
            // `get_entries` 的 entries+leafId 按活动路径回溯（复用 sessions-index，与 parseHistoryText 同口径：
            // 只输出路径上的 message，turnIndex/messageIndex 在路径上重算；`rec.id` 仍是 fork 认的 entryId）。
            // 根回滚（`/tree u1`）后 leafId=null 但 entries 非空 ⇒ 活动路径为空是权威答案（不回退旧分支文件）。
            // 只有 get_entries 失败 / 没返回 entries 数组（老 pi / attach 只读）才诚实回落文件口径（旧行为）。
            let active = [];
            let treeResolved = false;
            if (typeof live.command === "function") {
              // 短 TTL 缓存（REVIEW-DELTA P2-2）：命中就不发 `get_entries` RPC；换叶/写入/状态变化会让它失效
              // （见 HISTORY_TREE_TTL_MS 注释与 test/rewind-tree.mjs R11）。generation 校验挡住「失效前发出的
              // get_entries 在失效后才返回」的回填竞态。
              const generationBefore = historyTreeGenerationOf(live);
              let tree = readHistoryTreeCache(live);
              const fromCache = Boolean(tree);
              // 并发竞态（不只看显式 invalidate）：get_entries 在飞期间会话状态/seq 变了
              // （新消息、完成事件、换叶之外的状态变化）⇒ 返回的 tree 可能是旧快照，
              // 绝不能用「最新指纹」把它写进缓存（否则接下来 TTL 内全都读旧值）；
              // 状态位（不含 get_entries 响应自身会刷新的 lastActivity）不一致就不缓存。
              const fingerprintBefore = historyTreeFingerprint(live, { activity: false });
              if (!tree) tree = await live.command("get_entries", {}).catch(() => null);
              const entries = Array.isArray(tree?.entries) ? tree.entries : [];
              const leafId = tree?.leafId ?? null;
              if (entries.length) {
                const unchanged = historyTreeFingerprint(live, { activity: false }) === fingerprintBefore;
                if (!fromCache && unchanged && historyTreeGenerationOf(live) === generationBefore) {
                  writeHistoryTreeCache(live, tree);
                }
                active = leafId ? activeHistoryMessages(entries, leafId) : [];
                treeResolved = true;
              }
            }
            if (treeResolved) {
              all = active;
            } else {
              // 回落文件：pi 的 `get_messages` 消息**不带 id**，`normalizeMessages` 只能给
              // entryId=null ⇒ 客户端「编辑并发送」被 entryId 门控而消失，`nextBefore` 也为 null
              // 导致分页退化全量重拉（R11 真机 F2/F4）。文件里的 `rec.id` 才是 fork 认的 entryId。
              all = live.sessionFile ? readHistory(live.sessionFile) : [];
              if (all.length) {
                fromFile = true;
              } else {
                // 降级：文件还没落盘（刚 spawn、首轮未写、或读不到）时才退回 RPC。此时 entryId
                // 仍可能是 null，客户端会退回全量重拉 —— 可接受降级，不当错误。
                const data = await live.command("get_messages");
                all = normalizeMessages(data?.messages ?? []);
              }
            }
          } else {
            // 非 live：一级会话找不到时回退到子会话索引（只查索引，不做目录扫描，见 `childSessions`）。
            const fileEntry = findSession(sessionId);
            const childEntry = fileEntry ? null : childSessions.get(sessionId) ?? null;
            const entry = fileEntry ?? childEntry;
            if (!entry) throw new HttpError(404, `unknown session ${sessionId}`, "unknown_session");
            source = "file";
            all = readHistory(entry.file);
            if (childEntry) all = all.filter((m) => m?.role !== "custom"); // 只读子页不扩大展示 custom 通知
          }
          let page;
          let aroundPage = null;
          try {
            if (around) aroundPage = sliceHistoryAround(all, around, limit || HISTORY_PAGE_DEFAULT);
            page = aroundPage ?? sliceHistoryPage(all, { limit, before });
          } catch (err) {
            if (err?.code === "stale_cursor") throw new HttpError(409, err.message, "stale_history_cursor");
            // 检查点已不存在（会话被压缩/分叉/清空）：客户端据此提示，不要把请求当 500。
            if (err?.code === "unknown_anchor") throw new HttpError(404, err.message, "unknown_entry");
            throw err;
          }
          return json(res, 200, {
            source,
            // 只在「live 会话但历史取自文件」时出现：source 仍表示会话是 live 还是纯文件会话。
            ...(fromFile ? { fromFile: true } : {}),
            messages: page.messages,
            hasMore: page.hasMore,
            total: page.total,
            nextBefore: page.nextBefore,
            // 只增字段，且只在 around 分支出现（`anchorIndex` 在全文里的下标，0 起）。
            ...(aroundPage
              ? { anchorIndex: aroundPage.anchorIndex, hasOlder: aroundPage.hasOlder, hasNewer: aroundPage.hasNewer }
              : {}),
          });
        }

        // GET /v1/sessions/:id/marks —— 会话**全局**检查点（右侧进度条刻度）
        // 只读、不 spawn：live 读 `sessionFile`，否则用索引里的文件；都拿不到 → 404 unknown_session。
        // 刻度口径见 sessions-index.buildMarks；文件超扫描上限（头+尾窗口）时 `truncated:true`。
        if (method === "GET" && leaf === "marks") {
          const live = registry.get(sessionId);
          let file = live?.sessionFile ?? null;
          if (!file) {
            // 同 history：子会话回退到进程内索引（只查索引）
            const entry = findSession(sessionId) ?? childSessions.get(sessionId) ?? null;
            if (!entry) throw new HttpError(404, `unknown session ${sessionId}`, "unknown_session");
            file = entry.file;
          }
          const { messages, truncated } = readHistoryWindowed(file);
          const marks = buildMarks(messages);
          // total = 本次实际给出的刻度数（客户端按它均分 N 个刻度）：truncated 时它就是窗口内的数。
          return json(res, 200, { sessionId, total: marks.length, truncated, marks });
        }

        // GET /v1/sessions/:id/stats  (live 走 RPC；非 live 由会话文件消息聚合，绝不 spawn)
        if (method === "GET" && leaf === "stats") {
          const live = registry.get(sessionId);
          if (!live) {
            const entry = findSession(sessionId);
            if (!entry) throw new HttpError(404, `unknown session ${sessionId}`, "unknown_session");
            return json(res, 200, { stats: fileSessionStats(entry) });
          }
          return json(res, 200, { stats: await liveSessionStats(live) });
        }

        // GET /v1/sessions/:id/entries?since=&limit=
        if (method === "GET" && leaf === "entries") {
          const since = url.searchParams.get("since") || null;
          const limit = Number(url.searchParams.get("limit") ?? 0);
          const live = registry.get(sessionId);
          if (!live) {
            // 非 live 不 spawn：直接读会话文件原始记录（过滤 session 头行），形状与 live 一致（D-N6-1=A）。
            const entry = findSession(sessionId) ?? childSessions.get(sessionId) ?? null;
            if (!entry) throw new HttpError(404, `unknown session ${sessionId}`, "unknown_session");
            const file = entry.file;
            const records = file ? readSessionRecords(file) : [];
            const entries = records.filter((rec) => rec && typeof rec === "object" && rec.type !== "session");
            // 与 attach `AttachedSession.command("get_entries")` 同一口径（REVIEW P2-1）：认 rewind 哨兵有效 leaf，
            // 不把 pin custom 记录自身的 id 当 leafId（pin at=null ⇒ null；坏 pin 忽略）。
            const leafId = effectiveLeafIdFromRecords(entries);
            const wired = (Number.isFinite(limit) && limit > 0 ? entries.slice(-limit) : entries).map(sanitizeTreeEntryForWire);
            return json(res, 200, {
              entries: wired,
              leafId,
              nextSince: leafId ?? since,
            });
          }
          // pi 在 since 不匹配任何 entry id 时回 success:false（command() 只在这个分支带 .command）
          // pi 在 since 不匹配任何 entry id 时回 success:false（command() 只在这个分支带 .command）；
          // attach 的 `command("get_entries", {since})` 直接抛 HttpError(409,...,"stale_cursor")。
          const data = since
            ? await live.command("get_entries", { since }).catch((err) => {
                if (err?.code === "stale_cursor" || err.command === "get_entries") {
                  throw new HttpError(409, err.message, "stale_cursor");
                }
                throw new HttpError(500, err.message, "entries_failed");
              })
            : await live.command("get_entries");
          const entries = Array.isArray(data?.entries) ? data.entries : [];
          const leafId = data?.leafId ?? null;
          const wired = (Number.isFinite(limit) && limit > 0 ? entries.slice(-limit) : entries).map(sanitizeTreeEntryForWire);
          return json(res, 200, {
            entries: wired,
            leafId,
            nextSince: leafId ?? since,
          });
        }

        // GET /v1/sessions/:id/queue → hub 影子的权威快照 {steering,followUp,items,version,known}
        // 只读、不触发 clear、不 spawn、不写 pi；known:false = 还没观测过可信快照（新开/重启后）。
        if (method === "GET" && leaf === "queue") {
          const live = registry.get(sessionId);
          if (!live) {
            if (!findSession(sessionId)) throw new HttpError(404, `unknown session ${sessionId}`, "unknown_session");
            return json(res, 200, { steering: [], followUp: [], items: [], version: 0, known: false });
          }
          const state = ensureQueueState(live);
          return json(res, 200, queueSnapshot(state));
        }

        // POST /v1/sessions/:id/queue/clear → 清空排队消息；旧字段 {steering,followUp} 仍是被移除的文本，
        // 只增 items/version（清空后的队列 items=[]）。
        if (method === "POST" && leaf === "queue" && parts[4] === "clear") {
          const body = await readJsonBody(req);
          const session = await requireLive(registry, sessionId);
          return json(res, 200, await rewriteQueueOrThrow(session, "clear", body));
        }

        // POST /v1/sessions/:id/queue/remove  {id? | kind, index}  → 撤回一条，返回重投后的新队列 + items/version
        if (method === "POST" && leaf === "queue" && parts[4] === "remove") {
          const body = await readJsonBody(req);
          const session = await requireLive(registry, sessionId);
          return json(res, 200, await rewriteQueueOrThrow(session, "remove", body));
        }

        // POST /v1/sessions/:id/queue/update  {id? | kind, index, text} → 编辑一条（同上：clear + 重投）
        if (method === "POST" && leaf === "queue" && parts[4] === "update") {
          const body = await readJsonBody(req);
          const session = await requireLive(registry, sessionId);
          return json(res, 200, await rewriteQueueOrThrow(session, "update", body));
        }

        // POST /v1/sessions/:id/queue/move  {id? | from{kind,index}, expectedText?, to{kind,index?}, expectedVersion?, opId?}
        // 同 kind 改序（先删后插）；跨 kind 切换属性（省略 to.index → 保持原相对位置 min(fromIndex,targetLen)）。
        if (method === "POST" && leaf === "queue" && parts[4] === "move") {
          const body = await readJsonBody(req);
          const session = await requireLive(registry, sessionId);
          return json(res, 200, await rewriteQueueOrThrow(session, "move", body));
        }

        // POST /v1/sessions/:id/retry/abort
        if (method === "POST" && leaf === "retry" && parts[4] === "abort") {
          const session = await requireLive(registry, sessionId);
          await session.command("abort_retry");
          return json(res, 200, { ok: true });
        }

        // POST /v1/sessions/:id/export  {format?: "html"|"md"|"txt"} (忽略客户端 outputPath，只写 UPLOAD_DIR/exports)
        if (method === "POST" && leaf === "export") {
          const body = await readJsonBody(req);
          const session = await requireLive(registry, sessionId);
          return json(res, 200, await exportSessionFile(session, sessionId, body.format));
        }

        // GET /v1/sessions/:id/events (SSE)
        if (method === "GET" && leaf === "events") {
          const sinceParam = Number(url.searchParams.get("since") ?? req.headers["last-event-id"] ?? 0);
          const since = Number.isFinite(sinceParam) ? sinceParam : 0;
          // readOnly：viewer 指针活着时回 404 not_live（只读跟随不等于开一条写会话）
          const session = await requireLive(registry, sessionId, { readOnly: true });
          return sse(req, res, session, since, newSessionClients, liveRowsSnapshot,
            session.approval && (req.socket.encrypted === true || isLocalRequest(req)) ? approvalActor(req, auth) : null);
        }

        // POST /v1/sessions/:id/prompt
        // 只增可选 `clientMessageId`（client-audit 04 E9）：短窗幂等（10 min，口径同 handoff 的
        // `(from, sha256(brief))`），重复/并发同键只真正投递一次并返回首次的同一响应。
        if (method === "POST" && leaf === "prompt") {
          const body = await readJsonBody(req);
          const images = Array.isArray(body.images) ? body.images.filter((i) => i?.data && i?.mimeType).slice(0, 4) : [];
          const text = typeof body.text === "string" ? body.text.trim() : "";
          if (!text && !images.length) throw new HttpError(400, "text or images is required", "empty_message");
          const streamingBehavior = readStreamingBehavior(body);
          const session = await requireLive(registry, sessionId);
          const sendOnce = async () => {
            const payload = { message: text || "请看这些图片。" };
            if (images.length) payload.images = images;
            if (streamingBehavior) payload.streamingBehavior = streamingBehavior;
            // attach 模式：会话的写者是桌面那个 pi 进程，hub 只把 prompt 投进它的信箱（本轮插话），
            // 所以回 202（已接受、已转发）而不是 200（pi 已执行）——客户端据此显示「已转给桌面 pid X」。
            if (session.mode === "attached") {
              const forwarded = await session.command("prompt", payload);
              session.noteUserText(text);
              return {
                status: 202,
                body: {
                  mode: "attached",
                  owner: forwarded?.owner ?? session.owner?.pid ?? null,
                  forwarded: true,
                  disposition: "attached",
                  // 只增字段（peek-mode-r1）：这条写已被 hub 接住（attach 分支 = 已投进桌面写者的信箱）。
                  claimed: true,
                },
              };
            }
            // 来源分类 `user`：只有真会往队列写的路径才记（带 streamingBehavior 的 prompt；无它则直接执行不入队，
            // attach 分支已在上面提前返回）。kind 跟 streamingBehavior 走：steer → steering，followUp → followUp。
            if (streamingBehavior) {
              recordQueueUserText(ensureQueueState(session), payload.message, streamingBehavior === "steer" ? "steering" : "followUp", images);
            }
            // 扩展命令里可能 await 一个对话框；pi 会等命令处理完才回 prompt 响应，
            // 所以这里不能用默认 30s（否则客户端还没看到 ui_request 就收到 409 prompt_rejected）。
            // session_locked 要原样透出：写前会问一次 owner 指针；桌面这时已经占着就不能闷成 prompt_rejected。
            // 带 streamingBehavior = 会往队列写 ⇒ 持 per-session 队列锁（短窗口，DESIGN §4.4）。
            const runPrompt = (override) =>
              session.command("prompt", override ?? payload, { timeoutMs: 5 * 60 * 1000 });
            const mapPromptError = (err) => {
              if (err.code === "session_locked") return new HttpError(409, err.message, "session_locked");
              return new HttpError(409, err.message, "prompt_rejected");
            };
            let data;
            try {
              data = await (streamingBehavior ? runQueueWriteWindow(session, () => runPrompt()) : runPrompt());
            } catch (err) {
              // 冷启动竞态：会话刚被这条 prompt 唤醒时，扩展会在 session_start 里先注入离线消息
              // （mailbox pending 认领 / auto_bg 收货等），pi 可能已进入 streaming；客户端此刻以为
              // 会话空闲，没带 streamingBehavior，pi 的 prompt 会以 "Agent is already processing" 拒绝。
              // 该拒绝发生在入队前（无副作用），按网页默认的 steer 语义重投一次，别把用户发言丢掉。
              const busyRejection =
                !streamingBehavior && /already processing/i.test(String(err?.message ?? ""));
              if (!busyRejection) throw mapPromptError(err);
              if (streamingBehavior === undefined) {
                recordQueueUserText(ensureQueueState(session), payload.message, "steering", images);
              }
              try {
                data = await runQueueWriteWindow(session, () => runPrompt({ ...payload, streamingBehavior: "steer" }));
              } catch (retryErr) {
                throw mapPromptError(retryErr);
              }
            }
            // 列表标题：未命名会话显示首条用户消息（只在还没有首条时写入）。
            session.noteUserText(text);
            // 只增字段（peek-mode-r1）：走到这里说明写权在本 hub（可能刚 auto-upgrade 掉一个
            // 活 viewer 指针）—— attach 分支也给，客户端据此把「只读」提示换成「已接管」。
            return { status: 200, body: { disposition: data?.disposition ?? null, claimed: true } };
          };
          const clientMessageId = typeof body.clientMessageId === "string" ? body.clientMessageId : "";
          const outcome = await promptIdem.run(authIdempotencyKey(req, auth), sessionId, clientMessageId, sendOnce);
          if (outcome.dedupe) log("session prompt dedupe", sessionId);
          // A1（W1 冻结）：保 200/202 语义并只增 `dedupe`；首次与命中同 status、同响应字段（仅 dedupe 标明重放）。
          return json(res, outcome.value.status, { ...outcome.value.body, dedupe: outcome.dedupe });
        }

        // POST /v1/sessions/:id/follow-up  {text, images?} → 转发 pi `follow_up`（agent 说完再说）
        if (method === "POST" && leaf === "follow-up") {
          const body = await readJsonBody(req);
          readStreamingBehavior(body); // follow_up 本身没有排队语义，但客户端传了非法值一样 400
          const images = Array.isArray(body.images) ? body.images.filter((i) => i?.data && i?.mimeType).slice(0, 4) : [];
          const text = typeof body.text === "string" ? body.text.trim() : "";
          if (!text && !images.length) throw new HttpError(400, "text or images is required", "empty_message");
          const session = await requireLive(registry, sessionId);
          const payload = { message: text || "请看这些图片。" };
          if (images.length) payload.images = images;
          if (session.mode === "attached") {
            await session.command("follow_up", payload);
            session.noteUserText(text);
            return json(res, 202, { ok: true, mode: "attached", forwarded: true });
          }
          // 来源分类 `user`：只有真正入队（非 attach）才记；attach 转桌面信箱，hub 不观测它的队列帧。
          recordQueueUserText(ensureQueueState(session), payload.message, "followUp", images);
          const data = await runQueueWriteWindow(session, () =>
            session.command("follow_up", payload, { timeoutMs: 5 * 60 * 1000 }),
          ).catch((err) => {
            if (err.code === "session_locked") throw new HttpError(409, err.message, "session_locked");
            throw new HttpError(409, err.message, "follow_up_rejected");
          });
          // 只有 follow-up 的首条消息也算「会话第一句话」（用户可能直接排队等 agent 说完）。
          session.noteUserText(text);
          return json(res, 200, { disposition: data?.disposition ?? null });
        }

        // POST /v1/sessions/:id/steer
        if (method === "POST" && leaf === "steer") {
          const body = await readJsonBody(req);
          if (typeof body.text !== "string" || !body.text.trim()) throw new HttpError(400, "text is required", "invalid_text");
          const session = await requireLive(registry, sessionId);
          if (session.mode === "attached") {
            await session.command("steer", { message: body.text });
            return json(res, 200, { ok: true, mode: "attached", forwarded: true });
          }
          // 来源分类 `user`：steer 直接进 pi 队列（attach 分支已在上面提前返回）。
          recordQueueUserText(ensureQueueState(session), body.text, "steering");
          await runQueueWriteWindow(session, () => session.command("steer", { message: body.text }));
          return json(res, 200, { ok: true });
        }

        // POST /v1/sessions/:id/abort
        if (method === "POST" && leaf === "abort") {
          const session = await requireLive(registry, sessionId);
          if (auth.scope === "session" && auth.sessionId === sessionId && session.mode !== "attached") {
            dispatchSelfAbort(session);
            return json(res, 202, { ok: true });
          }
          await session.command("abort", {});
          return json(res, 200, { ok: true });
        }

        // POST /v1/sessions/:id/model  {provider, modelId}
        if (method === "POST" && leaf === "model") {
          const body = await readJsonBody(req);
          if (typeof body.provider !== "string" || typeof body.modelId !== "string") {
            throw new HttpError(400, "provider and modelId are required", "invalid_model");
          }
          const session = await requireLive(registry, sessionId);
          await session.command("set_model", { provider: body.provider, modelId: body.modelId });
          // 回完整别名（provider/id），客户端顶栏/提示才不回退成裸 id 或旧后端。
          const model = `${body.provider}/${body.modelId}`;
          return json(res, 200, { model });
        }

        // POST /v1/sessions/:id/thinking  {level}
        if (method === "POST" && leaf === "thinking") {
          const body = await readJsonBody(req);
          if (typeof body.level !== "string") throw new HttpError(400, "level is required", "invalid_level");
          const session = await requireLive(registry, sessionId);
          await session.command("set_thinking_level", { level: body.level });
          return json(res, 200, { ok: true });
        }

        // POST /v1/sessions/:id/name  {name}
        if (method === "POST" && leaf === "name") {
          const body = await readJsonBody(req);
          const name = typeof body.name === "string" ? body.name.replace(/[\r\n]+/g, " ").trim() : "";
          if (!name) throw new HttpError(400, "name is required", "invalid_session_name");
          assertWritableSession(sessionId);
          const live = registry.get(sessionId);
          if (live) {
            if (live.readiness) await live.readiness;
            const point = live.sessionFile && fs.existsSync(live.sessionFile)
              ? nameCheckpoint(sessionId, live.sessionFile, name) : null;
            await live.command("set_session_name", { name });
            invalidateHistoryTreeCache(live);
            live.name = name;
            if (point) saveSessionName(point);
          } else {
            // 纯元数据操作，不能走 requireLive：即使已满槽也不能触发回收、attach 或 spawn。
            invalidateSessionScan();
            const entry = findSession(sessionId);
            if (!entry) throw new HttpError(404, `unknown session ${sessionId}`, "unknown_session");
            const peek = ownerPeek(null, entry);
            if (ownerLockHeld(entry.file) || peek.holder) {
              throw new HttpError(409, `session ${sessionId} is held by another process`, "session_locked");
            }
            if (peek.ownerUnavailable) {
              throw new HttpError(409, ownerUnavailableMessage(sessionId), "session_locked");
            }
            saveSessionName(nameCheckpoint(sessionId, entry.file, name));
          }
          invalidateSessionScan();
          return json(res, 200, { name });
        }

        // GET /v1/sessions/:id/state  (非 live 读会话文件/索引，绝不 spawn)
        if (method === "GET" && leaf === "state") {
          const live = registry.get(sessionId);
          if (live) return json(res, 200, { state: live.snapshot(), live: true });
          const entry = findSession(sessionId);
          if (!entry) throw new HttpError(404, `unknown session ${sessionId}`, "unknown_session");
          return json(res, 200, { state: fileSessionSnapshot(entry), live: false });
        }

        // GET /v1/sessions/:id/thinking  (当前档位 + 该模型支持的档位)
        if (method === "GET" && leaf === "thinking") {
          const session = await requireLive(registry, sessionId, { readOnly: true });
          const [state, levels] = await Promise.all([
            session.command("get_state"),
            session.command("get_available_thinking_levels").catch(() => null),
          ]);
          return json(res, 200, {
            level: state?.thinkingLevel ?? "medium",
            levels: levels?.levels ?? ["off", "low", "medium", "high"],
            model: state?.model?.id ?? null,
          });
        }

        // POST /v1/sessions/:id/fork  {entryId?, clone?} -> 新会话
        // fork：从某个 user 消息处分叉（新会话不含该消息，返回其文本供编辑）
        // clone：复制当前分支到末尾（“从这里继续”用这个）
        if (method === "POST" && leaf === "fork") {
          const body = await readJsonBody(req);
          const session = await requireLive(registry, sessionId);
          const result = await forkSession(registry, session, body, (id) => broadcastSessionAdded(id, "fork"));
          return json(res, result.cancelled ? 200 : 201, result);
        }

        // DELETE /v1/sessions/:id[?delete=1]
        if (method === "DELETE" && !leaf) {
          // Q7 方案 A（统一门）：写路径归 operator（未授权 cookie → 403 operator_required）。
          requireOperator(req, auth);
          // 子会话的 jsonl 属子代理插件（父会话目录下）：停/删都算写，一律 409。
          assertWritableSession(sessionId);
          const live = registry.get(sessionId);
          const isDelete = url.searchParams.get("delete") === "1";
          // 真删除先做完所有权/判据检查再停子进程、删文件、广播：任何拒绝都不得先 stop 或毁数据，
          // 且 ownerConflict 传会话 ID（不把主机文件路径回显到错误里）。
          if (isDelete) {
            // 先失效：刚建不到 3 s 的会话还不在扫描快照里，`findSession` 命中旧缓存就会「假删」
            //（回 `file:false` 但文件还在，3 s 后复活）。
            invalidateSessionScan();
            const entry = findSession(sessionId);
            if (entry) {
              // 只读判活：其它活进程（桌面 TUI / 别的 hub）正写这个会话时，删文件 = 不可恢复的数据丢失。
              // 本 hub 自己 LiveSession 的子进程 pid 不算外部冲突；AttachedSession/外部 owner 照旧拦。
              const conflict = ownerConflict(entry.file, { childPid: live?.child?.pid ?? null, sessionId });
              if (conflict) {
                throw new HttpError(
                  409,
                  `session ${sessionId} 正被另一个 pi 进程写（pid ${conflict.owner.pid}, ${conflict.reason}）`,
                  "session_locked",
                );
              }
            }
            // `closed` 的 reason 必须分清两条路径：真删除发 `deleted`（会话没了），只 stop 发 `stopped`
            //（会话还能续）。以前两条都发 `deleted`，客户端得多打一次 /state 才敢显示。
            if (live) live.stop("deleted");
            if (entry) fs.rmSync(entry.file, { force: true });
            // 删完再失效：紧接着的 GET /v1/sessions、/v1/workspaces（客户端删后必刷）必须读到真相，
            // 不许回放删除前的 3 s 快照（否则网页抽屉把死行原样画回来，只能等缓存过期 + F5）。
            invalidateSessionScan();
            // 真删除成功 => 清掉会话不活跃标记（会话已不存在，别留幽灵标记）。
            writeSessionInactive(sessionId, false);
            forgetSessionName(sessionId);
            // 广播放在 return 之前、失效之后：其它客户端的抽屉据此摘行（file:false 也发 ——
            // 磁盘上本来就没有这条，客户端一样该把死行去掉）。
            broadcastSessionDeleted(sessionId);
            return json(res, 200, { deleted: true, file: Boolean(entry) });
          }
          if (live) live.stop("stopped");
          return json(res, 200, { stopped: Boolean(live) });
        }

        // POST /v1/sessions/:id/compact
        if (method === "POST" && leaf === "compact") {
          const session = await requireLive(registry, sessionId);
          try {
            await session.command("compact", {});
          } catch (err) {
            // 「Nothing to compact」是用户态可恢复的前置条件失败 ⇒ 409，不是 500。
            throw mapCompactFailure(err);
          }
          return json(res, 200, { ok: true });
        }

        // POST /v1/sessions/:id/command  {text}  斜杠命令：pi 内置命令（native-slash-r1）或
        // `get_commands` 里的扩展命令（slash-subcommand-r1）。
        // 先校验文本再 requireLive：`/help` 不需要会话，错误码（未知/不支持/参数错）也不需要拉起 pi。
        if (method === "POST" && leaf === "command") {
          const auditStart = process.hrtime.bigint();
          const audit = { command: null, source: "unknown", resultCode: "ok" };
          try {
            const body = await readJsonBody(req);
            const text = typeof body.text === "string" ? body.text : "";
            const trimmed = text.trim();
            const auditParsed = parseNativeSlash(trimmed);
            if (auditParsed) {
              audit.command = auditParsed.name;
              audit.source = "builtin";
            }
            if (!trimmed.startsWith("/")) checkNativeCommand(text);
            const builtin = parseNativeSlash(trimmed);
            if (!builtin) {
              // 扩展命令（插件注册的 `/auto on` 等）：命令名必须在 get_commands 里；参数原样透传给 pi
              // `prompt`（pi 在模型/流式校验之前 `_tryExecuteExtensionCommand`，执行后回 handled）。
              const commands = await listCommands().catch(() => []);
              const ext = parseExtensionCommand(trimmed, commands);
              if (!ext) checkNativeCommand(text);
              audit.command = ext.name;
              audit.source = "extension";
              const session = await requireLive(registry, sessionId);
              const forwarded = await session.command("prompt", { message: trimmed }, { timeoutMs: 5 * 60 * 1000 }).catch((err) => {
                if (err.code === "session_locked") throw new HttpError(409, err.message, "session_locked");
                // Q7 阴控：扩展命令被拒时响应不回显 pi 原始 error 文本（可能带参数原文/秘密）。
                throw new HttpError(409, "扩展命令被 pi 拒绝（会话已关闭或正忙）", "prompt_rejected");
              });
              const disposition = forwarded?.disposition ?? null;
              return json(res, 200, {
                ok: true,
                command: ext.name,
                source: "extension",
                disposition,
                // 只有 `handled` 才算扩展真正执行了命令；其它 disposition 只承诺已转发给 pi。
                message: disposition === "handled" ? `已执行 /${ext.name}` : `已转发 /${ext.name}（未确认执行）`,
              });
            }
            const parsed = checkNativeCommand(text);
            audit.command = parsed.name;
            audit.source = "builtin";
            if (parsed.cmd.action === "help") {
              return json(res, 200, await runNativeCommand({ text }));
            }
            const session = await requireLive(registry, sessionId);
            const runCommand = () =>
              runNativeCommand({
                session,
                text,
                hooks: {
                  fork: (payload) => forkSession(registry, session, payload, (id) => broadcastSessionAdded(id, "fork")),
                  tree: (payload) => navigateSessionTree(session, payload.entryId),
                  export: () => exportSessionFile(session, sessionId),
                  stats: () => liveSessionStats(session),
                  newSession: async () => {
                    const snap = session.snapshot();
                    const cwd = snap?.cwd;
                    if (!cwd) throw new HttpError(400, "当前会话没有工作区路径，无法新建会话", "cwd_missing");
                    if (!fs.existsSync(cwd)) throw new HttpError(400, `cwd does not exist: ${cwd}`, "cwd_missing");
                    const created = await registry.open({ id: randomUUID(), cwd, name: null, ...newSessionSelection(), sessionFile: null });
                    invalidateSessionScan();
                    broadcastSessionAdded(created.snapshot().id, "create");
                    return { session: created.snapshot(), message: "已新建会话" };
                  },
                  resume: async ({ sessionId: targetId }) => {
                    assertWritableSession(targetId);
                    const live = registry.get(targetId);
                    if (live) {
                      writeSessionInactive(targetId, false);
                      return { session: live.snapshot(), message: `已打开会话 ${targetId}` };
                    }
                    let entry = findSession(targetId);
                    if (!entry) {
                      const file = findSessionFileById(targetId);
                      if (file) entry = { id: targetId, cwd: null, name: null, file };
                    }
                    if (!entry) throw new HttpError(404, `unknown session ${targetId}`, "unknown_session");
                    if (!entry.cwd) throw new HttpError(400, `session ${targetId} 缺少 cwd，无法恢复`, "cwd_missing");
                    if (!fs.existsSync(entry.cwd)) throw new HttpError(400, `cwd does not exist: ${entry.cwd}`, "cwd_missing");
                    const opened = await registry.open({
                      id: entry.id,
                      cwd: entry.cwd,
                      name: entry.name ?? null,
                      model: null,
                      sessionFile: entry.file ?? null,
                    });
                    writeSessionInactive(entry.id, false);
                    return { session: opened.snapshot(), message: `已打开会话 ${targetId}` };
                  },
                  settings: () => {
                    const effective = resolveMaxLive();
                    const file = readSettings();
                    return {
                      settings: { maxLive: file.maxLive },
                      effective,
                      limits: { min: MIN_MAX_LIVE, max: MAX_MAX_LIVE },
                      live: { count: registry.list().length, cap: effective.value },
                      file: file.file,
                      error: file.error,
                    };
                  },
                  changelog: () => updates.changelogEntries(),
                },
              });
            // 原生 `/tree` 会换叶：与 queue/*、`/clear` 持同一把 per-session 锁（DESIGN §4.4）。
            if (parsed.cmd.action === "tree") {
              return json(res, 200, await withQueueLock(session, runCommand));
            }
            // 原生 `/clear` 会动 pi 队列（clear_queue）：与 queue/* 事务持同一把 per-session 锁（DESIGN §4.4）。
            const result = parsed.cmd.action === "clear" ? await withQueueLock(session, runCommand) : await runCommand();
            return json(res, 200, result);
          } catch (err) {
            audit.resultCode =
              typeof err?.code === "string" && err.code
                ? err.code
                : `http_${err?.status ?? err?.statusCode ?? 500}`;
            throw err;
          } finally {
            const durationMs = Number(process.hrtime.bigint() - auditStart) / 1e6;
            auditCommandCall({ ...audit, sessionId, durationMs });
          }
        }

        // POST /v1/sessions/:id/inactive  {inactive:boolean} —— 会话「不活跃」标记（dispatch-r12 §1.1）
        // inactive:true 写标记并停该会话 live 进程（与 DELETE 不带 delete=1 同一 stop 路径：只 stop
        // 不删文件、不发 session_deleted）；inactive:false 删标记（幂等，不 spawn）。
        if (method === "POST" && leaf === "inactive") {
          // Q7 方案 A（统一门）：回收槽位/不活跃标记归 operator（未授权 cookie → 403 operator_required）。
          requireOperator(req, auth);
          const rawBody = await readJsonBody(req);
          const body = rawBody && typeof rawBody === "object" && !Array.isArray(rawBody) ? rawBody : {};
          if (typeof body.inactive !== "boolean") {
            throw new HttpError(400, "inactive must be a boolean", "invalid_inactive");
          }
          const live = registry.get(sessionId);
          // 「已知会话」= live / 磁盘会话库 / 指针兜底；已带标记的会话也算已知（inactive:true 幂等 ——
          // 只活在内存、被停掉后没有文件的会话再标一次应回 200 stopped=0，而不是 404）。
          const alreadyMarked = isSessionInactive(readSessionInactiveState(sessionInactiveStateFile), sessionId);
          const known = Boolean(live || alreadyMarked || findSession(sessionId) || findSessionFileById(sessionId));
          if (!known) throw new HttpError(404, `unknown session ${sessionId}`, "session_not_found");
          writeSessionInactive(sessionId, body.inactive);
          let stopped = 0;
          if (body.inactive && live) {
            try {
              live.stop("stopped");
              stopped = 1;
            } catch (err) {
              log("session inactive stop error", sessionId, err?.message ?? String(err));
            }
          }
          log("session", body.inactive ? "inactive" : "active", sessionId, `stopped=${stopped}`);
          return json(res, 200, { ok: true, id: sessionId, inactive: body.inactive, stopped });
        }

        // POST /v1/sessions/:id/lease  只续活动时间，绝不 spawn（手机前台服务保活用）
        if (method === "POST" && leaf === "lease") {
          const session = registry.get(sessionId);
          if (!session) return json(res, 200, { ok: true, live: false, status: null });
          session.touch();
          return json(res, 200, { ok: true, live: true, status: session.state?.status ?? null });
        }

        // 设置类开关：{enabled} / {mode}
        if (method === "POST" && (leaf === "auto-compaction" || leaf === "auto-retry")) {
          const body = await readJsonBody(req);
          if (typeof body.enabled !== "boolean") throw new HttpError(400, "enabled must be a boolean", "invalid_enabled");
          const session = await requireLive(registry, sessionId);
          const cmd = leaf === "auto-compaction" ? "set_auto_compaction" : "set_auto_retry";
          await session.command(cmd, { enabled: body.enabled });
          return json(res, 200, { ok: true, enabled: body.enabled });
        }

        if (method === "POST" && (leaf === "steering-mode" || leaf === "follow-up-mode")) {
          const body = await readJsonBody(req);
          if (body.mode !== "all" && body.mode !== "one-at-a-time") {
            throw new HttpError(400, 'mode must be "all" or "one-at-a-time"', "invalid_mode");
          }
          const session = await requireLive(registry, sessionId);
          const cmd = leaf === "steering-mode" ? "set_steering_mode" : "set_follow_up_mode";
          await session.command(cmd, { mode: body.mode });
          return json(res, 200, { ok: true, mode: body.mode });
        }

        // POST /v1/sessions/:id/ui/:uiId  回答扩展 UI 对话框
        // body: {value} | {confirmed} | {cancelled:true}
        if (method === "POST" && leaf === "ui" && parts[4]) {
          const body = await readJsonBody(req);
          const session = registry.get(sessionId);
          if (!session) throw new HttpError(404, `session ${sessionId} is not live`, "not_live");
          const hasAnswer =
            body?.cancelled === true || typeof body?.value === "string" || typeof body?.confirmed === "boolean";
          if (!hasAnswer) throw new HttpError(400, "value, confirmed or cancelled is required", "invalid_ui_answer");
          const pendingUi = typeof session.uiPending?.get === "function" ? session.uiPending.get(parts[4]) : null;
          const actor = pendingUi?.respond ? approvalActor(req, auth) : null;
          if (pendingUi?.respond && (!actor || (pendingUi.actor && actor !== pendingUi.actor))) {
            throw new HttpError(403, "use the same authenticated session for both steps", "operator_required");
          }
          const maskedInput = pendingUi?.method === "input" && (pendingUi.masked === true || pendingUi.sensitive === true);
          // Local approval requires direct TLS/loopback even for confirmation.
          // Never honor the old plaintext escape hatch here. Rejection/cancellation is always safe.
          const unsafeApproval = pendingUi?.respond && body.cancelled !== true &&
            (body.confirmed === true || typeof body.value === "string") &&
            req.socket.encrypted !== true && !isLocalRequest(req);
          if (unsafeApproval || (maskedInput && typeof body.value === "string" && !maskedUiAnswerTransportAllowed(req))) {
            try {
              session.answerUi(parts[4], { cancelled: true });
            } catch {
              // fail-closed：结算失败也不写回答案
            }
            throw new HttpError(403, "masked ui answer requires TLS or local request", "insecure_bridge_transport");
          }
          try {
            session.answerUi(parts[4], body, actor);
          } catch (err) {
            throw new HttpError(err.statusCode ?? 409, err.message, err.code ?? "unknown_ui_request");
          }
          return json(res, 200, { ok: true });
        }

      }

      // GET /v1/commands  (builtin 斜杠命令 + 扩展命令 / prompt 模板 / skill；缓存 5 min)
      if (method === "GET" && url.pathname === "/v1/commands") {
        const commands = await listCommands().catch((err) => {
          throw new HttpError(503, `cannot list commands: ${err.message}`, "commands_unavailable");
        });
        return json(res, 200, { commands: mergeCommands(commands) });
      }

      // POST /v1/upload?name=foo.pdf  (原始二进制；落盘到 UPLOAD_DIR，返回可被 agent 读取的绝对路径)
      if (method === "POST" && url.pathname === "/v1/upload") {
        const rawName = url.searchParams.get("name") || "attachment";
        const safe = path.basename(rawName).replace(/[^\w.\- ()\u4e00-\u9fa5]/g, "_").slice(-120) || "attachment";
        const buf = await readRawBody(req);
        if (!buf.length) throw new HttpError(400, "empty body", "empty_body");
        fs.mkdirSync(UPLOAD_DIR, { recursive: true, mode: 0o700 });
        const file = path.join(UPLOAD_DIR, `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}-${safe}`);
        fs.writeFileSync(file, buf, { mode: 0o600 });
        log("upload", file, buf.length);
        return json(res, 201, { path: file, name: safe, size: buf.length });
      }

      // GET /v1/thinking  (未开会话时的默认推理强度 + 可选档位)
      if (method === "GET" && url.pathname === "/v1/thinking") {
        return json(res, 200, await defaultThinking());
      }
      if (method === "POST" && url.pathname === "/v1/settings/session-defaults") {
        requireOperator(req, auth);
        const body = await readJsonBody(req);
        return json(res, 200, await saveSessionDefaults(body));
      }

      // GET|HEAD /v1/files?path=/abs/file&session=<id>[&download=1]
      //   下载两个允许根（`UPLOAD_DIR` 子树、会话 cwd 子树）内的文件；export 分享走的还是这里。
      //   `session` 给了就用该会话 cwd 解析相对 path（绝对 path 也必须在 cwd 或 UPLOAD_DIR 内）；
      //   `Range` → 206/416，`HEAD` 只回头；成功下载写一行审计日志（不打印文件内容）。
      //   鉴权边界：**operator**（主令牌/设备令牌/已授权 web cookie/本机回环直连 cookie）开放会话 cwd 根
      //   并可读取受控根内的普通文件（会话 cwd、UPLOAD_DIR、`AGENT_DIR/state/**`、`AGENT_DIR/AGENTS.md`、HOME 与系统临时目录的
      //   agent 报告）；非 operator cookie 仍沿用旧边界（会话 cwd 根 403 `session_files_require_token`，
      //   `UPLOAD_DIR` 与 agent-handoff briefs 窄口照旧可用）。无论哪种身份，`CONFIG_DIR` 整棵、
      //   `AGENT_DIR` 除 `state/**` 与根 `AGENTS.md`（全局工作说明，operator 单文件窄口）外整棵（auth.json / models* / mcp / settings / trust / agent-handoff.json /
      //   wechat-assistant / sessions / backups …）与 HOME 级凭据位置（`.ssh` / `.npmrc` 等）一律 403
      //   `path_not_allowed`；operator 读出允许根之外也 403 `path_not_allowed`（见 src/files.mjs）。
      //   根解析/Range/ETag 全在 src/files.mjs；错误码：400（缺 path）、404 `file_not_found` /
      //   `not_a_file`、403 `path_not_allowed`（越界/命中敏感 denylist）、
      //   403 `session_files_require_token`（非 operator cookie 请求会话根）、403 `session_files_disabled`
      //   （`PI_HUB_ALLOW_SESSION_FILES=0` 且路径只命中会话 cwd）。`download=1` 只是显式要求附件，
      //   本路由默认就是 `content-disposition: attachment`，值本身不改变响应。
      if ((method === "GET" || method === "HEAD") && url.pathname === "/v1/files") {
        const raw = url.searchParams.get("path");
        if (!raw) throw new HttpError(400, "path is required", "invalid_path");
        const operatorAccess = isOperator(req, auth);
        const { real } = resolveDownloadRoot({
          path: raw,
          sessionId: url.searchParams.get("session") || null,
          uploadDir: UPLOAD_DIR,
          findSession: sessionForFiles,
          allowSessionRoot: operatorAccess,
          operator: operatorAccess,
        });
        // 重新 stat 而不是复用根解析里那次：解析完到发头之间文件可能被删（导出回收/用户 rm），
        // 这种竞态应当回 404 file_not_found，而不是 500。
        let stat;
        try {
          stat = fs.statSync(real);
        } catch {
          throw new HttpError(404, `file not found: ${raw}`, "file_not_found");
        }
        const headers = {
          "content-type": mimeForFile(real),
          "accept-ranges": "bytes",
          etag: etagFor(stat),
          "last-modified": new Date(stat.mtimeMs).toUTCString(),
          "content-disposition": contentDisposition(real),
          "cache-control": "no-store",
        };
        const range = rangeFor(req.headers.range, stat.size);
        if (range?.invalid) {
          // 416 必须带 `bytes */<size>`：客户端据此知道真实大小并整段重取。
          res.writeHead(416, { ...headers, "content-length": 0, "content-range": `bytes */${stat.size}` });
          res.end();
          return;
        }
        const start = range ? range.start : 0;
        const end = range ? range.end : stat.size - 1;
        const length = stat.size === 0 ? 0 : end - start + 1;
        res.writeHead(range ? 206 : 200, {
          ...headers,
          "content-length": length,
          ...(range ? { "content-range": `bytes ${start}-${end}/${stat.size}` } : {}),
        });
        if (method === "HEAD" || stat.size === 0) {
          res.end();
          return;
        }
        log("download", real, stat.size, peerIp(req), auth.device ? `device:${auth.device.id}` : auth.primary ? "primary" : "cookie");
        const stream = fs.createReadStream(real, range ? { start, end } : undefined);
        stream.on("error", () => res.destroy());
        stream.pipe(res);
        return;
      }

      // GET /v1/files/list?session=<id>|root=uploads[&dir=<相对路径>][&limit=200][&includeHidden=1]
      //   文件浏览（PLAN file-download-r1 §2.2）：只列一层，`{root,dir,parent,entries,truncated}`。
      //   排序（目录先 / mtime 降序 / 名字升序）、`.git` 跳过、隐藏文件开关、`..` 与绝对 dir 的
      //   400 全在 src/files.mjs；这里只解析查询串与回 JSON。
      //   鉴权同上下载：`session=<id>` 需 operator（非 operator cookie → 403 `session_files_require_token`），
      //   `root=uploads` 对 cookie 可用；CONFIG_DIR/AGENT_DIR 子树 403 `path_not_allowed` 且不出现在列举里
      //   （briefs 只读窄口与 operator 任意文件读取仅用于 `/v1/files` 单文件下载，**不**开放列举）。
      if (method === "GET" && url.pathname === "/v1/files/list") {
        const { root } = resolveListRoot({
          sessionId: url.searchParams.get("session") || null,
          rootKind: url.searchParams.get("root") || null,
          uploadDir: UPLOAD_DIR,
          findSession: sessionForFiles,
          allowSessionRoot: isOperator(req, auth),
        });
        return json(
          res,
          200,
          listFiles({
            root,
            dir: url.searchParams.get("dir") ?? "",
            limit: url.searchParams.get("limit"),
            includeHidden: url.searchParams.get("includeHidden") === "1",
          }),
        );
      }

      // GET /v1/workspace?path=/home/x/foo  (工作区路径校验)
      //   &list=1 时额外返回一级目录列举（移动端路径联想用，见 PLAN mobile-r6 §5）：
      //   { path, exists, isDir, home, entries:[{name,isDir}] }，只列一级、上限 500、不递归。
      if (method === "GET" && url.pathname === "/v1/workspace") {
        const raw = url.searchParams.get("path");
        if (!raw) throw new HttpError(400, "path is required", "invalid_path");
        const abs = path.resolve(raw);
        const wantList = url.searchParams.get("list") === "1";
        let stat;
        try {
          stat = fs.statSync(abs);
        } catch {
          if (!wantList) return json(res, 200, { path: abs, exists: false, isDir: false });
          // list=1 缺路径要能被客户端与本机其它 404 区分开：复用 file_not_found 错误码。
          throw new HttpError(404, `path not found: ${abs}`, "file_not_found");
        }
        const isDir = stat.isDirectory();
        if (!wantList) return json(res, 200, { path: abs, exists: true, isDir });
        if (!isDir) return json(res, 200, { path: abs, exists: true, isDir: false, home: HOME, entries: [] });
        let dirents;
        try {
          dirents = fs.readdirSync(abs, { withFileTypes: true });
        } catch (err) {
          // 权限/竞态：403 让客户端退化成「本地前缀过滤」，不要用 500 把联想区打成报错。
          throw new HttpError(403, `cannot list ${abs}: ${err.code ?? err.message}`, "path_not_allowed");
        }
        const entries = [];
        for (const d of dirents) {
          const entry = { name: d.name, isDir: d.isDirectory() };
          if (!entry.isDir && d.isSymbolicLink()) {
            // 符号链接按目标判定，方便 ~/ 下的链接目录也能点进去
            try { entry.isDir = fs.statSync(path.join(abs, d.name)).isDirectory(); } catch { /* 断链当文件 */ }
          }
          entries.push(entry);
          if (entries.length >= WORKSPACE_LIST_MAX) break;
        }
        entries.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
        return json(res, 200, { path: abs, exists: true, isDir: true, home: HOME, entries });
      }

      // POST /v1/doctor  (诊断：能否起 pi、模型表是否可读)
      // 重跑归 operator 门（DESIGN §3.2.2 P2-5：每身份 5 次/分）；普通只读走 GET /v1/admin/diagnostics 的缓存结果。
      if (method === "POST" && url.pathname === "/v1/doctor") {
        requireOperator(req, auth);
        if (doctorLimited(operatorIdentityOf(req, auth))) {
          throw new HttpError(429, "too many doctor runs (limit 5/min)", "rate_limited");
        }
        const result = { pi: null, models: null, sessionsDir: null };
        try {
          const stat = fs.statSync(SESSIONS_DIR);
          result.sessionsDir = { ok: stat.isDirectory(), path: SESSIONS_DIR, sessions: listSessions({ limit: 5000, force: true }).length };
        } catch (err) {
          result.sessionsDir = { ok: false, path: SESSIONS_DIR, error: err.message };
        }
        try {
          const state = await rpcOnce("get_state", {}, { timeoutMs: 25000 });
          result.pi = { ok: true, sessionFile: state?.sessionFile ?? null, model: state?.model?.id ?? null };
        } catch (err) {
          result.pi = { ok: false, error: err.message };
        }
        try {
          const models = await listModels();
          result.models = { ok: true, count: models.length };
        } catch (err) {
          result.models = { ok: false, error: err.message };
        }
        admin.lastDoctor = { at: new Date().toISOString(), ...result };
        return json(res, 200, result);
      }

      throw new HttpError(404, `no route: ${method} ${url.pathname}`, "no_route");
    } catch (err) {
      const status = err.status ?? err.statusCode ?? 500;
      if (status >= 500) log("error", req.method, url.pathname, err.stack ?? err.message);
      if (!res.headersSent) {
        // `hint` 只在 403 门禁那种「用户得自己去主机上做一步」时带（如 self_update_disabled）。
        const error = { message: err.message, code: err.code ?? null };
        if (err.hint) error.hint = err.hint;
        // 只增：可选结构化附加信息（queue_conflict 的 data.current 当前权威队列快照等）。
        if (err.data) error.data = err.data;
        // client-audit 04 E8（通用错误封装）：`retryable`/`retryAfterMs` 从 handoff 专享提升为所有端点通用
        // （429/5xx ⇒ true + retryAfterMs，并配 `Retry-After` 头；其余 4xx 业务拒收 ⇒ false 不带等待）。
        const extra = errorEnvelopeExtra(status, { retryAfterMs: err.retryAfterMs });
        Object.assign(error, extra);
        json(res, status, { error }, retryAfterHeaders(extra));
      } else res.end();
    } finally {
      // 在途写只随处理器真正结束（包括写入完成/失败）释放；客户端断开(res close)不算完成。
      if (typeof endProtectedWrite === "function") endProtectedWrite();
    }
  };

  const server = tlsConfig.enabled
    ? https.createServer({ cert: tlsConfig.cert, key: tlsConfig.key }, requestListener)
    : http.createServer(requestListener);

  server.on("clientError", (_err, socket) => {
    try {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    } catch {
      // ignore
    }
  });

  return {
    server,
    registry,
    pairing,
    token,
    /** 管理面（重启 / 自更新 / 恢复）；bin 启动成功后用它 markReady。 */
    admin,
    /** 更新写入栅栏（测试/诊断用；只读状态与断言入口）。 */
    updateFence: fenceController,
    /** attach relay ingress server（默认 null；仅 attachRelay 启用时非 null；测试/诊断用）。 */
    attachRelay: attachRelayServer,
    /** 判活对账扫描（默认 ~2s；测试可直接调用一次，或传 livenessScanMs:0 关掉定时器）。 */
    scanLiveness,
    /** 空闲自动更新调度器（测试可直接调 checkAndMaybeUpdate；interval=0 时不起定时器）。 */
    autoUpdateScheduler,
    /** 进程启动时间（banner / 测试读它，避免各自 new Date()）。 */
    startedAt,
    /** 实际使用的写保护来源（banner / 测试读它，避免每处各自重新解析）：恒 "owner"。 */
    sessionLock: WRITE_GUARD,
    /**
     * 起监听。**失败必须 reject**（旧实现只挂 listening 回调、没有 error 监听）：
     * EADDRINUSE 会变成 `server` 上的未处理 'error' 事件，Node 直接打整屏栈崩掉 ——
     * 从零安装实测第二次 `pi-hub serve` 就踩（上一次的 hub 还在跑）。
     */
    listen({ port = PORT, host = HOST } = {}) {
      return new Promise((resolve, reject) => {
        const onError = (err) => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = async () => {
          server.off("error", onError);
          // 绑定成功才可能有「正确」的 URL：给后续 spawn 的会话注入 `PI_HUB_URL`。
          setHubBaseUrl(childBaseUrl());
          // attach relay fail-open：启动失败只记日志（无 relay ⇒ /tree 维持 409 attached_read_only），不阻止 HTTP listen。
          if (attachRelayServer) {
            try {
              await attachRelayServer.listen();
            } catch (err) {
              log("attach relay listen failed", err?.code ?? "", err?.message ?? String(err));
            }
          }
          resolve(server.address());
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, host);
      });
    },
    close() {
      clearInterval(reaper);
      if (livenessTimer) clearInterval(livenessTimer);
      autoUpdateScheduler.stop();
      if (attachRelayServer) {
        try {
          attachRelayServer.close();
        } catch (err) {
          log("attach relay close error", err?.message ?? String(err));
        }
      }
      registry.closeAll({ force: true });
      return new Promise((resolve) => {
        server.close(() => resolve());
        // server.close() 只停 accept，**不**断已有连接：SSE 是长连接，浏览器/手机不主动断，
        // 回调就永远不来（实测 systemctl restart 卡 30 s、Consumed 才报出来）。
        // engines 是 node >=22.19，closeAllConnections 一定有（18.2 起）。
        server.closeAllConnections();
      });
    },
  };
}