#!/usr/bin/env node
/**
 * 协议门（decouple-r1 P）：`protocol/endpoints.json` ↔ 服务端路由 ↔ web/android 消费三方对照。
 *
 * 为什么需要：README 曾经既是文档又是唯一"契约"，服务端路由、web 的 fetch、android 的
 * Api.kt 三份手写实现之间没有任何机检。任何一端新增/改名端点，其余两端只能靠人看表。
 *
 * 口径：
 *   - 契约 = `packages/protocol/endpoints.json`（T6 起协议并入 server）；文档在 `docs/PROTOCOL.md`（README 只留入口）。
 *   - 服务端路由从 `src/*.mjs` 静态抽取：
 *       a) `method === "X" && url.pathname === "/v1/..."`（两种先后顺序都认）；
 *       b) `parts[0] === "v1"` 前缀路由族（含 `leaf === "..."`、`parts[N] === "..."`、
 *          `parts[N]` 真值 = 参数）。不解析注释——注释可以写谎。
 *   - 客户端消费从 `web/*.js`（除 `sw.js`）与 android `Api.kt` 抽取，归一化与
 *     `docs/archive/cross-platform/api-parity.mjs` 同源（`:id`/`$id`/`${...}` 全是 `*`）。
 *   - FAIL：源码有路由、契约没有；契约有 stable 端点、源码没有；客户端调用了契约未声明的
 *     路径；契约 `clients` 标注的 web/android 与实测消费不一致。
 *   - WARN：契约里 `legacy` 端点源码已无；契约声明但无任何客户端消费（`admin`/`cli` 面正常）。
 *   - 例外（写死在下面并注明理由）：客户端用 `"/v1/admin"` 当拼接前缀，不是独立端点。
 *
 * 退出码：0=无 FAIL / 1=有 FAIL / 2=用法错误 / 77=`--strict` 且 android 源码缺席（不是 PASS）。
 * 契约取数：仓内 `packages/protocol/endpoints.json`（D5：不再有独立 npm 协议包）；`--contract` 可显式覆盖；
 * 实际来源会打印成 `source=package|dir`，`--contract <json>` 可显式指定。
 *
 * 用法：node scripts/check-protocol.mjs [--root <suite 根>] [--json] [--selftest] [--strict] [--contract <json>] [--legacy-compat]
 *   `--legacy-compat`（A4 批次4 并行入口）：android 消费面改扫 `legacy-compat/src/main/java/dev/pi/hub`
 *   （Api.kt + 事件/错误码分支 + ProtocolConst），生成物/字段 schema 取 V 的
 *   `protocol-verifier/src/main/kotlin/dev/pi/hub/ProtocolGenerated.kt`；默认仍扫旧 `app/`，缺 C 源码
 *   时 `--strict` 退 77（不是 PASS）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

import { PROTOCOL_ROOT, WEB_ROOT } from "./repo-paths.mjs";

const SELF = fileURLToPath(import.meta.url);
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const HUB = path.resolve(path.dirname(SELF), "..");
const ROOT = path.resolve(opt("--root", path.resolve(HUB, "..")));
const SUITE = path.resolve(HUB, "..");
/** repo-slim-r1 G1：web 唯一位置 = 仓内 `packages/web`（`PI_HUB_WEB_REPO` 覆盖供自测/阴性验证）。 */
const PROTOCOL_DIR = PROTOCOL_ROOT;
const WEB_DIR = WEB_ROOT;
const LEGACY_COMPAT = flag("--legacy-compat");
const ANDROID_DIR = LEGACY_COMPAT
  ? path.join(ROOT, "pi-hub-android/legacy-compat/src/main/java/dev/pi/hub")
  : path.join(ROOT, "pi-hub-android/app/src/main/java/dev/pi/hub");
const ANDROID_API = path.join(ANDROID_DIR, "Api.kt");
/** 生成物落点：C 只引用 V 的生成表，不复制第二份；默认仍是旧 app/ 路径。 */
const ANDROID_GENERATED = LEGACY_COMPAT
  ? path.join(ROOT, "pi-hub-android/protocol-verifier/src/main/kotlin/dev/pi/hub/ProtocolGenerated.kt")
  : path.join(ANDROID_DIR, "ProtocolGenerated.kt");

/** 客户端把它当拼接前缀用，服务端并不存在这条路由（Api.kt 的 admin base）。 */
const CLIENT_PREFIXES = new Set(["/v1/admin"]);

/**
 * 「已规划、服务端未接线」的客户端路径：命中只出 WARN（不是 FAIL），但每条必须带 reason + owner。
 * 为什么需要：dispatch-r4 §3 要求两端先留**客户端缝**（web `subagent.js#steerPlan` / android
 * `SubagentRuns.kt#subagentSteerPlan` 返回 `POST /v1/subagents/:runId/steer` 的计划），
 * 而端点本轮**不**落进契约（只增端点、`protocolVersion` 不升，归后续 lane）。
 * 客户端缝不发任何请求（UI 入口 visible-but-disabled），但扫描器只看 `/v1/...` 字面量 ⇒ 会当成
 * 「调用了契约未声明的路径」。这张表是**窄口**，不是逃生门：
 *   - 条数上限 2（本轮只有 steer 一条；web 与 android 复用同一张表，别各写一份，超限直接 FAIL）；
 *   - 命中只 WARN，文案必须带「已规划、服务端未接线」+ path + owner；
 *   - 真正的**调用**（非 planned 的未声明路径）仍然硬 FAIL（`--selftest` 两组坏样本各钉一头）。
 * 加条目必须同步说明哪一轮会删；**端点一旦在 `protocol/endpoints.json` 落地，必须把该条删掉**
 * （留下即技术债，父会话发版时核）。
 */
const PLANNED_MAX = 2;
// dispatch-r6：`POST /v1/subagents/:runId/steer` 已落地（`protocol/endpoints.json` 有声明、两端真发请求），
// 所以 `/v1/subagents/*/steer` 那条计划条目已删 — 计划表当前为**空**。
// 再加条目的规矩不变：写清 reason + owner（哪一轮删），并在 `--selftest` 的「当前计划表为空」
// 断言那里改数字（这是有意的摩擦：让「加宽口」必须显式过一道路）。
const PLANNED_CLIENT_PATHS = new Map();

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

/**
 * 路由首行是否调用 `requireOperator(req, auth)`（client-audit 04 E6 机检口径）。
 * 只认块体开头（跳过空白与行/块注释）的守卫调用，避免把嵌套子块里的 requireOperator 误算到父路由。
 */
function blockStartsWithOperator(text, b) {
  if (b.open === b.close) return false;
  const body = text.slice(b.open + 1, b.close);
  return /^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*requireOperator\s*\(\s*req\s*,\s*auth\s*\)/.test(body);
}

/** @returns {Array<{method:string,path:string,operator:boolean}>} */
export function extractSourceRoutes(text) {
  const blocks = findBlocks(text);
  const routes = [];
  const isFamily = (b) => /parts\[0\]\s*===\s*"v1"/.test(b.cond);
  for (const b of blocks) {
    const methods = condMethods(b.cond);
    if (!methods.length) continue; // 无 method 的行只是兜底 404 / 内层再判
    const operator = blockStartsWithOperator(text, b);
    const literal = condPathname(b.cond);
    if (literal) {
      for (const method of methods) routes.push({ method, path: literal, operator });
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
      for (const method of methods) routes.push({ method, path: p, operator });
    }
  }
  return routes;
}

/** 递归列 src 目录下的 .mjs（repo-slim-r1 G2 后插件面实现落在 src/plugin-boundary/ 子目录）。 */
function listSrcMjs(dir, prefix = "") {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listSrcMjs(full, rel));
    else if (entry.isFile() && entry.name.endsWith(".mjs")) out.push({ file: rel, full });
  }
  return out;
}

function sourceRoutes(dir) {
  const seen = new Map();
  for (const { file, full } of listSrcMjs(dir)) {
    const text = fs.readFileSync(full, "utf8");
    for (const r of extractSourceRoutes(text)) seen.set(`${r.method} ${r.path}`, { ...r, file });
  }
  return [...seen.values()];
}

/**
 * 生成物不是「客户端手写消费」：`web/protocol.generated.js` 是契约的逐字镜像（`scripts/gen-protocol.mjs
 * --check` 钉死字节），若参与下面的「clients 标注 ↔ 实测」对照，契约里每条端点都会被算成 web 消费 ⇒ 天生误红。
 * 排除它的同时要求它带生成头：谁把产物手改掉（或把别的代码塞进这个文件）即刻红。
 */
const GENERATED_CLIENT_FILES = new Map([
  ["protocol.generated.js", "由协议生成器（packages/protocol/bin/gen.mjs）生成，勿手改"],
]);

function checkGeneratedWebText(webDir, names) {
  const fails = [];
  for (const [name, marker] of GENERATED_CLIENT_FILES) {
    if (!names.includes(name)) continue; // 缺文件由 `gen-protocol --check` 判漂移，这里不重复报
    const text = fs.readFileSync(path.join(webDir, name), "utf8");
    if (!text.includes(marker)) fails.push(`web/${name} 缺「${marker}」头（生成物被手改？重新跑 gen-protocol --write）`);
    if (/\bcase\s+"[a-z][a-z0-9_]*"\s*:|\btype\s*===?\s*"[a-z][a-z0-9_]*"/.test(text)) {
      fails.push(`web/${name} 里出现了手写的事件分支（生成物只放常量，逻辑属于消费方模块）`);
    }
  }
  return fails;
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

/**
 * 端点 id 形态调用（C-W1/C-A1）：web `endpointPath("id", ...)`、android `ProtocolPaths.path("id", ...)`。
 * 不计函数定义（`function endpointPath(id, ...)` / `fun path(id: String, ...)` 的 `(` 后没有引号）。
 * 与字面量抽取并存：调用点未改 / 白名单处仍按 `/v1/...` 字面量计入。
 */
export function extractEndpointIds(text) {
  const out = new Set();
  for (const m of text.matchAll(/\bendpointPath\(\s*["'`]([A-Za-z0-9][A-Za-z0-9_-]*)["'`]/g)) out.add(m[1]);
  for (const m of text.matchAll(/\bProtocolPaths\.path\(\s*"([A-Za-z0-9][A-Za-z0-9_-]*)"/g)) out.add(m[1]);
  return [...out];
}

/**
 * 端点 id → 契约路径（与字面量抽取同一归一化）。未知 id 单拿出来（不丢掉）：调用方判 FAIL。
 * @returns {{paths:string[], unknown:string[]}}
 */
export function endpointIdPaths(ids, contract) {
  const byId = new Map(contract.map((e) => [e.id, norm(e.path)]));
  const paths = [];
  const unknown = [];
  for (const id of ids) {
    if (byId.has(id)) paths.push(byId.get(id));
    else unknown.push(id);
  }
  return { paths, unknown };
}

const segs = (p) => p.split("/").filter(Boolean);
/** 同段数、段对段相等（参数段为 `*`）——用于 clients 标注核对。 */
const sameShape = (a, b) => {
  const A = segs(a);
  const B = segs(b);
  return A.length === B.length && A.every((x, i) => x === "*" || B[i] === "*" || x === B[i]);
};
/** clients 标注实测：契约静态段不能被客户端参数占位 `*` 误命中（如 `/v1/sessions/${id}` 不应算消费 `/v1/sessions/search`）。 */
const sameMeasuredShape = (declared, consumed) => {
  const A = segs(declared);
  const B = segs(consumed);
  return A.length === B.length && A.every((x, i) => x === "*" || x === B[i]);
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

/**
 * 命不命中「已规划、服务端未接线」表（同一形状，参数段 `*` 对 `*`）。
 * 只对**未声明**的路径调用：声明了的就按契约走，计划表不参与。
 * @param {string} p 客户端消费的归一化路径
 * @returns {{path:string, reason:string, owner:string}|null}
 */
function plannedClientPath(p) {
  const shape = norm(p);
  for (const [key, meta] of PLANNED_CLIENT_PATHS) {
    if (sameShape(norm(key), shape)) return { path: norm(key), ...meta };
  }
  return null;
}

// ---------- 2b) SSE 事件与错误码抽取（protocol-r2） ----------
/**
 * `type: "x"` / `case "x"` 里**不是 SSE 事件**的值。只允许下面这几条，且每条必须写理由；
 * 条目数由 `--selftest` 钉住（>6 红），防止白名单变成「所有对不上的都跳过」的逃生门。
 */
const NON_EVENT_LITERALS = new Map([
  ["spki", "pairing.mjs：TLS 公钥指纹字段（`/v1/pair/status` 响应），不是 SSE 帧"],
  ["extension_ui_response", "rpc-once.mjs + pi-session.mjs：给 pi 的 RPC 应答对象，走 stdout 不走 SSE"],
  ["text", "sessions-index.mjs / web：历史条目块类型（`history.entries[].type`）"],
  ["thinking", "sessions-index.mjs / web：历史条目块类型"],
  ["message", "sessions-index.mjs / web / android：会话树 entry.type（user/assistant/toolResult 承载条），不是 SSE 帧（rewind-any-point-r1 回退点解析）"],
  ["custom_message", "sessions-index.mjs / web / android：会话树 entry.type（注入/自定义消息条），不是 SSE 帧（rewind-any-point-r1 回退点解析）"],
  ["image", "attachments.mjs / web attachments.js：user 消息附件 `attachments[].type` 枚举值（不是 SSE 事件；attachment-cross-client-visibility-r1 方案 A）"],
  ["scroll", "packages/web/anchored-popup.js：DOM 滚动事件 `event.type`（不是 SSE 帧）"],
]);
const SHAPE = /^[a-z][a-z0-9_]*$/;
/** 这些单字在构造器参数里是同名对象/枚举/编码，不是错误码。 */
const NOT_CODE_WORDS = new Set([
  "code", "type", "text", "thinking", "error", "message", "status", "id", "name", "json", "html", "utf", "utf8",
  "phase", "string", "number", "object", "none", "true", "false", "get", "post", "put", "patch", "delete", "head",
  "options", "local", "primary", "device", "content", "buffer", "chunk", "ascii", "base64", "hex", "sha256",
]);
/**
 * 单字错误码：`code` 经典上带下划线，所以「无下划线」默认当普通字面量丢掉；这几条是例外，
 * 写死在这里并有自测钉住（否则 `"restart"`/`"update"` 这类消息里的字会混进来）。
 */
const SINGLE_WORD_CODES = new Set(["busy", "replay", "csrf", "unauthorized"]);
const codeShaped = (v) => v.length >= 3 && !NOT_CODE_WORDS.has(v) && (v.includes("_") || SINGLE_WORD_CODES.has(v));
/**
 * `code: "x"` 里**不是线上 HTTP 错误码**的本地告警/诊断值。只允许下面这几条，每条写理由；
 * 条目数由 `--selftest` 钉住（>6 红），防止白名单变成逃生门。
 * B4：boot 调度迁走后原唯一白名单项已无来源，当前为空（保留机制给以后的本地诊断码）。
 */
const NON_WIRE_CODES = new Map([]);

const ktFiles = (dir) =>
  fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".kt")).map((f) => path.join(dir, f)) : [];

/**
 * Kotlin 词法级去注释（行/块（含嵌套）/raw string/字符字面量都认；字符串内容与行号保留）。
 * 只给「android 消费面」用：注释里写 `/v1/session-prompt` 不算调用，真正的请求/文案字面量才算。
 */
function stripKotlinComments(src) {
  let out = "";
  let i = 0;
  let block = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (block > 0) {
      if (c === "/" && n === "*") {
        block++;
        i += 2;
        continue;
      }
      if (c === "*" && n === "/") {
        block--;
        i += 2;
        continue;
      }
      if (c === "\n") out += "\n";
      i++;
      continue;
    }
    if (c === '"' && n === '"' && src[i + 2] === '"') {
      out += '"""';
      i += 3;
      while (i < src.length) {
        if (src[i] === '"' && src[i + 1] === '"' && src[i + 2] === '"') {
          out += '"""';
          i += 3;
          break;
        }
        out += src[i];
        i++;
      }
      continue;
    }
    if (c === '"') {
      out += c;
      i++;
      while (i < src.length) {
        const ch = src[i];
        out += ch;
        if (ch === "\\") {
          out += src[i + 1] ?? "";
          i += 2;
          continue;
        }
        i++;
        if (ch === '"') break;
      }
      continue;
    }
    if (c === "'") {
      out += c;
      i++;
      while (i < src.length) {
        const ch = src[i];
        out += ch;
        if (ch === "\\") {
          out += src[i + 1] ?? "";
          i += 2;
          continue;
        }
        i++;
        if (ch === "'") break;
      }
      continue;
    }
    if (c === "/" && n === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && n === "*") {
      block++;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/**
 * android 消费面文本（C-A1 口径）：只认 `Api.kt` 里的真实请求/路径引用（含其文档注释里对端点路径的引用，
 * 如 `POST /v1/subagents/:runId/steer` 在客户端是由 `subagentSteerPath()` 拼出来的）。
 * i18n 文案 `Strings*.kt` 里提到路径只是给人看的提示，不是调用——曾把 `GET /v1/pair/status`
 * 误算成 android 消费（client-audit 04 D5：android 真入口是 `POST /v1/pair/claim`）。
 * 生成物 `ProtocolGenerated.kt` 是契约镜像，不算消费。
 */
function androidConsumerText() {
  if (!fs.existsSync(ANDROID_DIR)) return null;
  if (!fs.existsSync(ANDROID_API)) return null;
  return fs.readFileSync(ANDROID_API, "utf8");
}

/** 服务端事件字面量：`type: "x"`（含 `type:"x"`），去掉非事件白名单。 */
export function extractSourceEventTypes(text) {
  const out = new Set();
  for (const m of text.matchAll(/\btype:\s*"([a-z][a-z0-9_]*)"/g)) {
    if (!NON_EVENT_LITERALS.has(m[1])) out.add(m[1]);
  }
  // 全局广播 helper 的 type 是第一个参数（payload 对象不必再写一遍 type 字面量）。
  for (const m of text.matchAll(/\bbroadcastGlobalEvent\(\s*"([a-z][a-z0-9_]*)"/g)) out.add(m[1]);
  return out;
}

/**
 * 取 `function <name>(...) { ... }` 的块体（按花括号配平；字符串/注释里的括号不参与配平）。
 * 事件作用域机检（client-audit 04 E2）靠它区分 `sse()`（会话流）与 `sseGlobal()`（全局流）各自直接写出的边界帧。
 */
export function extractFunctionBody(text, name) {
  const m = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(text);
  if (!m) return "";
  let i = text.indexOf("{", m.index + m[0].length);
  if (i < 0) return "";
  let depth = 0;
  let out = "";
  let quote = null;
  let lineComment = false;
  let blockComment = false;
  for (; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (lineComment) {
      if (c === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      if (c === "*" && n === "/") {
        blockComment = false;
        i++;
      }
      continue;
    }
    if (quote) {
      if (c === "\\") {
        out += c + (n ?? "");
        i++;
        continue;
      }
      out += c;
      if (c === quote) quote = null;
      continue;
    }
    if (c === "/" && n === "/") {
      lineComment = true;
      i++;
      continue;
    }
    if (c === "/" && n === "*") {
      blockComment = true;
      i++;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}" && --depth === 0) break;
    out += c;
  }
  return out;
}

/** 某个流处理函数体里直接 `res.write(...{ type: "x" ...})` 写出的帧类型。 */
export function extractStreamFrameTypes(body) {
  const out = new Set();
  for (const m of body.matchAll(/\btype:\s*"([a-z][a-z0-9_]*)"/g)) {
    if (!NON_EVENT_LITERALS.has(m[1])) out.add(m[1]);
  }
  return out;
}

/** 全局广播口 `broadcastGlobalEvent("x", ...)` 投递的事件类型（client-audit 04 E2 的广播落点）。 */
export function extractGlobalBroadcastTypes(text) {
  const out = new Set();
  for (const m of text.matchAll(/\bbroadcastGlobalEvent\(\s*"([a-z][a-z0-9_]*)"/g)) out.add(m[1]);
  return out;
}

/** 会话自身 `emit({type:"x"})` 调用点的事件类型（server 的 `session.emit({type:"forked"})` 等）。 */
export function extractEmitCallTypes(texts) {
  const out = new Set();
  for (const text of texts) {
    for (const m of text.matchAll(/\.emit\(\s*\{[^}]*?\btype:\s*"([a-z][a-z0-9_]*)"/g)) {
      if (!NON_EVENT_LITERALS.has(m[1])) out.add(m[1]);
    }
  }
  return out;
}

/**
 * 事件作用域（`events[].scope`）机检（client-audit 04 E2）：
 *   - 投递路径全部来自服务端源码：`broadcastGlobalEvent`（经 `broadcastGlobalFrame` 写
 *     `newSessionClients` + `globalEventClients`）、`sse()` / `sseGlobal()` 直接写出的边界帧、
 *     会话模块自身 emit；
 *   - 两边都到 ⇒ `both`；只到全局 ⇒ `global`；只到会话 ⇒ `session`；
 *   - 契约声明与推导不一致（含缺 scope / 非法值）即 FAIL。
 */
export function checkEventScopes({ events, srcFiles }) {
  const fails = [];
  const SCOPE_VALUES = new Set(["session", "global", "both"]);
  const serverText = srcFiles.find((x) => x.file === "server.mjs")?.text ?? "";
  const sessionModuleTexts = srcFiles
    .filter((x) => ["pi-session.mjs", "attached-session.mjs", "queue-shadow.mjs"].includes(x.file))
    .map((x) => x.text);
  const broadcastTypes = extractGlobalBroadcastTypes(serverText);
  const sseTypes = extractStreamFrameTypes(extractFunctionBody(serverText, "sse"));
  const sseGlobalTypes = extractStreamFrameTypes(extractFunctionBody(serverText, "sseGlobal"));
  const globalDelivery = new Set([...broadcastTypes, ...sseGlobalTypes]);
  const sessionDelivery = new Set([
    ...extractSourceEventTypes(sessionModuleTexts.join("\n")),
    ...extractEmitCallTypes([...sessionModuleTexts, serverText]),
    ...sseTypes,
    ...broadcastTypes,
  ]);
  for (const ev of events) {
    if (!SCOPE_VALUES.has(ev.scope)) {
      fails.push(`事件 ${ev.type} 的 scope 缺失或非法：${JSON.stringify(ev.scope)}（允许 session/global/both）`);
      continue;
    }
    const want = globalDelivery.has(ev.type)
      ? sessionDelivery.has(ev.type)
        ? "both"
        : "global"
      : sessionDelivery.has(ev.type)
        ? "session"
        : null;
    if (!want) {
      if (ev.status === "legacy") continue; // 契约 legacy 事件源码已无：由 analyzeWire 记 WARN
      fails.push(`事件 ${ev.type} 在服务端源码里找不到 emit/broadcast 落点（scope=${ev.scope} 无从核对）`);
    } else if (ev.scope !== want) {
      fails.push(`事件 ${ev.type} 的 scope 契约与投递路径不一致（契约 ${ev.scope}，源码 ${want}）`);
    }
  }
  return fails;
}

/** web 消费：`case "x":` 事件分发 + `X.type === "x"` / `X.type == "x"`（`typeof X.type === "string"` 是类型守卫，不是事件消费）。 */
export function extractWebEvents(text) {
  const out = new Set();
  for (const m of text.matchAll(/\bcase\s+"([a-z][a-z0-9_]*)"\s*:/g)) out.add(m[1]);
  for (const m of text.matchAll(/\.type\s*===?\s*"([a-z][a-z0-9_]*)"/g)) {
    const prefix = text.slice(Math.max(0, m.index - 40), m.index);
    if (/\btypeof\s+[\w$?.\[\]]+\s*$/.test(prefix)) continue;
    out.add(m[1]);
  }
  for (const v of NON_EVENT_LITERALS.keys()) out.delete(v);
  return out;
}

/**
 * android 消费：SSE 帧类型是 `when (type)` / `when (e.type)` / `when (ev.type)` 的主体（只认这三个接收者：
 * 历史上的 `when (b.type)` / `when (f.type)` 是历史条目块/本地包装类型，不是 SSE 帧类型，不能被当事件词表），
 * 或 SSE 帧类型判别函数 `when (sseFrameType(raw))`（decouple-r2：gap/live 在解析器里先于业务事件分帧）。
 * 只取**该 when 块第一层**的 `"x" ->`（嵌套 when 是状态机/枚举，不是帧类型）。
 * 另收 `type == "x"`（`session_added` 在 when 之前单独判）。
 * 刻意不认 `when (b.optString("type"))`：那是历史条目块类型，不是 SSE 帧。
 */
/**
 * 生成常量 → 帧类型（decouple-r3 A2）：安卓的边界帧/缺口帧判别改用 `ProtocolGenerated.BOUNDARY_FRAME` /
 * `GAP_FRAME`（值来自契约），此时 `"gap" ->` 字面量不再出现在 Api.kt 里。映射表必须由**契约**喂进来
 * （调用点从 `connection.stream.resume.boundaryFrame` / `replay.gapFrame` 取），不是这里手写死值 ——
 * 契约改名仍会通过映射变化体现，客户端与契约不会静默失配。
 */
export function extractAndroidEvents(text, frames = {}, constants = {}) {
  const generated = new Map(Object.entries(constants ?? {}));
  if (frames.boundary) generated.set("BOUNDARY_FRAME", frames.boundary);
  if (frames.gap) generated.set("GAP_FRAME", frames.gap);
  const out = new Set();
  const lines = text.split("\n");
  const CONST_REF = /(?:ProtocolGenerated|ProtocolConst)\.([A-Z_][A-Z0-9_]*)/g;
  let depth = -1;
  for (const line of lines) {
    const opened = depth < 0 &&
      (/when\s*\(\s*(?:(?:e|ev)\.)?type\s*\)\s*\{/.test(line) ||
        /when\s*\(\s*sseFrameType\s*\([^)]*\)\s*\)\s*\{/.test(line));
    if (opened) {
      depth = 0;
      depth += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
    } else if (depth < 0) {
      for (const m of line.matchAll(/\btype\s*==\s*"([a-z][a-z0-9_]*)"/g)) {
        if (!NON_EVENT_LITERALS.has(m[1])) out.add(m[1]);
      }
      for (const m of line.matchAll(/\btype\s*==\s*(?:ProtocolGenerated|ProtocolConst)\.([A-Z_][A-Z0-9_]*)/g)) {
        if (generated.has(m[1])) out.add(generated.get(m[1]));
      }
      continue;
    } else {
      const before = depth;
      depth += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
      if (before === 1) {
        const head = line.slice(0, line.indexOf("->") >= 0 ? line.indexOf("->") : -1);
        const m = line.match(/^\s*((?:"[a-z][a-z0-9_]*"\s*,\s*)*"[a-z][a-z0-9_]*")\s*->/);
        if (m) for (const q of m[1].matchAll(/"([a-z][a-z0-9_]*)"/g)) out.add(q[1]);
        // 常量分支：`ProtocolGenerated.GAP_FRAME -> …` / `ProtocolConst.EVENT_X, ProtocolConst.EVENT_Y -> …`
        if (head && line.includes("->")) {
          for (const g of head.matchAll(CONST_REF)) {
            if (generated.has(g[1])) out.add(generated.get(g[1]));
          }
        }
      }
    }
    if (depth === 0) depth = -1;
  }
  return out;
}

/** 从 `(` 起做括号配平，返回真正属于这次调用的参数区间文本。 */
function argsAfter(text, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return text.slice(openIdx + 1, i);
  }
  return "";
}

const CODE_CALLS = /\b(?:new\s+(?:HttpError|PairingError|NativeCommandError|HubError|BootError|WebAuthError)|fail|reject|errorBody|httpErrorWithHint)\s*\(/g;

/**
 * 服务端错误码字面量。口径（都要求「code 形状」= 全小写+下划线、不含空格）：
 *   a) 错误构造器 / `fail()` / `reject()` / `errorBody()` 的参数里的字符串字面量；
 *   b) `err.code = "x"`；
 *   c) `code: "x"`；
 *   d) 错误映射三元组 `[<status>, "msg", "code"]`。
 * 消息文本带空格/大写，天然被形状过滤掉。
 */
export function extractSourceCodes(text) {
  const out = new Set();
  const take = (s) => {
    for (const m of s.matchAll(/"([a-z][a-z0-9_]*)"/g)) {
      if (codeShaped(m[1])) out.add(m[1]);
    }
  };
  for (const m of text.matchAll(CODE_CALLS)) take(argsAfter(text, m.index + m[0].length - 1));
  for (const m of text.matchAll(/\.code\s*=\s*"([a-z][a-z0-9_]*)"/g)) if (codeShaped(m[1])) out.add(m[1]);
  for (const m of text.matchAll(/\bcode:\s*"([a-z][a-z0-9_]*)"/g)) if (codeShaped(m[1])) out.add(m[1]);
  for (const m of text.matchAll(/\[\s*\d{3}\s*,\s*"[^"]*"\s*,\s*"([a-z][a-z0-9_]*)"\s*\]/g)) out.add(m[1]);
  for (const v of NON_WIRE_CODES.keys()) out.delete(v);
  return out;
}

/** web 消费的错误码：`code === "x"` / `errorCode === "x"` / `X.code == "x"`。 */
export function extractWebCodes(text) {
  const out = new Set();
  for (const m of text.matchAll(/(?:errorCode|\bcode)\s*===?\s*"([a-z][a-z0-9_]*)"/g)) out.add(m[1]);
  return out;
}

/** android 消费的错误码：`err.errorCode == "x"` + `when (…errorCode) { "x" -> }`。 */
export function extractAndroidCodes(text, constants = {}) {
  const out = new Set();
  for (const m of text.matchAll(/(?:errorCode|\.code)\s*==\s*"([a-z][a-z0-9_]*)"/g)) out.add(m[1]);
  for (const m of text.matchAll(/(?:errorCode|\.code)\s*==\s*(?:ProtocolGenerated|ProtocolConst)\.([A-Z_][A-Z0-9_]*)/g)) {
    if (constants[m[1]]) out.add(constants[m[1]]);
  }
  const lines = text.split("\n");
  let depth = -1;
  for (const line of lines) {
    const opened = depth < 0 && /when\s*\([^)]*errorCode\s*\)\s*\{/.test(line);
    if (opened) {
      depth = 0;
      depth += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
    } else if (depth < 0) continue;
    else {
      const before = depth;
      depth += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
      if (before === 1) {
        const m = line.match(/^\s*((?:"[a-z][a-z0-9_]*"\s*,\s*)*"[a-z][a-z0-9_]*")\s*->/);
        if (m) for (const q of m[1].matchAll(/"([a-z][a-z0-9_]*)"/g)) out.add(q[1]);
        if (line.includes("->")) {
          const head = line.slice(0, line.indexOf("->"));
          for (const g of head.matchAll(/(?:ProtocolGenerated|ProtocolConst)\.([A-Z_][A-Z0-9_]*)/g)) {
            if (constants[g[1]]) out.add(constants[g[1]]);
          }
        }
      }
    }
    if (depth === 0) depth = -1;
  }
  return out;
}

/** 文档章节（到下一个同级/更高级标题为止）。 */
function docSection(md, heading) {
  const i = md.indexOf(heading);
  if (i < 0) return "";
  const rest = md.slice(i + heading.length);
  const end = rest.search(/\n##\s/);
  return end < 0 ? rest : rest.slice(0, end);
}

/** `docs/PROTOCOL.md` 事件表里的 `type`（首列里可能用 `/` 并列多条）。 */
export function extractDocEvents(md) {
  const out = new Set();
  for (const line of docSection(md, "### SSE 事件").split("\n")) {
    if (!line.startsWith("|")) continue;
    const cell = line.split("|")[1] ?? "";
    if (!cell.includes("`") || /^`(?:type|code)`$/.test(cell.trim())) continue; // 表头/分隔行
    for (const m of cell.matchAll(/`([a-z][a-z0-9_]*)`/g)) out.add(m[1]);
  }
  return out;
}

/** `docs/PROTOCOL.md` 错误码表的 code（首列里可能用 `/` 并列多条）。 */
export function extractDocCodes(md) {
  const out = new Set();
  for (const line of docSection(md, "### 错误码清单").split("\n")) {
    if (!line.startsWith("|")) continue;
    const cell = line.split("|")[1] ?? "";
    if (!cell.includes("`") || /^`(?:type|code)`$/.test(cell.trim())) continue; // 表头/分隔行
    for (const m of cell.matchAll(/`([a-z][a-z0-9_]*)`/g)) out.add(m[1]);
  }
  return out;
}

// ---------- 2c) 事件/错误码四向对照 ----------
const setMinus = (a, b) => [...a].filter((x) => !b.has(x)).sort();

/**
 * 「契约声称消费、客户端还没落地」的**带过期时间的**例外（只给跨 lane 合并窗口用）。
 *
 * 为什么需要：`gap` 帧的客户端实现分属另外两条 lane（K = `web/app.js`、A = `Api.kt`），而本仓
 * 合并顺序是 C→K→A。C 单独落地时客户端必然还没 `gap` 分支，若按四向对照硬 FAIL，C 永远
 * 无法单独绿（它的 gate 就是本脚本 rc=0）。
 *
 * 棘轮：条目只能活到「客户端真的可测到消费」那一刻 —— 那时本条 FAIL（`PENDING_CLIENT_EVENTS 过期`），
 * 逼人删行，不会变成永久后门。所以一条 `gap` 条目在 K/A 合入后必须由 L0 删除；跨端牙齿仍在
 * suite 级 `docs/archive/decouple-r2/check-conn.mjs` K5/K6（web/android 必须有 `gap` 分支）。
 */
// 2026-12-24 sudo-bridge-r1 Lane3：`bridge_request` / `bridge_resolved` 已两端消费（web `app.js` +
// android `ViewModel.kt`），两条例外删除，表回到空（机制保留给下一次跨 lane 合并窗口）。
const PENDING_CLIENT_EVENTS = new Map([
]);

/**
 * 「契约声称 web/android 消费、客户端尚未落地」的**带过期时间的**端点例外（跨 lane 合并窗口用）。
 * 为什么需要：dispatch-r13 U4 的全局 SSE 端点 `GET /v1/events` 由 S-LIVE 先落契约 + 服务端，
 * web / android 的接入分属后续 lane（W-LIVE / A-LIVE）。若按「clients 标注 ↔ 实测」硬 FAIL，
 * S-LIVE 单独落地时协议门必红；但契约标注本身是对的（正是两端要消费）。
 * 棘轮与 `PENDING_CLIENT_EVENTS` 同口径：列出的端各端都能测到消费时本例外**过期** → FAIL，
 * 逼人删行，不会变成永久后门；`--selftest` 用合成条目钉「未消费只 WARN」「两端消费后过期 FAIL」。
 */
// 2026-12-17 dispatch-r13：`GET /v1/events` 的合并窗口例外已删（W-LIVE/A-LIVE 两端均已实测消费）。
// 机制保留给下一次跨 lane 合并窗口用；条目必须带 `pending:[client]`，且该维全部可测到消费即「过期」FAIL。
// 2026-12-19 queue-reorder-r1：Stage 0 只给 `queue` 事件扩字段（无新端点）；Stage 1 落契约 + 服务端，
// web/android 消费分属 Stage 2/3。Stage 2 已消费 web（queue/move + 409 无 data 回退 GET queue）；
// Stage 3 已消费 android（Api.queueMove / Api.queueGet）⇒ 两条例外整条删除（表回到空）。
// 2026-12-24 sudo-bridge-r1 Lane3：`session-bridge-answer` 已两端消费（web `bridge-request.js` +
// android `Api.kt#answerBridge`），bridge 例外删除，表回到空。
// 2026-12-27 body-search web 接线：`GET /v1/sessions/search` 已由 web 高级搜索面板（search-advanced.js）
// 消费，合并窗口例外过期删除，表回到空。
const PENDING_CLIENT_ENDPOINTS = new Map([
]);
/**
 * 服务端去插件化（unbind-plugin-server）退场的端点：契约条目按 T9 C-1/D19 冻结保留
 * （`endpoints.json` 字节与 `protocolVersion=1` 不变，web/android 旧客户端仍可解析），
 * 但服务端路由已物理删除。与 `legacy` 同口径：契约在、源码无 ⇒ WARN（不是 FAIL）。
 * 仅按完整 key（`METHOD /path`）精确登记；新退场端点须在此写清理由。
 */
const SERVER_UNBOUND_ENDPOINTS = new Map([
  ["GET /v1/plugins/search", "去插件化：per-plugin 管理端点退场（契约冻结保留）"],
  ["POST /v1/plugins/install", "去插件化：per-plugin 管理端点退场（契约冻结保留）"],
  ["POST /v1/plugins/remove", "去插件化：per-plugin 管理端点退场（契约冻结保留）"],
]);
/** 服务端去插件化退场端点附属的错误码（契约冻结保留；源码已无 ⇒ WARN 而非 FAIL，与 legacy 同口径）。 */
/** web 薄壳去 per-plugin GUI 退场（契约冻结保留，android 旧原生仍标注消费；web 不再消费 ⇒ WARN 非 FAIL）。 */
const WEB_UNBOUND_EVENTS = new Set(["bridge_request", "bridge_resolved"]);
/** web 薄壳去 per-plugin GUI 退场的端点（契约 legacy/冻结保留；web 不再消费 ⇒ WARN 非 FAIL）。 */
const WEB_UNBOUND_ENDPOINTS = new Map([
  ["GET /v1/ops/boot-list", "web 移除 boot 专属面板（去插件 GUI）"],
  ["PUT /v1/ops/boot-list", "web 移除 boot 专属面板（去插件 GUI）"],
  ["GET /v1/workspaces/boot-inbox", "web 移除 boot 专属面板（去插件 GUI）"],
  ["PUT /v1/workspaces/boot-inbox", "web 移除 boot 专属面板（去插件 GUI）"],
  ["POST /v1/sessions/*/bridge/*", "web 移除 sudo bridge 专属弹窗（改走通用 ui_request masked）"],
  ["GET /v1/plugins/search", "web 移除 per-plugin 管理 GUI（去插件化）"],
  ["POST /v1/plugins/install", "web 移除 per-plugin 管理 GUI（去插件化）"],
  ["POST /v1/plugins/remove", "web 移除 per-plugin 管理 GUI（去插件化）"],
]);
const SERVER_UNBOUND_ERROR_CODES = new Set([
  "brief_too_large",
  "brief_too_short",
  "from_not_found",
  "old_busy",
  "same_session",
  "invalid_boot_content",
  "workspace_not_found",
  "boot_read_failed",
  "boot_write_failed",
  "boot_validator_unavailable",
  "invalid_plugin_query",
  "invalid_plugin_source",
  "plugin_not_installed",
  "plugin_operation_busy",
  "plugin_search_failed",
  "plugin_install_failed",
  "plugin_remove_failed",
]);
// 2026-12-12 decouple-r2：`gap` 的例外已删除（K/A 均合入，两端实测可消费）。机制保留给下一次
// 跨 lane 合并窗口用；条目必须带 `pending:[client]`，且该维全部可测到消费即「过期」FAIL。

/**
 * 四向：服务端字面 ↔ 契约 ↔ 文档表 ↔ 两端消费。
 * FAIL 口径与端点门一致：源码有、契约没有 = FAIL；契约 stable 有、源码没有 = FAIL（legacy = WARN）；
 * 客户端用了契约未声明的 = FAIL；契约 `clients` 标注与实测不一致 = FAIL（`PENDING_CLIENT_EVENTS`
 * 命中时降为 WARN，但一旦已可测到消费就 FAIL = 过期）；文档表与契约不一致 = FAIL。
 */
export function analyzeWire({ events, errors, srcEvents, srcCodes, webEvents, androidEvents, webCodes, androidCodes, docEvents, docCodes }) {
  const fails = [];
  const warns = [];
  const declaredEvents = new Set(events.map((e) => e.type));
  const declaredCodes = new Set(errors.map((e) => e.code));

  // 事件：服务端
  for (const t of setMinus(srcEvents, declaredEvents)) fails.push(`源码发事件、契约没有：${t}`);
  for (const e of events) {
    if (srcEvents.has(e.type)) continue;
    if (e.status === "legacy") warns.push(`契约声明 legacy 事件、源码已无：${e.type}`);
    else fails.push(`契约有事件、源码没有：${e.type}（${e.id}）`);
  }
  // 事件：客户端
  // 棘轮：PENDING 条目按**客户端维**登记；每个列出的维都能测到消费时，例外整体过期，必须删行。
  for (const [type, entry] of PENDING_CLIENT_EVENTS) {
    const e = events.find((x) => x.type === type);
    if (!e) {
      fails.push(`PENDING_CLIENT_EVENTS 过期：契约已无 ${type} 事件，删掉例外（${entry.why}）`);
      continue;
    }
    const landed = entry.pending.filter((label) => {
      const consumed = label === "web" ? webEvents : label === "android" ? androidEvents : null;
      return consumed && consumed.has(type) && (e.clients ?? []).includes(label);
    });
    if (landed.length === entry.pending.length) {
      fails.push(`PENDING_CLIENT_EVENTS 过期：${type} 已可测到 ${landed.join("/")} 消费，删掉例外（${entry.why}）`);
    }
  }
  for (const [label, consumed] of [
    ["web", webEvents],
    ["android", androidEvents],
  ]) {
    if (!consumed) continue;
    for (const t of setMinus(consumed, declaredEvents)) fails.push(`${label} 消费了契约未声明的事件：${t}`);
    for (const e of events) {
      const declared = (e.clients ?? []).includes(label);
      const measured = consumed.has(e.type);
      if (declared && !measured) {
        const pending = PENDING_CLIENT_EVENTS.get(e.type);
        if (label === "web" && WEB_UNBOUND_EVENTS.has(e.type)) warns.push(`契约事件 ${e.type} 的 web 薄壳已退场（契约冻结保留）`);
        else if (pending?.pending.includes(label)) warns.push(`${label} 尚未消费 ${e.type}（PENDING_CLIENT_EVENTS：${pending.why}）`);
        else fails.push(`clients 标注 ${label} 但实测未消费：${e.type}`);
      }
      if (!declared && measured) fails.push(`实测 ${label} 消费但 clients 未标：${e.type}`);
    }
  }
  // 事件：文档
  if (docEvents) {
    for (const t of setMinus(declaredEvents, docEvents)) fails.push(`契约有事件、PROTOCOL.md 事件表没有：${t}`);
    for (const t of setMinus(docEvents, declaredEvents)) fails.push(`PROTOCOL.md 事件表有、契约没有：${t}`);
  }

  // 错误码：服务端
  for (const c of setMinus(srcCodes, declaredCodes)) fails.push(`源码出错误码、契约没有：${c}`);
  for (const e of errors) {
    if (srcCodes.has(e.code)) continue;
    if (e.status === "legacy") warns.push(`契约声明 legacy 错误码、源码已无：${e.code}`);
    else if (SERVER_UNBOUND_ERROR_CODES.has(e.code)) warns.push(`契约错误码服务端已退场：${e.code}（去插件化，契约冻结保留）`);
    else fails.push(`契约有错误码、源码没有：${e.code}`);
  }
  // 错误码：客户端
  for (const [label, consumed] of [
    ["web", webCodes],
    ["android", androidCodes],
  ]) {
    if (!consumed) continue;
    for (const c of setMinus(consumed, declaredCodes)) fails.push(`${label} 按契约未声明的错误码分支：${c}`);
    for (const e of errors) {
      if (!e.clients) continue;
      const declared = e.clients.includes(label);
      const measured = consumed.has(e.code);
      if (declared && !measured) fails.push(`clients 标注 ${label} 但实测未按该 code 分支：${e.code}`);
      if (!declared && measured) fails.push(`实测 ${label} 按该 code 分支但 clients 未标：${e.code}`);
    }
  }
  // 错误码：文档
  if (docCodes) {
    for (const c of setMinus(declaredCodes, docCodes)) fails.push(`契约有错误码、PROTOCOL.md 错误码表没有：${c}`);
    for (const c of setMinus(docCodes, declaredCodes)) fails.push(`PROTOCOL.md 错误码表有、契约没有：${c}`);
  }
  return { fails, warns };
}

// ---------- 3) 分析 ----------
export function analyze({ contract, source, webPaths, androidPaths }) {
  const fails = [];
  const warns = [];
  const key = (e) => `${e.method} ${norm(e.path)}`;
  const contractKeys = new Map(contract.map((e) => [key(e), e]));
  const sourceKeys = new Map(source.map((e) => [key(e), e]));

  for (const e of contract) {
    if (typeof e.operator !== "boolean") fails.push(`端点 ${e.id} 缺 operator 布尔（requireOperator 守卫对照的依据）`);
    if (typeof e.sessionToken !== "boolean") fails.push(`端点 ${e.id} 缺 sessionToken 布尔（会话窄令牌白名单对照的依据）`);
  }
  for (const [k, s] of sourceKeys) {
    if (!contractKeys.has(k)) fails.push(`源码有路由、契约没有：${k}（${s.file}）`);
    else {
      const ep = contractKeys.get(k);
      if (typeof ep.operator === "boolean" && ep.operator !== s.operator) {
        fails.push(`operator 契约与源码不一致：${k}（契约 ${ep.operator}，源码 requireOperator=${s.operator}）`);
      }
    }
  }
  for (const [k, e] of contractKeys) {
    if (sourceKeys.has(k)) continue;
    if (e.status === "legacy") warns.push(`契约声明 legacy 端点、源码已无：${k}`);
    else if (SERVER_UNBOUND_ENDPOINTS.has(k)) warns.push(`契约端点服务端已退场：${k}（${SERVER_UNBOUND_ENDPOINTS.get(k)}）`);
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
      if (contract.some((e) => matchesDeclared(norm(e.path), p))) continue;
      const planned = plannedClientPath(p);
      if (planned) {
        // 已规划、服务端未接线：只 WARN（plan 不发请求，端点落地后这条要从表里删）
        warns.push(
          `${label} 已规划、服务端未接线：${planned.path}（owner：${planned.owner}；${planned.reason}）`,
        );
        continue;
      }
      fails.push(`${label} 调用了契约未声明的路径：${p}`);
    }
  }

  // clients 标注 ↔ 实测（只核对 web/android 两维；cli/admin 是人工标注）
  const allContractKeys = new Set(contract.map(key));
  for (const [k, entry] of PENDING_CLIENT_ENDPOINTS) {
    if (!allContractKeys.has(k)) {
      fails.push(`PENDING_CLIENT_ENDPOINTS 过期：契约已无 ${k} 端点，删掉例外（${entry.why}）`);
    }
  }
  for (const e of contract) {
    const measured = [];
    if (webPaths?.some((p) => sameMeasuredShape(norm(e.path), p))) measured.push("web");
    if (androidPaths?.some((p) => sameMeasuredShape(norm(e.path), p))) measured.push("android");
    const checked = ["web", "android"].filter((c) => (c === "web" ? webPaths : androidPaths) !== null);
    const declared = checked.filter((c) => (e.clients ?? []).includes(c));
    const missing = measured.filter((c) => !declared.includes(c));
    const extra = declared.filter((c) => !measured.includes(c));
    const pending = PENDING_CLIENT_ENDPOINTS.get(key(e));
    const stillPending = extra.filter((c) => pending?.pending?.includes(c));
    const webUnbound = WEB_UNBOUND_ENDPOINTS.has(key(e)) ? extra.filter((c) => c === "web" && !stillPending.includes(c)) : [];
    for (const c of webUnbound) warns.push(`${c} 薄壳已退场 ${key(e)}（${WEB_UNBOUND_ENDPOINTS.get(key(e))}；契约冻结保留）`);
    const hardExtra = extra.filter((c) => !stillPending.includes(c) && !webUnbound.includes(c));
    if (missing.length || hardExtra.length) {
      fails.push(
        `clients 标注与实测不一致：${key(e)}（契约 [${(e.clients ?? []).join(",")}]，实测 [${measured.join(",")}]）`,
      );
    }
    if (stillPending.length) {
      for (const c of stillPending) warns.push(`${c} 尚未消费 ${key(e)}（PENDING_CLIENT_ENDPOINTS：${pending.why}）`);
    }
    if (pending && pending.pending.every((c) => measured.includes(c))) {
      fails.push(
        `PENDING_CLIENT_ENDPOINTS 过期：${key(e)} 已可测到 ${pending.pending.join("/")} 消费，删掉例外（${pending.why}）`,
      );
    }
  }

  if (PLANNED_CLIENT_PATHS.size > PLANNED_MAX) {
    fails.push(
      `PLANNED_CLIENT_PATHS 超上限（${PLANNED_CLIENT_PATHS.size} > ${PLANNED_MAX}）：计划表不是逃生门，加条目前先问协议 lane`,
    );
  }

  return { fails, warns, contract, source, webPaths, androidPaths };
}

// ---------- 4) 自测：坏样本必须红 ----------
function selftest() {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? "/tmp"), "check-protocol-"));
  const copy = (src, dst) => fs.cpSync(src, dst, { recursive: true });
  try {
    const hubTmp = path.join(tmp, "pi-hub");
    fs.mkdirSync(path.join(hubTmp, "packages", "web"), { recursive: true });
    fs.mkdirSync(path.join(hubTmp, "src"), { recursive: true });
    fs.mkdirSync(path.join(hubTmp, "packages", "protocol"), { recursive: true });
    fs.mkdirSync(path.join(hubTmp, "scripts"), { recursive: true });
    // 副本要跑**副本里的**脚本：HUB 由脚本位置推出，跑原脚本会读回原仓的契约（自测就假绿）。
    fs.copyFileSync(SELF, path.join(hubTmp, "scripts/check-protocol.mjs"));
    fs.copyFileSync(path.join(HUB, "scripts/repo-paths.mjs"), path.join(hubTmp, "scripts/repo-paths.mjs"));
    const scriptCopy = path.join(hubTmp, "scripts/check-protocol.mjs");
    copy(path.join(HUB, "src"), path.join(hubTmp, "src"));
    for (const f of fs.readdirSync(WEB_DIR)) {
      if (f.endsWith(".js")) fs.copyFileSync(path.join(WEB_DIR, f), path.join(hubTmp, "packages", "web", f));
    }
    copy(PROTOCOL_DIR, path.join(hubTmp, "packages", "protocol"));
    for (const f of ["package.json", "CHANGELOG.md"]) {
      const srcFile = path.join(HUB, f);
      if (fs.existsSync(srcFile)) fs.copyFileSync(srcFile, path.join(hubTmp, f));
    }
    // 运行时字段 witness 会 import src 模块（依赖 pi-mailbox / pi-session-integrity）；副本里给最小只读符号链接。
    fs.mkdirSync(path.join(hubTmp, "node_modules"), { recursive: true });
    for (const dep of ["pi-mailbox", "pi-session-integrity", "pi-auto-unattended", "pi-auto-boot"]) {
      const depSrc = path.join(HUB, "node_modules", dep);
      if (fs.existsSync(depSrc)) fs.symlinkSync(depSrc, path.join(hubTmp, "node_modules", dep), "dir");
    }
    const andDir = path.join(tmp, "pi-hub-android/app/src/main/java/dev/pi/hub");
    fs.mkdirSync(andDir, { recursive: true });
    for (const f of ktFiles(ANDROID_DIR)) fs.copyFileSync(f, path.join(andDir, path.basename(f)));
    // A4 批次4：合成的 C（legacy-compat）源码 + V 生成表，供 `--legacy-compat` 并行模式正/阴控。
    const compatRealDir = path.join(HUB, "..", "pi-hub-android/legacy-compat/src/main/java/dev/pi/hub");
    const compatDir = path.join(tmp, "pi-hub-android/legacy-compat/src/main/java/dev/pi/hub");
    fs.mkdirSync(compatDir, { recursive: true });
    for (const f of ktFiles(compatRealDir)) fs.copyFileSync(f, path.join(compatDir, path.basename(f)));
    const compatGenFile = path.join(
      tmp,
      "pi-hub-android/protocol-verifier/src/main/kotlin/dev/pi/hub/ProtocolGenerated.kt",
    );
    fs.mkdirSync(path.dirname(compatGenFile), { recursive: true });
    fs.copyFileSync(
      path.join(HUB, "..", "pi-hub-android/protocol-verifier/src/main/kotlin/dev/pi/hub/ProtocolGenerated.kt"),
      compatGenFile,
    );
    // 文档对照也要在副本里能跑：拷 PROTOCOL.md（副本里缺它会被当成 SKIP，假绿）。
    fs.mkdirSync(path.join(hubTmp, "docs"), { recursive: true });
    const docSrc = path.join(HUB, "docs/PROTOCOL.md");
    const docCopy = path.join(hubTmp, "docs/PROTOCOL.md");
    if (fs.existsSync(docSrc)) fs.copyFileSync(docSrc, docCopy);

    const run = (capture = false, extra = []) => {
      try {
        const out = execFileSync(process.execPath, [scriptCopy, "--root", tmp, ...extra], {
          stdio: "pipe",
          encoding: "utf8",
        });
        return capture ? { status: 0, out } : 0;
      } catch (err) {
        const out = `${err.stdout ?? ""}${err.stderr ?? ""}`;
        return capture ? { status: err.status ?? 1, out } : err.status ?? 1;
      }
    };
    const runCompat = (capture = false, extra = []) => run(capture, ["--legacy-compat", ...extra]);
    const contractFile = path.join(hubTmp, "packages", "protocol", "endpoints.json");
    const read = () => JSON.parse(fs.readFileSync(contractFile, "utf8"));
    const write = (d) => fs.writeFileSync(contractFile, JSON.stringify(d, null, 2) + "\n");

    let bad = 0;
    const ok = (name, cond) => {
      console.log(`${cond ? "SELFTEST OK" : "SELFTEST FAIL"} ${name}`);
      if (!cond) bad++;
    };

    const baselineRun = run(true);
    ok("基线副本 rc=0", baselineRun.status === 0);
    ok(`计划表条数上限 = ${PLANNED_MAX}（表里现 ${PLANNED_CLIENT_PATHS.size} 条）`, PLANNED_CLIENT_PATHS.size <= PLANNED_MAX);

    // --- A4 批次4 并行入口：`--legacy-compat` 扫 C；默认仍扫旧 app/；缺 C 源码 strict=77 ---
    {
      const compatBaseline = runCompat(true);
      ok("--legacy-compat 基线 rc=0", compatBaseline.status === 0);
      // 缺 C 源码目录 ⇒ strict 必须 77（不是 PASS）；缺旧 app 时 compat 仍绿、默认 strict 77。
      const compatApiPath = path.join(compatDir, "Api.kt");
      const compatApiOrig = fs.readFileSync(compatApiPath, "utf8");
      const compatHidden = path.join(tmp, "compat-hidden");
      fs.renameSync(compatDir, compatHidden);
      ok("--legacy-compat 缺 C 源码 + --strict ⇒ 77", runCompat(false, ["--strict"]) === 77);
      fs.renameSync(compatHidden, compatDir);
      // 默认模式不受 C 改动影响（并行双跑，旧读者仍在）
      fs.writeFileSync(compatApiPath, `${compatApiOrig}\nval zzCompatOnly = ProtocolPaths.path("no-such-endpoint")\n`);
      ok("C 引用未知 endpoint id 时默认（旧 app）仍 rc=0", run() === 0);
      ok("C 引用未知 endpoint id ⇒ --legacy-compat rc=1", runCompat() === 1);
      fs.writeFileSync(compatApiPath, compatApiOrig);
      ok("恢复 C Api.kt 后 --legacy-compat rc=0", runCompat() === 0);
      const compatConstPath = path.join(compatDir, "ProtocolConst.kt");
      const compatConstOrig = fs.readFileSync(compatConstPath, "utf8");
      fs.writeFileSync(compatConstPath, `${compatConstOrig}\nconst val EVENT_ZZ_BROKEN = "zz_not_in_contract"\n`);
      ok("--legacy-compat ProtocolConst 手写镜像漂移 ⇒ rc=1", runCompat() === 1);
      fs.writeFileSync(compatConstPath, compatConstOrig);
      const compatGenOrig = fs.readFileSync(compatGenFile, "utf8");
      const brokenCompatGen = compatGenOrig.replace('"health" to "/v1/health"', '"health" to "/v1/helth"');
      if (brokenCompatGen === compatGenOrig) {
        ok("--legacy-compat 生成物坏样本锚点命中（ENDPOINT_PATHS 形状变了）", false);
      } else {
        fs.writeFileSync(compatGenFile, brokenCompatGen);
        ok("--legacy-compat V 生成表路径漂出契约 ⇒ rc=1", runCompat() === 1);
        fs.writeFileSync(compatGenFile, compatGenOrig);
      }
      ok("恢复 V 生成表后 --legacy-compat rc=0", runCompat() === 0);
      // 无 app/ 源码：C 仍通过，旧默认 --strict 必须 77（C 不依赖旧 app 兜底）
      const appDirRoot = path.join(tmp, "pi-hub-android/app");
      fs.renameSync(appDirRoot, path.join(tmp, "pi-hub-android/app-hidden"));
      ok("缺旧 app/ 时 --legacy-compat 仍 rc=0（C 独立于 app/）", runCompat() === 0);
      ok("缺旧 app/ 时默认 --strict ⇒ 77（不由 C 兜底）", run(false, ["--strict"]) === 77);
      fs.renameSync(path.join(tmp, "pi-hub-android/app-hidden"), appDirRoot);
      ok("恢复旧 app/ 后默认 rc=0", run() === 0);
    }
    // dispatch-r6：端点落地 ⇒ 计划表必须清空（留下即技术债）。将来再加 planned 条目时同步改这里的数字。
    ok("计划表已清空（端点落地的条目必须删掉）", PLANNED_CLIENT_PATHS.size === 0);

    const base = read();
    write({ ...base, protocolVersion: (base.protocolVersion ?? 1) + 1 });
    ok("契约 protocolVersion 与 src/protocol.mjs 不一致 → exit 1", run() === 1);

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

    // --- protocol-r2：事件与错误码的坏样本必红 ---
    ok("非事件白名单 ≤8 条", NON_EVENT_LITERALS.size <= 8);
    ok("非线上错误码白名单 ≤6 条", NON_WIRE_CODES.size <= 6);

    write({ ...base, events: base.events.filter((e) => e.type !== "text_delta") });
    ok("删掉一个事件 → exit 1", run() === 1);

    write({
      ...base,
      events: base.events.map((e) =>
        e.type === "text_delta" ? { ...e, clients: (e.clients ?? []).filter((c) => c !== "web") } : e,
      ),
    });
    ok("事件 clients 抹掉 web → exit 1", run() === 1);

    write(base);
    const webFile = path.join(hubTmp, "packages/web/app.js");
    const webOrig = fs.readFileSync(webFile, "utf8");
    fs.writeFileSync(webFile, webOrig + '\nswitch (1) {\n  case "not_an_event":\n    break;\n}\n');
    ok("客户端用未声明事件 → exit 1", run() === 1);
    fs.writeFileSync(webFile, webOrig + '\nif (typeof x.type === "string") {}\n');
    ok("typeof x.type 类型守卫不算事件消费 → exit 0", run() === 0);
    fs.writeFileSync(webFile, webOrig);

    write({ ...base, errors: base.errors.filter((e) => e.code !== "csrf") });
    ok("删掉一个错误码 → exit 1", run() === 1);

    write(base);
    const docOrig = fs.readFileSync(docCopy, "utf8");
    fs.writeFileSync(
      docCopy,
      docOrig.replace(/^\|[^\n]*`csrf`[^\n]*$/m, ""),
    );
    ok("文档错误码表删一行 → exit 1", run() === 1);
    fs.writeFileSync(docCopy, docOrig);

    ok("恢复后 rc=0（二次）", run() === 0);

    // --- decouple-r3 P：生成物（protocol.generated.js）的坏样本必红 ---
    const genWeb = path.join(hubTmp, "packages/web/protocol.generated.js");
    if (!fs.existsSync(genWeb)) {
      ok("生成物坏样本（副本里没有 web/protocol.generated.js，门的生成物检查已无牙）", false);
    } else {
      const genWebOrig = fs.readFileSync(genWeb, "utf8");
      fs.writeFileSync(genWeb, genWebOrig.replace(/^\/\/ .*勿手改.*\n/m, ""));
      ok("生成物丢掉「勿手改」头（被手改）→ exit 1", run() === 1);
      fs.writeFileSync(genWeb, `${genWebOrig}\nswitch (x) {\n  case "text_delta":\n    break;\n}\n`);
      ok("往生成物里塞手写事件分支 → exit 1", run() === 1);
      fs.writeFileSync(genWeb, genWebOrig);
      ok("生成物恢复后 rc=0（生成物不算 web 手写消费）", run() === 0);
    }

    // --- decouple-r2 C-CONN：连接层契约的坏样本必红 ---
    const conn = base.connection;
    write({ ...base, connection: { ...conn, stream: { ...conn.stream, replay: { ...conn.stream.replay, ringMax: 5000 } } } });
    ok("契约 replay.ringMax 改成 5000（≠ CONNECTION.ringMax）→ exit 1", run() === 1);

    write({ ...base, events: base.events.filter((e) => e.type !== "gap") });
    ok("删 gap 事件 → exit 1", run() === 1);

    write(base);
    const webDirCopy = path.join(hubTmp, "packages", "web");
    const silenceFile = fs
      .readdirSync(webDirCopy)
      .filter((f) => f.endsWith(".js"))
      .map((f) => path.join(webDirCopy, f))
      .find((f) => /FRAME_SILENCE_MS\s*=\s*(?:[\d_]+|CONNECTION\.\w+)/.test(fs.readFileSync(f, "utf8")));
    if (!silenceFile) {
      ok("web 静默阈值坏样本（web/*.js 找不到 FRAME_SILENCE_MS，门已无牙）", false);
    } else {
      const silenceOrig = fs.readFileSync(silenceFile, "utf8");
      // decouple-r3 起 web 常量派生自生成契约：坏样本要覆盖两种写法（字面量 / 派生引用）
      const flipped = silenceOrig
        .replace(/FRAME_SILENCE_MS\s*=\s*[\d_]+/, "FRAME_SILENCE_MS = 30_000")
        .replace(/FRAME_SILENCE_MS\s*=\s*CONNECTION\.silenceMs/, "FRAME_SILENCE_MS = CONNECTION.heartbeatMs");
      fs.writeFileSync(silenceFile, flipped);
      ok("web FRAME_SILENCE_MS 改错（字面量或派生字段）→ exit 1", run() === 1);
      fs.writeFileSync(silenceFile, silenceOrig);
    }
    ok("恢复后 rc=0（三次）", run() === 0);

    // --- decouple-r2 C-CONN：PENDING_CLIENT_EVENTS 的过期棘轮（例外只能活到 K/A 合入）---
    // 注意上面「事件 clients 抹掉 web」用的是非 pending 的 `text_delta`：真正的回归仍然硬红。
    const scriptSrc = fs.readFileSync(scriptCopy, "utf8");
    const pendingLines = scriptSrc.split("\n").filter((l) => /^\s*\["gap",/.test(l));
    if (pendingLines.length === 0) {
      ok("PENDING_CLIENT_EVENTS 已无 gap 例外（K/A 已合入，过期棘轮不适用）", true);
    } else {
      fs.writeFileSync(scriptCopy, scriptSrc.split("\n").filter((l) => !/^\s*\["gap",/.test(l)).join("\n"));
      ok("PENDING_CLIENT_EVENTS 删掉 gap 条目（口径退回硬 FAIL）→ exit 1", run() === 1);
      fs.writeFileSync(scriptCopy, scriptSrc);
      fs.writeFileSync(webFile, webOrig + '\nswitch (1) {\n  case "gap":\n    break;\n}\n');
      ok("web 已能测到 gap 消费（例外过期）→ exit 1", run() === 1);
      fs.writeFileSync(webFile, webOrig);
      ok("删除例外后恢复 rc=0（四次）", run() === 0);
    }
    // --- dispatch-r4/r6：PLANNED_CLIENT_PATHS 是窄口，不是逃生门 ---
    // ① 非 planned 的未声明路径（web 真发起调用）⇒ 仍然硬 FAIL
    fs.writeFileSync(webFile, webOrig + '\nconst plannedBadSample = "/v1/not-a-real-route/zzz";\n');
    ok("非 planned 的未声明路径（web 真调用）→ 仍 exit 1", run() === 1);
    fs.writeFileSync(webFile, webOrig);
    ok("恢复后 rc=0（五次）", run() === 0);
    // ② 真实计划表已在 dispatch-r6 端点落地后清空 ⇒ 用**合成条目**证明窄口本身仍有牙：
    //    合成一个 planned 路径 + web 调用它 ⇒ 只 WARN；再把合成条目删掉 ⇒ 同一路径立刻 FAIL。
    const plannedSrc = fs.readFileSync(scriptCopy, "utf8");
    const plannedAnchor = /const PLANNED_CLIENT_PATHS = new Map\((?:\[[\s\S]*?\n\]|\)?);/;
    const withSynthetic = plannedSrc.replace(
      plannedAnchor,
      'const PLANNED_CLIENT_PATHS = new Map([\n  [\n    "/v1/synthetic-planned/x",\n    { reason: "selftest 合成 planned 条目", owner: "check-protocol --selftest" },\n  ],\n]);',
    );
    ok("计划表锚点命中（形状变了就没法造合成 planned 样本）", withSynthetic !== plannedSrc);
    const plannedWeb = path.join(hubTmp, "packages/web/app.js");
    const plannedWebOrig = fs.readFileSync(plannedWeb, "utf8");
    fs.writeFileSync(scriptCopy, withSynthetic);
    fs.writeFileSync(plannedWeb, `${plannedWebOrig}\nconst syntheticPlannedCall = "/v1/synthetic-planned/x";\n`);
    const plannedWarn = run(true);
    ok(
      "合成的 planned 路径只出 WARN，文案含「已规划、服务端未接线」+ path + owner",
      plannedWarn.status === 0 &&
        plannedWarn.out.includes("已规划、服务端未接线") &&
        plannedWarn.out.includes("/v1/synthetic-planned/x") &&
        plannedWarn.out.includes("check-protocol --selftest"),
    );
    // ③ 把合成条目从表里删掉（从「带合成条目」那份出发删成空表）⇒ 同一路径立刻变 FAIL
    const stripped = withSynthetic.replace(
      /const PLANNED_CLIENT_PATHS = new Map\(\[[\s\S]*?\n\]\);/,
      "const PLANNED_CLIENT_PATHS = new Map();",
    );
    if (stripped === withSynthetic) {
      ok("删 planned 条目坏样本（合成表声明形状变了，锚点不命中）：门已无牙", false);
    } else {
      fs.writeFileSync(scriptCopy, stripped);
      ok("planned 条目从表里删掉 ⇒ 同一路径立刻变 FAIL（exit 1）", run() === 1);
    }
    fs.writeFileSync(plannedWeb, plannedWebOrig);
    fs.writeFileSync(scriptCopy, plannedSrc);
    ok("恢复计划表后 rc=0（六次）", run() === 0);

    // --- dispatch-r13 U4/S-LIVE+W-LIVE/A-LIVE：PENDING_CLIENT_ENDPOINTS 的合成例外 + 过期棘轮 ---
    // 真实例外已删（两端都已消费 GET /v1/events）：像 PLANNED_CLIENT_PATHS 那样用合成条目证明窄口仍有牙。
    const pendingEpSrc = fs.readFileSync(scriptCopy, "utf8");
    // queue-reorder-r1 Stage 3 收口后表里已无真实条目（queue/move + GET queue 两端均已消费）；
    // 合成样本**追加**在该表里（保持 `new Map([` 锚点，下一窗口如有真实条目也不能整表替换）。
    const pendingAnchor = "const PENDING_CLIENT_ENDPOINTS = new Map([";
    const withSyntheticPending = pendingEpSrc.replace(
      pendingAnchor,
      `${pendingAnchor}\n  [\n    "GET /v1/events",\n    { pending: ["web", "android"], why: "selftest 合成条目（合并窗口）", owner: "check-protocol --selftest" },\n  ],`,
    );
    ok("PENDING_CLIENT_ENDPOINTS 锚点命中（空表形状变了就没法造合成样本）", withSyntheticPending !== pendingEpSrc);
    const netCopy = path.join(hubTmp, "packages/web/net.js");
    const netOrig = fs.existsSync(netCopy) ? fs.readFileSync(netCopy, "utf8") : null;
    const andApiFile = path.join(andDir, "Api.kt");
    const andApiOrig = fs.existsSync(andApiFile) ? fs.readFileSync(andApiFile, "utf8") : null;
    const hideWebGlobal = (t) => t.replace('endpointPath("global-events")', 'endpointPath("health")');
    const hideAndroidGlobal = (t) =>
      t.replace('ProtocolPaths.path("global-events")', 'ProtocolPaths.path("health")').replaceAll("/v1/events", "v1/events-disabled");
    const webHidden = netOrig !== null ? hideWebGlobal(netOrig) : null;
    const andHidden = andApiOrig !== null ? hideAndroidGlobal(andApiOrig) : null;
    ok(
      "合成样本锚点命中（web net.js / android Api.kt 都能隐藏 /v1/events 消费）",
      webHidden !== null && webHidden !== netOrig && andHidden !== null && andHidden !== andApiOrig,
    );
    fs.writeFileSync(scriptCopy, withSyntheticPending);
    if (webHidden !== null) fs.writeFileSync(netCopy, webHidden);
    if (andHidden !== null) fs.writeFileSync(andApiFile, andHidden);
    const pendingWarnRun = run(true);
    ok(
      "合成例外覆盖：两端暂未消费 /v1/events 时只出 WARN（尚未消费）→ rc=0",
      pendingWarnRun.status === 0 && pendingWarnRun.out.includes("尚未消费 GET /v1/events"),
    );
    // 只恢复 web 端 ⇒ 仍有一端未消费，例外未过期（仍 rc=0）；两端都恢复 ⇒ 例外过期 FAIL
    if (netOrig !== null) fs.writeFileSync(netCopy, netOrig);
    ok("合成例外：仅 web 消费、android 未消费仍 rc=0（例外未过期）", run() === 0);
    if (andApiOrig !== null) fs.writeFileSync(andApiFile, andApiOrig);
    const expiredRun = run(true);
    ok(
      "合成例外：两端都可测到消费 ⇒ PENDING_CLIENT_ENDPOINTS 过期 → exit 1",
      expiredRun.status === 1 && expiredRun.out.includes("PENDING_CLIENT_ENDPOINTS 过期"),
    );
    fs.writeFileSync(scriptCopy, pendingEpSrc);
    ok("删掉合成例外（两端已消费）→ 基线 rc=0", run() === 0);
    // 契约删掉该端点但合成例外仍在 ⇒ 孤儿例外也 FAIL（防永久后门）
    const pendingContractBase = read();
    write({ ...pendingContractBase, endpoints: pendingContractBase.endpoints.filter((e) => e.id !== "global-events") });
    fs.writeFileSync(scriptCopy, withSyntheticPending);
    const orphanRun = run(true);
    ok(
      "合成例外对应的端点从契约删掉（例外变孤儿）⇒ PENDING_CLIENT_ENDPOINTS 过期 → exit 1",
      orphanRun.status === 1 && orphanRun.out.includes("PENDING_CLIENT_ENDPOINTS 过期：契约已无 GET /v1/events"),
    );
    write(pendingContractBase);
    fs.writeFileSync(scriptCopy, pendingEpSrc);
    ok("恢复 PENDING_CLIENT_ENDPOINTS（空表）后 rc=0（七次）", run() === 0);

    // --- C-W1/C-A1：端点 id 形态（endpointPath / ProtocolPaths.path）也要计入消费 ---
    const runJson = () => {
      try {
        const out = execFileSync(process.execPath, [scriptCopy, "--root", tmp, "--json"], {
          stdio: "pipe",
          encoding: "utf8",
        });
        return { status: 0, json: JSON.parse(out.slice(out.indexOf("{"))) };
      } catch (err) {
        const out = `${err.stdout ?? ""}${err.stderr ?? ""}`;
        let json = null;
        try {
          json = JSON.parse(out.slice(out.indexOf("{")));
        } catch {
          json = null;
        }
        return { status: err.status ?? 1, json };
      }
    };
    // ① web 用未知 endpoint id ⇒ 硬 FAIL（拼错 / 契约已删，不能静默算成「没调用」）
    const webIdProbe = path.join(hubTmp, "packages/web/zz-endpoint-id-probe.js");
    fs.writeFileSync(webIdProbe, 'export const bad = endpointPath("no-such-endpoint", { id: "x" });\n');
    const unknownWeb = run(true);
    ok(
      "web 用契约未声明的 endpoint id → exit 1",
      unknownWeb.status === 1 && unknownWeb.out.includes("web 引用了契约未声明的 endpoint id：no-such-endpoint"),
    );
    fs.rmSync(webIdProbe);
    ok("恢复后 rc=0（七次）", run() === 0);
    // ② android 用未知 endpoint id ⇒ 硬 FAIL
    const apiCopy = path.join(andDir, "Api.kt");
    const apiOrig = fs.readFileSync(apiCopy, "utf8");
    fs.writeFileSync(apiCopy, `${apiOrig}\nval zzProbe = ProtocolPaths.path("no-such-endpoint")\n`);
    const unknownAndroid = run(true);
    ok(
      "android 用契约未声明的 endpoint id → exit 1",
      unknownAndroid.status === 1 &&
        unknownAndroid.out.includes("android 引用了契约未声明的 endpoint id：no-such-endpoint"),
    );
    fs.writeFileSync(apiCopy, apiOrig);
    ok("恢复后 rc=0（八次）", run() === 0);
    // --- dispatch-r13 §1.4：契约生成物消费面（手写镜像/生成物漂移必红） ---
    const constCopy = path.join(andDir, "ProtocolConst.kt");
    const constOrig = fs.readFileSync(constCopy, "utf8");
    fs.writeFileSync(constCopy, `${constOrig}\nconst val EVENT_ZZ_BROKEN = "zz_not_in_contract"\n`);
    const constBad = run(true);
    ok(
      "android ProtocolConst 手写镜像漂出契约 → exit 1",
      constBad.status === 1 && constBad.out.includes("android ProtocolConst.EVENT_ZZ_BROKEN"),
    );
    fs.writeFileSync(constCopy, constOrig);
    ok("恢复 ProtocolConst 后 rc=0", run() === 0);

    const genWebCopy = path.join(hubTmp, "packages/web/protocol.generated.js");
    if (!fs.existsSync(genWebCopy)) {
      ok("web 生成物消费面坏样本（副本里没有 web/protocol.generated.js，门已无牙）", false);
    } else {
      const genWebOrig2 = fs.readFileSync(genWebCopy, "utf8");
      const brokenWeb = genWebOrig2.replace('path: "/v1/health"', 'path: "/v1/helth"');
      if (brokenWeb === genWebOrig2) {
        ok("web 生成物消费面坏样本（ENDPOINTS 形状变了，锚点不命中）", false);
      } else {
        fs.writeFileSync(genWebCopy, brokenWeb);
        const webBad = run(true);
        ok("web 生成物 ENDPOINTS 路径漂出契约 → exit 1", webBad.status === 1 && webBad.out.includes("web 生成物 ENDPOINTS 缺/错端点 health"));
        fs.writeFileSync(genWebCopy, genWebOrig2);
        ok("恢复 web 生成物后 rc=0", run() === 0);
      }
    }

    const ktGenCopy = path.join(andDir, "ProtocolGenerated.kt");
    if (!fs.existsSync(ktGenCopy)) {
      ok("android 生成物消费面坏样本（副本里没有 ProtocolGenerated.kt，门已无牙）", false);
    } else {
      const ktGenOrig = fs.readFileSync(ktGenCopy, "utf8");
      const brokenKt = ktGenOrig.replace('"health" to "/v1/health"', '"health" to "/v1/helth"');
      if (brokenKt === ktGenOrig) {
        ok("android 生成物消费面坏样本（ENDPOINT_PATHS 形状变了，锚点不命中）", false);
      } else {
        fs.writeFileSync(ktGenCopy, brokenKt);
        const ktBad = run(true);
        ok(
          "android 生成物 ENDPOINT_PATHS 路径漂出契约 → exit 1",
          ktBad.status === 1 && ktBad.out.includes("android 生成物 ENDPOINT_PATHS 缺/错端点 health"),
        );
        fs.writeFileSync(ktGenCopy, ktGenOrig);
        ok("恢复 android 生成物后 rc=0", run() === 0);
      }
    }
    // --- dispatch-r14 P-SCHEMA：字段 schema 的结构校验 + 生成物漂移，坏样本必红 ---
    const baseSchema = read();
    const textDelta = (doc) => doc.events.find((e) => e.type === "text_delta");
    const schemaCase = (name, mutate, needle) => {
      const doc = JSON.parse(JSON.stringify(baseSchema));
      mutate(doc);
      write(doc);
      const res = run(true);
      ok(`${name} → exit 1`, res.status === 1 && res.out.includes(needle));
    };
    schemaCase(
      "事件删掉 fields（clients 非空仍未声明字段 schema）",
      (doc) => {
        delete textDelta(doc).fields;
      },
      "事件 text_delta 缺 fields",
    );
    schemaCase(
      "事件字段 type 非法（strng）",
      (doc) => {
        textDelta(doc).fields[0].type = "strng";
      },
      "type 非法",
    );
    schemaCase(
      "事件字段名重复",
      (doc) => {
        textDelta(doc).fields.push({ ...textDelta(doc).fields[1] });
      },
      "字段名重复",
    );
    schemaCase(
      "X13 字段面端点删掉 response.fields",
      (doc) => {
        delete doc.endpoints.find((e) => e.id === "session-inactive").response;
      },
      "端点 session-inactive 缺 response.fields",
    );
    // dispatch-r15 P-PROTO：客户端高频 17 条端点进入字段面后，同样不许删（删了必红）
    schemaCase(
      "dispatch-r15 客户端高频端点删掉 response.fields（health）",
      (doc) => {
        delete doc.endpoints.find((e) => e.id === "health").response;
      },
      "端点 health 缺 response.fields",
    );
    schemaCase(
      "dispatch-r15 文件下载端点删掉 request.fields（files）",
      (doc) => {
        delete doc.endpoints.find((e) => e.id === "files").request;
      },
      "端点 files 缺 request.fields",
    );
    // --- client-audit 04 E2：事件 scope 契约 ↔ 服务端投递落点的一致性（正/阴控） ---
    schemaCase(
      "事件 scope 改成与投递路径不符（session_renamed both → session）",
      (doc) => {
        doc.events.find((e) => e.type === "session_renamed").scope = "session";
      },
      "scope 契约与投递路径不一致",
    );
    schemaCase(
      "事件 scope 缺失",
      (doc) => {
        delete doc.events.find((e) => e.type === "text_delta").scope;
      },
      "scope 缺失或非法",
    );
    write(baseSchema);
    {
      const scopeServerPath = path.join(hubTmp, "src/server.mjs");
      const scopeServerOrig = fs.readFileSync(scopeServerPath, "utf8");
      const scopeMutated = scopeServerOrig.replace(
        'broadcastGlobalEvent("session_renamed", { name: event.name ?? null });',
        '/* selftest mutated: session_renamed 不广播全局 */',
      );
      if (scopeMutated === scopeServerOrig) {
        ok("事件 scope 源码坏样本锚点命中（broadcastGlobalEvent session_renamed 形状变了）", false);
      } else {
        fs.writeFileSync(scopeServerPath, scopeMutated);
        const res = run(true);
        ok(
          "服务端 session_renamed 不走全局广播 ⇒ scope 契约 both 与源码 session 不一致 → exit 1",
          res.status === 1 && res.out.includes("scope 契约与投递路径不一致"),
        );
        fs.writeFileSync(scopeServerPath, scopeServerOrig);
        ok("恢复服务端 session_renamed 全局广播后 rc=0", run() === 0);
      }
    }
    // --- client-audit 04 E6：operator/sessionToken 契约 ↔ 服务端守卫/白名单（正/阴控） ---
    schemaCase(
      "operator 契约与源码不一致（settings-set true → false）",
      (doc) => {
        doc.endpoints.find((e) => e.id === "settings-set").operator = false;
      },
      "operator 契约与源码不一致",
    );
    schemaCase(
      "端点缺 operator 布尔",
      (doc) => {
        delete doc.endpoints.find((e) => e.id === "health").operator;
      },
      "缺 operator 布尔",
    );
    schemaCase(
      "sessionToken 契约与白名单不一致（sessions-list true → false）",
      (doc) => {
        doc.endpoints.find((e) => e.id === "sessions-list").sessionToken = false;
      },
      "sessionToken 契约与 session-token.mjs 白名单不一致",
    );
    schemaCase(
      "Q4 回归：session-command 必须维持 sessionToken:false（改成 true 必红）",
      (doc) => {
        doc.endpoints.find((e) => e.id === "session-command").sessionToken = true;
      },
      "Q4 回归：session-command 必须维持 sessionToken:false",
    );
    // --- client-audit 04 E1 二期：schema witness 防漂移（响应键超集 / 客户端请求键超集）正/阴控 ---
    schemaCase(
      "防漂移：删掉 extensions.response 的 mode 字段（服务端 describeExtensions 真发 mode）",
      (doc) => {
        const ep = doc.endpoints.find((e) => e.id === "extensions");
        ep.response.fields = ep.response.fields.filter((f) => f.name !== "mode");
      },
      'schema extensions.response(source)：服务端真实响应键 "mode" 未在契约 schema 声明',
    );
    schemaCase(
      "防漂移：删掉 session-command.request 的 text 字段（客户端真发 {text}）",
      (doc) => {
        const ep = doc.endpoints.find((e) => e.id === "session-command");
        ep.request.fields = ep.request.fields.filter((f) => f.name !== "text");
      },
      'schema session-command.request：客户端web body发送键 "text" 未在契约 request.fields 声明',
    );
    write(baseSchema);
    {
      const witnessServerPath = path.join(hubTmp, "src/server.mjs");
      const witnessServerOrig = fs.readFileSync(witnessServerPath, "utf8");
      const anchorSrc = 'source: process.env.PI_HUB_EXTENSIONS === undefined ? "default" : "env",\n    mode,';
      const mutatedSrc = 'source: process.env.PI_HUB_EXTENSIONS === undefined ? "default" : "env",\n    modeX: mode,';
      if (!witnessServerOrig.includes(anchorSrc)) {
        ok("schema witness 源码坏样本锚点命中（describeExtensions 返回对象形状变了）", false);
      } else {
        fs.writeFileSync(witnessServerPath, witnessServerOrig.replace(anchorSrc, mutatedSrc));
        const res = run(true);
        ok(
          '服务端 describeExtensions 新增未声明键 modeX ⇒ 响应键超集检查 exit 1',
          res.status === 1 && res.out.includes('schema extensions.response(source)：服务端真实响应键 "modeX" 未在契约 schema 声明'),
        );
        fs.writeFileSync(witnessServerPath, witnessServerOrig);
        ok("恢复 describeExtensions 后 rc=0（schema witness）", run() === 0);
      }
    }
    {
      const guardServerPath = path.join(hubTmp, "src/server.mjs");
      const guardServerOrig = fs.readFileSync(guardServerPath, "utf8");
      const guardMutated = guardServerOrig.replace(
        'if (url.pathname === "/v1/settings" && method === "GET") {',
        'if (url.pathname === "/v1/settings" && method === "GET") {\n        requireOperator(req, auth);',
      );
      if (guardMutated === guardServerOrig) {
        ok("operator 源码坏样本锚点命中（GET /v1/settings 路由形状变了）", false);
      } else {
        fs.writeFileSync(guardServerPath, guardMutated);
        const res = run(true);
        ok(
          "服务端 GET /v1/settings 多出 requireOperator（契约 operator=false）→ exit 1",
          res.status === 1 && res.out.includes("operator 契约与源码不一致"),
        );
        fs.writeFileSync(guardServerPath, guardServerOrig);
        ok("恢复服务端 GET /v1/settings 守卫后 rc=0", run() === 0);
      }
    }
    // --- client-audit 04 E7/E8/E9/E4/E5：语义契约坏样本必红 ---
    schemaCase(
      "health 删 capabilities 字段",
      (doc) => {
        doc.endpoints.find((e) => e.id === "health").response.fields = doc.endpoints
          .find((e) => e.id === "health")
          .response.fields.filter((f) => f.name !== "capabilities");
      },
      "health.response.fields 缺 capabilities",
    );
    schemaCase(
      "negotiation.capabilities 与服务端 PROTOCOL_CAPABILITIES 不一致",
      (doc) => {
        doc.connection.negotiation.capabilities.push("zz-not-a-real-capability");
      },
      "capabilities 契约与 src/protocol.mjs 不一致",
    );
    schemaCase(
      "connection.stream.resume.header 丢掉 last-event-id",
      (doc) => {
        delete doc.connection.stream.resume.header;
      },
      "connection.stream.resume.header",
    );
    schemaCase(
      "globalStream.replay 改成 true（全局流无回放）",
      (doc) => {
        doc.connection.globalStream.replay = true;
      },
      "connection.globalStream.replay 必须是 false",
    );
    schemaCase(
      "globalStream.cursorField 未在 live 事件字段声明",
      (doc) => {
        doc.connection.globalStream.cursorField = "zzUndeclaredCursor";
      },
      "未在 live 事件 fields 里声明",
    );
    schemaCase(
      "契约删掉顶层 errorEnvelope",
      (doc) => {
        delete doc.errorEnvelope;
      },
      "契约缺顶层 errorEnvelope",
    );
    schemaCase(
      "errorEnvelope.fields 删 retryable",
      (doc) => {
        doc.errorEnvelope.fields = doc.errorEnvelope.fields.filter((f) => f.name !== "retryable");
      },
      "errorEnvelope.fields 缺 retryable",
    );
    schemaCase(
      "errorEnvelope.retry.defaultRetryAfterMs 与源码不一致",
      (doc) => {
        doc.errorEnvelope.retry.defaultRetryAfterMs = 1234;
      },
      "errorEnvelope.retry.defaultRetryAfterMs",
    );
    schemaCase(
      "sessions-create.request.fields 缺 clientRequestId",
      (doc) => {
        const ep = doc.endpoints.find((e) => e.id === "sessions-create");
        ep.request.fields = ep.request.fields.filter((f) => f.name !== "clientRequestId");
      },
      "sessions-create.request.fields 缺 clientRequestId",
    );
    schemaCase(
      "session-prompt.request.fields 缺 clientMessageId",
      (doc) => {
        const ep = doc.endpoints.find((e) => e.id === "session-prompt");
        ep.request.fields = ep.request.fields.filter((f) => f.name !== "clientMessageId");
      },
      "session-prompt.request.fields 缺 clientMessageId",
    );
    write(baseSchema);
    ok("恢复字段 schema 后 rc=0（十次）", run() === 0);

    // 生成物漂移：web EVENT_FIELDS / ENDPOINT_FIELDS 与 android ProtoField 文本
    const genWebCopy2 = path.join(hubTmp, "packages/web/protocol.generated.js");
    const genWebBefore = fs.readFileSync(genWebCopy2, "utf8");
    const driftedWeb = genWebBefore.replace('name: "inactive", type: "boolean"', 'name: "inactive", type: "number"');
    if (driftedWeb === genWebBefore) {
      ok("web EVENT_FIELDS 坏样本锚点命中（生成物字段形状变了）", false);
    } else {
      fs.writeFileSync(genWebCopy2, driftedWeb);
      const driftWebRun = run(true);
      ok(
        "web 生成物 EVENT_FIELDS 字段类型漂出契约 → exit 1",
        driftWebRun.status === 1 && driftWebRun.out.includes("web 生成物 EVENT_FIELDS 缺/错事件 live_sessions 的字段 schema"),
      );
      fs.writeFileSync(genWebCopy2, genWebBefore);
      ok("恢复 web EVENT_FIELDS 后 rc=0", run() === 0);
    }
    const driftedEndpointWeb = genWebBefore.replace('name: "stopped", type: "integer"', 'name: "stopped", type: "number"');
    if (driftedEndpointWeb === genWebBefore) {
      ok("web ENDPOINT_FIELDS 坏样本锚点命中（生成物字段形状变了）", false);
    } else {
      fs.writeFileSync(genWebCopy2, driftedEndpointWeb);
      const driftEndpointRun = run(true);
      ok(
        "web 生成物 ENDPOINT_FIELDS 字段类型漂出契约 → exit 1",
        driftEndpointRun.status === 1 &&
          driftEndpointRun.out.includes("web 生成物 ENDPOINT_FIELDS 缺/错端点 workspaces-inactive 的字段 schema"),
      );
      fs.writeFileSync(genWebCopy2, genWebBefore);
      ok("恢复 web ENDPOINT_FIELDS 后 rc=0", run() === 0);
    }
    const ktGenFile2 = path.join(andDir, "ProtocolGenerated.kt");
    const ktGenBefore = fs.readFileSync(ktGenFile2, "utf8");
    const driftedKt = ktGenBefore.replace(
      'ProtoField(name = "inactive", type = "boolean"',
      'ProtoField(name = "inactive", type = "number"',
    );
    if (driftedKt === ktGenBefore) {
      ok("android EVENT_FIELDS 坏样本锚点命中（生成物字段形状变了）", false);
    } else {
      fs.writeFileSync(ktGenFile2, driftedKt);
      const driftKtRun = run(true);
      ok(
        "android 生成物 EVENT_FIELDS 字段类型漂出契约 → exit 1",
        driftKtRun.status === 1 && driftKtRun.out.includes("android 生成物 EVENT_FIELDS 字段 schema 与契约不一致"),
      );
      fs.writeFileSync(ktGenFile2, ktGenBefore);
      ok("恢复 android EVENT_FIELDS 后 rc=0", run() === 0);
    }

    // ③ 合法 id 计入消费（计数正确）：挑一条「契约没标 web、且 web 当前也没消费」的端点，
    //    只用 endpointPath(id) 从 web 调它 ⇒ counts.web +1 且 clients 对照能测到（契约 [android]
    //    实测 [web] → FAIL）。证明 id → 契约路径真的进了消费集，不是只被认成字符串。
    const copyEndpoints = read().endpoints;
    const webTmpDir = path.join(hubTmp, "packages/web");
    const webTmpTexts = fs
      .readdirSync(webTmpDir)
      .filter((f) => f.endsWith(".js") && f !== "sw.js" && !GENERATED_CLIENT_FILES.has(f))
      .map((f) => fs.readFileSync(path.join(webTmpDir, f), "utf8"));
    const consumedNow = new Set([
      ...webTmpTexts.flatMap((t) => extractConsumerPaths(t)),
      ...endpointIdPaths(webTmpTexts.flatMap((t) => extractEndpointIds(t)), copyEndpoints).paths,
    ]);
    const probeEp = copyEndpoints.find(
      (e) => !(e.clients ?? []).includes("web") && !consumedNow.has(norm(e.path)),
    );
    if (!probeEp) {
      ok("web endpointPath(id) 计数探针（契约里找不到非 web 且未消费的端点，探针不适用）", false);
    } else {
      const before = runJson();
      fs.writeFileSync(webIdProbe, `export const probeCall = endpointPath("${probeEp.id}", {});\n`);
      const after = runJson();
      ok(
        `web endpointPath("${probeEp.id}") 计入消费（counts.web ${before.json?.counts?.web} → ${after.json?.counts?.web}，clients 对照能测到）`,
        before.json?.counts?.web != null &&
          after.json?.counts?.web === before.json.counts.web + 1 &&
          after.status === 1 &&
          after.json.fails.some((f) => f.includes("clients 标注与实测不一致")),
      );
      fs.rmSync(webIdProbe);
      ok("恢复后 rc=0（九次）", run() === 0);
    }
    // --- maintenance-slim-r2 T6（D5）：协议并入 packages/protocol（不再有独立 npm 协议包）---
    // 契约唯一真源 = 仓内 packages/protocol/endpoints.json；旧 legacy node_modules/pi-hub-protocol 残留不得掩盖它。
    const stalePkgDir = path.join(hubTmp, "node_modules", "pi-hub-protocol");
    fs.mkdirSync(stalePkgDir, { recursive: true });
    const staleContract = JSON.parse(fs.readFileSync(contractFile, "utf8"));
    fs.writeFileSync(
      path.join(stalePkgDir, "endpoints.json"),
      JSON.stringify({ ...staleContract, endpoints: staleContract.endpoints.filter((e) => e.id !== "health") }, null, 2) + "\n",
    );
    fs.writeFileSync(path.join(stalePkgDir, "package.json"), JSON.stringify({ name: "pi-hub-protocol", version: "0.0.1" }));
    ok("旧 node_modules/pi-hub-protocol 残留不掩盖仓内 packages/protocol 契约（仍 rc=0）", run() === 0);

    console.log(`SELFTEST ${bad === 0 ? "OK" : "FAIL"}`);
    process.exit(bad === 0 ? 0 : 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (flag("--selftest")) selftest();

// ---------- 2e) 字段 schema 生成物核对（dispatch-r14 P-SCHEMA） ----------
const PROTO_FIELD_RE = /ProtoField\(name = "([^"]*)", type = "([^"]*)", required = (true|false), nullable = (true|false)/g;
const parseKtFieldTuples = (text) =>
  [...text.matchAll(PROTO_FIELD_RE)].map((m) => [m[1], m[2], m[3] === "true", m[4] === "true"]);

/**
 * android 生成物 `ProtocolGenerated.kt` 的字段 schema 与契约对照。
 * 生成器把每个字段渲染成一行 `ProtoField(name = …, type = …, required = …, nullable = …)`，
 * 前序顺序固定（先自身，再 items，再 fields）⇒ 抽出的元组表必须与契约归一化后的展开表逐项相等；
 * map 键（事件 type / 端点 id）也必须不多不少。漂移（手改产物 / 改了契约没重生成）即红。
 */
function androidFieldSchemaFails(ktGen, schemaLib, entries) {
  const fails = [];
  const evAt = ktGen.indexOf("val EVENT_FIELDS");
  const epAt = ktGen.indexOf("val ENDPOINT_FIELDS");
  if (evAt < 0) {
    fails.push("android 生成物缺 EVENT_FIELDS（字段 schema 常量）");
    return fails;
  }
  if (epAt < 0) fails.push("android 生成物缺 ENDPOINT_FIELDS（字段 schema 常量）");
  const evText = ktGen.slice(evAt, epAt >= 0 ? epAt : undefined);
  const epText = epAt >= 0 ? ktGen.slice(epAt) : "";
  const wantEventKeys = entries.events.map(([type]) => type);
  const gotEventKeys = [...evText.matchAll(/"([a-z][a-z0-9_]*)" to listOf\(/g)].map((m) => m[1]);
  if (JSON.stringify(gotEventKeys) !== JSON.stringify(wantEventKeys)) {
    fails.push(
      `android 生成物 EVENT_FIELDS 事件键集合/顺序与契约不一致（生成物 ${gotEventKeys.length} 条，契约 ${wantEventKeys.length} 条）`,
    );
  }
  const wantEventTuples = entries.events.flatMap(([, fields]) => schemaLib.flattenFields(fields));
  const gotEventTuples = parseKtFieldTuples(evText);
  if (JSON.stringify(gotEventTuples) !== JSON.stringify(wantEventTuples)) {
    const at = gotEventTuples.findIndex((t, i) => JSON.stringify(t) !== JSON.stringify(wantEventTuples[i]));
    fails.push(
      `android 生成物 EVENT_FIELDS 字段 schema 与契约不一致（首个不同：生成物 ${JSON.stringify(gotEventTuples[at] ?? null)}，契约 ${JSON.stringify(wantEventTuples[at] ?? null)}）`,
    );
  }
  const wantEndpointKeys = entries.endpoints.map(([id]) => id);
  const gotEndpointKeys = [...epText.matchAll(/"([a-z0-9-]+)" to EndpointFields\(/g)].map((m) => m[1]);
  if (epAt >= 0 && JSON.stringify(gotEndpointKeys) !== JSON.stringify(wantEndpointKeys)) {
    fails.push(
      `android 生成物 ENDPOINT_FIELDS 端点键集合/顺序与契约不一致（生成物 ${gotEndpointKeys.length} 条，契约 ${wantEndpointKeys.length} 条）`,
    );
  }
  const wantEndpointTuples = entries.endpoints.flatMap(([, { request, response }]) => [
    ...schemaLib.flattenFields(request),
    ...schemaLib.flattenFields(response),
  ]);
  const gotEndpointTuples = parseKtFieldTuples(epText);
  if (JSON.stringify(gotEndpointTuples) !== JSON.stringify(wantEndpointTuples)) {
    const at = gotEndpointTuples.findIndex((t, i) => JSON.stringify(t) !== JSON.stringify(wantEndpointTuples[i]));
    fails.push(
      `android 生成物 ENDPOINT_FIELDS 字段 schema 与契约不一致（首个不同：生成物 ${JSON.stringify(gotEndpointTuples[at] ?? null)}，契约 ${JSON.stringify(wantEndpointTuples[at] ?? null)}）`,
    );
  }
  return fails;
}

// ---------- 5) 主流程 ----------
/**
 * 契约取数来源（T6 / D5）：协议已并入 server，唯一真源 = 仓内 `packages/protocol/endpoints.json`
 * （`--contract` 显式覆盖；不再读 node_modules 里的独立 npm 包）。
 */
function resolveContractFile() {
  const explicit = opt("--contract", null);
  if (explicit) return { file: path.resolve(explicit), source: "flag" };
  return { file: path.join(PROTOCOL_DIR, "endpoints.json"), source: "dir" };
}
const { file: contractFile, source: contractSource } = resolveContractFile();
console.log(`[protocol] 契约来源 source=${contractSource} ${contractFile}`);
if (!fs.existsSync(contractFile)) {
  console.error(`[protocol] FAIL 缺契约文件：${contractFile}`);
  process.exit(2);
}
const contractDoc = JSON.parse(fs.readFileSync(contractFile, "utf8"));
const contract = contractDoc.endpoints ?? [];
// 字段 schema（dispatch-r14 P-SCHEMA）：判定实现在协议包 `bin/schema.mjs`（与生成器/夹具校验同源）。
const SCHEMA_MODULE = path.join(PROTOCOL_DIR, "bin/schema.mjs");
let schemaLib = null;
if (fs.existsSync(SCHEMA_MODULE)) {
  try {
    schemaLib = await import(pathToFileURL(SCHEMA_MODULE).href);
  } catch (err) {
    console.error(`[protocol] FAIL 加载 ${SCHEMA_MODULE} 失败：${err.message}`);
  }
}
const events = contractDoc.events ?? [];
const errors = contractDoc.errors ?? [];
const webDir = WEB_DIR;
const webJsAll = fs.existsSync(webDir)
  ? fs.readdirSync(webDir).filter((f) => f.endsWith(".js") && f !== "sw.js")
  : [];
const generatedWebProblems = checkGeneratedWebText(webDir, webJsAll);
const webJs = webJsAll.filter((f) => !GENERATED_CLIENT_FILES.has(f));
const webTexts = webJs.map((f) => fs.readFileSync(path.join(webDir, f), "utf8"));
/** 端点 id 形态（C-W1/C-A1）：`endpointPath("id"` / `ProtocolPaths.path("id"` 按契约 id→path 计入消费。 */
const webIds = extractEndpointIds(webTexts.join("\n"));
const webIdPaths = endpointIdPaths(webIds, contract);
const webPaths = fs.existsSync(webDir)
  ? [...new Set([...webTexts.flatMap((t) => extractConsumerPaths(t)), ...webIdPaths.paths])]
  : null;
const androidApiText = androidConsumerText();
const androidIds = androidApiText === null ? [] : extractEndpointIds(androidApiText);
const androidIdPaths = endpointIdPaths(androidIds, contract);
const androidPaths =
  androidApiText === null
    ? null
    : [...new Set([...extractConsumerPaths(androidApiText), ...androidIdPaths.paths])];
if (!fs.existsSync(ANDROID_API)) console.error(`[protocol] SKIP android 侧（未找到 ${ANDROID_API}）`);
const unknownEndpointIdFails = [
  ...webIdPaths.unknown.map((id) => `web 引用了契约未声明的 endpoint id：${id}`),
  ...androidIdPaths.unknown.map((id) => `android 引用了契约未声明的 endpoint id：${id}`),
];

const source = sourceRoutes(path.join(HUB, "src"));
const { fails, warns } = analyze({ contract, source, webPaths, androidPaths });
fails.push(...generatedWebProblems, ...unknownEndpointIdFails);

// 事件 / 错误码（protocol-r2）：服务端字面 ↔ 契约 ↔ 文档表 ↔ 两端消费
const srcDir = path.join(HUB, "src");
const srcFiles = listSrcMjs(srcDir).map(({ file, full }) => ({ file, text: fs.readFileSync(full, "utf8") }));
const srcTexts = srcFiles.map((x) => x.text);
const ktTexts = ktFiles(ANDROID_DIR).map((f) => fs.readFileSync(f, "utf8"));
const docFile = path.join(HUB, "docs/PROTOCOL.md");
const docMd = fs.existsSync(docFile) ? fs.readFileSync(docFile, "utf8") : null;
if (!docMd) console.error(`[protocol] SKIP 文档对照（未找到 ${docFile}）`);
if (!ktTexts.length) console.error(`[protocol] SKIP android 事件/错误码侧（${ANDROID_DIR} 无 .kt）`);
/**
 * android 源码不在（npm tarball 解包、只拿 pi-hub 仓的场景）时两维都跳过。
 * `--strict` 把这种「跳过」变成立即返回 77，而不是当成 PASS（规则 30：缺席不是绿）。
 */
const androidMissing = !fs.existsSync(ANDROID_API) || ktTexts.length === 0;
const strictSkip = flag("--strict") && androidMissing;
const srcEvents = new Set(srcTexts.flatMap((t) => [...extractSourceEventTypes(t)]));
const srcCodes = new Set(srcTexts.flatMap((t) => [...extractSourceCodes(t)]));
const webEvents = new Set(webTexts.flatMap((t) => [...extractWebEvents(t)]));
// 具名常量镜像（ProtocolConst.EVENT_* / ERROR_*，手写非生成物）：`const val EVENT_X = "x"` → { EVENT_X: "x" }，
// 让边界常量的消费仍被核对（N4 去字面量后 `ProtocolConst.EVENT_X ->` 要解析回 "x"）。
const androidConstMap = {};
for (const t of ktTexts) {
  for (const m of t.matchAll(/const val ((?:EVENT|ERROR)_[A-Z0-9_]+)\s*=\s*"([a-z_]+)"/g)) androidConstMap[m[1]] = m[2];
}
const androidEvents = ktTexts.length
  ? new Set(
      ktTexts.flatMap((t) => [
        ...extractAndroidEvents(t, {
          boundary: contractDoc?.connection?.stream?.resume?.boundaryFrame,
          gap: contractDoc?.connection?.stream?.replay?.gapFrame,
        }, androidConstMap),
      ]),
    )
  : null;
// ---------- 2d) 契约生成物消费面（dispatch-r13 §1.4 协议独立抽象） ----------
// 三端不各自手抄契约：web/android 的端点/事件/错误码必须从生成物来；android 手写的
// ProtocolConst 只是具名常量镜像，值必须逐条落在契约集合里（坏值/漏生成物即红）。
const generatedFails = [];
const declaredEventTypes = new Set(events.map((e) => e.type));
const declaredErrorCodes = new Set(errors.map((e) => e.code));
for (const [constName, value] of Object.entries(androidConstMap)) {
  if (constName.startsWith("EVENT_") && !declaredEventTypes.has(value)) {
    generatedFails.push(`android ProtocolConst.${constName} = ${JSON.stringify(value)} 不是契约 events[].type（手写镜像漂了）`);
  }
  if (constName.startsWith("ERROR_") && !declaredErrorCodes.has(value)) {
    generatedFails.push(`android ProtocolConst.${constName} = ${JSON.stringify(value)} 不是契约 errors[].code（手写镜像漂了）`);
  }
}
if (fs.existsSync(webDir)) {
  const webGenFile = path.join(webDir, "protocol.generated.js");
  if (!fs.existsSync(webGenFile)) {
    generatedFails.push(`web 缺生成物 ${webGenFile}（端点/事件/错误码必须消费契约生成物）`);
  } else {
    try {
      const gen = await import(pathToFileURL(webGenFile).href);
      if (gen.PROTOCOL_VERSION !== contractDoc.protocolVersion) {
        generatedFails.push(`web 生成物 PROTOCOL_VERSION = ${gen.PROTOCOL_VERSION}，契约 ${contractDoc.protocolVersion}`);
      }
      const genEndpoints = gen.ENDPOINTS ?? {};
      for (const e of contract) {
        const got = genEndpoints[e.id];
        if (!got || got.method !== e.method || got.path !== e.path || got.auth !== e.auth) {
          generatedFails.push(
            `web 生成物 ENDPOINTS 缺/错端点 ${e.id}（契约 ${e.method} ${e.path}；生成物 ${JSON.stringify(got ?? null)}）`,
          );
        }
      }
      for (const id of Object.keys(genEndpoints)) {
        if (!contract.some((e) => e.id === id)) generatedFails.push(`web 生成物 ENDPOINTS 多出契约没有的端点 ${id}`);
      }
      const genEvents = new Set(gen.EVENT_TYPES ?? []);
      for (const t of setMinus(declaredEventTypes, genEvents)) generatedFails.push(`web 生成物 EVENT_TYPES 缺事件 ${t}`);
      for (const t of setMinus(genEvents, declaredEventTypes)) generatedFails.push(`web 生成物 EVENT_TYPES 多出事件 ${t}`);
      const genCodes = new Set(gen.ERROR_CODES ?? []);
      for (const c of setMinus(declaredErrorCodes, genCodes)) generatedFails.push(`web 生成物 ERROR_CODES 缺错误码 ${c}`);
      for (const c of setMinus(genCodes, declaredErrorCodes)) generatedFails.push(`web 生成物 ERROR_CODES 多出错误码 ${c}`);
      if (schemaLib) {
        const entries = schemaLib.schemaEntries(contractDoc);
        const genEventFields = gen.EVENT_FIELDS;
        if (genEventFields === null || typeof genEventFields !== "object" || Array.isArray(genEventFields)) {
          generatedFails.push("web 生成物缺 EVENT_FIELDS（字段 schema 常量）");
        } else {
          for (const [type, fields] of entries.events) {
            if (JSON.stringify(genEventFields[type]) !== JSON.stringify(fields)) {
              generatedFails.push(`web 生成物 EVENT_FIELDS 缺/错事件 ${type} 的字段 schema`);
            }
          }
          for (const type of Object.keys(genEventFields)) {
            if (!entries.events.some(([t]) => t === type)) {
              generatedFails.push(`web 生成物 EVENT_FIELDS 多出契约没有的事件 ${type}`);
            }
          }
        }
        const genEndpointFields = gen.ENDPOINT_FIELDS;
        if (genEndpointFields === null || typeof genEndpointFields !== "object" || Array.isArray(genEndpointFields)) {
          generatedFails.push("web 生成物缺 ENDPOINT_FIELDS（字段 schema 常量）");
        } else {
          for (const [id, want] of entries.endpoints) {
            if (JSON.stringify(genEndpointFields[id]) !== JSON.stringify(want)) {
              generatedFails.push(`web 生成物 ENDPOINT_FIELDS 缺/错端点 ${id} 的字段 schema`);
            }
          }
          for (const id of Object.keys(genEndpointFields)) {
            if (!entries.endpoints.some(([eid]) => eid === id)) {
              generatedFails.push(`web 生成物 ENDPOINT_FIELDS 多出契约没有的端点 ${id}`);
            }
          }
        }
      }
    } catch (err) {
      generatedFails.push(`web 生成物 ${webGenFile} 无法 import：${err.message}`);
    }
  }
}
if (!androidMissing) {
  const ktGenFile = ANDROID_GENERATED;
  if (!fs.existsSync(ktGenFile)) {
    generatedFails.push(`android 缺生成物 ${ktGenFile}（端点/事件/错误码必须消费契约生成物）`);
  } else {
    const ktGen = fs.readFileSync(ktGenFile, "utf8");
    const version = Number(ktGen.match(/const val VERSION = (\d+)/)?.[1]);
    if (version !== contractDoc.protocolVersion) {
      generatedFails.push(`android 生成物 VERSION = ${version}，契约 ${contractDoc.protocolVersion}`);
    }
    const mapAt = ktGen.indexOf("val ENDPOINT_PATHS");
    const mapText = mapAt >= 0 ? ktGen.slice(mapAt) : "";
    const genPaths = new Map([...mapText.matchAll(/"([a-z0-9-]+)" to "([^"]+)"/g)].map((m) => [m[1], m[2]]));
    for (const e of contract) {
      if (genPaths.get(e.id) !== e.path) {
        generatedFails.push(
          `android 生成物 ENDPOINT_PATHS 缺/错端点 ${e.id}（契约 ${e.path}；生成物 ${JSON.stringify(genPaths.get(e.id) ?? null)}）`,
        );
      }
    }
    for (const id of genPaths.keys()) {
      if (!contract.some((e) => e.id === id)) generatedFails.push(`android 生成物 ENDPOINT_PATHS 多出契约没有的端点 ${id}`);
    }
    if (schemaLib) generatedFails.push(...androidFieldSchemaFails(ktGen, schemaLib, schemaLib.schemaEntries(contractDoc)));
  }
}
if (!schemaLib) {
  const hasSchema =
    events.some((e) => e?.fields !== undefined) || contract.some((e) => e?.request !== undefined || e?.response !== undefined);
  if (hasSchema) generatedFails.push(`契约带字段 schema 但缺 ${SCHEMA_MODULE}（字段 schema 校验无从执行）`);
} else {
  generatedFails.push(...schemaLib.validateContractSchema(contractDoc));
}
// 事件作用域（client-audit 04 E2）：契约 scope ↔ 服务端全局广播/会话 emit/两条 SSE 边界帧落点对照。
generatedFails.push(...checkEventScopes({ events, srcFiles }));
// 会话窄令牌（client-audit 04 E6）：契约 sessionToken ↔ src/session-token.mjs 的 SESSION_TOKEN_ROUTES 白名单对照。
{
  // D22 Phase 3 / D23 Q4：POST /v1/sessions/:id/command 暂维持 sessionToken:false（不放宽、不新增能力权限清单）。
  const sessionCommandEndpoint = contract.find((e) => e.id === "session-command");
  if (!sessionCommandEndpoint || sessionCommandEndpoint.sessionToken !== false) {
    generatedFails.push(
      `Q4 回归：session-command 必须维持 sessionToken:false（实际 ${JSON.stringify(sessionCommandEndpoint?.sessionToken ?? null)}）`,
    );
  }
  const sessionTokenSrc = path.join(HUB, "src/session-token.mjs");
  if (!fs.existsSync(sessionTokenSrc)) {
    generatedFails.push(`缺 src/session-token.mjs（sessionToken 契约无从对照会话窄令牌白名单）`);
  } else {
    const mod = await import(pathToFileURL(sessionTokenSrc).href);
    for (const e of contract) {
      const concrete = e.path.replace(/:[a-zA-Z][A-Za-z0-9_]*/g, "probe");
      const allowed = typeof mod.sessionTokenAllows === "function" ? mod.sessionTokenAllows(e.method, concrete) : null;
      if (allowed === null) {
        generatedFails.push(`src/session-token.mjs 缺 sessionTokenAllows（sessionToken 契约无从对照）`);
        break;
      }
      if (typeof e.sessionToken === "boolean" && e.sessionToken !== allowed) {
        generatedFails.push(
          `sessionToken 契约与 session-token.mjs 白名单不一致：${e.method} ${e.path}（契约 ${e.sessionToken}，实际 ${allowed}）`,
        );
      }
    }
  }
}
fails.push(...generatedFails);

const webConsumedCodes = new Set(webTexts.flatMap((t) => [...extractWebCodes(t)]));
const androidConsumedCodes = ktTexts.length ? new Set(ktTexts.flatMap((t) => [...extractAndroidCodes(t, androidConstMap)])) : null;
const wire = analyzeWire({
  events,
  errors,
  srcEvents,
  srcCodes,
  webEvents,
  androidEvents,
  webCodes: webConsumedCodes,
  androidCodes: androidConsumedCodes,
  docEvents: docMd ? extractDocEvents(docMd) : null,
  docCodes: docMd ? extractDocCodes(docMd) : null,
});
fails.push(...wire.fails);
warns.push(...wire.warns);

/** 源码里的数字字面量：`NAME = <digits>` 或 `NAME = Number(<env> || <digits>)`。 */
function literalOf(text, name) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m =
    text.match(new RegExp(`\\b${esc}\\b\\s*=\\s*Number\\([^)]*?\\|\\|\\s*(\\d[\\d_]*)\\b`)) ??
    text.match(new RegExp(`\\b${esc}\\b\\s*=\\s*(\\d[\\d_]*)\\b`));
  return m ? Number(m[1].replace(/_/g, "")) : null;
}

/** `NAME = CONNECTION.xxx`：从契约常量派生也合法（`CONNECTION` 本身由 runtime 对照钉死）。 */
function derivedFromConnection(text, name, ref) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${esc}\\b\\s*=\\s*[^;\\n]*CONNECTION\\.${ref}\\b`).test(text);
}

/**
 * 连接层契约（`decouple-r2` C-CONN）：契约 `connection.stream` ↔ 服务端副本常量。
 *
 * 只核本仓能看见的面：运行时 `CONNECTION`、《config.mjs》心跳默认值、两个 session 的`RING_MAX`、
 * web **已存在**的静默阈值、`gap` 事件、`docs/PROTOCOL.md` 的「## 连接」节。web/android 三端常量对照
 * 统一在 suite 级 `docs/archive/decouple-r2/check-conn.mjs`（单仓门看不到另一仓的落盘节奏，在这里核会误红）。
 */
function checkConnection({ connection, serverConn, configText, sessionFiles, webTexts: webFileTexts, docMd, events }) {
  if (!connection || typeof connection !== "object") {
    return ["契约缺顶层 connection 段（C-CONN：SSE 连接语义的唯一真源）"];
  }
  const stream = connection.stream ?? {};
  const heartbeat = stream.heartbeat ?? {};
  const replay = stream.replay ?? {};
  if (!stream.heartbeat || !stream.replay || !stream.reconnect) {
    return ["契约 connection.stream 缺 heartbeat/replay/reconnect（C-CONN）"];
  }
  const fails = [];
  if (!serverConn) {
    fails.push("src/protocol.mjs 没有导出 CONNECTION（服务端连接常量失去单一真源）");
  } else {
    for (const [key, want] of [
      ["heartbeatMs", heartbeat.intervalMs],
      ["silenceMs", heartbeat.silenceMs],
      ["ringMax", replay.ringMax],
    ]) {
      if (serverConn[key] !== want) {
        fails.push(`src/protocol.mjs CONNECTION.${key} = ${JSON.stringify(serverConn[key])}，契约 ${JSON.stringify(want)}`);
      }
    }
    if (JSON.stringify(serverConn.reconnect) !== JSON.stringify(stream.reconnect)) {
      fails.push(`src/protocol.mjs CONNECTION.reconnect = ${JSON.stringify(serverConn.reconnect)}，契约 ${JSON.stringify(stream.reconnect)}`);
    }
  }
  const hb = literalOf(configText ?? "", "HEARTBEAT_MS");
  if (!(hb === heartbeat.intervalMs || (hb === null && derivedFromConnection(configText ?? "", "HEARTBEAT_MS", "heartbeatMs")))) {
    fails.push(`src/config.mjs HEARTBEAT_MS 默认值 = ${hb}，契约 heartbeat.intervalMs = ${heartbeat.intervalMs}`);
  }
  for (const [file, text] of sessionFiles) {
    if (text === null) {
      fails.push(`缺 ${file}（无法核对 RING_MAX）`);
      continue;
    }
    const v = literalOf(text, "RING_MAX");
    if (!(v === replay.ringMax || (v === null && derivedFromConnection(text, "RING_MAX", "ringMax")))) {
      fails.push(`${file} RING_MAX = ${v}，契约 replay.ringMax = ${replay.ringMax}（或引用 CONNECTION.ringMax）`);
    }
  }
  const webSilenceText = (webFileTexts ?? []).join("\n");
  const silence = literalOf(webSilenceText, "FRAME_SILENCE_MS");
  if (silence === null) {
    // 派生写法也必须真的指向契约字段（decouple-r3 A2/W2：客户端从生成物取常量）
    if (!derivedFromConnection(webSilenceText, "FRAME_SILENCE_MS", "silenceMs")) {
      fails.push("web FRAME_SILENCE_MS 既不是契约字面量，也没有派生自 CONNECTION.silenceMs");
    }
  } else if (silence !== heartbeat.silenceMs) {
    fails.push(`web FRAME_SILENCE_MS = ${silence}，契约 heartbeat.silenceMs = ${heartbeat.silenceMs}`);
  }
  if (!(events ?? []).some((e) => e?.type === replay.gapFrame)) {
    fails.push(`契约 events[] 缺 ${JSON.stringify(replay.gapFrame)} 事件（connection.stream.replay.gapFrame）`);
  }
  if (!docMd) fails.push("缺 docs/PROTOCOL.md（连接语义必须有散文入口）");
  else if (!/^##\s+连接/m.test(docMd)) fails.push("docs/PROTOCOL.md 缺「## 连接」一节（C-CONN 语义的散文入口）");
  return fails;
}

/**
 * 协议语义门（client-audit 04 E7/E8/E9/E4/E5）：能力协商、通用错误封装、幂等键、全局流轻量游标。
 * 只核本仓能看见的面：契约 ↔ 服务端副本常量 ↔ 服务端源码锚点 ↔ 文档。
 */
function checkProtocolSemantics({ contractDoc, healthEndpoint, events, serverCapabilities, serverErrorEnvelope, serverSrcText, docMd }) {
  const fails = [];
  const connection = contractDoc.connection ?? {};

  // --- E7 能力协商 ---
  const neg = connection.negotiation ?? {};
  if (neg.capabilitiesField !== "capabilities") {
    fails.push(`connection.negotiation.capabilitiesField = ${JSON.stringify(neg.capabilitiesField)}，应为 "capabilities"`);
  }
  const caps = neg.capabilities;
  if (!Array.isArray(caps) || caps.length === 0 || !caps.every((c) => typeof c === "string" && c.length > 0)) {
    fails.push(`connection.negotiation.capabilities 必须是非空字符串数组：${JSON.stringify(caps)}`);
  } else if (!Array.isArray(serverCapabilities)) {
    fails.push("src/protocol.mjs 缺导出 PROTOCOL_CAPABILITIES（能力协商清单失去服务端副本）");
  } else if (JSON.stringify(serverCapabilities) !== JSON.stringify(caps)) {
    fails.push(
      `capabilities 契约与 src/protocol.mjs 不一致（契约 ${JSON.stringify(caps)}，源码 ${JSON.stringify(serverCapabilities)}）`,
    );
  }
  const capField = healthEndpoint?.response?.fields?.find((f) => f?.name === neg.capabilitiesField);
  if (!capField) {
    fails.push(`端点 health.response.fields 缺 ${neg.capabilitiesField}（connection.negotiation.capabilitiesField）`);
  } else if (capField.type !== "array" || capField.items?.type !== "string") {
    fails.push(`端点 health.response.fields.${neg.capabilitiesField} 必须是 string[]（现在是 ${JSON.stringify(capField.type)}/${JSON.stringify(capField.items?.type)}）`);
  }
  if (neg.field !== "protocolVersion") {
    fails.push(`connection.negotiation.field = ${JSON.stringify(neg.field)}，应为 "protocolVersion"`);
  }

  // --- E5 Last-Event-ID 头进契约且服务端真读 ---
  if (connection.stream?.resume?.header !== "last-event-id") {
    fails.push(`connection.stream.resume.header = ${JSON.stringify(connection.stream?.resume?.header)}，应为 "last-event-id"`);
  }
  if (!/req\.headers\["last-event-id"\]/.test(serverSrcText ?? "")) {
    fails.push("server.mjs 未读取 last-event-id 请求头（connection.stream.resume.header 失去实现）");
  }

  // --- E4 全局流轻量游标（replay:false + sessionsDigest 边界字段） ---
  const gs = connection.globalStream;
  if (!gs || typeof gs !== "object") {
    fails.push("契约 connection 缺 globalStream（全局 SSE 语义没有单一真源）");
  } else {
    if (gs.endpointId !== "global-events") fails.push(`connection.globalStream.endpointId = ${JSON.stringify(gs.endpointId)}，应为 "global-events"`);
    if (!contractDoc.endpoints?.some((e) => e.id === gs.endpointId)) {
      fails.push(`connection.globalStream.endpointId ${JSON.stringify(gs.endpointId)} 不在契约 endpoints[] 里`);
    }
    if (gs.replay !== false) fails.push(`connection.globalStream.replay 必须是 false（全局流无回放）：${JSON.stringify(gs.replay)}`);
    if (gs.seq !== false) fails.push(`connection.globalStream.seq 必须是 false（全局流无 seq）：${JSON.stringify(gs.seq)}`);
    if (typeof gs.cursorField !== "string" || !gs.cursorField) {
      fails.push(`connection.globalStream.cursorField 必须是非空字符串：${JSON.stringify(gs.cursorField)}`);
    } else {
      const liveEvent = (events ?? []).find((e) => e.type === gs.boundaryFrame);
      if (!liveEvent) fails.push(`connection.globalStream.boundaryFrame ${JSON.stringify(gs.boundaryFrame)} 不在契约 events[] 里`);
      else if (!Array.isArray(liveEvent.fields) || !liveEvent.fields.some((f) => f?.name === gs.cursorField)) {
        fails.push(`connection.globalStream.cursorField ${JSON.stringify(gs.cursorField)} 未在 ${gs.boundaryFrame} 事件 fields 里声明`);
      }
      if (!(serverSrcText ?? "").includes(gs.cursorField)) {
        fails.push(`server.mjs 未使用全局流游标字段 ${JSON.stringify(gs.cursorField)}（cursorField 失去实现）`);
      }
    }
  }

  // --- E8 通用错误封装（errorEnvelope ↔ 服务端 ERROR_ENVELOPE ↔ catch 接线） ---
  const ee = contractDoc.errorEnvelope;
  if (!ee || typeof ee !== "object") {
    fails.push("契约缺顶层 errorEnvelope（通用错误封装 retryable/retryAfterMs 没有机读 schema）");
  } else {
    if (ee.wrapper !== "error") fails.push(`errorEnvelope.wrapper = ${JSON.stringify(ee.wrapper)}，应为 "error"`);
    const names = new Set((Array.isArray(ee.fields) ? ee.fields : []).map((f) => f?.name));
    for (const required of ["code", "message", "hint", "data", "retryable", "retryAfterMs"]) {
      if (!names.has(required)) fails.push(`errorEnvelope.fields 缺 ${required} 字段声明`);
    }
    const retry = ee.retry ?? {};
    if (!serverErrorEnvelope || typeof serverErrorEnvelope !== "object") {
      fails.push("src/protocol.mjs 缺导出 ERROR_ENVELOPE（错误封装重试语义失去服务端副本）");
    } else {
      if (retry.defaultRetryAfterMs !== serverErrorEnvelope.defaultRetryAfterMs) {
        fails.push(`errorEnvelope.retry.defaultRetryAfterMs = ${JSON.stringify(retry.defaultRetryAfterMs)}，源码 ${JSON.stringify(serverErrorEnvelope.defaultRetryAfterMs)}`);
      }
      if (retry.header !== serverErrorEnvelope.header) {
        fails.push(`errorEnvelope.retry.header = ${JSON.stringify(retry.header)}，源码 ${JSON.stringify(serverErrorEnvelope.header)}`);
      }
      if (JSON.stringify(retry.retryableStatuses) !== JSON.stringify(serverErrorEnvelope.retryableStatuses)) {
        fails.push(`errorEnvelope.retry.retryableStatuses = ${JSON.stringify(retry.retryableStatuses)}，源码 ${JSON.stringify(serverErrorEnvelope.retryableStatuses)}`);
      }
    }
    if (retry.retryableField !== "retryable" || retry.retryAfterField !== "retryAfterMs") {
      fails.push(`errorEnvelope.retry 字段名应为 retryable/retryAfterMs：${JSON.stringify({ retryableField: retry.retryableField, retryAfterField: retry.retryAfterField })}`);
    }
  }
  if (!/errorEnvelopeExtra\(status,\s*\{\s*retryAfterMs:\s*err\.retryAfterMs\s*\}\)/.test(serverSrcText ?? "")) {
    fails.push("server.mjs 的错误响应 catch 未统一接 errorEnvelopeExtra（E8 通用 retryable/retryAfterMs 未接线）");
  }

  // --- E9 幂等键进契约 ---
  for (const [id, field] of [["sessions-create", "clientRequestId"], ["session-prompt", "clientMessageId"]]) {
    const ep = contractDoc.endpoints?.find((e) => e.id === id);
    const has = Array.isArray(ep?.request?.fields) && ep.request.fields.some((f) => f?.name === field);
    if (!has) fails.push(`${id}.request.fields 缺 ${field}（幂等键契约未冻结）`);
  }

  // --- 文档入口 ---
  if (docMd && !/Retry-After/i.test(docMd)) {
    fails.push("docs/PROTOCOL.md 未记录通用 retryable/retryAfterMs + Retry-After 口径");
  }
  return fails;
}


// ---------- 2f) 字段 schema 防漂移（client-audit 04 E1 二期） ----------
// 已声明 response.fields 的端点：服务端真实响应键必须是 schema 的子集（多一个键即红）。
// 已声明 request.fields 的端点：web/android 客户端字面发送的键必须是 schema 的子集。
// 来源：可无副作用 import 的纯函数直接运行时取样；未导出的路由/构造函数用「源码对象字面量包含锚点」
// 抽取顶层键（真实源码文本，不是手抄期望）。锚点缺失 = FAIL（迫使源码形状变化时同步契约）。
const SCHEMA_WITNESSES_SOURCE = Object.freeze([
  { id: "session-detail", file: "server.mjs", needle: "session: live ? live.snapshot() : null", path: "" },
  { id: "session-detail", file: "server.mjs", needle: "alive: true, mode: plan.mode", path: "viewer", label: "viewer" },
  { id: "session-detail", file: "pi-session.mjs", needle: "extensions: this.extensionsSnapshot(),", path: "session", label: "live snapshot" },
  { id: "session-detail", file: "attached-session.mjs", needle: "ownerPid: this.owner?.pid ?? null,", path: "session", label: "attached snapshot" },
  { id: "session-fork", file: "server.mjs", needle: "cancelled: false, anchor, text:", path: "", label: "fork ok" },
  { id: "session-fork", file: "server.mjs", needle: "cancelled: true };", path: "", label: "fork cancelled" },
  { id: "session-export", file: "server.mjs", needle: "path: exported, size: stat.size", path: "" },
  { id: "session-inactive", file: "server.mjs", needle: "ok: true, id: sessionId, inactive: body.inactive, stopped", path: "" },
  { id: "workspaces-inactive", file: "server.mjs", needle: "path: normalizedPath,\n          inactive: body.inactive,", path: "" },
  { id: "session-command", file: "server.mjs", needle: "command: ext.name,", path: "", label: "extension command branch" },
  { id: "session-thinking-get", file: "server.mjs", needle: "levels: levels?.levels ?? [\"off\", \"low\", \"medium\", \"high\"],", path: "" },
  { id: "session-lease", file: "server.mjs", needle: "ok: true, live: false, status: null", path: "", label: "not live" },
  { id: "session-lease", file: "server.mjs", needle: "ok: true, live: true, status: session.state?.status ?? null", path: "", label: "live" },
  { id: "extensions", file: "server.mjs", needle: "source: process.env.PI_HUB_EXTENSIONS === undefined ? \"default\" : \"env\",", path: "" },
  { id: "extensions", file: "server.mjs", needle: "ok: false, error: \"not a file\"", path: "extensions[]", label: "extension item error" },
  { id: "extensions", file: "server.mjs", needle: "path: p, ok: true", path: "extensions[]", label: "extension item ok" },
  { id: "plugins", file: "server.mjs", needle: "hub: { loaded: describe.extensions, extras: describe.extras, source: describe.source },", path: "" },
  { id: "plugins", file: "server.mjs", needle: "settingsPackages: settings.list,", path: "host", label: "host" },
  { id: "plugins", file: "server.mjs", needle: "loaded: describe.extensions,", path: "hub", label: "hub" },
  { id: "plugins", file: "server.mjs", needle: "mcpServers: Object.keys(mcp?.mcpServers ?? {}).length,", path: "host.counts", label: "counts" },
  { id: "plugins", file: "server.mjs", needle: "id: \"slash-commands\"", path: "clientIntegrationPoints[]", label: "client integration point" },
]);

function jsObjectRanges(text) {
  const ranges = [];
  const stack = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === "/" && text[i + 1] === "/") {
      const j = text.indexOf("\n", i + 2);
      i = j < 0 ? n : j + 1;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const j = text.indexOf("*/", i + 2);
      i = j < 0 ? n : j + 2;
      continue;
    }
    if (c === "'" || c === '"') {
      const q = c;
      i++;
      while (i < n) {
        if (text[i] === "\\") { i += 2; continue; }
        if (text[i] === q) { i++; break; }
        i++;
      }
      continue;
    }
    if (c === "`") {
      i++;
      let tplDepth = 0;
      while (i < n) {
        if (text[i] === "\\") { i += 2; continue; }
        if (text[i] === "$" && text[i + 1] === "{") { tplDepth++; i += 2; continue; }
        if (text[i] === "}" && tplDepth > 0) { tplDepth--; i++; continue; }
        if (text[i] === "`" && tplDepth === 0) { i++; break; }
        i++;
      }
      continue;
    }
    if (c === "/") {
      let j = i - 1;
      while (j >= 0 && /\s/.test(text[j])) j--;
      const prev = j >= 0 ? text[j] : "";
      if (j < 0 || "=(:,![&|?{};".includes(prev)) {
        i++;
        let inClass = false;
        while (i < n) {
          if (text[i] === "\\") { i += 2; continue; }
          if (text[i] === "[") { inClass = true; i++; continue; }
          if (text[i] === "]") { inClass = false; i++; continue; }
          if (text[i] === "/" && !inClass) { i++; break; }
          if (text[i] === "\n") break;
          i++;
        }
        continue;
      }
    }
    if (c === "{") stack.push(i);
    else if (c === "}") {
      const open = stack.pop();
      if (open !== undefined) ranges.push({ open, close: i });
    }
    i++;
  }
  return ranges;
}

function jsObjectKeysFromRange(text, open, close) {
  const keys = [];
  const flush = (a, b) => {
    const seg = text.slice(a, b).trim();
    if (!seg || seg.startsWith("...")) return;
    if (seg[0] === '"' || seg[0] === "'") {
      const q = seg[0];
      let k = 1;
      let out = "";
      while (k < seg.length) {
        if (seg[k] === "\\") { out += seg[k + 1] ?? ""; k += 2; continue; }
        if (seg[k] === q) break;
        out += seg[k];
        k++;
      }
      if (out) keys.push(out);
      return;
    }
    const m = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(seg);
    if (m) keys.push(m[0]);
  };
  let segStart = open + 1;
  let i = open + 1;
  let depth = 0;
  while (i < close) {
    const c = text[i];
    if (c === "/" && text[i + 1] === "/") {
      const j = text.indexOf("\n", i + 2);
      i = j < 0 ? close : j + 1;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const j = text.indexOf("*/", i + 2);
      i = j < 0 ? close : j + 2;
      continue;
    }
    if (c === "'" || c === '"') {
      i++;
      while (i < close) {
        if (text[i] === "\\") { i += 2; continue; }
        if (text[i] === c) { i++; break; }
        i++;
      }
      continue;
    }
    if (c === "`") {
      i++;
      let tplDepth = 0;
      while (i < close) {
        if (text[i] === "\\") { i += 2; continue; }
        if (text[i] === "$" && text[i + 1] === "{") { tplDepth++; i += 2; continue; }
        if (text[i] === "}" && tplDepth > 0) { tplDepth--; i++; continue; }
        if (text[i] === "`" && tplDepth === 0) { i++; break; }
        i++;
      }
      continue;
    }
    if (c === "/") {
      let j = i - 1;
      while (j >= open && /\s/.test(text[j])) j--;
      const prev = j >= open ? text[j] : "";
      if (j < open || "=(:,![&|?{};".includes(prev)) {
        i++;
        let inClass = false;
        while (i < close) {
          if (text[i] === "\\") { i += 2; continue; }
          if (text[i] === "[") { inClass = true; i++; continue; }
          if (text[i] === "]") { inClass = false; i++; continue; }
          if (text[i] === "/" && !inClass) { i++; break; }
          if (text[i] === "\n") break;
          i++;
        }
        continue;
      }
    }
    if (c === "{" || c === "[" || c === "(") depth++;
    else if (c === "}" || c === "]" || c === ")") depth--;
    else if (c === "," && depth === 0) {
      flush(segStart, i);
      segStart = i + 1;
    }
    i++;
  }
  flush(segStart, close);
  return keys;
}

function sourceTextCache(HUB) {
  const cache = new Map();
  return (file) => {
    if (!cache.has(file)) {
      const p = path.join(HUB, "src", file);
      cache.set(file, fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null);
    }
    return cache.get(file);
  };
}

function objectKeysAtNeedle(text, needle, occurrence = 0) {
  let idx = -1;
  let from = 0;
  for (let k = 0; k <= occurrence; k++) {
    idx = text.indexOf(needle, from);
    if (idx < 0) return null;
    from = idx + 1;
  }
  const ranges = jsObjectRanges(text);
  const hit = ranges.filter((r) => r.open < idx && idx < r.close).sort((a, b) => b.open - a.open)[0];
  if (!hit) return null;
  return jsObjectKeysFromRange(text, hit.open, hit.close);
}

function resolveFieldListAtPath(respFields, fieldPath) {
  let fields = respFields ?? [];
  for (const seg of String(fieldPath || "").split(".").filter(Boolean)) {
    const isArray = seg.endsWith("[]");
    const name = isArray ? seg.slice(0, -2) : seg;
    const field = (fields ?? []).find((f) => f?.name === name);
    if (!field) return null;
    fields = isArray ? field.items?.fields : field.fields;
    if (!Array.isArray(fields)) return null;
  }
  return fields;
}

function collectUndeclaredKeys(fields, value, where, problems) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const byName = new Map((fields ?? []).map((f) => [f.name, f]));
  for (const k of Object.keys(value)) {
    if (!byName.has(k)) {
      problems.push(`${where}.${k}：服务端真实响应键未在契约 schema 声明`);
    }
  }
  for (const [k, f] of byName) {
    if (!Object.prototype.hasOwnProperty.call(value, k)) continue;
    const v = value[k];
    if (v === null || v === undefined) continue;
    if (Array.isArray(v) && Array.isArray(f.items?.fields)) {
      v.forEach((item, i) => collectUndeclaredKeys(f.items.fields, item, `${where}.${k}[${i}]`, problems));
    } else if (v && typeof v === "object" && !Array.isArray(v) && Array.isArray(f.fields)) {
      collectUndeclaredKeys(f.fields, v, `${where}.${k}`, problems);
    }
  }
}

async function runtimeSchemaWitnesses(HUB) {
  const samples = [];
  const add = (id, label, value) => samples.push({ id, label, value });
  const importSrc = (file) => import(pathToFileURL(path.join(HUB, "src", file)).href);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "check-protocol-witness-"));
  try {
    // session-marks：真实 buildMarks
    {
      const idx = await importSrc("sessions-index.mjs");
      const messages = [
        { role: "user", entryId: "u1", text: "第一条用户消息" },
        { role: "assistant", entryId: "a2", text: "答复正文" },
        { role: "assistant", entryId: "a3", text: "   " },
      ];
      const marks = idx.buildMarks(messages);
      add("session-marks", "non-empty", { sessionId: "s1", total: marks.length, truncated: false, marks });
      add("session-marks", "empty", { sessionId: "s1", total: 0, truncated: false, marks: [] });
    }
    // session-command：真实 runNativeCommand 各分支
    {
      const native = await importSrc("native-commands.mjs");
      const snap = {
        id: "s1",
        cwd: "/home/u/proj",
        name: "n",
        firstUserText: "hello",
        model: null,
        status: "idle",
        ready: true,
        isStreaming: false,
        isCompacting: false,
        sessionFile: "/tmp/s1.jsonl",
        pid: 123,
        startedAt: "2026-12-17T09:00:00.000Z",
        lastActivity: "2026-12-17T10:00:00.000Z",
        extensions: { requested: null, mode: "all", hubExtensions: true, controllable: true },
      };
      const stats = {
        userMessages: 1,
        assistantMessages: 1,
        toolCalls: 0,
        toolResults: 0,
        totalMessages: 2,
        tokens: null,
        cost: 0,
        contextUsage: null,
        tokensPerSecond: null,
        cacheHitRate: null,
      };
      const session = {
        async command(cmd) {
          switch (cmd) {
            case "get_state":
              return {
                sessionId: "s1",
                cwd: snap.cwd,
                sessionName: "n",
                model: { id: "m1", provider: "p" },
                thinkingLevel: "medium",
                sessionFile: snap.sessionFile,
                status: "idle",
                isStreaming: false,
                isCompacting: false,
              };
            case "get_available_models":
              return { models: [{ id: "m1", provider: "p" }] };
            case "get_available_thinking_levels":
              return { levels: ["off", "low", "medium", "high"] };
            case "set_model":
              return { id: "m1", provider: "p" };
            case "compact":
              return { tokensBefore: 100, estimatedTokensAfter: 20 };
            case "get_last_assistant_text":
              return { text: "最后回答" };
            case "clear_queue":
              return { steering: ["a"], followUp: [] };
            case "prompt":
              return { disposition: "handled" };
            default:
              return {};
          }
        },
      };
      const hooks = {
        fork: async (payload) => (payload.clone ? { cancelled: false, session: snap } : { cancelled: false, session: snap, text: "user text" }),
        export: async () => ({ path: "/tmp/export.html", size: 42 }),
        stats: async () => stats,
        tree: async () => ({
          entryId: "u1",
          text: "回滚文本",
          leafId: "l1",
          landing: "before",
          unchanged: false,
          warnings: ["dangling_tool_call"],
          message: "ok",
        }),
      };
      for (const text of [
        "/help",
        "/model",
        "/model p/m1",
        "/thinking",
        "/thinking high",
        "/name",
        "/name 新名字",
        "/compact",
        "/copy",
        "/session",
        "/clear",
        "/abort",
        "/export",
        "/fork u1",
        "/clone",
        "/tree u1",
      ]) {
        const result = await native.runNativeCommand({ session, text, hooks });
        add("session-command", text, result);
      }
    }
    // pi-model-config get / gateway-put：真实读写函数（临时 agentDir）
    {
      const cfg = await importSrc("pi-config.mjs");
      const agentDir = path.join(tmpRoot, "agent");
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "deepseek", defaultModel: "deepseek-chat" }));
      fs.writeFileSync(
        path.join(agentDir, "models.json"),
        JSON.stringify({
          providers: {
            deepseek: {
              baseUrl: "https://api.deepseek.com/v1",
              api: "openai-completions",
              models: [{ id: "deepseek-chat" }],
            },
          },
        }),
      );
      const summary = cfg.readPiModelConfig({ agentDir, env: {} });
      add("pi-model-config-get", "read", summary);
      const written = cfg.writePiGateway({
        agentDir,
        rev: summary.rev,
        provider: "deepseek",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-test-fixture",
        api: "openai-completions",
        models: [{ id: "deepseek-chat" }],
        env: {},
      });
      add("pi-model-config-gateway-put", "write", { ok: true, ...written.summary, changed: written.changed });
    }
    // reach：真实 reachPlan + 路由级追加字段
    {
      const reach = await importSrc("reach.mjs");
      const interfaces = {
        eth0: [{ family: "IPv4", address: "192.168.1.10", internal: false }],
        tailscale0: [{ family: "IPv4", address: "100.64.1.2", internal: false }],
      };
      const classified = reach.classifyInterfaces(interfaces);
      const plan = reach.reachPlan({ host: "127.0.0.1", port: 6768, interfaces: classified, scheme: "http", publicEntry: null });
      add("reach", "loopback-only", { ...plan, port: 6768, host: "127.0.0.1", firstRun: true });
      const publicEntry = { url: "https://demo.example.ts.net", mode: "tailscale", source: "env", funnelOn: false };
      const plan2 = reach.reachPlan({ host: "0.0.0.0", port: 6768, interfaces: classified, scheme: "https", publicEntry });
      add("reach", "public-entry", { ...plan2, port: 6768, host: "0.0.0.0", firstRun: false });
    }
    // update-check：真实 UpdateChecker（注入假上游，无网络）
    {
      const updates = await importSrc("update-check.mjs");
      const checker = new updates.UpdateChecker({
        fetchJson: async () => ({ tag_name: "v9.9.9", name: "v9.9.9", body: "## v9.9.9 — 2026-12-18\n- note\n" }),
        changelogText: "## v9.9.9 — 2026-12-18\n- note\n",
      });
      add("update-check", "success", await checker.get({ androidCurrent: "1.2.3" }));
      const errChecker = new updates.UpdateChecker({
        fetchJson: async () => {
          throw new Error("offline");
        },
        changelogText: "",
      });
      add("update-check", "upstream-error", await errChecker.get({ androidCurrent: null }));
    }
    // usage：真实 usageToday
    {
      const usage = await importSrc("usage.mjs");
      add("usage", "empty", usage.usageToday({ rows: [], sinceMs: Date.UTC(2026, 11, 17), nowMs: Date.UTC(2026, 11, 17, 12) }));
    }
    // devices-revoke：真实 publicDevice 投影
    {
      const pairing = await importSrc("pairing.mjs");
      const device = pairing.publicDevice({
        id: "dev-1",
        name: "华为 ELS-AN00",
        platform: "android",
        createdAt: "2026-12-16T09:00:00.000Z",
        lastSeenAt: "2026-12-17T10:00:00.000Z",
        revoked: true,
        fingerprint: "a1b2c3d4e5f6070899",
      });
      add("devices-revoke", "revoked", { ok: true, device });
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  return samples;
}

function clientRequestKeysFound({ ep, webTexts, androidText, webRanges, androidRanges }) {
  const found = [];
  const queryRe = /[?&]([A-Za-z_][A-Za-z0-9_]*)=/g;
  // web：endpointPath("<id>" 附近的 body 对象字面量 + 查询参数
  {
    const needle = `endpointPath("${ep.id}"`;
    for (const text of webTexts ?? []) {
      let from = 0;
      while (true) {
        const idx = text.indexOf(needle, from);
        if (idx < 0) break;
        from = idx + needle.length;
        let end = Math.min(text.length, idx + 500);
        const next = text.indexOf("endpointPath(", from);
        if (next >= 0 && next < end) end = next;
        const win = text.slice(idx, end);
        for (const m of win.matchAll(/body\s*:\s*(?:JSON\.stringify\(\s*)?\{/g)) {
          const brace = win.indexOf("{", m.index);
          const open = idx + brace;
          const ranges = webRanges.get(text) ?? [];
          const hit = ranges.find((r) => r.open === open);
          if (hit) {
            for (const k of jsObjectKeysFromRange(text, hit.open, hit.close)) found.push({ key: k, where: "web body" });
          }
        }
        for (const m of win.matchAll(queryRe)) found.push({ key: m[1], where: "web query" });
      }
    }
  }
  // android：所在函数的 JSONObject().put("k")/查询参数（按函数体切块，避免溢出到下一个端点）
  if (androidText) {
    const needle = `ProtocolPaths.path("${ep.id}"`;
    const fnHeads = ["    fun ", "    private fun ", "    suspend fun ", "    internal fun ", "    private suspend fun ", "    override fun "];
    const nextFnStarts = ["\n    fun ", "\n    private fun ", "\n    suspend fun ", "\n    internal fun ", "\n    private suspend fun ", "\n    override fun ", "\n    /**"];
    let from = 0;
    while (true) {
      const idx = androidText.indexOf(needle, from);
      if (idx < 0) break;
      from = idx + needle.length;
      let fnStart = -1;
      for (const head of fnHeads) {
        const j = androidText.lastIndexOf(head, idx);
        if (j > fnStart) fnStart = j;
      }
      let nextFn = androidText.length;
      for (const head of nextFnStarts) {
        const j = androidText.indexOf(head, idx);
        if (j >= 0) nextFn = Math.min(nextFn, j + 1);
      }
      const start = fnStart >= 0 ? fnStart : idx;
      const end = Math.min(nextFn, start + 2500);
      const win = androidText.slice(start, Math.max(end, idx + needle.length));
      for (const m of win.matchAll(/\.put\(\s*"([A-Za-z_][A-Za-z0-9_]*)"/g)) found.push({ key: m[1], where: "android body" });
      for (const m of win.matchAll(queryRe)) found.push({ key: m[1], where: "android query" });
      for (const m of win.matchAll(/add\(\s*"([A-Za-z_][A-Za-z0-9_]*)=/g)) found.push({ key: m[1], where: "android query" });
    }
  }
  return found;
}

async function checkSchemaWitnesses({ contractDoc, HUB, webTexts, androidText }) {
  const fails = [];
  const endpoints = contractDoc.endpoints ?? [];
  const runtimeSamples = await runtimeSchemaWitnesses(HUB);
  for (const sample of runtimeSamples) {
    const ep = endpoints.find((e) => e.id === sample.id);
    if (!ep) {
      fails.push(`schema witness ${sample.id}：契约已无该端点（删掉 witness 或补回端点）`);
      continue;
    }
    if (!Array.isArray(ep.response?.fields)) {
      fails.push(`schema witness ${sample.id}：契约未声明 response.fields，无法做响应键超集检查`);
      continue;
    }
    const problems = [];
    collectUndeclaredKeys(ep.response.fields, sample.value, `schema ${sample.id}.response(${sample.label})`, problems);
    fails.push(...problems);
  }
  const srcText = sourceTextCache(HUB);
  for (const w of SCHEMA_WITNESSES_SOURCE) {
    const ep = endpoints.find((e) => e.id === w.id);
    if (!ep) {
      fails.push(`schema witness ${w.id}：契约已无该端点（删掉 witness 或补回端点）`);
      continue;
    }
    if (!Array.isArray(ep.response?.fields)) {
      fails.push(`schema witness ${w.id}：契约未声明 response.fields，无法做响应键超集检查`);
      continue;
    }
    const text = srcText(w.file);
    if (text === null) {
      fails.push(`schema witness ${w.id}：缺服务端源码 src/${w.file}`);
      continue;
    }
    const keys = objectKeysAtNeedle(text, w.needle, w.occurrence ?? 0);
    if (!keys || keys.length === 0) {
      fails.push(`schema witness ${w.id}：源码锚点未命中 src/${w.file}（${JSON.stringify(w.needle)}）`);
      continue;
    }
    const fields = resolveFieldListAtPath(ep.response.fields, w.path);
    if (!fields) {
      fails.push(`schema witness ${w.id}：契约 response.fields 缺路径 ${JSON.stringify(w.path || "<root>")}`);
      continue;
    }
    const declared = new Set(fields.map((f) => f.name));
    for (const k of keys) {
      if (!declared.has(k)) {
        fails.push(
          `schema ${w.id}.response${w.path ? "." + w.path : ""}(${w.label ?? "source"})：服务端真实响应键 ${JSON.stringify(k)} 未在契约 schema 声明（src/${w.file}）`,
        );
      }
    }
  }
  // 请求侧：客户端字面发送键必须是 request.fields 子集（web 与 android 两端分别扫）
  const webRanges = new Map((webTexts ?? []).map((t) => [t, jsObjectRanges(t)]));
  const androidRanges = new Map();
  const collectDeclaredNames = (fields, out = new Set()) => {
    for (const f of fields ?? []) {
      if (f?.name) out.add(f.name);
      if (Array.isArray(f?.fields)) collectDeclaredNames(f.fields, out);
      if (Array.isArray(f?.items?.fields)) collectDeclaredNames(f.items.fields, out);
    }
    return out;
  };
  for (const ep of endpoints) {
    if (!Array.isArray(ep.request?.fields)) continue;
    const declared = collectDeclaredNames(ep.request.fields);
    const found = clientRequestKeysFound({ ep, webTexts, androidText, webRanges, androidRanges });
    for (const hit of found) {
      if (!declared.has(hit.key)) {
        fails.push(
          `schema ${ep.id}.request：客户端${hit.where}发送键 ${JSON.stringify(hit.key)} 未在契约 request.fields 声明`,
        );
      }
    }
  }
  return fails;
}

// 协议版本：契约顶层 `protocolVersion` 必须与服务端回给客户端的常量一致（protocol-r2）。
const protocolSrc = path.join(HUB, "src/protocol.mjs");
const declaredVersion = Number(
  (fs.existsSync(protocolSrc) ? fs.readFileSync(protocolSrc, "utf8").match(/PROTOCOL_VERSION\s*=\s*(\d+)/) : null)?.[1],
);
if (!Number.isInteger(declaredVersion)) fails.push("src/protocol.mjs 缺 PROTOCOL_VERSION（/v1/health 回给客户端的协议版本）");
else if (contractDoc.protocolVersion !== declaredVersion) {
  fails.push(`protocolVersion 不一致：契约 ${contractDoc.protocolVersion} / src/protocol.mjs ${declaredVersion}`);
}

// 连接层契约（decouple-r2 C-CONN）：运行时 import，不解析文本（导出形状本身也要对）。
const protocolMod = await import(pathToFileURL(protocolSrc).href).catch(() => null);
const serverConn = protocolMod?.CONNECTION ?? null;
// 会话正文搜索共享常量（契约 shared.sessionSearch ↔ src/session-search.mjs 的 SESSION_SEARCH 副本）。
{
  const searchSrc = path.join(HUB, "src/session-search.mjs");
  const searchMod = fs.existsSync(searchSrc) ? await import(pathToFileURL(searchSrc).href).catch(() => null) : null;
  const serverSearch = searchMod?.SESSION_SEARCH ?? null;
  const declaredSearch = contractDoc.shared?.sessionSearch ?? null;
  if (!serverSearch || typeof serverSearch !== "object") {
    fails.push("src/session-search.mjs 缺导出 SESSION_SEARCH（会话正文搜索共享常量失去服务端副本）");
  } else if (!declaredSearch || typeof declaredSearch !== "object") {
    fails.push("契约缺 shared.sessionSearch（会话正文搜索共享常量没有单一真源）");
  } else {
    const keys = new Set([...Object.keys(serverSearch), ...Object.keys(declaredSearch)]);
    for (const key of keys) {
      if (JSON.stringify(serverSearch[key]) !== JSON.stringify(declaredSearch[key])) {
        fails.push(
          `shared.sessionSearch.${key} 契约与 src/session-search.mjs SESSION_SEARCH 不一致（契约 ${JSON.stringify(declaredSearch[key])}，源码 ${JSON.stringify(serverSearch[key])}）`,
        );
      }
    }
  }
}
fails.push(
  ...checkConnection({
    connection: contractDoc.connection,
    serverConn,
    configText: fs.existsSync(path.join(HUB, "src/config.mjs")) ? fs.readFileSync(path.join(HUB, "src/config.mjs"), "utf8") : null,
    sessionFiles: ["pi-session.mjs", "attached-session.mjs"].map((f) => {
      const p = path.join(HUB, "src", f);
      return [`src/${f}`, fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null];
    }),
    webTexts,
    docMd,
    events,
  }),
);
fails.push(
  ...checkProtocolSemantics({
    contractDoc,
    healthEndpoint: contractDoc.endpoints?.find((e) => e.id === "health"),
    events,
    serverCapabilities: protocolMod?.PROTOCOL_CAPABILITIES ?? null,
    serverErrorEnvelope: protocolMod?.ERROR_ENVELOPE ?? null,
    serverSrcText: fs.existsSync(path.join(HUB, "src/server.mjs"))
      ? fs.readFileSync(path.join(HUB, "src/server.mjs"), "utf8")
      : null,
    docMd,
  }),
);
fails.push(
  ...(await checkSchemaWitnesses({
    contractDoc,
    HUB,
    webTexts,
    androidText: androidConsumerText(),
  })),
);
const both = contract.filter(
  (e) => (e.clients ?? []).includes("web") && (e.clients ?? []).includes("android"),
).length;

if (flag("--json")) {
  console.log(
    JSON.stringify(
      {
        ok: fails.length === 0,
        androidMissing,
        counts: {
          contract: contract.length,
          source: source.length,
          web: webPaths?.length ?? null,
          android: androidPaths?.length ?? null,
          both,
          events: events.length,
          srcEvents: srcEvents.size,
          webEvents: webEvents.size,
          androidEvents: androidEvents?.size ?? null,
          errors: errors.length,
          srcCodes: srcCodes.size,
          webCodes: webConsumedCodes.size,
          androidCodes: androidConsumedCodes?.size ?? null,
        },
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
  console.log(
    `[protocol] 事件 契约 ${events.length} / 服务端 ${srcEvents.size} / web ${webEvents.size} / android ${androidEvents?.size ?? "SKIP"}；` +
      `错误码 契约 ${errors.length} / 服务端 ${srcCodes.size} / web ${webConsumedCodes.size} / android ${androidConsumedCodes?.size ?? "SKIP"}`,
  );
  for (const w of warns) console.log(`[protocol] WARN ${w}`);
  for (const f of fails) console.log(`[protocol] FAIL ${f}`);
  if (strictSkip) {
    console.log(`[protocol] FAIL(--strict) android 侧缺席：${ANDROID_API} / ${ANDROID_DIR} 无 .kt ⇒ 退出码 77`);
  }
  console.log(`[protocol] ${fails.length ? "FAIL" : "PASS"}（FAIL=${fails.length} WARN=${warns.length}）`);
}
process.exit(fails.length ? 1 : strictSkip ? 77 : 0);
