#!/usr/bin/env node
/**
 * `hubApi` 的超时参数（src/cli/shared.mjs）。
 *
 * 背景（2026-12-13 事故）：`POST /v1/sessions` 是同步的，hub 要真 spawn `pi --mode rpc` 并等
 * ready 才应答，实测 5–6 s。`hubApi` 缺省 5 s ⇒ 慢应答被误判成失败（当时开机拉起整批
 * `skip reason=open_failed`，而服务端会话其实已经建起来）。
 *
 * 两条判据：
 *  1. 慢应答在 `timeoutMs` 内必须拿到 201（**阳性**：放宽超时真能救回慢响应）；
 *  2. 同一慢应答在 `timeoutMs` 之外必须抛（**阴性控制**：证明超时不是恒不触发）。
 *
 * B4（hub 瘦身）后 `src/cli/boot.mjs` 已退役，原先第 3 条「boot 建会话显式传 timeoutMs」的静态
 * 不变量随调用方一起移除；调用方（插件侧启动器）仍应显式传放宽后的超时。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const { hubApi } = await import("../src/cli/shared.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-api-timeout-"));
process.env.PI_HUB_CONFIG_DIR = dir;
fs.writeFileSync(path.join(dir, "token"), "test-token\n", { mode: 0o600 });

const DELAY_MS = 400;
const server = http.createServer((req, res) => {
  setTimeout(() => {
    res.writeHead(201, { "content-type": "application/json" });
    res.end(JSON.stringify({ session: { id: "s1" }, boot: true }));
  }, DELAY_MS);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const ctx = { PORT: port, flag: (_k, d) => d };

// 1. 阳性：timeout 够宽 ⇒ 慢应答也算成功。
const ok = await hubApi(ctx, "POST", "/v1/sessions", { cwd: "/" }, { timeoutMs: 5000 });
check("slow response within timeoutMs → ok", ok.ok && ok.data?.session?.id === "s1", JSON.stringify(ok).slice(0, 120));

// 2. 阴性控制：timeout 太短 ⇒ 必须抛（判据不是恒绿）。
let threw = null;
try {
  await hubApi(ctx, "POST", "/v1/sessions", { cwd: "/" }, { timeoutMs: 50 });
} catch (err) {
  threw = err;
}
check("slow response beyond timeoutMs → throws", threw !== null, threw ? threw.name : "did not throw");

server.close();
fs.rmSync(dir, { recursive: true, force: true });
if (failures) {
  console.error(`\n${failures} FAIL`);
  process.exit(1);
}
console.log("\nall PASS");
