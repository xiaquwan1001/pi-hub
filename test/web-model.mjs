#!/usr/bin/env node
// web/model.js 的单测：工具卡片状态文案 / 时长格式 / 参数文本 / 历史消息 → 渲染项。
// 重点：toolResult 行必须按 toolCallId 并回工具卡片（否则重开会话后 bash 卡片只有「完成」、
// 展开没内容、也没有耗时）。
import { formatDuration, formatTokens, historyToItems, matchModelValue, modelValueCandidates, sessionTitle, toolInputText, toolStateText, usageLines } from "../web/model.js";

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

// ---------- 时长格式 ----------
check("formatDuration 毫秒档", formatDuration(320) === "320ms");
check("formatDuration 秒档", formatDuration(2400) === "2.4s");
check("formatDuration 分钟档", formatDuration(65_000) === "1m05s");
check("formatDuration 非法值给空串", formatDuration(undefined) === "" && formatDuration(-1) === "");

// ---------- 工具状态 ----------
check("完成 + 耗时有时间", toolStateText({ state: "done", durationMs: 12_300 }) === "完成 · 12.3s");
check("完成但无耗时不编造时间", toolStateText({ state: "done", durationMs: null }) === "完成");
check("失败带耗时", toolStateText({ state: "done", durationMs: 45, isError: true }) === "失败 · 45ms");
check(
  "运行中带已跑时长",
  toolStateText({ state: "running", startedAt: 1_000_000 }, 1_002_500) === "运行中… 2.5s",
);
check("排队中", toolStateText({ state: "queued" }) === "排队中");

// ---------- 参数文本 ----------
check("bash 单键 command 直接给命令", toolInputText({ args: { command: "ls -la" } }) === "ls -la");
check(
  "多键参数给 JSON",
  toolInputText({ args: { path: "/tmp/a", limit: 10 } }) === JSON.stringify({ path: "/tmp/a", limit: 10 }, null, 2),
);
check("字符串参数原样", toolInputText({ args: "hello" }) === "hello");
check("无参数空串", toolInputText({}) === "");

// ---------- 会话模型 → option 匹配 ----------
// `/v1/sessions` 历史行的 model 是裸 id（`model_change.modelId`），而 `#model-select` 的
// option value 是 `provider/id`；以前直接拿裸 id 比 value ⇒ 静默不命中 ⇒ 停在「模型…」（缺陷 2）。
const OPTIONS = ["deepseek/deepseek-flash", "custom.ustc-pool/ustc-dsf", "custom.ustc-pool/ustc-glm"];
check("裸 id 的候选就是它自己", JSON.stringify(modelValueCandidates("ustc-dsf")) === JSON.stringify(["ustc-dsf"]));
check(
  "对象形态先给 provider/id 再给裸 id",
  JSON.stringify(modelValueCandidates({ provider: "custom.ustc-pool", id: "ustc-dsf" })) ===
    JSON.stringify(["custom.ustc-pool/ustc-dsf", "ustc-dsf"]),
);
check("空模型没候选", modelValueCandidates(null).length === 0 && modelValueCandidates("").length === 0);
check("裸 id 按 id 部分命中 option", matchModelValue(OPTIONS, "ustc-dsf") === "custom.ustc-pool/ustc-dsf");
check(
  "对象精确命中（不看 provider 里的点）",
  matchModelValue(OPTIONS, { provider: "custom.ustc-pool", id: "ustc-glm" }) === "custom.ustc-pool/ustc-glm",
);
check("列表外的裸 id 返回 null（调用方画「不在列表」项）", matchModelValue(OPTIONS, "gpt-9") === null);
check("空模型不误命中", matchModelValue(OPTIONS, null) === null && matchModelValue(OPTIONS, "") === null);

// ---------- 历史 → 渲染项 ----------
const messages = [
  { role: "user", text: "hi", ts: "t0" },
  {
    role: "assistant",
    text: "",
    thinking: "想一想",
    toolCalls: [
      { id: "c1", name: "bash", args: { command: "sleep 3" } },
      { id: "c2", name: "read", args: { path: "/x" } },
    ],
    model: "ustc-dsf",
    ts: "t1",
  },
  { role: "toolResult", toolName: "bash", toolCallId: "c1", text: "done", isError: true, durationMs: 3100 },
  { role: "toolResult", toolName: "read", toolCallId: "c2", text: "file body", isError: false, durationMs: 12 },
  { role: "assistant", text: "总结", thinking: "", ts: "t2" },
];

const items = historyToItems(messages);
check("用户消息保留", items[0]?.role === "user" && items[0]?.text === "hi");
check("助手轮次保留思考", items[1]?.thinking === "想一想");
check("工具顺序保留", items[1]?.toolOrder.join(",") === "c1,c2");

const bash = items[1]?.tools.get("c1");
check("toolResult 按 id 并回卡片（输出可见）", bash?.preview === "done");
check("toolResult 的耗时并回卡片", bash?.durationMs === 3100);
check("toolResult 的失败标记并回卡片", bash?.isError === true);
check("卡片状态文案带耗时", bash && toolStateText(bash) === "失败 · 3.1s");
check("卡片展开后能看到命令", bash && toolInputText(bash) === "sleep 3");

const read = items[1]?.tools.get("c2");
check("第二个工具各自并回自己的结果", read?.preview === "file body" && read?.isError === false);
check("第二条消息的思考为空串", items[2]?.thinking === "");

// 找不到宿主卡片的结果行：丢弃，不新增假消息
const orphan = historyToItems([{ role: "toolResult", toolCallId: "zzz", text: "x" }]);
check("孤立 toolResult 不产生消息", orphan.length === 0);

// 旧格式（role tool）也认
const legacy = historyToItems([
  { role: "assistant", toolCalls: [{ id: "k", name: "bash", args: {} }] },
  { role: "tool", toolCallId: "k", text: "old" },
]);
check("role=tool 的旧格式也能并回", legacy[0]?.tools.get("k")?.preview === "old");

// 空历史
check("空历史给空数组", historyToItems(undefined).length === 0);

// ---------- 会话标题（顶栏不能整行 UUID） ----------
check("有 name 就用 name", sessionTitle({ name: "修路由", cwd: "/home/me/x" }) === "修路由");
check("没 name 用 cwd 目录名", sessionTitle({ cwd: "/home/me/pi-hub-suite/" }) === "pi-hub-suite");
check(
  "没 name 没 cwd 用短 id（不是 36 字符 UUID）",
  sessionTitle({ sessionId: "01a248f5-eb99-767c-a52b-a39162540514" }) === "01a248f5",
);
check("全空给默认标题", sessionTitle(null) === "pi hub");

// ---------- 底部用量脚注（W1-b：一行，窄屏更短） ----------
const STATS = {
  contextUsage: { percent: 16.2, tokens: 160_000, contextWindow: 1_000_000 },
  tokensPerSecond: 100.3,
  cacheHitRate: 0.9823,
  cost: 1.23456,
};
const lines = usageLines(STATS, null);
check(
  "宽屏一行：上下文/占用/tok·s/缓存/成本",
  lines.full === "上下文 16% · 160.0k/1.0M · 100 tok/s · 缓存 98% · $1.2346",
  lines.full,
);
check("窄屏只留 16% · $1.23", lines.narrow === "16% · $1.23", lines.narrow);
const noRates = usageLines({ ...STATS, tokensPerSecond: null, cacheHitRate: null }, null);
check("速率为 null 时整段不画", !noRates.full.includes("tok/s") && !noRates.full.includes("缓存"), noRates.full);
check("没上下文时回退本机累计", usageLines({}, { totalTokens: 1234 }).full === "本机累计 1.2k tokens");
check("全空给空串（脚注整体隐藏）", usageLines(null, null).full === "");
check("formatTokens 口径", formatTokens(1_600_000) === "1.6M" && formatTokens(160_000) === "160.0k" && formatTokens(980) === "980");

console.log(failures ? `\nWEB-MODEL: FAIL (${failures})` : "\nWEB-MODEL: OK");
process.exit(failures ? 1 : 0);
