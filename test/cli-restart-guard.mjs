#!/usr/bin/env node
// ops-stability-r1 lane C：restart/stop 的 live 会话闸门（K2）+ 退出码 + 版本提示（K1）+ 开关冲突。
//
// 安全边界：所有「有 live」的用例都用 fake hub（只回 HTTP，不起真 pi），且要么 --dry-run、
// 要么在「拒绝」分支结束；绝不真停/真起本机 hub。live=0 + --yes 的情形也只验证
// 「闸门放行」的纯函数，不跑真 restart（它会在 temp 目录 spawn 一个实例，没必要）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const BIN = path.join(ROOT, "bin", "pi-hub.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-cli-restart-"));
const CONFIG = path.join(tmp, "config");
fs.mkdirSync(CONFIG, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(CONFIG, "token"), "test-token\n", { mode: 0o600 });

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

/** fake hub：只实现 CLI 闸门与 status 用到的两个 GET。 */
function startFakeHub({ live = [], health = {} } = {}) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const send = (status, body) => {
      const text = JSON.stringify(body);
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    };
    if (url.pathname === "/v1/health") {
      return send(200, { ok: true, version: "9.9.9", liveSessions: live.length, sessionLock: "owner", startedAt: "2026-12-11T00:00:00.000Z", listen: { host: "127.0.0.1", port: server.address().port }, ...health });
    }
    if (url.pathname === "/v1/sessions") {
      return send(200, { sessions: live.map((s) => ({ id: s.id, name: s.name, preview: null, live: true, status: s.streaming ? "running" : "idle" })), total: live.length, truncated: false });
    }
    if (url.pathname === "/v1/update") return send(200, { server: { latest: null, currentNotes: null, newer: [] } });
    return send(404, { error: { message: "no route", code: "no_route" } });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

function runCli(args, { env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: tmp,
      env: { ...process.env, PI_HUB_CONFIG_DIR: CONFIG, PI_HUB_UPLOAD_DIR: path.join(tmp, "uploads"), PI_HUB_NO_SYSTEMD: "1", ...env },
      stdio: ["ignore", "pipe", "pipe"], // stdin 不是 TTY（与 CI/脚本一致）
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.stdout.on("data", (b) => (out += b));
    child.stderr.on("data", (b) => (err += b));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out, err, text: `${out}${err}` });
    });
  });
}

// ---------- 0) 纯函数矩阵（不做 I/O） ----------
const { planLiveGuard, liveSessionLines, liveSessionLabel, resolveResumeFlag, resolveResumeSelection, printVersionSkew } = await import("../src/cli/shared.mjs");
check("planLiveGuard live=0 → proceed", planLiveGuard({ liveCount: 0, isTTY: false }) === "proceed");
check("planLiveGuard live>0 + TTY → ask", planLiveGuard({ liveCount: 2, isTTY: true }) === "ask");
check("planLiveGuard live>0 + 非 TTY → refuse", planLiveGuard({ liveCount: 2, isTTY: false }) === "refuse");
check("planLiveGuard --yes → proceed", planLiveGuard({ liveCount: 2, isTTY: false, yes: true }) === "proceed");
check("planLiveGuard --dry-run → proceed", planLiveGuard({ liveCount: 2, isTTY: false, dryRun: true }) === "proceed");
check("liveSessionLabel 标题回退 + 短 id", liveSessionLabel({ id: "abcdef123456", name: "标题\n第二行" }).id === "abcdef12" && liveSessionLabel({ id: "abcdef123456", name: "标题\n第二行" }).title === "标题");
check("liveSessionLines 截断并给「还有 N 个」", (() => { const rows = Array.from({ length: 9 }, (_, i) => ({ id: `s${i}`, name: `t${i}` })); const lines = liveSessionLines(rows, { limit: 6 }); return lines.length === 7 && lines[6].includes("还有 3 个"); })());
const ctxHas = (...on) => ({ has: (flag) => on.includes(flag) });
check("resolveResumeFlag 默认 undefined", resolveResumeFlag(ctxHas()).value === undefined);
check("resolveResumeFlag --resume → true", resolveResumeFlag(ctxHas("--resume")).value === true);
check("resolveResumeFlag --no-resume → false", resolveResumeFlag(ctxHas("--no-resume")).value === false);
check("resolveResumeFlag 两个同给 → error", Boolean(resolveResumeFlag(ctxHas("--resume", "--no-resume")).error));
{
  const rows = [{ id: "aaaaaaaa1111" }, { id: "bbbbbbbb2222" }, { id: "cccccccc3333" }];
  check("liveSessionLines 默认不截断：11 个会话全部列出（无「还有 N 个」）", (() => {
    const list = Array.from({ length: 11 }, (_, i) => ({ id: `s${i}` }));
    const lines = liveSessionLines(list);
    return lines.length === 11 && lines.every((line) => !line.includes("还有"));
  })());
  const only = resolveResumeSelection(["--resume-sessions", "aaaaaaaa,bbbb"], rows);
  check("resolveResumeSelection：前缀/完整 id 白名单", JSON.stringify(only.resumeSessions) === JSON.stringify(["aaaaaaaa1111", "bbbbbbbb2222"]), JSON.stringify(only));
  const skip = resolveResumeSelection(["--skip-sessions=cccc"], rows);
  check("resolveResumeSelection：黑名单得到其余 id", JSON.stringify(skip.resumeSessions) === JSON.stringify(["aaaaaaaa1111", "bbbbbbbb2222"]), JSON.stringify(skip));
  const prompted = resolveResumeSelection(["--resume-sessions", "aaaa", "--resume-prompt", "请继续任务"], rows);
  check("resolveResumeSelection：--resume-prompt 只映射到选中会话", JSON.stringify(prompted.resumePrompts) === JSON.stringify({ aaaaaaaa1111: "请继续任务" }), JSON.stringify(prompted));
  check("resolveResumeSelection：未知 id 报错", /找不到会话/.test(resolveResumeSelection(["--resume-sessions", "deadbeef"], rows).error ?? ""));
  check("resolveResumeSelection：白/黑名单同给报错", /不能同时给/.test(resolveResumeSelection(["--resume-sessions", "aaaa", "--skip-sessions", "bbbb"], rows).error ?? ""));
}

// ---------- 1) 版本错配行（K1） ----------
{
  const lines = [];
  printVersionSkew({ ok: true, version: "1.0.0", installedVersion: "1.0.0", versionSkew: false }, { out: { log: (s) => lines.push(s) } });
  check("版本一致：只有一行 进程/磁盘", lines.length === 1 && lines[0].includes("进程 v1.0.0 / 磁盘 v1.0.0") && !lines[0].includes("⚠"));
  lines.length = 0;
  printVersionSkew({ ok: true, version: "1.0.0", installedVersion: "1.1.0", versionSkew: true, webAssetsSkew: true }, { out: { log: (s) => lines.push(s) } });
  check("版本不一致：⚠ + 重启提示 + 资产提示", lines[0].includes("⚠") && lines[0].includes("pi-hub restart") && lines.some((l) => l.includes("web 资产")));
  lines.length = 0;
  printVersionSkew({ ok: true, version: "1.0.0", installedVersion: null, versionSkew: false }, { out: { log: (s) => lines.push(s) } });
  check("磁盘版本读不到：不误报 ⚠", lines.length === 1 && !lines[0].includes("⚠"));
  // 老 hub（<0.27.0）没有 installedVersion 字段：CLI 自己读磁盘版本，仍要把错配亮出来。
  lines.length = 0;
  printVersionSkew({ ok: true, version: "1.0.0" }, { out: { log: (s) => lines.push(s) }, diskVersion: "1.2.0" });
  check(
    "老 hub + 本地磁盘版本 → 打出进程/磁盘与 ⚠",
    lines.length === 1 && lines[0].includes("进程 v1.0.0 / 磁盘 v1.2.0") && lines[0].includes("⚠"),
    lines.join(" | "),
  );
  lines.length = 0;
  printVersionSkew({ ok: true, version: "1.2.0" }, { out: { log: (s) => lines.push(s) }, diskVersion: "1.2.0" });
  check("老 hub + 本地磁盘版本一致 → 无 ⚠", lines.length === 1 && !lines[0].includes("⚠"), lines.join(" | "));
}

// ---------- 2) restart：非 TTY + live>0 → exit 4 ----------
{
  const hub = await startFakeHub({ live: [{ id: "aaaaaaaa1111", name: "会话甲", streaming: true }, { id: "bbbbbbbb2222", name: "会话乙" }] });
  try {
    const r = await runCli(["restart", "--port", String(hub.port)]);
    check("restart live>0 非 TTY → exit 4", r.code === 4, `code=${r.code}`);
    check("stderr 列出两个会话 + --yes 提示", r.err.includes("会话甲") && r.err.includes("会话乙") && r.err.includes("--yes") && r.err.includes("正在生成"), r.err.slice(0, 160));
    const dry = await runCli(["restart", "--port", String(hub.port), "--dry-run"]);
    check("restart --dry-run live>0 → exit 0 且打印清单", dry.code === 0 && dry.out.includes("会打断 2 个活跃会话") && dry.out.includes("会话甲"), `code=${dry.code}`);
    check("--dry-run 打印「是否恢复」开关说明", dry.out.includes("settings.json"));
    const both = await runCli(["restart", "--port", String(hub.port), "--resume", "--no-resume", "--dry-run"]);
    check("--resume 与 --no-resume 同给 → exit 1", both.code === 1 && both.err.includes("不能同时给"), `code=${both.code}`);
  } finally {
    hub.server.close();
  }
}

// ---------- 3) stop：非 TTY + live>0 → exit 4；live=0 → 走到「没有临时实例」 ----------
{
  const hub = await startFakeHub({ live: [{ id: "cccccccc3333", name: "会话丙" }] });
  try {
    const r = await runCli(["stop", "--port", String(hub.port)]);
    check("stop live>0 非 TTY → exit 4", r.code === 4, `code=${r.code}`);
    check("stop stderr 提到「停止不是重启」的恢复语义", r.err.includes("停止不是重启"), r.err.slice(0, 120));
    const dry = await runCli(["stop", "--port", String(hub.port), "--dry-run"]);
    check("stop --dry-run → exit 0 零信号", dry.code === 0 && dry.out.includes("没有向任何进程发信号"), `code=${dry.code}`);
  } finally {
    hub.server.close();
  }
  const empty = await startFakeHub({ live: [] });
  try {
    const r = await runCli(["stop", "--port", String(empty.port), "--yes"]);
    check("stop live=0 --yes → 越过闸门（没有 pidfile ⇒ exit 1 说人话）", r.code === 1 && r.text.includes("没有临时实例"), `code=${r.code}`);
  } finally {
    empty.server.close();
  }
}

// ---------- 4) status：版本行（K1） ----------
{
  const hub = await startFakeHub({ live: [], health: { version: "1.0.0", installedVersion: "1.2.0", versionSkew: true, webAssetsVersion: "a", webAssetsSkew: false } });
  try {
    const r = await runCli(["status", "--port", String(hub.port)]);
    check("status 打出「进程 / 磁盘」+ ⚠", r.out.includes("进程 v1.0.0 / 磁盘 v1.2.0") && r.out.includes("⚠"), r.out.split("\n").filter((l) => l.includes("版本")).join(" | "));
    const json = await runCli(["status", "--port", String(hub.port), "--json"]);
    const body = JSON.parse(json.out || "{}");
    check("status --json 带 K1 字段", body.health?.installedVersion === "1.2.0" && body.health?.versionSkew === true && body.health?.webAssetsSkew === false, JSON.stringify(body.health ?? {}).slice(0, 160));
  } finally {
    hub.server.close();
  }
}

// ---------- 5) update --check：不因 hub 不在线而失败 ----------
{
  const r = await runCli(["update", "--check"], { env: { PI_HUB_UPDATE_CMD: "true" } });
  check("update --check 不在线也不崩（0/1/2 均合法）", [0, 1, 2].includes(r.code), `code=${r.code}`);
}

console.log(`\nCLI-RESTART-GUARD: ${failures === 0 ? "OK" : `FAIL (${failures})`}`);
process.exit(failures === 0 ? 0 : 1);
