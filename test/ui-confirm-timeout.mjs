#!/usr/bin/env node
/**
 * 扩展 UI 对话框超时 fail-closed 单测（纯单测，不 spawn pi）：
 * - 带 timeout 的请求：hub 待答表 TTL = timeout + 5s；pi 宿主先按扩展 timeout 兜底（confirm→false），
 *   hub 到期后**主动**回 `extension_ui_response {cancelled:true}` 并从 pending 删除（二次兜底）；
 * - 未到期 / 已答复：绝不提前回 cancelled（阴性控制）；
 * - 无 timeout 的请求：默认 15 min TTL，到期同样主动 cancelled（不再永久悬挂）；
 * - 非对话框方法：不进 pending、没有定时器；
 * - 子进程 stdin 已关闭时到期：只记日志，不抛未捕获异常。
 */
import assert from "node:assert/strict";
import { LiveSession, uiRequestEvent } from "../src/pi-session.mjs";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

function makeSession({ writable = true } = {}) {
  const writes = [];
  const logs = [];
  const session = new LiveSession({ id: "s-ui-timeout", cwd: "/tmp", log: (...a) => logs.push(a.map(String).join(" ")) });
  session.child = {
    pid: 1,
    stdin: {
      writable,
      destroyed: !writable,
      write(chunk) {
        writes.push(String(chunk));
      },
    },
  };
  return { session, writes, logs };
}

const feed = (session, rec) => session.onStdout(`${JSON.stringify(rec)}\n`);
const records = (writes) =>
  writes.flatMap((chunk) =>
    chunk
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  );
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 0. 契约口径：无 timeout 时 event.timeout=null、默认 TTL 15min（与 PROTOCOL.md:475 一致）----
{
  const out = uiRequestEvent({ type: "extension_ui_request", id: "u0", method: "confirm", title: "t", message: "m" });
  check("无 timeout：event.timeout=null 且默认 TTL=15min", out.dialog === true && out.event.timeout === null && out.ttlMs === 15 * 60 * 1000, JSON.stringify({ timeout: out.event.timeout, ttlMs: out.ttlMs }));
  const withT = uiRequestEvent({ type: "extension_ui_request", id: "u0b", method: "confirm", title: "t", message: "m", timeout: 120000 });
  check("带 timeout：TTL=timeout+5s（扩展 timeout 为主兜底，hub 留 5s 宽限）", withT.ttlMs === 125000 && withT.event.timeout === 120000, JSON.stringify({ timeout: withT.event.timeout, ttlMs: withT.ttlMs }));
}

// ---- 0b. masked/sensitive（协议 1.22.0）：标志透传 + 密码答案只进 pi stdin，不落日志/ring/snapshot ----
{
  const SENTINEL = "S3NTINEL-UI-MASKED-PW";
  const { session, writes, logs } = makeSession();
  feed(session, { type: "extension_ui_request", id: "u-mask", method: "input", title: "sudo 密码", masked: true, sensitive: true });
  const uiEvents = session.ring.filter((e) => e.type === "ui_request");
  check(
    "masked input：事件带 masked/sensitive=true 且负载不含答案/密码字段",
    uiEvents.length === 1 && uiEvents[0].masked === true && uiEvents[0].sensitive === true &&
      !("value" in uiEvents[0]) && !("password" in uiEvents[0]) && !("secret" in uiEvents[0]),
    JSON.stringify(uiEvents[0]),
  );
  const plain = uiRequestEvent({ id: "u-mask0", method: "input" });
  check("缺省 masked/sensitive=false（老客户端行为不变）", plain.event.masked === false && plain.event.sensitive === false, JSON.stringify(plain.event));
  session.answerUi("u-mask", { value: SENTINEL });
  check("掩码答案只写回 pi stdin", records(writes).some((r) => r.type === "extension_ui_response" && r.value === SENTINEL), JSON.stringify(records(writes)));
  check("ring 不含密码哨兵（重连回放不外泄）", !JSON.stringify(session.ring).includes(SENTINEL));
  check("snapshot 不含密码哨兵", !JSON.stringify(session.snapshot()).includes(SENTINEL));
  check("会话日志不含密码哨兵（不落日志）", logs.every((l) => !l.includes(SENTINEL)), logs.slice(-2).join(" | "));
}

// ---- 1. 阴性控制：未到期不提前 cancelled；已回答只写答案且清掉定时器 ----
{
  const { session, writes } = makeSession();
  feed(session, { type: "extension_ui_request", id: "u1", method: "confirm", title: "允许?", message: "测试", timeout: 1000 });
  check("对话框请求进 pending", session.uiPending.has("u1") === true);
  await sleep(120);
  check("未到期不回 cancelled（阴性控制）", records(writes).length === 0, JSON.stringify(records(writes)));
  session.answerUi("u1", { confirmed: true });
  check("回答写入 confirmed:true 而不是 cancelled", JSON.stringify(records(writes)) === JSON.stringify([{ type: "extension_ui_response", id: "u1", confirmed: true }]), JSON.stringify(records(writes)));
  await sleep(200);
  check("已答复后定时器已清（不会补一条 cancelled）", records(writes).length === 1 && session.uiPending.size === 0, JSON.stringify(records(writes)));
}

// ---- 2. 非对话框方法：不进 pending、不写响应 ----
{
  const { session, writes } = makeSession();
  feed(session, { type: "extension_ui_request", id: "n1", method: "notify", message: "hello" });
  check("notify 是 fire-and-forget：不进 pending、无 extension_ui_response", session.uiPending.size === 0 && writes.length === 0, `pending=${session.uiPending.size} writes=${writes.length}`);
}

// ---- 3. 阳性：触发超时 ⇒ hub 主动回 cancelled（fail-closed 二次兜底），之后回答回 409 ----
// ---- 4. 坏样本：子进程 stdin 已关闭时到期 ⇒ 只记日志、不抛 ----
{
  const live = makeSession();
  const closed = makeSession({ writable: false });
  const longTimeout = 50_000; // 60s TTL，确保不掺进下面这轮等待
  for (const [id, method] of [
    ["t-confirm", "confirm"],
    ["t-select", "select"],
    ["t-input", "input"],
    ["t-editor", "editor"],
  ]) {
    feed(live.session, { type: "extension_ui_request", id, method, title: "超时测试", message: "没人回答", timeout: 50, options: ["a", "b"] });
  }
  feed(live.session, { type: "extension_ui_request", id: "t-long", method: "confirm", title: "长 TTL", message: "不应过期", timeout: longTimeout });
  feed(closed.session, { type: "extension_ui_request", id: "t-closed", method: "confirm", title: "stdin 关了", message: "到期写失败", timeout: 50 });
  check("5 个对话框全部进 pending", live.session.uiPending.size === 5 && closed.session.uiPending.size === 1, `${live.session.uiPending.size}/${closed.session.uiPending.size}`);
  await sleep(5300); // timeout 50ms + 5s 宽限
  const got = records(live.writes);
  const cancelledIds = got.filter((r) => r.type === "extension_ui_response" && r.cancelled === true).map((r) => r.id).sort();
  check(
    "到期主动回 cancelled:true（confirm/select/input/editor 全覆盖）",
    JSON.stringify(cancelledIds) === JSON.stringify(["t-confirm", "t-editor", "t-input", "t-select"]),
    JSON.stringify(cancelledIds),
  );
  check("短 TTL 到期后从 pending 删除，长 TTL 请求仍待答（阴性对照）", !live.session.uiPending.has("t-confirm") && live.session.uiPending.has("t-long"), `pending=${[...live.session.uiPending.keys()]}`);
  let expiredErr = null;
  try {
    live.session.answerUi("t-confirm", { confirmed: true });
  } catch (err) {
    expiredErr = err;
  }
  check("过期后回答回 409 unknown_ui_request（fail-closed）", expiredErr?.statusCode === 409 && expiredErr?.code === "unknown_ui_request", JSON.stringify({ statusCode: expiredErr?.statusCode, code: expiredErr?.code }));
  check(
    "stdin 已关闭时到期不抛、pending 清空且记日志",
    closed.session.uiPending.size === 0 && closed.logs.some((l) => l.includes("cancel write failed")),
    closed.logs.slice(-2).join(" | "),
  );
  // 收尾：清掉长 TTL 的定时器（不调 stop()，避免对假 pid 发信号）
  live.session.answerUi("t-long", { confirmed: false });
  for (const [, entry] of live.session.uiPending) clearTimeout(entry.timer);
  live.session.uiPending.clear();
  for (const [, entry] of closed.session.uiPending) clearTimeout(entry.timer);
  closed.session.uiPending.clear();
}

console.log(fail === 0 ? `UI-CONFIRM-TIMEOUT: OK (${pass} passed)` : `UI-CONFIRM-TIMEOUT: ${fail} FAILURE(S)`);
process.exit(fail === 0 ? 0 : 1);
