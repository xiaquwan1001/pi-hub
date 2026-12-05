#!/usr/bin/env node
// 设备配对 + 设备令牌签名（PLAN §6 的 8 条）。纯 http + 临时 PI_HUB_CONFIG_DIR，不 spawn pi。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign } from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// config.mjs 在 import 时读 env，所以必须先设再动态 import。
const CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-pair-"));
const UPLOAD_DIR = path.join(CONFIG_DIR, "uploads");
process.env.PI_HUB_CONFIG_DIR = CONFIG_DIR;
process.env.PI_HUB_UPLOAD_DIR = UPLOAD_DIR;
process.env.PI_HUB_NO_AUTH = "0";
// 本文件是 legacy ECDSA 签名协议（M2）的回归套件：整套在「强制签名」模式下跑，
// 断言语义不变（默认模式只带 Bearer 的行为由 test/pair-simple.mjs 覆盖）。
process.env.PI_HUB_REQUIRE_SIGNATURE = "1";

const { createHubServer } = await import(new URL("../src/server.mjs", import.meta.url));

let failures = 0;
function check(name, ok, detail = "") {
  if (!ok) failures++;
  console.log(`[pairing] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

const sha256hex = (data) => createHash("sha256").update(data).digest("hex");
const EMPTY_SHA = sha256hex(Buffer.alloc(0));

const hub = createHubServer();
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const primary = { authorization: `Bearer ${hub.token}` };
const primaryJson = { ...primary, "content-type": "application/json" };

async function httpJson(method, p, { body, headers = {} } = {}) {
  const res = await fetch(base + p, {
    method,
    headers: body === undefined ? headers : { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data, text };
}

function runCli(args, envOverride = {}) {
  const env = { ...process.env, PI_HUB_CONFIG_DIR: CONFIG_DIR, ...envOverride };
  if (!("SSH_CONNECTION" in envOverride)) delete env.SSH_CONNECTION;
  if (!("SSH_TTY" in envOverride)) delete env.SSH_TTY;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, "bin/pi-hub.mjs"), ...args], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (exitCode) => resolve({ exitCode, out, err }));
  });
}

// ---------- 客户端侧签名（独立实现；协议见 PLAN §2） ----------

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const publicKeyB64 = publicKey.export({ type: "spki", format: "der" }).toString("base64");

function signatureText({ method, path: reqPath, ts, nonce, body }) {
  return ["PIHUB1", method.toUpperCase(), reqPath, String(ts), nonce, sha256hex(Buffer.from(body))].join("\n");
}

function makeSignature({ method, path: reqPath, body = "", ts = Date.now() }) {
  const nonce = randomBytes(16).toString("base64url");
  const text = signatureText({ method, path: reqPath, ts, nonce, body });
  return { ts: String(ts), nonce, sig: cryptoSign("sha256", Buffer.from(text), privateKey).toString("base64") };
}

let deviceId = null;
let deviceToken = null;

async function deviceFetch({
  method = "GET",
  path: reqPath,
  body = null,
  token = deviceToken,
  ts,
  signBody = null,
  signature,
}) {
  const raw = body ?? "";
  const sig = signature ?? makeSignature({ method, path: reqPath, body: signBody ?? raw, ts });
  const res = await fetch(base + reqPath, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "x-pi-device": deviceId,
      "x-pi-ts": sig.ts,
      "x-pi-nonce": sig.nonce,
      "x-pi-sig": sig.sig,
      ...(body === null ? {} : { "content-type": "text/plain" }),
    },
    body: body === null ? undefined : body,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data, text };
}

try {
  // ---------- 配对申请 ----------
  const pair1 = await httpJson("POST", "/v1/pair/request", {
    body: { name: "测试手机", platform: "android 15", publicKey: publicKeyB64 },
  });
  check(
    "POST /v1/pair/request → 201 + 6 位码",
    pair1.status === 201 && /^\d{6}$/.test(pair1.data?.code ?? "") && Boolean(pair1.data?.pairId),
    `status=${pair1.status} body=${pair1.text}`,
  );
  const { pairId, code } = pair1.data ?? {};

  const pendingList = await httpJson("GET", "/v1/pair/pending", { headers: primary });
  check(
    "GET /v1/pair/pending 列出待批准请求",
    pendingList.status === 200 && (pendingList.data?.pending ?? []).some((p) => p.code === code && p.pairId === pairId),
    `status=${pendingList.status}`,
  );

  const pendingStatus = await httpJson("GET", `/v1/pair/status?pairId=${pairId}`);
  check("GET /v1/pair/status → pending", pendingStatus.status === 200 && pendingStatus.data?.status === "pending");

  // ---------- #7 非 SSH/TTY 的批准必须被拒 ----------
  const cliUntrusted = await runCli(["pair", "--approve", code, "--port", String(address.port)]);
  check(
    "#7 非 SSH/TTY 执行 pair --approve → 拒绝",
    cliUntrusted.exitCode !== 0 && /SSH 会话或主机 TTY/.test(cliUntrusted.err),
    `exit=${cliUntrusted.exitCode} stderr=${cliUntrusted.err.trim().slice(0, 120)}`,
  );
  const stillPending = await httpJson("GET", `/v1/pair/status?pairId=${pairId}`);
  check("#7 被拒后配对仍未批准", stillPending.data?.status === "pending", `status=${stillPending.data?.status}`);

  // ---------- 批准（主机侧 admin 路由） ----------
  const approved = await httpJson("POST", "/v1/pair/approve", {
    body: { code },
    headers: primaryJson,
  });
  check(
    "POST /v1/pair/approve → 200 + 32 B token",
    approved.status === 200 && typeof approved.data?.token === "string" && approved.data.token.length >= 40,
    `status=${approved.status} body=${approved.text}`,
  );
  deviceId = approved.data?.deviceId;
  deviceToken = approved.data?.token;

  const approvedStatus = await httpJson("GET", `/v1/pair/status?pairId=${pairId}`);
  check(
    "GET /v1/pair/status → approved 且交付 deviceId+token",
    approvedStatus.status === 200 &&
      approvedStatus.data?.status === "approved" &&
      approvedStatus.data?.deviceId === deviceId &&
      approvedStatus.data?.token === deviceToken &&
      typeof approvedStatus.data?.deviceName === "string",
    `status=${approvedStatus.status}`,
  );

  // ---------- #1 设备令牌无签名 ----------
  const noSig = await fetch(base + "/v1/health", { headers: { authorization: `Bearer ${deviceToken}` } });
  const noSigBody = await noSig.json();
  check(
    "#1 设备令牌无签名 → 401 bad_signature",
    noSig.status === 401 && noSigBody?.error?.code === "bad_signature",
    `status=${noSig.status} code=${noSigBody?.error?.code ?? "-"}`,
  );

  // ---------- #2 正确签名 ----------
  const signedHealth = await deviceFetch({ path: "/v1/health" });
  check(
    "#2 正确签名 → 200",
    signedHealth.status === 200 && signedHealth.data?.ok === true,
    `status=${signedHealth.status} body=${signedHealth.text.slice(0, 120)}`,
  );

  // ---------- 设备列表 / 主令牌边界 ----------
  const devList = await httpJson("GET", "/v1/devices", { headers: primary });
  const listed = (devList.data?.devices ?? []).find((d) => d.id === deviceId);
  check(
    "GET /v1/devices 主令牌可列设备（含 lastSeenAt/fingerprintShort）",
    devList.status === 200 &&
      Boolean(listed) &&
      listed.fingerprintShort.length === 16 &&
      typeof listed.lastSeenAt === "string" &&
      listed.revoked === false,
    `status=${devList.status} listed=${JSON.stringify(listed)}`,
  );

  const devListAsDevice = await deviceFetch({ path: "/v1/devices" });
  check(
    "设备令牌不能访问 /v1/devices → 403 primary_token_required",
    devListAsDevice.status === 403 && devListAsDevice.data?.error?.code === "primary_token_required",
    `status=${devListAsDevice.status}`,
  );
  const adminAsDevice = await deviceFetch({ path: "/v1/pair/pending" });
  check(
    "设备令牌不能访问配对管理路由 → 403 primary_token_required",
    adminAsDevice.status === 403 && adminAsDevice.data?.error?.code === "primary_token_required",
    `status=${adminAsDevice.status}`,
  );

  // ---------- #3 重放 ----------
  const replaySig = makeSignature({ method: "GET", path: "/v1/health" });
  const replayFirst = await deviceFetch({ path: "/v1/health", signature: replaySig });
  const replaySecond = await deviceFetch({ path: "/v1/health", signature: replaySig });
  check(
    "#3 重放同一 nonce → 401 replay",
    replayFirst.status === 200 && replaySecond.status === 401 && replaySecond.data?.error?.code === "replay",
    `first=${replayFirst.status} second=${replaySecond.status} code=${replaySecond.data?.error?.code ?? "-"}`,
  );

  // ---------- #4 时间戳偏差 ----------
  const stale = await deviceFetch({ path: "/v1/health", ts: Date.now() - 5 * 60 * 1000 });
  check(
    "#4 ts 偏差 5 min → 401 stale_timestamp",
    stale.status === 401 && stale.data?.error?.code === "stale_timestamp",
    `status=${stale.status} code=${stale.data?.error?.code ?? "-"}`,
  );

  // ---------- #6 改 body ----------
  const uploadOk = await deviceFetch({ method: "POST", path: "/v1/upload?name=ok.txt", body: "hello-body" });
  check(
    "#6 签名覆盖 body（POST /v1/upload 带 query 签名正确 → 201）",
    uploadOk.status === 201 && uploadOk.data?.size === Buffer.byteLength("hello-body"),
    `status=${uploadOk.status} body=${uploadOk.text.slice(0, 120)}`,
  );
  const tampered = await deviceFetch({
    method: "POST",
    path: "/v1/upload?name=evil.txt",
    body: "evil-body",
    signBody: "hello-body",
  });
  const evilUploaded = fs.existsSync(UPLOAD_DIR) && fs.readdirSync(UPLOAD_DIR).some((f) => f.endsWith("evil.txt"));
  check(
    "#6 改 body 后签名 → 401 bad_signature 且不落盘",
    tampered.status === 401 && tampered.data?.error?.code === "bad_signature" && !evilUploaded,
    `status=${tampered.status} code=${tampered.data?.error?.code ?? "-"} uploaded=${evilUploaded}`,
  );

  // ---------- SSH 会话里的 CLI 批准（证明 #7 不是「永远拒绝」） ----------
  const pairCli = await httpJson("POST", "/v1/pair/request", {
    body: { name: "CLI 手机", platform: "android 14", publicKey: publicKeyB64 },
  });
  const cliTrusted = await runCli(["pair", "--approve", pairCli.data.code, "--port", String(address.port)], {
    SSH_CONNECTION: "10.0.0.9 51234 10.0.0.1 22",
  });
  const cliToken = /token:\s+(\S+)/.exec(cliTrusted.out)?.[1] ?? null;
  const cliStatus = await httpJson("GET", `/v1/pair/status?pairId=${pairCli.data.pairId}`);
  check(
    "SSH 会话内 pair --approve 成功且 token 只打印一次",
    cliTrusted.exitCode === 0 &&
      typeof cliToken === "string" &&
      cliToken.length >= 40 &&
      (cliTrusted.out.match(/token:/g) ?? []).length === 1 &&
      cliStatus.data?.status === "approved" &&
      cliStatus.data?.token === cliToken,
    `exit=${cliTrusted.exitCode} out=${cliTrusted.out.trim().slice(0, 160)}`,
  );

  // ---------- 无 TTY 通道的显式放宽：--force（负向对照在上面的 #7） ----------
  const pairForce = await httpJson("POST", "/v1/pair/request", {
    body: { name: "无终端通道", platform: "android 15", publicKey: publicKeyB64 },
  });
  const cliForced = await runCli(["pair", "--approve", pairForce.data.code, "--force", "--port", String(address.port)]);
  const forcedStatus = await httpJson("GET", `/v1/pair/status?pairId=${pairForce.data.pairId}`);
  check(
    "--force 在非 SSH/TTY 下批准成功，且仍打印一次性 token",
    cliForced.exitCode === 0 &&
      /--force 跳过了/.test(cliForced.err) &&
      (cliForced.out.match(/token:/g) ?? []).length === 1 &&
      forcedStatus.data?.status === "approved",
    `exit=${cliForced.exitCode} stderr=${cliForced.err.trim().slice(0, 120)} status=${forcedStatus.data?.status}`,
  );

  // ---------- deny ----------
  const pairDeny = await httpJson("POST", "/v1/pair/request", {
    body: { name: "待拒绝", platform: "android 13", publicKey: publicKeyB64 },
  });
  const denied = await httpJson("POST", "/v1/pair/deny", { body: { code: pairDeny.data.code }, headers: primaryJson });
  const deniedStatus = await httpJson("GET", `/v1/pair/status?pairId=${pairDeny.data.pairId}`);
  check(
    "POST /v1/pair/deny → status denied",
    denied.status === 200 && deniedStatus.status === 200 && deniedStatus.data?.status === "denied",
    `deny=${denied.status} status=${deniedStatus.data?.status}`,
  );

  // ---------- #5 吊销 ----------
  const revokedRes = await httpJson("DELETE", `/v1/devices/${deviceId}`, { headers: primary });
  check(
    "DELETE /v1/devices/:id → 200",
    revokedRes.status === 200 && revokedRes.data?.ok === true && revokedRes.data?.device?.revoked === true,
    `status=${revokedRes.status} body=${revokedRes.text.slice(0, 120)}`,
  );
  const afterRevoke = await deviceFetch({ path: "/v1/health" });
  check(
    "#5 吊销后 → 401 device_revoked",
    afterRevoke.status === 401 && afterRevoke.data?.error?.code === "device_revoked",
    `status=${afterRevoke.status} code=${afterRevoke.data?.error?.code ?? "-"}`,
  );

  // ---------- #9 按 id 前缀吊销（手机端 UI 只显示前 8 位，提示里也是前缀） ----------
  {
    const kp2 = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const pub2 = kp2.publicKey.export({ type: "spki", format: "der" }).toString("base64");
    const pr2 = await httpJson("POST", "/v1/pair/request", {
      body: { name: "前缀吊销测试", platform: "test", publicKey: pub2 },
    });
    const ap2 = await httpJson("POST", "/v1/pair/approve", {
      body: { code: pr2.data?.code },
      headers: primaryJson,
    });
    const id2 = ap2.data?.deviceId ?? "";
    const prefix = id2.slice(0, 8);
    const rev2 = await httpJson("DELETE", `/v1/devices/${prefix}`, { headers: primary });
    check(
      "#9 按 id 前 8 位吊销 → 200",
      rev2.status === 200 && rev2.data?.device?.id === id2 && rev2.data?.device?.revoked === true,
      `prefix=${prefix} status=${rev2.status} body=${rev2.text.slice(0, 100)}`,
    );
  }

  // ---------- 存储安全 ----------
  const devicesFile = path.join(CONFIG_DIR, "devices.json");
  const devicesRaw = fs.readFileSync(devicesFile, "utf8");
  const devicesParsed = JSON.parse(devicesRaw);
  const devicesMode = fs.statSync(devicesFile).mode & 0o777;
  const storedEntry = (devicesParsed.devices ?? []).find((d) => d.id === deviceId);
  // win32 没有 POSIX 权限位（chmod no-op，读回 666），只核文件内容那几条。
  const devicesModeOk = process.platform === "win32" ? true : devicesMode === 0o600;
  check(
    "devices.json 0600 / version 1 / 只存 tokenSha256 不含明文",
    devicesModeOk &&
      devicesParsed.version === 1 &&
      !devicesRaw.includes(deviceToken) &&
      storedEntry?.tokenSha256 === sha256hex(deviceToken) &&
      storedEntry?.revoked === true,
    `mode=${devicesMode.toString(8)} entry=${JSON.stringify(storedEntry && { revoked: storedEntry.revoked })}`,
  );

  // ---------- #8 主令牌回归（无签名） ----------
  const masterHealth = await fetch(base + "/v1/health", { headers: primary });
  const masterHealthBody = await masterHealth.json();
  check(
    "#8 主令牌无签名仍可访问 → 200",
    masterHealth.status === 200 &&
      masterHealthBody?.ok === true &&
      masterHealthBody?.error?.code !== "bad_signature",
    `status=${masterHealth.status} code=${masterHealthBody?.error?.code ?? "-"}`,
  );
  const masterPost = await fetch(base + "/v1/upload?name=master.txt", {
    method: "POST",
    headers: { ...primary, "content-type": "text/plain" },
    body: "master-body",
  });
  check(
    "#8 主令牌 POST 带 body 仍可访问 → 201",
    masterPost.status === 201,
    `status=${masterPost.status}`,
  );

  // ---------- 配对申请限速（每 IP 10 次/分） ----------
  let limited = null;
  for (let i = 0; i < 15 && !limited; i++) {
    const resp = await httpJson("POST", "/v1/pair/request", {
      body: { name: `限速-${i}`, platform: "android", publicKey: publicKeyB64 },
    });
    if (resp.status === 429) limited = resp;
  }
  check(
    "POST /v1/pair/request 每 IP 10 次/分 → 429 rate_limited",
    limited?.status === 429 && limited?.data?.error?.code === "rate_limited",
    `status=${limited?.status ?? "未触发"}`,
  );
} catch (err) {
  failures++;
  console.log(`[pairing] FAIL 未捕获异常：${err.stack ?? err.message}`);
} finally {
  await hub.close();
  fs.rmSync(CONFIG_DIR, { recursive: true, force: true });
}

console.log(`[pairing] ${failures === 0 ? "RESULT: PASS" : `RESULT: FAIL (${failures})`}`);
process.exit(failures === 0 ? 0 : 1);
