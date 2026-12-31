#!/usr/bin/env node
/**
 * ui-r10 lane C 的服务端契约（PLAN §2 F2 / F3）：
 *  - F2：`mergedSessions` 里 **live 且未落盘** 的行 `preview` = 该会话首条用户消息（截 160 字）；
 *        live 会话的 `firstUserText` 来自 prompt/follow-up，resume 时从会话文件头部补。
 *  - F3：`mergedSessions` 结果按 `updatedAt` 降序稳定排序（同 timestamp 用 id 兜底）；
 *        未落盘 live 行按内容时间排序，心跳或只读活动不改变位置。
 *
 * 不 spawn pi、不联网：会话库用 `PI_CODING_AGENT_SESSION_DIR` 指到 tmp 现造，
 * live 行直接把假快照塞进 `hub.registry.live`（mergedSessions 只读 `registry.list()`）。
 * 每组断言都带**坏样本自证**：同一断言喂一份故意做坏的样本必须返回红，证明它不是恒真。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-uir10-"));
const SESSIONS = path.join(tmp, "sessions");
const PROJECT = path.join(SESSIONS, "--tmp-proj--");
fs.mkdirSync(PROJECT, { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
delete process.env.PI_HUB_NO_AUTH;

const { createHubServer } = await import("../src/server.mjs");
const { sortSessionRows, readFilePreview, PREVIEW_MAX } = await import("../src/sessions-index.mjs");
const { LiveSession } = await import("../src/pi-session.mjs");

const ID_A = "11111111-1111-4111-8111-111111111111";
const ID_B = "22222222-2222-4222-8222-222222222222";
const ID_LIVE = "33333333-3333-4333-8333-333333333333";

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
/**
 * 坏样本自证：`assertion` 用在真实样本上必须绿、用在 `bad` 上必须红。
 * 两边都打印，红不下来的断言（恒真）当场算失败。
 */
const checkWithBadSample = (name, assertion, good, bad, detail = "") => {
  const goodOk = assertion(good) === true;
  const badOk = assertion(bad) === false;
  check(`${name}（坏样本自证：${badOk ? "红" : "恒真 ✗"}）`, goodOk && badOk, detail);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 造一个会话文件：session 头 + 可选 name + 可选首条用户消息，mtime 由调用方钉死。 */
function writeSession(name, { id, cwd = "/tmp/proj", sessionName = null, firstUser = null, mtimeMs }) {
  const lines = [JSON.stringify({ type: "session", id, cwd, timestamp: new Date(mtimeMs - 60000).toISOString() })];
  if (sessionName) lines.push(JSON.stringify({ type: "session_info", name: sessionName }));
  if (firstUser)
    lines.push(
      JSON.stringify({
        type: "message",
        message: { role: "user", content: [{ type: "text", text: firstUser }], timestamp: new Date(mtimeMs - 30000).toISOString() },
      }),
    );
  const file = path.join(PROJECT, `${name}.jsonl`);
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
  fs.utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
  return file;
}

/** 假 live 会话：内容钟在实例上，启动时间和最近活动来自快照。 */
function fakeLive({ id, cwd = "/tmp/proj", name = null, firstUserText = null, lastActivity, status = "idle" }) {
  return {
    id,
    closed: false,
    lastContentAt: Date.parse(lastActivity),
    lastActivity,
    snapshot() {
      return {
        id,
        cwd,
        name,
        firstUserText,
        model: { provider: "anthropic", id: "claude-sonnet-4" },
        status,
        startedAt: new Date(Date.parse(lastActivity) - 5000).toISOString(),
        lastActivity: this.lastActivity,
      };
    },
    stop() {},
  };
}

const NOW = Date.now();
const T_A = NOW - 3 * 60 * 60 * 1000; // 3 小时前
const T_B = NOW - 2 * 60 * 60 * 1000; // 2 小时前
const T_OLD = NOW - 10 * 60 * 60 * 1000; // 10 小时前（比所有 disk 行都旧）
const DISK_FIRST_A = "磁盘会话的首条用户消息";
const DISK_FIRST_B = "第二个磁盘会话的第一句";
writeSession("a", { id: ID_A, sessionName: "磁盘会话名", firstUser: DISK_FIRST_A, mtimeMs: T_A });
writeSession("b", { id: ID_B, firstUser: DISK_FIRST_B, mtimeMs: T_B });

const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };
const list = async (query = "") => {
  const res = await fetch(`${base}/v1/sessions${query}`, { headers: auth });
  const body = await res.json();
  return { status: res.status, rows: body.sessions ?? [], body };
};
const rowOf = (rows, id) => rows.find((r) => r.id === id) ?? null;

try {
  // ---------------------------------------------------------------------------
  // F2：live 未落盘行的 preview = 首条用户消息
  // ---------------------------------------------------------------------------
  {
    const { status, rows } = await list();
    const a = rowOf(rows, ID_A);
    check(
      "F2 基线：disk 行 preview 仍是文件里首条用户消息",
      status === 200 && a?.preview === DISK_FIRST_A && a?.name === "磁盘会话名",
      `status=${status} name=${a?.name} preview=${JSON.stringify(a?.preview)}`,
    );
    checkWithBadSample(
      "F2 基线断言不是恒真",
      (row) => row?.preview === DISK_FIRST_A,
      a,
      { ...a, preview: null },
      `preview=${JSON.stringify(a?.preview)}`,
    );
  }

  // 未落盘 live 行：preview 必须 = firstUserText，不再是 null
  hub.registry.live.set(
    ID_LIVE,
    fakeLive({ id: ID_LIVE, firstUserText: "手机发来的第一条提问", lastActivity: new Date(NOW).toISOString() }),
  );
  {
    const { rows } = await list();
    const live = rowOf(rows, ID_LIVE);
    check(
      "F2 live 未落盘行 preview = registry 记录的首条用户消息",
      live?.live === true && live?.preview === "手机发来的第一条提问",
      `live=${live?.live} preview=${JSON.stringify(live?.preview)}`,
    );
    // 坏样本：旧实现写死 preview:null —— 同一断言必须红
    checkWithBadSample(
      "F2 live 行 preview 断言不是恒真",
      (row) => row?.preview === "手机发来的第一条提问",
      live,
      { ...live, preview: null },
      `preview=${JSON.stringify(live?.preview)}`,
    );
    check(
      "F2 live 未落盘行其它字段不变：name 仍是 null、live=true、model 走字符串别名",
      live?.name === null && live?.live === true && live?.model === "anthropic/claude-sonnet-4",
      JSON.stringify(live),
    );
  }

  // 160 字截断（快照里塞 300 字，服务端必须截）
  const LONG = "长".repeat(300);
  hub.registry.live.set(
    "44444444-4444-4444-8444-444444444444",
    fakeLive({ id: "44444444-4444-4444-8444-444444444444", firstUserText: LONG, lastActivity: new Date(NOW - 1000).toISOString() }),
  );
  {
    const { rows } = await list();
    const long = rowOf(rows, "44444444-4444-4444-8444-444444444444");
    check(
      `F2 preview 截到 ${PREVIEW_MAX} 字`,
      long?.preview?.length === PREVIEW_MAX && long.preview === LONG.slice(0, PREVIEW_MAX),
      `len=${long?.preview?.length}`,
    );
    checkWithBadSample(
      "F2 截断断言不是恒真",
      (row) => row?.preview?.length === PREVIEW_MAX,
      long,
      { ...long, preview: LONG },
      `len=${long?.preview?.length}`,
    );
  }

  // 不得改变 name / updatedAt / 去重语义：给 disk 行 ID_A 挂一个同 id 的 live 会话
  hub.registry.live.set(
    ID_A,
    fakeLive({ id: ID_A, name: null, firstUserText: "live 记录，不许盖过磁盘 preview", lastActivity: new Date(NOW - 500).toISOString() }),
  );
  {
    const { rows } = await list();
    const same = rows.filter((r) => r.id === ID_A);
    check("F2 同 id 仍只有一行（去重语义未变）", same.length === 1, `count=${same.length}`);
    check(
      "F2 disk 行：name 取磁盘、preview 取磁盘、updatedAt 仍是文件 mtime、live=true",
      same[0]?.name === "磁盘会话名" &&
        same[0]?.preview === DISK_FIRST_A &&
        same[0]?.updatedAt === new Date(T_A).toISOString() &&
        same[0]?.live === true,
      JSON.stringify(same[0]),
    );
  }
  hub.registry.live.delete(ID_A);

  // 只有 live、还没有 firstUserText（刚建会话）：preview=null，其余字段照常
  hub.registry.live.set(
    "55555555-5555-4555-8555-555555555555",
    fakeLive({ id: "55555555-5555-4555-8555-555555555555", firstUserText: null, lastActivity: new Date(NOW - 2000).toISOString() }),
  );
  {
    const { rows } = await list();
    const fresh = rowOf(rows, "55555555-5555-4555-8555-555555555555");
    check("F2 还没有首条消息的 live 行 preview=null（客户端回退「新会话」）", fresh?.preview === null, JSON.stringify(fresh));
  }

  // ---------------------------------------------------------------------------
  // F2：firstUserText 的写入来源（prompt/follow-up 记录 + resume 从文件补）
  // ---------------------------------------------------------------------------
  {
    const s = new LiveSession({ id: "66666666-6666-4666-8666-666666666666", cwd: "/tmp/proj" });
    check("F2 新建 LiveSession 的 firstUserText 初始为 null", s.firstUserText === null && s.snapshot().firstUserText === null);
    check("F2 prompt/follow-up 文本写进 firstUserText（trim 后）", s.noteUserText("  第一句提问  ") === true && s.firstUserText === "第一句提问");
    check(
      "F2 第二条用户消息不覆盖首条",
      s.noteUserText("第二句") === false && s.firstUserText === "第一句提问",
      JSON.stringify(s.firstUserText),
    );
    check("F2 快照带 firstUserText（registry.list() 的来源）", s.snapshot().firstUserText === "第一句提问");
    check(
      "F2 空文本 / 非字符串不写入",
      s.noteUserText("") === false && s.noteUserText("   ") === false && s.noteUserText(undefined) === false && s.firstUserText === "第一句提问",
    );
    const t = new LiveSession({ id: "77777777-7777-4777-8777-777777777777", cwd: "/tmp/proj" });
    check(`F2 超长首条消息在写入时截到 ${PREVIEW_MAX} 字`, t.noteUserText(LONG) === true && t.firstUserText.length === PREVIEW_MAX);

    // resume 路径：构造时就带着 sessionFile，adoptFirstUserText() 从文件头部补
    const fileA = path.join(PROJECT, "a.jsonl");
    check("F2 readFilePreview 读得到会话文件里的首条用户消息", readFilePreview(fileA) === DISK_FIRST_A, JSON.stringify(readFilePreview(fileA)));
    check("F2 readFilePreview 对不存在的文件返回 null", readFilePreview(path.join(PROJECT, "nope.jsonl")) === null);
    checkWithBadSample(
      "F2 readFilePreview 断言不是恒真",
      (v) => v === DISK_FIRST_A,
      readFilePreview(fileA),
      null,
      JSON.stringify(readFilePreview(fileA)),
    );
    const resumed = new LiveSession({ id: ID_A, cwd: "/tmp/proj", sessionFile: fileA });
    check("F2 resume 前 firstUserText 还是 null（需要显式补）", resumed.snapshot().firstUserText === null);
    check("F2 resume 补到首条用户消息", resumed.adoptFirstUserText() === true && resumed.snapshot().firstUserText === DISK_FIRST_A);
    check("F2 已有首条时不重复补", resumed.adoptFirstUserText() === false && resumed.snapshot().firstUserText === DISK_FIRST_A);
    const orphan = new LiveSession({ id: "88888888-8888-4888-8888-888888888888", cwd: "/tmp/proj" });
    check("F2 不知道 sessionFile 时补不出来也不炸", orphan.adoptFirstUserText() === false && orphan.firstUserText === null);
  }

  // ---------------------------------------------------------------------------
  // F3：updatedAt 全局降序（同 timestamp 用 id 兜底）
  // ---------------------------------------------------------------------------
  {
    // 纯函数：反序输入必须收敛到同一顺序（坏样本 = 不排序 ⇒ 两次结果不同）
    const older = { id: "aaaaaaaa-0000-4000-8000-000000000000", updatedAt: new Date(T_A).toISOString() };
    const newer = { id: "bbbbbbbb-0000-4000-8000-000000000000", updatedAt: new Date(T_B).toISOString() };
    const forward = sortSessionRows([{ ...newer }, { ...older }]).map((r) => r.id);
    const reversed = sortSessionRows([{ ...older }, { ...newer }]).map((r) => r.id);
    check(
      "F3 sortSessionRows 对反序输入给出同一顺序（降序）",
      JSON.stringify(forward) === JSON.stringify(reversed) && forward[0] === newer.id,
      `forward=${JSON.stringify(forward)} reversed=${JSON.stringify(reversed)}`,
    );
    checkWithBadSample(
      "F3 降序断言不是恒真",
      (order) => JSON.stringify(order) === JSON.stringify(forward),
      forward,
      [older.id, newer.id],
      JSON.stringify(forward),
    );
    // 同 timestamp：id 兜底，且与输入顺序无关
    const tieA = { id: "11111111-0000-4000-8000-000000000000", updatedAt: new Date(T_A).toISOString() };
    const tieB = { id: "22222222-0000-4000-8000-000000000000", updatedAt: new Date(T_A).toISOString() };
    const tie1 = sortSessionRows([{ ...tieB }, { ...tieA }]).map((r) => r.id);
    const tie2 = sortSessionRows([{ ...tieA }, { ...tieB }]).map((r) => r.id);
    check(
      "F3 同 timestamp 用 id 兜底（两种输入顺序同一结果、id 升序）",
      JSON.stringify(tie1) === JSON.stringify(tie2) && tie1[0] === tieA.id && tie1[1] === tieB.id,
      `tie1=${JSON.stringify(tie1)} tie2=${JSON.stringify(tie2)}`,
    );
  }

  {
    // 端到端：两条 disk 会话，改 mtime 后顺序必须翻转（listSessions 有 3s 缓存，等过去）
    const before = (await list()).rows.map((r) => r.id);
    check(
      "F3 disk 行按 updatedAt 降序（B 比 A 新）",
      before.indexOf(ID_B) >= 0 && before.indexOf(ID_A) >= 0 && before.indexOf(ID_B) < before.indexOf(ID_A),
      JSON.stringify(before),
    );
    writeSession("a", { id: ID_A, sessionName: "磁盘会话名", firstUser: DISK_FIRST_A, mtimeMs: NOW });
    await sleep(3300); // listSessions 的 CACHE_TTL_MS = 3000
    const after = (await list()).rows.map((r) => r.id);
    check(
      "F3 改 mtime 后顺序翻转（A 顶到 B 前面）",
      after.indexOf(ID_A) < after.indexOf(ID_B) && after.indexOf(ID_A) >= 0,
      JSON.stringify(after),
    );
    const stamps = (await list()).rows.map((r) => Date.parse(r.updatedAt));
    check(
      "F3 整个结果集严格非递增（live 行也参与排序，不再无条件前插）",
      stamps.every((ms, i) => i === 0 || stamps[i - 1] >= ms),
      JSON.stringify(stamps),
    );
  }

  {
    // 只读活动不改变排序；只有内容时间推进才会顶到第一。
    const idLate = "99999999-9999-4999-8999-999999999999";
    const late = fakeLive({ id: idLate, firstUserText: "实时活动", lastActivity: new Date(T_OLD).toISOString() });
    hub.registry.live.set(idLate, late);
    const first = (await list()).rows.map((r) => r.id);
    check(
      "F3 live 行按自身内容时间落位（比所有 disk 行旧 ⇒ 排最后，不再前插）",
      first[first.length - 1] === idLate,
      JSON.stringify(first),
    );
    late.lastActivity = new Date(NOW + 1000).toISOString();
    check("F3 仅更新 lastActivity 不顶到第一", (await list()).rows.at(-1)?.id === idLate);
    late.lastContentAt = NOW + 1000;
    const second = (await list()).rows.map((r) => r.id);
    check(
      "F3 live 行 lastContentAt 取实时值（推进后同一请求口径下立刻顶到第一）",
      second[0] === idLate,
      JSON.stringify(second),
    );
    checkWithBadSample(
      "F3 实时 lastContentAt 断言不是恒真",
      (ids) => ids[0] === idLate,
      second,
      first,
      `first=${JSON.stringify(first)} second=${JSON.stringify(second)}`,
    );
    hub.registry.live.delete(idLate);
  }

  {
    // 同 timestamp 的两个 live 行 + 反序插入：两次请求结果必须一致（稳定、可预期）
    const idX = "aaaa1111-1111-4111-8111-111111111111";
    const idY = "bbbb2222-2222-4222-8222-222222222222";
    const at = new Date(NOW + 5000).toISOString();
    hub.registry.live.set(idY, fakeLive({ id: idY, lastActivity: at }));
    hub.registry.live.set(idX, fakeLive({ id: idX, lastActivity: at }));
    const r1 = (await list()).rows.map((r) => r.id).filter((id) => id === idX || id === idY);
    const r2 = (await list()).rows.map((r) => r.id).filter((id) => id === idX || id === idY);
    check(
      "F3 同 timestamp 的 live 行按 id 升序、跨请求一致",
      r1.join(",") === [idX, idY].join(",") && JSON.stringify(r1) === JSON.stringify(r2),
      `r1=${JSON.stringify(r1)} r2=${JSON.stringify(r2)}`,
    );
    hub.registry.live.delete(idX);
    hub.registry.live.delete(idY);
  }

  {
    // before 游标：严格早于 updatedAt（排序改了也不能漏/多）
    const mid = new Date(NOW - 90 * 60 * 1000).toISOString();
    const { rows } = await list(`?before=${encodeURIComponent(mid)}`);
    check(
      "F3 ?before= 只保留严格更早的行（排序改动后语义不变）",
      rows.length > 0 && rows.every((r) => Date.parse(r.updatedAt) < Date.parse(mid)) && rows.some((r) => r.id === ID_B),
      JSON.stringify(rows.map((r) => [r.id, r.updatedAt])),
    );
    const capped = await list("?limit=1");
    check("F3 ?limit=1 仍只回一行", capped.rows.length === 1);
  }
} finally {
  await hub.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures ? `UI-R10: ${failures} FAILURE(S)` : "UI-R10: all checks passed");
process.exit(failures ? 1 : 0);
