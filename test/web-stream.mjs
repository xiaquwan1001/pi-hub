#!/usr/bin/env node
// web/stream.js（SSE 连接控制器）的离线单测：假 EventSource + 可控时钟，**不联网、不启服务**。
//
// 为什么用假实现：连接语义几乎全在时序里（回放段边界、gap 与 live 的先后、判死窗口、
// 退避序列），真实 EventSource 只有在浏览器 + 真 hub 下才成立。控制器把 EventSource 与
// 定时器做成注入点，这里就能把每条行为钉成断言。
//
// `--selftest`：把 web/stream.js 的源码改出 4 类坏实现（不去重 / 不认 gap / 退避不封顶 /
// epoch 不变却归零），逐个 import 后跑**同一份**断言，证明它们必红。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, "..", "packages", "web", "stream.js");
const SELFTEST = process.argv.includes("--selftest");

const realDateNow = Date.now;
/** 当前场景的假时钟：控制器里的 `Date.now()` 全走它（测试进程内一次性覆盖）。 */
let activeClock = null;
Date.now = () => (activeClock ? activeClock.now() : realDateNow());

/** 假 EventSource：只记录实例、保留回调，帧由测试手动喂。 */
class FakeEventSource {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.closed = false;
    this.onopen = null;
    this.onerror = null;
    this.onmessage = null;
    FakeEventSource.instances.push(this);
  }
  close() {
    this.closed = true;
  }
  open() {
    this.onopen?.({});
  }
  fail() {
    this.onerror?.({ type: "error" });
  }
  /** 喂一个 data 帧；`id` 空 = 无 `lastEventId`（live/heartbeat/gap）。 */
  push(payload, id = "") {
    this.onmessage?.({ data: JSON.stringify(payload), lastEventId: id === "" ? "" : String(id) });
  }
}

/** 可控时钟：`advance(ms)` 按时间顺序同步跑完到期的定时器（含回调里新排的）。 */
function createClock() {
  let now = 0;
  let nextId = 1;
  const timers = [];
  const scheduled = [];
  const setTimeoutImpl = (fn, ms) => {
    const id = nextId++;
    timers.push({ id, at: now + ms, ms, fn });
    scheduled.push(ms);
    return id;
  };
  const clearTimeoutImpl = (id) => {
    const i = timers.findIndex((t) => t.id === id);
    if (i >= 0) timers.splice(i, 1);
  };
  const advance = (ms) => {
    const target = now + ms;
    for (;;) {
      const due = timers.filter((t) => t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      timers.splice(timers.indexOf(due), 1);
      now = due.at;
      due.fn();
    }
    now = target;
  };
  return {
    now: () => now,
    setTimeoutImpl,
    clearTimeoutImpl,
    advance,
    timers,
    pending: () => timers.slice().sort((a, b) => a.at - b.at),
    /** 退避类延迟（< 探活间隔）：判死/onerror 之后排的那个。 */
    backoffDelays: (checkMs) => scheduled.filter((ms) => ms < checkMs),
  };
}

/** 一次场景：干净时钟 + 干净假 EventSource + 收集全部回调。 */
function scenario(createStream, { since = 0, epoch = null } = {}) {
  FakeEventSource.instances.length = 0;
  const clock = createClock();
  activeClock = clock;
  const log = [];
  const stream = createStream({
    url: "/v1/sessions/s1/events",
    since,
    epoch,
    EventSourceImpl: FakeEventSource,
    setTimeoutImpl: clock.setTimeoutImpl,
    clearTimeoutImpl: clock.clearTimeoutImpl,
    handlers: {
      onEvent: (payload, seq) => log.push({ kind: "event", type: payload.type, seq }),
      onLive: (info) => log.push({ kind: "live", since: info.since, epoch: info.epoch }),
      onGap: (gap) => log.push({ kind: "gap", oldestSeq: gap.oldestSeq, latestSeq: gap.latestSeq }),
      onReload: () => log.push({ kind: "reload" }),
      onState: (state) => log.push({ kind: "state", state }),
      onError: () => log.push({ kind: "error" }),
    },
  });
  stream.start();
  const source = () => FakeEventSource.instances[FakeEventSource.instances.length - 1];
  const count = (kind) => log.filter((e) => e.kind === kind).length;
  /** 交付给 onEvent 的业务帧（`live` 边界帧在实时段也会交付，统计业务帧时要排掉）。 */
  const delivered = () => log.filter((e) => e.kind === "event" && e.type !== "live");
  const states = () => log.filter((e) => e.kind === "state").map((e) => e.state);
  return { clock, log, stream, source, count, delivered, states };
}

const RECONNECT_SEQUENCE = () => [2_000, 4_000, 8_000, 10_000, 10_000];

/** 公开的判定口径：跑一遍全部行为断言，返回 [{name, ok, detail}]。 */
function runAssertions(mod) {
  const { createStream, FRAME_SILENCE_MS, FRAME_CHECK_MS } = mod;
  const results = [];
  const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });

  // ---------- 1) 首连：URL 带 since、回放段只推进游标 ----------
  {
    const s = scenario(createStream, { since: 0 });
    const first = s.source();
    check("start 打开带 since=0 的 events 端点", first?.url === "/v1/sessions/s1/events?since=0", first?.url);
    check("start 先报 connecting", s.states()[0] === "connecting", s.states().join(","));

    first.push({ type: "user_message", text: "old" }, 4);
    first.push({ type: "text_delta", delta: "old" }, 5);
    check("首连回放段不交付 onEvent", s.count("event") === 0, `${s.count("event")} 条`);
    check("回放段仍推进游标", s.stream.cursor() === 5, `cursor=${s.stream.cursor()}`);

    first.push({ type: "live", since: 5, epoch: "e1", ts: 1 });
    check("live 边界回调一次 onLive", s.count("live") === 1);
    check("live 后游标 = live.since", s.stream.cursor() === 5, `cursor=${s.stream.cursor()}`);
    check("回放段的 live 不交付 onEvent", s.delivered().length === 0);

    first.push({ type: "user_message", text: "new" }, 6);
    check("live 之后实时帧才交付", s.delivered().length === 1 && s.delivered()[0].seq === 6);

    first.push({ type: "heartbeat", ts: 2 });
    check("无 seq 的 heartbeat 帧实时段照常交付", s.delivered().length === 2 && s.delivered()[1].seq === null);
  }

  // ---------- 2) seq 单调去重 ----------
  {
    const s = scenario(createStream, { since: 0 });
    const first = s.source();
    first.push({ type: "live", since: 5, epoch: "e1" });
    first.push({ type: "user_message", text: "a" }, 6);
    first.push({ type: "user_message", text: "a" }, 6);
    first.push({ type: "user_message", text: "b" }, 3);
    check("重复 seq 不重复交付", s.delivered().length === 1, `${s.delivered().length} 条`);
    check("更小的 seq 被丢弃且游标不回退", s.stream.cursor() === 6, `cursor=${s.stream.cursor()}`);

    first.push({ type: "live", since: 6, epoch: "e1" });
    check("epoch 不变 ⇒ 游标保留", s.stream.cursor() === 6, `cursor=${s.stream.cursor()}`);
    first.push({ type: "user_message", text: "c" }, 4);
    check("epoch 不变时旧 seq 仍被去重", s.delivered().length === 1, `${s.delivered().length} 条`);
  }

  // ---------- 3) epoch 变 ⇒ 游标归零（新命名空间的小 seq 必须交付） ----------
  {
    const s = scenario(createStream, { since: 0 });
    const first = s.source();
    first.push({ type: "live", since: 9, epoch: "e1" });
    check("epoch=e1 时游标 9", s.stream.cursor() === 9, `cursor=${s.stream.cursor()}`);
    first.push({ type: "live", since: 4, epoch: "e1" });
    check("epoch 不变 ⇒ live.since 更小也不回退游标", s.stream.cursor() === 9, `cursor=${s.stream.cursor()}`);

    first.push({ type: "live", since: 0, epoch: "e2" });
    check("epoch 变 ⇒ 游标归零到 live.since", s.stream.cursor() === 0, `cursor=${s.stream.cursor()}`);
    first.push({ type: "user_message", text: "after-restart" }, 1);
    check("epoch 变后小 seq 也交付", s.delivered().length === 1 && s.delivered()[0].seq === 1);
  }

  // ---------- 3b) epoch 从 null 变成具体值同样算「变了」 ----------
  {
    const s = scenario(createStream, { since: 0 });
    const first = s.source();
    first.push({ type: "live", since: 7, epoch: "e1" });
    check("首次 live 游标 7", s.stream.cursor() === 7, `cursor=${s.stream.cursor()}`);
    first.push({ type: "live", since: 0, epoch: "e2" });
    check("epoch 变且 live.since=0 ⇒ 游标 0", s.stream.cursor() === 0, `cursor=${s.stream.cursor()}`);
  }

  // ---------- 4) gap 在 live 之前 ----------
  {
    const s = scenario(createStream, { since: 0 });
    const first = s.source();
    first.push({ type: "gap", epoch: "e1", since: 0, oldestSeq: 100, latestSeq: 120, ts: 1 });
    const gapLog = s.log.find((e) => e.kind === "gap");
    check("gap 回调 onGap（oldest/latest 透传）", s.count("gap") === 1 && gapLog.oldestSeq === 100 && gapLog.latestSeq === 120);
    check("gap 后游标归零", s.stream.cursor() === 0, `cursor=${s.stream.cursor()}`);
    check("gap 帧本身不进 onEvent", s.count("event") === 0);

    first.push({ type: "live", since: 120, epoch: "e1" });
    check("gap 之后的 live ⇒ 游标 = live.since", s.stream.cursor() === 120, `cursor=${s.stream.cursor()}`);
    check("gap 只重拉一次历史（onReload×1）", s.count("reload") === 1, `${s.count("reload")} 次`);

    first.push({ type: "user_message", text: "old" }, 110);
    check("gap 之后回放的旧帧（< live.since）丢弃", s.delivered().length === 0, `${s.delivered().length} 条`);
    first.push({ type: "user_message", text: "new" }, 121);
    check("gap 之后的新帧交付", s.delivered().length === 1 && s.delivered()[0].seq === 121);
  }

  // ---------- 5) gap 在实时段（同样处理） ----------
  {
    const s = scenario(createStream, { since: 0 });
    const first = s.source();
    first.push({ type: "live", since: 10, epoch: "e1" });
    first.push({ type: "user_message", text: "a" }, 11);
    check("实时段先交付一帧", s.delivered().length === 1);
    first.push({ type: "gap", epoch: "e1", since: 11, oldestSeq: 50, latestSeq: 60, ts: 2 });
    check("实时段 gap 也回调 onGap", s.count("gap") === 1);
    check("实时段 gap 游标归零", s.stream.cursor() === 0, `cursor=${s.stream.cursor()}`);
    first.push({ type: "live", since: 60, epoch: "e1" });
    check("实时段 gap 后 live ⇒ 游标 60", s.stream.cursor() === 60, `cursor=${s.stream.cursor()}`);
    check("实时段 gap 也只重拉一次", s.count("reload") === 1, `${s.count("reload")} 次`);
    first.push({ type: "user_message", text: "b" }, 61);
    check("实时段 gap 之后的新帧交付", s.delivered().length === 2 && s.delivered()[1].seq === 61);
  }

  // ---------- 6) 静默判死 → 退避重连 ----------
  {
    const s = scenario(createStream, { since: 0 });
    const first = s.source();
    s.clock.advance(FRAME_CHECK_MS * 6 + 1_000); // 91s，跨过 75s 静默窗口
    check("静默超时主动关掉 source", first.closed === true);
    check("判死报 down", s.states().includes("down"), s.states().join(","));
    check("判死后自己排第一次退避 2s", s.clock.pending()[0]?.ms === 2_000, `${s.clock.pending()[0]?.ms}`);
    const openedCount = FakeEventSource.instances.length;
    s.clock.advance(2_000);
    check("退避到点重开新 EventSource", FakeEventSource.instances.length === openedCount + 1);
  }

  // ---------- 7) 退避序列 2/4/8/10/10s，live 后归零 ----------
  {
    const s = scenario(createStream, { since: 0 });
    const downCount = () => s.states().filter((x) => x === "down").length;
    for (let round = 0; round < 5; round++) {
      const before = downCount();
      // 喂不出帧 ⇒ 一路静默，直到判死；不能用固定步长（退避延迟会改变下一次判死时刻）。
      while (downCount() === before) s.clock.advance(1_000);
      const delays = s.clock.backoffDelays(FRAME_CHECK_MS);
      s.clock.advance(delays[delays.length - 1]);
    }
    check(
      "退避序列 = 2/4/8/10/10s（封顶 10s）",
      JSON.stringify(s.clock.backoffDelays(FRAME_CHECK_MS)) === JSON.stringify(RECONNECT_SEQUENCE()),
      JSON.stringify(s.clock.backoffDelays(FRAME_CHECK_MS)),
    );
    const current = s.source();
    current.push({ type: "live", since: 0, epoch: "e1" });
    current.fail();
    const delays = s.clock.backoffDelays(FRAME_CHECK_MS);
    check("收到 live 后退避计数归零（下次仍 2s）", delays[delays.length - 1] === 2_000, `${delays[delays.length - 1]}`);
    check("onerror 回调 onError 一次", s.count("error") === 1, `${s.count("error")} 次`);
  }

  // ---------- 8) onerror → 关 source + 按当前游标重连 ----------
  {
    const s = scenario(createStream, { since: 0 });
    const first = s.source();
    first.push({ type: "live", since: 5, epoch: "e1" });
    first.push({ type: "user_message", text: "a" }, 6);
    first.fail();
    check("onerror 关掉旧 source", first.closed === true);
    check("onerror 报 down", s.states().filter((x) => x === "down").length === 1);
    check("onerror 排 2s 退避", s.clock.pending()[0]?.ms === 2_000, `${s.clock.pending()[0]?.ms}`);
    s.clock.advance(2_000);
    const reopened = s.source();
    check("重连带当前游标 since=6", reopened?.url === "/v1/sessions/s1/events?since=6", reopened?.url);
    reopened.open();
    check("重连成功报 open", s.states().filter((x) => x === "open").length === 1);
    reopened.push({ type: "user_message", text: "missed" }, 7);
    check("重连回放的断线新事件要交付（since>0 不丢弃）", s.delivered().length === 2 && s.delivered()[1].seq === 7);
  }

  // ---------- 9) close() 幂等：清定时器、关 source、不再重连 ----------
  {
    const s = scenario(createStream, { since: 0 });
    const first = s.source();
    s.stream.close();
    let threw = false;
    try {
      s.stream.close();
    } catch {
      threw = true;
    }
    check("close() 幂等（第二次不抛）", threw === false);
    check("close() 关掉 source", first.closed === true);
    check("close() 清掉全部定时器", s.clock.timers.length === 0, `${s.clock.timers.length} 个`);
    const before = FakeEventSource.instances.length;
    s.clock.advance(FRAME_SILENCE_MS * 2);
    check("close() 之后不再重连", FakeEventSource.instances.length === before);
  }

  // ---------- 10) 判死窗口是严格大于（75s 整不算死） ----------
  {
    const s = scenario(createStream, { since: 0 });
    const first = s.source();
    first.push({ type: "live", since: 1, epoch: "e1" });
    first.push({ type: "heartbeat" });
    s.clock.advance(FRAME_SILENCE_MS);
    check("静默 = 75s 整时不判死", first.closed === false);
    s.clock.advance(FRAME_CHECK_MS + 1);
    check("超过 75s 后判死", first.closed === true);
  }

  return results;
}

/** 打印断言结果，返回失败条数。 */
function report(results) {
  let failures = 0;
  for (const r of results) {
    if (!r.ok) failures++;
    console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
  }
  return failures;
}

/** 4 类坏实现：锚点必须唯一（源码变了就自测先红，不会静默失效）。 */
const MUTANTS = [
  ["不去重（seq 重复交付）", "    if (seq <= cursor) return;", "    // 坏实现：去重被移除", "重复 seq 不重复交付"],
  ["不认 gap（当未知帧丢弃）", 'if (payload.type === "gap") {', 'if (payload.type === "gap_disabled") {', "gap 只重拉一次历史（onReload×1）"],
  [
    "退避不封顶",
    "Math.min(RECONNECT_BASE_MS * 2 ** (fails - 1), RECONNECT_MAX_MS)",
    "(RECONNECT_BASE_MS * 2 ** (fails - 1))",
    "退避序列 = 2/4/8/10/10s（封顶 10s）",
  ],
  ["epoch 不变却归零", "if (next !== liveEpoch) {", "if (true) {", "epoch 不变 ⇒ live.since 更小也不回退游标"],
];

async function selftest(source, realResults) {
  const baselineFailures = realResults.filter((r) => !r.ok);
  if (baselineFailures.length) {
    console.error("[selftest] FAIL 真实实现已经是红的（自测只能证明坏样本，不修真实漂移）");
    for (const r of baselineFailures) console.error(`  - ${r.name}`);
    return 1;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-web-stream-"));
  let bad = 0;
  try {
    // stream.js 还依赖 i18n 及其平台模块。先在与变异相同的目录验证干净副本。
    const web = path.dirname(SRC);
    fs.cpSync(web, tmp, {
      recursive: true,
      filter: (file) => file === web || path.basename(file) === "i18n" || file.endsWith(".js") || file.endsWith("package.json"),
    });
    const clean = await import(pathToFileURL(path.join(tmp, "stream.js")).href);
    if (runAssertions(clean).some((r) => !r.ok)) {
      console.error("[selftest] FAIL 未修改的 Web 副本未通过");
      return 1;
    }
    for (const [i, [name, find, replace, expected]] of MUTANTS.entries()) {
      if (source.split(find).length !== 2) {
        console.error(`[selftest] FAIL 坏样本锚点不唯一/不存在：${name}`);
        bad++;
        continue;
      }
      const file = path.join(tmp, `mutant-${i}.js`);
      fs.writeFileSync(file, source.replace(find, replace));
      const mod = await import(pathToFileURL(file).href);
      const failures = runAssertions(mod).filter((r) => !r.ok);
      if (failures.some((r) => r.name === expected)) {
        console.log(`[selftest] OK ${name} → 红（${failures.length} 条失败，含「${expected}」）`);
      } else {
        console.error(`[selftest] FAIL ${name} → 未命中「${expected}」`);
        bad++;
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  if (bad) return 1;
  console.log("[selftest] OK 4 类坏实现全部必红");
  return 0;
}

const source = fs.readFileSync(SRC, "utf8");
const mod = await import(pathToFileURL(SRC).href);
const results = runAssertions(mod);
// HU-3 网络恢复：更新查单轮询在后台/离线/终态停，回线后只重查
{
  const updateModel = await import(pathToFileURL(path.join(HERE, "..", "packages", "web", "update-model.js")).href);
  const hidden = updateModel.updatePollDecision({ task: { phase: "switching", terminal: false }, hidden: true, online: true });
  const offline = updateModel.updatePollDecision({ task: { phase: "installed", terminal: false, errorCode: "busy" }, hidden: false, online: false });
  const terminal = updateModel.updatePollDecision({ task: { phase: "failed", terminal: true }, hidden: false, online: true });
  const active = updateModel.updatePollDecision({ task: { phase: "switching", terminal: false }, hidden: false, online: true });
  const unknown = updateModel.updatePollDecision({ task: { state: "ok", phase: null, terminal: true }, hidden: false, online: true });
  results.push({ name: "UPDATE 网络恢复：后台隐藏/离线/终态/未知阶段停轮询，活动非终态继续（回线只重查不重发）", ok: hidden.poll === false && offline.poll === false && terminal.poll === false && active.poll === true && unknown.poll === false, detail: JSON.stringify({ hidden, offline, terminal, active, unknown }) });
}

const failures = report(results);
const total = results.length;
console.log(`断言 ${total} 条${total >= 14 ? "（≥14）" : "（<14，K4 未达标）"}`);

if (SELFTEST) {
  const rc = await selftest(source, results);
  process.exit(rc === 0 && failures === 0 && total >= 14 ? 0 : 1);
}

if (total < 14) {
  console.error(`\nWEB-STREAM: FAIL（断言 ${total} 条 < 14）`);
  process.exit(1);
}
console.log(failures ? `\nWEB-STREAM: FAIL (${failures})` : "\nWEB-STREAM: OK");
process.exit(failures ? 1 : 0);
