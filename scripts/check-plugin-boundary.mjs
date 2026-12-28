#!/usr/bin/env node
/**
 * 插件边界门（repo-slim-r1 G2）：hub↔插件接缝只能从 `src/plugin-boundary/` 进出。
 *
 * 判据（`--selftest` 阴控四类坏样本必须 rc=1）：
 *   1) 核心静态门：`src/**`（除 `src/plugin-boundary/**`）不得加载插件契约包
 *      （`pi-mailbox`/`pi-session-integrity`/`pi-auto-unattended`/`pi-session-registry`/`pi-session-inject`
 *      的 import/require/createRequire），不得出现插件 wire 字面量（注释也扫）。
 *   2) 边界厚度门：`src/plugin-boundary/*.mjs` 只依赖 node 内置、边界内模块与纯工具
 *      （`../config-dir.mjs`）；不得 import 业务核心（`../server.mjs`/`../registry.mjs` 等）；
 *      行数预算：普通文件 ≤500，`index.mjs`/`http.mjs` ≤700。
 *   3) 旧入口薄壳清零（T6 收紧）：`bridge-server.mjs` / `attach-relay-server.mjs` / `plugin-ops.mjs`
 *      已删除，不得再出现在 `src/`（出现即 FAIL；直接从 `src/plugin-boundary/` 取）。
 *   4) `--selftest`：临时副本注入四类坏样本（核心直连插件包 / wire 字面量泄漏 / 子代理私有字面量泄漏 /
 *      边界 import 核心）必须 rc=1，恢复后 rc=0。
 *
 * 退出码：0=PASS / 1=FAIL。用法：`node scripts/check-plugin-boundary.mjs [--selftest]`。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SELF);
const REPO = path.resolve(SCRIPT_DIR, "..");
const REAL_SRC = path.join(REPO, "src");
const SRC_DIR = process.env.PI_HUB_PLUGIN_BOUNDARY_SRC ? path.resolve(process.env.PI_HUB_PLUGIN_BOUNDARY_SRC) : REAL_SRC;
const SELFTEST = process.argv.includes("--selftest");

const PLUGIN_PACKAGES = ["pi-mailbox", "pi-session-integrity", "pi-auto-unattended", "pi-auto-boot", "pi-session-registry", "pi-session-inject"];
const PKG_SPEC_RE = new RegExp(
  `(?:from\\s+|import\\s*\\(\\s*|require\\s*\\(\\s*|createRequire\\s*\\([^)]*\\)\\s*\\(\\s*)["'](${PLUGIN_PACKAGES.join("|")})(?:\\/[^"']*)?["']`,
);
const WIRE_LITERALS = [
  "@agegr/pi-web/session-liveness",
  "pi-hub:session-liveness",
  "PI_ARCHIMEDES_BRIDGE",
  "PI_ARCHIMEDES_BRIDGE_SOCKET",
  "PI_ARCHIMEDES_BRIDGE_SESSION",
  "PI_ARCHIMEDES_BRIDGE_SERVER_PID",
  "PI_SUBAGENT_SOCKET",
  "PI_HUB_RELAY_SOCKET",
  "PI_HUB_SUDO_BRIDGE",
  "relay.sock",
  "pi-hub-live-relay",
  "pi-hub-bridge",
  "pi-hub-relay",
  // 子代理私有落盘格式与私有命令/哨兵（2026-12-28 批次 B；真源在 plugin-boundary/）
  "pi-subagents",
  "subagents-steer",
  "async-subagent-runs",
  ".active-runs",
  "lifecycleArtifactVersion",
  "pi-tmp/pi-subagents-uid",
  "pi-undo-pin",
];
/** 带理由的 wire 字面量白名单（`相对 src 的路径:字面量` → 理由）；当前为空。 */
const WIRE_WHITELIST = new Map();
const ALLOWED_BOUNDARY_RELATIVE = new Map([["../config-dir.mjs", "纯配置目录解析工具（无业务规则）"]]);
const BOUNDARY_BUDGET_DEFAULT = 500;
const BOUNDARY_BUDGET_SPECIAL = new Map([
  ["index.mjs", 700],
  ["http.mjs", 700],
]);
const LEGACY_SHELLS = ["bridge-server.mjs", "attach-relay-server.mjs", "plugin-ops.mjs"];

function walkMjs(root) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith(".")) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name.endsWith(".mjs")) out.push(full);
    }
  };
  walk(root);
  return out.sort();
}

function stripBlockComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
}

function checkBoundaryImports(rel, text, fails) {
  const specRe = /\b(?:import|export)\s+(?:[^"';]*?\s+from\s+)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  let m;
  while ((m = specRe.exec(text))) {
    const spec = m[1] ?? m[2];
    if (!spec) continue;
    if (spec.startsWith("./")) continue;
    if (spec.startsWith("node:")) continue;
    if (ALLOWED_BOUNDARY_RELATIVE.has(spec)) continue;
    if (PLUGIN_PACKAGES.some((p) => spec === p || spec.startsWith(`${p}/`))) {
      if (rel === "contracts.mjs") continue;
      fails.push(`src/plugin-boundary/${rel}: 边界内只有 contracts.mjs 可加载插件契约包（${spec}）`);
      continue;
    }
    fails.push(`src/plugin-boundary/${rel}: 禁止依赖业务核心/未知模块（${spec}）`);
  }
  if (rel !== "contracts.mjs" && /\bcreateRequire\b/.test(text)) {
    fails.push(`src/plugin-boundary/${rel}: createRequire 只允许在 contracts.mjs`);
  }
}

/** 扫 `src/plugin-boundary/**`（边界厚度/预算/旧壳）。 */
function checkBoundary(srcDir, fails) {
  const boundaryDir = path.join(srcDir, "plugin-boundary");
  if (!fs.existsSync(boundaryDir) || !fs.statSync(boundaryDir).isDirectory()) {
    fails.push("缺少 src/plugin-boundary/ 目录");
    return;
  }
  for (const file of walkMjs(boundaryDir)) {
    const rel = path.relative(boundaryDir, file).split(path.sep).join("/");
    const text = fs.readFileSync(file, "utf8");
    const lines = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
    const budget = BOUNDARY_BUDGET_SPECIAL.get(rel) ?? BOUNDARY_BUDGET_DEFAULT;
    if (lines > budget) {
      fails.push(`src/plugin-boundary/${rel}: ${lines} 行超过边界单文件预算 ${budget}`);
    }
    // 只对顶层边界模块执行 import 规则（子目录模块同规则）
    checkBoundaryImports(rel, stripBlockComments(text), fails);
  }
  for (const shell of LEGACY_SHELLS) {
    const file = path.join(srcDir, shell);
    if (!fs.existsSync(file)) continue;
    fails.push(`src/${shell}: 旧入口薄壳已删除（T6），不得恢复；请直接从 src/plugin-boundary/ 导出`);
  }
}

/** 扫核心（除 plugin-boundary/**）：禁插件包加载与 wire 字面量（注释也扫）。 */
function checkCore(srcDir, fails) {
  for (const file of walkMjs(srcDir)) {
    const relFromSrc = path.relative(srcDir, file).split(path.sep).join("/");
    if (relFromSrc.startsWith("plugin-boundary/")) continue;
    const text = fs.readFileSync(file, "utf8");
    const lines = text.split("\n");
    for (const [i, line] of lines.entries()) {
      const lineNo = i + 1;
      const pkg = PKG_SPEC_RE.exec(line);
      if (pkg) {
        fails.push(`src/${relFromSrc}:${lineNo}: 核心直接加载插件契约包（${pkg[1]}）；必须走 src/plugin-boundary/`);
      }
      if (/\bcreateRequire\b/.test(line)) {
        fails.push(`src/${relFromSrc}:${lineNo}: 核心不得使用 createRequire 解析插件契约；必须走 src/plugin-boundary/contracts.mjs`);
      }
      for (const literal of WIRE_LITERALS) {
        if (!line.includes(literal)) continue;
        const key = `${relFromSrc}:${literal}`;
        if (WIRE_WHITELIST.has(key)) continue;
        fails.push(`src/${relFromSrc}:${lineNo}: 核心出现插件 wire 字面量 ${literal}（注释也扫）`);
      }
    }
  }
}

function runCheck(srcDir = SRC_DIR) {
  const fails = [];
  checkCore(srcDir, fails);
  checkBoundary(srcDir, fails);
  return fails;
}

if (SELFTEST) {
  const base = fs.mkdtempSync(path.join(REPO, ".tmp-plugin-boundary-selftest-"));
  const copy = path.join(base, "src");
  fs.cpSync(REAL_SRC, copy, { recursive: true });
  const runCopy = () => {
    const res = spawnSync(process.execPath, [SELF], {
      env: { ...process.env, PI_HUB_PLUGIN_BOUNDARY_SRC: copy },
      encoding: "utf8",
      timeout: 60_000,
    });
    return { rc: res.status, out: `${res.stdout ?? ""}${res.stderr ?? ""}` };
  };
  const cleanRes = runCopy();
  let bad = 0;
  if (cleanRes.rc !== 0) {
    bad++;
    console.log(`FAIL selftest:baseline（真实源码副本必须 rc=0，实得 ${cleanRes.rc}）`);
    console.log(cleanRes.out.split("\n").slice(-10).join("\n"));
  } else {
    console.log("PASS selftest:baseline（真实源码副本 rc=0）");
  }
  const BAD_SAMPLES = [
    {
      name: "core-direct-plugin-package",
      file: path.join(copy, "__bad-direct.mjs"),
      content: 'import { mailboxRoot } from "pi-mailbox/contract";\nexport const bad = mailboxRoot;\n',
      expect: "__bad-direct.mjs",
    },
    {
      name: "core-wire-literal-leak",
      file: path.join(copy, "__bad-wire.mjs"),
      content: "export const bad = process.env.PI_ARCHIMEDES_BRIDGE;\n",
      expect: "__bad-wire.mjs",
    },
    {
      name: "core-subagent-wire-literal-leak",
      file: path.join(copy, "__bad-subagent-wire.mjs"),
      content: 'export const bad = "async-subagent-runs";\nexport const pin = "pi-undo-pin";\n',
      expect: "__bad-subagent-wire.mjs",
    },
    {
      name: "boundary-imports-core",
      file: path.join(copy, "plugin-boundary", "__bad-core.mjs"),
      content: 'import { Registry } from "../registry.mjs";\nexport const bad = Registry;\n',
      expect: "__bad-core.mjs",
    },
  ];
  try {
    for (const sample of BAD_SAMPLES) {
      fs.writeFileSync(sample.file, sample.content);
      const res = runCopy();
      const red = res.rc === 1 && res.out.includes(sample.expect);
      if (!red) {
        bad++;
        console.log(`FAIL selftest:${sample.name}（坏样本必须 rc=1 并命中 ${sample.expect}；rc=${res.rc}）`);
        console.log(res.out.split("\n").slice(-10).join("\n"));
      } else {
        console.log(`PASS selftest:${sample.name}（rc=1，命中 ${sample.expect}）`);
      }
      fs.rmSync(sample.file, { force: true });
    }
    const restored = runCopy();
    if (restored.rc !== 0) {
      bad++;
      console.log(`FAIL selftest:restored（移除坏样本后必须 rc=0，实得 ${restored.rc}）`);
      console.log(restored.out.split("\n").slice(-10).join("\n"));
    } else {
      console.log("PASS selftest:restored（恢复后 rc=0）");
    }
  } finally {
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch {}
  }
  process.exit(bad ? 1 : 0);
}

const fails = runCheck(SRC_DIR);
if (fails.length) {
  for (const fail of fails) console.log(`[plugin-boundary] FAIL ${fail}`);
  console.log(`[plugin-boundary] FAIL（${fails.length} 条）`);
  process.exit(1);
}
console.log("[plugin-boundary] PASS（核心零直连 / 边界厚度 / 旧入口薄壳清零）");
process.exit(0);
