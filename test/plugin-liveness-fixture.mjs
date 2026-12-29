#!/usr/bin/env node
/**
 * A2 真实插件 liveness 夹具（不是扫描插件状态文件）：插件按会话注册/注销通用 provider，
 * 用自己的等待判据（timer / bg / cancel）决定 isActive；Hub 只消费私有 RPC status 帧 + lease 语义。
 *
 * 覆盖：timer 到期、bg 结束、取消、切会话（按 sessionId 隔离）、reload（旧 provider/held 不残留）、
 * 以及负例：POST /v1/sessions/:id/lease 只 touch，不算后台工作，settled 仍即时释放。
 * 纯 Node 假 child 帧，不 spawn 真 pi、不联网、不读真实会话库。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock } from "node:test";
import install from "../extensions/hub-tree.js";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-plugin-liveness-"));
process.env.PI_HUB = "1";
process.env.PI_HUB_CONFIG_DIR = path.join(TMP, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(TMP, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = path.join(TMP, "sessions");
process.env.PI_HUB_WEB = "off";
for (const d of [process.env.PI_HUB_CONFIG_DIR, process.env.PI_HUB_UPLOAD_DIR, process.env.PI_CODING_AGENT_SESSION_DIR]) {
  fs.mkdirSync(d, { recursive: true });
}

const { LiveSession } = await import("../src/pi-session.mjs");
const { createHubServer } = await import("../src/server.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const KEY = Symbol.for("@agegr/pi-web/session-liveness/v1");

/** 夹具插件：自己的等待判据（timer 未到期 / 后台任务未完成 / 未取消），按会话各自持有状态。 */
function makeWaitingPlugin() {
  const state = new Map(); // sessionId -> {timer, bg}
  const entry = (id) => {
    if (!state.has(id)) state.set(id, { timer: false, bg: 0 });
    return state.get(id);
  };
  return {
    startTimer(id) { entry(id).timer = true; },
    expireTimer(id) { entry(id).timer = false; },
    startBg(id) { entry(id).bg += 1; },
    finishBg(id) { entry(id).bg = Math.max(0, entry(id).bg - 1); },
    cancel(id) { const e = entry(id); e.timer = false; e.bg = 0; },
    provider(id) {
      return { sessionId: id, isActive: () => { const e = entry(id); return e.timer === true || e.bg > 0; } };
    },
  };
}

const hooks = {};
const pi = { registerCommand() {}, on: (name, fn) => { hooks[name] = fn; } };
const send = (s, record) => s.onStdout(JSON.stringify(record) + "\n");
const settle = async (s) => {
  hooks.agent_settled?.();
  send(s, { type: "agent_settled", aborted: false });
  await sleep(15); // 让 registry 的 settled release 微任务跑完
};
const makeCtx = (session) => ({
  mode: "rpc",
  sessionManager: { getSessionId: () => session.id },
  ui: {
    setStatus(statusKey, statusText) {
      // 真实 RPC 路径：扩展 ui.setStatus → RPC 帧 → LiveSession#route 的私有后台信号（不进 ring）。
      send(session, { type: "extension_ui_request", id: `private-${session.id}`, method: "setStatus", statusKey, statusText });
    },
  },
});

let tick = null;
let intervalMs = null;
mock.method(globalThis, "setInterval", (fn, ms) => {
  tick = fn;
  intervalMs = ms;
  return { unref() {}, id: "fixture" };
});

const hub = createHubServer({
  fetchJson: async () => ({ tag_name: "v0.0.0" }),
  livenessScanMs: 0,
  reaperIntervalMs: 0,
  autoUpdateIntervalMs: 0,
});
hub.registry.createSession = (opts) => {
  const s = new LiveSession({ ...opts, noToken: true });
  s.start = async () => { s.state.status = "idle"; s.ready = true; };
  return s;
};
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };
const api = async (method, p, body) => {
  const res = await fetch(base + p, {
    method,
    headers: { ...auth, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

try {
  // 静态阴性控制：Hub 侧插件保活只走通用 provider 边界，不扫描插件工作目录/任务文件。
  const livenessSrc = fs.readFileSync(new URL("../src/plugin-boundary/session-liveness.mjs", import.meta.url), "utf8");
  check(
    "通用 provider 边界不扫描插件状态（无 fs/readdir/工作目录读取）",
    !/node:fs|readFile|readdir|existsSync|auto-status|\.pi\/auto/.test(livenessSrc),
  );

  install(pi);
  const registry = globalThis[KEY];
  check("扩展 factory 安装通用 provider 注册表", registry?.version === 1 && typeof registry.register === "function");

  const plugin = makeWaitingPlugin();
  const disposers = [];
  const open = async (id) => {
    const s = await hub.registry.open({ id, cwd: TMP });
    return s;
  };
  const register = (id) => {
    const dispose = registry.register(plugin.provider(id));
    disposers.push(dispose);
    return dispose;
  };
  // 首次注册后才启动 5s 心跳间隔（需早于 60s 后台租约）

  // 1) timer 到期：等待期间 settled 不释放（reap/evict 也不得回收）；到期后清租约并可回收
  {
    const s1 = await open("p-timer");
    const dispose = register("p-timer");
    hooks.session_start({}, makeCtx(s1));
    check("插件保活心跳间隔 < 后台租约（防租约过期）", Number.isFinite(intervalMs) && intervalMs > 0 && intervalMs < 60_000, String(intervalMs));
    plugin.startTimer("p-timer");
    tick();
    await settle(s1);
    check(
      "timer 未到期：settled 后仍保活（hasBackgroundWork=true、未 closed、reap/evict 不回收）",
      s1.hasBackgroundWork === true && !s1.closed && hub.registry.reap(0) === 0 && hub.registry.evictIdle(0) === null,
      JSON.stringify({ held: s1.hasBackgroundWork, closed: s1.closed }),
    );
    plugin.expireTimer("p-timer"); // timer 到期（插件自己的等待判据转为 false）
    tick();
    check("timer 到期：私有 clear 帧清除后台租约", s1.hasBackgroundWork === false && !s1.closed, JSON.stringify({ held: s1.hasBackgroundWork }));
    const reaped = hub.registry.reap(0);
    check("timer 到期后可释放（reap 回收 stop(idle)）", reaped === 1 && s1.closed === true && !hub.registry.live.has("p-timer"), `reaped=${reaped}`);
    dispose();
  }

  // 2) bg 结束：后台任务完成 → 清租约 → 释放
  {
    const s2 = await open("p-bg");
    const dispose = register("p-bg");
    hooks.session_start({}, makeCtx(s2));
    plugin.startBg("p-bg");
    tick();
    await settle(s2);
    check("bg 未结束：settled 后保活", s2.hasBackgroundWork === true && !s2.closed && hub.registry.reap(0) === 0);
    plugin.finishBg("p-bg");
    tick();
    check("bg 结束：清租约并可回收", s2.hasBackgroundWork === false && hub.registry.reap(0) === 1 && s2.closed === true);
    dispose();
  }

  // 3) 取消：组件取消（timer+bg 清空）→ 清租约 → 释放
  {
    const s3 = await open("p-cancel");
    const dispose = register("p-cancel");
    hooks.session_start({}, makeCtx(s3));
    plugin.startTimer("p-cancel");
    plugin.startBg("p-cancel");
    tick();
    await settle(s3);
    check("取消前：settled 后保活", s3.hasBackgroundWork === true && !s3.closed);
    plugin.cancel("p-cancel");
    tick();
    check("取消：清租约并可回收", s3.hasBackgroundWork === false && hub.registry.reap(0) === 1 && s3.closed === true);
    dispose();
  }

  // 4) 切会话：provider 只对自己 sessionId 生效；切到另一会话不继承旧会话保活
  {
    const s4 = await open("p-switch-a");
    const s5 = await open("p-switch-b");
    const disposeA = register("p-switch-a");
    hooks.session_start({}, makeCtx(s4));
    plugin.startTimer("p-switch-a");
    tick();
    await settle(s4);
    check("切会话前：A 被自身 provider 保活", s4.hasBackgroundWork === true && !s4.closed);

    hooks.session_start({}, makeCtx(s5)); // 切到会话 B（扩展 sessionId/ui 改绑 B；A 的 provider 仍在）
    tick();
    await settle(s5);
    check(
      "切会话：A 的 provider 不保活 B（B settled 立即释放），A 仍被自身 provider 持有",
      s5.closed === true && s4.closed === false && s4.hasBackgroundWork === true,
      JSON.stringify({ aHeld: s4.hasBackgroundWork, bClosed: s5.closed }),
    );

    // 切回 A：A 的 provider 仍 active ⇒ 重新发布 hold:A；随后注销 ⇒ clear:A 并释放
    hooks.session_start({}, makeCtx(s4));
    tick();
    disposeA();
    plugin.cancel("p-switch-a");
    tick();
    hub.registry.reap(0);
    check("切回并注销 A 的 provider 后 A 可回收", !hub.registry.live.has("p-switch-a"), JSON.stringify([...hub.registry.live.keys()]));

    // B 注册自己的 provider ⇒ B 被保活；注销后 clear 到 B 并回收
    const s5b = await open("p-switch-b2");
    hooks.session_start({}, makeCtx(s5b));
    plugin.startTimer("p-switch-b2");
    const disposeB = register("p-switch-b2");
    tick();
    await settle(s5b);
    check("切会话后：B 注册自己的 provider 后 B 被保活", s5b.hasBackgroundWork === true && !s5b.closed);
    disposeB();
    plugin.cancel("p-switch-b2");
    tick();
    hub.registry.reap(0);
    check("注销 B 的 provider 后可回收", !hub.registry.live.has("p-switch-b2"), JSON.stringify([...hub.registry.live.keys()]));
  }

  // 5) reload：session_shutdown 清旧 registry/held，工厂重装后旧 provider disposer 不残留 phantom hold
  {
    const s6 = await open("p-reload");
    const disposeOld = register("p-reload");
    hooks.session_start({}, makeCtx(s6));
    plugin.startTimer("p-reload");
    tick();
    await settle(s6);
    check("reload 前：旧 provider 持有租约", s6.hasBackgroundWork === true && !s6.closed);
    hooks.session_shutdown({ reason: "reload" });
    install(pi);
    const reloadRegistry = globalThis[KEY];
    hooks.session_start({ reason: "reload" }, makeCtx(s6));
    disposeOld(); // 旧 disposer 在 shutdown 清空后调用：必须无副作用
    tick?.();
    await settle(s6);
    check(
      "reload：无旧 provider 残留 phantom hold，settled 立即释放",
      reloadRegistry !== registry && s6.closed === true && s6.hasBackgroundWork === false,
      JSON.stringify({ closed: s6.closed, held: s6.hasBackgroundWork }),
    );
  }

  // 6) 负例：lease 端点只 touch，不算后台工作；settled 仍即时释放（不把所有 touch 当后台工作）
  {
    const s7 = await open("p-lease-only");
    s7.lastActivity = 1;
    const leased = await api("POST", "/v1/sessions/p-lease-only/lease");
    check(
      "lease 端点只 touch：lastActivity 刷新但 hasBackgroundWork 仍 false",
      leased.status === 200 && leased.body?.ok === true && s7.lastActivity > 1 && s7.hasBackgroundWork === false,
      JSON.stringify({ status: leased.status, body: leased.body, lastActivity: s7.lastActivity }),
    );
    hooks.session_start({}, makeCtx(s7));
    await settle(s7);
    check("仅 touch 无 provider：settled 立即按 idle 释放", s7.closed === true && !hub.registry.live.has("p-lease-only"));
  }
} finally {
  mock.restoreAll();
  delete globalThis[KEY];
  await hub.close?.();
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {}
}

console.log(failures === 0 ? "\nPLUGIN-LIVENESS-FIXTURE: PASS" : `\nPLUGIN-LIVENESS-FIXTURE: FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
