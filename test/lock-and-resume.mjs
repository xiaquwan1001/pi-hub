#!/usr/bin/env node
// 会话复用 + 跨进程锁：复用已有会话能读到历史；桌面 TUI（或别的 hub）持有会话时 hub 拒绝 attach
import path from "node:path";
import { createHubServer } from "/home/xuqianhui/src/pi-hub/src/server.mjs";
import { lockFile } from "/home/xuqianhui/src/pi-hub/src/config.mjs";

const hub = createHubServer();
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };
const api = async (method, p, body) => {
  const res = await fetch(base + p, { method, headers: { ...auth, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
};

const list = (await api("GET", "/v1/sessions")).body.sessions;
console.log("PASS sessions", list.length);
const target = list.find((s) => s.cwd?.endsWith("pi-hub-smoke") && !s.live);
console.log("target", target?.id, target?.cwd, target?.name);
if (!target) { console.log("FAIL no smoke session in index"); process.exit(1); }

const opened = await api("POST", "/v1/sessions", { id: target.id, cwd: target.cwd });
console.log(opened.status, "resume ->", opened.body?.session?.id, "file=", opened.body?.session?.sessionFile);

import os from "node:os";
import { lockDirFor } from "/home/xuqianhui/src/pi-hub/src/session-lock.mjs";
const lockDir = lockDirFor(opened.body?.session?.sessionFile ?? "");
const lockOwner = fs.existsSync(lockDir) ? JSON.parse(fs.readFileSync(lockDir + "/owner.json", "utf8")) : null;
console.log("lock dir exists:", fs.existsSync(lockDir), "owner source:", lockOwner?.source, "pid:", lockOwner?.pid, "hub pid:", process.pid);

const hist = await api("GET", `/v1/sessions/${target.id}/history`);
console.log("history source", hist.body?.source, "messages", hist.body?.messages?.length, "roles", [...new Set((hist.body?.messages ?? []).map(m=>m.role))]);

const again = await api("POST", "/v1/sessions", { id: target.id, cwd: target.cwd });
console.log("re-open same id status", again.status, "(should reuse, not spawn)");

// 跨进程锁：伪造一个「另一个活进程」的 owner（pid 1，bootId/startTicks 对得上 → 判 live）
await api("DELETE", `/v1/sessions/${target.id}`);
const file = opened.body.session.sessionFile;
const dir = lockDirFor(file);
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
fs.writeFileSync(dir + "/owner.json", JSON.stringify({
  v: 1, pid: 1, host: os.hostname(),
  bootId: fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
  startTicks: fs.readFileSync("/proc/1/stat", "utf8").split(") ")[1].split(" ")[19],
  sessionFile: file, instanceId: "foreign", acquiredAt: new Date().toISOString(),
}));
const conflict = await api("POST", "/v1/sessions", { id: target.id, cwd: target.cwd });
console.log("lock conflict ->", conflict.status, conflict.body?.error?.message);
fs.rmSync(dir, { recursive: true, force: true });

await api("DELETE", `/v1/sessions/${target.id}`);
await hub.close();
const lockGone = !fs.existsSync(lockDir);
console.log("lock released after stop:", lockGone);
const ok = lockOwner?.source === "pi-hub" && lockGone && opened.status === 201 && conflict.status === 409 && (hist.body?.messages?.length ?? 0) > 0 && again.status === 201;
console.log("components:", {opened: opened.status, again: again.status, src: lockOwner?.source, lockGone, conflict: conflict.status});
console.log(ok ? "RESUME/LOCK: OK" : "RESUME/LOCK: FAIL");
process.exit(ok ? 0 : 1);
