// 同源网页（web/）的静态文件服务：白名单路由 + 路径穿越防护 + 内容哈希 ETag + br/gzip 协商。
// 只用 Node 内置模块；mime 表由本文件唯一持有（server.mjs 的 /v1/files 也从这里取）。
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

/** web/ 根目录（相对本文件定位，安装到 node_modules 后同样有效）。 */
export const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "web");

export const MIME_BY_EXT = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".zip": "application/zip",
};

export function mimeForFile(file) {
  return MIME_BY_EXT[path.extname(file).toLowerCase()] ?? "application/octet-stream";
}

/** HTML/JS 响应用的 CSP：无 CDN、无内联脚本（style 允许内联属性，UI 需要动态样式）。 */
export const CONTENT_SECURITY_POLICY =
  "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'";

/** 只暴露 SPA 需要的那几个名字；其余路径一律 404（不目录列举、不兜底 index）。 */
const EXACT_ROUTES = new Map([
  ["/", "index.html"],
  ["/index.html", "index.html"],
  ["/app.js", "app.js"],
  ["/markdown.js", "markdown.js"],
  ["/model.js", "model.js"],
  // 网页端的纯逻辑（贴底判定 / 草稿键）单独成模块，app.js import 它，node 单测也 import 它
  ["/compose.js", "compose.js"],
  ["/style.css", "style.css"],
  // 教程页（pi-hub web --tutorial 的网页版）：静态、免鉴权、不含令牌，可以直接发给手机看。
  ["/tutorial.html", "tutorial.html"],
  ["/manifest.webmanifest", "manifest.webmanifest"],
  ["/sw.js", "sw.js"],
]);

const ICON_ROUTE = /^\/icons\/[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * 路由名 → web/ 内的相对路径；不在白名单里返回 null。
 * 白名单本身已排除 `..` 与绝对路径，这里仍复核一次（防未来改表引入穿越）。
 */
export function resolveStaticPath(pathname, root = WEB_ROOT) {
  let rel = EXACT_ROUTES.get(pathname) ?? null;
  if (rel === null && ICON_ROUTE.test(pathname)) rel = pathname.slice(1);
  if (rel === null) return null;
  if (rel.includes("..") || path.isAbsolute(rel) || rel.includes("\0")) return null;
  return path.join(root, rel);
}

// ---------- 内容哈希 / 预压缩 / 版本注入 ----------

/** 参与压缩与 `vary` 协商的文本类扩展名；图片、PDF、zip 等二进制不压。 */
const TEXT_EXT = new Set([".html", ".htm", ".js", ".mjs", ".css", ".json", ".webmanifest", ".svg", ".md", ".txt"]);

/** 小文件压缩收益抵不过 CPU（还会让 content-length 变大），低于这个体积不压。 */
const MIN_COMPRESS_BYTES = 256;

/** ETag 取 sha256 前 16 位：强校验器，与体积/mtime 无关（大小不变的内容改动也能失效）。 */
const ETAG_HEX_LEN = 16;

/** URL 版本串取 sha256 前 10 位：够短能塞进首屏 HTML，40 bit 足够区分本仓的几十个文件。 */
const VERSION_HEX_LEN = 10;

/** index.html 里 `<!--__PRELOADS__-->` 的展开点：app.js 的三个静态 import 依赖。 */
const PRELOAD_MODULES = ["/markdown.js", "/compose.js", "/model.js"];
const PRELOAD_MARKER = "<!--__PRELOADS__-->";

/**
 * 已生成的静态资产，key 是 realpath：
 *   { stamp, refs, sig, body, hash, gz, br }
 * `stamp` = mtimeMs+size（源文件换了就重建）；`sig` = 被注入依赖的版本串（依赖换了也重建）。
 */
const ASSETS = new Map();

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

/** 给一个静态路由打上当前内容版本；文件不存在返回 null。 */
export function assetVersion(pathname) {
  const clean = String(pathname ?? "").split("?")[0];
  const file = resolveStaticPath(clean);
  if (!file) return null;
  let realRoot;
  let real;
  let stat;
  try {
    realRoot = fs.realpathSync(WEB_ROOT);
    real = fs.realpathSync(file);
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return null;
    stat = fs.statSync(real);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  return assetFor(real, stat).hash.slice(0, VERSION_HEX_LEN);
}

function versionedRef(pathname) {
  const v = assetVersion(pathname);
  return v ? `${pathname}?v=${v}` : pathname;
}

/** 需要宿主端注入 `?v=` 的引用清单；返回 null 表示这个文件不做注入。 */
function injectedRefs(real, text) {
  const base = path.basename(real);
  if (base === "app.js") {
    const imports = [...text.matchAll(/(?:from\s*"|import\(\s*")(\.\/[^"]+\.js)"/g)].map((m) => `/${m[1].slice(2)}`);
    return [...new Set(imports)];
  }
  if (path.extname(real).toLowerCase() === ".html") {
    const refs = [...text.matchAll(/(?:href|src)="(\/[^"?]+\.(?:css|js))"/g)].map((m) => m[1]);
    return [...new Set(text.includes(PRELOAD_MARKER) ? [...refs, ...PRELOAD_MODULES] : refs)];
  }
  return null;
}

function sigOf(refs) {
  return refs ? refs.map((r) => assetVersion(r) ?? "-").join(",") : "";
}

/** HTML 里的 `<link href="/x.css">` / `<script src="/x.js">` 补 `?v=`，并展开 modulepreload。 */
function stampHtml(src) {
  const stamped = src.replace(/(\b(?:href|src)=")(\/[^"?]+\.(?:css|js))"/g, (whole, lead, pathname) => {
    const v = assetVersion(pathname);
    return v ? `${lead}${pathname}?v=${v}"` : whole;
  });
  if (!stamped.includes(PRELOAD_MARKER)) return stamped;
  const preloads = PRELOAD_MODULES.map((p) => `<link rel="modulepreload" href="${versionedRef(p)}" />`).join("\n    ");
  return stamped.replace(PRELOAD_MARKER, preloads);
}

/** app.js 的静态 import 与动态 `import()` 也打版本串：依赖换了，app.js 的 ETag 也换。 */
function stampJsImports(src) {
  return src.replace(/((?:from\s*"|import\(\s*")(\.\/[^"?]+\.js))"/g, (whole, chunk, spec) => {
    const v = assetVersion(`/${spec.slice(2)}`);
    return v ? `${chunk}?v=${v}"` : whole;
  });
}

function buildAsset(real, stat) {
  const raw = fs.readFileSync(real);
  const refs = injectedRefs(real, raw.toString("utf8"));
  let body = raw;
  if (refs) {
    const text = path.basename(real) === "app.js" ? stampJsImports(raw.toString("utf8")) : stampHtml(raw.toString("utf8"));
    body = Buffer.from(text, "utf8");
  }
  const ext = path.extname(real).toLowerCase();
  const compressible = TEXT_EXT.has(ext) && body.length >= MIN_COMPRESS_BYTES;
  const entry = {
    stamp: `${stat.mtimeMs}|${stat.size}`,
    refs,
    sig: sigOf(refs),
    body,
    hash: sha256(body),
    gz: compressible ? zlib.gzipSync(body, { level: 9 }) : null,
    br: compressible ? zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }) : null,
  };
  ASSETS.set(real, entry);
  return entry;
}

function assetFor(real, stat) {
  const hit = ASSETS.get(real);
  // 缓存按 (realpath, mtimeMs, size) 失效；注入过的文件还要看依赖版本有没有变
  if (hit && hit.stamp === `${stat.mtimeMs}|${stat.size}` && (!hit.refs || hit.sig === sigOf(hit.refs))) return hit;
  return buildAsset(real, stat);
}

/** 协商编码：br 优先，gzip 兜底，非文本一律 identity。 */
function negotiateEncoding(headers, entry) {
  if (!entry.br || !entry.gz) return "identity";
  const ae = String(headers?.["accept-encoding"] ?? "").toLowerCase();
  if (/(?:^|[,\s])br(?:[,;\s]|$)/.test(ae)) return "br";
  if (/(?:^|[,\s])gzip(?:[,;\s]|$)/.test(ae) || /(?:^|[,\s])deflate(?:[,;\s]|$)/.test(ae)) return "gzip";
  return "identity";
}

/**
 * 缓存策略：
 *   - HTML 与 sw.js 恒 `no-cache`（入口与 SW 必须跟着版本走）；
 *   - 文本类且 `?v=` 命中当前内容哈希 → `public, max-age=31536000, immutable`（内容变了 URL 就变）；
 *   - 文本类其余（裸 URL）→ `no-cache`，靠 ETag 走 304；
 *   - 图片等非文本 → `public, max-age=300`。
 */
export function cacheControlFor(file, { version = null, hash = null } = {}) {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".html" || ext === ".htm" || path.basename(file) === "sw.js") return "no-cache";
  if (!TEXT_EXT.has(ext)) return "public, max-age=300";
  return version && hash && version === hash.slice(0, VERSION_HEX_LEN) ? "public, max-age=31536000, immutable" : "no-cache";
}

/**
 * If-None-Match 命中判定：按内容哈希比较，忽略编码变体后缀（`-br`/`-gz`）。
 * 同一份内容的两种编码不该让客户端重下；缓存变体由 `vary: accept-encoding` 区分。
 */
function etagMatches(candidate, hash) {
  if (candidate === "*") return true;
  const bare = candidate
    .replace(/^W\//, "")
    .replace(/^"|"$/g, "")
    .replace(/-(?:br|gz)$/, "");
  return bare === hash.slice(0, ETAG_HEX_LEN);
}

function send(res, status, body, headers) {
  res.writeHead(status, headers);
  res.end(body);
}

/**
 * 静态路由：命中返回 true（响应已写完），未命中返回 false（交给 /v1 路由）。
 * 出界（realpath 不在 web/ 内）、符号链接失效、非普通文件一律 404，不泄漏是否存在。
 */
export function serveStatic(req, res, url, { root = WEB_ROOT, method = req.method ?? "GET" } = {}) {
  if (method !== "GET" && method !== "HEAD") return false;
  const file = resolveStaticPath(url.pathname, root);
  if (!file) return false;

  const notFound = () =>
    send(res, 404, method === "HEAD" ? undefined : "not found", {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    });

  let realRoot;
  let real;
  let stat;
  try {
    realRoot = fs.realpathSync(root);
    real = fs.realpathSync(file);
  } catch {
    notFound();
    return true;
  }
  // 符号链接出界（web/icons 里放到别处的链接）也按不存在处理
  if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
    notFound();
    return true;
  }
  try {
    stat = fs.statSync(real);
  } catch {
    notFound();
    return true;
  }
  if (!stat.isFile()) {
    notFound();
    return true;
  }

  let entry;
  try {
    entry = assetFor(real, stat);
  } catch {
    notFound();
    return true;
  }

  const ext = path.extname(real).toLowerCase();
  const encoding = negotiateEncoding(req.headers, entry);
  const body = encoding === "br" ? entry.br : encoding === "gzip" ? entry.gz : entry.body;
  const etag = `"${entry.hash.slice(0, ETAG_HEX_LEN)}${encoding === "identity" ? "" : encoding === "br" ? "-br" : "-gz"}"`;
  const headers = {
    "content-type": mimeForFile(real),
    "cache-control": cacheControlFor(real, { version: url.searchParams.get("v"), hash: entry.hash }),
    etag,
    "x-content-type-options": "nosniff",
  };
  // 同一 URL 会按 accept-encoding 下发不同字节：文本类必须声明 vary（304 也要）
  if (TEXT_EXT.has(ext)) headers.vary = "accept-encoding";
  if (encoding !== "identity") headers["content-encoding"] = encoding;
  if (ext === ".html" || ext === ".js" || ext === ".mjs") {
    headers["content-security-policy"] = CONTENT_SECURITY_POLICY;
    headers["referrer-policy"] = "no-referrer";
  }

  const inm = req.headers["if-none-match"];
  if (typeof inm === "string" && inm.split(",").some((v) => etagMatches(v.trim(), entry.hash))) {
    send(res, 304, undefined, headers);
    return true;
  }
  // HEAD 不写 body，但长度按**协商后**的字节数报（与 GET 一致）
  headers["content-length"] = body.length;
  send(res, 200, method === "HEAD" ? undefined : body, headers);
  return true;
}
