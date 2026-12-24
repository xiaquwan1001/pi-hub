#!/usr/bin/env node
/**
 * 运维回收（审计 E3）：hub.log 按大小轮转 + uploads/exports 按 TTL/总数/总量回收。
 * 纯文件操作，全部在 tmp 里跑，不碰真实配置/上传目录。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

import { LOG_MAX_BYTES, logMaxBytesFromEnv, rotateLogFile } from "../src/log-rotate.mjs";
import { pruneFiles, pruneOptionsFromEnv, UPLOAD_MAX_BYTES, UPLOAD_MAX_FILES, UPLOAD_TTL_MS } from "../src/prune-files.mjs";
import { removeUploadFiles } from "../src/attachments.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-ops-"));
let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const DAY = 24 * 60 * 60 * 1000;

try {
  // ---------- hub.log 轮转 ----------
  {
    const log = path.join(tmp, "hub.log");
    const big = "x".repeat(100);
    fs.writeFileSync(log, big);
    check("小日志不轮转", rotateLogFile(log, 1000) === false && fs.existsSync(log) && !fs.existsSync(`${log}.1`));
    fs.writeFileSync(log, "y".repeat(2000));
    check("超上限轮转", rotateLogFile(log, 1000) === true);
    check("旧内容进 .1", fs.readFileSync(`${log}.1`, "utf8") === "y".repeat(2000));
    check("原文件被移走（下次 append 重建）", !fs.existsSync(log));
    // 第二次轮转覆盖旧 .1，不无限累积
    fs.writeFileSync(log, "z".repeat(2000));
    rotateLogFile(log, 1000);
    check("再次轮转覆盖 .1（只留一份历史）", fs.readFileSync(`${log}.1`, "utf8") === "z".repeat(2000));
    check("不存在的文件安全返回 false", rotateLogFile(path.join(tmp, "nope.log"), 1) === false);
    check("默认上限 0=不限（不轮转）", LOG_MAX_BYTES === 0);
    const log2 = path.join(tmp, "hub2.log");
    fs.writeFileSync(log2, "q".repeat(4096));
    check("默认不限时大日志不轮转", rotateLogFile(log2, LOG_MAX_BYTES) === false && fs.existsSync(log2));
    check("env 覆盖日志上限", logMaxBytesFromEnv({ PI_HUB_LOG_MAX_BYTES: "123" }) === 123);
    check("env 坏值回落默认 0=不限", logMaxBytesFromEnv({ PI_HUB_LOG_MAX_BYTES: "x" }) === LOG_MAX_BYTES);
  }

  // ---------- uploads 回收 ----------
  {
    const root = path.join(tmp, "uploads");
    const exportsDir = path.join(root, "exports");
    fs.mkdirSync(exportsDir, { recursive: true });
    const now = Date.now();
    const mk = (file, bytes, ageDays) => {
      fs.writeFileSync(file, "a".repeat(bytes));
      const t = new Date(now - ageDays * DAY);
      fs.utimesSync(file, t, t);
      return file;
    };
    mk(path.join(root, "old.bin"), 10, 10);
    mk(path.join(root, "fresh.bin"), 10, 1);
    mk(path.join(exportsDir, "old-export.html"), 10, 30);
    mk(path.join(exportsDir, "fresh-export.html"), 10, 0);

    const r = pruneFiles(root, { now, maxAgeMs: 7 * DAY });
    check("TTL 删旧文件", r.removed === 2 && !fs.existsSync(path.join(root, "old.bin")) && !fs.existsSync(path.join(exportsDir, "old-export.html")), JSON.stringify(r));
    check("TTL 保留新文件（含子目录）", fs.existsSync(path.join(root, "fresh.bin")) && fs.existsSync(path.join(exportsDir, "fresh-export.html")));
    check("返回 kept 数量", r.kept === 2 && r.freedBytes === 20, JSON.stringify(r));

    // maxFiles：从最旧开始删
    const root2 = path.join(tmp, "uploads2");
    fs.mkdirSync(root2, { recursive: true });
    mk(path.join(root2, "a"), 5, 3);
    mk(path.join(root2, "b"), 5, 2);
    mk(path.join(root2, "c"), 5, 1);
    const r2 = pruneFiles(root2, { now, maxAgeMs: 0, maxFiles: 2 });
    check("maxFiles 从最旧删", r2.removed === 1 && !fs.existsSync(path.join(root2, "a")) && fs.existsSync(path.join(root2, "c")), JSON.stringify(r2));

    // maxBytes
    const root3 = path.join(tmp, "uploads3");
    fs.mkdirSync(root3, { recursive: true });
    mk(path.join(root3, "big-old"), 100, 3);
    mk(path.join(root3, "small-new"), 10, 1);
    const r3 = pruneFiles(root3, { now, maxAgeMs: 0, maxBytes: 50 });
    check("maxBytes 删到额度内", fs.existsSync(path.join(root3, "small-new")) && r3.kept === 1, JSON.stringify(r3));

    check("目录不存在是 no-op", pruneFiles(path.join(tmp, "missing"), { now }).removed === 0);
    const root4 = path.join(tmp, "uploads4");
    fs.mkdirSync(root4, { recursive: true });
    mk(path.join(root4, "very-old-big"), 200, 30);
    mk(path.join(root4, "fresh-default"), 5, 1);
    const r4 = pruneFiles(root4, { now });
    check("默认 TTL=7天：删 30 天旧文件、留 1 天新文件", r4.removed === 1 && !fs.existsSync(path.join(root4, "very-old-big")) && fs.existsSync(path.join(root4, "fresh-default")), JSON.stringify(r4));
    check("默认参数常量（TTL 7天；个数/总量不限）", UPLOAD_TTL_MS === 7 * DAY && UPLOAD_MAX_FILES === 0 && UPLOAD_MAX_BYTES === 0);
    const opt = pruneOptionsFromEnv({ PI_HUB_UPLOAD_TTL_MS: "1000", PI_HUB_UPLOAD_MAX_FILES: "3" });
    check("env 覆盖回收参数", opt.maxAgeMs === 1000 && opt.maxFiles === 3 && opt.maxBytes === UPLOAD_MAX_BYTES, JSON.stringify(opt));

    // 撤回/编辑清理：只删 UPLOAD_DIR 子树内的文件，目录外路径必须拒绝（防误删）
    const root5 = path.join(tmp, "uploads5");
    const outside = path.join(tmp, "outside.txt");
    fs.mkdirSync(root5, { recursive: true });
    fs.writeFileSync(path.join(root5, "inside.txt"), "in");
    fs.writeFileSync(outside, "out");
    const deleted = removeUploadFiles([path.join(root5, "inside.txt"), outside, path.join(root5, "missing.txt")], root5);
    check("removeUploadFiles 只删 UPLOAD_DIR 子树内文件（目录外/不存在忽略）", deleted === 1 && !fs.existsSync(path.join(root5, "inside.txt")) && fs.existsSync(outside), String(deleted));
    fs.writeFileSync(path.join(root5, "second.txt"), "2");
    const badDelete = removeUploadFiles([path.join(root5, "second.txt")], path.join(tmp, "wrong-root"));
    check("removeUploadFiles 坏样本：错 uploadDir 不得删文件", badDelete === 0 && fs.existsSync(path.join(root5, "second.txt")), String(badDelete));
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures === 0 ? "OPS-MAINTENANCE: OK" : `OPS-MAINTENANCE: ${failures} FAILURE(S)`);
assert.equal(failures, 0);
