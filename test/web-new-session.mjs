#!/usr/bin/env node
/**
 * 「web 新建会话按一次没反应，必须按两次」的回归探针（dispatch-r3 lane WN 取证 → WN2 修复后的判据）。
 *
 * 用户原话：「web端的新建会话按钮有时候按一次没反应，必须按两次。检查一下」。
 * 三条成因（取证见 `archive/dispatch-r3/WN.md`）与修后的判据：
 *
 *   H1 静默吞点击：`web/actions.js#newSessionIn` 在飞时 `if (creatingSession) return;` 之前没有
 *      **可见**的在飞态 ⇒ 首击到界面切换之间 0.7–2s 零反馈、第二击被静默丢掉。
 *      判据：首击后 150ms 内 `#btn-new` 就是 disabled + aria-busy + `body.creating-session`，
 *      抽屉里的分组 ＋ 一起变灰；第二击（落在 disabled 按钮上）不产生第二个 POST；落定后收回。
 *   H2 每渲染重建的监听：`renderDrawer()` 每次把 `#session-list` 清空重画。实测（见 §机制）：
 *      pointerdown 与 pointerup 之间把按下目标从文档里摘掉，浏览器**根本不派发 click**
 *      （连 `document` 都收不到）⇒ 手指落在重建窗口里就丢一击。判据：监听改成 `#session-list`
 *      上的一次委托（行元素只写 data-cwd / data-id），且按住期间顺延重建 ⇒ 点一下照样到达。
 *   H3 遮罩/抽屉吃掉 ＋：窄屏（<900px）抽屉开着时 `.scrim`（inset:0, z:35）盖住整棵 `#app`，
 *      且 393px 时抽屉（86vw=338）越过 ＋ 中心（W-69=324）。判据：393px 与 430px 下抽屉开着时
 *      `document.elementFromPoint` 命中 ＋ 中心点必须是 ＋ 自己，且点一下 `POST /v1/sessions` 恰好 1 次；
 *      遮罩其余部分照旧点一下就关抽屉。
 *   H4（不成立，留作不变量）创建成功后 `openSession(id)` 同步生效，没有被世代守卫丢掉。
 *
 * L（惰性新建，用户报告的回归）：点 ＋ / 分组 ＋ / 提交表单**不再** POST /v1/sessions，只校验目录
 *   （GET /v1/workspace?path=）后切到该工作区的本地草稿窗口（`state.sessionId=null`、草稿键 `n:<cwd>`、
 *   清空当前会话视图、标题回默认、`#session-actions` hidden）；重复点多次仍 0 次 POST、不新增侧栏行。
 *   在该草稿里发送第一条消息：恰好 1 次 POST /v1/sessions（带草稿 cwd 与 `#model-select` 选的
 *   pendingModel）+ 1 次 prompt，之后正常（ensureSession 首次建会话）。判据前缀 `[LAZY]` / `L1`/`L2`。
 *
 * 极性：
 *   - 默认 / `--expect-fixed`：树里是**修好版**，全部判据必须绿（`--expect-fixed` 是给
 *     `scripts/gate.sh` 接线用的显式模式，行为与默认一致）。
 *   - `--selftest`（阴性控制）：在副本注入回归后跑同一套判据；在飞态、按住顺延、遮罩让位、
 *     同步切换、惰性新建和薄壳交互各组都必须检出对应错误。
 *
 * 夹具：临时 `PI_HUB_CONFIG_DIR` + 随机端口（`createHubServer`，不碰生产 6768、用完即关）；
 * 现造 4 份会话 jsonl（2 个 cwd）当抽屉分组与「建出来的会话」；`GET /v1/workspace`、`POST /v1/sessions`
 * 与 `POST /v1/sessions/:id/prompt` 用页面内 fetch 桩（可调延迟 + 固定返回**真实存在**的会话 id），
 * 所以**不 spawn pi**，其余读路径全是真的。
 * 浏览器 = 无头 Firefox + BiDi（`script.evaluate` + `input.performActions` 真鼠标 + `setViewport`）；
 * 缺 Firefox ⇒ 静态断言照跑、浏览器部分 `SKIP 77`（不假绿）。用法：
 *   node test/web-new-session.mjs [--expect-fixed|--selftest]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const FIREFOX = process.env.PI_FIREFOX_BIN || "/usr/bin/firefox";
const SELFTEST = process.argv.includes("--selftest");
const EXPECT_FIXED = process.argv.includes("--expect-fixed");
const EVAL_TIMEOUT_MS = Number(process.env.PI_HUB_WN_TIMEOUT_MS || 20000) || 20000;

const tmpRoots = [];
const tempDir = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
};
process.on("exit", () => {
  for (const dir of tmpRoots) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

// ---------------------------------------------------------------- 静态断言
/**
 * 断言对象 = 一份源文本集合（`--selftest` 里换成注入过旧形状的副本再跑同一套），
 * 所以这里只吃文本、不读盘。返回 `[{ name, ok, detail }]`。
 */
function sourceChecks({ actions, sessions, dirBrowser, composer, sessionModelMeta, drawer, dialogs, html, css }) {
  const results = [];
  const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });
  // 只取 newSessionIn 的函数体（`bindSessionActions` 里也有 setCreateBusy(true)，跨函数切片会假绿）
  const newSessionSrc = actions.slice(actions.indexOf("export async function newSessionIn("));
  const newSessionBody = newSessionSrc.slice(0, newSessionSrc.indexOf("\n}\n") + 3);

  // H1-① 单一实现：三个 ＋ 入口（顶栏 / 折叠图标栏 / 抽屉分组）都走同一个 newSessionIn
  const btnNewWired = /const newSessionCwd = \(\) => state\.session\?\.cwd \|\| draftCwdOfKey\(state\.draftKey\) \|\| store\(STORE_KEYS\.cwd\) \|\| null;/.test(sessions) &&
    sessions.includes('$("btn-new").addEventListener("click", () => newSessionIn(newSessionCwd()))') &&
    sessions.includes('$("btn-rail-new").addEventListener("click", () => newSessionIn(newSessionCwd()))');
  check(
    "H1 顶栏 ＋ 与折叠栏 ＋ 都走同一个 newSessionIn（单一实现；目标优先当前草稿键 cwd）",
    btnNewWired && sessions.includes('$("btn-new").addEventListener') && sessions.includes('$("btn-rail-new").addEventListener'),
  );
  check("H1 分组 ＋ 也走同一个 newSessionIn", /newSessionIn\(add\.dataset\.cwd\)/.test(drawer));

  // H1-② 防连点守卫原样保留，但它之前先上可见的在飞态，finally 里收回
  check("H1 防连点守卫还在（在飞时不再发第二个 POST）", /if \(creatingSession\) return;/.test(newSessionBody));
  check(
    "H1 在飞态可见：newSessionIn 里 setCreateBusy(true) 在 try 之前、finally 里收回",
    /setCreateBusy\(true\);\s*\n\s*try \{/.test(newSessionBody) && /\} finally \{\s*\n\s*setCreateBusy\(false\);\s*\n\s*\}/.test(newSessionBody),
    "缺一个就回到「按了没反馈」",
  );
  check(
    "H1 setCreateBusy 给 ＋ 设 disabled + aria-busy，并给 body 挂 creating-session",
    /function setCreateBusy\(on\) \{/.test(actions) &&
      /btn\.disabled = on;/.test(actions) &&
      /setAttribute\("aria-busy", "true"\)/.test(actions) &&
      /classList\.toggle\("creating-session", on\)/.test(actions),
  );
  check(
    "H1 表单提交与 ＋ 直达共用同一份在飞态（两入口反馈对称）",
    (actions.match(/setCreateBusy\(true\);/g) ?? []).length === 2,
    `setCreateBusy(true) 调用点=${(actions.match(/setCreateBusy\(true\);/g) ?? []).length}`,
  );
  check(
    "H1 抽屉分组 ＋ 在飞时置灰（body.creating-session .group-new）",
    /body\.creating-session \.group-new \{[^}]*opacity:/.test(css),
  );

  // L（惰性新建）：点 ＋ / 表单只校验目录不 POST；resetNewDraft 本地草稿态；ensureSession 首次建会话带 pendingModel
  const prepareSrc = actions.slice(actions.indexOf("export async function prepareNewSession("));
  const prepareBody = prepareSrc.slice(0, prepareSrc.indexOf("\n}\n") + 3);
  const draftSrc = actions.slice(actions.indexOf("export function resetNewDraft("));
  const draftBody = draftSrc.slice(0, draftSrc.indexOf("\n}\n") + 3);
  const formSrc = actions.slice(actions.indexOf("bindSessionActions()"));
  const ensureSrc = composer.slice(composer.indexOf("async function ensureSession("));
  const ensureBody = ensureSrc.slice(0, ensureSrc.indexOf("\n}\n") + 3);
  check(
    "L1 newSessionIn 不 POST /v1/sessions（只 prepareNewSession 校验目录 + resetNewDraft 切草稿）",
    newSessionBody.includes("await prepareNewSession(target)") &&
      newSessionBody.includes("resetNewDraft(path)") &&
      !/sessions-create|method:\s*"POST"/.test(newSessionBody),
  );
  check(
    "L1 表单提交同样不 POST /v1/sessions（走 prepareNewSession + resetNewDraft）",
    formSrc.includes("await prepareNewSession(cwd)") &&
      formSrc.includes("resetNewDraft(path)") &&
      !formSrc.includes("new-model") &&
      !formSrc.includes("createSessionIn") &&
      !/sessions-create|method:\s*"POST"/.test(prepareBody) &&
      prepareBody.includes("await statHostDir(cwd)") && dirBrowser.includes('api(`${endpointPath("workspace")}?path=${encodeURIComponent(path)}`)'),
  );
  check(
    "L1 resetNewDraft = 本地草稿态（sessionId=null / store cwd / switchDraft n:<cwd> / 清视图 / session-actions hidden / 关表单抽屉+聚焦）",
    /state\.sessionId = null;/.test(draftBody) &&
      /store\(STORE_KEYS\.cwd, cwd\);/.test(draftBody) &&
      /switchDraft\(draftKeyOf\(null, cwd\)\);/.test(draftBody) &&
      /\$\("session-actions"\)\.hidden = true;/.test(draftBody) &&
      /setNewSessionOpen\(false\);/.test(draftBody) &&
      /closeDrawer\(\);/.test(draftBody) &&
      /\$\("prompt"\)\.focus\(\);/.test(draftBody) &&
      /renderDrawer\(\);/.test(draftBody) &&
      !/sessions-create|method:\s*"POST"/.test(draftBody),
  );
  check(
    "L2 ensureSession 用本标签页草稿键 cwd（draftCwdOfKey）建会话、localStorage 仅兜底，并把 pendingModel 放进 body.model，成功后清空",
    /const cwd = draftCwdOfKey\(state\.draftKey\) \|\| store\(STORE_KEYS\.cwd\) \|\| state\.session\?\.cwd \|\| ""/.test(ensureBody) &&
      /if \(pending\) body\.model = pending;/.test(ensureBody) &&
      /state\.pendingModel = "";/.test(ensureBody),
  );
  check(
    "L2 无会话时 #model-select change 记 pendingModel（不再直接 return 丢掉选择）",
    composer.includes("changeSessionModel") &&
      /if \(!state\.sessionId\) \{[\s\S]{0,160}state\.pendingModel = provider && modelId \? `\$\{provider\}\/\$\{modelId\}` : "";[\s\S]{0,160}return/.test(sessionModelMeta),
  );

  // H2 事件委托：行元素只写数据，监听只挂在稳定的 #session-list 上
  check(
    "H2 分组 ＋ 只写 data-cwd，行上不再挂 addEventListener",
    /add\.dataset\.cwd = group\.cwd;/.test(drawer) && !/add\.addEventListener\("click"/.test(drawer),
  );
  check(
    "H2 会话行 / 行内 ⋮ / 显示全部 也只写 data-id / data-cwd",
    /item\.dataset\.id = row\.id;/.test(drawer) &&
      /rowMore\.dataset\.id = row\.id;/.test(drawer) &&
      /all\.dataset\.cwd = group\.cwd;/.test(drawer) &&
      !/item\.addEventListener\("click"/.test(drawer) &&
      !/rowMore\.addEventListener\("click"/.test(drawer) &&
      !/all\.addEventListener\("click"/.test(drawer),
  );
  check(
    "H2 委托挂在稳定的 #session-list 上一次绑定，四种行各有 closest",
    /\$\("session-list"\)\.addEventListener\("click", onSessionListClick\)/.test(drawer) &&
      /closest\("\.group-new"\)/.test(drawer) &&
      /closest\("\.session-item"\)/.test(drawer) &&
      /closest\("\.session-more"\)/.test(drawer) &&
      /closest\("\.show-all"\)/.test(drawer),
  );
  check(
    "H2 委托不是全局 document 监听（抽屉关着也不误触发）",
    !/document\.addEventListener\("click"/.test(drawer) && !/(?:^|\n)addEventListener\("click"/.test(drawer),
  );
  check("H2 一次点击只调一次 newSessionIn（委托里那一处）", (drawer.match(/newSessionIn\(/g) ?? []).length === 1);
  check(
    "H2 按住期间顺延重建（down→up 之间不摘掉按下目标，浏览器才派发 click）",
    /if \(pointerPressed\) \{\s*\n\s*renderDeferred = true;\s*\n\s*return;\s*\n\s*\}/.test(drawer) &&
      /addEventListener\("pointerup", releasePointerPress, true\)/.test(drawer) &&
      /setTimeout\(renderDrawer, 0\)/.test(drawer),
    "缺这条时 click 根本不派发（委托也救不了）",
  );
  check("H2 委托与按住跟踪由 sessions.js#bindSessions 装配一次", /bindDrawerList\(\);/.test(sessions) && /export function bindDrawerList\(\)/.test(drawer));

  // H3 层级与几何：遮罩盖不住顶栏、抽屉盖不住 ＋
  const zOf = (selector) => {
    const block = css.match(new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`));
    const m = block && block[1].match(/z-index:\s*(\d+)/);
    return m ? Number(m[1]) : null;
  };
  const scrimZ = zOf(".scrim");
  const drawerZ = zOf(".drawer");
  check("H3 遮罩 z-index 仍低于抽屉（.drawer > .scrim > 0）", drawerZ === 40 && scrimZ === 35, `drawer=${drawerZ} scrim=${scrimZ}`);
  check(
    "H3 遮罩从顶栏下沿开始（顶栏的 ＋ 不在遮罩之下）",
    /\.scrim \{[^}]*inset: calc\(var\(--topbar-h\) \+ var\(--safe-top\)\) 0 0;/.test(css) &&
      /\.topbar \{[^}]*min-height: calc\(var\(--topbar-h\) \+ var\(--safe-top\)\);/.test(css),
    "旧形状 inset:0 ⇒ 430px 手机上第一击只关抽屉",
  );
  check(
    "H3 抽屉宽度给顶栏 ＋ 让位（100vw - 92px，不再用 86vw）",
    /\.drawer \{[^}]*width: min\(calc\(100vw - 92px\), 360px\);/.test(css) && /--topbar-h: \d+px;/.test(css),
    "旧形状 86vw ⇒ 393px 时抽屉盖住 ＋ 中心（点 ＋ 命中的是排序键）",
  );
  check(
    "H3 点遮罩仍关抽屉（其余区域是标准交互，语义一字未动）",
    dialogs.includes('$("scrim").addEventListener("click", closeDrawer)') && /\.scrim \{[^}]*inset: /.test(css),
  );
  check("H3 宽屏（≥900px）不画遮罩（display:none）", /@media \(min-width: 900px\) \{[\s\S]*?\.scrim \{\n    display: none !important;/.test(css));
  check("H3 顶栏 ＋ 在 #app 内（.screen 无 z-index），所以只能靠遮罩让位解决", /id="btn-new"/.test(html) && /\.screen \{\n  position: fixed;\n  inset: 0;\n\}/.test(css));

  // H4：切走后拒绝过期回包；入口同步性由 probeShellDraft 在 await 之前读取。
  const openSessionSrc = sessions.slice(sessions.indexOf("export async function openSession("));
  const openBody = openSessionSrc.slice(0, openSessionSrc.indexOf("\n}\n"));
  check(
    "H4 history 段与 peek 段都有 `state.sessionId === id` 守卫（切走后过期回包不落）",
    openBody.includes("if (state.sessionId === id && state.claimedFor !== id) applyPeek(peek);") &&
      /if \(state\.sessionId !== id\) return;\s*\n\s*const fresh = hist\?\.messages/.test(openBody),
  );
  return results;
}

const results = [];
let failures = 0;
const line = (name, ok, detail = "") => {
  results.push({ name, ok: Boolean(ok) });
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const info = (name, detail) => {
  results.push({ name, ok: true, info: true });
  console.log(`INFO ${name}${detail ? ` — ${detail}` : ""}`);
};

// ---------------------------------------------------------------- 临时 hub 夹具
const tmp = tempDir("pi-hub-wn-");
const SESSIONS = path.join(tmp, "sessions");
const WS_A = path.join(tmp, "ws-a");
const WS_B = path.join(tmp, "ws-b");
const WS_EMPTY = path.join(tmp, "ws-empty");
fs.mkdirSync(WS_EMPTY);
for (const dir of [WS_A, WS_B]) fs.mkdirSync(dir, { recursive: true });
const PROJ_DIR = path.join(SESSIONS, "--tmp-pi-hub-wn--");
fs.mkdirSync(PROJ_DIR, { recursive: true });

const BASE_MS = 1_800_000_000_000;
const uuid = (n) => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
/** 现造会话文件：cwd 是真实目录（`/v1/workspace` 会真的验目录），一行 user 消息（避免被 hide_empty 隐掉）。 */
function writeSession(n, { cwd, name }) {
  const id = uuid(n);
  const ts = new Date(BASE_MS + n * 1000).toISOString();
  const recs = [
    { type: "session", id, cwd, timestamp: ts },
    { type: "model_change", model: { id: "claude-sonnet-4" }, timestamp: ts },
    { type: "session_info", name },
    { type: "message", timestamp: ts, message: { role: "user", content: [{ type: "text", text: `${name} 的第一句` }] } },
  ];
  const file = path.join(PROJ_DIR, `${String(n).padStart(2, "0")}.jsonl`);
  fs.writeFileSync(file, `${recs.map((r) => JSON.stringify(r)).join("\n")}\n`);
  fs.utimesSync(file, new Date(BASE_MS + n * 1000), new Date(BASE_MS + n * 1000));
  return id;
}
const SID_A1 = writeSession(1, { cwd: WS_A, name: "a1" });
const SID_A2 = writeSession(2, { cwd: WS_A, name: "a2" });
writeSession(3, { cwd: WS_B, name: "b1" });
/** 「新建」的返回值：一个真实存在的会话 id（客户端回声后的 openSession 会真去拉历史/状态），
 *  这样 POST 可以被桩住（本探针不 spawn pi），而后续读路径全是真的。 */
const NEW_ID = writeSession(4, { cwd: WS_A, name: "created" });

process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
// 别的会话根（用户项目级 .pi/sessions）与本探针无关：显式清空，读数是确定的
process.env.PI_HUB_EXTRA_SESSION_DIRS = "";
process.env.PI_HUB_NO_AUTH = "1";
process.env.PI_HUB_MAX_LIVE = "7";
process.env.PI_HUB_WEB = "on";
delete process.env.PI_HUB_TLS_CERT;
delete process.env.PI_HUB_TLS_KEY;

/**
 * 阴性控制：模拟旧实现或在同步切换前插入一次异步等待。
 * 只改 web/ 的副本（`--selftest` 专用），替换没命中源码也算失败（不假绿）。
 */
const SELFTEST_PATCHES = [
  {
    file: "sessions.js",
    from: "  state.sessionId = id;",
    to: "  await Promise.resolve(); state.sessionId = id;",
    why: "H4 切换会话推迟到下一微任务",
  },
  {
    file: "app.js",
    from: "    panels.refreshLiveSettings();",
    to: "",
    why: "SHELL 欢迎页不拉活跃数，必须先打开会话才显示",
  },
  {
    file: "app.js",
    from: "    renderLiveSlot: panels.renderLiveSlot,",
    to: "    renderLiveSlot: () => {},",
    why: "SHELL 只在取设置时绘制徽标，不跟随活跃清单变化",
  },
  {
    file: "shell-welcome.js",
    from: 'cwdChip.addEventListener("click",',
    to: 'cwdChip.addEventListener("pointerdown",',
    why: "SHELL 目录按钮按下时就打开选择器（短按穿透）",
  },
  {
    file: "actions.js",
    from: "  setCreateBusy(true);\n  try {",
    to: "  try {",
    why: "H1 去掉在飞态（回到「按了没反应」）",
  },
  {
    file: "drawer.js",
    from: "  if (pointerPressed) {\n    renderDeferred = true;\n    return;\n  }\n",
    to: "",
    why: "H2 去掉按住顺延（重建摘掉按下目标 ⇒ click 不派发）",
  },
  {
    file: "style.css",
    from: "inset: calc(var(--topbar-h) + var(--safe-top)) 0 0;",
    to: "inset: 0;",
    why: "H3 遮罩重新铺满（盖住顶栏 ＋）",
  },
  {
    file: "style.css",
    from: "width: min(calc(100vw - 92px), 360px);",
    to: "width: min(86vw, 360px);",
    why: "H3 抽屉重新吃满 86vw（393px 时盖住 ＋ 中心）",
  },
  {
    file: "model-view.js",
    from: 'export function draftSessionTitle(cwd) {\n  const raw = String(cwd ?? "").trim();\n  return raw ? workspaceHeader(raw, null).name : "pi hub";\n}',
    to: 'export function draftSessionTitle(cwd) {\n  return "pi hub";\n}',
    why: "L 草稿标题回退成占位 pi hub（0.88.0 回归）",
  },
  {
    file: "actions.js",
    from: '    const path = await prepareNewSession(target);\n    resetNewDraft(path);',
    to: '    const path = await prepareNewSession(target);\n    await api(endpointPath("sessions-create"), { method: "POST", body: { cwd: path } });\n    resetNewDraft(path);',
    why: "L 新建会话回到旧形状（点 ＋ 就 POST /v1/sessions）",
  },
];

let webRoot = fs.realpathSync(path.join(REPO, "packages", "web"));
if (SELFTEST) {
  const doctored = tempDir("pi-hub-wn-doctored-");
  fs.cpSync(webRoot, doctored, { recursive: true });
  for (const patch of SELFTEST_PATCHES) {
    const file = path.join(doctored, patch.file);
    const src = fs.readFileSync(file, "utf8");
    if (!src.includes(patch.from)) {
      console.log(`FAIL selftest 注入失败（${patch.why}）：web/${patch.file} 里找不到目标源码`);
      process.exit(1);
    }
    fs.writeFileSync(file, src.replace(patch.from, patch.to));
  }
  webRoot = doctored;
}
// 明确指向源码目录：本地有 `web/dist` 时默认会托管它，测就会测到旧产物上（web-drafts 同款坑）。
process.env.PI_HUB_WEB_ROOT = webRoot;

// ---------------------------------------------------------------- 静态断言（对当前生效的那份源；selftest 里就是注入过旧形状的副本）
const WEB_SRC = {
  actions: fs.readFileSync(path.join(webRoot, "actions.js"), "utf8"),
  dirBrowser: fs.readFileSync(path.join(webRoot, "dir-browser.js"), "utf8"),
  sessions: ["sessions.js", "session-prefs.js"].map((file) => fs.readFileSync(path.join(webRoot, file), "utf8")).join("\n"),
  composer: fs.readFileSync(path.join(webRoot, "composer.js"), "utf8"),
  sessionModelMeta: fs.readFileSync(path.join(webRoot, "session-model-meta.js"), "utf8"),
  drawer: fs.readFileSync(path.join(webRoot, "drawer.js"), "utf8"),
  dialogs: fs.readFileSync(path.join(webRoot, "dialogs.js"), "utf8"),
  html: fs.readFileSync(path.join(webRoot, "index.html"), "utf8"),
  css: fs.readFileSync(path.join(webRoot, "style.css"), "utf8"),
};
for (const r of sourceChecks(WEB_SRC)) line(`[静态] ${r.name}`, r.ok, r.detail);

const freePort = () =>
  new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });

// ---------------------------------------------------------------- 页面侧探针
/* 以下函数全部 `.toString()` 后送进浏览器执行；只吃 JSON，只回 JSON 字符串。 */

/** 装夹具：关首次运行向导、给定已知 cwd 的会话、桩住 POST /v1/sessions、装点击记录器。 */
const pageSetup = async ({ cwd, sessionId, createId }) => {
  const panels = await import("/panels.js");
  panels.dismissFirstRun();
  const { state } = await import("/state.js");
  const dialogs = await import("/dialogs.js");
  dialogs.closeDrawer();
  state.session = { id: sessionId, cwd, name: "setup" };
  state.sessionId = sessionId;
  window.__stub = {
    delayMs: 0,
    id: createId,
    cwd,
    posts: 0,
    postTimes: [],
    postBodies: [],
    prompts: 0,
    promptBodies: [],
    defaults: { defaultModel: null, defaultThinkingLevel: null },
    defaultsWrites: [],
    workspaceGets: 0,
  };
  if (!window.__stubInstalled) {
    const realFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const raw = typeof input === "string" ? input : input && input.url ? input.url : String(input);
      let pathname = raw;
      try {
        pathname = new URL(raw, location.href).pathname;
      } catch {
        /* 保持原样 */
      }
      const method = String((init && init.method) || "GET").toUpperCase();
      const parseBody = () => {
        try {
          return init && typeof init.body === "string" ? JSON.parse(init.body) : null;
        } catch {
          return null;
        }
      };
      // 目录校验（GET /v1/workspace?path=）：可调延迟，用来观测 H1 的在飞态
      if (method === "GET" && pathname === "/v1/workspace") {
        const stub = window.__stub;
        stub.workspaceGets += 1;
        if (stub.delayMs) await new Promise((r) => setTimeout(r, stub.delayMs));
        return realFetch(input, init);
      }
      if (method === "GET" && pathname === "/v1/admin/diagnostics") return Response.json({ operator: true });
      if (method === "GET" && pathname === "/v1/models") {
        return Response.json({ models: ["model-x", "model-y"].map((id) => ({ provider: "prov", id })) });
      }
      if ((method === "GET" && pathname === "/v1/thinking") || (method === "POST" && pathname === "/v1/settings/session-defaults")) {
        const { defaults, defaultsWrites } = window.__stub;
        if (method === "POST") {
          const patch = parseBody();
          defaultsWrites.push(patch);
          Object.assign(defaults, patch);
        }
        return Response.json({ ...defaults, model: defaults.defaultModel ?? "prov/model-x",
          level: defaults.defaultThinkingLevel ?? "low", levels: ["off", "low", "high"] });
      }
      // 建服务端会话（惰性：只有首次发送才会走到这里）
      if (method === "POST" && pathname === "/v1/sessions") {
        const stub = window.__stub;
        stub.posts += 1;
        stub.postTimes.push(Math.round(performance.now()));
        const body = parseBody();
        stub.postBodies.push(body);
        if (stub.delayMs) await new Promise((r) => setTimeout(r, stub.delayMs));
        return new Response(JSON.stringify({ session: { id: stub.id, cwd: (body && body.cwd) || stub.cwd, name: null } }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      // 发消息（首次发送的 prompt）：记录次数与 body，不落到真服务端（不 spawn pi）
      if (method === "POST" && /^\/v1\/sessions\/[^/]+\/prompt$/.test(pathname)) {
        const stub = window.__stub;
        stub.prompts += 1;
        stub.promptBodies.push(parseBody());
        return new Response(JSON.stringify({ claimed: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return realFetch(input, init);
    };
    window.__stubInstalled = true;
  }
  window.__clicks = [];
  addEventListener(
    "click",
    (event) => {
      const t = event.target;
      window.__clicks.push({ id: t.id || "", cls: typeof t.className === "string" ? t.className : "", tag: t.tagName, t: Math.round(performance.now()) });
    },
    true,
  );
  return JSON.stringify({ ok: true, width: innerWidth, drawerHidden: document.getElementById("drawer").hidden });
};

/** 「用户此刻能看到 / 点得到的东西」的指纹：判首击到界面切换之间有没有反馈。 */
const pageSnapshot = async () => {
  const { state } = await import("/state.js");
  const $ = (id) => document.getElementById(id);
  const groupNew = document.querySelector(".group-new");
  const btn = $("btn-new");
  return JSON.stringify({
    at: Math.round(performance.now()),
    errorHidden: $("new-error").hidden,
    errorText: $("new-error").textContent,
    toastHidden: $("toast").hidden,
    formHidden: $("new-session").hidden,
    drawerHidden: $("drawer").hidden,
    scrimHidden: $("scrim").hidden,
    btnDisabled: btn.disabled,
    btnAriaBusy: btn.getAttribute("aria-busy"),
    railDisabled: $("btn-rail-new").disabled,
    bodyClass: document.body.className,
    groupNewOpacity: groupNew ? getComputedStyle(groupNew).opacity : null,
    title: $("session-title").textContent,
    titleAttr: $("session-title").title,
    stateSessionId: state.sessionId,
    draftKey: state.draftKey,
    pendingModel: state.pendingModel,
    sessionActionsHidden: $("session-actions").hidden,
    sessionRows: document.querySelectorAll("#session-list .session-item").length,
    stubPosts: window.__stub.posts,
    stubPostTimes: window.__stub.postTimes,
    stubWorkspaceGets: window.__stub.workspaceGets,
  });
};

/** 元素中心 + `elementFromPoint` 命中目标（H3 的 DOM 读数）。 */
const pageHitTest = (selector) => {
  const el = document.querySelector(selector);
  if (!el) return JSON.stringify({ ok: false, error: "找不到 " + selector });
  const rect = el.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  const chain = document.elementsFromPoint(x, y).slice(0, 4).map((n) => n.id || (typeof n.className === "string" ? n.className : n.tagName));
  const hit = document.elementFromPoint(x, y);
  const topbar = document.querySelector(".topbar").getBoundingClientRect();
  const scrim = document.getElementById("scrim").getBoundingClientRect();
  const drawer = document.getElementById("drawer").getBoundingClientRect();
  return JSON.stringify({
    ok: true,
    x: Math.round(x),
    y: Math.round(y),
    rect: { left: Math.round(rect.left), top: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) },
    hit: hit ? hit.id || (typeof hit.className === "string" ? hit.className : hit.tagName) : null,
    insideButton: Boolean(hit && (hit === el || el.contains(hit))),
    chain,
    topbarBottom: Math.round(topbar.bottom),
    scrimTop: Math.round(scrim.top),
    drawerRight: Math.round(drawer.right),
    drawerHidden: document.getElementById("drawer").hidden,
    scrimHidden: document.getElementById("scrim").hidden,
  });
};

/** 机制隔离探针：一颗自造按钮，在 pointerdown 与 pointerup 之间把节点换成克隆（等价 renderDrawer 的重建）。 */
const pageProbeButton = ({ id, replace }) => {
  document.getElementById("probe-wrap")?.remove();
  const wrap = document.createElement("div");
  wrap.id = "probe-wrap";
  wrap.style.cssText = "position:fixed;left:24px;top:180px;z-index:9999";
  const make = () => {
    const btn = document.createElement("button");
    btn.id = id;
    btn.type = "button";
    btn.textContent = "probe";
    btn.style.cssText = "width:140px;height:44px";
    btn.addEventListener("click", () => {
      window.__probeClicks = (window.__probeClicks || 0) + 1;
    });
    return btn;
  };
  const first = make();
  wrap.append(first);
  document.body.append(wrap);
  window.__probeClicks = 0;
  window.__probeFirst = first;
  const rect = first.getBoundingClientRect();
  return JSON.stringify({ ok: true, x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2), replace });
};

const pageProbeReplace = () => {
  const old = window.__probeFirst;
  const fresh = old.cloneNode(true);
  fresh.addEventListener("click", () => {
    window.__probeClicks = (window.__probeClicks || 0) + 1;
  });
  old.replaceWith(fresh);
  window.__probeFirst = fresh;
  return JSON.stringify({ replaced: true, staleInDoc: document.contains(old) });
};

const pageReadProbe = () => JSON.stringify({ clicks: window.__probeClicks || 0 });

/** 记下第一颗分组 ＋ 的节点身份，供「重建把它换掉了」取证。 */
const pageGrabGroupButton = () => {
  const btn = document.querySelector(".group-new");
  if (!btn) return JSON.stringify({ ok: false });
  window.__groupBtn = btn;
  const rect = btn.getBoundingClientRect();
  return JSON.stringify({ ok: true, cwd: btn.dataset.cwd || "", x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) });
};

/** 请求一次重建（等价「用户刚按下去时 loadSessions/SSE 落地的那次」），返回节点是否被换掉。 */
const pageGroupButtonIdentity = async () => {
  const drawer = await import("/drawer.js");
  const before = window.__groupBtn;
  drawer.renderDrawer();
  const now = document.querySelector(".group-new");
  return JSON.stringify({ sameNode: now === before, staleInDoc: document.contains(before) });
};

const pageOpenDrawer = async () => {
  const dialogs = await import("/dialogs.js");
  dialogs.openDrawer();
  // openDrawer 会 loadSessions()（异步）⇒ 等它把抽屉重建完，再测「之后」的点击
  const t0 = performance.now();
  const first = document.querySelector(".group-new");
  let replaced = false;
  while (performance.now() - t0 < 4000) {
    await new Promise((r) => setTimeout(r, 25));
    const now = document.querySelector(".group-new");
    if ((first && now !== first) || (!first && now)) {
      replaced = true;
      break;
    }
  }
  // 列表可先于薄壳入场动画重建；等抽屉停稳再取按钮中心做真实命中测试。
  const drawer = document.getElementById("drawer");
  await Promise.all(drawer.getAnimations().map((animation) => animation.finished));
  return JSON.stringify({
    replaced,
    elapsedMs: Math.round(performance.now() - t0),
    groups: document.querySelectorAll(".group-new").length,
    drawerHidden: document.getElementById("drawer").hidden,
    scrimHidden: document.getElementById("scrim").hidden,
  });
};

/** 现实世界的重建来源：`user_message` 事件 → `noteCurrentRead()` 的 400ms 定时器 → renderDrawer()。 */
const pageMessageRebuildWindow = async ({ sessionId, cwd }) => {
  const app = await import("/app.js");
  const { state } = await import("/state.js");
  // 新会话草稿没有 sessionId（noteCurrentRead 会早退）；本探针测「会话运行时的重建窗口」，先摆回一条会话
  if (!state.sessionId) {
    state.sessionId = sessionId;
    state.session = { id: sessionId, cwd };
  }
  const first = document.querySelector(".group-new");
  const t0 = performance.now();
  app.handleEvent({ type: "user_message", text: "probe", ts: new Date().toISOString() });
  let at = null;
  while (performance.now() - t0 < 2500) {
    await new Promise((r) => setTimeout(r, 10));
    const now = document.querySelector(".group-new");
    if (first && now !== first) {
      at = Math.round(performance.now() - t0);
      break;
    }
  }
  return JSON.stringify({ rebuildAtMs: at, groups: document.querySelectorAll(".group-new").length });
};

// ---------------------------------------------------------------- BiDi 驱动
async function openPage(url, viewport, shell = false) {
  const profile = tempDir("pi-hub-wn-profile-");
  fs.writeFileSync(
    path.join(profile, "user.js"),
    [
      'user_pref("browser.shell.checkDefaultBrowser", false);',
      'user_pref("toolkit.telemetry.enabled", false);',
      'user_pref("network.proxy.type", 0);',
      'user_pref("browser.startup.page", 0);',
      // suite-decouple-ui-i18n-r1：UI 文案已迁键表，默认 follow 取系统语言；本文件断言的是 zh-CN 基准文案，
      // 故与 test/web-render.mjs 同口径把浏览器系统语言钉成 zh-CN（en 档行为另由 web-render 的 LOCALE 场景验）。
      'user_pref("intl.accept_languages", "zh-CN");',
    ].join("\n") + "\n",
  );
  const port = await freePort();
  const ff = spawn(FIREFOX, ["-headless", "-no-remote", "-profile", profile, "--remote-debugging-port", String(port)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const out = [];
  const kill = () => {
    try {
      if (ff.exitCode === null) ff.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  };
  try {
    let wsUrl = null;
    const sniff = (data) => {
      out.push(data.toString().trim().split("\n").slice(-1)[0]);
      const m = data.toString().match(/ws:\/\/\S+/);
      if (m && !wsUrl) wsUrl = m[0];
    };
    ff.stdout.on("data", sniff);
    ff.stderr.on("data", sniff);
    const started = Date.now();
    while (!wsUrl && Date.now() - started < 15000) {
      await new Promise((r) => setTimeout(r, 150));
      if (ff.exitCode !== null) throw new Error(`firefox 提前退出（code ${ff.exitCode}）：${out.join(" / ").slice(-300)}`);
    }
    if (!wsUrl) throw new Error("firefox 没有暴露 BiDi 端点");

    const ws = new WebSocket(`${wsUrl}/session`);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", () => reject(new Error(`BiDi WebSocket 连接失败：${wsUrl}`)), { once: true });
    });
    let nextId = 1;
    const pending = new Map();
    ws.addEventListener("message", (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      const p = msg.id && pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.type === "success") p.resolve(msg.result);
      else p.reject(new Error(`${p.method} 失败：${JSON.stringify(msg.error ?? msg).slice(0, 300)}`));
    });
    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => reject(new Error(`等待 ${method} 超时`)), EVAL_TIMEOUT_MS);
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
          method,
        });
        ws.send(JSON.stringify({ id, method, params }));
      });

    await send("session.new", { capabilities: {} });
    await send("script.addPreloadScript", {
      functionDeclaration: `() => {
        window.__errs = [];
        ${shell ? "window.PiHubNative = {};" : ""}
        addEventListener("error", (e) => window.__errs.push("ERR " + e.message + " @ " + (e.filename || "") + ":" + e.lineno));
        addEventListener("unhandledrejection", (e) => window.__errs.push("REJ " + (e.reason && e.reason.stack ? e.reason.stack : String(e.reason))));
      }`,
    });
    const tree = await send("browsingContext.getTree", {});
    const context = tree.contexts[0].context;
    if (viewport) await send("browsingContext.setViewport", { context, viewport });
    const evaluate = async (expression, awaitPromise = true) => {
      const res = await send("script.evaluate", {
        expression,
        target: { context },
        awaitPromise,
        resultOwnership: "none",
      });
      if (res?.type === "exception") throw new Error(`页面异常：${JSON.stringify(res.exceptionDetails).slice(0, 400)}`);
      const value = res?.result?.value;
      return value === undefined ? null : value;
    };
    const call = async (fn, arg) => {
      const expression = arg === undefined ? `(${fn.toString()})()` : `(${fn.toString()})(${JSON.stringify(arg)})`;
      const raw = await evaluate(expression);
      if (!raw) throw new Error(`页面探针没有返回：${fn.name}`);
      return JSON.parse(raw);
    };
    /** 真鼠标（trusted pointer events）：BiDi input.performActions。 */
    const pointer = async (actions) => send("input.performActions", { context, actions: [{ type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions }] });
    const clickAt = async (x, y) => {
      await pointer([
        { type: "pointerMove", x: Math.round(x), y: Math.round(y), origin: "viewport" },
        { type: "pointerDown", button: 0 },
        { type: "pointerUp", button: 0 },
      ]);
    };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const errs = () => evaluate("JSON.stringify(window.__errs || [])").then((s) => JSON.parse(s));

    await send("browsingContext.navigate", { context, url, wait: "complete" });
    await sleep(3500);
    // 浏览器要活到整段探针跑完：只有出错才在这里杀，正常路径由调用方 close()
    return {
      evaluate,
      call,
      pointer,
      clickAt,
      sleep,
      errs,
      close: () => {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        kill();
      },
      /** 多语句页面脚本（BiDi 只吃表达式，这里包成 IIFE）。 */
      run: (body) => evaluate(`(async () => { ${body} })()`),
    };
  } catch (err) {
    kill();
    throw err;
  }
}

if (!fs.existsSync(FIREFOX)) {
  console.log(`SKIP web-new-session 浏览器部分 — 找不到 ${FIREFOX}（装 firefox 或设 PI_FIREFOX_BIN）；静态断言见上`);
  process.exit(failures ? 1 : 77);
}

const { createHubServer } = await import("../src/server.mjs");
const hub = createHubServer({});
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}/`;

const pages = [];
// 首次启动尚未选中会话，不能先用 pageSetup 填 sessionId 掩盖缺陷。原生桥先于 CSS 垫片到场。
async function checkWelcomeSlot(p, shell) {
  const view = JSON.parse(await p.run(`
    const { state } = await import("/state.js");
    const slot = document.getElementById("live-slot");
    const gets = performance.getEntriesByName(new URL("/v1/settings", location.href).href).length;
    return JSON.stringify({ welcome: !state.sessionId && !document.getElementById("drawer").hidden,
      gets, visible: slot.getClientRects().length > 0, text: slot.textContent });
  `));
  line(shell ? "[SHELL] 欢迎抽屉首次显示活跃数和上限" : "[WEB] 欢迎抽屉仍不请求或显示活跃数",
    view.welcome && (shell ? view.gets === 1 && view.visible && view.text === "0/7" : !view.gets && !view.visible), JSON.stringify(view));
  if (!shell) return;
  // 首屏检查后再模拟上限与 live 帧。夹具的 Hub 没有活进程，显式刷新应收敛到 0。
  const live = await p.call(async ({ id, cwd }) => {
    const { applyLiveStreamFrame: push, refreshSessionList } = await import("/sessions.js");
    const { applyLiveLimit } = await import("/panels.js");
    const slot = document.getElementById("live-slot");
    const read = () => {
      const text = slot.textContent;
      return !slot.hidden && slot.title.includes(text) && slot.getAttribute("aria-label")?.includes(text)
        && slot.classList.contains("full") === (text === "1/1") ? text : "inconsistent";
    };
    const settings = { effective: { value: 1, source: "env" }, live: { count: 0 } };
    const row = { type: "session_live", id, cwd, live: true, status: "idle" };
    applyLiveLimit(settings);
    push(row);
    push(row);
    const opened = read();
    applyLiveLimit(settings); // 在途设置旧响应不得覆盖刚刚收到的增量
    const afterSettings = read();
    push({ ...row, live: false });
    const closed = read();
    push({ type: "live_sessions", sessions: [row, row] });
    const reconnected = read();
    await refreshSessionList();
    const refreshed = read();
    const gets = performance.getEntriesByName(new URL("/v1/settings", location.href).href).length;
    return JSON.stringify({ opened, afterSettings, closed, reconnected, refreshed, gets });
  }, { id: SID_A1, cwd: WS_A });
  line("[SHELL] 欢迎抽屉计数跟随增量、重连与刷新，不按帧取设置",
    live.opened === "1/1" && live.afterSettings === "1/1" && live.closed === "0/1" &&
      live.reconnected === "1/1" && live.refreshed === "0/1" && live.gets === view.gets, JSON.stringify(live));
}
/** 每段探针用干净页面：同一份夹具（已知 cwd 的会话 + POST 桩 + 点击记录器）。 */
async function probePage(width, shell = false) {
  const p = await openPage(base, { width, height: 800 }, shell);
  pages.push(p);
  await checkWelcomeSlot(p, shell);
  const setup = await p.call(pageSetup, { cwd: WS_A, sessionId: shell ? SID_A2 : SID_A1, createId: NEW_ID });
  const loaded = await p.run(
    'const st = (await import("/state.js")).state; return JSON.stringify({ drawerHidden: document.getElementById("drawer").hidden, sessionId: st.sessionId });',
  );
  return { p, setup, loaded: JSON.parse(loaded) };
}

let wide = null;
try {
  wide = await probePage(1280);
} catch (err) {
  console.log(`SKIP web-new-session 浏览器部分 — Firefox 起不来/驱动失败：${err.message}`);
  try {
    await hub.close?.();
  } catch {
    /* ignore */
  }
  process.exit(failures ? 1 : 77);
}
const pg = wide.p;
const resetStub = (delayMs) =>
  pg.run(
    `window.__stub.delayMs = ${delayMs}; window.__stub.posts = 0; window.__stub.postTimes = []; window.__stub.postBodies = []; window.__stub.prompts = 0; window.__stub.promptBodies = []; window.__stub.workspaceGets = 0; window.__clicks = []; return 1;`,
  );
const snapshot = async (p = pg) => JSON.parse(await p.evaluate(`(${pageSnapshot.toString()})()`));
/** 等在飞态收回（`finally` 里的 setCreateBusy(false)）：目录校验返回并切到草稿后才会走到它。 */
const waitIdle = async (ms = 4000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const s = await snapshot();
    if (!s.btnDisabled) return s;
    await pg.sleep(50);
  }
  return snapshot();
};
const hitTest = async (selector, p = pg) => JSON.parse(await p.evaluate(`(${pageHitTest.toString()})(${JSON.stringify(selector)})`));
const clickEventsOn = async (id, p = pg) => {
  const clicks = JSON.parse(await p.evaluate("JSON.stringify(window.__clicks || [])"));
  return clicks.filter((c) => c.id === id).length;
};

// ---------------- H1：首击就有可见在飞态（在飞 = 目录校验），第二击不重复，且点 ＋ 不建服务端会话
const h1 = await (async () => {
  await resetStub(700);
  const before = await snapshot();
  const geo = await hitTest("#btn-new");
  await pg.clickAt(geo.x, geo.y); // 第 1 击
  await pg.sleep(150);
  const mid = await snapshot(); // 目录校验还在飞：这就是用户此刻看到的东西
  await pg.clickAt(geo.x, geo.y); // 第 2 击（落在 disabled 按钮上 ⇒ 浏览器不派发 click）
  await pg.sleep(140);
  const afterSecond = await snapshot();
  // 轮询「界面真的切到该工作区草稿」的那一刻
  let visibleAt = null;
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const s = await snapshot();
    if (s.stateSessionId === null && s.draftKey === `n:${WS_A}`) {
      visibleAt = s.at;
      break;
    }
    await pg.sleep(50);
  }
  const settled = await waitIdle();
  const keys = ["errorHidden", "errorText", "toastHidden", "formHidden", "btnDisabled", "btnAriaBusy", "bodyClass", "groupNewOpacity", "title", "stateSessionId", "draftKey"];
  const diff = keys.filter((k) => mid[k] !== afterSecond[k]).map((k) => `${k}: ${JSON.stringify(mid[k])} → ${JSON.stringify(afterSecond[k])}`);
  return { geo, before, mid, afterSecond, settled, diff, visibleAt, posts: settled.stubPosts, clicks: await clickEventsOn("btn-new") };
})();

line(
  "[H1] 首击后 150ms 就看得见在飞态（＋ disabled + aria-busy + body.creating-session + 分组 ＋ 变灰）且不 POST 建会话",
  h1.mid.btnDisabled === true &&
    h1.mid.btnAriaBusy === "true" &&
    h1.mid.bodyClass.includes("creating-session") &&
    Number(h1.mid.groupNewOpacity) < 1 &&
    h1.mid.stubWorkspaceGets === 1 &&
    h1.mid.stubPosts === 0,
  `+150ms：workspaceGets=${h1.mid.stubWorkspaceGets} posts=${h1.mid.stubPosts} disabled=${h1.mid.btnDisabled} aria-busy=${JSON.stringify(h1.mid.btnAriaBusy)} body=${JSON.stringify(h1.mid.bodyClass)} groupNewOpacity=${h1.mid.groupNewOpacity}`,
);
line(
  "[H1] 在飞时第二次点击打不出第二个请求（防连点守卫仍在）",
  h1.posts === 0 && h1.settled.stubWorkspaceGets === 1,
  `两次点击共 workspaceGets=${h1.settled.stubWorkspaceGets} posts=${h1.posts}（POST 时刻 ${JSON.stringify(h1.settled.stubPostTimes)}）`,
);
line(
  "[H1] 第 2 击落在 disabled 按钮上 ⇒ 浏览器不派发 click（不再走静默 return）",
  h1.clicks === 1,
  `#btn-new 收到 click ${h1.clicks} 次；第 2 击前后 UI 差异=${h1.diff.length ? h1.diff.join("；") : "无"}`,
);
line(
  "[H1] 请求落定后收回在飞态（按钮可点、body 标记摘掉）",
  h1.settled.btnDisabled === false && h1.settled.btnAriaBusy === null && !h1.settled.bodyClass.includes("creating-session") && h1.settled.railDisabled === false,
  `落定：disabled=${h1.settled.btnDisabled} aria-busy=${JSON.stringify(h1.settled.btnAriaBusy)} body=${JSON.stringify(h1.settled.bodyClass)}`,
);

line(
  "[LAZY] 点 ＋ 后是本地草稿窗口：sessionId=null / 草稿键 n:<cwd> / 标题=当前工作区名（hover 全路径，不是 pi hub） / #session-actions hidden",
  h1.settled.stateSessionId === null &&
    h1.settled.draftKey === `n:${WS_A}` &&
    h1.settled.title === path.basename(WS_A) &&
    h1.settled.titleAttr === WS_A &&
    h1.settled.sessionActionsHidden === true,
  `sessionId=${h1.settled.stateSessionId} draftKey=${JSON.stringify(h1.settled.draftKey)} title=${JSON.stringify(h1.settled.title)} titleAttr=${JSON.stringify(h1.settled.titleAttr)} sessionActionsHidden=${h1.settled.sessionActionsHidden}`,
);
line(
  "[LAZY] 点 ＋ 不 POST /v1/sessions、不新增侧栏会话行（0 次 POST / 侧栏行数不变）",
  h1.settled.stubPosts === 0 && h1.settled.sessionRows === h1.before.sessionRows && h1.visibleAt !== null,
  `posts=${h1.settled.stubPosts} 侧栏行 ${h1.before.sessionRows} → ${h1.settled.sessionRows} 切到草稿耗时=${h1.visibleAt ? h1.visibleAt - h1.before.at : "?"}ms`,
);

// 补一刀：落定之后再点两次（= 用户真的按了两次 ＋）⇒ 仍然 0 次 POST、不新增侧栏行、草稿键仍是 n:<cwd>
{
  await resetStub(0);
  const beforeRows = h1.settled.sessionRows;
  await pg.clickAt(h1.geo.x, h1.geo.y);
  await pg.sleep(250);
  const idle = await waitIdle();
  await pg.clickAt(h1.geo.x, h1.geo.y);
  await pg.sleep(250);
  const sn = await waitIdle();
  line(
    "[LAZY] 重复点 ＋ 多次：仍 0 次 POST /v1/sessions、不新增侧栏行、草稿键保持 n:<cwd>",
    idle.btnDisabled === false &&
      sn.stubPosts === 0 &&
      sn.stubWorkspaceGets === 2 &&
      sn.sessionRows === beforeRows &&
      sn.draftKey === `n:${WS_A}` &&
      sn.stateSessionId === null,
    `两次点击：workspaceGets=${sn.stubWorkspaceGets} posts=${sn.stubPosts} 侧栏行=${sn.sessionRows} draftKey=${JSON.stringify(sn.draftKey)}`,
  );
}

// ---------------- H2 机制隔离：节点在 pointerdown↔pointerup 之间被换掉时浏览器不派发 click
async function probeH2Mechanism(replace) {
  const geo = await pg.call(pageProbeButton, { id: replace ? "probe-replaced" : "probe-stable", replace });
  await pg.pointer([
    { type: "pointerMove", x: geo.x, y: geo.y, origin: "viewport" },
    { type: "pointerDown", button: 0 },
  ]);
  const repl = replace ? await pg.call(pageProbeReplace) : null;
  await pg.pointer([{ type: "pointerUp", button: 0 }]);
  await pg.sleep(100);
  const read = await pg.call(pageReadProbe);
  await pg.run('document.getElementById("probe-wrap")?.remove(); return 1;');
  return { clicks: read.clicks, repl };
}
const h2Stable = await probeH2Mechanism(false);
const h2Replaced = await probeH2Mechanism(true);
line("[H2] 机制对照：down→up 之间不换节点 ⇒ click 正常派发", h2Stable.clicks === 1, `clicks=${h2Stable.clicks}`);
info(
  "[H2] 浏览器事实（修法的依据）：down→up 之间把按下目标摘出文档 ⇒ click 一次都不派发（委托也收不到）",
  `稳定=${h2Stable.clicks} 次 / 换节点=${h2Replaced.clicks} 次 ⇒ 只改「谁听 click」不够，还必须「按住期间别重建」`,
);

// ---------------- H2 真抽屉：用户刚按下去时落地的那次重建
await resetStub(0);
const drawerOpen = await pg.call(pageOpenDrawer);
await pg.sleep(200);
const grab = await pg.call(pageGrabGroupButton);
const h2Real = { groupClicks: null, posts: null, identity: null };
if (grab.ok) {
  await pg.pointer([
    { type: "pointerMove", x: grab.x, y: grab.y, origin: "viewport" },
    { type: "pointerDown", button: 0 },
  ]);
  // 等价于「用户刚点下去时 loadSessions/SSE 落地触发的那次重建」
  const identity = await pg.call(pageGroupButtonIdentity);
  await pg.pointer([{ type: "pointerUp", button: 0 }]);
  await pg.sleep(500);
  const sn = await waitIdle();
  Object.assign(h2Real, { identity, groupClicks: await (async () => {
    const clicks = JSON.parse(await pg.evaluate("JSON.stringify(window.__clicks || [])"));
    return clicks.filter((c) => c.cls.includes("group-new")).length;
  })(), posts: sn.stubPosts });
  line(
    "[H2] 真抽屉：pointerdown 后一次 renderDrawer() ⇒ 分组 ＋ 的 click 照常到达并切到该组草稿（0 次 POST）",
    h2Real.groupClicks === 1 && sn.stubPosts === 0 && sn.stubWorkspaceGets === 1 && sn.draftKey === `n:${grab.cwd}` && sn.stateSessionId === null,
    `group-new 收到 click=${h2Real.groupClicks}，posts=${sn.stubPosts} workspaceGets=${sn.stubWorkspaceGets} draftKey=${JSON.stringify(sn.draftKey)}（期望 n:${grab.cwd}）；按住期间节点没被换掉（sameNode=${identity.sameNode}），抬起后补画`,
  );
} else {
  line("[H2] 真抽屉探针（抽屉里没有分组 ＋，跳过）", true, "本机夹具异常");
}

// ---------------- L1：抽屉底部「新建会话」表单提交：校验目录 → 本地草稿（0 次 POST），目录不存在照旧报错
const badDir = path.join(tmp, "no-such-workspace");
const formOk = JSON.parse(
  await pg.run(`
    const actions = await import("/actions.js");
    const { state } = await import("/state.js");
    actions.setNewSessionOpen(true, ${JSON.stringify(WS_B)});
    const form = document.getElementById("new-session");
    document.getElementById("new-cwd").value = ${JSON.stringify(WS_B)};
    const hasNewModel = Boolean(document.getElementById("new-model"));
    window.__stub.posts = 0; window.__stub.workspaceGets = 0; window.__stub.postBodies = [];
    const beforeRows = document.querySelectorAll("#session-list .session-item").length;
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    const t0 = performance.now();
    while (performance.now() - t0 < 4000) {
      if (state.draftKey === "n:" + ${JSON.stringify(WS_B)} && state.sessionId === null && form.hidden) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    return JSON.stringify({
      draftKey: state.draftKey,
      sessionId: state.sessionId,
      pendingModel: state.pendingModel,
      posts: window.__stub.posts,
      workspaceGets: window.__stub.workspaceGets,
      formHidden: form.hidden,
      beforeRows,
      afterRows: document.querySelectorAll("#session-list .session-item").length,
      errorHidden: document.getElementById("new-error").hidden,
      sessionActionsHidden: document.getElementById("session-actions").hidden,
      title: document.getElementById("session-title").textContent,
      titleAttr: document.getElementById("session-title").title,
      hasNewModel,
    });
  `),
);
line(
  "[LAZY] 表单提交（指定工作区）：只校验目录 → 本地草稿 n:<cwd>，0 次 POST /v1/sessions、不新增侧栏行",
  formOk.posts === 0 &&
    formOk.workspaceGets === 1 &&
    formOk.draftKey === `n:${WS_B}` &&
    formOk.sessionId === null &&
    formOk.formHidden === true &&
    formOk.afterRows === formOk.beforeRows &&
    formOk.errorHidden === true &&
    formOk.sessionActionsHidden === true &&
    formOk.title === path.basename(WS_B) &&
    formOk.titleAttr === WS_B,
  JSON.stringify(formOk),
);
line(
  "[LAZY] 新建会话/工作区表单不再有重复模型选择（#new-model 已移除；模型只走输入栏）",
  formOk.hasNewModel === false && formOk.pendingModel === "",
  `hasNewModel=${formOk.hasNewModel} pendingModel=${JSON.stringify(formOk.pendingModel)}`,
);

const formBad = JSON.parse(
  await pg.run(`
    const actions = await import("/actions.js");
    const { state } = await import("/state.js");
    actions.setNewSessionOpen(true, ${JSON.stringify(badDir)});
    const form = document.getElementById("new-session");
    document.getElementById("new-cwd").value = ${JSON.stringify(badDir)};
    window.__stub.posts = 0; window.__stub.workspaceGets = 0;
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    const t0 = performance.now();
    while (performance.now() - t0 < 4000) {
      if (!document.getElementById("new-error").hidden) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    return JSON.stringify({
      draftKey: state.draftKey,
      sessionId: state.sessionId,
      pendingModel: state.pendingModel,
      posts: window.__stub.posts,
      errorHidden: document.getElementById("new-error").hidden,
      errorText: document.getElementById("new-error").textContent,
    });
  `),
);
line(
  "[LAZY] 目录不存在/非目录照旧报错：不切草稿、不 POST、不改 pendingModel",
  formBad.errorHidden === false &&
    /不是目录/.test(formBad.errorText) &&
    formBad.posts === 0 &&
    formBad.draftKey === `n:${WS_B}` &&
    formBad.sessionId === null &&
    formBad.pendingModel === "",
  JSON.stringify(formBad),
);
// 关闭表单，别影响后面的发送测试
await pg.run('(await import("/actions.js")).setNewSessionOpen(false); return 1;');

// 设置面板实际绑定：只写改动项，重新打开读回；不创建会话，也不把默认值当作草稿临时选择。
const panelPrefs = JSON.parse(
  await pg.run(`
    const { state } = await import("/state.js");
    const $ = (id) => document.getElementById(id);
    const model = $("settings-default-model");
    const level = $("settings-default-level");
    const settled = async () => {
      const until = performance.now() + 3000;
      while ((model.disabled || level.disabled) && performance.now() < until) await new Promise((r) => setTimeout(r, 20));
    };
    $("btn-settings").click();
    await settled();
    const visible = model.getClientRects().length > 0 && level.getClientRects().length > 0;
    for (const [select, value] of [[model, "prov/model-y"], [level, "high"]]) {
      select.value = value;
      select.dispatchEvent(new Event("change"));
      await settled();
    }
    $("settings-close").click();
    $("btn-settings").click();
    await settled();
    const saved = [model.value, level.value];
    $("settings-close").click();
    return JSON.stringify({ visible, saved, writes: window.__stub.defaultsWrites, posts: window.__stub.posts,
      draft: [state.pendingModel, state.pendingLevel], effective: [state.defaultModel, state.defaultLevel] });
  `),
);
line(
  "[LAZY] 设置分别保存默认模型和强度，重开读回，草稿不受影响",
  panelPrefs.visible && panelPrefs.posts === 0 && panelPrefs.draft.every((v) => v === "") &&
    JSON.stringify(panelPrefs.writes) === '[{"defaultModel":"prov/model-y"},{"defaultThinkingLevel":"high"}]' &&
    [panelPrefs.saved, panelPrefs.effective].every(([model, level]) => model === "prov/model-y" && level === "high"),
  JSON.stringify(panelPrefs),
);

// ---------------- L2：草稿里发第一条消息 → 恰好 1 次 POST /v1/sessions（带草稿 cwd + 临时模型/档位）+ 1 次 prompt
const modelPicked = JSON.parse(
  await pg.run(`
    const { state } = await import("/state.js");
    const select = document.getElementById("model-select");
    select.value = "prov/model-x";
    select.dispatchEvent(new Event("change"));
    const thinking = document.getElementById("thinking-select");
    thinking.value = "off";
    thinking.dispatchEvent(new Event("change"));
    await new Promise((r) => setTimeout(r, 50));
    return JSON.stringify({ pendingModel: state.pendingModel, sessionId: state.sessionId });
  `),
);
line(
  "[LAZY] 无会话时 #model-select change 记 pendingModel（不丢选择）",
  modelPicked.sessionId === null && modelPicked.pendingModel === "prov/model-x",
  `pendingModel=${JSON.stringify(modelPicked.pendingModel)} sessionId=${modelPicked.sessionId}`,
);

const firstSend = JSON.parse(
  await pg.run(`
    const composer = await import("/composer.js");
    const { state } = await import("/state.js");
    const input = document.getElementById("prompt");
    input.value = "草稿里的第一句";
    input.dispatchEvent(new Event("input"));
    // 回归：localStorage 的 pihub.cwd 停在别的工作区（配额满静默失败/另一标签页覆盖）时，
    // 预览是 WS_B 草稿的新会话必须仍按本标签页草稿键 n:<WS_B> 建会话，不得落回旧工作区。
    try { localStorage.setItem("pihub.cwd", ${JSON.stringify(WS_A)}); } catch {}
    window.__stub.posts = 0; window.__stub.postBodies = []; window.__stub.postTimes = [];
    window.__stub.prompts = 0; window.__stub.promptBodies = [];
    await composer.send();
    await new Promise((r) => setTimeout(r, 300));
    return JSON.stringify({
      posts: window.__stub.posts,
      postBodies: window.__stub.postBodies,
      prompts: window.__stub.prompts,
      promptBodies: window.__stub.promptBodies,
      sessionId: state.sessionId,
      draftKey: state.draftKey,
      pendingModel: state.pendingModel,
      inputValue: input.value,
    });
  `),
);
line(
  "[LAZY] 草稿里发第一条（pihub.cwd 被别的工作区污染）：仍按草稿键 cwd 建 1 次会话 + 1 次 prompt",
  firstSend.posts === 1 &&
    firstSend.postBodies?.[0]?.cwd === WS_B &&
    firstSend.postBodies?.[0]?.model === "prov/model-x" &&
    firstSend.postBodies?.[0]?.thinkingLevel === "off" &&
    firstSend.prompts === 1 &&
    firstSend.promptBodies?.[0]?.text === "草稿里的第一句" &&
    firstSend.pendingModel === "",
  `posts=${firstSend.posts} body=${JSON.stringify(firstSend.postBodies?.[0])} prompts=${firstSend.prompts} pendingModel=${JSON.stringify(firstSend.pendingModel)}`,
);
line(
  "[H4/L2] 首次发送建出会话后 openSession 立即生效（state.sessionId / 草稿键归到会话 id / 输入框清空）",
  firstSend.sessionId === NEW_ID && firstSend.draftKey === NEW_ID && firstSend.inputValue === "",
  `sessionId=${firstSend.sessionId} draftKey=${JSON.stringify(firstSend.draftKey)} inputValue=${JSON.stringify(firstSend.inputValue)}`,
);

const secondSend = JSON.parse(
  await pg.run(`
    const composer = await import("/composer.js");
    const { state } = await import("/state.js");
    const input = document.getElementById("prompt");
    input.value = "第二条消息";
    input.dispatchEvent(new Event("input"));
    window.__stub.posts = 0; window.__stub.prompts = 0; window.__stub.promptBodies = [];
    await composer.send();
    await new Promise((r) => setTimeout(r, 200));
    return JSON.stringify({
      posts: window.__stub.posts,
      prompts: window.__stub.prompts,
      promptBodies: window.__stub.promptBodies,
      sessionId: state.sessionId,
    });
  `),
);
line(
  "[LAZY] 已建会话后继续发送：不再 POST /v1/sessions，照常 1 次 prompt（之后正常）",
  secondSend.posts === 0 && secondSend.prompts === 1 && secondSend.promptBodies?.[0]?.text === "第二条消息" && secondSend.sessionId === NEW_ID,
  `posts=${secondSend.posts} prompts=${secondSend.prompts} sessionId=${secondSend.sessionId}`,
);

// ---------------- H2 机制：会话运行时的重建窗口（message → 400ms 定时器 → renderDrawer）
const msgWindow = JSON.parse(
  await pg.evaluate(`(${pageMessageRebuildWindow.toString()})(${JSON.stringify({ sessionId: SID_A1, cwd: WS_A })})`),
);
line(
  "[H2] 会话运行时的重建窗口仍在，但它落在按住期间就会顺延到抬起之后（不再吞掉这一击）",
  msgWindow.rebuildAtMs !== null && msgWindow.rebuildAtMs > 200 && msgWindow.rebuildAtMs < 900 && msgWindow.groups > 0,
  `user_message → renderDrawer 实测 +${msgWindow.rebuildAtMs}ms（sessions.js#noteCurrentRead 的 400ms 定时器），分组 ＋ 仍在（${msgWindow.groups} 个）`,
);

// ---------------- H3：窄屏抽屉开着时顶栏 ＋ 的命中目标与请求次数
async function probeH3(width) {
  const { p } = await probePage(width);
  const opened = await p.call(pageOpenDrawer);
  await p.sleep(300);
  const before = JSON.parse(await p.evaluate(`(${pageSnapshot.toString()})()`));
  const hit = JSON.parse(await p.evaluate(`(${pageHitTest.toString()})("#btn-new")`));
  await p.run("window.__stub.posts = 0; window.__stub.postTimes = []; window.__stub.workspaceGets = 0; return 1;");
  await p.clickAt(hit.x, hit.y); // 点 ＋ 的中心点，一 次
  await p.sleep(800);
  const after = JSON.parse(await p.evaluate(`(${pageSnapshot.toString()})()`));
  // 遮罩的其余区域：点一下仍然关抽屉（标准交互不许坏）
  await p.run('(await import("/dialogs.js")).openDrawer(); return 1;');
  await p.sleep(700);
  await p.run("window.__stub.posts = 0; return 1;");
  const scrimPoint = { x: width - 20, y: 500 };
  await p.clickAt(scrimPoint.x, scrimPoint.y);
  await p.sleep(300);
  const afterScrim = JSON.parse(await p.evaluate(`(${pageSnapshot.toString()})()`));
  return { p, width, opened, hit, before, after, afterScrim };
}
const h3 = [];
for (const width of [393, 430]) h3.push(await probeH3(width));

for (const x of h3) {
  line(
    `[H3] ${x.width}px：抽屉开着时 elementFromPoint 命中 ＋ 自己（不再被 #scrim / 排序键盖住）`,
    x.hit.insideButton === true,
    `命中 ${x.hit.hit}（链 ${x.hit.chain.join(">")}）；＋ 中心=(${x.hit.x},${x.hit.y}) 顶栏下沿=${x.hit.topbarBottom} 遮罩顶=${x.hit.scrimTop} 抽屉右沿=${x.hit.drawerRight}`,
  );
  line(
    `[H3] ${x.width}px：点一下 ＋ 切到该工作区草稿（0 次 POST /v1/sessions、不新增侧栏行）`,
    x.after.stubPosts === 0 && x.after.draftKey === `n:${WS_A}` && x.after.stateSessionId === null && x.after.sessionRows === x.before.sessionRows,
    `posts=${x.after.stubPosts} draftKey=${JSON.stringify(x.after.draftKey)} 侧栏行 ${x.before.sessionRows} → ${x.after.sessionRows}（时刻 ${JSON.stringify(x.after.stubPostTimes)}）`,
  );
  line(
    `[H3] ${x.width}px：遮罩其余区域点一下照旧关抽屉（标准交互没坏）`,
    x.afterScrim.drawerHidden === true && x.afterScrim.stubPosts === 0,
    `点 (${x.width - 20},500)：drawerHidden=${x.afterScrim.drawerHidden} posts=${x.afterScrim.stubPosts}`,
  );
}

// FIX-B：薄壳窄屏、真实目录与请求计数，不能靠按钮存在或手调回调判绿。
async function probeShellDraft(p) {
  const check = (name, ok, detail) => line("[SHELL] " + name, ok, detail);
  const click = async (selector) => {
    const hit = await hitTest(selector, p);
    if (!hit.insideButton) throw new Error(selector + " 未命中：" + (hit.hit ?? hit.error));
    await p.clickAt(hit.x, hit.y);
  };
  const wait = async (expression) => {
    for (let n = 0; n < 80; n++) {
      if (await p.evaluate(expression)) return;
      await p.sleep(40);
    }
    throw new Error("未等到 " + expression);
  };
  const prompt = (text) => p.run(
    'const input = document.getElementById("prompt"); input.value = ' + JSON.stringify(text) + '; input.dispatchEvent(new Event("input", { bubbles: true }));',
  );
  const draft = async (cwd, text) => {
    const s = await snapshot(p);
    const chip = await p.evaluate('document.querySelector(".welcome-cwd-chip")?.dataset.cwd');
    check("目录、顶栏、草稿一致：" + path.basename(cwd), s.stateSessionId === null && s.drawerHidden &&
      s.titleAttr === cwd && chip === cwd && s.draftKey === "n:" + cwd &&
      await p.evaluate('document.getElementById("prompt").value') === text,
      JSON.stringify({ chip, title: s.titleAttr, draft: s.draftKey }));
  };
  const picker = async (opener, from, to) => {
    const at = (cwd) => wait('!document.getElementById("cwd-picker-modal").hidden && document.getElementById("cwd-picker-path").textContent === ' + JSON.stringify(cwd));
    const hit = await hitTest(opener, p);
    if (!hit.insideButton) throw new Error(opener + " 未命中");
    await p.pointer([{ type: "pointerMove", x: hit.x, y: hit.y, origin: "viewport" }, { type: "pointerDown", button: 0 }]);
    check("按下不提前开窗：" + opener, await p.evaluate('document.getElementById("cwd-picker-modal").hidden'));
    await p.pointer([{ type: "pointerUp", button: 0 }]);
    await at(from);
    await click("#cwd-picker-up");
    await at(tmp);
    await click('.cwd-picker-item[data-name="' + path.basename(to) + '"]');
    await at(to);
    await click("#cwd-picker-select");
    await wait('document.getElementById("cwd-picker-modal").hidden && !document.body.classList.contains("creating-session")');
  };
  const synchronous = await p.call(async (id) => {
    document.documentElement.classList.add("pihub-shell");
    const { state } = await import("/state.js");
    const { openSession } = await import("/sessions.js");
    const before = state.sessionId;
    const opening = openSession(id);
    const changed = before !== id && state.sessionId === id;
    await opening;
    return JSON.stringify(changed);
  }, SID_A1);
  check("H4 openSession 返回时已同步切换会话", synchronous);
  await prompt("session only");
  await p.call(pageOpenDrawer);
  await click("#btn-drawer-new-chat");
  await wait('document.getElementById("drawer").hidden && !!document.querySelector(".welcome-cwd-chip")');
  await draft(WS_A, "");
  await prompt("A only");
  await picker(".welcome-cwd-chip", WS_A, WS_B);
  await draft(WS_B, "");
  await prompt("B only");
  await picker(".welcome-cwd-chip", WS_B, WS_A);
  await draft(WS_A, "A only");
  await p.call(pageOpenDrawer);
  await picker("#btn-drawer-new-workspace", WS_A, WS_EMPTY);
  const row = JSON.stringify('.group-new[data-cwd="' + WS_EMPTY + '"]');
  await wait('document.querySelector(' + row + ') !== null');
  await p.run('await (await import("/sessions.js")).refreshSessionList();');
  check("空工作区刷新后仍可用，不切走草稿、不建会话", await p.evaluate('document.querySelectorAll(' + row + ').length === 1 && document.getElementById("prompt").value === "A only"') &&
    (await snapshot(p)).draftKey === "n:" + WS_A && (await snapshot(p)).stubPosts === 0);
  fs.rmdirSync(WS_EMPTY);
  await p.run('await (await import("/sessions.js")).refreshSessionList();');
  check("目录实际消失后刷新不再列出", await p.evaluate('!document.querySelector(' + row + ')'));
  await p.run('await (await import("/sessions.js")).openSession(' + JSON.stringify(SID_A1) + ');');
  check("已有会话输入不串到新草稿，切回仍在", await p.evaluate('document.getElementById("prompt").value === "session only"'));
}
try {
  const { p } = await probePage(430, true);
  await probeShellDraft(p);
} catch (err) {
  line("[SHELL] 目录短按与抽屉新建", false, err.message);
}

// ---------------- 收尾
const pageErrs = [];
for (const p of pages) pageErrs.push(...(await p.errs().catch(() => ["errs 读取失败"])));
for (const p of pages) p.close?.();
line("[收尾] 页面无脚本错误（window.__errs 为空）", pageErrs.length === 0, pageErrs[0]?.split("\n")[0] ?? "");
try {
  await hub.close?.();
} catch {
  /* ignore */
}

console.log(
  [
    "",
    `夹具：cwd=${WS_A}/${WS_B}，会话=${SID_A1}，POST 桩返回 ${NEW_ID}`,
    `H1 读数：posts=${h1.posts} 首击+150ms[workspaceGets=${h1.mid.stubWorkspaceGets},posts=${h1.mid.stubPosts},disabled=${h1.mid.btnDisabled},ariaBusy=${JSON.stringify(h1.mid.btnAriaBusy)},body=${JSON.stringify(h1.mid.bodyClass)},groupNewOpacity=${h1.mid.groupNewOpacity}] 第2击前后差异=${h1.diff.length} 项`,
    `LAZY 读数：点＋后[sessionId=${h1.settled.stateSessionId},draftKey=${JSON.stringify(h1.settled.draftKey)},title=${JSON.stringify(h1.settled.title)},posts=${h1.settled.stubPosts}] 表单提交[posts=${formOk.posts},draftKey=${JSON.stringify(formOk.draftKey)},pendingModel=${JSON.stringify(formOk.pendingModel)}] 首条发送[posts=${firstSend.posts},body=${JSON.stringify(firstSend.postBodies?.[0])},prompts=${firstSend.prompts}] 第二条[posts=${secondSend.posts},prompts=${secondSend.prompts}]`,
    `H2 读数：机制[稳定=${h2Stable.clicks} 换节点=${h2Replaced.clicks}] 真抽屉[按住时 sameNode=${h2Real.identity?.sameNode} groupClicks=${h2Real.groupClicks} posts=${h2Real.posts}] user_message→重建=+${msgWindow.rebuildAtMs}ms`,
    `H3 读数：${h3.map((x) => `${x.width}px 命中=${x.hit.hit} 链=${x.hit.chain.join(">")} 顶栏下沿=${x.hit.topbarBottom} 遮罩顶=${x.hit.scrimTop} 抽屉右沿=${x.hit.drawerRight} 1击后posts=${x.after.stubPosts} draftKey=${JSON.stringify(x.after.draftKey)} 遮罩点击后drawerHidden=${x.afterScrim.drawerHidden}`).join(" | ")}`,
  ].join("\n"),
);

/** 阴性控制：注入的旧形状每组都必须至少翻红一条判据。 */
const GROUP_OF = {
  h1: /^\[H1/,
  h2: /^\[H2\].*renderDrawer|^\[H2\] 真抽屉/,
  h3: /^\[H3\] \d+px.*elementFromPoint/,
  lazy: /^(?:\[静态\] )?L[12]|^\[LAZY\]/,
};
if (SELFTEST) {
  const red = (re) => results.filter((r) => re.test(r.name) && !r.ok).map((r) => r.name);
  const h1Red = red(GROUP_OF.h1);
  const h2Red = red(GROUP_OF.h2);
  const h3Red = red(GROUP_OF.h3);
  const lazyRed = red(GROUP_OF.lazy);
  const groups = [
    ["H1 在飞态", h1Red],
    ["H2 按住顺延", h2Red],
    ["H3 遮罩/抽屉让位", h3Red],
    ["H4 同步切换会话", red(/^\[SHELL\] H4 openSession/)],
    ["L 惰性新建（点 ＋ 不 POST）", lazyRed],
    ["SHELL 欢迎抽屉计数", red(/^\[SHELL\] 欢迎抽屉首次显示活跃数/)],
    ["SHELL 活跃计数同步", red(/^\[SHELL\] 欢迎抽屉计数跟随增量/)],
    ["SHELL 目录按钮短按", red(/^\[SHELL\] 按下不提前开窗：\.welcome-cwd-chip/)],
  ];
  let missed = 0;
  for (const [name, hits] of groups) {
    if (!hits.length) missed++;
    console.log(`${hits.length ? "PASS" : "FAIL"} SELFTEST 旧形状必红：${name}${hits.length ? ` — ${hits[0]}` : "（注入旧形状后仍全绿 = 断言无效）"}`);
  }
  console.log(
    missed
      ? `WEB-NEW-SESSION SELFTEST: GREEN ✗（${missed} 组注入旧形状后仍全绿）`
      : `WEB-NEW-SESSION SELFTEST: RED ✓（H1/H2/H3/H4/L/SHELL ${groups.length} 组各自翻红 ⇒ 断言不恒绿）`,
  );
  process.exit(missed ? 1 : 0);
}
if (EXPECT_FIXED) {
  console.log(`WEB-NEW-SESSION --expect-fixed: ${failures ? `FAIL (${failures})` : "OK（H1/H2/H3/L/SHELL 判据全绿）"}`);
  process.exit(failures ? 1 : 0);
}
console.log(`WEB-NEW-SESSION: ${failures ? `FAIL (${failures})` : "OK（H1/H2/H3/L/SHELL 判据全绿）"}`);
process.exit(failures ? 1 : 0);
