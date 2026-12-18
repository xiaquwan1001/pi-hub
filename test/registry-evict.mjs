// 先隔离：settings.json 现在能让「存活上限」偏离 env/3，不隔离就会被本机真实设置污染判定。
import "./_isolate.mjs";
import assert from "node:assert/strict";
import { EVICT_IDLE_MS } from "../src/config.mjs";
// 本测试需要一个有限上限来验证淘汰/429：显式抬高到 8（默认 0=不限）。
const MAX_LIVE = 8;
process.env.PI_HUB_MAX_LIVE = String(MAX_LIVE);
import { HttpError, Registry } from "../src/registry.mjs";
import { LiveSession } from "../src/pi-session.mjs";

// 纯单测：createSession 用 stub，绝不 spawn pi、不联网。
const logs = [];
const log = (...args) => logs.push(args.join(" "));

/**
 * 造一个与真实 LiveSession **同形状**的 stub：状态放在 `state` 里（不是扁平属性）。
 * 扁平 stub 曾让生产 bug（registry 读 session.status）在测试里全绿 —— 别再改回扁平。
 */
function makeStub(opts) {
  return {
    id: opts.id,
    cwd: opts.cwd,
    name: opts.name ?? null,
    state: { status: "idle", isStreaming: false, isCompacting: false },
    lastActivity: Date.now(),
    startedAt: Date.now(),
    closed: false,
    onClose: null,
    stops: [],
    snapshot() {
      return { id: this.id, cwd: this.cwd, name: this.name, status: this.state.status };
    },
    async start() {},
    touch() {
      this.lastActivity = Date.now();
    },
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
      s.state.isStreaming = true;
      s.state.status = "running";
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

/**
 * suite-triage-r1 C lane：reap 只淘汰「可回收空闲」会话（与 evictIdle 同一口径）。
 * 旧实现（onlyIdle:false）对陈旧但 streaming/compacting 的会话会 stop —— 本用例旧实现必红。
 */
function caseReapSkipsBusyAndStillReapsIdle() {
  // 陈旧但流式中 / 压缩中：reap(threshold) 返回 0，且不得调用 stop、不得移出 live
  for (const [label, shape] of [
    ["streaming", (s) => { s.state.status = "running"; s.state.isStreaming = true; }],
    ["compacting", (s) => { s.state.status = "running"; s.state.isCompacting = true; }],
    // 真实 LiveSession 形状（status/标志在 state 里，没有扁平属性）
    ["real-state", (s) => { s.state.status = "running"; s.state.isStreaming = true; }],
  ]) {
    let created;
    if (label === "real-state") {
      const real = new LiveSession({ id: "real-busy", cwd: "/tmp/real" });
      real.lastActivity = Date.now() - STALE;
      shape(real);
      const registry = new Registry({ log }); // 不注入工厂，避免任何 spawn
      registry.live.set(real.id, real);
      assert.equal(registry.reap(EVICT_IDLE_MS), 0, `陈旧 ${label} 会话 reap 必须返回 0`);
      assert.equal(real.closed, false, `陈旧 ${label} 会话不得被 stop`);
      assert.equal(registry.live.has("real-busy"), true, `陈旧 ${label} 会话必须留在 live`);
      continue;
    }
    const { registry } = makeRegistry();
    created = seed(registry, 2, (s) => {
      s.lastActivity = Date.now() - STALE;
      shape(s);
    });
    assert.equal(registry.reap(EVICT_IDLE_MS), 0, `陈旧 ${label} 会话 reap 必须返回 0`);
    for (const session of created) {
      assert.deepEqual(session.stops, [], `陈旧 ${label} 会话不得被 stop`);
      assert.equal(registry.live.has(session.id), true, `陈旧 ${label} 会话必须留在 live`);
    }
  }

  // 防「全豁免」假绿：陈旧 idle 仍会被 reap 回收，且只回收 idle 不连坐忙会话
  {
    const { registry } = makeRegistry();
    const [busy, idle] = seed(registry, 2, (s) => {
      s.lastActivity = Date.now() - STALE;
    });
    busy.state.status = "running";
    busy.state.isStreaming = true;
    busy.lastActivity = Date.now() - STALE * 3; // 更陈旧也不许被 reap
    const count = registry.reap(EVICT_IDLE_MS);
    assert.equal(count, 1, "只有陈旧 idle 被回收");
    assert.deepEqual(idle.stops, ["idle"], "陈旧 idle 必须被 stop(\"idle\")");
    assert.deepEqual(busy.stops, [], "忙会话不得连坐");
    assert.equal(registry.live.has(idle.id), false);
    assert.equal(registry.live.has(busy.id), true);
  }

  // touch()（lease）语义：陈旧会话续活后 reap 不再选中；evictIdle 对刚 touch 的返回 null
  {
    const { registry } = makeRegistry();
    const [session] = seed(registry, 1, (s) => {
      s.lastActivity = Date.now() - STALE;
    });
    session.touch();
    assert.equal(registry.reap(EVICT_IDLE_MS), 0, "touch() 后的会话 reap 不得回收");
    assert.deepEqual(session.stops, []);
    assert.equal(registry.evictIdle(EVICT_IDLE_MS), null, "touch() 后的会话 evictIdle 必须返回 null");
    assert.deepEqual(session.stops, []);
    // 阴性对照：不 touch 时同一会话仍可被回收（证明 touch 之外的路径没被豁免）
    session.lastActivity = Date.now() - STALE;
    assert.equal(registry.evictIdle(EVICT_IDLE_MS), session.id, "陈旧 idle 仍应可被 evictIdle 选中");
    assert.deepEqual(session.stops, ["evicted"]);
  }
  console.log("  ok 陈旧 streaming/compacting 不被 reap 停掉；陈旧 idle 仍回收；touch() 续活（reap/evictIdle）");
}

/**
 * 回归用例（reviewer 逮到的生产 bug）：真实 LiveSession 的 status/isStreaming/isCompacting
 * 在 `this.state` 里，registry 若读扁平属性，evict 在生产路径恒为空操作而测试仍全绿。
 * 这里用真类构造（不 start，故不 spawn），只走 dryRun 判定。
 */
function caseRealLiveSessionShape() {
  const real = new LiveSession({ id: "real-0", cwd: "/tmp/real" });
  assert.equal(real.status, undefined, "真实 LiveSession 没有扁平 status 属性（形状前提）");
  real.state.status = "idle";
  real.lastActivity = Date.now() - STALE;

  const registry = new Registry({ log }); // 不注入工厂，避免任何 spawn
  registry.live.set(real.id, real);
  assert.equal(registry.evictIdle(EVICT_IDLE_MS, { dryRun: true }), "real-0", "真实形状的 idle 会话必须可被判为可淘汰");

  real.lastActivity = Date.now();
  assert.equal(registry.evictIdle(EVICT_IDLE_MS, { dryRun: true }), null, "刚活动过的不可淘汰");

  real.lastActivity = Date.now() - STALE;
  real.state.isStreaming = true;
  assert.equal(registry.evictIdle(EVICT_IDLE_MS, { dryRun: true }), null, "流式中的不可淘汰");
  real.state.isStreaming = false;
  real.state.isCompacting = true;
  assert.equal(registry.evictIdle(EVICT_IDLE_MS, { dryRun: true }), null, "压缩中的不可淘汰");
  console.log("  ok 真实 LiveSession 形状（state 嵌套）可被正确判空/判忙");
}

await caseNotFullNoEvict();
await caseEvictStaleIdle();
await caseFullAllActive();
await caseReapMany();
await caseVictimStopped();
caseRealLiveSessionShape();
caseReapSkipsBusyAndStillReapsIdle();

console.log("REGISTRY-EVICT: OK");
process.exit(0);
