#!/usr/bin/env node
/**
 * `POST /v1/handoff` 的 `relation` 分流 + `handoffs.json` 链式合并 + Q8 错误体（plugin-state-sync-r2 h1）。
 *
 * 判据：
 *   A. 纯逻辑：relation 缺省兼容推断（stopOld:true→handoff / false→spawn）、未知回落；Q8 `handoffErrorExtra` 字段。
 *   B. 血缘：仅 relation=handoff 写 handedOffTo；spawn/relay/fork 保留 parentId/childIds 但不算交棒；
 *      `linkFork` 与 handedOffTo 分离；链式 A→B→C 落盘合并（同 id 的 parentId/handedOffTo/kind/goal 均保留）；
 *      新进程重读 handoffs.json 字段不丢。
 *   C. 端到端（隔离 hub + 假子进程）：relation=spawn/relay/fork + from + stopOld:false 不写 handedOffTo、
 *      父会话保持 live；缺 relation 推断；relation=handoff 走强制 inactive 口径；Q8a 幂等键拆 relation+stopOld
 *      （跨 relation/stopOld = 201 dedupe:false 新 id；同 relation+同 stopOld = 200 dedupe:true；briefHash 仍 sha256(brief)）；
 *      Q8c relay 不写 handedOffTo、显式 relation 优先于 kind=relay；错误体 retryable/retryAfterMs
 *      （400/404/409 含 old_busy false，429/5xx true+5000），其它端点错误体不变。
 *   D. 阴性控制（改坏源码副本后必须变红）：删 handedOffTo 的 relation 守卫 / 删 handoffErrorExtra 的 429 分支 /
 *      恢复旧幂等键（不含 relation:stopOld）/ 409(old_busy) 加 retryable:true 例外 / briefHash 带后缀 /
 *      kind=relay 覆盖显式 relation。
 *
 * 不 spawn 真 pi、不碰本机 6768；隔离环境见 `_isolate.mjs`。
 */
import "./_isolate.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

// 端到端会同时开多个假 live 会话：临时抬高上限，避免 429 掩盖 relation/血缘断言（429 用例单独用 settings 压到 1）。
process.env.PI_HUB_MAX_LIVE = "32";
const { tempDir, writeSessionFixture } = await import("./_isolate.mjs");
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, "..", "src");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const brief = (tag) => `handoff relation 测试简报（${tag}）：旧会话改好 ranged request，剩余 CRC 校验与重试上限，接着干。`;
const BRIEF = brief("通用");
/** 响应里的 `briefHash` 必须是 `sha256(brief)` 原文（Q8a：不能是幂等键截出来的 `hash:relation:1`）。 */
const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");

const {
  HANDOFF_RETRY_AFTER_MS,
  handoffErrorExtra,
  resetHandoffDedupe,
  resolveHandoffRelation,
  submitHandoff,
} = await import("../src/handoff.mjs");
const lineage = await import("../src/handoff-lineage.mjs");
const { invalidateSessionScan } = await import("../src/sessions-index.mjs");
const { handedOffTo, hubChildIds, hubParentOf, linkFork, linkHandoff, parentOf, resetHandoffLineage, sessionLineage } = lineage;

// ---------- A. 纯逻辑：relation 推断 + Q8 错误体字段 ----------
{
  check("缺省 + stopOld:true ⇒ relation=handoff", resolveHandoffRelation(undefined, true) === "handoff");
  check("缺省 + stopOld:false ⇒ relation=spawn", resolveHandoffRelation(undefined, false) === "spawn");
  check("缺省 + 未传 stopOld（旧 API）⇒ relation=handoff（兼容旧调用）", resolveHandoffRelation(undefined, undefined) === "handoff");
  check("缺省 + kind=relay ⇒ relation=relay（stopOld 两种都推断 relay）",
    resolveHandoffRelation(undefined, false, "relay") === "relay" && resolveHandoffRelation(undefined, true, "relay") === "relay");
  check("显式 relation 优先于 kind=relay（Q8c：kind 不得覆盖显式 relation）",
    resolveHandoffRelation("spawn", true, "relay") === "spawn" &&
      resolveHandoffRelation("handoff", false, "relay") === "handoff" &&
      resolveHandoffRelation("fork", false, "relay") === "fork");
  check("显式 spawn/relay/fork 原样收（不被 stopOld 覆盖）",
    resolveHandoffRelation("spawn", true) === "spawn" &&
      resolveHandoffRelation("relay", false) === "relay" &&
      resolveHandoffRelation("fork", true) === "fork");
  check("未知 relation 回落推断（阴控：不是什么都原样收）",
    resolveHandoffRelation("bogus", true) === "handoff" && resolveHandoffRelation("bogus", false) === "spawn");

  const e429 = handoffErrorExtra(429);
  check("429 ⇒ retryable:true + retryAfterMs（默认 5000）",
    e429.retryable === true && e429.retryAfterMs === HANDOFF_RETRY_AFTER_MS && HANDOFF_RETRY_AFTER_MS > 0,
    JSON.stringify(e429));
  const e500 = handoffErrorExtra(500);
  check("5xx ⇒ retryable:true + retryAfterMs", e500.retryable === true && typeof e500.retryAfterMs === "number" && e500.retryAfterMs > 0, JSON.stringify(e500));
  const e400 = handoffErrorExtra(400);
  check("400 ⇒ retryable:false 且不带 retryAfterMs", e400.retryable === false && !("retryAfterMs" in e400), JSON.stringify(e400));
  const e409 = handoffErrorExtra(409);
  check("409 ⇒ retryable:false 且不带 retryAfterMs", e409.retryable === false && !("retryAfterMs" in e409), JSON.stringify(e409));
  // Q8b 锁定：409（含 old_busy/same_session/prompt_rejected/session_locked）一律 retryable:false，给 retryAfterMs 也不得带
  const e409extra = handoffErrorExtra(409, { retryAfterMs: 1234 });
  check("409 带 retryAfterMs 也不成例外 ⇒ retryable:false 且不透传 retryAfterMs",
    e409extra.retryable === false && !("retryAfterMs" in e409extra), JSON.stringify(e409extra));
  check("429/5xx 的 retryAfterMs 默认 = 5000（Q8b 冻结词表）",
    handoffErrorExtra(429).retryAfterMs === 5000 && handoffErrorExtra(503).retryAfterMs === 5000 && HANDOFF_RETRY_AFTER_MS === 5000,
    JSON.stringify({ e429: handoffErrorExtra(429), e503: handoffErrorExtra(503) }));
  const e404 = handoffErrorExtra(404);
  check("404 ⇒ retryable:false 且不带 retryAfterMs", e404.retryable === false && !("retryAfterMs" in e404), JSON.stringify(e404));
}

// ---------- B. 血缘：relation 分流 + linkFork 分离 + 链式合并落盘 ----------
const handoffsFile = path.join(process.env.PI_HUB_CONFIG_DIR, "handoffs.json");
const readLinks = () => JSON.parse(fs.readFileSync(handoffsFile, "utf8"))?.links ?? {};

{
  resetHandoffLineage();
  linkHandoff("A", "B", { kind: "auto", goal: "第一棒" });
  linkHandoff("B", "C", { kind: "renew", goal: "第二棒" });
  check("链式 A→B→C：B 的 parentId 不被 B→C 覆盖", parentOf("B") === "A" && parentOf("C") === "B" && handedOffTo("A") === "B" && handedOffTo("B") === "C");
  const saved = readLinks();
  check("handoffs.json 同 id 合并：B 同时保留 parentId+handedOffTo+kind+goal",
    saved?.B?.parentId === "A" && saved?.B?.handedOffTo === "C" && saved?.B?.kind === "auto" && saved?.B?.goal === "第一棒",
    JSON.stringify(saved?.B ?? null));
  check("handoffs.json：A.handedOffTo=B / C.parentId=B 都不丢",
    saved?.A?.handedOffTo === "B" && saved?.C?.parentId === "B",
    JSON.stringify({ A: saved?.A ?? null, C: saved?.C ?? null }));

  // 新进程重读（模拟 hub 重启）：load() 必须从合并文件还原三节点字段
  const script = `
    const m = await import(${JSON.stringify(pathToFileURL(path.join(SRC, "handoff-lineage.mjs")).href)});
    console.log(JSON.stringify({
      a: m.handedOffTo("A"), bParent: m.parentOf("B"), bTo: m.handedOffTo("B"), cParent: m.parentOf("C"),
      bRel: m.hubParentOf("B")?.relation, bKind: m.hubParentOf("B")?.kind, bGoal: m.hubParentOf("B")?.goal,
    }));
  `;
  const reloaded = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: process.env, encoding: "utf8" }).trim().split("\n").pop());
  check("新进程重读 handoffs.json：链式三节点字段全还原",
    reloaded.a === "B" && reloaded.bParent === "A" && reloaded.bTo === "C" && reloaded.cParent === "B" && reloaded.bRel === "handoff" && reloaded.bKind === "auto" && reloaded.bGoal === "第一棒",
    JSON.stringify(reloaded));
}

{
  resetHandoffLineage();
  linkHandoff("P", "Q", { relation: "spawn", kind: "tool", goal: "spawn 边" });
  check("spawn 边：保留 parentId（parentOf/hubParentOf）但父会话不算 handedOffTo",
    parentOf("Q") === "P" && hubParentOf("Q")?.relation === "spawn" && handedOffTo("P") === null,
    JSON.stringify({ parent: parentOf("Q"), rel: hubParentOf("Q")?.relation, handedOffTo: handedOffTo("P") }));
  check("spawn 边：父会话 childIds 仍能反查到子会话", hubChildIds("P").includes("Q"));
  const saved = readLinks();
  check("spawn 边落盘：Q 有 parentId+relation=spawn，P 不写 handedOffTo",
    saved?.Q?.parentId === "P" && saved?.Q?.relation === "spawn" && !("handedOffTo" in (saved?.P ?? {})),
    JSON.stringify({ Q: saved?.Q ?? null, P: saved?.P ?? null }));
  const qLin = sessionLineage("Q", { hubParentOf, hubChildIdsOf: hubChildIds });
  check("公开 lineage：spawn 边按 fork 词表（协议只有 handoff|fork），parentId 仍在", qLin.parentId === "P" && qLin.relation === "fork", JSON.stringify(qLin));

  resetHandoffLineage();
  linkHandoff("R1", "R2", { relation: "relay", kind: "relay" });
  check("relay 边：保留 parentId 但 handedOffTo 为 null", parentOf("R2") === "R1" && handedOffTo("R1") === null && hubParentOf("R2")?.relation === "relay");

  resetHandoffLineage();
  linkFork("F", "G");
  check("linkFork 与 handedOffTo 分离：父会话不被记成交棒", parentOf("G") === "F" && hubParentOf("G")?.relation === "fork" && handedOffTo("F") === null);
  check("fork 落盘不带 handedOffTo（只留 parentId+relation=fork）",
    readLinks()?.G?.parentId === "F" && readLinks()?.G?.relation === "fork" && !("handedOffTo" in (readLinks()?.F ?? {})),
    JSON.stringify(readLinks()));
}

{
  // 混合链：P --spawn--> Q --handoff--> R，同 id 合并时两边的 relation 各自独立
  resetHandoffLineage();
  linkHandoff("P", "Q", { relation: "spawn", kind: "tool", goal: "spawn 边" });
  linkHandoff("Q", "R", { relation: "handoff", kind: "auto", goal: "handoff 边" });
  const saved = readLinks();
  check("混合链合并：Q 保留 parentId=P(parentRelation=spawn) 与 handedOffTo=R(childRelation=handoff)",
    saved?.Q?.parentId === "P" && saved?.Q?.parentRelation === "spawn" && saved?.Q?.handedOffTo === "R" && saved?.Q?.childRelation === "handoff" && saved?.Q?.kind === "tool" && saved?.Q?.goal === "spawn 边",
    JSON.stringify(saved?.Q ?? null));
  check("混合链判定：handedOffTo(P)=null、handedOffTo(Q)=R、parentOf(Q)=P", handedOffTo("P") === null && handedOffTo("Q") === "R" && parentOf("Q") === "P");
  const script = `
    const m = await import(${JSON.stringify(pathToFileURL(path.join(SRC, "handoff-lineage.mjs")).href)});
    console.log(JSON.stringify({ p: m.handedOffTo("P"), q: m.handedOffTo("Q"), qParent: m.parentOf("Q"), qRel: m.hubParentOf("Q")?.relation }));
  `;
  const reloaded = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: process.env, encoding: "utf8" }).trim().split("\n").pop());
  check("混合链重读：两边 relation 不串台（spawn 父边 + handoff 子边）",
    reloaded.p === null && reloaded.q === "R" && reloaded.qParent === "P" && reloaded.qRel === "spawn",
    JSON.stringify(reloaded));
}

// ---------- 假会话/假 hub（端到端） ----------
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
    this.state = { status: "idle", isStreaming: false, isCompacting: false, model: null, sessionFile: null };
  }
  async start() {}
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
    this.firstUserText = String(text);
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
    if (name === "prompt") {
      this.prompts.push(payload.message);
      this.state.status = "running";
      this.state.isStreaming = true;
      return { disposition: "started" };
    }
    if (name === "abort") {
      this.aborts += 1;
      this.state.status = "idle";
      this.state.isStreaming = false;
      return {};
    }
    throw new Error(`unsupported command ${name}`);
  }
}

const CWD = tempDir("handoff-relation-proj");
resetHandoffDedupe();
const { createHubServer } = await import("../src/server.mjs");
const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }), log: () => {} });
const createSession = (opts) => new FakeSession({ id: opts.id, cwd: opts.cwd, name: opts.name ?? null });
hub.registry.createSession = createSession;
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
const sessionRow = async (id) => (await api("GET", `/v1/sessions/${id}`)).body ?? {};

try {
  resetHandoffLineage();

  // 1) 非 handoff（spawn/relay/fork）+ from + stopOld:false ⇒ 不写 handedOffTo、父会话保持 live
  for (const relation of ["spawn", "relay", "fork"]) {
    const parentId = `rel-parent-${relation}`;
    const parent = await hub.registry.open({ id: parentId, cwd: CWD });
    parent.lastActivity = Date.now();
    const got = await api("POST", "/v1/handoff", { from: parentId, brief: brief(relation), stopOld: false, relation });
    check(`relation=${relation} + from + stopOld:false ⇒ 201 且回显 relation`,
      got.status === 201 && got.body?.relation === relation && got.body?.parentId === parentId && got.body?.stoppedOld === false,
      `${got.status} ${JSON.stringify(got.body?.error ?? got.body?.relation ?? null)}`);
    check(`relation=${relation}：父会话仍在 live（未被 stop）`, hub.registry.get(parentId) !== null && parent.closed === false);
    const pRow = await sessionRow(parentId);
    const cRow = await sessionRow(got.body?.id);
    check(`relation=${relation}：父会话行不写 handedOffTo，父活/不活跃由原判据决定`,
      pRow?.handedOffTo === undefined && pRow?.live === true,
      JSON.stringify({ handedOffTo: pRow?.handedOffTo, live: pRow?.live }));
    check(`relation=${relation}：子会话行保留 parentId 血缘、无 handedOffTo`,
      cRow?.parentId === parentId && cRow?.lineage?.parentId === parentId && cRow?.handedOffTo === undefined,
      JSON.stringify({ parentId: cRow?.parentId, lineageParent: cRow?.lineage?.parentId, handedOffTo: cRow?.handedOffTo }));
    const fromList = await api("GET", "/v1/sessions?live=1");
    check(`relation=${relation}：父会话仍在 /v1/sessions?live=1 清单里`,
      fromList.body?.sessions?.some((r) => r.id === parentId), JSON.stringify(fromList.body?.sessions?.map((r) => r.id).filter((id) => id === parentId)));
    const saved = readLinks();
    check(`relation=${relation} 落盘：子节点 parentRelation=${relation}，父节点无 handedOffTo`,
      saved?.[got.body?.id]?.parentId === parentId && saved?.[got.body?.id]?.parentRelation === relation && !("handedOffTo" in (saved?.[parentId] ?? {})),
      JSON.stringify({ child: saved?.[got.body?.id] ?? null, parent: saved?.[parentId] ?? null }));
  }

  // 2) 缺 relation 兼容推断：stopOld:false → spawn；stopOld:true → handoff
  {
    const pId = "infer-spawn-parent";
    await hub.registry.open({ id: pId, cwd: CWD });
    const got = await api("POST", "/v1/handoff", { from: pId, brief: brief("缺省推断 spawn"), stopOld: false });
    check("缺 relation + stopOld:false ⇒ relation=spawn 且不写 handedOffTo",
      got.status === 201 && got.body?.relation === "spawn" && hub.registry.get(pId) !== null && (await sessionRow(pId))?.handedOffTo === undefined,
      JSON.stringify({ status: got.status, relation: got.body?.relation, parent: await sessionRow(pId) }));
    const got2 = await api("POST", "/v1/handoff", { from: pId, brief: brief("缺省推断 handoff"), stopOld: true });
    const saved = readLinks();
    check("缺 relation + stopOld:true ⇒ relation=handoff + 写 handedOffTo + 停旧会话",
      got2.status === 201 && got2.body?.relation === "handoff" && got2.body?.stoppedOld === true &&
        hub.registry.get(pId) === null && saved?.[pId]?.handedOffTo === got2.body?.id && saved?.[got2.body?.id]?.parentId === pId,
      JSON.stringify({ status: got2.status, relation: got2.body?.relation, stoppedOld: got2.body?.stoppedOld, saved: saved?.[pId] ?? null }));
  }

  // 3) 显式 relation=handoff + stopOld:false：父会话保持 live 但仍算交棒（handedOffTo 写）
  {
    const pId = "explicit-handoff-parent";
    await hub.registry.open({ id: pId, cwd: CWD });
    const got = await api("POST", "/v1/handoff", { from: pId, brief: brief("显式 handoff 不停旧"), stopOld: false, relation: "handoff" });
    const pRow = (await api("GET", "/v1/sessions?limit=100")).body?.sessions?.find((r) => r.id === pId);
    check("relation=handoff + stopOld:false ⇒ 写 handedOffTo（父会话仍 live，liveness=inactive/parked=false）",
      got.status === 201 && got.body?.relation === "handoff" && pRow?.handedOffTo === got.body?.id && pRow?.live === true && pRow?.liveness === "inactive" && pRow?.parked === false,
      JSON.stringify({ status: got.status, relation: got.body?.relation, pRow: pRow ? { live: pRow.live, handedOffTo: pRow.handedOffTo, liveness: pRow.liveness, parked: pRow.parked } : null }));
  }

  // 3b) Q8a 幂等键拆键：key = from:briefHash:relation:stopOld
  //     跨 relation / 跨 stopOld 同 from+brief = 新请求（201 dedupe:false 新 id）；同 relation+同 stopOld = 200 dedupe:true；
  //     两路径 `briefHash` 均回 `sha256(brief)` 原文。
  {
    const pId = "dedupe-key-parent";
    writeSessionFixture(pId, CWD); // 停旧后仍能从会话索引解析（否则重放会先 404）
    invalidateSessionScan(); // 前面的 GET /v1/sessions 已经把扫描缓存了（3s）：新夹具要重扫才能被 findSession 看到
    const parent = await hub.registry.open({ id: pId, cwd: CWD });
    parent.lastActivity = Date.now();
    const b = brief("幂等键拆 relation+stopOld");
    const digest = sha(b);

    const spawn1 = await api("POST", "/v1/handoff", { from: pId, brief: b, stopOld: false, relation: "spawn" });
    check("Q8a：spawn + stopOld:false ⇒ 201 dedupe:false、relation=spawn、briefHash=sha256(brief)",
      spawn1.status === 201 && spawn1.body?.dedupe === false && spawn1.body?.relation === "spawn" &&
        spawn1.body?.stoppedOld === false && spawn1.body?.briefHash === digest,
      JSON.stringify({ status: spawn1.status, body: spawn1.body && { dedupe: spawn1.body.dedupe, relation: spawn1.body.relation, stoppedOld: spawn1.body.stoppedOld, briefHash: spawn1.body.briefHash } }));

    const spawn2 = await api("POST", "/v1/handoff", { from: pId, brief: b, stopOld: false, relation: "spawn" });
    check("Q8a：同 relation+同 stopOld 重放 ⇒ 200 dedupe:true、同 id、回显同 relation/stoppedOld/session.id、briefHash 仍原文",
      spawn2.status === 200 && spawn2.body?.dedupe === true && spawn2.body?.id === spawn1.body?.id &&
        spawn2.body?.relation === "spawn" && spawn2.body?.stoppedOld === false &&
        spawn2.body?.session?.id === spawn1.body?.id && spawn2.body?.briefHash === digest,
      JSON.stringify({ status: spawn2.status, body: spawn2.body && { dedupe: spawn2.body.dedupe, id: spawn2.body.id, relation: spawn2.body.relation, stoppedOld: spawn2.body.stoppedOld, sessionId: spawn2.body.session?.id, briefHash: spawn2.body.briefHash } }));
    check("Q8a：spawn 重放后父会话仍 live、不写 handedOffTo",
      hub.registry.get(pId) !== null && !("handedOffTo" in (readLinks()?.[pId] ?? {})),
      JSON.stringify({ live: Boolean(hub.registry.get(pId)), link: readLinks()?.[pId] ?? null }));

    const ho = await api("POST", "/v1/handoff", { from: pId, brief: b, stopOld: true, relation: "handoff" });
    check("Q8a：跨 relation 同 from+brief ⇒ 全新请求（201 dedupe:false、新 id、按新 relation/stopOld 执行）",
      ho.status === 201 && ho.body?.dedupe === false && ho.body?.id !== spawn1.body?.id &&
        ho.body?.relation === "handoff" && ho.body?.stoppedOld === true,
      JSON.stringify({ status: ho.status, body: ho.body && { dedupe: ho.body.dedupe, id: ho.body.id, relation: ho.body.relation, stoppedOld: ho.body.stoppedOld } }));
    check("Q8a：跨 relation 新请求真的停旧 + 写 handedOffTo、briefHash=sha256(brief) 原文",
      hub.registry.get(pId) === null && readLinks()?.[pId]?.handedOffTo === ho.body?.id && ho.body?.briefHash === digest,
      JSON.stringify({ live: Boolean(hub.registry.get(pId)), handedOffTo: readLinks()?.[pId]?.handedOffTo ?? null, briefHash: ho.body?.briefHash }));

    const ho2 = await api("POST", "/v1/handoff", { from: pId, brief: b, stopOld: true, relation: "handoff" });
    check("Q8a：handoff 同 relation+同 stopOld 重放 ⇒ 200 dedupe:true、同 id、回显同 relation/stoppedOld/session.id、briefHash 仍原文",
      ho2.status === 200 && ho2.body?.dedupe === true && ho2.body?.id === ho.body?.id &&
        ho2.body?.relation === "handoff" && ho2.body?.stoppedOld === true &&
        ho2.body?.session?.id === ho.body?.id && ho2.body?.briefHash === digest,
      JSON.stringify({ status: ho2.status, error: ho2.body?.error ?? null, body: ho2.body && { dedupe: ho2.body.dedupe, id: ho2.body.id, relation: ho2.body.relation, stoppedOld: ho2.body.stoppedOld, sessionId: ho2.body.session?.id, briefHash: ho2.body.briefHash } }));

    // 同 relation 但 stopOld 不同也是新请求（key 的另一维）
    const ho3 = await api("POST", "/v1/handoff", { from: pId, brief: b, stopOld: false, relation: "handoff" });
    check("Q8a：同 relation 但 stopOld 不同 ⇒ 201 dedupe:false 新 id（key 含 stopOld）",
      ho3.status === 201 && ho3.body?.dedupe === false && ho3.body?.id !== ho.body?.id &&
        ho3.body?.relation === "handoff" && ho3.body?.stoppedOld === false && ho3.body?.briefHash === digest,
      JSON.stringify({ status: ho3.status, error: ho3.body?.error ?? null, body: ho3.body && { dedupe: ho3.body.dedupe, id: ho3.body.id, relation: ho3.body.relation, stoppedOld: ho3.body.stoppedOld } }));
  }

  // 3c) relay / 显式 relation 回归（Q8c）：kind=relay 无显式 relation ⇒ 推断 relay；显式 relation 优先；relay 不写 handedOffTo
  {
    const inferId = "relay-infer-parent";
    const inferParent = await hub.registry.open({ id: inferId, cwd: CWD });
    inferParent.lastActivity = Date.now();
    const inferred = await api("POST", "/v1/handoff", { from: inferId, brief: brief("kind=relay 无显式 relation"), stopOld: false, kind: "relay" });
    check("kind=relay 且无显式 relation ⇒ relation=relay、201、不写 handedOffTo",
      inferred.status === 201 && inferred.body?.relation === "relay" && inferred.body?.kind === "relay" &&
        hub.registry.get(inferId) !== null && !("handedOffTo" in (readLinks()?.[inferId] ?? {})),
      JSON.stringify({ status: inferred.status, relation: inferred.body?.relation, kind: inferred.body?.kind, link: readLinks()?.[inferId] ?? null }));

    const explicitId = "relay-explicit-parent";
    const explicitParent = await hub.registry.open({ id: explicitId, cwd: CWD });
    explicitParent.lastActivity = Date.now();
    const explicit = await api("POST", "/v1/handoff", { from: explicitId, brief: brief("显式 relation 优先于 kind=relay"), stopOld: false, kind: "relay", relation: "spawn" });
    check("显式 relation 优先于 kind=relay（kind=relay + relation=spawn ⇒ relation=spawn）",
      explicit.status === 201 && explicit.body?.relation === "spawn" && explicit.body?.kind === "relay" &&
        hub.registry.get(explicitId) !== null && !("handedOffTo" in (readLinks()?.[explicitId] ?? {})),
      JSON.stringify({ status: explicit.status, relation: explicit.body?.relation, kind: explicit.body?.kind, link: readLinks()?.[explicitId] ?? null }));
  }

  // 4) 错误体 additive retryable/retryAfterMs
  {
    const short = await api("POST", "/v1/handoff", { cwd: CWD, brief: "太短" });
    check("400 brief_too_short 错误体：code+message 不变，retryable=false，无 retryAfterMs",
      short.status === 400 && short.body?.error?.code === "brief_too_short" && typeof short.body?.error?.message === "string" &&
        short.body?.error?.retryable === false && !("retryAfterMs" in short.body.error),
      JSON.stringify(short.body?.error ?? null));

    const ghost = await api("POST", "/v1/handoff", { from: "no-such-session", brief: BRIEF });
    check("404 from_not_found 错误体：retryable=false，无 retryAfterMs",
      ghost.status === 404 && ghost.body?.error?.code === "from_not_found" && ghost.body?.error?.retryable === false && !("retryAfterMs" in ghost.body.error),
      JSON.stringify(ghost.body?.error ?? null));

    const busyId = "busy-parent";
    const busy = await hub.registry.open({ id: busyId, cwd: CWD });
    busy.state.status = "running";
    busy.state.isStreaming = true;
    const busyRes = await api("POST", "/v1/handoff", { from: busyId, brief: brief("旧会话忙"), stopOld: false, relation: "spawn" });
    check("409 old_busy 错误体：retryable=false，无 retryAfterMs",
      busyRes.status === 409 && busyRes.body?.error?.code === "old_busy" && busyRes.body?.error?.retryable === false && !("retryAfterMs" in busyRes.body.error),
      JSON.stringify(busyRes.body?.error ?? null));

    const capRes = await api("POST", "/v1/settings", { maxLive: 1 });
    check("设置 maxLive=1 成功（429 用例前置）", capRes.status === 200, String(capRes.status));
    const tooMany = await api("POST", "/v1/handoff", { cwd: CWD, brief: brief("429 too_many_live") });
    check("429 too_many_live 错误体：retryable=true + retryAfterMs=5000（Q8b 冻结词表）",
      tooMany.status === 429 && tooMany.body?.error?.code === "too_many_live" && tooMany.body?.error?.retryable === true &&
        tooMany.body.error.retryAfterMs === HANDOFF_RETRY_AFTER_MS,
      `${tooMany.status} ${JSON.stringify(tooMany.body?.error ?? null)}`);
    await api("POST", "/v1/settings", { maxLive: null });

    hub.registry.createSession = () => {
      throw new Error("boom-create-session");
    };
    const failed = await api("POST", "/v1/handoff", { cwd: CWD, brief: brief("500 上游失败") });
    hub.registry.createSession = createSession;
    check("5xx 错误体：retryable=true + retryAfterMs=5000（Q8b 冻结词表）",
      failed.status >= 500 && failed.body?.error?.retryable === true && failed.body.error.retryAfterMs === HANDOFF_RETRY_AFTER_MS,
      `${failed.status} ${JSON.stringify(failed.body?.error ?? null)}`);

    // client-audit 04 E8：retryable/retryAfterMs 已从 handoff 专享提升为所有端点通用；
    // 其它端点的 4xx 业务拒收同样带 retryable:false 且不带 retryAfterMs（形状与 handoff 一致）。
    const otherErr = await api("POST", "/v1/sessions", {});
    check("其它端点 4xx 错误体也带 retryable:false 且无 retryAfterMs（E8 通用封装）",
      otherErr.status === 400 && otherErr.body?.error?.code && otherErr.body?.error?.retryable === false && !("retryAfterMs" in otherErr.body.error),
      `${otherErr.status} ${JSON.stringify(otherErr.body?.error ?? null)}`);

    // 接线锚点：server 的 catch 调通用 errorEnvelopeExtra（不是另一套公式），对所有端点生效
    const serverSrc = fs.readFileSync(path.join(SRC, "server.mjs"), "utf8");
    check("server.mjs 错误响应统一经 errorEnvelopeExtra 接线（不再限定 POST /v1/handoff）",
      /errorEnvelopeExtra\(status, \{ retryAfterMs: err\.retryAfterMs \}\)/.test(serverSrc) &&
        /retryAfterHeaders\(extra\)/.test(serverSrc) &&
        !/Object\.assign\(error, handoffErrorExtra/.test(serverSrc));
  }
} finally {
  await hub.close();
}

// ---------- D. 阴性控制（源码副本变异后必须变红） ----------
async function negativeControl(label, file, mutate, expectations) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-relation-mut-"));
  try {
    fs.cpSync(SRC, path.join(dir, "src"), { recursive: true });
    fs.copyFileSync(path.join(HERE, "..", "package.json"), path.join(dir, "package.json"));
    const modules = path.join(HERE, "..", "node_modules");
    if (fs.existsSync(modules)) fs.symlinkSync(modules, path.join(dir, "node_modules"), "dir");
    const target = path.join(dir, "src", file);
    const source = fs.readFileSync(target, "utf8");
    const mutated = mutate(source);
    if (mutated === source) throw new Error(`${label}：变异锚点不命中（实现被改了？）`);
    fs.writeFileSync(target, mutated);
    const mod = await import(pathToFileURL(target).href);
    mod.resetHandoffLineage?.();
    let survivors = 0;
    for (const fn of expectations) if (await fn(mod)) survivors++;
    check(`阴控：${label} ⇒ 判据必红（当前剩余 ${survivors}/${expectations.length}）`, survivors < expectations.length, `survivors=${survivors}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

await negativeControl(
  "删 handedOffTo 的 relation=handoff 守卫（fork/spawn 也进交棒表）",
  "handoff-lineage.mjs",
  (src) => {
    const anchor = 'if (cleanRelation === "handoff") parentToChild.set(oldId, { handedOffTo: newId, relation: "handoff", at });';
    return src.includes(anchor)
      ? src.replace(anchor, 'parentToChild.set(oldId, { handedOffTo: newId, relation: "handoff", at });')
      : src;
  },
  [
    (mod) => {
      mod.linkHandoff("np", "nc", { relation: "spawn" });
      return mod.handedOffTo("np") === null;
    },
    (mod) => {
      mod.linkFork("nf", "ng");
      return mod.handedOffTo("nf") === null;
    },
  ],
);

await negativeControl(
  "删 errorEnvelopeExtra 的 429 可重试分支",
  "error-envelope.mjs",
  (src) => {
    const anchor = "const retryable = status === 429 || status >= 500;";
    return src.includes(anchor) ? src.replace(anchor, "const retryable = status >= 500;") : src;
  },
  [(mod) => mod.errorEnvelopeExtra(429).retryable === true],
);

// ---------- Q8a/Q8b/Q8c 变异阴控（正控在 C 段端到端 + A 段纯逻辑） ----------

/** submitHandoff 纯逻辑阴控用假 deps（不 spawn pi）。 */
function relationDeps({ liveIds = [] } = {}) {
  const live = new Map();
  for (const id of liveIds) live.set(id, new FakeSession({ id, cwd: "/w/nk" }));
  return {
    live,
    resolveSession: (id) => {
      const s = live.get(id);
      return s ? { live: s, cwd: s.cwd } : null;
    },
    openSession: async ({ id, cwd }) => {
      const s = new FakeSession({ id, cwd });
      await s.start();
      live.set(id, s);
      return s;
    },
    liveSession: (id) => live.get(id) ?? null,
    cwdExists: () => true,
  };
}

await negativeControl(
  "恢复旧幂等键 from:briefHash（不含 relation:stopOld）",
  "handoff.mjs",
  (src) => {
    const anchor = 'const key = `${fromId ?? "unattached"}:${digest}:${relation}:${stopOld ? 1 : 0}`;';
    return src.includes(anchor) ? src.replace(anchor, 'const key = `${fromId ?? "unattached"}:${digest}`;') : src;
  },
  [
    async (mod) => {
      mod.resetHandoffDedupe();
      const deps = relationDeps({ liveIds: ["nc-old"] });
      await mod.submitHandoff(deps, { from: "nc-old", brief: BRIEF, stopOld: false, relation: "spawn" });
      const next = await mod.submitHandoff(deps, { from: "nc-old", brief: BRIEF, stopOld: true, relation: "handoff" });
      return next.dedupe === false && next.relation === "handoff";
    },
  ],
);

await negativeControl(
  "给 409（old_busy 例外）加 retryable:true",
  "error-envelope.mjs",
  (src) => {
    const anchor = "const retryable = status === 429 || status >= 500;";
    return src.includes(anchor) ? src.replace(anchor, "const retryable = status === 429 || status >= 500 || status === 409;") : src;
  },
  [
    (mod) => mod.errorEnvelopeExtra(409).retryable === false,
    (mod) => !("retryAfterMs" in mod.errorEnvelopeExtra(409)),
  ],
);

await negativeControl(
  "briefHash 回显带 relation/stopOld 后缀（幂等键切片形态）",
  "handoff.mjs",
  (src) => {
    const anchor = "briefHash: digest,";
    return src.includes(anchor) ? src.replaceAll(anchor, "briefHash: `${digest}:${relation}:${stopOld ? 1 : 0}`,") : src;
  },
  [
    async (mod) => {
      mod.resetHandoffDedupe();
      const deps = relationDeps();
      const first = await mod.submitHandoff(deps, { cwd: "/w/nk", brief: BRIEF, relation: "spawn" });
      const replay = await mod.submitHandoff(deps, { cwd: "/w/nk", brief: BRIEF, relation: "spawn" });
      return first.briefHash === sha(BRIEF) && replay.briefHash === sha(BRIEF);
    },
  ],
);

await negativeControl(
  "让 kind=relay 覆盖显式 relation",
  "handoff.mjs",
  (src) => {
    const anchor = '  if (HANDOFF_RELATIONS.includes(value)) return value;\n  if (kind === "relay") return "relay";';
    return src.includes(anchor)
      ? src.replace(anchor, '  if (kind === "relay") return "relay";\n  if (HANDOFF_RELATIONS.includes(value)) return value;')
      : src;
  },
  [
    (mod) => mod.resolveHandoffRelation("spawn", true, "relay") === "spawn",
    (mod) => mod.resolveHandoffRelation("handoff", false, "relay") === "handoff",
  ],
);

console.log(failures === 0 ? "\nHANDOFF-RELATION: PASS" : `\nHANDOFF-RELATION: FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
