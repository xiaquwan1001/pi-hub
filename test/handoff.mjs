#!/usr/bin/env node
/**
 * hub 侧交接服务（hub-handoff-r1）：`POST /v1/handoff` / `GET /v1/handoff` 的契约测试。
 *
 * 两段，都不 spawn 真 pi：
 *   A. 纯逻辑：`submitHandoff(deps, input)` 用假 deps（FakeSession）跑 —— code 全集、kickoff 形状、dedupe、stopOld；
 *   B. 端到端：起一个隔离 hub（临时 CONFIG_DIR / 会话库，见 `_isolate.mjs`），只把
 *      `hub.registry.createSession` 换成假会话工厂 ⇒ 真 HTTP 路由 + 真 registry + 假子进程。
 *      不碰本机 6768 的 systemd 实例。
 *
 * 断言一律比对 code 字符串（PLAN §1.1 的固定集合），不比 message。
 */
import "./_isolate.mjs";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

const { tempDir, writeSessionFixture } = await import("./_isolate.mjs");
// 端到端会同时开多个假 live 会话（每次交接一条）：临时抬高上限，避免 429 掩盖交接断语。
process.env.PI_HUB_MAX_LIVE = "8";
const { HANDOFF_MAX_BYTES, HANDOFF_MIN_CHARS, handoffCapability, kickoffText, resetHandoffDedupe, submitHandoff } =
  await import("../src/handoff.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

/** 断言抛出的 HttpError.code（错误码是契约，message 只是给人看的）。 */
async function expectCode(name, fn, code) {
  try {
    await fn();
    check(`${name} ⇒ ${code}`, false, "没有抛错");
  } catch (err) {
    check(`${name} ⇒ ${code}`, err.code === code, `got=${err.code ?? err.message}`);
  }
}

/** 假会话：只实现 handoff / registry 用到的面（command/snapshot/noteUserText/stop）。 */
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
    this.prompts = [];
    this.aborts = 0;
    this.stops = [];
    this.sent = [];
    /** 设了就让 prompt 抛这个 reason（验证 prompt_rejected 会带上 pi 原始原因）。 */
    this.failPrompt = null;
    this.state = { status: "idle", isStreaming: false, isCompacting: false, model: null, sessionFile: null };
  }
  async start() {
    this.started = true;
  }
  async stop(reason = "stopped") {
    this.stops.push(reason);
    this.closed = true;
    this.onClose?.();
  }
  touch() {
    this.lastActivity = Date.now();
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
      lastActivity: new Date().toISOString(),
    };
  }
  async command(name, payload = {}) {
    this.sent.push({ name, payload });
    if (name === "prompt") {
      if (this.failPrompt) throw new Error(this.failPrompt);
      this.prompts.push(payload.message);
      this.state.status = "running";
      this.state.isStreaming = true;
      return { disposition: "started" };
    }
    if (name === "abort") {
      this.aborts++;
      this.state.status = "idle";
      this.state.isStreaming = false;
      return {};
    }
    throw new Error(`unsupported command ${name}`);
  }
}

/** 假 deps：`known` 是「会话库索引」口径（含 cwd/name），`live` 是 registry 口径。 */
function fakeDeps({ live = new Map(), known = new Map(), cwdExists = () => true } = {}) {
  const opened = [];
  const deps = {
    resolveSession: (id) => {
      if (known.has(id)) return known.get(id);
      const session = live.get(id);
      if (session) return { live: session, cwd: session.cwd, name: session.name, sessionFile: null };
      return null;
    },
    openSession: async ({ id, cwd, name }) => {
      const session = new FakeSession({ id, cwd, name });
      await session.start();
      session.onClose = () => {
        if (live.get(id) === session) live.delete(id);
      };
      live.set(id, session);
      opened.push(session);
      return session;
    },
    liveSession: (id) => live.get(id) ?? null,
    cwdExists,
    opened,
    live,
  };
  return deps;
}

const brief = (tag) => `${tag}：旧会话已把改为 ranged request，剩余 CRC 校验与重试上限，接着干。`;
const BRIEF = brief("交接简报");

// ---------- A. 纯逻辑 ----------
{
  const k1 = kickoffText({ from: null, cwd: "/w/a", brief: BRIEF });
  const lines1 = k1.split("\n");
  check("kickoff 首行是冻结的插件标签", lines1[0] === "【pi:handoff:kickoff】 # （未指定目标）", lines1[0]);
  check("kickoff 第二行 unattached + cwd", lines1[1] === "[交接] 来自会话 unattached（cwd: /w/a）", lines1[1]);
  check("kickoff 无 goal ⇒ 无「目标：」行", !k1.includes("目标："));
  check("kickoff 空行后原样贴 brief", k1 === `【pi:handoff:kickoff】 # （未指定目标）\n[交接] 来自会话 unattached（cwd: /w/a）\n\n${BRIEF}`);

  const multi = `${BRIEF}\n\n第二段（带空行）\n- 一条清单\n`;
  const k2 = kickoffText({ from: "old-1", cwd: "/w/a", goal: "把剩余 TODO 做完", brief: multi });
  const lines2 = k2.split("\n");
  check("kickoff 标签行带 goal", lines2[0] === "【pi:handoff:kickoff】 # 把剩余 TODO 做完", lines2[0]);
  check("kickoff 第二行带 from id", lines2[1] === "[交接] 来自会话 old-1（cwd: /w/a）", lines2[1]);
  check("kickoff goal 行格式", lines2[2] === "目标：把剩余 TODO 做完", lines2[2]);
  check("多行 brief 一字不改", k2 === `【pi:handoff:kickoff】 # 把剩余 TODO 做完\n[交接] 来自会话 old-1（cwd: /w/a）\n目标：把剩余 TODO 做完\n\n${multi}`);

  const cap = handoffCapability();
  check(
    "capability 字段齐全",
    cap.available === true &&
      cap.provider === "hub" &&
      cap.mode === "rpc" &&
      cap.minBriefChars === HANDOFF_MIN_CHARS &&
      cap.maxBriefBytes === HANDOFF_MAX_BYTES,
    JSON.stringify(cap),
  );
  check("capability 常量 = 40/32768", HANDOFF_MIN_CHARS === 40 && HANDOFF_MAX_BYTES === 32768);
}

{
  // 成功：新 id、cwd 来自 from 索引、kickoff 到达新会话
  resetHandoffDedupe();
  const oldIdle = new FakeSession({ id: "old-1", cwd: "/w/proj" });
  const deps = fakeDeps({
    live: new Map([["old-1", oldIdle]]),
    known: new Map([["old-1", { live: oldIdle, cwd: "/w/proj", name: "旧会话", sessionFile: null }]]),
  });
  const out = await submitHandoff(deps, { from: "old-1", brief: BRIEF, goal: "接着做 CRC" });
  check("成功：dedupe=false", out.dedupe === false);
  check("成功：新 id ≠ from", out.id !== "old-1" && typeof out.id === "string" && out.id.length > 0, out.id);
  check("成功：cwd 来自 from 索引", out.cwd === "/w/proj", out.cwd);
  check("成功：kickoff=posted", out.kickoff === "posted");
  check("成功：stoppedOld=false（没要求停）", out.stoppedOld === false);
  check("成功：响应带新会话快照", out.session?.id === out.id, JSON.stringify(out.session ?? null));
  check("成功：只开了一个会话", deps.opened.length === 1, `opened=${deps.opened.length}`);
  const first = deps.opened[0].prompts[0] ?? "";
  check("成功：首条 user 文本以冻结标签开头", first.startsWith("【pi:handoff:kickoff】 #"), first.slice(0, 40));
  check("成功：首条 user 文本含 brief 正文", first.includes(BRIEF));
  check("成功：goal 落到 kickoff", first.includes("目标：接着做 CRC"));
  check("成功：只投一次 prompt（不碰旧会话）", deps.opened[0].prompts.length === 1 && oldIdle.prompts.length === 0);
  check("成功：回 parentId = 被交接的旧会话", out.parentId === "old-1", String(out.parentId));
  check(
    "成功：回 briefHash = sha256(brief) 十六进制",
    typeof out.briefHash === "string" && out.briefHash === createHash("sha256").update(BRIEF, "utf8").digest("hex"),
    String(out.briefHash),
  );

  // body.cwd 优先于 from 的索引 cwd
  const deps2 = fakeDeps({ known: new Map([["old-1", { live: null, cwd: "/w/proj", name: null, sessionFile: null }]]) });
  const out2 = await submitHandoff(deps2, { from: "old-1", cwd: "/w/other", brief: brief("另一个 cwd 场景") });
  check("body.cwd 优先", out2.cwd === "/w/other", out2.cwd);
}

{
  // dedupe：(from, briefHash, relation, stopOld) 10 min 内只交接一次
  resetHandoffDedupe();
  const deps = fakeDeps({ known: new Map([["old-1", { live: null, cwd: "/w/proj", name: null, sessionFile: null }]]) });
  const a = await submitHandoff(deps, { from: "old-1", brief: brief("幂等用例") });
  const b = await submitHandoff(deps, { from: "old-1", brief: brief("幂等用例") });
  check("dedupe：第二次命中 dedupe=true", b.dedupe === true);
  check("dedupe：同一个 id", b.id === a.id, `${a.id} vs ${b.id}`);
  check("dedupe：没有新建第二个会话", deps.opened.length === 1, `opened=${deps.opened.length}`);
  check("dedupe：重放也回 parentId + 同一个 briefHash", b.parentId === a.parentId && b.briefHash === a.briefHash, `${b.parentId}/${b.briefHash}`);
  const c = await submitHandoff(deps, { from: "old-1", brief: brief("换了正文的简报") });
  check("dedupe：换 brief ⇒ 新会话", c.dedupe === false && c.id !== a.id && deps.opened.length === 2);

  // Q8a：幂等键含 relation+stopOld ⇒ 同 from+brief 换 relation 是新请求；briefHash 两路径都是 sha256(brief) 原文
  resetHandoffDedupe();
  const relBrief = brief("换 relation 用例");
  const depsRel = fakeDeps({ known: new Map([["old-1", { live: null, cwd: "/w/proj", name: null, sessionFile: null }]]) });
  const r1 = await submitHandoff(depsRel, { from: "old-1", brief: relBrief, relation: "spawn" });
  const r2 = await submitHandoff(depsRel, { from: "old-1", brief: relBrief, relation: "handoff" });
  check("Q8a：同 from+brief 换 relation ⇒ 新请求（dedupe=false、新 id）",
    r2.dedupe === false && r2.id !== r1.id && depsRel.opened.length === 2,
    JSON.stringify({ r1: { id: r1.id, dedupe: r1.dedupe }, r2: { id: r2.id, dedupe: r2.dedupe }, opened: depsRel.opened.length }));
  check("Q8a：briefHash 两路径均为 sha256(brief) 原文（无 relation/stopOld 后缀）",
    r1.briefHash === createHash("sha256").update(relBrief, "utf8").digest("hex") &&
      r2.briefHash === r1.briefHash && r2.briefHash.length === 64,
    `${r1.briefHash} vs ${r2.briefHash}`);

  // TTL 过期后同一 body 会重新交接（注入时钟，不 sleep）
  resetHandoffDedupe();
  let now = 1_000_000;
  const deps3 = fakeDeps({ known: new Map([["old-1", { live: null, cwd: "/w/proj", name: null, sessionFile: null }]]) });
  deps3.now = () => now;
  const d = await submitHandoff(deps3, { from: "old-1", brief: brief("TTL 用例") });
  now += 11 * 60 * 1000;
  const e = await submitHandoff(deps3, { from: "old-1", brief: brief("TTL 用例") });
  check("dedupe：超过 10 min 重新交接", e.dedupe === false && e.id !== d.id && deps3.opened.length === 2);
}

{
  // code 全集
  resetHandoffDedupe();
  const deps = fakeDeps({ known: new Map([["old-1", { live: null, cwd: "/w/proj", name: null, sessionFile: null }]]) });
  await expectCode("brief 太短", () => submitHandoff(deps, { cwd: "/w/proj", brief: "太短了" }), "brief_too_short");
  await expectCode(
    "brief 太大",
    () => submitHandoff(deps, { cwd: "/w/proj", brief: "x".repeat(HANDOFF_MAX_BYTES + 1) }),
    "brief_too_large",
  );
  await expectCode("没有 from 也没有 cwd", () => submitHandoff(deps, { brief: BRIEF }), "cwd_missing");
  await expectCode(
    "cwd 不存在",
    () => submitHandoff(fakeDeps({ cwdExists: () => false }), { cwd: "/nope/nope", brief: BRIEF }),
    "cwd_missing",
  );
  await expectCode("from 索引里没有 cwd", () => {
    const d = fakeDeps({ known: new Map([["bare", { live: null, cwd: null, name: null, sessionFile: "/x.jsonl" }]]) });
    return submitHandoff(d, { from: "bare", brief: brief("无 cwd 的旧会话") });
  }, "cwd_missing");
  await expectCode("from 不存在", () => submitHandoff(deps, { from: "ghost", brief: BRIEF }), "from_not_found");

  // prompt_rejected 要带上 pi 的原始 reason
  const oldIdle = new FakeSession({ id: "old-2", cwd: "/w/proj" });
  const deps4 = fakeDeps({ live: new Map([["old-2", oldIdle]]) });
  deps4.openSession = async ({ id, cwd }) => {
    const s = new FakeSession({ id, cwd });
    s.failPrompt = "pi rpc error: model not found: xyz";
    await s.start();
    return s;
  };
  try {
    await submitHandoff(deps4, { from: "old-2", brief: brief("投递失败用例") });
    check("prompt 被拒 ⇒ prompt_rejected", false, "没有抛错");
  } catch (err) {
    check("prompt 被拒 ⇒ prompt_rejected", err.code === "prompt_rejected", `got=${err.code}`);
    check("prompt 被拒：message 带 pi 原始 reason", String(err.message).includes("model not found"), err.message);
  }
}

{
  // stopOld 语义
  resetHandoffDedupe();
  const busy = new FakeSession({ id: "old-busy", cwd: "/w/proj" });
  busy.state.status = "running";
  busy.state.isStreaming = true;
  const deps = fakeDeps({ live: new Map([["old-busy", busy]]) });
  await expectCode(
    "旧会话在跑 + stopOld:false",
    () => submitHandoff(deps, { from: "old-busy", brief: brief("旧会话忙用例") }),
    "old_busy",
  );
  check("old_busy 时不动旧会话", busy.aborts === 0 && deps.opened.length === 0);

  const out = await submitHandoff(deps, {
    from: "old-busy",
    brief: brief("旧会话忙但要求停"),
    stopOld: true,
  });
  check("stopOld:true ⇒ 旧会话被 abort", busy.aborts === 1, `aborts=${busy.aborts}`);
  check("stopOld:true ⇒ stoppedOld=true", out.stoppedOld === true);
  check("stopOld:true ⇒ 旧会话被真正 stop（reason=stopped，不只 abort）", busy.closed === true && busy.stops.includes("stopped"), JSON.stringify({ closed: busy.closed, stops: busy.stops }));
  check("stopOld:true ⇒ 旧会话不再 running", busy.snapshot().status !== "running" && busy.snapshot().isStreaming === false);
  check("stopOld:true ⇒ 新会话已建 + kickoff 已投", deps.opened.length === 1 && deps.opened[0].prompts.length === 1);

  // 旧会话 live 但空闲：stopOld 仍会 abort 一次（pi 侧是空操作），响应如实回 stoppedOld
  resetHandoffDedupe();
  const idle = new FakeSession({ id: "old-idle", cwd: "/w/proj" });
  const deps2 = fakeDeps({ live: new Map([["old-idle", idle]]) });
  const out2 = await submitHandoff(deps2, { from: "old-idle", brief: brief("旧会话空闲"), stopOld: true });
  check(
    "旧会话空闲 + stopOld:true ⇒ abort 一次 + stop 一次且 stoppedOld=true",
    idle.aborts === 1 && idle.closed === true && idle.stops.includes("stopped") && out2.stoppedOld === true,
    JSON.stringify({ aborts: idle.aborts, closed: idle.closed, stops: idle.stops }),
  );

  // 旧会话根本不 live（只在索引里）⇒ no-op，不 spawn 去 abort，也不报错
  resetHandoffDedupe();
  const deps3 = fakeDeps({ known: new Map([["gone", { live: null, cwd: "/w/proj", name: null, sessionFile: "/x.jsonl" }]]) });
  const out3 = await submitHandoff(deps3, { from: "gone", brief: brief("旧会话已不在内存"), stopOld: true });
  check("旧会话不 live + stopOld:true ⇒ no-op 成功", out3.ok === true && out3.stoppedOld === false);
}

// ---------- B. 端到端（隔离 hub + 假 createSession） ----------
const CWD_A = tempDir("handoff-proj-a");
// 旧会话在磁盘上有会话文件（真实场景）：stopOld 把它移出 live 后，合并列表仍要有 live:false + handedOffTo 的血缘行。
const OLD = randomUUID();
writeSessionFixture(OLD, CWD_A);
const { createHubServer } = await import("../src/server.mjs");
const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
hub.registry.createSession = (opts) => new FakeSession({ id: opts.id, cwd: opts.cwd, name: opts.name ?? null });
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
  const cap = await api("GET", "/v1/handoff");
  check("GET /v1/handoff ⇒ 200", cap.status === 200, String(cap.status));
  check(
    "GET /v1/handoff 字段齐全",
    cap.body?.available === true &&
      cap.body?.provider === "hub" &&
      cap.body?.mode === "rpc" &&
      cap.body?.minBriefChars === 40 &&
      cap.body?.maxBriefBytes === 32768,
    JSON.stringify(cap.body),
  );

  const old = await hub.registry.open({ id: OLD, cwd: CWD_A });

  const briefA = brief("端到端 201");
  const first = await api("POST", "/v1/handoff", { from: OLD, brief: briefA, goal: "端到端" });
  check("POST /v1/handoff ⇒ 201", first.status === 201, `${first.status} ${JSON.stringify(first.body?.error ?? null)}`);
  check("201：新 id ≠ from", typeof first.body?.id === "string" && first.body.id !== OLD, first.body?.id);
  check("201：cwd 与旧会话同源", first.body?.cwd === path.resolve(CWD_A), first.body?.cwd);
  check("201：dedupe=false", first.body?.dedupe === false);
  check("201：session 快照属于新会话", first.body?.session?.id === first.body?.id);
  const created = hub.registry.get(first.body?.id);
  const kickoff = created?.prompts?.[0] ?? "";
  check("201：新会话首条 user 文本以冻结标签开头", kickoff.startsWith("【pi:handoff:kickoff】 #"), kickoff.slice(0, 40));
  check("201：首条 user 文本含 brief 正文", kickoff.includes(briefA));
  check("201：首条 user 文本含 from id", kickoff.includes(OLD));

  const liveBefore = hub.registry.list().length;
  const again = await api("POST", "/v1/handoff", { from: OLD, brief: briefA, goal: "端到端" });
  check("重放同 body ⇒ 200", again.status === 200, String(again.status));
  check("重放同 body ⇒ dedupe=true + 同 id", again.body?.dedupe === true && again.body?.id === first.body?.id);
  check("重放不新建会话", hub.registry.list().length === liveBefore, `${liveBefore} -> ${hub.registry.list().length}`);

  const other = await api("POST", "/v1/handoff", { from: OLD, brief: brief("端到端换正文") });
  check("换 brief ⇒ 201 新 id", other.status === 201 && other.body?.id !== first.body?.id, String(other.status));

  const short = await api("POST", "/v1/handoff", { cwd: CWD_A, brief: "太短" });
  check("400 brief_too_short", short.status === 400 && short.body?.error?.code === "brief_too_short", JSON.stringify(short.body));

  const large = await api("POST", "/v1/handoff", { cwd: CWD_A, brief: "x".repeat(HANDOFF_MAX_BYTES + 1) });
  check("400 brief_too_large", large.status === 400 && large.body?.error?.code === "brief_too_large", JSON.stringify(large.body));

  const noCwd = await api("POST", "/v1/handoff", { brief: brief("没有 cwd") });
  check("400 cwd_missing", noCwd.status === 400 && noCwd.body?.error?.code === "cwd_missing", JSON.stringify(noCwd.body));

  const ghost = await api("POST", "/v1/handoff", { from: randomUUID(), brief: brief("不存在的 from") });
  check("404 from_not_found", ghost.status === 404 && ghost.body?.error?.code === "from_not_found", JSON.stringify(ghost.body));

  old.state.status = "running";
  old.state.isStreaming = true;
  const busy = await api("POST", "/v1/handoff", { from: OLD, brief: brief("正在跑的旧会话") });
  check("409 old_busy", busy.status === 409 && busy.body?.error?.code === "old_busy", JSON.stringify(busy.body));
  check("409 old_busy 时旧会话没被 abort", old.aborts === 0);

  const stopped = await api("POST", "/v1/handoff", {
    from: OLD,
    brief: brief("要求停旧会话"),
    stopOld: true,
  });
  check("stopOld:true ⇒ 201", stopped.status === 201, String(stopped.status));
  check("stopOld:true ⇒ 响应 stoppedOld=true", stopped.body?.stoppedOld === true);
  check("stopOld:true ⇒ 旧会话 abort 真的发生了", old.aborts === 1 && old.snapshot().status === "idle", `aborts=${old.aborts}`);
  check(
    "stopOld:true ⇒ 旧会话真正 stop（closed + reason=stopped）并移出 live",
    old.closed === true && old.stops.includes("stopped") && hub.registry.get(OLD) === null,
    JSON.stringify({ closed: old.closed, stops: old.stops, live: Boolean(hub.registry.get(OLD)) }),
  );

  // ---------- 交接血缘（parentId / handedOffTo）----------
  {
    const parentId = stopped.body?.parentId;
    const childId = stopped.body?.id;
    check("201：回 parentId（= 旧会话 id）", parentId === OLD, String(parentId));
    check("201：回 briefHash", typeof stopped.body?.briefHash === "string" && stopped.body.briefHash.length === 64, String(stopped.body?.briefHash));

    const rows = await api("GET", "/v1/sessions?limit=50");
    const child = rows.body?.sessions?.find((r) => r.id === childId);
    const parent = rows.body?.sessions?.find((r) => r.id === OLD);
    check("/v1/sessions：新会话行带 parentId", child?.parentId === OLD, JSON.stringify(child?.parentId ?? null));
    check("/v1/sessions：旧会话行带 handedOffTo", parent?.handedOffTo === childId, JSON.stringify(parent?.handedOffTo ?? null));
    check("stopOld 后旧行保持 live:false + handedOffTo 血缘", parent?.live === false && parent?.handedOffTo === childId, JSON.stringify({ live: parent?.live, handedOffTo: parent?.handedOffTo }));
    const liveAfter = await api("GET", "/v1/sessions?live=1");
    check("stopOld 后 /v1/sessions?live=1 不含旧会话", !liveAfter.body?.sessions?.some((r) => r.id === OLD), JSON.stringify(liveAfter.body?.sessions?.map((r) => r.id) ?? null));
    const detail = await api("GET", `/v1/sessions/${OLD}`);
    check("GET /v1/sessions/:id 也回 handedOffTo", detail.body?.handedOffTo === childId, JSON.stringify(detail.body?.handedOffTo ?? null));

    // 落盘：handoffs.json 里有这条链接（hub 重启后仍能串起来）
    const file = path.join(process.env.PI_HUB_CONFIG_DIR, "handoffs.json");
    const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
    check("血缘落盘到 handoffs.json（重启可恢复）", saved?.links?.[childId]?.parentId === OLD && saved?.links?.[OLD]?.handedOffTo === childId, JSON.stringify(saved?.links?.[childId] ?? null));
    check("handoffs.json 记录 kind（默认 renew）", saved?.links?.[first.body?.id]?.kind === "renew", JSON.stringify(saved?.links?.[first.body?.id] ?? null));
    check("handoffs.json 持久化 goal", saved?.links?.[first.body?.id]?.goal === "端到端", JSON.stringify(saved?.links?.[first.body?.id] ?? null));
    const tool = await api("POST", "/v1/handoff", { from: OLD, brief: brief("工具触发"), kind: "tool", goal: "自动触发" });
    const saved2 = JSON.parse(fs.readFileSync(file, "utf8"));
    check("kind=tool 原样收（不压成 renew）", tool.status === 201 && saved2?.links?.[tool.body?.id]?.kind === "tool", JSON.stringify(saved2?.links?.[tool.body?.id] ?? null));
    const relay = await api("POST", "/v1/handoff", { from: OLD, brief: brief("双机夜间接力"), kind: "relay", goal: "夜间接力" });
    const saved3 = JSON.parse(fs.readFileSync(file, "utf8"));
    check("kind=relay 原样收（不压成 renew）", relay.status === 201 && relay.body?.kind === "relay" && saved3?.links?.[relay.body?.id]?.kind === "relay", JSON.stringify(saved3?.links?.[relay.body?.id] ?? null));
    const mode = fs.statSync(file).mode & 0o777;
    check("handoffs.json 权限 0600", mode === 0o600, mode.toString(8));
  }

  // ---------- 无血缘的行不出现这两个键（老形状不变） ----------
  {
    const rows = await api("GET", "/v1/sessions?limit=50");
    const fresh = rows.body?.sessions?.find((r) => !r.parentId && !r.handedOffTo);
    check("没有交接的会话行不带 parentId/handedOffTo 键", fresh ? !("parentId" in fresh) && !("handedOffTo" in fresh) : true, JSON.stringify(fresh?.id ?? null));
  }

  // ---------- 会话窄令牌（PI_HUB_TOKEN） ----------
  {
    const { mintSessionToken, revokeSessionToken, sessionTokenAllows, verifySessionToken } = await import("../src/session-token.mjs");
    const token = mintSessionToken("sess-1");
    check("mint 出来的令牌可校验并带回 sessionId", verifySessionToken(token).ok === true && verifySessionToken(token).sessionId === "sess-1");
    check("空白名单外：GET /v1/sessions 不放行", sessionTokenAllows("GET", "/v1/sessions") === false);
    check("空白名单外：POST /v1/settings 不放行", sessionTokenAllows("POST", "/v1/settings") === false);
    check("空白名单内：POST /v1/sessions/x/prompt 放行", sessionTokenAllows("POST", "/v1/sessions/x/prompt") === true);
    check("空白名单内：GET /v1/handoff 放行", sessionTokenAllows("GET", "/v1/handoff") === true);
    check("方法不匹配不放行（GET prompt）", sessionTokenAllows("GET", "/v1/sessions/x/prompt") === false);

    const asSession = (method, p, body) =>
      fetch(base + p, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });

    const okCap = await asSession("GET", "/v1/handoff");
    check("窄令牌：GET /v1/handoff ⇒ 200", okCap.status === 200, String(okCap.status));
    const forbidden = await asSession("GET", "/v1/sessions");
    const fb = await forbidden.json();
    check("窄令牌：GET /v1/sessions ⇒ 403 session_token_forbidden", forbidden.status === 403 && fb?.error?.code === "session_token_forbidden", `${forbidden.status} ${JSON.stringify(fb)}`);
    const forbidden2 = await asSession("POST", "/v1/settings", { maxLive: 9 });
    check("窄令牌：POST /v1/settings ⇒ 403", forbidden2.status === 403, String(forbidden2.status));
    const forbidden3 = await asSession("GET", "/v1/health");
    check("窄令牌：GET /v1/health 也在白名单外 ⇒ 403", forbidden3.status === 403, String(forbidden3.status));

    revokeSessionToken("sess-1");
    check("revoke 之后同一令牌失效（401）", (await asSession("GET", "/v1/handoff")).status === 401);

    // 注入面：只有 liveSessionEnv 带 token，且 snapshot 不泄漏
    const { liveSessionEnv } = await import("../src/pi-session.mjs");
    check("liveSessionEnv 注入 PI_HUB_TOKEN（给了才注入）", liveSessionEnv({ token: "t0k" }, {}).PI_HUB_TOKEN === "t0k" && !("PI_HUB_TOKEN" in liveSessionEnv({}, {})));
  }
} finally {
  await hub.close();
}

console.log(failures === 0 ? "所有 handoff 用例通过" : `${failures} 条 FAIL`);
process.exit(failures === 0 ? 0 : 1);
