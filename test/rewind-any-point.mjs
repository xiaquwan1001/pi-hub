#!/usr/bin/env node
/**
 * rewind-any-point-r1 server lane：`/tree <entryId>` 放开任意 entry + 非 live `/entries` 读会话文件。
 *
 * 判据（PLAN rewind-any-point-r1 §1 S1 / LANE-srv-rewind-any）：
 * - 落点语义对齐 pi 1.10.0 `resolveTreeNavigationTarget`：
 *   user / custom_message ⇒ `landing:"before"`、`leafId = parentId ?? null`、`text` 为正文；
 *   assistant / toolResult / aborted assistant / 旧分支 / 记账条目 ⇒ `landing:"at"`、`leafId = 自身 id`、`text:null`；
 * - 任意存在的 entry 都允许（不再限活动路径/user）；不存在 ⇒ 400 `invalid_command_args` + hint；
 *   rewind-fidelity-r1 补正控：compaction / branch_summary / systemEntry（`role:"system"`）/ bashExecution /
 *   label 均按 `landing:"at"`、`leafId=entry.id` 换叶（服务端不按客户端点位过滤）；
 * - 幂等：当前 leaf 已是目标落点 ⇒ 200 `unchanged:true` 且不再发 prompt；
 * - `warnings`：落点路径上有未配对 toolCall ⇒ `["dangling_tool_call"]`（不阻断）；配对后无；
 * - 并发：`/tree` 进 per-session `withQueueLock`（两个并发 `/tree` 不交错：第二个请求的 get_entries 在第一个 prompt 完成之后）；
 * - 非 live `GET /entries`（D-N6-1=A）：不 spawn，读会话文件原始记录（过滤 `type:"session"` 头行），形状不变；
 *   `leafId` = 文件末条树条目 id、`nextSince = leafId ?? since`、`limit>0` 取尾部；空会话/未知会话各按契约。
 *
 * 不 spawn 真 pi：假 live 会话直接塞进 `hub.registry.live`（同 `test/rewind-tree.mjs` 范式）。
 * `--selftest`：把 `src/`+`extensions/` 复制到临时目录，3 个坏样本必须变红：
 *   ① landing 语义恒 "at"；② 非 live `/entries` 退回空集；③ `/tree` 不持 withQueueLock。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.join(HERE, "..");
const SRC = path.join(HUB, "src");
const EXT = path.join(HUB, "extensions");
const PKG = path.join(HUB, "package.json");
const SELFTEST = process.argv.includes("--selftest");

const TMP_BASE = path.join(HUB, ".tmp-tests");
fs.mkdirSync(TMP_BASE, { recursive: true });
const tmp = fs.mkdtempSync(path.join(TMP_BASE, "rewind-any-point-"));
for (const d of ["config", "uploads", "sessions", "runs"]) fs.mkdirSync(path.join(tmp, d), { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = path.join(tmp, "sessions");
process.env.PI_SUBAGENT_RUNS_DIR = path.join(tmp, "runs");
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;

const TS = "2026-01-01T00:00:00.000Z";
const msg = (id, parentId, role, text, extra = {}) => ({
  type: "message",
  id,
  parentId,
  timestamp: TS,
  message: {
    role,
    content: [{ type: "text", text }],
    ...(role === "assistant" ? { stopReason: extra.stopReason ?? "end_turn" } : {}),
    ...(role === "toolResult" ? { toolCallId: extra.toolCallId ?? null, toolName: extra.toolName ?? null, isError: extra.isError === true } : {}),
  },
});

// 混合树：u1 → a1 → u2 → a2(leaf)；a2 是中断回答（aborted）；u9 是旧分支 user；c1 是 custom_message。
const MIXED = [
  msg("u1", null, "user", "第一问"),
  msg("a1", "u1", "assistant", "答一"),
  msg("u2", "a1", "user", "第二问"),
  msg("a2", "u2", "assistant", "答二（中断）", { stopReason: "aborted" }),
  msg("u9", "a1", "user", "旁支旧问"),
  { type: "custom_message", id: "c1", parentId: "a1", timestamp: TS, customType: "hub-note", content: [{ type: "text", text: "注入说明" }] },
];

// 扩展元数据树（rewind-fidelity-r1）：u1 → se1(role:system) → be1(bashExecution) → cp1(compaction)
// → bs1(branch_summary) → l1(label) → u2 → a2(leaf)；全为非 user/custom_message ⇒ 服务端落点均 "at"。
const META_ENTRIES = [
  msg("u1", null, "user", "第一问"),
  msg("se1", "u1", "system", "系统提示快照"),
  msg("be1", "se1", "bashExecution", "命令输出"),
  { type: "compaction", id: "cp1", parentId: "be1", timestamp: TS, summary: "压缩摘要" },
  { type: "branch_summary", id: "bs1", parentId: "cp1", timestamp: TS, summary: "分支摘要" },
  { type: "label", id: "l1", parentId: "bs1", timestamp: TS, label: "标签" },
  msg("u2", "l1", "user", "继续"),
  msg("a2", "u2", "assistant", "答二"),
];

// 工具树：u1 → ta(toolCall tc1) → tr1(toolResult tc1) → u2 → a2(leaf)
const TOOL_PAIRED = [
  msg("u1", null, "user", "第一问"),
  {
    type: "message",
    id: "ta",
    parentId: "u1",
    timestamp: TS,
    message: { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "ls" } }], stopReason: "toolUse" },
  },
  msg("tr1", "ta", "toolResult", "输出", { toolCallId: "tc1", toolName: "bash" }),
  msg("u2", "tr1", "user", "继续"),
  msg("a2", "u2", "assistant", "答二"),
];

// 悬挂工具树：u1 → ta(toolCall tc2，无 toolResult) → u2 → a2(leaf)
const TOOL_DANGLING = [
  msg("u1", null, "user", "第一问"),
  {
    type: "message",
    id: "ta",
    parentId: "u1",
    timestamp: TS,
    message: { role: "assistant", content: [{ type: "toolCall", id: "tc2", name: "bash", arguments: {} }], stopReason: "toolUse" },
  },
  msg("u2", "ta", "user", "继续"),
  msg("a2", "u2", "assistant", "答二"),
];

function makeSession(id, opts = {}) {
  const {
    entries = MIXED,
    leafId: initialLeaf = "a2",
    hubRewind = true,
    isStreaming = false,
    isCompacting = false,
    promptDelayMs = 0,
  } = opts;
  const calls = [];
  const events = [];
  let leafId = initialLeaf;
  let inflight = 0;
  let maxInflight = 0;
  const session = {
    id,
    sessionFile: null,
    name: "任意点位回退测试",
    cwd: "/tmp/rewind-any-point",
    model: null,
    status: isStreaming ? "running" : "idle",
    isStreaming,
    isCompacting,
    firstUserText: "第一问",
    lastActivity: Date.now(),
    startedAt: Date.now(),
    seq: 0,
    state: { sessionName: "任意点位回退测试" },
    closed: false,
    calls,
    events,
    rekeyCalls: 0,
    get leafId() {
      return leafId;
    },
    get maxInflight() {
      return maxInflight;
    },
    snapshot() {
      return {
        id: session.id,
        name: session.name,
        cwd: session.cwd,
        model: null,
        status: session.status,
        sessionFile: null,
        sessionName: session.state.sessionName,
        isStreaming: session.isStreaming,
        isCompacting: session.isCompacting,
      };
    },
    async command(name, payload) {
      calls.push({ name, payload });
      if (name === "get_entries") {
        events.push("entries");
        return { entries, leafId };
      }
      if (name === "get_commands") {
        const commands = hubRewind ? [{ name: "hub-rewind", description: "rewind", source: "extension" }] : [{ name: "other" }];
        return { commands };
      }
      if (name === "prompt") {
        const match = /^\/hub-rewind\s+(\S+)$/.exec(String(payload?.message ?? ""));
        if (!match) return { disposition: "started" };
        inflight += 1;
        maxInflight = Math.max(maxInflight, inflight);
        events.push(`prompt_start:${match[1]}`);
        if (promptDelayMs > 0) await new Promise((r) => setTimeout(r, promptDelayMs));
        const target = entries.find((e) => e.id === match[1]);
        if (target) {
          const landing = (target.type === "message" && target.message?.role === "user") || target.type === "custom_message" ? "before" : "at";
          leafId = landing === "before" ? target.parentId ?? null : target.id;
        }
        inflight -= 1;
        events.push(`prompt_done:${match[1]}`);
        return { disposition: "handled" };
      }
      return {};
    },
    rekey(patch) {
      session.rekeyCalls += 1;
      const old = session.id;
      Object.assign(session, patch);
      return old;
    },
    emit(ev) {
      session.seq += 1;
      events.push(`emit:${ev?.type ?? "?"}`);
    },
    noteUserText() {
      return false;
    },
    subscribe() {
      return () => {};
    },
    activeToolEvents() {
      return [];
    },
    stop() {},
  };
  return session;
}

// 非 live entries 夹具（平铺在 SESSIONS_DIR 根下：scanSessions 认平铺 *.jsonl）；必须在任何 src 模块首次扫描前落盘。
const NONLIVE_ID = "s-any-nonlive";
fs.writeFileSync(
  path.join(tmp, "sessions", "any-point-nonlive.jsonl"),
  [
    { type: "session", id: NONLIVE_ID, cwd: "/tmp/rewind-any-point", timestamp: TS },
    msg("u1", null, "user", "第一问"),
    msg("a1", "u1", "assistant", "答一"),
    msg("u2", "a1", "user", "第二问"),
    msg("a2", "u2", "assistant", "答二"),
    msg("u9", "a1", "user", "旁支旧问"),
  ]
    .map((r) => JSON.stringify(r))
    .join("\n") + "\n",
);
const EMPTY_ID = "s-any-empty";
fs.writeFileSync(
  path.join(tmp, "sessions", "any-point-empty.jsonl"),
  `${JSON.stringify({ type: "session", id: EMPTY_ID, cwd: "/tmp/rewind-any-point", timestamp: TS })}\n`,
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runAssertions(module) {
  const results = [];
  const ok = (name, pass, detail = "") => results.push({ name, ok: Boolean(pass), detail: String(detail ?? "") });

  const hub = module.createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
  const address = await hub.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { authorization: `Bearer ${hub.token}`, "content-type": "application/json" };
  let seq = 0;
  const withSession = async (opts, fn) => {
    const id = `s-any-${(seq += 1)}`;
    const session = makeSession(id, opts);
    hub.registry.live.set(id, session);
    try {
      return await fn(id, session);
    } finally {
      hub.registry.live.delete(id);
    }
  };
  const command = async (id, text) => {
    const res = await fetch(`${base}/v1/sessions/${encodeURIComponent(id)}/command`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text }),
    });
    return { status: res.status, body: await res.json() };
  };
  const get = async (p) => {
    const res = await fetch(`${base}${p}`, { headers: { authorization: headers.authorization } });
    return { status: res.status, body: await res.json() };
  };
  const named = (calls, name) => calls.filter((c) => c.name === name);

  try {
    // ---------- A1 user（before） ----------
    await withSession({}, async (id, session) => {
      const r = await command(id, "/tree u2");
      ok(
        "user 条目 → 200 landing=before leafId=parentId(a1) text=正文",
        r.status === 200 && r.body.ok === true && r.body.command === "tree" && r.body.landing === "before" && r.body.leafId === "a1" && r.body.text === "第二问" && r.body.unchanged !== true && named(session.calls, "prompt")[0]?.payload?.message === "/hub-rewind u2",
        `status=${r.status} body=${JSON.stringify(r.body)}`,
      );
    });

    // ---------- A2 custom_message（before） ----------
    await withSession({}, async (id, session) => {
      const r = await command(id, "/tree c1");
      ok(
        "custom_message → 200 landing=before leafId=parentId(a1) text=注入正文",
        r.status === 200 && r.body.landing === "before" && r.body.leafId === "a1" && r.body.text === "注入说明" && r.body.entryId === "c1",
        `status=${r.status} body=${JSON.stringify(r.body)}`,
      );
    });

    // ---------- A3 assistant（at） ----------
    await withSession({}, async (id, session) => {
      const r = await command(id, "/tree a1");
      ok(
        "assistant 条目 → 200 landing=at leafId=自身(a1) text=null",
        r.status === 200 && r.body.landing === "at" && r.body.leafId === "a1" && r.body.text === null,
        `status=${r.status} body=${JSON.stringify(r.body)}`,
      );
    });

    // ---------- A4 aborted assistant（interrupted，at） ----------
    await withSession({}, async (id, session) => {
      const r = await command(id, "/tree a2");
      ok(
        "aborted assistant（当前 leaf=a2）→ 200 unchanged:true（幂等）且不发 prompt",
        r.status === 200 && r.body.landing === "at" && r.body.leafId === "a2" && r.body.unchanged === true && named(session.calls, "prompt").length === 0,
        `status=${r.status} body=${JSON.stringify(r.body)}`,
      );
    });

    // ---------- A5 旧分支 user（off-path，before） ----------
    await withSession({}, async (id, session) => {
      const r = await command(id, "/tree u9");
      ok(
        "旧分支 user u9 → 200 landing=before leafId=parentId(a1) text=旁支旧问（不限活动路径）",
        r.status === 200 && r.body.landing === "before" && r.body.leafId === "a1" && r.body.text === "旁支旧问",
        `status=${r.status} body=${JSON.stringify(r.body)}`,
      );
    });

    // ---------- A6 不存在的 entryId ⇒ 400 ----------
    await withSession({}, async (id, session) => {
      const r = await command(id, "/tree nope");
      ok(
        "不存在 entryId → 400 invalid_command_args + hint，不发 prompt",
        r.status === 400 && r.body?.error?.code === "invalid_command_args" && typeof r.body?.error?.hint === "string" && r.body.error.hint.length > 0 && named(session.calls, "prompt").length === 0,
        `status=${r.status} body=${JSON.stringify(r.body)}`,
      );
    });

    // ---------- A7 rewind-fidelity-r1：元数据条目（compaction/branch_summary/systemEntry/bashExecution/label）----------
    await withSession({ entries: META_ENTRIES, leafId: "a2" }, async (id, session) => {
      const checks = [
        ["cp1", "compaction 条目"],
        ["bs1", "branch_summary 条目"],
        ["se1", "message role=system（systemEntry）条目"],
        ["be1", "message role=bashExecution 条目"],
        ["l1", "label 条目"],
      ];
      for (const [entryId, name] of checks) {
        const r = await command(id, `/tree ${entryId}`);
        ok(
          `${name} → 200 landing=at leafId=${entryId} text=null（服务端可 /tree 任意 entry）`,
          r.status === 200 &&
            r.body.ok === true &&
            r.body.command === "tree" &&
            r.body.entryId === entryId &&
            r.body.landing === "at" &&
            r.body.leafId === entryId &&
            r.body.text === null &&
            r.body.unchanged !== true &&
            named(session.calls, "prompt").some((c) => c.payload?.message === `/hub-rewind ${entryId}`),
          `status=${r.status} body=${JSON.stringify(r.body)}`,
        );
      }
    });

    // ---------- B1 toolResult（at）且路径上 toolCall 已配对 ⇒ 无 warnings ----------
    await withSession({ entries: TOOL_PAIRED, leafId: "a2" }, async (id, session) => {
      const r = await command(id, "/tree tr1");
      ok(
        "toolResult 条目（配对）→ 200 landing=at leafId=tr1 且无 warnings",
        r.status === 200 && r.body.landing === "at" && r.body.leafId === "tr1" && r.body.warnings === undefined,
        `status=${r.status} body=${JSON.stringify(r.body)}`,
      );
    });

    // ---------- B2 悬挂 toolCall ⇒ warnings（不阻断） ----------
    await withSession({ entries: TOOL_DANGLING, leafId: "a2" }, async (id, session) => {
      const r = await command(id, "/tree ta");
      ok(
        "悬挂 toolCall 的 assistant → 200 带 warnings:[\"dangling_tool_call\"]（不阻断）",
        r.status === 200 && r.body.landing === "at" && r.body.leafId === "ta" && Array.isArray(r.body.warnings) && r.body.warnings.length === 1 && r.body.warnings[0] === "dangling_tool_call",
        `status=${r.status} body=${JSON.stringify(r.body)}`,
      );
    });

    await withSession({ entries: TOOL_DANGLING, leafId: "a2" }, async (id) => {
      const r = await command(id, "/tree u2");
      ok(
        "悬挂 toolCall 路径上的 before 落点（user u2 → parent ta）→ 无 warnings（只对 at 落点告警）",
        r.status === 200 && r.body.landing === "before" && r.body.leafId === "ta" && r.body.warnings === undefined,
        `status=${r.status} body=${JSON.stringify(r.body)}`,
      );
    });

    // ---------- C 幂等：重复 user / 已在 assistant ----------
    await withSession({}, async (id, session) => {
      const first = await command(id, "/tree u2");
      const second = await command(id, "/tree u2");
      ok(
        "重复 /tree u2：第二次 200 unchanged:true 且 prompt 只发 1 次",
        first.status === 200 && second.status === 200 && second.body.unchanged === true && second.body.landing === "before" && second.body.leafId === "a1" && named(session.calls, "prompt").length === 1,
        `first=${JSON.stringify(first.body)} second=${JSON.stringify(second.body)} prompts=${named(session.calls, "prompt").length}`,
      );
    });
    await withSession({ leafId: "a1" }, async (id, session) => {
      const r = await command(id, "/tree a1");
      ok(
        "leaf 已在 a1：/tree a1 → 200 unchanged:true 且不发 prompt",
        r.status === 200 && r.body.unchanged === true && r.body.landing === "at" && r.body.leafId === "a1" && named(session.calls, "prompt").length === 0,
        `status=${r.status} body=${JSON.stringify(r.body)}`,
      );
    });

    // ---------- D 并发：/tree 进 withQueueLock（两个并发 /tree 不交错） ----------
    await withSession({ promptDelayMs: 80 }, async (id, session) => {
      const p1 = command(id, "/tree u2");
      await sleep(15);
      const p2 = command(id, "/tree u1");
      const [r1, r2] = await Promise.all([p1, p2]);
      const ev = session.events;
      const firstPromptDone = ev.findIndex((e) => e.startsWith("prompt_done:"));
      let entryCount = 0;
      let secondEntries = -1;
      for (let i = 0; i < ev.length; i += 1) {
        if (ev[i] === "entries") {
          entryCount += 1;
          if (entryCount === 2) secondEntries = i;
        }
      }
      ok(
        "并发 /tree 串行：第二个请求的 get_entries 在第一个 prompt 完成之后（withQueueLock FIFO）",
        r1.status === 200 && r2.status === 200 && firstPromptDone >= 0 && secondEntries > firstPromptDone && session.maxInflight === 1,
        `r1=${r1.status} r2=${r2.status} maxInflight=${session.maxInflight} events=${ev.join(",")}`,
      );
    });

    // ---------- E 非 live GET /entries 读文件（D-N6-1=A，不 spawn） ----------
    {
      const liveBefore = hub.registry.live.size;
      const full = await get(`/v1/sessions/${NONLIVE_ID}/entries`);
      const expectEntries = ["u1", "a1", "u2", "a2", "u9"];
      ok(
        "非 live GET /entries → 200 读会话文件原始记录（无 session 头行、含旧分支）",
        full.status === 200 &&
          Array.isArray(full.body.entries) &&
          full.body.entries.length === expectEntries.length &&
          full.body.entries.map((e) => e?.id).join(",") === expectEntries.join(",") &&
          full.body.entries.every((e) => e?.type !== "session"),
        `status=${full.status} ids=${(full.body.entries ?? []).map((e) => e?.id).join(",")}`,
      );
      ok(
        "非 live GET /entries → leafId=文件末条树条目(u9)、nextSince=leafId",
        full.body.leafId === "u9" && full.body.nextSince === "u9",
        `leafId=${full.body.leafId} nextSince=${full.body.nextSince}`,
      );
      const limited = await get(`/v1/sessions/${NONLIVE_ID}/entries?limit=2`);
      ok(
        "非 live GET /entries?limit=2 → 取尾部最后 2 条 [a2,u9]，leafId 不变",
        limited.status === 200 && (limited.body.entries ?? []).map((e) => e?.id).join(",") === "a2,u9" && limited.body.leafId === "u9",
        `ids=${(limited.body.entries ?? []).map((e) => e?.id).join(",")} leafId=${limited.body.leafId}`,
      );
      ok("非 live GET /entries 不 spawn（registry.live 大小不变）", hub.registry.live.size === liveBefore && !hub.registry.live.has(NONLIVE_ID), `live ${liveBefore}→${hub.registry.live.size}`);

      const empty = await get(`/v1/sessions/${EMPTY_ID}/entries?since=abc`);
      ok(
        "非 live 空会话（仅 session 头行）→ entries:[] leafId:null nextSince=since",
        empty.status === 200 && Array.isArray(empty.body.entries) && empty.body.entries.length === 0 && empty.body.leafId === null && empty.body.nextSince === "abc",
        `status=${empty.status} body=${JSON.stringify(empty.body)}`,
      );
      const unknown = await get(`/v1/sessions/s-any-unknown-xyz/entries`);
      ok(
        "未知会话 GET /entries → 404 unknown_session",
        unknown.status === 404 && unknown.body?.error?.code === "unknown_session",
        `status=${unknown.status} body=${JSON.stringify(unknown.body)}`,
      );
    }
  } finally {
    try {
      await hub.close?.();
    } catch {
      /* ignore */
    }
  }
  return results;
}

async function loadMutant(mutant, index) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `pi-hub-rewind-any-mut-${index}-`));
  fs.cpSync(SRC, path.join(root, "src"), { recursive: true });
  fs.cpSync(EXT, path.join(root, "extensions"), { recursive: true });
  fs.copyFileSync(PKG, path.join(root, "package.json"));
  const modules = path.join(SRC, "..", "node_modules");
  if (fs.existsSync(modules)) fs.symlinkSync(modules, path.join(root, "node_modules"), "dir");
  for (const { file, find, replace } of mutant.edits) {
    const target = path.join(root, "src", file);
    const source = fs.readFileSync(target, "utf8");
    if (source.split(find).length !== 2) {
      fs.rmSync(root, { recursive: true, force: true });
      throw new Error(`坏样本锚点不唯一/不存在：${mutant.name} ← ${file}`);
    }
    fs.writeFileSync(target, source.replace(find, replace));
  }
  return { module: await import(pathToFileURL(path.join(root, "src", "server.mjs")).href), cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const MUTANTS = [
  {
    name: "landing 语义恒 at（user/custom_message 不再回退到 parentId）",
    edits: [
      {
        file: "sessions-index.mjs",
        find: '  return isUserMessage || entry?.type === "custom_message" ? "before" : "at";',
        replace: '  return "at";',
      },
    ],
  },
  {
    name: "非 live /entries 退回空集（不读会话文件）",
    edits: [
      {
        file: "server.mjs",
        find: "            const records = file ? readSessionRecords(file) : [];",
        replace: "            const records = [];",
      },
      {
        file: "server.mjs",
        find: "            const leafId = effectiveLeafIdFromRecords(entries);",
        replace: "            const leafId = null;",
      },
    ],
  },
  {
    name: "/tree 不持 withQueueLock（并发换叶可交错）",
    edits: [
      {
        file: "server.mjs",
        find: '            if (parsed.cmd.action === "tree") {\n              return json(res, 200, await withQueueLock(session, runCommand));\n            }',
        replace: '            if (parsed.cmd.action === "tree") {\n              return json(res, 200, await runCommand());\n            }',
      },
    ],
  },
];

async function selftest() {
  let bad = 0;
  const real = await runAssertions(await import(pathToFileURL(path.join(SRC, "server.mjs")).href));
  const baselineRed = real.filter((r) => !r.ok);
  if (baselineRed.length) {
    console.error("[selftest] FAIL 真实实现已经是红的");
    for (const r of baselineRed) console.error(`  - ${r.name} — ${r.detail}`);
    bad += 1;
  } else {
    console.log(`[selftest] 真实实现 ${real.length} 条断言全绿（坏样本才有意义）`);
  }
  for (const [i, mutant] of MUTANTS.entries()) {
    let loaded = null;
    try {
      loaded = await loadMutant(mutant, i);
      const failed = (await runAssertions(loaded.module)).filter((r) => !r.ok);
      if (failed.length) {
        console.log(`[selftest] OK ${mutant.name} → 红（${failed.length} 条失败：${failed.map((r) => r.name).slice(0, 2).join(" / ")}）`);
      } else {
        console.error(`[selftest] FAIL ${mutant.name} → 仍绿`);
        bad += 1;
      }
    } catch (err) {
      console.error(`[selftest] FAIL ${mutant.name} → ${err?.message ?? err}`);
      bad += 1;
    } finally {
      loaded?.cleanup();
    }
  }
  return bad;
}

let exitCode = 0;
try {
  if (SELFTEST) {
    exitCode = (await selftest()) === 0 ? 0 : 1;
  } else {
    const results = await runAssertions(await import(pathToFileURL(path.join(SRC, "server.mjs")).href));
    for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
    const failures = results.filter((r) => !r.ok).length;
    console.log(failures === 0 ? `REWIND-ANY-POINT: OK（${results.length} 条断言）` : `REWIND-ANY-POINT: ${failures} FAILURE(S)`);
    assert.equal(failures, 0);
    exitCode = 0;
  }
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
process.exit(exitCode);
