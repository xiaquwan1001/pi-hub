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
 *   5. 删会话（dropDraftAttachments）只清那一条（附件 + 文字），别的会话原样、也不复活；
 *   6. 新会话窗口的「搬家」（`n:` → `n:<cwd>`）文字与附件都跟着走，旧键不留副本；
 *   7. **真·切会话入口**（`sessions.js#openSession`，页内 fetch 桩答掉三个假会话的只读请求）：
 *      两个会话的文字草稿互不覆盖、切回来文字还在、没草稿的会话保持空（新建不继承上一会话）、
 *      清一条只清一条、空 cwd 的新窗口键 `n:` 不受影响；
 *   8. **存储不可用**（`dom.storage.enabled=false`，`localStorage` 是 null）那一页：文字必须和附件一样
 *      靠内存表活下来 —— 这正是用户报障的形状（附件留、文字丢）；
 *   9. 加载命令表时换会话或新草稿：不发到新目标，两份草稿都保留，切回可重发；
 *  10. 薄壳模式下打开子代理、同级切换、引导单发再返回，不改父会话草稿；
 *  11. 两页都无脚本错误（window.__errs 为空）。
 *
 * `--selftest`（阴性控制，规则 30）：每种坏实现单独跑一个场景，都必须判红（见 SABOTAGE）。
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
 * 页内 fetch 桩：把 `/v1/sessions/s:A|s:B|s:C` 的**只读**请求就地答掉。
 *
 * 为什么需要：本组判据要断言「用户点抽屉切会话」那一手（`sessions.js#openSession`），而不是只调
 * `switchDraft`。真会话文件要现造（还会 spawn pi、占会话锁），在门里是不可接受的副作用；桩掉三个
 * 假会话的 detail/history/state/stats/marks 之后，`openSession` 的其余部分（换草稿、换标题、清视图）
 * 全是本地逻辑，断言的仍是同一条代码路径。
 * 只拦假会话、新建会话相关请求和指定的命令表请求，其它请求一律透传真服务端。
 */
const FETCH_STUB = `
  const realFetch = window.fetch.bind(window);
  let __stubNewSeq = 0;
  let delayedCommands = null;
  let delayedModel = null;
  const sessionPosts = [];
  window.fetch = (input, init) => {
    const url = typeof input === "string" ? input : String(input && input.url);
    const method = (init && init.method) || "GET";
    if (url === "/v1/commands") return delayedCommands?.promise ?? Promise.resolve(new Response(JSON.stringify({ commands: [{ name: "fixture", source: "extension" }] })));
    if (method === "POST" && url.startsWith("/v1/sessions")) sessionPosts.push(decodeURIComponent(url));
    if (method === "POST" && url.endsWith("/model") && delayedModel) {
      delayedModel.started?.();
      return delayedModel.promise;
    }
    const json = (body, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
    if (url.includes("/v1/workspace?") && (url.includes("tmp%2Fproj") || url.includes("/tmp/proj"))) {
      return json({ exists: true, isDir: true, path: "/tmp/proj" });
    }
    if (/\\/v1\\/sessions$/.test(url) && method === "POST") {
      const id = "s:NEW" + (++__stubNewSeq);
      window.__newSessionPosts = (window.__newSessionPosts || 0) + 1;
      window.__newSessionBodies = (window.__newSessionBodies || []).concat([JSON.parse((init && init.body) || "{}")]);
      return json({ session: { id, cwd: "/tmp/proj" } }, 201);
    }
    if (/\\/v1\\/sessions\\/s(?:%3A|:)NEW\\d*\\/prompt/.test(url) && method === "POST") {
      window.__promptPosts = (window.__promptPosts || 0) + 1;
      window.__promptBodies = (window.__promptBodies || []).concat([JSON.parse((init && init.body) || "{}")]);
      return json({ claimed: false });
    }
    const hit = /\\/v1\\/sessions\\/s(?:%3A|:)([A-Z]+\\d*)\\b/.exec(url);
    if (!hit) return realFetch(input, init);
    const id = "s:" + hit[1];
    if (url.includes("/history")) return json({ messages: [], total: 0, nextBefore: null });
    if (url.includes("/state")) return json({});
    if (url.includes("/stats")) return json({ stats: null });
    if (url.includes("/marks")) return json({ marks: [], truncated: false });
    return json({ session: { id, cwd: "/tmp/proj" }, live: false, viewer: null });
  };
`;

/**
 * 页面里的判据（在浏览器上下文跑）：用公开入口（`openSession` / `switchDraft` / `saveAttachments` /
 * `dropDraftAttachments`）与真实 DOM。返回 `{ results: [[name, ok], ...] }`。
 */
const PAGE_CHECK = `(async () => {
  const { state, STORE_KEYS } = await import("/state.js");
  const composer = await import("/composer.js");
  const sess = await import("/sessions.js");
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
  check("删 A 的缓冲区：当前视图立刻空", state.images.length === 0 && state.docs.length === 0 && input.value === "");
  composer.switchDraft("s:B");
  check("删 A 不影响 B", state.docs.length === 1 && state.docs[0]?.path === "/tmp/up/b.pdf" && input.value === "乙会话的草稿");
  composer.switchDraft("s:A");
  check(
    "切回 A 不会把删掉的那份捞回来（附件与文字都不复活）",
    state.images.length === 0 && state.docs.length === 0 && input.value === "",
  );

  // 5) 新会话窗口：选好 cwd 后文字 + 附件一起搬家（会话 ↔ 窗口之间从不搬）
  composer.switchDraft("n:");
  type("还没选工作区的字");
  state.docs.push({ name: "n.pdf", path: "/tmp/up/n.pdf" });
  composer.saveAttachments();
  composer.switchDraft("n:/tmp/proj");
  check("n: → n:<cwd>：文字跟着走", input.value === "还没选工作区的字");
  check("n: → n:<cwd>：附件跟着走", state.docs.length === 1 && state.docs[0]?.path === "/tmp/up/n.pdf");
  check(
    "n: → n:<cwd>：旧键不留副本（下次开空窗口不会捞出搬走的那段字）",
    localStorage.getItem("pihub.draft.n:") === null,
  );
  composer.switchDraft("s:B");
  check("窗口 → 会话：不搬（B 还是 B 的）", input.value === "乙会话的草稿" && state.docs[0]?.path === "/tmp/up/b.pdf");
  composer.switchDraft("n:/tmp/proj");
  check("切回新窗口：那份字与文件还在", input.value === "还没选工作区的字" && state.docs.length === 1);

  // 6) 真·切会话入口（openSession）：文字与附件走同一把键
  //    §2 的报障是「切会话文字丢、附件留」，所以必须由 openSession 来切，不能只调 switchDraft。
  ${FETCH_STUB}
  // 从「两把键都干净」的状态开始：上面几节给 s:A / s:B 留了草稿
  composer.dropDraftAttachments("s:B");
  composer.switchDraft("n:");
  await sess.openSession("s:A");
  type("甲：从头切换入口打的字");
  await sess.openSession("s:B");
  check("openSession 切到 B：输入框是 B 自己的（空）", input.value === "");
  type("乙：B 自己的字");
  await sess.openSession("s:A");
  check("openSession 切回 A：文字原样还在", input.value === "甲：从头切换入口打的字");
  await sess.openSession("s:B");
  check("两个会话各自文字草稿互不覆盖（A 的没盖掉 B 的）", input.value === "乙：B 自己的字");
  await sess.openSession("s:C");
  check("没草稿的会话（新建 C）保持空，不继承上一会话的草稿", input.value === "");
  await sess.openSession("s:A");
  check("开过 C 再回 A：A 的字还在", input.value === "甲：从头切换入口打的字");
  // 发送成功后清的正是「写字时那个键」：先清输入框再 saveDraft(key,"")（composer.js#send 同序），
  // 只清那一条，别的会话原样
  input.value = "";
  composer.saveDraft("s:A", "");
  await sess.openSession("s:B");
  check("清掉 A 的草稿不动 B（发消息只清该会话）", input.value === "乙：B 自己的字");
  await sess.openSession("s:A");
  check("A 的草稿确实清干净了（切回来是空的）", input.value === "");
  // 空 cwd 的新会话窗口（n:）与任何会话都互不影响
  composer.switchDraft("n:");
  type("空 cwd 窗口的字");
  await sess.openSession("s:B");
  check("空 cwd 的新窗口草稿键 n: 不搬进会话", input.value === "乙：B 自己的字");
  composer.switchDraft("n:");
  check("切回空 cwd 的新窗口：那段字还在", input.value === "空 cwd 窗口的字");

  // 6b) 工作区「新建会话」（actions.newSessionIn）：本地草稿态（不 POST /v1/sessions），
  //     新会话窗口有自己独立的缓冲区 n:<cwd>，反复点 ＋ 不清空、不新增会话，也不串已有会话的草稿
  const actions = await import("/actions.js");
  composer.switchDraft("n:/tmp/proj");
  type("");
  state.images = [];
  state.docs = [];
  composer.saveAttachments();
  window.__newSessionPosts = 0;
  window.__newSessionBodies = [];
  window.__promptPosts = 0;
  await actions.newSessionIn("/tmp/proj");
  check(
    "工作区新建会话：本地草稿态（sessionId=null / 草稿键 n:<cwd>），0 次 POST /v1/sessions",
    state.draftKey === "n:/tmp/proj" && state.sessionId === null && (window.__newSessionPosts || 0) === 0,
  );
  type("新会话还没发的字");
  state.docs.push({ name: "new.pdf", path: "/tmp/up/new.pdf" });
  composer.saveAttachments();
  await actions.newSessionIn("/tmp/proj");
  check(
    "再点一次工作区新建会话：文字还在（不被清空），仍 0 次 POST /v1/sessions",
    input.value === "新会话还没发的字" && state.sessionId === null && state.draftKey === "n:/tmp/proj" && (window.__newSessionPosts || 0) === 0,
  );
  check("再点一次工作区新建会话：附件还在", state.docs.length === 1 && state.docs[0]?.path === "/tmp/up/new.pdf");
  check(
    "新会话缓冲区独立于已有会话（B 的草稿原样）",
    localStorage.getItem("pihub.draft.s:B") === "乙：B 自己的字",
  );
  // 首次发送才建服务端会话：恰好 1 次 POST /v1/sessions（带草稿 cwd + 无会话时选的模型）+ 1 次 prompt
  const modelSelect = document.getElementById("model-select");
  modelSelect.append(new Option("prov/m1", "prov/m1"));
  const pick = (value) => {
    modelSelect.value = value;
    modelSelect.dispatchEvent(new Event("change"));
  };
  pick("prov/m1");
  pick("");
  check("草稿切回默认：清掉之前的模型选择", state.pendingModel === "");
  pick("prov/m1");
  actions.resetNewDraft("/tmp/other");
  check("工作区 B 不继承 A 的首发模型", state.pendingModel === "" && modelSelect.value === "");
  actions.resetNewDraft("/tmp/proj");
  check("切回原草稿：选择和首发参数一致", state.pendingModel === "prov/m1" && modelSelect.value === state.pendingModel);
  window.__newSessionPosts = 0;
  window.__newSessionBodies = [];
  window.__promptPosts = 0;
  window.__promptBodies = [];
  input.value = "新会话第一条";
  input.dispatchEvent(new Event("input"));
  await composer.send();
  check(
    "草稿里发第一条：恰好 1 次 POST /v1/sessions（带 cwd + pendingModel）",
    (window.__newSessionPosts || 0) === 1 &&
      window.__newSessionBodies?.[0]?.cwd === "/tmp/proj" &&
      window.__newSessionBodies?.[0]?.model === "prov/m1",
  );
  check(
    "草稿里发第一条：1 次 prompt 且会话 id 落地、pendingModel 清空",
    (window.__promptPosts || 0) === 1 &&
      String(window.__promptBodies?.[0]?.text ?? "").startsWith("新会话第一条") &&
      state.sessionId === "s:NEW1" &&
      state.draftKey === "s:NEW1" &&
      state.pendingModel === "",
  );

  // 先建后发（空会话已有 id）：切换模型的 POST 还没完成就发送，不能抢跑到旧模型。
  for (const status of [200, 400]) {
    await sess.openSession("s:A");
    state.commands = [];
    state.commandsAt = Date.now();
    sessionPosts.length = 0;
    delayedModel = Promise.withResolvers();
    pick("prov/m1");
    type("切换后立即发送");
    const sending = composer.send();
    await new Promise((resolve) => setTimeout(resolve, 0));
    check("先建后发：等模型切换确认 " + status, sessionPosts.join() === "/v1/sessions/s:A/model" && input.value === "切换后立即发送");
    delayedModel.resolve(new Response(JSON.stringify(status === 200 ? { model: "m1" } : { error: { message: "unavailable" } }), { status }));
    await sending;
    delayedModel = null;
    if (status === 200) check("切换成功才发一次 prompt", sessionPosts.join() === "/v1/sessions/s:A/model,/v1/sessions/s:A/prompt");
    else check("切换失败：不向旧模型投递，保留原文", sessionPosts.length === 1 && input.value === "切换后立即发送");
  }
  modelSelect.append(new Option("other/m2", "other/m2"));
  delayedModel = Promise.withResolvers();
  sessionPosts.length = 0;
  pick("prov/m1");
  pick("other/m2");
  type("连续切换");
  const queuedSend = composer.send();
  check("快速连选：第二次切换不能与第一次并发", sessionPosts.length === 1);
  const firstModel = delayedModel;
  delayedModel = Promise.withResolvers();
  const secondStarted = Promise.withResolvers();
  delayedModel.started = secondStarted.resolve;
  firstModel.resolve(new Response("{}"));
  await Promise.race([secondStarted.promise, new Promise((resolve) => setTimeout(resolve, 1000))]);
  check("快速连选：最后一次确认前不发消息", sessionPosts.join() === "/v1/sessions/s:A/model,/v1/sessions/s:A/model");
  delayedModel.resolve(new Response("{}"));
  await queuedSend;
  delayedModel = null;
  check("快速连选：最终选项生效后只发送一次", modelSelect.value === "other/m2" && sessionPosts.length === 3 && sessionPosts[2] === "/v1/sessions/s:A/prompt");
  // 6c) dup-session-send-r1：并发 ensureSession 共享同一个 POST /v1/sessions；
  //     并发两次 send()（连点发送/连按 Enter）只发 1 次 POST /v1/sessions + 1 次 prompt。
  await actions.newSessionIn("/tmp/proj");
  window.__newSessionPosts = 0;
  window.__newSessionBodies = [];
  window.__promptPosts = 0;
  check("新草稿不假选上个会话的模型（否则重选同一项不触发 change）", modelSelect.value === "" && state.pendingModel === "");
  const [ensuredA, ensuredB] = await Promise.all([composer.ensureSession(), composer.ensureSession()]);
  check(
    "并发 ensureSession：只 1 次 POST /v1/sessions、两个调用拿到同一 id、带非空 clientRequestId",
    (window.__newSessionPosts || 0) === 1 &&
      ensuredA === ensuredB &&
      typeof ensuredA === "string" &&
      typeof window.__newSessionBodies?.[0]?.clientRequestId === "string" &&
      window.__newSessionBodies[0].clientRequestId.length > 0,
  );
  await actions.newSessionIn("/tmp/proj");
  window.__newSessionPosts = 0;
  window.__newSessionBodies = [];
  window.__promptPosts = 0;
  window.__promptBodies = [];
  input.value = "连按两次回车";
  input.dispatchEvent(new Event("input"));
  await Promise.all([composer.send(), composer.send()]);
  check(
    "并发两次 send()：只 1 次 POST /v1/sessions + 1 次 prompt（第二个被单飞锁忽略）",
    (window.__newSessionPosts || 0) === 1 &&
      (window.__promptPosts || 0) === 1 &&
      String(window.__promptBodies?.[0]?.text ?? "").startsWith("连按两次回车") &&
      typeof state.sessionId === "string" &&
      state.sessionId.startsWith("s:NEW"),
  );
  check(
    "并发 send() 后输入框已清空、草稿键落到新会话",
    input.value === "" && state.draftKey === state.sessionId,
  );

  // 6d) 冷加载命令表期间切换目标：既不能把消息/命令发到 B，也不能在另一工作区建会话。
  for (const [text, route] of [["A 的消息", "prompt"], ["/fixture hello", "command"], ["未建会话的消息", null]]) {
    if (route) await sess.openSession("s:A");
    else actions.resetNewDraft("/tmp/a");
    const oldKey = state.draftKey;
    type(text);
    state.commands = null;
    localStorage.removeItem(STORE_KEYS.commands);
    sessionPosts.length = 0;
    delayedCommands = Promise.withResolvers();
    const sending = composer.send();
    if (route) await sess.openSession("s:B");
    else actions.resetNewDraft("/tmp/b");
    type("B 的新草稿");
    delayedCommands.resolve(new Response(JSON.stringify({ commands: [{ name: "fixture", source: "extension", supported: true }] })));
    await sending;
    delayedCommands = null;
    check("加载命令表时切换：取消发送并保留两份草稿 - " + text,
      sessionPosts.length === 0 && state.sessionId === (route ? "s:B" : null) &&
      state.draftKey === (route ? "s:B" : "n:/tmp/b") && input.value === "B 的新草稿" && state.draftsByKey.get(oldKey) === text);
    if (route) {
      await sess.openSession("s:A");
      sessionPosts.length = 0;
      await composer.send();
      check("切回 A 可以重发 - " + route, sessionPosts.length === 1 && sessionPosts[0] === "/v1/sessions/s:A/" + route);
    }
  }

  await sess.openSession("s:A");
  await composer.loadCommands();
  await sess.openSession("s:B");
  check("切换会话清空命令缓存", state.commands === null && !localStorage.getItem(STORE_KEYS.commands));
  await composer.loadCommands();
  const { handleEvent } = await import("/app.js");
  handleEvent({ type: "session_added", session: { id: "s:C", cwd: "/tmp/proj" } });
  check("新增会话事件清空命令缓存", state.commands === null && !localStorage.getItem(STORE_KEYS.commands));
  if (!document.getElementById("first-run").hidden) document.getElementById("first-run-close").click();
  input.focus();
  type("/fi");
  for (let i = 0; i < 50 && !state.slash.open; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  check("失效后输入斜杠重新取表并展示候选",
    state.slash.open && state.slash.items[0]?.name === "fixture");

  // 6e) 确认输入法候选不等于发送、选命令或撤回队列。部分浏览器此时只留下 229。
  await sess.openSession("s:C");
  const press = (key, options = {}) => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
    input.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  state.commands = ["fixture", "find"].map((name) => ({ name, source: "extension", supported: true }));
  state.commandsAt = Date.now();
  for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
    const label = ime.isComposing ? "isComposing" : "229";
    sessionPosts.length = 0;
    type("候选词");
    const enter = press("Enter", ime);
    const up = press("ArrowUp", { ...ime, altKey: true });
    await tick();
    check("输入法 " + label + "：不拦截回车或 Alt+↑，不发送、不撤回", !enter && !up && !sessionPosts.length && input.value === "候选词");
    type("/fi");
    const handled = ["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].map((key) => press(key, ime));
    check("输入法 " + label + "：不抢命令补全按键", !handled.some(Boolean) && state.slash.open && state.slash.active === 0 && input.value === "/fi");
  }
  await tick();
  type("/fi");
  check("非组合态：Escape 正常关闭补全", state.slash.open && press("Escape") && !state.slash.open);
  type("已选定");
  sessionPosts.length = 0;
  const newline = press("Enter", { shiftKey: true });
  await tick();
  check("非组合态：Shift+Enter 仍可换行", !newline && !sessionPosts.length && input.value === "已选定");
  const sent = press("Enter");
  await tick();
  check("非组合态：Enter 只发送一次", sent && sessionPosts.join() === "/v1/sessions/s:C/prompt" && input.value === "");

  // 子代理详情是父会话之外的只读视图。模拟薄壳就绪和两行服务端数据，保留真实 DOM 与事件接线。
  await sess.openSession("s:A");
  type("parent draft");
  const parentKey = state.draftKey;
  const byId = (id) => document.getElementById(id);
  const until = async (ready) => {
    for (let n = 0; n < 100 && !ready(); n++) await new Promise((resolve) => setTimeout(resolve, 10));
  };
  const agents = ["a", "b"].map((id) => ({
    runId: "run-" + id, label: id, childSessionId: "child-" + id, state: "running", alive: true,
    actions: ["steer"], actionsReason: "ok",
  }));
  const writes = [];
  const previousFetch = window.fetch;
  const json = (data, status = 200) => Promise.resolve(Response.json(data, { status }));
  window.fetch = (url, opts = {}) => {
    if (opts.method === "POST") {
      writes.push([url, JSON.parse(opts.body)]);
      return json({ accepted: true }, 202);
    }
    if (url.startsWith("/v1/subagents?")) return json({ agents, total: 2, active: 2 });
    if (url.startsWith("/v1/sessions/child-")) {
      const id = url.split("/")[3];
      return json({ messages: [{ entryId: id, role: "user", text: "history " + id }] });
    }
    return previousFetch(url, opts);
  };
  document.documentElement.classList.add("pihub-shell");
  window.PiHubShell = {};
  window.dispatchEvent(new Event("pihub:shell-ready"));
  document.querySelector(".composer-plus").click();
  check("薄壳：＋ 面板子代理入口可见", byId("panel-subagent-label").getClientRects().length > 0);
  byId("panel-subagent-label").click();
  await until(() => document.querySelector("#agent-panel-list .clickable"));
  check("薄壳：子代理面板列出两行", !byId("agent-panel").hidden && document.querySelectorAll("#agent-panel-list .clickable").length === 2);
  document.querySelector("#agent-panel-list .clickable")?.click();
  const detail = byId("subagent-view");
  const history = byId("subagent-view-body");
  await until(() => history.textContent.includes("history child-a"));
  check("薄壳：首行夹具历史与只读详情", !detail.hidden && history.textContent.includes("history child-a") && !history.querySelector("textarea"));
  detail.querySelector('[data-run-id="run-b"]')?.click();
  await until(() => history.textContent.includes("history child-b"));
  check("薄壳：同级切换只换正文", history.textContent.includes("history child-b") && !history.textContent.includes("history child-a"));
  const steer = byId("subagent-steer-input");
  steer.value = "next";
  steer.dispatchEvent(new Event("input"));
  byId("subagent-steer").click();
  byId("subagent-steer").click();
  await until(() => !steer.value);
  check("薄壳：引导连点只写一次且目标为所选子代理的父会话", writes.length === 1 &&
    writes[0][0] === "/v1/subagents/run-b/steer" && writes[0][1].session === "s:A" && writes[0][1].text === "next" && !steer.value);
  check("薄壳：返回关闭详情，父会话与草稿保持原样", !detail.hidden && window.PiHubShell.onBack?.() === "handled" && detail.hidden &&
    state.sessionId === "s:A" && state.draftKey === parentKey && input.value === "parent draft");
  window.fetch = previousFetch;
  document.documentElement.classList.remove("pihub-shell");
  delete window.PiHubShell;

  // 7) 收尾：把视图停在干净状态，别给后面的判据留垃圾
  composer.switchDraft("n:");
  type("");
  state.images = [];
  state.docs = [];
  composer.saveAttachments();
  return JSON.stringify({ results, errors: window.__errs || [] });
})()`;

/**
 * 存储不可用那一页的判据（`dom.storage.enabled=false`：`localStorage` 直接是 null）。
 *
 * 这正是用户报障的形状：附件（`state.attachmentsByKey`，内存）切走再切回还在，文字却没了 ——
 * 因为旧实现里文字**只**落 localStorage，`store()` 在存储不可用时静默失败（state.js 的 catch），
 * `loadDraft()` 因此永远读到 ""。判据：文字必须和附件一样按会话键恢复。
 */
const PAGE_CHECK_NO_STORAGE = `(async () => {
  const { state } = await import("/state.js");
  const composer = await import("/composer.js");
  const sess = await import("/sessions.js");
  const results = [];
  const check = (name, ok) => results.push([name, !!ok]);
  const input = document.getElementById("prompt");
  const type = (value) => {
    input.value = value;
    input.dispatchEvent(new Event("input"));
  };
  let blocked = false;
  try {
    localStorage.setItem("pihub.probe", "1");
  } catch {
    blocked = true;
  }
  check("存储不可用（localStorage 抛异常）—— 本组断言的前提", blocked);
  ${FETCH_STUB}
  await sess.openSession("s:A");
  type("甲：存储坏掉时打的字");
  state.images = [{ type: "image", mimeType: "image/jpeg", data: "AAAA" }];
  state.docs = [];
  composer.saveAttachments();
  await sess.openSession("s:B");
  check("存储不可用：切到 B 输入框是 B 自己的（空）", input.value === "");
  type("乙：存储坏掉时 B 的字");
  await sess.openSession("s:A");
  check(
    "存储不可用：切回 A 文字还在（内存表兜底，与附件同口径）",
    input.value === "甲：存储坏掉时打的字" && state.images.length === 1,
  );
  await sess.openSession("s:B");
  check("存储不可用：两个会话的文字互不覆盖", input.value === "乙：存储坏掉时 B 的字");
  return JSON.stringify({ results, errors: window.__errs || [] });
})()`;

/**
 * 起一个无头 Firefox、打开 `url`、跑 `expression`（页内判据），返回页面 JSON。
 * @param {string} url
 * @param {{expression?: string, prefs?: string[], label?: string}} [options]
 *   `prefs` 追加到 profile 的 user.js（`dom.storage.enabled=false` 用来复现「存储不可用」那一档）。
 */
async function openPage(url, { expression = PAGE_CHECK, prefs = [], label = "" } = {}) {
  const profile = tempDir("pi-hub-drafts-profile-");
  fs.writeFileSync(
    path.join(profile, "user.js"),
    [
      'user_pref("browser.shell.checkDefaultBrowser", false);',
      'user_pref("toolkit.telemetry.enabled", false);',
      'user_pref("network.proxy.type", 0);',
      'user_pref("browser.startup.page", 0);',
      ...prefs,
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
      expression,
      target: { context },
      awaitPromise: true,
      resultOwnership: "none",
    });
    ws.close();
    if (res?.type === "exception") throw new Error(`${label}页面求值异常：${res.exceptionDetails?.text ?? "?"}`);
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

// ------------------------------------------------------------- 起真 server / 场景
process.env.PI_HUB_CONFIG_DIR = tempDir("pi-hub-drafts-cfg-");
process.env.PI_HUB_NO_AUTH = "1";
process.env.PI_HUB_WEB = "on";
delete process.env.PI_HUB_TLS_CERT;
delete process.env.PI_HUB_TLS_KEY;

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

/**
 * 阴性控制（规则 30）：每一条都必须是「把实现改回旧形状」的最小替换，且逐条生效（找不到就 FAIL，
 * 不许静默跳过 —— 那样 selftest 会变成恒绿）。
 *   text        = 文字草稿不按会话键存（存进同一把 "draft" 键）⇒ 切会话文字必丢；
 *   attachments = 切键时不还原附件、直接清空视图（ui-r19 之前的形状）⇒ 附件必串/必丢。
 */
const SABOTAGE = {
  text: {
    label: "文字草稿改回不按会话键存（都塞进同一把 key）",
    edits: [
      ['  state.draftsByKey = withDraftText(state.draftsByKey, key, text);',
       '  state.draftsByKey = withDraftText(state.draftsByKey, "draft", text);'],
      ['  if (text) store(draftStorageKey(key), text);',
       '  if (text) store(draftStorageKey("draft"), text);'],
    ],
  },
  attachments: {
    label: "切键不还原附件（直接清空视图，ui-r19 之前的行为）",
    edits: [['    restoreAttachments(nextKey);', '    state.images = [];\n    state.docs = [];']],
  },
  newSession: {
    file: "actions.js",
    label: "工作区新建会话回到旧形状（点 ＋ 就 POST /v1/sessions，立即多出空会话）",
    edits: [
      ['    const path = await prepareNewSession(target);\n    resetNewDraft(path);',
       '    const path = await prepareNewSession(target);\n    await api(endpointPath("sessions-create"), { method: "POST", body: { cwd: path } });\n    resetNewDraft(path);'],
    ],
  },
  ensureSessionReuse: {
    label: "ensureSession 去掉进行中 Promise 复用（并发各发一次 POST /v1/sessions）",
    edits: [['  if (ensureSessionInFlight) return ensureSessionInFlight;\n', '']],
  },
  sendSource: {
    label: "发送只检查会话 id（不同工作区的新草稿都没有 id）",
    edits: [[' || state.draftKey !== sentDraftKey', '']],
  },
  ime: {
    label: "只看 isComposing，漏掉 keyCode 229",
    edits: [[' || event.keyCode === 229', '']],
  },
  sendLock: {
    label: "send() 去掉单飞锁（并发两次 send 各发一次 prompt）",
    edits: [['  if (sendInFlight) return;\n', '']],
  },
};

/** 拷一份 web 源码并按 sabotage 改名/改写；返回临时 web 根目录。 */
function doctoredWebRoot(sabotage) {
  const root = tempDir("pi-hub-drafts-doctored-");
  fs.cpSync(fs.realpathSync(path.join(REPO, "packages", "web")), root, { recursive: true });
  const file = sabotage.file || "composer.js";
  const targetPath = path.join(root, file);
  let src = fs.readFileSync(targetPath, "utf8");
  for (const [from, to] of sabotage.edits) {
    const bad = src.replace(from, to);
    if (bad === src) {
      console.log(`FAIL selftest 注入失败（${sabotage.label}）：${file} 里找不到\n       ${from}`);
      process.exit(1);
    }
    src = bad;
  }
  fs.writeFileSync(targetPath, src);
  return root;
}

/**
 * 跑一个场景：定 web 根目录 → 起本地 hub（随机端口，临时配置目录）→ 两页判据：
 *   ①正常 profile（切会话 / 附件 / 搬家 / 删会话 / openSession）；
 *   ②`dom.storage.enabled=false`（存储不可用那一档：文字必须靠内存表活下来）。
 * @param {{sabotage?: object|null}} options
 */
async function runScenario({ sabotage = null } = {}) {
  process.env.PI_HUB_WEB_ROOT = sabotage ? doctoredWebRoot(sabotage) : path.resolve(REPO, "packages", "web");
  const { createHubServer } = await import("../src/server.mjs");
  const hub = createHubServer({});
  const address = await hub.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${address.port}/`;
  // 页级失败（Firefox 没起来/页面求值异常）**不能变成 SKIP**：那会把真回归藏成「环境问题」。
  // 每个 entry 要么有 `obs`（判据结果），要么有 `error`（调用方按 FAIL 报）。
  const pages = [];
  const specs = [
    { label: "", options: {} },
    {
      label: "存储不可用：",
      options: {
        expression: PAGE_CHECK_NO_STORAGE,
        prefs: ['user_pref("dom.storage.enabled", false);'],
        label: "存储不可用：",
      },
    },
  ];
  try {
    for (const { label, options } of specs) {
      try {
        pages.push({ label, obs: await openPage(base, options) });
      } catch (err) {
        pages.push({ label, error: err.message });
      }
    }
    return pages;
  } finally {
    try {
      await hub.close?.();
    } catch {
      /* ignore */
    }
  }
}

if (SELFTEST) {
  // 每条阴性控制单独一个场景：注入的坏实现必须让判据变红（红不了 = 断言恒绿，不算判据）。
  for (const [key, sabotage] of Object.entries(SABOTAGE)) {
    let pages = [];
    let error = "";
    try {
      pages = await runScenario({ sabotage });
    } catch (err) {
      error = err.message;
    }
    if (!pages.length) skip(`web-drafts:selftest(${key})（Firefox 起不来/驱动失败）`, error);
    const broken = pages.filter((page) => page.error);
    for (const page of broken) check(`selftest[${key}]：${page.label}页面跑完了`, false, page.error);
    const ran = pages.filter((page) => page.obs);
    const failed = ran.flatMap(({ obs }) => obs.results.filter(([, ok]) => !ok));
    const total = ran.reduce((n, { obs }) => n + obs.results.length, 0);
    check(`selftest[${key}]：${sabotage.label} ⇒ 必须判红（${failed.length}/${total} 条红）`, failed.length > 0);
    if (failed.length === 0) {
      console.log(`       两个页面都没红：${ran.flatMap(({ obs }) => obs.results.map(([n]) => n)).join(" / ")}`);
    }
  }
} else {
  let pages = [];
  let error = "";
  try {
    pages = await runScenario();
  } catch (err) {
    error = err.message;
  }
  if (!pages.length) skip("web-drafts（Firefox 起不来/驱动失败）", error);
  let total = 0;
  for (const { label, obs, error: pageError } of pages) {
    if (!obs) {
      // 页级失败（Firefox 起不来 / 页面求值异常）算 FAIL：不能拿 SKIP 把真回归藏掉
      check(`${label}页面跑完了`, false, pageError);
      continue;
    }
    for (const [name, ok] of obs.results) check(name, ok);
    const pageErrs = obs.errors ?? [];
    check(`${label}页面无脚本错误（window.__errs 为空）`, pageErrs.length === 0, pageErrs[0]?.split("\n")[0] ?? "");
    total += obs.results.length;
  }
  console.log(failures ? `\nWEB-DRAFTS: FAIL (${failures})` : `\nWEB-DRAFTS: OK（${total} 条判据）`);
}

process.exit(failures ? 1 : 0);
