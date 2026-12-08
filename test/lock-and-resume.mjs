#!/usr/bin/env node
// 会话复用 + 跨进程写保护（真源 = owner 指针）：
//   1) 复用会话库里的既有会话，能读到历史（source=live）
//   2) 指针由 pi 子进程里的 `pi-session-integrity` 认领（hub 不写），停会话后随主人退出而失效
//   3) 伪造「另一个活进程」持有该会话时：关掉 attach（`PI_HUB_ATTACH=off`）⇒ 409 session_locked
import fs from "node:fs";
import { createHubServer } from "../src/server.mjs";
import { readOwner } from "../src/session-owner.mjs";
const core = await import("pi-session-integrity/core");

// 这条测试**按设计**要复用真实会话库里的既有会话（会 spawn 真 pi、并动真实
// `<agentDir>/session-integrity/owners/` 指针），所以不做自动隔离。为防止随手跑污染用户数据，
// 必须显式 opt-in；默认 SKIP 并说明原因（与会写真实指针目录的其它用例同口径）。
if (process.env.PI_HUB_REUSE_REAL !== "1") {
  console.log("SKIP: lock-and-resume 需要真实会话库（会 spawn 真 pi、动真实 owner 指针），未设 PI_HUB_REUSE_REAL=1。");
  console.log("      确认可接受后：PI_HUB_REUSE_REAL=1 node test/lock-and-resume.mjs（建议先跑一次 smoke 造会话）。");
  process.exit(0);
}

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

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

try {
  const list = (await api("GET", "/v1/sessions")).body.sessions;
  check("sessions listed", list.length > 0, `count=${list.length}`);
  // 只挑 hub 自己产出的会话（cwd 含 pi-hub-），避免碰到桌面 TUI 正在写的那一份
  const target = list.find((s) => !s.live && s.cwd?.includes("pi-hub-"));
  if (!target) {
    console.log("SKIP: no reusable hub session in index; run test/smoke.mjs first");
    process.exit(0);
  }
  console.log(`target: ${target.id} cwd=${target.cwd}`);

  const opened = await api("POST", "/v1/sessions", { id: target.id, cwd: target.cwd });
  check("resume opens existing session", opened.status === 201, `file=${opened.body?.session?.sessionFile}`);
  const file = opened.body?.session?.sessionFile;

  const owner = readOwner(file);
  // 指针里的 pid 必须是实际写者（pi 子进程里的插件），而不是 hub 自己：
  // 桌面/hub 被 SIGKILL 后指针会随主人一起被判死，而不是留下「别人以为有人在写」的洞。
  check(
    "owner pointer belongs to the pi child (hub writes nothing)",
    owner.alive === true && owner.owner?.pid === opened.body.session.pid,
    `owner=${owner.owner?.pid} child=${opened.body.session.pid} reason=${owner.reason}`,
  );

  const hist = await api("GET", `/v1/sessions/${target.id}/history`);
  check(
    "history readable from live session",
    (hist.body?.messages ?? []).length > 0,
    `source=${hist.body?.source} n=${hist.body?.messages?.length}`,
  );

  const again = await api("POST", "/v1/sessions", { id: target.id, cwd: target.cwd });
  check("re-open reuses live session", again.status === 201 && again.body.session.pid === opened.body.session.pid);

  await api("DELETE", `/v1/sessions/${target.id}`);
  const afterStop = readOwner(file);
  check("owner pointer dead after stop（hub 不主动删）", afterStop.alive === false, afterStop.reason);

  // 伪造「另一个活进程」（pid 1）持有该会话。
  // attach 开着时 Registry 会走只读跟随（201 attached）；要测「拒绝写」这条老语义，先关掉 attach。
  core.tryClaimOwner(file, { pid: 1, cwd: target.cwd, token: "foreign" });
  process.env.PI_HUB_ATTACH = "off";
  const conflict = await api("POST", "/v1/sessions", { id: target.id, cwd: target.cwd });
  delete process.env.PI_HUB_ATTACH;
  check(
    "refuses session held elsewhere（attach=off ⇒ 409 session_locked）",
    conflict.status === 409 && conflict.body?.error?.code === "session_locked",
    conflict.body?.error?.message,
  );
  fs.rmSync(core.ownerPath(file), { force: true });
} catch (err) {
  failures++;
  console.error("TEST ERROR", err);
} finally {
  await hub.close();
  console.log(failures === 0 ? "LOCK/RESUME: OK" : `LOCK/RESUME: ${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
}