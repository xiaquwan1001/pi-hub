#!/usr/bin/env node
// pi 1.12.0, Node 26：只启已装发行包，不走 pi 更新包装器。运行方法见 README。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const server = fileURLToPath(new URL("../", import.meta.url));
const release = process.env.HOST_ROOT;
const cli = release && join(release, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
if (!cli || !fs.existsSync(cli) || Number(process.versions.node.split(".")[0]) < 26) {
  console.error("需要 HOST_ROOT 指向已安装的 pi 1.12.0 发行根和 Node 26 的网络权限隔离");
  process.exit(77);
}
const baseline = process.argv.includes("--baseline");
const selftest = process.argv.includes("--selftest");
assert(!(baseline && selftest));

if (selftest) {
  const SELF = fileURLToPath(import.meta.url);
  const baseDir = fs.mkdtempSync(join(fs.realpathSync(os.tmpdir()), "pi-args-selftest-"));
  const edit = (copy, find, replace) => {
    const file = join(copy, "src/pi-args.mjs");
    const text = fs.readFileSync(file, "utf8");
    if (!text.includes(find)) throw new Error(`selftest 锚点不存在：${find.slice(0, 60)}`);
    fs.writeFileSync(file, text.replace(find, replace));
  };
  const copyImpl = (name) => {
    const copy = join(baseDir, name);
    fs.cpSync(join(server, "src"), join(copy, "src"), { recursive: true });
    fs.cpSync(join(server, "extensions"), join(copy, "extensions"), { recursive: true });
    try {
      fs.copyFileSync(join(server, "package.json"), join(copy, "package.json"));
    } catch {
      /* optional */
    }
    return copy;
  };
  const runCase = (name, only, expected, mutate = () => {}) => {
    const copy = copyImpl(name);
    mutate(copy);
    const res = spawnSync(process.execPath, [SELF], {
      env: { ...process.env, PI_HUB_EXT_SRC: copy, PI_ARGS_CLI_ONLY: only },
      encoding: "utf8",
      timeout: 300_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    const stdout = res.stdout ?? "", stderr = res.stderr ?? "";
    let ok;
    if (expected === null) {
      ok = !res.error && res.signal === null && res.status === 0 && /^PI-ARGS-CLI: OK\b/m.test(stdout) && !/AssertionError/.test(stderr);
    } else {
      ok = !res.error && res.signal === null && res.status === 1 && /AssertionError/.test(stderr) &&
        stderr.includes(expected) && !/ERR_MODULE_NOT_FOUND|ERR_ACCESS_DENIED/.test(stderr);
    }
    console.log(`${ok ? "PASS" : "FAIL"} selftest:${name} rc=${res.status} expected=${expected ?? "OK"}`);
    if (!ok) console.log(`${stdout}\n${stderr}`.split("\n").slice(-12).join("\n"));
    try {
      fs.rmSync(copy, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    return ok ? 0 : 1;
  };
  const anchor = {
    candidates: '    ].filter((p) => existsFile(p) && (p === HUB_TREE_EXTENSION || autoPackageAllowed(p, cwd)));',
    allow: '  return filter === undefined ? true : packageFilterAllows(extensionPath, packageRoot, filter);',
    register: '  return filter === undefined ? true : packageFilterAllows(extensionPath, packageRoot, filter);',
    explicit: '    const extensions = appendHub(configured);',
    sessionAll: '  if (session === "all") {',
    sessionNone: '    return { mode: "none", extensions: hubExtensions, hubExtensions: loadsHubExtensions(hubExtensions) };',
    envNone: '  if (mode === "none") return { mode, extensions: [], hubExtensions: false };',
    argsLoop: '  for (const ext of plan.extensions) args.push("-e", ext);',
    pattern: '    const normalized = toPosix(hostNormalizePath(pattern));',
    exact: '  return hostNormalizePath(stripped);',
  };
  let bad = 0;
  try {
    bad += runCase("baseline", "A/d,C/d,D/d,D/p,J/d,K/d,L/d,M/d,N/d", null);
    bad += runCase("J-normalizes-dot-slash", "J/d", "J/d/default factories", (copy) =>
      edit(copy, anchor.pattern, "    const normalized = toPosix(path.normalize(pattern));"));
    bad += runCase("N-loses-exact-dot-slash", "N/d", "N/d/default factories", (copy) =>
      edit(copy, anchor.exact, "  return hostNormalizePath(pattern);"));
    bad += runCase("D-auto-ignores-filter", "D/d", "D/d/default factories", (copy) =>
      edit(copy, anchor.allow, "    return true;"));
    bad += runCase("B-loses-P", "B/d", "B/d/default factories", (copy) =>
      edit(copy, anchor.candidates, "    ].filter((p) => existsFile(p) && p === HUB_TREE_EXTENSION);"));
    bad += runCase("G-loses-P", "G/d", "G/d/default factories", (copy) =>
      edit(copy, anchor.candidates, "    ].filter((p) => existsFile(p) && p === HUB_TREE_EXTENSION);"));
    bad += runCase("C-order-changes", "C/d", "C/d/default factories", (copy) =>
      edit(copy, anchor.register, "    if (filter === undefined) return false;"));
    bad += runCase("E-registers-twice", "E/d", "E/d/default argv", (copy) =>
      edit(copy, anchor.argsLoop, '  for (const ext of plan.extensions) { args.push("-e", ext); if (ext.includes("better-custom-provider")) args.push("-e", ext); }'));
    bad += runCase("F-registers-twice", "F/d", "F/d/default argv", (copy) =>
      edit(copy, anchor.argsLoop, '  for (const ext of plan.extensions) { args.push("-e", ext); if (ext.includes("better-custom-provider")) args.push("-e", ext); }'));
    bad += runCase("pr-drops-user-path", "D/p", "D/p/default factories", (copy) =>
      edit(copy, anchor.explicit, "    const extensions = appendHub([]);"));
    bad += runCase("r-reorders-user-path", "D/r", "D/r/default plan", (copy) =>
      edit(copy, anchor.explicit, "    const extensions = appendHub(configured).reverse();"));
    bad += runCase("ab-uses-global", "D/a", "D/a/default factories", (copy) =>
      edit(copy, anchor.sessionAll, '  if (session === "all" && false) {'));
    bad += runCase("ab-uses-global-b", "D/b", "D/b/default plan", (copy) =>
      edit(copy, anchor.sessionAll, '  if (session === "all" && false) {'));
    bad += runCase("stv-drops-H", "D/s", "D/s/default plan", (copy) =>
      edit(copy, anchor.sessionNone, '    return { mode: "none", extensions: [], hubExtensions: false };'));
    bad += runCase("fnz-adds-H", "D/f", "D/f/default plan", (copy) =>
      edit(copy, anchor.envNone, "  if (mode === \"none\") return { mode, extensions: hubExtensions, hubExtensions: loadsHubExtensions(hubExtensions) };"));
  } finally {
    try {
      fs.rmSync(baseDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  process.exit(bad ? 1 : 0);
}
const tmp = fs.mkdtempSync(join(fs.realpathSync(os.tmpdir()), "pi-args-cli-"));
const home = join(tmp, "home"), work = join(home, "work"), agent = join(home, "agent");
const pkg = "better-custom-provider", source = `npm:${pkg}`, root = join(agent, "npm/node_modules", pkg);
const implRoot = process.env.PI_HUB_EXT_SRC ? resolve(process.env.PI_HUB_EXT_SRC) : server;
const srcFile = join(implRoot, "src/pi-args.mjs");
const liveness = join(implRoot, "src/plugin-boundary/session-liveness.mjs");
const only = process.env.PI_ARGS_CLI_ONLY ? new Set(process.env.PI_ARGS_CLI_ONLY.split(",")) : null;
const P = join(root, "index.ts"), U = join(agent, "extensions/u.ts");
let H = join(server, "extensions/hub-tree.js");
const log = join(home, "calls"), events = join(home, "events"), coverage = join(home, "coverage");
const target = "p1-probe/target", base = "p1-base/anchor", sid = "11111111-2222-4333-8444-555555555555";
const api = { api: "openai-completions", baseUrl: "https://no-service.invalid/v1", apiKey: "synthetic-only" };
const queries = ["get_state", "get_commands", "get_available_models"];
const input = queries.map((type) => JSON.stringify({ type })).join("\n") + "\n";
const offline = ["--offline", "--no-approve", "--no-context-files", "--no-mcp", "--no-tools", "--no-skills", "--no-prompt-templates", "--no-themes"];
const permissions = ["--permission", "--allow-inspector", ...[resolve(release), server, home, implRoot].map((p) => `--allow-fs-read=${p}`), `--allow-fs-write=${home}`];
const env = {
  PATH: dirname(process.execPath), HOME: home, TMPDIR: join(home, "tmp"), PI_CODING_AGENT_DIR: agent,
  PI_HUB: "1", PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_HUB_NO_SYSTEMD: "1",
  PI_HUB_AUTO_UPDATE_BOOT: "off", PI_HUB_AUTO_UPDATE_IDLE: "off", PI_HUB_ATTACH_RELAY: "0",
};
const put = (p, value) => {
  fs.mkdirSync(dirname(p), { recursive: true });
  fs.writeFileSync(p, typeof value === "string" ? value : JSON.stringify(value));
};
const read = (p) => fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
const remove = (p) => fs.rmSync(p, { recursive: true, force: true });

// 预期来自输入，不从实测参数、工厂或模型表反推。C+ 另测同名命令、注册覆盖和回调顺序。
const layouts = {
  A: [{}, "U1B"], B: [{}, "PU1T"], C: [{ packages: [source] }, "PU1T"],
  D: [{ packages: [{ source, extensions: [] }] }, baseline ? "PU1T" : "U1B"],
  E: [{ extensions: [P] }, "PU1T"], F: [{}, "PU1T"], G: [{}, "PU1T"],
  // 普通模式保留 ./ 前缀（宿主 normalizePath/minimatch）：不命中入口即排除；+/- 精确模式剥 ./。
  J: [{ packages: [{ source, extensions: ["./index.ts"] }] }, "U1B"],
  K: [{ packages: [{ source, extensions: ["index.ts"] }] }, "PU1T"],
  L: [{ packages: [{ source, extensions: ["!./index.ts"] }] }, "PU1T"],
  M: [{ packages: [{ source, extensions: ["!*.ts", "+./index.ts"] }] }, "PU1T"],
  N: [{ packages: [{ source, extensions: ["+index.ts", "-./index.ts"] }] }, "U1B"],
  "C+": [{ packages: [source] }, "PU1T"],
};
const focusedModes = ["d", "a", "b", "p", "r"];
const layoutModes = { J: focusedModes, K: focusedModes, L: focusedModes, M: focusedModes, N: focusedModes };
const modes = {
  d: [], a: ["off", "all"], b: [U, "all"], p: [P], r: [[P, P, H, H].join(":")], u: [U],
  f: ["off"], n: ["none"], z: [""], s: [undefined, "none"], t: [P, "none"], v: ["off", "none"],
};
function expected(layout, mode) {
  const discovery = layouts[layout][1];
  if ("dab".includes(mode)) return ["all", discovery.startsWith("P") ? [P, H] : [H], discovery];
  if ("pr".includes(mode)) return ["explicit", mode === "p" ? [P, H] : [P, P, H, H], layout === "A" ? ".1X" : "P1T"];
  const fallback = layout === "G" ? "?" : "B";
  if (mode === "u") return ["explicit", [U, H], `U1${fallback}`];
  return "fnz".includes(mode) ? ["none", [], `.0${fallback}`] : ["none", [H], `.1${fallback}`];
}

function extension(id, conflict) {
  const provider = { ...api, models: [{ id: "target", name: id, reasoning: false, input: ["text"], contextWindow: 8192,
    maxTokens: 512, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] };
  return `import {appendFileSync} from 'node:fs'; export default function(pi) {
    appendFileSync(${JSON.stringify(log)}, '${id}');
    pi.on('session_start', () => { appendFileSync(${JSON.stringify(events)}, '${id}'); });
    ${conflict ? `pi.registerCommand('same-name', { description: '${id}', handler: async () => {} });` : ""}
    ${conflict || id === "P" ? `pi.registerProvider('p1-probe', ${JSON.stringify(provider)});` : ""}
  }`;
}
function setup(layout) {
  remove(home);
  fs.mkdirSync(join(work, ".agents/skills"), { recursive: true });
  fs.mkdirSync(env.TMPDIR);
  put(join(agent, "settings.json"), { ...layouts[layout][0], defaultProvider: "p1-probe", defaultModel: "target" });
  if (layout !== "G") put(join(agent, "models.json"), { providers: { "p1-base": { ...api, models: [{ id: "anchor" }] } } });
  put(U, extension("U", layout === "C+"));
  if (layout !== "A") {
    put(join(root, "package.json"), { name: pkg, version: "0.0.1", pi: { extensions: ["./index.ts"] } });
    put(P, extension("P", layout === "C+"));
  }
  if (layout === "F") fs.symlinkSync(P, join(agent, "extensions/by-user.ts"));
}
function run(args, config = {}) {
  const result = spawnSync(process.execPath, [...permissions, cli, ...args], {
    cwd: work, env: { ...env, ...config }, input, encoding: "utf8", timeout: 30_000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.doesNotMatch(result.stderr, /ERR_ACCESS_DENIED|ERR_MODULE_NOT_FOUND/i);
  return result;
}
function calls(file, name) {
  const scripts = fs.readdirSync(coverage).flatMap((f) => JSON.parse(read(join(coverage, f))).result);
  return scripts.filter((s) => s.url === pathToFileURL(file).href).flatMap((s) => s.functions)
    .filter((f) => f.functionName === name).reduce((n, f) => n + f.ranges[0].count, 0);
}
const ref = (model) => `${model.provider}/${model.id}`;
let ok = 0, rejected = 0;
function check(implementation, layout, mode, force, fault) {
  setup(layout);
  const [global, session] = modes[mode];
  if (global === undefined) delete process.env.PI_HUB_EXTENSIONS;
  else process.env.PI_HUB_EXTENSIONS = global;
  const [kind, paths, symbol] = expected(layout, mode);
  const factories = symbol.slice(0, -2).replace(".", ""), h = Number(symbol.at(-2)), outcome = symbol.at(-1);
  const label = `${layout}/${mode}/${force ? "target" : "default"}`;
  const plan = implementation.extensionPlan({ session, cwd: work });
  const args = implementation.piArgs({ cwd: work, extensions: session, sessionId: session ? sid : null, noSession: !session, model: force ? target : null });
  if (fault === "duplicate") put(join(agent, "extensions/extra.ts"), extension("P", false));
  const r = run([...args, ...offline], { NODE_V8_COVERAGE: coverage, ...(global === undefined ? {} : { PI_HUB_EXTENSIONS: global }) });
  const messages = r.stdout.trim().split("\n").filter(Boolean).map((s) => JSON.parse(s));
  const data = Object.fromEntries(messages.map((m) => [m.command, m.data]));
  const commands = data.get_commands?.commands;
  const selected = data.get_state?.model;
  const badPath = outcome === "X", missing = force && outcome !== "T";
  const rc = Number(badPath || missing);
  const actual = read(log);
  assert.equal(actual, factories, `${label} factories`);
  assert.deepEqual(plan, { mode: kind, extensions: paths, hubExtensions: !!h }, `${label} plan`);
  assert.deepEqual(args, ["--mode", "rpc", ...(kind === "all" ? [] : ["--no-extensions"]), ...paths.flatMap((p) => ["-e", p]),
    ...(session ? ["--session-id", sid] : ["--no-session"]), ...(force ? ["--model", target] : [])], `${label} argv`);
  assert.equal(calls(H, "default"), h, `${label} H`);
  assert.equal(calls(liveness, "installSessionLiveness"), h, `${label} liveness`);
  assert.equal(r.status, rc, `${label} exit`);
  assert.equal(r.stderr.includes(`Extension path does not exist: ${P}`), badPath, `${label} path diagnostic`);
  assert.doesNotMatch(r.stderr.split("\n").filter((s) => !s.includes(`Extension path does not exist: ${P}`)).join("\n"), /Failed to load extension/i);
  assert.equal(r.stderr.includes(`Model "${target}" not found`), missing, `${label} model diagnostic`);
  assert.equal(r.stderr.includes("No models available"), outcome === "?", `${label} no models`);
  if (rc) {
    assert.deepEqual(messages, [], `${label} unexpected RPC`);
    rejected++;
  } else {
    assert.deepEqual(messages.map((m) => m.success && m.command).sort(), [...queries].sort(), `${label} RPC`);
    assert.equal(read(events), factories, `${label} session_start`);
    if (session) assert.equal(data.get_state.sessionId, sid, `${label} session`);
    const rewinds = commands.filter((c) => c.name.startsWith("hub-rewind")).map((c) => [c.name, c.source, c.sourceInfo.path]);
    assert.deepEqual(rewinds, h ? [["hub-rewind", "extension", H]] : [], `${label} H command`);
    const models = data.get_available_models.models;
    assert.deepEqual(models.map(ref).sort(), [...(layout === "G" ? [] : [base]), ...(outcome === "T" ? [target] : [])].sort(), `${label} models`);
    assert.equal(ref(selected), outcome === "T" ? target : outcome === "B" ? base : "unknown/unknown", `${label} selected`);
    if (layout === "C+") {
      assert.deepEqual(commands.filter((c) => c.name.startsWith("same-name")).map((c) => [c.name, c.description, c.sourceInfo.path]),
        [["same-name:1", "P", P], ["same-name:2", "U", U]], `${label} collision`);
      assert.equal(models.find((m) => ref(m) === target).name, "U", `${label} winning provider`);
      assert.equal(selected.name, "U", `${label} winning model`);
    }
    ok++;
  }
  return symbol;
}

try {
  Object.assign(process.env, env, { PI_HUB_AGENT_DIR: agent });
  setup("A");
  const version = run(["--offline", "--version"]);
  assert.equal(version.status, 0);
  assert.equal(version.stdout.trim(), "1.12.0");
  console.log(`pi ${version.stdout.trim()} ${process.version} ${baseline ? "baseline" : "candidate"}`);
  const implementation = await import(pathToFileURL(srcFile).href);
  H = implementation.HUB_TREE_EXTENSION;
  const planned = Object.keys(layouts).flatMap((layout) => {
    const list = layoutModes[layout] ?? (layout === "C+" ? ["d"] : Object.keys(modes));
    return list.map((mode) => `${layout}/${mode}`);
  });
  for (const key of planned) {
    if (only && !only.has(key)) continue;
    const [layout, mode] = key.split("/");
    const first = check(implementation, layout, mode, false);
    assert.equal(check(implementation, layout, mode, true), first);
    console.log(`${key} ${first}`);
  }
  assert.equal(ok + rejected, (only ? planned.filter((key) => only.has(key)).length : planned.length) * 2);
  console.log(`PI-ARGS-CLI: OK starts=${ok + rejected} rc0=${ok} expected-rc1=${rejected}`);
} finally {
  remove(tmp);
}
