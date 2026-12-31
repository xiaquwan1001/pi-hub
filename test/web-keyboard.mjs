#!/usr/bin/env node
// A2-05/06：node scripts/build-web.mjs && node test/web-keyboard.mjs
// Firefox BiDi + 本地合成会话；只验证 Web，不代表平台无障碍树或系统剪贴板。
import { tempDir, writeSessionFixture } from "./_isolate.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const firefox = process.env.PI_FIREFOX_BIN || "/usr/bin/firefox";
if (!fs.existsSync(firefox)) {
  console.log("SKIP web-keyboard: Firefox unavailable");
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
const id = "12345678-1234-4321-9876-123456789abc";
const question = "A2-key-question";
const answer = "A2-key-answer\n全文哨兵 05/06";
const file = writeSessionFixture(id, tempDir("workspace"), question);
fs.appendFileSync(file, JSON.stringify({ type: "message", id: "a1", parentId: "m-fixture-1", timestamp: new Date().toISOString(),
  message: { role: "assistant", content: [{ type: "text", text: answer }] } }) + "\n");
const { createHubServer } = await import("../src/server.mjs");
const hub = createHubServer({ fetchJson: async () => ({}) });
const histories = [];
hub.server.on("request", (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname.endsWith("/history")) res.on("finish", () => histories.push([url.pathname, res.statusCode]));
});
const { port } = await hub.listen({ host: "127.0.0.1", port: 0 });
const profile = tempDir("firefox");
const prefs = {
  "intl.accept_languages": "zh-CN",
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
  let seq = 0;
  async function send(method, params = {}) {
    ws.send(JSON.stringify({ id: ++seq, method, params }));
    const signal = AbortSignal.timeout(15000);
    for (;;) {
      const [event] = await once(ws, "message", { signal });
      const msg = JSON.parse(event.data);
      if (msg.id !== seq) continue;
      if (msg.error) throw new Error(method + ": " + msg.message);
      return msg.result;
    }
  }
  const session = await send("session.new", { capabilities: {} });
  console.log("Firefox", session.capabilities.browserVersion);
  // 首窗即使有 activeElement 也可能未获焦：BiDi 会送达键事件，但原生 button 不产生 click。
  const { context } = await send("browsingContext.create", { type: "window" });
  const url = "http://127.0.0.1:" + port + "/";
  // 先进入普通内容页设置视口，避免从受限的 about:blank 调 setViewport，确保首屏即窄屏。
  await send("browsingContext.navigate", { context, url: url + "style.css", wait: "complete" });
  await send("browsingContext.setViewport", { context, viewport: { width: 362, height: 790 } });
  async function page(fn, ...args) {
    const expression = `(async () => JSON.stringify((await (${fn})(...${JSON.stringify(args)})) ?? null))()`;
    const res = await send("script.evaluate", { expression, target: { context }, awaitPromise: true });
    if (res.type === "exception") throw new Error(res.exceptionDetails.text);
    return JSON.parse(res.result.value);
  }
  async function tap(selector, pointerType) {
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
  const title = "#session-list .session-item .name";
  const copy = '#messages .msg.assistant .turn-actions button[data-act="copy"]';
  const keys = { Tab: "\uE004", Enter: "\uE006", Space: " " };
  async function press(key) {
    const value = keys[key];
    await send("input.performActions", { context, actions: [{ type: "key", id: "keyboard",
      actions: [{ type: "keyDown", value }, { type: "keyUp", value }],
    }] });
  }
  async function tabTo(selector) {
    const path = [];
    const before = await page(() => tabs);
    for (let i = 0; i < 50; i++) {
      await press("Tab");
      const focus = await page(sel => {
        const el = document.activeElement;
        return { name: el.id || el.className || el.dataset.act || el.tagName, hit: el.matches(sel) };
      }, selector);
      path.push(focus.name);
      if (focus.hit) {
        assert.ok(await page(() => tabs) > before, "expected a trusted Tab");
        return path;
      }
    }
    assert.fail("Tab missed " + selector + ": " + path.join(" → "));
  }
  // 各用例走实际冷读和原生按键默认动作；桩只接收写入，绝不触碰系统剪贴板。
  await send("script.addPreloadScript", { contexts: [context], functionDeclaration: String(() => {
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem("pihub.firstRunSeen", "1");
    localStorage.setItem("pihub.locale", "zh-CN");
    window.tabs = 0;
    document.addEventListener("keydown", e => { if (e.isTrusted && e.key === "Tab") tabs++; }, true);
    window.writes = [];
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => { writes.push(text); } } });
  }) });
  async function waitFor(fn, ...args) {
    for (let i = 0; i < 150; i++) {
      if (await page(fn, ...args)) return;
      await sleep(30);
    }
    assert.fail("Timed out: " + fn);
  }
  async function start() {
    await send("browsingContext.navigate", { context, url, wait: "complete" });
    await waitFor(sel => document.hasFocus() && !document.getElementById("drawer").hidden && document.querySelector(sel) !== null, title);
    assert.deepEqual(await page(sel => {
      const name = document.querySelector(sel);
      return [innerWidth, innerHeight, name.closest(".session-item").dataset.id, name.textContent, localStorage.getItem("pihub.session")];
    }, title), [362, 790, id, question, null]);
  }
  async function activate(selector, input) {
    const keyboard = input in keys;
    const focused = await page(sel => {
      const el = document.querySelector(sel);
      window.eventsSeen = [];
      el.addEventListener("keydown", e => eventsSeen.push([e.type, e.isTrusted, e.code]));
      el.addEventListener("click", e => eventsSeen.push([e.type, e.isTrusted, e.detail]));
      return document.hasFocus() && document.activeElement === el;
    }, selector);
    if (keyboard) {
      assert.ok(focused, "not focused: " + selector);
      await press(input);
    } else await tap(selector, input);
    const events = await page(() => eventsSeen);
    console.log(input, selector, JSON.stringify(events));
    assert.deepEqual(events, keyboard ? [["keydown", true, input], ["click", true, 0]] : [["click", true, 1]]);
  }
  async function firstRow() {
    const path = await tabTo("#session-list .session-item *");
    console.log("Tab", path.slice(-3).join(" → "));
    assert.equal(path.at(-1), "name", "Tab must reach the title before row tools");
    assert.ok(await page(sel => {
      const el = document.activeElement;
      return el.matches(sel) && el.matches('button[type="button"]:focus-visible') && getComputedStyle(el).outlineStyle !== "none";
    }, title));
  }
  async function check(label, run) {
    try { await start(); await run(); console.log("PASS", label); }
    catch (e) { console.error("FAIL", label, e.message); process.exitCode = 1; }
  }
  for (const input of ["Enter", "Space", "mouse", "touch"]) {
    await check("05/06 " + input, async () => {
      const before = histories.length;
      if (input in keys) await firstRow();
      await activate(title, input);
      await waitFor(sel => document.querySelector(sel)?.getClientRects().length > 0, copy);
      assert.deepEqual(histories.slice(before), [["/v1/sessions/" + id + "/history", 200]]);
      assert.deepEqual(await page(sel => {
        const btn = document.querySelector(sel);
        const group = btn.closest('[role="group"]');
        return [document.getElementById("drawer").hidden, document.getElementById("session-menu").hidden,
          document.querySelector("#messages .msg.assistant .bubble").innerText, !!group?.getAttribute("aria-label"), btn.getAttribute("aria-label"), writes];
      }, copy), [true, true, answer, true, "复制", []]);
      await tabTo(copy);
      await activate(copy, input === "Space" ? "Space" : "Enter");
      const receipt = await page(() => {
        const toast = document.getElementById("toast");
        return [writes, !toast.hidden && toast.textContent];
      });
      console.log("clipboard", JSON.stringify(receipt));
      assert.deepEqual(receipt, [[answer], "已复制全文"]);
    });
  }
  await check("row copy, menu and selection stay independent", async () => {
    const before = histories.length;
    await firstRow();
    await press("Tab");
    await activate(".session-item .session-copy", "Enter");
    await waitFor(() => writes.length > 0);
    assert.deepEqual(await page(() => writes), ["title: " + question + "\npi --session " + id]);
    await press("Tab");
    await activate(".session-item .session-more", "Space");
    assert.ok(await page(() => !document.getElementById("session-menu").hidden && !document.getElementById("drawer").hidden));
    await tap("#btn-select-sessions", "mouse");
    assert.ok(await page(() => document.querySelector(".session-item.selected") !== null));
    await tabTo(title);
    await activate(title, "Space");
    assert.ok(await page(() => document.getElementById("session-selection-bar").hidden && !document.getElementById("drawer").hidden));
    assert.equal(histories.length, before);
  });
} finally {
  ws?.close();
  if (ff.exitCode === null && ff.signalCode === null) {
    const stopped = once(ff, "exit");
    ff.kill();
    await stopped;
  }
  await hub.close();
}
