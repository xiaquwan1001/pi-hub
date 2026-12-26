#!/usr/bin/env node
/**
 * 并排仓库路径解析（2026-12-16 拆仓后）：
 *   <suite>/
 *     pi-hub-server/     ← 本仓（web 源码/构建在 packages/web/）
 *     pi-hub-protocol/   ← 契约仓
 *     pi-hub-android/    ← 安卓仓
 *
 * protocol/android 默认取 `<server>/../<兄弟仓>`；web 默认取仓内 `<server>/packages/web`（repo-slim-r1 G1：
 * pi-hub-web 已并入 server，不再读兄弟仓/npm 包）。可用 PI_HUB_PROTOCOL_REPO / PI_HUB_WEB_REPO /
 * PI_HUB_ANDROID_REPO 覆盖（PI_HUB_WEB_REPO 仅用于自测/临时验证与显式外置）。
 * protocol/android 同时兼容旧布局（仓内 protocol/ 等）用于自测夹具。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SUITE_ROOT = path.resolve(SERVER_ROOT, "..");

function pick(envName, siblingName, legacyRel, marker) {
  if (process.env[envName]) return path.resolve(process.env[envName]);
  const sibling = path.resolve(SUITE_ROOT, siblingName);
  if (fs.existsSync(path.join(sibling, marker))) return sibling;
  const legacy = path.resolve(SERVER_ROOT, legacyRel);
  if (fs.existsSync(path.join(legacy, marker))) return legacy;
  return sibling;
}

export const PROTOCOL_ROOT = pick("PI_HUB_PROTOCOL_REPO", "pi-hub-protocol", "protocol", "endpoints.json");
export const WEB_ROOT = process.env.PI_HUB_WEB_REPO
  ? path.resolve(process.env.PI_HUB_WEB_REPO)
  : path.join(SERVER_ROOT, "packages", "web");
export const ANDROID_ROOT = pick("PI_HUB_ANDROID_REPO", "pi-hub-android", "pi-hub-android", path.join("app", "src", "main"));
