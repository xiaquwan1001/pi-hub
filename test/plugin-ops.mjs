#!/usr/bin/env node
/**
 * 插件管理服务端（搜索 / 安装 / 卸载）判据。
 *
 * 覆盖：
 *   - 纯函数：normalizePluginQuery / normalizePluginSource / isRemovablePluginSource /
 *     planPluginSearch / parseNpmViewOutput / parseNpmSearchOutput（正控 + 阴控）；
 *   - createPluginOps（注入假 run/spawn，不联网、不真装）：
 *       命令 argv 固定且不经 shell、env 非交互、探测超时/失败映射 502 plugin_search_failed、
 *       GitHub 查询返回可安装 source、npm exact 优先 + 去重 + 上限 10、
 *       install/remove 成功返回 plugins 快照、already-installed、remove 未配置 404、
 *       命令失败 500、并发 409 plugin_operation_busy；
 *   - 路由端到端（临时 hub + 假 run + 临时 AGENT_DIR/settings.json）：operator 门（无凭据 401、
 *     远端 viewer cookie 403 operator_required、主令牌通过）、search → install → remove、
 *     坏 query/source 400、未安装 404。
 *
 * 隔离：PI_HUB_CONFIG_DIR / PI_HUB_AGENT_DIR 等全指临时目录，绝不碰真实 ~/.pi/agent。
 * 用法：node test/plugin-ops.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-plugin-ops-")));
const CONFIG = path.join(ROOT, "config");
const ROUTE_AGENT = path.join(ROOT, "route-agent");
const SESSIONS = path.join(ROOT, "sessions");
const UPLOADS = path.join(ROOT, "uploads");
for (const dir of [CONFIG, ROUTE_AGENT, SESSIONS, UPLOADS]) fs.mkdirSync(dir, { recursive: true });

process.env.PI_HUB_CONFIG_DIR = CONFIG;
process.env.PI_HUB_AGENT_DIR = ROUTE_AGENT;
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
process.env.PI_HUB_UPLOAD_DIR = UPLOADS;
process.env.PI_HUB_PI_BIN = "/nonexistent/pi-missing";
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_ALLOW_SELF_UPDATE;
delete process.env.PI_HUB_TRUST_PROXY;

const { HttpError } = await import("../src/registry.mjs");
const {
  createPluginOps,
  isRemovablePluginSource,
  normalizePluginQuery,
  normalizePluginSource,
  parseNpmSearchOutput,
  parseNpmViewOutput,
  planPluginSearch,
} = await import("../src/plugin-boundary/ops.mjs");
const { createHubServer } = await import("../src/server.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const mk = (name) => {
  const dir = path.join(ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
const writeJson = (dir, name, value) => fs.writeFileSync(path.join(dir, name), `${JSON.stringify(value, null, 2)}\n`);
const readJson = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));

function expectHttp(label, fn, status, code) {
  let err = null;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  const ok = err instanceof HttpError && err.status === status && (code === undefined || err.code === code);
  check(`${label} → ${status} ${code ?? ""}`.trim(), ok, err ? `got ${err.status}/${err.code}: ${err.message}` : "no error thrown");
  return err;
}
async function expectHttpAsync(label, fn, status, code) {
  let err = null;
  try {
    await fn();
  } catch (e) {
    err = e;
  }
  const ok = err instanceof HttpError && err.status === status && (code === undefined || err.code === code);
  check(`${label} → ${status} ${code ?? ""}`.trim(), ok, err ? `got ${err.status}/${err.code}: ${err.message}` : "no error thrown");
  return err;
}

/** 假执行器：记录每次命令行（argv 数组）并按 handler 返回。 */
function makeRunner(handler) {
  const calls = [];
  const run = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return handler(cmd, args, opts);
  };
  return { calls, run };
}

try {
  // ========================================================================
  // 1) 纯函数
  // ========================================================================
  check(
    "normalizePluginQuery 接受合法 query 并 trim（含 scoped/owner-repo/200 字）",
    normalizePluginQuery(" taskboard ") === "taskboard" &&
      normalizePluginQuery("@scope/pkg") === "@scope/pkg" &&
      normalizePluginQuery("owner/repo") === "owner/repo" &&
      normalizePluginQuery("a".repeat(200)) === "a".repeat(200),
  );
  check(
    "normalizePluginQuery 拒绝空/超长/控制字符/换行/以 - 开头/非字符串",
    [
      null,
      undefined,
      5,
      "",
      "   ",
      "-foo",
      " --flag",
      "a".repeat(201),
      "a\nb",
      "a\tb",
      "a\u0000b",
      "x\r\ny",
    ].every((v) => normalizePluginQuery(v) === null),
  );

  check(
    "normalizePluginSource 接受合法 npm 源（含 scoped 与版本）",
    normalizePluginSource("npm:pi-foo") === "npm:pi-foo" &&
      normalizePluginSource(" npm:@scope/pkg@1.2.3 ") === "npm:@scope/pkg@1.2.3" &&
      normalizePluginSource("npm:pi-foo@latest") === "npm:pi-foo@latest" &&
      normalizePluginSource("npm:@scope/pkg") === "npm:@scope/pkg",
  );
  check(
    "normalizePluginSource 接受 GitHub 源并规范化为 git:github.com/owner/repo[@ref]",
    normalizePluginSource("git:github.com/owner/repo") === "git:github.com/owner/repo" &&
      normalizePluginSource("git:github.com/owner/repo@main") === "git:github.com/owner/repo@main" &&
      normalizePluginSource("https://github.com/owner/repo") === "git:github.com/owner/repo" &&
      normalizePluginSource("https://github.com/owner/repo.git") === "git:github.com/owner/repo" &&
      normalizePluginSource("github:owner/repo") === "git:github.com/owner/repo" &&
      normalizePluginSource("github:owner/repo@v1") === "git:github.com/owner/repo@v1",
  );
  check(
    "normalizePluginSource 拒绝本地路径/空白/控制字符/其他域名/以 - 开头/坏形状",
    [
      null,
      "",
      "  ",
      "./local/path",
      "../escape",
      "/abs/path",
      "file:./x",
      "-npm:pi-foo",
      "npm:",
      "npm:-bad",
      "npm:foo bar",
      "npm:foo\nbar",
      "npm:foo;rm -rf /",
      "npm:@scope",
      "npm:foo@",
      "github:owner",
      "github:owner/repo@-bad",
      "git:github.com/owner",
      "git:github.com/owner/repo/extra",
      "https://gitlab.com/owner/repo",
      "https://github.com.evil.com/owner/repo",
      "http://github.com/owner/repo",
      "git@github.com:owner/repo.git",
    ].every((v) => normalizePluginSource(v) === null),
    JSON.stringify(normalizePluginSource("https://gitlab.com/owner/repo")),
  );

  const packages = ["npm:pi-a", { source: "https://github.com/owner/repo" }, { source: "npm:pi-b@1.0.0" }];
  check(
    "isRemovablePluginSource 接受已配置项（含规范化等价）并拒绝未配置/坏源",
    isRemovablePluginSource("npm:pi-a", packages) === true &&
      isRemovablePluginSource("git:github.com/owner/repo", packages) === true &&
      isRemovablePluginSource("github:owner/repo", packages) === true &&
      isRemovablePluginSource("npm:pi-b@1.0.0", packages) === true &&
      isRemovablePluginSource("npm:pi-c", packages) === false &&
      isRemovablePluginSource("npm:-bad", packages) === false &&
      isRemovablePluginSource("npm:pi-a", []) === false,
  );

  check(
    "planPluginSearch 解析 GitHub 仓库形态（4 种写法 + ref）",
    (() => {
      const forms = [
        ["github:owner/repo", "git:github.com/owner/repo"],
        ["owner/repo", "git:github.com/owner/repo"],
        ["github.com/owner/repo", "git:github.com/owner/repo"],
        ["https://github.com/owner/repo", "git:github.com/owner/repo"],
        ["github:owner/repo@dev", "git:github.com/owner/repo@dev"],
      ];
      return forms.every(([q, source]) => {
        const p = planPluginSearch(q);
        return p.kind === "github" && p.repo === "owner/repo" && p.source === source;
      });
    })(),
  );
  check(
    "planPluginSearch 非 GitHub 走 npm（合法 spec 带 npmSpec，普通词 npmSpec=null）",
    (() => {
      const a = planPluginSearch(" taskboard ");
      const b = planPluginSearch("hello world");
      const c = planPluginSearch("@scope/pkg");
      return (
        a.kind === "npm" && a.query === "taskboard" && a.npmSpec === "taskboard" &&
        b.kind === "npm" && b.npmSpec === null &&
        c.kind === "npm" && c.npmSpec === "@scope/pkg"
      );
    })(),
  );
  expectHttp("planPluginSearch 坏 query", () => planPluginSearch("-bad"), 400, "invalid_plugin_query");
  expectHttp("planPluginSearch 空 query", () => planPluginSearch("   "), 400, "invalid_plugin_query");

  check(
    "parseNpmViewOutput 解析对象/数组；坏 JSON/空/非对象 → null",
    (() => {
      const one = parseNpmViewOutput(JSON.stringify({ name: "pi-foo", version: "1.2.3", description: "foo" }));
      const arr = parseNpmViewOutput(JSON.stringify([{ name: "pi-foo", version: "1.0.0", description: null }]));
      return (
        Array.isArray(one) && one.length === 1 && one[0].source === "npm:pi-foo" && one[0].kind === "npm" &&
        one[0].version === "1.2.3" && one[0].description === "foo" &&
        Array.isArray(arr) && arr.length === 1 && arr[0].version === "1.0.0" && arr[0].description === "" &&
        parseNpmViewOutput("not json") === null &&
        parseNpmViewOutput("[]") === null &&
        parseNpmViewOutput("5") === null
      );
    })(),
  );
  check(
    "parseNpmSearchOutput 解析数组并过滤坏行；坏 JSON/非数组 → null",
    (() => {
      const rows = parseNpmSearchOutput(
        JSON.stringify([
          { name: "pi-foo", version: "1.0.0", description: "foo" },
          { name: 5 },
          null,
          { name: "pi-bar", version: "2.0.0" },
        ]),
      );
      return (
        Array.isArray(rows) && rows.length === 2 && rows[0].name === "pi-foo" && rows[1].source === "npm:pi-bar" &&
        rows[1].description === "" &&
        parseNpmSearchOutput("{}") === null &&
        parseNpmSearchOutput("bad") === null
      );
    })(),
  );

  // ========================================================================
  // 2) createPluginOps：命令 argv / 结果映射
  // ========================================================================
  {
    const dir = mk("ops-github");
    const { calls, run } = makeRunner(async () => ({ code: 0, stdout: "refs/heads/main\n", stderr: "", timedOut: false }));
    const ops = createPluginOps({ agentDir: dir, piBin: "/fake/pi", describePlugins: () => ({ marker: 1 }), run });
    const res = await ops.search("github:owner/repo");
    const call = calls[0];
    check(
      "GitHub 搜索：argv 固定 [git, ls-remote, --heads, url] 且可安装 source 正确",
      res.query === "github:owner/repo" &&
        res.results.length === 1 &&
        res.results[0].source === "git:github.com/owner/repo" &&
        res.results[0].kind === "github" &&
        res.results[0].version === null &&
        call.cmd === "git" &&
        Array.isArray(call.args) &&
        call.args.join(" ") === "ls-remote --heads https://github.com/owner/repo.git" &&
        call.opts.timeoutMs > 0 &&
        call.opts.env.GIT_TERMINAL_PROMPT === "0" &&
        call.opts.env.PI_CODING_AGENT_DIR === dir,
      JSON.stringify(call),
    );

    const failing = makeRunner(async () => ({ code: 128, stdout: "", stderr: "fatal: repository not found", timedOut: false }));
    const failOps = createPluginOps({ agentDir: dir, piBin: "/fake/pi", describePlugins: () => ({}), run: failing.run });
    const err = await expectHttpAsync("GitHub 搜索失败", () => failOps.search("owner/repo"), 502, "plugin_search_failed");
    check("GitHub 搜索失败 message 带截断 stderr", typeof err?.message === "string" && err.message.includes("repository not found"), err?.message);
  }

  {
    const dir = mk("ops-npm");
    const searchRows = Array.from({ length: 12 }, (_, i) => ({
      name: `pi-pkg-${i}`,
      version: `1.0.${i}`,
      description: `desc ${i}`,
    }));
    const { calls, run } = makeRunner(async (cmd, args) => {
      if (cmd === "npm" && args[0] === "view") {
        return { code: 0, stdout: JSON.stringify({ name: "pi-foo", version: "9.9.9", description: "exact" }), stderr: "", timedOut: false };
      }
      return { code: 0, stdout: JSON.stringify([{ name: "pi-foo", version: "1.0.0" }, ...searchRows]), stderr: "", timedOut: false };
    });
    const ops = createPluginOps({ agentDir: dir, piBin: "/fake/pi", describePlugins: () => ({}), run });
    const res = await ops.search("pi-foo");
    check(
      "npm 搜索：先 npm view 再 npm search（argv 固定）",
      calls.length === 2 &&
        calls[0].cmd === "npm" &&
        Array.isArray(calls[0].args) &&
        calls[0].args.join(" ") === "view pi-foo name version description --json" &&
        calls[1].args.join(" ") === "search pi-foo --json --searchlimit=10" &&
        calls.every((c) => c.opts.env.npm_config_yes === "true" && c.opts.env.CI === "1"),
      JSON.stringify(calls.map((c) => c.args)),
    );
    const names = res.results.map((r) => r.name);
    check(
      "npm 搜索：exact 优先、去重、最多 10 条、source 映射 npm:<name>",
      res.results.length === 10 &&
        names[0] === "pi-foo" &&
        new Set(names).size === names.length &&
        res.results[0].version === "9.9.9" &&
        res.results[0].source === "npm:pi-foo" &&
        res.results.every((r) => r.kind === "npm"),
      `${res.results.length} / ${names.join(",")}`,
    );
  }

  {
    const dir = mk("ops-npm-partial");
    const { run } = makeRunner(async (cmd, args) => {
      if (args[0] === "view") return { code: 1, stdout: "", stderr: "npm ERR! 404", timedOut: false };
      return { code: 0, stdout: JSON.stringify([{ name: "pi-bar", version: "2.0.0" }]), stderr: "", timedOut: false };
    });
    const ops = createPluginOps({ agentDir: dir, piBin: "/fake/pi", describePlugins: () => ({}), run });
    const res = await ops.search("pi-bar");
    check("npm 搜索：view 失败但 search 成功仍 200", res.results.length === 1 && res.results[0].name === "pi-bar");
  }

  {
    const dir = mk("ops-npm-fail");
    const { run } = makeRunner(async () => ({ code: 1, stdout: "", stderr: "registry down", timedOut: false }));
    const ops = createPluginOps({ agentDir: dir, piBin: "/fake/pi", describePlugins: () => ({}), run });
    const err = await expectHttpAsync("npm view+search 都失败", () => ops.search("pi-missing"), 502, "plugin_search_failed");
    check("npm 搜索都失败 message 带两处原因", err.message.includes("npm view") && err.message.includes("npm search") && err.message.includes("registry down"), err.message);

    const timeoutRunner = makeRunner(async () => ({ code: null, stdout: "", stderr: "", timedOut: true }));
    const timeoutOps = createPluginOps({ agentDir: dir, piBin: "/fake/pi", describePlugins: () => ({}), run: timeoutRunner.run });
    const timeoutErr = await expectHttpAsync("npm 搜索超时", () => timeoutOps.search("pi-missing"), 502, "plugin_search_failed");
    check("超时进入错误 message", timeoutErr.message.includes("timed out"), timeoutErr.message);
  }

  // install / remove
  {
    const dir = mk("ops-install");
    writeJson(dir, "settings.json", { packages: [] });
    const snapshot = { host: { settingsPackages: [{ source: "npm:pi-foo" }] } };
    const { calls, run } = makeRunner(async (cmd, args) => {
      if (args[0] === "install") writeJson(dir, "settings.json", { packages: [{ source: "npm:pi-foo" }] });
      return { code: 0, stdout: "ok line\n", stderr: "", timedOut: false };
    });
    const ops = createPluginOps({ agentDir: dir, piBin: "/fake/pi", describePlugins: () => snapshot, run });
    const res = await ops.install("npm:pi-foo");
    const call = calls[0];
    check(
      "install：argv [pi, install, source]、非交互 env、返回 action installed + plugins 快照",
      res.ok === true &&
        res.source === "npm:pi-foo" &&
        res.action === "installed" &&
        res.outputTail.includes("ok line") &&
        res.plugins === snapshot &&
        call.cmd === "/fake/pi" &&
        Array.isArray(call.args) &&
        call.args.join(" ") === "install npm:pi-foo" &&
        call.opts.env.PI_CODING_AGENT_DIR === dir &&
        call.opts.env.PI_HUB_AGENT_DIR === dir &&
        call.opts.env.GIT_TERMINAL_PROMPT === "0" &&
        call.opts.env.npm_config_yes === "true" &&
        call.opts.env.CI === "1" &&
        call.opts.timeoutMs > 0,
      JSON.stringify(call),
    );

    const res2 = await ops.install("npm:pi-foo");
    check("install：已配置同 source 直接 already-installed 且不 spawn", res2.action === "already-installed" && res2.outputTail === "" && calls.length === 1, `${res2.action}/${calls.length}`);

    const removed = await ops.remove("npm:pi-foo");
    check(
      "remove：已配置项执行 pi remove 并返回 action removed + plugins 快照",
      removed.ok === true &&
        removed.source === "npm:pi-foo" &&
        removed.action === "removed" &&
        removed.plugins === snapshot &&
        calls[1].cmd === "/fake/pi" &&
        calls[1].args.join(" ") === "remove npm:pi-foo",
      JSON.stringify(calls[1]),
    );
    await expectHttpAsync("remove 未配置项", () => ops.remove("npm:pi-other"), 404, "plugin_not_installed");
    await expectHttpAsync("install 坏源", () => ops.install("../local"), 400, "invalid_plugin_source");
    await expectHttpAsync("remove 坏源", () => ops.remove("https://gitlab.com/a/b"), 400, "invalid_plugin_source");
  }

  {
    const dir = mk("ops-fail");
    writeJson(dir, "settings.json", { packages: [] });
    const { run } = makeRunner(async () => ({ code: 2, stdout: "", stderr: "install boom", timedOut: false }));
    const ops = createPluginOps({ agentDir: dir, piBin: "/fake/pi", describePlugins: () => ({}), run });
    const err = await expectHttpAsync("install 命令失败", () => ops.install("npm:pi-foo"), 500, "plugin_install_failed");
    check("install 失败 message 带 stderr", err.message.includes("install boom"), err.message);

    writeJson(dir, "settings.json", { packages: ["npm:pi-foo"] });
    const err2 = await expectHttpAsync("remove 命令失败", () => ops.remove("npm:pi-foo"), 500, "plugin_remove_failed");
    check("remove 失败 message 带 exit", err2.message.includes("exit 2"), err2.message);
  }

  {
    // 主机串行：第一个未结束时第二个必须 409 plugin_operation_busy
    const dir = mk("ops-busy");
    writeJson(dir, "settings.json", { packages: [] });
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const { run } = makeRunner(async () => {
      await gate;
      return { code: 0, stdout: "slow ok", stderr: "", timedOut: false };
    });
    const ops = createPluginOps({ agentDir: dir, piBin: "/fake/pi", describePlugins: () => ({}), run });
    const first = ops.install("npm:pi-slow");
    const err = await expectHttpAsync("并发操作 → 409 plugin_operation_busy", () => ops.install("npm:pi-other"), 409, "plugin_operation_busy");
    const errRemove = await expectHttpAsync("并发 remove → 409 plugin_operation_busy", () => ops.remove("npm:pi-slow"), 409, "plugin_operation_busy");
    release();
    const done = await first;
    check("busy 结束后操作释放（第一个成功）", done.action === "installed" && err instanceof HttpError && errRemove instanceof HttpError);
    const after = await ops.install("npm:pi-other");
    check("busy 释放后可再次操作", after.action === "installed");
  }

  {
    // spawnImpl 注入：验证默认 spawnRun 的 options（argv 数组、shell:false、stdin ignore、硬超时 timer）
    const dir = mk("ops-spawn");
    writeJson(dir, "settings.json", { packages: [] });
    const seen = [];
    const spawnImpl = (cmd, args, options) => {
      seen.push({ cmd, args, options });
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      setImmediate(() => {
        child.stdout.emit("data", Buffer.from("spawned ok\n"));
        child.emit("close", 0, null);
      });
      return child;
    };
    const ops = createPluginOps({ agentDir: dir, piBin: "/fake/pi", describePlugins: () => ({}), spawnImpl });
    const res = await ops.install("npm:pi-spawn");
    const call = seen[0];
    check(
      "默认 spawnRun：固定 argv、shell:false、stdin ignore、env 非交互",
      res.action === "installed" &&
        call.cmd === "/fake/pi" &&
        Array.isArray(call.args) &&
        call.args.join(" ") === "install npm:pi-spawn" &&
        call.options.shell === false &&
        Array.isArray(call.options.stdio) &&
        call.options.stdio[0] === "ignore" &&
        call.options.env.CI === "1" &&
        call.options.env.PI_CODING_AGENT_DIR === dir,
      JSON.stringify({ cmd: call?.cmd, args: call?.args, shell: call?.options?.shell }),
    );
  }

  // ========================================================================
  // 3) 路由端到端（临时 hub + 假 run + 临时 settings.json）
  // ========================================================================
  writeJson(ROUTE_AGENT, "settings.json", { packages: [] });
  const e2eCalls = [];
  const e2eRun = async (cmd, args, opts) => {
    e2eCalls.push({ cmd, args, opts });
    if (cmd === "git" && args[0] === "ls-remote") {
      return { code: 0, stdout: "refs/heads/main\n", stderr: "", timedOut: false };
    }
    if (cmd === "/fake/pi" && args[0] === "install") {
      const doc = readJson(ROUTE_AGENT, "settings.json");
      const list = Array.isArray(doc.packages) ? doc.packages : [];
      list.push({ source: args[1] });
      writeJson(ROUTE_AGENT, "settings.json", { ...doc, packages: list });
      return { code: 0, stdout: "installed by fake pi\n", stderr: "", timedOut: false };
    }
    if (cmd === "/fake/pi" && args[0] === "remove") {
      const doc = readJson(ROUTE_AGENT, "settings.json");
      const list = (Array.isArray(doc.packages) ? doc.packages : []).filter((entry) => {
        const src = typeof entry === "string" ? entry : entry?.source;
        return src !== args[1];
      });
      writeJson(ROUTE_AGENT, "settings.json", { ...doc, packages: list });
      return { code: 0, stdout: "removed by fake pi\n", stderr: "", timedOut: false };
    }
    return { code: 1, stdout: "", stderr: `unexpected command ${cmd} ${args.join(" ")}`, timedOut: false };
  };

  const hub = createHubServer({
    fetchJson: async () => ({ tag_name: "v0.0.0" }),
    admin: { env: { PI_HUB_ALLOW_SELF_UPDATE: "0" }, exit: () => {}, spawnImpl: () => ({ on() {}, unref() {} }) },
    plugins: { agentDir: ROUTE_AGENT, piBin: "/fake/pi", run: e2eRun },
  });
  const address = await hub.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${address.port}`;
  const call = async (method, apiPath, { headers = {}, body } = {}) => {
    const res = await fetch(base + apiPath, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    return { status: res.status, body: parsed, text };
  };
  try {
    const login = await fetch(`${base}/v1/web/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: hub.token }),
    });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
    const bearer = { authorization: `Bearer ${hub.token}`, "content-type": "application/json" };
    const csrfRes = await call("GET", "/v1/web/csrf", { headers: { cookie } });
    const remoteCookie = {
      cookie,
      "x-forwarded-for": "203.0.113.9",
      "x-pi-csrf": csrfRes.body?.csrf ?? "",
      "content-type": "application/json",
    };

    const noAuthSearch = await call("GET", "/v1/plugins/search?q=owner/repo", { headers: {} });
    const noAuthInstall = await call("POST", "/v1/plugins/install", { headers: { "content-type": "application/json" }, body: { source: "npm:pi-foo" } });
    check(
      "路由：无凭据 search/install ⇒ 401 unauthorized",
      noAuthSearch.status === 401 && noAuthInstall.status === 401 && e2eCalls.length === 0,
      `${noAuthSearch.status}/${noAuthInstall.status}`,
    );

    const remoteSearch = await call("GET", "/v1/plugins/search?q=owner/repo", { headers: remoteCookie });
    const remoteInstall = await call("POST", "/v1/plugins/install", { headers: remoteCookie, body: { source: "npm:pi-foo" } });
    const remoteRemove = await call("POST", "/v1/plugins/remove", { headers: remoteCookie, body: { source: "npm:pi-foo" } });
    check(
      "路由：远端 viewer cookie ⇒ 403 operator_required（不触发命令）",
      remoteSearch.status === 403 &&
        remoteSearch.body?.error?.code === "operator_required" &&
        remoteInstall.status === 403 &&
        remoteInstall.body?.error?.code === "operator_required" &&
        remoteRemove.status === 403 &&
        remoteRemove.body?.error?.code === "operator_required" &&
        e2eCalls.length === 0,
      `${remoteSearch.status}/${remoteInstall.status}/${remoteRemove.status} calls=${e2eCalls.length}`,
    );

    const badQuery = await call("GET", `/v1/plugins/search?q=${encodeURIComponent("-bad")}`, { headers: bearer });
    const badSource = await call("POST", "/v1/plugins/install", { headers: bearer, body: { source: "../local" } });
    const notInstalled = await call("POST", "/v1/plugins/remove", { headers: bearer, body: { source: "npm:pi-missing" } });
    check(
      "路由：坏 query 400 invalid_plugin_query / 坏源 400 invalid_plugin_source / 未安装 404 plugin_not_installed",
      badQuery.status === 400 &&
        badQuery.body?.error?.code === "invalid_plugin_query" &&
        badSource.status === 400 &&
        badSource.body?.error?.code === "invalid_plugin_source" &&
        notInstalled.status === 404 &&
        notInstalled.body?.error?.code === "plugin_not_installed" &&
        e2eCalls.length === 0,
      `${badQuery.status}/${badSource.status}/${notInstalled.status}`,
    );

    const search = await call("GET", "/v1/plugins/search?q=github:owner/repo", { headers: bearer });
    check(
      "路由：主令牌 GET search ⇒ 200 {query, results:[{source:git:github.com/owner/repo,kind:github}]}",
      search.status === 200 &&
        search.body?.query === "github:owner/repo" &&
        Array.isArray(search.body?.results) &&
        search.body.results.length === 1 &&
        search.body.results[0].source === "git:github.com/owner/repo" &&
        search.body.results[0].kind === "github" &&
        search.body.results[0].version === null,
      JSON.stringify(search.body),
    );

    const install = await call("POST", "/v1/plugins/install", { headers: bearer, body: { source: "github:owner/repo" } });
    const afterInstall = readJson(ROUTE_AGENT, "settings.json").packages.map((p) => (typeof p === "string" ? p : p.source));
    check(
      "路由：安装 GitHub 源（规范化）⇒ 200 installed + plugins 全量快照含该 source",
      install.status === 200 &&
        install.body?.ok === true &&
        install.body?.source === "git:github.com/owner/repo" &&
        install.body?.action === "installed" &&
        typeof install.body?.outputTail === "string" &&
        install.body.outputTail.includes("installed by fake pi") &&
        install.body?.plugins?.host?.settingsPackages?.some((p) => p.source === "git:github.com/owner/repo") &&
        afterInstall.includes("git:github.com/owner/repo") &&
        e2eCalls.some((c) => c.cmd === "/fake/pi" && c.args.join(" ") === "install git:github.com/owner/repo"),
      JSON.stringify({ status: install.status, body: install.body }),
    );

    const again = await call("POST", "/v1/plugins/install", { headers: bearer, body: { source: "git:github.com/owner/repo" } });
    check("路由：再次安装同源 ⇒ already-installed 不重复 spawn", again.status === 200 && again.body?.action === "already-installed" && e2eCalls.filter((c) => c.args[0] === "install").length === 1, JSON.stringify(again.body));

    const remove = await call("POST", "/v1/plugins/remove", { headers: bearer, body: { source: "git:github.com/owner/repo" } });
    const afterRemove = readJson(ROUTE_AGENT, "settings.json").packages;
    check(
      "路由：remove ⇒ 200 removed + plugins 快照里已消失",
      remove.status === 200 &&
        remove.body?.ok === true &&
        remove.body?.source === "git:github.com/owner/repo" &&
        remove.body?.action === "removed" &&
        remove.body?.plugins?.host?.settingsPackages?.length === 0 &&
        afterRemove.length === 0 &&
        e2eCalls.some((c) => c.cmd === "/fake/pi" && c.args.join(" ") === "remove git:github.com/owner/repo"),
      JSON.stringify({ status: remove.status, body: remove.body }),
    );

    check(
      "端到端：所有子进程调用均走 argv 数组（无 shell 字符串拼接）",
      e2eCalls.length === 3 &&
        e2eCalls.every((c) => Array.isArray(c.args) && c.args.every((a) => typeof a === "string") && c.opts && typeof c.opts.timeoutMs === "number"),
      JSON.stringify(e2eCalls.map((c) => [c.cmd, c.args])),
    );

    // ---- GET /v1/plugins 主机分类：pi install 插件（settingsPackages） vs npm 直接装包（npmPackages，只读） ----
    // 夹具：真实 pi 插件（pi 清单 + 常规目录）、仅 pi-package keyword 的库、普通 npm 包、未声明的 pi 清单依赖。
    const nm = path.join(ROUTE_AGENT, "npm", "node_modules");
    const writeNpmPkg = (name, pkg, extra) => {
      const dir = path.join(nm, ...name.split("/"));
      fs.mkdirSync(dir, { recursive: true });
      writeJson(dir, "package.json", pkg);
      if (extra) extra(dir);
    };
    writeNpmPkg(
      "pi-real-plugin",
      { name: "pi-real-plugin", version: "1.2.3", keywords: ["pi-package"], pi: { extensions: ["./extensions/main.ts"] } },
      (dir) => {
        fs.mkdirSync(path.join(dir, "extensions"), { recursive: true });
        fs.writeFileSync(path.join(dir, "extensions", "main.ts"), "export default {};\n");
      },
    );
    writeNpmPkg(
      "pi-conventional-plugin",
      { name: "pi-conventional-plugin", version: "0.3.0", keywords: ["pi-package"] },
      (dir) => {
        fs.mkdirSync(path.join(dir, "extensions"), { recursive: true });
        fs.writeFileSync(path.join(dir, "extensions", "index.ts"), "export default {};\n");
      },
    );
    writeNpmPkg("pi-hub-client", { name: "pi-hub-client", version: "0.1.7", keywords: ["pi", "pi-package", "library"] });
    writeNpmPkg("plain-lib", { name: "plain-lib", version: "0.0.1" });
    // P2-2 坏值阴控：非空普通对象以外的 `pi` 字段都不算真实清单。
    writeNpmPkg("bad-pi-string", { name: "bad-pi-string", version: "1.0.0", pi: "yes" });
    writeNpmPkg("bad-pi-number", { name: "bad-pi-number", version: "1.0.0", pi: 1 });
    writeNpmPkg("bad-pi-empty-object", { name: "bad-pi-empty-object", version: "1.0.0", pi: {} });
    writeNpmPkg("bad-pi-array", { name: "bad-pi-array", version: "1.0.0", pi: [] });
    writeNpmPkg("@scope/core-lib", {
      name: "@scope/core-lib",
      version: "2.0.0",
      keywords: ["pi-package"],
      pi: { extensions: ["./src/index.ts"] },
    });
    writeJson(ROUTE_AGENT, "settings.json", { packages: ["npm:pi-real-plugin", "npm:pi-conventional-plugin"] });

    const pluginsRes = await call("GET", "/v1/plugins", { headers: bearer });
    const expectedHost = {
      declared: ["npm:pi-real-plugin", "npm:pi-conventional-plugin"],
      npmOnly: ["pi-hub-client", "plain-lib", "@scope/core-lib", "bad-pi-string", "bad-pi-number", "bad-pi-empty-object", "bad-pi-array"],
      declaredNpm: ["pi-real-plugin", "pi-conventional-plugin"],
      manifest: {
        "pi-hub-client": false,
        "plain-lib": false,
        "@scope/core-lib": true,
        "bad-pi-string": false,
        "bad-pi-number": false,
        "bad-pi-empty-object": false,
        "bad-pi-array": false,
      },
    };
    const hostClassification = (body, expected) => {
      const host = body?.host ?? {};
      const sources = (host.settingsPackages ?? []).map((p) => (typeof p === "string" ? p : p.source));
      const npmPackages = Array.isArray(host.npmPackages) ? host.npmPackages : [];
      const byName = Object.fromEntries(npmPackages.map((p) => [p.name, p]));
      return (
        sources.length === expected.declared.length &&
        expected.declared.every((s) => sources.includes(s)) &&
        expected.npmOnly.every((name) => Boolean(byName[name])) &&
        expected.declaredNpm.every((name) => !byName[name]) &&
        Object.entries(expected.manifest).every(([name, flag]) => byName[name]?.hasPiManifest === flag)
      );
    };
    check(
      "路由 GET /v1/plugins：声明插件只在 settingsPackages；npmPackages 为未声明的 npm 直接装包且仅真实 pi 清单算 hasPiManifest",
      pluginsRes.status === 200 && hostClassification(pluginsRes.body, expectedHost),
      JSON.stringify({ status: pluginsRes.status, host: pluginsRes.body?.host }),
    );
    // 阴控：旧缺陷形状（重复列出声明插件 / 仅 keyword 库标 hasPiManifest:true / 坏值 pi 字段算清单）必须被同一判据判红。
    const buggyBody = structuredClone(pluginsRes.body);
    buggyBody.host.npmPackages.push({ name: "pi-real-plugin", version: "1.2.3", hasPiManifest: true });
    const keywordBuggy = structuredClone(pluginsRes.body);
    keywordBuggy.host.npmPackages.find((p) => p.name === "pi-hub-client").hasPiManifest = true;
    const badPiBuggy = structuredClone(pluginsRes.body);
    badPiBuggy.host.npmPackages.find((p) => p.name === "bad-pi-string").hasPiManifest = true;
    check(
      "路由 GET /v1/plugins 阴控：旧缺陷分类（重复插件 / keyword 当 pi 清单 / 坏值 pi 字符串当清单）被同一判据判红",
      !hostClassification(buggyBody, expectedHost) && !hostClassification(keywordBuggy, expectedHost) && !hostClassification(badPiBuggy, expectedHost),
    );
  } finally {
    await hub.close().catch(() => {});
  }
} finally {
  try {
    fs.rmSync(ROOT, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

console.log(`\nplugin-ops.mjs：${failures === 0 ? "OK" : `FAIL（${failures} 条）`}`);
process.exit(failures === 0 ? 0 : 1);
