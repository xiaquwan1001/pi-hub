#!/usr/bin/env node
/**
 * web 工作区 cwd 的「文件系统联想 + 文件夹选择器」回归探针：
 *
 * 用户报告：新建会话表单里的 cwd 联想只对已建过工作区的路径生效，且只能手打 cwd、没有选文件夹入口。
 * 修后判据（静态 + 真 Firefox + 真 server，临时 PI_HUB_CONFIG_DIR + 现造目录树）：
 *   S 静态：`#new-cwd` 无 datalist 依赖；有 `#btn-cwd-browse` / `#cwd-suggestions` / `#cwd-picker-modal`；
 *     app.js 接线 `bindCwdPicker`；cwd-picker.js 复用 dir-browser.js，由它走 `endpointPath("workspace")` 且带 `&list=1`。
 *   B1 前缀联想：输入 `<tmp>/w` → 候选只出 `ws-a`（文件系统一级目录），不是「已有工作区」独有。
 *   B2 已有工作区候选：空输入/前缀命中会话 cwd 时出现带 `cwdPicker.knownTag` 的候选。
 *   B3 键盘/点击补全：点候选把完整路径写回 `#new-cwd`，列表收起。
 *   B4 选择器：点「选择文件夹」打开模态；列出子目录（文件不列）→ 点进子目录 → 「上一级」回来 →
 *      「选择此文件夹」写回 `#new-cwd` 并关闭；「主目录」跳到响应里的 home。
 *   B5 页面无脚本错误。
 * 缺 Firefox ⇒ 静态断言照跑、浏览器部分 SKIP 77（不假绿）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const WEB = path.resolve(REPO, "..", "pi-hub-web");
const FIREFOX = process.env.PI_FIREFOX_BIN || "/usr/bin/firefox";
const EVAL_TIMEOUT_MS = Number(process.env.PI_HUB_CWD_TIMEOUT_MS || 20000) || 20000;

let failures = 0;
const line = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

// ---------------------------------------------------------------- 静态断言
const html = fs.readFileSync(path.join(WEB, "index.html"), "utf8");
const appSrc = fs.readFileSync(path.join(WEB, "app.js"), "utf8");
const pickerPath = path.join(WEB, "cwd-picker.js");
const pickerSrc = fs.existsSync(pickerPath) ? fs.readFileSync(pickerPath, "utf8") : "";
const dirBrowserPath = path.join(WEB, "dir-browser.js");
const dirBrowserSrc = fs.existsSync(dirBrowserPath) ? fs.readFileSync(dirBrowserPath, "utf8") : "";

line("S1 新建会话 cwd 不再依赖 datalist（`list=\"cwd-options\"` 与 `<datalist>` 已移除）", !html.includes("list=\"cwd-options\"") && !html.includes("<datalist"));
line("S2 表单有选择文件夹按钮与自定义候选容器", /id="btn-cwd-browse"/.test(html) && /id="cwd-suggestions"/.test(html) && /id="new-cwd"[^>]*aria-controls="cwd-suggestions"/.test(html));
const labelRowMatch = html.match(/<div class="cwd-label-row">[\s\S]*?<\/div>/);
line(
  "S2b 选择文件夹按钮与工作区 cwd 标签同横栏（输入框独占下一行）",
  Boolean(labelRowMatch) &&
    labelRowMatch[0].includes('for="new-cwd"') &&
    labelRowMatch[0].includes('id="btn-cwd-browse"') &&
    !labelRowMatch[0].includes('id="new-cwd"') &&
    /\.cwd-label-row\s*\{[^}]*justify-content:\s*space-between/.test(fs.readFileSync(path.join(WEB, "style.css"), "utf8")),
);
line(
  "S3 文件夹选择器模态结构齐（modal/path/list/up/home/cancel/select）",
  ["cwd-picker-modal", "cwd-picker-title", "cwd-picker-path", "cwd-picker-list", "cwd-picker-up", "cwd-picker-home", "cwd-picker-cancel", "cwd-picker-select"].every((id) => html.includes(`id="${id}"`)),
);
line("S4 app.js 接线 bindCwdPicker", /import \{ bindCwdPicker \} from "\.\/cwd-picker\.js"/.test(appSrc) && /bindCwdPicker\(\);/.test(appSrc));
line(
  "S5 cwd-picker.js 复用 dir-browser.js，底层走契约端点 + list=1 且 import endpointPath",
  /from "\.\/dir-browser\.js"/.test(pickerSrc) &&
    /from "\.\/protocol-path\.js"/.test(dirBrowserSrc) &&
    /endpointPath\("workspace"\)/.test(dirBrowserSrc) &&
    /list=1/.test(dirBrowserSrc),
);
// S6：纯函数（相对标签 + known/dir 去重归并）单测（Node 直接 import model 叶子）
const wsMod = await import(pathToFileURL(path.join(WEB, "workspaces.js")).href);
const s6Label = [
  wsMod.cwdSuggestionLabel("/home/me/proj/sub", "/home/me/proj"),
  wsMod.cwdSuggestionLabel("/home/me/proj", "/"),
  wsMod.cwdSuggestionLabel("/other/x", "/home/me/proj"),
];
line(
  "S6 候选展示相对当前目录（cwdSuggestionLabel）",
  s6Label[0] === "sub" && s6Label[1] === "home/me/proj" && s6Label[2] === "/other/x",
  JSON.stringify(s6Label),
);
const s6Merged = wsMod.mergeCwdSuggestions(
  [{ kind: "known", value: "/w/a/", label: "a" }, { kind: "known", value: "/w/b", label: "b" }],
  [{ kind: "dir", value: "/w/a", label: "a" }, { kind: "dir", value: "/w/c", label: "c" }],
);
line(
  "S6 known/dir 按归一化路径去重保序（known 保留 tag 项）",
  s6Merged.length === 3 &&
    s6Merged.map((x) => x.value).join(",") === "/w/a/,/w/b,/w/c" &&
    s6Merged[0].kind === "known" &&
    s6Merged[2].kind === "dir",
  JSON.stringify(s6Merged),
);

if (!fs.existsSync(FIREFOX)) {
  console.log(`SKIP web-cwd-picker 浏览器部分 — 找不到 ${FIREFOX}（装 firefox 或设 PI_FIREFOX_BIN）；静态断言见上`);
  process.exit(failures ? 1 : 77);
}

// ---------------------------------------------------------------- 夹具
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-cwdp-"));
const WS_A = path.join(tmp, "ws-a");
const SUB = path.join(WS_A, "project-one");
const WS_B = path.join(tmp, "ws-b");
for (const dir of [SUB, WS_B]) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(WS_A, "notes.txt"), "x");
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-cwdp-profile-"));
fs.writeFileSync(
  path.join(profile, "user.js"),
  [
    'user_pref("intl.accept_languages", "zh-CN");',
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("toolkit.telemetry.enabled", false);',
    'user_pref("network.proxy.type", 0);',
  ].join("\n") + "\n",
);

// 临时会话库里放一个已有工作区 WS_B（验证「已有工作区」候选与文件系统候选同列）
const SESSIONS = path.join(tmp, "sessions");
process.env.PI_HUB_CONFIG_DIR = tmp;
process.env.PI_HUB_WEB_ROOT = WEB;
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
fs.mkdirSync(SESSIONS, { recursive: true });
const PROJ_DIR = path.join(SESSIONS, "--tmp--ws-b--");
fs.mkdirSync(PROJ_DIR, { recursive: true });
fs.writeFileSync(
  path.join(PROJ_DIR, "2026-12-18T00-00-00-000Z_00000000-0000-4000-8000-000000000001.jsonl"),
  [
    JSON.stringify({ type: "session", version: 3, id: "00000000-0000-4000-8000-000000000001", timestamp: "2026-12-18T00:00:00.000Z", cwd: WS_B }),
    JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "2026-12-18T00:00:00.000Z", message: { role: "user", content: [{ type: "text", text: "hello" }] } }),
  ].join("\n") + "\n",
);

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
    s.on("error", reject);
  });

const { createHubServer } = await import("../src/server.mjs");
const hub = createHubServer({});
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;

const port = await freePort();
const ff = spawn(FIREFOX, ["-headless", "-no-remote", "-profile", profile, "--remote-debugging-port", String(port)], {
  stdio: ["ignore", "pipe", "pipe"],
});
let wsUrl = null;
const sniff = (data) => {
  const m = data.toString().match(/ws:\/\/\S+/);
  if (m && !wsUrl) wsUrl = m[0];
};
ff.stdout.on("data", sniff);
ff.stderr.on("data", sniff);

const cleanup = () => {
  try {
    if (ff.exitCode === null) ff.kill("SIGKILL");
  } catch {
    /* ignore */
  }
  for (const dir of [tmp, profile]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
};

let ws = null;
try {
  const started = Date.now();
  while (!wsUrl && Date.now() - started < 15000) {
    await new Promise((r) => setTimeout(r, 120));
    if (ff.exitCode !== null) throw new Error(`firefox 提前退出（code ${ff.exitCode}）`);
  }
  if (!wsUrl) throw new Error("firefox 没有暴露 BiDi 端点");
  ws = new WebSocket(`${wsUrl}/session`);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error("BiDi WebSocket 连接失败")), { once: true });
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
    else p.reject(new Error(`${p.method} 失败：${JSON.stringify(msg.error ?? msg).slice(0, 300)}`));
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
      addEventListener("error", (e) => window.__errs.push("ERR " + e.message));
      addEventListener("unhandledrejection", (e) => window.__errs.push("REJ " + String(e.reason)));
    }`,
  });
  const tree = await send("browsingContext.getTree", {});
  const context = tree.contexts[0].context;
  const evaluate = async (expression) => {
    const res = await send("script.evaluate", { expression, target: { context }, awaitPromise: true, resultOwnership: "none" });
    if (res?.type === "exception") throw new Error(`页面异常：${JSON.stringify(res.exceptionDetails).slice(0, 400)}`);
    const value = res?.result?.value;
    return value === undefined ? null : value;
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  await send("browsingContext.navigate", { context, url: `${base}/`, wait: "complete" });
  await sleep(1200);
  const loginStatus = await evaluate(
    `fetch("/v1/web/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: ${JSON.stringify(hub.token)} }) }).then((r) => r.status)`,
  );
  if (loginStatus !== 200) throw new Error(`web login 失败：${loginStatus}`);
  await send("browsingContext.navigate", { context, url: `${base}/`, wait: "complete" });
  await sleep(2600);
  await evaluate(`document.getElementById("btn-new-session-toggle").click()`);
  await sleep(150);

  // B0：布局 —— 「选择文件夹」按钮与「工作区 cwd」标签同横栏右对齐，输入框独占整行
  const b0 = JSON.parse(
    await evaluate(`(() => {
      const row = document.querySelector("#new-session .cwd-label-row");
      const label = row.querySelector("label");
      const btn = document.getElementById("btn-cwd-browse");
      const input = document.getElementById("new-cwd");
      const r = (el) => el.getBoundingClientRect();
      const rr = r(row), lr = r(label), br = r(btn), ir = r(input);
      return JSON.stringify({
        sameRow: Math.abs((lr.top + lr.bottom) / 2 - (br.top + br.bottom) / 2) <= 4,
        btnRight: Math.abs(rr.right - br.right) <= 1.5,
        btnAfterLabel: br.left >= lr.right - 1,
        inputBelow: ir.top >= rr.bottom - 1,
        inputFull: Math.abs(ir.left - rr.left) <= 1.5 && Math.abs(ir.right - rr.right) <= 1.5,
      });
    })()`),
  );
  line("B0 选择文件夹按钮与 cwd 标签同栏右对齐、输入框整行", b0.sameRow && b0.btnRight && b0.btnAfterLabel && b0.inputBelow && b0.inputFull, JSON.stringify(b0));

  // B1：输入 `<tmp>/w` → 候选应含 ws-a / ws-b（文件系统一级目录 + 已知工作区），且不含 file notes.txt
  const b1 = JSON.parse(
    await evaluate(`(async () => {
      const i = document.getElementById("new-cwd");
      i.value = ${JSON.stringify(tmp + "/w")};
      i.dispatchEvent(new Event("input", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 600));
      const box = document.getElementById("cwd-suggestions");
      return JSON.stringify({ hidden: box.hidden, items: [...box.querySelectorAll(".cwd-suggestion")].map((b) => ({ text: b.querySelector(".cwd-suggestion-path").textContent, tag: b.querySelector(".cwd-suggestion-tag")?.textContent || null })) });
    })()`),
  );
  const b1Texts = b1.items.map((x) => x.text);
  line("B1 文件系统前缀联想：`<tmp>/w` 出 ws-a / ws-b（相对当前目录展示，不带根前缀）", !b1.hidden && b1Texts.includes("ws-a") && b1Texts.includes("ws-b") && !b1Texts.some((x) => String(x).startsWith(tmp)), JSON.stringify(b1Texts));
  line("B1 不列普通文件（notes.txt 不在候选）", !b1Texts.some((x) => String(x).includes("notes.txt")), JSON.stringify(b1Texts));
  const b1Known = b1.items.filter((x) => x.text === "ws-b");
  line(
    "B2 已有工作区（会话 cwd=WS_B）与目录候选去重归并，只留一条带 cwdPicker.knownTag",
    b1Known.length === 1 && b1Known[0].tag === "已有工作区",
    JSON.stringify(b1Known),
  );

  // B3：点击候选 ws-a → 写回完整路径、候选收起
  const b3 = JSON.parse(
    await evaluate(`(async () => {
      const btn = [...document.querySelectorAll(".cwd-suggestion")].find((b) => b.querySelector(".cwd-suggestion-path").textContent === "ws-a");
      btn.click();
      await new Promise((r) => setTimeout(r, 120));
      return JSON.stringify({ value: document.getElementById("new-cwd").value, hidden: document.getElementById("cwd-suggestions").hidden });
    })()`),
  );
  line("B3 点候选补全完整路径并收起候选", b3.value === WS_A && b3.hidden === true, JSON.stringify(b3));
  // B3b：补全/选中完整目录后不因聚焦再弹同值自身候选（web-group-ux-r1）
  await sleep(450);
  const b3b = JSON.parse(
    await evaluate(`JSON.stringify({
      hidden: document.getElementById("cwd-suggestions").hidden,
      items: [...document.querySelectorAll("#cwd-suggestions .cwd-suggestion")].map((b) => b.querySelector(".cwd-suggestion-path").textContent),
    })`),
  );
  line("B3b 选中完整目录后不弹同值候选气泡", b3b.hidden === true && b3b.items.length === 0, JSON.stringify(b3b));
  // 手输完整目录（等于已有工作区 WS_B）也不应把自身作为候选
  const b3c = JSON.parse(
    await evaluate(`(async () => {
      const i = document.getElementById("new-cwd");
      i.value = ${JSON.stringify(WS_B)};
      i.dispatchEvent(new Event("input", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 450));
      const box = document.getElementById("cwd-suggestions");
      return JSON.stringify({
        hidden: box.hidden,
        items: [...box.querySelectorAll(".cwd-suggestion")].map((b) => b.querySelector(".cwd-suggestion-path").textContent),
      });
    })()`),
  );
  line("B3c 输入完整目录路径时自身不出现在候选里", !b3c.items.includes(WS_B) && !b3c.items.some((x) => x === "ws-b"), JSON.stringify(b3c));
  // 复位输入，B4 选择器仍从 WS_A 起步
  await evaluate(`document.getElementById("new-cwd").value = ${JSON.stringify(WS_A)}; true`);

  // B4：选择器 —— 从输入框当前路径（WS_A 存在）起步，列 project-one（不列 notes.txt），点进去/上一级/选择
  await evaluate(`document.getElementById("btn-cwd-browse").click()`);
  await sleep(600);
  const b4a = JSON.parse(
    await evaluate(`JSON.stringify({
      hidden: document.getElementById("cwd-picker-modal").hidden,
      path: document.getElementById("cwd-picker-path").textContent,
      items: [...document.querySelectorAll(".cwd-picker-item .cwd-picker-name")].map((n) => n.textContent),
    })`),
  );
  line("B4 选择器打开在当前目录并只列子目录", b4a.hidden === false && b4a.path === WS_A && b4a.items.includes("project-one") && !b4a.items.includes("notes.txt"), JSON.stringify(b4a));
  await evaluate(`document.querySelector(".cwd-picker-item").click()`);
  await sleep(500);
  const b4b = JSON.parse(await evaluate(`JSON.stringify({ path: document.getElementById("cwd-picker-path").textContent })`));
  line("B4 点子目录进入下一级", b4b.path === SUB, JSON.stringify(b4b));
  await evaluate(`document.getElementById("cwd-picker-up").click()`);
  await sleep(500);
  const b4c = JSON.parse(await evaluate(`JSON.stringify({ path: document.getElementById("cwd-picker-path").textContent })`));
  line("B4 上一级回到父目录", b4c.path === WS_A, JSON.stringify(b4c));
  await evaluate(`document.getElementById("cwd-picker-select").click()`);
  await sleep(120);
  const b4d = JSON.parse(
    await evaluate(`JSON.stringify({ hidden: document.getElementById("cwd-picker-modal").hidden, value: document.getElementById("new-cwd").value })`),
  );
  line("B4 选择此文件夹写回输入框并关闭模态", b4d.hidden === true && b4d.value === WS_A, JSON.stringify(b4d));
  // B4d2：选择文件夹后等 focus 触发的联想跑完，不再冒出一行同目录名气泡
  await sleep(450);
  const b4d2 = JSON.parse(
    await evaluate(`JSON.stringify({
      hidden: document.getElementById("cwd-suggestions").hidden,
      items: [...document.querySelectorAll("#cwd-suggestions .cwd-suggestion")].map((b) => b.querySelector(".cwd-suggestion-path").textContent),
    })`),
  );
  line("B4d 选文件夹后不冒出一行同目录名气泡", b4d2.hidden === true && b4d2.items.length === 0, JSON.stringify(b4d2));
  await evaluate(`document.getElementById("btn-cwd-browse").click()`);
  await sleep(400);
  await evaluate(`document.getElementById("cwd-picker-home").click()`);
  await sleep(500);
  const b4e = JSON.parse(await evaluate(`JSON.stringify({ path: document.getElementById("cwd-picker-path").textContent })`));
  line("B4 主目录按钮跳到服务端 home", b4e.path === os.homedir() || b4e.path === process.env.HOME, JSON.stringify(b4e));
  await evaluate(`document.getElementById("cwd-picker-cancel").click()`);
  await sleep(100);

  // B4f：共享选择器复用（multiplatform-adapt-r1）：开机名单面板「从文件夹添加项目」也用同一个 #cwd-picker-modal，
  // 弹层要压在 #boot-list 之上（elementFromPoint 命中 picker 自己的按钮），选完目录后新增项目并收起。
  await evaluate(`document.getElementById("btn-boot-list").click()`);
  await sleep(700);
  const b4fOpen = JSON.parse(
    await evaluate(`(() => {
      const list = document.getElementById("boot-list");
      const add = document.querySelector('#boot-list-actions [data-boot-act="add-from-folder"]');
      return JSON.stringify({ bootOpen: list.hidden === false, hasAdd: Boolean(add) });
    })()`),
  );
  await evaluate(`document.querySelector('#boot-list-actions [data-boot-act="add-from-folder"]').click()`);
  await sleep(900);
  const b4fPicker = JSON.parse(
    await evaluate(`(() => {
      const modal = document.getElementById("cwd-picker-modal");
      const sel = document.getElementById("cwd-picker-select");
      const r = sel.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return JSON.stringify({
        hidden: modal.hidden,
        path: document.getElementById("cwd-picker-path").textContent,
        onTop: Boolean(hit && modal.contains(hit)),
      });
    })()`),
  );
  line(
    "B4f 开机名单「从文件夹添加项目」复用共享 #cwd-picker-modal，且弹层压在 #boot-list 之上",
    b4fOpen.bootOpen && b4fOpen.hasAdd && b4fPicker.hidden === false && b4fPicker.path.length > 0 && b4fPicker.onTop,
    JSON.stringify({ ...b4fOpen, ...b4fPicker }),
  );
  await evaluate(`document.getElementById("cwd-picker-select").click()`);
  await sleep(200);
  const b4fPicked = JSON.parse(
    await evaluate(`JSON.stringify({
      pickerHidden: document.getElementById("cwd-picker-modal").hidden,
      projects: [...document.querySelectorAll("#boot-list-units .boot-project-name")].map((el) => el.textContent),
      checked: [...document.querySelectorAll("#boot-list-units .boot-project-check")].map((el) => el.checked),
    })`),
  );
  line(
    "B4f 选完目录：共享选择器收起，开机名单项目区出现新项目并自动勾选（无别名输入框）",
    b4fPicked.pickerHidden === true &&
      b4fPicked.projects.length === 1 &&
      b4fPicked.projects[0] === b4fPicker.path.split("/").filter(Boolean).pop() &&
      b4fPicked.checked[0] === true &&
      (await evaluate(`document.querySelectorAll("#boot-list-units input").length`)) === 1,
    JSON.stringify(b4fPicked),
  );
  await evaluate(`document.getElementById("btn-boot-list-close").click()`);
  await sleep(100);

  // C：焦点/点击移出「新建会话」自动折叠（表单内/选择器内不算移开）
  const c1 = JSON.parse(
    await evaluate(`(() => {
      const form = document.getElementById("new-session");
      const input = document.getElementById("new-cwd");
      input.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      return JSON.stringify({ hidden: form.hidden });
    })()`),
  );
  line("C1 点击表单内部（输入框）不折叠", c1.hidden === false, JSON.stringify(c1));
  const cModal = JSON.parse(
    await evaluate(`(() => {
      const form = document.getElementById("new-session");
      const picker = document.getElementById("cwd-picker-modal");
      picker.hidden = false;
      picker.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      const kept = form.hidden === false;
      picker.hidden = true;
      return JSON.stringify({ kept });
    })()`),
  );
  line("C1b 选择文件夹模态内操作不折叠新建会话", cModal.kept === true, JSON.stringify(cModal));
  const c2 = JSON.parse(
    await evaluate(`(async () => {
      const search = document.getElementById("session-search");
      search.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      search.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 60));
      return JSON.stringify({
        hidden: document.getElementById("new-session").hidden,
        expanded: document.getElementById("btn-new-session-toggle").getAttribute("aria-expanded"),
      });
    })()`),
  );
  line("C2 点击其他内容（搜索框）自动折叠新建会话（D1=A：无 aria-expanded 下拉语义）", c2.hidden === true && c2.expanded === null, JSON.stringify(c2));
  const c3 = JSON.parse(
    await evaluate(`(async () => {
      const toggle = document.getElementById("btn-new-session-toggle");
      toggle.click();
      await new Promise((r) => setTimeout(r, 80));
      const input = document.getElementById("new-cwd");
      const search = document.getElementById("session-search");
      // 无头浏览器不派发程序化 focus 的 focusout，直接投递同形事件验证折叠路径。
      input.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: search }));
      await new Promise((r) => setTimeout(r, 40));
      return JSON.stringify({
        hidden: document.getElementById("new-session").hidden,
        expanded: toggle.getAttribute("aria-expanded"),
      });
    })()`),
  );
  line("C3 焦点移出到其他控件（focusout）自动折叠（无 aria-expanded 下拉语义）", c3.hidden === true && c3.expanded === null, JSON.stringify(c3));
  const c4 = JSON.parse(
    await evaluate(`(async () => {
      const toggle = document.getElementById("btn-new-session-toggle");
      const form = document.getElementById("new-session");
      const input = document.getElementById("new-cwd");
      const actions = await import("/actions.js");
      const { state } = await import("/state.js");
      actions.setNewSessionOpen(true);
      await new Promise((r) => setTimeout(r, 60));
      input.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: document.getElementById("btn-cwd-browse") }));
      await new Promise((r) => setTimeout(r, 40));
      const kept = form.hidden === false;
      // D1=A：有草稿 cwd（n:<cwd>）时点主按钮直接进入该工作区草稿，不再做展开/收起切换
      toggle.click();
      for (let i = 0; i < 80 && form.hidden !== true; i += 1) await new Promise((r) => setTimeout(r, 25));
      return JSON.stringify({
        kept,
        closed: form.hidden === true,
        draftKey: state.draftKey,
        expanded: toggle.getAttribute("aria-expanded"),
        hasCaret: Boolean(toggle.querySelector(".caret")),
      });
    })()`),
  );
  line("C4 焦点在新建会话内部移动不折叠；有草稿 cwd 时点主按钮直接进入该工作区草稿（D1=A：无下拉/无 aria-expanded）", c4.kept === true && c4.closed === true && c4.draftKey === "n:" + WS_A && c4.expanded === null && c4.hasCaret === false, JSON.stringify(c4));

  const errs = JSON.parse(await evaluate(`JSON.stringify(window.__errs || [])`));
  line("B5 页面无脚本错误", errs.length === 0, JSON.stringify(errs));
} catch (err) {
  line("浏览器探针执行", false, err?.message ?? String(err));
} finally {
  try {
    ws?.close();
  } catch {
    /* ignore */
  }
  cleanup();
  try {
    await hub.close?.();
  } catch {
    /* ignore */
  }
  console.log(failures ? `\nWEB-CWD-PICKER: FAIL (${failures})` : "\nWEB-CWD-PICKER: OK");
  process.exit(failures ? 1 : 0);
}
