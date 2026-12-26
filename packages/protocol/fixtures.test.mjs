#!/usr/bin/env node
/**
 * 协议夹具校验（decouple-r3 P / PLAN §2.2）：`protocol/fixtures/**` ↔ `protocol/endpoints.json`。
 *
 * 为什么要有：契约只管「事件/错误码叫什么」，不管「帧长什么样」。三端（web / android / CLI）
 * 各自手写解析代码，样本散落在各自单测里——契约改名后，总有端继续按旧形状喂假帧。
 * 这里把「一条事件/一个错误码一条真实形状样本」做成仓库内的共享夹具，覆盖与归属全部机检。
 *
 * 校验项（每条打印 PASS/FAIL，退出码 0=全绿 / 1=有红）：
 *   1) 目录下每个文件都是合法 JSON；`sse/` `errors/` `connection/` `endpoints/` `i18n/` 之外的文件一律 FAIL（多=FAIL）。
 *      `i18n/` 是跨端 i18n 公共键目录（`common.zh-CN.json` / `common.en.json`，由 `bin/check-i18n-common.mjs` 校验两端）。
 *   2) 覆盖 100%：契约 `events[]` 里 `clients` 非空的每一条必须有 `sse/<type>.json`；
 *      `errors[]` 每一条必须有 `errors/<code>.json`；声明了 `request`/`response` 字段面的端点必须有
 *      `endpoints/<id>.json`（dispatch-r15 P-PROTO）；缺一条 FAIL，多一条 FAIL。
 *   3) 帧归属：`sse/<type>.json` 的 `data.type` 必须等于文件名；`frame` ∈ event/live/gap，
 *      且该等于契约的连接语义（`boundaryFrame` ⇒ live、`gapFrame` ⇒ gap、其余 ⇒ event）；
 *      `event` 在普通帧是 `"message"`、在边界帧是 `""`（边界帧无 `event:` 行）。
 *   4) 错误样本：`body.code` = 文件名；`http` 与契约一致（单值相等 / 多值取其一 / `null` 对 `null`）。
 *   5) 连接样本：`connection/live.json` `gap.json` 的 `frame` + `data.type` 自洽；
 *      另有且仅有一条 `frame:"comment"`（`: ping` 注释帧，无 data）——那是 `heartbeat.frames` 里
 *      `comment-ping` 的真实线上形状，别把注释帧与 data `heartbeat` 帧混为一谈。
 *   6) 只增字段样本（dispatch-r13 §1.4）：`live_sessions` / `session_live` 带 `inactive` + `liveness`。
 *   7) 字段 schema（dispatch-r14 P-SCHEMA）：契约 `events[].fields` 结构合法；每条事件样本负载逐字段
 *      对照 schema（必填缺席 / 类型不符 / null 违反 nullable / 未声明键 = FAIL）。
 *   8) 端点字段样本（dispatch-r15 P-PROTO）：`endpoints/<id>.json` 的 `request` / `response` 逐字段对照
 *      契约 `endpoints[].request|response.fields`（同一套判定；声明了哪一侧就必须有哪一侧，反之不许有）。
 *
 * 用法：node protocol/fixtures.test.mjs [--fixtures <dir>] [--contract <json>]
 *   `--fixtures` 指临时目录（L0 的 `--selftest` 用它喂「缺一条」的坏样本，期望 rc=1）。
 * 不联网、不 spawn 服务、不读 `~/.config`。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { validateContractSchema, validatePayloadAgainstFields } from "./bin/schema.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SELF = fileURLToPath(import.meta.url);
const argv = process.argv.slice(2);
const SELFTEST = argv.includes("--selftest");
const opt = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const FIXTURES = path.resolve(opt("--fixtures", path.join(HERE, "fixtures")));
const CONTRACT_FILE = path.resolve(opt("--contract", path.join(HERE, "endpoints.json")));

/**
 * 阴性控制（dispatch-r13 §1.4）：把只增字段样本改坏（删 inactive）必红。
 * 用临时副本喂给本脚本子进程，真夹具不动；好样本必须绿。
 */
if (SELFTEST) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-fixtures-selftest-"));
  let selftestBad = 0;
  const run = (mutate) => {
    const dir = fs.mkdtempSync(path.join(base, "case-"));
    fs.cpSync(FIXTURES, dir, { recursive: true });
    mutate(dir);
    const res = spawnSync(process.execPath, [SELF, "--fixtures", dir, "--contract", CONTRACT_FILE], { encoding: "utf8" });
    return { status: res.status, out: `${res.stdout ?? ""}${res.stderr ?? ""}` };
  };
  try {
    const good = run(() => {});
    if (good.status !== 0) {
      selftestBad++;
      console.log(`FAIL selftest:好样本应 rc=0，实际 rc=${good.status}\n${good.out.split("\n").slice(-5).join("\n")}`);
    } else {
      console.log("PASS selftest:好样本 rc=0");
    }
    const mutateLiveSessions = (dir) => {
      const file = path.join(dir, "sse/live_sessions.json");
      const doc = JSON.parse(fs.readFileSync(file, "utf8"));
      for (const row of doc?.data?.sessions ?? []) delete row.inactive;
      fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
    };
    const badSnap = run(mutateLiveSessions);
    if (badSnap.status === 1 && badSnap.out.includes("live_sessions.json 行含 inactive")) {
      console.log("PASS selftest:live_sessions 行缺 inactive → 必红 (rc=1)");
    } else {
      selftestBad++;
      console.log(`FAIL selftest:live_sessions 行缺 inactive 仍绿/未命中 (rc=${badSnap.status})`);
      console.log(badSnap.out.split("\n").slice(-6).join("\n"));
    }
    const mutateSessionLive = (dir) => {
      const file = path.join(dir, "sse/session_live.json");
      const doc = JSON.parse(fs.readFileSync(file, "utf8"));
      delete doc.data.inactive;
      fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
    };
    const badDelta = run(mutateSessionLive);
    if (badDelta.status === 1 && badDelta.out.includes("session_live.json 含 inactive")) {
      console.log("PASS selftest:session_live 缺 inactive → 必红 (rc=1)");
    } else {
      selftestBad++;
      console.log(`FAIL selftest:session_live 缺 inactive 仍绿/未命中 (rc=${badDelta.status})`);
      console.log(badDelta.out.split("\n").slice(-6).join("\n"));
    }
    // Q10/H-4 只读观测字段：session_live 缺 waiting/expectWakeCount 必红
    const mutateSessionLiveWaiting = (dir) => {
      const file = path.join(dir, "sse/session_live.json");
      const doc = JSON.parse(fs.readFileSync(file, "utf8"));
      delete doc.data.waiting;
      delete doc.data.expectWakeCount;
      fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
    };
    const badWaiting = run(mutateSessionLiveWaiting);
    if (badWaiting.status === 1 && badWaiting.out.includes("session_live 缺 waiting 布尔 + expectWakeCount 数字")) {
      console.log("PASS selftest:session_live 缺 waiting/expectWakeCount → 必红 (rc=1)");
    } else {
      selftestBad++;
      console.log(`FAIL selftest:session_live 缺 waiting/expectWakeCount 仍绿/未命中 (rc=${badWaiting.status})`);
      console.log(badWaiting.out.split("\n").slice(-6).join("\n"));
    }

    // ----- dispatch-r14 P-SCHEMA：字段 schema 阴控（样本坏 / 契约坏都必须红） -----
    const expectRed = (name, res, needle) => {
      if (res.status === 1 && res.out.includes(needle)) {
        console.log(`PASS selftest:${name} → 必红 (rc=1，命中「${needle}」)`);
      } else {
        selftestBad++;
        console.log(`FAIL selftest:${name} 仍绿/未命中 (rc=${res.status}，needle=${needle})`);
        console.log(res.out.split("\n").slice(-6).join("\n"));
      }
    };
    const mutateWrongType = (dir) => {
      const file = path.join(dir, "sse/session_live.json");
      const doc = JSON.parse(fs.readFileSync(file, "utf8"));
      doc.data.inactive = "false"; // 布尔写成字符串：之前只查 truthy/存在，字段 schema 必须抓住类型
      fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
    };
    const badType = run(mutateWrongType);
    expectRed("session_live.inactive 类型不符（boolean→string）", badType, "sse/session_live.json data.inactive 类型不符");
    const mutateExtraKey = (dir) => {
      const file = path.join(dir, "sse/text_delta.json");
      const doc = JSON.parse(fs.readFileSync(file, "utf8"));
      doc.data.zz_undeclared = 1;
      fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
    };
    const badExtra = run(mutateExtraKey);
    expectRed("text_delta 多出契约未声明键", badExtra, "契约未声明");

    // 契约坏样本：临时契约副本（好夹具不动），跑同一脚本期望 rc=1
    const runBadContract = (mutate) => {
      const doc = JSON.parse(fs.readFileSync(CONTRACT_FILE, "utf8"));
      mutate(doc);
      const file = path.join(base, "bad-contract.json");
      fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
      const res = spawnSync(
        process.execPath,
        [SELF, "--fixtures", FIXTURES, "--contract", file],
        { encoding: "utf8" },
      );
      return { status: res.status, out: `${res.stdout ?? ""}${res.stderr ?? ""}` };
    };
    const missingFields = runBadContract((doc) => {
      const ev = doc.events.find((e) => e.type === "text_delta");
      delete ev.fields;
    });
    expectRed("契约事件删掉 fields", missingFields, "事件 text_delta 缺 fields（clients 非空的事件必须声明字段 schema）");
    const illegalType = runBadContract((doc) => {
      const ev = doc.events.find((e) => e.type === "text_delta");
      ev.fields[0].type = "strng";
    });
    expectRed("契约字段 type 非法", illegalType, "type 非法");

    // ----- dispatch-r15 P-PROTO：端点字段样本阴控（请求/响应两侧各钉必填/类型/null/未声明键） -----
    const mutateEndpoint = (id, mutate) => (dir) => {
      const file = path.join(dir, `endpoints/${id}.json`);
      const doc = JSON.parse(fs.readFileSync(file, "utf8"));
      mutate(doc);
      fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
    };
    const badEpRequired = run(
      mutateEndpoint("health", (doc) => {
        delete doc.response.ok;
      }),
    );
    expectRed("端点样本缺必填字段（health.response.ok）", badEpRequired, "endpoints/health.json response.ok 缺必填字段");
    const badEpType = run(
      mutateEndpoint("session-model", (doc) => {
        doc.response.model = 7;
      }),
    );
    expectRed("端点样本类型不符（session-model.response.model string→number）", badEpType, "endpoints/session-model.json response.model 类型不符");
    const badEpNull = run(
      mutateEndpoint("session-name", (doc) => {
        doc.response.name = null;
      }),
    );
    expectRed("端点样本 null 违反 nullable=false（session-name.response.name）", badEpNull, "endpoints/session-name.json response.name 为 null 但契约 nullable=false");
    const badEpExtra = run(
      mutateEndpoint("workspace", (doc) => {
        doc.response.zz_undeclared = true;
      }),
    );
    expectRed("端点样本多出契约未声明键（workspace.response.zz_undeclared）", badEpExtra, "endpoints/workspace.json response.zz_undeclared 契约未声明");
    const badEpMissing = run((dir) => {
      fs.rmSync(path.join(dir, "endpoints/session-compact.json"));
    });
    expectRed("端点字段样本缺一条（session-compact）", badEpMissing, "缺：session-compact");
    const badEpSide = run(
      mutateEndpoint("files", (doc) => {
        doc.response = { ok: true };
      }),
    );
    expectRed("端点样本给了契约没声明的方向（files.response）", badEpSide, "endpoints/files.json 有 response 但契约未声明 response 字段面");
    const badEpRequest = run(
      mutateEndpoint("session-prompt", (doc) => {
        delete doc.request.text;
        doc.request.zz_undeclared = "x";
      }),
    );
    expectRed("端点样本 request 有未声明键（session-prompt.request.zz_undeclared）", badEpRequest, "endpoints/session-prompt.json request.zz_undeclared 契约未声明");
    // client-audit 04 D3/D4：cwdExists / exists 负向样本必须被 schema 类型校验抓住
    const badCwdExists = run(
      mutateEndpoint("sessions-list", (doc) => {
        doc.response.sessions[0].cwdExists = "false";
      }),
    );
    expectRed("端点样本 cwdExists 类型不符（boolean→string）", badCwdExists, "endpoints/sessions-list.json response.sessions[0].cwdExists 类型不符");
    const badExists = run(
      mutateEndpoint("workspaces", (doc) => {
        doc.response.workspaces[0].exists = 0;
      }),
    );
    expectRed("端点样本 exists 类型不符（boolean→integer）", badExists, "endpoints/workspaces.json response.workspaces[0].exists 类型不符");
    // client-audit 04 E7/E8/E9：能力协商 / 错误封装 / 幂等键样本阴控
    const badCaps = run(
      mutateEndpoint("health", (doc) => {
        delete doc.response.capabilities;
      }),
    );
    expectRed("health 样本缺 capabilities", badCaps, "endpoints/health.json response.capabilities 缺必填字段");
    const badCapsType = run(
      mutateEndpoint("health", (doc) => {
        doc.response.capabilities = "queue-rewrite";
      }),
    );
    expectRed("health 样本 capabilities 类型不符（array→string）", badCapsType, "endpoints/health.json response.capabilities 类型不符");
    const badSessionsCreateReq = run(
      mutateEndpoint("sessions-create", (doc) => {
        delete doc.request;
      }),
    );
    expectRed("sessions-create 样本缺 request（clientRequestId 契约面）", badSessionsCreateReq, "endpoints/sessions-create.json 缺 request");
    const badClientMessageId = run(
      mutateEndpoint("session-prompt", (doc) => {
        doc.request.zz_undeclared = "x";
      }),
    );
    expectRed("session-prompt 样本 request 有未声明键", badClientMessageId, "endpoints/session-prompt.json request.zz_undeclared 契约未声明");
    // client-audit 04 E1 二期：新增高价值端点样本同样逐字段受校验（多键/类型/nullable/请求键阴控）
    const badPluginsExtra = run(
      mutateEndpoint("plugins", (doc) => {
        doc.response.host.zz_undeclared = true;
      }),
    );
    expectRed("plugins 样本 host 多出未声明键", badPluginsExtra, "endpoints/plugins.json response.host.zz_undeclared 契约未声明");
    const badMarksType = run(
      mutateEndpoint("session-marks", (doc) => {
        doc.response.marks[0].turnIndex = "0";
      }),
    );
    expectRed("session-marks 样本 turnIndex 类型不符（integer→string）", badMarksType, "endpoints/session-marks.json response.marks[0].turnIndex 类型不符");
    const badBootInboxExists = run(
      mutateEndpoint("workspaces-boot-inbox-get", (doc) => {
        doc.response.inbox.exists = "false";
      }),
    );
    expectRed("workspaces-boot-inbox-get 样本 exists 类型不符（boolean→string）", badBootInboxExists, "endpoints/workspaces-boot-inbox-get.json response.inbox.exists 类型不符");
    const badCommandRequest = run(
      mutateEndpoint("session-command", (doc) => {
        doc.request.zz_undeclared = "/x";
      }),
    );
    expectRed("session-command 样本 request 有未声明键", badCommandRequest, "endpoints/session-command.json request.zz_undeclared 契约未声明");
    const badBootPutNull = run(
      mutateEndpoint("ops-boot-list-put", (doc) => {
        doc.response.validation.ok = true; // nullable=true 允许非 null；用错类型才红
        doc.response.validation.ok = "true";
      }),
    );
    expectRed("ops-boot-list-put 样本 validation.ok 类型不符（boolean→string）", badBootPutNull, "endpoints/ops-boot-list-put.json response.validation.ok 类型不符");
    const badRelayTurnEnd = run((dir) => {
      const file = path.join(dir, "attach-relay/events.json");
      const doc = JSON.parse(fs.readFileSync(file, "utf8"));
      doc.frames.find((f) => f.event?.type === "turn_end").event.turnIndex = 1;
      fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
    });
    expectRed("attach-relay turn_end 带索引字段", badRelayTurnEnd, "attach-relay/events.json turn_end 不得带索引字段");
    const mutateRelay = (name, mutate) => (dir) => {
      const file = path.join(dir, `attach-relay/${name}`);
      const doc = JSON.parse(fs.readFileSync(file, "utf8"));
      mutate(doc);
      fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
    };
    expectRed(
      "attach-relay hello-ops 缺 ops 数组/非法类型",
      run(mutateRelay("hello-ops.json", (doc) => { doc.ops = "rewind"; })),
      "attach-relay/hello-ops.json hello.ops 必须是非空字符串数组",
    );
    expectRed(
      "attach-relay ready-ops 含空 op",
      run(mutateRelay("ready-ops.json", (doc) => { doc.ops = [""]; })),
      "attach-relay/ready-ops.json ready.ops 必须是非空字符串数组",
    );
    expectRed(
      "attach-relay control 非法 op",
      run(mutateRelay("control.json", (doc) => { doc.op = "fork"; })),
      "attach-relay/control.json control.op 必须为冻结枚举之一",
    );
    expectRed(
      "attach-relay control 缺 requestId",
      run(mutateRelay("control.json", (doc) => { delete doc.requestId; })),
      "attach-relay/control.json control.requestId 必须非空字符串",
    );
    expectRed(
      "attach-relay control_result 成功缺 leafId/text",
      run(mutateRelay("control_result-ok.json", (doc) => { delete doc.leafId; delete doc.text; })),
      "attach-relay/control_result-ok.json control_result.leafId 必须字符串或 null",
    );
    expectRed(
      "attach-relay control_result unchanged/pin 非布尔",
      run(mutateRelay("control_result-unchanged.json", (doc) => { doc.unchanged = "true"; doc.pin = "false"; })),
      "attach-relay/control_result-unchanged.json control_result.unchanged 必须布尔",
    );
    expectRed(
      "attach-relay control_result 错误码未知（不在冻结码域）",
      run(mutateRelay("control_result-error.json", (doc) => { doc.frames[0].error.code = "weird"; })),
      "attach-relay/control_result-error.json control_result.error.code 不在冻结码域",
    );
    expectRed(
      "attach-relay control_result 失败缺 error 对象",
      run(mutateRelay("control_result-error.json", (doc) => { delete doc.frames[1].error; })),
      "attach-relay/control_result-error.json control_result.error 必须对象",
    );
    expectRed(
      "attach-relay leaf_changed 坏类型（leafId 数字）",
      run(mutateRelay("leaf_changed.json", (doc) => { doc.leafId = 9; })),
      "attach-relay/leaf_changed.json leaf_changed.leafId 必须字符串或 null",
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
  console.log(`\nfixtures.test.mjs --selftest：${selftestBad === 0 ? "OK" : `FAIL（${selftestBad} 条）`}`);
  process.exit(selftestBad === 0 ? 0 : 1);
}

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

// 契约字段 schema（dispatch-r14 P-SCHEMA）：结构合法是下面逐字段对照的前提
const schemaProblems = validateContractSchema(contract);
ok("契约字段 schema 合法（events[].fields / endpoints[].request|response.fields）", schemaProblems.length === 0, schemaProblems.slice(0, 6).join("；"));

const listDir = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : null);
const sseDir = path.join(FIXTURES, "sse");
const errDir = path.join(FIXTURES, "errors");
const connDir = path.join(FIXTURES, "connection");
const epDir = path.join(FIXTURES, "endpoints");
const i18nDir = path.join(FIXTURES, "i18n");
const relayDir = path.join(FIXTURES, "attach-relay");
ok("夹具目录存在", fs.existsSync(FIXTURES), FIXTURES);
ok("夹具目录含 sse/ errors/ connection/ endpoints/ i18n/ attach-relay/", [sseDir, errDir, connDir, epDir, i18nDir, relayDir].every((d) => fs.existsSync(d)));

// ---------- 1) 多出来的文件（只许这些目录，档内只许 .json） ----------
const stray = [];
for (const name of listDir(FIXTURES) ?? []) {
  if (!["sse", "errors", "connection", "endpoints", "i18n", "attach-relay"].includes(name)) stray.push(name);
  else if (!fs.statSync(path.join(FIXTURES, name)).isDirectory()) stray.push(name);
}
for (const [label, dir] of [["sse", sseDir], ["errors", errDir], ["connection", connDir], ["endpoints", epDir], ["i18n", i18nDir], ["attach-relay", relayDir]]) {
  for (const name of listDir(dir) ?? []) {
    if (!name.endsWith(".json")) stray.push(`${label}/${name}`);
  }
}
ok("夹具目录只有 sse/ errors/ connection/ endpoints/ i18n/ attach-relay/ 且全是 .json", stray.length === 0, stray.join(", "));

// ---------- 1b) i18n 公共键目录（client-audit 02 R2 P2） ----------
{
  const zhRead = readJson(path.join(i18nDir, "common.zh-CN.json"));
  const enRead = readJson(path.join(i18nDir, "common.en.json"));
  const zh = zhRead.doc;
  const en = enRead.doc;
  const isTable = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((x) => typeof x === "string" && x.length > 0);
  const zhKeys = zh && isTable(zh) ? Object.keys(zh).sort() : [];
  const enKeys = en && isTable(en) ? Object.keys(en).sort() : [];
  ok("i18n 公共键目录含合法 common.zh-CN.json / common.en.json 且键集双向一致", zhKeys.length > 0 && JSON.stringify(zhKeys) === JSON.stringify(enKeys), `zh=${zhKeys.length} en=${enKeys.length}`);
  const placeholderMismatch = zhKeys.filter((k) => {
    const ph = (s) => [...String(s).matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]).sort().join(",");
    return ph(zh[k]) !== ph(en[k]);
  });
  ok("i18n 公共键两侧占位符集合一致", placeholderMismatch.length === 0, placeholderMismatch.slice(0, 5).join(", "));
}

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

// ---------- 2b) 端点字段样本覆盖（dispatch-r15 P-PROTO） ----------
const endpointFixtures = new Set((listDir(epDir) ?? []).filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5)));
const wantedEndpoints = new Set(
  contract.endpoints.filter((e) => e.request !== undefined || e.response !== undefined).map((e) => e.id),
);
const missingEndpoints = [...wantedEndpoints].filter((id) => !endpointFixtures.has(id)).sort();
const extraEndpoints = [...endpointFixtures].filter((id) => !wantedEndpoints.has(id)).sort();
ok(`端点字段样本覆盖契约（${endpointFixtures.size}/${wantedEndpoints.size}）`, missingEndpoints.length === 0, `缺：${missingEndpoints.join(", ")}`);
ok("端点字段样本无多余文件", extraEndpoints.length === 0, `多：${extraEndpoints.join(", ")}`);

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

// ---------- 6) 只增字段样本（dispatch-r13 §1.4） ----------
// 契约摘要声明 live_sessions / session_live 行带 `inactive`（boolean，缺省 false）与 liveness；
// 共享样本必须给出真实形状，否则客户端解析器没有可喂的只增字段样本。
{
  const { doc: lsDoc, err } = readJson(path.join(sseDir, "live_sessions.json"));
  const rows = Array.isArray(lsDoc?.data?.sessions) ? lsDoc.data.sessions : [];
  const problems = [];
  if (!lsDoc) problems.push(`不是合法 JSON：${err ?? ""}`);
  if (!rows.length) problems.push("sessions 为空");
  for (const r of rows) {
    if (typeof r?.inactive !== "boolean") problems.push(`行 ${r?.id ?? "?"} 缺 inactive 布尔`);
    if (typeof r?.liveness !== "string") problems.push(`行 ${r?.id ?? "?"} 缺 liveness`);
  }
  ok("sse/live_sessions.json 行含 inactive 布尔与 liveness（契约只增字段有样本）", problems.length === 0, problems.join("；"));
}
{
  const { doc: slDoc, err } = readJson(path.join(sseDir, "session_live.json"));
  const d = slDoc?.data ?? {};
  const problems = [];
  if (!slDoc) problems.push(`不是合法 JSON：${err ?? ""}`);
  if (typeof d.inactive !== "boolean") problems.push("缺 inactive 布尔");
  if (typeof d.liveness !== "string") problems.push("缺 liveness");
  ok("sse/session_live.json 含 inactive 布尔与 liveness（契约只增字段有样本）", problems.length === 0, problems.join("；"));
}
// ---------- 6b) Q10/H-4 只读观测字段样本（waiting/expectWakeCount，不暴露 ref/deadline） ----------
{
  const { doc: lsDoc } = readJson(path.join(sseDir, "live_sessions.json"));
  const { doc: slDoc } = readJson(path.join(sseDir, "session_live.json"));
  const rows = Array.isArray(lsDoc?.data?.sessions) ? lsDoc.data.sessions : [];
  const d = slDoc?.data ?? {};
  const problems = [];
  for (const r of rows) {
    if (typeof r?.waiting !== "boolean") problems.push(`live_sessions 行 ${r?.id ?? "?"} 缺 waiting 布尔`);
    if (typeof r?.expectWakeCount !== "number") problems.push(`live_sessions 行 ${r?.id ?? "?"} 缺 expectWakeCount 数字`);
  }
  if (typeof d.waiting !== "boolean") problems.push("session_live 缺 waiting 布尔 + expectWakeCount 数字（waiting 缺）");
  if (typeof d.expectWakeCount !== "number") problems.push("session_live 缺 waiting 布尔 + expectWakeCount 数字（expectWakeCount 缺）");
  const payload = JSON.stringify({ live: lsDoc?.data ?? null, delta: d });
  if (/"ref"\s*:|"deadline"\s*:/.test(payload)) problems.push("只读观测字段暴露了 ref/deadline 字段名");
  ok("sse/live_sessions.json 行与 sse/session_live.json 含 waiting 布尔 + expectWakeCount 数字（不暴露 ref/deadline）", problems.length === 0, problems.join("；"));
}

// ---------- 7) 事件样本 ↔ 契约 events[].fields（dispatch-r14 P-SCHEMA） ----------
{
  const problems = [];
  for (const type of [...eventFixtures].sort()) {
    const declared = contract.events.find((e) => e.type === type);
    if (!declared) continue; // 多余样本已在上面判过
    const { doc, err } = readJson(path.join(sseDir, `${type}.json`));
    if (!doc) {
      problems.push(`sse/${type}.json 不是合法 JSON：${err ?? ""}`);
      continue;
    }
    if (!Array.isArray(declared.fields)) {
      problems.push(`sse/${type}.json 的契约事件缺 fields（字段 schema 必须声明，才谈得上逐字段对照）`);
      continue;
    }
    problems.push(...validatePayloadAgainstFields(declared.fields, doc.data, `sse/${type}.json data`));
  }
  ok(
    `事件样本负载逐字段对照契约 fields schema（${eventFixtures.size} 条，必填/类型/nullable/未声明键）`,
    problems.length === 0,
    problems.slice(0, 10).join("；"),
  );
}

// ---------- 8) 端点字段样本 ↔ 契约 endpoints[].request|response.fields（dispatch-r15 P-PROTO） ----------
{
  const problems = [];
  for (const id of [...endpointFixtures].sort()) {
    const declared = contract.endpoints.find((e) => e.id === id);
    if (!declared) continue; // 多余样本已在上面判过
    const { doc, err } = readJson(path.join(epDir, `${id}.json`));
    const at = `endpoints/${id}.json`;
    if (!doc) {
      problems.push(`${at} 不是合法 JSON：${err ?? ""}`);
      continue;
    }
    if (typeof doc.why !== "string" || doc.why.length === 0) problems.push(`${at} 缺 why（样本要用一句话说明它代表哪条分支）`);
    for (const dir of ["request", "response"]) {
      const declaredSide = declared[dir]?.fields;
      const sample = doc[dir];
      if (declaredSide === undefined) {
        if (sample !== undefined) problems.push(`${at} 有 ${dir} 但契约未声明 ${dir} 字段面`);
        continue;
      }
      if (sample === undefined) {
        problems.push(`${at} 缺 ${dir}（契约声明了 ${dir}.fields）`);
        continue;
      }
      problems.push(...validatePayloadAgainstFields(declaredSide, sample, `${at} ${dir}`));
    }
  }
  ok(
    `端点字段样本逐字段对照契约 request/response fields schema（${endpointFixtures.size} 条，必填/类型/nullable/未声明键）`,
    problems.length === 0,
    problems.slice(0, 10).join("；"),
  );
}

// ---------- 9) 漂移字段负向样本（client-audit 04 D3/D4） ----------
{
  const problems = [];
  const { doc: slDoc } = readJson(path.join(epDir, "sessions-list.json"));
  const slRows = Array.isArray(slDoc?.response?.sessions) ? slDoc.response.sessions : [];
  if (!slRows.some((r) => r?.cwdExists === true)) problems.push("sessions-list.json 缺 cwdExists:true 行");
  if (!slRows.some((r) => r?.cwdExists === false)) problems.push("sessions-list.json 缺 cwdExists:false 负向样本");
  const { doc: wsDoc } = readJson(path.join(epDir, "workspaces.json"));
  const wsRows = Array.isArray(wsDoc?.response?.workspaces) ? wsDoc.response.workspaces : [];
  if (!wsRows.some((r) => r?.exists === true)) problems.push("workspaces.json 缺 exists:true 行");
  if (!wsRows.some((r) => r?.exists === false)) problems.push("workspaces.json 缺 exists:false 负向样本");
  ok("端点半样本含 cwdExists:false / exists:false 负向样本（client-audit 04 D3/D4）", problems.length === 0, problems.join("；"));
}

// ---------- 10) 能力协商 / 错误封装 / 幂等键 / 全局流游标样本（client-audit 04 E4/E5/E7/E8/E9） ----------
{
  const problems = [];
  const { doc: hDoc, err: hErr } = readJson(path.join(epDir, "health.json"));
  if (!hDoc) problems.push(`不是合法 JSON：${hErr ?? ""}`);
  const caps = hDoc?.response?.capabilities;
  const declaredCaps = contract.connection?.negotiation?.capabilities ?? [];
  if (!Array.isArray(caps) || caps.length === 0) problems.push("health.json response.capabilities 缺非空数组");
  else {
    for (const c of caps) if (!declaredCaps.includes(c)) problems.push(`health.json capabilities 含契约未声明能力 ${JSON.stringify(c)}`);
    for (const c of declaredCaps) if (!caps.includes(c)) problems.push(`health.json capabilities 缺契约声明能力 ${JSON.stringify(c)}`);
  }
  const { doc: scDoc } = readJson(path.join(epDir, "sessions-create.json"));
  if (typeof scDoc?.request?.clientRequestId !== "string") problems.push("sessions-create.json request 缺 clientRequestId 字符串样本");
  const { doc: spDoc } = readJson(path.join(epDir, "session-prompt.json"));
  if (typeof spDoc?.request?.clientMessageId !== "string") problems.push("session-prompt.json request 缺 clientMessageId 字符串样本");
  const { doc: liveDoc } = readJson(path.join(sseDir, "live.json"));
  if (typeof liveDoc?.data?.sessionsDigest !== "string" || !/^[0-9a-f]{16,64}$/.test(liveDoc.data.sessionsDigest)) {
    problems.push("sse/live.json 缺 sessionsDigest（全局流轻量游标样本，16-64 位小写 hex）");
  }
  ok(
    "能力协商/幂等键/全局流游标样本齐备（health.capabilities / clientRequestId / clientMessageId / live.sessionsDigest）",
    problems.length === 0,
    problems.join("；"),
  );
}

// ---------- 11) attach-relay 协议夹具（与 pi-hub-live-relay contract-check C37 同源对拍） ----------
{
  const problems = [];
  const relayFiles = (listDir(relayDir) ?? []).filter((n) => n.endsWith(".json"));
  const frames = [];
  const extractFrames = (doc) => {
    if (Array.isArray(doc)) return doc;
    if (!doc || typeof doc !== "object") return [];
    if (typeof doc.type === "string") return [doc];
    const out = [];
    const pushValue = (value) => {
      if (Array.isArray(value)) {
        for (const item of value) if (item && typeof item === "object") out.push(item);
      } else if (value && typeof value === "object") out.push(value);
    };
    for (const key of ["hello", "ready", "error", "frames", "events", "samples", "turn_end"]) {
      if (key in doc) pushValue(doc[key]);
    }
    if (out.length === 0 && doc.v !== undefined && doc.type !== undefined) out.push(doc);
    return out;
  };
  const relayEventTypes = ["assistant_start", "thinking_delta", "text_delta", "thinking_end", "text_end", "tool_start", "tool_end", "turn_end"];
  const relayErrorCodes = ["bad_version", "bad_token", "unknown_session", "relay_busy", "frame_too_large"];
  const relayOps = ["rewind"];
  const controlErrorCodes = ["busy", "not_found", "cancelled", "no_host_api", "bad_request"];
  const validOpsField = (ops) => Array.isArray(ops) && ops.every((op) => typeof op === "string" && op.length > 0);
  const seenErrors = new Set();
  const seenEvents = new Set();
  const seenControlErrorCodes = new Set();
  let seenHello = 0;
  let seenReady = 0;
  let seenHelloOps = 0;
  let seenReadyOps = 0;
  let seenLegacyHelloNoOps = 0;
  let seenLegacyReadyNoOps = 0;
  let seenControl = 0;
  let seenControlOk = 0;
  let seenControlUnchanged = 0;
  let seenControlError = 0;
  let seenLeafChanged = 0;
  let seenTruncated = 0;
  for (const name of relayFiles) {
    const { doc, err } = readJson(path.join(relayDir, name));
    const at = `attach-relay/${name}`;
    if (!doc) {
      problems.push(`${at} 不是合法 JSON：${err ?? ""}`);
      continue;
    }
    const extracted = extractFrames(doc);
    if (extracted.length === 0) {
      problems.push(`${at} 无法提取协议帧`);
      continue;
    }
    for (const frame of extracted) {
      frames.push(frame);
      if (frame.v !== 1) problems.push(`${at} v 必须为 1`);
      if (Buffer.byteLength(JSON.stringify(frame), "utf8") > 65536) problems.push(`${at} 帧超过 64KiB 上限`);
      if (frame.type === "hello") {
        seenHello++;
        if (typeof frame.token !== "string" || !frame.token) problems.push(`${at} hello.token 缺`);
        if (typeof frame.sessionId !== "string" || !frame.sessionId) problems.push(`${at} hello.sessionId 缺`);
        if (!Number.isInteger(frame.pid) || frame.pid <= 0) problems.push(`${at} hello.pid 必须正整数`);
        if (typeof frame.cwd !== "string") problems.push(`${at} hello.cwd 必须字符串`);
        if (frame.relayVersion !== 1) problems.push(`${at} hello.relayVersion 必须 1`);
        if ("ops" in frame) {
          if (!validOpsField(frame.ops)) problems.push(`${at} hello.ops 必须是非空字符串数组`);
          else if (frame.ops.includes("rewind")) seenHelloOps++;
        } else seenLegacyHelloNoOps++;
      } else if (frame.type === "ready") {
        seenReady++;
        if (typeof frame.sessionId !== "string" || !frame.sessionId) problems.push(`${at} ready.sessionId 缺`);
        if (!Number.isInteger(frame.epoch) || frame.epoch <= 0) problems.push(`${at} ready.epoch 必须正整数`);
        if (frame.maxFrameBytes !== 65536) problems.push(`${at} ready.maxFrameBytes 必须 65536`);
        if (frame.replayWindow !== 0) problems.push(`${at} ready.replayWindow 必须 0`);
        if ("ops" in frame) {
          if (!validOpsField(frame.ops)) problems.push(`${at} ready.ops 必须是非空字符串数组`);
          else if (frame.ops.includes("rewind")) seenReadyOps++;
        } else seenLegacyReadyNoOps++;
      } else if (frame.type === "control") {
        seenControl++;
        if (typeof frame.requestId !== "string" || !frame.requestId) problems.push(`${at} control.requestId 必须非空字符串`);
        if (typeof frame.op !== "string" || !relayOps.includes(frame.op)) {
          problems.push(`${at} control.op 必须为冻结枚举之一: ${JSON.stringify(frame.op)}`);
        }
        if (typeof frame.entryId !== "string" || !frame.entryId) problems.push(`${at} control.entryId 必须非空字符串`);
      } else if (frame.type === "control_result") {
        if (typeof frame.requestId !== "string" || !frame.requestId) problems.push(`${at} control_result.requestId 必须非空字符串`);
        if (typeof frame.op !== "string" || !relayOps.includes(frame.op)) {
          problems.push(`${at} control_result.op 必须为冻结枚举之一: ${JSON.stringify(frame.op)}`);
        }
        if (typeof frame.ok !== "boolean") {
          problems.push(`${at} control_result.ok 必须布尔`);
        } else if (frame.ok) {
          seenControlOk++;
          if (typeof frame.entryId !== "string" || !frame.entryId) problems.push(`${at} control_result.entryId 必须非空字符串`);
          if (typeof frame.leafId !== "string" && frame.leafId !== null) problems.push(`${at} control_result.leafId 必须字符串或 null`);
          if (typeof frame.text !== "string" && frame.text !== null) problems.push(`${at} control_result.text 必须字符串或 null`);
          if (typeof frame.unchanged !== "boolean") problems.push(`${at} control_result.unchanged 必须布尔`);
          if (typeof frame.pin !== "boolean") problems.push(`${at} control_result.pin 必须布尔`);
          if (frame.unchanged === true) {
            seenControlUnchanged++;
            if (frame.pin !== false) problems.push(`${at} control_result 幂等早退时 pin 必须 false`);
          }
          if (frame.unchanged === false && typeof frame.pin !== "boolean") problems.push(`${at} control_result changed 成功时 pin 必须布尔`);
          if (typeof frame.text === "string" && frame.text.endsWith("\n…[truncated]")) seenTruncated++;
        } else {
          seenControlError++;
          if (frame.error === null || typeof frame.error !== "object" || Array.isArray(frame.error)) {
            problems.push(`${at} control_result.error 必须对象`);
          } else {
            if (typeof frame.error.code !== "string" || !controlErrorCodes.includes(frame.error.code)) {
              problems.push(`${at} control_result.error.code 不在冻结码域: ${JSON.stringify(frame.error.code)}`);
            } else seenControlErrorCodes.add(frame.error.code);
            if (typeof frame.error.message !== "string") problems.push(`${at} control_result.error.message 必须字符串`);
          }
        }
      } else if (frame.type === "leaf_changed") {
        seenLeafChanged++;
        if (typeof frame.entryId !== "string" || !frame.entryId) problems.push(`${at} leaf_changed.entryId 必须非空字符串`);
        if (typeof frame.leafId !== "string" && frame.leafId !== null) problems.push(`${at} leaf_changed.leafId 必须字符串或 null`);
      } else if (frame.type === "error") {
        if (!relayErrorCodes.includes(frame.code)) problems.push(`${at} error.code 不在冻结码域: ${JSON.stringify(frame.code)}`);
        else seenErrors.add(frame.code);
        if (typeof frame.message !== "string") problems.push(`${at} error.message 必须字符串`);
        const codeFromName = name.replace(/^error-/, "").replace(/\.json$/, "");
        if (name.startsWith("error-") && frame.code !== codeFromName) {
          problems.push(`${at} 文件名 error 码与 frame.code 不一致（文件名=${codeFromName}）`);
        }
      } else if (frame.type === "event") {
        const ev = frame.event;
        if (typeof frame.sessionId !== "string" || !frame.sessionId) problems.push(`${at} event.sessionId 缺`);
        if (!Number.isInteger(frame.relaySeq) || frame.relaySeq < 0) problems.push(`${at} event.relaySeq 必须非负整数`);
        if (typeof frame.ts !== "string" || !Number.isFinite(Date.parse(frame.ts))) problems.push(`${at} event.ts 必须 ISO 时间`);
        if (!ev || typeof ev !== "object") {
          problems.push(`${at} event.event 缺`);
          continue;
        }
        if (!relayEventTypes.includes(ev.type)) {
          problems.push(`${at} event.type 不在冻结子集: ${JSON.stringify(ev.type)}`);
          continue;
        }
        seenEvents.add(ev.type);
        if (ev.type === "turn_end") {
          for (const k of ["turnIndex", "messageIndex", "blockIndex", "index"]) {
            if (k in ev) problems.push(`${at} turn_end 不得带索引字段 ${k}`);
          }
          if (ev.usage !== undefined && ev.usage !== null && (typeof ev.usage !== "object" || Array.isArray(ev.usage))) {
            problems.push(`${at} turn_end.usage 必须是对象或 null`);
          }
          if (ev.durationMs !== undefined && (typeof ev.durationMs !== "number" || !Number.isFinite(ev.durationMs) || ev.durationMs < 0)) {
            problems.push(`${at} turn_end.durationMs 必须是非负数`);
          }
        } else {
          if (!Number.isInteger(ev.turnIndex) || ev.turnIndex < 0) problems.push(`${at} ${ev.type}.turnIndex 必须非负整数`);
          if (!Number.isInteger(ev.messageIndex) || ev.messageIndex < 0) problems.push(`${at} ${ev.type}.messageIndex 必须非负整数`);
          if (ev.type === "assistant_start") {
            if (ev.blockIndex !== null) problems.push(`${at} assistant_start.blockIndex 必须 null`);
            if ("index" in ev) problems.push(`${at} assistant_start 不得带 index`);
          } else {
            if (!Number.isInteger(ev.blockIndex) || ev.blockIndex < 0) problems.push(`${at} ${ev.type}.blockIndex 必须非负整数`);
            if (ev.type !== "tool_start" && ev.type !== "tool_end") {
              if (ev.index !== ev.blockIndex) problems.push(`${at} ${ev.type}.index 必须等于 blockIndex`);
            }
          }
        }
      } else if (frame.type !== "ping" && frame.type !== "ack") {
        problems.push(`${at} 未知帧类型 ${JSON.stringify(frame.type)}`);
      }
    }
  }
  if (seenHello < 1) problems.push("attach-relay 缺 hello 帧");
  if (seenReady < 1) problems.push("attach-relay 缺 ready 帧");
  if (seenLegacyHelloNoOps < 1) problems.push("attach-relay 缺不带 ops 的旧 hello 帧（缺省兼容覆盖）");
  if (seenLegacyReadyNoOps < 1) problems.push("attach-relay 缺不带 ops 的旧 ready 帧（缺省兼容覆盖）");
  if (seenHelloOps < 1) problems.push("attach-relay 缺 ops:[\"rewind\"] 的 hello 帧");
  if (seenReadyOps < 1) problems.push("attach-relay 缺 ops:[\"rewind\"] 的 ready 帧");
  for (const code of relayErrorCodes) if (!seenErrors.has(code)) problems.push(`attach-relay 缺 error 码 ${code}`);
  for (const type of relayEventTypes) if (!seenEvents.has(type)) problems.push(`attach-relay 缺事件类型 ${type}`);
  if (seenControl < 1) problems.push("attach-relay 缺 control 帧");
  if (seenControlOk < 1) problems.push("attach-relay 缺 control_result 成功帧");
  if (seenControlUnchanged < 1) problems.push("attach-relay 缺 control_result unchanged 帧");
  if (seenControlError < 1) problems.push("attach-relay 缺 control_result 失败帧");
  for (const code of controlErrorCodes) if (!seenControlErrorCodes.has(code)) problems.push(`attach-relay 缺 control_result.error.code ${code}`);
  if (seenLeafChanged < 1) problems.push("attach-relay 缺 leaf_changed 帧");
  if (seenTruncated < 1) problems.push("attach-relay 缺 text 截断（\\n…[truncated]）样例");
  ok(
    `attach-relay 夹具自检（${relayFiles.length} 文件 / ${frames.length} 帧：hello/ready(+ops)/${seenErrors.size} 错误码/${seenEvents.size} 事件 + control ${seenControl}/control_result ${seenControlOk + seenControlError}/leaf_changed ${seenLeafChanged}）`,
    problems.length === 0,
    problems.slice(0, 10).join("；"),
  );
}

console.log(
  `\nfixtures.test.mjs：事件 ${eventFixtures.size}/${wantedEvents.size}、错误 ${errorFixtures.size}/${wantedErrors.size}、连接 ${connFiles.length}、端点 ${endpointFixtures.size}/${wantedEndpoints.size} —— ` +
    (bad === 0 ? "OK" : `FAIL（${bad} 条）`),
);
process.exit(bad === 0 ? 0 : 1);
