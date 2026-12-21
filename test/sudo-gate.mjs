#!/usr/bin/env node
/**
 * sudo-bridge-r1 Lane4：降级扩展 `extensions/hub-sudo-gate.js` 测试。
 *
 * 两层判据：
 * 1. 纯单测（mock pi，不 spawn）：`PI_HUB_SUDO_BRIDGE=gate`（及未设置/未知）时
 *    session_start hide（getActiveTools 不含 sudo_exec）+ tool_call 拦截（reason 含 `[human-gate]`）；
 *    `active` 时工具仍暴露且不拦；非 sudo_exec 工具不受影响；
 *    加载顺序回归：模拟 pi-subagents 追加 `tool_search`（`setActiveTools([...getActiveTools(), "tool_search"])`）
 *    无论前后顺序都不会把 sudo_exec 复活；即使其它扩展再次激活 sudo_exec，tool_call 仍硬拦。
 * 2. 真 pi RPC 冒烟（spawn pi，不调模型）：真实 pi 加载 fixture + hub-sudo-gate.js，
 *    `/probe-tools` 命令记录 active tools；gate 模式不含 sudo_exec，active 模式含 sudo_exec。
 */
import "./_isolate.mjs";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PI_BIN } from "../src/config.mjs";
import gateExtension, { SUDO_GATE_REASON, isSudoBridgeActive } from "../extensions/hub-sudo-gate.js";

let failures = 0;
let passes = 0;
function check(name, ok, detail = "") {
  if (ok) passes++;
  else failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 最小 pi mock：只实现扩展用到的 API，`setActiveTools` 按 pi 语义忽略未知工具名。 */
function makeMockPi({ active = ["sudo_exec", "bash"], known = ["sudo_exec", "bash", "tool_search"] } = {}) {
  let activeTools = [...active];
  const handlers = new Map();
  const knownTools = new Set(known);
  return {
    getActiveTools: () => [...activeTools],
    setActiveTools(names) {
      activeTools = (Array.isArray(names) ? names : []).filter((n) => knownTools.has(n));
    },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
      return () => {
        const list = handlers.get(event) ?? [];
        const i = list.indexOf(fn);
        if (i >= 0) list.splice(i, 1);
      };
    },
    emit(event, payload) {
      let blocked;
      for (const fn of handlers.get(event) ?? []) {
        const result = fn(payload);
        if (result?.block === true) blocked = result;
      }
      return blocked;
    },
    handlers,
  };
}

function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// ---------- 1. 纯单测：gate hide + block ----------
check("判据：仅 active 放行（gate/未设置/未知均 gate）", withEnv({ PI_HUB_SUDO_BRIDGE: "active" }, () => isSudoBridgeActive()) === true &&
  withEnv({ PI_HUB_SUDO_BRIDGE: "gate" }, () => isSudoBridgeActive()) === false &&
  withEnv({ PI_HUB_SUDO_BRIDGE: undefined }, () => isSudoBridgeActive()) === false &&
  withEnv({ PI_HUB_SUDO_BRIDGE: "bogus" }, () => isSudoBridgeActive()) === false);
check("拦截文案含 [human-gate] 标记", SUDO_GATE_REASON.includes("[human-gate]"), SUDO_GATE_REASON.slice(0, 40));

{
  const pi = makeMockPi();
  withEnv({ PI_HUB_SUDO_BRIDGE: "gate" }, () => gateExtension(pi));
  pi.emit("session_start", { type: "session_start" });
  check("gate：session_start 后 getActiveTools 不含 sudo_exec（hide）", !pi.getActiveTools().includes("sudo_exec"), JSON.stringify(pi.getActiveTools()));
  check("gate：其它工具仍暴露（bash 未被误删）", pi.getActiveTools().includes("bash"));
  const blocked = pi.emit("tool_call", { type: "tool_call", toolCallId: "t1", toolName: "sudo_exec", input: { command: "id", reason: "r" } });
  check("gate：直接调 sudo_exec 被 tool_call 拦截（block + reason 含 [human-gate]）", blocked?.block === true && String(blocked?.reason ?? "").includes("[human-gate]"));
  check("gate：非 sudo_exec 工具不拦（阴性对照）", pi.emit("tool_call", { type: "tool_call", toolCallId: "t2", toolName: "bash", input: { command: "ls" } }) === undefined);
}

// 未设置 / 未知标记同样走 gate（fail-closed）
for (const marker of [undefined, "bogus"]) {
  const pi = makeMockPi();
  withEnv({ PI_HUB_SUDO_BRIDGE: marker }, () => gateExtension(pi));
  pi.emit("session_start", { type: "session_start" });
  const blocked = pi.emit("tool_call", { type: "tool_call", toolCallId: "t1", toolName: "sudo_exec", input: {} });
  check(`未设置/未知（${String(marker)}）按 gate 处理：hide + block`, !pi.getActiveTools().includes("sudo_exec") && blocked?.block === true);
}

// active：工具仍暴露且不拦（真人工门由 bridge 承担）
{
  const pi = makeMockPi();
  withEnv({ PI_HUB_SUDO_BRIDGE: "active" }, () => gateExtension(pi));
  pi.emit("session_start", { type: "session_start" });
  const blocked = pi.emit("tool_call", { type: "tool_call", toolCallId: "t1", toolName: "sudo_exec", input: { command: "id" } });
  check("active：session_start 不隐藏 sudo_exec", pi.getActiveTools().includes("sudo_exec"), JSON.stringify(pi.getActiveTools()));
  check("active：tool_call 不拦截（返回 undefined）", blocked === undefined, JSON.stringify(blocked));
}

// /sudo auth 之外无 sudo_exec 时不误调 setActiveTools（幂等、不崩）
{
  let setCalls = 0;
  const pi = makeMockPi({ active: ["bash"] });
  const originalSet = pi.setActiveTools;
  pi.setActiveTools = (names) => {
    setCalls += 1;
    originalSet(names);
  };
  withEnv({ PI_HUB_SUDO_BRIDGE: "gate" }, () => gateExtension(pi));
  pi.emit("session_start", { type: "session_start" });
  pi.emit("session_start", { type: "session_start" });
  check("gate：无 sudo_exec 时不在 session_start 调 setActiveTools（幂等）", setCalls === 0 && !pi.getActiveTools().includes("sudo_exec"));
}

// 加载顺序回归（Q7）：模拟 pi-subagents 追加 tool_search，不复活 sudo_exec（两种顺序）
{
  const mimicSubagents = (pi) =>
    pi.on("session_start", () => {
      const active = pi.getActiveTools();
      const missing = ["tool_search"].filter((n) => !active.includes(n));
      if (missing.length) pi.setActiveTools([...active, ...missing]);
    });

  const piGateFirst = makeMockPi();
  withEnv({ PI_HUB_SUDO_BRIDGE: "gate" }, () => {
    gateExtension(piGateFirst);
    mimicSubagents(piGateFirst);
  });
  piGateFirst.emit("session_start", { type: "session_start" });
  check(
    "加载顺序回归（gate 先、subagents 后）：追加 tool_search 不复活 sudo_exec",
    piGateFirst.getActiveTools().includes("tool_search") && !piGateFirst.getActiveTools().includes("sudo_exec"),
    JSON.stringify(piGateFirst.getActiveTools()),
  );

  const piSubagentsFirst = makeMockPi();
  withEnv({ PI_HUB_SUDO_BRIDGE: "gate" }, () => {
    mimicSubagents(piSubagentsFirst);
    gateExtension(piSubagentsFirst);
  });
  piSubagentsFirst.emit("session_start", { type: "session_start" });
  check(
    "加载顺序回归（subagents 先、gate 后）：最终 active 仍无 sudo_exec",
    piSubagentsFirst.getActiveTools().includes("tool_search") && !piSubagentsFirst.getActiveTools().includes("sudo_exec"),
    JSON.stringify(piSubagentsFirst.getActiveTools()),
  );

  const piActive = makeMockPi();
  withEnv({ PI_HUB_SUDO_BRIDGE: "active" }, () => {
    gateExtension(piActive);
    mimicSubagents(piActive);
  });
  piActive.emit("session_start", { type: "session_start" });
  check("加载顺序回归（active）：subagents 追加 tool_search 后 sudo_exec 仍暴露", piActive.getActiveTools().includes("sudo_exec") && piActive.getActiveTools().includes("tool_search"));
}

// 双保险：即使另一个扩展在 session_start 之后把 sudo_exec 重新激活，tool_call 仍拦
{
  const pi = makeMockPi();
  withEnv({ PI_HUB_SUDO_BRIDGE: "gate" }, () => gateExtension(pi));
  pi.emit("session_start", { type: "session_start" });
  pi.setActiveTools([...pi.getActiveTools(), "sudo_exec"]);
  const blocked = pi.emit("tool_call", { type: "tool_call", toolCallId: "t9", toolName: "sudo_exec", input: { command: "id", reason: "r" } });
  check("双保险：sudo_exec 被其它扩展重新激活后 tool_call 仍 block（[human-gate]）", blocked?.block === true && blocked.reason.includes("[human-gate]"));
}

// ---------- 2. 真 pi RPC 冒烟：扩展在真实 pi 里加载 + hide/active ----------
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-sudo-gate-"));
const FIXTURE = path.join(TMP, "gate-probe.ts");
const GATE = path.resolve(import.meta.dirname, "..", "extensions", "hub-sudo-gate.js");
fs.writeFileSync(
  FIXTURE,
  `import fs from "node:fs";
export default function (pi) {
  pi.registerTool({
    name: "sudo_exec",
    label: "sudo_exec",
    description: "sudo-gate fixture tool",
    parameters: { type: "object", properties: { command: { type: "string" }, reason: { type: "string" } } },
    async execute() { return { content: [{ type: "text", text: "should-not-run" }] }; },
  });
  pi.registerCommand("probe-tools", {
    description: "record active tools",
    handler: async () => {
      fs.writeFileSync(process.env.GATE_PROBE_OUT, JSON.stringify({ active: pi.getActiveTools(), marker: process.env.PI_HUB_SUDO_BRIDGE ?? null }));
    },
  });
}
`,
);

async function runRealPiProbe(marker) {
  const out = path.join(TMP, `probe-${marker}.json`);
  const child = spawn(PI_BIN, ["--mode", "rpc", "--no-extensions", "--no-session", "-e", FIXTURE, "-e", GATE], {
    env: { ...process.env, PI_HUB_SUDO_BRIDGE: marker, GATE_PROBE_OUT: out },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  let stderr = "";
  child.stdout.on("data", (c) => (buf += c.toString("utf8")));
  child.stderr.on("data", (c) => (stderr += c.toString("utf8")));
  const waitFor = async (pred, timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (pred()) return true;
      await sleep(50);
    }
    return false;
  };
  try {
    child.stdin.write(`${JSON.stringify({ id: "g1", type: "get_state" })}\n`);
    const ready = await waitFor(() => buf.includes('"command":"get_state"'), 15000);
    if (!ready) return { ok: false, stderr: stderr.slice(0, 400), buf: buf.slice(0, 400) };
    child.stdin.write(`${JSON.stringify({ id: "p1", type: "prompt", message: "/probe-tools" })}\n`);
    const written = await waitFor(() => fs.existsSync(out), 10000);
    if (!written) return { ok: false, stderr: stderr.slice(0, 400), buf: buf.slice(0, 400) };
    return { ok: true, probe: JSON.parse(fs.readFileSync(out, "utf8")), stderr };
  } finally {
    try {
      child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }
}

try {
  const gateRun = await runRealPiProbe("gate");
  check("真 pi：加载 hub-sudo-gate.js 启动正常（gate 模式）", gateRun.ok === true, gateRun.ok ? "" : JSON.stringify(gateRun));
  check(
    "真 pi（gate）：getActiveTools 不含 sudo_exec",
    gateRun.ok && Array.isArray(gateRun.probe.active) && !gateRun.probe.active.includes("sudo_exec"),
    gateRun.ok ? JSON.stringify(gateRun.probe.active) : "",
  );
  check("真 pi（gate）：扩展读到 PI_HUB_SUDO_BRIDGE=gate 标记", gateRun.ok && gateRun.probe.marker === "gate");

  const activeRun = await runRealPiProbe("active");
  check("真 pi：active 模式启动正常", activeRun.ok === true, activeRun.ok ? "" : JSON.stringify(activeRun));
  check(
    "真 pi（active）：getActiveTools 仍暴露 sudo_exec",
    activeRun.ok && Array.isArray(activeRun.probe.active) && activeRun.probe.active.includes("sudo_exec"),
    activeRun.ok ? JSON.stringify(activeRun.probe.active) : "",
  );
} catch (err) {
  failures += 1;
  console.log(`FAIL exception: ${String(err?.stack ?? err)}`);
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(failures === 0 ? `SUDO-GATE TESTS PASS (${passes} passed)` : `SUDO-GATE TESTS FAIL (${failures}, ${passes} passed)`);
process.exit(failures === 0 ? 0 : 1);
