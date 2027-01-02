// 运维更新中心的纯模型层（WEB-only HU-3；无 DOM、无网络）：字段归一 / 状态判定 / 线索隔离 / 成功核验。
// 契约真源：docs/maintenance-slim-r2/HU-0-REVIEW.md 的字段与状态表（只认 phase/terminal 与 installable）。
import { compareVersionText } from "./model-update.js";
import { t } from "./i18n.js";

export const UPDATE_PENDING_STORAGE_KEY = "pihub.updatePending.v1";
/** 安装版本检查结果最长可信 24h；过期缓存或检查失败不得显示“已是最新”，也不能提交。 */
export const UPDATE_INSTALLABLE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const UPDATE_PHASES = Object.freeze(["accepted", "installing", "installed", "switching", "succeeded", "failed", "rolled_back", "unconfirmed"]);
export const UPDATE_TERMINAL_PHASES = Object.freeze(["succeeded", "failed", "rolled_back"]);
export const UPDATE_ERROR_CODES = Object.freeze(["install_failed", "version_mismatch", "switch_failed", "rollback_failed", "busy", "timeout", "unconfirmed"]);

const nonEmpty = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);
const isoOrNull = (value) => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null);
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** 1–128 字符的客户端幂等键（确认前生成）。crypto 可注入以便测试。 */
export function newClientRequestId(cryptoApi = globalThis.crypto) {
  let raw = "";
  if (cryptoApi && typeof cryptoApi.randomUUID === "function") raw = cryptoApi.randomUUID();
  else if (cryptoApi && typeof cryptoApi.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    cryptoApi.getRandomValues(bytes);
    raw = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  } else raw = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `web-update-${String(raw).replace(/[^A-Za-z0-9._-]/g, "").slice(0, 112)}`.slice(0, 128);
}

/** `/v1/update` 的 server.installable 归一；只信这个字段，不拿 server.latest 冒充可安装版本。 */
export function readInstallable(update) {
  const raw = update?.server?.installable;
  if (!isObject(raw)) return null;
  const source = raw.source === "npm-registry" || raw.source === "custom-command" ? raw.source : "unknown";
  return {
    version: nonEmpty(raw.version),
    source,
    checkedAt: isoOrNull(raw.checkedAt),
    errorCode: nonEmpty(raw.errorCode),
  };
}

/** 合并 /v1/update、/v1/health、/v1/admin/status 的版本与可用性；返回 state 供 UI 映射文案。 */
export function updateSummaryView({ update = null, health = null, status = null, now = Date.now() } = {}) {
  const running = nonEmpty(health?.version) ?? nonEmpty(status?.version) ?? nonEmpty(update?.server?.current);
  const installed = nonEmpty(health?.installedVersion) ?? nonEmpty(status?.service?.installedVersion);
  const installable = readInstallable(update);
  const canOperate = status?.canOperate === true;
  const canUpdate = status?.canUpdate === true;
  const disabledReason = nonEmpty(status?.updateDisabledReason);
  const liveSessions = Array.isArray(status?.liveSessions) ? status.liveSessions : null;
  const counts = isObject(status?.counts) ? status.counts : null;
  const base = { running, installed, installable, canOperate, canUpdate, disabledReason, liveSessions, counts, state: "unsupported", checkReason: null, targetVersion: null, submitAllowed: false };

  if (!update || !isObject(update.server)) return { ...base, state: "unsupported", checkReason: "unsupported" };
  if (!installable) return { ...base, state: "unsupported", checkReason: "unsupported" };
  if (installable.errorCode) return { ...base, state: "check_failed", checkReason: installable.errorCode };
  if (installable.source === "unknown") return { ...base, state: "unverified", checkReason: "source_unknown" };
  if (!installable.version) return { ...base, state: "check_failed", checkReason: "installable_missing" };
  if (!installable.checkedAt) return { ...base, state: "unverified", checkReason: "checked_at_missing" };
  const checkedMs = Date.parse(installable.checkedAt);
  if (Number.isFinite(now) && now - checkedMs > UPDATE_INSTALLABLE_MAX_AGE_MS) return { ...base, state: "unverified", checkReason: "stale" };
  if (Number.isFinite(now) && checkedMs - now > UPDATE_INSTALLABLE_MAX_AGE_MS) return { ...base, state: "unverified", checkReason: "stale" };
  const cmp = running ? compareVersionText(installable.version, running) : null;
  if (cmp === null) return { ...base, state: "unverified", checkReason: "version_unparsed" };

  const target = installable.version;
  if (cmp === 0 && installed && installed !== running) {
    return { ...base, state: "pending_switch", targetVersion: target, submitAllowed: canOperate && canUpdate };
  }
  if (cmp < 0 && (!installed || installed === running)) return { ...base, state: "ahead" };
  if (cmp <= 0 && cmp === 0 && (!installed || installed === running)) {
    return { ...base, state: "up_to_date", targetVersion: target, submitAllowed: false };
  }
  if (cmp < 0) return { ...base, state: "ahead" };
  return {
    ...base,
    state: "available",
    targetVersion: target,
    submitAllowed: canOperate && canUpdate && running !== target,
  };
}

/** 任务对象归一：只从 phase / terminal 判断进度，绝不从旧 state / 安装退出结果推断成功。 */
export function updateTaskView(task) {
  if (!isObject(task)) return null;
  const phase = typeof task.phase === "string" && UPDATE_PHASES.includes(task.phase) ? task.phase : null;
  const rawTerminal = task.terminal === true;
  const terminal = rawTerminal && phase !== null && UPDATE_TERMINAL_PHASES.includes(phase);
  const versionsRaw = isObject(task.versions) ? task.versions : null;
  const versions = versionsRaw ? {
    target: nonEmpty(versionsRaw.target),
    installed: nonEmpty(versionsRaw.installed),
    running: nonEmpty(versionsRaw.running),
    webAssetsVersion: nonEmpty(versionsRaw.webAssetsVersion),
  } : null;
  const rollbackRaw = isObject(task.rollback) ? task.rollback : null;
  const rollback = rollbackRaw ? {
    attempted: typeof rollbackRaw.attempted === "boolean" ? rollbackRaw.attempted : null,
    restoredVersion: nonEmpty(rollbackRaw.restoredVersion),
    reasonCode: nonEmpty(rollbackRaw.reasonCode),
  } : null;
  return {
    id: nonEmpty(task.id),
    phase,
    terminal,
    rawTerminal,
    errorCode: nonEmpty(task.errorCode),
    versions,
    rollback,
    restartId: nonEmpty(task.restartId),
    at: isoOrNull(task.at),
  };
}

/** 严格成功核验：终态 succeeded + 原地址 health 目标运行/安装版本 + Web 构建一致 + 无 skew + 会话核对。 */
export function verifyUpdateSuccess(task, { targetVersion = null, health = null, session = null, sessionPreserved = true, updateId = null } = {}) {
  const reasons = [];
  const view = updateTaskView(task);
  const target = nonEmpty(targetVersion);
  const expectedId = nonEmpty(updateId);
  if (!view) reasons.push("task");
  else {
    if (expectedId && view.id !== expectedId) reasons.push("task_id");
    if (view.phase !== "succeeded") reasons.push("phase");
    if (view.terminal !== true) reasons.push("terminal");
    if (view.errorCode) reasons.push("error_code");
    if (!view.rollback || view.rollback.attempted !== false || view.rollback.restoredVersion || view.rollback.reasonCode) reasons.push("rollback");
    if (!view.versions) reasons.push("versions");
    else {
      if (!target || view.versions.target !== target) reasons.push("task_target");
      if (!view.versions.running || view.versions.running !== target) reasons.push("task_running");
      if (!view.versions.installed || view.versions.installed !== target) reasons.push("task_installed");
      if (!view.versions.webAssetsVersion) reasons.push("task_web_assets_missing");
    }
  }
  if (!target) reasons.push("target");
  if (!isObject(health)) reasons.push("health");
  else {
    if (health.ok !== true) reasons.push("health_ok");
    if (health.version !== target) reasons.push("running_version");
    if (health.installedVersion !== target) reasons.push("installed_version");
    if (health.versionSkew === true || health.webAssetsSkew === true) reasons.push("skew");
    const assets = view?.versions?.webAssetsVersion ?? null;
    if (!assets) reasons.push("web_assets_missing");
    else if (health.webAssetsVersion !== assets) reasons.push("web_assets");
  }
  if (!session || session.ok !== true) reasons.push("session");
  if (sessionPreserved === false) reasons.push("session_preserved");
  return { ok: reasons.length === 0, reasons };
}

/** 诊断/等待态用的轮询决策：隐藏页、离线、终态一律不自动重查。 */
export function updatePollDecision({ task = null, hidden = false, online = true } = {}) {
  if (hidden) return { poll: false, reason: "hidden" };
  if (online === false) return { poll: false, reason: "offline" };
  if (!task) return { poll: false, reason: "idle" };
  const view = updateTaskView(task);
  if (!view || !view.phase) return { poll: false, reason: "unknown_phase" };
  if (view.terminal) return { poll: false, reason: "terminal" };
  return { poll: true, reason: "active" };
}

const clueValid = (clue) => isObject(clue) && nonEmpty(clue.clientRequestId) && nonEmpty(clue.targetVersion)
  && String(clue.clientRequestId).length <= 128;

const normalizeClue = (raw) => (clueValid(raw) ? {
  clientRequestId: nonEmpty(raw.clientRequestId),
  targetVersion: nonEmpty(raw.targetVersion),
  updateId: nonEmpty(raw.updateId),
  at: Number.isFinite(Number(raw.at)) ? Number(raw.at) : null,
} : null);

/** 本地待查单线索存储：只含非秘密标识，按 origin(host) → sessionId 隔离，持久化前剔除多余字段。 */
export function parsePendingStore(raw) {
  let doc = raw;
  if (typeof raw === "string") {
    try { doc = JSON.parse(raw); } catch { doc = null; }
  }
  const out = { version: 1, hosts: {} };
  if (!isObject(doc) || !isObject(doc.hosts)) return out;
  for (const [origin, host] of Object.entries(doc.hosts)) {
    if (!isObject(host) || !isObject(host.sessions)) continue;
    const sessions = {};
    for (const [sessionId, clue] of Object.entries(host.sessions)) {
      const clean = normalizeClue(clue);
      if (sessionId && clean) sessions[sessionId] = clean;
    }
    if (Object.keys(sessions).length) out.hosts[origin] = { sessions };
  }
  return out;
}

export function pendingStoreSerialize(store) {
  return JSON.stringify(isObject(store) ? store : { version: 1, hosts: {} });
}

export function getPendingClue(store, origin, sessionId) {
  if (!store || !isObject(store.hosts) || !origin || !sessionId) return null;
  const clue = store.hosts[origin]?.sessions?.[sessionId];
  return normalizeClue(clue);
}

export function listHostClues(store, origin) {
  if (!store || !isObject(store.hosts) || !origin) return [];
  const sessions = store.hosts[origin]?.sessions;
  if (!isObject(sessions)) return [];
  return Object.entries(sessions)
    .map(([sessionId, clue]) => ({ sessionId, ...(normalizeClue(clue) ?? {}) }))
    .filter((clue) => clueValid(clue));
}

export function putPendingClue(store, origin, sessionId, clue) {
  const next = parsePendingStore(store);
  const clean = normalizeClue(clue);
  if (!origin || !sessionId || !clean) return next;
  if (!next.hosts[origin]) next.hosts[origin] = { sessions: {} };
  next.hosts[origin].sessions[sessionId] = clean;
  return next;
}

export function removePendingClue(store, origin, sessionId) {
  const next = parsePendingStore(store);
  if (!origin || !sessionId || !next.hosts[origin]?.sessions) return next;
  delete next.hosts[origin].sessions[sessionId];
  if (!Object.keys(next.hosts[origin].sessions).length) delete next.hosts[origin];
  return next;
}

/**
 * 查单线索恢复：
 * - 当前 sessionId 有线索：丢失 202 时必须用 admin-status.update.last.clientRequestId 精确匹配恢复 ID；
 *   已在 202 拿到 updateId 则可直接按 ID 查；无法唯一对应 ⇒ unconfirmed（只重查，不借用他人最近成功）。
 * - 登录态变化（当前 sessionId 无线索）：仅当服务端 update.last 返回的 clientRequestId 与本机同源旧线索
 *   精确匹配（服务端已重新鉴权为发起者）才接管；否则不把旧待查单交给新登录者。
 */
export function recoverUpdateLookup({ origin = "", currentSessionId = "", currentClue = null, hostClues = [], status = null } = {}) {
  const last = isObject(status?.update?.last) ? status.update.last : null;
  const lastId = nonEmpty(last?.id);
  const lastRequestId = nonEmpty(last?.clientRequestId);
  const current = normalizeClue(currentClue);
  const allHost = (Array.isArray(hostClues) ? hostClues : [])
    .map((c) => ({ ...(normalizeClue(c) ?? {}), sessionId: typeof c?.sessionId === "string" && c.sessionId ? c.sessionId : null }))
    .filter((c) => clueValid(c));
  if (current) {
    // 已有 202 ID 是权威线索：同键异 ID 的 update.last 不得覆盖它。
    if (current.updateId) return { action: "query", updateId: current.updateId, clue: current, reason: "stored_id" };
    if (!currentSessionId) return { action: "unconfirmed", updateId: null, clue: current, reason: "needs_auth" };
    const sameKey = allHost.filter((c) => c.clientRequestId === current.clientRequestId);
    const distinct = new Map();
    for (const c of sameKey) distinct.set(`${c.sessionId ?? ""}|${c.updateId ?? ""}|${c.targetVersion}`, c);
    if (distinct.size > 1) return { action: "unconfirmed", updateId: null, clue: current, reason: "ambiguous_match" };
    if (lastId && lastRequestId && lastRequestId === current.clientRequestId) {
      return { action: "query", updateId: lastId, clue: current, reason: "last_matched" };
    }
    return { action: "unconfirmed", updateId: null, clue: current, reason: lastId ? "last_mismatch" : "missing_id" };
  }
  if (lastId && lastRequestId && currentSessionId) {
    const matches = allHost.filter((c) => c.clientRequestId === lastRequestId);
    const distinct = new Map();
    for (const c of matches) distinct.set(`${c.sessionId ?? ""}|${c.updateId ?? ""}|${c.targetVersion}`, c);
    if (distinct.size > 1) return { action: "unconfirmed", updateId: null, clue: null, reason: "ambiguous_match" };
    const matched = matches[0];
    // 换登录态也不能让同键的另一订单覆盖已确认的 202，保留原线索等重新核实。
    if (matched?.updateId && matched.updateId !== lastId) {
      return { action: "unconfirmed", updateId: null, clue: null, reason: "id_mismatch" };
    }
    if (matched) {
      return {
        action: "query",
        updateId: lastId,
        clue: { clientRequestId: matched.clientRequestId, targetVersion: matched.targetVersion, updateId: lastId, at: matched.at },
        adoptedFromSessionId: matched.sessionId,
        reason: "adopted_session",
      };
    }
  }
  return { action: "none", updateId: null, clue: null, reason: "none" };
}

/** `/v1/update` 的可安装版本提示文案（仅在新版已核实且可安装时出现；失败/未核实返回 null）。 */
export function updateInstallNotice(payload, { now = Date.now() } = {}) {
  const running = nonEmpty(payload?.server?.current);
  const view = updateSummaryView({ update: payload, health: running ? { version: running } : null, status: null, now });
  if (view.state !== "available" && view.state !== "pending_switch") return null;
  if (!view.targetVersion) return null;
  return {
    text: t("opsUpdate.notice", { current: running ?? "?", target: view.targetVersion }),
    targetVersion: view.targetVersion,
    state: view.state,
  };
}

export function updateCheckReasonText(reason) {
  const r = nonEmpty(reason) ?? "unsupported";
  const known = ["unsupported", "source_unknown", "installable_missing", "checked_at_missing", "stale", "version_unparsed"];
  return known.includes(r) ? t(`opsUpdate.check.${r}`) : r;
}

export function updatePhaseTextKey(phase) {
  if (phase === "accepted") return "opsUpdate.phase.accepted";
  if (phase === "installing") return "opsUpdate.phase.installing";
  if (phase === "installed") return "opsUpdate.phase.installed";
  if (phase === "switching") return "opsUpdate.phase.switching";
  if (phase === "succeeded") return "opsUpdate.phase.succeeded";
  if (phase === "failed") return "opsUpdate.phase.failed";
  if (phase === "rolled_back") return "opsUpdate.phase.rolled_back";
  if (phase === "unconfirmed") return "opsUpdate.phase.unconfirmed";
  return "opsUpdate.phase.unknown";
}

export function updateErrorTextKey(code) {
  if (!code) return null;
  if (UPDATE_ERROR_CODES.includes(code)) return `opsUpdate.error.${code}`;
  return "opsUpdate.error.unknown";
}
