#!/usr/bin/env node
/**
 * 薄壳抽屉跟手横滑：真实 Firefox BiDi touch 输入 + 隔离 hub/合成会话的行为回归。
 *
 * 覆盖（仅 html.pihub-shell + 窄屏薄壳）：
 *   - 触摸事件真实路径（isTrusted/pointerType=touch/目标在消息区或抽屉列表）与 preventDefault；
 *   - 消息区右滑打开（含请求列表刷新）、抽屉列表左滑关闭、短慢拖回弹、纵向拖不抢滚、
 *     横向代码区/输入框/按钮不触发抽屉手势、遮罩点击、系统返回逐级消费、搜索框聚焦与输入、
 *     长按自定义菜单与「选择文本」弹窗（正文仍可选中）；
 *   - CSS touch-action：消息/抽屉列表/遮罩 pan-y、横向代码/表格保留 pan-x pan-y；浏览器直连不变。
 *   - 非薄壳上下文（无 html.pihub-shell）：touch-action 仍为 auto、user-select 不被禁、横滑不开抽屉。
 *
 * 说明：Firefox 无头桌面不模拟 Android WebView 的触屏惯性滚动/系统选区手柄，真实纵向滚动位移
 * 与系统拖选仍需真机复验；这里验证真实浏览器指针事件、CSS 限制、抽屉状态与菜单/弹窗路径。
 * 用法：node scripts/build-web.mjs && node test/web-drawer-gesture.mjs
 */
import { tempDir, writeSessionFixture } from "./_isolate.mjs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const firefox = process.env.PI_FIREFOX_BIN || "/usr/bin/firefox";
if (!fs.existsSync(firefox)) {
  console.log("SKIP web-drawer-gesture: Firefox unavailable");
  process.exit(77);
}
const home = tempDir("home");
Object.assign(process.env, {
  HOME: home,
  PI_HUB_AGENT_DIR: tempDir("agent"),
  PI_CODING_AGENT_DIR: tempDir("agent"),
  PI_HUB_NO_AUTH: "1",
  PI_HUB_EXTRA_SESSION_DIRS: "",
  PI_HUB_TLS_CERT: "",
  PI_HUB_TLS_KEY: "",
  PI_HUB_CONFIG_DIR: tempDir("config"),
  PI_HUB_UPLOAD_DIR: tempDir("uploads"),
  PI_CODING_AGENT_SESSION_DIR: tempDir("sessions"),
  PI_HUB_PI_BIN: path.join(import.meta.dirname, "fixtures/fake-pi.mjs"),
  FAKE_PI_MODEL_LOG: path.join(home, "models.log"),
  PI_HUB_WEB_ROOT: process.env.PI_HUB_WEB_ROOT || path.resolve(import.meta.dirname, "../packages/web/dist"),
});
const cwd = tempDir("workspace");
const id = "12345678-1234-4321-9876-123456789abc";
const question = "用户消息 1 " + "长文本".repeat(30);
const file = writeSessionFixture(id, cwd, question);
const ts = new Date(Date.now() + 60000).toISOString();
let parent = "m-fixture-1";
for (let i = 1; i <= 20; i++) {
  const answer = i === 20
    ? `回答 ${i}\n\n\`\`\`js\nconst longLine = "${"x".repeat(320)}";\n\`\`\`\n`
    : `回答 ${i} ` + "内容".repeat(40);
  fs.appendFileSync(file, JSON.stringify({
    type: "message", id: `a-${i}`, parentId: parent, timestamp: ts,
    message: { role: "assistant", content: [{ type: "text", text: answer }] },
  }) + "\n");
  parent = `a-${i}`;
  if (i < 20) {
    const uid = `u-${i + 1}`;
    fs.appendFileSync(file, JSON.stringify({
      type: "message", id: uid, parentId: parent, timestamp: ts,
      message: { role: "user", content: [{ type: "text", text: `用户消息 ${i + 1} ` + "长文本".repeat(30) }] },
    }) + "\n");
    parent = uid;
  }
}
// 额外工作区/会话：让抽屉列表超过可视高度（真正的纵向可滚列表），同时保持目标工作区/会话最新。
for (let w = 1; w <= 5; w++) {
  const wsCwd = tempDir(`workspace-${w}`);
  for (let s = 1; s <= 3; s++) {
    const n = String((w - 1) * 3 + s).padStart(12, "0");
    writeSessionFixture(`bbbbbbbb-bbbb-4bbb-8bbb-${n}`, wsCwd, `合成会话 工作区${w}-${s} — 抽屉列表滚动夹具`);
  }
}
for (let i = 1; i <= 2; i++) {
  writeSessionFixture(`aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12, "0")}`, cwd, `合成会话 ${i} — 抽屉列表滚动夹具`);
}
// 目标会话置为最新（列表首屏按最近活动分页，避免被后续夹具挤到下一页）。
const newest = new Date(Date.now() + 60000);
fs.utimesSync(file, newest, newest);
const { createHubServer } = await import("../src/server.mjs");
const hub = createHubServer({ fetchJson: async () => ({}) });
const listRequests = [];
hub.server.on("request", (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname.endsWith("/sessions") && req.method === "GET") {
    res.on("finish", () => listRequests.push(res.statusCode));
  }
});
const { port } = await hub.listen({ host: "127.0.0.1", port: 0 });
const profile = tempDir("firefox");
const prefs = {
  "dom.w3c_touch_events.enabled": 1,
  "intl.accept_languages": "zh-CN",
  "network.proxy.type": 1,
  "network.proxy.http": "127.0.0.1",
  "network.proxy.http_port": 1,
  "network.proxy.ssl": "127.0.0.1",
  "network.proxy.ssl_port": 1,
  "network.proxy.no_proxies_on": "localhost,127.0.0.1",
};
fs.writeFileSync(path.join(profile, "user.js"), Object.entries(prefs).map(([k, v]) =>
  'user_pref("' + k + '", ' + JSON.stringify(v) + ");").join("\n"));

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const ff = spawn(firefox, ["-headless", "-no-remote", "-profile", profile, "--remote-debugging-port", "0"]);
let ws;
const cleanup = async () => {
  try { ws?.close(); } catch { /* ignore */ }
  try { ff.kill(); } catch { /* ignore */ }
  try { hub.server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { hub.server?.close?.(); } catch { /* ignore */ }
  await sleep(100);
};
try {
  const endpoint = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Firefox BiDi unavailable")), 15000);
    const sniff = (chunk) => {
      const url = chunk.toString().match(/ws:\/\/\S+/)?.[0];
      if (url) { clearTimeout(timer); resolve(url); }
    };
    ff.stderr.on("data", sniff);
    ff.stdout.on("data", sniff);
    ff.on("exit", (code) => { clearTimeout(timer); reject(new Error("Firefox exit " + code)); });
  });
  ws = new WebSocket(endpoint + "/session");
  await once(ws, "open");
  let seq = 0;
  const send = async (method, params = {}) => {
    ws.send(JSON.stringify({ id: ++seq, method, params }));
    const signal = AbortSignal.timeout(20000);
    for (;;) {
      const [event] = await once(ws, "message", { signal });
      const msg = JSON.parse(event.data);
      if (msg.id !== seq) continue;
      if (msg.error) throw new Error(method + ": " + msg.message);
      return msg.result;
    }
  };
  await send("session.new", { capabilities: {} });
  console.log("Firefox", (await send("session.status"))?.ready ? "ready" : "started");

  const makePage = async (context, { shell }) => {
    const page = async (fn, ...args) => {
      const expression = `(async () => JSON.stringify((await (${fn})(...${JSON.stringify(args)})) ?? null))()`;
      const res = await send("script.evaluate", { expression, target: { context }, awaitPromise: true });
      if (res.type === "exception") throw new Error(JSON.stringify(res.exceptionDetails));
      return JSON.parse(res.result.value);
    };
    const tap = async (x, y) => {
      await send("input.performActions", {
        context,
        actions: [{ type: "pointer", id: "mouse", parameters: { pointerType: "mouse" },
          actions: [{ type: "pointerMove", x, y }, { type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }] }],
      });
      await send("input.releaseActions", { context });
    };
    const touchDrag = async ({ x1, y1, x2, y2, steps = 10, pauseMs = 20, holdMs = 0 }) => {
      const actions = [{ type: "pointerMove", x: x1, y: y1 }, { type: "pointerDown", button: 0 }];
      if (holdMs) actions.push({ type: "pause", duration: holdMs });
      const dx = (x2 - x1) / steps;
      const dy = (y2 - y1) / steps;
      for (let i = 1; i <= steps; i++) {
        if (pauseMs) actions.push({ type: "pause", duration: pauseMs });
        actions.push({ type: "pointerMove", x: Math.round(x1 + dx * i), y: Math.round(y1 + dy * i) });
      }
      if (pauseMs) actions.push({ type: "pause", duration: pauseMs });
      actions.push({ type: "pointerUp", button: 0 });
      await send("input.performActions", {
        context,
        actions: [{ type: "pointer", id: "touch1", parameters: { pointerType: "touch" }, actions }],
      });
      await send("input.releaseActions", { context }).catch(() => {});
    };
    const touchLongPress = async (x, y, holdMs = 650) => {
      await send("input.performActions", {
        context,
        actions: [{ type: "pointer", id: "touch1", parameters: { pointerType: "touch" }, actions: [
          { type: "pointerMove", x, y }, { type: "pointerDown", button: 0 }, { type: "pause", duration: holdMs }, { type: "pointerUp", button: 0 },
        ] }],
      });
      await send("input.releaseActions", { context }).catch(() => {});
    };
    const pressKey = async (value) => {
      await send("input.performActions", {
        context,
        actions: [{ type: "key", id: "keyboard", actions: [{ type: "keyDown", value }, { type: "keyUp", value }] }],
      });
    };
    const clearTrace = () => page(() => {
      window.__trace = [];
      if (!window.__traceBound) {
        window.__traceBound = true;
        document.addEventListener("pointerdown", (e) => {
          if (!e.isTrusted) return;
          const hit = e.target?.closest?.(".msg, .session-item, .session-list, #session-search, #prompt, pre, .table-wrap, #btn-new, #scrim, .bubble");
          const target = hit ? `${hit.tagName.toLowerCase()}${hit.id ? `#${hit.id}` : ""}${typeof hit.className === "string" && hit.className.trim() ? `.${hit.className.trim().split(/\\s+/).join(".")}` : ""}` : (e.target?.tagName?.toLowerCase() || "");
          window.__trace.push({ type: e.type, trusted: e.isTrusted, pointerType: e.pointerType, x: Math.round(e.clientX), y: Math.round(e.clientY), target });
        });
        document.addEventListener("pointermove", (e) => {
          if (!e.isTrusted || window.__trace.length > 80) return;
          window.__trace.push({ type: e.type, trusted: e.isTrusted, pointerType: e.pointerType, prevented: e.defaultPrevented });
        });
        document.addEventListener("pointerup", (e) => {
          if (!e.isTrusted) return;
          window.__trace.push({ type: e.type, trusted: e.isTrusted, pointerType: e.pointerType, prevented: e.defaultPrevented });
        });
        document.addEventListener("pointercancel", (e) => {
          if (!e.isTrusted) return;
          window.__trace.push({ type: e.type, trusted: e.isTrusted, pointerType: e.pointerType });
        });
      }
    });
    if (shell) {
      await send("script.addPreloadScript", { contexts: [context], functionDeclaration: String(() => {
        window.PiHubShell = { onBack: null, onShareIncoming: null, onSpeakDone: null, takePendingShare() { return null; } };
        const addShell = () => { try { document.documentElement.classList.add("pihub-shell"); } catch { /* ignore */ } };
        if (document.documentElement) addShell();
        document.addEventListener("DOMContentLoaded", addShell);
      }) });
      await send("script.addPreloadScript", { contexts: [context], functionDeclaration: String(() => {
        localStorage.clear();
        sessionStorage.clear();
        localStorage.setItem("pihub.firstRunSeen", "1");
        localStorage.setItem("pihub.locale", "zh-CN");
        window.__trace = [];
      }) });
    } else {
      await send("script.addPreloadScript", { contexts: [context], functionDeclaration: String(() => {
        localStorage.clear();
        sessionStorage.clear();
        localStorage.setItem("pihub.firstRunSeen", "1");
        localStorage.setItem("pihub.locale", "zh-CN");
      }) });
    }
    return { page, tap, touchDrag, touchLongPress, pressKey, clearTrace };
  };

  const waitFor = async (page, fn, ...args) => {
    for (let i = 0; i < 200; i++) {
      if (await page(fn, ...args)) return true;
      await sleep(50);
    }
    return false;
  };
  const url = `http://127.0.0.1:${port}/`;

  // ---------- 薄壳上下文 ----------
  const { context: shellCtx } = await send("browsingContext.create", { type: "window" });
  await send("browsingContext.navigate", { context: shellCtx, url: url + "style.css", wait: "complete" });
  await send("browsingContext.setViewport", { context: shellCtx, viewport: { width: 400, height: 800 } });
  const p = await makePage(shellCtx, { shell: true });
  await send("browsingContext.navigate", { context: shellCtx, url, wait: "complete" });
  const ready = await waitFor(p.page, (sid) => document.hasFocus() &&
    document.getElementById("drawer") && !document.getElementById("drawer").hidden &&
    document.querySelector(`#session-list .session-item[data-id="${sid}"]`) !== null &&
    document.documentElement.classList.contains("pihub-shell"), id);
  check("薄壳首屏与合成分组列表就绪（html.pihub-shell）", ready);
  await sleep(300);
  const cssTouch = await p.page(() => ({
    messages: getComputedStyle(document.getElementById("messages")).touchAction,
    sessionList: getComputedStyle(document.getElementById("session-list")).touchAction,
    scrim: getComputedStyle(document.getElementById("scrim")).touchAction,
  }));
  check("CSS touch-action：薄壳消息区/抽屉列表/遮罩 = pan-y（浏览器不再抢横向手势）",
    cssTouch.messages === "pan-y" && cssTouch.sessionList === "pan-y" && cssTouch.scrim === "pan-y",
    JSON.stringify(cssTouch));

  const rowCenter = await p.page((sid) => {
    const row = document.querySelector(`#session-list .session-item[data-id="${sid}"]`);
    if (!row) return null;
    row.scrollIntoView({ block: "center" });
    const r = row.getBoundingClientRect();
    return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)];
  }, id);
  check("抽屉列表包含目标合成会话", Boolean(rowCenter), JSON.stringify(rowCenter));
  await p.tap(rowCenter[0], rowCenter[1]);
  const chatReady = await waitFor(p.page, () => document.getElementById("drawer").hidden &&
    document.querySelectorAll("#messages .msg").length >= 20 && document.querySelector("#messages .md pre") !== null);
  check("点开合成会话：抽屉关闭/消息渲染/横向代码块存在", chatReady);
  const layout = await p.page(() => {
    const pre = document.querySelector("#messages .md pre");
    pre.scrollIntoView({ block: "center" });
    const m = document.getElementById("messages");
    const r = pre.getBoundingClientRect();
    return {
      w: innerWidth, h: innerHeight,
      messages: [m.scrollHeight, m.clientHeight],
      msgs: document.querySelectorAll("#messages .msg").length,
      pre: { scrollWidth: pre.scrollWidth, clientWidth: pre.clientWidth, touchAction: getComputedStyle(pre).touchAction,
        rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)] },
      userSelect: getComputedStyle(document.querySelector("#messages .msg .bubble")).userSelect,
    };
  });
  check("长消息可纵滚 + 横向代码块 overflow-x + CSS 保留 pan-x pan-y",
    layout.messages[0] > layout.messages[1] && layout.pre.scrollWidth > layout.pre.clientWidth &&
      layout.pre.touchAction === "pan-x pan-y" && layout.w === 400 && layout.h === 800,
    JSON.stringify(layout));
  check("薄壳消息气泡保持既有禁选（选择文本走自定义菜单弹窗）", layout.userSelect === "none", layout.userSelect);

  // 长按菜单 + 选择文本弹窗
  const bubblePoint = await p.page(() => {
    const nodes = [...document.querySelectorAll("#messages .msg.assistant .md p")];
    const hit = nodes.find((el) => {
      const r = el.getBoundingClientRect();
      const m = document.getElementById("messages").getBoundingClientRect();
      return r.height > 10 && r.top > m.top + 40 && r.bottom < m.bottom - 40 && r.left >= 0 && r.right <= innerWidth;
    });
    if (!hit) return null;
    const r = hit.getBoundingClientRect();
    return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)];
  });
  check("定位消息正文用于长按", Boolean(bubblePoint), JSON.stringify(bubblePoint));
  await p.touchLongPress(bubblePoint[0], bubblePoint[1]);
  const menuOpen = await waitFor(p.page, () => {
    const menu = document.querySelector(".ctx-menu:not([hidden])");
    return Boolean(menu && menu.querySelector('[data-act="selectText"]'));
  });
  check("长按消息仍打开自定义上下文菜单（含「选择文本」）", menuOpen);
  const selectBtn = await p.page(() => {
    const btn = document.querySelector('.ctx-menu [data-act="selectText"]');
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)];
  });
  if (selectBtn) {
    await p.tap(selectBtn[0], selectBtn[1]);
    const modalOpen = await waitFor(p.page, () => !document.getElementById("select-text-modal").hidden &&
      getComputedStyle(document.getElementById("select-text-body")).userSelect === "text");
    check("「选择文本」弹窗可开且正文 user-select:text（不被横滑样式阻止）", modalOpen);
    const closeBtn = await p.page(() => {
      const r = document.getElementById("select-text-close").getBoundingClientRect();
      return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)];
    });
    await p.tap(closeBtn[0], closeBtn[1]);
    check("关闭「选择文本」弹窗", await waitFor(p.page, () => document.getElementById("select-text-modal").hidden));
  } else {
    check("「选择文本」弹窗可开且正文 user-select:text（不被横滑样式阻止）", false, "未找到菜单项");
  }
  // 关掉可能残留的锚定菜单
  await p.page(() => document.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 1, clientY: 1 })));

  // 短慢拖回弹
  const msgPoint = await p.page(() => {
    const nodes = [...document.querySelectorAll("#messages .msg.assistant .md p")];
    const hit = nodes.find((el) => {
      const r = el.getBoundingClientRect();
      const m = document.getElementById("messages").getBoundingClientRect();
      return r.top > m.top + 40 && r.bottom < m.bottom - 40;
    });
    const r = hit.getBoundingClientRect();
    return [Math.round(r.x + Math.min(80, r.width / 4)), Math.round(r.y + r.height / 2)];
  });
  await p.clearTrace();
  await p.touchDrag({ x1: msgPoint[0], y1: msgPoint[1], x2: msgPoint[0] + 40, y2: msgPoint[1], steps: 8, pauseMs: 30 });
  await sleep(250);
  const shortTrace = await p.page(() => window.__trace);
  check("消息区短慢拖回弹：触摸事件真实送达且抽屉保持关闭",
    await p.page(() => document.getElementById("drawer").hidden === true) &&
      shortTrace.some((e) => e.type === "pointerdown" && e.trusted && e.pointerType === "touch") &&
      shortTrace.some((e) => e.type === "pointermove" && e.trusted && e.prevented === true) &&
      shortTrace.some((e) => e.type === "pointerup" && e.trusted),
    JSON.stringify(shortTrace.slice(0, 6)));

  // 纵向拖动不抢滚
  await p.clearTrace();
  await p.touchDrag({ x1: msgPoint[0], y1: msgPoint[1] + 80, x2: msgPoint[0] + 4, y2: msgPoint[1] - 120, steps: 8, pauseMs: 20 });
  await sleep(200);
  const vertTrace = await p.page(() => window.__trace);
  const vertState = await p.page(() => ({
    hidden: document.getElementById("drawer").hidden,
    dragging: document.getElementById("drawer").classList.contains("drawer-dragging"),
  }));
  check("消息区纵向拖动不锁轴/不打开抽屉（pointer 事件真实送达）",
    vertState.hidden === true && vertState.dragging === false &&
      vertTrace.some((e) => e.type === "pointerdown" && e.trusted && e.pointerType === "touch") &&
      vertTrace.some((e) => e.type === "pointermove" && e.trusted && e.prevented !== true),
    JSON.stringify({ vertState, first: vertTrace.slice(0, 4) }));

  // 横向代码区不触发抽屉手势
  const preRect = await p.page(() => {
    const pre = document.querySelector("#messages .md pre");
    pre.scrollIntoView({ block: "center" });
    const r = pre.getBoundingClientRect();
    return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)];
  });
  await p.clearTrace();
  await p.touchDrag({ x1: preRect[0] + preRect[2] - 30, y1: preRect[1] + Math.round(preRect[3] / 2),
    x2: preRect[0] + 25, y2: preRect[1] + Math.round(preRect[3] / 2), steps: 8, pauseMs: 20 });
  await sleep(200);
  const preTrace = await p.page(() => window.__trace);
  check("横向代码区横拖不触发抽屉手势（目标是 pre/代码块）",
    await p.page(() => document.getElementById("drawer").hidden === true &&
      !document.getElementById("drawer").classList.contains("drawer-dragging")) &&
      preTrace.some((e) => e.type === "pointerdown" && e.trusted && /^(pre|code)/.test(e.target)) &&
      preTrace.some((e) => e.type === "pointermove" && e.trusted && e.prevented !== true),
    JSON.stringify(preTrace.slice(0, 4)));

  // 按钮/输入框不触发抽屉手势
  for (const [label, selector] of [["按钮", ".topbar #btn-new"], ["输入框", "#prompt"]]) {
    const center = await p.page((sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)];
    }, selector);
    await p.clearTrace();
    await p.touchDrag({ x1: center[0], y1: center[1], x2: Math.min(395, center[0] + 120), y2: center[1], steps: 8, pauseMs: 15 });
    await sleep(200);
    check(`${label}上横拖不触发抽屉手势`, await p.page(() => document.getElementById("drawer").hidden === true &&
      !document.getElementById("drawer").classList.contains("drawer-dragging")), JSON.stringify(center));
  }

  // 右滑打开（真实触摸路径 + 列表刷新请求）
  const reqBefore = listRequests.length;
  await p.clearTrace();
  await p.touchDrag({ x1: msgPoint[0], y1: msgPoint[1], x2: 320, y2: msgPoint[1], steps: 12, pauseMs: 18 });
  const opened = await waitFor(p.page, () => document.getElementById("drawer").hidden === false &&
    !document.getElementById("drawer").classList.contains("drawer-closing"));
  await sleep(200);
  const openTrace = await p.page(() => window.__trace);
  check("消息区右滑打开抽屉：真实 touch 事件（isTrusted/pointerType=touch）且横移被 preventDefault",
    opened &&
      openTrace.some((e) => e.type === "pointerdown" && e.trusted && e.pointerType === "touch" && /bubble|msg|md/.test(e.target)) &&
      openTrace.some((e) => e.type === "pointermove" && e.trusted && e.prevented === true) &&
      openTrace.some((e) => e.type === "pointerup" && e.trusted),
    JSON.stringify(openTrace.slice(0, 8)));
  check("右滑打开触发列表刷新请求（不是仅 CSS 平移）", listRequests.length > reqBefore, `requests +${listRequests.length - reqBefore}`);
  const drawerLayout = await p.page(() => {
    const d = document.getElementById("drawer");
    const list = document.getElementById("session-list");
    return { width: Math.round(d.getBoundingClientRect().width), hidden: d.hidden,
      scrollable: list.scrollHeight > list.clientHeight, listTouch: getComputedStyle(list).touchAction };
  });
  check("抽屉打开几何/列表可滚/touch-action=pan-y", drawerLayout.hidden === false && drawerLayout.width > 300 &&
    drawerLayout.scrollable && drawerLayout.listTouch === "pan-y", JSON.stringify(drawerLayout));

  // 抽屉列表纵向拖不关闭
  const listPoint = await p.page(() => {
    const list = document.getElementById("session-list");
    const r = list.getBoundingClientRect();
    return [Math.round(r.x + r.width / 2), Math.round(r.y + Math.round(r.height / 2))];
  });
  await p.clearTrace();
  await p.touchDrag({ x1: listPoint[0], y1: listPoint[1] + 80, x2: listPoint[0], y2: listPoint[1] - 80, steps: 8, pauseMs: 20 });
  await sleep(250);
  const listVertTrace = await p.page(() => window.__trace);
  const listVert = await p.page(() => ({ hidden: document.getElementById("drawer").hidden,
    closing: document.getElementById("drawer").classList.contains("drawer-closing"),
    transform: document.getElementById("drawer").style.transform,
    cls: document.getElementById("drawer").className }));
  check("打开态抽屉列表纵拖不关闭抽屉/不锁轴", listVert.hidden === false && !listVert.closing && !listVert.transform &&
    listVertTrace.some((e) => e.type === "pointerdown" && e.trusted && e.pointerType === "touch") &&
    listVertTrace.some((e) => e.type === "pointermove" && e.trusted && e.prevented !== true), JSON.stringify(listVert));

  // 抽屉列表左滑关闭
  await p.clearTrace();
  await p.touchDrag({ x1: Math.min(330, listPoint[0]), y1: listPoint[1], x2: 50, y2: listPoint[1], steps: 12, pauseMs: 18 });
  await sleep(350);
  const closeTrace = await p.page(() => window.__trace);
  check("抽屉列表内左滑关闭抽屉（真实 touch；目标在列表/抽屉内，横移 preventDefault）",
    await p.page(() => document.getElementById("drawer").hidden === true) &&
      closeTrace.some((e) => e.type === "pointerdown" && e.trusted && e.pointerType === "touch" && /session-item|session-list|group/.test(e.target)) &&
      closeTrace.some((e) => e.type === "pointermove" && e.trusted && e.prevented === true) &&
      closeTrace.some((e) => e.type === "pointerup" && e.trusted),
    JSON.stringify(closeTrace.slice(0, 8)));

  // 再开抽屉 → 搜索框点击/聚焦/输入、输入框上左滑不关闭、系统返回关抽屉
  await p.touchDrag({ x1: msgPoint[0], y1: msgPoint[1], x2: 320, y2: msgPoint[1], steps: 12, pauseMs: 18 });
  await waitFor(p.page, () => document.getElementById("drawer").hidden === false);
  await sleep(250);
  const searchBtn = await p.page(() => {
    const el = document.getElementById("btn-drawer-search");
    const r = el.getBoundingClientRect();
    return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)];
  });
  await p.tap(searchBtn[0], searchBtn[1]);
  const searchOpen = await waitFor(p.page, () => document.activeElement?.id === "session-search" &&
    document.getElementById("session-search").getBoundingClientRect().width > 40);
  check("点搜索入口展开并聚焦搜索框（软键盘路径）", searchOpen);
  for (const ch of "Core") await p.pressKey(ch);
  const searchVal = await p.page(() => document.getElementById("session-search").value);
  check("搜索框可输入（键盘事件真实生效）", searchVal === "Core", searchVal);
  const inputCenter = await p.page(() => {
    const r = document.getElementById("session-search").getBoundingClientRect();
    return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)];
  });
  await p.clearTrace();
  await p.touchDrag({ x1: inputCenter[0], y1: inputCenter[1], x2: 40, y2: inputCenter[1], steps: 8, pauseMs: 18 });
  await sleep(250);
  const inputState = await p.page(() => ({ hidden: document.getElementById("drawer").hidden,
    active: document.activeElement?.id, value: document.getElementById("session-search").value }));
  check("搜索输入框上左滑不关闭抽屉/不抢焦点/不改查询", inputState.hidden === false &&
    inputState.active === "session-search" && inputState.value === "Core", JSON.stringify(inputState));
  const backResult = await p.page(() => window.PiHubShell.onBack());
  const backClosed = await waitFor(p.page, () => document.getElementById("drawer").hidden === true);
  check("系统返回逐级消费：抽屉打开时返回 handled 并关闭抽屉", backResult === "handled" && backClosed, JSON.stringify({ backResult }));
  check("根页无层可关时返回空串（交回薄壳）", await p.page(() => window.PiHubShell.onBack()) === "");

  // 遮罩点击关闭
  await p.touchDrag({ x1: msgPoint[0], y1: msgPoint[1], x2: 320, y2: msgPoint[1], steps: 12, pauseMs: 18 });
  await waitFor(p.page, () => document.getElementById("drawer").hidden === false && !document.getElementById("drawer").classList.contains("drawer-closing"));
  await sleep(250);
  await p.tap(392, 420);
  const scrimClosed = await waitFor(p.page, () => document.getElementById("drawer").hidden === true);
  check("点遮罩关闭抽屉（右侧可见遮罩条）", scrimClosed);

  // ---------- 非薄壳上下文：浏览器直连不回归 ----------
  const { context: webCtx } = await send("browsingContext.create", { type: "window" });
  await send("browsingContext.navigate", { context: webCtx, url: url + "style.css", wait: "complete" });
  await send("browsingContext.setViewport", { context: webCtx, viewport: { width: 400, height: 800 } });
  const wp = await makePage(webCtx, { shell: false });
  await send("browsingContext.navigate", { context: webCtx, url, wait: "complete" });
  await waitFor(wp.page, () => document.hasFocus() && document.querySelector("#session-list .session-item") !== null);
  const webRow = await wp.page((sid) => {
    const row = document.querySelector(`#session-list .session-item[data-id="${sid}"]`);
    row.scrollIntoView({ block: "center" });
    const r = row.getBoundingClientRect();
    return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)];
  }, id);
  await wp.tap(webRow[0], webRow[1]);
  await waitFor(wp.page, () => document.getElementById("drawer").hidden && document.querySelectorAll("#messages .msg").length >= 20);
  const webCss = await wp.page(() => ({
    shell: document.documentElement.classList.contains("pihub-shell"),
    messages: getComputedStyle(document.getElementById("messages")).touchAction,
    sessionList: getComputedStyle(document.getElementById("session-list")).touchAction,
    pre: getComputedStyle(document.querySelector("#messages .md pre")).touchAction,
    bubbleSelect: getComputedStyle(document.querySelector("#messages .msg .bubble")).userSelect,
  }));
  check("非薄壳（浏览器直连）：无 pihub-shell 类、touch-action 保持 auto、消息正文未被禁选",
    webCss.shell === false && webCss.messages === "auto" && webCss.sessionList === "auto" &&
      webCss.pre === "auto" && webCss.bubbleSelect !== "none", JSON.stringify(webCss));
  const webMsg = await wp.page(() => {
    const m = document.getElementById("messages").getBoundingClientRect();
    const hit = [...document.querySelectorAll("#messages .msg.assistant .md p")].find((el) => {
      const r = el.getBoundingClientRect();
      return r.height > 10 && r.top > m.top + 40 && r.bottom < m.bottom - 40 && r.left >= 0 && r.right <= innerWidth;
    });
    const r = hit.getBoundingClientRect();
    return [Math.round(r.x + Math.min(60, r.width / 3)), Math.round(r.y + r.height / 2)];
  });
  await wp.touchDrag({ x1: webMsg[0], y1: webMsg[1], x2: 320, y2: webMsg[1], steps: 10, pauseMs: 18 });
  await sleep(250);
  check("非薄壳上下文横滑不打开抽屉（手势只在薄壳生效）",
    await wp.page(() => document.getElementById("drawer").hidden === true &&
      !document.getElementById("drawer").classList.contains("drawer-dragging")));
} catch (error) {
  failures += 1;
  console.error("ERROR", error?.stack || error);
} finally {
  await cleanup();
}
if (failures) {
  console.error(`\nweb-drawer-gesture: ${failures} 项失败`);
  process.exit(1);
}
console.log("\nweb-drawer-gesture: all PASS");
