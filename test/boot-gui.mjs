#!/usr/bin/env node
/**
 * 开机名单 / 开机指令窄端点端到端（boot-GUI hub 侧 R3，user-todo-20261222）。
 *
 * 判据（全用临时 CONFIG_DIR / AGENT_DIR / 工作区夹具，不碰真实 ~/.config 或 ~/.pi/agent）：
 *   - GET/PUT `/v1/ops/boot-list`：固定三文件（boot-list.txt / boot-aliases.tsv 可写、boot-sessions.json 只读）；
 *     写盘 tmp+rename、覆盖前 `.bak-<ts>`、未变化不写不备份、64 KiB 上限；`validateOnly` 只在临时目录试算不写真实文件；
 *     校验 errors 不阻止保存；校验默认走 hub 本地纯解析校验（pi-taskboard 0.6+ 已移除 `boot` 子命令），
 *     env `PI_HUB_BOOT_VALIDATE_BIN` 非空时才按固定 argv 调外部校验器覆盖。
 *   - GET/PUT `/v1/workspaces/boot-inbox?cwd=...`：已知工作区校验、realpath 边界到 `<cwd>/.pi/boot`、
 *     INBOX.md 可写/pointers 只读、24h stale、保存刷新 mtime 重新 pending、消费归档只读展示。
 *   - 负控：路径越界/`..`/兄弟前缀 404/400、符号链接逃逸 403 `path_not_allowed`、非 operator（带代理头 cookie）
 *     403 `operator_required`、无凭据 401、cookie 写缺/错 CSRF 403 `csrf`、超大 413 `body_too_large`、
 *     字段形状坏 400 `invalid_boot_content`、非 JSON 400 `invalid_json`。
 *   - 外部校验器覆盖阴控：找不到 / 旧版 0.4.2（rc=2 非 JSON）/ 超时 / 非 JSON / 形状不合约 / rc=4 都必须是
 *     `validation.available:false, ok:null, error.code=boot_validator_unavailable`（绝不伪造 ok:true）。
 *   - 本地校验语义：未知别名/重复别名/坏 @at/重复 @at 进 errors（带行号）；重复 cwd 只 warning；空名单不假红。
 *   - `--selftest`：变异实现副本（requireOperator 放开 / 外部校验器不可用写死 ok:true / 本地校验写死 ok:true /
 *     去掉符号链接+realpath 闸 / 去掉备份 / INBOX 同内容短路不写盘）⇒ 对应断言必红。
 *
 * 用法：node test/boot-gui.mjs [--selftest]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.resolve(HERE, "..");
const SRC = path.join(HUB, "src");
const SELFTEST = process.argv.includes("--selftest");

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-boot-gui-")));
const CONFIG = path.join(ROOT, "config");
const AGENT = path.join(ROOT, "agent");
const AUTO = path.join(AGENT, "state", "auto");
const SESSIONS_DIR = path.join(ROOT, "sessions");
const WS = path.join(ROOT, "ws");
const WS2 = path.join(ROOT, "ws2");
const WS_SYM = path.join(ROOT, "ws-sym-boot");
const WS_SYM2 = path.join(ROOT, "ws-sym-inbox");
const WS_SYM3 = path.join(ROOT, "ws-sym-pointers");
const WS_LINK = path.join(ROOT, "ws-link");
const WS_EVIL = path.join(ROOT, "ws-evil");
const OUTSIDE = path.join(ROOT, "outside");
const STUBS = path.join(ROOT, "stubs");
for (const dir of [CONFIG, AGENT, AUTO, SESSIONS_DIR, WS, WS2, WS_SYM, WS_SYM2, WS_SYM3, WS_EVIL, OUTSIDE, STUBS]) {
  fs.mkdirSync(dir, { recursive: true });
}
for (const dir of [WS, WS_SYM2, WS_SYM3]) fs.mkdirSync(path.join(dir, ".pi", "boot"), { recursive: true });
fs.mkdirSync(path.join(WS_SYM, ".pi"), { recursive: true });
fs.mkdirSync(path.join(ROOT, "uploads"), { recursive: true });
fs.symlinkSync(WS, WS_LINK, "dir");
fs.symlinkSync(OUTSIDE, path.join(WS_SYM, ".pi", "boot"), "dir");
const SECRET_FILE = path.join(OUTSIDE, "secret.md");
fs.writeFileSync(SECRET_FILE, "secret-content\n");
fs.symlinkSync(SECRET_FILE, path.join(WS_SYM2, ".pi", "boot", "INBOX.md"));
fs.symlinkSync(SECRET_FILE, path.join(WS_SYM3, ".pi", "boot", "pointers"));

const pluginPath = path.join(ROOT, "plugin-src");
const INITIAL_LIST = "@at 2026-12-23T09:00\nplugin\n";
const INITIAL_ALIASES = `# aliases\nplugin\t${pluginPath}\n`;
const INITIAL_INBOX = "# initial inbox\nhello\n";
const INITIAL_POINTERS = "# pointers\nREADME.md:5\n";

fs.writeFileSync(path.join(CONFIG, "boot-list.txt"), INITIAL_LIST);
fs.writeFileSync(path.join(CONFIG, "boot-aliases.tsv"), INITIAL_ALIASES);
fs.writeFileSync(path.join(CONFIG, "boot-sessions.json"), JSON.stringify({
  version: 1,
  sessions: [WS, WS2, WS_SYM, WS_SYM2, WS_SYM3].map((cwd) => ({ cwd, maxAgeHours: 720, enabled: false })),
}, null, 2) + "\n");
fs.writeFileSync(path.join(WS, ".pi", "boot", "INBOX.md"), INITIAL_INBOX);
fs.writeFileSync(path.join(WS, ".pi", "boot", "pointers"), INITIAL_POINTERS);

function slugTag(cwd) {
  const slug = cwd.replace(/^[/\\]+/, "").replace(/[^A-Za-z0-9._-]+/g, "_") || "root";
  const tag = createHash("sha256").update(cwd).digest("hex").slice(0, 8);
  return `${slug}-${tag}`;
}
const CONSUMED_DIR = path.join(AUTO, "boot-consumed", slugTag(WS));
fs.mkdirSync(CONSUMED_DIR, { recursive: true });
fs.writeFileSync(path.join(CONSUMED_DIR, "2026-12-18T22-05-00-440Z-INBOX.md"), "old archive\n");
fs.writeFileSync(path.join(CONSUMED_DIR, "2026-12-20T01-00-46-321Z-INBOX.md"), "latest archive\n");

// ---------- 校验器 stub（只被 hub 当黑盒 CLI 调用；不复制 hub 逻辑） ----------
const GOOD_STUB = path.join(STUBS, "taskboard-good.mjs");
fs.writeFileSync(GOOD_STUB, `import fs from "node:fs";
const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const listFile = opt("--list-file");
const aliasesFile = opt("--aliases-file");
const errors = [];
const warnings = [];
const sessions = [];
const aliases = new Map();
if (aliasesFile) {
  let text = null;
  try { text = fs.readFileSync(aliasesFile, "utf8"); } catch (err) {
    if (err.code !== "ENOENT") errors.push({ file: aliasesFile, line: null, message: "读不了别名表 boot-aliases.tsv：" + err.code });
  }
  if (text !== null) {
    text.split("\\n").forEach((raw, i) => {
      const line = raw.trim();
      if (!line || line.startsWith("#")) return;
      const parts = line.split(/\\s+/);
      if (parts.length !== 2) {
        errors.push({ file: aliasesFile, line: i + 1, message: "别名行必须恰好两段", alias: parts[0] });
        return;
      }
      aliases.set(parts[0], parts[1]);
    });
  }
}
let listText = null;
try { listText = fs.readFileSync(listFile, "utf8"); } catch (err) {
  if (err.code === "ENOENT") warnings.push({ file: listFile, line: null, message: "名单文件 boot-list.txt 不存在（按空名单处理）" });
  else errors.push({ file: listFile, line: null, message: "读不了名单文件：" + err.code });
}
if (listText !== null) {
  const seen = new Set();
  listText.split("\\n").forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    let tokens = line.split(/\\s+/);
    let at = "2026-12-23T09:00";
    if (tokens[0] === "@at") {
      if (tokens.length !== 2) errors.push({ file: listFile, line: i + 1, message: "@at 行必须恰好两段" });
      at = tokens[1] ?? at;
      tokens = [];
    } else if (/^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}$/.test(tokens[0])) {
      at = tokens.shift();
    }
    for (const name of tokens) {
      if (!aliases.has(name)) {
        errors.push({ file: listFile, line: i + 1, message: "未知别名 " + name, alias: name });
        continue;
      }
      const cwd = aliases.get(name);
      if (seen.has(cwd)) {
        warnings.push({ file: listFile, line: i + 1, message: "重复项目 " + name + "（cwd=" + cwd + "）已忽略" });
        continue;
      }
      seen.add(cwd);
      sessions.push({ cwd, at, name: null, source: "list", alias: name, enabled: true, maxAgeHours: 720, limits: { kickoffsPerDay: 20 } });
    }
  });
}
const ok = errors.length === 0;
console.log(JSON.stringify({ ok, errors, warnings, sessions }, null, 2));
process.exit(ok ? 0 : 2);
`);
const OLD_STUB = path.join(STUBS, "taskboard-old-0.4.2.mjs");
fs.writeFileSync(OLD_STUB, `process.stderr.write("--validate needs a value\\n");\nprocess.exit(2);\n`);
const TIMEOUT_STUB = path.join(STUBS, "taskboard-hang.mjs");
fs.writeFileSync(TIMEOUT_STUB, `setInterval(() => {}, 1000);\n`);
const BADSHAPE_STUB = path.join(STUBS, "taskboard-badshape.mjs");
fs.writeFileSync(BADSHAPE_STUB, `console.log(JSON.stringify({ ok: true }));\nprocess.exit(0);\n`);
const NONJSON_STUB = path.join(STUBS, "taskboard-nonjson.mjs");
fs.writeFileSync(NONJSON_STUB, `console.log("hello not json");\nprocess.exit(0);\n`);
const RC4_STUB = path.join(STUBS, "taskboard-rc4.mjs");
fs.writeFileSync(RC4_STUB, `console.log(JSON.stringify({ ok: true, errors: [], warnings: [], sessions: [] }));\nprocess.exit(4);\n`);

// ---------- 隔离 env（必须在 import server.mjs 之前） ----------
process.env.PI_HUB_CONFIG_DIR = CONFIG;
process.env.PI_HUB_AGENT_DIR = AGENT;
process.env.PI_AUTO_AGENT_STATE = AUTO;
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS_DIR;
process.env.PI_HUB_UPLOAD_DIR = path.join(ROOT, "uploads");
process.env.PI_HUB_PI_BIN = "/nonexistent/pi-missing";
delete process.env.PI_HUB_BOOT_VALIDATE_BIN;
delete process.env.PI_HUB_BOOT_VALIDATE_TIMEOUT_MS;
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_ALLOW_SELF_UPDATE;

const { createHubServer } = await import("../src/server.mjs");
const { BOOT_INBOX_STALE_MS } = await import("../src/boot-config.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

async function bootHub(create = createHubServer) {
  const hub = create({
    fetchJson: async () => ({ tag_name: "v0.0.0" }),
    admin: { env: { PI_HUB_ALLOW_SELF_UPDATE: "0" }, exit: () => {}, spawnImpl: () => ({ on() {}, unref() {} }) },
  });
  const address = await hub.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${address.port}`;
  const login = await fetch(`${base}/v1/web/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: hub.token }),
  });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
  const call = async (method, apiPath, { headers = { cookie }, body, rawBody } = {}) => {
    const res = await fetch(base + apiPath, {
      method,
      headers,
      body: rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const csrfRes = await call("GET", "/v1/web/csrf");
  const cookieHeaders = { cookie, "x-pi-csrf": csrfRes.body?.csrf ?? "", "content-type": "application/json" };
  return { hub, base, cookie, cookieHeaders, call };
}

/** 模拟远端/反代来源：回环对端 + 任一代理头 ⇒ isLocalRequest=false ⇒ 普通 login cookie 不是 operator。 */
const REMOTE_HEADERS = { "x-forwarded-for": "203.0.113.7" };
const withRemote = (headers = {}) => ({ ...headers, ...REMOTE_HEADERS });
const listBackups = (dir, base) => fs.readdirSync(dir).filter((name) => name.startsWith(`${base}.bak-`)).sort();
const listTemps = (dir) => fs.readdirSync(dir).filter((name) => name.includes(".tmp-"));

const { hub, cookie, cookieHeaders, call } = await bootHub();
try {
  // ---------- 1) GET /v1/ops/boot-list 正控 ----------
  const got = await call("GET", "/v1/ops/boot-list");
  const files = got.body?.files ?? {};
  const validation = got.body?.validation ?? {};
  check(
    "GET /v1/ops/boot-list：200 + 固定三文件（list/aliases 可写、sessions 只读）+ 目录真身",
    got.status === 200 &&
      got.body?.ok === true &&
      got.body?.dir === CONFIG &&
      Object.keys(files).sort().join(",") === "aliases,list,sessions" &&
      files.list?.path === path.join(CONFIG, "boot-list.txt") &&
      files.list?.content === INITIAL_LIST &&
      files.list?.exists === true &&
      typeof files.list?.mtime === "string" &&
      files.aliases?.content === INITIAL_ALIASES &&
      files.sessions?.readOnly === true &&
      typeof files.sessions?.content === "string" &&
      files.sessions?.readError === null,
    `status=${got.status} keys=${Object.keys(files).join(",")}`,
  );
  check(
    "GET /v1/ops/boot-list：默认走本地纯解析校验（available:true, ok:true, sessions 1, validator.command=local）",
    validation.available === true &&
      validation.ok === true &&
      validation.errors?.length === 0 &&
      validation.sessions?.length === 1 &&
      validation.exitCode === 0 &&
      validation.validator?.command === "local" &&
      Array.isArray(validation.validator?.argv) &&
      validation.validator?.timedOut === false,
    JSON.stringify({ available: validation.available, ok: validation.ok, exitCode: validation.exitCode, validator: validation.validator }),
  );

  // ---------- 2) PUT 保存 + 备份 + 未变化不写 ----------
  const backupsBefore = listBackups(CONFIG, "boot-list.txt").length;
  const nextList = "@at 2026-12-24T09:00\nplugin\n";
  const put1 = await call("PUT", "/v1/ops/boot-list", { headers: cookieHeaders, body: { listContent: nextList } });
  const backupsAfter = listBackups(CONFIG, "boot-list.txt");
  const bakText = backupsAfter.length ? fs.readFileSync(path.join(CONFIG, backupsAfter[backupsAfter.length - 1]), "utf8") : "";
  check(
    "PUT /v1/ops/boot-list 合法保存：200 saved:true changed:true + 磁盘更新 + .bak-<ts>（内容=旧值）",
    put1.status === 200 &&
      put1.body?.saved === true &&
      put1.body?.changed === true &&
      fs.readFileSync(path.join(CONFIG, "boot-list.txt"), "utf8") === nextList &&
      backupsAfter.length === backupsBefore + 1 &&
      bakText === INITIAL_LIST &&
      put1.body?.backups?.length === 1 &&
      put1.body?.backups?.[0] === path.join(CONFIG, backupsAfter[backupsAfter.length - 1]) &&
      listBackups(CONFIG, "boot-list.txt").every((n) => !n.includes(".tmp-")),
    `status=${put1.status} backups=${JSON.stringify(put1.body?.backups ?? [])}`,
  );
  check(
    "PUT 保存后校验通过（validation.available:true, ok:true）",
    put1.body?.validation?.available === true && put1.body?.validation?.ok === true && put1.body?.files?.list?.content === nextList,
  );
  const putSame = await call("PUT", "/v1/ops/boot-list", { headers: cookieHeaders, body: { listContent: nextList } });
  check(
    "PUT 内容未变化：saved:true changed:false，不写盘、不生成新备份",
    putSame.status === 200 &&
      putSame.body?.saved === true &&
      putSame.body?.changed === false &&
      (putSame.body?.backups?.length ?? 0) === 0 &&
      listBackups(CONFIG, "boot-list.txt").length === backupsAfter.length,
    JSON.stringify({ changed: putSame.body?.changed, backups: putSame.body?.backups }),
  );

  // ---------- 3) validateOnly：不落盘、未知别名 errors 必红（含行号）、空/合法名单不假红 ----------
  const diskBeforeValidate = fs.readFileSync(path.join(CONFIG, "boot-list.txt"), "utf8");
  const backupsBeforeValidate = listBackups(CONFIG, "boot-list.txt").length;
  const badTrial = await call("PUT", "/v1/ops/boot-list", { headers: cookieHeaders, body: { listContent: "plugin nope\n", validateOnly: true } });
  const err0 = badTrial.body?.validation?.errors?.[0];
  check(
    "validateOnly + 未知别名：200 saved:false，validation.ok:false + errors 带 line 与「未知别名 nope」（不假绿）",
    badTrial.status === 200 &&
      badTrial.body?.saved === false &&
      badTrial.body?.changed === false &&
      badTrial.body?.validation?.available === true &&
      badTrial.body?.validation?.ok === false &&
      badTrial.body?.validation?.exitCode === 2 &&
      err0?.line === 1 &&
      typeof err0?.message === "string" &&
      err0.message.includes("未知别名 nope"),
    JSON.stringify({ status: badTrial.status, ok: badTrial.body?.validation?.ok, err0 }),
  );
  check(
    "validateOnly 不写真实文件、不生成备份、不残留 tmp（临时目录在 CONFIG 外）",
    fs.readFileSync(path.join(CONFIG, "boot-list.txt"), "utf8") === diskBeforeValidate &&
      listBackups(CONFIG, "boot-list.txt").length === backupsBeforeValidate &&
      listTemps(CONFIG).length === 0,
    JSON.stringify({ temps: listTemps(CONFIG) }),
  );
  const badTrialWithAliases = await call("PUT", "/v1/ops/boot-list", {
    headers: cookieHeaders,
    body: { listContent: "nope\n", aliasesContent: INITIAL_ALIASES, validateOnly: true },
  });
  check(
    "validateOnly 同时给 aliasesContent：未知别名依旧报错（试算阴控转正）",
    badTrialWithAliases.status === 200 &&
      badTrialWithAliases.body?.validation?.ok === false &&
      badTrialWithAliases.body?.validation?.errors?.[0]?.message?.includes("未知别名 nope"),
  );
  const emptyTrial = await call("PUT", "/v1/ops/boot-list", { headers: cookieHeaders, body: { listContent: "# only comments\n\n", validateOnly: true } });
  check(
    "validateOnly 空/注释名单：validation.ok:true, errors:[], sessions:[]（不假红）",
    emptyTrial.status === 200 &&
      emptyTrial.body?.saved === false &&
      emptyTrial.body?.validation?.available === true &&
      emptyTrial.body?.validation?.ok === true &&
      emptyTrial.body?.validation?.errors?.length === 0 &&
      emptyTrial.body?.validation?.sessions?.length === 0,
  );
  const goodTrial = await call("PUT", "/v1/ops/boot-list", { headers: cookieHeaders, body: { listContent: "plugin\n", validateOnly: true } });
  check(
    "validateOnly 合法名单：validation.ok:true, sessions 1",
    goodTrial.status === 200 && goodTrial.body?.validation?.ok === true && goodTrial.body?.validation?.sessions?.length === 1,
  );

  // ---------- 4) 校验 errors 不阻止保存（落盘式保存坏别名仍 200 saved:true） ----------
  const badSave = await call("PUT", "/v1/ops/boot-list", { headers: cookieHeaders, body: { listContent: "plugin nope\n" } });
  check(
    "保存含未知别名：200 saved:true, changed:true, validation.ok:false（校验 errors 不阻止保存）",
    badSave.status === 200 &&
      badSave.body?.saved === true &&
      badSave.body?.changed === true &&
      badSave.body?.validation?.available === true &&
      badSave.body?.validation?.ok === false &&
      fs.readFileSync(path.join(CONFIG, "boot-list.txt"), "utf8") === "plugin nope\n",
    JSON.stringify({ status: badSave.status, saved: badSave.body?.saved, ok: badSave.body?.validation?.ok }),
  );
  const restoreSave = await call("PUT", "/v1/ops/boot-list", { headers: cookieHeaders, body: { listContent: nextList } });
  check("恢复合法名单保存 200 且校验 ok:true", restoreSave.status === 200 && restoreSave.body?.validation?.ok === true);

  // ---------- 5) 请求形状/大小/非 JSON/CSRF/鉴权负控（boot-list） ----------
  const tooBigList = "a".repeat(65_537);
  const oversize = await call("PUT", "/v1/ops/boot-list", { headers: cookieHeaders, body: { listContent: tooBigList } });
  check(
    "PUT 名单 > 64 KiB：413 body_too_large 且不写盘",
    oversize.status === 413 && oversize.body?.error?.code === "body_too_large" && fs.readFileSync(path.join(CONFIG, "boot-list.txt"), "utf8") === nextList,
    `${oversize.status} ${JSON.stringify(oversize.body)}`,
  );
  const shapes = [
    ["空对象", { body: {}, status: 400, code: "invalid_boot_content" }],
    ["listContent:null", { body: { listContent: null }, status: 400, code: "invalid_boot_content" }],
    ["listContent:5", { body: { listContent: 5 }, status: 400, code: "invalid_boot_content" }],
    ["validateOnly 非布尔", { body: { listContent: "plugin\n", validateOnly: "yes" }, status: 400, code: "invalid_boot_content" }],
    ["含未知/只读字段 pointers", { body: { listContent: "plugin\n", pointers: "hack" }, status: 400, code: "invalid_boot_content" }],
  ];
  for (const [label, item] of shapes) {
    const res = await call("PUT", "/v1/ops/boot-list", { headers: cookieHeaders, body: item.body });
    check(`PUT 形状负控（${label}）：400 invalid_boot_content`, res.status === item.status && res.body?.error?.code === item.code, `${res.status} ${JSON.stringify(res.body)}`);
  }
  const invalidJson = await call("PUT", "/v1/ops/boot-list", { headers: { ...cookieHeaders, "content-type": "application/json" }, rawBody: "{" });
  check("PUT body 非 JSON：400 invalid_json", invalidJson.status === 400 && invalidJson.body?.error?.code === "invalid_json", `${invalidJson.status}`);
  const noAuth = await call("GET", "/v1/ops/boot-list", { headers: {} });
  check("GET 无凭据：401 unauthorized", noAuth.status === 401 && noAuth.body?.error?.code === "unauthorized", `${noAuth.status}`);
  const viewerGet = await call("GET", "/v1/ops/boot-list", { headers: withRemote({ cookie }) });
  check("GET 非 operator（带代理头 viewer cookie）：403 operator_required", viewerGet.status === 403 && viewerGet.body?.error?.code === "operator_required", `${viewerGet.status}`);
  const backupsBeforeDenied = listBackups(CONFIG, "boot-list.txt").length;
  const viewerPut = await call("PUT", "/v1/ops/boot-list", { headers: withRemote(cookieHeaders), body: { listContent: "# hacked\n" } });
  check(
    "PUT 非 operator（带代理头 viewer cookie）：403 operator_required 且文件未变/无新备份",
    viewerPut.status === 403 &&
      viewerPut.body?.error?.code === "operator_required" &&
      fs.readFileSync(path.join(CONFIG, "boot-list.txt"), "utf8") === nextList &&
      listBackups(CONFIG, "boot-list.txt").length === backupsBeforeDenied,
    `${viewerPut.status}`,
  );
  const noCsrf = await call("PUT", "/v1/ops/boot-list", { headers: { cookie, "content-type": "application/json" }, body: { listContent: "# no csrf\n" } });
  const wrongCsrf = await call("PUT", "/v1/ops/boot-list", { headers: { cookie, "x-pi-csrf": "wrong", "content-type": "application/json" }, body: { listContent: "# wrong csrf\n" } });
  check(
    "cookie PUT 缺/错 CSRF：403 csrf 且文件未变",
    noCsrf.status === 403 &&
      noCsrf.body?.error?.code === "csrf" &&
      wrongCsrf.status === 403 &&
      wrongCsrf.body?.error?.code === "csrf" &&
      fs.readFileSync(path.join(CONFIG, "boot-list.txt"), "utf8") === nextList,
    `${noCsrf.status}/${wrongCsrf.status}`,
  );

  // ---------- 6) 校验器不可用阴控（找不到 / 旧版 / 超时 / 非 JSON / 形状坏 / rc=4） ----------
  const listFileBeforeUnavailable = fs.readFileSync(path.join(CONFIG, "boot-list.txt"), "utf8");
  const setBin = (value, timeoutMs = null) => {
    if (value === null) delete process.env.PI_HUB_BOOT_VALIDATE_BIN;
    else process.env.PI_HUB_BOOT_VALIDATE_BIN = value;
    if (timeoutMs === null) delete process.env.PI_HUB_BOOT_VALIDATE_TIMEOUT_MS;
    else process.env.PI_HUB_BOOT_VALIDATE_TIMEOUT_MS = String(timeoutMs);
  };
  try {
    setBin(GOOD_STUB);
    const externalOk = await call("GET", "/v1/ops/boot-list");
    check(
      "外部校验器覆盖（env PI_HUB_BOOT_VALIDATE_BIN 指向 stub）：仍按固定 argv 调用并透传结果",
      externalOk.status === 200 &&
        externalOk.body?.validation?.available === true &&
        externalOk.body?.validation?.ok === true &&
        externalOk.body?.validation?.validator?.argv?.includes("boot") &&
        externalOk.body?.validation?.validator?.argv?.includes("--validate") &&
        externalOk.body?.validation?.validator?.argv?.includes("--list-file"),
      JSON.stringify(externalOk.body?.validation?.validator),
    );
    setBin("/nonexistent/taskboard-boot-gui");
    const missing = await call("GET", "/v1/ops/boot-list");
    check(
      "校验器找不到：available:false, ok:null, error.code=boot_validator_unavailable（绝不伪造 ok:true）",
      missing.status === 200 &&
        missing.body?.files?.list?.content === listFileBeforeUnavailable &&
        missing.body?.validation?.available === false &&
        missing.body?.validation?.ok === null &&
        missing.body?.validation?.errors?.length === 0 &&
        missing.body?.validation?.error?.code === "boot_validator_unavailable",
      JSON.stringify(missing.body?.validation),
    );
    const unavailableTrial = await call("PUT", "/v1/ops/boot-list", { headers: cookieHeaders, body: { listContent: "plugin nope\n", validateOnly: true } });
    check(
      "校验器找不到时 validateOnly 也不伪造 ok：available:false, ok:null（不是 ok:true）",
      unavailableTrial.status === 200 &&
        unavailableTrial.body?.saved === false &&
        unavailableTrial.body?.validation?.available === false &&
        unavailableTrial.body?.validation?.ok === null,
      JSON.stringify(unavailableTrial.body?.validation),
    );
    setBin(OLD_STUB);
    const old = await call("GET", "/v1/ops/boot-list");
    check(
      "外部校验器旧版/错误签名（rc=2 非 JSON，stderr `--validate needs a value`）：available:false, ok:null，message 带 stderr 首行",
      old.status === 200 &&
        old.body?.validation?.available === false &&
        old.body?.validation?.ok === null &&
        old.body?.validation?.error?.code === "boot_validator_unavailable" &&
        String(old.body?.validation?.error?.message ?? "").includes("--validate needs a value"),
      JSON.stringify(old.body?.validation?.error),
    );
    setBin(NONJSON_STUB);
    const nonJson = await call("GET", "/v1/ops/boot-list");
    check("校验器输出非 JSON：available:false, ok:null", nonJson.body?.validation?.available === false && nonJson.body?.validation?.ok === null);
    setBin(BADSHAPE_STUB);
    const badShape = await call("GET", "/v1/ops/boot-list");
    check("校验器 JSON 形状不合约（只有 {ok:true}）：available:false, ok:null", badShape.body?.validation?.available === false && badShape.body?.validation?.ok === null);
    setBin(RC4_STUB);
    const rc4 = await call("GET", "/v1/ops/boot-list");
    check("校验器 rc=4（其它退出码，即使 stdout 是合法 ok:true JSON）：available:false, ok:null", rc4.body?.validation?.available === false && rc4.body?.validation?.ok === null && rc4.body?.validation?.exitCode === 4);
    setBin(TIMEOUT_STUB, 200);
    const timedOut = await call("GET", "/v1/ops/boot-list");
    check(
      "校验器超时（200 ms 上限）：available:false, ok:null, validator.timedOut:true",
      timedOut.status === 200 &&
        timedOut.body?.validation?.available === false &&
        timedOut.body?.validation?.ok === null &&
        timedOut.body?.validation?.validator?.timedOut === true,
      JSON.stringify(timedOut.body?.validation?.validator),
    );
  } finally {
    setBin(null);
  }
  const afterRestore = await call("GET", "/v1/ops/boot-list");
  check(
    "清除 env 后恢复本地校验：GET validation.available:true, ok:true, validator.command=local",
    afterRestore.body?.validation?.available === true &&
      afterRestore.body?.validation?.ok === true &&
      afterRestore.body?.validation?.validator?.command === "local",
  );

  // ---------- 7) 符号链接 CONFIG 文件 → 403 path_not_allowed ----------
  const realList = path.join(CONFIG, "boot-list.txt");
  const savedList = fs.readFileSync(realList, "utf8");
  fs.unlinkSync(realList);
  fs.symlinkSync(SECRET_FILE, realList);
  try {
    const symGet = await call("GET", "/v1/ops/boot-list");
    const symPut = await call("PUT", "/v1/ops/boot-list", { headers: cookieHeaders, body: { listContent: "# symlink write\n" } });
    check(
      "CONFIG_DIR 下 boot-list.txt 为指向外部的 symlink：GET/PUT 403 path_not_allowed，目标文件未被写",
      symGet.status === 403 &&
        symGet.body?.error?.code === "path_not_allowed" &&
        symPut.status === 403 &&
        symPut.body?.error?.code === "path_not_allowed" &&
        fs.readFileSync(SECRET_FILE, "utf8") === "secret-content\n",
      `${symGet.status}/${symPut.status}`,
    );
  } finally {
    fs.unlinkSync(realList);
    fs.writeFileSync(realList, savedList);
  }

  // ---------- 8) GET /v1/workspaces/boot-inbox 正控 + 状态机 ----------
  const inboxFile = path.join(WS, ".pi", "boot", "INBOX.md");
  const pointersFile = path.join(WS, ".pi", "boot", "pointers");
  // 构造 >24h 旧 mtime 的 INBOX.md（stale）
  const OLD_MS = Date.now() - BOOT_INBOX_STALE_MS - 60_000;
  fs.utimesSync(inboxFile, new Date(OLD_MS), new Date(OLD_MS));
  const inboxGet = await call("GET", `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS)}`);
  const ib = inboxGet.body?.inbox ?? {};
  const ptr = inboxGet.body?.pointers ?? {};
  const cons = inboxGet.body?.consumption ?? {};
  check(
    "GET boot-inbox：200 + cwd/bootDir 真路径 + INBOX 读数（mtime/mtimeMs/content/bytes）",
    inboxGet.status === 200 &&
      inboxGet.body?.ok === true &&
      inboxGet.body?.cwd === WS &&
      inboxGet.body?.bootDir === path.join(WS, ".pi", "boot") &&
      ib.path === inboxFile &&
      ib.exists === true &&
      ib.content === INITIAL_INBOX &&
      typeof ib.mtime === "string" &&
      typeof ib.mtimeMs === "number" &&
      ib.bytes === Buffer.byteLength(INITIAL_INBOX, "utf8") &&
      ib.tooLarge === false &&
      ib.readError === null,
    `status=${inboxGet.status} cwd=${inboxGet.body?.cwd}`,
  );
  check(
    "INBOX >24h：state:stale, stale:true, willInject:false",
    ib.state === "stale" && ib.stale === true && ib.willInject === false && ib.ageMs > BOOT_INBOX_STALE_MS,
    JSON.stringify({ state: ib.state, stale: ib.stale, ageMs: ib.ageMs }),
  );
  check(
    "pointers 只读返回原文（readOnly:true，含 content）",
    ptr.exists === true && ptr.content === INITIAL_POINTERS && ptr.readOnly === true && ptr.readError === null,
  );
  check(
    "consumption 只读归档：mapped:true, archiveCount:2, latest 归档名/时间正确",
    cons.mapped === true &&
      cons.archiveCount === 2 &&
      cons.latestArchive === "2026-12-20T01-00-46-321Z-INBOX.md" &&
      cons.latestConsumedAt === "2026-12-20T01:00:46.321Z" &&
      cons.dir === CONSUMED_DIR &&
      cons.reason === null,
    JSON.stringify(cons),
  );

  // PUT INBOX 保存：mtime 更新 + stale → pending + 旧内容备份 + pointers 不变
  const inboxBackupsBefore = listBackups(path.join(WS, ".pi", "boot"), "INBOX.md").length;
  const newInbox = "# 一次性开机指令（2026-12-23）\n\n继续昨晚的收尾。\n";
  const inboxPut = await call("PUT", `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS)}`, { headers: cookieHeaders, body: { content: newInbox } });
  const inboxBackupsAfter = listBackups(path.join(WS, ".pi", "boot"), "INBOX.md");
  const inboxBakContent = inboxBackupsAfter.length
    ? fs.readFileSync(path.join(WS, ".pi", "boot", inboxBackupsAfter[inboxBackupsAfter.length - 1]), "utf8")
    : "";
  check(
    "PUT INBOX：200 saved:true changed:true + mtime 更新 + state:pending/willInject:true + .bak 存旧内容",
    inboxPut.status === 200 &&
      inboxPut.body?.saved === true &&
      inboxPut.body?.changed === true &&
      fs.readFileSync(inboxFile, "utf8") === newInbox &&
      inboxPut.body?.inbox?.mtimeMs > OLD_MS &&
      inboxPut.body?.inbox?.state === "pending" &&
      inboxPut.body?.inbox?.stale === false &&
      inboxPut.body?.inbox?.willInject === true &&
      inboxBackupsAfter.length === inboxBackupsBefore + 1 &&
      inboxBakContent === INITIAL_INBOX &&
      typeof inboxPut.body?.backup === "string" &&
      inboxPut.body?.backup === path.join(WS, ".pi", "boot", inboxBackupsAfter[inboxBackupsAfter.length - 1]),
    `status=${inboxPut.status} state=${inboxPut.body?.inbox?.state} mtimeMs=${inboxPut.body?.inbox?.mtimeMs}`,
  );
  check(
    "保存 INBOX 不改 pointers（只读）",
    fs.readFileSync(pointersFile, "utf8") === INITIAL_POINTERS && inboxPut.body?.pointers?.content === INITIAL_POINTERS,
  );
  const inboxGet2 = await call("GET", `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS)}`);
  check(
    "保存后再次 GET 内容/state 一致（pending）",
    inboxGet2.status === 200 && inboxGet2.body?.inbox?.content === newInbox && inboxGet2.body?.inbox?.state === "pending" && inboxGet2.body?.inbox?.willInject === true,
  );
  // 内容未变但 mtime 已超龄（stale）：保存也要 tmp+rename 刷新 mtime → pending（P2-1 修复，不短路）
  fs.utimesSync(inboxFile, new Date(OLD_MS), new Date(OLD_MS));
  const staleSameGet = await call("GET", `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS)}`);
  check(
    "同内容置为 >24h 旧 mtime 后 GET：state:stale, willInject:false（保存前状态）",
    staleSameGet.status === 200 && staleSameGet.body?.inbox?.content === newInbox && staleSameGet.body?.inbox?.state === "stale" && staleSameGet.body?.inbox?.willInject === false,
    JSON.stringify({ state: staleSameGet.body?.inbox?.state, mtimeMs: staleSameGet.body?.inbox?.mtimeMs }),
  );
  const inboxPutSame = await call("PUT", `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS)}`, { headers: cookieHeaders, body: { content: newInbox } });
  check(
    "INBOX 内容未变化也刷新 mtime：saved:true changed:false，stale→pending/willInject:true，backup:null 且无新备份",
    inboxPutSame.status === 200 &&
      inboxPutSame.body?.saved === true &&
      inboxPutSame.body?.changed === false &&
      inboxPutSame.body?.backup === null &&
      inboxPutSame.body?.inbox?.mtimeMs > OLD_MS &&
      fs.statSync(inboxFile).mtimeMs > OLD_MS &&
      fs.readFileSync(inboxFile, "utf8") === newInbox &&
      inboxPutSame.body?.inbox?.state === "pending" &&
      inboxPutSame.body?.inbox?.stale === false &&
      inboxPutSame.body?.inbox?.willInject === true &&
      listBackups(path.join(WS, ".pi", "boot"), "INBOX.md").length === inboxBackupsAfter.length,
    JSON.stringify({ state: inboxPutSame.body?.inbox?.state, mtimeMs: inboxPutSame.body?.inbox?.mtimeMs, changed: inboxPutSame.body?.changed }),
  );

  // 缺 INBOX + 有归档 ⇒ consumed；symlink 工作区 cwd ⇒ 消费映射不可靠 ⇒ unknown；无归档 ⇒ none
  fs.unlinkSync(inboxFile);
  const consumed = await call("GET", `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS)}`);
  check(
    "INBOX 不存在但有归档：inbox.state:consumed, willInject:false, consumption.archiveCount:2",
    consumed.status === 200 &&
      consumed.body?.inbox?.exists === false &&
      consumed.body?.inbox?.state === "consumed" &&
      consumed.body?.inbox?.willInject === false &&
      consumed.body?.consumption?.archiveCount === 2,
    JSON.stringify(consumed.body?.inbox),
  );
  const viaLink = await call("GET", `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS_LINK)}`);
  check(
    "符号链接工作区 cwd（realpath 与请求路径不同）且无 INBOX：consumption.mapped:false, inbox.state:unknown（不猜已消费）",
    viaLink.status === 200 &&
      viaLink.body?.consumption?.mapped === false &&
      viaLink.body?.consumption?.dir === null &&
      viaLink.body?.inbox?.state === "unknown" &&
      typeof viaLink.body?.inbox?.reason === "string" &&
      viaLink.body?.inbox?.reason.includes("realpath"),
    JSON.stringify(viaLink.body?.inbox),
  );
  const ws2 = await call("GET", `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS2)}`);
  check(
    "已知工作区 WS2 无 .pi/boot 且无归档：inbox.state:none, pointers.exists:false, consumption.archiveCount:0（不建目录）",
    ws2.status === 200 &&
      ws2.body?.inbox?.exists === false &&
      ws2.body?.inbox?.state === "none" &&
      ws2.body?.pointers?.exists === false &&
      ws2.body?.consumption?.mapped === true &&
      ws2.body?.consumption?.archiveCount === 0 &&
      !fs.existsSync(path.join(WS2, ".pi")),
    JSON.stringify({ state: ws2.body?.inbox?.state, exists: fs.existsSync(path.join(WS2, ".pi")) }),
  );
  const emptySave = await call("PUT", `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS)}`, { headers: cookieHeaders, body: { content: "" } });
  check(
    "PUT 空内容允许：saved:true changed:true，新文件存在、state:pending（空内容也会被消费但不注入）",
    emptySave.status === 200 &&
      emptySave.body?.saved === true &&
      emptySave.body?.inbox?.exists === true &&
      emptySave.body?.inbox?.content === "" &&
      emptySave.body?.inbox?.bytes === 0 &&
      emptySave.body?.inbox?.state === "pending" &&
      emptySave.body?.backup === null,
    JSON.stringify(emptySave.body?.inbox),
  );

  // ---------- 9) boot-inbox 路径/鉴权/形状/大小负控 ----------
  const badCwds = [
    ["缺 cwd", null, 400, "invalid_path"],
    ["相对路径", "relative/ws", 400, "invalid_path"],
    ["含 .. 段", `${WS}/../ws-evil`, 400, "invalid_path"],
    ["含 NUL", `${WS}\u0000x`, 400, "invalid_path"],
    ["/etc（存在但不在已知工作区）", "/etc", 404, "workspace_not_found"],
    ["兄弟前缀 ws-evil", WS_EVIL, 404, "workspace_not_found"],
    ["不存在的绝对路径", path.join(ROOT, "missing-ws"), 404, "workspace_not_found"],
    ["存在的普通文件", SECRET_FILE, 404, "workspace_not_found"],
  ];
  for (const [label, cwd, wantStatus, wantCode] of badCwds) {
    const apiPath = cwd === null ? "/v1/workspaces/boot-inbox" : `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(cwd)}`;
    const res = await call("GET", apiPath);
    check(
      `boot-inbox cwd 负控（${label}）：${wantStatus} ${wantCode} 且不建目录`,
      res.status === wantStatus && res.body?.error?.code === wantCode && !fs.existsSync(path.join(WS_EVIL, ".pi")) && fs.readdirSync(WS_EVIL).length === 0,
      `${res.status} ${JSON.stringify(res.body)}`,
    );
  }
  const viewerInboxGet = await call("GET", `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS)}`, { headers: withRemote({ cookie }) });
  const viewerInboxPut = await call("PUT", `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS)}`, { headers: withRemote(cookieHeaders), body: { content: "# viewer write\n" } });
  check(
    "boot-inbox 非 operator：GET/PUT 403 operator_required 且文件未变",
    viewerInboxGet.status === 403 &&
      viewerInboxGet.body?.error?.code === "operator_required" &&
      viewerInboxPut.status === 403 &&
      viewerInboxPut.body?.error?.code === "operator_required" &&
      fs.readFileSync(path.join(WS, ".pi", "boot", "INBOX.md"), "utf8") === "",
    `${viewerInboxGet.status}/${viewerInboxPut.status}`,
  );
  const noCsrfInbox = await call("PUT", `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS)}`, {
    headers: { cookie, "content-type": "application/json" },
    body: { content: "# no csrf\n" },
  });
  check(
    "boot-inbox cookie PUT 缺 CSRF：403 csrf 且文件未变",
    noCsrfInbox.status === 403 && noCsrfInbox.body?.error?.code === "csrf" && fs.readFileSync(path.join(WS, ".pi", "boot", "INBOX.md"), "utf8") === "",
    `${noCsrfInbox.status}`,
  );
  const inboxBadShapes = [
    ["缺 content", {}, 400],
    ["content 非字符串", { content: 7 }, 400],
    ["带 pointers 只读字段", { content: "x", pointers: "hack" }, 400],
    ["带 pointersContent 只读字段", { content: "x", pointersContent: "hack" }, 400],
    ["带 cwd 覆盖", { content: "x", cwd: WS2 }, 400],
  ];
  for (const [label, body, wantStatus] of inboxBadShapes) {
    const res = await call("PUT", `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS)}`, { headers: cookieHeaders, body });
    check(
      `PUT boot-inbox 形状负控（${label}）：${wantStatus} invalid_boot_content 且 pointers/INBOX 未变`,
      res.status === wantStatus &&
        res.body?.error?.code === "invalid_boot_content" &&
        fs.readFileSync(pointersFile, "utf8") === INITIAL_POINTERS &&
        fs.readFileSync(path.join(WS, ".pi", "boot", "INBOX.md"), "utf8") === "",
      `${res.status} ${JSON.stringify(res.body)}`,
    );
  }
  const tooBigInbox = await call("PUT", `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS)}`, {
    headers: cookieHeaders,
    body: { content: "b".repeat(262_145) },
  });
  check(
    "PUT INBOX > 256 KiB：413 body_too_large 且文件未变",
    tooBigInbox.status === 413 && tooBigInbox.body?.error?.code === "body_too_large" && fs.readFileSync(path.join(WS, ".pi", "boot", "INBOX.md"), "utf8") === "",
    `${tooBigInbox.status}`,
  );
  const invalidJsonInbox = await call("PUT", `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS)}`, {
    headers: { ...cookieHeaders, "content-type": "application/json" },
    rawBody: "{",
  });
  check("PUT boot-inbox body 非 JSON：400 invalid_json", invalidJsonInbox.status === 400 && invalidJsonInbox.body?.error?.code === "invalid_json");

  // ---------- 10) 工作区内部符号链接逃逸 → 403 path_not_allowed（不写外部） ----------
  const symBootGet = await call("GET", `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS_SYM)}`);
  const symBootPut = await call("PUT", `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS_SYM)}`, { headers: cookieHeaders, body: { content: "# escape\n" } });
  check(
    ".pi/boot 为指向外部目录（含兄弟前缀目标）的 symlink：GET/PUT 403 path_not_allowed，外部目录未新增文件",
    symBootGet.status === 403 &&
      symBootGet.body?.error?.code === "path_not_allowed" &&
      symBootPut.status === 403 &&
      symBootPut.body?.error?.code === "path_not_allowed" &&
      !fs.existsSync(path.join(OUTSIDE, "INBOX.md")) &&
      !fs.existsSync(path.join(WS_EVIL, "INBOX.md")),
    `${symBootGet.status}/${symBootPut.status}`,
  );
  const symInboxGet = await call("GET", `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS_SYM2)}`);
  const symInboxPut = await call("PUT", `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS_SYM2)}`, { headers: cookieHeaders, body: { content: "# escape inbox\n" } });
  check(
    "INBOX.md 为指向外部文件的 symlink：GET/PUT 403 path_not_allowed，外部文件未被读/写",
    symInboxGet.status === 403 &&
      symInboxGet.body?.error?.code === "path_not_allowed" &&
      symInboxPut.status === 403 &&
      symInboxPut.body?.error?.code === "path_not_allowed" &&
      fs.readFileSync(SECRET_FILE, "utf8") === "secret-content\n" &&
      listBackups(path.join(WS_SYM2, ".pi", "boot"), "INBOX.md").length === 0,
    `${symInboxGet.status}/${symInboxPut.status}`,
  );
  const symPtrGet = await call("GET", `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS_SYM3)}`);
  check(
    "pointers 为指向外部文件的 symlink：GET 403 path_not_allowed（只读面同样拒绝）",
    symPtrGet.status === 403 && symPtrGet.body?.error?.code === "path_not_allowed" && fs.readFileSync(SECRET_FILE, "utf8") === "secret-content\n",
    `${symPtrGet.status}`,
  );

  // ---------- 11) 本地校验语义：别名表/@at/重复 cwd 的 errors 与 warnings ----------
  const badAt = await call("PUT", "/v1/ops/boot-list", {
    headers: cookieHeaders,
    body: { listContent: "@at 2026-13-99T99:99\nplugin\n", validateOnly: true },
  });
  check(
    "本地校验：坏 @at → ok:false, errors 带行号与「不是合法日期时间」",
    badAt.status === 200 &&
      badAt.body?.validation?.available === true &&
      badAt.body?.validation?.ok === false &&
      badAt.body?.validation?.exitCode === 2 &&
      badAt.body?.validation?.errors?.some((e) => e.line === 1 && String(e.message).includes("不是合法日期时间")),
    JSON.stringify(badAt.body?.validation?.errors),
  );
  const dupAt = await call("PUT", "/v1/ops/boot-list", {
    headers: cookieHeaders,
    body: { listContent: "@at 2026-12-23T09:00\n@at 2026-12-24T09:00\nplugin\n", validateOnly: true },
  });
  check(
    "本地校验：@at 出现两次 → ok:false，errors 含「@at 只能出现一次」",
    dupAt.body?.validation?.ok === false &&
      dupAt.body?.validation?.errors?.some((e) => e.line === 2 && String(e.message).includes("@at 只能出现一次")),
    JSON.stringify(dupAt.body?.validation?.errors),
  );
  const dupAlias = await call("PUT", "/v1/ops/boot-list", {
    headers: cookieHeaders,
    body: {
      listContent: "plugin\n",
      aliasesContent: `plugin\t${pluginPath}\nplugin\t/tmp/other\n`,
      validateOnly: true,
    },
  });
  check(
    "本地校验：重复别名 → ok:false，errors 指向别名表行 2 且带「别名重复」",
    dupAlias.body?.validation?.ok === false &&
      dupAlias.body?.validation?.errors?.some(
        (e) => String(e.file).endsWith("boot-aliases.tsv") && e.line === 2 && String(e.message).includes("别名重复"),
      ),
    JSON.stringify(dupAlias.body?.validation?.errors),
  );
  const dupCwd = await call("PUT", "/v1/ops/boot-list", {
    headers: cookieHeaders,
    body: { listContent: "plugin plugin\n", validateOnly: true },
  });
  check(
    "本地校验：同一 cwd 重复出现只 warning（ok:true, sessions 1）",
    dupCwd.body?.validation?.ok === true &&
      dupCwd.body?.validation?.sessions?.length === 1 &&
      dupCwd.body?.validation?.warnings?.some((w) => w.line === 1 && String(w.message).includes("重复项目 plugin")),
    JSON.stringify({ ok: dupCwd.body?.validation?.ok, warnings: dupCwd.body?.validation?.warnings }),
  );
} finally {
  await hub.close().catch(() => {});
}

// ---------- 12) --selftest：变异实现副本 → 断言必红 ----------
if (SELFTEST) {
  const editFile = (dir, rel, mutate) => {
    const file = path.join(dir, rel);
    const source = fs.readFileSync(file, "utf8");
    const mutated = mutate(source);
    if (mutated === source) return false;
    fs.writeFileSync(file, mutated);
    return true;
  };
  async function mutateAndProbe(label, mutate, probe) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-boot-gui-mut-"));
    try {
      fs.cpSync(SRC, path.join(dir, "src"), { recursive: true });
      fs.copyFileSync(path.join(HUB, "package.json"), path.join(dir, "package.json"));
      const modules = path.join(HUB, "node_modules");
      // T9：boot 语义已迁到插件 `pi-auto-boot/contract`；阴控要变异契约实现，所以把该包复制进临时
      // node_modules（其余依赖照旧软链共享），否则改不到真契约。
      if (fs.existsSync(modules)) {
        const tempModules = path.join(dir, "node_modules");
        fs.mkdirSync(tempModules, { recursive: true });
        for (const ent of fs.readdirSync(modules)) {
          if (ent === "pi-auto-boot") continue;
          fs.symlinkSync(path.join(modules, ent), path.join(tempModules, ent));
        }
        const bootPkg = path.join(modules, "pi-auto-boot");
        if (fs.existsSync(bootPkg)) {
          fs.cpSync(bootPkg, path.join(tempModules, "pi-auto-boot"), {
            recursive: true,
            filter: (src) => !path.relative(bootPkg, src).split(path.sep).includes("node_modules"),
          });
        }
      }
      if (!mutate(dir)) throw new Error(`${label}：变异锚点不命中`);
      const mod = await import(pathToFileURL(path.join(dir, "src", "server.mjs")).href);
      const out = await probe(mod);
      check(`阴控：${label} ⇒ 对应断言必红`, out.red === true, out.detail ?? "");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  await mutateAndProbe(
    "把 requireOperator 放开（远端 viewer cookie 可读开机名单）",
    (dir) =>
      editFile(dir, "src/server.mjs", (src) => {
        const anchor =
          '  const requireOperator = (req, auth) => {\n    if (!isOperator(req, auth)) throw new HttpError(403, "operator authorization required", "operator_required");\n  };';
        return src.includes(anchor) ? src.replace(anchor, "  const requireOperator = () => {};") : src;
      }),
    async (mod) => {
      const h = await bootHub(mod.createHubServer);
      try {
        const res = await h.call("GET", "/v1/ops/boot-list", { headers: withRemote({ cookie: h.cookie }) });
        return { red: !(res.status === 403 && res.body?.error?.code === "operator_required"), detail: `远端 viewer GET /v1/ops/boot-list ⇒ ${res.status}` };
      } finally {
        await h.hub.close().catch(() => {});
      }
    },
  );

  await mutateAndProbe(
    "把校验器不可用写死 ok:true（伪造 ok:true）",
    (dir) =>
      editFile(dir, "node_modules/pi-auto-boot/src/contract.mjs", (src) =>
        src.includes("    available: false,\n    ok: null,")
          ? src.replace("    available: false,\n    ok: null,", "    available: false,\n    ok: true,")
          : src,
      ),
    async (mod) => {
      process.env.PI_HUB_BOOT_VALIDATE_BIN = "/nonexistent/boot-gui-mut-missing";
      try {
        const h = await bootHub(mod.createHubServer);
        try {
          const res = await h.call("GET", "/v1/ops/boot-list");
          return {
            red: res.status === 200 && res.body?.validation?.ok !== null,
            detail: `校验器找不到时 validation.ok=${JSON.stringify(res.body?.validation?.ok)}`,
          };
        } finally {
          await h.hub.close().catch(() => {});
        }
      } finally {
        delete process.env.PI_HUB_BOOT_VALIDATE_BIN;
      }
    },
  );

  await mutateAndProbe(
    "把本地校验写死 ok:true（本地校验不报错）",
    (dir) =>
      editFile(dir, "node_modules/pi-auto-boot/src/contract.mjs", (src) =>
        src.includes("  return { ok: errors.length === 0, errors, warnings, sessions };")
          ? src.replace("  return { ok: errors.length === 0, errors, warnings, sessions };", "  return { ok: true, errors, warnings, sessions };")
          : src,
      ),
    async (mod) => {
      const h = await bootHub(mod.createHubServer);
      try {
        const res = await h.call("PUT", "/v1/ops/boot-list", {
          headers: h.cookieHeaders,
          body: { listContent: "plugin nope\n", validateOnly: true },
        });
        return {
          red: res.body?.validation?.ok !== false,
          detail: `本地校验未知别名试算 ok=${JSON.stringify(res.body?.validation?.ok)} errors=${JSON.stringify(res.body?.validation?.errors)}`,
        };
      } finally {
        await h.hub.close().catch(() => {});
      }
    },
  );

  await mutateAndProbe(
    "去掉符号链接与 realpath 边界闸（INBOX symlink 逃逸不再 403）",
    (dir) =>
      editFile(dir, "node_modules/pi-auto-boot/src/contract.mjs", (src) => {
        let next = src.split("if (lst.isSymbolicLink()) {").join("if (false) {");
        next = next.split("if (path.dirname(real) !== bootInfo.bootDir || path.basename(real) !== name) {").join("if (false) {");
        return next;
      }),
    async (mod) => {
      const h = await bootHub(mod.createHubServer);
      try {
        const res = await h.call("GET", `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS_SYM2)}`);
        const leaked = res.status === 200 && String(res.body?.inbox?.content ?? "").includes("secret-content");
        return { red: leaked || res.status !== 403, detail: `symlink INBOX GET ⇒ ${res.status} content=${JSON.stringify(res.body?.inbox?.content ?? null)}` };
      } finally {
        await h.hub.close().catch(() => {});
      }
    },
  );

  await mutateAndProbe(
    "把 INBOX 内容相同短路回旧形状（未变内容不写盘，mtime 不刷新）",
    (dir) =>
      editFile(dir, "node_modules/pi-auto-boot/src/contract.mjs", (src) =>
        src.includes("  writeAtomic(target.filePath, body.content);\n  const view = inspectBootInbox")
          ? src.replace(
              "  writeAtomic(target.filePath, body.content);\n  const view = inspectBootInbox",
              "  if (!same) writeAtomic(target.filePath, body.content);\n  const view = inspectBootInbox",
            )
          : src,
      ),
    async (mod) => {
      const h = await bootHub(mod.createHubServer);
      try {
        const file = path.join(WS2, ".pi", "boot", "INBOX.md");
        const content = "# same-content probe\n";
        const first = await h.call("PUT", `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS2)}`, {
          headers: h.cookieHeaders,
          body: { content },
        });
        if (first.status !== 200) return { red: false, detail: `首次 PUT 失败 status=${first.status}` };
        const old = Date.now() - BOOT_INBOX_STALE_MS - 60_000;
        fs.utimesSync(file, new Date(old), new Date(old));
        const res = await h.call("PUT", `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS2)}`, {
          headers: h.cookieHeaders,
          body: { content },
        });
        const refreshed =
          res.status === 200 &&
          res.body?.changed === false &&
          res.body?.inbox?.mtimeMs > old &&
          res.body?.inbox?.state === "pending";
        return {
          red: !refreshed,
          detail: `同内容 PUT status=${res.status} changed=${res.body?.changed} mtimeMs=${res.body?.inbox?.mtimeMs} state=${res.body?.inbox?.state}`,
        };
      } finally {
        await h.hub.close().catch(() => {});
      }
    },
  );

  await mutateAndProbe(
    "去掉保存前备份（boot-list 覆盖不再生成 .bak）",
    (dir) =>
      editFile(dir, "node_modules/pi-auto-boot/src/contract.mjs", (src) =>
        src.includes("      const backup = backupExisting(target.filePath, item.maxKeep);\n      if (backup) backups.push(backup);")
          ? src.replace(
              "      const backup = backupExisting(target.filePath, item.maxKeep);\n      if (backup) backups.push(backup);",
              "      const backup = null;\n      if (backup) backups.push(backup);",
            )
          : src,
      ),
    async (mod) => {
      const h = await bootHub(mod.createHubServer);
      try {
        const res = await h.call("PUT", "/v1/ops/boot-list", {
          headers: h.cookieHeaders,
          body: { listContent: `# mutated-backup-probe\n` },
        });
        const okBackup = res.status === 200 && res.body?.saved === true && (res.body?.backups?.length ?? 0) >= 1;
        return { red: !okBackup, detail: `PUT 保存 backups=${JSON.stringify(res.body?.backups ?? [])}` };
      } finally {
        await h.hub.close().catch(() => {});
      }
    },
  );
}

try {
  fs.rmSync(ROOT, { recursive: true, force: true });
} catch {
  /* 清理失败不影响结论 */
}

if (failures > 0) {
  console.log(`BOOT-GUI: FAIL（${failures} 条失败）`);
  process.exit(1);
}
console.log("BOOT-GUI: OK");
