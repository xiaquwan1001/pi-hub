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
 *   5. 运行态场景 B（r9 R1 欠债）：`#load-older-row` 置可见 → 真点 `#btn-load-older-close` ⇒ 整行 hidden。
 *   6. 运行态场景 F（web-attachments-r1 A2/A3/A4/A5）：带 2 个附件（1 图 + 1 txt）的 user 消息经生产链路
 *      落地后正文不含 `[附件]`、`.attachment-card` = 2、图片卡里 `<img>` 真加载（`naturalWidth > 0`）、
 *      点 txt 卡 ⇒ 右侧面板出现且**真读到**夹具内容、点图片卡 ⇒ 全屏查看器、`Esc` 后消失、
 *      路径在 UPLOAD_DIR 外（cookie 403）⇒ 面板写「需要设备令牌」，全程 `window.__errs` 为空。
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

/**
 * 场景 F 的附件夹具：`PI_HUB_UPLOAD_DIR` 指向临时目录（`/v1/files` 对 cookie 只开这个子树），
 * 里面放一张 1x1 PNG（缩略图判据需要**真能解码**的图，否则 `naturalWidth` 恒为 0）和一个纯文本
 * （正文有 `hello-attachment` 标记，用来证明面板里显示的是**文件内容**而不是文件名）。
 * 另有一个在本目录**之外**的文本：cookie 读它必 403（A5 的降级文案）。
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
/** 同一次运行里另一个临时目录 = UPLOAD_DIR 之外（cookie 读它 403 `path_not_allowed`）。 */
const outsideDir = tempDir("pi-hub-render-outside-");
const fixtureOutside = path.join(outsideDir, "r1-attach-outside.txt");
fs.writeFileSync(fixtureOutside, "outside-hello\n");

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
async function render(url, { waitMs = 6000, steps = [] } = {}) {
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
        const raw = await evaluate(`(async () => JSON.stringify(await (${expression})))()`);
        stepValues.push(typeof raw === "string" ? JSON.parse(raw) : null);
      } catch (err) {
        stepValues.push({ __error: err.message });
      }
    }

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
// `#btn-load-older-close` 的监听器由 `sessions.js#bindSessions` 在 boot 时接上）。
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

/** 场景 B（R1 欠债）：`#load-older-row` 置可见后真点 `#btn-load-older-close` ⇒ 整行 hidden。 */
const SCENARIO_B_CLOSE_OLDER = `(() => {
  const row = document.getElementById("load-older-row");
  const close = document.getElementById("btn-load-older-close");
  if (!row || !close) return { present: false };
  row.hidden = false;
  const beforeVisible = !row.hidden;
  close.click();
  const stillOlderButton = document.getElementById("btn-load-older");
  return { present: true, beforeVisible, hidden: row.hidden === true, buttonSurvives: Boolean(stillOlderButton) };
})()`;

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
  // 两颗都强制可见（显隐判据不在本场景内；这里只量落点）
  oldestRow.hidden = false; oldest.hidden = false;
  row.hidden = false; latest.hidden = false;
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const o = oldest.getBoundingClientRect();
  const m = box.getBoundingClientRect();
  const l = latest.getBoundingClientRect();
  const groups = [...document.querySelectorAll("#messages .process-group summary")].map((s) => s.getBoundingClientRect());
  const intersects = (a, b) => !(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top);
  return {
    present: true,
    oldestBottom: o.bottom,
    messagesTop: m.top,
    latestTop: l.top,
    messagesBottom: m.bottom,
    overlapsGroups: groups.some((g) => intersects(o, g)),
    groupCount: groups.length,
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
  return { groupCount: groups.length, turn1: names[0] ?? [], turn2: names[1] ?? [], keys: groups.map((g) => g.dataset.key ?? "") };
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
  marker: "hello-attachment",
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
  return {
    clicked: true,
    panelVisible: !panel.hidden && panel.checkVisibility(),
    title: document.getElementById("attach-preview-title").textContent,
    hasMarker: body.textContent.includes(fx.marker),
    // 纯文本：标记在 pre 的 textContent 里且没有子元素（不渲染 HTML）
    plainText: Boolean(pre) && pre.textContent.includes(fx.marker) && pre.children.length === 0,
    width: Math.round(panel.getBoundingClientRect().width),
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

/** 场景 F-5（A5 降级）：路径在 `PI_HUB_UPLOAD_DIR` 之外 ⇒ cookie 读不到（403），面板要明确写清楚。 */
const SCENARIO_F_DEGRADE = `(async () => {
  ${MODULE_URL_HELPER}
  const mb = await import(modUrl("model-blocks.js"));
  const messages = await import(modUrl("messages.js"));
  const { state } = await import(modUrl("state.js"));
  const fx = ${FIXTURE};
  const [item] = mb.historyToItems([{ role: "user", text: "看这个路径\\n\\n[附件] " + fx.outside, ts: 2 }]);
  state.items.push(item);
  messages.appendItemEl(item);
  const card = item.el.querySelector(".attachment-card");
  if (!card) return { cardCount: 0 };
  card.click();
  const body = document.getElementById("attach-preview-body");
  for (let i = 0; i < 100 && !body.textContent.includes("设备令牌"); i += 1) await new Promise((r) => setTimeout(r, 50));
  return {
    cardCount: item.el.querySelectorAll(".attachment-card").length,
    panelVisible: !document.getElementById("attach-preview").hidden,
    needsToken: body.textContent.includes("设备令牌"),
    text: body.textContent,
    errs: (window.__errs || []).length,
  };
})()`;

/**
 * 场景 G（web-layout-r1 §1 G1–G5 + §3 D1–D5）：会话页**纵向瘦身**的真几何。
 * 用户 2026-12-14 14:2x：「web 版会话的正文被太多固定标识挤压了」⇒ 本批把固定条合并（§2 A/B/D）
 * 并把「正文可视高度」做成可机检的棘轮。为什么必须真 DOM：这些判据全是**像素**（合并后两件是否同排、
 * 行是否还白占高度、窄屏是否横溢），结构断言只能证明「HTML 里谁在谁前面」。
 *
 * 量的是什么：
 *   - `ratio` = `#messages.clientHeight / window.innerHeight`（G1）；
 *   - `chrome` = **除 `.topbar` 外**的常驻占位条（`#history-more` / `#jump-oldest-row` / `#jump-row` /
 *     `#session-actions`，已并进某条的不重复计）高度之和（G2）；
 *   - `overlapIds` = A/B/D 里与 `#messages` 矩形相交的元素（G3 零重叠）；
 *   - `scrollWidth/clientWidth`（G4 窄屏不许横溢）。
 * 同一份表达式在 1280×800 与 420×800 各跑一次（`LAYOUT_VIEWPORTS`）。
 */
const SCENARIO_G_MEASURE = `(async () => {
  // 四个条件一次性摆出来：有会话（动作条）/ 还有更早（加载更早 + ↑ 最早）/ 不在底部（↓ 最新）/ 只读（peek 文案）。
  // 固定条的**存在性**不在本场景里判（D5 判 DOM+可点）；这里量的是它们都在场时的纵向占位。
  const show = (id, text) => {
    const el = document.getElementById(id);
    if (!el) return false;
    if (typeof text === "string") el.textContent = text;
    el.hidden = false;
    return true;
  };
  show("session-actions");
  show("agent-slot", "2/0");
  show("history-more");
  show("btn-load-history", "加载更早（40/1200）");
  show("jump-oldest-row");
  show("btn-jump-oldest");
  show("jump-row");
  show("btn-jump");
  show("peek-note", "未运行 · 发送即启动（这条会话没有活写者，发送会接管）");
  const prompt = document.getElementById("prompt");
  if (prompt) prompt.value = "量版面";
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

  const box = document.getElementById("messages");
  const rectOf = (el) => {
    const r = el.getBoundingClientRect();
    return {
      top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height,
      cx: (r.left + r.right) / 2, cy: (r.top + r.bottom) / 2,
    };
  };
  const visible = (el) => Boolean(el) && !el.hidden && el.getClientRects().length > 0 && el.getBoundingClientRect().height > 0;
  const m = rectOf(box);
  const topbar = document.querySelector(".topbar");

  // 常驻占位条：A（会话动作）/ B（更早条）/ D（底部条）。
  // 并进顶栏的（A）高度记在 topbar 里 ⇒ 不另算一条；只数**最外层**（已并进某条的子孙不重复计：
  // #history-more 在 #jump-oldest-row 里、#peek-note 在 #jump-row 里）。
  const CHROME_IDS = ["session-actions", "history-more", "jump-oldest-row", "jump-row", "peek-note"];
  const candidates = CHROME_IDS
    .map((id) => document.getElementById(id))
    .filter((el) => visible(el) && !el.closest(".topbar"));
  const chrome = candidates
    .filter((el) => !candidates.some((other) => other !== el && other.contains(el)))
    .map((el) => ({ id: el.id, height: Math.round(el.getBoundingClientRect().height * 100) / 100 }));
  const chromeSum = Math.round(chrome.reduce((sum, row) => sum + row.height, 0) * 100) / 100;

  const oldest = document.getElementById("btn-jump-oldest");
  const load = document.getElementById("btn-load-history");
  const latest = document.getElementById("btn-jump");
  const peek = document.getElementById("peek-note");
  const o = rectOf(oldest);
  const l = rectOf(load);
  const la = rectOf(latest);
  const p = rectOf(peek);

  // D3：A/B/D 任一元素的矩形与 #messages 的可视区**不相交**（层级分离 R3）。
  // 同时记「浮动定位」：position: fixed/absolute 的条即使这一帧没盖住正文，也已经脱离流内容器
  // （INTENT.md §2 R3：view 级不得浮到内容上）——它是下一次滚动/换视口就压住正文的同一病根，
  // 也是本批阴性控制 c（某条改 position:fixed; bottom:0）要判红的那条。
  const CHROME_EL_IDS = ["session-actions", "jump-oldest-row", "jump-row", "btn-jump-oldest", "btn-load-history", "btn-jump", "peek-note"];
  const intersects = (a, b) => !(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top);
  const overlapIds = CHROME_EL_IDS.filter((id) => {
    const el = document.getElementById(id);
    return visible(el) && intersects(rectOf(el), m);
  });
  const floatingIds = CHROME_EL_IDS.filter((id) => {
    const el = document.getElementById(id);
    if (!visible(el)) return false;
    const pos = getComputedStyle(el).position;
    return pos === "fixed" || pos === "absolute";
  });

  // D5：本批涉及的每个入口都还在 DOM 里且可点（可见 + 未禁用）。
  const clickable = {};
  for (const id of ["act-compact", "act-usage", "agent-slot", "btn-load-history", "btn-jump-oldest", "btn-jump", "peek-note"]) {
    const el = document.getElementById(id);
    clickable[id] = Boolean(el) && el.getClientRects().length > 0 && el.disabled !== true;
  }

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
    messagesHeight: Math.round(m.height),
    messagesTop: Math.round(m.top),
    messagesBottom: Math.round(m.bottom),
    ratio: Math.round((m.height / window.innerHeight) * 1000) / 1000,
    topbarHeight: topbar ? Math.round(topbar.getBoundingClientRect().height) : null,
    chrome,
    chromeSum,
    bTopGap: Math.round(Math.abs(o.top - l.top) * 100) / 100,
    bBottoms: [Math.round(o.bottom), Math.round(l.bottom)],
    bAboveMessages: o.bottom <= m.top + 0.5 && l.bottom <= m.top + 0.5,
    dCenterGap: Math.round(Math.abs(la.cy - p.cy) * 100) / 100,
    dSameLine: Math.abs(la.cy - p.cy) <= 4,
    overlapIds,
    floatingIds,
    clickable,
    sendRight: sendBtn ? Math.round(sendBtn.getBoundingClientRect().right) : null,
    promptWidth: prompt ? Math.round(prompt.getBoundingClientRect().width) : null,
    composerOverflowIds,
    scrollWidth: scrolling ? scrolling.scrollWidth : 0,
    clientWidth: scrolling ? scrolling.clientWidth : 0,
  };
})()`;

const RUNTIME_STEPS = [
  SCENARIO_A_SETUP,
  SCENARIO_A_CLICK,
  SCENARIO_A_AFTER_CLICK,
  SCENARIO_A_REPATCH,
  SCENARIO_A_FOLD_ALL,
  SCENARIO_B_CLOSE_OLDER,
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
  { viewport: { width: 1280, height: 800 } },
  SCENARIO_G_MEASURE,
  { viewport: { width: 420, height: 800 } },
  SCENARIO_G_MEASURE,
];

/**
 * 场景 A 的判据（同一份也用于 `--selftest` 的坏 web root：把组包装禁掉必须判红）。
 * @param {any} obs `render()` 的观测结果
 * @returns {Array<{name:string, ok:boolean, detail:string}>}
 */
function scenarioChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const [setup, click, afterClick, repatch, foldAll, closeOlder, live, liveTool, jumpGeom, eSetup, eRepatch, eTwoTurns,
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
    "场景 A：组头文案对齐安卓（折叠态 `过程 · 思考 + 2 个工具`）",
    typeof setup?.label === "string" && setup.label.includes("过程 · 思考 + 2 个工具"),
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
    "场景 A：applyProcessFolded(true) 后组重闭合 + 组头变 `过程 · 已折叠`",
    foldAll?.folded === true && foldAll?.open === false && foldAll?.bodyVisible === false && foldAll?.label === "过程 · 已折叠",
    err(foldAll) || `folded=${foldAll?.folded} open=${foldAll?.open} label=「${foldAll?.label}」`,
  );
  add(
    "场景 B：#btn-load-older-close 真点击后整行 hidden（R1 欠债）",
    closeOlder?.present === true && closeOlder?.beforeVisible === true && closeOlder?.hidden === true && closeOlder?.buttonSurvives === true,
    err(closeOlder) || JSON.stringify(closeOlder ?? {}),
  );
  add(
    "场景 A：运行中组默认展开 + 组头 `过程 · 思考中…`（流式新组也不落在收起态）",
    live?.open === true && live?.bodyVisible === true && live?.label === "过程 · 思考中…" && live?.tools === 2,
    err(live) || `open=${live?.open} label=「${live?.label}」tools=${live?.tools}`,
  );
  add(
    "场景 A：有工具在跑 ⇒ 组头 `过程 · 运行 bash…`",
    liveTool?.label === "过程 · 运行 bash…" && liveTool?.open === true,
    err(liveTool) || `label=「${liveTool?.label}」`,
  );
  add(
    "场景 C：I-1 `↑ 最早` 真渲染在消息区**之上**、I-2 `↓ 最新` 在下（R1 方向一致）",
    jumpGeom?.present === true && jumpGeom.oldestBottom <= jumpGeom.messagesTop && jumpGeom.latestTop >= jumpGeom.messagesBottom,
    err(jumpGeom) ||
      `oldestBottom=${Math.round(jumpGeom?.oldestBottom ?? NaN)} messagesTop=${Math.round(jumpGeom?.messagesTop ?? NaN)} ` +
        `latestTop=${Math.round(jumpGeom?.latestTop ?? NaN)} messagesBottom=${Math.round(jumpGeom?.messagesBottom ?? NaN)}`,
  );
  add(
    "场景 C：I-1 与任何过程组组头矩形不相交（R3 层级分离）",
    jumpGeom?.present === true && jumpGeom.overlapsGroups === false,
    err(jumpGeom) || `overlapsGroups=${jumpGeom?.overlapsGroups} 组头数=${jumpGeom?.groupCount}`,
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
    "场景 E：组头文案 = 本轮合计 `过程 · 思考 + 3 个工具`",
    typeof eSetup?.label === "string" && eSetup.label.includes("过程 · 思考 + 3 个工具"),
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
    "场景 F（A5）：UPLOAD_DIR 之外的路径 ⇒ 面板写「需要设备令牌」，且不产生未捕获错误",
    fDegrade?.cardCount === 1 && fDegrade.panelVisible === true && fDegrade.needsToken === true && fDegrade.errs === 0,
    err(fDegrade) || `card=${fDegrade?.cardCount} panel=${fDegrade?.panelVisible} 文案=${String(fDegrade?.text).slice(0, 40)} errs=${fDegrade?.errs}`,
  );
  return results;
}

/**
 * web-layout-r1 §1/§3 的棘轮值与判据。
 *
 * 基线（**本批改前**的真 DOM 读数）量在 1280×800 / 420×800 两个视口上，量完就钉在这里：
 * 改后不许往差的方向变（正文变矮 / 固定条变高 / 窄屏横溢）。数字来源见
 * `.pi/plans/web-layout-r1/L-Y.md` 的「改前/改后读数表」。
 */
const LAYOUT_RATCHET = {
  /** G1：`#messages.clientHeight / innerHeight` 下限（1280×800）。
   *  PLAN §1 G1 的底线是 0.62；这里钉的 0.75 是**本批改后实测值**（0.765）的棘轮（改前基线 0.583）。 */
  messagesRatio: 0.75,
  /** G4：同上口径的下限（420×800 窄屏；实测 0.766）。 */
  messagesRatioNarrow: 0.75,
  /** G2：除 `.topbar` 外的常驻占位条总高上限（CSS px，两个视口同口径）。
   *  改前 169.8px（A/B/D 各占一条 + 只读提示单独一行）⇒ 改后 80px（B 40 + D 40）。 */
  chromeSum: 96,
  /** D1b：顶栏必须仍是**一行**（A 并进去后不许把它撑成两行）。改前/改后都是 49px。 */
  topbarHeight: 49,
  /** D4：窄屏下输入框至少留这么宽（420px 视口里控件的固定宽度不能把输入挤没）。 */
  promptMinWidth: 60,
  /** PLAN §2 的余量口径：条件条（`#attachments`/`#ui-requests`）出现时最多再吃掉这么多纵向空间，
   *  扣掉后正文比仍须 ≥ PLAN G1 的 0.62。取两行 chip/卡片的高度（96px）当上限。 */
  conditionalRowsPx: 96,
};

/**
 * web-layout-r1 的判据（场景 G 的两份读数：宽屏 / 窄屏）。
 * @param {any} obs `render()` 的观测结果
 * @returns {Array<{name:string, ok:boolean, detail:string}>}
 */
function layoutChecks(obs) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const gs = (obs.steps ?? []).filter((step) => step && step.__g);
  const [wide, narrow] = gs;
  const err = (v) => (v?.__error ? `页面求值异常：${v.__error}` : "");
  const brief = (g) =>
    g
      ? `viewport=${g.viewport?.width}×${g.viewport?.height} 正文=${g.messagesHeight}px ratio=${g.ratio} `
        + `固定条=[${(g.chrome ?? []).map((row) => `${row.id}:${row.height}`).join(" ")}] 合计=${g.chromeSum}px topbar=${g.topbarHeight}px`
      : "（没有读数）";
  const D5_IDS = ["act-compact", "act-usage", "agent-slot", "btn-load-history", "btn-jump-oldest", "btn-jump", "peek-note"];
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
    `场景 G（G2）：除顶栏外的常驻占位条总高 ≤ ${LAYOUT_RATCHET.chromeSum}px（棘轮，宽屏）`,
    typeof wide?.chromeSum === "number" && wide.chromeSum <= LAYOUT_RATCHET.chromeSum,
    err(wide) || brief(wide),
  );
  add(
    "场景 G（D2a）：B 条里「↑ 最早」与「加载更早」同排（top 差 ≤ 2px）且都在 #messages 之上",
    typeof wide?.bTopGap === "number" && wide.bTopGap <= 2 && wide.bAboveMessages === true,
    err(wide) || `top 差=${wide?.bTopGap}px 都在正文之上=${wide?.bAboveMessages} 下沿=[${wide?.bBottoms}] 正文顶=${wide?.messagesTop}`,
  );
  add(
    "场景 G（D2b）：D 条里「↓ 最新」与只读提示同排（中线差 ≤ 4px）",
    typeof wide?.dCenterGap === "number" && wide.dSameLine === true,
    err(wide) || `中线差=${wide?.dCenterGap}px`,
  );
  add(
    "场景 G（D3）：A/B/D 任一元素与 #messages 不相交（零重叠）且都不浮动定位",
    Array.isArray(wide?.overlapIds) && wide.overlapIds.length === 0
      && Array.isArray(wide?.floatingIds) && wide.floatingIds.length === 0,
    err(wide) || `相交元素=[${(wide?.overlapIds ?? []).join(",")}] 浮动定位=[${(wide?.floatingIds ?? []).join(",")}]`,
  );
  add(
    `场景 G（D4）：窄屏 420×800 正文比 ≥ ${LAYOUT_RATCHET.messagesRatioNarrow} 且固定条 ≤ ${LAYOUT_RATCHET.chromeSum}px`,
    typeof narrow?.ratio === "number" && narrow.ratio >= LAYOUT_RATCHET.messagesRatioNarrow
      && typeof narrow.chromeSum === "number" && narrow.chromeSum <= LAYOUT_RATCHET.chromeSum,
    err(narrow) || brief(narrow),
  );
  add(
    "场景 G（D4）：窄屏下 B/D 仍各自同排且零重叠、顶栏仍一行",
    narrow?.bTopGap <= 2 && narrow?.bAboveMessages === true && narrow?.dSameLine === true
      && Array.isArray(narrow?.overlapIds) && narrow.overlapIds.length === 0
      && Array.isArray(narrow?.floatingIds) && narrow.floatingIds.length === 0
      && typeof narrow?.topbarHeight === "number" && narrow.topbarHeight <= LAYOUT_RATCHET.topbarHeight,
    err(narrow) || `top 差=${narrow?.bTopGap} D 中线差=${narrow?.dCenterGap} 相交=[${(narrow?.overlapIds ?? []).join(",")}] topbar=${narrow?.topbarHeight}px`,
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
    "场景 G（D5）：压缩/用量/子代理徽标/加载更早/↑ 最早/↓ 最新/只读提示 全在 DOM 且可点（宽屏）",
    d5(wide).length === 0,
    err(wide) || `不可点/缺失=[${d5(wide).join(",")}]`,
  );
  add(
    "场景 G（D5）：窄屏同样七件全在且可点（功能不减）",
    d5(narrow).length === 0,
    err(narrow) || `不可点/缺失=[${d5(narrow).join(",")}]`,
  );
  return results;
}

// --------------------------------------------------------------- 起真 server
const cfg = tempDir("pi-hub-render-cfg-");
process.env.PI_HUB_CONFIG_DIR = cfg;
process.env.PI_HUB_NO_AUTH = "1";
delete process.env.PI_HUB_TLS_CERT;
delete process.env.PI_HUB_TLS_KEY;

const { DIST_ROOT } = await import("../src/static.mjs");

/** 拷一份 dist 到临时目录再做一处注入。返回注入后的 root（`内联替换` 敢不命中就报错）。 */
function doctoredWebRoot(file, needle, replacement) {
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
  const dir = tempDir("pi-hub-render-doctored-");
  fs.cpSync(DIST_ROOT, dir, { recursive: true });
  const target = path.join(dir, file);
  const src = fs.readFileSync(target, "utf8");
  const mutated = mutate(src);
  if (mutated === src) throw new Error(`注入未命中 ${file}：${label}`);
  fs.writeFileSync(target, mutated);
  return dir;
}

// 阴性控制（默认 run 不注入）：① 把「组包装」禁掉 ⇒ 场景 A 必红；
// ② 把 v0.32.0 的那段注入 bug 塞回去 ⇒ 首屏判据必红。两次跑各自用一份临时 web root。
// `webRoot` 是每请求现读的（src/static.mjs#pickWebRoot），所以同一个 server 就能换 root。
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
// 阴性控制（client-intent-r1 §4 b）：把 I-1 的宿主整条改成浮到左下（旧形状：上意图贴底、盖正文）
// ⇒ 场景 C 的两条几何判据必红。只改 CSS，不改结构：证明「结构对、像素错」也逃不掉。
const JUMP_FIXED_BUG_ROOT = SELFTEST
  ? doctoredWebRoot(
    "style.css",
    ".jump-oldest-row {\n  justify-content: flex-start;",
    ".jump-oldest-row {\n  position: fixed;\n  left: 8px;\n  bottom: 8px;\n  justify-content: flex-start;",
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
    "  const tools = blocks.filter((b) => b.kind === \"toolCall\").length;",
    "  const tools = Math.min(1, blocks.filter((b) => b.kind === \"toolCall\").length);",
  )
  : null;
const PER_MSG_META_BUG_ROOT = SELFTEST
  ? doctoredWebRoot(
    "process-group.js",
    "export function isTurnMetaItem(items, item) {\n  const turn = turnOf(items ?? [item], item);",
    "export function isTurnMetaItem(items, item) {\n  return true;\n  const turn = turnOf(items ?? [item], item);",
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
const JUMP_ROW_FIXED_BUG_ROOT = SELFTEST
  ? doctoredWebRoot("style.css", ".jump-row {\n  display: flex;", ".jump-row {\n  position: fixed;\n  left: 0;\n  right: 0;\n  bottom: 0;\n  display: flex;")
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

const { createHubServer } = await import("../src/server.mjs");
const hub = createHubServer({});
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}/`;

/** 带注入 web root 跑一次页面（拿到观测结果或错误文本）。 */
async function renderWith(root, options) {
  const saved = process.env.PI_HUB_WEB_ROOT;
  if (root) process.env.PI_HUB_WEB_ROOT = root;
  try {
    return { obs: await render(base, options), error: "" };
  } catch (err) {
    return { obs: null, error: err.message };
  } finally {
    if (root) process.env.PI_HUB_WEB_ROOT = saved ?? "";
    if (!saved && root) delete process.env.PI_HUB_WEB_ROOT;
  }
}

if (!fs.existsSync(FIREFOX)) {
  skip("web-render（缺 Firefox）", `找不到 ${FIREFOX}；装 firefox 或设 PI_FIREFOX_BIN`);
} else if (SELFTEST) {
  // ---- 阴性控制 ①：组包装禁掉（groupProcessBlocks 恒返回逐块 = 今天的 N 行形状）----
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

  // ---- 阴性控制 ②：v0.32.0 的 `data` 未定义 ⇒ 首屏判据必红 ----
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

  // ---- 阴性控制 ③：I-1 宿主条改成 position:fixed 贴左下 ⇒ 场景 C 几何判据必红 ----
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
      "selftest：把 I-1 宿主条改成 position:fixed 贴左下 ⇒ 场景 C 几何判据必红（≥1 条）",
      geometryRed.length >= 1,
      `红 ${red.length} 条：${red.join(" / ") || "无"}`,
    );
    check("selftest：注入后页面仍能跑（不是驱动坏了才判红）", jumpRun.obs.title === "pi hub" && jumpRun.obs.bodyLen > 0);
  }

  // ---- 阴性控制 ④~⑧（web-process-turn-r1 + B-1）：场景 E 的每条判据都要真红 ----
  const E_ONLY = [SCENARIO_E_SETUP, SCENARIO_E_REPATCH, SCENARIO_E_TWO_TURNS];
  const eRed = (obs) => {
    const padded = { ...obs, steps: [...Array(9).fill(undefined), ...(obs.steps ?? [])] };
    return scenarioChecks(padded).filter((r) => !r.ok && r.name.includes("场景 E")).map((r) => r.name);
  };
  const eControls = [
    { root: PER_MESSAGE_BUG_ROOT, label: "把分组改回逐消息（每 item 各自成组）", hit: "恰好 1 个过程组" },
    { root: FIRSTBLOCK_KEY_BUG_ROOT, label: "组 key 改回首条块 key", hit: "data-key 不变" },
    { root: NO_FLUSH_BUG_ROOT, label: "换轮时不做 flush（整段会话当一个轮）", hit: "2 个组" },
    { root: SINGLE_MSG_N_BUG_ROOT, label: "N 取单条消息而非本轮合计", hit: "本轮合计" },
    { root: PER_MSG_META_BUG_ROOT, label: "usage 行改回每条 assistant 都挂", hit: "usage 行只挂一处" },
  ];
  for (const c of eControls) {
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
  const F_ONLY = [SCENARIO_F_SETUP, SCENARIO_F_CLICK_TEXT, SCENARIO_F_CLICK_IMAGE, SCENARIO_F_ESCAPE, SCENARIO_F_DEGRADE];
  const fFirstIndex = RUNTIME_STEPS.indexOf(SCENARIO_F_SETUP);
  const fRed = (obs) => {
    const padded = { ...obs, steps: [...Array(fFirstIndex).fill(undefined), ...(obs.steps ?? [])] };
    return scenarioChecks(padded).filter((r) => !r.ok && r.name.includes("场景 F")).map((r) => r.name);
  };
  const fControls = [
    { root: ATTACH_NO_STRIP_ROOT, label: "正文不剥离（尾注留在正文里）", hit: "不再出现 `[附件]` 尾注" },
    { root: ATTACH_NO_IMG_ROOT, label: "图片卡不放 <img>（改文字卡）", hit: "<img> 真加载" },
    { root: ATTACH_EMPTY_PANEL_ROOT, label: "点卡片不写内容（面板空）", hit: "面板里是文件正文" },
    { root: ATTACH_CARDS_BELOW_ROOT, label: "卡片放到正文之下（insertBefore → append）", hit: "在正文气泡**之上**" },
  ];
  for (const c of fControls) {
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
    { viewport: { width: 1280, height: 800 } },
    SCENARIO_G_MEASURE,
    { viewport: { width: 420, height: 800 } },
    SCENARIO_G_MEASURE,
  ];
  const gControls = [
    { root: SESSION_ACTIONS_ROW_BUG_ROOT, label: "#session-actions 改回独立一行", hit: "G2）" },
    { root: OLDEST_OWN_ROW_BUG_ROOT, label: "「↑ 最早」搬回独立一行", hit: "D2a）" },
    { root: JUMP_ROW_FIXED_BUG_ROOT, label: "某条改 position:fixed 贴底", hit: "D3）" },
    { root: COMPOSER_WIDE_BUG_ROOT, label: "输入区加 min-width: 1200px", hit: "横向溢出" },
  ];
  for (const c of gControls) {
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
} else {
  let run = { obs: null, error: "" };
  try {
    run = await renderWith(null, { waitMs: 6000, steps: RUNTIME_STEPS });
  } catch (err) {
    run.error = err.message;
  }
  const obs = run.obs;
  if (!obs) {
    skip("web-render（Firefox 起不来/驱动失败）", run.error);
  } else {
    const problems = judge(obs);
    for (const p of problems) check(`web 首屏：${p}`, false);
    check(
      "web 首屏可渲染（无脚本错误 + 骨架已摘 + 主界面可见）",
      problems.length === 0,
      problems.length ? "" : `title=${obs.title} boot=${obs.boot} login=${obs.login} sessions=${obs.sessions} 正文 ${obs.bodyLen} 字`,
    );
    for (const result of scenarioChecks(obs)) check(result.name, result.ok, result.detail);
    for (const result of layoutChecks(obs)) check(result.name, result.ok, result.detail);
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
