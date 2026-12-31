#!/usr/bin/env node
/**
 * 插件边界门（repo-slim-r1 G2）：hub↔插件接缝只能从 `src/plugin-boundary/` 进出。
 *
 * 判据：
 *   1) 核心静态门：`src/**`（除 `src/plugin-boundary/**`）不得加载插件契约包
 *      （`pi-mailbox`/`pi-session-integrity`/`pi-auto-unattended`/`pi-session-registry`/`pi-session-inject`
 *      的 import/require/createRequire），不得出现插件 wire 字面量（注释也扫）。
 *   2) 边界厚度门：`src/plugin-boundary/*.mjs` 只依赖 node 内置、边界内模块与纯工具
 *      （`../config-dir.mjs`）；不得 import 业务核心（`../server.mjs`/`../registry.mjs` 等）；
 *      行数预算：普通文件 ≤500，`index.mjs`/`http.mjs` ≤700。
 *   3) 旧入口薄壳清零（T6 收紧）：`bridge-server.mjs` / `attach-relay-server.mjs` / `plugin-ops.mjs`
 *      已删除，不得再出现在 `src/`（出现即 FAIL；直接从 `src/plugin-boundary/` 取）。
 *   4) 子代理在线回执、路径基准、面板解码和引导拼参只能走边界；检查真实调用点与回流特征。
 *   5) `--selftest`：临时副本逐项注入原四类违规和在线编解码回流，核对诊断与退出码；
 *      合法同名字段和恢复后的副本必须 rc=0。
 *
 * 退出码：0=PASS / 1=FAIL。用法：`node scripts/check-plugin-boundary.mjs [--selftest]`。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { stripJsComments } from "./check-platform-boundary.mjs";

const SELF = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SELF);
const REPO = path.resolve(SCRIPT_DIR, "..");
const REAL_SRC = path.join(REPO, "src");
const SRC_DIR = process.env.PI_HUB_PLUGIN_BOUNDARY_SRC ? path.resolve(process.env.PI_HUB_PLUGIN_BOUNDARY_SRC) : REAL_SRC;
const SELFTEST = process.argv.includes("--selftest");

const PLUGIN_PACKAGES = ["@pi-archimedes/core", "@pi-archimedes/sudo", "pi-mailbox", "pi-session-integrity", "pi-auto-unattended", "pi-auto-boot", "pi-session-registry", "pi-session-inject"];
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
  "PI_HUB_REMOTE_SUDO",
  "PI_HUB_REMOTE_SUDO_COMMANDS",
  "PI_HUB_APPROVAL_SOCKET",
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

/** S4 只看执行代码。沿用平台门的注释剥离；保留字面量键和模板插值，屏蔽示例文案，保持偏移。 */
function seamCode(text) {
  const quoted = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/g;
  return stripJsComments(text).replace(quoted, (s) => {
    if (s.startsWith("`") && s.includes("${")) return s;
    if (/^[\w/]+$/.test(s.slice(1, -1)) || /^--child(?:[\s=]|$)/.test(s.slice(1, -1).trim())) return s;
    return s.replace(/[^\n]/g, " ");
  });
}

/** 锚点含开括号；只取配平的块，不以行号、缩进或「从某注释到文件尾」划界。 */
function codeBlock(code, head) {
  const match = head.exec(code);
  if (!match) return null;
  const start = match.index + match[0].length;
  let depth = 1;
  for (let i = start; i < code.length; i++) {
    if (code[i] === "{") depth++;
    if (code[i] === "}" && --depth === 0) return { start, end: i, body: code.slice(start, i) };
  }
  return null;
}

// 只登记未接线采集还在读取的 S1 字段（S3）。不按文件或「重启段」整体放行。
const HANDOFF_READS = new Map([
  ["handoffHasSessionFile", ["cwd"]],
  ["isWorkflowDerived", ["mode", "steps", "parentWorkflowRunId"]],
  ["handoffModeOf", ["mode"]],
  ["captureHandoffEntry", ["firstStep", "steps", "label", "title", "agent", "startedAt", "lastUpdate", "lastActivityAt", "outputFile", "artifactsDir"]],
]);
// walkMjs 跳过缺席的输入；没有被检查的调用点不能报「已走边界」。
const SEAM_FILES = [
  "server.mjs", "subagent-runs.mjs", "plugin-boundary/index.mjs",
  "plugin-boundary/subagent-runs-compat.mjs", "plugin-boundary/subagent-steer-compat.mjs",
];
const ONLINE_READS = new Map([
  ["sessionRunIds", ["receiptRunIdCandidates"]],
  ["childSessionOf", ["stepSessionFileCandidates", "stepSessionFileBase"]],
  ["agentEntry", ["agentPanelFields"]],
]);

const STATUS_KEYS = new Set([
  "steps", "cwd", "label", "title", "agent", "toolCount", "turnCount", "startedAt", "lastUpdate", "lastActivityAt",
  "failureReason", "failure", "error", "firstStep", "failureReasonOf", "mode", "parentWorkflowRunId", "outputFile", "artifactsDir",
]);

/** 区分插件状态和解码后的 fields / 会话头 head / 公开响应 agent。只追本函数内的直接别名。 */
function checkStatusReads({ body, start }, allowed, report) {
  // 只在表达式起点展开 (status) / (status ?? {})；保持偏移，不把解码调用 fn(status).label 当成原始字段。
  body = body.replace(/(^|[=(:,?;!&|{]|\breturn\b)\s*\(\s*(?:status|step)\s*(?:(?:\?\?|\|\|)\s*\{\s*\})?\s*\)/gm,
    (match, prefix) => prefix + match.slice(prefix.length).replace(/[(){}?|]/g, " "));
  const raw = new Set(["status", "step"]);
  for (const m of body.matchAll(/\b(?:const|let|var)\s+([\w$]+)\s*=\s*(?:readStatus\s*\(|status\s*(?=;|\?\?|\|\||$))/gm)) raw.add(m[1]);
  const check = (at, key) => {
    if (STATUS_KEYS.has(key) && !allowed.includes(key)) {
      report(start + at, `子代理私有字段回读 ${key}，请用 agentPanelFields / stepSessionFileBase`);
    }
  };
  // 点访问、可选链和字面量下标，也检查直接从 readStatus(...) 取值。
  const access = /(?<![\w$.])([\w$]+|readStatus\s*\([^;]*?\))\s*(?:\??\.\s*(\w+)|(?:\?\.\s*)?\[\s*["'`](\w+)["'`]\s*\])/g;
  for (const m of body.matchAll(access)) {
    if (raw.has(m[1]) || /^readStatus\s*\(/.test(m[1])) check(m.index, m[2] ?? m[3]);
  }
  for (const m of body.matchAll(/\{([^{}]+)\}\s*=\s*\(?\s*([\w$]+)/g)) {
    if (!raw.has(m[2]) && m[2] !== "readStatus") continue;
    for (const key of m[1].matchAll(/(?:^|,)\s*["']?(\w+)/g)) check(m.index, key[1]);
  }
  for (const m of body.matchAll(/\b(firstStep|failureReasonOf)\s*\(\s*([\w$]+)/g)) {
    if (raw.has(m[2]) || m[2] === "readStatus") check(m.index, m[1]);
  }
}

function checkSubagentReads(code, report) {
  const fn = (name) => codeBlock(code, new RegExp(`\\bfunction\\s+${name}\\s*\\([^)]*\\)\\s*\\{`));
  for (const [name, calls] of ONLINE_READS) {
    const block = fn(name);
    for (const call of calls) {
      if (!block || !new RegExp(`\\b${call}\\s*\\(`).test(block.body)) {
        report(block?.start ?? 0, `${name} 必须调用边界 ${call}`);
      }
    }
  }
  const scan = fn("sessionRunIds");
  const decoded = scan?.body.match(/\bUUID_ANY\b|["'`](?:subagent|toolResult)["'`]/);
  if (decoded) report(scan.start + decoded.index, "子代理回执解码必须走 receiptRunIdCandidates");

  // 只在状态消费者中限制通用字段名。采集和在线共用的 collectSessionRuns 没有例外。
  const consumers = ["childSessionOf", "agentEntry", "buildSummary", "collectSessionRuns", "sessionIdFromStatus",
    "captureSubagentHandoff", "recheckSubagentHandoff", ...HANDOFF_READS.keys()];
  for (const name of consumers) {
    const block = fn(name);
    if (block) checkStatusReads(block, HANDOFF_READS.get(name) ?? [], report);
  }
}

function checkSubagentSeams(rel, text, fails) {
  if (rel !== "server.mjs" && rel !== "subagent-runs.mjs" && !/toolName|SUBAGENTS_STEER_COMMAND/.test(text)) return;
  const code = seamCode(text);
  const report = (at, reason) => fails.push(`src/${rel}:${code.slice(0, at).split("\n").length}: ${reason}`);
  // 两个独特组合在移到其他核心模块后仍拦截；不禁通用 toolResult、命令探测、报错或审计。
  const receipt = /(?:\btoolName\b|\[\s*["'`]toolName["'`]\s*\])\s*[!=]==?\s*["'`]subagent["'`]|["'`]subagent["'`]\s*[!=]==?\s*[\w?.]*\btoolName\b/g;
  for (const m of code.matchAll(receipt)) report(m.index, "子代理工具回执判断必须走 receiptRunIdCandidates");
  const command = /(?:\/\$\{\s*SUBAGENTS_STEER_COMMAND\s*\}|["'`]\/["'`]\s*[+,]\s*SUBAGENTS_STEER_COMMAND\b)/g;
  for (const m of code.matchAll(command)) report(m.index, "子代理引导拼参必须走 encodeSubagentSteer");
  if (rel === "subagent-runs.mjs") checkSubagentReads(code, report);
  if (rel === "server.mjs") {
    // 同文件还有普通会话的 POST steer，不能用它作锚点，也不扫其他路由的 --child。
    const family = codeBlock(code, /\bparts\s*\[\s*1\s*\]\s*===\s*["'`]subagents["'`][^;{}]*\)\s*\{/);
    const route = family && codeBlock(family.body, /\bleaf\s*===\s*["'`]steer["'`][^;{}]*\)\s*\{/);
    const start = (family?.start ?? 0) + (route?.start ?? 0);
    if (!route || !/\bencodeSubagentSteer\s*\(/.test(route.body)) report(start, "子代理路由必须调用边界 encodeSubagentSteer");
    const child = route?.body.match(/--child(?:\s+|=)?(?:["'`]|\$\{\s*childId\b)/);
    if (child) report(start + child.index, "子代理引导拼参 --child 必须走 encodeSubagentSteer");
  }
}

/** 扫核心（除 plugin-boundary/**）：禁插件包加载与 wire 字面量（注释也扫）。 */
function checkCore(srcDir, fails) {
  const files = walkMjs(srcDir);
  for (const rel of SEAM_FILES) {
    const file = path.join(srcDir, rel);
    if (!files.includes(file) || fs.statSync(file).size === 0) fails.push(`src/${rel}: 子代理接缝源码缺失或为空`);
  }
  for (const file of files) {
    const relFromSrc = path.relative(srcDir, file).split(path.sep).join("/");
    if (relFromSrc.startsWith("plugin-boundary/")) continue;
    const text = fs.readFileSync(file, "utf8");
    checkSubagentSeams(relFromSrc, text, fails);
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
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-plugin-boundary-selftest-"));
  const copy = path.join(base, "src");
  let bad = 0;
  // 退出码和同一条诊断的文件、原因都要对上；不能拿别处报错或锚点漂移充当阴控。
  function verify(name, file, expect) {
    const res = spawnSync(process.execPath, [SELF], {
      env: { ...process.env, PI_HUB_PLUGIN_BOUNDARY_SRC: copy },
      encoding: "utf8",
      timeout: 60_000,
    });
    const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
    const hit = out.split("\n").some((line) => line.startsWith(`[plugin-boundary] FAIL src/${file}:`) && line.includes(expect));
    const ok = expect ? res.status === 1 && hit : res.status === 0;
    console.log(`${ok ? "PASS" : "FAIL"} selftest:${name}（rc=${res.status}，预期 ${expect ?? "通过"}）`);
    if (!ok) {
      bad++;
      console.log(res.error ?? out);
    }
  }
  function probe(name, file, content, expect, anchor) {
    const target = path.join(copy, file);
    const original = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : null;
    if (anchor && original?.split(anchor).length !== 2) throw new Error(`${name} 锚点不唯一或缺失：${anchor}`);
    try {
      if (content === null) fs.unlinkSync(target);
      else if (content === "") fs.truncateSync(target);
      else fs.writeFileSync(target, anchor ? original.replace(anchor, () => content) : (original ?? "") + "\n" + content);
      verify(name, file, expect);
    } finally {
      if (original === null) fs.rmSync(target, { force: true });
      else fs.writeFileSync(target, original);
    }
  }
  try {
    fs.cpSync(REAL_SRC, copy, { recursive: true });
    verify("baseline");
    for (const file of SEAM_FILES) {
      probe(`missing-${file}`, file, null, "子代理接缝源码缺失或为空");
    }
    probe("empty-barrel", "plugin-boundary/index.mjs", "", "子代理接缝源码缺失或为空");
    probe("core-direct-plugin-package", "__bad-direct.mjs",
      'import { mailboxRoot } from "pi-mailbox/contract";\nexport const bad = mailboxRoot;', "核心直接加载插件契约包");
    probe("core-wire-literal-leak", "__bad-wire.mjs",
      "export const bad = process.env.PI_ARCHIMEDES_BRIDGE;", "wire 字面量 PI_ARCHIMEDES_BRIDGE");
    probe("core-subagent-wire-literal-leak", "__bad-subagent-wire.mjs",
      'export const bad = "async-subagent-runs";\nexport const pin = "pi-undo-pin";', "wire 字面量 async-subagent-runs");
    probe("boundary-imports-core", "plugin-boundary/__bad-core.mjs",
      'import { Registry } from "../registry.mjs";\nexport const bad = Registry;', "禁止依赖业务核心");

    // 在真实在线调用点分别回填旧规则，保留边界调用，证明不是只看 import/函数名还在不在。
    const runs = "subagent-runs.mjs";
    const receipt = "const runIds = receiptRunIdCandidates(text);";
    const panel = "const fields = agentPanelFields(status, state);";
    const baseDir = "const base = stepSessionFileBase(status, statusFile);";
    const steer = "const message = encodeSubagentSteer({ runId, childId, text });";
    probe("subagent-receipt", runs,
      `const skip = m => m?.role !== "toolResult" ||\n  m.toolName !== "subagent";\n${receipt}`,
      "子代理工具回执判断", receipt);
    probe("subagent-panel", runs,
      `const count = status /* raw */\n  ?.['steps']?.[0]?.toolCount;\n${panel}`,
      "子代理私有字段回读 steps", panel);
    probe("subagent-panel-alias", runs,
      `const raw = status;\nconst n = raw?.toolCount;\n${panel}`, "子代理私有字段回读 toolCount", panel);
    probe("subagent-panel-default", runs,
      `const count = (status ?? {}).toolCount;\n${panel}`, "子代理私有字段回读 toolCount", panel);
    probe("subagent-panel-grouped-alias", runs,
      `const raw = (status);\nconst name = raw?.label;\n${panel}`, "子代理私有字段回读 label", panel);
    probe("subagent-panel-destructure", runs,
      `const { lastUpdate: ts } = status ?? {};\n${panel}`, "子代理私有字段回读 lastUpdate", panel);
    probe("subagent-child-base", runs,
      `const cwd = status?.cwd;\n${baseDir}`, "子代理私有字段回读 cwd", baseDir);
    probe("subagent-handoff-narrow", runs,
      "const step = firstStep(status);\n  const n = status.turnCount;", "子代理私有字段回读 turnCount", "const step = firstStep(status);");
    probe("subagent-steer-child", "server.mjs",
      `const childArg = childId ? ["--child",\n childId] : [];\n${steer}`, "子代理引导拼参 --child", steer);
    probe("subagent-steer-message", "server.mjs",
      'const message = `/${SUBAGENTS_STEER_COMMAND} ${runId}${childId ? ` --child ${childId}` : ""} ${text}`;',
      "子代理引导拼参必须走", steer);
    probe("subagent-missing-delegation", runs,
      "const fields = {}; // agentPanelFields(status, state)", "agentEntry 必须调用边界 agentPanelFields", panel);

    probe("legal-same-names", "server.mjs", `
      function unrelated(status, message) {
        const { steps } = status;
        return [status?.steps, steps, status.toolCount, "--child", message.toolName === "grep"];
      }`);
    probe("legal-other-status", runs, 'function plan(status) { return [status.steps, status.toolCount, "--child"]; }');
    probe("legal-decoded-call", runs,
      `${panel}\nconst title = agentPanelFields(status).label;`, null, panel);
    probe("legal-panel-fields", runs,
      `${panel}\n// status?.steps; message.toolName === "subagent"\nconst label = fields.label ?? "status.toolCount";`,
      null, panel);
    verify("restored");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
  process.exit(bad ? 1 : 0);
}

const fails = runCheck(SRC_DIR);
if (fails.length) {
  for (const fail of fails) console.log(`[plugin-boundary] FAIL ${fail}`);
  console.log(`[plugin-boundary] FAIL（${fails.length} 条）`);
  process.exit(1);
}
console.log("[plugin-boundary] PASS（核心零直连 / 子代理在线编解码 / 边界厚度 / 旧入口薄壳清零）");
process.exit(0);
