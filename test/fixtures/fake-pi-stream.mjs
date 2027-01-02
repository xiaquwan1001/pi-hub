#!/usr/bin/env node
// 合成「在途生成」pi：不联网、不写真实会话；收到 prompt 后持续发 text_delta，直到 abort 或超时。
// 只给 HU-2 隔离 E2E（热切换验证真实在途任务与单写者）用。
import fs from "node:fs";
import readline from "node:readline";

if (process.argv.includes("--version")) {
  process.stdout.write("9.9.9\n");
  process.exit(0);
}
const spawnLog = process.env.FAKE_PI_SPAWN_LOG;
if (spawnLog) fs.appendFileSync(spawnLog, `${process.pid}\n`);

let streaming = false;
let aborted = false;
let timer = null;
let deltaCount = 0;
const write = (rec) => process.stdout.write(`${JSON.stringify(rec)}\n`);
const finishStream = () => {
  if (!streaming) return;
  clearInterval(timer);
  streaming = false;
  write({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "synthetic stream" }], timestamp: Date.now(), stopReason: aborted ? "aborted" : "stop" } });
  write({ type: "agent_end", messages: [], aborted });
  write({ type: "agent_settled", aborted });
};
function startStream(rec) {
  if (streaming) return;
  streaming = true;
  aborted = false;
  let userText = typeof rec.message === "string" ? rec.message : typeof rec.text === "string" ? rec.text : "synthetic";
  write({ type: "message_start", message: { role: "user", content: [{ type: "text", text: userText }], timestamp: Date.now() } });
  write({ type: "message_end", message: { role: "user", content: [{ type: "text", text: userText }], timestamp: Date.now() } });
  write({ type: "agent_start" });
  write({ type: "turn_start" });
  write({ type: "message_start", message: { role: "assistant", content: [], timestamp: Date.now() } });
  const intervalMs = Math.max(20, Number(process.env.FAKE_PI_STREAM_INTERVAL_MS) || 120);
  const totalMs = Math.max(200, Number(process.env.FAKE_PI_STREAM_MS) || 30000);
  const started = Date.now();
  timer = setInterval(() => {
    deltaCount += 1;
    write({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: `t${deltaCount} ` } });
    if (Date.now() - started >= totalMs) finishStream();
  }, intervalMs);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let rec;
  try {
    rec = JSON.parse(line);
  } catch {
    return;
  }
  if (rec.type === "get_state") {
    return write({
      type: "response",
      id: rec.id,
      command: "get_state",
      success: true,
      data: { sessionFile: null, sessionName: null, model: null, thinkingLevel: "off", messageCount: 0, isStreaming: streaming },
    });
  }
  if (rec.type === "prompt" || rec.type === "follow_up") {
    write({ type: "response", id: rec.id, command: rec.type, success: true, data: { disposition: "steer" } });
    startStream(rec);
    return;
  }
  if (rec.type === "abort") {
    aborted = true;
    write({ type: "response", id: rec.id, command: rec.type, success: true, data: {} });
    finishStream();
    return;
  }
  write({ type: "response", id: rec.id, command: rec.type, success: true, data: {} });
});
rl.on("close", () => process.exit(0));
