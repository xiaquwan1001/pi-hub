// No pi binary: run the bundled factory, forward its actual RPC frames into LiveSession and Registry.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock } from "node:test";
import install from "../extensions/hub-tree.js";
import { BACKGROUND_LEASE_MS } from "../src/plugin-boundary/session-liveness.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-host-lease-"));
Object.assign(process.env, {
  PI_HUB: "1", PI_HUB_CONFIG_DIR: dir, PI_HUB_UPLOAD_DIR: dir, PI_CODING_AGENT_SESSION_DIR: dir, PI_HUB_WEB: "off",
});
const { LiveSession } = await import("../src/pi-session.mjs");
const { createHubServer } = await import("../src/server.mjs");
const hub = createHubServer({
  livenessScanMs: 0, autoUpdateIntervalMs: 0,
  admin: { env: { PI_HUB_AUTO_UPDATE_IDLE: "on", PI_HUB_AUTO_UPDATE_AT: "00:00", PI_HUB_AUTO_UPDATE_IDLE_MINUTES: "0" } },
  autoUpdate: { checkVersions: async () => { throw Error("should never reach network"); } },
});
hub.registry.createSession = (opts) => {
  const s = new LiveSession({ ...opts, noToken: true });
  s.start = async () => { s.state.status = "idle"; s.ready = true; };
  return s;
};
const key = Symbol.for("@agegr/pi-web/session-liveness/v1");
const hooks = {};
const pi = { registerCommand() {}, on: (name, fn) => { hooks[name] = fn; } };
const send = (s, record) => s.onStdout(JSON.stringify(record) + "\n");
const settle = async (s) => {
  hooks.agent_settled();
  send(s, { type: "agent_settled", aborted: false });
  await Promise.resolve(); // registry release microtask
};
try {
  const parent = await hub.registry.open({ id: "parent", cwd: dir });
  const frames = [];
  const ctx = {
    mode: "rpc", sessionManager: { getSessionId: () => parent.id },
    ui: { setStatus(statusKey, statusText) {
      const frame = { type: "extension_ui_request", id: "private", method: "setStatus", statusKey, statusText };
      frames.push(frame);
      send(parent, frame);
    } },
  };
  let now = 100;
  mock.method(performance, "now", () => now);
  let tick, interval;
  mock.method(globalThis, "setInterval", (fn, ms) => {
    tick = fn;
    interval = ms;
    return { unref() {} };
  });
  install(pi);
  const registry = globalThis[key];
  assert.equal(registry.version, 1);
  // Providers may register before or after our session_start listener.
  registry.register({ sessionId: "other", isActive: () => true });
  registry.register({ sessionId: parent.id, isActive() { throw Error("broken provider"); } });
  hooks.session_start({}, ctx);
  assert.equal(frames.length, 0);
  let active = false;
  const release = registry.register({ sessionId: parent.id, isActive: () => active });
  send(parent, { type: "agent_start" });
  active = true;
  await settle(parent);
  assert.equal(parent.hasBackgroundWork, true);
  assert.equal(hub.registry.get(parent.id), parent);
  assert.equal((await hub.autoUpdateScheduler.checkAndMaybeUpdate()).action, "active_sessions");
  const seq = parent.seq;
  parent.lastActivity = 1;
  assert.ok(interval < BACKGROUND_LEASE_MS);
  for (let elapsed = 0; elapsed < 3 * BACKGROUND_LEASE_MS; elapsed += interval) {
    now += interval;
    tick();
    assert.equal(hub.registry.reap(0), 0);
    assert.equal(hub.registry.evictIdle(0), null);
  }
  assert.equal(parent.lastActivity, 1);
  assert.equal(parent.seq, seq);
  const hold = frames.at(-1);
  send(parent, { ...hold, statusText: "clear:other" });
  send(parent, { ...hold, statusText: "garbage" });
  assert.equal(parent.hasBackgroundWork, true);
  assert.equal(parent.seq, seq);
  send(parent, { ...hold, statusKey: "ordinary" });
  assert.equal(parent.ring.at(-1).type, "ui_notify");
  assert.equal(parent.seq, seq + 1);
  // One result arrived, but another provider still owns a wake across this settle.
  const done = registry.register({ sessionId: parent.id, isActive: () => true });
  send(parent, { type: "agent_start" });
  active = false;
  release();
  await settle(parent);
  assert.ok(!parent.closed && parent.hasBackgroundWork);
  send(parent, { type: "agent_start" });
  done();
  assert.equal(hub.registry.reap(0), 0, "running parent still protected after clear");
  await settle(parent);
  assert.ok(parent.closed && !parent.hasBackgroundWork);
  assert.ok(!parent.ring.some((event) => event.statusKey === hold.statusKey));
  hooks.session_shutdown();
  assert.equal(globalThis[key], undefined);

  // Reload can discard the old provider before its disposer publishes a clear.
  // A new, empty runtime must not inherit a phantom hold through its final settle.
  const reload = await hub.registry.open({ id: "reload", cwd: dir });
  const reloadCtx = {
    mode: "rpc", sessionManager: { getSessionId: () => reload.id },
    ui: { setStatus: (statusKey, statusText) => send(reload, { ...hold, statusKey, statusText }) },
  };
  install(pi);
  const dispose = globalThis[key].register({ sessionId: reload.id, isActive: () => true });
  hooks.session_start({}, reloadCtx);
  assert.ok(reload.hasBackgroundWork);
  const oldTick = tick;
  hooks.session_shutdown({ reason: "reload" });
  install(pi);
  hooks.session_start({ reason: "reload" }, reloadCtx);
  dispose();
  oldTick();
  await settle(reload);
  assert.ok(reload.closed && !reload.hasBackgroundWork, "no stale lease after reload without a provider");
  hooks.session_shutdown();

  const stale = await hub.registry.open({ id: "parent", cwd: dir });
  assert.equal(stale.hasBackgroundWork, false);
  send(stale, hold);
  now += BACKGROUND_LEASE_MS + 1;
  assert.equal(hub.registry.reap(0), 1, "lost provider heartbeat cannot leak a slot");
  const fork = await hub.registry.open({ id: "parent", cwd: dir });
  send(fork, hold);
  hub.registry.rekey(fork.rekey({ id: "fork" }), "fork", fork);
  send(fork, hold);
  assert.equal(fork.hasBackgroundWork, false, "no carry or delayed renewal after rekey");
  const foreign = { version: 2 };
  globalThis[key] = foreign;
  install(pi);
  assert.equal(globalThis[key], foreign);
  console.log("HOST-LIVENESS: PASS");
} finally {
  mock.restoreAll();
  delete globalThis[key];
  await hub.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
