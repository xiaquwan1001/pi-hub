// Web 侧 6 位配对码 / Keystore 设备令牌 / 设备令牌换 Web 会话（F-1 方案 B）。
// 只做桥与 HTTP 编排；UI/文案/会话状态切换由 net.js / app.js 负责。
import { shellHasMethod, shellSecretRead, shellSecretWrite } from "./platform-shell.js";
import { endpointPath } from "./protocol-path.js";

const DEVICE_TOKEN_KEY = "deviceToken";
const DEVICE_ID_KEY = "deviceId";
const DEVICE_NAME_KEY = "deviceName";

export class PairingClientError extends Error {
  constructor(code, message, status = 400, loginKey = "") {
    super(message || code);
    this.code = code;
    this.status = status;
    this.loginKey = loginKey;
  }
}

function currentHost() {
  return typeof location !== "undefined" && location.host ? location.host : "local";
}

/** Keystore 键：`pihub.<host>.<kind>`（与 `pihub.<host>.authed` 同址、按 host 隔离）。 */
export function deviceSecretKey(kind, host = currentHost()) {
  return `pihub.${host}.${kind}`;
}

/** 6 位纯数字配对码（不要与 8 位 Crockford Base32 一次性码混淆）。 */
export function isPairingCode(value) {
  return /^\d{6}$/.test(String(value ?? "").replace(/\s+/g, ""));
}

/** 设备令牌只能通过薄壳 Keystore 桥保存（浏览器直连没有安全存储入口）。 */
export function pairingBridgeAvailable() {
  return shellHasMethod("secretRead") && shellHasMethod("secretWrite");
}

/** 生成 32 B 随机设备令牌（base64url 无填充 = 43 字符，与 /v1/pair/claim 形状一致）。 */
export function generateDeviceToken() {
  const cryptoApi = typeof globalThis !== "undefined" ? globalThis.crypto : null;
  if (!cryptoApi || typeof cryptoApi.getRandomValues !== "function") {
    throw new PairingClientError("crypto_unavailable", "Secure random generator is unavailable", 500, "login.pairNeedsShell");
  }
  const bytes = new Uint8Array(32);
  cryptoApi.getRandomValues(bytes);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function postJson(path, body) {
  const res = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const text = await res.text();
  let payload = null;
  try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
  if (!res.ok) {
    const meta = payload && typeof payload === "object" && payload.error && typeof payload.error === "object" ? payload.error : {};
    throw new PairingClientError(meta.code ?? "request_failed", meta.message ?? `HTTP ${res.status}`, res.status);
  }
  return payload;
}

export function readDeviceToken(host = currentHost()) {
  const stored = shellSecretRead(deviceSecretKey(DEVICE_TOKEN_KEY, host));
  return typeof stored === "string" ? stored : "";
}

export function readDeviceMeta(host = currentHost()) {
  if (!shellHasMethod("secretRead")) return null;
  const deviceId = shellSecretRead(deviceSecretKey(DEVICE_ID_KEY, host)) || "";
  const deviceName = shellSecretRead(deviceSecretKey(DEVICE_NAME_KEY, host)) || "";
  if (!deviceId && !deviceName) return null;
  return { deviceId, deviceName };
}

/** 只清本地 Keystore 配对凭据（设备令牌 + 设备 ID/名称），服务端吊销仍走 `pi-hub token --devices --revoke`。 */
export function clearPairedDevice(host = currentHost()) {
  if (!shellHasMethod("secretWrite")) return false;
  return [DEVICE_TOKEN_KEY, DEVICE_ID_KEY, DEVICE_NAME_KEY]
    .map((kind) => shellSecretWrite(deviceSecretKey(kind, host), ""))
    .every(Boolean);
}

/** 6 位码 → 自生成设备令牌 → POST /v1/pair/claim → 设备令牌/设备元数据写 Keystore。 */
export async function claimAndSaveDevice(code, { host = currentHost(), name = "", platform = "" } = {}) {
  if (!pairingBridgeAvailable()) {
    throw new PairingClientError("pair_bridge_required", "6-digit pairing requires the Pi Hub app bridge", 400, "login.pairNeedsShell");
  }
  const token = generateDeviceToken();
  const deviceName = String(name || `Pi Hub App (${host})`).slice(0, 64);
  const devicePlatform = String(platform || "android").slice(0, 64);
  const claimed = await postJson(endpointPath("pair-claim"), {
    code: String(code ?? "").replace(/\s+/g, ""),
    name: deviceName,
    platform: devicePlatform,
    token,
  });
  const writes = [
    shellSecretWrite(deviceSecretKey(DEVICE_TOKEN_KEY, host), token),
    shellSecretWrite(deviceSecretKey(DEVICE_ID_KEY, host), String(claimed?.deviceId ?? "")),
    shellSecretWrite(deviceSecretKey(DEVICE_NAME_KEY, host), String(claimed?.deviceName ?? deviceName)),
  ];
  if (!writes.every(Boolean)) {
    clearPairedDevice(host);
    throw new PairingClientError("pair_bridge_write_failed", "Could not save the device token in the app keystore", 500);
  }
  return claimed;
}

/** 用 Keystore 设备令牌换 HttpOnly Web 会话 Cookie；401（未知/吊销）清本地令牌并回 revoked。 */
export async function loginWithDeviceToken(host = currentHost()) {
  const token = readDeviceToken(host);
  if (!token) return { ok: false, reason: "no_token" };
  try {
    await postJson(endpointPath("web-login"), { token });
    return { ok: true };
  } catch (err) {
    if (err?.status === 401) {
      clearPairedDevice(host);
      return { ok: false, reason: "revoked" };
    }
    return { ok: false, reason: "error", error: err };
  }
}

/** 登录页 6 位配对码一键链路：claim → 落 Keystore → 可选写 TLS pin → 设备令牌换 Cookie。 */
export async function pairLogin(code, { host = currentHost(), onTlsFingerprint = null } = {}) {
  const claimed = await claimAndSaveDevice(code, { host });
  if (claimed?.tlsFingerprint && typeof onTlsFingerprint === "function") {
    try {
      onTlsFingerprint(claimed.tlsFingerprint, host);
    } catch {
      // pin 写入失败不阻断已经成功的配对登录
    }
  }
  const result = await loginWithDeviceToken(host);
  if (!result.ok) {
    throw new PairingClientError(
      "device_login_failed",
      "Device token login failed after pairing",
      result.reason === "revoked" ? 401 : 500,
    );
  }
  return claimed;
}
