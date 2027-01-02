#!/usr/bin/env node
/**
 * peek-mode-r1（hub 侧）：owner 指针 `mode:"viewer"` = 有人只是**打开着**这份会话 ⇒ 不 spawn。
 *
 * 起点是实测的链：`GET /v1/sessions/:id/events` → `requireLive()` → `registry.open()` → spawn pi。
 * 桌面 TUI 只是 `--resume` 打开一份会话时也会写一份活指针，老 hub 于是把它当 owner：
 * 要么 attach、要么（`mode` 还不存在时）直接抢成两个写者。本测试锁住新契约：
 *   - 活 `mode:"viewer"`：所有 GET 路径**不 spawn**，live-only 路由回既有 `404 not_live`；
 *     `/history`、`/marks`、`/entries`、`/state`、`/sessions/:id` 继续按文件口径可用；
 *   - 写路径（`POST /prompt`）照旧 spawn 抢指针（auto-upgrade），响应只增 `claimed:true`；
 *   - 活 `mode:"owner"` / 没有 `mode` 字段的老指针：行为与改动前完全一致（attach，不 spawn）；
 *   - `ownerConflict`（409 来源）与 `registry.open`（attach 判定）对三种指针给出**同一套**结论；
 *   - 接管后指针 `pid` 会变 ⇒ `viewer` 与「写前判定」都是**现读**指针（本文件 3e/3b 两段锁这条）。
 *
 * `ownerMode` / `livePlan` / `readOwner().mode` 的纯函数单测在 `test/session-owner.mjs`（不在此重复）。
 *
 * 隔离与判活：`_isolate.mjs` + `PI_HUB_*` 全部指到一次性临时目录；「活主人」用**真的活着的 pid**
 * （父进程）+ 真实 `/proc` starttime，所以判活走的是生产代码。指针文件**手写**（不用插件的
 * `tryClaimOwner`）—— 0.5.7 的插件还不写 `mode`，契约靠手写指针覆盖，不等插件。
 * 「有没有 spawn」的判据是假 pi 自己写的 spawn 日志（`test/fixtures/fake-pi.mjs`），不靠猜。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-peek-mode-"));
const SESSIONS = path.join(TMP, "sessions");
const AGENT_DIR = path.join(TMP, "agent");
const SPAWN_LOG = path.join(TMP, "spawn.log");
const FAKE_PI = path.join(ROOT, "test", "fixtures", "fake-pi.mjs");
fs.mkdirSync(SESSIONS, { recursive: true });
fs.mkdirSync(AGENT_DIR, { recursive: true });
fs.writeFileSync(SPAWN_LOG, "");
fs.chmodSync(FAKE_PI, 0o755);

process.env.PI_HUB_CONFIG_DIR = path.join(TMP, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(TMP, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
process.env.PI_HUB_AGENT_DIR = AGENT_DIR;
process.env.PI_MAILBOX_DIR = path.join(TMP, "mailbox");
process.env.PI_HUB_PI_BIN = FAKE_PI;
process.env.FAKE_PI_SPAWN_LOG = SPAWN_LOG;
delete process.env.PI_HUB_ATTACH;
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;

// 必须在任何 `../src/*.mjs` 之前（config.mjs 在 import 期把路径读成常量）。
await import("./_isolate.mjs");

const { writeSessionFixture } = await import("./_isolate.mjs");
const { readOwner, ownerPath, livePlan } = await import("../src/session-owner.mjs");
const { ownerConflict } = await import("../src/pi-session.mjs");
const core = await import("pi-session-integrity/core");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

/** 真的活着的 pid（父进程 = 跑测试的 node 的父），用它扮演「桌面上那个 pi」。 */
const LIVE_PID = process.ppid;
/** TRUE starttime 必须来自生产判活用的同一份 `/proc`（core.procStartTime），否则判活会走到 mismatch。 */
const LIVE_START = core.procStartTime(LIVE_PID);
/** 第二个真活着的 pid：扮演「接管后的新持有者」（pid 必须真的活着，不然被当成死指针）。 */
const OTHER = spawn("sleep", ["300"], { stdio: "ignore" });
const OTHER_PID = OTHER.pid;
const OTHER_START = core.procStartTime(OTHER_PID);

/**
 * 手写一份 owner 指针（字段表照 `pi-session-integrity` 的 `owners/<key>.owner.json`）。
 * `mode` 传 `undefined` 就不写这个字段（= 0.5.x 老指针，向后兼容用例）。
 */
function writePointer(file, { mode, pid = LIVE_PID, startTime = LIVE_START, beatMs = 0 } = {}) {
  const pointer = ownerPath(file);
  fs.mkdirSync(path.dirname(pointer), { recursive: true });
  const record = {
    // 字段表只有一份真源（`OWNER_VERSION` / `v`）；写错版本字段 ⇒ core 判「不认识这份指针」= 不活。
    v: core.OWNER_VERSION,
    pid,
    startTime: String(startTime),
    sessionFile: file,
    cwd: path.dirname(file),
    token: "fixture-token",
    updatedAt: new Date(Date.now() - beatMs).toISOString(),
  };
  if (mode !== undefined) record.mode = mode;
  fs.writeFileSync(pointer, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
}

const spawnCount = () => fs.readFileSync(SPAWN_LOG, "utf8").split("\n").filter(Boolean).length;

/**
 * 收尾：只杀**本测试自己 spawn 出来的**假 pi（spawn 日志里的 pid，且 `/proc/<pid>/cmdline` 仍指向
 * `fake-pi.mjs` —— 双校之后才发信号，pid 被复用时不会误杀别人的进程）。
 * 为什么要它：`hub.close()` 停不掉一个 start 还没跑完的会话，留下的假 pi 会抱着 stdin 不放。
 */
function reapFakePis() {
  const pids = fs.readFileSync(SPAWN_LOG, "utf8").split("\n").filter(Boolean).map(Number);
  for (const pid of pids) {
    try {
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      if (!cmdline.includes("fake-pi.mjs")) continue;
      process.kill(pid, "SIGTERM");
    } catch {
      // 已经退出：正好
    }
  }
}

// ---------- 2) 两处判据同源（源码级 + 行为级）----------
{
  const src = (name) => fs.readFileSync(path.join(ROOT, "src", name), "utf8");
  check(
    "同源（源码）：pi-session.mjs 与 registry.mjs 都调同一个 livePlan()",
    src("pi-session.mjs").includes("livePlan(") && src("registry.mjs").includes("livePlan("),
  );
  // 行为级：`ownerConflict`（409 来源）与 attach 判定必须对同一份指针给出互相自洽的结论。
  const file = writeSessionFixture("peek-same-source", TMP);
  const cases = [
    ["mode=owner", { mode: "owner" }],
    ["mode=viewer", { mode: "viewer" }],
    ["无 mode 字段", { mode: undefined }],
  ];
  const { Registry } = await import("../src/registry.mjs");
  for (const [label, patch] of cases) {
    writePointer(file, patch);
    const attached = await new Registry({
      log: () => {},
      createSession: (opts) => ({ opts, mode: undefined, async start() {}, stop() {}, closed: false }),
    }).open({ id: `same-${label}`, cwd: TMP, sessionFile: file });
    const conflict = ownerConflict(file) !== null;
    const isAttach = attached.mode === "attached";
    check(`${label}：ownerConflict 与 attach 判定同源（冲突 ⇔ attach）`, conflict === isAttach, `conflict=${conflict} attach=${isAttach}`);
  }
  check("mode=viewer：写保护不冲突（写 = auto-upgrade，不是 409）", (() => { writePointer(file, { mode: "viewer" }); return ownerConflict(file) === null; })());
}

// ---------- 3) 真服务端：viewer 指针下 GET 一律不 spawn ----------
const { createHubServer } = await import("../src/server.mjs");
const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };
const req = async (method, pathname, body, timeoutMs = 15_000) => {
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: { ...auth, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    // 任何一条请求最多等 15s：SSE 会永不返回，静默挂住比红更糟。
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
};
const liveIds = async () => (await req("GET", "/v1/sessions?live=1")).body;

/**
 * 只要状态码（SSE 端点会一直挂着不结束，`req()` 的 `res.text()` 会等满 15 s 再抛 TimeoutError）。
 * 读到响应头就 abort，判据只需要「服务端接受了这次连接」。
 */
const statusOnly = async (method, pathname) => {
  const ctl = new AbortController();
  try {
    const res = await fetch(`${base}${pathname}`, { method, headers: auth, signal: ctl.signal });
    return res.status;
  } finally {
    ctl.abort();
  }
};

try {
  // 全局前置：MAX_LIVE 抬到 8。默认 3 会被 3a–3e 的会话用完，之后任何「应当 spawn」的判据都会变成
  // `429 too_many_live`（本机偶然没满、CI 上直接红）：抬到 8 后这些断言才真的在测 spawn 语义。
  {
    const raised = await req("POST", "/v1/settings", { maxLive: 8 });
    if (raised.status !== 200 || raised.body?.effective?.value !== 8) {
      check("前置：MAX_LIVE 抬到 8", false, `${raised.status} ${JSON.stringify(raised.body?.effective)}`);
    }
  }
  // ---- 3a) 活 viewer：读路径全绿、一条都不 spawn ----
  const viewerFile = writeSessionFixture("peek-viewer-live", TMP, "桌面只是打开着这份会话");
  writePointer(viewerFile, { mode: "viewer" });
  const id = "peek-viewer-live";
  const spawnsBefore = spawnCount();

  {
    const { status, body } = await req("GET", `/v1/sessions/${id}`);
    check("detail：200 且带 viewer:{pid,alive,mode}", status === 200 && body.viewer?.pid === LIVE_PID && body.viewer?.alive === true && body.viewer?.mode === "viewer", JSON.stringify(body.viewer));
    check("detail：viewer 指针下 live=false（详情不 attach 也不 spawn）", body.live === false, String(body.live));
    check("detail：viewer 不得标 ownerUnavailable（判据可用且归主已知）", body.ownerUnavailable === undefined, JSON.stringify(body.ownerUnavailable));
  }
  const events = await req("GET", `/v1/sessions/${id}/events`);
  check("GET /events：viewer ⇒ 404 not_live（不 spawn）", events.status === 404 && events.body?.error?.code === "not_live", `${events.status} ${JSON.stringify(events.body)}`);
  const thinking = await req("GET", `/v1/sessions/${id}/thinking`);
  check("GET /thinking：viewer ⇒ 404 not_live（同一条 readOnly 闸门）", thinking.status === 404 && thinking.body?.error?.code === "not_live", `${thinking.status}`);
  {
    const { status, body } = await req("GET", `/v1/sessions/${id}/state`);
    check("GET /state：200 文件口径（live=false，不 spawn）", status === 200 && body.live === false, `${status} live=${body.live}`);
  }
  {
    const { status, body } = await req("GET", `/v1/sessions/${id}/history`);
    check("GET /history：200 且读会话文件（source=file，不 spawn）", status === 200 && body.source === "file" && body.messages.length === 1, `${status} ${body.source}/${body.messages?.length}`);
  }
  {
    const { status, body } = await req("GET", `/v1/sessions/${id}/marks`);
    check("GET /marks：200 且有刻度（不 spawn）", status === 200 && body.total >= 1, `${status} total=${body.total}`);
  }
  {
    const { status, body } = await req("GET", `/v1/sessions/${id}/entries`);
    check(
      "GET /entries：200 读会话文件原始记录（非 live 分支，过滤 session 头行，不 spawn）",
      status === 200 &&
        Array.isArray(body.entries) &&
        body.entries.length === 1 &&
        body.entries[0]?.id === "m-fixture-1" &&
        body.leafId === "m-fixture-1" &&
        body.nextSince === "m-fixture-1",
      `${status} entries=${body.entries?.length} leafId=${body.leafId}`,
    );
  }
  check("以上六个请求之后 spawn 次数不变（硬线：GET 不 spawn）", spawnCount() === spawnsBefore, `${spawnsBefore} → ${spawnCount()}`);
  check("以上六个请求之后 registry 里没有这个会话（live=1 不含它）", !String(JSON.stringify(await liveIds())).includes(id));

  // ---- 3b) 写路径：auto-upgrade（spawn）+ claimed:true ----
  {
    const { status, body } = await req("POST", `/v1/sessions/${id}/prompt`, { text: "从手机发一句" });
    check("POST /prompt：viewer 下照旧 spawn 抢指针（200）", status === 200, `${status} ${JSON.stringify(body)}`);
    check("POST /prompt：成功响应只增 claimed:true", body?.claimed === true, JSON.stringify(body));
    check("POST /prompt：确实 spawn 了一个 pi（auto-upgrade 而不是静默失败）", spawnCount() === spawnsBefore + 1, `${spawnsBefore} → ${spawnCount()}`);
  }
  {
    const { body } = await req("GET", `/v1/sessions/${id}`);
    check("接管之后：detail 的 live=true（写权已在本 hub）", body.live === true, `live=${body.live}`);
    // 真 pi 会在首写时把指针换成自己的 pid + mode:owner（当前 pin 的接管语义）；假 pi 不写指针，
    // 所以这里按它暴露出来的 pid 手写一份 —— 它证明「本 hub 自己的写者不算 viewer」。
    const childPid = body.session?.pid;
    check("接管之后：live 会话暴露出自己的子进程 pid", Number.isInteger(childPid) && childPid > 0, String(childPid));
    writePointer(viewerFile, { mode: "owner", pid: childPid, startTime: core.procStartTime(childPid) });
    const owned = await req("GET", `/v1/sessions/${id}`);
    check("接管之后：指针归本 hub 子进程 ⇒ 不再给 viewer 字段", owned.body.viewer === undefined, JSON.stringify(owned.body.viewer));
    check("接管之后：自有子进程不得标 ownerUnavailable", owned.body.ownerUnavailable === undefined, JSON.stringify(owned.body.ownerUnavailable));
  }
  {
    // 写前判定必须**现读**指针（不许缓存 owner pid）：hub 已经有 live 会话，指针被别人升级成
    // 活 mode:owner ⇒ 下一个写请求就是真冲突 409（而不是拿旧快照里的 viewer 照样写下去）。
    writePointer(viewerFile, { mode: "owner", pid: OTHER_PID, startTime: OTHER_START });
    const before = spawnCount();
    const res = await req("POST", `/v1/sessions/${id}/prompt`, { text: "第二个写者" });
    check("写前现读：指针被别人升成活 owner ⇒ 409 session_locked（不 spawn 新写者）", res.status === 409 && res.body?.error?.code === "session_locked", `${res.status} ${JSON.stringify(res.body)}`);
    check("写前现读：409 时不再额外 spawn", spawnCount() === before, `${before} → ${spawnCount()}`);
  }

  // ---- 3c) 活 owner（显式 mode）/ 老指针（无 mode）：attach，不 spawn ----
  for (const [label, patch, fixture] of [
    ["显式 mode=owner", { mode: "owner" }, "peek-owner-live"],
    ["无 mode 字段（0.5.x 向后兼容）", { mode: undefined }, "peek-legacy-live"],
  ]) {
    const file = writeSessionFixture(fixture, TMP, `夹具：${label}`);
    writePointer(file, patch);
    const before = spawnCount();
    const { status, body } = await req("GET", `/v1/sessions/${fixture}/thinking`);
    check(`${label}：GET /thinking 走 attach ⇒ 200（不 spawn，行为与改动前一致）`, status === 200 && typeof body.level === "string", `${status} ${JSON.stringify(body)}`);
    check(`${label}：attach 不 spawn`, spawnCount() === before, `${before} → ${spawnCount()}`);
    const detail = await req("GET", `/v1/sessions/${fixture}`);
    check(`${label}：detail 的 viewer.mode 如实反映指针`, detail.body.viewer?.mode === "owner", JSON.stringify(detail.body.viewer));
    // 活着 mode:owner 的写路径：attach 转发（202 + claimed，行为与改动前一致）——**不**抢写权。
    const promptRes = await req("POST", `/v1/sessions/${fixture}/prompt`, { text: "桌面在写时手机发" });
    check(
      `${label}：写路径照旧 attach 转发（202 attached，不抢占 owner）`,
      promptRes.status === 202 && promptRes.body?.mode === "attached" && promptRes.body?.claimed === true && spawnCount() === before,
      `${promptRes.status} ${JSON.stringify(promptRes.body)}`,
    );
  }

  // ---- 3d) 死 viewer 指针：可接管（照旧 spawn）----
  {
    const plainFile = writeSessionFixture("peek-no-pointer", TMP, "确认无指针夹具");
    const plainDetail = await req("GET", "/v1/sessions/peek-no-pointer");
    check("确认无指针：detail 不给 viewer/ownerUnavailable（判据可用时仍允许发送启动）", plainDetail.status === 200 && plainDetail.body.viewer === undefined && plainDetail.body.ownerUnavailable === undefined, JSON.stringify({ viewer: plainDetail.body.viewer, ownerUnavailable: plainDetail.body.ownerUnavailable }));
    check("确认无指针夹具仍在（未被读取 spawn）", fs.existsSync(plainFile));
    const file = writeSessionFixture("peek-viewer-dead", TMP, "死指针夹具");
    writePointer(file, { mode: "viewer", pid: 999_999, startTime: "1" });
    const before = spawnCount();
    const { status, body } = await req("GET", `/v1/sessions/peek-viewer-dead/thinking`);
    check("死 viewer 指针：不拦，照旧 spawn（fail-open 到接管）", status === 200 && spawnCount() === before + 1, `${status} spawn=${before}→${spawnCount()}`);
    const detail = await req("GET", `/v1/sessions/peek-viewer-dead`);
    check("死 viewer 指针：detail 不给 viewer 字段（不活就不给）", detail.body.viewer === undefined, JSON.stringify(detail.body.viewer));
  }
  // ---- 3e) 接管后的 pid 变化：`viewer` 必须现读指针，不许用缓存的旧 owner ----------
  // 插件的接管语义（0.6.0 协商版沿用至今）：活 viewer 可被另一进程首写接管，接管后同一份文件里的 pid 会变。
  {
    const file = writeSessionFixture("peek-takeover", TMP, "接管夹具");
    writePointer(file, { mode: "viewer", pid: LIVE_PID, startTime: LIVE_START });
    const before = await req("GET", "/v1/sessions/peek-takeover");
    check("接管前：detail.viewer.pid = 原持有者", before.body.viewer?.pid === LIVE_PID, JSON.stringify(before.body.viewer));
    // 模拟「另一个进程首写接管」：同一路径的指针换成另一个**真的活着**的 pid。
    writePointer(file, { mode: "viewer", pid: OTHER_PID, startTime: OTHER_START });
    const after = await req("GET", "/v1/sessions/peek-takeover");
    check("接管后：detail.viewer.pid 跟着变成新 pid（现读，不是缓存）", after.body.viewer?.pid === OTHER_PID, JSON.stringify(after.body.viewer));
    // 接管进一步变成「真写者」（mode 升级成 owner）：detail 的 mode 跟着变，写路径回到 409。
    writePointer(file, { mode: "owner", pid: OTHER_PID, startTime: OTHER_START });
    const owned = await req("GET", "/v1/sessions/peek-takeover");
    const forwarded = await req("POST", "/v1/sessions/peek-takeover/prompt", { text: "写" });
    check(
      "接管后升 owner：detail.viewer.mode=owner 且写路径回到 attach 转发（不抢写）",
      owned.body.viewer?.mode === "owner" && forwarded.status === 202 && forwarded.body?.mode === "attached",
      `${JSON.stringify(owned.body.viewer)} prompt=${forwarded.status}`,
    );
  }
  // ---- 3f) 指针临界区锁（pi-session-integrity 当前 pin）：锁在 ⇒ 不 spawn，限时后回可重试 409 ----
  // 插件把「首次认领 / 接管」放进 `owners/<key>.lock/` 目录锁里；锁被持有的那几毫秒，读侧看到的是
  // 「暂时没有指针」。hub 若据此 spawn 就会双写 ⇒ 这里锁住「等锁 + 等不到就 409，绝不 spawn」。
  {
    // 前置：把 MAX_LIVE 抬到 8。前面几段已经占满默认上限（3），留着的话「锁被持有 ⇒ 不 spawn」这条
    // 会被 `429 too_many_live` 兜住 ⇒ 把锁守卫删掉也照样 PASS（复核 P2-5：判据假绿）。
    check("锁段：MAX_LIVE 仍是 8（否则 429 会掩蔽「不 spawn」的判别力）", (await req("GET", "/v1/settings")).body?.effective?.value === 8);
    const file = writeSessionFixture("peek-lock-busy", TMP, "锁在的会话");
    const lockDir = ownerPath(file).replace(/\.owner\.json$/, ".lock");
    fs.mkdirSync(lockDir, { recursive: true });
    // 新鲜锁 + 活持有者：不写 holder.json 会被残骸口径判成「无锁」（5 s 龄/死 pid），
    // 那测的就不是「锁被持有」了。holder 用本进程真实 pid + `/proc` starttime。
    fs.writeFileSync(path.join(lockDir, "holder.json"), JSON.stringify({ pid: process.pid, startTime: core.procStartTime(process.pid) }));
    const before = spawnCount();
    const startedAt = Date.now();
    // 短超时（3 s）：守卫一旦被删，`/events` 会真的 spawn 并回 200 SSE（永不结束）——
    // 把那次 TimeoutError 转成一条可读 FAIL，而不是让脚本在 `check` 之前整段崩掉（诊断精度）。
    let res;
    try {
      res = await req("GET", "/v1/sessions/peek-lock-busy/events", undefined, 3000);
    } catch (error) {
      res = { status: `timeout(${error?.name ?? "Error"})`, body: null };
    }
    const elapsed = Date.now() - startedAt;
    check("指针锁被持有：不 spawn（双写窗口被关住）", spawnCount() === before, `${before} → ${spawnCount()}`);
    check("指针锁被持有：限时后回可重试 409 session_locked", res.status === 409 && res.body?.error?.code === "session_locked", `${res.status} ${JSON.stringify(res.body)}`);
    check("指针锁被持有：等待有上限（≈2 s，不无限等）", elapsed >= 1500 && elapsed <= 5000, `${elapsed}ms`);
    fs.rmSync(lockDir, { recursive: true, force: true });
    // 锁释放后（仍无指针）⇒ 正常 spawn：证明上面只是「等一会儿」，不是把会话判死。
    const afterStatus = await statusOnly("GET", "/v1/sessions/peek-lock-busy/events");
    // 锁释放后（仍无指针）⇒ 必须走到**正常的 spawn 路径**：200 + spawn 计数 +1。
    // MAX_LIVE 已在上面前置抬高，`429 too_many_live` 不再是可接受的兜底 —— 那会把这条判据变成假绿。
    // spawn 是异步的（假 pi 落日志要几拍）：轮询到上限 2 s 再判
    for (let i = 0; i < 40 && spawnCount() === before; i++) await new Promise((r) => setTimeout(r, 50));
    check("锁释放后：仍无指针 ⇒ 真的 spawn（200，不再是锁 409 / 不是被 MAX_LIVE 兜住）",
      afterStatus === 200 && spawnCount() === before + 1,
      `status=${afterStatus} spawn=${before}→${spawnCount()}`);
  }
  // ---- 3g) 残骸锁（kill -9 打进临界区 / 锁龄 > 5 s）：当无锁，不许把会话永久判死 ----
  // 口径照 `pi-session-integrity` 的 `staleLock`：hub 不 spawn ⇒ **没有进程会去回收那把锁**，
  // 不判残骸的话每次 requireLive 都等满 2 s 再 409，会话永久 409（自愈路径被自己堵死）。
  {
    const file = writeSessionFixture("peek-lock-stale", TMP, "锁残骸的会话");
    const lockDir = ownerPath(file).replace(/\.owner\.json$/, ".lock");
    fs.mkdirSync(lockDir, { recursive: true });
    // 死持有者（pid 不存在）
    fs.writeFileSync(path.join(lockDir, "holder.json"), JSON.stringify({ pid: 999_999, startTime: "1" }));
    const before = spawnCount();
    const startedAt = Date.now();
    const res = await statusOnly("GET", "/v1/sessions/peek-lock-stale/events");
    const elapsed = Date.now() - startedAt;
    for (let i = 0; i < 40 && spawnCount() === before; i++) await new Promise((r) => setTimeout(r, 50));
    check("残骸锁（持有者 pid 已死）：当无锁 ⇒ 200 spawn，不是 409 session_locked", res === 200 && spawnCount() === before + 1, `status=${res} spawn=${before}→${spawnCount()}`);
    check("残骸锁：不空等 2 s（残骸判定在读锁时就收口）", elapsed < 1200, `${elapsed}ms`);
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
} finally {
  try {
    await hub.close?.();
  } catch {
    /* ignore */
  }
  reapFakePis();
  try {
    OTHER.kill("SIGTERM");
  } catch {
    /* 已经退出：正好 */
  }
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

console.log(failures === 0 ? "PEEK-MODE: OK" : `PEEK-MODE: ${failures} FAILURE(S)`);
assert.equal(failures, 0);
