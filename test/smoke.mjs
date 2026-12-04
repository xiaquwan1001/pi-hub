#!/usr/bin/env node
// 端到端冒烟：起 hub → 列会话 → 建会话 → 订阅 SSE → prompt → 收到文本增量与 settled → 关闭
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHubServer } from "../src/server.mjs";

const MODEL = process.env.PI_HUB_SMOKE_MODEL || "custom.ustc-pool/ustc-dsf";
const CWD = process.env.PI_HUB_SMOKE_CWD || path.join(os.tmpdir(), "pi-hub-smoke");
const PROMPT = process.env.PI_HUB_SMOKE_PROMPT || "只回复两个字：收到";

fs.mkdirSync(CWD, { recursive: true });

const hub = createHubServer();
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
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
};

const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

try {
  const health = await api("GET", "/v1/health");
  check("health", health.ok === true, `live=${health.liveSessions}`);

  const unauth = await fetch(base + "/v1/sessions");
  check("auth rejects missing token", unauth.status === 401, `status=${unauth.status}`);

  const list = await api("GET", "/v1/sessions");
  check("sessions listed from disk", Array.isArray(list.sessions), `count=${list.sessions.length}`);

  const created = await api("POST", "/v1/sessions", { cwd: CWD, model: MODEL });
  const id = created.session.id;
  check("session spawned", Boolean(id), `id=${id} pid=${created.session.pid} model=${created.session.model?.id ?? MODEL}`);

  /** @type {any[]} */
  const events = [];
  const controller = new AbortController();
  const sseRes = await fetch(`${base}/v1/sessions/${id}/events?since=0`, {
    headers: auth,
    signal: controller.signal,
  });
  check("SSE opened", sseRes.ok && sseRes.body, `status=${sseRes.status}`);

  const sseDone = (async () => {
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
          if (!dataLine) continue;
          const ev = JSON.parse(dataLine.slice(6));
          events.push(ev);
          if (ev.type === "settled") return;
        }
      }
    } catch (err) {
      if (err.name !== "AbortError") log("sse error", err.message);
    }
  })();

  // 等 ready 再发 prompt
  for (let i = 0; i < 100 && !events.some((e) => e.type === "ready"); i++) await new Promise((r) => setTimeout(r, 100));
  check("ready event", events.some((e) => e.type === "ready"));

  const prompt = await api("POST", `/v1/sessions/${id}/prompt`, { text: PROMPT });
  check("prompt accepted", prompt.disposition === "started" || prompt.disposition === "queued", `disposition=${prompt.disposition}`);

  const deadline = Date.now() + 120000;
  while (!events.some((e) => e.type === "settled") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  controller.abort();

  const dels = events.filter((e) => e.type === "text_delta");
  const final = events.filter((e) => e.type === "assistant_message");
  const text = dels.map((e) => e.delta).join("") || (final.at(-1)?.text ?? "");
  check("text deltas streamed", dels.length > 0, `deltas=${dels.length}`);
  check("agent settled", events.some((e) => e.type === "settled"));
  check("reply non-empty", Boolean(text), `reply=${JSON.stringify(text.slice(0, 40))}`);

  const state = await api("GET", `/v1/sessions/${id}/state`);
  check("state idle", state.state.status === "idle", `status=${state.state.status}`);

  const history = await api("GET", `/v1/sessions/${id}/history?limit=5`);
  check("history readable", (history.messages ?? []).length > 0, `source=${history.source} messages=${(history.messages ?? []).length}`);

  log(`event types: ${[...new Set(events.map((e) => e.type))].join(",")}`);
  log(`session id (kept for inspection): ${id}`);
  await api("DELETE", `/v1/sessions/${id}`); // 只停进程，保留会话文件
  log("session stopped");
} catch (err) {
  failures++;
  console.error("SMOKE ERROR", err);
} finally {
  await hub.close();
  console.log(failures === 0 ? "SMOKE: OK" : `SMOKE: ${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
}