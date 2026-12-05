// 一次性登录码（PLAN M4）：主机 TTY 生成、2 min TTL、单次消费、可选 meta（如 UA hash）绑定。
// 纯模块：零依赖、不碰 HTTP；只用 node: 内置模块。接线见 W1（src/server.mjs 的 /v1/web/otp）。
import { createHash, randomBytes } from "node:crypto";

/** Crockford base32：去掉 I/L/O/U，避免 0/O、1/I/L 认错。 */
export const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const OTP_CODE_LENGTH = 8;
/** 展示为 XXXX-XXXX。 */
export const OTP_CODE_GROUP = 4;
export const OTP_TTL_MS = 2 * 60 * 1000;
export const OTP_MAX_FAILURES = 5;
export const OTP_MAX_ENTRIES = 64;

const ALPHABET_SET = new Set(CROCKFORD_ALPHABET);

function sha256hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * 用户输入 → 内部码：去掉 `-` 与空白、转大写。
 * 不做 0/O、1/I/L 的模糊映射：字符集外的输入直接当未知码处理，避免把错码猜成对码。
 */
export function normalizeOtpCode(input) {
  if (typeof input !== "string") return "";
  return input.replace(/[\s-]/g, "").toUpperCase();
}

/** 内部码 → 展示形式 XXXX-XXXX。 */
export function formatOtpCode(code) {
  const normalized = normalizeOtpCode(code);
  const groups = [];
  for (let i = 0; i < normalized.length; i += OTP_CODE_GROUP) {
    groups.push(normalized.slice(i, i + OTP_CODE_GROUP));
  }
  return groups.join("-");
}

/** 8 位 Crockford base32：每字节 % 32（256 是 32 的整数倍，无取模偏置）→ 40 bit 随机码。 */
function generateCode() {
  const bytes = randomBytes(OTP_CODE_LENGTH);
  let code = "";
  for (const byte of bytes) code += CROCKFORD_ALPHABET[byte % 32];
  return code;
}

function isValidCode(normalized) {
  if (normalized.length !== OTP_CODE_LENGTH) return false;
  for (const char of normalized) if (!ALPHABET_SET.has(char)) return false;
  return true;
}

function sameValue(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** 绑定键全部命中才算通过；记录有绑定但调用方没给 meta → 拒绝（fail closed）。 */
function metaMatches(bound, provided) {
  const keys = Object.keys(bound ?? {});
  if (keys.length === 0) return true;
  if (provided === null || typeof provided !== "object") return false;
  return keys.every((key) => sameValue(bound[key], provided[key]));
}

/**
 * 内存态 OTP 存储。内部只留 sha256(code) 与元数据，明文码仅在 `create()` 返回值里出现一次。
 * 淘汰口径：先删已过期，再按插入顺序（最旧）删到 maxEntries 以内。
 */
export function createOtpStore({
  now = Date.now,
  ttlMs = OTP_TTL_MS,
  maxFailures = OTP_MAX_FAILURES,
  maxEntries = OTP_MAX_ENTRIES,
} = {}) {
  /** sha256(code) → { id, createdAt, expiresAt, usedAt, failures, meta }，Map 插入顺序即生成顺序。 */
  const entries = new Map();
  let seq = 0;

  function prune() {
    const at = now();
    let removed = 0;
    for (const [hash, record] of entries) {
      if (at >= record.expiresAt) {
        entries.delete(hash);
        removed += 1;
      }
    }
    return removed;
  }

  function enforceMaxEntries(keepHash) {
    prune();
    while (entries.size > maxEntries) {
      let victim = null;
      for (const hash of entries.keys()) {
        if (hash !== keepHash) {
          victim = hash;
          break;
        }
      }
      if (victim === null) break;
      entries.delete(victim);
    }
  }

  /** 生成一次性码。返回值里的 `code` 是明文展示形式，只此一次。 */
  function create({ meta = {} } = {}) {
    const code = generateCode();
    const hash = sha256hex(code);
    const createdAt = now();
    seq += 1;
    const record = {
      id: `otp_${seq.toString(36)}${randomBytes(4).toString("hex")}`,
      createdAt,
      expiresAt: createdAt + ttlMs,
      usedAt: null,
      failures: 0,
      meta: { ...meta },
    };
    entries.set(hash, record);
    enforceMaxEntries(hash);
    return { id: record.id, code: formatOtpCode(code), expiresAt: record.expiresAt };
  }

  /**
   * 兑换。reason 取值：`unknown`（不存在/格式非法）、`used`、`expired`、
   * `too_many`（该码失败次数用尽，码作废）、`meta_mismatch`（绑定不符，计入 failures）。
   */
  function redeem(code, { meta } = {}) {
    const normalized = normalizeOtpCode(code);
    if (!isValidCode(normalized)) return { ok: false, reason: "unknown" };
    const record = entries.get(sha256hex(normalized));
    if (!record) return { ok: false, reason: "unknown" };
    if (record.failures >= maxFailures) return { ok: false, reason: "too_many" };
    if (record.usedAt !== null) return { ok: false, reason: "used" };
    if (now() >= record.expiresAt) return { ok: false, reason: "expired" };
    if (!metaMatches(record.meta, meta)) {
      record.failures += 1;
      return { ok: false, reason: record.failures >= maxFailures ? "too_many" : "meta_mismatch" };
    }
    record.usedAt = now();
    return { ok: true, meta: { ...record.meta }, expiresAt: record.expiresAt };
  }

  /** 管理视图：不含明文码、不含 hash。 */
  function list() {
    const at = now();
    return [...entries.values()].map((record) => ({
      id: record.id,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      usedAt: record.usedAt,
      failures: record.failures,
      expired: at >= record.expiresAt,
      meta: { ...record.meta },
    }));
  }

  return { create, redeem, list, prune };
}
