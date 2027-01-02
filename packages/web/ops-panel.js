// 服务器与运维（只读面板，session-ops-panel-r1 Phase 1，DESIGN §3.1/§3.6）。
// 入口：设置弹层里的「打开服务器与运维」；数据来自 health、settings GET 与两个 admin 只读端点
// （admin-status / admin-diagnostics；Q6：admin 面默认对 cookie 403，主机侧开关/授权后才可读）。
// 只读、零写操作；所有渲染走 textContent（不做 innerHTML 拼接服务端字符串），且绝不展示主令牌。

import { $ } from "./state.js";
import { api } from "./net.js";
import { endpointPath } from "./protocol-path.js";
import { t, tError } from "./i18n.js";
import { formatUptime, liveLivenessOf } from "./model.js";
import { closeModal, openModal, registerModalCloser } from "./modal-focus.js";
import { loadUpdateCenter } from "./update-panel.js";

// Q7/P1-2 UI 降级：探测当前网页会话是否具备 operator 写能力（结果只用于置灰/引导，服务端仍每次强制 operator 门）。
// 探针 = GET /v1/admin/diagnostics：operator → 200 且 operator:true；未授权/只读 cookie → 403；
// 旧 hub（无该端点）非 403 → 记未知（不误置灰旧服务端）。
let opsOperatorKnown = null;
export function opsIsOperatorKnown() {
  return opsOperatorKnown;
}
export function markOpsOperatorDenied() {
  opsOperatorKnown = false;
}
export async function probeOpsOperator() {
  try {
    const diag = await api(endpointPath("admin-diagnostics"));
    opsOperatorKnown = diag?.operator === true;
  } catch (err) {
    opsOperatorKnown = err?.status === 403 ? false : null;
  }
  return opsOperatorKnown;
}

// 入口：设置弹层里的「打开服务器与运维」；数据来自 health、settings GET 与两个 admin 只读端点
// （admin-status / admin-diagnostics；Q6：admin 面默认对 cookie 403，主机侧开关/授权后才可读）。只读、零写操作；
// 所有渲染走 textContent（不做 innerHTML 拼接服务端字符串），且绝不展示主令牌。

function setOpsDegrade(message) {
  const el = $("ops-degrade");
  if (!el) return;
  el.textContent = message ?? "";
  el.hidden = !message;
}

/** 会话状态徽标文案：优先权威 SessionView 字段（presence/work/parked），旧服务端缺字段回退 liveness。 */
function opsSessionStateLabel(row) {
  if (row?.work === "working") return t("ops.stateActive");
  if (row?.presence === "external") return t("ops.stateExternal");
  if (row?.presence === "attached") return t("ops.stateAttached");
  if (row?.parked === true) return t("ops.stateParked");
  if (row?.presence === "closed") return t("ops.stateClosed");
  const legacy = row?.liveness ?? liveLivenessOf({ ...row, live: true });
  if (legacy === "active") return t("ops.stateActive");
  if (legacy === "parked") return t("ops.stateParked");
  return t("ops.stateInactive");
}

function opsLine(container, text, className = "") {
  const div = document.createElement("div");
  if (className) div.className = className;
  div.textContent = text;
  container.append(div);
}

function renderOpsOverview(health, status, settingsView) {
  const box = $("ops-overview");
  if (!box) return;
  box.textContent = "";
  const lines = [];
  if (health && typeof health === "object") {
    const uptime = formatUptime(health.startedAt) || "-";
    const listen = health.listen && typeof health.listen === "object" ? health.listen : {};
    lines.push(
      t("ops.overviewLine", {
        version: health.version ?? status?.service?.version ?? "?",
        uptime,
        host: listen.host ?? "?",
        port: listen.port ?? "?",
        live: health.liveSessions ?? "-",
        limit: settingsView?.effective?.value ?? health.liveLimit?.value ?? "-",
      }),
    );
  }
  if (status?.service && typeof status.service === "object") {
    const svc = status.service;
    lines.push(
      t("ops.overviewExtra", {
        mode: svc.mode ?? "-",
        installed: svc.installedVersion ?? "-",
        skew: svc.versionSkew === true ? "true" : "false",
        canUpdate: status.canUpdate === true ? "true" : "false",
      }),
    );
    if (svc.modeReason) lines.push(t("ops.modeReason", { reason: svc.modeReason }));
  }
  if (!lines.length) lines.push(t("ops.overviewEmpty"));
  for (const line of lines) opsLine(box, line, "hint small");
}

function renderOpsCounts(status) {
  const el = $("ops-counts");
  if (!el) return;
  const c = status?.counts;
  if (!c || typeof c !== "object") {
    el.textContent = t("ops.countsUnavailable");
    return;
  }
  el.textContent = t("ops.countsLine", {
    live: c.live ?? 0,
    working: c.working ?? 0,
    parked: c.parked ?? 0,
    inactive: c.inactive ?? 0,
    revivable: c.revivable ?? 0,
  });
}

function renderOpsSessions(status) {
  const list = $("ops-sessions-list");
  if (!list) return;
  list.textContent = "";
  const rows = Array.isArray(status?.liveSessions) ? status.liveSessions : [];
  if (!rows.length) {
    opsLine(list, t("ops.sessionsEmpty"), "hint small");
    return;
  }
  for (const row of rows) {
    const item = document.createElement("div");
    item.className = "ops-session-row";
    const title = row.title || row.name || row.id || "?";
    opsLine(item, t("ops.sessionRow", { title, state: opsSessionStateLabel(row), cwd: row.cwd ?? "-" }));
    const reason = row.revivableReason ?? row.resumeSkipReason ?? null;
    if (reason) opsLine(item, t("ops.sessionSkip", { reason }), "hint small");
    list.append(item);
  }
}

function renderOpsDiagnostics(diag) {
  const body = $("ops-diagnostics-body");
  if (!body) return;
  body.textContent = "";
  if (!diag || typeof diag !== "object") {
    opsLine(body, t("ops.diagEmpty"), "hint small");
    return;
  }
  opsLine(body, t("ops.diagDoctor"), "ops-sub");
  if (!diag.doctor) {
    opsLine(body, t("ops.diagDoctorNone"), "hint small");
  } else {
    const d = diag.doctor;
    opsLine(
      body,
      t("ops.doctorLine", {
        pi: d.pi?.ok === true ? "ok" : (d.pi?.error ?? "-"),
        models: d.models?.ok === true ? String(d.models.count ?? 0) : (d.models?.error ?? "-"),
        sessions: d.sessionsDir?.ok === true ? String(d.sessionsDir.sessions ?? 0) : (d.sessionsDir?.error ?? "-"),
      }),
      "hint small",
    );
  }
  opsLine(body, t("ops.diagConfig"), "ops-sub");
  const cfg = Array.isArray(diag.config) ? diag.config : [];
  if (!cfg.length) opsLine(body, t("ops.overviewEmpty"), "hint small");
  for (const row of cfg) {
    const value = typeof row.value === "string" ? row.value : JSON.stringify(row.value);
    opsLine(body, `${row.key} = ${value} (${row.source}${row.file ? ` · ${row.file}` : ""})`, "hint small");
  }
  if (diag.paths && typeof diag.paths === "object") {
    opsLine(body, t("ops.diagPaths"), "ops-sub");
    for (const [key, value] of Object.entries(diag.paths)) opsLine(body, `${key}: ${value}`, "hint small");
  }
  opsLine(body, t("ops.diagLogTail"), "ops-sub");
  if (diag.logTail && typeof diag.logTail.text === "string") {
    if (diag.logTail.text) {
      const pre = document.createElement("pre");
      pre.className = "ops-log-tail";
      pre.textContent = diag.logTail.text;
      body.append(pre);
    } else {
      opsLine(body, t("ops.diagLogEmpty"), "hint small");
    }
  } else if (diag.redacted === true) {
    opsLine(body, t("ops.diagRedacted"), "hint small");
  } else {
    opsLine(body, t("ops.diagLogEmpty"), "hint small");
  }
  opsLine(body, t("ops.diagSystemd"), "ops-sub");
  opsLine(body, diag.systemd ? JSON.stringify(diag.systemd) : "-", "hint small");
  opsLine(body, t("ops.diagAutoStatus"), "ops-sub");
  opsLine(body, diag.autoStatus ? JSON.stringify(diag.autoStatus) : "-", "hint small");
  opsLine(body, t("ops.diagUnknownEvents"), "ops-sub");
  opsLine(body, diag.unknownEvents ? JSON.stringify(diag.unknownEvents) : "-", "hint small");
}

/** 读取只读运维面板数据（降级：403 授权提示 / 404 旧服务端提示 / 其余 loadFailed；不崩）。 */
export async function loadOpsPanel() {
  setOpsDegrade("");
  const results = await Promise.allSettled([
    api(endpointPath("health")),
    api(endpointPath("settings-get")),
    api(endpointPath("admin-status")),
    api(endpointPath("admin-diagnostics")),
  ]);
  const [healthRes, settingsRes, statusRes, diagRes] = results;
  const health = healthRes.status === "fulfilled" ? healthRes.value : null;
  const settingsView = settingsRes.status === "fulfilled" ? settingsRes.value : null;
  const status = statusRes.status === "fulfilled" ? statusRes.value : null;
  const diag = diagRes.status === "fulfilled" ? diagRes.value : null;
  const notes = [];
  for (const res of results) {
    if (res.status !== "rejected") continue;
    const err = res.reason ?? {};
    if (err.status === 403 && (err.code === "admin_requires_token" || err.code === "operator_required")) notes.push("auth");
    else if (err.status === 404) notes.push("upgrade");
    else notes.push(`failed:${tError(err)}`);
  }
  const failed = notes.find((n) => n.startsWith("failed:"));
  if (notes.includes("auth")) setOpsDegrade(t("ops.needAuth"));
  else if (notes.includes("upgrade")) setOpsDegrade(t("ops.needUpgrade"));
  else if (failed) setOpsDegrade(t("ops.loadFailed", { message: failed.slice("failed:".length) }));
  renderOpsOverview(health, status, settingsView);
  renderOpsCounts(status);
  renderOpsSessions(status);
  renderOpsDiagnostics(diag);
  loadUpdateCenter().catch(() => {});
}

export async function openOpsPanel() {
  openModal("ops-panel");
  await loadOpsPanel();
}

export function closeOpsPanel() {
  closeModal("ops-panel");
}

registerModalCloser("ops-panel", closeOpsPanel);

/** 设置面 / 存活上限 / 子代理面板 / 更新横幅 / 首次运行 / 用量弹层关闭（由 app.js#wire 调用）。 */
