#!/usr/bin/env node
// K1 版本错配可见性（ops-stability-r1 lane V）：health 四字段 + 纯函数矩阵 + 5 s 缓存。
// 隔离：临时 PI_HUB_CONFIG_DIR / PI_HUB_WEB_ROOT / uploads；只监听 127.0.0.1:0。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-version-skew-"));
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
process.env.PI_HUB_WEB_ROOT = path.join(tmp, "webroot");
fs.mkdirSync(path.join(process.env.PI_HUB_WEB_ROOT, "dist"), { recursive: true });

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const {
  readPackageVersion,
  readWebAssetsVersion,
  versionSkewInfo,
  versionSkewSnapshot,
} = await import("../src/admin.mjs");
const { HUB_VERSION } = await import("../src/update-check.mjs");
const { createHubServer } = await import("../src/server.mjs");

// ---------- 1) 纯函数：读版本 ----------
const pkg = path.join(tmp, "pkg.json");
fs.writeFileSync(pkg, JSON.stringify({ name: "x", version: "1.2.3" }));
check("readPackageVersion 读到 version", readPackageVersion(pkg) === "1.2.3");
fs.writeFileSync(pkg, JSON.stringify({ name: "x" }));
check("readPackageVersion 缺 version → null", readPackageVersion(pkg) === null);
fs.writeFileSync(pkg, "not json");
check("readPackageVersion 坏 JSON → null（不抛）", readPackageVersion(pkg) === null);

const distA = path.join(tmp, "webroot", "dist");
fs.writeFileSync(path.join(distA, ".build.json"), JSON.stringify({ version: "aaaa" }));
check("readWebAssetsVersion 从 webRoot/dist 读", readWebAssetsVersion(process.env.PI_HUB_WEB_ROOT) === "aaaa");
check("readWebAssetsVersion 直接传 dist 也认", readWebAssetsVersion(distA) === "aaaa");
fs.writeFileSync(path.join(distA, ".build.json"), JSON.stringify({ files: {} }));
check("readWebAssetsVersion 缺 version → null", readWebAssetsVersion(distA) === null);
fs.rmSync(path.join(distA, ".build.json"));
check("readWebAssetsVersion 无 .build.json → null", readWebAssetsVersion(process.env.PI_HUB_WEB_ROOT) === null);

// ---------- 2) 纯函数：skew 矩阵（任一无值不造假警） ----------
const cases = [
  [{ version: "1.0.0", installedVersion: "1.0.0" }, false, "同版本"],
  [{ version: "1.0.0", installedVersion: "1.1.0" }, true, "磁盘更新未重启"],
  [{ version: "1.0.0", installedVersion: null }, false, "磁盘读不到"],
  [{ version: null, installedVersion: "1.1.0" }, false, "进程版本缺"],
  [{ version: "1.0.0", installedVersion: "" }, false, "空串不猜"],
];
for (const [input, expected, label] of cases) {
  check(`versionSkew ${label} = ${expected}`, versionSkewInfo(input).versionSkew === expected);
}
const assetCases = [
  [{ assetsAtBoot: "a", assetsNow: "a" }, false, "资产未变"],
  [{ assetsAtBoot: "a", assetsNow: "b" }, true, "启动后 dist 被换"],
  [{ assetsAtBoot: null, assetsNow: "b" }, false, "启动时无 dist"],
  [{ assetsAtBoot: "a", assetsNow: null }, false, "dist 被删"],
];
for (const [input, expected, label] of assetCases) {
  check(`webAssetsSkew ${label} = ${expected}`, versionSkewInfo(input).webAssetsSkew === expected);
}
// 唯一快照实现（/v1/health 与 /v1/admin/status.service 共用）：正控 + 无资产读数回落阴控
const snap = versionSkewSnapshot({ version: "1.0.0", installedVersion: "1.1.0", assetsAtBoot: "a", assetsNow: "b" });
check(
  "versionSkewSnapshot 透传 assetsNow 且两项 skew 同判",
  snap.versionSkew === true && snap.webAssetsSkew === true && snap.webAssetsVersion === "b" && snap.installedVersion === "1.1.0",
  JSON.stringify(snap),
);
const snapBare = versionSkewSnapshot({ version: "1.0.0", installedVersion: "1.0.0" });
check(
  "versionSkewSnapshot 无资产读数 → webAssetsVersion=null / skew=false",
  snapBare.webAssetsVersion === null && snapBare.webAssetsSkew === false && snapBare.versionSkew === false,
  JSON.stringify(snapBare),
);

// ---------- 3) 集成：health 四字段 ----------
// 先落盘启动版本，再创建 hub（assetsAtBoot 在 createHubServer 时读）。
fs.writeFileSync(path.join(distA, ".build.json"), JSON.stringify({ version: "boot-1" }));
const hub = createHubServer();
const addr = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${addr.port}`;
const health = async () => (await fetch(`${base}/v1/health`, { headers: { authorization: `Bearer ${hub.token}` } })).json();
const adminStatus = async () => (await fetch(`${base}/v1/admin/status`, { headers: { authorization: `Bearer ${hub.token}` } })).json();
const sameK1 = (h, a) =>
  a.service?.installedVersion === h.installedVersion &&
  a.service?.versionSkew === h.versionSkew &&
  a.service?.webAssetsVersion === h.webAssetsVersion &&
  a.service?.webAssetsSkew === h.webAssetsSkew;
const k1Detail = (h, a) =>
  `health=${JSON.stringify({ installedVersion: h.installedVersion, versionSkew: h.versionSkew, webAssetsVersion: h.webAssetsVersion, webAssetsSkew: h.webAssetsSkew })} admin.service=${JSON.stringify(a.service ?? null)}`;
try {
  const first = await health();
  // protocol-r2：/v1/health 回协议版本（真源 protocol/endpoints.json），客户端据此判断契约能力。
  const contractVersion = JSON.parse(fs.readFileSync(new URL("../../pi-hub-protocol/endpoints.json", import.meta.url), "utf8"))
    .protocolVersion;
  check(
    "health.protocolVersion = 契约 protocolVersion",
    first.protocolVersion === contractVersion,
    `health=${first.protocolVersion} 契约=${contractVersion}`,
  );
  check("health 有 installedVersion（string）", typeof first.installedVersion === "string", String(first.installedVersion));
  check("health 有 versionSkew（boolean）", typeof first.versionSkew === "boolean", String(first.versionSkew));
  check("health versionSkew = 进程版本 ≠ 磁盘版本", first.versionSkew === (HUB_VERSION !== first.installedVersion));
  check("health 有 webAssetsVersion（string|null）", first.webAssetsVersion === null || typeof first.webAssetsVersion === "string", String(first.webAssetsVersion));
  check("health 有 webAssetsSkew（boolean）", typeof first.webAssetsSkew === "boolean", String(first.webAssetsSkew));
  // 同名同义两答案回归（audit-20261224 D2）：admin.service 的 K1 四字段必须与 health 逐字段相等（正控在 boot 版本）
  const firstAdmin = await adminStatus();
  check("admin.service K1 字段与 health 同答（boot）", sameK1(first, firstAdmin), k1Detail(first, firstAdmin));

  // 启动后改 dist：5 s 缓存过期后 skew 变 true（缓存期内仍 false 是预期）
  fs.writeFileSync(path.join(distA, ".build.json"), JSON.stringify({ version: "boot-2" }));
  const changedAt = Date.now();
  const immediate = await health();
  check("启动后立刻改 dist：缓存期内不抖（webAssetsSkew=false）", immediate.webAssetsSkew === false, String(immediate.webAssetsSkew));
  await new Promise((r) => setTimeout(r, Math.max(0, 5200 - (Date.now() - changedAt))));
  const later = await health();
  check("5 s 后 webAssetsSkew=true", later.webAssetsSkew === true, String(later.webAssetsSkew));
  const laterAdmin = await adminStatus();
  check("admin.service K1 字段与 health 同答（dist 换版后）", sameK1(later, laterAdmin), k1Detail(later, laterAdmin));
} finally {
  await hub.close().catch(() => {});
}

// ---------- 4) 无 dist：webAssetsVersion=null 且不误报 ----------
const bare = path.join(tmp, "bare");
fs.mkdirSync(bare, { recursive: true });
process.env.PI_HUB_WEB_ROOT = bare;
const hub2 = createHubServer();
const addr2 = await hub2.listen({ port: 0, host: "127.0.0.1" });
try {
  const body = await (await fetch(`http://127.0.0.1:${addr2.port}/v1/health`, { headers: { authorization: `Bearer ${hub2.token}` } })).json();
  check("无 dist：webAssetsVersion=null", body.webAssetsVersion === null, String(body.webAssetsVersion));
  check("无 dist：webAssetsSkew=false", body.webAssetsSkew === false, String(body.webAssetsSkew));
  const bodyAdmin = await (await fetch(`http://127.0.0.1:${addr2.port}/v1/admin/status`, { headers: { authorization: `Bearer ${hub2.token}` } })).json();
  check("无 dist：admin.service K1 字段与 health 同答", sameK1(body, bodyAdmin), k1Detail(body, bodyAdmin));
} finally {
  await hub2.close().catch(() => {});
}

console.log(`\nVERSION-SKEW: ${failures === 0 ? "OK" : `FAIL (${failures})`}`);
process.exit(failures === 0 ? 0 : 1);
