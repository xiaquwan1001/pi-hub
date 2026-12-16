#!/usr/bin/env node
// web/fold-memory.js 的纯函数单测（web-fix-r2 P7b）：键/往返/未命中 null/清表/resolveFoldOpen 优先级。
// 为什么单独成测：真 DOM 场景 I 走的是整屏重画回放；这里把内存表本身的行为钉死（node 可跑，不依赖 Firefox）。
import {
  blockFoldKey,
  clearFoldMemory,
  latchAutoShown,
  markAutoShown,
  recallFold,
  rememberFold,
  resolveFoldOpen,
  wasAutoShown,
} from "../../pi-hub-web/fold-memory.js";

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

clearFoldMemory();

// 1) remember / recall 往返（true 与 false 都是合法记忆值）
rememberFold("grp:turn-a:0", true);
rememberFold("grp:turn-a:1", false);
check("往返：true 命中返回 true", recallFold("grp:turn-a:0") === true);
check("往返：false 命中返回 false（不是被当成未命中）", recallFold("grp:turn-a:1") === false);

// 2) 未命中必须是 null，不是 false
const miss = recallFold("grp:never");
check("未命中返回 null（严格 === null，不是 false）", miss === null);
check("未命中不是 undefined / false", miss !== undefined && miss !== false);
check("空 key 也返回 null", recallFold("") === null && recallFold(null) === null);

// 3) 覆盖写 + clearFoldMemory 后全 miss
rememberFold("grp:turn-a:0", false);
check("同一 key 覆盖写（true → false）", recallFold("grp:turn-a:0") === false);
clearFoldMemory();
check("clear 后 true 那条 miss（null）", recallFold("grp:turn-a:0") === null);
check("clear 后 false 那条 miss（null）", recallFold("grp:turn-a:1") === null);

// 4) blockFoldKey：稳定身份，不以下标当唯一键
const itemA = { entryId: "e-a1", blocks: [] };
const itemB = { entryId: "e-b1", blocks: [] };
const thinkKeyA = blockFoldKey(itemA, { kind: "thinking", index: 0, key: "thinking:0" });
const thinkKeyB = blockFoldKey(itemB, { kind: "thinking", index: 0, key: "thinking:0" });
check("思考块键 = 条目身份 + 块下标（e-a1:t:0）", thinkKeyA === "e-a1:t:0", thinkKeyA);
check("两条消息同下标不撞键（不拿下标当唯一键）", thinkKeyA !== thinkKeyB);
check(
  "工具卡键用 tool callId（tool:call-1）",
  blockFoldKey(itemA, { kind: "toolCall", index: 1, key: "tool:call-1", tool: { id: "call-1" } }) === "tool:call-1",
);
const noIdKey = blockFoldKey(itemA, { kind: "toolCall", index: 2, key: "unpaired:2", tool: { id: null } });
check("无 callId 的工具卡退回条目身份 + 块 key", noIdKey === "e-a1:tool:unpaired:2", noIdKey);
check(
  "live 条目用 item.key 当身份（L1:2:t:0）",
  blockFoldKey({ key: "L1:2" }, { kind: "thinking", index: 0 }) === "L1:2:t:0",
);

// 5) resolveFoldOpen：记忆优先于 auto；foldedAll 仍最高；未命中走 foldOpenFor
rememberFold("k-expanded", true);
rememberFold("k-collapsed", false);
check(
  "记忆优先于 auto：记忆 true + 流式 auto true",
  resolveFoldOpen("k-expanded", { auto: true }) === true,
);
check(
  "记忆优先于 auto：记忆 false + 流式 auto true ⇒ 仍收起",
  resolveFoldOpen("k-collapsed", { auto: true }) === false,
);
check(
  "记忆 true + auto false（定稿轮重建）⇒ 回放展开",
  resolveFoldOpen("k-expanded", { auto: false }) === true,
);
check(
  "未命中走原口径：auto true ⇒ true",
  resolveFoldOpen("k-miss", { auto: true }) === true,
);
check(
  "未命中走原口径：auto false ⇒ false",
  resolveFoldOpen("k-miss", { auto: false }) === false,
);
check(
  "未命中 + touched ⇒ null（沿用 foldOpenFor 保持现状）",
  resolveFoldOpen("k-miss", { touched: true }) === null,
);
check(
  "foldedAll（收起全部过程）优先于记忆：记忆 true + foldedAll ⇒ false",
  resolveFoldOpen("k-expanded", { foldedAll: true, auto: false }) === false,
);

// 6) P1 闩锁（process-group-fold-r1，对齐安卓 autoExpandedOnce）：
// 流式中自动展开过一次的思考块/工具卡，完成事件到来时不再被自动收起（wasAutoShown 仍 true）。
check("闩锁：未记过 ⇒ wasAutoShown false", wasAutoShown("L1:1:t:0") === false);
markAutoShown("L1:1:t:0");
check("闩锁：markAutoShown 后 wasAutoShown true", wasAutoShown("L1:1:t:0") === true);
check("闩锁：空/null key 不记也不命中", (markAutoShown(""), markAutoShown(null), wasAutoShown("") === false && wasAutoShown(null) === false));
check(
  "闩锁：latchAutoShown(active=true) ⇒ 记下并返回 true；之后 active=false 仍返回 true",
  latchAutoShown("tool:call-1", true) === true && latchAutoShown("tool:call-1", false) === true,
);
check("闩锁：latchAutoShown(active=false) 未记过 ⇒ false 且不记", latchAutoShown("tool:call-2", false) === false && wasAutoShown("tool:call-2") === false);
clearFoldMemory();
check(
  "闩锁：clearFoldMemory 一并清零（markAutoShown 过的全 miss）",
  wasAutoShown("L1:1:t:0") === false && wasAutoShown("tool:call-1") === false,
);

console.log(failures ? `\nFOLD-MEMORY: FAIL (${failures})` : "\nFOLD-MEMORY: OK");
process.exit(failures ? 1 : 0);
