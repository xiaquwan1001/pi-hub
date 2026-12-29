#!/usr/bin/env node
// 假的 `pi --mode rpc`：默认不联网、不写会话文件；仅改名测试显式传入临时日志，模拟 Pi 追加标题。
//   1) 每被 spawn 一次就往 `$FAKE_PI_SPAWN_LOG` 追加一行 —— 这就是「有没有 spawn」的计数真源
//      （比 registry 长度更硬：viewer 分支错误地 spawn 时长度可能已经被 evict 掉）；
//   2) 按 pi 的 RPC 线格式（stdin `{id,type,…}` → stdout `{type:"response",id,success,data}`）回
//      `get_state` 与写命令，让 `LiveSession.start()` 真的 ready。
//
// 用 `PI_HUB_PI_BIN=<本文件>` 启动（`pi-spawn.mjs` 在 POSIX 上直连执行），所以文件必须可执行。
import fs from "node:fs";
import readline from "node:readline";

// `pi --version` 探测（`src/pi-version.mjs`，/v1/health 会问一次）不是「开了一条会话」：
// 直接回一个版本号就退出，**不记** spawn 日志 —— 否则计数里会多出一条假阳性。
if (process.argv.includes("--version")) {
  process.stdout.write("9.9.9\n");
  process.exit(0);
}

const spawnLog = process.env.FAKE_PI_SPAWN_LOG;
if (spawnLog) fs.appendFileSync(spawnLog, `${process.pid}\n`);

/** 各命令的假响应：形状与 pi 的最小可用子集一致（`LiveSession.start()` 只读这几个字段）。 */
let model = process.env.FAKE_PI_MODEL_LOG ? { provider: "default", id: "group/model" } : null;
// 无会话探测按启动参数返回；真正建会话故意忽略启动选择，验证 ready 前的 RPC 纠偏。
let thinkingLevel = process.env.FAKE_PI_MODEL_LOG ? "medium" : undefined;
if (model && process.argv.includes("--no-session")) {
  if (process.argv.includes("--model")) model.provider = process.argv[process.argv.indexOf("--model") + 1].split("/")[0];
  if (process.argv.includes("--thinking")) thinkingLevel = process.argv[process.argv.indexOf("--thinking") + 1];
}
let sessionName = null;
// 与真实 Pi 续跑一致：读取上次标题，并在首次 get_state 前补写思考档位（不代表新消息）。
if (process.env.FAKE_PI_RENAME_FILE) {
  const file = process.env.FAKE_PI_RENAME_FILE;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line);
    if (entry.type === "session_info") sessionName = entry.name;
  }
  fs.appendFileSync(file, JSON.stringify({ type: "thinking_level_change", thinkingLevel: "high" }) + "\n");
}
function appendName(name) {
  if (!process.env.FAKE_PI_RENAME_FILE) return;
  sessionName = name;
  fs.appendFileSync(process.env.FAKE_PI_RENAME_FILE, JSON.stringify({ type: "session_info", name }) + "\n");
}
if (process.argv.includes("--name")) appendName(process.argv[process.argv.indexOf("--name") + 1]);
function respond({ type, provider, modelId, name, level }) {
  if (type === "set_session_name") appendName(name);
  if (process.env.FAKE_PI_MODEL_LOG) {
    if (type === "get_available_models") return { models: [model, { provider: "chosen", id: "group/model" }] };
    fs.appendFileSync(process.env.FAKE_PI_MODEL_LOG, JSON.stringify({ type, model, thinkingLevel }) + "\n");
    if (type === "get_available_thinking_levels") {
      const levels = ["off", "low", "medium", "high"];
      if (model.provider === "chosen") levels.push("xhigh");
      return { levels };
    }
    if (type === "set_thinking_level" && !process.env.FAKE_PI_IGNORE_LEVEL) {
      thinkingLevel = level === "xhigh" && model.provider !== "chosen" ? "high" : level;
    }
    if (type === "set_model") {
      const requested = { provider, id: modelId };
      if (!process.env.FAKE_PI_IGNORE_MODEL) model = requested;
      return requested;
    }
  }
  // `get_state().sessionFile` 的真实形状：**相对 pi 自己的 cwd**（`cwd/.pi/sessions/x.jsonl`）。
  // 需要覆盖「hub 把它当绝对路径用」的回归时用 `FAKE_PI_SESSION_FILE` 注入一个相对路径。
  if (type === "get_state") return { sessionFile: process.env.FAKE_PI_SESSION_FILE || null, sessionName, model, thinkingLevel, messageCount: 0, isStreaming: false };
  if (type === "prompt" || type === "follow_up") return { disposition: "steer" };
  return {};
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
  process.stdout.write(`${JSON.stringify({ type: "response", id: rec.id, command: rec.type, success: true, data: respond(rec) })}\n`);
});
// hub 关了 stdin（会话被 stop/evict）就退出，不留孤儿。
rl.on("close", () => process.exit(0));
