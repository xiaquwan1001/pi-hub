#!/usr/bin/env node
/**
 * 分叉锚点（`POST /v1/sessions/:id/fork`）契约：`entryId` > `userIndex` > 无锚兜底，服务端不再静默改锚。
 *
 * 用户诉求（2026-12-14 15:52 截图）：网页端「编辑并重发」不是在原地分叉，而是**从第一次对话开头**
 * 直接分叉。根因（PLAN fork-anchor-r1 §0）：
 *   - `web/actions.js#forkSession` 只发 `{userIndex}`，而它在**已载入的分页窗口**里数下标 ⇒ 历史没翻全时
 *     下标偏小，服务端 `get_fork_messages()[userIndex]` 就取到会话开头那条 user 消息；
 *   - `src/server.mjs#forkSession` 对取不出的 `userIndex` **静默兜底**成「最后一条 user 消息」⇒ 客户端拿到
 *     一次成功但落点错误的 fork（比 400 更坏）。
 *
 * 冻结口径（PLAN §1）：锚点优先级 `entryId` > `userIndex` > 无锚；给了锚却解析不出 ⇒
 * `400 fork_anchor_unresolved`；两个都没给才回退「最后一条 user 消息」；响应带
 * `anchor: "entryId" | "userIndex" | "lastUser"`（`clone:true` 时 `"clone"`）。
 *
 * 覆盖：F1 entryId 优先（原值透传、不碰 `get_fork_messages`）· F2 越界/非整数 userIndex 必 400 ·
 * F3 旧调用兜底 + 三种 anchor 标记 + clone · F4 web 源码断言（entryId 优先；`userIndexFor` 只在
 * 「历史完整」守卫之后）。
 *
 * `--selftest`：三组服务端坏样本（无 entryId 优先 / 越界不再 400 / anchor 恒 lastUser）各打一份
 * `src/` 副本，必须各自变红；另加一组 `web/actions.js` 文本坏样本（把 `userIndexFor` 提到守卫之前），
 * 证明 F4 不是恒真。
 *
 * 不 spawn 真 pi、不联网：假 session 直接塞进 `hub.registry.live`（`requireLive` 只查 registry）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.join(HERE, "..");
const SRC = path.join(HUB, "src");
const WEB_ACTIONS = path.join(HUB, "..", "pi-hub-web", "actions.js");
const PKG = path.join(HUB, "package.json");
const SELFTEST = process.argv.includes("--selftest");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-fork-anchor-"));
const SESSIONS = path.join(tmp, "sessions", "--tmp-fork--");
fs.mkdirSync(SESSIONS, { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = path.join(tmp, "sessions");
// forkSession 现在会在 fork 前查活跃子代理（409 busy 护栏）：夹具根必须隔离，别读本机真实 run 目录。
process.env.PI_SUBAGENT_RUNS_DIR = path.join(tmp, "runs");
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;

/** 会话文件夹具：3 轮（user/assistant 各一条），`rec.id` 就是 fork 认的 entryId。 */
const TURNS = [
  { user: "u1", ai: "a1", text: "第一问" },
  { user: "u2", ai: "a2", text: "第二问" },
  { user: "u3", ai: "a3", text: "第三问" },
];
const TEXT_OF = new Map(TURNS.flatMap((t) => [[t.user, t.text], [t.ai, `答：${t.text}`]]));
const HISTORY_FILE = path.join(SESSIONS, "fork-anchor.jsonl");
{
  const recs = [{ type: "session", id: "sess-fork-anchor", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp/fork" }];
  for (const t of TURNS) {
    recs.push({ type: "message", id: t.user, timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: [{ type: "text", text: t.text }] } });
    recs.push({ type: "message", id: t.ai, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "assistant", content: [{ type: "text", text: `答：${t.text}` }], stopReason: "stop" } });
  }
  fs.writeFileSync(HISTORY_FILE, `${recs.map((r) => JSON.stringify(r)).join("\n")}\n`);
}
/** pi 的 `get_fork_messages`：只列 user 消息，`entryId` 与文件 `rec.id` 同源。 */
const FORKABLES = TURNS.map((t, i) => ({ entryId: t.user, text: t.text, index: i }));

/**
 * 假 live 会话：只实现 `forkSession` 用到的面（snapshot/command/rekey/emit）。
 * `calls` 记录所有 RPC，断言靠它证明「用了哪种锚点、有没有碰 get_fork_messages」。
 */
function makeSession(id, { sessionFile = HISTORY_FILE, forkables = FORKABLES, newId = `${id}-forked` } = {}) {
  const calls = [];
  const session = {
    id,
    name: "原会话",
    cwd: "/tmp/fork",
    model: null,
    status: "idle",
    isStreaming: false,
    isCompacting: false,
    firstUserText: TURNS[0].text,
    lastActivity: Date.now(),
    startedAt: Date.now(),
    state: { sessionName: "原会话" },
    closed: false,
    calls,
    snapshot() {
      return {
        id: session.id,
        name: session.name,
        cwd: session.cwd,
        model: null,
        status: session.status,
        sessionFile,
        sessionName: session.state.sessionName,
      };
    },
    async command(name, payload) {
      calls.push({ name, payload });
      if (name === "clone") return { text: null };
      if (name === "get_fork_messages") return { messages: forkables };
      if (name === "fork") return { text: TEXT_OF.get(payload?.entryId) ?? null };
      if (name === "get_state") {
        return { sessionId: newId, sessionFile: null, sessionName: session.name, cwd: session.cwd, model: null };
      }
      if (name === "set_session_name") return {};
      return {};
    },
    rekey(patch) {
      const old = session.id;
      Object.assign(session, patch);
      return old;
    },
    emit() {},
    stop() {},
  };
  return session;
}

/** F4 用的源码断言：从 `web/actions.js` 文本里切出 `forkAnchorFor` / `forkSession` 的函数体。 */
function fnBody(source, name) {
  const start = source.indexOf(`function ${name}(`);
  if (start < 0) return "";
  const end = source.indexOf("\n}\n", start);
  return end < 0 ? source.slice(start) : source.slice(start, end);
}

/** 锚点顺序：`entryId` 先取 ⇒ 然后「历史完整」守卫 ⇒ 最后才 `userIndexFor`。 */
function webAnchorOrder(actionsSource) {
  const body = fnBody(actionsSource, "forkAnchorFor");
  const iEntry = body.indexOf("entryId");
  const iGuard = body.indexOf("historyRaw.length < state.historyTotal");
  const iUse = body.indexOf("userIndexFor(");
  return iEntry >= 0 && iGuard >= 0 && iUse >= 0 && iEntry < iGuard && iGuard < iUse;
}

/**
 * 对一份 `createHubServer` 跑全部断言。
 * @param {{ createHubServer: Function }} module
 * @param {string} actionsSource `web/actions.js` 的文本（F4 源码断言 + 坏样本自证都吃这份）
 * @returns {Promise<{name: string, ok: boolean, detail: string}[]>}
 */
async function runAssertions(module, actionsSource) {
  const results = [];
  const ok = (name, pass, detail = "") => results.push({ name, ok: Boolean(pass), detail: String(detail ?? "") });
  /** 坏样本自证：同一条断言在坏样本值上必须为假，否则这条断言恒真。 */
  const okWithBadSample = (name, assertion, good, bad, detail = "") => {
    const green = assertion(good) === true;
    const red = assertion(bad) === false;
    ok(`${name}（坏样本自证：${red ? "红" : "恒真 ✗"}）`, green && red, detail);
  };

  const hub = module.createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
  const address = await hub.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { authorization: `Bearer ${hub.token}`, "content-type": "application/json" };
  let seq = 0;
  /** 起一条假 live 会话、发一次 fork，返回 `{status, body, calls}`。 */
  const fork = async (body, opts = {}) => {
    const id = `s-fork-${seq += 1}`;
    const session = makeSession(id, opts);
    hub.registry.live.set(id, session);
    const res = await fetch(`${base}/v1/sessions/${encodeURIComponent(id)}/fork`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json(), calls: session.calls };
  };
  const named = (calls, name) => calls.filter((c) => c.name === name);
  const forkedAt = (calls) => named(calls, "fork")[0]?.payload?.entryId ?? null;
  /** 400 fork_anchor_unresolved 的判定：状态 + 错误码 + 一条 fork 都没发（没落错位置）。 */
  const isUnresolved = (r) => r.status === 400 && r.body?.error?.code === "fork_anchor_unresolved" && named(r.calls, "fork").length === 0;

  try {
    // ---------- F1 entryId 优先 ----------
    {
      const r = await fork({ entryId: "u2" });
      ok("entryId=u2 → 201 且 anchor=entryId", r.status === 201 && r.body.anchor === "entryId",
        `status=${r.status} anchor=${r.body.anchor}`);
      ok("entryId 原值透传给 pi 的 fork", forkedAt(r.calls) === "u2", JSON.stringify(named(r.calls, "fork")));
      ok("走了 entryId 就不碰 get_fork_messages", named(r.calls, "get_fork_messages").length === 0,
        r.calls.map((c) => c.name).join(","));
      ok("回传的 text 是被分叉那条 user 消息", r.body.text === "第二问", String(r.body.text));
      okWithBadSample("用了 entryId 锚点（不是退回 userIndex/lastUser）",
        (x) => x.anchor === "entryId" && x.entryId === "u2",
        { anchor: r.body.anchor, entryId: forkedAt(r.calls) },
        { anchor: "userIndex", entryId: "u1" },
        `anchor=${r.body.anchor} entryId=${forkedAt(r.calls)}`);

      // entryId 与 userIndex 同时给：entryId 必须胜出（userIndex 只在历史窗口内可信，别让它顶掉精确锚点）
      const both = await fork({ entryId: "u2", userIndex: 0 });
      ok("entryId+userIndex 同时给 → entryId 胜出（anchor=entryId / 不发 get_fork_messages）",
        both.status === 201 && both.body.anchor === "entryId" && forkedAt(both.calls) === "u2"
          && named(both.calls, "get_fork_messages").length === 0,
        `status=${both.status} anchor=${both.body.anchor} entryId=${forkedAt(both.calls)}`);

      const empty = await fork({ entryId: "" });
      ok("entryId 给了但不是可用字符串（空串）→ 400 fork_anchor_unresolved",
        isUnresolved(empty), `status=${empty.status} code=${empty.body?.error?.code}`);
      const notString = await fork({ entryId: 42 });
      ok("entryId 非字符串 → 400 fork_anchor_unresolved", isUnresolved(notString),
        `status=${notString.status} code=${notString.body?.error?.code}`);
    }

    // ---------- F2 越界必 400（不再静默改锚） ----------
    {
      const over = await fork({ userIndex: 99 });
      ok("userIndex=99（只有 3 条 user）→ 400 fork_anchor_unresolved（不是 201）",
        isUnresolved(over), `status=${over.status} code=${over.body?.error?.code}`);
      okWithBadSample("越界 userIndex 被拒（而不是静默落到 lastUser）",
        (r) => r.status === 400 && r.forked === false,
        { status: over.status, forked: named(over.calls, "fork").length > 0 },
        { status: 201, forked: true },
        `status=${over.status} forked=${named(over.calls, "fork").length > 0}`);

      const negative = await fork({ userIndex: -1 });
      ok("userIndex=-1 → 400 fork_anchor_unresolved", isUnresolved(negative),
        `status=${negative.status} code=${negative.body?.error?.code}`);
      const stringy = await fork({ userIndex: "1" });
      ok("userIndex 是字符串 \"1\"（非整数）→ 400 fork_anchor_unresolved", isUnresolved(stringy),
        `status=${stringy.status} code=${stringy.body?.error?.code}`);

      // get_fork_messages 失败（RPC 降级）：同样不许兜底
      const broken = await fork({ userIndex: 1 }, { forkables: null });
      ok("get_fork_messages 取不到（messages=null）→ 仍是 400（不兜底）",
        broken.status === 400 && broken.body?.error?.code === "fork_anchor_unresolved"
          && named(broken.calls, "fork").length === 0,
        `status=${broken.status} code=${broken.body?.error?.code}`);
    }

    // ---------- F3 合法 userIndex / 旧调用兜底 / clone ----------
    {
      const byIndex = await fork({ userIndex: 1 });
      ok("userIndex=1 → 201 且 anchor=userIndex", byIndex.status === 201 && byIndex.body.anchor === "userIndex",
        `status=${byIndex.status} anchor=${byIndex.body.anchor}`);
      ok("userIndex=1 经 get_fork_messages 解析成第 2 条 user 的 entryId（原值）",
        forkedAt(byIndex.calls) === "u2" && named(byIndex.calls, "get_fork_messages").length === 1,
        `entryId=${forkedAt(byIndex.calls)} calls=${byIndex.calls.map((c) => c.name).join(",")}`);
      ok("userIndex 分支回传的 text 是第 2 条 user 消息", byIndex.body.text === "第二问", String(byIndex.body.text));

      const legacy = await fork({});
      ok("两个锚都不给（旧调用）→ 201 且 anchor=lastUser", legacy.status === 201 && legacy.body.anchor === "lastUser",
        `status=${legacy.status} anchor=${legacy.body.anchor}`);
      ok("lastUser 兜底取的是历史里最后一条 user 的 entryId", forkedAt(legacy.calls) === "u3",
        `entryId=${forkedAt(legacy.calls)}`);
      ok("lastUser 分支不碰 get_fork_messages", named(legacy.calls, "get_fork_messages").length === 0,
        legacy.calls.map((c) => c.name).join(","));

      const clone = await fork({ clone: true });
      ok("clone:true → 201 且 anchor=clone，走 clone 不碰 fork/get_fork_messages",
        clone.status === 201 && clone.body.anchor === "clone" && named(clone.calls, "clone").length === 1
          && named(clone.calls, "fork").length === 0 && named(clone.calls, "get_fork_messages").length === 0,
        `status=${clone.status} anchor=${clone.body.anchor} calls=${clone.calls.map((c) => c.name).join(",")}`);

      okWithBadSample("anchor 如实反映实际用的锚点（不是恒为 lastUser）",
        (anchors) => anchors.entryId === "entryId" && anchors.userIndex === "userIndex" && anchors.lastUser === "lastUser" && anchors.clone === "clone",
        { entryId: "entryId", userIndex: "userIndex", lastUser: "lastUser", clone: "clone" },
        { entryId: "lastUser", userIndex: "lastUser", lastUser: "lastUser", clone: "lastUser" },
        `实测 entryId=${"entryId"} userIndex=${byIndex.body.anchor} lastUser=${legacy.body.anchor} clone=${clone.body.anchor}`);
    }

    // ---------- F4 web 不发假下标（源码断言） ----------
    {
      ok("F4a web/actions.js 有 forkAnchorFor（锚点决策从 forkSession 里抽出来）",
        fnBody(actionsSource, "forkAnchorFor").length > 0, `len=${fnBody(actionsSource, "forkAnchorFor").length}`);
      okWithBadSample("F4b 锚点顺序 = entryId → 历史完整守卫 → userIndexFor",
        webAnchorOrder, actionsSource,
        "function forkAnchorFor(item) {\n  const userIndex = userIndexFor(item);\n"
          + "  if (state.historyRaw.length < state.historyTotal) return null;\n"
          + "  if (item?.entryId) return { entryId: item.entryId };\n}\n",
        `order=${webAnchorOrder(actionsSource)}`);
      ok("F4c forkSession 自己不直接调 userIndexFor（全部经 forkAnchorFor）",
        fnBody(actionsSource, "forkSession").length > 0 && !fnBody(actionsSource, "forkSession").includes("userIndexFor("),
        fnBody(actionsSource, "forkSession").slice(0, 60));
      ok("F4d 历史不完整时给的是可读拒绝文案（不是发假下标）",
        (/if \(state\.historyRaw\.length < state\.historyTotal\) \{[\s\S]{0,200}?toast\("历史未完整加载/.test(actionsSource)
          || /if \(state\.historyRaw\.length < state\.historyTotal\) \{[\s\S]{0,200}?toast\(t\("actions\.forkHistoryIncomplete"\)\)/.test(actionsSource))
          && (actionsSource.includes("历史未完整加载，无法定位分叉点") || actionsSource.includes('t("actions.forkHistoryIncomplete")')));
      ok("F4e 发的锚点是 entryId（`{ entryId: ... }`），不是只发 userIndex",
        /\{ entryId: [A-Za-z0-9_$.?]+\.entryId \}/.test(actionsSource));
    }
  } finally {
    try { await hub.close?.(); } catch { /* ignore */ }
  }
  return results;
}

/**
 * 服务端坏样本：`edits` 是 `[文件, 原文, 替换]`，锚点必须唯一存在，否则算自测失败。
 * 每个都对应 PLAN §2 的一组阴性控制。
 */
const SERVER_MUTANTS = [
  {
    name: "无 entryId 优先（entryId 分支死掉 ⇒ 退回 userIndex/lastUser）",
    edits: [["server.mjs", "    const hasEntryId = body.entryId !== undefined && body.entryId !== null;", "    const hasEntryId = false;"]],
  },
  {
    name: "越界不再 400（把静默兜底塞回 userIndex 分支）",
    edits: [["server.mjs",
      "      if (!entryId) {\n        throw new HttpError(400, `userIndex=${JSON.stringify(body.userIndex)} 在 get_fork_messages 里解析不出 entryId`, \"fork_anchor_unresolved\");\n      }",
      "      if (!entryId) {\n        entryId = [...history].reverse().find((m) => m.role === \"user\")?.entryId ?? null;\n        if (!entryId) throw new HttpError(400, \"no user message to fork from\");\n      }"]],
  },
  {
    name: "anchor 恒为 lastUser（客户端分辨不出实际用了哪种锚点）",
    edits: [
      ["server.mjs", "      entryId = body.entryId;\n      anchor = \"entryId\";", "      entryId = body.entryId;\n      anchor = \"lastUser\";"],
      ["server.mjs", "      anchor = \"userIndex\";", "      anchor = \"lastUser\";"],
    ],
  },
];

/** web 坏样本：只改 `web/actions.js` 的**文本**（F4 / F4d 吃文本，不需要跑浏览器）。 */
const WEB_MUTANTS = [
  {
    name: "userIndexFor 提到「历史完整」守卫之前（窗口内假下标又回来了）",
    mutate(source) {
      const body = fnBody(source, "forkAnchorFor");
      const mutated = body
        .replace("  const anchored = forkAnchorItemFor(item);\n", "  const anchored = forkAnchorItemFor(item);\n  const windowIndex = userIndexFor(anchored);\n")
        .replace("  if (anchored?.entryId) return { entryId: anchored.entryId };\n", "");
      return source.replace(body, mutated);
    },
  },
];

/** 把 `src/` 复制到 tmp 并打上补丁，返回可以 `import` 的模块 URL。 */
async function loadMutant(mutant, index) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `pi-hub-fork-anchor-mut-${index}-`));
  fs.cpSync(SRC, path.join(root, "src"), { recursive: true });
  fs.copyFileSync(PKG, path.join(root, "package.json"));
  // `src/session-owner.mjs` 直引 `pi-mailbox/contract`：副本要能解析同一个依赖树。
  const modules = path.join(SRC, "..", "node_modules");
  if (fs.existsSync(modules)) fs.symlinkSync(modules, path.join(root, "node_modules"), "dir");
  for (const [file, find, replace] of mutant.edits) {
    const target = path.join(root, "src", file);
    const source = fs.readFileSync(target, "utf8");
    if (source.split(find).length !== 2) {
      fs.rmSync(root, { recursive: true, force: true });
      throw new Error(`坏样本锚点不唯一/不存在：${mutant.name} ← ${file}`);
    }
    fs.writeFileSync(target, source.replace(find, replace));
  }
  const url = pathToFileURL(path.join(root, "src", "server.mjs")).href;
  return { module: await import(url), cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

async function selftest() {
  let bad = 0;
  const actionsSource = fs.readFileSync(WEB_ACTIONS, "utf8");
  const real = await runAssertions(await import(pathToFileURL(path.join(SRC, "server.mjs")).href), actionsSource);
  const baselineRed = real.filter((r) => !r.ok);
  if (baselineRed.length) {
    console.error("[selftest] FAIL 真实实现已经是红的（自测只能证明坏样本，不修真实漂移）");
    for (const r of baselineRed) console.error(`  - ${r.name}`);
    bad += 1;
  } else {
    console.log(`[selftest] 真实实现 ${real.length} 条断言全绿（坏样本才有意义）`);
  }
  for (const [i, mutant] of SERVER_MUTANTS.entries()) {
    let loaded = null;
    try {
      loaded = await loadMutant(mutant, i);
      const failed = (await runAssertions(loaded.module, actionsSource)).filter((r) => !r.ok);
      if (failed.length) {
        console.log(`[selftest] OK ${mutant.name} → 红（${failed.length} 条失败：${failed.map((r) => r.name).slice(0, 2).join(" / ")}）`);
      } else {
        console.error(`[selftest] FAIL ${mutant.name} → 仍绿（坏实现没被断言抓住）`);
        bad += 1;
      }
    } catch (err) {
      console.error(`[selftest] FAIL ${mutant.name} → ${err?.message ?? err}`);
      bad += 1;
    } finally {
      loaded?.cleanup();
    }
  }
  for (const mutant of WEB_MUTANTS) {
    const mutated = mutant.mutate(actionsSource);
    if (mutated === actionsSource) {
      console.error(`[selftest] FAIL ${mutant.name} → 文本坏样本没改动到任何东西`);
      bad += 1;
      continue;
    }
    const failed = (await runAssertions(await import(pathToFileURL(path.join(SRC, "server.mjs")).href), mutated)).filter((r) => !r.ok);
    if (failed.length) {
      console.log(`[selftest] OK ${mutant.name} → 红（${failed.length} 条失败：${failed.map((r) => r.name).slice(0, 2).join(" / ")}）`);
    } else {
      console.error(`[selftest] FAIL ${mutant.name} → 仍绿（坏实现没被断言抓住）`);
      bad += 1;
    }
  }
  return bad;
}

// ---------- 主流程 ----------
let exitCode = 0;
try {
  if (SELFTEST) {
    exitCode = (await selftest()) === 0 ? 0 : 1;
  } else {
    const results = await runAssertions(
      await import(pathToFileURL(path.join(SRC, "server.mjs")).href),
      fs.readFileSync(WEB_ACTIONS, "utf8"),
    );
    for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
    const failures = results.filter((r) => !r.ok).length;
    console.log(failures === 0 ? `FORK-ANCHOR: OK（${results.length} 条断言）` : `FORK-ANCHOR: ${failures} FAILURE(S)`);
    assert.equal(failures, 0);
    exitCode = 0;
  }
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
}
process.exit(exitCode);
