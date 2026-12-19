#!/usr/bin/env node
/**
 * `src/session-state.mjs` 唯一投影单测（session-ops-panel-r1 Phase 1 验收判据 ②）。
 *
 * 判据：
 *   - 真值表逐行：working / parked / inactive / handedOff / closed / attached / external / empty；
 *   - legacy `liveness` 与旧 `livenessFor` 公式逐例等价（active 优先 → handedOffTo 例外 → parked → inactive）；
 *   - external/attached 不得计入 revivable（external ⇒ revivable=false + reason=external_owner）；
 *   - 阴性控制（改坏源码副本后必须变红）：删 active 分支 / 删 handedOffTo 例外 / externalOwnerAlive 置 false。
 *
 * 用法：node test/session-state.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, "..", "src");
const { deriveSessionState, sessionStateFields, aggregateSessionCounts, closedRevivableReasonOf, PRESENCE, WORK } = await import(
  pathToFileURL(path.join(SRC, "session-state.mjs")).href
);

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

// ---------- 1) 真值表 ----------
{
  const working = deriveSessionState({ id: "s1", live: true, working: true });
  check(
    "working × live：presence=live/work=working/owner=hub/liveness=active",
    working.presence === "live" && working.work === "working" && working.owner === "hub" && working.parked === false && working.liveness === "active" && working.revivable === false,
    JSON.stringify(working),
  );
}
{
  const parked = deriveSessionState({ id: "s2", live: true, working: false, parked: true });
  check("parked × live：work=idle/parked=true/liveness=parked", parked.work === "idle" && parked.parked === true && parked.liveness === "parked", JSON.stringify(parked));
}
{
  const inactive = deriveSessionState({ id: "s3", live: true, working: false, parked: false, inactive: true });
  check("inactive × live：liveness=inactive/inactive=true", inactive.liveness === "inactive" && inactive.inactive === true && inactive.parked === false, JSON.stringify(inactive));
}
{
  // handedOffTo 例外：非 active 且已交棒 ⇒ 强制 inactive（即使 pi-auto 说 parked 也不得显示待唤醒）
  const handed = deriveSessionState({ id: "s4", live: true, working: false, parked: true, handedOffTo: "s4-child" });
  check(
    "handedOffTo 例外：非 active + 交棒 ⇒ liveness=inactive 且 parked=false，血缘保留",
    handed.handedOffTo === "s4-child" && handed.liveness === "inactive" && handed.parked === false && handed.presence === "live",
    JSON.stringify(handed),
  );
  const handedActive = deriveSessionState({ id: "s4a", live: true, working: true, handedOffTo: "s4-child" });
  check("handedOffTo + active：active 优先（liveness=active）", handedActive.liveness === "active", JSON.stringify(handedActive));
}
{
  const closed = deriveSessionState({ id: "s5", cwd: "/w/p", sessionFile: "/w/p/s5.jsonl", meaningful: true });
  check(
    "closed 可重建：presence=closed/owner=none/work=null/revivable=true/reason=null/liveness=inactive",
    closed.presence === "closed" && closed.owner === "none" && closed.work === null && closed.revivable === true && closed.revivableReason === null && closed.liveness === "inactive",
    JSON.stringify(closed),
  );
}
{
  const empty = deriveSessionState({ id: "s6", cwd: "/w/p", sessionFile: "/w/p/s6.jsonl", meaningful: false });
  check("closed + 空会话（empty）：revivable=false + reason=empty", empty.revivable === false && empty.revivableReason === "empty", JSON.stringify(empty));
  const noCwd = deriveSessionState({ id: "s6b", sessionFile: "/w/p/s6.jsonl", meaningful: true });
  check("closed 缺 cwd：reason=no_cwd", noCwd.revivable === false && noCwd.revivableReason === "no_cwd", JSON.stringify(noCwd));
  const noFile = deriveSessionState({ id: "s6c", cwd: "/w/p", meaningful: true });
  check("closed 缺 sessionFile：reason=no_session_file", noFile.revivable === false && noFile.revivableReason === "no_session_file", JSON.stringify(noFile));
  const marked = deriveSessionState({ id: "s6d", cwd: "/w/p", sessionFile: "/w/p/s6d.jsonl", meaningful: true, inactive: true });
  check("closed + inactive 偏好：reason=inactive（不可重建）", marked.revivable === false && marked.revivableReason === "inactive", JSON.stringify(marked));
  const bare = deriveSessionState();
  check("空输入 = closed + invalid_snapshot（缺 id）", bare.presence === "closed" && bare.revivable === false && bare.revivableReason === "invalid_snapshot", JSON.stringify(bare));
}
{
  const attached = deriveSessionState({ id: "s7", live: true, attached: true, working: false, parked: false, cwd: "/w/p", sessionFile: "/w/p/s7.jsonl", meaningful: true });
  check(
    "attached：presence=attached/owner=attached/work=idle/liveness=inactive，且不计入 revivable",
    attached.presence === "attached" && attached.owner === "attached" && attached.work === "idle" && attached.liveness === "inactive" && attached.revivable === false && attached.revivableReason === null,
    JSON.stringify(attached),
  );
  const attachedWorking = deriveSessionState({ id: "s7b", live: true, attached: true, working: true });
  check("attached + working：liveness=active", attachedWorking.liveness === "active" && attachedWorking.work === "working", JSON.stringify(attachedWorking));
}
{
  const external = deriveSessionState({ id: "s8", externalOwnerAlive: true, cwd: "/w/p", sessionFile: "/w/p/s8.jsonl", meaningful: true });
  check(
    "external：presence=external/owner=external/work=null/revivable=false+reason=external_owner",
    external.presence === "external" &&
      external.owner === "external" &&
      external.externalOwnerAlive === true &&
      external.work === null &&
      external.revivable === false &&
      external.revivableReason === "external_owner" &&
      external.liveness === "inactive",
    JSON.stringify(external),
  );
  const dead = deriveSessionState({ id: "s8b", externalOwnerAlive: false, cwd: "/w/p", sessionFile: "/w/p/s8.jsonl", meaningful: true });
  check("externalOwnerAlive=false ⇒ closed + 可重建（无 external_owner 原因）", dead.presence === "closed" && dead.revivable === true && dead.revivableReason === null, JSON.stringify(dead));
}

// ---------- 2) legacy liveness 与旧 livenessFor 公式逐例等价 ----------
{
  const legacy = ({ active, handedOff, parked }) => (active ? "active" : handedOff ? "inactive" : parked ? "parked" : "inactive");
  let mismatches = [];
  for (const active of [false, true]) {
    for (const handedOff of [false, true]) {
      for (const parked of [false, true]) {
        const got = deriveSessionState({ id: "eq", live: true, working: active, handedOffTo: handedOff ? "child" : null, parked }).liveness;
        const want = legacy({ active, handedOff, parked });
        if (got !== want) mismatches.push({ active, handedOff, parked, got, want });
      }
    }
  }
  check("legacy liveness 逐例等价（active × handedOff × parked 8 例）", mismatches.length === 0, JSON.stringify(mismatches));
}

// ---------- 3) F6（liveness 只在 live/attached 行导出）+ 计数聚合 ----------
{
  const liveFields = sessionStateFields(deriveSessionState({ id: "f6", live: true, working: true }), { includeLiveness: true });
  check("sessionStateFields(includeLiveness:true) 带 liveness 权威字段", liveFields.liveness === "active" && liveFields.presence === "live" && liveFields.owner === "hub");
  const closedFields = sessionStateFields(deriveSessionState({ id: "f6b", cwd: "/w", sessionFile: "/w/a.jsonl", meaningful: true }), { includeLiveness: false });
  check("sessionStateFields(includeLiveness:false) 不含 liveness 键（F6）", !Object.hasOwn(closedFields, "liveness") && closedFields.presence === "closed");
  const counts = aggregateSessionCounts([
    { presence: "live", work: "working", parked: false, inactive: false, revivable: false },
    { presence: "live", work: "idle", parked: true, inactive: false, revivable: false },
    { presence: "attached", work: "idle", parked: false, inactive: true, revivable: false },
    { presence: "closed", work: null, parked: false, inactive: false, revivable: true },
  ]);
  check(
    "aggregateSessionCounts 聚合 live/working/parked/inactive/revivable",
    counts.live === 3 && counts.working === 1 && counts.parked === 1 && counts.inactive === 1 && counts.revivable === 1,
    JSON.stringify(counts),
  );
  check("closedRevivableReasonOf 与 resumeEligibility 同序（no_cwd → no_session_file → empty → inactive）", closedRevivableReasonOf({ id: "x" }) === "no_cwd" && closedRevivableReasonOf({ id: "x", cwd: "/w" }) === "no_session_file" && closedRevivableReasonOf({ id: "x", cwd: "/w", sessionFile: "/w/a", meaningful: false }) === "empty" && closedRevivableReasonOf({ id: "x", cwd: "/w", sessionFile: "/w/a", meaningful: true, inactive: true }) === "inactive");
  check("常量词表：PRESENCE/WORK 字面值冻结", PRESENCE.live === "live" && PRESENCE.attached === "attached" && PRESENCE.external === "external" && PRESENCE.closed === "closed" && WORK.working === "working" && WORK.idle === "idle");
}

// ---------- 4) 阴性控制：真源被改坏 ⇒ 真值表必红 ----------
async function negativeControl(label, mutate) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-state-mut-"));
  try {
    fs.cpSync(SRC, path.join(dir, "src"), { recursive: true });
    fs.copyFileSync(path.join(HERE, "..", "package.json"), path.join(dir, "package.json"));
    const modules = path.join(HERE, "..", "node_modules");
    if (fs.existsSync(modules)) fs.symlinkSync(modules, path.join(dir, "node_modules"), "dir");
    const target = path.join(dir, "src", "session-state.mjs");
    const source = fs.readFileSync(target, "utf8");
    const mutated = mutate(source);
    if (mutated === source) throw new Error(`${label}：变异锚点不命中（实现被改了？）`);
    fs.writeFileSync(target, mutated);
    const mod = await import(pathToFileURL(target).href);
    // 用真值表的代表用例判：变异后只要有一条判据不再成立（= 测试会红），阴控成立。
    const expectations = [
      () => mod.deriveSessionState({ id: "s1", live: true, working: true }).liveness === "active",
      () => mod.deriveSessionState({ id: "s4", live: true, working: false, parked: true, handedOffTo: "c" }).liveness === "inactive",
      () => {
        const st = mod.deriveSessionState({ id: "s8", externalOwnerAlive: true, cwd: "/w", sessionFile: "/w/s8.jsonl", meaningful: true });
        return st.presence === "external" && st.revivableReason === "external_owner";
      },
    ];
    const survivors = expectations.filter((fn) => fn()).length;
    check(`阴控：${label} ⇒ 真值表至少一条必红（当前剩余 ${survivors}/3）`, survivors < expectations.length, `survivors=${survivors}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

await negativeControl("删 active 分支", (src) => {
  const anchor = 'if (isLive && work === WORK.working) liveness = LIVENESS.active;';
  return src.includes(anchor) ? src.replace(anchor, 'if (false) liveness = LIVENESS.active;') : src;
});
await negativeControl("删 handedOffTo 例外", (src) => {
  const anchor = 'else if (handoff !== null || presence === PRESENCE.closed) liveness = LIVENESS.inactive;';
  return src.includes(anchor) ? src.replace(anchor, 'else if (presence === PRESENCE.closed) liveness = LIVENESS.inactive;') : src;
});
await negativeControl("externalOwnerAlive 注入置 false", (src) => {
  const anchor = ': externalOwnerAlive === true\n      ? PRESENCE.external';
  return src.includes(anchor) ? src.replace(anchor, ': false\n      ? PRESENCE.external') : src;
});

// ---------- 5) 接线锚点：server 的 livenessFor 已改调唯一投影（不另写一套） ----------
{
  const serverSrc = fs.readFileSync(path.join(SRC, "server.mjs"), "utf8");
  check(
    "server.mjs#livenessFor 改调唯一投影（sessionStateOfLive → deriveSessionState）",
    /const livenessFor = \(snap, sessionObj = null\) => sessionStateOfLive\(snap, sessionObj, null\)\.liveness;/.test(serverSrc) && /deriveSessionState\(\{/.test(serverSrc),
  );
  const adminSrc = fs.readFileSync(path.join(SRC, "admin.mjs"), "utf8");
  check("admin.mjs#liveSessionDetails 改调唯一投影", /liveSessionDetails\(\)[\s\S]{0,2000}?deriveSessionState\(\{/.test(adminSrc));
}

console.log(failures === 0 ? "\nSESSION-STATE: PASS" : `\nSESSION-STATE: FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
