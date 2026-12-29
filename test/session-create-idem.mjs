#!/usr/bin/env node
/**
 * `POST /v1/sessions` 幂等键（`clientRequestId`）验收（dup-session-send-r1）。
 *
 * 背景（2026-12-19 07:34 事故）：网页连按 Enter 时，两个 `POST /v1/sessions` 在首个响应返回前
 * 同时发出（间隔 442 ms），各 spawn 出一个同名会话。修复 = 客户端带 `clientRequestId` +
 * 服务端同 `(auth, clientRequestId)` 短窗口幂等（`src/session-create-idem.mjs`）。
 *
 * 两段（都不 spawn 真 pi）：
 *   A. 纯逻辑：`createSessionCreateIdempotency`（TTL / 并发共享 / 失败重试 / 不同 key / auth 归一）；
 *   B. 端到端：隔离 hub（`_isolate.mjs`）+ 假会话工厂（`registry.createSession`），真 HTTP 路由：
 *      同 key 顺序/并发只建一次、返回同一 session id、只广播一次 `session_added`；
 *      不同 key 各自创建；无 key 保持旧行为；失败后可重试；resume（body.id）语义不变。
 *
 * `--selftest`（阴性控制）：把坏实现注入 `src/` 副本再跑同一套，必须判红：
 *   1) drop-dedupe       —— 幂等器永远直接 create（表/在飞都失效）；
 *   2) new-id-per-call   —— 幂等键每次加随机后缀（同 key 每次建新 id）；
 *   3) server-ignore-key —— 服务端路由忽略 `clientRequestId` 直接 create。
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
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-idem-selftest-"));
  const copySrc = (name, mutate) => {
    const copy = path.join(base, name);
    fs.mkdirSync(copy, { recursive: true });
    for (const file of fs.readdirSync(path.join(REPO, "src"))) {
      if (!file.endsWith(".mjs")) continue;
      let text = fs.readFileSync(path.join(REPO, "src", file), "utf8");
      const next = mutate(file, text);
      if (next !== text) text = next;
      fs.writeFileSync(path.join(copy, file), text);
    }
    fs.cpSync(path.join(REPO, "src", "plugin-boundary"), path.join(copy, "plugin-boundary"), { recursive: true });
    // server.mjs 可能读到 ../package.json（版本回显）；带一份免 ENOENT。
    try {
      fs.copyFileSync(path.join(REPO, "package.json"), path.join(copy, "package.json"));
    } catch {
      /* 读不到就按缺省兜底，不影响判据 */
    }
    return copy;
  };
  const runBad = (name, mutate) => {
    const copy = copySrc(name, mutate);
    const res = spawnSync(process.execPath, [SELF], {
      env: { ...process.env, PI_HUB_IDEM_SRC: copy },
      encoding: "utf8",
    });
    const red = res.status !== 0;
    console.log(`${red ? "PASS" : "FAIL"} selftest:${name}（坏实现必须判红） rc=${res.status}`);
    if (!red) console.log(`${res.stdout ?? ""}\n${res.stderr ?? ""}`.split("\n").slice(-8).join("\n"));
    try {
      fs.rmSync(copy, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    return red ? 0 : 1;
  };
  let bad = 0;
  bad += runBad("drop-dedupe", (file, text) => {
    if (file !== "session-create-idem.mjs") return text;
    return text.replace(
      "      const hit = entries.get(key);",
      "      if (raw) return { dedupe: false, value: await create() };\n      const hit = entries.get(key);",
    );
  });
  bad += runBad("new-id-per-call", (file, text) => {
    if (file !== "session-create-idem.mjs") return text;
    return text.replace(
      "      const key = `${authKey}\\u0000${raw}`;",
      "      const key = `${authKey}\\u0000${raw}\\u0000${Math.random()}`;",
    );
  });
  bad += runBad("server-ignore-key", (file, text) => {
    if (file !== "server.mjs") return text;
    return text.replace(
      "        const outcome = await sessionCreateIdem.run(authIdempotencyKey(req, auth), clientRequestId, createOnce, cwd);",
      "        const outcome = { dedupe: false, value: await createOnce() };",
    );
  });
  try {
    fs.rmSync(base, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  process.exit(bad ? 1 : 0);
}

delete process.env.PI_HUB_NO_AUTH;
process.env.PI_HUB_MAX_LIVE = "64";
process.env.PI_HUB_WEB = "off";

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const SRC_DIR = process.env.PI_HUB_IDEM_SRC ? path.resolve(process.env.PI_HUB_IDEM_SRC) : path.join(REPO, "src");
const { createSessionCreateIdempotency, authIdempotencyKey, SESSION_CREATE_IDEMPOTENCY_TTL_MS } = await import(
  pathToFileURL(path.join(SRC_DIR, "session-create-idem.mjs")).href
);

// ============================================================
// A) 纯逻辑：幂等器
// ============================================================
{
  check("TTL 常量是 60 s（短窗口）", SESSION_CREATE_IDEMPOTENCY_TTL_MS === 60_000, String(SESSION_CREATE_IDEMPOTENCY_TTL_MS));

  // 1) 顺序重复同 key：只创建一次，第二次命中缓存
  {
    let calls = 0;
    const idem = createSessionCreateIdempotency();
    const create = async () => ({ id: `s-${++calls}` });
    const first = await idem.run("primary", "key-seq", create);
    const second = await idem.run("primary", "key-seq", create);
    check(
      "同 auth+key 顺序重复：只 create 一次，返回同一结果（dedupe=true）",
      calls === 1 && first.dedupe === false && second.dedupe === true && second.value.id === first.value.id && first.value.id === "s-1",
      JSON.stringify({ calls, first, second }),
    );
  }

  // 2) 并发同 key：共享同一个 in-flight Promise
  {
    let calls = 0;
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const idem = createSessionCreateIdempotency();
    const create = async () => {
      calls += 1;
      await gate;
      return { id: `s-conc-${calls}` };
    };
    const p = Promise.all(Array.from({ length: 5 }, () => idem.run("primary", "key-conc", create)));
    // 让首调用先占住 in-flight 槽（同步置位，不用等真实计时）
    release();
    const results = await p;
    const ids = new Set(results.map((r) => r.value.id));
    check(
      "同 auth+key 并发 5 次：只 create 一次，5 个结果同一 id",
      calls === 1 && ids.size === 1 && results.every((r) => r.value.id === "s-conc-1"),
      JSON.stringify({ calls, ids: [...ids] }),
    );
    // 并发里只有一个「首建」（dedupe=false），其余都是命中
    check("并发同 key：恰一个 dedupe=false，其余 dedupe=true", results.filter((r) => !r.dedupe).length === 1, JSON.stringify(results.map((r) => r.dedupe)));
  }

  // 3) 不同 key 各自创建（不误合并用户主动快速新建）
  {
    let calls = 0;
    const idem = createSessionCreateIdempotency();
    const create = async () => ({ id: `s-${++calls}` });
    const a = await idem.run("primary", "key-a", create);
    const b = await idem.run("primary", "key-b", create);
    check("不同 key 各自创建（不合并）", calls === 2 && a.value.id !== b.value.id, JSON.stringify({ calls, a: a.value, b: b.value }));
  }

  // 4) 不同 auth 同 key：互不命中
  {
    let calls = 0;
    const idem = createSessionCreateIdempotency();
    const create = async () => ({ id: `s-${++calls}` });
    const a = await idem.run("primary", "key-shared", create);
    const b = await idem.run("device:dev-1", "key-shared", create);
    check("不同 auth 同 key 各自创建", calls === 2 && a.value.id !== b.value.id, JSON.stringify({ calls, a: a.value, b: b.value }));
  }

  // 5) 不带 key：永远直通（旧行为不变）
  {
    let calls = 0;
    const idem = createSessionCreateIdempotency();
    const create = async () => ({ id: `s-${++calls}` });
    const a = await idem.run("primary", "", create);
    const b = await idem.run("primary", "   ", create);
    const c = await idem.run("primary", undefined, create);
    check("无/空白 key 不去重（旧行为不变）", calls === 3 && a.dedupe === false && b.dedupe === false && c.dedupe === false, String(calls));
  }

  // 6) TTL 过期后重新创建
  {
    let now = 1_000_000;
    let calls = 0;
    const idem = createSessionCreateIdempotency({ ttlMs: 1000, now: () => now });
    const create = async () => ({ id: `s-${++calls}` });
    const a = await idem.run("primary", "key-ttl", create);
    now += 999;
    const b = await idem.run("primary", "key-ttl", create);
    now += 1;
    const c = await idem.run("primary", "key-ttl", create);
    check(
      "TTL 内命中（999ms），过期（1000ms）后重新创建",
      calls === 2 && a.value.id === "s-1" && b.value.id === "s-1" && b.dedupe === true && c.dedupe === false && c.value.id === "s-2",
      JSON.stringify({ calls, a, b, c }),
    );
  }

  // 6b) A1：60 s 边界（59_999ms 命中 / 60_000ms 新键）与 canonical cwd 作用域隔离
  {
    let now = 5_000_000;
    let calls = 0;
    const idem = createSessionCreateIdempotency({ now: () => now });
    const create = async () => ({ id: `s-${++calls}` });
    const a = await idem.run("primary", "op-60s", create, "/tmp/proj-a");
    now += SESSION_CREATE_IDEMPOTENCY_TTL_MS - 1;
    const edge = await idem.run("primary", "op-60s", create, "/tmp/proj-a");
    now += 1;
    const expired = await idem.run("primary", "op-60s", create, "/tmp/proj-a");
    const otherDir = await idem.run("primary", "op-60s", create, "/tmp/proj-b");
    check(
      "A1 跨 60s：59_999ms 命中（dedupe=true），60_000ms 重新创建；不同 canonical cwd 作用域独立",
      calls === 3 &&
        a.dedupe === false && a.value.id === "s-1" &&
        edge.dedupe === true && edge.value.id === "s-1" &&
        expired.dedupe === false && expired.value.id === "s-2" &&
        otherDir.dedupe === false && otherDir.value.id === "s-3",
      JSON.stringify({ calls, a, edge, expired, otherDir }),
    );
  }

  // 7) 失败不缓存，重试可成功
  {
    let calls = 0;
    const idem = createSessionCreateIdempotency();
    const create = async () => {
      calls += 1;
      if (calls === 1) throw new Error("boom");
      return { id: `s-${calls}` };
    };
    let threw = false;
    try {
      await idem.run("primary", "key-fail", create);
    } catch (err) {
      threw = err.message === "boom";
    }
    const retry = await idem.run("primary", "key-fail", create);
    const cached = await idem.run("primary", "key-fail", create);
    check(
      "失败不缓存：首调抛错，同 key 重试成功并缓存",
      threw && calls === 2 && retry.dedupe === false && retry.value.id === "s-2" && cached.dedupe === true && cached.value.id === "s-2",
      JSON.stringify({ threw, calls, retry, cached }),
    );
  }

  // 8) 失败时并发等待者一起收到同一错误，不留下毒缓存
  {
    let calls = 0;
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const idem = createSessionCreateIdempotency();
    const create = async () => {
      calls += 1;
      await gate;
      if (calls === 1) throw new Error("first fail");
      return { id: `s-${calls}` };
    };
    const p1 = idem.run("primary", "key-conc-fail", create);
    const p2 = idem.run("primary", "key-conc-fail", create);
    release();
    const settled = await Promise.allSettled([p1, p2]);
    const bothRejected = settled.every((r) => r.status === "rejected" && r.reason.message === "first fail");
    const retry = await idem.run("primary", "key-conc-fail", create);
    check(
      "并发失败：等待者共享同一失败、finally 清 in-flight 后重试可成功",
      bothRejected && calls === 2 && retry.dedupe === false && retry.value.id === "s-2",
      JSON.stringify({ calls, statuses: settled.map((r) => r.status), retry }),
    );
  }

  // 9) authIdempotencyKey：不同鉴权主体归一
  {
    const req = (cookie) => ({ headers: cookie ? { cookie } : {} });
    const primary = authIdempotencyKey(req(), { primary: true, device: null });
    const proxyA = authIdempotencyKey(req(), { primary: true, via: "proxy", user: "alice" });
    const proxyB = authIdempotencyKey(req(), { primary: true, via: "proxy", user: "bob" });
    const deviceA = authIdempotencyKey(req(), { primary: false, device: { id: "dev-a" } });
    const deviceB = authIdempotencyKey(req(), { primary: false, device: { id: "dev-b" } });
    const session = authIdempotencyKey(req(), { primary: false, via: "session", sessionId: "sess-1" });
    const cookieA1 = authIdempotencyKey(req("a=1"), { primary: false, via: "cookie" });
    const cookieA2 = authIdempotencyKey(req("a=1"), { primary: false, via: "cookie" });
    const cookieB = authIdempotencyKey(req("a=2"), { primary: false, via: "cookie" });
    const disabled = authIdempotencyKey(req(), { via: "disabled" });
    check(
      "authIdempotencyKey：primary/proxy/device/session/cookie 各自可区分，同 cookie 稳定",
      primary === "primary" &&
        proxyA !== proxyB &&
        deviceA !== deviceB &&
        session === "session:sess-1" &&
        cookieA1 === cookieA2 &&
        cookieA1 !== cookieB &&
        disabled === "via:disabled",
      JSON.stringify({ primary, proxyA, proxyB, deviceA, deviceB, session, cookieA1, cookieB, disabled }),
    );
  }
}

// ============================================================
// B) 端到端：隔离 hub + FakeSession（真 HTTP 路由，不 spawn pi）
// ============================================================
const CWD = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-idem-cwd-"));
const { createHubServer } = await import(pathToFileURL(path.join(SRC_DIR, "server.mjs")).href);

/** 假会话：只实现 registry/路由用到的面（不 spawn pi）。 */
class FakeSession {
  constructor({ id, cwd, name = null, boot = false }) {
    this.id = id;
    this.cwd = cwd;
    this.name = name;
    this.boot = boot === true;
    this.mode = "spawn";
    this.ready = true;
    this.closed = false;
    this.lastActivity = Date.now();
    this.firstUserText = null;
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
      boot: this.boot,
      startedAt: new Date().toISOString(),
      lastActivity: new Date().toISOString(),
    };
  }
}

let createdIds = [];
let failOnceCwd = null;
let idemNow = Date.now();
const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }), now: () => idemNow, livenessScanMs: 0 });
hub.registry.createSession = (opts) => {
  if (failOnceCwd && opts.cwd === failOnceCwd) {
    failOnceCwd = null;
    throw new Error("injected create failure");
  }
  createdIds.push(opts.id);
  return new FakeSession(opts);
};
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

/** 全局 SSE 收集器：连上 `/v1/events` 并持续收帧（用于数 `session_added`）。 */
async function openGlobalSse() {
  const ac = new AbortController();
  const res = await fetch(`${base}/v1/events`, { headers: auth, signal: ac.signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const frames = [];
  let buf = "";
  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const line = block.split("\n").find((l) => l.startsWith("data: "));
          if (!line) continue;
          try {
            frames.push(JSON.parse(line.slice(6)));
          } catch {
            /* 非 JSON 帧忽略 */
          }
        }
      }
    } catch {
      /* abort 正常退出 */
    }
  })();
  const waitFor = async (predicate, timeoutMs = 3000) => {
    const started = Date.now();
    for (;;) {
      if (predicate(frames)) return true;
      if (Date.now() - started > timeoutMs) return false;
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  return {
    frames,
    waitFor,
    close: async () => {
      ac.abort();
      await pump.catch(() => {});
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  // 1) 同 key 顺序重复：返回同一 session，只 spawn 一次
  const first = await api("POST", "/v1/sessions", { cwd: CWD, clientRequestId: "client-seq-1" });
  const id1 = first.body?.session?.id;
  const createdAfterFirst = createdIds.length;
  const second = await api("POST", "/v1/sessions", { cwd: CWD, clientRequestId: "client-seq-1" });
  const stripDedupe = (body) => { const { dedupe, ...rest } = body ?? {}; return JSON.stringify(rest); };
  check("同 key 首次 POST ⇒ 201 + dedupe:false + session id", first.status === 201 && first.body?.dedupe === false && typeof id1 === "string" && createdAfterFirst === 1, `${first.status} ${JSON.stringify(first.body)?.slice(0, 160)}`);
  check(
    "同 key 重复 POST ⇒ 200 + dedupe:true + 同一 session id、不再 spawn、除 dedupe 外 body 同首次",
    second.status === 200 && second.body?.dedupe === true && second.body?.session?.id === id1 && createdIds.length === 1 &&
      stripDedupe(second.body) === stripDedupe(first.body),
    JSON.stringify({ status: second.status, body: second.body?.dedupe, id: second.body?.session?.id, created: createdIds.length }),
  );
  check("resume/无 key 响应也显式 dedupe:false（只增字段兼容）", first.body?.dedupe === false && second.body?.dedupe === true);
  check("同 key 重复 POST 回显 boot 一致（false）", second.body?.boot === false, JSON.stringify(second.body?.boot));

  // 2) 同 key 并发：6 个同时到，只 spawn 一次、全部同一 id
  {
    const before = createdIds.length;
    const results = await Promise.all(
      Array.from({ length: 6 }, () => api("POST", "/v1/sessions", { cwd: CWD, clientRequestId: "client-conc-1" })),
    );
    const ids = new Set(results.map((r) => r.body?.session?.id));
    check(
      "同 key 并发 6 个 POST：只 spawn 一次、恰一个 201+dedupe:false 其余 200+dedupe:true、全部同一 session id",
      results.filter((r) => r.status === 201 && r.body?.dedupe === false).length === 1 &&
        results.filter((r) => r.status === 200 && r.body?.dedupe === true).length === 5 &&
        createdIds.length === before + 1 && ids.size === 1 && !ids.has(id1),
      JSON.stringify({ statuses: results.map((r) => r.status), dedupe: results.map((r) => r.body?.dedupe), created: createdIds.length - before, ids: [...ids] }),
    );
  }

  // 3) 不同 key 各自创建（用户主动快速建两个会话不误合并）
  {
    const before = createdIds.length;
    const a = await api("POST", "/v1/sessions", { cwd: CWD, clientRequestId: "client-diff-a" });
    const b = await api("POST", "/v1/sessions", { cwd: CWD, clientRequestId: "client-diff-b" });
    check(
      "不同 key 同一 cwd：各自创建（新 id + 2 次 spawn）",
      a.status === 201 && b.status === 201 && createdIds.length === before + 2 && a.body?.session?.id !== b.body?.session?.id,
      JSON.stringify({ created: createdIds.length - before, a: a.body?.session?.id, b: b.body?.session?.id }),
    );
  }

  // 4) 不带 clientRequestId：保持旧行为（同 cwd 连发两次建两个）
  {
    const before = createdIds.length;
    const a = await api("POST", "/v1/sessions", { cwd: CWD });
    const b = await api("POST", "/v1/sessions", { cwd: CWD });
    check(
      "无 clientRequestId：保持旧行为（两次各建一个会话）",
      a.status === 201 && b.status === 201 && createdIds.length === before + 2 && a.body?.session?.id !== b.body?.session?.id,
      JSON.stringify({ created: createdIds.length - before }),
    );
  }

  // 5) 失败不缓存：首调 500，同 key 重试成功并只建一次
  {
    failOnceCwd = CWD;
    const before = createdIds.length;
    const failed = await api("POST", "/v1/sessions", { cwd: CWD, clientRequestId: "client-fail-1" });
    const retried = await api("POST", "/v1/sessions", { cwd: CWD, clientRequestId: "client-fail-1" });
    const replay = await api("POST", "/v1/sessions", { cwd: CWD, clientRequestId: "client-fail-1" });
    check(
      "失败（500）不缓存：同 key 重试成功并缓存，三次后只建一个",
      failed.status === 500 && retried.status === 201 && retried.body?.dedupe === false && replay.status === 200 && replay.body?.dedupe === true &&
        retried.body?.session?.id === replay.body?.session?.id && createdIds.length === before + 1,
      JSON.stringify({ failed: failed.status, retried: retried.status, replay: replay.status, created: createdIds.length - before }),
    );
  }

  // 6) resume（body.id）语义不变：带 id 的 POST 返回该 id、不新建
  {
    const before = createdIds.length;
    const resumed = await api("POST", "/v1/sessions", { id: id1, cwd: CWD });
    check(
      "resume（body.id）语义不变：返回同一 id、不新建",
      resumed.status === 201 && resumed.body?.dedupe === false && resumed.body?.session?.id === id1 && createdIds.length === before,
      JSON.stringify({ status: resumed.status, id: resumed.body?.session?.id, created: createdIds.length - before }),
    );
  }

  // 6b) A1 canonical cwd：两目录（含符号链接归一）、非目录/不存在拒绝、跨 60s、同 key 不同目录独立
  {
    const dirA = path.join(CWD, "proj-a");
    const dirB = path.join(CWD, "proj-b");
    const linkA = path.join(CWD, "link-a");
    const fileC = path.join(CWD, "not-a-dir.txt");
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    fs.writeFileSync(fileC, "x\n");
    try { fs.symlinkSync(dirA, linkA); } catch {}

    const missing = await api("POST", "/v1/sessions", { cwd: path.join(CWD, "does-not-exist") });
    check("不存在 cwd ⇒ 400 cwd_missing", missing.status === 400 && missing.body?.error?.code === "cwd_missing", JSON.stringify(missing.body)?.slice(0, 160));
    const notDir = await api("POST", "/v1/sessions", { cwd: fileC });
    check("非目录 cwd ⇒ 400 cwd_missing", notDir.status === 400 && notDir.body?.error?.code === "cwd_missing", JSON.stringify(notDir.body)?.slice(0, 160));

    const before = createdIds.length;
    const a1 = await api("POST", "/v1/sessions", { cwd: linkA, clientRequestId: "client-two-dirs" });
    const a2 = await api("POST", "/v1/sessions", { cwd: dirA, clientRequestId: "client-two-dirs" });
    const b1 = await api("POST", "/v1/sessions", { cwd: dirB, clientRequestId: "client-two-dirs" });
    check(
      "canonical cwd：符号链接入口 realpath 归一后与真实目录同键命中（200 dedupe:true），两目录同 key 独立（201 新会话）",
      a1.status === 201 && a1.body?.dedupe === false && a1.body?.session?.cwd === fs.realpathSync(dirA) &&
        a2.status === 200 && a2.body?.dedupe === true && a2.body?.session?.id === a1.body?.session?.id &&
        b1.status === 201 && b1.body?.dedupe === false && b1.body?.session?.id !== a1.body?.session?.id &&
        createdIds.length === before + 2,
      JSON.stringify({ a1: [a1.status, a1.body?.session?.cwd], a2: [a2.status, a2.body?.dedupe], b1: [b1.status, b1.body?.session?.cwd], created: createdIds.length - before }),
    );

    // 跨 60 s（注入时钟）：59_999ms 命中 200；60_000ms 新创建 201；同一操作键改目标目录（新 canonical cwd）也是新键。
    const baseNow = idemNow;
    const k1 = await api("POST", "/v1/sessions", { cwd: dirA, clientRequestId: "client-60s" });
    idemNow = baseNow + 60_000 - 1;
    const kHit = await api("POST", "/v1/sessions", { cwd: dirA, clientRequestId: "client-60s" });
    idemNow = baseNow + 60_000;
    const kExpired = await api("POST", "/v1/sessions", { cwd: dirA, clientRequestId: "client-60s" });
    const kOtherDir = await api("POST", "/v1/sessions", { cwd: dirB, clientRequestId: "client-60s" });
    check(
      "A1 跨 60s（e2e）：59_999ms ⇒ 200 dedupe:true 同 id；60_000ms ⇒ 201 dedupe:false 新 id；改目标目录 ⇒ 新键新会话",
      k1.status === 201 && k1.body?.dedupe === false &&
        kHit.status === 200 && kHit.body?.dedupe === true && kHit.body?.session?.id === k1.body?.session?.id &&
        kExpired.status === 201 && kExpired.body?.dedupe === false && kExpired.body?.session?.id !== k1.body?.session?.id &&
        kOtherDir.status === 201 && kOtherDir.body?.dedupe === false && kOtherDir.body?.session?.id !== kExpired.body?.session?.id,
      JSON.stringify({ k1: k1.status, hit: [kHit.status, kHit.body?.dedupe], expired: [kExpired.status, kExpired.body?.session?.id], otherDir: kOtherDir.status }),
    );
  }

  // 7) 广播：同 key 重复/并发只发一次 session_added
  {
    const sse = await openGlobalSse();
    try {
      await sse.waitFor((frames) => frames.some((f) => f.type === "live" || f.type === "live_sessions"), 3000);
      const p = await api("POST", "/v1/sessions", { cwd: CWD, clientRequestId: "client-sse-1" });
      const id = p.body?.session?.id;
      await api("POST", "/v1/sessions", { cwd: CWD, clientRequestId: "client-sse-1" });
      await sleep(200);
      const added = sse.frames.filter((f) => f.type === "session_added" && f.session?.id === id);
      const allAdded = sse.frames.filter((f) => f.type === "session_added");
      check(
        "同 key 重复 POST 只广播一次 session_added",
        Boolean(id) && added.length === 1 && allAdded.length === 1,
        JSON.stringify({ id, added: added.length, allAdded: allAdded.map((f) => f.session?.id) }),
      );
    } finally {
      await sse.close();
    }
  }
} finally {
  await hub.close();
  for (const dir of [CWD]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

console.log(failures === 0 ? "\nSESSION-CREATE-IDEM: OK" : `\nSESSION-CREATE-IDEM: FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
