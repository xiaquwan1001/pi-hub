#!/usr/bin/env node
/**
 * `/tree <entryId>`（S1）：同会话原地换叶的服务端契约（零协议变更，走既有 `POST /v1/sessions/:id/command`）。
 *
 * 判据（PLAN hub-rewind-tree-r1 §1 S1）：
 * - 成功：调 `prompt {message:"/hub-rewind <entryId>"}` → `get_entries` 复核 `leafId === 目标 user 的 parentId`
 *   （根为 null）→ 回 `{ok:true, command:"tree", entryId, text, leafId, message}`；
 *   **零次 fork/clone**、零 rekey、不 emit `forked`、不广播 `session_added`、会话 id 不变；
 * - 流式/压缩中 ⇒ 409 `busy` + hint；
 * - 锚点不存在 / 非 user / 不在当前活动分支 ⇒ 400 `invalid_command_args` + hint（不编造）；
 * - 扩展缺失（`get_commands` 无 `hub-rewind`）⇒ 409 `unsupported_native_command` + hint（不偷偷 fork）；
 * - 换叶未生效（leafId 对不上 / prompt 未 handled）⇒ 409 `busy` + 中文 hint（具体原因在 hint），不谎报成功；
 * - 无参/多参 ⇒ 400 `invalid_command_args`；
 * - attach 会话 ⇒ 409 `attached_read_only` + hint（只读跟随，不谎报成功、不 fork）；
 * - 换叶成功后立即 `GET /v1/sessions/:id/history` 只返回目标之前（live 按 get_entries 活动路径，不读旧分支文件）；
 * - live `/history` 的 `get_entries` 短 TTL 缓存（REVIEW-DELTA P2-2）：连续请求命中缓存不重复 RPC；
 *   写入口（prompt）/会话状态变化/`/tree` 换叶后缓存失效，换叶后立刻 `/history` 必读新分支（不得被旧缓存骗）。
 *
 * 不 spawn 真 pi：假 live 会话直接塞进 `hub.registry.live`（同 `test/fork-anchor.mjs` 范式）。
 * `--selftest`：把 `src/`+`extensions/` 复制到临时目录，把 tree hook 「改回 fork」必须变红。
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
const tmp = fs.mkdtempSync(path.join(TMP_BASE, "rewind-tree-"));
for (const d of ["config", "uploads", "sessions", "runs"]) fs.mkdirSync(path.join(tmp, d), { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = path.join(tmp, "sessions");
process.env.PI_SUBAGENT_RUNS_DIR = path.join(tmp, "runs");
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;

const TS = "2026-01-01T00:00:00.000Z";
const msg = (id, parentId, role, text) => ({
  type: "message",
  id,
  parentId,
  timestamp: TS,
  message: { role, content: [{ type: "text", text }], ...(role === "assistant" ? { stopReason: "end_turn" } : {}) },
});
// 当前活动分支：u1 → a1 → u2 → a2（leaf=a2）；另有旁支旧消息 u9（parent=a1）不在活动路径上
const ENTRIES = [
  msg("u1", null, "user", "第一问"),
  msg("a1", "u1", "assistant", "答一"),
  msg("u2", "a1", "user", "第二问"),
  msg("a2", "u2", "assistant", "答二"),
  msg("u9", "a1", "user", "旁支旧问"),
];
const LEAF = "a2";
const TEXT_OF = new Map([["u1", "第一问"], ["u2", "第二问"], ["u9", "旁支旧问"]]);

function makeSession(id, opts = {}) {
  const {
    entries = ENTRIES,
    leafId: initialLeaf = LEAF,
    hubRewind = true,
    isStreaming = false,
    isCompacting = false,
    promptBehavior = "normal",
    sessionFile = null,
    mode = null,
  } = opts;
  const calls = [];
  const emitted = [];
  const listeners = [];
  let leafId = initialLeaf;
  const session = {
    id,
    sessionFile,
    ...(mode ? { mode } : {}),
    name: "回滚树测试",
    cwd: "/tmp/rewind-tree",
    model: null,
    status: isStreaming ? "running" : "idle",
    isStreaming,
    isCompacting,
    firstUserText: "第一问",
    lastActivity: Date.now(),
    startedAt: Date.now(),
    seq: 0,
    state: { sessionName: "回滚树测试" },
    closed: false,
    calls,
    emitted,
    rekeyCalls: 0,
    get leafId() {
      return leafId;
    },
    snapshot() {
      return {
        id: session.id,
        name: session.name,
        cwd: session.cwd,
        model: null,
        status: session.status,
        sessionFile,
        sessionName: session.state.sessionName,
        isStreaming: session.isStreaming,
        isCompacting: session.isCompacting,
      };
    },
    async command(name, payload) {
      calls.push({ name, payload });
      if (name === "get_entries") return { entries, leafId };
      if (name === "get_commands") {
        const commands = hubRewind ? [{ name: "hub-rewind", description: "rewind", source: "extension" }] : [{ name: "other" }];
        return { commands };
      }
      if (name === "prompt") {
        const match = /^\/hub-rewind\s+(\S+)$/.exec(String(payload?.message ?? ""));
        if (!match) return { disposition: "started" };
        if (promptBehavior === "not_handled") return { disposition: "started" };
        if (promptBehavior === "mismatch") return { disposition: "handled" };
        const target = entries.find((e) => e.id === match[1]);
        if (target) leafId = target.parentId ?? null;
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
      emitted.push(ev);
    },
    noteUserText() {
      return false;
    },
    subscribe(write) {
      listeners.push(write);
      return () => {
        const i = listeners.indexOf(write);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
    activeToolEvents() {
      return [];
    },
    stop() {},
  };
  return session;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await sleep(20);
  }
  return false;
}

async function runAssertions(module) {
  const results = [];
  const ok = (name, pass, detail = "") => results.push({ name, ok: Boolean(pass), detail: String(detail ?? "") });

  const hub = module.createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
  const address = await hub.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { authorization: `Bearer ${hub.token}`, "content-type": "application/json" };
  let seq = 0;
  const withSession = async (opts, fn) => {
    const id = `s-rewind-${(seq += 1)}`;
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
  const named = (calls, name) => calls.filter((c) => c.name === name);

  try {
    // ---------- R1 成功路径：同会话原地换叶 ----------
    await withSession({}, async (id, session) => {
      // 另开一个会话连 SSE：证明不会广播 session_added/forked
      const obsId = `s-obs-${(seq += 1)}`;
      const observer = makeSession(obsId, {});
      hub.registry.live.set(obsId, observer);
      const ac = new AbortController();
      const observed = [];
      let reader = null;
      try {
        const sseRes = await fetch(`${base}/v1/sessions/${obsId}/events?since=0`, { headers: { authorization: headers.authorization }, signal: ac.signal });
        reader = sseRes.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        (async () => {
          try {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              buf += decoder.decode(value, { stream: true });
              let idx;
              while ((idx = buf.indexOf("\n\n")) >= 0) {
                const frame = buf.slice(0, idx);
                buf = buf.slice(idx + 2);
                const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
                if (!dataLine) continue;
                try {
                  observed.push(JSON.parse(dataLine.slice(6)));
                } catch {
                  /* ignore */
                }
              }
            }
          } catch {
            /* aborted */
          }
        })();
        await waitFor(() => observed.some((ev) => ev.type === "live"));
        const r = await command(id, "/tree u2");
        await sleep(150);
        ok(
          "成功：/tree u2 → 200 {ok,command:tree,entryId,text,leafId,message}",
          r.status === 200 &&
            r.body.ok === true &&
            r.body.command === "tree" &&
            r.body.entryId === "u2" &&
            r.body.text === "第二问" &&
            r.body.leafId === "a1" &&
            typeof r.body.message === "string",
          `status=${r.status} body=${JSON.stringify(r.body)}`,
        );
        ok("零次 fork/clone（原地换叶，不新建会话）", named(session.calls, "fork").length === 0 && named(session.calls, "clone").length === 0, session.calls.map((c) => c.name).join(","));
        ok("零 rekey / 零 get_state（会话 id/文件不变）", session.rekeyCalls === 0 && named(session.calls, "get_state").length === 0 && session.id === id, `rekey=${session.rekeyCalls} id=${session.id}`);
        ok("零 emit（不广播 forked）", session.emitted.length === 0, JSON.stringify(session.emitted));
        ok(
          "SSE 未广播 session_added/forked",
          observer.emitted.length === 0 && !observed.some((ev) => ev.type === "session_added" || ev.type === "forked"),
          observed.map((ev) => ev.type).join(","),
        );
        ok(
          "经扩展命令通道：prompt /hub-rewind u2 + 两次 get_entries 复核 leafId",
          named(session.calls, "prompt")[0]?.payload?.message === "/hub-rewind u2" && named(session.calls, "get_entries").length === 2,
          session.calls.map((c) => `${c.name}:${JSON.stringify(c.payload)}`).join(" | "),
        );
        ok("会话 id 未换：registry 仍是原 id/对象", hub.registry.live.get(id) === session, String(hub.registry.live.get(id) === session));
      } finally {
        ac.abort();
        try {
          await reader?.cancel();
        } catch {
          /* ignore */
        }
        hub.registry.live.delete(obsId);
      }
    });

    // ---------- R2 根消息（parentId null）也能回滚 ----------
    await withSession({}, async (id, session) => {
      const r = await command(id, "/tree u1");
      ok(
        "根 user 消息回滚 → leafId=null（resetLeaf）",
        r.status === 200 && r.body.ok === true && r.body.entryId === "u1" && r.body.text === "第一问" && r.body.leafId === null && named(session.calls, "prompt")[0]?.payload?.message === "/hub-rewind u1",
        `status=${r.status} body=${JSON.stringify(r.body)}`,
      );
    });

    // ---------- R3 锚点校验（不存在/非 user/不在活动分支） ----------
    for (const [label, anchor] of [["不存在", "nope"], ["assistant 条目", "a1"], ["不在活动分支的 user", "u9"]]) {
      await withSession({}, async (id, session) => {
        const r = await command(id, `/tree ${anchor}`);
        ok(
          `锚点${label} → 400 invalid_command_args + hint（且不发 prompt）`,
          r.status === 400 && r.body?.error?.code === "invalid_command_args" && typeof r.body?.error?.hint === "string" && r.body.error.hint.length > 0 && named(session.calls, "prompt").length === 0,
          `status=${r.status} body=${JSON.stringify(r.body)} calls=${session.calls.map((c) => c.name).join(",")}`,
        );
      });
    }

    // ---------- R4 参数校验 ----------
    for (const [label, text] of [["无参", "/tree"], ["多参", "/tree u1 u2"]]) {
      await withSession({}, async (id, session) => {
        const r = await command(id, text);
        ok(
          `/tree ${label} → 400 invalid_command_args`,
          r.status === 400 && r.body?.error?.code === "invalid_command_args" && named(session.calls, "prompt").length === 0,
          `status=${r.status} body=${JSON.stringify(r.body)}`,
        );
      });
    }

    // ---------- R5 流式/压缩中 ⇒ 409 busy ----------
    for (const [label, opts] of [["流式中", { isStreaming: true }], ["压缩中", { isCompacting: true }]]) {
      await withSession(opts, async (id, session) => {
        const r = await command(id, "/tree u2");
        ok(
          `${label} → 409 busy + hint（不碰 get_entries/prompt）`,
          r.status === 409 && r.body?.error?.code === "busy" && typeof r.body?.error?.hint === "string" && r.body.error.hint.length > 0 && session.calls.length === 0,
          `status=${r.status} body=${JSON.stringify(r.body)} calls=${session.calls.map((c) => c.name).join(",")}`,
        );
      });
    }

    // ---------- R6 扩展未加载 ⇒ 409 unsupported_native_command + hint（不偷偷 fork） ----------
    await withSession({ hubRewind: false }, async (id, session) => {
      const r = await command(id, "/tree u2");
      ok(
        "扩展缺失 → 409 unsupported_native_command + hint；不发 prompt / 不 fork",
        r.status === 409 &&
          r.body?.error?.code === "unsupported_native_command" &&
          typeof r.body?.error?.hint === "string" &&
          r.body.error.hint.length > 0 &&
          named(session.calls, "prompt").length === 0 &&
          named(session.calls, "fork").length === 0,
        `status=${r.status} body=${JSON.stringify(r.body)} calls=${session.calls.map((c) => c.name).join(",")}`,
      );
    });

    // ---------- R7 换叶未生效/未 handled ⇒ 409 busy + 中文 hint（具体原因在 hint），不谎报成功 ----------
    for (const [label, behavior, hintWord] of [
      ["leafId 与目标不一致", "mismatch", "leafId"],
      ["prompt 未被扩展处理", "not_handled", "handled"],
    ]) {
      await withSession({ promptBehavior: behavior }, async (id, session) => {
        const r = await command(id, "/tree u2");
        ok(
          `${label} → 409 busy + hint（含「${hintWord}」；不谎报成功、不 rekey）`,
          r.status === 409 &&
            r.body?.error?.code === "busy" &&
            typeof r.body?.error?.hint === "string" &&
            r.body.error.hint.length > 0 &&
            r.body.error.hint.includes(hintWord) &&
            r.body.ok !== true &&
            session.rekeyCalls === 0 &&
            session.emitted.length === 0,
          `status=${r.status} body=${JSON.stringify(r.body)}`,
        );
      });
    }

    // ---------- R9 换叶后 /history 按活动路径（REVIEW-CA P1：旧分支从视图消失） ----------
    {
      const file = path.join(tmp, "sessions", `rewind-tree-hist-${(seq += 1)}.jsonl`);
      // 文件末条仍指向换叶前的旧分支（u1→a1→u2→a2），而 /tree u2 后 live leafId = a1
      fs.writeFileSync(file, `${ENTRIES.filter((e) => e.id !== "u9").map((e) => JSON.stringify(e)).join("\n")}\n`);
      await withSession({ sessionFile: file }, async (id, session) => {
        const r = await command(id, "/tree u2");
        const hres = await fetch(`${base}/v1/sessions/${encodeURIComponent(id)}/history`, {
          headers: { authorization: headers.authorization },
        });
        const hbody = await hres.json();
        const texts = (hbody?.messages ?? []).map((m) => m.text);
        ok(
          "/tree u2 后 GET /history 只返回目标之前（u1,a1；旧分支 u2,a2 消失）",
          r.status === 200 && hres.status === 200 && JSON.stringify(texts) === JSON.stringify(["第一问", "答一"]) && hbody?.source === "live" && !("fromFile" in hbody),
          `tree=${r.status} hist=${hres.status} texts=${JSON.stringify(texts)} body=${JSON.stringify(hbody).slice(0, 200)}`,
        );
        ok(
          "/tree 后 /history 条目仍带 entryId 且 turnIndex/messageIndex 重算（u1=1/0, a1=1/1）",
          (hbody?.messages ?? []).map((m) => `${m.entryId}:${m.turnIndex}:${m.messageIndex}`).join(",") === "u1:1:0,a1:1:1" && hbody?.total === 2,
          JSON.stringify((hbody?.messages ?? []).map((m) => `${m.entryId}:${m.turnIndex}:${m.messageIndex}`)),
        );
        ok("换叶后 /history 仍零 fork/rekey", named(session.calls, "fork").length === 0 && session.rekeyCalls === 0);
      });
    }

    // ---------- R9b 根回滚（/tree u1 → leafId=null）：/history 不得回落旧分支文件 ----------
    {
      const file = path.join(tmp, "sessions", `rewind-tree-root-${(seq += 1)}.jsonl`);
      fs.writeFileSync(file, `${ENTRIES.filter((e) => e.id !== "u9").map((e) => JSON.stringify(e)).join("\n")}\n`);
      await withSession({ sessionFile: file }, async (id, session) => {
        const r = await command(id, "/tree u1");
        const hres = await fetch(`${base}/v1/sessions/${encodeURIComponent(id)}/history`, {
          headers: { authorization: headers.authorization },
        });
        const hbody = await hres.json();
        const texts = (hbody?.messages ?? []).map((m) => m.text);
        ok(
          "根回滚 /tree u1 后 GET /history 为空（不回落旧分支文件）",
          r.status === 200 && session.leafId === null && hres.status === 200 && texts.length === 0 && hbody?.total === 0 && hbody?.source === "live" && !("fromFile" in hbody),
          `tree=${r.status} leafId=${session.leafId} hist=${hres.status} texts=${JSON.stringify(texts)} body=${JSON.stringify(hbody).slice(0, 200)}`,
        );
      });
    }

    // ---------- R10 attach 会话：只读跟随，/tree 诚实拒（REVIEW-SW P2-2） ----------
    await withSession({ mode: "attached" }, async (id, session) => {
      const r = await command(id, "/tree u2");
      ok(
        "attach 会话 /tree → 409 attached_read_only + hint（不谎报成功、不 fork、不碰 get_entries/prompt）",
        r.status === 409 &&
          r.body?.error?.code === "attached_read_only" &&
          r.body?.error?.hint === "attach 只读跟随：回滚请在桌面端做" &&
          r.body.ok !== true &&
          session.calls.length === 0 &&
          session.rekeyCalls === 0 &&
          session.emitted.length === 0,
        `status=${r.status} body=${JSON.stringify(r.body)} calls=${session.calls.map((c) => c.name).join(",")}`,
      );
    });

    // ---------- R11 live /history 的 get_entries 短 TTL 缓存（REVIEW-DELTA P2-2） ----------
    {
      const historyOf = async (id) => {
        const res = await fetch(`${base}/v1/sessions/${encodeURIComponent(id)}/history`, {
          headers: { authorization: headers.authorization },
        });
        return { status: res.status, body: await res.json() };
      };
      // R11a：同一会话连续两次 /history：第二次命中缓存（get_entries 调用次数不增），内容一致
      await withSession({}, async (id, session) => {
        const h1 = await historyOf(id);
        const c1 = named(session.calls, "get_entries").length;
        const h2 = await historyOf(id);
        const c2 = named(session.calls, "get_entries").length;
        const texts = (h) => (h.body?.messages ?? []).map((m) => m.text);
        ok(
          "缓存：连续两次 GET /history 只发 1 次 get_entries（第二次命中短 TTL 缓存）",
          h1.status === 200 && h2.status === 200 && JSON.stringify(texts(h1)) === JSON.stringify(texts(h2)) && c1 === 1 && c2 === 1,
          `status=${h1.status}/${h2.status} calls=${c1}→${c2} texts=${JSON.stringify(texts(h2))}`,
        );
      });
      // R11b：会话状态变化（status/seq 变）⇒ 指纹失效，重新 get_entries
      await withSession({}, async (id, session) => {
        await historyOf(id);
        const c1 = named(session.calls, "get_entries").length;
        session.state.status = "running";
        session.seq += 1;
        const h2 = await historyOf(id);
        const c2 = named(session.calls, "get_entries").length;
        ok(
          "缓存：会话状态变化（state.status/seq）后失效并重新 get_entries",
          c1 === 1 && c2 === 2 && h2.status === 200,
          `calls=${c1}→${c2} status=${h2.status}`,
        );
      });
      // R11c：prompt 写入 ⇒ 显式失效（假会话不 emit/不改状态，只能靠写入口失效出来）
      await withSession({}, async (id, session) => {
        await historyOf(id);
        const c1 = named(session.calls, "get_entries").length;
        const pres = await fetch(`${base}/v1/sessions/${encodeURIComponent(id)}/prompt`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "写入后重读" }),
        });
        const pbody = await pres.json();
        const h2 = await historyOf(id);
        const c2 = named(session.calls, "get_entries").length;
        ok(
          "缓存：prompt 写入后失效并重新 get_entries（不用旧缓存顶替）",
          pres.status === 200 && pbody?.disposition === "started" && c1 === 1 && c2 === 2 && h2.status === 200,
          `prompt=${pres.status} calls=${c1}→${c2} body=${JSON.stringify(pbody)}`,
        );
      });
      // R11d：换叶后立刻 /history 必须读新分支（缓存先被旧分支预热，/tree 后不得被旧缓存骗）
      {
        const file = path.join(tmp, "sessions", `rewind-tree-cache-branch-${(seq += 1)}.jsonl`);
        fs.writeFileSync(file, `${ENTRIES.filter((e) => e.id !== "u9").map((e) => JSON.stringify(e)).join("\n")}\n`);
        await withSession({ sessionFile: file }, async (id, session) => {
          const h1 = await historyOf(id);
          const beforeTexts = (h1.body?.messages ?? []).map((m) => m.text);
          const c1 = named(session.calls, "get_entries").length;
          const r = await command(id, "/tree u2");
          const h2 = await historyOf(id);
          const afterTexts = (h2.body?.messages ?? []).map((m) => m.text);
          ok(
            "缓存：/tree 换叶后立刻 GET /history 读新分支（旧分支缓存已失效，不读旧分支）",
            r.status === 200 &&
              JSON.stringify(beforeTexts) === JSON.stringify(["第一问", "答一", "第二问", "答二"]) &&
              JSON.stringify(afterTexts) === JSON.stringify(["第一问", "答一"]) &&
              h2.status === 200,
            `tree=${r.status} before=${JSON.stringify(beforeTexts)} after=${JSON.stringify(afterTexts)} calls=${c1}→${named(session.calls, "get_entries").length}`,
          );
        });
      }
    }

    // ---------- R8 扩展文件静态契约（无法 spawn 真 pi，钉住注册名与 navigateTree 调用） ----------
    {
      const extSrc = fs.readFileSync(path.join(EXT, "hub-tree.js"), "utf8");
      ok(
        "extensions/hub-tree.js 注册 hub-rewind 并调 ctx.navigateTree(..., { summarize: false })",
        /registerCommand\(\s*"hub-rewind"/.test(extSrc) && /ctx\.navigateTree\(/.test(extSrc) && /summarize:\s*false/.test(extSrc),
        extSrc.slice(0, 80),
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `pi-hub-rewind-tree-mut-${index}-`));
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
    name: "改回 fork（tree hook 调 session.command(\"fork\") 而不原地换叶）",
    edits: [
      {
        file: "server.mjs",
        find: "              tree: (payload) => navigateSessionTree(session, payload.entryId),",
        replace:
          '              tree: async (payload) => {\n' +
          '                await session.command("fork", { entryId: payload.entryId });\n' +
          '                return { entryId: payload.entryId, text: null, leafId: null, message: "已分叉" };\n' +
          "              },",
      },
    ],
  },
  {
    name: "改回文件口径（/history live 分支不用 get_entries 活动路径）",
    edits: [
      {
        file: "server.mjs",
        find: "            if (treeResolved) {",
        replace: "            if (false) {",
      },
    ],
  },
  {
    name: "改回无稳定 code（/tree 两条未生效 409 分支去掉 busy）",
    edits: [
      {
        file: "server.mjs",
        find: 'const err = new HttpError(409, "pi 没有把 /hub-rewind 交给扩展执行（树导航未发生）", "busy");',
        replace: 'const err = new HttpError(409, "pi 没有把 /hub-rewind 交给扩展执行（树导航未发生）");',
      },
      {
        file: "server.mjs",
        find: 'const err = new HttpError(409, `树导航未生效：leafId=${JSON.stringify(leafId)} 与目标 user 消息的 parentId=${JSON.stringify(expected)} 不一致`, "busy");',
        replace: 'const err = new HttpError(409, `树导航未生效：leafId=${JSON.stringify(leafId)} 与目标 user 消息的 parentId=${JSON.stringify(expected)} 不一致`);',
      },
    ],
  },
  {
    name: "拆掉 /history 树缓存失效（写入口与 /tree 都不清缓存）",
    edits: [
      {
        file: "server.mjs",
        find: "    if (!readOnly) invalidateHistoryTreeCache(live);",
        replace: "    if (false) invalidateHistoryTreeCache(live);",
      },
      {
        file: "server.mjs",
        find: '  invalidateHistoryTreeCache(session);\n  if (result?.disposition !== "handled") {',
        replace: '  // mutant: no invalidation\n  if (result?.disposition !== "handled") {',
      },
      {
        file: "server.mjs",
        find: "  invalidateHistoryTreeCache(session);\n  return {\n    entryId,",
        replace: "  return {\n    entryId,",
      },
    ],
  },
  {
    name: "缓存不看状态指纹（状态变化后仍命中旧缓存）",
    edits: [
      {
        file: "server.mjs",
        find: "  if (Date.now() - cached.at >= HISTORY_TREE_TTL_MS || cached.fingerprint !== historyTreeFingerprint(session)) {",
        replace: "  if (Date.now() - cached.at >= HISTORY_TREE_TTL_MS) {",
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
    console.log(failures === 0 ? `REWIND-TREE: OK（${results.length} 条断言）` : `REWIND-TREE: ${failures} FAILURE(S)`);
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
