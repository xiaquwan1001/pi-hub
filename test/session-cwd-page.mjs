#!/usr/bin/env node
/**
 * `GET /v1/sessions?cwd=`（每个工作区组内翻页的服务端判据）。
 *
 * 用户诉求：侧边栏一级的「加载更早会话」下沉到**每个工作区组内**。全局 `limit/before` 不够用，
 * 客户端必须能说「只给我 `/w` 这一组的下一页」；`q` 不能拿来顶替——它是 name/preview/cwd 的
 * 大小写不敏感**子串**匹配，`q=/w` 会连带 `/w/sub`、`/w2` 和名字里带该路径的会话。
 *
 * 冻结契约（dispatch-r11 PLAN §2）：
 *   - `cwd` 复用 `/v1/workspaces` 的同一把尺子做 POSIX 归一化后**精确相等**（`/w/`、`/w//.` ≡ `/w`）；
 *   - 空/纯空白 `cwd` ≡ 不带（不抛 400）；
 *   - 过滤顺序 `dedupe → hide_empty → q → cwd → before → slice`；
 *   - `total`/`truncated` 变成**该 cwd 口径**（total = 该 cwd 过滤后、游标前的条数）。
 *
 * 覆盖：只回该组 / 组内 total / 组内 before 翻到底且 total 恒定 / 尾斜杠同组 / 空 cwd 等价于不带 /
 * 与 `hide_empty`、`q` 叠加 / 子目录不混进父目录 / 各组 total 之和 = 全局 total（只差无 cwd 的行）。
 *
 * `--selftest`：把 `src/` 复制到 tmp 后打三类坏补丁（cwd 退化成子串 / cwd 过滤挪到 before 之后 /
 * 归一化不再去尾斜杠），断言必须各自变红——否则这些断言是恒真的。
 *
 * 不 spawn pi、不联网：会话库用 `PI_CODING_AGENT_SESSION_DIR` 指到 tmp 现造的 jsonl。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, "..", "src");
const PKG = path.join(HERE, "..", "package.json");
const SELFTEST = process.argv.includes("--selftest");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-cwd-page-"));
const SESSIONS = path.join(tmp, "sessions");
const PROJECT = path.join(SESSIONS, "--tmp-cwd--");
fs.mkdirSync(PROJECT, { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;

const BASE = 1_800_000_000_000; // 固定基准，避免依赖当前时间
const uuid = (n) => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
const iso = (n) => new Date(BASE + n * 1000).toISOString();

/** 写一个会话文件：`messages: 0` = 刚建还没聊过（空会话，`hide_empty` 的判据）。 */
function writeSession(n, { cwd, messages = 1, text = null } = {}) {
  const id = uuid(n);
  const ts = iso(n);
  const rec = { type: "session", id, timestamp: ts };
  if (cwd !== null) rec.cwd = cwd;
  const recs = [rec];
  for (let t = 1; t <= messages; t++) {
    recs.push({ type: "message", timestamp: ts, message: { role: "user", content: [{ type: "text", text: text ?? `会话 ${n} 提问` }] } });
    recs.push({ type: "message", timestamp: ts, message: { role: "assistant", content: [{ type: "text", text: `回答 ${n}` }], stopReason: "stop" } });
  }
  const file = path.join(PROJECT, `${String(n).padStart(2, "0")}.jsonl`);
  fs.writeFileSync(file, `${recs.map((r) => JSON.stringify(r)).join("\n")}\n`);
  fs.utimesSync(file, new Date(BASE + n * 1000), new Date(BASE + n * 1000));
  return id;
}

// 夹具：W 组 8 行（含 1 条空会话、1 条写 `W/`、1 条写 `W//.`）、W/sub 2 行、W2 1 行、
// OTHER 1 行、无 cwd 1 行 ⇒ 全局 13 行，四个 cwd 组之和 = 12（少的那条就是无 cwd 行）。
// 2026-12-24：工作区目录真实存在于 tmp 下（扫描会给行算 cwdExists，不存在的 cwd 不参与 q）。
const W = path.join(tmp, "w");
const W_SUB = path.join(W, "sub");
const W2 = path.join(tmp, "w2");
const OTHER = path.join(tmp, "other");
for (const dir of [W, W_SUB, W2, OTHER]) fs.mkdirSync(dir, { recursive: true });
const W_NUMS = [1, 2, 3, 4, 5, 6, 7, 20];
const SUB_NUMS = [8, 9];
const W2_NUMS = [10];
const OTHER_NUMS = [11];
const NULLCWD_NUM = 12;
const TOTAL_ALL = 13;
const TOTAL_W = W_NUMS.length; // 8
const TOTAL_W_VISIBLE = 7; // 去掉空会话 20
const TOTAL_SUB = SUB_NUMS.length; // 2
const TOTAL_W2 = W2_NUMS.length; // 1
const TOTAL_OTHER = OTHER_NUMS.length; // 1
const TOTAL_Q_W = 11; // q=W 的子串命中数（W 8 + W/sub 2 + W2 1）：证明 cwd ≠ q

writeSession(1, { cwd: W });
writeSession(2, { cwd: W });
writeSession(3, { cwd: W, text: "alpha beta gamma" }); // q=alpha 的靶子
writeSession(4, { cwd: W });
writeSession(5, { cwd: W });
writeSession(6, { cwd: `${W}/` }); // 尾斜杠写法：必须与 W 同组
writeSession(7, { cwd: `${W}//.` }); // 重复斜杠 + `.` 段：同样必须与 W 同组
writeSession(8, { cwd: W_SUB });
writeSession(9, { cwd: W_SUB });
writeSession(10, { cwd: W2 }); // 同名前缀：cwd 精确相等不许混进来
writeSession(11, { cwd: OTHER });
writeSession(NULLCWD_NUM, { cwd: null }); // 没有 cwd 的会话：任何非空 cwd 都不该回它
writeSession(20, { cwd: W, messages: 0 }); // 空会话（hide_empty 判据）

const asSet = (nums) => nums.map(uuid).sort().join(",");

/**
 * 对一份 `createHubServer` 跑全部断言。
 * 真实实现与每个坏样本都走同一份断言，`--selftest` 靠这个证明断言不恒真。
 * @param {{ createHubServer: Function }} module
 * @returns {Promise<{name: string, ok: boolean, detail: string}[]>}
 */
async function runAssertions(module) {
  const results = [];
  const ok = (name, pass, detail = "") => results.push({ name, ok: Boolean(pass), detail: String(detail ?? "") });
  /** 坏样本自证：同一条断言在坏样本值上必须为假，否则这条断言恒真。 */
  const okWithBadSample = (name, assertion, good, bad, detail = "") => {
    const green = assertion(good) === true;
    const red = assertion(bad) === false;
    ok(`${name}（坏样本自证：${red ? "红" : "恒真 ✗"}）`, green && red, detail);
  };

  const hub = module.createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
  const address = await hub.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${address.port}`;
  const auth = { authorization: `Bearer ${hub.token}` };
  const page = async (query = "") => {
    const res = await fetch(`${base}/v1/sessions${query}`, { headers: auth });
    return { status: res.status, body: await res.json() };
  };
  const cwdQuery = (cwd, extra = "") => `?cwd=${encodeURIComponent(cwd)}${extra}`;
  const rowIds = (body) => body.sessions.map((r) => r.id).sort().join(",");
  /** 响应快照（只取会变的字段）：用于「`?cwd=` 与不带逐字段相同」的等价断言。 */
  const snap = (body) => JSON.stringify({ ids: rowIds(body), total: body.total, truncated: body.truncated });

  try {
    // ---------- 1) 只回该 cwd 的行 ----------
    const w = await page(cwdQuery(W));
    ok("cwd=W → 200", w.status === 200, `status=${w.status}`);
    ok("cwd=W 只回该组 8 条（含 `W/` 与 `W//.` 两条写法不同的）",
      rowIds(w.body) === asSet(W_NUMS), `got=${w.body.sessions.map((r) => r.cwd).join(" | ")} n=${w.body.sessions.length}`);
    ok("cwd=W 里没有 W/sub、W2、OTHER 的行",
      !w.body.sessions.some((r) => [uuid(8), uuid(9), uuid(10), uuid(11), uuid(NULLCWD_NUM)].includes(r.id)),
      w.body.sessions.map((r) => r.id).join(","));
    ok("cwd=W 每行的归一化路径都是 W",
      w.body.sessions.every((r) => [W, `${W}/`, `${W}//.`].includes(r.cwd)), [...new Set(w.body.sessions.map((r) => r.cwd))].join("|"));

    // ---------- 2) total/truncated = 该 cwd 口径 ----------
    ok(`cwd=/w → total=${TOTAL_W}（组内数，不是全局 ${TOTAL_ALL}）且 truncated=false`,
      w.body.total === TOTAL_W && w.body.truncated === false, `total=${w.body.total} truncated=${w.body.truncated}`);
    okWithBadSample("total 是组内数而不是全局数", (total) => total === TOTAL_W, w.body.total, TOTAL_ALL, `good=${w.body.total}`);
    {
      const all = await page("");
      ok(`不带 cwd 仍是全局 ${TOTAL_ALL} 条（旧行为不变）`, all.body.total === TOTAL_ALL, `total=${all.body.total}`);
      const qw = await page(`?q=${encodeURIComponent(W)}`);
      ok(`q=W 是子串搜索：命中 ${TOTAL_Q_W} 条 > 组内 ${TOTAL_W}（证明 cwd 不能用 q 顶替）`,
        qw.body.total === TOTAL_Q_W, `total=${qw.body.total}`);
      okWithBadSample("cwd 口径不能退化成 q 的子串命中", (total) => total === TOTAL_W, w.body.total, qw.body.total,
        `cwd.total=${w.body.total} q.total=${qw.body.total}`);
    }

    // ---------- 3) 尾斜杠 / 重复斜杠 / 空白归一化 ----------
    for (const [variant, label] of [[`${W}/`, "尾斜杠"], [`${W}//.`, "重复斜杠+`.`段"], [`  ${W}/  `, "前后空白"]] ) {
      const r = await page(cwdQuery(variant));
      ok(`cwd=${JSON.stringify(variant)}（${label}）与 W 同组同 total`,
        r.status === 200 && rowIds(r.body) === asSet(W_NUMS) && r.body.total === TOTAL_W,
        `status=${r.status} total=${r.body.total}`);
    }

    // ---------- 4) 空 / 纯空白 cwd ≡ 不带（不抛 400） ----------
    {
      const plain = await page("");
      const emptyParam = await page("?cwd=");
      const blank = await page(cwdQuery("   "));
      ok("cwd= 空串 → 200 且响应与不带逐字段相同", emptyParam.status === 200 && snap(emptyParam.body) === snap(plain.body),
        `status=${emptyParam.status} total=${emptyParam.body.total}`);
      ok("cwd=纯空白 → 200 且响应与不带逐字段相同", blank.status === 200 && snap(blank.body) === snap(plain.body),
        `status=${blank.status} total=${blank.body.total}`);
      okWithBadSample("空 cwd 等价于不过滤（不是「匹配不到任何行」）",
        (total) => total === TOTAL_ALL, blank.body.total, 0, `total=${blank.body.total}`);
    }

    // ---------- 5) 子目录不混进父目录（精确相等，而不是前缀/子串） ----------
    {
      const sub = await page(cwdQuery(W_SUB));
      ok(`cwd=W/sub → 只回 ${TOTAL_SUB} 条 W/sub 的行`,
        rowIds(sub.body) === asSet(SUB_NUMS) && sub.body.total === TOTAL_SUB,
        `n=${sub.body.sessions.length} total=${sub.body.total}`);
      ok("cwd=W/sub 不含父目录 W 的行",
        !w.body.sessions.some((r) => SUB_NUMS.map(uuid).includes(r.id)), rowIds(w.body));
      const w2 = await page(cwdQuery(W2));
      ok("cwd=W2（同名前缀）只回自己那 1 条", rowIds(w2.body) === asSet(W2_NUMS) && w2.body.total === TOTAL_W2,
        `total=${w2.body.total}`);

      // 各组 total 之和 = 全局 total（只差「没有 cwd」的那条）
      const sums = [w, sub, w2, await page(cwdQuery(OTHER))].map((r) => r.body.total);
      const sum = sums.reduce((a, b) => a + b, 0);
      ok(`四个 cwd 组的 total 之和 ${sum} = 全局 ${TOTAL_ALL} - 无 cwd 行 1`,
        sum === TOTAL_ALL - 1, `sums=${sums.join("+")}=${sum}`);
      ok("没有 cwd 的会话不出现在任何 cwd 查询里",
        [w, sub, w2].every((r) => !r.body.sessions.some((row) => row.id === uuid(NULLCWD_NUM))));
    }

    // ---------- 6) limit 只切窗口，total 仍是组内数 ----------
    {
      const limited = await page(cwdQuery(W, `&limit=3`));
      ok(`cwd=W&limit=3 → 3 行 / total=${TOTAL_W} / truncated=true`,
        limited.body.sessions.length === 3 && limited.body.total === TOTAL_W && limited.body.truncated === true,
        `n=${limited.body.sessions.length} total=${limited.body.total} truncated=${limited.body.truncated}`);
    }

    // ---------- 7) 组内 before 游标一路翻到底 ----------
    {
      const seen = new Set();
      const pageTotals = [];
      let before = null;
      let pages = 0;
      let broken = "";
      for (;;) {
        const q = cwdQuery(W, `&limit=3${before ? `&before=${encodeURIComponent(before)}` : ""}`);
        const { status, body } = await page(q);
        if (status !== 200) { broken = `status=${status}`; break; }
        if (body.total !== TOTAL_W) broken = `total=${body.total}`;
        if (!body.sessions.length) break;
        pageTotals.push(body.total);
        if (before && Date.parse(body.sessions[0].updatedAt) >= Date.parse(before)) broken = `before 非严格小于 ${before}`;
        for (const row of body.sessions) {
          if (seen.has(row.id)) broken = `dup=${row.id}`;
          seen.add(row.id);
        }
        before = body.sessions[body.sessions.length - 1].updatedAt;
        pages++;
        if (pages > 8) { broken = `pages=${pages}`; break; }
      }
      ok("组内 before 翻页无错", broken === "", broken);
      ok(`组内 before 翻到底：覆盖该组全部 ${TOTAL_W} 条（3+3+2 = 3 页）`,
        seen.size === TOTAL_W && pages === 3 && [...seen].sort().join(",") === asSet(W_NUMS),
        `seen=${seen.size} pages=${pages}`);
      ok(`组内翻页时 total 恒为 ${TOTAL_W}（不随游标变小）`,
        pageTotals.length === 3 && pageTotals.every((t) => t === TOTAL_W), pageTotals.join(","));
      okWithBadSample("total 不随游标收缩（不是「剩余条数」）", (total) => total === TOTAL_W, pageTotals[0], TOTAL_W - 3,
        `page1=${pageTotals[0]} 剩余=${TOTAL_W - 3}`);
    }

    // ---------- 8) 与 hide_empty 叠加 ----------
    {
      const hidden = await page(cwdQuery(W, "&hide_empty=1"));
      ok(`cwd=W&hide_empty=1 → ${TOTAL_W_VISIBLE} 行 / total=${TOTAL_W_VISIBLE}（不含空会话）`,
        hidden.body.sessions.length === TOTAL_W_VISIBLE && hidden.body.total === TOTAL_W_VISIBLE,
        `n=${hidden.body.sessions.length} total=${hidden.body.total}`);
      ok("hide_empty 掉的那条正是 W 组里的空会话",
        !hidden.body.sessions.some((r) => r.id === uuid(20)) && !hidden.body.sessions.some((r) => r.empty === true),
        hidden.body.sessions.map((r) => r.id).join(","));
      okWithBadSample("hide_empty 与 cwd 同口径（total 不是含空会话的 8）",
        (total) => total === TOTAL_W_VISIBLE, hidden.body.total, w.body.total, `hidden=${hidden.body.total} plain=${w.body.total}`);
    }

    // ---------- 9) 与 q 叠加（cwd 在 q 之后收窄，两者互不越权） ----------
    {
      const both = await page(cwdQuery(W, `&q=alpha`));
      ok("cwd=W&q=alpha → 只回组内命中那 1 条",
        both.body.total === 1 && both.body.sessions[0]?.id === uuid(3), `total=${both.body.total}`);
      const elsewhere = await page(cwdQuery(OTHER, "&q=alpha"));
      ok("cwd=OTHER&q=alpha → 0 条（组外的命中不算）",
        elsewhere.status === 200 && elsewhere.body.total === 0 && elsewhere.body.sessions.length === 0
          && elsewhere.body.truncated === false,
        `total=${elsewhere.body.total} status=${elsewhere.status}`);
      const qOnly = await page("?q=alpha");
      ok("不带 cwd 的 q=alpha → 仍是全局命中 1 条（q 行为不变）", qOnly.body.total === 1, `total=${qOnly.body.total}`);
      const all3 = await page(cwdQuery(W, `&q=${encodeURIComponent(W)}&hide_empty=1`));
      ok("cwd+q=W+hide_empty 三者叠加 → 该组非空 7 条",
        all3.body.total === TOTAL_W_VISIBLE, `total=${all3.body.total}`);
    }

    // ---------- 10) 响应形状不变（只增参数，不加字段） ----------
    {
      ok("响应键集合仍是 sessions,total,truncated",
        Object.keys(w.body).sort().join(",") === "sessions,total,truncated", Object.keys(w.body).join(","));
      ok("cwd 过滤后行形状不变（id/cwd/updatedAt 都在）",
        w.body.sessions.every((r) => r.id && "cwd" in r && r.updatedAt));
    }
  } finally {
    try { await hub.close?.(); } catch { /* ignore */ }
  }
  return results;
}

/** 一类坏实现：`edits` 是 `[文件, 原文, 替换]`，锚点必须唯一存在，否则算自测失败。 */
const MUTANTS = [
  {
    name: "cwd 过滤退化成子串（等于拿 q 当 cwd 用）",
    edits: [[
      "server.mjs",
      "  const scoped = cwd ? matched.filter((r) => normalizeWorkspacePath(r.cwd) === cwd) : matched;",
      "  const scoped = cwd ? matched.filter((r) => matchesSessionQuery(r, cwd.toLowerCase())) : matched;",
    ]],
  },
  {
    name: "cwd 过滤挪到 before 游标之后（total 变成剩余条数）",
    edits: [[
      "server.mjs",
      "  const scoped = cwd ? matched.filter((r) => normalizeWorkspacePath(r.cwd) === cwd) : matched;\n"
        + "  // 游标对所有行生效（包括未落盘的 live 行），保证「严格小于 updatedAt」\n"
        + "  const kept = cutoff === null ? scoped : scoped.filter((r) => Date.parse(r.updatedAt) < cutoff);",
      "  const scoped = matched;\n"
        + "  const keptPre = cutoff === null ? scoped : scoped.filter((r) => Date.parse(r.updatedAt) < cutoff);\n"
        + "  const kept = cwd ? keptPre.filter((r) => normalizeWorkspacePath(r.cwd) === cwd) : keptPre;",
    ]],
  },
  {
    name: "归一化不再去尾斜杠（`/w/` 与 `/w` 分家）",
    edits: [[
      "workspaces.mjs",
      "  const joined = segments.join(\"/\");\n  if (absolute) return `/${joined}`;\n  return joined;",
      "  const joined = segments.join(\"/\");\n  if (absolute) return raw; return joined;",
    ]],
  },
];

/** 把 `src/` 复制到 tmp 并打上补丁，返回可以 `import` 的模块 URL。 */
async function loadMutant(mutant, index) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `pi-hub-cwd-page-mut-${index}-`));
  fs.cpSync(SRC, path.join(root, "src"), { recursive: true });
  fs.copyFileSync(PKG, path.join(root, "package.json"));
  // `src/session-owner.mjs` 直引 `pi-mailbox/contract`：复制出来的副本要能解析同一个依赖树。
  const modules = path.join(SRC, "..", "node_modules");
  if (fs.existsSync(modules)) fs.symlinkSync(modules, path.join(root, "node_modules"), "dir");
  for (const [file, find, replace] of mutant.edits) {
    const target = path.join(root, "src", file);
    const source = fs.readFileSync(target, "utf8");
    if (source.split(find).length !== 2) {
      fs.rmSync(root, { recursive: true, force: true });
      throw new Error(`坏样本锚点不唯一/不存在：${mutant.name} ← ${file}`);
    }
    fs.writeFileSync(target, source.replace(find, replace));
  }
  const url = pathToFileURL(path.join(root, "src", "server.mjs")).href;
  return { module: await import(url), cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

async function selftest() {
  let bad = 0;
  const real = await runAssertions(await import(pathToFileURL(path.join(SRC, "server.mjs")).href));
  const baselineRed = real.filter((r) => !r.ok);
  if (baselineRed.length) {
    console.error("[selftest] FAIL 真实实现已经是红的（自测只能证明坏样本，不修真实漂移）");
    for (const r of baselineRed) console.error(`  - ${r.name}`);
    bad++;
  } else {
    console.log(`[selftest] 真实实现 ${real.length} 条断言全绿（坏样本才有意义）`);
  }
  for (const [i, mutant] of MUTANTS.entries()) {
    let loaded = null;
    try {
      loaded = await loadMutant(mutant, i);
      const failed = (await runAssertions(loaded.module)).filter((r) => !r.ok);
      if (failed.length) {
        console.log(`[selftest] OK ${mutant.name} → 红（${failed.length} 条失败：${failed.map((r) => r.name).slice(0, 3).join(" / ")}）`);
      } else {
        console.error(`[selftest] FAIL ${mutant.name} → 仍绿（坏实现没被断言抓住）`);
        bad++;
      }
    } catch (err) {
      console.error(`[selftest] FAIL ${mutant.name} → ${err?.message ?? err}`);
      bad++;
    } finally {
      loaded?.cleanup();
    }
  }
  return bad;
}

// ---------- 主流程 ----------
let exitCode = 0;
try {
  if (SELFTEST) {
    exitCode = (await selftest()) === 0 ? 0 : 1;
  } else {
    const results = await runAssertions(await import(pathToFileURL(path.join(SRC, "server.mjs")).href));
    for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
    const failures = results.filter((r) => !r.ok).length;
    console.log(failures === 0 ? `SESSION-CWD-PAGE: OK（${results.length} 条断言）` : `SESSION-CWD-PAGE: ${failures} FAILURE(S)`);
    assert.equal(failures, 0);
    exitCode = 0;
  }
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
}
process.exit(exitCode);
