// 同源网页（web/ 或 web/dist/）的静态托管：目录子树 + 扩展名白名单 + 哑托管（decouple-r1 C-ROOT）。
//
// 服务端**不认识任何 web 文件名**：只要文件在 root 子树内、扩展名在白名单、是普通文件就下发；
// 其余一律 404。运行时不再做 `?v=` 注入（版本串由构建产物自己写死，见 C-DIST）。
// 只用 Node 内置模块；mime 表由本文件唯一持有（server.mjs 的 /v1/files 也从这里取）。
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

/** pi-hub-server 自己的包根，外置 `pi-hub-web` 相对它解析。 */
export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** 旧布局（web/ 在 server 仓内）兜底路径。 */
const LEGACY_WEB_SOURCE = path.join(PACKAGE_ROOT, "web");
/** 新布局：兄弟仓库 `../pi-hub-web/`（源目录）。 */
const SIBLING_WEB_SOURCE = path.resolve(PACKAGE_ROOT, "..", "pi-hub-web");
/** web 源目录：优先兄弟仓源码（拆仓后），旧布局兜底。 */
export const BUNDLED_WEB_ROOT = fs.existsSync(path.join(LEGACY_WEB_SOURCE, "app.js")) ? LEGACY_WEB_SOURCE : SIBLING_WEB_SOURCE;
/** 构建产物目录：存在时优先于源目录（发布包只带 dist 的语义，dev 直接跑源目录）。 */
export const DIST_ROOT = path.join(BUNDLED_WEB_ROOT, "dist");
/** 外置安装形态一：`<pkg>/node_modules/pi-hub-web/dist`（pi-hub-web 是 server 的直接依赖）。 */
export const INSTALLED_WEB_DIST = path.join(PACKAGE_ROOT, "node_modules", "pi-hub-web", "dist");
/** 外置安装形态二（hoisted）：`<pkg>/../pi-hub-web/dist`（同层 node_modules 摊平后的兄弟包）。 */
export const HOISTED_WEB_DIST = path.resolve(PACKAGE_ROOT, "..", "pi-hub-web", "dist");

/** 静态托管放行的扩展名（白名单，收窄面）：不在表里的一律 404，不按 MIME 猜。 */
export const STATIC_EXTENSIONS = new Set([
  ".html",
  ".htm",
  ".js",
  ".mjs",
  ".css",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".ico",
  ".json",
  ".webmanifest",
  ".woff2",
  ".woff",
  ".ttf",
  ".txt",
  ".md",
]);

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
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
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

/** `PI_HUB_WEB=off` → 纯 API 部署：静态面与 `/v1/web/*` 全部 404（调用方负责后者）。 */
export function webEnabled(env = process.env) {
  return env.PI_HUB_WEB !== "off";
}

/**
 * root 优先级（decouple-r2 C-WEBPKG）：
 *   `PI_HUB_WEB_ROOT`（显式、绝对路径优先）
 *   > `<pkg>/node_modules/pi-hub-web/dist`（外置安装，直接依赖）
 *   > `<pkg>/../pi-hub-web/dist`（外置安装，hoisted 兄弟包）
 *   > `<repo>/web/dist`（本包构建产物，存在时）
 *   > `<repo>/web`（本包源目录，dev 形态兜底）。
 * 候选不存在或不是目录（含指向文件的 symlink）就跳过；每请求/每调用现读 env，
 * 测试与多实例验证不需要重启进程。四个候选路径都可通过参数注入，测试不用搭真 node_modules。
 */
export function pickWebRoot({
  env = process.env,
  distRoot = DIST_ROOT,
  sourceRoot = BUNDLED_WEB_ROOT,
  installedDist = INSTALLED_WEB_DIST,
  hoistedDist = HOISTED_WEB_DIST,
} = {}) {
  const explicit = String(env.PI_HUB_WEB_ROOT ?? "").trim();
  if (explicit) return path.resolve(explicit);
  for (const candidate of [installedDist, hoistedDist, distRoot, sourceRoot]) {
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate;
    } catch {
      // 不存在/不可读就是没有这个形态，试下一个候选
    }
  }
  return sourceRoot;
}

export function webRoot(env = process.env) {
  return pickWebRoot({ env });
}

/**
 * pathname → root 子树内的真实文件（realpath）；不合法/不存在/出界一律 null。
 * 拒绝：`..` 段、反斜杠、NUL、非白名单扩展名、目录、realpath 逃出 root（symlink）、
 *      以及任何无法解释成「root 内普通文件」的输入。返回值已 realpath，调用方直接读。
 */
export function resolveStaticPath(pathname, root = webRoot()) {
  if (typeof pathname !== "string" || !pathname.startsWith("/")) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return null;
  // 目录形态（结尾 `/`）不解析成文件：静态面没有目录索引
  if (decoded.length > 1 && decoded.endsWith("/")) return null;
  const segments = decoded.split("/").filter(Boolean);
  if (segments.length === 0 || segments.some((seg) => seg === ".." || seg === ".")) return null;
  const rel = segments.join("/");
  if (!STATIC_EXTENSIONS.has(path.extname(rel).toLowerCase())) return null;

  let realRoot;
  let real;
  try {
    realRoot = fs.realpathSync(root);
    real = fs.realpathSync(path.join(realRoot, rel));
  } catch {
    return null;
  }
  if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return null;
  try {
    if (!fs.statSync(real).isFile()) return null;
  } catch {
    return null;
  }
  return real;
}

// ---------- 内容哈希 / 预压缩 ----------

/** 参与压缩与 `vary` 协商的文本类扩展名；图片、字体等二进制不压。 */
const TEXT_EXT = new Set([".html", ".htm", ".js", ".mjs", ".css", ".json", ".webmanifest", ".svg", ".md", ".txt"]);

/** 小文件压缩收益抵不过 CPU（还会让 content-length 变大），低于这个体积不压。 */
const MIN_COMPRESS_BYTES = 256;

/** ETag 取 sha256 前 16 位：强校验器，与体积/mtime 无关（大小不变的内容改动也能失效）。 */
const ETAG_HEX_LEN = 16;

/** URL 版本串取 sha256 前 10 位：构建产物里写的 `?v=` 就按这个长度。 */
const VERSION_HEX_LEN = 10;

/** 已生成的静态资产，key 是 realpath：{ stamp, body, hash, gz, br }。 */
const ASSETS = new Map();

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function buildAsset(real, stat) {
  const raw = fs.readFileSync(real);
  const ext = path.extname(real).toLowerCase();
  const compressible = TEXT_EXT.has(ext) && raw.length >= MIN_COMPRESS_BYTES;
  const entry = {
    stamp: `${stat.mtimeMs}|${stat.size}`,
    body: raw,
    hash: sha256(raw),
    gz: compressible ? zlib.gzipSync(raw, { level: 9 }) : null,
    br: compressible ? zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }) : null,
  };
  ASSETS.set(real, entry);
  return entry;
}

function assetFor(real, stat) {
  const hit = ASSETS.get(real);
  if (hit && hit.stamp === `${stat.mtimeMs}|${stat.size}`) return hit;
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
 *   - 图片、字体等非文本 → `public, max-age=300`。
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

function notFound(res, method) {
  send(res, 404, method === "HEAD" ? undefined : "not found", {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
  });
}

/**
 * 静态面（哑托管）：`/v1` 之外的 GET/HEAD 全部由这里裁决 —— 命中返回 true（响应已写完），
 * `/v1` 前缀返回 false（交给 API 路由）。穿界、NUL、反斜杠、非白名单扩展名、目录、
 * 符号链接逃逸、不存在的文件一律 404，不泄漏文件是否存在。
 */
export function serveStatic(req, res, url, { root = webRoot(), method = req.method ?? "GET" } = {}) {
  const pathname = url.pathname;
  if (pathname === "/v1" || pathname.startsWith("/v1/")) return false;
  if (method !== "GET" && method !== "HEAD") {
    notFound(res, method);
    return true;
  }
  // `/` 与 `/index.html` 都是入口；其余按 root 子树原样解析。
  const file = resolveStaticPath(pathname === "/" ? "/index.html" : pathname, root);
  if (!file) {
    notFound(res, method);
    return true;
  }

  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    notFound(res, method);
    return true;
  }

  let entry;
  try {
    entry = assetFor(file, stat);
  } catch {
    notFound(res, method);
    return true;
  }

  const ext = path.extname(file).toLowerCase();
  const encoding = negotiateEncoding(req.headers, entry);
  const body = encoding === "br" ? entry.br : encoding === "gzip" ? entry.gz : entry.body;
  const etag = `"${entry.hash.slice(0, ETAG_HEX_LEN)}${encoding === "identity" ? "" : encoding === "br" ? "-br" : "-gz"}"`;
  const headers = {
    "content-type": mimeForFile(file),
    "cache-control": cacheControlFor(file, { version: url.searchParams.get("v"), hash: entry.hash }),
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
