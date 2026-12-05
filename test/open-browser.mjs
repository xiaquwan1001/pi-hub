#!/usr/bin/env node
// 纯单测：浏览器 opener 的平台选择与 argv 拼接（`pi-hub web` 唯一与平台强相关的部分）。
// 不 spawn、不联网 —— 真正打开浏览器的行为由 gate 里的实跑步骤覆盖。
import assert from "node:assert/strict";
import { openerArgs, openerFor } from "../src/open-browser.mjs";

let pass = 0;
function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`ok ${name}`);
  } catch (err) {
    console.log(`FAIL ${name}: ${err.message}`);
    process.exitCode = 1;
  }
}

check("linux → xdg-open", () => {
  assert.deepEqual(openerFor("linux"), { command: "xdg-open", args: [] });
  assert.deepEqual(openerArgs("http://127.0.0.1:6768/#code=ABCD-EFGH", "linux"), [
    "http://127.0.0.1:6768/#code=ABCD-EFGH",
  ]);
});

check("darwin → open", () => {
  assert.deepEqual(openerFor("darwin"), { command: "open", args: [] });
  assert.deepEqual(openerArgs("http://x/#code=A", "darwin"), ["http://x/#code=A"]);
});

check("win32 → cmd /c start 空标题", () => {
  // 空标题必须排在 URL 前面：否则 cmd 把 URL 当窗口标题，浏览器不会打开。
  assert.deepEqual(openerFor("win32"), { command: "cmd", args: ["/c", "start", ""] });
  assert.deepEqual(openerArgs("http://x/#code=A", "win32"), ["/c", "start", "", "http://x/#code=A"]);
});

check("未知平台回落到 xdg-open（终端环境最常见）", () => {
  assert.equal(openerFor("freebsd").command, "xdg-open");
});

check("URL 原样透传，不做引号/转义（argv 直传，不过 shell）", () => {
  const url = "http://[::1]:6768/#code=A B&x=1'\"";
  assert.equal(openerArgs(url, "linux").at(-1), url);
});

console.log(`open-browser: ${pass}/5 ok`);
