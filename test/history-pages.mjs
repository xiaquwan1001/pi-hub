#!/usr/bin/env node
// 历史分页契约（服务端 → 客户端「往上翻阅更早内容」）。
//
// 覆盖：`GET /v1/sessions/:id/history?limit=N&before=<entryId>`
// - 缺 before：最新一页 + `hasMore/total/nextBefore`
// - 有 before：更旧一页，页边界对齐到 user 消息（不拆轮次）
// - 逐页倒着走能把整段历史**不重不漏**地拼回来（这是客户端缓存/懒加载的正确性前提）
// - 游标失效 → 409 stale_history_cursor（客户端据此退回全量重拉）
// - `limit=0` 仍是全部（老客户端契约不变）
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-historypages-"));
const sessionsDir = path.join(tmp, "sessions");
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_CODING_AGENT_SESSION_DIR = sessionsDir;
process.env.PI_HUB_NO_AUTH = "1";

const SESSION_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const projectDir = path.join(sessionsDir, "--home-me-proj--");
fs.mkdirSync(projectDir, { recursive: true });
const file = path.join(projectDir, `2026-12-06T10-00-00-000Z_${SESSION_ID}.jsonl`);

let failures = 0;
function check(name, ok, detail) {
  if (ok) console.log(`PASS ${name}`);
  else {
    failures++;
    console.log(`FAIL ${name}${detail === undefined ? "" : ` — ${detail}`}`);
  }
}

// ---------- 夹具：6 轮，每轮 user → assistant(toolCall) → toolResult ----------
const TURNS = 6;
const rec = (o) => JSON.stringify(o);
const lines = [rec({ type: "session", id: SESSION_ID, cwd: "/home/me/proj", timestamp: "2026-12-06T10:00:00.000Z" })];
const entryIds = [];
for (let i = 0; i < TURNS; i++) {
  const base = i * 3;
  const add = (suffix, role, extra = {}) => {
    const id = `m${base + suffix}`;
    entryIds.push(id);
    lines.push(
      rec({
        type: "message",
        id,
        timestamp: `2026-12-06T10:00:${String(10 + base + suffix).padStart(2, "0")}.000Z`,
        message: { role, timestamp: 1_767_000_000_000 + (base + suffix) * 1000, ...extra },
      }),
    );
  };
  add(1, "user", { content: [{ type: "text", text: `问题 ${i}` }] });
  add(2, "assistant", {
    // content[] 的顺序就是渲染顺序（mobile-r15 #3）：思考 → 正文 → 工具调用。
    content: [
      { type: "thinking", thinking: `想 ${i}` },
      { type: "text", text: `答 ${i}` },
      { type: "toolCall", id: `call_${i}`, name: "bash", arguments: { command: `echo ${i}` } },
    ],
  });
  add(3, "toolResult", { content: [{ type: "text", text: `out ${i}` }], toolCallId: `call_${i}`, toolName: "bash" });
}
fs.writeFileSync(file, `${lines.join("\n")}\n`);

const { historyCacheStats, readHistory, resetHistoryCache, sliceHistoryPage } = await import("../src/sessions-index.mjs");

try {
  // ---------- 1) 纯函数：页边界对齐 user 消息 ----------
  const all = entryIds.map((entryId, i) => ({
    entryId,
    role: i % 3 === 0 ? "user" : i % 3 === 1 ? "assistant" : "toolResult",
  }));
  const page1 = sliceHistoryPage(all, { limit: 4 });
  check("页大小不小于 limit（边界只会往更旧退）", page1.messages.length >= 4, String(page1.messages.length));
  check("首页最后一条是最新一条", page1.messages.at(-1)?.entryId === entryIds.at(-1));
  check("首页从 user 消息开始（不拆轮）", page1.messages[0]?.role === "user", page1.messages[0]?.role);
  check("首页 hasMore=true", page1.hasMore === true);
  check("total 是全部条数", page1.total === all.length, String(page1.total));
  check("nextBefore = 本页最旧一条的 entryId", page1.nextBefore === page1.messages[0]?.entryId, String(page1.nextBefore));

  const page2 = sliceHistoryPage(all, { limit: 4, before: page1.nextBefore });
  check("第二页与第一页不重叠", page2.messages.at(-1)?.entryId === entryIds[entryIds.indexOf(page1.nextBefore) - 1]);
  check("第二页从 user 开始", page2.messages[0]?.role === "user", page2.messages[0]?.role);

  // ---------- 2) 逐页倒走：不重不漏 ----------
  let walked = [];
  let cursor = null;
  let guard = 0;
  let sawEnd = false;
  for (;;) {
    const p = sliceHistoryPage(all, { limit: 4, before: cursor });
    walked = [...p.messages, ...walked];
    if (!p.hasMore) {
      sawEnd = true;
      break;
    }
    if (p.nextBefore === null) {
      check("hasMore 时 nextBefore 不应为 null（否则客户端无法继续）", false);
      break;
    }
    cursor = p.nextBefore;
    if (++guard > 100) {
      check("分页遍历不在环里打转", false);
      break;
    }
  }
  check("逐页倒走能走到头", sawEnd);
  check("拼回来与原始历史完全一致（不重不漏）", JSON.stringify(walked.map((m) => m.entryId)) === JSON.stringify(entryIds));

  // ---------- 3) 游标失效 / limit=0 ----------
  let stale = null;
  try {
    sliceHistoryPage(all, { limit: 4, before: "no-such-entry" });
  } catch (err) {
    stale = err;
  }
  check("未知游标抛 stale_cursor（不是静默返回空页）", stale?.code === "stale_cursor");

  const whole = sliceHistoryPage(all, { limit: 0 });
  check("limit=0 仍是全部（老客户端契约）", whole.messages.length === all.length && whole.hasMore === false);

  // ---------- 5) blocks[] 保序（mobile-r15 #3：网页块顺序的唯一真源随 history 下发） ----------
  // 旧字段（text/thinking/toolCalls）必须保留：老客户端忽略 blocks[]。
  const read = readHistory(file);
  const assistant = read.find((m) => m.role === "assistant");
  check("assistant 带 blocks[]（additive）", Array.isArray(assistant?.blocks), JSON.stringify(assistant?.blocks));
  check(
    "blocks[] 与 content[] 同序（thinking → text → toolCall）",
    assistant?.blocks?.map((b) => b.type).join(",") === "thinking,text,toolCall",
    assistant?.blocks?.map((b) => b.type).join(","),
  );
  check(
    "blocks[].index = content[] 下标（升序且无洞）",
    assistant?.blocks?.map((b) => b.index).join(",") === "0,1,2",
    assistant?.blocks?.map((b) => b.index).join(","),
  );
  check("toolCall 块带 id/name/args（参数段数据源）", assistant?.blocks?.[2]?.id === "call_0" && assistant?.blocks?.[2]?.args?.command === "echo 0");
  check("旧字段仍在（text/thinking/toolCalls）", assistant?.text === "答 0" && assistant?.thinking === "想 0" && assistant?.toolCalls?.[0]?.id === "call_0");
  check(
    "每条 message 都带 turnIndex/messageIndex（与实时同一投影口径）",
    read.every((m) => Number.isFinite(m.turnIndex) && Number.isFinite(m.messageIndex)),
  );
  check(
    "turnIndex 按 user 消息推进、messageIndex 按 assistant 推进",
    read[0].turnIndex === 1 && assistant?.messageIndex === 1 && read.at(-1)?.messageIndex === TURNS,
  );

  // ---------- 3b) 解析缓存（history-reach-r1 §3.2：同一文件不该每请求重读重解析） ----------
  // 单独目录 + 独立文件名：缓存键是绝对路径，不能与上面的夹具共享。
  const cacheDir = path.join(tmp, "cache-sessions");
  fs.mkdirSync(cacheDir, { recursive: true });
  const cacheFile = path.join(cacheDir, "2026-12-07T00-00-00-000Z_11111111-2222-3333-4444-555555555555.jsonl");
  // 同字节长度的两份正文：让 ② 只靠 mtime 触发失效（size 不变）。
  const cacheBody = (tag) =>
    [
      rec({ type: "session", id: "11111111-2222-3333-4444-555555555555", cwd: "/home/me/cache", timestamp: "2026-12-07T00:00:00.000Z" }),
      rec({ type: "message", id: "c1", timestamp: "2026-12-07T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: `标题 ${tag}` }] } }),
    ].join("\n");
  fs.writeFileSync(cacheFile, `${cacheBody("old")}\n`);

  resetHistoryCache();
  const h1 = readHistory(cacheFile);
  const afterFirst = historyCacheStats();
  const h2 = readHistory(cacheFile);
  const afterSecond = historyCacheStats();
  check("缓存：同一文件两次 messages 深相等", JSON.stringify(h1) === JSON.stringify(h2));
  check(
    "缓存：第二次命中（hits +1、misses 不增）",
    afterSecond.hits === afterFirst.hits + 1 && afterSecond.misses === afterFirst.misses,
    JSON.stringify({ afterFirst, afterSecond }),
  );
  const mutated = readHistory(cacheFile);
  mutated.push({ role: "fake" });
  check("缓存：push 了副本不影响下一次读", readHistory(cacheFile).length === h1.length);

  const custom = new Date(Date.now() + 5000);
  fs.writeFileSync(cacheFile, `${cacheBody("new")}\n`);
  fs.utimesSync(cacheFile, custom, custom);
  const beforeMtime = historyCacheStats();
  const h3 = readHistory(cacheFile);
  const afterMtime = historyCacheStats();
  check("缓存：mtime 变即重读（misses +1）", afterMtime.misses === beforeMtime.misses + 1, JSON.stringify({ beforeMtime, afterMtime }));
  check("缓存：mtime 变后内容是新内容", h3.some((m) => m.text === "标题 new") && !h3.some((m) => m.text === "标题 old"), JSON.stringify(h3.map((m) => m.text)));

  fs.rmSync(cacheFile, { force: true });
  let gone = null;
  let goneThrew = false;
  try {
    gone = readHistory(cacheFile);
  } catch {
    goneThrew = true;
  }
  check("缓存：文件删除后返回 [] 且不抛", !goneThrew && Array.isArray(gone) && gone.length === 0, JSON.stringify(gone));

  resetHistoryCache();
  for (let i = 0; i < 40; i++) {
    const f = path.join(cacheDir, `2026-12-07T00-00-${String(i).padStart(2, "0")}-000Z_${String(i).padStart(8, "0")}-2222-3333-4444-555555555555.jsonl`);
    fs.writeFileSync(f, `${cacheBody(`f${i}`)}\n`);
    readHistory(f);
  }
  check("缓存：40 份文件后 entries <= 32（有界）", historyCacheStats().entries <= 32, JSON.stringify(historyCacheStats()));

  // ---------- 4) HTTP 路由（非 live，走会话文件） ----------
  const { createHubServer } = await import("../src/server.mjs");
  const hub = createHubServer();
  const address = await hub.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${address.port}/v1/sessions/${SESSION_ID}/history`;

  const r1 = await fetch(`${base}?limit=4`);
  const b1 = await r1.json();
  check("GET /history?limit=4 → 200", r1.status === 200, String(r1.status));
  check("路由带 hasMore/total/nextBefore 三个字段", typeof b1.hasMore === "boolean" && typeof b1.total === "number" && "nextBefore" in b1, JSON.stringify(Object.keys(b1)));
  check("路由仍带 source/messages（向后兼容）", b1.source === "file" && Array.isArray(b1.messages));
  check("HTTP 首页条数 = 纯函数口径", b1.messages.length === page1.messages.length, `${b1.messages.length} vs ${page1.messages.length}`);
  const httpAssistant = (b1.messages ?? []).find((m) => m.role === "assistant");
  check(
    "HTTP /history 也下发保序 blocks[]",
    httpAssistant?.blocks?.map((b) => b.type).join(",") === "thinking,text,toolCall",
    JSON.stringify(httpAssistant?.blocks?.map((b) => b.type)),
  );

  const r2 = await fetch(`${base}?limit=4&before=${encodeURIComponent(b1.nextBefore)}`);
  const b2 = await r2.json();
  check("GET /history?before=… → 200", r2.status === 200, String(r2.status));
  check("HTTP 第二页比第一页更旧", b2.messages.at(-1)?.entryId === entryIds[entryIds.indexOf(b1.nextBefore) - 1]);
  check("HTTP 第二页不重复第一页的 entryId", b2.messages.every((m) => !b1.messages.some((x) => x.entryId === m.entryId)));

  const r3 = await fetch(`${base}?limit=4&before=no-such-entry`);
  const b3 = await r3.json();
  check(
    "游标失效 → 409 stale_history_cursor",
    r3.status === 409 && b3.error?.code === "stale_history_cursor",
    `${r3.status} ${JSON.stringify(b3)}`,
  );

  const r4 = await fetch(`${base}?limit=0`);
  const b4 = await r4.json();
  check("limit=0 → 全部消息且 hasMore=false", b4.messages.length === entryIds.length && b4.hasMore === false, `${b4.messages.length}`);

  await hub.close?.();
} catch (err) {
  failures++;
  console.log(`FAIL 抛错：${err?.stack ?? err}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures ? `\nHISTORY-PAGES: FAIL (${failures})` : "\nHISTORY-PAGES: OK");
process.exit(failures ? 1 : 0);
