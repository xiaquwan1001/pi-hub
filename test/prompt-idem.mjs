#!/usr/bin/env node
/**
 * `POST /v1/sessions/:id/prompt` 短窗幂等键 `clientMessageId`（client-audit 04 E9）验收。
 *
 * 契约口径（`packages/protocol/endpoints.json` session-prompt.summary）：同
 * `(鉴权主体, sessionId, sha256(clientMessageId))` 在 10 min 内顺序/并发重复只投递一次，
 * 返回首次的同一响应（同 status/body，不重复投递/入队/记首条标题）；不同 id 各自生效；
 * 失败不缓存可重试；不带该字段行为与旧版一致。
 *
 * 两段（不 spawn 真 pi）：
 *   A. 纯逻辑：`createPromptIdempotency`（10 min TTL / 顺序 / 并发共享 / 不同 id / 不同 session /
 *      TTL 过期 / 失败不缓存 / 空白 key 直通 / digest 形态）；
 *   B. 端到端：隔离 hub + FakeSession（真 HTTP 路由）：同 id 重复只投递一次并回同一响应、
 *      不同 id 两次均生效（阴控）、无 id 保持旧行为、并发同 id 只投一次、
 *      失败可重试、不同会话同 id 互不命中、attach 202 分支同样幂等。
 *
 * `--selftest`（阴性控制）：把「服务端忽略 clientMessageId」的坏实现注入 src 副本再跑同一套，必须判红。
 */
import "./_isolate.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SELF), "..");
const SELFTEST = process.argv.includes("--selftest");

if (SELFTEST) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-prompt-idem-selftest-"));
  const copy = path.join(base, "src");
  fs.mkdirSync(copy, { recursive: true });
  let applied = false;
  for (const file of fs.readdirSync(path.join(REPO, "src"))) {
    if (!file.endsWith(".mjs")) continue;
    let text = fs.readFileSync(path.join(REPO, "src", file), "utf8");
    if (file === "server.mjs") {
      const anchor = "const outcome = await promptIdem.run(authIdempotencyKey(req, auth), sessionId, clientMessageId, sendOnce);";
      if (text.includes(anchor)) {
        text = text.replace(anchor, "const outcome = { dedupe: false, value: await sendOnce() };");
        applied = true;
      }
    }
    fs.writeFileSync(path.join(copy, file), text);
  }
  fs.cpSync(path.join(REPO, "src", "plugin-boundary"), path.join(copy, "plugin-boundary"), { recursive: true });
  try {
    fs.copyFileSync(path.join(REPO, "package.json"), path.join(base, "package.json"));
  } catch {}
  if (!applied) {
    console.log("FAIL selftest:server-ignore-clientMessageId（锚点不命中）");
    process.exit(1);
  }
  const res = spawnSync(process.execPath, [SELF], {
    env: { ...process.env, PI_HUB_PROMPT_IDEM_SRC: copy },
    encoding: "utf8",
  });
  const red = res.status !== 0;
  console.log(`${red ? "PASS" : "FAIL"} selftest:server-ignore-clientMessageId（坏实现必须判红） rc=${res.status}`);
  if (!red) console.log(`${res.stdout ?? ""}\n${res.stderr ?? ""}`.split("\n").slice(-8).join("\n"));
  try {
    fs.rmSync(base, { recursive: true, force: true });
  } catch {}
  process.exit(red ? 0 : 1);
}

delete process.env.PI_HUB_NO_AUTH;
process.env.PI_HUB_MAX_LIVE = "8";
process.env.PI_HUB_WEB = "off";

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const SRC_DIR = process.env.PI_HUB_PROMPT_IDEM_SRC ? path.resolve(process.env.PI_HUB_PROMPT_IDEM_SRC) : path.join(REPO, "src");
const { createPromptIdempotency, promptMessageDigest, PROMPT_IDEMPOTENCY_TTL_MS } = await import(
  pathToFileURL(path.join(SRC_DIR, "prompt-idem.mjs")).href
);

// ============================================================
// A) 纯逻辑
// ============================================================
{
  check("TTL 常量是 10 min（同 handoff 幂等口径）", PROMPT_IDEMPOTENCY_TTL_MS === 10 * 60 * 1000, String(PROMPT_IDEMPOTENCY_TTL_MS));
  check("clientMessageId 归一为 sha256 十六进制（不落原文）", /^[0-9a-f]{64}$/.test(promptMessageDigest("msg-1")) && promptMessageDigest("msg-1") === promptMessageDigest("msg-1") && promptMessageDigest("msg-1") !== promptMessageDigest("msg-2"));

  {
    let calls = 0;
    const idem = createPromptIdempotency();
    const send = async () => ({ status: 200, body: { n: ++calls } });
    const first = await idem.run("primary", "sess-1", "m-seq", send);
    const second = await idem.run("primary", "sess-1", "m-seq", send);
    check(
      "同 auth+session+id 顺序重复：只投递一次，返回同一响应（dedupe=true）",
      calls === 1 && first.dedupe === false && second.dedupe === true && second.value.body.n === first.value.body.n,
      JSON.stringify({ calls, first, second }),
    );
  }
  {
    let calls = 0;
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const idem = createPromptIdempotency();
    const send = async () => {
      calls += 1;
      await gate;
      return { status: 200, body: { n: calls } };
    };
    const p = Promise.all(Array.from({ length: 5 }, () => idem.run("primary", "sess-1", "m-conc", send)));
    release();
    const results = await p;
    check("同 id 并发 5 次：只投递一次，5 个结果同一响应", calls === 1 && new Set(results.map((r) => r.value.body.n)).size === 1 && results.filter((r) => !r.dedupe).length === 1, JSON.stringify({ calls, dedupe: results.map((r) => r.dedupe) }));
  }
  {
    let calls = 0;
    const idem = createPromptIdempotency();
    const send = async () => ({ status: 200, body: { n: ++calls } });
    const a = await idem.run("primary", "sess-1", "m-a", send);
    const b = await idem.run("primary", "sess-1", "m-b", send);
    check("不同 clientMessageId 各自生效（阴控不误合并）", calls === 2 && a.value.body.n !== b.value.body.n, String(calls));
  }
  {
    let calls = 0;
    const idem = createPromptIdempotency();
    const send = async () => ({ status: 200, body: { n: ++calls } });
    await idem.run("primary", "sess-1", "m-shared", send);
    await idem.run("primary", "sess-2", "m-shared", send);
    await idem.run("device:d2", "sess-1", "m-shared", send);
    check("不同 sessionId / 不同 auth 同 id 互不命中", calls === 3, String(calls));
  }
  {
    let now = 1_000_000;
    let calls = 0;
    const idem = createPromptIdempotency({ ttlMs: 10 * 60 * 1000, now: () => now });
    const send = async () => ({ status: 200, body: { n: ++calls } });
    await idem.run("primary", "sess-1", "m-ttl", send);
    now += 10 * 60 * 1000 - 1;
    const hit = await idem.run("primary", "sess-1", "m-ttl", send);
    now += 1;
    const expired = await idem.run("primary", "sess-1", "m-ttl", send);
    check("TTL 内命中，10 min 到期后重新投递", calls === 2 && hit.dedupe === true && expired.dedupe === false, JSON.stringify({ calls, hit, expired }));
  }
  {
    let calls = 0;
    const idem = createPromptIdempotency();
    const send = async () => {
      calls += 1;
      if (calls === 1) throw new Error("boom");
      return { status: 200, body: { n: calls } };
    };
    let threw = false;
    try {
      await idem.run("primary", "sess-1", "m-fail", send);
    } catch (err) {
      threw = err.message === "boom";
    }
    const retry = await idem.run("primary", "sess-1", "m-fail", send);
    const cached = await idem.run("primary", "sess-1", "m-fail", send);
    check("失败不缓存，同 id 重试成功并缓存", threw && calls === 2 && retry.dedupe === false && cached.dedupe === true, JSON.stringify({ threw, calls, retry, cached }));
  }
  {
    let calls = 0;
    const idem = createPromptIdempotency();
    const send = async () => ({ status: 200, body: { n: ++calls } });
    const a = await idem.run("primary", "sess-1", "", send);
    const b = await idem.run("primary", "sess-1", "   ", send);
    const c = await idem.run("primary", "sess-1", undefined, send);
    check("无/空白 clientMessageId 不去重（旧行为不变）", calls === 3 && !a.dedupe && !b.dedupe && !c.dedupe, String(calls));
  }
}

// ============================================================
// B) 端到端
// ============================================================
const CWD = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-prompt-idem-cwd-"));
const { createHubServer } = await import(pathToFileURL(path.join(SRC_DIR, "server.mjs")).href);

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
    this.owner = null;
    this.prompts = [];
    this.failNext = false;
    this.state = { status: "idle", isStreaming: false, isCompacting: false, model: null, sessionFile: null };
  }
  async start() {}
  async stop() {
    this.closed = true;
    this.onClose?.();
  }
  touch() {
    this.lastActivity = Date.now();
  }
  subscribe() {
    return () => {};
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
      startedAt: new Date().toISOString(),
      lastActivity: new Date(this.lastActivity).toISOString(),
    };
  }
  async command(name, payload = {}) {
    if (name !== "prompt") return {};
    this.prompts.push(payload);
    if (this.failNext) {
      this.failNext = false;
      throw new Error("injected prompt failure");
    }
    return { disposition: "started" };
  }
}

const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }), livenessScanMs: 0 });
let createdCount = 0;
hub.registry.createSession = (opts) => {
  createdCount += 1;
  return new FakeSession({ id: opts.id, cwd: opts.cwd, name: opts.name });
};
const stripDedupe = (body) => { const { dedupe, ...rest } = body ?? {}; return JSON.stringify(rest); };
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
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

try {
  const created = await api("POST", "/v1/sessions", { cwd: CWD });
  check("建会话成功（201）", created.status === 201 && Boolean(created.body?.session?.id), `status=${created.status}`);
  const sessionId = created.body.session.id;
  const session = hub.registry.get(sessionId);
  check("FakeSession 已登记", Boolean(session), String(sessionId));

  const p1 = await api("POST", `/v1/sessions/${sessionId}/prompt`, { text: "第一条", clientMessageId: "msg-1" });
  const p1b = await api("POST", `/v1/sessions/${sessionId}/prompt`, { text: "第一条", clientMessageId: "msg-1" });
  check(
    "同 clientMessageId 重复：只投递一次，同 status 同业务字段（首次 dedupe:false / 命中 dedupe:true）",
    p1.status === 200 && p1.body?.disposition === "started" && p1.body?.dedupe === false &&
      p1b.status === 200 && p1b.body?.dedupe === true && stripDedupe(p1b.body) === stripDedupe(p1.body) &&
      session.prompts.length === 1,
    JSON.stringify({ p1: p1.body, p1b: p1b.body, prompts: session.prompts.length }),
  );

  const p2 = await api("POST", `/v1/sessions/${sessionId}/prompt`, { text: "第二条", clientMessageId: "msg-2" });
  check(
    "阴控：不同 clientMessageId 两次均生效（投递 2 次）",
    p2.status === 200 && p2.body?.dedupe === false && session.prompts.length === 2 && session.prompts[1].message === "第二条",
    JSON.stringify({ status: p2.status, prompts: session.prompts.length }),
  );

  const p3 = await api("POST", `/v1/sessions/${sessionId}/prompt`, { text: "无幂等键" });
  const p4 = await api("POST", `/v1/sessions/${sessionId}/prompt`, { text: "无幂等键" });
  check(
    "不带 clientMessageId：保持旧行为（每次各投递一次，dedupe:false）",
    p3.status === 200 && p4.status === 200 && p3.body?.dedupe === false && p4.body?.dedupe === false && session.prompts.length === 4,
    String(session.prompts.length),
  );

  const conc = await Promise.all(
    Array.from({ length: 5 }, () => api("POST", `/v1/sessions/${sessionId}/prompt`, { text: "并发", clientMessageId: "msg-conc" })),
  );
  check(
    "同 clientMessageId 并发 5 次：只投递一次，全部 200；恰一个 dedupe:false 其余 dedupe:true 且业务字段一致",
    conc.every((r) => r.status === 200) &&
      conc.filter((r) => r.body?.dedupe === false).length === 1 &&
      conc.filter((r) => r.body?.dedupe === true).length === 4 &&
      new Set(conc.map((r) => stripDedupe(r.body))).size === 1 &&
      session.prompts.length === 5,
    JSON.stringify({ prompts: session.prompts.length, statuses: conc.map((r) => r.status), dedupe: conc.map((r) => r.body?.dedupe) }),
  );

  session.failNext = true;
  const failRes = await api("POST", `/v1/sessions/${sessionId}/prompt`, { text: "失败重试", clientMessageId: "msg-fail" });
  const retryRes = await api("POST", `/v1/sessions/${sessionId}/prompt`, { text: "失败重试", clientMessageId: "msg-fail" });
  const cachedRes = await api("POST", `/v1/sessions/${sessionId}/prompt`, { text: "失败重试", clientMessageId: "msg-fail" });
  check(
    "失败不缓存：首次 409，同 id 重试 200 dedupe:false 并缓存，再重放 200 dedupe:true 不再投递",
    failRes.status === 409 && failRes.body?.error?.code === "prompt_rejected" && retryRes.status === 200 && retryRes.body?.dedupe === false &&
      cachedRes.status === 200 && cachedRes.body?.dedupe === true && stripDedupe(cachedRes.body) === stripDedupe(retryRes.body) && session.prompts.length === 7,
    JSON.stringify({ fail: failRes.status, retry: retryRes.status, prompts: session.prompts.length }),
  );

  // 不同会话同 clientMessageId 互不命中
  const created2 = await api("POST", "/v1/sessions", { cwd: CWD });
  const sessionId2 = created2.body.session.id;
  const session2 = hub.registry.get(sessionId2);
  const other = await api("POST", `/v1/sessions/${sessionId2}/prompt`, { text: "另一会话", clientMessageId: "msg-1" });
  check(
    "不同会话同 clientMessageId 互不命中（各自投递）",
    other.status === 200 && session2.prompts.length === 1 && session.prompts.length === 7,
    JSON.stringify({ other: other.status, s2: session2.prompts.length }),
  );

  // attach 分支：202 也走幂等
  const attached = await hub.registry.open({ id: "attached-1", cwd: CWD });
  attached.mode = "attached";
  attached.owner = { pid: 4242 };
  const a1 = await api("POST", "/v1/sessions/attached-1/prompt", { text: "转桌面", clientMessageId: "msg-att-1" });
  const a2 = await api("POST", "/v1/sessions/attached-1/prompt", { text: "转桌面", clientMessageId: "msg-att-1" });
  check(
    "attach 模式 202 分支同样幂等（同 status 202，首次 dedupe:false / 命中 dedupe:true，只投递一次）",
    a1.status === 202 && a1.body?.disposition === "attached" && a1.body?.forwarded === true && a1.body?.dedupe === false &&
      a2.status === 202 && a2.body?.dedupe === true && stripDedupe(a2.body) === stripDedupe(a1.body) && attached.prompts.length === 1,
    JSON.stringify({ a1: a1.body, a2: a2.body, prompts: attached.prompts.length }),
  );

  // A1：create 成功 prompt 失败重试 —— 重试 create 命中同一会话（200 dedupe:true，不新建），prompt 用同一
  // clientMessageId 重试成功；两目录同 clientRequestId/同 clientMessageId 各自独立投递。
  {
    const beforeCreate = createdCount;
    const c = await api("POST", "/v1/sessions", { cwd: CWD, clientRequestId: "cid-create-prompt-fail" });
    const sid = c.body?.session?.id;
    const s = hub.registry.get(sid);
    s.failNext = true;
    const failedPrompt = await api("POST", `/v1/sessions/${sid}/prompt`, { text: "kickoff", clientMessageId: "cmid-coupled" });
    const replayCreate = await api("POST", "/v1/sessions", { cwd: CWD, clientRequestId: "cid-create-prompt-fail" });
    const retryPrompt = await api("POST", `/v1/sessions/${sid}/prompt`, { text: "kickoff", clientMessageId: "cmid-coupled" });
    const replayPrompt = await api("POST", `/v1/sessions/${sid}/prompt`, { text: "kickoff", clientMessageId: "cmid-coupled" });
    check(
      "A1 create 成功 / prompt 失败重试：create 201 dedupe:false；prompt 409 不缓存；重试 create ⇒ 200 dedupe:true 同会话不新建；同 clientMessageId 重试 prompt ⇒ 200 dedupe:false 再重放 dedupe:true",
      c.status === 201 && c.body?.dedupe === false &&
        failedPrompt.status === 409 && failedPrompt.body?.error?.code === "prompt_rejected" &&
        replayCreate.status === 200 && replayCreate.body?.dedupe === true && replayCreate.body?.session?.id === sid && createdCount === beforeCreate + 1 &&
        retryPrompt.status === 200 && retryPrompt.body?.dedupe === false &&
        replayPrompt.status === 200 && replayPrompt.body?.dedupe === true && stripDedupe(replayPrompt.body) === stripDedupe(retryPrompt.body) &&
        s.prompts.length === 2,
      JSON.stringify({ create: c.status, failed: failedPrompt.status, replayCreate: [replayCreate.status, replayCreate.body?.dedupe], retry: [retryPrompt.status, retryPrompt.body?.dedupe], replay: replayPrompt.status, created: createdCount - beforeCreate, prompts: s.prompts.length }),
    );
  }
  {
    const dirA = fs.mkdtempSync(path.join(CWD, "dir-a-"));
    const dirB = fs.mkdtempSync(path.join(CWD, "dir-b-"));
    const ca = await api("POST", "/v1/sessions", { cwd: dirA, clientRequestId: "cid-two-dirs" });
    const cb = await api("POST", "/v1/sessions", { cwd: dirB, clientRequestId: "cid-two-dirs" });
    const ida = ca.body?.session?.id;
    const idb = cb.body?.session?.id;
    const pa1 = await api("POST", `/v1/sessions/${ida}/prompt`, { text: "同操作键", clientMessageId: "cmid-two-dirs" });
    const pb1 = await api("POST", `/v1/sessions/${idb}/prompt`, { text: "同操作键", clientMessageId: "cmid-two-dirs" });
    const pa2 = await api("POST", `/v1/sessions/${ida}/prompt`, { text: "同操作键", clientMessageId: "cmid-two-dirs" });
    check(
      "A1 两目录：同 clientRequestId 建出两个独立会话；同 clientMessageId 投递各自生效（首次各 dedupe:false）并按 sessionId 分别重放",
      ca.status === 201 && cb.status === 201 && ca.body?.dedupe === false && cb.body?.dedupe === false && ida && idb && ida !== idb &&
        pa1.status === 200 && pa1.body?.dedupe === false && pb1.status === 200 && pb1.body?.dedupe === false &&
        pa2.status === 200 && pa2.body?.dedupe === true &&
        hub.registry.get(ida).prompts.length === 1 && hub.registry.get(idb).prompts.length === 1,
      JSON.stringify({ ca: ca.status, cb: cb.status, ids: [ida, idb], pa1: pa1.body?.dedupe, pb1: pb1.body?.dedupe, pa2: pa2.body?.dedupe }),
    );
  }
} finally {
  await hub.close?.().catch(() => {});
  try {
    fs.rmSync(CWD, { recursive: true, force: true });
  } catch {}
}

if (failures) {
  console.log(`\nPROMPT-IDEM: FAIL (${failures})`);
  process.exit(1);
}
console.log("\nPROMPT-IDEM: PASS");
process.exit(0);
