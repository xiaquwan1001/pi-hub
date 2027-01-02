#!/usr/bin/env node
/**
 * 历史缓存设置从真实 UI 到 localStorage 的行为回归（CACHE-1）。
 *
 * 旧实现的缺陷（固定 7 天 + 无条件写缓存）：
 *   - 设置面关掉缓存并清理后，下一次 openSession/翻页/重连/迟到响应仍会写回 pihub.history.*；
 *   - “缓存保留天数”选 30 天，第 8 天仍被固定 7 天 TTL 清掉；
 *   - “不保留”（0 天）没有按界面语义执行，存储层仍可写可读。
 *   - 配额写满（历史缓存占满、缓存偏好键缺省，写新键抛 QuotaExceededError）时设置静默丢失，
 *     历史缓存不清且迟到响应继续回填；永久拒写时也不能假报已存/已清理。
 *
 * 本门用真 server（随机回环端口）+ 无头 Firefox + 真 DOM/localStorage 驱动：
 *   1. 打开真实设置弹层，点 cacheEnabled / cacheRetentionDays 的 radio（panels.js#renderSettingsExtras）；
 *   2. 通过 sessions.js#openSession、history-paging.js#loadOlderHistory、net.js#reloadAfterGap 走真实读写路径；
 *   3. 覆盖默认 7 天、30 天第 8 天/30 天边界、过期 +1ms、关闭、0 天不保留、清理缓存、迟到请求、
 *      跨刷新（同一 profile 重载页面）、主机最新覆盖缓存、草稿/偏好不被清理；
 *   4. 只用合成会话与假 fetch，不接触真实会话/凭据/服务。
 *
 * 依赖本机 Firefox（PI_FIREFOX_BIN 可覆盖）；缺 Firefox / 起不来 ⇒ SKIP 77（不是 PASS）。
 * 用法：node test/web-cache-settings.mjs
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
const EVAL_TIMEOUT_MS = Number(process.env.PI_HUB_CACHE_TIMEOUT_MS || 30000) || 30000;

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

// 干净隔离：不继承 Hub/Pi 身份与运行目录（必须在 import server 之前设置）。
for (const key of [
  "PI_HUB_TOKEN", "PI_HUB_URL", "PI_HUB_PORT", "PI_HUB_HOST", "PI_HUB_UPLOAD_DIR",
  "PI_HUB_IDLE_MS", "PI_HUB_ACCESS_LOG", "PI_HUB_PROXY_CIDRS", "PI_HUB_TRUST_FORWARDED_FOR",
  "PI_HUB_TLS_CERT", "PI_HUB_TLS_KEY", "PI_HUB_WEB_ROOT",
]) delete process.env[key];
process.env.PI_HUB_CONFIG_DIR = tempDir("pi-hub-cache-cfg-");
process.env.PI_HUB_UPLOAD_DIR = tempDir("pi-hub-cache-uploads-");
process.env.PI_HUB_NO_AUTH = "1";
process.env.PI_HUB_WEB = "on";

const PAGE_HELPERS = `
  const results = [];
  const check = (name, ok, detail) => results.push([name, !!ok, detail === undefined ? "" : String(detail)]);
  const msg = (id, text, role = "user") => ({ entryId: id, role, text, ts: 1000 });
  const DAY = 24 * 60 * 60 * 1000;
  const cachePrefix = "pihub.history.";
  const cacheKeys = () => {
    const keys = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith(cachePrefix)) keys.push(k);
    }
    return keys.sort();
  };
  const readCache = (id) => {
    try {
      const raw = localStorage.getItem(cachePrefix + id);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  };
  const seedCache = (id, at, messages) => localStorage.setItem(cachePrefix + id, JSON.stringify({ at, messages }));
  // 配额模拟：真实 localStorage 数据 + 可注入的 QuotaExceededError（仅测试页内生效）。
  const storageProto = Storage.prototype;
  const rawStorageSet = storageProto.setItem;
  const rawStorageGet = storageProto.getItem;
  const quotaSim = { limit: Infinity, rejectAll: false };
  const storageUsed = () => {
    let n = 0;
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k !== null) n += k.length + (rawStorageGet.call(localStorage, k) || "").length;
    }
    return n;
  };
  storageProto.setItem = function (key, value) {
    if (this === localStorage) {
      if (quotaSim.rejectAll) throw new DOMException("simulated quota", "QuotaExceededError");
      if (Number.isFinite(quotaSim.limit)) {
        const old = rawStorageGet.call(this, key);
        const freed = old === null ? 0 : String(key).length + old.length;
        const add = String(key).length + String(value).length;
        if (storageUsed() >= quotaSim.limit || storageUsed() - freed + add > quotaSim.limit) {
          throw new DOMException("simulated quota", "QuotaExceededError");
        }
      }
    }
    return rawStorageSet.call(this, key, value);
  };
  const setQuotaFull = () => { quotaSim.rejectAll = false; quotaSim.limit = storageUsed(); };
  const setQuotaPermanent = () => { quotaSim.limit = Infinity; quotaSim.rejectAll = true; };
  const clearQuota = () => { quotaSim.limit = Infinity; quotaSim.rejectAll = false; };
  const closeFirstRun = () => {
    const el = document.getElementById("first-run");
    if (el && !el.hidden) document.getElementById("first-run-close")?.click();
  };
  const openSettingsUi = () => {
    closeFirstRun();
    const panel = document.getElementById("settings");
    if (!panel || panel.hidden) document.getElementById("btn-settings").click();
  };
  const pickSetting = (rowId, value) => {
    openSettingsUi();
    const input = document.querySelector('#settings-extra input[name="' + rowId + '"][value="' + value + '"]');
    if (!input) throw new Error("missing setting " + rowId + "=" + value);
    input.click();
  };
  const settingChecked = (rowId, value) => {
    const input = document.querySelector('#settings-extra input[name="' + rowId + '"][value="' + value + '"]');
    return Boolean(input && input.checked);
  };
  const data = {};
  let delayed = null;
  const json = (body, status = 200) =>
    Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
  const realFetch = window.fetch.bind(window);
  window.fetch = (input, init = {}) => {
    const url = typeof input === "string" ? input : String(input && input.url);
    const method = (init && init.method) || "GET";
    const u = new URL(url, location.origin);
    const hm = /^\\/v1\\/sessions\\/([^/]+)\\/history$/.exec(u.pathname);
    if (hm) {
      const id = decodeURIComponent(hm[1]);
      const kind = u.searchParams.get("before") ? "older" : "latest";
      const cfg = data[id] || {};
      if (delayed && delayed.id === id && (!delayed.kind || delayed.kind === kind) && !delayed.consumed) {
        delayed.consumed = true;
        delayed.started?.();
        return delayed.promise.then(() => json(kind === "older" ? cfg.older ?? emptyPage() : cfg.latest ?? emptyPage()));
      }
      return json(kind === "older" ? cfg.older ?? emptyPage() : cfg.latest ?? emptyPage());
    }
    const sm = /^\\/v1\\/sessions\\/([^/]+)\\/(state|stats|marks)$/.exec(u.pathname);
    if (sm) {
      if (sm[2] === "state") return json({});
      if (sm[2] === "stats") return json({ stats: null });
      return json({ marks: [], truncated: false });
    }
    const dm = /^\\/v1\\/sessions\\/([^/]+)$/.exec(u.pathname);
    if (dm && method === "GET") {
      return json({ session: { id: decodeURIComponent(dm[1]), cwd: "/tmp/proj", title: "fixture" }, live: false, viewer: null });
    }
    return realFetch(input, init);
  };
  const emptyPage = () => ({ messages: [], total: 0, nextBefore: null });
  const delayHistory = (id, kind = "latest") => {
    const d = { id, kind, consumed: false, promise: null, resolve: null, started: null };
    d.promise = new Promise((resolve) => { d.resolve = resolve; });
    delayed = d;
    return d;
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
`;

const PAGE_MAIN = `(async () => {
  ${PAGE_HELPERS}
  const { state } = await import("/state.js");
  const sess = await import("/sessions.js");
  const timeline = await import("/timeline.js");
  const net = await import("/net.js");
  const box = document.getElementById("messages");

  // ---------- A) 默认设置（真实 UI）与首屏缓存/主机优先 ----------
  openSettingsUi();
  check("默认设置 UI：缓存开（1）", settingChecked("cacheEnabled", "1"));
  check("默认设置 UI：保留 7 天", settingChecked("cacheRetentionDays", "7"));
  document.getElementById("settings-close")?.click();

  data["s:HOST"] = {
    latest: { messages: [msg("m2", "host-updated-m2"), msg("m3", "host-new-m3")], total: 3, nextBefore: "m2" },
    older: { messages: [msg("m1", "older-m1")], total: 3, nextBefore: null },
  };
  seedCache("s:HOST", Date.now(), [msg("m1", "cache-m1"), msg("m2", "cache-stale-m2")]);
  const dHost = delayHistory("s:HOST", "latest");
  const pHost = sess.openSession("s:HOST");
  check(
    "首屏先用持久缓存渲染（网络未回）",
    box.textContent.includes("cache-m1") && box.textContent.includes("cache-stale-m2"),
    box.textContent.slice(0, 120),
  );
  dHost.resolve();
  await pHost;
  check(
    "主机最新覆盖缓存重叠段并合并新消息",
    box.textContent.includes("host-updated-m2") && box.textContent.includes("host-new-m3") && !box.textContent.includes("cache-stale-m2"),
  );
  const hostSaved = readCache("s:HOST");
  check(
    "主机优先后持久缓存同步为主机最新内容",
    JSON.stringify((hostSaved?.messages ?? []).map((m) => [m.entryId, m.text])) ===
      JSON.stringify([["m1", "cache-m1"], ["m2", "host-updated-m2"], ["m3", "host-new-m3"]]),
    JSON.stringify((hostSaved?.messages ?? []).map((m) => [m.entryId, m.text])),
  );

  // ---------- B) 设置面关闭缓存：清理内存/存储、保草稿偏好、不回填 ----------
  localStorage.setItem("pihub.draft.s:HOST", "未发草稿-不要删");
  localStorage.setItem("pihub.theme", "dark");
  localStorage.setItem("pihub.fontScale", "large");
  pickSetting("cacheEnabled", "0");
  check("设置面关闭后 localStorage 记 0", localStorage.getItem("pihub.cacheEnabled") === "0");
  check("关闭缓存立即清理历史缓存", cacheKeys().length === 0, cacheKeys().join(","));
  check(
    "关闭缓存不删未发草稿与偏好",
    localStorage.getItem("pihub.draft.s:HOST") === "未发草稿-不要删" &&
      localStorage.getItem("pihub.theme") === "dark" &&
      localStorage.getItem("pihub.fontScale") === "large",
  );

  data["s:OFF"] = { latest: { messages: [msg("o1", "off-fresh-1")], total: 1, nextBefore: null } };
  await sess.openSession("s:OFF");
  await tick();
  check("关闭后打开会话仍显示主机历史", box.textContent.includes("off-fresh-1"));
  check("关闭后打开会话不回填持久缓存", localStorage.getItem("pihub.history.s:OFF") === null);

  data["s:OFFPAGE"] = {
    latest: { messages: [msg("p3", "page-3"), msg("p4", "page-4")], total: 4, nextBefore: "p3" },
    older: { messages: [msg("p1", "page-1"), msg("p2", "page-2")], total: 4, nextBefore: null },
  };
  await sess.openSession("s:OFFPAGE");
  await tick();
  check("关闭后翻页前 hasMore", state.historyHasMore === true);
  await timeline.loadOlderHistory();
  await tick();
  check("关闭后翻页仍能加载更早", state.historyRaw.length === 4 && box.textContent.includes("page-1"));
  check("关闭后翻页不回填持久缓存", localStorage.getItem("pihub.history.s:OFFPAGE") === null);

  await sess.openSession("s:OFF");
  await tick();
  data["s:OFF"] = { latest: { messages: [msg("o1", "off-fresh-1"), msg("o2", "off-reconnect-2")], total: 2, nextBefore: null } };
  await net.reloadAfterGap("s:OFF");
  await tick();
  check("关闭后重连仍能刷新历史", box.textContent.includes("off-reconnect-2"));
  check("关闭后重连不回填持久缓存", localStorage.getItem("pihub.history.s:OFF") === null);

  // 迟到请求：请求发出时缓存是开的，响应回来前用户已关闭并清理 ⇒ 响应不得回填。
  pickSetting("cacheEnabled", "1");
  check("切回缓存开：设置记 1", localStorage.getItem("pihub.cacheEnabled") === "1");
  data["s:ON"] = { latest: { messages: [msg("on1", "on-fresh")], total: 1, nextBefore: null } };
  await sess.openSession("s:ON");
  await tick();
  check("重新开启后正常会话写入缓存", readCache("s:ON")?.messages?.[0]?.text === "on-fresh");

  data["s:LATE"] = { latest: { messages: [msg("l1", "late-fresh")], total: 1, nextBefore: null } };
  const dLate = delayHistory("s:LATE", "latest");
  const pLate = sess.openSession("s:LATE");
  pickSetting("cacheEnabled", "0");
  dLate.resolve();
  await pLate;
  await tick();
  check("迟到首屏响应在关闭后不回填持久缓存", localStorage.getItem("pihub.history.s:LATE") === null);
  check("迟到响应仍正常显示主机历史（不丢实时视图）", box.textContent.includes("late-fresh"));

  // 迟到翻页响应同理。
  data["s:LATEPAGE"] = {
    latest: { messages: [msg("lp3", "late-page-3"), msg("lp4", "late-page-4")], total: 4, nextBefore: "lp3" },
    older: { messages: [msg("lp1", "late-page-1"), msg("lp2", "late-page-2")], total: 4, nextBefore: null },
  };
  pickSetting("cacheEnabled", "1");
  await sess.openSession("s:LATEPAGE");
  await tick();
  check("迟到翻页用例前已写入缓存", readCache("s:LATEPAGE") !== null);
  const dLatePage = delayHistory("s:LATEPAGE", "older");
  const pLatePage = timeline.loadOlderHistory();
  pickSetting("cacheEnabled", "0");
  dLatePage.resolve();
  await pLatePage;
  await tick();
  check("迟到翻页响应在关闭后不回填持久缓存", localStorage.getItem("pihub.history.s:LATEPAGE") === null);

  // ---------- C) 0 天按界面「不保留」执行（不是底层 TTL=0 不清理） ----------
  localStorage.setItem("pihub.draft.s:ZERO", "草稿保留");
  localStorage.setItem("pihub.theme", "light");
  pickSetting("cacheEnabled", "1");
  data["s:ZERO"] = { latest: { messages: [msg("z1", "zero-before")], total: 1, nextBefore: null } };
  await sess.openSession("s:ZERO");
  await tick();
  check("0 天设置前存在缓存", readCache("s:ZERO") !== null);
  pickSetting("cacheRetentionDays", "0");
  check("设置面 0 天记 0", localStorage.getItem("pihub.cacheRetentionDays") === "0");
  check("选 0 天立即清理历史缓存", cacheKeys().length === 0, cacheKeys().join(","));
  check(
    "选 0 天不删草稿与偏好",
    localStorage.getItem("pihub.draft.s:ZERO") === "草稿保留" && localStorage.getItem("pihub.theme") === "light",
  );
  data["s:ZERO2"] = { latest: { messages: [msg("z2", "zero-after")], total: 1, nextBefore: null } };
  await sess.openSession("s:ZERO2");
  await tick();
  check("0 天后打开会话显示主机历史", box.textContent.includes("zero-after"));
  check("0 天后打开会话不写持久缓存", localStorage.getItem("pihub.history.s:ZERO2") === null);

  seedCache("s:ZEROSEED", Date.now(), [msg("zs1", "zero-seed-should-not-read")]);
  data["s:ZEROSEED"] = { latest: emptyPage() };
  const dZero = delayHistory("s:ZEROSEED", "latest");
  const pZero = sess.openSession("s:ZEROSEED");
  check("0 天不读残留持久缓存（首屏为空/不出现旧内容）", !box.textContent.includes("zero-seed-should-not-read"));
  check("0 天打开时清掉残留持久缓存（不留存）", localStorage.getItem("pihub.history.s:ZEROSEED") === null);
  dZero.resolve();
  await pZero;
  await tick();

  // ---------- D) 边界时钟：30 天第 8 天 / 30 天 / 7 天边界 + 切换保留期清理 ----------
  pickSetting("cacheRetentionDays", "30");
  check("设置面保留期切到 30", localStorage.getItem("pihub.cacheRetentionDays") === "30");
  const realNow = Date.now;
  const T0 = 1_700_000_000_000;
  Date.now = () => T0;
  const inspect = async (id, at, marker) => {
    seedCache(id, at, [msg(id + "-old", marker)]);
    data[id] = { latest: emptyPage() };
    const d = delayHistory(id, "latest");
    const p = sess.openSession(id);
    const shown = box.textContent.includes(marker);
    const keyBeforeResolve = localStorage.getItem(cachePrefix + id) !== null;
    d.resolve();
    await p;
    await tick();
    return { shown, keyBeforeResolve, keyAfter: localStorage.getItem(cachePrefix + id) !== null };
  };
  try {
    const d30d8 = await inspect("s:D30D8", T0 - 8 * DAY, "thirty-day8-marker");
    check("保留 30 天：第 8 天缓存仍在且首屏可见（旧实现会误清）", d30d8.shown && d30d8.keyBeforeResolve && d30d8.keyAfter, JSON.stringify(d30d8));
    const d30edge = await inspect("s:D30EDGE", T0 - 30 * DAY, "thirty-edge-marker");
    check("保留 30 天：恰好 30 天边界仍保留", d30edge.shown && d30edge.keyBeforeResolve && d30edge.keyAfter, JSON.stringify(d30edge));
    const d30over = await inspect("s:D30OVER", T0 - 30 * DAY - 1, "thirty-over-marker");
    check("保留 30 天：超过 30 天 1ms 即过期清除且不回显", !d30over.shown && !d30over.keyBeforeResolve && !d30over.keyAfter, JSON.stringify(d30over));

    seedCache("s:PRUNE7", T0 - 8 * DAY, [msg("p7", "prune-8d")]);
    pickSetting("cacheRetentionDays", "7");
    check("设置面保留期切到 7", localStorage.getItem("pihub.cacheRetentionDays") === "7");
    check("30→7 天切换立即清掉超过 7 天的缓存", localStorage.getItem(cachePrefix + "s:PRUNE7") === null);
    check("保留期切换不删草稿", localStorage.getItem("pihub.draft.s:ZERO") === "草稿保留");

    const d7edge = await inspect("s:D7EDGE", T0 - 7 * DAY, "seven-edge-marker");
    check("保留 7 天：恰好 7 天边界仍保留", d7edge.shown && d7edge.keyBeforeResolve && d7edge.keyAfter, JSON.stringify(d7edge));
    const d7over = await inspect("s:D7OVER", T0 - 7 * DAY - 1, "seven-over-marker");
    check("保留 7 天：超过 7 天 1ms 即过期清除且不回显", !d7over.shown && !d7over.keyBeforeResolve && !d7over.keyAfter, JSON.stringify(d7over));
  } finally {
    Date.now = realNow;
    delayed = null;
  }

  // ---------- E) 设置面「清理本地缓存」按钮：只清历史缓存，草稿/偏好保留 ----------
  pickSetting("cacheRetentionDays", "7");
  data["s:CLEAR"] = { latest: { messages: [msg("c1", "clear-me")], total: 1, nextBefore: null } };
  await sess.openSession("s:CLEAR");
  await tick();
  localStorage.setItem("pihub.draft.s:CLEAR", "清理时不能删的草稿");
  localStorage.setItem("pihub.theme", "dark");
  openSettingsUi();
  const statsBefore = document.getElementById("settings-cache")?.textContent ?? "";
  check("清理前存在缓存键", cacheKeys().length >= 1, cacheKeys().join(","));
  document.getElementById("btn-clear-cache").click();
  check("点清理本地缓存后历史缓存清空", cacheKeys().length === 0, cacheKeys().join(","));
  check(
    "清理缓存不删未发草稿与主题偏好",
    localStorage.getItem("pihub.draft.s:CLEAR") === "清理时不能删的草稿" && localStorage.getItem("pihub.theme") === "dark",
  );
  const statsAfter = document.getElementById("settings-cache")?.textContent ?? "";
  check("清理后缓存统计刷新", statsBefore !== statsAfter || statsAfter.length > 0);

  // ---------- F) 配额写满（历史缓存占满、缓存偏好键缺省）：设置必须按需腾位落盘 ----------
  const resetCacheScenario = () => {
    document.getElementById("settings-close")?.click();
    clearQuota();
    localStorage.removeItem("pihub.cacheEnabled");
    localStorage.removeItem("pihub.cacheRetentionDays");
    for (const k of cacheKeys()) localStorage.removeItem(k);
    localStorage.setItem("pihub.draft.s:QUOTA", "配额满也要保留的草稿");
    localStorage.setItem("pihub.theme", "dark");
    localStorage.setItem("pihub.fontScale", "large");
  };
  const keepCheck = () =>
    localStorage.getItem("pihub.draft.s:QUOTA") === "配额满也要保留的草稿" &&
    localStorage.getItem("pihub.theme") === "dark" &&
    localStorage.getItem("pihub.fontScale") === "large";

  // F1) 开关缺省=开 → 配额满时关闭必须落盘、清光历史、阻止迟到回填
  resetCacheScenario();
  seedCache("s:QOFF1", Date.now(), [msg("qo1", "quota-off-1")]);
  seedCache("s:QOFF2", Date.now(), [msg("qo2", "quota-off-2")]);
  setQuotaFull();
  pickSetting("cacheEnabled", "0");
  check("配额满：缺省开关写 0 落盘", localStorage.getItem("pihub.cacheEnabled") === "0", String(localStorage.getItem("pihub.cacheEnabled")));
  check("配额满：关闭设置 UI 显示 0", settingChecked("cacheEnabled", "0"));
  check("配额满：关闭后历史缓存全部清除", cacheKeys().length === 0, cacheKeys().join(","));
  check("配额满：关闭后草稿/偏好仍在", keepCheck());
  clearQuota();
  data["s:QLATEOFF"] = { latest: { messages: [msg("qlo1", "late-off-quota")], total: 1, nextBefore: null } };
  const dQOff = delayHistory("s:QLATEOFF", "latest");
  const pQOff = sess.openSession("s:QLATEOFF");
  dQOff.resolve();
  await pQOff;
  await tick();
  check("配额满关闭后：迟到首屏不回填持久缓存", localStorage.getItem("pihub.history.s:QLATEOFF") === null);

  // F2) 保留期缺省=7 → 配额满时选 0 天必须落盘、清光历史、阻止迟到回填
  resetCacheScenario();
  seedCache("s:QZERO1", Date.now(), [msg("qz1", "quota-zero-1")]);
  seedCache("s:QZERO2", Date.now(), [msg("qz2", "quota-zero-2")]);
  setQuotaFull();
  pickSetting("cacheRetentionDays", "0");
  check("配额满：缺省保留期写 0 落盘", localStorage.getItem("pihub.cacheRetentionDays") === "0", String(localStorage.getItem("pihub.cacheRetentionDays")));
  check("配额满：0 天设置 UI 显示 0", settingChecked("cacheRetentionDays", "0"));
  check("配额满：0 天后历史缓存全部清除", cacheKeys().length === 0, cacheKeys().join(","));
  check("配额满：0 天后草稿/偏好仍在", keepCheck());
  clearQuota();
  data["s:QLATEZERO"] = { latest: { messages: [msg("qlz1", "late-zero-quota")], total: 1, nextBefore: null } };
  const dQZero = delayHistory("s:QLATEZERO", "latest");
  const pQZero = sess.openSession("s:QLATEZERO");
  dQZero.resolve();
  await pQZero;
  await tick();
  check("配额满 0 天后：迟到首屏不回填持久缓存", localStorage.getItem("pihub.history.s:QLATEZERO") === null);

  // F3) 30 天切 7 天：配额满只腾一条可重建缓存，不无条件清光有效历史
  resetCacheScenario();
  localStorage.setItem("pihub.cacheRetentionDays", "30");
  seedCache("s:Q7KEEP", Date.now(), [msg("q7k", "quota-seven-keep")]);
  seedCache("s:Q7SPARE", Date.now(), [msg("q7s", "quota-seven-spare")]);
  setQuotaFull();
  pickSetting("cacheRetentionDays", "7");
  check("配额满：保留期改 7 落盘", localStorage.getItem("pihub.cacheRetentionDays") === "7", String(localStorage.getItem("pihub.cacheRetentionDays")));
  check("配额满：改 7 后设置 UI 显示 7", settingChecked("cacheRetentionDays", "7"));
  check("配额满：改 7 只腾必要缓存，未清光有效历史", cacheKeys().length === 1 && localStorage.getItem(cachePrefix + "s:Q7KEEP") !== null, cacheKeys().join(","));
  check("配额满：改 7 后草稿/偏好仍在", keepCheck());
  clearQuota();

  // F4) 缺省 7 天 → 配额满时选 30 天必须落盘并保留第 8 天有效缓存
  resetCacheScenario();
  seedCache("s:Q30KEEP", Date.now() - 8 * DAY, [msg("q30k", "quota-thirty-keep")]);
  seedCache("s:Q30SPARE", Date.now(), [msg("q30s", "quota-thirty-spare")]);
  setQuotaFull();
  pickSetting("cacheRetentionDays", "30");
  check("配额满：缺省保留期写 30 落盘", localStorage.getItem("pihub.cacheRetentionDays") === "30", String(localStorage.getItem("pihub.cacheRetentionDays")));
  check("配额满：设置 30 后 UI 显示 30", settingChecked("cacheRetentionDays", "30"));
  check("配额满：30 天保留第 8 天有效缓存，只腾必要一条", cacheKeys().length === 1 && localStorage.getItem(cachePrefix + "s:Q30KEEP") !== null, cacheKeys().join(","));
  check("配额满：设置 30 后草稿/偏好仍在", keepCheck());
  clearQuota();

  // F5) 永久拒写：不得假报已存/已清理，UI 回到真实存储值
  resetCacheScenario();
  seedCache("s:QPERM", Date.now(), [msg("qp1", "quota-perm")]);
  const toastEl = document.getElementById("toast");
  toastEl.textContent = "";
  toastEl.hidden = true;
  setQuotaPermanent();
  pickSetting("cacheEnabled", "0");
  const toastPerm = toastEl.textContent || "";
  check(
    "永久拒写：缓存开关未落盘时不显示为已关闭",
    localStorage.getItem("pihub.cacheEnabled") === null && settingChecked("cacheEnabled", "1"),
    "stored=" + localStorage.getItem("pihub.cacheEnabled") + " toast=" + toastPerm,
  );
  check("永久拒写：提示保存失败而非已存/已清理", /失败|failed/i.test(toastPerm) && !/已清理|cleared/i.test(toastPerm), toastPerm);
  check("永久拒写：草稿/偏好仍在", keepCheck());
  clearQuota();

  return JSON.stringify({ results, errors: window.__errs || [] });
})()`;

const PAGE_RELOAD_SETUP = `(async () => {
  ${PAGE_HELPERS}
  openSettingsUi();
  pickSetting("cacheEnabled", "0");
  localStorage.setItem("pihub.draft.s:RELOAD", "刷新也保留的草稿");
  localStorage.setItem("pihub.theme", "dark");
  seedCache("s:RELOAD", Date.now(), [msg("r-old", "stale-cache-after-off")]);
  check("刷新前：缓存关闭设置已落盘", localStorage.getItem("pihub.cacheEnabled") === "0");
  check("刷新前：人为留下残留历史缓存", localStorage.getItem("pihub.history.s:RELOAD") !== null);
  return JSON.stringify({ results, errors: window.__errs || [] });
})()`;

const PAGE_RELOAD_AFTER = `(async () => {
  ${PAGE_HELPERS}
  data["s:RELOAD"] = { latest: { messages: [msg("r1", "reload-host-fresh")], total: 1, nextBefore: null } };
  const box = document.getElementById("messages");
  openSettingsUi();
  check("刷新后设置 UI 仍是缓存关", settingChecked("cacheEnabled", "0"));
  document.getElementById("settings-close")?.click();
  const d = delayHistory("s:RELOAD", "latest");
  const p = (await import("/sessions.js")).openSession("s:RELOAD");
  check("刷新后关闭态不读取残留持久缓存", !box.textContent.includes("stale-cache-after-off"));
  check("刷新后关闭态清掉残留持久缓存（不回填）", localStorage.getItem("pihub.history.s:RELOAD") === null);
  d.resolve();
  await p;
  await tick();
  check("刷新后仍显示主机历史", box.textContent.includes("reload-host-fresh"));
  check("刷新后不回填持久缓存", localStorage.getItem("pihub.history.s:RELOAD") === null);
  check("刷新后草稿与主题偏好仍在", localStorage.getItem("pihub.draft.s:RELOAD") === "刷新也保留的草稿" && localStorage.getItem("pihub.theme") === "dark");
  return JSON.stringify({ results, errors: window.__errs || [] });
})()`;

const PAGE_QUOTA_RELOAD_SETUP = `(async () => {
  ${PAGE_HELPERS}
  clearQuota();
  localStorage.removeItem("pihub.cacheEnabled");
  localStorage.removeItem("pihub.cacheRetentionDays");
  for (const k of cacheKeys()) localStorage.removeItem(k);
  localStorage.setItem("pihub.draft.s:QRELOAD", "配额满刷新也保留的草稿");
  localStorage.setItem("pihub.theme", "dark");
  seedCache("s:QRELOAD", Date.now(), [msg("qr0", "quota-reload-old")]);
  seedCache("s:QRELOAD2", Date.now(), [msg("qr02", "quota-reload-old2")]);
  setQuotaFull();
  pickSetting("cacheEnabled", "0");
  check("配额满刷新前：缓存关闭设置已落盘", localStorage.getItem("pihub.cacheEnabled") === "0", String(localStorage.getItem("pihub.cacheEnabled")));
  check("配额满刷新前：历史缓存已清除", cacheKeys().length === 0, cacheKeys().join(","));
  clearQuota();
  seedCache("s:QRELOAD", Date.now(), [msg("qr-old", "stale-quota-cache")]);
  check("配额满刷新前：人为留下残留缓存以验刷新后不读", localStorage.getItem("pihub.history.s:QRELOAD") !== null);
  return JSON.stringify({ results, errors: window.__errs || [] });
})()`;

const PAGE_QUOTA_RELOAD_AFTER = `(async () => {
  ${PAGE_HELPERS}
  data["s:QRELOAD"] = { latest: { messages: [msg("qr1", "quota-reload-host-fresh")], total: 1, nextBefore: null } };
  const box = document.getElementById("messages");
  openSettingsUi();
  check("配额满刷新后：设置 UI 仍是缓存关", settingChecked("cacheEnabled", "0"));
  document.getElementById("settings-close")?.click();
  const d = delayHistory("s:QRELOAD", "latest");
  const p = (await import("/sessions.js")).openSession("s:QRELOAD");
  check("配额满刷新后：关闭态不读取残留缓存", !box.textContent.includes("stale-quota-cache"));
  check("配额满刷新后：关闭态清掉残留缓存", localStorage.getItem("pihub.history.s:QRELOAD") === null);
  d.resolve();
  await p;
  await tick();
  check("配额满刷新后：仍显示主机历史", box.textContent.includes("quota-reload-host-fresh"));
  check("配额满刷新后：不回填持久缓存", localStorage.getItem("pihub.history.s:QRELOAD") === null);
  check("配额满刷新后：草稿与主题偏好仍在", localStorage.getItem("pihub.draft.s:QRELOAD") === "配额满刷新也保留的草稿" && localStorage.getItem("pihub.theme") === "dark");
  return JSON.stringify({ results, errors: window.__errs || [] });
})()`;

const PAGE_QUOTA_ZERO_SETUP = `(async () => {
  ${PAGE_HELPERS}
  clearQuota();
  localStorage.removeItem("pihub.cacheEnabled");
  localStorage.removeItem("pihub.cacheRetentionDays");
  for (const k of cacheKeys()) localStorage.removeItem(k);
  localStorage.setItem("pihub.draft.s:QZRELOAD", "0 天配额满刷新也保留的草稿");
  localStorage.setItem("pihub.theme", "dark");
  seedCache("s:QZRELOAD", Date.now(), [msg("qzr0", "quota-zero-reload-old")]);
  seedCache("s:QZRELOAD2", Date.now(), [msg("qzr02", "quota-zero-reload-old2")]);
  setQuotaFull();
  pickSetting("cacheRetentionDays", "0");
  check("配额满 0 天刷新前：保留期 0 已落盘", localStorage.getItem("pihub.cacheRetentionDays") === "0", String(localStorage.getItem("pihub.cacheRetentionDays")));
  check("配额满 0 天刷新前：历史缓存已清除", cacheKeys().length === 0, cacheKeys().join(","));
  clearQuota();
  seedCache("s:QZRELOAD", Date.now(), [msg("qzr-old", "stale-zero-quota-cache")]);
  check("配额满 0 天刷新前：人为留下残留缓存", localStorage.getItem("pihub.history.s:QZRELOAD") !== null);
  return JSON.stringify({ results, errors: window.__errs || [] });
})()`;

const PAGE_QUOTA_ZERO_AFTER = `(async () => {
  ${PAGE_HELPERS}
  data["s:QZRELOAD"] = { latest: { messages: [msg("qzr1", "quota-zero-reload-host-fresh")], total: 1, nextBefore: null } };
  const box = document.getElementById("messages");
  openSettingsUi();
  check("配额满 0 天刷新后：设置 UI 仍是保留期 0", settingChecked("cacheRetentionDays", "0"));
  document.getElementById("settings-close")?.click();
  const d = delayHistory("s:QZRELOAD", "latest");
  const p = (await import("/sessions.js")).openSession("s:QZRELOAD");
  check("配额满 0 天刷新后：不读取残留缓存", !box.textContent.includes("stale-zero-quota-cache"));
  check("配额满 0 天刷新后：清掉残留缓存", localStorage.getItem("pihub.history.s:QZRELOAD") === null);
  d.resolve();
  await p;
  await tick();
  check("配额满 0 天刷新后：仍显示主机历史", box.textContent.includes("quota-zero-reload-host-fresh"));
  check("配额满 0 天刷新后：不回填持久缓存", localStorage.getItem("pihub.history.s:QZRELOAD") === null);
  check("配额满 0 天刷新后：草稿与主题偏好仍在", localStorage.getItem("pihub.draft.s:QZRELOAD") === "0 天配额满刷新也保留的草稿" && localStorage.getItem("pihub.theme") === "dark");
  return JSON.stringify({ results, errors: window.__errs || [] });
})()`;

async function openPage(base, phases) {
  const profile = tempDir("pi-hub-cache-profile-");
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
    const evaluate = async (expression, context) => {
      const res = await send("script.evaluate", {
        expression,
        target: { context },
        awaitPromise: true,
        resultOwnership: "none",
      });
      if (res?.type === "exception") throw new Error(`页面求值异常：${res.exceptionDetails?.text ?? JSON.stringify(res).slice(0, 300)}`);
      if (!res?.result?.value) throw new Error(`页面求值没有返回值：${JSON.stringify(res).slice(0, 400)}`);
      return res.result.value;
    };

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
    const out = [];
    for (const expression of phases) {
      await send("browsingContext.navigate", { context, url: base, wait: "complete" });
      const waitStart = Date.now();
      let ready = false;
      while (!ready && Date.now() - waitStart < 12000) {
        await new Promise((r) => setTimeout(r, 150));
        try {
          ready = await evaluate(
            `Boolean(window.__errs && document.readyState === "complete" && document.getElementById("app") && !document.getElementById("app").hidden && !document.getElementById("boot"))`,
            context,
          );
        } catch {
          ready = false;
        }
      }
      if (!ready) throw new Error("页面未在超时内就绪（app 未显示）");
      const raw = await evaluate(expression, context);
      out.push(JSON.parse(raw));
    }
    ws.close();
    return out;
  } finally {
    try {
      if (ff.exitCode === null) ff.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }
}

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const skip = (name, detail = "") => {
  console.log(`SKIP ${name}${detail ? ` — ${detail}` : ""}`);
  process.exit(77);
};

if (!fs.existsSync(FIREFOX)) skip("web-cache-settings（缺 Firefox）", `找不到 ${FIREFOX}；装 firefox 或设 PI_FIREFOX_BIN`);

// 默认跑当前源码；PI_HUB_CACHE_WEB_ROOT 可指向另解出的旧版 web 目录做前后对照。
process.env.PI_HUB_WEB_ROOT = process.env.PI_HUB_CACHE_WEB_ROOT
  ? path.resolve(process.env.PI_HUB_CACHE_WEB_ROOT)
  : path.resolve(REPO, "packages", "web");
const { createHubServer } = await import("../src/server.mjs");
const hub = createHubServer({});
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}/`;

let total = 0;
try {
  const groups = [
    { label: "", phases: [PAGE_MAIN] },
    { label: "跨刷新：", phases: [PAGE_RELOAD_SETUP, PAGE_RELOAD_AFTER] },
    { label: "配额满跨刷新关闭：", phases: [PAGE_QUOTA_RELOAD_SETUP, PAGE_QUOTA_RELOAD_AFTER] },
    { label: "配额满跨刷新 0 天：", phases: [PAGE_QUOTA_ZERO_SETUP, PAGE_QUOTA_ZERO_AFTER] },
  ];
  for (const group of groups) {
    let obsList = [];
    let err = "";
    try {
      obsList = await openPage(base, group.phases);
    } catch (e) {
      err = e.message;
    }
    if (!obsList.length) {
      check(`${group.label}页面跑完了`, false, err);
      continue;
    }
    for (const obs of obsList) {
      for (const [name, ok, detail] of obs.results) check(`${group.label}${name}`, ok, detail);
      const errs = obs.errors ?? [];
      check(`${group.label}页面无脚本错误（window.__errs 为空）`, errs.length === 0, errs[0]?.split("\n")[0] ?? "");
      total += obs.results.length;
    }
  }
} finally {
  try {
    await hub.close?.();
  } catch {
    /* ignore */
  }
}

console.log(failures ? `\nWEB-CACHE-SETTINGS: FAIL (${failures})` : `\nWEB-CACHE-SETTINGS: OK（${total} 条判据）`);
process.exit(failures ? 1 : 0);
