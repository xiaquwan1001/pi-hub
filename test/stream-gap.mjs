#!/usr/bin/env node
/**
 * `/v1/sessions/:id/events` 的回放缺口语义（`decouple-r2` C-CONN §4）：
 *
 * 环形缓冲滚掉事件时，客户端拿 `since=lastSeq` 重连**本来就是丢一段**，但以前没有任何信号——
 * 网页里少一条用户消息只能靠人发现。服务端唯一口径（契约 `connection.stream.replay`）：
 *
 *   gap 触发：`since > 0 && (since < oldestSeq - 1 || since > latestSeq)`，
 *            `oldestSeq = ring.length ? ring[0].seq : latestSeq + 1`。
 *   触发时：先 `data: {"type":"gap",…}`（无 `id:`、不进 ring），**不回放** ring，
 *          再 `data: {"type":"live","since":latestSeq,…}` 作边界。
 *   不触发时：按游标回放 id 帧。两条路径随后都发 `: live` + data `live` + `status` + `live_sessions`。
 *
 * 测法：起真实 hub 例（`createHubServer`）+ 假会话直接塞 registry（同 `test/sse-restore.mjs`），
 * 断言的是真实 HTTP 字节流；另对真实 `LiveSession` 断言 `replayWindow()`/`RING_MAX` 口径。
 * 不 spawn pi、不联网。
 */
import { tempDir } from "./_isolate.mjs";

process.env.PI_HUB_CONFIG_DIR = tempDir("config");
process.env.PI_HUB_UPLOAD_DIR = tempDir("uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = tempDir("sessions");
process.env.XDG_RUNTIME_DIR = tempDir("xdg");
process.env.PI_HUB_MAX_LIVE = "4";
delete process.env.PI_HUB_NO_AUTH;

const { createHubServer } = await import("../src/server.mjs");
const { LiveSession } = await import("../src/pi-session.mjs");
const { AttachedSession } = await import("../src/attached-session.mjs");
const { CONNECTION } = await import("../src/protocol.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

/**
 * 假会话：只实现 `sse()` 用到的面，ring/seq/subscribe/replayWindow 与 `LiveSession` 同口径
 * （服务端 gap 判定读的是 `replayWindow()` 的形状，不是这个类的内部实现）。
 */
class FakeSession {
  constructor({ id, epoch = "ep-gap-1", events = [], firstSeq = 1 }) {
    this.id = id;
    this.cwd = "/tmp";
    this.name = null;
    this.mode = "spawn";
    this.ready = true;
    this.closed = false;
    this.epoch = epoch;
    this.lastActivity = Date.now();
    this.firstUserText = null;
    this.state = { status: "idle", isStreaming: false, isCompacting: false, model: null, sessionFile: null };
    this.ring = [];
    this.seq = firstSeq - 1;
    this.subscribers = new Set();
    for (const ev of events) this.emit(ev);
  }
  async start() {}
  async stop() { this.closed = true; }
  touch() { this.lastActivity = Date.now(); }
  snapshot() {
    return {
      id: this.id, cwd: this.cwd, name: this.name, firstUserText: null, model: null,
      status: this.state.status, ready: this.ready, isStreaming: this.state.isStreaming,
      isCompacting: this.state.isCompacting, sessionFile: null, pid: null,
      startedAt: new Date().toISOString(), lastActivity: new Date().toISOString(),
    };
  }
  async command() { return {}; }
  activeToolEvents() { return []; }
  emit(event) {
    const ev = { seq: ++this.seq, ...event };
    this.ring.push(ev);
    if (this.ring.length > CONNECTION.ringMax) this.ring.splice(0, this.ring.length - CONNECTION.ringMax);
    for (const sub of this.subscribers) {
      try { sub(ev); } catch { /* 死连接由 sse 的 cleanup 移除 */ }
    }
    return ev;
  }
  subscribe(fn, since = 0) {
    for (const ev of this.ring) if (ev.seq > since) fn(ev);
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }
  replayWindow() {
    return {
      oldestSeq: this.ring.length ? this.ring[0].seq : this.seq + 1,
      latestSeq: this.seq,
      epoch: this.epoch,
    };
  }
}

const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
const put = (s) => {
  hub.registry.live.set(s.id, s);
  return s;
};
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };

/** 读取一轮完整握手。before 是 live 边界前的回放 ID 列表或单个 gap。 */
async function readSse(sessionId, since, before, maxMs = 1200) {
  const expected = [...before, ": live", "live", "status", "live_sessions"];
  const want = expected.length;
  const ac = new AbortController();
  const res = await fetch(`${base}/v1/sessions/${encodeURIComponent(sessionId)}/events?since=${since}`, {
    headers: auth,
    signal: ac.signal,
  });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let raw = "";
  // 一次只保留一个未完成的 read；按完整帧计数，避免网络分块吞掉最后的快照。
  const timer = setTimeout(() => ac.abort(), maxMs);
  try {
    while (raw.split("\n\n").length - 1 < want) {
      const { value, done } = await reader.read();
      if (done) break;
      raw += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    if (!ac.signal.aborted || error.name !== "AbortError") throw error;
  } finally {
    clearTimeout(timer);
    ac.abort();
  }
  const blocks = raw
    .split("\n\n")
    .slice(0, -1)
    .filter((b) => b.trim())
    .map((b) => {
      const dataLine = b.split("\n").find((l) => l.startsWith("data: "));
      const idLine = b.split("\n").find((l) => l.startsWith("id: "));
      let data = null;
      try { data = dataLine ? JSON.parse(dataLine.slice(6)) : null; } catch { /* 注释块 */ }
      return { block: b, hasId: Boolean(idLine), id: idLine ? Number(idLine.slice(4)) : null, data };
    });
  const actual = blocks.map((b) => b.hasId ? `id:${b.id}` : b.data?.type ?? b.block);
  check(`since=${since} 握手帧顺序：${expected.join(" → ")}`, JSON.stringify(actual) === JSON.stringify(expected), actual.join(" → "));
  const snap = blocks.at(-1);
  check(`since=${since} live_sessions 是无 id、无 seq 的全量快照`, snap?.data?.type === "live_sessions" && !snap.hasId &&
    snap.data.seq === undefined && Array.isArray(snap.data.sessions));
  return { raw, blocks };
}

const types = (blocks) => blocks.map((b) => b.data?.type ?? "(comment)");

// ---------- 一、`since=0`（首次订阅）永不 gap ----------
const fresh = put(new FakeSession({
  id: "11111111-1111-4111-8111-111111111111",
  events: [{ type: "user_message", text: "hi" }],
}));
const r0 = await readSse(fresh.id, 0, ["id:1"]);
check("since=0 不发 gap", !r0.blocks.some((b) => b.data?.type === "gap"), types(r0.blocks).join(","));
check("since=0 仍回放现有帧（id:1）", r0.blocks.some((b) => b.id === 1 && b.data?.type === "user_message"));
check("since=0 的 live.since = 0", r0.blocks.find((b) => b.data?.type === "live")?.data?.since === 0);

// ---------- 二、游标在窗口内：无 gap，事件逐条回放 ----------
// 构造「环形缓冲只剩 seq 5..7」的会话（firstSeq=5 ⇒ 1..4 已被 ringMax 滚掉）：oldestSeq=5，latestSeq=7。
const win = (id, epoch) =>
  put(new FakeSession({
    id,
    epoch,
    firstSeq: 5,
    events: [{ type: "e" }, { type: "f" }, { type: "g" }],
  }));
const s2 = win("22222222-2222-4222-8222-222222222222", "ep-gap-2");
const r2 = await readSse(s2.id, 5, ["id:6", "id:7"]);
check("since 在窗口内不发 gap", !r2.blocks.some((b) => b.data?.type === "gap"), types(r2.blocks).join(","));
check("窗口内 from 5 回放 6、7（逐条 id 帧）",
  JSON.stringify(r2.blocks.filter((b) => b.hasId).map((b) => b.id)) === JSON.stringify([6, 7]),
  JSON.stringify(r2.blocks.filter((b) => b.hasId).map((b) => b.id)));
check("窗口内的 live.since = 请求游标 5", r2.blocks.find((b) => b.data?.type === "live")?.data?.since === 5);

// ---------- 三、游标早于窗口：gap + 不回放 + live.since = latestSeq ----------
const r3 = await readSse(s2.id, 3, ["gap"]);
const gap3 = r3.blocks.find((b) => b.data?.type === "gap");
check("游标早于窗口（3 < oldestSeq-1=4）发 gap", Boolean(gap3), types(r3.blocks).join(","));
check("gap 帧无 id: 行、无 seq 字段", Boolean(gap3) && !gap3.hasId && gap3.data?.seq === undefined);
check("gap.oldestSeq = 5、gap.latestSeq = 7、gap.since = 3",
  gap3?.data?.oldestSeq === 5 && gap3?.data?.latestSeq === 7 && gap3?.data?.since === 3,
  JSON.stringify(gap3?.data ?? null));
check("gap 帧带 epoch", gap3?.data?.epoch === "ep-gap-2", String(gap3?.data?.epoch));
check("gap 触发时不回放 ring（整条流没有任何 id 帧）",
  !r3.blocks.some((b) => b.hasId),
  JSON.stringify(r3.blocks.filter((b) => b.hasId).map((b) => b.id)));
check("gap 之后 live.since = latestSeq（7）", r3.blocks.find((b) => b.data?.type === "live")?.data?.since === 7);
check("gap 在 live 之前", types(r3.blocks).indexOf("gap") === 0 && types(r3.blocks).indexOf("gap") < types(r3.blocks).indexOf("live"),
  types(r3.blocks).join(","));

// 边界：since = oldestSeq-1（4）不算 gap（5..latest 连续可回放）。
const r3b = await readSse(s2.id, 4, ["id:5", "id:6", "id:7"]);
check("since = oldestSeq-1 时不算 gap（边界不多报）",
  !r3b.blocks.some((b) => b.data?.type === "gap") &&
    JSON.stringify(r3b.blocks.filter((b) => b.hasId).map((b) => b.id)) === JSON.stringify([5, 6, 7]),
  types(r3b.blocks).join(","));

// ---------- 四、游标超前（模拟重启前的旧客户端）：gap ----------
const r4 = await readSse(s2.id, 999_999, ["gap"]);
const gap4 = r4.blocks.find((b) => b.data?.type === "gap");
check("since > latestSeq（999999 > 7）发 gap", Boolean(gap4), types(r4.blocks).join(","));
check("超前 gap 后 live.since = latestSeq（7）", r4.blocks.find((b) => b.data?.type === "live")?.data?.since === 7);
check("超前 gap 也不回放", !r4.blocks.some((b) => b.hasId));

// ---------- 五、空 ring：oldestSeq = latestSeq + 1，且 since=0 仍不 gap ----------
const empty = put(new FakeSession({ id: "55555555-5555-4555-8555-555555555555", epoch: "ep-gap-empty" }));
const r5 = await readSse(empty.id, 0, []);
check("空 ring + since=0 不发 gap", !r5.blocks.some((b) => b.data?.type === "gap"), types(r5.blocks).join(","));

// ---------- 六、真实会话对象：replayWindow()/RING_MAX 与契约同口径 ----------
const live = new LiveSession({ id: "live-gap", cwd: "/tmp" });
const w0 = live.replayWindow();
check("新 LiveSession 的 replayWindow = {oldestSeq:1, latestSeq:0}",
  w0.oldestSeq === 1 && w0.latestSeq === 0 && w0.epoch === live.epoch, JSON.stringify(w0));
live.emit({ type: "user_message", text: "x" });
check("发一帧后 replayWindow = {oldestSeq:1, latestSeq:1}",
  live.replayWindow().oldestSeq === 1 && live.replayWindow().latestSeq === 1, JSON.stringify(live.replayWindow()));
const total = CONNECTION.ringMax + 5;
for (let i = 0; i < total - 1; i++) live.emit({ type: "filler", i });
const wRolled = live.replayWindow();
check(`滚掉 ${total - CONNECTION.ringMax} 帧后 ring[0].seq 对得上（RING_MAX 取契约 ${CONNECTION.ringMax}）`,
  live.ring.length === CONNECTION.ringMax && wRolled.oldestSeq === total - CONNECTION.ringMax + 1 &&
    wRolled.latestSeq === total,
  `len=${live.ring.length} ${JSON.stringify(wRolled)}`);

const attached = new AttachedSession({ id: "attached-gap", sessionFile: "/tmp/does-not-exist.jsonl" });
const wa = attached.replayWindow();
check("AttachedSession 也有同口径 replayWindow",
  wa.oldestSeq === 1 && wa.latestSeq === 0 && wa.epoch === attached.epoch, JSON.stringify(wa));

await hub.close?.();
console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL PASS");
process.exit(failures ? 1 : 0);
