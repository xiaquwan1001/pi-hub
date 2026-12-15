#!/usr/bin/env node
// `boot` 位的最小单测（`pi-hub boot` 的开机标记）。
//
// 为什么要钉三件事：
//   1) 位不能丢在 registry 层 —— `registry.open({boot:true})` 必须原样传到 `createSession`，
//      否则 `pi-session.mjs` 拿不到、env 里就不会有 `PI_HUB_BOOT`，会话内插件永远不注入（静默失效）。
//   2) 位的语义是「只在 spawn 时刻存在」—— 只认布尔 true，缺省/`"1"`/`1` 一律不加 env。
//   3) 位不能进 `snapshot()` —— 那是会话行的常驻形状（AttachedSession 必须同形），
//      也不该进 `admin.json` 的恢复路径（否则断电重启会把「开机」带过去）。
//
// 本测不 spawn pi、不联网：createSession 用 stub（形状教训见 test/registry-evict.mjs 注释）。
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
  const body = src.slice(start, start + 2000);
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

await check("PI_HUB_BOOT 只有 liveSessionEnv 一处赋值，boot/admin/registry/attached 都不碰", () => {
  assert.equal((read("src/pi-session.mjs").match(/env\.PI_HUB_BOOT\s*=\s*"1"/g) || []).length, 1);
  for (const rel of ["src/boot.mjs", "src/admin.mjs", "src/registry.mjs", "src/attached-session.mjs"]) {
    assert.equal(read(rel).includes("PI_HUB_BOOT"), false, rel);
  }
});

await check("boot CLI 只在无 prompt 时发 boot:true，对「无回显」与「attached」各留 warn，且两者都不产生 skip", () => {
  // 2026-12-09 修：boot 的 CLI 主体早已从 bin/pi-hub.mjs 挪到 src/cli/boot.mjs（命令面收敛），
  // 旧写法按 `if (command === "boot")` 切片 → 切出空串（恒 FAIL）。按现在的落点读文件。
  //
  // median-boot-forensics-r1 §2-1：有 prompt 的条目**不带** boot 位（否则 boot-brief 先起轮 ⇒
  // 随后 POST prompt 撞 409 prompt_rejected）。静态断言 + 阴性控制：把条件去掉改回无条件 boot:true 必红。
  const body = read("src/cli/boot.mjs");
  const hasConditionalBootFlag = (src) => /\.\.\.\(prompt\s*\?\s*\{\}\s*:\s*\{\s*boot:\s*true\s*\}\)/.test(src);
  const hasStrayBootFlag = (src) => /\bboot:\s*true\b/.test(
    src
      .replace(/\/\/[^\n]*/g, "")
      .replace(/\.\.\.\(prompt\s*\?\s*\{\}\s*:\s*\{\s*boot:\s*true\s*\}\)/g, ""),
  );
  assert.equal(hasConditionalBootFlag(body), true, "缺 `...(prompt ? {} : { boot: true })`：有 prompt 时仍会发 boot:true");
  assert.equal(hasStrayBootFlag(body), false, "除条件式外不得出现无条件 boot: true（追加一行也会必红）");
  assert.equal(
    hasConditionalBootFlag(body.replace(/\.\.\.\(prompt\s*\?\s*\{\}\s*:\s*\{\s*boot:\s*true\s*\}\)/, "boot: true,")),
    false,
    "阴性控制：无条件 boot:true 必须判红",
  );
  assert.match(body, /boot_env=unsupported/);
  assert.match(body, /boot_env=attached/);
  // 两条 warn 分支只 emit，不 push skipped / 不设 skipAllReason
  for (const marker of ["boot_env=unsupported", "boot_env=attached"]) {
    const at = body.indexOf(marker);
    const line = body.slice(body.lastIndexOf("\n", at), at + 200).split("\n")[0];
    assert.equal(/skipped\.push|skipAllReason\s*=/.test(line), false, marker);
  }
});

await check("旧的 prompt_and_boot_flag 双投 warn 已按新口径删除（有 prompt 不再发 boot 位，不再双投）", () => {
  const body = read("src/cli/boot.mjs");
  assert.equal(body.includes("prompt_and_boot_flag"), false, "旧双投 warn 应已删除（新口径：有 prompt 不带 boot:true）");
  assert.equal(/const withPrompt = config\.sessions\.filter\(\(s\) => s\.enabled && s\.prompt\)/.test(body), false);
});

console.log(failures === 0 ? "BOOT-FLAG: OK" : `BOOT-FLAG: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
