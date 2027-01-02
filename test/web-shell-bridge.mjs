#!/usr/bin/env node
/**
 * 薄壳桥 web 侧消费（maintenance-slim-r2 T7 切换前置 / D10 车道 B）纯 Node 单测（无浏览器）：
 *   - `platform-shell.js`：无桥（浏览器直连）全部入口回 null/false 且不抛；有桥按 `PiHubNative` 转发
 *     （secretRead/Write、tlsPins/setTlsPins、speak/stopSpeak、shareText/shareMarkdown/shareFile、
 *     setSecureScreen、takePendingShare、setWebTheme）；老壳缺方法（typeof 能力探测）按无桥回退；桥抛异常不冒泡；
 *   - `shellBindIncomingShare`：shim 后到（`pihub:shell-ready` 事件）挂 `onShareIncoming`；
 *     未挂上前排队的 pendingShare 经 `takePendingShare()` 排空；
 *   - `platform-share.js`：薄壳桥在 `canShareFiles` 为 true；`shareFile` 把 Blob 转 base64 交桥、
 *     桥回 false 时返回 false；`shareMarkdownText` 无桥 null / 有桥 true|false；`shareText`；
 *   - `net.js#markAuthed/wasAuthed`：薄壳里登录态标记走 Keystore（键 `pihub.<host>.authed`，空串=删），
 *     无桥回退 sessionStorage（原行为）；
 *   - `shell-secure.js#refreshSecureScreen`：登录页 / 设置弹层可见 ⇒ true，否则 false；
 *   - `shell-share-in.js`：外部分享入落当前 composer 草稿（追加不覆盖、不自动发送）、同一次投递去重；
 *   - `style.css` 不变量：`env(safe-area-inset-*)` 只出现在 `--safe-*` 默认定义或 `var(--safe-*, env(...))` 兜底里。
 *
 * 用法：node test/web-shell-bridge.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = process.env.PI_HUB_WEB_REPO ? path.resolve(process.env.PI_HUB_WEB_REPO) : path.join(HERE, "..", "packages", "web");
const load = (name) => import(pathToFileURL(path.join(WEB, name)).href);

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

// ---------- 假 window / document / location 装配（模块均在调用期读全局，不动模块缓存）----------

const listeners = new Map();
/** 装一个假 window：`native` = 假 PiHubNative（null = 浏览器直连无桥），`shell` = 假 PiHubShell 垫片。 */
function installWindow({ native = null, shell = null } = {}) {
  listeners.clear();
  globalThis.window = {
    PiHubNative: native,
    PiHubShell: shell,
    innerHeight: 800,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      for (const fn of [...(listeners.get(ev?.type ?? "") ?? [])]) fn(ev);
      return true;
    },
  };
}

/** 触发 `pihub:shell-ready`（shell-shim 注入完派发）。 */
function fireShellReady() {
  globalThis.window.dispatchEvent({ type: "pihub:shell-ready" });
}

function installDocument(elements = {}) {
  globalThis.document = {
    getElementById: (id) => elements[id] ?? null,
  };
}

function fakeElement(extra = {}) {
  return { hidden: true, textContent: "", value: "", disabled: false, style: {}, scrollHeight: 40, ...extra };
}

function makeNative(overrides = {}) {
  const calls = [];
  const record = (value) => (...args) => {
    calls.push({ name: record.name, args });
    return typeof value === "function" ? value(...args) : value;
  };
  const methods = [
    "platformTag",
    "sdkInt",
    "languageTags",
    "systemTheme",
    "setWebTheme",
    "secretRead",
    "secretWrite",
    "tlsPins",
    "setTlsPins",
    "insets",
    "shareText",
    "shareMarkdown",
    "shareFile",
    "speak",
    "stopSpeak",
    "takePendingShare",
    "setFullscreen",
    "setSecureScreen",
  ];
  const native = {};
  for (const name of methods) {
    const impl = overrides[name];
    native[name] = (...args) => {
      calls.push({ name, args });
      return typeof impl === "function" ? impl(...args) : undefined;
    };
  }
  native.calls = calls;
  native.drop = (name) => delete native[name];
  return native;
}

// ---------- platform-shell.js ----------

const shell = await load("platform-shell.js");

installWindow({ native: null });
check(
  "无桥（浏览器直连）：全部入口回 null/false 且不抛",
  shell.shellHasBridge() === false &&
    shell.shellHasMethod("secretRead") === false &&
    shell.shellSecretRead("k") === null &&
    shell.shellSecretWrite("k", "v") === false &&
    shell.shellTlsPins("h") === null &&
    shell.shellSetTlsPins("h", "x") === false &&
    shell.shellSpeak("hi") === false &&
    shell.shellStopSpeak() === false &&
    shell.shellShareText("t", "title") === false &&
    shell.shellShareMarkdown("a.md", "# a") === false &&
    shell.shellShareFile("a.png", "image/png", "AAAA") === false &&
    shell.shellSetSecureScreen(true) === false &&
    shell.shellTakePendingShare() === null &&
    shell.shellSystemTheme() === null &&
    shell.shellSetWebTheme("light") === false &&
    shell.shellSetWebTheme("auto") === false &&
    typeof shell.shellBindIncomingShare(() => {}) === "function",
);

const native = makeNative({
  secretRead: (key) => (key === "pihub.h.authed" ? "1" : ""),
  systemTheme: () => "dark",
  tlsPins: () => "sha256/AAAA",
  shareMarkdown: () => true,
  shareFile: () => true,
  setTlsPins: () => undefined,
  takePendingShare: () => JSON.stringify({ text: "from-native", subject: "" }),
});
installWindow({ native });
check(
  "有桥：secret/tls/speak/share/secure 全部转发到 PiHubNative",
  shell.shellHasBridge() === true &&
    shell.shellSecretRead("pihub.h.authed") === "1" &&
    shell.shellSecretRead("missing") === "" &&
    shell.shellSecretWrite("pihub.h.authed", "") === true &&
    shell.shellTlsPins("h") === "sha256/AAAA" &&
    shell.shellSetTlsPins("h", "sha256/AAAA") === true &&
    shell.shellSpeak("hi") === true &&
    shell.shellStopSpeak() === true &&
    shell.shellShareText("t", "title") === true &&
    shell.shellShareMarkdown("a.md", "# a") === true &&
    shell.shellShareFile("a.png", "image/png", "AAAA") === true &&
    shell.shellSetSecureScreen(true) === true &&
    shell.shellSystemTheme() === "dark" &&
    shell.shellSetWebTheme("light") === true &&
    shell.shellSetWebTheme("dark") === true &&
    shell.shellSetWebTheme("auto") === true &&
    shell.shellSetWebTheme("bogus") === true,
);
check(
  "桥调用参数原样透传（含 setSecureScreen 布尔）",
  native.calls.some((c) => c.name === "secretWrite" && c.args[0] === "pihub.h.authed" && c.args[1] === "") &&
    native.calls.some((c) => c.name === "setTlsPins" && c.args[0] === "h" && c.args[1] === "sha256/AAAA") &&
    native.calls.some((c) => c.name === "shareFile" && c.args[0] === "a.png" && c.args[1] === "image/png" && c.args[2] === "AAAA") &&
    native.calls.some((c) => c.name === "setSecureScreen" && c.args[0] === true) &&
    native.calls.some((c) => c.name === "setWebTheme" && c.args[0] === "light") &&
    native.calls.some((c) => c.name === "setWebTheme" && c.args[0] === "dark") &&
    native.calls.some((c) => c.name === "setWebTheme" && c.args[0] === "auto"),
);
check(
  "shellSetWebTheme：合法模式透传，坏值归一为 auto（任务板式主题同步）",
  (() => {
    native.calls.length = 0;
    const ok = shell.shellSetWebTheme("light") && shell.shellSetWebTheme("dark") && shell.shellSetWebTheme("sepia");
    const args = native.calls.filter((c) => c.name === "setWebTheme").map((c) => c.args[0]);
    return ok && JSON.stringify(args) === JSON.stringify(["light", "dark", "auto"]);
  })(),
);
check("原生 takePendingShare() 兜底返回解析后的对象", shell.shellTakePendingShare()?.text === "from-native");

const oldShellNative = makeNative({ secretRead: () => "v" });
oldShellNative.drop("shareFile");
oldShellNative.drop("setSecureScreen");
oldShellNative.drop("setWebTheme");
installWindow({ native: oldShellNative });
check(
  "老壳缺方法（typeof 能力探测）：缺 shareFile/setSecureScreen/setWebTheme 按无桥回退，其余照常",
  shell.shellHasMethod("shareFile") === false &&
    shell.shellShareFile("a.png", "image/png", "AAAA") === false &&
    shell.shellSetSecureScreen(true) === false &&
    shell.shellSetWebTheme("dark") === false &&
    shell.shellSecretRead("k") === "v",
);

const throwing = makeNative({
  secretRead: () => {
    throw new Error("bridge boom");
  },
  tlsPins: () => {
    throw new Error("bridge boom");
  },
  setWebTheme: () => {
    throw new Error("bridge boom");
  },
});
installWindow({ native: throwing });
check(
  "桥抛异常不冒泡：读类回 null / 写类回 false",
  shell.shellSecretRead("k") === null && shell.shellTlsPins("h") === null && shell.shellSecretWrite("k", "1") === true &&
    shell.shellSetWebTheme("dark") === false,
);

// ---------- shellBindIncomingShare：shell-ready 竞态 + pending 排空 ----------

{
  const delivered = [];
  // shim 后到：注册时 window 上还没有 PiHubShell，事件到了才挂上并排空 pendingShares。
  installWindow({ native: null, shell: null });
  const off = shell.shellBindIncomingShare((payload) => delivered.push(payload));
  check("shim 未就绪时注册不抛且尚未收到分享", delivered.length === 0);
  const pending = [{ text: "queued-before-ready", subject: "s" }];
  globalThis.window.PiHubShell = {
    onShareIncoming: null,
    takePendingShare() {
      return pending.length ? pending.shift() : null;
    },
  };
  fireShellReady();
  check(
    "pihub:shell-ready 到达后挂上 onShareIncoming 并排空 pendingShare",
    typeof globalThis.window.PiHubShell.onShareIncoming === "function" &&
      delivered.length === 1 &&
      delivered[0].text === "queued-before-ready" &&
      pending.length === 0,
  );
  globalThis.window.PiHubShell.onShareIncoming({ text: "live-push", subject: "" });
  check("回调挂上后 shim 的实时推送直达 handler", delivered.length === 2 && delivered[1].text === "live-push");
  off();
}

// ---------- platform-share.js ----------

{
  const share = await load("platform-share.js");
  // 无桥 + 无 navigator.share：canShareFiles false、markdown 无桥返回 null
  installWindow({ native: null });
  delete globalThis.navigator;
  check(
    "无桥无 Web Share：canShareFiles false / hasShellShareFile false / shareMarkdownText null / shareText false",
    share.canShareFiles([{ name: "a.png", type: "image/png" }]) === false &&
      share.hasShellShareFile() === false &&
      share.shareMarkdownText("a.md", "# a") === null &&
      share.shareText("hello", "t") === false,
  );
  check(
    "E-T7-3 常量出口：MAX_SHARE_FILE_BYTES=8MiB、ALLOWED_SHARE_MIMES 七项",
    share.MAX_SHARE_FILE_BYTES === 8 * 1024 * 1024 &&
      JSON.stringify([...share.ALLOWED_SHARE_MIMES].sort()) ===
        JSON.stringify(["application/pdf", "image/jpeg", "image/png", "image/webp", "text/html", "text/markdown", "text/plain"]),
  );

  installWindow({ native: makeNative({ shareFile: () => true, shareMarkdown: () => true, shareText: () => undefined }) });
  check(
    "薄壳桥在：canShareFiles([file]) / hasShellShareFile true（走桥不论 Web Share）",
    share.canShareFiles([{ name: "a.png", type: "image/png" }]) === true && share.hasShellShareFile() === true,
  );
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const blob = {
    name: "card.png",
    type: "image/png",
    size: pngBytes.length,
    arrayBuffer: async () => pngBytes.buffer,
  };
  const expectedBase64 = Buffer.from(pngBytes).toString("base64");
  const okShared = await share.shareFile(blob, "分享图片");
  const fileCall = globalThis.window.PiHubNative.calls.filter((c) => c.name === "shareFile").pop();
  check(
    "shareFile：Blob → base64 交桥（filename/mime/base64 全对），成功回 {ok:true}",
    okShared?.ok === true && fileCall.args[0] === "card.png" && fileCall.args[1] === "image/png" && fileCall.args[2] === expectedBase64,
  );
  check(
    "shareMarkdownText 有桥回桥结果；shareText 有桥走 shareText（保留桥 + 无 web 入口注释）",
    share.shareMarkdownText("a.md", "# a") === true &&
      share.shareText("hello", "t") === true &&
      fs.readFileSync(path.join(WEB, "platform-share.js"), "utf8").includes("暂无业务调用方"),
  );

  // E-T7-3 前置预检：超 8MB / MIME 不在白名单 ⇒ 带 reason 失败，且不做 base64 / 不调桥
  let arrayBufferCalled = 0;
  const maybeBig = {
    name: "big.html",
    type: "text/html; charset=utf-8",
    size: share.MAX_SHARE_FILE_BYTES + 1,
    arrayBuffer: async () => {
      arrayBufferCalled += 1;
      return pngBytes.buffer;
    },
  };
  const tooBig = await share.shareFile(maybeBig, "t");
  const badMime = await share.shareFile({ name: "x.js", type: "application/javascript", size: 4, arrayBuffer: async () => pngBytes.buffer }, "t");
  check(
    "E-T7-3 预检：超 8MB → {ok:false,reason:'too_large'}（不读 blob 不调桥）；非白名单 MIME → 'unsupported_type'",
    tooBig?.ok === false &&
      tooBig.reason === "too_large" &&
      badMime?.ok === false &&
      badMime.reason === "unsupported_type" &&
      arrayBufferCalled === 0 &&
      !globalThis.window.PiHubNative.calls.some((c) => c.name === "shareFile" && c.args[0] === "big.html"),
  );
  const charsetBlob = { name: "s.html", type: "text/html; charset=utf-8", size: pngBytes.length, arrayBuffer: async () => pngBytes.buffer };
  const charsetOk = await share.shareFile(charsetBlob, "t");
  const charsetCall = globalThis.window.PiHubNative.calls.filter((c) => c.name === "shareFile").pop();
  check(
    "E-T7-3 MIME 归一：去 ;charset 并小写后命中白名单，桥收到归一 MIME",
    charsetOk?.ok === true && charsetCall.args[1] === "text/html",
  );
  const unreadable = await share.shareFile(
    { name: "r.png", type: "image/png", size: 4, arrayBuffer: async () => { throw new Error("boom"); } },
    "t",
  );
  check("shareFile：blob 读不出回 {ok:false,reason:'read_failed'}", unreadable?.ok === false && unreadable.reason === "read_failed");
  check(
    "shareFailureKey：reason → i18n 键（调用方给可见报错）",
    share.shareFailureKey("too_large") === "shell.shareTooLarge" &&
      share.shareFailureKey("unsupported_type") === "shell.shareUnsupportedType" &&
      share.shareFailureKey("bridge_rejected") === "shell.shareBridgeFailed" &&
      share.shareFailureKey("read_failed") === "shell.shareBridgeFailed",
  );

  installWindow({ native: makeNative({ shareFile: () => false, shareMarkdown: () => false }) });
  const rejected = await share.shareFile(blob, "分享图片");
  check(
    "桥返回 false（落盘失败等）：shareFile 回 {ok:false,reason:'bridge_rejected'}、shareMarkdownText 回 false",
    rejected?.ok === false && rejected.reason === "bridge_rejected" && share.shareMarkdownText("a.md", "# a") === false,
  );

  installWindow({ native: null });
  globalThis.navigator = {
    canShare: () => true,
    share: async () => undefined,
  };
  check(
    "无桥回退 Web Share：canShareFiles / shareFile 走 navigator.share（浏览器行为不变，不预检 size/MIME）",
    share.canShareFiles([{ name: "any.bin", type: "application/octet-stream", size: 1 }]) === true &&
      (await share.shareFile(blob, "t"))?.ok === true,
  );
  delete globalThis.navigator;
}

// ---------- E-T7-3 一致性：web 分享白名单/上限 vs 壳侧 ShareOut.kt（壳目录缺席 SKIP） ----------

{
  const shareOutPath = path.join(HERE, "..", "..", "pi-hub-android", "shell", "app", "src", "main", "java", "dev", "pi", "hub", "shell", "ShareOut.kt");
  if (!fs.existsSync(shareOutPath)) {
    console.log("SKIP ShareOut.kt 缺席（跨仓一致性测试跳过，不阻断）");
  } else {
    const share = await load("platform-share.js");
    const src = fs.readFileSync(shareOutPath, "utf8");
    const bytesExpr = /MAX_SHARE_FILE_BYTES\s*:\s*Int\s*=\s*([0-9*\s]+)/.exec(src)?.[1] ?? "";
    const ktBytes = bytesExpr.split("*").map((s) => Number(s.trim())).reduce((a, b) => a * b, 1);
    const mimesBlock = /ALLOWED_SHARE_MIMES[^=]*=\s*setOf\(([\s\S]*?)\)/.exec(src)?.[1] ?? "";
    const ktMimes = [...mimesBlock.matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
    check(
      "E-T7-3 一致性：web MAX_SHARE_FILE_BYTES / ALLOWED_SHARE_MIMES 与壳侧 ShareOut.kt 逐项一致",
      Number.isFinite(ktBytes) &&
        ktBytes === share.MAX_SHARE_FILE_BYTES &&
        JSON.stringify(ktMimes) === JSON.stringify([...share.ALLOWED_SHARE_MIMES].sort()),
      `kt=${ktBytes} web=${share.MAX_SHARE_FILE_BYTES} mimes=${ktMimes.join(",")}`,
    );
  }
}

// ---------- net.js：markAuthed / wasAuthed（Keystore 优先 + sessionStorage 回退）----------

{
  globalThis.location = { host: "hub.example.test:6768" };
  const secrets = new Map();
  const nativeNet = makeNative({
    secretRead: (key) => secrets.get(key) ?? "",
    secretWrite: (key, value) => {
      if (value === "") secrets.delete(key);
      else secrets.set(key, value);
    },
  });
  installWindow({ native: nativeNet });
  const store = new Map();
  globalThis.sessionStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k),
  };
  const net = await load("net.js");
  net.markAuthed(true);
  const markedInKeystore = secrets.get("pihub.hub.example.test:6768.authed") === "1" && net.wasAuthed() === true;
  net.markAuthed(false);
  check(
    "薄壳：登录态标记写 Keystore（键 pihub.<host>.authed）→ 空串删键；sessionStorage 不落第二份",
    markedInKeystore && !secrets.has("pihub.hub.example.test:6768.authed") && net.wasAuthed() === false && store.size === 0,
  );

  installWindow({ native: null });
  store.clear();
  net.markAuthed(true);
  check(
    "无桥回退 sessionStorage：pihub.authed=1，wasAuthed true",
    store.get("pihub.authed") === "1" && net.wasAuthed() === true,
  );
  net.markAuthed(false);
  check("无桥 markAuthed(false) 清 sessionStorage", !store.has("pihub.authed") && net.wasAuthed() === false);
}

// ---------- shell-secure.js：按页防截屏判定 ----------

{
  const secureCalls = [];
  installWindow({
    native: makeNative({
      setSecureScreen: (enabled) => {
        secureCalls.push(enabled);
      },
    }),
  });
  const secure = await load("shell-secure.js");
  const elements = {
    login: fakeElement({ hidden: true }),
    settings: fakeElement({ hidden: true }),
    "ui-requests": fakeElement({ hidden: true, dataset: { sensitive: "0" } }),
  };
  installDocument(elements);

  secure.refreshSecureScreen();
  elements.login.hidden = false;
  secure.refreshSecureScreen();
  elements.login.hidden = true;
  secure.refreshSecureScreen();
  elements.settings.hidden = false;
  secure.refreshSecureScreen();
  elements.settings.hidden = true;
  secure.refreshSecureScreen();
  elements["ui-requests"].hidden = false;
  elements["ui-requests"].dataset.sensitive = "1";
  secure.refreshSecureScreen();
  elements["ui-requests"].dataset.sensitive = "0";
  secure.refreshSecureScreen();
  elements["ui-requests"].hidden = true;
  secure.refreshSecureScreen();
  check(
    "refreshSecureScreen：会话页 false / 登录页 true / 设置弹层 true / ui_request 掩码密码框 true / 关闭后 false",
    JSON.stringify(secureCalls) === JSON.stringify([false, true, false, true, false, true, false, false]),
    JSON.stringify(secureCalls),
  );

  installWindow({ native: null });
  installDocument(elements);
  const threw = (() => {
    try {
      secure.refreshSecureScreen();
      return false;
    } catch {
      return true;
    }
  })();
  check("无桥时 refreshSecureScreen 是 no-op（不抛）", threw === false);
}

// ---------- shell-share-in.js：外部分享入落当前草稿 ----------

{
  const prompt = fakeElement({ hidden: false });
  const toastBox = fakeElement({ hidden: true });
  installDocument({ prompt, toast: toastBox });
  const delivered = [];
  const pending = [];
  installWindow({
    native: makeNative({ takePendingShare: () => "" }),
    shell: {
      onShareIncoming: null,
      takePendingShare: () => (pending.length ? pending.shift() : null),
    },
  });
  const state = await load("state.js");
  const shareIn = await load("shell-share-in.js");
  state.state.draftKey = "s1";
  prompt.value = "already typed";
  shareIn.bindShareIncoming();
  check("bindShareIncoming 挂上 shim 的 onShareIncoming", typeof globalThis.window.PiHubShell.onShareIncoming === "function");
  globalThis.window.PiHubShell.onShareIncoming({ text: "  shared text  ", subject: "sub" });
  check(
    "分享文本追加进当前草稿（保留已有文字、不覆盖、不自动发送）并提示",
    prompt.value === "already typed\nshared text" &&
      state.state.draftsByKey.get("s1") === "already typed\nshared text" &&
      toastBox.hidden === false &&
      toastBox.textContent.length > 0,
  );
  const afterFirst = prompt.value;
  globalThis.window.PiHubShell.onShareIncoming({ text: "shared text", subject: "sub" });
  check("同一次投递去重（去重窗口内不重复追加）", prompt.value === afterFirst);
  globalThis.window.PiHubShell.onShareIncoming({ text: "   ", subject: "" });
  check("空文本分享直接忽略", prompt.value === afterFirst);
  delivered.length = 0;
  shareIn.bindShareIncoming(); // 绑定幂等（重复调用不炸、不重复落字）
  check("重复 bindShareIncoming 幂等", prompt.value === afterFirst && delivered.length === 0);
}

// ---------- shell-tls-pin.js：按现有设置存储（localStorage pihub.tlsPins）+ 启动同步给薄壳 ----------

{
  const ls = new Map();
  globalThis.localStorage = {
    getItem: (k) => (ls.has(k) ? ls.get(k) : null),
    setItem: (k, v) => ls.set(k, v),
    removeItem: (k) => ls.delete(k),
  };
  const pinCalls = [];
  const shellPinsStore = new Map();
  installWindow({
    native: makeNative({
      setTlsPins: (host, csv) => {
        pinCalls.push([host, csv]);
        if (csv) shellPinsStore.set(host, csv);
        else shellPinsStore.delete(host);
      },
      tlsPins: (host) => shellPinsStore.get(host) ?? "",
    }),
  });
  const tlsPin = await load("shell-tls-pin.js");

  check("normalizePinList：trim / 去空 / 去重", JSON.stringify(tlsPin.normalizePinList(" a , ,b,a ")) === JSON.stringify(["a", "b"]));

  const saved = tlsPin.setHostTlsPins("Hub.Example.test:6768", "sha256/AAA, sha256/BBB");
  const storedMap = JSON.parse(ls.get("pihub.tlsPins") ?? "{}");
  check(
    "setHostTlsPins：落现有设置存储（host 归一化）+ 推送薄壳 setTlsPins + 读回壳侧现值",
    saved?.host === "hub.example.test:6768" &&
      saved.shellSynced === true &&
      saved.shellPins === "sha256/AAA,sha256/BBB" &&
      JSON.stringify(storedMap["hub.example.test:6768"]) === JSON.stringify(["sha256/AAA", "sha256/BBB"]) &&
      pinCalls.some(([h, csv]) => h === "hub.example.test:6768" && csv === "sha256/AAA,sha256/BBB"),
  );
  check(
    "tlsPinsFor / syncTlsPinsToShell：读存储列表 + boot 时把已登记主机的 pin 推给薄壳",
    JSON.stringify(tlsPin.tlsPinsFor("HUB.example.test:6768")) === JSON.stringify(["sha256/AAA", "sha256/BBB"]) &&
      tlsPin.syncTlsPinsToShell() === true &&
      pinCalls.some(([h, csv]) => h === "hub.example.test:6768" && csv === "sha256/AAA,sha256/BBB"),
  );
  const cleared = tlsPin.setHostTlsPins("hub.example.test:6768", "");
  check(
    "setHostTlsPins 空列表 = 清空（存储键删掉 + 推空 CSV 给壳）",
    cleared.shellSynced === true && !(ls.get("pihub.tlsPins") ?? "").includes("hub.example.test:6768") && tlsPin.tlsPinsFor("hub.example.test:6768").length === 0,
  );

  installWindow({ native: null });
  const browserOnly = tlsPin.setHostTlsPins("h2", "sha256/CCC");
  check(
    "无桥（浏览器直连）：pin 只落设置存储、shellSynced=false / shellPins=null，sync 静默忽略",
    browserOnly?.shellSynced === false &&
      browserOnly?.shellPins === null &&
      JSON.stringify(tlsPin.tlsPinsFor("h2")) === JSON.stringify(["sha256/CCC"]) &&
      tlsPin.syncTlsPinsToShell() === false,
  );
}

// ---------- E-T7-1 TLS pin 设置行：零新增 A12 锚点（form submit / input change / focus），清空即删 pin ----------

{
  const ls = new Map();
  globalThis.localStorage = {
    getItem: (k) => (ls.has(k) ? ls.get(k) : null),
    setItem: (k, v) => ls.set(k, v),
    removeItem: (k) => ls.delete(k),
  };
  globalThis.location = { host: "Hub.Example.test:6768" };
  const pinCalls = [];
  const shellPinsStore = new Map();
  installWindow({
    native: makeNative({
      setTlsPins: (host, csv) => {
        pinCalls.push([host, csv]);
        if (csv) shellPinsStore.set(host, csv);
        else shellPinsStore.delete(host);
      },
      tlsPins: (host) => shellPinsStore.get(host) ?? "",
    }),
  });
  const eventEl = (extra = {}) => {
    const handlers = {};
    return {
      hidden: true,
      textContent: "",
      value: "",
      style: {},
      handlers,
      addEventListener(type, fn) {
        (handlers[type] ??= []).push(fn);
      },
      fire(type, ev = {}) {
        for (const fn of handlers[type] ?? []) fn({ preventDefault() {}, ...ev });
      },
      ...extra,
    };
  };
  const form = eventEl();
  const input = eventEl();
  const hint = eventEl();
  const toastBox = eventEl();
  installDocument({ "settings-tlspin-form": form, "settings-tlspin-input": input, "settings-tlspin-hint": hint, toast: toastBox });
  const tlsPin = await load("shell-tls-pin.js");
  tlsPin.bindTlsPinSettings();

  const zh = await load("i18n.zh-CN.js");
  const en = await load("i18n.en.js");
  check(
    "E-T7-1 文案双写：写清只对配了 pin 的 host 生效、系统 CA 无第二道钉子（D15，不写「等价」），hint 带当前 host",
    zh.ZH_CN["shell.tlsPinHint"].includes("第二道钉子") &&
      !zh.ZH_CN["shell.tlsPinHint"].includes("等价") &&
      zh.ZH_CN["shell.tlsPinHint"].includes("{host}") &&
      en.EN["shell.tlsPinHint"].includes("no second pin") &&
      en.EN["shell.tlsPinHint"].includes("{host}") &&
      hint.textContent.includes("hub.example.test:6768") &&
      typeof zh.ZH_CN["shell.tlsPinCleared"] === "string" &&
      typeof en.EN["shell.tlsPinCleared"] === "string",
  );

  input.value = "sha256/AAA, sha256/BBB";
  form.fire("submit");
  const stored = JSON.parse(ls.get("pihub.tlsPins") ?? "{}");
  check(
    "E-T7-1 form submit 保存 pin：host 归一 + 落存储 + 推壳 setTlsPins + 可见 toast",
    JSON.stringify(stored["hub.example.test:6768"]) === JSON.stringify(["sha256/AAA", "sha256/BBB"]) &&
      pinCalls.some(([h, csv]) => h === "hub.example.test:6768" && csv === "sha256/AAA,sha256/BBB") &&
      toastBox.hidden === false &&
      toastBox.textContent.length > 0 &&
      input.value === "sha256/AAA, sha256/BBB",
  );
  input.value = "";
  input.fire("focus");
  check("E-T7-1 input focus 从存储回填当前 host 的 pin", input.value === "sha256/AAA, sha256/BBB");
  input.value = "";
  input.fire("change");
  check(
    "E-T7-1 清空入口：清空后 change 保存即删除 pin（存储删键 + 推空 CSV 给壳，防 pin 配错 fail-closed 自锁）",
    !("hub.example.test:6768" in JSON.parse(ls.get("pihub.tlsPins") ?? "{}")) &&
      pinCalls.some(([h, csv]) => h === "hub.example.test:6768" && csv === "") &&
      tlsPin.tlsPinsFor("hub.example.test:6768").length === 0 &&
      input.value === "",
  );

  const html = fs.readFileSync(path.join(WEB, "index.html"), "utf8");
  const start = html.indexOf('id="settings-tlspin-form"');
  const block = start > 0 ? html.slice(start, html.indexOf("</details>", start)) : "";
  const tlsSrc = fs.readFileSync(path.join(WEB, "shell-tls-pin.js"), "utf8");
  check(
    "E-T7-1 零新增 A12 锚点：设置行无 <button>/id=\"btn-\"，接线只用 submit/change/focus（无 click）",
    start > 0 &&
      !/<button\b/.test(block) &&
      !block.includes('id="btn-') &&
      tlsSrc.includes('form.addEventListener("submit"') &&
      tlsSrc.includes('input.addEventListener("change"') &&
      !/addEventListener\(\s*["']click["']/.test(tlsSrc),
  );
}

// ---------- E-T7-2 TTS 播完回调：壳 evaluateJavascript → shim _onSpeakDone → platform-shell.shellOnSpeakDone → dialogs 复位 ----------

{
  installWindow({ native: null, shell: null });
  const offNoBridge = shell.shellOnSpeakDone(() => {
    throw new Error("should not run");
  });
  check("E-T7-2 shellOnSpeakDone 无桥是 no-op（返回取消函数，不抛）", typeof offNoBridge === "function");
  offNoBridge();

  let doneCalls = 0;
  const offLate = shell.shellOnSpeakDone(() => {
    doneCalls += 1;
  });
  globalThis.window.PiHubShell = { onSpeakDone: null };
  fireShellReady();
  check("E-T7-2 shellOnSpeakDone：shim 后到时经 pihub:shell-ready 挂上 onSpeakDone", typeof globalThis.window.PiHubShell.onSpeakDone === "function");
  globalThis.window.PiHubShell.onSpeakDone();
  check("E-T7-2 shellOnSpeakDone：播完回调触发", doneCalls === 1);
  offLate();
  check("E-T7-2 shellOnSpeakDone：取消函数解绑 onSpeakDone", globalThis.window.PiHubShell.onSpeakDone === null);

  const shimPath = path.join(HERE, "..", "..", "pi-hub-android", "shell", "app", "src", "main", "assets", "shell-shim.js");
  if (!fs.existsSync(shimPath)) {
    console.log("SKIP shell-shim.js 缺席（跨仓 TTS 回调测试跳过，不阻断）");
  } else {
    const events = [];
    const fakeWin = {
      addEventListener() {},
      dispatchEvent(ev) {
        events.push(ev?.type);
        return true;
      },
      PiHubShell: null,
    };
    const htmlClasses = [];
    const fakeDoc = {
      documentElement: { classList: { add: (c) => htmlClasses.push(c) } },
      getElementById: () => null,
      createElement: () => ({}),
      head: { appendChild() {} },
    };
    class FakeCustomEvent {
      constructor(type) {
        this.type = type;
      }
    }
    const shimSrc = fs.readFileSync(shimPath, "utf8");
    new Function("window", "document", "CustomEvent", shimSrc)(fakeWin, fakeDoc, FakeCustomEvent);
    let shimDone = 0;
    fakeWin.PiHubShell.onSpeakDone = () => {
      shimDone += 1;
    };
    fakeWin.PiHubShell._onSpeakDone();
    check(
      "E-T7-2 shell-shim.js（真实脚本）：_onSpeakDone 调 onSpeakDone 并派发 pihub:speak-done",
      shimDone === 1 && events.includes("pihub:speak-done"),
    );
    check("T14/D18 shell-shim.js：薄壳注入 html.pihub-shell（仅壳内启用仿原生排版）", htmlClasses.includes("pihub-shell"));
  }

  const bridgePath = path.join(HERE, "..", "..", "pi-hub-android", "shell", "app/src/main/java/dev/pi/hub/shell/ShellBridge.kt");
  const mainPath = path.join(HERE, "..", "..", "pi-hub-android", "shell", "app/src/main/java/dev/pi/hub/shell/MainActivity.kt");
  if (fs.existsSync(bridgePath) && fs.existsSync(mainPath)) {
    const bridgeSrc = fs.readFileSync(bridgePath, "utf8");
    const mainSrc = fs.readFileSync(mainPath, "utf8");
    const jsInterfaceCount = [...bridgeSrc.matchAll(/@JavascriptInterface\s+(?:public\s+)?fun\s+\w+/g)].length;
    check(
      "E-T7-2 ShellBridge.speak done 回调 → evaluateJavascript 调 _onSpeakDone；系统主题/显式主题同步桥与 @JavascriptInterface 计数（S1/L3 清单 18）",
      /activity\.tts\.speak\(text\)\s*\{\s*activity\.runOnUiThread\s*\{\s*activity\.notifySpeakDone\(\)/.test(bridgeSrc) &&
        mainSrc.includes("_onSpeakDone") &&
        bridgeSrc.includes("fun systemTheme()") &&
        bridgeSrc.includes("fun setWebTheme(mode: String)") &&
        mainSrc.includes("pihub:system-theme") &&
        mainSrc.includes("resolveNightMode(webTheme, isNightMode())") &&
        jsInterfaceCount === 18,
      `jsInterface=${jsInterfaceCount}`,
    );
  } else {
    console.log("SKIP 壳源码缺席（跨仓 TTS 壳侧锚点跳过）");
  }
}

// ---------- style.css：env() 直写点只作 --safe-* 默认/兜底 ----------

{
  const rawCss = fs.readFileSync(path.join(WEB, "style.css"), "utf8");
  // 注释里的 env() 说明不算直写点（按行数对齐地抹掉块注释）
  const cssText = rawCss.replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "));
  const css = cssText.split("\n");
  const envLines = css.map((line, i) => ({ line, no: i + 1 })).filter(({ line }) => /env\(/.test(line));
  const bad = envLines.filter(({ line }) => {
    if (/--safe-top:\s*env\(|--safe-bottom:\s*env\(/.test(line)) return false; // 变量默认值
    if (/var\(--safe-(top|bottom),\s*env\(/.test(line)) return false; // 变量兜底
    return true;
  });
  check(
    "style.css：env() 只出现在 --safe-* 默认定义或 var(--safe-*, env(...)) 兜底，无直写点",
    envLines.length >= 3 && bad.length === 0,
    bad.map(({ no, line }) => `${no}:${line.trim()}`).join(" | "),
  );
  check(
    "style.css：分享卡片底栏内边距走 var(--safe-bottom, ...)（薄壳注入的 --safe-bottom 生效）",
    /padding: 12px 16px calc\(16px \+ var\(--safe-bottom, env\(safe-area-inset-bottom, 0px\)\)\);/.test(rawCss),
  );
}

// ---------- dialogs.js 静态：朗读优先走薄壳桥、无桥保持 speechSynthesis ----------

{
  const dialogs = fs.readFileSync(path.join(WEB, "dialogs.js"), "utf8");
  check(
    "dialogs.js toggleSpeak：有 speak/stopSpeak 桥优先走壳，无桥保持 window.speechSynthesis（state.speakingItem 语义不变）",
    /shellHasMethod\("speak"\) && shellHasMethod\("stopSpeak"\)/.test(dialogs) &&
      /if \(bridged\) shellStopSpeak\(\);/.test(dialogs) &&
      /shellSpeak\(text\);/.test(dialogs) &&
      dialogs.includes("new SpeechSynthesisUtterance(text)") &&
      dialogs.includes("synth.cancel();"),
  );
  const app = fs.readFileSync(path.join(WEB, "app.js"), "utf8");
  check(
    "app.js：wire 挂外部分享入、TLS pin 设置行、启动同步 pin、登录页进出同步按页防截屏",
    app.includes("bindShareIncoming();") &&
      app.includes("bindTlsPinSettings();") &&
      app.includes("syncTlsPinsToShell();") &&
      app.includes("refreshSecureScreen();"),
  );
  check(
    "E-T7-2 toggleSpeak 桥路径注册 shellOnSpeakDone：done 清 speakingItem + 重渲染（换句先 stop，旧回调不误清）；浏览器 onend/onerror 不变",
    dialogs.includes("shellOnSpeakDone(() =>") &&
      dialogs.includes("if (state.speakingItem !== item) return;") &&
      dialogs.includes("syncTurnActions();") &&
      dialogs.includes("utterance.onend") &&
      dialogs.includes("utterance.onerror"),
  );
  const actionsSrc = fs.readFileSync(path.join(WEB, "actions.js"), "utf8");
  const shareCardSrc = fs.readFileSync(path.join(WEB, "share-card.js"), "utf8");
  check(
    "E-T7-5 blob 导出在薄壳走 shareFile：exportSession / saveShareCardImage 有桥改走系统分享（可见提示），无桥仍 downloadBlob",
    /async function exportSession[\s\S]*?hasShellShareFile\(\)[\s\S]*?shareFile\(/.test(actionsSrc) &&
      actionsSrc.includes("downloadBlob(blob, name)") &&
      /async function saveShareCardImage[\s\S]*?hasShellShareFile\(\)[\s\S]*?shareFile\(/.test(shareCardSrc) &&
      shareCardSrc.includes("downloadBlob(blob, name)"),
  );
}

// ---------- T14：薄壳移动端仿原生排版（作用域 html.pihub-shell，浏览器窄屏旧布局不变） ----------

{
  const html = fs.readFileSync(path.join(WEB, "index.html"), "utf8");
  const rawCss = fs.readFileSync(path.join(WEB, "style.css"), "utf8");
  const composerRow = html.slice(html.indexOf('<div class="composer-row">'), html.indexOf("</footer>"));
  const panelItemsBlock = composerRow.slice(composerRow.indexOf('<div class="composer-panel-items">'), composerRow.indexOf('id="btn-send-mode"'));
  check(
    "T14 index.html：输入条含 ＋ 开关（checkbox+label，无新增 button/btn-id）与移动面板包裹；P0-3 #btn-send-mode 挪出 ＋ 面板（面板不再有插队行）仍在发送键前",
    composerRow.includes('id="composer-panel-toggle"') &&
      composerRow.includes('class="composer-plus"') &&
      composerRow.includes('<div class="composer-panel-items">') &&
      !/<button[^>]*composer-plus|id="btn-composer/.test(composerRow) &&
      composerRow.indexOf('id="model-select"') < composerRow.indexOf('id="doc-input"') &&
      composerRow.indexOf('id="doc-input"') < composerRow.indexOf('id="thinking-select"') &&
      composerRow.indexOf('id="thinking-select"') < composerRow.indexOf('id="image-input"') &&
      composerRow.indexOf('id="image-input"') < composerRow.indexOf('id="btn-send-mode"') &&
      composerRow.indexOf('id="btn-send-mode"') < composerRow.indexOf('id="btn-send"') &&
      panelItemsBlock.includes('id="panel-plugins-trigger"') &&
      panelItemsBlock.includes("</div>") &&
      !panelItemsBlock.includes('id="btn-send-mode"'),
  );
  check(
    "T14 style.css：仿原生样式全部限定 html.pihub-shell（窄屏浏览器旧几何门不受影响）",
    rawCss.includes("html.pihub-shell .topbar") &&
      rawCss.includes("html.pihub-shell .composer-row") &&
      rawCss.includes("html.pihub-shell .composer-plus") &&
      rawCss.includes("html.pihub-shell #composer-panel-toggle:checked ~ .composer-controls .composer-panel-items"),
  );

  // T14 细化：顶栏对齐（自动朗读 checkbox+label）/ 抽屉顶栏（π + Pi + 状态点）/ ＋ 面板两行入口。
  const topbar = html.slice(html.indexOf('<header class="topbar">'), html.indexOf("</header>"));
  check(
    "T14 细化 index.html：顶栏自动朗读用 checkbox+label（无新增 button/btn-id/click），抽屉顶栏含 π/Pi/状态点",
    topbar.includes('id="auto-read-toggle"') &&
      topbar.includes('class="icon-btn auto-read-btn"') &&
      !/<button[^>]*(auto-read|panel-)/.test(topbar) &&
      html.includes('<div class="drawer-top" aria-hidden="true">') &&
      html.includes('class="drawer-logo">π</span>') &&
      html.includes('class="drawer-brand">Pi</span>') &&
      html.includes('id="drawer-conn-dot"'),
  );
  check(
    "T14 细化 index.html：＋ 面板补齐 用量/子代理/插件 三行（checkbox+label，i18n 键复用 composer.panel.*；仍无新增 button）",
    composerRow.includes('id="panel-usage-trigger"') &&
      composerRow.includes('id="panel-plugins-trigger"') &&
      composerRow.includes('data-i18n="composer.panel.usage"') &&
      composerRow.includes('data-i18n="composer.panel.plugins"') &&
      composerRow.includes('id="panel-subagent-trigger"') &&
      !/<button[^>]*panel-/.test(composerRow),
  );
  const shellMobile = fs.readFileSync(path.join(WEB, "shell-mobile.js"), "utf8");
  const shareIn = fs.readFileSync(path.join(WEB, "shell-share-in.js"), "utf8");
  const netSrc = fs.readFileSync(path.join(WEB, "net.js"), "utf8");
  check(
    "T14 细化 shell-mobile.js：自动朗读 change / 面板外部 pointerdown 收起 / 两行入口 / 抽屉顶栏滚动收起，接入 bindShareIncoming；无 click 监听",
    shareIn.includes('from "./shell-mobile.js"') &&
      shareIn.includes("bindShellMobile();") &&
      shellMobile.includes('addEventListener("change"') &&
      shellMobile.includes('"pointerdown"') &&
      shellMobile.includes("stepDrawerTopBar") &&
      shellMobile.includes("drawer-top-collapsed") &&
      !/addEventListener\(\s*["']click["']/.test(shellMobile) &&
      netSrc.includes('drawer-conn-dot'),
  );
  check(
    "T14 细化 style.css：顶栏顺序/抽屉顶栏/面板行/折叠样式仍限定 html.pihub-shell，且浏览器基绒隐藏新节点",
    rawCss.includes("html.pihub-shell .topbar .auto-read-btn") &&
      rawCss.includes("html.pihub-shell .drawer-top") &&
      rawCss.includes("html.pihub-shell .drawer.drawer-top-collapsed .drawer-top") &&
      rawCss.includes("html.pihub-shell .composer-panel-items .panel-row") &&
      /\.drawer-top \{\n  display: none;\n\}/.test(rawCss) &&
      /\.auto-read-toggle,\n\.auto-read-btn,\n\.panel-trigger,\n\.panel-row \{\n  display: none;\n\}/.test(rawCss),
  );
  const mobile = await import(pathToFileURL(path.join(WEB, "shell-mobile.js")).href);
  check(
    "T14 细化 stepDrawerTopBar：回顶展开 / 下滚超阈值收起 / 上滑唤回 / 近底部余量不足不收起",
    mobile.stepDrawerTopBar({ collapsed: false, anchor: 0 }, 100, 1000, 500).collapsed === true &&
      mobile.stepDrawerTopBar({ collapsed: true, anchor: 100 }, 40, 1000, 500).collapsed === false &&
      mobile.stepDrawerTopBar({ collapsed: true, anchor: 100 }, 10, 1000, 500).collapsed === false &&
      mobile.stepDrawerTopBar({ collapsed: false, anchor: 0 }, 100, 600, 500).collapsed === false &&
      mobile.stepDrawerTopBar({ collapsed: true, anchor: 50 }, 130, 1000, 500).collapsed === true,
  );
}

// ---------- T14 真机第三轮（R3）：返回逐级（PiHubShell.onBack）+ 长按菜单 CSS + ui_request 对比度 ----------

{
  // platform-shell.shellBindBack：无桥 no-op / shim 后到经 pihub:shell-ready 挂 onBack / 取消解绑
  installWindow({ native: null, shell: null });
  const offNoBridge = shell.shellBindBack(() => "handled");
  check("T14 R3 shellBindBack 无桥是 no-op（返回取消函数，不抛）", typeof offNoBridge === "function");
  offNoBridge();

  let backCalls = 0;
  const handler = () => {
    backCalls += 1;
    return shell.SHELL_BACK_HANDLED;
  };
  const offLate = shell.shellBindBack(handler);
  globalThis.window.PiHubShell = { onBack: null };
  fireShellReady();
  check(
    "T14 R3 shellBindBack：shim 后到经 pihub:shell-ready 挂上 onBack，返回 handled（与 MainActivity 判定同口径）",
    typeof globalThis.window.PiHubShell.onBack === "function" &&
      globalThis.window.PiHubShell.onBack() === "handled" &&
      backCalls === 1,
  );
  offLate();
  check("T14 R3 shellBindBack：取消函数解绑 onBack", globalThis.window.PiHubShell.onBack === null);

  const mainPath = path.join(HERE, "..", "..", "pi-hub-android", "shell", "app/src/main/java/dev/pi/hub/shell/MainActivity.kt");
  if (fs.existsSync(mainPath)) {
    const mainSrc = fs.readFileSync(mainPath, "utf8");
    check(
      "T14 R3 壳侧契约仍为 PiHubShell.onBack() === \"handled\"（否则 history.back()/finish()）；本轮未改壳侧",
      mainSrc.includes("window.PiHubShell&&window.PiHubShell.onBack?String(window.PiHubShell.onBack())") &&
        mainSrc.includes('result?.trim(\'"\') == "handled"'),
    );
  } else {
    console.log("SKIP MainActivity.kt 缺席（跨仓 R3 返回键契约跳过）");
  }
}

{
  // shell-mobile：返回逐级纯判定 + 真 handleShellBack 假 DOM 行为（抽屉 / 锚定菜单 / ＋面板 / 根页）
  const mobile = await import(pathToFileURL(path.join(WEB, "shell-mobile.js")).href);
  check(
    "T14 R3 pickShellBackLayer：弹层让回 history 链（空串）；锚定浮层 > ＋面板 > 多选条 > 抽屉",
    mobile.pickShellBackLayer({}) === "" &&
      mobile.pickShellBackLayer({ modal: true, anchored: true, composerPanel: true, drawer: true }) === "" &&
      mobile.pickShellBackLayer({ anchored: true, composerPanel: true, drawer: true }) === "anchored" &&
      mobile.pickShellBackLayer({ composerPanel: true, sessionSelection: true, drawer: true }) === "composerPanel" &&
      mobile.pickShellBackLayer({ sessionSelection: true, turnSelection: true, drawer: true }) === "sessionSelection" &&
      mobile.pickShellBackLayer({ turnSelection: true, drawer: true }) === "turnSelection" &&
      mobile.pickShellBackLayer({ drawer: true }) === "drawer",
  );

  const makeEl = (extra = {}) => ({
    hidden: true,
    checked: false,
    style: {},
    dataset: {},
    setAttribute() {},
    removeAttribute() {},
    contains() {
      return false;
    },
    ...extra,
  });
  const elements = {
    drawer: makeEl({ hidden: false }),
    scrim: makeEl({ hidden: false }),
    "btn-drawer": makeEl(),
    "composer-panel-toggle": makeEl({ checked: false }),
  };
  installWindow({ native: null, shell: null });
  installDocument(elements);
  globalThis.document.addEventListener = () => {};

  const popup = await load("anchored-popup.js");
  const menuEl = makeEl();
  popup.openAnchoredPopup(menuEl, { x: 12, y: 24 });
  const rAnchored = mobile.handleShellBack();
  const anchoredClosed = rAnchored === "handled" && menuEl.hidden === true && popup.currentAnchoredPopup() === null;

  elements["composer-panel-toggle"].checked = true;
  const rPanel = mobile.handleShellBack();
  const panelClosed = rPanel === "handled" && elements["composer-panel-toggle"].checked === false;

  const rDrawer = mobile.handleShellBack();
  const drawerClosed = rDrawer === "handled" && elements.drawer.hidden === true && elements.scrim.hidden === true;

  const rRoot = mobile.handleShellBack();
  check(
    "T14 R3 handleShellBack：锚定菜单/＋面板/抽屉逐级关闭并回 handled；根页回空串交回壳（不误关弹层）",
    anchoredClosed && panelClosed && drawerClosed && rRoot === "",
  );

  check(
    "T14 R3 shell-mobile 接线：bindShellMobile 调 shellBindBack(handleShellBack)、无新增 click 监听 / button / btn-id",
    /shellBindBack\(handleShellBack\)/.test(fs.readFileSync(path.join(WEB, "shell-mobile.js"), "utf8")) &&
      !/addEventListener\(\s*["']click["']/.test(fs.readFileSync(path.join(WEB, "shell-mobile.js"), "utf8")) &&
      !/<button\b|id="btn-/.test(fs.readFileSync(path.join(WEB, "shell-mobile.js"), "utf8")),
  );
}

{
  const rawCss = fs.readFileSync(path.join(WEB, "style.css"), "utf8");
  const msgMenuSrc = fs.readFileSync(path.join(WEB, "msg-menu.js"), "utf8");
  check(
    "T14 R3/R5 长按菜单：pihub-shell 作用域对 .msg / .session-item / .ctx-menu 禁系统选词（-webkit-touch-callout:none + user-select:none），输入框保留可选字；msg-menu 长按/右键双入口仍在",
    /html\.pihub-shell \.msg,\s*\nhtml\.pihub-shell \.msg \*,\s*\nhtml\.pihub-shell \.session-item,\s*\nhtml\.pihub-shell \.session-item \*,\s*\nhtml\.pihub-shell \.ctx-menu,\s*\nhtml\.pihub-shell \.ctx-menu \* \{[^}]*-webkit-user-select:\s*none;[^}]*user-select:\s*none;[^}]*-webkit-touch-callout:\s*none;[^}]*\}/.test(rawCss) &&
      /html\.pihub-shell \.msg input,\s*\nhtml\.pihub-shell \.msg textarea \{[^}]*-webkit-user-select:\s*text;[^}]*user-select:\s*text;[^}]*\}/.test(rawCss) &&
      msgMenuSrc.includes('box.addEventListener("contextmenu"') &&
      msgMenuSrc.includes('bindLongPress(box, ".msg"'),
  );
  check(
    "T14 R3 ui_request 深底卡片：标题/排队提示/倒计时显式浅色（Light 主题可读；.row 输入/按钮配色不变）",
    /\.ui-request > div:not\(\.row\)\s*\{[^}]*color:\s*#e6e9ef/.test(rawCss),
  );
}


// ---------- UI-PARITY-R1 W 车道：薄壳对齐旧原生的静态锚点（全部 html.pihub-shell 作用域） ----------

{
  const rawCss = fs.readFileSync(path.join(WEB, "style.css"), "utf8");
  const html = fs.readFileSync(path.join(WEB, "index.html"), "utf8");
  const messagesSrc = fs.readFileSync(path.join(WEB, "messages.js"), "utf8");
  const welcomeSrc = fs.readFileSync(path.join(WEB, "shell-welcome.js"), "utf8");
  const shellLocaleSrc = fs.readFileSync(path.join(WEB, "shell-locale.js"), "utf8");
  const shellMobileSrc = fs.readFileSync(path.join(WEB, "shell-mobile.js"), "utf8");
  const turnActionsSrc = fs.readFileSync(path.join(WEB, "turn-actions.js"), "utf8");
  const drawerSrc = fs.readFileSync(path.join(WEB, "drawer.js"), "utf8");
  const lightAt = rawCss.indexOf(':root[data-theme="light"]');
  const autoAt = rawCss.indexOf("@media (prefers-color-scheme: light)");
  const lightBlock = rawCss.slice(lightAt, lightAt + 900);
  const autoBlock = rawCss.slice(autoAt, autoAt + 900);

  check(
    "P0-1 Light 主题语义 token：root 暗色保持现值，Light/auto 对齐旧原生（userBubble/userText/codeBg/surfaceVariant/outline），硬编码暗底清零",
    rawCss.includes("--user-bubble: #1c2a44") && rawCss.includes("--user-text: #eef2f8") && rawCss.includes("--code-bg: #0b0e14") &&
      rawCss.includes("--surface-variant: #12161f") && rawCss.includes("--outline: #262d3b") &&
      lightBlock.includes("--user-bubble: #eaf0ff") && lightBlock.includes("--user-text: #141414") &&
      lightBlock.includes("--code-bg: #f6f7f9") && lightBlock.includes("--surface-variant: #f4f5f7") && lightBlock.includes("--outline: #e4e6eb") &&
      autoBlock.includes("--user-bubble: #eaf0ff") && autoBlock.includes("--code-bg: #f6f7f9") &&
      /\.md pre \{\s*background: var\(--code-bg\)/.test(rawCss) && /\.md code \{\s*background: var\(--code-bg\)/.test(rawCss) &&
      /\.code-card \{[^}]*background: var\(--code-bg\)/.test(rawCss) && /\.process-group \{[^}]*background: var\(--surface-variant\)/.test(rawCss) &&
      /\.thinking-block \{[^}]*background: var\(--surface-variant\)/.test(rawCss) && /\.tool-card \{[^}]*background: var\(--surface-variant\)/.test(rawCss) &&
      /\.msg\.user \.bubble \{[^}]*background: var\(--user-bubble\)/.test(rawCss) &&
      rawCss.includes("html.pihub-shell .msg.user .bubble") && /html\.pihub-shell \.msg\.user \.bubble \{[^}]*color: var\(--user-text\)/.test(rawCss) &&
      !/\.md pre \{\s*background: #0b0e14/.test(rawCss) && !/\.process-group \{[^}]*background: #12161f/.test(rawCss),
  );
  check(
    "P0-2 消息版式：薄壳 .messages 左右 16px；助手正文去卡片化；系统通知满宽浅灰卡 + 展开/收起",
    /html\.pihub-shell \.messages \{\s*padding: 44px 16px 32px;/.test(rawCss) &&
      /html\.pihub-shell \.msg:not\(\.user\) \.bubble \{[^}]*padding: 0;[^}]*border: none;[^}]*background: transparent;/.test(rawCss) &&
      /html\.pihub-shell \.sys-tag \{[^}]*align-self: stretch;[^}]*max-width: none;[^}]*background: var\(--surface-variant\)/.test(rawCss) &&
      messagesSrc.includes('shell ? "shell.systemNotice" : "messages.systemMessage"') &&
      messagesSrc.includes('t(bar.open ? "shell.collapse" : "shell.expand")') &&
      rawCss.includes(".sys-tag-more {\n  display: none;\n}") && rawCss.includes("html.pihub-shell .sys-tag-more"),
  );
  check(
    "P0-3 输入条：短占位（shell i18n + shell-locale）、发送/停止图标化、＋ 打开变 ×、#btn-send-mode 左侧 ⚡ 且有 data-mode",
    shellLocaleSrc.includes('t("shell.promptPlaceholder")') &&
      fs.readFileSync(path.join(WEB, "i18n/shell.zh-CN.js"), "utf8").includes('"shell.promptPlaceholder": "给 Pi 发送消息…"') &&
      rawCss.includes('html.pihub-shell #btn-send::before') && rawCss.includes('content: "↑";') &&
      rawCss.includes('html.pihub-shell #btn-stop::before') &&
      rawCss.includes('html.pihub-shell .composer-plus::before') &&
      rawCss.includes('html.pihub-shell #composer-panel-toggle:checked + .composer-plus::before') && rawCss.includes('content: "×";') &&
      rawCss.includes('html.pihub-shell #btn-send-mode') && rawCss.includes('data:image/svg+xml') && rawCss.includes("#btn-send-mode[data-mode=\"followUp\"]") &&
      fs.readFileSync(path.join(WEB, "composer.js"), "utf8").includes('btn.dataset.mode = steer ? "steer" : "followUp";') &&
      !html.slice(html.indexOf('<div class="composer-panel-items">'), html.indexOf('<button id="btn-send-mode"')).includes('id="btn-send-mode"'),
  );
  check(
    "P0-4 空首页欢迎态：π 圆标 + 标题 + 两建议 chip（填草稿并聚焦不发送）；仅薄壳无消息/非流式显示（浏览器 .empty 不变）",
    welcomeSrc.includes('className = "welcome-logo"') && welcomeSrc.includes('t("shell.welcomeTitle")') &&
      welcomeSrc.includes('["shell.suggestProjects", "shell.suggestToday"]') &&
      welcomeSrc.includes('prompt.value = t(key)') && welcomeSrc.includes("prompt.focus()") &&
      !/send\(/.test(welcomeSrc) && !/btn-send/.test(welcomeSrc) &&
      welcomeSrc.includes("welcome-cwd-chip") && welcomeSrc.includes("onPickCwd") &&
      welcomeSrc.includes("displayPathLabel(cwd, null)") &&
      messagesSrc.includes("shellUiActive() && !state.streaming") && messagesSrc.includes("buildShellWelcome({ onPickCwd: pickWelcomeCwd })") &&
      messagesSrc.includes('box.querySelectorAll(".empty, .welcome").forEach((el) => el.remove())') &&
      rawCss.includes("html.pihub-shell .welcome-logo"),
  );
  check(
    "P0-6 焦点橙框：薄壳作用域 -webkit-tap-highlight-color: transparent + 非输入框 :focus outline:none（保留输入框 focus 语义）",
    rawCss.includes("html.pihub-shell * {\n  -webkit-tap-highlight-color: transparent;\n}") &&
      rawCss.includes("html.pihub-shell :focus:not(input):not(textarea):not(select)") &&
      rawCss.includes("html.pihub-shell #messages:focus") &&
      rawCss.includes("html.pihub-shell .composer-row:focus-within"),
  );
  check(
    "P1-1 顶栏：隐藏运行态点（薄壳连接点走抽屉顶栏 #drawer-conn-dot）/#act-compact；自动朗读改单色 SVG；空标题 Pi；⋯ 菜单补回压缩上下文",
    rawCss.includes("html.pihub-shell .topbar .title-row #session-status-dot {\n  display: none;") &&
      rawCss.includes("html.pihub-shell .topbar #session-actions #act-compact {\n  display: none;") &&
      html.includes('class="auto-read-off"') && html.includes('class="auto-read-on"') &&
      !rawCss.includes('content: "🔇"') && !rawCss.includes('content: "🔊"') &&
      fs.readFileSync(path.join(WEB, "platform-shell.js"), "utf8").includes('return shellUiActive() && text === "pi hub" ? "Pi" : text;') &&
      !shellMobileSrc.includes("#btn-shell-compact") && !shellMobileSrc.includes("ensureShellMenuCompact") &&
      (html.slice(html.indexOf('<div id="menu"'), html.indexOf("</div>", html.indexOf('<div id="menu"'))).match(/id="btn-compact"/g) ?? []).length === 1 &&
      fs.readFileSync(path.join(WEB, "session-apply.js"), "utf8").includes("shellDisplayTitle(title)"),
  );
  check(
    "P1-2/P1-3：隐藏用户气泡常驻 .msg-tools；助手操作行薄壳补「转发」（pointerdown 不破 A12）；回复 meta 补「模型 <name>」「耗时」前缀",
    rawCss.includes("html.pihub-shell .msg.user .msg-tools {\n  display: none;") &&
      turnActionsSrc.includes('btn.dataset.act = "share"') && turnActionsSrc.includes('runMsgAction("share", item)') &&
      turnActionsSrc.includes('btn.addEventListener("pointerdown"') && turnActionsSrc.includes('runMsgAction("share", item);') &&
      fs.readFileSync(path.join(WEB, "message-icons.js"), "utf8").includes("share:") &&
      messagesSrc.includes('t("modelFormat.rowModel")') && messagesSrc.includes("durationPrefix: shellMeta") &&
      fs.readFileSync(path.join(WEB, "model-format.js"), "utf8").includes('t("modelFormat.turnDuration", { duration: took })'),
  );
  check(
    "P1-4 ＋ 面板：薄壳单列 7 行（图片/文件/用量/推理强度/模型/子代理/插件）+ 行标签/图标；模型/推理 select 保留",
    /html\.pihub-shell \.composer-panel-items \{[^}]*grid-template-columns: minmax\(0, 1fr\);/.test(rawCss) &&
      rawCss.includes("html.pihub-shell .composer-panel-items > #panel-usage-label { order: 3; }") &&
      rawCss.includes("html.pihub-shell .composer-panel-items > .panel-image { order: 1; }") &&
      rawCss.includes("html.pihub-shell .composer-panel-items > .panel-doc { order: 2; }") &&
      rawCss.includes("html.pihub-shell .composer-panel-items > .panel-thinking { order: 4; }") &&
      rawCss.includes("html.pihub-shell .composer-panel-items > .panel-model { order: 5; }") &&
      rawCss.includes("html.pihub-shell .composer-panel-items > #panel-plugins-label { order: 7; }") &&
      html.includes('class="icon-btn file panel-doc"') && html.includes('class="icon-btn file panel-image"') &&
      html.includes('class="select panel-model"') && html.includes('class="select panel-thinking"') &&
      html.includes('class="panel-label" data-i18n="composer.panel.file"') &&
      html.includes('class="panel-label" data-i18n="composer.panel.image"') &&
      html.includes('id="panel-usage-label"') && html.includes('class="panel-icon"') &&
      rawCss.includes("html.pihub-shell .composer-panel-items .select .sr") &&
      html.includes('id="thinking-chips"') &&
      rawCss.includes("html.pihub-shell .composer-panel-items .panel-thinking .thinking-chips") &&
      rawCss.includes("html.pihub-shell .composer-panel-items .panel-thinking select {\n  display: none;\n}") &&
      fs.readFileSync(path.join(WEB, "session-model-meta.js"), "utf8").includes("renderThinkingChips(thinkingChipChoices("),
  );
  check(
    "P1-5 抽屉：分组尾部完整「＋ 新建分组」、工作区字母头像、会话行 preview 左时间右、抽屉打开时收起 ☰",
    rawCss.includes("html.pihub-shell .group-tab-create::after") && rawCss.includes("content: attr(aria-label);") &&
      drawerSrc.includes("cwd.dataset.avatar =") && drawerSrc.includes('--avatar-hue') &&
      rawCss.includes("html.pihub-shell .group-title .group-toggle .cwd::before") &&
      drawerSrc.includes('className: "preview"') && rawCss.includes("html.pihub-shell .session-item .line .preview") &&
      rawCss.includes('html.pihub-shell .drawer-toggle[aria-expanded="true"] {\n  display: none;\n}') &&
      ["btn-drawer-new-chat", "btn-drawer-new-workspace", "btn-drawer-search"].every((id) => html.includes(`id="${id}"`)) &&
      html.includes('id="drawer-workspace-label"') &&
      rawCss.includes("html.pihub-shell .drawer-quick-actions") &&
      fs.readFileSync(path.join(WEB, "panels.js"), "utf8").includes("slot.textContent = shell ? slotView.text : String(count);"),
  );
}


// ---------- 移动端视觉 R1-B：会话「＋」面板排版/层级与键盘遮挡回归 ----------
{
  const rawCss = fs.readFileSync(path.join(WEB, "style.css"), "utf8");
  const html = fs.readFileSync(path.join(WEB, "index.html"), "utf8");
  const shellMobileSrc = fs.readFileSync(path.join(WEB, "shell-mobile.js"), "utf8");
  const panelBlock = (rawCss.match(/html\.pihub-shell \.composer-panel-items \{([^}]*)\}/) ?? [])[1] ?? "";
  const rowBlock = (rawCss.match(/html\.pihub-shell \.composer-panel-items \.select,\nhtml\.pihub-shell \.composer-panel-items \.icon-btn\.file,\nhtml\.pihub-shell \.composer-panel-items \.panel-row \{([^}]*)\}/) ?? [])[1] ?? "";
  const appsBlock = (rawCss.match(/html\.pihub-shell #app\.screen \{([^}]*)\}/) ?? [])[1] ?? "";
  const thinkingChipsBlock = (rawCss.match(/html\.pihub-shell \.composer-panel-items \.panel-thinking \.thinking-chips \{([^}]*)\}/) ?? [])[1] ?? "";
  const thinkingInputBlock = (rawCss.match(/html\.pihub-shell \.composer-panel-items \.panel-thinking \{([^}]*)\}/) ?? [])[1] ?? "";
  const chipBlock = (rawCss.match(/html\.pihub-shell \.panel-thinking \.thinking-chips \.chip \{([^}]*)\}/) ?? [])[1] ?? "";
  const modelSelectBlock = (rawCss.match(/html\.pihub-shell \.composer-panel-items \.select select \{([^}]*)\}/) ?? [])[1] ?? "";
  const panelZ = Number((panelBlock.match(/(?:^|\s)z-index:\s*(\d+)/) ?? [])[1]);
  const modalZ = Number((/\.modal\s*\{[^}]*z-index:\s*(\d+)/.exec(rawCss) ?? [])[1]);
  const drawerZ = Number((/\.drawer\s*\{[^}]*z-index:\s*(\d+)/.exec(rawCss) ?? [])[1]);
  const toggleZ = Number((/\.drawer-toggle\s*\{[^}]*z-index:\s*(\d+)/.exec(rawCss) ?? [])[1]);
  const newCss = [panelBlock, rowBlock, appsBlock, thinkingChipsBlock, thinkingInputBlock, chipBlock, modelSelectBlock].join("\n");

  check(
    "R1-B 面板几何：右锚输入条向上悬浮、宽度 min(340px, 100vw-24px)、限高 min(380px, 可用高度) 内部滚动",
    /right:\s*0;/.test(panelBlock) && /left:\s*auto;/.test(panelBlock) &&
      /bottom:\s*calc\(100% \+ 8px\);/.test(panelBlock) &&
      /width:\s*min\(340px, calc\(100vw - 24px\)\);/.test(panelBlock) &&
      /max-width:\s*calc\(100vw - 24px\);/.test(panelBlock) &&
      /max-height:\s*min\(380px, var\(--composer-panel-max-h/.test(panelBlock) &&
      /overflow-y:\s*auto;/.test(panelBlock) && /overflow-x:\s*hidden;/.test(panelBlock) &&
      /grid-template-columns:\s*minmax\(0, 1fr\);/.test(panelBlock),
  );
  check(
    "R1-B 层级：薄壳 #app 脱离 fixed 层叠上下文；面板 z-index 高于 ☰/抽屉/顶栏且低于 modal",
    /position:\s*absolute;/.test(appsBlock) && /bottom:\s*var\(--shell-vv-inset-bottom, 0px\);/.test(appsBlock) &&
      Number.isFinite(panelZ) && panelZ > toggleZ && panelZ > drawerZ && panelZ < modalZ,
    `panel=${panelZ} toggle=${toggleZ} drawer=${drawerZ} modal=${modalZ}`,
  );
  check(
    "R1-B 7 行统一规格：单列行同缩进/图标列/间距/≥44px 触控高度，7 项标签可见；推理 chips 单行横滑不换行、模型选择器占满可读区",
    /gap:\s*10px;/.test(rowBlock) && /min-height:\s*46px;/.test(rowBlock) && /padding:\s*0 14px;/.test(rowBlock) &&
      /flex-wrap:\s*nowrap;/.test(rowBlock) &&
      /width:\s*18px;/.test(rawCss.slice(rawCss.indexOf("html.pihub-shell .composer-panel-items .panel-icon {"), rawCss.indexOf("html.pihub-shell .composer-panel-items .panel-icon {") + 220)) &&
      ["usage", "subagent", "plugins"].every((key) => html.includes(`class="panel-label" data-i18n="composer.panel.${key}"`)) &&
      /flex-wrap:\s*nowrap;/.test(thinkingInputBlock) &&
      /flex-wrap:\s*nowrap;/.test(thinkingChipsBlock) && /justify-content:\s*flex-start;/.test(thinkingChipsBlock) &&
      /overflow-x:\s*auto;/.test(thinkingChipsBlock) && /overflow-y:\s*hidden;/.test(thinkingChipsBlock) &&
      /flex:\s*none;/.test(chipBlock) && /white-space:\s*nowrap;/.test(chipBlock) &&
      /margin-left:\s*auto;/.test(modelSelectBlock) && /flex:\s*1 1 auto;/.test(modelSelectBlock) &&
      /max-width:\s*none;/.test(modelSelectBlock) && /min-width:\s*0;/.test(modelSelectBlock),
  );
  check(
    "R1-B 兼容门：新面板/层叠规则不用 :has / @starting-style；外部 pointerdown / Esc / 返回仍收起",
    !/:has\(|@starting-style/.test(newCss) &&
      shellMobileSrc.includes('"pointerdown"') && shellMobileSrc.includes('event?.key === "Escape"') &&
      shellMobileSrc.includes('toggle.checked = false') &&
      shellMobileSrc.includes('visualViewport') && shellMobileSrc.includes('--composer-panel-max-h'),
  );

  const viewport = await load("platform-viewport.js");
  check(
    "R1-B 纯函数 viewportBottomInset：键盘压缩可视视口让出高度；无 visualViewport/缩放非 1 降级 0",
    viewport.viewportBottomInset({ innerHeight: 852, visualViewport: { height: 520, offsetTop: 0, scale: 1 } }) === 332 &&
      viewport.viewportBottomInset({ innerHeight: 852, visualViewport: { height: 520, offsetTop: 10, scale: 1 } }) === 322 &&
      viewport.viewportBottomInset({ innerHeight: 852, visualViewport: null }) === 0 &&
      viewport.viewportBottomInset({ innerHeight: 852, visualViewport: { height: 520, offsetTop: 0, scale: 1.5 } }) === 0 &&
      viewport.viewportBottomInset({ innerHeight: 852, visualViewport: { height: NaN } }) === 0,
  );
  check(
    "R1-B 纯函数 composerPanelMaxHeight：380 上限 / 键盘压缩后受顶栏下方可用高度约束 / 越界与非法输入安全降级",
    viewport.composerPanelMaxHeight({ composerTop: 780, topbarBottom: 60, viewportTop: 0 }) === 380 &&
      viewport.composerPanelMaxHeight({ composerTop: 448, topbarBottom: 60, viewportTop: 0 }) === 372 &&
      viewport.composerPanelMaxHeight({ composerTop: 448, topbarBottom: 60, viewportTop: 100 }) === 332 &&
      viewport.composerPanelMaxHeight({ composerTop: 100, topbarBottom: 60, viewportTop: 0 }) === 24 &&
      viewport.composerPanelMaxHeight({ composerTop: 50, topbarBottom: 60, viewportTop: 0 }) === 0 &&
      viewport.composerPanelMaxHeight({ composerTop: NaN, topbarBottom: 60, viewportTop: 0 }) === 0,
  );

  // 阴控：把顶栏下界从纯函数里删掉，键盘场景会误算出更大高度（必红）。
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "r1b-viewport-"));
  try {
    const source = fs.readFileSync(path.join(WEB, "platform-viewport.js"), "utf8");
    const mutated = source.replace(/const topBound = Math\.max\([^\n]+\);/, "const topBound = 0;");
    if (mutated === source) {
      check("R1-B 阴控：composerPanelMaxHeight 忽略顶栏下界后高度失真（源码替换命中）", false);
    } else {
      fs.writeFileSync(path.join(tmpDir, "platform-viewport.mjs"), mutated);
      const broken = await import(pathToFileURL(path.join(tmpDir, "platform-viewport.mjs")).href);
      const expected = 372;
      const bad = broken.composerPanelMaxHeight({ composerTop: 448, topbarBottom: 60, viewportTop: 0 });
      check(
        "R1-B 阴控：composerPanelMaxHeight 忽略顶栏下界后键盘场景算出 380（必红）",
        bad !== expected && bad === 380,
        `bad=${bad}`,
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // syncShellViewport：真写 CSS 变量（含 visualViewport 降级为 0）+ 外部 pointerdown / Esc 收起行为。
  const mobile = await import(pathToFileURL(path.join(WEB, "shell-mobile.js")).href);
  const rootStyle = { props: {}, setProperty(key, value) { this.props[key] = value; } };
  globalThis.window = { innerHeight: 852, visualViewport: { height: 520, offsetTop: 0, scale: 1 } };
  globalThis.document = {
    documentElement: { style: rootStyle, classList: { contains: () => true } },
    querySelector(sel) {
      if (sel === ".composer-row") return { getBoundingClientRect: () => ({ top: 448 }) };
      if (sel === ".topbar") return { getBoundingClientRect: () => ({ bottom: 60 }) };
      return null;
    },
  };
  const synced = mobile.syncShellViewport();
  check(
    "R1-B syncShellViewport：写入 --shell-vv-inset-bottom 与 --composer-panel-max-h（键盘 520 时 maxH=372）",
    rootStyle.props["--shell-vv-inset-bottom"] === "332px" &&
      rootStyle.props["--composer-panel-max-h"] === "372px" && synced?.maxHeight === 372,
  );
  globalThis.window = { innerHeight: 520 };
  mobile.syncShellViewport();
  check(
    "R1-B syncShellViewport：visualViewport 不可用时降级 inset=0（仍按布局视口算面板限高）",
    rootStyle.props["--shell-vv-inset-bottom"] === "0px" && rootStyle.props["--composer-panel-max-h"] === "372px",
  );

  const captured = [];
  const inRow = { id: "prompt" };
  const rowEl = { contains: (target) => target === inRow };
  const toggleEl = {
    checked: true,
    addEventListener(type, fn) { captured.push({ type, fn }); },
    closest: (sel) => (sel === ".composer-row" ? rowEl : null),
  };
  const outsideTarget = { id: "outside" };
  const elements = { "composer-panel-toggle": toggleEl };
  globalThis.document = {
    getElementById: (id) => elements[id] ?? null,
    addEventListener(type, fn, capture) { captured.push({ type, fn, capture, doc: true }); },
    documentElement: { style: { setProperty() {} }, classList: { contains: () => false } },
  };
  installWindow({ native: null, shell: null });
  globalThis.window.PiHubShell = { onBack: null };
  mobile.bindShellMobile();
  const pointerdown = captured.find((l) => l.doc && l.type === "pointerdown");
  const keydown = captured.find((l) => l.doc && l.type === "keydown");
  toggleEl.checked = true;
  pointerdown?.fn({ target: outsideTarget });
  const closedOutside = toggleEl.checked === false;
  toggleEl.checked = true;
  pointerdown?.fn({ target: inRow });
  const stayedInside = toggleEl.checked === true;
  toggleEl.checked = true;
  keydown?.fn({ key: "Escape" });
  const closedEsc = toggleEl.checked === false;
  check(
    "R1-B 外部点击收起 / 面板内按下不收起 / Esc 收起（bindShellMobile 接线仍生效）",
    closedOutside && stayedInside && closedEsc && captured.some((l) => l.type === "change" && !l.doc),
  );
}

// ---------- HU-3：Web/薄壳统一更新入口只用 Web 同源实现（不新增原生更新桥/Kotlin 业务） ----------
{
  const updatePanelSrc = fs.readFileSync(path.join(WEB, "update-panel.js"), "utf8");
  const updateModelSrc = fs.readFileSync(path.join(WEB, "update-model.js"), "utf8");
  installWindow({ native: makeNative(), shell: null });
  const um = await load("update-model.js");
  const store = um.putPendingClue(um.parsePendingStore(null), "https://shell.example", "sid-shell", { clientRequestId: "cid-shell", targetVersion: "0.93.23", updateId: null });
  const scoped = um.getPendingClue(store, "https://shell.example", "sid-other") === null && um.getPendingClue(store, "https://shell.example", "sid-shell")?.clientRequestId === "cid-shell";
  check(
    "HU-3 统一更新入口：Web 只用同源生成端点与浏览器存储，不调用 PiHubNative/原生更新桥（薄壳/直连同入口）",
    updatePanelSrc.includes('endpointPath("admin-update")') &&
      updatePanelSrc.includes('endpointPath("admin-update-state"') &&
      updatePanelSrc.includes('endpointPath("admin-status")') &&
      !/PiHubNative|shellHasBridge|secretRead|secretWrite|setWebTheme/.test(updatePanelSrc) &&
      !/kernel|Kotlin|android/i.test(updatePanelSrc) &&
      !/PiHubNative/.test(updateModelSrc) &&
      scoped,
    `scoped=${scoped}`,
  );
}

console.log(failures ? `FAIL ${failures} 项` : "ALL PASS");
process.exit(failures ? 1 : 0);
