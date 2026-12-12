#!/usr/bin/env node
// decouple-r2 / bugfix：`pi-hub stop|restart` 的交互确认（TTY 提问）回归。
//
// 2026-12-12 现场：`pi-hub stop` 在有活跃会话的 TTY 里直接
// `ReferenceError: readline is not defined`（shared.mjs 用了 readline 却没 import），
// 用户看到整段栈、也不知道怎么关。此前所有用例的 stdin 都不是 TTY（走 refuse 分支），
// 提问函数从未被执行，所以门禁全绿。
//
// 本测试不打 PTY：`readline.createInterface` 对 pipe stdin 同样工作，直接起子进程喂 "y\n"
// 就能执行**真** askLine；再注入抛错的 ask 验证「读不到确认时不执行、并告诉用户 --yes」。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

const ROOT = path.resolve(import.meta.dirname, "..");
const BIN = path.join(ROOT, "bin", "pi-hub.mjs");
const SHARED = pathToFileURL(path.join(ROOT, "src", "cli", "shared.mjs")).href;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-cli-ask-"));
const CONFIG = path.join(tmp, "config");
fs.mkdirSync(CONFIG, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(CONFIG, "token"), "test-token\n", { mode: 0o600 });

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

function startFakeHub({ live = 2 } = {}) {
  const rows = Array.from({ length: live }, (_, i) => ({ id: `aaaaaaaa${i}`, name: `会话${i}`, live: true, status: "idle" }));
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const send = (body) => {
      const text = JSON.stringify(body);
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    };
    if (url.pathname === "/v1/health") return send({ ok: true, version: "9.9.9", liveSessions: live, listen: { host: "127.0.0.1", port: server.address().port } });
    if (url.pathname === "/v1/sessions") return send({ sessions: rows, total: rows.length, truncated: false });
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "no route", code: "no_route" } }));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })));
}

/** 起一个会执行真 askLine 的子进程；stdin 由调用方喂。 */
function askInChild(input, { timeoutMs = 10_000 } = {}) {
  const src = `import { askLine } from ${JSON.stringify(SHARED)};\nconst a = await askLine("继续？[y/N] ");\nconsole.log("ANSWER:" + JSON.stringify(a));`;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", src], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (b) => (out += b));
    child.stderr.on("data", (b) => (err += b));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
    if (input === null) child.stdin.end();
    else child.stdin.end(input);
  });
}

function runCli(args, { env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: tmp,
      env: { ...process.env, PI_HUB_CONFIG_DIR: CONFIG, PI_HUB_UPLOAD_DIR: path.join(tmp, "uploads"), PI_HUB_NO_SYSTEMD: "1", ...env },
      stdio: ["ignore", "pipe", "pipe"], // 非 TTY：走 refuse 分支，或由 --yes 放行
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

try {
  // ---------- 1) 题面回归：shared.mjs 必须用 promises 版 readline ----------
  const sharedSrc = fs.readFileSync(path.join(ROOT, "src", "cli", "shared.mjs"), "utf8");
  check("shared.mjs import 了 node:readline/promises", /from\s+["']node:readline\/promises["']/.test(sharedSrc));
  check("shared.mjs 用 import 进来的 createInterface（不再写裸 readline.createInterface）", /\bcreateInterface\(/.test(sharedSrc) && !/\breadline\.createInterface/.test(sharedSrc));

  // ---------- 2) 真 askLine：喂 y / n / EOF ----------
  const yes = await askInChild("y\n");
  check("askLine 喂 y → 返回 'y'（不再 ReferenceError）", yes.code === 0 && yes.out.includes('ANSWER:"y"') && !/ReferenceError/.test(yes.err), `${yes.code} ${yes.err.slice(0, 120)}`);
  const no = await askInChild("n\n");
  check("askLine 喂 n → 返回 'n'", no.code === 0 && no.out.includes('ANSWER:"n"'));
  const eof = await askInChild(null);
  check("askLine 遇 EOF → 返回空串且不挂起", eof.code === 0 && eof.out.includes('ANSWER:""'), `${eof.code}`);

  // ---------- 3) confirmLiveGuard：提问抛错 = 不执行 + 告诉用户 --yes ----------
  const { confirmLiveGuard, planLiveGuard } = await import(SHARED);
  const hub = await startFakeHub({ live: 2 });
  try {
    const logs = [];
    const errors = [];
    const out = { log: (s) => logs.push(s), error: (s) => errors.push(s) };
    const ctx = { has: () => false };
    const r = await confirmLiveGuard(ctx, {
      action: "停止",
      port: hub.port,
      token: "test-token",
      out,
      isTTY: true,
      ask: async () => {
        throw new Error("终端炸了");
      },
    });
    check("ask 抛错 → proceed=false + code=4（默认不执行破坏性动作）", r.proceed === false && r.code === 4, JSON.stringify(r));
    const errText = errors.join("\n");
    check("ask 抛错 → stderr 给 --yes / --dry-run / status 出路", errText.includes("--yes") && errText.includes("--dry-run") && errText.includes("pi-hub status"), errText.slice(0, 200));
    check("ask 抛错 → 不在 stderr 甩栈（无 at ... 行）", !/\n\s+at .+\(/.test(errText), errText.slice(0, 200));
    check("ask 抛错 → 已打印会打断的会话清单", logs.some((l) => l.includes("会打断 2 个活跃会话")) && logs.some((l) => l.includes("会话0")));

    // 问答矩阵：y 放行 / n 取消
    const yesGuard = await confirmLiveGuard(ctx, { action: "停止", port: hub.port, token: "test-token", out, isTTY: true, ask: async () => "y" });
    check("ask 答 y → proceed=true", yesGuard.proceed === true);
    const noGuard = await confirmLiveGuard(ctx, { action: "停止", port: hub.port, token: "test-token", out, isTTY: true, ask: async () => "n" });
    check("ask 答 n → proceed=false + code=1 + 已取消", noGuard.proceed === false && noGuard.code === 1 && logs.some((l) => l.includes("已取消")));
    check("planLiveGuard 非 TTY 仍 refuse（既有语义不变）", planLiveGuard({ liveCount: 1, isTTY: false }) === "refuse");
  } finally {
    hub.server.close();
  }

  // ---------- 4) CLI 兜底：--yes 绕开提问；错误信息不再只有栈 ----------
  // 用一个没人监听的高位端口 + --port（只认 pidfile）⇒ 绝不碰本机 hub。
  const deadPort = String(45000 + Math.floor(Math.random() * 1000));
  const cli = await runCli(["stop", "--port", deadPort, "--yes"]);
  check("stop --yes 不再抛 ReferenceError", !/ReferenceError/.test(cli.text), cli.text.slice(0, 160));
  if (process.platform === "win32") {
    // Windows 的 pidfile/进程探测口径与 POSIX 不同：这里只要求「不崩 + 有可读结论」，不锁具体文案。
    check("stop --yes 走到停止逻辑（Windows：不锁不存在实例文案）", cli.code !== 0 && cli.text.trim().length > 0, `code=${cli.code}`);
  } else {
    check("stop --yes 走到停止逻辑并解释没有临时实例", cli.code === 1 && cli.text.includes("没有临时实例") && cli.text.includes("pi-hub start --port"), `code=${cli.code} ${cli.text.slice(0, 200)}`);
  }

  // 错误兜底：PI_HUB_DEBUG 默认不刷栈，但一定有一条「下一步」。
  const badPort = await runCli(["stop", "--port", "not-a-port"]);
  check("参数错误有可执行提示（不以栈结尾）", badPort.code !== 0 && !/\n\s+at .+\(/.test(badPort.err), badPort.err.slice(0, 160));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures ? `FAILED ${failures}` : "cli-ask-guard: OK");
process.exit(failures ? 1 : 0);
