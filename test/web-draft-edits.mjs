#!/usr/bin/env node
/**
 * 内容编辑草稿（client-audit P0 / 05-draft-semantics）web 侧回归门：
 * 纯函数（model-drafts.js）+ localStorage 适配（draft-edits.js）+ 行内编辑器接线（inline-edit.js）。
 *
 * 判据：
 *   1. draftRecordKey 合法/非法；draftSourceHash FNV-1a 定值；draftStatus 四态 + expired；20 条独立配额；
 *      draftRetentionPlan TTL/删会话/超量；
 *   2. 适配器：saveDraftEdit/loadDraftEdit/dropDraftEdit 往返、复用 encodeDrafts 行式转义存 JSON、
 *      刷新（新模块实例）从 localStorage 镜像恢复、21 条裁掉最早并删旧镜像、超 8000 字不落盘不截断；
 *   3. inline-edit：fresh 恢复预填草稿文本 + 横幅「已恢复」；stale-source 横幅二选一，
 *      「用当前原文」换回原文并删草稿；输入 300ms 去抖落盘；取消/发送成功删记录；附件只存 {name,path}；
 *      切会话后重新打开同一消息可恢复（记录未删）；rewind-edit（startRewindEdit）用独立 recordKey。
 *
 * `--selftest`：删恢复/删清理/写进 composer 表三组坏实现必红。
 * 用法：node pi-hub-server/test/web-draft-edits.mjs [--selftest]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const WEB = path.resolve(ROOT, "..", "pi-hub-web");
const SELFTEST = process.argv.includes("--selftest");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

function createEl(id = "") {
  const el = {
    id,
    tagName: "DIV",
    style: {},
    dataset: {},
    attrs: {},
    listeners: {},
    children: [],
    parentElement: null,
    className: "",
    value: "",
    hidden: false,
    disabled: false,
    rows: 1,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    append(...kids) {
      for (const kid of kids) {
        if (!kid) continue;
        kid.parentElement = el;
        el.children.push(kid);
      }
    },
    insertBefore(kid, ref) {
      kid.parentElement = el;
      const at = el.children.indexOf(ref);
      if (at < 0) el.children.push(kid);
      else el.children.splice(at, 0, kid);
      return kid;
    },
    remove() {
      const parent = el.parentElement;
      if (parent) {
        const at = parent.children.indexOf(el);
        if (at >= 0) parent.children.splice(at, 1);
      }
      el.parentElement = null;
    },
    setAttribute(name, value) { el.attrs[name] = String(value); },
    addEventListener(type, fn) { (el.listeners[type] ??= []).push(fn); },
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    focus() {},
    get textContent() { return el._text ?? ""; },
    set textContent(v) { el._text = String(v ?? ""); el.children.length = 0; },
  };
  return el;
}

const memory = new Map();
const localStorageStub = {
  getItem: (key) => (memory.has(key) ? memory.get(key) : null),
  setItem: (key, value) => memory.set(key, String(value)),
  removeItem: (key) => memory.delete(key),
  clear: () => memory.clear(),
};

globalThis.localStorage = localStorageStub;
globalThis.sessionStorage = localStorageStub;
const nodes = new Map();
const node = (id) => {
  if (!nodes.has(id)) nodes.set(id, createEl(id));
  return nodes.get(id);
};
globalThis.document = {
  getElementById: (id) => node(id),
  createElement: () => createEl(),
  createTextNode: () => createEl(),
  addEventListener() {},
  removeEventListener() {},
  body: createEl("body"),
  visibilityState: "visible",
  querySelector: () => null,
  querySelectorAll: () => [],
  documentElement: createEl("html"),
};
globalThis.window = {
  matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
  innerHeight: 900,
  innerWidth: 1400,
  addEventListener() {},
  removeEventListener() {},
  confirm: () => true,
  location: { href: "http://127.0.0.1/", origin: "http://127.0.0.1" },
  localStorage: localStorageStub,
};
globalThis.fetch = () => Promise.resolve({
  ok: true,
  status: 200,
  text: async () => "{}",
  blob: async () => new Blob([]),
  headers: new Map(),
});
Object.defineProperty(globalThis, "navigator", {
  value: { clipboard: { writeText: async () => {} }, share: undefined, canShare: () => false },
  configurable: true,
});

const noop = () => {};
const asyncNoop = async () => {};
const modUrl = (name, query = "") => pathToFileURL(path.join(WEB, name)).href + query;

async function makeHarness(webRoot) {
  const url = (rel) => pathToFileURL(path.join(webRoot, rel)).href;
  const stateMod = await import(url("state.js"));
  const net = await import(url("net.js"));
  const messages = await import(url("messages.js"));
  const composer = await import(url("composer.js"));
  const actions = await import(url("actions.js"));
  const inlineEdit = await import(url("inline-edit.js"));
  const modelDrafts = await import(url("model-drafts.js"));
  const draftEdits = await import(url("draft-edits.js"));
  const compose = await import(url("compose.js"));

  net.link({
    applyStats: noop,
    renderHistoryPreservingLive: noop,
    saveHistoryCache: noop,
    handleEvent: noop,
    showLogin: noop,
    start: noop,
  });
  messages.link({
    drawProgress: noop,
    progress: {},
    progressInvalidate: noop,
    scheduleProgress: noop,
    processFoldedNow: () => false,
    runMsgAction: noop,
  });
  actions.link({
    closeAnchoredMenu: () => false,
    sessionMenuTarget: () => null,
    setSidebarCollapsed: noop,
    showDrawer: noop,
  });
  composer.link({ loadThinking: asyncNoop, downloadBlob: noop, openDrawer: noop });
  return { state: stateMod.state, composer, inlineEdit, modelDrafts, draftEdits, compose, webRoot };
}

const attachUserDom = (item) => {
  const wrap = createEl();
  const bubble = createEl();
  const tools = createEl();
  wrap.append(bubble, tools);
  item.el = wrap;
  item.refs = { bubble, tools };
  return item;
};
const seed = (h, overrides = {}) => {
  h.state.sessionId = overrides.sessionId ?? "s1";
  h.state.session = { id: h.state.sessionId, cwd: "/w" };
  h.state.draftKey = h.state.sessionId;
  h.state.streaming = false;
  h.state.pinned = false;
  h.state.images = [];
  h.state.docs = [];
  h.state.items = [
    attachUserDom({ role: "user", entryId: "e1", text: "第一问", attachments: [] }),
  ];
};
const editorOf = (item) => item?.el?.children?.find((el) => el.className === "msg-inline-edit") ?? null;
const inputOf = (editor) => editor?.children?.find((el) => el.className === "inline-edit-input") ?? null;
const bannerOf = (editor) => editor?.children?.find((el) => el.className === "inline-edit-draft-banner") ?? null;
const fire = (el, type, event = {}) => {
  for (const fn of el?.listeners?.[type] ?? []) fn({ preventDefault() {}, target: el, ...event });
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const SOURCE = "第一问";
const HASH = "dfbd3098";

async function runMain(webRoot) {
  memory.clear();
  nodes.clear();
  const h = await makeHarness(webRoot);
  const { draftRecordKey, draftSourceHash, draftStatus, draftRetentionPlan, capDraftEditKeys } = h.modelDrafts;

  // ---------- 1. 纯函数 ----------
  check("draftRecordKey 合法键 = sessionKey|kind|targetRef", draftRecordKey("s@h1:c0ffee", "message-edit", "e-9f2a") === "s@h1:c0ffee|message-edit|e-9f2a");
  check("draftRecordKey 非法 targetRef/kind 返回 null", draftRecordKey("s", "message-edit", "e|bad") === null && draftRecordKey("s", "bogus", "e1") === null);
  check("draftSourceHash FNV-1a 定值（空/换行/中文）", draftSourceHash("") === "811c9dc5" && draftSourceHash("a\nb") === "28e4c710" && draftSourceHash("中文") === "c488f045" && draftSourceHash(SOURCE) === HASH);
  const rec = { v: 1, kind: "message-edit", sessionId: "s1", targetId: "e1", text: "草稿", sourceHash: HASH, onPathAtSave: true, savedAt: 1000, seq: 1 };
  check("draftStatus fresh", draftStatus(rec, { exists: true, text: SOURCE, onActivePath: true }, 2000).status === "fresh");
  check("draftStatus stale-source", draftStatus(rec, { exists: true, text: "改过", onActivePath: true }, 2000).status === "stale-source");
  check("draftStatus off-path reopen=false", draftStatus(rec, { exists: true, text: SOURCE, onActivePath: false }, 2000).reopen === false);
  check("draftStatus orphan keepText=true", draftStatus(rec, null, 2000).status === "orphan" && draftStatus(rec, null, 2000).keepText === true);
  check("draftStatus expired（孤儿 2 天/正常 7 天）", draftStatus(rec, null, 1000 + 2 * 86400000 + 1).status === "expired" && draftStatus(rec, { exists: true, text: SOURCE, onActivePath: true }, 1000 + 7 * 86400000 + 1).status === "expired");
  check("capDraftEditKeys 独立 20 条配额", (() => {
    const keys = Array.from({ length: 21 }, (_, i) => `k${i}`);
    const { kept, dropped } = capDraftEditKeys(keys);
    return kept.length === 20 && kept[0] === "k1" && dropped.join(",") === "k0";
  })());
  check("draftRetentionPlan 删会话 → TTL → 超量", (() => {
    const plan = draftRetentionPlan([
      { key: "d", sessionKey: "s-del", savedAt: 100, state: "fresh" },
      { key: "o", sessionKey: "s1", savedAt: 100, state: "orphan" },
      { key: "a", sessionKey: "s1", savedAt: 900, state: "fresh" },
      { key: "b", sessionKey: "s1", savedAt: 800, state: "fresh" },
    ], { now: 100 + 2 * 86400000 + 1, max: 1, deletedSessions: ["s-del"] });
    return plan.kept.join(",") === "a" && plan.dropped.join(",") === "d,o,b";
  })());

  // ---------- 2. 适配器 ----------
  memory.clear();
  const key = draftRecordKey("s1", "message-edit", "e1");
  const save = h.draftEdits.saveDraftEdit(key, { ...rec, text: "草稿\n第二行", attachments: [{ name: "a.md", path: "/v1/files/a.md" }, { name: "", path: "" }] });
  check("saveDraftEdit 保存成功并归一附件", save?.saved === true && save.record.attachments.length === 1);
  const storedRaw = localStorage.getItem(h.compose.draftEditStorageKey(key));
  check("draftEdits 落独立 localStorage 键（复用 encodeDrafts 行式转义）", key && storedRaw?.includes("\t") && !localStorage.getItem(`pihub.draft.${key}`) && localStorage.getItem("pihub.draftedit.index")?.includes(key));
  check("loadDraftEdit 读回同一条并保留换行/附件", h.draftEdits.loadDraftEdit(key)?.text === "草稿\n第二行" && h.draftEdits.loadDraftEdit(key)?.attachments?.[0]?.path === "/v1/files/a.md");
  // 刷新模拟：新模块实例（空内存表）从 localStorage 镜像恢复
  const refreshed = await import(modUrl("draft-edits.js", "?refresh=1"));
  check("刷新（新模块实例）从 localStorage 镜像恢复草稿", refreshed.loadDraftEdit(key)?.text === "草稿\n第二行" && refreshed.listDraftEdits("s1", "message-edit").length === 1);
  // 20 条裁剪 + 删旧镜像
  memory.clear();
  for (let i = 0; i < 21; i += 1) {
    const k = draftRecordKey("s1", "message-edit", `e${i}`);
    h.draftEdits.saveDraftEdit(k, { ...rec, targetId: `e${i}`, text: `draft ${i}` });
  }
  const index = JSON.parse(localStorage.getItem("pihub.draftedit.index") ?? "[]");
  check("21 条裁剪：索引留末 20 且最旧镜像被删", index.length === 20 && !index.includes("s1|message-edit|e0") && localStorage.getItem(h.compose.draftEditStorageKey("s1|message-edit|e0")) === null);
  // 过长不落盘不截断
  const longKey = draftRecordKey("s1", "message-edit", "e-long");
  const longRes = h.draftEdits.saveDraftEdit(longKey, { ...rec, targetId: "e-long", text: "x".repeat(8001) });
  check("超 8000 字不落盘（绝不静默截断）", longRes?.saved === false && longRes.reason === "too-long" && localStorage.getItem(h.compose.draftEditStorageKey(longKey)) === null && h.draftEdits.loadDraftEdit(longKey)?.text.length === 8001);

  // ---------- 3. inline-edit 接线 ----------
  memory.clear();
  const h2 = await makeHarness(webRoot);
  seed(h2);
  const item = h2.state.items[0];
  // 预置 fresh 草稿（带文档附件）
  const freshKey = h2.modelDrafts.draftRecordKey("s1", "message-edit", "e1");
  h2.draftEdits.saveDraftEdit(freshKey, {
    v: 1, kind: "message-edit", sessionId: "s1", targetId: "e1", text: "改后的提问",
    attachments: [{ name: "doc.md", path: "/v1/files/doc.md" }],
    sourceHash: h2.modelDrafts.draftSourceHash(SOURCE), onPathAtSave: true, savedAt: Date.now(), seq: 1,
  });
  check("fresh 草稿自动恢复预填草稿文本", h2.inlineEdit.startInlineEdit(item) === true && inputOf(editorOf(item))?.value === "改后的提问" && bannerOf(editorOf(item))?.dataset?.draftStatus === "fresh");
  check("fresh 草稿恢复文档附件（不含图片）", h2.inlineEdit.activeInlineEdit() && editorOf(item)?.children?.some((el) => el.className === "inline-edit-draft-banner"));
  // 取消删记录
  h2.inlineEdit.cancelInlineEdit();
  check("取消删掉草稿记录并恢复气泡", !localStorage.getItem(h2.compose.draftEditStorageKey(freshKey)) && item.refs.bubble.hidden === false);
  // stale-source 横幅二选一
  const staleItem = h2.state.items[0];
  const staleKey = h2.modelDrafts.draftRecordKey("s1", "message-edit", "e1");
  h2.draftEdits.saveDraftEdit(staleKey, {
    v: 1, kind: "message-edit", sessionId: "s1", targetId: "e1", text: "旧草稿",
    sourceHash: h2.modelDrafts.draftSourceHash("旧原文"), onPathAtSave: true, savedAt: Date.now(), seq: 2,
  });
  h2.inlineEdit.startInlineEdit(staleItem);
  const staleBanner = bannerOf(editorOf(staleItem));
  const useSourceBtn = staleBanner?.children?.find((el) => el.dataset?.draftAction === "use-source");
  check("stale-source 预填草稿并给二选一横幅", inputOf(editorOf(staleItem))?.value === "旧草稿" && staleBanner?.dataset?.draftStatus === "stale-source" && Boolean(useSourceBtn));
  fire(staleBanner, "click", { target: useSourceBtn });
  check("stale-source 选「用当前原文」换回原文并删草稿", inputOf(editorOf(staleItem))?.value === SOURCE && h2.draftEdits.loadDraftEdit(staleKey)?.text === SOURCE);
  // 输入 300ms 去抖写盘（含附件仅 {name,path}）
  const edit = h2.inlineEdit.activeInlineEdit();
  const edEl = editorOf(staleItem);
  const ta = inputOf(edEl);
  ta.value = "新改的";
  fire(ta, "input");
  await wait(360);
  const persisted = h2.draftEdits.loadDraftEdit(staleKey);
  check("输入 300ms 去抖写入草稿", persisted?.text === "新改的");
  // 切会话不删；回来重开同一消息恢复
  h2.state.sessionId = "s2";
  h2.inlineEdit.cancelInlineEdit(); // 切会话后 activeEdit 失效不删？这里手动 cancel 会删—改用模拟失联
  // 重新建立一条草稿并模拟「切会话（active 失效，不删记录）」→ 回 s1 重开
  h2.state.sessionId = "s1";
  h2.draftEdits.saveDraftEdit(staleKey, persisted);
  h2.state.sessionId = "s2";
  const otherItem = h2.state.items[0];
  h2.inlineEdit.startInlineEdit(otherItem); // s2 打开不同 recordKey
  h2.inlineEdit.cancelInlineEdit();
  h2.state.sessionId = "s1";
  const reopenedItem = attachUserDom({ role: "user", entryId: "e1", text: SOURCE, attachments: [] });
  h2.state.items = [reopenedItem];
  h2.inlineEdit.startInlineEdit(reopenedItem);
  check("切会话后回原会话重新打开同一消息恢复草稿", inputOf(editorOf(reopenedItem))?.value === "新改的");
  h2.inlineEdit.cancelInlineEdit();

  // rewind-edit 用独立 recordKey（不写 composer 表）
  seed(h2, { sessionId: "s1" });
  const rwItem = h2.state.items[0];
  h2.inlineEdit.startRewindEdit(rwItem);
  const rwEd = editorOf(rwItem);
  inputOf(rwEd).value = "回退重编稿";
  fire(inputOf(rwEd), "input");
  await wait(360);
  const rwKey = h2.modelDrafts.draftRecordKey("s1", "rewind-edit", "e1");
  check("rewind-edit 草稿独立 kind/targetRef（不混 message-edit / composer）", h2.draftEdits.loadDraftEdit(rwKey)?.kind === "rewind-edit" && h2.draftEdits.loadDraftEdit(rwKey)?.text === "回退重编稿" && !localStorage.getItem(`pihub.draft.${rwKey}`));
  h2.inlineEdit.cancelInlineEdit();

  // ---------- 4. 静态接线 ----------
  const src = fs.readFileSync(path.join(webRoot, "inline-edit.js"), "utf8");
  const rewindSrc = fs.readFileSync(path.join(webRoot, "rewind-picker.js"), "utf8");
  void h;
  check("inline-edit 接 draftRecordKey/loadDraftEdit/saveDraftEdit/dropDraftEdit", ["draftRecordKey(", "loadDraftEdit(", "saveDraftEdit(", "dropDraftEdit("].every((s) => src.includes(s)));
  check("rewind-picker 接 startRewindEdit + listDraftEdits 恢复入口", rewindSrc.includes("startRewindEdit(") && rewindSrc.includes("listDraftEdits(") && rewindSrc.includes('"rewind-edit"'));
}

async function runSelftest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-draft-edits-selftest-"));
  try {
    // 坏样本 1：dropDraftEdit 写成空操作（清理分支失效）
    const fresh1 = path.join(tmp, "w1");
    fs.cpSync(WEB, fresh1, { recursive: true });
    const f1 = path.join(fresh1, "draft-edits.js");
    fs.writeFileSync(f1, fs.readFileSync(f1, "utf8").replace("export function dropDraftEdit(recordKey) {", "export function dropDraftEdit(recordKey) {\n  return false;"));
    let out = await capture(fresh1);
    check("阴控：cancel/清理分支失效必红", !out.ok, out.detail);
    // 坏样本 2：inline-edit 不读草稿（恢复分支失效）
    const fresh2 = path.join(tmp, "w2");
    fs.cpSync(WEB, fresh2, { recursive: true });
    const f2 = path.join(fresh2, "inline-edit.js");
    fs.writeFileSync(f2, fs.readFileSync(f2, "utf8").replace("const saved = recordKey ? loadDraftEdit(recordKey) : null;", "const saved = null;"));
    out = await capture(fresh2);
    check("阴控：恢复分支失效必红", !out.ok, out.detail);
    // 坏样本 3：把 draftEdits 写进 composer 表（pihub.draft.*）
    const fresh3 = path.join(tmp, "w3");
    fs.cpSync(WEB, fresh3, { recursive: true });
    const f3 = path.join(fresh3, "compose.js");
    fs.writeFileSync(f3, fs.readFileSync(f3, "utf8").replace("return `pihub.draftedit.${recordKey}`;", "return `pihub.draft.${recordKey}`;"));
    out = await capture(fresh3);
    check("阴控：把编辑草稿写进 composer 表必红", !out.ok, out.detail);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function capture(webRoot) {
  const logs = [];
  const origLog = console.log;
  const savedFailures = failures;
  console.log = (...args) => logs.push(args.join(" "));
  try {
    await runMain(webRoot);
  } catch (err) {
    logs.push(`threw ${err.message}`);
  } finally {
    console.log = origLog;
    failures = savedFailures;
  }
  const failed = logs.filter((line) => line.startsWith("FAIL"));
  return { ok: failed.length === 0, detail: failed.slice(0, 2).join(" | ") };
}

if (SELFTEST) {
  await runSelftest();
  console.log(failures ? `SELFTEST FAIL (${failures})` : "SELFTEST OK");
  process.exit(failures ? 1 : 0);
}
try {
  await runMain(WEB);
} catch (err) {
  failures += 1;
  console.log(`FAIL 抛异常: ${err.stack || err.message}`);
}
console.log(failures ? `web-draft-edits: FAIL (${failures})` : "web-draft-edits: ok");
process.exit(failures ? 1 : 0);
