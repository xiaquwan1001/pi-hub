#!/usr/bin/env node
/**
 * queue-reorder-r1 Stage 1 服务端验收（DESIGN §6 Stage 1）：虚拟队列层 + per-session 锁 + 帧合并 + move。
 *
 * 全部走真 HTTP + 真路由，不 spawn pi：`registry.createSession` 换成 FakeSession（记录命令序列、
 * 模拟 pi 的 queue_update 帧与 clear_queue/steer/follow_up 行为）。
 *
 * 覆盖（DESIGN Stage 1 验收 1-8）：
 *   1) 同组改序/切 kind 的重投命令序列（steering 先、followUp 后、逐条 await）+ `items[].index` 为 kind 内下标
 *      + 切 kind 保持原相对位置（省略 to.index 按 min(fromIndex,targetLen) 钳制；显式值按显式）；
 *   2) known:true 预检（参数/越界/locked/version/`/` 文本）在 clear_queue 之前；no-op 不触 pi；
 *      known:false 的等价移动 → clear_queue → restoreQueue → 200（不得清空后直接返回）；
 *   3) 并发 move/remove 串行；`/command` 的原生 `/clear` 与 move 并发串行；hold 期间中间帧不泄露（只一帧权威 queue）；
 *   4) 重投失败（disposition:"handled"、单条抛错、终快照≠next）→ restore + 500 queue_rewrite_failed；`/` 开头预检 400 未 clear；
 *   5) hold 期间 clear_queue 空帧不得清元数据（id/source/sourceTag/images 保持、无空队列帧）；
 *      queue/remove|update 复用同一链路；
 *   6) opId 重放不重复触 pi；expectedVersion 冲突带 error.data.current（`expectedVersion:null` 视同未提供）；
 *      known:false 分支（形状错 400 未 clear、越界/locked 在 clear 后 restore、id 不可解析 400 且不命中新建影子 id）；
 *      needsReconcile 分支（id 不可解析 409 queue_conflict + restore）
 *   7) 来源分类（system/user/unknown、不产 plugin、locked 默认 false）；
 *   8) 既有 queue/remove|update|clear 回归（旧字段不变 + 新字段齐全）；attach 409；子会话只读。
 *
 * `--selftest`（阴性控制）：把坏实现写进 `src/` 副本，同一套断言必须判红。
 *   坏实现：去掉锁 / 去掉 `/command /clear` 持锁 / 去掉帧合并 / hold 置位晚于 clear /
 *   hold 帧参与对账 / 忽略 disposition / no-op 不清前置 / known:true 预检失效 / 回滚丢外部新增 / 切 kind 退化为追加末尾。
 *
 * 用法：`env -u PI_SUBAGENT_CHILD node test/queue-move.mjs [--selftest]`
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SELF), "..");
const SELFTEST = process.argv.includes("--selftest");
const SRC_DIR = process.env.PI_HUB_QUEUE_MOVE_SRC ? path.resolve(process.env.PI_HUB_QUEUE_MOVE_SRC) : path.join(REPO, "src");

/** 阴性控制：坏实现副本必须判红（规则 30）。 */
if (SELFTEST) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-queue-move-selftest-"));
  const copySrc = (name, mutate) => {
    const dir = path.join(base, name);
    fs.mkdirSync(dir, { recursive: true });
    for (const f of fs.readdirSync(path.join(REPO, "src"))) {
      if (!f.endsWith(".mjs")) continue;
      let text = fs.readFileSync(path.join(REPO, "src", f), "utf8");
      text = mutate(f, text);
      fs.writeFileSync(path.join(dir, f), text);
    }
    fs.cpSync(path.join(REPO, "src", "plugin-boundary"), path.join(dir, "plugin-boundary"), { recursive: true });
    return dir;
  };
  const replaceIn = (target, from, to) => (f, text) => {
    if (f !== target) return text;
    if (!text.includes(from)) throw new Error(`selftest 锤点不命中：${target} :: ${from.slice(0, 60)}`);
    return text.replace(from, to);
  };
  const mutations = [
    [
      "no-lock",
      () =>
        copySrc("no-lock", (f, text) =>
          f === "queue-lock.mjs"
            ? "export async function acquireQueueLock() { return { release() {} }; }\nexport async function withQueueLock(session, fn) { return fn(); }\n"
            : text,
        ),
    ],
    [
      "clear-unlocked",
      () =>
        copySrc(
          "clear-unlocked",
          replaceIn(
            "server.mjs",
            "parsed.cmd.action === \"clear\" ? await withQueueLock(session, runCommand) : await runCommand()",
            "await runCommand()",
          ),
        ),
    ],
    [
      "no-frame-hold",
      () => copySrc("no-frame-hold", replaceIn("queue-shadow.mjs", "if (state.held) {", "if (false && state.held) {")),
    ],
    [
      "hold-after-clear",
      () =>
        copySrc(
          "hold-after-clear",
          replaceIn(
            "server.mjs",
            "beginQueueHold(state);\n    try {\n      const cleared = normalizeQueue(await session.command(\"clear_queue\"));",
            "try {\n      const cleared = normalizeQueue(await session.command(\"clear_queue\"));\n      beginQueueHold(state);",
          ),
        ),
    ],
    [
      "hold-frames-reconciled",
      () =>
        copySrc(
          "hold-frames-reconciled",
          replaceIn(
            "queue-shadow.mjs",
            "  if (state.held) {\n    state.pendingSnapshot = snapshot;\n    state.holdObserved.push(snapshot);",
            "  if (state.held) {\n    state.items = reconcileItems(state.items, snapshot, { knownTexts: userTextsOf(state) });\n    state.pendingSnapshot = snapshot;\n    state.holdObserved.push(snapshot);",
          ),
        ),
    ],
    [
      "ignore-disposition",
      () =>
        copySrc("ignore-disposition", replaceIn("server.mjs", "if (res?.disposition !== \"queued\") {", "if (false && res?.disposition !== \"queued\") {")),
    ],
    [
      "no-noop-early-return",
      () => copySrc("no-noop-early-return", replaceIn("server.mjs", "if (queueMoveNoop(shadowQueue,", "if (false && queueMoveNoop(shadowQueue,")),
    ],
    [
      "prevalidate-disabled",
      () => copySrc("prevalidate-disabled", replaceIn("server.mjs", "const trusted = state.known && !state.needsReconcile;", "const trusted = false;")),
    ],
    [
      "rollback-drops-external",
      () => copySrc("rollback-drops-external", replaceIn("server.mjs", "const external = externalQueueItems(state.holdObserved, cleared, next);", "const external = [];")),
    ],
    [
      "clamp-append-to-end",
      () => copySrc("clamp-append-to-end", replaceIn("queue-ops.mjs", "Math.min(from.index, targetList.length)", "targetList.length")),
    ],
    [
      "no-recent-removed-guard",
      () =>
        copySrc(
          "no-recent-removed-guard",
          replaceIn(
            "queue-shadow.mjs",
            "if (takeRecentQueueRemoved(state, target)) return false;",
            "/* negative control: recent-removed guard disabled */",
          ),
        ),
    ],
    [
      "no-image-hint-match",
      () =>
        copySrc(
          "no-image-hint-match",
          replaceIn("queue-shadow.mjs", "return delivered === item || delivered.startsWith(`${item}\\n\\n`);", "return delivered === item;"),
        ),
    ],
    [
      "hold-drops-buffer",
      () =>
        copySrc(
          "hold-drops-buffer",
          replaceIn(
            "pi-session.mjs",
            "while (this.pendingUserMessage) this.#releaseUserMessage(this.pendingUserMessage, null);",
            "this.heldRecs = [];",
          ),
        ),
    ],
  ];
  let bad = 0;
  for (const [name, build] of mutations) {
    let dir;
    try {
      dir = build();
    } catch (err) {
      console.log(`FAIL selftest:${name} — ${err.message}`);
      bad++;
      continue;
    }
    const res = spawnSync(process.execPath, [SELF], {
      env: { ...process.env, PI_HUB_QUEUE_MOVE_SRC: dir },
      encoding: "utf8",
    });
    const red = res.status !== 0;
    console.log(`${red ? "PASS" : "FAIL"} selftest:${name}（坏实现必须判红） rc=${res.status}`);
    if (!red) console.log(res.stdout.split("\n").slice(-8).join("\n"));
    if (!red) bad++;
  }
  try {
    fs.rmSync(base, { recursive: true, force: true });
  } catch {}
  process.exit(bad ? 1 : 0);
}

delete process.env.PI_SUBAGENT_CHILD;
// 短窗口调小：短窗口超时释放/needsReconcile 用例不必等 5 s。
process.env.PI_HUB_QUEUE_LOCK_PROMPT_WAIT_MS = "80";
// 本测试会开很多临时 live 会话（> 默认上限 5）：上限置 0 = 不限。
process.env.PI_HUB_MAX_LIVE = "0";

const TMP_BASE = path.join(REPO, ".tmp-tests");
fs.mkdirSync(TMP_BASE, { recursive: true });
const tmp = fs.mkdtempSync(path.join(TMP_BASE, "queue-move-"));
const SESSIONS = path.join(tmp, "sessions");
const RUNS = path.join(tmp, "runs");
const CWD = path.join(tmp, "proj");
const PROJECT = path.join(SESSIONS, "--tmp-qmove--");
for (const dir of [SESSIONS, RUNS, CWD, PROJECT]) fs.mkdirSync(dir, { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
process.env.PI_SUBAGENT_RUNS_DIR = RUNS;
process.env.PI_HUB_WEB = "off";
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;
delete process.env.PI_HUB_NO_AUTH;
for (const k of ["PI_HUB_CONFIG_DIR", "PI_HUB_UPLOAD_DIR"]) fs.mkdirSync(process.env[k], { recursive: true });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const pick = (v) => JSON.stringify(v);
const queueOf = (s) => ({ steering: [...s.queue.steering], followUp: [...s.queue.followUp] });

const { createHubServer } = await import(pathToFileURL(path.join(SRC_DIR, "server.mjs")).href);
const { queueStateOf, recordQueueUserText } = await import(pathToFileURL(path.join(SRC_DIR, "queue-shadow.mjs")).href);

/** 假会话：模拟 pi 的队列行为（clear_queue 清空+emit、steer/follow_up 入队+emit、返回 disposition）。 */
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
    this.ring = [];
    this.seq = 0;
    this.subscribers = new Set();
    this.queue = { steering: [], followUp: [] };
    this.calls = [];
    this.commandDelayMs = 0;
    this.commandOverride = null;
    this.queueFrameHook = null;
  }
  async start() {
    this.started = true;
  }
  stop(reason = "stop") {
    this.closed = true;
    this.emit({ type: "closed", reason });
    this.onClose?.();
  }
  touch() {
    this.lastActivity = Date.now();
  }
  emit(event) {
    if (event && event.type === "queue" && typeof this.queueFrameHook === "function") {
      const out = this.queueFrameHook(event);
      if (out === null || out === undefined) return null;
      event = out;
    }
    const ev = { seq: ++this.seq, ...event };
    this.ring.push(ev);
    for (const sub of this.subscribers) {
      try {
        sub(ev);
      } catch {
        /* 死订阅者忽略 */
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
      startedAt: new Date(this.startedAt ?? Date.now()).toISOString(),
      lastActivity: new Date(this.lastActivity).toISOString(),
    };
  }
  /** 模拟 pi 的 queue_update；texts 省略时按当前 queue 发。 */
  emitQueue() {
    this.emit({ type: "queue", steering: [...this.queue.steering], followUp: [...this.queue.followUp] });
  }
  defaultCommand(name, payload = {}) {
    if (name === "clear_queue") {
      const removed = { steering: [...this.queue.steering], followUp: [...this.queue.followUp] };
      this.queue = { steering: [], followUp: [] };
      this.emitQueue();
      return removed;
    }
    if (name === "steer") {
      this.queue.steering.push(payload.message);
      this.emitQueue();
      return { disposition: "queued" };
    }
    if (name === "follow_up") {
      this.queue.followUp.push(payload.message);
      this.emitQueue();
      return { disposition: "queued" };
    }
    if (name === "prompt") return { disposition: payload.streamingBehavior ? "queued" : "started" };
    return {};
  }
  async command(name, payload = {}, opts = {}) {
    this.calls.push({ name, message: typeof payload?.message === "string" ? payload.message : null, payload });
    if (this.commandDelayMs && ["clear_queue", "steer", "follow_up"].includes(name)) await sleep(this.commandDelayMs);
    if (typeof this.commandOverride === "function") {
      const out = await this.commandOverride(this, name, payload, opts);
      if (out !== undefined) return out;
    }
    return this.defaultCommand(name, payload);
  }
}

const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }), livenessScanMs: 0, reaperIntervalMs: 0 });
const sessions = new Map();
hub.registry.createSession = (opts) => {
  const s = new FakeSession({ id: opts.id, cwd: opts.cwd, name: opts.name ?? null });
  sessions.set(opts.id, s);
  return s;
};
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };
const api = async (method, p, body) => {
  const res = await fetch(base + p, {
    method,
    headers: { ...auth, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { raw: text };
  }
  return { status: res.status, body: parsed };
};
let seq = 0;
async function openLive(id) {
  const s = await hub.registry.open({ id, cwd: CWD, name: id });
  return s;
}
function seedQueue(s, { steering = [], followUp = [] }) {
  s.queue = { steering: [...steering], followUp: [...followUp] };
  s.emitQueue();
  return s;
}
const queuePath = (id) => `/v1/sessions/${encodeURIComponent(id)}/queue`;
const move = (id, body) => api("POST", `${queuePath(id)}/move`, body);
const callsText = (s) => s.calls.map((c) => `${c.name}:${c.message ?? ""}`);

// ============================================================
// A. known:false（GET queue 如实回空/0；仅形状校验在 clear 前）
// ============================================================
{
  const id = `s-false-${++seq}`;
  const s = await openLive(id);
  s.queue = { steering: ["A", "B"], followUp: ["X"] }; // pi 里已有，但 hub 还没观测过
  let r = await api("GET", queuePath(id));
  check(
    "A1 GET queue（known:false）如实回空/0 不伪造",
    r.status === 200 &&
      r.body.known === false &&
      r.body.version === 0 &&
      r.body.items.length === 0 &&
      r.body.steering.length === 0 &&
      r.body.followUp.length === 0,
    pick(r.body),
  );
  r = await move(id, { to: { kind: "steering", index: 0 } });
  check("A2 known:false 形状错（无 id 也无 from）→ 400 invalid_queue_move 且未 clear", r.status === 400 && r.body?.error?.code === "invalid_queue_move" && s.calls.length === 0, `${r.status} ${pick(r.body)} calls=${pick(s.calls)}`);
  r = await move(id, { from: { kind: "steering", index: "1" }, to: { kind: "steering", index: 0 } });
  check("A3 known:false 非整数 index 形状错 → 400 invalid_queue_index 且未 clear", r.status === 400 && r.body?.error?.code === "invalid_queue_index" && s.calls.length === 0, `${r.status} calls=${pick(s.calls)}`);
  r = await move(id, { id: "q1", to: { kind: "steering", index: 0 } });
  const names = s.calls.map((c) => c.name);
  check(
    "A4 known:false 用 id 定位不可解析 → clear 后 restore 再 400 invalid_queue_move",
    r.status === 400 && r.body?.error?.code === "invalid_queue_move" && names.includes("clear_queue") && pick(s.queue) === pick({ steering: ["A", "B"], followUp: ["X"] }),
    `${r.status} code=${r.body?.error?.code} calls=${pick(callsText(s))} queue=${pick(queueOf(s))}`,
  );
  r = await api("GET", queuePath(id));
  check(
    "A5 clear 后 known 转 true（version=1）且 items/索引已建",
    r.body.known === true && r.body.version === 1 && r.body.items.length === 3 && r.body.items.map((i) => i.index).join(",") === "0,1,0",
    pick(r.body),
  );
}

// ============================================================
// B. known:false 等价移动必须 restore 后 200；expectedVersion/越界在 clear 后 restore
// ============================================================
{
  const id = `s-false-noop-${++seq}`;
  const s = await openLive(id);
  s.queue = { steering: ["A", "B"], followUp: ["X"] };
  const r = await move(id, { from: { kind: "steering", index: 1 }, to: { kind: "steering", index: 1 } });
  check(
    "B1 known:false 等价移动 → 200 且序列 clear→restore(clear+重投)，不得清空后直接返回",
    r.status === 200 &&
      pick(r.body.steering) === pick(["A", "B"]) &&
      pick(r.body.followUp) === pick(["X"]) &&
      r.body.version === 1 &&
      r.body.items.length === 3 &&
      r.body.known === undefined &&
      pick(callsText(s)) === pick(["clear_queue:", "clear_queue:", "steer:A", "steer:B", "follow_up:X"]) &&
      pick(queueOf(s)) === pick({ steering: ["A", "B"], followUp: ["X"] }),
    `${r.status} body=${pick(r.body)} calls=${pick(callsText(s))} queue=${pick(queueOf(s))}`,
  );
}
{
  const id = `s-false-ver-${++seq}`;
  const s = await openLive(id);
  s.queue = { steering: ["A"], followUp: [] };
  const r = await move(id, { from: { kind: "steering", index: 0 }, to: { kind: "followUp" }, expectedVersion: 5 });
  check(
    "B2 known:false expectedVersion≠0 → clear 后 restore + 409 queue_conflict（data.current version=1/known:true）",
    r.status === 409 &&
      r.body?.error?.code === "queue_conflict" &&
      r.body?.error?.data?.current?.version === 1 &&
      r.body?.error?.data?.current?.known === true &&
      pick(r.body?.error?.data?.current?.steering) === pick(["A"]) &&
      pick(queueOf(s)) === pick({ steering: ["A"], followUp: [] }),
    `${r.status} ${pick(r.body)} queue=${pick(queueOf(s))}`,
  );
}
{
  const id = `s-false-oob-${++seq}`;
  const s = await openLive(id);
  s.queue = { steering: ["A"], followUp: [] };
  const r = await move(id, { from: { kind: "steering", index: 5 }, to: { kind: "steering", index: 0 } });
  check(
    "B3 known:false 越界在 clear 后判定 → restore + 400 invalid_queue_index",
    r.status === 400 &&
      r.body?.error?.code === "invalid_queue_index" &&
      s.calls.some((c) => c.name === "clear_queue") &&
      pick(queueOf(s)) === pick({ steering: ["A"], followUp: [] }),
    `${r.status} ${pick(r.body)} queue=${pick(queueOf(s))}`,
  );
}

// ============================================================
// C. known:true 主流程：改序 / 切 kind 钳制 / 命令序列 / items.index
// ============================================================
{
  const id = `s-move-${++seq}`;
  const s = await openLive(id);
  seedQueue(s, { steering: ["A", "B", "C"], followUp: ["X"] });
  let r = await api("GET", queuePath(id));
  check(
    "C1 seed 后快照：version=1，items[].index 为 kind 内下标（0,1,2 / 0）",
    r.body.version === 1 &&
      r.body.known === true &&
      r.body.items.map((i) => [i.kind, i.index]).join("|") === "steering,0|steering,1|steering,2|followUp,0",
    pick(r.body),
  );
  const firstId = r.body.items[0].id;
  s.calls.length = 0;
  r = await move(id, { id: firstId, to: { kind: "steering", index: 2 } });
  check(
    "C2 同 kind 下移 A(0)→2：响应 steering=[B,C,A]，version=2，id 随文本（q2,q3,q1,q4），index 仍 kind 内",
    r.status === 200 &&
      pick(r.body.steering) === pick(["B", "C", "A"]) &&
      pick(r.body.followUp) === pick(["X"]) &&
      r.body.version === 2 &&
      pick(r.body.items.map((i) => i.id)) === pick(["q2", "q3", "q1", "q4"]) &&
      pick(r.body.items.map((i) => i.index)) === pick([0, 1, 2, 0]),
    `${r.status} ${pick(r.body)}`,
  );
  check(
    "C3 重投命令序列严格等于期望（clear → steer B,C,A → follow_up X，逐条 await）",
    pick(callsText(s)) === pick(["clear_queue:", "steer:B", "steer:C", "steer:A", "follow_up:X"]) &&
      pick(queueOf(s)) === pick({ steering: ["B", "C", "A"], followUp: ["X"] }),
    pick(callsText(s)),
  );
}
{
  // 切 kind 钳制：A(steering0)→followUp 省略 index ⇒ followUp[0]（不沉底）
  const id = `s-toggle-a-${++seq}`;
  const s = await openLive(id);
  seedQueue(s, { steering: ["A", "B", "C"], followUp: ["X"] });
  const before = (await api("GET", queuePath(id))).body;
  const aId = before.items.find((i) => i.text === "A").id;
  s.calls.length = 0;
  const r = await move(id, { id: aId, to: { kind: "followUp" } });
  check(
    "C4 切 kind 保持相对位置：steering:[A,B,C],followUp:[X] 把 A 切排队 → followUp:[A,X]（非末尾）",
    r.status === 200 &&
      pick(r.body.steering) === pick(["B", "C"]) &&
      pick(r.body.followUp) === pick(["A", "X"]) &&
      r.body.items.find((i) => i.text === "A").id === aId &&
      r.body.version === 2,
    `${r.status} ${pick(r.body)}`,
  );
  check(
    "C5 切 kind 重投序列：steer B,C 再 follow_up A,X",
    pick(callsText(s)) === pick(["clear_queue:", "steer:B", "steer:C", "follow_up:A", "follow_up:X"]),
    pick(callsText(s)),
  );
}
{
  // 同公式另一组前提：followUp[2]→插队 落 index2；followUp[5]→插队 钳到末尾
  const id = `s-toggle-zr-${++seq}`;
  const s = await openLive(id);
  seedQueue(s, { steering: ["A", "B", "C"], followUp: ["X", "Y", "Z", "W", "Q", "R"] });
  const before = (await api("GET", queuePath(id))).body;
  const zId = before.items.find((i) => i.text === "Z").id;
  let r = await move(id, { id: zId, to: { kind: "steering" } });
  check(
    "C6 切 kind 钳制：followUp[2](Z)→插队 得 steering:[A,B,Z,C]",
    r.status === 200 && pick(r.body.steering) === pick(["A", "B", "Z", "C"]) && r.body.version === 2,
    `${r.status} ${pick(r.body)}`,
  );
  const mid = (await api("GET", queuePath(id))).body;
  const rId = mid.items.find((i) => i.text === "R").id;
  r = await move(id, { id: rId, to: { kind: "steering" } });
  check(
    "C7 切 kind 钳制：followUp[4](R，原 followUp[5])→插队 钳到 steering 末尾 得 steering:[A,B,Z,C,R]",
    r.status === 200 && pick(r.body.steering) === pick(["A", "B", "Z", "C", "R"]) && r.body.version === 3,
    `${r.status} ${pick(r.body)}`,
  );
  // 显式 to.index 按显式值（不钳制）
  const after = (await api("GET", queuePath(id))).body;
  const r2Id = after.items.find((i) => i.text === "R").id;
  r = await move(id, { id: r2Id, to: { kind: "followUp", index: 0 } });
  check(
    "C8 切 kind 给显式 to.index → 按显式值（R 回 followUp[0]）",
    r.status === 200 && r.body.followUp[0] === "R" && r.body.steering.length === 4,
    `${r.status} ${pick(r.body)}`,
  );
}
{
  // 切 kind 省略 to.index 且跨到 steering 置顶：X→steering 得 [X,A,B,C]
  const id = `s-toggle-x-${++seq}`;
  const s = await openLive(id);
  seedQueue(s, { steering: ["A", "B", "C"], followUp: ["X"] });
  const before = (await api("GET", queuePath(id))).body;
  const xId = before.items.find((i) => i.text === "X").id;
  const r = await move(id, { id: xId, to: { kind: "steering" } });
  check(
    "C9 切 kind 钳制：把 X 切到插队 → steering:[X,A,B,C]（保持原相对位置 index0）",
    r.status === 200 && pick(r.body.steering) === pick(["X", "A", "B", "C"]) && pick(r.body.followUp) === pick([]),
    `${r.status} ${pick(r.body)}`,
  );
}

// ============================================================
// D. hold 帧合并 / 元数据保持 / SSE 只一帧
// ============================================================
{
  const id = `s-hold-${++seq}`;
  const s = await openLive(id);
  seedQueue(s, { steering: ["A", "【pi:auto:timer】到点"], followUp: ["X"] });
  const before = (await api("GET", queuePath(id))).body;
  const aId = before.items.find((i) => i.text === "A").id;
  const sysId = before.items.find((i) => i.text === "【pi:auto:timer】到点").id;
  const sysItem = before.items.find((i) => i.id === sysId);
  check(
    "D1 seed 来源分类：system+sourceTag{auto,timer}、locked:false（用户裁定不锁）",
    sysItem.source === "system" && sysItem.sourceTag?.source === "auto" && sysItem.sourceTag?.kind === "timer" && sysItem.locked === false,
    pick(sysItem),
  );
  // 给影子挂上 images 元数据（模拟 hub 自己入队时保留的图）：hold 期间空快照不得抹掉它
  queueStateOf(s).items.find((i) => i.id === aId).images = [{ data: "aW1n", mimeType: "image/png" }];
  const ringQueueBefore = s.ring.filter((e) => e.type === "queue").length;
  const seen = [];
  const unsub = s.subscribe((ev) => {
    if (ev.type === "queue") seen.push(ev);
  }, s.seq);
  s.calls.length = 0;
  const r = await move(id, { id: aId, to: { kind: "steering", index: 2 } });
  unsub();
  const after = (await api("GET", queuePath(id))).body;
  const aAfter = after.items.find((i) => i.id === aId);
  const sysAfter = after.items.find((i) => i.text === "【pi:auto:timer】到点");
  check(
    "D2 hold 期间 clear 空帧不得抹掉元数据：A 的 id/images、系统项 source/sourceTag 保持",
    r.status === 200 &&
      aAfter &&
      aAfter.text === "A" &&
      queueStateOf(s).items.find((i) => i.id === aId).images !== null &&
      queueStateOf(s).items.find((i) => i.id === aId).images?.[0]?.mimeType === "image/png" &&
      sysAfter &&
      sysAfter.id === sysId &&
      sysAfter.source === "system" &&
      sysAfter.sourceTag?.source === "auto",
    pick(after.items),
  );
  check(
    "D3 hold 期间 SSE 只看到一帧权威 queue（含 items/version，无中间空帧）",
    seen.length === 1 &&
      Array.isArray(seen[0].items) &&
      seen[0].version === after.version &&
      pick(seen[0].steering) === pick(after.steering) &&
      s.ring.filter((e) => e.type === "queue").length === ringQueueBefore + 1,
    `seen=${seen.length} ringQueue=${pick(s.ring.filter((e) => e.type === "queue").map((e) => [e.version, e.steering.length, e.followUp.length]))}`,
  );
  check(
    "D4 重投序列（clear→steer 系统项→steer A→follow_up X）",
    pick(callsText(s)) === pick(["clear_queue:", "steer:【pi:auto:timer】到点", "steer:A", "follow_up:X"]),
    pick(callsText(s)),
  );
}
{
  // hold 中间帧不泄露：subscriber 收到的 queue 帧数 = 1
  const id = `s-merge-${++seq}`;
  const s = await openLive(id);
  seedQueue(s, { steering: ["A", "B"], followUp: [] });
  const callsBefore = s.calls.length;
  const seen = [];
  const unsub = s.subscribe((ev) => {
    if (ev.type === "queue") seen.push(ev);
  }, s.seq);
  const r = await move(id, { from: { kind: "steering", index: 0 }, to: { kind: "steering", index: 1 } });
  unsub();
  check(
    "D5 帧合并：一次 move 的多个中间 queue_update 只合成 1 帧权威 queue（version+1）",
    r.status === 200 && seen.length === 1 && seen[0].version === 2 && seen[0].steering.join(",") === "B,A" && s.calls.length - callsBefore === 3,
    `status=${r.status} seen=${seen.length} calls=${pick(callsText(s).slice(callsBefore))}`,
  );
}
{
  // queue/remove 走同一链路：clear 前冻结 + 置 hold，元数据不丢、只一帧权威 queue
  const id = `s-hold-remove-${++seq}`;
  const s = await openLive(id);
  seedQueue(s, { steering: ["A", "【pi:auto:timer】到点"], followUp: ["X"] });
  const before = (await api("GET", queuePath(id))).body;
  const sysId = before.items.find((i) => i.text === "【pi:auto:timer】到点").id;
  queueStateOf(s).items.find((i) => i.id === sysId).images = [{ data: "aW1n", mimeType: "image/png" }];
  const ringBefore = s.ring.filter((e) => e.type === "queue").length;
  const seen = [];
  const unsub = s.subscribe((ev) => {
    if (ev.type === "queue") seen.push(ev);
  }, s.seq);
  const r = await api("POST", `${queuePath(id)}/remove`, { kind: "steering", index: 0 });
  unsub();
  const after = (await api("GET", queuePath(id))).body;
  const sysAfter = queueStateOf(s).items.find((i) => i.id === sysId);
  check(
    "D6 queue/remove 同一链路：只一帧权威 queue + 保留项 id/source/images 不丢",
    r.status === 200 &&
      seen.length === 1 &&
      s.ring.filter((e) => e.type === "queue").length === ringBefore + 1 &&
      sysAfter &&
      sysAfter.source === "system" &&
      sysAfter.sourceTag?.source === "auto" &&
      sysAfter.images !== null &&
      pick(after.steering) === pick(["【pi:auto:timer】到点"]),
    `status=${r.status} seen=${seen.length} after=${pick(after.items)}`,
  );
}

// ============================================================
// E. no-op 前置 / 预检在 clear 之前 / / 文本预检 / 版本冲突 / 影子不一致
// ============================================================
{
  const id = `s-preflight-${++seq}`;
  const s = await openLive(id);
  seedQueue(s, { steering: ["A", "B"], followUp: ["X"] });
  s.calls.length = 0;
  let r = await move(id, { from: { kind: "steering", index: 0 }, to: { kind: "steering", index: 0 } });
  check("E1 no-op（同 kind 同 index）→ 200，版本不变，不调用任何 pi 命令", r.status === 200 && r.body.version === 1 && s.calls.length === 0, `${r.status} calls=${pick(s.calls)}`);
  r = await move(id, { from: { kind: "steering", index: 1 }, to: { kind: "steering", index: 2 } });
  check("E2 no-op（to.index=删除前长度 且 from=末尾）→ 200 且不触 pi", r.status === 200 && r.body.version === 1 && s.calls.length === 0, `${r.status} calls=${pick(s.calls)}`);
  r = await move(id, { from: { kind: "steering", index: 5 }, to: { kind: "steering", index: 0 } });
  check("E3 越界预检 → 400 invalid_queue_index 且未 clear", r.status === 400 && r.body?.error?.code === "invalid_queue_index" && s.calls.length === 0, `${r.status} calls=${pick(s.calls)}`);
  r = await move(id, { from: { kind: "queue", index: 0 }, to: { kind: "steering", index: 0 } });
  check("E4 坏 kind 预检 → 400 invalid_queue_kind 且未 clear", r.status === 400 && r.body?.error?.code === "invalid_queue_kind" && s.calls.length === 0);
  r = await move(id, { from: { kind: "steering", index: 0 }, to: { kind: "steering" } });
  check("E5 同 kind 省略 to.index → 400 invalid_queue_move 且未 clear", r.status === 400 && r.body?.error?.code === "invalid_queue_move" && s.calls.length === 0);
  r = await move(id, { from: { kind: "steering", index: 0 }, to: { kind: "steering", index: 1 }, expectedVersion: 99 });
  check(
    "E6 expectedVersion 冲突 → 409 queue_conflict + error.data.current + 未 clear",
    r.status === 409 &&
      r.body?.error?.code === "queue_conflict" &&
      r.body?.error?.data?.current?.version === 1 &&
      pick(r.body?.error?.data?.current?.steering) === pick(["A", "B"]) &&
      r.body?.error?.data?.current?.known === true &&
      s.calls.length === 0,
    `${r.status} ${pick(r.body)} calls=${pick(s.calls)}`,
  );
  r = await move(id, { id: "q999", to: { kind: "steering", index: 0 } });
  check("E7 id 已不在（trusted）→ 409 queue_conflict 且未 clear", r.status === 409 && r.body?.error?.code === "queue_conflict" && s.calls.length === 0);
  r = await move(id, { from: { kind: "steering", index: 0 }, to: { kind: "steering", index: 1 }, expectedText: "不是A" });
  check("E8 expectedText 不符 → 409 queue_conflict 且未 clear", r.status === 409 && r.body?.error?.code === "queue_conflict" && s.calls.length === 0);
  // locked（策略位保留：手工置 true 验证拒绝；默认恒 false）
  const firstId = (await api("GET", queuePath(id))).body.items[0].id;
  queueStateOf(s).items[0].locked = true;
  r = await move(id, { id: firstId, to: { kind: "steering", index: 1 } });
  check("E9 locked:true → 409 queue_entry_not_movable 且未 clear", r.status === 409 && r.body?.error?.code === "queue_entry_not_movable" && s.calls.length === 0, `${r.status} ${pick(r.body)}`);
  queueStateOf(s).items[0].locked = false;
  check("E10 影子 items 未被失败的预检改动", pick(queueOf(s)) === pick({ steering: ["A", "B"], followUp: ["X"] }));
  r = await move(id, { id: "q999", from: { kind: "steering", index: 0 }, to: { kind: "steering", index: 1 } });
  check(
    "E14 id 找不到时回退 from 定位（id 优先，from 兜底）",
    r.status === 200 && pick(r.body.steering) === pick(["B", "A"]) && pick(r.body.followUp) === pick(["X"]),
    `${r.status} ${pick(r.body)}`,
  );
}
{
  // `/` 开头文本预检（move / update）→ 400 且未 clear
  const id = `s-slash-${++seq}`;
  const s = await openLive(id);
  seedQueue(s, { steering: ["/clear"], followUp: ["B"] });
  s.calls.length = 0;
  let r = await move(id, { from: { kind: "steering", index: 0 }, to: { kind: "followUp" } });
  check("E11 move 目标项文本以 `/` 开头 → 400 invalid_queue_move 且未 clear", r.status === 400 && r.body?.error?.code === "invalid_queue_move" && s.calls.length === 0, `${r.status} ${pick(r.body)} calls=${pick(s.calls)}`);
  r = await api("POST", `${queuePath(id)}/update`, { kind: "followUp", index: 0, text: "/x y" });
  check("E12 update 新文本以 `/` 开头 → 400 invalid_queue_text 且未 clear", r.status === 400 && r.body?.error?.code === "invalid_queue_text" && s.calls.length === 0, `${r.status} calls=${pick(s.calls)}`);
}
{
  // clear 后真实快照与影子不一致（trusted）→ restore + 409（data.current）
  const id = `s-conflict-${++seq}`;
  const s = await openLive(id);
  seedQueue(s, { steering: ["A", "B"], followUp: [] });
  s.queue.steering = ["A"]; // pi 侧真实队列被消费掉 B，hub 影子还停在 [A,B]
  s.calls.length = 0;
  const r = await move(id, { from: { kind: "steering", index: 0 }, to: { kind: "steering", index: 1 } });
  check(
    "E13 clear 后真实快照≠影子 → restore 真实快照 + 409 queue_conflict（data.current=[A]）",
    r.status === 409 &&
      r.body?.error?.code === "queue_conflict" &&
      pick(r.body?.error?.data?.current?.steering) === pick(["A"]) &&
      pick(queueOf(s)) === pick({ steering: ["A"], followUp: [] }) &&
      s.calls.some((c) => c.name === "clear_queue"),
    `${r.status} ${pick(r.body)} queue=${pick(queueOf(s))}`,
  );
}
{
  // expectedVersion: null 视同「未提供」（不做 CAS）——三个分支各一条
  const id = `s-nullver-${++seq}`;
  const s = await openLive(id);
  seedQueue(s, { steering: ["A", "B"], followUp: [] });
  s.calls.length = 0;
  const r = await move(id, { from: { kind: "steering", index: 0 }, to: { kind: "steering", index: 1 }, expectedVersion: null });
  check(
    "E15 expectedVersion:null 视为未提供（trusted）→ 200 正常改序，不误判版本不符",
    r.status === 200 && pick(r.body.steering) === pick(["B", "A"]) && r.body.version === 2 && s.calls.length > 0,
    `${r.status} ${pick(r.body)} calls=${pick(callsText(s))}`,
  );
}
{
  const id = `s-nullver-unknown-${++seq}`;
  const s = await openLive(id);
  s.queue = { steering: ["A"], followUp: [] };
  const r = await move(id, { from: { kind: "steering", index: 0 }, to: { kind: "followUp" }, expectedVersion: null });
  check(
    "E16 expectedVersion:null 视为未提供（known:false）→ 200（不走 expectedVersion≠0 的 restore+409）",
    r.status === 200 && pick(r.body.followUp) === pick(["A"]) && r.body.version === 1,
    `${r.status} ${pick(r.body)}`,
  );
}
{
  const id = `s-nullver-nr-${++seq}`;
  const s = await openLive(id);
  seedQueue(s, { steering: ["A", "B"], followUp: [] });
  queueStateOf(s).needsReconcile = true;
  const r = await move(id, { from: { kind: "steering", index: 0 }, to: { kind: "steering", index: 1 }, expectedVersion: null });
  check(
    "E17 expectedVersion:null 视为未提供（needsReconcile）→ 200 且 needsReconcile 清掉",
    r.status === 200 && pick(r.body.steering) === pick(["B", "A"]) && queueStateOf(s).needsReconcile === false,
    `${r.status} ${pick(r.body)} needsReconcile=${queueStateOf(s).needsReconcile}`,
  );
}
{
  // remove/update 的 id 定位在 known:false 下不可解析（allowId:false）：无 kind/index → 400；有则回退 kind/index
  const id = `s-rm-id-unknown-${++seq}`;
  const s = await openLive(id);
  s.queue = { steering: ["A", "B"], followUp: [] };
  let r = await api("POST", `${queuePath(id)}/remove`, { id: "q1" });
  check(
    "E18 known:false remove 只给 id（无 kind/index）→ clear 后 restore 再 400 invalid_queue_move",
    r.status === 400 &&
      r.body?.error?.code === "invalid_queue_move" &&
      s.calls.some((c) => c.name === "clear_queue") &&
      pick(queueOf(s)) === pick({ steering: ["A", "B"], followUp: [] }),
    `${r.status} ${pick(r.body)} calls=${pick(callsText(s))} queue=${pick(queueOf(s))}`,
  );
}
{
  // 新会话保持 known:false：带 kind/index 时 id 不可解析 → 回退 kind/index（不得命中刚分配的影子 id）
  const id = `s-rm-id-fallback-${++seq}`;
  const s = await openLive(id);
  s.queue = { steering: ["A", "B"], followUp: [] };
  const r = await api("POST", `${queuePath(id)}/remove`, { id: "q2", kind: "steering", index: 0 });
  check(
    "E19 known:false remove 带 kind/index 时回退 kind/index（不把 q2 当影子 id 命中 → 删 A 而非 B）",
    r.status === 200 && pick(r.body.steering) === pick(["B"]) && pick(r.body.followUp) === pick([]),
    `${r.status} ${pick(r.body)} calls=${pick(callsText(s))}`,
  );
}
{
  // known:true（可信快照）remove 用未知 id → 409 queue_conflict 且未 clear
  const id = `s-rm-id-trusted-${++seq}`;
  const s = await openLive(id);
  seedQueue(s, { steering: ["A", "B"], followUp: [] });
  s.calls.length = 0;
  const r = await api("POST", `${queuePath(id)}/remove`, { id: "q999" });
  check(
    "E20 trusted remove 未知 id（无 kind/index）→ 409 queue_conflict 且未 clear",
    r.status === 409 && r.body?.error?.code === "queue_conflict" && s.calls.length === 0,
    `${r.status} ${pick(r.body)} calls=${pick(callsText(s))}`,
  );
}

// ============================================================
// F. 重投失败 / disposition / 回滚 / 保留窗口内外部新增
// ============================================================
{
  // disposition:"handled"（被 input handler 吞掉）
  const id = `s-handled-${++seq}`;
  const s = await openLive(id);
  seedQueue(s, { steering: ["A", "B"], followUp: [] });
  let handledOnce = false;
  s.commandOverride = async (_s, name, payload) => {
    if (name === "steer" && payload.message === "A" && !handledOnce) {
      handledOnce = true;
      return { disposition: "handled" };
    }
    return undefined;
  };
  s.calls.length = 0;
  const r = await move(id, { from: { kind: "steering", index: 0 }, to: { kind: "steering", index: 1 } });
  check(
    "F1 重投 disposition=handled → 500 queue_rewrite_failed + restore 原队列（调用序：clear→steer B→steer A→restore clear→steer A,B）",
    r.status === 500 &&
      r.body?.error?.code === "queue_rewrite_failed" &&
      r.body?.error?.data?.current &&
      pick(callsText(s)) === pick(["clear_queue:", "steer:B", "steer:A", "clear_queue:", "steer:A", "steer:B"]) &&
      pick(queueOf(s)) === pick({ steering: ["A", "B"], followUp: [] }),
    `${r.status} ${pick(r.body)} calls=${pick(callsText(s))} queue=${pick(queueOf(s))}`,
  );
  const snap = (await api("GET", queuePath(id))).body;
  check("F2 失败后影子/GET queue 回到操作前内容（含 items/version 递增）", pick(snap.steering) === pick(["A", "B"]) && snap.version === 2, pick(snap));
}
{
  // 单条抛错
  const id = `s-throw-${++seq}`;
  const s = await openLive(id);
  seedQueue(s, { steering: ["A", "B"], followUp: [] });
  let thrownOnce = false;
  s.commandOverride = async (_s, name, payload) => {
    if (name === "steer" && payload.message === "A" && !thrownOnce) {
      thrownOnce = true;
      throw new Error("pi boom");
    }
    return undefined;
  };
  s.calls.length = 0;
  const r = await move(id, { from: { kind: "steering", index: 0 }, to: { kind: "steering", index: 1 } });
  check(
    "F3 重投单条抛错 → 500 queue_rewrite_failed + restore 原队列",
    r.status === 500 &&
      r.body?.error?.code === "queue_rewrite_failed" &&
      /pi boom/.test(r.body?.error?.message ?? "") &&
      pick(queueOf(s)) === pick({ steering: ["A", "B"], followUp: [] }) &&
      s.calls.filter((c) => c.name === "clear_queue").length === 2,
    `${r.status} ${pick(r.body)} calls=${pick(callsText(s))} queue=${pick(queueOf(s))}`,
  );
}
{
  // 终快照 ≠ next（重投期间被 consumer 摘走）
  const id = `s-final-${++seq}`;
  const s = await openLive(id);
  seedQueue(s, { steering: ["A", "B"], followUp: [] });
  let consumed = false;
  s.commandOverride = async (ss, name, payload) => {
    if (name === "steer" && payload.message === "A" && !consumed) {
      consumed = true;
      ss.queue.steering.push(payload.message);
      ss.emitQueue();
      // 模拟 turn 边界消费：A 刚入队就被摘走
      ss.queue.steering = ss.queue.steering.filter((t) => t !== "A");
      ss.emitQueue();
      return { disposition: "queued" };
    }
    return undefined;
  };
  s.calls.length = 0;
  const r = await move(id, { from: { kind: "steering", index: 0 }, to: { kind: "steering", index: 1 } });
  check(
    "F4 终快照≠next（被消费）→ 500 queue_rewrite_failed + restore 原队列",
    r.status === 500 &&
      r.body?.error?.code === "queue_rewrite_failed" &&
      /final queue does not match/.test(r.body?.error?.message ?? "") &&
      pick(queueOf(s)) === pick({ steering: ["A", "B"], followUp: [] }),
    `${r.status} ${pick(r.body)} queue=${pick(queueOf(s))}`,
  );
}
{
  // 回滚保留窗口内外部新增
  const id = `s-external-${++seq}`;
  const s = await openLive(id);
  seedQueue(s, { steering: ["A", "B"], followUp: [] });
  let injected = false;
  let handledOnce = false;
  s.commandOverride = async (ss, name, payload) => {
    if (name === "steer" && payload.message === "B" && !injected) {
      injected = true;
      ss.queue.steering.push(payload.message);
      ss.queue.steering.push("外部注入E"); // 不受 hub 锁约束的外部新增
      ss.emitQueue();
      return { disposition: "queued" };
    }
    if (name === "steer" && payload.message === "A" && !handledOnce) {
      handledOnce = true;
      return { disposition: "handled" };
    }
    return undefined;
  };
  s.calls.length = 0;
  const r = await move(id, { from: { kind: "steering", index: 0 }, to: { kind: "steering", index: 1 } });
  check(
    "F5 回滚保留窗口内观测到的外部新增（追加在后）：原 [A,B] + E",
    r.status === 500 &&
      r.body?.error?.code === "queue_rewrite_failed" &&
      pick(queueOf(s).steering) === pick(["A", "B", "外部注入E"]) &&
      pick(r.body?.error?.data?.current?.steering) === pick(["A", "B", "外部注入E"]),
    `${r.status} ${pick(r.body)} queue=${pick(queueOf(s))} calls=${pick(callsText(s))}`,
  );
}

// ============================================================
// G. opId 重放
// ============================================================
{
  const id = `s-opid-${++seq}`;
  const s = await openLive(id);
  seedQueue(s, { steering: ["A", "B"], followUp: [] });
  s.calls.length = 0;
  const r1 = await move(id, { from: { kind: "steering", index: 0 }, to: { kind: "steering", index: 1 }, opId: "op-dupe" });
  const callsAfter1 = s.calls.length;
  const r2 = await move(id, { from: { kind: "steering", index: 0 }, to: { kind: "steering", index: 1 }, opId: "op-dupe" });
  check(
    "G1 opId 重放直接返回缓存响应、不再触碰 pi",
    r1.status === 200 && r2.status === 200 && pick(r2.body) === pick(r1.body) && s.calls.length === callsAfter1 && callsAfter1 > 0,
    `calls1=${callsAfter1} calls2=${s.calls.length}`,
  );
}

// ============================================================
// H. 并发：两个 move/remove 串行；/command /clear 与 move 串行
// ============================================================
{
  const id = `s-conc-${++seq}`;
  const s = await openLive(id);
  seedQueue(s, { steering: ["A", "B", "C"], followUp: [] });
  s.commandDelayMs = 20;
  s.calls.length = 0;
  const p1 = move(id, { from: { kind: "steering", index: 0 }, to: { kind: "steering", index: 2 } });
  await sleep(4);
  const p2 = api("POST", `${queuePath(id)}/remove`, { kind: "steering", index: 0 });
  const [r1, r2] = await Promise.all([p1, p2]);
  const names = s.calls.map((c) => c.name);
  const clears = names.map((n, i) => (n === "clear_queue" ? i : -1)).filter((i) => i >= 0);
  check(
    "H1 两个并发 move+remove 串行执行（不互相覆盖；每条 clear 只在前一条重投完之后发生）",
    r1.status === 200 &&
      r2.status === 200 &&
      pick(r1.body.steering) === pick(["B", "C", "A"]) &&
      pick(r2.body.steering) === pick(["C", "A"]) &&
      clears.length === 2 &&
      clears[0] === 0 &&
      names.slice(clears[0] + 1, clears[1]).filter((n) => n === "steer").length === 3 &&
      names.slice(clears[1] + 1).filter((n) => n === "steer").length === 2 &&
      pick(queueOf(s).steering) === pick(["C", "A"]),
    `r1=${r1.status}/${pick(r1.body?.steering)} r2=${r2.status}/${pick(r2.body?.steering)} calls=${pick(callsText(s))} queue=${pick(queueOf(s))}`,
  );
  check("H2 串行成功两次 → version 递增到 3", r1.body.version === 2 && r2.body.version === 3, `${r1.body.version},${r2.body.version}`);
}
{
  const id = `s-clear-conc-${++seq}`;
  const s = await openLive(id);
  seedQueue(s, { steering: ["A", "B"], followUp: [] });
  s.commandDelayMs = 25;
  s.calls.length = 0;
  const pMove = move(id, { from: { kind: "steering", index: 0 }, to: { kind: "steering", index: 1 } });
  await sleep(5);
  const pClear = api("POST", `/v1/sessions/${encodeURIComponent(id)}/command`, { text: "/clear" });
  const [rMove, rClear] = await Promise.all([pMove, pClear]);
  const names = s.calls.map((c) => c.name);
  const clears = names.map((n, i) => (n === "clear_queue" ? i : -1)).filter((i) => i >= 0);
  check(
    "H3 /command 原生 /clear 与 move 并发串行（/clear 的 clear_queue 在 move 重投完成后才发生）",
    rMove.status === 200 &&
      rClear.status === 200 &&
      rClear.body?.command === "clear" &&
      clears.length === 2 &&
      clears[1] > names.lastIndexOf("steer") &&
      pick(queueOf(s)) === pick({ steering: [], followUp: [] }),
    `move=${rMove.status} clear=${rClear.status} calls=${pick(callsText(s))} queue=${pick(queueOf(s))}`,
  );
}

// ============================================================
// I. 短窗口锁超时 + needsReconcile
// ============================================================
{
  const id = `s-window-${++seq}`;
  const s = await openLive(id);
  seedQueue(s, { steering: ["A", "B"], followUp: [] });
  let releaseSteer;
  const gate = new Promise((resolve) => {
    releaseSteer = resolve;
  });
  s.commandOverride = async (_s, name, payload) => {
    if (name === "steer" && payload.message === "挂起插话") return gate;
    return undefined;
  };
  const pSteer = api("POST", `/v1/sessions/${encodeURIComponent(id)}/steer`, { text: "挂起插话" });
  await sleep(140); // > 80ms 短窗口
  const state = queueStateOf(s);
  check("I1 短窗口超时释放锁并置 needsReconcile:true", state.needsReconcile === true, `needsReconcile=${state.needsReconcile}`);
  const t0 = Date.now();
  const r = await move(id, { from: { kind: "steering", index: 0 }, to: { kind: "steering", index: 1 } });
  const elapsed = Date.now() - t0;
  check(
    "I2 超时后锁已释放（move 不被挂起的 steer 阻塞；操作完成后 needsReconcile 清回 false）",
    r.status === 200 && elapsed < 100 && queueStateOf(s).needsReconcile === false,
    `status=${r.status} elapsed=${elapsed}ms needsReconcile=${queueStateOf(s).needsReconcile}`,
  );
  releaseSteer({ disposition: "queued" });
  const rSteer = await pSteer;
  check("I3 挂起的 steer 最终正常返回 200", rSteer.status === 200, `${rSteer.status} ${pick(rSteer.body)}`);
}
{
  // needsReconcile:true 分支：定位/越界延到 clear 后判定（clear 已发生）
  const id = `s-nr-${++seq}`;
  const s = await openLive(id);
  seedQueue(s, { steering: ["A", "B"], followUp: [] });
  queueStateOf(s).needsReconcile = true;
  s.calls.length = 0;
  const r = await move(id, { from: { kind: "steering", index: 5 }, to: { kind: "steering", index: 0 } });
  check(
    "I4 needsReconcile:true 越界延到 clear 后 → 400 invalid_queue_index 且已 clear/restore",
    r.status === 400 &&
      r.body?.error?.code === "invalid_queue_index" &&
      s.calls.some((c) => c.name === "clear_queue") &&
      pick(queueOf(s)) === pick({ steering: ["A", "B"], followUp: [] }),
    `${r.status} calls=${pick(callsText(s))} queue=${pick(queueOf(s))}`,
  );
}
{
  // needsReconcile:true + id 不存在：影子已在（known:true）→ id 不可解析走 409 queue_conflict（DESIGN §4.4）
  const id = `s-nr-id-${++seq}`;
  const s = await openLive(id);
  seedQueue(s, { steering: ["A", "B"], followUp: [] });
  queueStateOf(s).needsReconcile = true;
  s.calls.length = 0;
  const r = await move(id, { id: "q999", to: { kind: "steering", index: 0 } });
  check(
    "I5 needsReconcile:true + id 不可解析 → clear 后判定 409 queue_conflict + restore（非 400）",
    r.status === 409 &&
      r.body?.error?.code === "queue_conflict" &&
      r.body?.error?.data?.current?.steering?.length === 2 &&
      s.calls.some((c) => c.name === "clear_queue") &&
      pick(queueOf(s)) === pick({ steering: ["A", "B"], followUp: [] }),
    `${r.status} ${pick(r.body)} calls=${pick(callsText(s))} queue=${pick(queueOf(s))}`,
  );
}

// ============================================================
// J. 来源分类（system/user/unknown，不产 plugin）
// ============================================================
{
  const id = `s-src-${++seq}`;
  const s = await openLive(id);
  let r = await api("POST", `/v1/sessions/${encodeURIComponent(id)}/steer`, { text: "【pi:auto:timer】到点" });
  check("J0 /steer 入队 200", r.status === 200, `${r.status} ${pick(r.body)}`);
  r = await api("POST", `/v1/sessions/${encodeURIComponent(id)}/steer`, { text: "【注意】手敲" });
  check("J1 /steer 手敲无效标签 200", r.status === 200, `${r.status}`);
  r = await api("POST", `/v1/sessions/${encodeURIComponent(id)}/follow-up`, { text: "排队一句" });
  check("J2 /follow-up 入队 200", r.status === 200, `${r.status} ${pick(r.body)}`);
  // 外部无标签文本（不是 hub 入队路由提交的）
  s.queue.steering.push("外部脚本发的文本");
  s.emitQueue();
  const snap = (await api("GET", queuePath(id))).body;
  const byText = new Map(snap.items.map((i) => [i.text, i]));
  check(
    "J3 来源分类：标签→system/sourceTag；hub 入队手敲文本→user；hub 入队 follow-up→user；外部无标签→unknown",
    byText.get("【pi:auto:timer】到点")?.source === "system" &&
      byText.get("【pi:auto:timer】到点")?.sourceTag?.source === "auto" &&
      byText.get("【pi:auto:timer】到点")?.sourceTag?.kind === "timer" &&
      byText.get("【注意】手敲")?.source === "user" &&
      byText.get("排队一句")?.source === "user" &&
      byText.get("外部脚本发的文本")?.source === "unknown",
    pick(snap.items),
  );
  check(
    "J4 不产出 plugin；locked 恒 false（用户裁定系统/插件通知不锁）",
    snap.items.every((i) => i.source !== "plugin" && ["user", "system", "unknown"].includes(i.source)) &&
      snap.items.every((i) => i.locked === false),
    pick(snap.items.map((i) => [i.source, i.locked])),
  );
}
{
  // 未入队的 prompt / attach 会话不记入用户文本 LRU（同文本外部注入仍归 unknown）
  const id = `s-src-nonqueue-${++seq}`;
  const s = await openLive(id);
  let r = await api("POST", `/v1/sessions/${encodeURIComponent(id)}/prompt`, { text: "直接执行的 prompt" });
  check("J5 无 streamingBehavior 的 prompt 200", r.status === 200, `${r.status} ${pick(r.body)}`);
  s.queue.steering.push("直接执行的 prompt");
  s.emitQueue();
  const snap = (await api("GET", queuePath(id))).body;
  const item = snap.items.find((i) => i.text === "直接执行的 prompt");
  check("J6 未入队的 prompt 文本不记 user：外部注入同文本项仍归 unknown", item?.source === "unknown", pick(snap.items));
  const id2 = `s-src-attach-${++seq}`;
  const s2 = await openLive(id2);
  s2.mode = "attached";
  r = await api("POST", `/v1/sessions/${encodeURIComponent(id2)}/steer`, { text: "attach 插话" });
  const rFollow = await api("POST", `/v1/sessions/${encodeURIComponent(id2)}/follow-up`, { text: "attach 排队" });
  const rPrompt = await api("POST", `/v1/sessions/${encodeURIComponent(id2)}/prompt`, { text: "attach 直接写" });
  check(
    "J7 attach 会话 steer/follow-up/prompt 仍正常转发（200 / 202 / 202，mode=attached）",
    r.status === 200 && r.body?.mode === "attached" && rFollow.status === 202 && rFollow.body?.mode === "attached" && rPrompt.status === 202,
    `${r.status} ${pick(r.body)} / ${rFollow.status} ${pick(rFollow.body)} / ${rPrompt.status} ${pick(rPrompt.body)}`,
  );
  check("J8 attach 会话不记 user 文本 LRU", queueStateOf(s2).userTexts.length === 0, pick(queueStateOf(s2).userTexts));
}

// ============================================================
// K. 既有端点回归 / attach 409 / 子会话只读
// ============================================================
{
  const id = `s-old-${++seq}`;
  const s = await openLive(id);
  seedQueue(s, { steering: ["A", "B"], followUp: ["X"] });
  s.calls.length = 0;
  let r = await api("POST", `${queuePath(id)}/remove`, { kind: "steering", index: 0 });
  check(
    "K1 queue/remove 回归：旧字段不变 + 新 items/version 齐全，id 保留",
    r.status === 200 &&
      pick(r.body.steering) === pick(["B"]) &&
      pick(r.body.followUp) === pick(["X"]) &&
      r.body.version === 2 &&
      r.body.items.length === 2 &&
      r.body.items[0].id === "q2",
    `${r.status} ${pick(r.body)}`,
  );
  r = await api("POST", `${queuePath(id)}/update`, { kind: "steering", index: 0, text: "B2" });
  check(
    "K2 queue/update 回归：文本替换 + items/version（version=3）",
    r.status === 200 && pick(r.body.steering) === pick(["B2"]) && pick(r.body.followUp) === pick(["X"]) && r.body.version === 3 && r.body.items[0].text === "B2",
    `${r.status} ${pick(r.body)}`,
  );
  s.calls.length = 0;
  r = await api("POST", `${queuePath(id)}/clear`, {});
  check(
    "K3 queue/clear 回归：steering/followUp 仍是被移除文本，items=[]，version=4",
    r.status === 200 &&
      pick(r.body.steering) === pick(["B2"]) &&
      pick(r.body.followUp) === pick(["X"]) &&
      pick(r.body.items) === pick([]) &&
      r.body.version === 4 &&
      pick(queueOf(s)) === pick({ steering: [], followUp: [] }),
    `${r.status} ${pick(r.body)}`,
  );
}
{
  // attach 会话：不持锁穿透，透出 409 attached_read_only 且 hold 释放
  const id = `s-attached-${++seq}`;
  const s = await openLive(id);
  s.mode = "attached";
  s.commandOverride = async (_s, name) => {
    if (name === "clear_queue") {
      const err = new Error("attach 模式的会话只读");
      err.status = 409;
      err.code = "attached_read_only";
      throw err;
    }
    return undefined;
  };
  const r = await move(id, { from: { kind: "steering", index: 0 }, to: { kind: "steering", index: 1 } });
  check(
    "K4 attach 会话 → 409 attached_read_only（hold 已释放、不留脏状态）",
    r.status === 409 && r.body?.error?.code === "attached_read_only" && queueStateOf(s).held === false,
    `${r.status} ${pick(r.body)} held=${queueStateOf(s).held}`,
  );
}
{
  // 子会话只读：登记一个子会话（最小夹具），queue/move 必须 409 read_only_session
  const P = "aaaaaaaa-0000-4000-8000-000000000001";
  const CHILD = "aaaaaaaa-0000-4000-8000-000000000002";
  const RUN = "aaaaaaaa-0000-4000-8000-000000000011";
  const NOW = Date.UTC(2026, 11, 19, 4, 0, 0);
  const parentFile = path.join(PROJECT, `${new Date(NOW).toISOString().replace(/[:.]/g, "-")}_${P}.jsonl`);
  const childRoot = parentFile.replace(/\.jsonl$/, "");
  const childFile = path.join(childRoot, RUN, "run-0", "session.jsonl");
  fs.mkdirSync(path.dirname(childFile), { recursive: true });
  fs.writeFileSync(
    parentFile,
    [
      { type: "session", id: P, cwd: "/tmp/proj", timestamp: new Date(NOW).toISOString() },
      {
        type: "message",
        id: "p1",
        timestamp: new Date(NOW + 1000).toISOString(),
        message: {
          role: "toolResult",
          toolCallId: "call_0",
          toolName: "subagent",
          isError: false,
          content: [{ type: "text", text: `Status target: active runs\n\n- ${RUN}\n complete` }],
        },
      },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n",
  );
  fs.writeFileSync(
    childFile,
    [
      { type: "session", id: CHILD, cwd: "/tmp/proj", parentSession: parentFile, timestamp: new Date(NOW).toISOString() },
      { type: "message", id: "m1", timestamp: new Date(NOW + 1000).toISOString(), message: { role: "user", content: [{ type: "text", text: "子会话问题" }] } },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n",
  );
  const runDir = path.join(RUNS, RUN);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(
    path.join(runDir, "status.json"),
    JSON.stringify({
      lifecycleArtifactVersion: 3,
      runId: RUN,
      sessionId: parentFile,
      mode: "single",
      state: "complete",
      cwd: "/tmp/proj",
      startedAt: NOW,
      lastUpdate: NOW,
      steps: [{ agent: "worker", label: "lane", status: "complete", sessionFile: childFile }],
    }),
  );
  const reg = await api("GET", `/v1/subagents?session=${encodeURIComponent(P)}&agents=1`);
  check("K5 子会话夹具登记成功（agents=1 带 childSessionId）", reg.status === 200 && reg.body.agents?.some((a) => a.childSessionId === CHILD), `${reg.status} ${pick(reg.body)}`);
  const r = await move(CHILD, { from: { kind: "steering", index: 0 }, to: { kind: "steering", index: 1 } });
  check(
    "K6 子会话只读：POST queue/move → 409 read_only_session",
    r.status === 409 && r.body?.error?.code === "read_only_session",
    `${r.status} ${pick(r.body)}`,
  );
}

// ============================================================
// L. user_message 到达即对账清队列影子（pi 漏发/滞后 queue_update 的兜底）
// ============================================================
{
  const id = `s-deliver-${++seq}`;
  const s = await openLive(id);
  seedQueue(s, { steering: ["已发出的插队", "下一条插队"], followUp: ["排队一"] });
  const before = (await api("GET", queuePath(id))).body;
  const frames = [];
  const unsub = s.subscribe((ev) => {
    if (ev.type === "queue") frames.push(ev);
  }, s.seq);
  const handled = s.queueUserMessageHook?.({ type: "user_message", text: " 已发出的插队 " });
  const after = (await api("GET", queuePath(id))).body;
  check(
    "L1 user_message 到达 ⇒ 影子按 steering FIFO 移除已投递项并广播权威 queue 帧（version+1）",
    handled === true &&
      pick(after.steering) === pick(["下一条插队"]) &&
      pick(after.followUp) === pick(["排队一"]) &&
      after.items.length === 2 &&
      after.version === before.version + 1 &&
      frames.length === 1 &&
      pick(frames[0].steering) === pick(["下一条插队"]),
    `handled=${handled} before=${pick(before)} after=${pick(after)} frames=${pick(frames.map((f) => [f.version, f.steering]))}`,
  );
  const noMatch = s.queueUserMessageHook?.({ type: "user_message", text: "不是队列里的文本" });
  check("L2 无匹配 user_message 不动队列影子/不再广播", noMatch === false && frames.length === 1 && (await api("GET", queuePath(id))).body.version === before.version + 1, `frames=${frames.length}`);
  const state = queueStateOf(s);
  state.held = true;
  const held = s.queueUserMessageHook?.({ type: "user_message", text: "下一条插队" });
  state.held = false;
  const heldAfter = (await api("GET", queuePath(id))).body;
  check("L3 hold 期间跳过（不破坏 clear→改→重投事务窗口）", held === false && heldAfter.version === before.version + 1 && pick(heldAfter.steering) === pick(["下一条插队"]), `held=${held} after=${pick(heldAfter)}`);
  unsub();
  // drain remaining
  s.queueUserMessageHook?.({ type: "user_message", text: "下一条插队" });
  const follow = s.queueUserMessageHook?.({ type: "user_message", text: "排队一" });
  check("L4 followUp 投递同样清理（steering 空后）", follow === true && (await api("GET", queuePath(id))).body.items.length === 0, pick((await api("GET", queuePath(id))).body));
  const src = fs.readFileSync(path.join(SRC_DIR, "pi-session.mjs"), "utf8");
  check(
    "L5 pi-session 在 emit user_message 前调用 queueUserMessageHook（接线真实存在）",
    src.includes("this.queueUserMessageHook === \"function\"") && src.indexOf("this.queueUserMessageHook(out.emit)") < src.indexOf("this.emit(out.emit);", src.indexOf("this.queueUserMessageHook(out.emit)")),
  );
}

// ============================================================
// L2. followUp 残留修复（同文本 steer+followUp / pi 图片尺寸提示 / kind 记录 / hold 不丢缓冲）
// ============================================================
{
  // L6 同文本 steer+followUp：pi 顺序安全先发 queue_update（只清 steering，剩 followUp），
  // 随后 user_message 兜底钩子不得把仍在队列的同文本 followUp 提前删掉。
  {
    const id = `s-deliver-same-${++seq}`;
    const s = await openLive(id);
    seedQueue(s, { steering: ["同文"], followUp: ["同文"] });
    const seeded = (await api("GET", queuePath(id))).body;
    const frames = [];
    const unsub = s.subscribe((ev) => {
      if (ev.type === "queue") frames.push(ev);
    }, s.seq);
    // pi 的 queue_update：steer 投递，清掉 steering 只留 followUp
    s.queue = { steering: [], followUp: ["同文"] };
    s.emitQueue();
    const afterFrame = (await api("GET", queuePath(id))).body;
    const frameCountBeforeMsg = frames.length;
    const handledSteer = s.queueUserMessageHook?.({ type: "user_message", text: "同文" });
    const mid = (await api("GET", queuePath(id))).body;
    check(
      "L6 同文本 steer+followUp：queue_update 先清 steering ⇒ user_message 不误删仍在队列的 followUp",
      seeded.items.length === 2 &&
        afterFrame.items.length === 1 &&
        pick(afterFrame.followUp) === pick(["同文"]) &&
        handledSteer === false &&
        pick(mid.followUp) === pick(["同文"]) &&
        mid.items.length === 1 &&
        frames.length === frameCountBeforeMsg &&
        mid.version === afterFrame.version,
      `handled=${handledSteer} seeded=${pick(seeded.items.map((i) => [i.kind, i.text]))} frame=${pick(afterFrame.items)} mid=${pick(mid.items)}`,
    );
    // 随后 followUp 真正投递：queue_update 清空 + user_message 兜底不再删（影子已空）
    s.queue = { steering: [], followUp: [] };
    s.emitQueue();
    const afterFollowFrame = (await api("GET", queuePath(id))).body;
    const handledFollow = s.queueUserMessageHook?.({ type: "user_message", text: "同文" });
    const end = (await api("GET", queuePath(id))).body;
    check(
      "L7 同文本 followUp 真正投递（queue_update + user_message）后影子才清空（不提前、不残留）",
      afterFollowFrame.items.length === 0 && end.items.length === 0 && pick(end.followUp) === pick([]) && end.version === afterFollowFrame.version,
      `handledFollow=${handledFollow} end=${pick(end)}`,
    );
    unsub();
  }

  // L8 带图 hints：pi 在带图排队消息正文后追加 `\n\n<尺寸提示>`，兜底 user_message 仍须命中
  {
    const id = `s-deliver-hints-${++seq}`;
    const s = await openLive(id);
    seedQueue(s, { steering: [], followUp: ["排队原句"] });
    const handled = s.queueUserMessageHook?.({
      type: "user_message",
      text: "排队原句\n\n[Image resized to 1024x768 (0.4 MB)]",
    });
    const after = (await api("GET", queuePath(id))).body;
    check(
      "L8 带图 hints：user_message('原句\\n\\n[Image ...]') 兜底清掉同原文 followUp 项",
      handled === true && after.items.length === 0 && pick(after.followUp) === pick([]),
      `handled=${handled} after=${pick(after)}`,
    );
    // 阳/阴对照：分隔符不是 `\n\n` 的同前缀文本不得误匹配
    const idNeg = `s-deliver-hints-neg-${++seq}`;
    const sNeg = await openLive(idNeg);
    seedQueue(sNeg, { steering: [], followUp: ["排队原句"] });
    const miss = sNeg.queueUserMessageHook?.({ type: "user_message", text: "排队原句扩展" });
    const negAfter = (await api("GET", queuePath(idNeg))).body;
    check(
      "L8b 阴控：同前缀但非 '\\n\\n' 分隔的文本不误删队列项",
      miss === false && negAfter.items.length === 1 && pick(negAfter.followUp) === pick(["排队原句"]),
      `miss=${miss} after=${pick(negAfter)}`,
    );
  }

  // L9 recordQueueUserText：记录 kind（steering/followUp），兼容旧两参调用（kind=null）
  {
    const id = `s-user-kind-${++seq}`;
    const s = await openLive(id);
    const state = queueStateOf(s);
    const okNew = recordQueueUserText(state, " 带图排队 ", "followUp");
    const okOld = recordQueueUserText(state, "旧调用文本");
    const byText = (text) => state.userTexts.find((entry) => entry.text === text);
    check(
      "L9 recordQueueUserText 记录 kind 且兼容旧两参调用（kind=null）",
      okNew === true &&
        okOld === true &&
        byText("带图排队")?.kind === "followUp" &&
        byText("旧调用文本")?.kind === null,
      pick(state.userTexts),
    );
    // 带图入队：recordQueueUserText 存 images（非法项过滤）；删改后旧键覆盖为新图/空
    recordQueueUserText(state, "带图排队", "followUp", [{ data: "aW1n", mimeType: "image/png" }, { data: 123, mimeType: "image/png" }]);
    const withImg = byText("带图排队");
    recordQueueUserText(state, "带图排队", "followUp", null);
    const noImg = byText("带图排队");
    check(
      "L9b recordQueueUserText 记录 images（坏项过滤）且空图清旧映射",
      withImg?.images?.length === 1 && withImg.images[0].mimeType === "image/png" && noImg?.images === null,
      pick(state.userTexts),
    );
  }

  // L10 server 路由：steer / follow-up / prompt(streamingBehavior) 传对应 kind
  {
    const id = `s-user-kind-route-${++seq}`;
    const s = await openLive(id);
    await api("POST", `/v1/sessions/${encodeURIComponent(id)}/steer`, { text: "插队K" });
    await api("POST", `/v1/sessions/${encodeURIComponent(id)}/follow-up`, { text: "排队K" });
    await api("POST", `/v1/sessions/${encodeURIComponent(id)}/prompt`, { text: "插话提示K", streamingBehavior: "steer" });
    await api("POST", `/v1/sessions/${encodeURIComponent(id)}/prompt`, { text: "排队提示K", streamingBehavior: "followUp" });
    const entries = queueStateOf(s).userTexts;
    const kindOf = (text) => entries.find((entry) => entry.text === text)?.kind;
    check(
      "L10 server 路由把 steer/follow-up/prompt(streamingBehavior) 记成对应 kind",
      kindOf("插队K") === "steering" &&
        kindOf("排队K") === "followUp" &&
        kindOf("插话提示K") === "steering" &&
        kindOf("排队提示K") === "followUp",
      pick(entries),
    );
  }

  // L10b 冷启动竞态：首次 prompt 因「Agent is already processing」被拒 ⇒ 自动带 streamingBehavior=steer 重投一次
  {
    const id = `s-prompt-busy-race-${++seq}`;
    const s = await openLive(id);
    s.commandOverride = async (_s, name, payload) => {
      if (name !== "prompt") return undefined;
      if (!payload.streamingBehavior) {
        throw new Error("Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.");
      }
      return { disposition: "queued" };
    };
    const r = await api("POST", `/v1/sessions/${encodeURIComponent(id)}/prompt`, { text: "冷启动时用户发言" });
    const prompts = s.calls.filter((c) => c.name === "prompt").map((c) => ({ ...c.payload }));
    const entry = queueStateOf(s).userTexts.find((e) => e.text === "冷启动时用户发言");
    check(
      "L10b 冷启动竞态 prompt 被 busy 拒后自动带 streamingBehavior=steer 重投（200 不丢发言）",
      r.status === 200 &&
        prompts.length === 2 &&
        !prompts[0].streamingBehavior &&
        prompts[1].streamingBehavior === "steer" &&
        prompts[1].message === "冷启动时用户发言" &&
        entry?.kind === "steering",
      `${r.status} ${pick(prompts)} entry=${pick(entry)}`,
    );
  }

  // L10c 阴控：非 busy 的 prompt 拒绝仍按 409 prompt_rejected 返回，不重投
  {
    const id = `s-prompt-busy-neg-${++seq}`;
    const s = await openLive(id);
    s.commandOverride = async (_s, name) => {
      if (name === "prompt") throw new Error("model auth missing");
      return undefined;
    };
    const r = await api("POST", `/v1/sessions/${encodeURIComponent(id)}/prompt`, { text: "别重投我" });
    const prompts = s.calls.filter((c) => c.name === "prompt");
    check(
      "L10c 阴控：非 busy 拒绝不重投，仍 409 prompt_rejected",
      r.status === 409 && r.body?.error?.code === "prompt_rejected" && prompts.length === 1,
      `${r.status} ${pick(r.body)} calls=${prompts.length}`,
    );
  }

  // L11 pi-session #holdUserMessage 重入时先释放冲刷旧 hold，不得清空 heldRecs 丢缓冲
  {
    const src = fs.readFileSync(path.join(SRC_DIR, "pi-session.mjs"), "utf8");
    const start = src.indexOf("#holdUserMessage(emit, rec)");
    const body = start >= 0 ? src.slice(start, src.indexOf("#tryResolveUserMessage(pending)", start + 1)) : "";
    const releaseAt = body.indexOf("#releaseUserMessage(this.pendingUserMessage, null)");
    const pendingAt = body.indexOf("this.pendingUserMessage = pending;");
    check(
      "L11 pi-session #holdUserMessage 先释放冲刷旧 hold（不清空未冲刷的 heldRecs）",
      start >= 0 && releaseAt >= 0 && pendingAt > releaseAt && !body.includes("this.heldRecs = []"),
      `releaseAt=${releaseAt} pendingAt=${pendingAt} body=${body.replace(/\n/g, " ").slice(0, 240)}`,
    );
  }
}

// ---------- 收尾 ----------
try {
  await hub.close?.();
} catch {}
try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {}
console.log(`\nQUEUE-MOVE: ${failures === 0 ? "OK" : `FAIL (${failures})`}`);
process.exit(failures === 0 ? 0 : 1);
