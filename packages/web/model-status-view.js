// 连接状态详情（dual-client-align-r2 B-22；R-6：web 补点击弹层）。
// 纯叶：字段集合与 token 掩码口径双端同值；绝不返回明文 token。
"use strict";

/**
 * token 掩码：空串 → ""；长度 <= 8 → "…"；否则前 4 + "…" + 后 4（对齐夹具 server-status-token-masked）。
 * @param {string} token
 * @returns {string}
 */
export function maskToken(token) {
  const text = typeof token === "string" ? token : "";
  if (!text) return "";
  return text.length <= 8 ? "…" : `${text.slice(0, 4)}…${text.slice(-4)}`;
}

/**
 * 连接状态详情视图：`{status, token, baseUrl, error}`。
 * status：checking → "yellow-checking"；serverOk → "green"；否则 "red"。error 为 null/undefined → ""。
 * @param {{serverOk?:boolean, checking?:boolean, error?:string|null, token?:string, baseUrl?:string}} [input]
 * @returns {{status:"green"|"yellow-checking"|"red", token:string, baseUrl:string, error:string}}
 */
export function serverStatusView(input = {}) {
  const status = input?.checking === true ? "yellow-checking" : input?.serverOk === true ? "green" : "red";
  return {
    status,
    token: maskToken(input?.token),
    baseUrl: typeof input?.baseUrl === "string" ? input.baseUrl : "",
    error: input?.error == null ? "" : String(input.error),
  };
}
