#!/usr/bin/env node
/**
 * 扩展 UI 桥端到端：扩展命令里 `ctx.ui.confirm()` → hub `ui_request` 事件 →
 * 客户端 `POST /v1/sessions/:id/ui/:uiId` 回答 → pi 侧拿到 true → `ctx.ui.notify()` → hub `ui_notify`。
 *
 * 这是 P1 里风险最高的一项：如果 hub 仍然「一律回 cancelled」，pi 侧会拿到 false，
 * 本测试必须红（夹具把 pi 侧真实拿到的值写进 UI_PROBE_OUT 再断言）。
 *
 * 需要真 pi 二进制（会 spawn），不调用模型（扩展命令自己处理交互）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
// 隔离垫片必须先于 ../src/* import：本测试会 spawn 真 pi，不隔离会把空的
// `--...uibridge-*--` 项目目录写进用户真实会话库（本机实测残留 174 个）。
import "./_isolate.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(here, "fixtures", "ui-probe.ts");

const CWD = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-uibridge-"));
const OUT = path.join(CWD, "probe.jsonl");
fs.writeFileSync(OUT, "");

// 必须在 import server 之前设：piArgs() 在 spawn 时读这两个变量
process.env.PI_HUB_EXTENSIONS = FIXTURE;
process.env.UI_PROBE_OUT = OUT;
process.env.PI_HUB_HEARTBEAT_MS = "250"; // 只在测试里压缩心跳间隔

const { createHubServer } = await import("../src/server.mjs");

const hub = createHubServer();
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const api = async (method, p, body) => {
  const res = await fetch(base + p, {
    method,
    headers: { ...auth, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

/** 后台收 SSE 事件（共享数组 + 轮询），便于「先订阅再触发」。 */
function openStream(sessionId, since) {
  const state = { events: [], error: null };
  const ac = new AbortController();
  state.stop = () => ac.abort();
  (async () => {
    try {
      const res = await fetch(`${base}/v1/sessions/${sessionId}/events?since=${since}`, {
        headers: auth,
        signal: ac.signal,
      });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
          if (!dataLine) continue;
          try {
            state.events.push(JSON.parse(dataLine.slice(6)));
          } catch {
            // 注释帧/坏帧忽略
          }
        }
      }
    } catch (err) {
      if (err.name !== "AbortError") state.error = err;
    }
  })();
  return state;
}

async function waitFor(stream, predicate, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = stream.events.find(predicate);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
}

const readProbe = () =>
  fs
    .readFileSync(OUT, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));

async function waitProbe(kind, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rec = readProbe().find((r) => r.kind === kind);
    if (rec) return rec;
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
}

let stream = null;
let stream2 = null;
let stream3 = null;
let promptPromise2 = null;
try {
  const unknownLease = await api("POST", "/v1/sessions/00000000-0000-4000-8000-000000000000/lease");
  check(
    "非 live 会话 lease 不 spawn",
    unknownLease.status === 200 && unknownLease.body?.live === false && hub.registry.list().length === 0,
    `status=${unknownLease.status} live=${unknownLease.body?.live} liveCount=${hub.registry.list().length}`,
  );

  const created = await api("POST", "/v1/sessions", { cwd: CWD });
  check("session created", created.status === 201, `status=${created.status}`);
  const id = created.body.session.id;
  check("就绪快照带 ready=true", created.body.session.ready === true, `ready=${created.body.session.ready}`);

  // 先订阅，再触发命令（避免错过快速完成）
  stream = openStream(id, 0);
  // 不 await：扩展命令里的对话框会让 pi 推迟 prompt 响应，先让 SSE 拿到 ui_request
  const promptPromise = api("POST", `/v1/sessions/${id}/prompt`, { text: "/probe" });

  const uiRequest = await waitFor(stream, (ev) => ev.type === "ui_request");
  check("ui_request 到达客户端", Boolean(uiRequest), uiRequest ? `uiId=${uiRequest.uiId} method=${uiRequest.method}` : "超时");
  check(
    "ui_request 字段齐全",
    Boolean(uiRequest) && uiRequest.method === "confirm" && uiRequest.title === "pi-hub e2e" && uiRequest.message === "允许这次测试吗？",
    JSON.stringify({ title: uiRequest?.title, message: uiRequest?.message, uiId: uiRequest?.uiId }),
  );

  // 客户端回答 true —— 这一步以前是「hub 自动 cancelled」
  const answered = await api("POST", `/v1/sessions/${id}/ui/${uiRequest.uiId}`, { confirmed: true });
  check("answer accepted", answered.status === 200 && answered.body?.ok === true, `status=${answered.status}`);

  const conf = await waitProbe("confirm");
  check("pi 侧收到 confirmed=true（不是被自动 cancelled）", conf?.confirmed === true, JSON.stringify(conf));

  const notify = await waitFor(stream, (ev) => ev.type === "ui_notify" && (ev.message ?? "").includes("probe:"));
  check("ui_notify 转发（notifyType→level）", Boolean(notify), notify ? `message=${notify.message} level=${notify.level}` : "超时");

  const statusEv = await waitFor(stream, (ev) => ev.type === "ui_notify" && ev.method === "setStatus");
  check("setStatus 也转发（statusKey/statusText 透传）", Boolean(statusEv), statusEv ? `key=${statusEv.statusKey} text=${statusEv.statusText}` : "超时");

  const done = await waitProbe("cmd_end", 5000);
  check("扩展流程走完（没被挂住）", Boolean(done));

  const prompted = await promptPromise;
  check(
    "prompt 在对话框回答后才返回 handled",
    prompted.status === 200 && prompted.body?.disposition === "handled",
    `status=${prompted.status} disposition=${prompted.body?.disposition}`,
  );

  const again = await api("POST", `/v1/sessions/${id}/ui/${uiRequest.uiId}`, { confirmed: true });
  check("已回答的 id 再答回 409", again.status === 409 && again.body?.error?.code === "unknown_ui_request", `status=${again.status}`);

  // 心跳：data 帧（无 id 行）必须到达，客户端才能做静默判死
  const beat = await waitFor(stream, (ev) => ev.type === "heartbeat", 5000);
  check("heartbeat data 帧到达", Boolean(beat) && typeof beat.ts === "number", beat ? `ts=${beat.ts}` : "超时");

  // 重连补状态：把「正在跑的工具」直接注入 live session，重连时必须收到 replay 帧
  const live = hub.registry.get(id);
  live.activeTools.set("t-replay", { name: "bash", args: { command: "sleep 30" }, startedAt: Date.now() - 3000, preview: "partial output" });
  stream.stop();
  stream3 = openStream(id, 1); // since>0 = 重连
  const replayStart = await waitFor(stream3, (ev) => ev.type === "tool_start" && ev.id === "t-replay" && ev.replay === true);
  const replayProgress = await waitFor(stream3, (ev) => ev.type === "tool_progress" && ev.id === "t-replay" && ev.replay === true);
  check("重连补 tool_start（replay:true + elapsedMs）", Boolean(replayStart) && replayStart.elapsedMs >= 2000, replayStart ? `elapsedMs=${replayStart.elapsedMs}` : "超时");
  check("重连补 tool_progress（带部分输出）", Boolean(replayProgress) && replayProgress.preview === "partial output", replayProgress?.preview);
  live.activeTools.clear();
  stream3.stop();

  // 重连回放：ui_request 在环形缓冲里，从 since=0 重订阅仍能看到
  stream.stop();
  stream2 = openStream(id, 0);
  const replay = await waitFor(stream2, (ev) => ev.type === "ui_request");
  check("ui_request 可从环形缓冲回放", Boolean(replay), replay ? `seq=${replay.seq}` : "超时");

  // ---- 真定时器过期（不是「已回答再答」那种替代断言）----
  promptPromise2 = api("POST", `/v1/sessions/${id}/prompt`, { text: "/probe-timeout" });
  const ttlReq = await waitFor(stream2, (ev) => ev.type === "ui_request" && (ev.title ?? "").includes("timeout"));
  check("带 timeout 的 ui_request 到达且透出 timeout", Boolean(ttlReq) && ttlReq.timeout === 1000, ttlReq ? `timeout=${ttlReq.timeout}` : "超时");
  await new Promise((r) => setTimeout(r, 6800)); // timeout 1000ms + hub 缓冲 5s
  const expired = await api("POST", `/v1/sessions/${id}/ui/${ttlReq.uiId}`, { confirmed: true });
  check(
    "待答表真过期（超 timeout+5s 后回答 409）",
    expired.status === 409 && expired.body?.error?.code === "unknown_ui_request",
    `status=${expired.status} code=${expired.body?.error?.code}`,
  );
  const ttlDone = await waitProbe("timeout_confirm", 6000);
  check("pi 侧按自己的 timeout 兜底（拿到 false 而不是挂住）", ttlDone?.confirmed === false, JSON.stringify(ttlDone));
  await promptPromise2;

  // ---- editor 预填透传（P2 修复的回归）----
  promptPromise2 = api("POST", `/v1/sessions/${id}/prompt`, { text: "/probe-editor" });
  const editorReq = await waitFor(stream2, (ev) => ev.type === "ui_request" && ev.method === "editor");
  check(
    "editor 的 prefill 透传",
    Boolean(editorReq) && editorReq.prefill === "# 预填内容\n第二行",
    editorReq ? JSON.stringify(editorReq.prefill) : "超时",
  );
  await api("POST", `/v1/sessions/${id}/ui/${editorReq.uiId}`, { value: "# 改过的内容" });
  const editorDone = await waitProbe("editor", 6000);
  check("editor 回答 value 回传 pi", editorDone?.text === "# 改过的内容", JSON.stringify(editorDone));
  await promptPromise2;

  await api("DELETE", `/v1/sessions/${id}`);
} catch (err) {
  failures++;
  console.error("UI-BRIDGE ERROR", err);
} finally {
  stream?.stop();
  stream2?.stop();
  stream3?.stop();
  await hub.close();
  fs.rmSync(CWD, { recursive: true, force: true });
  console.log(failures === 0 ? "UI-BRIDGE: OK" : `UI-BRIDGE: ${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
}
