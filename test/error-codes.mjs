#!/usr/bin/env node
/**
 * 无 code 的 HttpError 门（dispatch-r15 P-PROTO）。
 *
 * 为什么需要：客户端（web/android）按 `error.code` 分支/本地化（i18n 的 `error.<code>` 键表），
 * 而 `HttpError(status, message)` 不带第三个参数时响应体只有 `message` —— 客户端只能拿中文文案
 * 硬编码比对。dispatch-r15 之前 `src/**` 里还散着 23 处这种站点；这份门把「新增无 code 的
 * `new HttpError(...)`」变成机检红：
 *   - 扫描 `src/**\/*.mjs` 里所有 `new HttpError(` 站点（括号配平 + 顶层逗号切参数，不靠行号/正则糊）；
 *   - 第三个参数缺席 / `undefined` / `null` / 空串 = 无 code ⇒ FAIL（每条打印 file:line + 原文摘要）；
 *   - **update 相关豁免**（只排除 update，不排除别的）：`src/update*.mjs`、`src/cli/update.mjs`，以及
 *     `server.mjs` 里 `/v1/update` / `/v1/admin/update` 路由块内的站点（peer 正在改 update 路径，
 *     本门不代表它们的口径）。豁免条数会打印，仍是「可审计的排除」。
 *   - 白名单（`WHITELIST`）是窄口：每条必须写 `file` + `needle`（站点参数文本里的一段）+ `reason`，
 *     缺任何一项直接 FAIL（禁止无理由放行）；匹配不到任何站点的陈旧条目也 FAIL（防逃生门常驻）。
 *     当前白名单为空 —— 23 处历史无 code 站点已在 dispatch-r15 补齐稳定 code。
 *
 * 用法：node test/error-codes.mjs [--root <repo 根，默认本仓>] [--selftest]
 * 退出码：0=全绿 / 1=有红 / 2=用法错误。
 * 不联网、不 spawn hub、不写文件（--selftest 只在系统临时目录建坏样本树）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const HUB = path.resolve(path.dirname(SELF), "..");
const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};

/**
 * 窄口白名单：无 code 站点在这里登记才能放行（每条必须带 reason）。
 * 当前为空：dispatch-r15 已把全部 23 处历史站点补上稳定 code，门要求新增站点一律带 code。
 */
export const WHITELIST = Object.freeze([]);

/** update 相关文件（豁免）：只排除 update，不含其它任何文件。 */
const UPDATE_FILE_RE = /(?:^|\/)(?:update[^/]*\.mjs|cli\/update\.mjs)$/;
/** update 路由块的条件文本（豁免块内站点）：`/v1/update`、`/v1/admin/update`、`parts[2] === "update"`。 */
const UPDATE_ROUTE_RE = /\/v1\/(?:admin\/)?update\b|parts\[2\]\s*===\s*"update"/;

/** 括号配平：从 `new HttpError(` 的 `(` 位置起返回参数区间文本。 */
function argsText(text, openIdx) {
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return text.slice(openIdx + 1, i);
  }
  return "";
}

/** 顶层逗号切参数（尊重引号与嵌套括号）。 */
export function splitArgs(text) {
  const args = [];
  let depth = 0;
  let quote = null;
  let cur = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      cur += c;
      if (c === "\\") {
        cur += text[i + 1] ?? "";
        i++;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      cur += c;
    } else if (c === "(" || c === "[" || c === "{") {
      depth++;
      cur += c;
    } else if (c === ")" || c === "]" || c === "}") {
      depth--;
      cur += c;
    } else if (c === "," && depth === 0) {
      args.push(cur.trim());
      cur = "";
    } else {
      cur += c;
    }
  }
  if (cur.trim()) args.push(cur.trim());
  return args;
}

/** 一个站点有没有 code：第三参数存在且不是 `undefined` / `null` / 空。 */
const hasCode = (args) => args.length >= 3 && !["", "undefined", "null"].includes(args[2].trim());

/** 抽出 `text` 里全部 `new HttpError(...)` 站点（不含豁免判定）。 */
export function extractSites(text) {
  const sites = [];
  for (let i = text.indexOf("new HttpError("); i >= 0; i = text.indexOf("new HttpError(", i + 1)) {
    const inner = argsText(text, i + "new HttpError".length);
    const args = splitArgs(inner);
    sites.push({
      line: text.slice(0, i).split("\n").length,
      args,
      coded: hasCode(args),
      raw: `new HttpError(${inner})`.replace(/\s+/g, " "),
    });
  }
  return sites;
}

/** 找到 `if (cond) {` 块的区间（update 路由豁免用；只需识别简单块，够了）。 */
function routeBlocks(text) {
  const blocks = [];
  for (const m of text.matchAll(/\bif\s*\(/g)) {
    const condEnd = (() => {
      let depth = 0;
      let quote = null;
      for (let i = m.index + m[0].length - 1; i < text.length; i++) {
        const c = text[i];
        if (quote) {
          if (c === "\\") i++;
          else if (c === quote) quote = null;
          continue;
        }
        if (c === '"' || c === "'" || c === "`") quote = c;
        else if (c === "(") depth++;
        else if (c === ")" && --depth === 0) return i;
      }
      return -1;
    })();
    if (condEnd < 0) continue;
    const cond = text.slice(m.index + m[0].length, condEnd);
    if (!UPDATE_ROUTE_RE.test(cond)) continue;
    const open = text.indexOf("{", condEnd);
    if (open < 0) continue;
    let depth = 0;
    let quote = null;
    for (let i = open; i < text.length; i++) {
      const c = text[i];
      if (quote) {
        if (c === "\\") i++;
        else if (c === quote) quote = null;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") quote = c;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        blocks.push([m.index, i]);
        break;
      }
    }
  }
  return blocks;
}

const listSrcFiles = (root) => {
  const out = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir).sort()) {
      const abs = path.join(dir, name);
      if (fs.statSync(abs).isDirectory()) walk(abs);
      else if (name.endsWith(".mjs")) out.push(abs);
    }
  };
  walk(path.join(root, "src"));
  return out;
};

/**
 * 扫描一棵仓库树的 `src/**`：返回 `{fails, stats, rows}`。
 * `whitelist` 可传（--selftest 用），缺省 = 本文件导出的 WHITELIST。
 */
export function scanTree(root, whitelist = WHITELIST) {
  const fails = [];
  const stats = { sites: 0, coded: 0, noCode: 0, exemptUpdate: 0, whitelisted: 0, files: 0 };
  const rows = [];
  const usedWhitelist = new Set();

  // 白名单本身先验：缺 file/needle/reason 一律红（禁止无理由放行）
  whitelist.forEach((entry, idx) => {
    for (const key of ["file", "needle", "reason"]) {
      if (typeof entry?.[key] !== "string" || !entry[key].trim()) {
        fails.push(`白名单第 ${idx + 1} 条缺 ${key}（必须写 file + needle + reason，不许无理由放行）`);
      }
    }
  });

  const files = listSrcFiles(root);
  stats.files = files.length;
  for (const abs of files) {
    const rel = path.relative(root, abs).split(path.sep).join("/");
    const text = fs.readFileSync(abs, "utf8");
    const exemptFile = UPDATE_FILE_RE.test(rel);
    const updateBlocks = exemptFile ? [] : routeBlocks(text);
    for (const site of extractSites(text)) {
      stats.sites++;
      // 站点在文本里的偏移（extractSites 只给行号；重新按行号定位块判定用的偏移）
      const offset = text.split("\n").slice(0, site.line - 1).join("\n").length + (site.line > 1 ? 1 : 0);
      const inUpdateBlock = updateBlocks.some(([a, b]) => offset >= a && offset <= b);
      const at = `${rel}:${site.line}`;
      if (site.coded) {
        stats.coded++;
        rows.push({ at, kind: "coded", raw: site.raw });
        continue;
      }
      if (exemptFile || inUpdateBlock) {
        stats.exemptUpdate++;
        rows.push({ at, kind: "exempt-update", raw: site.raw });
        continue;
      }
      stats.noCode++;
      const hit = whitelist.findIndex(
        (entry) => entry && entry.file === rel && typeof entry.needle === "string" && site.raw.includes(entry.needle),
      );
      if (hit >= 0 && typeof whitelist[hit].reason === "string" && whitelist[hit].reason.trim()) {
        stats.whitelisted++;
        usedWhitelist.add(hit);
        rows.push({ at, kind: "whitelisted", raw: site.raw, reason: whitelist[hit].reason });
        continue;
      }
      fails.push(`${at} 的 new HttpError(...) 没有稳定 code（第三个参数）：${site.raw}`);
    }
  }
  whitelist.forEach((entry, idx) => {
    if (!usedWhitelist.has(idx) && entry && typeof entry.file === "string" && typeof entry.needle === "string") {
      fails.push(`白名单第 ${idx + 1} 条（${entry.file}）没有匹配到任何无 code 站点（已修好或写错，删掉它）`);
    }
  });
  return { fails, stats, rows };
}

const SELFTEST = argv.includes("--selftest");
if (SELFTEST) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-error-codes-selftest-"));
  let bad = 0;
  const ok = (name, cond, detail = "") => {
    if (!cond) bad++;
    console.log(`${cond ? "PASS" : "FAIL"} selftest:${name}${!cond && detail ? ` — ${detail}` : ""}`);
  };
  const writeTree = (name, files) => {
    const dir = path.join(tmp, name);
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
    }
    return dir;
  };
  const runCli = (root) => {
    const res = spawnSync(process.execPath, [SELF, "--root", root], { encoding: "utf8" });
    return { status: res.status, out: `${res.stdout ?? ""}${res.stderr ?? ""}` };
  };
  try {
    // 1) 好样本：每条都带 code ⇒ rc=0
    const good = writeTree("good", {
      "src/a.mjs": 'export const f = () => { throw new HttpError(400, "bad thing", "bad_thing"); };\n',
    });
    const goodRun = runCli(good);
    ok("全带 code 的好样本 rc=0", goodRun.status === 0, `rc=${goodRun.status}\n${goodRun.out.split("\n").slice(-4).join("\n")}`);

    // 2) 坏样本：无 code 站点 ⇒ rc=1 且点名 file:line
    const noCode = writeTree("no-code", {
      "src/a.mjs": 'export const f = () => { throw new HttpError(400, "no code here"); };\n',
    });
    const noCodeRun = runCli(noCode);
    ok(
      "无 code 站点 ⇒ rc=1 且点名 src/a.mjs:1",
      noCodeRun.status === 1 && noCodeRun.out.includes("src/a.mjs:1 的 new HttpError(...) 没有稳定 code"),
      `rc=${noCodeRun.status}\n${noCodeRun.out.split("\n").slice(-4).join("\n")}`,
    );

    // 3) 无 code 站点在白名单里（带理由）⇒ rc=0；同一站点不在白名单 ⇒ rc=1
    const wlRoot = writeTree("whitelist", {
      "src/b.mjs": 'export const g = () => { throw new HttpError(409, "known legacy gap"); };\n',
    });
    const wlHit = scanTree(wlRoot, [
      { file: "src/b.mjs", needle: '"known legacy gap"', reason: "selftest：带理由的白名单放行" },
    ]);
    ok("白名单（带理由）放行无 code 站点", wlHit.fails.length === 0, wlHit.fails.join("；"));
    const wlMiss = scanTree(wlRoot, []);
    ok("同一站点不在白名单 ⇒ 红", wlMiss.fails.some((f) => f.includes("src/b.mjs:1")), wlMiss.fails.join("；"));
    const wlNoReason = scanTree(wlRoot, [{ file: "src/b.mjs", needle: '"known legacy gap"', reason: "  " }]);
    ok(
      "白名单条目缺理由 ⇒ 红（禁止无理由放行）",
      wlNoReason.fails.some((f) => f.includes("白名单第 1 条缺 reason")),
      wlNoReason.fails.join("；"),
    );
    const wlStale = scanTree(good, [{ file: "src/a.mjs", needle: '"never matches"', reason: "陈旧条目" }]);
    ok(
      "白名单陈旧条目（匹配不到站点）⇒ 红",
      wlStale.fails.some((f) => f.includes("没有匹配到任何无 code 站点")),
      wlStale.fails.join("；"),
    );

    // 4) update 相关豁免：`src/update-check.mjs` 与 `/v1/admin/update` 路由块内的无 code 站点不算红
    const updFile = writeTree("update-file", {
      "src/update-check.mjs": 'export const u = () => { throw new HttpError(500, "update failed"); };\n',
    });
    const updFileRun = runCli(updFile);
    ok("src/update-check.mjs 的无 code 站点豁免（rc=0，仍打印豁免数）", updFileRun.status === 0 && /豁免/.test(updFileRun.out), updFileRun.out.split("\n").slice(-3).join("\n"));
    const updRoute = writeTree("update-route", {
      "src/server.mjs":
        'export function h() {\n  if (url.pathname === "/v1/admin/update" && method === "POST") {\n    throw new HttpError(403, "self update disabled");\n  }\n}\n',
    });
    const updRouteRun = runCli(updRoute);
    ok("/v1/admin/update 路由块内的无 code 站点豁免（rc=0）", updRouteRun.status === 0, updRouteRun.out.split("\n").slice(-3).join("\n"));
    const nonUpdRoute = writeTree("non-update-route", {
      "src/server.mjs":
        'export function h() {\n  if (url.pathname === "/v1/models" && method === "GET") {\n    throw new HttpError(503, "cannot list models");\n  }\n}\n',
    });
    const nonUpdRun = runCli(nonUpdRoute);
    ok("同一位置的 /v1/models 路由块无 code 站点仍红（豁免只认 update）", nonUpdRun.status === 1, `rc=${nonUpdRun.status}`);

    // 5) 参数切分稳健性：字符串里有逗号/右括号、第三参数是表达式也算有 code
    const tricky = writeTree("tricky", {
      "src/c.mjs":
        'export const t = () => {\n  throw new HttpError(409, `x, y) ${err.message}`, err.code ?? "fallback_code");\n};\n',
    });
    const trickyRun = runCli(tricky);
    ok("字符串里的逗号/右括号不误判（仍识别为带 code）", trickyRun.status === 0, trickyRun.out.split("\n").slice(-3).join("\n"));

    // 6) 真实仓库树：必须全绿（23 处历史站点已在 dispatch-r15 补齐，白名单为空）
    const real = scanTree(HUB, WHITELIST);
    ok(
      `真实 src/ 无 code 站点 = 0（扫描 ${real.stats.files} 个文件 / ${real.stats.sites} 个站点，白名单 ${WHITELIST.length} 条）`,
      real.fails.length === 0 && real.stats.noCode === 0,
      real.fails.slice(0, 5).join("；"),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\nerror-codes.mjs --selftest：${bad === 0 ? "OK" : `FAIL（${bad} 条）`}`);
  process.exit(bad === 0 ? 0 : 1);
}

const ROOT = path.resolve(opt("--root", HUB));
if (!fs.existsSync(path.join(ROOT, "src"))) {
  console.error(`[error-codes] FAIL 找不到 ${path.join(ROOT, "src")}（--root 指向仓库根）`);
  process.exit(2);
}
const result = scanTree(ROOT, WHITELIST);
const s = result.stats;
console.log(
  `[error-codes] src 文件 ${s.files} 个；new HttpError 站点 ${s.sites} 个（带 code ${s.coded}、` +
    `update 豁免 ${s.exemptUpdate}、白名单 ${s.whitelisted}、无 code ${s.noCode}；白名单条目 ${WHITELIST.length} 条）`,
);
for (const fail of result.fails) console.log(`FAIL ${fail}`);
if (result.fails.length) {
  console.log(`\nerror-codes.mjs：FAIL（${result.fails.length} 条）`);
  process.exit(1);
}
console.log(`error-codes.mjs：OK（无 code 的 HttpError 站点 0 个；update 豁免 ${s.exemptUpdate} 个可审计）`);
process.exit(0);
