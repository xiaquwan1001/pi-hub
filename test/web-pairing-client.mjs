#!/usr/bin/env node
/**
 * F-1 Web 侧纯 Node 单测（stub 薄壳桥与 fetch，无浏览器）：
 * 6 位码识别 / claim 保存设备令牌与 tlsFingerprint pin / 设备令牌换 Cookie 自动恢复 /
 * 吊销（401）清本地令牌并回 revoked / 退出清 Keystore 令牌与登录标记 / 无桥提示。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = process.env.PI_HUB_WEB_REPO ? path.resolve(process.env.PI_HUB_WEB_REPO) : path.join(HERE, "..", "packages", "web");
const load = (name) => import(pathToFileURL(path.join(WEB, name)).href);

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const HOST = "hub.example.test:6768";

function installWindow({ native = null } = {}) {
  globalThis.window = { PiHubNative: native };
}

function makeNative(secrets) {
  const calls = [];
  const native = {
    calls,
    secretRead: (key) => {
      calls.push({ name: "secretRead", key });
      return secrets.has(key) ? secrets.get(key) : "";
    },
    secretWrite: (key, value) => {
      calls.push({ name: "secretWrite", key, value });
      if (value === "") secrets.delete(key);
      else secrets.set(key, value);
      return true;
    },
    tlsPins: (host) => {
      calls.push({ name: "tlsPins", host });
      return "";
    },
    setTlsPins: (host, pins) => {
      calls.push({ name: "setTlsPins", host, pins });
      return true;
    },
  };
  return native;
}

function fakeResponse(status, payload) {
  const text = payload === undefined ? "" : JSON.stringify(payload);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map(),
    text: async () => text,
    json: async () => payload,
  };
}

function installStorage() {
  const localStorageMap = new Map();
  const sessionMap = new Map();
  globalThis.localStorage = {
    getItem: (k) => (localStorageMap.has(k) ? localStorageMap.get(k) : null),
    setItem: (k, v) => localStorageMap.set(k, String(v)),
    removeItem: (k) => localStorageMap.delete(k),
    key: (i) => [...localStorageMap.keys()][i] ?? null,
    get length() {
      return localStorageMap.size;
    },
  };
  globalThis.sessionStorage = {
    getItem: (k) => (sessionMap.has(k) ? sessionMap.get(k) : null),
    setItem: (k, v) => sessionMap.set(k, String(v)),
    removeItem: (k) => sessionMap.delete(k),
  };
  return { localStorageMap, sessionMap };
}

installStorage();
globalThis.location = { host: HOST, origin: `http://${HOST}`, hash: "", pathname: "/", search: "" };
const { localStorageMap } = installStorage();

const client = await load("pairing-client.js");

// ---------- 1) 6 位码识别（不与 8 位一次性码/TOTP 混淆） ----------
check(
  "isPairingCode：6 位数字（容忍空白）为 true；8 位一次性码/短数字/字母为 false",
  client.isPairingCode("123456") === true &&
    client.isPairingCode("123 456") === true &&
    client.isPairingCode("ABCD-EFGH") === false &&
    client.isPairingCode("12345") === false &&
    client.isPairingCode("1234567") === false &&
    client.isPairingCode("12345a") === false &&
    client.isPairingCode("") === false,
);
check(
  "generateDeviceToken：32B 随机 base64url = 43 字符且两次不同",
  (() => {
    const a = client.generateDeviceToken();
    const b = client.generateDeviceToken();
    return /^[A-Za-z0-9_-]{43}$/.test(a) && a !== b;
  })(),
);

// ---------- 2) 无桥：清晰错误，不崩、不请求 ----------
{
  const requests = [];
  globalThis.fetch = async (url, opts) => {
    requests.push({ url, body: opts?.body ? JSON.parse(opts.body) : null });
    return fakeResponse(200, {});
  };
  installWindow({ native: null });
  let err = null;
  try {
    await client.claimAndSaveDevice("123456");
  } catch (e) {
    err = e;
  }
  check(
    "无桥 claimAndSaveDevice → pair_bridge_required（不发请求）",
    err?.code === "pair_bridge_required" && requests.length === 0,
    `${err?.code} requests=${requests.length}`,
  );
  check("无桥 readDeviceMeta 回 null / readDeviceToken 回空串", client.readDeviceMeta() === null && client.readDeviceToken() === "");
}

// ---------- 3) 6 位码 → claim → Keystore 设备令牌 + TLS pin → 设备令牌换 Cookie ----------
{
  const secrets = new Map();
  const native = makeNative(secrets);
  installWindow({ native });
  const requests = [];
  const fingerprint = "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99";
  globalThis.fetch = async (url, opts) => {
    const body = opts?.body ? JSON.parse(opts.body) : null;
    requests.push({ url, body });
    if (url === "/v1/pair/claim") {
      return fakeResponse(200, { ok: true, deviceId: "device-12345678", deviceName: "Test Shell", tlsFingerprint: fingerprint });
    }
    if (url === "/v1/web/login") return fakeResponse(200, { ok: true, expiresAt: "2027-01-30T00:00:00.000Z" });
    return fakeResponse(404, { error: { code: "no_route", message: "no route" } });
  };
  const pinCalls = [];
  const claimed = await client.pairLogin("123456", {
    onTlsFingerprint: (fp, host) => pinCalls.push({ fp, host }),
  });
  const claimReq = requests.find((r) => r.url === "/v1/pair/claim");
  const loginReq = requests.find((r) => r.url === "/v1/web/login");
  const token = secrets.get(`pihub.${HOST}.deviceToken`);
  check(
    "claim 请求字段：code/name/platform + 43 字符设备令牌",
    claimReq?.body?.code === "123456" &&
      typeof claimReq?.body?.name === "string" &&
      claimReq.body.name.length > 0 &&
      claimReq.body.platform === "android" &&
      /^[A-Za-z0-9_-]{43}$/.test(claimReq?.body?.token ?? ""),
    JSON.stringify(claimReq?.body),
  );
  check(
    "claim 成功后设备令牌与设备 ID/名称写入 Keystore（键 pihub.<host>.*）",
    token === claimReq.body.token &&
      secrets.get(`pihub.${HOST}.deviceId`) === "device-12345678" &&
      secrets.get(`pihub.${HOST}.deviceName`) === "Test Shell",
    JSON.stringify([...secrets.keys()]),
  );
  check(
    "同一设备令牌调 /v1/web/login 换 Cookie（自动登录链路）",
    loginReq?.body?.token === token && claimed?.deviceId === "device-12345678",
  );
  check("claim 返回 tlsFingerprint 时回调写 pin（host + 指纹）", pinCalls.length === 1 && pinCalls[0].fp === fingerprint && pinCalls[0].host === HOST, JSON.stringify(pinCalls));
  check("readDeviceMeta 返回已配对设备 ID/名称", client.readDeviceMeta()?.deviceId === "device-12345678" && client.readDeviceMeta()?.deviceName === "Test Shell");

  // 真实 pin 写入：pihub.tlsPins + 薄壳 setTlsPins 同步
  const tlsPin = await load("shell-tls-pin.js");
  const res = tlsPin.setHostTlsPins(HOST, fingerprint);
  const storedPins = JSON.parse(localStorageMap.get("pihub.tlsPins") ?? "{}");
  const syncCall = native.calls.find((c) => c.name === "setTlsPins" && c.host === HOST);
  check(
    "tlsFingerprint 写入 pihub.tlsPins 并同步薄壳 setTlsPins",
    res?.host === HOST && storedPins[HOST]?.includes(fingerprint) && syncCall?.pins?.includes(fingerprint),
    JSON.stringify({ res, syncCall }),
  );

  // ---------- 4) boot/重连自动恢复：Cookie 无效但 Keystore 有设备令牌 ----------
  requests.length = 0;
  globalThis.fetch = async (url, opts) => {
    requests.push({ url, body: opts?.body ? JSON.parse(opts.body) : null });
    return fakeResponse(200, { ok: true, expiresAt: "2027-01-30T00:00:00.000Z" });
  };
  const recovered = await client.loginWithDeviceToken();
  check(
    "loginWithDeviceToken：Keystore 有令牌 → /v1/web/login → ok:true（自动恢复）",
    recovered.ok === true && requests.length === 1 && requests[0].url === "/v1/web/login" && requests[0].body.token === token,
    JSON.stringify({ recovered, requests }),
  );

  // ---------- 5) 吊销（401）：清本地设备令牌与元数据，返回 revoked ----------
  globalThis.fetch = async () => fakeResponse(401, { error: { code: "invalid_token", message: "invalid token" } });
  const revoked = await client.loginWithDeviceToken();
  check(
    "设备令牌被吊销（401 invalid_token）→ 清 Keystore 设备令牌/元数据并回 revoked",
    revoked.ok === false &&
      revoked.reason === "revoked" &&
      !secrets.has(`pihub.${HOST}.deviceToken`) &&
      !secrets.has(`pihub.${HOST}.deviceId`) &&
      !secrets.has(`pihub.${HOST}.deviceName`),
    JSON.stringify({ revoked, keys: [...secrets.keys()] }),
  );

  // ---------- 6) 退出登录清设备令牌（配合 app.js 清登录标记） ----------
  secrets.set(`pihub.${HOST}.deviceToken`, "x".repeat(43));
  secrets.set(`pihub.${HOST}.deviceId`, "d1");
  secrets.set(`pihub.${HOST}.deviceName`, "n1");
  const cleared = client.clearPairedDevice();
  check("clearPairedDevice 清 Keystore 设备令牌/元数据", cleared === true && secrets.size === 0, JSON.stringify([...secrets.keys()]));
  const appSrc = fs.readFileSync(path.join(WEB, "app.js"), "utf8");
  check(
    "app.js 接线锚点：登出清设备令牌+登录标记；boot 自动恢复；吊销回登录页；配对写 pin",
    /clearPairedDevice\(\);\s*net\.markAuthed\(false\)/.test(appSrc) &&
      /const recovered = await loginWithDeviceToken\(\);/.test(appSrc) &&
      /recovered\.reason === "revoked"/.test(appSrc) &&
      /showLogin\(t\("login\.pairRevoked"\)\)/.test(appSrc) &&
      /setHostTlsPins\(location\.host, fingerprint\)/.test(appSrc),
  );
}

// ---------- 7) net.js 登录表单分流：6 位码走配对而不是当令牌 POST /v1/web/login ----------
{
  const calls = [];
  const elements = {
    "login-token": { value: "123456", focus() {} },
    "login-totp": { value: "" },
    "login-totp-wrap": { hidden: true },
    "login-error": { hidden: true, textContent: "" },
    "login-submit": { disabled: false },
  };
  globalThis.document = {
    getElementById: (id) => elements[id] ?? null,
    createElement: () => ({ className: "", textContent: "" }),
    addEventListener() {},
  };
  globalThis.fetch = async (url) => {
    calls.push({ url });
    return fakeResponse(500, { error: { code: "unexpected", message: "should not fetch" } });
  };
  const pairingCalls = [];
  const net = await load("net.js");
  net.link({
    applyStats() {}, renderHistoryPreservingLive() {}, saveHistoryCache() {}, handleEvent() {},
    applyReplay() {}, showLogin() {}, start: async () => {}, reloadSessions() {},
    pairLogin: async (code) => {
      pairingCalls.push(code);
    },
  });
  await net.login({ preventDefault() {} });
  check(
    "net.login：6 位码交给 pairLogin，不误发 /v1/web/login 或 OTP 兑换",
    pairingCalls.length === 1 && pairingCalls[0] === "123456" && calls.length === 0,
    JSON.stringify({ pairingCalls, calls }),
  );
}

// ---------- 8) 更新待查单与重新登录身份隔离（HU-3 复用配对环境） ----------
{
  const um = await load("update-model.js");
  const origin = "https://hub.example.test";
  const store = um.putPendingClue(um.parsePendingStore(null), origin, "sid-a", { clientRequestId: "cid-a", targetVersion: "0.93.23", updateId: null, token: "SECRET", cookie: "SECRET" });
  const raw = um.pendingStoreSerialize(store);
  check(
    "更新待查单按 host+sessionId 隔离且只存非秘密线索（剔除 token/cookie）",
    raw.includes("cid-a") && !/SECRET|token|cookie/.test(raw) && um.getPendingClue(store, origin, "sid-b") === null && um.listHostClues(store, origin).length === 1,
    raw,
  );
  const adopted = um.recoverUpdateLookup({ origin, currentSessionId: "sid-b", currentClue: null, hostClues: um.listHostClues(store, origin), status: { update: { last: { id: "u1", clientRequestId: "cid-a" } } } });
  check(
    "OTP/设备重登换 sessionId：服务端 update.last.clientRequestId 匹配同源旧线索才接管原单",
    adopted.action === "query" && adopted.updateId === "u1" && adopted.reason === "adopted_session" && adopted.clue.clientRequestId === "cid-a",
    JSON.stringify(adopted),
  );
  const other = um.recoverUpdateLookup({ origin, currentSessionId: "sid-c", currentClue: null, hostClues: um.listHostClues(store, origin), status: { update: { last: { id: "u-other", clientRequestId: "other-cid" } } } });
  check(
    "另一身份的待查单不交给新登录者（即使服务端返回最近成功，本地无线索匹配不接管）",
    other.action === "none" && other.updateId === null,
    JSON.stringify(other),
  );
  const mismatch = um.recoverUpdateLookup({ origin, currentSessionId: "sid-a", currentClue: { clientRequestId: "cid-a", targetVersion: "0.93.23", updateId: null }, hostClues: [], status: { update: { last: { id: "u-other", clientRequestId: "other-cid" } } } });
  check(
    "当前身份丢失 202 且 update.last 无法唯一对应 ⇒ unconfirmed（不借用他人成功、不猜测 ID）",
    mismatch.action === "unconfirmed" && mismatch.updateId === null,
    JSON.stringify(mismatch),
  );
}

console.log(failures === 0 ? "WEB-PAIRING-CLIENT: OK" : `WEB-PAIRING-CLIENT: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
