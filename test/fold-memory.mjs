#!/usr/bin/env node
// web/fold-memory.js 的纯函数单测（web-fix-r2 P7b）：键/往返/未命中 null/清表/resolveFoldOpen 优先级。
// backlog-p2-r1 W1：`dataset.auto` 记目标开合值 + toggle 归因（`setDetailsOpen` / `isAutoToggleEcho`）。
// 为什么单独成测：真 DOM 场景 I 走的是整屏重画回放；这里把内存表本身的行为钉死（node 可跑，不依赖 Firefox）。
import fs from "node:fs";
import {
  blockFoldKey,
  clearFoldMemory,
  isAutoToggleEcho,
  isRunCollapsed,
  markRunCollapsed,
  recallFold,
  rememberFold,
  resolveFoldOpen,
  setDetailsOpen,
} from "../../pi-hub-web/fold-memory.js";

const SELFTEST = process.argv.includes("--selftest");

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

// 6) 本轮整轮收起（collapseRun）：标记后新组默认关；clearFoldMemory 一并清零
markRunCollapsed("turn-a");
check("本轮收起：标记后 isRunCollapsed true", isRunCollapsed("turn-a") === true);
check("本轮收起：空/null key 不记也不命中", (markRunCollapsed(""), markRunCollapsed(null), isRunCollapsed("") === false && isRunCollapsed(null) === false));
check(
  "本轮收起：runCollapsed 优先 auto（未手动点过 ⇒ 保持关闭）",
  resolveFoldOpen("k-miss", { runCollapsed: true, auto: true }) === false,
);
check(
  "本轮收起：用户手动点过（touched）不再强制关（交由 foldOpenFor 保持现状 null）",
  resolveFoldOpen("k-miss", { runCollapsed: true, touched: true, auto: true }) === null,
);
clearFoldMemory();
check("本轮收起：clearFoldMemory 一并清零", isRunCollapsed("turn-a") === false);

// ---------- backlog-p2-r1 W1：dataset.auto 记目标开合值 + toggle 归因（消费竞态） ----------
// 修前形状（process-group-fold-r1 RESEARCH P2）：`setDetailsOpen` 恒写 `dataset.auto="1"`、toggle 捕获处理器
// 见 `auto` 就一律消费并 return ⇒ ① 程序化翻转与标记对不上时无法分辨；② 过期标记会把一次真实用户点击吞掉
//（不写 touched/rememberFold）。修后：标记记目标值（"1"/"0"，"fold" = 收起全部过程目标必关），
// `isAutoToggleEcho(auto, open)` 只在 `open === 目标值` 时认定它是回声。
const fakeDetails = (open) => ({ open: Boolean(open), dataset: {} });

function autoRaceChecks(impl, sink) {
  // ① setDetailsOpen 记目标开合值（不是恒 "1"）
  const el = fakeDetails(false);
  const opened = impl.setDetailsOpen(el, true);
  sink("setDetailsOpen：展开记目标值 \"1\"", opened === true && el.open === true && el.dataset.auto === "1", JSON.stringify(el));
  const noop = impl.setDetailsOpen(el, true);
  sink("setDetailsOpen：已相等时不动也不重打标记（返回 false）", noop === false && el.dataset.auto === "1", JSON.stringify(el));
  const closed = impl.setDetailsOpen(el, false);
  sink("setDetailsOpen：收起记目标值 \"0\"（不是恒 \"1\"）", closed === true && el.open === false && el.dataset.auto === "0", JSON.stringify(el));
  sink(
    "setDetailsOpen：坏元素不抛、返回 false",
    impl.setDetailsOpen(null, true) === false && impl.setDetailsOpen(undefined, false) === false,
  );

  // ② 回声归因：只有 open 等于目标值才算程序化回声
  sink("isAutoToggleEcho：\"1\" + open=true ⇒ 回声（消费，不记用户意图）", impl.isEcho("1", true) === true);
  sink("isAutoToggleEcho：\"0\" + open=false ⇒ 回声", impl.isEcho("0", false) === true);
  sink("isAutoToggleEcho：\"fold\" + open=false ⇒ 回声（收起全部过程的目标必关）", impl.isEcho("fold", false) === true);
  sink("isAutoToggleEcho：无标记 ⇒ 不是回声（按用户手动开合）", impl.isEcho("", true) === false && impl.isEcho(undefined, false) === false);
  sink("isAutoToggleEcho：未知标记沿用旧口径（非空 auto 当回声）", impl.isEcho("weird", false) === true);

  // ③ 同元素连翻两次：标记以最后一次目标为准，与目标一致的那次才是回声
  const el2 = fakeDetails(false);
  impl.setDetailsOpen(el2, true);
  impl.setDetailsOpen(el2, false);
  sink("连翻两次（开→合）：标记记的是最后一次目标 \"0\"", el2.dataset.auto === "0" && el2.open === false, JSON.stringify(el2));
  sink("连翻两次后的回声不算用户手动（open=false ≡ 目标 \"0\"）", impl.isEcho(el2.dataset.auto, el2.open) === true);

  // ④ 过期标记不吞真实点击：open 已与标记目标不符 ⇒ 不消费标记、按用户手动记账
  const el3 = fakeDetails(true);
  impl.setDetailsOpen(el3, false); // 程序化收起：标记 "0"
  el3.open = true; // 用户随后真点开（标记还在）
  sink("过期标记不吞真实点击：open 与目标不符 ⇒ 不算回声", impl.isEcho(el3.dataset.auto, el3.open) === false);
  const el4 = fakeDetails(false);
  impl.setDetailsOpen(el4, true); // 程序化展开：标记 "1"
  el4.open = false; // 用户随后真点合
  sink("过期标记不吞真实点击（反向）：\"1\" + open=false ⇒ 不算回声", impl.isEcho(el4.dataset.auto, el4.open) === false);
}

autoRaceChecks({ setDetailsOpen, isEcho: isAutoToggleEcho }, check);

// 接线（源码断言）：toggle 捕获处理器必须用 `isAutoToggleEcho` 判回声，且在写 `touched` 前 return。
// 为什么放这里：本文件是 W1 可改的纯 node 测试（`web-ui.mjs` 的源码断言属并行 peer 的硬禁区，不能改）。
function autoWiringChecks(src, sink) {
  const start = src.indexOf('    "toggle"');
  const end = src.indexOf("    true,\n  );", start);
  const handler = start >= 0 && end > start ? src.slice(start, end) : "";
  const echoIdx = handler.indexOf("isAutoToggleEcho(auto, block.open)");
  const touchedIdx = handler.indexOf('block.dataset.touched = "1"');
  sink("接线：toggle 处理器用 isAutoToggleEcho(auto, block.open) 判回声", echoIdx >= 0);
  sink(
    "接线：先 delete 标记，fold 仍走 compensateFold（收起全部过程补偿语义不变）",
    handler.includes("delete block.dataset.auto;") && handler.includes('if (auto === "fold") compensateFold(block);'),
  );
  sink(
    "接线：回声分支在写 touched 之前 return（程序化翻转不记用户意图）",
    echoIdx >= 0 && touchedIdx > echoIdx && handler.slice(echoIdx, touchedIdx).includes("return;"),
  );
}

const messagesSrc = fs.readFileSync(new URL("../../pi-hub-web/messages.js", import.meta.url), "utf8");
autoWiringChecks(messagesSrc, check);

// 阴性控制（`--selftest`）：两条旧形状都要把**核心断言**真判红。
if (SELFTEST) {
  // a) 旧形状：`setDetailsOpen` 恒写 `dataset.auto="1"`（修前实现）
  const oldSetDetailsOpen = (el, open) => {
    if (!el || el.open === open) return false;
    el.dataset.auto = "1";
    el.open = open;
    return true;
  };
  const redAuto = [];
  autoRaceChecks({ setDetailsOpen: oldSetDetailsOpen, isEcho: isAutoToggleEcho }, (name, ok) => {
    if (!ok) redAuto.push(name);
  });
  const okAuto = redAuto.some((n) => n.includes("收起记目标值")) && redAuto.length >= 2;
  if (!okAuto) failures++;
  console.log(`${okAuto ? "PASS" : "FAIL"} SELFTEST 旧形状必红：setDetailsOpen 恒记 auto="1"（红 ${redAuto.length} 条：${redAuto.join(" / ") || "无"}）`);

  // b) 旧形状：toggle 处理器见 auto 就一律消费（`isAutoToggleEcho = Boolean(auto)`）
  const redEcho = [];
  autoRaceChecks({ setDetailsOpen, isEcho: (auto) => Boolean(auto) }, (name, ok) => {
    if (!ok) redEcho.push(name);
  });
  const okEcho = redEcho.some((n) => n.includes("过期标记不吞真实点击"));
  if (!okEcho) failures++;
  console.log(`${okEcho ? "PASS" : "FAIL"} SELFTEST 旧形状必红：toggle 见 auto 就消费（红 ${redEcho.length} 条：${redEcho.join(" / ") || "无"}）`);

  // c) 旧形状：messages.js 的 toggle 处理器不看目标值（见 auto 即删标记 return）
  const oldHandler = '    "toggle",\n    (event) => {\n      const auto = block.dataset.auto ?? "";\n      if (auto) {\n        delete block.dataset.auto;\n        if (auto === "fold") compensateFold(block);\n        return;\n      }\n      block.dataset.touched = "1";\n    },\n    true,\n  );';
  const redWiring = [];
  autoWiringChecks(oldHandler, (name, ok) => {
    if (!ok) redWiring.push(name);
  });
  const okWiring = redWiring.some((n) => n.includes("isAutoToggleEcho"));
  if (!okWiring) failures++;
  console.log(`${okWiring ? "PASS" : "FAIL"} SELFTEST 旧形状必红：toggle 处理器不判目标值（红 ${redWiring.length} 条：${redWiring.join(" / ") || "无"}）`);
}

console.log(failures ? `\nFOLD-MEMORY: FAIL (${failures})` : "\nFOLD-MEMORY: OK");
process.exit(failures ? 1 : 0);
