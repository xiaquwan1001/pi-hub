#!/usr/bin/env node
/**
 * 回归（2026-12-13 用户报）：交接（handoff）新建的会话在网页打开一片空白。
 *
 * 根因：pi 的 `get_state().sessionFile` 是**相对它自己 cwd** 的路径（`.pi/sessions/<ts>_<id>.jsonl`），
 * hub 进程的 cwd 是另一回事。hub 若原样存下它，`readHistory`/`readOwner`/预览都会在 hub 的 cwd 下
 * ENOENT，而这个空读被当成「文件还没落盘」⇒ live 会话 `GET /history` 退回 RPC `get_messages`，
 * 大数据量下 10 s 超时 ⇒ 网页打开原会话空白（本机实测 9.9 MB / 885 行会话必现）。
 *
 * 判据：`resolveSessionFile` 纯函数 + 真起一个 LiveSession（假 pi 回相对路径）看落点。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-session-file-"));
const WORK = path.join(TMP, "proj");
fs.mkdirSync(path.join(WORK, ".pi", "sessions"), { recursive: true });
fs.mkdirSync(path.join(TMP, "config"), { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(TMP, "config");
process.env.PI_CODING_AGENT_SESSION_DIR = path.join(TMP, "sessions");
process.env.PI_HUB_AGENT_DIR = path.join(TMP, "agent");
process.env.PI_HUB_PI_BIN = path.join(ROOT, "test", "fixtures", "fake-pi.mjs");
process.env.FAKE_PI_SPAWN_LOG = path.join(TMP, "spawn.log");
process.env.FAKE_PI_SESSION_FILE = path.join(".pi", "sessions", "rel.jsonl");
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;

await import("./_isolate.mjs");
const { resolveSessionFile, LiveSession } = await import("../src/pi-session.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

// ---------- 1) 纯函数 ----------
{
  const abs = path.join(WORK, ".pi", "sessions", "a.jsonl");
  check("resolveSessionFile：绝对路径原样", resolveSessionFile(WORK, abs) === abs);
  check("resolveSessionFile：相对路径按会话 cwd 解析", resolveSessionFile(WORK, ".pi/sessions/rel.jsonl") === path.join(WORK, ".pi/sessions/rel.jsonl"));
  check("resolveSessionFile：null/空 ⇒ null", resolveSessionFile(WORK, null) === null && resolveSessionFile(WORK, "") === null);
  check("resolveSessionFile：坏 cwd 也不抛（回落 process.cwd）", resolveSessionFile(null, "a.jsonl") === path.resolve(process.cwd(), "a.jsonl"));
}

// ---------- 2) 真起一条 LiveSession：假 pi 回相对 sessionFile ----------
{
  const session = new LiveSession({
    id: "rel-session",
    cwd: WORK,
    name: null,
    model: null,
    sessionFile: null,
    log: () => {},
    noToken: true,
  });
  try {
    await session.start();
    const expected = path.join(WORK, ".pi", "sessions", "rel.jsonl");
    check("LiveSession.start：相对 get_state().sessionFile ⇒ 绝对（按会话 cwd）", session.sessionFile === expected, String(session.sessionFile));
    check("snapshot().sessionFile 也是绝对（API 不再把相对路径发出去）", session.snapshot().sessionFile === expected, String(session.snapshot().sessionFile));
    // fork/clone 走 rekey：pi 报的同样是相对路径，必须按新 cwd 归一
    session.rekey({ id: "rel-session-2", sessionFile: ".pi/sessions/fork.jsonl", cwd: WORK });
    check("rekey：相对 fork 路径同样按 cwd 归一", session.sessionFile === path.join(WORK, ".pi", "sessions", "fork.jsonl"), String(session.sessionFile));
  } finally {
    try {
      session.stop("test");
    } catch {
      /* ignore */
    }
  }
}

try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* 清理失败不影响结论 */
}

console.log(failures === 0 ? "SESSION-FILE-PATH: OK" : `SESSION-FILE-PATH: ${failures} FAILURE(S)`);
assert.equal(failures, 0);
