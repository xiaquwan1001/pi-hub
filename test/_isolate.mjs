#!/usr/bin/env node
// 测试隔离垫片：**必须在任何 `../src/*.mjs` 之前 import**（ESM 按源码顺序求值，
// 而 `src/config.mjs` 在 import 期就把 CONFIG_DIR/UPLOAD_DIR/SESSIONS_DIR 读成常量）。
//
// 为什么需要它：`test/smoke.mjs` / `test/ui-bridge.mjs` 会 spawn 真 pi。不设这里的环境变量时，
// pi 会把会话写进**用户真实**的 `~/.pi/agent/sessions`，hub 会把 token 写进真实 `~/.config/pi-hub`。
// 2026-12 实测：本机真实会话库被冒烟测试塞进 241 个会话 / 11 MB、174 个空 uibridge 目录，
// 并把客户端的会话列表窗口挤满（见 .pi/reviews/SUMMARY.md §1）。
//
// 刻意**不**覆盖 HOME / PI_CODING_AGENT_DIR：那两处是 `pi` 找模型配置/登录态的位置，
// 覆盖后 spawn 出来的 pi 会因为「Model not found」让冒烟与 UI 桥测试失去意义。
// 只覆盖 hub 自己拥有、且 pi 会用来落会话的三个路径。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-test-"));
/** 只有调用方显式没给值时我们才填，避免覆盖测试自己的显式配置。 */
const fill = (k, v) => {
  if (!process.env[k]) process.env[k] = v;
};
fill("PI_HUB_CONFIG_DIR", path.join(ROOT, "config"));
fill("PI_HUB_UPLOAD_DIR", path.join(ROOT, "uploads"));
fill("PI_CODING_AGENT_SESSION_DIR", path.join(ROOT, "sessions"));
// sudo-bridge-r1 Lane4（REVIEW-lane1 P2-4）：bridge socket 目录默认在 $XDG_RUNTIME_DIR/pi-hub-bridge；
// 不隔离就会把空目录/测试 socket 写进真实 /run/user/<uid>。只填未设置的值，显式配置优先。
fill("XDG_RUNTIME_DIR", path.join(ROOT, "xdg"));
for (const k of ["PI_HUB_CONFIG_DIR", "PI_HUB_UPLOAD_DIR", "PI_CODING_AGENT_SESSION_DIR", "XDG_RUNTIME_DIR"]) {
  fs.mkdirSync(process.env[k], { recursive: true });
}

// 默认收工即清；要留现场用 PI_HUB_TEST_KEEP=1。
if (!process.env.PI_HUB_TEST_KEEP) {
  process.on("exit", () => {
    try {
      fs.rmSync(ROOT, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响测试结论 */
    }
  });
} else {
  console.log(`[isolate] keep test root: ${ROOT}`);
}

/** 在隔离根下取一个子目录（makedirs），给需要临时 cwd 的测试用。 */
export function tempDir(name) {
  const dir = path.join(ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export const TEST_ROOT = ROOT;

/**
 * pi 把 cwd 换成目录名：分隔符 → `-`。Windows 盘符的 `:` 不是合法目录名里的字符，
 * 必须一并去掉（否则 windows-latest 上 `mkdir 'C:\\…'` 直接 ENOENT）。
 */
export function sessionDirName(cwd) {
  return `--${String(cwd)
    .replace(/^[A-Za-z]:/, "")
    .replace(/^[\\/]/, "")
    .replace(/[\\/]/g, "-")}--`;
}

/**
 * 在隔离会话库里造一个**非 live** 的会话夹具（JSONL）。
 * 冒烟里的「非 live 只读不 spawn 哨兵」与「delete 锁 409」需要磁盘上有一个不属于
 * 本进程 registry 的会话；隔离后真库里没有了，就自己造一个，别把这两条断言降级成 SKIP。
 * 格式按 pi 的会话 JSONL：首行 `session`，其后 `message`。
 * @returns {string} 写入的会话文件绝对路径
 */
export function writeSessionFixture(id, cwd, text = "隔离会话夹具（非 live 只读哨兵）") {
  const root = process.env.PI_CODING_AGENT_SESSION_DIR;
  const projDir = path.join(root, sessionDirName(cwd));
  fs.mkdirSync(projDir, { recursive: true });
  const ts = new Date().toISOString();
  const lines = [
    { type: "session", id, cwd, timestamp: ts },
    {
      type: "message",
      id: "m-fixture-1",
      parentId: null,
      timestamp: ts,
      message: { role: "user", content: [{ type: "text", text }] },
    },
  ];
  const file = path.join(projDir, `${ts.replace(/[:.]/g, "-")}_${id}.jsonl`);
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return file;
}
