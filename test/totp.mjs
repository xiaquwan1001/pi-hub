#!/usr/bin/env node
// TOTP（RFC 6238 / RFC 4226 / RFC 4648）模块测试。纯函数，无网络、无临时目录。
// 向量来自 RFC 6238 附录 B（SHA1 种子 = ASCII "12345678901234567890"）。
import {
  base32Decode,
  base32Encode,
  hotp,
  otpauthUri,
  totp,
  verifyTotp,
} from "../src/totp.mjs";

let failures = 0;
function check(name, ok, detail = "") {
  if (!ok) failures++;
  console.log(`[totp] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

const RFC_SEED = Buffer.from("12345678901234567890", "ascii");
const RFC_SEED_BASE32 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

// ---------- RFC 6238 附录 B：SHA1 的 8 位码 ----------
const RFC_VECTORS = [
  { time: 59, expected: "94287082" },
  { time: 1111111109, expected: "07081804" },
  { time: 1234567890, expected: "89005924" },
  { time: 2000000000, expected: "69279037" },
];
for (const vector of RFC_VECTORS) {
  const code = totp(RFC_SEED, { now: vector.time * 1000, digits: 8 });
  check(
    `RFC 6238 向量 T=${vector.time} → ${vector.expected}`,
    code === vector.expected,
    `实际 ${code}`,
  );
}

// ---------- base32（RFC 4648 §10 的 "foobar" 向量 + 往返） ----------
check(
  "base32 编码 RFC_SEED",
  base32Encode(RFC_SEED) === RFC_SEED_BASE32,
  base32Encode(RFC_SEED),
);
check("base32 解码 RFC_SEED", base32Decode(RFC_SEED_BASE32).equals(RFC_SEED));
check(
  "base32 解码容忍小写/空格/无填充",
  base32Decode(" gezd gnbv gy3t qojq gezd gnbv gy3t qojq ").equals(RFC_SEED),
);
for (const length of [1, 5, 10, 20, 32]) {
  const raw = Buffer.from(Array.from({ length }, (_, index) => (index * 37 + 11) & 0xff));
  check(`base32 往返 length=${length}`, base32Decode(base32Encode(raw)).equals(raw));
}
let rejected = false;
try {
  base32Decode("GEZD!!");
} catch {
  rejected = true;
}
check("base32 非法字符抛错", rejected);

// ---------- 6 位码生成/校验 + ±窗口 ----------
const NOW = RFC_VECTORS[0].time * 1000; // 59 s
const code6 = totp(RFC_SEED, { now: NOW });
check("6 位码格式", /^\d{6}$/.test(code6), code6);
check("6 位码可校验（同一时刻）", verifyTotp(RFC_SEED, code6, { now: NOW }) === true);

const previousStepCode = totp(RFC_SEED, { now: NOW - 30 * 1000 });
check("±1 步窗口：上一步码通过", verifyTotp(RFC_SEED, previousStepCode, { now: NOW, window: 1 }) === true);
const nextStepCode = totp(RFC_SEED, { now: NOW + 30 * 1000 });
check("±1 步窗口：下一步码通过", verifyTotp(RFC_SEED, nextStepCode, { now: NOW, window: 1 }) === true);
check(
  "窗口收紧为 0 时上一步码被拒",
  verifyTotp(RFC_SEED, previousStepCode, { now: NOW, window: 0 }) === false,
);
const outOfWindowCode = totp(RFC_SEED, { now: NOW + 3 * 30 * 1000 });
check(
  "窗口外（+3 步）拒绝",
  verifyTotp(RFC_SEED, outOfWindowCode, { now: NOW, window: 1 }) === false,
);
check("错误码拒绝", verifyTotp(RFC_SEED, "000000", { now: NOW, window: 0 }) === false);
check("非数字/长度不符拒绝", verifyTotp(RFC_SEED, "12345", { now: NOW }) === false);
check(
  "换密钥后拒绝",
  verifyTotp(Buffer.from("another-secret-value"), code6, { now: NOW }) === false,
);

// ---------- 步号去重（防重放） ----------
const usedCounters = new Set();
check(
  "首次使用记录步号",
  verifyTotp(RFC_SEED, previousStepCode, { now: NOW, usedCounters }) === true &&
    usedCounters.has(Math.floor((NOW - 30 * 1000) / 1000 / 30)),
);
check(
  "同一步号重放拒绝",
  verifyTotp(RFC_SEED, previousStepCode, { now: NOW, usedCounters }) === false,
);
check(
  "另一步号不受影响",
  verifyTotp(RFC_SEED, nextStepCode, { now: NOW, usedCounters }) === true,
);

// ---------- HOTP 直接调用 ----------
check(
  "HOTP counter=1（RFC 4226 附录 D）",
  hotp(RFC_SEED, 1) === "287082",
  hotp(RFC_SEED, 1),
);
check("HOTP 与 totp 步号一致", hotp(RFC_SEED, Math.floor(NOW / 1000 / 30)) === code6);

// ---------- otpauth URI ----------
const uri = otpauthUri({ issuer: "pi-hub", account: "me@example.com", secret: RFC_SEED });
const parsed = new URL(uri);
check("otpauth URI scheme/host", uri.startsWith("otpauth://totp/"), uri);
check(
  "otpauth URI label 带 issuer:account",
  decodeURIComponent(parsed.pathname.replace(/^\//, "")) === "pi-hub:me@example.com",
  parsed.pathname,
);
check("otpauth URI secret 为无填充 base32", parsed.searchParams.get("secret") === RFC_SEED_BASE32);
check("otpauth URI 参数", parsed.searchParams.get("issuer") === "pi-hub" &&
  parsed.searchParams.get("algorithm") === "SHA1" &&
  parsed.searchParams.get("digits") === "6" &&
  parsed.searchParams.get("period") === "30");
check(
  "otpauth URI 接受 base32 字符串密钥",
  otpauthUri({ issuer: "pi-hub", account: "a", secret: ` ${RFC_SEED_BASE32.toLowerCase()} ` }).includes(
    `secret=${RFC_SEED_BASE32}`,
  ),
);

console.log(`[totp] ${failures === 0 ? "RESULT: PASS" : `RESULT: FAIL (${failures})`}`);
process.exit(failures === 0 ? 0 : 1);
