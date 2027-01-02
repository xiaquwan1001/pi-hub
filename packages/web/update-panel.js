// 运维更新中心（HU-3 Web）：面板渲染 + 确认提交 + 查单轮询 + 冷启动/断网/后台恢复。
// 只走同源生成端点（update-check / health / admin-status / admin-update / admin-update-state / web-session），
// 只提交 server.installable 已核实的版本；线索按 origin+sessionId 隔离且只保存非秘密标识。
import { $, state } from "./state.js";
import { api, loadCsrf, toast } from "./net.js";
import { endpointPath } from "./protocol-path.js";
import { t } from "./i18n.js";
import {
  UPDATE_PENDING_STORAGE_KEY,
  getPendingClue,
  listHostClues,
  newClientRequestId,
  parsePendingStore,
  pendingStoreSerialize,
  putPendingClue,
  recoverUpdateLookup,
  removePendingClue,
  updateSummaryView,
  updateTaskView,
  verifyUpdateSuccess,
} from "./update-model.js";
import { blockedReason, hasActiveTask, hasPendingClue, renderUpdatePanel } from "./update-view.js";

const runtime = {
  identity: null,
  update: null,
  health: null,
  status: null,
  summary: null,
  errors: { update: null, health: null, status: null, identity: null },
  clue: null,
  clueSessionId: null,
  updateId: null,
  targetVersion: null,
  task: null,
  verifying: false,
  verifyReasons: [],
  verified: false,
  confirming: false,
  clientRequestId: null,
  preflighting: false,
  submitting: false,
  postAttempted: false,
  unconfirmedReason: null,
  lastError: null,
  offline: false,
  pollTimer: null,
  verifyTimer: null,
  bound: false,
  openPanelCallback: null,
  epoch: 0,
  originalSessionId: undefined,
};

const isOnline = () => !runtime.offline;
const isHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";
const errorInfo = (err) => ({ status: Number(err?.status) || 0, code: err?.code ?? null, message: String(err?.message ?? err ?? "") });
const safe = async (promise) => {
  try { return { ok: true, value: await promise, error: null }; } catch (err) { return { ok: false, value: null, error: errorInfo(err) }; }
};

function originOf() {
  try { return typeof location !== "undefined" ? (location.origin || location.host || "") : ""; } catch { return ""; }
}
function currentSessionId() {
  return typeof runtime.identity?.sessionId === "string" && runtime.identity.sessionId ? runtime.identity.sessionId : null;
}
function readPendingStore() {
  try { return parsePendingStore(typeof localStorage !== "undefined" ? localStorage.getItem(UPDATE_PENDING_STORAGE_KEY) : null); }
  catch { return parsePendingStore(null); }
}
function writePendingStore(store) {
  try {
    if (typeof localStorage === "undefined") return;
    const clean = parsePendingStore(store);
    if (Object.keys(clean.hosts).length) localStorage.setItem(UPDATE_PENDING_STORAGE_KEY, pendingStoreSerialize(clean));
    else localStorage.removeItem(UPDATE_PENDING_STORAGE_KEY);
  } catch { /* 隐私模式/配额满：内存态仍可完成当前会话，不因本地存储失败而盲发 */ }
}
function saveClue(sessionId, clue) {
  if (!sessionId || !clue) return;
  writePendingStore(putPendingClue(readPendingStore(), originOf(), sessionId, clue));
}
function clearCurrentClue() {
  const sid = runtime.clueSessionId || currentSessionId();
  if (sid) writePendingStore(removePendingClue(readPendingStore(), originOf(), sid));
  runtime.clue = null;
  runtime.clueSessionId = null;
}

function stopPollTimer() {
  if (runtime.pollTimer) { clearTimeout(runtime.pollTimer); runtime.pollTimer = null; }
}
function stopVerifyTimer() {
  if (runtime.verifyTimer) { clearTimeout(runtime.verifyTimer); runtime.verifyTimer = null; }
}
function stopTimers() { stopPollTimer(); stopVerifyTimer(); }
const nonEmpty = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);
const stale = (epoch) => epoch !== runtime.epoch;

function clearTransientState() {
  stopTimers();
  runtime.update = null;
  runtime.health = null;
  runtime.status = null;
  runtime.summary = null;
  runtime.errors = { update: null, health: null, status: null, identity: null };
  runtime.clue = null;
  runtime.clueSessionId = null;
  runtime.updateId = null;
  runtime.targetVersion = null;
  runtime.task = null;
  runtime.verifying = false;
  runtime.verifyReasons = [];
  runtime.verified = false;
  runtime.confirming = false;
  runtime.clientRequestId = null;
  runtime.preflighting = false;
  runtime.submitting = false;
  runtime.postAttempted = false;
  runtime.unconfirmedReason = null;
  runtime.lastError = null;
  runtime.originalSessionId = undefined;
}

/** 身份变化（换 sessionId 或会话失效）：停定时器、清内存态并递增 epoch 使陈旧异步响应失效。 */
function applyIdentity(identity) {
  const prev = runtime.identity;
  const prevSid = prev?.sessionId ?? null;
  const nextSid = identity?.sessionId ?? null;
  const changed = Boolean(prev) && prevSid !== nextSid;
  if (changed) {
    stopTimers();
    runtime.epoch += 1;
    clearTransientState();
    runtime.identity = identity;
    render();
    return true;
  }
  runtime.identity = identity;
  return false;
}
function ensureOriginalSession() {
  if (runtime.originalSessionId === undefined) runtime.originalSessionId = state.sessionId ?? null;
}

function schedulePoll(ms = 800) {
  stopPollTimer();
  if (isHidden() || !isOnline()) return;
  runtime.pollTimer = setTimeout(() => {
    runtime.pollTimer = null;
    if (isHidden() || !isOnline()) return;
    refreshTask().catch(() => {});
  }, ms);
}
function scheduleVerify(fn, ms = 1200) {
  stopVerifyTimer();
  if (isHidden() || !isOnline()) return;
  runtime.verifyTimer = setTimeout(() => {
    runtime.verifyTimer = null;
    if (isHidden() || !isOnline()) return;
    fn().catch(() => {});
  }, ms);
}

const render = () => renderUpdatePanel(runtime);

async function fetchIdentity() {
  const epoch = runtime.epoch;
  const res = await safe(api(endpointPath("web-session")));
  if (stale(epoch)) return null;
  runtime.errors.identity = res.error;
  if (res.ok) {
    const session = res.value;
    applyIdentity({
      ok: session?.ok === true,
      sessionId: typeof session?.sessionId === "string" && session.sessionId ? session.sessionId : null,
    });
  } else {
    applyIdentity({ ok: false, sessionId: null });
  }
  return runtime.identity;
}

async function fetchBundle() {
  const epoch = runtime.epoch;
  const [u, h, s, id] = await Promise.all([
    safe(api(endpointPath("update-check"))),
    safe(api(endpointPath("health"))),
    safe(api(endpointPath("admin-status"))),
    safe(api(endpointPath("web-session"))),
  ]);
  if (stale(epoch)) return runtime;
  runtime.errors = { update: u.error, health: h.error, status: s.error, identity: id.error };
  runtime.update = u.ok ? u.value : null;
  runtime.health = h.ok ? h.value : null;
  runtime.status = s.ok ? s.value : null;
  if (id.ok) {
    applyIdentity({
      ok: id.value?.ok === true,
      sessionId: typeof id.value?.sessionId === "string" && id.value.sessionId ? id.value.sessionId : null,
    });
  } else applyIdentity({ ok: false, sessionId: null });
  runtime.summary = updateSummaryView({ update: runtime.update, health: runtime.health, status: runtime.status });
  return runtime;
}

async function reconcileWithStatus(status, { currentClue = undefined, hostClues = undefined } = {}) {
  const origin = originOf();
  const sid = currentSessionId();
  const store = readPendingStore();
  let cClue = currentClue !== undefined ? currentClue : getPendingClue(store, origin, sid);
  if (!cClue && runtime.clue && runtime.clueSessionId && runtime.clueSessionId === sid) cClue = runtime.clue;
  let hClues = hostClues !== undefined ? hostClues : listHostClues(store, origin);
  if (runtime.clue && runtime.clueSessionId && !hClues.some((c) => c.clientRequestId === runtime.clue.clientRequestId)) {
    hClues = [...hClues, { ...runtime.clue, sessionId: runtime.clueSessionId }];
  }
  const lookup = recoverUpdateLookup({ origin, currentSessionId: sid, currentClue: cClue, hostClues: hClues, status });
  if (lookup.action === "query") {
    runtime.clue = lookup.clue;
    runtime.clueSessionId = sid;
    runtime.updateId = lookup.updateId;
    runtime.targetVersion = lookup.clue.targetVersion;
    runtime.unconfirmedReason = null;
    runtime.postAttempted = false;
    runtime.verifyReasons = [];
    ensureOriginalSession();
    if (sid) {
      let next = readPendingStore();
      if (lookup.reason === "adopted_session" && lookup.adoptedFromSessionId && lookup.adoptedFromSessionId !== sid) {
        next = removePendingClue(next, origin, lookup.adoptedFromSessionId);
      }
      next = putPendingClue(next, origin, sid, { ...lookup.clue, updateId: lookup.updateId });
      writePendingStore(next);
    }
    render();
    await refreshTask();
    return lookup;
  }
  if (lookup.action === "unconfirmed") {
    if (lookup.clue) {
      runtime.clue = lookup.clue;
      runtime.clueSessionId = sid || runtime.clueSessionId;
      runtime.updateId = lookup.clue.updateId ?? null;
      runtime.targetVersion = lookup.clue.targetVersion;
      ensureOriginalSession();
    } else {
      runtime.clue = null;
      runtime.clueSessionId = sid || runtime.clueSessionId;
      runtime.updateId = null;
      runtime.targetVersion = null;
    }
    runtime.unconfirmedReason = lookup.reason;
    runtime.postAttempted = true;
    render();
    return lookup;
  }
  render();
  return lookup;
}

/** 面板打开时的数据加载（含待查单恢复）。 */
export async function loadUpdateCenter() {
  const epoch = runtime.epoch;
  stopTimers();
  runtime.offline = runtime.offline === true;
  await fetchBundle();
  if (stale(epoch)) return runtime;
  const origin = originOf();
  const sid = currentSessionId();
  const store = readPendingStore();
  const cClue = getPendingClue(store, origin, sid) || (runtime.clue && runtime.clueSessionId === sid ? runtime.clue : null);
  const hostClues = listHostClues(store, origin);
  if (runtime.clue && runtime.clueSessionId && !hostClues.some((c) => c.clientRequestId === runtime.clue.clientRequestId)) {
    hostClues.push({ ...runtime.clue, sessionId: runtime.clueSessionId });
  }
  if (cClue || hostClues.length || runtime.clue) await reconcileWithStatus(runtime.status, { currentClue: cClue, hostClues });
  else render();
  return runtime;
}

/** 冷启动重入 / 网络或后台恢复：重新校验身份与 CSRF，只查单，不补发。 */
export async function resumeUpdateCenter() {
  const epoch = runtime.epoch;
  const origin = originOf();
  const store = readPendingStore();
  let hostClues = listHostClues(store, origin);
  if (runtime.clue && runtime.clueSessionId && !hostClues.some((c) => c.clientRequestId === runtime.clue.clientRequestId)) {
    hostClues = [...hostClues, { ...runtime.clue, sessionId: runtime.clueSessionId }];
  }
  if (!hostClues.length) return { action: "none", reason: "no_clue" };
  await safe(loadCsrf());
  if (stale(epoch)) return { action: "stale", reason: "identity_changed" };
  await fetchIdentity();
  if (stale(epoch)) return { action: "stale", reason: "identity_changed" };
  const sid = currentSessionId();
  const currentClue = getPendingClue(store, origin, sid) || (runtime.clue && runtime.clueSessionId === sid ? runtime.clue : null);
  const statusRes = await safe(api(endpointPath("admin-status")));
  if (stale(epoch) || currentSessionId() !== sid) return { action: "stale", reason: "identity_changed" };
  runtime.errors.status = statusRes.error;
  if (statusRes.ok) {
    runtime.status = statusRes.value;
    runtime.summary = updateSummaryView({ update: runtime.update, health: runtime.health, status: runtime.status });
  } else if (statusRes.error?.status === 401 || statusRes.error?.status === 403) {
    runtime.unconfirmedReason = "needs_auth";
    render();
    return { action: "unconfirmed", reason: "needs_auth" };
  }
  return reconcileWithStatus(runtime.status, { currentClue, hostClues });
}

export async function refreshUpdatePanel() {
  stopTimers();
  runtime.unconfirmedReason = runtime.unconfirmedReason === "unreachable" ? null : runtime.unconfirmedReason;
  runtime.lastError = null;
  await loadUpdateCenter();
  return runtime;
}

async function refreshTask() {
  const id = runtime.updateId;
  if (!id) { render(); return null; }
  const epoch = runtime.epoch;
  stopPollTimer();
  const res = await safe(api(endpointPath("admin-update-state", { id })));
  if (stale(epoch) || runtime.updateId !== id) return null;
  if (!res.ok) {
    const info = res.error;
    runtime.lastError = info;
    if (info.status === 404) { runtime.unconfirmedReason = "unknown_update"; render(); return null; }
    if (info.status === 401 || info.status === 403) { runtime.unconfirmedReason = "needs_auth"; render(); return null; }
    render();
    if (!isHidden() && isOnline()) schedulePoll(1500);
    return null;
  }
  const view = updateTaskView(res.value);
  if (!view || !view.phase) {
    runtime.task = view;
    runtime.unconfirmedReason = view?.id && view.id !== id ? "id_mismatch" : "unknown_phase";
    render();
    return view;
  }
  if (!view.id || view.id !== id) {
    runtime.task = null;
    runtime.lastError = null;
    runtime.verifyReasons = [];
    runtime.unconfirmedReason = "id_mismatch";
    render();
    return null;
  }
  runtime.task = view;
  runtime.lastError = null;
  runtime.verifyReasons = [];
  if (view.terminal && view.phase === "succeeded") {
    runtime.unconfirmedReason = null;
    render();
    await verifySuccess(view);
    return view;
  }
  if (view.terminal && (view.phase === "failed" || view.phase === "rolled_back")) {
    runtime.verified = false;
    runtime.unconfirmedReason = null;
    clearCurrentClue();
    runtime.updateId = null;
    runtime.originalSessionId = undefined;
    render();
    return view;
  }
  runtime.verified = false;
  runtime.unconfirmedReason = view.phase === "unconfirmed" ? "unconfirmed" : null;
  render();
  schedulePoll(800);
  return view;
}

async function verifySuccess(task) {
  if (!runtime.updateId || (task?.id && runtime.updateId !== task.id)) return false;
  const epoch = runtime.epoch;
  stopTimers();
  runtime.verifying = true;
  runtime.verified = false;
  runtime.verifyReasons = [];
  render();
  const target = runtime.targetVersion || runtime.clue?.targetVersion || task?.versions?.target || null;
  const expectedId = task?.id ?? runtime.updateId ?? null;
  const expectedSessionId = runtime.originalSessionId !== undefined ? runtime.originalSessionId : (state.sessionId ?? null);
  const [healthRes, sessionRes] = await Promise.all([
    safe(api(endpointPath("health"))),
    safe(api(endpointPath("web-session"))),
  ]);
  if (stale(epoch)) return false;
  const health = healthRes.ok ? healthRes.value : null;
  const session = sessionRes.ok ? sessionRes.value : null;
  let sessionPreserved = false;
  if (sessionRes.ok && session?.ok === true && session.sessionId && session.sessionId === currentSessionId()) {
    if (expectedSessionId) {
      sessionPreserved = state.sessionId === expectedSessionId;
      if (sessionPreserved) {
        const detail = await safe(api(endpointPath("session-detail", { id: expectedSessionId })));
        if (stale(epoch)) return false;
        const got = detail.ok ? (detail.value?.index?.id ?? detail.value?.session?.id ?? detail.value?.session?.sessionId ?? null) : null;
        sessionPreserved = detail.ok && got === expectedSessionId && state.sessionId === expectedSessionId;
      }
    } else {
      sessionPreserved = !state.sessionId;
    }
  }
  const verdict = verifyUpdateSuccess(task, { targetVersion: target, health, session, sessionPreserved, updateId: expectedId });
  if (stale(epoch) || runtime.updateId !== expectedId) return false;
  runtime.verifying = false;
  if (verdict.ok) {
    runtime.verified = true;
    runtime.verifyReasons = [];
    runtime.health = health;
    runtime.summary = updateSummaryView({ update: runtime.update, health, status: runtime.status });
    clearCurrentClue();
    runtime.updateId = null;
    runtime.originalSessionId = undefined;
    runtime.unconfirmedReason = null;
    runtime.lastError = null;
    render();
    toast(t("opsUpdate.success", { target, web: task?.versions?.webAssetsVersion ?? health?.webAssetsVersion ?? "?" }));
    return true;
  }
  runtime.verified = false;
  runtime.verifyReasons = verdict.reasons;
  render();
  if (!isHidden() && isOnline()) scheduleVerify(() => verifySuccess(task), 1200);
  return false;
}

function beginUpdateConfirm() {
  if (blockedReason(runtime)) { render(); return; }
  const s = runtime.summary;
  if (!s || !s.submitAllowed || !s.targetVersion) return;
  if (runtime.confirming || runtime.submitting || hasPendingClue(runtime) || hasActiveTask(runtime)) return;
  if (!runtime.identity?.ok || !currentSessionId()) { render(); return; }
  runtime.clientRequestId = newClientRequestId();
  runtime.targetVersion = s.targetVersion;
  runtime.originalSessionId = state.sessionId ?? null;
  runtime.confirming = true;
  runtime.postAttempted = false;
  runtime.verified = false;
  runtime.verifyReasons = [];
  runtime.unconfirmedReason = null;
  runtime.lastError = null;
  render();
  try { $("btn-ops-update-confirm")?.focus(); } catch { /* ignore */ }
}

function cancelUpdateConfirm() {
  if (runtime.submitting) return;
  runtime.confirming = false;
  runtime.preflighting = false;
  runtime.clientRequestId = null;
  render();
}

async function reconcileAfterSubmit(clue, sid) {
  const epoch = runtime.epoch;
  const statusRes = await safe(api(endpointPath("admin-status")));
  if (stale(epoch)) return;
  if (statusRes.ok) {
    runtime.status = statusRes.value;
    runtime.errors.status = null;
    runtime.summary = updateSummaryView({ update: runtime.update, health: runtime.health, status: runtime.status });
    const lookup = recoverUpdateLookup({ origin: originOf(), currentSessionId: sid, currentClue: clue, hostClues: [], status: runtime.status });
    if (lookup.action === "query") {
      runtime.clue = { ...clue, updateId: lookup.updateId };
      runtime.clueSessionId = sid;
      runtime.updateId = lookup.updateId;
      runtime.targetVersion = clue.targetVersion;
      runtime.postAttempted = false;
      runtime.unconfirmedReason = null;
      ensureOriginalSession();
      if (sid) saveClue(sid, runtime.clue);
      render();
      await refreshTask();
      return;
    }
    runtime.unconfirmedReason = lookup.reason === "unconfirmed" ? lookup.reason : "missing_id";
    render();
    return;
  }
  runtime.errors.status = statusRes.error;
  runtime.lastError = statusRes.error;
  runtime.unconfirmedReason = "unreachable";
  render();
}

async function confirmUpdateSubmit() {
  if (!runtime.confirming || runtime.preflighting || runtime.submitting || runtime.postAttempted) return;
  const epoch = runtime.epoch;
  const targetVersion = runtime.targetVersion || runtime.summary?.targetVersion;
  const clientRequestId = runtime.clientRequestId;
  const sid = currentSessionId();
  if (!targetVersion || !clientRequestId || !runtime.identity?.ok || !sid) {
    runtime.lastError = { status: 403, code: "identity_missing", message: "identity missing" };
    render();
    return;
  }
  if (!isOnline() || isHidden()) {
    runtime.confirming = false;
    runtime.clientRequestId = null;
    runtime.lastError = { status: 409, code: null, message: t("opsUpdate.reason.recheck") };
    render();
    return;
  }
  runtime.preflighting = true;
  runtime.postAttempted = false;
  runtime.lastError = null;
  runtime.unconfirmedReason = null;
  runtime.verifyReasons = [];
  runtime.verified = false;
  render();

  // 提交前只读复核：当前身份 / 能力与禁用原因 / 可安装目标 / 健康 / CSRF，全部一致才允许写。
  const [idRes, statusRes, updRes, healthRes, csrfRes] = await Promise.all([
    safe(api(endpointPath("web-session"))),
    safe(api(endpointPath("admin-status"))),
    safe(api(endpointPath("update-check"))),
    safe(api(endpointPath("health"))),
    safe(api(endpointPath("web-csrf"))),
  ]);
  if (stale(epoch) || runtime.clientRequestId !== clientRequestId) return;
  const freshSessionId = idRes.ok && idRes.value?.ok === true && typeof idRes.value.sessionId === "string" && idRes.value.sessionId ? idRes.value.sessionId : null;
  const freshIdentity = { ok: idRes.ok && idRes.value?.ok === true, sessionId: freshSessionId };
  if (applyIdentity(freshIdentity)) return;
  if (stale(epoch)) return;
  if (!runtime.confirming) { runtime.preflighting = false; render(); return; }
  const freshStatus = statusRes.ok ? statusRes.value : null;
  const freshUpdate = updRes.ok ? updRes.value : null;
  const freshHealth = healthRes.ok ? healthRes.value : null;
  const freshSummary = updateSummaryView({ update: freshUpdate, health: freshHealth, status: freshStatus });
  const freshCsrf = csrfRes.ok && typeof csrfRes.value?.csrf === "string" && csrfRes.value.csrf ? csrfRes.value.csrf : null;
  if (freshCsrf) state.csrf = freshCsrf;
  const identityOk = freshIdentity.ok && freshSessionId === sid && currentSessionId() === sid;
  const targetStill = freshSummary.submitAllowed === true && freshSummary.canOperate === true && freshSummary.canUpdate === true
    && freshSummary.targetVersion === targetVersion && freshUpdate?.server?.installable?.version === targetVersion
    && freshStatus?.update?.inProgress !== true;
  if (!identityOk || !freshStatus || !freshUpdate || freshHealth?.ok !== true || !freshCsrf || !targetStill || !isOnline() || isHidden()) {
    runtime.preflighting = false;
    runtime.submitting = false;
    runtime.confirming = false;
    runtime.clientRequestId = null;
    if (freshStatus) runtime.status = freshStatus;
    if (freshUpdate) runtime.update = freshUpdate;
    if (freshHealth) runtime.health = freshHealth;
    runtime.summary = freshSummary;
    runtime.errors = { update: updRes.error, health: healthRes.error, status: statusRes.error, identity: idRes.error };
    runtime.lastError = { status: 409, code: null, message: t("opsUpdate.reason.recheck") };
    render();
    return;
  }
  if (!runtime.confirming || stale(epoch)) { runtime.preflighting = false; render(); return; }

  runtime.preflighting = false;
  runtime.submitting = true;
  runtime.postAttempted = true;
  runtime.lastError = null;
  runtime.unconfirmedReason = null;
  runtime.verifyReasons = [];
  runtime.verified = false;
  const clue = { clientRequestId, targetVersion, updateId: null, at: Date.now() };
  runtime.clue = clue;
  runtime.clueSessionId = sid;
  ensureOriginalSession();
  saveClue(sid, clue);
  render();
  const res = await safe(api(endpointPath("admin-update"), {
    method: "POST",
    body: { confirm: "update", restart: true, targetVersion, clientRequestId },
    noCsrfRetry: true,
  }));
  if (stale(epoch)) return;
  runtime.submitting = false;
  if (res.ok) {
    const updateId = typeof res.value?.updateId === "string" && res.value.updateId ? res.value.updateId : null;
    runtime.confirming = false;
    if (!updateId) {
      runtime.postAttempted = true;
      render();
      await reconcileAfterSubmit(clue, sid);
      return;
    }
    runtime.updateId = updateId;
    runtime.clue = { ...clue, updateId };
    runtime.clueSessionId = sid;
    saveClue(sid, runtime.clue);
    runtime.task = { id: updateId, phase: "accepted", terminal: false, errorCode: null, versions: null, rollback: null };
    runtime.postAttempted = false;
    render();
    await refreshTask();
    return;
  }
  const info = res.error;
  const status = info.status;
  runtime.confirming = false;
  if (status === 409) {
    runtime.postAttempted = false;
    runtime.clue = null;
    runtime.clueSessionId = null;
    runtime.updateId = null;
    runtime.originalSessionId = undefined;
    clearCurrentClue();
    runtime.lastError = { ...info, conflict: true };
    runtime.unconfirmedReason = "conflict";
    render();
    return;
  }
  if (status === 400 || status === 401 || status === 403 || status === 404) {
    runtime.postAttempted = false;
    runtime.clue = null;
    runtime.clueSessionId = null;
    runtime.updateId = null;
    runtime.originalSessionId = undefined;
    clearCurrentClue();
    runtime.lastError = info;
    runtime.unconfirmedReason = null;
    render();
    return;
  }
  // 网络中断/5xx：保留线索，按 update.last.clientRequestId 精确找回；不补发。
  runtime.postAttempted = true;
  runtime.lastError = info;
  render();
  await reconcileAfterSubmit(clue, sid);
}

async function resumeOrContinue() {
  if (isHidden() || !isOnline()) return;
  if (runtime.updateId && runtime.task) {
    if (runtime.task.terminal && runtime.task.phase === "succeeded" && !runtime.verified) await verifySuccess(runtime.task);
    else if (!runtime.task.terminal) await refreshTask();
    else render();
    return;
  }
  if (hasPendingClue(runtime)) await resumeUpdateCenter();
}

export function bindUpdateCenter({ onOpenPanel = null } = {}) {
  if (onOpenPanel) runtime.openPanelCallback = onOpenPanel;
  if (runtime.bound) return;
  runtime.bound = true;
  $("btn-ops-update-refresh")?.addEventListener("click", () => { refreshUpdatePanel().catch(() => {}); });
  $("btn-ops-update-start")?.addEventListener("click", () => beginUpdateConfirm());
  $("btn-ops-update-confirm")?.addEventListener("click", () => { confirmUpdateSubmit().catch(() => {}); });
  $("btn-ops-update-cancel")?.addEventListener("click", () => cancelUpdateConfirm());
  $("update-install-open")?.addEventListener("click", () => {
    $("update-banner").hidden = true;
    if (typeof runtime.openPanelCallback === "function") runtime.openPanelCallback();
  });
  document.addEventListener("visibilitychange", () => {
    if (isHidden()) { stopTimers(); render(); return; }
    resumeOrContinue().catch(() => {});
  });
  window.addEventListener("online", () => { runtime.offline = false; render(); resumeOrContinue().catch(() => {}); });
  window.addEventListener("offline", () => { runtime.offline = true; stopTimers(); render(); });
  window.addEventListener("pageshow", () => { resumeOrContinue().catch(() => {}); });
}

/** 测试/退出清理：停计时器并复位内存态（默认不动本地线索）。 */
export function resetUpdateCenter({ clearAllStorage = false } = {}) {
  runtime.epoch += 1;
  stopTimers();
  clearTransientState();
  runtime.identity = null;
  if (clearAllStorage) {
    try { if (typeof localStorage !== "undefined") localStorage.removeItem(UPDATE_PENDING_STORAGE_KEY); } catch { /* ignore */ }
  }
  render();
}
