#!/usr/bin/env node
/**
 * 协议门（decouple-r1 P）：`protocol/endpoints.json` ↔ 服务端路由 ↔ web/android 消费三方对照。
 *
 * 为什么需要：README 曾经既是文档又是唯一"契约"，服务端路由、web 的 fetch、android 的
 * Api.kt 三份手写实现之间没有任何机检。任何一端新增/改名端点，其余两端只能靠人看表。
 *
 * 口径：
 *   - 契约 = `protocol/endpoints.json`；文档在 `docs/PROTOCOL.md`（README 只留入口）。
 *   - 服务端路由从 `src/*.mjs` 静态抽取：
 *       a) `method === "X" && url.pathname === "/v1/..."`（两种先后顺序都认）；
 *       b) `parts[0] === "v1"` 前缀路由族（含 `leaf === "..."`、`parts[N] === "..."`、
 *          `parts[N]` 真值 = 参数）。不解析注释——注释可以写谎。
 *   - 客户端消费从 `web/*.js`（除 `sw.js`）与 android `Api.kt` 抽取，归一化与
 *     `.pi/plans/cross-platform/api-parity.mjs` 同源（`:id`/`$id`/`${...}` 全是 `*`）。
 *   - FAIL：源码有路由、契约没有；契约有 stable 端点、源码没有；客户端调用了契约未声明的
 *     路径；契约 `clients` 标注的 web/android 与实测消费不一致。
 *   - WARN：契约里 `legacy` 端点源码已无；契约声明但无任何客户端消费（`admin`/`cli` 面正常）。
 *   - 例外（写死在下面并注明理由）：客户端用 `"/v1/admin"` 当拼接前缀，不是独立端点。
 *
 * 退出码：0=无 FAIL / 1=有 FAIL / 2=用法错误。
 * 用法：node scripts/check-protocol.mjs [--root <suite 根>] [--json] [--selftest]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const SELF = fileURLToPath(import.meta.url);
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const HUB = path.resolve(path.dirname(SELF), "..");
const ROOT = path.resolve(opt("--root", path.resolve(HUB, "..")));
const ANDROID_API = path.join(ROOT, "pi-hub-android/app/src/main/java/dev/pi/hub/Api.kt");

/** 客户端把它当拼接前缀用，服务端并不存在这条路由（Api.kt 的 admin base）。 */
const CLIENT_PREFIXES = new Set(["/v1/admin"]);

// ---------- 1) 服务端路由抽取 ----------
function findBlocks(text) {
  const out = [];
  for (let i = text.indexOf("if"); i >= 0; i = text.indexOf("if", i + 2)) {
    const before = text[i - 1];
    if (before && /[A-Za-z0-9_$.]/.test(before)) continue;
    let j = i + 2;
    while (/\s/.test(text[j])) j++;
    if (text[j] !== "(") continue;
    let depth = 0;
    let k = j;
    for (; k < text.length; k++) {
      if (text[k] === "(") depth++;
      else if (text[k] === ")" && --depth === 0) break;
    }
    const cond = text.slice(j + 1, k);
    let m = k + 1;
    while (/\s/.test(text[m])) m++;
    if (text[m] !== "{") {
      // 单语句 if（`if (...) return ...;`）：只取条件，没有可嵌套的子块。
      out.push({ cond, open: m, close: m });
      continue;
    }
    let d = 0;
    let q = m;
    for (; q < text.length; q++) {
      if (text[q] === "{") d++;
      else if (text[q] === "}" && --d === 0) break;
    }
    out.push({ cond, open: m, close: q });
  }
  return out;
}

const norm = (p) =>
  "/" +
  p
    .split("/")
    .filter(Boolean)
    .map((s) => (s.startsWith(":") || s === "*" ? "*" : s))
    .join("/");

function condMethods(cond) {
  return [...new Set([...cond.matchAll(/method\s*===\s*"([A-Z]+)"/g)].map((m) => m[1]))];
}

function condPathname(cond) {
  const m = cond.match(/url\.pathname\s*===\s*(['"`])(\/v1[^'"`]*)\1/);
  return m ? norm(m[2]) : null;
}

/** 条件里 `leaf === "a" || leaf === "b"` 会展开成多个变体（一个 -> 多条路由）。 */
function condSegmentVariants(cond) {
  const base = new Map();
  for (const m of cond.matchAll(/parts\[(\d+)\]\s*===\s*"([^"]+)"/g)) base.set(Number(m[1]), m[2]);
  for (const m of cond.matchAll(/parts\[(\d+)\](?!\s*===)/g)) {
    const idx = Number(m[1]);
    if (!base.has(idx)) base.set(idx, "*");
  }
  const leaves = [...cond.matchAll(/\bleaf\s*===\s*"([^"]+)"/g)].map((m) => m[1]);
  if (leaves.length) return leaves.map((leaf) => new Map([...base, [3, leaf]]));
  if (/!\s*leaf\b/.test(cond)) base.set(3, null); // 会话 id 到此为止
  return [base];
}

/** @returns {Array<{method:string,path:string}>} */
export function extractSourceRoutes(text) {
  const blocks = findBlocks(text);
  const routes = [];
  const isFamily = (b) => /parts\[0\]\s*===\s*"v1"/.test(b.cond);
  for (const b of blocks) {
    const methods = condMethods(b.cond);
    if (!methods.length) continue; // 无 method 的行只是兜底 404 / 内层再判
    const literal = condPathname(b.cond);
    if (literal) {
      for (const method of methods) routes.push({ method, path: literal });
      continue;
    }
    const ownVariants = condSegmentVariants(b.cond);
    if (!ownVariants.some((v) => v.size) && !isFamily(b)) continue;
    // 最近一层带 parts[0] === "v1" 的祖先（含自己）提供前缀段
    const family = isFamily(b)
      ? b
      : blocks
          .filter((a) => isFamily(a) && a.open < b.open && b.close < a.close)
          .sort((x, y) => y.open - x.open)[0];
    if (!family) continue;
    const familySeg = condSegmentVariants(family.cond)[0];
    for (const own of ownVariants) {
      const seg = new Map(familySeg);
      for (const [k, v] of own) seg.set(k, v);
      const last = Math.max(...seg.keys());
      let stop = last;
      if (seg.get(3) === null) {
        seg.delete(3);
        stop = Math.min(2, last);
      }
      const parts = [];
      for (let i = 0; i <= stop; i++) parts.push(seg.has(i) ? seg.get(i) : "*");
      if (!parts.length) continue;
      const p = norm("/" + parts.join("/"));
      for (const method of methods) routes.push({ method, path: p });
    }
  }
  return routes;
}

function sourceRoutes(dir) {
  const seen = new Map();
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".mjs"))) {
    const text = fs.readFileSync(path.join(dir, f), "utf8");
    for (const r of extractSourceRoutes(text)) seen.set(`${r.method} ${r.path}`, { ...r, file: f });
  }
  return [...seen.values()];
}

// ---------- 2) 客户端消费抽取（api-parity.mjs 同口径） ----------
export function extractConsumerPaths(text) {
  const flat = text.replace(/\$\{[^}]*\}/g, "*");
  const out = new Set();
  for (const m of flat.matchAll(/\/v1\/[A-Za-z0-9_/$.:%()\-*]*/g)) {
    let p = m[0].split("?")[0].split("#")[0];
    p = p.replace(/\$[A-Za-z][A-Za-z0-9]*/g, "*");
    p = p.replace(/:\w+/g, "*");
    p = p.replace(/(?:\.[A-Za-z_][A-Za-z0-9_]*)+$/g, "");
    p = p.replace(/[.,)`"'\]]+$/g, "");
    if (!p.startsWith("/v1/")) continue;
    p = p.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
    if (p === "/v1" || p === "/v1/") continue;
    out.add(norm(p));
  }
  return [...out];
}

const segs = (p) => p.split("/").filter(Boolean);
/** 同段数、段对段相等（参数段为 `*`）——用于 clients 标注核对。 */
const sameShape = (a, b) => {
  const A = segs(a);
  const B = segs(b);
  return A.length === B.length && A.every((x, i) => x === "*" || B[i] === "*" || x === B[i]);
};
/** 允许客户端停在参数前（api-parity 的 matches）：缺的段必须全是参数。 */
function matchesDeclared(declared, consumed) {
  if (sameShape(declared, consumed)) return true;
  const A = segs(declared);
  const B = segs(consumed);
  const n = Math.min(A.length, B.length);
  for (let i = 0; i < n; i++) {
    if (A[i] !== "*" && B[i] !== "*" && A[i] !== B[i]) return false;
  }
  return (A.length > B.length ? A.slice(n) : B.slice(n)).every((x) => x === "*");
}

// ---------- 3) 分析 ----------
export function analyze({ contract, source, webPaths, androidPaths }) {
  const fails = [];
  const warns = [];
  const key = (e) => `${e.method} ${norm(e.path)}`;
  const contractKeys = new Map(contract.map((e) => [key(e), e]));
  const sourceKeys = new Map(source.map((e) => [key(e), e]));

  for (const [k, s] of sourceKeys) {
    if (!contractKeys.has(k)) fails.push(`源码有路由、契约没有：${k}（${s.file}）`);
  }
  for (const [k, e] of contractKeys) {
    if (sourceKeys.has(k)) continue;
    if (e.status === "legacy") warns.push(`契约声明 legacy 端点、源码已无：${k}`);
    else fails.push(`契约有端点、源码没有：${k}（${e.id}${e.status === "internal" ? "，internal 也须存在" : ""}）`);
  }

  // 客户端消费 → 必须在契约里（某一端在 --root 下不存在时整维跳过，由 main 打 SKIP）
  for (const [label, paths] of [
    ["web", webPaths],
    ["android", androidPaths],
  ]) {
    if (!paths) continue;
    for (const p of paths) {
      if (CLIENT_PREFIXES.has(p)) {
        warns.push(`${label} 用 ${p} 作拼接前缀（非端点，按前缀白名单跳过）`);
        continue;
      }
      if (!contract.some((e) => matchesDeclared(norm(e.path), p))) {
        fails.push(`${label} 调用了契约未声明的路径：${p}`);
      }
    }
  }

  // clients 标注 ↔ 实测（只核对 web/android 两维；cli/admin 是人工标注）
  for (const e of contract) {
    const measured = [];
    if (webPaths?.some((p) => sameShape(norm(e.path), p))) measured.push("web");
    if (androidPaths?.some((p) => sameShape(norm(e.path), p))) measured.push("android");
    const checked = ["web", "android"].filter((c) => (c === "web" ? webPaths : androidPaths) !== null);
    const declared = checked.filter((c) => (e.clients ?? []).includes(c));
    const missing = measured.filter((c) => !declared.includes(c));
    const extra = declared.filter((c) => !measured.includes(c));
    if (missing.length || extra.length) {
      fails.push(
        `clients 标注与实测不一致：${key(e)}（契约 [${(e.clients ?? []).join(",")}]，实测 [${measured.join(",")}]）`,
      );
    }
  }

  return { fails, warns, contract, source, webPaths, androidPaths };
}

// ---------- 4) 自测：坏样本必须红 ----------
function selftest() {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? "/tmp"), "check-protocol-"));
  const copy = (src, dst) => fs.cpSync(src, dst, { recursive: true });
  try {
    const hubTmp = path.join(tmp, "pi-hub");
    fs.mkdirSync(path.join(hubTmp, "web"), { recursive: true });
    fs.mkdirSync(path.join(hubTmp, "src"), { recursive: true });
    fs.mkdirSync(path.join(hubTmp, "protocol"), { recursive: true });
    fs.mkdirSync(path.join(hubTmp, "scripts"), { recursive: true });
    // 副本要跑**副本里的**脚本：HUB 由脚本位置推出，跑原脚本会读回原仓的契约（自测就假绿）。
    fs.copyFileSync(SELF, path.join(hubTmp, "scripts/check-protocol.mjs"));
    const scriptCopy = path.join(hubTmp, "scripts/check-protocol.mjs");
    copy(path.join(HUB, "src"), path.join(hubTmp, "src"));
    for (const f of fs.readdirSync(path.join(HUB, "web"))) {
      if (f.endsWith(".js")) fs.copyFileSync(path.join(HUB, "web", f), path.join(hubTmp, "web", f));
    }
    copy(path.join(HUB, "protocol"), path.join(hubTmp, "protocol"));
    const andDir = path.join(tmp, "pi-hub-android/app/src/main/java/dev/pi/hub");
    fs.mkdirSync(andDir, { recursive: true });
    if (fs.existsSync(ANDROID_API)) fs.copyFileSync(ANDROID_API, path.join(andDir, "Api.kt"));

    const run = () => {
      try {
        execFileSync(process.execPath, [scriptCopy, "--root", tmp], { stdio: "pipe", encoding: "utf8" });
        return 0;
      } catch (err) {
        return err.status ?? 1;
      }
    };
    const contractFile = path.join(hubTmp, "protocol/endpoints.json");
    const read = () => JSON.parse(fs.readFileSync(contractFile, "utf8"));
    const write = (d) => fs.writeFileSync(contractFile, JSON.stringify(d, null, 2) + "\n");

    let bad = 0;
    const ok = (name, cond) => {
      console.log(`${cond ? "SELFTEST OK" : "SELFTEST FAIL"} ${name}`);
      if (!cond) bad++;
    };

    ok("基线副本 rc=0", run() === 0);

    const base = read();
    write({ ...base, endpoints: base.endpoints.filter((e) => e.id !== "health") });
    ok("删掉一个端点 → exit 1", run() === 1);

    write({
      ...base,
      endpoints: base.endpoints.map((e) => (e.id === "health" ? { ...e, path: "/v1/helth" } : e)),
    });
    ok("契约路径拼错 → exit 1", run() === 1);

    write({
      ...base,
      endpoints: base.endpoints.map((e) =>
        e.id === "web-login" ? { ...e, clients: e.clients.filter((c) => c !== "web") } : e,
      ),
    });
    ok("clients 标注漏掉 web → exit 1", run() === 1);

    write(base);
    ok("恢复后 rc=0", run() === 0);
    console.log(`SELFTEST ${bad === 0 ? "OK" : "FAIL"}`);
    process.exit(bad === 0 ? 0 : 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (flag("--selftest")) selftest();

// ---------- 5) 主流程 ----------
const contractFile = path.join(HUB, "protocol/endpoints.json");
if (!fs.existsSync(contractFile)) {
  console.error(`[protocol] FAIL 缺契约文件：${contractFile}`);
  process.exit(2);
}
const contract = JSON.parse(fs.readFileSync(contractFile, "utf8")).endpoints ?? [];
const webDir = path.join(HUB, "web");
const webPaths = fs.existsSync(webDir)
  ? [
      ...new Set(
        fs
          .readdirSync(webDir)
          .filter((f) => f.endsWith(".js") && f !== "sw.js")
          .flatMap((f) => extractConsumerPaths(fs.readFileSync(path.join(webDir, f), "utf8"))),
      ),
    ]
  : null;
const androidPaths = fs.existsSync(ANDROID_API) ? extractConsumerPaths(fs.readFileSync(ANDROID_API, "utf8")) : null;
if (!fs.existsSync(ANDROID_API)) console.error(`[protocol] SKIP android 侧（未找到 ${ANDROID_API}）`);

const source = sourceRoutes(path.join(HUB, "src"));
const { fails, warns } = analyze({ contract, source, webPaths, androidPaths });
const both = contract.filter(
  (e) => (e.clients ?? []).includes("web") && (e.clients ?? []).includes("android"),
).length;

if (flag("--json")) {
  console.log(
    JSON.stringify(
      {
        ok: fails.length === 0,
        counts: { contract: contract.length, source: source.length, web: webPaths?.length ?? null, android: androidPaths?.length ?? null, both },
        fails,
        warns,
      },
      null,
      2,
    ),
  );
} else {
  console.log(
    `[protocol] 契约 ${contract.length} 条；源码路由 ${source.length} 条；web 消费 ${webPaths?.length ?? "SKIP"} 条；android 消费 ${androidPaths?.length ?? "SKIP"} 条；两端共用 ${both} 条`,
  );
  for (const w of warns) console.log(`[protocol] WARN ${w}`);
  for (const f of fails) console.log(`[protocol] FAIL ${f}`);
  console.log(`[protocol] ${fails.length ? "FAIL" : "PASS"}（FAIL=${fails.length} WARN=${warns.length}）`);
}
process.exit(fails.length ? 1 : 0);
