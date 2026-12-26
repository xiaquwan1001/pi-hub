#!/usr/bin/env node
/**
 * 契约 vs 上一发布 tag 的漂移门（decouple-r4 §4.2）：PR 级提前发现「改了契约忘了升协议代」。
 *
 * maintenance-slim-r2 T6 起协议已并入 server，契约真源在仓内 `packages/protocol/endpoints.json`
 * （可用 PI_HUB_PROTOCOL_REPO 覆盖）：
 * - old = 本仓最近一个**含契约**的发布 tag（`v*`）里的 `endpoints.json`：优先
 *   `packages/protocol/endpoints.json`，过渡期回退旧路径 `protocol/endpoints.json`（`git show <tag>:...`，
 *   不 checkout、不动工作区）；
 * - new = 仓内 `packages/protocol/endpoints.json`；
 * - 判定口径与退出码走 `packages/protocol/bin/diff.mjs`（0=只增 / 1=破坏 / 2=坏输入）。
 *
 * 不代表真契约时的诚实 SKIP（77）：不是 git 仓、没有任何 `v*` tag、tag 里没有契约文件。
 * 文档矩阵行本身由 `test/protocol.mjs` 钉（破坏性变更加了 protocolVersion 却没加行 ⇒ 那里红）。
 *
 * 用法：node scripts/check-protocol-diff.mjs [--tag <ref>] [--json]
 * 退出码：0=只增/一致 · 1=破坏 · 2=坏输入 · 77=没有可比基线（不是 PASS）
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { PROTOCOL_ROOT } from "./repo-paths.mjs";

const PROTOCOL_DIR = PROTOCOL_ROOT;
const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const asJson = argv.includes("--json");
const git = (args) => {
  const res = spawnSync("git", args, { cwd: PROTOCOL_DIR, encoding: "utf8" });
  return { ok: res.status === 0, out: (res.stdout ?? "").trim(), err: (res.stderr ?? "").trim() };
};

if (!fs.existsSync(path.join(PROTOCOL_DIR, "endpoints.json"))) {
  console.log(`[protocol-diff] SKIP 契约仓缺席：${PROTOCOL_DIR}（77 不是 PASS）`);
  process.exit(77);
}
if (argv.includes("--selftest")) {
  // 阴性控制（dispatch-r13 §1.4）：摘要/只增变更必须 additive(0)，破坏性改路径必须 rc=1。
  const contractFile = path.join(PROTOCOL_DIR, "endpoints.json");
  const diffBin = path.join(PROTOCOL_DIR, "bin/diff.mjs");
  const baseDoc = JSON.parse(fs.readFileSync(contractFile, "utf8"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-protocol-diff-selftest-"));
  let bad = 0;
  const check = (name, ok, detail = "") => {
    if (!ok) bad++;
    console.log(`${ok ? "PASS" : "FAIL"} selftest:${name}${detail ? ` — ${detail}` : ""}`);
  };
  const runDiff = (newDoc) => {
    const oldFile = path.join(tmp, "old.json");
    const newFile = path.join(tmp, "new.json");
    fs.writeFileSync(oldFile, JSON.stringify(baseDoc, null, 2) + "\n");
    fs.writeFileSync(newFile, JSON.stringify(newDoc, null, 2) + "\n");
    const res = spawnSync(process.execPath, [diffBin, oldFile, newFile], { encoding: "utf8" });
    return { status: res.status, out: `${res.stdout ?? ""}${res.stderr ?? ""}` };
  };
  try {
    const clone = () => JSON.parse(JSON.stringify(baseDoc));
    const additive = clone();
    additive.endpoints[0].summary = `${additive.endpoints[0].summary}（selftest 摘要只增）`;
    const a = runDiff(additive);
    check("只增字段/摘要变更 rc=0（additive）", a.status === 0, a.out.trim().split("\n").slice(-1)[0]);
    const breaking = clone();
    breaking.endpoints[0].path = "/v1/helth-selftest";
    const b = runDiff(breaking);
    check("破坏性改端点路径 rc=1（breaking）", b.status === 1, b.out.trim().split("\n").slice(-1)[0]);
    // 字段 schema（dispatch-r14 P-SCHEMA）：新增字段只增 / 改类型与删字段 = 破坏
    const schemaAdditive = clone();
    schemaAdditive.events.find((e) => e.type === "agent_end").fields.push({ name: "zzAdded", type: "string", required: false });
    const c = runDiff(schemaAdditive);
    check("事件新增字段 schema 路径 rc=0（additive）", c.status === 0, c.out.trim().split("\n").slice(-1)[0]);
    const schemaBreaking = clone();
    schemaBreaking.events.find((e) => e.type === "agent_end").fields[1].type = "string";
    const d = runDiff(schemaBreaking);
    check(
      "事件字段 schema 改类型 rc=1（breaking）",
      d.status === 1 && d.out.includes("BREAKING event-schema"),
      d.out.trim().split("\n").slice(-1)[0],
    );
    const schemaRemoved = clone();
    schemaRemoved.endpoints.find((e) => e.id === "session-inactive").response = undefined;
    const e2 = runDiff(schemaRemoved);
    check(
      "端点删掉 response 字段 schema rc=1（breaking）",
      e2.status === 1 && e2.out.includes("BREAKING endpoint-schema"),
      e2.out.trim().split("\n").slice(-1)[0],
    );
    // dispatch-r15 P-PROTO：给原本没有字段面的端点新增 request/response schema、新增错误码，都是只增
    const newEndpointSchema = clone();
    const bare = newEndpointSchema.endpoints.find((e) => e.request === undefined && e.response === undefined);
    if (bare) {
      bare.request = { fields: [{ name: "zzAdded", type: "string" }] };
      bare.response = { fields: [{ name: "ok", type: "boolean" }] };
    }
    const f = runDiff(newEndpointSchema);
    check(
      "端点新增 request/response 字段 schema rc=0（additive）",
      Boolean(bare) && f.status === 0 && f.out.includes("additive endpoint-schema"),
      f.out.trim().split("\n").slice(-1)[0],
    );
    const newErrorCode = clone();
    newErrorCode.errors.push({ code: "zz_selftest_code", http: 400, status: "stable", summary: "selftest 新增错误码" });
    const g = runDiff(newErrorCode);
    check(
      "新增错误码 rc=0（additive）",
      g.status === 0 && g.out.includes("additive error｜新增错误码 zz_selftest_code"),
      g.out.trim().split("\n").slice(-1)[0],
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  process.exit(bad ? 1 : 0);
}

if (!git(["rev-parse", "--git-dir"]).ok) {
  console.log(`[protocol-diff] SKIP 契约所在仓不是 git 仓：${PROTOCOL_DIR}（77 不是 PASS）`);
  process.exit(77);
}
const CONTRACT_PATHS = ["packages/protocol/endpoints.json", "protocol/endpoints.json"];
const tagList = (git(["tag", "--merged", "HEAD", "--sort=-creatordate", "--list", "v*"]).out || "")
  .split("\n")
  .map((s) => s.trim())
  .filter(Boolean);
let tag = opt("--tag", null);
let show = { ok: false, out: "" };
if (tag) {
  for (const rel of CONTRACT_PATHS) {
    show = git(["show", `${tag}:${rel}`]);
    if (show.ok && show.out) break;
  }
} else {
  for (const candidate of tagList) {
    for (const rel of CONTRACT_PATHS) {
      const res = git(["show", `${candidate}:${rel}`]);
      if (res.ok && res.out) {
        tag = candidate;
        show = res;
        break;
      }
    }
    if (show.ok && show.out) break;
  }
}
if (!tag) {
  console.log("[protocol-diff] SKIP 本仓没有任何 v* tag（首个发布前无基线；77 不是 PASS）");
  process.exit(77);
}
if (!show.ok || !show.out) {
  console.log(`[protocol-diff] SKIP 最近 tag ${tag} 里没有含契约（packages/protocol 或 protocol/ 路径；77 不是 PASS）`);
  process.exit(77);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-protocol-diff-"));
try {
  const oldFile = path.join(tmp, "old.json");
  fs.writeFileSync(oldFile, `${show.out}\n`);
  const newFile = path.join(PROTOCOL_DIR, "endpoints.json");
  const args = [path.join(PROTOCOL_DIR, "bin/diff.mjs"), oldFile, newFile];
  if (asJson) args.push("--json");
  const res = spawnSync(process.execPath, args, { encoding: "utf8", stdio: "inherit" });
  console.log(`[protocol-diff] 基线 = tag ${tag}（${PROTOCOL_DIR}）`);
  process.exit(res.status ?? 1);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
