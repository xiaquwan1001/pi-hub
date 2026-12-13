#!/usr/bin/env node
/**
 * 输入缓冲区按会话隔离的真浏览器回归门（ui-r19 R1）。
 *
 * 用户 2026-12-13 报障：网页版没做到安卓那种「每个会话各留一份输入缓冲区（文字 + 文件）」，
 * 切会话会丢输入。静态门（test/web-ui.mjs）只能证明「代码里有 switchDraft」，
 * 证明不了「切走再切回，文字与附件真的还在、且不在别的会话里」——那需要真 DOM + 真 localStorage。
 *
 * 判据（缺一即 FAIL）：
 *   1. 会话 A 写字 → 切到 B 输入框为空 → 切回 A 文字原样；
 *   2. A 挂图片 + 文件 → 切到 B 看不到（`#attachments` 隐藏、视图为空）→ 切回 A 还在且 chip 真画出来；
 *   3. A 删掉附件不影响 B 那一份（互不覆盖）；
 *   4. 文字落 localStorage（`pihub.draft.<key>`，刷新级保留）；
 *   5. 删会话（dropDraftAttachments）只清那一条，别的会话原样；
 *   6. 新会话窗口的「搬家」（`n:` → `n:<cwd>`）文字与附件都跟着走；
 *   7. 页面无脚本错误（window.__errs 为空）。
 *
 * `--selftest`（阴性控制）：把「切键时还原附件」那一行换成清空视图（= ui-r19 之前的实现），
 * 同一套判据必须判红；红不了说明这组断言恒绿、不算判据（规则 30）。
 *
 * 依赖本机无头 Firefox（`PI_FIREFOX_BIN` 可覆盖）；缺 Firefox / 起不来 ⇒ SKIP 77（不是 PASS）。
 * 用法：node test/web-drafts.mjs [--selftest]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const FIREFOX = process.env.PI_FIREFOX_BIN || "/usr/bin/firefox";
const SELFTEST = process.argv.includes("--selftest");
const EVAL_TIMEOUT_MS = Number(process.env.PI_HUB_DRAFTS_TIMEOUT_MS || 20000) || 20000;

const tmpRoots = [];
const tempDir = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
};
process.on("exit", () => {
  for (const dir of tmpRoots) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

const freePort = () =>
  new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });

/**
 * 页面里的判据（在浏览器上下文跑）：只用公开入口（`switchDraft` / `saveAttachments` /
 * `dropDraftAttachments`）与真实 DOM，不碰 localStorage 的写口。
 * 返回 `{ results: [[name, ok], ...] }`。
 */
const PAGE_CHECK = `(async () => {
  const { state } = await import("/state.js");
  const composer = await import("/composer.js");
  const results = [];
  const check = (name, ok) => results.push([name, !!ok]);
  const input = document.getElementById("prompt");
  const chips = () => document.querySelectorAll("#attachments .chip").length;
  const type = (value) => {
    input.value = value;
    input.dispatchEvent(new Event("input"));
  };
  const reset = () => {
    composer.switchDraft("s:A");
    state.images = [];
    state.docs = [];
    composer.saveAttachments();
    composer.switchDraft("s:B");
    state.images = [];
    state.docs = [];
    composer.saveAttachments();
    composer.switchDraft("n:");
    state.images = [];
    state.docs = [];
    composer.saveAttachments();
  };
  reset();

  // 1) 文字：每个会话一份
  composer.switchDraft("s:A");
  type("甲会话的草稿");
  composer.switchDraft("s:B");
  check("切到 B：输入框是 B 自己的（空）", input.value === "");
  type("乙会话的草稿");
  composer.switchDraft("s:A");
  check("切回 A：文字原样还在", input.value === "甲会话的草稿");
  composer.switchDraft("s:B");
  check("再切到 B：乙自己的字没被 A 覆盖", input.value === "乙会话的草稿");
  check(
    "文字落 localStorage（刷新级保留）",
    localStorage.getItem("pihub.draft.s:A") === "甲会话的草稿" &&
      localStorage.getItem("pihub.draft.s:B") === "乙会话的草稿",
  );

  // 2) 附件：图片 + 文件各跟着会话走
  composer.switchDraft("s:A");
  state.images.push({ type: "image", mimeType: "image/jpeg", data: "AAAA" });
  state.docs.push({ name: "a.pdf", path: "/tmp/up/a.pdf" });
  composer.saveAttachments();
  composer.switchDraft("s:B");
  check(
    "切到 B：看不到 A 的附件（视图空 + #attachments 隐藏）",
    state.images.length === 0 && state.docs.length === 0 && document.getElementById("attachments").hidden === true,
  );
  state.docs.push({ name: "b.pdf", path: "/tmp/up/b.pdf" });
  composer.saveAttachments();
  composer.switchDraft("s:A");
  check(
    "切回 A：图片 + 文件都还在（不串 B 的）",
    state.images.length === 1 && state.docs.length === 1 && state.docs[0]?.path === "/tmp/up/a.pdf",
  );
  check("A 的两个 chip 真画出来了", chips() === 2);

  // 3) 改 A 不影响 B
  state.images.splice(0, 1);
  composer.saveAttachments();
  composer.switchDraft("s:B");
  check("A 删掉图片后，B 的文件原样", state.docs.length === 1 && state.docs[0]?.path === "/tmp/up/b.pdf" && state.images.length === 0);
  composer.switchDraft("s:A");
  check("切回 A：图片确实没了（删除生效，不是缓存）", state.images.length === 0 && state.docs.length === 1);

  // 4) 删会话只清那一条
  composer.dropDraftAttachments("s:A");
  check("删 A 的缓冲区：当前视图立刻空", state.images.length === 0 && state.docs.length === 0);
  composer.switchDraft("s:B");
  check("删 A 不影响 B", state.docs.length === 1 && state.docs[0]?.path === "/tmp/up/b.pdf");
  composer.switchDraft("s:A");
  check("切回 A 不会把删掉的那份捞回来", state.images.length === 0 && state.docs.length === 0);

  // 5) 新会话窗口：选好 cwd 后文字 + 附件一起搬家（会话 ↔ 窗口之间从不搬）
  composer.switchDraft("n:");
  type("还没选工作区的字");
  state.docs.push({ name: "n.pdf", path: "/tmp/up/n.pdf" });
  composer.saveAttachments();
  composer.switchDraft("n:/tmp/proj");
  check("n: → n:<cwd>：文字跟着走", input.value === "还没选工作区的字");
  check("n: → n:<cwd>：附件跟着走", state.docs.length === 1 && state.docs[0]?.path === "/tmp/up/n.pdf");
  composer.switchDraft("s:B");
  check("窗口 → 会话：不搬（B 还是 B 的）", input.value === "乙会话的草稿" && state.docs[0]?.path === "/tmp/up/b.pdf");
  composer.switchDraft("n:/tmp/proj");
  check("切回新窗口：那份字与文件还在", input.value === "还没选工作区的字" && state.docs.length === 1);

  // 6) 收尾：把视图停在干净状态，别给后面的判据留垃圾
  composer.switchDraft("n:");
  state.images = [];
  state.docs = [];
  composer.saveAttachments();
  return JSON.stringify({ results, errors: window.__errs || [] });
})()`;

async function openPage(url) {
  const profile = tempDir("pi-hub-drafts-profile-");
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
  try {
    let wsUrl = null;
    const sniff = (data) => {
      const m = data.toString().match(/ws:\/\/\S+/);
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
    ws.addEventListener("message", (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      const p = msg.id && pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.type === "success") p.resolve(msg.result);
      else p.reject(new Error(`${p.method} 失败：${JSON.stringify(msg.error ?? msg)}`));
    });
    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => reject(new Error(`等待 ${method} 超时`)), EVAL_TIMEOUT_MS);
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
    await send("script.addPreloadScript", {
      functionDeclaration: `() => {
        window.__errs = [];
        addEventListener("error", (e) => window.__errs.push("ERR " + e.message + " @ " + (e.filename || "") + ":" + e.lineno));
        addEventListener("unhandledrejection", (e) => window.__errs.push("REJ " + (e.reason && e.reason.stack ? e.reason.stack : String(e.reason))));
      }`,
    });
    const tree = await send("browsingContext.getTree", {});
    const context = tree.contexts[0].context;
    await send("browsingContext.navigate", { context, url, wait: "complete" });
    await new Promise((r) => setTimeout(r, 4000));

    const res = await send("script.evaluate", {
      expression: PAGE_CHECK,
      target: { context },
      awaitPromise: true,
      resultOwnership: "none",
    });
    ws.close();
    if (res?.type === "exception") throw new Error(`页面求值异常：${res.exceptionDetails?.text ?? "?"}`);
    if (!res?.result?.value) {
      throw new Error(`页面求值没有返回值：${JSON.stringify(res).slice(0, 400)}`);
    }
    return JSON.parse(res.result.value);
  } finally {
    try {
      if (ff.exitCode === null) ff.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }
}

// ------------------------------------------------------------- 起真 server
const cfg = tempDir("pi-hub-drafts-cfg-");
process.env.PI_HUB_CONFIG_DIR = cfg;
process.env.PI_HUB_NO_AUTH = "1";
process.env.PI_HUB_WEB = "on";
delete process.env.PI_HUB_TLS_CERT;
delete process.env.PI_HUB_TLS_KEY;

/** 阴性控制：拷一份 web 源码，把「切键还原附件」改成清空视图（ui-r19 之前的行为）。 */
let webRoot = path.join(REPO, "web");
if (SELFTEST) {
  const doctored = tempDir("pi-hub-drafts-doctored-");
  fs.cpSync(webRoot, doctored, { recursive: true });
  const composerPath = path.join(doctored, "composer.js");
  const src = fs.readFileSync(composerPath, "utf8");
  const bad = src.replace("    restoreAttachments(nextKey);", "    state.images = [];\n    state.docs = [];");
  if (bad === src) {
    console.log("FAIL selftest 注入失败：composer.js 里找不到 `restoreAttachments(nextKey);`");
    process.exit(1);
  }
  fs.writeFileSync(composerPath, bad);
  webRoot = doctored;
}
// 明确指向源码目录：本地有 `web/dist` 时默认会托管它，测试就测到旧产物上了。
process.env.PI_HUB_WEB_ROOT = webRoot;

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const skip = (name, detail = "") => {
  console.log(`SKIP ${name}${detail ? ` — ${detail}` : ""}`);
  process.exit(77);
};

if (!fs.existsSync(FIREFOX)) skip("web-drafts（缺 Firefox）", `找不到 ${FIREFOX}；装 firefox 或设 PI_FIREFOX_BIN`);

const { createHubServer } = await import("../src/server.mjs");
const hub = createHubServer({});
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}/`;

let obs = null;
let error = "";
try {
  obs = await openPage(base);
} catch (err) {
  error = err.message;
}
try {
  await hub.close?.();
} catch {
  /* ignore */
}

if (!obs) skip("web-drafts（Firefox 起不来/驱动失败）", error);
const failed = obs.results.filter(([, ok]) => !ok);
const pageErrs = obs.errors ?? [];

if (SELFTEST) {
  check(`selftest：把「切键还原附件」改成清空视图 ⇒ 必须判红（${failed.length} 条红）`, failed.length > 0);
  if (failed.length === 0) console.log(`       页面没报错，但所有判据都绿：${obs.results.map(([n]) => n).join(" / ")}`);
} else {
  for (const [name, ok] of obs.results) check(name, ok);
  check("页面无脚本错误（window.__errs 为空）", pageErrs.length === 0, pageErrs[0]?.split("\n")[0] ?? "");
}

console.log(failures ? `\nWEB-DRAFTS: FAIL (${failures})` : `\nWEB-DRAFTS: OK（${obs.results.length} 条判据）`);
process.exit(failures ? 1 : 0);
