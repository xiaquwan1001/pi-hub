// 设备配对：SSH/TTY 一次性批准 + 设备令牌 + ECDSA 签名校验。
// 协议与存储契约见 docs/archive/pairing/PLAN.md §2/§3。只用 Node 内置模块。
import fs from "node:fs";
import path from "node:path";
import {
  createHash,
  createPublicKey,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
  verify as cryptoVerify,
} from "node:crypto";
import { CONFIG_DIR } from "./config.mjs";

/** 配对码 TTL：5 min。 */
export const PAIR_TTL_MS = 5 * 60 * 1000;
/** 已批准后 token 交付窗口：首次取走后 60 s 内可重取，之后 410。 */
export const PAIR_TOKEN_GRACE_MS = 60 * 1000;
/** 6 位码同时未消费的上限。 */
export const PAIR_MAX_ACTIVE_CODES = 8;
/** 同一码/同一码字串的失败尝试上限（达到即 code_locked）。 */
export const PAIR_CODE_FAILURE_LIMIT = 5;
/** 生成码与兑换的限速：每 IP 每 60 s 最多 10 次。 */
export const PAIR_CODE_RATE_LIMIT = 10;
/** 客户端自生成 token 的形状：32 字节随机 = base64url 43 字符（无填充）。 */
export const PAIR_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
/** 配对申请限速：每 IP 每 60 s 最多 10 次。 */
export const PAIR_RATE_LIMIT = 10;
/**
 * 待批准表上限。公网暴露时 `POST /v1/pair/request` 是**无鉴权**的，
 * 不封顶就等于让任何人往 hub 内存和主机 `pi-hub token --devices` 列表里灌条目。
 * 默认 32（一个人配几台设备远远用不到），可用 `PI_HUB_PAIR_MAX_PENDING` 调。
 */
export const PAIR_MAX_PENDING_DEFAULT = 32;
export const PAIR_RATE_WINDOW_MS = 60 * 1000;
/** 签名时间戳允许偏差：±180 s。 */
export const SIGNATURE_SKEW_MS = 180 * 1000;
/** nonce 去重窗口：10 min。 */
export const NONCE_TTL_MS = 10 * 60 * 1000;
/** lastSeenAt 落盘节流：≥60 s。 */
export const LAST_SEEN_THROTTLE_MS = 60 * 1000;
export const DEVICES_VERSION = 1;
/** 过期很久的 pending 记录从内存里清掉（保留 10 min 供 status 查询到 expired）。 */
const PENDING_GC_MS = 10 * 60 * 1000;

export class PairingError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * 批准动作只允许来自「主机侧的人」：SSH 会话、SSH 的 tty、或主机本地终端。
 * 手机端不跑 SSH 客户端，所以这条判定就是「人在这台机器上」。
 *
 * `force`（CLI `--force`）是**显式**放宽：给无 TTY 的主机侧通道（agent / 无头会话 / 裸管道）。
 * 它只跳过「有终端」这一条，其余防线不变（本机 loopback 管理路由 + 主令牌 + 6 位码 + 5 min TTL）。
 * 默认关；需要时逐次显式加 flag，不落任何持久配置。
 */
export function isTrustedApprovalChannel(env = process.env, stdin = process.stdin, { force = false } = {}) {
  if (force) return true;
  return Boolean(env.SSH_CONNECTION || env.SSH_TTY || stdin?.isTTY === true);
}

/**
 * 是否需要设备签名（PLAN auth-simple §1.3）。
 * 默认 **不需要**：设备 token 只验 sha256；设 `PI_HUB_REQUIRE_SIGNATURE=1` 才回到旧口径
 * （ts/nonce/sig 齐全 + ECDSA 验签）。
 */
export function requireSignature(env = process.env) {
  const raw = String(env.PI_HUB_REQUIRE_SIGNATURE ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

function sha256hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

function headerValue(headers, name) {
  const value = headers?.[name];
  return Array.isArray(value) ? value[0] : value;
}

/** 设备条目对外形状（不含公钥/token hash）。 */
function publicDevice(device) {
  return {
    id: device.id,
    name: device.name,
    platform: device.platform,
    createdAt: device.createdAt,
    lastSeenAt: device.lastSeenAt ?? null,
    revoked: device.revoked === true,
    fingerprintShort: String(device.fingerprint ?? "").slice(0, 16),
  };
}

export { publicDevice };

export class PairingStore {
  constructor({ configDir = CONFIG_DIR, now = () => Date.now(), log = () => {}, maxPending = null } = {}) {
    this.configDir = configDir;
    this.devicesFile = path.join(configDir, "devices.json");
    this.now = now;
    this.log = log;
    /** pairId → 待批准/已批准请求（只在内存，不落盘） */
    this.pending = new Map();
    /** ip → 最近 60 s 内的申请时间戳 */
    this.rate = new Map();
    /** `${deviceId}:${nonce}` → 首次出现时间 */
    this.nonces = new Map();
    /** 6 位码表：code → {code, createdAt, expiresAt, usedAt, failures, deviceId}（只在内存） */
    this.codes = new Map();
    /** 生成码 / 兑换各自的每 IP 限速桶 */
    this.codeRate = new Map();
    this.redeemRate = new Map();
    /** 不存在的码字串的失败计数（防 6 位码暴力枚举）：code → {count, at} */
    this.codeFailures = new Map();
    /** devices.json 按 mtime 重载，外部 revoke/手改也生效 */
    this.cache = { mtimeMs: -1, size: -1, devices: [] };
    const fromEnv = Number(process.env.PI_HUB_PAIR_MAX_PENDING ?? "");
    this.maxPending =
      Number.isFinite(maxPending) && maxPending !== null
        ? maxPending
        : Number.isInteger(fromEnv) && fromEnv > 0
          ? fromEnv
          : PAIR_MAX_PENDING_DEFAULT;
  }

  /** 当前仍在等批准的条目数（已批准/已拒绝/过期的不算）。 */
  pendingCount() {
    let n = 0;
    for (const p of this.pending.values()) if (p.status === "pending" && this.now() <= p.expiresAt) n += 1;
    return n;
  }

  // ---------- 限速 / 清理 ----------

  /** 返回 true 表示该 IP 本轮被限速（调用即计数）。 */
  rateLimited(ip) {
    const now = this.now();
    const key = ip || "unknown";
    const hits = (this.rate.get(key) ?? []).filter((t) => now - t < PAIR_RATE_WINDOW_MS);
    if (hits.length >= PAIR_RATE_LIMIT) {
      this.rate.set(key, hits);
      return true;
    }
    hits.push(now);
    this.rate.set(key, hits);
    return false;
  }

  sweep() {
    const now = this.now();
    for (const [pairId, p] of this.pending) {
      const done = p.status !== "pending" || now > p.expiresAt;
      if (done && now - p.createdAt > PAIR_TTL_MS + PENDING_GC_MS) this.pending.delete(pairId);
    }
  }

  pruneNonces() {
    const now = this.now();
    for (const [key, at] of this.nonces) {
      if (now - at > NONCE_TTL_MS) this.nonces.delete(key);
    }
  }

  // ---------- 配对请求 ----------

  /**
   * 手机端发起配对：只接受 EC P-256 的 SPKI DER 公钥（base64）。
   * 返回 {pairId, code, expiresAt}；expiresAt 为 ISO 时间串（与 /v1/sessions 的 createdAt 一致）。
   */
  createRequest({ name, platform, publicKey }) {
    const deviceName = typeof name === "string" ? name.trim() : "";
    const devicePlatform = typeof platform === "string" ? platform.trim() : "";
    if (!deviceName || deviceName.length > 64) {
      throw new PairingError(400, "invalid_name", "name must be a non-empty string (≤64 chars)");
    }
    if (!devicePlatform || devicePlatform.length > 64) {
      throw new PairingError(400, "invalid_platform", "platform must be a non-empty string (≤64 chars)");
    }
    let key;
    let der;
    try {
      der = Buffer.from(String(publicKey ?? ""), "base64");
      if (!der.length) throw new Error("empty");
      key = createPublicKey({ key: der, format: "der", type: "spki" });
    } catch {
      throw new PairingError(400, "invalid_public_key", "publicKey must be base64 X.509 (SPKI) DER");
    }
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
      throw new PairingError(400, "invalid_public_key", "publicKey must be an EC P-256 key");
    }

    this.sweep();
    if (this.pendingCount() >= this.maxPending) {
      throw new PairingError(
        429,
        "pair_queue_full",
        `too many pending pairing requests (max ${this.maxPending}); approve or deny them first`,
      );
    }
    const now = this.now();
    const pairId = randomUUID();
    let code = null;
    for (let i = 0; i < 20 && !code; i++) {
      const candidate = String(Math.floor(100000 + Math.random() * 900000));
      if (![...this.pending.values()].some((p) => p.code === candidate && p.status === "pending")) code = candidate;
    }
    if (!code) throw new PairingError(503, "pair_code_exhausted", "too many pending pairing requests");

    const expiresAt = now + PAIR_TTL_MS;
    this.pending.set(pairId, {
      pairId,
      code,
      name: deviceName,
      platform: devicePlatform,
      publicKeyPem: key.export({ type: "spki", format: "pem" }),
      fingerprint: sha256hex(der),
      createdAt: now,
      expiresAt,
      status: "pending",
      deviceId: null,
      token: null,
      tokenFirstReadAt: null,
    });
    return { pairId, code, expiresAt: new Date(expiresAt).toISOString() };
  }

  findByCode(code) {
    const needle = String(code ?? "").trim();
    if (!needle) return null;
    let found = null;
    for (const p of this.pending.values()) {
      if (p.code === needle && (!found || p.createdAt > found.createdAt)) found = p;
    }
    return found;
  }

  /** 待批准列表（CLI `pi-hub token --devices`）；activity 时间都是 ISO 串。 */
  listPending() {
    this.sweep();
    const now = this.now();
    return [...this.pending.values()]
      .filter((p) => p.status === "pending" && now <= p.expiresAt)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((p) => ({
        pairId: p.pairId,
        code: p.code,
        name: p.name,
        platform: p.platform,
        createdAt: new Date(p.createdAt).toISOString(),
        expiresAt: new Date(p.expiresAt).toISOString(),
        status: p.status,
      }));
  }

  /** 手机端轮询：token 只交付一次（首取后 60 s 内可重取，之后 410）。 */
  status(pairId) {
    this.sweep();
    const p = this.pending.get(String(pairId ?? ""));
    if (!p) throw new PairingError(404, "unknown_pair", `unknown pairId ${pairId}`);
    const now = this.now();
    if (p.status === "pending") return { status: now > p.expiresAt ? "expired" : "pending" };
    if (p.status === "denied") return { status: "denied" };
    if (p.tokenFirstReadAt === null) p.tokenFirstReadAt = now;
    else if (now - p.tokenFirstReadAt > PAIR_TOKEN_GRACE_MS) {
      throw new PairingError(410, "pair_token_expired", "pairing token was already delivered");
    }
    return { status: "approved", deviceId: p.deviceId, token: p.token, deviceName: p.name };
  }

  /** 批准：生成 deviceId + 32 B token，写 devices.json(0600)，明文 token 只回给调用方一次。 */
  approveCode(code) {
    this.sweep();
    const p = this.findByCode(code);
    if (!p) throw new PairingError(404, "unknown_pair_code", `no pending pairing with code ${code}`);
    if (p.status === "approved") throw new PairingError(409, "already_approved", "pairing was already approved");
    if (p.status === "denied") throw new PairingError(409, "already_denied", "pairing was already denied");
    if (this.now() > p.expiresAt) throw new PairingError(410, "pair_expired", "pairing code expired");

    const now = this.now();
    const token = randomBytes(32).toString("base64url");
    const device = {
      id: randomUUID(),
      name: p.name,
      platform: p.platform,
      publicKeyPem: p.publicKeyPem,
      tokenSha256: sha256hex(token),
      fingerprint: p.fingerprint,
      createdAt: new Date(now).toISOString(),
      lastSeenAt: null,
      revoked: false,
    };
    const devices = this.loadDevices();
    devices.push(device);
    this.saveDevices(devices);

    p.status = "approved";
    p.deviceId = device.id;
    p.token = token;
    p.tokenFirstReadAt = null;
    return { device, token };
  }

  denyCode(code) {
    this.sweep();
    const p = this.findByCode(code);
    if (!p) throw new PairingError(404, "unknown_pair_code", `no pending pairing with code ${code}`);
    if (p.status === "approved") throw new PairingError(409, "already_approved", "pairing was already approved");
    if (p.status === "denied") throw new PairingError(409, "already_denied", "pairing was already denied");
    p.status = "denied";
    return { status: "denied" };
  }

  // ---------- devices.json ----------

  loadDevices() {
    let stat;
    try {
      stat = fs.statSync(this.devicesFile);
    } catch {
      this.cache = { mtimeMs: -1, size: -1, devices: [] };
      return this.cache.devices;
    }
    if (stat.mtimeMs === this.cache.mtimeMs && stat.size === this.cache.size) return this.cache.devices;
    const raw = fs.readFileSync(this.devicesFile, "utf8");
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new PairingError(500, "devices_file_corrupt", `devices.json is not valid JSON: ${this.devicesFile}`);
    }
    const devices = Array.isArray(parsed?.devices) ? parsed.devices : [];
    this.cache = { mtimeMs: stat.mtimeMs, size: stat.size, devices };
    return devices;
  }

  saveDevices(devices) {
    fs.mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
    const data = `${JSON.stringify({ version: DEVICES_VERSION, devices }, null, 2)}\n`;
    const tmp = `${this.devicesFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, this.devicesFile);
    const stat = fs.statSync(this.devicesFile);
    this.cache = { mtimeMs: stat.mtimeMs, size: stat.size, devices };
  }

  listDevices() {
    return this.loadDevices().map(publicDevice);
  }

  /** 按 id 或 name 吊销（name 必须是精确匹配；重名时要求用 id）。 */
  revokeDevice(idOrName) {
    const needle = String(idOrName ?? "").trim();
    if (!needle) throw new PairingError(400, "invalid_device", "device id or name is required");
    const devices = this.loadDevices();
    // id 支持唯一前缀（手机端只显示前 8 位，UI 提示里的就是前缀，别让用户去翻全 id）。
    const byIdExact = devices.find((d) => d.id === needle);
    const byIdPrefix = needle.length >= 6 ? devices.filter((d) => d.id.startsWith(needle)) : [];
    const byName = devices.filter((d) => d.name === needle);
    if (!byIdExact && byIdPrefix.length > 1) {
      throw new PairingError(409, "ambiguous_device", `${byIdPrefix.length} devices match id prefix ${needle}; use more characters`);
    }
    const byId = byIdExact ?? byIdPrefix[0];
    if (!byId && byName.length > 1) {
      throw new PairingError(409, "ambiguous_device", `${byName.length} devices named ${needle}; revoke by id`);
    }
    const device = byId ?? byName[0];
    if (!device) throw new PairingError(404, "unknown_device", `no device matches ${needle}`);
    if (!device.revoked) {
      device.revoked = true;
      device.revokedAt = new Date(this.now()).toISOString();
      this.saveDevices(devices);
    }
    return publicDevice(device);
  }

  /** 设备请求成功后刷新 lastSeenAt（节流 ≥60 s）。 */
  touchDevice(deviceId) {
    const devices = this.loadDevices();
    const device = devices.find((d) => d.id === deviceId);
    if (!device) return;
    const now = this.now();
    const last = device.lastSeenAt ? Date.parse(device.lastSeenAt) : NaN;
    if (Number.isFinite(last) && now - last < LAST_SEEN_THROTTLE_MS) return;
    device.lastSeenAt = new Date(now).toISOString();
    this.saveDevices(devices);
  }

  // ---------- 设备令牌（默认口径，不要求签名） ----------

  /** 按 sha256(token) 恒时比较找设备；找不到返回 null，吊销状态由调用方判定。 */
  findDeviceByToken(token) {
    if (typeof token !== "string" || !token) return null;
    const givenHash = Buffer.from(sha256hex(token), "utf8");
    let device = null;
    for (const candidate of this.loadDevices()) {
      const stored = Buffer.from(String(candidate.tokenSha256 ?? ""), "utf8");
      if (stored.length === givenHash.length && timingSafeEqual(stored, givenHash)) device = candidate;
    }
    return device;
  }

  /**
   * 只验设备 token（sha256 + 未吊销），不看任何 `x-pi-*` 头。
   * @returns {{ok:true, device:object} | {ok:false, code:string, message:string}}
   */
  verifyDeviceToken(token) {
    const device = this.findDeviceByToken(token);
    if (!device) return { ok: false, code: "unauthorized", message: "unknown device token" };
    if (device.revoked === true) {
      return { ok: false, code: "device_revoked", message: `device ${device.name ?? device.id} is revoked` };
    }
    return { ok: true, device };
  }

  // ---------- 设备签名 ----------

  /**
   * 校验设备令牌 + 签名。校验顺序逐字照 PLAN §2：
   * token 命中设备 → 未吊销 → ts 偏差 → nonce 未用 → 公钥验签。
   * @returns {{ok:true, device:object} | {ok:false, code:string, message:string}}
   */
  verifyDeviceSignature({ method = "GET", path: reqPath = "/", headers = {}, rawBody = Buffer.alloc(0), token } = {}) {
    const fail = (code, message) => ({ ok: false, code, message });
    if (!token) return fail("bad_signature", "missing bearer token");

    // token 命中设备：恒时比较 sha256(token) 与落盘的 tokenSha256（不提前 break）。
    const givenHash = Buffer.from(sha256hex(token), "utf8");
    let device = null;
    for (const candidate of this.loadDevices()) {
      const stored = Buffer.from(String(candidate.tokenSha256 ?? ""), "utf8");
      if (stored.length === givenHash.length && timingSafeEqual(stored, givenHash)) device = candidate;
    }
    if (!device) return fail("bad_signature", "unknown device token");

    const deviceId = headerValue(headers, "x-pi-device");
    if (!deviceId || String(deviceId) !== device.id) {
      return fail("bad_signature", "x-pi-device does not match the device token");
    }
    // 吊销检查每次请求都做（不在缓存里短路）
    if (device.revoked === true) return fail("device_revoked", `device ${device.name ?? device.id} is revoked`);

    const tsText = String(headerValue(headers, "x-pi-ts") ?? "");
    if (!/^\d+$/.test(tsText)) return fail("bad_signature", "x-pi-ts must be epoch millis");
    if (Math.abs(this.now() - Number(tsText)) > SIGNATURE_SKEW_MS) {
      return fail("stale_timestamp", "x-pi-ts is outside ±180 s");
    }

    const nonce = String(headerValue(headers, "x-pi-nonce") ?? "");
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) return fail("bad_signature", "x-pi-nonce must be base64url");
    this.pruneNonces();
    const nonceKey = `${device.id}:${nonce}`;
    if (this.nonces.has(nonceKey)) return fail("replay", "nonce was already used");
    this.nonces.set(nonceKey, this.now());

    const signature = String(headerValue(headers, "x-pi-sig") ?? "");
    if (!signature) return fail("bad_signature", "missing x-pi-sig");
    const payload = [
      "PIHUB1",
      String(method).toUpperCase(),
      reqPath,
      tsText,
      nonce,
      sha256hex(rawBody),
    ].join("\n");

    let key;
    try {
      key = createPublicKey(device.publicKeyPem);
    } catch {
      return fail("bad_signature", "stored public key is unreadable");
    }
    let verified = false;
    try {
      verified = cryptoVerify("sha256", Buffer.from(payload, "utf8"), key, Buffer.from(signature, "base64"));
    } catch {
      verified = false;
    }
    if (!verified) return fail("bad_signature", "signature does not verify");
    return { ok: true, device };
  }

  // ---------- 6 位配对码（C1：简化后的默认链路） ----------
  // 与上面的 ECDSA 签名请求协议（legacy）并存：code 链路拿到 token 后只带 Bearer 即可。

  /** 生成码的每 IP 限速（10 次/分）。返回 true 表示本次被限。 */
  codeRateLimited(ip) {
    return this.#windowLimited(this.codeRate, ip);
  }

  /** 兑换的每 IP 限速（10 次/分）。返回 true 表示本次被限。 */
  redeemRateLimited(ip) {
    return this.#windowLimited(this.redeemRate, ip);
  }

  #windowLimited(map, ip) {
    const now = this.now();
    const key = ip || "unknown";
    const hits = (map.get(key) ?? []).filter((t) => now - t < PAIR_RATE_WINDOW_MS);
    if (hits.length >= PAIR_CODE_RATE_LIMIT) {
      map.set(key, hits);
      return true;
    }
    hits.push(now);
    map.set(key, hits);
    return false;
  }

  /** 清掉过期很久的码与失败计数（保留 TTL+10 min，让过期/已用还能回 410/409）。 */
  pruneCodes() {
    const now = this.now();
    for (const [code, record] of this.codes) {
      if (now - record.expiresAt > PENDING_GC_MS) this.codes.delete(code);
    }
    for (const [code, record] of this.codeFailures) {
      if (now - record.at > NONCE_TTL_MS) this.codeFailures.delete(code);
    }
    // 上限兜底：公网/多 IP 刷不出来无限增长的 Map。
    while (this.codeFailures.size > 2048) {
      const first = this.codeFailures.keys().next().value;
      this.codeFailures.delete(first);
    }
  }

  activeCodeCount() {
    const now = this.now();
    let active = 0;
    for (const record of this.codes.values()) {
      if (record.usedAt === null && now <= record.expiresAt) active += 1;
    }
    return active;
  }

  /** 生成 6 位码（字符串，允许前导 0）。返回值只含码与 ISO 过期时间。 */
  createCode() {
    this.pruneCodes();
    const now = this.now();
    if (this.activeCodeCount() >= PAIR_MAX_ACTIVE_CODES) {
      throw new PairingError(
        429,
        "too_many_codes",
        `too many unconsumed pairing codes (max ${PAIR_MAX_ACTIVE_CODES})`,
      );
    }
    let code = null;
    for (let i = 0; i < 50 && !code; i += 1) {
      const candidate = String(randomInt(0, 1_000_000)).padStart(6, "0");
      if (!this.codes.has(candidate)) code = candidate;
    }
    if (!code) throw new PairingError(503, "code_exhausted", "cannot allocate a pairing code");
    const record = {
      code,
      createdAt: now,
      expiresAt: now + PAIR_TTL_MS,
      usedAt: null,
      failures: 0,
      deviceId: null,
    };
    this.codes.set(code, record);
    return { code, expiresAt: new Date(record.expiresAt).toISOString() };
  }

  /** 不存在的码字串的失败计数（加一后返回当前值）。 */
  noteCodeFailure(code) {
    const now = this.now();
    const record = this.codeFailures.get(code) ?? { count: 0, at: now };
    record.count += 1;
    record.at = now;
    this.codeFailures.set(code, record);
    return record.count;
  }

  /**
   * 手机兑换：客户端自己生成 32 B token，服务端只存 `tokenSha256`，响应不回显 token。
   * 校验顺序逐字按 PLAN §1.2；成功即单次消费（重放同一码 → 409 code_used）。
   * 失败尝试计到该码上（存在则 record.failures，不存在按码字串计数），≥5 → 429 code_locked。
   * @returns {{ok:true, deviceId:string, deviceName:string}}
   */
  claimCode({ code, name, platform, token } = {}) {
    this.pruneCodes();
    const now = this.now();
    const needle = typeof code === "string" ? code.trim() : "";
    const wellFormed = /^\d{6}$/.test(needle);
    const record = wellFormed ? (this.codes.get(needle) ?? null) : null;

    // 400 级校验失败也计入该码的失败次数（防对单个已知码刷字段）。
    const reject = (status, errorCode, message) => {
      if (record) record.failures += 1;
      else if (wellFormed) this.noteCodeFailure(needle);
      throw new PairingError(status, errorCode, message);
    };

    const deviceName = typeof name === "string" ? name.trim() : "";
    const devicePlatform = typeof platform === "string" ? platform.trim() : "";
    const deviceToken = typeof token === "string" ? token : "";

    // 1. name / platform
    if (!deviceName || deviceName.length > 64) {
      reject(400, "invalid_name", "name must be a non-empty string (≤64 chars)");
    }
    if (!devicePlatform || devicePlatform.length > 64) {
      reject(400, "invalid_platform", "platform must be a non-empty string (≤64 chars)");
    }
    // 2. token：必须由客户端生成 32 B（base64url 43 字符）
    if (!PAIR_TOKEN_RE.test(deviceToken)) {
      reject(400, "invalid_token", "token must be 32 random bytes as base64url (43 chars)");
    }
    // 3. code 形状
    if (!wellFormed) throw new PairingError(400, "invalid_code", "code must be 6 digits");

    // 4. 码状态
    if (!record) {
      const failures = this.noteCodeFailure(needle);
      if (failures >= PAIR_CODE_FAILURE_LIMIT) {
        throw new PairingError(429, "code_locked", "too many failed attempts for this code");
      }
      throw new PairingError(401, "invalid_code", "unknown pairing code");
    }
    if (record.usedAt !== null) throw new PairingError(409, "code_used", "pairing code was already used");
    if (now > record.expiresAt) throw new PairingError(410, "code_expired", "pairing code expired");

    // 5. 失败次数锁定
    if (record.failures >= PAIR_CODE_FAILURE_LIMIT) {
      throw new PairingError(429, "code_locked", "pairing code is locked after too many failed attempts");
    }

    // 6. 成功：写设备（只存 tokenSha256；publicKeyPem 只有 legacy 签名协议才写），码立刻作废
    const device = {
      id: randomUUID(),
      name: deviceName,
      platform: devicePlatform,
      tokenSha256: sha256hex(deviceToken),
      source: "code",
      createdAt: new Date(now).toISOString(),
      lastSeenAt: null,
      revoked: false,
    };
    const devices = this.loadDevices();
    devices.push(device);
    this.saveDevices(devices);

    record.usedAt = now;
    record.deviceId = device.id;
    this.codeFailures.delete(needle);
    return { ok: true, deviceId: device.id, deviceName: device.name };
  }
}
