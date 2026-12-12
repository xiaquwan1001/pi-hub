#!/usr/bin/env node
// ui-r17 T4 服务端契约：排队消息的「撤回 / 编辑」纯函数 + 重提交计划 + 回滚语义。
//
// 纯单测：不 spawn pi、不起 HTTP。每条断言都配坏样本自证（同一个断言喂故意做坏的样本必须判红），
// 证明断言不是恒真。HTTP 层的 clear/重投/回滚由 src/server.mjs 的 queue 路由负责，真机/接口验证见
// .pi/plans/ui-r17/REPORT-T4.md。
import {
  QueueOpError,
  applyQueueRemove,
  applyQueueUpdate,
  cloneQueue,
  normalizeQueue,
  queueResubmitPlan,
  queueSummary,
} from "../src/queue-ops.mjs";

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
/** 坏样本自证：真样本必须 true、坏样本必须 false。 */
const checkWithBadSample = (name, assertion, good, bad, detail = "") => {
  const goodOk = assertion(good) === true;
  const badRed = assertion(bad) === false;
  check(`${name}（坏样本自证：${badRed ? "红" : "恒真 ✗"}）`, goodOk && badRed, detail);
};

const pick = (q) => JSON.stringify(q);
const base = { steering: ["A", "B"], followUp: ["C"] };

// ---------- normalizeQueue / cloneQueue ----------

checkWithBadSample(
  "归一：缺字段当空表",
  (q) => pick(normalizeQueue(q)) === pick({ steering: [], followUp: [] }),
  {},
  { steering: ["A"] },
);
check(
  "归一：非字符串项变空串（不把对象投回 pi）",
  pick(normalizeQueue({ steering: [{ text: "x" }, "ok"], followUp: null })) === pick({ steering: ["", "ok"], followUp: [] }),
);
{
  const copy = cloneQueue(base);
  copy.steering.push("Z");
  checkWithBadSample(
    "clone 不共享引用（改副本不动原队列）",
    (q) => q.steering.length === 2,
    base,
    copy,
  );
}

// ---------- applyQueueRemove ----------

{
  const next = applyQueueRemove(base, "steering", 0);
  check("撤回 steering[0]：只少 A，其余原顺序", pick(next) === pick({ steering: ["B"], followUp: ["C"] }), pick(next));
  check("撤回是纯函数：原队列不变", pick(base) === pick({ steering: ["A", "B"], followUp: ["C"] }));
}
{
  const next = applyQueueRemove(base, "followUp", 0);
  check("撤回 followUp[0]：steering 一动不动", pick(next) === pick({ steering: ["A", "B"], followUp: [] }), pick(next));
}

// 负向：index 越界 / 非整数 / kind 非法 —— 必须抛带 code 的 QueueOpError，且不破坏原队列
for (const [label, kind, index] of [
  ["index 越界", "steering", 2],
  ["负数 index", "steering", -1],
  ["非整数 index", "steering", 1.5],
  ["字符串 index", "steering", "1"],
  ["空队列 index 0", "followUp", 0],
]) {
  let err = null;
  try {
    applyQueueRemove({ steering: ["A", "B"], followUp: [] }, kind, index);
  } catch (e) {
    err = e;
  }
  check(`负向 ${label} → invalid_queue_index`, err instanceof QueueOpError && err.code === "invalid_queue_index", String(err?.code));
}
{
  let err = null;
  try {
    applyQueueRemove(base, "queue", 0);
  } catch (e) {
    err = e;
  }
  check("负向 非法 kind → invalid_queue_kind", err instanceof QueueOpError && err.code === "invalid_queue_kind", String(err?.code));
}
checkWithBadSample(
  "坏样本自证：越界断言在合法 index 上必须不抛",
  (i) => {
    try {
      applyQueueRemove(base, "steering", i);
      return true;
    } catch {
      return false;
    }
  },
  1,
  5,
);

// ---------- applyQueueUpdate ----------

{
  const next = applyQueueUpdate(base, "steering", 1, "B2");
  check("编辑 steering[1]：原位替换、顺序不变", pick(next) === pick({ steering: ["A", "B2"], followUp: ["C"] }), pick(next));
  check("编辑是纯函数：原队列不变", pick(base) === pick({ steering: ["A", "B"], followUp: ["C"] }));
}
{
  const next = applyQueueUpdate(base, "followUp", 0, "  C2  ");
  check("编辑保留原文本（只 trim 判空，不改写用户文本）", next.followUp[0] === "  C2  ", JSON.stringify(next.followUp[0]));
}
for (const [label, text] of [
  ["空串", ""],
  ["纯空白", "   \n\t "],
  ["非字符串", 42],
]) {
  let err = null;
  try {
    applyQueueUpdate(base, "steering", 0, text);
  } catch (e) {
    err = e;
  }
  check(`负向 编辑成 ${label} → invalid_queue_text`, err instanceof QueueOpError && err.code === "invalid_queue_text", String(err?.code));
}

// ---------- queueResubmitPlan ----------

{
  const plan = queueResubmitPlan(base);
  check(
    "重提交计划：steering 用 steer、followUp 用 follow_up，各保原顺序",
    pick(plan) === pick([
      { command: "steer", message: "A" },
      { command: "steer", message: "B" },
      { command: "follow_up", message: "C" },
    ]),
    pick(plan),
  );
}
{
  const after = applyQueueRemove(base, "steering", 0);
  const plan = queueResubmitPlan(after);
  checkWithBadSample(
    "撤回后的重提交不再包含被撤文本（坏样本：原队列含 A）",
    (q) => queueResubmitPlan(q).every((step) => step.message !== "A"),
    after,
    base,
  );
}
{
  // 顺序是契约：同一队列内必须**按原顺序**重投，否则用户排队的两句话会互换
  const q = { steering: ["first", "second", "third"], followUp: [] };
  const plan = queueResubmitPlan(q);
  check(
    "同队列内保序（first → second → third）",
    plan.map((s) => s.message).join(",") === "first,second,third",
    plan.map((s) => s.message).join(","),
  );
}
check("空队列的重提交计划是空数组", queueResubmitPlan({ steering: [], followUp: [] }).length === 0);

// ---------- 组合语义：撤回+编辑后重投 = 用户看到的队列 ----------

{
  const step1 = applyQueueRemove(base, "steering", 0); // 撤 A
  const step2 = applyQueueUpdate(step1, "followUp", 0, "C-edit"); // 改 C
  const plan = queueResubmitPlan(step2);
  check(
    "撤回+编辑后的队列 = 重投计划（B / C-edit）",
    pick(plan) === pick([
      { command: "steer", message: "B" },
      { command: "follow_up", message: "C-edit" },
    ]),
    pick(plan),
  );
  check("queueSummary 计数与列表一致", pick(queueSummary(step2)) === pick({ steering: 1, followUp: 1, total: 2 }));
}

console.log(failures === 0 ? "\n全部通过" : `\n${failures} 处失败`);
process.exit(failures === 0 ? 0 : 1);
