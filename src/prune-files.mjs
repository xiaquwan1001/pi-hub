import fs from "node:fs";
import path from "node:path";

// maintenance-slim-r2 T5：附件 TTL 策略简化为「关闭」（固定 0 = 不按时间/个数/总量自动删）。
// 原因：历史消息会引用 UPLOAD_DIR 里的附件，自动过期删会把旧对话的附件弄丢；
// 且原来的 PI_HUB_UPLOAD_{TTL_MS,MAX_FILES,MAX_BYTES} 三旋钮 + 启动清理属独立运维平台逻辑，冻结不扩张。
// pruneFiles 纯函数仍保留（显式传 maxAgeMs/maxFiles/maxBytes 才生效），供手工/测试调用；
// 队列撤回/编辑的 removeUploadFiles 不动（协议行为）。
export const UPLOAD_DEFAULT_TTL_DAYS = 0;
export const UPLOAD_TTL_MS = 0;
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

