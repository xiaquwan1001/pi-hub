#!/usr/bin/env node
// 会话历史里的工具结果（服务端 → 客户端契约）。
// 覆盖：readHistory 把 toolResult 行带出来（toolName/isError/durationMs/text），
// 且 /v1/sessions/:id/history（非 live，走文件）原样透出 —— 网页端靠这些字段
// 把「完成」变成「完成 · 2.4s」并让卡片展开能看到输出。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-historytools-"));
const sessionsDir = path.join(tmp, "sessions");
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_CODING_AGENT_SESSION_DIR = sessionsDir;
process.env.PI_HUB_NO_AUTH = "1";

const SESSION_ID = "11111111-2222-3333-4444-555555555555";
const projectDir = path.join(sessionsDir, "--home-me-proj--");
fs.mkdirSync(projectDir, { recursive: true });
const file = path.join(projectDir, `2026-12-05T10-00-00-000Z_${SESSION_ID}.jsonl`);

const rec = (o) => JSON.stringify(o);
const lines = [
  rec({ type: "session", id: SESSION_ID, cwd: "/home/me/proj", timestamp: "2026-12-05T10:00:00.000Z" }),
  rec({
    type: "message",
    id: "m1",
    timestamp: "2026-12-05T10:00:01.000Z",
    message: {
      role: "user",
      content: [{ type: "text", text: "跑个命令" }],
      timestamp: 1_767_000_001_000,
    },
  }),
  rec({
    type: "message",
    id: "m2",
    timestamp: "2026-12-05T10:00:02.000Z",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "要看磁盘" },
        { type: "toolCall", id: "call_a", name: "bash", arguments: { command: "df -h" } },
      ],
      model: "ustc-dsf",
      stopReason: "toolUse",
      timestamp: 1_767_000_002_000,
    },
  }),
  rec({
    type: "message",
    id: "m3",
    timestamp: "2026-12-05T10:00:05.000Z",
    message: {
      role: "toolResult",
      toolCallId: "call_a",
      toolName: "bash",
      isError: true,
      durationMs: 2430,
      content: [{ type: "text", text: "/dev/sda1  92% /" }],
      timestamp: 1_767_000_005_000,
    },
  }),
];
fs.writeFileSync(file, lines.join("\n") + "\n");

// 旧形状（`args` 键）仍要读出来：升级前落盘的会话不该因为改键名而丢参数。
const legacyFile = path.join(projectDir, `2026-12-04T10-00-00-000Z_${SESSION_ID}-legacy.jsonl`);
fs.writeFileSync(
  legacyFile,
  rec({ type: "session", id: `${SESSION_ID}-legacy`, cwd: "/home/me/proj", timestamp: "2026-12-04T10:00:00.000Z" }) +
    "\n" +
    rec({
      type: "message",
      id: "m9",
      timestamp: "2026-12-04T10:00:01.000Z",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_old", name: "read", args: { path: "/tmp/legacy" } }],
        timestamp: 1_766_999_999_000,
      },
    }) +
    "\n",
);

const { readHistory } = await import("../src/sessions-index.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

try {
  // ---------- 1) readHistory 直读 ----------
  const rows = readHistory(file);
  const result = rows.find((r) => r.role === "toolResult");
  check("历史里有 toolResult 行", Boolean(result));
  check("toolResult 带 toolCallId", result?.toolCallId === "call_a");
  check("toolResult 带 toolName", result?.toolName === "bash");
  check("toolResult 带 isError", result?.isError === true);
  check("toolResult 带 durationMs", result?.durationMs === 2430);
  check("toolResult 带输出正文", result?.text === "/dev/sda1  92% /");
  const assistant = rows.find((r) => r.role === "assistant");
  check("assistant 的 toolCalls 仍在", assistant?.toolCalls?.[0]?.id === "call_a");
// R5：pi 落盘的 toolCall 块字段是 `arguments`；以前只读 `args` ⇒ 恒 null ⇒
// 网页端展开工具卡只剩「输出」段（用户实测缺陷 1）。
check(
  "toolCalls[0].args 取自 arguments 键（不是 null）",
  JSON.stringify(assistant?.toolCalls?.[0]?.args) === JSON.stringify({ command: "df -h" }),
  JSON.stringify(assistant?.toolCalls?.[0]?.args),
);
check(
  "旧夹具的 args 键仍兼容",
  readHistory(legacyFile)[0]?.toolCalls?.[0]?.args?.path === "/tmp/legacy",
);
  check("失败的工具结果不会写坏 isError（user 行是 false）", rows.find((r) => r.role === "user")?.isError === false);

  // ---------- 2) HTTP 路由透出 ----------
  const { createHubServer } = await import("../src/server.mjs");
  const hub = createHubServer();
  const address = await hub.listen({ port: 0, host: "127.0.0.1" });
  const res = await fetch(`http://127.0.0.1:${address.port}/v1/sessions/${SESSION_ID}/history`);
  const body = await res.json();
  check("GET /history 200", res.status === 200, String(res.status));
  check("非 live 会话走文件", body.source === "file");
  const viaHttp = (body.messages ?? []).find((m) => m.role === "toolResult");
  check(
    "路由透出 toolResult 全字段",
    viaHttp?.toolName === "bash" && viaHttp?.isError === true && viaHttp?.durationMs === 2430 && viaHttp?.text.includes("sda1"),
  );
  const viaHttpTool = (body.messages ?? []).find((m) => m.role === "assistant")?.toolCalls?.[0];
  check(
    "路由透出 toolCalls[].args（参数段的数据源）",
    viaHttpTool?.args?.command === "df -h",
    JSON.stringify(viaHttpTool?.args),
  );
  await hub.close?.();
} catch (err) {
  failures++;
  console.log(`FAIL 抛错：${err?.stack ?? err}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures ? `\nHISTORY-TOOLS: FAIL (${failures})` : "\nHISTORY-TOOLS: OK");
process.exit(failures ? 1 : 0);
