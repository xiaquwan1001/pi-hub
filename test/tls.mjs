#!/usr/bin/env node
// src/tls.mjs 单测：配置读取的失败口径 + 指纹口径 + 自签生成（没 openssl 就诚实 SKIP）。
// 为什么钉：TLS 配错时最坏的结果不是「起不来」，而是「悄悄退回明文」——那等于把 Bearer 令牌
// 摆在运营商链路上。所以「只配一半必须抛错」这条要有机检。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fingerprintOf, initSelfSigned, localSans, opensslAvailable, readTlsConfig } from "../src/tls.mjs";

let failures = 0;
let skips = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (err) {
    failures += 1;
    console.log(`FAIL ${name} — ${err.message}`);
  }
}
function skip(name, why) {
  skips += 1;
  console.log(`SKIP ${name} — ${why}`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-tls-"));
const hasOpenssl = opensslAvailable();

check("没配 ⇒ { enabled:false }（不抛错）", () => {
  assert.deepEqual(readTlsConfig({}), { enabled: false });
  assert.deepEqual(readTlsConfig({ PI_HUB_TLS_CERT: "  ", PI_HUB_TLS_KEY: "" }), { enabled: false });
});

check("只配一半 ⇒ 抛错（不许静默退回明文）", () => {
  assert.throws(() => readTlsConfig({ PI_HUB_TLS_CERT: "/tmp/x.pem" }), /必须同时设置/);
  assert.throws(() => readTlsConfig({ PI_HUB_TLS_KEY: "/tmp/x.key" }), /必须同时设置/);
});

check("指到不存在的文件 ⇒ 抛错并点名环境变量", () => {
  assert.throws(() => readTlsConfig({ PI_HUB_TLS_CERT: "/nope/c.pem", PI_HUB_TLS_KEY: "/nope/k.key" }), /PI_HUB_TLS_CERT/);
});

check("localSans 收本机 IP 与主机名、甩掉链路本地", () => {
  const sans = localSans({ hostnames: ["hub.example.com"], ips: ["203.0.113.9"] });
  assert.equal(sans.dns.includes("localhost"), true);
  assert.equal(sans.dns.includes("hub.example.com"), true);
  assert.equal(sans.ips.includes("127.0.0.1"), true);
  assert.equal(sans.ips.includes("::1"), true);
  assert.equal(sans.ips.includes("203.0.113.9"), true);
  assert.equal(sans.ips.some((ip) => /^fe80:/i.test(ip)), false, "链路本地地址不该进 SAN");
});

if (!hasOpenssl) {
  skip("自签证书生成 + 指纹口径", "本机没有 openssl");
} else {
  const dir = path.join(tmp, "tls");
  let out = null;
  check("initSelfSigned 生成证书，指纹与 openssl 逐字一致", () => {
    out = initSelfSigned({ dir, sans: { dns: ["localhost"], ips: ["127.0.0.1", "::1"] } });
    assert.equal(fs.existsSync(out.certPath), true);
    assert.equal(fs.existsSync(out.keyPath), true);
    assert.equal(fs.statSync(out.keyPath).mode & 0o777, 0o600, "私钥必须 0600");
    const ours = out.fingerprint256;
    const theirs = execFileSync(
      "openssl",
      ["x509", "-in", out.certPath, "-noout", "-fingerprint", "-sha256"],
      { encoding: "utf8" },
    ).trim().replace(/^.*?=/, "");
    assert.equal(ours.toUpperCase(), theirs.toUpperCase());
    assert.match(ours, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/i);
  });

  check("initSelfSigned 重跑不覆盖（指纹是 App 的信任锚）", () => {
    const again = initSelfSigned({ dir });
    assert.equal(again.reused, true);
    assert.equal(again.fingerprint256, out.fingerprint256);
  });

  check("readTlsConfig 能读这对证书并判出 selfSigned", () => {
    const cfg = readTlsConfig({ PI_HUB_TLS_CERT: out.certPath, PI_HUB_TLS_KEY: out.keyPath });
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.selfSigned, true);
    assert.equal(cfg.fingerprint256, out.fingerprint256);
    assert.equal(fingerprintOf(fs.readFileSync(out.certPath, "utf8")), out.fingerprint256);
  });

  check("--force 重生成会换指纹（调用方必须提示已配对设备要重配）", () => {
    const forced = initSelfSigned({ dir, force: true });
    assert.equal(forced.reused, false);
    assert.notEqual(forced.fingerprint256, out.fingerprint256);
  });
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures === 0 ? `TLS: OK${skips ? ` (${skips} SKIP)` : ""}` : `TLS: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
