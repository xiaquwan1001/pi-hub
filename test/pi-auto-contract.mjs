#!/usr/bin/env node
/**
 * hub × pi-auto 判活契约真集成（`pi-auto-unattended/contract`）：
 * 起临时 `PI_AUTO_AGENT_STATE`（session-<pid>.json / timers / bg，pid = 本测试进程，procStart 取真 /proc），
 * 用 hub 的 `auto-status.mjs` 默认解析路径判断 `isRowParked`。
 *
 * 依赖 `pi-auto-unattended@>=5.1.0`（含 `./contract` 导出）；解析不到 ⇒ 打印 SKIP 并 exit 77（SKIP 不是 PASS）。
 * 判据：keepAlive=true ⇒ parked；keepAlive=false + pending timer/bg ⇒ parked；无等待件 ⇒ 不 parked；
 *       sessionId 不符（同 pid 换会话）/ 坏 JSON / 非 live ⇒ false（fail-open）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const { autoStatus, isRowParked, REQUIRED_AUTO_CONTRACT_VERSION } = await import(pathToFileURL(path.join(REPO, "src/auto-status.mjs")).href);

if (!autoStatus.available) {
  console.log(`SKIP pi-auto contract 不可用（${autoStatus.status}）——需要 pi-auto-unattended>=5.1.0 的 ./contract 导出`);
  process.exit(77);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const pid = process.pid;
let procStart;
try {
  const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  const close = raw.lastIndexOf(")");
  procStart = raw.slice(close + 2).split(" ")[19];
} catch {}
if (!procStart) {
  console.log("SKIP 无 /proc（非 Linux）：pi-auto contract 的 procStart 身份核对不可测");
  process.exit(77);
}

const tmp = fs.mkdtempSync(path.join(REPO, ".tmp-tests-pi-auto-contract-"));
const root = path.join(tmp, "auto");
for (const d of [root, path.join(root, "timers"), path.join(root, "bg")]) fs.mkdirSync(d, { recursive: true });
process.env.PI_AUTO_AGENT_STATE = root;

const SID = "sess-auto-contract";
const CWD = "/w/auto-contract";
const writeState = (over = {}) =>
  fs.writeFileSync(
    path.join(root, `session-${pid}.json`),
    JSON.stringify({ pid, cwd: CWD, sessionId: SID, keepAlive: false, rounds: 0, outcome: "completed", phase: "settled", startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), procStart, ...over }),
  );
const timerPath = path.join(root, "timers", `${pid}.json`);
const bgPath = path.join(root, "bg", `${pid}.json`);
const row = { id: SID, pid, cwd: CWD, live: true };

check("contract 版本命中（AUTO_API_VERSION=1）", autoStatus.status === "ok" && REQUIRED_AUTO_CONTRACT_VERSION === 1, autoStatus.status);

writeState({ keepAlive: true });
check("keepAlive=true ⇒ parked", isRowParked(row) === true);
check("sessionId 不符（同 pid 换会话）⇒ 不 parked（fail-open）", isRowParked({ ...row, id: "sess-other" }) === false);
check("cwd 不符 ⇒ 不 parked（fail-open）", isRowParked({ ...row, cwd: "/w/other" }) === false);

writeState({ keepAlive: false });
check("keepAlive=false 且无等待件 ⇒ 不 parked", isRowParked(row) === false);

fs.writeFileSync(timerPath, JSON.stringify({ v: 2, pid, procStart, entries: [{ id: "t1", dueAt: Date.now() - 1000, cwd: CWD, sessionId: SID, origin: "session", note: "overdue but still armed" }] }));
check("overdue 但还挂着的本会话 timer ⇒ parked", isRowParked(row) === true);
check("本会话无 timer（sessionId 不符）⇒ 不 parked", isRowParked({ ...row, id: "sess-other" }) === false);
fs.writeFileSync(timerPath, JSON.stringify({ v: 2, pid, procStart, entries: [] }));

fs.writeFileSync(bgPath, JSON.stringify({ v: 2, pid, procStart, entries: [{ jobId: "j1", pid: 99999, sessionId: SID, origin: "session", deadlineAt: new Date(Date.now() - 1000).toISOString() }] }));
check("deadline 过但未结单的本会话 bg ⇒ parked", isRowParked(row) === true);
fs.writeFileSync(bgPath, JSON.stringify({ v: 2, pid, procStart, entries: [{ jobId: "j2", pid: 99999, sessionId: SID, origin: "session", settledAt: new Date().toISOString() }] }));
check("已结单 bg 不算等待 ⇒ 不 parked", isRowParked(row) === false);

fs.writeFileSync(path.join(root, `session-${pid}.json`), "{bad json");
check("坏 JSON ⇒ fail-open 不 parked", isRowParked(row) === false);
writeState({ keepAlive: true });
check("live:false 行不 parked（已停/已删不参与）", isRowParked({ ...row, live: false }) === false);

fs.rmSync(tmp, { recursive: true, force: true });
if (failures) {
  console.log(`\nPI-AUTO-CONTRACT: FAIL (${failures})`);
  process.exit(1);
}
console.log("\nPI-AUTO-CONTRACT: PASS");
process.exit(0);
