#!/usr/bin/env node
/**
 * A6 门：Web 模型层 DOM-free、可 Node 无头单测（platform-intent-r1）。
 *
 * 为什么需要：web 侧的可移植性承诺是「换渲染引擎时，模型层 20 个文件一行不改」——
 * 模型层（`model.js` + 域模块 + 7 个叶子模块）必须是纯 JS：不碰 `document`/`window`/
 * `localStorage`/`navigator`/`HTMLElement`，并且脱离浏览器（不定义任何 DOM 全局）能被 Node 直接
 * `import`。事实目前是绿的，但没有门：谁在模型层里写一行 `window.innerWidth` 没人拦。
 *
 * 判据（对应 DRAFT-ACCEPTANCE A6）：
 *   B1 **DOM 真实调用扫描**：19 个模型层文件（`test/web-ui.mjs:17` 的 8 个 + 11 个叶子）剥掉
 *      `//` 行注释与 `/* *\/` 块注释后，不得出现 `\b(document|window|localStorage|navigator|HTMLElement)\.`
 *      形态的调用。带尾点 `\.` 是为了不误报局部变量/注释（如 `model-format.js:125-126` 的
 *      `const window = ...` 与 `${window}`）。
 *   B2 **Node 无 DOM 导入**：子进程 `node --input-type=module -e "import('./model.js')"`（cwd=pi-hub-web，
 *      不定义 document/window）必须成功（rc=0）。
 *
 * 退出码：0 = 全跑且 PASS ／ 1 = 有 FAIL ／ 77 = 环境前提缺失（pi-hub-web 缺席 → SKIP 不是 PASS）／
 *   2 = 用法错。
 *
 * `--selftest`：在 `mktemp -d` 的合成 `pi-hub-web/` 上跑 3 组坏样本（B1 注入 document 调用 /
 *   B1 注入 window 调用 / B2 导入抛错必红）+ 1 组好样本（注释里的 document 与局部变量 window 不误报）。
 *
 * 用法：node scripts/check-web-model-layer.mjs [--root <suite 根>] [--selftest]
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const HUB = path.resolve(path.dirname(SELF), "..");

/**
 * web 源码目录：`PI_HUB_WEB_REPO` 显式覆盖 > 仓内 `<root>/pi-hub-server/packages/web`（repo-slim-r1 G1）
 * > 单仓 `<root>/packages/web`（CI 单仓检出，`--root .`）> 旧并排 `<root>/pi-hub-web`（仅合成夹具根）。
 * 真 suite 根禁用 legacy 回落：仓内 `packages/web` 缺席时返回仓内预期路径 ⇒ 诚实 SKIP(77)，不读归档兄弟仓假绿。
 */
function resolveWebDir(root) {
  if (process.env.PI_HUB_WEB_REPO) return path.resolve(process.env.PI_HUB_WEB_REPO);
  const candidates = [
    path.join(root, "pi-hub-server", "packages", "web"),
    path.join(root, "packages", "web"),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "model.js"))) return dir;
  }
  if (path.resolve(root) === path.resolve(HUB, "..")) return candidates[0];
  return path.join(root, "pi-hub-web");
}

/**
 * 模型层文件清单（与 `test/web-ui.mjs:17-28` 的 `MODEL_LAYER_FILES` 8 个保持一致 +
 * 12 个叶子模块 = 20）。新增模型层文件必须同时改这里与 `test/web-ui.mjs`。
 */
export const MODEL_LAYER_FILES = [
  "model.js",
  "model-format.js",
  "model-session-resume.js",
  "model-select.js",
  "model-blocks.js",
  "model-view.js",
  "model-update.js",
  "workspaces.js",
  "model-status.js",
  // 7 个叶子（decouple-r5 拆出，纯函数域）
  "model-delete.js",
  "fold-memory.js",
  "selection-model.js",
  "locale-format.js",
  "markdown.js",
  "session-entries.js",
  "model-session-tree.js",
  "compose.js",
  // platform-intent-r1 B-5/B-8：附件点击分派与桌面快捷键匹配的命名纯函数（渲染层只调用）。
  "model-attachments.js",
  "model-hotkeys.js",
  // platform-intent-r1 PLAN-IMPL4 A14 存量抽离：组头指示器（groupIndicator/groupHas*）与队列取回
  // （dequeuePlan/队列帧/附件尾注）落模型层叶子，渲染层（drawer.js/state.js）只调用。同样追加在末尾。
  "model-indicator.js",
  "model-queue.js",
  // workspace-groups-r1：工作区自定义分组纯逻辑（渲染层 drawer.js/dialogs.js 只调用）。
  "workspace-groups.js",
  // dual-client-align-r2（w1/w2/an2）+ user-todo-20261220-r2 n5-web：新增 DOM-free 纯模型叶子
  // （model-actions / composer-panel / live / settings / plugins / menu / search / status-view /
  // firstrun / drafts / speech / filelinks / message-icons），渲染层只调用。
  "model-actions.js",
  "model-composer-panel.js",
  "model-live.js",
  "model-settings.js",
  "model-plugins.js",
  "model-menu.js",
  "model-search.js",
  "model-status-view.js",
  "model-firstrun.js",
  "model-drafts.js",
  "model-speech.js",
  "model-filelinks.js",
  "message-icons.js",
  // B-37：摘录图片分享卡片纯模型/统一排版规范（渲染层 share-card.js 只调用）。
  "model-share-card.js",
  // B-38：原生 pi 模型/网关配置摘要与网关请求纯模型（渲染层 pi-config-panel.js 只调用）。
  "model-pi-config.js",
];

const DOM_RE = /\b(document|window|localStorage|navigator|HTMLElement)\./g;

/**
 * 剥掉 JS 注释（块注释 + 行注释）后再扫 DOM 调用。块注释里的 token 不算真实调用；
 * 行注释按 `//` 截断（与 DRAFT-ACCEPTANCE A6 判据口径一致）。
 */
export function stripJsComments(src) {
  const noBlock = String(src).replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "));
  return noBlock
    .split("\n")
    .map((line) => {
      const index = line.indexOf("//");
      return index >= 0 ? line.slice(0, index) : line;
    })
    .join("\n");
}

/** 扫一个文件里的真实 DOM 调用（返回 [{ token, line }]）。 */
export function scanDomCalls(text) {
  const code = stripJsComments(text);
  const hits = [];
  for (const match of code.matchAll(DOM_RE)) {
    const line = code.slice(0, match.index).split("\n").length;
    hits.push({ token: match[0], line });
  }
  return hits;
}

function runNodeImport(webDir) {
  // 不定义 document/window：Node 默认没有这些全局，模型层能 import 成功就证明无头可跑。
  const out = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", "import('./model.js').then((m) => console.log(`exports=${Object.keys(m).length}`))"],
    { cwd: webDir, encoding: "utf8" },
  );
  return { ok: out.status === 0, status: out.status, stdout: out.stdout ?? "", stderr: out.stderr ?? "" };
}

/**
 * 在 `<root>` 上跑判据。返回 { fails, skips, info }。纯判定，不打印、不退出 ——
 * 命令行与 `--selftest` 共用同一份逻辑。
 */
export function runCheck(root) {
  const fails = [];
  const skips = [];
  const info = [];
  const addFail = (code, detail) => fails.push({ code, detail });
  const webDir = resolveWebDir(root);
  if (!fs.existsSync(webDir)) {
    skips.push(`web 源码缺席（${webDir}）：模型层扫描没跑，SKIP 不是 PASS`);
    return { fails, skips, info };
  }

  let scanned = 0;
  for (const name of MODEL_LAYER_FILES) {
    const file = path.join(webDir, name);
    if (!fs.existsSync(file)) {
      addFail("model-missing", `模型层文件缺席：${path.relative(root, file)}（清单 20 个由 web-ui.mjs MODEL_LAYER_FILES + 11 叶子定义）`);
      continue;
    }
    scanned += 1;
    const hits = scanDomCalls(fs.readFileSync(file, "utf8"));
    for (const hit of hits) {
      addFail("dom-reference", `${path.relative(root, file).split(path.sep).join("/")}:${hit.line} 出现真实 DOM 调用 \`${hit.token}\`（模型层必须 DOM-free）`);
    }
  }
  info.push(`B1 模型层文件=${scanned}/${MODEL_LAYER_FILES.length}，DOM 真实调用命中=${fails.filter((f) => f.code === "dom-reference").length}`);

  if (scanned === MODEL_LAYER_FILES.length) {
    const imported = runNodeImport(webDir);
    if (imported.ok) {
      info.push(`B2 Node 无 DOM 导入 model.js：OK（${imported.stdout.trim() || "exports=?"}）`);
    } else {
      addFail("import-fail", `B2 Node 无 DOM 导入 model.js 失败（rc=${imported.status}）：${(imported.stderr || imported.stdout).trim().split("\n").slice(-3).join(" | ")}`);
    }
  }
  return { fails, skips, info };
}

/** 结果 → 退出码（三态只有这一处判定：0/1/77）。 */
export function exitCodeOf(result) {
  if (result.fails.length) return 1;
  if (result.skips.length) return 77;
  return 0;
}

// ---------- 合成树 selftest ----------

function writeFixture(root, overrides = {}) {
  const webDir = path.join(root, "pi-hub-web");
  fs.mkdirSync(webDir, { recursive: true });
  // Node 把 .js 当 CJS，除非 package.json 声明 type=module（真仓同样如此）。
  fs.writeFileSync(path.join(webDir, "package.json"), '{"type":"module"}\n');
  for (const name of MODEL_LAYER_FILES) {
    fs.writeFileSync(path.join(webDir, name), overrides[name] ?? `export const ${name.replace(/[^A-Za-z0-9]/g, "_")}_ok = true;\n`);
  }
  fs.writeFileSync(path.join(webDir, "model.js"), overrides["model.js"] ?? "export const ok = true;\n");
}

/** 3 组坏样本必红 + 1 组好样本必绿（好样本带注释与局部变量 window，防误报）。 */
export function selftestCases() {
  return [
    {
      name: "good-comments-and-local-window",
      why: "注释里的 document 与局部变量 window 不误报，Node 可导入 ⇒ 必绿",
      overrides: {
        "model-format.js": "// document.title 只在注释里\nexport function usageLines() {\n  const window = 1;\n  return `${window}`;\n}\n",
        "model-view.js": "/* window.innerWidth 块注释 */\nexport function view() { return 1; }\n",
      },
      expectRc: 0,
      expectCode: null,
    },
    {
      name: "bad-dom-document",
      why: "模型层 model.js 注入 document.title 调用 ⇒ B1 必红",
      overrides: { "model.js": "export const title = document.title;\n" },
      expectRc: 1,
      expectCode: "dom-reference",
    },
    {
      name: "bad-dom-window",
      why: "模型层 model-view.js 注入 window.innerWidth 调用 ⇒ B1 必红",
      overrides: { "model-view.js": "export function width() { return window.innerWidth; }\n" },
      expectRc: 1,
      expectCode: "dom-reference",
    },
    {
      name: "bad-node-import",
      why: "模型层 model.js 在 Node 无 DOM 导入时抛错 ⇒ B2 必红",
      overrides: { "model.js": "throw new Error('boom');\n" },
      expectRc: 1,
      expectCode: "import-fail",
    },
  ];
}

export function selftest() {
  const tmpBase = process.env.TMPDIR || "/tmp";
  const tmp = fs.mkdtempSync(path.join(tmpBase, "pi-hub-web-model-"));
  let bad = 0;
  try {
    for (const testCase of selftestCases()) {
      const root = path.join(tmp, testCase.name);
      writeFixture(root, testCase.overrides);
      const result = runCheck(root);
      const rc = exitCodeOf(result);
      const hitCodes = result.fails.map((failure) => failure.code);
      const rcOk = rc === testCase.expectRc;
      const codeOk = testCase.expectCode ? hitCodes.includes(testCase.expectCode) : hitCodes.length === 0;
      const ok = rcOk && codeOk;
      if (!ok) bad += 1;
      console.log(
        `[selftest] ${ok ? "PASS" : "FAIL"} ${testCase.name}：rc=${rc}（期望 ${testCase.expectRc}）`
          + `${testCase.expectCode ? `，期望红在 ${testCase.expectCode}` : ""}，实际 ${hitCodes.join(",") || "无"}`
          + ` —— ${testCase.why}`,
      );
      if (!ok) {
        for (const failure of result.fails) console.log(`[selftest]   红：${failure.code}: ${failure.detail}`);
        for (const skip of result.skips) console.log(`[selftest]   灰：${skip}`);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  if (bad > 0) {
    console.log(`[selftest] FAIL（${bad} 组样本没落在预期退出码）`);
    return false;
  }
  const cases = selftestCases();
  const badCount = cases.filter((testCase) => testCase.expectRc !== 0).length;
  console.log(`[selftest] PASS（${cases.length} 组样本全部落在预期退出码：${badCount} 组坏样本红、${cases.length - badCount} 组好样本绿）`);
  return true;
}

// ---------- 命令行 ----------

function main(argv) {
  if (argv.includes("-h") || argv.includes("--help")) {
    console.log("用法：node scripts/check-web-model-layer.mjs [--root <suite 根>] [--selftest]");
    return 0;
  }
  const rootIndex = argv.indexOf("--root");
  if (rootIndex >= 0 && !argv[rootIndex + 1]) {
    console.error("[web-model] 用法错：--root 需要目录参数");
    return 2;
  }
  const unknown = argv.filter((arg, index) => arg.startsWith("--") && !["--root", "--selftest"].includes(arg) && index !== rootIndex + 1);
  if (unknown.length) {
    console.error(`[web-model] 用法错：无法识别的参数 ${unknown.join(" ")}`);
    return 2;
  }
  if (argv.includes("--selftest")) return selftest() ? 0 : 1;

  const root = path.resolve(rootIndex >= 0 ? argv[rootIndex + 1] : path.resolve(HUB, ".."));
  const result = runCheck(root);
  for (const line of result.info) console.log(`[web-model] INFO ${line}`);
  for (const skip of result.skips) console.log(`[web-model] SKIP ${skip}`);
  for (const failure of result.fails) console.log(`[web-model] FAIL ${failure.code}: ${failure.detail}`);
  const rc = exitCodeOf(result);
  const verdict = rc === 0 ? "PASS" : rc === 77 ? "SKIP（未全跑：SKIP 不是 PASS）" : "FAIL";
  console.log(`[web-model] ${verdict} root=${root} FAIL=${result.fails.length} SKIP=${result.skips.length}`);
  return rc;
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  process.exit(main(process.argv.slice(2)));
}
