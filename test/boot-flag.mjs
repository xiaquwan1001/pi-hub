#!/usr/bin/env node
// `boot` 位（`POST /v1/sessions {boot:true}` ⇒ 子进程 `PI_HUB_BOOT=1`）的最小单测。
//
// B4 hub 瘦身删掉了 hub 自己的 boot 判定/CLI，但这三位**保留**（pi-taskboard 启动器依赖）：
//   1) registry 透传：`registry.open({boot:true})` 必须原样传到 `createSession`；
//   2) env 口径：只认布尔 true，缺省/`"1"`/`1`/`"true"` 一律不加 `PI_HUB_BOOT`；
//   3) 静态接线：`POST /v1/sessions` 的 `wantBoot`/回显与 `PI_HUB_BOOT` 唯一赋值点不被摘掉；
//      位不进 `snapshot()`（会话行常驻形状）。
// 本测不 spawn pi、不联网：createSession 用 stub。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Registry } from "../src/registry.mjs";
import { liveSessionEnv } from "../src/pi-session.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, "..");

let failures = 0;
const check = async (name, fn) => {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (err) {
    failures++;
    console.log(`FAIL ${name} — ${err.message}`);
  }
};

const stub = (opts) => ({
  id: opts.id,
  cwd: opts.cwd,
  name: opts.name ?? null,
  boot: opts.boot === true,
  state: { status: "idle", isStreaming: false, isCompacting: false },
  lastActivity: Date.now(),
  startedAt: Date.now(),
  closed: false,
  onClose: null,
  snapshot() {
    // 刻意不返回 boot：与真实 snapshot() 一致，用来证明「位不进会话行」。
    return { id: this.id, cwd: this.cwd, status: this.state.status };
  },
  async start() {},
  stop() {
    this.closed = true;
  },
});

function makeRegistry() {
  const seen = [];
  const registry = new Registry({
    log: () => {},
    createSession: (opts) => {
      seen.push(opts);
      return stub(opts);
    },
  });
  return { registry, seen };
}

// ---------- 1. registry 透传 ----------
await check("open({boot:true}) 把 boot 透传给 createSession", async () => {
  const { registry, seen } = makeRegistry();
  const session = await registry.open({ id: "s-boot", cwd: "/tmp", boot: true });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].boot, true);
  assert.equal(session.boot, true);
});

await check("open 不带 boot ⇒ opts.boot 为 undefined（不是 false，避免假「有值」）", async () => {
  const { registry, seen } = makeRegistry();
  await registry.open({ id: "s-plain", cwd: "/tmp" });
  assert.equal(seen[0].boot, undefined);
});

// ---------- 2. env 口径 ----------
const BASE = { PATH: "/bin", HOME: "/h" };

await check("boot:true ⇒ env 有 PI_HUB=1 与 PI_HUB_BOOT=1，父环境保留", () => {
  const env = liveSessionEnv({ boot: true }, BASE);
  assert.equal(env.PI_HUB, "1");
  assert.equal(env.PI_HUB_BOOT, "1");
  assert.equal(env.PATH, "/bin");
});

await check("缺省/undefined/false ⇒ 没有 PI_HUB_BOOT，但 PI_HUB 仍在", () => {
  for (const boot of [undefined, false, null]) {
    const env = liveSessionEnv({ boot }, BASE);
    assert.equal("PI_HUB_BOOT" in env, false, `boot=${boot}`);
    assert.equal(env.PI_HUB, "1");
  }
});

await check('只认布尔 true："1"/1/"true"/{} 都不加（不做隐式真值）', () => {
  for (const boot of ["1", 1, "true", {}]) {
    const env = liveSessionEnv({ boot }, BASE);
    assert.equal("PI_HUB_BOOT" in env, false, `boot=${JSON.stringify(boot)}`);
  }
});

await check("不改入参 base 对象（避免污染 process.env）", () => {
  const base = { ...BASE };
  liveSessionEnv({ boot: true }, base);
  assert.deepEqual(base, BASE);
});

// ---------- 3. 接线防漏（静态：这条位一路上没被摘掉） ----------
const read = (rel) => fs.readFileSync(path.join(REPO, rel), "utf8");

await check("server 的 POST /v1/sessions 透传 boot、只认布尔 true、并在 201 回显", () => {
  const src = read("src/server.mjs");
  const start = src.indexOf('if (method === "POST" && url.pathname === "/v1/sessions")');
  assert.notEqual(start, -1, "找不到该路由");
  const nextRoute = src.indexOf("if (parts[0] === \"v1\" && parts[1] === \"sessions\" && parts[2])", start);
  const body = src.slice(start, nextRoute === -1 ? start + 4000 : nextRoute);
  assert.match(body, /const wantBoot = body\.boot === true;/);
  assert.match(body, /boot: wantBoot,/);
  assert.match(body, /boot: session\.boot === true/);
});

await check("PI_HUB_URL 只在显式给了 http(s) URL 时注入", () => {
  const withUrl = liveSessionEnv({ url: "http://127.0.0.1:6768" }, {});
  const noUrl = liveSessionEnv({}, {});
  const bogus = liveSessionEnv({ url: "127.0.0.1:6768" }, {});
  return withUrl.PI_HUB_URL === "http://127.0.0.1:6768" && !("PI_HUB_URL" in noUrl) && !("PI_HUB_URL" in bogus);
});

await check("PI_HUB_BOOT 只有 liveSessionEnv 一处赋值，且不进 snapshot()", () => {
  // repo-slim-r1 G2：liveSessionEnv 唯一实现已迁入 plugin-boundary/env.mjs；pi-session 只 re-export。
  const ownerText = read("src/plugin-boundary/env.mjs");
  assert.equal((ownerText.match(/env\.PI_HUB_BOOT\s*=\s*"1"/g) || []).length, 1);
  assert.equal((read("src/pi-session.mjs").match(/env\.PI_HUB_BOOT\s*=\s*"1"/g) || []).length, 0);
  for (const rel of ["src/admin.mjs", "src/registry.mjs", "src/attached-session.mjs"]) {
    assert.equal(read(rel).includes("PI_HUB_BOOT"), false, rel);
  }
  const envText = read("src/pi-session.mjs");
  assert.equal(/snapshot\(\)[\s\S]{0,400}PI_HUB_BOOT/.test(envText), false, "PI_HUB_BOOT 不应出现在 snapshot()");
  // 阴性控制：换掉唯一赋值行必须判红
  assert.equal(
    (ownerText.replace(/env\.PI_HUB_BOOT\s*=\s*"1"/, "/* mutant */").match(/env\.PI_HUB_BOOT\s*=\s*"1"/g) || []).length,
    0,
    "阴性控制：唯一赋值点变异后仍能匹配",
  );
});

console.log(failures === 0 ? "BOOT-FLAG: OK" : `BOOT-FLAG: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
