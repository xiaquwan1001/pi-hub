#!/usr/bin/env node
/**
 * `/v1/sessions` 的 live 行带 `pid`（只增字段）+ CLI 明细行带 pid（cli-update-r1 / P2）。
 *
 * 用户 2026-12-14 实测的一次 `pi-hub update`：「打断 6 个活跃会话：」下面**一行明细都没有**。
 * 两个根因都在这个测试的面上：
 *   1) live 行没有 pid ⇒ `liveSessionLines` 只能印 id/title（现在 `/v1/sessions` 的 live 行与
 *      `LiveSession#snapshot()` 都带 `pid`，`?live=1` 分支返回的就是快照，所以两处同源）；
 *   2) `probeLiveSessions` 拿不到行时静默留白 ⇒ 现在它给 `reason`，`liveSessionLines` 落兜底行。
 *
 * 隔离：临时 `PI_HUB_CONFIG_DIR` / `PI_CODING_AGENT_SESSION_DIR` + 随机端口临时 hub，
 * pi 用 `test/fixtures/fake-pi.mjs`（不 spawn 真 pi、不联网、不碰生产 6768）。
 * 「真子进程 pid」的判据 = 假 pi 自己在 spawn 时写的日志行（不是猜的）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-live-pid-"));
const SESSIONS = path.join(TMP, "sessions");
const WORK = path.join(TMP, "work");
const SPAWN_LOG = path.join(TMP, "spawn.log");
const FAKE_PI = path.join(ROOT, "test", "fixtures", "fake-pi.mjs");
fs.mkdirSync(SESSIONS, { recursive: true });
fs.mkdirSync(WORK, { recursive: true });
fs.mkdirSync(path.join(WORK, "a"), { recursive: true });
fs.mkdirSync(path.join(WORK, "b"), { recursive: true });
fs.writeFileSync(SPAWN_LOG, "");
fs.chmodSync(FAKE_PI, 0o755);

process.env.PI_HUB_CONFIG_DIR = path.join(TMP, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(TMP, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
process.env.PI_HUB_AGENT_DIR = path.join(TMP, "agent");
process.env.PI_MAILBOX_DIR = path.join(TMP, "mailbox");
process.env.PI_HUB_PI_BIN = FAKE_PI;
process.env.FAKE_PI_SPAWN_LOG = SPAWN_LOG;
delete process.env.PI_HUB_ATTACH;
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;

await import("./_isolate.mjs");
const { writeSessionFixture } = await import("./_isolate.mjs");
const { createHubServer } = await import("../src/server.mjs");
const { probeLiveSessions, liveSessionLines } = await import("../src/cli/shared.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const spawnLogPids = () =>
  fs
    .readFileSync(SPAWN_LOG, "utf8")
    .split("\n")
    .map((line) => Number(line.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);

const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const BASE = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };
const get = async (p) => {
  const res = await fetch(`${BASE}${p}`, { headers: auth });
  return { status: res.status, body: await res.json() };
};

try {
  // 非 live 的磁盘夹具：用来证明「只增 live 行」——非 live 行不该凭空多出 pid 键。
  const diskId = randomUUID();
  writeSessionFixture(diskId, path.join(WORK, "disk"), "隔离夹具：这条只在磁盘上");

  // ---------- 1) 真起两条 live 会话（假 pi 真 spawn）----------
  const liveA = await hub.registry.open({ id: randomUUID(), cwd: path.join(WORK, "a") });
  const liveB = await hub.registry.open({ id: randomUUID(), cwd: path.join(WORK, "b") });
  const pidA = liveA.child?.pid ?? null;
  const pidB = liveB.child?.pid ?? null;
  check("LiveSession 快照带 pid（= 真子进程 pid）", Number.isInteger(pidA) && pidA > 0 && pidA === liveA.snapshot().pid, `pid=${pidA}`);
  check("两条 live 会话的 pid 不同且在跑", pidA !== pidB && alive(pidA) && alive(pidB), `${pidA}/${pidB}`);
  const logged = spawnLogPids();
  check("假 pi 的 spawn 日志里有这两个 pid（判据不靠 registry 自报）", logged.includes(pidA) && logged.includes(pidB), `log=${logged.join(",")}`);

  // ---------- 2) `/v1/sessions?live=1`（CLI 拿明细走的就是这一支）----------
  {
    const { status, body } = await get("/v1/sessions?live=1");
    const rows = body.sessions ?? [];
    check("?live=1 ⇒ 200 且带两条 live 行", status === 200 && rows.length === 2, `status=${status} rows=${rows.length}`);
    const byId = new Map(rows.map((r) => [r.id, r]));
    check("?live=1 的行带 pid", byId.get(liveA.id)?.pid === pidA && byId.get(liveB.id)?.pid === pidB, `${byId.get(liveA.id)?.pid}/${byId.get(liveB.id)?.pid}`);
    check("?live=1 的既有字段仍在 + 新增 pid", rows.every((r) => typeof r.id === "string" && typeof r.cwd === "string" && "name" in r && "status" in r && "pid" in r && "firstUserText" in r), JSON.stringify(Object.keys(rows[0] ?? {})));
  }

  // ---------- 3) 合并列表 `/v1/sessions`：live 行带 pid，非 live 行不带 ----------
  {
    const { body } = await get("/v1/sessions?limit=50");
    const rows = body.sessions ?? [];
    const liveRow = rows.find((r) => r.id === liveA.id);
    const diskRow = rows.find((r) => r.id === diskId);
    check("合并列表：live 行带 pid", liveRow?.live === true && liveRow?.pid === pidA, `pid=${liveRow?.pid}`);
    check("合并列表：非 live 行没有 pid 键（只增 live 行）", diskRow !== undefined && !Object.prototype.hasOwnProperty.call(diskRow, "pid"), JSON.stringify(Object.keys(diskRow ?? {})));
    check("合并列表：live 行既有字段仍在", liveRow?.status !== undefined && liveRow?.preview !== undefined && liveRow?.lastStatus !== undefined && liveRow?.lineage !== undefined);
  }

  // ---------- 4) CLI：probeLiveSessions 带出 pid，明细行印 `pid <n>` ----------
  {
    const live = await probeLiveSessions({ port: address.port, token: hub.token });
    check("probeLiveSessions 计数 = 2", live.count === 2, `count=${live.count}`);
    check("probeLiveSessions 的行带 pid", live.rows.length === 2 && live.rows.some((r) => r.pid === pidA) && live.rows.some((r) => r.pid === pidB), JSON.stringify(live.rows.map((r) => r.pid)));
    const lines = liveSessionLines(live.rows, { count: live.count, reason: live.reason });
    check("明细行印出 pid（两条各一行）", lines.filter((l) => new RegExp(`pid ${pidA}\\b`).test(l)).length === 1 && lines.filter((l) => new RegExp(`pid ${pidB}\\b`).test(l)).length === 1, lines.join(" | "));
    check("明细行形状 = `  · <id8>  <title>…  pid <n>  <cwd?>`", lines.every((l) => /^ {2}· [0-9a-f]{8} {2}.+ {2}pid \d+( {2}\/.+)?$/.test(l)), lines[0] ?? "");
    check("pid 就是真子进程 pid（与 spawn 日志对得上）", live.rows.every((r) => logged.includes(r.pid)), JSON.stringify(live.rows.map((r) => r.pid)));
  }

  // ---------- 5) 阴性控制：吞掉 pid 的话，上面两组断言必红 ----------
  {
    const live = await probeLiveSessions({ port: address.port, token: hub.token });
    const stripped = liveSessionLines(live.rows.map((r) => ({ ...r, pid: null })), { count: live.count, reason: live.reason });
    check("阴性控制：pid 被吞掉时明细行不含 pid（所以上面的 pid 断言不是恒真）", stripped.every((l) => !/ pid \d+$/.test(l)), stripped.join(" | "));
    // rows 为空但 count>0：必须有一行兜底（用户踩的就是这个：只报数、没有明细）。
    const empty = liveSessionLines([], { count: 2, reason: "HTTP 401" });
    check("阴性控制：rows 空 + count>0 ⇒ 兜底行（不是空白）", empty.length === 1 && /取不到会话明细/.test(empty[0]) && /HTTP 401/.test(empty[0]), empty.join(" | "));
  }
} finally {
  await hub.close().catch(() => {});
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(failures ? `SESSIONS-LIVE-PID: ${failures} FAILURE(S)` : "SESSIONS-LIVE-PID: OK");
process.exit(failures ? 1 : 0);
