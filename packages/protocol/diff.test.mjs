#!/usr/bin/env node
/**
 * 契约 diff 的门自测（decouple-r4 §4.2）：`protocol/bin/diff.mjs` 的判别力。
 *
 * 每条判据都配「好样本必须绿 / 坏样本必须红」：只测红会漏掉「恒红」，只测绿会漏掉「恒绿」。
 * 基线契约直接取仓库真契约（只改被检验的那一处），所以样本不会与真实契约漂开。
 *
 * 退出码：0=全 PASS / 1=有 FAIL。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIFF = path.join(HERE, "bin/diff.mjs");
const BASE = JSON.parse(fs.readFileSync(path.join(HERE, "endpoints.json"), "utf8"));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-diff-test-"));

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const clone = () => JSON.parse(JSON.stringify(BASE));
let seq = 0;
const run = (oldDoc, newDoc) => {
  const oldFile = path.join(tmp, `old-${seq}.json`);
  const newFile = path.join(tmp, `new-${seq}.json`);
  seq++;
  fs.writeFileSync(oldFile, JSON.stringify(oldDoc));
  fs.writeFileSync(newFile, JSON.stringify(newDoc));
  const res = spawnSync(process.execPath, [DIFF, oldFile, newFile], { encoding: "utf8" });
  return { status: res.status, out: `${res.stdout ?? ""}${res.stderr ?? ""}` };
};

try {
  // 1) 同一份契约 = additive/一致
  check("同一份契约 rc=0（additive）", run(clone(), clone()).status === 0);

  // 2) 新增端点 = 只增（老客户端不调它就不受影响）
  {
    const next = clone();
    next.endpoints.push({ ...next.endpoints[0], id: "brand-new-endpoint", path: "/v1/brand-new" });
    const res = run(clone(), next);
    check("新增端点 rc=0（只增）", res.status === 0);
    check("新增端点输出 additive", /additive endpoint/.test(res.out), res.out.split("\n")[0]);
  }

  // 3) 删端点 = 破坏（且没升版本 ⇒ 红）
  {
    const next = clone();
    const victim = next.endpoints[0].id;
    next.endpoints = next.endpoints.filter((e) => e.id !== victim);
    const res = run(clone(), next);
    check(`删端点 ${victim} rc=1`, res.status === 1);
    check("删端点输出 BREAKING + 指出没升 protocolVersion", /BREAKING endpoint/.test(res.out) && /没 \+1/.test(res.out), res.out.split("\n")[0]);
  }

  // 4) 删端点但升了版本 = 破坏仍 rc=1（破坏是事实，版本升了也要人审矩阵行）
  {
    const next = clone();
    next.endpoints = next.endpoints.slice(1);
    next.protocolVersion = BASE.protocolVersion + 1;
    const res = run(clone(), next);
    check("删端点 + protocolVersion+1 仍 rc=1（破坏不许静默）", res.status === 1);
  }

  // 5) 改端点方法 = 破坏
  {
    const next = clone();
    next.endpoints[0] = { ...next.endpoints[0], method: next.endpoints[0].method === "GET" ? "POST" : "GET" };
    const res = run(clone(), next);
    check("改端点方法 rc=1", res.status === 1, res.out.split("\n")[0]);
  }

  // 6) 删事件 / 删错误码 = 破坏
  {
    const noEvent = clone();
    const ev = noEvent.events[0].type;
    noEvent.events = noEvent.events.slice(1);
    check(`删事件 type=${ev} rc=1`, run(clone(), noEvent).status === 1);

    const noCode = clone();
    const code = noCode.errors[0].code;
    noCode.errors = noCode.errors.slice(1);
    check(`删错误码 ${code} rc=1`, run(clone(), noCode).status === 1);
  }

  // 7) 连接层数值改了 = 破坏（客户端断网判死/退避的唯一依据）
  {
    const next = clone();
    next.connection.stream.heartbeat.silenceMs += 1000;
    const res = run(clone(), next);
    check("改 connection.stream.heartbeat.silenceMs rc=1", res.status === 1);
    check("输出指出 connection 字段", /BREAKING connection/.test(res.out), res.out.split("\n")[0]);
  }

  // 7b) 能力清单（connection.negotiation.capabilities）：新增能力 = 只增（不升 protocolVersion）；删能力 = 破坏
  {
    const next = clone();
    next.connection.negotiation.capabilities.push("zz-selftest-capability");
    const res = run(clone(), next);
    check("能力清单新增能力 rc=0（只增，不升版本）", res.status === 0 && /additive connection.*新增能力 zz-selftest-capability/.test(res.out), res.out.split("\n")[0]);
    const dropped = clone();
    dropped.connection.negotiation.capabilities = dropped.connection.negotiation.capabilities.slice(0, -1);
    const resDropped = run(clone(), dropped);
    check("能力清单删能力 rc=1（破坏）", resDropped.status === 1 && /BREAKING connection.*删掉能力/.test(resDropped.out), resDropped.out.split("\n")[0]);
  }

  // 8) 只增变更却把版本跳 2 代 = 红（版本双轨：只增只允许不变或 +1）
  {
    const next = clone();
    next.endpoints.push({ ...next.endpoints[0], id: "extra-ep", path: "/v1/extra-ep" });
    next.protocolVersion = BASE.protocolVersion + 2;
    check("只增但 protocolVersion 跳 2 代 rc=1", run(clone(), next).status === 1);
  }

  // 9) 坏输入 = unknown（2），不是静默绿
  {
    const oldFile = path.join(tmp, "bad-old.json");
    const newFile = path.join(tmp, "bad-new.json");
    fs.writeFileSync(oldFile, "{ not json");
    fs.writeFileSync(newFile, JSON.stringify(clone()));
    const res = spawnSync(process.execPath, [DIFF, oldFile, newFile], { encoding: "utf8" });
    check("坏 JSON rc=2（unknown）", res.status === 2);
  }
  {
    const res = spawnSync(process.execPath, [DIFF], { encoding: "utf8" });
    check("缺参数 rc=2（用法错误）", res.status === 2);
  }

  // 10b) 字段 schema（dispatch-r14 P-SCHEMA）：新增字段只增 / 改类型与删字段破坏
  {
    const next = clone();
    next.events.find((e) => e.type === "agent_end").fields.push({ name: "zzAdded", type: "string", required: false });
    const res = run(clone(), next);
    check("事件新增字段 schema 路径 rc=0（只增）", res.status === 0 && /additive event-schema/.test(res.out), res.out.split("\n")[0]);

    const changed = clone();
    changed.events.find((e) => e.type === "agent_end").fields[1].type = "string";
    const resChanged = run(clone(), changed);
    check("事件字段 schema 改类型 rc=1（破坏）", resChanged.status === 1 && /BREAKING event-schema/.test(resChanged.out), resChanged.out.split("\n")[0]);

    const removed = clone();
    removed.events.find((e) => e.type === "agent_end").fields = removed.events.find((e) => e.type === "agent_end").fields.slice(0, 1);
    const resRemoved = run(clone(), removed);
    check("事件字段 schema 删字段 rc=1（破坏）", resRemoved.status === 1 && /删掉字段 willRetry/.test(resRemoved.out), resRemoved.out.split("\n")[0]);

    const epAdded = clone();
    epAdded.endpoints.find((e) => e.id === "session-inactive").request.fields.push({ name: "zzAdded", type: "string", required: false });
    const resEp = run(clone(), epAdded);
    check("端点新增 request 字段 schema 路径 rc=0（只增）", resEp.status === 0 && /additive endpoint-schema/.test(resEp.out), resEp.out.split("\n")[0]);

    const epChanged = clone();
    epChanged.endpoints.find((e) => e.id === "session-inactive").request.fields[0].nullable = true;
    const resEpChanged = run(clone(), epChanged);
    check("端点 request 字段 schema 改 nullable rc=1（破坏）", resEpChanged.status === 1 && /BREAKING endpoint-schema/.test(resEpChanged.out), resEpChanged.out.split("\n")[0]);
  }

  // 10) --json 输出可解析且 verdict 与退出码一致
  {
    const next = clone();
    next.events = next.events.slice(1);
    const oldFile = path.join(tmp, "json-old.json");
    const newFile = path.join(tmp, "json-new.json");
    fs.writeFileSync(oldFile, JSON.stringify(clone()));
    fs.writeFileSync(newFile, JSON.stringify(next));
    const res = spawnSync(process.execPath, [DIFF, oldFile, newFile, "--json"], { encoding: "utf8" });
    let parsed = null;
    try {
      parsed = JSON.parse(res.stdout);
    } catch {
      /* 下面判红 */
    }
    check("--json 输出可解析且 verdict=breaking", parsed?.verdict === "breaking" && res.status === 1);
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures ? `\nPROTOCOL-DIFF: FAIL (${failures})` : "\nPROTOCOL-DIFF: OK");
process.exit(failures ? 1 : 0);
