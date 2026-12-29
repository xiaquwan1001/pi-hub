#!/usr/bin/env node
/**
 * web 端点路径消费门（protocol-ui-unify-r1，C-W1）。
 *
 * 为什么需要：`pi-hub-web/*.js` 过去手写 `/v1/...` 路径字面量，契约改了路径前端只能靠人肉 grep；
 * 现在统一走 `endpointPath("契约 endpoint id", { 占位参数 })`（`protocol-path.js`，端点表来自生成物
 * `protocol.generated.js`）。这一步必须被门钉住，否则新调用点又会长回字面量。三条判据：
 *   A 残留字面量：web 源码（排除 `protocol.generated.js` / `scripts/` / `dist/` / `sw.js` / `node_modules/`）
 *     的**代码字符串字面量**（注释与文档字符串不算）不得等于任何契约端点 path 模板（`${...}` 与 `:name`
 *     都归一化成通配段）；其它 `/v1/...` 字面量必须逐条列进 `WHITELIST` 并写理由（只允许非契约前缀），
 *     契约端点不准进白名单。
 *   B 调用形状：所有 `endpointPath("id", {...})` 的 id 必须在生成物 `ENDPOINTS` 里；占位参数不缺不多
 *     （多参数运行期也会 throw RangeError）；首个实参必须是字符串字面量 id；调用 endpointPath 的文件
 *     必须从 `./protocol-path.js` import 它。
 *   C `--selftest`：合成临时 web 目录跑同一套判据 —— 坏样本（残留字面量 / 未知 id / 缺占位 / 多余参数 /
 *     未列白名单的 `/v1` 字面量）必红，好样本（含注释里的 `/v1/...`、白名单前缀）必绿；同时真源仍须绿。
 *   D 运行时行为：`protocol-path.js#endpointPath` 的无占位/编码/缺参/多参/未知 id（RangeError 消息点名）。
 *
 * 真源：`packages/protocol/endpoints.json`（95 条，路径模板；新增 `thinking-defaults-set`；dispatch-r12 新增 `session-inactive`，dispatch-r13 新增 `global-events`，automation-boundaries-r1 新增 `usage`，queue-reorder-r1 新增 `session-queue-get`/`session-queue-move`，session-ops-panel-r1 新增 `admin-diagnostics`，sudo-bridge-r1 Lane2 新增 `session-bridge-answer`，boot-GUI R3 新增 `ops-boot-list-get`/`ops-boot-list-put`/`workspaces-boot-inbox-get`/`workspaces-boot-inbox-put`，client-pi-config-r1 新增 `pi-model-config-get`/`pi-model-config-gateway-put`，client-plugin-admin-r1 新增 `plugins-search`/`plugins-install`/`plugins-remove`）+ 生成物 `pi-hub-web/protocol.generated.js`
 * （`ENDPOINTS` —— 两者 id 集合必须一致）。零依赖 node，不联网、不启服务。
 * 退出码：0=全过 / 1=有 FAIL。用法：node test/web-protocol-paths.mjs [--selftest]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.resolve(HERE, "..");
const PROTOCOL = path.join(HUB, "packages", "protocol");
const WEB = path.resolve(HUB, "packages", "web");

const SELFTEST = process.argv.includes("--selftest");

const contract = JSON.parse(fs.readFileSync(path.join(PROTOCOL, "endpoints.json"), "utf8"));
const generated = await import("../packages/web/protocol.generated.js");
const ENDPOINTS = generated.ENDPOINTS;

/** 契约端点：id → path 模板（按契约顺序）。 */
const CONTRACT = new Map(contract.endpoints.map((ep) => [ep.id, ep.path]));

/**
 * 允许保留的**非契约** `/v1` 字面量（归一化后的 path 模板 → 理由）。
 * 规则：只能是非契约路径或拼接前缀；契约已声明的端点一律禁止豁免（下面会自检）。
 * 目前 web 源码里没有需要豁免的字面量（`sw.js` 的 `/v1/` 前缀在排除面之外）。
 */
const WHITELIST = new Map([
  // 例：["/v1/admin", "拼接前缀：web 只拼 /v1/admin + 子路径，不是独立端点"],
]);

/** 不进扫描面的文件（各有理由）。 */
const SKIP_FILES = new Map([
  ["protocol.generated.js", "生成物：端点表本身由契约逐字节决定（gen-protocol --check 钉）"],
  ["protocol-path.js", "实现文件：`endpointPath(id, params)` 本体，占位模板来自生成物"],
  ["sw.js", "Service Worker：只用 `/v1/` 当排除前缀（不发请求）"],
]);

const SKIP_DIRS = new Set(["dist", "scripts", "node_modules"]);

/** 把 path/字面量归一成「段形状」：`:name` 与 `${...}`（扫描器记作 `${}`）都算通配段。 */
function canonical(pathTemplate) {
  return pathTemplate
    .split("?")[0]
    .split("#")[0]
    .split("/")
    .map((seg) => (seg.startsWith(":") || seg.includes("${}") ? ":" : seg))
    .join("/");
}

/** 归一化模板 → 命中它的契约端点 id 列表（`/v1/sessions` 同时是 sessions-list 与 sessions-create）。 */
const CONTRACT_BY_CANONICAL = new Map();
for (const [id, p] of CONTRACT) {
  const key = canonical(p);
  CONTRACT_BY_CANONICAL.set(key, [...(CONTRACT_BY_CANONICAL.get(key) ?? []), id]);
}

/**
 * 轻量 JS 扫描器：区分代码 / 行注释 / 块注释 / 字符串 / 模板字符串（含 `${}` 里的嵌套代码）。
 * 返回 `literals`（字符串与模板字面量，模板里的插值记作 `${}`）与 `masked`（注释与字面量内容
 * 全部换成空格、保留换行的同长代码），后者用来定位真正的 `endpointPath(...)` 调用。
 */
export function scanSource(code) {
  const literals = [];
  const masked = code.split("");
  const blank = (from, to) => {
    for (let k = from; k < to && k < masked.length; k++) if (masked[k] !== "\n") masked[k] = " ";
  };
  const stack = [{ mode: "code", brace: 0 }];
  const n = code.length;
  let i = 0;
  while (i < n) {
    const top = stack[stack.length - 1];
    const c = code[i];
    if (top.mode === "code") {
      if (c === "/" && code[i + 1] === "/") {
        const nl = code.indexOf("\n", i);
        const end = nl < 0 ? n : nl;
        blank(i, end);
        i = end;
        continue;
      }
      if (c === "/" && code[i + 1] === "*") {
        const close = code.indexOf("*/", i + 2);
        const end = close < 0 ? n : close + 2;
        blank(i, end);
        i = end;
        continue;
      }
      if (c === '"' || c === "'") {
        let j = i + 1;
        let value = "";
        while (j < n && code[j] !== c) {
          if (code[j] === "\\") {
            value += code.slice(j, j + 2);
            j += 2;
            continue;
          }
          value += code[j++];
        }
        literals.push({ kind: "string", start: i, value });
        blank(i, j + 1);
        i = j + 1;
        continue;
      }
      if (c === "`") {
        stack.push({ mode: "template", start: i, value: "" });
        blank(i, i + 1);
        i++;
        continue;
      }
      if (c === "{") {
        top.brace++;
        i++;
        continue;
      }
      if (c === "}") {
        if (stack.length > 1 && top.brace === 0) {
          stack.pop();
          blank(i, i + 1);
          i++;
          continue;
        }
        top.brace = Math.max(0, top.brace - 1);
        i++;
        continue;
      }
      i++;
      continue;
    }
    // 模板字符串帧
    if (c === "\\") {
      top.value += code.slice(i, i + 2);
      blank(i, Math.min(n, i + 2));
      i += 2;
      continue;
    }
    if (c === "`") {
      literals.push({ kind: "template", start: top.start, value: top.value });
      const start = top.start;
      stack.pop();
      blank(i, i + 1);
      void start;
      i++;
      continue;
    }
    if (c === "$" && code[i + 1] === "{") {
      top.value += "${}";
      stack.push({ mode: "code", brace: 0 });
      blank(i, i + 2);
      i += 2;
      continue;
    }
    top.value += c;
    blank(i, i + 1);
    i++;
  }
  return { literals, masked: masked.join("") };
}

const lineOf = (code, index) => code.slice(0, index).split("\n").length;

/** 从 `masked` 里的调用点解析 `endpointPath("id"[, {...}])` 的 id 与参数键列表。 */
function parseCallArgs(code, masked, openParen) {
  const fail = (why) => ({ ok: false, why });
  let i = openParen + 1;
  const skipWs = () => {
    while (i < code.length && /\s/.test(code[i])) i++;
  };
  skipWs();
  // 首个实参必须是字符串字面量（模板无插值也接受）
  let id = null;
  if (code[i] === '"' || code[i] === "'" || code[i] === "`") {
    const quote = code[i];
    let j = i + 1;
    while (j < code.length && code[j] !== quote) {
      if (code[j] === "\\") j += 2;
      else if (quote === "`" && code[j] === "$" && code[j + 1] === "{") return fail("id 不能带插值");
      else j++;
    }
    id = code.slice(i + 1, j);
    i = j + 1;
    skipWs();
  } else {
    return fail("首个实参必须是字符串字面量 endpoint id");
  }
  if (code[i] === ")") return { ok: true, id, keys: [] };
  if (code[i] !== ",") return fail("endpointPath 参数形状无法识别（id 后既不是 , 也不是 )）");
  i++;
  skipWs();
  if (code[i] === ")") return { ok: true, id, keys: [] };
  if (code[i] !== "{") return fail("第二个实参必须是对象字面量（占位参数表）");
  // 收集顶层对象键（支持简写 `{ id }`、`{ id: x }`、字符串键、嵌套值与引号）
  const keys = [];
  let depth = 0;
  let expectKey = true;
  let segStart = i + 1;
  const pushKey = (rawKey) => {
    let key = rawKey.trim();
    if (key.length >= 2 && (key[0] === '"' || key[0] === "'") && key.endsWith(key[0])) key = key.slice(1, -1);
    if (key.startsWith("...")) return fail("不支持展开实参（静态门无法核对占位符）");
    if (!key) return fail("对象字面量里有空键");
    keys.push(key);
    return null;
  };
  let j = i + 1; // 跳过 '{'
  let stopped = null;
  while (j < code.length) {
    const ch = code[j];
    if (ch === '"' || ch === "'" || ch === "`") {
      let k = j + 1;
      while (k < code.length && code[k] !== ch) {
        if (code[k] === "\\") k += 2;
        else if (ch === "`" && code[k] === "$" && code[k + 1] === "{") {
          // 模板插值里可能有 `}`/`,`：跳到配对的 `}` 再继续
          let depth2 = 1;
          k += 2;
          while (k < code.length && depth2 > 0) {
            if (code[k] === "{") depth2++;
            else if (code[k] === "}") depth2--;
            k++;
          }
        } else k++;
      }
      j = k + 1;
      continue;
    }
    if (ch === "{" || ch === "[" || ch === "(") {
      depth++;
      j++;
      continue;
    }
    if (ch === "}" || ch === "]" || ch === ")") {
      if (ch === "}" && depth === 0) break;
      depth = Math.max(0, depth - 1);
      j++;
      continue;
    }
    if (depth === 0 && ch === ",") {
      if (expectKey) {
        stopped = pushKey(code.slice(segStart, j));
        if (stopped) break;
      }
      expectKey = true;
      segStart = j + 1;
      j++;
      continue;
    }
    if (depth === 0 && ch === ":") {
      if (expectKey) {
        stopped = pushKey(code.slice(segStart, j));
        if (stopped) break;
        expectKey = false;
        segStart = j + 1;
      }
      j++;
      continue;
    }
    j++;
  }
  if (!stopped && expectKey) {
    const tail = code.slice(segStart, j);
    if (tail.trim()) stopped = pushKey(tail);
  }
  if (stopped) return stopped;
  return { ok: true, id, keys };
}

/**
 * 判据 A+B 的纯函数核心（真跑与 selftest 共用）。
 * `failures` 分三组返回（残留字面量 / 未列白名单 / 调用形状），门按组点名。
 * @param {Map<string,string>} sources 文件名 → 源码
 * @param {{contract: Map<string,string>, endpoints: object, whitelist: Map<string,string>, byCanonical: Map<string,string[]>}} world
 * @returns {{failures: string[], residual: string[], unlisted: string[], callFailures: string[], calls: number, literals: number, checkedFiles: number, notes: string[]}}
 */
export function analyzeSources(sources, world) {
  const failures = [];
  const residual = [];
  const unlisted = [];
  const callFailures = [];
  const notes = [];
  let calls = 0;
  let literals = 0;

  // 白名单自检：契约已声明的端点不许豁免
  for (const [tpl, reason] of world.whitelist) {
    const canon = canonical(tpl);
    if (world.contract.has(tpl) || [...world.contract.values()].some((p) => canonical(p) === canon)) {
      failures.push(`白名单条目 ${JSON.stringify(tpl)} 命中契约已声明端点，不允许豁免（${reason}）`);
    }
    if (!reason || !reason.trim()) failures.push(`白名单条目 ${JSON.stringify(tpl)} 缺理由`);
  }

  for (const [name, code] of [...sources].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (SKIP_FILES.has(name)) continue;
    const { literals: lits, masked } = scanSource(code);
    literals += lits.length;

    // ---------- A 残留字面量 ----------
    for (const lit of lits) {
      const value = lit.value;
      if (!value.startsWith("/v1")) continue;
      const pathPart = value.split("?")[0].split("#")[0];
      if (!pathPart.startsWith("/v1")) continue;
      const canon = canonical(pathPart);
      const hitIds = world.byCanonical.get(canon) ?? [];
      const at = `${name}:${lineOf(code, lit.start)}`;
      if (hitIds.length) {
        const msg = `${at} 残留契约端点路径字面量 ${JSON.stringify(value)}（契约 id ${hitIds.join(" / ")}）：改用 endpointPath(${JSON.stringify(hitIds[0])}, {...})`;
        residual.push(msg);
        failures.push(msg);
        continue;
      }
      // 非契约 /v1 路径：必须逐条进白名单（只允许前缀/非契约）
      const wl = [...world.whitelist.keys()].find((key) => canonical(key) === canon);
      if (!wl) {
        const msg = `${at} /v1 字面量 ${JSON.stringify(value)} 既不是契约端点也不在白名单：改用 endpointPath 或补 WHITELIST（写理由）`;
        unlisted.push(msg);
        failures.push(msg);
      } else {
        notes.push(`${at} 白名单放行 ${JSON.stringify(value)}`);
      }
    }

    // ---------- B endpointPath 调用形状 ----------
    const re = /\bendpointPath\s*\(/g;
    let m;
    let used = 0;
    while ((m = re.exec(masked))) {
      const openParen = m.index + m[0].length - 1;
      const parsed = parseCallArgs(code, masked, openParen);
      calls += 1;
      used += 1;
      const at = `${name}:${lineOf(code, m.index)}`;
      if (!parsed.ok) {
        callFailures.push(`${at} endpointPath 调用形状错误：${parsed.why}`);
        continue;
      }
      const { id, keys } = parsed;
      if (!Object.prototype.hasOwnProperty.call(world.endpoints, id)) {
        callFailures.push(`${at} endpointPath 未知 id ${JSON.stringify(id)}（不在生成物 ENDPOINTS / 契约端点表里）`);
        continue;
      }
      const tpl = world.endpoints[id].path;
      const need = tpl
        .split("/")
        .filter((seg) => seg.startsWith(":"))
        .map((seg) => seg.slice(1));
      const missing = need.filter((k) => !keys.includes(k));
      const extra = keys.filter((k) => !need.includes(k));
      if (missing.length) {
        callFailures.push(`${at} endpointPath(${JSON.stringify(id)}) 缺占位参数：${missing.join(", ")}（path ${tpl}）`);
      }
      if (extra.length) {
        callFailures.push(`${at} endpointPath(${JSON.stringify(id)}) 多余参数：${extra.join(", ")}（path ${tpl} 的占位符是 ${need.join(", ") || "无"}）`);
      }
    }
    if (used > 0 && !/import\s*\{[^}]*\bendpointPath\b[^}]*\}\s*from\s*["']\.\/protocol-path\.js["']/.test(code)) {
      callFailures.push(`${name} 调用了 endpointPath 却没从 ./protocol-path.js import 它`);
    }
  }
  failures.push(...callFailures);
  return { failures, residual, unlisted, callFailures, calls, literals, checkedFiles: sources.size, notes };
}

/** 递归列 web 源文件（排除 SKIP_DIRS 与 SKIP_FILES）。 */
function collectWebSources(webDir) {
  const out = new Map();
  const walk = (rel) => {
    const dir = path.join(webDir, rel);
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(relPath);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".js") || SKIP_FILES.has(relPath)) continue;
      out.set(relPath, fs.readFileSync(path.join(dir, entry.name), "utf8"));
    }
  };
  walk("");
  return out;
}

// ---------- --selftest：合成临时目录证明坏样本必红、好样本必绿 ----------

function selftest(world) {
  let bad = 0;
  const ok = (name, cond, detail = "") => {
    if (cond) console.log(`[selftest] OK ${name}${detail ? ` — ${detail}` : ""}`);
    else {
      console.error(`[selftest] FAIL ${name}${detail ? ` — ${detail}` : ""}`);
      bad += 1;
    }
  };
  const HEAD = 'import { endpointPath } from "./protocol-path.js";\n';
  const run = (files, whitelist = world.whitelist) =>
    analyzeSources(new Map(Object.entries(files)), { ...world, whitelist });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-web-protocol-paths-"));
  try {
    // 1) 好样本：字面量全走 endpointPath；注释/JSDoc 里的 /v1/... 不算残留；白名单前缀放行
    const goodDir = path.join(tmp, "good");
    fs.mkdirSync(goodDir, { recursive: true });
    fs.writeFileSync(
      path.join(goodDir, "caller.js"),
      `${HEAD}// 注释里的 /v1/sessions 与 JSDoc \`POST /v1/sessions/:id/model\` 不算残留
/** 文档串：GET /v1/health · /v1/sessions/:id/history */
export async function demo(api, id, state) {
  const p = endpointPath("session-model", { id });
  await api(p, { method: "POST", body: {} });
  await api(\`\${endpointPath("files")}?path=\${encodeURIComponent(state.path)}\`);
  await api(\`\${endpointPath("session-history", { id: id ?? "x" })}?limit=5&around=\${encodeURIComponent("e")}\`);
  await api(endpointPath("sessions-list", { }));
  await api(endpointPath("session-ui-answer", { id, uiId: state.uiId }));
  return api("/v1/admin" + "/status");
}
`,
    );
    const goodWhitelist = new Map([...world.whitelist, ["/v1/admin", "合成前缀样本：只拼前缀不直接发请求"]]);
    const goodDirs = collectWebSources(goodDir);
    ok("合成目录能列出文件", goodDirs.size === 1, [...goodDirs.keys()].join(","));
    const good = analyzeSources(goodDirs, { ...world, whitelist: goodWhitelist });
    ok("好样本全绿（含注释里的 /v1 与白名单前缀）", good.failures.length === 0, good.failures.join(" | "));
    ok("好样本确实抽到 endpointPath 调用", good.calls === 5, `calls=${good.calls}`);

    // 2) 坏样本 1：残留契约端点字面量（普通字符串）
    const r1 = run({ "bad-literal.js": 'export const u = "/v1/sessions";\n' });
    ok(
      "坏样本 1 残留字面量必红（并列出同模板的多个契约 id）",
      r1.residual.length === 1 && r1.residual[0].includes("sessions-list") && r1.residual[0].includes("sessions-create"),
      r1.failures.join(" | "),
    );

    // 3) 坏样本 2：残留契约端点模板字面量（带占位符）
    const r2 = run({ "bad-template.js": 'export const u = (id) => `/v1/sessions/${id}/history?limit=5`;\n' });
    ok("坏样本 2 模板字面量必红", r2.residual.length === 1 && r2.residual[0].includes("session-history"), r2.failures.join(" | "));

    // 4) 坏样本 3：未知 id
    const r3 = run({ "bad-id.js": `${HEAD}export const u = () => endpointPath("no-such-endpoint");\n` });
    ok("坏样本 3 未知 id 必红", r3.callFailures.length === 1 && r3.callFailures[0].includes("no-such-endpoint"), r3.failures.join(" | "));

    // 5) 坏样本 4：缺占位参数（完全没传 / 传了别的键）
    const r4 = run({
      "bad-missing.js": `${HEAD}export const a = () => endpointPath("session-model");\nexport const b = () => endpointPath("session-history", { other: 1 });\n`,
    });
    ok(
      "坏样本 4 缺占位必红（两条）",
      r4.callFailures.filter((f) => f.includes("缺占位参数") && f.includes("id")).length === 2,
      r4.failures.join(" | "),
    );

    // 6) 坏样本 5：多余参数
    const r5 = run({ "bad-extra.js": `${HEAD}export const u = () => endpointPath("models", { id: "x" });\n` });
    ok("坏样本 5 多余参数必红", r5.callFailures.length === 1 && r5.callFailures[0].includes("多余参数"), r5.failures.join(" | "));

    // 7) 坏样本 6：非契约 /v1 字面量未列白名单
    const r6 = run({ "bad-prefix.js": 'export const u = "/v1/admin" + "/status";\n' });
    ok("坏样本 6 未列白名单的 /v1 前缀必红", r6.unlisted.length === 1, r6.failures.join(" | "));

    // 8) 坏样本 7：白名单豁免契约端点 → 自检红
    const r7 = run({}, new Map([["/v1/sessions", "试图豁免契约端点"]]) );
    ok("坏样本 7 白名单命中契约端点必红", r7.failures.some((f) => f.includes("不允许豁免")), r7.failures.join(" | "));

    // 9) 坏样本 8：动态 id（非字面量）
    const r8 = run({ "bad-dynamic.js": `${HEAD}export const u = (id) => endpointPath(id, { id });\n` });
    ok("坏样本 8 动态 id 必红", r8.callFailures.length === 1 && r8.callFailures[0].includes("字符串字面量"), r8.failures.join(" | "));

    // 10) 坏样本 9：调用 endpointPath 却没 import
    const r9 = run({ "bad-import.js": 'export const u = () => endpointPath("health");\n' });
    ok("坏样本 9 缺 import 必红", r9.callFailures.length === 1 && r9.callFailures[0].includes("没从 ./protocol-path.js import"), r9.failures.join(" | "));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  // 11) 真实 web 目录必须在场（临时目录之外的真样本）
  ok("真实 web 目录存在 callers", fs.existsSync(WEB), WEB);
  return bad === 0 ? 0 : 1;
}

// ---------- 主流程 ----------

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

// 真源自洽：生成物 ENDPOINTS 的 id 集合 = 契约 endpoints[].id，path 也一致
const genIds = Object.keys(ENDPOINTS).sort();
const contractIds = [...CONTRACT.keys()].sort();
check(
  "A0 生成物 ENDPOINTS 键集 = 契约端点 id",
  JSON.stringify(genIds) === JSON.stringify(contractIds),
  `generated=${genIds.length} contract=${contractIds.length}`,
);
check("A0 契约端点条数 = 95", CONTRACT.size === 95, `${CONTRACT.size}`);
const pathMismatch = contractIds.filter((id) => ENDPOINTS[id]?.path !== CONTRACT.get(id));
check("A0 生成物 path = 契约 path（逐条）", pathMismatch.length === 0, pathMismatch.join(", "));

// ---------- A2 字段 schema 生成物（dispatch-r14 P-SCHEMA） ----------
const contractFieldEvents = contract.events.filter((e) => Array.isArray(e.fields)).map((e) => e.type).sort();
const genEventFieldKeys = Object.keys(generated.EVENT_FIELDS ?? {}).sort();
check(
  "A2 生成物 EVENT_FIELDS 键集 = 契约声明 fields 的事件 type",
  JSON.stringify(genEventFieldKeys) === JSON.stringify(contractFieldEvents) && contractFieldEvents.length === contract.events.length,
  `generated=${genEventFieldKeys.length} contract=${contractFieldEvents.length}`,
);
check(
  "A2 契约全部事件声明了 fields（含 type:string 字段）",
  contract.events.every((e) => Array.isArray(e.fields) && e.fields.some((f) => f.name === "type" && f.type === "string")),
  `${contractFieldEvents.length}/${contract.events.length}`,
);
const contractFieldEndpoints = contract.endpoints
  .filter((e) => e.request !== undefined || e.response !== undefined)
  .map((e) => e.id)
  .sort();
const genEndpointFieldKeys = Object.keys(generated.ENDPOINT_FIELDS ?? {}).sort();
check(
  "A2 生成物 ENDPOINT_FIELDS 键集 = 契约声明 request/response 的端点 id",
  JSON.stringify(genEndpointFieldKeys) === JSON.stringify(contractFieldEndpoints),
  `generated=${genEndpointFieldKeys.length} contract=${contractFieldEndpoints.length}`,
);
check(
  "A2 生成物 ENDPOINT_FIELDS 含 session-inactive 的 request/response 字段（inactive 布尔）",
  generated.ENDPOINT_FIELDS?.["session-inactive"]?.request?.some((f) => f.name === "inactive" && f.type === "boolean") === true &&
    generated.ENDPOINT_FIELDS?.["session-inactive"]?.response?.some((f) => f.name === "inactive" && f.type === "boolean") === true,
);

const sources = collectWebSources(WEB);
const world = { contract: CONTRACT, endpoints: ENDPOINTS, whitelist: WHITELIST, byCanonical: CONTRACT_BY_CANONICAL };
const result = analyzeSources(sources, world);
check(
  `A web 源文件无契约端点路径字面量残留（扫描 ${result.checkedFiles} 个 .js）`,
  result.residual.length === 0,
  result.residual.join(" | "),
);
check("A' 非契约 /v1 字面量全部在白名单内", result.unlisted.length === 0, result.unlisted.join(" | "));
check(
  "B 所有 endpointPath 调用：id 存在 + 占位参数齐全不多 + 有 import",
  result.callFailures.length === 0,
  result.callFailures.join(" | "),
);
check("B'' 白名单条目都带理由且不豁免契约端点", result.failures.length === result.residual.length + result.unlisted.length + result.callFailures.length, result.failures.filter((f) => f.includes("白名单条目")).join(" | "));
check(
  "B' 调用点确实改走 endpointPath（数量 ≥ 40）",
  result.calls >= 40,
  `endpointPath 调用 ${result.calls} 处 / 字面量 ${result.literals} 个`,
);

// ---------- D 运行时行为：protocol-path.js#endpointPath 的契约（C-W1） ----------
const { endpointPath } = await import("../packages/web/protocol-path.js");
const rangeErr = (fn) => {
  try {
    fn();
    return null;
  } catch (err) {
    return err instanceof RangeError ? err.message : `非 RangeError: ${err}`;
  }
};
check("D1 无占位端点直接给路径", endpointPath("health") === "/v1/health" && endpointPath("files") === "/v1/files");
check(
  "D2 占位符替换 + encodeURIComponent",
  endpointPath("session-model", { id: "a b/c" }) === "/v1/sessions/a%20b%2Fc/model" &&
    endpointPath("session-ui-answer", { id: "s1", uiId: "u9" }) === "/v1/sessions/s1/ui/u9",
  `${endpointPath("session-model", { id: "a b/c" })} / ${endpointPath("session-ui-answer", { id: "s1", uiId: "u9" })}`,
);
const missMsg = rangeErr(() => endpointPath("session-history", {}));
check("D3 缺占位参数 → RangeError 且点名缺的 id", typeof missMsg === "string" && missMsg.includes("id"), String(missMsg));
check("D3 占位参数为空串也算缺", rangeErr(() => endpointPath("session-history", { id: "" })) !== null);
const extraMsg = rangeErr(() => endpointPath("models", { id: "x" }));
check("D4 多余参数 → RangeError 且点名多余键", typeof extraMsg === "string" && extraMsg.includes("id"), String(extraMsg));
const unknownMsg = rangeErr(() => endpointPath("no-such-endpoint"));
check("D5 未知 id → RangeError 且带 id", typeof unknownMsg === "string" && unknownMsg.includes("no-such-endpoint"), String(unknownMsg));
check("D5 原型链上的键不算端点", rangeErr(() => endpointPath("toString")) !== null && rangeErr(() => endpointPath("__proto__")) !== null);

console.log(`\n checks: files=${result.checkedFiles} endpointPathCalls=${result.calls} literals=${result.literals}`);

if (SELFTEST) {
  const bad = selftest(world);
  const rc = failures === 0 && bad === 0 ? 0 : 1;
  console.log(rc === 0 ? "\nWEB-PROTOCOL-PATHS: selftest OK" : "\nWEB-PROTOCOL-PATHS: selftest FAIL");
  process.exit(rc);
}

console.log(failures ? `\nWEB-PROTOCOL-PATHS: FAIL (${failures})` : "\nWEB-PROTOCOL-PATHS: OK");
process.exit(failures ? 1 : 0);
