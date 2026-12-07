#!/usr/bin/env node
// 会话复用 + 跨进程锁：
//   1) 复用会话库里的既有会话，能读到历史（source=live）
//   2) hub 认领锁后 owner.json 里 source="pi-hub"，停会话后锁被释放
//   3) 伪造「另一个活进程」持有该会话时，hub 拒绝 attach（409 session_locked）
import fs from "node:fs";
import os from "node:os";
import { createHubServer } from "../src/server.mjs";
import { lockDirFor } from "../src/session-lock.mjs";

// 这条测试**按设计**要复用真实会话库里的既有会话（会 spawn 真 pi、并在真实
// `<agentDir>/session-locks/` 建/删锁），所以不做自动隔离。为防止随手跑污染用户数据，
// 必须显式 opt-in；默认 SKIP 并说明原因（与 interop-desktop-lock 同口径）。
if (process.env.PI_HUB_REUSE_REAL !== "1") {
  console.log("SKIP: lock-and-resume 需要真实会话库（会 spawn 真 pi、动真实锁目录），未设 PI_HUB_REUSE_REAL=1。");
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
  const lockDir = lockDirFor(file);

  const owner = fs.existsSync(`${lockDir}/owner.json`)
    ? JSON.parse(fs.readFileSync(`${lockDir}/owner.json`, "utf8"))
    : null;
  // 锁里记录的 pid 必须是实际写者（pi 子进程），而不是 hub 自己：
  // hub 若被 SIGKILL，锁会随写者一起被判死，而不是留下"锁死了但有人在写"的洞。
  check(
    "hub claimed lock as the pi child",
    owner?.source === "pi-hub" && owner?.pid === opened.body.session.pid && owner?.ownerPid === process.pid,
    `writer=${owner?.pid} hub=${owner?.ownerPid} child=${opened.body.session.pid}`,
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
  check("lock released on stop", !fs.existsSync(lockDir));

  // 伪造另一个活进程（pid 1）的锁，再试 attach
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    `${lockDir}/owner.json`,
    JSON.stringify({
      v: 1,
      pid: 1,
      host: os.hostname(),
      bootId: fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
      startTicks: fs.readFileSync("/proc/1/stat", "utf8").split(") ")[1].split(" ")[19],
      sessionFile: file,
      instanceId: "foreign",
      acquiredAt: new Date().toISOString(),
    }),
  );
  const conflict = await api("POST", "/v1/sessions", { id: target.id, cwd: target.cwd });
  check("refuses session held elsewhere", conflict.status === 409, conflict.body?.error?.message);
  fs.rmSync(lockDir, { recursive: true, force: true });
} catch (err) {
  failures++;
  console.error("TEST ERROR", err);
} finally {
  await hub.close();
  console.log(failures === 0 ? "LOCK/RESUME: OK" : `LOCK/RESUME: ${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
}