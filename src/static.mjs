// 同源网页（web/）的静态文件服务：白名单路由 + 路径穿越防护 + ETag。
// 只用 Node 内置模块；mime 表由本文件唯一持有（server.mjs 的 /v1/files 也从这里取）。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
  // 教程页（pi-hub tutorial 的网页版）：静态、免鉴权、不含令牌，可以直接发给手机看。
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

function etagOf(stat) {
  return `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
}

/** text/html 不强缓存（SPA 入口要跟着版本走），其余静态 5 分钟。 */
export function cacheControlFor(file) {
  return path.extname(file).toLowerCase() === ".html" ? "no-cache" : "public, max-age=300";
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

  const ext = path.extname(real).toLowerCase();
  const etag = etagOf(stat);
  const headers = {
    "content-type": mimeForFile(real),
    "cache-control": cacheControlFor(real),
    etag,
    "x-content-type-options": "nosniff",
  };
  if (ext === ".html" || ext === ".js" || ext === ".mjs") {
    headers["content-security-policy"] = CONTENT_SECURITY_POLICY;
    headers["referrer-policy"] = "no-referrer";
  }

  const inm = req.headers["if-none-match"];
  if (typeof inm === "string" && inm.split(",").some((v) => v.trim() === etag || v.trim() === "*")) {
    send(res, 304, undefined, headers);
    return true;
  }
  headers["content-length"] = stat.size;
  if (method === "HEAD") {
    send(res, 200, undefined, headers);
    return true;
  }
  let body;
  try {
    body = fs.readFileSync(real);
  } catch {
    notFound();
    return true;
  }
  send(res, 200, body, headers);
  return true;
}
