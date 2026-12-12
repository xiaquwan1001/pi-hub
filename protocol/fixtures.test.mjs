#!/usr/bin/env node
/**
 * 协议夹具校验（decouple-r3 P / PLAN §2.2）：`protocol/fixtures/**` ↔ `protocol/endpoints.json`。
 *
 * 为什么要有：契约只管「事件/错误码叫什么」，不管「帧长什么样」。三端（web / android / CLI）
 * 各自手写解析代码，样本散落在各自单测里——契约改名后，总有端继续按旧形状喂假帧。
 * 这里把「一条事件/一个错误码一条真实形状样本」做成仓库内的共享夹具，覆盖与归属全部机检。
 *
 * 校验项（每条打印 PASS/FAIL，退出码 0=全绿 / 1=有红）：
 *   1) 目录下每个文件都是合法 JSON；`sse/` `errors/` `connection/` 之外的文件一律 FAIL（多=FAIL）。
 *   2) 覆盖 100%：契约 `events[]` 里 `clients` 非空的每一条必须有 `sse/<type>.json`；
 *      `errors[]` 每一条必须有 `errors/<code>.json`；缺一条 FAIL，多一条 FAIL。
 *   3) 帧归属：`sse/<type>.json` 的 `data.type` 必须等于文件名；`frame` ∈ event/live/gap，
 *      且该等于契约的连接语义（`boundaryFrame` ⇒ live、`gapFrame` ⇒ gap、其余 ⇒ event）；
 *      `event` 在普通帧是 `"message"`、在边界帧是 `""`（边界帧无 `event:` 行）。
 *   4) 错误样本：`body.code` = 文件名；`http` 与契约一致（单值相等 / 多值取其一 / `null` 对 `null`）。
 *   5) 连接样本：`connection/live.json` `gap.json` 的 `frame` + `data.type` 自洽；
 *      另有且仅有一条 `frame:"comment"`（`: ping` 注释帧，无 data）——那是 `heartbeat.frames` 里
 *      `comment-ping` 的真实线上形状，别把注释帧与 data `heartbeat` 帧混为一谈。
 *
 * 用法：node protocol/fixtures.test.mjs [--fixtures <dir>] [--contract <json>]
 *   `--fixtures` 指临时目录（L0 的 `--selftest` 用它喂「缺一条」的坏样本，期望 rc=1）。
 * 不联网、不 spawn 服务、不读 `~/.config`。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const FIXTURES = path.resolve(opt("--fixtures", path.join(HERE, "fixtures")));
const CONTRACT_FILE = path.resolve(opt("--contract", path.join(HERE, "endpoints.json")));

let bad = 0;
const ok = (name, cond, detail = "") => {
  if (!cond) bad++;
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${!cond && detail ? ` —— ${detail}` : ""}`);
};

const readJson = (file) => {
  try {
    return { doc: JSON.parse(fs.readFileSync(file, "utf8")), err: null };
  } catch (err) {
    return { doc: null, err: err.message };
  }
};

const contractRead = readJson(CONTRACT_FILE);
ok("契约可解析", contractRead.doc !== null, `${CONTRACT_FILE}：${contractRead.err ?? ""}`);
if (!contractRead.doc) {
  console.log(`\nfixtures.test.mjs：FAIL（契约不可用，${bad} 条）`);
  process.exit(1);
}
const contract = contractRead.doc;

const listDir = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : null);
const sseDir = path.join(FIXTURES, "sse");
const errDir = path.join(FIXTURES, "errors");
const connDir = path.join(FIXTURES, "connection");
ok("夹具目录存在", fs.existsSync(FIXTURES), FIXTURES);
ok("夹具目录含 sse/ errors/ connection/", [sseDir, errDir, connDir].every((d) => fs.existsSync(d)));

// ---------- 1) 多出来的文件（只许三档目录，档内只许 .json） ----------
const stray = [];
for (const name of listDir(FIXTURES) ?? []) {
  if (!["sse", "errors", "connection"].includes(name)) stray.push(name);
  else if (!fs.statSync(path.join(FIXTURES, name)).isDirectory()) stray.push(name);
}
for (const [label, dir] of [["sse", sseDir], ["errors", errDir], ["connection", connDir]]) {
  for (const name of listDir(dir) ?? []) {
    if (!name.endsWith(".json")) stray.push(`${label}/${name}`);
  }
}
ok("夹具目录只有 sse/ errors/ connection/ 且全是 .json", stray.length === 0, stray.join(", "));

// ---------- 2) 覆盖 100% ----------
const eventFixtures = new Set((listDir(sseDir) ?? []).filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5)));
const errorFixtures = new Set((listDir(errDir) ?? []).filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5)));
const wantedEvents = new Set(contract.events.filter((e) => Array.isArray(e.clients) && e.clients.length > 0).map((e) => e.type));
const wantedErrors = new Set(contract.errors.map((e) => e.code));
const missingEvents = [...wantedEvents].filter((t) => !eventFixtures.has(t)).sort();
const extraEvents = [...eventFixtures].filter((t) => !wantedEvents.has(t)).sort();
const missingErrors = [...wantedErrors].filter((c) => !errorFixtures.has(c)).sort();
const extraErrors = [...errorFixtures].filter((c) => !wantedErrors.has(c)).sort();
ok(`事件样本覆盖契约（${eventFixtures.size}/${wantedEvents.size}）`, missingEvents.length === 0, `缺：${missingEvents.join(", ")}`);
ok("事件样本无多余文件", extraEvents.length === 0, `多：${extraEvents.join(", ")}`);
ok(`错误样本覆盖契约（${errorFixtures.size}/${wantedErrors.size}）`, missingErrors.length === 0, `缺：${missingErrors.join(", ")}`);
ok("错误样本无多余文件", extraErrors.length === 0, `多：${extraErrors.join(", ")}`);
ok(
  "事件样本数量 = 契约 events[] 里 clients 非空的条数",
  eventFixtures.size === wantedEvents.size,
  `样本 ${eventFixtures.size} / 契约 ${wantedEvents.size}`,
);

// ---------- 3) 帧归属 ----------
const stream = contract.connection?.stream ?? {};
const boundaryFrame = stream.resume?.boundaryFrame;
const gapFrame = stream.replay?.gapFrame;
ok("契约声明了 boundaryFrame/gapFrame（帧归属的判据）", typeof boundaryFrame === "string" && typeof gapFrame === "string");
const FRAME_VALUES = new Set(["event", boundaryFrame, gapFrame].filter(Boolean));

for (const type of [...eventFixtures].sort()) {
  const file = path.join(sseDir, `${type}.json`);
  const { doc, err } = readJson(file);
  const at = `sse/${type}.json`;
  if (!doc) {
    ok(`${at} 合法 JSON`, false, err);
    continue;
  }
  const problems = [];
  if (doc.data === null || typeof doc.data !== "object" || Array.isArray(doc.data)) problems.push("data 不是对象");
  else if (doc.data.type !== type) problems.push(`data.type = ${JSON.stringify(doc.data.type)}，应为 ${JSON.stringify(type)}`);
  if (!FRAME_VALUES.has(doc.frame)) problems.push(`frame = ${JSON.stringify(doc.frame)}（允许 ${[...FRAME_VALUES].join("/")}）`);
  const wantFrame = type === boundaryFrame ? boundaryFrame : type === gapFrame ? gapFrame : "event";
  if (doc.frame !== wantFrame) problems.push(`frame = ${JSON.stringify(doc.frame)}，该事件按契约应为 ${JSON.stringify(wantFrame)}`);
  const wantEvent = doc.frame === "event" ? "message" : "";
  if (doc.event !== wantEvent) problems.push(`event = ${JSON.stringify(doc.event)}，frame=${doc.frame} 时应为 ${JSON.stringify(wantEvent)}`);
  ok(`${at} 帧形状与契约归属一致`, problems.length === 0, problems.join("；"));
}

// ---------- 4) 错误样本 ----------
const httpOf = (h) => (h === null ? null : Array.isArray(h) ? [...h].sort((a, b) => a - b) : h);
for (const code of [...errorFixtures].sort()) {
  const file = path.join(errDir, `${code}.json`);
  const { doc, err } = readJson(file);
  const at = `errors/${code}.json`;
  const declared = contract.errors.find((e) => e.code === code);
  if (!doc) {
    ok(`${at} 合法 JSON`, false, err);
    continue;
  }
  const problems = [];
  if (!declared) problems.push("契约里没有这个 code（多余样本）");
  if (doc.body === null || typeof doc.body !== "object") problems.push("body 不是对象");
  else {
    if (doc.body.code !== code) problems.push(`body.code = ${JSON.stringify(doc.body.code)}，应为 ${JSON.stringify(code)}`);
    if (typeof doc.body.error !== "string" || doc.body.error.length === 0) problems.push("body.error 不是非空字符串（客户端要渲染它）");
  }
  if (declared) {
    // 契约 http 可能是 null（HTTP 层不出现）/ 单值 / 多值数组（同一 code 多个状态码都有）。
    const got = httpOf(doc.http);
    const want = httpOf(declared.http);
    const consistent = Array.isArray(want) ? want.includes(got) : got === want;
    if (!consistent) problems.push(`http = ${JSON.stringify(doc.http)}，契约 ${JSON.stringify(declared.http)}`);
  }
  ok(`${at} code/http 与契约一致`, problems.length === 0, problems.join("；"));
}

// ---------- 5) 连接样本 ----------
const connFiles = (listDir(connDir) ?? []).filter((n) => n.endsWith(".json"));
ok("连接样本 3 条（live / gap / 注释帧）", connFiles.length === 3, connFiles.join(", "));
for (const name of connFiles) {
  const { doc, err } = readJson(path.join(connDir, name));
  const at = `connection/${name}`;
  if (!doc) {
    ok(`${at} 合法 JSON`, false, err);
    continue;
  }
  const problems = [];
  if (typeof doc.why !== "string" || doc.why.length === 0) problems.push("缺 why（样本要用一句话说明它代表哪条时序）");
  if (doc.frame === "comment") {
    // `: ping` 注释帧：线上就是一行注释，没有 data。
    if (doc.data !== null) problems.push("注释帧不该有 data");
  } else if (doc.frame === boundaryFrame || doc.frame === gapFrame) {
    if (doc.data === null || typeof doc.data !== "object") problems.push("data 不是对象");
    else if (doc.data.type !== doc.frame) problems.push(`data.type = ${JSON.stringify(doc.data.type)}，应等于 frame ${JSON.stringify(doc.frame)}`);
  } else problems.push(`frame = ${JSON.stringify(doc.frame)}（允许 ${boundaryFrame}/${gapFrame}/comment）`);
  ok(`${at} 形状自洽`, problems.length === 0, problems.join("；"));
}
const connFrames = connFiles.map((n) => readJson(path.join(connDir, n)).doc?.frame).filter(Boolean);
ok(`连接样本含 boundaryFrame ${boundaryFrame}`, connFrames.includes(boundaryFrame));
ok(`连接样本含 gapFrame ${gapFrame}`, connFrames.includes(gapFrame));
ok("连接样本含注释心跳帧（comment-ping）", connFrames.includes("comment"));

console.log(
  `\nfixtures.test.mjs：事件 ${eventFixtures.size}/${wantedEvents.size}、错误 ${errorFixtures.size}/${wantedErrors.size}、连接 ${connFiles.length} —— ` +
    (bad === 0 ? "OK" : `FAIL（${bad} 条）`),
);
process.exit(bad === 0 ? 0 : 1);
