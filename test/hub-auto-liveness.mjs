#!/usr/bin/env node
/**
 * hub 判活 × pi-auto 状态联动（parked ≠ 可回收空闲）。
 *
 * 判据（纯单测，不 spawn pi、不联网、不读真实 auto 状态）：
 *   ① auto-status 契约适配层：版本匹配才启用；解析失败/版本不符/契约抛错/pid 缺失 一律 fail-open ⇒ parked=false；
 *   ② registry：parked 的空闲会话 reap 与 evictIdle 都不回收（同一 #isEvictableIdle 口径）；
 *      未 parked 的 stale idle 照旧回收；parked 撤掉后立刻可回收；显式 stop 照停；
 *      撞 maxLive 的 429 文案带 parked 计数；
 *   ③ 身份：sessionId / pid 不匹配由 contract 判；hub 不把「无 pid」当 parked。
 *
 * `--selftest`（阴性控制）：把 registry 的 parked 闸去掉（#isEvictableIdle 恒 true） ⇒ ② 必红。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SELF), "..");
const SELFTEST = process.argv.includes("--selftest");
const SRC_DIR = process.env.PI_HUB_AUTO_LIVENESS_SRC ? path.resolve(process.env.PI_HUB_AUTO_LIVENESS_SRC) : path.join(REPO, "src");
delete process.env.PI_SUBAGENT_CHILD;

if (SELFTEST) {
  const base = fs.mkdtempSync(path.join(REPO, ".tmp-tests-auto-liveness-selftest-"));
  const copy = path.join(base, "src");
  fs.mkdirSync(copy, { recursive: true });
  for (const f of fs.readdirSync(SRC_DIR)) {
    if (!f.endsWith(".mjs")) continue;
    let text = fs.readFileSync(path.join(SRC_DIR, f), "utf8");
    if (f === "registry.mjs") text = text.replace("return !this.#sessionParked(session);", "return true; /* mutated */");
    fs.writeFileSync(path.join(copy, f), text);
  }
  const res = spawnSync(process.execPath, [SELF], { env: { ...process.env, PI_HUB_AUTO_LIVENESS_SRC: copy }, encoding: "utf8" });
  const red = res.status !== 0;
  console.log(`${red ? "PASS" : "FAIL"} selftest:parked-ignored-in-evictable（坏实现必须判红） rc=${res.status}`);
  if (!red) console.log(res.stdout.split("\n").slice(-6).join("\n"));
  try {
    fs.rmSync(base, { recursive: true, force: true });
  } catch {}
  process.exit(red ? 0 : 1);
}

const tmp = fs.mkdtempSync(path.join(REPO, ".tmp-tests-auto-liveness-"));
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
for (const d of [process.env.PI_HUB_CONFIG_DIR, process.env.PI_HUB_UPLOAD_DIR]) fs.mkdirSync(d, { recursive: true });

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const { createAutoStatus, isRowParked, autoInputFromRow, REQUIRED_AUTO_CONTRACT_VERSION } = await import(
  pathToFileURL(path.join(SRC_DIR, "auto-status.mjs")).href
);
const { Registry, HttpError } = await import(pathToFileURL(path.join(SRC_DIR, "registry.mjs")).href);

// ---------- ① contract 适配层 fail-open ----------
{
  const goodMod = {
    AUTO_CONTRACT_VERSION: REQUIRED_AUTO_CONTRACT_VERSION,
    describeSession: (input) => ({ parked: input.pid === 4242 && input.sessionId === "sess-parked", pendingTimers: input.pid === 4242 ? 1 : 0 }),
  };
  const ok = createAutoStatus({ requireImpl: () => goodMod });
  check("contract 版本匹配 ⇒ status ok + available", ok.status === "ok" && ok.available === true, ok.status);
  check("describeSession 透传 parked", ok.parked({ pid: 4242, sessionId: "sess-parked", cwd: "/w" }) === true && ok.parked({ pid: 4242, sessionId: "other", cwd: "/w" }) === false);

  const mismatch = createAutoStatus({ requireImpl: () => ({ ...goodMod, AUTO_CONTRACT_VERSION: 999 }) });
  check("版本不符 ⇒ fail-open parked=false + 诊断 api-mismatch", mismatch.available === false && mismatch.status.startsWith("api-mismatch") && mismatch.parked({ pid: 4242, sessionId: "sess-parked" }) === false, mismatch.status);

  const missing = createAutoStatus({ requireImpl: () => { const e = new Error("not found"); e.code = "MODULE_NOT_FOUND"; throw e; } });
  check("解析不到 ⇒ fail-open parked=false + 诊断 resolve-failed", missing.available === false && missing.status.startsWith("resolve-failed") && missing.parked({ pid: 4242, sessionId: "sess-parked" }) === false, missing.status);

  const throwing = createAutoStatus({ requireImpl: () => ({ AUTO_CONTRACT_VERSION: REQUIRED_AUTO_CONTRACT_VERSION, describeSession: () => { throw new Error("bad json"); } }) });
  check("契约抛错 ⇒ fail-open parked=false（不抛）", throwing.parked({ pid: 4242, sessionId: "sess-parked" }) === false);

  const badResult = createAutoStatus({ requireImpl: () => ({ AUTO_CONTRACT_VERSION: REQUIRED_AUTO_CONTRACT_VERSION, describeSession: () => null }) });
  check("契约返回空 ⇒ parked=false", badResult.parked({ pid: 4242, sessionId: "sess-parked" }) === false);

  check("isRowParked：live=false / 无 pid / 无 id 一律 false（不调用契约）", isRowParked({ id: "x", pid: 4242, cwd: "/w", live: false }, Date.now(), ok) === false && isRowParked({ id: "x", pid: null, cwd: "/w", live: true }, Date.now(), ok) === false && isRowParked({ id: "", pid: 4242, live: true }, Date.now(), ok) === false);
  check("autoInputFromRow 组装 {pid,sessionId,cwd,now}", JSON.stringify(Object.keys(autoInputFromRow({ id: "x", pid: 4242, cwd: "/w" }, 123))) === JSON.stringify(["pid", "sessionId", "cwd", "now"]));
}

// ---------- ② registry 判活联动 ----------
function makeStub({ id, pid, cwd = "/w", idleMsAgo = 0 }) {
  return {
    id,
    pid,
    cwd,
    state: { status: "idle", isStreaming: false, isCompacting: false },
    lastActivity: Date.now() - idleMsAgo,
    closed: false,
    stops: [],
    snapshot() {
      return { id: this.id, pid: this.pid, cwd: this.cwd, status: this.state.status, isStreaming: this.state.isStreaming, isCompacting: this.state.isCompacting };
    },
    stop(reason) {
      this.stops.push(reason);
      this.closed = true;
      this.onClose?.();
    },
  };
}

let parkedIds = new Set();
const registry = new Registry({ log: () => {}, isParked: (row) => parkedIds.has(row.id) });

const STALE = 10 * 60_000 + 60_000;
const mkStale = (id) => {
  const s = makeStub({ id, pid: 1000 + id.length, idleMsAgo: STALE });
  registry.live.set(id, s);
  s.onClose = () => registry.live.delete(id);
  return s;
};

const p1 = mkStale("parked-keepalive");
const u1 = mkStale("unparked-idle");
parkedIds = new Set(["parked-keepalive"]);
const reaped = registry.reap(60_000);
check("reap：只回收 unparked idle，parked 留着", reaped === 1 && registry.live.has("parked-keepalive") && !registry.live.has("unparked-idle"), `reaped=${reaped} live=[${[...registry.live.keys()]}]`);
check("reap：parked 会话没被 stop", p1.stops.length === 0);

// evictIdle 同一口径：只剩 parked stale ⇒ 无可淘汰；有 unparked stale ⇒ 只淘汰 unparked
const p2 = mkStale("parked-evict");
parkedIds = new Set(["parked-keepalive", "parked-evict"]);
const none = registry.evictIdle(1000);
check("evictIdle：只有 parked ⇒ 返回 null（不淘汰 parked）", none === null && registry.live.has("parked-evict") && registry.live.has("parked-keepalive"));
const u2 = mkStale("unparked-evict");
const evicted = registry.evictIdle(1000);
check("evictIdle：有 unparked ⇒ 淘汰 unparked，parked 不动", evicted === "unparked-evict" && registry.live.has("parked-evict") && !registry.live.has("unparked-evict"));

// 动态撤销 park ⇒ 立刻可回收
parkedIds = new Set();
const evictedAfter = registry.evictIdle(1000);
check("park 撤销后同一会话立刻可 evict", evictedAfter === "parked-keepalive" || evictedAfter === "parked-evict", `evicted=${evictedAfter}`);

// 显式 stop 对 parked 照停（parked 不免显式操作）
const p3 = mkStale("parked-explicit");
parkedIds = new Set(["parked-explicit"]);
p3.stop("stopped");
check("显式 stop 照停 parked 会话", p3.closed === true && p3.stops.includes("stopped") && !registry.live.has("parked-explicit"));

// 撞 maxLive 的 429 文案报告 parked 数
{
  const { resolveMaxLive } = await import(pathToFileURL(path.join(SRC_DIR, "settings.mjs")).href);
  const cap = resolveMaxLive().value;
  const r2 = new Registry({ log: () => {}, isParked: (row) => row.id === "p" });
  for (let i = 0; i < cap; i++) {
    const id = i === 0 ? "p" : `a${i}`;
    const s = makeStub({ id, pid: 2000 + i, idleMsAgo: 0 });
    r2.live.set(id, s);
  }
  let err = null;
  try {
    await r2.open({ id: "new-one", cwd: "/w" });
  } catch (e) {
    err = e;
  }
  check("429 文案包含 parked 计数", err instanceof HttpError && err.code === "too_many_live" && /parked 1/.test(err.message), err?.message ?? "");
}

// 注入回调抛错 ⇒ fail-open（按未 parked 处理）
{
  const r3 = new Registry({ log: () => {}, isParked: () => { throw new Error("boom"); } });
  const s = makeStub({ id: "s", pid: 1, idleMsAgo: STALE });
  r3.live.set("s", s);
  check("isParked 回调抛错 fail-open（照常可回收）", r3.reap(60_000) === 1);
}

try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {}
if (failures) {
  console.log(`\nHUB-AUTO-LIVENESS: FAIL (${failures})`);
  process.exit(1);
}
console.log("\nHUB-AUTO-LIVENESS: PASS");
process.exit(0);
