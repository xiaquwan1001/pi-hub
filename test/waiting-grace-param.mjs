#!/usr/bin/env node
/**
 * `createHubServer({waitingGraceMs})` 透传（Q7/H-1；DECISIONS-R2 Q4/Q7）：
 *   - 注入 `waitingGraceMs:1000` + `livenessScanMs:0`：2s 前 `since` 的 null-deadline waiting 展示/回收均按 stale
 *     （`liveness=inactive/parked=false` 且 reap 可回收），0.5s 前保留；
 *   - 不传该参数默认 `WAITING_GRACE_MS=30min`：2s / 25min 前保留，31min 前才 stale；
 *   - 展示 helper 与 Registry 用同一注入值（rowParked ↔ reaper 同口径）。
 *
 * 内置阴性控制（默认随测试运行；子进程跑变异副本必红）：
 *   ① server.mjs 不给 Registry 透传 waitingGraceMs ⇒ 回收仍按 30min ⇒ 必红；
 *   ② server.mjs rowParked 不带 waitingGraceMs ⇒ 展示仍按 30min ⇒ 必红；
 *   ③ createHubServer 默认值改成 5min ⇒ 默认 30min 断言必红。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SELF), "..");
const SRC_DIR = process.env.PI_HUB_WAITING_GRACE_SRC ? path.resolve(process.env.PI_HUB_WAITING_GRACE_SRC) : path.join(REPO, "src");
const CHILD = process.env.PI_HUB_WAITING_GRACE_CHILD === "1";
delete process.env.PI_SUBAGENT_CHILD;

const tmp = fs.mkdtempSync(path.join(REPO, ".tmp-tests-waiting-grace-"));
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = path.join(tmp, "sessions");
process.env.PI_HUB_WEB = "off";
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;
for (const d of [process.env.PI_HUB_CONFIG_DIR, process.env.PI_HUB_UPLOAD_DIR, process.env.PI_CODING_AGENT_SESSION_DIR]) fs.mkdirSync(d, { recursive: true });

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const { createHubServer } = await import(pathToFileURL(path.join(SRC_DIR, "server.mjs")).href);

class FakeSession {
  constructor({ id, cwd }) {
    this.id = id;
    this.cwd = cwd;
    this.pid = 4242;
    this.name = null;
    this.mode = "spawn";
    this.ready = true;
    this.closed = false;
    this.lastActivity = Date.now();
    this.firstUserText = null;
    this.activeTools = new Map();
    this.state = { status: "idle", isStreaming: false, isCompacting: false, model: null, sessionFile: null };
    this.ring = [];
    this.seq = 0;
    this.subscribers = new Set();
  }
  async start() {}
  stop(reason = "stop") {
    if (this.closed) return;
    this.closed = true;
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
      } catch {}
    }
    return ev;
  }
  subscribe(fn, since = 0) {
    for (const ev of this.ring) if (ev.seq > since) fn(ev);
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }
  replayWindow() {
    return { oldestSeq: this.ring.length ? this.ring[0].seq : this.seq + 1, latestSeq: this.seq, epoch: "test-epoch" };
  }
  activeToolEvents() {
    return [];
  }
  snapshot() {
    return {
      id: this.id,
      cwd: this.cwd,
      name: this.name,
      firstUserText: null,
      model: null,
      status: this.state.status,
      ready: this.ready,
      isStreaming: this.state.isStreaming,
      isCompacting: this.state.isCompacting,
      sessionFile: null,
      pid: this.pid,
      startedAt: new Date().toISOString(),
      lastActivity: new Date(this.lastActivity).toISOString(),
    };
  }
}

const MIN = 60_000;
const ENTRIES = new Map();
const autoImpl = {
  status: "ok",
  available: true,
  parked: (input) => (ENTRIES.get(input.sessionId)?.length ?? 0) > 0,
  describeSession: (input) => {
    const expectWake = ENTRIES.get(input.sessionId) ?? [];
    return { found: true, parked: expectWake.length > 0, keepAlive: false, pendingTimers: 0, pendingBg: 0, pendingWork: false, waiting: expectWake.length > 0, expectWake };
  },
};

async function withHub(waitingGraceMs, fn) {
  const opts = { fetchJson: async () => ({ tag_name: "v0.0.0" }), autoStatusImpl: autoImpl, livenessScanMs: 0 };
  if (waitingGraceMs !== undefined) opts.waitingGraceMs = waitingGraceMs;
  const hub = createHubServer(opts);
  hub.registry.createSession = (o) => new FakeSession({ id: o.id, cwd: o.cwd });
  const address = await hub.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${address.port}`;
  const auth = { authorization: `Bearer ${hub.token}` };
  const liveRows = async () => {
    const res = await fetch(`${base}/v1/sessions?live=1`, { headers: auth });
    return (await res.json()).sessions ?? [];
  };
  try {
    await fn({ hub, liveRows });
  } finally {
    await hub.close?.();
  }
}

const waitEntry = (sinceAgoMs) => ({ source: "mailbox", since: new Date(Date.now() - sinceAgoMs).toISOString(), deadline: null });
const rowOf = (rows, id) => rows.find((r) => r.id === id);

// ---------- ① 注入 waitingGraceMs=1000：展示/回收都按注入值 ----------
await withHub(1000, async ({ hub, liveRows }) => {
  ENTRIES.set("wg-fresh", [waitEntry(500)]);
  ENTRIES.set("wg-stale", [waitEntry(2000)]);
  await hub.registry.open({ id: "wg-fresh", cwd: "/w/fresh" });
  await hub.registry.open({ id: "wg-stale", cwd: "/w/stale" });
  const rows = await liveRows();
  const fresh = rowOf(rows, "wg-fresh");
  const stale = rowOf(rows, "wg-stale");
  check(
    "waitingGraceMs 透传展示 helper：1000ms 时 0.5s 前 parked=true、2s 前 parked=false/liveness=inactive",
    fresh?.parked === true && fresh?.liveness === "parked" && stale?.parked === false && stale?.liveness === "inactive",
    JSON.stringify({ fresh: [fresh?.parked, fresh?.liveness], stale: [stale?.parked, stale?.liveness] }),
  );
  for (const id of ["wg-fresh", "wg-stale"]) {
    const s = hub.registry.live.get(id);
    if (s) s.lastActivity = Date.now() - 10 * MIN;
  }
  const reaped = hub.registry.reap(MIN);
  check(
    "waitingGraceMs 透传 Registry：1000ms 时 2s 前 stale 可回收、0.5s 前保留（reap=1）",
    reaped === 1 && !hub.registry.live.has("wg-stale") && hub.registry.live.has("wg-fresh"),
    `reaped=${reaped} live=[${[...hub.registry.live.keys()]}]`,
  );
});

// ---------- ② 不传 waitingGraceMs：默认 30min ----------
await withHub(undefined, async ({ hub, liveRows }) => {
  ENTRIES.set("wg-default-2s", [waitEntry(2000)]);
  ENTRIES.set("wg-default-25m", [waitEntry(25 * MIN)]);
  ENTRIES.set("wg-default-31m", [waitEntry(31 * MIN)]);
  for (const id of ["wg-default-2s", "wg-default-25m", "wg-default-31m"]) await hub.registry.open({ id, cwd: `/w/${id}` });
  const rows = await liveRows();
  const r2 = rowOf(rows, "wg-default-2s");
  const r25 = rowOf(rows, "wg-default-25m");
  const r31 = rowOf(rows, "wg-default-31m");
  check(
    "默认 30min：2s/25min 前仍 parked，31min 前 stale（parked=false/liveness=inactive）",
    r2?.parked === true && r2?.liveness === "parked" &&
      r25?.parked === true && r25?.liveness === "parked" &&
      r31?.parked === false && r31?.liveness === "inactive",
    JSON.stringify({ r2: [r2?.parked, r2?.liveness], r25: [r25?.parked, r25?.liveness], r31: [r31?.parked, r31?.liveness] }),
  );
  for (const id of ["wg-default-2s", "wg-default-25m", "wg-default-31m"]) {
    const s = hub.registry.live.get(id);
    if (s) s.lastActivity = Date.now() - 10 * MIN;
  }
  const reaped = hub.registry.reap(MIN);
  check(
    "默认 30min 回收：仅 31min 前 stale 被回收（reap=1），2s/25min 前保留",
    reaped === 1 && !hub.registry.live.has("wg-default-31m") && hub.registry.live.has("wg-default-2s") && hub.registry.live.has("wg-default-25m"),
    `reaped=${reaped} live=[${[...hub.registry.live.keys()]}]`,
  );
});

try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {}

// ---------- 内置阴性控制（变异必红） ----------
if (!CHILD) {
  const replaceOnce = (src, find, replace, label) => {
    if (src.split(find).length !== 2) throw new Error(`坏样本锚点不唯一/不存在：${label}`);
    return src.replace(find, replace);
  };
  const MUTANTS = [
    {
      name: "registry-not-passthrough",
      expect: "waitingGraceMs 透传 Registry",
      file: "server.mjs",
      apply: (t) =>
        replaceOnce(
          t,
          "    offIdleMs,\n    parkedGraceMs,\n    waitingGraceMs,\n    staleActiveMs,\n  });",
          "    offIdleMs,\n    parkedGraceMs,\n    staleActiveMs,\n  }); /* mutated */",
          "server Registry waitingGraceMs passthrough",
        ),
    },
    {
      name: "display-not-passthrough",
      expect: "waitingGraceMs 透传展示 helper",
      file: "server.mjs",
      apply: (t) =>
        replaceOnce(
          t,
          "    isRowParked({ ...row, live: row?.live !== false }, now, autoStatusImpl, { parkedGraceMs, waitingGraceMs });",
          "    isRowParked({ ...row, live: row?.live !== false }, now, autoStatusImpl); /* mutated */",
          "server rowParked waitingGraceMs passthrough",
        ),
    },
    {
      name: "default-waiting-grace-wrong",
      expect: "默认 30min：2s/25min",
      file: "server.mjs",
      apply: (t) =>
        replaceOnce(
          t,
          "  waitingGraceMs = WAITING_GRACE_MS,",
          "  waitingGraceMs = 5 * 60 * 1000, /* mutated */",
          "server createHubServer default waitingGraceMs",
        ),
    },
  ];
  const base = fs.mkdtempSync(path.join(REPO, ".tmp-tests-waiting-grace-selftest-"));
  let bad = 0;
  try {
    for (const [index, mutant] of MUTANTS.entries()) {
      const runDir = path.join(base, `mutant-${index}`);
      const copy = path.join(runDir, "src");
      fs.mkdirSync(copy, { recursive: true });
      fs.copyFileSync(path.join(REPO, "package.json"), path.join(runDir, "package.json"));
      for (const f of fs.readdirSync(SRC_DIR)) {
        if (!f.endsWith(".mjs")) continue;
        let text = fs.readFileSync(path.join(SRC_DIR, f), "utf8");
        if (f === mutant.file) text = mutant.apply(text);
        fs.writeFileSync(path.join(copy, f), text);
      }
      fs.cpSync(path.join(SRC_DIR, "plugin-boundary"), path.join(copy, "plugin-boundary"), { recursive: true });
      const res = spawnSync(process.execPath, [SELF], {
        env: { ...process.env, PI_HUB_WAITING_GRACE_SRC: copy, PI_HUB_WAITING_GRACE_CHILD: "1" },
        encoding: "utf8",
        timeout: 300_000,
      });
      const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
      const red = res.status !== 0 && out.includes(mutant.expect);
      if (!red) bad++;
      console.log(`${red ? "PASS" : "FAIL"} selftest:${mutant.name}（坏实现必须判红并命中「${mutant.expect}」） rc=${res.status}`);
      if (!red) console.log(out.split("\n").slice(-10).join("\n"));
    }
  } finally {
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch {}
  }
  if (bad) failures += bad;
}

if (failures) {
  console.log(`\nWAITING-GRACE-PARAM: FAIL (${failures})`);
  process.exit(1);
}
console.log("\nWAITING-GRACE-PARAM: PASS");
process.exit(0);
