// TOTP 2FA：RFC 6238（HOTP 见 RFC 4226）+ RFC 4648 base32。只用 node 内置模块。
// 用途边界见 docs/archive/auth-multi/PLAN.md M5：cookie/密码类登录的第二因子。
import { createHmac, timingSafeEqual } from "node:crypto";

/** 默认时间步长与位数（RFC 6238 推荐的 SHA1 口径）。 */
export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
/** 默认允许 ±1 个时间步（30 s）的时钟漂移。 */
export const TOTP_WINDOW = 1;

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/**
 * RFC 4648 base32 编码，输出大写、**不加 `=` 填充**（otpauth URI 的惯例）。
 */
export function base32Encode(buffer) {
  const data = Buffer.from(buffer ?? Buffer.alloc(0));
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of data) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/**
 * RFC 4648 base32 解码。容忍小写、空格/换行/连字符分隔、缺失或多余的 `=` 填充。
 * 非法字符或残缺的尾位（非 8/5 的整数倍且剩余位非零）抛错，避免静默解出错误密钥。
 */
export function base32Decode(text) {
  const cleaned = String(text ?? "")
    .replace(/[\s-]/g, "")
    .replace(/=+$/g, "")
    .toUpperCase();
  const bytes = [];
  let bits = 0;
  let value = 0;
  for (const char of cleaned) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) throw new Error(`base32Decode: 非法字符 ${JSON.stringify(char)}`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  // 剩下的不足 8 位必须是零，否则说明字符串被截断。
  if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) {
    throw new Error("base32Decode: 尾部填充位非零（输入被截断）");
  }
  return Buffer.from(bytes);
}

/** 时间 → 时间步号（RFC 6238 §4.2: T = floor((now - T0) / X)，T0 = 0）。 */
function counterAt(nowMs, stepSeconds) {
  return Math.floor(nowMs / 1000 / stepSeconds);
}

function normalizeDigits(digits) {
  const value = digits ?? TOTP_DIGITS;
  if (!Number.isInteger(value) || value < 6 || value > 10) {
    throw new Error(`digits 必须是 6..10 的整数，收到 ${digits}`);
  }
  return value;
}

/**
 * HOTP（RFC 4226 §5.3）：HMAC-SHA1 + 动态截断，返回补零后的字符串码。
 */
export function hotp(secretBuffer, counter, digits = TOTP_DIGITS) {
  const place = normalizeDigits(digits);
  if (!Number.isSafeInteger(counter) || counter < 0) {
    throw new Error(`counter 必须是非负整数，收到 ${counter}`);
  }
  const secret = Buffer.from(secretBuffer ?? Buffer.alloc(0));
  if (secret.length === 0) throw new Error("HOTP 密钥不能为空");
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac("sha1", secret).update(message).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const binary =
    ((mac[offset] & 0x7f) << 24) |
    ((mac[offset + 1] & 0xff) << 16) |
    ((mac[offset + 2] & 0xff) << 8) |
    (mac[offset + 3] & 0xff);
  return String(binary % 10 ** place).padStart(place, "0");
}

/** TOTP（RFC 6238）：按当前时间取 TOTP 码。 */
export function totp(secretBuffer, { now = Date.now(), step = TOTP_STEP_SECONDS, digits = TOTP_DIGITS } = {}) {
  return hotp(secretBuffer, counterAt(now, step), digits);
}

function safeCodeEqual(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * 校验 TOTP 码：默认 ±window 个时间步（±30 s），命中后拒绝已被用过的步号。
 * `usedCounters` 传 Set/Map 由调用方持有（落盘或进程内），命中时会写入当前步号。
 */
export function verifyTotp(
  secretBuffer,
  code,
  { now = Date.now(), step = TOTP_STEP_SECONDS, digits = TOTP_DIGITS, window = TOTP_WINDOW, usedCounters } = {},
) {
  const given = String(code ?? "").replace(/[\s-]/g, "");
  const place = normalizeDigits(digits);
  if (!new RegExp(`^\\d{${place}}$`).test(given)) return false;
  const current = counterAt(now, step);
  for (let offset = -window; offset <= window; offset++) {
    const counter = current + offset;
    if (counter < 0) continue;
    if (!safeCodeEqual(given, hotp(secretBuffer, counter, place))) continue;
    if (usedCounters?.has?.(counter)) return false;
    usedCounters?.add?.(counter);
    return true;
  }
  return false;
}

/**
 * `otpauth://totp/...` 配置 URI（Key URI Format），供二维码/手工录入使用。
 * `secret` 接受 base32 字符串或 Buffer（自动编码）。
 */
export function otpauthUri({ issuer, account, secret, digits = TOTP_DIGITS, step = TOTP_STEP_SECONDS }) {
  if (!issuer || !account) throw new Error("otpauthUri: issuer 与 account 必填");
  const encoded =
    typeof secret === "string" ? base32Encode(base32Decode(secret)) : base32Encode(secret ?? Buffer.alloc(0));
  if (!encoded) throw new Error("otpauthUri: secret 不能为空");
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const params = new URLSearchParams({
    secret: encoded,
    issuer,
    algorithm: "SHA1",
    digits: String(digits),
    period: String(step),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}
