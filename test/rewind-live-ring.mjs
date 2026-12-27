#!/usr/bin/env node
/**
 * `/tree` 换叶后的 live 回放窗口与顺序三元组计数（dispatch-r12 S3 / U6 根治）。
 *
 * 根因（`docs/archive/dispatch-r12/LANE-W1.md` §6.2）：
 *   - `/tree` 只改 pi 内存 leaf、不 emit 事件 ⇒ live 会话的 ring 里仍留着旧分支的整段事件；
 *     页面刷新/重连（`since=0`）整段回放 ⇒ 旧分支消息重新出现在列表底部；
 *   - `turnIndex/messageIndex` 每次 spawn 从 0 起、换叶后也不重算 ⇒ live key（`L<turn>:<msg>`）
 *     与 `/history`（按活动路径重算）撞号/错位。
 *
 * 判据：
 *   R1 `/tree u2` 成功（真 HTTP 路由 + 真 `LiveSession` 的 ring/seq）：
 *      - ring 截断：换叶前的旧分支帧（第二问 / 答二）不再在 ring 里（窗口丢空，`seq` 不重置也不虚增）；
 *      - `since=0` 重连（真 SSE）回放段为空，旧分支一个字都不回放；
 *      - `turnIndex/messageIndex` 按活动路径重算（u1,a1 ⇒ 1/1），新分支首帧接在换叶后 seq 递增，
 *        新分支首条 assistant 帧与 `/history` 按活动路径重算的 key 一致（2/2，不接旧分支的 2 号撞号）；
 *   R2 spawn/resume（真 `LiveSession.start()` + 假 pi）：计数按会话文件活动路径种入
 *      （2/2，旁支旧分支不算），续会话首条 assistant 帧 = 3/3；
 *   R3 attach tailer（真 `AttachedSession` + 尾部轮询）：桌面端换叶后在新分支追加（新记录
 *      `parentId` ≠ 上一条 `id`）⇒ ring 截断（旧分支续问的帧被清）、`since=0` 回放只含换叶后帧、
 *      计数按活动路径重算（首条 assistant = 2/2）。
 *
 * 不 spawn 真 pi（除 R2 用 `test/fixtures/fake-pi.mjs`，不联网、不读真会话库）、不碰生产 hub。
 * `--selftest`：把 `src/` 复制到临时目录做变异，改回旧形状（不清 ring / 不重算计数 / 不感知换叶 /
 * spawn 不从活动路径种入）必须变红；坏样本锚点不唯一/不存在也计 FAIL。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.join(HERE, "..");
const SRC = path.join(HUB, "src");
const EXT = path.join(HUB, "extensions");
const PKG = path.join(HUB, "package.json");
const SELFTEST = process.argv.includes("--selftest");

const TMP_BASE = path.join(HUB, ".tmp-tests");
fs.mkdirSync(TMP_BASE, { recursive: true });
const tmp = fs.mkdtempSync(path.join(TMP_BASE, "rewind-live-ring-"));
for (const d of ["config", "uploads", "sessions", "runs", "agent"]) fs.mkdirSync(path.join(tmp, d), { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = path.join(tmp, "sessions");
process.env.PI_SUBAGENT_RUNS_DIR = path.join(tmp, "runs");
process.env.PI_HUB_AGENT_DIR = path.join(tmp, "agent");
process.env.PI_HUB_PI_BIN = path.join(HERE, "fixtures", "fake-pi.mjs");
process.env.FAKE_PI_SPAWN_LOG = path.join(tmp, "spawn.log");
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;

const core = await import("pi-session-integrity/core");

const TS = "2026-01-01T00:00:00.000Z";
const TS_MS = 1_700_000_000_000;
/** 会话文件里的一条 message 记录（树：`id` + `parentId`）。 */
const rec = (id, parentId, role, text) => ({
  type: "message",
  id,
  parentId,
  timestamp: TS,
  message: { role, content: [{ type: "text", text }], ...(role === "assistant" ? { stopReason: "end_turn" } : {}) },
});
// 当前活动分支：u1 → a1 → u2 → a2（leaf=a2）；旁支旧消息 u9（parent=a1）不在活动路径上
const ENTRIES = [
  rec("u1", null, "user", "第一问"),
  rec("a1", "u1", "assistant", "答一"),
  rec("u2", "a1", "user", "第二问"),
  rec("a2", "u2", "assistant", "答二"),
  rec("u9", "a1", "user", "旁支旧问"),
];

const userStart = (text, tsMs = TS_MS) => [
  { type: "message_start", message: { role: "user", content: [{ type: "text", text }], timestamp: tsMs } },
  { type: "message_end", message: { role: "user", content: [{ type: "text", text }], timestamp: tsMs } },
];
const assistantEvents = (text, tsMs = TS_MS) => [
  { type: "message_start", message: { role: "assistant", content: [{ type: "text", text }], timestamp: tsMs } },
  { type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], timestamp: tsMs, stopReason: "end_turn" } },
];
const feed = (session, recs) => {
  for (const r of recs) session.onStdout(`${JSON.stringify(r)}\n`);
};

/**
 * 假 pi 子进程（R1 用）：`stdin.write` 收 RPC 请求、按 pi 线格式回 `response`。
 * 响应必须异步（`setTimeout(0)`）：`LiveSession.command` 先写 stdin 再 `pending.set`，同步回会掉响应。
 * `prompt /hub-rewind <entryId>` 按目标 user 的 `parentId` 换叶（leafIdRef 是活的 env 对象）。
 */
function attachFakeChild(session, { entries, leafIdRef }) {
  const child = new EventEmitter();
  child.pid = process.pid;
  child.stdin = {
    writable: true,
    destroyed: false,
    on: () => {},
    write: (line) => {
      let req;
      try {
        req = JSON.parse(String(line));
      } catch {
        return;
      }
      const reply = (data) => setTimeout(() => session.onStdout(`${JSON.stringify({ type: "response", id: req.id, success: true, data })}\n`), 0);
      if (req.type === "get_entries") return reply({ entries, leafId: leafIdRef.value });
      if (req.type === "get_commands") return reply({ commands: [{ name: "hub-rewind", description: "rewind", source: "extension" }] });
      if (req.type === "prompt") {
        const m = /^\/hub-rewind\s+(\S+)$/.exec(String(req.message ?? ""));
        if (m) {
          const target = entries.find((e) => e.id === m[1]);
          if (target) leafIdRef.value = target.parentId ?? null;
          return reply({ disposition: "handled" });
        }
        return reply({ disposition: "started" });
      }
      return reply({});
    },
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  session.child = child;
  session.childExited = true; // 关会话时别按 pid 发信号（没真的 spawn）
  return child;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await sleep(25);
  }
  return false;
}
function appendLine(file, record) {
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`, "utf8");
}

/**
 * 读一段 SSE，直到边界帧 `{type:"live"}` 出现（或超时）。
 * @returns {Promise<{before:any[], gap:any|null}>} `before` = 边界之前的 data 帧（ring 回放段）
 */
async function readReplay(url, authorization, maxMs = 1500) {
  const ac = new AbortController();
  const frames = [];
  let gap = null;
  let boundary = false;
  const started = Date.now();
  const res = await fetch(url, { headers: { authorization }, signal: ac.signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLine = block.split("\n").find((l) => l.startsWith("data: "));
          if (!dataLine) continue;
          let ev;
          try {
            ev = JSON.parse(dataLine.slice(6));
          } catch {
            continue;
          }
          if (ev.type === "gap") {
            gap = ev;
            continue;
          }
          if (ev.type === "live") {
            boundary = true;
            return;
          }
          if (!boundary) frames.push(ev);
        }
      }
    } catch {
      /* aborted */
    }
  })();
  while (!boundary && Date.now() - started < maxMs) await sleep(20);
  ac.abort();
  try {
    await reader.cancel();
  } catch {
    /* ignore */
  }
  await Promise.race([pump, sleep(200)]);
  return { before: frames, gap };
}

async function runAssertions(mod) {
  const results = [];
  const ok = (name, pass, detail = "") => results.push({ name, ok: Boolean(pass), detail: String(detail ?? "") });
  const { createHubServer } = mod.server;
  const { LiveSession } = mod.piSession;
  const { AttachedSession } = mod.attached;
  const { activeHistoryMessages, countersFromMessages, readHistory } = mod.sessionsIndex;

  // ---------- R1 /tree 成功后 ring 截断 + since=0 不回放旧分支 + 计数重算 ----------
  {
    const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
    const address = await hub.listen({ port: 0, host: "127.0.0.1" });
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { authorization: `Bearer ${hub.token}`, "content-type": "application/json" };
    const id = "s-rewind-ring";
    const leafIdRef = { value: "a2" };
    const session = new LiveSession({ id, cwd: tmp, name: "回滚环测试", model: null, sessionFile: null, log: () => {}, noToken: true });
    session.ready = true;
    session.state.status = "idle";
    attachFakeChild(session, { entries: ENTRIES, leafIdRef });
    hub.registry.live.set(id, session);
    try {
      // 旧分支两轮历史进 ring（模拟 `/tree` 之前 live 已经跑过的 u1/a1/u2/a2）
      feed(session, [...userStart("第一问"), ...assistantEvents("答一"), ...userStart("第二问"), ...assistantEvents("答二")]);
      ok(
        "R1 前提：/tree 之前旧分支事件确实在 ring 里（第二问 / 答二）",
        session.ring.some((e) => e.type === "user_message" && e.text === "第二问") &&
          session.ring.some((e) => e.type === "assistant_message" && e.text === "答二"),
        session.ring.map((e) => `${e.seq}:${e.type}`).join(","),
      );
      ok(
        "R1 前提：/tree 前计数 turnIndex=2 / messageIndex=2（旧分支全量口径）",
        session.turnIndex === 2 && session.messageIndex === 2,
        `turn=${session.turnIndex} msg=${session.messageIndex}`,
      );
      const seqBefore = session.seq;

      const res = await fetch(`${base}/v1/sessions/${id}/command`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "/tree u2" }),
      });
      const body = await res.json();
      ok(
        "R1 /tree u2 → 200 + leafId=a1（同会话原地换叶）",
        res.status === 200 && body?.ok === true && body?.leafId === "a1",
        `status=${res.status} body=${JSON.stringify(body).slice(0, 160)}`,
      );

      ok(
        "R1 ring 截断：换叶后 ring 为空（旧分支帧不再可回放；seq 不重置也不虚增）",
        session.ring.length === 0 && session.seq === seqBefore,
        `ring=${session.ring.length} seq=${session.seq} before=${seqBefore}`,
      );
      ok(
        "R1 计数按活动路径重算：/tree u2 后 turnIndex=1 / messageIndex=1（活动路径 u1,a1，不是旧分支的 2/2）",
        session.turnIndex === 1 && session.messageIndex === 1,
        `turn=${session.turnIndex} msg=${session.messageIndex}`,
      );

      // R1b 幂等 unchanged：再点 /tree u2（leaf 已是 parent a1）也要清掉残留 ring 并按活动路径重算计数
      feed(session, [...userStart("残留旧帧")]);
      const ringBeforeIdem = session.ring.length;
      const resecond = await fetch(`${base}/v1/sessions/${id}/command`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "/tree u2" }),
      });
      const bodySecond = await resecond.json();
      ok(
        "R1b 幂等 unchanged：当前 leaf 已在落点 ⇒ 200 unchanged:true 且仍 resetRing/计数对齐活动路径（1/1）",
        ringBeforeIdem > 0 && resecond.status === 200 && bodySecond?.unchanged === true &&
          session.ring.length === 0 && session.turnIndex === 1 && session.messageIndex === 1,
        `ringBefore=${ringBeforeIdem} status=${resecond.status} unchanged=${bodySecond?.unchanged} ring=${session.ring.length} counters=${session.turnIndex}/${session.messageIndex}`,
      );

      const seqAfterIdem = session.seq;
      const replay = await readReplay(`${base}/v1/sessions/${id}/events?since=0`, headers.authorization);
      ok(
        "R1 since=0 重连：回放段为空（旧分支一个字都不回放）且无 gap 帧",
        replay.gap === null && replay.before.length === 0,
        `gap=${JSON.stringify(replay.gap)} before=${JSON.stringify(replay.before.map((e) => `${e.seq}:${e.type}`))}`,
      );

      // 换叶后发新分支（u3 接 a1，a3 接 u3）
      feed(session, [...userStart("新分支问"), ...assistantEvents("新分支答")]);
      const first = session.ring[0];
      const newAssistant = session.ring.find((e) => e.type === "assistant_message" && e.text === "新分支答");
      ok(
        "R1 换叶后新帧接着换叶后 seq 递增（第一帧 = 新分支 user_message，seq = 换叶前 + 1；ring 里无旧分支帧）",
        first?.type === "user_message" &&
          first?.text === "新分支问" &&
          first?.seq === seqAfterIdem + 1 &&
          session.ring.every((e) => e.seq > seqAfterIdem) &&
          !session.ring.some((e) => e.text === "第二问" || e.text === "答二"),
        session.ring.map((e) => `${e.seq}:${e.type}`).join(","),
      );
      const histEntries = [...ENTRIES, rec("u3", "a1", "user", "新分支问"), rec("a3", "u3", "assistant", "新分支答")];
      const expect = countersFromMessages(activeHistoryMessages(histEntries, "a3"));
      ok(
        "R1 换叶后新分支 assistant 帧 key 与 /history 活动路径重算一致（turnIndex=2 / messageIndex=2，不撞号）",
        expect.turnIndex === 2 &&
          expect.messageIndex === 2 &&
          newAssistant?.turnIndex === expect.turnIndex &&
          newAssistant?.messageIndex === expect.messageIndex,
        `history=${JSON.stringify(expect)} frame=${JSON.stringify(newAssistant && { t: newAssistant.turnIndex, m: newAssistant.messageIndex })}`,
      );
    } finally {
      try {
        hub.registry.live.delete(id);
      } catch {
        /* ignore */
      }
      try {
        session.stop("test");
      } catch {
        /* ignore */
      }
      try {
        await hub.close?.();
      } catch {
        /* ignore */
      }
    }
  }

  // ---------- R2 spawn/resume：按活动路径种入 turnIndex/messageIndex ----------
  {
    const file = path.join(tmp, "sessions", "rewind-live-ring-resume.jsonl");
    const records = [
      rec("u1", null, "user", "第一问"),
      rec("a1", "u1", "assistant", "答一"),
      rec("u9", "a1", "user", "旁支旧问"),
      rec("a9", "u9", "assistant", "旁支旧答"),
      rec("u2", "a1", "user", "第二问"),
      rec("a2", "u2", "assistant", "答二"),
    ];
    fs.writeFileSync(file, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
    process.env.FAKE_PI_SESSION_FILE = file;
    const session = new LiveSession({ id: "s-resume-counters", cwd: tmp, name: null, model: null, sessionFile: null, log: () => {}, noToken: true });
    try {
      await session.start();
      const fromHistory = countersFromMessages(readHistory(file));
      ok(
        "R2 spawn/resume：计数按活动路径种入（turnIndex=2 / messageIndex=2，旁支旧分支不算，不从 0 起）",
        fromHistory.turnIndex === 2 &&
          fromHistory.messageIndex === 2 &&
          session.turnIndex === fromHistory.turnIndex &&
          session.messageIndex === fromHistory.messageIndex,
        `history=${JSON.stringify(fromHistory)} session=${session.turnIndex}/${session.messageIndex}`,
      );
      // 真实 pi 在 message_end(user) 后把该条 append 进会话文件；同步补一条让 entryId 解析立即可得
      // （否则会走短重试窗口，assistant 事件在缓冲里等超时才放出）。
      appendLine(file, {
        type: "message",
        id: "u3",
        parentId: "a2",
        timestamp: TS,
        message: { role: "user", content: [{ type: "text", text: "续问" }], timestamp: TS_MS + 1000 },
      });
      feed(session, [...userStart("续问", TS_MS + 1000), ...assistantEvents("续答", TS_MS + 1000)]);
      const next = session.ring.find((e) => e.type === "assistant_message" && e.text === "续答");
      ok(
        "R2 续会话首条 assistant 帧 turnIndex=3 / messageIndex=3（接在活动路径之后，不与历史 turn 1 撞号）",
        next?.turnIndex === 3 && next?.messageIndex === 3,
        JSON.stringify(next && { t: next.turnIndex, m: next.messageIndex }),
      );
    } finally {
      try {
        session.stop("test");
      } catch {
        /* ignore */
      }
    }
  }

  // ---------- R3 attach tailer：桌面端换叶后追加 ⇒ ring 截断 + since=0 不回放旧分支 + 计数重算 ----------
  {
    const file = path.join(tmp, "sessions", "rewind-live-ring-attach.jsonl");
    const records = [
      { type: "session", id: "s-attach-tree", cwd: tmp, timestamp: TS },
      rec("u1", null, "user", "第一问"),
      rec("a1", "u1", "assistant", "答一"),
      rec("u2", "a1", "user", "第二问"),
      rec("a2", "u2", "assistant", "答二"),
    ];
    fs.writeFileSync(file, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
    // owner 指针（假「桌面 pi」= 本测试进程 pid）：`readOwner` 判活 ⇒ tailer 不 stop("owner_gone")
    const claim = core.tryClaimOwner(file, { pid: process.pid, cwd: tmp, token: "fixture" }, { agentDir: process.env.PI_HUB_AGENT_DIR });
    ok("R3 前提：owner 指针认领成功（attach tailer 判活）", claim.ok === true, String(claim.reason ?? ""));
    const session = new AttachedSession({ id: "s-attach-tree", cwd: tmp, name: null, model: null, sessionFile: file, owner: claim.owner, log: () => {} });
    try {
      await session.start();
      ok("R3 前提：attach 打开时 treeLeafId 基线 = 文件末条（a2）", session.treeLeafId === "a2", String(session.treeLeafId));
      // ① 桌面端在旧分支上继续发一条（parentId=a2）：tailer 照常发 user_message ⇒ 旧分支帧进 ring
      appendLine(file, rec("u2b", "a2", "user", "旧分支续问"));
      const oldInRing = await waitFor(() => session.ring.some((e) => e.type === "user_message" && e.text === "旧分支续问"));
      ok(
        "R3 前提：旧分支追加照常进 ring（attach 发 user_message「旧分支续问」）",
        oldInRing,
        session.ring.map((e) => `${e.seq}:${e.type}`).join(","),
      );
      const seqBefore = session.seq;
      // ② 桌面端 /tree 回滚到 u2 之前（leaf=a1）并发送新分支消息（parentId=a1 ≠ 上一条 a2）
      appendLine(file, rec("u3", "a1", "user", "新分支问"));
      const switched = await waitFor(() => session.ring.some((e) => e.type === "user_message" && e.text === "新分支问"));
      ok(
        "R3 attach 换叶感知：parentId 跳了（a1 ≠ a2）⇒ ring 截断（换叶前帧被清，第一帧 = 新分支 user_message，seq = 换叶前 + 1）",
        switched &&
          session.ring[0]?.type === "user_message" &&
          session.ring[0]?.text === "新分支问" &&
          session.ring[0]?.seq === seqBefore + 1 &&
          !session.ring.some((e) => e.seq <= seqBefore),
        session.ring.map((e) => `${e.seq}:${e.type}`).join(","),
      );
      ok(
        "R3 attach 换叶后 ring 不再含旧分支帧（旧分支续问 被清掉）",
        !session.ring.some((e) => e.text === "旧分支续问"),
        session.ring.map((e) => e.text ?? e.type).join(","),
      );
      ok(
        "R3 attach 换叶后计数按活动路径重算（u1,a1 + 新分支 user ⇒ turnIndex=2 / messageIndex=1）",
        session.turnIndex === 2 && session.messageIndex === 1,
        `turn=${session.turnIndex} msg=${session.messageIndex}`,
      );
      const replayed = [];
      const off = session.subscribe((ev) => replayed.push(ev), 0);
      off();
      ok(
        "R3 attach since=0 回放只含换叶后帧（新分支 user_message；旧分支续问 不再回放）",
        replayed.length > 0 &&
          replayed[0]?.type === "user_message" &&
          replayed[0]?.text === "新分支问" &&
          !replayed.some((e) => e.text === "旧分支续问"),
        replayed.map((e) => `${e.seq}:${e.type}`).join(","),
      );
      // ③ 新分支 assistant（parentId=u3）
      appendLine(file, rec("a3", "u3", "assistant", "新分支答"));
      const gotAssistant = await waitFor(() => session.ring.some((e) => e.type === "assistant_message" && e.text === "新分支答"));
      const a = session.ring.find((e) => e.type === "assistant_message" && e.text === "新分支答");
      const expect = countersFromMessages(activeHistoryMessages(readSessionRecordsOf(mod, file), "a3"));
      ok(
        "R3 attach 换叶后首条 assistant 帧 turnIndex=2 / messageIndex=2（与 /history 活动路径重算一致）",
        gotAssistant && expect.turnIndex === 2 && expect.messageIndex === 2 && a?.turnIndex === 2 && a?.messageIndex === 2,
        `history=${JSON.stringify(expect)} frame=${JSON.stringify(a && { t: a.turnIndex, m: a.messageIndex })}`,
      );
      session.emit({ type: "user_message", text: "旧分支残留", source: "attach" });
      const beforeOverlay = session.ring.length;
      const overlayOk = session.applyLeafOverlay("u2", "a1");
      ok(
        "R3 attach applyLeafOverlay（relay rewind 落盘前 overlay）也 resetRing + 按活动路径重算计数（u1,a1 ⇒ 1/1）",
        overlayOk && beforeOverlay > 0 && session.ring.length === 0 && session.turnIndex === 1 && session.messageIndex === 1,
        `overlay=${overlayOk} ringBefore=${beforeOverlay} ring=${session.ring.length} counters=${session.turnIndex}/${session.messageIndex}`,
      );
    } finally {
      try {
        session.stop("test");
      } catch {
        /* ignore */
      }
    }
  }

  return results;
}

/** 读一份会话文件的原始记录（`/history` 活动路径重算的输入，与 `readSessionRecords` 同源）。 */
const readSessionRecordsOf = (mod, file) => mod.sessionsIndex.readSessionRecords(file);

async function loadModules(root) {
  const src = path.join(root, "src");
  return {
    server: await import(pathToFileURL(path.join(src, "server.mjs")).href),
    piSession: await import(pathToFileURL(path.join(src, "pi-session.mjs")).href),
    attached: await import(pathToFileURL(path.join(src, "attached-session.mjs")).href),
    sessionsIndex: await import(pathToFileURL(path.join(src, "sessions-index.mjs")).href),
  };
}

async function loadMutant(mutant, index) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `pi-hub-rewind-live-ring-mut-${index}-`));
  fs.cpSync(SRC, path.join(root, "src"), { recursive: true });
  fs.cpSync(EXT, path.join(root, "extensions"), { recursive: true });
  fs.copyFileSync(PKG, path.join(root, "package.json"));
  const modules = path.join(SRC, "..", "node_modules");
  if (fs.existsSync(modules)) fs.symlinkSync(modules, path.join(root, "node_modules"), "dir");
  for (const { file, find, replace } of mutant.edits) {
    const target = path.join(root, "src", file);
    const source = fs.readFileSync(target, "utf8");
    if (source.split(find).length !== 2) {
      fs.rmSync(root, { recursive: true, force: true });
      throw new Error(`坏样本锚点不唯一/不存在：${mutant.name} ← ${file}`);
    }
    fs.writeFileSync(target, source.replace(find, replace));
  }
  return { module: await loadModules(root), cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const MUTANTS = [
  {
    name: "改回旧形状：/tree 成功后不 resetRing（不清 ring、不重算计数）",
    edits: [
      {
        file: "server.mjs",
        find: '  if (typeof session.resetRing === "function") {\n    session.resetRing(countersFromMessages(activeHistoryMessages(after?.entries, leafId)));\n  }',
        replace: "  // mutant: no ring reset",
      },
    ],
  },
  {
    name: "resetRing 不清 ring（旧分支帧照样回放）",
    edits: [
      {
        file: "pi-session.mjs",
        find: "  resetRing({ turnIndex, messageIndex } = {}) {\n    this.ring = [];",
        replace: "  resetRing({ turnIndex, messageIndex } = {}) {",
      },
    ],
  },
  {
    name: "resetRing 不重算计数（turnIndex/messageIndex 保持旧分支读数）",
    edits: [
      {
        file: "pi-session.mjs",
        find: "    if (Number.isFinite(turnIndex)) this.turnIndex = turnIndex;\n    if (Number.isFinite(messageIndex)) this.messageIndex = messageIndex;\n  }\n\n  touch() {",
        replace: "  }\n\n  touch() {",
      },
    ],
  },
  {
    name: "spawn/resume 不从活动路径种入计数（turnIndex/messageIndex 从 0 起）",
    edits: [
      {
        file: "pi-session.mjs",
        find: "    this.adoptCounters();",
        replace: "    // mutant: counters stay 0",
      },
    ],
  },
  {
    name: "attach tailer 不感知换叶（不 resetRing、不重算计数）",
    edits: [
      {
        file: "attached-session.mjs",
        find: "      this.#noteTreeRecord(rec);\n      this.#emitRecord(rec);",
        replace: "      this.#emitRecord(rec);",
      },
    ],
  },
  {
    name: "attach applyLeafOverlay 不 resetRing（relay rewind 窗口残留旧分支）",
    edits: [
      {
        file: "attached-session.mjs",
        find: "    if (nextLeaf !== currentOverlayLeaf) {\n      this.resetRing(countersFromMessages(activeHistoryMessages(records, nextLeaf)));\n    }",
        replace: "    void nextLeaf;",
      },
    ],
  },
];

async function selftest() {
  let bad = 0;
  const real = await runAssertions(await loadModules(HUB));
  const baselineRed = real.filter((r) => !r.ok);
  if (baselineRed.length) {
    console.error("[selftest] FAIL 真实实现已经是红的");
    for (const r of baselineRed) console.error(`  - ${r.name} — ${r.detail}`);
    bad += 1;
  } else {
    console.log(`[selftest] 真实实现 ${real.length} 条断言全绿（坏样本才有意义）`);
  }
  for (const [i, mutant] of MUTANTS.entries()) {
    let loaded = null;
    try {
      loaded = await loadMutant(mutant, i);
      const failed = (await runAssertions(loaded.module)).filter((r) => !r.ok);
      if (failed.length) {
        console.log(`[selftest] OK ${mutant.name} → 红（${failed.length} 条失败：${failed.map((r) => r.name).slice(0, 2).join(" / ")}）`);
      } else {
        console.error(`[selftest] FAIL ${mutant.name} → 仍绿`);
        bad += 1;
      }
    } catch (err) {
      console.error(`[selftest] FAIL ${mutant.name} → ${err?.message ?? err}`);
      bad += 1;
    } finally {
      loaded?.cleanup();
    }
  }
  return bad;
}

let exitCode = 0;
try {
  if (SELFTEST) {
    exitCode = (await selftest()) === 0 ? 0 : 1;
  } else {
    const results = await runAssertions(await loadModules(HUB));
    for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
    const failures = results.filter((r) => !r.ok).length;
    console.log(failures === 0 ? `REWIND-LIVE-RING: OK（${results.length} 条断言）` : `REWIND-LIVE-RING: ${failures} FAILURE(S)`);
    assert.equal(failures, 0);
    exitCode = 0;
  }
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
process.exit(exitCode);
