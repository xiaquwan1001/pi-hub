#!/usr/bin/env node
/**
 * `/v1/sessions/:id/events` 的「订阅即得当前状态」契约（2026-12-10 用户报的两个 bug 的服务端半边）：
 *
 *  1. **长工具等待时没有停止键**：工具执行期间 pi 不发任何事件，客户端新订阅/刷新后只能靠
 *     `live` 边界之后补的那两帧知道「还在跑」。所以：
 *       - 边界之后必须有一帧 `status`（带当前 status/isStreaming/isCompacting、`replay: true`、无 seq）；
 *       - 仍在跑的工具必须在**边界之后**补发（网页在边界前一律丢弃，安卓要求 `boundarySeen`）。
 *  2. **hub 重启后网页里用户消息不出现**：seq 是「每个会话对象从 1 数」，客户端拿
 *     `since=lastSeq` 重连并按 seq 去重 ⇒ 旧游标比新 seq 大，新事件整段被丢。
 *     所以 `live` 边界帧必须带 `epoch`（进程 + 会话对象身份），客户端换 epoch 即归零游标。
 *
 * 不 spawn pi、不联网：假会话直接塞进 registry。
 */
import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-sse-restore-"));
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_HUB_MAX_LIVE = "4";
delete process.env.PI_HUB_NO_AUTH;

const { createHubServer } = await import("../src/server.mjs");
const { LiveSession } = await import("../src/pi-session.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

/** 假会话：只实现 sse 路由用到的面。`tools` 是传给 activeToolEvents() 的补发帧。 */
class FakeSession {
  constructor({ id, status = "thinking", streaming = true, epoch = "ep-test-1", tools = [] }) {
    this.id = id;
    this.cwd = "/tmp";
    this.name = null;
    this.mode = "spawn";
    this.ready = true;
    this.closed = false;
    this.epoch = epoch;
    this.lastActivity = Date.now();
    this.firstUserText = null;
    this.tools = tools;
    this.state = { status, isStreaming: streaming, isCompacting: false, model: null, sessionFile: null };
  }
  async start() {}
  async stop() { this.closed = true; }
  touch() { this.lastActivity = Date.now(); }
  subscribe() { return () => {}; }
  activeToolEvents() { return this.tools; }
  snapshot() {
    return {
      id: this.id, cwd: this.cwd, name: this.name, firstUserText: null, model: null,
      status: this.state.status, ready: this.ready, isStreaming: this.state.isStreaming,
      isCompacting: this.state.isCompacting, sessionFile: null, pid: null,
      startedAt: new Date().toISOString(), lastActivity: new Date().toISOString(),
    };
  }
  async command() { return {}; }
}

const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
/** 直接塞进 registry.live：/events 的 resolveTarget 只认 registry + 会话文件，假会话不落盘。 */
const put = (s) => {
  hub.registry.live.set(s.id, s);
  return s;
};
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };

/** 读 SSE 原始文本（N 帧或超时），返回 { blocks, raw }。 */
async function readSse(sessionId, { since = 0, maxMs = 1200, want = 4 } = {}) {
  const ac = new AbortController();
  const res = await fetch(`${base}/v1/sessions/${encodeURIComponent(sessionId)}/events?since=${since}`, { headers: auth, signal: ac.signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let raw = "";
  const started = Date.now();
  try {
    for (;;) {
      if (raw.split("\n\n").filter((b) => b.trim()).length >= want) break;
      if (Date.now() - started > maxMs) break;
      const { value, done } = await Promise.race([
        reader.read(),
        new Promise((r) => setTimeout(() => r({ value: undefined, done: false }), 100)),
      ]);
      if (done) break;
      if (value) raw += decoder.decode(value, { stream: true });
    }
  } finally {
    ac.abort();
  }
  // 只取含 data 的块（`: live` / `: ping` 注释块单独看 raw）
  const blocks = raw
    .split("\n\n")
    .filter((b) => b.trim())
    .map((b) => {
      const dataLine = b.split("\n").find((l) => l.startsWith("data: "));
      const idLine = b.split("\n").find((l) => l.startsWith("id: "));
      let data = null;
      try { data = dataLine ? JSON.parse(dataLine.slice(6)) : null; } catch { /* 注释块 */ }
      return { block: b, hasId: Boolean(idLine), data };
    });
  return { raw, blocks };
}

// ---------- 一、`live` 边界帧带 epoch ----------
const s1 = put(new FakeSession({ id: "11111111-1111-4111-8111-111111111111", epoch: "pidX-1700000000000" }));
const r1 = await readSse(s1.id, { since: 0, want: 3 });
const liveFrame = r1.blocks.find((b) => b.data?.type === "live");
check("live 边界帧存在且带 epoch", Boolean(liveFrame?.data?.epoch), JSON.stringify(liveFrame?.data ?? null));
check("live 边界帧带 since（= 请求游标）", liveFrame?.data?.since === 0);
check("live 边界帧不占 seq（无 id: 行、无 seq 字段）",
  Boolean(liveFrame) && !liveFrame.hasId && liveFrame.data?.seq === undefined);

// ---------- 二、边界之后补当前状态（长工具等待时客户端据此显示停止键） ----------
const statusFrame = r1.blocks.find((b) => b.data?.type === "status");
check("边界之后有 status 补帧", Boolean(statusFrame), JSON.stringify(r1.blocks.map((b) => b.data?.type)));
check("补帧状态与快照一致（status/thinking + isStreaming）",
  statusFrame?.data?.status === "thinking" && statusFrame?.data?.isStreaming === true,
  JSON.stringify(statusFrame?.data ?? null));
check("补帧标 replay:true 且不占 seq", statusFrame?.data?.replay === true && !statusFrame.hasId && statusFrame?.data?.seq === undefined);

const statusIdx = r1.blocks.findIndex((b) => b.data?.type === "status");
const liveIdx = r1.blocks.findIndex((b) => b.data?.type === "live");
check("status 补帧在 live 边界**之后**（网页在边界前一律丢弃）", liveIdx >= 0 && statusIdx > liveIdx, `live@${liveIdx} status@${statusIdx}`);

// ---------- 三、仍在跑的工具在边界之后补发 ----------
const s2 = put(new FakeSession({
  id: "22222222-2222-4222-8222-222222222222",
  tools: [{ type: "tool_start", id: "t1", name: "bash", args: { command: "sleep 300" }, replay: true, elapsedMs: 61_000 }],
}));
const r2 = await readSse(s2.id, { since: 0, want: 4 });
const toolIdx = r2.blocks.findIndex((b) => b.data?.type === "tool_start");
const liveIdx2 = r2.blocks.findIndex((b) => b.data?.type === "live");
check("在跑的工具有补发帧", Boolean(r2.blocks[toolIdx]?.data), JSON.stringify(r2.blocks.map((b) => b.data?.type)));
check("工具补发帧在 live 边界之后（安卓 boundarySeen 才收）", toolIdx > liveIdx2, `live@${liveIdx2} tool@${toolIdx}`);
check("工具补发帧带 replay + elapsedMs", r2.blocks[toolIdx]?.data?.replay === true && r2.blocks[toolIdx]?.data?.elapsedMs === 61_000);

// ---------- 四、游标比本进程 seq 大（模拟重启后的旧客户端）也要拿到补帧 ----------
const r3 = await readSse(s1.id, { since: 999_999, want: 3 });
check("since 远大于 seq 时仍收到 live + status 补帧",
  r3.blocks.some((b) => b.data?.type === "live") && r3.blocks.some((b) => b.data?.type === "status"),
  JSON.stringify(r3.blocks.map((b) => b.data?.type)));

// ---------- 五、真实会话对象：epoch 每对象不同（反假绿：两个对象必须不等） ----------
const a = new LiveSession({ id: "s-a", cwd: "/tmp" });
const b = new LiveSession({ id: "s-b", cwd: "/tmp" });
check("LiveSession 每对象有独立 epoch", Boolean(a.epoch) && a.epoch !== b.epoch, `${a.epoch} / ${b.epoch}`);
check("同一对象的 epoch 稳定（重连不该被判成换命名空间）", a.epoch === a.epoch);

// ---------- 六、空闲会话不该补成「在跑」（阴性对照） ----------
const s4 = put(new FakeSession({ id: "44444444-4444-4444-8444-444444444444", status: "idle", streaming: false }));
const r4 = await readSse(s4.id, { since: 0, want: 3 });
const idleStatus = r4.blocks.find((b) => b.data?.type === "status");
check("空闲会话的补帧是 idle（阴性对照）", idleStatus?.data?.status === "idle" && idleStatus?.data?.isStreaming === false, JSON.stringify(idleStatus?.data ?? null));

await hub.close?.();
console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL PASS");
process.exit(failures ? 1 : 0);
