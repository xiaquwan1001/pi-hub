#!/usr/bin/env node
/**
 * 插件边界薄层单测（repo-slim-r1 G2）：不 spawn 真 pi、不联网。
 *
 * 覆盖：
 *   1) 契约归一/降级：三份契约状态、core/mailbox identity、auto contract 坏样本 fail-open；
 *   2) env 组装：bridge env 剥离/注入、boot/url/token 注入、sudo off gate；
 *   3) socket 入口生命周期：BridgeServer / AttachRelayServer create→listen→close（临时目录）；
 *   4) HTTP 适配错误映射：/v1/handoff 201/200、/v1/plugins* 体校验/错误透传、health 插件字段；
 *   5) 导出 identity：plugin-boundary 子模块与 barrel（index.mjs）是同一实现；旧桥接/relay/plugin-ops
 *      薄壳已按 T6 删除（不再提供 ~/src/<薄壳> 入口），session-owner/auto-status 旧导出名仍取同一实现。
 */
import "./_isolate.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-plugin-boundary-"));
process.env.PI_HUB_CONFIG_DIR = path.join(TMP, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(TMP, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = path.join(TMP, "sessions");
process.env.XDG_RUNTIME_DIR = path.join(TMP, "xdg");
for (const dir of [process.env.PI_HUB_CONFIG_DIR, process.env.PI_HUB_UPLOAD_DIR, process.env.PI_CODING_AGENT_SESSION_DIR, process.env.XDG_RUNTIME_DIR]) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const test = async (name, fn) => {
  try {
    await fn();
    check(name, true);
  } catch (err) {
    check(name, false, err?.stack ?? String(err));
  }
};

const boundary = await import("../src/plugin-boundary/index.mjs");
const contracts = await import("../src/plugin-boundary/contracts.mjs");
const autoStatusMod = await import("../src/auto-status.mjs");
const registry = await import("../src/registry.mjs");
const mailboxContract = await import("pi-mailbox/contract");
const sudoBridgeMod = await import("../src/plugin-boundary/sudo-bridge.mjs");
const envMod = await import("../src/plugin-boundary/env.mjs");
const attachRelayMod = await import("../src/plugin-boundary/attach-relay.mjs");
const opsMod = await import("../src/plugin-boundary/ops.mjs");
const oldOwner = await import("../src/session-owner.mjs");
const oldPiSession = await import("../src/pi-session.mjs");

try {
  // ---------------------------------------------------------------- 1) 契约归一/降级
  await test("contracts：四份契约状态可用，mailboxRoot 就是插件函数本身（identity）", () => {
    assert.equal(contracts.CORE_STATUS, "ok");
    assert.equal(contracts.CONTRACT_STATUSES.integrityCore, "ok");
    assert.match(contracts.CONTRACT_STATUSES.mailbox, /^ok/);
    assert.match(contracts.CONTRACT_STATUSES.auto, /^ok/);
    assert.equal(contracts.CONTRACT_STATUSES.boot, "ok");
    assert.equal(contracts.mailboxRoot, mailboxContract.mailboxRoot);
    assert.equal(contracts.writeMessage, mailboxContract.writeMessage);
    assert.equal(oldOwner.mailboxRoot, mailboxContract.mailboxRoot);
  });

  await test("contracts：auto contract 解析失败/版本不符/坏形状 ⇒ fail-open（parked=false，不抛）", () => {
    const missing = autoStatusMod.createAutoStatus({
      requireImpl: () => {
        const err = new Error("missing contract");
        err.code = "MODULE_NOT_FOUND";
        throw err;
      },
    });
    assert.equal(missing.available, false);
    assert.match(missing.status, /^resolve-failed/);
    assert.equal(missing.parked({ pid: 4321, sessionId: "s", cwd: "/w" }), false);
    assert.equal(missing.detail({ pid: 4321, sessionId: "s", cwd: "/w" }).parked, false);

    const mismatch = autoStatusMod.createAutoStatus({
      requireImpl: () => ({ AUTO_CONTRACT_VERSION: 999, describeSession: () => ({ parked: true }) }),
    });
    assert.equal(mismatch.available, false);
    assert.match(mismatch.status, /^api-mismatch/);
    assert.equal(mismatch.parked({ pid: 4321, sessionId: "s", cwd: "/w" }), false);

    const invalid = autoStatusMod.createAutoStatus({ requireImpl: () => ({ AUTO_CONTRACT_VERSION: 1 }) });
    assert.equal(invalid.status, "invalid-contract");
    assert.equal(invalid.parked({ pid: 4321, sessionId: "s", cwd: "/w" }), false);

    const good = autoStatusMod.createAutoStatus({
      requireImpl: () => ({
        AUTO_CONTRACT_VERSION: 1,
        describeSession: ({ pid }) => ({ parked: pid === 4321, pendingTimers: pid === 4321 ? 1 : 0 }),
      }),
    });
    assert.equal(good.available, true);
    assert.equal(good.status, "ok");
    assert.equal(good.parked({ pid: 4321, sessionId: "s", cwd: "/w" }), true);
    assert.equal(good.parked({ pid: 1, sessionId: "s", cwd: "/w" }), false);
  });

  await test("auto-status：坏 contract 归一 detail 恒 fail-open（不动回收口径）", () => {
    const detail = autoStatusMod.normalizeAutoDetail({ problem: "bad", waiting: true, expectWake: [] });
    assert.equal(detail.available, false);
    assert.equal(detail.parked, false);
    assert.deepEqual(detail.expectWake, []);
    const state = autoStatusMod.parkedStateOf(detail);
    assert.equal(state.failOpen, true);
    assert.equal(state.exempt, false);
  });

  // ---------------------------------------------------------------- 2) env 组装
  await test("env：stripBridgeEnv 剥离 bridge/子代理 env 且不改入参", () => {
    const polluted = {
      PATH: "/bin",
      PI_ARCHIMEDES_BRIDGE: "1",
      PI_ARCHIMEDES_BRIDGE_SOCKET: "/evil/b.sock",
      PI_ARCHIMEDES_BRIDGE_SESSION: "evil",
      PI_ARCHIMEDES_BRIDGE_SERVER_PID: "999999",
      PI_SUBAGENT_SOCKET: "/evil/sub.sock",
    };
    const before = JSON.stringify(polluted);
    const clean = boundary.stripBridgeEnv(polluted);
    assert.equal(JSON.stringify(polluted), before);
    assert.equal(clean.PATH, "/bin");
    for (const key of ["PI_ARCHIMEDES_BRIDGE", "PI_ARCHIMEDES_BRIDGE_SOCKET", "PI_ARCHIMEDES_BRIDGE_SESSION", "PI_ARCHIMEDES_BRIDGE_SERVER_PID", "PI_SUBAGENT_SOCKET"]) {
      assert.equal(key in clean, false, key);
    }
  });

  await test("env：liveSessionEnv 注入 PI_HUB/BOOT/URL/TOKEN，剥离污染并处理 bridge 三态", () => {
    const polluted = { PI_ARCHIMEDES_BRIDGE: "1", PI_SUBAGENT_SOCKET: "/evil/sub.sock", PI_HUB_SUDO_BRIDGE: "off" };
    const plain = boundary.liveSessionEnv({}, { PI_ARCHIMEDES_BRIDGE: "1", PI_SUBAGENT_SOCKET: "/evil/sub.sock" });
    assert.equal(plain.PI_HUB, "1");
    assert.equal("PI_HUB_BOOT" in plain, false);
    assert.equal("PI_HUB_URL" in plain, false);
    assert.equal("PI_HUB_TOKEN" in plain, false);
    assert.equal("PI_ARCHIMEDES_BRIDGE" in plain, false);
    assert.equal("PI_SUBAGENT_SOCKET" in plain, false);
    assert.equal("PI_HUB_SUDO_BRIDGE" in plain, false);
    assert.equal(boundary.sudoBridgeDisabled(polluted), true);
    assert.equal(boundary.sudoBridgeDisabled({ PI_HUB_SUDO_BRIDGE: " active " }), false);

    const boot = boundary.liveSessionEnv({ boot: true, url: "http://127.0.0.1:6768", token: "t0k" }, {});
    assert.equal(boot.PI_HUB_BOOT, "1");
    assert.equal(boot.PI_HUB_URL, "http://127.0.0.1:6768");
    assert.equal(boot.PI_HUB_TOKEN, "t0k");
    assert.equal("PI_HUB_BOOT" in boundary.liveSessionEnv({ boot: "yes" }, {}), false);
    assert.equal("PI_HUB_URL" in boundary.liveSessionEnv({ url: "127.0.0.1:6768" }, {}), false);

    const active = boundary.liveSessionEnv(
      { bridge: { active: true, socketPath: "/tmp/b.sock", token: "bridge-token" } },
      {},
    );
    assert.equal(active.PI_HUB_SUDO_BRIDGE, "active");
    assert.equal(active.PI_ARCHIMEDES_BRIDGE, "1");
    assert.equal(active.PI_ARCHIMEDES_BRIDGE_SOCKET, "/tmp/b.sock");
    assert.equal(active.PI_ARCHIMEDES_BRIDGE_SESSION, "bridge-token");
    assert.equal(active.PI_ARCHIMEDES_BRIDGE_SERVER_PID, String(process.pid));

    const gate = boundary.liveSessionEnv({ bridge: { active: false } }, {});
    assert.equal(gate.PI_HUB_SUDO_BRIDGE, "gate");
    assert.equal("PI_ARCHIMEDES_BRIDGE" in gate, false);

    const off = boundary.liveSessionEnv(
      { bridge: { active: true, socketPath: "/tmp/b.sock", token: "bridge-token" } },
      { PI_HUB_SUDO_BRIDGE: "off" },
    );
    assert.equal(off.PI_HUB_SUDO_BRIDGE, "gate");
    assert.equal("PI_ARCHIMEDES_BRIDGE" in off, false);
  });

  // ---------------------------------------------------------------- 3) socket 入口生命周期
  await test("sudo-bridge：BridgeServer listen/close 生命周期（0700 目录 / 0600 socket / 幂等 close）", async () => {
    const dir = path.join(TMP, "bridge-dir");
    const srv = new boundary.BridgeServer({
      token: "boundary-token",
      sessionId: "s-boundary",
      getActiveTools: () => new Map(),
      dir,
    });
    const sockPath = await srv.listen();
    assert.equal(path.dirname(sockPath), dir);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(sockPath).mode & 0o777, 0o600);
    let unknown = null;
    try {
      srv.answer("missing-req", {});
    } catch (err) {
      unknown = err;
    }
    assert.equal(unknown?.code, "unknown_bridge_request");
    assert.equal(unknown?.statusCode, 409);
    srv.close();
    assert.equal(fs.existsSync(sockPath), false);
    srv.close();
    assert.equal(fs.existsSync(sockPath), false);
  });

  await test("attach-relay：AttachRelayServer listen/close 生命周期（socket 创建/清理、status 摘要）", async () => {
    const sockPath = path.join(TMP, "relay.sock");
    const tokenFile = path.join(TMP, "relay-token");
    const srv = boundary.createAttachRelayServer({
      configDir: path.join(TMP, "relay-config"),
      socketPath: sockPath,
      tokenFile,
      token: "relay-explicit-token",
      isAttachEligible: () => true,
      platform: process.platform,
    });
    const listening = await srv.listen();
    assert.equal(listening, sockPath);
    assert.equal(fs.existsSync(sockPath), true);
    assert.equal(fs.statSync(sockPath).mode & 0o777, 0o600);
    assert.deepEqual(boundary.relaySummaryOf(srv.status("s1")), { connected: false, ops: [] });
    srv.close();
    assert.equal(fs.existsSync(sockPath), false);
    srv.close();
    assert.equal(fs.existsSync(sockPath), false);
    const cfg = boundary.resolveAttachRelayConfig({
      configDir: path.join(TMP, "relay-config"),
      env: { PI_HUB_RELAY_SOCKET: sockPath, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR },
      listenInfo: null,
      uid: process.getuid?.() ?? 0,
    });
    assert.equal(cfg.socketPath, sockPath);
  });

  // ---------------------------------------------------------------- 4) HTTP 适配错误映射
  await test("http：/v1/handoff capability/submit（201/200 映射 + 首次广播回调）", async () => {
    const created = [];
    let dedupe = false;
    const http = boundary.createPluginHttp({
      handoffCapability: () => ({ available: true, provider: "hub" }),
      handoffDeps: { marker: "deps" },
      submitHandoff: async (deps, input) => {
        assert.equal(deps.marker, "deps");
        assert.equal(input.brief, "hello");
        return { id: "s-new", dedupe, brief: input.brief };
      },
      onHandoffCreated: (id) => created.push(id),
    });
    assert.deepEqual(http.handoff.capability(), { available: true, provider: "hub" });
    const first = await http.handoff.submit({ brief: "hello" });
    assert.equal(first.status, 201);
    assert.equal(first.body.id, "s-new");
    assert.deepEqual(created, ["s-new"]);
    dedupe = true;
    const replay = await http.handoff.submit({ brief: "hello" });
    assert.equal(replay.status, 200);
    assert.deepEqual(created, ["s-new"]);
  });

  await test("http：/v1/plugins* 适配（manifest/search/install/remove 体校验与错误透传）", async () => {
    const logs = [];
    const ops = {
      search: async (q) => ({ query: q, results: [{ name: "pi-a" }] }),
      install: async (source) => ({ ok: true, source, action: "installed" }),
      remove: async () => {
        throw new registry.HttpError(404, "plugin not installed: npm:pi-x", "plugin_not_installed");
      },
    };
    const http = boundary.createPluginHttp({
      pluginOps: ops,
      describePlugins: () => ({ host: { agentDir: "/tmp" }, hub: {} }),
      log: (...args) => logs.push(args.join(" ")),
    });
    assert.deepEqual(http.plugins.manifest(), { host: { agentDir: "/tmp" }, hub: {} });
    assert.deepEqual(await http.plugins.search("pi-a"), { query: "pi-a", results: [{ name: "pi-a" }] });
    assert.equal((await http.plugins.install({ source: "npm:pi-a" })).source, "npm:pi-a");

    for (const bad of [null, undefined, [], "npm:pi-a"]) {
      let err = null;
      try {
        await http.plugins.install(bad);
      } catch (e) {
        err = e;
      }
      assert.ok(err instanceof registry.HttpError, `non-object body must throw HttpError (${JSON.stringify(bad)})`);
      assert.equal(err.status, 400);
      assert.equal(err.code, "invalid_plugin_source");
    }

    let removeErr = null;
    try {
      await http.plugins.remove({ source: "npm:pi-x" });
    } catch (e) {
      removeErr = e;
    }
    assert.ok(removeErr instanceof registry.HttpError);
    assert.equal(removeErr.status, 404);
    assert.equal(removeErr.code, "plugin_not_installed");
    assert.ok(logs.some((line) => line.includes("plugin search")));
    assert.ok(logs.some((line) => line.includes("plugin install")));
  });

  await test("http：/v1/health 插件字段适配（键名与值保持不变）", () => {
    const http = boundary.createPluginHttp({});
    const fields = http.health.fields({ autoStatus: "ok", parkedLive: 2, waitingLive: 1, liveByLiveness: { active: 3, parked: 2, inactive: 1 } });
    assert.deepEqual(fields, {
      parkedLive: 2,
      waitingLive: 1,
      liveByLiveness: { active: 3, parked: 2, inactive: 1 },
      autoStatus: "ok",
      sessionLock: "owner",
    });
  });

  // ---------------------------------------------------------------- 5) 导出 identity（旧薄壳 T6 已删除）
  await test("边界子模块与 barrel 同一实现（identity）", () => {
    assert.equal(sudoBridgeMod.BridgeServer, boundary.BridgeServer);
    assert.equal(sudoBridgeMod.normalizeBridgeAnswer, boundary.normalizeBridgeAnswer);
    assert.equal(envMod.stripBridgeEnv, boundary.stripBridgeEnv);
    assert.equal(envMod.bridgeEnvFor, boundary.bridgeEnvFor);
    assert.equal(sudoBridgeMod.defaultBridgeDir, boundary.defaultBridgeDir);
    assert.equal(attachRelayMod.createAttachRelayServer, boundary.createAttachRelayServer);
    assert.equal(attachRelayMod.relaySummaryOf, boundary.relaySummaryOf);
    assert.equal(attachRelayMod.resolveAttachRelayConfig, boundary.resolveAttachRelayConfig);
    assert.equal(opsMod.createPluginOps, boundary.createPluginOps);
    assert.equal(opsMod.normalizePluginSource, boundary.normalizePluginSource);
    assert.equal(oldPiSession.liveSessionEnv, boundary.liveSessionEnv);
    assert.equal(oldOwner.CORE_STATUS, boundary.CORE_STATUS);
    assert.equal(oldOwner.OWNER_TTL_MS, boundary.OWNER_TTL_MS);
    assert.equal(autoStatusMod.AUTO_STATUS, "ok");
  });
} finally {
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {}
}

if (failures) {
  console.log(`\nPLUGIN-BOUNDARY: FAIL (${failures})`);
  process.exit(1);
}
console.log("\nPLUGIN-BOUNDARY: PASS");
process.exit(0);
