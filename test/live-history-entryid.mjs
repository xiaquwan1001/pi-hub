#!/usr/bin/env node
/**
 * ui-r11 真机 F2/F4 的服务端根因契约：**live 会话的 /history 必须带 entryId**。
 *
 * 根因：App 打开冷会话时 `openSession → refreshThinking → requireLive` 会把它 resume 成 live，
 * 之后 history 走 live 分支 `live.command("get_messages")`。pi 的 get_messages 消息**不带 id**，
 * `normalizeMessages` 只能给 `entryId: null` ⇒
 *   - 客户端「编辑并发送」被 `entryId != null` 门控而消失（F2）；
 *   - `nextBefore` 为 null ⇒ 分页退化成全量重拉、锚点还原不执行（F4）。
 * 契约：live 分支优先用 `live.sessionFile` 走 `readHistory`（文件里的 `rec.id` 就是 fork 认的
 * entryId，分页游标也由它给）；文件读不到/解析为空时才退回 `get_messages + normalizeMessages`
 * （entryId 仍可能 null，属可接受降级）。响应加可选 `fromFile: true` 说明「live 但取自文件」。
 *
 * 不 spawn pi、不联网：会话库指到 tmp 现造 jsonl，`registry.live` 里塞假 live 会话对象。
 * 每条断言都带**坏样本自证**：同一断言喂一份故意做坏的样本必须返回红，证明它不是恒真。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-livehist-"));
const SESSIONS = path.join(tmp, "sessions");
const PROJECT = path.join(SESSIONS, "--home-me-proj--");
fs.mkdirSync(PROJECT, { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
delete process.env.PI_HUB_NO_AUTH;

const SESSION_ID = "7f3c1a10-1111-4c2d-8e3f-000000000001";
const file = path.join(PROJECT, `2026-12-07T09-00-00-000Z_${SESSION_ID}.jsonl`);

let failures = 0;
function check(name, ok, detail) {
  if (ok) console.log(`PASS ${name}`);
  else {
    failures++;
    console.log(`FAIL ${name}${detail === undefined ? "" : ` — ${detail}`}`);
  }
}
/** 坏样本自证：`assertion` 在真实样本上必须绿、在 `bad` 上必须红（否则断言恒真，算失败）。 */
function checkWithBadSample(name, assertion, good, bad, detail = "") {
  const goodOk = assertion(good) === true;
  const badOk = assertion(bad) === false;
  check(`${name}（坏样本自证：${badOk ? "红" : "恒真 ✗"}）`, goodOk && badOk, detail);
}

// ---------- 夹具：8 轮 user → assistant(toolCall) → toolResult，entryId 用 pi 的 UUID 形 ----------
const TURNS = 8;
const rec = (o) => JSON.stringify(o);
const entryIdOf = (i) => `${String(i).padStart(8, "0")}-2222-4a3b-9c4d-${String(100000 + i).padStart(12, "0")}`;
const fileIds = [];
const lines = [rec({ type: "session", id: SESSION_ID, cwd: "/home/me/proj", timestamp: "2026-12-07T09:00:00.000Z" })];
for (let i = 0; i < TURNS; i++) {
  const base = i * 3;
  const add = (offset, role, extra = {}) => {
    const id = entryIdOf(base + offset + 1);
    fileIds.push(id);
    lines.push(
      rec({
        type: "message",
        id,
        timestamp: `2026-12-07T09:00:${String(10 + base + offset).padStart(2, "0")}.000Z`,
        message: { role, timestamp: 1_767_500_000_000 + (base + offset) * 1000, ...extra },
      }),
    );
  };
  add(0, "user", { content: [{ type: "text", text: `问题 ${i}` }] });
  add(1, "assistant", {
    content: [
      { type: "text", text: `答 ${i}` },
      { type: "toolCall", id: `call_${i}`, name: "bash", arguments: { command: `echo ${i}` } },
    ],
  });
  add(2, "toolResult", { content: [{ type: "text", text: `out ${i}` }], toolCallId: `call_${i}`, toolName: "bash" });
}
fs.writeFileSync(file, `${lines.join("\n")}\n`);

// pi 的 get_messages 形状：**没有 id**（这正是 entryId 缺口的来源）。
const rpcMessages = [];
for (let i = 0; i < TURNS; i++) {
  rpcMessages.push(
    { role: "user", content: [{ type: "text", text: `问题 ${i}` }], timestamp: 1_767_500_000_000 + i * 3000 },
    {
      role: "assistant",
      content: [
        { type: "text", text: `答 ${i}` },
        { type: "toolCall", id: `call_${i}`, name: "bash", arguments: { command: `echo ${i}` } },
      ],
      timestamp: 1_767_500_001_000 + i * 3000,
    },
    {
      role: "toolResult",
      content: [{ type: "text", text: `out ${i}` }],
      toolCallId: `call_${i}`,
      toolName: "bash",
      timestamp: 1_767_500_002_000 + i * 3000,
    },
  );
}

const { createHubServer } = await import("../src/server.mjs");

/** 假 live 会话：`registry.get` 只要求 `id`/`closed`，history 只用到 `sessionFile`/`command`。 */
function fakeLive({ sessionFile, command }) {
  return { id: SESSION_ID, closed: false, sessionFile, command, snapshot: () => ({ id: SESSION_ID, status: "idle" }), stop() {} };
}

try {
  const hub = createHubServer();
  const address = await hub.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${address.port}/v1/sessions/${SESSION_ID}/history`;
  const auth = { authorization: `Bearer ${hub.token}` };
  const get = async (query = "") => {
    const res = await fetch(`${base}${query}`, { headers: auth });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  /** 换掉 live 会话对象（每条断言用自己的假源，互不污染）。 */
  const useLive = (live) => {
    if (live) hub.registry.live.set(SESSION_ID, live);
    else hub.registry.live.delete(SESSION_ID);
    return live;
  };

  // ---------------------------------------------------------------------------
  // a) live 会话（有会话文件）的每条消息 entryId 非空，且等于文件里的 rec.id
  // ---------------------------------------------------------------------------
  useLive(fakeLive({ sessionFile: file, command: async () => ({ messages: rpcMessages }) }));
  const full = await get("");
  check("live + 有会话文件 → 200，source 仍是 live", full.status === 200 && full.body?.source === "live", `${full.status} ${JSON.stringify({ source: full.body?.source })}`);
  check("live + 有会话文件 → 标 fromFile=true（说明历史取自文件）", full.body?.fromFile === true, JSON.stringify(full.body?.fromFile));
  checkWithBadSample(
    "a) 每条消息 entryId 非空且等于文件 rec.id",
    (b) => Array.isArray(b?.messages) && b.messages.length === fileIds.length && b.messages.every((m, i) => m.entryId === fileIds[i]),
    full.body,
    // 坏样本 = 回退到 RPC get_messages 的旧路径（消息不带 id ⇒ entryId null）
    { ...full.body, messages: (full.body?.messages ?? []).map((m) => ({ ...m, entryId: null })) },
    `ids=${JSON.stringify(full.body?.messages?.slice(0, 3).map((m) => m.entryId))}`,
  );

  // 旧行为（只用 get_messages）在同一台 hub 上真实复现：把 sessionFile 摘掉即可 ⇒ (a) 必须红
  useLive(fakeLive({ sessionFile: null, command: async () => ({ messages: rpcMessages }) }));
  const rpcOnly = await get("");
  check(
    "a-反证) 摘掉 sessionFile ⇒ 退回 get_messages，entryId 全 null（旧行为的确缺 id）",
    rpcOnly.status === 200 && rpcOnly.body.messages.length === rpcMessages.length && rpcOnly.body.messages.every((m) => m.entryId === null) && !("fromFile" in rpcOnly.body),
    `${rpcOnly.status} ids=${JSON.stringify(rpcOnly.body?.messages?.slice(0, 2).map((m) => m.entryId))}`,
  );

  // ---------------------------------------------------------------------------
  // b) limit=2 首屏：nextBefore = 该页最旧一条的 entryId
  // ---------------------------------------------------------------------------
  useLive(fakeLive({ sessionFile: file, command: async () => ({ messages: rpcMessages }) }));
  const first = await get("?limit=2");
  check("b) limit=2 → 200 且带 hasMore/total/nextBefore", first.status === 200 && typeof first.body?.hasMore === "boolean" && typeof first.body?.total === "number", `${first.status}`);
  check("b) total 是文件里的全部消息条数", first.body?.total === fileIds.length, `${first.body?.total} vs ${fileIds.length}`);
  checkWithBadSample(
    "b) nextBefore = 本页最旧一条的 entryId（非 null）",
    (b) => typeof b?.nextBefore === "string" && b.nextBefore.length > 0 && b.nextBefore === b.messages?.[0]?.entryId && b.hasMore === true,
    first.body,
    { ...first.body, nextBefore: null },
    `nextBefore=${first.body?.nextBefore}`,
  );
  check("b) 首页最后一条是最新一条（不跳页）", first.body?.messages?.at(-1)?.entryId === fileIds.at(-1), String(first.body?.messages?.at(-1)?.entryId));

  // ---------------------------------------------------------------------------
  // c) before=<entryId> 返回更早一页，且不重不漏
  // ---------------------------------------------------------------------------
  const second = await get(`?limit=2&before=${encodeURIComponent(first.body.nextBefore)}`);
  /** 两页拼起来必须是文件顺序里紧邻的一段（无重复、无空洞）。 */
  const contiguous = ({ earlier, later }) => {
    const ids = [...(earlier?.messages ?? []), ...(later?.messages ?? [])].map((m) => m.entryId);
    if (ids.some((id) => typeof id !== "string" || !id)) return false;
    if (new Set(ids).size !== ids.length) return false; // 重复
    const at = fileIds.indexOf(ids[0]);
    return at >= 0 && ids.every((id, i) => fileIds[at + i] === id); // 顺序且无空洞
  };
  checkWithBadSample(
    "c) before=… 返回更早一页且不重不漏",
    ({ earlier, later }) => earlier?.status === 200 && contiguous({ earlier: earlier.body, later: later.body }),
    { earlier: second, later: first },
    // 坏样本 = 「更早一页」其实是同一页（会重复）
    { earlier: first, later: first },
    `page2=${JSON.stringify(second.body?.messages?.map((m) => m.entryId))}`,
  );
  check("c) 第二页与第一页不重叠", (second.body?.messages ?? []).every((m) => !(first.body?.messages ?? []).some((x) => x.entryId === m.entryId)));
  check("c) 第二页的 nextBefore 仍指向它自己最旧一条（可继续倒走）", second.body?.nextBefore === second.body?.messages?.[0]?.entryId, String(second.body?.nextBefore));

  // 逐页倒着走到底：入口存在 entryId ⇒ 客户端能一路拼回整段历史
  {
    let walked = [];
    let cursor = null;
    let sawEnd = false;
    for (let guard = 0; guard < 100; guard++) {
      const page = await get(cursor ? `?limit=2&before=${encodeURIComponent(cursor)}` : "?limit=2");
      walked = [...page.body.messages, ...walked];
      if (!page.body.hasMore) {
        sawEnd = true;
        break;
      }
      if (!page.body.nextBefore) break;
      cursor = page.body.nextBefore;
    }
    check(
      "c) 逐页倒走拼回来与文件历史完全一致（不重不漏）",
      sawEnd && JSON.stringify(walked.map((m) => m.entryId)) === JSON.stringify(fileIds),
      `${walked.length} vs ${fileIds.length}`,
    );
  }

  // ---------------------------------------------------------------------------
  // d) 坏游标 ⇒ 409 stale_history_cursor（语义不变）
  // ---------------------------------------------------------------------------
  const stale = await get("?limit=2&before=no-such-entry");
  checkWithBadSample(
    "d) 坏游标 → 409 stale_history_cursor",
    ({ status, body }) => status === 409 && body?.error?.code === "stale_history_cursor",
    stale,
    // 坏样本 = 合法游标（同一断言必须红，证明 409 不是「一律 409」）
    first,
    `${stale.status} ${JSON.stringify(stale.body)}`,
  );

  // ---------------------------------------------------------------------------
  // e) 文件缺失 + RPC 有消息 ⇒ 退回 get_messages（不是 500，条数对）
  // ---------------------------------------------------------------------------
  useLive(fakeLive({ sessionFile: path.join(PROJECT, "does-not-exist.jsonl"), command: async () => ({ messages: rpcMessages }) }));
  const fallback = await get("");
  checkWithBadSample(
    "e) 文件缺失 + RPC 有消息 → 200 且条数 = RPC 条数（降级不当错误）",
    ({ status, body }) => status === 200 && body?.messages?.length === rpcMessages.length,
    fallback,
    // 坏样本 = 退回分支也拿不到消息（RPC 挂）⇒ 500：证明上面的 200+条数不是恒真。
    // （下面那行服务端 error 日志就是这条故意做坏的样本打出来的，不是测试故障。）
    await (async () => {
      useLive(fakeLive({ sessionFile: null, command: async () => { throw new Error("rpc down"); } }));
      return get("");
    })(),
    `${fallback.status} ${fallback.body?.messages?.length}`,
  );
  check("e) 降级路径不标 fromFile（历史不是取自文件）", !("fromFile" in (fallback.body ?? {})), JSON.stringify(fallback.body?.fromFile));

  // ---------------------------------------------------------------------------
  // f) 返回的 entryId 就是 fork 认的 entryId（文件里的 rec.id；这里只校验形状与归属，不真跑 pi）
  // ---------------------------------------------------------------------------
  useLive(fakeLive({ sessionFile: file, command: async () => ({ messages: rpcMessages }) }));
  const forFork = await get("?limit=0");
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  checkWithBadSample(
    "f) 返回的 entryId 形如文件 rec.id（可直接喂 fork {entryId}）",
    (b) => Array.isArray(b?.messages) && b.messages.length > 0 && b.messages.every((m) => typeof m.entryId === "string" && uuid.test(m.entryId) && fileIds.includes(m.entryId)),
    forFork.body,
    // 坏样本 = 非 id（RPC 降级时的 null）：fork 会 400 no user message to fork from
    { ...forFork.body, messages: (forFork.body?.messages ?? []).map((m) => ({ ...m, entryId: null })) },
    `sample=${forFork.body?.messages?.[0]?.entryId}`,
  );

  // ---------------------------------------------------------------------------
  // g) 非 live（纯文件会话）路径不回归：source=file、无 fromFile、entryId 齐全
  // ---------------------------------------------------------------------------
  useLive(null);
  const fileOnly = await get("?limit=2");
  check("g) 非 live → source=file 且不带 fromFile", fileOnly.status === 200 && fileOnly.body?.source === "file" && !("fromFile" in fileOnly.body), `${fileOnly.status} ${JSON.stringify({ source: fileOnly.body?.source })}`);
  check("g) 非 live 的 entryId 仍齐全且 nextBefore 有值", fileOnly.body?.messages?.every((m) => typeof m.entryId === "string") && typeof fileOnly.body?.nextBefore === "string", String(fileOnly.body?.nextBefore));

  await hub.close?.();
} catch (err) {
  failures++;
  console.log(`FAIL 抛错：${err?.stack ?? err}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures ? `\nLIVE-HISTORY-ENTRYID: FAIL (${failures})` : "\nLIVE-HISTORY-ENTRYID: OK");
process.exit(failures ? 1 : 0);
