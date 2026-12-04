#!/usr/bin/env node
// 互操作：hub 占住会话时，**加载了 session-lock 扩展的 pi**（= 桌面 TUI 那条路）
// 必须把输入拦下来（prompt 回 disposition="handled"），证明两边共用同一个锁命名空间。
import { spawn } from "node:child_process";
import { createHubServer } from "../src/server.mjs";
import { PI_BIN } from "../src/config.mjs";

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