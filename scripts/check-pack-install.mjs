#!/usr/bin/env node
/**
 * 发布形态门（suite-decouple-ui-i18n-r1 G1 / DEC1；repo-slim-r1 G1 改为 server 自带 web）：
 * `npm pack` 出来的 pi-hub-server 包，在**没有兄弟仓**的临时目录按 npm 安装布局解开后，必须能独立活。
 * web 已并入 server：默认包自带 `packages/web/dist`，静态面默认即可用；旧 `web/`、`protocol/`
 * 兜底目录不进发布包。
 *
 *   R1 `npm pack` 出 tarball，且包形状正确：含 package/package.json、package/src/server.mjs、
 *      package/packages/web/dist/{index.html,app.js,.build.json}；不含 package/web/、package/protocol/。
 *      解到 `<tmp>/install/node_modules/pi-hub-server`（npm 安装布局），第三方依赖按 npm 布局
 *      链接自本仓 node_modules（**不出网**）。
 *   R2 默认形态（自带 packages/web/dist，无 PI_HUB_WEB_ROOT）：`/v1/health` 200 ok=true；
 *      `/`、`/index.html`、`/app.js` 200（index 是 text/html、app.js 是 javascript）。
 *   R3 显式 `PI_HUB_WEB_ROOT=<另一目录的 dist>`：覆盖默认自带 dist，`/`、`/index.html`、`/app.js` 200。
 *   R4 `PI_HUB_WEB=off` 纯 API 形态：`/v1/health` 200 ok=true；`/`、`/index.html`、`/app.js` 404/503。
 *   R5 Hub 不带开发依赖，契约只装在临时 Pi 个人 npm 树：attach 投递、doctor 与缺包降级。
 *
 * 隔离：探针每次在临时 config/upload/session 目录 + 端口 0 + 127.0.0.1 起实例，结束必 close；
 *      探针自带 AbortSignal 超时，父进程 execFileSync 再套 120 s 兜底。
 * 退出码：0=全 PASS / 1=FAIL / 77=只有 SKIP（缺 npm/tar、缺本仓依赖未 `npm i`、缺 web 源无从
 *      造 R3 的 dist —— 环境前提缺失，SKIP 不算绿）。
 * `--selftest`：阴性控制 —— ① tarball 改坏/去掉 packages/web/dist 或塞进 package/web/ ⇒ R1 翻红；
 *      ② 把解包后的 `/v1/health` 路由改坏 ⇒ R2 翻红；③ PI_HUB_WEB_ROOT 指空目录 ⇒ R3 翻红（证覆盖生效）；
 *      ④ 删掉解包后的自带 packages/web/dist ⇒ R2 默认形态翻红（证不自带 web 就不绿）。基线全绿，恢复后回绿。
 *
 * 用法：node scripts/check-pack-install.mjs [--selftest]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { WEB_ROOT } from "./repo-paths.mjs";

const SELF = fileURLToPath(import.meta.url);
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const HUB = path.resolve(path.dirname(SELF), "..");
/** web 源目录（repo-slim-r1 G1：仓内 packages/web；只用于 R3 的 `dist`，没有就 SKIP）。 */
const WEB_REPO = WEB_ROOT;

const NPM = process.platform === "win32" ? "npm.cmd" : "npm";
/** R2 接受的「没有静态面」状态码：404 是哑托管的裁决；503 只留给显式宣告不可用。 */
const ABSENT_STATUS = new Set([404, 503]);
/** 探针：在解包后的包目录里起实例、按序发请求、把结果写到 JSON 文件（不靠 stdout，服务端有访问日志）。 */
const PROBE_SOURCE = `import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const pkgDir = process.argv[2];
const outFile = process.argv[3];
const mod = await import(pathToFileURL(path.join(pkgDir, "src/server.mjs")).href);
const server = mod.createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
const addr = await server.listen({ port: 0, host: "127.0.0.1" });
const base = \`http://127.0.0.1:\${addr.port}\`;
const get = async (pathname, auth = false) => {
  const res = await fetch(base + pathname, {
    headers: auth ? { authorization: \`Bearer \${server.token}\` } : {},
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let healthy = null;
  if (pathname === "/v1/health") {
    try {
      healthy = JSON.parse(text).ok === true;
    } catch {
      healthy = false;
    }
  }
  return { pathname, status: res.status, contentType: res.headers.get("content-type") ?? "", bodyLength: text.length, healthy };
};
const result = { port: addr.port };
try {
  result.healthBefore = await get("/v1/health", true);
  result.statics = [];
  for (const p of ["/", "/index.html", "/app.js"]) result.statics.push(await get(p));
  result.healthAfter = await get("/v1/health", true);
} catch (err) {
  result.error = String(err?.stack ?? err);
} finally {
  await server.close().catch(() => {});
}
fs.writeFileSync(outFile, JSON.stringify(result, null, 2));
process.exit(0);
`;

// ---------- 判定（纯函数：main 与 --selftest 共用同一份） ----------
/** 通用健康判定：health 前后各一次 200 ok=true。 */
function healthProblems(probe, label) {
  if (!probe) return [`${label}：探针没有产出结果（实例起不来/超时）`];
  if (probe.error) return [`${label}：探针异常：${String(probe.error).split("\n")[0]}`];
  const problems = [];
  for (const [when, health] of [["首问", probe.healthBefore], ["再问", probe.healthAfter]]) {
    if (!health) problems.push(`${label}：${when} /v1/health 没有读数`);
    else if (health.status !== 200 || health.healthy !== true) {
      problems.push(`${label}：${when} /v1/health → ${health.status}（应 200 ok=true）`);
    }
  }
  if ((probe.statics ?? []).length !== 3) problems.push(`${label}：静态面探针条数不是 3`);
  return problems;
}

/** R2：默认形态 —— 自带 packages/web/dist：health 200 ok，静态面 3 条 200 且类型正确。 */
export function bundledWebProblems(probe) {
  const label = "默认自带 web";
  const problems = healthProblems(probe, label);
  const byPath = new Map((probe?.statics ?? []).map((s) => [s.pathname, s]));
  for (const p of ["/", "/index.html", "/app.js"]) {
    const s = byPath.get(p);
    if (!s) problems.push(`${label}：没有 ${p} 的读数`);
    else if (s.status !== 200) problems.push(`${label}：${p} → ${s.status}（应 200）`);
  }
  const index = byPath.get("/index.html");
  if (index && index.status === 200 && !/text\/html/.test(index.contentType)) {
    problems.push(`${label}：/index.html content-type = ${JSON.stringify(index.contentType)}（应 text/html）`);
  }
  const app = byPath.get("/app.js");
  if (app && app.status === 200 && !/javascript/.test(app.contentType)) {
    problems.push(`${label}：/app.js content-type = ${JSON.stringify(app.contentType)}（应 javascript）`);
  }
  return problems;
}

/** R3：显式 PI_HUB_WEB_ROOT 指向另一目录的 dist —— 3 条静态面 200，index 是 text/html。 */
export function withWebProblems(probe) {
  const label = "显式 web 根";
  const problems = healthProblems(probe, label);
  const byPath = new Map((probe?.statics ?? []).map((s) => [s.pathname, s]));
  for (const p of ["/", "/index.html", "/app.js"]) {
    const s = byPath.get(p);
    if (!s) problems.push(`${label}：没有 ${p} 的读数`);
    else if (s.status !== 200) problems.push(`${label}：${p} → ${s.status}（应 200）`);
  }
  const index = byPath.get("/index.html");
  if (index && index.status === 200 && !/text\/html/.test(index.contentType)) {
    problems.push(`${label}：/index.html content-type = ${JSON.stringify(index.contentType)}（应 text/html）`);
  }
  const app = byPath.get("/app.js");
  if (app && app.status === 200 && !/javascript/.test(app.contentType)) {
    problems.push(`${label}：/app.js content-type = ${JSON.stringify(app.contentType)}（应 javascript）`);
  }
  return problems;
}

/** R4：PI_HUB_WEB=off 纯 API 形态 —— health 200 ok，静态面 3 条明确 404/503。 */
export function offWebProblems(probe) {
  const label = "纯 API（PI_HUB_WEB=off）";
  const problems = healthProblems(probe, label);
  for (const s of probe?.statics ?? []) {
    if (!ABSENT_STATUS.has(s.status)) {
      problems.push(`${label}：${s.pathname} → ${s.status}（应 404 或 503，不能 200/500）`);
    }
  }
  return problems;
}

/** R1：发布包形状 —— 必需文件在场（含 packages/web/dist），旧 monorepo 兜底目录不在包里。 */
export function tarballProblems(entries) {
  const problems = [];
  for (const need of [
    "package/package.json",
    "package/src/server.mjs",
    "package/bin/pi-hub.mjs",
    "package/packages/web/dist/index.html",
    "package/packages/web/dist/app.js",
    "package/packages/web/dist/.build.json",
    "package/packages/live-relay/package.json",
    "package/packages/live-relay/extensions/pi-hub-live-relay.ts",
    "package/packages/remote-approval/package.json",
    "package/packages/remote-approval/index.ts",
    "package/packages/remote-approval/README.md",
    "package/scripts/hotupdate/lib.sh",
    "package/scripts/hotupdate/switch.sh",
    "package/scripts/hotupdate/watchdog.sh",
  ]) {
    if (!entries.includes(need)) problems.push(`tarball 缺 ${need}`);
  }
  for (const legacy of ["package/web/", "package/protocol/"]) {
    if (entries.some((e) => e.startsWith(legacy))) {
      problems.push(`tarball 出现旧 monorepo 兜底目录 ${legacy}（兜底应是显式兼容，不是发布必需）`);
    }
  }
  return problems;
}

// ---------- 准备（pack → 解包 → npm 布局链接依赖） ----------
function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-pack-install-"));
  const installDir = path.join(tmp, "install");
  const nm = path.join(installDir, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  const packDir = path.join(tmp, "pack");
  fs.mkdirSync(packDir);
  const env = { ...process.env, npm_config_update_notifier: "false", npm_config_audit: "false", npm_config_fund: "false" };

  execFileSync(NPM, ["pack", "--pack-destination", packDir], {
    cwd: HUB,
    stdio: "pipe",
    encoding: "utf8",
    env,
    timeout: 180000,
  });
  const tgzName = fs.readdirSync(packDir).find((f) => f.endsWith(".tgz"));
  if (!tgzName) throw new Error(`npm pack 没有产出 .tgz（${packDir}）`);
  const tgz = path.join(packDir, tgzName);

  const extractRoot = path.join(tmp, "extract");
  fs.mkdirSync(extractRoot);
  execFileSync("tar", ["-xzf", tgz, "-C", extractRoot], { stdio: "pipe", timeout: 180000 });
  const pkgDir = path.join(nm, "pi-hub-server");
  fs.renameSync(path.join(extractRoot, "package"), pkgDir);

  const entries = execFileSync("tar", ["-tzf", tgz], { encoding: "utf8", timeout: 180000 }).split(/\r?\n/).filter(Boolean);

  // 第三方依赖按 npm 布局链接自本仓 node_modules（不出网）；server 已不再依赖 npm pi-hub-web（web 仓内自带）。
  const deps = Object.keys(JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")).dependencies ?? {});
  const missing = [];
  for (const dep of deps) {
    const src = path.join(HUB, "node_modules", dep);
    if (!fs.existsSync(src)) {
      missing.push(dep);
      continue;
    }
    const dest = path.join(nm, dep);
    try {
      fs.symlinkSync(src, dest, process.platform === "win32" ? "junction" : "dir");
    } catch {
      fs.cpSync(src, dest, { recursive: true });
    }
  }

  const probeFile = path.join(installDir, "__pack_probe.mjs");
  fs.writeFileSync(probeFile, PROBE_SOURCE);
  return { tmp, installDir, pkgDir, entries, probeFile, missing, tgz };
}

/** 探针环境：只保留显式传入的 PI_HUB_* 覆盖，其余 PI_HUB_* 剥掉（不吃本机真实 config/token）。 */
function probeEnv(runDir, extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PI_HUB_")));
  const config = path.join(runDir, "config");
  const uploads = path.join(runDir, "uploads");
  const sessions = path.join(runDir, "sessions");
  for (const dir of [config, uploads, sessions]) fs.mkdirSync(dir, { recursive: true });
  env.PI_HUB_CONFIG_DIR = config;
  env.PI_HUB_AGENT_DIR = path.join(runDir, "agent");
  env.PI_MAILBOX_DIR = path.join(runDir, "mailbox");
  env.PI_HUB_UPLOAD_DIR = uploads;
  env.PI_CODING_AGENT_SESSION_DIR = sessions;
  return { ...env, ...extra };
}

/** 跑一次探针；任何失败（实例起不来/超时）都折算成 null，由判定函数报问题。 */
function runProbe(setup, runDir, extraEnv = {}) {
  const outFile = path.join(runDir, `probe-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  try {
    execFileSync(process.execPath, [setup.probeFile, setup.pkgDir, outFile], {
      cwd: setup.installDir,
      stdio: "pipe",
      encoding: "utf8",
      env: probeEnv(runDir, extraEnv),
      timeout: 120000,
    });
  } catch (err) {
    return { error: `探针进程退出异常：${String(err?.message ?? err).split("\n")[0]}`, stdout: err?.stdout ?? "", stderr: err?.stderr ?? "" };
  }
  try {
    return JSON.parse(fs.readFileSync(outFile, "utf8"));
  } catch (err) {
    return { error: `探针结果不可读：${err.message}` };
  }
}

/**
 * R3 的 web dist：必须落在**另一目录**（证 PI_HUB_WEB_ROOT 显式覆盖生效，不是又命中了包内自带 dist）。
 * 优先把仓内 `packages/web/dist` 拷到临时目录；没有就调用 web 构建器构建到临时目录（不写仓）。
 */
function resolveWebDist(tmp) {
  if (!fs.existsSync(path.join(WEB_REPO, "app.js"))) return { dist: null, why: `缺 web 源目录（${WEB_REPO}）` };
  const dist = path.join(WEB_REPO, "dist");
  if (fs.existsSync(path.join(dist, "index.html"))) {
    const copy = path.join(tmp, "web-override-dist");
    fs.cpSync(dist, copy, { recursive: true });
    return { dist: copy, why: null };
  }
  const build = path.join(WEB_REPO, "scripts", "build.mjs");
  if (!fs.existsSync(build)) return { dist: null, why: `web 无 dist 且无 scripts/build.mjs（${WEB_REPO}）` };
  const out = path.join(tmp, "web-dist");
  try {
    execFileSync(process.execPath, [build, "--out", out], { stdio: "pipe", encoding: "utf8", timeout: 180000 });
  } catch (err) {
    return { dist: null, why: `web dist 构建失败：${String(err?.message ?? err).split("\n")[0]}` };
  }
  return fs.existsSync(path.join(out, "index.html")) ? { dist: out, why: null } : { dist: null, why: "web dist 构建后仍缺 index.html" };
}

function report(rows) {
  for (const r of rows) {
    console.log(`[pack-install] ${r.status} ${r.id} ${r.name}`);
    for (const detail of r.details) console.log(`[pack-install]   ${detail}`);
  }
  const fails = rows.filter((r) => r.status === "FAIL").length;
  const skips = rows.filter((r) => r.status === "SKIP").length;
  console.log(
    `[pack-install] ${fails ? "FAIL" : skips ? "SKIP" : "PASS"}（FAIL=${fails} SKIP=${skips} PASS=${rows.length - fails - skips}）`,
  );
  return fails ? 1 : skips ? 77 : 0;
}

function isMissingTool(err) {
  return err?.code === "ENOENT" || /ENOENT/.test(String(err?.message ?? ""));
}

async function main() {
  let setupResult;
  try {
    setupResult = setup();
  } catch (err) {
    if (isMissingTool(err)) {
      process.exit(
        report([{ id: "R1", name: "npm pack + 解包成 npm 安装布局", status: "SKIP", details: [`缺 npm/tar：${String(err.message).split("\n")[0]}`] }]),
      );
    }
    process.exit(
      report([{ id: "R1", name: "npm pack + 解包成 npm 安装布局", status: "FAIL", details: [String(err?.stack ?? err)] }]),
    );
  }
  const { tmp, entries, missing } = setupResult;
  let rc = 0;
  try {
    const rows = [];
    const r1Details = [`tarball 条目 ${entries.length} 条；解到 ${path.relative(tmp, setupResult.pkgDir)}（自带 packages/web/dist）`];
    const r1Problems = tarballProblems(entries);
    if (missing.length) r1Details.push(`依赖未链接（本仓 node_modules 缺）：${missing.join(", ")}`);
    if (missing.length && r1Problems.length === 0) {
      rows.push({ id: "R1", name: "npm pack + 解包成 npm 安装布局", status: "SKIP", details: [...r1Details, `先 npm i（缺 ${missing.join(", ")}）`] });
    } else {
      rows.push({
        id: "R1",
        name: "npm pack + 解包成 npm 安装布局",
        status: r1Problems.length ? "FAIL" : "PASS",
        details: r1Problems.length ? r1Problems : [...r1Details, "含 src/server.mjs 与 packages/web/dist；不含 package/web/ 与 package/protocol/"],
      });

      // R2：默认发布形态（包自带 web dist）
      const bundledProbe = runProbe(setupResult, path.join(tmp, "run-bundled"));
      const r2Problems = bundledWebProblems(bundledProbe);
      rows.push({
        id: "R2",
        name: "默认形态：自带 packages/web/dist，/v1/health 200 + 静态面 200",
        status: r2Problems.length ? "FAIL" : "PASS",
        details: r2Problems.length
          ? r2Problems
          : [
              `health 200 ok（端口 ${bundledProbe.port}）；静态面 ${bundledProbe.statics.map((s) => `${s.pathname}=${s.status}`).join(" ")}；index=${bundledProbe.statics[1]?.contentType}`,
            ],
      });

      // R3：显式 PI_HUB_WEB_ROOT = 另一目录的 dist（覆盖自带 dist）
      const { dist, why } = resolveWebDist(tmp);
      if (!dist) {
        rows.push({ id: "R3", name: "显式 PI_HUB_WEB_ROOT 指向另一目录 dist：静态面 200", status: "SKIP", details: [why] });
      } else {
        const withWebProbe = runProbe(setupResult, path.join(tmp, "run-webroot"), { PI_HUB_WEB_ROOT: dist });
        const r3Problems = withWebProblems(withWebProbe);
        rows.push({
          id: "R3",
          name: "显式 PI_HUB_WEB_ROOT 指向另一目录 dist：静态面 200",
          status: r3Problems.length ? "FAIL" : "PASS",
          details: r3Problems.length
            ? r3Problems
            : [
                `PI_HUB_WEB_ROOT=${dist}`,
                `静态面 ${withWebProbe.statics.map((s) => `${s.pathname}=${s.status}`).join(" ")}；index=${withWebProbe.statics[1]?.contentType}`,
              ],
        });
      }

      // R4：PI_HUB_WEB=off 纯 API
      const offProbe = runProbe(setupResult, path.join(tmp, "run-off"), { PI_HUB_WEB: "off" });
      const r4Problems = offWebProblems(offProbe);
      rows.push({
        id: "R4",
        name: "PI_HUB_WEB=off 纯 API：/v1/health 200 + 静态面 404/503",
        status: r4Problems.length ? "FAIL" : "PASS",
        details: r4Problems.length
          ? r4Problems
          : [`health 200 ok；静态面 ${offProbe.statics.map((s) => `${s.pathname}=${s.status}`).join(" ")}`],
      });

      const runDir = path.join(tmp, "run-contracts");
      const env = probeEnv(runDir, { HOME: runDir, USERPROFILE: runDir });
      delete env.PI_HUB_AGENT_DIR;
      delete env.PI_CODING_AGENT_DIR;
      const row = { id: "R5", name: "全局安装：从 Pi 个人 npm 树加载契约并向隔离信箱投递", status: "PASS", details: [] };
      try {
        execFileSync(process.execPath, ["--no-global-search-paths", path.join(HUB, "test/pack-plugin-contracts.mjs"), setupResult.pkgDir], {
          cwd: runDir, env, stdio: "pipe", timeout: 90_000,
        });
      } catch (err) {
        row.status = "FAIL";
        row.details.push(String(err.stderr || err.message));
      }
      rows.push(row);

      if (flag("--selftest")) rc = selftest({ setupResult, tmp, dist, rows }) ? 0 : 1;
    }
    rc = report(rows) || rc;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  process.exit(rc);
}

// ---------- --selftest：阴性控制（坏样本必须翻红） ----------
function selftest({ setupResult, tmp, dist, rows }) {
  let bad = 0;
  const ok = (name, cond) => {
    console.log(`${cond ? "SELFTEST OK" : "SELFTEST FAIL"} ${name}`);
    if (!cond) bad++;
  };
  // 基线：已跑完的各项必须全绿（R3 缺 web 源时 SKIP，但绝不能是 FAIL）
  ok(
    "基线：R1/R2/R4/R5 PASS（R3 PASS 或 SKIP）",
    rows.every((r) => r.status === "PASS" || (r.id === "R3" && r.status === "SKIP")),
  );

  // 坏样本 ①：tarball 塞进旧 monorepo 兜底目录 package/web/ 或缺 packages/web/dist ⇒ R1 判定必须翻红
  ok(
    "R1 坏样本：tarball 含 package/web/ → 判定翻红",
    tarballProblems([...setupResult.entries, "package/web/app.js"]).some((p) => p.includes("package/web/")),
  );
  ok(
    "R1 坏样本：tarball 去掉 packages/web/dist → 判定翻红",
    tarballProblems(setupResult.entries.filter((e) => !e.startsWith("package/packages/web/dist/")))
      .some((p) => p.includes("package/packages/web/dist/")),
  );
  ok(
    "R1 坏样本：tarball 缺 scripts/hotupdate/* → 判定翻红（HU-2 安装缺件）",
    tarballProblems(setupResult.entries.filter((e) => !e.startsWith("package/scripts/hotupdate/")))
      .some((p) => p.includes("package/scripts/hotupdate/")),
  );

  // 坏样本 ②：把解包后的 /v1/health 路由改坏 ⇒ R2 判定必须翻红（且恢复后回绿）
  const serverFile = path.join(setupResult.pkgDir, "src/server.mjs");
  const original = fs.readFileSync(serverFile, "utf8");
  const broken = original.replace('method === "GET" && url.pathname === "/v1/health"', 'method === "GET" && url.pathname === "/v1/helth"');
  ok("R2 坏样本锚点命中（src/server.mjs 的 /v1/health 路由）", broken !== original);
  if (broken !== original) {
    try {
      fs.writeFileSync(serverFile, broken);
      const brokenProbe = runProbe(setupResult, path.join(tmp, "run-bad-health"));
      ok("R2 坏样本：/v1/health 路由改坏 → 判定翻红", bundledWebProblems(brokenProbe).length > 0);
    } finally {
      fs.writeFileSync(serverFile, original);
    }
    const recovered = runProbe(setupResult, path.join(tmp, "run-recovered"));
    ok("R2 恢复后回绿", bundledWebProblems(recovered).length === 0);
  }

  // 坏样本 ③：PI_HUB_WEB_ROOT 指到空目录 ⇒ R3 判定必须翻红（覆盖自带 dist 仍然生效）
  const emptyRoot = path.join(tmp, "empty-web-root");
  fs.mkdirSync(emptyRoot, { recursive: true });
  const emptyProbe = runProbe(setupResult, path.join(tmp, "run-empty-root"), { PI_HUB_WEB_ROOT: emptyRoot });
  ok("R3 坏样本：PI_HUB_WEB_ROOT 指空目录 → 判定翻红", withWebProblems(emptyProbe).length > 0);
  if (dist) {
    const goodProbe = runProbe(setupResult, path.join(tmp, "run-good-root"), { PI_HUB_WEB_ROOT: dist });
    ok("R3 阳性：PI_HUB_WEB_ROOT 指真 dist → 判定回绿", withWebProblems(goodProbe).length === 0);
  }

  // 坏样本 ④：删掉解包后的自带 packages/web/dist ⇒ 默认形态 R2 必须翻红（包不自带 web 就不绿）
  const distDir = path.join(setupResult.pkgDir, "packages", "web", "dist");
  const distStash = path.join(tmp, "bundled-dist-stash");
  if (fs.existsSync(distDir)) {
    fs.renameSync(distDir, distStash);
    try {
      const noDistProbe = runProbe(setupResult, path.join(tmp, "run-no-bundled-dist"));
      ok("R2 坏样本：删掉自带 packages/web/dist → 默认形态判定翻红", bundledWebProblems(noDistProbe).length > 0);
    } finally {
      fs.renameSync(distStash, distDir);
    }
    const restoredProbe = runProbe(setupResult, path.join(tmp, "run-restored-dist"));
    ok("R2 自带 dist 恢复后回绿", bundledWebProblems(restoredProbe).length === 0);
  } else {
    ok("R2 坏样本锚点：解包目录含 packages/web/dist", false);
  }

  console.log(`SELFTEST ${bad === 0 ? "OK" : "FAIL"}`);
  return bad === 0;
}

await main();
