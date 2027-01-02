// 运维更新面板的只读视图层（HU-3 Web）：渲染版本/状态/影响/进度/按钮；只走 textContent，不写网络。
import { $ } from "./state.js";
import { t, tError } from "./i18n.js";
import { updatePhaseTextKey, updateErrorTextKey } from "./update-model.js";

let rt = null;
const UNCONFIRMED_REASONS = new Set(["unconfirmed", "missing_id", "last_mismatch", "needs_auth", "unknown_update", "unknown_phase", "unreachable", "ambiguous_match", "id_mismatch"]);
const isUnconfirmedReason = (reason) => Boolean(reason && UNCONFIRMED_REASONS.has(reason));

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
  if (reason === "unsupported" || reason === "source_unknown" || reason === "installable_missing" || reason === "checked_at_missing" || reason === "stale" || reason === "version_unparsed") {
    return t(`opsUpdate.check.${reason}`);
  }
  return String(reason);
}

export function hasPendingClue(runtime = rt) {
  return Boolean(runtime.clue || runtime.updateId || runtime.postAttempted);
}
export function hasActiveTask(runtime = rt) {
  return Boolean(runtime.task && !runtime.task.terminal && runtime.task.phase);
}

export function blockedReason(runtime = rt) {
  if (runtime.offline) return t("opsUpdate.reason.offline");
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
  if (!runtime.identity?.ok || !(typeof runtime.identity.sessionId === "string" && runtime.identity.sessionId)) return t("opsUpdate.reason.identityMissing");
  if (hasPendingClue(runtime)) {
    if (isUnconfirmedReason(runtime.unconfirmedReason)) return t("opsUpdate.reason.unconfirmed");
    if (runtime.confirming) return t("opsUpdate.confirmingHint");
    return t("opsUpdate.phase.installed");
  }
  if (hasActiveTask(runtime)) return t("opsUpdate.phase.switching");
  return "";
}

function renderVersions() {
  const box = $("ops-update-versions");
  if (!box) return;
  box.textContent = "";
  const s = rt.summary;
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
  const s = rt.summary;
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
    const blocked = blockedReason(rt);
    const extra = isUnconfirmedReason(rt.unconfirmedReason) ? t("opsUpdate.reason.unconfirmed") : "";
    const msg = rt.lastError && rt.lastError.status
      ? `${tError(rt.lastError)}${blocked ? ` · ${blocked}` : ""}`
      : (hasPendingClue(rt) ? extra || blocked : blocked);
    reasonEl.textContent = msg;
    reasonEl.hidden = !msg;
  }
}

function renderImpact() {
  const box = $("ops-update-impact");
  if (!box) return;
  box.textContent = "";
  const s = rt.summary;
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
  if (rt.verified) {
    const target = rt.task?.versions?.target ?? rt.targetVersion ?? "?";
    const web = rt.task?.versions?.webAssetsVersion ?? rt.health?.webAssetsVersion ?? "?";
    line(box, t("opsUpdate.success", { target, web }));
    return;
  }
  if (rt.verifying) { line(box, t("opsUpdate.verifyPending")); return; }
  if (rt.verifyReasons?.length) {
    line(box, t("opsUpdate.verifyFailed", { reasons: rt.verifyReasons.join(", ") }));
  }
  if (isUnconfirmedReason(rt.unconfirmedReason)) {
    line(box, t("opsUpdate.reason.unconfirmed"));
  }
  const task = rt.task;
  if (task) {
    const phaseText = task.phase ? t(updatePhaseTextKey(task.phase)) : t("opsUpdate.phase.unknown");
    line(box, t("opsUpdate.taskLine", {
      id: task.id ?? rt.updateId ?? "?",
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
  } else if (!isUnconfirmedReason(rt.unconfirmedReason) && !rt.verifyReasons?.length) {
    if (rt.verifying) { /* already rendered */ }
    else if (rt.clue && !rt.updateId) line(box, t("opsUpdate.reason.unconfirmed"));
    else if (!rt.lastError && !hasPendingClue(rt)) line(box, t("opsUpdate.noTask"));
  }
}

function renderButtons() {
  const start = $("btn-ops-update-start");
  const confirm = $("ops-update-confirm");
  const confirmBtn = $("btn-ops-update-confirm");
  const s = rt.summary;
  const target = s?.targetVersion ?? s?.installable?.version ?? null;
  if (start) {
    start.hidden = !target;
    if (target) start.textContent = t("opsUpdate.start", { target });
    start.disabled = Boolean(blockedReason(rt)) || rt.confirming || rt.submitting || !s?.submitAllowed;
    start.setAttribute("aria-disabled", start.disabled ? "true" : "false");
  }
  if (confirm) confirm.hidden = !rt.confirming;
  if (confirm) {
    const tEl = $("ops-update-confirm-title");
    const bEl = $("ops-update-confirm-body");
    const targetNow = rt.targetVersion ?? target ?? "?";
    if (tEl) tEl.textContent = t("opsUpdate.confirmTitle", { target: targetNow });
    if (bEl) bEl.textContent = t("opsUpdate.confirmBody", { target: targetNow });
  }
  if (confirmBtn) confirmBtn.disabled = rt.submitting || rt.postAttempted;
}

export function renderUpdatePanel(runtime) {
  rt = runtime;
  if (typeof document === "undefined" || typeof document.getElementById !== "function") return;
  if (!$("ops-update-section")) return;
  renderVersions();
  renderStateAndReason();
  renderImpact();
  renderProgress();
  renderButtons();
}
