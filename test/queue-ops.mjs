#!/usr/bin/env node
// ui-r17 T4 服务端契约：排队消息的「撤回 / 编辑」纯函数 + 重提交计划 + 回滚语义。
//
// 纯单测：不 spawn pi、不起 HTTP。每条断言都配坏样本自证（同一个断言喂故意做坏的样本必须判红），
// 证明断言不是恒真。HTTP 层的 clear/重投/回滚由 src/server.mjs 的 queue 路由负责，真机/接口验证见
// docs/archive/ui-r17/REPORT-T4.md。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SELF), "..");
const SELFTEST = process.argv.includes("--selftest");

/**
 * 阴性控制（规则 30）：把坏实现写进 `src/queue-ops.mjs` 副本，同一套断言必须判红。
 * 四类坏实现按 DESIGN §6 Stage 0 清单：换序 splice 次序错 / 来源正则宽松 / 对账只做同 kind /
 * 切 kind 回退成「追加到目标组末尾」。
 */
if (SELFTEST) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-queue-ops-selftest-"));
  const mutations = [
    [
      "move-splice-order",
      "fromList.splice(from.index, 1);\n    fromList.splice(target, 0, moved);",
      "fromList.splice(target, 0, moved);\n    fromList.splice(from.index, 1);",
    ],
    [
      "source-regex-loose",
      "export const SYSTEM_NOTIFY_TAG_RE = /^\\s*【pi:([a-z0-9][a-z0-9._-]*)(?::([a-z0-9][a-z0-9._-]*))?】/;",
      "export const SYSTEM_NOTIFY_TAG_RE = /【/;",
    ],
    ["reconcile-no-cross-kind", "if (matched[i]) continue;", "if (true) continue;"],
    ["toggle-append-to-end", "return { kind: targetKind, index: Math.min(item.index, targetLen) };", "return { kind: targetKind, index: targetLen };"],
    ["cross-kind-no-clamp", "Math.min(from.index, targetList.length)", "targetList.length"],
  ];
  let bad = 0;
  for (const [name, from, to] of mutations) {
    const dir = path.join(base, name);
    fs.mkdirSync(dir, { recursive: true });
    const source = fs.readFileSync(path.join(REPO, "src/queue-ops.mjs"), "utf8");
    if (!source.includes(from)) {
      console.log(`FAIL selftest:${name} — 锤点不命中（queue-ops.mjs 改形后要同步改这里）`);
      bad++;
      continue;
    }
    fs.writeFileSync(path.join(dir, "queue-ops.mjs"), source.replace(from, to));
    const res = spawnSync(process.execPath, [SELF], {
      env: { ...process.env, PI_HUB_QUEUE_OPS_SRC: dir },
      encoding: "utf8",
    });
    const red = res.status !== 0;
    console.log(`${red ? "PASS" : "FAIL"} selftest:${name}（坏实现必须判红） rc=${res.status}`);
    if (!red) console.log(res.stdout.split("\n").slice(-6).join("\n"));
    if (!red) bad++;
  }
  try {
    fs.rmSync(base, { recursive: true, force: true });
  } catch {}
  process.exit(bad ? 1 : 0);
}

const SRC_FILE = process.env.PI_HUB_QUEUE_OPS_SRC
  ? path.resolve(process.env.PI_HUB_QUEUE_OPS_SRC, "queue-ops.mjs")
  : path.join(REPO, "src/queue-ops.mjs");
const {
  QueueOpError,
  applyQueueMove,
  applyQueueRemove,
  applyQueueUpdate,
  classifySource,
  cloneQueue,
  normalizeQueue,
  queueItemsOf,
  queueMoveNoop,
  queueResubmitPlan,
  queueSummary,
  reconcileItems,
  toggleKindTarget,
} = await import(pathToFileURL(SRC_FILE).href);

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

// ---------- applyQueueMove：同 kind 改序（splice 语义） ----------

{
  const q = { steering: ["A", "B", "C"], followUp: ["X"] };
  const down = applyQueueMove(q, { from: { kind: "steering", index: 0 }, to: { kind: "steering", index: 2 } });
  check("同 kind 下移：A 从 0 到 2 → [B,C,A]（先删后插）", pick(down.steering) === pick(["B", "C", "A"]), pick(down));
  const up = applyQueueMove(q, { from: { kind: "steering", index: 2 }, to: { kind: "steering", index: 0 } });
  check("同 kind 上移：C 从 2 到 0 → [C,A,B]", pick(up.steering) === pick(["C", "A", "B"]), pick(up));
  check("改序是纯函数：原队列不变", pick(q) === pick({ steering: ["A", "B", "C"], followUp: ["X"] }));
  const end = applyQueueMove(q, { from: { kind: "steering", index: 0 }, to: { kind: "steering", index: 3 } });
  check("同 kind：to.index === 删除前长度(3) 等价末尾 → [B,C,A]", pick(end.steering) === pick(["B", "C", "A"]), pick(end));
  const noop = applyQueueMove(q, { from: { kind: "steering", index: 1 }, to: { kind: "steering", index: 1 } });
  check("同 kind 原位：no-op 返回相同队列", pick(noop) === pick(q));
  const noopEnd = applyQueueMove(q, { from: { kind: "steering", index: 2 }, to: { kind: "steering", index: 3 } });
  check("同 kind：from=末尾、to.index=长度视为同一位置（no-op）", pick(noopEnd) === pick(q));
}

// 负向：越界/非整数/坏 kind/同 kind 省略 to.index/缺 from|to
for (const [label, move, code] of [
  ["from 越界", { from: { kind: "steering", index: 3 }, to: { kind: "steering", index: 0 } }, "invalid_queue_index"],
  ["from 负数", { from: { kind: "steering", index: -1 }, to: { kind: "steering", index: 0 } }, "invalid_queue_index"],
  ["同 kind to 越界", { from: { kind: "steering", index: 0 }, to: { kind: "steering", index: 5 } }, "invalid_queue_index"],
  ["同 kind to 非整数", { from: { kind: "steering", index: 0 }, to: { kind: "steering", index: 1.5 } }, "invalid_queue_index"],
  ["同 kind 省略 to.index", { from: { kind: "steering", index: 0 }, to: { kind: "steering" } }, "invalid_queue_move"],
  ["坏 from.kind", { from: { kind: "queue", index: 0 }, to: { kind: "steering", index: 0 } }, "invalid_queue_kind"],
  ["坏 to.kind", { from: { kind: "steering", index: 0 }, to: { kind: "queue", index: 0 } }, "invalid_queue_kind"],
  ["缺 to", { from: { kind: "steering", index: 0 } }, "invalid_queue_move"],
  ["跨 kind 显式 to 越界", { from: { kind: "steering", index: 0 }, to: { kind: "followUp", index: 2 } }, "invalid_queue_index"],
]) {
  let err = null;
  try {
    applyQueueMove({ steering: ["A", "B", "C"], followUp: ["X"] }, move);
  } catch (e) {
    err = e;
  }
  check(`负向 move ${label} → ${code}`, err instanceof QueueOpError && err.code === code, String(err?.code));
}

// ---------- 切 kind：保持原相对位置（DESIGN §4.3 钳制用例） ----------

{
  const q = { steering: ["A", "B", "C"], followUp: ["X"] };
  const aToFollow = applyQueueMove(q, {
    from: { kind: "steering", index: 0 },
    to: { kind: "followUp", index: null },
  });
  check(
    "切 kind：steering:[A,B,C],followUp:[X] 把 A 切到排队 → followUp:[A,X]（不沉底）",
    pick(aToFollow) === pick({ steering: ["B", "C"], followUp: ["A", "X"] }),
    pick(aToFollow),
  );
  const xToSteer = applyQueueMove(q, {
    from: { kind: "followUp", index: 0 },
    to: { kind: "steering", index: undefined },
  });
  check(
    "切 kind：把 X 切到插队 → steering:[X,A,B,C]",
    pick(xToSteer) === pick({ steering: ["X", "A", "B", "C"], followUp: [] }),
    pick(xToSteer),
  );
  // 同公式另一组前提：目标组长度 3，from 下标 2 停在中间；from 下标 5 钳制到末尾
  const q2 = { steering: ["A", "B", "C"], followUp: ["X", "Y", "Z", "W", "Q", "R"] };
  const zToSteer = applyQueueMove(q2, { from: { kind: "followUp", index: 2 }, to: { kind: "steering" } });
  check(
    "切 kind 钳制：followUp[2](Z)→插队 得 steering:[A,B,Z,C]",
    pick(zToSteer.steering) === pick(["A", "B", "Z", "C"]),
    pick(zToSteer),
  );
  const rToSteer = applyQueueMove(q2, { from: { kind: "followUp", index: 5 }, to: { kind: "steering" } });
  check(
    "切 kind 钳制：followUp[5](R)→插队 钳到 steering 末尾 得 steering:[A,B,C,R]",
    pick(rToSteer.steering) === pick(["A", "B", "C", "R"]),
    pick(rToSteer),
  );
  const explicit = applyQueueMove(q2, { from: { kind: "followUp", index: 5 }, to: { kind: "steering", index: 0 } });
  check(
    "切 kind 给显式 to.index 按显式值（不钳制）：R→steering[0]",
    pick(explicit.steering) === pick(["R", "A", "B", "C"]),
    pick(explicit),
  );
  const crossEnd = applyQueueMove(q2, { from: { kind: "steering", index: 0 }, to: { kind: "followUp" } });
  check(
    "切 kind：A(steering[0])→followUp 落 followUp 下标 0（同槽位）",
    pick(crossEnd.followUp) === pick(["A", "X", "Y", "Z", "W", "Q", "R"]),
    pick(crossEnd),
  );
}

// ---------- queueMoveNoop / toggleKindTarget ----------

{
  const q = { steering: ["A", "B", "C"], followUp: ["X"] };
  check("queueMoveNoop：同 kind 同 index 是 no-op", queueMoveNoop(q, { from: { kind: "steering", index: 1 }, to: { kind: "steering", index: 1 } }) === true);
  check(
    "queueMoveNoop：同 kind to.index=长度 规范化为末尾（from=末尾 ⇒ no-op）",
    queueMoveNoop(q, { from: { kind: "steering", index: 2 }, to: { kind: "steering", index: 3 } }) === true,
  );
  check("queueMoveNoop：异下标不是 no-op", queueMoveNoop(q, { from: { kind: "steering", index: 0 }, to: { kind: "steering", index: 1 } }) === false);
  check("queueMoveNoop：切 kind 永不是 no-op", queueMoveNoop(q, { from: { kind: "steering", index: 0 }, to: { kind: "followUp" } }) === false);
  checkWithBadSample(
    "queueMoveNoop：坏样本（把切 kind 当 no-op）",
    (move) => queueMoveNoop(q, move) === false,
    { from: { kind: "steering", index: 0 }, to: { kind: "followUp" } },
    { from: { kind: "steering", index: 0 }, to: { kind: "steering", index: 0 } },
  );
}
{
  const snap = { steering: ["A", "B", "C"], followUp: ["X", "Y"] };
  check(
    "toggleKindTarget：A(steering[0])→排队 = {kind:followUp,index:0}",
    pick(toggleKindTarget({ kind: "steering", index: 0 }, snap)) === pick({ kind: "followUp", index: 0 }),
  );
  check(
    "toggleKindTarget：followUp[1]→插队 = {kind:steering,index:1}",
    pick(toggleKindTarget({ kind: "followUp", index: 1 }, snap)) === pick({ kind: "steering", index: 1 }),
  );
  const big = { steering: ["A"], followUp: ["X", "Y", "Z", "R"] };
  check(
    "toggleKindTarget：钳制 min(index,targetLen)（followUp[3]→插队 = index 1）",
    pick(toggleKindTarget({ kind: "followUp", index: 3 }, big)) === pick({ kind: "steering", index: 1 }),
  );
  checkWithBadSample(
    "toggleKindTarget：坏样本（回退成追加到目标组末尾）",
    (idx) => toggleKindTarget({ kind: "followUp", index: 3 }, big).index === idx,
    1,
    2,
  );
}

// ---------- classifySource（来源分类，枚举 3 值、不产 plugin） ----------

{
  const tagged = classifySource("【pi:auto:timer】到点了");
  check(
    "classifySource：合法标签 → system + sourceTag{source:auto,kind:timer}",
    tagged.source === "system" && tagged.sourceTag?.source === "auto" && tagged.sourceTag?.kind === "timer",
    pick(tagged),
  );
  const noKind = classifySource("【pi:mailbox】来信");
  check(
    "classifySource：只有 source 的标签 → system + kind:null",
    noKind.source === "system" && noKind.sourceTag?.source === "mailbox" && noKind.sourceTag?.kind === null,
    pick(noKind),
  );
  const handTag = classifySource("【注意】这不是合法 notify 标签");
  check("classifySource：手敲无效标签（无 known）→ unknown", handTag.source === "unknown", pick(handTag));
  const handKnown = classifySource("【注意】这不是合法 notify 标签", { knownTexts: ["【注意】这不是合法 notify 标签"] });
  check("classifySource：手敲无效标签但 hub 入队记录命中 → user", handKnown.source === "user", pick(handKnown));
  const external = classifySource("外部脚本发的普通文本");
  check("classifySource：无标签外部文本 → unknown", external.source === "unknown", pick(external));
  const user = classifySource("帮我看下这个报错", { knownTexts: new Set(["帮我看下这个报错"]) });
  check("classifySource：hub 入队文本 → user", user.source === "user", pick(user));
  const allSources = [tagged, noKind, handTag, handKnown, external, user].map((x) => x.source);
  check("classifySource：不产出 plugin（枚举只有 user/system/unknown）", allSources.every((s) => ["user", "system", "unknown"].includes(s)), allSources.join(","));
  // 阴控：手敲大写标签不被当成系统通知（正则要求小写 source/kind）
  check("classifySource：宽松匹配坏样本（【pi:AUTO】不算 system）", classifySource("【pi:AUTO】").source !== "system");
}

// ---------- reconcileItems：两遍配对与元数据保持 ----------

{
  const base = [
    { id: "q1", kind: "steering", index: 0, text: "A", source: "user", sourceTag: null, locked: false, images: null },
    { id: "q2", kind: "steering", index: 1, text: "B", source: "unknown", sourceTag: null, locked: false, images: null },
    { id: "q3", kind: "followUp", index: 0, text: "X", source: "system", sourceTag: { source: "auto", kind: "timer" }, locked: false, images: [{ data: "img", mimeType: "image/png" }] },
  ];
  const reordered = reconcileItems(base, { steering: ["B", "A"], followUp: ["X"] });
  check(
    "对账同 kind 改序：文本按快照顺序，id/元数据跟着文本走",
    pick(reordered.map((i) => [i.id, i.kind, i.index, i.text])) ===
      pick([
        ["q2", "steering", 0, "B"],
        ["q1", "steering", 1, "A"],
        ["q3", "followUp", 0, "X"],
      ]),
    pick(reordered),
  );
  check(
    "对账：跨 kind/同 kind 都保持 source/sourceTag/locked/images",
    reordered[2].source === "system" && reordered[2].sourceTag?.source === "auto" && Array.isArray(reordered[2].images),
  );
  const cross = reconcileItems(base, { steering: ["X", "A", "B"], followUp: [] });
  check(
    "对账跨 kind：steering:[A,B],followUp:[X] → steering:[X,A,B]，X 的 id/元数据不变且 kind 取快照",
    pick(cross.map((i) => [i.id, i.kind, i.index, i.text])) ===
      pick([
        ["q3", "steering", 0, "X"],
        ["q1", "steering", 1, "A"],
        ["q2", "steering", 2, "B"],
      ]) &&
      cross[0].source === "system" &&
      cross[0].sourceTag?.source === "auto" &&
      cross[0].images !== null,
    pick(cross),
  );
  const consumed = reconcileItems(base, { steering: ["A"], followUp: [] });
  check(
    "对账消费/删除：base 有 B/X、快照只有 A ⇒ 只留 q1，不复活已消费项",
    pick(consumed.map((i) => i.id)) === pick(["q1"]),
    pick(consumed),
  );
  const added = reconcileItems(base, { steering: ["A", "B", "新来的"], followUp: ["【pi:auto:timer】到点"] });
  check(
    "对账外部新增：新项分配新 id（从最大编号继续 q4/q5）并分类来源",
    pick(added.map((i) => [i.id, i.text])) ===
      pick([
        ["q1", "A"],
        ["q2", "B"],
        ["q4", "新来的"],
        ["q5", "【pi:auto:timer】到点"],
      ]) &&
      added[2].source === "unknown" &&
      added[3].source === "system" &&
      added[3].sourceTag?.source === "auto",
    pick(added),
  );
  // 重复文本：同 kind 按出现次序 FIFO 配对，跨 kind 再按 FIFO 兜底
  const dupBase = [
    { id: "q1", kind: "steering", index: 0, text: "同文", source: "user", sourceTag: null, locked: false, images: null },
    { id: "q2", kind: "steering", index: 1, text: "同文", source: "unknown", sourceTag: null, locked: false, images: null },
  ];
  const dup = reconcileItems(dupBase, { steering: ["同文"], followUp: ["同文"] });
  check(
    "对账重复文本：同 kind FIFO 优先（第一遍取 q1），第二遍跨 kind 取 q2（id 不重复用）",
    pick(dup.map((i) => [i.id, i.kind])) === pick([["q1", "steering"], ["q2", "followUp"]]),
    pick(dup),
  );
  // 阴性控制：把 base 元数据改为错值，断言必须红（证明断言不是恒真）
  const wrongCross = reconcileItems(base, { steering: ["X", "A", "B"], followUp: [] });
  checkWithBadSample(
    "对账断言坏样本（X 的 id 变为新分配的 q4）",
    (items) => items[0].id === "q3",
    cross,
    wrongCross.map((it, i) => (i === 0 ? { ...it, id: "q4" } : it)),
  );
}

// ---------- queue images：影子补图 / 重投带图 ----------

{
  const imgs = [{ data: "aW1n", mimeType: "image/png" }];
  const knownImages = new Map([["带图", imgs]]);
  const fresh = reconcileItems([], { steering: ["带图"], followUp: [] }, { knownImages });
  check(
    "影子新项按 knownImages 补 images（纯文本队列不丢图）",
    Array.isArray(fresh[0].images) && fresh[0].images[0].mimeType === "image/png" && fresh[0].images !== imgs,
    pick(fresh),
  );
  const plan = queueResubmitPlan({ steering: ["带图"], followUp: [] }, { items: fresh });
  check(
    "queueResubmitPlan 带 items 时把 images 一并放进重投步骤",
    plan.length === 1 && plan[0].message === "带图" && Array.isArray(plan[0].images) && plan[0].images[0].data === "aW1n",
    pick(plan),
  );
  const noImg = reconcileItems([], { steering: ["带图"], followUp: [] }, {});
  const badPlan = queueResubmitPlan({ steering: ["带图"], followUp: [] }, { items: noImg });
  checkWithBadSample(
    "重投不带图（坏样本）",
    (p) => Array.isArray(p[0]?.images) && p[0].images.length > 0,
    plan,
    badPlan,
  );
  const kept = reconcileItems(fresh, { steering: ["带图"], followUp: [] });
  check("已有影子项对账保留 images", kept[0].images?.[0]?.data === "aW1n", pick(kept));
}

// ---------- queueItemsOf：index 是 kind 内下标 ----------

{
  const shadow = {
    items: [
      { id: "q1", kind: "steering", text: "A", source: "user", sourceTag: null, locked: false },
      { id: "q2", kind: "steering", text: "B", source: "user", sourceTag: null, locked: false },
      { id: "q3", kind: "followUp", text: "X", source: "unknown", sourceTag: null, locked: false },
    ],
  };
  const items = queueItemsOf(shadow);
  check(
    "queueItemsOf：items[].index 是 kind 内下标（steering 0,1；followUp 0）",
    pick(items.map((i) => [i.id, i.kind, i.index])) === pick([
      ["q1", "steering", 0],
      ["q2", "steering", 1],
      ["q3", "followUp", 0],
    ]),
    pick(items),
  );
  checkWithBadSample(
    "queueItemsOf 坏样本（把 index 当扁平数组下标）",
    (arr) => arr[2].index === 0,
    items,
    items.map((it, i) => ({ ...it, index: i })),
  );
}

console.log(failures === 0 ? "\n全部通过" : `\n${failures} 处失败`);
process.exit(failures === 0 ? 0 : 1);
