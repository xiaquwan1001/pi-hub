#!/usr/bin/env node
/**
 * 树活动路径历史（S2）：`src/sessions-index.mjs` 的历史读取按会话树活动路径输出。
 *
 * 口径（PLAN hub-rewind-tree-r1 §1 S2）：
 * - 文件条目带 `id`/`parentId` 时：leaf = 最后一条非 session 头条目，沿 `parentId` 回溯到根，
 *   只输出活动路径上的 `type=message`，`turnIndex/messageIndex` 在路径上重算；
 *   环/缺父安全退化（不死循环、不抛）；
 * - 完全没有 `parentId` 的旧文件/夹具保持线性旧行为（向后兼容）；
 * - `readHistoryWindowed` / `readFilePreview` / `buildMarks` 同源：窗口超限如实 `truncated:true`，
 *   不把旁支当活动路径；预览取活动路径上首条 user 消息。
 *
 * 夹具在 `.tmp-tests/`（/tmp 是写保护豁免根，放那儿会假绿）；`--selftest` 把 `src/` 复制到临时
 * 目录打两组坏样本（改回线性 / leaf 取成第一条），必须各自变红，证明断言不是恒真。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.join(HERE, "..");
const SRC = path.join(HUB, "src");
const PKG = path.join(HUB, "package.json");
const SELFTEST = process.argv.includes("--selftest");

const TMP_BASE = path.join(HUB, ".tmp-tests");
fs.mkdirSync(TMP_BASE, { recursive: true });
const tmp = fs.mkdtempSync(path.join(TMP_BASE, "history-tree-"));
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_CODING_AGENT_SESSION_DIR = path.join(tmp, "sessions");
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;

const TS = "2026-01-01T00:00:00.000Z";
const sessionHead = { type: "session", id: "s-tree", cwd: "/tmp/history-tree", timestamp: TS };
const user = (id, parentId, text) => ({
  type: "message",
  id,
  parentId,
  timestamp: TS,
  message: { role: "user", content: [{ type: "text", text }] },
});
const ai = (id, parentId, text) => ({
  type: "message",
  id,
  parentId,
  timestamp: TS,
  message: { role: "assistant", content: [{ type: "text", text }], stopReason: "end_turn" },
});
const writeJsonl = (file, records) => {
  fs.writeFileSync(file, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
  return file;
};

// 真树：旧分支 u1→a1→u2→a2；新分支 u1→a1→u3→a3（最后一条 a3 = leaf）
const TREE_FILE = writeJsonl(path.join(tmp, "tree.jsonl"), [
  sessionHead,
  user("u1", null, "第一问"),
  ai("a1", "u1", "答一"),
  user("u2", "a1", "旧分支问"),
  ai("a2", "u2", "旧分支答"),
  user("u3", "a1", "新分支问"),
  ai("a3", "u3", "新分支答"),
]);

// 老线性夹具：完全没有 parentId 键（只有 id）
const LINEAR_FILE = writeJsonl(path.join(tmp, "linear.jsonl"), [
  { type: "session", id: "s-linear", cwd: "/tmp/history-tree", timestamp: TS },
  { type: "message", id: "l1", timestamp: TS, message: { role: "user", content: [{ type: "text", text: "老一" }] } },
  { type: "message", id: "l2", timestamp: TS, message: { role: "assistant", content: [{ type: "text", text: "老答一" }], stopReason: "end_turn" } },
  { type: "message", id: "l3", timestamp: TS, message: { role: "user", content: [{ type: "text", text: "老二" }] } },
  { type: "message", id: "l4", timestamp: TS, message: { role: "assistant", content: [{ type: "text", text: "老答二" }], stopReason: "end_turn" } },
]);

// leaf 不是 message（最后一条非 session 是 session_info，挂在 a1 后）⇒ 活动路径只到 a1
const NON_MSG_LEAF_FILE = writeJsonl(path.join(tmp, "non-msg-leaf.jsonl"), [
  sessionHead,
  user("u1", null, "第一问"),
  ai("a1", "u1", "答一"),
  user("u2", "a1", "旧分支问"),
  ai("a2", "u2", "旧分支答"),
  { type: "session_info", id: "s1", parentId: "a1", timestamp: TS, name: "改名" },
]);

// 缺父 / 环：安全退化（不自造分支、不死循环）
const MISSING_PARENT_FILE = writeJsonl(path.join(tmp, "missing-parent.jsonl"), [
  sessionHead,
  user("ux", "ghost", "孤儿消息"),
]);
const CYCLE_FILE = writeJsonl(path.join(tmp, "cycle.jsonl"), [
  sessionHead,
  user("ua", "ub", "环甲"),
  ai("ub", "ua", "环乙"),
]);

// 多根树：旧根在前、新根（活动路径）在后 ⇒ 预览必须取活动路径的首条 user
const MULTI_ROOT_FILE = writeJsonl(path.join(tmp, "multi-root.jsonl"), [
  sessionHead,
  user("r1", null, "旧根提问"),
  ai("a1", "r1", "旧根回答"),
  user("r2", null, "新根提问"),
  ai("a2", "r2", "新根回答"),
]);

// 大文件（>2MB 头尾窗口）：head 有 active 的 u0/a0 + 旁支 filler；tail 有 active 的 u2/a2 + 旁支 filler
const bigRecords = [sessionHead, user("u0", null, "活动第一问"), ai("a0", "u0", "活动第一答")];
const FILLER_TEXT = "填".repeat(4000);
for (let i = 1; i <= 250; i += 1) {
  const id = `f${i}`;
  const parentId = i === 1 ? "a0" : `f${i - 1}`;
  bigRecords.push(i % 2 ? user(id, parentId, `${FILLER_TEXT}${i}`) : ai(id, parentId, `${FILLER_TEXT}${i}`));
}
bigRecords.push(user("u2", "a0", "活动第二问"), ai("a2", "u2", "活动第二答"));
const BIG_FILE = writeJsonl(path.join(tmp, "big-tree.jsonl"), bigRecords);

// W1/M1 报告形内容：历史原文必须完整保留（隐藏与否只由 Web 渲染层按角色决定，不在历史读取里删改）。
const W1_REPORT_JSON = JSON.stringify({
  criteriaSatisfied: [{ id: "criterion-1", status: "satisfied", evidence: "W1_ONLY" }],
  changedFiles: [],
  commandsRun: [],
  noStagedFiles: true,
  diffSummary: "ok",
});
const W1_REPORT_ASSISTANT = ["结果", "", "```acceptance-report", W1_REPORT_JSON, "```"].join("\n");
const W1_REPORT_FILE = writeJsonl(path.join(tmp, "w1-report.jsonl"), [
  sessionHead,
  user("w1p", null, W1_REPORT_JSON),
  ai("w1a", "w1p", W1_REPORT_ASSISTANT),
]);

/** 对一份 sessions-index 模块跑全部断言。 */
function runAssertions(mod) {
  const results = [];
  const ok = (name, pass, detail = "") => results.push({ name, ok: Boolean(pass), detail: String(detail ?? "") });
  const ids = (messages) => messages.map((m) => m.entryId).join(",");

  // ---------- 1. 真树活动路径 ----------
  {
    const h = mod.readHistory(TREE_FILE);
    ok("真树 readHistory 只返回活动路径 u1,a1,u3,a3", ids(h) === "u1,a1,u3,a3", ids(h));
    ok("旁支 u2/a2 不混进历史", !h.some((m) => m.entryId === "u2" || m.entryId === "a2"), ids(h));
    ok(
      "活动路径上重算 turnIndex/messageIndex",
      h.map((m) => m.turnIndex).join(",") === "1,1,2,2" && h.map((m) => m.messageIndex).join(",") === "0,1,1,2",
      `${h.map((m) => m.turnIndex).join(",")} / ${h.map((m) => m.messageIndex).join(",")}`,
    );
    ok("文本按路径顺序（新分支的问答）", h[2]?.text === "新分支问" && h[3]?.text === "新分支答", `${h[2]?.text}/${h[3]?.text}`);
    // 坏样本自证：线性结果（6 条含旁支）必须判红，证明断言不是恒真
    const isActivePath = (list) => ids(list) === "u1,a1,u3,a3" && !list.some((m) => m.entryId === "u2" || m.entryId === "a2");
    const linearSample = ["u1", "a1", "u2", "a2", "u3", "a3"].map((entryId) => ({ entryId }));
    ok(
      "（坏样本自证：线性 6 条含旁支必须判红）",
      isActivePath(h) && !isActivePath(linearSample),
      `good=${isActivePath(h)} bad=${isActivePath(linearSample)}`,
    );
  }

  // ---------- 2. 旧线性文件向后兼容 ----------
  {
    const h = mod.readHistory(LINEAR_FILE);
    ok("无 parentId 的旧文件保持线性 4 条", ids(h) === "l1,l2,l3,l4", ids(h));
  }

  // ---------- 3. leaf = 最后一条非 session 条目（可非 message） ----------
  {
    const h = mod.readHistory(NON_MSG_LEAF_FILE);
    ok("leaf 是 session_info（parentId=a1）⇒ 活动路径只到 a1", ids(h) === "u1,a1", ids(h));
  }

  // ---------- 4. 环 / 缺父安全 ----------
  {
    const missing = mod.readHistory(MISSING_PARENT_FILE);
    ok("缺父：回溯到断点即停（返回孤儿消息本身，不抛）", ids(missing) === "ux", ids(missing));
    const cycle = mod.readHistory(CYCLE_FILE);
    ok("环：不死循环（有界返回路径上的消息）", cycle.length === 2 && ids(cycle) === "ua,ub", ids(cycle));
  }

  // ---------- 5. readHistoryWindowed ----------
  {
    const small = mod.readHistoryWindowed(TREE_FILE);
    ok("小树文件 windowed：truncated=false 且同样活动路径", small.truncated === false && ids(small.messages) === "u1,a1,u3,a3", `${small.truncated} ${ids(small.messages)}`);
    const big = mod.readHistoryWindowed(BIG_FILE);
    ok("大树窗口超限 ⇒ truncated=true（诚实标记）", big.truncated === true, String(big.truncated));
    ok(
      "大树窗口只给活动路径（旁支 filler 不冒充活动路径）",
      ids(big.messages) === "u0,a0,u2,a2",
      `count=${big.messages.length} ids=${ids(big.messages).slice(0, 120)}`,
    );
    const marks = mod.buildMarks(big.messages);
    ok(
      "buildMarks 与活动路径同口径（2 轮 user+ai 刻度）",
      marks.length === 4 && marks.map((m) => `${m.kind}:${m.entryId}`).join(",") === "user:u0,ai:a0,user:u2,ai:a2",
      marks.map((m) => `${m.kind}:${m.entryId}`).join(","),
    );
  }

  // ---------- 6. readFilePreview ----------
  {
    ok("多根树 preview 取活动路径首条 user（不是旧根）", mod.readFilePreview(MULTI_ROOT_FILE) === "新根提问", String(mod.readFilePreview(MULTI_ROOT_FILE)));
    ok("线性文件 preview 仍是首条 user", mod.readFilePreview(LINEAR_FILE) === "老一", String(mod.readFilePreview(LINEAR_FILE)));
    ok("不存在文件 preview ⇒ null", mod.readFilePreview(path.join(tmp, "nope.jsonl")) === null);
  }

  // ---------- 7. W1/M1：报告形内容在历史原文里不丢失 ----------
  {
    const h = mod.readHistory(W1_REPORT_FILE);
    ok(
      "W1 报告形内容：user 粘贴裸 JSON 与 assistant 围栏原文都进历史（渲染层才按角色处理）",
      ids(h) === "w1p,w1a" && h[0]?.text === W1_REPORT_JSON && h[1]?.text === W1_REPORT_ASSISTANT,
      `${ids(h)} / ${h.map((m) => (m.text ?? "").length).join(",")}`,
    );
    ok(
      "W1 报告形内容：preview 取用户粘贴原文（按既有 PREVIEW_MAX 截断，不是 assistant 报告）",
      mod.readFilePreview(W1_REPORT_FILE) === W1_REPORT_JSON.slice(0, 160),
      String(mod.readFilePreview(W1_REPORT_FILE)),
    );
  }

  return results;
}

const MUTANTS = [
  {
    name: "改回线性（activeHistoryRecords 不再沿 parentId 回溯）",
    edits: [{ file: "sessions-index.mjs", find: "messagesFromRecords(activeHistoryRecords(records), {}, { duplicateIds: duplicateEntryIds(records) })", replace: "messagesFromRecords(records, {}, { duplicateIds: duplicateEntryIds(records) })" }],
  },
  {
    name: "leaf 取成第一条非 session 条目（不是最后一条）",
    edits: [{ file: "sessions-index.mjs", find: "for (let i = records.length - 1; i >= 0; i -= 1) {", replace: "for (let i = 0; i < records.length; i += 1) {" }],
  },
];

async function loadMutant(mutant, index) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `pi-hub-history-tree-mut-${index}-`));
  fs.cpSync(SRC, path.join(root, "src"), { recursive: true });
  fs.copyFileSync(PKG, path.join(root, "package.json"));
  const modules = path.join(SRC, "..", "node_modules");
  if (fs.existsSync(modules)) fs.symlinkSync(modules, path.join(root, "node_modules"), "dir");
  for (const { file, find, replace } of mutant.edits) {
    const target = path.join(root, "src", file);
    const source = fs.readFileSync(target, "utf8");
    if (source.split(find).length !== 2) {
      fs.rmSync(root, { recursive: true, force: true });
      throw new Error(`坏样本锚点不唯一/不存在：${mutant.name} ← ${file}`);
    }
    fs.writeFileSync(target, source.replace(find, replace));
  }
  return { module: await import(pathToFileURL(path.join(root, "src", "sessions-index.mjs")).href), cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

async function selftest() {
  let bad = 0;
  const real = runAssertions(await import(pathToFileURL(path.join(SRC, "sessions-index.mjs")).href));
  const baselineRed = real.filter((r) => !r.ok);
  if (baselineRed.length) {
    console.error("[selftest] FAIL 真实实现已经是红的");
    for (const r of baselineRed) console.error(`  - ${r.name} — ${r.detail}`);
    bad += 1;
  } else {
    console.log(`[selftest] 真实实现 ${real.length} 条断言全绿（坏样本才有意义）`);
  }
  for (const [i, mutant] of MUTANTS.entries()) {
    let loaded = null;
    try {
      loaded = await loadMutant(mutant, i);
      const failed = runAssertions(loaded.module).filter((r) => !r.ok);
      if (failed.length) {
        console.log(`[selftest] OK ${mutant.name} → 红（${failed.length} 条失败：${failed.map((r) => r.name).slice(0, 2).join(" / ")}）`);
      } else {
        console.error(`[selftest] FAIL ${mutant.name} → 仍绿`);
        bad += 1;
      }
    } catch (err) {
      console.error(`[selftest] FAIL ${mutant.name} → ${err?.message ?? err}`);
      bad += 1;
    } finally {
      loaded?.cleanup();
    }
  }
  return bad;
}

let exitCode = 0;
try {
  if (SELFTEST) {
    exitCode = (await selftest()) === 0 ? 0 : 1;
  } else {
    const results = runAssertions(await import(pathToFileURL(path.join(SRC, "sessions-index.mjs")).href));
    for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
    const failures = results.filter((r) => !r.ok).length;
    console.log(failures === 0 ? `HISTORY-TREE: OK（${results.length} 条断言）` : `HISTORY-TREE: ${failures} FAILURE(S)`);
    assert.equal(failures, 0);
    exitCode = 0;
  }
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
process.exit(exitCode);
