#!/usr/bin/env node
/**
 * 外部主人（桌面 TUI / taskboard headless / peer CLI）会话在 hub 列表/快照/SSE 里的活跃投影：
 *   - owner 指针活 mode:owner + 文件尾未收口轮次 ⇒ 行 live:true / status:running / lastStatus:running / liveness:active；
 *   - owner 活但已收口 ⇒ live:true / status:idle / liveness:inactive（「空闲」，不是「不活跃」）；
 *   - 无指针或 mode:viewer ⇒ 行不是 live（不误报活跃）；
 *   - ?live=1 与 /v1/workspaces.live 同步包含外部行（客户端对账不把它清掉）；
 *   - 全局 /v1/events 快照含外部行；scanLiveness 在轮次收口/外部消失/新外部会话出现时广播 session_live。
 * 不 attach / 不 spawn / 不写指针；测试自己手写 owner 指针（判活走生产 readOwner/core）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

if (process.platform !== "linux") {
  console.log(`external-live: SKIP（owner 判活依赖 /proc，本平台 ${process.platform}）`);
  process.exit(0);
}

delete process.env.PI_SUBAGENT_CHILD;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-external-live-"));
const AGENT_DIR = path.join(TMP, "agent");
const SESSIONS = path.join(TMP, "sessions");
const CWD = path.join(TMP, "proj");
for (const d of [SESSIONS, CWD, AGENT_DIR]) fs.mkdirSync(d, { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(TMP, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(TMP, "uploads");
process.env.PI_HUB_AGENT_DIR = AGENT_DIR;
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
process.env.PI_HUB_WEB = "off";
process.env.PI_HUB_NO_AUTH = "1";
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;
for (const k of ["PI_HUB_CONFIG_DIR", "PI_HUB_UPLOAD_DIR"]) fs.mkdirSync(process.env[k], { recursive: true });

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const core = await import("pi-session-integrity/core");
const { ownerPath } = await import("../src/session-owner.mjs");
const { listSessions } = await import("../src/sessions-index.mjs");
const { createHubServer } = await import("../src/server.mjs");

const ownerProc = spawn("sleep", ["120"], { stdio: "ignore" });
const OWNER_PID = ownerProc.pid;
const OWNER_START = core.procStartTime(OWNER_PID);

function writeFixture(id, { pending = true, text = `fixture ${id}` } = {}) {
  const projDir = path.join(SESSIONS, `--${CWD.replace(/^[/\\]/, "").replace(/[/\\]/g, "-")}--`);
  fs.mkdirSync(projDir, { recursive: true });
  const ts = new Date().toISOString();
  const lines = [
    { type: "session", id, cwd: CWD, timestamp: ts },
    {
      type: "message",
      id: "m-1",
      parentId: null,
      timestamp: ts,
      message: { role: "user", content: [{ type: "text", text }] },
    },
  ];
  if (!pending) {
    lines.push({
      type: "message",
      id: "m-2",
      parentId: "m-1",
      timestamp: ts,
      message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] },
    });
  }
  const file = path.join(projDir, `${ts.replace(/[:.]/g, "-")}_${id}.jsonl`);
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return file;
}

function appendDone(file) {
  const ts = new Date().toISOString();
  const line = {
    type: "message",
    id: "m-2",
    parentId: "m-1",
    timestamp: ts,
    message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] },
  };
  fs.appendFileSync(file, JSON.stringify(line) + "\n");
}

function writePointer(file, { mode = "owner" } = {}) {
  const pointer = ownerPath(file);
  fs.mkdirSync(path.dirname(pointer), { recursive: true });
  fs.writeFileSync(
    pointer,
    `${JSON.stringify({
      v: core.OWNER_VERSION,
      pid: OWNER_PID,
      startTime: String(OWNER_START),
      sessionFile: file,
      cwd: CWD,
      token: "external-live-test",
      mode,
      updatedAt: new Date().toISOString(),
    }, null, 2)}\n`,
    { mode: 0o600 },
  );
  return pointer;
}

const ID_ACTIVE = "ext-active";
const ID_IDLE = "ext-idle";
const ID_PLAIN = "ext-plain";
const ID_VIEWER = "ext-viewer";
const kickoff = "【pi:handoff:kickoff】 # 首轮任务";
const fileActive = writeFixture(ID_ACTIVE, { pending: true, text: kickoff });
const fileIdle = writeFixture(ID_IDLE, { pending: false });
const filePlain = writeFixture(ID_PLAIN, { pending: true });
const fileViewer = writeFixture(ID_VIEWER, { pending: true });
writePointer(fileActive);
writePointer(fileIdle);
writePointer(fileViewer, { mode: "viewer" });

const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }), livenessScanMs: 0 });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };
const req = async (pathname) => {
  const res = await fetch(`${base}${pathname}`, { headers: auth, signal: AbortSignal.timeout(10_000) });
  return { status: res.status, body: await res.json() };
};

async function openSse(pathname) {
  const ac = new AbortController();
  const res = await fetch(`${base}${pathname}`, { headers: auth, signal: ac.signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const queue = [];
  let buf = "";
  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const line = block.split("\n").find((l) => l.startsWith("data: "));
          if (!line) continue;
          try {
            queue.push(JSON.parse(line.slice(6)));
          } catch {}
        }
      }
    } catch {}
  })();
  const next = async (pred, timeoutMs = 3000) => {
    const t0 = Date.now();
    for (;;) {
      const idx = queue.findIndex(pred);
      if (idx >= 0) return queue.splice(idx, 1)[0];
      if (Date.now() - t0 > timeoutMs) return null;
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  return { ac, pump, next };
}

let sse = null;
try {
  // 1) 列表：外部活跃/空闲行 live 投影，无指针/viewer 不误报
  const list = await req("/v1/sessions?limit=50&hide_empty=1");
  const byId = new Map((list.body.sessions ?? []).map((r) => [r.id, r]));
  const active = byId.get(ID_ACTIVE);
  const idle = byId.get(ID_IDLE);
  check("外部会话首轮等待回答时，首条 user 已显示为列表摘要", active?.preview === kickoff && active?.empty === false);
  const plain = byId.get(ID_PLAIN);
  const viewer = byId.get(ID_VIEWER);
  check(
    "活跃外部会话：live/status=running/lastStatus=running/liveness=active/pid=owner",
    active?.live === true && active?.status === "running" && active?.lastStatus === "running" && active?.liveness === "active" && active?.pid === OWNER_PID,
    JSON.stringify(active ?? null),
  );
  check(
    "空闲外部会话：live=true/status=idle/liveness=inactive（不是「不活跃」非 live）",
    idle?.live === true && idle?.status === "idle" && idle?.liveness === "inactive",
    JSON.stringify(idle ?? null),
  );
  check("无指针会话：仍为非 live（不误报）", plain?.live === false && !("liveness" in (plain ?? {})), JSON.stringify(plain ?? null));
  check("viewer 指针：不算活跃写者（非 live）", viewer?.live === false && !("liveness" in (viewer ?? {})), JSON.stringify(viewer ?? null));

  // 2) ?live=1 与 /v1/workspaces.live 同口径包含外部行
  const live = await req("/v1/sessions?live=1");
  const liveIds = new Set((live.body.sessions ?? []).map((r) => r.id));
  check("?live=1 含外部活跃与空闲行，不含 plain/viewer", liveIds.has(ID_ACTIVE) && liveIds.has(ID_IDLE) && !liveIds.has(ID_PLAIN) && !liveIds.has(ID_VIEWER), JSON.stringify([...liveIds]));
  const ws = await req("/v1/workspaces?limit=500&hide_empty=1");
  const wsRow = (ws.body.workspaces ?? []).find((w) => w.path === CWD);
  check("/v1/workspaces.live 计入外部活跃会话（>=2）", Number(wsRow?.live) >= 2, JSON.stringify(wsRow ?? null));

  // 3) 全局 SSE：快照含外部行；scanLiveness 推状态变化/消失/新出现
  sse = await openSse("/v1/events");
  await sse.next((e) => e.type === "live", 3000);
  const snap = await sse.next((e) => e.type === "live_sessions", 3000);
  const snapIds = new Set((snap?.sessions ?? []).map((r) => r.id));
  check("live_sessions 快照含外部活跃/空闲行", snapIds.has(ID_ACTIVE) && snapIds.has(ID_IDLE), JSON.stringify([...snapIds]));

  // 3a) 外部轮次收口：active -> idle
  appendDone(fileActive);
  listSessions({ limit: 5000, force: true });
  hub.scanLiveness();
  const settled = await sse.next((e) => e.type === "session_live" && e.id === ID_ACTIVE && e.status === "idle", 3000);
  check(
    "scanLiveness：外部轮次收口广播 session_live（status=idle/liveness=inactive/live=true）",
    settled?.live === true && settled?.liveness === "inactive" && settled?.lastStatus === "done",
    JSON.stringify(settled ?? null),
  );

  // 3b) 外部主人消失：live:false
  fs.rmSync(ownerPath(fileIdle), { force: true });
  hub.scanLiveness();
  const gone = await sse.next((e) => e.type === "session_live" && e.id === ID_IDLE && e.live === false, 3000);
  check("scanLiveness：外部主人消失广播 session_live live:false", gone?.live === false && gone?.reason === "stop", JSON.stringify(gone ?? null));

  // 3c) 新出现的外部会话：广播 live:true active
  const ID_NEW = "ext-new";
  const fileNew = writeFixture(ID_NEW, { pending: true });
  writePointer(fileNew);
  listSessions({ limit: 5000, force: true });
  hub.scanLiveness();
  const born = await sse.next((e) => e.type === "session_live" && e.id === ID_NEW, 3000);
  check(
    "scanLiveness：新外部会话出现广播 session_live（live=true/status=running/liveness=active）",
    born?.live === true && born?.status === "running" && born?.liveness === "active",
    JSON.stringify(born ?? null),
  );
} catch (err) {
  failures++;
  console.log(`FAIL ${err?.stack ?? err}`);
} finally {
  try { sse?.ac?.abort(); sse?.pump?.catch(() => {}); } catch {}
  try { ownerProc.kill("SIGTERM"); } catch {}
  try { await hub.close(); } catch {}
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}

console.log(`EXTERNAL-LIVE: ${failures ? `${failures} FAIL` : "PASS"}`);
process.exit(failures ? 1 : 0);
