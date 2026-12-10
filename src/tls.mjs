// HTTPS 的接线与自签证书：公网入口（尤其公网 IPv6）不能拿明文 HTTP 跑 ——
// `Authorization: Bearer` 在运营商链路上裸奔，抓到就等于拿到 shell。
//
// 零依赖口径：证书**解析**用 node:crypto（X509Certificate 内置），证书**生成**交给系统 openssl
// （Linux/macOS 自带；没有就如实报 SKIP/78，不自己手搓 ASN.1）。生产部署也可以用别的证书来源
// （Let's Encrypt DNS-01、企业 CA），只要指到 `PI_HUB_TLS_CERT` / `PI_HUB_TLS_KEY` 就行。
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

/** 环境变量名（`hub.env` 里写的也是这两个）。 */
export const TLS_CERT_ENV = "PI_HUB_TLS_CERT";
export const TLS_KEY_ENV = "PI_HUB_TLS_KEY";

const clean = (v) => String(v ?? "").trim();

/**
 * 读 TLS 配置（纯函数，env 由调用方给，便于单测）。
 * 返回 `{ enabled:false }` 或 `{ enabled:true, cert, key, certPath, keyPath, fingerprint256, subject, validTo, selfSigned }`。
 * 配一半就抛错：只给 cert 不给 key 时最可能的后果是「悄悄退回明文」，那比起不来更危险。
 */
export function readTlsConfig(env = process.env) {
  const certPath = clean(env[TLS_CERT_ENV]);
  const keyPath = clean(env[TLS_KEY_ENV]);
  if (!certPath && !keyPath) return { enabled: false };
  if (!certPath || !keyPath) {
    throw new Error(`${TLS_CERT_ENV} 与 ${TLS_KEY_ENV} 必须同时设置（只给一个时不知道该用哪张证书）`);
  }
  for (const [name, p] of [[TLS_CERT_ENV, certPath], [TLS_KEY_ENV, keyPath]]) {
    if (!fs.existsSync(p)) throw new Error(`${name} 指向的文件不存在：${p}`);
  }
  const cert = fs.readFileSync(certPath, "utf8");
  const key = fs.readFileSync(keyPath, "utf8");
  const x = new crypto.X509Certificate(cert);
  return {
    enabled: true,
    cert,
    key,
    certPath,
    keyPath,
    fingerprint256: x.fingerprint256,
    subject: x.subject.replace(/\n+/g, " ").trim(),
    validTo: x.validTo,
    selfSigned: isSelfSigned(x),
  };
}

/** `AA:BB:…`（Node 的 X509Certificate.fingerprint256 口径，与大写 SHA-256 指纹一致）。 */
export function fingerprintOf(pem) {
  return new crypto.X509Certificate(pem).fingerprint256;
}

function isSelfSigned(x509) {
  try {
    // 自签 = 用**自己的公钥**验过签名 + subject 与 issuer 一致。
    // 不能用 checkIssued()：它要求签发者是 CA（`basicConstraints=CA:FALSE` 的叶子证书会被判 false），
    // 而自签叶子证书恰恰不是 CA —— 那一判会把所有自签证书都说成 CA 签发的。
    const norm = (s) => String(s ?? "").replace(/\s+/g, "").toLowerCase();
    return x509.verify(x509.publicKey) && norm(x509.subject) === norm(x509.issuer);
  } catch {
    return false;
  }
}

export function opensslAvailable() {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore", timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

/** 默认落点：`<configDir>/tls/{cert.pem,key.pem}`（与 token/hub.env 同一个 0600 目录）。 */
export function defaultTlsDir(configDir) {
  return path.join(configDir || path.join(os.homedir(), ".config", "pi-hub"), "tls");
}

/** 收集本机所有可写进 SAN 的地址（loopback + 各网卡 v4/v6 + 主机名）。 */
export function localSans({ hostnames = [], ips = [], home = os.homedir() } = {}) {
  const names = new Set(["localhost", os.hostname(), ...hostnames].map(clean).filter(Boolean));
  const addresses = new Set(["127.0.0.1", "::1", ...ips].map(clean).filter(Boolean));
  for (const addrs of Object.values(os.networkInterfaces() ?? {})) {
    for (const a of addrs ?? []) {
      if (!a?.address) continue;
      const addr = String(a.address).split("%")[0];
      if (a.family === "IPv6" && /^fe80:/i.test(addr)) continue; // 链路本地要 scope，塞进 SAN 没意义
      addresses.add(addr);
    }
  }
  return { dns: [...names], ips: [...addresses] };
}

/**
 * 生成自签证书（EC prime256v1 / SHA-256 / 825 天 —— iOS/Android 都接受的上限附近）。
 * 已存在就不覆盖（`force:true` 才重生成）：指纹是 App 的信任锚，无意中换掉会让已配对设备连不上。
 * 返回 `{ certPath, keyPath, fingerprint256, sans, reused }`。
 */
export function initSelfSigned({ dir, force = false, days = 825, sans } = {}) {
  if (!opensslAvailable()) {
    const err = new Error("找不到 openssl：无法生成自签证书。装 openssl，或直接给 PI_HUB_TLS_CERT/PI_HUB_TLS_KEY 指到现成证书");
    err.code = "OPENSSL_MISSING";
    throw err;
  }
  const target = dir || defaultTlsDir();
  const certPath = path.join(target, "cert.pem");
  const keyPath = path.join(target, "key.pem");
  const listed = sans ?? localSans();
  if (!force && fs.existsSync(certPath) && fs.existsSync(keyPath)) {
    return { certPath, keyPath, fingerprint256: fingerprintOf(fs.readFileSync(certPath, "utf8")), sans: listed, reused: true };
  }
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  const san = [
    ...listed.dns.map((d) => `DNS:${d}`),
    ...listed.ips.map((ip) => `IP:${ip}`),
  ].join(",");
  const args = [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-sha256", "-nodes", "-days", String(days),
    "-subj", "/CN=pi-hub",
    "-addext", `subjectAltName=${san}`,
    "-addext", "basicConstraints=critical,CA:FALSE",
    "-addext", "keyUsage=critical,digitalSignature,keyEncipherment",
    "-addext", "extendedKeyUsage=serverAuth",
    "-keyout", keyPath, "-out", certPath,
  ];
  execFileSync("openssl", args, { stdio: ["ignore", "ignore", "pipe"], timeout: 60_000 });
  fs.chmodSync(keyPath, 0o600);
  fs.chmodSync(certPath, 0o644);
  return { certPath, keyPath, fingerprint256: fingerprintOf(fs.readFileSync(certPath, "utf8")), sans: listed, reused: false };
}
