#!/usr/bin/env node
// A2-09/11：node scripts/build-web.mjs && node test/web-preview-forward.mjs
// 同 web-render 的离线 Firefox BiDi + 回环 Hub。只验 Web 触发，不代替正式 APK 的下载哈希和系统 chooser。
import { tempDir } from "./_isolate.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const firefox = process.env.PI_FIREFOX_BIN || "/usr/bin/firefox";
if (!fs.existsSync(firefox)) {
  console.log("SKIP web-preview-forward: Firefox unavailable");
  process.exit(77);
}
const home = tempDir("home");
Object.assign(process.env, {
  HOME: home, PI_HUB_AGENT_DIR: tempDir("agent"), PI_CODING_AGENT_DIR: tempDir("agent"), PI_HUB_NO_AUTH: "1",
  PI_HUB_EXTRA_SESSION_DIRS: "", PI_HUB_TLS_CERT: "", PI_HUB_TLS_KEY: "",
  PI_HUB_CONFIG_DIR: tempDir("config"), PI_HUB_UPLOAD_DIR: tempDir("uploads"), PI_CODING_AGENT_SESSION_DIR: tempDir("sessions"),
  PI_HUB_PI_BIN: path.join(import.meta.dirname, "fixtures/fake-pi.mjs"), FAKE_PI_MODEL_LOG: path.join(home, "models.log"),
  PI_HUB_WEB_ROOT: path.resolve(import.meta.dirname, "../packages/web/dist"),
});
const name = "附件-" + "long-name-".repeat(14) + ".txt";
const file = path.join(process.env.PI_HUB_UPLOAD_DIR, name);
fs.writeFileSync(file, "A2-text-content");
const { createHubServer } = await import("../src/server.mjs");
const hub = createHubServer({ fetchJson: async () => ({}) });
const downloads = [];
hub.server.on("request", (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (req.method === "GET" && url.pathname === "/v1/files" && url.searchParams.get("download") === "1") {
    res.on("finish", () => downloads.push({ path: url.searchParams.get("path"), status: res.statusCode }));
  }
});
const { port } = await hub.listen({ host: "127.0.0.1", port: 0 });
const profile = tempDir("firefox");
const prefs = {
  "intl.accept_languages": "zh-CN", "browser.download.folderList": 2, "browser.download.dir": tempDir("downloads"),
  "network.proxy.type": 1, "network.proxy.http": "127.0.0.1", "network.proxy.http_port": 1,
  "network.proxy.ssl": "127.0.0.1", "network.proxy.ssl_port": 1, "network.proxy.no_proxies_on": "localhost,127.0.0.1",
};
fs.writeFileSync(path.join(profile, "user.js"), Object.entries(prefs).map(([k, v]) =>
  'user_pref("' + k + '", ' + JSON.stringify(v) + ');').join("\n"));
const ff = spawn(firefox, ["-headless", "-no-remote", "-profile", profile, "--remote-debugging-port", "0"]);
let ws;
try {
  const endpoint = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Firefox BiDi unavailable")), 15000);
    const sniff = (chunk) => {
      const url = chunk.toString().match(/ws:\/\/\S+/)?.[0];
      if (url) { clearTimeout(timer); resolve(url); }
    };
    ff.stderr.on("data", sniff);
    ff.stdout.on("data", sniff);
    ff.on("exit", code => { clearTimeout(timer); reject(new Error("Firefox exit " + code)); });
  });
  ws = new WebSocket(endpoint + "/session");
  await once(ws, "open");
  let id = 0;
  async function send(method, params = {}) {
    ws.send(JSON.stringify({ id: ++id, method, params }));
    const signal = AbortSignal.timeout(15000);
    for (;;) {
      const [event] = await once(ws, "message", { signal });
      const msg = JSON.parse(event.data);
      if (msg.id !== id) continue;
      if (msg.error) throw new Error(method + ": " + msg.message);
      return msg.result;
    }
  }
  const session = await send("session.new", { capabilities: {} });
  console.log("Firefox", session.capabilities.browserVersion);
  const { context } = (await send("browsingContext.getTree")).contexts[0];
  async function page(fn, ...args) {
    const expression = `(async () => JSON.stringify((await (${fn})(...${JSON.stringify(args)})) ?? null))()`;
    const res = await send("script.evaluate", { expression, target: { context }, awaitPromise: true });
    if (res.type === "exception") throw new Error(res.exceptionDetails.text);
    return JSON.parse(res.result.value);
  }
  async function tap(selector, pointerType = "touch") {
    const [x, y] = await page(sel => {
      const el = document.querySelector(sel);
      const r = el.getBoundingClientRect();
      const x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2);
      const hit = document.elementFromPoint(x, y);
      if (!el.contains(hit)) throw new Error(`miss: ${sel} @${x},${y} → ${hit?.tagName}#${hit?.id}.${hit?.className}`);
      return [x, y];
    }, selector);
    await send("input.performActions", { context, actions: [{ type: "pointer", id: pointerType, parameters: { pointerType },
      actions: [{ type: "pointerMove", x, y }, { type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }],
    }] });
  }
  await send("browsingContext.navigate", { context, url: "http://127.0.0.1:" + port + "/", wait: "complete" });
  await page(async file => {
    const urls = performance.getEntriesByType("resource").map(e => e.name);
    const mod = name => import(urls.find(u => u.includes("/" + name + ".js?")) || "/" + name + ".js");
    const { state } = await mod("state");
    const { historyToItems } = await mod("model-blocks");
    const { renderMessages } = await mod("messages");
    const $ = id => document.getElementById(id);
    // 全新隔离库：等启动流程完成，关掉首次运行提示，再装载合成历史。
    for (let i = 0; i < 150 && $("first-run").hidden; i++) await new Promise(r => setTimeout(r, 30));
    if ($("first-run").hidden) throw new Error("first run not ready");
    $("first-run-close").click();
    (await mod("dialogs")).closeDrawer();
    document.documentElement.classList.add("pihub-shell");
    window.shares = [];
    window.PiHubNative = { shareMarkdown: (name, text) => { shares.push({ name, text }); return true; } };
    state.items = historyToItems([
      { role: "user", text: "A2-question\n\n[附件] " + file, entryId: "u1", ts: 1 },
      { role: "assistant", text: "A2-answer", entryId: "a1", ts: 2 },
    ]);
    renderMessages();
    window.trace = [];
    for (const type of ["pointerdown", "pointerup", "click"]) {
      document.addEventListener(type, e => {
        if (e.target.closest("#messages .msg")) trace.push([type, e.isTrusted, state.selectedTurnKeys.size]);
      }, true);
    }
    window.selection = () => ({ trace, keys: [...state.selectedTurnKeys], bar: !$("turn-selection-bar").hidden,
      selected: document.querySelectorAll("#messages .msg.selected").length });
  }, file);
  const viewport = async (width, height, top = 0, bottom = 0, left = 0, right = 0) => {
    await send("browsingContext.setViewport", { context, viewport: { width, height } });
    const size = await page(async (top, bottom, left, right) => {
      const style = document.documentElement.style;
      style.setProperty("--safe-top", top + "px");
      style.setProperty("--safe-bottom", bottom + "px");
      style.setProperty("--pihub-inset-left", left + "px");
      style.setProperty("--pihub-inset-right", right + "px");
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      return [innerWidth, innerHeight];
    }, top, bottom, left, right);
    assert.deepEqual(size, [width, height]);
  };
  async function check(label, run) {
    try { await run(); console.log("PASS", label); }
    catch (e) { console.error("FAIL", label, e.message); process.exitCode = 1; }
  }
  for (const dims of [[362, 797, 30, 24, 0, 0], [797, 362, 38, 16, 20, 48], [320, 640, 30, 24, 8, 24], [1280, 800, 0, 0, 0, 0]]) {
    await check("09 " + dims.slice(0, 2).join("x"), async () => {
      await viewport(...dims);
      await tap("#messages .attachment-card.is-text");
      const geo = await page(async ([w, h, top, bottom, left, right]) => {
        const el = suffix => document.getElementById("attach-preview" + suffix);
        for (let i = 0; i < 100 && !el("-body").querySelector("pre"); i++) await new Promise(r => setTimeout(r, 30));
        const measure = suffix => {
          const button = el(suffix);
          const r = button.getBoundingClientRect();
          return { rect: [r.left, r.top, r.right, r.bottom].map(Math.round),
            safe: r.width >= 40 && r.height >= 40 && r.left >= left && r.top >= top && r.right <= w - right && r.bottom <= h - bottom,
            hit: button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) };
        };
        return { width: el("").offsetWidth, download: measure("-download"), close: measure("-close"),
          text: el("-body").textContent, name: el("-download").download, title: el("-title").textContent,
          fits: el("").scrollWidth <= el("").clientWidth };
      }, dims);
      console.log(geo.width, geo.download, geo.close);
      assert.equal(geo.text, "A2-text-content");
      assert.equal(geo.name, name);
      assert.equal(geo.title, name);
      assert.ok(geo.fits);
      if (dims[0] === 1280) assert.equal(geo.width, 520);
      assert.ok(geo.download.safe && geo.download.hit && geo.close.safe && geo.close.hit);
      const before = downloads.length;
      await tap("#attach-preview-download");
      for (let i = 0; i < 100 && downloads.length === before; i++) await sleep(30);
      assert.deepEqual(downloads.slice(before), [{ path: file, status: 200 }]);
      await tap("#attach-preview-close");
      assert.ok(await page(() => document.getElementById("attach-preview").hidden));
    });
    await page(() => {
      if (!document.getElementById("attach-preview").hidden) document.getElementById("attach-preview-close").click();
    });
  }
  await viewport(362, 797, 30, 24);
  for (const pointer of ["touch", "mouse"]) {
    await check("11 " + pointer, async () => {
      await page(() => { trace.length = 0; shares.length = 0; });
      await tap('#messages .turn-actions [data-act="share"]', pointer);
      const result = await page(() => selection());
      console.log(JSON.stringify(result));
      assert.deepEqual(result, { trace: ["pointerdown", "pointerup", "click"].map(t => [t, true, 0]),
        keys: ["u1"], bar: true, selected: 2 });
      await tap("#btn-turn-share-selected", pointer);
      assert.equal(await page(() => shares.length), 0);
      await tap("#share-preview-download", pointer);
      const calls = await page(() => shares);
      assert.equal(calls.length, 1);
      assert.match(calls[0].name, /\.md$/);
      assert.match(calls[0].text, /A2-question[\s\S]*A2-answer/);
      await tap("#share-preview-close", pointer);
      // 多选中再次点回答行只反选，不会重新执行快捷操作。
      await tap('#messages .turn-actions [data-act="share"]', pointer);
      assert.equal((await page(() => selection())).bar, false);
    });
  }
} finally {
  ws?.close();
  if (ff.exitCode === null && ff.signalCode === null) {
    const stopped = once(ff, "exit");
    ff.kill();
    await stopped;
  }
  await hub.close();
}
