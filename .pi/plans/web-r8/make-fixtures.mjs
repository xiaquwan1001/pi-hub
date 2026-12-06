#!/usr/bin/env node
// R8-W1 取证夹具：造一个**隔离的**会话库（PI_CODING_AGENT_SESSION_DIR），
// 里面按 cwd 分 3 组（两个仓库 + 一条无 cwd 的「未分类」），再留一条**没有 model_change**
// 的会话专门复现 F4（拿不到模型 ⇒ 占位必须是「默认」而不是「模型…」）。
// 只写 /tmp，不碰 ~/.pi/agent/sessions。
// 用法：node .pi/plans/web-r8/make-fixtures.mjs [目标目录]
import fs from "node:fs";
import path from "node:path";

const OUT = process.argv[2] ?? "/tmp/pi-hub-web-r8/sessions";
const NOW = Date.now();

const groups = [
  { cwd: "/home/me/alpha", project: "--home-me-alpha--", count: 4, model: "custom.ustc-pool/ustc-dsf" },
  { cwd: "/home/me/beta", project: "--home-me-beta--", count: 3, model: "deepseek/deepseek-flash" },
];

const uuid = (n) => `${String(n).repeat(8)}-1111-4111-8111-${String(n).repeat(12)}`;

/** 一条会话的 JSONL：session 头 + 可选 model_change + 一对消息（带 usage，脚注才有数字）。 */
function sessionFile({ id, cwd, model, preview, at, tokensIn = 1200, tokensOut = 3400 }) {
  const lines = [JSON.stringify({ type: "session", id, cwd, timestamp: new Date(at).toISOString() })];
  if (model) lines.push(JSON.stringify({ type: "model_change", modelId: model.split("/").pop(), model: { provider: model.split("/")[0], id: model.split("/").pop() } }));
  lines.push(
    JSON.stringify({
      type: "message",
      id: `${id}-u`,
      timestamp: new Date(at + 1000).toISOString(),
      message: { role: "user", content: [{ type: "text", text: preview }] },
    }),
  );
  lines.push(
    JSON.stringify({
      type: "message",
      id: `${id}-a`,
      timestamp: new Date(at + 4000).toISOString(),
      message: {
        role: "assistant",
        model: model ? model.split("/").pop() : undefined,
        content: [{ type: "text", text: `收到：${preview}` }],
        usage: { input: tokensIn, output: tokensOut, cacheRead: 50_000, cacheWrite: 0, totalTokens: tokensIn + tokensOut + 50_000, cost: { total: 0.0123 } },
        durationMs: 4200,
        stopReason: "end",
      },
    }),
  );
  return lines.join("\n") + "\n";
}

fs.rmSync(OUT, { recursive: true, force: true });
let seq = 0;
for (const g of groups) {
  const dir = path.join(OUT, g.project);
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < g.count; i += 1) {
    const id = uuid(++seq);
    fs.writeFileSync(
      path.join(dir, `${id}.jsonl`),
      sessionFile({
        id,
        cwd: g.cwd,
        model: g.model,
        preview: `${path.basename(g.cwd)} 第 ${i + 1} 个会话：分组折叠取证`,
        at: NOW - (i + 1) * 60_000,
      }),
    );
  }
}

// 「未分类」：会话文件里没有 cwd（groupSessions 的占位 key 是「(未知工作区)」）
fs.mkdirSync(path.join(OUT, "--unknown--"), { recursive: true });
const orphanId = "dddddddd-1111-4111-8111-dddddddddddd";
fs.writeFileSync(
  path.join(OUT, "--unknown--", `${orphanId}.jsonl`),
  sessionFile({ id: orphanId, cwd: null, model: "custom.ustc-pool/ustc-glm", preview: "没有 cwd 的老会话", at: NOW - 30 * 60_000 }),
);

// F4：这条会话**没有 model_change**（也没有历史 model）⇒ /state 的 model=null，历史也拿不到
fs.mkdirSync(path.join(OUT, "--home-me-alpha--"), { recursive: true });
const noModelId = "eeeeeeee-1111-4111-8111-eeeeeeeeeeee";
fs.writeFileSync(
  path.join(OUT, "--home-me-alpha--", `${noModelId}.jsonl`),
  sessionFile({ id: noModelId, cwd: "/home/me/alpha", model: null, preview: "这条会话没有 model_change（F4 取证）", at: NOW - 5_000 }),
);

console.log(`fixtures: ${OUT}`);
console.log(`  sessions: ${seq + 2}（alpha ${groups[0].count + 1}, beta ${groups[1].count}, 未分类 1）`);
console.log(`  no-model session: ${noModelId}`);
