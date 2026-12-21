#!/usr/bin/env node
/**
 * `GET|HEAD /v1/files` 与 `GET /v1/files/list`（PLAN file-download-r1 §2.1 / §2.2）。
 *
 * 真临时目录夹具 + 真 http server（127.0.0.1:0，不 spawn pi、不碰公网、不动用户真实
 * uploads/会话库）。覆盖：
 *   - 允许根：UPLOAD_DIR 子树、会话 cwd 子树、cwd 外的绝对路径、`../` 逃逸、
 *     指向 cwd 外的符号链接、目录、不存在、`PI_HUB_ALLOW_SESSION_FILES=0`、session 不存在；
 *   - Range：`bytes=0-9` / `bytes=10-` / `bytes=-5` / 越界 416 / 多段与坏语法 416 / HEAD；
 *   - 列举：排序（目录先 + mtime 降序 + 名字升序）、隐藏文件开关、`.git` 跳过、limit/truncated、
 *     `..` 与绝对 dir 400；
 *   - 两道纵深（FINAL-REVIEW P1-1）：`session` 根只给主令牌/设备令牌（cookie → 403
 *     `session_files_require_token`，UPLOAD_DIR 根对 cookie 仍可用）；CONFIG_DIR/AGENT_DIR 子树
 *     无论哪种身份都 403 `path_not_allowed`（含指向它们的符号链接）且不出现在列举里；
 *   - 坏样本自证：同一断言对越界样本必须红（断言不是恒绿）。
 *
 * 夹具形状：假 HOME（`TMP/home`）= 会话 cwd，`CONFIG_DIR` / `AGENT_DIR` 长在它里面——
 * 就是「会话 cwd 是 `$HOME`」的真实形状，不碰用户真实的 `~/.config` / `~/.pi`。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-files-"));
// 隔离必须在 import src/* 之前完成：config.mjs 在 import 期就把几个目录读成常量。
const HOME_DIR = path.join(TMP, "home");
process.env.PI_HUB_CONFIG_DIR = path.join(HOME_DIR, ".config", "pi-hub");
process.env.PI_HUB_AGENT_DIR = path.join(HOME_DIR, ".pi", "agent");
process.env.PI_HUB_UPLOAD_DIR = path.join(TMP, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = path.join(TMP, "sessions");
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_ALLOW_SESSION_FILES;
for (const dir of [
  process.env.PI_HUB_CONFIG_DIR,
  process.env.PI_HUB_AGENT_DIR,
  process.env.PI_HUB_UPLOAD_DIR,
  process.env.PI_CODING_AGENT_SESSION_DIR,
]) {
  fs.mkdirSync(dir, { recursive: true });
}

const { writeSessionFixture } = await import("./_isolate.mjs");
const { contentDisposition, etagFor, listEntries, listFiles, rangeFor, resolveDownloadRoot, resolveListRoot } = await import("../src/files.mjs");
const { findSession } = await import("../src/sessions-index.mjs");
const { AGENT_DIR, CONFIG_DIR, UPLOAD_DIR } = await import("../src/config.mjs");
const { createHubServer } = await import("../src/server.mjs");

let failures = 0;
let passes = 0;
const check = (name, ok, detail = "") => {
  if (ok) passes++;
  else failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
/** 同一断言作用于「合法样本」与「坏样本」：好样本必须绿、坏样本必须红（自证断言不恒绿）。 */
const assertPair = (name, assert, good, bad) => {
  check(`${name}｜合法样本`, assert(good) === true, JSON.stringify(good));
  check(`${name}｜坏样本自证`, assert(bad) === false, JSON.stringify(bad));
};

// ---------- 夹具 ----------
const SESSION_ID = "11111111-1111-4111-8111-111111111111";
// 会话 cwd 就是假 HOME：CONFIG_DIR/AGENT_DIR 天然落在允许根里（P1-1 的真实形状）。
const CWD = HOME_DIR;
const OUTSIDE = path.join(TMP, "outside");
const UPLOADS = UPLOAD_DIR;
const peer = (...p) => path.join(...p);
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};

write(peer(UPLOADS, "hello.txt"), "0123456789"); // 10 B，Range 用
write(peer(UPLOADS, "exports", "report.html"), "<html>export</html>");
write(peer(UPLOADS, "empty.txt"), "");
write(peer(CWD, "docs", "a.md"), "# a");
write(peer(CWD, "docs", "b.png"), "png");
write(peer(CWD, "notes.txt"), "cwd notes");
fs.mkdirSync(peer(CWD, "only-dir"), { recursive: true });
fs.mkdirSync(OUTSIDE, { recursive: true });
write(peer(OUTSIDE, "secret.txt"), "outside secret");
fs.symlinkSync(peer(OUTSIDE, "secret.txt"), peer(CWD, "secret-link.txt"));
// denylist 夹具：假 CONFIG_DIR 里放主令牌形状的文件、假 AGENT_DIR 里放 provider key 形状的文件，
// 再加一个**符号链接**指向 CONFIG_DIR（链接本身不在 denylist 里，只有 realpath 能看出来）。
write(peer(CONFIG_DIR, "token"), "primary-token-placeholder\n");
write(peer(AGENT_DIR, "auth.json"), '{"openai":{"key":"sk-test-not-a-real-key"}}');
fs.symlinkSync(CONFIG_DIR, peer(CWD, "cfg-link"));
// handoff brief 窄口夹具（AGENT_DIR/state/agent-handoff/briefs）：合法直接 .md + 各类坏样本。
const BRIEFS = peer(AGENT_DIR, "state", "agent-handoff", "briefs");
const BRIEF = write(peer(BRIEFS, "53bff8882b13-8813c0ef.md"), "# Handoff brief\nhello-brief\n");
write(peer(BRIEFS, "auth.json"), '{"openai":{"key":"sk-brief-denied"}}');
write(peer(BRIEFS, "notes.txt"), "not markdown");
write(peer(BRIEFS, "bad name.md"), "# bad name");
write(peer(BRIEFS, "subdir", "nested.md"), "# nested");
fs.symlinkSync(peer(OUTSIDE, "secret.txt"), peer(BRIEFS, "escape.md"));
write(peer(AGENT_DIR, "state", "agent-handoff", "other", "other.md"), "# other state");

// 排序夹具：目录 subdir(500) / b.txt(3000) / .env(2000) / c0,c1(1500) / a.txt(1000)
const LIST = peer(CWD, "list");
write(peer(LIST, ".git", "config"), "gitconfig");
write(peer(LIST, ".env"), "SECRET=1");
write(peer(LIST, "a.txt"), "a");
write(peer(LIST, "b.txt"), "b");
write(peer(LIST, "c0.txt"), "0");
write(peer(LIST, "c1.txt"), "1");
fs.mkdirSync(peer(LIST, "subdir"), { recursive: true });
const stamp = (file, seconds) => fs.utimesSync(file, seconds, seconds);
stamp(peer(LIST, "a.txt"), 1000);
stamp(peer(LIST, "b.txt"), 3000);
stamp(peer(LIST, ".env"), 2000);
stamp(peer(LIST, "c0.txt"), 1500);
stamp(peer(LIST, "c1.txt"), 1500);
stamp(peer(LIST, "subdir"), 500);

const sessionFile = writeSessionFixture(SESSION_ID, CWD);
const find = (id) => findSession(id);
const resolveDownload = (p, sessionId = SESSION_ID, env = process.env) =>
  resolveDownloadRoot({ path: p, sessionId, uploadDir: UPLOAD_DIR, findSession: find, env });
const errorCode = (fn) => {
  try {
    fn();
    return null;
  } catch (err) {
    return err.code ?? `status:${err.status}`;
  }
};

const hub = createHubServer();
const { port } = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${port}`;
const auth = { authorization: `Bearer ${hub.token}` };
const get = (p, headers = {}) => fetch(base + p, { headers: { ...auth, ...headers } });
const q = (value) => encodeURIComponent(value);

try {
  // ---------- 夹具自检（避免后面所有断言都建在空目录上） ----------
  check("夹具自检：会话夹具可被 findSession 找到且带 cwd", find(SESSION_ID)?.cwd === CWD, `${sessionFile} cwd=${find(SESSION_ID)?.cwd}`);
  check("夹具自检：UPLOAD_DIR 是隔离临时目录", UPLOAD_DIR === process.env.PI_HUB_UPLOAD_DIR, UPLOAD_DIR);
  check("夹具自检：CONFIG_DIR/AGENT_DIR 都在假 HOME（会话 cwd）里面", CONFIG_DIR.startsWith(CWD + path.sep) && AGENT_DIR.startsWith(CWD + path.sep), `${CONFIG_DIR} / ${AGENT_DIR}`);
  check("夹具自检：假 CONFIG_DIR 里确有 token、假 AGENT_DIR 里确有 auth.json", fs.existsSync(peer(CONFIG_DIR, "token")) && fs.existsSync(peer(AGENT_DIR, "auth.json")));
  check("夹具自检：hello.txt 是 10 字节", fs.statSync(peer(UPLOADS, "hello.txt")).size === 10);

  // ---------- rangeFor ----------
  check("rangeFor 无 Range 头 → null（整段 200）", rangeFor(null, 10) === null && rangeFor("", 10) === null);
  {
    const r = rangeFor("bytes=0-9", 10);
    check("rangeFor bytes=0-9 / size 10 → {0,9}", r?.start === 0 && r?.end === 9, JSON.stringify(r));
    const open = rangeFor("bytes=10-", 100);
    check("rangeFor bytes=10- → 到末尾", open?.start === 10 && open?.end === 99, JSON.stringify(open));
    const suffix = rangeFor("bytes=-5", 100);
    check("rangeFor bytes=-5 → 最后 5 字节", suffix?.start === 95 && suffix?.end === 99, JSON.stringify(suffix));
    const suffixTooLong = rangeFor("bytes=-200", 100);
    check("rangeFor 后缀超过文件长度 → 整段（0-99，不是 416）", suffixTooLong?.start === 0 && suffixTooLong?.end === 99, JSON.stringify(suffixTooLong));
    const clamped = rangeFor("bytes=0-999", 10);
    check("rangeFor 末尾超出 size → 收到 size-1", clamped?.start === 0 && clamped?.end === 9, JSON.stringify(clamped));
    check("rangeFor bytes=0-0 → 单字节", rangeFor("bytes=0-0", 1)?.end === 0);
  }
  {
    const satisfiable = (r) => r !== null && r.invalid !== true;
    assertPair("rangeFor 起点越界", satisfiable, rangeFor("bytes=9-", 10), rangeFor("bytes=10-", 10));
    assertPair("rangeFor b<a", satisfiable, rangeFor("bytes=1-2", 10), rangeFor("bytes=5-2", 10));
    assertPair("rangeFor 多段", satisfiable, rangeFor("bytes=0-1", 10), rangeFor("bytes=0-1,4-5", 10));
    assertPair("rangeFor 语法", satisfiable, rangeFor("bytes=0-1", 10), rangeFor("bytes=abc", 10));
    assertPair("rangeFor 单位", satisfiable, rangeFor("bytes=0-1", 10), rangeFor("items=0-1", 10));
    assertPair("rangeFor 空文件", satisfiable, rangeFor("bytes=0-", 1), rangeFor("bytes=0-", 0));
    check("rangeFor bytes=-0 → 416（后缀 0 无意义）", rangeFor("bytes=-0", 10)?.invalid === true);
  }

  // ---------- etagFor / contentDisposition ----------
  check('etagFor 是 "<size>-<mtimeMs>"', etagFor({ size: 12, mtimeMs: 1700000000123.7 }) === '"12-1700000000123"', etagFor({ size: 12, mtimeMs: 1700000000123.7 }));
  {
    const plain = contentDisposition("/tmp/a b.txt");
    check("contentDisposition ASCII 名：filename 原样 + filename* 只转义空格", plain === `attachment; filename="a b.txt"; filename*=UTF-8''a%20b.txt`, plain);
    const cjk = contentDisposition("/tmp/报告 2026.pdf");
    check("contentDisposition 中文名：ASCII 回落 + filename* 百分号编码", /filename="__ 2026\.pdf"/.test(cjk) && cjk.includes("filename*=UTF-8''%E6%8A%A5%E5%91%8A%202026.pdf"), cjk);
    const quote = contentDisposition('/tmp/a"b\\c\n.txt');
    check("contentDisposition 引号/反斜杠/换行被替换（挡 header 注入）", /filename="a_b_c_\.txt"/.test(quote) && !quote.includes("\n"), quote);
    const rfc = contentDisposition("/tmp/a(b)*c.txt");
    check("contentDisposition RFC5987 里 '()* 也转义", rfc.includes("filename*=UTF-8''a%28b%29%2Ac.txt"), rfc);
  }

  // ---------- resolveDownloadRoot ----------
  {
    const uploadOnly = resolveDownload(peer(UPLOADS, "hello.txt"), null);
    check("根解析：无 session 时 UPLOAD_DIR 内文件 → kind=upload", uploadOnly.kind === "upload" && uploadOnly.real === fs.realpathSync(peer(UPLOADS, "hello.txt")), JSON.stringify(uploadOnly));
    // live 会话行只有 `cwd`（registry 的形状），与历史行同口径；回落到 registry 的链路由下面的 http 用例覆盖。
    const liveRow = resolveDownloadRoot({ path: "docs/a.md", sessionId: "live-1", uploadDir: UPLOAD_DIR, findSession: () => ({ id: "live-1", cwd: CWD }) });
    check("根解析：live 会话行（只给 cwd）与历史行同口径", liveRow.kind === "session" && liveRow.real === fs.realpathSync(peer(CWD, "docs", "a.md")), JSON.stringify(liveRow));
    const rel = resolveDownload("docs/a.md");
    check("根解析：相对 path 按会话 cwd 解析 → kind=session", rel.kind === "session" && rel.real === fs.realpathSync(peer(CWD, "docs", "a.md")), JSON.stringify(rel));
    const abs = resolveDownload(peer(CWD, "notes.txt"));
    check("根解析：cwd 内的绝对 path 也放行", abs.kind === "session" && abs.real === fs.realpathSync(peer(CWD, "notes.txt")));
    const uploadAbs = resolveDownload(peer(UPLOADS, "exports", "report.html"));
    check("根解析：带 session 时 UPLOAD_DIR 内的绝对 path 仍放行（kind=upload）", uploadAbs.kind === "upload", JSON.stringify(uploadAbs));
    const allowed = (p) => errorCode(() => resolveDownload(p)) === null;
    assertPair("根解析 边界（cwd 内 vs ../ 逃逸）", allowed, "docs/a.md", "../outside/secret.txt");
    assertPair("根解析 边界（cwd 内 vs 系统文件）", allowed, "docs/a.md", "/etc/passwd");
    assertPair("根解析 边界（cwd 内 vs 符号链接逃逸）", allowed, "docs/a.md", "secret-link.txt");
    check("根解析：`../` 逃逸 → 403 path_not_allowed", errorCode(() => resolveDownload("../outside/secret.txt")) === "path_not_allowed");
    check("根解析：符号链接指向 cwd 外 → 403 path_not_allowed", errorCode(() => resolveDownload("secret-link.txt")) === "path_not_allowed");
    check("根解析：cwd 外绝对路径 → 403 path_not_allowed", errorCode(() => resolveDownload("/etc/passwd")) === "path_not_allowed");
    check("根解析：目录 → 404 not_a_file", errorCode(() => resolveDownload("only-dir")) === "not_a_file");
    check("根解析：不存在 → 404 file_not_found", errorCode(() => resolveDownload("docs/nope.md")) === "file_not_found");
    check("根解析：缺 path → 400", (() => {
      try {
        resolveDownloadRoot({ path: "", sessionId: null, uploadDir: UPLOAD_DIR, findSession: find });
        return false;
      } catch (err) {
        return err.status === 400;
      }
    })());
    check("根解析：session 不存在 → 404 file_not_found", errorCode(() => resolveDownload("docs/a.md", "deadbeef-0000-4000-8000-000000000000")) === "file_not_found");
    check("根解析：UPLOAD_DIR 的兄弟目录不会被前缀比较放进来", errorCode(() => resolveDownload(peer(TMP, "uploads-evil", "x.txt"))) === "path_not_allowed");
  }
  {
    // PI_HUB_ALLOW_SESSION_FILES=0
    const env = { ...process.env, PI_HUB_ALLOW_SESSION_FILES: "0" };
    check("开关关闭：cwd 内的文件 → 403 session_files_disabled", errorCode(() => resolveDownload("notes.txt", SESSION_ID, env)) === "session_files_disabled");
    const uploadOnly = (() => {
      try {
        return resolveDownload(peer(UPLOADS, "hello.txt"), SESSION_ID, env);
      } catch {
        return null;
      }
    })();
    check("开关关闭：UPLOAD_DIR 内的文件仍可用（只关 cwd 根）", uploadOnly?.kind === "upload", JSON.stringify(uploadOnly));
    check("开关关闭：列举会话根 → 403 session_files_disabled", (() => {
      try {
        resolveListRoot({ sessionId: SESSION_ID, uploadDir: UPLOAD_DIR, findSession: find, env });
        return false;
      } catch (err) {
        return err.code === "session_files_disabled";
      }
    })());
    check("开关打开（默认）时同一路径可用（对照，证明上面不是恒红）", errorCode(() => resolveDownload("notes.txt")) === null);
  }

  // ---------- denylist（P1-1 纵深：CONFIG_DIR / AGENT_DIR 永不外泄） ----------
  {
    const denied = (p) => errorCode(() => resolveDownload(p)) === "path_not_allowed";
    check("denylist：cwd 内普通文件仍可下载（对照，证明下面不是恒红）", errorCode(() => resolveDownload("notes.txt")) === null);
    check("denylist：相对路径 .config/pi-hub/token → 403 path_not_allowed", denied(".config/pi-hub/token"));
    check("denylist：绝对路径 CONFIG_DIR/token → 403 path_not_allowed", denied(peer(CONFIG_DIR, "token")));
    check("denylist：符号链接 cfg-link → CONFIG_DIR/token → 403 path_not_allowed（靠 realpath 识破）", denied("cfg-link/token"));
    check("denylist：AGENT_DIR/auth.json → 403 path_not_allowed", denied(".pi/agent/auth.json"));
    // 可注入：把 denyRoots 换成无关目录，同一路径就放行 —— 证明拦住它的是 denylist 而不是别的判定。
    const injected = resolveDownloadRoot({
      path: ".config/pi-hub/token",
      sessionId: SESSION_ID,
      uploadDir: UPLOAD_DIR,
      findSession: find,
      denyRoots: [peer(TMP, "elsewhere")],
    });
    check("denylist：denyRoots 可注入（换成无关目录后同一路径放行）", injected.real === fs.realpathSync(peer(CONFIG_DIR, "token")), JSON.stringify(injected));
  }

  // ---------- handoff briefs 窄口径只读例外（user-todo-20261221-r3 web-files-403 闭环） ----------
  {
    const cookieBrief = resolveDownloadRoot({ path: BRIEF, sessionId: null, uploadDir: UPLOAD_DIR, findSession: find, allowSessionRoot: false });
    check(
      "brief 窄口：cookie 无 session 的绝对 brief 路径 → kind=brief，realpath/root 正确",
      cookieBrief.kind === "brief" && cookieBrief.root === fs.realpathSync(BRIEFS) && cookieBrief.real === fs.realpathSync(BRIEF),
      JSON.stringify(cookieBrief),
    );
    const sessionBrief = resolveDownloadRoot({ path: BRIEF, sessionId: SESSION_ID, uploadDir: UPLOAD_DIR, findSession: find, allowSessionRoot: false });
    check("brief 窄口：cookie 带 session 参数也不被 session_files_require_token 阻断", sessionBrief.kind === "brief", JSON.stringify(sessionBrief));
    const relBrief = path.relative(CWD, BRIEF);
    check("brief 窄口：相对路径不算 brief（按既有会话根/denylist 拒绝）", errorCode(() => resolveDownload(relBrief)) === "path_not_allowed" && errorCode(() => resolveDownloadRoot({ path: relBrief, sessionId: null, uploadDir: UPLOAD_DIR, findSession: find, allowSessionRoot: false })) !== null);
    const briefDenied = (p) =>
      errorCode(() => resolveDownloadRoot({ path: p, sessionId: null, uploadDir: UPLOAD_DIR, findSession: find, allowSessionRoot: false })) === "path_not_allowed";
    check("brief 窄口坏样本：同目录 auth.json → 403 path_not_allowed", briefDenied(peer(BRIEFS, "auth.json")));
    check("brief 窄口坏样本：同目录非 .md（notes.txt）→ 403 path_not_allowed", briefDenied(peer(BRIEFS, "notes.txt")));
    check("brief 窄口坏样本：同目录非法文件名（bad name.md）→ 403 path_not_allowed", briefDenied(peer(BRIEFS, "bad name.md")));
    check("brief 窄口坏样本：briefs 子目录本身 → 403 path_not_allowed", briefDenied(BRIEFS));
    check("brief 窄口坏样本：子目录里的 .md（subdir/nested.md）→ 403 path_not_allowed", briefDenied(peer(BRIEFS, "subdir", "nested.md")));
    check("brief 窄口坏样本：指向外部的符号链接 escape.md → 403 path_not_allowed", briefDenied(peer(BRIEFS, "escape.md")));
    check("brief 窄口坏样本：其它 state 目录（agent-handoff/other/other.md）→ 403 path_not_allowed", briefDenied(peer(AGENT_DIR, "state", "agent-handoff", "other", "other.md")));
    check("brief 窄口坏样本：AGENT_DIR/auth.json 仍 403 path_not_allowed", briefDenied(peer(AGENT_DIR, "auth.json")));
  }

  // ---------- 身份边界（P1-1 鉴权收窄：session 根需 token） ----------
  {
    const cookieDownload = (() => {
      try {
        return resolveDownloadRoot({ path: "notes.txt", sessionId: SESSION_ID, uploadDir: UPLOAD_DIR, findSession: find, allowSessionRoot: false });
      } catch (err) {
        return err;
      }
    })();
    check("身份边界：cookie 身份 + session=<id> → 403 session_files_require_token", cookieDownload?.status === 403 && cookieDownload?.code === "session_files_require_token", JSON.stringify(cookieDownload?.code ?? cookieDownload));
    const cookieUploads = resolveDownloadRoot({ path: peer(UPLOADS, "hello.txt"), sessionId: null, uploadDir: UPLOAD_DIR, findSession: find, allowSessionRoot: false });
    check("身份边界：cookie 身份仍可下载 UPLOAD_DIR 内的文件（Web 导出/分享不回归）", cookieUploads.kind === "upload", JSON.stringify(cookieUploads));
    const cookieUploadsList = resolveListRoot({ rootKind: "uploads", uploadDir: UPLOAD_DIR, findSession: find, allowSessionRoot: false });
    check("身份边界：cookie 身份仍可列举 root=uploads", cookieUploadsList.root === fs.realpathSync(UPLOADS) && cookieUploadsList.kind === "upload", JSON.stringify(cookieUploadsList));
    check("身份边界：cookie 身份列举 session 根 → 403 session_files_require_token", errorCode(() => resolveListRoot({ sessionId: SESSION_ID, uploadDir: UPLOAD_DIR, findSession: find, allowSessionRoot: false })) === "session_files_require_token");
    check("身份边界：主令牌（默认 allowSessionRoot=true）同一路径仍放行（对照）", errorCode(() => resolveDownload("notes.txt")) === null);
  }

  // ---------- listEntries / listFiles ----------
  {
    const plain = listEntries(LIST, { root: CWD, prefix: "list" });
    const names = plain.entries.map((e) => e.name);
    check("列举排序：目录先，然后 mtime 降序、名字升序", names.join(",") === "subdir,b.txt,c0.txt,c1.txt,a.txt", names.join(","));
    check("列举：默认跳过点文件（含 .env）与 .git", !names.includes(".env") && !names.includes(".git"), names.join(","));
    const withHidden = listEntries(LIST, { root: CWD, includeHidden: true, prefix: "list" });
    const hiddenNames = withHidden.entries.map((e) => e.name);
    check("列举 includeHidden=1 显示 .env，但 .git 永远不列", hiddenNames.includes(".env") && !hiddenNames.includes(".git"), hiddenNames.join(","));
    check("列举 includeHidden 时 .env 按 mtime 排（2000 → 第 3 位）", hiddenNames[2] === ".env", hiddenNames.join(","));
    const entry = withHidden.entries.find((e) => e.name === "a.txt");
    check("列举条目带 rel/isDir/size/mtime 且不泄漏绝对路径", entry?.rel === "list/a.txt" && entry.isDir === false && entry.size === 1 && !Number.isNaN(Date.parse(entry.mtime)) && !JSON.stringify(withHidden.entries).includes(TMP), JSON.stringify(entry));
    const capped = listEntries(LIST, { root: CWD, includeHidden: true, limit: 2 });
    check("列举 limit → entries 截断 + truncated=true", capped.entries.length === 2 && capped.truncated === true, `n=${capped.entries.length}`);
    const notCapped = listEntries(LIST, { root: CWD, includeHidden: true, limit: 500 });
    check("列举 limit 足够 → truncated=false", notCapped.truncated === false && notCapped.entries.length === 6, `n=${notCapped.entries.length}`);
  }
  {
    const root = resolveListRoot({ sessionId: SESSION_ID, uploadDir: UPLOAD_DIR, findSession: find }).root;
    const docs = listFiles({ root, dir: "docs" });
    check("listFiles：dir=docs → dir/parent 正确、rel 带前缀", docs.dir === "docs" && docs.parent === "" && docs.entries.every((e) => e.rel.startsWith("docs/")), JSON.stringify(docs).slice(0, 200));
    const atRoot = listFiles({ root });
    check("listFiles：根目录 → dir=\"\"、parent=null", atRoot.dir === "" && atRoot.parent === null, JSON.stringify({ dir: atRoot.dir, parent: atRoot.parent }));
    const deep = listFiles({ root, dir: "docs" });
    check("listFiles：只列一层（docs 里没有深层条目）", deep.entries.every((e) => !e.rel.includes("/", 5)), JSON.stringify(deep.entries.map((e) => e.rel)));
    check("listFiles：dir 含 .. → 400 invalid_dir", errorCode(() => listFiles({ root, dir: "../outside" })) === "invalid_dir");
    check("listFiles：绝对 dir → 400 invalid_dir", errorCode(() => listFiles({ root, dir: "/etc" })) === "invalid_dir");
    check("listFiles：不存在的 dir → 404 file_not_found", errorCode(() => listFiles({ root, dir: "nope" })) === "file_not_found");
    check("listFiles：目标是文件 → 404 not_a_dir", errorCode(() => listFiles({ root, dir: "notes.txt" })) === "not_a_dir");
    check("listFiles：符号链接逃逸的条目不出现在列举里", !listFiles({ root, dir: "" }).entries.some((e) => e.name === "secret-link.txt"), JSON.stringify(listFiles({ root, dir: "" }).entries.map((e) => e.name)));
  }
  {
    // denylist 在列举面的两道：目录自己命中 → 403；子条目的 realpath 命中 → 不列。
    const root = resolveListRoot({ sessionId: SESSION_ID, uploadDir: UPLOAD_DIR, findSession: find }).root;
    check("listFiles denylist：dir 命中 CONFIG_DIR → 403 path_not_allowed", errorCode(() => listFiles({ root, dir: ".config/pi-hub" })) === "path_not_allowed");
    check("listFiles denylist：dir 命中 AGENT_DIR → 403 path_not_allowed", errorCode(() => listFiles({ root, dir: ".pi/agent" })) === "path_not_allowed");
    const dotConfig = listFiles({ root, dir: ".config", includeHidden: true });
    check("listFiles denylist：列举 .config 不列 pi-hub（子目录 realpath 命中）", dotConfig.entries.every((e) => e.name !== "pi-hub"), JSON.stringify(dotConfig.entries.map((e) => e.name)));
    const dotPi = listFiles({ root, dir: ".pi", includeHidden: true });
    check("listFiles denylist：列举 .pi 不列 agent（子目录 realpath 命中）", dotPi.entries.every((e) => e.name !== "agent"), JSON.stringify(dotPi.entries.map((e) => e.name)));
    const atHome = listFiles({ root, includeHidden: true });
    check("listFiles denylist：列举根不列指向 CONFIG_DIR 的符号链接 cfg-link", atHome.entries.every((e) => e.name !== "cfg-link"), JSON.stringify(atHome.entries.map((e) => e.name)));
    check("listFiles denylist：.config 里其它目录照旧可列（不误伤）", listFiles({ root, dir: ".config", includeHidden: true }).dir === ".config");
  }

  // ---------- HTTP：GET|HEAD /v1/files ----------
  {
    const res = await get(`/v1/files?path=${q(peer(UPLOADS, "hello.txt"))}`);
    const body = await res.text();
    check("HTTP 旧行为：UPLOAD_DIR 内文件仍 200 且内容完整", res.status === 200 && body === "0123456789", `status=${res.status} len=${body.length}`);
    check("HTTP 头：accept-ranges/etag/last-modified/content-disposition/content-length 齐", res.headers.get("accept-ranges") === "bytes" && res.headers.get("etag") === etagFor(fs.statSync(peer(UPLOADS, "hello.txt"))) && Boolean(res.headers.get("last-modified")) && res.headers.get("content-disposition")?.startsWith("attachment;") && res.headers.get("content-length") === "10", JSON.stringify({ ar: res.headers.get("accept-ranges"), etag: res.headers.get("etag"), cd: res.headers.get("content-disposition"), cl: res.headers.get("content-length") }));
    check("HTTP 头：content-type 来自 mimeForFile（.txt → text/plain）", (res.headers.get("content-type") ?? "").startsWith("text/plain"), res.headers.get("content-type"));
  }
  {
    const res = await get(`/v1/files?path=${q(peer(UPLOADS, "hello.txt"))}`, { range: "bytes=0-9" });
    const body = await res.text();
    check("HTTP Range bytes=0-9（整个 10 B 文件）→ 206 + 10 字节", res.status === 206 && body.length === 10 && body === "0123456789", `status=${res.status} len=${body.length}`);
    check("HTTP 206 带 content-range: bytes 0-9/10", res.headers.get("content-range") === "bytes 0-9/10", res.headers.get("content-range"));
    const half = await get(`/v1/files?path=${q(peer(UPLOADS, "hello.txt"))}`, { range: "bytes=-5" });
    const halfBody = await half.text();
    check("HTTP Range bytes=-5 → 最后 5 字节", half.status === 206 && halfBody === "56789" && half.headers.get("content-range") === "bytes 5-9/10", `status=${half.status} body=${halfBody}`);
    const from = await get(`/v1/files?path=${q(peer(UPLOADS, "hello.txt"))}`, { range: "bytes=3-" });
    check("HTTP Range bytes=3- → 206 + content-range 3-9/10", from.status === 206 && (await from.text()) === "3456789", `status=${from.status}`);
    const bad = await get(`/v1/files?path=${q(peer(UPLOADS, "hello.txt"))}`, { range: "bytes=10-" });
    const badBody = await bad.text();
    check("HTTP Range 越界 → 416 + content-range: bytes */10", bad.status === 416 && bad.headers.get("content-range") === "bytes */10" && badBody === "", `status=${bad.status} body=${badBody.slice(0, 40)}`);
    const multi = await get(`/v1/files?path=${q(peer(UPLOADS, "hello.txt"))}`, { range: "bytes=0-1,4-5" });
    check("HTTP 多段 Range → 416（不拼 multipart）", multi.status === 416, `status=${multi.status}`);
    const badSyntax = await get(`/v1/files?path=${q(peer(UPLOADS, "hello.txt"))}`, { range: "bytes=abc" });
    check("HTTP 坏语法 Range → 416", badSyntax.status === 416, `status=${badSyntax.status}`);
    const emptyRange = await get(`/v1/files?path=${q(peer(UPLOADS, "empty.txt"))}`, { range: "bytes=0-" });
    check("HTTP 空文件带 Range → 416 + bytes */0", emptyRange.status === 416 && emptyRange.headers.get("content-range") === "bytes */0", `status=${emptyRange.status}`);
  }
  {
    const head = await fetch(`${base}/v1/files?path=${q(peer(UPLOADS, "hello.txt"))}`, { method: "HEAD", headers: auth });
    const headBody = await head.text();
    check("HTTP HEAD：200、无 body、content-length 正确", head.status === 200 && headBody === "" && head.headers.get("content-length") === "10" && head.headers.get("accept-ranges") === "bytes", `status=${head.status} body=${headBody.length} cl=${head.headers.get("content-length")}`);
    const headRange = await fetch(`${base}/v1/files?path=${q(peer(UPLOADS, "hello.txt"))}`, { method: "HEAD", headers: { ...auth, range: "bytes=0-4" } });
    check("HTTP HEAD + Range：206、content-length 5、无 body", headRange.status === 206 && (await headRange.text()) === "" && headRange.headers.get("content-length") === "5", `status=${headRange.status} cl=${headRange.headers.get("content-length")}`);
  }
  {
    const res = await get(`/v1/files?session=${SESSION_ID}&path=${q("docs/a.md")}`);
    const body = await res.text();
    check("HTTP 会话根：session=<id>&path=docs/a.md → 200 且内容正确", res.status === 200 && body === "# a", `status=${res.status} body=${body}`);
    const escape = await get(`/v1/files?session=${SESSION_ID}&path=${q("../outside/secret.txt")}`);
    const escapeBody = await escape.json();
    check("HTTP 会话根：../ 逃逸 → 403 path_not_allowed", escape.status === 403 && escapeBody.error?.code === "path_not_allowed", `status=${escape.status} ${JSON.stringify(escapeBody).slice(0, 120)}`);
    const link = await get(`/v1/files?session=${SESSION_ID}&path=${q("secret-link.txt")}`);
    check("HTTP 会话根：符号链接逃逸 → 403 path_not_allowed", link.status === 403 && (await link.json()).error?.code === "path_not_allowed");
    const dir = await get(`/v1/files?session=${SESSION_ID}&path=${q("only-dir")}`);
    check("HTTP 会话根：目录 → 404 not_a_file", dir.status === 404 && (await dir.json()).error?.code === "not_a_file");
    const missingSession = await get(`/v1/files?session=deadbeef-0000-4000-8000-000000000000&path=${q("docs/a.md")}`);
    check("HTTP 会话根：session 不存在 → 404 file_not_found", missingSession.status === 404 && (await missingSession.json()).error?.code === "file_not_found");
    const noPath = await get("/v1/files");
    check("HTTP 缺 path → 400", noPath.status === 400, `status=${noPath.status}`);
    await noPath.text();
  }
  {
    // live 会话（刚建、还没写进会话文件）：server 用 findSession ?? registry.get 回落。
    hub.registry.live.set("live-session-1", { id: "live-session-1", cwd: CWD, closed: false, close() {} });
    try {
      const res = await get(`/v1/files?session=live-session-1&path=${q("docs/a.md")}`);
      check("HTTP 会话根：live 会话（未落盘）回落 registry → 200", res.status === 200 && (await res.text()) === "# a", `status=${res.status}`);
      const listed = await get("/v1/files/list?session=live-session-1&dir=docs");
      check("HTTP list：live 会话回落 registry → 200", listed.status === 200 && (await listed.json()).root === fs.realpathSync(CWD), `status=${listed.status}`);
    } finally {
      hub.registry.live.delete("live-session-1");
    }
  }
  {
    process.env.PI_HUB_ALLOW_SESSION_FILES = "0";
    try {
      const disabled = await get(`/v1/files?session=${SESSION_ID}&path=${q("notes.txt")}`);
      const body = await disabled.json();
      check("HTTP 开关关闭：会话 cwd 文件 → 403 session_files_disabled", disabled.status === 403 && body.error?.code === "session_files_disabled", `status=${disabled.status} ${JSON.stringify(body).slice(0, 120)}`);
      const stillUpload = await get(`/v1/files?session=${SESSION_ID}&path=${q(peer(UPLOADS, "hello.txt"))}`);
      check("HTTP 开关关闭：UPLOAD_DIR 内文件仍 200（只关 cwd 根）", stillUpload.status === 200 && (await stillUpload.text()) === "0123456789", `status=${stillUpload.status}`);
    } finally {
      delete process.env.PI_HUB_ALLOW_SESSION_FILES;
    }
  }
  {
    const unauth = await fetch(`${base}/v1/files?path=${q(peer(UPLOADS, "hello.txt"))}`);
    check("HTTP 未登录 → 401（文件面不裸奔）", unauth.status === 401, `status=${unauth.status}`);
    await unauth.text();
  }

  // ---------- HTTP：GET /v1/files/list ----------
  {
    const res = await get(`/v1/files/list?session=${SESSION_ID}&dir=list`);
    const body = await res.json();
    check("HTTP list：200 {root,dir,parent,entries,truncated}", res.status === 200 && body.root === fs.realpathSync(CWD) && body.dir === "list" && body.parent === "" && Array.isArray(body.entries) && body.truncated === false, JSON.stringify(body).slice(0, 200));
    check("HTTP list：排序与默认隐藏一致", body.entries.map((e) => e.name).join(",") === "subdir,b.txt,c0.txt,c1.txt,a.txt", body.entries.map((e) => e.name).join(","));
    const hidden = await get(`/v1/files/list?session=${SESSION_ID}&dir=list&includeHidden=1`);
    const hiddenBody = await hidden.json();
    check("HTTP list：includeHidden=1 带 .env、仍不带 .git", hiddenBody.entries.some((e) => e.name === ".env") && !hiddenBody.entries.some((e) => e.name === ".git"), hiddenBody.entries.map((e) => e.name).join(","));
    const limited = await get(`/v1/files/list?session=${SESSION_ID}&dir=list&limit=2`);
    const limitedBody = await limited.json();
    check("HTTP list：limit=2 → 2 条 + truncated=true", limitedBody.entries.length === 2 && limitedBody.truncated === true, `n=${limitedBody.entries?.length} truncated=${limitedBody.truncated}`);
    const dotdot = await get(`/v1/files/list?session=${SESSION_ID}&dir=..`);
    check("HTTP list：dir=.. → 400 invalid_dir", dotdot.status === 400 && (await dotdot.json()).error?.code === "invalid_dir", `status=${dotdot.status}`);
    const absolute = await get(`/v1/files/list?session=${SESSION_ID}&dir=${q("/etc")}`);
    check("HTTP list：绝对 dir → 400 invalid_dir", absolute.status === 400 && (await absolute.json()).error?.code === "invalid_dir", `status=${absolute.status}`);
    const nestedDotdot = await get(`/v1/files/list?session=${SESSION_ID}&dir=${q("docs/../../outside")}`);
    check("HTTP list：嵌套 .. → 400", nestedDotdot.status === 400, `status=${nestedDotdot.status}`);
    const uploads = await get("/v1/files/list?root=uploads");
    const uploadsBody = await uploads.json();
    const uploadNames = (uploadsBody.entries ?? []).map((e) => e.name);
    check("HTTP list：root=uploads → root 是 UPLOAD_DIR，列 uploads/ 与 exports/", uploads.status === 200 && uploadsBody.root === fs.realpathSync(UPLOADS) && uploadNames.includes("exports") && uploadNames.includes("hello.txt"), JSON.stringify(uploadNames));
    const exportsDir = await get("/v1/files/list?root=uploads&dir=exports");
    check("HTTP list：root=uploads&dir=exports → 列出 report.html", exportsDir.status === 200 && (await exportsDir.json()).entries.some((e) => e.rel === "exports/report.html"), `status=${exportsDir.status}`);
    const noRoot = await get("/v1/files/list");
    check("HTTP list：既无 session 也无 root → 400 session_required", noRoot.status === 400 && (await noRoot.json()).error?.code === "session_required", `status=${noRoot.status}`);
    const badRoot = await get("/v1/files/list?root=/etc");
    check("HTTP list：root 非 uploads → 400 invalid_root", badRoot.status === 400 && (await badRoot.json()).error?.code === "invalid_root", `status=${badRoot.status}`);
    const badSession = await get("/v1/files/list?session=deadbeef-0000-4000-8000-000000000000");
    check("HTTP list：session 不存在 → 404 file_not_found", badSession.status === 404 && (await badSession.json()).error?.code === "file_not_found", `status=${badSession.status}`);
  }

  // ---------- HTTP：P1-1 两道纵深 ----------
  {
    const ok = await get(`/v1/files?session=${SESSION_ID}&path=${q("notes.txt")}`);
    check("HTTP denylist：cwd 内普通文件仍 200（CONFIG_DIR/AGENT_DIR 就长在 cwd 里）", ok.status === 200 && (await ok.text()) === "cwd notes", `status=${ok.status}`);
    const rel = await get(`/v1/files?session=${SESSION_ID}&path=${q(".config/pi-hub/token")}`);
    check("HTTP denylist：相对 path = CONFIG_DIR/token → 403 path_not_allowed", rel.status === 403 && (await rel.json()).error?.code === "path_not_allowed", `status=${rel.status}`);
    const abs = await get(`/v1/files?session=${SESSION_ID}&path=${q(peer(CONFIG_DIR, "token"))}`);
    check("HTTP denylist：绝对 path = CONFIG_DIR/token → 403 path_not_allowed（不被 UPLOAD_DIR 的 404 盖掉）", abs.status === 403 && (await abs.json()).error?.code === "path_not_allowed", `status=${abs.status}`);
    const viaLink = await get(`/v1/files?session=${SESSION_ID}&path=${q("cfg-link/token")}`);
    check("HTTP denylist：符号链接指向 CONFIG_DIR → 403 path_not_allowed", viaLink.status === 403 && (await viaLink.json()).error?.code === "path_not_allowed", `status=${viaLink.status}`);
    const agent = await get(`/v1/files?session=${SESSION_ID}&path=${q(".pi/agent/auth.json")}`);
    check("HTTP denylist：AGENT_DIR/auth.json → 403 path_not_allowed", agent.status === 403 && (await agent.json()).error?.code === "path_not_allowed", `status=${agent.status}`);
    const listDeny = await get(`/v1/files/list?session=${SESSION_ID}&dir=${q(".config/pi-hub")}`);
    check("HTTP list denylist：dir = CONFIG_DIR → 403 path_not_allowed", listDeny.status === 403 && (await listDeny.json()).error?.code === "path_not_allowed", `status=${listDeny.status}`);
    const listBriefs = await get(`/v1/files/list?session=${SESSION_ID}&dir=${q(".pi/agent/state/agent-handoff/briefs")}`);
    check("HTTP list：briefs 目录不开放列举 → 403 path_not_allowed", listBriefs.status === 403 && (await listBriefs.json()).error?.code === "path_not_allowed", `status=${listBriefs.status}`);

    // cookie（Web）身份：session 根 403，UPLOAD_DIR 根照旧 200。
    const login = await fetch(`${base}/v1/web/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: hub.token }),
    });
    const rawCookie = login.headers.getSetCookie?.()[0] ?? login.headers.get("set-cookie") ?? "";
    const cookie = rawCookie.split(";")[0];
    check("HTTP cookie 身份：/v1/web/login 拿到 session cookie", login.status === 200 && cookie.startsWith("pihub_session="), `status=${login.status} cookie=${cookie.split("=")[0]}`);
    const cookieGet = (p) => fetch(base + p, { headers: { cookie } });
    const asCookie = await cookieGet(`/v1/files?session=${SESSION_ID}&path=${q("notes.txt")}`);
    check("HTTP cookie 身份：session 根 → 403 session_files_require_token", asCookie.status === 403 && (await asCookie.json()).error?.code === "session_files_require_token", `status=${asCookie.status}`);
    const asCookieList = await cookieGet(`/v1/files/list?session=${SESSION_ID}&dir=docs`);
    check("HTTP cookie 身份：列举 session 根 → 403 session_files_require_token", asCookieList.status === 403 && (await asCookieList.json()).error?.code === "session_files_require_token", `status=${asCookieList.status}`);
    const cookieUploads = await cookieGet(`/v1/files?path=${q(peer(UPLOADS, "hello.txt"))}`);
    check("HTTP cookie 身份：UPLOAD_DIR 根仍 200（Web 导出/分享不回归）", cookieUploads.status === 200 && (await cookieUploads.text()) === "0123456789", `status=${cookieUploads.status}`);
    const cookieUploadsList = await cookieGet("/v1/files/list?root=uploads");
    check("HTTP cookie 身份：root=uploads 列举仍 200", cookieUploadsList.status === 200 && (await cookieUploadsList.json()).root === fs.realpathSync(UPLOADS), `status=${cookieUploadsList.status}`);

    // briefs 窄口：cookie 无 session / 带 session 都能读到正文；主令牌同样 200；坏样本一律 403 path_not_allowed。
    const briefCookie = await cookieGet(`/v1/files?path=${q(BRIEF)}`);
    const briefCookieBody = await briefCookie.text();
    check("HTTP cookie brief 窄口：无 session 绝对 path → 200 且读到正文", briefCookie.status === 200 && briefCookieBody === "# Handoff brief\nhello-brief\n", `status=${briefCookie.status} body=${JSON.stringify(briefCookieBody.slice(0, 40))}`);
    const briefCookieSession = await cookieGet(`/v1/files?session=${SESSION_ID}&path=${q(BRIEF)}`);
    check("HTTP cookie brief 窄口：带 session 参数也 200（不被 session_files_require_token 阻断）", briefCookieSession.status === 200 && (await briefCookieSession.text()) === "# Handoff brief\nhello-brief\n", `status=${briefCookieSession.status}`);
    const briefAuth = await get(`/v1/files?path=${q(BRIEF)}`);
    check("HTTP 主令牌 brief 窄口：无 session 绝对 path → 200 且读到正文", briefAuth.status === 200 && (await briefAuth.text()) === "# Handoff brief\nhello-brief\n", `status=${briefAuth.status}`);
    const briefAuthSession = await get(`/v1/files?session=${SESSION_ID}&path=${q(BRIEF)}`);
    check("HTTP 主令牌 brief 窄口：带 session 参数也 200", briefAuthSession.status === 200 && (await briefAuthSession.text()) === "# Handoff brief\nhello-brief\n", `status=${briefAuthSession.status}`);
    const briefHead = await fetch(`${base}/v1/files?path=${q(BRIEF)}`, { method: "HEAD", headers: { cookie } });
    check("HTTP cookie brief 窄口 HEAD → 200 无 body", briefHead.status === 200 && (await briefHead.text()) === "", `status=${briefHead.status}`);
    for (const [label, sample] of [
      ["同目录 auth.json", peer(BRIEFS, "auth.json")],
      ["同目录非 .md（notes.txt）", peer(BRIEFS, "notes.txt")],
      ["同目录非法文件名（bad name.md）", peer(BRIEFS, "bad name.md")],
      ["briefs 子目录本身", BRIEFS],
      ["子目录里的 .md", peer(BRIEFS, "subdir", "nested.md")],
      ["指向外部的符号链接 escape.md", peer(BRIEFS, "escape.md")],
      ["其它 state 目录", peer(AGENT_DIR, "state", "agent-handoff", "other", "other.md")],
      ["AGENT_DIR/auth.json", peer(AGENT_DIR, "auth.json")],
    ]) {
      const res = await cookieGet(`/v1/files?path=${q(sample)}`);
      const body = await res.json();
      check(`HTTP cookie brief 窄口坏样本：${label} → 403 path_not_allowed`, res.status === 403 && body.error?.code === "path_not_allowed", `status=${res.status} body=${JSON.stringify(body).slice(0, 100)}`);
    }
    const briefAuthBad = await get(`/v1/files?path=${q(peer(BRIEFS, "escape.md"))}`);
    check("HTTP 主令牌 brief 窄口坏样本：指向外部的符号链接 → 403 path_not_allowed", briefAuthBad.status === 403 && (await briefAuthBad.json()).error?.code === "path_not_allowed", `status=${briefAuthBad.status}`);
  }
} finally {
  await hub.close?.();
  fs.rmSync(TMP, { recursive: true, force: true });
}

// ---------- 阴控（--selftest）：把 brief 窄规则从临时副本里去掉（旧行为）⇒ 同一好样本必被拒（红） ----------
if (process.argv.includes("--selftest")) {
  const SELF = path.dirname(path.resolve(pathToFileURL(process.argv[1]).pathname));
  const selftestRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-files-selftest-"));
  try {
    const srcCopy = path.join(selftestRoot, "src");
    fs.cpSync(path.join(SELF, "..", "src"), srcCopy, { recursive: true });
    const nodeModules = path.join(SELF, "..", "node_modules");
    if (fs.existsSync(nodeModules)) fs.symlinkSync(nodeModules, path.join(selftestRoot, "node_modules"), "dir");
    const filesCopy = path.join(srcCopy, "files.mjs");
    const original = fs.readFileSync(filesCopy, "utf8");
    const needle = "  const brief = resolveBriefDownload(rawPath);\n  if (brief?.error) throw brief.error;\n  if (brief) return brief;\n";
    const mutated = original.includes(needle) ? original.replace(needle, "  const brief = null;\n") : original;
    const applied = mutated !== original;
    fs.writeFileSync(filesCopy, mutated);
    const stHome = path.join(selftestRoot, "home");
    const stAgent = path.join(stHome, ".pi", "agent");
    const stBriefs = path.join(stAgent, "state", "agent-handoff", "briefs");
    fs.mkdirSync(stBriefs, { recursive: true });
    const stBrief = path.join(stBriefs, "53bff8882b13-8813c0ef.md");
    fs.writeFileSync(stBrief, "# Handoff brief\nhello-brief\n");
    const stCfg = path.join(stHome, ".config", "pi-hub");
    const stUpload = path.join(selftestRoot, "uploads");
    const stSess = path.join(selftestRoot, "sessions");
    for (const d of [stCfg, stUpload, stSess]) fs.mkdirSync(d, { recursive: true });
    const code = `
      const { resolveDownloadRoot } = await import(process.argv[1]);
      try {
        const hit = resolveDownloadRoot({ path: process.argv[2], sessionId: null, uploadDir: process.env.PI_HUB_UPLOAD_DIR, allowSessionRoot: false });
        console.log("allowed:" + hit.kind);
      } catch (err) {
        console.log("denied:" + err.code);
      }
    `;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", code, pathToFileURL(filesCopy).href, stBrief], {
      encoding: "utf8",
      env: {
        ...process.env,
        PI_HUB_CONFIG_DIR: stCfg,
        PI_HUB_AGENT_DIR: stAgent,
        PI_HUB_UPLOAD_DIR: stUpload,
        PI_CODING_AGENT_SESSION_DIR: stSess,
      },
    });
    const out = `${run.stdout ?? ""}${run.stderr ?? ""}`.trim();
    const red = out.includes("denied:path_not_allowed");
    check("selftest：brief 窄规则去掉（旧行为）⇒ 同一合法 brief 样本必被拒（必红，证明判据非恒绿）", applied && red, `applied=${applied} out=${JSON.stringify(out.slice(0, 120))}`);
  } finally {
    fs.rmSync(selftestRoot, { recursive: true, force: true });
  }
}

console.log(`\nFILES: ${failures === 0 ? "OK" : `${failures} FAIL`}（${passes} PASS / ${passes + failures} 断言）`);
process.exit(failures === 0 ? 0 : 1);
