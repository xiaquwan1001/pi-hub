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
 *   4. 运行态场景 A（dispatch-r10 W1）：一段含 thinking + 2 个 toolCall + 正文的助手历史，
 *      经生产 `historyToItems` → `appendItemEl` 落地后**只出一个 `.process-group`**、
 *      默认闭合、真点组头后展开且 2 张工具卡可见、**重贴一帧（`patchItem`）不重建组/块节点且不丢
 *      `touched` 与用户展开态**、`applyProcessFolded(true)` 后重闭合。
 *   5. 运行态场景 B：抽屉内无手动工作区分页栏。
 *   6. 运行态场景 F（web-attachments-r1 A2/A3/A4/A5）：带 2 个附件（1 图 + 1 txt）的 user 消息经生产链路
 *      落地后正文不含 `[附件]`、`.attachment-card` = 2、图片卡里 `<img>` 真加载（`naturalWidth > 0`）、
 *      点 txt 卡 ⇒ 右侧面板出现且**真读到**夹具内容、点图片卡 ⇒ 全屏查看器、`Esc` 后消失、
 *      路径命中敏感 denylist（AGENT_DIR/auth.json，403 path_not_allowed）⇒ 面板写「该路径受保护」，全程 `window.__errs` 为空。
 *
 * 依赖：本机 Firefox（`PI_FIREFOX_BIN` 可覆盖）。缺 Firefox / 起不来 ⇒ 打印 SKIP 并 **exit 77**
 * （SKIP 不是 PASS，规则 30）。
 *
 * 用法：
 *   node test/web-render.mjs            # 正常判据（首屏 + 运行态场景 A/B）
 *   node test/web-render.mjs --selftest # 阴性控制：① 把组包装禁掉 ⇒ 场景 A 必红；
 *                                       # ② 把 v0.32.0 的注入 bug 塞回临时 web root ⇒ 首屏必红
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { browseTree, treeSnapshot } from "./fixtures/session-tree.mjs";

const FIREFOX = process.env.PI_FIREFOX_BIN || "/usr/bin/firefox";
const SELFTEST = process.argv.includes("--selftest");
const REQUESTED_TIMEOUT = Number(process.env.PI_HUB_RENDER_TIMEOUT_MS || 20000) || 20000;
const TIMING = process.env.PI_HUB_RENDER_TIMING === "1";
const PROCESS_T0 = Date.now();
/** 耗时探针（`PI_HUB_RENDER_TIMING=1` 才打到 stderr；不影响 stdout 的 PASS/FAIL 名集）。 */
const timingLog = (label, fields) => {
  if (TIMING) console.error(`[render-timing] ${label} ${fields}`);
};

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

/**
 * 场景 F 的附件夹具：`PI_HUB_UPLOAD_DIR` 指向临时目录（`/v1/files` 对非 operator cookie 只开这个子树），
 * 里面放一张 1x1 PNG（缩略图判据需要**真能解码**的图，否则 `naturalWidth` 恒为 0）和一个纯文本
 * （正文有 `hello-attachment` 标记，用来证明面板里显示的是**文件内容**而不是文件名）。
 * 另有 AGENT_DIR/auth.json（敏感 denylist）：任何身份读它都必 403（A5 的降级文案）。
 * 必须在 `import("../src/server.mjs")` 之前设好 —— `src/config.mjs` 在模块加载时读 env。
 */
const uploadDir = tempDir("pi-hub-render-uploads-");
process.env.PI_HUB_UPLOAD_DIR = uploadDir;
const onePixelPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const fixtureImage = path.join(uploadDir, "r1-attach-thumb.png");
const fixtureText = path.join(uploadDir, "r1-attach-note.txt");
fs.writeFileSync(fixtureImage, onePixelPng);
fs.writeFileSync(fixtureText, "第一行\nhello-attachment\n最后一行\n");
const fixtureTextBodyMarker = "hello-attachment";
// handoff brief 窄口夹具（真实 server 端到端）：AGENT_DIR/state/agent-handoff/briefs/*.md 必须能经 cookie 读到正文。
const agentDir = tempDir("pi-hub-render-agent-");
process.env.PI_HUB_AGENT_DIR = agentDir;
/**
 * R2（user-todo-20261222）：本机回环/operator 可读受控普通文件，但 AGENT_DIR 凭据文件仍在敏感 denylist。
 * 这里的 403 `path_not_allowed` 降级夹具用 `AGENT_DIR/auth.json`（不再是 UPLOAD_DIR 外的普通文件，那现已可读）。
 */
const fixtureOutside = path.join(agentDir, "auth.json");
fs.writeFileSync(fixtureOutside, '{"provider":{"key":"sk-render-denied"}}\n');
const briefDir = path.join(agentDir, "state", "agent-handoff", "briefs");
const fixtureBrief = path.join(briefDir, "53bff8882b13-8813c0ef.md");
fs.mkdirSync(briefDir, { recursive: true });
fs.writeFileSync(fixtureBrief, "# Handoff brief\nhello-brief\n");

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
 * `{ ok, errors, boot, login, main, steps }`
 * `steps` = 首屏就绪后按序执行的页面表达式（每条一个 `script.evaluate`，值按序收集）：
 * 运行态场景（过程组展开/收起、关闭按钮）需要在同一个真页面上「现点击再断言」，
 * 静态断言与页面内造假 DOM 都不算数。单条抛异常 ⇒ 记 `{__error}`，由调用方折成 FAIL。
 */
async function render(url, { waitMs = 6000, steps = [], prefs = [], preloadScript = null, newWindow = false } = {}) {
  const renderT0 = Date.now();
  let tBrowser = 0;
  let tWait = 0;
  let tSteps = 0;
  const profile = tempDir("pi-hub-render-profile-");
  // 既有场景默认钉在 zh-CN 系统语言（i18n 默认 follow；本机无头 Firefox 默认 en-US 会把 UI 落成英文，
  // 这里的存量断言（加蛋中…/图片 1 等）是 zh-CN 基准口径；en-US 首屏由专门的「场景 LOCALE」覆盖）。
  const pinZh = prefs.some((line) => line.includes("intl.accept_languages")) ? [] : ['user_pref("intl.accept_languages", "zh-CN");'];
  fs.writeFileSync(
    path.join(profile, "user.js"),
    [
      'user_pref("browser.shell.checkDefaultBrowser", false);',
      'user_pref("toolkit.telemetry.enabled", false);',
      'user_pref("network.proxy.type", 0);',
      'user_pref("browser.startup.page", 0);',
      ...pinZh,
      ...prefs,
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
    tBrowser = Date.now();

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
    let context;
    if (newWindow) {
      const created = await send("browsingContext.create", { type: "window" });
      context = created.context;
    } else {
      const tree = await send("browsingContext.getTree", {});
      context = tree.contexts[0].context;
    }
    // 在页面脚本之前装捕获器：uncaught error / unhandledrejection 都记进 window.__errs。
    await send("script.addPreloadScript", {
      contexts: [context],
      functionDeclaration: `() => {
        window.__errs = [];
        addEventListener("error", (e) => window.__errs.push("ERR " + e.message + " @ " + (e.filename || "") + ":" + e.lineno + ":" + e.colno + "\\n" + (e.error && e.error.stack ? e.error.stack : "")));
        addEventListener("unhandledrejection", (e) => window.__errs.push("REJ " + (e.reason && e.reason.stack ? e.reason.stack : String(e.reason))));
      }`,
    });
    let preloadId = null;
    if (preloadScript) {
      const added = await send("script.addPreloadScript", { contexts: [context], functionDeclaration: preloadScript });
      preloadId = added?.script ?? null;
    }
    await send("browsingContext.navigate", { context, url, wait: "complete" });
    await new Promise((r) => setTimeout(r, waitMs));
    tWait = Date.now();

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

    const stepValues = [];
    for (const expression of steps) {
      // BiDi 的返回值是 RemoteValue（对象是键值对数组），所以页面里先 JSON.stringify，宿主侧再 parse
      // 步骤也可以是 `{ viewport }`：改视口后等两帧再继续（窄屏判据要在同一页上重跑同一组量）。
      if (expression && typeof expression === "object" && expression.viewport) {
        await send("browsingContext.setViewport", { context, viewport: expression.viewport });
        await evaluate(
          "new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))",
        );
        stepValues.push({ viewport: expression.viewport });
        continue;
      }
      try {
        if (expression && typeof expression === "object" && (expression.reload || expression.wait || expression.pressKey || expression.tabUntil)) {
          if (expression.wait) {
            await new Promise((r) => setTimeout(r, expression.wait));
            stepValues.push({ wait: expression.wait });
            continue;
          }
          if (expression.reload) {
            if (preloadId) { try { await send("script.removePreloadScript", { script: preloadId }); } catch { /* ignore */ } }
            if (preloadScript) {
              const added = await send("script.addPreloadScript", { contexts: [context], functionDeclaration: preloadScript });
              preloadId = added?.script ?? null;
            }
            const reloadTarget = new URL(url);
            reloadTarget.searchParams.set("_reload", String(Date.now()));
            await send("browsingContext.navigate", { context, url: reloadTarget.href, wait: "complete" });
            await new Promise((r) => setTimeout(r, expression.reloadMs ?? 600));
            stepValues.push({ reloaded: true });
            continue;
          }
          const keyOf = (name) => ({
            Enter: { value: "\uE006", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
            Tab: { value: "\uE004", code: "Tab", windowsVirtualKeyCode: 9 },
            " ": { value: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
            Space: { value: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
            Escape: { value: "\uE00C", code: "Escape", windowsVirtualKeyCode: 27 },
          }[name] ?? { value: String(name) });
          const press = (name) => {
            const def = keyOf(name);
            const down = { type: "keyDown", ...def };
            const up = { type: "keyUp", value: def.value, ...(def.code ? { code: def.code } : {}) };
            return send("input.performActions", { context, actions: [{ type: "key", id: "keyboard", actions: [down, up] }] });
          };
          if (expression.pressKey) {
            await press(expression.pressKey);
            stepValues.push({ pressKey: expression.pressKey, active: await evaluate("document.activeElement && document.activeElement.id ? document.activeElement.id : ''") });
            continue;
          }
          if (expression.tabUntil) {
            const targetId = String(expression.tabUntil).replace(/^#/, "");
            let reached = false; let last = "";
            for (let i = 0; i < (expression.max ?? 60); i += 1) {
              await press("Tab");
              last = await evaluate("document.activeElement && document.activeElement.id ? document.activeElement.id : ''");
              if (last === targetId) { reached = true; break; }
            }
            stepValues.push({ tabUntil: targetId, reached, last });
            continue;
          }
        }
        // .click() 和合成 PointerEvent 都绕过浏览器的指针捕获及 click 重定向。
        if (expression?.pointerClick) {
          const [x, y] = JSON.parse(await evaluate(`(() => {
            const r = document.querySelector(${JSON.stringify(expression.pointerClick)}).getBoundingClientRect();
            return JSON.stringify([Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)]);
          })()`));
          const dx = expression.dragBy ?? 0;
          await send("input.performActions", { context, actions: [{
            type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions: [
              { type: "pointerMove", x, y }, { type: "pointerDown", button: 0 },
              ...(dx ? [{ type: "pointerMove", x: x + dx, y, duration: 200 }] : []),
              { type: "pointerUp", button: 0 },
            ],
          }] });
          stepValues.push(expression);
          continue;
        }
        const raw = await evaluate(`(async () => JSON.stringify(await (${expression})))()`);
        stepValues.push(typeof raw === "string" ? JSON.parse(raw) : null);
      } catch (err) {
        stepValues.push({ __error: err.message });
      }
    }

    tSteps = Date.now();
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
      steps: stepValues,
    };
    ws.close();
    return result;
  } finally {
    kill();
    const tB = tBrowser || Date.now();
    const tW = tWait || tB;
    const tS = tSteps || tW;
    timingLog(
      "render",
      `browser=${tB - renderT0}ms wait=${tW - tB}ms steps=${tS - tW}ms tail=${Date.now() - tS}ms total=${Date.now() - renderT0}ms`,
    );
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

// ------------------------------------------------- 运行态场景（dispatch-r10 W1 + r9 R1 欠债）
//
// 为什么必须是真 DOM：过程组的全部判据都是「展开/收起之后屏幕上是什么」，静态断言只能钉接线。
// 而且**不许在测试里自己画 DOM 断言自己**：下面每一步调的都是生产函数
// （`historyToItems` 造 item、`appendItemEl` 落地、`applyProcessFolded` 改折叠态，
// 会话列表的点击委托由 `sessions.js#bindSessions` 在 boot 时接上）。
/**
 * 页面内取「应用真正加载过的模块 URL」。模块实例必须与页面用的是同一份：`?v=` 不同就是另一个
 * 模块实例，其中 `messages.js` 的 `link()` 注入没执行过，`appendItemEl` 会直接抛。
 */
const MODULE_URL_HELPER = `
  const urls = performance.getEntriesByType("resource").map((e) => e.name);
  const modUrl = (name) => urls.find((u) => u.includes("/" + name + "?")) || urls.find((u) => u.endsWith("/" + name)) || "/" + name;
`;

/**
 * 页面内「这个元素真的看得见吗」。不能用 `getClientRects().length > 0`：Firefox 用
 * `content-visibility: hidden` 实现 `<details>` 的折叠体，盒子还在（有 rect）但**不绘制** ——
 * 那样「组闭合」的判据会永远为真。`checkVisibility` 认的正是这条（含 opacity/visibility）。
 */
const VISIBLE_HELPER = `
  const visible = (el) => Boolean(el) && el.checkVisibility({ contentVisibilityAuto: true, opacityProperty: true, visibilityProperty: true });
`;

/** 场景 A-1：一段含 thinking + 2 个 toolCall + 正文的助手历史 ⇒ 落地后应当**只有一行过程组**。 */
const SCENARIO_A_SETUP = `(async () => {
  ${MODULE_URL_HELPER}
  ${VISIBLE_HELPER}
  const mb = await import(modUrl("model-blocks.js"));
  const messages = await import(modUrl("messages.js"));
  const { state } = await import(modUrl("state.js"));
  const items = mb.historyToItems([
    { role: "user", text: "看看仓库", ts: 1 },
    {
      role: "assistant", model: "test-model", ts: 2,
      blocks: [
        { type: "thinking", index: 0, text: "先想一下" },
        { type: "toolCall", index: 1, id: "tool-a", name: "bash", args: { cmd: "ls" } },
        { type: "toolCall", index: 2, id: "tool-b", name: "read", args: { path: "README.md" } },
        { type: "text", index: 3, text: "汇报：两个工具都跑完了。" },
      ],
    },
    { role: "toolResult", toolCallId: "tool-a", toolName: "bash", text: "a.txt b.txt", ts: 3 },
    { role: "toolResult", toolCallId: "tool-b", toolName: "read", text: "# pi-hub", ts: 4 },
  ]);
  const item = items[1];
  window.__w1 = { mb, messages, items, item, modUrl };
  // 与真链路同序：先进 state.items，再落地 DOM（applyProcessFolded 只遍历 state.items）
  state.items.push(item);
  messages.appendItemEl(item);
  const groups = [...document.querySelectorAll("#messages .process-group")];
  const group = groups[0] ?? null;
  const body = group ? group.querySelector(".process-group-body") : null;
  return {
    modUrls: [modUrl("model-blocks.js"), modUrl("messages.js")],
    groupCount: groups.length,
    open: group ? group.open : null,
    label: group ? (group.querySelector(".process-group-label")?.textContent ?? "") : "",
    bodyVisible: visible(body),
    toolCards: group ? group.querySelectorAll(".tool-card").length : 0,
    toolsVisible: body ? [...body.querySelectorAll(".tool-card")].filter(visible).length : 0,
    textOutside: [...document.querySelectorAll("#messages .msg-blocks > .bubble")].filter(visible).length === 1,
    blocksTotal: document.querySelectorAll("#messages .thinking-block, #messages .tool-card").length,
  };
})()`;

/** 场景 A-2：真点组头（`summary.click()`）⇒ 组展开、内部 2 张工具卡可见。 */
const SCENARIO_A_CLICK = `(() => {
  ${VISIBLE_HELPER}
  const group = document.querySelector("#messages .process-group");
  if (!group) return { clicked: false };
  group.querySelector("summary").click();
  const body = group.querySelector(".process-group-body");
  return { clicked: true, open: group.open, bodyVisible: visible(body), toolsVisible: [...body.querySelectorAll(".tool-card")].filter(visible).length };
})()`;

/** 场景 A-3：用户点击后 toggle 记账（下次 patch 不得把用户展开/收起又盖回自动口径）。 */
const SCENARIO_A_AFTER_CLICK = `(() => {
  const group = document.querySelector("#messages .process-group");
  return {
    touched: group?.dataset.touched === "1",
    open: group?.open ?? null,
    label: group?.querySelector(".process-group-label")?.textContent ?? "",
  };
})()`;

/** 场景 A-3b（复核 P2-1）：用户点过之后再走一次 `patchItem`（= 下一个流式帧）—— 组节点与组内块元素
 *  必须是**同一批节点**（不重建），`touched` 不能丢，用户展开态不能被自动口径按回去。
 *  为什么必须放在真 DOM 层：块重建只会丢展开态/touched，屏幕上的「组数/文案/开合」看上去全对，
 *  静态源码断言（web-ui 的「原样搬进组体」）能红，但运行态此前 11/11 全绿（reviewer 变异 c1 实测）。 */
const SCENARIO_A_REPATCH = `(async () => {
  ${MODULE_URL_HELPER}
  const messages = await import(modUrl("messages.js"));
  const item = window.__w1.item;
  const group = document.querySelector("#messages .process-group");
  const card = group?.querySelector(".tool-card") ?? null;
  const think = group?.querySelector(".thinking-block") ?? null;
  const groupOpenBefore = group?.open ?? null;
  const thinkOpenBefore = think?.open ?? null;
  messages.patchItem(item);
  const after = document.querySelector("#messages .process-group");
  const cardAfter = after?.querySelector(".tool-card") ?? null;
  const thinkAfter = after?.querySelector(".thinking-block") ?? null;
  return {
    sameGroup: after === group,
    sameCard: cardAfter === card,
    sameThink: thinkAfter === think,
    touched: after?.dataset.touched === "1",
    groupOpenBefore,
    groupOpenAfter: after?.open ?? null,
    thinkOpenBefore,
    thinkOpenAfter: thinkAfter?.open ?? null,
    cardCount: after?.querySelectorAll(".tool-card").length ?? 0,
  };
})()`;

/** 场景 A-4：调生产 `applyProcessFolded(true)`（= 顶栏「收起全部过程」）⇒ 组重闭合、行首变稳定形态。 */
const SCENARIO_A_FOLD_ALL = `(async () => {
  ${MODULE_URL_HELPER}
  ${VISIBLE_HELPER}
  const { state } = await import(modUrl("state.js"));
  const sessions = await import(modUrl("sessions.js"));
  state.sessionId = "w1-render-session";
  sessions.applyProcessFolded(true);
  const group = document.querySelector("#messages .process-group");
  return {
    folded: sessions.processFoldedNow(),
    open: group?.open ?? null,
    bodyVisible: visible(group?.querySelector(".process-group-body")),
    label: group?.querySelector(".process-group-label")?.textContent ?? "",
  };
})()`;

const SCENARIO_B_NO_FOOTER = `(() => ({
  list: Boolean(document.querySelector("#drawer #session-list")),
  footer: Boolean(document.querySelector(".drawer-foot, #load-older-row, #btn-load-older, #btn-load-older-close")),
}))()`;

/** 场景 A-5：运行中（`item.streaming`）⇒ 新组默认展开、组头 `过程 · 思考中…`（还没轮到工具）。 */
const SCENARIO_A_LIVE = `(async () => {
  ${MODULE_URL_HELPER}
  ${VISIBLE_HELPER}
  const mb = await import(modUrl("model-blocks.js"));
  const messages = await import(modUrl("messages.js"));
  const { state } = await import(modUrl("state.js"));
  const sessions = await import(modUrl("sessions.js"));
  sessions.applyProcessFolded(false); // 回到「自动口径」，否则上一步的全收起会真把它关着
  const [item] = mb.historyToItems([
    {
      role: "assistant", ts: 9, blocks: [
        { type: "thinking", index: 0, text: "流式中…" },
        { type: "toolCall", index: 1, id: "live-a", name: "bash", args: {} },
        { type: "toolCall", index: 2, id: "live-b", name: "bash", args: {} },
      ],
    },
  ]);
  item.streaming = true;
  state.items.push(item);
  messages.appendItemEl(item);
  window.__w1.live = item;
  const group = item.el.querySelector(".process-group");
  return {
    open: group?.open ?? null,
    bodyVisible: visible(group?.querySelector(".process-group-body")),
    label: group?.querySelector(".process-group-label")?.textContent ?? "",
    tools: group?.querySelectorAll(".tool-card").length ?? 0,
  };
})()`;

/** 场景 A-6：有工具真的在跑 ⇒ 组头变 `过程 · 运行 bash…`。 */
const SCENARIO_A_LIVE_TOOL = `(async () => {
  ${MODULE_URL_HELPER}
  const messages = await import(modUrl("messages.js"));
  const item = window.__w1.live;
  for (const block of item.blocks) if (block.kind === "toolCall") block.tool.state = "running";
  messages.patchItem(item);
  const group = item.el.querySelector(".process-group");
  return { label: group?.querySelector(".process-group-label")?.textContent ?? "", open: group?.open ?? null };
})()`;

/**
 * 场景 C（client-intent-r1 L-W / INTENT.md §2 R1+R3）：两条跳转条的**真几何**。
 * 为什么要真 DOM：结构断言只能证明「HTML 里谁在谁前面」，证明不了「渲染后到底在屏幕的哪边」——
 * `position:fixed` / 负 margin / `order` 都能让结构对、像素错。这里量矩形：
 *   - I-1（`↑ 最早`，意图向上）整条必须在 `#messages` 的**上边之上**；
 *   - I-2（`↓ 最新`，意图向下）必须在 `#messages` 的**下边之下**；
 *   - I-1 与任一过程组组头（`.process-group summary`）矩形**不相交**（R3：view 级不压 content 级）。
 */
const SCENARIO_C_JUMP_GEOMETRY = `(async () => {
  const oldest = document.getElementById("btn-jump-oldest");
  const oldestRow = document.getElementById("jump-oldest-row");
  const row = document.getElementById("jump-row");
  const latest = document.getElementById("btn-jump");
  const box = document.getElementById("messages");
  if (!oldest || !oldestRow || !row || !latest || !box) return { present: false };
  // 先把上一个场景（SCENARIO_A_LIVE_TOOL 的 patchItem → scrollToBottom）的**异步回声**落完：
  // 程序化滚底会异步派发 scroll 事件，处理器重新写 #btn-jump 的 hidden 并预约 scheduleJumpRow() 的 rAF；
  // 这些回声如果落在下面两次 rAF 之间，会刚强制 hidden=false 的胶囊又隐掉（量到零矩形）。
  // 先等一下让 scroll/rAF 链稳定，再强制可见，量到的才是真正的悬浮落点（时序 flake 与判据无关）。
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))));
  // 两颗都强制可见（显隐判据不在本场景内；这里只量落点）
  oldestRow.hidden = false; oldest.hidden = false;
  row.hidden = false; latest.hidden = false;
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const o = oldest.getBoundingClientRect();
  const m = box.getBoundingClientRect();
  const l = latest.getBoundingClientRect();
  const rowOldest = oldestRow.getBoundingClientRect();
  const rowLatest = row.getBoundingClientRect();
  return {
    present: true,
    oldestTop: o.top,
    oldestBottom: o.bottom,
    messagesTop: m.top,
    latestTop: l.top,
    latestBottom: l.bottom,
    messagesBottom: m.bottom,
    oldestTopGap: o.top - m.top,
    latestBottomGap: m.bottom - l.bottom,
    rowHeights: [rowOldest.height, rowLatest.height],
    rowPointer: [getComputedStyle(oldestRow).pointerEvents, getComputedStyle(row).pointerEvents],
    groupCount: document.querySelectorAll("#messages .process-group summary").length,
  };
})()`;

/**
 * 场景 E（web-process-turn-r1 P1/P2/P5 + B-1）：「1 user + 3 条 (thinking+toolCall) assistant + 1 条
 * 带正文 assistant（每条都带 usage）」经**生产链路**（`historyToItems` → `renderMessages`）落地 ⇒
 *   - `.process-group` 恰好 **1** 个（轮级一个组，不是每条 assistant 各一个）；
 *   - 该组在本轮正文气泡**之上**、组内 `.bubble` 数 = 0（正文永不进组）；
 *   - 组内 3 张工具卡 + 3 个思考块；组头 `过程 · 思考 + 3 个工具`（N = 本轮合计）；
 *   - B-1：中间消息（正文空）不挂 usage，只有末条汇报挂 ⇒ 可见 `.turn-usage` 恰好 1 行。
 */
const SCENARIO_E_SETUP = `(async () => {
  ${MODULE_URL_HELPER}
  ${VISIBLE_HELPER}
  const mb = await import(modUrl("model-blocks.js"));
  const messages = await import(modUrl("messages.js"));
  const { state } = await import(modUrl("state.js"));
  const sessions = await import(modUrl("sessions.js"));
  sessions.applyProcessFolded(false);
  const usage = { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } };
  const items = mb.historyToItems([
    { role: "user", text: "跑一轮", ts: 1 },
    { role: "assistant", model: "test-model", ts: 2, usage, blocks: [
      { type: "thinking", index: 0, text: "先想 1" }, { type: "toolCall", index: 1, id: "e1", name: "bash", args: { n: 1 } } ] },
    { role: "assistant", model: "test-model", ts: 3, usage, blocks: [
      { type: "thinking", index: 0, text: "再想 2" }, { type: "toolCall", index: 1, id: "e2", name: "bash", args: { n: 2 } } ] },
    { role: "assistant", model: "test-model", ts: 4, usage, blocks: [
      { type: "thinking", index: 0, text: "还想 3" }, { type: "toolCall", index: 1, id: "e3", name: "bash", args: { n: 3 } } ] },
    { role: "assistant", model: "test-model", ts: 5, usage, blocks: [
      { type: "text", index: 0, text: "汇报：三个工具都跑完了。" } ] },
  ]);
  state.items.length = 0;
  for (const it of items) state.items.push(it);
  messages.renderMessages({ keepScroll: true });
  window.__we = { items, messages };
  // 真实点击回答操作行与顶栏：多次调用合计 → 指定请求 → 会话累计。后台刷新不重置选点。
  const timeline = await import(modUrl("timeline.js"));
  const savedStats = state.stats;
  const close = document.getElementById("usage-stats-close");
  const picker = document.getElementById("usage-call");
  const grid = document.getElementById("usage-stats-grid");
  const readRows = () => Object.fromEntries([...grid.children].map(row => [row.firstElementChild?.textContent, row.lastElementChild?.textContent]));
  const stats = { tokens: { total: 789 }, contextUsage: null, userMessages: 3, assistantMessages: 23 };
  timeline.applyStats(stats);
  document.querySelector('#messages .turn-actions [data-act="usage"]')?.click();
  const totals = readRows();
  const pickerShown = !picker.hidden && picker.options.length === 5;
  picker.value = "2";
  picker.dispatchEvent(new Event("change"));
  timeline.applyStats({ ...stats, tokens: { total: 987 } });
  const point = readRows();
  close.click();
  await new Promise(r => setTimeout(r, 50));
  document.getElementById("act-usage").click();
  const session = readRows();
  const pickerGone = picker.hidden;
  close.click();
  await new Promise(r => setTimeout(r, 50));
  timeline.applyStats(savedStats);
  const groups = [...document.querySelectorAll("#messages .process-group")];
  const group = groups[0] ?? null;
  const box = document.getElementById("messages");
  const ordered = [...box.querySelectorAll(".process-group, .msg.assistant .bubble")];
  const gi = group ? ordered.indexOf(group) : -1;
  const bi = ordered.findIndex((el) => el.classList.contains("bubble") && el.textContent.trim());
  return {
    groupCount: groups.length,
    label: group?.querySelector(".process-group-label")?.textContent ?? "",
    toolCards: group ? group.querySelectorAll(".tool-card").length : 0,
    thinkingCards: group ? group.querySelectorAll(".thinking-block").length : 0,
    bubblesInGroup: group ? group.querySelectorAll(".bubble").length : 0,
    groupAboveText: gi >= 0 && bi >= 0 && gi < bi,
    usageVisible: [...document.querySelectorAll("#messages .turn-usage")].filter(visible).length,
    usageText: [...document.querySelectorAll("#messages .turn-usage")].filter(visible).map(el => el.textContent).join("|"),
    usageViews: { totals, pickerShown, point, session, pickerGone },
    // 用户 2026-12-14 16:26 截图的「一大片空白」：正文为空的中间消息不得留下成片的空块高度。
    // 口径：消息列表的直接子块里，高度 > 4px 且既无文字也无可见控件（进程组/正文/图片/按钮）的高度总和。
    blankTall: Math.round([...box.children].reduce((sum, el) => {
      const h = el.getBoundingClientRect().height;
      if (h <= 4) return sum;
      const hasText = (el.innerText ?? "").trim().length > 0;
      const hasStuff = [...el.querySelectorAll(".process-group, .bubble, img, button, .attachment-card")].some(visible);
      return hasText || hasStuff ? sum : sum + h;
    }, 0)),
  };
})()`;

/** 场景 E-2（P3）：流式重贴一帧（给本轮首条 assistant 补一块更早的思考块 ⇒ 组的「首条块」变了）
 *  后组节点必须是**同一个**且 `data-key` 不变（key = 轮 + 轮内序号，不拿首条块当 key）。 */
const SCENARIO_E_REPATCH = `(async () => {
  ${MODULE_URL_HELPER}
  const messages = await import(modUrl("messages.js"));
  const { items } = window.__we;
  const group = document.querySelector("#messages .process-group");
  const keyBefore = group?.dataset.key ?? null;
  const card = group?.querySelector(".tool-card") ?? null;
  items[1].blocks.push({ kind: "thinking", index: -1, seq: -1, key: "thinking:-1", text: "更早的思考" });
  messages.patchItem(items[1]);
  const after = document.querySelector("#messages .process-group");
  return {
    sameGroup: after === group,
    keyBefore,
    keyAfter: after?.dataset.key ?? null,
    sameCard: after?.querySelector(".tool-card") === card,
  };
})()`;

/** 场景 E-3（P4）：两条 user 轮（各一条 thinking+toolCall，轮内无正文 ⇒ 若换轮不 flush 就会并成一组）
 *  ⇒ 恰好 2 个组，且各自只装本轮的工具（不串轮）。 */
const SCENARIO_E_TWO_TURNS = `(async () => {
  ${MODULE_URL_HELPER}
  ${VISIBLE_HELPER}
  const mb = await import(modUrl("model-blocks.js"));
  const messages = await import(modUrl("messages.js"));
  const { state } = await import(modUrl("state.js"));
  const usage = { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } };
  const items = mb.historyToItems([
    { role: "user", text: "第一问", ts: 1 },
    { role: "assistant", model: "test-model", ts: 2, usage, blocks: [
      { type: "thinking", index: 0, text: "想 A" }, { type: "toolCall", index: 1, id: "t1", name: "bash", args: {} } ] },
    { role: "user", text: "第二问", ts: 3 },
    { role: "assistant", model: "test-model", ts: 4, usage, blocks: [
      { type: "thinking", index: 0, text: "想 B" }, { type: "toolCall", index: 1, id: "t2", name: "read", args: {} } ] },
  ]);
  state.items.length = 0;
  for (const it of items) state.items.push(it);
  messages.renderMessages({ keepScroll: true });
  const groups = [...document.querySelectorAll("#messages .process-group")];
  const names = groups.map((g) => [...g.querySelectorAll(".tool-card .tool-name")].map((n) => n.textContent.trim()));
  const usageTexts = [...document.querySelectorAll("#messages .turn-usage")].filter(visible).map(el => el.textContent);
  // 真实历史 → 翻页 → 同轮多条 live 定稿。先到的进度正文不能留下第二个模型标记。
  const { prependHistoryItems } = await import(modUrl("scroll-prepend.js"));
  const user = { role: "user", text: "问" };
  const reply = { role: "assistant", provider: "p", model: "m", text: "答", durationMs: 1000 };
  const readMeta = () => [...document.querySelectorAll("#messages .turn-usage:not([hidden])")].map(el => el.textContent);
  const savedSession = state.session;
  const html = document.documentElement.classList;
  const wasShell = html.contains("pihub-shell");
  const boundaries = [];
  try {
    for (const shell of [false, true]) {
      html.toggle("pihub-shell", shell);
      state.session = { ...savedSession, model: "p/m" };
      state.items = mb.historyToItems([user, reply, user, { ...reply, provider: "q", text: "", thinking: "..." }, { ...reply, provider: "q" }, user]);
      messages.renderMessages({ keepScroll: true });
      const initial = readMeta();
      const first = state.items[1].el;
      prependHistoryItems({ older: [user, reply] });
      const paged = readMeta();
      for (const messageIndex of [0, 1]) {
        const item = messages.ensureAssistant({ turnIndex: 10, messageIndex });
        messages.finalizeMessage(item, { ...reply, text: messageIndex ? "最终答复" : "进度" });
        item.streaming = false;
        messages.flushPatch(item);
      }
      boundaries.push({ initial, paged, live: readMeta(), sameNode: first === state.items[3].el });
    }
  } finally {
    html.toggle("pihub-shell", wasShell);
    state.session = savedSession;
  }
  return { groupCount: groups.length, turn1: names[0] ?? [], turn2: names[1] ?? [], keys: groups.map((g) => g.dataset.key ?? ""), boundaries, usageTexts };
})()`;

/**
 * 场景 F（web-attachments-r1 A2/A3/A4/A5）：用户消息尾部的 `[附件] <path>` 行 → 气泡之上的附件卡片。
 * 为什么必须真 DOM：A2 的「卡片在正文之上」是**结构与像素**两件事（结构对、CSS 也能排错）；
 * A3 的「缩略图真的加载」只有 `naturalWidth > 0` 才算数（静态断言只能证明有 `<img>` 标签）；
 * A4 的「面板里有文件内容」必须真 fetch 一次 `/v1/files` 并读到夹具里的 `hello-attachment`。
 */
const FIXTURE = JSON.stringify({
  image: fixtureImage,
  text: fixtureText,
  outside: fixtureOutside,
  brief: fixtureBrief,
  marker: "hello-attachment",
  briefMarker: "hello-brief",
  imageName: "r1-attach-thumb.png",
  textName: "r1-attach-note.txt",
});

const SCENARIO_F_SETUP = `(async () => {
  ${MODULE_URL_HELPER}
  const mb = await import(modUrl("model-blocks.js"));
  const messages = await import(modUrl("messages.js"));
  const { state } = await import(modUrl("state.js"));
  const fx = ${FIXTURE};
  state.items.length = 0;
  const [item] = mb.historyToItems([
    { role: "user", text: "看这两个附件\\n\\n[附件] " + fx.image + "\\n[附件] " + fx.text, ts: 1 },
  ]);
  state.items.push(item);
  messages.appendItemEl(item);
  const wrap = item.el;
  const img = wrap.querySelector(".attachment-card.is-image img");
  // 缩略图是 loading=lazy：消息刚落地时在视口底部，最多等 4s（慢机也够）
  for (let i = 0; i < 80 && img && img.naturalWidth === 0; i += 1) await new Promise((r) => setTimeout(r, 50));
  const host = wrap.querySelector(".attach-cards");
  const bubble = wrap.querySelector(".bubble");
  const cards = [...wrap.querySelectorAll(".attachment-card")];
  // 卡片上的「大小」是 HEAD /v1/files 异步补的：等文本卡拿到「类型 · 大小」
  const textMeta = cards.find((c) => c.classList.contains("is-text"))?.querySelector(".attachment-meta") ?? null;
  for (let i = 0; i < 60 && textMeta && !textMeta.textContent.includes("·"); i += 1) await new Promise((r) => setTimeout(r, 50));
  return {
    bubbleText: bubble ? bubble.textContent : "",
    cardCount: cards.length,
    // 结构：卡片容器在气泡之前（DOCUMENT_POSITION_FOLLOWING = 4，气泡排在卡片容器之后）
    aboveBubble: Boolean(host && bubble) && (host.compareDocumentPosition(bubble) & 4) !== 0,
    // 像素：卡片整体在气泡上边之上
    geoAbove: Boolean(host && bubble) && host.getBoundingClientRect().bottom <= bubble.getBoundingClientRect().top + 0.5,
    names: cards.map((c) => c.querySelector(".attachment-name")?.textContent ?? ""),
    metas: cards.map((c) => c.querySelector(".attachment-meta")?.textContent ?? ""),
    // L-CSS 复核 P2-3：两张卡横排（竖向范围重叠 + 横向并排；column 排法是上下两行、竖向上不重叠）
    cardsSameRow: (() => {
      if (cards.length < 2) return false;
      const a = cards[0].getBoundingClientRect();
      const b = cards[1].getBoundingClientRect();
      const verticalOverlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 4;
      const sideBySide = a.right <= b.left + 1 || b.right <= a.left + 1;
      return verticalOverlap && sideBySide;
    })(),
    cardsLeftDelta: cards.length >= 2
      ? Math.round((cards[1].getBoundingClientRect().left - cards[0].getBoundingClientRect().left) * 10) / 10
      : null,
    imgSrc: img ? img.getAttribute("src") : "",
    naturalWidth: img ? img.naturalWidth : 0,
    thumbHeight: img ? Math.round(img.getBoundingClientRect().height) : 0,
  };
})()`;

/** 场景 F-2：真点 txt 卡 ⇒ 右侧面板可见、面板里是**文件正文**（`hello-attachment`）。 */
const SCENARIO_F_CLICK_TEXT = `(async () => {
  const fx = ${FIXTURE};
  const card = [...document.querySelectorAll("#messages .attachment-card")].find((c) => c.classList.contains("is-text"));
  if (!card) return { clicked: false };
  card.click();
  const panel = document.getElementById("attach-preview");
  const body = document.getElementById("attach-preview-body");
  for (let i = 0; i < 100 && !body.textContent.includes(fx.marker); i += 1) await new Promise((r) => setTimeout(r, 50));
  const pre = body.querySelector(".attach-preview-text");
  const pathEl = document.getElementById("attach-preview-path");
  const copyPath = document.getElementById("attach-preview-copy-path");
  const copyContent = document.getElementById("attach-preview-copy-content");
  const download = document.getElementById("attach-preview-download");
  const keyEvent = new KeyboardEvent("keydown", { key: "a", ctrlKey: true, bubbles: true, cancelable: true });
  document.dispatchEvent(keyEvent);
  const selection = window.getSelection?.();
  const selectedText = selection?.toString?.() ?? "";
  return {
    clicked: true,
    panelVisible: !panel.hidden && panel.checkVisibility(),
    title: document.getElementById("attach-preview-title").textContent,
    hasMarker: body.textContent.includes(fx.marker),
    // 纯文本：标记在 pre 的 textContent 里且没有子元素（不渲染 HTML）
    plainText: Boolean(pre) && pre.textContent.includes(fx.marker) && pre.children.length === 0,
    width: Math.round(panel.getBoundingClientRect().width),
    pathVisible: !pathEl.hidden && pathEl.checkVisibility() && pathEl.textContent === fx.text,
    copyPathVisible: !copyPath.hidden && copyPath.checkVisibility() && copyPath.textContent.length > 0,
    copyContentVisible: !copyContent.hidden && copyContent.checkVisibility() && copyContent.textContent.length > 0,
    downloadVisible: !download.hidden && download.checkVisibility(),
    downloadHref: download.getAttribute("href") ?? "",
    downloadName: download.getAttribute("download") ?? "",
    ctrlAPrevented: keyEvent.defaultPrevented,
    ctrlAInPanel: Boolean(selection?.anchorNode && panel.contains(selection.anchorNode)),
    ctrlASelected: selectedText,
  };
})()`;

/** 场景 F-3：真点图片卡 ⇒ 全屏查看器可见（原图同样走 `/v1/files?path=`）。 */
const SCENARIO_F_CLICK_IMAGE = `(() => {
  const card = [...document.querySelectorAll("#messages .attachment-card")].find((c) => c.classList.contains("is-image"));
  if (!card) return { clicked: false };
  card.click();
  const viewer = document.getElementById("image-viewer");
  const img = document.getElementById("image-viewer-img");
  return { clicked: true, viewerVisible: !viewer.hidden && viewer.checkVisibility(), src: img.getAttribute("src") ?? "" };
})()`;

/** 场景 F-4：`Esc` 先关查看器、再按一次关面板（两个层不互相抢）。 */
const SCENARIO_F_ESCAPE = `(() => {
  const viewer = document.getElementById("image-viewer");
  const panel = document.getElementById("attach-preview");
  const press = () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  const viewerVisibleBefore = !viewer.hidden;
  press();
  const viewerHidden = viewer.hidden;
  press();
  return { viewerVisibleBefore, viewerHidden, panelHidden: panel.hidden };
})()`;

/** 场景 F-5（A5 降级）：路径命中敏感 denylist（AGENT_DIR/auth.json）⇒ 403 path_not_allowed，面板要明确写受保护。 */
const SCENARIO_F_DEGRADE = `(async () => {
  ${MODULE_URL_HELPER}
  const mb = await import(modUrl("model-blocks.js"));
  const messages = await import(modUrl("messages.js"));
  const { state } = await import(modUrl("state.js"));
  const i18n = await import(modUrl("i18n.js"));
  const fx = ${FIXTURE};
  const [item] = mb.historyToItems([{ role: "user", text: "看这个路径\\n\\n[附件] " + fx.outside, ts: 2 }]);
  state.items.push(item);
  messages.appendItemEl(item);
  const card = item.el.querySelector(".attachment-card");
  if (!card) return { cardCount: 0 };
  card.click();
  const body = document.getElementById("attach-preview-body");
  const protectedPath = i18n.t("attachment.protectedPath");
  for (let i = 0; i < 100 && !body.textContent.includes(protectedPath); i += 1) await new Promise((r) => setTimeout(r, 50));
  const pathEl = document.getElementById("attach-preview-path");
  const copyPath = document.getElementById("attach-preview-copy-path");
  const download = document.getElementById("attach-preview-download");
  return {
    cardCount: item.el.querySelectorAll(".attachment-card").length,
    panelVisible: !document.getElementById("attach-preview").hidden,
    protectedPath: body.textContent.includes(protectedPath),
    needsToken: body.textContent.includes(i18n.t("attachment.needToken")),
    text: body.textContent,
    pathVisible: !pathEl.hidden && pathEl.textContent === fx.outside,
    copyPathVisible: !copyPath.hidden,
    downloadHidden: download.hidden === true,
    errs: (window.__errs || []).length,
  };
})()`;

/**
 * 场景 F-6（user-todo-20261221-r3 web-files-403）：AI 正文里的文件 chip 左键不走裸直链导航
 * （cookie 读非 UPLOAD_DIR 路径会 403 浏览器错误页），改走附件卡片同一条已鉴权预览链路：
 * 路径命中敏感 denylist（AGENT_DIR/auth.json）⇒ 面板内明确提示「该路径受保护」且页面不跳走；UPLOAD_DIR 内与 handoff briefs*.md ⇒ 真读到正文。
 */
const SCENARIO_F_CHIP = `(async () => {
  ${MODULE_URL_HELPER}
  const mb = await import(modUrl("model-blocks.js"));
  const messages = await import(modUrl("messages.js"));
  const { state } = await import(modUrl("state.js"));
  const i18n = await import(modUrl("i18n.js"));
  const fx = ${FIXTURE};
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const esc = () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  esc();
  await wait(80);
  state.items.length = 0;
  messages.renderMessages();
  const [item] = mb.historyToItems([
    { role: "assistant", model: "test-model", ts: 20, blocks: [{ type: "text", index: 0, text: "汇报见 " + fx.outside }] },
  ]);
  state.items.push(item);
  messages.appendItemEl(item);
  const chip = item.el.querySelector(".file-chip");
  if (!chip) return { __fchip: true, chip: false };
  const beforeHref = location.href;
  const dataPath = chip.getAttribute("data-file-path") || "";
  const href = chip.getAttribute("href") || "";
  chip.click();
  const body = document.getElementById("attach-preview-body");
  const protectedPath = i18n.t("attachment.protectedPath");
  for (let i = 0; i < 80 && !body.textContent.includes(protectedPath); i += 1) await wait(50);
  const out = {
    __fchip: true,
    chip: true,
    dataPath,
    href,
    stayed: location.href === beforeHref,
    panelVisible: !document.getElementById("attach-preview").hidden,
    protectedPath: body.textContent.includes(protectedPath),
    needsToken: body.textContent.includes(i18n.t("attachment.needToken")),
    text: body.textContent,
  };
  esc();
  await wait(80);
  // UPLOAD_DIR 内的文件 chip：同一链路真读到正文（不是只有 403 分支）
  state.items.length = 0;
  messages.renderMessages();
  const [item2] = mb.historyToItems([
    { role: "assistant", model: "test-model", ts: 21, blocks: [{ type: "text", index: 0, text: "附件 " + fx.text }] },
  ]);
  state.items.push(item2);
  messages.appendItemEl(item2);
  item2.el.querySelector(".file-chip")?.click();
  for (let i = 0; i < 100 && !body.textContent.includes(fx.marker); i += 1) await wait(50);
  out.uploadRead = body.textContent.includes(fx.marker);
  esc();
  await wait(80);
  // 真实临时 AGENT_DIR/state/agent-handoff/briefs/*.md（原始 bug1 路径形状）：同一链路真读到正文
  state.items.length = 0;
  messages.renderMessages();
  const [item3] = mb.historyToItems([
    { role: "assistant", model: "test-model", ts: 22, blocks: [{ type: "text", index: 0, text: "汇报 " + fx.brief }] },
  ]);
  state.items.push(item3);
  messages.appendItemEl(item3);
  item3.el.querySelector(".file-chip")?.click();
  for (let i = 0; i < 100 && !body.textContent.includes(fx.briefMarker); i += 1) await wait(50);
  out.briefPath = fx.brief;
  out.briefRead = body.textContent.includes(fx.briefMarker);
  out.errs = (window.__errs || []).length;
  esc();
  await wait(80);
  return out;
})()`;

/**
 * 场景 R13-ATT（dispatch-r13 W-ATT / U2）：输入区与行内编辑的附件卡片（可点/可移除）+ 已发送预览下载 + 403/无路径分支。
 * 为什么必须真 DOM：卡片点击要真触发查看器/预览面板；「新上传不裸拼 [附件] 文本」与「提交尾注 = 剩余卡片」
 * 只有让 inline-edit.js 走完整链路（上传真打 /v1/upload、提交 mock 掉 /tree 与 /prompt）才能钉住语义。
 */
const SCENARIO_R13_ATT = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    const fx = ${FIXTURE};
    const ONE_PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const composer = await import(modUrl("composer.js"));
    const { state } = await import(modUrl("state.js"));
    const messagesMod = await import(modUrl("messages.js"));
    const mb = await import(modUrl("model-blocks.js"));
    const inlineEdit = await import(modUrl("inline-edit.js"));
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitFor = async (fn, tries = 100, ms = 40) => {
      for (let i = 0; i < tries; i += 1) { if (fn()) return true; await wait(ms); }
      return Boolean(fn());
    };
    const esc = () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    const out = { __r13att: true };

    // ---------- ① 输入区：图片（本地 data URL）+ 文档卡片 ----------
    const prevSessionId = state.sessionId;
    const prevDraftKey = state.draftKey;
    state.sessionId = "r13-att";
    state.draftKey = "r13-att";
    state.streaming = false;
    state.images = [{ type: "image", mimeType: "image/png", data: ONE_PIXEL }];
    state.docs = [{ name: "r1-attach-note.txt", path: fx.text }];
    composer.renderAttachments();
    const host = document.getElementById("attachments");
    const chips = () => [...host.querySelectorAll(".chip")];
    out.inputChips = chips().length;
    out.inputHostHidden = host.hidden === true;
    out.inputOpens = host.querySelectorAll(".chip .chip-open").length;
    out.inputRemoves = host.querySelectorAll(".chip .chip-remove").length;
    out.inputThumb = Boolean(host.querySelector(".chip .chip-open img"));
    out.inputAria = chips().map((c) => c.querySelector(".chip-open")?.getAttribute("aria-label") ?? "");

    // 点图片卡片 ⇒ 全屏查看器 + 下载入口（本地 data URL）
    chips()[0].querySelector(".chip-open").click();
    await waitFor(() => document.getElementById("image-viewer-img").naturalWidth > 0, 60);
    const viewer = document.getElementById("image-viewer");
    const dl = document.getElementById("image-viewer-download");
    out.inputViewerOpen = !viewer.hidden && viewer.checkVisibility();
    out.inputViewerSrc = document.getElementById("image-viewer-img").getAttribute("src") || "";
    out.inputViewerNatural = document.getElementById("image-viewer-img").naturalWidth;
    out.inputViewerDownloadVisible = !dl.hidden && dl.checkVisibility();
    out.inputViewerDownloadHref = dl.getAttribute("href") || "";
    out.inputViewerDownloadName = dl.getAttribute("download") || "";
    esc();
    await wait(60);
    out.inputViewerClosed = viewer.hidden === true && dl.hidden === true;

    // 点文档卡片 ⇒ 右侧预览面板 + 真读到内容
    const body = document.getElementById("attach-preview-body");
    chips()[1].querySelector(".chip-open").click();
    await waitFor(() => body.textContent.includes(fx.marker), 100);
    out.inputPreviewOpen = !document.getElementById("attach-preview").hidden;
    out.inputPreviewRead = body.textContent.includes(fx.marker);
    esc();
    await wait(60);

    // 移除文档 ⇒ 视图与 state 同步（images 1 / docs 0）；再移除图片 ⇒ 空则 hidden
    chips()[1].querySelector(".chip-remove").click();
    out.afterRemoveDoc = { chips: chips().length, images: state.images.length, docs: state.docs.length, hidden: host.hidden === true };
    chips()[0].querySelector(".chip-remove").click();
    out.afterRemoveAll = { chips: chips().length, images: state.images.length, docs: state.docs.length, hidden: host.hidden === true };

    // ---------- ② 403 分支（路径在 UPLOAD_DIR 外） ----------
    state.images = [];
    state.docs = [{ name: "r1-attach-outside.txt", path: fx.outside }];
    composer.renderAttachments();
    chips()[0].querySelector(".chip-open").click();
    const i18nMod = await import(modUrl("i18n.js"));
    const protectedPathText = i18nMod.t("attachment.protectedPath");
    await waitFor(() => body.textContent.includes(protectedPathText), 100);
    out.forbidden = { text: body.textContent, downloadLink: Boolean(body.querySelector(".attach-preview-download")) };
    esc();
    await wait(60);
    state.docs = [];
    composer.renderAttachments();

    // ---------- ③ 行内编辑：卡片 + 点开 + 移除 + 新上传不拼 [附件] + 失败保留 + 提交尾注 ----------
    state.items.length = 0;
    messagesMod.renderMessages();
    const [item] = mb.historyToItems([
      { role: "user", entryId: "r13-u1", text: "看这两个\\n\\n[附件] " + fx.text + "\\n[附件] " + fx.image, ts: 1 },
    ]);
    state.items.push(item);
    messagesMod.appendItemEl(item);
    const originalText = item.text;
    const started = inlineEdit.startInlineEdit(item);
    const editHost = () => document.querySelector(".msg-inline-edit .inline-edit-attachments");
    const editChips = () => [...(editHost()?.querySelectorAll(".chip") ?? [])];
    const editTextarea = () => document.querySelector(".msg-inline-edit .inline-edit-input");
    const editSend = () => document.querySelector(".msg-inline-edit .inline-edit-send");
    out.editStarted = started === true;
    out.editChips = editChips().length;
    out.editTextarea = editTextarea()?.value ?? "";
    out.editCardShape = { opens: editHost()?.querySelectorAll(".chip-open").length ?? 0, removes: editHost()?.querySelectorAll(".chip-remove").length ?? 0 };

    // 卡片可点：文档 → 预览正文（用关闭按钮，避免 Esc 被行内编辑先吃）
    editChips()[0].querySelector(".chip-open").click();
    await waitFor(() => body.textContent.includes(fx.marker), 100);
    out.editPreviewRead = body.textContent.includes(fx.marker);
    document.getElementById("attach-preview-close").click();
    await wait(40);
    // 图片 → 查看器 + /v1/files?path=…&download=1 下载入口
    editChips()[1].querySelector(".chip-open").click();
    await wait(60);
    const dl2 = document.getElementById("image-viewer-download");
    out.editImageViewer = {
      open: !document.getElementById("image-viewer").hidden,
      href: dl2.getAttribute("href") || "",
      name: dl2.getAttribute("download") || "",
      visible: !dl2.hidden,
    };
    document.getElementById("image-viewer-close").click();
    await wait(40);

    // 移除图片卡片 ⇒ 卡片减一、textarea 不变、原消息文本不变
    editChips()[1].querySelector(".chip-remove").click();
    out.afterEditRemoveImage = { chips: editChips().length, textarea: editTextarea()?.value ?? "", original: item.text === originalText };

    // 新上传 ⇒ 卡片出现（不把 [附件] 拼进 textarea）
    const fileInput = document.querySelector(".msg-inline-edit .inline-edit-attach input[type=file]");
    const dt = new DataTransfer();
    dt.items.add(new File(["new attachment body"], "r13-new.txt", { type: "text/plain" }));
    fileInput.files = dt.files;
    fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    await waitFor(() => editChips().length === 2, 150);
    out.afterUpload = {
      chips: editChips().length,
      names: editChips().map((c) => c.querySelector(".chip-name")?.textContent ?? ""),
      textarea: editTextarea()?.value ?? "",
      hasFootnoteInTextarea: (editTextarea()?.value ?? "").includes("[附件]"),
      newPath: editChips()[1]?.querySelector(".chip-open")?.title ?? "",
    };
    // 新上传卡片也可点开（读到 new attachment body）
    editChips()[1].querySelector(".chip-open").click();
    await waitFor(() => body.textContent.includes("new attachment body"), 120);
    out.uploadedPreviewRead = body.textContent.includes("new attachment body");
    document.getElementById("attach-preview-close").click();
    await wait(40);

    // 失败语义：回滚失败 ⇒ 编辑框/文本/卡片保留、不发 prompt、不改原消息
    const realFetch = window.fetch.bind(window);
    const calls = [];
    const fakeRes = (obj, status = 200) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(obj) });
    window.fetch = async (input, init = {}) => {
      const url = String(typeof input === "string" ? input : input?.url ?? "");
      const method = String(init?.method ?? "GET").toUpperCase();
      calls.push({ url, method, body: init?.body ? String(init.body) : "" });
      if (url.includes("/command")) return fakeRes({ error: { code: "boom", message: "mock rewind failed" } }, 500);
      return realFetch(input, init);
    };
    editSend().click();
    await wait(200);
    out.afterFailedSend = {
      editorStillOpen: Boolean(document.querySelector(".msg-inline-edit")),
      textarea: editTextarea()?.value ?? "",
      chips: editChips().length,
      sendDisabled: editSend()?.disabled === true,
      promptCalls: calls.filter((c) => c.url.includes("/prompt")).length,
      originalUnchanged: item.text === originalText,
    };

    // 提交语义：回滚成功 + prompt 收到尾注（剩余附件按 [附件] path 拼在正文尾）
    window.fetch = async (input, init = {}) => {
      const url = String(typeof input === "string" ? input : input?.url ?? "");
      const method = String(init?.method ?? "GET").toUpperCase();
      calls.push({ url, method, body: init?.body ? String(init.body) : "" });
      if (url.includes("/command")) return fakeRes({ ok: true });
      if (url.includes("/history")) return fakeRes({ messages: [], total: 0, nextBefore: null });
      if (url.includes("/prompt")) return fakeRes({ ok: true, claimed: false });
      return realFetch(input, init);
    };
    editSend().click();
    await waitFor(() => calls.some((c) => c.url.includes("/prompt")), 120);
    await wait(150);
    window.fetch = realFetch;
    const cmdCall = calls.find((c) => c.url.includes("/command"));
    const promptCall = calls.find((c) => c.url.includes("/prompt"));
    out.submit = {
      commandUrl: cmdCall?.url ?? "",
      commandBody: cmdCall?.body ?? "",
      promptUrl: promptCall?.url ?? "",
      promptBody: promptCall?.body ?? "",
      editorGone: !document.querySelector(".msg-inline-edit"),
    };

    // ---------- ④ 取消语义（另一条：老 📎 无路径附件卡片可点/可删，取消后原消息原样） ----------
    state.streaming = false;
    state.items.length = 0;
    messagesMod.renderMessages();
    const [item2] = mb.historyToItems([
      { role: "user", entryId: "r13-u2", text: "取消用例\\n\\n📎 old-name.png", ts: 2 },
    ]);
    state.items.push(item2);
    messagesMod.appendItemEl(item2);
    const item2Text = item2.text;
    const bubble2 = item2.refs.bubble.textContent;
    inlineEdit.startInlineEdit(item2);
    const legacyChips = () => [...document.querySelectorAll(".msg-inline-edit .inline-edit-attachments .chip")];
    out.legacy = { chips: legacyChips().length, name: legacyChips()[0]?.querySelector(".chip-name")?.textContent ?? "" };
    legacyChips()[0].querySelector(".chip-open").click();
    await waitFor(() => body.textContent.includes("只有文件名"), 60);
    out.legacyPreview = body.textContent;
    document.getElementById("attach-preview-close").click();
    await wait(40);
    legacyChips()[0].querySelector(".chip-remove").click();
    out.legacyAfterRemove = legacyChips().length;
    document.querySelector(".msg-inline-edit .inline-edit-cancel").click();
    await wait(60);
    out.cancel = {
      editorGone: !document.querySelector(".msg-inline-edit"),
      textUnchanged: item2.text === item2Text,
      bubbleRestored: item2.editing === false && item2.refs.bubble.hidden === false && item2.refs.bubble.textContent === bubble2,
    };

    // cleanup
    state.images = [];
    state.docs = [];
    composer.setStreamingUi(false);
    composer.renderAttachments();
    state.items.length = 0;
    messagesMod.renderMessages();
    state.sessionId = prevSessionId;
    state.draftKey = prevDraftKey;
    out.errs = (window.__errs || []).length;
    return out;
  } catch (e) { return { __r13att: true, thrown: String((e && e.stack) || e) }; }
})()`;

/**
 * 场景 CSS-GEOM（L-CSS 复核 P2-3）：把四条**像素**读数搬进仓内门（此前只有静态规则 + 仓外临时探针）。
 *   ① 30 条空壳 `.msg` 不得各吃一个 12px gap（两条可见气泡间距 = `.messages` gap 12px，不是 360px）；
 *   ② 模型/强度档图标按钮宽 28–40px；
 *   ③ 侧栏默认 264px + 搜索框仍 ≥170px，刷新键与排序键同排且刷新键在 `#workspace-sort-row` 内；
 *   ④ 附件两张卡横排 Δtop ≈0（在场景 F 里量，见 cardTopDelta）。
 * 视口 1000×800（L-CSS 探针的复现档；桌面 ≥900 侧栏可见、composer 一行）。
 */
const SCENARIO_CSS_GEOM = `(async () => {
  ${MODULE_URL_HELPER}
  const mb = await import(modUrl("model-blocks.js"));
  const messages = await import(modUrl("messages.js"));
  const { state } = await import(modUrl("state.js"));
  const msgs = [{ role: "user", entryId: "cg-u0", text: "上一条", ts: 1 }];
  for (let i = 0; i < 30; i += 1) msgs.push({ role: "assistant", entryId: "cg-e" + i, model: "m", ts: 2, blocks: [] });
  msgs.push({ role: "user", entryId: "cg-u1", text: "下一条", ts: 3 });
  const items = mb.historyToItems(msgs);
  state.items.length = 0;
  for (const it of items) state.items.push(it);
  messages.renderMessages({ keepScroll: false });
  const raf = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  await raf();
  const box = document.getElementById("messages");
  const visibleMsgs = [...box.querySelectorAll(".msg.user")].filter((el) => getComputedStyle(el).display !== "none")
    .map((el) => el.getBoundingClientRect());
  const gap = visibleMsgs.length >= 2 ? Math.round((visibleMsgs[1].top - visibleMsgs[0].bottom) * 10) / 10 : null;
  const shells = [...box.querySelectorAll(".msg.assistant")];
  const shellHidden = shells.filter((el) => getComputedStyle(el).display === "none").length;
  const thinkLabel = document.getElementById("thinking-select")?.closest(".select, label");
  const modelLabel = document.getElementById("model-select")?.closest("label");
  const drawer = document.getElementById("drawer");
  const wasHidden = drawer?.hidden ?? true;
  if (drawer) drawer.hidden = false;
  await raf();
  const drawerWidth = drawer ? Math.round(drawer.getBoundingClientRect().width) : null;
  const sortRow = document.getElementById("workspace-sort-row");
  const refresh = document.getElementById("btn-refresh");
  const sortBtn = document.getElementById("btn-sort-workspaces");
  const sameLine = Boolean(refresh && sortBtn)
    && Math.abs(refresh.getBoundingClientRect().top - sortBtn.getBoundingClientRect().top) <= 2;
  const refreshInSortRow = Boolean(refresh && sortRow && sortRow.contains(refresh));
  const search = document.getElementById("session-search");
  const searchWidth = search ? Math.round(search.getBoundingClientRect().width) : null;
  const settingsBtn = document.getElementById("btn-settings");
  const settingsSameRow = (() => {
    if (!settingsBtn || !search) return false;
    const sb = settingsBtn.getBoundingClientRect();
    const si = search.getBoundingClientRect();
    return Math.abs((sb.top + sb.bottom) / 2 - (si.top + si.bottom) / 2) <= 3 && sb.left >= si.right - 2;
  })();
  if (drawer) drawer.hidden = wasHidden;
  return {
    __css: "cssGeom",
    gap,
    shellTotal: shells.length,
    shellHidden,
    thinkWidth: thinkLabel ? Math.round(thinkLabel.getBoundingClientRect().width) : null,
    modelWidth: modelLabel ? Math.round(modelLabel.getBoundingClientRect().width) : null,
    drawerWidth,
    sameLine,
    refreshInSortRow,
    searchWidth,
    settingsSameRow,
    errs: (window.__errs || []).length,
  };
})()`;

/**
 * 场景 G（web-layout-r1 G1–G5 + D1–D5；web-fix-r2 P7 真悬浮）：会话页**纵向瘦身**的真几何。
 * 用户 2026-12-14 19:23 追加：「↑ 最早 / ↓ 最新」两条占位横条（各 40px）挤掉正文 ⇒ 改真悬浮
 * （行容器 absolute 零高 + pointer-events:none，胶囊 auto；`#messages` 预留 padding-bottom 让末行可滚出胶囊；
 * 非激活不可见；`#peek-note` 搬出 `#jump-row` 住 composer 流内行）。
 * 为什么必须真 DOM：这些判据全是**像素**（行容器是否零高、末行能否滚出胶囊、窄屏是否横溢），静态断言只钉结构。
 *
 * 量的是什么：
 *   - `ratio` = `#messages.clientHeight / window.innerHeight`（G1）；
 *   - `chrome` = **除 `.topbar` 外**的常驻占位条（`#history-more` / `#jump-oldest-row` / `#jump-row` /
 *     `#session-actions`，已并进某条的子孙不重复计）高度之和（G2，浮起的行容器高度 0 不计）；
 *   - `rowHeights` / `rowPosition` / `rowPointer` / `pillPointer` / `paddingBottom` / `reachGap`（D3′①②③）；
 *   - `scrollWidth/clientWidth`（G4 窄屏不许横溢）。
 * 同一份表达式在 1400×900 与 420×800 各跑一次（`LAYOUT_VIEWPORTS`）；P7-d 的贴底/上滚点击在 `SCENARIO_G_ROLL`。
 */
const SCENARIO_G_MEASURE = `(async () => {
  ${MODULE_URL_HELPER}
  // 夹具：渲染够长的正文，让「滚到 scrollHeight 后末行仍能滚出胶囊」（P7-c 可达性）可测。
  if (!window.__gReady) {
    const mb = await import(modUrl("model-blocks.js"));
    const messages = await import(modUrl("messages.js"));
    const { state } = await import(modUrl("state.js"));
    const sessions = await import(modUrl("sessions.js"));
    sessions.applyProcessFolded(false);
    const long = Array.from({ length: 16 }, (_, i) =>
      "G 段 " + (i + 1) + "：" + "内容足够长，让正文产生可滚动高度。".repeat(10)).join("\\n\\n");
    const items = mb.historyToItems([
      { role: "user", entryId: "g-u0", text: "G 起点", ts: 1 },
      { role: "assistant", entryId: "g-a0", model: "g-model", ts: 2, blocks: [{ type: "text", index: 0, text: long }] },
      { role: "assistant", entryId: "g-a1", model: "g-model", ts: 3, blocks: [{ type: "text", index: 0, text: "G 末尾正文" }] },
    ]);
    state.sessionId = "g-render-session";
    state.historyRaw = [];
    state.historyTotal = 0;
    state.historyHasMore = false;
    state.items = items;
    messages.renderMessages({ keepScroll: true });
    window.__gReady = true;
  }
  const box = document.getElementById("messages");
  const raf = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  // 每次量之前回到顶部：上一趟滚到底会触发 pinned ⇒ 隐藏 ↓ 最新 + 排一帧 refreshJumpRow。
  if (box.scrollTop > 0) {
    box.scrollTop = 0;
    await raf();
  }
  const show = (id, text) => {
    const el = document.getElementById(id);
    if (!el) return false;
    if (typeof text === "string") el.textContent = text;
    el.hidden = false;
    return true;
  };
  // 四个条件一次性摆出来：有会话（动作条）/ 还有更早（加载更早 + ↑ 最早）/ 不在底部（↓ 最新）/ 只读（peek 文案）。
  // 固定条的**存在性**不在本场景里判（D5 判 DOM+可点）；这里量的是它们都在场时的纵向占位。
  show("session-actions");
  show("history-more");
  show("btn-load-history", "加载更早（40/1200）");
  show("jump-oldest-row");
  show("btn-jump-oldest");
  show("jump-row");
  show("btn-jump");
  show("peek-note", "未运行 · 发送即启动（这条会话没有活写者，发送会接管）");
  const prompt = document.getElementById("prompt");
  if (prompt) prompt.value = "量版面";
  await raf();

  const rectOf = (el) => {
    const r = el.getBoundingClientRect();
    return {
      top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height,
      cx: (r.left + r.right) / 2, cy: (r.top + r.bottom) / 2,
    };
  };
  const visible = (el) => Boolean(el) && !el.hidden && el.getClientRects().length > 0 && el.getBoundingClientRect().height > 0;
  const round = (n) => Math.round(n * 100) / 100;
  const m = rectOf(box);
  const topbar = document.querySelector(".topbar");
  const footerRect = rectOf(document.querySelector(".composer"));
  const rowOldest = document.getElementById("jump-oldest-row");
  const rowLatest = document.getElementById("jump-row");
  const oldest = document.getElementById("btn-jump-oldest");
  const load = document.getElementById("btn-load-history");
  const latest = document.getElementById("btn-jump");
  const peek = document.getElementById("peek-note");

  // P7-a：行容器零高 + 不占 flex flow（与「两条都 display:none」比 #messages 高度差 ≤ 2px）。
  const messagesHeight = Math.round(m.height);
  const heightWithRows = box.clientHeight;
  rowOldest.style.display = "none";
  rowLatest.style.display = "none";
  const heightWithoutRows = box.clientHeight;
  rowOldest.style.display = "";
  rowLatest.style.display = "";
  const rowHeights = [round(rowOldest.getBoundingClientRect().height), round(rowLatest.getBoundingClientRect().height)];

  // 常驻占位条：A（会话动作）/ B（更早条）/ D（底部条）。浮起的行容器高度 0 ⇒ 不进 chrome；
  // 只数**最外层**（已并进某条的子孙不重复计）。P7 起只剩 #peek-note（composer 流内行）在 chrome 里。
  const CHROME_IDS = ["session-actions", "history-more", "jump-oldest-row", "jump-row", "peek-note"];
  // 浮起的行容器（absolute 零高）及其子件不占纵向空间：不计入 chrome（只数流内的 peek-note / 条件条）。
  const candidates = CHROME_IDS
    .map((id) => document.getElementById(id))
    .filter((el) => visible(el) && !el.closest(".topbar") && !el.closest(".jump-row"));
  const chrome = candidates
    .filter((el) => !candidates.some((other) => other !== el && other.contains(el)))
    .map((el) => ({ id: el.id, height: round(el.getBoundingClientRect().height) }));
  const chromeSum = round(chrome.reduce((sum, row) => sum + row.height, 0));

  const o = rectOf(oldest);
  const l = rectOf(load);
  const la = rectOf(latest);
  const p = rectOf(peek);
  const paddingBottom = parseFloat(getComputedStyle(box).paddingBottom) || 0;
  const pillHeight = round(la.height);

  // D5：本批涉及的每个入口都还在 DOM 里且可点（可见 + 未禁用）。在滚动可达性之前量（滚到底会先隐藏胶囊）。
  const clickable = {};
  for (const id of ["act-usage", "btn-load-history", "btn-jump-oldest", "btn-jump", "peek-note"]) {
    const el = document.getElementById(id);
    clickable[id] = Boolean(el) && el.getClientRects().length > 0 && el.disabled !== true;
  }

  // N2（user-todo-20261220）：顶栏用量是四等份饼图 SVG（不是 Unicode ◔），点击仍开 #usage-stats 弹层。
  const usageBtn = document.getElementById("act-usage");
  const usageSvg = usageBtn ? usageBtn.querySelector("svg.usage-pie") : null;
  const usageSvgRect = usageSvg ? usageSvg.getBoundingClientRect() : null;
  const usageSegs = usageSvg ? [...usageSvg.querySelectorAll(".usage-pie-seg")] : [];
  const usagePie = {
    svg: Boolean(usageSvg),
    segs: usageSegs.length,
    lit: usageSegs.filter((seg) => seg.classList.contains("lit")).length,
    opacities: usageSegs.map((seg) => Number(getComputedStyle(seg).opacity)),
    segFills: [...new Set(usageSegs.map((seg) => getComputedStyle(seg).fill))],
    width: usageSvgRect ? Math.round(usageSvgRect.width * 100) / 100 : 0,
    height: usageSvgRect ? Math.round(usageSvgRect.height * 100) / 100 : 0,
    visible: Boolean(usageSvgRect && usageSvgRect.width > 0 && usageSvgRect.height > 0 && usageSvg.getClientRects().length > 0),
    ariaLabel: usageBtn ? (usageBtn.getAttribute("aria-label") || "") : "",
    title: usageBtn ? (usageBtn.getAttribute("title") || "") : "",
    text: usageBtn ? usageBtn.textContent.trim() : "",
    svgAriaHidden: usageSvg ? usageSvg.getAttribute("aria-hidden") : null,
    svgFocusable: usageSvg ? usageSvg.getAttribute("focusable") : null,
  };
  let usageOpens = false;
  const usageModal = document.getElementById("usage-stats");
  if (usageBtn && usageModal) {
    usageBtn.click();
    usageOpens = usageModal.hidden === false;
    const closeUsage = document.getElementById("usage-stats-close");
    if (closeUsage) closeUsage.click();
    if (!usageModal.hidden) usageModal.hidden = true;
  }

  // usage-pie-r1：饼图点亮格数由 stats.contextUsage.percent 按 25/50/75/100 基线驱动
  // （无 stats / 0% / 清会话 ⇒ 0 格）。走页面同一份 timeline 模块的 applyStats（生产路径）。
  const pieState = () => {
    const segs = [...document.querySelectorAll("#act-usage .usage-pie-seg")];
    return {
      lit: segs.filter((seg) => seg.classList.contains("lit")).length,
      opacities: segs.map((seg) => Number(getComputedStyle(seg).opacity)),
    };
  };
  const usageGauge = { initial: pieState(), probes: [] };
  const timelineForPie = await import(modUrl("timeline.js"));
  for (const pct of [0, 24.9, 25, 50, 75, 100, 150]) {
    timelineForPie.applyStats({ contextUsage: { percent: pct } });
    usageGauge.probes.push({ pct, ...pieState() });
  }
  timelineForPie.applyStats({ contextUsage: null });
  usageGauge.noContext = pieState();
  timelineForPie.applyStats(null);
  usageGauge.cleared = pieState();

  // P7-c 顶可达性（复核 P1-1）：scrollTop=0 时首条可见正文必须在「↑ 最早」胶囊底之下（不被永久压住）。
  box.scrollTop = 0;
  await raf();
  const firstContent = [...box.children].find((el) => visible(el)) ?? null;
  const firstContentTop = firstContent ? round(firstContent.getBoundingClientRect().top) : null;
  const oldestPillBottom = round(o.bottom);
  const topReachGap = firstContentTop === null ? null : round(firstContentTop - oldestPillBottom);

  // P7-c 可达性：滚到最底后，最后一条正文的 bottom 必须 ≤ 胶囊名义位置 top - 4
  // （胶囊底部 = 行容器底部：零高行 align-items:flex-end，胶囊在容器上方溢出）。
  const rowLatestRect = rectOf(rowLatest);
  const nominalPillTop = round(rowLatestRect.bottom - pillHeight);
  box.scrollTop = box.scrollHeight;
  await raf();
  const bubbles = [...box.querySelectorAll(".msg .bubble")].filter((el) => el.getBoundingClientRect().height > 0);
  const lastBubble = bubbles[bubbles.length - 1] ?? null;
  const lastBubbleBottom = lastBubble ? round(lastBubble.getBoundingClientRect().bottom) : null;
  const reachGap = lastBubbleBottom === null ? null : round(nominalPillTop - lastBubbleBottom);
  const scrollable = box.scrollHeight > box.clientHeight + 100;
  const atBottomHidden = latest.hidden;

  // 窄屏能不能真用：输入框有没有宽度、发送键有没有被挤出视口（body{overflow:hidden} + .app{fixed}
  // ⇒ 内容横溢**不会**让 document.scrollingElement.scrollWidth 变大，光靠那条判据会假绿）。
  const sendBtn = document.getElementById("btn-send");
  const row = document.querySelector(".composer-row");
  const rowKids = row ? [...row.children].filter((el) => !el.hidden) : [];
  const composerOverflowIds = rowKids
    .filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1)
    .map((el) => el.id || el.className);
  const scrolling = document.scrollingElement;
  return {
    __g: true,
    viewport: { width: window.innerWidth, height: window.innerHeight },
    messagesHeight,
    messagesTop: Math.round(m.top),
    messagesBottom: Math.round(m.bottom),
    ratio: Math.round((m.height / window.innerHeight) * 1000) / 1000,
    topbarHeight: topbar ? Math.round(topbar.getBoundingClientRect().height) : null,
    chrome,
    chromeSum,
    rowHeights,
    rowPosition: [getComputedStyle(rowOldest).position, getComputedStyle(rowLatest).position],
    rowPointer: [getComputedStyle(rowOldest).pointerEvents, getComputedStyle(rowLatest).pointerEvents],
    pillPointer: [getComputedStyle(oldest).pointerEvents, getComputedStyle(load).pointerEvents, getComputedStyle(latest).pointerEvents],
    flexFlowDelta: Math.abs(heightWithRows - heightWithoutRows),
    paddingBottom,
    pillHeight,
    oldestTopGap: round(o.top - m.top),
    bTopGap: round(Math.abs(o.top - l.top)),
    bBottoms: [Math.round(o.bottom), Math.round(l.bottom)],
    latestRightGap: round(m.right - la.right),
    latestBottomGap: round(footerRect.top - la.bottom),
    peekInComposer: Boolean(peek.closest(".composer")),
    peekInJumpRow: Boolean(peek.closest("#jump-row")),
    reachGap,
    lastBubbleBottom,
    nominalPillTop,
    topReachGap,
    firstContentTop,
    oldestPillBottom,
    scrollable,
    atBottomHidden,
    clickable,
    usagePie,
    usageGauge,
    usageOpens,
    sendRight: sendBtn ? Math.round(sendBtn.getBoundingClientRect().right) : null,
    promptWidth: prompt ? Math.round(prompt.getBoundingClientRect().width) : null,
    composerOverflowIds,
    scrollWidth: scrolling ? scrolling.scrollWidth : 0,
    clientWidth: scrolling ? scrolling.clientWidth : 0,
  };
})()`;

/**
 * 场景 G-ROLL（P7-d / D3′④ + X18）：浮起胶囊的**非激活不可见 + 点击仍生效**。
 * 真滚：贴底 ⇒ 双键都不可见（hidden / opacity 0）；上滚 400px ⇒ 方向 older，只弹 `↑ 最早`（opacity 1）；
 * 下滚一截（未贴底）⇒ 方向 newer，只弹 `↓ 最新`；真 `.click()` ⇒ 回到底部、pinned=true、胶囊再次不可见。
 * 同一份夹具（SCENARIO_G_MEASURE 已渲染的长正文）。
 */
const SCENARIO_G_ROLL = `(async () => {
  ${MODULE_URL_HELPER}
  const { state } = await import(modUrl("state.js"));
  const box = document.getElementById("messages");
  const latest = document.getElementById("btn-jump");
  const oldest = document.getElementById("btn-jump-oldest");
  const raf = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const snap = (el) => ({
    hidden: el.hidden,
    opacity: getComputedStyle(el).opacity,
    visible: !el.hidden && el.getClientRects().length > 0
      && el.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
  });
  // 先上滚再滚到底：确保真触发一次 scroll 事件（pinned 判据与胶囊显隐由它落）
  box.scrollTop = Math.max(0, box.scrollTop - 600);
  await wait(140);
  await raf();
  box.scrollTop = box.scrollHeight;
  await wait(180);
  await raf();
  const atBottom = {
    scrollTop: Math.round(box.scrollTop),
    scrollHeight: Math.round(box.scrollHeight),
    clientHeight: Math.round(box.clientHeight),
    pinned: state.pinned,
    direction: state.jumpDirection,
    latest: snap(latest),
    oldest: snap(oldest),
  };
  // 上滚 400px ⇒ 方向 older：只弹「↑ 最早」，不弹「↓ 最新」（X18 同 android 0.52.0）
  box.scrollTop = Math.max(0, box.scrollTop - 400);
  await wait(180);
  await raf();
  const up = {
    scrollTop: Math.round(box.scrollTop),
    pinned: state.pinned,
    direction: state.jumpDirection,
    latest: snap(latest),
    oldest: snap(oldest),
  };
  // 再下滚一截（未贴底）⇒ 方向 newer：只弹「↓ 最新」，不弹「↑ 最早」
  box.scrollTop = Math.min(box.scrollHeight, box.scrollTop + 200);
  await wait(180);
  await raf();
  const down = {
    scrollTop: Math.round(box.scrollTop),
    pinned: state.pinned,
    direction: state.jumpDirection,
    latest: snap(latest),
    oldest: snap(oldest),
  };
  // 真点「↓ 最新」⇒ 回到底部、pinned=true、胶囊再次不可见（点击仍生效）
  latest.click();
  await wait(180);
  await raf();
  const clicked = {
    scrollTop: Math.round(box.scrollTop),
    scrollHeight: Math.round(box.scrollHeight),
    clientHeight: Math.round(box.clientHeight),
    pinned: state.pinned,
    direction: state.jumpDirection,
    latest: snap(latest),
  };
  return {
    __gRoll: true,
    atBottom,
    up,
    down,
    clicked,
    moved: atBottom.scrollTop - up.scrollTop,
  };
})()`;

/**
 * 场景 G-WHEEL（R-E）：滚轮落在「↑ 最早 / ↓ 最新」胶囊上必须照样滚正文，不能吞掉。
 * 胶囊是 `#messages` 的兄弟浮层（pointer-events:auto），真浏览器里滚轮命中它时默认不滚正文；
 * 这里在真页面派发可取消的 WheelEvent 到胶囊（bubbles:true）验证 jump-row.js 的转发：
 *   - 上滚 -120 / 下滚 +80 都 preventDefault 且 `#messages.scrollTop` 同步变化；
 *   - 聚焦胶囊后滚轮仍转发（不破坏焦点）；真实行容器空白（非 .jump 目标）不接管；
 *   - 真点「↓ 最新」仍回到底部（不破坏点击/显隐链路）。
 */
const SCENARIO_G_WHEEL = `(async () => {
  const box = document.getElementById("messages");
  const oldest = document.getElementById("btn-jump-oldest");
  const latest = document.getElementById("btn-jump");
  const oldestRow = document.getElementById("jump-oldest-row");
  const row = document.getElementById("jump-row");
  if (!box || !oldest || !latest || !oldestRow || !row) return { __gWheel: true, present: false };
  const raf = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // 先停在中段（上下都有滚动余量）并让 scroll/rAF 链落定，再强制胶囊可见（显隐判据归 D3′④）
  box.scrollTop = 600;
  await wait(160);
  await raf();
  oldestRow.hidden = false; oldest.hidden = false;
  row.hidden = false; latest.hidden = false;
  await raf();
  const fire = (target, deltaY) => {
    const ev = new WheelEvent("wheel", { deltaY, deltaMode: 0, bubbles: true, cancelable: true });
    target.dispatchEvent(ev);
    return { prevented: ev.defaultPrevented, scrollTop: Math.round(box.scrollTop) };
  };
  const before = Math.round(box.scrollTop);
  const up = fire(oldest, -120);
  const down = fire(latest, 80);
  oldest.focus();
  const focused = document.activeElement === oldest;
  const focusUp = fire(oldest, -60);
  // 行容器空白处（target 不是 .jump 胶囊）不接管：不 preventDefault、不动正文滚动
  const onRow = fire(row, 120);
  const afterRow = Math.round(box.scrollTop);
  // 真点「↓ 最新」仍生效（点击/显隐不受滚轮转发影响）
  latest.click();
  await wait(180);
  await raf();
  const clickedDistance = Math.round(box.scrollHeight - box.scrollTop - box.clientHeight);
  return {
    __gWheel: true,
    present: true,
    before,
    up,
    down,
    focused,
    focusUp,
    onRow,
    afterRow,
    clickedAtBottom: clickedDistance <= 2,
    clickedDistance,
  };
})()`;

/**
 * 场景 H（web-scroll-anchor-r1 S1–S6）：AI 工作过程（思考/工具）重排**不许把视口顶走**。
 *
 * 用户 2026-12-14 18:3x：「AI 工作过程的思考和工具调用引发的排版重排会让用户会话页面焦点跳变」——
 * 安卓已解决（`ReadAnchor.kt` / `FollowGate.kt` / `ExpandAnchor.kt` / `ChatScrollBar.kt`），本批把语义搬到 web。
 *
 * 为什么必须真 DOM：判据全是**像素**（锚点那条的 `getBoundingClientRect().top` 漂移 / `scrollTop` 写入次数），
 * 而且成因在浏览器布局里（`<details>` 折叠、块重贴改高度），静态断言看不出跳变。
 *
 * 夹具（同一页里一路滚下来）：`H 起点` → A0（~1400px 长正文，S1 让它流式变长）→ 过程组（思考 18 段 + 工具卡，
 * 本轮在跑 ⇒ 自动展开，S2 往里加工具卡、S3 折叠/展开它）→ **`H 锚点提问`（阅读锚）** → A2（下方留量）。
 */
const SCENARIO_H_SETUP = `(async () => {
  ${MODULE_URL_HELPER}
  const mb = await import(modUrl("model-blocks.js"));
  const messages = await import(modUrl("messages.js"));
  const timeline = await import(modUrl("timeline.js"));
  const { state } = await import(modUrl("state.js"));
  const sessions = await import(modUrl("sessions.js"));
  const paras = (label, n) => Array.from({ length: n }, (_, i) =>
    label + " 第 " + (i + 1) + " 段：" + "这一段足够长，保证在 1280px 宽的会话页里换到两行以上。".repeat(3)).join("\\n\\n");
  window.__hParas = paras;
  state.sessionId = "h-render-session";
  sessions.applyProcessFolded(false);
  state.marks = [];
  state.items.length = 0;
  const items = mb.historyToItems([
    { role: "user", entryId: "h-u0", text: "H 起点", ts: 1 },
    { role: "assistant", entryId: "h-a0", model: "h-model", ts: 2, blocks: [{ type: "text", index: 0, text: paras("A0", 24) }] },
    { role: "assistant", entryId: "h-a1", model: "h-model", ts: 3, blocks: [
      { type: "thinking", index: 0, text: paras("思考", 18) },
      { type: "toolCall", index: 1, id: "h-tool-1", name: "bash", args: { cmd: "ls" } },
    ] },
    { role: "user", entryId: "h-u1", text: "H 锚点提问", ts: 4 },
    { role: "assistant", entryId: "h-a2", model: "h-model", ts: 5, blocks: [{ type: "text", index: 0, text: paras("A2", 40) }] },
  ]);
  items[2].streaming = true; // 这一轮还在跑 ⇒ 过程组自动展开：组体高度是真实的（S2/S3 才有东西可动）
  for (const it of items) state.items.push(it);
  messages.renderMessages({ keepScroll: false });
  await new Promise((r) => requestAnimationFrame(r));
  const box = document.getElementById("messages");
  const anchorEl = state.items.find((it) => it.entryId === "h-u1").el;
  // 用户正读到「H 锚点提问」：把它滚到视口顶，上方内容一变就会被顶走
  box.scrollTop += anchorEl.getBoundingClientRect().top - box.getBoundingClientRect().top;
  await new Promise((r) => setTimeout(r, 120)); // 等 scroll 事件结算 pinned / lastScrollTop
  window.__h = { items, messages, timeline, state, box, anchorEl };
  const group = document.querySelector("#messages .process-group");
  return {
    __h: "setup",
    itemCount: state.items.length,
    groupOpen: group ? group.open : null,
    groupBody: group ? group.querySelector(".process-group-body").offsetHeight : 0,
    scrollTop: Math.round(box.scrollTop),
    scrollHeight: Math.round(box.scrollHeight),
    clientHeight: Math.round(box.clientHeight),
    anchorOffset: Math.round(anchorEl.getBoundingClientRect().top - box.getBoundingClientRect().top),
    pinned: state.pinned,
  };
})()`;

/** 场景 H-S1：上方正文流式追加 5 次（每次 +300 字）⇒ 阅读锚那条的视口 top 漂移 ≤ 2px。 */
const SCENARIO_H_STREAM = `(async () => {
  const { messages, state, box, anchorEl } = window.__h;
  const grow = state.items.find((it) => it.entryId === "h-a0");
  const base = anchorEl.getBoundingClientRect().top;
  const drift = [];
  const heights = [];
  for (let i = 0; i < 5; i += 1) {
    grow.blocks[0].text += "\\n\\n" + "流式追加：" + "又长出来一段正文/思考，".repeat(30);
    messages.schedulePatch(grow); // 生产链路：80ms 节流 → patchItem
    await new Promise((r) => setTimeout(r, 170));
    drift.push(Math.round((anchorEl.getBoundingClientRect().top - base) * 10) / 10);
    heights.push(Math.round(grow.el.getBoundingClientRect().height));
  }
  return { __h: "s1", drift, maxDrift: Math.max(...drift.map(Math.abs)), heights, pinned: state.pinned, scrollTop: Math.round(box.scrollTop) };
})()`;

/** 场景 H-S2：过程组里新增 2 张工具卡（组体长高）⇒ 阅读锚漂移 ≤ 2px。 */
const SCENARIO_H_TOOLCARD = `(async () => {
  const { messages, state, anchorEl } = window.__h;
  const item = state.items.find((it) => it.entryId === "h-a1");
  const groupOf = () => item.el.querySelector(".process-group");
  const bodyH = () => (groupOf()?.querySelector(".process-group-body")?.offsetHeight ?? 0);
  const bodyBefore = bodyH();
  const base = anchorEl.getBoundingClientRect().top;
  const drift = [];
  let n = 1;
  for (const id of ["h-tool-2", "h-tool-3"]) {
    n += 1;
    item.blocks.push({
      kind: "toolCall", index: 8 + n, seq: item.blocks.length + n, key: "tool:" + id,
      tool: { id, name: "bash", args: { cmd: "echo " + n }, state: "done", preview: "ok " + n, isError: false, durationMs: 12 },
    });
    messages.patchItem(item); // 新工具卡 = 新块（组体长高）
    await new Promise((r) => setTimeout(r, 90));
    drift.push(Math.round((anchorEl.getBoundingClientRect().top - base) * 10) / 10);
  }
  const group = groupOf();
  return {
    __h: "s2",
    drift,
    maxDrift: Math.max(...drift.map(Math.abs)),
    cards: group ? group.querySelectorAll(".tool-card").length : 0,
    bodyGrew: bodyH() - bodyBefore,
    open: group ? group.open : null,
  };
})()`;

/**
 * 场景 H-S3：大组折叠/展开。
 * (a) 阅读锚在组**下方** ⇒ 折叠把它抽走的高度必须被补回来（漂移 ≤ 2px，第二笔残差 < 2px）；
 * (b) 用户点的就是自己正在读的那个组的**组头** ⇒ 组头不许被「无脑补偿」甩走（漂移 ≤ 2px、第一笔为 0）。
 */
const SCENARIO_H_FOLD = `(async () => {
  ${MODULE_URL_HELPER}
  const { state, box, anchorEl } = window.__h;
  const sa = await import(modUrl("scroll-anchor.js"));
  const raf = () => new Promise((r) => setTimeout(r, 90)); // toggle 是异步任务
  const item = state.items.find((it) => it.entryId === "h-a1");
  const group = item.el.querySelector(".process-group");
  const summary = group.querySelector("summary");
  const topIn = (el) => el.getBoundingClientRect().top - box.getBoundingClientRect().top;
  const settle = { deltaPx: Math.round(topIn(anchorEl)) }; // 视口顶就是锚点那条
  // (a) 锚点在组下方：折叠 ⇒ 组体被抽走
  const bodyOpen = group.querySelector(".process-group-body").offsetHeight;
  const seen = [];
  group.addEventListener("toggle", () => seen.push(group.open), true);
  summary.click();
  await raf();
  const collapsed = {
    drift: Math.round((topIn(anchorEl) - settle.deltaPx) * 10) / 10,
    open: group.open,
    bodyOpen,
    bodyAfter: group.querySelector(".process-group-body").offsetHeight,
    seen: [...seen],
    gated: JSON.parse(JSON.stringify(sa.anchorGate)),
    report: JSON.parse(JSON.stringify(sa.lastFoldReport ?? {})),
  };
  // 再展开一次（同一条通道）：锚点也不许动
  const settle2 = Math.round(topIn(anchorEl));
  summary.click();
  await raf();
  const expanded = {
    bodyGrew: group.querySelector(".process-group-body").offsetHeight - bodyOpen,
    drift: Math.round((topIn(anchorEl) - settle2) * 10) / 10,
    open: group.open,
    report: JSON.parse(JSON.stringify(sa.lastFoldReport ?? {})),
  };
  // (b) 组头为参照：把组头滚到视口顶（用户点的就是自己正在读的组头）
  let headerBefore = topIn(summary);
  let seeks = 0;
  for (; seeks < 4 && (headerBefore < -1 || headerBefore > 10); seeks += 1) {
    box.scrollTop += headerBefore;
    await raf();
    headerBefore = topIn(summary);
  }
  summary.click(); // 折叠
  await raf();
  const headerCase = {
    seeks,
    headerAt: Math.round(headerBefore * 10) / 10,
    headerDrift: Math.round((topIn(summary) - headerBefore) * 10) / 10,
    open: group.open,
    report: JSON.parse(JSON.stringify(sa.lastFoldReport ?? {})),
  };
  window.__h.foldA = { collapsed, expanded, headerCase };
  return { __h: "s3", ...window.__h.foldA };
})()`;

/** 场景 H-S4（R2 跟随闸）：上滑 200px ⇒ 失跟；再流式 5 次：阅读焦点不动、也**不被拽回底部**。 */
const SCENARIO_H_FOLLOW = `(async () => {
  const { messages, state, box, anchorEl } = window.__h;
  box.scrollTop -= 200; // 用户上滑 200px
  await new Promise((r) => setTimeout(r, 140));
  const pinnedAfterScrollUp = state.pinned;
  const grow = state.items.find((it) => it.entryId === "h-a0");
  const base = anchorEl.getBoundingClientRect().top;
  const drift = [];
  for (let i = 0; i < 5; i += 1) {
    grow.blocks[0].text += "\\n\\n" + "再追加一段：" + "内容继续变长，".repeat(40);
    messages.schedulePatch(grow);
    await new Promise((r) => setTimeout(r, 170));
    drift.push(Math.round((anchorEl.getBoundingClientRect().top - base) * 10) / 10);
  }
  return {
    __h: "s4",
    pinnedAfterScrollUp,
    pinned: state.pinned,
    drift,
    maxDrift: Math.max(...drift.map(Math.abs)),
    bottomGap: Math.round(box.scrollHeight - box.scrollTop - box.clientHeight),
  };
})()`;

/** 场景 H-S5（R4 互斥）：拖动进度轨期间追加内容 ⇒ `scrollTop` 写入次数 = 0。 */
const SCENARIO_H_MUTEX = `(async () => {
  ${MODULE_URL_HELPER}
  const { messages, state, box, timeline } = window.__h;
  state.marks = [{ entryId: "h-u1", index: 0, preview: "H 锚点提问", kind: "user" }];
  timeline.progressInvalidate();
  timeline.drawProgress();
  const bar = document.getElementById("scroll-progress");
  const rect = bar.getBoundingClientRect();
  const track = document.getElementById("scroll-progress-track").getBoundingClientRect();
  const pointer = (type) => new PointerEvent(type, {
    bubbles: true, cancelable: true, pointerId: 9, isPrimary: true, button: 0,
    clientX: rect.right - 6, clientY: track.top + track.height / 2,
  });
  bar.dispatchEvent(pointer("pointerdown"));
  await new Promise((r) => setTimeout(r, 80));
  const dragging = timeline.progress.dragging;
  // spy：把 scrollTop 的写入计数包起来（读写都透传给原 accessor）
  const proto = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
  let writes = 0;
  Object.defineProperty(box, "scrollTop", {
    configurable: true,
    get() { return proto.get.call(box); },
    set(v) { writes += 1; proto.set.call(box, v); },
  });
  const grow = state.items.find((it) => (it.blocks ?? []).some((block) => block.kind === "text"));
  for (let i = 0; i < 5; i += 1) {
    grow.blocks.find((block) => block.kind === "text").text += "\\n\\n" + "拖轨期间追加：" + "内容仍在流式变长，".repeat(30);
    messages.schedulePatch(grow);
    await new Promise((r) => setTimeout(r, 140));
  }
  delete box.scrollTop; // 还原 accessor
  bar.dispatchEvent(pointer("pointerup"));
  return { __h: "s5", dragging, writes, scrollTop: Math.round(box.scrollTop) };
})()`;

/** 场景 H-S6（S6 prepend 不回归）：既有「加载更早」的 entryId 锚定照旧成立。 */
const SCENARIO_H_PREPEND = `(async () => {
  const { messages, state, timeline, box, anchorEl } = window.__h;
  try {
    const mb = await import("/model-blocks.js");
    const anchor = timeline.captureScrollAnchor();
    // 参照 = 锚点记下的那一条（captureScrollAnchor 取的是视口顶那条，不一定是 h-u1）。
    // 重画会把整棵子树换掉：before 用旧元素量，after 按 entryId 重新取新元素。
    const beforeEl = state.items.find((it) => anchor?.entryId && it.entryId === anchor.entryId)?.el ?? anchorEl;
    const base = beforeEl.getBoundingClientRect().top;
    const scrollBefore = Math.round(box.scrollTop);
    const older = mb.historyToItems([
      { role: "user", entryId: "h-old-u0", text: "更早的一问", ts: -2 },
      { role: "assistant", entryId: "h-old-a0", model: "h-model", ts: -1, blocks: [{ type: "text", index: 0, text: window.__hParas("旧", 20) }] },
    ]);
    state.items.unshift(...older);
    messages.renderMessages({ keepScroll: true });
    timeline.restoreScrollAnchor(anchor);
    await new Promise((r) => setTimeout(r, 90));
    const afterEl = state.items.find((it) => anchor?.entryId && it.entryId === anchor.entryId)?.el
      ?? state.items[anchor?.index ?? 0]?.el ?? beforeEl;
    return {
      __h: "s6",
      thrown: "",
      entryId: anchor?.entryId ?? null,
      added: older.length,
      scrollMoved: Math.round(box.scrollTop) - scrollBefore,
      drift: Math.round((afterEl.getBoundingClientRect().top - base) * 10) / 10,
    };
  } catch (err) {
    return { __h: "s6", thrown: String((err && err.message) || err), entryId: null, added: 0, scrollMoved: 0, drift: 999 };
  }
})()`;

/**
 * 场景 H-LIVE（用户 2026-12-14 19:5x 新报：「ai生成工作过程的时候会话焦点不断被拉到底部」）：
 * 走**真实 SSE 事件序列**（`app.js#handleEvent` 的 assistant_start / thinking_delta / tool_start+tool_end ×3 /
 * text_delta / assistant_message / settled，每次工具卡都是新的 `.tool-card`、过程组随 streaming 自动展开，
 * 共 8 次高度增长），而不是静态夹具。
 *
 * A（用户上翻）：`scrollTop` 一次也不许增加（每个事件后都记一次；+1px 即红），`state.pinned` 全程 false；
 * B（用户贴底）：允许跟随到底，但相邻两次 `scrollTop` 单调不减（不许因重画抖位）；
 * C（上翻后点「↓ 最新」）：恢复跟随。
 */
const SCENARIO_H_LIVE_SETUP = `(async () => {
  ${MODULE_URL_HELPER}
  const messages = await import(modUrl("messages.js"));
  const mb = await import(modUrl("model-blocks.js"));
  const { state } = await import(modUrl("state.js"));
  const sessions = await import(modUrl("sessions.js"));
  const app = await import(modUrl("app.js"));
  const sa = await import(modUrl("scroll-anchor.js"));
  const paras = (label, n) => Array.from({ length: n }, (_, i) =>
    label + " 第 " + (i + 1) + " 段：" + "这一段足够长，保证在 1280px 宽的会话页里换到两行以上。".repeat(3)).join("\\n\\n");
  window.__hl = { app, messages, state, sessions, sa, paras, mb, box: document.getElementById("messages") };
  window.__hlReset = () => {
    state.sessionId = "h-live-session";
    sessions.applyProcessFolded(false);
    state.marks = [];
    state.items.length = 0;
    state.pinned = true;
    const items = mb.historyToItems([
      { role: "user", entryId: "hl-u0", text: "R 起点", ts: 1 },
      { role: "assistant", entryId: "hl-a0", model: "h-model", ts: 2, blocks: [{ type: "text", index: 0, text: paras("R0", 22) }] },
      { role: "user", entryId: "hl-u1", text: "R 上一问", ts: 3 },
      { role: "assistant", entryId: "hl-a1", model: "h-model", ts: 4, blocks: [{ type: "text", index: 0, text: paras("R1", 16) }] },
    ]);
    for (const it of items) state.items.push(it);
    messages.renderMessages({ keepScroll: false });
    return items;
  };
  window.__hlReset();
  await new Promise((r) => setTimeout(r, 120));
  const box = window.__hl.box;
  return { __h: "liveSetup", items: state.items.length, scrollTop: Math.round(box.scrollTop), bottomGap: Math.round(box.scrollHeight - box.scrollTop - box.clientHeight), pinned: state.pinned };
})()`;
/**
 * A + C：用户上翻 200px 后喂整段流式（8 次高度增长）⇒ scrollTop 一次也不许增加；再点「↓ 最新」恢复跟随。
 * 顺带记录阅读锚（视口顶那条）的位移：上翻后 AI 在**视口下方**生成，锚点也不该动。
 */
const SCENARIO_H_LIVE_UP = `(async () => {
  try {
  const { app, messages, state, box } = window.__hl;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  box.scrollTop -= 200; // 用户上翻 200px
  await wait(150);
  const pinnedAfterScrollUp = state.pinned;
  const top0 = Math.round(box.scrollTop);
  const boxTop = () => box.getBoundingClientRect().top;
  const anchorItem = state.items.find((it) => it.el && it.el.getBoundingClientRect().bottom > boxTop() + 1) ?? state.items[state.items.length - 1];
  const base = anchorItem.el.getBoundingClientRect().top;
  const tops = [top0];
  const pins = [state.pinned];
  const drift = [];
  const ev = (type, extra) => ({ type, turnIndex: 9, messageIndex: 0, ...extra });
  const feed = async (event) => {
    app.handleEvent(event);
    await wait(150);
    tops.push(Math.round(box.scrollTop));
    pins.push(state.pinned);
    drift.push(Math.round((anchorItem.el.getBoundingClientRect().top - base) * 10) / 10);
  };
  await feed(ev("assistant_start"));
  for (let i = 0; i < 3; i += 1) await feed(ev("thinking_delta", { blockIndex: 0, delta: "思考增量 " + i + "。" + "过程内容要够长才能把组撑高。".repeat(26) }));
  for (let i = 0; i < 3; i += 1) {
    await feed(ev("tool_start", { id: "hl-tool-" + i, name: "bash", args: { cmd: "ls " + i }, blockIndex: i + 1 }));
    await feed(ev("tool_end", { id: "hl-tool-" + i, name: "bash", durationMs: 12, preview: "ok " + i }));
  }
  await feed(ev("text_delta", { blockIndex: 6, delta: "收尾正文。" + "这一段也要够长。".repeat(30) }));
  await feed(ev("assistant_message", { text: "收尾正文。" }));
  await feed(ev("settled"));
  const upCase = {
    pinnedAfterScrollUp,
    tops,
    pins,
    maxDrift: Math.max(...drift.map(Math.abs)),
    grew: Math.round(state.items.length),
    bottomGap: Math.round(box.scrollHeight - box.scrollTop - box.clientHeight),
  };
  // C：用户点「↓ 最新」= 显式意图 ⇒ 恢复跟随
  document.getElementById("btn-jump").click();
  await wait(150);
  const afterJump = { pinned: state.pinned, bottomGap: Math.round(box.scrollHeight - box.scrollTop - box.clientHeight) };
  window.__hlUp = upCase;
  return { __h: "liveUp", ...upCase, afterJump };
  } catch (e) { return { __h: "liveUp", thrown: String((e && e.stack) || e) }; }
})()`;

/** B：贴底时喂同一段流式 ⇒ 允许跟随到底，但相邻两次 scrollTop 单调不减（不许因重画抖位）。 */
const SCENARIO_H_LIVE_DOWN = `(async () => {
  try {
  const { app, state, box } = window.__hl;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  window.__hlReset();
  await wait(120);
  const tops = [Math.round(box.scrollTop)];
  const heights = [Math.round(box.scrollHeight)];
  const pins = [state.pinned];
  const ev = (type, extra) => ({ type, turnIndex: 9, messageIndex: 0, ...extra });
  const feed = async (event) => {
    app.handleEvent(event);
    await wait(150);
    tops.push(Math.round(box.scrollTop));
    heights.push(Math.round(box.scrollHeight));
    pins.push(state.pinned);
  };
  await feed(ev("assistant_start"));
  for (let i = 0; i < 3; i += 1) await feed(ev("thinking_delta", { blockIndex: 0, delta: "思考增量 " + i + "。" + "过程内容要够长才能把组撑高。".repeat(26) }));
  for (let i = 0; i < 3; i += 1) {
    await feed(ev("tool_start", { id: "hl-tool-" + i, name: "bash", args: { cmd: "ls " + i }, blockIndex: i + 1 }));
    await feed(ev("tool_end", { id: "hl-tool-" + i, name: "bash", durationMs: 12, preview: "ok " + i }));
  }
  await feed(ev("text_delta", { blockIndex: 6, delta: "收尾正文。" + "这一段也要够长。".repeat(30) }));
  await feed(ev("assistant_message", { text: "收尾正文。" }));
  await feed(ev("settled"));
  // 「抖位」= scrollTop 掉得比内容缩小的还多（内容变矮时被浏览器钳下来是正常跟随，不算抖）
  let jitter = 0;
  for (let i = 1; i < tops.length; i += 1) {
    const allowed = tops[i - 1] - Math.max(0, heights[i - 1] - heights[i]) - 2;
    if (tops[i] < allowed) jitter += allowed - tops[i];
  }
  return {
    __h: "liveDown",
    tops,
    heights,
    pins,
    monotonic: jitter === 0,
    jitter,
    bottomGap: Math.round(box.scrollHeight - box.scrollTop - box.clientHeight),
  };
  } catch (e) { return { __h: "liveDown", thrown: String((e && e.stack) || e) }; }
})()`;

/**
 * D（复核 L-SA-REVIEW P2-2 的 DOM 版）：用户从贴底上滑 20px ⇒ 已失跟（pinned=false），但仍落在 32px
 * `isPinned` 容差内。此时一次**被动 scroll**（scrollTop 没变：浏览器钳位/亚像素/自动折叠都会派发）不许把
 * 跟随闸重新打开（旧写法 `if (isPinned(box)) pinned = true` 正是在这里开闸）；随后的流式工具卡也不许把人拽底。
 */
const SCENARIO_H_LIVE_NEAR = `(async () => {
  try {
  const { app, state, box } = window.__hl;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  window.__hlReset();
  await wait(120);
  box.scrollTop -= 20; // 用户上滑 20px：>2px 失跟，但距底 20px 仍在 32px 容差内
  await wait(150);
  const gapAfterUp = Math.round(box.scrollHeight - box.scrollTop - box.clientHeight);
  const pinnedAfterUp = state.pinned;
  box.dispatchEvent(new Event("scroll")); // 被动 scroll：top 没变
  await wait(80);
  const pinnedAfterPassive = state.pinned;
  const top0 = Math.round(box.scrollTop);
  const tops = [top0];
  const pins = [state.pinned];
  const ev = (type, extra) => ({ type, turnIndex: 9, messageIndex: 0, ...extra });
  const feed = async (event) => {
    app.handleEvent(event);
    await wait(150);
    tops.push(Math.round(box.scrollTop));
    pins.push(state.pinned);
  };
  await feed(ev("assistant_start"));
  for (let i = 0; i < 2; i += 1) await feed(ev("thinking_delta", { blockIndex: 0, delta: "近底思考 " + i + "。" + "过程内容够长才能把组撑高。".repeat(26) }));
  for (let i = 0; i < 2; i += 1) {
    await feed(ev("tool_start", { id: "hl-near-" + i, name: "bash", args: { cmd: "ls " + i }, blockIndex: i + 1 }));
    await feed(ev("tool_end", { id: "hl-near-" + i, name: "bash", durationMs: 12, preview: "ok " + i }));
  }
  await feed(ev("settled"));
  return {
    __h: "liveNear",
    gapAfterUp,
    pinnedAfterUp,
    pinnedAfterPassive,
    tops,
    pins,
    grew: Math.max(...tops) - top0,
    bottomGap: Math.round(box.scrollHeight - box.scrollTop - box.clientHeight),
  };
  } catch (e) { return { __h: "liveNear", thrown: String((e && e.stack) || e) }; }
})()`;


/**
 * 场景 H-S8（web-scroll-up-snapback-r1，用户 2026-12-18 23:5x 报）：
 * 过程组展开 + 正在产出新行时，用户分步上翻（每步 30px < 下一帧新行增长），每步后紧跟一次 `thinking_delta`。
 * 旧行为：阅读锚 `held` 不记 scrollTop，用户上翻量 Δ 被下一次写入当成内容漂移 `scrollTop += Δ` 拉回；
 * 判据：`scrollTop` 每次写入后不得比用户落点更大（pullBack ≤ 1px），`pinned` 全程 false、过程组展开。
 */
const SCENARIO_H_UP_STEPS = `(async () => {
  try {
  const { app, state, box } = window.__hl;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const ev = (type, extra) => ({ type, turnIndex: 9, messageIndex: 0, ...extra });
  window.__hlReset();
  await wait(120);
  box.scrollTop -= 300; // 用户上翻失跟
  await wait(150);
  const pinnedAfterUp = state.pinned;
  app.handleEvent(ev("assistant_start"));
  await wait(150);
  for (let i = 0; i < 2; i += 1) {
    app.handleEvent(ev("thinking_delta", { blockIndex: 0, delta: "前置过程内容。" + "过程内容要够长才能把组撑高。".repeat(20) }));
    await wait(170);
  }
  const group = document.querySelector("#messages .process-group");
  const steps = [];
  for (let k = 0; k < 5; k += 1) {
    box.scrollTop -= 30; // 用户分步上翻 30px（小于下一帧新行增长）
    await wait(120);
    const afterUser = Math.round(box.scrollTop);
    app.handleEvent(ev("thinking_delta", { blockIndex: 0, delta: "增量内容。" + "过程内容要够长才能把组撑高。".repeat(12) }));
    await wait(170);
    const afterWrite = Math.round(box.scrollTop);
    steps.push({ afterUser, afterWrite, pullBack: afterWrite - afterUser });
  }
  const groupOpenDuring = group ? group.open : null;
  const pinnedDuring = state.pinned;
  // 收口本轮（否则 state.streaming 残留会影响后续场景 I/J 的自动开合口径）
  app.handleEvent(ev("settled"));
  await wait(160);
  return {
    __h: "u3",
    pinnedAfterUp,
    pinned: pinnedDuring,
    groupOpen: groupOpenDuring,
    steps,
    maxPullBack: Math.max(...steps.map((s) => s.pullBack)),
  };
  } catch (e) { return { __h: "u3", thrown: String((e && e.stack) || e) }; }
})()`;

/** 场景 H 的步骤序列（默认 run 与 `--selftest` 的阴性控制共用）：先把视口从场景 G 的窄屏切回宽屏。 */
const H_STEPS = [
  { viewport: { width: 1280, height: 800 } },
  SCENARIO_H_SETUP,
  SCENARIO_H_STREAM,
  SCENARIO_H_TOOLCARD,
  SCENARIO_H_FOLD,
  SCENARIO_H_FOLLOW,
  SCENARIO_H_PREPEND,
  // 用户 19:5x 新报「生成工作过程时焦点不断被拉到底部」：真实 SSE 序列下的跟随闸（A/B/C）
  SCENARIO_H_LIVE_SETUP,
  SCENARIO_H_LIVE_UP,
  SCENARIO_H_LIVE_DOWN,
  SCENARIO_H_LIVE_NEAR,
  // web-scroll-up-snapback-r1 S8：过程组展开 + 分步上翻 30px 与流式写入交替（旧行为会被逐次拉回 30px）
  SCENARIO_H_UP_STEPS,
  // S5 的 scrollTop 写入 spy 会把元素实例上的 accessor 换掉（合成 pointer capture 之后
  // 驱动对后续 evaluate 会报 unknown error）⇒ 放在最后一步。
  SCENARIO_H_MUTEX,
];

/**
 * 场景 H 的判据（S1–S6）。
 * @param {any} obs `render()` 的观测结果
 * @returns {Array<{name:string, ok:boolean, detail:string}>}
 */
function anchorChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const hs = (obs.steps ?? []).filter((step) => step && step.__h);
  const by = (id) => hs.find((step) => step.__h === id) ?? null;
  const err = (v) => (v?.__error ? `页面求值异常：${v.__error}` : "");
  const [setup, s1, s2, s3, s4, s5, s6] = ["setup", "s1", "s2", "s3", "s4", "s5", "s6"].map(by);
  add(
    "场景 H（夹具）：一轮过程组自动展开（组体高度真实）+ 阅读锚滚到视口顶",
    // 最新口径：过程组内默认只展开「最近一次」思考/工具调用，组体高度 = 组头 + 最新块（>100px 即真实高度）
    setup?.groupOpen === true && setup?.groupBody > 100 && Math.abs(setup?.anchorOffset ?? 999) <= 2 && setup?.scrollHeight - setup?.clientHeight > 1000,
    err(setup) || `组开=${setup?.groupOpen} 组体=${setup?.groupBody}px 锚点偏移=${setup?.anchorOffset}px 可滚=${setup?.scrollHeight}-${setup?.clientHeight}`,
  );
  add(
    "场景 H（S1）：上方正文流式追加 5 次（每次 +300 字）⇒ 阅读锚视口 top 漂移 ≤ 2px",
    s1?.maxDrift <= 2 && Array.isArray(s1?.heights) && s1.heights[4] > s1.heights[0],
    err(s1) || `漂移=[${s1?.drift}] 最大=${s1?.maxDrift}px 高度=${s1?.heights?.[0]}→${s1?.heights?.[4]}`,
  );
  add(
    "场景 H（S2）：过程组新增 2 张工具卡（组体长高）⇒ 阅读锚漂移 ≤ 2px",
    s2?.maxDrift <= 2 && s2?.cards === 3 && s2?.bodyGrew > 20,
    err(s2) || `漂移=[${s2?.drift}] 最大=${s2?.maxDrift}px 工具卡=${s2?.cards} 组体+${s2?.bodyGrew}px`,
  );
  add(
    "场景 H（S3a）：大组折叠/展开 ⇒ 锚点在组下方时漂移 ≤ 2px（组体高度被补回来）",
    Math.abs(s3?.collapsed?.drift ?? 999) <= 2 && Math.abs(s3?.expanded?.drift ?? 999) <= 2,
    err(s3) || `折叠漂移=${s3?.collapsed?.drift}px 展开漂移=${s3?.expanded?.drift}px 展开长出=${s3?.expanded?.bodyGrew}px 折叠前后=${s3?.collapsed?.bodyOpen}/` + `${s3?.collapsed?.bodyAfter}px open=${s3?.collapsed?.open} toggles=[${s3?.collapsed?.seen}] gate=${JSON.stringify(s3?.collapsed?.gated)}`,
  );
  add(
    "场景 H（S3a）：补偿「不多补」——第二笔后残差 < 2px",
    Math.abs(s3?.collapsed?.report?.residual ?? 999) < 2 && Math.abs(s3?.expanded?.report?.residual ?? 999) < 2
      && s3?.collapsed?.report?.growth < -200 && s3?.expanded?.report?.growth > 200,
    err(s3) || `折叠 report=${JSON.stringify(s3?.collapsed?.report)} 展开 report=${JSON.stringify(s3?.expanded?.report)}`,
  );
  add(
    "场景 H（S3a）：补偿通道真的发了（第一笔 = 组体高度变化，不是 0 / 不是无脑贴底）",
    Math.abs(s3?.collapsed?.report?.first ?? 0) > 100 && Math.abs(s3?.expanded?.report?.first ?? 0) > 100
      && Math.sign(s3?.collapsed?.report?.first ?? 0) === Math.sign(s3?.collapsed?.report?.growth ?? 0),
    err(s3) || `折叠 first=${s3?.collapsed?.report?.first} 期望=${s3?.collapsed?.report?.growth} 展开 first=${s3?.expanded?.report?.first} 期望=${s3?.expanded?.report?.growth}`,
  );
  add(
    "场景 H（S3b）：用户点的就是自己正在读的组头 ⇒ 组头漂移 ≤ 2px（不做「无脑补偿」）",
    Math.abs(s3?.headerCase?.headerDrift ?? 999) <= 2 && s3?.headerCase?.report?.first === 0,
    err(s3) || `组头漂移=${s3?.headerCase?.headerDrift}px 第一笔=${s3?.headerCase?.report?.first} 期望=${s3?.headerCase?.report?.growth}px 定位=${s3?.headerCase?.headerAt}px(${s3?.headerCase?.seeks} 次)`,
  );
  add(
    "场景 H（S4）：上滑 200px ⇒ pinned=false，流式 5 次阅读焦点不动且不被拽回底部",
    s4?.pinnedAfterScrollUp === false && s4?.pinned === false && s4?.maxDrift <= 2 && s4?.bottomGap > 200,
    err(s4) || `pinned=${s4?.pinnedAfterScrollUp}->${s4?.pinned} 漂移最大=${s4?.maxDrift}px 距底=${s4?.bottomGap}px`,
  );
  add(
    "场景 H（S5）：拖动进度轨期间追加内容 ⇒ scrollTop 写入次数 = 0（R4 互斥）",
    s5?.dragging === true && s5?.writes === 0,
    err(s5) || `dragging=${s5?.dragging} 写入次数=${s5?.writes}`,
  );
  // ---- H-LIVE（用户 19:5x 新报：生成工作过程时焦点不断被拉到底部；真实 SSE 事件序列）----
  const liveSetup = by("liveSetup");
  const liveUp = by("liveUp");
  const liveDown = by("liveDown");
  add(
    "场景 H-LIVE（夹具）：真实 SSE 链路的两轮历史，页面先贴底（= 刚进会话）",
    liveSetup?.items === 4 && liveSetup?.pinned === true && liveSetup?.bottomGap <= 40,
    err(liveSetup) || `items=${liveSetup?.items} pinned=${liveSetup?.pinned} 距底=${liveSetup?.bottomGap}px`,
  );
  add(
    "场景 H-LIVE（A，用户上翻）：整段流式（8 次高度增长）期间 scrollTop 一次也不增加、pinned 全程 false",
    liveUp?.pinnedAfterScrollUp === false
      && Array.isArray(liveUp?.tops) && liveUp.tops.every((top) => top <= liveUp.tops[0])
      && Array.isArray(liveUp?.pins) && liveUp.pins.every((pinned) => pinned === false)
      && liveUp?.maxDrift <= 2,
    err(liveUp) || `thrown=${liveUp?.thrown ?? ""} pinned=${liveUp?.pinnedAfterScrollUp} scrollTop=[${liveUp?.tops}] pins=[${liveUp?.pins}] 锚点漂移最大=${liveUp?.maxDrift}px`,
  );
  add(
    "场景 H-LIVE（B，用户贴底）：允许跟随到底，且相邻两次 scrollTop 单调不减（无重画抖位）",
    liveDown?.monotonic === true && liveDown?.bottomGap <= 40,
    err(liveDown) || `thrown=${liveDown?.thrown ?? ""} 单调=${liveDown?.monotonic} 抖位=${liveDown?.jitter}px 距底=${liveDown?.bottomGap}px scrollTop=[${liveDown?.tops}] 高度=[${liveDown?.heights}]`,
  );
  add(
    "场景 H-LIVE（C，上翻后点「↓ 最新」）：恢复跟随（pinned=true 且回到底部）",
    liveUp?.afterJump?.pinned === true && liveUp?.afterJump?.bottomGap <= 40,
    err(liveUp) || `pinned=${liveUp?.afterJump?.pinned} 距底=${liveUp?.afterJump?.bottomGap}px`,
  );
  // D（复核 L-SA-REVIEW P2-2 DOM 版）：距底 20px（32px 容差内）已失跟 + 被动 scroll ⇒ 不许开闸、不许被拽底
  const liveNear = by("liveNear");
  add(
    "场景 H-LIVE（D，距底 20px + 被动 scroll）：不重开跟随闸，流式不被拽到底部",
    liveNear?.pinnedAfterUp === false
      && liveNear?.gapAfterUp > 2 && liveNear?.gapAfterUp <= 32
      && liveNear?.pinnedAfterPassive === false
      && Array.isArray(liveNear?.tops) && liveNear.tops.every((top) => top <= liveNear.tops[0])
      && Array.isArray(liveNear?.pins) && liveNear.pins.every((pinned) => pinned === false)
      && liveNear?.bottomGap > 32,
    err(liveNear) || `thrown=${liveNear?.thrown ?? ""} gap=${liveNear?.gapAfterUp}px pinned=${liveNear?.pinnedAfterUp}->${liveNear?.pinnedAfterPassive} scrollTop=[${liveNear?.tops}] pins=[${liveNear?.pins}] 距底=${liveNear?.bottomGap}px`,
  );
  const u3 = by("u3");
  add(
    "场景 H（S8，上翻不被流式写入逐次拉回）：过程组展开 + 5 步上翻 30px 与写入交替 ⇒ pullBack ≤ 1px、pinned 全程 false",
    u3?.pinnedAfterUp === false && u3?.pinned === false && u3?.groupOpen === true
      && Array.isArray(u3?.steps) && u3.steps.length === 5
      && u3.steps.every((st) => st.pullBack <= 1)
      && u3?.maxPullBack <= 1,
    err(u3) || `thrown=${u3?.thrown ?? ""} groupOpen=${u3?.groupOpen} pinned=${u3?.pinnedAfterUp}->${u3?.pinned} maxPullBack=${u3?.maxPullBack} steps=${JSON.stringify(u3?.steps ?? [])}`,
  );
  add(
    "场景 H（S6）：既有 prepend 锚定不回归（按 entryId 恢复，漂移 ≤ 2px）",
    Boolean(s6?.entryId) && Math.abs(s6?.drift ?? 999) <= 2 && s6?.scrollMoved > 100,
    `${s6?.thrown ?? ""}` + (err(s6) || `entryId=${s6?.entryId} 漂移=${s6?.drift}px scrollTop 移动=${s6?.scrollMoved}px`),
  );
  return results;
}

// ------------------------------------------------- 场景 I（web-fix-r2 P7b 折叠态记忆）
//
// 用户 2026-12-14 19:23：「点 ↑ 最早 / 加载更早 后过程组/思考卡的展开态被重置」。
// 真因：jumpToOldest / loadOlderHistory 走 renderHistoryPreservingLive ⇒ renderMessages 整屏重建
// （historyToItems 每次新造 item/block、DOM 全新），折叠态只在 DOM 上 ⇒ 回到定稿轮默认折叠。
// 修法：web/fold-memory.js 内存表（键 = 组 dataset.key / 条目身份+块下标 / tool callId），toggle 记表、
// 重建后 resolveFoldOpen 回放（记忆优先于 auto，foldedAll 仍最高），切会话 openSession 清表。
// 本场景走**真实** jumpToOldest 路径（点生产 `#btn-jump-oldest`，只把 `/history` 回包换成同夹具 JSON）。
const I_HISTORY = [
  { role: "user", entryId: "i-u0", text: "I 场景提问", ts: 1 },
  {
    role: "assistant", entryId: "i-a1", model: "i-model", ts: 2, blocks: [
      { type: "thinking", index: 0, text: "想 1" },
      { type: "toolCall", index: 1, id: "i-tool-1", name: "bash", args: { n: 1 } },
    ],
  },
  {
    role: "assistant", entryId: "i-a2", model: "i-model", ts: 3, blocks: [
      { type: "thinking", index: 0, text: "想 2" },
      { type: "toolCall", index: 1, id: "i-tool-2", name: "bash", args: { n: 2 } },
    ],
  },
  {
    role: "assistant", entryId: "i-a3", model: "i-model", ts: 4, blocks: [
      { type: "thinking", index: 0, text: "想 3" },
      { type: "toolCall", index: 1, id: "i-tool-3", name: "bash", args: { n: 3 } },
    ],
  },
  { role: "assistant", entryId: "i-a4", model: "i-model", ts: 5, blocks: [{ type: "text", index: 0, text: "I 场景汇报" }] },
  { role: "toolResult", toolCallId: "i-tool-1", toolName: "bash", text: "ok 1", ts: 6 },
  { role: "toolResult", toolCallId: "i-tool-2", toolName: "bash", text: "ok 2", ts: 7 },
  { role: "toolResult", toolCallId: "i-tool-3", toolName: "bash", text: "ok 3", ts: 8 },
];

const SCENARIO_I_SETUP = `(async () => {
  ${MODULE_URL_HELPER}
  const messages = await import(modUrl("messages.js"));
  const mb = await import(modUrl("model-blocks.js"));
  const fold = await import(modUrl("fold-memory.js"));
  const { state } = await import(modUrl("state.js"));
  const sessions = await import(modUrl("sessions.js"));
  const history = ${JSON.stringify(I_HISTORY)};
  window.__i = { history, messages, fold, state };
  if (!window.__iFetch) {
    const realFetch = window.fetch.bind(window);
    window.fetch = async (url, opts) => {
      if (String(url).includes("/v1/sessions/i-render-session/history")) {
        return new Response(JSON.stringify({
          messages: window.__i.history,
          total: window.__i.history.length,
          hasOlder: false,
          nextBefore: null,
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return realFetch(url, opts);
    };
    window.__iFetch = true;
  }
  sessions.applyProcessFolded(false);
  fold.clearFoldMemory();
  state.sessionId = "i-render-session";
  state.marks = [];
  state.historyRaw = history;
  state.historyTotal = history.length;
  state.historyNextBefore = null;
  state.historyHasMore = false;
  state.historyLoadingOlder = false;
  state.items = mb.historyToItems(history);
  messages.renderMessages({ keepScroll: true });
  window.__i.snapshot = () => {
    const group = document.querySelector("#messages .process-group");
    const blocks = [...document.querySelectorAll("#messages .thinking-block, #messages .tool-card")];
    return {
      groupKey: group?.dataset.key ?? "",
      open: group?.open ?? null,
      label: group?.querySelector(".process-group-label")?.textContent ?? "",
      toolCards: group ? group.querySelectorAll(".tool-card").length : 0,
      thinking: group ? group.querySelectorAll(".thinking-block").length : 0,
      opens: Object.fromEntries(blocks.map((el) => [el.dataset.foldKey ?? "?", el.open])),
      openCount: blocks.filter((el) => el.open).length,
    };
  };
  return {
    __i: "setup",
    ...window.__i.snapshot(),
    groupCount: document.querySelectorAll("#messages .process-group").length,
  };
})()`;

/** I1：真点组头展开 + 真点第一个思考块/工具卡展开（用户手动开合 = 记表处）。 */
const SCENARIO_I_OPEN = `(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const group = document.querySelector("#messages .process-group");
  if (!group) return { __i: "open", clicked: false };
  group.querySelector("summary").click();
  await wait(50);
  const think = group.querySelector(".thinking-block");
  if (think) {
    think.querySelector("summary").click();
    await wait(50);
  }
  const card = group.querySelector(".tool-card");
  if (card) {
    card.querySelector("summary").click();
    await wait(50);
  }
  return {
    __i: "open",
    clicked: true,
    ...window.__i.snapshot(),
    touched: group.dataset.touched === "1",
    thinkKey: think?.dataset.foldKey ?? "",
    cardKey: card?.dataset.foldKey ?? "",
    thinkOpen: think?.open ?? null,
    cardOpen: card?.open ?? null,
  };
})()`;

/** I2/I3：点生产 `#btn-jump-oldest` ⇒ jumpToOldest() ⇒ renderHistoryPreservingLive 整屏重建后回放。 */
const SCENARIO_I_REBUILD = `(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const oldGroup = document.querySelector("#messages .process-group");
  const before = window.__i.snapshot();
  const btn = document.getElementById("btn-jump-oldest");
  btn.hidden = false;
  btn.click();
  for (let i = 0; i < 80; i += 1) {
    await wait(50);
    const now = document.querySelector("#messages .process-group");
    if (now && now !== oldGroup && window.__i.state.historyLoadingOlder === false) break;
  }
  await wait(60);
  return {
    __i: "rebuild",
    rebuilt: document.querySelector("#messages .process-group") !== oldGroup,
    before,
    after: window.__i.snapshot(),
    loading: window.__i.state.historyLoadingOlder,
    errs: (window.__errs || []).length,
  };
})()`;

/** I4：用户再点一次组头收起 ⇒ 追加同轮流式 live 项（auto=open）后再走真实 jumpToOldest 重画，
 *  记忆（false）必须压过 auto 保持收起（阴对 c：auto 优先时组会被自动撑开 ⇒ 红）。 */
const SCENARIO_I_COLLAPSE = `(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const group = document.querySelector("#messages .process-group");
  if (!group) return { __i: "collapse", clicked: false };
  const key = group.dataset.key ?? "";
  group.querySelector("summary").click();
  await wait(50);
  const collapsed = { open: group.open, key };
  const { state } = window.__i;
  state.items.push({
    role: "assistant", key: "L9:9", blocks: [
      { kind: "thinking", index: 0, seq: 0, key: "thinking:0", text: "流式思考" },
    ],
    text: "", thinking: "流式思考", tools: new Map(), toolOrder: [], streaming: true, live: true,
    ts: Date.now(), el: null, refs: null,
  });
  const oldGroup = document.querySelector("#messages .process-group");
  const btn = document.getElementById("btn-jump-oldest");
  btn.hidden = false;
  btn.click();
  for (let i = 0; i < 80; i += 1) {
    await wait(50);
    const now = document.querySelector("#messages .process-group");
    if (now && now !== oldGroup && state.historyLoadingOlder === false) break;
  }
  await wait(60);
  const groups = [...document.querySelectorAll("#messages .process-group")];
  const afterGroup = groups.find((g) => g.dataset.key === key) ?? null;
  const liveGroup = groups.find((g) => g.dataset.key !== key) ?? null;
  return {
    __i: "collapse",
    clicked: true,
    collapsed,
    rebuilt: Boolean(afterGroup) && afterGroup !== group,
    afterKey: afterGroup?.dataset.key ?? "",
    afterOpen: afterGroup?.open ?? null,
    groupCount: groups.length,
    liveGroupKey: liveGroup?.dataset.key ?? "",
    liveGroupOpen: liveGroup?.open ?? null,
    errs: (window.__errs || []).length,
  };
})()`;

const I_STEPS = [SCENARIO_I_SETUP, SCENARIO_I_OPEN, SCENARIO_I_REBUILD, SCENARIO_I_COLLAPSE];
// ------------------------------------------------- 场景 J（mobile-ux-r1 契约 B：I-5 侧边「收起本轮」；X18 过程中部显隐）
//
// 两轮历史（每轮一个过程组）：先把两轮组都点开（上一轮 + 最后一轮）⇒ 此时视野还在组头（未到过程中部）
// pill 仍隐藏（X18：组头/组尾可见时本就有就地入口）。把视口滚到本轮展开过程组的中部（组头/组尾都在
// 视口外）⇒ pill 显示；点 pill 只折叠**最后一轮**全部过程组（上一轮保持展开），pill 隐藏；随后同一轮追
// 一条流式 thinking（新组）不得自动重开（本轮已整轮收起），pill 仍隐藏。位置判据：左缘贴消息区、
// 垂直居中、行容器零高不吃事件。
// 最后一轮的过程组带 40 个思考块：展开后组高 > 视口高，「视野在过程中部」才可测。
const J_HISTORY = [
  { role: "user", entryId: "j-u0", text: "上一轮提问", ts: 1 },
  {
    role: "assistant", entryId: "j-a0", model: "j-model", ts: 2, blocks: [
      { type: "thinking", index: 0, text: "上一轮想法" },
      { type: "toolCall", index: 1, id: "j-tool-0", name: "bash", args: { n: 0 } },
    ],
  },
  { role: "assistant", entryId: "j-a1", model: "j-model", ts: 3, blocks: [{ type: "text", index: 0, text: "上一轮汇报" }] },
  { role: "user", entryId: "j-u1", text: "这一轮提问", ts: 4 },
  {
    role: "assistant", entryId: "j-a2", model: "j-model", ts: 5, blocks: [
      ...Array.from({ length: 40 }, (_, i) => ({ type: "thinking", index: i, text: `这一轮想法 ${i + 1}` })),
      { type: "toolCall", index: 40, id: "j-tool-1", name: "bash", args: { n: 1 } },
    ],
  },
  { role: "assistant", entryId: "j-a3", model: "j-model", ts: 6, blocks: [{ type: "text", index: 0, text: "这一轮汇报" }] },
];

const SCENARIO_J_SETUP = `(async () => {
  ${MODULE_URL_HELPER}
  const messages = await import(modUrl("messages.js"));
  const mb = await import(modUrl("model-blocks.js"));
  const fold = await import(modUrl("fold-memory.js"));
  const { state } = await import(modUrl("state.js"));
  const sessions = await import(modUrl("sessions.js"));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const history = ${JSON.stringify(J_HISTORY)};
  sessions.applyProcessFolded(false);
  fold.clearFoldMemory();
  state.sessionId = "j-render-session";
  state.marks = [];
  state.historyRaw = history;
  state.historyTotal = history.length;
  state.historyNextBefore = null;
  state.historyHasMore = false;
  state.historyLoadingOlder = false;
  state.items = mb.historyToItems(history);
  messages.renderMessages({ keepScroll: true });
  const groups = [...document.querySelectorAll("#messages .process-group")];
  for (const group of groups) group.querySelector("summary").click();
  await wait(80);
  const btn = document.getElementById("btn-fold-run");
  const row = document.getElementById("run-fold-row");
  const raf = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  // X18：视野还没到过程中部（组头仍在视口里）⇒ pill 不该弹
  const pillHiddenBeforeScroll = btn.hidden;
  // 把视口滚到最后一轮展开过程组的中部（组头/组尾都越过视口）⇒ pill 才该弹
  const boxEl = document.getElementById("messages");
  const boxBefore = boxEl.getBoundingClientRect();
  const lastGroup = groups[groups.length - 1];
  const gRect = lastGroup.getBoundingClientRect();
  boxEl.scrollTop += Math.round(gRect.top - boxBefore.top + gRect.height / 2 - boxBefore.height / 2);
  await wait(120);
  await raf();
  const box = document.getElementById("messages").getBoundingClientRect();
  const r = btn.getBoundingClientRect();
  const rr = row.getBoundingClientRect();
  const progress = document.getElementById("scroll-progress").getBoundingClientRect();
  const gAfter = lastGroup.getBoundingClientRect();
  window.__j = { messages, state };
  return {
    __j: "setup",
    groupCount: groups.length,
    opens: groups.map((g) => g.open),
    pillHiddenBeforeScroll,
    groupCoversViewport: gAfter.top < box.top && gAfter.bottom > box.bottom,
    pillHidden: btn.hidden,
    pillCenterY: (r.top + r.bottom) / 2,
    boxCenterY: (box.top + box.bottom) / 2,
    pillLeftGap: r.left - box.left,
    pillRight: r.right,
    boxRight: box.right,
    progressLeft: progress.left,
    rowHeight: rr.height,
    rowPointer: getComputedStyle(row).pointerEvents,
    pillPointer: getComputedStyle(btn).pointerEvents,
    label: btn.textContent,
    aria: btn.getAttribute("aria-label"),
    title: btn.title,
  };
})()`;

const SCENARIO_J_FOLD = `(async () => {
  ${MODULE_URL_HELPER}
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const btn = document.getElementById("btn-fold-run");
  const { messages, state } = window.__j;
  const fold = await import(modUrl("fold-memory.js"));
  const groupsBefore = [...document.querySelectorAll("#messages .process-group")];
  const before = groupsBefore.map((g) => g.open);
  btn.click();
  await wait(80);
  const after = groupsBefore.map((g) => g.open);
  const touched = groupsBefore.map((g) => g.dataset.touched ?? "");
  const rememberedAfter = groupsBefore.map((g) => fold.recallFold(g.dataset.key));
  const pillHiddenAfterFold = btn.hidden;
  const item = {
    role: "assistant", key: "L9:1", model: "j-model", streaming: true, live: true, ts: Date.now(),
    blocks: [{ kind: "thinking", index: 0, seq: 0, key: "thinking:0", text: "新一轮流式思考" }],
    text: "", thinking: "", usage: null, el: null, refs: null,
  };
  state.items.push(item);
  messages.appendItemEl(item);
  await wait(80);
  const groupsAfter = [...document.querySelectorAll("#messages .process-group")];
  const newGroup = groupsAfter[groupsAfter.length - 1];
  return {
    __j: "fold",
    before,
    after,
    touched,
    rememberedAfter,
    prevOpen: after[0],
    lastClosed: after[after.length - 1] === false,
    pillHiddenAfterFold,
    groupCountAfter: groupsAfter.length,
    newGroupOpen: newGroup ? newGroup.open : null,
    newGroupKey: newGroup?.dataset.key ?? "",
    pillHiddenAfterLive: btn.hidden,
  };
})()`;

const J_STEPS = [SCENARIO_J_SETUP, SCENARIO_J_FOLD];

// ------------------------------------------------- 场景 K（mobile-ux-r1 契约 A：抽屉不活跃折叠段）
const SCENARIO_K_DRAWER = `(async () => {
  ${MODULE_URL_HELPER}
  const drawer = await import(modUrl("drawer.js"));
  const { state } = await import(modUrl("state.js"));
  state.workspaces = [
    { path: "/w/active", name: "active", sessions: 2, live: 0, lastUsedAt: null, inactive: false },
    { path: "/w/sleep/", name: "sleep", sessions: 1, live: 0, lastUsedAt: null, inactive: true },
    { path: "/w/sleep-empty", name: "sleep-empty", sessions: 1, live: 0, lastUsedAt: null, inactive: true },
  ];
  state.sessions = [
    { id: "k-s1", cwd: "/w/active", name: "活跃会话", preview: "hi", updatedAt: new Date(Date.now() - 0).toISOString() },
    { id: "k-s2", cwd: "/w/sleep", name: "不活跃会话", preview: "sleep", updatedAt: new Date(Date.now() - 60000).toISOString() },
  ];
  state.sessionId = null;
  state.search = "";
  drawer.renderDrawer();
  const list = document.getElementById("session-list");
  const toggle = list.querySelector(".inactive-toggle");
  const body = list.querySelector(".inactive-groups");
  const normalCwds = [...list.children]
    .filter((el) => el.classList?.contains("group-title"))
    .map((el) => el.querySelector(".group-toggle")?.dataset.cwd ?? "");
  const inactiveCwds = body ? [...body.querySelectorAll(".group-toggle")].map((b) => b.dataset.cwd) : [];
  const collapsed = body?.hidden === true;
  const toggleText = toggle?.textContent ?? "";
  toggle?.click();
  const expandedAfterClick = document.querySelector("#session-list .inactive-groups")?.hidden === false;
  // 再点一次回到默认收起态（避免用户本屏态影响后面的搜索展开判据）
  document.querySelector("#session-list .inactive-toggle")?.click();
  const collapsedAgain = document.querySelector("#session-list .inactive-groups")?.hidden === true;
  state.search = "sleep";
  drawer.renderDrawer();
  const list2 = document.getElementById("session-list");
  const body2 = list2.querySelector(".inactive-groups");
  const searchExpanded = body2?.hidden === false;
  const searchInactiveCwds = body2 ? [...body2.querySelectorAll(".group-toggle")].map((b) => b.dataset.cwd) : [];
  state.search = "";
  drawer.renderDrawer();
  const finalBody = document.querySelector("#session-list .inactive-groups");
  return {
    __k: "drawer",
    toggleText,
    collapsed,
    expandedAfterClick,
    collapsedAgain,
    normalCwds,
    inactiveCwds,
    searchExpanded,
    searchInactiveCwds,
    finalHidden: finalBody?.hidden === true,
  };
})()`;

const K_STEPS = [SCENARIO_K_DRAWER];

// ------------------------------------------------- 场景 L（接近列表尾部自动分页 + 每组预览与补拉）
const SCENARIO_L_W2_DRAWER = `(async () => {
  ${MODULE_URL_HELPER}
  const drawer = await import(modUrl("drawer.js"));
  const { state } = await import(modUrl("state.js"));
  const DAY = 86400000;
  const iso = (days) => new Date(Date.now() - days * DAY).toISOString();
  state.search = "";
  state.sessionId = null;
  state.workspaceSortMode = "recent";
  state.workspaceLimit = 2;
  state.groupPages = {};
  state.collapsedGroups = [];
  state.expandedGroups = new Map();
  state.workspaces = [
    { path: "/w/r1", name: "r1", sessions: 13, live: 0, lastUsedAt: iso(0.04), inactive: false },
    { path: "/w/r2", name: "r2", sessions: 1, live: 0, lastUsedAt: iso(2), inactive: false },
    ...Array.from({ length: 10 }, (_, i) => ({
      path: "/w/old" + i, name: "old" + i, sessions: 1, live: 0, lastUsedAt: iso(10 + i * 3), inactive: false,
    })),
  ];
  state.sessions = [
    { id: "l-1", cwd: "/w/r1", name: "s1", preview: "p1", updatedAt: iso(0.04) },
    { id: "l-2", cwd: "/w/r1", name: "s2", preview: "p2", updatedAt: iso(0.06) },
    { id: "l-3", cwd: "/w/r1", name: "s3", preview: "p3", updatedAt: iso(0.08) },
    { id: "l-4", cwd: "/w/r1", name: "s4", updatedAt: iso(1) },
    { id: "l-5", cwd: "/w/r1", name: "s5", updatedAt: iso(2) },
  ];
  const { renderSettings } = await import(modUrl("panels.js"));
  const drawerEl = document.getElementById("drawer"), list = document.getElementById("session-list");
  const orig = { hidden: drawerEl.hidden, style: list.style.cssText, fetch: window.fetch, collapsed: document.body.classList.contains("sidebar-collapsed") };
  const keys = ["pihub.previewHours", "pihub.previewLimit"];
  const prefs = keys.map((k) => localStorage.getItem(k));
  const wait = async () => { for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame); };
  const groups = () => [...list.querySelectorAll(".group-toggle")].map((b) => b.dataset.cwd);
  const more = () => list.querySelector('.show-all[data-cwd="/w/r1"]');
  const count = () => list.querySelectorAll(".session-item").length;
  const result = { __l: "w2" }, requests = [];
  try {
    keys.forEach((k) => localStorage.removeItem(k));
    drawerEl.hidden = false;
    document.body.classList.remove("sidebar-collapsed");
    list.style.flex = "0 0 90px";
    drawer.renderDrawer();
    list.scrollTop = 0;
    await wait();
    result.first = groups();
    result.label = more()?.textContent;
    list.scrollTop = list.scrollHeight;
    const position = list.scrollTop;
    await wait();
    result.second = groups();
    result.positionKept = position > 0 && Math.abs(list.scrollTop - position) <= 1;
    list.scrollTop = list.scrollHeight;
    await wait();
    result.last = groups().length;
    result.exhausted = !list.querySelector(".workspace-page-end");
    // 不发生滚动：首屏不足时也能补下一页。
    list.scrollTop = 0;
    state.workspaceLimit = 2;
    list.style.flex = "0 0 600px";
    drawer.renderDrawer();
    await wait();
    result.filled = groups().length;
    state.workspaceLimit = 20;
    window.fetch = async (input, opts) => {
      const url = new URL(input, location.href), q = url.searchParams;
      if (url.pathname !== "/v1/sessions") return orig.fetch(input, opts);
      if (q.get("live")) return Response.json({ sessions: [] });
      const limit = Number(q.get("limit")), before = q.get("before");
      requests.push({ limit, cwd: q.get("cwd"), hide: q.get("hide_empty"), cursor: before === state.sessions.at(-1)?.updatedAt });
      const start = state.sessions.length;
      const sessions = Array.from({ length: Math.min(limit, 13 - start) }, (_, i) => ({
        id: "l-" + (start + i + 1), cwd: "/w/r1", name: "older", updatedAt: iso(start + i),
      }));
      return Response.json({ sessions, total: 13, truncated: true });
    };
    more().click();
    result.loading = more()?.disabled && more().textContent === "加载中…";
    await wait();
    result.eight = count();
    more()?.click();
    await wait();
    result.thirteen = count();
    result.done = !more();
    result.requests = requests;
    // 重新构造全本地数据：七条近期、六条旧记录，测试默认值和实际设置控件。
    state.expandedGroups.clear();
    state.sessions.forEach((row, i) => { row.updatedAt = iso(i < 7 ? 0.1 : 2); });
    drawer.renderDrawer();
    result.initial = count();
    more().click();
    result.ten = count();
    renderSettings();
    const chip = (name, value) => document.querySelector('input[name="' + name + '"][value="' + value + '"]');
    result.defaults = chip("previewHours", 12)?.checked && chip("previewLimit", 5)?.checked;
    chip("previewLimit", 10).click();
    result.withWindow = count();
    chip("previewHours", 0).click();
    result.withoutWindow = count();
    renderSettings();
    result.saved = chip("previewHours", 0)?.checked && chip("previewLimit", 10)?.checked && keys.map((k) => localStorage.getItem(k)).join() === "0,10";
    chip("previewHours", 12).click();
    state.sessions.forEach((row) => { row.updatedAt = iso(2); });
    drawer.renderDrawer();
    result.none = count();
    more().click();
    result.five = count();
    state.search = "r1";
    drawer.renderDrawer();
    result.search = count();
    result.noMoreInSearch = !list.querySelector(".show-all, .workspace-page-end");
    return result;
  } finally {
    window.fetch = orig.fetch;
    keys.forEach((k, i) => prefs[i] == null ? localStorage.removeItem(k) : localStorage.setItem(k, prefs[i]));
    list.style.cssText = orig.style;
    drawerEl.hidden = orig.hidden;
    document.body.classList.toggle("sidebar-collapsed", orig.collapsed);
    state.search = "";
    state.expandedGroups.clear();
    state.groupPages = {};
    state.workspaceLimit = 0;
    renderSettings();
  }
})()`;

const L_STEPS = [SCENARIO_L_W2_DRAWER];

// ------------------------------------------------- 场景 M（dispatch-r11 W4：排队条 + 单条 × + Alt+Up）
// 走生产链路：`app.js#handleEvent({type:"queue"})` 落 state → `state.js#renderQueueBar` 画真 DOM；
// 点 × / Alt+Up 通过 `linkQueue` 注入的假 api 验证 URL/body 与回包重画（不经过真网络）。
const SCENARIO_M_W4_QUEUE = `(async () => {
  ${MODULE_URL_HELPER}
  const app = await import(modUrl("app.js"));
  const stateMod = await import(modUrl("state.js"));
  const calls = [];
  const toasts = [];
  let queue = { steering: ["S1", "S2"], followUp: ["F1"] };
  stateMod.linkQueue({
    api: async (url, opts = {}) => {
      calls.push({ url, method: opts.method, body: opts.body });
      if (url.endsWith("/queue/remove")) {
        const next = { steering: [...queue.steering], followUp: [...queue.followUp] };
        next[opts.body.kind].splice(opts.body.index, 1);
        queue = next;
        return { steering: [...queue.steering], followUp: [...queue.followUp] };
      }
      if (url.endsWith("/queue/clear")) {
        const cleared = { steering: [...queue.steering], followUp: [...queue.followUp] };
        queue = { steering: [], followUp: [] };
        return cleared;
      }
      throw new Error("unexpected " + url);
    },
    toast: (msg) => toasts.push(msg),
    setSubText: (msg) => { window.__w4Sub = msg; },
  });
  const prevSession = stateMod.state.sessionId;
  stateMod.state.sessionId = "sess-w4";
  const echoMod = await import(modUrl("echo.js"));
  const messagesMod = await import(modUrl("messages.js"));
  const addQueuedEcho = (text) => {
    const it = echoMod.optimisticUserItem(text);
    it.queued = true;
    stateMod.state.items.push(it);
    messagesMod.appendItemEl(it);
    return it;
  };
  const bubbleCount = () => stateMod.state.items.filter((it) => it.role === "user").length;
  const bubbleBase = bubbleCount();
  const qS2 = addQueuedEcho("S2");
  const qF1 = addQueuedEcho("F1");
  const prompt = document.getElementById("prompt");
  prompt.value = "已有草稿";
  const bar = document.getElementById("queue-bar");
  const rowsOf = () => [...bar.querySelectorAll(".queue-item")].map((el) => el.dataset.kind + ":" + el.dataset.index + ":" + el.querySelector(".queue-text").textContent);
  app.handleEvent({ type: "queue", steering: ["S1", "S2"], followUp: ["F1"] });
  const stateAfterFrame = { steering: [...stateMod.state.queue.steering], followUp: [...stateMod.state.queue.followUp] };
  const rows1 = rowsOf();
  const barHidden1 = bar.hidden;
  const sub1 = window.__w4Sub;
  const targetRow = [...bar.querySelectorAll(".queue-item")].find((el) => el.dataset.kind === "steering" && el.dataset.index === "1");
  const bubblesBeforeRemove = bubbleCount() - bubbleBase;
  targetRow.querySelector(".queue-remove").click();
  await new Promise((r) => setTimeout(r, 30));
  const rows2 = rowsOf();
  const bubblesAfterRemove = bubbleCount() - bubbleBase;
  const s2Gone = !stateMod.state.items.includes(qS2) && !qS2.el?.isConnected;
  const f1Still = stateMod.state.items.includes(qF1) && Boolean(qF1.el?.isConnected);
  const removeCall = calls.find((c) => c.url.endsWith("/queue/remove"));
  prompt.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", altKey: true, bubbles: true, cancelable: true }));
  await new Promise((r) => setTimeout(r, 30));
  const draftAfter = prompt.value;
  const rows3 = bar.querySelectorAll(".queue-item").length;
  const barHidden3 = bar.hidden;
  const bubblesAfterClear = bubbleCount() - bubbleBase;
  const f1Gone = !stateMod.state.items.includes(qF1) && !qF1.el?.isConnected;
  const clearCall = calls.find((c) => c.url.endsWith("/queue/clear"));
  const toast1 = toasts[toasts.length - 1];
  prompt.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", altKey: true, bubbles: true, cancelable: true }));
  await new Promise((r) => setTimeout(r, 30));
  const draftZero = prompt.value;
  const toastZero = toasts[toasts.length - 1];
  stateMod.state.sessionId = prevSession;
  return { __m: "w4", stateAfterFrame, rows1, barHidden1, sub1, rows2, removeUrl: removeCall?.url, removeBody: removeCall?.body, draftAfter, rows3, barHidden3, clearUrl: clearCall?.url, toast1, draftZero, toastZero, toastCount: toasts.length, bubblesBeforeRemove, bubblesAfterRemove, s2Gone, f1Still, bubblesAfterClear, f1Gone };
})()`;

const M_STEPS = [SCENARIO_M_W4_QUEUE];

// ------------------------------------------------- 场景 N（process-group-fold-r1：过程组流式期间不反复折叠）
// 驱动生产 `app.js#handleEvent` 的真实多段事件序（一轮 = 3 条 assistant message + 2 次工具往返）：
// 旧形状（组 auto = 逐 item streaming）在每个 `assistant_message` 边界必折、下一条 `assistant_start` 又展。
// 判据：全程 1 个组、key 恒定、open 只在 `settled` 那一帧 true→false、块完成事件后不自动折；
// 变体：中途真点组头收起 ⇒ 之后全程 false + touched=1 + `过程 · 已折叠`。
const N_USER_KEY_A = "n-user-a";
const N_USER_KEY_B = "n-user-b";
const SCENARIO_N_PGFOLD = `(async () => {
  ${MODULE_URL_HELPER}
  const app = await import(modUrl("app.js"));
  const messages = await import(modUrl("messages.js"));
  const fold = await import(modUrl("fold-memory.js"));
  const { state } = await import(modUrl("state.js"));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const snap = () => {
    const groups = [...document.querySelectorAll("#messages .process-group")];
    const g = groups[0] ?? null;
    const think = g ? g.querySelector(".thinking-block") : null;
    const cards = g ? [...g.querySelectorAll(".tool-card")] : [];
    let sameEl = null;
    if (g) {
      if (!window.__nFirstGroup) window.__nFirstGroup = g;
      sameEl = window.__nFirstGroup === g;
    }
    return {
      count: groups.length,
      key: g ? g.dataset.key : "",
      open: g ? g.open : null,
      touched: g ? (g.dataset.touched || "") : "",
      label: g ? (g.querySelector(".process-group-label")?.textContent ?? "") : "",
      thinkOpen: think ? think.open : null,
      cardOpens: cards.map((c) => c.open),
      sameEl,
    };
  };
  const reset = (userKey) => {
    fold.clearFoldMemory();
    state.sessionId = "n-render-session";
    state.processFolded = {};
    state.streaming = false;
    state.byKey.clear();
    state.cardByCallId.clear();
    state.items = [{ role: "user", key: userKey, text: "流式提问", ts: Date.now(), el: null, refs: null, live: true }];
    messages.renderMessages({ keepScroll: true });
    window.__nFirstGroup = null;
  };
  const events = [
    { type: "assistant_start", turnIndex: 1, messageIndex: 1 },
    { type: "thinking_delta", turnIndex: 1, messageIndex: 1, delta: "想" },
    { type: "tool_start", turnIndex: 1, messageIndex: 1, id: "n-tool-1", name: "bash", args: { cmd: "ls" } },
    { type: "assistant_message", turnIndex: 1, messageIndex: 1, thinking: "想" },
    { type: "tool_end", turnIndex: 1, messageIndex: 1, id: "n-tool-1", name: "bash", durationMs: 5 },
    { type: "assistant_start", turnIndex: 1, messageIndex: 2 },
    { type: "tool_start", turnIndex: 1, messageIndex: 2, id: "n-tool-2", name: "bash", args: { cmd: "pwd" } },
    { type: "assistant_message", turnIndex: 1, messageIndex: 2 },
    { type: "assistant_start", turnIndex: 1, messageIndex: 3 },
    { type: "text_end", turnIndex: 1, messageIndex: 3, text: "汇报内容", blockIndex: 1 },
    { type: "assistant_message", turnIndex: 1, messageIndex: 3, text: "汇报内容" },
    { type: "settled" },
  ];
  const run = async ({ clickAt = -1 } = {}) => {
    const out = [];
    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i];
      app.handleEvent(ev);
      await wait(160);
      out.push({ i, type: ev.type, ...snap() });
      if (i === clickAt) {
        const g = document.querySelector("#messages .process-group");
        const summary = g ? g.querySelector("summary") : null;
        if (summary) summary.click();
        await wait(160);
        out.push({ i, type: "click", ...snap() });
      }
    }
    return out;
  };
  reset(${JSON.stringify(N_USER_KEY_A)});
  const main = await run();
  reset(${JSON.stringify(N_USER_KEY_B)});
  const variant = await run({ clickAt: 1 });
  return { __n: "pgfold", main, variant };
})()`;

const N_STEPS = [SCENARIO_N_PGFOLD];

// ------------------------------------------------- 场景 SC（search-clear-r1：抽屉搜索框一键清空）
// 真输入（设值 + 派发 input 事件，生产监听由 sessions.js#bindSessions 在 boot 时接上）→
// 按钮显隐同步 → 真 click → 值空 / state.search 清 / 列表回未筛选 / 按钮隐藏 / 焦点回搜索框。
const SCENARIO_SEARCH_CLEAR = `(async () => {
  ${MODULE_URL_HELPER}
  const drawerEl = document.getElementById("drawer");
  const drawerWasHidden = drawerEl ? drawerEl.hidden : true;
  if (drawerEl) drawerEl.hidden = false;
  try {
    const drawer = await import(modUrl("drawer.js"));
    const { state } = await import(modUrl("state.js"));
    const { syncSearchClear } = await import(modUrl("sessions.js"));
    const searchEl = document.getElementById("session-search");
    const clearBtn = document.getElementById("btn-search-clear");
    state.workspaces = [
      { path: "/w/sc", name: "sc", sessions: 2, live: 0, lastUsedAt: null, inactive: false },
    ];
    state.sessions = [
      { id: "sc-a", cwd: "/w/sc", name: "命中词 alpha", preview: "a", updatedAt: new Date().toISOString() },
      { id: "sc-b", cwd: "/w/sc", name: "另一个 beta", preview: "b", updatedAt: new Date(Date.now() - 60000).toISOString() },
    ];
    state.sessionId = null;
    state.search = "";
    state.collapsedGroups = [];
    drawer.renderDrawer();
    syncSearchClear();
    const rows = () => document.querySelectorAll("#session-list .session-item").length;
    const beforeHidden = clearBtn.hidden;
    const beforeRows = rows();
    searchEl.value = "alpha";
    searchEl.dispatchEvent(new Event("input", { bubbles: true }));
    const typedHidden = clearBtn.hidden;
    const typedDisplay = getComputedStyle(clearBtn).display;
    const typedRows = rows();
    clearBtn.click();
    const afterValue = searchEl.value;
    const afterStateSearch = state.search;
    const afterHidden = clearBtn.hidden;
    const afterDisplay = getComputedStyle(clearBtn).display;
    const afterRows = rows();
    const focused = document.activeElement === searchEl;
    return {
      __sc: "searchClear",
      beforeHidden,
      beforeRows,
      typedHidden,
      typedDisplay,
      typedRows,
      afterValue,
      afterStateSearch,
      afterHidden,
      afterDisplay,
      afterRows,
      focused,
      aria: clearBtn.getAttribute("aria-label"),
      title: clearBtn.getAttribute("title"),
    };
  } finally {
    if (drawerEl) drawerEl.hidden = drawerWasHidden;
  }
})()`;

const SC_STEPS = [SCENARIO_SEARCH_CLEAR];

/** 场景 SC 判据（search-clear-r1：抽屉搜索框一键清空按钮）。 */
function searchClearRenderChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const sc = (obs.steps ?? []).find((step) => step && step.__sc === "searchClear") ?? null;
  const err = (v) => (v?.__error ? `页面求值异常：${v.__error}` : "");
  add(
    "场景 SC（search-clear-r1）：空词按钮隐藏；输入词后按钮可见且列表过滤；真 click 后值空/state 清/列表复原/按钮再隐藏/焦点回搜索框",
    sc?.beforeHidden === true && sc?.beforeRows === 2
      && sc?.typedHidden === false && sc?.typedDisplay !== "none" && sc?.typedRows === 1
      && sc?.afterValue === "" && sc?.afterStateSearch === ""
      && sc?.afterHidden === true && sc?.afterDisplay === "none" && sc?.afterRows === 2
      && sc?.focused === true && sc?.aria === "清空搜索" && sc?.title === "清空搜索",
    err(sc) || JSON.stringify(sc),
  );
  return results;
}

/** 场景 N 判据（process-group-fold-r1：流式期间不反复折叠 / 块完成不自动收 / 用户点过就冻结）。 */
function pgFoldRenderChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const n = (obs.steps ?? []).find((step) => step && step.__n === "pgfold") ?? null;
  const err = (v) => (v?.__error ? `页面求值异常：${v.__error}` : "");
  const main = Array.isArray(n?.main) ? n.main : [];
  const variant = Array.isArray(n?.variant) ? n.variant : [];
  const withGroup = main.filter((s) => s.count > 0);
  const opens = withGroup.map((s) => s.open);
  const last = main[main.length - 1] ?? null;
  const falseFrames = withGroup.filter((s) => s.open === false);
  add(
    "场景 N（PG fold 1）：全程最多 1 个 .process-group、key 恒定 grp:n-user-a:0、组节点不重建",
    main.length >= 12
      && main.every((s) => (s.count ?? 0) <= 1)
      && withGroup.length >= 10
      && withGroup.every((s) => s.key === "grp:n-user-a:0" && s.sameEl === true),
    err(n) || `组数=[${main.map((s) => s.count).join(",")}] key=${withGroup[0]?.key} 同节点=${withGroup.every((s) => s.sameEl === true)}`,
  );
  add(
    "场景 N（PG fold 2）：open 全程 true，只在 settled 那一帧 true→false（仅一帧 false）",
    withGroup.length >= 10
      && opens.slice(0, -1).every((v) => v === true)
      && opens[opens.length - 1] === false
      && falseFrames.length === 1
      && last?.type === "settled"
      && falseFrames[0] === last,
    err(n) || `open=[${opens.join(",")}] false帧=[${falseFrames.map((s) => s.type).join(",")}] 末帧=${last?.type}`,
  );
  add(
    "场景 N（PG fold 3）：过程组内默认只展开最近一次的思考/工具调用；新块到来后旧块折叠、最新块保持展开",
    main.find((s) => s.i === 3 && s.type === "assistant_message")?.thinkOpen === false
      && main.find((s) => s.i === 3 && s.type === "assistant_message")?.cardOpens?.[0] === true
      && main.find((s) => s.i === 4 && s.type === "tool_end")?.cardOpens?.[0] === true
      && main.find((s) => s.i === 7 && s.type === "assistant_message")?.cardOpens?.[0] === false
      && main.find((s) => s.i === 7 && s.type === "assistant_message")?.cardOpens?.[1] === true
      && last?.thinkOpen === false
      && last?.cardOpens?.[0] === false
      && last?.cardOpens?.[1] === true,
    err(n) || `msg1 思考=${main.find((s) => s.i === 3)?.thinkOpen} 卡=${JSON.stringify(main.find((s) => s.i === 3)?.cardOpens)} tool_end 卡=${JSON.stringify(main.find((s) => s.i === 4)?.cardOpens)} msg2 卡=${JSON.stringify(main.find((s) => s.i === 7)?.cardOpens)} 末帧 思考=${last?.thinkOpen} 卡=${JSON.stringify(last?.cardOpens)}`,
  );
  add(
    "场景 N（PG fold 4）：组头文案全程计数 `过程 · 思考 N 轮、调用工具 M 次`（段间/结算同文案）；自动翻转不误写 touched",
    main.find((s) => s.i === 2)?.label === "过程 · 思考 1 轮、调用工具 1 次"
      && main.find((s) => s.i === 6)?.label === "过程 · 思考 1 轮、调用工具 2 次"
      && last?.label === "过程 · 思考 1 轮、调用工具 2 次"
      && main.every((s) => s.touched !== "1"),
    err(n) || `step2=「${main.find((s) => s.i === 2)?.label}」 step6=「${main.find((s) => s.i === 6)?.label}」 settled=「${last?.label}」 touched=[${main.map((s) => s.touched).join(",")}]`,
  );
  const clickIdx = variant.findIndex((s) => s.type === "click");
  const before = clickIdx > 0 ? variant.slice(0, clickIdx).filter((s) => s.count > 0) : [];
  const after = clickIdx > 0 ? variant.slice(clickIdx) : [];
  add(
    "场景 N（PG fold 5）：用户中途真点组头收起 ⇒ 之后全程 false + touched=1 + 同计数文案、组不重建",
    clickIdx > 0
      && before.length > 0 && before.every((s) => s.open === true && s.touched !== "1")
      && after.length >= 10
      && after.every(
        (s) => s.count === 1
          && s.open === false
          && s.touched === "1"
          && /^过程 · 思考 1 轮、调用工具 \d+ 次$/.test(s.label)
          && s.key === "grp:n-user-b:0"
          && s.sameEl === true,
      ),
    err(n) || `clickIdx=${clickIdx} before=${before.map((s) => s.open).join(",")} after=[${after.map((s) => `${s.type}:${s.open}/${s.touched}/「${s.label}」`).join(",")}]`,
  );
  return results;
}

/** 场景 R13 判据（dispatch-r13 W-BUG：U1 过程汇报后新组 / U3 早期组 open 稳定 / U4 工作区组头实时）。 */
function r13RenderChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const err = (v) => (v?.__error ? `页面求值异常：${v.__error}` : v?.thrown ? `页面异常：${v.thrown}` : "");
  const r13 = (obs.steps ?? []).find((step) => step && step.__r13) ?? null;
  const frames = Array.isArray(r13?.frames) ? r13.frames : [];
  const at = (name, index = 0) => frames.filter((f) => f.name === name)[index] ?? null;
  const turn1 = (f) => (f?.groups ?? []).filter((g) => g.key.startsWith("grp:u-r13-turn1:"));
  const g0 = (f) => turn1(f).find((g) => g.key === "grp:u-r13-turn1:0") ?? null;
  const g1 = (f) => turn1(f).find((g) => g.key === "grp:u-r13-turn1:1") ?? null;
  const bubbleOf = (f) => (f?.bubbles ?? []).find((b) => b.text.includes("过程汇报")) ?? null;
  const fTool = at("tool_start", 0);
  add(
    "R13 U1：同一 message 汇报后的 tool 另起新组 grp:u-r13-turn1:1，DOM 排在正文之后",
    Boolean(fTool) && turn1(fTool).length === 2
      && g0(fTool)?.blocks === 1 && g0(fTool)?.tools === 0
      && g1(fTool)?.key === "grp:u-r13-turn1:1" && g1(fTool)?.blocks === 1 && g1(fTool)?.tools === 1
      && Boolean(bubbleOf(fTool)) && g0(fTool).order < bubbleOf(fTool).order && bubbleOf(fTool).order < g1(fTool).order,
    err(r13) || JSON.stringify(fTool),
  );
  const fMsg2 = at("assistant_message", 1);
  add(
    "R13 U1：后续 message 的 thinking/tool 全部归新组（旧组仍只含汇报前思考，正文夹在两组之间）",
    Boolean(fMsg2) && turn1(fMsg2).length === 2
      && g0(fMsg2)?.blocks === 1 && g0(fMsg2)?.tools === 0
      && g1(fMsg2)?.blocks === 3 && g1(fMsg2)?.tools === 2 && g1(fMsg2)?.thinking === 1
      && Boolean(bubbleOf(fMsg2)) && g0(fMsg2).order < bubbleOf(fMsg2).order && bubbleOf(fMsg2).order < g1(fMsg2).order,
    err(r13) || JSON.stringify(fMsg2),
  );
  const allGroups = frames.flatMap((f) => f.groups ?? []);
  add(
    "R13 U3：过程组 key/节点全程稳定复用、程序化帧不写 touched",
    frames.length === 19 && allGroups.length > 0
      && allGroups.every((g) => g.sameEl === true && g.touched === ""),
    err(r13) || `frames=${frames.length} groups=${allGroups.length} touched=${allGroups.filter((g) => g.touched).length} rebuilt=${allGroups.filter((g) => g.sameEl !== true).length}`,
  );
  // 早期组 open 稳定：turn1 两组在 settled（frame 11）前恒 true、只在 settled 那一帧收敛 false，之后不再翻回。
  const preSettle = frames.slice(0, 11);
  const postSettle = frames.slice(11);
  const openTrace = (pick, from, to) => frames.slice(from, to).map((f) => {
    const g = pick(f);
    return g ? (g.open ? 1 : 0) : -1;
  });
  const g0Trace = openTrace(g0, 1, 11);
  const g1Trace = openTrace(g1, 3, 11);
  add(
    "R13 U3：早期过程组 open 全程稳定（settled 前无 true→false 翻转；仅轮收口收敛一次）",
    Boolean(r13) && !r13.thrown
      && frames.length === 19
      && g0Trace.length === 10 && g0Trace.every((v) => v === 1)
      && g1Trace.length === 8 && g1Trace.every((v) => v === 1)
      && preSettle.every((f) => { const a = g0(f), b = g1(f); return (!a || a.open === true) && (!b || b.open === true); })
      && postSettle.every((f) => { const a = g0(f), b = g1(f); return (!a || a.open === false) && (!b || b.open === false); }),
    err(r13) || `g0=[${openTrace(g0, 0, frames.length).join(",")}] g1=[${openTrace(g1, 0, frames.length).join(",")}]`,
  );
  // 第二轮（新轮）流式开始：上一轮旧组不得被 busy 重新顶开；本轮最新组流式 true、settled 收敛 false。
  const t2Frames = frames.slice(14);
  const t2GroupsOf = (f) => (f?.groups ?? []).filter((g) => !g.key.startsWith("grp:u-r13-turn1:"));
  const t2Live = t2Frames.slice(1, 4); // thinking_delta / tool_start / assistant_message
  add(
    "R13 U3：新轮工作状态生成时早期（上一轮）组保持关闭不翻转；本轮最新组随收口收敛",
    frames.length === 19
      && frames.slice(11, 15).every((f) => turn1(f).every((g) => g.open === false))
      && t2Live.every((f) => { const gs = t2GroupsOf(f); return gs.length === 1 && gs[0].key.startsWith("grp:u:live:") && gs[0].open === true; })
      && t2GroupsOf(frames[18]).every((g) => g.open === false)
      && turn1(frames[18]).every((g) => g.open === false),
    err(r13) || `t2Live=${t2Live.map((f) => JSON.stringify(t2GroupsOf(f).map((g) => [g.key, g.open]))).join("|")} final=${JSON.stringify(t2GroupsOf(frames[18]).map((g) => [g.key, g.open]))}`,
  );
  add(
    "R13 U3：同 tick 程序化连翻两次不误写 touched/记忆（回声全部消费）；随后真点击仍记用户意图",
    Boolean(r13) && !r13.thrown
      && r13.doubleFlip?.open === false && r13.doubleFlip?.touched === "" && r13.doubleFlip?.remembered === null
      && r13.userClick?.open === true && r13.userClick?.touched === "1" && r13.userClick?.remembered === true,
    err(r13) || JSON.stringify({ doubleFlip: r13?.doubleFlip, userClick: r13?.userClick }),
  );
  // U4：本地 status/settled 与 live_sessions 快照实时驱动组头蓝转圈；初载（liveSessions only）也亮；同帧幂等。
  const u4 = r13?.u4 ?? {};
  const has = (c) => String(c || "").includes("streaming");
  add(
    "R13 U4：工作区组头实时状态（status/settled/快照/初载 liveSessions-only，无需点击会话/整表重拉；重复帧幂等）",
    Boolean(r13) && !r13.thrown
      && !has(u4.initial)
      && has(u4.afterStatus) && has(u4.afterStatus2)
      && !has(u4.afterIdle)
      && has(u4.afterReplayStreaming) && !has(u4.afterSettled)
      && has(u4.afterLiveSnapshot) && !has(u4.afterLiveClear)
      && has(u4.initialSnapshotOnly),
    err(r13) || JSON.stringify(u4),
  );
  return results;
}

/** 场景 R13-GLOBAL 判据（dispatch-r13 W-LIVE：全局事件流 `GET /v1/events`）。 */
function r13GlobalRenderChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const err = (v) => (v?.__error ? `页面求值异常：${v.__error}` : v?.thrown ? `页面异常：${v.thrown}` : "");
  const g = (obs.steps ?? []).find((step) => step && step.__r13g) ?? null;
  const has = (c) => String(c || "").includes("streaming");
  add(
    "R13-GLOBAL：启动即保持全局流（无当前会话也有 state.globalStream 且 /v1/events 连上），不依赖点击活跃会话",
    Boolean(g) && !g.thrown && g.boot?.hasCtrl === true && g.boot?.up === true,
    err(g) || JSON.stringify(g?.boot),
  );
  add(
    "R13-GLOBAL：全局流连契约 global-events（/v1/events，不拼 ?since），无当前会话仍有控制器",
    Boolean(g) && !g.thrown && g.url === "/v1/events" && g.noCurrentSessionCtrl === true,
    err(g) || `url=${g?.url} noCurrent=${g?.noCurrentSessionCtrl}`,
  );
  add(
    "R13-GLOBAL：全局流 live_sessions 快照 / session_live delta 即更新工作区组头蓝转圈（不依赖点击/整表重拉）",
    Boolean(g) && !g.thrown && has(g.afterSnapshot) && has(g.afterDelta),
    err(g) || JSON.stringify({ afterSnapshot: g?.afterSnapshot, afterDelta: g?.afterDelta }),
  );
  add(
    "R13-GLOBAL：断线重连后服务端重发 live_sessions 快照收敛（失踪组熄灭、inactive 消费、globalStreamUp 恢复）",
    Boolean(g) && !g.thrown && g.downUp === true && g.reconnected === true
      && !has(g.afterReconnect?.a) && !has(g.afterReconnect?.b)
      && g.afterReconnect?.up === true && g.inactiveConsumed === true,
    err(g) || JSON.stringify({ downUp: g?.downUp, reconnected: g?.reconnected, afterReconnect: g?.afterReconnect, inactive: g?.inactiveConsumed }),
  );
  return results;
}


/**
 * 场景 R13-ATT 判据（dispatch-r13 W-ATT / U2）：输入区/行内编辑附件卡片（可点/可移除）+
 * 查看器下载入口 + 403/无路径分支 + 新上传成卡片（不裸拼 [附件]）+ 提交尾注/取消失败语义。
 */
function r13AttRenderChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const a = (obs.steps ?? []).find((step) => step && step.__r13att) ?? null;
  const err = () => (a?.thrown ? `页面异常：${a.thrown}` : "");
  const ok = (fn) => Boolean(a) && !a.thrown && fn(a);
  add(
    "R13-ATT：输入区 2 张卡片（图片 + 文档）= chip-open/chip-remove 各 2 颗 + 缩略图 + aria-label（键盘可达 button）",
    ok((x) => x.inputChips === 2 && x.inputHostHidden === false && x.inputOpens === 2 && x.inputRemoves === 2 && x.inputThumb === true
      && Array.isArray(x.inputAria) && x.inputAria[0] === "查看附件 图片 1" && x.inputAria[1] === "查看附件 r1-attach-note.txt"),
    err() || JSON.stringify({ chips: a?.inputChips, opens: a?.inputOpens, removes: a?.inputRemoves, thumb: a?.inputThumb, aria: a?.inputAria }),
  );
  add(
    "R13-ATT：输入区图片卡片点开全屏查看器（真解码 + 下载入口 href=data URL / download=名称），Esc 收起并隐藏下载",
    ok((x) => x.inputViewerOpen === true && String(x.inputViewerSrc).startsWith("data:image/png;base64,") && x.inputViewerNatural > 0
      && x.inputViewerDownloadVisible === true && String(x.inputViewerDownloadHref).startsWith("data:image/png;base64,")
      && x.inputViewerDownloadName === "图片 1" && x.inputViewerClosed === true),
    err() || JSON.stringify({ open: a?.inputViewerOpen, natural: a?.inputViewerNatural, dlVisible: a?.inputViewerDownloadVisible, dlHref: String(a?.inputViewerDownloadHref).slice(0, 30), dlName: a?.inputViewerDownloadName, closed: a?.inputViewerClosed }),
  );
  add(
    "R13-ATT：输入区文档卡片点开右侧预览面板读到夹具正文；移除与 state 同步（images/docs）且空时 hidden",
    ok((x) => x.inputPreviewOpen === true && x.inputPreviewRead === true
      && x.afterRemoveDoc?.chips === 1 && x.afterRemoveDoc?.images === 1 && x.afterRemoveDoc?.docs === 0 && x.afterRemoveDoc?.hidden === false
      && x.afterRemoveAll?.chips === 0 && x.afterRemoveAll?.images === 0 && x.afterRemoveAll?.docs === 0 && x.afterRemoveAll?.hidden === true),
    err() || JSON.stringify({ preview: a?.inputPreviewRead, afterRemoveDoc: a?.afterRemoveDoc, afterRemoveAll: a?.afterRemoveAll }),
  );
  add(
    "R13-ATT：403 分支明确「该路径受保护」且不给误导性的 `pi-hub web` 授权指引，且不给假下载入口",
    ok((x) => String(x.forbidden?.text ?? "").includes("该路径受保护（配置/凭据目录），网页端无法预览或下载") && !String(x.forbidden?.text ?? "").includes("pi-hub web") && x.forbidden?.downloadLink === false),
    err() || JSON.stringify(a?.forbidden),
  );
  add(
    "R13-ATT：行内编辑框 = 与输入区同一套卡片（2 张、chip-open/chip-remove 各 2 颗）；正文预填不含 [附件] 尾注",
    ok((x) => x.editStarted === true && x.editChips === 2 && x.editCardShape?.opens === 2 && x.editCardShape?.removes === 2
      && x.editTextarea === "看这两个" && !String(x.editTextarea).includes("[附件]")),
    err() || JSON.stringify({ chars: a?.editChips, shape: a?.editCardShape, textarea: a?.editTextarea }),
  );
  add(
    "R13-ATT：行内编辑卡片可点开（文档→面板读到正文；图片→查看器带 /v1/files?path=…&download=1 下载入口）",
    ok((x) => x.editPreviewRead === true && x.editImageViewer?.open === true && x.editImageViewer?.visible === true
      && String(x.editImageViewer?.href).includes("/v1/files?path=") && String(x.editImageViewer?.href).includes("download=1")
      && x.editImageViewer?.name === "r1-attach-thumb.png"),
    err() || JSON.stringify({ preview: a?.editPreviewRead, viewer: a?.editImageViewer }),
  );
  add(
    "R13-ATT：编辑框移除卡片 ⇒ 卡片数同步减、textarea 与原消息文本都不变",
    ok((x) => x.afterEditRemoveImage?.chips === 1 && x.afterEditRemoveImage?.textarea === "看这两个"
      && x.afterEditRemoveImage?.original === true),
    err() || JSON.stringify(a?.afterEditRemoveImage),
  );
  add(
    "R13-ATT：新上传 = 卡片（出现在编辑区且可点开读到内容），不把 `[附件] path` 裸拼进 textarea",
    ok((x) => x.afterUpload?.chips === 2 && Array.isArray(x.afterUpload?.names) && x.afterUpload.names[1] === "r13-new.txt"
      && x.afterUpload?.textarea === "看这两个" && x.afterUpload?.hasFootnoteInTextarea === false
      && x.uploadedPreviewRead === true && String(x.afterUpload?.newPath ?? "").length > 0),
    err() || JSON.stringify({ chips: a?.afterUpload?.chips, names: a?.afterUpload?.names, textarea: a?.afterUpload?.textarea, fn: a?.afterUpload?.hasFootnoteInTextarea, read: a?.uploadedPreviewRead }),
  );
  add(
    "R13-ATT：提交失败（回滚 500）保留编辑框/文本/卡片、不发 prompt、不改原消息",
    ok((x) => x.afterFailedSend?.editorStillOpen === true && x.afterFailedSend?.textarea === "看这两个"
      && x.afterFailedSend?.chips === 2 && x.afterFailedSend?.sendDisabled === false
      && x.afterFailedSend?.promptCalls === 0 && x.afterFailedSend?.originalUnchanged === true),
    err() || JSON.stringify(a?.afterFailedSend),
  );
  add(
    "R13-ATT：提交成功 = 同会话 /tree <entryId> 回滚 + prompt 正文尾注「[附件] 剩余附件」（已移除的图片不在尾注）",
    ok((x) => {
      const cmd = String(x.submit?.commandUrl ?? "");
      const prompt = String(x.submit?.promptUrl ?? "");
      let cmdBody = {};
      let promptBody = {};
      try { cmdBody = JSON.parse(x.submit?.commandBody ?? "{}"); } catch { /* ignore */ }
      try { promptBody = JSON.parse(x.submit?.promptBody ?? "{}"); } catch { /* ignore */ }
      const want = `看这两个\n\n[附件] ${fixtureText}\n\n[附件] ${x.afterUpload?.newPath ?? ""}`;
      return cmd.includes("/v1/sessions/r13-att/command") && cmdBody.text === "/tree r13-u1"
        && prompt.includes("/v1/sessions/r13-att/prompt") && promptBody.text === want
        && !String(promptBody.text ?? "").includes(fixtureImage)
        && x.submit?.editorGone === true;
    }),
    err() || JSON.stringify({ cmd: a?.submit?.commandUrl, cmdBody: a?.submit?.commandBody, prompt: a?.submit?.promptUrl, promptBody: a?.submit?.promptBody, newPath: a?.afterUpload?.newPath, gone: a?.submit?.editorGone }),
  );
  add(
    "R13-ATT：老 📎 附件（无 path）也出卡片；点开明确只有文件名（不可预览/下载）；移除后取消 ⇒ 原消息原样恢复",
    ok((x) => x.legacy?.chips === 1 && x.legacy?.name === "old-name.png"
      && String(x.legacyPreview ?? "").includes("只有文件名，没有可预览或下载的路径")
      && x.legacyAfterRemove === 0
      && x.cancel?.editorGone === true && x.cancel?.textUnchanged === true && x.cancel?.bubbleRestored === true),
    err() || JSON.stringify({ legacy: a?.legacy, preview: a?.legacyPreview, afterRemove: a?.legacyAfterRemove, cancel: a?.cancel }),
  );
  add(
    "R13-ATT：全程无页面异常（window.__errs 为空）",
    ok((x) => x.errs === 0),
    err() || `errs=${a?.errs}`,
  );
  return results;
}

/** 场景 K 判据（mobile-ux-r1 契约 A：inactive 折叠段标题/默认收起/普通分组剔除/搜索展开可搜）。 */
function inactiveRenderChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const k = (obs.steps ?? []).find((step) => step && step.__k === "drawer") ?? null;
  const err = (v) => (v?.__error ? `页面求值异常：${v.__error}` : "");
  add(
    "场景 K（契约 A 折叠段）：标题逐字「已标记不活跃（2）」、默认收起、点击可展；普通分组只剩活跃工作区",
    k?.toggleText === "已标记不活跃（2）"
      && k?.collapsed === true
      && k?.expandedAfterClick === true
      && k?.collapsedAgain === true
      && Array.isArray(k?.normalCwds) && k.normalCwds.length === 1 && k.normalCwds[0] === "/w/active"
      && Array.isArray(k?.inactiveCwds) && k.inactiveCwds.includes("/w/sleep") && k.inactiveCwds.includes("/w/sleep-empty"),
    err(k) || `标题=「${k?.toggleText}」 collapsed=${k?.collapsed} 点后展开=${k?.expandedAfterClick} 普通=[${k?.normalCwds}] 折叠段=[${k?.inactiveCwds}]`,
  );
  add(
    "场景 K（契约 A 搜索）：搜索词非空时折叠段展开且命中不活跃工作区（sleep ⇒ 两个都搜到）；清空后回到收起",
    k?.searchExpanded === true
      && Array.isArray(k?.searchInactiveCwds) && k.searchInactiveCwds.includes("/w/sleep") && k.searchInactiveCwds.includes("/w/sleep-empty")
      && k?.finalHidden === true,
    err(k) || `搜索展开=${k?.searchExpanded} 命中=[${k?.searchInactiveCwds}] 清空后收起=${k?.finalHidden}`,
  );
  return results;
}


/** 场景 M 判据（dispatch-r11 W4：queue 帧 → 排队条；点 × → 行消失；Alt+Up → 草稿前置拼接 + toast）。 */
function w4RenderChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const m = (obs.steps ?? []).find((step) => step && step.__m === "w4") ?? null;
  const err = (v) => (v?.__error ? `页面求值异常：${v.__error}` : "");
  add(
    "场景 M（W4 夹具）：queue 帧落 state.queue + 输入框上方排队条 3 行（steering 在前）+ 副标题 排队 3 条",
    m?.stateAfterFrame?.steering?.join(",") === "S1,S2"
      && m?.stateAfterFrame?.followUp?.join(",") === "F1"
      && Array.isArray(m?.rows1) && m.rows1.join("|") === "steering:0:S1|steering:1:S2|followUp:0:F1"
      && m?.barHidden1 === false
      && m?.sub1 === "排队 3 条",
    err(m) || `state=${JSON.stringify(m?.stateAfterFrame)} rows=[${m?.rows1}] hidden=${m?.barHidden1} sub=「${m?.sub1}」`,
  );
  add(
    "场景 M（W4 单条 ×）：真点 × 走 POST /queue/remove {kind,index}，回包重画后该行消失",
    m?.removeUrl === "/v1/sessions/sess-w4/queue/remove"
      && m?.removeBody?.kind === "steering" && m?.removeBody?.index === 1
      && Array.isArray(m?.rows2) && m.rows2.join("|") === "steering:0:S1|followUp:0:F1",
    err(m) || `url=${m?.removeUrl} body=${JSON.stringify(m?.removeBody)} rows2=[${m?.rows2}]`,
  );
  add(
    "场景 M（queue-retract）：点单条 × 同帧摘掉对应 queued 乐观气泡（其它排队气泡保留），撤回并编辑清掉剩余气泡",
    m?.bubblesBeforeRemove === 2
      && m?.bubblesAfterRemove === 1 && m?.s2Gone === true && m?.f1Still === true
      && m?.bubblesAfterClear === 0 && m?.f1Gone === true,
    err(m) || `bubbles=${m?.bubblesBeforeRemove}->${m?.bubblesAfterRemove}->${m?.bubblesAfterClear} s2Gone=${m?.s2Gone} f1Still=${m?.f1Still} f1Gone=${m?.f1Gone}`,
  );
  add(
    "场景 M（W4 Alt+Up）：走 POST /queue/clear，草稿按 steering+followUp 空行连接排在原草稿之前 + toast「已取回 2 条排队消息」",
    m?.clearUrl === "/v1/sessions/sess-w4/queue/clear"
      && m?.draftAfter === "S1\n\nF1\n\n已有草稿"
      && m?.rows3 === 0 && m?.barHidden3 === true
      && m?.toast1 === "已取回 2 条排队消息",
    err(m) || `url=${m?.clearUrl} draft=${JSON.stringify(m?.draftAfter)} rows3=${m?.rows3} hidden=${m?.barHidden3} toast=「${m?.toast1}」`,
  );
  add(
    "场景 M（W4 0 条）：再按 Alt+Up 只提示「没有可撤回的排队消息」，草稿原样不动",
    m?.toastZero === "没有可撤回的排队消息" && m?.draftZero === "S1\n\nF1\n\n已有草稿",
    err(m) || `toast=「${m?.toastZero}」 draftZero=${JSON.stringify(m?.draftZero)} toasts=${m?.toastCount}`,
  );
  return results;
}

/** 场景 L 判据：滚动、短屏、缓存与工作区分页、设置与搜索。 */
function w2RenderChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const l = (obs.steps ?? []).find((step) => step && step.__l === "w2") ?? null;
  const detail = JSON.stringify(l ?? obs.steps?.find((s) => s?.__error) ?? {});
  add("场景 L（工作区）：滚动前 2 组，接近尾部加 6 组，保留位置；最后一页停止",
    l?.first?.join() === "/w/r1,/w/r2" && l.second.length === 8 && l.second.includes("/w/old5") && !l.second.includes("/w/old6") && l.positionKept && l.last === 12 && l.exhausted, detail);
  add("场景 L（工作区）：首屏不足自动补页", l?.filled > 2, detail);
  add("场景 L（按组补拉）：3/13 只补差额 3、再补 5，加载禁用，末页 truncated 仍停止",
    l?.label === "更多会话（3/13）" && l.loading && l.eight === 8 && l.thirteen === 13 && l.done && l.requests.map((r) => r.limit).join() === "3,5" &&
      l.requests.every((r) => r.hide === "1" && r.cwd === "/w/r1" && r.cursor), detail);
  add("场景 L（预览）：默认 12h / 5，缓存展开到 10；设置更改立即生效并持久化",
    l?.defaults && l.initial === 5 && l.ten === 10 && l.withWindow === 7 && l.withoutWindow === 10 && l.saved, detail);
  add("场景 L（旧记录）：初始为 0 仍可展开 5，搜索显示全部 13 条", l?.none === 0 && l.five === 5 && l.search === 13 && l.noMoreInSearch, detail);
  return results;
}

/**
 * 场景 J 判据（mobile-ux-r1 F2：侧边 pill 位置 + 折叠本轮不改上一轮 + 无展开组隐藏 + 新块不重开）。
 */
function uxRenderChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const js = (obs.steps ?? []).filter((step) => step && step.__j);
  const setup = js.find((step) => step.__j === "setup") ?? null;
  const fold = js.find((step) => step.__j === "fold") ?? null;
  const err = (v) => (v?.__error ? `页面求值异常：${v.__error}` : "");
  add(
    "场景 J（I-5 位置）：左缘垂直居中浮动 pill（贴消息区左缘 ≤20px、中线差 ≤2px、零高行/容器不吃事件/pill 吃事件、不压右侧进度条）",
    setup?.pillHidden === false
      && Math.abs((setup?.pillCenterY ?? -999) - (setup?.boxCenterY ?? 0)) <= 2
      && setup?.pillLeftGap >= 0 && setup?.pillLeftGap <= 20
      && setup?.rowHeight <= 1
      && setup?.rowPointer === "none"
      && setup?.pillPointer === "auto"
      && setup?.pillRight < setup?.boxRight - 100,
    err(setup) || `hidden=${setup?.pillHidden} 中线差=${Math.round((setup?.pillCenterY ?? 0) - (setup?.boxCenterY ?? 0))}px 左距=${Math.round(setup?.pillLeftGap ?? NaN)}px 行高=${setup?.rowHeight} ptr=${setup?.rowPointer}/${setup?.pillPointer} 右沿=${Math.round(setup?.pillRight ?? NaN)} 进度左=${Math.round(setup?.progressLeft ?? NaN)}`,
  );
  add(
    "场景 J（X18 过程中部显隐）：视野未到过程组中部（组头可见）⇒ pill 隐藏；滚到展开过程组中部（组头/组尾越过视口）⇒ pill 显示",
    setup?.pillHiddenBeforeScroll === true && setup?.groupCoversViewport === true && setup?.pillHidden === false,
    err(setup) || `滚前隐藏=${setup?.pillHiddenBeforeScroll} 组覆盖整屏=${setup?.groupCoversViewport} 滚后隐藏=${setup?.pillHidden}`,
  );
  add(
    "场景 J（I-5 文案）：按钮文字「收起本轮」+ aria-label/title「收起本轮过程」",
    setup?.label === "收起本轮" && setup?.aria === "收起本轮过程" && setup?.title === "收起本轮过程",
    err(setup) || `label=「${setup?.label}」 aria=「${setup?.aria}」 title=「${setup?.title}」`,
  );
  add(
    "场景 J（I-5 动作）：点 pill 只折叠最后一轮全部过程组（上一轮保持展开且记忆仍 true），并无展开组后隐藏",
    Array.isArray(fold?.before) && fold.before.length === 2 && fold.before.every(Boolean)
      && Array.isArray(fold?.after) && fold.after[0] === true && fold.after[1] === false
      && Array.isArray(fold?.rememberedAfter)
      && fold.rememberedAfter[0] === true && fold.rememberedAfter[1] === false
      && fold?.pillHiddenAfterFold === true,
    err(fold) || `before=[${fold?.before}] after=[${fold?.after}] 记忆=[${fold?.rememberedAfter}] 隐藏=${fold?.pillHiddenAfterFold}`,
  );
  add(
    "场景 J（I-5 本轮后续新流式块不重开）：同轮新 thinking 组默认闭合（runCollapsed），pill 仍隐藏",
    fold?.groupCountAfter === 3 && fold?.newGroupOpen === false && fold?.pillHiddenAfterLive === true,
    err(fold) || `组数=${fold?.groupCountAfter} 新组open=${fold?.newGroupOpen} key=${fold?.newGroupKey} pill隐藏=${fold?.pillHiddenAfterLive}`,
  );
  return results;
}


// ------------------------------------------------- 场景 T（web-stream-queue-edit-r1 Lane T：刷新后流式思考续接）
// T1：history 含半截 thinking（刷新瞬间）→ live assistant_start/delta/thinking_end 全走生产 handleEvent：
//     已落盘前缀立刻完整显示，后续增量续接同一 item（不新增消息、不丢不重），end 全文一致。
// T2：首连回放（net.consumeReplayFrames）：历史没有在飞消息时靠回放重建刷新前前缀，后续 live delta 续接；
//     历史已有半截 thinking + 回放含同前缀时合并去重不重复。
const SCENARIO_T_RELOAD = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    const mb = await import(modUrl("model-blocks.js"));
    const messages = await import(modUrl("messages.js"));
    const { state } = await import(modUrl("state.js"));
    const sessions = await import(modUrl("sessions.js"));
    const app = await import(modUrl("app.js"));
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    sessions.applyProcessFolded(false);
    state.sessionId = "t-reload";
    state.marks = [];
    state.items.length = 0;
    const items = mb.historyToItems([
      { role: "user", entryId: "t-u1", text: "问题", ts: 1 },
      { role: "assistant", entryId: "t-a1", turnIndex: 7, messageIndex: 2, model: "t-model", ts: 2,
        blocks: [{ type: "thinking", index: 0, turnIndex: 7, messageIndex: 2, text: "已落盘前缀" }], thinking: "已落盘前缀" },
    ]);
    for (const it of items) state.items.push(it);
    messages.renderMessages({ keepScroll: false });
    const target = items[1];
    const domThinking = () => [...document.querySelectorAll("#messages .msg.assistant .thinking-body")].map((el) => el.textContent).join("|");
    const snapshot = () => ({
      thinking: target.blocks.filter((b) => b.kind === "thinking").map((b) => b.text).join("\\n"),
      dom: domThinking(),
      items: state.items.length,
      assistants: state.items.filter((i) => i.role === "assistant").length,
      sameItem: state.items[1] === target,
    });
    const before = snapshot();
    const ev = (type, extra) => ({ type, turnIndex: 7, messageIndex: 2, ...extra });
    app.handleEvent(ev("assistant_start"));
    app.handleEvent(ev("thinking_delta", { blockIndex: 0, delta: "+增量一" }));
    await wait(140);
    const after1 = snapshot();
    app.handleEvent(ev("thinking_delta", { blockIndex: 0, delta: "+增量二" }));
    await wait(140);
    const after2 = snapshot();
    app.handleEvent(ev("thinking_end", { blockIndex: 0, text: "已落盘前缀+增量一+增量二+收尾" }));
    await wait(140);
    const afterEnd = snapshot();
    const thinkingLine = target.thinking;
    state.items.length = 0;
    return { __t: "reload", before, after1, after2, afterEnd, thinkingLine };
  } catch (e) { return { __t: "reload", thrown: String((e && e.stack) || e) }; }
})()`;

const SCENARIO_T_REPLAY = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    const mb = await import(modUrl("model-blocks.js"));
    const messages = await import(modUrl("messages.js"));
    const net = await import(modUrl("net.js"));
    const { state } = await import(modUrl("state.js"));
    const sessions = await import(modUrl("sessions.js"));
    const app = await import(modUrl("app.js"));
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    sessions.applyProcessFolded(false);
    const reset = (raw) => {
      state.sessionId = "t-replay";
      state.marks = [];
      state.items.length = 0;
      const items = mb.historyToItems(raw);
      for (const it of items) state.items.push(it);
      messages.renderMessages({ keepScroll: false });
      return items;
    };
    const domThinking = () => [...document.querySelectorAll("#messages .msg.assistant .thinking-body")].map((el) => el.textContent).join("|");
    reset([
      { role: "user", entryId: "t-r-u0", text: "旧问题", ts: 1 },
      { role: "assistant", entryId: "t-r-a0", turnIndex: 6, messageIndex: 1, model: "r-model", ts: 2, blocks: [{ type: "text", index: 0, turnIndex: 6, messageIndex: 1, text: "上一轮回答" }] },
    ]);
    net.consumeReplayFrames([
      { type: "user_message", text: "旧问题", ts: 1 },
      { type: "assistant_start", turnIndex: 7, messageIndex: 2 },
      { type: "thinking_delta", turnIndex: 7, messageIndex: 2, blockIndex: 0, delta: "刷新前前缀" },
      { type: "thinking_delta", turnIndex: 7, messageIndex: 2, blockIndex: 0, delta: "+刷新前续" },
      { type: "settled" },
    ]);
    await wait(140);
    const replay = { thinking: domThinking(), users: state.items.filter((i) => i.role === "user").length, assistants: state.items.filter((i) => i.role === "assistant").length };
    app.handleEvent({ type: "thinking_delta", turnIndex: 7, messageIndex: 2, blockIndex: 0, delta: "+刷新后" });
    await wait(140);
    const live = { thinking: domThinking() };
    app.handleEvent({ type: "thinking_end", turnIndex: 7, messageIndex: 2, blockIndex: 0, text: "刷新前前缀+刷新前续+刷新后+收尾" });
    await wait(140);
    const ended = { thinking: domThinking() };
    reset([
      { role: "assistant", entryId: "t-r-a1", turnIndex: 8, messageIndex: 1, model: "r-model", ts: 3,
        blocks: [{ type: "thinking", index: 0, turnIndex: 8, messageIndex: 1, text: "历史前缀" }], thinking: "历史前缀" },
    ]);
    net.consumeReplayFrames([
      { type: "assistant_start", turnIndex: 8, messageIndex: 1 },
      { type: "thinking_delta", turnIndex: 8, messageIndex: 1, blockIndex: 0, delta: "历史前缀" },
      { type: "thinking_delta", turnIndex: 8, messageIndex: 1, blockIndex: 0, delta: "+重放增量" },
    ]);
    await wait(140);
    const merged = { thinking: domThinking(), assistants: state.items.filter((i) => i.role === "assistant").length };
    // 已完成汇报的重复回放（进程重启后 live key 重置 L1:1 ≠ 历史 key L2:1）：按文本认领丢弃，不渲染第二遍
    reset([
      { role: "user", entryId: "dup-u", text: "问题", ts: 1 },
      { role: "assistant", entryId: "dup-a", turnIndex: 2, messageIndex: 1, model: "r-model", ts: 2,
        blocks: [{ type: "text", index: 0, turnIndex: 2, messageIndex: 1, text: "最终汇报全文" }], text: "最终汇报全文" },
    ]);
    net.consumeReplayFrames([
      { type: "assistant_start", turnIndex: 1, messageIndex: 1 },
      { type: "text_delta", turnIndex: 1, messageIndex: 1, blockIndex: 0, delta: "最终汇报全文" },
      { type: "assistant_message", turnIndex: 1, messageIndex: 1, blockIndex: 0, text: "最终汇报全文" },
    ]);
    await wait(140);
    const dedupDone = { assistants: state.items.filter((i) => i.role === "assistant").length, dom: document.querySelectorAll("#messages .msg.assistant").length,
      texts: [...document.querySelectorAll("#messages .msg.assistant .bubble")].map((el) => el.textContent).join("|") };
    // 只有思考+工具（无正文）的已完成消息重复回放（key 失配）：按内容签名去重，
    // 不能在历史末尾凭空多出一段「过程」组（2026-12-16 截图：汇报之后又出现过程组）。
    reset([
      { role: "user", entryId: "dup2-u", text: "问题", ts: 1 },
      { role: "assistant", entryId: "dup2-a", turnIndex: 2, messageIndex: 1, model: "r-model", ts: 2,
        blocks: [
          { type: "thinking", index: 0, turnIndex: 2, messageIndex: 1, text: "想过" },
          { type: "toolCall", index: 1, turnIndex: 2, messageIndex: 1, id: "t1", name: "bash", args: {} },
        ], thinking: "想过" },
      { role: "toolResult", toolCallId: "t1", toolName: "bash", text: "ok", ts: 3 },
    ]);
    net.consumeReplayFrames([
      { type: "assistant_start", turnIndex: 9, messageIndex: 1 },
      { type: "thinking_end", turnIndex: 9, messageIndex: 1, blockIndex: 0, text: "想过" },
      { type: "tool_start", turnIndex: 9, messageIndex: 1, blockIndex: 1, id: "t1", name: "bash", args: {} },
      { type: "assistant_message", turnIndex: 9, messageIndex: 1, blockIndex: null, text: "", thinking: "想过" },
    ]);
    await wait(140);
    const dedupThinking = {
      assistants: state.items.filter((i) => i.role === "assistant").length,
      groups: document.querySelectorAll("#messages .process-group").length,
      label: document.querySelector("#messages .process-group .process-group-label")?.textContent ?? "",
      thinkingBlocks: document.querySelectorAll("#messages .thinking-block").length,
    };
    state.items.length = 0;
    return { __t: "replay", replay, live, ended, merged, dedupDone, dedupThinking };
  } catch (e) { return { __t: "replay", thrown: String((e && e.stack) || e) }; }
})()`;

// ------------------------------------------------- 场景 Q（web-stream-queue-edit-r1 Lane Q2：撤回/编辑排队消息的附件与落点）
// 走生产 state.js#recordQueuedAttachments/applyQueueFrame/editQueuedItem/removeQueuedItem + composer.renderAttachments：
// 单条编辑 / 撤回并编辑：文字回输入框（无 [附件] 尾注）、附件原样回附件区 chips、多队列不串台；纯撤回不残留。
const SCENARIO_Q_QUEUE_EDIT = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    const app = await import(modUrl("app.js"));
    const stateMod = await import(modUrl("state.js"));
    const messagesMod = await import(modUrl("messages.js"));
    const composerMod = await import(modUrl("composer.js"));
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    let queue = { steering: [], followUp: ["带附件的排队问题\\n\\n[附件] /tmp/q-a.txt", "第二条排队\\n\\n[附件] /tmp/q-b.pdf"] };
    const calls = [];
    const toasts = [];
    stateMod.linkQueue({
      api: async (url, opts = {}) => {
        calls.push({ url, body: opts.body });
        if (url.endsWith("/queue/remove")) {
          const next = { steering: [...queue.steering], followUp: [...queue.followUp] };
          next[opts.body.kind].splice(opts.body.index, 1);
          queue = next;
          return { steering: [...queue.steering], followUp: [...queue.followUp] };
        }
        if (url.endsWith("/queue/clear")) {
          const cleared = { steering: [...queue.steering], followUp: [...queue.followUp] };
          queue = { steering: [], followUp: [] };
          return cleared;
        }
        throw new Error("unexpected " + url);
      },
      toast: (msg) => toasts.push(msg),
      setSubText: () => {},
      removeItem: messagesMod.removeItem,
      renderAttachments: composerMod.renderAttachments,
    });
    stateMod.state.sessionId = "sess-q";
    stateMod.state.draftKey = "sess-q";
    stateMod.state.items.length = 0;
    stateMod.state.queuedAttachments.clear();
    const prompt = document.getElementById("prompt");
    prompt.value = "";
    stateMod.state.images = [];
    stateMod.state.docs = [];
    composerMod.renderAttachments();
    stateMod.recordQueuedAttachments("sess-q", {
      text: queue.followUp[0],
      images: [{ type: "image", mimeType: "image/jpeg", data: "QAAA" }],
      docs: [{ name: "q-a.txt", path: "/tmp/q-a.txt" }],
    });
    stateMod.recordQueuedAttachments("sess-q", {
      text: queue.followUp[1],
      images: [],
      docs: [{ name: "q-b.pdf", path: "/tmp/q-b.pdf" }],
    });
    app.handleEvent({ type: "queue", steering: [], followUp: [...queue.followUp] });
    const bar = document.getElementById("queue-bar");
    const rows = [...bar.querySelectorAll(".queue-item")];
    const editBtns = rows.map((row) => row.querySelector(".queue-edit-one"));
    editBtns[1].click();
    await wait(60);
    const chipsNow = () => [...document.querySelectorAll("#attachments .chip")].map((el) => el.textContent);
    const afterEdit = {
      text: prompt.value,
      docs: stateMod.state.docs.map((d) => d.path),
      images: stateMod.state.images.map((i) => i.data),
      chips: chipsNow(),
      rows: bar.querySelectorAll(".queue-item").length,
      hasFootnote: prompt.value.includes("[附件]"),
      registry: stateMod.queuedAttachmentSnapshot("sess-q").length,
    };
    bar.querySelector("#btn-queue-edit").click();
    await wait(60);
    const afterAll = {
      text: prompt.value,
      docs: stateMod.state.docs.map((d) => d.path),
      images: stateMod.state.images.map((i) => i.data),
      chips: chipsNow(),
      rows: bar.querySelectorAll(".queue-item").length,
      barHidden: bar.hidden,
      hasFootnote: prompt.value.includes("[附件]"),
      registry: stateMod.queuedAttachmentSnapshot("sess-q").length,
    };
    prompt.value = "";
    prompt.dispatchEvent(new Event("input", { bubbles: true }));
    stateMod.state.images = [];
    stateMod.state.docs = [];
    composerMod.renderAttachments();
    queue = { steering: [], followUp: ["纯撤回这条\\n\\n[附件] /tmp/q-c.txt"] };
    stateMod.recordQueuedAttachments("sess-q", {
      text: queue.followUp[0],
      images: [{ type: "image", mimeType: "image/jpeg", data: "QCCC" }],
      docs: [{ name: "q-c.txt", path: "/tmp/q-c.txt" }],
    });
    app.handleEvent({ type: "queue", steering: [], followUp: [...queue.followUp] });
    bar.querySelector(".queue-item .queue-remove").click();
    await wait(60);
    const afterRemove = {
      text: prompt.value,
      docs: stateMod.state.docs.map((d) => d.path),
      images: stateMod.state.images.map((i) => i.data),
      chips: document.querySelectorAll("#attachments .chip").length,
      rows: bar.querySelectorAll(".queue-item").length,
      barHidden: bar.hidden,
      registry: stateMod.queuedAttachmentSnapshot("sess-q").length,
    };
    // N3 根因 3：dequeueAll 0 条分支也要消费本次登记（否则残留记录会被后续同文本项认领并弹回旧图）
    stateMod.state.queuedAttachments.clear();
    queue = { steering: [], followUp: [] };
    app.handleEvent({ type: "queue", steering: [], followUp: [] });
    const promptBeforeZero = prompt.value;
    stateMod.recordQueuedAttachments("sess-q", {
      text: "残留同文本\\n\\n[附件] /tmp/q-stale.txt",
      images: [{ type: "image", mimeType: "image/jpeg", data: "QSTALE" }],
      docs: [{ name: "q-stale.txt", path: "/tmp/q-stale.txt" }],
    });
    const registryBeforeZero = stateMod.queuedAttachmentSnapshot("sess-q").length;
    await stateMod.dequeueAll();
    await wait(20);
    const afterZero = {
      registryBefore: registryBeforeZero,
      registry: stateMod.queuedAttachmentSnapshot("sess-q").length,
      images: stateMod.state.images.map((i) => i.data),
      docs: stateMod.state.docs.map((d) => d.path),
      textUnchanged: prompt.value === promptBeforeZero,
    };
    stateMod.state.queuedAttachments.clear();
    // 先到的 SSE 已把第二条移到 index 0；HTTP 只返回剩余队列，不能再按 index 找原文。
    const races = [];
    for (const edit of [true, false]) {
      const first = { kind: "followUp", index: 0, id: "q1", text: "第一条" };
      const second = { kind: "followUp", index: 1, id: "q2", text: "第二条" };
      stateMod.clearQueue();
      stateMod.recordQueuedAttachments("sess-q", { id: first.id, text: first.text, docs: [{ path: "/tmp/first.txt" }] });
      stateMod.applyQueueFrame({ steering: [], followUp: [first.text, second.text], items: [first, second], version: 1 });
      prompt.value = "草稿";
      stateMod.state.docs = [];
      const echo = { role: "user", pending: true, queued: true, text: second.text };
      stateMod.state.items.push(echo);
      const reply = { steering: [], followUp: [second.text], items: [{ ...second, index: 0 }], version: 2 };
      let body;
      stateMod.linkQueue({ api: async (_, opts) => { body = opts.body; return reply; } });
      const pending = (edit ? stateMod.editQueuedItem : stateMod.removeQueuedItem)(first.kind, first.index);
      stateMod.applyQueueFrame({ ...reply, version: edit ? 2 : 3 });
      await pending;
      races.push({ body, text: prompt.value, docs: stateMod.state.docs.map((d) => d.path),
        echo: stateMod.state.items.includes(echo), version: stateMod.state.queue.version });
    }
    // 旧服务端只有文本数组：SSE 清空后也应能取回最后一条。失败则保留原队列、草稿。
    stateMod.clearQueue();
    stateMod.applyQueueFrame({ steering: ["最后一条"], followUp: [] });
    stateMod.linkQueue({ api: async () => { throw new Error("conflict"); } });
    await stateMod.editQueuedItem("steering", 0);
    const failed = { text: prompt.value, queue: stateMod.state.queue.steering };
    const empty = { steering: [], followUp: [] };
    stateMod.linkQueue({ api: async () => empty });
    const legacyEdit = stateMod.editQueuedItem("steering", 0);
    stateMod.applyQueueFrame(empty);
    await legacyEdit;
    const legacy = prompt.value;
    stateMod.applyQueueFrame({ steering: [], followUp: ["原会话"] });
    const lateEdit = stateMod.editQueuedItem("followUp", 0);
    stateMod.state.sessionId = "sess-other";
    stateMod.clearQueue();
    prompt.value = "其他会话";
    stateMod.applyQueueFrame({ steering: [], followUp: ["另一条"] });
    await lateEdit;
    const other = { text: prompt.value, queue: stateMod.state.queue.followUp };
    stateMod.clearQueue();
    stateMod.state.sessionId = "sess-q";
    prompt.value = "";
    return { __q: "edit", editButtons: editBtns.filter(Boolean).length, afterEdit, afterAll, afterRemove, afterZero, calls, toasts, races, failed, legacy, other };
  } catch (e) { return { __q: "edit", thrown: String((e && e.stack) || e) }; }
})()`;

/** 场景 T 判据（web-stream-queue-edit-r1 Lane T）。 */
function tRenderChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const steps = obs.steps ?? [];
  const reload = steps.find((step) => step && step.__t === "reload") ?? null;
  const replay = steps.find((step) => step && step.__t === "replay") ?? null;
  const err = (v) => (v?.thrown ? `${v.thrown}` : "");
  add(
    "T1 刷新后流式思考：历史半截前缀立刻完整显示（不新增消息、身份不串）",
    reload?.before?.thinking === "已落盘前缀" && reload?.before?.dom === "已落盘前缀"
      && reload?.after1?.thinking === "已落盘前缀+增量一" && reload?.after1?.dom === "已落盘前缀+增量一"
      && reload?.after1?.sameItem === true && reload?.after1?.assistants === 1 && reload?.after1?.items === 2,
    err(reload) || JSON.stringify({ before: reload?.before, after1: reload?.after1 }),
  );
  add(
    "T1 后续 delta 继续追加不丢不重（逐步增长）",
    reload?.after2?.thinking === "已落盘前缀+增量一+增量二" && reload?.after2?.dom === "已落盘前缀+增量一+增量二",
    err(reload) || JSON.stringify(reload?.after2),
  );
  add(
    "T1 thinking_end 全文与完成态一致",
    reload?.afterEnd?.thinking === "已落盘前缀+增量一+增量二+收尾"
      && reload?.afterEnd?.dom === "已落盘前缀+增量一+增量二+收尾"
      && reload?.thinkingLine === "已落盘前缀+增量一+增量二+收尾",
    err(reload) || JSON.stringify({ afterEnd: reload?.afterEnd, line: reload?.thinkingLine }),
  );
  add(
    "T2 首连回放：在飞消息的思考前缀重建（历史无该条、user_message 不重复）",
    replay?.replay?.thinking === "刷新前前缀+刷新前续"
      && replay?.replay?.users === 1 && replay?.replay?.assistants === 2,
    err(replay) || JSON.stringify(replay?.replay),
  );
  add(
    "T2 回放后续接 live delta 与 thinking_end 全文一致",
    replay?.live?.thinking === "刷新前前缀+刷新前续+刷新后"
      && replay?.ended?.thinking === "刷新前前缀+刷新前续+刷新后+收尾",
    err(replay) || JSON.stringify({ live: replay?.live, ended: replay?.ended }),
  );
  add(
    "T2 历史已有半截 thinking + 回放同前缀：合并去重不重复、不另起消息",
    replay?.merged?.thinking === "历史前缀+重放增量" && replay?.merged?.assistants === 1,
    err(replay) || JSON.stringify(replay?.merged),
  );
  add(
    "T2 已完成汇报重复回放（key 失配）：按文本去重，不把最后一轮汇报渲染两遍",
    replay?.dedupDone?.assistants === 1 && replay?.dedupDone?.dom === 1 && replay?.dedupDone?.texts === "最终汇报全文",
    err(replay) || JSON.stringify(replay?.dedupDone),
  );
  add(
    "T2 已完成思考+工具消息重复回放（key 失配）：按内容签名去重，末尾不多出一段过程组",
    replay?.dedupThinking?.assistants === 1 && replay?.dedupThinking?.groups === 1
      && replay?.dedupThinking?.label === "过程 · 思考 1 轮、调用工具 1 次"
      && replay?.dedupThinking?.thinkingBlocks === 1,
    err(replay) || JSON.stringify(replay?.dedupThinking),
  );
  return results;
}

/** 场景 Q 判据（web-stream-queue-edit-r1 Lane Q2）。 */
function qRenderChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const q = (obs.steps ?? []).find((step) => step && step.__q === "edit") ?? null;
  const err = (v) => (v?.thrown ? `${v.thrown}` : "");
  add(
    "Q2 场景：排队条每行有单条编辑按钮（.queue-edit-one ×2）",
    q?.editButtons === 2,
    err(q) || `editButtons=${q?.editButtons}`,
  );
  add(
    "Q2 场景：单条编辑 —— 文字回输入框且无 [附件] 尾注，文档回附件区（chip）；被编辑项登记已消费",
    q?.afterEdit?.text === "第二条排队" && q?.afterEdit?.hasFootnote === false
      && q?.afterEdit?.docs?.join(",") === "/tmp/q-b.pdf" && q?.afterEdit?.images?.length === 0
      && q?.afterEdit?.chips?.length === 1 && String(q?.afterEdit?.chips?.[0] ?? "").includes("q-b.pdf")
      && q?.afterEdit?.rows === 1 && q?.afterEdit?.registry === 1
      && (q?.calls ?? []).some((c) => c.url.endsWith("/v1/sessions/sess-q/queue/remove") && c.body?.kind === "followUp" && c.body?.index === 1),
    err(q) || JSON.stringify(q?.afterEdit),
  );
  add(
    "Q2 场景：撤回并编辑 —— 文本+文档回填，已发图片不回填（N3：随撤回消失）",
    q?.afterAll?.text === "带附件的排队问题\n\n第二条排队"
      && q?.afterAll?.hasFootnote === false
      && q?.afterAll?.docs?.join(",") === "/tmp/q-a.txt,/tmp/q-b.pdf"
      && q?.afterAll?.images?.length === 0
      && q?.afterAll?.chips?.length === 2
      && (q?.afterAll?.chips ?? []).some((c) => c.includes("q-a.txt"))
      && (q?.afterAll?.chips ?? []).some((c) => c.includes("q-b.pdf"))
      && !(q?.afterAll?.chips ?? []).some((c) => c.includes("QAAA"))
      && q?.afterAll?.rows === 0 && q?.afterAll?.barHidden === true
      && q?.afterAll?.registry === 0,
    err(q) || JSON.stringify(q?.afterAll),
  );
  add(
    "Q2 场景：纯撤回 —— 文字与附件都不残留、队列清空（登记表也消费掉）",
    q?.afterRemove?.text === "" && q?.afterRemove?.docs?.length === 0 && q?.afterRemove?.images?.length === 0
      && q?.afterRemove?.chips === 0 && q?.afterRemove?.rows === 0 && q?.afterRemove?.barHidden === true
      && q?.afterRemove?.registry === 0,
    err(q) || JSON.stringify(q?.afterRemove),
  );
  add(
    "Q2 场景（N3）：dequeueAll 0 条分支也消费本次登记（不残留可被同文本认领的旧图）",
    q?.afterZero?.registryBefore === 1 && q?.afterZero?.registry === 0
      && q?.afterZero?.images?.length === 0 && q?.afterZero?.docs?.length === 0
      && q?.afterZero?.textUnchanged === true,
    err(q) || JSON.stringify(q?.afterZero),
  );
  const [edit, remove] = q?.races ?? [];
  add(
    "Q2 场景：SSE 先到，编辑按原始快照回填第一条及其文档，撤回不动草稿",
    edit?.text === "第一条\n\n草稿" && edit.docs.join() === "/tmp/first.txt" && remove?.text === "草稿" && !remove.docs.length,
    err(q) || JSON.stringify(q?.races),
  );
  add(
    "Q2 场景：单条编辑/撤回只传目标 id，不误删第二条气泡或回退队列版本",
    [edit, remove].every((r) => r?.body?.id === "q1" && !("index" in r.body) && !("kind" in r.body) && r.echo)
      && edit.version === 2 && remove.version === 3,
    err(q) || JSON.stringify(q?.races),
  );
  add(
    "Q2 场景：旧帧编辑失败不动草稿和队列，重试时 SSE 先清空仍能取回最后一条",
    q?.failed?.text === "草稿" && q.failed.queue.join() === "最后一条" && q.legacy === "最后一条\n\n草稿",
    err(q) || JSON.stringify({ failed: q?.failed, legacy: q?.legacy }),
  );
  add(
    "Q2 场景：单条编辑迟到回包不动其他会话的队列或草稿",
    q?.other?.text === "其他会话" && q.other.queue.join() === "另一条",
    err(q) || JSON.stringify(q?.other),
  );
  return results;
}

/** 场景 U3 判据（dispatch-r12 用户 21:38 截图：抽屉布局）。 */
function u3RenderChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const steps = (obs.steps ?? []).filter((step) => step && step.__u3 === "layout");
  const wide = steps.find((step) => step.width >= 900) ?? null;
  const narrow = steps.find((step) => step.width < 900) ?? null;
  const err = (v) => (v?.thrown ? `页面求值异常：${v.thrown}` : "");
  const brief = (v) =>
    v
      ? `w=${v.width} 新建=${v.toggleWidth} 排序=${v.sortWidth} 刷新=${v.refreshWidth} 设置=${v.settingsWidth} `
        + `同排=${v.sameRow} 顺序=${v.orderOk} live=${JSON.stringify(v.liveBox)} search=${JSON.stringify(v.searchBox)} `
        + `composer=${JSON.stringify(v.composer)} status=${JSON.stringify(v.status)}`
      : "（没有读数）";
  add(
    "U6 布局（宽屏 1400）：搜索行 = [搜索框][设置]（#btn-settings 在搜索框右侧同排、不在 #global-settings 内）；工具栏 = [新建会话▸][排序][刷新] 同排",
    wide?.toggleIn === true && wide?.settingsIn === true && wide?.settingsInGlobal === false
      && wide?.settingsSameRow === true && wide?.sameRow === true && wide?.orderOk === true && wide?.errs === 0,
    err(wide) || brief(wide),
  );
  add(
    "U6 布局：活跃会话数 #live-slot 在工具栏行右端（刷新键右侧、不在 .drawer-head；搜索框 flex:1 仍吃余宽；宽/窄都成立）",
    wide?.liveInToolbar === true && wide?.liveNoWrap === true && wide?.searchFlex === true
      && narrow?.liveInToolbar === true && narrow?.liveNoWrap === true && narrow?.searchFlex === true,
    err(wide) || err(narrow) || `宽屏 ${brief(wide)} ｜ 窄屏 ${brief(narrow)}`,
  );
  add(
    "U6 布局：窄屏 420 工具栏四项仍同排、不横溢（新建图标按钮可点；活跃数气泡有宽）",
    narrow?.toggleIn === true && narrow?.sameRow === true && narrow?.orderOk === true && narrow?.liveInToolbar === true
      && narrow?.toolbarNoOverflow === true
      && typeof narrow?.toggleWidth === "number" && narrow.toggleWidth >= 28
      && typeof narrow?.sortWidth === "number" && narrow.sortWidth >= 28
      && typeof narrow?.refreshWidth === "number" && narrow.refreshWidth >= 28
      && typeof narrow?.liveWidth === "number" && narrow.liveWidth >= 28,
    err(narrow) || brief(narrow),
  );
  add(
    "U6 交互：点搜索行「设置」开 #settings 弹层、关得掉；点工具栏活跃数气泡开 #live-menu（锚=live-slot）",
    wide?.settingsOpen === true && wide?.settingsClosed === true
      && wide?.liveMenuOpen === true && wide?.liveMenuAnchor === "live-slot" && wide?.liveMenuClosed === true,
    err(wide) || JSON.stringify({ settingsOpen: wide?.settingsOpen, settingsClosed: wide?.settingsClosed, liveMenuOpen: wide?.liveMenuOpen, anchor: wide?.liveMenuAnchor, liveMenuClosed: wide?.liveMenuClosed }),
  );
  add(
    "U3 布局（D1=A）：新建会话是单按钮（无 caret/aria-expanded；aria 与顶栏 ＋ / rail ＋ 同为新建会话），无 cwd 点击在工具栏下方展开回退表单；再点不收起、点外部收起",
    wide?.before?.hidden === true && wide?.before?.expanded === null && wide?.before?.inGlobal === true
      && wide?.before?.label === "新建会话" && wide?.before?.topbarLabel === "新建会话" && wide?.before?.railLabel === "新建会话"
      && wide?.before?.hasCaret === false
      && wide?.opened?.hidden === false && wide?.opened?.expanded === null && wide?.openedBelow === true
      && wide?.afterSecondClick?.hidden === false
      && wide?.closed?.hidden === true && wide?.closed?.expanded === null,
    err(wide) || JSON.stringify({ before: wide?.before, opened: wide?.opened, below: wide?.openedBelow, second: wide?.afterSecondClick, closed: wide?.closed }),
  );
  add(
    "U3 布局：composer 右侧上下两行三列同列等宽/左右边对齐，输入框在左侧占余宽（宽/窄都成立）",
    wide?.composer?.colAlign === true && wide?.composer?.rowsOk === true && wide?.composer?.promptLeft === true
      && narrow?.composer?.colAlign === true && narrow?.composer?.rowsOk === true && narrow?.composer?.promptLeft === true,
    err(wide) || err(narrow) || `宽屏 ${JSON.stringify(wide?.composer)} ｜ 窄屏 ${JSON.stringify(narrow?.composer)}`,
  );
  add(
    "U3 布局：窄屏 420×800 composer 不横溢、输入框 ≥60px、发送键在视口内（§1.2d 几何棘轮）",
    narrow?.composer?.composerNoOverflow === true && narrow?.composer?.sendInView === true
      && typeof narrow?.composer?.promptWidth === "number" && narrow.composer.promptWidth >= 60
      && typeof narrow?.composer?.sendRight === "number" && narrow.composer.sendRight <= (narrow?.width ?? 0) + 1,
    err(narrow) || `窄屏 ${JSON.stringify(narrow?.composer)} 视口=${narrow?.width}`,
  );
  add(
    "U3 布局：会话行无前置状态符号/不再缩进（两行标题起点相同且紧贴行内 10px padding；仅工作区组头用蓝转圈）",
    Array.isArray(wide?.status?.nameLefts) && wide.status.nameLefts.length === 2
      && Math.abs(wide.status.nameLefts[0] - wide.status.nameLefts[1]) <= 1
      && Array.isArray(wide?.status?.markCounts) && wide.status.markCounts.every((n) => n === 0)
      && Array.isArray(wide?.status?.itemLefts) && wide.status.itemLefts.length === 2
      && wide.status.nameLefts.every((l, i) => Math.abs(l - (wide.status.itemLefts[i] + 10)) <= 1),
    err(wide) || JSON.stringify(wide?.status),
  );
  add(
    "U3 布局：组头状态（§1.2c）活跃=蓝色转圈（streaming + mark-spin）、已完成未读=绿点（unread），不再绿点闪烁",
    String(wide?.status?.groupDotClass ?? "").includes("streaming")
      && String(wide?.status?.groupDotInfo?.animation ?? "").includes("mark-spin")
      && !String(wide?.status?.groupDotInfo?.animation ?? "").includes("mark-pulse")
      && String(wide?.status?.unreadClass ?? "").includes("unread")
      && String(wide?.status?.unreadInfo?.background ?? "").includes("rgb")
      && !String(wide?.status?.unreadInfo?.animation ?? "").includes("mark-pulse"),
    err(wide) || JSON.stringify({ group: wide?.status?.groupDotClass, info: wide?.status?.groupDotInfo, unread: wide?.status?.unreadClass, unreadInfo: wide?.status?.unreadInfo }),
  );
  add(
    "U3 布局：桌面折叠 rail 下 .global-settings / .live-slot / .drawer-head 全收起（display:none），rail 仍显示",
    wide?.collapsedDisplay?.global === "none" && wide?.collapsedDisplay?.live === "none"
      && wide?.collapsedDisplay?.head === "none" && wide?.collapsedDisplay?.rail !== "none",
    err(wide) || JSON.stringify(wide?.collapsedDisplay),
  );
  // web-pin-menu-r1 U1：固定工作区/会话的行尾图钉（真 DOM 几何：13px/12px、primary 色、无障碍文案、
  // 未固定不挂、固定行仍置顶、长标题 ellipsis 且不横溢）。
  const pinRowA = wide?.pins?.rows?.find((r) => r.id === "u3-pin-a") ?? null;
  const pinRowB = wide?.pins?.rows?.find((r) => r.id === "u3-pin-b") ?? null;
  const pinRowC = wide?.pins?.rows?.find((r) => r.id === "u3-pin-c") ?? null;
  const pinRows = wide?.pins?.rows ?? [];
  add(
    "U1 布局：固定工作区组头有图钉（13px primary / title·aria=已固定 / 仅固定组 1 个）",
    wide?.pins?.groupPinCount === 1 &&
      typeof wide?.pins?.groupPin?.width === "number" && wide.pins.groupPin.width >= 11 && wide.pins.groupPin.width <= 14.5 &&
      String(wide?.pins?.groupPin?.color ?? "") === String(wide?.pins?.accentColor ?? "") &&
      wide?.pins?.groupPin?.title === "已固定" && wide?.pins?.groupPin?.ariaLabel === "已固定",
    err(wide) || JSON.stringify(wide?.pins?.groupPin),
  );
  add(
    "U1 布局：固定会话行有图钉（12px primary / title·aria=已固定），未固定行不挂；固定行仍置顶、长标题 ellipsis 不横溢",
    pinRowA?.hasPin === true && pinRowB?.hasPin === false && pinRowC?.hasPin === false &&
      typeof pinRowA?.width === "number" && pinRowA.width >= 10 && pinRowA.width <= 13.5 &&
      String(pinRowA?.color ?? "") === String(wide?.pins?.accentColor ?? "") &&
      pinRowA?.title === "已固定" && pinRowA?.ariaLabel === "已固定" &&
      pinRows[0]?.id === "u3-pin-a" && pinRowA?.nameEllipsis === true && pinRowA?.overflow === true &&
      pinRows.every((r) => r.overflow === true),
    err(wide) || JSON.stringify(wide?.pins),
  );
  return results;
}

/** 场景 U6 判据（dispatch-r12：/tree 回滚后首连回放旧分支不得复活）。 */
function u6RenderChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const u6 = (obs.steps ?? []).find((step) => step && step.__u6 === "rewind") ?? null;
  const err = (v) => (v?.thrown ? `页面求值异常：${v.thrown}` : "");
  const has = (snap, needle) => Boolean(snap) && (snap.texts ?? []).some((t) => t.includes(needle));
  const brief = (snap) => (snap ? `users=${snap.users} assistants=${snap.assistants} texts=${JSON.stringify(snap.texts)}` : "（没有读数）");
  add(
    "U6 回滚后首连回放：旧分支（被 /tree 回退掉的消息）不再出现在 items / DOM 底部",
    u6?.after && !has(u6.after, "尝试走bettbox") && !has(u6.after, "旧分支回答") && !has(u6.after, "旧分支再问一句")
      && !has(u6.after, "旧分支最后一条") && !String(u6.after.domAll ?? "").includes("尝试走bettbox")
      && !String(u6.after.domAll ?? "").includes("旧分支回答")
      && u6.after.users === 2 && u6.after.assistants === 3,
    err(u6) || brief(u6?.after),
  );
  add(
    "U6 回滚后首连回放：水位之后在飞的新回答照常回放（过滤没有把正常回放一并吞掉）",
    has(u6?.after, "正在生成的新回答") && u6?.before?.users === 2 && u6?.before?.assistants === 2,
    err(u6) || brief(u6?.after),
  );
  add(
    "U6 回放水位双源：清掉 state.replayFloorMs 后仍由「活动路径历史 ts 最大值」兜底挡掉旧分支（不依赖单一路）",
    u6?.noFilter && !has(u6.noFilter, "尝试走bettbox") && !has(u6.noFilter, "旧分支回答") && u6.noFilter.users === 2,
    err(u6) || brief(u6?.noFilter),
  );
  return results;
}

/** 场景 ALL-READ 判据（web-mark-all-read-r1 B-9：抽屉一键已读）。 */
function allReadRenderChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const a = (obs.steps ?? []).find((step) => step && step.__ar === "allread") ?? null;
  const err = (v) => (v?.thrown ? `${v.thrown}` : "");
  add(
    "场景 ALL-READ（B-9）：未读绿点存在 → 真点 #btn-mark-all-read → readAt 取 max(now, updatedAt)、pihub.readAt 持久化（旧条目保留）",
    a?.buttonPresent === true &&
      a?.beforeDots >= 2 && a?.beforeUnreadRows >= 2 &&
      typeof a?.readAtA === "number" && a.readAtA === a.future &&
      typeof a?.readAtB === "number" && a.readAtB >= a.now &&
      a?.storedA === a?.readAtA && a?.storedKeepOld === 7 && a?.keepOld === 7,
    err(a) || JSON.stringify({ beforeDots: a?.beforeDots, beforeUnreadRows: a?.beforeUnreadRows, readAtA: a?.readAtA, future: a?.future, readAtB: a?.readAtB, now: a?.now, storedA: a?.storedA, storedKeepOld: a?.storedKeepOld, buttonPresent: a?.buttonPresent, label: a?.buttonLabel }),
  );
  add(
    "场景 ALL-READ（B-9）：点击后组头绿点与会话行未读全消失 + toast「已全部标为已读」可见 + 按钮 aria-label 走 i18n",
    a?.afterDots === 0 && a?.afterUnreadRows === 0 &&
      a?.toastText === "已全部标为已读" && a?.toastVisible === true &&
      a?.buttonLabel === "全部标为已读" && a?.errs === 0,
    err(a) || JSON.stringify({ afterDots: a?.afterDots, afterUnreadRows: a?.afterUnreadRows, toast: a?.toastText, vis: a?.toastVisible, label: a?.buttonLabel, errs: a?.errs }),
  );
  return results;
}

/** 场景 UPDATE（HU-3）：Web 更新入口/确认提交/查单恢复/严格成功核验（真 DOM + 合成 HTTP 夹具）。 */
const SCENARIO_UPDATE_CENTER = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    const updatePanel = await import(modUrl("update-panel.js"));
    const appMod = await import(modUrl("app.js"));
    const i18nMod = await import(modUrl("i18n.js"));
    const stateMod = await import(modUrl("state.js"));
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitFor = async (fn, ms = 2500) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        try { const v = fn(); if (v) return v; } catch {}
        await wait(20);
      }
      return null;
    };
    const jsonResponse = (status, payload) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => null },
      text: async () => JSON.stringify(payload),
    });
    const prevFetch = window.fetch;
    const prevStorage = (() => { try { return localStorage.getItem("pihub.updatePending.v1"); } catch { return null; } })();
    const prevSessionId = stateMod.state.sessionId;
    const prevDraftKey = stateMod.state.draftKey;
    const promptEl = document.getElementById("prompt");
    const prevPrompt = promptEl ? promptEl.value : "";
    const itemsRef = stateMod.state.items;
    const itemsLen = stateMod.state.items.length;
    const syncCalls = { post: 0, query: [], status: 0 };
    const fixture = {
      running: "0.93.22", installed: "0.93.22", webAssets: "web-v1", versionSkew: false, webAssetsSkew: false,
      sessionId: "sid-A", canOperate: true, canUpdate: true, updateDisabledReason: null,
      installable: { version: "0.93.23", source: "npm-registry", checkedAt: new Date().toISOString(), errorCode: null },
      updateLast: null, mode: "accept",
      task: { id: "upd-1", phase: "accepted", terminal: false, errorCode: null,
        versions: { target: "0.93.23", installed: "0.93.22", running: "0.93.22", webAssetsVersion: "web-v2" },
        rollback: { attempted: false, restoredVersion: null, reasonCode: null } },
    };
    let lastPost = null;
    const calls = [];
    window.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || "GET").toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      const rec = { url: u, method, body };
      calls.push(rec);
      if (fixture.delayPreflight && method === "GET" && ["/v1/admin/status", "/v1/web/session", "/v1/health", "/v1/update", "/v1/web/csrf"].includes(u)) await wait(fixture.delayPreflight);
      if (fixture.queryDelayMs && method === "GET" && u.indexOf("/v1/admin/update/") === 0) await wait(fixture.queryDelayMs);
      if (u.indexOf("/v1/admin/update") === 0 && method === "POST" && u === "/v1/admin/update") {
        syncCalls.post += 1;
        lastPost = body;
        if (fixture.mode === "csrf_error") return jsonResponse(403, { error: { code: "csrf", message: "csrf stale" } });
        if (fixture.mode === "accept_delayed") {
          fixture.updateLast = { id: "upd-1", clientRequestId: body.clientRequestId };
          fixture.task = { ...fixture.task, id: "upd-1", phase: "installed", terminal: false, errorCode: "busy",
            versions: { ...fixture.task.versions, installed: "0.93.23" } };
          await wait(fixture.postDelayMs ?? 180);
          return jsonResponse(202, { ok: true, updateId: "upd-1", etaMs: 1000, restart: true, deduped: false });
        }
        if (fixture.mode === "accept") {
          fixture.updateLast = { id: "upd-1", clientRequestId: body.clientRequestId };
          fixture.task = { ...fixture.task, id: "upd-1", phase: "installed", terminal: false, errorCode: "busy",
            versions: { ...fixture.task.versions, installed: "0.93.23" } };
          return jsonResponse(202, { ok: true, updateId: "upd-1", etaMs: 1000, restart: true, deduped: false });
        }
        if (fixture.mode === "accept_failed") {
          fixture.updateLast = { id: "upd-3", clientRequestId: body.clientRequestId };
          fixture.task = { id: "upd-3", phase: "failed", terminal: true, errorCode: "rollback_failed",
            versions: { target: "0.93.23", installed: "0.93.23", running: "0.93.22", webAssetsVersion: "web-v2" },
            rollback: { attempted: true, restoredVersion: "0.93.22", reasonCode: "switch_failed" } };
          return jsonResponse(202, { ok: true, updateId: "upd-3", etaMs: 1000, restart: true, deduped: false });
        }
        if (fixture.mode === "accept_rolled_back") {
          fixture.updateLast = { id: "upd-4", clientRequestId: body.clientRequestId };
          fixture.task = { id: "upd-4", phase: "rolled_back", terminal: true, errorCode: "switch_failed",
            versions: { target: "0.93.23", installed: "0.93.22", running: "0.93.22", webAssetsVersion: "web-v2" },
            rollback: { attempted: true, restoredVersion: "0.93.22", reasonCode: "switch_failed" } };
          return jsonResponse(202, { ok: true, updateId: "upd-4", etaMs: 1000, restart: true, deduped: false });
        }
        if (fixture.mode === "lose_recover") {
          fixture.updateLast = { id: "upd-2", clientRequestId: body.clientRequestId };
          fixture.task = { id: "upd-2", phase: "installed", terminal: false, errorCode: "busy",
            versions: { target: "0.93.23", installed: "0.93.23", running: "0.93.22", webAssetsVersion: "web-v2" },
            rollback: { attempted: false, restoredVersion: null, reasonCode: null } };
          throw new TypeError("network lost after submit");
        }
        if (fixture.mode === "lose_unconfirmed") {
          fixture.updateLast = { id: "upd-other", clientRequestId: "someone-other-request" };
          throw new TypeError("network lost after submit");
        }
        return jsonResponse(409, { error: { code: "update_conflict", message: "conflict" } });
      }
      if (u.indexOf("/v1/admin/update/") === 0 && method === "GET") {
        const id = decodeURIComponent(u.slice("/v1/admin/update/".length));
        syncCalls.query.push(id);
        if (fixture.task && fixture.task.id === id) return jsonResponse(200, fixture.mismatchQueryId ? { ...fixture.task, id: id + "-wrong" } : fixture.task);
        return jsonResponse(404, { error: { code: "unknown_update_id", message: "unknown" } });
      }
      if (u === "/v1/admin/status") {
        syncCalls.status += 1;
        return jsonResponse(200, {
          ok: true, version: fixture.running,
          service: { mode: "reexec", installedVersion: fixture.installed, versionSkew: fixture.versionSkew },
          canOperate: fixture.canOperate, canUpdate: fixture.canUpdate, updateDisabledReason: fixture.updateDisabledReason,
          counts: { live: 1, working: 1, parked: 0, inactive: 0, revivable: 0 },
          liveSessions: [{ id: "s-live", title: "任务甲", work: "working", cwd: "/work/a" }],
          update: { inProgress: Boolean(fixture.updateLast), last: fixture.updateLast },
        });
      }
      if (u === "/v1/update") {
        return jsonResponse(200, { server: { current: fixture.running, latest: fixture.running, installable: fixture.installable } });
      }
      if (u === "/v1/health") {
        return jsonResponse(200, { ok: true, version: fixture.running, installedVersion: fixture.installed,
          webAssetsVersion: fixture.webAssets, versionSkew: fixture.versionSkew, webAssetsSkew: fixture.webAssetsSkew, liveSessions: 1 });
      }
      if (u === "/v1/web/session") return jsonResponse(200, { ok: true, sessionId: fixture.sessionId });
      if (u === "/v1/web/csrf") return jsonResponse(200, { csrf: "csrf-fixture" });
      if (u === "/v1/sessions/sess-update-case") return jsonResponse(200, { session: { id: "sess-update-case" }, index: { id: "sess-update-case" }, live: true });
      return jsonResponse(200, { ok: true });
    };
    try {
      stateMod.state.sessionId = "sess-update-case";
      stateMod.state.draftKey = "sess-update-case";
      if (promptEl) promptEl.value = "保留中的草稿";
      updatePanel.resetUpdateCenter({ clearAllStorage: true });
      document.getElementById("btn-settings").click();
      await wait(30);
      document.getElementById("btn-ops-panel").click();
      const loaded = await waitFor(() => document.getElementById("ops-update-state")?.textContent.includes("可更新到"), 2500);
      const versionsText0 = document.getElementById("ops-update-versions")?.textContent ?? "";
      const stateText0 = document.getElementById("ops-update-state")?.textContent ?? "";
      const impactText = document.getElementById("ops-update-impact")?.textContent ?? "";
      const startBtn = document.getElementById("btn-ops-update-start");
      const confirmBtn = document.getElementById("btn-ops-update-confirm");
      const cancelBtn = document.getElementById("btn-ops-update-cancel");
      const confirmBox = document.getElementById("ops-update-confirm");
      const progressText = () => document.getElementById("ops-update-progress")?.textContent ?? "";
      const reasonText = () => document.getElementById("ops-update-reason")?.textContent ?? "";

      // 只读 / 主机禁用 / 检查失败：准确原因、不显示已最新、零写入
      fixture.canOperate = false; fixture.canUpdate = false; fixture.updateDisabledReason = "host-disabled-fixture";
      await updatePanel.loadUpdateCenter(); await wait(20);
      const readonlyReason = reasonText();
      const readonlyStartDisabled = startBtn.disabled === true;
      const postsReadonly = syncCalls.post;
      fixture.canOperate = true; fixture.canUpdate = false;
      await updatePanel.loadUpdateCenter(); await wait(20);
      const disabledReason = reasonText();
      const disabledStartDisabled = startBtn.disabled === true;
      fixture.canUpdate = true; fixture.installable = { ...fixture.installable, errorCode: "npm_unreachable", checkedAt: new Date().toISOString() };
      await updatePanel.loadUpdateCenter(); await wait(20);
      const failStateText = document.getElementById("ops-update-state")?.textContent ?? "";
      const failStartDisabled = startBtn.disabled === true;
      const failNoLatest = !failStateText.includes("已是最新");
      fixture.installable = { ...fixture.installable, errorCode: null, source: "unknown", checkedAt: new Date().toISOString() };
      await updatePanel.loadUpdateCenter(); await wait(20);
      const unknownSourceState = document.getElementById("ops-update-state")?.textContent ?? "";
      const unknownSourceStartDisabled = startBtn.disabled === true;
      const unknownSourceNoLatest = !unknownSourceState.includes("已是最新");
      const unknownSourceNotSuccess = !progressText().includes("升级成功");
      fixture.installable = { ...fixture.installable, errorCode: null, source: "npm-registry", checkedAt: new Date().toISOString() };
      await updatePanel.loadUpdateCenter(); await wait(20);

      // 确认前零写：点开始只展开确认区，不 POST；取消后仍零写
      startBtn.click(); await wait(20);
      const confirmShown = confirmBox.hidden === false;
      const confirmTitle = document.getElementById("ops-update-confirm-title")?.textContent ?? "";
      const postsBeforeConfirm = syncCalls.post;
      cancelBtn.click(); await wait(20);
      const confirmCanceled = confirmBox.hidden === true;
      const postsAfterCancel = syncCalls.post;

      // 确认一次只写一次（body 冻结字段 + clientRequestId 预先生成）
      startBtn.click(); await wait(20);
      const confirmFocused = document.activeElement === confirmBtn && confirmBtn.tagName === "BUTTON" && confirmBtn.getAttribute("type") === "button";
      confirmBtn.click();
      await waitFor(() => syncCalls.post === 1 && syncCalls.query.length >= 1, 2500);
      await wait(120);
      const postBody = lastPost ? JSON.parse(JSON.stringify(lastPost)) : null;
      const postCountAfterConfirm = syncCalls.post;
      const acceptedProgress = progressText();
      const acceptedNotSuccess = !acceptedProgress.includes("升级成功");
      const storedRaw = (() => { try { return localStorage.getItem("pihub.updatePending.v1") || ""; } catch { return ""; } })();
      const storedHasSecret = /token|cookie|password|authorization|csrf/i.test(storedRaw);
      const storedHasCid = Boolean(postBody && storedRaw.includes(postBody.clientRequestId));

      // installed/busy（目标已装但未生效）不算成功
      const installedProgress = progressText();
      const installedNotSuccess = !installedProgress.includes("升级成功") && installedProgress.includes("终态 否");

      // switching 且目标版本在 health/status 可见也不算成功
      fixture.task.phase = "switching"; fixture.task.errorCode = null;
      fixture.task.versions = { target: "0.93.23", installed: "0.93.23", running: "0.93.23", webAssetsVersion: "web-v2" };
      fixture.running = "0.93.23"; fixture.installed = "0.93.23"; fixture.webAssets = "web-v1";
      await updatePanel.refreshUpdatePanel(); await wait(60);
      const switchingProgress = progressText();
      const switchingNotSuccess = !switchingProgress.includes("升级成功") && switchingProgress.includes("切换中");

      // 终态 succeeded 但 Web 构建不符 → 不报成功
      fixture.task.phase = "succeeded"; fixture.task.terminal = true;
      await updatePanel.refreshUpdatePanel(); await wait(60);
      const mismatchProgress = progressText();
      const mismatchNotSuccess = !mismatchProgress.includes("升级成功") && mismatchProgress.includes("核验未通过");

      // Web 构建/运行/安装版本/无 skew/会话核对一致 → 才报成功；草稿与当前会话保留
      fixture.webAssets = "web-v2"; fixture.versionSkew = false; fixture.webAssetsSkew = false;
      await updatePanel.refreshUpdatePanel(); await waitFor(() => progressText().includes("升级成功"), 2500);
      const successProgress = progressText();
      const postCountAfterSuccess = syncCalls.post;
      const draftPreserved = promptEl ? promptEl.value === "保留中的草稿" : false;
      const sessionPreserved = stateMod.state.sessionId === "sess-update-case";
      const branchPreserved = stateMod.state.items === itemsRef && stateMod.state.items.length === itemsLen;
      const sessionDetailChecked = calls.some((c) => c.method === "GET" && c.url === "/v1/sessions/sess-update-case");
      const clueClearedAfterSuccess = (() => { try { return !localStorage.getItem("pihub.updatePending.v1"); } catch { return true; } })();
      const queryUsedSuccess = syncCalls.query.includes("upd-1");

      // 英文文案切换（同一入口）
      i18nMod.setLocale("en", { persist: false });
      await updatePanel.loadUpdateCenter(); await wait(20);
      const enProgress = progressText();
      const enHasKeys = enProgress.includes("opsUpdate.");
      i18nMod.setLocale("zh-CN", { persist: false });

      // 丢失 202：按 update.last.clientRequestId 精确恢复 updateId，不补发
      updatePanel.resetUpdateCenter({ clearAllStorage: true });
      fixture.sessionId = "sid-B"; fixture.running = "0.93.22"; fixture.installed = "0.93.22"; fixture.webAssets = "web-v1";
      fixture.installable = { version: "0.93.23", source: "npm-registry", checkedAt: new Date().toISOString(), errorCode: null };
      fixture.updateLast = null; fixture.mode = "lose_recover";
      fixture.task = { id: "upd-2", phase: "accepted", terminal: false, errorCode: null,
        versions: { target: "0.93.23", installed: "0.93.22", running: "0.93.22", webAssetsVersion: "web-v2" },
        rollback: { attempted: false, restoredVersion: null, reasonCode: null } };
      syncCalls.post = 0; syncCalls.query.length = 0;
      await updatePanel.loadUpdateCenter(); await wait(20);
      startBtn.click(); await wait(20); confirmBtn.click();
      await waitFor(() => syncCalls.post === 1, 1500);
      await waitFor(() => syncCalls.query.includes("upd-2"), 2500);
      await wait(60);
      const lostPostBody = lastPost ? JSON.parse(JSON.stringify(lastPost)) : null;
      const lostRecovered = syncCalls.query.includes("upd-2");
      const lostPostCount = syncCalls.post;
      const lostProgress = progressText();
      window.dispatchEvent(new Event("offline"));
      window.dispatchEvent(new Event("online"));
      await wait(120);
      const onlinePostCount = syncCalls.post;
      const onlineNoResubmit = onlinePostCount === lostPostCount;
      fixture.task.phase = "succeeded"; fixture.task.terminal = true; fixture.task.errorCode = null;
      fixture.task.versions = { target: "0.93.23", installed: "0.93.23", running: "0.93.23", webAssetsVersion: "web-v2" };
      fixture.running = "0.93.23"; fixture.installed = "0.93.23"; fixture.webAssets = "web-v2";
      await updatePanel.refreshUpdatePanel(); await waitFor(() => progressText().includes("升级成功"), 2500);
      const lostSuccess = progressText().includes("升级成功");

      // 无法唯一对应：不借用最近一次他人成功，不重发，仅重查
      updatePanel.resetUpdateCenter({ clearAllStorage: true });
      fixture.sessionId = "sid-C"; fixture.running = "0.93.22"; fixture.installed = "0.93.22"; fixture.webAssets = "web-v1";
      fixture.installable = { version: "0.93.23", source: "npm-registry", checkedAt: new Date().toISOString(), errorCode: null };
      fixture.updateLast = null; fixture.mode = "lose_unconfirmed";
      syncCalls.post = 0; syncCalls.query.length = 0;
      await updatePanel.loadUpdateCenter(); await wait(20);
      startBtn.click(); await wait(20); confirmBtn.click();
      await waitFor(() => syncCalls.post === 1, 1500);
      await wait(150);
      const unconfirmedProgress = progressText();
      const unconfirmedNotSuccess = !unconfirmedProgress.includes("升级成功");
      const unconfirmedNoBorrow = !syncCalls.query.includes("upd-other");
      const unconfirmedStartDisabled = startBtn.disabled === true;
      document.getElementById("btn-ops-update-refresh").click();
      await wait(180);
      const unconfirmedPostCount = syncCalls.post;
      const unconfirmedRequeriesOnly = unconfirmedPostCount === 1 && !syncCalls.query.includes("upd-other");
      const unconfirmedClueKept = (() => { try { return Boolean(localStorage.getItem("pihub.updatePending.v1")); } catch { return false; } })();

      // 失败 + 回退（终态 failed / rolled_back）不报成功
      updatePanel.resetUpdateCenter({ clearAllStorage: true });
      fixture.sessionId = "sid-D"; fixture.running = "0.93.22"; fixture.installed = "0.93.22"; fixture.webAssets = "web-v1";
      fixture.installable = { version: "0.93.23", source: "npm-registry", checkedAt: new Date().toISOString(), errorCode: null };
      fixture.updateLast = null; fixture.mode = "accept_failed";
      syncCalls.post = 0; syncCalls.query.length = 0;
      await updatePanel.loadUpdateCenter(); await wait(20);
      startBtn.click(); await wait(20); confirmBtn.click();
      await waitFor(() => progressText().includes("回退："), 2500);
      const failedProgress = progressText();
      const failedNotSuccess = !failedProgress.includes("升级成功") && failedProgress.includes("失败");

      updatePanel.resetUpdateCenter({ clearAllStorage: true });
      fixture.sessionId = "sid-E"; fixture.updateLast = null; fixture.mode = "accept_rolled_back";
      syncCalls.post = 0; syncCalls.query.length = 0;
      await updatePanel.loadUpdateCenter(); await wait(20);
      startBtn.click(); await wait(20); confirmBtn.click();
      await waitFor(() => progressText().includes("已回退"), 2500);
      const rolledProgress = progressText();
      const rolledNotSuccess = !rolledProgress.includes("升级成功") && rolledProgress.includes("已回退");

      // 冷启动重入：旧 sessionId 线索 + 服务端重新鉴权返回匹配 update.last ⇒ 接管并核验成功
      updatePanel.resetUpdateCenter({ clearAllStorage: true });
      fixture.sessionId = "sid-F"; fixture.running = "0.93.23"; fixture.installed = "0.93.23"; fixture.webAssets = "web-v2";
      fixture.installable = { version: "0.93.23", source: "npm-registry", checkedAt: new Date().toISOString(), errorCode: null };
      fixture.updateLast = { id: "upd-5", clientRequestId: "cid-cold" };
      fixture.task = { id: "upd-5", phase: "succeeded", terminal: true, errorCode: null,
        versions: { target: "0.93.23", installed: "0.93.23", running: "0.93.23", webAssetsVersion: "web-v2" },
        rollback: { attempted: false, restoredVersion: null, reasonCode: null } };
      fixture.mode = "accept";
      const updateModelMod = await import(modUrl("update-model.js"));
      const seeded = updateModelMod.putPendingClue(updateModelMod.parsePendingStore(null), location.origin, "sid-old", { clientRequestId: "cid-cold", targetVersion: "0.93.23", updateId: null, at: Date.now() });
      localStorage.setItem(updateModelMod.UPDATE_PENDING_STORAGE_KEY, updateModelMod.pendingStoreSerialize(seeded));
      updatePanel.resetUpdateCenter();
      await updatePanel.resumeUpdateCenter();
      await waitFor(() => progressText().includes("升级成功"), 2500);
      const coldSuccess = progressText().includes("升级成功") && progressText().includes("0.93.23");
      const coldQueried = syncCalls.query.includes("upd-5");
      const coldClueCleared = !localStorage.getItem(updateModelMod.UPDATE_PENDING_STORAGE_KEY);

      // 提交时复核：身份/能力/目标已变、取消、失联均零写
      updatePanel.resetUpdateCenter({ clearAllStorage: true });
      fixture.sessionId = "sid-P"; fixture.running = "0.93.22"; fixture.installed = "0.93.22"; fixture.webAssets = "web-v1";
      fixture.versionSkew = false; fixture.webAssetsSkew = false;
      fixture.installable = { version: "0.93.23", source: "npm-registry", checkedAt: new Date().toISOString(), errorCode: null };
      fixture.updateLast = null; fixture.mode = "accept"; fixture.delayPreflight = 0; fixture.mismatchQueryId = false; fixture.queryDelayMs = 0;
      fixture.task = { id: "upd-1", phase: "accepted", terminal: false, errorCode: null,
        versions: { target: "0.93.23", installed: "0.93.22", running: "0.93.22", webAssetsVersion: "web-v2" },
        rollback: { attempted: false, restoredVersion: null, reasonCode: null } };
      syncCalls.post = 0; syncCalls.query.length = 0; syncCalls.status = 0;
      await updatePanel.loadUpdateCenter(); await wait(20);
      startBtn.click(); await wait(10);
      fixture.canOperate = false; fixture.canUpdate = false; fixture.updateDisabledReason = "changed-readonly";
      confirmBtn.click(); await wait(40);
      const postsAfterReadonlyChange = syncCalls.post;
      const confirmClosedAfterReadonly = confirmBox.hidden === true;
      fixture.canOperate = true; fixture.canUpdate = true; fixture.updateDisabledReason = null;
      await updatePanel.loadUpdateCenter(); await wait(20);
      startBtn.click(); await wait(10);
      fixture.installable = { ...fixture.installable, version: "0.93.24", checkedAt: new Date().toISOString() };
      confirmBtn.click(); await wait(40);
      const postsAfterTargetChange = syncCalls.post;
      const confirmClosedAfterTarget = confirmBox.hidden === true;
      fixture.installable = { ...fixture.installable, version: "0.93.23", checkedAt: new Date().toISOString() };
      await updatePanel.loadUpdateCenter(); await wait(20);
      startBtn.click(); await wait(10);
      fixture.sessionId = "sid-P2";
      confirmBtn.click(); await wait(60);
      const postsAfterIdentityChange = syncCalls.post;
      await updatePanel.loadUpdateCenter(); await wait(20);
      startBtn.click(); await wait(10);
      fixture.delayPreflight = 140;
      confirmBtn.click(); await wait(20);
      cancelBtn.click(); await wait(220);
      const postsAfterCancelPreflight = syncCalls.post;
      const confirmClosedAfterCancelPreflight = confirmBox.hidden === true;
      fixture.delayPreflight = 0;
      await updatePanel.loadUpdateCenter(); await wait(20);
      startBtn.click(); await wait(10);
      fixture.delayPreflight = 100;
      confirmBtn.click(); await wait(10);
      window.dispatchEvent(new Event("offline"));
      await wait(160);
      const postsAfterOfflinePreflight = syncCalls.post;
      window.dispatchEvent(new Event("online"));
      fixture.delayPreflight = 0;
      await wait(40);

      // CSRF 错误不自动重发更新 POST；其他 GET 的 csrf 重试语义不变
      updatePanel.resetUpdateCenter({ clearAllStorage: true });
      fixture.sessionId = "sid-CSRF"; fixture.running = "0.93.22"; fixture.installed = "0.93.22"; fixture.webAssets = "web-v1";
      fixture.installable = { version: "0.93.23", source: "npm-registry", checkedAt: new Date().toISOString(), errorCode: null };
      fixture.updateLast = null; fixture.mode = "csrf_error"; fixture.delayPreflight = 0;
      syncCalls.post = 0; syncCalls.query.length = 0;
      await updatePanel.loadUpdateCenter(); await wait(20);
      startBtn.click(); await wait(10);
      confirmBtn.click(); await wait(180);
      const csrfErrorPostCount = syncCalls.post;
      const csrfErrorProgress = progressText();
      const csrfErrorNotSuccess = !csrfErrorProgress.includes("升级成功");
      const netMod = await import(modUrl("net.js"));
      const prevFetch2 = window.fetch;
      let csrfGetCalls = 0;
      window.fetch = async (url, opts = {}) => {
        const u = String(url);
        if (u === "/v1/test-get-csrf-retry") {
          csrfGetCalls += 1;
          if (csrfGetCalls === 1) return jsonResponse(403, { error: { code: "csrf", message: "csrf stale" } });
          return jsonResponse(200, { ok: true, retried: true });
        }
        return prevFetch2(url, opts);
      };
      let csrfGetRetried = false;
      try { const got = await netMod.api("/v1/test-get-csrf-retry"); csrfGetRetried = got?.retried === true && csrfGetCalls === 2; }
      catch { csrfGetRetried = false; }
      window.fetch = prevFetch2;

      // 查单响应 id 必须匹配
      updatePanel.resetUpdateCenter({ clearAllStorage: true });
      fixture.sessionId = "sid-ID"; fixture.running = "0.93.22"; fixture.installed = "0.93.22"; fixture.webAssets = "web-v1";
      fixture.installable = { version: "0.93.23", source: "npm-registry", checkedAt: new Date().toISOString(), errorCode: null };
      fixture.updateLast = null; fixture.mode = "accept"; fixture.mismatchQueryId = true; fixture.queryDelayMs = 0;
      fixture.task = { id: "upd-id", phase: "succeeded", terminal: true, errorCode: null,
        versions: { target: "0.93.23", installed: "0.93.23", running: "0.93.23", webAssetsVersion: "web-v2" },
        rollback: { attempted: false, restoredVersion: null, reasonCode: null } };
      syncCalls.post = 0; syncCalls.query.length = 0;
      const mismatchModel = await import(modUrl("update-model.js"));
      const seededId = mismatchModel.putPendingClue(mismatchModel.parsePendingStore(null), location.origin, "sid-ID", { clientRequestId: "cid-id", targetVersion: "0.93.23", updateId: "upd-id", at: Date.now() });
      localStorage.setItem(mismatchModel.UPDATE_PENDING_STORAGE_KEY, mismatchModel.pendingStoreSerialize(seededId));
      await updatePanel.loadUpdateCenter(); await wait(80);
      const mismatchIdProgress = progressText();
      const mismatchIdNotSuccess = !mismatchIdProgress.includes("升级成功");
      const mismatchIdQueried = syncCalls.query.includes("upd-id");
      const mismatchIdUnconfirmed = mismatchIdProgress.includes("无法唯一确认") || mismatchIdProgress.includes("未确认");
      fixture.mismatchQueryId = false;

      // 登出/身份更换：清内存定时器与陈旧异步响应；不丢本地同源线索
      updatePanel.resetUpdateCenter({ clearAllStorage: true });
      fixture.sessionId = "sid-LOG"; fixture.running = "0.93.22"; fixture.installed = "0.93.22"; fixture.webAssets = "web-v1";
      fixture.installable = { version: "0.93.23", source: "npm-registry", checkedAt: new Date().toISOString(), errorCode: null };
      fixture.updateLast = null; fixture.mode = "accept"; fixture.mismatchQueryId = false; fixture.queryDelayMs = 0;
      fixture.task = { id: "upd-1", phase: "accepted", terminal: false, errorCode: null,
        versions: { target: "0.93.23", installed: "0.93.22", running: "0.93.22", webAssetsVersion: "web-v2" },
        rollback: { attempted: false, restoredVersion: null, reasonCode: null } };
      syncCalls.post = 0; syncCalls.query.length = 0; syncCalls.status = 0;
      await updatePanel.loadUpdateCenter(); await wait(20);
      startBtn.click(); await wait(10); confirmBtn.click();
      await waitFor(() => syncCalls.post === 1 && syncCalls.query.length >= 1, 2000);
      fixture.task = { ...fixture.task, phase: "switching", terminal: false, errorCode: null,
        versions: { target: "0.93.23", installed: "0.93.23", running: "0.93.23", webAssetsVersion: "web-v2" } };
      await updatePanel.refreshUpdatePanel(); await wait(60);
      const logQueryBefore = syncCalls.query.length;
      const logStatusBefore = syncCalls.status;
      document.getElementById("btn-logout")?.click();
      await wait(60);
      const logoutLoginVisible = document.getElementById("login")?.hidden === false;
      await wait(1200);
      const logoutStoppedPoll = syncCalls.query.length === logQueryBefore && syncCalls.status === logStatusBefore;
      await appMod.start(); await wait(80);
      // 迟到响应：查单在途时登出，响应回来不得写内存/触发成功
      fixture.updateLast = { id: "upd-slow", clientRequestId: "cid-slow" };
      fixture.task = { id: "upd-slow", phase: "switching", terminal: false, errorCode: null,
        versions: { target: "0.93.23", installed: "0.93.23", running: "0.93.23", webAssetsVersion: "web-v2" },
        rollback: { attempted: false, restoredVersion: null, reasonCode: null } };
      const lateModel = await import(modUrl("update-model.js"));
      const seededLate = lateModel.putPendingClue(lateModel.parsePendingStore(null), location.origin, "sid-LOG", { clientRequestId: "cid-slow", targetVersion: "0.93.23", updateId: "upd-slow", at: Date.now() });
      localStorage.setItem(lateModel.UPDATE_PENDING_STORAGE_KEY, lateModel.pendingStoreSerialize(seededLate));
      await updatePanel.loadUpdateCenter(); await wait(20);
      fixture.task = { ...fixture.task, phase: "succeeded", terminal: true };
      fixture.queryDelayMs = 220;
      const lateRefresh = updatePanel.refreshUpdatePanel();
      await wait(40);
      document.getElementById("btn-logout")?.click();
      await wait(60);
      await lateRefresh; await wait(80);
      const lateProgress = progressText();
      const lateNotSuccess = !lateProgress.includes("升级成功");
      const lateClueKept = (() => { try { return Boolean(localStorage.getItem(lateModel.UPDATE_PENDING_STORAGE_KEY)); } catch { return false; } })();
      fixture.queryDelayMs = 0;
      await appMod.start(); await wait(80);

      // 身份更换（不登出）同样清内存定时器与陈旧响应
      updatePanel.resetUpdateCenter({ clearAllStorage: true });
      fixture.sessionId = "sid-I1"; fixture.updateLast = null; fixture.mode = "accept";
      fixture.task = { id: "upd-1", phase: "accepted", terminal: false, errorCode: null,
        versions: { target: "0.93.23", installed: "0.93.22", running: "0.93.22", webAssetsVersion: "web-v2" },
        rollback: { attempted: false, restoredVersion: null, reasonCode: null } };
      syncCalls.post = 0; syncCalls.query.length = 0; syncCalls.status = 0;
      await updatePanel.loadUpdateCenter(); await wait(20);
      startBtn.click(); await wait(10); confirmBtn.click();
      await waitFor(() => syncCalls.post === 1 && syncCalls.query.length >= 1, 2000);
      fixture.task = { ...fixture.task, phase: "switching", terminal: false };
      fixture.updateLast = null;
      await updatePanel.refreshUpdatePanel(); await wait(60);
      const idChangeQueryBefore = syncCalls.query.length;
      const idChangeStatusBefore = syncCalls.status;
      fixture.sessionId = "sid-I2";
      await updatePanel.loadUpdateCenter(); await wait(20);
      const idChangeProgress = progressText();
      const idChangeCleared = !idChangeProgress.includes("切换中");
      const idChangeQueryAfterLoad = syncCalls.query.length;
      const idChangeStatusAfterLoad = syncCalls.status;
      await wait(1000);
      const idChangeStoppedPoll = syncCalls.query.length === idChangeQueryAfterLoad && syncCalls.status === idChangeStatusAfterLoad;

      // 隐藏/回前台：停轮询；回前台只重查不重发
      updatePanel.resetUpdateCenter({ clearAllStorage: true });
      fixture.sessionId = "sid-H"; fixture.running = "0.93.22"; fixture.installed = "0.93.22"; fixture.webAssets = "web-v1";
      fixture.installable = { version: "0.93.23", source: "npm-registry", checkedAt: new Date().toISOString(), errorCode: null };
      fixture.updateLast = null; fixture.mode = "accept"; fixture.mismatchQueryId = false; fixture.queryDelayMs = 0;
      fixture.task = { id: "upd-H", phase: "switching", terminal: false, errorCode: null,
        versions: { target: "0.93.23", installed: "0.93.23", running: "0.93.23", webAssetsVersion: "web-v2" },
        rollback: { attempted: false, restoredVersion: null, reasonCode: null } };
      const hiddenModel = await import(modUrl("update-model.js"));
      const seededHidden = hiddenModel.putPendingClue(hiddenModel.parsePendingStore(null), location.origin, "sid-H", { clientRequestId: "cid-H", targetVersion: "0.93.23", updateId: "upd-H", at: Date.now() });
      localStorage.setItem(hiddenModel.UPDATE_PENDING_STORAGE_KEY, hiddenModel.pendingStoreSerialize(seededHidden));
      syncCalls.post = 0; syncCalls.query.length = 0; syncCalls.status = 0;
      await updatePanel.loadUpdateCenter(); await wait(80);
      let vis = "hidden";
      try { Object.defineProperty(document, "visibilityState", { configurable: true, get: () => vis }); } catch {}
      document.dispatchEvent(new Event("visibilitychange"));
      const hiddenQueryBefore = syncCalls.query.length;
      const hiddenStatusBefore = syncCalls.status;
      await wait(1000);
      const hiddenPollStopped = syncCalls.query.length === hiddenQueryBefore && syncCalls.status === hiddenStatusBefore;
      vis = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      await waitFor(() => syncCalls.query.length > hiddenQueryBefore, 1500);
      const visibleRequeries = syncCalls.query.length > hiddenQueryBefore && syncCalls.post === 0;
      try { delete document.visibilityState; } catch {}
      const hiddenProgress = progressText();
      const hiddenNotSuccess = !hiddenProgress.includes("升级成功");

      document.getElementById("btn-ops-close")?.click();
      await wait(20);
      document.getElementById("settings-close")?.click();
      return {
        __upd: "center", loaded: Boolean(loaded), versionsText0, stateText0, impactText,
        readonlyReason, readonlyStartDisabled, postsReadonly,
        disabledReason, disabledStartDisabled,
        failStateText, failStartDisabled, failNoLatest,
        unknownSourceState, unknownSourceStartDisabled, unknownSourceNoLatest, unknownSourceNotSuccess,
        confirmShown, confirmTitle, postsBeforeConfirm, confirmCanceled, postsAfterCancel, confirmFocused,
        postBody, postCountAfterConfirm, acceptedProgress, acceptedNotSuccess,
        storedHasSecret, storedHasCid,
        installedProgress, installedNotSuccess,
        switchingProgress, switchingNotSuccess,
        mismatchProgress, mismatchNotSuccess,
        successProgress, postCountAfterSuccess, draftPreserved, sessionPreserved, branchPreserved, sessionDetailChecked,
        clueClearedAfterSuccess, queryUsedSuccess, enProgress, enHasKeys,
        lostPostBody, lostRecovered, lostPostCount, lostProgress, onlineNoResubmit, lostSuccess,
        unconfirmedProgress, unconfirmedNotSuccess, unconfirmedNoBorrow, unconfirmedStartDisabled,
        unconfirmedPostCount, unconfirmedRequeriesOnly, unconfirmedClueKept,
        failedProgress, failedNotSuccess, rolledProgress, rolledNotSuccess,
        coldSuccess, coldQueried, coldClueCleared,
        postsAfterReadonlyChange, confirmClosedAfterReadonly, postsAfterTargetChange, confirmClosedAfterTarget,
        postsAfterIdentityChange, postsAfterCancelPreflight, confirmClosedAfterCancelPreflight, postsAfterOfflinePreflight,
        csrfErrorPostCount, csrfErrorProgress, csrfErrorNotSuccess, csrfGetRetried,
        mismatchIdProgress, mismatchIdNotSuccess, mismatchIdQueried, mismatchIdUnconfirmed,
        logoutLoginVisible, logoutStoppedPoll, lateProgress, lateNotSuccess, lateClueKept,
        idChangeProgress, idChangeCleared, idChangeStoppedPoll,
        hiddenPollStopped, visibleRequeries, hiddenProgress, hiddenNotSuccess,
      };
    } finally {
      window.fetch = prevFetch;
      updatePanel.resetUpdateCenter({ clearAllStorage: true });
      try {
        if (prevStorage === null) localStorage.removeItem("pihub.updatePending.v1");
        else localStorage.setItem("pihub.updatePending.v1", prevStorage);
      } catch {}
      stateMod.state.sessionId = prevSessionId;
      stateMod.state.draftKey = prevDraftKey;
      if (promptEl) promptEl.value = prevPrompt;
    }
  } catch (e) { return { __upd: "center", thrown: String((e && e.stack) || e) }; }
})()`;

/** 场景 UPDATE 判据（HU-3）：确认前零写、一次确认只写一次、终态核验严格、丢单恢复与隔离。 */
function updateCenterChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const u = (obs.steps ?? []).find((step) => step && step.__upd === "center") ?? null;
  const err = (v) => (v?.thrown ? `${v.thrown}` : v?.__error ? `页面求值异常：${v.__error}` : "");
  add(
    "场景 UPDATE（HU-3）：面板显示运行/已安装/可安装版本 + 受影响任务清单",
    u?.loaded === true && u.versionsText0.includes("0.93.22") && u.versionsText0.includes("0.93.23") && u.versionsText0.includes("npm") && u.impactText.includes("任务甲"),
    err(u) || JSON.stringify({ versions: u?.versionsText0, impact: u?.impactText, loaded: u?.loaded }),
  );
  add(
    "场景 UPDATE（HU-3）：只读/主机禁用/检查失败给准确原因、不显示已最新、不提交",
    u?.readonlyReason && /只读|operator/.test(u.readonlyReason) && u.readonlyStartDisabled === true && u.postsReadonly === 0 &&
      u.disabledReason.includes("host-disabled-fixture") && u.disabledStartDisabled === true &&
      u.failStateText && !u.failStateText.includes("已是最新") && /失败/.test(u.failStateText) && u.failStartDisabled === true && u.failNoLatest === true,
    err(u) || JSON.stringify({ ro: u?.readonlyReason, dis: u?.disabledReason, fail: u?.failStateText, posts: u?.postsReadonly }),
  );
  add(
    "场景 UPDATE（HU-3）：确认前只展开确认区不 POST；取消零写；确认后 clientRequestId/targetVersion/restart 冻结字段只写一次",
    u?.confirmShown === true && u.confirmTitle.includes("0.93.23") && u.postsBeforeConfirm === 0 && u.confirmCanceled === true && u.postsAfterCancel === 0 &&
      u.postCountAfterConfirm === 1 && u.postBody && u.postBody.confirm === "update" && u.postBody.restart === true &&
      u.postBody.targetVersion === "0.93.23" && typeof u.postBody.clientRequestId === "string" &&
      u.postBody.clientRequestId.length >= 1 && u.postBody.clientRequestId.length <= 128 &&
      Object.keys(u.postBody).sort().join(",") === "clientRequestId,confirm,restart,targetVersion" && u.confirmFocused === true,
    err(u) || JSON.stringify({ post: u?.postBody, posts: u?.postCountAfterConfirm, shown: u?.confirmShown }),
  );
  add(
    "场景 UPDATE（HU-3）：线索只存非秘密标识（无 token/cookie/csrf）且含原 clientRequestId",
    u?.storedHasSecret === false && u.storedHasCid === true,
    err(u) || `secret=${u?.storedHasSecret} cid=${u?.storedHasCid}`,
  );
  add(
    "场景 UPDATE（HU-3）：202/installed-busy/switching（目标版本可见）/终态成功但 Web 构建不符 均不算成功",
    u?.acceptedNotSuccess === true && u.installedNotSuccess === true && u.switchingNotSuccess === true && u.mismatchNotSuccess === true &&
      !String(u.successProgress ?? "").includes("核验未通过"),
    err(u) || JSON.stringify({ accepted: u?.acceptedProgress, installed: u?.installedProgress, switching: u?.switchingProgress, mismatch: u?.mismatchProgress }),
  );
  add(
    "场景 UPDATE（HU-3）：仅当终态 succeeded + 原地址健康/目标运行与安装版本/Web 构建一致 + 无 skew + 会话核对一致才报成功；草稿与当前会话保留、线索清除",
    u?.successProgress.includes("升级成功") && u.successProgress.includes("0.93.23") && u.successProgress.includes("web-v2") &&
      u.postCountAfterSuccess === 1 && u.draftPreserved === true && u.sessionPreserved === true && u.branchPreserved === true &&
      u.sessionDetailChecked === true && u.clueClearedAfterSuccess === true && u.queryUsedSuccess === true,
    err(u) || JSON.stringify({ progress: u?.successProgress, draft: u?.draftPreserved, sess: u?.sessionPreserved, clue: u?.clueClearedAfterSuccess }),
  );
  add(
    "场景 UPDATE（HU-3）：英文文案走键表（不泄漏 opsUpdate.* 键名）",
    u?.enHasKeys === false && /succeeded/i.test(String(u.enProgress ?? "")),
    err(u) || `en=${u?.enProgress}`,
  );
  add(
    "场景 UPDATE（HU-3）：丢失 202 按 update.last.clientRequestId 精确恢复 upd-2，不补发；离线/回线不重复 POST；恢复后可核验成功",
    u?.lostRecovered === true && u.lostPostCount === 1 && u.onlineNoResubmit === true && u.lostSuccess === true,
    err(u) || JSON.stringify({ recovered: u?.lostRecovered, posts: u?.lostPostCount, online: u?.onlineNoResubmit, success: u?.lostSuccess, progress: u?.lostProgress }),
  );
  add(
    "场景 UPDATE（HU-3）：无法唯一对应时保持未确认、不借用最近一次他人成功、不重发、仅重查、线索保留",
    u?.unconfirmedNotSuccess === true && u.unconfirmedNoBorrow === true && u.unconfirmedStartDisabled === true &&
      u.unconfirmedRequeriesOnly === true && u.unconfirmedClueKept === true,
    err(u) || JSON.stringify({ progress: u?.unconfirmedProgress, borrow: u?.unconfirmedNoBorrow, posts: u?.unconfirmedPostCount }),
  );
  add(
    "场景 UPDATE（HU-3）：冷启动重入（新 sessionId 重新鉴权）凭服务端 update.last 匹配旧线索接管原单并核验成功，线索清除",
    u?.coldSuccess === true && u.coldQueried === true && u.coldClueCleared === true,
    err(u) || JSON.stringify({ success: u?.coldSuccess, queried: u?.coldQueried, cleared: u?.coldClueCleared }),
  );
  add(
    "场景 UPDATE（HU-3）：失败/回退终态展示原因与回退信息且不报成功",
    u?.failedNotSuccess === true && u.failedProgress.includes("回退失败") && u.failedProgress.includes("0.93.22") &&
      u.rolledNotSuccess === true && u.rolledProgress.includes("切换失败") && u.rolledProgress.includes("0.93.22"),
    err(u) || JSON.stringify({ failed: u?.failedProgress, rolled: u?.rolledProgress }),
  );
  add(
    "场景 UPDATE（HU-3）：来源 unknown 不显示已最新、不可提交、不报成功",
    u?.unknownSourceNoLatest === true && u.unknownSourceStartDisabled === true && u.unknownSourceNotSuccess === true &&
      /来源未知|尚未核实/.test(String(u.unknownSourceState ?? "")),
    err(u) || JSON.stringify({ state: u?.unknownSourceState, disabled: u?.unknownSourceStartDisabled }),
  );
  add(
    "场景 UPDATE（HU-3）：提交时复核当前身份/能力/目标（已变/取消/失联）均零写",
    u?.postsAfterReadonlyChange === 0 && u.confirmClosedAfterReadonly === true &&
      u.postsAfterTargetChange === 0 && u.confirmClosedAfterTarget === true &&
      u.postsAfterIdentityChange === 0 &&
      u.postsAfterCancelPreflight === 0 && u.confirmClosedAfterCancelPreflight === true &&
      u.postsAfterOfflinePreflight === 0,
    err(u) || JSON.stringify({ ro: u?.postsAfterReadonlyChange, target: u?.postsAfterTargetChange, identity: u?.postsAfterIdentityChange, cancel: u?.postsAfterCancelPreflight, offline: u?.postsAfterOfflinePreflight }),
  );
  add(
    "场景 UPDATE（HU-3）：CSRF 错误不自动重发更新 POST（只 POST 一次）；其他 GET 仍保留 csrf 重试语义",
    u?.csrfErrorPostCount === 1 && u.csrfErrorNotSuccess === true && u.csrfGetRetried === true,
    err(u) || JSON.stringify({ posts: u?.csrfErrorPostCount, progress: u?.csrfErrorProgress, getRetried: u?.csrfGetRetried }),
  );
  add(
    "场景 UPDATE（HU-3）：查单响应 id 不匹配时不当作目标任务、不报成功、仅未确认",
    u?.mismatchIdQueried === true && u.mismatchIdNotSuccess === true && u.mismatchIdUnconfirmed === true,
    err(u) || JSON.stringify({ progress: u?.mismatchIdProgress, queried: u?.mismatchIdQueried }),
  );
  add(
    "场景 UPDATE（HU-3）：登出/身份更换清内存定时器与迟到响应（不误报成功、保留本地线索）",
    u?.logoutLoginVisible === true && u.logoutStoppedPoll === true && u.lateNotSuccess === true && u.lateClueKept === true &&
      u.idChangeCleared === true && u.idChangeStoppedPoll === true,
    err(u) || JSON.stringify({ logout: u?.logoutStoppedPoll, late: u?.lateProgress, clue: u?.lateClueKept, idCleared: u?.idChangeCleared, idPoll: u?.idChangeStoppedPoll }),
  );
  add(
    "场景 UPDATE（HU-3）：页面隐藏停轮询；回前台只重查不重发、不误报成功",
    u?.hiddenPollStopped === true && u.visibleRequeries === true && u.hiddenNotSuccess === true,
    err(u) || JSON.stringify({ stopped: u?.hiddenPollStopped, requery: u?.visibleRequeries, progress: u?.hiddenProgress }),
  );
  return results;
}

/** 场景 UPDATE-KEYBOARD（HU-3）：390×844 窄视口下真实键盘 Tab/Enter 完成确认与提交（非 .click/.focus 冒充键盘）。 */
const UPDATE_KEYBOARD_FIXTURE = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const updatePanel = await import(modUrl("update-panel.js"));
    const stateMod = await import(modUrl("state.js"));
    const jsonResponse = (status, payload) => ({
      ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => JSON.stringify(payload),
    });
    const kb = window.__updateKb = { post: 0, query: [], status: 0, postBody: null, mode: "accepted" };
    const fixture = window.__updateKbFixture = {
      running: "0.93.22", installed: "0.93.22", webAssets: "web-v1", sessionId: "sid-KB",
      canOperate: true, canUpdate: true, updateDisabledReason: null,
      installable: { version: "0.93.23", source: "npm-registry", checkedAt: new Date().toISOString(), errorCode: null },
      updateLast: null,
      task: { id: "upd-kb", phase: "accepted", terminal: false, errorCode: null,
        versions: { target: "0.93.23", installed: "0.93.22", running: "0.93.22", webAssetsVersion: "web-v2" },
        rollback: { attempted: false, restoredVersion: null, reasonCode: null } },
    };
    const prevFetch = window.fetch;
    window.__updateKbPrevFetch = prevFetch;
    window.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || "GET").toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      if (u === "/v1/admin/update" && method === "POST") {
        kb.post += 1; kb.postBody = body;
        fixture.updateLast = { id: "upd-kb", clientRequestId: body.clientRequestId };
        fixture.running = "0.93.23"; fixture.installed = "0.93.23"; fixture.webAssets = "web-v2";
        fixture.task = { id: "upd-kb", phase: "succeeded", terminal: true, errorCode: null,
          versions: { target: "0.93.23", installed: "0.93.23", running: "0.93.23", webAssetsVersion: "web-v2" },
          rollback: { attempted: false, restoredVersion: null, reasonCode: null } };
        return jsonResponse(202, { ok: true, updateId: "upd-kb", etaMs: 1000, restart: true, deduped: false });
      }
      if (u.indexOf("/v1/admin/update/") === 0 && method === "GET") {
        const id = decodeURIComponent(u.slice("/v1/admin/update/".length));
        kb.query.push(id);
        if (fixture.task && fixture.task.id === id) return jsonResponse(200, fixture.task);
        return jsonResponse(404, { error: { code: "unknown_update_id", message: "unknown" } });
      }
      if (u === "/v1/admin/status") {
        kb.status += 1;
        return jsonResponse(200, { ok: true, version: fixture.running, service: { mode: "reexec", installedVersion: fixture.installed },
          canOperate: fixture.canOperate, canUpdate: fixture.canUpdate, updateDisabledReason: fixture.updateDisabledReason,
          counts: { live: 1, working: 1, parked: 0 }, liveSessions: [{ id: "s-live", title: "任务甲", work: "working", cwd: "/work/a" }],
          update: { inProgress: Boolean(fixture.updateLast), last: fixture.updateLast } });
      }
      if (u === "/v1/update") return jsonResponse(200, { server: { current: fixture.running, latest: fixture.running, installable: fixture.installable } });
      if (u === "/v1/health") return jsonResponse(200, { ok: true, version: fixture.running, installedVersion: fixture.installed,
        webAssetsVersion: fixture.webAssets, versionSkew: false, webAssetsSkew: false, liveSessions: 1 });
      if (u === "/v1/web/session") return jsonResponse(200, { ok: true, sessionId: fixture.sessionId });
      if (u === "/v1/web/csrf") return jsonResponse(200, { csrf: "csrf-kb" });
      if (u === "/v1/sessions/sess-kb") return jsonResponse(200, { session: { id: "sess-kb" }, index: { id: "sess-kb" }, live: true });
      return prevFetch(url, opts);
    };
    stateMod.state.sessionId = "sess-kb";
    stateMod.state.draftKey = "sess-kb";
    const promptEl = document.getElementById("prompt");
    if (promptEl) promptEl.value = "键盘流程草稿";
    window.__kbItemsRef = stateMod.state.items;
    const itemsLen = stateMod.state.items.length;
    updatePanel.resetUpdateCenter({ clearAllStorage: true });
    document.getElementById("btn-settings")?.click();
    await wait(30);
    document.getElementById("btn-ops-panel")?.click();
    const t0 = Date.now();
    while (Date.now() - t0 < 2000) {
      const st = document.getElementById("ops-update-state")?.textContent ?? "";
      const btn = document.getElementById("btn-ops-update-start");
      if (st.includes("可更新到") && btn && btn.disabled === false) break;
      await wait(20);
    }
    return { __kb: "fixture", ok: true, itemsLen };
  } catch (e) { return { __kb: "fixture", thrown: String((e && e.stack) || e) }; }
})()`;

const SCENARIO_UPDATE_KEYBOARD_MID = `(async () => {
  try {
    const confirm = document.getElementById("ops-update-confirm");
    const confirmBtn = document.getElementById("btn-ops-update-confirm");
    const r = confirmBtn ? confirmBtn.getBoundingClientRect() : null;
    return { __kb: "mid", confirmShown: confirm?.hidden === false, active: document.activeElement?.id ?? "",
      postCount: window.__updateKb?.post ?? -1,
      confirmRect: r ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height } : null };
  } catch (e) { return { __kb: "mid", thrown: String((e && e.stack) || e) }; }
})()`;

const SCENARIO_UPDATE_KEYBOARD_CHECK = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    const kb = window.__updateKb || {};
    const fixture = window.__updateKbFixture || {};
    const progress = document.getElementById("ops-update-progress")?.textContent ?? "";
    const stateMod = await import(modUrl("state.js"));
    const prevFetch = window.__updateKbPrevFetch;
    if (prevFetch) window.fetch = prevFetch;
    const clueRaw = (() => { try { return localStorage.getItem("pihub.updatePending.v1"); } catch { return null; } })();
    return { __kb: "check", postCount: kb.post ?? -1, query: kb.query ?? [], postBody: kb.postBody ?? null,
      progress, clueCleared: !clueRaw, draftPreserved: document.getElementById("prompt")?.value === "键盘流程草稿",
      sessionPreserved: stateMod.state.sessionId === "sess-kb",
      branchPreserved: stateMod.state.items === window.__kbItemsRef,
      itemsLen: stateMod.state.items.length,
      viewport: { w: window.innerWidth, h: window.innerHeight } };
  } catch (e) { return { __kb: "check", thrown: String((e && e.stack) || e) }; }
})()`;

function updateKeyboardChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const steps = obs?.steps ?? [];
  const fixture = steps.find((st) => st && st.__kb === "fixture") ?? null;
  const tabs = steps.find((st) => st && st.tabUntil === "btn-ops-update-start") ?? null;
  const mid = steps.find((st) => st && st.__kb === "mid") ?? null;
  const check = steps.find((st) => st && st.__kb === "check") ?? null;
  const presses = steps.filter((st) => st && st.pressKey === "Enter");
  const rect = mid?.confirmRect;
  const err = (v) => (v?.thrown ? `${v.thrown}` : v?.__error ? `页面求值异常：${v.__error}` : "");
  add(
    "场景 UPDATE-KEYBOARD（HU-3）：390×844 窄视口真实 Tab 聚焦开始按钮 + 真实 Enter 展开确认（零 POST）",
    fixture?.ok === true && tabs?.reached === true && mid?.confirmShown === true &&
      mid?.active === "btn-ops-update-confirm" && mid?.postCount === 0 &&
      presses.length >= 1 && rect && rect.left >= 0 && rect.right <= 390 && rect.top >= 0 && rect.bottom <= 844 && rect.width > 0 && rect.height > 0,
    err(mid) || JSON.stringify({ tabs, mid, fixtureOk: fixture?.ok }),
  );
  add(
    "场景 UPDATE-KEYBOARD（HU-3）：真实 Enter 只提交一次（冻结字段）、查单并严格核验成功；草稿/会话/分支保留",
    check?.postCount === 1 && Array.isArray(check.query) && check.query.includes("upd-kb") &&
      String(check.progress ?? "").includes("升级成功") && check.clueCleared === true &&
      check.draftPreserved === true && check.sessionPreserved === true && check.branchPreserved === true &&
      check.postBody && check.postBody.confirm === "update" && check.postBody.restart === true &&
      check.postBody.targetVersion === "0.93.23" && typeof check.postBody.clientRequestId === "string",
    err(check) || JSON.stringify({ check, presses }),
  );
  add(
    "场景 UPDATE-KEYBOARD（HU-3）：键盘流程页面零脚本错误",
    Array.isArray(obs?.errors) && obs.errors.length === 0,
    obs?.errors?.[0] ?? "",
  );
  return results;
}

/** 场景 UPDATE-RELOAD（HU-3）：真实页面 reload 后按原会话线索恢复查单并核验（不重发 POST）。 */
const UPDATE_RELOAD_PRELOAD = `() => {
  const KEY = "pihub.test.updateFixture.v1";
  const readFixture = () => { try { const raw = localStorage.getItem(KEY); return raw ? JSON.parse(raw) : null; } catch { return null; } };
  const writeFixture = (v) => { try { localStorage.setItem(KEY, JSON.stringify(v)); } catch {} };
  try {
    const h = location.hash || "";
    const i = h.indexOf("updateFixture=");
    if (i >= 0 && !localStorage.getItem(KEY)) {
      const cfg = JSON.parse(decodeURIComponent(h.slice(i + "updateFixture=".length)));
      if (cfg.rememberedSession) localStorage.setItem("pihub.session", cfg.rememberedSession);
      if (cfg.installable && cfg.installable.checkedAt === "now") cfg.installable.checkedAt = new Date().toISOString();
      cfg.counts = { fetch: 0, post: 0, query: [], events: [] };
      writeFixture(cfg);
    }
  } catch {}
  const json = (status, payload) => ({ ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => JSON.stringify(payload), json: async () => payload });
  const orig = window.fetch.bind(window);
  window.fetch = async (url, opts = {}) => {
    const f = readFixture();
    if (!f || !f.enabled) return orig(url, opts);
    const u = String(url);
    const method = String(opts.method || "GET").toUpperCase();
    f.counts = f.counts || { fetch: 0, post: 0, query: [], events: [] };
    f.counts.fetch += 1;
    if (f.counts.events.length < 300) f.counts.events.push(method + " " + u);
    if (u === "/v1/admin/update" && method === "POST") f.counts.post += 1;
    if (u.indexOf("/v1/admin/update/") === 0 && method === "GET") f.counts.query.push(decodeURIComponent(u.slice("/v1/admin/update/".length)));
    if (u === "/v1/web/session") { writeFixture(f); return json(200, { ok: true, sessionId: f.sessionId }); }
    if (u === "/v1/update") { writeFixture(f); return json(200, { server: { current: f.running, latest: f.running, installable: f.installable } }); }
    if (u === "/v1/health") { writeFixture(f); return json(200, { ok: true, version: f.running, installedVersion: f.installed, webAssetsVersion: f.webAssets, versionSkew: false, webAssetsSkew: false, liveSessions: 1 }); }
    if (u === "/v1/admin/status") { writeFixture(f); return json(200, { ok: true, version: f.running, service: { mode: "reexec", installedVersion: f.installed }, canOperate: true, canUpdate: true, updateDisabledReason: null, counts: { live: 1, working: 1, parked: 0 }, liveSessions: [{ id: "s-live", title: "任务甲", work: "working", cwd: "/work/a" }], update: { inProgress: Boolean(f.updateLast), last: f.updateLast || null } }); }
    if (u === "/v1/web/csrf") { writeFixture(f); return json(200, { csrf: "csrf-reload" }); }
    if (u.indexOf("/v1/admin/update/") === 0 && method === "GET") {
      const id = decodeURIComponent(u.slice("/v1/admin/update/".length));
      writeFixture(f);
      if (f.task && f.task.id === id) return json(200, f.task);
      return json(404, { error: { code: "unknown_update_id", message: "unknown" } });
    }
    if (u === "/v1/admin/update" && method === "POST") { writeFixture(f); return json(409, { error: { code: "update_conflict", message: "unexpected post on reload" } }); }
    if (u === "/v1/sessions" || u.indexOf("/v1/sessions?") === 0) {
      writeFixture(f);
      return json(200, { sessions: [{ id: "sess-orig", title: "原聊天", cwd: "/work/a", updatedAt: new Date().toISOString(), model: "m" }], total: 1, truncated: false });
    }
    if (u === "/v1/sessions/sess-orig") { writeFixture(f); return json(200, { session: { id: "sess-orig", live: false }, index: { id: "sess-orig" }, id: "sess-orig", live: false }); }
    if (u.indexOf("/v1/sessions/sess-orig/history") === 0) {
      writeFixture(f);
      return json(200, { messages: [{ role: "user", entryId: "u1", text: "恢复的聊天", ts: 1 }, { role: "assistant", entryId: "a1", text: "原回答", ts: 2 }], total: 2, nextBefore: null });
    }
    if (u.indexOf("/v1/sessions/sess-orig/state") === 0 || u.indexOf("/v1/sessions/sess-orig/stats") === 0 || u.indexOf("/v1/sessions/sess-orig/marks") === 0) {
      writeFixture(f);
      return json(200, {});
    }
    return orig(url, opts);
  };
}`;

const SCENARIO_UPDATE_RELOAD_SEED = `(async () => {
  try {
    const KEY = "pihub.test.updateFixture.v1";
    const f = JSON.parse(localStorage.getItem(KEY));
    f.sessionId = "sid-new";
    f.running = "0.93.23"; f.installed = "0.93.23"; f.webAssets = "web-v2";
    f.updateLast = { id: "upd-reload", clientRequestId: "cid-reload" };
    f.task = { id: "upd-reload", phase: "succeeded", terminal: true, errorCode: null,
      versions: { target: "0.93.23", installed: "0.93.23", running: "0.93.23", webAssetsVersion: "web-v2" },
      rollback: { attempted: false, restoredVersion: null, reasonCode: null } };
    f.counts.reloadAt = f.counts.events.length;
    localStorage.setItem(KEY, JSON.stringify(f));
    const origin = location.origin;
    const store = { version: 1, hosts: { [origin]: { sessions: { "sid-old": { clientRequestId: "cid-reload", targetVersion: "0.93.23", updateId: null, at: Date.now() } } } } };
    localStorage.setItem("pihub.updatePending.v1", JSON.stringify(store));
    return { __reload: "seed", ok: true, remembered: localStorage.getItem("pihub.session") };
  } catch (e) { return { __reload: "seed", thrown: String((e && e.stack) || e) }; }
})()`;

const SCENARIO_UPDATE_RELOAD_CHECK = `(async () => {
  try {
    const KEY = "pihub.test.updateFixture.v1";
    const f = JSON.parse(localStorage.getItem(KEY));
    const events = f.counts.events.slice(f.counts.reloadAt || 0);
    const histIdx = events.findIndex((e) => e.indexOf("/v1/sessions/sess-orig/history") >= 0);
    const queryIdx = events.findIndex((e) => e === "GET /v1/admin/update/upd-reload");
    const detailIdx = events.findIndex((e, i) => i > histIdx && e === "GET /v1/sessions/sess-orig" && i > queryIdx);
    const progress = document.getElementById("ops-update-progress")?.textContent ?? "";
    const messages = document.getElementById("messages")?.textContent ?? "";
    const clueRaw = (() => { try { return localStorage.getItem("pihub.updatePending.v1"); } catch { return null; } })();
    return { __reload: "check", postCount: f.counts.post, query: f.counts.query, eventsCount: events.length,
      events: events.slice(0, 30),
      histIdx, queryIdx, detailIdx, progress, messages, clueCleared: !clueRaw,
      remembered: localStorage.getItem("pihub.session") };
  } catch (e) { return { __reload: "check", thrown: String((e && e.stack) || e) }; }
})()`;

function updateReloadChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const steps = obs?.steps ?? [];
  const seed = steps.find((st) => st && st.__reload === "seed") ?? null;
  const check = steps.find((st) => st && st.__reload === "check") ?? null;
  const reloaded = steps.find((st) => st && st.reloaded === true) ?? null;
  const err = (v) => (v?.thrown ? `${v.thrown}` : v?.__error ? `页面求值异常：${v.__error}` : "");
  add(
    "场景 UPDATE-RELOAD（HU-3）：真实浏览上下文 reload 后恢复原聊天、按旧线索查单并严格核验成功（零重发 POST）",
    seed?.ok === true && reloaded?.reloaded === true &&
      check?.postCount === 0 && Array.isArray(check.query) && check.query.includes("upd-reload") &&
      String(check.progress ?? "").includes("升级成功") && String(check.progress ?? "").includes("web-v2") &&
      String(check.messages ?? "").includes("恢复的聊天") && check.clueCleared === true &&
      check.remembered === "sess-orig",
    err(check) || JSON.stringify({ seed, check, reloaded }),
  );
  add(
    "场景 UPDATE-RELOAD（HU-3）：启动顺序先恢复原会话历史，再查更新单并核验会话",
    check?.histIdx >= 0 && check.queryIdx > check.histIdx && check.detailIdx > check.queryIdx && check.detailIdx >= 0,
    err(check) || JSON.stringify({ histIdx: check?.histIdx, queryIdx: check?.queryIdx, detailIdx: check?.detailIdx, events: check?.eventsCount }),
  );
  add(
    "场景 UPDATE-RELOAD（HU-3）：真实 reload 后页面零脚本错误",
    Array.isArray(obs?.errors) && obs.errors.length === 0,
    obs?.errors?.[0] ?? "",
  );
  return results;
}

/** 场景 OPS（session-ops-panel-r1 Phase 1）：只读运维面板（设置弹层入口 → 概览/计数/会话/诊断 → 关闭）。 */
const SCENARIO_OPS_PANEL = `(async () => {
  try {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const settingsBtn = document.getElementById("btn-settings");
    const entryBtn = document.getElementById("btn-ops-panel");
    const panel = document.getElementById("ops-panel");
    if (!settingsBtn || !entryBtn || !panel) return { __ops: "panel", present: false };
    settingsBtn.click();
    await sleep(50);
    const wasHidden = panel.hidden === true;
    entryBtn.click();
    for (let i = 0; i < 60; i += 1) {
      await sleep(50);
      const ov = document.getElementById("ops-overview");
      const cnt = document.getElementById("ops-counts");
      const lst = document.getElementById("ops-sessions-list");
      const dg = document.getElementById("ops-diagnostics-body");
      if (ov && ov.textContent.trim() && cnt && cnt.textContent.trim() && lst && lst.textContent.trim() && dg && dg.textContent.trim()) break;
    }
    const overview = document.getElementById("ops-overview")?.textContent ?? "";
    const counts = document.getElementById("ops-counts")?.textContent ?? "";
    const sessions = document.getElementById("ops-sessions-list")?.textContent ?? "";
    const diag = document.getElementById("ops-diagnostics-body")?.textContent ?? "";
    const opened = panel.hidden === false;
    document.getElementById("btn-ops-close")?.click();
    await sleep(30);
    const closed = panel.hidden === true;
    document.getElementById("settings-close")?.click();
    await sleep(30);
    return { __ops: "panel", present: true, wasHidden, opened, closed, overview, counts, sessions, diag, errs: (window.__errs || []).length };
  } catch (e) { return { __ops: "panel", thrown: String((e && e.stack) || e) }; }
})()`;

/** 场景 OPS 判据（session-ops-panel-r1 Phase 1）：面板四区有真实内容、可开关、页面零脚本错误。 */
function opsPanelRenderChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const o = (obs.steps ?? []).find((step) => step && step.__ops === "panel") ?? null;
  const err = (v) => (v?.thrown ? `${v.thrown}` : v?.__error ? `页面求值异常：${v.__error}` : "");
  add(
    "场景 OPS（只读运维面板）：设置弹层入口 → 面板打开 → 概览/计数/会话/诊断四区有内容 → 关闭",
    o?.present === true && o?.wasHidden === true && o?.opened === true && o?.closed === true &&
      typeof o?.overview === "string" && o.overview.trim().length > 0 && !o.overview.includes("ops.") &&
      typeof o?.counts === "string" && o.counts.trim().length > 0 && !o.counts.includes("ops.") &&
      typeof o?.sessions === "string" && o.sessions.trim().length > 0 &&
      typeof o?.diag === "string" && o.diag.trim().length > 0 && !o.diag.includes("ops."),
    err(o) || JSON.stringify({ opened: o?.opened, closed: o?.closed, overview: (o?.overview ?? "").slice(0, 90), counts: o?.counts, diagLen: (o?.diag ?? "").length }),
  );
  add(
    "场景 OPS（只读运维面板）：未触发脚本错误（缺端点/降级不崩）",
    o?.errs === 0,
    err(o) || `errs=${o?.errs}`,
  );
  return results;
}

// ------------------------------------------------- 场景 SLASH（slash-subcommand-r1）
// 真 DOM / 真输入事件 / 真按钮点击：`/auto ` 出子命令候选 → mousedown 选中补全 → 发送走 /command。
// window.fetch 换成受控夹具，记录请求 URL/body，并断言没有乐观用户气泡、没有误置流式态。
const SCENARIO_SLASH_SUBCOMMAND = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    await import(modUrl("app.js"));
    const stateMod = await import(modUrl("state.js"));
    const messagesMod = await import(modUrl("messages.js"));
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const prev = {
      sessionId: stateMod.state.sessionId,
      draftKey: stateMod.state.draftKey,
      commands: stateMod.state.commands,
      commandsAt: stateMod.state.commandsAt,
      items: stateMod.state.items.slice(),
      images: stateMod.state.images.slice(),
      docs: stateMod.state.docs.slice(),
      streaming: stateMod.state.streaming,
      pendingRewind: stateMod.state.pendingRewind,
      fetch: window.fetch,
      promptValue: document.getElementById("prompt").value,
    };
    const calls = [];
    const commands = [
      { name: "model", aliases: ["m"], usage: "/model [provider/model]", description: "切换模型", source: "builtin", supported: true, hint: null },
      { name: "share", aliases: [], usage: "/share", description: "分享", source: "builtin", supported: false, hint: "用导出/分享" },
      {
        name: "auto",
        description: "pi-auto 开关：/auto on|off|status",
        source: "extension",
        sourceInfo: {},
        subcommands: [
          { value: "on", description: "开启" },
          { value: "off", description: "关闭" },
          { value: "status", description: "查看状态" },
        ],
      },
    ];
    stateMod.state.sessionId = "sess-slash";
    stateMod.state.draftKey = "sess-slash";
    stateMod.state.commands = commands;
    stateMod.state.commandsAt = Date.now();
    stateMod.state.items.length = 0;
    stateMod.state.images = [];
    stateMod.state.docs = [];
    stateMod.state.streaming = false;
    stateMod.state.pendingRewind = null;
    messagesMod.renderMessages({ keepScroll: false });
    const jsonResponse = (status, payload) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(payload) });
    window.fetch = async (url, opts = {}) => {
      const u = String(url);
      const rec = { url: u, method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null };
      calls.push(rec);
      if (u.indexOf("/v1/sessions/sess-slash/command") >= 0) {
        return jsonResponse(200, { ok: true, command: "auto", source: "extension", disposition: "handled", message: "已执行 /auto" });
      }
      if (u.indexOf("/prompt") >= 0) {
        return jsonResponse(200, { disposition: "started", claimed: true });
      }
      return jsonResponse(200, {});
    };
    const prompt = document.getElementById("prompt");
    const slash = document.getElementById("slash");
    const rowNames = () => [...slash.querySelectorAll(".slash-item .slash-name")].map((el) => el.textContent);
    const type = (value) => {
      prompt.value = value;
      prompt.setSelectionRange(value.length, value.length);
      prompt.dispatchEvent(new Event("input", { bubbles: true }));
    };
    type("/au");
    const cmdCandidates = slash.hidden ? [] : rowNames();
    type("/auto ");
    const subCandidates = slash.hidden ? [] : rowNames();
    type("/auto o");
    const oCandidates = slash.hidden ? [] : rowNames();
    type("/auto ");
    const firstRow = slash.querySelector(".slash-item");
    if (firstRow) {
      firstRow.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "touch", button: 0 }));
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerType: "touch", button: 0 }));
    }
    const completed = prompt.value;
    const slashHiddenAfterPick = slash.hidden === true;
    calls.length = 0;
    document.getElementById("btn-send").click();
    await wait(120);
    const commandCall = calls.find((c) => c.method === "POST" && c.url.indexOf("/v1/sessions/sess-slash/command") >= 0);
    const promptCalled = calls.some((c) => c.method === "POST" && c.url.indexOf("/prompt") >= 0);
    const result = {
      __s: "slash",
      cmdCandidates,
      subCandidates,
      oCandidates,
      completed,
      slashHiddenAfterPick,
      commandUrl: commandCall ? commandCall.url : null,
      commandBody: commandCall ? commandCall.body : null,
      promptCalled,
      userBubbles: stateMod.state.items.filter((it) => it.role === "user").length,
      domUserBubbles: document.querySelectorAll("#messages .msg.user").length,
      streaming: stateMod.state.streaming,
      inputAfter: prompt.value,
      toast: document.getElementById("toast") ? document.getElementById("toast").textContent : "",
    };
    window.fetch = prev.fetch;
    stateMod.state.sessionId = prev.sessionId;
    stateMod.state.draftKey = prev.draftKey;
    stateMod.state.commands = prev.commands;
    stateMod.state.commandsAt = prev.commandsAt;
    stateMod.state.images = prev.images;
    stateMod.state.docs = prev.docs;
    stateMod.state.streaming = prev.streaming;
    stateMod.state.pendingRewind = prev.pendingRewind;
    stateMod.state.items.length = 0;
    stateMod.state.items.push(...prev.items);
    prompt.value = prev.promptValue;
    messagesMod.renderMessages({ keepScroll: true });
    return result;
  } catch (e) { return { __s: "slash", thrown: String((e && e.stack) || e) }; }
})()`;

/** 场景 SLASH 判据（slash-subcommand-r1）：候选 → 选中补全 → 发送走 /command 非 /prompt。 */
function slashRenderChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const s = (obs.steps ?? []).find((step) => step && step.__s === "slash") ?? null;
  const err = (v) => (v?.thrown ? `${v.thrown}` : v?.__error ? `页面求值异常：${v.__error}` : "");
  add(
    "场景 SLASH（slash-subcommand-r1）：/au 出 /auto；/auto 空 → on/off/status；/auto o → on/off；选中补全 `/auto on ` 且浮层收起",
    Array.isArray(s?.cmdCandidates) && s.cmdCandidates.join(",") === "/auto"
      && Array.isArray(s?.subCandidates) && s.subCandidates.join(",") === "/auto on,/auto off,/auto status"
      && Array.isArray(s?.oCandidates) && s.oCandidates.join(",") === "/auto on,/auto off"
      && s?.completed === "/auto on " && s?.slashHiddenAfterPick === true,
    err(s) || JSON.stringify({ cmd: s?.cmdCandidates, sub: s?.subCandidates, o: s?.oCandidates, completed: s?.completed, hidden: s?.slashHiddenAfterPick }),
  );
  add(
    '场景 SLASH（slash-subcommand-r1）：发送走 POST /v1/sessions/sess-slash/command {text:"/auto on"} 非 /prompt，无乐观气泡/不进流式',
    s?.commandUrl === "/v1/sessions/sess-slash/command"
      && s?.commandBody?.text === "/auto on"
      && s?.promptCalled === false
      && s?.userBubbles === 0 && s?.domUserBubbles === 0
      && s?.streaming === false && s?.inputAfter === "" && s?.toast === "已执行 /auto",
    err(s) || JSON.stringify({ url: s?.commandUrl, body: s?.commandBody, prompt: s?.promptCalled, bubbles: s?.userBubbles, dom: s?.domUserBubbles, streaming: s?.streaming, input: s?.inputAfter, toast: s?.toast }),
  );
  return results;
}

// ------------------------------------------------- 场景 U3（dispatch-r12 + dispatch-r13 U6）：抽屉布局
// r12 用户 21:38 截图：「新建会话（指定工作区）」搬到顶部与「设置」并列；活跃会话数量徽标移到搜索栏后面。
// r13 U6 用户 12:39 截图（本文本针对的当前形状）：「设置」与活跃数气泡**位置对调** ——
// 搜索行 = [搜索框][设置]，工具栏行 = [新建会话╗][排序][刷新][活跃数气泡]。
// 真 DOM 量几何：设置键与搜索框同排且在搜索框右侧（不在 #global-settings）；气泡在 #workspace-sort-row
// 右端且在刷新键右侧（不在 .drawer-head）；点切换键 ⇒ 表单在全局区下方展开/收起；
// 点「设置」开 #settings 弹层、点气泡开 #live-menu 且锚在气泡上；宽屏折叠 rail 下这些块都 display:none（rail 仍 flex）。
// 同一份表达式在 1400×900 与 420×800 各跑一次（窄屏不许挤破：四项仍同排）。
const SCENARIO_U3_LAYOUT = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    await import(modUrl("app.js"));
    const stateMod = await import(modUrl("state.js"));
    const panelsMod = await import(modUrl("panels.js"));
    const drawerMod = await import(modUrl("drawer.js"));
    const raf = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const drawer = document.getElementById("drawer");
    const wasHidden = drawer ? drawer.hidden : true;
    const prevSession = stateMod.state.sessionId;
    const prevSessions = stateMod.state.sessions;
    const prevReadAt = stateMod.state.readAt;
    if (drawer) drawer.hidden = false;
    document.body.classList.remove("sidebar-collapsed");
    stateMod.state.sessionId = "u3-measure";
    await panelsMod.refreshLiveSettings({ force: true });
    await raf();
    const rectOf = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
    };
    const byId = (id) => rectOf(document.getElementById(id));
    const searchBox = rectOf(document.querySelector(".drawer-head .search-box"));
    const searchInput = byId("session-search");
    const live = byId("live-slot");
    const toggle = byId("btn-new-session-toggle");
    const sort = byId("btn-sort-workspaces");
    const refresh = byId("btn-refresh");
    const settings = byId("btn-settings");
    const sortRow = rectOf(document.getElementById("workspace-sort-row"));
    const globalBox = document.getElementById("global-settings");
    const toggleEl = document.getElementById("btn-new-session-toggle");
    const settingsEl = document.getElementById("btn-settings");
    const liveEl = document.getElementById("live-slot");
    const headEl = document.querySelector(".drawer-head");
    const form = document.getElementById("new-session");
    const sameRow = (list) => list.every((b) => b && Math.abs(b.top - list[0].top) <= 3);
    // dispatch-r13 U6（用户 12:39 截图）：设置与活跃数气泡**位置对调** ——
    // 搜索行 = [搜索框][设置]，工具栏行 = [新建会话▸][排序][刷新][活跃数气泡]。
    const orderOk = [toggle, sort, refresh, live].every((b, i, arr) => b && (i === 0 || b.left > arr[i - 1].left + 1));
    const toggleInGlobal = Boolean(globalBox && toggleEl && globalBox.contains(toggleEl));
    const settingsInHead = Boolean(headEl && settingsEl && headEl.contains(settingsEl)) && !globalBox?.contains(settingsEl);
    const settingsSameRow = Boolean(settings && searchBox)
      && Math.abs((settings.top + settings.bottom) / 2 - (searchBox.top + searchBox.bottom) / 2) <= 3
      && settings.left >= searchBox.right - 2;
    const liveSameRow = Boolean(live && searchBox)
      && Math.abs((live.top + live.bottom) / 2 - (searchBox.top + searchBox.bottom) / 2) <= 3
      && live.left >= searchBox.right - 2;
    const liveInToolbar = Boolean(sortRow && liveEl && liveEl.closest("#workspace-sort-row"))
      && Boolean(refresh && live && live.left >= refresh.right - 2)
      && !liveEl.closest(".drawer-head");
    const liveNoWrap = Boolean(live) && getComputedStyle(liveEl).whiteSpace === "nowrap";
    const searchFlex = Boolean(searchBox && settings) && searchBox.width > settings.width && searchBox.width >= 60;
    const toolbarNoOverflow = Boolean(sortRow) && sortRow.right <= window.innerWidth + 1
      && Math.max(toggle?.right ?? 0, refresh?.right ?? 0, live?.right ?? 0) <= window.innerWidth + 1;
    const widths = {
      toggle: Math.round(toggle?.width ?? 0), sort: Math.round(sort?.width ?? 0),
      refresh: Math.round(refresh?.width ?? 0), settings: Math.round(settings?.width ?? 0), live: Math.round(live?.width ?? 0),
    };
    // U6 交互：点「设置」开 #settings 弹层；点活跃数气泡开 #live-menu 且弹层锚在气泡本身（panels.js 绑定点不变）。
    const settingsPanel = document.getElementById("settings");
    settingsEl?.click();
    await raf();
    const settingsOpen = settingsPanel ? !settingsPanel.hidden && settingsPanel.checkVisibility() : false;
    document.getElementById("settings-close")?.click();
    await raf();
    const settingsClosed = settingsPanel ? settingsPanel.hidden === true : false;
    const liveMenu = document.getElementById("live-menu");
    liveEl?.click();
    await wait(120);
    const liveMenuAnchor = liveMenu ? liveMenu.dataset.anchor ?? "" : "";
    const liveMenuOpen = Boolean(liveMenu && !liveMenu.hidden && liveMenu.getBoundingClientRect().width > 0);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await raf();
    const liveMenuClosed = liveMenu ? liveMenu.hidden === true : false;
    const before = {
      hidden: form?.hidden === true,
      expanded: toggleEl?.getAttribute("aria-expanded"),
      inGlobal: Boolean(globalBox && form && globalBox.contains(form)),
      label: toggleEl?.getAttribute("aria-label") ?? "",
      topbarLabel: document.getElementById("btn-new")?.getAttribute("aria-label") ?? "",
      railLabel: document.getElementById("btn-rail-new")?.getAttribute("aria-label") ?? "",
      hasCaret: Boolean(toggleEl?.querySelector?.(".caret")),
    };
    toggleEl?.click();
    await raf();
    const opened = { hidden: form?.hidden === true, expanded: toggleEl?.getAttribute("aria-expanded") };
    const openedBelow = Boolean(form && toggle && form.getBoundingClientRect().height > 0 && form.getBoundingClientRect().top >= toggle.bottom - 1);
    toggleEl?.click();
    await raf();
    const afterSecondClick = { hidden: form?.hidden === true, expanded: toggleEl?.getAttribute("aria-expanded") };
    document.getElementById("session-search")?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    document.getElementById("session-search")?.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    await raf();
    const closed = { hidden: form?.hidden === true, expanded: toggleEl?.getAttribute("aria-expanded") };
    // 回退表单展开时 newSessionIn 会刷新列表；等它落定再继续本场景后续 state 夹具
    await wait(300);
    // §1.2d composer：输入框左侧占余宽；右侧上下两行三列（同列等宽/左右边对齐）
    const labelOf = (id) => rectOf(document.getElementById(id)?.closest(".select, label") || document.getElementById(id));
    const prompt = byId("prompt");
    const model = labelOf("model-select");
    const doc = labelOf("doc-input");
    const sendMode = byId("btn-send-mode");
    const thinking = labelOf("thinking-select");
    const image = labelOf("image-input");
    const sendCell = rectOf(document.querySelector(".composer-send-cell"));
    const send = byId("btn-send");
    const sameTop = (a, b) => Boolean(a && b) && Math.abs(a.top - b.top) <= 3;
    const colPairs = [[model, thinking], [doc, image], [sendMode, sendCell]];
    const colAlign = colPairs.every(([a, b]) => a && b && Math.abs(a.left - b.left) <= 2 && Math.abs(a.width - b.width) <= 2);
    const rowsOk = sameTop(model, doc) && sameTop(model, sendMode) && sameTop(thinking, image) && sameTop(thinking, sendCell) && model.top < thinking.top - 2;
    const promptLeft = Boolean(prompt && model) && prompt.left < model.left && prompt.right <= model.left + 2;
    const controlsRight = Math.max(model?.right ?? 0, doc?.right ?? 0, sendMode?.right ?? 0, thinking?.right ?? 0, image?.right ?? 0, sendCell?.right ?? 0, send?.right ?? 0);
    const composerNoOverflow = controlsRight <= window.innerWidth + 1;
    const sendInView = Boolean(send) && send.right <= window.innerWidth + 1 && send.width > 0;
    const composer = {
      colAlign, rowsOk, promptLeft, composerNoOverflow, sendInView,
      promptWidth: prompt ? Math.round(prompt.width) : null,
      promptBox: prompt ? { left: Math.round(prompt.left), right: Math.round(prompt.right), width: Math.round(prompt.width) } : null,
      modelBox: model ? { top: Math.round(model.top), left: Math.round(model.left), width: Math.round(model.width) } : null,
      thinkingBox: thinking ? { top: Math.round(thinking.top), left: Math.round(thinking.left), width: Math.round(thinking.width) } : null,
      docBox: doc ? { top: Math.round(doc.top), left: Math.round(doc.left), width: Math.round(doc.width) } : null,
      imageBox: image ? { top: Math.round(image.top), left: Math.round(image.left), width: Math.round(image.width) } : null,
      sendModeBox: sendMode ? { top: Math.round(sendMode.top), left: Math.round(sendMode.left), width: Math.round(sendMode.width) } : null,
      sendCellBox: sendCell ? { top: Math.round(sendCell.top), left: Math.round(sendCell.left), width: Math.round(sendCell.width) } : null,
      sendRight: send ? Math.round(send.right) : null,
      controlsRight: Math.round(controlsRight),
    };
    // §1.2c drawer 状态：组头蓝转圈/绿点未读；会话行无前置状态符号、不缩进（标题紧贴行内 padding）
    const now = Date.now();
    stateMod.state.sessions = [
      { id: "u3-st-busy", cwd: "/w/st", name: "忙碌行", preview: "x", updatedAt: new Date(now).toISOString(), live: true, status: "running", lastStatus: "running", isStreaming: true, liveness: "active" },
      { id: "u3-st-idle", cwd: "/w/st", name: "空闲行", preview: "y", updatedAt: new Date(now - 60000).toISOString(), live: false, lastStatus: "done" },
    ];
    stateMod.state.readAt = {};
    stateMod.state.sessionId = "u3-measure";
    drawerMod.renderDrawer();
    await raf();
    const items2 = [...document.querySelectorAll("#session-list .session-item")];
    const itemLefts = items2.map((el) => Math.round(el.getBoundingClientRect().left * 10) / 10);
    const nameLefts = items2.map((el) => Math.round(el.querySelector(".name").getBoundingClientRect().left * 10) / 10);
    const markCounts = items2.map((el) => el.querySelectorAll(".session-mark").length);
    const groupDot = document.querySelector("#session-list .group-toggle .group-live");
    const groupDotClass = groupDot?.className ?? "";
    const groupDotStyle = groupDot ? getComputedStyle(groupDot, "::before") : null;
    const groupDotInfo = groupDotStyle ? { animation: groupDotStyle.animationName, borderTop: groupDotStyle.borderTopColor, width: groupDotStyle.width } : null;
    stateMod.state.sessions = [
      { id: "u3-st-idle", cwd: "/w/st", name: "空闲行", preview: "y", updatedAt: new Date(now).toISOString(), live: false, lastStatus: "done" },
    ];
    stateMod.state.readAt = {};
    drawerMod.renderDrawer();
    await raf();
    const unreadDot = document.querySelector("#session-list .group-toggle .group-live");
    const unreadClass = unreadDot?.className ?? "";
    const unreadStyle = unreadDot ? getComputedStyle(unreadDot, "::before") : null;
    const unreadInfo = unreadStyle ? { background: unreadStyle.backgroundColor, animation: unreadStyle.animationName } : null;
    // U1 固定标记（web-pin-menu-r1）：固定工作区 + 固定会话 ⇒ 组头 13px / 行 12px 图钉（primary 色，
    // title/aria-label=已固定）；未固定的组/行不挂；长标题仍 ellipsis（不挤压、不横溢）。
    const prevPinnedSessions = stateMod.state.pinnedSessions;
    const prevPinnedWorkspaces = stateMod.state.pinnedWorkspaces;
    const prevCollapsedGroups = stateMod.state.collapsedGroups;
    const longTitle = "一个非常非常非常长的会话标题用来确认图钉不会把标题挤出省略号也不会撑破抽屉宽度";
    stateMod.state.sessions = [
      { id: "u3-pin-a", cwd: "/w/pin", name: longTitle, preview: "x", updatedAt: new Date(now).toISOString(), live: false, lastStatus: "done" },
      { id: "u3-pin-b", cwd: "/w/pin", name: "普通行", preview: "y", updatedAt: new Date(now - 1000).toISOString(), live: false, lastStatus: "done" },
      { id: "u3-pin-c", cwd: "/w/plain", name: "未固定工作区行", preview: "z", updatedAt: new Date(now - 2000).toISOString(), live: false, lastStatus: "done" },
    ];
    stateMod.state.pinnedSessions = ["u3-pin-a"];
    stateMod.state.pinnedWorkspaces = ["/w/pin"];
    stateMod.state.collapsedGroups = [];
    drawerMod.renderDrawer();
    await raf();
    const accentProbe = document.createElement("span");
    accentProbe.style.cssText = "position:absolute;visibility:hidden;color:var(--accent)";
    document.body.append(accentProbe);
    const accentColor = getComputedStyle(accentProbe).color;
    accentProbe.remove();
    const groupHeads = [...document.querySelectorAll("#session-list .group-title")];
    const pinnedHeads = groupHeads.filter((h) => h.querySelector(".pin-mark"));
    const groupPinEl = pinnedHeads[0]?.querySelector(".pin-mark") ?? null;
    const groupPinSvg = groupPinEl?.querySelector("svg") ?? null;
    const groupPinRect = groupPinSvg ? groupPinSvg.getBoundingClientRect() : null;
    const rowEls = [...document.querySelectorAll("#session-list .session-item")];
    const pinRows = rowEls.map((it) => {
      const pin = it.querySelector(".pin-mark");
      const svg = pin?.querySelector("svg") ?? null;
      const r = svg ? svg.getBoundingClientRect() : null;
      const name = it.querySelector(".name");
      const style = name ? getComputedStyle(name) : null;
      return {
        id: it.dataset.id,
        hasPin: Boolean(pin),
        title: pin?.getAttribute("title") ?? "",
        ariaLabel: pin?.getAttribute("aria-label") ?? "",
        color: pin ? getComputedStyle(pin).color : "",
        width: r ? Math.round(r.width * 10) / 10 : null,
        nameEllipsis: Boolean(name) && name.scrollWidth > name.clientWidth &&
          style?.textOverflow === "ellipsis" && style?.overflow === "hidden",
        overflow: it.getBoundingClientRect().right <= (drawer?.getBoundingClientRect().right ?? window.innerWidth) + 1,
      };
    });
    const pins = {
      accentColor,
      groupHeads: groupHeads.length,
      groupPinCount: pinnedHeads.length,
      groupPin: groupPinEl
        ? {
            title: groupPinEl.getAttribute("title"),
            ariaLabel: groupPinEl.getAttribute("aria-label"),
            color: getComputedStyle(groupPinEl).color,
            width: groupPinRect ? Math.round(groupPinRect.width * 10) / 10 : null,
          }
        : null,
      rows: pinRows,
    };
    stateMod.state.pinnedSessions = prevPinnedSessions;
    stateMod.state.pinnedWorkspaces = prevPinnedWorkspaces;
    stateMod.state.collapsedGroups = prevCollapsedGroups;
    // collapse rail
    document.body.classList.add("sidebar-collapsed");
    await raf();
    const collapsedDisplay = {
      global: getComputedStyle(document.getElementById("global-settings")).display,
      live: getComputedStyle(document.getElementById("live-slot")).display,
      head: getComputedStyle(document.querySelector(".drawer-head")).display,
      rail: getComputedStyle(document.querySelector(".rail")).display,
    };
    document.body.classList.remove("sidebar-collapsed");
    stateMod.state.sessions = prevSessions;
    stateMod.state.readAt = prevReadAt;
    stateMod.state.sessionId = prevSession;
    drawerMod.renderDrawer();
    if (drawer) drawer.hidden = wasHidden;
    document.getElementById("live-slot").hidden = true;
    return {
      __u3: "layout",
      width: window.innerWidth,
      toggleIn: toggleInGlobal, settingsIn: settingsInHead, sameRow: sameRow([toggle, sort, refresh]), orderOk,
      settingsSameRow, settingsInGlobal: Boolean(globalBox && settingsEl && globalBox.contains(settingsEl)),
      toggleWidth: widths.toggle, sortWidth: widths.sort, refreshWidth: widths.refresh, settingsWidth: widths.settings, liveWidth: widths.live,
      liveSameRow, liveInToolbar, liveNoWrap, searchFlex, toolbarNoOverflow,
      settingsOpen, settingsClosed, liveMenuOpen, liveMenuClosed, liveMenuAnchor,
      toggleBox: toggle ? { top: Math.round(toggle.top), left: Math.round(toggle.left) } : null,
      settingsBox: settings ? { top: Math.round(settings.top), left: Math.round(settings.left) } : null,
      liveBox: live ? { top: Math.round(live.top), bottom: Math.round(live.bottom), left: Math.round(live.left), height: Math.round(live.height), width: Math.round(live.width) } : null,
      searchBox: searchBox ? { top: Math.round(searchBox.top), left: Math.round(searchBox.left), right: Math.round(searchBox.right), width: Math.round(searchBox.width) } : null,
      sortTop: sortRow ? Math.round(sortRow.top) : null,
      before, opened, openedBelow, afterSecondClick, closed,
      composer,
      status: { itemLefts, nameLefts, markCounts, groupDotClass, groupDotInfo, unreadClass, unreadInfo },
      pins,
      collapsedDisplay,
      errs: (window.__errs || []).length,
    };
  } catch (e) { return { __u3: "layout", thrown: String((e && e.stack) || e) }; }
})()`;

// ------------------------------------------------- 场景 U6（dispatch-r12）：回滚后旧分支不得从回放里复活
// 用户 21:4x：median 会话做过 /tree 式回滚编辑后，被回退掉的旧内容依然显示在底部。
// 机制：live 进程环形缓冲（ringMax 2000）里仍留着换叶前旧分支的事件；页面刷新/重连（since=0）整段回放，
// 旧分支消息不在活动路径历史里 ⇒ 去重命不中 ⇒ 被当新消息追加到底部。真因在服务端（ring 不随换叶失效），
// 客户端按「回放水位」兜底：早于水位（历史 ts 最大值）的未匹配回放帧丢弃；水位之后的在飞消息照常落地。
const SCENARIO_U6_REWIND_REPLAY = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    const mb = await import(modUrl("model-blocks.js"));
    const mv = await import(modUrl("model-view.js"));
    const messages = await import(modUrl("messages.js"));
    const net = await import(modUrl("net.js"));
    const { state } = await import(modUrl("state.js"));
    const sessions = await import(modUrl("sessions.js"));
    const app = await import(modUrl("app.js"));
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    sessions.applyProcessFolded(false);
    // 活动路径（回滚后的新分支）：分支点 10:36 → 13:35:38 的编辑消息 → 13:41:23 的新回答
    const active = [
      { role: "user", entryId: "u6-u1", text: "第一问", ts: "2026-12-16T10:36:00.000Z" },
      { role: "assistant", entryId: "u6-a1", turnIndex: 1, messageIndex: 1, model: "u6-model", ts: "2026-12-16T10:36:05.000Z",
        blocks: [{ type: "text", index: 0, turnIndex: 1, messageIndex: 1, text: "第一答" }] },
      { role: "user", entryId: "u6-u2", text: "现在可以了", ts: "2026-12-16T13:35:38.000Z" },
      { role: "assistant", entryId: "u6-a2", turnIndex: 2, messageIndex: 2, model: "u6-model", ts: "2026-12-16T13:41:23.000Z",
        blocks: [{ type: "text", index: 0, turnIndex: 2, messageIndex: 2, text: "新分支回答" }] },
    ];
    state.sessionId = "u6-s";
    state.historyRaw = active;
    state.items.length = 0;
    for (const it of mb.historyToItems(active)) state.items.push(it);
    messages.renderMessages({ keepScroll: false });
    // openSession 会做的那一步：回放水位 = 活动路径历史 ts 最大值
    state.replayFloorMs = mv.historyTsFloor(active);
    const snapshot = () => ({
      texts: state.items.map((it) => String(it.text ?? "")),
      users: state.items.filter((it) => it.role === "user").length,
      assistants: state.items.filter((it) => it.role === "assistant").length,
      domUsers: [...document.querySelectorAll("#messages .msg.user .bubble")].map((el) => el.textContent),
      domAll: document.getElementById("messages").textContent,
    });
    const before = snapshot();
    // 首连回放（since=0）：旧分支（12:35–13:35，被 /tree 回滚掉）事件在前，新分支在飞消息（13:42，水位之后）在后
    net.consumeReplayFrames([
      { type: "user_message", text: "尝试走bettbox的控制端口", ts: "2026-12-16T12:35:19.000Z" },
      { type: "assistant_start", turnIndex: 9, messageIndex: 9, ts: "2026-12-16T12:36:00.000Z" },
      { type: "text_delta", turnIndex: 9, messageIndex: 9, blockIndex: 0, delta: "旧分支回答" },
      { type: "text_end", turnIndex: 9, messageIndex: 9, blockIndex: 0, text: "旧分支回答", ts: "2026-12-16T12:36:30.000Z" },
      { type: "assistant_message", turnIndex: 9, messageIndex: 9, blockIndex: null, text: "旧分支回答", ts: "2026-12-16T12:36:30.000Z" },
      { type: "user_message", text: "旧分支再问一句", ts: "2026-12-16T13:09:29.000Z" },
      { type: "assistant_start", turnIndex: 10, messageIndex: 10, ts: "2026-12-16T13:35:26.000Z" },
      { type: "text_delta", turnIndex: 10, messageIndex: 10, blockIndex: 0, delta: "旧分支最后一条" },
      { type: "assistant_message", turnIndex: 10, messageIndex: 10, blockIndex: null, text: "旧分支最后一条", ts: "2026-12-16T13:35:26.000Z" },
      // 水位之后：回滚编辑后新发出的这一轮还在飞（未落盘）⇒ 必须照常回放（防「一律丢弃」假绿）
      { type: "assistant_start", turnIndex: 3, messageIndex: 3, ts: "2026-12-16T13:42:00.000Z" },
      { type: "text_delta", turnIndex: 3, messageIndex: 3, blockIndex: 0, delta: "正在生成的新回答" },
    ]);
    await wait(140);
    const after = snapshot();
    // 双源验证：只清 state.replayFloorMs（模拟「只有历史 ts 一路水位」）再回放 ⇒ 旧分支仍应被挡掉
    const resetActive = () => {
      state.items.length = 0;
      for (const it of mb.historyToItems(active)) state.items.push(it);
      messages.renderMessages({ keepScroll: false });
    };
    resetActive();
    const savedFloor = state.replayFloorMs;
    state.replayFloorMs = 0;
    net.consumeReplayFrames([
      { type: "user_message", text: "尝试走bettbox的控制端口", ts: "2026-12-16T12:35:19.000Z" },
      { type: "assistant_start", turnIndex: 9, messageIndex: 9, ts: "2026-12-16T12:36:00.000Z" },
      { type: "text_delta", turnIndex: 9, messageIndex: 9, blockIndex: 0, delta: "旧分支回答" },
      { type: "assistant_message", turnIndex: 9, messageIndex: 9, blockIndex: null, text: "旧分支回答", ts: "2026-12-16T12:36:30.000Z" },
    ]);
    await wait(140);
    const noFilter = snapshot();
    state.replayFloorMs = savedFloor;
    state.items.length = 0;
    state.historyRaw = [];
    state.replayFloorMs = 0;
    return { __u6: "rewind", before, after, noFilter };
  } catch (e) { return { __u6: "rewind", thrown: String((e && e.stack) || e) }; }
})()`;

// ------------------------------------------------- 场景 R13（dispatch-r13 W-BUG）：U1 过程汇报后的新组 / U3 早期组 open 稳定 / U4 工作区组头实时
// 真事件序走生产 `app.js#handleEvent`：同一 assistant message 的 [thinking, text(汇报), tool_start] + 下一条 message
// 继续工作 + 第二批（新轮）继续工作；随后复位抽屉验证本地 status/settled、live_sessions 快照与初载 liveSessions。
const SCENARIO_R13 = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    const app = await import(modUrl("app.js"));
    const messages = await import(modUrl("messages.js"));
    const fold = await import(modUrl("fold-memory.js"));
    const drawer = await import(modUrl("drawer.js"));
    const { state } = await import(modUrl("state.js"));
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const saved = { sessionId: state.sessionId, sessions: state.sessions, workspaces: state.workspaces, liveSessions: state.liveSessions, readAt: state.readAt, streaming: state.streaming, processFolded: state.processFolded, items: state.items };
    const reset = (userKey) => {
      fold.clearFoldMemory();
      state.sessionId = "r13-render-session";
      state.processFolded = {};
      state.streaming = false;
      state.byKey.clear();
      state.cardByCallId.clear();
      state.items = [{ role: "user", key: userKey, text: "提问", ts: Date.now(), el: null, refs: null, live: true }];
      messages.renderMessages({ keepScroll: true });
      window.__r13Els = {};
    };
    const snap = () => {
      const groups = [...document.querySelectorAll("#messages .process-group")];
      const els = window.__r13Els || (window.__r13Els = {});
      const ordered = [...document.querySelectorAll("#messages .process-group, #messages .msg.assistant .bubble")];
      const bubbles = [...document.querySelectorAll("#messages .msg.assistant .bubble")].filter((b) => !b.hidden && String(b.textContent || "").trim());
      const groupInfo = groups.map((g) => {
        const key = g.dataset.key || "";
        const sameEl = els[key] ? els[key] === g : true;
        els[key] = g;
        return { key, open: g.open, touched: g.dataset.touched || "", sameEl, blocks: g.querySelectorAll(".thinking-block,.tool-card").length, tools: g.querySelectorAll(".tool-card").length, thinking: g.querySelectorAll(".thinking-block").length, order: ordered.indexOf(g) };
      });
      const bubbleInfo = bubbles.map((b) => ({ text: String(b.textContent || "").trim(), order: ordered.indexOf(b) }));
      return { groups: groupInfo, bubbles: bubbleInfo };
    };
    const evs = [
      ["assistant_start", { type: "assistant_start", turnIndex: 1, messageIndex: 1 }],
      ["thinking_delta", { type: "thinking_delta", turnIndex: 1, messageIndex: 1, blockIndex: 0, delta: "先看看" }],
      ["text_delta", { type: "text_delta", turnIndex: 1, messageIndex: 1, blockIndex: 1, delta: "过程汇报" }],
      ["tool_start", { type: "tool_start", turnIndex: 1, messageIndex: 1, id: "r13-t1", name: "bash", args: { cmd: "ls" }, blockIndex: 2 }],
      ["assistant_message", { type: "assistant_message", turnIndex: 1, messageIndex: 1, blockIndex: null, thinking: "先看看", text: "过程汇报" }],
      ["tool_end", { type: "tool_end", turnIndex: 1, messageIndex: 1, id: "r13-t1", name: "bash", preview: "ok", durationMs: 5 }],
      ["assistant_start", { type: "assistant_start", turnIndex: 1, messageIndex: 2 }],
      ["thinking_delta", { type: "thinking_delta", turnIndex: 1, messageIndex: 2, blockIndex: 0, delta: "继续修" }],
      ["tool_start", { type: "tool_start", turnIndex: 1, messageIndex: 2, id: "r13-t2", name: "bash", args: { cmd: "pwd" }, blockIndex: 1 }],
      ["assistant_message", { type: "assistant_message", turnIndex: 1, messageIndex: 2, blockIndex: null, thinking: "继续修" }],
      ["tool_end", { type: "tool_end", turnIndex: 1, messageIndex: 2, id: "r13-t2", name: "bash", preview: "ok2", durationMs: 6 }],
      ["settled", { type: "settled", status: "idle", aborted: false }],
      ["user_message", { type: "user_message", text: "第二轮", ts: new Date().toISOString() }],
      ["status", { type: "status", status: "running", isStreaming: true }],
      ["assistant_start", { type: "assistant_start", turnIndex: 2, messageIndex: 1 }],
      ["thinking_delta", { type: "thinking_delta", turnIndex: 2, messageIndex: 1, blockIndex: 0, delta: "第三段" }],
      ["tool_start", { type: "tool_start", turnIndex: 2, messageIndex: 1, id: "r13-t3", name: "bash", args: { cmd: "id" }, blockIndex: 1 }],
      ["assistant_message", { type: "assistant_message", turnIndex: 2, messageIndex: 1, blockIndex: null, thinking: "第三段" }],
      ["settled", { type: "settled", status: "idle", aborted: false }],
    ];
    reset("u-r13-turn1");
    const frames = [];
    for (const pair of evs) {
      app.handleEvent(pair[1]);
      await wait(120);
      frames.push(Object.assign({ name: pair[0] }, snap()));
    }
    // ---- U3：同 tick 程序化连翻两次（排队的两个 toggle 回声）不得被误记成用户意图；随后真点击仍生效 ----
    const flipGroup = document.querySelector("#messages .process-group");
    let doubleFlip = null;
    let userClick = null;
    {
      // 探针：模拟 setDetailsOpen 同 tick 连翻两次后浏览器排队的两个 toggle 回声（不依赖浏览器是否合并事件）
      const probe = document.createElement("details");
      probe.className = "process-group";
      probe.dataset.key = "grp:probe:0";
      probe.dataset.auto = "0";
      probe.dataset.autoPending = "2";
      document.getElementById("messages").append(probe);
      probe.dispatchEvent(new Event("toggle"));
      probe.dispatchEvent(new Event("toggle"));
      doubleFlip = { key: "grp:probe:0", open: probe.open, touched: probe.dataset.touched || "", remembered: fold.recallFold("grp:probe:0") };
      probe.remove();
    }
    if (flipGroup) {
      const fkey = flipGroup.dataset.key || "";
      const summary = flipGroup.querySelector("summary");
      if (summary) summary.click();
      await wait(120);
      userClick = { key: fkey, open: flipGroup.open, touched: flipGroup.dataset.touched || "", remembered: fold.recallFold(fkey) };
    }
    // ---- U4：工作区组头实时状态 ----
    const iso = new Date().toISOString();
    state.sessionId = "r13-u4";
    state.streaming = false;
    state.readAt = {};
    state.liveSessions = [];
    state.sessions = [
      { id: "r13-u4", cwd: "/w/r13a", name: "当前", preview: "p", updatedAt: iso, live: false, status: null, lastStatus: "done" },
      { id: "r13-u4-c", cwd: "/w/r13c", name: "同组", preview: "q", updatedAt: iso, live: false, status: null, lastStatus: "done" },
      { id: "r13-u4-d", cwd: "/w/r13d", name: "快照组", preview: "r", updatedAt: iso, live: false, status: null, lastStatus: "done" },
    ];
    state.workspaces = [
      { path: "/w/r13a", name: "r13a", sessions: 2, live: 0, lastUsedAt: iso, inactive: false },
      { path: "/w/r13c", name: "r13c", sessions: 1, live: 0, lastUsedAt: iso, inactive: false },
      { path: "/w/r13d", name: "r13d", sessions: 1, live: 0, lastUsedAt: iso, inactive: false },
    ];
    drawer.renderDrawer();
    const cls = (cwd) => {
      const dot = document.querySelector('#session-list .group-toggle[data-cwd="' + cwd + '"] .group-live');
      return dot ? dot.className : "";
    };
    const u4 = { initial: cls("/w/r13a") };
    app.handleEvent({ type: "status", status: "running", isStreaming: true });
    await wait(30);
    u4.afterStatus = cls("/w/r13a");
    app.handleEvent({ type: "status", status: "running", isStreaming: true });
    await wait(30);
    u4.afterStatus2 = cls("/w/r13a");
    app.handleEvent({ type: "status", status: "idle", isStreaming: false });
    await wait(30);
    u4.afterIdle = cls("/w/r13a");
    app.handleEvent({ type: "status", status: "idle", isStreaming: true, replay: true });
    await wait(30);
    u4.afterReplayStreaming = cls("/w/r13a");
    app.handleEvent({ type: "settled", status: "idle", aborted: false });
    await wait(30);
    u4.afterSettled = cls("/w/r13a");
    app.handleEvent({ type: "live_sessions", sessions: [{ id: "r13-u4-c", cwd: "/w/r13c", live: true, status: "running", lastStatus: "running", isStreaming: true, liveness: "active" }] });
    await wait(30);
    u4.afterLiveSnapshot = cls("/w/r13c");
    app.handleEvent({ type: "live_sessions", sessions: [] });
    await wait(30);
    u4.afterLiveClear = cls("/w/r13c");
    state.liveSessions = [{ id: "r13-u4-d", cwd: "/w/r13d", live: true, status: "running", lastStatus: "running", isStreaming: true, liveness: "active" }];
    drawer.renderDrawer();
    u4.initialSnapshotOnly = cls("/w/r13d");
    state.sessionId = saved.sessionId; state.sessions = saved.sessions; state.workspaces = saved.workspaces;
    state.liveSessions = saved.liveSessions; state.readAt = saved.readAt; state.streaming = saved.streaming;
    state.processFolded = saved.processFolded; state.items = saved.items;
    drawer.renderDrawer();
    return { __r13: true, frames, doubleFlip, userClick, u4 };
  } catch (e) { return { __r13: true, thrown: String((e && e.stack) || e) }; }
})()`;

const R13_STEPS = [SCENARIO_R13];

// ------------------------------------------------- 场景 R13-GLOBAL（dispatch-r13 W-LIVE）：全局事件流 `GET /v1/events`
// 判据：启动即保持全局流（无当前会话也有）/ URL 契约 global-events 无 since / 快照与 delta 实时驱动组头蓝转圈 /
// 断线重连后服务端重发 live_sessions 快照收敛。
const SCENARIO_R13_GLOBAL = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    const net = await import(modUrl("net.js"));
    const drawer = await import(modUrl("drawer.js"));
    const { state } = await import(modUrl("state.js"));
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    // ① 启动即保持全局流（无当前会话 / 未 openSession 也已连上真实 /v1/events）
    const boot = { hasCtrl: Boolean(state.globalStream), up: false };
    for (let i = 0; i < 40 && !state.globalStreamUp; i += 1) await wait(50);
    boot.up = state.globalStreamUp === true;
    const saved = { sessionId: state.sessionId, sessions: state.sessions, workspaces: state.workspaces, liveSessions: state.liveSessions, readAt: state.readAt, streaming: state.streaming, session: state.session };
    // 挡掉 10s 兑底轮询的 /v1/sessions?live=1，避免真 hub 空快照盖掉本场景喂的假全局帧
    const realFetch = window.fetch.bind(window);
    window.__r13gBlockPoll = true;
    window.fetch = (url, opts) => {
      if (window.__r13gBlockPoll && String(url).includes("live=1")) return new Promise(() => {});
      return realFetch(url, opts);
    };
    const RealES = window.EventSource;
    class FakeES {
      constructor(url) { this.url = url; this.closed = false; this.onopen = null; this.onerror = null; this.onmessage = null; FakeES.instances.push(this); }
      close() { this.closed = true; }
      open() { this.onopen?.({}); }
      fail() { this.onerror?.({ type: "error" }); }
      push(payload) { this.onmessage?.({ data: JSON.stringify(payload), lastEventId: "" }); }
    }
    FakeES.instances = [];
    window.EventSource = FakeES;
    net.stopGlobalStream();
    const iso = new Date().toISOString();
    state.sessionId = null; // 无当前会话
    state.streaming = false;
    state.readAt = {};
    state.liveSessions = [];
    state.sessions = [
      { id: "r13g-a", cwd: "/w/r13g-a", name: "a", preview: "p", updatedAt: iso, live: false, status: null, lastStatus: "done" },
      { id: "r13g-b", cwd: "/w/r13g-b", name: "b", preview: "q", updatedAt: iso, live: false, status: null, lastStatus: "done" },
    ];
    state.workspaces = [
      { path: "/w/r13g-a", name: "a", sessions: 1, live: 0, lastUsedAt: iso, inactive: false },
      { path: "/w/r13g-b", name: "b", sessions: 1, live: 0, lastUsedAt: iso, inactive: false },
    ];
    drawer.renderDrawer();
    const cls = (cwd) => {
      const dot = document.querySelector('#session-list .group-toggle[data-cwd="' + cwd + '"] .group-live');
      return dot ? dot.className : "";
    };
    const out = { boot, url: "", noCurrentSessionCtrl: false, downUp: false, reconnected: false, inactiveConsumed: false };
    net.connectGlobalStream();
    const g0 = FakeES.instances[0];
    out.url = g0?.url ?? "";
    out.noCurrentSessionCtrl = Boolean(state.globalStream) && state.sessionId === null;
    g0.open();
    g0.push({ type: "live", epoch: null, ts: Date.now() });
    g0.push({ type: "live_sessions", sessions: [{ id: "r13g-a", cwd: "/w/r13g-a", live: true, status: "running", lastStatus: "running", isStreaming: true, liveness: "active", inactive: false, updatedAt: iso }] });
    await wait(60);
    out.afterSnapshot = cls("/w/r13g-a");
    g0.push({ type: "session_live", id: "r13g-b", cwd: "/w/r13g-b", live: true, status: "thinking", lastStatus: "running", isStreaming: true, isCompacting: false, liveness: "active", inactive: false, updatedAt: iso });
    await wait(60);
    out.afterDelta = cls("/w/r13g-b");
    // 断线重连：fail → 退避后新连接；服务端重发 live_sessions 快照（只含 r13g-b 且 inactive:true）⇒ 收敛
    g0.fail();
    const downUp = state.globalStreamUp === false;
    for (let i = 0; i < 80 && FakeES.instances.length < 2; i += 1) await wait(50);
    const g1 = FakeES.instances[1];
    out.reconnected = Boolean(g1) && g1 !== g0;
    out.downUp = downUp && out.reconnected;
    g1?.open();
    g1?.push({ type: "live", epoch: null, ts: Date.now() });
    g1?.push({ type: "live_sessions", sessions: [{ id: "r13g-b", cwd: "/w/r13g-b", live: true, status: "idle", lastStatus: "done", isStreaming: false, isCompacting: false, liveness: "inactive", inactive: true, updatedAt: iso }] });
    await wait(60);
    out.afterReconnect = { a: cls("/w/r13g-a"), b: cls("/w/r13g-b"), up: state.globalStreamUp };
    out.inactiveConsumed = state.sessions.find((x) => x.id === "r13g-b")?.inactive === true;
    net.stopGlobalStream();
    window.EventSource = RealES;
    window.__r13gBlockPoll = false;
    window.fetch = realFetch;
    Object.assign(state, saved);
    drawer.renderDrawer();
    net.connectGlobalStream();
    return { __r13g: true, ...out };
  } catch (e) { return { __r13g: true, thrown: String((e && e.stack) || e) }; }
})()`;

const GLOBAL_STEPS = [SCENARIO_R13_GLOBAL];

// ------------------------------------------------- i18n locale 场景（dispatch-r15 W-I18N）
// 系统 en-US + 默认 follow ⇒ 首屏英文；走真实 UI 路径（设置 → 点语言 chip zh-CN）⇒ 立即变中文且不 reload。
const LOCALE_EN_PREFS = ['user_pref("intl.accept_languages", "en-US");', 'user_pref("intl.locale.requested", "en-US");'];
const SCENARIO_LOCALE = `(async () => {
  try {
    const read = () => ({
      lang: document.documentElement.lang,
      manifest: document.querySelector('link[rel="manifest"]')?.getAttribute("href") ?? "",
      settingsTitle: document.getElementById("settings-title")?.textContent ?? "",
      sendLabel: document.getElementById("btn-send")?.textContent ?? "",
      promptPlaceholder: document.getElementById("prompt")?.getAttribute("placeholder") ?? "",
      settingsBtn: document.getElementById("btn-settings")?.textContent ?? "",
      liveMenuTitle: document.querySelector(".live-menu-head span")?.textContent ?? "",
    });
    const chipList = () => [...document.querySelectorAll("#locale-chips input[type=radio]")].map((i) => {
      const label = document.querySelector('#locale-chips label[data-value="' + i.value + '"]');
      return { value: i.value, label: label?.textContent ?? "", active: i.checked === true };
    });
    const before = read();
    window.__localeNoReload = "alive";
    // 真实入口：打开设置弹层（renderSettings 建 radio chip）→ 点 zh-CN radio
    document.getElementById("btn-settings").click();
    const chips = chipList();
    document.querySelector('#locale-chips input[type=radio][value="zh-CN"]')?.click();
    await new Promise((r) => setTimeout(r, 80));
    const after = read();
    const afterChips = chipList();
    const stored = localStorage.getItem("pihub.locale");
    const survived = window.__localeNoReload === "alive";
    document.getElementById("settings-close")?.click();
    return { __locale: true, before, after, chips, afterChips, stored, survived };
  } catch (e) {
    return { __locale: true, thrown: String((e && e.stack) || e) };
  }
})()`;

/** 场景 LOCALE 的判据（默认 run 与 `--selftest` 的空英文值坏样本共用）。 */
function localeRenderChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const step = (obs.steps ?? []).find((s) => s && s.__locale) ?? null;
  const b = step?.before ?? {};
  const a = step?.after ?? {};
  const err = (v) => (v?.__error || v?.thrown ? `页面求值异常：${v.__error || v.thrown}` : "");
  const enMarkers = [b.settingsTitle, b.sendLabel, b.promptPlaceholder, b.settingsBtn, b.liveMenuTitle]
    .filter((v) => typeof v === "string" && /[A-Za-z]{3,}/.test(v)).length;
  add(
    "场景 LOCALE：系统 en-US + 默认 follow ⇒ 首屏英文（≥3 个英文文案锚点）",
    enMarkers >= 3 && /Settings/.test(b.settingsTitle ?? "") && /Send/.test(b.sendLabel ?? "") && /Settings/.test(b.settingsBtn ?? ""),
    err(step) || `markers=${enMarkers} title=「${b.settingsTitle}」 send=「${b.sendLabel}」 btn=「${b.settingsBtn}」`,
  );
  add(
    "场景 LOCALE：en 档 <html lang>=en 且 manifest 指向 /manifest.en.webmanifest",
    b.lang === "en" && b.manifest === "/manifest.en.webmanifest",
    err(step) || `lang=${b.lang} manifest=${b.manifest}`,
  );
  add(
    "场景 LOCALE：设置面语言 chip 三档（follow/zh-CN/en）且当前档 follow active",
    Array.isArray(step?.chips) && step.chips.length === 3 && step.chips.map((c) => c.value).join(",") === "follow,zh-CN,en" && step.chips[0].active === true,
    err(step) || JSON.stringify(step?.chips),
  );
  add(
    "场景 LOCALE：点 zh-CN chip 立即变中文（设置/输入栏/抽屉/静态面）且不 reload",
    step?.survived === true && /设置/.test(a.settingsTitle ?? "") && /发送/.test(a.sendLabel ?? "") && /发消息/.test(a.promptPlaceholder ?? "")
      && /设置/.test(a.settingsBtn ?? "") && /活跃会话/.test(a.liveMenuTitle ?? "")
      && a.lang === "zh-CN" && a.manifest === "/manifest.webmanifest" && step?.stored === "zh-CN",
    err(step) || `survived=${step?.survived} title=「${a.settingsTitle}」 send=「${a.sendLabel}」 prompt=「${a.promptPlaceholder}」 btn=「${a.settingsBtn}」 live=「${a.liveMenuTitle}」 lang=${a.lang} stored=${step?.stored}`,
  );
  add(
    "场景 LOCALE：切换后设置面 chip 重画（zh-CN active、标签已本地化）",
    Array.isArray(step?.afterChips) && step.afterChips.length === 3 && step.afterChips[1].active === true && /简体中文/.test(step.afterChips[1].label ?? "") && /跟随系统/.test(step.afterChips[0].label ?? ""),
    err(step) || JSON.stringify(step?.afterChips),
  );
  return results;
}


// ------------------------------------------------- 场景 WG（workspace-groups-r1 / web-group-ux-r1，X19：分组切换条 + 真 DOM 过滤）
const SCENARIO_WG_DRAWER = `(async () => {
  ${MODULE_URL_HELPER}
  const drawer = await import(modUrl("drawer.js"));
  const sessions = await import(modUrl("sessions.js"));
  const { state } = await import(modUrl("state.js"));
  state.workspaces = [
    { path: "/wg/a", name: "a", sessions: 1, live: 0, lastUsedAt: null, inactive: false },
    { path: "/wg/b", name: "b", sessions: 1, live: 0, lastUsedAt: null, inactive: false },
    { path: "/wg/c", name: "c", sessions: 1, live: 0, lastUsedAt: null, inactive: false },
  ];
  state.sessions = [
    { id: "wg-s1", cwd: "/wg/a", name: "a 会话", preview: "aa", updatedAt: new Date(Date.now() - 0).toISOString() },
    { id: "wg-s2", cwd: "/wg/b", name: "b 会话", preview: "bb", updatedAt: new Date(Date.now() - 60000).toISOString() },
    { id: "wg-s3", cwd: "/wg/c", name: "c 会话", preview: "cc", updatedAt: new Date(Date.now() - 120000).toISOString() },
  ];
  state.sessionId = "wg-s1";
  state.search = "";
  state.pinnedWorkspaces = [];
  state.collapsedGroups = [];
  state.expandedGroups = new Map();
  state.streaming = false;
  state.readAt = { "wg-s1": 9e15, "wg-s3": 9e15 };
  sessions.saveWorkspaceGroups([{ id: "g1", name: "工作", paths: ["/wg/a", "/wg/b"] }]);
  state.activeWorkspaceGroupTab = "__all__";
  drawer.renderDrawer();
  const tabTexts = [...document.querySelectorAll("#workspace-group-tabs .group-tab")].map((b) => b.textContent);
  const allCwds = [...document.querySelectorAll("#session-list .group-toggle")].map((b) => b.dataset.cwd).sort();
  const hasUngroupedTab = Boolean(document.querySelector('[data-group-tab="__ungrouped__"]'));
  const hasCreateBtn = Boolean(document.querySelector("#workspace-group-tabs .group-tab-create"));
  const dotOnGroup = Boolean(document.querySelector('[data-group-tab="g1"] .group-tab-dot'));
  const dotClassUnread = document.querySelector('[data-group-tab="g1"] .group-tab-dot')?.className ?? "";
  const dotOnDefault = Boolean(document.querySelector('[data-group-tab="__all__"] .group-tab-dot'));
  // 活跃蓝点：wg-s1 在 g1 且 live running ⇒ g1 chip 蓝点；默认不显示（该工作区已归属 g1）
  state.sessions[0].live = true;
  state.sessions[0].status = "running";
  state.readAt = { "wg-s1": 9e15, "wg-s2": 9e15, "wg-s3": 9e15 };
  drawer.renderDrawer();
  const dotClassActive = document.querySelector('[data-group-tab="g1"] .group-tab-dot')?.className ?? "";
  const dotDefaultWhenGrouped = Boolean(document.querySelector('[data-group-tab="__all__"] .group-tab-dot'));
  document.querySelector('[data-group-tab="__all__"]').click();

  state.sessions[0].live = false;
  state.sessions[0].status = "idle";
  state.readAt = { "wg-s1": 9e15, "wg-s2": 9e15, "wg-s3": 9e15 };
  drawer.renderDrawer();
  document.querySelector('[data-group-tab="g1"]').click();
  const groupCwds = [...document.querySelectorAll("#session-list .group-toggle")].map((b) => b.dataset.cwd).sort();
  // J3：tab 内仍走 pinnedFirst（固定 /wg/b 置顶）
  state.pinnedWorkspaces = ["/wg/b"];
  drawer.renderDrawer();
  const pinnedFirstCwd = document.querySelector("#session-list .group-toggle")?.dataset.cwd ?? "";
  state.pinnedWorkspaces = [];
  // R1（user-todo-20261222-r2）：再次点击当前已选中的自定义组只选中（不开中心管理弹窗）
  document.querySelector('[data-group-tab="g1"]').click();
  const manageOpened = document.getElementById("group-manage-modal").hidden === false;
  // 选中态自定义组 chip 不再渲染 ⋯（管理入口只走右键 / 长按）
  const hasSelectedMore = Boolean(document.querySelector("#workspace-group-tabs .group-tab-more"));
  // R1：右键已有分组气泡 = 锚定菜单（重命名/添加工作区/删除；上移/下移已移除，排序走拖拽标签）；Esc 关闭
  const g1Tab = document.querySelector('[data-group-tab="g1"]');
  g1Tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
  const ctxMenu = document.getElementById("group-tab-menu");
  const ctxMenuVisible = Boolean(ctxMenu && ctxMenu.hidden === false);
  const ctxItems = ctxMenu ? [...ctxMenu.querySelectorAll("button")].map((b) => b.textContent) : [];
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  const ctxMenuClosed = !ctxMenu || ctxMenu.hidden === true;
  // 点「新建分组」= 只开新建表单（无已有组管理列表）；提交后创建成功并关层
  document.querySelector(".group-tab-create").click();
  const createOpened = document.getElementById("group-manage-modal").hidden === false;
  const createTitle = document.getElementById("group-manage-title").textContent;
  const createListAbsent = document.getElementById("group-manage-list") === null;
  const nameInput = document.getElementById("group-manage-new-name");
  nameInput.value = "新组";
  document.getElementById("group-manage-new").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  const createClosed = document.getElementById("group-manage-modal").hidden === true;
  const tabsAfterCreate = [...document.querySelectorAll("#workspace-group-tabs .group-tab")].map((b) => b.textContent);
  // 拖拽标签排序（真 DOM PointerEvent）：把 g1 拖到末尾（新组之后）→ 分组顺序持久化并重画
  const dragBefore = state.workspaceGroups.map((g) => g.id).join(",");
  const dragTabs = [...document.querySelectorAll("#workspace-group-tabs [data-group-tab]")];
  const g1DragTab = dragTabs.find((b) => b.dataset.groupTab === "g1");
  const newDragTab = dragTabs.find((b) => b.textContent === "新组");
  const dragR1 = g1DragTab.getBoundingClientRect();
  const dragR2 = newDragTab.getBoundingClientRect();
  const dragX = dragR2.right + 24;
  const dragY = dragR2.top + dragR2.height / 2;
  g1DragTab.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 7, pointerType: "mouse", button: 0, clientX: dragR1.left + 4, clientY: dragR1.top + 4 }));
  g1DragTab.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 7, pointerType: "mouse", clientX: dragX, clientY: dragY }));
  const dragActiveClass = g1DragTab.classList.contains("group-tab-dragging");
  g1DragTab.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 7, pointerType: "mouse", clientX: dragX, clientY: dragY }));
  const dragAfter = state.workspaceGroups.map((g) => g.id).join(",");
  const dragStored = (JSON.parse(localStorage.getItem("pihub.workspaceGroups") || "{}").groups ?? []).map((g) => g.id).join(",");
  // 回「默认」：只留未归属 /wg/c；已归属 g1 的 /wg/a /wg/b 不再出现在默认列表
  const allTabAfterDrag = document.querySelector('[data-group-tab="__all__"]');
  allTabAfterDrag.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 8, pointerType: "mouse", button: 0 }));
  allTabAfterDrag.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 8, pointerType: "mouse", button: 0 }));
  allTabAfterDrag.click();
  const allAgainCwds = [...document.querySelectorAll("#session-list .group-toggle")].map((b) => b.dataset.cwd).sort();
  // J4：搜索态隐藏 tab 且跨全部分组命中（g1 的 b 会话也命中）
  state.search = "b 会话";
  drawer.renderDrawer();
  const tabsHiddenInSearch = document.getElementById("workspace-group-tabs").hidden === true;
  const searchCwds = [...document.querySelectorAll("#session-list .group-toggle")].map((b) => b.dataset.cwd).sort();
  state.search = "";
  // J5/J2：删组后选中 tab 回落「全部」，三个工作区都可再看到
  state.activeWorkspaceGroupTab = "g1";
  sessions.saveWorkspaceGroups([]);
  drawer.renderDrawer();
  const fallbackActive = document.querySelector("#workspace-group-tabs .group-tab.active")?.dataset.groupTab ?? "";
  const cwdsAfterDelete = [...document.querySelectorAll("#session-list .group-toggle")].map((b) => b.dataset.cwd).sort();
  return { __wg: "drawer", tabTexts, allCwds, hasUngroupedTab, hasCreateBtn, dotOnGroup, dotClassUnread, dotOnDefault, dotClassActive, dotDefaultWhenGrouped, groupCwds, pinnedFirstCwd, manageOpened, hasSelectedMore, ctxMenuVisible, ctxItems, ctxMenuClosed, createOpened, createTitle, createListAbsent, createClosed, tabsAfterCreate, dragBefore, dragActiveClass, dragAfter, dragStored, allAgainCwds, tabsHiddenInSearch, searchCwds, fallbackActive, cwdsAfterDelete };
})()`;

function wgRenderChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const r = (obs.steps ?? []).find((step) => step && step.__wg === "drawer") ?? null;
  const err = (v) => (v?.__error ? `页面求值异常：${v.__error}` : "");
  add(
    "场景 WG（X19 G1 + D2/D6）：切换条 = 未分组 / 自定义组 / ＋ 新建（无旧未分组 chip、无管理分组）；未读组 chip 绿点、活跃组 chip 蓝点；未分组只含未归属工作区 /wg/c",
    Array.isArray(r?.tabTexts) && r.tabTexts[0] === "未分组" && r.tabTexts[1] === "工作" && r.tabTexts.includes("＋") &&
      !r.tabTexts.some((x) => x.includes("管理分组")) &&
      r.hasUngroupedTab === false && r.hasCreateBtn === true && r.dotOnGroup === true &&
      String(r.dotClassUnread).includes("unread") && r.dotOnDefault === false &&
      String(r.dotClassActive).includes("active") && r.dotDefaultWhenGrouped === false &&
      Array.isArray(r.allCwds) && r.allCwds.join(",") === "/wg/c",
    err(r) || `tabs=${JSON.stringify(r?.tabTexts)} all=${r?.allCwds} dot=${r?.dotOnGroup}/${r?.dotClassUnread}/${r?.dotClassActive} defaultDot=${r?.dotOnDefault}/${r?.dotDefaultWhenGrouped}`,
  );
  add(
    "场景 WG（X19 G2/G3）：点自定义组只显示该组工作区；组内 pinnedFirst 仍置顶；默认只留未归属工作区 /wg/c",
    Array.isArray(r?.groupCwds) && r.groupCwds.join(",") === "/wg/a,/wg/b" && r.pinnedFirstCwd === "/wg/b" &&
      Array.isArray(r?.allAgainCwds) && r.allAgainCwds.join(",") === "/wg/c",
    err(r) || `group=${r?.groupCwds} pinnedFirst=${r?.pinnedFirstCwd} allAgain=${r?.allAgainCwds}`,
  );
  add(
    "场景 WG（R1 + 无 ⋯）：单击当前自定义组只选中（不开管理弹窗）；选中态 chip 不渲染 ⋯；右键气泡弹锚定菜单（重命名/添加工作区/删除，无上移/下移，Esc 关闭）；新建按钮只开新建表单并提交创建成功",
    r?.manageOpened === false && r?.hasSelectedMore === false &&
      r?.ctxMenuVisible === true && Array.isArray(r?.ctxItems) && r.ctxItems.join(",") === "重命名,添加工作区,删除" &&
      r?.ctxMenuClosed === true &&
      r?.createOpened === true && r.createTitle === "新建分组" && r.createListAbsent === true && r.createClosed === true &&
      Array.isArray(r?.tabsAfterCreate) && r.tabsAfterCreate.includes("新组"),
    err(r) || `manage=${r?.manageOpened} more=${r?.hasSelectedMore} menu=${r?.ctxMenuVisible}/${JSON.stringify(r?.ctxItems)}/${r?.ctxMenuClosed} create=${r?.createOpened}/${r?.createTitle}/${r?.createListAbsent}/${r?.createClosed} tabs=${JSON.stringify(r?.tabsAfterCreate)}`,
  );
  add(
    "场景 WG（拖拽排序）：真 DOM PointerEvent 拖 g1 到末尾 → 新组前移、pihub.workspaceGroups 持久化重画，拖拽态可见",
    Boolean(r?.dragBefore) && r.dragBefore !== r.dragAfter && r.dragActiveClass === true &&
      r.dragAfter === r.dragBefore.split(",").reverse().join(",") && r.dragStored === r.dragAfter,
    err(r) || `before=${r?.dragBefore} active=${r?.dragActiveClass} after=${r?.dragAfter} stored=${r?.dragStored}`,
  );
  add(
    "场景 WG（X19 G4/G5）：搜索态隐藏 tab 并跨全部分组命中；删组后 tab 回落默认且工作区仍在",
    r?.tabsHiddenInSearch === true && Array.isArray(r?.searchCwds) && r.searchCwds.join(",") === "/wg/b" &&
      r.fallbackActive === "__all__" && Array.isArray(r?.cwdsAfterDelete) && r.cwdsAfterDelete.join(",") === "/wg/a,/wg/b,/wg/c",
    err(r) || `hidden=${r?.tabsHiddenInSearch} search=${r?.searchCwds} fallback=${r?.fallbackActive} afterDel=${r?.cwdsAfterDelete}`,
  );
  return results;
}

// ------------------------------------------------- 场景 SIDEBAR / DROP（user-todo-20261221-r3 web-ui）
// 真 DOM 回归 ①：桌面折叠侧栏（body.sidebar-collapsed）后工作区分组气泡栏（#workspace-group-tabs）必须真的
// display:none 且高度 0（截图缺陷：56px 图标栏底部漏出「全部 / 新建分组」）。
// 真 DOM 回归 ②：全页面 dragover 显示 #drop-overlay + 取消默认；dragleave 收起；drop 多文件按拖入顺序走
// addDoc（mock /v1/upload 捕获顺序，不写盘）。
const SCENARIO_SIDEBAR_COLLAPSE = `(async () => {
  ${MODULE_URL_HELPER}
  const drawer = await import(modUrl("drawer.js"));
  const { state } = await import(modUrl("state.js"));
  state.search = "";
  drawer.renderDrawer();
  const tabs = document.getElementById("workspace-group-tabs");
  const overlays = document.querySelectorAll("#workspace-group-tabs .group-tab").length;
  const beforeDisplay = tabs ? getComputedStyle(tabs).display : "";
  const beforeHeight = tabs ? tabs.getBoundingClientRect().height : -1;
  document.body.classList.add("sidebar-collapsed");
  const afterDisplay = tabs ? getComputedStyle(tabs).display : "";
  const afterHeight = tabs ? tabs.getBoundingClientRect().height : -1;
  const rail = document.querySelector("#drawer .rail");
  const railDisplay = rail ? getComputedStyle(rail).display : "";
  document.body.classList.remove("sidebar-collapsed");
  return { __sidebar: true, viewport: window.innerWidth, overlays, beforeDisplay, beforeHeight, afterDisplay, afterHeight, railDisplay };
})()`;

function sidebarCollapseChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const r = (obs.steps ?? []).find((step) => step && step.__sidebar) ?? null;
  const err = (v) => (v?.__error ? `页面求值异常：${v.__error}` : "");
  add(
    "场景 SIDEBAR：桌面折叠侧栏下 #workspace-group-tabs 真不可见（display=none 且高度 0），rail 显示",
    r?.viewport >= 900 && r?.overlays > 0 && r?.beforeDisplay !== "none" && r?.beforeHeight > 0 &&
      r?.afterDisplay === "none" && r?.afterHeight === 0 && r?.railDisplay === "flex",
    err(r) || JSON.stringify(r),
  );
  return results;
}

const SCENARIO_DROP_ATTACH = `(async () => {
  ${MODULE_URL_HELPER}
  const { state } = await import(modUrl("state.js"));
  const composer = await import(modUrl("composer.js"));
  const overlay = document.getElementById("drop-overlay");
  const dt = new DataTransfer();
  dt.items.add(new File(["b-first"], "r3-drop-b.txt", { type: "text/plain" }));
  dt.items.add(new File(["a-second"], "r3-drop-a.txt", { type: "text/plain" }));
  const target = document.getElementById("messages");
  const over = new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true });
  target.dispatchEvent(over);
  const overlayShown = overlay ? overlay.hidden === false : false;
  const defaultPrevented = over.defaultPrevented === true;
  target.dispatchEvent(new DragEvent("dragleave", { dataTransfer: dt, bubbles: true, cancelable: true }));
  const overlayAfterLeave = overlay ? overlay.hidden === true : false;
  const calls = [];
  const realFetch = window.fetch;
  window.fetch = async (url, opts) => {
    const text = String(url);
    if (text.includes("/v1/upload")) {
      const name = new URL(text, location.origin).searchParams.get("name") || "";
      calls.push(name);
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, name: name, path: "/tmp/r3-drop/" + name }) };
    }
    return realFetch(url, opts);
  };
  state.images = [];
  state.docs = [];
  const dropEvent = new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true });
  document.body.dispatchEvent(dropEvent);
  for (let i = 0; i < 80 && calls.length < 2; i += 1) await new Promise((r) => setTimeout(r, 25));
  await new Promise((r) => setTimeout(r, 80));
  window.fetch = realFetch;
  const docs = state.docs.map((d) => d.name);
  const dropPrevented = dropEvent.defaultPrevented === true;
  const overlayAfterDrop = overlay ? overlay.hidden === true : false;
  state.docs = [];
  composer.renderAttachments();
  return { __drop: true, overlayShown, defaultPrevented, overlayAfterLeave, dropPrevented, overlayAfterDrop, calls, docs };
})()`;

function dropAttachChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const r = (obs.steps ?? []).find((step) => step && step.__drop) ?? null;
  const err = (v) => (v?.__error ? `页面求值异常：${v.__error}` : "");
  add(
    "场景 DROP：全页面 dragover 显示 #drop-overlay 并取消默认（防浏览器打开文件）；dragleave / drop 收起高亮",
    r?.overlayShown === true && r?.defaultPrevented === true && r?.overlayAfterLeave === true &&
      r?.dropPrevented === true && r?.overlayAfterDrop === true,
    err(r) || JSON.stringify(r),
  );
  add(
    "场景 DROP：drop 多文件按拖入顺序走 addDoc 落 state.docs（b 先 a 后，单张不吞其余）",
    Array.isArray(r?.calls) && r.calls.join(",") === "r3-drop-b.txt,r3-drop-a.txt" &&
      Array.isArray(r?.docs) && r.docs.join(",") === "r3-drop-b.txt,r3-drop-a.txt",
    err(r) || JSON.stringify({ calls: r?.calls, docs: r?.docs }),
  );
  return results;
}

// ------------------------------------------------- 场景 N4（user-todo-20261220-r2：新建分组直接多选添加目录）
// 真 DOM 流：新建分组 -> 展开目录多选 -> 列子目录（只列目录）-> 勾选 2 个 -> 跳进子目录（已选不丢）
// -> 添加当前目录 -> 移除 -> 返回 -> 确认 -> 提交（逐条校验 /v1/workspace?path=）->
// 新组含 2 路径 + 旧组被剥除 + localWorkspaces 登记 + hidden 清同路径 + 切新组 tab + 组内只显 2 行；
// 反例：选中不存在目录 -> 提示 groupBadDir 且不建组/不登记（不半成功）。
const n4Root = tempDir("pi-hub-render-n4-");
const N4_A = path.join(n4Root, "n4-a");
const N4_DEEP = path.join(N4_A, "deep");
const N4_B = path.join(n4Root, "n4-b");
const N4_MISSING = path.join(n4Root, "n4-gone");
for (const dir of [N4_DEEP, N4_B]) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(n4Root, "note.txt"), "x");
const N4_OLD_OTHER = "/n4/other-hidden";

const SCENARIO_N4 = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const drawer = await import(modUrl("drawer.js"));
    const sessions = await import(modUrl("sessions.js"));
    const gdp = await import(modUrl("group-dir-picker.js"));
    const { state } = await import(modUrl("state.js"));
    const $ = (id) => document.getElementById(id);
    const byAct = (act) => document.querySelector('#group-dir-picker [data-group-dir-act="' + act + '"]');
    const pickerRow = (p) => document.querySelector('#cwd-picker-list .cwd-picker-row[data-path="' + p + '"]');
    const pickerCheck = (p) => pickerRow(p)?.querySelector('input[type="checkbox"]');
    const pickerNames = () => [...document.querySelectorAll("#cwd-picker-list .cwd-picker-row .cwd-picker-name-text")].map((x) => x.textContent);
    const pickerPaths = () => [...document.querySelectorAll("#cwd-picker-list .cwd-picker-row")].map((r) => r.dataset.path);
    const footerText = () => $("cwd-picker-select").textContent;
    const submitForm = () => $("group-manage-new").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    state.workspaces = [];
    state.sessions = [];
    state.sessionId = null;
    state.search = "";
    state.pinnedWorkspaces = [];
    state.collapsedGroups = [];
    state.expandedGroups = new Map();
    sessions.saveWorkspaceGroups([{ id: "g1", name: "旧组", paths: [${JSON.stringify(N4_A)}] }]);
    state.activeWorkspaceGroupTab = "__all__";
    localStorage.setItem("pihub.localWorkspaces", JSON.stringify([]));
    localStorage.setItem("pihub.hiddenWorkspaces", JSON.stringify([${JSON.stringify(N4_B)}, ${JSON.stringify(N4_OLD_OTHER)}]));
    drawer.renderDrawer();

    // 1) 新建分组 -> 目录多选区只有一个入口按钮 + 计数，没有单独重复的已选路径清单
    document.querySelector(".group-tab-create").click();
    const modalOpened = $("group-manage-modal").hidden === false;
    const pickerVisible = $("group-dir-picker").hidden === false;
    const toggleLabel = byAct("open")?.textContent ?? "";
    const countInitial = $("group-dir-picked-count").textContent;
    const noPickedList = document.getElementById("group-dir-picked") === null && !document.querySelector(".group-dir-picked-row");

    // 2) 从 n4Root 打开系统级共享选择弹层：只列子目录（n4-a / n4-b 按名排序；note.txt 不列）
    gdp.openGroupDirPicker({ start: ${JSON.stringify(n4Root)} });
    byAct("open").click();
    await wait(700);
    const pickerModalOpen = $("cwd-picker-modal").hidden === false;
    const pathTitle = $("cwd-picker-path").textContent;
    const namesFirst = pickerNames();
    const rowsFirst = pickerPaths();

    // 3) 原生长钩打钩即选（多选跨目录累积不丢）：勾选 n4-a 与 n4-b
    pickerCheck(${JSON.stringify(N4_A)})?.click();
    pickerCheck(${JSON.stringify(N4_B)})?.click();
    await wait(80);
    const checkedStates = [
      pickerCheck(${JSON.stringify(N4_A)})?.checked,
      pickerCheck(${JSON.stringify(N4_B)})?.checked,
    ];
    const footerAfterTick = footerText();

    // 4) 进入 n4-a -> 列 deep；已选不丢
    pickerRow(${JSON.stringify(N4_A)})?.querySelector("button[data-enter]")?.click();
    await wait(450);
    const namesInA = pickerNames();
    const footerAfterEnter = footerText();

    // 5) 进入 deep -> 勾选当前目录（+1）-> 取消当前目录（-1）
    pickerRow(${JSON.stringify(N4_DEEP)})?.querySelector("button[data-enter]")?.click();
    await wait(450);
    $("cwd-picker-current-input").click();
    await wait(300);
    const footerAfterAddCurrent = footerText();
    $("cwd-picker-current-input").click();
    await wait(300);
    const footerAfterRemove = footerText();

    // 6) 上一级两次回 n4Root -> 已勾选状态保留 -> 点「完成」收起共享弹层，分组弹层计数更新
    $("cwd-picker-up").click();
    await wait(400);
    const pathAfterUp1 = $("cwd-picker-path").textContent;
    $("cwd-picker-up").click();
    await wait(400);
    const pathAfterUp2 = $("cwd-picker-path").textContent;
    const checkedBackAtRoot = [pickerCheck(${JSON.stringify(N4_A)})?.checked, pickerCheck(${JSON.stringify(N4_B)})?.checked];
    $("cwd-picker-select").click();
    await wait(120);
    const pickerModalClosed = $("cwd-picker-modal").hidden === true;
    const countAfterConfirm = $("group-dir-picked-count").textContent;
    const pickedAfterConfirm = gdp.selectedGroupDirPaths();

    // 7) 填名提交（异步：逐条校验目录）
    $("group-manage-new-name").value = "N4组";
    submitForm();
    await wait(900);
    const modalClosed = $("group-manage-modal").hidden === true;
    const groupsRaw = JSON.parse(localStorage.getItem("pihub.workspaceGroups") || "[]");
    const groups = Array.isArray(groupsRaw?.groups) ? groupsRaw.groups : [];
    const localRaw = JSON.parse(localStorage.getItem("pihub.localWorkspaces") || "[]");
    const hiddenRaw = JSON.parse(localStorage.getItem("pihub.hiddenWorkspaces") || "[]");
    const activeTab = state.activeWorkspaceGroupTab;
    const activeChip = document.querySelector("#workspace-group-tabs .group-tab.active")?.dataset.groupTab ?? "";
    const groupCwds = [...document.querySelectorAll("#session-list .group-toggle")].map((b) => b.dataset.cwd).sort();

    // 8) 点「默认」：已归属新组的工作区从默认列表摘掉（默认不再显示这两个）
    document.querySelector('[data-group-tab="__all__"]').click();
    const allCwds = [...document.querySelectorAll("#session-list .group-toggle")].map((b) => b.dataset.cwd).sort();

    // 9) 起始路径不存在：共享弹层自动上溯到最近存在的父目录（不再能选中不存在目录）
    document.querySelector(".group-tab-create").click();
    gdp.openGroupDirPicker({ start: ${JSON.stringify(N4_MISSING)} });
    byAct("open").click();
    await wait(700);
    const fallbackPath = $("cwd-picker-path").textContent;
    const pickerErrorShown = $("cwd-picker-error").hidden === false;
    $("cwd-picker-cancel").click();
    await wait(80);
    $("group-manage-close").click();
    const closedAfterBad = $("group-manage-modal").hidden === true;

    return { __n4: true, modalOpened, pickerVisible, toggleLabel, countInitial, noPickedList,
      pickerModalOpen, pathTitle, namesFirst, rowsFirst, checkedStates, footerAfterTick,
      namesInA, footerAfterEnter, footerAfterAddCurrent, footerAfterRemove,
      pathAfterUp1, pathAfterUp2, checkedBackAtRoot, pickerModalClosed, countAfterConfirm, pickedAfterConfirm,
      modalClosed, groups, localRaw, hiddenRaw, activeTab, activeChip, groupCwds, allCwds,
      fallbackPath, pickerErrorShown, closedAfterBad };
  } catch (err) {
    return { __error: String(err && err.stack ? err.stack : err) };
  }
})()`;

// N4 创建 g2 并切回未分组后，必须能用真实鼠标重新选中它并恢复两个工作区。
const N4_STEPS = [
  SCENARIO_N4,
  `(async () => { ${MODULE_URL_HELPER} (await import(modUrl("dialogs.js"))).showDrawer(); })()`,
  { pointerClick: '[data-group-tab="g2"]' },
  `(async () => {
    ${MODULE_URL_HELPER}
    const active = document.querySelector('#workspace-group-tabs [aria-selected="true"]')?.dataset.groupTab;
    const cwds = [...document.querySelectorAll("#session-list .group-toggle")].map((b) => b.dataset.cwd).sort();
    (await import(modUrl("dialogs.js"))).closeDrawer();
    return { __n4Click: true, active, cwds };
  })()`,
];

function n4RenderChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const r = (obs.steps ?? []).find((step) => step && (step.__n4 || step.__error)) ?? null;
  const err = (v) => (v?.__error ? `页面求值异常：${v.__error}` : "");
  add(
    "场景 N4（R1）：新建分组弹层目录入口=选择文件夹 + 计数，不单独列已选路径清单",
    r?.modalOpened === true && r?.pickerVisible === true && r?.toggleLabel === "选择文件夹" &&
      r?.countInitial === "已选 0 个目录" && r?.noPickedList === true,
    err(r) || `modal=${r?.modalOpened} picker=${r?.pickerVisible} toggle=「${r?.toggleLabel}」 count=「${r?.countInitial}」 noPickedList=${r?.noPickedList}`,
  );
  add(
    "场景 N4（R2）：系统级共享选择弹层只列子目录（n4-a/n4-b 按名排序，note.txt 不在内）且路径栏显示当前目录",
    r?.pickerModalOpen === true && r?.pathTitle === n4Root && Array.isArray(r?.namesFirst) && r.namesFirst.join(",") === "n4-a,n4-b" &&
      Array.isArray(r?.rowsFirst) && r.rowsFirst.join(",") === [N4_A, N4_B].join(",") && !r.namesFirst.includes("note.txt"),
    err(r) || `pickerOpen=${r?.pickerModalOpen} path=${r?.pathTitle} names=${JSON.stringify(r?.namesFirst)} rows=${JSON.stringify(r?.rowsFirst)}`,
  );
  add(
    "场景 N4（R3）：原生长钩打钩即选两个子目录 => checked 均 true，「完成」钮带 ({n})",
    Array.isArray(r?.checkedStates) && r.checkedStates.join(",") === "true,true" && r?.footerAfterTick === "完成（2）",
    err(r) || `checked=${JSON.stringify(r?.checkedStates)} footer=「${r?.footerAfterTick}」`,
  );
  add(
    "场景 N4（R4）：进入子目录已选不丢；勾选当前目录 +1；取消 -1；上一级两级回根后仍勾选，「完成」后分组计数更新",
    Array.isArray(r?.namesInA) && r.namesInA.join(",") === "deep" && r?.footerAfterEnter === "完成（2）" &&
      r?.footerAfterAddCurrent === "完成（3）" && r?.footerAfterRemove === "完成（2）" &&
      r?.pathAfterUp1 === N4_A && r?.pathAfterUp2 === n4Root &&
      Array.isArray(r?.checkedBackAtRoot) && r.checkedBackAtRoot.join(",") === "true,true" &&
      r?.pickerModalClosed === true && r?.countAfterConfirm === "已选 2 个目录" &&
      Array.isArray(r?.pickedAfterConfirm) && r.pickedAfterConfirm.join(",") === [N4_A, N4_B].join(","),
    err(r) || `inA=${JSON.stringify(r?.namesInA)} enter=「${r?.footerAfterEnter}」 add=「${r?.footerAfterAddCurrent}」 rm=「${r?.footerAfterRemove}」 up=${r?.pathAfterUp1}/${r?.pathAfterUp2} back=${JSON.stringify(r?.checkedBackAtRoot)} closed=${r?.pickerModalClosed} count=「${r?.countAfterConfirm}」 picked=${JSON.stringify(r?.pickedAfterConfirm)}`,
  );
  const newGroup = Array.isArray(r?.groups) ? r.groups.find((g) => g.name === "N4组") : null;
  const oldGroup = Array.isArray(r?.groups) ? r.groups.find((g) => g.id === "g1") : null;
  add(
    "场景 N4（R5）：提交成功关层；新组含 2 目录（按选择序）；旧组被剥除；local 登记两目录；hidden 清同路径；切新组 tab",
    r?.modalClosed === true && Boolean(newGroup) && Array.isArray(newGroup.paths) && newGroup.paths.join(",") === [N4_A, N4_B].join(",") &&
      Boolean(oldGroup) && Array.isArray(oldGroup.paths) && oldGroup.paths.length === 0 &&
      Array.isArray(r?.localRaw) && r.localRaw.join(",") === [N4_A, N4_B].join(",") &&
      Array.isArray(r?.hiddenRaw) && r.hiddenRaw.join(",") === N4_OLD_OTHER &&
      newGroup && r?.activeTab === newGroup.id && r?.activeChip === newGroup.id,
    err(r) || `closed=${r?.modalClosed} new=${JSON.stringify(newGroup)} old=${JSON.stringify(oldGroup)} local=${JSON.stringify(r?.localRaw)} hidden=${JSON.stringify(r?.hiddenRaw)} tab=${r?.activeTab}/${r?.activeChip}`,
  );
  add(
    "场景 N4（R6）：切到新组 tab 后抽屉只渲染这 2 个工作区；点「默认」后已归属分组的这两个工作区不再出现（默认空）",
    Array.isArray(r?.groupCwds) && r.groupCwds.join(",") === [N4_A, N4_B].join(",") &&
      Array.isArray(r?.allCwds) && r.allCwds.length === 0,
    err(r) || `group=${JSON.stringify(r?.groupCwds)} all=${JSON.stringify(r?.allCwds)}`,
  );
  add(
    "场景 N4（R7）：不存在的起始路径自动上溯到最近存在父目录（无错误、不选中坏目录），关闭流程干净",
    r?.fallbackPath === n4Root && r?.pickerErrorShown === false && r?.closedAfterBad === true,
    err(r) || `fallback=${r?.fallbackPath} errShown=${r?.pickerErrorShown} closed=${r?.closedAfterBad}`,
  );
  const click = obs.steps?.find((step) => step?.__n4Click);
  add(
    "场景 N4（R8）：切回未分组后，用鼠标单击新组标签，恢复选中态和两个工作区",
    Boolean(newGroup) && click?.active === newGroup.id && click.cwds.join(",") === [N4_A, N4_B].join(","),
    err(r) || `active=${click?.active} cwds=${JSON.stringify(click?.cwds)}`,
  );
  return results;
}

// ------------------------------------------------- 场景 GROUP-ADD（web-group-ux-r2：D3/D5/D6 + 添加工作区多选 + 新建分组已有工作区 + 空组引导）
const SCENARIO_GROUP_ADD = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const drawer = await import(modUrl("drawer.js"));
    const sessions = await import(modUrl("sessions.js"));
    const dialogs = await import(modUrl("dialogs.js"));
    const { state } = await import(modUrl("state.js"));
    const $ = (id) => document.getElementById(id);
    state.workspaces = [
      { path: "/ga/a", name: "a", sessions: 1, live: 0, lastUsedAt: null, inactive: false },
      { path: "/ga/b", name: "b", sessions: 1, live: 0, lastUsedAt: null, inactive: false },
      { path: "/ga/c", name: "c", sessions: 1, live: 0, lastUsedAt: null, inactive: false },
    ];
    state.sessions = [
      { id: "ga-s1", cwd: "/ga/a", name: "a 会话", preview: "aa", updatedAt: new Date(Date.now() - 0).toISOString() },
      { id: "ga-s2", cwd: "/ga/b", name: "b 会话", preview: "bb", updatedAt: new Date(Date.now() - 60000).toISOString() },
      { id: "ga-s3", cwd: "/ga/c", name: "c 会话", preview: "cc", updatedAt: new Date(Date.now() - 120000).toISOString() },
    ];
    state.sessionId = "ga-s1";
    state.search = "";
    state.pinnedWorkspaces = [];
    state.collapsedGroups = [];
    state.expandedGroups = new Map();
    state.streaming = false;
    state.readAt = { "ga-s1": 9e15, "ga-s2": 9e15, "ga-s3": 9e15 };
    sessions.saveWorkspaceGroups([{ id: "g1", name: "工作", paths: ["/ga/a", "/ga/b"] }]);
    state.activeWorkspaceGroupTab = "g1";
    drawer.renderDrawer();

    // D5：工作区 ⋮ 的「移出分组」——已分组显示、未分组隐藏；点击移出并 toast
    const moreA = document.querySelector('#session-list .group-more[data-cwd="/ga/a"]');
    moreA.click();
    await wait(60);
    const removeBtn = $("btn-group-remove");
    const removeVisibleGrouped = Boolean(removeBtn && !removeBtn.hidden);
    removeBtn.click();
    await wait(60);
    const groupsAfterRemove = JSON.parse(localStorage.getItem("pihub.workspaceGroups") || "[]").groups || [];
    const g1AfterRemove = groupsAfterRemove.find((g) => g.id === "g1")?.paths ?? [];
    const removeToast = $("toast").textContent;
    state.activeWorkspaceGroupTab = "__all__";
    drawer.renderDrawer();
    const moreC = document.querySelector('#session-list .group-more[data-cwd="/ga/c"]');
    moreC.click();
    await wait(60);
    const removeHiddenUngrouped = $("btn-group-remove").hidden === true;
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await wait(30);

    // D6：移动到分组弹层首项=未分组、末项=＋ 新建分组并移入…；点末项 → 新建分组弹层预选当前 cwd
    sessions.saveWorkspaceGroups([{ id: "g1", name: "工作", paths: ["/ga/a", "/ga/b"] }]);
    state.activeWorkspaceGroupTab = "__all__";
    drawer.renderDrawer();
    dialogs.openMoveGroupDialog("/ga/a");
    await wait(50);
    const moveItems = [...document.querySelectorAll("#move-group-list .group-pick-item")];
    const moveFirstText = moveItems[0]?.textContent ?? "";
    const moveLastText = moveItems[moveItems.length - 1]?.textContent ?? "";
    const moveLastIsNew = moveItems[moveItems.length - 1]?.dataset.moveGroupNew === "true";
    moveItems[moveItems.length - 1].click();
    await wait(60);
    const prefillChecked = document.querySelector('#group-manage-existing input[data-group-pick-path="/ga/a"]')?.checked === true;
    const moveClosed = $("move-group-modal").hidden === true;
    const manageOpenFromMove = $("group-manage-modal").hidden === false;
    $("group-manage-close").click();
    await wait(40);

    // 选中态自定义组 chip 不渲染 ⋯
    state.activeWorkspaceGroupTab = "g1";
    drawer.renderDrawer();
    const hasMoreChip = Boolean(document.querySelector("#workspace-group-tabs .group-tab-more"));

    // 从分组出发：右键 -> 添加工作区… -> 多选弹层（已在目标组置灰）-> 勾选 /ga/c -> 确认批量移入 + toast
    state.activeWorkspaceGroupTab = "g1";
    drawer.renderDrawer();
    const g1Chip = document.querySelector('[data-group-tab="g1"]');
    g1Chip.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    await wait(60);
    document.querySelector('#group-tab-menu [data-group-tab-act="add-workspaces"]').click();
    await wait(60);
    const addModalOpen = $("add-workspaces-modal").hidden === false;
    const addTitle = $("add-workspaces-title").textContent;
    const addDirVisible = $("add-workspaces-dir")?.hidden === false;
    const addDirBtn = document.querySelector('#add-workspaces-dir [data-group-dir-act="open"]');
    const addDirBtnText = addDirBtn?.textContent ?? "";
    addDirBtn?.click();
    await wait(350);
    const addDirPickerOpen = $("cwd-picker-modal").hidden === false;
    $("cwd-picker-cancel")?.click();
    await wait(60);
    const addDirPickerClosed = $("cwd-picker-modal").hidden === true && $("add-workspaces-modal").hidden === false;
    const addRows = [...document.querySelectorAll("#add-workspaces-list .group-pick-check")];
    const addRowA = addRows.find((r) => r.dataset.path === "/ga/a");
    const addRowC = addRows.find((r) => r.dataset.path === "/ga/c");
    const alreadyDisabled = addRowA?.querySelector("input")?.disabled === true;
    const alreadyTag = addRowA?.querySelector(".group-pick-tag")?.textContent ?? "";
    const ungroupedTag = addRowC?.querySelector(".group-pick-tag")?.textContent ?? "";
    const confirmDisabledBefore = $("add-workspaces-confirm").disabled === true;
    addRowC?.querySelector("input").click();
    await wait(30);
    const confirmTextAfterPick = $("add-workspaces-confirm").textContent;
    $("add-workspaces-confirm").click();
    await wait(80);
    const groupsAfterAdd = JSON.parse(localStorage.getItem("pihub.workspaceGroups") || "[]").groups || [];
    const g1AfterAdd = groupsAfterAdd.find((g) => g.id === "g1")?.paths ?? [];
    const addToast = $("toast").textContent;
    const addModalClosed = $("add-workspaces-modal").hidden === true;

    // 新建分组弹层：名称 + 已有工作区多选；勾选已有工作区提交 → 新组含该路径并切新组 tab
    sessions.saveWorkspaceGroups([{ id: "g1", name: "工作", paths: ["/ga/a"] }]);
    state.activeWorkspaceGroupTab = "__all__";
    drawer.renderDrawer();
    document.querySelector("#workspace-group-tabs .group-tab-create").click();
    await wait(50);
    const manageExistingRows = [...document.querySelectorAll("#group-manage-existing .group-pick-check")];
    document.querySelector('#group-manage-existing input[data-group-pick-path="/ga/b"]').click();
    await wait(20);
    $("group-manage-new-name").value = "收集";
    $("group-manage-new").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await wait(80);
    const groupsAfterNew = JSON.parse(localStorage.getItem("pihub.workspaceGroups") || "[]").groups || [];
    const createdGroup = groupsAfterNew.find((g) => g.name === "收集");
    const activeAfterNew = state.activeWorkspaceGroupTab;

    // 空分组引导卡：有会话（全局非空）但选中空组 ⇒ 引导卡（不是空白）；CTA 打开添加工作区弹层
    sessions.saveWorkspaceGroups([{ id: "gempty", name: "空组", paths: ["/ga/missing"] }]);
    state.activeWorkspaceGroupTab = "gempty";
    drawer.renderDrawer();
    const emptyCard = document.querySelector("#session-list .empty-group-card");
    const emptyCardTitle = emptyCard?.querySelector(".empty-group-title")?.textContent ?? "";
    const emptyCardHint = emptyCard?.querySelector(".empty-group-hint")?.textContent ?? "";
    const emptyCardBtn = emptyCard?.querySelector(".group-empty-add");
    const globalEmptyShown = Boolean(document.querySelector("#session-list .empty"));
    emptyCardBtn?.click();
    await wait(60);
    const emptyCtaModalOpen = $("add-workspaces-modal").hidden === false;
    const emptyCtaTitle = $("add-workspaces-title").textContent;
    $("add-workspaces-cancel").click();
    await wait(40);
    const emptyCtaClosed = $("add-workspaces-modal").hidden === true;
    // 清理：后续场景（ALL-READ 等）依赖「未分组」tab 可见全部工作区
    sessions.saveWorkspaceGroups([]);
    state.activeWorkspaceGroupTab = "__all__";

    return { __ga: true, removeVisibleGrouped, g1AfterRemove, removeToast, removeHiddenUngrouped,
      moveFirstText, moveLastText, moveLastIsNew, prefillChecked, moveClosed, manageOpenFromMove,
      hasMoreChip,
      addModalOpen, addTitle, addDirVisible, addDirBtnText, addDirPickerOpen, addDirPickerClosed, addRowCount: addRows.length, alreadyDisabled, alreadyTag, ungroupedTag, confirmDisabledBefore,
      confirmTextAfterPick, g1AfterAdd, addToast, addModalClosed,
      manageExistingRowCount: manageExistingRows.length, createdPaths: createdGroup?.paths ?? [], activeAfterNew, createdId: createdGroup?.id ?? "",
      emptyCardTitle, emptyCardHint, emptyCardBtnText: emptyCardBtn?.textContent ?? "", globalEmptyShown, emptyCtaModalOpen, emptyCtaTitle, emptyCtaClosed };
  } catch (err) {
    return { __ga: true, __error: String((err && err.stack) || err) };
  }
})()`;

function groupAddRenderChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const r = (obs.steps ?? []).find((step) => step && step.__ga) ?? null;
  const err = (v) => (v?.__error ? `页面求值异常：${v.__error}` : "");
  add(
    "场景 GA（D5）：工作区 ⋮「移出分组」仅已分组显示；点击移出（groupId=\"\"）并 toast「已移出分组」",
    r?.removeVisibleGrouped === true && Array.isArray(r?.g1AfterRemove) && r.g1AfterRemove.join(",") === "/ga/b" &&
      r?.removeToast === "已移出分组" && r?.removeHiddenUngrouped === true,
    err(r) || `visible=${r?.removeVisibleGrouped} g1=${JSON.stringify(r?.g1AfterRemove)} toast=「${r?.removeToast}」 hiddenUngrouped=${r?.removeHiddenUngrouped}`,
  );
  add(
    "场景 GA（D6）：移动到分组弹层首项=未分组、末项=＋ 新建分组并移入…；点末项关旧层开新建分组并预选当前 cwd",
    r?.moveFirstText === "未分组" && r?.moveLastText === "＋ 新建分组并移入…" && r?.moveLastIsNew === true &&
      r?.prefillChecked === true && r?.moveClosed === true && r?.manageOpenFromMove === true,
    err(r) || `first=「${r?.moveFirstText}」 last=「${r?.moveLastText}/${r?.moveLastIsNew}」 prefill=${r?.prefillChecked} closed=${r?.moveClosed} manage=${r?.manageOpenFromMove}`,
  );
  add(
    "场景 GA（无 ⋯）：选中态 chip 不渲染 ⋯（管理入口只走右键/长按）",
    r?.hasMoreChip === false,
    err(r) || `hasMore=${r?.hasMoreChip}`,
  );
  add(
    "场景 GA（添加工作区多选）：从分组右键「添加工作区…」打开弹层；已在组项置灰标「已在「工作」」；勾选 1 项确认批量移入、更新分组、toast 数量、关层",
    r?.addModalOpen === true && r?.addTitle === "添加工作区到「工作」" && r?.addDirVisible === true && r?.addDirBtnText === "选择文件夹" &&
      r?.addDirPickerOpen === true && r?.addDirPickerClosed === true && r?.addRowCount === 3 &&
      r?.alreadyDisabled === true && r?.alreadyTag === "已在「工作」" && r?.ungroupedTag === "未分组" &&
      r?.confirmDisabledBefore === true && r?.confirmTextAfterPick === "添加到分组（1）" &&
      Array.isArray(r?.g1AfterAdd) && r.g1AfterAdd.join(",") === "/ga/a,/ga/b,/ga/c" &&
      r?.addToast === "已添加 1 个工作区" && r?.addModalClosed === true,
    err(r) || `open=${r?.addModalOpen} title=「${r?.addTitle}」 dir=${r?.addDirVisible}/「${r?.addDirBtnText}」/${r?.addDirPickerOpen}/${r?.addDirPickerClosed} rows=${r?.addRowCount} already=${r?.alreadyDisabled}/${r?.alreadyTag} ungrouped=「${r?.ungroupedTag}」 confirm=「${r?.confirmTextAfterPick}」 g1=${JSON.stringify(r?.g1AfterAdd)} toast=「${r?.addToast}」 closed=${r?.addModalClosed}`,
  );
  add(
    "场景 GA（新建分组已有工作区）：弹层列出已有工作区多选；勾选 /ga/b 建组 → 新组含该路径并切新组 tab",
    r?.manageExistingRowCount === 3 && Array.isArray(r?.createdPaths) && r.createdPaths.join(",") === "/ga/b" &&
      Boolean(r?.createdId) && r?.activeAfterNew === r.createdId,
    err(r) || `rows=${r?.manageExistingRowCount} created=${JSON.stringify(r?.createdPaths)} id=${r?.createdId} active=${r?.activeAfterNew}`,
  );
  add(
    "场景 GA（空组引导卡）：有会话但选中空分组 ⇒ 引导卡（标题/提示/添加工作区 CTA），不是空白；CTA 打开同一多选弹层",
    r?.emptyCardTitle === "这个分组还没有工作区" &&
      r?.emptyCardHint === "添加工作区，或在工作区的 ⋮ 里选「移动到分组…」" &&
      r?.emptyCardBtnText === "添加工作区" && r?.globalEmptyShown === false &&
      r?.emptyCtaModalOpen === true && r?.emptyCtaTitle === "添加工作区到「空组」" && r?.emptyCtaClosed === true,
    err(r) || `title=「${r?.emptyCardTitle}」 hint=「${r?.emptyCardHint}」 btn=「${r?.emptyCardBtnText}」 globalEmpty=${r?.globalEmptyShown} cta=${r?.emptyCtaModalOpen}/「${r?.emptyCtaTitle}」/${r?.emptyCtaClosed}`,
  );
  return results;
}

// 走生产 `app.handleEvent({type:"queue"})` → state.js#applyQueueFrame/renderQueueBar + 假 api 假 SSE：
// 新帧分组/徽标/↑↓ 禁用 → 旧形状帧无新控件 → 警告闸门（取消不发请求）→ 乐观重排 + in-flight 中间帧不闪空
// → 409 error.data.current 回滚+toast → 切 kind 省略 to.index 且落点钳制非末尾 + 附件按 id 重排
// → 500 回滚 → 409 无 data 回退 GET /queue。
const SCENARIO_QR_REORDER = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    const app = await import(modUrl("app.js"));
    const stateMod = await import(modUrl("state.js"));
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const calls = [];
    const toasts = [];
    let defer = null;
    let deferredResolve = null;
    let nextReply = null;
    let getReply = null;
    const mkItems = (steering, followUp) => [
      ...steering.map((it, index) => ({ id: it.id, kind: "steering", index, text: it.text, source: it.source || "user", sourceTag: it.sourceTag || null, locked: false })),
      ...followUp.map((it, index) => ({ id: it.id, kind: "followUp", index, text: it.text, source: it.source || "user", sourceTag: it.sourceTag || null, locked: false })),
    ];
    const frame = (version, steering, followUp) => ({
      steering: steering.map((it) => it.text),
      followUp: followUp.map((it) => it.text),
      version,
      items: mkItems(steering, followUp),
    });
    const S = (id, text, extra) => Object.assign({ id, text }, extra || {});
    const initSteering = [S("q1", "A"), S("q2", "B", { source: "system", sourceTag: { source: "auto", kind: "timer" } }), S("q3", "C", { source: "unknown" })];
    const initFollow = [S("q4", "X")];
    const conflictCurrent = frame(9, [S("q1", "A"), S("q3", "C"), S("q2", "B")], [S("q4", "X")]);
    stateMod.linkQueue({
      api: async (url, opts = {}) => {
        calls.push({ url, method: opts.method, body: opts.body });
        if (url.endsWith("/queue/move")) {
          if (defer) {
            const d = defer;
            defer = null;
            await d.promise;
            if (d.error) throw d.error;
            return d.reply;
          }
          if (nextReply && nextReply.error) { const e = nextReply.error; nextReply = null; throw e; }
          const reply = nextReply && nextReply.reply;
          nextReply = null;
          return reply;
        }
        if (url.endsWith("/queue")) {
          if (getReply) return getReply;
          return Object.assign({ known: true }, frame(13, [S("q9", "Z")], []));
        }
        if (url.endsWith("/queue/clear")) {
          return { steering: [], followUp: [] };
        }
        throw new Error("unexpected " + url);
      },
      toast: (msg) => toasts.push(msg),
      setSubText: () => {},
    });
    const prevSession = stateMod.state.sessionId;
    const prevWarn = localStorage.getItem("pihub.queueReorderWarned");
    localStorage.removeItem("pihub.queueReorderWarned");
    stateMod.state.sessionId = "sess-qr";
    stateMod.state.items.length = 0;
    stateMod.state.queuedAttachments.clear();
    stateMod.state.queue = { steering: [], followUp: [] };
    const bar = document.getElementById("queue-bar");
    const rowsOf = () => [...bar.querySelectorAll(".queue-item")].map((el) => el.dataset.kind + ":" + el.dataset.index + ":" + el.dataset.id + ":" + el.querySelector(".queue-text").textContent);
    const headsOf = () => [...bar.querySelectorAll(".queue-group-head")].map((el) => el.dataset.kind + "=" + el.textContent);
    const rowEl = (id) => [...bar.querySelectorAll(".queue-item")].find((el) => el.dataset.id === id);
    const btnOf = (id, cls) => rowEl(id) ? rowEl(id).querySelector(cls) : null;
    const moveCalls = () => calls.filter((c) => c.url.endsWith("/queue/move"));

    // ---- 1) 新帧：分组头/来源徽标/↑↓ 首尾禁用 ----
    app.handleEvent(Object.assign({ type: "queue" }, frame(7, initSteering, initFollow)));
    const initRows = rowsOf();
    const initHeads = headsOf();
    const badgeB = (btnOf("q2", ".queue-source") || {}).textContent || "";
    const badgeC = (btnOf("q3", ".queue-source") || {}).textContent || "";
    const badgeA = (btnOf("q1", ".queue-source") || {}).textContent || "-";
    const upDisabledA = btnOf("q1", ".queue-move-up") ? btnOf("q1", ".queue-move-up").disabled : null;
    const downDisabledC = btnOf("q3", ".queue-move-down") ? btnOf("q3", ".queue-move-down").disabled : null;
    const upEnabledB = btnOf("q2", ".queue-move-up") ? btnOf("q2", ".queue-move-up").disabled === false : null;

    // ---- 2) 旧形状帧（无 items）：不展示新控件 ----
    app.handleEvent({ type: "queue", steering: ["L1"], followUp: ["L2"] });
    const legacyRows = rowsOf();
    const legacyNewControls = bar.querySelectorAll(".queue-move, .queue-kind-toggle, .queue-source, .queue-group-head").length;
    app.handleEvent(Object.assign({ type: "queue" }, frame(8, initSteering, initFollow)));
    stateMod.recordQueuedAttachments("sess-qr", { text: "A", images: [{ type: "image", mimeType: "image/png", data: "AAA" }], docs: [] });
    stateMod.recordQueuedAttachments("sess-qr", { text: "B", images: [{ type: "image", mimeType: "image/png", data: "BBB" }], docs: [] });

    // ---- 3) 警告闸门：取消不发请求不改顺序；确认（勾不再提示）后才乐观重排 ----
    btnOf("q2", ".queue-move-up").click();
    await wait(20);
    const warnShown = Boolean(document.querySelector(".queue-warn"));
    const callsAfterGate = moveCalls().length;
    document.querySelector(".queue-warn-cancel").click();
    await wait(20);
    const warnAfterCancel = Boolean(document.querySelector(".queue-warn"));
    const callsAfterCancel = moveCalls().length;
    const rowsAfterCancel = rowsOf();
    let resolveDefer = null;
    defer = {
      promise: new Promise((resolve) => { resolveDefer = resolve; }),
      error: Object.assign(new Error("conflict"), { status: 409, code: "queue_conflict", data: { current: conflictCurrent } }),
    };
    const resolveFirstDefer = () => resolveDefer();
    btnOf("q2", ".queue-move-up").click();
    await wait(20);
    document.querySelector(".queue-warn-box").checked = true;
    document.querySelector(".queue-warn-ok").click();
    await wait(20);
    const warnKeyAfterOk = localStorage.getItem("pihub.queueReorderWarned");
    const optimisticRows = rowsOf();
    const optimisticHeads = headsOf();
    const firstMoveBody = moveCalls()[0] ? moveCalls()[0].body : null;
    // 中间帧（同 version 8 的空队列 / 旧顺序帧）：in-flight 期间不得闪空/闪回
    app.handleEvent({ type: "queue", steering: [], followUp: [], version: 8, items: [] });
    const rowsAfterEmptyMid = rowsOf();
    app.handleEvent(Object.assign({ type: "queue" }, frame(8, initSteering, initFollow)));
    const rowsAfterOldMid = rowsOf();
    // 解析 409 queue_conflict：error.data.current 回滚/刷新 + toast
    resolveFirstDefer();
    await wait(60);
    const rowsAfterConflict = rowsOf();
    const versionAfterConflict = stateMod.state.queue.version;
    const toastConflict = toasts[toasts.length - 1];
    const attachAfterConflict = stateMod.queuedAttachmentSnapshot("sess-qr").map((r) => (r.id || "") + ":" + ((r.images && r.images[0] && r.images[0].data) || "-")).join(",");

    // ---- 4) 切 kind：省略 to.index + 落点钳制非末尾（A → followUp[0]，不是末尾）+ 附件按 id 重排 ----
    app.handleEvent(Object.assign({ type: "queue" }, frame(10, initSteering, initFollow)));
    const toggleNext = frame(11, [S("q2", "B"), S("q3", "C")], [S("q1", "A"), S("q4", "X")]);
    let resolveToggle = null;
    defer = { promise: new Promise((resolve) => { resolveToggle = resolve; }), reply: toggleNext };
    btnOf("q1", ".queue-kind-toggle").click();
    await wait(20);
    const toggleWarnShown = Boolean(document.querySelector(".queue-warn"));
    const toggleOptimistic = rowsOf();
    const toggleOptimisticHeads = headsOf();
    resolveToggle();
    await wait(60);
    const toggleFinal = rowsOf();
    const toggleFinalHeads = headsOf();
    const toggleCall = moveCalls()[moveCalls().length - 1];
    const toggleBody = toggleCall ? toggleCall.body : null;
    const attachAfterToggle = stateMod.queuedAttachmentSnapshot("sess-qr").map((r) => (r.id || "") + ":" + ((r.images && r.images[0] && r.images[0].data) || "-")).join(",");

    // ---- 5) 500 queue_rewrite_failed：回滚到操作前 + toast（不再弹警告） ----
    nextReply = { error: Object.assign(new Error("boom"), { status: 500, code: "queue_rewrite_failed" }) };
    const before500 = rowsOf();
    btnOf("q2", ".queue-move-down").click();
    await wait(60);
    const after500 = rowsOf();
    const toast500 = toasts[toasts.length - 1];
    const call500 = moveCalls()[moveCalls().length - 1];
    const warnAfterSuppressed = Boolean(document.querySelector(".queue-warn"));

    // ---- 6) 409 无 error.data：回退 GET /queue 刷新 ----
    nextReply = { error: Object.assign(new Error("conflict"), { status: 409, code: "queue_conflict", data: null }) };
    btnOf("q2", ".queue-kind-toggle").click();
    await wait(80);
    const getCall = calls.find((c) => c.url.endsWith("/queue"));
    const rowsAfterGet = rowsOf();

    // ---- 7) dequeueAll 作废 in-flight token：清空后迟到的 move 回包不得把旧队列应用回来 ----
    app.handleEvent(Object.assign({ type: "queue" }, frame(14, initSteering, initFollow)));
    let resolveLateMove = null;
    defer = { promise: new Promise((resolve) => { resolveLateMove = resolve; }), reply: frame(15, initSteering, initFollow) };
    btnOf("q2", ".queue-move-up").click();
    await wait(20);
    await stateMod.dequeueAll();
    const rowsAfterDequeue = rowsOf();
    const lateMoveBody = moveCalls()[moveCalls().length - 1] ? moveCalls()[moveCalls().length - 1].body : null;
    resolveLateMove();
    await wait(60);
    const rowsAfterLateMove = rowsOf();

    // ---- 8) 400 invalid_queue_move（known:false 用 id）：刷新 GET /queue + 友好提示（复核 P2-4） ----
    app.handleEvent(Object.assign({ type: "queue" }, frame(16, [S("q9", "Z"), S("q8", "Y")], [])));
    getReply = Object.assign({ known: true }, frame(17, [S("q9", "Z"), S("q11", "V")], []));
    const getCallsBeforeInvalid = calls.filter((c) => c.url.endsWith("/queue")).length;
    nextReply = { error: Object.assign(new Error("item cannot be resolved"), { status: 400, code: "invalid_queue_move" }) };
    btnOf("q8", ".queue-move-up").click();
    await wait(80);
    const getCallsAfterInvalid = calls.filter((c) => c.url.endsWith("/queue")).length;
    const rowsAfterInvalid = rowsOf();
    const toastInvalid = toasts[toasts.length - 1];
    getReply = null;

    // 还原现场
    stateMod.state.sessionId = prevSession;
    localStorage.removeItem("pihub.queueReorderWarned");
    if (prevWarn !== null) localStorage.setItem("pihub.queueReorderWarned", prevWarn);
    stateMod.state.queuedAttachments.clear();
    stateMod.state.queue = { steering: [], followUp: [] };
    stateMod.clearQueue();
    return {
      __qr: "reorder",
      initRows, initHeads, badgeB, badgeC, badgeA, upDisabledA, downDisabledC, upEnabledB,
      legacyRows, legacyNewControls,
      warnShown, callsAfterGate, warnAfterCancel, callsAfterCancel, rowsAfterCancel,
      warnKeyAfterOk, optimisticRows, optimisticHeads, firstMoveBody,
      rowsAfterEmptyMid, rowsAfterOldMid, rowsAfterConflict, versionAfterConflict, toastConflict, attachAfterConflict,
      toggleWarnShown, toggleOptimistic, toggleOptimisticHeads, toggleFinal, toggleFinalHeads, toggleBody, attachAfterToggle,
      before500, after500, toast500, call500, warnAfterSuppressed,
      getUrl: getCall ? getCall.url : null, rowsAfterGet,
      rowsAfterDequeue, lateMoveBody, rowsAfterLateMove,
      getCallsBeforeInvalid, getCallsAfterInvalid, rowsAfterInvalid, toastInvalid,
      callCount: calls.length,
    };
  } catch (e) { return { __qr: "reorder", thrown: String((e && e.stack) || e) }; }
})()`;

/** 场景 QR 判据（queue-reorder-r1 Stage 2）。 */
function qrRenderChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const q = (obs.steps ?? []).find((step) => step && step.__qr === "reorder") ?? null;
  const err = (v) => (v?.thrown ? `页面求值异常：${v.thrown}` : "");
  add(
    "QR 初始新帧：分组头（插队/排队）+ 来源徽标（系统通知 auto:timer / 外部 / 用户无）+ ↑↓ 首尾禁用",
    Array.isArray(q?.initRows) && q.initRows.join("|") === "steering:0:q1:A|steering:1:q2:B|steering:2:q3:C|followUp:0:q4:X"
      && Array.isArray(q?.initHeads) && q.initHeads.join("|") === "steering=插队（3）|followUp=排队（1）"
      && String(q?.badgeB ?? "").includes("auto:timer") && q?.badgeC === "外部" && q?.badgeA === "-"
      && q?.upDisabledA === true && q?.downDisabledC === true && q?.upEnabledB === true,
    err(q) || JSON.stringify({ rows: q?.initRows, heads: q?.initHeads, badges: [q?.badgeB, q?.badgeC, q?.badgeA], dis: [q?.upDisabledA, q?.downDisabledC, q?.upEnabledB] }),
  );
  add(
    "QR 旧形状帧（无 items）：隐藏 ↑↓/kind 切换/来源徽标/分组头（只有旧控件）",
    Array.isArray(q?.legacyRows) && q.legacyRows.join("|") === "steering:0:undefined:L1|followUp:0:undefined:L2"
      && q?.legacyNewControls === 0,
    err(q) || JSON.stringify({ legacyRows: q?.legacyRows, newControls: q?.legacyNewControls }),
  );
  add(
    "QR 警告闸门：未确认不发 move 请求且不改顺序；取消后仍不弹响应；确认后才发请求",
    q?.warnShown === true && q?.callsAfterGate === 0
      && q?.warnAfterCancel === false && q?.callsAfterCancel === 0
      && Array.isArray(q?.rowsAfterCancel) && q.rowsAfterCancel.join("|") === "steering:0:q1:A|steering:1:q2:B|steering:2:q3:C|followUp:0:q4:X"
      && q?.warnKeyAfterOk === "1"
      && Array.isArray(q?.optimisticRows) && q.optimisticRows.join("|") === "steering:0:q2:B|steering:1:q1:A|steering:2:q3:C|followUp:0:q4:X",
    err(q) || JSON.stringify({ warnShown: q?.warnShown, callsAfterGate: q?.callsAfterGate, rowsAfterCancel: q?.rowsAfterCancel, opt: q?.optimisticRows }),
  );
  add(
    "QR 乐观重排请求体：POST /queue/move 带 id/from/to.index/expectedVersion/opId",
    q?.firstMoveBody?.id === "q2" && q?.firstMoveBody?.to?.kind === "steering" && q?.firstMoveBody?.to?.index === 0
      && q?.firstMoveBody?.expectedVersion === 8 && typeof q?.firstMoveBody?.opId === "string" && q.firstMoveBody.opId.length > 0
      && q?.firstMoveBody?.from?.kind === "steering" && q?.firstMoveBody?.from?.index === 1,
    err(q) || JSON.stringify(q?.firstMoveBody),
  );
  add(
    "QR 中间帧合并不闪空：in-flight 期间同 version 空队列/旧顺序帧不覆盖乐观重排",
    Array.isArray(q?.rowsAfterEmptyMid) && q.rowsAfterEmptyMid.join("|") === "steering:0:q2:B|steering:1:q1:A|steering:2:q3:C|followUp:0:q4:X"
      && Array.isArray(q?.rowsAfterOldMid) && q.rowsAfterOldMid.join("|") === "steering:0:q2:B|steering:1:q1:A|steering:2:q3:C|followUp:0:q4:X",
    err(q) || JSON.stringify({ empty: q?.rowsAfterEmptyMid, old: q?.rowsAfterOldMid }),
  );
  add(
    "QR 409 queue_conflict：用 error.data.current 回滚/刷新到权威快照 + toast + 附件不丢",
    Array.isArray(q?.rowsAfterConflict) && q.rowsAfterConflict.join("|") === "steering:0:q1:A|steering:1:q3:C|steering:2:q2:B|followUp:0:q4:X"
      && q?.versionAfterConflict === 9
      && q?.toastConflict === "队列已被其它客户端修改，已刷新"
      && q?.attachAfterConflict === "q1:AAA,q2:BBB",
    err(q) || JSON.stringify({ rows: q?.rowsAfterConflict, v: q?.versionAfterConflict, toast: q?.toastConflict, attach: q?.attachAfterConflict }),
  );
  add(
    "QR 切 kind：请求省略 to.index；乐观预演落点钳制非末尾（A→followUp[0]）；分组变化且文本不丢",
    q?.toggleWarnShown === false
      && Array.isArray(q?.toggleOptimistic) && q.toggleOptimistic.join("|") === "steering:0:q2:B|steering:1:q3:C|followUp:0:q1:A|followUp:1:q4:X"
      && Array.isArray(q?.toggleOptimisticHeads) && q.toggleOptimisticHeads.join("|") === "steering=插队（2）|followUp=排队（2）"
      && q?.toggleBody?.id === "q1" && q?.toggleBody?.to?.kind === "followUp" && !("index" in (q?.toggleBody?.to ?? {}))
      && q?.toggleBody?.expectedVersion === 10
      && Array.isArray(q?.toggleFinal) && q.toggleFinal.join("|") === "steering:0:q2:B|steering:1:q3:C|followUp:0:q1:A|followUp:1:q4:X",
    err(q) || JSON.stringify({ opt: q?.toggleOptimistic, heads: q?.toggleOptimisticHeads, body: q?.toggleBody, final: q?.toggleFinal }),
  );
  add(
    "QR 附件按 id 重排：切 kind 后附件登记顺序跟随新 items（q2:BBB 在 q1:AAA 前，不丢不串台）",
    q?.attachAfterToggle === "q2:BBB,q1:AAA",
    err(q) || `attach=${q?.attachAfterToggle}`,
  );
  add(
    "QR 500 queue_rewrite_failed：回滚到操作前 + 失败 toast（已「不再提示」不再弹警告框）",
    Array.isArray(q?.before500) && Array.isArray(q?.after500) && q.after500.join("|") === q.before500.join("|")
      && q?.call500?.body?.expectedVersion === 11 && q?.call500?.body?.to?.index === 1
      && String(q?.toast500 ?? "").includes("调整排队顺序失败") && q?.warnAfterSuppressed === false,
    err(q) || JSON.stringify({ before500: q?.before500, after500: q?.after500, toast: q?.toast500, body: q?.call500?.body }),
  );
  add(
    "QR 409 无 error.data：回退 GET /queue 刷新权威快照",
    typeof q?.getUrl === "string" && q.getUrl === "/v1/sessions/sess-qr/queue"
      && Array.isArray(q?.rowsAfterGet) && q.rowsAfterGet.join("|") === "steering:0:q9:Z",
    err(q) || JSON.stringify({ getUrl: q?.getUrl, rows: q?.rowsAfterGet }),
  );
  add(
    "QR 400 invalid_queue_move（known:false 用 id）：回退 GET /queue 刷新权威快照 + 友好提示（复核 P2-4）",
    Number.isFinite(q?.getCallsBeforeInvalid) && Number.isFinite(q?.getCallsAfterInvalid)
      && q.getCallsAfterInvalid === q.getCallsBeforeInvalid + 1
      && Array.isArray(q?.rowsAfterInvalid) && q.rowsAfterInvalid.join("|") === "steering:0:q9:Z|steering:1:q11:V"
      && q?.toastInvalid === "队列已刷新，请重试",
    err(q) || JSON.stringify({ before: q?.getCallsBeforeInvalid, after: q?.getCallsAfterInvalid, rows: q?.rowsAfterInvalid, toast: q?.toastInvalid }),
  );
  add(
    "QR dequeueAll 作废 in-flight token：清空后迟到的 move 回包不改回队列（不闪回）",
    Array.isArray(q?.rowsAfterDequeue) && q.rowsAfterDequeue.length === 0
      && Array.isArray(q?.rowsAfterLateMove) && q.rowsAfterLateMove.length === 0
      && q?.lateMoveBody?.id === "q2" && q?.lateMoveBody?.expectedVersion === 14,
    err(q) || JSON.stringify({ deq: q?.rowsAfterDequeue, late: q?.rowsAfterLateMove, body: q?.lateMoveBody }),
  );
  return results;
}

// 场景 ALL-READ（web-mark-all-read-r1 B-9）：真 DOM 里未读绿点 → 真点 #btn-mark-all-read →
// readAt 更新（含 updatedAt 在未来时取 max(now, updatedAt)）、pihub.readAt 持久化、绿点消失、toast 出现。
const SCENARIO_ALL_READ = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    await import(modUrl("app.js"));
    const stateMod = await import(modUrl("state.js"));
    const drawerMod = await import(modUrl("drawer.js"));
    const raf = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const prev = {
      sessionId: stateMod.state.sessionId,
      sessions: stateMod.state.sessions,
      readAt: stateMod.state.readAt,
      raw: localStorage.getItem("pihub.readAt"),
    };
    const drawer = document.getElementById("drawer");
    const wasHidden = drawer ? drawer.hidden : true;
    if (drawer) drawer.hidden = false;
    const now = Date.now();
    const future = now + 60000;
    stateMod.state.sessions = [
      { id: "allread-a", cwd: "/w/allread", name: "未读 A", preview: "x", updatedAt: new Date(future).toISOString(), live: false, status: "idle", lastStatus: "done" },
      { id: "allread-b", cwd: "/w/allread2", name: "未读 B", preview: "y", updatedAt: new Date(now - 1000).toISOString(), live: false, status: "idle", lastStatus: "done" },
    ];
    stateMod.state.readAt = { "keep-old": 7 };
    stateMod.state.sessionId = "someone-else";
    drawerMod.renderDrawer();
    await raf();
    const beforeDots = document.querySelectorAll("#session-list .group-live.unread").length;
    const beforeUnreadRows = document.querySelectorAll("#session-list .session-item.unread").length;
    const toast = document.getElementById("toast");
    if (toast) { toast.hidden = true; toast.textContent = ""; }
    const btn = document.getElementById("btn-mark-all-read");
    const buttonPresent = Boolean(btn);
    const buttonLabel = btn ? btn.getAttribute("aria-label") : null;
    if (btn) btn.click();
    await raf();
    const afterDots = document.querySelectorAll("#session-list .group-live.unread").length;
    const afterUnreadRows = document.querySelectorAll("#session-list .session-item.unread").length;
    let stored = {};
    try { stored = JSON.parse(localStorage.getItem("pihub.readAt") || "{}"); } catch {}
    const readAt = stateMod.state.readAt;
    const result = {
      __ar: "allread",
      now, future,
      beforeDots, beforeUnreadRows, afterDots, afterUnreadRows,
      buttonPresent, buttonLabel,
      readAtA: readAt["allread-a"] ?? null,
      readAtB: readAt["allread-b"] ?? null,
      keepOld: readAt["keep-old"] ?? null,
      storedA: stored["allread-a"] ?? null,
      storedKeepOld: stored["keep-old"] ?? null,
      toastText: toast ? toast.textContent : "",
      toastVisible: toast ? !toast.hidden : false,
      errs: (window.__errs || []).length,
    };
    stateMod.state.sessions = prev.sessions;
    stateMod.state.readAt = prev.readAt;
    stateMod.state.sessionId = prev.sessionId;
    drawerMod.renderDrawer();
    if (drawer) drawer.hidden = wasHidden;
    if (prev.raw === null) localStorage.removeItem("pihub.readAt");
    else localStorage.setItem("pihub.readAt", prev.raw);
    return result;
  } catch (e) { return { __ar: "allread", thrown: String((e && e.stack) || e) }; }
})()`;

// ------------------------------------------------- 场景 P（web-scroll-top-jitter-r1）
//
// 用户 2026-12-20 截图：「加载更早（144/146）」贴顶时上翻抽搐/卡顿。真 DOM 复现三条根因：
// R-A 锚点在 await 前采（等待期间上滑被拉回）、R-B 每次翻页整屏重建、R-C 600px 触发区无方向/冷却/防抖。
// 夹具：30 条已载入 + total=300 + hasMore；mock `/history` 延迟 150ms 返回 30 条更早消息；marks=[]。
const SCENARIO_P_SETUP = `(async () => {
  ${MODULE_URL_HELPER}
  const mb = await import(modUrl("model-blocks.js"));
  const messages = await import(modUrl("messages.js"));
  const timeline = await import(modUrl("timeline.js"));
  const { state } = await import(modUrl("state.js"));
  const box = document.getElementById("messages");
  const shortText = (label) => label + " 一行正文";
  const cur = [];
  for (let i = 0; i < 30; i += 1) {
    if (i % 2 === 0) cur.push({ role: "user", entryId: "p-cur-u" + i, text: "现有第 " + i + " 问", ts: 1000 + i });
    else cur.push({ role: "assistant", entryId: "p-cur-a" + i, ts: 1000 + i, blocks: [{ type: "text", index: 0, text: shortText("现有汇报" + i) }] });
  }
  state.sessionId = "p-render-session";
  state.marks = [];
  state.streaming = false;
  state.pinned = true;
  state.historyRaw = cur;
  state.historyTotal = 300;
  state.historyNextBefore = "p-cur-u0";
  state.historyHasMore = true;
  state.historyLoadingOlder = false;
  state.items = mb.historyToItems(cur);
  state.lastScrollTop = 0;
  messages.renderMessages({ keepScroll: true });
  const realFetch = window.fetch.bind(window);
  window.__p = { mb, messages, timeline, state, box, reqs: 0, pages: 0, probes: [] };
  window.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes("/v1/sessions/p-render-session/history")) {
      window.__p.reqs += 1;
      const page = window.__p.pages;
      window.__p.pages += 1;
      const older = [];
      for (let i = 0; i < 30; i += 1) {
        if (i % 2 === 0) older.push({ role: "user", entryId: "p-old-" + page + "-u" + i, text: "更早第 " + page + "-" + i + " 问", ts: 10 + i });
        else older.push({ role: "assistant", entryId: "p-old-" + page + "-a" + i, ts: 10 + i, blocks: [{ type: "text", index: 0, text: shortText("更早汇报" + page + "-" + i) }] });
      }
      await new Promise((r) => setTimeout(r, 150));
      return new Response(JSON.stringify({ messages: older, total: 300, hasOlder: true, nextBefore: "p-old-cursor-" + page }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return realFetch(url, opts);
  };
  window.__p.observer = new MutationObserver((records) => {
    for (const r of records) window.__p.probes.push({ removed: r.removedNodes.length, added: r.addedNodes.length });
  });
  window.__p.observer.observe(box, { childList: true });
  await new Promise((r) => requestAnimationFrame(r));
  return {
    __p: "setup",
    itemCount: state.items.length,
    scrollHeight: Math.round(box.scrollHeight),
    clientHeight: Math.round(box.clientHeight),
    probeId: state.items[10]?.entryId ?? null,
  };
})()`;

/** 场景 P T1/T2/T3：上翻触发（防抖 100ms）→ 请求在飞时继续上滑到顶 → 回包后量回拉/级联/节点保持。 */
const SCENARIO_P_T1 = `(async () => {
  const { state, box, probes } = window.__p;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const raf = () => new Promise((r) => requestAnimationFrame(r));
  const probeItem = state.items[10];
  const probeEl = probeItem.el;
  const probeId = probeItem.entryId;
  const reqBase = window.__p.reqs;
  probes.length = 0;
  // 用户从 800 上翻到 100（向上滚、进入阈值 120）⇒ 防抖 100ms 后发第 1 次请求
  box.scrollTop = 800;
  state.lastScrollTop = 800;
  box.dispatchEvent(new Event("scroll"));
  await wait(50);
  box.scrollTop = 100;
  state.lastScrollTop = 800;
  box.dispatchEvent(new Event("scroll"));
  await wait(150);
  const inflight = { reqs: window.__p.reqs - reqBase, loading: state.historyLoadingOlder };
  // 请求在飞时用户继续上滑到顶（0）：旧实现会把这 100px 拉回
  box.scrollTop = 0;
  state.lastScrollTop = 100;
  box.dispatchEvent(new Event("scroll"));
  await wait(50);
  const boxRect = box.getBoundingClientRect();
  const victim = state.items.find((it) => it.el && it.el.getBoundingClientRect().bottom > boxRect.top + 1) || state.items[0];
  const offsetBefore = victim.el.getBoundingClientRect().top - box.getBoundingClientRect().top;
  // 等回包（mock 150ms，此时已过 ~200ms）
  await wait(250);
  await raf();
  await raf();
  const afterEl = victim.entryId ? state.items.find((it) => it.entryId === victim.entryId)?.el : null;
  const offsetAfter = afterEl ? afterEl.getBoundingClientRect().top - box.getBoundingClientRect().top : 9999;
  const pullBack = Math.round(Math.abs(offsetAfter - offsetBefore) * 10) / 10;
  const probeAfter = state.items.find((it) => it.entryId === probeId);
  const t3 = {
    sameEl: probeAfter?.el === probeEl && probeEl.isConnected === true,
    removed: probes.reduce((n, p) => n + p.removed, 0),
    added: probes.reduce((n, p) => n + p.added, 0),
    total: state.items.length,
    entryIndexSize: window.__p.timeline.progress.entryIndex.size,
  };
  // T2：回包落地后等 500ms，期间派发几次程序化 scroll（top===prev，不构成向上）⇒ 不得级联新请求
  const reqAfterFirst = window.__p.reqs - reqBase;
  for (let i = 0; i < 3; i += 1) {
    state.lastScrollTop = box.scrollTop;
    box.dispatchEvent(new Event("scroll"));
    await wait(170);
  }
  const reqAfterIdle = window.__p.reqs - reqBase;
  return {
    __p: "t1",
    inflight,
    offsetBefore: Math.round(offsetBefore * 10) / 10,
    offsetAfter: Math.round(offsetAfter * 10) / 10,
    pullBack,
    scrollTop: Math.round(box.scrollTop),
    reqAfterFirst,
    reqAfterIdle,
    t3,
  };
})()`;

/** 场景 P T4：触发闸（程序化不触发 / top=500>120 不触发 / 向上滚到 top=120 触发 / 冷却内不触发）。 */
const SCENARIO_P_T4 = `(async () => {
  const { state, box } = window.__p;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await wait(500); // 等上一页冷却（400ms）过期
  const base = window.__p.reqs;
  // (a) 程序化滚动到 100（同步 lastScrollTop ⇒ top===prev）⇒ 不触发
  box.scrollTop = 100;
  state.lastScrollTop = box.scrollTop;
  box.dispatchEvent(new Event("scroll"));
  await wait(180);
  const afterProgrammatic = window.__p.reqs - base;
  // (b) 向上滚但 top=500 > 阈值 120 ⇒ 不触发
  box.scrollTop = 500;
  state.lastScrollTop = 800;
  box.dispatchEvent(new Event("scroll"));
  await wait(180);
  const afterHigh = window.__p.reqs - base;
  // (c) 向上滚到 top=120（阈值边界，含）⇒ 触发（100ms 防抖）
  box.scrollTop = 120;
  state.lastScrollTop = 500;
  box.dispatchEvent(new Event("scroll"));
  await wait(180);
  const afterBoundary = window.__p.reqs - base;
  // 等本页回包（mock 150ms）落地 + 冷却开始
  for (let i = 0; i < 20 && state.historyLoadingOlder; i += 1) await wait(50);
  await wait(30);
  // (d) 冷却内（finally 后 <400ms）向上滚到 60 ⇒ 不触发
  const coolBase = window.__p.reqs;
  box.scrollTop = 60;
  state.lastScrollTop = 300;
  box.dispatchEvent(new Event("scroll"));
  await wait(180);
  const afterCooldown = window.__p.reqs - coolBase;
  return { __p: "t4", afterProgrammatic, afterHigh, afterBoundary, afterCooldown, loading: state.historyLoadingOlder };
})()`;

/** 场景 P T5（S6 回归）：中点滚到 1500 点 `#btn-load-history` 手工加载 ⇒ 仍保锚（drift ≤2px、scrollTop += H）。 */
const SCENARIO_P_T5 = `(async () => {
  const { state, box, timeline } = window.__p;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await wait(450);
  box.scrollTop = 1500;
  state.lastScrollTop = 1500;
  await wait(120);
  const anchor = timeline.captureScrollAnchor();
  const beforeEl = anchor?.entryId ? state.items.find((it) => it.entryId === anchor.entryId)?.el : null;
  const base = beforeEl ? beforeEl.getBoundingClientRect().top : 0;
  const scrollBefore = Math.round(box.scrollTop);
  document.getElementById("btn-load-history").click();
  for (let i = 0; i < 30 && state.historyLoadingOlder; i += 1) await wait(50);
  await wait(120);
  await new Promise((r) => requestAnimationFrame(r));
  const afterEl = anchor?.entryId ? state.items.find((it) => it.entryId === anchor.entryId)?.el : null;
  const drift = afterEl && beforeEl ? Math.round((afterEl.getBoundingClientRect().top - base) * 10) / 10 : 999;
  return { __p: "t5", entryId: anchor?.entryId ?? null, drift, scrollMoved: Math.round(box.scrollTop) - scrollBefore, reqs: window.__p.reqs };
})()`;

const P_STEPS = [
  { viewport: { width: 1280, height: 800 } },
  SCENARIO_P_SETUP,
  SCENARIO_P_T1,
  SCENARIO_P_T4,
  SCENARIO_P_T5,
];

/** 场景 P 判据（web-scroll-top-jitter-r1 T1–T5）。 */
function prependRenderChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const steps = obs.steps ?? [];
  const by = (id) => steps.find((step) => step && step.__p === id) ?? null;
  const err = (v) => (v?.__error ? `页面求值异常：${v.__error}` : "");
  const setup = by("setup");
  const t1 = by("t1");
  const t4 = by("t4");
  const t5 = by("t5");
  add(
    "场景 P（夹具）：30 条已载入可滚 + historyHasMore=true（mock 分页延迟 150ms）",
    setup?.itemCount === 30 && typeof setup?.scrollHeight === "number"
      && setup.scrollHeight - setup.clientHeight > 1000 && Boolean(setup?.probeId),
    err(setup) || `items=${setup?.itemCount} scrollHeight=${setup?.scrollHeight} clientHeight=${setup?.clientHeight}`,
  );
  add(
    "场景 P（T1 回拉）：请求在飞时上滑到顶 ⇒ 回包后视口顶条目偏移不变（pullBack ≤ 2px；旧实现 ~100px）",
    t1?.inflight?.reqs === 1 && t1?.inflight?.loading === true
      && typeof t1?.pullBack === "number" && t1.pullBack <= 2,
    err(t1) || `inflight=${JSON.stringify(t1?.inflight)} offsetBefore=${t1?.offsetBefore} offsetAfter=${t1?.offsetAfter} pullBack=${t1?.pullBack}px scrollTop=${t1?.scrollTop}`,
  );
  add(
    "场景 P（T2 无级联）：一次上翻只发 1 次请求，回包后 500ms 内程序化 scroll 不再新增请求",
    t1?.reqAfterFirst === 1 && t1?.reqAfterIdle === 1,
    err(t1) || `reqAfterFirst=${t1?.reqAfterFirst} reqAfterIdle=${t1?.reqAfterIdle}`,
  );
  add(
    "场景 P（T3 增量 prepend）：既有消息节点保持（未整屏重建）、既有节点零移除、entryIndex 同步",
    t1?.t3?.sameEl === true && t1?.t3?.removed === 0 && t1?.t3?.added > 0
      && t1?.t3?.total === 60 && t1?.t3?.entryIndexSize === 60,
    err(t1) || `t3=${JSON.stringify(t1?.t3)}`,
  );
  add(
    "场景 P（T4 触发闸）：程序化不触发 / top=500 不触发 / 向上滚到 top=120 触发 / 冷却内不触发",
    t4?.afterProgrammatic === 0 && t4?.afterHigh === 0 && t4?.afterBoundary === 1 && t4?.afterCooldown === 0,
    err(t4) || `afterProgrammatic=${t4?.afterProgrammatic} afterHigh=${t4?.afterHigh} afterBoundary=${t4?.afterBoundary} afterCooldown=${t4?.afterCooldown}`,
  );
  add(
    "场景 P（T5 S6 回归）：滚到 1500 点「加载更早」手工加载仍保锚（漂移 ≤ 2px 且 scrollTop 增加 > 100）",
    Boolean(t5?.entryId) && Math.abs(t5?.drift ?? 999) <= 2 && t5?.scrollMoved > 100,
    err(t5) || `entryId=${t5?.entryId} drift=${t5?.drift}px scrollMoved=${t5?.scrollMoved}px reqs=${t5?.reqs}`,
  );
  return results;
}

// ------------------------------------------------- 场景 N5（user-todo-20261220-r2：每轮 5 键 icon / 用户气泡 icon）
// 真 DOM：历史 → renderMessages → 助手尾行 5 个按钮只有 SVG（无可见文字），保留 data-act/aria-label/title；
// 朗读态切 Stop 图标+aria+active；末轮空正文 rewind aria=撤回本轮；用户气泡 copy/rewind 走同一 icon 表。
const N5_HISTORY = [
  { role: "user", entryId: "n5-u1", text: "**第一问拖动选取文字**\n" + "后续正文".repeat(36) + "\n\n末段", ts: 1 },
  { role: "assistant", entryId: "n5-a1", model: "n5-model", ts: 2, usage: { totalTokens: 120, inputTokens: 80, outputTokens: 40 }, blocks: [{ type: "text", index: 0, text: "回答一" }] },
  { role: "user", entryId: "n5-u2", text: "第二问", ts: 3 },
  { role: "assistant", entryId: "n5-a2", model: "n5-model", ts: 4, blocks: [{ type: "text", index: 0, text: "" }] },
];
const SCENARIO_N5 = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    const messages = await import(modUrl("messages.js"));
    const mb = await import(modUrl("model-blocks.js"));
    const { state } = await import(modUrl("state.js"));
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    if (!document.getElementById("first-run").hidden) document.getElementById("first-run-close").click();
    (await import(modUrl("dialogs.js"))).closeDrawer();
    const history = ${JSON.stringify(N5_HISTORY)};
    state.sessionId = "n5-render-session";
    state.streaming = false;
    state.speakingItem = null;
    state.marks = [];
    state.items = mb.historyToItems(history);
    messages.renderMessages({ keepScroll: true });
    await wait(80);
    const rowInfo = (row) => ({
      acts: [...row.querySelectorAll("button")].map((b) => b.dataset.act),
      svgs: [...row.querySelectorAll("button")].map((b) => b.querySelectorAll("svg").length),
      texts: [...row.querySelectorAll("button")].map((b) => b.textContent.trim()),
      arias: [...row.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") || ""),
      titles: [...row.querySelectorAll("button")].map((b) => b.title || ""),
      hidden: [...row.querySelectorAll("button")].map((b) => b.hidden === true),
    });
    const actions = [...document.querySelectorAll("#messages .turn-actions")];
    const rows = actions.map(rowInfo);
    const userTools = [...document.querySelectorAll("#messages .msg.user .msg-tools")].map(rowInfo);
    const question = state.items[0].refs.bubble;
    question.scrollIntoView({ block: "center" });
    question.addEventListener("click", () => { question.dataset.clicked = "1"; }, { once: true });
    const firstRow = actions[0];
    const secondRow = actions[1];
    const firstReplyItem = state.items[1];
    const speakBefore = firstRow?.querySelector('[data-act="speak"]');
    const speakBeforeIcon = speakBefore?.querySelector("svg")?.outerHTML ?? "";
    state.speakingItem = firstReplyItem;
    messages.syncTurnActions();
    const speakOn = firstRow?.querySelector('[data-act="speak"]');
    const speakOnState = {
      aria: speakOn?.getAttribute("aria-label") || "",
      title: speakOn?.title || "",
      pressed: speakOn?.getAttribute("aria-pressed") || "",
      active: speakOn?.classList.contains("active") === true,
      icon: speakOn?.querySelector("svg")?.outerHTML ?? "",
    };
    state.speakingItem = null;
    messages.syncTurnActions();
    const speakOff = firstRow?.querySelector('[data-act="speak"]');
    const speakOffState = {
      aria: speakOff?.getAttribute("aria-label") || "",
      title: speakOff?.title || "",
      pressed: speakOff?.getAttribute("aria-pressed") || "",
      active: speakOff?.classList.contains("active") === true,
      icon: speakOff?.querySelector("svg")?.outerHTML ?? "",
    };
    const firstRev = firstRow?.querySelector('[data-act="rewind"]');
    const secondRev = secondRow?.querySelector('[data-act="rewind"]');
    return {
      __n5: true,
      rowCount: actions.length,
      rows,
      userTools,
      speakBeforeIcon,
      speakOnState,
      speakOffState,
      firstRevAria: firstRev?.getAttribute("aria-label") || "",
      firstRevTitle: firstRev?.title || "",
      secondRevAria: secondRev?.getAttribute("aria-label") || "",
      secondRevTitle: secondRev?.title || "",
    };
  } catch (err) {
    return { __error: String(err && err.stack ? err.stack : err) };
  }
})()`;

// 鼠标拖选结束时浏览器仍会派发 click；既要保住选区，也要验证真正单击后的行盒。
const N5_BUBBLE = `(() => {
  const bubble = document.querySelector("#messages .user-collapsible");
  const folded = () => bubble.classList.contains("user-collapsed");
  const selection = getSelection();
  const dragged = bubble.dataset.clicked === "1" && !folded() && selection.toString().length > 0;
  // 别处的选区不能阻止正常折叠。
  selection.selectAllChildren(document.querySelector("#messages .user > .bubble:not(.user-collapsible)"));
  if (!folded()) bubble.click();
  selection.removeAllRanges();
  const rect = bubble.getBoundingClientRect();
  const css = getComputedStyle(bubble);
  const contentHeight = rect.height - parseFloat(css.paddingBlockStart) - parseFloat(css.paddingBlockEnd)
    - parseFloat(css.borderBlockStartWidth) - parseFloat(css.borderBlockEndWidth);
  const range = document.createRange();
  range.selectNodeContents(bubble);
  const line = range.getClientRects()[0];
  const delta = line.top + line.height / 2 - (rect.top + rect.height / 2);
  const oneLine = folded() && bubble.innerText === "第一问拖动选取文字…"
    && Math.abs(contentHeight - parseFloat(css.lineHeight)) < 1 && Math.abs(delta) < 2;
  bubble.click();
  return { __n5Bubble: true, dragged, oneLine, contentHeight, delta, expanded: !folded() && bubble.innerText.includes("末段") };
})()`;

const N5_STEPS = [SCENARIO_N5, { pointerClick: "#messages .user-collapsible strong", dragBy: 42 }, N5_BUBBLE];

function n5RenderChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const r = (obs.steps ?? []).find((step) => step && step.__n5) ?? null;
  const err = (v) => (v?.__error ? `页面求值异常：${v.__error}` : "");
  const row0 = r?.rows?.[0] ?? null;
  const row1 = r?.rows?.[1] ?? null;
  add(
    "场景 N5（I1）：助手尾行 2 条 × 5 键同序（copy,speak,usage,fork,rewind），每键含 SVG 且无可见文字",
    r?.rowCount === 2 &&
      [row0, row1].every((row) => row?.acts?.join(",") === "copy,speak,usage,fork,rewind" &&
        Array.isArray(row.svgs) && row.svgs.length === 5 && row.svgs.every((n) => n === 1) &&
        Array.isArray(row.texts) && row.texts.length === 5 && row.texts.every((text) => text === "")),
    err(r) || `rows=${r?.rowCount} row0=${JSON.stringify(row0)} row1=${JSON.stringify(row1)}`,
  );
  add(
    "场景 N5（I2）：aria-label 为 zh 文案且 title 非空（第一轮 复制/朗读/用量/分叉/回滚）",
    row0?.arias?.join(",") === "复制,朗读,用量,分叉,回滚" &&
      Array.isArray(row0?.titles) && row0.titles.length === 5 && row0.titles.every((t) => t.trim().length > 0),
    err(r) || `arias=${JSON.stringify(row0?.arias)} titles=${JSON.stringify(row0?.titles)}`,
  );
  add(
    "场景 N5（I3）：末轮空正文 copy/speak/usage 隐藏、fork/rewind 可见；rewind aria=撤回本轮（图标仍在）",
    row1?.hidden?.join(",") === "true,true,true,false,false" &&
      row1?.arias?.[4] === "撤回本轮" && row1?.svgs?.[4] === 1 && row1?.texts?.[4] === "",
    err(r) || `hidden=${JSON.stringify(row1?.hidden)} aria4=${row1?.arias?.[4]} svg4=${row1?.svgs?.[4]}`,
  );
  add(
    "场景 N5（I4）：朗读态切 Stop 图标 + aria=停止 + aria-pressed=true + active；停止后还原",
    r?.speakOnState?.aria === "停止" && r?.speakOnState?.pressed === "true" && r?.speakOnState?.active === true &&
      r?.speakOnState?.icon !== r?.speakBeforeIcon &&
      r?.speakOnState?.title === "朗读 / 停止（浏览器 TTS）" &&
      r?.speakOffState?.aria === "朗读" && r?.speakOffState?.pressed === "false" && r?.speakOffState?.active === false &&
      r?.speakOffState?.icon === r?.speakBeforeIcon,
    err(r) || `on=${JSON.stringify(r?.speakOnState)} off=${JSON.stringify(r?.speakOffState)}`,
  );
  add(
    "场景 N5（I5）：用户气泡 2 个 icon 按钮 data-act=copy,rewind，无文字，aria/title=复制这条提问/修改",
    Array.isArray(r?.userTools) && r.userTools.length === 2 &&
      r.userTools.every((row) => row.acts.join(",") === "copy,rewind" && row.svgs.every((n) => n === 1) && row.texts.every((text) => text === "") && row.arias[0] === "复制这条提问" && row.arias[1] === "修改" && row.titles[0] === "复制这条提问" && row.titles[1] === "修改"),
    err(r) || JSON.stringify(r?.userTools ?? null),
  );
  add(
    "场景 N5（I6）：历史轮 rewind aria=回滚+title 同会话回滚；末轮 title=撤回这一轮",
    r?.firstRevAria === "回滚" && String(r?.firstRevTitle).includes("同会话回滚") &&
      r?.secondRevAria === "撤回本轮" && String(r?.secondRevTitle).includes("撤回这一轮"),
    err(r) || `first=${r?.firstRevAria}/「${r?.firstRevTitle}」 second=${r?.secondRevAria}/「${r?.secondRevTitle}」`,
  );
  const bubble = obs.steps.find((step) => step?.__n5Bubble);
  add("场景 N5（I7）：鼠标拖选用户发言后保留选区、不折叠", bubble?.dragged, JSON.stringify(bubble));
  add("场景 N5（I8）：单击折叠仅占完整一行、首行居中，再点恢复全文", bubble?.oneLine && bubble.expanded, JSON.stringify(bubble));
  return results;
}

// ------------------------------------------------- 场景 RW（rewind-any-point-r1 N6：回退到任意点位选择器 + 直达）
// 真 DOM：mock /entries → 打开选择器（分组/当前 leaf/warning/旧分支开关）→ 点选 → 二次确认 →
// POST /command {text:"/tree <entryId>"}（不是 /fork）+ /history 重拉；坏网络保留弹层；右键 assistant
// 「回退到此处」直达；系统条显示「系统消息」；流式中先 abort+settled 再 /tree；旧分支开关可见可选。
const SCENARIO_RW_SETUP = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    const mb = await import(modUrl("model-blocks.js"));
    const messages = await import(modUrl("messages.js"));
    const { state } = await import(modUrl("state.js"));
    const actions = await import(modUrl("actions.js"));
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const entries = [
      { id: "u1", parentId: null, type: "message", message: { role: "user", content: [{ type: "text", text: "第一问" }] } },
      { id: "sys", parentId: "u1", type: "message", message: { role: "user", content: [{ type: "text", text: "【pi:subagent:done】子代理完成" }] } },
      { id: "a2", parentId: "sys", type: "message", message: { role: "assistant", content: [{ type: "text", text: "回答一" }] } },
      { id: "u3", parentId: "a2", type: "message", message: { role: "user", content: [{ type: "text", text: "第二问 **粗体**" }] } },
      { id: "a3", parentId: "u3", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "bash" }] } },
      { id: "tr1", parentId: "a3", type: "message", message: { role: "toolResult", toolCallId: "call-1", toolName: "bash", content: [{ type: "text", text: "ok" }] } },
      { id: "a4", parentId: "tr1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "完成" }] } },
    ];
    const history = [
      { role: "user", entryId: "u1", text: "第一问", ts: 1 },
      { role: "user", entryId: "sys", text: "【pi:subagent:done】子代理完成", ts: 1.5 },
      { role: "assistant", entryId: "a2", model: "rw-model", ts: 2, blocks: [{ type: "thinking", index: 0, text: "思考一" }, { type: "text", index: 1, text: "回答一" }] },
      { role: "user", entryId: "u3", text: "第二问 **粗体**", ts: 3 },
      { role: "assistant", entryId: "a3", model: "rw-model", ts: 4, blocks: [{ type: "thinking", index: 0, text: "思考二" }, { type: "toolCall", index: 1, id: "call-1", name: "bash", args: { command: "ls" } }] },
      { role: "toolResult", entryId: "tr1", toolCallId: "call-1", toolName: "bash", text: "ok", ts: 4.5 },
      { role: "assistant", entryId: "a4", model: "rw-model", ts: 5, blocks: [{ type: "thinking", index: 0, text: "思考三" }, { type: "text", index: 1, text: "完成" }] },
      { role: "custom", entryId: "cm1", ts: 5.5, text: "注入上下文" },
      { role: "user", entryId: "u5", text: "旧会话问题", ts: 6 },
      { role: "assistant", ts: 7, blocks: [{ type: "thinking", index: 0, text: "未落盘思考" }, { type: "text", index: 1, text: "旧会话回答" }] },
    ];
    const prev = {
      fetch: window.fetch, sessionId: state.sessionId, draftKey: state.draftKey, session: state.session,
      sessions: state.sessions, liveSessions: state.liveSessions, streaming: state.streaming,
      peeking: state.peeking, attachReadOnly: state.attachReadOnly, attachRewind: state.attachRewind,
      items: state.items.slice(), historyRaw: state.historyRaw, historyTotal: state.historyTotal,
      replayFloorMs: state.replayFloorMs,
    };
    const calls = [];
    window.__rw = { entries, history, calls, failCommand: false, prev, actions };
    state.sessionId = "rw-s";
    state.draftKey = "rw-s";
    state.session = { id: "rw-s", cwd: "/work" };
    state.sessions = [{ id: "rw-s", cwd: "/work", live: true }];
    state.liveSessions = [{ id: "rw-s", cwd: "/work" }];
    state.streaming = false; state.peeking = false; state.attachReadOnly = false; state.attachRewind = false;
    state.historyRaw = history; state.historyTotal = history.length; state.replayFloorMs = 0;
    state.items = mb.historyToItems(history);
    messages.renderMessages({ keepScroll: false });
    const jsonRes = (status, payload) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(payload) });
    window.fetch = async (input, init = {}) => {
      const url = String(typeof input === "string" ? input : (input && input.url) || "");
      const method = String((init && init.method) || "GET").toUpperCase();
      let body = null;
      if (init && init.body) { try { body = JSON.parse(String(init.body)); } catch { body = null; } }
      calls.push({ url, method, body });
      if (url.endsWith("/v1/sessions/rw-s/entries")) return jsonRes(200, ${JSON.stringify(treeSnapshot())});
      if (url.indexOf("/v1/sessions/rw-s/abort") >= 0) {
        setTimeout(() => { state.streaming = false; window.__rw.actions?.notifyStreamSettled?.(); }, 0);
        return jsonRes(200, { ok: true });
      }
      if (url.indexOf("/v1/sessions/rw-s/command") >= 0) {
        if (window.__rw.failCommand) return jsonRes(500, { error: { code: "boom", message: "mock rewind failed", hint: "回滚被拒" } });
        return jsonRes(200, { ok: true, command: "tree", entryId: body && body.text ? String(body.text).replace("/tree ", "") : "", text: null, leafId: null, message: "已回退" });
      }
      if (url.indexOf("/v1/sessions/rw-s/history") >= 0) return jsonRes(200, { messages: history, total: history.length, nextBefore: null });
      if (url.indexOf("/v1/sessions/rw-s/compact") >= 0) return jsonRes(200, { ok: true });
      if (url.indexOf("/stats") >= 0) return jsonRes(200, { stats: null });
      if (url.indexOf("/marks") >= 0) return jsonRes(200, { marks: [], truncated: false });
      if (url.indexOf("/v1/sessions") >= 0) return jsonRes(200, { sessions: [], total: 0 });
      if (url.indexOf("/v1/workspaces") >= 0) return jsonRes(200, { workspaces: [], total: 0 });
      return jsonRes(200, {});
    };
    await wait(80);
    return { __rw: "setup", entries: entries.length, items: state.items.length, oldPickerAbsent: document.getElementById("rewind-picker") === null };
  } catch (e) { return { __rw: "setup", __error: String((e && e.stack) || e) }; }
})()`;

const RW_HELPERS = `
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitFor = async (cond, ms = 2000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (cond()) return true; await wait(20); } return false; };
    const $ = (id) => document.getElementById(id);
    const { state } = await import(modUrl("state.js"));
    const calls = window.__rw.calls;
    const itemBy = (id) => state.items.find((it) => it.entryId === id);
    const openMenuOnEl = async (el) => {
      el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 220 }));
      await wait(40);
      const menu = $("ctx-menu");
      return {
        open: Boolean(menu && !menu.hidden),
        acts: menu ? [...menu.querySelectorAll("[data-act]")].map((b) => b.dataset.act) : [],
        here: Boolean(menu && menu.querySelector('[data-act="rewindHere"]')),
        label: menu?.querySelector('[data-act="rewindHere"]')?.textContent ?? "",
        missing: menu?.querySelector('[data-act="rewindHere"]')?.dataset.missingEntry === "1",
        title: menu?.querySelector('[data-act="rewindHere"]')?.title ?? "",
      };
    };
    const closeMenu = async () => {
      document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
      await wait(20);
    };
    const confirmState = () => {
      const dlg = $("confirm-dialog");
      return { open: Boolean(dlg), text: dlg?.textContent ?? "", ok: Boolean(dlg?.querySelector('[data-confirm-act="ok"]')), cancel: Boolean(dlg?.querySelector('[data-confirm-act="cancel"]')) };
    };
    const clickConfirm = (act) => {
      const btn = $("confirm-dialog")?.querySelector('[data-confirm-act="' + act + '"]');
      if (btn) btn.click();
    };
`;

const SCENARIO_RW1 = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    ${RW_HELPERS}
    const RP = await import(modUrl("rewind-points.js"));
    const pts = RP.rewindPoints(window.__rw.entries, "a4").points;
    const a3 = pts.find((p) => p.entryId === "a3");
    const item = itemBy("a2");
    const menu = await openMenuOnEl(item.el);
    const base = calls.length;
    $("ctx-menu")?.querySelector('[data-act="rewindHere"]')?.click();
    await wait(60);
    const confirm = confirmState();
    clickConfirm("ok");
    await waitFor(() => calls.slice(base).some((c) => c.method === "POST" && c.url.indexOf("/v1/sessions/rw-s/command") >= 0));
    await waitFor(() => $("confirm-dialog") === null);
    await wait(80);
    const cmd = calls.slice(base).find((c) => c.method === "POST" && c.url.indexOf("/v1/sessions/rw-s/command") >= 0) ?? null;
    const out = {
      __rw: "rw1", warning: a3?.warning ?? "", menuActs: menu.acts, menuHere: menu.here, confirm,
      cmdBody: cmd ? cmd.body : null,
      forkCalls: calls.slice(base).filter((c) => c.url.indexOf("/fork") >= 0).length,
      historyCalls: calls.slice(base).filter((c) => c.url.indexOf("/history") >= 0).length,
      toast: $("toast").textContent, confirmClosed: $("confirm-dialog") === null,
    };
    const base2 = calls.length;
    await openMenuOnEl(itemBy("a4").el);
    $("ctx-menu")?.querySelector('[data-act="rewindHere"]')?.click();
    await wait(40);
    const cancelShown = Boolean($("confirm-dialog"));
    clickConfirm("cancel");
    await wait(60);
    out.cancel = { shown: cancelShown, newCmds: calls.slice(base2).filter((c) => c.method === "POST" && c.url.indexOf("/command") >= 0).length };
    window.__rw.failCommand = true;
    const base3 = calls.length;
    await openMenuOnEl(itemBy("a2").el);
    $("ctx-menu")?.querySelector('[data-act="rewindHere"]')?.click();
    await wait(40);
    clickConfirm("ok");
    await waitFor(() => $("error-banner")?.hidden === false);
    await wait(40);
    out.badErr = {
      bannerShown: $("error-banner")?.hidden === false, bannerText: $("error-banner")?.textContent ?? "",
      confirmClosed: $("confirm-dialog") === null,
      cmds: calls.slice(base3).filter((c) => c.method === "POST" && c.url.indexOf("/command") >= 0).length,
    };
    window.__rw.failCommand = false;
    return out;
  } catch (e) { return { __rw: "rw1", __error: String((e && e.stack) || e) }; }
})()`;

const SCENARIO_RW2 = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    ${RW_HELPERS}
    const item = itemBy("a4");
    const inlineBefore = Boolean(item.el.querySelector(".msg-inline-edit"));
    const menu = await openMenuOnEl(item.el);
    const base = calls.length;
    $("ctx-menu")?.querySelector('[data-act="rewindHere"]')?.click();
    await wait(50);
    const confirm = confirmState();
    clickConfirm("ok");
    await waitFor(() => calls.slice(base).some((c) => c.method === "POST" && c.url.indexOf("/command") >= 0));
    await waitFor(() => $("confirm-dialog") === null);
    await wait(80);
    const cmd = calls.slice(base).find((c) => c.method === "POST" && c.url.indexOf("/command") >= 0) ?? null;
    return {
      __rw: "rw2", hasEl: Boolean(item.el), itemEntryId: item.entryId, menuActs: menu.acts, hereFound: menu.here, hereLabel: menu.label,
      confirmShown: confirm.open, confirmEntryOk: confirm.ok, inlineEditorBefore: inlineBefore,
      cmdBody: cmd ? cmd.body : null,
      forkCalls: calls.slice(base).filter((c) => c.url.indexOf("/fork") >= 0).length,
      promptCalls: calls.slice(base).filter((c) => c.url.indexOf("/prompt") >= 0).length,
      inlineEditorAfter: Boolean(item.el.querySelector(".msg-inline-edit")), confirmClosed: $("confirm-dialog") === null,
    };
  } catch (e) { return { __rw: "rw2", __error: String((e && e.stack) || e) }; }
})()`;

const SCENARIO_RW3 = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    ${RW_HELPERS}
    const RE = await import(modUrl("rewind-entry.js"));
    const sysItem = itemBy("sys");
    const sysInfo = RE.rewindTargetOfItem(sysItem);
    const menu = await openMenuOnEl(sysItem.el);
    const base = calls.length;
    $("ctx-menu")?.querySelector('[data-act="rewindHere"]')?.click();
    await wait(50);
    const confirm = confirmState();
    clickConfirm("ok");
    await waitFor(() => calls.slice(base).some((c) => c.method === "POST" && c.url.indexOf("/command") >= 0));
    await waitFor(() => $("confirm-dialog") === null);
    await wait(80);
    const cmd = calls.slice(base).find((c) => c.method === "POST" && c.url.indexOf("/command") >= 0) ?? null;
    return {
      __rw: "rw3", sysInfo, menuHere: menu.here, confirmText: confirm.text, cmdBody: cmd ? cmd.body : null,
      forkCalls: calls.slice(base).filter((c) => c.url.indexOf("/fork") >= 0).length, confirmClosed: $("confirm-dialog") === null,
    };
  } catch (e) { return { __rw: "rw3", __error: String((e && e.stack) || e) }; }
})()`;

const SCENARIO_RW4 = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    ${RW_HELPERS}
    state.streaming = true;
    const base = calls.length;
    await openMenuOnEl(itemBy("a2").el);
    $("ctx-menu")?.querySelector('[data-act="rewindHere"]')?.click();
    await wait(50);
    const confirmShown = Boolean($("confirm-dialog"));
    const beforeConfirm = calls.slice(base).filter((c) => c.method === "POST").length;
    clickConfirm("ok");
    await waitFor(() => calls.slice(base).some((c) => c.method === "POST" && c.url.indexOf("/command") >= 0), 2500);
    await waitFor(() => $("confirm-dialog") === null);
    await wait(60);
    const slice = calls.slice(base);
    const abortIdx = slice.findIndex((c) => c.method === "POST" && c.url.indexOf("/abort") >= 0);
    const cmdIdx = slice.findIndex((c) => c.method === "POST" && c.url.indexOf("/command") >= 0);
    const histIdx = slice.findIndex((c) => c.url.indexOf("/history") >= 0);
    const out = {
      __rw: "rw4", confirmShown, beforeConfirm, toast: $("toast").textContent,
      abortFetches: slice.filter((c) => c.method === "POST" && c.url.indexOf("/abort") >= 0).length,
      cmdFetches: slice.filter((c) => c.method === "POST" && c.url.indexOf("/command") >= 0).length,
      histFetches: slice.filter((c) => c.url.indexOf("/history") >= 0).length,
      orderOk: abortIdx >= 0 && cmdIdx > abortIdx && histIdx > cmdIdx,
      confirmClosed: $("confirm-dialog") === null,
    };
    state.streaming = false;
    return out;
  } catch (e) { return { __rw: "rw4", __error: String((e && e.stack) || e) }; }
})()`;

const SCENARIO_RW5 = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    ${RW_HELPERS}
    const item = itemBy("u3");
    const menu = await openMenuOnEl(item.el);
    const beforeInline = Boolean(item.el.querySelector(".msg-inline-edit"));
    const base = calls.length;
    $("ctx-menu")?.querySelector('[data-act="rewindHere"]')?.click();
    await wait(50);
    const confirm = confirmState();
    clickConfirm("ok");
    await waitFor(() => calls.slice(base).some((c) => c.method === "POST" && c.url.indexOf("/command") >= 0));
    await waitFor(() => $("confirm-dialog") === null);
    await wait(80);
    const cmd = calls.slice(base).find((c) => c.method === "POST" && c.url.indexOf("/command") >= 0) ?? null;
    return {
      __rw: "rw5", menuActs: menu.acts, menuHere: menu.here, confirmText: confirm.text, cmdBody: cmd ? cmd.body : null,
      noInlineBefore: !beforeInline, noInlineAfter: !item.el.querySelector(".msg-inline-edit"),
      hasSelectTurn: menu.acts.includes("selectTurn"), hasSelectTextBrowser: menu.acts.includes("selectText"),
      forkCalls: calls.slice(base).filter((c) => c.url.indexOf("/fork") >= 0).length,
    };
  } catch (e) { return { __rw: "rw5", __error: String((e && e.stack) || e) }; }
})()`;

const SCENARIO_RW6 = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    ${RW_HELPERS}
    const thinkBlocks = [...document.querySelectorAll(".thinking-block")];
    const toolCards = [...document.querySelectorAll(".tool-card")];
    const think4 = thinkBlocks.find((el) => el.dataset.rewindOwner === "a4");
    const thinkNoEntry = thinkBlocks.find((el) => el.dataset.rewindOwner === "");
    const tool1 = toolCards.find((el) => el.dataset.rewindOwner === "a3");
    const userEl = itemBy("u3")?.el;
    const sysEl = itemBy("sys")?.el;
    const customEl = itemBy("cm1")?.el;
    const out = { __rw: "rw6", thinkDatasets: thinkBlocks.map((el) => el.dataset.rewindOwner), toolDatasets: toolCards.map((el) => el.dataset.rewindOwner) };
    const rThink = { found: Boolean(think4), dataset: think4?.dataset.rewindOwner ?? "", hostEntry: think4?.closest(".msg") ? (state.items.find((it) => it.el === think4.closest(".msg"))?.entryId ?? "") : "" };
    if (think4) {
      rThink.menu = await openMenuOnEl(think4);
      $("ctx-menu")?.querySelector('[data-act="rewindHere"]')?.click();
      await wait(50);
      const c = confirmState();
      rThink.confirmShown = c.open; rThink.confirmText = c.text;
      clickConfirm("cancel");
      await wait(40);
    }
    out.rThink = rThink;
    const rTool = { found: Boolean(tool1), dataset: tool1?.dataset.rewindOwner ?? "" };
    if (tool1) { rTool.menu = await openMenuOnEl(tool1); await closeMenu(); rTool.closed = $("ctx-menu")?.hidden !== false; }
    out.rTool = rTool;
    const rUser = { found: Boolean(userEl) };
    if (userEl) { rUser.menu = await openMenuOnEl(userEl); await closeMenu(); }
    out.rUser = rUser;
    const rSys = { found: Boolean(sysEl) };
    if (sysEl) {
      rSys.menu = await openMenuOnEl(sysEl);
      $("ctx-menu")?.querySelector('[data-act="rewindHere"]')?.click();
      await wait(40); rSys.confirmText = confirmState().text;
      clickConfirm("cancel"); await wait(30);
    }
    out.rSys = rSys;
    const rCustom = { found: Boolean(customEl) };
    if (customEl) {
      rCustom.menu = await openMenuOnEl(customEl);
      $("ctx-menu")?.querySelector('[data-act="rewindHere"]')?.click();
      await wait(40); rCustom.confirmText = confirmState().text;
      clickConfirm("cancel"); await wait(30);
    }
    out.rCustom = rCustom;
    const rMissing = { found: Boolean(thinkNoEntry) };
    const cmdBefore = calls.filter((c) => c.method === "POST" && c.url.indexOf("/command") >= 0).length;
    if (thinkNoEntry) {
      rMissing.menu = await openMenuOnEl(thinkNoEntry);
      $("ctx-menu")?.querySelector('[data-act="rewindHere"]')?.click();
      await wait(50);
      rMissing.toast = $("toast").textContent;
      rMissing.confirmOpen = Boolean($("confirm-dialog"));
      rMissing.newCommands = calls.filter((c) => c.method === "POST" && c.url.indexOf("/command") >= 0).length - cmdBefore;
    }
    out.rMissing = rMissing;
    return out;
  } catch (e) { return { __rw: "rw6", __error: String((e && e.stack) || e) }; }
})()`;

const SCENARIO_RW7 = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    ${RW_HELPERS}
    const picker = await import(modUrl("rewind-picker.js"));
    state.peeking = true; state.attachReadOnly = false;
    const baseIdle = calls.length;
    const idle = picker.confirmRewindEntry("a2", { itemKind: "assistant" });
    await wait(40);
    const idleConfirm = confirmState();
    clickConfirm("cancel"); await wait(40);
    const idleNoCmd = calls.slice(baseIdle).filter((c) => c.method === "POST").length;
    state.attachReadOnly = true;
    const attach = picker.confirmRewindEntry("a2", { itemKind: "assistant" });
    await wait(40);
    const attachBlocked = { confirmButtonShown: Boolean($("confirm-dialog")), toast: $("toast").textContent, cmds: calls.slice(baseIdle).filter((c) => c.method === "POST").length };
    state.attachReadOnly = false;
    return { __rw: "rw7", idle, idleConfirm, idleNoCmd, attach, attachBlocked, oldPickerAbsent: $("rewind-picker") === null };
  } catch (e) { return { __rw: "rw7", __error: String((e && e.stack) || e) }; }
})()`;

const SCENARIO_RW8 = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    ${RW_HELPERS}
    const model = await import(modUrl("model.js"));
    const picker = await import(modUrl("rewind-picker.js"));
    const owner = { pid: 9, alive: true, mode: "owner" };
    const okPeek = model.peekState({ live: false, viewer: owner, session: { id: "rw-s", relay: { connected: true, ops: ["rewind"] } } });
    state.peeking = !okPeek.follow; state.attachReadOnly = okPeek.attachReadOnly; state.attachRewind = okPeek.attachRewind; state.streaming = false;
    const baseOk = calls.length;
    const okAction = picker.confirmRewindEntry("a2", { itemKind: "assistant" });
    await wait(40);
    const okConfirm = confirmState();
    clickConfirm("ok");
    await waitFor(() => calls.slice(baseOk).some((c) => c.method === "POST" && c.url.indexOf("/v1/sessions/rw-s/command") >= 0));
    await waitFor(() => $("confirm-dialog") === null);
    await wait(60);
    const okCmd = calls.slice(baseOk).find((c) => c.method === "POST" && c.url.indexOf("/v1/sessions/rw-s/command") >= 0) ?? null;
    const okResult = {
      peek: { attachReadOnly: okPeek.attachReadOnly, attachRewind: okPeek.attachRewind, relayRewind: okPeek.attachRelay?.rewind, note: okPeek.note },
      action: okAction.action, confirmShown: okConfirm.open, cmdBody: okCmd ? okCmd.body : null, confirmClosed: $("confirm-dialog") === null,
    };
    const oldPeek = model.peekState({ live: false, viewer: owner });
    state.attachReadOnly = oldPeek.attachReadOnly; state.attachRewind = oldPeek.attachRewind;
    const baseOld = calls.length;
    const oldBlocked = picker.confirmRewindEntry("a2", { itemKind: "assistant" });
    await wait(40);
    const oldResult = {
      attachReadOnly: oldPeek.attachReadOnly, attachRewind: oldPeek.attachRewind, action: oldBlocked.action,
      message: oldBlocked.message ?? "", toast: $("toast").textContent,
      newCmds: calls.slice(baseOld).filter((c) => c.method === "POST" && c.url.indexOf("/command") >= 0).length,
      confirmOpen: Boolean($("confirm-dialog")),
    };
    const otherPeek = model.peekState({ live: false, viewer: owner, session: { relay: { connected: true, ops: ["other"] } } });
    state.attachReadOnly = otherPeek.attachReadOnly; state.attachRewind = otherPeek.attachRewind;
    const otherBlocked = picker.confirmRewindEntry("a2", { itemKind: "assistant" });
    const badPeek = model.peekState({ live: false, viewer: owner, session: { relay: { connected: "true", ops: "rewind" } } });
    const otherResult = {
      attachReadOnly: otherPeek.attachReadOnly, attachRewind: otherPeek.attachRewind, action: otherBlocked.action,
      message: otherBlocked.message ?? "", badAttachReadOnly: badPeek.attachReadOnly, badAttachRewind: badPeek.attachRewind, badRelay: badPeek.attachRelay,
    };
    state.streaming = true; state.attachReadOnly = okPeek.attachReadOnly; state.attachRewind = okPeek.attachRewind;
    const streamed = picker.confirmRewindEntry("a2", { itemKind: "assistant" });
    await wait(40);
    const streamConfirmOpen = Boolean($("confirm-dialog"));
    if (streamConfirmOpen) clickConfirm("cancel");
    await wait(30);
    state.streaming = false; state.peeking = window.__rw.prev.peeking; state.attachReadOnly = window.__rw.prev.attachReadOnly; state.attachRewind = false;
    return { __rw: "rw8", okResult, oldResult, otherResult, streamAction: streamed.action, streamMessage: streamed.message ?? "", streamConfirmOpen };
  } catch (e) { return { __rw: "rw8", __error: String((e && e.stack) || e) }; }
})()`;

const SCENARIO_MM = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    ${RW_HELPERS}
    const html = document.documentElement;
    html.classList.remove("pihub-shell");
    const browserMenu = await openMenuOnEl(itemBy("u3").el);
    await closeMenu();
    html.classList.add("pihub-shell");
    await wait(100);
    const shellMenu = await openMenuOnEl(itemBy("u3").el);
    const rawText = itemBy("u3")?.text ?? "";
    $("ctx-menu")?.querySelector('[data-act="selectText"]')?.click();
    await wait(60);
    const modal = $("select-text-modal");
    const body = $("select-text-body");
    const style = body ? getComputedStyle(body) : null;
    const select = {
      menuActs: shellMenu.acts,
      modalOpen: Boolean(modal && !modal.hidden),
      modalTag: modal?.tagName ?? "",
      bodyText: body?.textContent ?? "", rawText,
      hasRenderedStrong: Boolean(body?.querySelector && body.querySelector("strong")),
      userSelect: style ? (style.userSelect || style.webkitUserSelect || "") : "",
      touchCallout: style ? (style.webkitTouchCallout || "") : "",
      copyBtn: Boolean($("select-text-copy")), closeBtn: Boolean($("select-text-close")),
    };
    $("select-text-close")?.click();
    await wait(40);
    select.closed = modal?.hidden === true;
    await openMenuOnEl(itemBy("u3").el);
    $("ctx-menu")?.querySelector('[data-act="selectTurn"]')?.click();
    await wait(40);
    select.turnBarOpen = $("turn-selection-bar")?.hidden === false;
    select.turnCount = $("turn-selection-count")?.textContent ?? "";
    $("btn-turn-select-cancel")?.click();
    await wait(30);
    select.turnBarClosed = $("turn-selection-bar")?.hidden === true;
    const base = calls.length;
    $("btn-menu")?.click();
    await wait(30);
    $("btn-compact")?.click();
    await wait(40);
    const compactConfirm = confirmState();
    clickConfirm("cancel");
    await wait(40);
    const afterCancel = calls.slice(base).filter((c) => c.url.indexOf("/compact") >= 0).length;
    $("btn-menu")?.click();
    await wait(30);
    $("btn-compact")?.click();
    await wait(40);
    clickConfirm("ok");
    await waitFor(() => calls.slice(base).some((c) => c.method === "POST" && c.url.indexOf("/compact") >= 0));
    await wait(40);
    const afterOk = calls.slice(base).filter((c) => c.method === "POST" && c.url.indexOf("/compact") >= 0).length;
    html.classList.remove("pihub-shell");
    return {
      __rw: "mm", browserMenuActs: browserMenu.acts, browserHasSelectText: browserMenu.acts.includes("selectText"), select,
      compact: { confirmOpen: compactConfirm.open, confirmText: compactConfirm.text, afterCancel, afterOk },
    };
  } catch (e) { return { __rw: "mm", __error: String((e && e.stack) || e) }; }
})()`;

const SCENARIO_TREE = `(async () => {
  try {
    const calls = window.__rw.calls, start = calls.length;
    const layout = await (${browseTree})();
    const writes = calls.slice(start).filter((c) => c.method === "POST").length;
    return { __rw: "tree", layout, writes };
  } catch (e) { return { __rw: "tree", __error: String(e) }; }
})()`;

const SCENARIO_RW_CLEANUP = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    const net = await import(modUrl("net.js"));
    const messages = await import(modUrl("messages.js"));
    const { state } = await import(modUrl("state.js"));
    const prev = window.__rw.prev;
    const cancel = document.querySelector('#confirm-dialog [data-confirm-act="cancel"]');
    if (cancel) cancel.click();
    net.hideError();
    window.fetch = prev.fetch;
    document.documentElement.classList.remove("pihub-shell");
    state.sessionId = prev.sessionId; state.draftKey = prev.draftKey; state.session = prev.session;
    state.sessions = prev.sessions; state.liveSessions = prev.liveSessions; state.streaming = prev.streaming;
    state.peeking = prev.peeking; state.attachReadOnly = prev.attachReadOnly; state.attachRewind = prev.attachRewind ?? false;
    state.items = prev.items; state.historyRaw = prev.historyRaw; state.historyTotal = prev.historyTotal; state.replayFloorMs = prev.replayFloorMs;
    messages.renderMessages({ keepScroll: true });
    return { __rw: "cleanup", restored: true };
  } catch (e) { return { __rw: "cleanup", __error: String((e && e.stack) || e) }; }
})()`;

const SCENARIO_TERM = `(async () => {
  ${MODULE_URL_HELPER}
  try {
    const messages = await import(modUrl("messages.js"));
    const mb = await import(modUrl("model-blocks.js"));
    const { state } = await import(modUrl("state.js"));
    const app = await import(modUrl("app.js"));
    const box = document.getElementById("messages");
    state.sessionId = "term-session";
    state.marks = [];
    state.items.length = 0;
    state.pinned = true;
    const hist = mb.historyToItems([
      { entryId: "t-u1", role: "user", text: "误触 Esc", ts: 1 },
      { entryId: "t-a1", role: "assistant", text: "", blocks: [], stopReason: "aborted", errorMessage: "Operation aborted", turnIndex: 1, messageIndex: 1, ts: 2 },
      { entryId: "t-u2", role: "user", text: "鉴权", ts: 3 },
      { entryId: "t-a2", role: "assistant", text: "", blocks: [], stopReason: "error", errorMessage: "401 Unauthorized: invalid api key", turnIndex: 1, messageIndex: 2, ts: 4 },
      { entryId: "t-u3", role: "user", text: "正常", ts: 5 },
      { entryId: "t-a3", role: "assistant", text: "好的", blocks: [{ type: "text", index: 0, text: "好的" }], stopReason: "stop", turnIndex: 1, messageIndex: 3, ts: 6 },
    ]);
    for (const it of hist) state.items.push(it);
    messages.renderMessages({ keepScroll: false });
    await new Promise((r) => setTimeout(r, 100));
    const visibleNotices = [...box.querySelectorAll(".msg-termination")].filter((el) => !el.hidden).map((el) => el.textContent);
    const histOk = visibleNotices.length === 2
      && visibleNotices.some((t) => t.includes("Operation aborted"))
      && visibleNotices.some((t) => t.includes("401 Unauthorized"))
      && visibleNotices.every((t) => !t.includes("好的"));
    const ev = (type, extra) => ({ type, turnIndex: 9, messageIndex: 9, ...extra });
    const xss = '<img data-xss="1" src=x onerror="window.__xssHit=1"> 502 Bad Gateway';
    app.handleEvent(ev("assistant_start"));
    app.handleEvent(ev("assistant_message", { text: "", thinking: "", stopReason: "error", errorMessage: xss }));
    await new Promise((r) => setTimeout(r, 80));
    const liveItem = state.items.find((it) => it.errorMessage === xss);
    const liveTerm = liveItem?.el?.querySelector(".msg-termination");
    app.handleEvent(ev("settled"));
    await new Promise((r) => setTimeout(r, 80));
    const liveTermAfter = liveItem?.el?.querySelector(".msg-termination");
    // 同轮中途断流但后面被恢复（用户 2026-12-23）：提示收进过程组，不单独占行
    state.items.length = 0;
    const recHist = mb.historyToItems([
      { entryId: "r-u1", role: "user", text: "跑个任务", ts: 10 },
      { entryId: "r-a1", role: "assistant", text: "", blocks: [{ type: "thinking", index: 0, text: "先想一下" }], stopReason: "toolUse", turnIndex: 2, messageIndex: 0, ts: 11 },
      { entryId: "r-err", role: "assistant", text: "", blocks: [], stopReason: "error", errorMessage: "400 Invalid model name passed in model=ustc-dsf-k5", turnIndex: 2, messageIndex: 1, ts: 12 },
      { entryId: "r-a2", role: "assistant", text: "恢复后的答复", blocks: [{ type: "text", index: 0, text: "恢复后的答复" }], stopReason: "stop", turnIndex: 2, messageIndex: 2, ts: 13 },
    ]);
    for (const it of recHist) state.items.push(it);
    messages.renderMessages({ keepScroll: false });
    await new Promise((r) => setTimeout(r, 100));
    const recErrItem = recHist.find((it) => it.errorMessage);
    const recGroup = box.querySelector(".process-group");
    const recTerm = box.querySelector(".process-group-body .msg-termination");
    return {
      __term: "term",
      histVisible: visibleNotices.length,
      histTexts: visibleNotices,
      histOk,
      liveFound: Boolean(liveItem && liveTerm),
      liveVisible: Boolean(liveTerm && !liveTerm.hidden && liveTerm.textContent.includes('<img data-xss="1"') && liveTerm.textContent.includes("502 Bad Gateway")),
      xssInjected: Boolean(box.querySelector('img[data-xss="1"]')) || window.__xssHit === 1,
      settledKept: Boolean(liveTermAfter && !liveTermAfter.hidden && liveTermAfter.textContent.includes("502 Bad Gateway")),
      recoveredInGroup: Boolean(recTerm && recGroup && recTerm.closest(".process-group") === recGroup && recTerm.textContent.includes("400 Invalid model")),
      recoveredNoStandalone: Boolean(recErrItem?.el && recErrItem.el.querySelector(".msg-termination") === null && getComputedStyle(recErrItem.el).display === "none"),
      recoveredLabel: String(recGroup?.querySelector(".process-group-label")?.textContent ?? ""),
    };
  } catch (e) {
    return { __term: "term", thrown: String((e && e.stack) || e) };
  }
})()`;

function termRenderChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const term = (obs.steps ?? []).find((s) => s && s.__term === "term") ?? null;
  const err = term?.thrown ? `thrown=${term.thrown}` : "";
  add(
    "场景 TERM：重进历史仍显示 aborted/error 空正文终止条（正常 stop 不显示）",
    term?.histOk === true,
    err || `visible=${term?.histVisible} texts=${JSON.stringify(term?.histTexts ?? [])}`,
  );
  add(
    "场景 TERM：live 空正文 error 也显示原文，after settled 不清除",
    term?.liveFound === true && term?.liveVisible === true && term?.settledKept === true,
    err || `found=${term?.liveFound} visible=${term?.liveVisible} settled=${term?.settledKept}`,
  );
  add(
    "场景 TERM：errorMessage 的 HTML 只当纯文本渲染（XSS 阴控：不生成节点、不触发 onerror）",
    term?.xssInjected === false && term?.liveVisible === true,
    err || `xssInjected=${term?.xssInjected}`,
  );
  add(
    "场景 TERM：同轮中途 error 后又被恢复 ⇒ 提示收进过程组、空壳消息不单独占行且计数不把 notice 算工具",
    term?.recoveredInGroup === true && term?.recoveredNoStandalone === true
      && String(term?.recoveredLabel).includes("思考 1 轮") && String(term?.recoveredLabel).includes("调用工具 0 次"),
    err || `inGroup=${term?.recoveredInGroup} noStandalone=${term?.recoveredNoStandalone} label=${term?.recoveredLabel}`,
  );
  return results;
}

function r9RenderChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const r = (obs.steps ?? []).find((s) => s?.__r9 === "entryid");
  add(
    "场景 R9：app.handleEvent(user_message) 带 entryId ⇒ append 新项与 confirm 乐观气泡都写入 entryId（未响应也可回退/编辑）",
    Boolean(r) && !r.__error && r.appendedEntryId === "u-r9-1" && r.appendedCount === 1 && r.confirmedEntryId === "u-r9-2" && r.confirmedPending === false,
    r?.__error ?? JSON.stringify(r),
  );
  add(
    "场景 R9：旧服务端不带 entryId / 排队乐观项 ⇒ 不伪造 entryId（缺省保留）",
    Boolean(r) && !r.__error && r.legacyHasEntryId === false && r.queuedHasEntryId === false,
    r?.__error ?? JSON.stringify(r),
  );
  return results;
}

function rwRenderChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const step = (marker) => (obs.steps ?? []).find((st) => st && st.__rw === marker) ?? null;
  const err = (v) => (v?.__error ? `页面求值异常：${v.__error}` : "");
  const setup = step("setup");
  add(
    "RW0：加载完成且旧独立选择器/压缩前历史弹层不存在",
    setup?.oldPickerAbsent === true,
    err(setup),
  );
  const r1 = step("rw1");
  add(
    "RW1：rewindPoints 悬空 toolCall warning + 点「回退到此处」→确认 /tree a2（不 /fork/不 /prompt）+ 取消不发命令",
    String(r1?.warning ?? "").includes("dangling") &&
      Array.isArray(r1?.menuActs) && r1.menuActs.includes("rewindHere") && r1.menuHere === true &&
      r1?.confirm?.open === true && r1.confirm.ok === true && r1.confirm.cancel === true &&
      String(r1?.confirm?.text).includes("回退到此处") && String(r1?.confirm?.text).includes("旧分支保留") &&
      r1?.cmdBody?.text === "/tree a2" && r1?.forkCalls === 0 && r1?.historyCalls >= 1 &&
      String(r1?.toast).includes("已回退") && r1?.confirmClosed === true &&
      r1?.cancel?.shown === true && r1?.cancel?.newCmds === 0,
    err(r1) || JSON.stringify({ warning: r1?.warning, confirm: r1?.confirm, cmd: r1?.cmdBody, cancel: r1?.cancel }),
  );
  add(
    "RW1：坏网络样本（/command 500）⇒ 错误横幅 + 确认框关闭 + 仅一次命令（不循环重试）",
    r1?.badErr?.bannerShown === true && String(r1?.badErr?.bannerText).includes("回滚失败") &&
      r1?.badErr?.confirmClosed === true && r1?.badErr?.cmds === 1,
    err(r1) || JSON.stringify(r1?.badErr),
  );
  const r2 = step("rw2");
  add(
    "RW2：右键 assistant → 菜单有「回退到此处」→ 确认 /tree a4（不编辑/不 /prompt/不 /fork）",
    r2?.hasEl === true && r2?.itemEntryId === "a4" &&
      Array.isArray(r2?.menuActs) && r2.menuActs.includes("rewindHere") &&
      r2?.hereFound === true && String(r2?.hereLabel).includes("回退到此处") &&
      r2?.confirmShown === true && r2?.inlineEditorBefore === false &&
      r2?.cmdBody?.text === "/tree a4" && r2?.forkCalls === 0 && r2?.promptCalls === 0 &&
      r2?.inlineEditorAfter === false && r2?.confirmClosed === true,
    err(r2) || JSON.stringify(r2),
  );
  const r3 = step("rw3");
  add(
    "RW3：系统通知条（【pi:…】）菜单回退到此处 → 确认 /tree sys（landing=before）",
    r3?.sysInfo?.kind === "system" && r3?.sysInfo?.landing === "before" &&
      r3?.menuHere === true && String(r3?.confirmText).includes("旧分支保留") &&
      r3?.cmdBody?.text === "/tree sys" && r3?.forkCalls === 0 && r3?.confirmClosed === true,
    err(r3) || JSON.stringify(r3),
  );
  const r4 = step("rw4");
  add(
    "RW4：流式中确认后先 /abort 等 settled 再 /tree 刷新历史（TUI 等价，不 blocked 不谎报）",
    r4?.confirmShown === true && r4?.beforeConfirm === 0 && r4?.abortFetches === 1 &&
      r4?.cmdFetches === 1 && r4?.histFetches >= 1 && r4?.orderOk === true &&
      r4?.confirmClosed === true && String(r4?.toast).includes("已回退"),
    err(r4) || JSON.stringify(r4),
  );
  const r5 = step("rw5");
  add(
    "RW5：user 消息菜单：回退到此处纯回退 /tree u3（不进行内编辑）+ 复制为新分支/分享 + 独立选择此轮；浏览器无选择文本",
    Array.isArray(r5?.menuActs) && r5.menuActs.includes("rewindHere") && r5.menuHere === true &&
      r5.menuActs.includes("fork") && r5.menuActs.includes("share") && r5.menuActs.includes("editAndSend") &&
      r5?.hasSelectTurn === true && r5?.hasSelectTextBrowser === false &&
      r5?.noInlineBefore === true && r5?.noInlineAfter === true &&
      r5?.cmdBody?.text === "/tree u3" && r5?.forkCalls === 0,
    err(r5) || JSON.stringify(r5),
  );
  const r6 = step("rw6");
  add(
    "RW6：右键思考块（跨 message 过程组：宿主 a3 / 块锚 a4）→ 菜单含「回退到此处」→ 确认框打开",
    r6?.rThink?.found === true && r6?.rThink?.dataset === "a4" &&
      r6?.rThink?.menu?.open === true && r6?.rThink?.menu?.here === true &&
      String(r6?.rThink?.menu?.label).includes("回退到此处") && r6?.rThink?.menu?.missing === false &&
      r6?.rThink?.confirmShown === true && String(r6?.rThink?.confirmText).includes("回退到此处"),
    err(r6) || JSON.stringify(r6?.rThink),
  );
  add(
    "RW6：右键工具卡（a3）菜单含「回退到此处」；点外关闭",
    r6?.rTool?.found === true && r6?.rTool?.dataset === "a3" &&
      r6?.rTool?.menu?.open === true && r6?.rTool?.menu?.here === true && r6?.rTool?.closed === true,
    err(r6) || JSON.stringify(r6?.rTool),
  );
  add(
    "RW6：用户气泡菜单含「回退到此处」+ 复制/编辑/分叉/分享/选择此轮",
    r6?.rUser?.found === true && r6?.rUser?.menu?.open === true && r6?.rUser?.menu?.here === true &&
      r6.rUser.menu.acts.includes("fork") && r6.rUser.menu.acts.includes("share") &&
      r6.rUser.menu.acts.includes("editAndSend") && r6.rUser.menu.acts.includes("selectTurn"),
    err(r6) || JSON.stringify(r6?.rUser),
  );
  add(
    "RW6：系统通知与 custom_message 右键菜单含「回退到此处」→ 确认框打开",
    r6?.rSys?.found === true && r6?.rSys?.menu?.here === true && String(r6?.rSys?.confirmText).includes("回退到此处") &&
      r6?.rCustom?.found === true && r6?.rCustom?.menu?.here === true && String(r6?.rCustom?.confirmText).includes("回退到此处"),
    err(r6) || JSON.stringify({ sys: r6?.rSys, custom: r6?.rCustom }),
  );
  add(
    "RW6：缺 entryId（旧会话/流式未落盘）思考块入口诚实（missing+title=confirmNoEntry），点击只 toast 不弹确认、零 /command",
    r6?.rMissing?.found === true && r6?.rMissing?.menu?.here === true && r6?.rMissing?.menu?.missing === true &&
      String(r6?.rMissing?.menu?.title).includes("没有可定位") &&
      String(r6?.rMissing?.toast).includes("没有可定位") && r6?.rMissing?.confirmOpen === false && r6?.rMissing?.newCommands === 0,
    err(r6) || JSON.stringify(r6?.rMissing),
  );
  const r7 = step("rw7");
  add(
    "RW7：idle（peeking=true/attachReadOnly=false）允许弹确认（取消零命令）；attachReadOnly=true 预拦只读且零命令；旧选择器不存在",
    r7?.idle?.action === "confirm" && r7?.idleConfirm?.open === true && r7?.idleNoCmd === 0 &&
      r7?.attach?.action === "disabled" && String(r7?.attach?.message).includes("只读会话不能回退") &&
      r7?.attachBlocked?.confirmButtonShown === false && r7?.attachBlocked?.cmds === 0 && r7?.oldPickerAbsent === true,
    err(r7) || JSON.stringify(r7),
  );
  const r8 = step("rw8");
  add(
    "RW8：desktop owner attach + relay connected+ops 含 rewind ⇒ attachReadOnly=false/attachRewind=true、放行确认并发 /tree a2",
    r8?.okResult?.peek?.attachReadOnly === false && r8?.okResult?.peek?.attachRewind === true &&
      r8?.okResult?.peek?.relayRewind === true && r8?.okResult?.action === "confirm" &&
      r8?.okResult?.confirmShown === true && r8?.okResult?.cmdBody?.text === "/tree a2" && r8?.okResult?.confirmClosed === true,
    err(r8) || JSON.stringify(r8?.okResult),
  );
  add(
    "RW8：阴控 旧服务端无 relay / ops=[other] / relay 坏值 ⇒ 只读预拦 disabled + 零命令不弹框",
    r8?.oldResult?.action === "disabled" && String(r8?.oldResult?.message).includes("只读会话不能回退") &&
      r8?.oldResult?.newCmds === 0 && r8?.oldResult?.confirmOpen === false &&
      r8?.otherResult?.action === "disabled" && r8?.otherResult?.badAttachReadOnly === true && r8?.otherResult?.badAttachRewind === false,
    err(r8) || JSON.stringify({ old: r8?.oldResult, other: r8?.otherResult }),
  );
  add(
    "RW8：streaming + attachRewind ⇒ confirmRewindEntry 放行进入确认（不因流式 blocked）",
    r8?.streamAction === "confirm" && r8?.streamConfirmOpen === true,
    err(r8) || JSON.stringify({ action: r8?.streamAction, open: r8?.streamConfirmOpen }),
  );
  return results;
}

function mmRenderChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const step = (obs.steps ?? []).find((st) => st && st.__rw === "mm") ?? null;
  const err = (v) => (v?.__error ? `页面求值异常：${v.__error}` : "");
  add(
    "MM（选择文本）：浏览器直连菜单不出项；html.pihub-shell 薄壳菜单出现项",
    step?.browserHasSelectText === false && Array.isArray(step?.select?.menuActs) && step.select.menuActs.includes("selectText"),
    err(step) || JSON.stringify({ browser: step?.browserMenuActs, shell: step?.select?.menuActs }),
  );
  add(
    "MM（选择文本）：点击弹二次 modal 展示原始 Markdown（textContent 不渲染 HTML）+ 弹窗内 user-select:text/callout + 复制全文/关闭",
    step?.select?.modalOpen === true && step?.select?.modalTag === "SECTION" &&
      step?.select?.bodyText === step?.select?.rawText && String(step?.select?.bodyText).includes("**粗体**") &&
      step?.select?.hasRenderedStrong === false &&
      String(step?.select?.userSelect).includes("text") && String(step?.select?.touchCallout) !== "none" &&
      step?.select?.copyBtn === true && step?.select?.closeBtn === true && step?.select?.closed === true,
    err(step) || JSON.stringify(step?.select),
  );
  add(
    "MM（选择此轮）：独立菜单项进入轮次多选（已选 1 轮 / 取消退出），不弹文本选择窗",
    step?.select?.turnBarOpen === true && String(step?.select?.turnCount).includes("1") && step?.select?.turnBarClosed === true,
    err(step) || JSON.stringify({ turnBarOpen: step?.select?.turnBarOpen, turnCount: step?.select?.turnCount, turnBarClosed: step?.select?.turnBarClosed }),
  );
  add(
    "MM（顶栏 ⋯ 压缩）：二次确认取消不发请求；确认后才 POST /compact",
    step?.compact?.confirmOpen === true && String(step?.compact?.confirmText).includes("压缩上下文") &&
      step?.compact?.afterCancel === 0 && step?.compact?.afterOk === 1,
    err(step) || JSON.stringify(step?.compact),
  );
  return results;
}

// ------------------------------------------------- 场景 R9（user-todo-20261222）：user_message.entryId 落渲染项
// 真 app.handleEvent：带 additive entryId 的非空字符串写入 append 新项与 confirm 乐观气泡；
// 旧服务端不带 entryId 时不写（保持缺省，不伪造）；排队的乐观项在真正 user_message 前不带 entryId。
const SCENARIO_R9_ENTRYID = `(async () => {
  try {
    ${MODULE_URL_HELPER}
    const { state } = await import(modUrl("state.js"));
    const messages = await import(modUrl("messages.js"));
    const app = await import(modUrl("app.js"));
    const prev = { sessionId: state.sessionId, draftKey: state.draftKey, session: state.session, items: state.items.slice(), streaming: state.streaming };
    state.sessionId = "r9-entryid-s";
    state.draftKey = "r9-entryid-s";
    state.session = { id: "r9-entryid-s", cwd: "/work" };
    state.streaming = false;
    state.items = [];
    // ① append：无乐观气泡，服务端 user_message 带 entryId ⇒ 新项带 entryId（未响应也能回退/编辑）
    app.handleEvent({ type: "user_message", text: "未响应提问", ts: new Date().toISOString(), entryId: "u-r9-1" });
    const appended = state.items[0];
    // ② confirm：本机乐观气泡被同文本回显认领，同时写入 entryId
    const pendingItem = { role: "user", key: "u:live:r9", text: "已有气泡", ts: new Date().toISOString(), pending: true, live: true, el: null, refs: null };
    state.items.push(pendingItem);
    app.handleEvent({ type: "user_message", text: "已有气泡", ts: new Date().toISOString(), entryId: "u-r9-2" });
    const confirmed = state.items.find((it) => it.text === "已有气泡");
    // ③ 旧服务端（不带 entryId）：不伪造 entryId 键
    const legacyPending = { role: "user", key: "u:live:r9b", text: "旧服务端", ts: new Date().toISOString(), pending: true, live: true, el: null, refs: null };
    state.items.push(legacyPending);
    app.handleEvent({ type: "user_message", text: "旧服务端", ts: new Date().toISOString() });
    const legacy = state.items.find((it) => it.text === "旧服务端");
    // ④ 排队的乐观项（尚未真正执行）不带 entryId
    const queued = { role: "user", key: "u:live:r9q", text: "排队中", ts: new Date().toISOString(), pending: true, queued: true, live: true, el: null, refs: null };
    state.items.push(queued);
    const out = {
      __r9: "entryid",
      appendedEntryId: appended?.entryId ?? null,
      appendedCount: state.items.filter((it) => it.text === "未响应提问").length,
      confirmedEntryId: confirmed?.entryId ?? null,
      confirmedPending: confirmed?.pending,
      legacyHasEntryId: Boolean(legacy && Object.prototype.hasOwnProperty.call(legacy, "entryId")),
      queuedHasEntryId: Object.prototype.hasOwnProperty.call(queued, "entryId"),
    };
    state.items = prev.items; state.sessionId = prev.sessionId; state.draftKey = prev.draftKey; state.session = prev.session; state.streaming = prev.streaming;
    messages.renderMessages({ keepScroll: true });
    return out;
  } catch (e) { return { __r9: "entryid", __error: String((e && e.stack) || e) }; }
})()`;

const RUNTIME_STEPS = [
  SCENARIO_A_SETUP,
  SCENARIO_A_CLICK,
  SCENARIO_A_AFTER_CLICK,
  SCENARIO_A_REPATCH,
  SCENARIO_A_FOLD_ALL,
  SCENARIO_B_NO_FOOTER,
  SCENARIO_A_LIVE,
  SCENARIO_A_LIVE_TOOL,
  SCENARIO_C_JUMP_GEOMETRY,
  SCENARIO_E_SETUP,
  SCENARIO_E_REPATCH,
  SCENARIO_E_TWO_TURNS,
  SCENARIO_F_SETUP,
  SCENARIO_F_CLICK_TEXT,
  SCENARIO_F_CLICK_IMAGE,
  SCENARIO_F_ESCAPE,
  SCENARIO_F_DEGRADE,
  SCENARIO_F_CHIP,
  // 场景 R13-ATT（dispatch-r13 W-ATT）：输入区/行内编辑附件卡片 + 查看器下载 + 403/无路径 + 提交/取消语义
  SCENARIO_R13_ATT,
  // L-CSS 几何门（复核 P2-3）：1000×800 下空壳 gap / 强度档 / 侧栏与刷新键同排
  { viewport: { width: 1000, height: 800 } },
  SCENARIO_CSS_GEOM,
  // P7 棘轮基线（RESEARCH §7.0 的 1400×900，正文比现 0.791 → 真悬浮后 ≥0.85）
  { viewport: { width: 1400, height: 900 } },
  SCENARIO_G_MEASURE,
  { viewport: { width: 420, height: 800 } },
  SCENARIO_G_MEASURE,
  SCENARIO_G_ROLL,
  SCENARIO_G_WHEEL,
  // 场景 H（web-scroll-anchor-r1 S1–S6）：阅读锚 / 跟随闸 / 折叠补偿 / 互斥
  ...H_STEPS,
  // 场景 I（web-fix-r2 P7b）：折叠态记忆（真实 jumpToOldest 整屏重画后回放）
  ...I_STEPS,
  // 场景 J（mobile-ux-r1 F2）：I-5 侧边「收起本轮」位置/折叠本轮/不改上一轮/新块不重开
  ...J_STEPS,
  // 场景 K（mobile-ux-r1 契约 A）：抽屉不活跃折叠段（标题/默认收起/普通分组剔除/搜索展开）
  ...K_STEPS,
  // 场景 L：工作区自动分页与会话预览
  ...L_STEPS,
  // 场景 M（dispatch-r11 W4）：排队条 + 单条 × + Alt+Up 取回
  ...M_STEPS,
  // 场景 N（process-group-fold-r1）：过程组流式期间不反复折叠
  ...N_STEPS,
  // 场景 SC（search-clear-r1）：抽屉搜索框一键清空（输入 → 按钮可见 → 真 click → 值空/列表复原/按钮隐藏）
  ...SC_STEPS,
  // 场景 T（web-stream-queue-edit-r1 Lane T）：刷新后流式思考前缀续接（历史半截 + 首连回放）
  SCENARIO_T_RELOAD,
  SCENARIO_T_REPLAY,
  // 场景 Q（web-stream-queue-edit-r1 Lane Q2）：撤回/编辑排队消息的附件与落点
  SCENARIO_Q_QUEUE_EDIT,
  // 场景 SLASH（slash-subcommand-r1）：子命令候选 → 选中补全 → 发送走 /command 非正文
  SCENARIO_SLASH_SUBCOMMAND,
  // 场景 U3（dispatch-r12）：抽屉布局（新建会话并进全局设置行 + 活跃数搬到搜索栏后），宽/窄两档真几何
  { viewport: { width: 1400, height: 900 } },
  SCENARIO_U3_LAYOUT,
  { viewport: { width: 420, height: 800 } },
  SCENARIO_U3_LAYOUT,
  // 场景 U6（dispatch-r12）：/tree 回滚后首连回放不得把旧分支重新贴到底部（含「在飞消息照常回放」反证）
  SCENARIO_U6_REWIND_REPLAY,
  // 场景 R13（dispatch-r13 W-BUG）：U1 过程汇报后新组 / U3 早期组 open 稳定 / U4 工作区组头实时
  ...R13_STEPS,
  // 场景 R13-GLOBAL（dispatch-r13 W-LIVE）：全局事件流 /v1/events（启动即连、快照/delta 实时、重连收敛）
  ...GLOBAL_STEPS,
  // 场景 WG（workspace-groups-r1 X19）：分组切换条真 DOM（建组 → 切 tab → 组内固定 → 未分组 → 搜索跨组 → 删组回落）
  SCENARIO_WG_DRAWER,
  // 场景 N4（user-todo-20261220-r2）：新建分组直接多选添加目录（真 DOM：浏览/多选/校验/落盘/切新组 tab）
  ...N4_STEPS,
  // 场景 GROUP-ADD（web-group-ux-r2）：D3/D5/D6 + 添加工作区多选 + 新建分组已有工作区 + 空组引导
  SCENARIO_GROUP_ADD,
  // 场景 QR（queue-reorder-r1 Stage 2）：排队条改序/切 kind/来源徽标/丢失面警告/409 回滚
  SCENARIO_QR_REORDER,
  // 场景 ALL-READ（web-mark-all-read-r1 B-9）：一键已读（未读绿点 → 点击 → ready/persist/toast）
  SCENARIO_ALL_READ,
  // 场景 OPS（session-ops-panel-r1 Phase 1）：只读运维面板（设置入口 → 概览/计数/会话/诊断 → 关闭）
  SCENARIO_OPS_PANEL,
  // 场景 UPDATE（HU-3）：更新入口/确认提交/查单恢复/严格成功核验（真 DOM + 合成 HTTP 夹具）
  { viewport: { width: 390, height: 844 } },
  SCENARIO_UPDATE_CENTER,
  { viewport: { width: 1400, height: 900 } },
  // 场景 P（web-scroll-top-jitter-r1 T1–T5）：上翻加载更早的回拉/级联/整屏重建/触发闸/保锚回归
  ...P_STEPS,
  // 场景 N5（user-todo-20261220-r2）：每轮 5 键 icon + 用户气泡 icon（真 DOM）
  ...N5_STEPS,
  // 场景 RW（rewind-any-point-r1 N6）：选择器/直达/系统条/流式拦截/旧分支开关（真 DOM）
  SCENARIO_RW_SETUP,
  { viewport: { width: 320, height: 640 } }, SCENARIO_TREE,
  { viewport: { width: 1120, height: 820 } }, SCENARIO_TREE,
  { viewport: { width: 420, height: 800 } },
  SCENARIO_RW1,
  SCENARIO_RW2,
  SCENARIO_RW3,
  SCENARIO_RW4,
  SCENARIO_RW5,
  SCENARIO_RW6,
  SCENARIO_RW7,
  SCENARIO_RW8,
  SCENARIO_MM,
  SCENARIO_RW_CLEANUP,
  // 场景 SIDEBAR / DROP（user-todo-20261221-r3 web-ui）：折叠侧栏气泡栏不漏 + 全页面拖拽附件
  { viewport: { width: 1400, height: 900 } },
  SCENARIO_SIDEBAR_COLLAPSE,
  SCENARIO_DROP_ATTACH,
  SCENARIO_TERM,
  // 场景 R9（user-todo-20261222）：user_message.entryId 写进 append/confirm 渲染项（旧服务端缺省不伪造）
  SCENARIO_R9_ENTRYID,
];

/**
 * 场景 A 的判据（同一份也用于 `--selftest` 的坏 web root：把组包装禁掉必须判红）。
 * @param {any} obs `render()` 的观测结果
 * @returns {Array<{name:string, ok:boolean, detail:string}>}
 */
function scenarioChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const [setup, click, afterClick, repatch, foldAll, drawerLayout, live, liveTool, jumpGeom, eSetup, eRepatch, eTwoTurns,
    fSetup, fClickText, fClickImage, fEscape, fDegrade] = obs.steps ?? [];
  const err = (v) => (v?.__error ? `页面求值异常：${v.__error}` : "");
  add(
    "场景 A：一段 thinking + 2 个工具 + 正文只出 1 个过程组（一轮一行）",
    setup?.groupCount === 1,
    err(setup) || `.process-group=${setup?.groupCount} 块总数=${setup?.blocksTotal}`,
  );
  add(
    "场景 A：正文留在组外（.msg-blocks 顶层气泡可见）",
    setup?.textOutside === true,
    err(setup) || `textOutside=${setup?.textOutside}`,
  );
  add(
    "场景 A：定稿轮默认闭合（组体不可见、2 张工具卡都在组内）",
    setup?.open === false && setup?.bodyVisible === false && setup?.toolCards === 2 && setup?.toolsVisible === 0,
    err(setup) || `open=${setup?.open} bodyVisible=${setup?.bodyVisible} tools=${setup?.toolCards}/${setup?.toolsVisible}`,
  );
  add(
    "场景 A：组头文案对齐安卓（折叠态 `过程 · 思考 1 轮、调用工具 2 次`）",
    typeof setup?.label === "string" && setup.label.includes("过程 · 思考 1 轮、调用工具 2 次"),
    err(setup) || `label=「${setup?.label}」`,
  );
  add(
    "场景 A：真点组头后组展开且 2 张工具卡可见",
    click?.clicked === true && click?.open === true && click?.toolsVisible === 2,
    err(click) || `open=${click?.open} toolsVisible=${click?.toolsVisible}`,
  );
  add(
    "场景 A：用户点过就记 touched（不再被自动口径盖回）",
    afterClick?.touched === true && afterClick?.open === true,
    err(afterClick) || `touched=${afterClick?.touched} open=${afterClick?.open} label=「${afterClick?.label}」`,
  );
  add(
    "场景 A：重贴一帧（patchItem）不重建组/块节点（展开态与 refs 不丢）",
    repatch?.sameGroup === true && repatch?.sameCard === true && repatch?.sameThink === true && repatch?.cardCount === 2,
    err(repatch) || `sameGroup=${repatch?.sameGroup} sameCard=${repatch?.sameCard} sameThink=${repatch?.sameThink} cards=${repatch?.cardCount}`,
  );
  add(
    "场景 A：重贴一帧不丢 touched、不起回用户已展开的组/思考块",
    repatch?.touched === true && repatch?.groupOpenBefore === true && repatch?.groupOpenAfter === true &&
      repatch?.thinkOpenBefore === repatch?.thinkOpenAfter,
    err(repatch) || `touched=${repatch?.touched} group=${repatch?.groupOpenBefore}->${repatch?.groupOpenAfter} think=${repatch?.thinkOpenBefore}->${repatch?.thinkOpenAfter}`,
  );
  add(
    "场景 A：applyProcessFolded(true) 后组重闭合 + 组头保持计数文案",
    foldAll?.folded === true && foldAll?.open === false && foldAll?.bodyVisible === false && foldAll?.label === "过程 · 思考 1 轮、调用工具 2 次",
    err(foldAll) || `folded=${foldAll?.folded} open=${foldAll?.open} label=「${foldAll?.label}」`,
  );
  add(
    "场景 B：保留会话列表，移除手动加载工作区底栏",
    drawerLayout?.list === true && drawerLayout.footer === false,
    err(drawerLayout) || JSON.stringify(drawerLayout ?? {}),
  );
  add(
    "场景 A：运行中组默认展开 + 组头计数文案（流式新组也不落在收起态）",
    live?.open === true && live?.bodyVisible === true && live?.label === "过程 · 思考 1 轮、调用工具 2 次" && live?.tools === 2,
    err(live) || `open=${live?.open} label=「${live?.label}」tools=${live?.tools}`,
  );
  add(
    "场景 A：有工具在跑 ⇒ 组头仍计数文案",
    liveTool?.label === "过程 · 思考 1 轮、调用工具 2 次" && liveTool?.open === true,
    err(liveTool) || `label=「${liveTool?.label}」`,
  );
  add(
    "场景 C：I-1 `↑ 最早` 浮在消息区上沿、I-2 `↓ 最新` 浮在消息区下沿（R1 方向一致；R3′ 允许真悬浮）",
    jumpGeom?.present === true
      && typeof jumpGeom.oldestTopGap === "number" && jumpGeom.oldestTopGap >= -1 && jumpGeom.oldestTopGap <= 24
      && typeof jumpGeom.latestBottomGap === "number" && jumpGeom.latestBottomGap >= -1 && jumpGeom.latestBottomGap <= 24
      && jumpGeom.oldestTop < jumpGeom.messagesTop + 80
      && jumpGeom.latestBottom > jumpGeom.messagesBottom - 80,
    err(jumpGeom) ||
      `oldestTopGap=${Math.round(jumpGeom?.oldestTopGap ?? NaN)} latestBottomGap=${Math.round(jumpGeom?.latestBottomGap ?? NaN)} ` +
        `oldestBottom=${Math.round(jumpGeom?.oldestBottom ?? NaN)} latestTop=${Math.round(jumpGeom?.latestTop ?? NaN)} ` +
        `messages=[${Math.round(jumpGeom?.messagesTop ?? NaN)},${Math.round(jumpGeom?.messagesBottom ?? NaN)}]`,
  );
  add(
    "场景 C：R3′ 前置条件——两条宿主行容器零高且不吃事件（四条守卫的完整判据在场景 G D3′）",
    jumpGeom?.present === true
      && Array.isArray(jumpGeom.rowHeights) && jumpGeom.rowHeights.every((h) => h <= 1)
      && Array.isArray(jumpGeom.rowPointer) && jumpGeom.rowPointer.every((p) => p === "none"),
    err(jumpGeom) || `行高=[${jumpGeom?.rowHeights}] pointer=[${jumpGeom?.rowPointer}] 组头数=${jumpGeom?.groupCount}`,
  );
  add(
    "场景 E：一轮 3 条 (thinking+tool) + 1 条正文 assistant ⇒ 恰好 1 个过程组（轮级，不是每条各一个）",
    eSetup?.groupCount === 1,
    err(eSetup) || `.process-group=${eSetup?.groupCount} tools=${eSetup?.toolCards} thinking=${eSetup?.thinkingCards}`,
  );
  add(
    "场景 E：组在本轮正文之上、组内无正文气泡（正文永在组外）",
    eSetup?.groupAboveText === true && eSetup?.bubblesInGroup === 0,
    err(eSetup) || `groupAboveText=${eSetup?.groupAboveText} bubblesInGroup=${eSetup?.bubblesInGroup}`,
  );
  add(
    "场景 E：组头文案 = 本轮合计 `过程 · 思考 3 轮、调用工具 3 次`",
    typeof eSetup?.label === "string" && eSetup.label.includes("过程 · 思考 3 轮、调用工具 3 次"),
    err(eSetup) || `label=「${eSetup?.label}」`,
  );
  add(
    "场景 E：流式重贴一帧复用同一个组节点、data-key 不变（key = 轮 + 轮内序号）",
    eRepatch?.sameGroup === true && Boolean(eRepatch?.keyBefore) && eRepatch.keyBefore === eRepatch.keyAfter,
    err(eRepatch) || `sameGroup=${eRepatch?.sameGroup} key=${eRepatch?.keyBefore}->${eRepatch?.keyAfter} sameCard=${eRepatch?.sameCard}`,
  );
  add(
    "场景 E：两条 user 轮 ⇒ 2 个组，各自只装本轮工具（不串轮）",
    eTwoTurns?.groupCount === 2 &&
      Array.isArray(eTwoTurns.turn1) && eTwoTurns.turn1.join(",").includes("bash") && !eTwoTurns.turn1.join(",").includes("read") &&
      Array.isArray(eTwoTurns.turn2) && eTwoTurns.turn2.join(",").includes("read") && !eTwoTurns.turn2.join(",").includes("bash"),
    err(eTwoTurns) || `组数=${eTwoTurns?.groupCount} turn1=[${eTwoTurns?.turn1}] turn2=[${eTwoTurns?.turn2}]`,
  );
  add(
    "场景 E（B-1）：每轮 usage 行只挂一处（可见 .turn-usage 恰好 1 行，中间消息不挂）",
    eSetup?.usageVisible === 1,
    err(eSetup) || `可见 .turn-usage=${eSetup?.usageVisible}`,
  );
  add(
    "场景 E（用量行）：整轮汇总所有工具调用（4 次合计 $0.040），不只算末条正文那 1 次",
    typeof eSetup?.usageText === "string" && eSetup.usageText.includes("$0.040") && !eSetup.usageText.includes("$0.010"),
    err(eSetup) || `usageText=「${eSetup?.usageText}」`,
  );
  add(
    "场景 E（纯工具轮）：没有正文的两轮各挂一行汇总用量（2 行，不串轮）",
    Array.isArray(eTwoTurns?.usageTexts) && eTwoTurns.usageTexts.length === 2 &&
      eTwoTurns.usageTexts.every((t) => t.includes("$0.001") && t.includes("本轮上下文 10")),
    err(eTwoTurns) || `usageTexts=${JSON.stringify(eTwoTurns?.usageTexts)}`,
  );
  const boundaries = eTwoTurns?.boundaries;
  add(
    "场景 E（模型分界）：网页与薄壳首轮及切换才显示，翻页去重保留节点，实时同轮多次定稿只挂末条",
    boundaries?.length === 2 && boundaries.every(({ initial, paged, live, sameNode }, i) => {
      const duration = i ? "耗时 1.0s" : "1.0s";
      const row = provider => (i ? "模型 " : "") + provider + "/m · " + duration;
      const expected = [row("p"), duration, row("q"), row("p")];
      return sameNode && initial.join("|") === [row("p"), row("q")].join("|") &&
        paged.join("|") === expected.slice(0, 3).join("|") && live.join("|") === expected.join("|");
    }), err(eTwoTurns) || JSON.stringify(boundaries),
  );
  const views = eSetup?.usageViews;
  add(
    "场景 E（用量）：四次调用合计可切单次，后台刷新不串到累计，顶栏不把累计当上下文",
    views?.pickerShown && views?.pickerGone && views.totals["本轮 tokens"] === "440" && !("上下文" in views.totals) &&
      views.point["本次 tokens"] === "110" && views.point["上下文"] === "100" &&
      views.session["累计 tokens"] === "987" && !("上下文" in views.session),
    err(eSetup) || JSON.stringify(views),
  );
  add(
    "场景 E（用量）：仅会话累计面板显示服务端的 Pi 轮数，不按已加载的四次调用推算",
    views?.session?.["Pi 轮数"] === "23" && !("Pi 轮数" in views.totals) && !("Pi 轮数" in views.point),
    err(eSetup) || JSON.stringify(views),
  );
  add(
    "场景 E（B-1b）：正文为空的中间消息不留空块高度（用户 16:26 截图的一大片空白）",
    typeof eSetup?.blankTall === "number" && eSetup.blankTall <= 8,
    err(eSetup) || `空块高度合计=${eSetup?.blankTall}px（阈值 8px）`,
  );
  // ---- 场景 F（web-attachments-r1）----
  add(
    "场景 F（A2）：user 正文里不再出现 `[附件]` 尾注（卡片替掉了纯文本路径）",
    typeof fSetup?.bubbleText === "string" && !fSetup.bubbleText.includes("[附件]") && fSetup.bubbleText.includes("看这两个附件"),
    err(fSetup) || `正文=「${fSetup?.bubbleText}」`,
  );
  add(
    "场景 F（A2）：2 个附件 = 2 张 .attachment-card，文件名与「类型 · 大小」都在场",
    fSetup?.cardCount === 2 &&
      Array.isArray(fSetup.names) && fSetup.names.includes("r1-attach-thumb.png") && fSetup.names.includes("r1-attach-note.txt") &&
      Array.isArray(fSetup.metas) && fSetup.metas.some((m) => m.startsWith("PNG")) && fSetup.metas.some((m) => /^TXT · /.test(m)),
    err(fSetup) || `卡片=${fSetup?.cardCount} 名字=[${fSetup?.names}] 类型=[${fSetup?.metas}]`,
  );
  add(
    "场景 F（A2）：卡片在正文气泡**之上**（DOM 顺序 + 真像素两个判据）",
    fSetup?.aboveBubble === true && fSetup?.geoAbove === true,
    err(fSetup) || `aboveBubble=${fSetup?.aboveBubble} geoAbove=${fSetup?.geoAbove}`,
  );
  add(
    "场景 F（L-CSS 几何）：两张附件卡真横排（竖向范围重叠 + 横向并排，改前 column 是上下两行）",
    fSetup?.cardsSameRow === true,
    err(fSetup) || `同排=${fSetup?.cardsSameRow} 左差=${fSetup?.cardsLeftDelta}px cards=${fSetup?.cardCount}`,
  );
  add(
    "场景 F（A3）：图片卡里的 <img> 真加载（naturalWidth > 0、走 /v1/files?path=、高度 ≤ 160px）",
    fSetup?.naturalWidth > 0 && typeof fSetup.imgSrc === "string" && fSetup.imgSrc.includes("/v1/files?path=") &&
      fSetup.thumbHeight > 0 && fSetup.thumbHeight <= 160,
    err(fSetup) || `naturalWidth=${fSetup?.naturalWidth} height=${fSetup?.thumbHeight} src=${String(fSetup?.imgSrc).slice(0, 60)}`,
  );
  add(
    "场景 F（A4）：点 txt 卡 ⇒ 右侧面板可见，且面板里是文件正文（真读到 hello-attachment、纯文本不渲染 HTML）",
    fClickText?.clicked === true && fClickText.panelVisible === true && fClickText.hasMarker === true && fClickText.plainText === true,
    err(fClickText) || `panel=${fClickText?.panelVisible} marker=${fClickText?.hasMarker} plain=${fClickText?.plainText} title=「${fClickText?.title}」`,
  );
  add(
    "场景 F（A4b）：预览侧栏始终显示磁盘路径 + 复制路径/复制内容/保存到本地按钮",
    fClickText?.pathVisible === true && String(fClickText?.pathText ?? fClickText?.title ?? "").length > 0 &&
      fClickText?.copyPathVisible === true && fClickText?.copyContentVisible === true &&
      fClickText?.downloadVisible === true && String(fClickText?.downloadHref).includes("/v1/files?path=") &&
      String(fClickText?.downloadHref).includes("download=1") && fClickText?.downloadName === "r1-attach-note.txt",
    err(fClickText) || JSON.stringify({ path: fClickText?.pathVisible, cp: fClickText?.copyPathVisible, cc: fClickText?.copyContentVisible, dl: fClickText?.downloadVisible, href: fClickText?.downloadHref, name: fClickText?.downloadName }),
  );
  add(
    "场景 F（A4c）：面板内 Ctrl+A 只选面板正文（含文件内容、不含页面其它正文）",
    fClickText?.ctrlAPrevented === true && fClickText?.ctrlAInPanel === true &&
      String(fClickText?.ctrlASelected ?? "").includes(fixtureTextBodyMarker) && !String(fClickText?.ctrlASelected ?? "").includes("看这两个附件"),
    err(fClickText) || `prevented=${fClickText?.ctrlAPrevented} inPanel=${fClickText?.ctrlAInPanel} sel=${JSON.stringify(String(fClickText?.ctrlASelected ?? "").slice(0, 80))}`,
  );
  add(
    "场景 F（A4）：点图片卡 ⇒ 全屏查看器可见（原图走 /v1/files?path=）",
    fClickImage?.clicked === true && fClickImage.viewerVisible === true && String(fClickImage.src).includes("/v1/files?path="),
    err(fClickImage) || `viewer=${fClickImage?.viewerVisible} src=${String(fClickImage?.src).slice(0, 60)}`,
  );
  add(
    "场景 F（A4）：Esc 先关查看器、再按一次关面板",
    fEscape?.viewerVisibleBefore === true && fEscape.viewerHidden === true && fEscape.panelHidden === true,
    err(fEscape) || JSON.stringify(fEscape ?? {}),
  );
  add(
    "场景 F（A5）：敏感 denylist 路径（AGENT_DIR/auth.json）⇒ 面板写「该路径受保护」，且不产生未捕获错误",
    fDegrade?.cardCount === 1 && fDegrade.panelVisible === true && fDegrade.protectedPath === true && fDegrade.needsToken === false && fDegrade.errs === 0,
    err(fDegrade) || `card=${fDegrade?.cardCount} panel=${fDegrade?.panelVisible} 文案=${String(fDegrade?.text).slice(0, 40)} errs=${fDegrade?.errs}`,
  );
  add(
    "场景 F（A5b）：403 仍显示磁盘路径并提供复制路径（保存到本地隐藏，不诱导 403 下载）",
    fDegrade?.pathVisible === true && fDegrade?.copyPathVisible === true && fDegrade?.downloadHidden === true,
    err(fDegrade) || JSON.stringify({ path: fDegrade?.pathVisible, cp: fDegrade?.copyPathVisible, dlHidden: fDegrade?.downloadHidden }),
  );
  const fChip = (obs.steps ?? []).find((st) => st && st.__fchip) ?? null;
  add(
    "场景 F（web-files-403）：AI 正文文件 chip 不直链导航，403 明说路径受保护，brief 路径真读到正文",
    fChip?.chip === true && fChip?.stayed === true && fChip?.panelVisible === true &&
      fChip?.protectedPath === true && fChip?.needsToken === false && fChip?.uploadRead === true && fChip?.briefRead === true &&
      String(fChip?.briefPath ?? "").includes("/state/agent-handoff/briefs/") && fChip?.errs === 0 &&
      String(fChip?.href ?? "").startsWith("/v1/files?path=") && !/token|csrf/i.test(decodeURIComponent(String(fChip?.href ?? ""))),
    err(fChip) || JSON.stringify(fChip ?? {}),
  );
  // ---- 场景 CSS-GEOM（L-CSS 复核 P2-3：四条像素读数进仓内门）----
  const cssGeom = (obs.steps ?? []).find((step) => step && step.__css === "cssGeom") ?? null;
  add(
    "场景 CSS-GEOM（空白）：30 条空壳 .msg 全隐藏，两条可见气泡间距 = 12px（不是 30×12=360px）",
    cssGeom?.shellTotal === 30 && cssGeom?.shellHidden === 30
      && typeof cssGeom?.gap === "number" && cssGeom.gap >= 6 && cssGeom.gap <= 14,
    err(cssGeom) || `空壳=${cssGeom?.shellHidden}/${cssGeom?.shellTotal} 气泡间距=${cssGeom?.gap}px`,
  );
  add(
    "场景 CSS-GEOM（强度档/模型档）：收成图标按钮（宽 28–40px，不再占两条固定宽栏）",
    typeof cssGeom?.thinkWidth === "number" && cssGeom.thinkWidth >= 28 && cssGeom.thinkWidth <= 40
      && typeof cssGeom?.modelWidth === "number" && cssGeom.modelWidth >= 28 && cssGeom.modelWidth <= 40,
    err(cssGeom) || `强度=${cssGeom?.thinkWidth}px 模型=${cssGeom?.modelWidth}px`,
  );
  // dispatch-r13 U6：搜索行右侧固定一颗「设置」（#btn-settings 46px + 8px gap 从搜索行吃掉）⇒
  // 1000px 视口下 264px 抽屉里 #session-search 实测 189px（此前 240+）；门槛按新形状收紧到 ≥170px
  // （仍能保证「搜索框不被压没」，同时 #btn-settings 必须在行内作为负向条件守卫）。
  add(
    "场景 CSS-GEOM（侧栏）：宽 264px、搜索框 ≥170px 且与右侧「设置」同排（U6 后按实测收紧）、刷新键在排序行内且与排序键同排（top 差 ≤2px）",
    cssGeom?.drawerWidth === 264 && typeof cssGeom?.searchWidth === "number" && cssGeom.searchWidth >= 170
      && cssGeom?.refreshInSortRow === true && cssGeom?.sameLine === true
      && cssGeom?.settingsSameRow === true,
    err(cssGeom) || `抽屉=${cssGeom?.drawerWidth}px 搜索=${cssGeom?.searchWidth}px 同排=${cssGeom?.sameLine} 在排序行=${cssGeom?.refreshInSortRow} 设置同排=${cssGeom?.settingsSameRow}`,
  );
  return results;
}

/**
 * web-layout-r1 / web-fix-r2 P7 的棘轮值与判据。
 *
 * 基线（**P7 改前**的真 DOM 读数，RESEARCH §7.0）：1400×900 正文 712/900 = 0.791，两条占位横条
 * 各 40px（合计 80px）；420×800 窄屏比 0.766。P7 真悬浮后：宽屏 0.85+（实测见运行日志）、
 * chromeSum 只剩 `#peek-note` 流内行（≤24px）。棘轮只许收紧。
 */
const LAYOUT_RATCHET = {
  /** G1：`#messages.clientHeight / innerHeight` 下限（1400×900；P7 冻结 ≥0.85；dispatch-r12 §1.2d
   *  composer 右侧改成上下两行三列（用户要求减少固定宽度占用）后实测 0.817 ⇒ 更新为 0.81，诚实反映两行成本）。 */
  messagesRatio: 0.81,
  /** G4：同上口径的下限（420×800 窄屏；P7 改前 0.766，真悬浮后 0.83+）。 */
  messagesRatioNarrow: 0.8,
  /** G2：除 `.topbar` 外的常驻占位条总高上限（CSS px，两个视口同口径）。
   *  改前 80px（两条占位横条）⇒ P7 真悬浮后 0；只剩 `#peek-note` 流内行（≈17px）。 */
  chromeSum: 24,
  /** D1b：顶栏必须仍是**一行**（A 并进去后不许把它撑成两行）。改前/改后都是 49px。 */
  topbarHeight: 49,
  /** D4：窄屏下输入框至少留这么宽（420px 视口里控件的固定宽度不能把输入挤没）。 */
  promptMinWidth: 60,
  /** PLAN §2 的余量口径：条件条（`#attachments`/`#ui-requests`）出现时最多再吃掉这么多纵向空间，
   *  扣掉后正文比仍须 ≥ PLAN G1 的 0.62。取两行 chip/卡片的高度（96px）当上限。 */
  conditionalRowsPx: 96,
};

/**
 * 场景 G / G-ROLL 的判据（真 DOM 读数：宽屏 / 窄屏 / 贴底-上滚-点击；D3′ 四条替代旧 D3 零重叠）。
 * @param {any} obs `render()` 的观测结果
 * @returns {Array<{name:string, ok:boolean, detail:string}>}
 */
function layoutChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const gs = (obs.steps ?? []).filter((step) => step && step.__g);
  const [wide, narrow] = gs;
  const roll = (obs.steps ?? []).find((step) => step && step.__gRoll);
  const err = (v) => (v?.__error ? `页面求值异常：${v.__error}` : "");
  const brief = (g) =>
    g
      ? `viewport=${g.viewport?.width}×${g.viewport?.height} 正文=${g.messagesHeight}px ratio=${g.ratio} `
        + `固定条=[${(g.chrome ?? []).map((row) => `${row.id}:${row.height}`).join(" ")}] 合计=${g.chromeSum}px topbar=${g.topbarHeight}px`
      : "（没有读数）";
  const floatBrief = (g) =>
    g
      ? `行高=[${(g.rowHeights ?? []).join(",")}] flowΔ=${g.flexFlowDelta}px pos=[${(g.rowPosition ?? []).join(",")}] `
        + `ptr=[${(g.rowPointer ?? []).join(",")}] 胶囊ptr=[${(g.pillPointer ?? []).join(",")}] `
        + `paddingBottom=${g.paddingBottom}px 胶囊高=${g.pillHeight}px 可达余量=${g.reachGap}px `
        + `顶可达=${g.topReachGap}px`
      : "（没有读数）";
  const reachOk = (g) => typeof g?.reachGap === "number" && g.reachGap >= 4 && g.scrollable === true;
  const structureOk = (g) =>
    Array.isArray(g?.rowHeights) && g.rowHeights.length === 2 && g.rowHeights.every((h) => h <= 1)
    && typeof g.flexFlowDelta === "number" && g.flexFlowDelta <= 2
    && Array.isArray(g.rowPosition) && g.rowPosition.length === 2 && g.rowPosition.every((p) => p === "absolute");
  const pointerOk = (g) =>
    Array.isArray(g?.rowPointer) && g.rowPointer.length === 2 && g.rowPointer.every((p) => p === "none")
    && Array.isArray(g.pillPointer) && g.pillPointer.length >= 2 && g.pillPointer.every((p) => p === "auto");
  const topReachOk = (g) => typeof g?.topReachGap === "number" && g.topReachGap >= 4;
  const paddingOk = (g) =>
    typeof g?.paddingBottom === "number" && typeof g?.pillHeight === "number"
    && g.paddingBottom >= g.pillHeight + 8 && reachOk(g) && topReachOk(g);
  const D5_IDS = ["act-usage", "btn-load-history", "btn-jump-oldest", "btn-jump", "peek-note"];
  const d5 = (g) => D5_IDS.filter((id) => g?.clickable?.[id] !== true);

  add(
    `场景 G（G1）：正文可视高度 ≥ ${Math.round(LAYOUT_RATCHET.messagesRatio * 100)}% 视口高（棘轮，宽屏）`,
    typeof wide?.ratio === "number" && wide.ratio >= LAYOUT_RATCHET.messagesRatio,
    err(wide) || brief(wide),
  );
  add(
    "场景 G（D1b）：顶栏仍是一行（A 并进三颗图标没把它撑成两行）",
    typeof wide?.topbarHeight === "number" && wide.topbarHeight <= LAYOUT_RATCHET.topbarHeight,
    err(wide) || `topbar=${wide?.topbarHeight}px ≤ ${LAYOUT_RATCHET.topbarHeight}px；${brief(wide)}`,
  );
  add(
    "场景 G（G5b）：条件条（附件缩略/UI 请求）再出现 96px 也挤不破 G1 底线（余量判据）",
    typeof wide?.messagesHeight === "number" && typeof wide?.viewport?.height === "number"
      && (wide.messagesHeight - LAYOUT_RATCHET.conditionalRowsPx) / wide.viewport.height >= 0.62,
    err(wide) || `正文 ${wide?.messagesHeight}px − 条件条 ${LAYOUT_RATCHET.conditionalRowsPx}px `
      + `⇒ ${((wide?.messagesHeight - LAYOUT_RATCHET.conditionalRowsPx) / (wide?.viewport?.height || 1)).toFixed(3)} ≥ 0.62`,
  );
  add(
    `场景 G（G2）：除顶栏外的常驻占位条总高 ≤ ${LAYOUT_RATCHET.chromeSum}px（棘轮，宽屏；只剩 peek-note 流内行）`,
    typeof wide?.chromeSum === "number" && wide.chromeSum <= LAYOUT_RATCHET.chromeSum,
    err(wide) || brief(wide),
  );
  add(
    "场景 G（D2a）：B 条里「↑ 最早」与「加载更早」对胶囊量同排（top 差 ≤ 2px）且贴消息区上沿（top×full）",
    typeof wide?.bTopGap === "number" && wide.bTopGap <= 2
      && typeof wide.oldestTopGap === "number" && wide.oldestTopGap >= -1 && wide.oldestTopGap <= 24,
    err(wide) || `top 差=${wide?.bTopGap}px 距消息区顶=${wide?.oldestTopGap}px 下沿=[${wide?.bBottoms}] 正文顶=${wide?.messagesTop}`,
  );
  add(
    "场景 G（D2b）：D 条里「↓ 最新」右对齐贴 composer 上方（bottom×full）；只读提示已搬出（在 composer 内）",
    typeof wide?.latestRightGap === "number" && wide.latestRightGap >= 0 && wide.latestRightGap <= 24
      && typeof wide.latestBottomGap === "number" && wide.latestBottomGap >= 0 && wide.latestBottomGap <= 24
      && wide.peekInComposer === true && wide.peekInJumpRow === false,
    err(wide) || `右沿距=${wide?.latestRightGap}px 下沿距 composer=${wide?.latestBottomGap}px `
      + `peek 在 composer=${wide?.peekInComposer} 在 jump-row=${wide?.peekInJumpRow}`,
  );
  add(
    "场景 G（D3′①）：两条行容器零高 + 不占 flex flow（与 display:none 差 ≤2px）+ position:absolute（禁 fixed）",
    structureOk(wide) && structureOk(narrow),
    err(wide) || err(narrow) || `宽屏 ${floatBrief(wide)} ｜ 窄屏 ${floatBrief(narrow)}`,
  );
  add(
    "场景 G（D3′②）：行容器 pointer-events:none，胶囊 pointer-events:auto（不偷滚动手势/选字）",
    pointerOk(wide) && pointerOk(narrow),
    err(wide) || err(narrow) || `宽屏 ${floatBrief(wide)} ｜ 窄屏 ${floatBrief(narrow)}`,
  );
  add(
    "场景 G（D3′③）：#messages 上下都可达 —— padding-top 让首条正文在「↑ 最早」胶囊底之下（≥4px）、padding-bottom ≥ 胶囊高+8 且末行 bottom ≤ 胶囊 top-4",
    paddingOk(wide) && paddingOk(narrow),
    err(wide) || err(narrow)
      || `宽屏 ${floatBrief(wide)} 首条顶=${wide?.firstContentTop} 上胶囊底=${wide?.oldestPillBottom} 末行底=${wide?.lastBubbleBottom} 胶囊顶=${wide?.nominalPillTop} `
      + `｜ 窄屏 ${floatBrief(narrow)} 首条顶=${narrow?.firstContentTop} 上胶囊底=${narrow?.oldestPillBottom} 末行底=${narrow?.lastBubbleBottom} 胶囊顶=${narrow?.nominalPillTop}`,
  );
  add(
    "场景 G（D3′④ + X18）：贴底时双键都不可见；上滚 400px 只弹「↑ 最早」；下滚一截只弹「↓ 最新」；点击回底并再次隐藏",
    roll?.atBottom?.pinned === true && roll?.atBottom?.latest?.visible === false && roll?.atBottom?.oldest?.visible === false
      && roll?.up?.pinned === false && roll?.up?.oldest?.visible === true && roll?.up?.oldest?.opacity === "1"
      && roll?.up?.latest?.visible === false
      && roll?.moved >= 380
      && roll?.down?.pinned === false && roll?.down?.latest?.visible === true && roll?.down?.latest?.opacity === "1"
      && roll?.down?.oldest?.visible === false
      && roll?.clicked?.pinned === true
      && roll?.clicked?.latest?.visible === false
      && roll.clicked.scrollHeight - roll.clicked.scrollTop - roll.clicked.clientHeight <= 2,
    err(roll) || `贴底[两者可见=${roll?.atBottom?.latest?.visible}/${roll?.atBottom?.oldest?.visible} pinned=${roll?.atBottom?.pinned} dir=${roll?.atBottom?.direction}] `
      + `上滚 400[最早=${roll?.up?.oldest?.visible} 最新=${roll?.up?.latest?.visible} pinned=${roll?.up?.pinned} dir=${roll?.up?.direction} moved=${roll?.moved}] `
      + `下滚一截[最早=${roll?.down?.oldest?.visible} 最新=${roll?.down?.latest?.visible} dir=${roll?.down?.direction}] `
      + `点击[最新=${roll?.clicked?.latest?.visible} pinned=${roll?.clicked?.pinned} 距底=${(roll?.clicked?.scrollHeight ?? 0) - (roll?.clicked?.scrollTop ?? 0) - (roll?.clicked?.clientHeight ?? 0)}]`,
  );
  const wheel = (obs.steps ?? []).find((step) => step && step.__gWheel);
  const wheelDetail = wheel
    ? `before=${wheel.before} 上滚=${wheel.up?.scrollTop}(prevented=${wheel.up?.prevented}) `
      + `下滚=${wheel.down?.scrollTop}(prevented=${wheel.down?.prevented}) 聚焦=${wheel.focused}/`
      + `${wheel.focusUp?.scrollTop} 行空白=${wheel.onRow?.scrollTop}(prevented=${wheel.onRow?.prevented}) `
      + `点击后距底=${wheel.clickedDistance}`
    : "（没有读数）";
  add(
    "场景 G（D3′⑤）：滚轮落在「↑ 最早 / ↓ 最新」胶囊上照样滚正文（-120/+80 同步生效且 preventDefault），焦点/点击/行空白不接管不破坏",
    wheel?.present === true
      && wheel?.up?.prevented === true && typeof wheel.before === "number"
      && Math.abs(wheel.up.scrollTop - (wheel.before - 120)) <= 2
      && wheel?.down?.prevented === true
      && Math.abs(wheel.down.scrollTop - (wheel.up.scrollTop + 80)) <= 2
      && wheel?.focused === true && wheel?.focusUp?.prevented === true
      && Math.abs(wheel.focusUp.scrollTop - (wheel.down.scrollTop - 60)) <= 2
      && wheel?.onRow?.prevented === false
      && wheel?.onRow?.scrollTop === wheel?.focusUp?.scrollTop
      && wheel?.afterRow === wheel?.focusUp?.scrollTop
      && wheel?.clickedAtBottom === true,
    err(wheel) || wheelDetail,
  );
  add(
    `场景 G（D4）：窄屏 420×800 正文比 ≥ ${LAYOUT_RATCHET.messagesRatioNarrow} 且固定条 ≤ ${LAYOUT_RATCHET.chromeSum}px`,
    typeof narrow?.ratio === "number" && narrow.ratio >= LAYOUT_RATCHET.messagesRatioNarrow
      && typeof narrow.chromeSum === "number" && narrow.chromeSum <= LAYOUT_RATCHET.chromeSum,
    err(narrow) || brief(narrow),
  );
  add(
    "场景 G（D4）：窄屏下 B/D 仍各自对胶囊同排/贴边、零溢出、顶栏仍一行",
    narrow?.bTopGap <= 2
      && typeof narrow?.oldestTopGap === "number" && narrow.oldestTopGap >= -1 && narrow.oldestTopGap <= 24
      && typeof narrow?.latestRightGap === "number" && narrow.latestRightGap >= 0 && narrow.latestRightGap <= 24
      && typeof narrow?.latestBottomGap === "number" && narrow.latestBottomGap >= 0 && narrow.latestBottomGap <= 24
      && narrow?.peekInComposer === true && narrow?.peekInJumpRow === false
      && structureOk(narrow) && pointerOk(narrow) && paddingOk(narrow)
      && typeof narrow?.topbarHeight === "number" && narrow.topbarHeight <= LAYOUT_RATCHET.topbarHeight,
    err(narrow) || `top 差=${narrow?.bTopGap} 距顶=${narrow?.oldestTopGap} 右沿距=${narrow?.latestRightGap} 下沿距=${narrow?.latestBottomGap} `
      + `topbar=${narrow?.topbarHeight}px ｜ ${floatBrief(narrow)}`,
  );
  add(
    "场景 G（D4）：窄屏无横向溢出（scrollWidth ≤ clientWidth + 1、发送键与输入框仍在视口内）",
    typeof narrow?.scrollWidth === "number" && typeof narrow?.clientWidth === "number"
      && narrow.scrollWidth <= narrow.clientWidth + 1
      && typeof narrow?.sendRight === "number" && narrow.sendRight <= narrow.viewport.width + 1
      && typeof narrow?.promptWidth === "number" && narrow.promptWidth >= LAYOUT_RATCHET.promptMinWidth
      && Array.isArray(narrow?.composerOverflowIds) && narrow.composerOverflowIds.length === 0,
    err(narrow) || `scrollWidth=${narrow?.scrollWidth} clientWidth=${narrow?.clientWidth} `
      + `发送键右沿=${narrow?.sendRight} 视口宽=${narrow?.viewport?.width} 输入框宽=${narrow?.promptWidth} `
      + `横溢控件=[${(narrow?.composerOverflowIds ?? []).join(",")}]`,
  );
  add(
    "场景 G（D5）：用量/子代理徽标/加载更早/↑ 最早/↓ 最新/只读提示 全在 DOM 且可点（宽屏；压缩在 ⋯ 菜单）",
    d5(wide).length === 0,
    err(wide) || `不可点/缺失=[${d5(wide).join(",")}]`,
  );
  add(
    "场景 G（D5）：窄屏同样六件全在且可点（功能不减；压缩在 ⋯ 菜单）",
    d5(narrow).length === 0,
    err(narrow) || `不可点/缺失=[${d5(narrow).join(",")}]`,
  );
  const pieOk = (g) => {
    const p = g?.usagePie;
    return p?.svg === true && p.segs === 4 && p.visible === true
      && p.width >= 12 && p.width <= 20 && p.height >= 12 && p.height <= 20
      && p.text === "" && typeof p.ariaLabel === "string" && p.ariaLabel.length > 0
      && typeof p.title === "string" && p.title.length > 0
      && p.svgAriaHidden === "true" && p.svgFocusable === "false"
      && Array.isArray(p.segFills) && p.segFills.length === 1 && p.segFills[0] !== "none";
  };
  const pieBrief = (g) =>
    `svg=${g?.usagePie?.svg} segs=${g?.usagePie?.segs} 几何=${g?.usagePie?.width}×${g?.usagePie?.height} `
    + `visible=${g?.usagePie?.visible} text=「${g?.usagePie?.text}」 aria=${g?.usagePie?.ariaLabel} `
    + `hidden=${g?.usagePie?.svgAriaHidden} focusable=${g?.usagePie?.svgFocusable} fill=[${(g?.usagePie?.segFills ?? []).join(",")}]`;
  add(
    "场景 G（N2）：顶栏用量是四等份饼图 SVG（16×16 可见 + 恰 4 扇区 + 无 ◔ 文本 + aria-label/title 仍在）",
    pieOk(wide) && pieOk(narrow),
    err(wide) || err(narrow) || `宽屏 ${pieBrief(wide)} ｜ 窄屏 ${pieBrief(narrow)}`,
  );
  add(
    "场景 G（N2）：点顶栏用量仍开 #usage-stats 弹层（宽/窄屏都真点）",
    wide?.usageOpens === true && narrow?.usageOpens === true,
    err(wide) || err(narrow) || `宽屏 opens=${wide?.usageOpens} 窄屏 opens=${narrow?.usageOpens}`,
  );
  const gaugeOk = (g) => {
    const u = g?.usageGauge;
    if (!u || !Array.isArray(u.probes)) return false;
    const byPct = new Map(u.probes.map((p) => [String(p.pct), p]));
    const litAt = (pct) => byPct.get(String(pct))?.lit;
    const zeroOp = byPct.get(String(0))?.opacities ?? [];
    const oneOp = byPct.get(String(25))?.opacities ?? [];
    const fullOp = byPct.get(String(100))?.opacities ?? [];
    return u.initial?.lit === 0
      && g?.usagePie?.lit === 0
      && Array.isArray(u.initial?.opacities) && u.initial.opacities.length === 4 && u.initial.opacities.every((o) => o < 1)
      && litAt(0) === 0 && litAt(24.9) === 0 && litAt(25) === 1 && litAt(50) === 2
      && litAt(75) === 3 && litAt(100) === 4 && litAt(150) === 4
      && zeroOp.length === 4 && zeroOp.every((o) => o < 1)
      && oneOp.length === 4 && oneOp[0] === 1 && oneOp.slice(1).every((o) => o < 1)
      && fullOp.length === 4 && fullOp.every((o) => o === 1)
      && u.noContext?.lit === 0 && u.cleared?.lit === 0;
  };
  const gaugeBrief = (g) => {
    const u = g?.usageGauge;
    if (!u) return "（没有读数）";
    return `initial=${u.initial?.lit} probes=${(u.probes ?? []).map((p) => `${p.pct}:${p.lit}`).join(",")} `
      + `noCtx=${u.noContext?.lit} cleared=${u.cleared?.lit} `
      + `op初始=[${(u.initial?.opacities ?? []).join(",")}] op100=[${(u.probes?.find((p) => p.pct === 100)?.opacities ?? []).join(",")}]`;
  };
  add(
    "场景 G（N2-gauge）：饼图按 25/50/75/100 基线点亮（会话开始/0% ⇒ 0 格，清会话回 0 格；阴控 0% 亮 4 格必红）",
    gaugeOk(wide) && gaugeOk(narrow),
    err(wide) || err(narrow) || `宽屏 ${gaugeBrief(wide)} ｜ 窄屏 ${gaugeBrief(narrow)}`,
  );
  return results;
}

/** 场景 I（web-fix-r2 P7b）判据：折叠态记忆在真实 jumpToOldest 整屏重画后回放。 */
function foldChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const iSteps = (obs.steps ?? []).filter((step) => step && step.__i);
  const setup = iSteps.find((s) => s.__i === "setup");
  const opened = iSteps.find((s) => s.__i === "open");
  const rebuilt = iSteps.find((s) => s.__i === "rebuild");
  const collapsed = iSteps.find((s) => s.__i === "collapse");
  const err = (v) => (v?.__error ? `页面求值异常：${v.__error}` : "");
  add(
    "场景 I（I1）：一轮 3 条中间消息+汇报默认闭合（过程 · 思考 3 轮、调用工具 3 次），过程组内默认只展开最近一次工具/思考，真点组头+思考块+工具卡后展开并记 touched",
    setup?.groupCount === 1 && setup?.open === false && setup?.toolCards === 3 && setup?.thinking === 3
      && typeof setup?.label === "string" && setup.label.includes("过程 · 思考 3 轮、调用工具 3 次")
      && opened?.touched === true && opened?.open === true && opened?.thinkOpen === true && opened?.cardOpen === true
      && Boolean(opened?.thinkKey) && Boolean(opened?.cardKey)
      && setup?.openCount === 1 && setup?.opens?.["tool:i-tool-3"] === true,
    err(setup) || err(opened)
      || `组数=${setup?.groupCount} 初态 open=${setup?.open} label=「${setup?.label}」 点后 touched=${opened?.touched} `
        + `open=${opened?.open} think=${opened?.thinkOpen}/${opened?.thinkKey} card=${opened?.cardOpen}/${opened?.cardKey}`,
  );
  const beforeOpens = JSON.stringify(opened?.opens ?? null);
  const afterOpens = JSON.stringify(rebuilt?.after?.opens ?? null);
  add(
    "场景 I（I2/I3）：真实 jumpToOldest 整屏重画后，组仍展开 + 组头文案回放 + 思考/工具子块展开态逐一回放",
    rebuilt?.rebuilt === true && rebuilt?.after?.groupKey === rebuilt?.before?.groupKey
      && rebuilt?.after?.open === true && rebuilt?.after?.label === "过程 · 思考 3 轮、调用工具 3 次"
      && typeof rebuilt?.after?.label === "string" && rebuilt.after.label.includes("过程 · 思考 3 轮、调用工具 3 次")
      && (rebuilt?.after?.openCount ?? 0) >= 2
      && beforeOpens === afterOpens
      && rebuilt?.errs === 0,
    err(rebuilt) || `rebuilt=${rebuilt?.rebuilt} key=${rebuilt?.before?.groupKey}->${rebuilt?.after?.groupKey} `
      + `open=${rebuilt?.after?.open} label=「${rebuilt?.after?.label}」 opens=${beforeOpens} -> ${afterOpens} errs=${rebuilt?.errs}`,
  );
  add(
    "场景 I（I4）：用户再收起组 + 同轮流式 live 项(auto=open)重画后仍收起（记忆覆盖 auto）",
    collapsed?.collapsed?.open === false && collapsed?.rebuilt === true
      && collapsed?.afterKey === collapsed?.collapsed?.key && collapsed?.afterOpen === false
      && collapsed?.groupCount >= 2 && collapsed?.liveGroupOpen === true
      && collapsed?.errs === 0,
    err(collapsed) || `收起=${collapsed?.collapsed?.open} rebuilt=${collapsed?.rebuilt} key=${collapsed?.afterKey} `
      + `open=${collapsed?.afterOpen} 组数=${collapsed?.groupCount} live组=${collapsed?.liveGroupKey}/open=${collapsed?.liveGroupOpen} errs=${collapsed?.errs}`,
  );
  return results;
}

// ------------------------------------------------- 验收测试单元注册表（acceptance-test-units-r1 阶段 1）
// 单元 id 一律用 `/` 分隔（`web-render/scenario-*` / `web-render/control/*`）。本表只登记选择器与元数据，
// 断言谓词原样留在上方 `*Checks` 与下方 selftest 分支；阶段 1 不拆文件、不改判据。
const UNIT_FILE = "test/web-render.mjs";

/** 阴控 root 注册表：group = 变异组单元 id；每项 = 一个 `*ROOT` 坏 web root（也是可单独 `--only` 的 root 单元）。 */
const CONTROL_ROOT_SPECS = [
  { group: "web-render/control/grouping", cover: ["web-render/scenario-A"], const: "GROUPING_BUG_ROOT", id: "web-render/control/grouping/grouping-bug" },
  { group: "web-render/control/panels", cover: ["web-render/boot-smoke"], const: "PANELS_BUG_ROOT", id: "web-render/control/panels/panels-bug" },
  { group: "web-render/control/jump-fixed", cover: ["web-render/scenario-C"], const: "JUMP_FIXED_BUG_ROOT", id: "web-render/control/jump-fixed/jump-fixed-bug" },
  { group: "web-render/control/e", cover: ["web-render/scenario-E"], const: "PER_MESSAGE_BUG_ROOT", id: "web-render/control/e/per-message-bug" },
  { group: "web-render/control/e", cover: ["web-render/scenario-E"], const: "FIRSTBLOCK_KEY_BUG_ROOT", id: "web-render/control/e/firstblock-key-bug" },
  { group: "web-render/control/e", cover: ["web-render/scenario-E"], const: "NO_FLUSH_BUG_ROOT", id: "web-render/control/e/no-flush-bug" },
  { group: "web-render/control/e", cover: ["web-render/scenario-E"], const: "SINGLE_MSG_N_BUG_ROOT", id: "web-render/control/e/single-msg-n-bug" },
  { group: "web-render/control/e", cover: ["web-render/scenario-E"], const: "PER_MSG_META_BUG_ROOT", id: "web-render/control/e/per-msg-meta-bug" },
  { group: "web-render/control/f", cover: ["web-render/scenario-F"], const: "ATTACH_NO_STRIP_ROOT", id: "web-render/control/f/attach-no-strip" },
  { group: "web-render/control/f", cover: ["web-render/scenario-F"], const: "ATTACH_NO_IMG_ROOT", id: "web-render/control/f/attach-no-img" },
  { group: "web-render/control/f", cover: ["web-render/scenario-F"], const: "ATTACH_EMPTY_PANEL_ROOT", id: "web-render/control/f/attach-empty-panel" },
  { group: "web-render/control/f", cover: ["web-render/scenario-F"], const: "ATTACH_CARDS_BELOW_ROOT", id: "web-render/control/f/attach-cards-below" },
  { group: "web-render/control/f", cover: ["web-render/scenario-F"], const: "ATTACH_CHIP_DIRECT_ROOT", id: "web-render/control/f/attach-chip-direct" },
  { group: "web-render/control/g", cover: ["web-render/scenario-G"], const: "SESSION_ACTIONS_ROW_BUG_ROOT", id: "web-render/control/g/session-actions-row-bug" },
  { group: "web-render/control/g", cover: ["web-render/scenario-G"], const: "OLDEST_OWN_ROW_BUG_ROOT", id: "web-render/control/g/oldest-own-row-bug" },
  { group: "web-render/control/g", cover: ["web-render/scenario-G"], const: "JUMP_ROW_FIXED_BUG_ROOT", id: "web-render/control/g/jump-row-fixed-bug" },
  { group: "web-render/control/g", cover: ["web-render/scenario-G"], const: "INFLOW_ROWS_BUG_ROOT", id: "web-render/control/g/inflow-rows-bug" },
  { group: "web-render/control/g", cover: ["web-render/scenario-G"], const: "PTR_EVENTS_BUG_ROOT", id: "web-render/control/g/ptr-events-bug" },
  { group: "web-render/control/g", cover: ["web-render/scenario-G"], const: "WHEEL_SWALLOW_BUG_ROOT", id: "web-render/control/g/wheel-swallow-bug" },
  { group: "web-render/control/g", cover: ["web-render/scenario-G"], const: "NO_PADDING_BUG_ROOT", id: "web-render/control/g/no-padding-bug" },
  { group: "web-render/control/g", cover: ["web-render/scenario-G"], const: "NO_TOP_PADDING_BUG_ROOT", id: "web-render/control/g/no-top-padding-bug" },
  { group: "web-render/control/g", cover: ["web-render/scenario-G"], const: "ALWAYS_VISIBLE_BUG_ROOT", id: "web-render/control/g/always-visible-bug" },
  { group: "web-render/control/g", cover: ["web-render/scenario-G"], const: "COMPOSER_WIDE_BUG_ROOT", id: "web-render/control/g/composer-wide-bug" },
  { group: "web-render/control/g", cover: ["web-render/scenario-G"], const: "USAGE_PIE_BUG_ROOT", id: "web-render/control/g/usage-pie-bug" },
  { group: "web-render/control/g", cover: ["web-render/scenario-G"], const: "USAGE_PIE_GAUGE_BUG_ROOT", id: "web-render/control/g/usage-pie-gauge-bug" },
  { group: "web-render/control/css-geom", cover: ["web-render/scenario-CSS-GEOM"], const: "CSS_NO_HIDE_ROOT", id: "web-render/control/css-geom/css-no-hide" },
  { group: "web-render/control/css-geom", cover: ["web-render/scenario-CSS-GEOM"], const: "CSS_SELECT_MIN_ROOT", id: "web-render/control/css-geom/css-select-min" },
  { group: "web-render/control/css-geom", cover: ["web-render/scenario-CSS-GEOM"], const: "CSS_SIDEBAR_WIDE_ROOT", id: "web-render/control/css-geom/css-sidebar-wide" },
  { group: "web-render/control/h", cover: ["web-render/scenario-H", "web-render/scenario-H-LIVE"], const: "NO_RESTORE_ROOT", id: "web-render/control/h/no-restore" },
  { group: "web-render/control/h", cover: ["web-render/scenario-H", "web-render/scenario-H-LIVE"], const: "NO_COMPENSATION_ROOT", id: "web-render/control/h/no-compensation" },
  { group: "web-render/control/h", cover: ["web-render/scenario-H", "web-render/scenario-H-LIVE"], const: "NO_MUTEX_ROOT", id: "web-render/control/h/no-mutex" },
  { group: "web-render/control/h", cover: ["web-render/scenario-H", "web-render/scenario-H-LIVE"], const: "NO_FOLLOW_GATE_ROOT", id: "web-render/control/h/no-follow-gate" },
  { group: "web-render/control/h", cover: ["web-render/scenario-H", "web-render/scenario-H-LIVE"], const: "TOOLCARD_SNAPS_ROOT", id: "web-render/control/h/toolcard-snaps" },
  { group: "web-render/control/h", cover: ["web-render/scenario-H", "web-render/scenario-H-LIVE"], const: "LEGACY_FOLLOW_GATE_ROOT", id: "web-render/control/h/legacy-follow-gate" },
  { group: "web-render/control/h", cover: ["web-render/scenario-H", "web-render/scenario-H-LIVE"], const: "U3_NO_REBASE_ROOT", id: "web-render/control/h/u3-no-rebase" },
  { group: "web-render/control/i", cover: ["web-render/scenario-I"], const: "I_RECALL_NULL_ROOT", id: "web-render/control/i/recall-null" },
  { group: "web-render/control/i", cover: ["web-render/scenario-I"], const: "I_NO_REMEMBER_ROOT", id: "web-render/control/i/no-remember" },
  { group: "web-render/control/i", cover: ["web-render/scenario-I"], const: "I_AUTO_FIRST_ROOT", id: "web-render/control/i/auto-first" },
  { group: "web-render/control/n", cover: ["web-render/scenario-N"], const: "N_OLD_AUTO_ROOT", id: "web-render/control/n/old-auto" },
  { group: "web-render/control/n", cover: ["web-render/scenario-N"], const: "N_NO_TOUCHED_PRIORITY_ROOT", id: "web-render/control/n/no-touched-priority" },
  { group: "web-render/control/tq", cover: ["web-render/scenario-T", "web-render/scenario-Q2"], const: "T_NO_KEY_ROOT", id: "web-render/control/tq/t-no-key" },
  { group: "web-render/control/tq", cover: ["web-render/scenario-T", "web-render/scenario-Q2"], const: "T_NO_REPLAY_ROOT", id: "web-render/control/tq/t-no-replay" },
  { group: "web-render/control/tq", cover: ["web-render/scenario-T", "web-render/scenario-Q2"], const: "Q_NO_RESTORE_ROOT", id: "web-render/control/tq/q-no-restore" },
  { group: "web-render/control/tq", cover: ["web-render/scenario-T", "web-render/scenario-Q2"], const: "Q_NO_STRIP_ROOT", id: "web-render/control/tq/q-no-strip" },
  { group: "web-render/control/tq", cover: ["web-render/scenario-Q2"], const: "Q_RESTORE_IMAGE_ROOT", id: "web-render/control/tq/q-restore-image" },
  { group: "web-render/control/tq", cover: ["web-render/scenario-Q2"], const: "Q_DEQUEUE_ALL_KEEP_RECORDS_ROOT", id: "web-render/control/tq/q-dequeue-all-keep-records" },
  { group: "web-render/control/slash", cover: ["web-render/scenario-SLASH"], const: "SLASH_ROUTE_BUG_ROOT", id: "web-render/control/slash/route-bug" },
  { group: "web-render/control/slash", cover: ["web-render/scenario-SLASH"], const: "SLASH_NO_SUB_BUG_ROOT", id: "web-render/control/slash/no-sub-bug" },
  { group: "web-render/control/u3u6", cover: ["web-render/scenario-U3", "web-render/scenario-U6"], const: "U6_NO_FLOOR_ROOT", id: "web-render/control/u3u6/u6-no-floor" },
  { group: "web-render/control/u3u6", cover: ["web-render/scenario-U3", "web-render/scenario-U6"], const: "U3_OLD_LAYOUT_ROOT", id: "web-render/control/u3u6/u3-old-layout" },
  { group: "web-render/control/u3u6", cover: ["web-render/scenario-U3", "web-render/scenario-U6"], const: "W2_COMPOSER_COL_ROOT", id: "web-render/control/u3u6/w2-composer-col" },
  { group: "web-render/control/u3u6", cover: ["web-render/scenario-U3", "web-render/scenario-U6"], const: "W2_GUTTER_BUG_ROOT", id: "web-render/control/u3u6/w2-gutter-bug" },
  { group: "web-render/control/u3u6", cover: ["web-render/scenario-U3", "web-render/scenario-U6"], const: "W2_GROUP_COLOR_BUG_ROOT", id: "web-render/control/u3u6/w2-group-color-bug" },
  { group: "web-render/control/u3u6", cover: ["web-render/scenario-U3", "web-render/scenario-U6"], const: "PIN_NO_MARK_ROOT", id: "web-render/control/u3u6/pin-no-mark" },
  { group: "web-render/control/r13", cover: ["web-render/scenario-R13"], const: "R13_OLD_U1_ROOT", id: "web-render/control/r13/old-u1" },
  { group: "web-render/control/r13", cover: ["web-render/scenario-R13"], const: "R13_MULTI_OLD_ROOT", id: "web-render/control/r13/multi-old" },
  { group: "web-render/control/r13-att", cover: ["web-render/scenario-R13-ATT"], const: "R13_ATT_OLD_ROOT", id: "web-render/control/r13-att/old-att" },
  { group: "web-render/control/r13-global", cover: ["web-render/scenario-R13-GLOBAL"], const: "R13_GLOBAL_OLD_ROOT", id: "web-render/control/r13-global/old-global" },
  { group: "web-render/control/locale", cover: ["web-render/scenario-LOCALE"], const: "LOCALE_EMPTY_EN_ROOT", id: "web-render/control/locale/empty-en" },
  { group: "web-render/control/qr", cover: ["web-render/scenario-QR"], const: "QR_NO_VERSION_ROOT", id: "web-render/control/qr/no-version" },
  { group: "web-render/control/qr", cover: ["web-render/scenario-QR"], const: "QR_NO_ATTACH_ID_ROOT", id: "web-render/control/qr/no-attach-id" },
  { group: "web-render/control/qr", cover: ["web-render/scenario-QR"], const: "QR_NO_LEGACY_ROOT", id: "web-render/control/qr/no-legacy" },
  { group: "web-render/control/qr", cover: ["web-render/scenario-QR"], const: "QR_NO_WARN_ROOT", id: "web-render/control/qr/no-warn" },
  { group: "web-render/control/qr", cover: ["web-render/scenario-QR"], const: "QR_TOGGLE_APPEND_ROOT", id: "web-render/control/qr/toggle-append" },
  { group: "web-render/control/qr", cover: ["web-render/scenario-QR"], const: "QR_NO_DEQUEUE_TOKEN_ROOT", id: "web-render/control/qr/no-dequeue-token" },
  { group: "web-render/control/qr", cover: ["web-render/scenario-QR"], const: "QR_NO_INVALID_REFRESH_ROOT", id: "web-render/control/qr/no-invalid-refresh" },
  { group: "web-render/control/ops", cover: ["web-render/scenario-OPS"], const: "OPS_PANEL_BROKEN_ROOT", id: "web-render/control/ops/panel-broken" },
  { group: "web-render/control/all-read", cover: ["web-render/scenario-ALL-READ"], const: "ALL_READ_ONLY_NOW_ROOT", id: "web-render/control/all-read/only-now" },
  { group: "web-render/control/all-read", cover: ["web-render/scenario-ALL-READ"], const: "ALL_READ_NO_BUTTON_ROOT", id: "web-render/control/all-read/no-button" },
  { group: "web-render/control/p", cover: ["web-render/scenario-P"], const: "P_ANCHOR_EARLY_ROOT", id: "web-render/control/p/anchor-early" },
  { group: "web-render/control/p", cover: ["web-render/scenario-P"], const: "P_FULL_REBUILD_ROOT", id: "web-render/control/p/full-rebuild" },
  { group: "web-render/control/p", cover: ["web-render/scenario-P"], const: "P_NO_DIRECTION_ROOT", id: "web-render/control/p/no-direction" },
  { group: "web-render/control/p", cover: ["web-render/scenario-P"], const: "P_NO_COOLDOWN_ROOT", id: "web-render/control/p/no-cooldown" },
  { group: "web-render/control/n4", cover: ["web-render/scenario-N4"], const: "N4_NO_LOCAL_SAVE_ROOT", id: "web-render/control/n4/no-local-save" },
  { group: "web-render/control/n5", cover: ["web-render/scenario-N5"], const: "N5_TEXT_LABEL_BUG_ROOT", id: "web-render/control/n5/text-label" },
  { group: "web-render/control/n5", cover: ["web-render/scenario-N5"], const: "N5_SPEAK_NO_STOP_ROOT", id: "web-render/control/n5/speak-no-stop" },
  { group: "web-render/control/n5", cover: ["web-render/scenario-N5"], const: "N5_REWIND_ARIA_BUG_ROOT", id: "web-render/control/n5/rewind-aria" },
  { group: "web-render/control/rw", cover: ["web-render/scenario-RW"], const: "RW_FORK_BUG_ROOT", id: "web-render/control/rw/fork-bug" },
  { group: "web-render/control/rw", cover: ["web-render/scenario-RW"], const: "RW_NO_STREAM_GUARD_ROOT", id: "web-render/control/rw/no-stream-guard" },
  { group: "web-render/control/rw", cover: ["web-render/scenario-RW"], const: "RW_NO_WARNING_ROOT", id: "web-render/control/rw/no-warning" },
  { group: "web-render/control/rw", cover: ["web-render/scenario-RW"], const: "RW_NO_BLOCK_ANCHOR_ROOT", id: "web-render/control/rw/no-block-anchor" },
  { group: "web-render/control/r9", cover: [], const: "R9_NO_ENTRYID_ROOT", id: "web-render/control/r9/no-entryid" },
];
/** 常量名 → root 单元 id（selftest 分支里给每个 control 对象挂 `unit` 用，避免两处手抄漂移）。 */
const CONTROL_ROOT_ID = Object.fromEntries(CONTROL_ROOT_SPECS.map((s) => [s.const, s.id]));
const CONTROL_ROOT_GROUP = Object.fromEntries(CONTROL_ROOT_SPECS.map((s) => [s.id, s.group]));
const CONTROL_GROUP_IDS = [...new Set(CONTROL_ROOT_SPECS.map((s) => s.group))];

const scenarioUnit = (id, match, timeoutSec = 90) => ({
  id,
  kind: "scenario",
  match,
  covers: [id],
  controls: [...new Set(CONTROL_ROOT_SPECS.filter((s) => s.cover.includes(id)).map((s) => s.group))],
  tier: "browser",
  timeoutSec,
  select: `node test/web-render.mjs --only=${id}`,
});

/** 正常 run 的场景族单元（按现有断言名归族；`--only` 时只报命中单元的结果）。 */
const SCENARIO_UNITS = [
  scenarioUnit("web-render/boot-smoke", /^web 首屏/, 60),
  scenarioUnit("web-render/scenario-A", /^场景 A：/),
  scenarioUnit("web-render/scenario-B", /^场景 B：/),
  scenarioUnit("web-render/scenario-C", /^场景 C：/),
  scenarioUnit("web-render/scenario-CSS-GEOM", /^场景 CSS-GEOM/),
  scenarioUnit("web-render/scenario-E", /^场景 E[：（]/),
  scenarioUnit("web-render/scenario-F", /^场景 F/),
  scenarioUnit("web-render/scenario-G", /^场景 G（/),
  scenarioUnit("web-render/scenario-H", /^场景 H（/),
  scenarioUnit("web-render/scenario-H-LIVE", /^场景 H-LIVE/),
  scenarioUnit("web-render/scenario-I", /^场景 I（/),
  scenarioUnit("web-render/scenario-J", /^场景 J（/),
  scenarioUnit("web-render/scenario-K", /^场景 K（/),
  scenarioUnit("web-render/scenario-L", /^场景 L（/),
  scenarioUnit("web-render/scenario-LOCALE", /^场景 LOCALE/, 60),
  scenarioUnit("web-render/scenario-M", /^场景 M（/),
  scenarioUnit("web-render/scenario-N", /^场景 N（/),
  scenarioUnit("web-render/scenario-OPS", /^场景 OPS/),
  scenarioUnit("web-render/scenario-Q2", /^Q2 场景：/),
  scenarioUnit("web-render/scenario-QR", /^QR /),
  scenarioUnit("web-render/scenario-R13", /^R13 U/),
  scenarioUnit("web-render/scenario-R13-ATT", /^R13-ATT：/),
  scenarioUnit("web-render/scenario-R13-GLOBAL", /^R13-GLOBAL：/),
  scenarioUnit("web-render/scenario-SC", /^场景 SC（/),
  scenarioUnit("web-render/scenario-SLASH", /^场景 SLASH/),
  scenarioUnit("web-render/scenario-T", /^T[12] /),
  scenarioUnit("web-render/scenario-ALL-READ", /^场景 ALL-READ/),
  scenarioUnit("web-render/scenario-U3", /^U[13] 布局：/),
  scenarioUnit("web-render/scenario-U6", /^U6 /),
  scenarioUnit("web-render/scenario-WG", /^场景 WG/),
  scenarioUnit("web-render/scenario-N4", /^场景 N4/),
  scenarioUnit("web-render/scenario-GROUP-ADD", /^场景 GA/),
  scenarioUnit("web-render/scenario-N5", /^场景 N5/),
  scenarioUnit("web-render/scenario-RW", /^RW[0-9]：/),
  scenarioUnit("web-render/scenario-SIDEBAR", /^场景 SIDEBAR/),
  scenarioUnit("web-render/scenario-DROP", /^场景 DROP/),
  scenarioUnit("web-render/scenario-TERM", /^场景 TERM/),
  scenarioUnit("web-render/scenario-P", /^场景 P（/),
];

/** 阴控单元：每个变异组一条（group），组内每个坏 root 也各一条（root 可单独 `--only`）。 */
const CONTROL_UNITS = CONTROL_GROUP_IDS.flatMap((group) => {
  const roots = CONTROL_ROOT_SPECS.filter((s) => s.group === group);
  const covers = [...new Set(roots.flatMap((s) => s.cover))];
  return [
    {
      id: group,
      kind: "control",
      unitType: "group",
      roots: roots.map((s) => s.id),
      covers,
      controls: roots.map((s) => s.id),
      tier: "selftest-full",
      timeoutSec: Math.max(45, roots.length * 30),
      select: `node test/web-render.mjs --selftest --only=${group}`,
    },
    ...roots.map((s) => ({
      id: s.id,
      kind: "control",
      unitType: "root",
      covers: s.cover,
      controls: [s.id],
      tier: "selftest-full",
      timeoutSec: 30,
      select: `node test/web-render.mjs --selftest --only=${s.id}`,
    })),
  ];
});
const ALL_UNITS = [...SCENARIO_UNITS, ...CONTROL_UNITS];

const listEntry = (u) => ({
  id: u.id,
  kind: u.kind,
  unitType: u.unitType,
  file: UNIT_FILE,
  select: u.select,
  covers: u.covers,
  controls: u.controls,
  tier: u.tier,
  timeoutSec: u.timeoutSec,
});

// ---- CLI：--list [--json] / --only=<id[,id...]>（默认全量行为/输出不变）----
const CLI_ARGS = process.argv.slice(2);
const onlyFlag = CLI_ARGS.find((a) => a === "--only" || a.startsWith("--only="));
const ONLY_RAW = onlyFlag === undefined
  ? null
  : (() => {
    const value = onlyFlag === "--only" ? "" : onlyFlag.slice("--only=".length);
    const parts = value.split(",").map((s) => s.trim()).filter(Boolean);
    if (!parts.length) {
      console.error("[web-render] --only 需要至少一个单元 id");
      process.exit(2);
    }
    return parts;
  })();

if (CLI_ARGS.includes("--list")) {
  if (CLI_ARGS.includes("--json")) {
    console.log(JSON.stringify(ALL_UNITS.map(listEntry), null, 2));
  } else {
    for (const u of ALL_UNITS) {
      console.log(`${u.id}\t${u.kind}\ttier=${u.tier}\ttimeoutSec=${u.timeoutSec}\tcovers=${u.covers.join(",")}`);
    }
  }
  process.exit(0);
}

// ---- CLI：--jobs=<N>（selftest 并行度；正常 run 固定 1，场景族顺序/语义不变）----
// 默认 `min(4, nproc)`（阶段 2 实测后回填，见 LANE-stage2.md）；`--jobs=1` 走原串行路径。
function parseJobsArg() {
  const idx = CLI_ARGS.findIndex((a) => a === "--jobs" || a.startsWith("--jobs="));
  const nproc = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
  if (idx === -1) return SELFTEST ? Math.min(4, nproc) : 1;
  const raw = CLI_ARGS[idx] === "--jobs" ? CLI_ARGS[idx + 1] : CLI_ARGS[idx].slice("--jobs=".length);
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    console.error("[web-render] --jobs 需要正整数");
    process.exit(2);
  }
  return n;
}
const JOBS_RAW = parseJobsArg();
const JOBS = SELFTEST ? JOBS_RAW : 1;
/** 解析 `--only`（精确 id；也接受短别名如 `scenario-G` / `control/qr` / `qr`，歧义或未知一律非 0）。 */
function resolveOnlyIds(raws, kind) {
  const ids = new Set();
  for (const raw of raws) {
    let unit = ALL_UNITS.find((u) => u.id === raw);
    if (!unit) {
      const cands = ALL_UNITS.filter(
        (u) => u.kind === kind && (u.id === `web-render/${raw}` || u.id.endsWith(`/${raw}`)),
      );
      if (cands.length === 1) unit = cands[0];
      else if (cands.length > 1) {
        console.error(`[web-render] --only=${raw} 匹配到多个单元：${cands.map((u) => u.id).join(", ")}`);
        process.exit(2);
      }
    }
    if (!unit) {
      console.error(`[web-render] --only 未知单元：${raw}`);
      process.exit(2);
    }
    if (unit.kind !== kind) {
      console.error(`[web-render] --only=${raw} 是 ${unit.kind} 单元，当前模式只能选 ${kind}（control 单元需配合 --selftest）`);
      process.exit(2);
    }
    ids.add(unit.id);
  }
  return ids;
}

let selectedScenarioIds = null;
let selectedControlIds = null;
if (ONLY_RAW) {
  if (SELFTEST) selectedControlIds = resolveOnlyIds(ONLY_RAW, "control");
  else selectedScenarioIds = resolveOnlyIds(ONLY_RAW, "scenario");
}
/** selftest 选中判定：选到组 id（全部 root）或某个 root id 都只跑该阴控。 */
const wantControl = (rootId) => {
  if (!selectedControlIds) return true;
  return selectedControlIds.has(rootId) || selectedControlIds.has(CONTROL_ROOT_GROUP[rootId]);
};
/** 选中的阴控 root（按 `CONTROL_ROOT_SPECS` 顺序 = 串行 selftest 分块的输出顺序）。 */
const SELECTED_ROOTS = CONTROL_ROOT_SPECS.filter((s) => wantControl(s.id));
/** 编排进程：仅 selftest 且选中多个 root 且 `--jobs>1` 时启用；worker 子进程固定 `--jobs=1`。 */
const ORCHESTRATE = SELFTEST && JOBS > 1 && SELECTED_ROOTS.length > 1;
if (!SELFTEST && JOBS_RAW > 1) {
  console.error("[web-render] 正常 run 不并行（场景共享 server 状态，保持顺序语义）；忽略 --jobs，按 1 跑");
}
/** 正常 run 选中判定：按断言名归族，只报选中单元的断言。 */
const scenarioUnitFor = (name) => SCENARIO_UNITS.find((u) => u.match.test(name));
const shouldReport = (name) => {
  if (!selectedScenarioIds) return true;
  const unit = scenarioUnitFor(name);
  return Boolean(unit && selectedScenarioIds.has(unit.id));
};
const reportResults = (results) => {
  for (const result of results) if (shouldReport(result.name)) check(result.name, result.ok, result.detail);
};

// --------------------------------------------------------------- 起真 server
const cfg = tempDir("pi-hub-render-cfg-");
process.env.PI_HUB_CONFIG_DIR = cfg;
process.env.PI_HUB_NO_AUTH = "1";
delete process.env.PI_HUB_TLS_CERT;
delete process.env.PI_HUB_TLS_KEY;

const { DIST_ROOT } = await import("../src/static.mjs");
// 本门测的是**本仓当前 web 构建**（与 web-drafts 钉根同口径）：不钉时 pickWebRoot 会优先选
// 旧 npm 包/兄弟仓目录，测到旧版 web 就假红/假绿；固定用仓内 packages/web/dist。
if (!process.env.PI_HUB_WEB_ROOT) process.env.PI_HUB_WEB_ROOT = DIST_ROOT;

/** 拷一份 dist 到临时目录再做一处注入。返回注入后的 root（`内联替换` 敢不命中就报错）。 */
function doctoredWebRoot(file, needle, replacement) {
  if (ORCHESTRATE) return null;
  const dir = tempDir("pi-hub-render-doctored-");
  fs.cpSync(DIST_ROOT, dir, { recursive: true });
  const target = path.join(dir, file);
  const src = fs.readFileSync(target, "utf8");
  const mutated = src.replace(needle, replacement);
  if (mutated === src) throw new Error(`注入未命中 ${file}：${needle}`);
  fs.writeFileSync(target, mutated);
  return dir;
}

/**
 * 同上，但注入用 `mutate(src) => src'` 函数（场景 G 的阴性控制要跨两处改：先搜出一段 HTML
 * 搬到顶栏外/行外，再插回去）。返回后必须与原文不同 —— 否则报错，不许假绿。
 */
function doctoredWebRootMutate(file, mutate, label) {
  if (ORCHESTRATE) return null;
  const dir = tempDir("pi-hub-render-doctored-");
  fs.cpSync(DIST_ROOT, dir, { recursive: true });
  const target = path.join(dir, file);
  const src = fs.readFileSync(target, "utf8");
  const mutated = mutate(src);
  if (mutated === src) throw new Error(`注入未命中 ${file}：${label}`);
  fs.writeFileSync(target, mutated);
  return dir;
}

// 阴性控制（dispatch-r15 W-I18N）：把 EN 的 settings.title 改成空串 ⇒ 英文场景必红（证明场景不是假绿）。
const LOCALE_EMPTY_EN_ROOT = SELFTEST
  ? doctoredWebRoot("i18n.en.js", '"settings.title": "Settings",', '"settings.title": "",')
  : null;

// 阴性控制（默认 run 不注入）：① 把「组包装」禁掉 ⇒ 场景 A 必红；
// ② 把 v0.32.0 的那段注入 bug 塞回去 ⇒ 首屏判据必红。两次跑各自用一份临时 web root。
// `webRoot` 是每请求现读的（src/static.mjs#pickWebRoot），所以同一个 server 就能换 root。
// 阴性控制（user-todo-20261220-r2 N4，P2-3）：提交成功路径不写 localWorkspaces ⇒ 场景 N4 必红。
const N4_NO_LOCAL_SAVE_ROOT = SELFTEST
  ? doctoredWebRoot("session-prefs.js", "  store(SETTINGS_STORE_KEYS.localWorkspaces, serializePathList(local));\n", "")
  : null;
// 阴性控制（user-todo-20261220-r2 N5）：每轮操作按钮改回文字 label / 朗读不切 Stop / 撤回本轮 aria 不更新 ⇒ 场景 N5 必红。
const N5_TEXT_LABEL_BUG_ROOT = SELFTEST
  ? doctoredWebRoot(
    "turn-actions.js",
    '        btn.dataset.act = def.act;\n        btn.innerHTML = iconSvg(def.icon);\n        btn.title = def.title;',
    '        btn.dataset.act = def.act;\n        btn.textContent = def.label;\n        btn.title = def.title;',
  )
  : null;
const N5_SPEAK_NO_STOP_ROOT = SELFTEST
  ? doctoredWebRoot("turn-actions.js", 'speak.innerHTML = iconSvg(speakOn ? "stop" : "volume-up");', 'speak.innerHTML = iconSvg("volume-up");')
  : null;
const N5_REWIND_ARIA_BUG_ROOT = SELFTEST
  ? doctoredWebRoot(
    "turn-actions.js",
    'rewind.setAttribute("aria-label", turnActionRewindLabel({ isLast: isLastTurn, hasText }));',
    'rewind.setAttribute("aria-label", t("messages.turnRewind"));',
  )
  : null;
// 阴性控制（rewind-any-point-r1 N6）：确认后改走 fork / 流式不拦 / 漏 warning ⇒ 场景 RW 必红。
const RW_FORK_BUG_ROOT = SELFTEST
  ? doctoredWebRoot("actions.js", "text: `/tree ${anchor}`", "text: `/fork ${anchor}`")
  : null;
const RW_NO_STREAM_GUARD_ROOT = SELFTEST
  ? doctoredWebRoot(
    "rewind-picker.js",
    '    if (state.streaming === true && state.attachRewind !== true) {\n      const idle = await abortRunAndWait({ id: sessionId });\n      if (!idle) { toast(REWIND_BUSY_HINT); return; }\n    }\n',
    "",
  )
  : null;
const RW_NO_WARNING_ROOT = SELFTEST
  ? doctoredWebRoot(
    "rewind-points.js",
    "      classified.landing === REWIND_LANDING.AT && danglingToolCallOnPath(list, entry.id)",
    "      false",
  )
  : null;
// 阴控（user-todo-20261222 R9）：app.js user_message 确认气泡不写 entryId ⇒ 场景 R9 必红。
const R9_NO_ENTRYID_ROOT = SELFTEST
  ? doctoredWebRoot(
    "app.js",
    "        item.pending = false; item.queued = false; item.ts = ev.ts; if (evEntryId) item.entryId = evEntryId; // 服务端 ts 才是真时间（本地时钟只用于时间窗）",
    "        item.pending = false; item.queued = false; item.ts = ev.ts; // 服务端 ts 才是真时间（本地时钟只用于时间窗）",
  )
  : null;
// 阴控（user-todo-20261221-r3 web-rewind-entry）：思考块不写所属 message entryId 锚点 ⇒ RW6 必红。
const RW_NO_BLOCK_ANCHOR_ROOT = SELFTEST
  ? doctoredWebRoot(
    "messages.js",
    '    block.refs.thinking.dataset.rewindOwner = item?.entryId ?? "";',
    '    block.refs.thinking.dataset.rewindOwner = "";',
  )
  : null;
const GROUPING_BUG_ROOT = SELFTEST
  ? doctoredWebRoot(
    "model-blocks.js",
    "export function groupProcessBlocks(ordered, { turnKey = \"\", ownerOf = null } = {}) {",
    "export function groupProcessBlocks(ordered) {\n  return (ordered ?? []).map((block) => ({ kind: \"block\", block }));",
  )
  : null;
const PANELS_BUG_ROOT = SELFTEST
  ? doctoredWebRoot("panels.js", "export function bindPanels() {", "export function bindPanels() {\n    if (data?.error) {\n      toast('检查失败');\n      return;\n    }")
  : null;
// 阴性控制（client-intent-r1 §4 b / web-fix-r2 P7）：把 I-1（↑ 最早）浮到视口底部（旧形状：上意图贴底）
// ⇒ 场景 C 的 R1 方向几何判据必红。只改几何来源（jump-row.js 的 top 写入），不改结构：证明「结构对、像素错」也逃不掉。
const JUMP_FIXED_BUG_ROOT = SELFTEST
  ? doctoredWebRoot(
    "jump-row.js",
    '    oldestRow.style.top = `${Math.round(box.getBoundingClientRect().top - appRect.top + 8)}px`;',
    '    oldestRow.style.top = `${Math.round(appRect.bottom - 40)}px`;',
  )
  : null;

// 阴性控制（web-process-turn-r1 判据 P1/P3/P4/P5 + B-1）：每条都要把场景 E 对应断言真判红。
// a) 分组改回逐消息（owner 一变就收组）⇒ 一轮 3 条 assistant = 3 个组；
// b) 组 key 改回首条块 key ⇒ 重贴一帧（首条块变了）后组重建；
// c) 换轮不 flush（整段会话当一个轮）⇒ 两轮并成 1 组；
// d) N 取单条消息（本 fixture 每消息 1 个工具）⇒ 组头文案少算；
// e) B-1 改回每条 assistant 都挂 usage ⇒ 可见 .turn-usage = 4。
const PER_MESSAGE_BUG_ROOT = SELFTEST
  ? doctoredWebRoot(
    "model-blocks.js",
    "  let ordinal = 0;\n  for (const block of ordered ?? []) {\n    const item = ownerOf ? (ownerOf(block) ?? null) : null;",
    "  let ordinal = 0;\n  let __lastOwner = null;\n  for (const block of ordered ?? []) {\n    const item = ownerOf ? (ownerOf(block) ?? null) : null;\n    if (item !== __lastOwner) { open = null; __lastOwner = item; }",
  )
  : null;
const FIRSTBLOCK_KEY_BUG_ROOT = SELFTEST
  ? doctoredWebRoot(
    "model-blocks.js",
    "open = { kind: \"process\", key: `grp:${turnKey}:${ordinal}`, blocks: [], items: [] };",
    "open = { kind: \"process\", key: `grp:${turnKey}:${block.key}`, blocks: [], items: [] };",
  )
  : null;
const NO_FLUSH_BUG_ROOT = SELFTEST
  ? doctoredWebRoot(
    "process-group.js",
    "  let start = index;\n  while (start > 0 && list[start]?.role !== \"user\") start -= 1;\n  let end = start + 1;\n  while (end < list.length && list[end]?.role !== \"user\") end += 1;",
    "  let start = 0;\n  let end = list.length;",
  )
  : null;
const SINGLE_MSG_N_BUG_ROOT = SELFTEST
  ? doctoredWebRoot(
    "model-blocks.js",
    "    else if (b?.kind === \"toolCall\") tools += 1;",
    "    else if (b?.kind === \"toolCall\") tools = Math.min(1, tools + 1);",
  )
  : null;
const PER_MSG_META_BUG_ROOT = SELFTEST
  ? doctoredWebRoot(
    "messages.js",
    "    if (it === tail) patchTurnMeta(it);",
    "    if (true) patchTurnMeta(it);",
  )
  : null;

// 阴性控制（web-attachments-r1 A2/A3/A4）：场景 F 的每条判据都要真判红。
// a) 正文不剥离（卡片照出，但正文里的 `[附件] <path>` 原样露出）⇒「正文不含 [附件]」红；
// b) 图片卡不放 <img>（改成文字卡）⇒ 缩略图判据红；
// c) 点卡片不写内容（面板里只剩标题）⇒ 面板正文判据红；
// d) 卡片放到正文之下（insertBefore → append）⇒「卡片在气泡之上」红。
const ATTACH_NO_STRIP_ROOT = SELFTEST
  ? doctoredWebRoot(
    "attachments.js",
    '  return { text: lines.slice(0, end).join("\\n"), attachments };',
    '  return { text: String(text ?? ""), attachments };',
  )
  : null;
const ATTACH_NO_IMG_ROOT = SELFTEST
  ? doctoredWebRoot("attachments.js", '  if (kind === "image") {', "  if (false) {")
  : null;
const ATTACH_EMPTY_PANEL_ROOT = SELFTEST
  ? doctoredWebRoot("attachments.js", "    pre.textContent = text;", '    pre.textContent = "";')
  : null;
const ATTACH_CARDS_BELOW_ROOT = SELFTEST
  ? doctoredWebRoot("attachments.js", "  item.el.insertBefore(host, item.refs.bubble);", "  item.el.append(host);")
  : null;
// 阴性控制（web-files-403）：把 file chip 拦截退回裸直链导航（原 bug：浏览器跳 403 JSON 错误页）⇒ 场景 F CHIP 判据必红。
const ATTACH_CHIP_DIRECT_ROOT = SELFTEST
  ? doctoredWebRoot(
    "message-bind.js",
    '        event.preventDefault();\n        openDraftAttachment(target);\n        return;',
    '        return;',
  )
  : null;

// 阴性控制（web-layout-r1 §3 D1–D4）：每条棘轮/结构判据都要真判红。
// a) `#session-actions` 改回独立一行（从 `.topbar` 里搬出去）⇒ G2 红（固定条总高回涨过 96px 阀值）；
// b) `↑ 最早` 搬回独立一行 ⇒ D2a 红（两件不同排）；
// c) 某条改 `position:fixed; bottom:0` ⇒ D3 红（与正文矩形相交）；
// d) 给输入区加 `min-width: 1200px` ⇒ D4 横溢红。
const SESSION_ACTIONS_ROW_BUG_ROOT = SELFTEST
  ? doctoredWebRootMutate("index.html", (src) => {
    const from = src.indexOf('<div id="session-actions"');
    const to = from < 0 ? -1 : src.indexOf("</div>", from);
    if (from < 0 || to < from) return src;
    const block = src.slice(from, to + "</div>".length);
    const without = src.replace(block, "");
    if (without === src || !without.includes("</header>")) return src;
    return without.replace("</header>", `</header>\n${block}`);
  }, "#session-actions 搬回独立一行")
  : null;
const OLDEST_OWN_ROW_BUG_ROOT = SELFTEST
  ? doctoredWebRootMutate("index.html", (src) => {
    const line = src.match(/[ \t]*<button id="btn-jump-oldest"[^\n]*\n/)?.[0];
    if (!line || !src.includes('<main id="messages"')) return src;
    const without = src.replace(line, "");
    return without.replace(
      '<main id="messages"',
      `<div class="jump-row jump-oldest-row">\n${line.trim()}\n      </div>\n\n      <main id="messages"`,
    );
  }, "↑ 最早 搬回独立一行")
  : null;
// P7 阴性控制（web-fix-r2）：禁 position:fixed ⇒ 改成 fixed 后 D3′① 必红（行容器必须 absolute）。
const JUMP_ROW_FIXED_BUG_ROOT = SELFTEST
  ? doctoredWebRoot("style.css", ".jump-row {\n  position: absolute;", ".jump-row {\n  position: fixed;")
  : null;
// 把两条行容器搬回流内（static + carry height）⇒ G1/G2/D3′① 必红（占位横条回来）。
const INFLOW_ROWS_BUG_ROOT = SELFTEST
  ? doctoredWebRootMutate("style.css", (src) =>
    src
      .replace(".jump-row {\n  position: absolute;", ".jump-row {\n  position: static;")
      .replace("  height: 0;\n  display: flex;\n  align-items: flex-start;", "  height: auto;\n  display: flex;\n  align-items: flex-start;"),
  "两条行容器搬回流内（static + height:auto）")
  : null;
// 容器 pointer-events:auto ⇒ D3′② 必红（容器偷走滚动手势/选字）。
const PTR_EVENTS_BUG_ROOT = SELFTEST
  ? doctoredWebRoot("style.css", "  overflow: visible;\n  pointer-events: none;", "  overflow: visible;\n  pointer-events: auto;")
  : null;
// 胶囊不转发滚轮（旧 R-E 吞滚轮）⇒ D3′⑤ 必红。
const WHEEL_SWALLOW_BUG_ROOT = SELFTEST
  ? doctoredWebRoot(
    "jump-row.js",
    '  bindCapsuleWheel($("jump-oldest-row"));\n  bindCapsuleWheel($("jump-row"));\n',
    "  /* 阴性控制：胶囊不转发滚轮（旧 R-E 吞滚轮） */\n",
  )
  : null;
// 去掉 #messages 的 padding-bottom ⇒ D3′③ 必红（末行被胶囊永久压住）。
const NO_PADDING_BUG_ROOT = SELFTEST
  ? doctoredWebRoot("style.css", "  padding: 44px 12px 48px;", "  padding: 44px 12px 0;")
  : null;
// 去掉顶部 padding（上沿胶囊压住首条正文）⇒ D3′③ 顶可达性必红（宽屏规则 padding-top 20→12）。
const NO_TOP_PADDING_BUG_ROOT = SELFTEST
  ? doctoredWebRoot(
    "style.css",
    "    padding: 44px max(20px, 4%) 48px;",
    "    padding: 12px max(20px, 4%) 48px;",
  )
  : null;
// 去掉方向判据（跳转胶囊离开贴底就常显）⇒ D3′④ 必红。
const ALWAYS_VISIBLE_BUG_ROOT = SELFTEST
  ? doctoredWebRoot("model-view.js", 'showLatest: away && direction === "newer",', "showLatest: away,")
  : null;
// P7b 阴性控制（web-fix-r2）：折叠态记忆的三条必红。
// a) recallFold 恒返回 null（清空持久表）⇒ I3 必红；
// b) toggle 路径不记表（删掉 rememberFold 调用）⇒ I3 必红；
// c) recall 优先级低于 auto ⇒ 流式轮重画时组被 auto 自动撑开 ⇒ I4 必红。
const I_RECALL_NULL_ROOT = SELFTEST
  ? doctoredWebRoot("fold-memory.js", "  return memory.has(k) ? memory.get(k) : null;", "  return null;")
  : null;
// dispatch-r15 W-SUB：toggle 捕获/rememberFold 搬进共用绑定 `message-bind.js`（主会话与子代理同一份）。
const I_NO_REMEMBER_ROOT = SELFTEST
  ? doctoredWebRoot("message-bind.js", '      rememberFold(`${prefixOf()}${block.dataset.foldKey || block.dataset.key || ""}`, block.open);\n', "")
  : null;
const I_AUTO_FIRST_ROOT = SELFTEST
  ? doctoredWebRoot("fold-memory.js", "  if (remembered !== null && !foldedAll) return remembered;", "  if (remembered !== null && !foldedAll && !auto) return remembered;")
  : null;
// process-group-fold-r1 阴性控制（场景 N）：
// a) 组 auto 改回旧形状（逐 item streaming）⇒ 每个 assistant_message 边界折一次 ⇒ 判据 2 必红；
// b) 拆掉用户折叠优先（记忆让位 auto + touched 失效）⇒ 点了组头还是被流式帧顶开 ⇒ 判据 5 必红。
const N_OLD_AUTO_ROOT = SELFTEST
  ? doctoredWebRootMutate(
    "process-group.js",
    (src) => {
      const needle =
        "  const streaming = turnGroupAuto({\n    hasStreamingItem: turn.items.some((it) => it.streaming),\n    isTailTurn,\n    sessionStreaming: Boolean(hooks?.turnRunning),\n  });";
      if (!src.includes(needle)) return src; // 未命中 ⇒ 上层抛「注入未命中」
      return src.replace(needle, "  const streaming = turn.items.some((it) => it.streaming);");
    },
    "过程组 auto 改回逐 item streaming",
  )
  : null;
const N_NO_TOUCHED_PRIORITY_ROOT = SELFTEST
  ? doctoredWebRootMutate(
    "fold-memory.js",
    (src) => {
      const mem = "  if (remembered !== null && !foldedAll) return remembered;";
      const fold = "  return foldOpenFor({ foldedAll, touched, auto });";
      if (!src.includes(mem) || !src.includes(fold)) return src;
      return src
        .replace(mem, "  if (remembered !== null && !foldedAll && !auto) return remembered;")
        .replace(fold, "  return foldOpenFor({ foldedAll, touched: false, auto });");
    },
    "拆掉用户折叠优先（记忆让位 auto + touched 失效）",
  )
  : null;
// d) 输入区横溢：把 `.composer-row` 的 `min-width: 0`（窄屏不横溢的守卫）改成 1200px。
// 必须改在同一规则块里**最后**那条 min-width 上 —— 写在块首会被后面的 `min-width: 0` 盖掉（本控制第一版就假绿过）。
const COMPOSER_WIDE_BUG_ROOT = SELFTEST
  ? doctoredWebRoot(
    "style.css",
    ".composer-row {\n  display: flex;\n  gap: 6px;\n  align-items: center;\n  min-width: 0;\n}",
    ".composer-row {\n  display: flex;\n  gap: 6px;\n  align-items: center;\n  min-width: 1200px;\n}",
  )
  : null;
// 阴性控制（user-todo-20261220 N2）：顶栏用量改回 Unicode ◔ ⇒ 场景 G 的 N2 饼图断言必红。
const USAGE_PIE_BUG_ROOT = SELFTEST
  ? doctoredWebRootMutate("index.html", (src) => {
    const re = /<svg class="usage-pie"[\s\S]*?<\/svg>/;
    return re.test(src) ? src.replace(re, "◔") : src;
  }, "顶栏用量改回 ◔")
  : null;
// 阴性控制（usage-pie-r1）：饼图无视百分比恒亮 4 格（旧常亮）⇒ 场景 G 的 N2-gauge 必红。
const USAGE_PIE_GAUGE_BUG_ROOT = SELFTEST
  ? doctoredWebRoot(
    "timeline.js",
    "  const lit = usagePieLitCount(stats?.contextUsage?.percent);",
    "  const lit = 4; // 阴性控制：无视百分比恒亮 4 格",
  )
  : null;

// 阴性控制（web-stream-queue-edit-r1 Lane T / Lane Q2）：
// T a) 历史项不带身份键 ⇒ live delta 另起一条（前缀被丢）；b) 首连回放丢弃 ⇒ 刷新前思考前缀丢失；
// Q2 c) 编辑不回填附件 ⇒ 附件区空；d) 队列文本不剥 [附件] 尾注 ⇒ 输入框残留尾注/文档不还原。
const T_NO_KEY_ROOT = SELFTEST
  ? doctoredWebRoot("model-blocks.js", "      key: historyMessageKey(m),", "      key: null,")
  : null;
const T_NO_REPLAY_ROOT = SELFTEST
  ? doctoredWebRoot(
    "net.js",
    "    // key 对不上历史项：先按消息 key 攒起来，整条消息判完再决定是否透传（避免半条先落地成重复气泡）。",
    "    if (!historyItem) continue; // 阴性控制：回放帧丢弃\n    // key 对不上历史项：先按消息 key 攒起来，整条消息判完再决定是否透传（避免半条先落地成重复气泡）。",
  )
  : null;
const Q_NO_RESTORE_ROOT = SELFTEST
  ? doctoredWebRootMutate("state.js", (src) => src.replaceAll("restoreRestoredAttachments(plan);", "/* 阴性控制：不回填附件 */"), "去掉附件回填")
  : null;
const Q_NO_STRIP_ROOT = SELFTEST
  ? doctoredWebRoot("model-queue.js", "const parsed = stripQueuedAttachments(row.text);", "const parsed = { text: row.text, docs: [] };")
  : null;
// 阴性控制（user-todo-20261220 N3 分支 B）：撤回编辑把图片塞回输入区 ⇒ 「撤回并编辑…已发图片不回填」断言必红。
const Q_RESTORE_IMAGE_ROOT = SELFTEST
  ? doctoredWebRootMutate(
    "state.js",
    (src) => src.replace(
      "function restoreRestoredAttachments(plan) {\n  const docs = Array.isArray(plan?.docs) ? plan.docs : [];",
      "function restoreRestoredAttachments(plan) {\n  state.images = [...(Array.isArray(plan?.images) ? plan.images : []), ...state.images];\n  const docs = Array.isArray(plan?.docs) ? plan.docs : [];",
    ),
    "撤回编辑把图片塞回输入区",
  )
  : null;
// 阴性控制（user-todo-20261220 N3 根因 3）：dequeueAll 把消费登记放回 `plan.count === 0` 早退之后（旧形状）
// ⇒ 「dequeueAll 0 条分支也消费本次登记」断言必红。
const Q_DEQUEUE_ALL_KEEP_RECORDS_ROOT = SELFTEST
  ? doctoredWebRootMutate(
    "state.js",
    (src) => {
      const needle = "    dropQueuedAttachments(sessionId, records.map((record) => record.text));\n    if (plan.count === 0) {\n      queueDeps.toast?.(t(\"state.queueNone\"));\n      return;\n    }";
      if (!src.includes(needle)) return src;
      return src.replace(
        needle,
        "    if (plan.count === 0) {\n      queueDeps.toast?.(t(\"state.queueNone\"));\n      return;\n    }\n    dropQueuedAttachments(sessionId, records.map((record) => record.text));",
      );
    },
    "dequeueAll 0 条分支保留附件登记",
  )
  : null;

// 阴性控制（queue-reorder-r1 Stage 2）：5 类坏实现 ⇒ 场景 QR 对应判据必红。
// a) 去掉 version 覆盖（旧/同版帧照单全收）⇒ 中间帧闪空；
// b) 附件对账忽略 id（不重排）⇒ 切 kind 后附件顺序不跟项走；
// c) 旧服务端无 items 也显示新控件（降级失效）；
// d) 去掉丢失面警告闸门（未确认就发 move）；
// e) 切 kind 回退成追加到目标组末尾（不钳制）。
const QR_NO_VERSION_ROOT = SELFTEST
  ? doctoredWebRootMutate(
    "model-queue.js",
    (src) => {
      const needle = "  if (prevVersion !== null && frameVersion !== null) {\n    if (frameVersion < prevVersion) return { queue: prev, stale: true };\n    if (deps.inFlight && frameVersion <= prevVersion) return { queue: prev, stale: true };\n  }";
      if (!src.includes(needle)) return src;
      return src.replace(needle, "  /* 阴性控制：去掉 version 覆盖 */");
    },
    "去掉 applyQueueSnapshot 的 version 守卫",
  )
  : null;
const QR_NO_ATTACH_ID_ROOT = SELFTEST
  ? doctoredWebRootMutate(
    "model-queue.js",
    (src) => src.replace(
      "export function reconcileQueuedAttachments(records, nextRows) {\n  const list = Array.isArray(records) ? records : [];",
      "export function reconcileQueuedAttachments(records, nextRows) {\n  return Array.isArray(records) ? records.slice() : [];\n  const list = Array.isArray(records) ? records : [];",
    ),
    "附件对账恒返回原顺序",
  )
  : null;
const QR_NO_LEGACY_ROOT = SELFTEST
  ? doctoredWebRootMutate(
    "model-queue.js",
    (src) => src.replace(
      "export function queueSupportsReorder(queue) {\n",
      "export function queueSupportsReorder(queue) {\n  return true; // 阴性控制：旧帧也显示新控件\n",
    ),
    "无 items 降级失效",
  )
  : null;
const QR_NO_WARN_ROOT = SELFTEST
  ? doctoredWebRoot("state.js", "  if (queueReorderWarned()) return Promise.resolve(true);", "  return Promise.resolve(true);")
  : null;
const QR_TOGGLE_APPEND_ROOT = SELFTEST
  ? doctoredWebRootMutate(
    "model-queue.js",
    (src) => src.replace("return { kind, index: Math.min(fromIndex, targetLen) };", "return { kind, index: targetLen };"),
    "切 kind 回退成追加到目标组末尾",
  )
  : null;
const QR_NO_DEQUEUE_TOKEN_ROOT = SELFTEST
  ? doctoredWebRootMutate(
    "state.js",
    (src) => src.replace(
      "    clearQueue();\n    renderQueueBar();",
      "    state.queue = { steering: [], followUp: [] };\n    renderQueueBar();",
    ),
    "dequeueAll 不作废 in-flight token",
  )
  : null;
const QR_NO_INVALID_REFRESH_ROOT = SELFTEST
  ? doctoredWebRootMutate(
    "state.js",
    (src) => src.replace(
      '    } else if (err?.code === "invalid_queue_move") {\n      // 复核 P2-4：known:false（hub 重启/影子重建）用 id 改序被 400 拒绝 → 刷新快照降级。\n      await refreshQueueSnapshot(sessionId, token);\n      queueDeps.toast?.(t("state.queueSnapshotRefreshed"));\n',
      "",
    ),
    "invalid_queue_move 不刷新快照",
  )
  : null;

// 阴性控制（web-mark-all-read-r1 B-9）：① markAllRead 改回只用 now（忽略 updatedAt / 丢旧条目）⇒ 场景 ALL-READ 必红；
// ② 删按钮 + 删绑定（页面不炸但按钮不存在、点击无效）⇒ 场景 ALL-READ 必红。
const ALL_READ_ONLY_NOW_ROOT = SELFTEST
  ? doctoredWebRoot(
    "sessions.js",
    "state.readAt = allReadAt(state.readAt, state.sessions, Date.now());",
    "state.readAt = Object.fromEntries(state.sessions.map((row) => [String(row?.id ?? \"\").trim(), Date.now()]).filter(([k]) => k));",
  )
  : null;
const ALL_READ_NO_BUTTON_ROOT = SELFTEST
  ? doctoredWebRootMany(
    [
      {
        file: "index.html",
        mutate: (src) => src.replace(/<button id="btn-mark-all-read"[\s\S]*?<\/button>\n/, ""),
      },
      {
        file: "sessions.js",
        mutate: (src) => src.replace('  $("btn-mark-all-read").addEventListener("click", () => markAllRead());\n', ""),
      },
    ],
    "删掉一键已读按钮与绑定",
  )
  : null;

// 阴性控制（session-ops-panel-r1 Phase 1）：把只读运维面板加载改成必抛 ⇒ 面板空/页面报错，场景 OPS 必红。
const OPS_PANEL_BROKEN_ROOT = SELFTEST
  ? doctoredWebRootMutate(
      "ops-panel.js",
      (src) => src.replace("export async function loadOpsPanel() {", 'export async function loadOpsPanel() {\n  throw new Error("negative-control: ops panel broken");'),
      "loadOpsPanel throw",
    )
  : null;

// 阴性控制（web-scroll-top-jitter-r1 场景 P）：
// a) 锚点放回 await 之前（旧 R-A 时机）⇒ 等待期间上滑被拉回 ⇒ T1 必红；
// b) loadOlderHistory 改回整屏重建（旧 R-B）⇒ 既有节点被替换 ⇒ T3 必红；
// c) shouldAutoLoadOlder 去掉方向判断（旧 R-C 无方向闸）⇒ 程序化滚动也触发 ⇒ T4 必红；
// d) shouldAutoLoadOlder 去掉冷却 ⇒ 冷却内再次触发 ⇒ T4 必红。
const P_ANCHOR_EARLY_ROOT = SELFTEST
  ? doctoredWebRootMutate(
    "history-paging.js",
    (src) => {
      const late = "    // P1（R-A）：锚点必须在 await 返回后、DOM 变更前一刻采 —— 网络等待期间用户继续上滑的落点才算数。\n    const anchor = captureScrollAnchor();\n";
      const head = "  try {\n    const before = state.historyNextBefore || oldestEntryId(state.historyRaw);\n";
      if (!src.includes(late) || !src.includes(head)) return src;
      return src
        .replace(late, "")
        .replace(head, "  try {\n    const anchor = captureScrollAnchor(); // 阴性控制：旧 R-A 时机（await 之前）\n    const before = state.historyNextBefore || oldestEntryId(state.historyRaw);\n");
    },
    "锚点放回 await 之前（旧 R-A）",
  )
  : null;
const P_FULL_REBUILD_ROOT = SELFTEST
  ? doctoredWebRootMutate(
    "history-paging.js",
    (src) => {
      const needle = `      if (before) prependHistoryItems({ box: $("messages"), older: added });\n      else renderHistoryPreservingLive({ keepScroll: true });\n`;
      if (!src.includes(needle)) return src;
      return src.replace(needle, "      renderHistoryPreservingLive({ keepScroll: true }); // 阴性控制：整屏重建（旧 R-B）\n");
    },
    "loadOlderHistory 改回整屏重建（旧 R-B）",
  )
  : null;
const P_NO_DIRECTION_ROOT = SELFTEST
  ? doctoredWebRootMany(
    [
      {
        file: "timeline.js",
        mutate: (src) => src.replace(
          "  if (top < prev - 1) autoLoadProbe = { top, prev };\n  else if (top > prev + 1) autoLoadProbe = null;\n",
          "  autoLoadProbe = { top, prev }; // 阴性控制：探针不看方向\n",
        ),
      },
      {
        file: "model-view.js",
        mutate: (src) => src.replace("  if (!(t < p - 1)) return false;\n", "  /* 阴性控制：去掉方向判断 */\n"),
      },
    ],
    "去掉向上滚方向判断（旧 R-C，两层同拆）",
  )
  : null;
const P_NO_COOLDOWN_ROOT = SELFTEST
  ? doctoredWebRoot("model-view.js", "  if (Number(now) < Number(cooldownUntil || 0)) return false;\n", "  /* 阴性控制：去掉冷却 */\n")
  : null;

// 阴性控制（web-scroll-anchor-r1 S1–S6 + H-LIVE）：三条新通道各自「注掉 ⇒ 必红」。
// a) 注掉 R1 的 Restore（`box.scrollTop += drift`）⇒ 流式/工具卡/上翻三处必红；
// b) 注掉 R3 的补偿（`box.scrollTop += first.px`）⇒ 折叠/展开必红；
// c) 注掉 R4 的互斥（readAnchorAction 不看 jumping）⇒ 拖轨期间产生写入 ⇒ S5 必红；
// d) 去掉 R2 的跟随闸（tool/turnEnd 一律贴底）⇒ 用户上翻时被拽到底部 ⇒ H-LIVE A 必红；
// e) 新工具卡分支强制 `scrollToBottom()` ⇒ 同上（用户 19:5x 报的原症状）。
const NO_RESTORE_ROOT = SELFTEST
  ? doctoredWebRoot("scroll-anchor.js", "  box.scrollTop += drift;", "  /* 阴性控制 a：去掉 R1 的 Restore */")
  : null;
// web-scroll-up-snapback-r1 S8 阴性控制：去掉「用户滚动 ⇒ rebase」⇒ 上翻量被下一次写入当漂移拉回 ⇒ S8 必红。
const U3_NO_REBASE_ROOT = SELFTEST
  ? doctoredWebRoot("scroll-anchor.js", "const SCROLL_REBASE_PX = 2;", "const SCROLL_REBASE_PX = 1e9; // 阴性控制：用户滚动不 rebase")
  : null;
const NO_COMPENSATION_ROOT = SELFTEST
  ? doctoredWebRoot("scroll-anchor.js", "    wrote = scrollBy(box, first.px);", "    /* 阴性控制 b：去掉 R3 的补偿 */")
  : null;
const NO_MUTEX_ROOT = SELFTEST
  ? doctoredWebRoot(
    "scroll-anchor.js",
    "const mutexOn = () => anchorGate.jumping > 0 || anchorGate.dragging || anchorGate.batch > 0;",
    "const mutexOn = () => false;",
  )
  : null;
const NO_FOLLOW_GATE_ROOT = SELFTEST
  ? doctoredWebRoot(
    "messages.js",
    "  if (!shouldRelocate({ pinned: state.pinned, reason, grewByBlock })) return false;",
    "  if (!shouldRelocate({ pinned: true, reason, grewByBlock })) return false;",
  )
  : null;
const TOOLCARD_SNAPS_ROOT = SELFTEST
  ? doctoredWebRoot(
    "messages.js",
    '  relocateFor(created ? "block" : "growth", { grewByBlock: created });',
    "  if (created) scrollToBottom();",
  )
  : null;
// f) 旧跟随闸写法（`if (isPinned(box)) pinned = true`）⇒ 距底 20px 时被动 scroll 重开闸 ⇒ H-LIVE D 必红。
const LEGACY_FOLLOW_GATE_ROOT = SELFTEST
  ? doctoredWebRoot(
    "timeline.js",
    "    state.pinned = followGateTransition({ top, prev, atBottom: isPinned(box), pinned: state.pinned });",
    "    if (isPinned(box)) state.pinned = true;\n    else if (top < prev - 2) state.pinned = false;",
  )
  : null;
// g) 去掉空壳隐藏规则 ⇒ 30 条空壳各吃 12px gap ⇒ CSS-GEOM（空白）必红。
//    （选择器含第 4 个 :not(:has(> .msg-termination:not([hidden])))，R5 termination 追加）
const CSS_NO_HIDE_ROOT = SELFTEST
  ? doctoredWebRoot(
    "style.css",
    ".messages > .msg:not(:has(> .msg-blocks > *)):not(:has(> .bubble)):not(:has(> .meta:not([hidden]))):not(:has(> .msg-termination:not([hidden]))) {\n  display: none;\n}",
    "",
  )
  : null;
// h) 模型/思考档列宽被压扁（§1.2d 网格列宽收紧到 20px）⇒ CSS-GEOM（强度档/模型档）必红。
const CSS_SELECT_MIN_ROOT = SELFTEST
  ? doctoredWebRoot(
    "style.css",
    "grid-template-columns: 34px 34px minmax(0, 112px);",
    "grid-template-columns: 20px 34px minmax(0, 112px);",
  )
  : null;
// i) 侧栏回到 300px ⇒ CSS-GEOM（侧栏）必红。
const CSS_SIDEBAR_WIDE_ROOT = SELFTEST
  ? doctoredWebRoot("style.css", "--sidebar: 264px;", "--sidebar: 300px;")
  : null;
// 场景 SLASH 阴性控制（slash-subcommand-r1）：
// a) parseNativeSlash 改回只认 builtin ⇒ /auto on 走 /prompt + 乐观气泡（红线：场景 SLASH 第 2 条）；
// b) slashArgumentCandidates 丢掉 subcommands ⇒ 输入 /auto 空不再出子命令候选（红线：场景 SLASH 第 1 条）。
const SLASH_ROUTE_BUG_ROOT = SELFTEST
  ? doctoredWebRoot(
    "model-update.js",
    'const cmd = find((c) => c.source === "builtin") || find((c) => c.source === "extension");',
    'const cmd = find((c) => c.source === "builtin");',
  )
  : null;
const SLASH_NO_SUB_BUG_ROOT = SELFTEST
  ? doctoredWebRoot(
    "model-update.js",
    "const raw = Array.isArray(cmd?.subcommands) ? cmd.subcommands : [];",
    "const raw = [];",
  )
  : null;
// 场景 U6 阴性控制（dispatch-r12）：把回放水位注掉（旧形状）⇒ 旧分支旧内容重新贴到底部（U6 断言必红）。
const U6_NO_FLOOR_ROOT = SELFTEST
  ? doctoredWebRoot(
    "net.js",
    "  const floor = Math.max(Number(state.replayFloorMs) || 0, historyTsFloor(state.items));",
    "  const floor = 0; // 阴性控制：去掉回放水位",
  )
  : null;
// 场景 U6 阴性控制（dispatch-r13）：把「设置」与活跃数气泡对调回旧形状（r12 版：设置→工具栏右端、
// 气泡→搜索行右侧）⇒ U6 布局/交互断言必红。
const U3_OLD_LAYOUT_ROOT = SELFTEST
  ? doctoredWebRootMutate(
    "index.html",
    (src) =>
      src
        .replace(
          '        <button id="btn-settings" class="global-settings-btn" type="button" data-i18n="drawer.settingsBtn" data-i18n-attr="title:drawer.settingsBtnTitle"></button>\n',
          '        <span id="live-slot" class="live-slot" hidden data-i18n-attr="title:drawer.liveSlotTitle"></span>\n',
        )
        .replace(
          '          <span id="live-slot" class="live-slot" hidden data-i18n-attr="title:drawer.liveSlotTitle"></span>',
          '          <button id="btn-settings" class="global-settings-btn" type="button" data-i18n="drawer.settingsBtn" data-i18n-attr="title:drawer.settingsBtnTitle"></button>',
        ),
    "U6 旧布局：设置搬回工具栏右端、活跃数气泡搬回搜索行右侧（r12 形状）",
  )
  : null;
// §1.2d composer 三列对齐阴性控制：.composer-controls 从 grid 改回 flex（两行不再同列对齐）。
const W2_COMPOSER_COL_ROOT = SELFTEST
  ? doctoredWebRoot(
    "style.css",
    ".composer-controls {\n  flex: none;\n  display: grid;\n",
    ".composer-controls {\n  flex: none;\n  display: flex;\n",
  )
  : null;
// §1.2c 阴性控制（用户 2026-12-17 追加）：会话行复活 leading .session-mark（前置转圈/缩进回归）。
const W2_GUTTER_BUG_ROOT = SELFTEST
  ? doctoredWebRoot(
    "drawer.js",
    "item.append(body, rowMore);",
    "const mark = document.createElement(\"span\"); mark.className = \"session-mark\"; item.append(mark, body, rowMore);",
  )
  : null;
// §1.2c 组头活跃阴性控制：蓝色转圈改回旧绿色闪烁点。
// web-pin-menu-r1 U1 阴性控制：去掉会话行固定标记 ⇒ 场景 U3 固定标记判据必红。
const PIN_NO_MARK_ROOT = SELFTEST
  ? doctoredWebRoot(
    "drawer.js",
    'if (state.pinnedSessions.includes(row.id)) rowMore.before(pinMark("row-pin"));',
    "",
  )
  : null;
const W2_GROUP_COLOR_BUG_ROOT = SELFTEST
  ? doctoredWebRoot(
    "style.css",
    ".group-title .group-live.streaming::before {\n  box-sizing: border-box;\n  width: 12px;\n  height: 12px;\n  background: transparent;\n  border: 1.5px solid var(--accent);\n  border-right-color: transparent;\n  border-radius: 50%;\n  animation: mark-spin 0.9s linear infinite;\n}",
    ".group-title .group-live.streaming::before {\n  width: 6px;\n  height: 6px;\n  border-radius: 50%;\n  background: var(--ok);\n  animation: mark-pulse 1.6s ease-in-out infinite;\n}",
  )
  : null;
// 场景 R13 阴性控制（dispatch-r13 W-BUG）：
// a) U1 旧形状 keepsGroupOpen（同 message 非空正文不收组）⇒ 汇报后的 tool 被吸回旧组（判据必红）；
// b) U3 旧形状无组级闩锁（早期组离开最新段即自动折）⇒ 早期组 open 在非收口帧翻转（判据必红）；
// c) U4 旧形状 renderDrawer 只传 readAt/currentId（丢 liveSessions）⇒ 初载 liveSessions-only 不亮转圈（判据必红）。
const R13_OLD_U1_ROOT = SELFTEST
  ? doctoredWebRootMutate(
    "model-blocks.js",
    (src) => {
      const head = 'export function groupProcessBlocks(ordered, { turnKey = "", ownerOf = null } = {}) {\n  const out = [];';
      const cond = 'if (block?.kind !== "text" || String(block.text ?? "").trim()) open = null;';
      if (!src.includes(head) || !src.includes(cond)) return src;
      return src
        .replace(
          head,
          'export function groupProcessBlocks(ordered, { turnKey = "", ownerOf = null } = {}) {\n  const list = ordered ?? [];\n  const keepsGroupOpen = new Set();\n  const itemsWithProcessAfter = new Set();\n  for (let i = list.length - 1; i >= 0; i -= 1) {\n    const block = list[i];\n    const item = ownerOf ? (ownerOf(block) ?? null) : null;\n    if (item === null) continue;\n    if (block?.kind === "text" && itemsWithProcessAfter.has(item)) keepsGroupOpen.add(block);\n    if (block?.kind === "thinking" || block?.kind === "toolCall") itemsWithProcessAfter.add(item);\n  }\n  const out = [];',
        )
        .replace(cond, 'if (block?.kind !== "text" || (String(block.text ?? "").trim() && !keepsGroupOpen.has(block))) open = null;');
    },
    "U1 旧形状 keepsGroupOpen",
  )
  : null;
function doctoredWebRootMany(mutations, label) {
  const dir = tempDir("pi-hub-render-doctored-");
  fs.cpSync(DIST_ROOT, dir, { recursive: true });
  for (const m of mutations) {
    const target = path.join(dir, m.file);
    const src = fs.readFileSync(target, "utf8");
    const out = m.mutate(src);
    if (out === src) throw new Error(`注入未命中 ${m.file}：${label}`);
    fs.writeFileSync(target, out);
  }
  return dir;
}
// U3/U4 旧形状合并成一份坏 root（省 selftest 渲染次数）：无组级闩锁 + toggle 回声只认单 auto + renderDrawer 残缺 ctx。
const R13_MULTI_OLD_ROOT = SELFTEST
  ? doctoredWebRootMany(
    [
      {
        file: "process-group.js",
        mutate: (t) => t.replace("  const auto = Boolean(streaming) && (latest || wasAutoShown(key));", "  const auto = Boolean(streaming) && latest;"),
      },
      {
        // dispatch-r15 W-SUB：toggle 回声判定搬进共用绑定 `message-bind.js`。
        file: "message-bind.js",
        mutate: (t) => t.replace("if (!userToggle && (pending > 0 || isAutoToggleEcho(auto, block.open))) {", "if (!userToggle && (auto && isAutoToggleEcho(auto, block.open))) {"),
      },
      {
        file: "drawer.js",
        mutate: (t) => t.replace("const indicator = groupIndicator(group, state);", "const indicator = groupIndicator(group, { readAtMs: state.readAt, currentId: state.sessionId });"),
      },
    ],
    "U3/U4 旧形状合集",
  )
  : null;
// dispatch-r13 W-LIVE 阴控：只靠会话流/peek.follow 建流（启动时不建全局流）⇒ 场景 R13-GLOBAL 必红
const R13_GLOBAL_OLD_ROOT = SELFTEST
  ? doctoredWebRoot("app.js", "net.connectGlobalStream();", "")
  : null;
// dispatch-r13 W-ATT 阴控（U2 旧形状合集，省渲染次数）：chip 不可点 + 编辑框不挂附件卡片 + 查看器下载退回不带 download=1
// ⇒ 场景 R13-ATT 的输入区点击/编辑框卡片/下载入口判据必红。
const R13_ATT_OLD_ROOT = SELFTEST
  ? doctoredWebRootMany(
    [
      {
        file: "attachments.js",
        mutate: (t) => t.replace('    open.addEventListener("click", () => openDraftAttachment(att));\n', ""),
      },
      {
        file: "inline-edit.js",
        mutate: (t) => t.replace("  editor.append(textarea, attachBox, row);", "  editor.append(textarea, row);"),
      },
      {
        file: "attachments.js",
        mutate: (t) => t.replace("link.href = att.src || fileUrl(att.path, { download: true });", "link.href = att.src || fileUrl(att.path);"),
      },
    ],
    "U2 旧形状合集（chip 不可点 + 编辑框无卡片 + 无下载入口）",
  )
  : null;

// 编排进程自己不跑页面（只汇总 worker）：不拷坏 root、不起 server；worker 子进程各自构造/启动。
let hub = { close: async () => {} };
let base = "";
if (!ORCHESTRATE) {
  const { createHubServer } = await import("../src/server.mjs");
  hub = createHubServer({});
  const address = await hub.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${address.port}/`;
}
timingLog("startup", `init_to_server=${Date.now() - PROCESS_T0}ms`);

/** 带注入 web root 跑一次页面（拿到观测结果或错误文本）。 */
async function renderWith(root, options) {
  const saved = process.env.PI_HUB_WEB_ROOT;
  if (root) process.env.PI_HUB_WEB_ROOT = root;
  try {
    return { obs: await render(options?.url || base, options), error: "" };
  } catch (err) {
    return { obs: null, error: err.message };
  } finally {
    if (root) process.env.PI_HUB_WEB_ROOT = saved ?? "";
    if (!saved && root) delete process.env.PI_HUB_WEB_ROOT;
  }
}


/**
 * selftest 并行编排（acceptance-test-units-r1 阶段 2）：每个阴控 root 交给一个 worker 子进程
 * （`--selftest --only=<root> --jobs=1`：各自独立 server/端口、config+upload 临时目录、Firefox profile），
 * 并发上限 `--jobs=N`，完成一个立刻取下一个（按 root 时长自然负载均衡）。输出按 `CONTROL_ROOT_SPECS`
 * 顺序回放（与串行同名序）；任一 worker 异常退出 / FAIL / PASS 名重复 / 与基线名集不等 ⇒ FAIL（rc=1）。
 * 基线名集对照：`PI_HUB_RENDER_EXPECT_NAMES=<file>`（仅全量 run 生效；缺失/多余/重复均判 FAIL）。
 */
async function runSelftestParallel(roots) {
  const t0 = Date.now();
  const results = new Array(roots.length);
  let next = 0;
  const runRoot = (rootId) =>
    new Promise((resolve) => {
      const started = Date.now();
      const child = spawn(process.execPath, [process.argv[1], "--selftest", `--only=${rootId}`, "--jobs=1"], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => {
        out += d;
      });
      child.stderr.on("data", (d) => {
        err += d;
      });
      child.on("error", (e) =>
        resolve({ rootId, code: null, signal: null, ms: Date.now() - started, out, err: `${err}\n${e.message}` }));
      child.on("close", (code, signal) => resolve({ rootId, code, signal, ms: Date.now() - started, out, err }));
    });
  const pump = async () => {
    while (next < roots.length) {
      const i = next++;
      results[i] = await runRoot(roots[i].id);
    }
  };
  await Promise.all(Array.from({ length: Math.min(JOBS, roots.length) }, pump));

  const lineName = (line) => line.replace(/^(PASS|FAIL|SKIP) /, "").replace(/ — .*$/, "");
  const passNames = [];
  const seenAssertion = new Set();
  const dupNames = new Set();
  for (const r of results) {
    const resultLines = r.out.split("\n").filter((l) => /^(PASS|FAIL|SKIP) /.test(l));
    const childFails = resultLines.filter((l) => l.startsWith("FAIL ")).length;
    const badExit = r.code !== 0 && r.code !== 1 && r.code !== 77;
    if (badExit || (r.code === 0 && childFails > 0)) {
      failures++;
      console.log(
        `FAIL [web-render selftest worker] root=${r.rootId} 退出码=${r.code === null ? "null" : r.code}${r.signal ? ` signal=${r.signal}` : ""}`,
      );
      const tail = (r.err || r.out).trim().split("\n").slice(-6).join(" | ");
      if (tail) console.log(`[web-render selftest worker 尾部] ${tail}`);
    } else if (!resultLines.length && r.code !== 77) {
      failures++;
      console.log(`FAIL [web-render selftest worker] root=${r.rootId} 无任何断言输出（退出码=${r.code}）`);
    }
    for (const line of resultLines) {
      console.log(line);
      if (line.startsWith("FAIL ")) failures++;
      else if (line.startsWith("SKIP ")) skips++;
      else {
        const name = lineName(line);
        passNames.push(name);
        if (seenAssertion.has(name)) dupNames.add(name);
        seenAssertion.add(name);
      }
    }
    timingLog("worker", `root=${r.rootId} ms=${r.ms} code=${r.code} lines=${resultLines.length}`);
  }
  for (const name of dupNames) {
    failures++;
    console.log(`FAIL [web-render selftest] 断言名重复（聚合去重自证）：${name}`);
  }

  const expectFile = process.env.PI_HUB_RENDER_EXPECT_NAMES || "";
  if (expectFile) {
    if (selectedControlIds) {
      console.error("[web-render] --only 子集运行跳过基线名集对照");
    } else {
      const expected = fs.readFileSync(expectFile, "utf8").split("\n").map((s) => s.trim()).filter(Boolean);
      const gotSet = new Set(passNames);
      const baseSet = new Set(expected);
      const missing = expected.filter((n) => !gotSet.has(n));
      const extra = [...gotSet].filter((n) => !baseSet.has(n));
      const dupCount = passNames.length - gotSet.size;
      if (missing.length || extra.length || dupCount > 0 || passNames.length !== expected.length) {
        failures++;
        console.log(
          `FAIL [web-render selftest] PASS 名集相对基线不等：got=${passNames.length}（去重 ${gotSet.size}） base=${expected.length} 缺失=${missing.length} 多余=${extra.length} 重复=${dupCount}`,
        );
        for (const n of missing.slice(0, 5)) console.log(`  缺失：${n}`);
        for (const n of extra.slice(0, 5)) console.log(`  多余：${n}`);
      } else {
        console.log(`[web-render] selftest PASS 名集 == 基线（${expected.length} 条，无重复/无缺失；expect=${expectFile}）`);
      }
    }
  }
  console.log(`[web-render] selftest 并行完成 jobs=${JOBS} roots=${roots.length} 耗时=${((Date.now() - t0) / 1000).toFixed(2)}s`);
}

if (ORCHESTRATE) {
  if (!fs.existsSync(FIREFOX)) {
    skip("web-render（缺 Firefox）", `找不到 ${FIREFOX}；装 firefox 或设 PI_FIREFOX_BIN`);
  } else {
    await runSelftestParallel(SELECTED_ROOTS);
  }
} else if (!fs.existsSync(FIREFOX)) {
  skip("web-render（缺 Firefox）", `找不到 ${FIREFOX}；装 firefox 或设 PI_FIREFOX_BIN`);
} else if (SELFTEST) {
  // ---- 阴性控制 ①：组包装禁掉（groupProcessBlocks 恒返回逐块 = 今天的 N 行形状）----
  if (wantControl(CONTROL_ROOT_ID.GROUPING_BUG_ROOT)) {
    let groupRun = { obs: null, error: "" };
    try {
      groupRun = await renderWith(GROUPING_BUG_ROOT, { waitMs: 5000, steps: RUNTIME_STEPS });
    } catch (err) {
      groupRun.error = err.message;
    }
    if (!groupRun.obs) {
      skip("web-render selftest（Firefox 起不来/驱动失败）", groupRun.error);
    } else {
      const red = scenarioChecks(groupRun.obs).filter((r) => !r.ok).map((r) => r.name);
      const coreRed = red.some((name) => name.includes("只出 1 个过程组"));
      check(
        "selftest：把 groupProcessBlocks 改成恒返回逐块 ⇒ 场景 A 必红",
        coreRed && red.length >= 2,
        `红 ${red.length} 条：${red.join(" / ") || "无"}`,
      );
      check("selftest：禁掉组包装后页面仍能跑（不是驱动坏了才判红）", groupRun.obs.title === "pi hub" && groupRun.obs.bodyLen > 0);
    }
  }

  // ---- 阴性控制 ②：v0.32.0 的 `data` 未定义 ⇒ 首屏判据必红 ----
  if (wantControl(CONTROL_ROOT_ID.PANELS_BUG_ROOT)) {
    let panelsRun = { obs: null, error: "" };
    try {
      panelsRun = await renderWith(PANELS_BUG_ROOT, { waitMs: 5000 });
    } catch (err) {
      panelsRun.error = err.message;
    }
    if (!panelsRun.obs) {
      skip("web-render selftest（Firefox 起不来/驱动失败）", panelsRun.error);
    } else {
      const problems = judge(panelsRun.obs);
      check(
        "selftest：注入 `data` 未定义 ⇒ 必须判红",
        problems.length > 0,
        problems.length ? problems[0] : `观测：${JSON.stringify({ errors: panelsRun.obs.errors, boot: panelsRun.obs.boot, bodyLen: panelsRun.obs.bodyLen })}`,
      );
      check("selftest：注入后仍能拿到页面（不是驱动坏了才判红）", panelsRun.obs.title === "pi hub" && panelsRun.obs.bodyLen >= 0);
    }
  }

  // ---- 阴性控制 ③：I-1 宿主条改成 position:fixed 贴左下 ⇒ 场景 C 几何判据必红 ----
  if (wantControl(CONTROL_ROOT_ID.JUMP_FIXED_BUG_ROOT)) {
    let jumpRun = { obs: null, error: "" };
    try {
      jumpRun = await renderWith(JUMP_FIXED_BUG_ROOT, { waitMs: 6000, steps: RUNTIME_STEPS });
    } catch (err) {
      jumpRun.error = err.message;
    }
    if (!jumpRun.obs) {
      skip("web-render selftest（Firefox 起不来/驱动失败）", jumpRun.error);
    } else {
      const red = scenarioChecks(jumpRun.obs).filter((r) => !r.ok).map((r) => r.name);
      const geometryRed = red.filter((name) => name.includes("场景 C"));
      check(
        "selftest：把 I-1（↑ 最早）浮到视口底部（上意图贴底）⇒ 场景 C 几何判据必红（≥1 条）",
        geometryRed.length >= 1,
        `红 ${red.length} 条：${red.join(" / ") || "无"}`,
      );
      check("selftest：注入后页面仍能跑（不是驱动坏了才判红）", jumpRun.obs.title === "pi hub" && jumpRun.obs.bodyLen > 0);
    }
  }

  // ---- 阴性控制 ④~⑧（web-process-turn-r1 + B-1）：场景 E 的每条判据都要真红 ----
  const E_ONLY = [SCENARIO_E_SETUP, SCENARIO_E_REPATCH, SCENARIO_E_TWO_TURNS];
  const eRed = (obs) => {
    const padded = { ...obs, steps: [...Array(9).fill(undefined), ...(obs.steps ?? [])] };
    return scenarioChecks(padded).filter((r) => !r.ok && r.name.includes("场景 E")).map((r) => r.name);
  };
  const eControls = [
    { unit: CONTROL_ROOT_ID.PER_MESSAGE_BUG_ROOT, root: PER_MESSAGE_BUG_ROOT, label: "把分组改回逐消息（每 item 各自成组）", hit: "恰好 1 个过程组" },
    { unit: CONTROL_ROOT_ID.FIRSTBLOCK_KEY_BUG_ROOT, root: FIRSTBLOCK_KEY_BUG_ROOT, label: "组 key 改回首条块 key", hit: "data-key 不变" },
    { unit: CONTROL_ROOT_ID.NO_FLUSH_BUG_ROOT, root: NO_FLUSH_BUG_ROOT, label: "换轮时不做 flush（整段会话当一个轮）", hit: "2 个组" },
    { unit: CONTROL_ROOT_ID.SINGLE_MSG_N_BUG_ROOT, root: SINGLE_MSG_N_BUG_ROOT, label: "N 取单条消息而非本轮合计", hit: "本轮合计" },
    { unit: CONTROL_ROOT_ID.PER_MSG_META_BUG_ROOT, root: PER_MSG_META_BUG_ROOT, label: "usage 行改回每条 assistant 都挂", hit: "usage 行只挂一处" },
  ];
  for (const c of eControls) {
    if (!wantControl(c.unit)) continue;
    let run = { obs: null, error: "" };
    try {
      run = await renderWith(c.root, { waitMs: 5000, steps: E_ONLY });
    } catch (err) {
      run.error = err.message;
    }
    if (!run.obs) {
      skip(`web-render selftest（Firefox 起不来/驱动失败）：${c.label}`, run.error);
      continue;
    }
    const red = eRed(run.obs);
    check(
      `selftest：${c.label} ⇒ 场景 E 必红（命中「${c.hit}」）`,
      red.some((name) => name.includes(c.hit)),
      `红 ${red.length} 条：${red.join(" / ") || "无"}`,
    );
    check(`selftest：${c.label} 注入后页面仍能跑（不是驱动坏了才判红）`, run.obs.title === "pi hub" && run.obs.bodyLen > 0);
  }

  // ---- 阴性控制 ⑨~⑫（web-attachments-r1）：场景 F 的每条判据都要真红 ----
  const F_ONLY = [SCENARIO_F_SETUP, SCENARIO_F_CLICK_TEXT, SCENARIO_F_CLICK_IMAGE, SCENARIO_F_ESCAPE, SCENARIO_F_DEGRADE, SCENARIO_F_CHIP];
  const fFirstIndex = RUNTIME_STEPS.indexOf(SCENARIO_F_SETUP);
  const fRed = (obs) => {
    const padded = { ...obs, steps: [...Array(fFirstIndex).fill(undefined), ...(obs.steps ?? [])] };
    return scenarioChecks(padded).filter((r) => !r.ok && r.name.includes("场景 F")).map((r) => r.name);
  };
  const fControls = [
    { unit: CONTROL_ROOT_ID.ATTACH_NO_STRIP_ROOT, root: ATTACH_NO_STRIP_ROOT, label: "正文不剥离（尾注留在正文里）", hit: "不再出现 `[附件]` 尾注" },
    { unit: CONTROL_ROOT_ID.ATTACH_NO_IMG_ROOT, root: ATTACH_NO_IMG_ROOT, label: "图片卡不放 <img>（改文字卡）", hit: "<img> 真加载" },
    { unit: CONTROL_ROOT_ID.ATTACH_EMPTY_PANEL_ROOT, root: ATTACH_EMPTY_PANEL_ROOT, label: "点卡片不写内容（面板空）", hit: "面板里是文件正文" },
    { unit: CONTROL_ROOT_ID.ATTACH_CARDS_BELOW_ROOT, root: ATTACH_CARDS_BELOW_ROOT, label: "卡片放到正文之下（insertBefore → append）", hit: "在正文气泡**之上**" },
    { unit: CONTROL_ROOT_ID.ATTACH_CHIP_DIRECT_ROOT, root: ATTACH_CHIP_DIRECT_ROOT, label: "file chip 退回裸直链导航（原 403 bug）", hit: "web-files-403" },
  ];
  for (const c of fControls) {
    if (!wantControl(c.unit)) continue;
    let run = { obs: null, error: "" };
    try {
      run = await renderWith(c.root, { waitMs: 5000, steps: F_ONLY });
    } catch (err) {
      run.error = err.message;
    }
    if (!run.obs) {
      skip(`web-render selftest（Firefox 起不来/驱动失败）：${c.label}`, run.error);
      continue;
    }
    const red = fRed(run.obs);
    check(
      `selftest：${c.label} ⇒ 场景 F 必红（命中「${c.hit}」）`,
      red.some((name) => name.includes(c.hit)),
      `红 ${red.length} 条：${red.join(" / ") || "无"}`,
    );
    check(`selftest：${c.label} 注入后页面仍能跑（不是驱动坏了才判红）`, run.obs.title === "pi hub" && run.obs.bodyLen > 0);
  }

  // ---- 阴性控制 ⑬~⑯（web-layout-r1）：场景 G 的棘轮/结构判据都要真红 ----
  const G_ONLY = [
    { viewport: { width: 1400, height: 900 } },
    SCENARIO_G_MEASURE,
    { viewport: { width: 420, height: 800 } },
    SCENARIO_G_MEASURE,
    SCENARIO_G_ROLL,
    SCENARIO_G_WHEEL,
  ];
  const gControls = [
    { unit: CONTROL_ROOT_ID.SESSION_ACTIONS_ROW_BUG_ROOT, root: SESSION_ACTIONS_ROW_BUG_ROOT, label: "#session-actions 改回独立一行", hit: "G2）" },
    { unit: CONTROL_ROOT_ID.OLDEST_OWN_ROW_BUG_ROOT, root: OLDEST_OWN_ROW_BUG_ROOT, label: "「↑ 最早」搬回独立一行", hit: "D2a）" },
    { unit: CONTROL_ROOT_ID.JUMP_ROW_FIXED_BUG_ROOT, root: JUMP_ROW_FIXED_BUG_ROOT, label: "行容器改 position:fixed", hit: "D3′①" },
    { unit: CONTROL_ROOT_ID.INFLOW_ROWS_BUG_ROOT, root: INFLOW_ROWS_BUG_ROOT, label: "两条搬回流内（占位横条回来）", hit: "G1）" },
    { unit: CONTROL_ROOT_ID.PTR_EVENTS_BUG_ROOT, root: PTR_EVENTS_BUG_ROOT, label: "行容器 pointer-events:auto", hit: "D3′②" },
    { unit: CONTROL_ROOT_ID.WHEEL_SWALLOW_BUG_ROOT, root: WHEEL_SWALLOW_BUG_ROOT, label: "胶囊不转发滚轮（旧 R-E 吞滚轮）", hit: "D3′⑤" },
    { unit: CONTROL_ROOT_ID.NO_PADDING_BUG_ROOT, root: NO_PADDING_BUG_ROOT, label: "去掉 #messages padding-bottom", hit: "D3′③" },
    { unit: CONTROL_ROOT_ID.NO_TOP_PADDING_BUG_ROOT, root: NO_TOP_PADDING_BUG_ROOT, label: "去掉 #messages 顶部 padding（上胶囊压首条正文）", hit: "D3′③" },
    { unit: CONTROL_ROOT_ID.ALWAYS_VISIBLE_BUG_ROOT, root: ALWAYS_VISIBLE_BUG_ROOT, label: "去掉 pinned 判据（胶囊永不隐藏）", hit: "D3′④" },
    { unit: CONTROL_ROOT_ID.COMPOSER_WIDE_BUG_ROOT, root: COMPOSER_WIDE_BUG_ROOT, label: "输入区加 min-width: 1200px", hit: "横向溢出" },
    { unit: CONTROL_ROOT_ID.USAGE_PIE_BUG_ROOT, root: USAGE_PIE_BUG_ROOT, label: "顶栏用量改回 Unicode ◔", hit: "N2）" },
    { unit: CONTROL_ROOT_ID.USAGE_PIE_GAUGE_BUG_ROOT, root: USAGE_PIE_GAUGE_BUG_ROOT, label: "饼图无视百分比恒亮 4 格（旧常亮）", hit: "N2-gauge" },
  ];
  for (const c of gControls) {
    if (!wantControl(c.unit)) continue;
    let run = { obs: null, error: "" };
    try {
      run = await renderWith(c.root, { waitMs: 5000, steps: G_ONLY });
    } catch (err) {
      run.error = err.message;
    }
    if (!run.obs) {
      skip(`web-render selftest（Firefox 起不来/驱动失败）：${c.label}`, run.error);
      continue;
    }
    const red = layoutChecks(run.obs).filter((r) => !r.ok).map((r) => r.name);
    check(
      `selftest：${c.label} ⇒ 场景 G 必红（命中「${c.hit}」）`,
      red.some((name) => name.includes(c.hit)),
      `红 ${red.length} 条：${red.join(" / ") || "无"}`,
    );
    check(`selftest：${c.label} 注入后页面仍能跑（不是驱动坏了才判红）`, run.obs.title === "pi hub" && run.obs.bodyLen > 0);
  }
  // ---- 阴性控制（L-CSS 复核 P2-3）：CSS-GEOM 三条几何判据各自必红 ----
  const CSS_GEOM_ONLY = [{ viewport: { width: 1000, height: 800 } }, SCENARIO_CSS_GEOM];
  const cssControls = [
    { unit: CONTROL_ROOT_ID.CSS_NO_HIDE_ROOT, root: CSS_NO_HIDE_ROOT, label: "去掉空壳隐藏规则", hit: "CSS-GEOM（空白）" },
    { unit: CONTROL_ROOT_ID.CSS_SELECT_MIN_ROOT, root: CSS_SELECT_MIN_ROOT, label: "模型/思考档列宽压扁到 20px", hit: "CSS-GEOM（强度档/模型档）" },
    { unit: CONTROL_ROOT_ID.CSS_SIDEBAR_WIDE_ROOT, root: CSS_SIDEBAR_WIDE_ROOT, label: "侧栏回到 300px", hit: "CSS-GEOM（侧栏）" },
  ];
  for (const c of cssControls) {
    if (!wantControl(c.unit)) continue;
    let run = { obs: null, error: "" };
    try {
      run = await renderWith(c.root, { waitMs: 5000, steps: CSS_GEOM_ONLY });
    } catch (err) {
      run.error = err.message;
    }
    if (!run.obs) {
      skip(`web-render selftest（Firefox 起不来/驱动失败）：${c.label}`, run.error);
      continue;
    }
    const red = scenarioChecks(run.obs).filter((r) => !r.ok && r.name.includes("CSS-GEOM")).map((r) => r.name);
    check(
      `selftest：${c.label} ⇒ CSS-GEOM 必红（命中「${c.hit}」）`,
      red.some((name) => name.includes(c.hit)),
      `红 ${red.length} 条：${red.join(" / ") || "无"}`,
    );
    check(`selftest：${c.label} 注入后页面仍能跑（不是驱动坏了才判红）`, run.obs.title === "pi hub" && run.obs.bodyLen > 0);
  }

  // ---- 阴性控制 ⑰~㉑（web-scroll-anchor-r1）：三条新通道 + R2 跟随闸 ----
  const anchorRed = (obs) => {
    const padded = { ...obs, steps: [...Array(RUNTIME_STEPS.length - H_STEPS.length).fill(undefined), ...(obs.steps ?? [])] };
    return anchorChecks(padded).filter((r) => !r.ok).map((r) => r.name);
  };
  const anchorControls = [
    { unit: CONTROL_ROOT_ID.NO_RESTORE_ROOT, root: NO_RESTORE_ROOT, label: "注掉 R1 的 Restore", hit: "场景 H（S1）" },
    { unit: CONTROL_ROOT_ID.NO_COMPENSATION_ROOT, root: NO_COMPENSATION_ROOT, label: "注掉 R3 的折叠补偿", hit: "场景 H（S3a）：补偿通道真的发了" },
    { unit: CONTROL_ROOT_ID.NO_MUTEX_ROOT, root: NO_MUTEX_ROOT, label: "注掉 R4 的互斥（readAnchorAction 不看 jumping）", hit: "场景 H（S5）" },
    { unit: CONTROL_ROOT_ID.NO_FOLLOW_GATE_ROOT, root: NO_FOLLOW_GATE_ROOT, label: "去掉 R2 的跟随闸（tool/turnEnd 一律贴底）", hit: "场景 H-LIVE（A" },
    { unit: CONTROL_ROOT_ID.TOOLCARD_SNAPS_ROOT, root: TOOLCARD_SNAPS_ROOT, label: "新工具卡分支强制 scrollToBottom()", hit: "场景 H-LIVE（A" },
    { unit: CONTROL_ROOT_ID.LEGACY_FOLLOW_GATE_ROOT, root: LEGACY_FOLLOW_GATE_ROOT, label: "旧跟随闸写法（isPinned ⇒ pinned=true）", hit: "场景 H-LIVE（D" },
    { unit: CONTROL_ROOT_ID.U3_NO_REBASE_ROOT, root: U3_NO_REBASE_ROOT, label: "去掉用户滚动 Rebase（SCROLL_REBASE_PX 放大）", hit: "场景 H（S8" },
  ];
  for (const c of anchorControls) {
    if (!wantControl(c.unit)) continue;
    let run = { obs: null, error: "" };
    try {
      run = await renderWith(c.root, { waitMs: 5000, steps: H_STEPS });
    } catch (err) {
      run.error = err.message;
    }
    if (!run.obs) {
      skip(`web-render selftest（Firefox 起不来/驱动失败）：${c.label}`, run.error);
      continue;
    }
    const red = anchorRed(run.obs);
    check(
      `selftest：${c.label} ⇒ 场景 H 必红（命中「${c.hit}」）`,
      red.some((name) => name.includes(c.hit)),
      `红 ${red.length} 条：${red.join(" / ") || "无"}`,
    );
    check(`selftest：${c.label} 注入后页面仍能跑（不是驱动坏了才判红）`, run.obs.title === "pi hub" && run.obs.bodyLen > 0);
  }
  // ---- 阴性控制（web-fix-r2 P7b）：场景 I 的三条必红 ----
  const iControls = [
    { unit: CONTROL_ROOT_ID.I_RECALL_NULL_ROOT, root: I_RECALL_NULL_ROOT, label: "recallFold 恒返回 null（清空持久表）⇒ I3 必红", hit: "场景 I（I2/I3）" },
    { unit: CONTROL_ROOT_ID.I_NO_REMEMBER_ROOT, root: I_NO_REMEMBER_ROOT, label: "toggle 路径不记表 ⇒ I3 必红", hit: "场景 I（I2/I3）" },
    { unit: CONTROL_ROOT_ID.I_AUTO_FIRST_ROOT, root: I_AUTO_FIRST_ROOT, label: "recall 优先级低于 auto ⇒ I4 必红", hit: "场景 I（I4）" },
  ];
  for (const c of iControls) {
    if (!wantControl(c.unit)) continue;
    let run = { obs: null, error: "" };
    try {
      run = await renderWith(c.root, { waitMs: 5000, steps: I_STEPS });
    } catch (err) {
      run.error = err.message;
    }
    if (!run.obs) {
      skip(`web-render selftest（Firefox 起不来/驱动失败）：${c.label}`, run.error);
      continue;
    }
    const red = foldChecks(run.obs).filter((r) => !r.ok).map((r) => r.name);
    check(
      `selftest：${c.label}`,
      red.some((name) => name.includes(c.hit)),
      `红 ${red.length} 条：${red.join(" / ") || "无"}`,
    );
    check(`selftest：${c.label} 注入后页面仍能跑（不是驱动坏了才判红）`, run.obs.title === "pi hub" && run.obs.bodyLen > 0);
  }
  // ---- 阴性控制（process-group-fold-r1）：场景 N 的两条必红 ----
  const nControls = [
    { unit: CONTROL_ROOT_ID.N_OLD_AUTO_ROOT, root: N_OLD_AUTO_ROOT, label: "组 auto 改回逐 item streaming（旧形状）", hit: "PG fold 2" },
    { unit: CONTROL_ROOT_ID.N_NO_TOUCHED_PRIORITY_ROOT, root: N_NO_TOUCHED_PRIORITY_ROOT, label: "拆掉用户折叠优先（记忆让位 auto + touched 失效）", hit: "PG fold 5" },
  ];
  for (const c of nControls) {
    if (!wantControl(c.unit)) continue;
    let run = { obs: null, error: "" };
    try {
      run = await renderWith(c.root, { waitMs: 6000, steps: N_STEPS });
    } catch (err) {
      run.error = err.message;
    }
    if (!run.obs) {
      skip(`web-render selftest（Firefox 起不来/驱动失败）：${c.label}`, run.error);
      continue;
    }
    const red = pgFoldRenderChecks(run.obs)
      .filter((r) => !r.ok)
      .map((r) => r.name);
    check(
      `selftest：${c.label} ⇒ 场景 N 必红（命中「${c.hit}」）`,
      red.some((name) => name.includes(c.hit)),
      `红 ${red.length} 条：${red.join(" / ") || "无"}`,
    );
    check(`selftest：${c.label} 注入后页面仍能跑（不是驱动坏了才判红）`, run.obs.title === "pi hub" && run.obs.bodyLen > 0);
  }

  // ---- 阴性控制（web-stream-queue-edit-r1 Lane T / Lane Q2）：T 两条 + Q2 两条必红 ----
  const TQ_STEPS = [SCENARIO_T_RELOAD, SCENARIO_T_REPLAY, SCENARIO_Q_QUEUE_EDIT];
  const tqControls = [
    { unit: CONTROL_ROOT_ID.T_NO_KEY_ROOT, root: T_NO_KEY_ROOT, label: "Lane T 历史项不带身份键（live delta 另起一条）", checks: tRenderChecks, hit: "T1 刷新后流式思考" },
    { unit: CONTROL_ROOT_ID.T_NO_REPLAY_ROOT, root: T_NO_REPLAY_ROOT, label: "Lane T 首连回放帧丢弃（刷新前前缀丢）", checks: tRenderChecks, hit: "T2 首连回放" },
    { unit: CONTROL_ROOT_ID.Q_NO_RESTORE_ROOT, root: Q_NO_RESTORE_ROOT, label: "Lane Q2 编辑不回填附件", checks: qRenderChecks, hit: "Q2 场景" },
    { unit: CONTROL_ROOT_ID.Q_NO_STRIP_ROOT, root: Q_NO_STRIP_ROOT, label: "Lane Q2 队列文本不剥 [附件] 尾注", checks: qRenderChecks, hit: "Q2 场景" },
    { unit: CONTROL_ROOT_ID.Q_RESTORE_IMAGE_ROOT, root: Q_RESTORE_IMAGE_ROOT, label: "N3 撤回编辑把图片塞回输入区", checks: qRenderChecks, hit: "撤回并编辑" },
    { unit: CONTROL_ROOT_ID.Q_DEQUEUE_ALL_KEEP_RECORDS_ROOT, root: Q_DEQUEUE_ALL_KEEP_RECORDS_ROOT, label: "N3 dequeueAll 0 条分支保留附件登记", checks: qRenderChecks, hit: "dequeueAll 0 条分支" },
  ];
  for (const c of tqControls) {
    if (!wantControl(c.unit)) continue;
    let run = { obs: null, error: "" };
    try {
      run = await renderWith(c.root, { waitMs: 6000, steps: TQ_STEPS });
    } catch (err) {
      run.error = err.message;
    }
    if (!run.obs) {
      skip(`web-render selftest（Firefox 起不来/驱动失败）：${c.label}`, run.error);
      continue;
    }
    const red = c.checks(run.obs)
      .filter((r) => !r.ok)
      .map((r) => r.name);
    check(
      `selftest：${c.label} ⇒ 场景必红（命中「${c.hit}」）`,
      red.some((name) => name.includes(c.hit)),
      `红 ${red.length} 条：${red.join(" / ") || "无"}`,
    );
    check(`selftest：${c.label} 注入后页面仍能跑（不是驱动坏了才判红）`, run.obs.title === "pi hub" && run.obs.bodyLen > 0);
  }

  // ---- 阴性控制（slash-subcommand-r1）：路由改回 builtin-only / 丢掉 subcommands ⇒ 场景 SLASH 必红 ----
  const slashControls = [
    { unit: CONTROL_ROOT_ID.SLASH_ROUTE_BUG_ROOT, root: SLASH_ROUTE_BUG_ROOT, label: "parseNativeSlash 改回只认 builtin（/auto on 误走 /prompt）", hit: "场景 SLASH（slash-subcommand-r1）：发送走" },
    { unit: CONTROL_ROOT_ID.SLASH_NO_SUB_BUG_ROOT, root: SLASH_NO_SUB_BUG_ROOT, label: "slashArgumentCandidates 丢掉 subcommands（/auto 空无候选）", hit: "场景 SLASH（slash-subcommand-r1）：/au 出" },
  ];
  for (const c of slashControls) {
    if (!wantControl(c.unit)) continue;
    let run = { obs: null, error: "" };
    try {
      run = await renderWith(c.root, { waitMs: 6000, steps: [SCENARIO_SLASH_SUBCOMMAND] });
    } catch (err) {
      run.error = err.message;
    }
    if (!run.obs) {
      skip(`web-render selftest（Firefox 起不来/驱动失败）：${c.label}`, run.error);
      continue;
    }
    const red = slashRenderChecks(run.obs).filter((r) => !r.ok).map((r) => r.name);
    check(
      `selftest：${c.label} ⇒ 场景 SLASH 必红（命中「${c.hit}」）`,
      red.some((name) => name.includes(c.hit)),
      `红 ${red.length} 条：${red.join(" / ") || "无"}`,
    );
    check(`selftest：${c.label} 注入后页面仍能跑（不是驱动坏了才判红）`, run.obs.title === "pi hub" && run.obs.bodyLen > 0);
  }

  // ---- 阴性控制（dispatch-r12 W1）：U6 回放水位注掉 / U3 旧布局 ⇒ 对应场景必红 ----
  const u3u6Controls = [
    { unit: CONTROL_ROOT_ID.U6_NO_FLOOR_ROOT, root: U6_NO_FLOOR_ROOT, label: "U6 注掉回放水位（旧形状：旧分支回放照单全收）", checks: u6RenderChecks, hit: "U6 回滚后首连回放：旧分支" },
    { unit: CONTROL_ROOT_ID.U3_OLD_LAYOUT_ROOT, root: U3_OLD_LAYOUT_ROOT, label: "U6 旧布局（设置搬回工具栏、活跃数气泡搬回搜索行右侧）", checks: u3RenderChecks, hit: "U6 布局：活跃会话数" },
    { unit: CONTROL_ROOT_ID.W2_COMPOSER_COL_ROOT, root: W2_COMPOSER_COL_ROOT, label: "composer 控件改回 flex（不再两行三列对齐）", checks: u3RenderChecks, hit: "U3 布局：composer" },
    { unit: CONTROL_ROOT_ID.W2_GUTTER_BUG_ROOT, root: W2_GUTTER_BUG_ROOT, label: "会话行复活 leading .session-mark（前置缩进/转圈回归）", checks: u3RenderChecks, hit: "U3 布局：会话行无前置状态符号" },
    { unit: CONTROL_ROOT_ID.W2_GROUP_COLOR_BUG_ROOT, root: W2_GROUP_COLOR_BUG_ROOT, label: "组头活跃改回旧绿色闪烁点", checks: u3RenderChecks, hit: "U3 布局：组头状态" },
    { unit: CONTROL_ROOT_ID.PIN_NO_MARK_ROOT, root: PIN_NO_MARK_ROOT, label: "去掉会话行固定标记（U1）", checks: u3RenderChecks, hit: "U1 布局：固定会话行有图钉" },
  ];
  for (const c of u3u6Controls) {
    if (!wantControl(c.unit)) continue;
    let run = { obs: null, error: "" };
    try {
      run = await renderWith(c.root, {
        waitMs: 6000,
        steps: [
          { viewport: { width: 1400, height: 900 } },
          SCENARIO_U3_LAYOUT,
          { viewport: { width: 420, height: 800 } },
          SCENARIO_U3_LAYOUT,
          SCENARIO_U6_REWIND_REPLAY,
        ],
      });
    } catch (err) {
      run.error = err.message;
    }
    if (!run.obs) {
      skip(`web-render selftest（Firefox 起不来/驱动失败）：${c.label}`, run.error);
      continue;
    }
    const red = c.checks(run.obs).filter((r) => !r.ok).map((r) => r.name);
    check(
      `selftest：${c.label} ⇒ 场景必红（命中「${c.hit}」）`,
      red.some((name) => name.includes(c.hit)),
      `红 ${red.length} 条：${red.join(" / ") || "无"}`,
    );
    check(`selftest：${c.label} 注入后页面仍能跑（不是驱动坏了才判红）`, run.obs.title === "pi hub" && run.obs.bodyLen > 0);
  }

  // ---- 阴性控制（dispatch-r13 W-BUG）：U1/U3/U4 旧形状各一条，场景 R13 对应判据必红 ----
  const r13Controls = [
    { unit: CONTROL_ROOT_ID.R13_OLD_U1_ROOT, root: R13_OLD_U1_ROOT, label: "U1 旧形状 keepsGroupOpen（同 message 非空正文不收组）", hits: ["R13 U1：同一 message 汇报后的 tool 另起新组"] },
    {
      unit: CONTROL_ROOT_ID.R13_MULTI_OLD_ROOT,
      root: R13_MULTI_OLD_ROOT,
      label: "U3/U4 旧形状合集（无组级闩锁 + toggle 回声只认单 auto + renderDrawer 残缺 ctx）",
      hits: ["R13 U3：早期过程组 open 全程稳定", "R13 U3：同 tick 程序化连翻两次不误写", "R13 U4：工作区组头实时状态"],
    },
  ];
  for (const c of r13Controls) {
    if (!wantControl(c.unit)) continue;
    let run = { obs: null, error: "" };
    try {
      run = await renderWith(c.root, { waitMs: 5000, steps: R13_STEPS });
    } catch (err) {
      run.error = err.message;
    }
    if (!run.obs) {
      skip(`web-render selftest（Firefox 起不来/驱动失败）：${c.label}`, run.error);
      continue;
    }
    const red = r13RenderChecks(run.obs).filter((r) => !r.ok).map((r) => r.name);
    for (const hit of c.hits) {
      check(
        `selftest：${c.label} ⇒ 场景 R13 必红（命中「${hit}」）`,
        red.some((name) => name.includes(hit)),
        `红 ${red.length} 条：${red.join(" / ") || "无"}`,
      );
    }
    check(`selftest：${c.label} 注入后页面仍能跑（不是驱动坏了才判红）`, run.obs.title === "pi hub" && run.obs.bodyLen > 0);
  }

  // ---- 阴性控制（dispatch-r13 W-ATT）：U2 旧形状合集 ⇒ 场景 R13-ATT 必红 ----
  if (wantControl(CONTROL_ROOT_ID.R13_ATT_OLD_ROOT)) {
    const c = {
      root: R13_ATT_OLD_ROOT,
      label: "W-ATT 旧形状（chip 不可点 + 编辑框无卡片 + 查看器无下载入口）",
      hits: ["R13-ATT：输入区图片卡片点开全屏查看器", "R13-ATT：行内编辑框 = 与输入区同一套卡片", "R13-ATT：行内编辑卡片可点开"],
    };
    let run = { obs: null, error: "" };
    try {
      run = await renderWith(c.root, { waitMs: 6000, steps: [SCENARIO_R13_ATT] });
    } catch (err) {
      run.error = err.message;
    }
    if (!run.obs) {
      skip(`web-render selftest（Firefox 起不来/驱动失败）：${c.label}`, run.error);
    } else {
      const red = r13AttRenderChecks(run.obs).filter((r) => !r.ok).map((r) => r.name);
      for (const hit of c.hits) {
        check(
          `selftest：${c.label} ⇒ 场景 R13-ATT 必红（命中「${hit}」）`,
          red.some((name) => name.includes(hit)),
          `红 ${red.length} 条：${red.join(" / ") || "无"}`,
        );
      }
      check(`selftest：${c.label} 注入后页面仍能跑（不是驱动坏了才判红）`, run.obs.title === "pi hub" && run.obs.bodyLen > 0);
    }
  }

  // ---- 阴性控制（dispatch-r13 W-LIVE）：启动不建全局流（只靠会话流/peek.follow）⇒ 场景 R13-GLOBAL 必红 ----
  if (wantControl(CONTROL_ROOT_ID.R13_GLOBAL_OLD_ROOT)) {
    const c = { root: R13_GLOBAL_OLD_ROOT, label: "W-LIVE 旧形状（启动不建全局流，仅会话流/peek.follow）", hit: "R13-GLOBAL：启动即保持全局流" };
    let run = { obs: null, error: "" };
    try {
      run = await renderWith(c.root, { waitMs: 5000, steps: GLOBAL_STEPS });
    } catch (err) {
      run.error = err.message;
    }
    if (!run.obs) {
      skip(`web-render selftest（Firefox 起不来/驱动失败）：${c.label}`, run.error);
    } else {
      const red = r13GlobalRenderChecks(run.obs).filter((r) => !r.ok).map((r) => r.name);
      check(
        `selftest：${c.label} ⇒ 场景 R13-GLOBAL 必红（命中「${c.hit}」）`,
        red.some((name) => name.includes(c.hit)),
        `红 ${red.length} 条：${red.join(" / ") || "无"}`,
      );
      check(`selftest：${c.label} 注入后页面仍能跑（不是驱动坏了才判红）`, run.obs.title === "pi hub" && run.obs.bodyLen > 0);
    }
  }

  // ---- 阴性控制（dispatch-r15 W-I18N）：EN 的 settings.title 改成空串 ⇒ 场景 LOCALE 必红 ----
  if (wantControl(CONTROL_ROOT_ID.LOCALE_EMPTY_EN_ROOT)) {
    const c = { root: LOCALE_EMPTY_EN_ROOT, label: "i18n.en.js 的 settings.title 改成空串", hit: "场景 LOCALE：系统 en-US" };
    let run = { obs: null, error: "" };
    try {
      run = await renderWith(c.root, { waitMs: 6000, prefs: LOCALE_EN_PREFS, steps: [SCENARIO_LOCALE] });
    } catch (err) {
      run.error = err.message;
    }
    if (!run.obs) {
      skip(`web-render selftest（Firefox 起不来/驱动失败）：${c.label}`, run.error);
    } else {
      const red = localeRenderChecks(run.obs).filter((r) => !r.ok).map((r) => r.name);
      check(
        `selftest：${c.label} ⇒ 场景 LOCALE 必红（命中「${c.hit}」）`,
        red.some((name) => name.includes(c.hit)),
        `红 ${red.length} 条：${red.join(" / ") || "无"}`,
      );
      check(`selftest：${c.label} 注入后页面仍能跑（不是驱动坏了才判红）`, run.obs.title === "pi hub" && run.obs.bodyLen > 0);
    }
  }

  // ---- 阴性控制（queue-reorder-r1 Stage 2）：场景 QR 的 5 类坏实现必红 ----
  const qrControls = [
    { unit: CONTROL_ROOT_ID.QR_NO_VERSION_ROOT, root: QR_NO_VERSION_ROOT, label: "去掉 version 覆盖（中间帧闪空/闪回）", hit: "中间帧合并不闪空" },
    { unit: CONTROL_ROOT_ID.QR_NO_ATTACH_ID_ROOT, root: QR_NO_ATTACH_ID_ROOT, label: "附件对账忽略 id（不按 id 重排）", hit: "附件按 id 重排" },
    { unit: CONTROL_ROOT_ID.QR_NO_LEGACY_ROOT, root: QR_NO_LEGACY_ROOT, label: "无 items 旧帧也显示新控件（降级失效）", hit: "旧形状帧" },
    { unit: CONTROL_ROOT_ID.QR_NO_WARN_ROOT, root: QR_NO_WARN_ROOT, label: "去掉丢失面警告闸门", hit: "警告闸门" },
    { unit: CONTROL_ROOT_ID.QR_TOGGLE_APPEND_ROOT, root: QR_TOGGLE_APPEND_ROOT, label: "切 kind 回退成追加到目标组末尾", hit: "切 kind" },
    { unit: CONTROL_ROOT_ID.QR_NO_DEQUEUE_TOKEN_ROOT, root: QR_NO_DEQUEUE_TOKEN_ROOT, label: "dequeueAll 不作废 in-flight token", hit: "dequeueAll 作废 in-flight token" },
    { unit: CONTROL_ROOT_ID.QR_NO_INVALID_REFRESH_ROOT, root: QR_NO_INVALID_REFRESH_ROOT, label: "invalid_queue_move 不刷新快照（只当通用失败）", hit: "400 invalid_queue_move" },
  ];
  for (const c of qrControls) {
    if (!wantControl(c.unit)) continue;
    let run = { obs: null, error: "" };
    try {
      run = await renderWith(c.root, { waitMs: 6000, steps: [SCENARIO_QR_REORDER] });
    } catch (err) {
      run.error = err.message;
    }
    if (!run.obs) {
      skip(`web-render selftest（Firefox 起不来/驱动失败）：${c.label}`, run.error);
      continue;
    }
    const red = qrRenderChecks(run.obs).filter((r) => !r.ok).map((r) => r.name);
    check(
      `selftest：${c.label} ⇒ 场景 QR 必红（命中「${c.hit}」）`,
      red.some((name) => name.includes(c.hit)),
      `红 ${red.length} 条：${red.join(" / ") || "无"}`,
    );
    check(`selftest：${c.label} 注入后页面仍能跑（不是驱动坏了才判红）`, run.obs.title === "pi hub" && run.obs.bodyLen > 0);
  }

  // ---- 阴性控制（session-ops-panel-r1 Phase 1）：只读运维面板加载必抛 ⇒ 场景 OPS 必红 ----
  if (wantControl(CONTROL_ROOT_ID.OPS_PANEL_BROKEN_ROOT)) {
    let run = { obs: null, error: "" };
    try {
      run = await renderWith(OPS_PANEL_BROKEN_ROOT, { waitMs: 6000, steps: [SCENARIO_OPS_PANEL] });
    } catch (err) {
      run.error = err.message;
    }
    if (!run.obs) {
      skip("web-render selftest（Firefox 起不来/驱动失败）：只读运维面板加载必抛", run.error);
    } else {
      const red = opsPanelRenderChecks(run.obs).filter((r) => !r.ok).map((r) => r.name);
      check(
        "selftest：loadOpsPanel 改成必抛 ⇒ 场景 OPS 必红（命中「场景 OPS」）",
        red.some((name) => name.includes("场景 OPS")),
        `红 ${red.length} 条：${red.join(" / ") || "无"}`,
      );
      check("selftest：loadOpsPanel 必抛后页面仍能跑（不是驱动坏了才判红）", run.obs.title === "pi hub" && run.obs.bodyLen > 0);
    }
  }

  // ---- 阴性控制（web-mark-all-read-r1 B-9）：只改 now / 删按钮 ⇒ 场景 ALL-READ 必红 ----
  const allReadControls = [
    { unit: CONTROL_ROOT_ID.ALL_READ_ONLY_NOW_ROOT, root: ALL_READ_ONLY_NOW_ROOT, label: "markAllRead 改回只用 now（忽略 updatedAt）", hit: "场景 ALL-READ（B-9）：未读绿点存在" },
    { unit: CONTROL_ROOT_ID.ALL_READ_NO_BUTTON_ROOT, root: ALL_READ_NO_BUTTON_ROOT, label: "删掉一键已读按钮", hit: "场景 ALL-READ（B-9）：未读绿点存在" },
  ];
  for (const c of allReadControls) {
    if (!wantControl(c.unit)) continue;
    let run = { obs: null, error: "" };
    try {
      run = await renderWith(c.root, { waitMs: 6000, steps: [SCENARIO_ALL_READ] });
    } catch (err) {
      run.error = err.message;
    }
    if (!run.obs) {
      skip(`web-render selftest（Firefox 起不来/驱动失败）：${c.label}`, run.error);
      continue;
    }
    const red = allReadRenderChecks(run.obs).filter((r) => !r.ok).map((r) => r.name);
    check(
      `selftest：${c.label} ⇒ 场景 ALL-READ 必红（命中「${c.hit}」）`,
      red.some((name) => name.includes(c.hit)),
      `红 ${red.length} 条：${red.join(" / ") || "无"}`,
    );
    check(`selftest：${c.label} 注入后页面仍能跑（不是驱动坏了才判红）`, run.obs.title === "pi hub" && run.obs.bodyLen > 0);
  }

  // ---- 阴性控制（web-scroll-top-jitter-r1 场景 P）：旧 R-A/R-B/R-C 各一条必红 ----
  const pControls = [
    { unit: CONTROL_ROOT_ID.P_ANCHOR_EARLY_ROOT, root: P_ANCHOR_EARLY_ROOT, label: "锚点放回 await 之前（旧 R-A）", hit: "T1 回拉" },
    { unit: CONTROL_ROOT_ID.P_FULL_REBUILD_ROOT, root: P_FULL_REBUILD_ROOT, label: "loadOlderHistory 改回整屏重建（旧 R-B）", hit: "T3 增量 prepend" },
    { unit: CONTROL_ROOT_ID.P_NO_DIRECTION_ROOT, root: P_NO_DIRECTION_ROOT, label: "去掉向上滚方向判断（旧 R-C）", hit: "T4 触发闸" },
    { unit: CONTROL_ROOT_ID.P_NO_COOLDOWN_ROOT, root: P_NO_COOLDOWN_ROOT, label: "去掉自动翻页冷却", hit: "T4 触发闸" },
  ];
  for (const c of pControls) {
    if (!wantControl(c.unit)) continue;
    let run = { obs: null, error: "" };
    try {
      run = await renderWith(c.root, { waitMs: 6000, steps: P_STEPS });
    } catch (err) {
      run.error = err.message;
    }
    if (!run.obs) {
      skip(`web-render selftest（Firefox 起不来/驱动失败）：${c.label}`, run.error);
      continue;
    }
    const red = prependRenderChecks(run.obs).filter((r) => !r.ok).map((r) => r.name);
    check(
      `selftest：${c.label} ⇒ 场景 P 必红（命中「${c.hit}」）`,
      red.some((name) => name.includes(c.hit)),
      `红 ${red.length} 条：${red.join(" / ") || "无"}`,
    );
    check(`selftest：${c.label} 注入后页面仍能跑（不是驱动坏了才判红）`, run.obs.title === "pi hub" && run.obs.bodyLen > 0);
  }

  // ---- 阴性控制（user-todo-20261220-r2 场景 N4，P2-3）：提交后不写 localWorkspaces ⇒ 场景 N4 必红 ----
  {
    const c = { unit: CONTROL_ROOT_ID.N4_NO_LOCAL_SAVE_ROOT, root: N4_NO_LOCAL_SAVE_ROOT, label: "提交后不写 localWorkspaces", hit: "场景 N4（R5）" };
    if (wantControl(c.unit)) {
      let run = { obs: null, error: "" };
      try {
        run = await renderWith(c.root, { waitMs: 6000, steps: N4_STEPS });
      } catch (err) {
        run.error = err.message;
      }
      if (!run.obs) {
        skip(`web-render selftest（Firefox 起不来/驱动失败）：${c.label}`, run.error);
      } else {
        const red = n4RenderChecks(run.obs).filter((r) => !r.ok).map((r) => r.name);
        check(
          `selftest：${c.label} ⇒ 场景 N4 必红（命中「${c.hit}」）`,
          red.some((name) => name.includes(c.hit)),
          `红 ${red.length} 条：${red.join(" / ") || "无"}`,
        );
        check(`selftest：${c.label} 注入后页面仍能跑（不是驱动坏了才判红）`, run.obs.title === "pi hub" && run.obs.bodyLen > 0);
      }
    }
  }

  // ---- 阴性控制（user-todo-20261220-r2 场景 N5）：每轮按钮回文字/朗读不切 Stop/撤回本轮 aria 不更新 ⇒ 必红 ----
  const n5Controls = [
    { unit: CONTROL_ROOT_ID.N5_TEXT_LABEL_BUG_ROOT, root: N5_TEXT_LABEL_BUG_ROOT, label: "每轮按钮改回文字 label", hit: "场景 N5（I1）" },
    { unit: CONTROL_ROOT_ID.N5_SPEAK_NO_STOP_ROOT, root: N5_SPEAK_NO_STOP_ROOT, label: "朗读态不切 Stop 图标", hit: "场景 N5（I4）" },
    { unit: CONTROL_ROOT_ID.N5_REWIND_ARIA_BUG_ROOT, root: N5_REWIND_ARIA_BUG_ROOT, label: "撤回本轮 aria 不更新", hit: "场景 N5（I6）" },
  ];
  for (const c of n5Controls) {
    if (!wantControl(c.unit)) continue;
    let run = { obs: null, error: "" };
    try {
      run = await renderWith(c.root, { waitMs: 6000, steps: N5_STEPS });
    } catch (err) {
      run.error = err.message;
    }
    if (!run.obs) {
      skip(`web-render selftest（Firefox 起不来/驱动失败）：${c.label}`, run.error);
      continue;
    }
    const red = n5RenderChecks(run.obs).filter((r) => !r.ok).map((r) => r.name);
    check(
      `selftest：${c.label} ⇒ 场景 N5 必红（命中「${c.hit}」）`,
      red.some((name) => name.includes(c.hit)),
      `红 ${red.length} 条：${red.join(" / ") || "无"}`,
    );
    check(`selftest：${c.label} 注入后页面仍能跑（不是驱动坏了才判红）`, run.obs.title === "pi hub" && run.obs.bodyLen > 0);
  }

  // ---- 阴性控制（rewind-any-point-r1 场景 RW）：确认改走 fork / 流式不拦 / 漏 warning ⇒ 必红 ----
  const RW_STEPS_FOR_TEST = [SCENARIO_RW_SETUP, SCENARIO_RW1, SCENARIO_RW2, SCENARIO_RW3, SCENARIO_RW4, SCENARIO_RW5, SCENARIO_RW6, SCENARIO_RW_CLEANUP];
  const rwControls = [
    { unit: CONTROL_ROOT_ID.RW_FORK_BUG_ROOT, root: RW_FORK_BUG_ROOT, label: "确认后改走 fork（/tree 变 /fork）", hit: "RW1：rewindPoints" },
    { unit: CONTROL_ROOT_ID.RW_NO_STREAM_GUARD_ROOT, root: RW_NO_STREAM_GUARD_ROOT, label: "流式中跳过前置 abort（不先停止生成）", hit: "RW4：流式中确认后先 /abort" },
    { unit: CONTROL_ROOT_ID.RW_NO_WARNING_ROOT, root: RW_NO_WARNING_ROOT, label: "漏 warning（悬空检测恒 false）", hit: "RW1：rewindPoints" },
    { unit: CONTROL_ROOT_ID.RW_NO_BLOCK_ANCHOR_ROOT, root: RW_NO_BLOCK_ANCHOR_ROOT, label: "思考块漏写所属 entryId 锚点", hit: "RW6：右键思考块" },
  ];
  for (const c of rwControls) {
    if (!wantControl(c.unit)) continue;
    let run = { obs: null, error: "" };
    try {
      run = await renderWith(c.root, { waitMs: 6000, steps: RW_STEPS_FOR_TEST });
    } catch (err) {
      run.error = err.message;
    }
    if (!run.obs) {
      skip(`web-render selftest（Firefox 起不来/驱动失败）：${c.label}`, run.error);
      continue;
    }
    const red = rwRenderChecks(run.obs).filter((r) => !r.ok).map((r) => r.name);
    check(
      `selftest：${c.label} ⇒ 场景 RW 必红（命中「${c.hit}」）`,
      red.some((name) => name.includes(c.hit)),
      `红 ${red.length} 条：${red.join(" / ") || "无"}`,
    );
    check(`selftest：${c.label} 注入后页面仍能跑（不是驱动坏了才判红）`, run.obs.title === "pi hub" && run.obs.bodyLen > 0);
  }

  // ---- 阴性控制（user-todo-20261222 R9）：app.js 不把 entryId 写进 confirm 气泡 ⇒ 场景 R9 必红 ----
  if (wantControl(CONTROL_ROOT_ID.R9_NO_ENTRYID_ROOT)) {
    let run = { obs: null, error: "" };
    try {
      run = await renderWith(R9_NO_ENTRYID_ROOT, { waitMs: 6000, steps: [SCENARIO_R9_ENTRYID] });
    } catch (err) {
      run.error = err.message;
    }
    if (!run.obs) {
      skip("web-render selftest（Firefox 起不来/驱动失败）：R9 app 不写 entryId", run.error);
    } else {
      const red = r9RenderChecks(run.obs).filter((r) => !r.ok).map((r) => r.name);
      check(
        "selftest：app.js 不把 entryId 写进 confirm 气泡 ⇒ 场景 R9 必红（命中「场景 R9：app.handleEvent」）",
        red.some((name) => name.includes("场景 R9：app.handleEvent")),
        `红 ${red.length} 条：${red.join(" / ") || "无"}`,
      );
      check("selftest：app.js 不写 entryId 注入后页面仍能跑（不是驱动坏了才判红）", run.obs.title === "pi hub" && run.obs.bodyLen > 0);
    }
  }

} else {
  // `--only` 只选 LOCALE 时不必跑主场景渲染；其他场景共用一次 RUNTIME_STEPS 渲染（按族拆渲染留阶段 3）。
  const needMainRender = !selectedScenarioIds || [...selectedScenarioIds].some((id) => id !== "web-render/scenario-LOCALE");
  const needLocaleRender = !selectedScenarioIds || selectedScenarioIds.has("web-render/scenario-LOCALE");
  let mainObs = null;
  if (needMainRender) {
    let run = { obs: null, error: "" };
    try {
      run = await renderWith(null, { waitMs: 6000, steps: RUNTIME_STEPS });
    } catch (err) {
      run.error = err.message;
    }
    const obs = run.obs;
    mainObs = obs;
    if (!obs) {
      skip("web-render（Firefox 起不来/驱动失败）", run.error);
    } else {
      const problems = judge(obs);
      if (shouldReport("web 首屏：")) for (const p of problems) check(`web 首屏：${p}`, false);
      if (shouldReport("web 首屏可渲染")) {
        check(
          "web 首屏可渲染（无脚本错误 + 骨架已摘 + 主界面可见）",
          problems.length === 0,
          problems.length ? "" : `title=${obs.title} boot=${obs.boot} login=${obs.login} sessions=${obs.sessions} 正文 ${obs.bodyLen} 字`,
        );
      }
      reportResults(scenarioChecks(obs));
      reportResults(layoutChecks(obs));
      reportResults(anchorChecks(obs));
      reportResults(foldChecks(obs));
      reportResults(uxRenderChecks(obs));
      reportResults(inactiveRenderChecks(obs));
      reportResults(w2RenderChecks(obs));
      reportResults(w4RenderChecks(obs));
      reportResults(pgFoldRenderChecks(obs));
      reportResults(searchClearRenderChecks(obs));
      reportResults(tRenderChecks(obs));
      reportResults(qRenderChecks(obs));
      reportResults(slashRenderChecks(obs));
      reportResults(u3RenderChecks(obs));
      reportResults(u6RenderChecks(obs));
      reportResults(r13RenderChecks(obs));
      reportResults(r13GlobalRenderChecks(obs));
      reportResults(r13AttRenderChecks(obs));
      reportResults(wgRenderChecks(obs));
      reportResults(n4RenderChecks(obs));
      reportResults(groupAddRenderChecks(obs));
      reportResults(qrRenderChecks(obs));
      reportResults(allReadRenderChecks(obs));
      reportResults(opsPanelRenderChecks(obs));
      reportResults(updateCenterChecks(obs));
      reportResults(prependRenderChecks(obs));
      reportResults(n5RenderChecks(obs));
      const trees = obs.steps.filter((st) => st?.__rw === "tree");
      reportResults([320, 1120].map((width) => ({
        name: `RW9：${width}px 触屏折叠、键盘跨段、搜索定位及取消零写入`,
        ok: trees.some((st) => st.layout?.viewport === width && st.writes === 0), detail: JSON.stringify(trees),
      })));
      reportResults(rwRenderChecks(obs));
      reportResults(mmRenderChecks(obs));
      reportResults(sidebarCollapseChecks(obs));
      reportResults(dropAttachChecks(obs));
      reportResults(termRenderChecks(obs));
      reportResults(r9RenderChecks(obs));
    }
  }
  if (needMainRender) {
    let kbRun = { obs: null, error: "" };
    try {
      kbRun = await renderWith(null, { waitMs: 4000, newWindow: true, steps: [
        { viewport: { width: 390, height: 844 } },
        UPDATE_KEYBOARD_FIXTURE,
        { tabUntil: "#btn-ops-update-start", max: 80 },
        { pressKey: "Enter" },
        { wait: 60 },
        SCENARIO_UPDATE_KEYBOARD_MID,
        { pressKey: "Enter" },
        { wait: 450 },
        SCENARIO_UPDATE_KEYBOARD_CHECK,
      ] });
    } catch (err) { kbRun.error = err.message; }
    if (!kbRun.obs) skip("web-render update 键盘场景（Firefox 起不来/驱动失败）", kbRun.error);
    else reportResults(updateKeyboardChecks(kbRun.obs));

    let reloadRun = { obs: null, error: "" };
    try {
      const reloadConfig = { enabled: true, sessionId: "sid-old", rememberedSession: "sess-orig", running: "0.93.22", installed: "0.93.22", webAssets: "web-v1", updateLast: null, task: null, installable: { version: "0.93.23", source: "npm-registry", checkedAt: "now", errorCode: null } };
      const reloadUrl = base + "#updateFixture=" + encodeURIComponent(JSON.stringify(reloadConfig));
      reloadRun = await renderWith(null, { waitMs: 1500, url: reloadUrl, preloadScript: UPDATE_RELOAD_PRELOAD, steps: [
        SCENARIO_UPDATE_RELOAD_SEED,
        { reload: true, reloadMs: 1800 },
        SCENARIO_UPDATE_RELOAD_CHECK,
      ] });
    } catch (err) { reloadRun.error = err.message; }
    if (!reloadRun.obs) skip("web-render update 真实重载场景（Firefox 起不来/驱动失败）", reloadRun.error);
    else reportResults(updateReloadChecks(reloadRun.obs));
  }
  // 场景 LOCALE（dispatch-r15 W-I18N）：单独一次渲染（profile 写 intl.accept_languages=en-US）
  if (needLocaleRender && (selectedScenarioIds || mainObs)) {
    let localeRun = { obs: null, error: "" };
    try {
      localeRun = await renderWith(null, { waitMs: 6000, prefs: LOCALE_EN_PREFS, steps: [SCENARIO_LOCALE] });
    } catch (err) {
      localeRun.error = err.message;
    }
    if (!localeRun.obs) {
      skip("web-render locale 场景（Firefox 起不来/驱动失败）", localeRun.error);
    } else {
      reportResults(localeRenderChecks(localeRun.obs));
      if (shouldReport("场景 LOCALE")) {
        check("场景 LOCALE：无页面脚本错误", localeRun.obs.errors.length === 0, localeRun.obs.errors[0] ?? "");
      }
    }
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
