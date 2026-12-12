#!/usr/bin/env node
/**
 * Web 首屏真渲染（v0.32.0 事故的回归门）：起真 server（只监听 127.0.0.1:0），用本机无头 Firefox
 * 走 WebDriver BiDi 打开页面，断言「页面真的画出来了」而不是只断言 HTML/模块文件 200。
 *
 * 为什么必须真跑 JS：v0.32.0 拆模块时 `web/panels.js` 的 `bindPanels()` 开头被粘进一段
 * `if (data?.error) {...}`（`data` 不在作用域）⇒ 打开页面就是**纯背景 + 转圈**；而当时所有门
 * （语法/模块图/构建/路由）全绿——静态门看不出「运行时抛 ReferenceError」。
 *
 * 判据（缺一即 FAIL）：
 *   1. 页面加载后 `window.__errs` 为空（error / unhandledrejection 都算）；
 *   2. `#boot` 首帧骨架被 JS 摘掉（`#boot` 节点消失或 hidden）；
 *   3. 登录页在免鉴权模式下不可见，主界面（`#session-list` / 输入栏）可见。
 *
 * 依赖：本机 Firefox（`PI_FIREFOX_BIN` 可覆盖）。缺 Firefox / 起不来 ⇒ 打印 SKIP 并 **exit 77**
 * （SKIP 不是 PASS，规则 30）。
 *
 * 用法：
 *   node test/web-render.mjs            # 正常判据
 *   node test/web-render.mjs --selftest # 阴性控制：把同一段注入 bug 塞回临时 web root，必须判红
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";

const FIREFOX = process.env.PI_FIREFOX_BIN || "/usr/bin/firefox";
const SELFTEST = process.argv.includes("--selftest");
const REQUESTED_TIMEOUT = Number(process.env.PI_HUB_RENDER_TIMEOUT_MS || 20000) || 20000;

let failures = 0;
let skips = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const skip = (name, detail = "") => {
  skips++;
  console.log(`SKIP ${name}${detail ? ` — ${detail}` : ""}`);
};

const tmpRoots = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}
function cleanup() {
  for (const dir of tmpRoots) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}
process.on("exit", cleanup);

/** 一个空闲端口（BiDi 调试口）。 */
function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

/**
 * 打开 url，返回页面观测结果：
 * `{ ok, errors: string[], boot: "absent"|"hidden"|"visible", login: "...", main: "..." }`
 * 出错抛异常，由调用方折成 FAIL。
 */
async function render(url, { waitMs = 6000 } = {}) {
  const profile = tempDir("pi-hub-render-profile-");
  fs.writeFileSync(
    path.join(profile, "user.js"),
    [
      'user_pref("browser.shell.checkDefaultBrowser", false);',
      'user_pref("toolkit.telemetry.enabled", false);',
      'user_pref("network.proxy.type", 0);',
      'user_pref("browser.startup.page", 0);',
    ].join("\n") + "\n",
  );
  const port = await freePort();
  const ff = spawn(FIREFOX, ["-headless", "-no-remote", "-profile", profile, "--remote-debugging-port", String(port)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const kill = () => {
    try {
      if (ff.exitCode === null) ff.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  };
  try {
    let wsUrl = null;
    const sniff = (d) => {
      const m = d.toString().match(/ws:\/\/\S+/);
      if (m && !wsUrl) wsUrl = m[0];
    };
    ff.stdout.on("data", sniff);
    ff.stderr.on("data", sniff);
    const started = Date.now();
    while (!wsUrl && Date.now() - started < 15000) {
      await new Promise((r) => setTimeout(r, 150));
      if (ff.exitCode !== null) throw new Error(`firefox 提前退出（code ${ff.exitCode}）`);
    }
    if (!wsUrl) throw new Error("firefox 没有暴露 BiDi 端点");

    const ws = new WebSocket(`${wsUrl}/session`);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", () => reject(new Error(`BiDi WebSocket 连接失败：${wsUrl}`)), { once: true });
    });

    let nextId = 1;
    const pending = new Map();
    const logs = [];
    ws.addEventListener("message", (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.type === "success") p.resolve(msg.result);
        else p.reject(new Error(`${p.method} 失败：${JSON.stringify(msg.error ?? msg)}`));
        return;
      }
      if (msg.type === "event" && msg.method === "log.entryAdded" && msg.params?.level === "error") {
        logs.push(msg.params.text);
      }
    });
    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => reject(new Error(`等待 ${method} 超时`)), REQUESTED_TIMEOUT);
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
          method,
        });
        ws.send(JSON.stringify({ id, method, params }));
      });

    await send("session.new", { capabilities: {} });
    await send("session.subscribe", { events: ["log.entryAdded"] });
    // 在页面脚本之前装捕获器：uncaught error / unhandledrejection 都记进 window.__errs。
    await send("script.addPreloadScript", {
      functionDeclaration: `() => {
        window.__errs = [];
        addEventListener("error", (e) => window.__errs.push("ERR " + e.message + " @ " + (e.filename || "") + ":" + e.lineno + ":" + e.colno + "\\n" + (e.error && e.error.stack ? e.error.stack : "")));
        addEventListener("unhandledrejection", (e) => window.__errs.push("REJ " + (e.reason && e.reason.stack ? e.reason.stack : String(e.reason))));
      }`,
    });
    const tree = await send("browsingContext.getTree", {});
    const context = tree.contexts[0].context;
    await send("browsingContext.navigate", { context, url, wait: "complete" });
    await new Promise((r) => setTimeout(r, waitMs));

    const evaluate = async (expression) => {
      const res = await send("script.evaluate", {
        expression,
        target: { context },
        awaitPromise: true,
        resultOwnership: "none",
      });
      if (res?.type === "exception") throw new Error(`页面求值异常：${res.exceptionDetails?.text ?? "?"}`);
      return res?.result?.value;
    };
    const state = async (id) =>
      evaluate(
        `(() => { const el = document.getElementById(${JSON.stringify(id)}); return el ? (el.hidden || !el.isConnected ? "hidden" : "visible") : "absent"; })()`,
      );

    const errors = JSON.parse((await evaluate("JSON.stringify(window.__errs || [])")) || "[]");
    const result = {
      errors: [...errors, ...logs],
      boot: await state("boot"),
      login: await state("login"),
      sessions: await state("session-list"),
      composer: await state("composer"),
      title: await evaluate("document.title"),
      hasLoginForm: await evaluate("!!document.getElementById('login-form')"),
      bodyLen: await evaluate("document.body ? document.body.innerText.length : 0"),
    };
    ws.close();
    return result;
  } finally {
    kill();
  }
}

/** 判据：免鉴权页面应当「无脚本错误 + 骨架已摘 + 主界面可见」；返回问题列表。 */
function judge(obs) {
  const problems = [];
  if (obs.errors.length) problems.push(`页面报错 ${obs.errors.length} 条：${obs.errors[0].split("\n")[0]}`);
  if (obs.boot === "visible") problems.push("#boot 首帧骨架没被摘掉（JS 没跑完）");
  if (obs.login === "visible") problems.push("免鉴权模式却停在登录页");
  if (obs.sessions !== "visible" && obs.composer !== "visible") {
    problems.push(`主界面不可见（session-list=${obs.sessions} composer=${obs.composer}）`);
  }
  if (!obs.bodyLen) problems.push("页面正文为空");
  return problems;
}

// --------------------------------------------------------------- 起真 server
const cfg = tempDir("pi-hub-render-cfg-");
process.env.PI_HUB_CONFIG_DIR = cfg;
process.env.PI_HUB_NO_AUTH = "1";
delete process.env.PI_HUB_TLS_CERT;
delete process.env.PI_HUB_TLS_KEY;

// 阴性控制：把 v0.32.0 的那段注入 bug 塞进临时 web root，检查必须判红。
let webRootForRun = null;
if (SELFTEST) {
  const { DIST_ROOT } = await import("../src/static.mjs");
  const doctored = tempDir("pi-hub-render-doctored-");
  fs.cpSync(DIST_ROOT, doctored, { recursive: true });
  const panels = path.join(doctored, "panels.js");
  const src = fs.readFileSync(panels, "utf8");
  fs.writeFileSync(panels, src.replace("export function bindPanels() {", "export function bindPanels() {\n    if (data?.error) {\n      toast('检查失败');\n      return;\n    }"));
  webRootForRun = doctored;
  process.env.PI_HUB_WEB_ROOT = doctored;
}

const { createHubServer } = await import("../src/server.mjs");
const hub = createHubServer({});
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}/`;

if (!fs.existsSync(FIREFOX)) {
  skip("web-render（缺 Firefox）", `找不到 ${FIREFOX}；装 firefox 或设 PI_FIREFOX_BIN`);
} else {
  let obs = null;
  let error = "";
  try {
    obs = await render(base, { waitMs: SELFTEST ? 5000 : 6000 });
  } catch (err) {
    error = err.message;
  }
  if (!obs) {
    skip("web-render（Firefox 起不来/驱动失败）", error);
  } else if (SELFTEST) {
    const problems = judge(obs);
    check(
      "selftest：注入 `data` 未定义 ⇒ 必须判红",
      problems.length > 0,
      problems.length ? problems[0] : `观测：${JSON.stringify({ errors: obs.errors, boot: obs.boot, bodyLen: obs.bodyLen })}`,
    );
    check("selftest：注入后仍能拿到页面（不是驱动坏了才判红）", obs.title === "pi hub" && obs.bodyLen >= 0);
  } else {
    const problems = judge(obs);
    for (const p of problems) check(`web 首屏：${p}`, false);
    check(
      "web 首屏可渲染（无脚本错误 + 骨架已摘 + 主界面可见）",
      problems.length === 0,
      problems.length ? "" : `title=${obs.title} boot=${obs.boot} login=${obs.login} sessions=${obs.sessions} 正文 ${obs.bodyLen} 字`,
    );
  }
}

await hub.close();

if (failures > 0) {
  console.log(`[web-render] FAIL（${failures} 条）`);
  process.exit(1);
}
if (skips > 0) {
  console.log(`[web-render] SKIP（${skips} 条；环境前提缺失，rc=77 不是通过）`);
  process.exit(77);
}
console.log("[web-render] PASS");
process.exit(0);
