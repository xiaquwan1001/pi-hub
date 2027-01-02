// 运维更新中心（HU-3 Web）：面板渲染 + 确认提交 + 查单轮询 + 冷启动/断网/后台恢复。
// 只走同源生成端点（update-check / health / admin-status / admin-update / admin-update-state / web-session），
// 只提交 server.installable 已核实的版本；线索按 origin+sessionId 隔离且只保存非秘密标识。
import { $, state } from "./state.js";
import { api, loadCsrf, toast } from "./net.js";
import { endpointPath } from "./protocol-path.js";
import { t, tError } from "./i18n.js";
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
  updateErrorTextKey,
  updatePhaseTextKey,
  updateSummaryView,
  updateTaskView,
  verifyUpdateSuccess,
} from "./update-model.js";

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
  submitting: false,
  postAttempted: false,
  unconfirmedReason: null,
  lastError: null,
  offline: false,
  pollTimer: null,
  verifyTimer: null,
  bound: false,
  openPanelCallback: null,
};

const isOnline = () => !runtime.offline;
const isHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";
const UNCONFIRMED_REASONS = new Set(["unconfirmed", "missing_id", "last_mismatch", "needs_auth", "unknown_update", "unknown_phase", "unreachable"]);
const isUnconfirmedReason = (reason) => Boolean(reason && UNCONFIRMED_REASONS.has(reason));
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

function line(box, text, className = "hint small") {
  const div = document.createElement("div");
  if (className) div.className = className;
  div.textContent = text;
  box.append(div);
  return div;
}

function sessionStateLabel(row) {
  if (row?.work === "working") return t("ops.stateActive");
  if (row?.presence === "external") return t("ops.stateExternal");
  if (row?.presence === "attached") return t("ops.stateAttached");
  if (row?.parked === true) return t("ops.stateParked");
  if (row?.presence === "closed") return t("ops.stateClosed");
  return t("ops.stateInactive");
}

function sourceLabel(source) {
  if (source === "npm-registry" || source === "custom-command") return t(`opsUpdate.source.${source}`);
  return t("opsUpdate.source.unknown");
}

function checkReasonLabel(reason) {
  if (!reason) return t("opsUpdate.check.unsupported");
  if (reason === "unsupported" || reason === "installable_missing" || reason === "checked_at_missing" || reason === "stale" || reason === "version_unparsed") {
    return t(`opsUpdate.check.${reason}`);
  }
  return String(reason);
}

function hasPendingClue() {
  return Boolean(runtime.clue || runtime.updateId || runtime.postAttempted);
}
function hasActiveTask() {
  return Boolean(runtime.task && !runtime.task.terminal && runtime.task.phase);
}

function blockedReason() {
  if (runtime.offline || !isOnline()) return t("opsUpdate.reason.offline");
  const statusErr = runtime.errors.status;
  if (statusErr?.status === 403) return t("opsUpdate.reason.needsAuth");
  if (statusErr?.status === 404) return t("opsUpdate.reason.needUpgrade");
  const s = runtime.summary;
  if (!s) return t("opsUpdate.reason.unavailable");
  if (!s.canOperate) return t("opsUpdate.reason.readonly");
  if (!s.canUpdate) return s.disabledReason ? t("opsUpdate.reason.disabled", { reason: s.disabledReason }) : t("opsUpdate.reason.disabledNoReason");
  if (s.state === "check_failed") return t("opsUpdate.state.check_failed", { reason: checkReasonLabel(s.checkReason) });
  if (s.state === "unverified") return t("opsUpdate.state.unverified", { reason: checkReasonLabel(s.checkReason) });
  if (s.state === "unsupported") return t("opsUpdate.reason.needUpgrade");
  if (!s.submitAllowed) {
    if (s.state === "up_to_date") return t("opsUpdate.state.up_to_date");
    if (s.state === "ahead") return t("opsUpdate.state.ahead");
    return t("opsUpdate.reason.unavailable");
  }
  if (!runtime.identity?.ok || !currentSessionId()) return t("opsUpdate.reason.identityMissing");
  if (hasPendingClue()) {
    if (isUnconfirmedReason(runtime.unconfirmedReason)) return t("opsUpdate.reason.unconfirmed");
    if (runtime.confirming) return t("opsUpdate.confirmingHint");
    return t("opsUpdate.phase.installed");
  }
  if (hasActiveTask()) return t("opsUpdate.phase.switching");
  return "";
}

function renderVersions() {
  const box = $("ops-update-versions");
  if (!box) return;
  box.textContent = "";
  const s = runtime.summary;
  if (!s) { line(box, t("opsUpdate.state.unsupported")); return; }
  const targetText = s.installable?.version ?? "?";
  line(box, t("opsUpdate.versionsLine", { running: s.running ?? "?", installed: s.installed ?? "?", target: targetText }));
  if (s.installable?.version) {
    line(box, t("opsUpdate.installableLine", {
      target: s.installable.version,
      source: sourceLabel(s.installable.source),
      checkedAt: s.installable.checkedAt ?? "?",
    }));
  } else {
    line(box, t("opsUpdate.installableMissing"));
  }
  if (s.installable?.errorCode) line(box, t("opsUpdate.state.check_failed", { reason: s.installable.errorCode }));
}

function renderStateAndReason() {
  const stateEl = $("ops-update-state");
  const reasonEl = $("ops-update-reason");
  const s = runtime.summary;
  if (stateEl) {
    stateEl.textContent = "";
    if (!s) stateEl.textContent = t("opsUpdate.state.unsupported");
    else if (s.state === "available") stateEl.textContent = t("opsUpdate.state.available", { target: s.targetVersion ?? s.installable?.version ?? "?" });
    else if (s.state === "up_to_date") stateEl.textContent = t("opsUpdate.state.up_to_date");
    else if (s.state === "ahead") stateEl.textContent = t("opsUpdate.state.ahead");
    else if (s.state === "pending_switch") stateEl.textContent = t("opsUpdate.state.pending_switch", { target: s.targetVersion ?? "?", running: s.running ?? "?" });
    else if (s.state === "check_failed") stateEl.textContent = t("opsUpdate.state.check_failed", { reason: checkReasonLabel(s.checkReason) });
    else if (s.state === "unverified") stateEl.textContent = t("opsUpdate.state.unverified", { reason: checkReasonLabel(s.checkReason) });
    else stateEl.textContent = t("opsUpdate.state.unsupported");
  }
  if (reasonEl) {
    const blocked = blockedReason();
    const extra = isUnconfirmedReason(runtime.unconfirmedReason) ? t("opsUpdate.reason.unconfirmed") : "";
    const msg = runtime.lastError && runtime.lastError.status
      ? `${tError(runtime.lastError)}${blocked ? ` · ${blocked}` : ""}`
      : (hasPendingClue() ? extra || blocked : blocked);
    reasonEl.textContent = msg;
    reasonEl.hidden = !msg;
  }
}

function renderImpact() {
  const box = $("ops-update-impact");
  if (!box) return;
  box.textContent = "";
  const s = runtime.summary;
  if (!s || !s.liveSessions) { line(box, t("opsUpdate.impactUnavailable")); return; }
  const c = s.counts ?? {};
  line(box, t("opsUpdate.impact", { live: c.live ?? s.liveSessions.length ?? 0, working: c.working ?? 0, parked: c.parked ?? 0 }));
  if (!s.liveSessions.length) { line(box, t("opsUpdate.impactNone")); return; }
  for (const row of s.liveSessions) {
    const title = row.title || row.name || row.id || "?";
    line(box, t("ops.sessionRow", { title, state: sessionStateLabel(row), cwd: row.cwd ?? "-" }), "hint small ops-session-row");
  }
}

function renderProgress() {
  const box = $("ops-update-progress");
  if (!box) return;
  box.textContent = "";
  if (runtime.verified) {
    const target = runtime.task?.versions?.target ?? runtime.targetVersion ?? "?";
    const web = runtime.task?.versions?.webAssetsVersion ?? runtime.health?.webAssetsVersion ?? "?";
    line(box, t("opsUpdate.success", { target, web }));
    return;
  }
  if (runtime.verifying) { line(box, t("opsUpdate.verifyPending")); return; }
  if (runtime.verifyReasons?.length) {
    line(box, t("opsUpdate.verifyFailed", { reasons: runtime.verifyReasons.join(", ") }));
  }
  if (isUnconfirmedReason(runtime.unconfirmedReason)) {
    line(box, t("opsUpdate.reason.unconfirmed"));
  }
  const task = runtime.task;
  if (task) {
    const phaseText = task.phase ? t(updatePhaseTextKey(task.phase)) : t("opsUpdate.phase.unknown");
    line(box, t("opsUpdate.taskLine", {
      id: task.id ?? runtime.updateId ?? "?",
      phase: phaseText,
      terminal: task.terminal ? t("opsUpdate.terminalYes") : t("opsUpdate.terminalNo"),
    }));
    if (task.versions) {
      line(box, t("opsUpdate.versionsTask", {
        target: task.versions.target ?? "?",
        installed: task.versions.installed ?? "?",
        running: task.versions.running ?? "?",
        web: task.versions.webAssetsVersion ?? "?",
      }));
    }
    if (task.rollback?.attempted || task.rollback?.restoredVersion || task.rollback?.reasonCode) {
      line(box, t("opsUpdate.rollbackLine", {
        attempted: task.rollback?.attempted ? t("opsUpdate.terminalYes") : t("opsUpdate.terminalNo"),
        restored: task.rollback?.restoredVersion ?? "-",
        reason: task.rollback?.reasonCode ?? "-",
      }));
    }
    if (task.errorCode) {
      const key = updateErrorTextKey(task.errorCode);
      line(box, key ? t(key) : String(task.errorCode));
    }
  } else if (!isUnconfirmedReason(runtime.unconfirmedReason) && !runtime.verifyReasons?.length) {
    if (runtime.verifying) { /* already rendered */ }
    else if (runtime.clue && !runtime.updateId) line(box, t("opsUpdate.reason.unconfirmed"));
    else if (!runtime.lastError && !hasPendingClue()) line(box, t("opsUpdate.noTask"));
  }
}

function renderButtons() {
  const start = $("btn-ops-update-start");
  const confirm = $("ops-update-confirm");
  const confirmBtn = $("btn-ops-update-confirm");
  const s = runtime.summary;
  const target = s?.targetVersion ?? s?.installable?.version ?? null;
  if (start) {
    start.hidden = !target;
    if (target) start.textContent = t("opsUpdate.start", { target });
    start.disabled = Boolean(blockedReason()) || runtime.confirming || runtime.submitting || !s?.submitAllowed;
    start.setAttribute("aria-disabled", start.disabled ? "true" : "false");
  }
  if (confirm) confirm.hidden = !runtime.confirming;
  if (confirm) {
    const tEl = $("ops-update-confirm-title");
    const bEl = $("ops-update-confirm-body");
    const targetNow = runtime.targetVersion ?? target ?? "?";
    if (tEl) tEl.textContent = t("opsUpdate.confirmTitle", { target: targetNow });
    if (bEl) bEl.textContent = t("opsUpdate.confirmBody", { target: targetNow });
  }
  if (confirmBtn) confirmBtn.disabled = runtime.submitting || runtime.postAttempted;
}

function render() {
  if (typeof document === "undefined" || typeof document.getElementById !== "function") return;
  if (!$("ops-update-section")) return;
  renderVersions();
  renderStateAndReason();
  renderImpact();
  renderProgress();
  renderButtons();
}

async function fetchIdentity() {
  const res = await safe(api(endpointPath("web-session")));
  runtime.errors.identity = res.error;
  if (res.ok) {
    const session = res.value;
    runtime.identity = {
      ok: session?.ok === true,
      sessionId: typeof session?.sessionId === "string" && session.sessionId ? session.sessionId : null,
    };
  } else {
    runtime.identity = { ok: false, sessionId: null };
  }
  return runtime.identity;
}

async function fetchBundle() {
  const [u, h, s, id] = await Promise.all([
    safe(api(endpointPath("update-check"))),
    safe(api(endpointPath("health"))),
    safe(api(endpointPath("admin-status"))),
    safe(api(endpointPath("web-session"))),
  ]);
  runtime.errors = { update: u.error, health: h.error, status: s.error, identity: id.error };
  runtime.update = u.ok ? u.value : null;
  runtime.health = h.ok ? h.value : null;
  runtime.status = s.ok ? s.value : null;
  if (id.ok) {
    runtime.identity = {
      ok: id.value?.ok === true,
      sessionId: typeof id.value?.sessionId === "string" && id.value.sessionId ? id.value.sessionId : null,
    };
  } else runtime.identity = { ok: false, sessionId: null };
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
    runtime.clue = lookup.clue;
    runtime.clueSessionId = sid || runtime.clueSessionId;
    runtime.updateId = lookup.clue.updateId ?? null;
    runtime.targetVersion = lookup.clue.targetVersion;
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
  stopTimers();
  runtime.offline = runtime.offline === true;
  await fetchBundle();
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
  const origin = originOf();
  const store = readPendingStore();
  let hostClues = listHostClues(store, origin);
  if (runtime.clue && runtime.clueSessionId && !hostClues.some((c) => c.clientRequestId === runtime.clue.clientRequestId)) {
    hostClues = [...hostClues, { ...runtime.clue, sessionId: runtime.clueSessionId }];
  }
  if (!hostClues.length) return { action: "none", reason: "no_clue" };
  await safe(loadCsrf());
  await fetchIdentity();
  const sid = currentSessionId();
  const currentClue = getPendingClue(store, origin, sid) || (runtime.clue && runtime.clueSessionId === sid ? runtime.clue : null);
  const statusRes = await safe(api(endpointPath("admin-status")));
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
  stopPollTimer();
  const res = await safe(api(endpointPath("admin-update-state", { id })));
  if (runtime.updateId !== id) return null;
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
  runtime.task = view;
  runtime.lastError = null;
  runtime.verifyReasons = [];
  if (!view || !view.phase) {
    runtime.unconfirmedReason = "unknown_phase";
    render();
    return view;
  }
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
  stopTimers();
  runtime.verifying = true;
  runtime.verified = false;
  runtime.verifyReasons = [];
  render();
  const target = runtime.targetVersion || runtime.clue?.targetVersion || task?.versions?.target || null;
  const [healthRes, sessionRes] = await Promise.all([
    safe(api(endpointPath("health"))),
    safe(api(endpointPath("web-session"))),
  ]);
  let sessionPreserved = true;
  if (state.sessionId) {
    const detail = await safe(api(endpointPath("session-detail", { id: state.sessionId })));
    const got = detail.ok ? (detail.value?.index?.id ?? detail.value?.session?.id ?? detail.value?.session?.sessionId ?? null) : null;
    sessionPreserved = detail.ok && got === state.sessionId;
  }
  const health = healthRes.ok ? healthRes.value : null;
  const session = sessionRes.ok ? sessionRes.value : null;
  const verdict = verifyUpdateSuccess(task, { targetVersion: target, health, session, sessionPreserved });
  runtime.verifying = false;
  if (verdict.ok) {
    runtime.verified = true;
    runtime.verifyReasons = [];
    runtime.health = health;
    runtime.summary = updateSummaryView({ update: runtime.update, health, status: runtime.status });
    clearCurrentClue();
    runtime.updateId = null;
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
  if (blockedReason()) { render(); return; }
  const s = runtime.summary;
  if (!s || !s.submitAllowed || !s.targetVersion) return;
  if (runtime.confirming || runtime.submitting || hasPendingClue() || hasActiveTask()) return;
  if (!runtime.identity?.ok || !currentSessionId()) { render(); return; }
  runtime.clientRequestId = newClientRequestId();
  runtime.targetVersion = s.targetVersion;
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
  runtime.clientRequestId = null;
  render();
}

async function reconcileAfterSubmit(clue, sid) {
  const statusRes = await safe(api(endpointPath("admin-status")));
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
  if (!runtime.confirming || runtime.submitting || runtime.postAttempted) return;
  const targetVersion = runtime.targetVersion || runtime.summary?.targetVersion;
  const clientRequestId = runtime.clientRequestId;
  const sid = currentSessionId();
  if (!targetVersion || !clientRequestId || !runtime.identity?.ok || !sid) {
    runtime.lastError = { status: 403, code: "identity_missing", message: "identity missing" };
    render();
    return;
  }
  runtime.submitting = true;
  runtime.postAttempted = true;
  runtime.lastError = null;
  runtime.unconfirmedReason = null;
  runtime.verifyReasons = [];
  runtime.verified = false;
  const clue = { clientRequestId, targetVersion, updateId: null, at: Date.now() };
  runtime.clue = clue;
  runtime.clueSessionId = sid;
  saveClue(sid, clue);
  render();
  const res = await safe(api(endpointPath("admin-update"), {
    method: "POST",
    body: { confirm: "update", restart: true, targetVersion, clientRequestId },
  }));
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
  if (hasPendingClue()) await resumeUpdateCenter();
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
  stopTimers();
  runtime.identity = null;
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
  runtime.submitting = false;
  runtime.postAttempted = false;
  runtime.unconfirmedReason = null;
  runtime.lastError = null;
  if (clearAllStorage) {
    try { if (typeof localStorage !== "undefined") localStorage.removeItem(UPDATE_PENDING_STORAGE_KEY); } catch { /* ignore */ }
  }
  render();
}
