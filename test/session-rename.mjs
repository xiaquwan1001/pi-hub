#!/usr/bin/env node
// 只用隔离会话库 + fake-pi：从 HTTP 入口验证改名、续跑、回收和冷启动重扫。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir, writeSessionFixture } from "./_isolate.mjs";
import { sessionIndicator } from "../packages/web/model-status.js";

const cwd = tempDir("workspace");
const agentDir = tempDir("agent");
const log = path.join(cwd, "spawn.log");
Object.assign(process.env, {
  PI_HUB_CONFIG_DIR: tempDir("config"), PI_HUB_AGENT_DIR: agentDir, PI_CODING_AGENT_DIR: agentDir,
  PI_CODING_AGENT_SESSION_DIR: tempDir("sessions"), PI_HUB_EXTRA_SESSION_DIRS: "", PI_HUB_WEB: "off",
  PI_HUB_UPLOAD_DIR: tempDir("uploads"), XDG_RUNTIME_DIR: tempDir("run"), PI_HUB_MAX_LIVE: "1",
  PI_HUB_PI_BIN: fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url)), FAKE_PI_SPAWN_LOG: log,
});
delete process.env.PI_SUBAGENT_CHILD;
const { createHubServer } = await import("../src/server.mjs");
const { listSessions, contentUpdatedAtMs } = await import("../src/sessions-index.mjs");
const { ownerPath, tryClaimOwner } = await import("pi-session-integrity/core");
const id = randomUUID(), other = randomUUID();
const file = writeSessionFixture(id, cwd), otherFile = writeSessionFixture(other, cwd);
const append = (entry) => fs.appendFileSync(file, JSON.stringify(entry) + "\n");
const message = () => ({ type: "message", message: { role: "assistant", content: "a".repeat(100_000), stopReason: "stop" } });
append({ type: "session_info", name: "头部旧名" });
append(message());
append({ type: "session_info", name: "原生尾部标题" });
const then = Date.now() - 86_400_000;
fs.utimesSync(file, then / 1000, then / 1000);
const before = fs.statSync(file);
const readAtMs = then + 5000;
const coldRow = () => JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e",
  `import {findSession} from ${JSON.stringify(new URL("../src/sessions-index.mjs", import.meta.url).href)}; process.stdout.write(JSON.stringify(findSession(${JSON.stringify(id)})));`,
], { encoding: "utf8" }));
const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }), livenessScanMs: 0 });
const { port } = await hub.listen({ host: "127.0.0.1", port: 0 });
const request = async (suffix, body, status = 200, method = body ? "POST" : "GET") => {
  const response = await fetch(`http://127.0.0.1:${port}/v1/sessions${suffix}`, {
    method, headers: { authorization: `Bearer ${hub.token}`, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const result = await response.json();
  assert.equal(response.status, status, `${method} ${suffix}: ${result.error?.code ?? response.status}`);
  return result;
};
const rows = async () => (await request("")).sessions;
const row = async () => (await rows()).find((s) => s.id === id);
const rename = (key, name, status) => request(`/${key}/name`, { name }, status);
try {
  await request(`/${id}/inactive`, { inactive: true });
  const original = await rows();
  const result = await rename(id, " 新标题 ");
  assert.equal(fs.existsSync(log), false, "磁盘会话重命名不能启动 Pi");
  assert.equal(hub.registry.live.size, 0);
  assert.equal(original.at(-1).name, "原生尾部标题");
  assert.equal(result.name, "新标题");
  assert.deepEqual(await rows(), original.map((s) => s.id === id ? { ...s, name: result.name } : s));
  assert.equal((await row()).inactive, true);
  assert.equal(sessionIndicator(await row(), { readAtMs }).unread, false);
  assert.equal(sessionIndicator(await row(), { readAtMs: then - 5000 }).unread, true);
  assert.equal(fs.statSync(file).size, before.size);
  assert.equal(fs.statSync(file).mtimeMs, before.mtimeMs);
  assert.equal((await request(`/${id}/state`)).state.name, result.name);
  assert.equal((await request(`?q=${encodeURIComponent(result.name)}`)).sessions[0].id, id);
  assert.equal(coldRow().name, result.name);
  console.log("PASS 不活跃改名：零 spawn，顺序/已读/未读/文件/标记不变，搜索、状态和重启一致");

  await rename(id, "  ", 400);
  await rename(randomUUID(), "missing", 404);
  const pointer = ownerPath(otherFile, { agentDir });
  const lock = pointer.replace(/\.owner\.json$/, ".lock");
  fs.mkdirSync(lock, { recursive: true });
  await rename(other, "locked", 409);
  fs.rmdirSync(lock);
  assert.ok(tryClaimOwner(otherFile, { pid: process.ppid, cwd }, { agentDir }).ok);
  await rename(other, "conflict", 409);
  fs.unlinkSync(pointer);
  assert.equal(fs.existsSync(log), false);
  console.log("PASS 未知、空白、持锁及外部 owner 均未启动 Pi");

  process.env.FAKE_PI_SESSION_FILE = process.env.FAKE_PI_RENAME_FILE = file;
  const resumed = await request("", { id, cwd }, 201);
  assert.equal(resumed.session.name, result.name);
  const additions = () => fs.readFileSync(file).subarray(before.size).toString("utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(additions().map((entry) => entry.type), ["thinking_level_change", "session_info"]);
  assert.equal(additions().at(-1).name, result.name);
  assert.equal(sessionIndicator(await row(), { readAtMs }).unread, false);
  const live = hub.registry.get(id);
  await rename(other, "普通关闭会话");
  assert.equal(hub.registry.get(id), live);
  assert.equal((await rows()).find((s) => s.id === other).name, "普通关闭会话");
  assert.equal(fs.readFileSync(log, "utf8").trim().split("\n").length, 1);
  assert.equal((await row()).updatedAt, original.at(-1).updatedAt);
  assert.equal(contentUpdatedAtMs(file, 0), before.mtimeMs);
  await rename(id, "在线改名");
  assert.equal((await row()).name, "在线改名");
  assert.equal(hub.registry.reap(0), 1);
  assert.equal((await row()).live, false);
  assert.equal((await row()).name, "在线改名");
  assert.equal(coldRow().updatedAt, original.at(-1).updatedAt);
  const reopened = await request("", { id, cwd }, 201);
  assert.equal(reopened.session.name, "在线改名");
  assert.deepEqual(additions().map((entry) => entry.type), ["thinking_level_change", "session_info", "session_info", "thinking_level_change"]);
  assert.equal(hub.registry.reap(0), 1);
  assert.equal(coldRow().updatedAt, original.at(-1).updatedAt);
  assert.equal(sessionIndicator(await row(), { readAtMs }).unread, false);
  console.log("PASS 满槽仍可改名；显式恢复同步、live RPC、回收重开不重复写名，补写思考档位不点亮未读");

  append(message());
  listSessions({ force: true });
  assert.equal(coldRow().name, "在线改名");
  assert.equal(sessionIndicator(await row(), { readAtMs }).unread, true);
  await rename(id, "待同步");
  append({ type: "session_info", name: "桌面新名" });
  listSessions({ force: true });
  assert.equal((await row()).name, "桌面新名");
  append({ type: "session_info", name: "  " });
  assert.equal(coldRow().name, null);
  await rename(id, "将删除");
  await request(`/${id}?delete=1`, undefined, 200, "DELETE");
  assert.equal(fs.existsSync(file), false);
  console.log("PASS 新消息推进未读；原生改名、清名优先；真删除成功");
} finally {
  await hub.close();
}
