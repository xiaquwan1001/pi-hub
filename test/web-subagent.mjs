#!/usr/bin/env node
/**
 * 子代理只读会话页的纯逻辑门（subagent-visibility-r1 lane W）。
 *
 * 判据：
 *   1. `subagentRunHeader` 三态（running / complete / failed）+ `alive`：
 *      标题/状态/失败原因/`childSessionId` 全部按服务端字段来，不猜、不编；
 *   2. `subagentChildItems` = 主聊天那一套渲染项（`historyToItems`）：块序按 `blocks[].index`
 *      —— 不是到达序，工具卡按 `toolCallId` 配对并能看到输出；
 *   3. 阴性控制：failed 的 `failureReason` 置空后不得编造原因；把 `blocks[]` 的到达序颠倒后
 *      块序仍必须按 index 排（若实现改成「按到达序」这两组断言必须判红）。
 *
 * 与服务端的关系：`agents[]` 的 `childSessionId`/`alive` 由 lane S 的 `GET /v1/subagents` 给（hub v0.35.1）。
 * 用法：node test/web-subagent.mjs（无外部依赖，node 纯逻辑）
 */
import { subagentChildItems, subagentRunHeader } from "../web/model.js";

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

// ---------- 1) 页头三态 ----------
const running = subagentRunHeader({
  runId: "aaaa1111-2222",
  label: "r1 W 子代理页",
  agent: "worker",
  state: "running",
  toolCount: 38,
  turnCount: 23,
  durationMs: 65_000,
  alive: true,
  childSessionId: "01a248f5-eb99-767c-a52b-a39162540514",
});
check("running：标题 = 行 label（与面板同源）", running.title === "r1 W 子代理页", running.title);
check("running：meta = agent · 时长 · 工具 · 轮次（面板行同序）", running.meta === "worker · 1m05s · 工具 38 次 · 23 轮", running.meta);
check("running：state 原样、不 failed、无失败原因", running.state === "running" && running.failed === false && running.failure === "");
check("running：childSessionId 透传 + alive 为真", running.childSessionId === "01a248f5-eb99-767c-a52b-a39162540514" && running.alive === true);
check("running：agent 单列给出（页头要写「子代理 · <agent> · <state>」）", running.agent === "worker");

const complete = subagentRunHeader({
  runId: "bbbb3333-4444",
  label: "复核",
  agent: "reviewer",
  state: "complete",
  toolCount: null,
  turnCount: 4,
  durationMs: 1_500,
  alive: false,
  childSessionId: "child-b",
  // 完成后的残留原因（服务端 failureReasonOf 已滤，但客户端也得自己滤）
  failureReason: "旧残留",
});
check("complete：failed=false 且原因不显示（哪怕字段还在）", complete.failed === false && complete.failure === "", complete.failure);
check("complete：alive=false（不轮询）", complete.alive === false);
check("complete：meta 与 subagentRow 完全同口径（不在这里另算一套）", complete.meta === "reviewer · 1.5s · 工具 0 次 · 4 轮", complete.meta);

const failed = subagentRunHeader({
  runId: "cccc5555-6666",
  label: "崩了",
  agent: "worker",
  state: "failed",
  toolCount: 2,
  turnCount: 1,
  durationMs: 320,
  failureReason: "model 429",
  alive: false,
  childSessionId: "child-c",
});
check("failed：failed=true 且带失败原因", failed.failed === true && failed.failure === "model 429", failed.failure);
check("failed：childSessionId 仍可打开（失败也要能看过程）", failed.childSessionId === "child-c");

// 阴性控制 1：failed 但 failureReason 置空 ⇒ failure 必须是空串（谁在这里回退成 state 文案就判红）
const failedBlank = subagentRunHeader({
  runId: "cccc5555-6666",
  label: "崩了",
  agent: "worker",
  state: "failed",
  failureReason: "   ",
  childSessionId: "child-c",
});
check("阴性控制：failed 且原因为空 ⇒ failure 为空（不编造原因）", failedBlank.failed === true && failedBlank.failure === "");

// 解析不到子会话：childSessionId 必须是 null（面板据此不可点），不许拿 runId 冒充
const noChild = subagentRunHeader({ runId: "dddd7777-8888", label: "x", agent: "worker", state: "running", childSessionId: null });
check("childSessionId 为 null ⇒ header 给 null（不拿 runId 冒充会话 id）", noChild.childSessionId === null);
check("childSessionId 非字符串 ⇒ 同样是 null", subagentRunHeader({ state: "running", childSessionId: 42 }).childSessionId === null);
check("坏入参不抛（null / undefined）", subagentRunHeader(null).state === "unknown" && subagentRunHeader(undefined).title === "");

// ---------- 2) 子会话历史 → 渲染项（同一套块模型） ----------
// 夹具：与 test/web-model.mjs 同一格式（`/history` 的 messages：内容块的 index 是 content[] 真序）
const history = [
  { entryId: "u1", role: "user", text: "跑一下子代理", ts: "t0" },
  {
    entryId: "a1",
    role: "assistant",
    // 到达序故意打乱（2/0/1）：块序必须由 index 决定，不是到达序
    blocks: [
      { type: "text", index: 2, text: "结果是 42" },
      { type: "thinking", index: 0, text: "先算一下" },
      { type: "toolCall", index: 1, id: "T1", name: "bash", args: { command: "echo 42" } },
    ],
    model: "ustc-dsf",
    ts: "t1",
  },
  { entryId: "r1", role: "toolResult", toolName: "bash", toolCallId: "T1", text: "42", isError: false, durationMs: 12 },
  { entryId: "a2", role: "assistant", text: "结论：42", ts: "t2" },
];

const items = subagentChildItems(history);
check("item 数 = 用户/助手消息数（toolResult 并回卡片，不单独成条）", items.length === 3, String(items.length));
check("用户消息保留", items[0]?.role === "user" && items[0]?.text === "跑一下子代理");
check("入口带 entryId（与主聊天一致）", items[0]?.entryId === "u1" && items[1]?.entryId === "a1");

const order = items[1].blocks.map((b) => b.kind).join(",");
check("块序 = blocks[].index（思考 → 工具 → 正文）", order === "thinking,toolCall,text", order);
check("工具卡按 tool_use.id 挂在块位置", items[1].blocks[1].tool?.id === "T1" && items[1].blocks[1].tool?.name === "bash");
check("toolResult 并回卡片（输出可见、已收口）", items[1].tools.get("T1")?.preview === "42" && items[1].tools.get("T1")?.state === "done");
check("卡片带耗时", items[1].tools.get("T1")?.durationMs === 12);
check("正文由块聚合而来（与 blocks 同源）", items[1].text === "结果是 42", items[1].text);
check("第二条助手消息各自成 item（不跨 message 合并）", items[2].blocks.map((b) => b.kind).join(",") === "text");

// 阴性控制 2：把到达序整体颠倒——仍必须按 index 得到同一块序（按到达序排队就判红）
const reversedArrival = history.map((m, i) =>
  i === 1 ? { ...m, blocks: [...m.blocks].reverse() } : m,
);
const reversedOrder = subagentChildItems(reversedArrival)[1].blocks.map((b) => b.kind).join(",");
check("阴性控制：blocks 到达序颠倒后块序不变（按到达序会判红）", reversedOrder === "thinking,toolCall,text", reversedOrder);

// 空/坏入参：给空数组，不抛、不造一条假消息
check("空历史给空数组", subagentChildItems(undefined).length === 0 && subagentChildItems(null).length === 0);
check("非数组入参不抛", subagentChildItems("nope").length === 0);
check("孤立 toolResult（没有宿主卡片）不产生消息", subagentChildItems([{ role: "toolResult", toolCallId: "zzz", text: "x" }]).length === 0);

console.log(failures ? `\nWEB-SUBAGENT: FAIL (${failures})` : "\nWEB-SUBAGENT: OK");
process.exit(failures ? 1 : 0);
