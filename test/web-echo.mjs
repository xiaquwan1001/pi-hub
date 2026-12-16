#!/usr/bin/env node
// web/echo.js 的单测（纯逻辑，不启浏览器）：attach/ spawn 的 `user_message` 回显怎么落。
//
// 钉的行为（attach-echo-r1 PLAN §3）：
//   同文本 + 本机乐观气泡（`pending`）+ 120 s 窗内 ⇒ `confirm`（认领，不新增气泡）；
//   超窗 / 文本不同 / 历史项（`pending` 缺省）/ 空表 ⇒ `append`；
//   `source` 缺省（spawn）与 `"attach"` 同一套判据（去重不看来源，只看「是不是我发的」）。
// 每组都带阴性对照：把判据写回坏变体（无时间窗 / 不看 pending / 永不匹配）必须得到相反结论，
// 证明断言真在钉行为；对真实现的三种变异（见本轮回报）也应红。
import {
  USER_ECHO_SCAN_MAX,
  USER_ECHO_WINDOW_MS,
  optimisticUserItem,
  planUserEcho,
  queuedEchoIndex,
} from "../../pi-hub-web/echo.js";

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const NOW = Date.parse("2026-12-12T10:00:00.000Z");
const at = (ms) => new Date(NOW - ms).toISOString();
const ev = (text, source) => ({ type: "user_message", text, ts: at(0), ...(source ? { source } : {}) });

// ---------- 1) 同文本窗内 ⇒ 认领 ----------
{
  const bubble = optimisticUserItem("继续实现", at(1_000));
  const items = [bubble];
  const plan = planUserEcho(items, ev("继续实现", "attach"), { nowMs: NOW });
  check("窗内同文本 ⇒ confirm", plan.action === "confirm" && plan.index === 0, JSON.stringify(plan));
  check("confirm 不改动 items（认领由调用方标记，纯函数不副作用）", items.length === 1 && bubble.pending === true);
  check("窗口常量是 120 s", USER_ECHO_WINDOW_MS === 120_000);
  // 文本按 trim() 归一：服务端回显可能带着首尾空白
  check("首尾空白归一后仍认领", planUserEcho([optimisticUserItem("  同一句 \n", at(1_000))], ev("同一句"), { nowMs: NOW }).action === "confirm");
  // 多条同文本的乐观气泡：认领最近那条（从末尾往前扫）
  const older = optimisticUserItem("同一句", at(60_000));
  const newer = optimisticUserItem("同一句", at(1_000));
  const multi = planUserEcho([older, newer], ev("同一句"), { nowMs: NOW });
  check("多条同文本 ⇒ 认领最后一条", multi.action === "confirm" && multi.index === 1, JSON.stringify(multi));
  // 中间的 assistant 项不参与匹配，索引仍按 items 原下标
  const withAssistant = [{ role: "assistant", blocks: [], text: "答" }, optimisticUserItem("问", at(1_000))];
  const indexed = planUserEcho(withAssistant, ev("问"), { nowMs: NOW });
  check("索引是 items 原下标（中间夹 assistant 也不偏移）", indexed.action === "confirm" && indexed.index === 1, JSON.stringify(indexed));
}

// ---------- 2) 超 120 s ⇒ 新增 ----------
{
  const stale = [optimisticUserItem("同一句", at(USER_ECHO_WINDOW_MS + 1_000))];
  check("超 120 s ⇒ append", planUserEcho(stale, ev("同一句"), { nowMs: NOW }).action === "append");
  const edge = [optimisticUserItem("同一句", at(USER_ECHO_WINDOW_MS))];
  check("正好 120 s（窗口边界）仍认领", planUserEcho(edge, ev("同一句"), { nowMs: NOW }).action === "confirm");
  // 阴性对照：把窗口改成无穷大，上面那条超窗断言必须反着来 ⇒ 证明窗是它判出来的
  const noWindow = planUserEcho(stale, ev("同一句"), { nowMs: NOW, windowMs: Infinity });
  check("阴性对照：windowMs=Infinity 会把那条早先的误认领（所以窗口必须留）", noWindow.action === "confirm");
  // 时间戳不可解析的乐观气泡不认领（宁多一条，不吞早先那句）
  check("乐观气泡 ts 不可解析 ⇒ append", planUserEcho([optimisticUserItem("同一句", "not-a-date")], ev("同一句"), { nowMs: NOW }).action === "append");
}

// ---------- 3) 文本不同 ⇒ 新增 ----------
{
  const items = [optimisticUserItem("自己发的这句", at(1_000))];
  check("文本不同 ⇒ append", planUserEcho(items, ev("桌面 TUI 敲的另一句", "attach"), { nowMs: NOW }).action === "append");
  check("空文本也不误配（乐观气泡有字、回显无字）", planUserEcho(items, ev("", "attach"), { nowMs: NOW }).action === "append");
}

// ---------- 4) pending=false / 缺省 的历史项不参与匹配 ----------
{
  const history = [{ role: "user", text: "同一句", ts: at(1_000), el: null, refs: null }];
  check("历史项（pending 缺省）⇒ append", planUserEcho(history, ev("同一句", "attach"), { nowMs: NOW }).action === "append");
  const confirmed = [{ role: "user", text: "同一句", ts: at(1_000), pending: false }];
  check("已确认项（pending=false）⇒ append", planUserEcho(confirmed, ev("同一句", "attach"), { nowMs: NOW }).action === "append");
  // 阴性对照：去掉 pending 判定（只看文本 + 时间窗）⇒ 历史项会被误认领
  const ignorePending = (items, ev2) =>
    items.some((it) => it.role === "user" && String(it.text).trim() === String(ev2.text).trim()) ? { action: "confirm", index: 0 } : { action: "append" };
  check("阴性对照：不看 pending 会把历史项当成乐观气泡", ignorePending(history, ev("同一句")).action === "confirm");
}

// ---------- 5) 空表 ⇒ 新增 ----------
{
  check("空 items ⇒ append", planUserEcho([], ev("任意", "attach"), { nowMs: NOW }).action === "append");
  check("items 不是数组 ⇒ append（防御）", planUserEcho(null, ev("任意"), { nowMs: NOW }).action === "append");
  // 阴性对照：永不匹配的实现会把上面所有 confirm 用例打成 append
  const neverMatch = () => ({ action: "append" });
  check("阴性对照：永不匹配与真实现对同一输入结论相反", neverMatch().action !== planUserEcho([optimisticUserItem("同一句", at(1_000))], ev("同一句"), { nowMs: NOW }).action);
}

// ---------- 6) source 缺省 与 "attach" 行为一致 ----------
{
  const fresh = () => [optimisticUserItem("同一句", at(1_000))];
  const noSource = planUserEcho(fresh(), ev("同一句"), { nowMs: NOW });
  const attach = planUserEcho(fresh(), ev("同一句", "attach"), { nowMs: NOW });
  check("source 缺省（spawn）⇒ confirm", noSource.action === "confirm");
  check("source=attach ⇒ confirm，且与缺省同结果", attach.action === "confirm" && attach.index === noSource.index);
  const stale = () => [optimisticUserItem("同一句", at(USER_ECHO_WINDOW_MS + 1))];
  check(
    "超窗时两种 source 同样 append（去重不看来源）",
    planUserEcho(stale(), ev("同一句"), { nowMs: NOW }).action === "append" &&
      planUserEcho(stale(), ev("同一句", "attach"), { nowMs: NOW }).action === "append",
  );
}

// ---------- 7) 扫描面：只看最近 USER_ECHO_SCAN_MAX 条 ----------
{
  const items = [];
  for (let i = 0; i < USER_ECHO_SCAN_MAX + 5; i += 1) items.push({ role: "assistant", blocks: [], text: `r${i}` });
  items[0] = optimisticUserItem("很久以前的同一句", at(1_000));
  check("早于最近 200 条的乐观气泡不再认领（扫描截断）", planUserEcho(items, ev("很久以前的同一句"), { nowMs: NOW }).action === "append");
}

// ---------- 8) 撤回排队：只摘 queued 乐观气泡（同文本后进先出，一次一条） ----------
{
  const q = (text) => ({ role: "user", text, pending: true, queued: true, el: null, refs: null });
  const plain = { role: "user", text: "x", pending: true, el: null, refs: null };
  const items1 = [q("x"), plain, q("x")];
  const i1 = queuedEchoIndex(items1, "x");
  check("queuedEchoIndex：同文本多条取最近一条 queued", i1 === 2);
  items1.splice(i1, 1);
  check("queuedEchoIndex：摘一条后仍能找到另一条 queued（非 queued 不动）", queuedEchoIndex(items1, "x") === 0 && queuedEchoIndex(items1, "y") === -1);
  items1.splice(0, 1);
  check("queuedEchoIndex：剩下非 queued 乐观气泡不再被摘", queuedEchoIndex(items1, "x") === -1);
  check("queuedEchoIndex：坏入参不抛", queuedEchoIndex(null, "x") === -1 && queuedEchoIndex([], "x") === -1);
  // 阴性对照：不检查 queued 标记会误摘普通乐观气泡
  const noFlag = (list, text) => { for (let i=list.length-1;i>=0;i-=1) if (list[i]?.pending===true && String(list[i].text).trim()===String(text).trim()) return i; return -1; };
  check("阴性对照：不检查 queued 会误摘非排队乐观气泡", noFlag([plain], "x") === 0 && queuedEchoIndex([plain], "x") === -1);
}

console.log(failures === 0 ? "\nWEB-ECHO: OK" : `\nWEB-ECHO: ${failures} FAIL`);
process.exit(failures === 0 ? 0 : 1);
