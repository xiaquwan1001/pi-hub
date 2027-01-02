#!/usr/bin/env node
// 新会话带 provider/id：模拟 pi 启动时选回默认模型，核对真正执行首条 prompt 的模型，而非只看 argv/快照。
import { tempDir, writeSessionFixture } from "./_isolate.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const cwd = tempDir("workspace");
const log = path.join(cwd, "rpc.jsonl");
process.env.PI_HUB_AGENT_DIR = tempDir("agent");
process.env.PI_HUB_EXTRA_SESSION_DIRS = "";
process.env.PI_HUB_PI_BIN = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));
process.env.FAKE_PI_MODEL_LOG = log;
process.env.PI_HUB_WEB = "off";
const { createHubServer } = await import("../src/server.mjs");
const hub = createHubServer();
const { port } = await hub.listen({ host: "127.0.0.1", port: 0 });
const post = (suffix, body) => fetch(`http://127.0.0.1:${port}/v1/sessions${suffix}`, {
  method: "POST", headers: { authorization: `Bearer ${hub.token}`, "content-type": "application/json" }, body: JSON.stringify(body),
});
const trace = () => fs.readFileSync(log, "utf8").trim().split("\n").map((s) => JSON.parse(s));
const selected = { provider: "chosen", id: "group/model" };
const fallback = { provider: "default", id: selected.id };
try {
  for (const [model, expected, switches] of [
    ["chosen/group/model", selected, 1], // 同名不同 provider；id 内的 / 不能丢
    ["default/group/model", fallback, 0],
    ["group-model-alias", fallback, 0],
    [undefined, fallback, 0],
  ]) {
    fs.writeFileSync(log, "");
    const response = await post("", { cwd, model });
    assert.equal(response.status, 201);
    const { session } = await response.json();
    assert.equal((await post(`/${session.id}/prompt`, { text: "first" })).status, 200);
    const calls = trace();
    assert.deepEqual(calls.filter((c) => c.type === "prompt").map((c) => c.model), [expected]);
    assert.deepEqual(session.model, expected);
    assert.equal(calls.filter((c) => c.type === "set_model").length, switches);
    hub.registry.get(session.id).stop();
  }
  const defaults = (body) => fetch(`http://127.0.0.1:${port}/v1/${body ? "settings/session-defaults" : "thinking"}`, {
    method: body ? "POST" : "GET", headers: { authorization: `Bearer ${hub.token}`, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  // 预热后在进程外新增、替换、删除 models.json，不能等五分钟才重查 Pi。
  const catalogFile = path.join(process.env.PI_HUB_AGENT_DIR, "models.json");
  const spawns = path.join(cwd, "catalog-spawns.log");
  process.env.FAKE_PI_SPAWN_LOG = spawns;
  const catalog = async () => {
    const res = await fetch(`http://127.0.0.1:${port}/v1/models`, { headers: { authorization: `Bearer ${hub.token}` } });
    assert.equal(res.status, 200);
    return (await res.json()).models.map(({ id, provider }) => ({ id, provider }));
  };
  const spawnCount = () => fs.readFileSync(spawns, "utf8").trim().split("\n").length;
  assert.deepEqual(await catalog(), [fallback, selected]);
  await catalog();
  assert.equal(spawnCount(), 1, "unchanged catalog stays cached");
  fs.writeFileSync(catalogFile, "{}");
  await Promise.all([catalog(), catalog()]);
  assert.equal(spawnCount(), 2, "concurrent reads share one reload");
  fs.writeFileSync(catalogFile + ".tmp", '{"providers":{}}');
  fs.renameSync(catalogFile + ".tmp", catalogFile);
  await catalog();
  assert.equal(spawnCount(), 3, "replace invalidates a warm catalog");
  fs.unlinkSync(catalogFile);
  await catalog();
  assert.equal(spawnCount(), 4, "remove invalidates a warm catalog");
  const authFile = path.join(process.env.PI_HUB_AGENT_DIR, "auth.json");
  fs.writeFileSync(authFile, "{}", { mode: 0o600 });
  await catalog();
  assert.equal(spawnCount(), 5, "auth changes invalidate the available models too");
  delete process.env.FAKE_PI_SPAWN_LOG;

  const { readSettings, saveSettings } = await import("../src/settings.mjs");
  saveSettings({ maxLive: 8 });
  const native = await (await defaults()).json();
  assert.equal(native.defaultModel, null);
  assert.equal(native.defaultThinkingLevel, null);
  assert.equal(native.level, "medium");
  for (const bad of [{}, { maxLive: 1 }, { defaultModel: "group/model" }, { defaultModel: "model" }, { defaultModel: 2 },
    { defaultThinkingLevel: "" }, { defaultThinkingLevel: "extreme" }, { defaultThinkingLevel: 1 },
    { defaultModel: "chosen/group/model", defaultThinkingLevel: "bogus" }]) {
    const denied = await defaults(bad);
    assert.equal(denied.status, 400);
    assert.equal((await denied.json()).error.code, "invalid_settings");
  }
  assert.deepEqual(readSettings().raw, { maxLive: 8 });
  assert.equal((await post("", { cwd, thinkingLevel: "bogus" })).status, 400);
  // 已保存模型后来被移除，pi --model 探测回了相近 id。仍可读到原配置并手动改掉它。
  saveSettings({ defaultModel: "chosen/group/missing" });
  const missing = await (await defaults()).json();
  assert.equal(missing.defaultModel, "chosen/group/missing");
  assert.equal(missing.model, null);
  const chosen = "chosen/group/model";
  const configured = await (await defaults({ defaultModel: chosen, defaultThinkingLevel: "high", maxLive: 1 })).json();
  assert.equal(configured.model, chosen);
  assert.equal(configured.level, "high");
  assert.ok(configured.levels.includes("xhigh"));
  assert.deepEqual(await (await defaults()).json(), configured);
  assert.deepEqual(readSettings().raw, { maxLive: 8, defaultModel: chosen, defaultThinkingLevel: "high" });
  for (const [override, expected, level] of [
    [{}, selected, "high"], [{ thinkingLevel: "off" }, selected, "off"],
    [{ model: "default/group/model" }, fallback, "high"], [{ model: "default/group/model", thinkingLevel: "low" }, fallback, "low"],
    [{ model: "default/group/model", thinkingLevel: "xhigh" }, fallback, "high"], // pi 夹取
  ]) {
    fs.writeFileSync(log, "");
    const created = await post("", { cwd, ...override });
    assert.equal(created.status, 201);
    const { session } = await created.json();
    assert.equal(session.thinkingLevel, level);
    assert.equal((await post(`/${session.id}/prompt`, { text: "first" })).status, 200);
    assert.deepEqual(trace().find((c) => c.type === "prompt"), { type: "prompt", model: expected, thinkingLevel: level });
    hub.registry.get(session.id).stop();
  }
  process.env.FAKE_PI_IGNORE_LEVEL = "1";
  assert.equal((await post("", { cwd })).status, 400);
  delete process.env.FAKE_PI_IGNORE_LEVEL;
  // 已有会话恢复时保持原模型，不拿建会话的 model 覆盖它。
  const resumeId = "0a3c7af5-27a0-4c3a-9c95-abb16df9292e";
  writeSessionFixture(resumeId, cwd);
  fs.writeFileSync(log, "");
  const resumed = await post("", { cwd, id: resumeId, model: "chosen/group/model", thinkingLevel: "low" });
  assert.equal(resumed.status, 201);
  assert.equal(hub.registry.get(resumeId).model, null);
  assert.equal(trace().some((c) => c.type === "set_model"), false);
  assert.equal(trace().some((c) => c.type === "set_thinking_level"), false);
  // 已有会话主动切换与回退后重新确认共用一个入口，不能被初始模型/同名后端覆盖。
  const activate = () => post(`/${resumeId}/model`, { provider: selected.provider, modelId: selected.id });
  assert.equal((await activate()).status, 200);
  assert.equal((await activate()).status, 200);
  assert.deepEqual(hub.registry.get(resumeId).snapshot().model, selected);
  assert.equal((await post(`/${resumeId}/prompt`, { text: "edited" })).status, 200);
  assert.deepEqual(trace().find((c) => c.type === "prompt").model, selected);
  assert.equal(trace().filter((c) => c.type === "set_model").length, 1);
  const fromSlash = await post(`/${resumeId}/command`, { text: "/new" });
  assert.equal(fromSlash.status, 200);
  const { session: fresh } = await fromSlash.json();
  assert.notEqual(fresh.id, resumeId);
  assert.deepEqual(fresh.model, selected);
  assert.equal(fresh.thinkingLevel, "high");
  hub.registry.get(fresh.id).stop();
  const followModel = await (await defaults({ defaultModel: null })).json();
  assert.equal(followModel.model, native.model);
  assert.equal(followModel.defaultThinkingLevel, "high");
  assert.deepEqual(readSettings().raw, { maxLive: 8, defaultThinkingLevel: "high" });
  assert.deepEqual(await (await defaults({ defaultThinkingLevel: null })).json(), native);
  assert.deepEqual(readSettings().raw, { maxLive: 8 });
  assert.deepEqual(hub.registry.get(resumeId).snapshot().model, selected);
  hub.registry.get(resumeId).stop();
  const { sessionSelection } = await import("../src/sessions-index.mjs");
  const file = path.join(cwd, "tree.jsonl");
  fs.writeFileSync(file, [
    { type: "model_change", id: "a", parentId: null, provider: "original", modelId: "group/model" },
    { type: "thinking_level_change", id: "b", parentId: "a", thinkingLevel: "low" },
    { type: "thinking_level_change", id: "c", parentId: "b", thinkingLevel: "high" },
    { type: "message", id: "d", parentId: "c", message: { role: "user", content: "x".repeat(80000) } },
    { type: "message", id: "e", parentId: "b", message: { role: "assistant", provider: "chosen", model: "group/model" } },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  assert.deepEqual(sessionSelection(file), { model: "chosen/group/model", thinkingLevel: "low" });
  // 非 live 会话的 /state 快照必须带会话文件里上一轮真实模型与档位（网页恢复展示的真源）。
  const stateId = "8f0e7d6c-5b4a-4392-8170-6f5e4d3c2b1a";
  const stateFile = writeSessionFixture(stateId, cwd, "state");
  const ts = new Date().toISOString();
  fs.writeFileSync(stateFile, [
    { type: "session", id: stateId, cwd, timestamp: ts },
    { type: "model_change", id: "s-a", parentId: null, timestamp: ts, provider: "chosen", modelId: "group/model" },
    { type: "thinking_level_change", id: "s-b", parentId: "s-a", timestamp: ts, thinkingLevel: "high" },
    { type: "message", id: "s-c", parentId: "s-b", timestamp: ts, message: { role: "user", content: [{ type: "text", text: "state" }] } },
    { type: "message", id: "s-d", parentId: "s-c", timestamp: ts, message: { role: "assistant", provider: "chosen", model: "group/model", content: [{ type: "text", text: "ok" }] } },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  const { invalidateSessionScan } = await import("../src/sessions-index.mjs");
  invalidateSessionScan();
  const stateRes = await fetch(`http://127.0.0.1:${port}/v1/sessions/${stateId}/state`, {
    headers: { authorization: `Bearer ${hub.token}` },
  });
  assert.equal(stateRes.status, 200);
  const stateBody = await stateRes.json();
  assert.equal(stateBody.live, false);
  assert.equal(stateBody.state.model, "chosen/group/model");
  assert.equal(stateBody.state.thinkingLevel, "high");
  // registry 在 start 完成前就可见；直接并发投递也不能越过模型确认。
  fs.writeFileSync(log, "");
  const { LiveSession } = await import("../src/pi-session.mjs");
  const starting = new LiveSession({ id: "starting", cwd, model: "chosen/group/model", thinkingLevel: "low", noToken: true });
  try {
    await Promise.all([starting.start(), starting.command("prompt", { message: "first" })]);
    assert.deepEqual(trace().find((c) => c.type === "prompt").model, selected);
    assert.equal(trace().find((c) => c.type === "prompt").thinkingLevel, "low");
  } finally {
    starting.stop();
  }
  // 即便 set_model 返回成功，get_state 仍然不对也不得放行；失败不污染同键重试。
  fs.writeFileSync(log, "");
  const retry = { cwd, model: "chosen/group/model", clientRequestId: "retry" };
  process.env.FAKE_PI_IGNORE_MODEL = "1";
  const failed = await post("", retry);
  assert.equal(failed.status, 400);
  assert.equal(hub.registry.list().length, 0);
  assert.equal(trace().filter((c) => c.type === "prompt").length, 0);
  delete process.env.FAKE_PI_IGNORE_MODEL;
  assert.equal((await post("", retry)).status, 201);
  console.log("FIRST-TURN-MODEL: OK (override / matched / alias / defaults / levels / restore / resume / concurrent / mismatch / retry)");
} finally {
  await hub.close();
}
