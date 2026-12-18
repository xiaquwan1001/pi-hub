import fs from "node:fs";

/** 默认单份日志上限：0 = 不限（不轮转）；>0 时超过把 hub.log 改名成 hub.log.1（只留一份历史）再新建。 */
export const LOG_MAX_BYTES = 0;

/**
 * 简单的按大小轮转：`file` 超过 `maxBytes` 时改名为 `${file}.1`（覆盖旧的 .1）。
 * 返回 true=发生轮转。读不到/权限问题一律 false（不能因为日志轮转让 serve 起不来）。
 * @param {string} file
 * @param {number} [maxBytes]
 */
export function rotateLogFile(file, maxBytes = LOG_MAX_BYTES) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return false;
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size <= maxBytes) return false;
    const rotated = `${file}.1`;
    try {
      fs.rmSync(rotated, { force: true });
    } catch {
      /* ignore */
    }
    fs.renameSync(file, rotated);
    return true;
  } catch {
    return false;
  }
}

/** 从 env 读上限（缺省/坏值回落默认 0=不限）。 */
export function logMaxBytesFromEnv(env = process.env) {
  const n = Number(env.PI_HUB_LOG_MAX_BYTES);
  return Number.isFinite(n) && n > 0 ? n : LOG_MAX_BYTES;
}
