#!/usr/bin/env node
// 项目级 sessionDir 的可见性：pi 允许项目 `.pi/settings.json` 写 `sessionDir`，
// 这类项目的会话不在 `PI_CODING_AGENT_SESSION_DIR` 下，hub 默认扫不到 ——
// 真实案例：/home/xuqianhui/y700-elden（sessionDir=.pi/sessions），在客户端永远不出现。
// 本测试钉死两条通路：
//   1) 显式 `PI_HUB_EXTRA_SESSION_DIRS`（冒号分隔）里的根会被扫描；
//   2) 已知 cwd（主库里出现过）的项目，若它有 `.pi/settings.json.sessionDir`，会自动并进来。
// 全部在临时目录里跑，不碰真实会话库。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-projdir-"));
const main = path.join(tmp, "main-sessions");
const project = path.join(tmp, "myproject");
const projSessions = path.join(project, ".pi", "sessions");
const extraOnly = path.join(tmp, "elsewhere", "sessions");
for (const d of [main, projSessions, extraOnly]) fs.mkdirSync(d, { recursive: true });

fs.writeFileSync(path.join(project, ".pi", "settings.json"), JSON.stringify({ sessionDir: ".pi/sessions" }));

/**
 * 写一个最小 pi 会话文件；目录名按 pi 的 `--<cwd 斜杠换横线>--` 规则。
 * Windows 盘符的 `:` 不是合法目录名字符，要一并去掉（否则 mkdir 直接 ENOENT）。
 */
function sessionDirName(cwd) {
  return `--${cwd.replace(/^[A-Za-z]:/, "").replace(/^[\\/]/, "").replace(/[\\/]/g, "-")}--`;
}

function writeSession(root, { id, cwd, text }) {
  const name = sessionDirName(cwd);
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const ts = new Date().toISOString();
  const lines = [
    { type: "session", id, cwd, timestamp: ts },
    {
      type: "message",
      id: "m1",
      parentId: null,
      timestamp: ts,
      message: { role: "user", content: [{ type: "text", text }] },
    },
  ];
  fs.writeFileSync(path.join(dir, `${ts.replace(/[:.]/g, "-")}_${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

// 主库里有一条「已知 cwd = project」的会话（先于项目 sessionDir 的历史会话）
writeSession(main, { id: "11111111-1111-4111-8111-111111111111", cwd: project, text: "主库里的旧会话" });
// 项目自己的会话库里有一条新会话
writeSession(projSessions, { id: "22222222-2222-4222-8222-222222222222", cwd: project, text: "项目 sessionDir 里的会话" });
// 一个从未在主库出现过、也不在已知 cwd 里的项目（只能靠显式 EXTRA）
const lonely = path.join(tmp, "lonely");
fs.mkdirSync(lonely, { recursive: true });
writeSession(extraOnly, { id: "33333333-3333-4333-8333-333333333333", cwd: lonely, text: "只能靠显式 EXTRA 发现" });

// 主库里的平铺会话（pi 在 sessionDir 显式指向某目录时会平铺在根下，例如 y700-elden）
function writeFlat(root, { id, cwd, text }) {
  const ts = new Date().toISOString();
  const lines = [
    { type: "session", id, cwd, timestamp: ts },
    { type: "message", id: "m1", parentId: null, timestamp: ts, message: { role: "user", content: [{ type: "text", text }] } },
  ];
  fs.writeFileSync(path.join(root, `${ts.replace(/[:.]/g, "-")}_${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}
writeFlat(main, { id: "44444444-4444-4444-8444-444444444444", cwd: path.join(tmp, "flatproject"), text: "平铺布局会话" });

// 必须在 import config/sessions-index 之前设（二者在 import 期读 env）
process.env.PI_CODING_AGENT_SESSION_DIR = main;
process.env.PI_HUB_EXTRA_SESSION_DIRS = extraOnly;
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");

const { listSessions, projectSessionDir } = await import("../src/sessions-index.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

check("projectSessionDir 解析相对路径", projectSessionDir(project) === projSessions, `got=${projectSessionDir(project)}`);
check("projectSessionDir 无设置回 null", projectSessionDir(tmp) === null);

const all = listSessions({ limit: 100, force: true });
const ids = new Set(all.map((s) => s.id));
check("主库会话可见", ids.has("11111111-1111-4111-8111-111111111111"));
check("项目 sessionDir 会话自动可见（已知 cwd）", ids.has("22222222-2222-4222-8222-222222222222"), `ids=${[...ids].join(",")}`);
check("显式 EXTRA_SESSION_DIRS 会话可见", ids.has("33333333-3333-4333-8333-333333333333"));
check("平铺（root/*.jsonl）会话可见", ids.has("44444444-4444-4444-8444-444444444444"), `ids=${[...ids].join(",")}`);

const byId = new Map(all.map((s) => [s.id, s]));
check("项目会话的 cwd 留给客户端分组", byId.get("22222222-2222-4222-8222-222222222222")?.cwd === project);
check("不重复计入同一文件", all.filter((s) => s.id === "11111111-1111-4111-8111-111111111111").length === 1);

try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {
  /* ignore */
}
console.log(failures === 0 ? "PROJECT-SESSION-DIR: OK" : `PROJECT-SESSION-DIR: ${failures} FAILURE(S)`);
assert.equal(failures, 0);
