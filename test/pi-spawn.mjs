#!/usr/bin/env node
// 纯单测：pi-spawn 的跨平台启动/终止口径。不 spawn pi、不联网；
// Windows 分支只喂假 platform，所以这个文件在 Linux CI 上也能验证 Windows 的行为。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { killChildTree, piSpawnSpec, quoteCmdArg } from "../src/pi-spawn.mjs";

let failures = 0;
const check = (name, fn) => {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (err) {
    failures += 1;
    console.log(`FAIL ${name} — ${err.message}`);
  }
};

check("quoteCmdArg: 裸参数原样", () => {
  assert.equal(quoteCmdArg("--mode"), "--mode");
  assert.equal(quoteCmdArg("rpc"), "rpc");
  assert.equal(quoteCmdArg(0), "0");
});

check("quoteCmdArg: 空串加引号", () => {
  assert.equal(quoteCmdArg(""), '""');
});

check("quoteCmdArg: 空格/元字符整段加引号", () => {
  assert.equal(quoteCmdArg("a b"), '"a b"');
  assert.equal(quoteCmdArg("a&b"), '"a&b"');
  assert.equal(quoteCmdArg("a|b"), '"a|b"');
  assert.equal(quoteCmdArg("a>b"), '"a>b"');
  assert.equal(quoteCmdArg("a(b)"), '"a(b)"');
});

check("quoteCmdArg: 内嵌双引号按 MSVCRT 规则转义", () => {
  assert.equal(quoteCmdArg('say "hi"'), '"say \\"hi\\""');
});

check("quoteCmdArg: 行尾反斜杠翻倍（否则会转义收尾引号）", () => {
  assert.equal(quoteCmdArg("C:\\dir with space\\"), '"C:\\dir with space\\\\"');
});

check("piSpawnSpec: POSIX 直连、不经 shell", () => {
  const spec = piSpawnSpec("pi", ["--mode", "rpc"], { platform: "linux" });
  assert.deepEqual(spec, { file: "pi", args: ["--mode", "rpc"], options: {}, viaShell: false });
});

check("piSpawnSpec: Windows 裸命令名走 cmd.exe /d /s /c", () => {
  const spec = piSpawnSpec("pi", ["--mode", "rpc", "--name", "hello world"], {
    platform: "win32",
    comspec: "C:\\Windows\\system32\\cmd.exe",
  });
  assert.equal(spec.file, "C:\\Windows\\system32\\cmd.exe");
  assert.deepEqual(spec.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(spec.args[3], '"pi --mode rpc --name "hello world""');
  assert.equal(spec.options.windowsVerbatimArguments, true);
  assert.equal(spec.viaShell, true);
});

check("piSpawnSpec: Windows 路径带空格 → /s 形式的外层双引号", () => {
  const spec = piSpawnSpec("C:\\Program Files\\nodejs\\pi.cmd", ["--version"], { platform: "win32" });
  // /s /c 的规范写法：命令本身以一个引号开头时，整行再套一对引号。
  assert.equal(spec.args[3], '""C:\\Program Files\\nodejs\\pi.cmd" --version"');
});

check("piSpawnSpec: 显式 .exe 在 Windows 上直连（不经 shell）", () => {
  const spec = piSpawnSpec("C:\\nodejs\\pi.exe", ["--version"], { platform: "win32" });
  assert.equal(spec.file, "C:\\nodejs\\pi.exe");
  assert.deepEqual(spec.args, ["--version"]);
  assert.equal(spec.viaShell, false);
});

check("piSpawnSpec: 参数强转成字符串（undefined/null 不落成 'undefined'）", () => {
  const spec = piSpawnSpec("pi", [1, "2"], { platform: "linux" });
  assert.deepEqual(spec.args, ["1", "2"]);
});

// killChildTree 的真行为只在 POSIX 上验证（Windows 上要走 taskkill，这里不装 Windows）。
if (process.platform !== "win32") {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  killChildTree(child, { force: true });
  const result = await exited;
  console.log(`${result.signal === "SIGKILL" || result.code !== 0 ? "PASS" : "FAIL"} killChildTree: 子进程被强制终止 — ${JSON.stringify(result)}`);
  if (!(result.signal === "SIGKILL" || result.code !== 0)) failures += 1;
}

console.log(failures ? `PI-SPAWN: ${failures} failure(s)` : "PI-SPAWN: OK");
process.exit(failures ? 1 : 0);
