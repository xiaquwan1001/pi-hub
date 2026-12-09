#!/usr/bin/env node
/**
 * 命令面单测（PLAN §2 契约 A）：`pi-hub -h/-v` 与 unknown 兜底的口径，
 * 以及 internal 的 serve / boot「可执行但不进帮助」。
 *
 * 只 spawn `bin/pi-hub.mjs`，不 spawn 真 pi；配置目录用临时目录隔离。
 * 退出码：0=全过 1=有失败。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { COMMAND_NAMES } from "../src/help-text.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const BIN = path.join(ROOT, "bin", "pi-hub.mjs");
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-help-"));

/** 对外命令面（PLAN §2.1，与 gate 的 PUBLIC_EXPECTED 逐字一致）。 */
const PUBLIC_EXPECTED = ["install", "restart", "start", "status", "stop", "token", "uninstall", "update", "web"];
/** 被删的旧名/别名（PLAN §2.3）：必须 exit 2 + unknown command。 */
const REMOVED = [
  "auth",
  "pair",
  "pair-code",
  "devices",
  "doctor",
  "listen",
  "settings",
  "sessions",
  "web-sessions",
  "totp",
  "tutorial",
  "changelog",
  "web-login",
  "server",
  "service",
  "sessions-index",
];
/** help 版面里不许出现的旧命令词（-h 输出 grep，和 gate A6 同一张表）。 */
const HELP_FORBIDDEN = ["pair-code", "devices", "doctor", "listen", "settings", "web-sessions", "totp", "tutorial", "changelog", "web-login"];

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

function runCli(args, { env = {}, until = null } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: tmp,
      env: { ...process.env, PI_HUB_CONFIG_DIR: path.join(tmp, "cfg"), ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    let settled = false;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, signal, out, err });
    };
    const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
    child.stdout.on("data", (b) => {
      out += b;
      if (until && out.includes(until)) child.kill("SIGTERM");
    });
    child.stderr.on("data", (b) => (err += b));
    child.on("close", finish);
  });
}

async function occupy() {
  const server = http.createServer((req, res) => res.writeHead(404).end());
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        port,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

try {
  // ---------- 1. COMMAND_NAMES 就是那 9 条 ----------
  {
    const got = COMMAND_NAMES.slice().sort();
    check("COMMAND_NAMES 正好是 9 条对外命令", JSON.stringify(got) === JSON.stringify(PUBLIC_EXPECTED), got.join(" "));
    check("COMMAND_NAMES 不含 internal（serve/boot）", !got.includes("serve") && !got.includes("boot"));
    check("COMMAND_NAMES 不含被删旧名", REMOVED.every((name) => !got.includes(name)));
  }

  // ---------- 2. -h：列全 9 条、不出现被删命令 ----------
  {
    const res = await runCli(["-h"]);
    check("-h 退出码 0", res.code === 0, String(res.code));
    check(
      "-h 逐条列出对外命令",
      PUBLIC_EXPECTED.every((name) => new RegExp(`^  ${name} `, "m").test(res.out)),
      res.out.split("\n").filter((l) => /^  [a-z]/.test(l)).map((l) => l.trim().split(/\s/)[0]).join(","),
    );
    const hits = HELP_FORBIDDEN.filter((word) => new RegExp(`(^|[^a-z-])${word}([^a-z-]|$)`).test(res.out));
    check("-h 不再提到任何被删命令", hits.length === 0, hits.join(","));
    check("-h 给三种场景", /本机自用/.test(res.out) && /局域网手机连/.test(res.out) && /外网安全接入/.test(res.out));
    check("-h 的优先级段用 install --host/--port 讲长期设置", /install --host\/--port/.test(res.out) && /--host\/--port > PI_HUB_HOST\/PI_HUB_PORT/.test(res.out));
    check("-h 带版本号", res.out.includes(`pi-hub ${VERSION}`));
  }

  // ---------- 3. -v / --version：版本 + 本文件绝对路径 + node ----------
  for (const flag of ["-v", "--version"]) {
    const res = await runCli([flag]);
    check(`${flag} 退出码 0 且首行 pi-hub ${VERSION}`, res.code === 0 && res.out.split("\n")[0] === `pi-hub ${VERSION}`, res.out.trim().split("\n")[0]);
    check(`${flag} 含本文件绝对路径`, res.out.includes(BIN), res.out.trim().replace(/\n/g, " | "));
    check(`${flag} 含 node 版本与 node 可执行路径`, new RegExp(`^node\\s+${process.version.replace(/\./g, "\\.")} \\(.+node(\\.exe)?\\)$`, "m").test(res.out), res.out.trim().replace(/\n/g, " | "));
  }

  // ---------- 4. 被删命令：exit 2 + unknown command ----------
  for (const name of REMOVED) {
    const res = await runCli([name]);
    check(`旧命令 ${name} → exit 2 + unknown`, res.code === 2 && res.err.includes(`unknown command: ${name}`), `${res.code} ${res.err.trim().split("\n")[0]}`);
  }

  // ---------- 5. unknown 的编辑距离建议只来自对外命令 ----------
  {
    const good = await runCli(["statu"]);
    check("笔误 statu 建议到 pi-hub status（对外命令）", /可能是想 `pi-hub status`/.test(good.err), good.err.trim().split("\n").slice(0, 2).join(" | "));
    const oldName = await runCli(["docto"]);
    check("笔误 docto 不会被建议到已删的 doctor", oldName.code === 2 && !/pi-hub doctor/.test(oldName.err), oldName.err.trim().split("\n").slice(0, 2).join(" | "));
    const served = await runCli(["serv"]);
    check("笔误 serv 不会被建议到 internal serve", served.code === 2 && !/pi-hub serve/.test(served.err), served.err.trim().split("\n").slice(0, 2).join(" | "));
    const usage = good.err.split("\n").find((l) => l.startsWith("usage: pi-hub [")) ?? "";
    const listed = (usage.match(/\[([^\]]*)\]/)?.[1] ?? "").split("|").sort();
    check("unknown 的 usage 只列对外命令", JSON.stringify(listed) === JSON.stringify(PUBLIC_EXPECTED), usage);
  }

  // ---------- 5b. --port 缺值 / 越界：exit 2，不打 NaN 伪地址 ----------
  {
    const missing = await runCli(["status", "--port"]);
    check("status --port 缺值 → exit 2", missing.code === 2 && /--port/.test(missing.err), `${missing.code} ${missing.err.trim().split("\n")[0]}`);
    check("status --port 不打 NaN 伪地址", !/NaN/.test(missing.out + missing.err), (missing.out + missing.err).trim().split("\n")[0]);
    const outOfRange = await runCli(["status", "--port", "99999"]);
    check("status --port 越界 → exit 2", outOfRange.code === 2 && /1\.\.65535/.test(outOfRange.err), `${outOfRange.code} ${outOfRange.err.trim().split("\n")[0]}`);
  }

  // ---------- 5c. 契约 A：显式 --port/--host = 临时实例的口径 ----------
  {
    const start = await runCli(["--help", "start"]);
    check("--help start 讲清临时实例（不碰 systemd 单元）", /临时实例/.test(start.out) && /不碰 systemd 单元/.test(start.out), start.out.split("\n").find((l) => l.includes("临时实例")) ?? "");
    check("--help start 指路 install --port N --host H", /install --port N --host H/.test(start.out));
    check("--help start 不再说「会直接报错」", !/会直接报错/.test(start.out));
    const stop = await runCli(["--help", "stop"]);
    check("--help stop 讲清 --port 只停临时实例", /临时实例/.test(stop.out) && /不带 --port/.test(stop.out));
    const restart = await runCli(["--help", "restart"]);
    check("--help restart 讲清 --port 只重启临时实例", /临时实例/.test(restart.out) && /install --port N --host H/.test(restart.out));
    const general = await runCli(["-h"]);
    check("-h 的地址段讲清临时实例 vs install", /临时实例/.test(general.out) && /install --host\/--port/.test(general.out));
  }

  // ---------- 6. internal：没有对外帮助，但照常可执行 ----------
  for (const name of ["serve", "boot"]) {
    const help = await runCli(["--help", name]);
    check(`--help ${name}：不给对外帮助（exit 2）`, help.code === 2 && /没有这个命令的帮助/.test(help.err), `${help.code} ${help.err.trim().split("\n")[0]}`);
    const bare = await runCli([name, "--help"]);
    check(`${name} --help 同样不给文案`, bare.code === 2 && /没有这个命令的帮助/.test(bare.err), `${bare.code} ${bare.err.trim().split("\n")[0]}`);
  }
  {
    const res = await runCli(["boot", "--json", "--config", path.join(tmp, "boot-missing.json")]);
    check("internal boot 可执行（缺配置也不报 unknown）", res.code === 0 && !/unknown command/.test(res.err), `${res.code} ${res.err.trim().split("\n")[0]}`);
    check("boot 首行 stderr 标明 internal", /（internal：给 systemd 用，日常请用 pi-hub start）/.test(res.err.split("\n")[0]), res.err.split("\n")[0]);
  }
  {
    const holder = await occupy();
    const port = holder.port;
    await holder.close();
    const res = await runCli(["serve", "--port", String(port), "--host", "127.0.0.1"], { until: "pi-hub listening on" });
    check("internal serve 可执行（出现 banner）", /pi-hub listening on/.test(res.out), res.out.trim().split("\n")[0]);
    check("serve 首行 stderr 标明 internal", /（internal：给 systemd 用，日常请用 pi-hub start）/.test(res.err.split("\n")[0]), res.err.split("\n")[0]);
  }
} catch (err) {
  failures += 1;
  console.error(`FAIL 测试自身异常：${err.stack ?? err.message}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures === 0 ? "help-surface: OK" : `help-surface: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
