#!/usr/bin/env node
/**
 * 插件边界薄层单测（repo-slim-r1 G2）：不 spawn 真 pi、不联网。
 *
 * 覆盖：
 *   1) 契约归一/降级：mailbox / integrity core 契约状态与 identity；auto 判活与 boot 契约已退场；
 *   2) env 组装：历史 bridge env 卫生剥离、boot/url/token 注入（不再有 bridge 注入/sudo gate）；
 *   3) socket 入口生命周期：AttachRelayServer create→listen→close（临时目录）；
 *   4) HTTP 适配：/v1/plugins 只读 manifest + 缺依赖 503、health 插件字段（per-plugin 能力已退场）；
 *      子代理回执候选/面板读数/路径基准与引导编码的边界出口；
 *   5) 导出 identity：plugin-boundary 子模块与 barrel（index.mjs）是同一实现；旧桥接/relay/plugin-ops
 *      与 sudo-bridge 薄壳已删除（不再提供入口），session-owner/auto-status 旧导出名仍取同一实现。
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
const envMod = await import("../src/plugin-boundary/env.mjs");
const attachRelayMod = await import("../src/plugin-boundary/attach-relay.mjs");
const rewindPinMod = await import("../src/plugin-boundary/rewind-pin.mjs");
const compatMod = await import("../src/plugin-boundary/subagent-runs-compat.mjs");
const steerMod = await import("../src/plugin-boundary/subagent-steer-compat.mjs");
const oldOwner = await import("../src/session-owner.mjs");
const oldPiSession = await import("../src/pi-session.mjs");

try {
  // ---------------------------------------------------------------- 1) 契约归一/降级
  await test("contracts：两份在役契约状态可用（auto 判活与 boot 契约已退场），mailboxRoot 就是插件函数本身（identity）", () => {
    assert.equal(contracts.CORE_STATUS, "ok");
    assert.equal(contracts.CONTRACT_STATUSES.integrityCore, "ok");
    assert.match(contracts.CONTRACT_STATUSES.mailbox, /^ok/);
    assert.equal(Object.hasOwn(contracts.CONTRACT_STATUSES, "boot"), false);
    assert.equal(Object.hasOwn(contracts.CONTRACT_STATUSES, "auto"), false);
    assert.equal(typeof contracts.loadAutoContract, "undefined");
    assert.equal(typeof contracts.AUTO_CONTRACT_SPEC, "undefined");
    assert.equal(typeof contracts.BOOT_CONTRACT_SPEC, "undefined");
    assert.equal(typeof contracts.requireBootContract, "undefined");
    assert.equal(contracts.mailboxRoot, mailboxContract.mailboxRoot);
    assert.equal(contracts.writeMessage, mailboxContract.writeMessage);
    assert.equal(oldOwner.mailboxRoot, mailboxContract.mailboxRoot);
  });

  await test("auto-status：hub 本地判活（active > parked > inactive，旧插件契约面已移除）", () => {
    assert.equal(autoStatusMod.AUTO_STATUS, "retired");
    assert.equal(typeof autoStatusMod.createAutoStatus, "undefined");
    assert.equal(autoStatusMod.workingStateOf({ status: "running" }), true);
    assert.equal(autoStatusMod.workingStateOf({ status: "idle", isStreaming: false, isCompacting: false }), false);
    assert.equal(autoStatusMod.livenessOf({ active: true }), "active");
    assert.equal(autoStatusMod.livenessOf({ active: false, parked: true }), "parked");
    assert.equal(autoStatusMod.livenessOf({ active: true, parked: true }), "active");
    assert.equal(autoStatusMod.livenessOf({ active: false, parked: false }), "inactive");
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

  await test("env：liveSessionEnv 注入 PI_HUB/BOOT/URL/TOKEN，只保留历史 bridge env 卫生剥离", () => {
    const plain = boundary.liveSessionEnv(
      {},
      { PI_ARCHIMEDES_BRIDGE: "1", PI_SUBAGENT_SOCKET: "/evil/sub.sock", PI_HUB_SUDO_BRIDGE: "off" },
    );
    assert.equal(plain.PI_HUB, "1");
    assert.equal("PI_HUB_BOOT" in plain, false);
    assert.equal("PI_HUB_URL" in plain, false);
    assert.equal("PI_HUB_TOKEN" in plain, false);
    assert.equal("PI_ARCHIMEDES_BRIDGE" in plain, false);
    assert.equal("PI_SUBAGENT_SOCKET" in plain, false);
    assert.equal("PI_HUB_SUDO_BRIDGE" in plain, false);
    assert.equal(typeof boundary.sudoBridgeDisabled, "undefined");
    assert.equal(typeof boundary.bridgeEnvFor, "undefined");

    const boot = boundary.liveSessionEnv({ boot: true, url: "http://127.0.0.1:6768", token: "t0k" }, {});
    assert.equal(boot.PI_HUB_BOOT, "1");
    assert.equal(boot.PI_HUB_URL, "http://127.0.0.1:6768");
    assert.equal(boot.PI_HUB_TOKEN, "t0k");
    assert.equal("PI_HUB_BOOT" in boundary.liveSessionEnv({ boot: "yes" }, {}), false);
    assert.equal("PI_HUB_URL" in boundary.liveSessionEnv({ url: "127.0.0.1:6768" }, {}), false);
  });

  // ---------------------------------------------------------------- 3) socket 入口生命周期
  await test("attach-relay：AttachRelayServer listen/close 生命周期（socket 创建/清理、status 摘要）", async () => {
    // 深层隔离检出的绝对 TMPDIR 可能超过 Unix socket 路径上限；取同一临时文件的较短写法。
    const socketFile = path.join(TMP, "relay.sock");
    const relative = path.relative(process.cwd(), socketFile);
    const sockPath = Buffer.byteLength(relative) < Buffer.byteLength(socketFile) ? relative : socketFile;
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
  await test("http：/v1/plugins 只读 manifest + 缺依赖 503（handoff / search / install / remove 已退场）", async () => {
    const http = boundary.createPluginHttp({
      describePlugins: () => ({ host: { agentDir: "/tmp" }, hub: {} }),
    });
    assert.deepEqual(http.plugins.manifest(), { host: { agentDir: "/tmp" }, hub: {} });
    assert.equal(Object.hasOwn(http, "handoff"), false);
    assert.equal(typeof http.plugins.search, "undefined");
    assert.equal(typeof http.plugins.install, "undefined");
    assert.equal(typeof http.plugins.remove, "undefined");

    const unavailable = boundary.createPluginHttp({});
    let err = null;
    try {
      unavailable.plugins.manifest();
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof registry.HttpError);
    assert.equal(err.status, 503);
    assert.equal(err.code, "plugins_unavailable");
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

  // ---------------------------------------------------------------- 4b) 批次 B 边界模块（子代理解码 / rewind 哨兵）
  await test("subagent-runs-compat：私有格式常量/解码导出形状（缺契约包 fail-open 不影响加载）", () => {
    assert.equal(compatMod.STATUS_FILE, "status.json");
    assert.equal(compatMod.ACTIVE_DIR, ".active-runs");
    assert.equal(compatMod.LIFECYCLE_VERSION, 3);
    assert.equal(compatMod.SUBAGENTS_STEER_COMMAND, "subagents-steer");
    for (const name of [
      "runsRoot",
      "currentBoot",
      "resetBootCache",
      "pidAlive",
      "isTerminalStatus",
      "isVersioned",
      "provablyDead",
      "bootMatches",
      "runState",
      "sessionIdFromStatus",
      "isWorkflowContainer",
      "workflowChildRunIds",
      "stepSessionFileCandidates",
      "failureReasonOf",
      "agentPanelFields",
      "stepSessionFileBase",
      "receiptRunIdCandidates",
    ]) {
      assert.equal(typeof compatMod[name], "function", name);
    }
    assert.equal(compatMod.isVersioned, boundary.isVersioned);
    const boot = compatMod.currentBoot();
    assert.equal(compatMod.runState({ lifecycleArtifactVersion: 3, state: "failed", pid: 1 }, boot), "failed");
    assert.equal(compatMod.runState({ lifecycleArtifactVersion: 4, state: "exploded", pid: 1 }, boot), "unknown");
    assert.equal(compatMod.provablyDead({ lifecycleArtifactVersion: 3, state: "running", pid: 999999 }, boot), true);
    assert.equal(compatMod.failureReasonOf({ lifecycleArtifactVersion: 3, state: "failed", failureReason: "a\n b" }, "failed"), "a b");
    assert.deepEqual(compatMod.stepSessionFileCandidates({ steps: [{ sessionFile: "/a" }, { sessionFile: "" }, { sessionFile: "b" }] }), ["/a", "b"]);
  });

  await test("子代理回执：只取目标工具的候选，归属仍待核心复核", () => {
    const id = "aaaaaaaa-1111-2222-3333-444444444444";
    const other = "bbbbbbbb-1111-2222-3333-444444444444";
    const record = (toolName, content) => JSON.stringify({ type: "message", message: { role: "toolResult", toolName, content } });
    const jsonl = [record("grep", other), record("subagent", [{ type: "text", text: id.toUpperCase() }]), record("subagent", id)].join("\n");
    assert.deepEqual(boundary.receiptRunIdCandidates(jsonl), [id]);
  });

  await test("子代理回执：跨行按首次出现顺序去重，不拼接分属两块的 UUID", () => {
    const first = "cccccccc-1111-2222-3333-444444444444";
    const second = "aaaaaaaa-1111-2222-3333-444444444444";
    const third = "bbbbbbbb-1111-2222-3333-444444444444";
    const split = "dddddddd-1111-2222-3333-444444444444";
    const receipt = (...texts) => JSON.stringify({
      type: "message",
      message: { role: "toolResult", toolName: "subagent", content: texts.map((text) => ({ type: "text", text })) },
    });
    const jsonl = [
      receipt(first.toUpperCase(), second), "{broken",
      receipt(second, split.slice(0, 16), split.slice(16), first, third),
    ].join("\r\n");
    assert.deepEqual(boundary.receiptRunIdCandidates(jsonl), [first, second, third]);
  });

  await test("子代理面板与路径基准：首个有效步骤、缺失计数保留 null、相对 cwd 不充当基准", () => {
    const raw = { steps: [null, { label: "a\n b", agent: "worker", toolCount: "0" }], startedAt: 10, lastUpdate: 15 };
    assert.deepEqual(boundary.agentPanelFields(raw, "running"), {
      stepCount: 2, label: "a b", agent: "worker", toolCount: 0, turnCount: null,
      startedAtMs: 10, lastActivityAtMs: 15, failureReason: null,
    });
    const file = path.resolve(TMP, "run", "status.json");
    const cwd = path.resolve(TMP, "project");
    assert.equal(boundary.stepSessionFileBase({ cwd }, file), cwd);
    assert.equal(boundary.stepSessionFileBase({ cwd: "project" }, file), path.dirname(file));
  });

  await test("子代理引导：可选子项只编码一次，正文空白和多字节原样保留", () => {
    const input = { runId: "r", text: "先  查\n再做" };
    assert.equal(boundary.encodeSubagentSteer(input), "/subagents-steer r 先  查\n再做");
    assert.equal(boundary.encodeSubagentSteer({ ...input, childId: "step:1" }), "/subagents-steer r --child step:1 先  查\n再做");
  });

  await test("rewind-pin：编解码真源 + live-relay 扩展复用同一常量（不双写）", async () => {
    assert.equal(rewindPinMod.REWIND_PIN_ENTRY, "pi-undo-pin");
    assert.equal(rewindPinMod.REWIND_PIN_ENTRY, boundary.REWIND_PIN_ENTRY);
    assert.deepEqual(rewindPinMod.encodeRewindPinData("a1"), { v: 1, at: "a1" });
    assert.deepEqual(rewindPinMod.encodeRewindPinData(null), { v: 1, at: null });
    assert.deepEqual(rewindPinMod.decodeRewindPinData({ v: 1, at: null }), { valid: true, at: null });
    assert.deepEqual(rewindPinMod.decodeRewindPinData({ v: 1, at: "a1" }, (id) => id === "a1"), { valid: true, at: "a1" });
    assert.equal(rewindPinMod.decodeRewindPinData({ v: 1, at: "ghost" }, (id) => id === "a1").valid, false);
    assert.equal(rewindPinMod.decodeRewindPinData({ v: 2, at: "a1" }).valid, false);
    assert.equal(rewindPinMod.isRewindPinRecord({ type: "custom", customType: "pi-undo-pin" }), true);
    const relayRewind = await import("../packages/live-relay/src/rewind.mjs");
    assert.equal(relayRewind.REWIND_PIN_ENTRY, rewindPinMod.REWIND_PIN_ENTRY);
  });

  // ---------------------------------------------------------------- 5) 导出 identity（旧薄壳 T6 已删除）
  await test("边界子模块与 barrel 同一实现（identity）", () => {
    assert.equal(envMod.stripBridgeEnv, boundary.stripBridgeEnv);
    assert.equal(attachRelayMod.createAttachRelayServer, boundary.createAttachRelayServer);
    assert.equal(attachRelayMod.relaySummaryOf, boundary.relaySummaryOf);
    assert.equal(attachRelayMod.resolveAttachRelayConfig, boundary.resolveAttachRelayConfig);
    assert.equal(rewindPinMod.decodeRewindPinData, boundary.decodeRewindPinData);
    assert.equal(compatMod.runState, boundary.runState);
    for (const name of ["receiptRunIdCandidates", "agentPanelFields", "stepSessionFileCandidates", "stepSessionFileBase"]) {
      assert.equal(typeof compatMod[name], "function", name);
      assert.equal(boundary[name], compatMod[name], name);
    }
    assert.equal(boundary.encodeSubagentSteer, steerMod.encodeSubagentSteer);
    assert.equal(oldPiSession.liveSessionEnv, boundary.liveSessionEnv);
    assert.equal(oldOwner.CORE_STATUS, boundary.CORE_STATUS);
    assert.equal(oldOwner.OWNER_TTL_MS, boundary.OWNER_TTL_MS);
    assert.equal(autoStatusMod.AUTO_STATUS, "retired");
    assert.equal(typeof boundary.BridgeServer, "undefined");
    assert.equal(typeof boundary.createPluginOps, "undefined");
    assert.equal(typeof boundary.normalizeBridgeAnswer, "undefined");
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
