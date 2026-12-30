#!/usr/bin/env node
/**
 * 附件跨端可见（attachment-cross-client-visibility-r1 方案 A Lane W）web 侧回归门。
 *
 * 口径（RESEARCH.md §三 方案 A Lane W）：history user message 与 SSE `user_message` 可带可选
 * `attachments: [{type:"image"|"doc", name, path, mimeType?}]`（`path` 在 UPLOAD_DIR，经现有
 * `/v1/files?path=` 取；不回传 base64）；正文 `text` 逐字不变。web 侧只消费这份结构化清单：
 *   - model-blocks：history user item 保留 `m.attachments`（不拼进 text；纯图 text="" 也保留 item）；
 *   - echo/composer：乐观气泡携带本地附件（图片 dataURL 缩略图 path:null、文档已上传 path）；
 *   - app.js：SSE `user_message` 的 `attachments` 写入 item；回显 confirm 用服务端清单替换本地附件
 *     （服务端为空则保留本地直到刷新），不双气泡；
 *   - attachments.js#syncUserAttachments：合并 `splitAttachments(text)`（旧/兼容）与 `item.attachments`
 *     按 path 去重（`📎 name` 无 path 不动）；卡片按 `type==="image"` 或扩展名判图；复用现有卡片/
 *     预览面板/查看器/降级；
 *   - inline-edit：编辑框附件来源 = 尾注 ∪ `target.attachments`；提交时结构化图片只有 path ⇒ 以
 *     `[附件] path` 尾注随文本发回（不把机器尾注写进 textarea、不重新内联视觉图片）。
 *
 * 测试方式：真实 web 模块 + 最小 DOM/网络打桩（无浏览器、无 hub 服务进程依赖；口径与 test/web-rewind.mjs
 * 同款），附件缩略图用**本地 fixture HTTP 服务**（`/v1/files?path=`，复用 web-render.mjs 场景 F 的 1x1 PNG
 * 夹具字节）+ 真实 PNG IHDR 解码验证「图片真能加载」；图片卡点击走真 `card.click()` ⇒ `#image-viewer`
 * 可见；文档卡点击 ⇒ `#attach-preview` 面板可见并读到夹具正文。shim 的 `<img>` 按同一批真实字节计算
 * `naturalWidth`（等价浏览器加载成功后的 `img.naturalWidth > 0`）。
 *
 * 阴控（`--selftest`，临时副本改坏后重跑同一套断言必须判红）：
 *   ① no-history-attachments：不映射 `m.attachments` ⇒ 卡片 0 必红；
 *   ② no-dedup：合并去重失效 ⇒ 同一 path 双卡必红；
 *   ③ attachments-in-text：把 attachments 拼进正文 ⇒ 正文无 `[附件]` 断言必红；
 *   ④ no-type-image：去掉 `type==="image"` 判图 ⇒ `.bin` 结构化图片卡必红；
 *   ⑤ confirm-keeps-local：confirm 不替换服务端 path ⇒ 乐观气泡换 path 必红。
 *
 * 用法：node test/web-attachments-cross.mjs [--selftest]
 * 退出码：0=全过 / 1=有 FAIL。不联网（仅 127.0.0.1 本地 fixture）。
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.resolve(HERE, "..");
const WEB = path.resolve(HUB, "packages", "web");
const SELFTEST = process.argv.includes("--selftest");

let failures = 0;
let current = [];
const check = (name, ok, detail = "") => {
  current.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
};
const failuresOf = (results) => results.filter((r) => !r.ok);

// ---------- fixture：上传目录 + 1×1 PNG / 文本 / 越界文件 ----------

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

const uploadDir = tempDir("pi-hub-web-att-uploads-");
const outsideDir = tempDir("pi-hub-web-att-outside-");
/** 与 web-render.mjs 场景 F 同款 1×1 PNG（缩略图判据需要真能解码的图）。 */
const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const FIX_PNG = path.join(uploadDir, "att-cross-thumb.png");
const FIX_TXT = path.join(uploadDir, "att-cross-note.txt");
const FIX_BIN = path.join(uploadDir, "att-deadbeef.bin");
const FIX_OUTSIDE = path.join(outsideDir, "att-cross-outside.txt");
const FIX_NEED_TOKEN = path.join(outsideDir, "att-cross-needs-token.txt");
const FIX_LEGACY_403 = path.join(outsideDir, "att-cross-legacy-403.txt");
fs.writeFileSync(FIX_PNG, ONE_PIXEL_PNG);
fs.writeFileSync(FIX_TXT, "第一行\nhello-attachment\n最后一行\n");
fs.writeFileSync(FIX_BIN, ONE_PIXEL_PNG);
fs.writeFileSync(FIX_OUTSIDE, "outside-hello\n");
fs.writeFileSync(FIX_NEED_TOKEN, "needs-token\n");
fs.writeFileSync(FIX_LEGACY_403, "legacy-403\n");
const PNG_DATA_URL = `data:image/png;base64,${ONE_PIXEL_PNG.toString("base64")}`;
const FILES_PREFIX = "/v1/files?path=";
const fileHref = (p) => `${FILES_PREFIX}${encodeURIComponent(String(p ?? ""))}`;

/** PNG IHDR 宽高（真实图片字节；解码失败返回 null）。 */
function pngSize(bytes) {
  if (!bytes || bytes.length < 24) return null;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i += 1) if (bytes[i] !== sig[i]) return null;
  if (bytes.toString("ascii", 12, 16) !== "IHDR") return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/**
 * shim 的 `<img>` 加载源：data URL 直接解码；`/v1/files?path=` 只在 fixture 上传目录子树内读文件
 * （与 hub 的 `PI_HUB_UPLOAD_DIR` 边界同口径）。返回真实字节，供 `naturalWidth` 解码。
 */
function imageBytesOf(src) {
  const s = String(src ?? "");
  if (s.startsWith("data:")) {
    const comma = s.indexOf(",");
    if (comma < 0) return null;
    try {
      return Buffer.from(s.slice(comma + 1), "base64");
    } catch {
      return null;
    }
  }
  if (s.startsWith(FILES_PREFIX)) {
    const file = decodeURIComponent(s.slice(FILES_PREFIX.length).split("&")[0]);
    if (!file.startsWith(uploadDir + path.sep)) return null;
    try {
      return fs.readFileSync(file);
    } catch {
      return null;
    }
  }
  return null;
}

// ---------- 本地 fixture HTTP 服务：/v1/files?path= 的字节面 ----------

const fixtureServer = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/v1/files") {
    const file = url.searchParams.get("path") ?? "";
    if (!file.startsWith(uploadDir + path.sep)) {
      // 403 分类夹具：outside=path_not_allowed（受保护）、needs-token=session_files_require_token、
      // legacy=403 空 body（老 mock 兼容回退 needToken）。
      if (file === FIX_LEGACY_403) {
        res.writeHead(403, { "content-type": "application/json" });
        if (req.method === "HEAD") res.end();
        else res.end("");
        return;
      }
      const code = file === FIX_NEED_TOKEN ? "session_files_require_token" : "path_not_allowed";
      res.writeHead(403, { "content-type": "application/json" });
      if (req.method === "HEAD") res.end();
      else res.end(JSON.stringify({ error: { code } }));
      return;
    }
    let body;
    try {
      body = fs.readFileSync(file);
    } catch {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "not_found" } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(body.length) });
    if (req.method === "HEAD") res.end();
    else res.end(body);
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { code: "not_found" } }));
});
await new Promise((resolve) => fixtureServer.listen(0, "127.0.0.1", resolve));
const fixtureBase = `http://127.0.0.1:${fixtureServer.address().port}`;
const realFetch = globalThis.fetch.bind(globalThis);

// ---------- 最小 DOM / 存储 / 网络打桩（口径同 test/web-rewind.mjs） ----------

function createEl(id = "", tag = "DIV") {
  const el = {
    id,
    tagName: String(tag).toUpperCase(),
    style: { cssText: "", height: "", display: "", setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; } },
    dataset: {},
    attrs: {},
    listeners: {},
    children: [],
    parentElement: null,
    className: "",
    title: "",
    value: "",
    hidden: false,
    disabled: false,
    checked: false,
    rows: 1,
    files: [],
    scrollTop: 0,
    scrollHeight: 100,
    clientHeight: 100,
    classList: {
      add(...names) {
        const set = new Set(el.className.split(/\s+/).filter(Boolean));
        for (const n of names) set.add(n);
        el.className = [...set].join(" ");
      },
      remove(...names) {
        const set = new Set(el.className.split(/\s+/).filter(Boolean));
        for (const n of names) set.delete(n);
        el.className = [...set].join(" ");
      },
      toggle(name, force) {
        const on = force === undefined ? !el.classList.contains(name) : Boolean(force);
        if (on) el.classList.add(name);
        else el.classList.remove(name);
        return on;
      },
      contains: (name) => el.className.split(/\s+/).includes(name),
    },
    append(...kids) {
      for (const kid of kids) {
        if (!kid) continue;
        kid.parentElement = el;
        el.children.push(kid);
      }
    },
    appendChild(kid) {
      el.append(kid);
      return kid;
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
      el.isConnected = false;
    },
    setAttribute(name, value) {
      el.attrs[name] = String(value);
    },
    removeAttribute(name) {
      delete el.attrs[name];
    },
    getAttribute: (name) => el.attrs[name] ?? null,
    addEventListener(type, fn) {
      (el.listeners[type] ??= []).push(fn);
    },
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    getBoundingClientRect: () => ({ width: 100, height: 20, top: 0, left: 0, bottom: 20, right: 100 }),
    focus() {},
    blur() {},
    select() {},
    click() {
      for (const fn of el.listeners.click ?? []) fn({ preventDefault() {}, stopPropagation() {}, target: el, currentTarget: el });
    },
    scrollIntoView() {},
    get nextElementSibling() {
      return null;
    },
    get firstChild() {
      return el.children[0] ?? null;
    },
    set textContent(value) {
      el._text = String(value ?? "");
      el.children.length = 0;
    },
    get textContent() {
      return el._text ?? "";
    },
    set innerHTML(value) {
      el._html = String(value ?? "");
      if (!el._html) el.children.length = 0;
    },
    get innerHTML() {
      return el._html ?? "";
    },
  };
  // `<img>` 的加载结果（`naturalWidth`）：按真实图片字节解码（data URL / fixture `/v1/files`），
  // 等价浏览器加载成功后的 `img.naturalWidth > 0`。
  Object.defineProperty(el, "naturalWidth", {
    get() {
      if (el.tagName !== "IMG") return 0;
      return pngSize(imageBytesOf(el.src ?? ""))?.width ?? 0;
    },
  });
  Object.defineProperty(el, "naturalHeight", {
    get() {
      if (el.tagName !== "IMG") return 0;
      return pngSize(imageBytesOf(el.src ?? ""))?.height ?? 0;
    },
  });
  return el;
}

let nodes = new Map();
const node = (id) => {
  if (!nodes.has(id)) nodes.set(id, createEl(id));
  return nodes.get(id);
};

const memory = new Map();
const localStorageStub = {
  getItem: (key) => (memory.has(key) ? memory.get(key) : null),
  setItem: (key, value) => memory.set(key, String(value)),
  removeItem: (key) => memory.delete(key),
  clear: () => memory.clear(),
};

/** 记录 fetch 调用；`/v1/files` 真转发到本地 fixture 服务（真字节），其余走 `route` 返回 JSON。 */
let requests = [];
let route = () => ({ status: 200, body: {} });

function responseOf(status, bodyText, headers = new Map()) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers.get(String(name).toLowerCase()) ?? headers.get(name) ?? null },
    text: async () => bodyText,
    json: async () => (bodyText ? JSON.parse(bodyText) : null),
    blob: async () => new Blob([bodyText]),
  };
}

globalThis.localStorage = localStorageStub;
globalThis.sessionStorage = localStorageStub;
globalThis.document = {
  getElementById: (id) => node(id),
  createElement: (tag) => createEl("", tag),
  createTextNode: () => createEl(""),
  addEventListener() {},
  removeEventListener() {},
  body: createEl("body", "BODY"),
  visibilityState: "visible",
  querySelector: () => null,
  querySelectorAll: () => [],
  documentElement: createEl("html", "HTML"),
};
globalThis.window = {
  matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
  innerHeight: 900,
  innerWidth: 1400,
  addEventListener() {},
  removeEventListener() {},
  confirm: () => true,
  localStorage: localStorageStub,
};
globalThis.location = { href: "http://127.0.0.1/", origin: "http://127.0.0.1", hash: "", pathname: "/", search: "" };
globalThis.history = { replaceState() {}, pushState() {} };
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.dispatchEvent = () => true;
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
Object.defineProperty(globalThis, "navigator", {
  value: { clipboard: { writeText: async () => {} }, canShare: () => false },
  configurable: true,
});
globalThis.fetch = async (urlPath, opts = {}) => {
  const url = String(urlPath);
  const method = opts.method ?? "GET";
  requests.push({ url, method, body: typeof opts.body === "string" ? opts.body : null });
  if (url.startsWith("/v1/files")) {
    // 缩略图/预览/HEAD 大小：走本地 fixture 服务（真字节，403/404 也是真的）
    return realFetch(`${fixtureBase}${url}`, { method });
  }
  const { status = 200, body = {}, headers = new Map() } = route(url, opts);
  const text = typeof body === "string" ? body : JSON.stringify(body ?? null);
  return responseOf(status, text, headers);
};

function resetDom() {
  nodes = new Map();
  memory.clear();
  requests = [];
  route = () => ({ status: 200, body: {} });
}

/** 递归找第一个 className 含 `cls` 的后代元素（shim 没实现 querySelector，断言/测试用这个）。 */
function findByClass(root, cls) {
  for (const kid of root?.children ?? []) {
    if (String(kid.className ?? "").split(/\s+/).includes(cls)) return kid;
    const hit = findByClass(kid, cls);
    if (hit) return hit;
  }
  return null;
}

/** 一张附件卡的组成（class / `<img>` / 文件名 / 类型文案）。 */
function cardParts(card) {
  const kids = card?.children ?? [];
  const img = kids.find((c) => c.tagName === "IMG") ?? null;
  const line = kids.find((c) => c !== img) ?? null;
  const texts = (line?.children ?? []).map((c) => c.textContent ?? "");
  return { cls: String(card?.className ?? ""), img, name: texts[1] ?? "", meta: texts[2] ?? "", card };
}
const cardsOf = (item) => item?.refs?.attachCards?.children ?? [];
const imageCardOf = (item) => {
  const card = cardsOf(item).find((c) => cardParts(c).cls.includes("is-image"));
  return card ? cardParts(card) : null;
};
const docCardOf = (item) => {
  const card = cardsOf(item).find((c) => cardParts(c).cls.includes("is-text"));
  return card ? cardParts(card) : null;
};

// ---------- 场景（正控）：真实模块 + shim DOM ----------

async function runScenario(webRoot) {
  resetDom();
  const modUrl = (rel) => pathToFileURL(path.join(webRoot, rel)).href;
  const state = (await import(modUrl("state.js"))).state;
  const messages = await import(modUrl("messages.js"));
  const echo = await import(modUrl("echo.js"));
  const att = await import(modUrl("attachments.js"));
  const mb = await import(modUrl("model-blocks.js"));
  const inlineEdit = await import(modUrl("inline-edit.js"));
  const protoPath = await import(modUrl("protocol-path.js"));
  const markdown = await import(modUrl("markdown.js"));
  const i18n = await import(modUrl("i18n.js"));
  // app.js 在 shim 下 boot 走「未登录」分支（web-session ok:false ⇒ showLogin），linkModules() 已把
  // 上行回调全部装配好（messages.link 等），handleEvent 可以直接用生产实现。
  const app = await import(modUrl("app.js"));
  await new Promise((r) => setTimeout(r, 5));

  // ---------- A：history 保留 attachments（不拼进 text；纯图 item 保留） ----------
  const hist = mb.historyToItems([
    { role: "user", text: "看图", ts: 1, attachments: [{ type: "image", name: "att-cross-thumb.png", path: FIX_PNG, mimeType: "image/png" }] },
    { role: "user", text: "", ts: 2, attachments: [{ type: "image", name: "att-cross-thumb.png", path: FIX_PNG }] },
    { role: "user", text: "纯文本", ts: 3 },
  ]);
  check(
    "A1 historyToItems 保留 m.attachments（原样数组，type/name/path/mimeType 都在）",
    hist[0]?.attachments?.length === 1 &&
      hist[0].attachments[0].path === FIX_PNG &&
      hist[0].attachments[0].type === "image" &&
      hist[0].attachments[0].name === "att-cross-thumb.png" &&
      hist[0].attachments[0].mimeType === "image/png",
    JSON.stringify(hist[0]?.attachments),
  );
  check(
    "A2 attachments 不拼进正文（text 逐字不变、无 [附件] 注入）",
    hist[0]?.text === "看图" && !String(hist[0]?.text).includes("[附件]"),
    JSON.stringify(hist[0]?.text),
  );
  check(
    "A3 纯图消息（text=\"\" + attachments）也保留 item",
    hist[1]?.role === "user" && hist[1]?.text === "" && hist[1]?.attachments?.length === 1,
    JSON.stringify({ text: hist[1]?.text, att: hist[1]?.attachments }),
  );
  check("A4 无 attachments 的旧消息：attachments=[] 且 item 照旧", hist[2]?.attachments?.length === 0 && hist[2]?.text === "纯文本");

  // ---------- B：mergeUserAttachments 合并去重（纯函数） ----------
  const structured = [
    { type: "image", name: "att-cross-thumb.png", path: FIX_PNG, mimeType: "image/png" },
    { type: "doc", name: "att-cross-note.txt", path: FIX_TXT },
  ];
  const merged = att.mergeUserAttachments({ text: `看这两个\n\n[附件] ${FIX_TXT}`, attachments: structured });
  check(
    "B1 合并两来源：按 path 去重（doc 只一张，total=2）",
    merged.attachments.length === 2 && merged.attachments.filter((a) => a.path === FIX_TXT).length === 1,
    JSON.stringify(merged.attachments.map((a) => a.path)),
  );
  check(
    "B2 结构化在前、正文剥掉尾注",
    merged.text === "看这两个" && merged.attachments[0].path === FIX_PNG && merged.attachments[0].type === "image" && merged.attachments[1].path === FIX_TXT,
    JSON.stringify({ text: merged.text, order: merged.attachments.map((a) => a.path) }),
  );
  const legacyOnly = att.mergeUserAttachments({ text: "老消息\n\n📎 old-thumb.png" });
  check(
    "B3 📎 name 无 path 的老尾注原样保留（不参与 path 去重）",
    legacyOnly.attachments.length === 1 && legacyOnly.attachments[0].name === "old-thumb.png" && legacyOnly.attachments[0].path === null && legacyOnly.text === "老消息",
    JSON.stringify(legacyOnly),
  );
  const badMerge = [...structured, ...att.splitAttachments(`看这两个\n\n[附件] ${FIX_TXT}`).attachments];
  check(
    "B4 阴性对照：不按 path 去重会得到 3 份（同 doc 重复）",
    badMerge.length === 3 && badMerge.filter((a) => a.path === FIX_TXT).length === 2,
    String(badMerge.length),
  );

  // ---------- C：syncUserAttachments 卡片 + 图片真能加载 + 点击 viewer / 预览面板 ----------
  check("C0 端点路径 = /v1/files（卡片 src 与实际路由同源）", (() => {
    try {
      return protoPath.endpointPath("files") === "/v1/files";
    } catch {
      return false;
    }
  })());
  const [attItem] = mb.historyToItems([
    { entryId: "e-att-1", role: "user", text: `看这两个\n\n[附件] ${FIX_TXT}`, ts: 3, attachments: structured },
  ]);
  state.items.length = 0;
  state.items.push(attItem);
  messages.appendItemEl(attItem);
  const cCards = cardsOf(attItem);
  const cImg = imageCardOf(attItem);
  const cDoc = docCardOf(attItem);
  check("C1 syncUserAttachments：structured + 尾注按 path 去重后卡片=2（不是 3）", cCards.length === 2, String(cCards.length));
  check(
    "C2 图片卡 is-image 且 <img> src = /v1/files?path=<fixture>",
    Boolean(cImg?.img) && cImg.img.src === fileHref(FIX_PNG),
    cImg?.img?.src ?? "no-img",
  );
  check(
    "C3 图片缩略图真能加载（真实 PNG 字节解码，naturalWidth>0）",
    cImg?.img?.naturalWidth === 1 && cImg.img.naturalWidth > 0,
    String(cImg?.img?.naturalWidth),
  );
  check(
    "C4 正文无 [附件] 注入（气泡里只剩剥掉尾注后的正文）",
    String(attItem.refs.bubble.innerHTML ?? "").includes("看这两个") && !String(attItem.refs.bubble.innerHTML ?? "").includes("[附件]"),
    String(attItem.refs.bubble.innerHTML ?? ""),
  );
  const viewer = document.getElementById("image-viewer");
  // index.html 里 #image-viewer / #attach-preview 都带 hidden（shim 不解析 HTML，这里按页面初始态置位）
  viewer.hidden = true;
  document.getElementById("attach-preview").hidden = true;
  check("C5 点击图片卡前 viewer 关闭", viewer.hidden === true);
  cImg?.card.click();
  check(
    "C6 点击图片卡 → #image-viewer 可见、原图 src 指向同一附件",
    viewer.hidden === false && document.getElementById("image-viewer-img").src === cImg?.img?.src,
    `${viewer.hidden} / ${document.getElementById("image-viewer-img").src}`,
  );
  document.getElementById("image-viewer-close").click();
  check("C7 关闭按钮收起 viewer", viewer.hidden === true);
  cDoc?.card.click();
  const panel = document.getElementById("attach-preview");
  const panelBody = document.getElementById("attach-preview-body");
  const panelTextOf = () =>
    (panelBody?.children ?? [])
      .map((c) => c.textContent || (c.children ?? []).map((cc) => cc.textContent ?? "").join(""))
      .join("\n");
  // 预览面板异步读文件（HEAD → GET → 写 pre）：轮询等夹具正文出现（最多 1s）
  for (let i = 0; i < 100 && !panelTextOf().includes("hello-attachment"); i += 1) await new Promise((r) => setTimeout(r, 10));
  check(
    "C8 点击文档卡 → 右侧预览面板可见并读到夹具正文（复用现有预览链路）",
    panel.hidden === false && panelTextOf().includes("hello-attachment"),
    `hidden=${panel.hidden} body=${JSON.stringify(panelTextOf().slice(0, 80))}`,
  );

  // ---------- D：纯图消息（text="" + attachments）卡片可见 ----------
  const [pureImage] = mb.historyToItems([
    { role: "user", text: "", ts: 4, attachments: [{ type: "image", name: "att-cross-thumb.png", path: FIX_PNG, mimeType: "image/png" }] },
  ]);
  state.items.push(pureImage);
  messages.appendItemEl(pureImage);
  const dCards = cardsOf(pureImage);
  const dImg = imageCardOf(pureImage);
  check(
    "D1 纯图消息：气泡正文为空、卡片容器可见（host.hidden=false）",
    pureImage.refs.attachCards?.hidden === false && String(pureImage.refs.bubble.textContent ?? "") === "",
    `hidden=${pureImage.refs.attachCards?.hidden} text=${JSON.stringify(pureImage.refs.bubble.textContent)}`,
  );
  check(
    "D2 纯图消息：1 张图片卡、img naturalWidth>0",
    dCards.length === 1 && Boolean(dImg?.img) && dImg.img.naturalWidth > 0,
    `${dCards.length} / ${dImg?.img?.naturalWidth}`,
  );
  check(
    "D3 纯图消息正文无 [附件] 注入",
    !pureImage.text.includes("[附件]") && !String(pureImage.refs.bubble.innerHTML ?? "").includes("[附件]"),
    JSON.stringify(pureImage.text),
  );

  // ---------- E：结构化 type=image 判图（扩展名不是图片也渲染缩略图） ----------
  const [binItem] = mb.historyToItems([
    { role: "user", text: "blob", ts: 5, attachments: [{ type: "image", name: "att-deadbeef.bin", path: FIX_BIN }] },
  ]);
  state.items.push(binItem);
  messages.appendItemEl(binItem);
  const eImg = imageCardOf(binItem);
  check(
    "E1 结构化 type=image 即使扩展名 .bin 也判图（is-image + <img> naturalWidth>0）",
    Boolean(eImg?.img) && eImg.cls.includes("is-image") && eImg.img.naturalWidth > 0,
    `${eImg?.cls} / ${eImg?.img?.src}`,
  );

  // ---------- F：乐观气泡带本地 image dataURL + doc path ----------
  const optText = `看图\n\n[附件] ${FIX_TXT}`;
  const optItem = echo.optimisticUserItem(optText, undefined, [
    { type: "image", name: "图片 1", src: PNG_DATA_URL, path: null },
    { type: "doc", name: "att-cross-note.txt", path: FIX_TXT },
  ]);
  state.items.length = 0;
  state.items.push(optItem);
  messages.appendItemEl(optItem);
  const fCards = cardsOf(optItem);
  const fImg = imageCardOf(optItem);
  const fDoc = docCardOf(optItem);
  check(
    "F1 乐观气泡带 2 张卡（本地 image dataURL + 文档 path）",
    optItem.attachments.length === 2 && fCards.length === 2,
    `${optItem.attachments.length}/${fCards.length}`,
  );
  check(
    "F2 本地图片卡 <img> 用 dataURL（发送瞬间就有缩略图）+ naturalWidth>0",
    fImg?.img?.src === PNG_DATA_URL && fImg.img.naturalWidth > 0,
    `${String(fImg?.img?.src).slice(0, 32)}… / ${fImg?.img?.naturalWidth}`,
  );
  check("F3 文档卡 title = 已上传路径、类型 is-text", fDoc?.card?.title === FIX_TXT && fDoc.cls.includes("is-text"), fDoc?.card?.title ?? "");
  check(
    "F4 乐观气泡正文（syncUserAttachments 返回）剥掉尾注：无 [附件] 显示",
    !String(optItem.refs.bubble.innerHTML ?? "").includes("[附件]") && att.mergeUserAttachments(optItem).text === "看图",
    JSON.stringify(att.mergeUserAttachments(optItem).text),
  );

  // ---------- G：回显 confirm 换服务端 path（不双气泡） ----------
  check(
    "G1 带附件的乐观气泡同文本回显仍 confirm（echo 判据不看附件）",
    echo.planUserEcho(state.items, { text: optText, ts: new Date().toISOString() }, { nowMs: Date.now() }).action === "confirm",
  );
  const serverAttachments = [
    { type: "image", name: "图片 1", path: FIX_PNG, mimeType: "image/png" },
    { type: "doc", name: "att-cross-note.txt", path: FIX_TXT },
  ];
  app.handleEvent({ type: "user_message", text: optText, ts: new Date().toISOString(), attachments: serverAttachments });
  const gCards = cardsOf(optItem);
  const gImg = imageCardOf(optItem);
  check("G2 confirm 后 items 仍 1 条（不双气泡）", state.items.length === 1 && optItem.pending === false, String(state.items.length));
  check(
    "G3 confirm：乐观气泡 attachments 换成服务端 path 清单（dataURL 被替换）",
    optItem.attachments.length === 2 &&
      optItem.attachments[0].path === FIX_PNG &&
      optItem.attachments.every((a) => !a.src),
    JSON.stringify(optItem.attachments.map((a) => ({ path: a.path, src: Boolean(a.src) }))),
  );
  check(
    "G4 confirm：卡片按新签名重建，<img> 从 dataURL 换成 /v1/files?path=服务端 path（naturalWidth>0）",
    gCards.length === 2 && gImg?.img?.src === fileHref(FIX_PNG) && gImg.img.naturalWidth > 0,
    `${gCards.length} / ${gImg?.img?.src}`,
  );

  // ---------- H：confirm 但服务端无 attachments ⇒ 保留本地附件（直到刷新） ----------
  state.items.length = 0;
  const opt2 = echo.optimisticUserItem("只带本地那张", undefined, [{ type: "image", name: "图片 1", src: PNG_DATA_URL, path: null }]);
  state.items.push(opt2);
  messages.appendItemEl(opt2);
  app.handleEvent({ type: "user_message", text: "只带本地那张", ts: new Date().toISOString(), attachments: [] });
  check(
    "H1 confirm 且服务端 attachments 为空：保留本地附件（dataURL 预览不丢）",
    state.items.length === 1 &&
      opt2.pending === false &&
      opt2.attachments.length === 1 &&
      opt2.attachments[0].src === PNG_DATA_URL &&
      imageCardOf(opt2)?.img?.src === PNG_DATA_URL,
    JSON.stringify({ pending: opt2.pending, att: opt2.attachments, src: imageCardOf(opt2)?.img?.src }),
  );

  // ---------- I：SSE 跨端/桌面写者的 user_message（无乐观气泡）带 attachments ----------
  state.items.length = 0;
  app.handleEvent({
    type: "user_message",
    text: "",
    ts: new Date().toISOString(),
    attachments: [{ type: "image", name: "remote.png", path: FIX_PNG, mimeType: "image/png" }],
  });
  const sseItem = state.items[state.items.length - 1];
  const iCards = cardsOf(sseItem);
  const iImg = imageCardOf(sseItem);
  check(
    "I1 SSE user_message（纯图 text=\"\" + attachments）→ 新增 item 带服务端 attachments",
    state.items.length === 1 && sseItem?.role === "user" && sseItem.text === "" && sseItem.attachments?.length === 1 && sseItem.attachments[0].path === FIX_PNG,
    JSON.stringify({ n: state.items.length, text: sseItem?.text, att: sseItem?.attachments }),
  );
  check(
    "I2 SSE 纯图消息：卡片可见、img naturalWidth>0、正文无 [附件]",
    sseItem?.refs?.attachCards?.hidden === false &&
      iCards.length === 1 &&
      iImg?.img?.naturalWidth > 0 &&
      !sseItem.text.includes("[附件]") &&
      !String(sseItem.refs.bubble.innerHTML ?? "").includes("[附件]"),
    `${iCards.length} / ${iImg?.img?.naturalWidth}`,
  );

  // ---------- J：行内编辑来源 = 尾注 ∪ target.attachments；提交回退为 [附件] path ----------
  // API 走默认 route（200 {}）；history 刷新空列表即可。
  const [ieTarget] = mb.historyToItems([
    { entryId: "e-ie", role: "user", text: "看这个", ts: 10, attachments: [{ type: "image", name: "att-cross-thumb.png", path: FIX_PNG }] },
  ]);
  state.items.length = 0;
  state.items.push(ieTarget);
  messages.appendItemEl(ieTarget);
  state.sessionId = "sess-att";
  state.streaming = false;
  const started = inlineEdit.startInlineEdit(ieTarget);
  const ta = findByClass(ieTarget.el, "inline-edit-input");
  const attachBox = findByClass(ieTarget.el, "inline-edit-attachments");
  check("J1 行内编辑：进入编辑框、正文=剥尾注后的正文（不把机器尾注写进 textarea）", started === true && ta?.value === "看这个", `${started} / ${JSON.stringify(ta?.value)}`);
  check(
    "J2 编辑框附件来源含结构化 target.attachments（1 张卡片，不是 0）",
    (attachBox?.children?.length ?? 0) === 1 && String(attachBox.children[0].className ?? "").includes("attach-chip"),
    String(attachBox?.children?.length ?? 0),
  );
  requests = [];
  await inlineEdit.submitInlineEdit();
  const commandReq = requests.find((r) => r.url.includes("/command"));
  const promptReq = requests.find((r) => r.url.includes("/prompt"));
  const commandBody = commandReq?.body ? JSON.parse(commandReq.body) : null;
  const promptBody = promptReq?.body ? JSON.parse(promptReq.body) : null;
  check("J3 提交先 /tree <entryId> 回滚（同会话）", commandReq?.url.includes("sess-att") === true && commandBody?.text === "/tree e-ie", JSON.stringify(commandBody));
  check(
    "J4 结构化图片（只有 path）以 [附件] path 尾注随文本发回、不重新内联视觉图片",
    promptBody?.text === `看这个\n\n[附件] ${FIX_PNG}` && !Object.prototype.hasOwnProperty.call(promptBody ?? {}, "images"),
    JSON.stringify(promptBody),
  );

  // ---------- K：AI 正文文件 chip 与附件卡片统一已鉴权链路（user-todo-20261221-r3 web-files-403） ----------
  const chipHtml = markdown.renderMarkdown(`汇报见 ${FIX_OUTSIDE}`);
  check(
    "K1 markdown file-chip 带 data-file-path/data-file-name 且 href 仍是 /v1/files?path=…&download=1",
    chipHtml.includes('class="file-chip"') &&
      chipHtml.includes(`data-file-path="${FIX_OUTSIDE}"`) &&
      chipHtml.includes('data-file-name="att-cross-outside.txt"') &&
      chipHtml.includes(`href="${fileHref(FIX_OUTSIDE)}&amp;download=1"`) &&
      !chipHtml.includes("target=\"_blank\""),
    chipHtml,
  );
  const fileChipEl = (p) => {
    const name = p.split("/").pop();
    const el = document.createElement("a");
    el.className = "file-chip";
    el.dataset.filePath = p;
    el.dataset.fileName = name;
    el.setAttribute("href", `${fileHref(p)}&download=1`);
    el.setAttribute("download", name);
    el.textContent = name;
    el.closest = (sel) => (sel === ".file-chip" ? el : null);
    return el;
  };
  /** 模拟左键：把 chip 作为事件目标送进 `#messages` 既有 click 委托（不新加监听）。 */
  const clickFileChip = async (p) => {
    const chip = fileChipEl(p);
    let prevented = false;
    const listeners = node("messages").listeners.click ?? [];
    await Promise.all(
      listeners.map((fn) => fn({ target: chip, preventDefault() { prevented = true; }, stopPropagation() {} })),
    );
    return { chip, prevented, listenerCount: listeners.length };
  };
  const waitFor = async (fn, tries = 120, ms = 20) => {
    for (let i = 0; i < tries; i += 1) {
      if (fn()) return true;
      await new Promise((r) => setTimeout(r, ms));
    }
    return Boolean(fn());
  };
  panel.hidden = true;
  panelBody.textContent = "";
  requests = [];
  const outsideClick = await clickFileChip(FIX_OUTSIDE);
  const needTokenText = i18n.t("attachment.needToken");
  const protectedPathText = i18n.t("attachment.protectedPath");
  const authGuidance = "pi-hub web";
  const outsideRed = await waitFor(() => panelTextOf().includes(protectedPathText));
  const outsideRequests = requests.filter((r) => r.url.startsWith("/v1/files"));
  check(
    "K2 file-chip 点 UPLOAD_DIR 外路径：拦截默认导航（不把浏览器甩到 403 页）",
    outsideClick.listenerCount > 0 && outsideClick.prevented === true,
    JSON.stringify({ prevented: outsideClick.prevented, listeners: outsideClick.listenerCount }),
  );
  check(
    "K3 file-chip 403（path_not_allowed）：已鉴权 HEAD 后读 error.code，面板提示受保护路径且不给误导性的授权指引，URL 不拼令牌",
    outsideRed === true &&
      panel.hidden === false &&
      panelTextOf().includes(protectedPathText) &&
      !panelTextOf().includes(authGuidance) &&
      !panelTextOf().includes(needTokenText) &&
      !panelTextOf().includes("HTTP 403") &&
      outsideRequests.some((r) => r.method === "HEAD" && r.url.startsWith(`${fileHref(FIX_OUTSIDE)}`)) &&
      outsideRequests.some((r) => r.method === "GET" && r.url.startsWith(`${fileHref(FIX_OUTSIDE)}`)) &&
      outsideRequests.every((r) => !/token|csrf|authorization|secret/i.test(decodeURIComponent(r.url))),
    JSON.stringify({ red: outsideRed, panelHidden: panel.hidden, requests: outsideRequests, text: panelTextOf() }),
  );
  document.getElementById("attach-preview-close").click();
  panel.hidden = true;
  panelBody.textContent = "";
  requests = [];
  const needTokenClick = await clickFileChip(FIX_NEED_TOKEN);
  const needTokenRed = await waitFor(() => panelTextOf().includes(needTokenText));
  check(
    "K3b file-chip 403（session_files_require_token）：面板提示需运维授权并给出 `pi-hub web` 授权指引",
    needTokenClick.prevented === true && needTokenRed === true && panelTextOf().includes(needTokenText) && panelTextOf().includes(authGuidance) && !panelTextOf().includes(protectedPathText),
    JSON.stringify({ red: needTokenRed, text: panelTextOf() }),
  );
  document.getElementById("attach-preview-close").click();
  panel.hidden = true;
  panelBody.textContent = "";
  requests = [];
  const legacyClick = await clickFileChip(FIX_LEGACY_403);
  const legacyRed = await waitFor(() => panelTextOf().includes(needTokenText));
  check(
    "K3c HEAD 403 无 body（老 mock/遗留服务端）：回退 needToken 文案（含 `pi-hub web` 指引）保持兼容",
    legacyClick.prevented === true && legacyRed === true && panelTextOf().includes(needTokenText) && panelTextOf().includes(authGuidance),
    JSON.stringify({ red: legacyRed, text: panelTextOf() }),
  );
  document.getElementById("attach-preview-close").click();
  panel.hidden = true;
  panelBody.textContent = "";
  requests = [];
  const uploadClick = await clickFileChip(FIX_TXT);
  const uploadRed = await waitFor(() => panelTextOf().includes("hello-attachment"));
  check(
    "K4 file-chip 点 UPLOAD_DIR 内路径：同一链路 HEAD+GET 真读到正文（不再走直链两套口径）",
    uploadClick.prevented === true &&
      uploadRed === true &&
      panel.hidden === false &&
      panelTextOf().includes("hello-attachment") &&
      requests.some((r) => r.method === "GET" && r.url === fileHref(FIX_TXT)),
    JSON.stringify({ prevented: uploadClick.prevented, red: uploadRed, text: panelTextOf() }),
  );
  document.getElementById("attach-preview-close").click();
  panel.hidden = true;
  panelBody.textContent = "";
  const imageViewer = document.getElementById("image-viewer");
  imageViewer.hidden = true;
  const imageClick = await clickFileChip(FIX_PNG);
  check(
    "K5 file-chip 图片仍走与附件卡一致的全屏查看器（download 同源链接不拼令牌）",
    imageClick.prevented === true &&
      imageViewer.hidden === false &&
      document.getElementById("image-viewer-img").src === fileHref(FIX_PNG) &&
      document.getElementById("image-viewer-download").href === `${fileHref(FIX_PNG)}&download=1`,
    JSON.stringify({ viewerHidden: imageViewer.hidden, src: document.getElementById("image-viewer-img").src }),
  );
  document.getElementById("image-viewer-close").click();
  imageViewer.hidden = true;

  return current;
}

// ---------- 阴控（--selftest）：临时副本改坏后同一套断言必红 ----------

function copyWeb() {
  const dir = path.join(tempDir("pi-hub-web-att-selftest-"), "web");
  fs.mkdirSync(dir, { recursive: true });
  const copyTree = (from, to) => {
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const src = path.join(from, entry.name);
      const dst = path.join(to, entry.name);
      if (entry.isDirectory()) {
        if (["dist", "scripts", "node_modules", ".git"].includes(entry.name)) continue;
        fs.mkdirSync(dst, { recursive: true });
        copyTree(src, dst);
      } else if (entry.name.endsWith(".js") || entry.name.endsWith(".mjs") || entry.name === "package.json") {
        fs.copyFileSync(src, dst);
      }
    }
  };
  copyTree(WEB, dir);
  return dir;
}

function patch(webRoot, rel, from, to) {
  const file = path.join(webRoot, rel);
  const src = fs.readFileSync(file, "utf8");
  if (!src.includes(from)) throw new Error(`selftest 变异没命中：${rel} 里找不到 ${JSON.stringify(from)}`);
  fs.writeFileSync(file, src.replace(from, to));
}

async function selftest() {
  current = [];
  const real = await runScenario(WEB);
  const realFails = failuresOf(real);
  console.log(`[selftest] 真实现：${real.length} 条断言，失败 ${realFails.length} 条`);
  if (realFails.length) {
    failures += 1;
    console.log(`FAIL [selftest] 真实现必须先全绿（否则阴性控制没有意义） — ${realFails.map((r) => r.name).join(" / ")}`);
    return;
  }
  const cases = [
    {
      name: "no-history-attachments",
      note: "不映射 m.attachments ⇒ 卡片 0 必红",
      mutate: (web) => patch(web, "model-blocks.js", "        attachments: Array.isArray(m.attachments) ? m.attachments : [],\n", ""),
    },
    {
      name: "no-dedup",
      note: "合并去重失效（同 path 双卡）⇒ 必红",
      mutate: (web) => patch(web, "attachments.js", "      if (seen.has(path)) return;", "      if (false) return;"),
    },
    {
      name: "attachments-in-text",
      note: "把 attachments 拼进正文 ⇒ 正文无 [附件] 断言必红",
      mutate: (web) =>
        patch(
          web,
          "model-blocks.js",
          '        text: custom ? (typeof m.text === "string" ? m.text : "") : (m.text ?? ""),',
          '        text: (custom ? (typeof m.text === "string" ? m.text : "") : (m.text ?? "")) + (Array.isArray(m.attachments) ? m.attachments.filter((a) => a?.path).map((a) => "\\n[附件] " + a.path).join("") : ""),',
        ),
    },
    {
      name: "no-type-image",
      note: "去掉 type===\"image\" 判图 ⇒ .bin 结构化图片卡必红",
      mutate: (web) =>
        patch(
          web,
          "attachments.js",
          '  return att?.type === "image" || attachmentKind(att?.path) === "image";',
          '  return attachmentKind(att?.path) === "image";',
        ),
    },
    {
      name: "confirm-keeps-local",
      note: "confirm 不替换服务端 path ⇒ 乐观气泡换 path 必红",
      mutate: (web) =>
        patch(web, "app.js", "        if (evAttachments.length) { item.attachments = evAttachments; messages.patchItem(item); }\n", ""),
    },
    {
      name: "file-chip-direct-navigation",
      note: "把 file chip 退回旧直链导航（不拦截/不走进已鉴权预览）⇒ K2~K5 file-chip 断言必红",
      expect: "file-chip",
      mutate: (web) =>
        patch(
          web,
          "message-bind.js",
          '    const chip = event.target?.closest?.(".file-chip");\n    if (chip) {',
          '    const chip = null;\n    if (false) {',
        ),
    },
    {
      name: "403-code-classification",
      note: "把 403 path_not_allowed 退回 needToken（不区分 error.code）⇒ K3 必红",
      expect: "K3 file-chip 403（path_not_allowed）",
      mutate: (web) =>
        patch(
          web,
          "attachments.js",
          'code === "path_not_allowed" ? "attachment.protectedPath" : "attachment.needToken"',
          'code === "path_not_allowed" ? "attachment.needToken" : "attachment.needToken"',
        ),
    },
    {
      name: "403-empty-body-fallback",
      note: "去掉无 code/空 body 回退 needToken（全用 protectedPath）⇒ K3b/K3c 必红",
      expect: "K3c",
      mutate: (web) =>
        patch(
          web,
          "attachments.js",
          'code === "path_not_allowed" ? "attachment.protectedPath" : "attachment.needToken"',
          'code === "path_not_allowed" ? "attachment.protectedPath" : "attachment.protectedPath"',
        ),
    },
    {
      name: "old-copy-needToken-no-guidance",
      note: "needToken 退回旧文案（无 pi-hub web 授权指引）⇒ K3b/K3c 必红",
      expect: "K3b",
      mutate: (web) =>
        patch(
          web,
          "i18n.en.js",
          '"attachment.needToken": "This path requires operator authorization: run `pi-hub web` on the host and reopen the browser to authorize (local loopback is authorized by default)."',
          '"attachment.needToken": "This path needs a device token; it cannot be previewed or downloaded in the browser."',
        ),
    },
    {
      name: "protectedPath-misleading-guidance",
      note: "protectedPath 带上误导性的 `pi-hub web` 授权指引（敏感清单重跑授权也没用）⇒ K3 必红",
      expect: "K3 file-chip 403（path_not_allowed）",
      mutate: (web) =>
        patch(
          web,
          "i18n.en.js",
          '"attachment.protectedPath": "This protected path (config/credential directory) can\'t be previewed or downloaded from the web."',
          '"attachment.protectedPath": "This protected path (config/credential directory) can\'t be previewed or downloaded from the web; to view other attachments, run `pi-hub web` on the host and reopen the browser to authorize (local loopback is authorized by default)."',
        ),
    },
  ];
  for (const c of cases) {
    const web = copyWeb();
    c.mutate(web);
    current = [];
    const results = await runScenario(web);
    const red = failuresOf(results);
    const ok = c.expect ? red.some((r) => r.name.includes(c.expect)) : red.length > 0;
    if (!ok) failures += 1;
    console.log(`${ok ? "PASS" : "FAIL"} [阴对${c.name}] ${c.note}（${red.length} 条红：${red.map((r) => r.name).join(" / ") || "一条都没红"}）`);
  }
}

// ---------- 主流程 ----------

function report(results) {
  for (const r of results) {
    if (!r.ok) failures += 1;
    console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
  }
  const total = results.length;
  const bad = failuresOf(results).length;
  console.log(`\nweb-attachments-cross: ${total} 条断言，失败 ${bad} 条`);
}

if (SELFTEST) {
  await selftest();
} else {
  current = [];
  const results = await runScenario(WEB);
  report(results);
}

fixtureServer.close();
console.log(failures === 0 ? "WEB-ATTACHMENTS-CROSS: OK" : `WEB-ATTACHMENTS-CROSS: ${failures} FAIL`);
process.exit(failures ? 1 : 0);
