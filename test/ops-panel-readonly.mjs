#!/usr/bin/env node
/**
 * 只读运维面板路径与权限边界端到端（session-ops-panel-r1 Phase 1 验收判据 ③ ④）。
 *
 * 判据：
 *   - 只读面板依赖的三条只读路径：`/v1/health` + `GET /v1/settings`（cookie 可读）、`GET /v1/admin/status|diagnostics`
 *     （Q6：非 operator cookie 默认 403，主机侧只读开关开启后 200；写仍 403 `operator_required`）；
 *   - R1（user-todo-20261222）：本机回环直连的普通 login cookie 默认 operator（diagnostics operator:true + 写端点 200）；
 *     带代理头（`x-forwarded-for`）模拟远端仍是 viewer（写 403 `operator_required`）；OTP 配对 operator 保持；
 *   - P2-1（复核修复）：回环默认 operator 不得绕过 `ops-auth.json` 的 `revokedAt`——已撤销 clientKey 即使
 *     本机回环也返回 false（写 403 `operator_required`、读 `/v1/admin/status` 403）；无记录的本地 cookie 仍默认 operator；
 *   - web 面板资产：入口/只读列表/诊断折叠区锚点在 index.html + panels.js，双端 i18n 键齐，渲染只用 textContent
 *     （不用 innerHTML 拼接服务端字符串）、不接触主令牌；旧服务端 404 / 未授权 403 有降级文案；
 *   - 阴控（变异 src 副本后必红）：放宽 operator 门（requireOperator 空实现）⇒ viewer cookie 写不再 403；
 *     放宽 admin 只读门（requireAdminRead 恒 true）⇒ 默认 viewer cookie 读 `/v1/admin/status` 不再 403；
 *     去掉本机回环默认 operator ⇒ 本机 cookie 写不再 200；去掉 `revokedAt` 优先判定 ⇒ 已撤销的本机 cookie 又变 operator。
 *
 * 用法：node test/ops-panel-readonly.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, "..", "src");
const HUB_ROOT = path.resolve(HERE, "..");
const WEB_ROOT = path.resolve(HUB_ROOT, "packages", "web");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-ops-panel-"));
process.env.PI_HUB_CONFIG_DIR = tmp;
process.env.PI_HUB_PI_BIN = "/nonexistent/pi-missing";
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_ALLOW_SELF_UPDATE;

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const { createHubServer } = await import("../src/server.mjs");
const { isOpsOperator, opsClientKeyOfCookie } = await import("../src/ops-auth.mjs");

/** 启动实例 + 主令牌换 cookie；返回 call / cookie / csrf 工具。 */
async function bootHub(create = createHubServer) {
  const hub = create({ fetchJson: async () => ({ tag_name: "v0.0.0" }), admin: { env: { PI_HUB_ALLOW_SELF_UPDATE: "0" }, exit: () => {}, spawnImpl: () => ({ on() {}, unref() {} }) } });
  const address = await hub.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${address.port}`;
  const login = await fetch(base + "/v1/web/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: hub.token }) });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
  const call = async (method, apiPath, { headers = { cookie }, body } = {}) => {
    const res = await fetch(base + apiPath, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const csrfRes = await call("GET", "/v1/web/csrf");
  const cookieHeaders = { cookie, "x-pi-csrf": csrfRes.body?.csrf ?? "", "content-type": "application/json" };
  return { hub, base, cookie, cookieHeaders, call };
}

/** 模拟非本机（反代/公网）来源：回环对端 + 任一代理头 ⇒ isLocalRequest=false。 */
const REMOTE_HEADERS = { "x-forwarded-for": "203.0.113.7" };
const withRemote = (headers = {}) => ({ ...headers, ...REMOTE_HEADERS });

const opsFile = path.join(tmp, "ops-auth.json");
const writeOps = (doc) => fs.writeFileSync(opsFile, JSON.stringify(doc));
const rmOps = () => { try { fs.unlinkSync(opsFile); } catch {} };

try {
  rmOps();
  // ---------- 1) HTTP：只读面板路径 + Q6 权限 + R1 本机回环默认 operator ----------
  const { hub, cookie, cookieHeaders, call } = await bootHub();
  try {
    const health = await call("GET", "/v1/health");
    const settings = await call("GET", "/v1/settings");
    check(
      "只读降级基线：cookie 可读 /v1/health 与 GET /v1/settings（旧服务端/未授权时面板概览仍可用）",
      health.status === 200 && typeof health.body?.version === "string" && health.body?.ok === true && settings.status === 200 && typeof settings.body?.effective?.value === "number",
      `${health.status}/${settings.status}`,
    );
    // R1 正控：本机回环直连的普通 login cookie 默认 operator。
    const localDiag = await call("GET", "/v1/admin/diagnostics", { headers: { cookie } });
    const localStatus = await call("GET", "/v1/admin/status", { headers: { cookie } });
    const localWrite = await call("POST", "/v1/settings", { headers: cookieHeaders, body: { maxLive: 2 } });
    check(
      "R1 正控：本机回环 login cookie 默认 operator（diagnostics operator:true + status canOperate:true + POST /v1/settings 200）",
      localDiag.status === 200 && localDiag.body?.operator === true && localStatus.status === 200 && localStatus.body?.canOperate === true && localWrite.status === 200 && localWrite.body?.effective?.value === 2,
      `diag=${localDiag.status}/${localDiag.body?.operator} status=${localStatus.status}/${localStatus.body?.canOperate} write=${localWrite.status}`,
    );
    await call("POST", "/v1/settings", { headers: cookieHeaders, body: { maxLive: null } });
    // R1 负控：带代理头模拟远端来源 ⇒ 同一普通 login cookie 仍是只读 viewer。
    const denied = await call("GET", "/v1/admin/status", { headers: withRemote({ cookie }) });
    const deniedDiag = await call("GET", "/v1/admin/diagnostics", { headers: withRemote({ cookie }) });
    check(
      "R1 负控（代理头）：远端 viewer cookie 读 /v1/admin/status 与 /v1/admin/diagnostics ⇒ 403 admin_requires_token",
      denied.status === 403 && denied.body?.error?.code === "admin_requires_token" && deniedDiag.status === 403 && deniedDiag.body?.error?.code === "admin_requires_token",
      `${denied.status}/${deniedDiag.status}`,
    );
    const remoteMaxLive = await call("POST", "/v1/settings", { headers: withRemote(cookieHeaders), body: { maxLive: 2 } });
    const remoteDefaults = await call("POST", "/v1/settings/session-defaults", { headers: withRemote(cookieHeaders), body: { defaultModel: null } });
    const noCsrf = await call("POST", "/v1/settings/session-defaults", { headers: { cookie, "content-type": "application/json" }, body: { defaultModel: null } });
    check("新会话默认值：远端 viewer 只读，operator 写仍需 CSRF",
      remoteDefaults.status === 403 && remoteDefaults.body?.error?.code === "operator_required" && noCsrf.body?.error?.code === "csrf");
    const remoteWsInactive = await call("POST", "/v1/workspaces/inactive", { headers: withRemote(cookieHeaders), body: { path: "/tmp/ops-panel-ws", inactive: true } });
    check(
      "R1 负控（代理头）：远端 viewer cookie 写 POST /v1/settings 与 POST /v1/workspaces/inactive ⇒ 403 operator_required",
      remoteMaxLive.status === 403 && remoteMaxLive.body?.error?.code === "operator_required" && remoteWsInactive.status === 403 && remoteWsInactive.body?.error?.code === "operator_required",
      `${remoteMaxLive.status}/${remoteWsInactive.status}`,
    );
    writeOps({ version: 1, readOnlyAdmin: true, clients: {} });
    const opened = await call("GET", "/v1/admin/status", { headers: withRemote({ cookie }) });
    const openedDiag = await call("GET", "/v1/admin/diagnostics", { headers: withRemote({ cookie }) });
    check(
      "Q6 只读开启：非 operator cookie 读 status/diagnostics ⇒ 200（status.canOperate=false；diagnostics.redacted=true）",
      opened.status === 200 && opened.body?.canOperate === false && Array.isArray(opened.body?.liveSessions) && openedDiag.status === 200 && openedDiag.body?.redacted === true && openedDiag.body?.logTail === null && openedDiag.body?.operator === false,
      `${opened.status}/${openedDiag.status}`,
    );
    const updateDenied = await call("POST", "/v1/admin/update", {
      headers: withRemote(cookieHeaders),
      body: { confirm: "update", restart: true, clientRequestId: "viewer-update", targetVersion: "1.0.0" },
    });
    const queryDenied = await call("GET", "/v1/admin/update/viewer-update", { headers: withRemote({ cookie }) });
    check(
      "Q6 开启只读概览不授权 viewer 提交更新或查询详情",
      [updateDenied, queryDenied].every((r) => r.status === 403 && r.body?.error?.code === "operator_required"),
      [updateDenied.status, queryDenied.status].join("/"),
    );
    const writeDenied = await call("POST", "/v1/admin/settings", { headers: withRemote(cookieHeaders), body: { resumeAfterRestart: false } });
    const maxLiveDenied = await call("POST", "/v1/settings", { headers: withRemote(cookieHeaders), body: { maxLive: 2 } });
    check(
      "Q6 只读开启 + Q7：非 operator cookie 写 /v1/admin/settings 与 POST /v1/settings ⇒ 403 operator_required",
      writeDenied.status === 403 && writeDenied.body?.error?.code === "operator_required" && maxLiveDenied.status === 403 && maxLiveDenied.body?.error?.code === "operator_required",
      `${writeDenied.status}/${maxLiveDenied.status}`,
    );
    // 复核 P1-1：工作区不活跃写端点（批量停会话 + 持久偏好）与 Q7 同门；不能绕过。
    const wsInactiveDenied = await call("POST", "/v1/workspaces/inactive", { headers: withRemote(cookieHeaders), body: { path: "/tmp/ops-panel-ws", inactive: true } });
    check(
      "Q7/P1-1：非 operator cookie 写 POST /v1/workspaces/inactive ⇒ 403 operator_required（不得停止会话/写盘）",
      wsInactiveDenied.status === 403 && wsInactiveDenied.body?.error?.code === "operator_required",
      `${wsInactiveDenied.status} ${JSON.stringify(wsInactiveDenied.body)}`,
    );
    // 关闭只读开关 ⇒ 立即回到 403。
    writeOps({ version: 1, readOnlyAdmin: false, clients: {} });
    const closed = await call("GET", "/v1/admin/status", { headers: withRemote({ cookie }) });
    check("Q6 关闭开关后立即回到 403 admin_requires_token（非 operator cookie）", closed.status === 403 && closed.body?.error?.code === "admin_requires_token", `${closed.status}`);
    // P2-1（复核修复）：回环默认 operator 不得绕过 ops-auth.json 的 revokedAt。
    const sessionValue = cookie.split("=").slice(1).join("=");
    const clientKey = opsClientKeyOfCookie(sessionValue);
    check("P2-1 前置：opsClientKeyOfCookie 算出本会话 clientKey", typeof clientKey === "string" && /^[0-9a-f]{64}$/.test(clientKey));
    writeOps({
      version: 1,
      readOnlyAdmin: false,
      clients: { [clientKey]: { authorizedAt: new Date().toISOString(), revokedAt: new Date().toISOString() } },
    });
    const revokedLocalWrite = await call("POST", "/v1/settings", { headers: cookieHeaders, body: { maxLive: 2 } });
    const revokedLocalStatus = await call("GET", "/v1/admin/status", { headers: { cookie } });
    const revokedLocalDiag = await call("GET", "/v1/admin/diagnostics", { headers: { cookie } });
    check(
      "P2-1 负控（本机回环已撤销）：写 POST /v1/settings ⇒ 403 operator_required、读 status/diagnostics ⇒ 403 admin_requires_token",
      revokedLocalWrite.status === 403 && revokedLocalWrite.body?.error?.code === "operator_required" && revokedLocalStatus.status === 403 && revokedLocalStatus.body?.error?.code === "admin_requires_token" && revokedLocalDiag.status === 403 && revokedLocalDiag.body?.error?.code === "admin_requires_token",
      `write=${revokedLocalWrite.status}/${revokedLocalWrite.body?.error?.code} status=${revokedLocalStatus.status}/${revokedLocalStatus.body?.error?.code} diag=${revokedLocalDiag.status}/${revokedLocalDiag.body?.error?.code}`,
    );
    // 纯函数口径：已撤销 clientKey 即使 localRequest=true 也 false；无记录的本地 cookie 仍默认 operator（正控）。
    const revokedIsOp = isOpsOperator({ configDir: tmp, auth: { via: "cookie" }, cookieValue: sessionValue, localRequest: true });
    const unrecordedIsOp = isOpsOperator({ configDir: tmp, auth: { via: "cookie" }, cookieValue: "unrecorded-cookie-value", localRequest: true });
    check(
      "P2-1 纯函数：revokedAt 非空 ⇒ localRequest=true 也 false；无记录的本地 cookie 仍默认 true",
      revokedIsOp === false && unrecordedIsOp === true,
      `revoked=${revokedIsOp} unrecorded=${unrecordedIsOp}`,
    );
    rmOps();
    const text = JSON.stringify({ status: opened.body, diag: openedDiag.body });
    check("只读响应不泄露主令牌（正文不含 hub.token）", !text.includes(hub.token), "token leak check");
  } finally {
    rmOps();
    await hub.close().catch(() => {});
  }

  // ---------- 1b) 配对式授权：主机 OTP 兑换出的 cookie 是 operator（经代理头仍可写）；远端普通 login cookie 仍只读 ----------
  {
    rmOps();
    const h = await bootHub();
    try {
      const created = await fetch(h.base + "/v1/web/otp", {
        method: "POST",
        headers: { authorization: `Bearer ${h.hub.token}`, "content-type": "application/json" },
        body: "{}",
      });
      const code = (await created.json())?.code;
      const redeem = await fetch(h.base + "/v1/web/otp/redeem", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code }),
      });
      const otpCookie = (redeem.headers.get("set-cookie") ?? "").split(";")[0];
      const otpCall = async (method, apiPath, { headers = { cookie: otpCookie }, body } = {}) => {
        const res = await fetch(h.base + apiPath, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: res.status, body: await res.json().catch(() => null) };
      };
      const otpCsrf = (await otpCall("GET", "/v1/web/csrf", { headers: withRemote({ cookie: otpCookie }) }))?.body?.csrf;
      const otpWriteHeaders = withRemote({ cookie: otpCookie, "x-pi-csrf": otpCsrf ?? "", "content-type": "application/json" });
      // 带代理头（非本机来源）也能 operator：证明 ops-auth.json 的配对授权记录独立生效，不只靠本机回环默认。
      const diag = await otpCall("GET", "/v1/admin/diagnostics", { headers: withRemote({ cookie: otpCookie }) });
      const write = await otpCall("POST", "/v1/workspaces/inactive", {
        headers: otpWriteHeaders,
        body: { path: "/tmp/ops-otp-ws", inactive: false },
      });
      check(
        "配对式授权：主机 OTP 兑换的 cookie 是 operator（带代理头仍 diagnostics operator:true + 工作区不活跃端点可写）",
        created.status === 201 && redeem.status === 200 && diag.status === 200 && diag.body?.operator === true && write.status === 200,
        `otp=${created.status} redeem=${redeem.status} diag=${diag.status}/${diag.body?.operator} write=${write.status}`,
      );
      const opsDoc = fs.existsSync(opsFile) ? JSON.parse(fs.readFileSync(opsFile, "utf8")) : null;
      const records = Object.values(opsDoc?.clients ?? {});
      check(
        "配对式授权：ops-auth.json 落 authorizedAt 非空/revokedAt=null 的 clientKey 记录",
        records.length === 1 && typeof records[0]?.authorizedAt === "string" && records[0]?.revokedAt === null,
        JSON.stringify(records),
      );
      // 远端普通 login 换的 cookie（h.cookie + 代理头）仍必须不是 operator（Q7 门不松）
      const loginWrite = await h.call("POST", "/v1/workspaces/inactive", { headers: withRemote(h.cookieHeaders), body: { path: "/tmp/ops-login-ws", inactive: false } });
      check(
        "配对式授权不放宽远端普通 login cookie：未授权 cookie 写仍 403 operator_required",
        loginWrite.status === 403 && loginWrite.body?.error?.code === "operator_required",
        `${loginWrite.status} ${JSON.stringify(loginWrite.body)}`,
      );
    } finally {
      rmOps();
      await h.hub.close().catch(() => {});
    }
  }

  // ---------- 2) web 面板资产（只读、textContent、双端 i18n、降级分支） ----------
  const html = fs.readFileSync(path.join(WEB_ROOT, "index.html"), "utf8");
  const panels = fs.readFileSync(path.join(WEB_ROOT, "panels.js"), "utf8");
  const opsSrc = fs.readFileSync(path.join(WEB_ROOT, "ops-panel.js"), "utf8");
  const zh = fs.readFileSync(path.join(WEB_ROOT, "i18n.zh-CN.js"), "utf8");
  const en = fs.readFileSync(path.join(WEB_ROOT, "i18n.en.js"), "utf8");
  check(
    "index.html：设置弹层入口 #btn-ops-panel + 只读面板 #ops-panel / #ops-sessions-list / #ops-diagnostics（details 折叠）",
    /id="btn-ops-panel"/.test(html) && /id="ops-panel"/.test(html) && /id="ops-sessions-list"/.test(html) && /<details id="ops-diagnostics"/.test(html) && /id="ops-diagnostics-body"/.test(html),
  );
  check(
    "ops-panel.js：运维面板走 endpointPath(admin-status/admin-diagnostics)，并含 403/404 降级分支（不崩、不显示空壳）",
    opsSrc.includes('endpointPath("admin-status")') && opsSrc.includes('endpointPath("admin-diagnostics")') && opsSrc.includes("err.status === 403") && opsSrc.includes("ops.needAuth") && opsSrc.includes("err.status === 404") && opsSrc.includes("ops.needUpgrade"),
  );
  check(
    "panels.js：设置弹层入口接到只读面板（import ops-panel.js + 3 个按钮监听 entry/refresh/close）",
    panels.includes('from "./ops-panel.js"') && panels.includes('$("btn-ops-panel").addEventListener("click"') && panels.includes('$("btn-ops-refresh").addEventListener("click"') && panels.includes('$("btn-ops-close").addEventListener("click"'),
  );
  // 剥掉行注释再扫（注释里写「不做 innerHTML」不是真的用了 innerHTML）。
  const opsCode = opsSrc.split("\n").map((line) => line.replace(/\/\/.*$/, "")).join("\n");
  check(
    "只读面板渲染只用 textContent（无 innerHTML/insertAdjacentHTML 拼接服务端字符串）",
    opsCode.length > 500 && /textContent/.test(opsCode) && !/innerHTML|insertAdjacentHTML|outerHTML/.test(opsCode),
  );
  check(
    "只读面板不碰主令牌/鉴权头（无 token / authorization 读取）",
    !/\btoken\b|authorization/i.test(opsCode),
    (/.*(?:\btoken\b|authorization).*/i.exec(opsCode) ?? [""])[0],
  );
  check(
    "ops-panel.js 概览模块不直接调用写路由（更新入口的请求次数见 web-render UPDATE 场景）",
    !/method:\s*["'](POST|DELETE|PUT|PATCH)["']/.test(opsCode) && !/settings-set|session-inactive|session-delete|admin-restart|admin-update/.test(opsCode),
  );
  // 复核 P1-2：Q7 落地后既有写控件（maxLive / 回收槽位 / 工作区不活跃）在未授权时置灰 + 授权引导。
  const dialogs = fs.readFileSync(path.join(WEB_ROOT, "dialogs.js"), "utf8");
  check(
    "P1-2 设置面：maxLive 表单带授权引导节点（#settings-maxlive-op-hint，非 btn 入口）",
    /id="settings-maxlive-op-hint"/.test(html) && /applyMaxLiveOperatorGate\(\)/.test(panels) && /settings-maxlive-op-hint/.test(panels) && /probeOpsOperator\(\)/.test(panels),
  );
  check(
    "P1-2 能力探测：ops-panel.js 通过 admin-diagnostics 探 operator（operator:true）/ 403 判非 operator；未授权时置灰不误伤旧 hub",
    /probeOpsOperator/.test(opsSrc) && /endpointPath\("admin-diagnostics"\)/.test(opsSrc) && /err\?\.status === 403 \? false : null/.test(opsSrc),
  );
  check(
    "P1-2 回收槽位/工作区不活跃：未授权（opsIsOperatorKnown()===false）时置灰 + 授权提示文案（dialogs/panels）",
    /reclaim\.disabled = true/.test(panels) && /liveMenuReclaimNeedOperator/.test(panels) && /applyGroupInactiveOperatorGate/.test(dialogs) && /markInactiveNeedOperator/.test(dialogs) && /error\.operator_required/.test(dialogs) && /reclaimNeedOperator/.test(dialogs),
  );
  const requiredKeys = ["ops.title", "ops.open", "ops.overview", "ops.counts", "ops.sessions", "ops.diagnostics", "ops.needAuth", "ops.needUpgrade", "ops.diagRedacted", "ops.diagLogTail", "error.operator_required", "settings.operatorRequiredHint", "settings.liveMenuReclaimNeedOperator", "sessionMenu.reclaimNeedOperator", "workspaces.markInactiveNeedOperator"];
  check(
    "i18n zh/en 双表都有 ops.* 与 error.operator_required 键",
    requiredKeys.every((k) => zh.includes(`"${k}"`) && en.includes(`"${k}"`)),
    requiredKeys.filter((k) => !zh.includes(`"${k}"`) || !en.includes(`"${k}"`)).join(","),
  );

  // ---------- 3) 阴控：放宽门禁实现 ⇒ 权限断言必红 ----------
  async function mutateAndProbe(label, mutateSrc, probe, file = "server.mjs") {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-ops-mut-"));
    try {
      fs.cpSync(SRC, path.join(dir, "src"), { recursive: true });
      fs.copyFileSync(path.join(HUB_ROOT, "package.json"), path.join(dir, "package.json"));
      const modules = path.join(HUB_ROOT, "node_modules");
      if (fs.existsSync(modules)) fs.symlinkSync(modules, path.join(dir, "node_modules"), "dir");
      const target = path.join(dir, "src", file);
      const source = fs.readFileSync(target, "utf8");
      const mutated = mutateSrc(source);
      if (mutated === source) throw new Error(`${label}：变异锚点不命中（实现被改了？）`);
      fs.writeFileSync(target, mutated);
      const mod = await import(pathToFileURL(path.join(dir, "src", "server.mjs")).href);
      const out = await probe(mod.createHubServer);
      check(`阴控：${label} ⇒ 权限断言必红`, out.red, out.detail);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  await mutateAndProbe(
    "把 requireOperator 放开（未授权 cookie 可写）",
    (src) => {
      const anchor = '  const requireOperator = (req, auth) => {\n    if (!isOperator(req, auth)) throw new HttpError(403, "operator authorization required", "operator_required");\n  };';
      return src.includes(anchor) ? src.replace(anchor, "  const requireOperator = () => {};") : src;
    },
    async (create) => {
      const h = await bootHub(create);
      try {
        const res = await h.call("POST", "/v1/settings", { headers: withRemote(h.cookieHeaders), body: { maxLive: 3 } });
        const resWs = await h.call("POST", "/v1/workspaces/inactive", { headers: withRemote(h.cookieHeaders), body: { path: "/tmp/ops-mut-ws", inactive: true } });
        const leaked = (r) => r.status !== 403 && r.body?.error?.code !== "operator_required";
        return { red: leaked(res) || leaked(resWs), detail: `远端 viewer cookie POST /v1/settings ⇒ ${res.status}；POST /v1/workspaces/inactive ⇒ ${resWs.status}` };
      } finally {
        await h.hub.close().catch(() => {});
      }
    },
  );

  await mutateAndProbe(
    "把 requireAdminRead 放开（默认 viewer cookie 可读 /v1/admin/status）",
    (src) => {
      const anchor = '  const requireAdminRead = (req, auth) => {\n    if (isOperator(req, auth)) return true;';
      return src.includes(anchor) ? src.replace(anchor, '  const requireAdminRead = (req, auth) => {\n    if (true) return true;\n    if (isOperator(req, auth)) return true;') : src;
    },
    async (create) => {
      const h = await bootHub(create);
      try {
        const res = await h.call("GET", "/v1/admin/status", { headers: { cookie: h.cookie, ...REMOTE_HEADERS } });
        return { red: res.status !== 403 && res.body?.error?.code !== "admin_requires_token", detail: `远端 viewer cookie GET /v1/admin/status ⇒ ${res.status}` };
      } finally {
        await h.hub.close().catch(() => {});
      }
    },
  );

  await mutateAndProbe(
    "去掉本机回环默认 operator（localRequest 恒 false）",
    (src) => {
      const anchor = 'isOpsOperator({ configDir: CONFIG_DIR, auth, cookieValue: cookieForOps(req, auth), localRequest: isLocalRequest(req) })';
      return src.includes(anchor) ? src.replace(anchor, 'isOpsOperator({ configDir: CONFIG_DIR, auth, cookieValue: cookieForOps(req, auth), localRequest: false })') : src;
    },
    async (create) => {
      const h = await bootHub(create);
      try {
        const res = await h.call("POST", "/v1/settings", { headers: h.cookieHeaders, body: { maxLive: 3 } });
        return { red: !(res.status === 200 && res.body?.effective?.value === 3), detail: `本机 cookie POST /v1/settings ⇒ ${res.status}` };
      } finally {
        await h.hub.close().catch(() => {});
      }
    },
  );

  // P2-1（复核修复）阴控：去掉 revokedAt 优先判定 ⇒ 已撤销的本机回环 cookie 又变 operator（必红）。
  await mutateAndProbe(
    "去掉 ops-auth 的 revokedAt 优先判定（撤销被回环默认绕过）",
    (src) => {
      const anchor = "  if (rec?.revokedAt) return false;\n";
      return src.includes(anchor) ? src.replace(anchor, "") : src;
    },
    async (create) => {
      const h = await bootHub(create);
      try {
        const value = h.cookie.split("=").slice(1).join("=");
        const key = opsClientKeyOfCookie(value);
        writeOps({ version: 1, readOnlyAdmin: false, clients: { [key]: { authorizedAt: new Date().toISOString(), revokedAt: new Date().toISOString() } } });
        const res = await h.call("POST", "/v1/settings", { headers: h.cookieHeaders, body: { maxLive: 3 } });
        return { red: res.status === 200, detail: `已撤销的本机 cookie POST /v1/settings ⇒ ${res.status} ${JSON.stringify(res.body)}` };
      } finally {
        rmOps();
        await h.hub.close().catch(() => {});
      }
    },
    "ops-auth.mjs",
  );
} catch (err) {
  failures += 1;
  console.log(`FAIL 端到端异常 — ${err?.stack ?? err}`);
} finally {
  rmOps();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures === 0 ? "\nOPS-PANEL-READONLY: PASS" : `\nOPS-PANEL-READONLY: FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
