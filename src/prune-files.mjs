import fs from "node:fs";
import path from "node:path";

/** 上传/导出文件默认 TTL 7 天（个数/总量默认 0=不限；都可用 env 覆盖）。 */
export const UPLOAD_DEFAULT_TTL_DAYS = 7;
export const UPLOAD_TTL_MS = UPLOAD_DEFAULT_TTL_DAYS * 24 * 60 * 60 * 1000;
export const UPLOAD_MAX_FILES = 0;
export const UPLOAD_MAX_BYTES = 0;

function collect(dir, out, depth = 0) {
  if (depth > 4) return;
  let dirents;
  try {
    dirents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const d of dirents) {
    const abs = path.join(dir, d.name);
    if (d.isDirectory()) {
      collect(abs, out, depth + 1);
    } else if (d.isFile()) {
      try {
        const st = fs.statSync(abs);
        out.push({ file: abs, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * 回收 `root` 下的旧/超额文件（递归，例如 `uploads/exports/`）。
 * 顺序：先按 TTL 删，再按总数/总大小从最旧开始删。只删普通文件，不碰目录/符号链接。
 * @returns {{removed:number, kept:number, freedBytes:number}}
 */
export function pruneFiles(root, opts = {}) {
  const now = opts.now ?? Date.now();
  const ttlMs = Number.isFinite(opts.maxAgeMs) && opts.maxAgeMs >= 0 ? opts.maxAgeMs : UPLOAD_TTL_MS;
  const maxFiles = Number.isFinite(opts.maxFiles) && opts.maxFiles > 0 ? opts.maxFiles : UPLOAD_MAX_FILES;
  const maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : UPLOAD_MAX_BYTES;
  const files = [];
  collect(root, files);
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);

  let removed = 0;
  let freedBytes = 0;
  const drop = (f) => {
    try {
      fs.rmSync(f.file, { force: true });
      removed++;
      freedBytes += f.size;
      f.dropped = true;
      return true;
    } catch {
      return false;
    }
  };

  let kept = files.filter((f) => !(ttlMs > 0 && now - f.mtimeMs > ttlMs) || !drop(f));
  let total = kept.reduce((n, f) => n + f.size, 0);
  while ((maxFiles > 0 && kept.length > maxFiles) || (maxBytes > 0 && total > maxBytes)) {
    const f = kept[0];
    if (!f) break;
    if (drop(f)) total -= f.size;
    kept = kept.slice(1);
  }
  return { removed, kept: kept.length, freedBytes };
}

/** 从 env 读回收参数（坏值回落默认）。 */
export function pruneOptionsFromEnv(env = process.env) {
  const num = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  return {
    maxAgeMs: num(env.PI_HUB_UPLOAD_TTL_MS) ?? UPLOAD_TTL_MS,
    maxFiles: num(env.PI_HUB_UPLOAD_MAX_FILES) ?? UPLOAD_MAX_FILES,
    maxBytes: num(env.PI_HUB_UPLOAD_MAX_BYTES) ?? UPLOAD_MAX_BYTES,
  };
}
