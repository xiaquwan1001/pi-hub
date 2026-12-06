#!/usr/bin/env node
/**
 * ui-r11 lane S 的服务端契约（PLAN §2 S）：会话列表每行带 `lastStatus`。
 *
 *  - 磁盘行：只读文件**尾部** ≤64KB 的最后一条 `type=message`
 *      assistant + stopReason=error  ⇒ error
 *      assistant + stopReason=aborted ⇒ aborted
 *      assistant + stopReason 正常结束 ⇒ done
 *      最后一条是 toolResult / 带 toolCall 的 assistant（这一轮没收尾）⇒ error
 *      空会话（没有 message）⇒ done
 *  - live 行：`session.state.status`（starting/running/thinking/compacting ⇒ running，
 *    idle ⇒ 该文件行的 lastStatus 或 done）；磁盘行透传文件判定。
 *  - 缓存仍按 mtime+size：同尺寸 + 同 mtime 的重写不许刷新（证明没有按内容/时间重算）。
 *
 * 不 spawn pi、不联网：会话库用 `PI_CODING_AGENT_SESSION_DIR` 指到 tmp 现造 jsonl，
 * live 行直接把假快照塞进 `hub.registry.live`（`mergedSessions` 只读 `registry.list()`）。
 * 每条断言都带**坏样本自证**：同一断言喂一份故意做坏的样本必须返回红，证明它不是恒真。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-sessstatus-"));
const SESSIONS = path.join(tmp, "sessions");
const PROJECT = path.join(SESSIONS, "--tmp-proj--");
fs.mkdirSync(PROJECT, { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
delete process.env.PI_HUB_NO_AUTH;

const { createHubServer } = await import("../src/server.mjs");
const { listSessions } = await import("../src/sessions-index.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
/** 坏样本自证：`assertion` 在真实样本上必须绿、在 `bad` 上必须红（否则断言恒真，算失败）。 */
const checkWithBadSample = (name, assertion, good, bad, detail = "") => {
  const goodOk = assertion(good) === true;
  const badOk = assertion(bad) === false;
  check(`${name}（坏样本自证：${badOk ? "红" : "恒真 ✗"}）`, goodOk && badOk, detail);
};

const id = (n) => `${n}`.padStart(8, "0") + "-0000-4000-8000-000000000000";
const ID_ERROR = id(1);
const ID_ABORTED = id(2);
const ID_DONE = id(3);
const ID_END_TURN = id(4);
const ID_MAX_TOKENS = id(5);
const ID_TOOL = id(6);
const ID_EMPTY = id(7);
const ID_BIG = id(8);
const ID_PARTIAL = id(9);const ID_LIVE_DISK = id(10);
const ID_LIVE_ONLY = id(11);
const ID_CACHE = id(12);
const ID_USER_TAIL = id(13);
const ID_HUGE_TAIL = id(14);

const NOW = Date.now();
const rec = (o) => JSON.stringify(o);
const header = (sessionId) => ({ type: "session", id: sessionId, cwd: "/tmp/proj", timestamp: "2026-12-06T10:00:00.000Z" });
const userMsg = (text, entryId = "u1") => ({
  type: "message",
  id: entryId,
  timestamp: "2026-12-06T10:00:01.000Z",
  message: { role: "user", content: [{ type: "text", text }], timestamp: 1_767_000_001_000 },
});
const assistantMsg = (stopReason, { text = "答", entryId = "a1", toolCall = false } = {}) => ({
  type: "message",
  id: entryId,
  timestamp: "2026-12-06T10:00:02.000Z",
  message: {
    role: "assistant",
    content: [...(toolCall ? [{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } }] : []), { type: "text", text }],
    stopReason,
    timestamp: 1_767_000_002_000,
  },
});
const toolResultMsg = (entryId = "t1") => ({
  type: "message",
  id: entryId,
  timestamp: "2026-12-06T10:00:03.000Z",
  message: { role: "toolResult", toolCallId: "call_1", toolName: "bash", isError: false, content: [{ type: "text", text: "ok" }] },
});

function writeSession(name, records, mtimeMs = NOW) {
  const file = path.join(PROJECT, `${name}.jsonl`);
  fs.writeFileSync(file, `${records.map(rec).join("\n")}\n`);
  fs.utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
  return file;
}

// ---------- 夹具：PLAN §2 的六种分支 + 边界（截断/半行/缓存） ----------
writeSession("error", [header(ID_ERROR), userMsg("跑一下"), assistantMsg("error", { text: "API 500" })]);
writeSession("aborted", [header(ID_ABORTED), userMsg("停一下"), assistantMsg("aborted", { text: "" })]);
writeSession("done", [header(ID_DONE), userMsg("你好"), assistantMsg("stop")]);
writeSession("end_turn", [header(ID_END_TURN), userMsg("你好"), assistantMsg("end_turn")]);
writeSession("max_tokens", [header(ID_MAX_TOKENS), userMsg("写长点"), assistantMsg("max_tokens")]);
writeSession("tool", [header(ID_TOOL), userMsg("看看磁盘"), assistantMsg("toolUse", { toolCall: true }), toolResultMsg()]);
writeSession("empty", [header(ID_EMPTY)]);
// 最后一条是 user（提问后进程死了，这一轮连回复都没开始）⇒ 也算未收尾。
writeSession("user_tail", [header(ID_USER_TAIL), userMsg("提问后进程没了")]);
// 64KB 尾部窗口：前置填充把最后一条记录挤进窗口后段，窗口第一行必然被切断（必须丢掉半行）。
const FILLER = "x".repeat(30_000);
writeSession("big", [
  header(ID_BIG),
  userMsg(FILLER, "u1"),
  assistantMsg("stop", { text: FILLER, entryId: "a1" }),
  userMsg(FILLER, "u2"),
  assistantMsg("error", { text: "最后的错误", entryId: "a2" }),
]);
// 最后一条是写了一半的坏行（并发写入被杀）：跳过坏行，回落到前一条完整记录（done）。
const partialFile = writeSession("partial", [header(ID_PARTIAL), userMsg("你好"), assistantMsg("stop")]);
fs.appendFileSync(partialFile, '{"type":"message","message":{"role":"assistant","stopRe');
fs.utimesSync(partialFile, new Date(NOW), new Date(NOW));
// 最后一条记录**本身** >64KB（长回答/大工具输出）：64KB 尾窗口里没有完整 message 行，
// 必须换 1MB 窗口重试，不能把 aborted/error 画成 done（R2 用 100KB 尾记录复现过）。
const HUGE = "y".repeat(120_000);
writeSession("huge_tail", [
  header(ID_HUGE_TAIL),
  userMsg("写很长的东西"),
  assistantMsg("aborted", { text: HUGE, entryId: "a1" }),
]);
// live 覆盖：磁盘行是「跑工具被杀」（error），live 用 thinking/idle 覆盖它。
writeSession("live_disk", [header(ID_LIVE_DISK), userMsg("看看磁盘"), assistantMsg("toolUse", { toolCall: true }), toolResultMsg()]);

const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };
const list = async () => {
  const res = await fetch(`${base}/v1/sessions`, { headers: auth });
  const body = await res.json();
  return { status: res.status, rows: body.sessions ?? [] };
};
const rowOf = (rows, sessionId) => rows.find((r) => r.id === sessionId) ?? null;
const diskStatus = (sessionId) => listSessions({ limit: 5000, force: true }).find((r) => r.id === sessionId)?.lastStatus ?? null;

/** 假 live 会话：`mergedSessions` 只读 `registry.list()` 的快照，不需要真的 pi 子进程。 */
function fakeLive({ sessionId, status, lastActivity = new Date(NOW).toISOString() }) {
  return {
    id: sessionId,
    closed: false,
    snapshot() {
      return {
        id: sessionId,
        cwd: "/tmp/proj",
        name: null,
        firstUserText: null,
        model: { provider: "anthropic", id: "claude-sonnet-4" },
        status,
        startedAt: lastActivity,
        lastActivity,
      };
    },
    stop() {},
  };
}

try {
  // ---------------------------------------------------------------------------
  // 磁盘行：文件尾部判定（listSessions 直接读）
  // ---------------------------------------------------------------------------
  {
    check("磁盘行 error：assistant stopReason=error ⇒ error", diskStatus(ID_ERROR) === "error", `lastStatus=${diskStatus(ID_ERROR)}`);
    checkWithBadSample("error 分支断言不是恒真", (v) => v === "error", diskStatus(ID_ERROR), diskStatus(ID_DONE), `error=${diskStatus(ID_ERROR)} done=${diskStatus(ID_DONE)}`);

    check("磁盘行 aborted：assistant stopReason=aborted ⇒ aborted", diskStatus(ID_ABORTED) === "aborted", `lastStatus=${diskStatus(ID_ABORTED)}`);
    checkWithBadSample("aborted 分支断言不是恒真", (v) => v === "aborted", diskStatus(ID_ABORTED), diskStatus(ID_DONE), `aborted=${diskStatus(ID_ABORTED)}`);

    check(
      "磁盘行 done：正常结束的三种 stopReason（stop/end_turn/max_tokens）都是 done",
      [ID_DONE, ID_END_TURN, ID_MAX_TOKENS].every((s) => diskStatus(s) === "done"),
      `stop=${diskStatus(ID_DONE)} end_turn=${diskStatus(ID_END_TURN)} max_tokens=${diskStatus(ID_MAX_TOKENS)}`,
    );
    checkWithBadSample("done 分支断言不是恒真", (v) => v === "done", diskStatus(ID_DONE), diskStatus(ID_ERROR), `done=${diskStatus(ID_DONE)}`);

    check("磁盘行 error：尾部是 toolResult（这一轮没收尾）⇒ error", diskStatus(ID_TOOL) === "error", `lastStatus=${diskStatus(ID_TOOL)}`);
    checkWithBadSample("toolResult 分支断言不是恒真", (v) => v === "error", diskStatus(ID_TOOL), diskStatus(ID_DONE), `tool=${diskStatus(ID_TOOL)}`);

    check("磁盘行 done：空会话（没有 message）⇒ done", diskStatus(ID_EMPTY) === "done", `lastStatus=${diskStatus(ID_EMPTY)}`);
    checkWithBadSample("空会话分支断言不是恒真", (v) => v === "done", diskStatus(ID_EMPTY), diskStatus(ID_ERROR), `empty=${diskStatus(ID_EMPTY)}`);

    check(
      "磁盘行 error：尾部是 user（提问后进程没了、这一轮没收尾）⇒ error",
      diskStatus(ID_USER_TAIL) === "error",
      `lastStatus=${diskStatus(ID_USER_TAIL)}`,
    );
    checkWithBadSample("尾部 user 分支断言不是恒真", (v) => v === "error", diskStatus(ID_USER_TAIL), diskStatus(ID_EMPTY), `user_tail=${diskStatus(ID_USER_TAIL)}`);

    const bigSize = fs.statSync(path.join(PROJECT, "big.jsonl")).size;
    check(
      "磁盘行：尾部 64KB 窗口截断时仍按最后一条记录判定（>64KB 文件，窗口首行被丢掉）",
      bigSize > 64 * 1024 && diskStatus(ID_BIG) === "error",
      `size=${bigSize} lastStatus=${diskStatus(ID_BIG)}`,
    );
    checkWithBadSample("大文件尾部窗口断言不是恒真", (v) => v === "error", diskStatus(ID_BIG), diskStatus(ID_EMPTY), `big=${diskStatus(ID_BIG)}`);
  }
  {
    // R2 回归：尾记录本身超窗口 ⇒ 1MB 重试后仍要判 aborted（不能退化成 done）
    check(
      "最后一条记录 >64KB：换 1MB 窗口重试后仍判 aborted",
      diskStatus(ID_HUGE_TAIL) === "aborted",
      `lastStatus=${diskStatus(ID_HUGE_TAIL)}`,
    );
    checkWithBadSample(
      "超长尾记录断言不是恒真（对照 done 会话）",
      (v) => v === "aborted",
      diskStatus(ID_HUGE_TAIL),
      diskStatus(ID_DONE),
      `huge=${diskStatus(ID_HUGE_TAIL)} done=${diskStatus(ID_DONE)}`,
    );

    check(
      "磁盘行：尾部半行（写一半的坏行）被跳过，回落到前一条完整记录 ⇒ done",
      diskStatus(ID_PARTIAL) === "done",
      `lastStatus=${diskStatus(ID_PARTIAL)}`,
    );
    checkWithBadSample("尾部半行断言不是恒真", (v) => v === "done", diskStatus(ID_PARTIAL), diskStatus(ID_ERROR), `partial=${diskStatus(ID_PARTIAL)}`);

    const row = listSessions({ limit: 5000, force: true }).find((r) => r.id === ID_ERROR);
    check(
      "新增字段不破坏磁盘行既有字段（id/cwd/preview/updatedAt/size/file 都在）",
      row?.cwd === "/tmp/proj" &&
        row?.preview === "跑一下" &&
        typeof row?.updatedAt === "string" &&
        typeof row?.size === "number" &&
        typeof row?.file === "string",
      JSON.stringify({ cwd: row?.cwd, preview: row?.preview, size: row?.size }),
    );
    check(
      "lastStatus 取值只在这四个之内",
      listSessions({ limit: 5000, force: true }).every((r) => ["running", "done", "aborted", "error"].includes(r.lastStatus)),
      JSON.stringify(listSessions({ limit: 5000, force: true }).map((r) => [r.id, r.lastStatus])),
    );
  }

  // ---------------------------------------------------------------------------
  // 缓存仍按 mtime+size：同尺寸 + 同 mtime 的重写不许刷新，改 mtime 才刷新
  // ---------------------------------------------------------------------------
  {
    const file = path.join(PROJECT, "cache.jsonl");
    const variant = (stopReason, text) =>
      [rec(header(ID_CACHE)), rec(userMsg("缓存")), rec(assistantMsg(stopReason, { text }))].join("\n") + "\n";
    const asError = variant("error", "BOOM"); // stopReason 5 字 + text 4 字
    const asDone = variant("stop", "BOOMX"); // stopReason 4 字 + text 5 字 ⇒ 同字节数
    check("夹具：两份不同判定但同尺寸的会话文件", asError.length === asDone.length, `error=${asError.length} done=${asDone.length}`);
    fs.writeFileSync(file, asError);
    fs.utimesSync(file, new Date(NOW), new Date(NOW));
    check("缓存基线：error 版本判为 error", diskStatus(ID_CACHE) === "error", `lastStatus=${diskStatus(ID_CACHE)}`);
    fs.writeFileSync(file, asDone); // 内容变了、size/mtime 不变
    fs.utimesSync(file, new Date(NOW), new Date(NOW));
    check(
      "缓存键仍是 mtime+size：同尺寸同 mtime 的重写不刷新（仍读到 error）",
      diskStatus(ID_CACHE) === "error",
      `lastStatus=${diskStatus(ID_CACHE)}`,
    );
    fs.utimesSync(file, new Date(NOW + 5000), new Date(NOW + 5000));
    check("改 mtime 后重新判定（done）", diskStatus(ID_CACHE) === "done", `lastStatus=${diskStatus(ID_CACHE)}`);
    checkWithBadSample("缓存刷新断言不是恒真", (v) => v === "done", diskStatus(ID_CACHE), "error", `lastStatus=${diskStatus(ID_CACHE)}`);
  }

  // ---------------------------------------------------------------------------
  // mergedSessions：http 行、live 覆盖、未落盘 live 行
  // ---------------------------------------------------------------------------
  {
    const { status, rows } = await list();
    check(
      "GET /v1/sessions 每行都带 lastStatus",
      status === 200 && rows.length > 0 && rows.every((r) => typeof r.lastStatus === "string"),
      `status=${status} rows=${rows.length}`,
    );
    check(
      "disk 行透传文件判定（error 行 error，done 行 done）",
      rowOf(rows, ID_ERROR)?.lastStatus === "error" && rowOf(rows, ID_DONE)?.lastStatus === "done",
      `error=${rowOf(rows, ID_ERROR)?.lastStatus} done=${rowOf(rows, ID_DONE)?.lastStatus}`,
    );
    check(
      "非 live 行的 lastStatus 不会是 running（只有 live 能给 running）",
      rows.filter((r) => !r.live).every((r) => r.lastStatus !== "running"),
      JSON.stringify(rows.filter((r) => !r.live && r.lastStatus === "running").map((r) => r.id)),
    );

    // live 且已落盘：live 状态优先
    hub.registry.live.set(ID_LIVE_DISK, fakeLive({ sessionId: ID_LIVE_DISK, status: "thinking" }));
    {
      const { rows: liveRows } = await list();
      const row = rowOf(liveRows, ID_LIVE_DISK);
      check(
        "live 覆盖：磁盘是 error（工具没收尾），live=thinking ⇒ running",
        row?.live === true && row?.lastStatus === "running" && row?.status === "thinking",
        JSON.stringify({ lastStatus: row?.lastStatus, status: row?.status, live: row?.live }),
      );
      checkWithBadSample(
        "live 覆盖断言不是恒真",
        (r) => r?.lastStatus === "running",
        row,
        { ...row, lastStatus: "error" },
        `lastStatus=${row?.lastStatus}`,
      );
    }
    // live 但 idle：回落到该文件行的判定（error），不是 done
    hub.registry.live.set(ID_LIVE_DISK, fakeLive({ sessionId: ID_LIVE_DISK, status: "idle" }));
    {
      const { rows: idleRows } = await list();
      const row = rowOf(idleRows, ID_LIVE_DISK);
      check(
        "live 覆盖：live=idle ⇒ 透传该文件行的 lastStatus（error）",
        row?.status === "idle" && row?.lastStatus === "error",
        JSON.stringify({ lastStatus: row?.lastStatus, status: row?.status }),
      );
      checkWithBadSample("idle 回落断言不是恒真", (r) => r?.lastStatus === "error", row, { ...row, lastStatus: "done" }, `lastStatus=${row?.lastStatus}`);
    }
    hub.registry.live.delete(ID_LIVE_DISK);

    // 未落盘的 live 行：跑着的 running、刚建未落盘的 done
    hub.registry.live.set(ID_LIVE_ONLY, fakeLive({ sessionId: ID_LIVE_ONLY, status: "compacting" }));
    {
      const { rows: onlyRows } = await list();
      const row = rowOf(onlyRows, ID_LIVE_ONLY);
      check(
        "未落盘 live 行：compacting ⇒ lastStatus=running（没有文件可回落）",
        row?.live === true && row?.lastStatus === "running",
        JSON.stringify({ lastStatus: row?.lastStatus, live: row?.live }),
      );
      checkWithBadSample("未落盘 running 断言不是恒真", (r) => r?.lastStatus === "running", row, { ...row, lastStatus: "done" }, `lastStatus=${row?.lastStatus}`);
    }
    hub.registry.live.set(ID_LIVE_ONLY, fakeLive({ sessionId: ID_LIVE_ONLY, status: "starting" }));
    check("未落盘 live 行：starting ⇒ running（刚 spawn，不能显示成完成）", rowOf((await list()).rows, ID_LIVE_ONLY)?.lastStatus === "running", `lastStatus=${rowOf((await list()).rows, ID_LIVE_ONLY)?.lastStatus}`);
    hub.registry.live.set(ID_LIVE_ONLY, fakeLive({ sessionId: ID_LIVE_ONLY, status: "idle" }));
    check("未落盘 live 行：idle 且没有文件 ⇒ done", rowOf((await list()).rows, ID_LIVE_ONLY)?.lastStatus === "done", `lastStatus=${rowOf((await list()).rows, ID_LIVE_ONLY)?.lastStatus}`);
    hub.registry.live.delete(ID_LIVE_ONLY);

    // 去重后仍只有一行、lastStatus 不被合并逻辑写坏
    hub.registry.live.set(ID_DONE, fakeLive({ sessionId: ID_DONE, status: "running" }));
    const dupRows = (await list()).rows.filter((r) => r.id === ID_DONE);
    check(
      "同 id 仍只有一行，且 live 行的 running 生效",
      dupRows.length === 1 && dupRows[0].lastStatus === "running" && dupRows[0].preview === "你好",
      JSON.stringify(dupRows),
    );
    hub.registry.live.delete(ID_DONE);
  }
} finally {
  await hub.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures ? `SESSION-STATUS: ${failures} FAILURE(S)` : "SESSION-STATUS: all checks passed");
process.exit(failures ? 1 : 0);
