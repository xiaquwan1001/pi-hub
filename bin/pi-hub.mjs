#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import { randomBytes } from "node:crypto";
import { AUTH_DISABLED, PI_BIN, PORT, HOST, SESSIONS_DIR, ensureToken, readToken } from "../src/config.mjs";
import { createHubServer } from "../src/server.mjs";
import { listSessions } from "../src/sessions-index.mjs";
import { PairingStore, isTrustedApprovalChannel } from "../src/pairing.mjs";
import { base32Decode, base32Encode, otpauthUri, verifyTotp } from "../src/totp.mjs";

const argv = process.argv.slice(2);
const command = argv.find((a) => !a.startsWith("-")) ?? "serve";
const flag = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : fallback;
};
const has = (name) => argv.includes(name);

/** `--ttl` 的会话有效期上下界（与 server.mjs 的 sessionTtlMs 校验一致）。 */
const SESSION_TTL_MIN_MS = 60 * 1000;
const SESSION_TTL_MAX_MS = 90 * 24 * 60 * 60 * 1000;

/** `60s` / `30m` / `2h` / `90d` → 毫秒；无法解析返回 null。 */
function parseDurationMs(text) {
  const match = /^(\d+)(s|m|h|d)$/i.exec(String(text ?? "").trim());
  if (!match) return null;
  const unit = { s: 1000, m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 }[match[2].toLowerCase()];
  const value = Number(match[1]) * unit;
  return Number.isSafeInteger(value) ? value : null;
}

function describeDuration(ms) {
  if (ms % 86400000 === 0) return `${ms / 86400000}d`;
  if (ms % 3600000 === 0) return `${ms / 3600000}h`;
  if (ms % 60000 === 0) return `${ms / 60000}m`;
  return `${Math.round(ms / 1000)}s`;
}

/** `--ttl` 缺省返回 null（让 hub 用 PI_HUB_WEB_TTL_MS 默认值）；越界/格式错直接退出 1。 */
function readTtlFlag() {
  const raw = flag("--ttl", null);
  if (raw === null) return null;
  const value = parseDurationMs(raw);
  if (value === null) {
    console.error("--ttl 格式：60s / 30m / 2h / 90d");
    process.exit(1);
  }
  if (value < SESSION_TTL_MIN_MS || value > SESSION_TTL_MAX_MS) {
    console.error(`--ttl 超出范围：60s .. ${describeDuration(SESSION_TTL_MAX_MS)}`);
    process.exit(1);
  }
  return value;
}

/** 配对/设备命令打本机 hub：pending 只活在 hub 进程里，CLI 是另一进程必须走 HTTP。 */
async function hubApi(method, apiPath, body) {
  const token = readToken();
  if (!token) throw new Error("token 不存在：先运行一次 pi-hub serve 生成 ~/.config/pi-hub/token");
  const port = Number(flag("--port", PORT));
  const res = await fetch(`http://127.0.0.1:${port}${apiPath}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { ok: res.ok, status: res.status, data };
}

function reportHubError(status, data, fallback) {
  const code = data?.error?.code ? ` ${data.error.code}` : "";
  console.error(`${fallback}（HTTP ${status}${code}）：${data?.error?.message ?? ""}`.trim());
  process.exit(1);
}

if (command === "token") {
  const token = readToken() ?? ensureToken();
  console.log(token);
  process.exit(0);
}

if (command === "pair") {
  const approve = flag("--approve", null);
  const deny = flag("--deny", null);
  if (approve !== null || deny !== null) {
    if (!isTrustedApprovalChannel()) {
      console.error("拒绝：批准/拒绝配对必须在 SSH 会话或主机 TTY 里执行（SSH_CONNECTION / SSH_TTY / 终端）。");
      process.exit(1);
    }
    if (approve !== null && !approve) {
      console.error("用法: pi-hub pair --approve <code>");
      process.exit(2);
    }
    if (deny !== null && !deny) {
      console.error("用法: pi-hub pair --deny <code>");
      process.exit(2);
    }
    let result;
    try {
      result = approve !== null
        ? await hubApi("POST", "/v1/pair/approve", { code: approve })
        : await hubApi("POST", "/v1/pair/deny", { code: deny });
    } catch (err) {
      console.error(`无法连接 hub（127.0.0.1:${Number(flag("--port", PORT))}）：${err.message}；serve 是否在跑？`);
      process.exit(1);
    }
    if (!result.ok) reportHubError(result.status, result.data, "配对操作失败");
    if (approve !== null) {
      const d = result.data;
      console.log(`已批准：${d.name}（${d.platform}）`);
      console.log(`  device id:   ${d.deviceId}`);
      console.log(`  fingerprint: ${d.fingerprintShort}`);
      console.log(`  token:       ${d.token}`);
      console.log("（token 只显示这一次；手机端会自动通过 /v1/pair/status 收到）");
    } else {
      console.log(`已拒绝配对码 ${deny}`);
    }
    process.exit(0);
  }

  let pending;
  try {
    const result = await hubApi("GET", "/v1/pair/pending");
    if (!result.ok) reportHubError(result.status, result.data, "读取待批准列表失败");
    pending = result.data?.pending ?? [];
  } catch (err) {
    console.error(`无法连接 hub（127.0.0.1:${Number(flag("--port", PORT))}）：${err.message}；serve 是否在跑？`);
    process.exit(1);
  }
  if (!pending.length) {
    console.log("没有待批准的配对请求");
    process.exit(0);
  }
  console.log("code    pair      name                 platform         created                  剩余");
  for (const p of pending) {
    const left = Math.max(0, Math.round((Date.parse(p.expiresAt) - Date.now()) / 1000));
    console.log(
      `${p.code}  ${String(p.pairId).slice(0, 8)}  ${String(p.name).slice(0, 20).padEnd(20)} ${String(p.platform).slice(0, 16).padEnd(16)} ${p.createdAt}  ${left}s`,
    );
  }
  process.exit(0);
}

if (command === "devices") {
  const revoke = flag("--revoke", null);
  if (revoke !== null) {
    if (!revoke) {
      console.error("用法: pi-hub devices --revoke <id|name>");
      process.exit(2);
    }
    let result;
    try {
      result = await hubApi("DELETE", `/v1/devices/${encodeURIComponent(revoke)}`);
    } catch {
      // hub 没跑：直接改 devices.json（hub 按 mtime 重载，外部 revoke 同样生效）
      let device;
      try {
        device = new PairingStore().revokeDevice(revoke);
      } catch (err) {
        console.error(`吊销失败：${err.message}`);
        process.exit(1);
      }
      console.log(`hub 未运行，已直接改 devices.json 吊销：${device.name}（${device.id}）`);
      process.exit(0);
    }
    if (!result.ok) reportHubError(result.status, result.data, "吊销失败");
    console.log(`已吊销：${result.data.device?.name ?? revoke}（${result.data.device?.id ?? ""}）`);
    process.exit(0);
  }

  let devices;
  let source = "hub";
  try {
    const result = await hubApi("GET", "/v1/devices");
    if (!result.ok) reportHubError(result.status, result.data, "读取设备列表失败");
    devices = result.data?.devices ?? [];
  } catch {
    devices = new PairingStore().listDevices();
    source = "devices.json";
  }
  if (!devices.length) {
    console.log(`没有已配对设备（来源：${source}）`);
    process.exit(0);
  }
  console.log(`设备列表（来源：${source}）`);
  for (const d of devices) {
    console.log(
      `${d.revoked ? "REVOKED" : "active "}  ${d.id}  ${String(d.name).slice(0, 20).padEnd(20)} ${String(d.platform).slice(0, 16).padEnd(16)} fp=${d.fingerprintShort}  created=${d.createdAt}  lastSeen=${d.lastSeenAt ?? "never"}`,
    );
  }
  process.exit(0);
}

if (command === "sessions") {
  const rows = listSessions({ limit: Number(flag("--limit", 20)), force: true });
  console.log(`sessions dir: ${SESSIONS_DIR}`);
  for (const row of rows) {
    console.log(`${row.updatedAt}  ${row.id.slice(0, 8)}  ${row.name ?? row.preview ?? "(untitled)"}`.slice(0, 160));
  }
  process.exit(0);
}

if (command === "doctor") {
  const checks = [];
  checks.push(["pi binary", PI_BIN]);
  checks.push(["sessions dir", `${SESSIONS_DIR} ${fs.existsSync(SESSIONS_DIR) ? "ok" : "MISSING"}`]);
  checks.push(["token", readToken() ? "present" : "will be created on first serve"]);
  checks.push(["devices", `${new PairingStore().listDevices().length} paired`]);
  checks.push(["sessions visible", String(listSessions({ limit: 5000, force: true }).length)]);
  for (const [k, v] of checks) console.log(`${k}: ${v}`);
  process.exit(0);
}

if (command === "web-login") {
  const ttlMs = readTtlFlag();
  let result;
  try {
    result = await hubApi("POST", "/v1/web/otp", ttlMs === null ? {} : { sessionTtlMs: ttlMs });
  } catch (err) {
    console.error(`无法连接 hub（127.0.0.1:${Number(flag("--port", PORT))}）：${err.message}；serve 是否在跑？`);
    process.exit(1);
  }
  if (!result.ok) reportHubError(result.status, result.data, "生成一次性登录码失败");
  const code = result.data?.code ?? "";
  const expiresAt = Date.parse(result.data?.expiresAt ?? "");
  const seconds = Number.isFinite(expiresAt) ? Math.max(0, Math.round((expiresAt - Date.now()) / 1000)) : 0;
  console.log(`一次性登录码：${code}（${seconds}s 内有效，单次使用）`);
  console.log(`  浏览器打开：http://${flag("--host", HOST)}:${Number(flag("--port", PORT))}/#code=${code}`);
  if (ttlMs !== null) console.log(`  兑换出的浏览器会话有效期：${describeDuration(ttlMs)}（--ttl，不是码的有效期）`);
  console.log("  码只显示这一次；兑换接口 POST /v1/web/otp/redeem {code}");
  process.exit(0);
}

if (command === "web-sessions") {
  const revoke = flag("--revoke", null);
  let result;
  try {
    result = await hubApi("GET", "/v1/web/sessions");
  } catch (err) {
    console.error(`无法连接 hub（127.0.0.1:${Number(flag("--port", PORT))}）：${err.message}；serve 是否在跑？`);
    process.exit(1);
  }
  if (!result.ok) reportHubError(result.status, result.data, "读取网页会话失败");
  const sessions = result.data?.sessions ?? [];
  if (revoke !== null) {
    if (!revoke) {
      console.error("用法: pi-hub web-sessions --revoke <id|all>");
      process.exit(2);
    }
    const targets = revoke === "all" ? sessions.map((s) => s.id) : [revoke];
    let revoked = 0;
    for (const id of targets) {
      const res = await hubApi("DELETE", `/v1/web/sessions/${encodeURIComponent(id)}`);
      if (res.ok) revoked += 1;
      else if (res.status === 404) console.error(`会话不存在：${id}`);
      else reportHubError(res.status, res.data, "吊销网页会话失败");
    }
    console.log(`已吊销 ${revoked} 个网页会话`);
    process.exit(0);
  }
  if (!sessions.length) {
    console.log("没有网页会话");
    process.exit(0);
  }
  console.log("id        created                   lastSeen                  expires                   ip");
  for (const s of sessions) {
    console.log(`${s.id}  ${s.createdAt}  ${s.lastSeenAt}  ${s.expiresAt}  ${s.ip ?? "-"}`);
  }
  process.exit(0);
}

if (command === "totp") {
  const sub = argv[argv.indexOf("totp") + 1];
  if (sub === "setup") {
    const secret = base32Encode(randomBytes(20));
    const account = flag("--account", os.userInfo().username || "pi-hub");
    const issuer = flag("--issuer", "pi-hub");
    console.log("TOTP 密钥已生成（20 字节随机，只打印一次；本命令不写任何文件）");
    console.log(`  secret:      ${secret}`);
    console.log(`  otpauth URI: ${otpauthUri({ issuer, account, secret })}`);
    console.log("写进 hub 的启动环境（systemd 用户单元：systemctl --user edit pi-hub 加一行 Environment=）：");
    console.log(`  PI_HUB_TOTP_SECRET=${secret}`);
    process.exit(0);
  }
  if (sub === "verify") {
    const code = argv[argv.indexOf("totp") + 2];
    if (!code) {
      console.error("用法: pi-hub totp verify <code>");
      process.exit(2);
    }
    const raw = process.env.PI_HUB_TOTP_SECRET;
    if (!raw) {
      console.error("PI_HUB_TOTP_SECRET 未设置；先运行 pi-hub totp setup 并把 secret 写进 hub 的环境");
      process.exit(1);
    }
    let secret;
    try {
      secret = base32Decode(raw);
    } catch (err) {
      console.error(`PI_HUB_TOTP_SECRET 不是合法 base32：${err.message}`);
      process.exit(1);
    }
    const ok = verifyTotp(secret, code);
    console.log(ok ? "TOTP ok" : "TOTP bad");
    process.exit(ok ? 0 : 1);
  }
  console.error("用法: pi-hub totp setup | pi-hub totp verify <code>");
  process.exit(2);
}

if (command !== "serve") {
  console.error(
    `unknown command: ${command}\nusage: pi-hub [serve|token|sessions|doctor|pair|devices|web-login|web-sessions|totp] [--port N] [--host H] [--no-auth]`,
  );
  process.exit(2);
}

// serve
if (has("--no-auth")) process.env.PI_HUB_NO_AUTH = "1";
const port = Number(flag("--port", PORT));
const host = flag("--host", HOST);
const hub = createHubServer();

const address = await hub.listen({ port, host });
const token = hub.token;
console.log(`pi-hub listening on http://${host}:${address.port}`);
console.log(`  auth: ${AUTH_DISABLED ? "DISABLED" : "bearer token"}`);
if (token) console.log(`  token: ${token.length} chars (file: ~/.config/pi-hub/token) — 查看用 \`pi-hub token\``);
console.log(`  sessions dir: ${SESSIONS_DIR}`);
console.log(`  pairing: ssh host 'pi-hub pair'  (设备配对见 README「设备配对」)`);
console.log(
  `  try: curl -s -H "authorization: Bearer $(pi-hub token)" http://127.0.0.1:${address.port}/v1/sessions | head -c 400`,
);

let closing = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    if (closing) return;
    closing = true;
    console.log(`\n${signal}: closing hub + child sessions`);
    await hub.close();
    process.exit(0);
  });
}
