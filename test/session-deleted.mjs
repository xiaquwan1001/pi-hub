#!/usr/bin/env node
/**
 * `session_deleted` 全局广播（dispatch-r7 lane S1，契约见 `docs/archive/dispatch-r7/PLAN.md` §2.1）。
 *
 * 口径：
 *   - 只有**真删除**（`DELETE /v1/sessions/:id?delete=1` 回 `{deleted:true}`）才向所有 SSE 全局订阅者
 *     广播一帧 `{"type":"session_deleted","id":"<id>","reason":"delete"}`；
 *   - `stop`（`DELETE` 不带 `delete=1`，回 `{stopped:true}`）**不广播**：只是停子进程，会话还能续；
 *   - 帧形状与 `session_added` 同层：走 `newSessionClients`，`data:` 帧**不带 `id:` 行**、不占会话 seq；
 *   - `file:false`（磁盘上本来就没有这条）也发 —— 客户端一样该把抽屉里的死行摘掉。
 *
 * 判据（全部走真 HTTP + 真 SSE，不 spawn pi：`registry.createSession` 换成假会话）：
 *   ① 两条 SSE 订阅，A 端 `DELETE?delete=1` ⇒ 两个订阅端各**恰好** 1 帧 `session_deleted`，且没有 `session_added`；
 *   ② `DELETE`（不带 `delete=1`）⇒ 0 帧；
 *   ③ 帧形状逐字段：`type/id/reason` 三键、值逐字、raw 帧无 `id:` 行。
 *   ④ `file:true`（磁盘上真有这条）也发，且与订阅挂在哪个会话无关。
 *   ⑤ `closed` 的 reason 分两条路：真删除发 `"deleted"`，只 stop 发 `"stopped"`（客户端按它决定
 *     「会话没了」还是「只是停了、还能续」，不用回打 /state 复核）。
 *
 * `--selftest`（阴性控制，规则 30）：把坏实现分别写进 `src/` 副本，同一套断言必须判红 ——
 *   ① 删掉广播调用；② 把广播挪到 `delete=1` 判断之外（`stop` 也发）；
 *   ③ stop 路径的 `closed.reason` 改回 `"deleted"`（旧形状）。
 *
 * 用法：`env -u PI_SUBAGENT_CHILD node test/session-deleted.mjs [--selftest]`
 * 内部参数：`PI_HUB_SESSION_DELETED_SRC=<dir>`（selftest 的 src 副本）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SELF), "..");
const SELFTEST = process.argv.includes("--selftest");
/** selftest 时指到 `src/` 副本；正常跑就是仓内 `src/`。 */
const SRC_DIR = process.env.PI_HUB_SESSION_DELETED_SRC ? path.resolve(process.env.PI_HUB_SESSION_DELETED_SRC) : path.join(REPO, "src");

// pi-subagents 见到 `SUBAGENT_CHILD_ENV` 会自我禁用（命令表少东西）：import `src/*` 之前就清掉。
delete process.env.PI_SUBAGENT_CHILD;

const TMP_BASE = path.join(REPO, ".tmp-tests");
fs.mkdirSync(TMP_BASE, { recursive: true });
const tmp = fs.mkdtempSync(path.join(TMP_BASE, "session-deleted-"));
const SESSIONS = path.join(tmp, "sessions");
const PROJECT = path.join(SESSIONS, "--tmp-session-deleted--");
const CWD = path.join(tmp, "proj");
for (const dir of [SESSIONS, PROJECT, CWD]) fs.mkdirSync(dir, { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
process.env.PI_HUB_WEB = "off";
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;
for (const k of ["PI_HUB_CONFIG_DIR", "PI_HUB_UPLOAD_DIR"]) fs.mkdirSync(process.env[k], { recursive: true });

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const { createHubServer } = await import(pathToFileURL(path.join(SRC_DIR, "server.mjs")).href);

/** 假会话：只实现 registry/路由/SSE 用到的面（不 spawn pi，行为同 `test/session-lineage.mjs`）。 */
class FakeSession {
  constructor({ id, cwd, name = null }) {
    this.id = id;
    this.cwd = cwd;
    this.name = name;
    this.mode = "spawn";
    this.ready = true;
    this.closed = false;
    this.lastActivity = Date.now();
    this.firstUserText = null;
    this.state = { status: "idle", isStreaming: false, isCompacting: false, model: null, sessionFile: null };
    // 真会话的 `pi-session.mjs#shutdown` 会 `emit({type:"closed", reason})`；假会话照抄这一面，
    // 才能经真 SSE 通道验证 reason（用例 ⑤）。
    this.ring = [];
    this.seq = 0;
    this.subscribers = new Set();
    this.stopReason = null;
  }
  async start() {
    this.started = true;
  }
  stop(reason = "stop") {
    this.closed = true;
    this.stopReason = reason;
    this.emit({ type: "closed", reason });
    this.onClose?.();
  }
  touch() {
    this.lastActivity = Date.now();
  }
  emit(event) {
    const ev = { seq: ++this.seq, ...event };
    this.ring.push(ev);
    for (const sub of this.subscribers) {
      try {
        sub(ev);
      } catch {
        /* 死连接由 sse 的 cleanup 移除 */
      }
    }
    return ev;
  }
  subscribe(fn, since = 0) {
    for (const ev of this.ring) if (ev.seq > since) fn(ev);
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }
  activeToolEvents() {
    return [];
  }
  noteUserText(text) {
    if (this.firstUserText) return false;
    const trimmed = typeof text === "string" ? text.trim() : "";
    if (!trimmed) return false;
    this.firstUserText = trimmed;
    return true;
  }
  snapshot() {
    return {
      id: this.id,
      cwd: this.cwd,
      name: this.name,
      firstUserText: this.firstUserText,
      model: null,
      status: this.state.status,
      ready: this.ready,
      isStreaming: this.state.isStreaming,
      isCompacting: this.state.isCompacting,
      sessionFile: null,
      pid: null,
      startedAt: new Date().toISOString(),
      lastActivity: new Date().toISOString(),
    };
  }
}

const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
hub.registry.createSession = (opts) => new FakeSession({ id: opts.id, cwd: opts.cwd, name: opts.name ?? null });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };
const api = async (method, p, body) => {
  const res = await fetch(base + p, {
    method,
    headers: { ...auth, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

/**
 * 读 SSE 流：每帧同时留 `raw`（整个 event block，用来验「没有 `id:` 行」）与 `event`（解析后的 JSON）。
 * `next(predicate, timeoutMs)` 返回第一条匹配帧，超时 null；`drain(predicate, ms)` 数窗口内剩下的匹配帧。
 */
async function openSse(sessionId) {
  const ac = new AbortController();
  const res = await fetch(`${base}/v1/sessions/${encodeURIComponent(sessionId)}/events`, { headers: auth, signal: ac.signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const queue = [];
  let buf = "";
  const pumping = (async () => {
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
            queue.push({ raw: block, event: JSON.parse(line.slice(6)) });
          } catch {
            /* 非 JSON 帧忽略 */
          }
        }
      }
    } catch {
      /* abort 时正常退出 */
    }
  })();
  const next = async (predicate = () => true, timeoutMs = 4000) => {
    const started = Date.now();
    for (;;) {
      const i = queue.findIndex((item) => predicate(item.event));
      if (i >= 0) return queue.splice(i, 1)[0];
      if (Date.now() - started > timeoutMs) return null;
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  return {
    next,
    /** 窗口期内出现的匹配帧（按类型过滤，不消费别的类型）。 */
    drain: async (predicate, ms = 500) => {
      await new Promise((r) => setTimeout(r, ms));
      return queue.filter((item) => predicate(item.event));
    },
    close: async () => {
      ac.abort();
      await pumping;
    },
  };
}

/** 建一条 live 假会话并挂两条 SSE 订阅（都是全局订阅者：`newSessionClients` 收全部）。 */async function twoSubscribers(label) {
  const created = await api("POST", "/v1/sessions", { cwd: CWD, name: label });
  const id = created.body?.session?.id;
  assert.equal(created.status, 201, `POST /v1/sessions 未建出会话：${created.status} ${JSON.stringify(created.body)}`);
  const a = await openSse(id);
  assert.ok(await a.next((e) => e.type === "live"), `${label}：A 端 SSE 没连上（缺 live 边界帧）`);
  const b = await openSse(id);
  assert.ok(await b.next((e) => e.type === "live"), `${label}：B 端 SSE 没连上（缺 live 边界帧）`);
  return { id, a, b };
}

/** 一帧会话被真删除。 */
const deletedFrame = (e) => e.type === "session_deleted";
/** 子进程关闭帧（reason 区分真删除 / 只是 stop）。 */
const closedFrame = (e) => e.type === "closed";

/** 写一个最小可扫到的会话文件（`type=session` + 一条 user 消息，`hide_empty` 不会隐藏它）。 */
function writeSessionFile(n) {
  const ts = new Date(Date.UTC(2026, 11, 14, 1, 0, n)).toISOString();
  const id = `${String(n).padStart(8, "0")}-2222-4222-8222-000000000000`;
  const file = path.join(PROJECT, `${n}.jsonl`);
  const recs = [
    { type: "session", id, cwd: CWD, timestamp: ts },
    { type: "message", id: `${n}-u1`, timestamp: ts, message: { role: "user", content: [{ type: "text", text: `会话 ${n}` }] } },
  ];
  fs.writeFileSync(file, `${recs.map((r) => JSON.stringify(r)).join("\n")}\n`);
  return { id, file };
}
/** 任何一条「会话出现」的帧（用例 ① 要求「没有多出 session_added」）。 */
const addedFrame = (e) => e.type === "session_added";

try {
  // ============================================================
  // ① DELETE?delete=1 ⇒ 两个订阅端各恰好 1 帧 session_deleted，且无 session_added
  // ============================================================
  const one = await twoSubscribers("deleted-a");
  const del = await api("DELETE", `/v1/sessions/${one.id}?delete=1`);
  check(
    "DELETE?delete=1 ⇒ 200 {deleted:true}（本用例磁盘无文件 ⇒ file:false 也广播）",
    del.status === 200 && del.body?.deleted === true && del.body?.file === false,
    `${del.status} ${JSON.stringify(del.body)}`,
  );
  const frameA = await one.a.next(deletedFrame);
  const frameB = await one.b.next(deletedFrame);
  check("①B 端在 DELETE?delete=1 后恰好 1 帧 session_deleted", frameB?.event?.id === one.id, JSON.stringify(frameB?.event ?? null));
  check("①A 端（另一条订阅）也收到同一帧（广播是全局的，不是发给发起者）", frameA?.event?.id === one.id, JSON.stringify(frameA?.event ?? null));
  const extraB = await one.b.drain((e) => deletedFrame(e) || addedFrame(e), 500);
  const extraA = await one.a.drain((e) => deletedFrame(e) || addedFrame(e), 100);
  check("①B 端没有第 2 帧 session_deleted、也没有 session_added", extraB.length === 0, JSON.stringify(extraB.map((x) => x.event)));
  check("①A 端同样没有多余帧", extraA.length === 0, JSON.stringify(extraA.map((x) => x.event)));
  // 真删除的 `closed` 仍报 `deleted`（客户端据此摘行，与 stop 区分）。
  const closedDeleted = await one.b.next(closedFrame);
  check("①DELETE?delete=1 ⇒ closed 帧 reason === \"deleted\"（真删除这条不变）", closedDeleted?.event?.reason === "deleted", JSON.stringify(closedDeleted?.event ?? null));

  // ============================================================
  // ② DELETE（不带 delete=1）= stop ⇒ 0 帧
  // ============================================================
  const two = await twoSubscribers("stopped-b");
  const stop = await api("DELETE", `/v1/sessions/${two.id}`);
  check(
    "DELETE 不带 delete=1 ⇒ 200 {stopped:true}（不走删除分支）",
    stop.status === 200 && stop.body?.stopped === true && stop.body?.deleted === undefined,
    `${stop.status} ${JSON.stringify(stop.body)}`,
  );
  const stopSeq = await two.b.drain((e) => deletedFrame(e) || addedFrame(e), 600);
  check("②DELETE 不带 delete=1（stop）⇒ 0 帧 session_deleted", stopSeq.length === 0, JSON.stringify(stopSeq.map((x) => x.event)));

  // ============================================================
  // ⑤ stop 路径的 closed.reason 必须是 "stopped"（不是 "deleted"）
  //    旧形状（stop 也发 "deleted"）会让客户端以为会话没了，得回打一次 /state 复核。
  // ============================================================
  const closedStop = await two.b.next(closedFrame);
  check(
    "⑤DELETE 不带 delete=1（stop）⇒ SSE 收到 closed 帧，且 reason === \"stopped\"（不是 deleted）",
    closedStop?.event?.type === "closed" && closedStop?.event?.reason === "stopped",
    JSON.stringify(closedStop?.event ?? null),
  );

  // ============================================================
  // ③ 帧形状逐字段：type/id/reason 三键、值逐字、raw 帧无 `id:` 行
  // ============================================================
  const shape = frameB?.event ?? null;
  check("③帧恰好三个键 type/id/reason（不像 session_added 那样带 session/lineage）", JSON.stringify(Object.keys(shape ?? {})) === JSON.stringify(["type", "id", "reason"]), JSON.stringify(Object.keys(shape ?? {})));
  check("③type === \"session_deleted\"", shape?.type === "session_deleted", String(shape?.type));
  check("③id 逐字等于被删会话 id", shape?.id === one.id, `${shape?.id} vs ${one.id}`);
  check("③reason === \"delete\"", shape?.reason === "delete", String(shape?.reason));
  check("③raw 帧只有一行 `data: `，没有 `id:` 行（不占会话 seq）", frameB?.raw?.split("\n").length === 1 && frameB.raw.startsWith("data: ") && !frameB.raw.includes("\nid: "), JSON.stringify(frameB?.raw ?? null));

  await one.a.close();
  await one.b.close();
  await two.a.close();
  await two.b.close();

  // ============================================================
  // ④ 磁盘上真有这条会话（file:true）也发：订阅挂在另一条无关的 live 会话上，
  //    证明广播与「被删会话是否活着」无关（非 live 会话照样广播给所有全局订阅者）。
  // ============================================================
  const holder = await twoSubscribers("holder-c");
  const backed = writeSessionFile(7);
  const delFile = await api("DELETE", `/v1/sessions/${backed.id}?delete=1`);
  check("④DELETE?delete=1（磁盘有这条）⇒ 200 {deleted:true, file:true}", delFile.status === 200 && delFile.body?.deleted === true && delFile.body?.file === true, `${delFile.status} ${JSON.stringify(delFile.body)}`);
  check("④磁盘文件真的从磁盘消失", !fs.existsSync(backed.file));
  const frameBacked = await holder.b.next(deletedFrame);
  check("④file:true 也发同一帧（id 是被删的那条，不是订阅所在的会话）", frameBacked?.event?.id === backed.id && frameBacked?.event?.reason === "delete", JSON.stringify(frameBacked?.event ?? null));
  const extraHolder = await holder.b.drain((e) => deletedFrame(e) || addedFrame(e), 400);
  check("④订阅端没有多出帧", extraHolder.length === 0, JSON.stringify(extraHolder.map((x) => x.event)));
  await holder.a.close();
  await holder.b.close();

  // ============================================================
  // ⑥ LIVE-1R：DELETE?delete=1 被拒时不得先 stop / 广播 / 删文件，也不得在错误里回显主机路径
  //    （隔离子进程：src 复制到无 node_modules 的临时目录，core 与 CLI 均不可用）。
  // ============================================================
  {
    const probeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-sd-none-oracle-"));
    try {
      const app = path.join(probeRoot, "app");
      fs.cpSync(path.join(SRC_DIR), path.join(app, "src"), { recursive: true });
      fs.copyFileSync(path.join(REPO, "package.json"), path.join(app, "package.json"));
      const runRoot = path.join(probeRoot, "run");
      const emptyBin = path.join(runRoot, "bin");
      for (const d of [runRoot, emptyBin, path.join(runRoot, "home")]) fs.mkdirSync(d, { recursive: true });
      const runner = path.join(app, "delete-probe.mjs");
      fs.writeFileSync(
        runner,
        `import fs from "node:fs";
import path from "node:path";
import { createHubServer } from "./src/server.mjs";
const [root] = process.argv.slice(2);
const id = "77777777-7777-4777-8777-777777777777";
const cwd = path.join(root, "proj");
fs.mkdirSync(cwd, { recursive: true });
const ts = new Date().toISOString();
const proj = path.join(process.env.PI_CODING_AGENT_SESSION_DIR, "--" + cwd.replace(/^\\//, "").replace(/\\//g, "-") + "--");
fs.mkdirSync(proj, { recursive: true });
const file = path.join(proj, ts.replace(/[:.]/g, "-") + "_" + id + ".jsonl");
fs.writeFileSync(file, [
  { type: "session", id, cwd, timestamp: ts },
  { type: "message", id: "u1", parentId: null, timestamp: ts, message: { role: "user", content: [{ type: "text", text: "受保护会话" }] } },
].map((x) => JSON.stringify(x)).join("\\n") + "\\n");
const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
const stops = [];
hub.registry.live.set(id, {
  id, cwd, sessionFile: file, closed: false, state: { status: "idle" },
  stop(reason) { stops.push(reason); this.closed = true; },
  snapshot() { return { id, cwd, status: "idle", sessionFile: file }; },
});
const addr = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = "http://127.0.0.1:" + addr.port;
const ac = new AbortController();
const sse = await fetch(base + "/v1/events", { headers: { authorization: "Bearer " + hub.token }, signal: ac.signal });
const frames = [];
const reader = sse.body.getReader();
const decoder = new TextDecoder();
let buf = "";
const pumping = (async () => {
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\\n\\n")) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const line = block.split("\\n").find((l) => l.startsWith("data: "));
        if (!line) continue;
        try { frames.push(JSON.parse(line.slice(6))); } catch {}
      }
    }
  } catch {}
})();
await new Promise((r) => setTimeout(r, 120));
const res = await fetch(base + "/v1/sessions/" + id + "?delete=1", { method: "DELETE", headers: { authorization: "Bearer " + hub.token } });
const body = await res.json().catch(() => null);
await new Promise((r) => setTimeout(r, 300));
ac.abort();
await pumping.catch(() => {});
console.log(JSON.stringify({ sseStatus: sse.status, sseDeleted: frames.filter((f) => f.type === "session_deleted").length, status: res.status, body, stops, fileExists: fs.existsSync(file), filePath: file }));
await hub.close?.();
`,
      );
      const run = spawnSync(process.execPath, [runner, runRoot], {
        cwd: app,
        encoding: "utf8",
        timeout: 30_000,
        env: {
          ...process.env,
          HOME: path.join(runRoot, "home"),
          PATH: emptyBin,
          PI_HUB_AGENT_DIR: path.join(runRoot, "agent"),
          PI_CODING_AGENT_DIR: path.join(runRoot, "agent"),
          PI_HUB_CONFIG_DIR: path.join(runRoot, "config"),
          PI_CODING_AGENT_SESSION_DIR: path.join(runRoot, "sessions"),
          PI_HUB_UPLOAD_DIR: path.join(runRoot, "uploads"),
          PI_MAILBOX_DIR: path.join(runRoot, "mailbox"),
          PI_HUB_WEB: "off",
        },
      });
      const runOut = `${run.stdout ?? ""}${run.stderr ?? ""}`;
      let parsed = null;
      try { parsed = JSON.parse(runOut.trim().split("\n").pop()); } catch {}
      const errMsg = String(parsed?.body?.error?.message ?? "");
      check("⑥DELETE?delete=1 归属判据不可用 ⇒ 409 session_locked", run.status === 0 && parsed?.status === 409 && parsed?.body?.error?.code === "session_locked", `${run.status} ${runOut.slice(0, 300)}`);
      check("⑥拒绝前不 stop 子进程、不删会话文件、不广播 session_deleted", parsed && parsed.stops.length === 0 && parsed.fileExists === true && parsed.sseStatus === 200 && parsed.sseDeleted === 0, JSON.stringify({ stops: parsed?.stops, fileExists: parsed?.fileExists, sseStatus: parsed?.sseStatus, sseDeleted: parsed?.sseDeleted }));
      check("⑥错误不回显主机路径（不含会话文件/临时根）", Boolean(parsed) && !errMsg.includes(String(parsed.filePath ?? "\u0000")) && !errMsg.includes(probeRoot) && !errMsg.includes(runRoot) && !errMsg.includes("/tmp/"), errMsg);
    } finally {
      fs.rmSync(probeRoot, { recursive: true, force: true });
    }
  }
} finally {
  await hub.close?.();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures === 0 ? "SESSION-DELETED: OK" : `SESSION-DELETED: ${failures} FAILURE(S)`);
if (!SELFTEST) process.exit(failures === 0 ? 0 : 1);

// ============================================================
// 阴性控制：把 src/ 副本改成旧形状，同一套断言必须判红
// ============================================================
/** 只允许命中一次（锚点漂了这条自测就退化成恒真）。 */
function replaceOnce(src, find, replace, label) {
  if (src.split(find).length !== 2) throw new Error(`坏样本锚点不唯一/不存在：${label} ← ${JSON.stringify(find)}`);
  return src.replace(find, replace);
}

const CALL = "            broadcastSessionDeleted(sessionId);\n";
const STOP_ONLY = '          if (live) live.stop("stopped");\n';
const MUTANTS = [
  {
    name: "删掉广播（删完不告诉任何人）",
    expect: "恰好 1 帧 session_deleted",
    apply(src) {
      return replaceOnce(src, CALL, "", "广播调用");
    },
  },
  {
    name: "广播挪到 delete=1 判断之外（stop 也发）",
    expect: "⇒ 0 帧 session_deleted",
    apply(src) {
      let out = replaceOnce(src, CALL, "", "广播调用");
      out = replaceOnce(
        out,
        STOP_ONLY,
        `${STOP_ONLY}          broadcastSessionDeleted(sessionId);\n`,
        "stop 分支",
      );
      return out;
    },
  },
  {
    name: "stop 路径的 closed.reason 改回 \"deleted\"（旧形状）",
    expect: 'reason === "stopped"',
    apply(src) {
      return replaceOnce(src, '          if (live) live.stop("stopped");\n', '          if (live) live.stop("deleted");\n', "stop reason");
    },
  },
];

/** 在子进程里跑本文件（默认场景）。 */
function runSelf(src) {
  const env = { ...process.env, PI_HUB_SESSION_DELETED_SRC: src };
  const r = spawnSync(process.execPath, [SELF], { encoding: "utf8", env, timeout: 300_000 });
  return { status: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

let bad = 0;
const realSrc = path.join(REPO, "src");
for (const [index, mutant] of MUTANTS.entries()) {
  const dir = fs.mkdtempSync(path.join(TMP_BASE, `session-deleted-mutant-${index}-`));
  try {
    // 副本保留同样布局（`src/` + `package.json`）：`src/update-cache.mjs` 在 import 期会读 `<..>/package.json`。
    const copySrc = path.join(dir, "src");
    fs.cpSync(realSrc, copySrc, { recursive: true });
    fs.copyFileSync(path.join(REPO, "package.json"), path.join(dir, "package.json"));
    const file = path.join(copySrc, "server.mjs");
    let mutated;
    try {
      mutated = mutant.apply(fs.readFileSync(file, "utf8"));
    } catch (err) {
      console.error(`[selftest] FAIL ${mutant.name}：${err.message}`);
      bad++;
      continue;
    }
    fs.writeFileSync(file, mutated);
    const run = runSelf(copySrc);
    const failed = run.out.split("\n").filter((line) => line.startsWith("FAIL "));
    if (run.status !== 0 && run.out.includes(mutant.expect)) {
      console.log(`[selftest] OK ${mutant.name} → 红（${failed.length} 条失败，含「${mutant.expect}」）`);
      for (const line of failed) console.log(`       ${line}`);
    } else {
      console.error(`[selftest] FAIL ${mutant.name} → 仍绿（rc=${run.status}）`);
      for (const line of failed) console.error(`       ${line}`);
      bad++;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
if (bad) process.exit(1);
console.log(`[selftest] OK ${MUTANTS.length} 类坏实现全部必红`);
process.exit(0);
