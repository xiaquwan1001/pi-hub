#!/usr/bin/env node
/**
 * 跨仓夹具（keepalive-impl-r1 H-5）：hub 侧消费与 plugin 同份 JSON 样本。
 *
 * 真源：`session-keepalive-align-r2/DECISIONS-R2.md` Q1/Q4/Q5/Q6/Q10 + `IMPL-PLAN.md` H-5。
 * 样本落盘在 `test/fixtures/keepalive-r2/**`（与 plugin P-7 约定同份 JSON；两仓各存一份，
 * 不跨仓相对路径依赖）：
 *   - `waiting/by-session/<sid>.json`：离线/跨进程持久等待箱（Q1 新增双轨的 by-session 轨）；
 *   - `waiting/<pid>.json`：在线 pid 投影信封（pid+procStart+sessionId 身份核对）；
 *   - `pending/<sid>/<id>.json`：`--queue-if-offline` 落盘的离线队列件（Q2/Q6）；
 *   - `outbox/outbox-rows.json`：taskboard notify outbox 行（`notify.deferred` 封存，Q2）；
 *   - 坏件样本：坏 JSON / 缺 source / 缺 ref / 过期 / 身份不符 / H3 `waiting:true+expectWake:[]`；
 *   - 旧源 `subagent`：Q6 收窄词表后 hub 读侧仍接受旧三源输入。
 *
 * 本脚本做四件事：
 *   ① 夹具完整性：`manifest.json#samples` 的 sha256 与盘上文件逐一一致（`--print-hashes` 打印哈希表）；
 *      并自动探测 plugin P-7 夹具目录（`~/pi-plugins/pi-auto-core/test/fixtures/keepalive-r2`、agent-utility 新布局 `.../pi-plugins/self/pi-auto-unified/pi-auto-core/test/fixtures/keepalive-r2`，或 env
 *      `PI_HUB_KEEPALIVE_PLUGIN_FIXTURES`），对 plugin `manifest.mirrorForH5` 全量 19 文件逐字节比对
 *      sha256（两仓真正同份；目录确实不存在时只打印 SKIP）；
 *   ② 跨样本一致（镜像 plugin 样本）：pending 件 id / toSessionId / ts 与 by-session waiting 条目同源，
 *      waiting deadline=ts+7d（Q6 mailbox 口径），outbox 行/封存行字段与 waiting/session 对齐，
 *      mailbox-send queued stdout 同 id，重复 pending 件按 (sessionId,id) 去重；
 *   ③ hub 读侧容错：缺 source 丢弃、旧源 `subagent` 接受；
 *   ④ 表驱动（`manifest.cases[]`）：每行期望 `{parked,liveness,reap,waiting,expectWakeCount}`，
 *      用 H-1 的 `parkedStateOf`/`activeExpectWakeOf`/`isRowParked` + `deriveSessionState` + `Registry.reap`
 *      四条口径同时断言（展示与回收同口径）；`waiting`/`expectWakeCount` 取 Q10 冻结语义
 *      （有效 expectWake 条目数，不暴露 ref/deadline）。
 *
 * 为什么用例时间可复现：样本文件里的 ISO 时间固定锚在 `manifest.anchor`（哈希稳定）；
 * 脚本按 `now - anchor` 平移条目时间后交给 hub helper/Registry（Registry 内部用真实 Date.now()），
 * 因此同一份样本在任何日期运行语义一致（正样本保留、过期/坏件 fail-open 可回收）。
 *
 * `--selftest`（阴性控制）：复制 `src/` 做定点变异（删 keepAlive 优先 / 删 waiting 豁免 /
 * 删未来唤醒短路 / stale 阈值不归零 / `WAITING_GRACE_MS` 默认改 5min）后重跑本脚本，必红并命中对应 case。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SELF), "..");
const SELFTEST = process.argv.includes("--selftest");
const PRINT_HASHES = process.argv.includes("--print-hashes");
const SRC_DIR = process.env.PI_HUB_KEEPALIVE_SRC ? path.resolve(process.env.PI_HUB_KEEPALIVE_SRC) : path.join(REPO, "src");
const FIXTURES = path.join(REPO, "test", "fixtures", "keepalive-r2");
const PLUGIN_FIXTURE_CANDIDATES = [
  process.env.PI_HUB_KEEPALIVE_PLUGIN_FIXTURES,
  path.join(process.env.HOME ?? "", "pi-plugins", "pi-auto-core", "test", "fixtures", "keepalive-r2"),
  path.join(process.env.HOME ?? "", "pi-plugins", ".pi", "plans", "next-round-20261220", "evidence", "fixtures", "keepalive-r2"),
  path.join(process.env.HOME ?? "", "agent-utility", "pi-related", "pi-plugins", "self", "pi-auto-unified", "pi-auto-core", "test", "fixtures", "keepalive-r2"),
  path.join(process.env.HOME ?? "", "agent-extras", "agent-plugins", "self", "pi-plugins", "pi-auto-core", "test", "fixtures", "keepalive-r2"),
].filter(Boolean);
const PLUGIN_FIXTURES =
  PLUGIN_FIXTURE_CANDIDATES.find((dir) => fs.existsSync(path.join(dir, "manifest.json"))) ?? null;
delete process.env.PI_SUBAGENT_CHILD;

function replaceOnce(src, find, replace, label) {
  if (src.split(find).length !== 2) throw new Error(`坏样本锚点不唯一/不存在：${label} ← ${JSON.stringify(find)}`);
  return src.replace(find, replace);
}

if (SELFTEST) {
  const base = fs.mkdtempSync(path.join(REPO, ".tmp-tests-keepalive-crossrepo-selftest-"));
  const MUTANTS = [
    {
      name: "keepalive-not-priority",
      expect: "FAIL by-session-keepalive-stale-waiting",
      file: "auto-status.mjs",
      apply: (t) =>
        replaceOnce(
          t,
          "  return STRATEGY.parkedStateOf(detail, now, args);",
          "  return STRATEGY.parkedStateOf(detail && typeof detail === 'object' ? { ...detail, keepAlive: false } : detail, now, args); /* mutated */",
          "auto-status keepAlive priority",
        ),
    },
    {
      name: "waiting-not-exempt",
      expect: "FAIL by-session-fixture-valid-mailbox-taskboard",
      file: "auto-status.mjs",
      apply: (t) =>
        replaceOnce(
          t,
          "  return STRATEGY.parkedStateOf(detail, now, args);",
          "  return STRATEGY.parkedStateOf(detail && typeof detail === 'object' ? { ...detail, expectWake: [] } : detail, now, args); /* mutated */",
          "auto-status waiting exempt",
        ),
    },
    {
      name: "future-wake-not-exempt",
      expect: "FAIL by-session-future-timer-with-stale-waiting",
      file: "auto-status.mjs",
      apply: (t) =>
        replaceOnce(
          t,
          "  return STRATEGY.parkedStateOf(detail, now, args);",
          "  const state = STRATEGY.parkedStateOf(detail, now, args); return detail && typeof detail === 'object' && (detail.pendingTimers > 0 || detail.pendingBg > 0) ? { ...state, parked: false, exempt: false, thresholdOverride: 0 } : state; /* mutated */",
          "auto-status future wake short-circuit",
        ),
    },
    {
      name: "stale-threshold-not-zero",
      expect: "FAIL by-session-stale-deadline",
      file: "auto-status.mjs",
      apply: (t) =>
        replaceOnce(
          t,
          "  return STRATEGY.parkedStateOf(detail, now, args);",
          "  const state = STRATEGY.parkedStateOf(detail, now, args); return state.staleWaiting || state.staleParked ? { ...state, thresholdOverride: args.offIdleMs } : state; /* mutated */",
          "auto-status stale threshold override",
        ),
    },
    {
      name: "waiting-grace-default-5min",
      expect: "FAIL by-session-null-deadline-within-grace",
      file: "config.mjs",
      apply: (t) =>
        replaceOnce(
          t,
          "export const WAITING_GRACE_MS = Number(process.env.PI_HUB_WAITING_GRACE_MS || 30 * 60 * 1000);",
          "export const WAITING_GRACE_MS = Number(process.env.PI_HUB_WAITING_GRACE_MS || 5 * 60 * 1000);",
          "config WAITING_GRACE_MS default",
        ),
    },
  ];
  let bad = 0;
  try {
    for (const [index, mutant] of MUTANTS.entries()) {
      const runDir = path.join(base, `mutant-${index}`);
      const copy = path.join(runDir, "src");
      fs.mkdirSync(copy, { recursive: true });
      fs.copyFileSync(path.join(REPO, "package.json"), path.join(runDir, "package.json"));
      for (const f of fs.readdirSync(SRC_DIR)) {
        if (!f.endsWith(".mjs")) continue;
        let text = fs.readFileSync(path.join(SRC_DIR, f), "utf8");
        if (f === mutant.file) text = mutant.apply(text);
        fs.writeFileSync(path.join(copy, f), text);
      }
      fs.cpSync(path.join(SRC_DIR, "plugin-boundary"), path.join(copy, "plugin-boundary"), { recursive: true });
      const res = spawnSync(process.execPath, [SELF], {
        env: { ...process.env, PI_HUB_KEEPALIVE_SRC: copy },
        encoding: "utf8",
        timeout: 300_000,
      });
      const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
      const red = res.status !== 0 && out.includes(mutant.expect);
      if (!red) bad++;
      console.log(`${red ? "PASS" : "FAIL"} selftest:${mutant.name}（坏实现必须判红并命中「${mutant.expect}」） rc=${res.status}`);
      if (!red) console.log(out.split("\n").slice(-12).join("\n"));
    }
  } finally {
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch {}
  }
  process.exit(bad ? 1 : 0);
}

import "./_isolate.mjs";

const config = await import(pathToFileURL(path.join(SRC_DIR, "config.mjs")).href);
const { normalizeAutoDetail, activeExpectWakeOf, parkedStateOf, isRowParked, wakeTimesOf } = await import(
  pathToFileURL(path.join(SRC_DIR, "auto-status.mjs")).href
);
const { Registry } = await import(pathToFileURL(path.join(SRC_DIR, "registry.mjs")).href);
const { deriveSessionState } = await import(pathToFileURL(path.join(SRC_DIR, "session-state.mjs")).href);

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const manifest = JSON.parse(fs.readFileSync(path.join(FIXTURES, "manifest.json"), "utf8"));
const ANCHOR_MS = Date.parse(manifest.anchor);
if (!Number.isFinite(ANCHOR_MS)) throw new Error(`manifest.anchor 不可解析：${manifest.anchor}`);
const now = Date.now();
const DELTA_MS = now - ANCHOR_MS;
const shiftIso = (v) => {
  if (typeof v !== "string" || !v) return v;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms + DELTA_MS).toISOString() : v;
};
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

function walkFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}
const relOf = (full) => path.relative(FIXTURES, full).split(path.sep).join("/");

// ---------- ① 夹具完整性 / 哈希记录 ----------
{
  const actual = walkFiles(FIXTURES)
    .map(relOf)
    .filter((rel) => rel !== "manifest.json" && rel !== "README.md")
    .sort();
  const listed = Object.keys(manifest.samples).sort();
  check(
    "fixtures 清单：盘上样本与 manifest.samples 一一对应（无漏记/多记）",
    JSON.stringify(actual) === JSON.stringify(listed),
    `on-disk=${actual.length} listed=${listed.length}`,
  );
  let mismatched = [];
  for (const rel of listed) {
    const full = path.join(FIXTURES, rel);
    const digest = fs.existsSync(full) ? sha256(fs.readFileSync(full)) : "<missing>";
    if (digest !== manifest.samples[rel]) mismatched.push(`${rel}: want ${manifest.samples[rel]} got ${digest}`);
    if (PRINT_HASHES) console.log(`sha256 ${digest} ${rel}`);
  }
  check("fixtures hash：sha256 与 manifest.samples 全部一致", mismatched.length === 0, mismatched.join("; ") || `${listed.length} files`);

  // 与 plugin P-7 同份 JSON 校验：自动探测 plugin 夹具目录，逐字节对拍 mirrorForH5 全量文件
  const hubMirror = Array.isArray(manifest.mirrorForH5) ? manifest.mirrorForH5 : [];
  if (PLUGIN_FIXTURES) {
    const pluginManifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_FIXTURES, "manifest.json"), "utf8"));
    const pluginMirror = Array.isArray(pluginManifest.mirrorForH5) ? pluginManifest.mirrorForH5 : [];
    check(
      "fixtures 镜像集：hub manifest.mirrorForH5 与 plugin manifest.mirrorForH5 同一清单",
      JSON.stringify([...hubMirror].sort()) === JSON.stringify([...pluginMirror].sort()),
      `hub=${hubMirror.length} plugin=${pluginMirror.length} dir=${PLUGIN_FIXTURES}`,
    );
    const compared = [];
    const diffs = [];
    for (const rel of pluginMirror) {
      const hubFile = path.join(FIXTURES, rel);
      const pluginFile = path.join(PLUGIN_FIXTURES, rel);
      if (!fs.existsSync(hubFile)) {
        diffs.push(`${rel}: 缺 hub 文件`);
        continue;
      }
      if (!fs.existsSync(pluginFile)) {
        diffs.push(`${rel}: 缺 plugin 文件`);
        continue;
      }
      const hubDigest = sha256(fs.readFileSync(hubFile));
      const pluginDigest = sha256(fs.readFileSync(pluginFile));
      compared.push(rel);
      if (hubDigest !== pluginDigest) diffs.push(`${rel}: hub=${hubDigest} plugin=${pluginDigest}`);
      if (pluginManifest.sha256 && pluginManifest.sha256[rel] && pluginManifest.sha256[rel] !== pluginDigest) {
        diffs.push(`${rel}: plugin manifest sha256 不符`);
      }
      if (manifest.samples[rel] !== pluginDigest) diffs.push(`${rel}: hub manifest.samples 与 plugin sha256 不符`);
    }
    check(
      `fixtures 同份 hash：与 plugin P-7 夹具逐字节一致（mirrorForH5 ${pluginMirror.length} 文件）`,
      diffs.length === 0 && compared.length === pluginMirror.length,
      diffs.join("; ") || `${compared.length}/${pluginMirror.length} mirror files identical`,
    );
  } else {
    console.log(`SKIP fixtures 同份 hash：未找到 plugin P-7 夹具目录（candidates=${PLUGIN_FIXTURE_CANDIDATES.join(", ")}）`);
  }
}

// ---------- ② 跨样本一致（pending ↔ waiting ↔ outbox ↔ stdout；镜像 plugin 样本） ----------
{
  const waitingValid = JSON.parse(fs.readFileSync(path.join(FIXTURES, "waiting/by-session/sess-fixture-1.json"), "utf8"));
  const pending = JSON.parse(fs.readFileSync(path.join(FIXTURES, "pending/sess-fixture-1/msg-1.json"), "utf8"));
  const row = JSON.parse(fs.readFileSync(path.join(FIXTURES, "outbox/row.json"), "utf8"));
  const sealed = JSON.parse(fs.readFileSync(path.join(FIXTURES, "outbox/row-sealed.json"), "utf8"));
  const queuedStdout = fs.readFileSync(path.join(FIXTURES, "mailbox-send/queued.stdout.txt"), "utf8").trim();
  const onlineStdout = fs.readFileSync(path.join(FIXTURES, "mailbox-send/online.stdout.txt"), "utf8").trim();
  const mailboxEntry = waitingValid.entries.find((e) => e.source === "mailbox");
  const taskboardEntry = waitingValid.entries.find((e) => e.source === "taskboard");

  check(
    "交叉一致：waiting mailbox(ref/since/deadline) ↔ pending(id/toSessionId/ts) 同源（mailbox deadline=queuedAt+7d，Q6 口径）",
    Boolean(mailboxEntry) &&
      mailboxEntry.ref === pending.id &&
      pending.toSessionId === waitingValid.sessionId &&
      mailboxEntry.since === pending.ts &&
      ParseIso(mailboxEntry.deadline) === ParseIso(pending.ts) + 7 * 24 * 60 * 60 * 1000,
    JSON.stringify({ waiting: mailboxEntry, pending: { id: pending.id, ts: pending.ts, toSessionId: pending.toSessionId } }),
  );
  check(
    "交叉一致：pending 正样本字段与 taskboard/session 对齐",
    pending.id === "msg-1" &&
      pending.toSessionId === "sess-fixture-1" &&
      pending.from === "taskboard" &&
      pending.deliverAs === "followUp" &&
      typeof pending.text === "string" &&
      pending.text === row.payload,
    JSON.stringify(pending),
  );

  const requiredCols = [
    "id",
    "message_id",
    "task_id",
    "board",
    "attempt",
    "event",
    "target_kind",
    "target_value",
    "payload",
    "attempts",
    "next_retry_at",
    "deadline",
    "created_at",
    "last_error",
  ];
  check(
    "交叉一致：outbox row.json（notify_outbox 行）列齐全、message_id/target_value/task_id 与 waiting 对齐、退避 15s/deadline 30min",
    requiredCols.every((c) => Object.prototype.hasOwnProperty.call(row, c)) &&
      row.event === "done" &&
      row.target_kind === "session" &&
      row.target_value === waitingValid.sessionId &&
      row.task_id === taskboardEntry?.ref &&
      row.message_id === "taskboard:task-1:1:done:v2" &&
      ParseIso(row.next_retry_at) - ParseIso(row.created_at) === 15_000 &&
      ParseIso(row.deadline) - ParseIso(row.created_at) === 30 * 60_000,
    JSON.stringify(row),
  );
  check(
    "交叉一致：outbox row-sealed.json（notify.deferred 封存）next_retry_at 哨兵=9999-12-31T23:59:59.999Z、last_error=sealed:deferred",
    requiredCols.every((c) => Object.prototype.hasOwnProperty.call(sealed, c)) &&
      sealed.next_retry_at === "9999-12-31T23:59:59.999Z" &&
      sealed.last_error === "sealed:deferred" &&
      sealed.attempts === 2 &&
      ParseIso(sealed.next_retry_at) > ParseIso(sealed.deadline),
    JSON.stringify(sealed),
  );

  const queuedLine = /^queued id=(\S+) session=(\S+) file=(\S+)$/.exec(queuedStdout);
  check(
    "交叉一致：mailbox-send queued stdout 回执 id/session/file 与 pending 一致",
    Boolean(queuedLine) &&
      queuedLine[1] === pending.id &&
      queuedLine[2] === pending.toSessionId &&
      queuedLine[3].endsWith(`/pending/${pending.toSessionId}/${pending.id}.json`),
    queuedStdout,
  );
  check("负样本：mailbox-send online stdout 无 queued 行（parseQueuedReceipt 返回 null）", !/^queued\b/m.test(onlineStdout), onlineStdout);

  let badJsonParsed = true;
  try {
    JSON.parse(fs.readFileSync(path.join(FIXTURES, "pending/sess-fixture-1/msg-bad-json.json"), "utf8"));
  } catch {
    badJsonParsed = false;
  }
  check("坏件样本：pending msg-bad-json.json 故意不可解析（drain 遇坏件跳过，GC 7d 清）", badJsonParsed === false);
  let waitingBadJsonParsed = true;
  try {
    JSON.parse(fs.readFileSync(path.join(FIXTURES, "waiting/by-session/sess-bad-json.json"), "utf8"));
  } catch {
    waitingBadJsonParsed = false;
  }
  check("坏件样本：waiting sess-bad-json.json 故意不可解析", waitingBadJsonParsed === false);

  const pendingIds = [];
  for (const name of fs.readdirSync(path.join(FIXTURES, "pending/sess-fixture-1")).sort()) {
    if (!name.endsWith(".json")) continue;
    try {
      const msg = JSON.parse(fs.readFileSync(path.join(FIXTURES, "pending/sess-fixture-1", name), "utf8"));
      if (msg && typeof msg === "object" && typeof msg.id === "string") pendingIds.push(`${msg.toSessionId}\u0000${msg.id}`);
    } catch {
      /* 坏样本被跳过 */
    }
  }
  check(
    "重复样本：pending msg-dup.json + msg-dup-copy.json 同 (sessionId,id)，可解析 3 件去重剩 2",
    pendingIds.length === 3 && new Set(pendingIds).size === 2,
    JSON.stringify(pendingIds),
  );
}

function ParseIso(v) {
  const ms = Date.parse(String(v ?? ""));
  return Number.isFinite(ms) ? ms : NaN;
}

// ---------- ③ hub 读侧容错（缺 source 丢弃 / 旧源 subagent 接受） ----------
{
  const missingSource = normalizeAutoDetail({
    found: true,
    waiting: true,
    expectWake: [{ ref: "msg-x", since: shiftIso("2026-12-20T11:59:00.000Z"), deadline: shiftIso("2026-12-20T12:20:00.000Z") }],
  });
  check(
    "hub 读侧容错：缺 source 条目被 normalizeExpectWake 丢弃（fail-open expectWake=[]，不参与判活）",
    missingSource.expectWake.length === 0 && missingSource.parked === false && activeExpectWakeOf(missingSource, now).length === 0,
    JSON.stringify({ expectWake: missingSource.expectWake, parked: missingSource.parked }),
  );
  const legacySource = normalizeAutoDetail({
    found: true,
    waiting: true,
    expectWake: [{ source: "subagent", ref: "sub-1", since: shiftIso("2026-12-20T11:59:00.000Z"), deadline: shiftIso("2026-12-20T12:15:00.000Z") }],
  });
  check(
    "旧源回归：hub 读侧仍接受 `subagent` 条目（Q6：词表收窄但读侧容错，不校验词表）",
    legacySource.expectWake.length === 1 &&
      legacySource.expectWake[0].source === "subagent" &&
      activeExpectWakeOf(legacySource, now).length === 1 &&
      parkedStateOf(legacySource, now).parked === true,
    JSON.stringify(legacySource.expectWake),
  );
}

// ---------- ④ 表驱动：样本 → contract 视图 → hub helper/deriveSessionState/reaper ----------
function frozenEntries(diskEntries) {
  // 冻结形状（DECISIONS-R2 Q1 验收判据①）：坏 JSON/缺 source/ref 丢弃；旧源 `subagent` 读侧仍接受（Q6）；
  // 时间字段按 anchor→now 平移（README「锚点平移」）。
  const out = [];
  if (!Array.isArray(diskEntries)) return out;
  for (const raw of diskEntries) {
    if (!raw || typeof raw !== "object") continue;
    const source = typeof raw.source === "string" ? raw.source.trim() : "";
    const ref = typeof raw.ref === "string" ? raw.ref.trim() : "";
    if (!source || !ref) continue;
    const since = shiftIso(typeof raw.since === "string" ? raw.since : "");
    const deadline = raw.deadline === null || raw.deadline === undefined || raw.deadline === "" ? null : shiftIso(String(raw.deadline));
    out.push({ source, ref, since, deadline });
  }
  return out;
}

function contractViewOf(def) {
  const session = def.session ?? {};
  const contract = def.contract ?? {};
  let entries = [];
  let invalidReason = null;
  if (def.sample) {
    const raw = fs.readFileSync(path.join(FIXTURES, def.sample), "utf8");
    let disk = null;
    try {
      disk = JSON.parse(raw);
    } catch {
      invalidReason = "bad-json";
    }
    if (!invalidReason) {
      if (!disk || typeof disk !== "object" || Array.isArray(disk)) invalidReason = "bad-shape";
      else if (def.kind === "waiting-by-session") {
        if (Number(disk.contractVersion) !== 3) invalidReason = "contract-version";
        else if (disk.sessionId !== session.id) invalidReason = "session-mismatch";
        else entries = frozenEntries(disk.entries);
      } else if (def.kind === "waiting-pid") {
        if (Number(disk.contractVersion) !== 3) invalidReason = "contract-version";
        else if (Number(disk.pid) !== session.pid) invalidReason = "pid-mismatch";
        else if (disk.procStart !== session.procStart) invalidReason = "procstart-mismatch";
        else if (disk.sessionId !== session.id) invalidReason = "session-mismatch";
        else entries = frozenEntries(disk.entries);
      } else {
        invalidReason = `unknown-kind(${def.kind})`;
      }
    }
  }
  const result = {
    found: true,
    parked: false,
    keepAlive: session.keepAlive === true,
    pendingTimers: Number.isFinite(contract.pendingTimers) ? contract.pendingTimers : 0,
    pendingBg: Number.isFinite(contract.pendingBg) ? contract.pendingBg : 0,
    waiting: typeof contract.waiting === "boolean" ? contract.waiting : entries.length > 0,
    inactive: false,
    nextWakeAt: contract.nextWakeAt ? shiftIso(contract.nextWakeAt) : null,
    timerDueAts: Array.isArray(contract.timerDueAts) ? contract.timerDueAts.map(shiftIso) : [],
    bgDeadlines: Array.isArray(contract.bgDeadlines) ? contract.bgDeadlines.map(shiftIso) : [],
    expectWake: entries,
  };
  return { result, invalidReason };
}

function makeStub({ id, pid, cwd, idleMsAgoMs }) {
  return {
    id,
    pid,
    cwd,
    state: { status: "idle", isStreaming: false, isCompacting: false },
    activeTools: new Map(),
    lastActivity: now - idleMsAgoMs,
    closed: false,
    stops: [],
    snapshot() {
      return { id: this.id, pid: this.pid, cwd: this.cwd, status: this.state.status, isStreaming: this.state.isStreaming, isCompacting: this.state.isCompacting };
    },
    stop(reason = "stop") {
      this.stops.push(reason);
      this.closed = true;
      this.onClose?.();
    },
  };
}

// ---------- ③' 配置默认值锁定（manifest.grace 记录冻结默认） ----------
{
  check(
    "config-defaults：WAITING_GRACE_MS/PARKED_GRACE_MS/OFF_IDLE_MS 与 manifest.grace 一致（30min/5min/30s）",
    config.WAITING_GRACE_MS === manifest.grace.waitingGraceMs &&
      config.PARKED_GRACE_MS === manifest.grace.parkedGraceMs &&
      config.OFF_IDLE_MS === manifest.grace.offIdleMs,
    JSON.stringify({ waiting: config.WAITING_GRACE_MS, parked: config.PARKED_GRACE_MS, off: config.OFF_IDLE_MS }),
  );
}

for (const def of manifest.cases) {
  const { result, invalidReason } = contractViewOf(def);
  const detail = normalizeAutoDetail(result);
  const session = def.session ?? {};

  // 展示与回收共用的唯一判据（默认 config 阈值，createHubServer 不注入时的线上口径）
  const state = parkedStateOf(detail, now);
  const impl = { status: "ok", available: detail.available !== false, detail: () => detail };
  const row = { id: session.id, pid: session.pid, cwd: session.cwd ?? "/w", live: true };
  const rowParked = isRowParked(row, now, impl);
  const derived = deriveSessionState({ id: session.id, live: true, working: false, parked: rowParked, inactive: false, handedOffTo: null });

  // Q10 冻结观测语义：waiting = 有效 expectWake 条目 > 0；expectWakeCount = 有效条目数
  const activeEntries = activeExpectWakeOf(detail, now);
  const waiting = activeEntries.length > 0;
  const expectWakeCount = activeEntries.length;

  // reaper：与展示同口径（Registry.reap 用真实 Date.now()）
  const stub = makeStub({ id: session.id, pid: session.pid ?? 424242, cwd: session.cwd ?? "/w", idleMsAgoMs: session.idleMsAgoMs ?? 0 });
  const registry = new Registry({
    log: () => {},
    autoDetail: () => detail,
  });
  registry.live.set(stub.id, stub);
  stub.onClose = () => registry.live.delete(stub.id);
  const reaped = registry.reap(manifest.grace.reapIdleMs);
  const reap = reaped === 1 && !registry.live.has(session.id) ? 1 : 0;

  const actual = { parked: state.parked, liveness: derived.liveness, reap, waiting, expectWakeCount };
  const expected = def.expected;
  const mismatches = [];
  if (actual.parked !== expected.parked) mismatches.push(`parked want=${expected.parked} got=${actual.parked}`);
  if (actual.liveness !== expected.liveness) mismatches.push(`liveness want=${expected.liveness} got=${actual.liveness}`);
  if (actual.reap !== expected.reap) mismatches.push(`reap want=${expected.reap} got=${actual.reap}`);
  if (actual.waiting !== expected.waiting) mismatches.push(`waiting want=${expected.waiting} got=${actual.waiting}`);
  if (actual.expectWakeCount !== expected.expectWakeCount) mismatches.push(`expectWakeCount want=${expected.expectWakeCount} got=${actual.expectWakeCount}`);
  // 展示三处同口径：parkedStateOf.parked == isRowParked == deriveSessionState.parked（无 handedOffTo 时）
  if (state.parked !== rowParked || derived.parked !== rowParked) {
    mismatches.push(`display-mismatch parkedStateOf=${state.parked} isRowParked=${rowParked} derived=${derived.parked}`);
  }
  // 回收同口径：exempt=true 必须不回收；threshold 0 必须回收（idle>0）
  if (state.exempt === true && reap !== 0) mismatches.push(`exempt-but-reaped exempt=true reap=${reap}`);
  // H1：wakeTimesOf 不得混入 expectWake deadline
  const expectDeadlines = new Set(detail.expectWake.filter((e) => e.deadline).map((e) => Date.parse(e.deadline)));
  const mixedWake = wakeTimesOf(detail).some((t) => expectDeadlines.has(t));
  if (mixedWake) mismatches.push("wakeTimesOf-mixed-with-expectWake-deadline");

  const note = invalidReason ? ` (bad=${invalidReason})` : "";
  check(
    `${def.id}${note}`,
    mismatches.length === 0,
    mismatches.length ? mismatches.join("; ") : JSON.stringify({ ...actual, reaped }),
  );
}

if (failures) {
  console.log(`\nKEEPALIVE-CROSSREPO-FIXTURES: FAIL (${failures})`);
  process.exit(1);
}
console.log(`\nKEEPALIVE-CROSSREPO-FIXTURES: PASS (${manifest.cases.length} cases, ${Object.keys(manifest.samples).length} samples)`);
process.exit(0);
