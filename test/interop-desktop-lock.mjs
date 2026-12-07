#!/usr/bin/env node
// 互操作：hub 占住会话时，**加载了 session-lock 扩展的 pi**（= 桌面 TUI 那条路）
// 必须把输入拦下来（prompt 回 disposition="handled"），证明两边共用同一个锁命名空间。
//
// 前提是两面都在：hub 用插件通道（与桌面同一份锁）+ 桌面侧装了 session-lock 扩展。
// 缺任一面时这条互操作没有可比的一面 ⇒ **诚实 SKIP**（打印原因，exit 0），不是失败：
// 「没装插件」是默认状态，不是环境坏了。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHubServer } from "../src/server.mjs";
import { PI_BIN } from "../src/config.mjs";
import { lockSource } from "../src/session-lock.mjs";

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const DESKTOP_EXT = path.join(AGENT_DIR, "extensions", "session-lock.ts");

// 互操作必然要拿**真实**桌面安装与真实会话库当道具（它要 spawn 桌面 pi 并向真实会话发一条 prompt）。
// 为防止随手跑污染用户数据，必须显式 opt-in；默认 SKIP 并说明原因。
if (process.env.PI_HUB_INTEROP_REAL !== "1") {
  console.log("SKIP: interop-desktop-lock 会用真实桌面安装与真实会话（含一条 prompt），未设 PI_HUB_INTEROP_REAL=1。");
  console.log("      确认可接受后：PI_HUB_INTEROP_REAL=1 node test/interop-desktop-lock.mjs");
  process.exit(0);
}

if (lockSource !== "plugin") {
  console.log(
    `SKIP: hub 没有用 pi-session-lock 插件（session lock: ${lockSource}）——` +
      "装上（npm i -g pi-session-lock）或用 PI_HUB_SESSION_LOCK_CORE=<core.mjs> 显式指再跑这条；" +
      "内置锁的互斥面由 test/lock-conformance.mjs 与 test/no-plugin.mjs 覆盖。",
  );
  process.exit(0);
}
if (!fs.existsSync(DESKTOP_EXT)) {
  console.log(`SKIP: 桌面 pi 没装 session-lock 扩展（${DESKTOP_EXT} 不存在），无法构造「桌面也来抢同一把锁」的一面。`);
  process.exit(0);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const hub = createHubServer();
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };
const api = async (method, p, body) => {
  const res = await fetch(base + p, {
    method,
    headers: { ...auth, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};

const probe = (sessionId, cwd, timeoutMs = 30000) =>
  new Promise((resolve) => {
    const child = spawn(PI_BIN, ["--mode", "rpc", "--session-id", sessionId], { cwd });
    let buf = "";
    let stderr = "";
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      resolve(value);
    };
    const timer = setTimeout(() => finish({ timeout: true, stderr }), timeoutMs);
    child.on("error", (err) => finish({ error: err.message, stderr }));
    child.stderr.on("data", (b) => {
      stderr += b.toString();
    });
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, "");
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let rec;
        try {
          rec = JSON.parse(line);
        } catch {
          continue;
        }
        if (rec.type === "response" && rec.command === "prompt") finish({ response: rec, stderr });
      }
    });
    child.stdin.write(`${JSON.stringify({ id: "p1", type: "prompt", message: "锁互操作测试，请勿执行" })}\n`);
  });

try {
  const list = (await api("GET", "/v1/sessions")).body.sessions;
  const target = list.find((s) => !s.live && s.cwd?.includes("pi-hub-"));
  if (!target) {
    console.log("SKIP: no reusable hub session; run test/smoke.mjs first");
    process.exit(0);
  }
  const opened = await api("POST", "/v1/sessions", { id: target.id, cwd: target.cwd });
  check("hub owns session", opened.status === 201, `id=${target.id}`);

  const result = await probe(target.id, target.cwd);
  const disposition = result.response?.data?.disposition ?? null;
  check(
    "desktop-pi input is blocked while hub owns the session",
    disposition === "handled",
    `disposition=${disposition ?? result.response?.error ?? (result.timeout ? "timeout" : "?")}`,
  );
  // 冲突提示走扩展 UI（notify/status），不落 stderr；RPC 客户端看不到，这里只验证行为。

  await api("DELETE", `/v1/sessions/${target.id}`);
} catch (err) {
  failures++;
  console.error("TEST ERROR", err);
} finally {
  await hub.close();
  console.log(failures === 0 ? "INTEROP: OK" : `INTEROP: ${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
}