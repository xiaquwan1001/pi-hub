#!/usr/bin/env node
/**
 * `pi-hub-protocol` 形状自证（零依赖，退出码 0=全绿 / 1=有红）。
 *
 * 跑什么：
 *   a) 真契约 `validate()` 必绿，且 id/type/code 唯一、枚举合法；
 *   b) `endpointPath()` 正常路径 / 缺占位参数 / 多余参数 / 未知 id；
 *   c) 5 类坏样本（重复 id / 非法 auth / 未声明 client / 缺占位参数 / protocolVersion 非整数）
 *      ——都对 `structuredClone(contract)` 改一处再跑 `validate()`，必须红；
 *   d) `protocol/fixtures.test.mjs` 的退出码（夹具对契约覆盖 100% + 帧归属 + 错误码样本）。
 *
 * `--selftest` 只是别名（PLAN 的 R 门会这么调），本脚本本来就含坏样本，无额外分支。
 * 用法：node protocol/test.mjs [--selftest]
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { contract, endpoints, endpointsByClient, endpoint, endpointPath, events, eventTypes, errors, errorCodes, validate, ENDPOINTS_BY_ID, PROTOCOL_VERSION } from "./index.mjs";

let bad = 0;
const ok = (name, cond, detail = "") => {
  if (!cond) bad++;
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${!cond && detail ? ` —— ${detail}` : ""}`);
};
const throwsRange = (fn) => {
  try {
    fn();
    return null;
  } catch (err) {
    return err instanceof RangeError ? err.message : `不是 RangeError：${err?.name}`;
  }
};

// ---------- a) 真契约 ----------
const real = validate();
ok("真契约 validate() ok", real.ok, JSON.stringify(real.fail));
ok("真契约 validate() 无 fail 条目", real.fail.length === 0, JSON.stringify(real.fail));

const ids = endpoints().map((e) => e.id);
ok("端点 id 唯一", new Set(ids).size === ids.length);
ok("端点 id 全部非空字符串", ids.every((id) => typeof id === "string" && id.length > 0));
ok("端点表非空且计数与契约一致", endpoints().length === contract.endpoints.length && endpoints().length > 0);

const types = eventTypes();
ok("事件 type 唯一", new Set(types).size === types.length);
ok("事件 id 唯一", new Set(events().map((e) => e.id)).size === events().length);

const codes = errorCodes();
ok("错误码 code 唯一", new Set(codes).size === codes.length);
ok("errorCodes() 与契约一致", codes.length === contract.errors.length && codes.length > 0);

const AUTH = ["none", "primary", "device", "web-cookie", "local"];
const STATUS = ["stable", "legacy", "internal"];
const CLIENTS = ["web", "android", "cli", "admin"];
ok("auth 全部落在允许集合", endpoints().every((e) => AUTH.includes(e.auth)));
ok("端点 status 全部落在允许集合", endpoints().every((e) => STATUS.includes(e.status)));
ok("事件/错误码 status 全部落在允许集合", [...events(), ...errors()].every((e) => ["stable", "legacy"].includes(e.status)));
ok("clients 全部落在允许集合", [...endpoints(), ...events()].every((e) => (e.clients ?? []).every((c) => CLIENTS.includes(c))));

ok("PROTOCOL_VERSION 是正整数且与契约一致", Number.isInteger(PROTOCOL_VERSION) && PROTOCOL_VERSION === contract.protocolVersion);
ok("contract 深冻结（改顶层/嵌套都无效）", Object.isFrozen(contract) && Object.isFrozen(contract.endpoints) && Object.isFrozen(contract.endpoints[0]) && Object.isFrozen(contract.endpoints[0].clients));
ok("ENDPOINTS_BY_ID 是冻结 Map 且覆盖全部端点", ENDPOINTS_BY_ID instanceof Map && Object.isFrozen(ENDPOINTS_BY_ID) && ENDPOINTS_BY_ID.size === endpoints().length);
ok(
  "ENDPOINTS_BY_ID 是只读视图（set/delete/clear 必抛且 size 不变）",
  (() => {
    const before = ENDPOINTS_BY_ID.size;
    const throwers = [
      () => ENDPOINTS_BY_ID.set("hack", {}),
      () => ENDPOINTS_BY_ID.delete([...ENDPOINTS_BY_ID.keys()][0]),
      () => ENDPOINTS_BY_ID.clear(),
    ];
    const allThrow = throwers.every((fn) => {
      try {
        fn();
        return false;
      } catch (err) {
        return err instanceof TypeError;
      }
    });
    return allThrow && ENDPOINTS_BY_ID.size === before && ENDPOINTS_BY_ID.get("hack") === undefined;
  })(),
);

const web = endpointsByClient("web");
ok("endpointsByClient(web) 非空且都标了 web", web.length > 0 && web.every((e) => e.clients.includes("web")));
ok("endpointsByClient(不存在的端) 为空", endpointsByClient("ios").length === 0);
ok("endpoint() 命中 / 未命中", endpoint("health")?.path === "/v1/health" && endpoint("no-such-id") === undefined);

// ---------- b) endpointPath ----------
ok("endpointPath 无占位符", endpointPath("health") === "/v1/health");
ok("endpointPath 填占位符", endpointPath("session-model", { id: "abc" }) === "/v1/sessions/abc/model");
ok("endpointPath 多占位符", endpointPath("session-ui-answer", { id: "s1", uiId: "u9" }) === "/v1/sessions/s1/ui/u9", endpointPath("session-ui-answer", { id: "s1", uiId: "u9" }));
ok("endpointPath 值做 URI 编码", endpointPath("session-detail", { id: "a b" }) === "/v1/sessions/a%20b");

const missMsg = throwsRange(() => endpointPath("session-model", {}));
ok("endpointPath 缺占位参数 → RangeError 且点名缺哪个", typeof missMsg === "string" && missMsg.includes("id"), String(missMsg));
ok("endpointPath 占位参数为空串也算缺", throwsRange(() => endpointPath("session-model", { id: "" })) !== null);
const extraMsg = throwsRange(() => endpointPath("session-model", { id: "abc", nope: 1 }));
ok("endpointPath 多余参数 → RangeError 且点名多余键", typeof extraMsg === "string" && extraMsg.includes("nope"), String(extraMsg));
const unknownMsg = throwsRange(() => endpointPath("no-such-id", { id: "x" }));
ok("endpointPath 未知 id → RangeError 带 id", typeof unknownMsg === "string" && unknownMsg.includes("no-such-id"), String(unknownMsg));

// ---------- c) 5 类坏样本必红（改 clone，不动真契约） ----------
const sample = (mutate) => {
  const doc = structuredClone(contract);
  mutate(doc);
  return validate(doc);
};
const mustFail = (name, res, needle) => {
  const hit = !res.ok && res.fail.some((f) => f.includes(needle));
  ok(`坏样本：${name} → validate() 红`, hit, JSON.stringify(res.fail));
};

mustFail(
  "重复端点 id",
  sample((d) => {
    d.endpoints[1].id = d.endpoints[0].id;
  }),
  "重复",
);
mustFail(
  "非法 auth",
  sample((d) => {
    d.endpoints[0].auth = "token";
  }),
  "auth",
);
mustFail(
  "未声明的 client",
  sample((d) => {
    d.endpoints[0].clients = [...d.endpoints[0].clients, "ios"];
  }),
  "未定义的客户端",
);
mustFail(
  "缺占位参数（path 丢了 :id 留下空段）",
  sample((d) => {
    const i = d.endpoints.findIndex((e) => e.path === "/v1/sessions/:id/model");
    d.endpoints[i].path = "/v1/sessions//model";
  }),
  "path",
);
mustFail(
  "protocolVersion 非整数",
  sample((d) => {
    d.protocolVersion = 1.5;
  }),
  "protocolVersion",
);

// 真契约没被坏样本污染
ok("坏样本跑完真契约仍绿", validate().ok);

// ---------- d) 夹具（decouple-r3 P）：覆盖 100% + 帧归属 + 错误码样本 ----------
const fixturesTest = fileURLToPath(new URL("./fixtures.test.mjs", import.meta.url));
const fx = spawnSync(process.execPath, [fixturesTest], { encoding: "utf8" });
const fxLines = `${fx.stdout ?? ""}${fx.stderr ?? ""}`.trim().split("\n");
const fxFails = fxLines.filter((l) => l.startsWith("FAIL"));
ok(
  "protocol/fixtures.test.mjs rc=0（夹具覆盖 + 帧归属 + 错误码样本）",
  fx.status === 0,
  (fxFails.length ? fxFails.slice(0, 5).join(" / ") : `rc=${fx.status} ${fx.stderr ?? ""}`).trim(),
);
const fxSummary = fxLines.find((l) => l.startsWith("fixtures.test.mjs："));
if (fxSummary) console.log(`     ${fxSummary}`);

console.log(`\nprotocol/test.mjs：${bad === 0 ? "OK" : `FAIL（${bad} 条）`}`);
process.exit(bad === 0 ? 0 : 1);
