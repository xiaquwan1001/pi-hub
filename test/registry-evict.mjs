import assert from "node:assert/strict";
import { MAX_LIVE, EVICT_IDLE_MS } from "../src/config.mjs";
import { HttpError, Registry } from "../src/registry.mjs";

// 纯单测：createSession 用 stub，绝不 spawn pi、不联网。
const logs = [];
const log = (...args) => logs.push(args.join(" "));

/** 造一个 LiveSession 形状的 stub。 */
function makeStub(opts) {
  return {
    id: opts.id,
    cwd: opts.cwd,
    name: opts.name ?? null,
    status: "idle",
    isStreaming: false,
    isCompacting: false,
    lastActivity: Date.now(),
    startedAt: Date.now(),
    closed: false,
    onClose: null,
    stops: [],
    snapshot() {
      return { id: this.id, cwd: this.cwd, name: this.name, status: this.status };
    },
    async start() {},
    stop(reason) {
      this.stops.push(reason);
      this.closed = true;
    },
  };
}

/** 一次性 registry：stub 会话都记在 created 里，便于断言。 */
function makeRegistry() {
  const created = new Map();
  const registry = new Registry({
    log,
    createSession: (opts) => {
      const session = makeStub(opts);
      created.set(opts.id, session);
      return session;
    },
  });
  return { registry, created };
}

const STALE = EVICT_IDLE_MS + 60_000;

/** 直接向 live 灌入 stub（绕过 open 的 MAX_LIVE 限制，供 reap 多选淘汰用）。 */
function seed(registry, n, shape = () => {}) {
  const created = [];
  for (let i = 0; i < n; i++) {
    const session = makeStub({ id: `seed-${i}`, cwd: "/tmp/seed" });
    shape(session);
    registry.live.set(session.id, session);
    created.push(session);
  }
  return created;
}

async function fill(registry, n, shape = () => {}) {
  for (let i = 0; i < n; i++) {
    const session = await registry.open({ id: `seed-${i}`, cwd: "/tmp/seed" });
    shape(session);
  }
}

async function caseNotFullNoEvict() {
  const { registry, created } = makeRegistry();
  await fill(registry, MAX_LIVE - 1, (s) => {
    s.lastActivity = Date.now() - STALE;
  });
  const session = await registry.open({ id: "fresh", cwd: "/tmp/fresh" });
  assert.equal(session.id, "fresh");
  assert.equal(registry.live.size, MAX_LIVE);
  const stopped = [...created.values()].filter((s) => s.stops.length > 0);
  assert.deepEqual(stopped, [], "未满时不许淘汰任何会话");
  console.log(`  ok 未满（${MAX_LIVE - 1}/${MAX_LIVE}）时 open 不淘汰`);
}

async function caseEvictStaleIdle() {
  const { registry, created } = makeRegistry();
  await fill(registry, MAX_LIVE, (s) => {
    s.lastActivity = Date.now() - STALE;
  });
  const victimId = "seed-0";
  created.get(victimId).lastActivity = Date.now() - STALE * 2; // 最久空闲的那个
  const session = await registry.open({ id: "phone-4", cwd: "/tmp/phone" });
  assert.equal(session.id, "phone-4");
  assert.equal(registry.live.has(victimId), false, "最久空闲的会话必须被移出 live");
  assert.equal(registry.live.size, MAX_LIVE, "淘汰 1 个后仍保持 MAX_LIVE");
  assert.ok(registry.live.has("phone-4"), "新会话必须已注册");
  const others = [...created.values()].filter((s) => s.id !== victimId && s.stops.length > 0);
  assert.deepEqual(others, [], "只许淘汰一个，不许连坐");
  console.log(`  ok 满且存在超阈值 idle → 淘汰 ${victimId} 并成功 open`);
}

async function caseFullAllActive() {
  // 全部在流式输出
  {
    const { registry, created } = makeRegistry();
    await fill(registry, MAX_LIVE, (s) => {
      s.isStreaming = true;
      s.status = "running";
      s.lastActivity = Date.now() - STALE;
    });
    await assert.rejects(
      () => registry.open({ id: "phone-4", cwd: "/tmp/phone" }),
      (err) => {
        assert.ok(err instanceof HttpError, "必须是 HttpError");
        assert.equal(err.status, 429);
        assert.equal(err.code, "too_many_live");
        assert.match(err.message, /evictable \d+/);
        assert.match(err.message, /close a session or wait/);
        return true;
      },
    );
    assert.deepEqual(
      [...created.values()].filter((s) => s.stops.length > 0),
      [],
      "流式中的会话不许被淘汰",
    );
    assert.equal(registry.live.has("phone-4"), false);
    assert.equal(registry.live.size, MAX_LIVE);
  }
  // 都是 idle 但刚活动过（未到阈值）
  {
    const { registry } = makeRegistry();
    await fill(registry, MAX_LIVE);
    await assert.rejects(
      () => registry.open({ id: "phone-4", cwd: "/tmp/phone" }),
      (err) => err.status === 429 && err.code === "too_many_live",
    );
    assert.equal(registry.live.size, MAX_LIVE);
  }
  console.log("  ok 满且都活跃（流式中 / 刚活动）→ 429");
}

async function caseReapMany() {
  const { registry } = makeRegistry();
  const total = Math.max(4, MAX_LIVE + 2);
  const created = seed(registry, total, (s) => {
    s.lastActivity = Date.now() - STALE;
  });
  const count = registry.reap(EVICT_IDLE_MS);
  assert.ok(total >= 2, "本用例需要多个会话");
  assert.equal(count, total, "reap 必须一次淘汰全部超时项");
  assert.equal(registry.live.size, 0);
  for (const session of created) {
    assert.deepEqual(session.stops, ["idle"], `${session.id} 必须被 stop("idle")`);
  }
  // 刚活动过的不动
  const { registry: r2 } = makeRegistry();
  seed(r2, 2);
  assert.equal(r2.reap(EVICT_IDLE_MS), 0);
  assert.equal(r2.live.size, 2);
  console.log(`  ok reap 一次淘汰 ${total} 个超时项，recent 会话保留`);
}

async function caseVictimStopped() {
  const { registry, created } = makeRegistry();
  await fill(registry, MAX_LIVE, (s) => {
    s.lastActivity = Date.now() - STALE;
  });
  const victimId = registry.evictIdle(EVICT_IDLE_MS);
  assert.ok(victimId, "存在超阈值 idle 时必须返回被淘汰 id");
  assert.deepEqual(created.get(victimId).stops, ["evicted"], "淘汰必须调用 stop(\"evicted\")");
  assert.equal(registry.evictIdle(EVICT_IDLE_MS) === victimId, false);
  // dryRun 不停不删
  const { registry: r2, created: c2 } = makeRegistry();
  await fill(r2, 1, (s) => {
    s.lastActivity = Date.now() - STALE;
  });
  const planned = r2.evictIdle(EVICT_IDLE_MS, { dryRun: true });
  assert.equal(planned, "seed-0");
  assert.equal(r2.live.size, 1);
  assert.deepEqual(c2.get("seed-0").stops, []);
  console.log("  ok 被淘汰会话调用过 stop(\"evicted\")；dryRun 只探测");
}

await caseNotFullNoEvict();
await caseEvictStaleIdle();
await caseFullAllActive();
await caseReapMany();
await caseVictimStopped();

console.log("REGISTRY-EVICT: OK");
process.exit(0);
