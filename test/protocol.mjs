#!/usr/bin/env node
/**
 * 协议契约自检（decouple-r1 P）：`protocol/endpoints.json` 的静态合法性 + 本仓协议门 rc=0。
 *
 * 覆盖：
 *   1) 文件可解析、`protocolVersion` 是正整数、`generatedFrom` 非空；
 *   2) 每条端点字段齐全、值域合法（method/auth/clients/status）；
 *   3) `id` 与 `(method, path)` 无重复；`path` 一律 `/v1/` 开头、参数占位是 `:name`；
 *   4) `scripts/check-protocol.mjs` 在本仓 rc=0（服务端路由 ↔ 契约 ↔ web/android 消费一致）。
 *
 * 不联网、不 spawn hub、不读真实 `~/.config`。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HUB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const AUTH = new Set(["primary", "device", "web-cookie", "local", "none"]);
const CLIENTS = new Set(["web", "android", "cli", "admin"]);
const STATUS = new Set(["stable", "legacy", "internal"]);

const file = path.join(HUB, "protocol/endpoints.json");
check("protocol/endpoints.json 存在", fs.existsSync(file), file);
let doc = null;
try {
  doc = JSON.parse(fs.readFileSync(file, "utf8"));
} catch (err) {
  check("契约可解析为 JSON", false, err.message);
}
check("契约可解析为 JSON", doc !== null);
check(
  "protocolVersion 是正整数",
  Number.isInteger(doc?.protocolVersion) && doc.protocolVersion > 0,
  String(doc?.protocolVersion),
);
check("generatedFrom 非空", typeof doc?.generatedFrom === "string" && doc.generatedFrom.length > 0);

const endpoints = Array.isArray(doc?.endpoints) ? doc.endpoints : [];
check("endpoints 是非空数组", endpoints.length > 0, `${endpoints.length} 条`);

const ids = new Set();
const keys = new Set();
let bad = 0;
for (const e of endpoints) {
  const where = e?.id ?? "(无 id)";
  const problems = [];
  if (typeof e?.id !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(e.id)) problems.push("id 不是 kebab-case");
  if (ids.has(e?.id)) problems.push("id 重复");
  ids.add(e?.id);
  if (!METHODS.has(e?.method)) problems.push(`method 值域外：${e?.method}`);
  if (typeof e?.path !== "string" || !e.path.startsWith("/v1/")) problems.push(`path 不以 /v1/ 开头：${e?.path}`);
  if (typeof e?.path === "string" && /\$\{|\*/.test(e.path)) problems.push("path 参数占位必须是 :name");
  if (typeof e?.path === "string" && e.path.split("/").some((s) => s.includes(":") && !/^:[a-zA-Z][a-zA-Z0-9]*$/.test(s)))
    problems.push(`path 参数占位不合法：${e.path}`);
  const key = `${e?.method} ${e?.path}`;
  if (keys.has(key)) problems.push(`(method,path) 重复：${key}`);
  keys.add(key);
  if (!AUTH.has(e?.auth)) problems.push(`auth 值域外：${e?.auth}`);
  if (!Array.isArray(e?.clients) || e.clients.length === 0) problems.push("clients 为空");
  else for (const c of e.clients) if (!CLIENTS.has(c)) problems.push(`clients 值域外：${c}`);
  if (!STATUS.has(e?.status)) problems.push(`status 值域外：${e?.status}`);
  if (typeof e?.summary !== "string" || e.summary.length === 0) problems.push("summary 为空");
  if (problems.length) bad++;
  check(`端点 ${where} 字段合法`, problems.length === 0, problems.join("；"));
}
check("全部端点字段合法", bad === 0, `${bad} 条有问题`);

const gate = spawnSync(process.execPath, [path.join(HUB, "scripts/check-protocol.mjs")], {
  cwd: HUB,
  encoding: "utf8",
});
check("scripts/check-protocol.mjs 在本仓 rc=0", gate.status === 0, (gate.stderr || gate.stdout || "").trim().split("\n").slice(-3).join(" / "));

console.log(failures === 0 ? "ALL PASS" : `FAILURES ${failures}`);
process.exit(failures === 0 ? 0 : 1);
