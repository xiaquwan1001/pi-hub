#!/usr/bin/env node
/**
 * sudo-bridge-r1 Lane 1 单测：bridge socket server 帧/绑定/超时/权限/env 卫生/密码红线。
 *
 * 全部夹具在 os.tmpdir() 下（含 XDG_RUNTIME_DIR 覆盖），不碰真实 /run/user 或 ~/.cache；
 * 不 spawn 真 pi（LiveSession/rpcOnce 用 tmp 里的 fake pi）。自带阴性控制：
 * 污染 env 预置 + 哨兵检测器正控 + 不匹配/双工具/空命令等坏样本必拒。
 * 用 `--selftest` 只跑坏样本自证（实现被改坏时这些判据必须红）。
 */
import "./_isolate.mjs";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-bridge-test-"));
const TMP_XDG = path.join(TMP, "xdg");
fs.mkdirSync(TMP_XDG, { recursive: true, mode: 0o700 });
fs.chmodSync(TMP_XDG, 0o700);

const FAKE_PI = path.join(TMP, "fake-pi.cjs");
fs.writeFileSync(
  FAKE_PI,
  `#!/usr/bin/env node
const fs = require("fs");
const out = process.env.PI_HUB_TEST_ENV_OUT;
if (out) fs.writeFileSync(out, JSON.stringify(process.env));
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    const data = rec.type === "get_state"
      ? { sessionFile: null, sessionName: "fake", model: null, messageCount: 0, isStreaming: false }
      : { ok: true };
    process.stdout.write(JSON.stringify({ id: rec.id, type: "response", command: rec.type, success: true, data }) + "\\n");
  }
});
process.stdin.on("end", () => process.exit(0));
`,
  { mode: 0o700 },
);
fs.chmodSync(FAKE_PI, 0o700);

// 必须在动态 import config 之前设置：config.mjs 在 import 期把 PI_BIN 读成常量。
process.env.PI_HUB_PI_BIN = FAKE_PI;
process.env.XDG_RUNTIME_DIR = TMP_XDG;
delete process.env.PI_HUB_SUDO_BRIDGE;
delete process.env.PI_HUB_BRIDGE_TTL_MS;

const { BridgeServer, defaultBridgeDir } = await import("../src/plugin-boundary/sudo-bridge.mjs");
const { stripBridgeEnv, bridgeEnvFor } = await import("../src/plugin-boundary/env.mjs");
const { liveSessionEnv, LiveSession } = await import("../src/pi-session.mjs");
const { rpcOnce } = await import("../src/rpc-once.mjs");

const SENTINEL = "S3NTINEL-PW-bridge-lane1";
const POLLUTED = {
  PATH: "/bin",
  HOME: "/h",
  PI_ARCHIMEDES_BRIDGE: "1",
  PI_ARCHIMEDES_BRIDGE_SOCKET: "/evil/bridge.sock",
  PI_ARCHIMEDES_BRIDGE_SESSION: "evil-session",
  PI_ARCHIMEDES_BRIDGE_SERVER_PID: "999999",
  PI_SUBAGENT_SOCKET: "/evil/subagent.sock",
};
const BRIDGE_KEYS = [
  "PI_ARCHIMEDES_BRIDGE",
  "PI_ARCHIMEDES_BRIDGE_SOCKET",
  "PI_ARCHIMEDES_BRIDGE_SESSION",
  "PI_ARCHIMEDES_BRIDGE_SERVER_PID",
];
const hasAnyBridgeEnv = (env) => BRIDGE_KEYS.some((k) => k in env) || "PI_SUBAGENT_SOCKET" in env;

let failures = 0;
function check(name, ok, detail = "") {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(sockPath) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(sockPath);
    sock.once("connect", () => resolve(sock));
    sock.once("error", reject);
  });
}

/** 读到连接 end/close（或超时），解析所有完整响应帧。 */
function readAll(sock, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let raw = "";
    let done = false;
    const finish = (why) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.removeAllListeners("data");
      sock.removeAllListeners("end");
      sock.removeAllListeners("close");
      const frames = raw
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        });
      resolve({ raw, why, frames });
    };
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
    sock.on("data", (c) => {
      raw += c.toString("utf8");
    });
    sock.on("end", () => finish("end"));
    sock.on("close", () => finish("close"));
  });
}

async function sendAndRead(sockPath, obj, timeoutMs = 1500) {
  const s = await connect(sockPath);
  s.write(`${JSON.stringify(obj)}\n`);
  const r = await readAll(s, timeoutMs);
  s.destroy();
  return r;
}

async function sendRawAndRead(sockPath, raw, timeoutMs = 1500) {
  const s = await connect(sockPath);
  s.write(raw);
  const r = await readAll(s, timeoutMs);
  s.destroy();
  return r;
}

function makeServer(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(TMP, "srv-"));
  const state = { tools: new Map(), asks: [], resolved: [], logs: [] };
  const srv = new BridgeServer({
    token: overrides.token ?? "tok-test",
    sessionId: overrides.sessionId ?? "sess-test",
    getActiveTools: overrides.getActiveTools ?? (() => state.tools),
    onRequest: (r) => state.asks.push(r),
    onResolved: (r) => state.resolved.push(r),
    log: (...a) => state.logs.push(a.join(" ")),
    ttlMs: overrides.ttlMs ?? 5000,
    dir,
    now: overrides.now,
  });
  return { srv, state, dir };
}

const sudoTool = (id, command, reason = "because", extra = {}) =>
  new Map([[id, { name: "sudo_exec", args: { command, reason }, ...extra }]]);

async function waitFor(pred, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await sleep(5);
  }
  return pred();
}

async function runCore() {
  // ---------- 权限 / push / 坏输入 ----------
  {
    const { srv, state, dir } = makeServer();
    try {
      const p = await srv.listen();
      const dirMode = fs.statSync(dir).mode & 0o777;
      const sockMode = fs.statSync(p).mode & 0o777;
      check("listen 返回 socket 且目录 0700 / socket 0600", typeof p === "string" && fs.existsSync(p) && dirMode === 0o700 && sockMode === 0o600, `${dirMode.toString(8)}/${sockMode.toString(8)}`);
      check("supported 属性存在（POSIX=true）", srv.supported === true && srv.path === p && srv.token === "tok-test" && srv.pending instanceof Map);

      let r = await sendAndRead(p, { v: 1, type: "push", seq: 1, event: "session", payload: { bridgeSession: "tok-test" } });
      check("push session(token 匹配) 立即 ack 并 end", r.why === "end" && r.raw === "{}\n", JSON.stringify(r));
      r = await sendAndRead(p, { v: 1, type: "push", seq: 2, event: "state", payload: { state: "working" } });
      check("push state 立即 ack 并 end", r.why === "end" && r.raw === "{}\n", JSON.stringify(r));
      r = await sendAndRead(p, { v: 1, type: "push", seq: 3, event: "session", payload: { bridgeSession: "wrong-token" } });
      check("push session token 不匹配被拒（无 ack）", r.raw === "" && (r.why === "close" || r.why === "end"), JSON.stringify(r));

      r = await sendRawAndRead(p, "{bad json\n");
      check("坏 JSON 连接被销毁", (r.why === "close" || r.why === "end") && r.raw === "", JSON.stringify({ why: r.why, raw: r.raw }));
      r = await sendAndRead(p, { v: 1, type: "request", id: "u1", method: "ask", source: "main", params: { questions: [] } });
      check("不支持方法 ask → unsupported method error 且 server 仍可服务", r.frames[0]?.error?.includes("unsupported method") && r.why === "end", JSON.stringify(r.frames));
      r = await sendAndRead(p, { v: 1, type: "request", id: "u2", method: "dispatch_subagent", source: "main", params: {} });
      check("不支持方法 dispatch_subagent → error", /unsupported method/.test(r.frames[0]?.error || ""), JSON.stringify(r.frames));

      r = await sendRawAndRead(p, `${JSON.stringify({ v: 1, type: "request", id: "big", method: "confirm", params: { command: "id", reason: "x" } })}${" ".repeat(1024 * 1024 + 64)}\n`);
      check("超长行（>1MiB）连接被销毁", r.raw === "" && (r.why === "close" || r.why === "end"), JSON.stringify({ why: r.why }));
      r = await sendAndRead(p, { v: 1, type: "request", id: "u3", method: "ask", params: {} });
      check("超长行后 server 仍可服务", /unsupported method/.test(r.frames[0]?.error || ""));

      // ---------- 绑定校验 ----------
      state.tools = new Map();
      state.asks.length = 0;
      r = await sendAndRead(p, { v: 1, type: "request", id: "b0", method: "confirm", params: { command: "id", reason: "r" } });
      check("无活跃工具 → error 且不 onRequest", Boolean(r.frames[0]?.error) && state.asks.length === 0);

      state.tools = new Map([["t-bash", { name: "bash", args: { command: "id", reason: "r" } }]]);
      r = await sendAndRead(p, { v: 1, type: "request", id: "b1", method: "confirm", params: { command: "id", reason: "r" } });
      check("活跃工具非 sudo_exec → error", Boolean(r.frames[0]?.error) && state.asks.length === 0);

      state.tools = new Map([
        ["t-sudo", { name: "sudo_exec", args: { command: "id", reason: "r" } }],
        ["t-other", { name: "bash", args: { command: "ls" } }],
      ]);
      r = await sendAndRead(p, { v: 1, type: "request", id: "b2", method: "confirm", params: { command: "id", reason: "r" } });
      check("存在其它活跃工具（size>1）→ error", Boolean(r.frames[0]?.error) && state.asks.length === 0);

      state.tools = sudoTool("t-mis", "id", "r");
      r = await sendAndRead(p, { v: 1, type: "request", id: "b3", method: "confirm", params: { command: "rm -rf /", reason: "r" } });
      check("command 不匹配 → error", Boolean(r.frames[0]?.error) && state.asks.length === 0);
      r = await sendAndRead(p, { v: 1, type: "request", id: "b4", method: "confirm", params: { command: "id", reason: "other" } });
      check("reason 不匹配 → error", Boolean(r.frames[0]?.error) && state.asks.length === 0);

      state.tools = sudoTool("t-empty", "", "pre-authorization");
      r = await sendAndRead(p, { v: 1, type: "request", id: "b5", method: "password", params: { command: "", reason: "pre-authorization" } });
      check("空 command（/sudo auth）→ error", Boolean(r.frames[0]?.error) && state.asks.length === 0);

      state.tools = sudoTool("t-type", "id", "r");
      r = await sendAndRead(p, { v: 1, type: "request", id: "b6", method: "confirm", params: { command: 123, reason: "r" } });
      check("非 string command → error", Boolean(r.frames[0]?.error) && state.asks.length === 0);
      r = await sendAndRead(p, { v: 1, type: "request", id: "b7", method: "confirm", params: { command: "id" } });
      check("缺 reason → error", Boolean(r.frames[0]?.error) && state.asks.length === 0);

      const huge = "x".repeat(8 * 1024 + 1);
      state.tools = sudoTool("t-huge", huge, "r");
      r = await sendAndRead(p, { v: 1, type: "request", id: "b8", method: "confirm", params: { command: huge, reason: "r" } });
      check("command >8KiB → error", Boolean(r.frames[0]?.error) && state.asks.length === 0);
    } finally {
      srv.close();
    }
  }

  // ---------- confirm / answer / unknown / 首个胜出 ----------
  {
    const { srv, state } = makeServer();
    try {
      const p = await srv.listen();
      state.tools = sudoTool("t-conf", "id", "check user");
      const sock = await connect(p);
      sock.write(JSON.stringify({ v: 1, type: "request", id: "req-conf", method: "confirm", source: "main", params: { command: "id", reason: "check user" } }) + "\n");
      await waitFor(() => state.asks.length === 1);
      check("confirm 合法请求触发 onRequest(kind=confirm, toolCallId)", state.asks.length === 1 && state.asks[0].kind === "confirm" && state.asks[0].toolCallId === "t-conf" && state.asks[0].timeout === 5000, JSON.stringify(state.asks[0]));
      const reqId = state.asks[0].reqId;
      check("成功挂起进 pending", srv.pending.has(reqId) && srv.pending.size === 1);
      const read = readAll(sock, 1500);
      srv.answer(reqId, { confirmed: true });
      const r = await read;
      sock.destroy();
      check("answer confirm 写回 response{confirmed:true} 并 end", r.why === "end" && r.frames[0]?.type === "response" && r.frames[0]?.id === "req-conf" && r.frames[0]?.result?.confirmed === true, JSON.stringify(r.frames));
      check("onResolved outcome=answered（不含敏感字段）", state.resolved.some((x) => x.reqId === reqId && x.outcome === "answered") && !JSON.stringify(state.resolved).includes("password"));
      check("answer 后 pending 清空", srv.pending.size === 0);

      let unknownErr = null;
      try {
        srv.answer("no-such-req", { confirmed: true });
      } catch (e) {
        unknownErr = e;
      }
      check("未知 reqId 抛 unknown_bridge_request", unknownErr?.code === "unknown_bridge_request");
      let secondErr = null;
      try {
        srv.answer(reqId, { confirmed: true });
      } catch (e) {
        secondErr = e;
      }
      check("首个答案胜出（第二次 answer 报 unknown）", secondErr?.code === "unknown_bridge_request");

      // 同 toolCallId 第二个 confirm 拒绝
      const again = await sendAndRead(p, { v: 1, type: "request", id: "req-conf2", method: "confirm", params: { command: "id", reason: "check user" } });
      check("同 toolCallId 第二个 confirm → error", Boolean(again.frames[0]?.error) && state.asks.length === 1);
    } finally {
      srv.close();
    }
  }

  // ---------- password 顺序约束 / 哨兵红线 ----------
  {
    const { srv, state } = makeServer();
    try {
      const p = await srv.listen();
      // confirm 前 password 拒
      state.tools = sudoTool("t-pw-early", "id", "check user");
      let r = await sendAndRead(p, { v: 1, type: "request", id: "pw0", method: "password", params: { command: "id", reason: "check user" } });
      check("confirm 前 password → error 且不 onRequest", Boolean(r.frames[0]?.error) && state.asks.length === 0);

      // confirm=false 后 password 仍拒
      state.tools = sudoTool("t-decline", "id", "r");
      let sock = await connect(p);
      sock.write(JSON.stringify({ v: 1, type: "request", id: "dec1", method: "confirm", params: { command: "id", reason: "r" } }) + "\n");
      await waitFor(() => state.asks.length === 1);
      let read = readAll(sock, 1500);
      srv.answer(state.asks[0].reqId, { confirmed: false });
      r = await read;
      sock.destroy();
      check("confirm=false 写回 response{confirmed:false} 且 outcome=declined", r.frames[0]?.result?.confirmed === false && state.resolved.some((x) => x.outcome === "declined"));
      r = await sendAndRead(p, { v: 1, type: "request", id: "pw-dec", method: "password", params: { command: "id", reason: "r" } });
      check("confirm=false 后 password → error", Boolean(r.frames[0]?.error) && state.asks.length === 1);

      // confirm=true -> password 接受，哨兵不进日志/onResolved
      state.tools = sudoTool("t-pw", "id", "check user");
      sock = await connect(p);
      sock.write(JSON.stringify({ v: 1, type: "request", id: "pc1", method: "confirm", params: { command: "id", reason: "check user" } }) + "\n");
      await waitFor(() => state.asks.length === 2);
      read = readAll(sock, 1500);
      srv.answer(state.asks[1].reqId, { confirmed: true });
      await read;
      sock.destroy();

      sock = await connect(p);
      sock.write(JSON.stringify({ v: 1, type: "request", id: "pw1", method: "password", params: { command: "id", reason: "check user" } }) + "\n");
      await waitFor(() => state.asks.length === 3);
      check("confirm=true 后 password 触发 onRequest(kind=password)", state.asks[2]?.kind === "password" && state.asks[2]?.toolCallId === "t-pw");
      const pwId = state.asks[2].reqId;
      read = readAll(sock, 1500);
      srv.answer(pwId, { password: SENTINEL });
      r = await read;
      sock.destroy();
      check("answer password 只写回原连接", r.frames[0]?.result?.password === SENTINEL && r.why === "end");
      check("日志不含密码哨兵", state.logs.every((l) => !l.includes(SENTINEL)), state.logs.join(" | "));
      check("onResolved 不含密码哨兵", !JSON.stringify(state.resolved).includes(SENTINEL));
      check("阴控：哨兵检测器能命中含哨兵的样本", JSON.stringify({ leak: SENTINEL }).includes(SENTINEL));
      check("password 结算后 pending/passwordPending 清空", srv.pending.size === 0 && srv.passwordPending === null);

      // 同 toolCallId 第二个 password 拒绝
      r = await sendAndRead(p, { v: 1, type: "request", id: "pw2", method: "password", params: { command: "id", reason: "check user" } });
      check("同 toolCallId 第二个 password → error", Boolean(r.frames[0]?.error));

      // 同时最多 1 个 password pending（跨 toolCallId）
      state.tools = sudoTool("t-pw-a", "id", "r");
      sock = await connect(p);
      sock.write(JSON.stringify({ v: 1, type: "request", id: "pa1", method: "confirm", params: { command: "id", reason: "r" } }) + "\n");
      await waitFor(() => state.asks.length === 4);
      read = readAll(sock, 1500);
      srv.answer(state.asks[3].reqId, { confirmed: true });
      await read;
      sock.destroy();
      const sockPwA = await connect(p);
      sockPwA.write(JSON.stringify({ v: 1, type: "request", id: "pa-pw", method: "password", params: { command: "id", reason: "r" } }) + "\n");
      await waitFor(() => state.asks.length === 5);
      check("password pending 已占位", srv.passwordPending === state.asks[4]?.reqId);

      state.tools = sudoTool("t-pw-b", "id", "r");
      sock = await connect(p);
      sock.write(JSON.stringify({ v: 1, type: "request", id: "pb1", method: "confirm", params: { command: "id", reason: "r" } }) + "\n");
      await waitFor(() => state.asks.length === 6);
      read = readAll(sock, 1500);
      srv.answer(state.asks[5].reqId, { confirmed: true });
      await read;
      sock.destroy();
      r = await sendAndRead(p, { v: 1, type: "request", id: "pb-pw", method: "password", params: { command: "id", reason: "r" } });
      check("同时最多 1 个 password pending（第二个 → error）", Boolean(r.frames[0]?.error) && state.asks.length === 6);
      // 清理挂起 password：取消
      read = readAll(sockPwA, 1500);
      srv.answer(state.asks[4].reqId, { cancelled: true });
      r = await read;
      sockPwA.destroy();
      check("cancelled:true → error 'cancelled by user' 且 outcome=cancelled", r.frames[0]?.error === "cancelled by user" && state.resolved.some((x) => x.outcome === "cancelled"));
    } finally {
      srv.close();
    }
  }

  // ---------- codemode nested toolCallId / peer close / timeout / close ----------
  {
    const { srv, state } = makeServer();
    try {
      const p = await srv.listen();
      state.tools = new Map([
        ["caller-1/2", { name: "sudo_exec", args: { command: "echo hi", reason: "nested" }, parentToolCallId: "caller-1" }],
      ]);
      const sock = await connect(p);
      sock.write(JSON.stringify({ v: 1, type: "request", id: "nest1", method: "confirm", params: { command: "echo hi", reason: "nested" } }) + "\n");
      await waitFor(() => state.asks.length === 1);
      check("codemode nested toolCallId '<caller>/<n>' 过绑定（不过滤 parentToolCallId）", state.asks[0]?.toolCallId === "caller-1/2");
      const read = readAll(sock, 1500);
      srv.answer(state.asks[0].reqId, { confirmed: true });
      const r = await read;
      sock.destroy();
      check("nested confirm 正常写回", r.frames[0]?.result?.confirmed === true);

      // peer closed
      state.tools = sudoTool("t-peer", "id", "r");
      const sock2 = await connect(p);
      sock2.write(JSON.stringify({ v: 1, type: "request", id: "peer1", method: "confirm", params: { command: "id", reason: "r" } }) + "\n");
      await waitFor(() => state.asks.length === 2);
      sock2.destroy();
      await waitFor(() => state.resolved.some((x) => x.reqId === state.asks[1].reqId && x.outcome === "peer_closed"));
      check("pi 连接提前 close → pending 清理且 outcome=peer_closed", srv.pending.size === 0 && state.resolved.some((x) => x.outcome === "peer_closed"));
    } finally {
      srv.close();
    }
  }

  // ---------- 跨 chunk UTF-8 分片（P1-1）：整行按字节累积再解码 ----------
  {
    const { srv, state } = makeServer();
    try {
      const p = await srv.listen();
      // 旧写法 `chunks.map(c => c.toString("utf8")).join("")`（逐 chunk 解码）：阴控用它证明分片确实落在多字节字符中间。
      const legacyDecode = (chunks) => chunks.map((c) => c.toString("utf8")).join("");

      const reason = "检查用户权限（中文 reason 跨 chunk）";
      state.tools = sudoTool("t-frag", "id", reason);
      const frameBuf = Buffer.from(
        JSON.stringify({ v: 1, type: "request", id: "frag1", method: "confirm", params: { command: "id", reason } }) + "\n",
        "utf8",
      );
      const zhStart = frameBuf.indexOf(Buffer.from("检", "utf8"));
      const midChar = zhStart + 1; // 落在 3 字节中文字符中间
      check("阴控预备：分片位点确实落在多字节字符中间", zhStart > 0 && midChar === zhStart + 1 && frameBuf[zhStart] >= 0xc2);
      check("阴控：旧逐 chunk toString 拼接在此分片下必含 U+FFFD（坏样本必坏）", legacyDecode([frameBuf.subarray(0, midChar), frameBuf.subarray(midChar)]).includes("\uFFFD") && !legacyDecode([frameBuf]).includes("\uFFFD"));

      // 正控：多字节字符中间切两段写入
      const sock = await connect(p);
      sock.write(frameBuf.subarray(0, midChar));
      await sleep(30);
      sock.write(frameBuf.subarray(midChar));
      await waitFor(() => state.asks.length === 1);
      check("跨 chunk 中文 confirm（字符中间分两段）仍触发 onRequest", state.asks.length === 1 && state.asks[0].command === "id" && state.asks[0].reason === reason, JSON.stringify(state.asks[0] ?? null));
      const read = readAll(sock, 1500);
      srv.answer(state.asks[0]?.reqId, { confirmed: true });
      const r = await read;
      sock.destroy();
      check("跨 chunk 分片请求成功 answer 并写回原连接", r.why === "end" && r.frames[0]?.id === "frag1" && r.frames[0]?.result?.confirmed === true, JSON.stringify(r.frames));

      // 正控：多段分片（在另一中文字符中间再切一刀），且每段都是合法字节前缀
      const reason2 = "多段分片：命令里也带中文 配置检查 ✅";
      state.tools = sudoTool("t-frag2", "ls 配置文件", reason2);
      const frame2 = Buffer.from(
        JSON.stringify({ v: 1, type: "request", id: "frag2", method: "confirm", params: { command: "ls 配置文件", reason: reason2 } }) + "\n",
        "utf8",
      );
      const cut1 = frame2.indexOf(Buffer.from("多", "utf8")) + 1;
      const cut2 = frame2.indexOf(Buffer.from("✅", "utf8")) + 2;
      const slices = [frame2.subarray(0, cut1), frame2.subarray(cut1, cut2), frame2.subarray(cut2)];
      check("阴控：多段分片（3 段、2 个字符中间）旧 toString 拼接必坏", legacyDecode(slices).includes("\uFFFD"));
      const sock2 = await connect(p);
      for (const s of slices) {
        sock2.write(s);
        await sleep(15);
      }
      await waitFor(() => state.asks.length === 2);
      check("多段 UTF-8 分片（中文 command+reason）仍触发 onRequest 且绑定成功", state.asks.length === 2 && state.asks[1].command === "ls 配置文件" && state.asks[1].reason === reason2 && state.asks[1].toolCallId === "t-frag2", JSON.stringify(state.asks[1] ?? null));
      const read2 = readAll(sock2, 1500);
      srv.answer(state.asks[1]?.reqId, { confirmed: true });
      const r2 = await read2;
      sock2.destroy();
      check("多段分片请求成功 answer", r2.why === "end" && r2.frames[0]?.id === "frag2" && r2.frames[0]?.result?.confirmed === true, JSON.stringify(r2.frames));
    } finally {
      srv.close();
    }
  }

  // ---------- 处理后同连接多数据 → destroy；另一连接答案不串 ----------
  {
    const { srv, state } = makeServer();
    try {
      const p = await srv.listen();
      state.tools = sudoTool("t-extra", "id", "extra");
      const frame = JSON.stringify({ v: 1, type: "request", id: "extra1", method: "confirm", params: { command: "id", reason: "extra" } });
      // 同一 chunk：已处理帧后紧跟第二帧
      const sock = await connect(p);
      sock.write(`${frame}\n${frame}\n`);
      const r = await readAll(sock, 1500);
      sock.destroy();
      await waitFor(() => state.resolved.some((x) => x.outcome === "peer_closed"));
      check("处理后同连接多数据 → destroy 且只处理首帧", (r.why === "close" || r.why === "end") && r.raw === "" && state.asks.length === 1, JSON.stringify({ why: r.why, raw: r.raw, asks: state.asks.length }));
      check("多数据违规后 pending 随连接 close 清理（outcome=peer_closed）", srv.pending.size === 0 && state.resolved.some((x) => x.outcome === "peer_closed"));

      // 另一连接：换行后仅有空白字节不算违规（不误伤正常帧）
      const sockW = await connect(p);
      state.tools = sudoTool("t-ws", "id", "ws");
      sockW.write(`${JSON.stringify({ v: 1, type: "request", id: "ws1", method: "confirm", params: { command: "id", reason: "ws" } })}\n  \r\n`);
      await waitFor(() => state.asks.length === 2);
      const readW = readAll(sockW, 1500);
      srv.answer(state.asks[1]?.reqId, { confirmed: true });
      const rW = await readW;
      sockW.destroy();
      check("换行后仅空白字节不触发 destroy（仍正常 answer）", rW.why === "end" && rW.frames[0]?.id === "ws1" && rW.frames[0]?.result?.confirmed === true, JSON.stringify(rW.frames));

      // 跨连接答案不串：A 发请求、B 保持连接，answer 只写回 A
      state.tools = sudoTool("t-iso", "id", "iso");
      const sockA = await connect(p);
      const sockB = await connect(p);
      let bRaw = "";
      sockB.on("data", (c) => {
        bRaw += c.toString("utf8");
      });
      sockA.write(`${JSON.stringify({ v: 1, type: "request", id: "iso1", method: "confirm", params: { command: "id", reason: "iso" } })}\n`);
      await waitFor(() => state.asks.length === 3);
      const readA = readAll(sockA, 1500);
      srv.answer(state.asks[2]?.reqId, { confirmed: true });
      const rA = await readA;
      await sleep(60);
      check("跨连接答案不串：只写回原连接，另一 live 连接不收帧", rA.why === "end" && rA.frames[0]?.id === "iso1" && rA.frames[0]?.result?.confirmed === true && bRaw === "", JSON.stringify({ bRaw }));
      sockA.destroy();
      sockB.destroy();
    } finally {
      srv.close();
    }
  }

  // ---------- 超时：先 error 帧再 end ----------
  {
    const { srv, state, dir } = makeServer({ ttlMs: 100 });
    try {
      const p = await srv.listen();
      state.tools = sudoTool("t-timeout", "uptime", "timeout test");
      const sock = await connect(p);
      sock.write(JSON.stringify({ v: 1, type: "request", id: "to1", method: "confirm", params: { command: "uptime", reason: "timeout test" } }) + "\n");
      const r = await readAll(sock, 1500);
      sock.destroy();
      check("超时先写 error 帧（bridge request expired）再 end", r.frames[0]?.error === "bridge request expired" && r.why === "end", JSON.stringify(r));
      check("超时后 pending 清空且 onResolved outcome=timeout", srv.pending.size === 0 && state.resolved.some((x) => x.outcome === "timeout"));
      srv.close();
      check("close 后 socket 文件被 unlink", !fs.existsSync(p));
      srv.close();
      let secondCloseThrew = false;
      try {
        srv.close();
      } catch {
        secondCloseThrew = true;
      }
      check("close 幂等：二次 close 不抛、仍 closed、pending 空、socket 仍不存在", secondCloseThrew === false && srv.closed === true && srv.pending.size === 0 && !fs.existsSync(p), JSON.stringify({ secondCloseThrew, closed: srv.closed }));
      check("close 不清空 bridge 目录（仍存在且权限仍 0700）", fs.existsSync(dir) && (fs.statSync(dir).mode & 0o777) === 0o700, fs.existsSync(dir) ? (fs.statSync(dir).mode & 0o777).toString(8) : "missing");
    } finally {
      srv.close();
    }
  }

  // ---------- close 结算 pending ----------
  {
    const { srv, state } = makeServer();
    const p = await srv.listen();
    state.tools = sudoTool("t-close", "id", "r");
    const sock = await connect(p);
    sock.write(JSON.stringify({ v: 1, type: "request", id: "cl1", method: "confirm", params: { command: "id", reason: "r" } }) + "\n");
    await waitFor(() => state.asks.length === 1);
    const read = readAll(sock, 1500);
    srv.close();
    const r = await read;
    sock.destroy();
    check("close 时 pending 收到 error 帧并 end", /bridge server closed/.test(r.frames[0]?.error || "") && r.why === "end", JSON.stringify(r));
    check("close 后 pending 空且 socket 已删", srv.pending.size === 0 && !fs.existsSync(p));
  }

  // ---------- TTL 默认/覆盖/夹紧 ----------
  {
    const saved = process.env.PI_HUB_BRIDGE_TTL_MS;
    try {
      delete process.env.PI_HUB_BRIDGE_TTL_MS;
      const s0 = new BridgeServer({ token: "t", getActiveTools: () => new Map(), dir: path.join(TMP, "ttl0") });
      check("TTL 默认 120000ms", s0.ttlMs === 120000, String(s0.ttlMs));
      process.env.PI_HUB_BRIDGE_TTL_MS = "50";
      const s1 = new BridgeServer({ token: "t", getActiveTools: () => new Map(), dir: path.join(TMP, "ttl1") });
      check("PI_HUB_BRIDGE_TTL_MS 可覆盖", s1.ttlMs === 50, String(s1.ttlMs));
      process.env.PI_HUB_BRIDGE_TTL_MS = "9999999";
      const s2 = new BridgeServer({ token: "t", getActiveTools: () => new Map(), dir: path.join(TMP, "ttl2") });
      check("PI_HUB_BRIDGE_TTL_MS 夹到 <300000", s2.ttlMs > 0 && s2.ttlMs < 300000, String(s2.ttlMs));
    } finally {
      if (saved === undefined) delete process.env.PI_HUB_BRIDGE_TTL_MS;
      else process.env.PI_HUB_BRIDGE_TTL_MS = saved;
    }
  }

  // ---------- 目录过宽拒绝 / 陈旧 .sock 剪除 ----------
  {
    const wide = fs.mkdtempSync(path.join(TMP, "wide-"));
    fs.chmodSync(wide, 0o755);
    const srvWide = new BridgeServer({ token: "t", getActiveTools: () => new Map(), dir: wide });
    let wideErr = null;
    try {
      await srvWide.listen();
    } catch (e) {
      wideErr = e;
    }
    check("已存在目录权限过宽（0755）→ 拒绝启动", wideErr?.code === "bridge_dir_mode", wideErr?.code || "no-error");
    fs.chmodSync(wide, 0o700);

    const dir = fs.mkdtempSync(path.join(TMP, "stale-"));
    const stale = path.join(dir, "stale-old.sock");
    const fresh = path.join(dir, "fresh-recent.sock");
    const staleDir = path.join(dir, "dir-old.sock");
    fs.writeFileSync(stale, "x");
    fs.writeFileSync(fresh, "y");
    fs.mkdirSync(staleDir);
    const old = new Date(Date.now() - 25 * 3600 * 1000);
    fs.utimesSync(stale, old, old);
    fs.utimesSync(staleDir, old, old);
    const srv = new BridgeServer({ token: "t", getActiveTools: () => new Map(), dir });
    const p = await srv.listen();
    check("启动剪除 >24h 陈旧 .sock（常规文件）", !fs.existsSync(stale));
    check("不删新 .sock 与目录/当前 socket", fs.existsSync(fresh) && fs.existsSync(staleDir) && fs.existsSync(p));
    srv.close();
  }
}

async function runEnvMatrix() {
  // 纯函数
  const stripped = stripBridgeEnv(POLLUTED);
  check("stripBridgeEnv 去除 4 bridge env + PI_SUBAGENT_SOCKET 且保留其它", !hasAnyBridgeEnv(stripped) && stripped.PATH === "/bin" && stripped.HOME === "/h");
  check("stripBridgeEnv 不改入参", POLLUTED.PI_ARCHIMEDES_BRIDGE === "1" && POLLUTED.PI_SUBAGENT_SOCKET === "/evil/subagent.sock");
  const be = bridgeEnvFor({ socketPath: "/tmp/x.sock", token: "tok123", pid: 456 });
  check("bridgeEnvFor 产出 4 个键值", be.PI_ARCHIMEDES_BRIDGE === "1" && be.PI_ARCHIMEDES_BRIDGE_SOCKET === "/tmp/x.sock" && be.PI_ARCHIMEDES_BRIDGE_SESSION === "tok123" && be.PI_ARCHIMEDES_BRIDGE_SERVER_PID === "456");

  // liveSessionEnv 矩阵（含 env 污染阴控：POLLUTED 预置 4 env + PI_SUBAGENT_SOCKET）
  const baseCopy = { ...POLLUTED };
  const active = liveSessionEnv({ bridge: { active: true, socketPath: "/tmp/a.sock", token: "tok-a" } }, POLLUTED);
  check("liveSessionEnv active 注入本会话 4 env + PI_HUB_SUDO_BRIDGE=active，剥离污染", active.PI_ARCHIMEDES_BRIDGE === "1" && active.PI_ARCHIMEDES_BRIDGE_SOCKET === "/tmp/a.sock" && active.PI_ARCHIMEDES_BRIDGE_SESSION === "tok-a" && active.PI_ARCHIMEDES_BRIDGE_SERVER_PID === String(process.pid) && active.PI_HUB_SUDO_BRIDGE === "active" && !("PI_SUBAGENT_SOCKET" in active));
  const inactive = liveSessionEnv({ bridge: { active: false } }, POLLUTED);
  check("liveSessionEnv inactive → gate 且无任何 bridge env", inactive.PI_HUB_SUDO_BRIDGE === "gate" && !hasAnyBridgeEnv(inactive));
  const offByFlag = liveSessionEnv({ bridge: { active: true, socketPath: "/tmp/b.sock", token: "tok-b" } }, { ...POLLUTED, PI_HUB_SUDO_BRIDGE: "off" });
  check("PI_HUB_SUDO_BRIDGE=off 压制 active → gate 且无 bridge env", offByFlag.PI_HUB_SUDO_BRIDGE === "gate" && !hasAnyBridgeEnv(offByFlag));
  const missingTok = liveSessionEnv({ bridge: { active: true, socketPath: "/tmp/c.sock" } }, POLLUTED);
  check("bridge.active 缺 token → gate 且无 bridge env", missingTok.PI_HUB_SUDO_BRIDGE === "gate" && !hasAnyBridgeEnv(missingTok));
  const legacy = liveSessionEnv({}, POLLUTED);
  check("旧调用（不传 bridge）也被剥离继承 bridge env", !hasAnyBridgeEnv(legacy) && legacy.PI_HUB === "1");
  const inheritedMarker = liveSessionEnv({}, { ...POLLUTED, PI_HUB_SUDO_BRIDGE: "active" });
  check("继承的 PI_HUB_SUDO_BRIDGE=active 不会被旧调用带下去", !("PI_HUB_SUDO_BRIDGE" in inheritedMarker) && !hasAnyBridgeEnv(inheritedMarker));
  check("liveSessionEnv 不改入参 base", JSON.stringify(POLLUTED) === JSON.stringify(baseCopy));

  // process.env 污染阴控：函数不改 process.env，但子进程 env 必须干净
  const saved = {};
  const polluteKeys = [...BRIDGE_KEYS, "PI_SUBAGENT_SOCKET", "PI_HUB_SUDO_BRIDGE"];
  for (const k of polluteKeys) saved[k] = process.env[k];
  try {
    Object.assign(process.env, {
      PI_ARCHIMEDES_BRIDGE: "1",
      PI_ARCHIMEDES_BRIDGE_SOCKET: "/evil.sock",
      PI_ARCHIMEDES_BRIDGE_SESSION: "evil",
      PI_ARCHIMEDES_BRIDGE_SERVER_PID: "123",
      PI_SUBAGENT_SOCKET: "/evil-sub.sock",
    });
    check("阴控预备：process.env 确已污染", process.env.PI_ARCHIMEDES_BRIDGE === "1" && process.env.PI_SUBAGENT_SOCKET === "/evil-sub.sock");
    const env = liveSessionEnv({ bridge: { active: false } }, process.env);
    check("bridge-off 子进程 env 无任何 bridge env", !hasAnyBridgeEnv(env) && env.PI_HUB_SUDO_BRIDGE === "gate");
    const legacyEnv = liveSessionEnv({}, process.env);
    check("旧调用子进程 env 无任何 bridge env", !hasAnyBridgeEnv(legacyEnv));
    check("liveSessionEnv 不改 process.env", process.env.PI_ARCHIMEDES_BRIDGE === "1" && process.env.PI_SUBAGENT_SOCKET === "/evil-sub.sock");

    // rpcOnce 实际子进程 env（fake pi 把 env 写盘）
    const outFile = path.join(TMP, "rpc-env.json");
    process.env.PI_HUB_TEST_ENV_OUT = outFile;
    const res = await rpcOnce("probe", {});
    check("rpcOnce 正常拿到 fake pi 响应", res?.ok === true);
    const childEnv = JSON.parse(fs.readFileSync(outFile, "utf8"));
    check("rpcOnce 子进程 env 不含 4 bridge env + PI_SUBAGENT_SOCKET", !hasAnyBridgeEnv(childEnv) && childEnv.PI_HUB === "1", JSON.stringify(BRIDGE_KEYS.filter((k) => k in childEnv)));
  } finally {
    for (const k of polluteKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

async function runLiveSessionIntegration() {
  const saved = {};
  const keys = [...BRIDGE_KEYS, "PI_SUBAGENT_SOCKET", "PI_HUB_SUDO_BRIDGE", "PI_HUB_TEST_ENV_OUT", "XDG_RUNTIME_DIR"];
  for (const k of keys) saved[k] = process.env[k];
  const waitEnv = async (file) => {
    await waitFor(() => fs.existsSync(file) && fs.statSync(file).size > 0, 1500);
    return JSON.parse(fs.readFileSync(file, "utf8"));
  };
  try {
    // A. active：污染 env 下仍注本会话 4 env；snapshot/answerBridge/rekey/stop
    process.env.XDG_RUNTIME_DIR = TMP_XDG;
    delete process.env.PI_HUB_SUDO_BRIDGE;
    process.env.PI_ARCHIMEDES_BRIDGE = "1";
    process.env.PI_ARCHIMEDES_BRIDGE_SOCKET = "/evil/outer.sock";
    process.env.PI_ARCHIMEDES_BRIDGE_SESSION = "outer";
    process.env.PI_ARCHIMEDES_BRIDGE_SERVER_PID = "42";
    process.env.PI_SUBAGENT_SOCKET = "/evil/outer-sub.sock";
    const outA = path.join(TMP, "live-a-env.json");
    process.env.PI_HUB_TEST_ENV_OUT = outA;
    const logs = [];
    const session = new LiveSession({ id: "s-live-a", cwd: TMP, name: "live-a", log: (...a) => logs.push(a.join(" ")) });
    await session.start();
    const envA = await waitEnv(outA);
    check("LiveSession.start 创建桥并注入 4 env（token 随机非 sessionId）", Boolean(session.bridge) && envA.PI_ARCHIMEDES_BRIDGE === "1" && envA.PI_ARCHIMEDES_BRIDGE_SOCKET === session.bridge.path && envA.PI_ARCHIMEDES_BRIDGE_SESSION === session.bridge.token && envA.PI_ARCHIMEDES_BRIDGE_SERVER_PID === String(process.pid) && envA.PI_ARCHIMEDES_BRIDGE_SESSION !== "s-live-a" && !("PI_SUBAGENT_SOCKET" in envA) && envA.PI_HUB_SUDO_BRIDGE === "active", JSON.stringify({ p: envA.PI_ARCHIMEDES_BRIDGE_SOCKET, t: envA.PI_ARCHIMEDES_BRIDGE_SESSION }));
    const sockPath = session.bridge.path;
    check("bridge socket 权限 0600 / 目录 0700", (fs.statSync(sockPath).mode & 0o777) === 0o600 && (fs.statSync(path.dirname(sockPath)).mode & 0o777) === 0o700 && path.dirname(sockPath) === path.join(TMP_XDG, "pi-hub-bridge"));
    check("defaultBridgeDir 走 XDG_RUNTIME_DIR/pi-hub-bridge", defaultBridgeDir({ XDG_RUNTIME_DIR: TMP_XDG }) === path.join(TMP_XDG, "pi-hub-bridge"));
    const snap = JSON.stringify(session.snapshot());
    check("snapshot 不泄漏 token/socket", !snap.includes(session.bridge.token) && !snap.includes(sockPath));

    // answerBridge 委托
    session.activeTools = sudoTool("t-live", "whoami", "live");
    const sock = await connect(sockPath);
    sock.write(JSON.stringify({ v: 1, type: "request", id: "live-req", method: "confirm", params: { command: "whoami", reason: "live" } }) + "\n");
    await waitFor(() => session.bridge.pending.size === 1);
    const reqId = [...session.bridge.pending.keys()][0];
    const read = readAll(sock, 1500);
    session.answerBridge(reqId, { confirmed: true });
    const r = await read;
    sock.destroy();
    check("LiveSession.answerBridge 委托写回 response", r.frames[0]?.id === "live-req" && r.frames[0]?.result?.confirmed === true);
    let unknownErr = null;
    try {
      session.answerBridge("no-such", { confirmed: true });
    } catch (e) {
      unknownErr = e;
    }
    check("LiveSession.answerBridge 未知 reqId 抛 unknown_bridge_request", unknownErr?.code === "unknown_bridge_request");

    // rekey 不改 token
    const tokenBefore = session.bridge.token;
    session.rekey({ id: "s-live-a2", sessionFile: null, name: "live-a2" });
    check("rekey 不改 bridge token", session.bridge.token === tokenBefore);
    check("snapshot 仍不泄漏 token", !JSON.stringify(session.snapshot()).includes(tokenBefore));

    session.stop("test-stop");
    check("stop 后 bridge socket 被 unlink", !fs.existsSync(sockPath));
    check("日志不含密码哨兵", logs.every((l) => !l.includes(SENTINEL)));

    // B. PI_HUB_SUDO_BRIDGE=off → 降级 gate，不阻止启动
    delete process.env.PI_ARCHIMEDES_BRIDGE;
    delete process.env.PI_ARCHIMEDES_BRIDGE_SOCKET;
    delete process.env.PI_ARCHIMEDES_BRIDGE_SESSION;
    delete process.env.PI_ARCHIMEDES_BRIDGE_SERVER_PID;
    delete process.env.PI_SUBAGENT_SOCKET;
    process.env.PI_HUB_SUDO_BRIDGE = "off";
    const outB = path.join(TMP, "live-b-env.json");
    process.env.PI_HUB_TEST_ENV_OUT = outB;
    const sessionB = new LiveSession({ id: "s-live-b", cwd: TMP, name: "live-b", log: () => {} });
    await sessionB.start();
    const envB = await waitEnv(outB);
    check("PI_HUB_SUDO_BRIDGE=off → 不起桥、env gate 且无 bridge env、会话仍启动", sessionB.bridge === null && sessionB.ready === true && envB.PI_HUB_SUDO_BRIDGE === "gate" && !hasAnyBridgeEnv(envB));
    sessionB.stop("off-test");

    // C. listen 失败（目录过宽）→ 降级 gate 不阻止启动
    delete process.env.PI_HUB_SUDO_BRIDGE;
    const unsafeXdg = path.join(TMP, "unsafe-xdg");
    const unsafeBridge = path.join(unsafeXdg, "pi-hub-bridge");
    fs.mkdirSync(unsafeBridge, { recursive: true, mode: 0o755 });
    fs.chmodSync(unsafeBridge, 0o755);
    process.env.XDG_RUNTIME_DIR = unsafeXdg;
    const outC = path.join(TMP, "live-c-env.json");
    process.env.PI_HUB_TEST_ENV_OUT = outC;
    const sessionC = new LiveSession({ id: "s-live-c", cwd: TMP, name: "live-c", log: () => {} });
    await sessionC.start();
    const envC = await waitEnv(outC);
    check("bridge listen 失败（目录 0755）→ 降级 gate 不阻止会话启动", sessionC.bridge === null && sessionC.ready === true && envC.PI_HUB_SUDO_BRIDGE === "gate" && !hasAnyBridgeEnv(envC));
    sessionC.stop("downgrade-test");
    fs.chmodSync(unsafeBridge, 0o700);
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

async function runSelftest() {
  // 坏样本自证：检测器/判断必须能红（与正常断言互补）
  const leaked = { logs: [`bridge resolved`, SENTINEL] };
  check("selftest：哨兵检测器命中坏样本", JSON.stringify(leaked).includes(SENTINEL));
  check("selftest：env 污染判定命中预置污染", hasAnyBridgeEnv(POLLUTED) === true);
  check("selftest：strip 后污染判定为 false", hasAnyBridgeEnv(stripBridgeEnv(POLLUTED)) === false);
  const wide = fs.mkdtempSync(path.join(TMP, "selftest-wide-"));
  fs.chmodSync(wide, 0o755);
  let rejected = false;
  const srv = new BridgeServer({ token: "t", getActiveTools: () => new Map(), dir: wide });
  try {
    await srv.listen();
  } catch (e) {
    rejected = e?.code === "bridge_dir_mode";
  }
  check("selftest：过宽目录必拒（坏样本红）", rejected);
  fs.chmodSync(wide, 0o700);
}

const selftest = process.argv.includes("--selftest");
try {
  if (selftest) {
    await runSelftest();
    await runCore();
  } else {
    await runCore();
    await runEnvMatrix();
    await runLiveSessionIntegration();
  }
} catch (err) {
  failures++;
  console.log(`FAIL exception: ${err?.stack || err}`);
}
fs.rmSync(TMP, { recursive: true, force: true });
console.log(failures ? `BRIDGE-SERVER TESTS FAIL (${failures})` : `BRIDGE-SERVER TESTS ${selftest ? "SELFTEST " : ""}PASS`);
process.exit(failures ? 1 : 0);
