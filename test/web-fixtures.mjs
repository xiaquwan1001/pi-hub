#!/usr/bin/env node
/**
 * web 侧协议夹具消费测试（decouple-r3 lane W2，PLAN §1 G5/G8）。
 *
 * 为什么需要：`protocol/fixtures/` 里的样本如果只有服务端自己跑，网页端「认不认这些帧」没人证明
 * ——契约声明 `clients` 含 web，但真实解析路径（`web/stream.js` 的帧 → 游标/回调）从没吃过它们。
 * 这里用**生成物**（`web/protocol.generated.js`）+ 真控制器把每个样本过一遍：
 *   A 生成常量与契约一致：EVENT_TYPES / ERROR_CODES / CONNECTION / PROTOCOL_VERSION 全部由契约派生
 *     （生成器自己的字节同步由 `gen-protocol --check` 钉，这里验「消费方读到的值也是契约值」）。
 *   B 每个 `sse/<event>.json` 的 `data.type` ∈ EVENT_TYPES（契约改名 ⇒ 样本或常量先红）。
 *   C 每个 `errors/<code>.json` 的 `body.code` ∈ ERROR_CODES，且 `http` 是数字。
 *   D 连接样本过真控制器：`live` 触发 onLive（携 since/epoch）、`gap` 触发 onGap（携 oldestSeq/latestSeq）
 *     且不当作业务事件交付；`heartbeat` 这类 data 心跳帧作为普通事件交付；`comment-ping` 无 data ⇒
 *     浏览器 EventSource 根本不会交付（断言样本形状，不假装喂得进去）。
 *
 * 不联网、不启 hub；假 EventSource 与假时钟只在本文件里（与 test/web-stream.mjs 同口径）。
 * 退出码 0=全过 / 1=有 FAIL。用法：node test/web-fixtures.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.resolve(HERE, "..");
const PROTOCOL = path.resolve(HUB, "..", "pi-hub-protocol");
const WEB = path.resolve(HUB, "..", "pi-hub-web");
const FIX = path.join(PROTOCOL, "fixtures");
const contract = JSON.parse(fs.readFileSync(path.join(PROTOCOL, "endpoints.json"), "utf8"));
const generated = await import("../../pi-hub-web/protocol.generated.js");
/** 生成物导出的是冻结**数组**（JSON 顺序稳定）；这里只做集合查询。 */
const EVENT_TYPES = new Set(generated.EVENT_TYPES);
const ERROR_CODES = new Set(generated.ERROR_CODES);
const { createStream } = await import("../../pi-hub-web/stream.js");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const listDir = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort() : []);

// ---------- A 生成常量 = 契约派生 ----------
const contractEvents = contract.events.map((e) => e.type).sort();
const contractCodes = contract.errors.map((e) => e.code).sort();
check(
  "A1 PROTOCOL_VERSION = 契约 protocolVersion",
  generated.PROTOCOL_VERSION === contract.protocolVersion,
  `${generated.PROTOCOL_VERSION} vs ${contract.protocolVersion}`,
);
check(
  "A2 EVENT_TYPES = 契约 events[].type",
  JSON.stringify([...generated.EVENT_TYPES].sort()) === JSON.stringify(contractEvents),
  `generated=${generated.EVENT_TYPES.length} contract=${contractEvents.length}`,
);
check(
  "A3 ERROR_CODES = 契约 errors[].code",
  JSON.stringify([...generated.ERROR_CODES].sort()) === JSON.stringify(contractCodes),
  `generated=${generated.ERROR_CODES.length} contract=${contractCodes.length}`,
);
const conn = contract.connection.stream;
check(
  "A4 CONNECTION = 契约 connection.stream 派生值",
  generated.CONNECTION.silenceMs === conn.heartbeat.silenceMs &&
    generated.CONNECTION.heartbeatMs === conn.heartbeat.intervalMs &&
    generated.CONNECTION.ringMax === conn.replay.ringMax &&
    generated.CONNECTION.reconnect.baseMs === conn.reconnect.baseMs &&
    generated.CONNECTION.reconnect.maxMs === conn.reconnect.maxMs &&
    JSON.stringify(generated.CONNECTION.reconnect.giveUpOn) === JSON.stringify(conn.reconnect.giveUpOn),
  JSON.stringify(generated.CONNECTION),
);
// stream.js 必须真的从生成物取（常量名不变，值同源：判据在 gate --lane w2 的静态断言 + 这里）
const streamSrc = fs.readFileSync(path.join(WEB, "stream.js"), "utf8");
check(
  "A5 stream.js 常量为生成契约派生（不是手写数字）",
  /export const FRAME_SILENCE_MS = CONNECTION\.silenceMs;/.test(streamSrc) &&
    /export const RECONNECT_BASE_MS = CONNECTION\.reconnect\.baseMs;/.test(streamSrc) &&
    /export const RECONNECT_MAX_MS = CONNECTION\.reconnect\.maxMs;/.test(streamSrc),
);

// ---------- B 事件样本 ----------
const sseFiles = listDir(path.join(FIX, "sse"));
const badEvents = [];
for (const name of sseFiles) {
  const fixture = readJson(path.join(FIX, "sse", name));
  const type = fixture?.data?.type;
  // gap/live 也是契约事件：它们的样本 frame 就是自己的帧类型（无 `event:` 行），其余事件必须 `event`
  if (!["event", "live", "gap"].includes(fixture.frame)) badEvents.push(`${name}: frame 未知（${fixture.frame}）`);
  else if (!EVENT_TYPES.has(type)) badEvents.push(`${name}: data.type=${type} 不在 EVENT_TYPES`);
  else if (fixture.frame !== "event" && fixture.frame !== type) badEvents.push(`${name}: frame=${fixture.frame} 与 data.type=${type} 不一致`);
}
check(`B 每个 sse 样本的 data.type ∈ EVENT_TYPES（${sseFiles.length} 条）`, badEvents.length === 0, badEvents.join(", "));
check("B2 夹具覆盖契约里 clients 非空的事件", sseFiles.length === contract.events.filter((e) => (e.clients ?? []).length > 0).length);

// ---------- C 错误样本 ----------
const errFiles = listDir(path.join(FIX, "errors"));
const badErrors = [];
for (const name of errFiles) {
  const fixture = readJson(path.join(FIX, "errors", name));
  const code = fixture?.body?.code;
  if (!ERROR_CODES.has(code)) badErrors.push(`${name}: body.code=${code} 不在 ERROR_CODES`);
  // 契约把「HTTP 层不直接出现」的 code 的 http 记为 null（boot_config_invalid / unknown_anchor 等）
  const declared = contract.errors.find((e) => e.code === code)?.http ?? null;
  // 契约可用数组表示「同一 code 多种 HTTP 状态」（如 invalid_code = [400,401]）
  const okHttp = Array.isArray(declared) ? declared.includes(fixture.http) : fixture.http === declared;
  if (!okHttp) badErrors.push(`${name}: http=${fixture.http}，契约是 ${JSON.stringify(declared)}`);
}
check(`C 每个 errors 样本的 body.code ∈ ERROR_CODES（${errFiles.length} 条）`, badErrors.length === 0, badErrors.join(", "));
check("C2 错误样本覆盖契约 errors[]", errFiles.length === contract.errors.length);

// ---------- D 连接样本过真控制器 ----------
class FakeEventSource {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.onmessage = null;
    this.onopen = null;
    this.onerror = null;
    FakeEventSource.instances.push(this);
  }
  close() {}
  push(payload, id = "") {
    this.onmessage?.({ data: JSON.stringify(payload), lastEventId: id === "" ? "" : String(id) });
  }
}

function runFrames(frames, { firstConnect = true } = {}) {
  FakeEventSource.instances.length = 0;
  const log = [];
  const stream = createStream({
    url: "/v1/sessions/fixture/events",
    since: 0,
    EventSourceImpl: FakeEventSource,
    setTimeoutImpl: () => 1,
    clearTimeoutImpl: () => {},
    handlers: {
      onEvent: (payload) => log.push({ kind: "event", type: payload?.type }),
      onLive: (info) => log.push({ kind: "live", since: info.since }),
      onGap: (gap) => log.push({ kind: "gap", oldestSeq: gap.oldestSeq, latestSeq: gap.latestSeq }),
      onReload: () => log.push({ kind: "reload" }),
    },
  });
  stream.start();
  const source = FakeEventSource.instances.at(-1);
  // 夹具描述的是「边界之后」的帧：先推一帧 data live 建边界（首连回放段会被丢弃，这里要实时段）。
  source.onopen?.({});
  if (firstConnect) source.push({ type: "live", since: 0, epoch: "e" }, "");
  for (const frame of frames) source.push(frame, frame.__id ?? "");
  return log;
}

const connDir = path.join(FIX, "connection");
const live = readJson(path.join(connDir, "live.json"));
const gap = readJson(path.join(connDir, "gap.json"));
const ping = readJson(path.join(connDir, "comment-ping.json"));
const heartbeat = readJson(path.join(FIX, "sse", "heartbeat.json"));

{
  const log = runFrames([live.data]);
  // 先有一帧建立边界的 live（since=0），再喂样本：取最后一帧 onLive 验样本自己的 since/epoch。
  const lives = log.filter((e) => e.kind === "live");
  check("D1 live 样本触发 onLive（since 来自帧本身）", lives.at(-1)?.since === live.data.since, JSON.stringify(lives));
}
{
  const log = runFrames([gap.data, live.data]);
  const hit = log.find((e) => e.kind === "gap");
  check(
    "D3 gap 样本触发 onGap（oldestSeq/latestSeq 透传）",
    Boolean(hit) && hit.oldestSeq === gap.data.oldestSeq && hit.latestSeq === gap.data.latestSeq,
    JSON.stringify(hit),
  );
  check("D4 gap 不是业务事件", !log.some((e) => e.kind === "event" && e.type === "gap"));
  const gapAt = log.findIndex((e) => e.kind === "gap");
  const reloadAt = log.findIndex((e) => e.kind === "reload");
  const lastLive = log.map((e) => e.kind).lastIndexOf("live");
  check(
    "D5 gap 之后依次是 reload 与 live（控制器归零 + 全量重拉，见 test/web-stream.mjs）",
    gapAt >= 0 && reloadAt > gapAt && lastLive > gapAt,
    log.map((e) => e.kind).join(","),
  );
}
{
  const log = runFrames([heartbeat.data]);
  check("D6 data 心跳帧按普通事件交付（ServiceWorker/SSE 都吃得到）", log.some((e) => e.kind === "event" && e.type === "heartbeat"));
}
check(
  "D7 comment-ping 样本无 data（浏览器 EventSource 不交付注释帧）",
  ping.frame === "comment" && ping.data === null,
  JSON.stringify(ping.frame),
);

console.log(failures ? `\nWEB-FIXTURES: FAIL (${failures})` : "\nWEB-FIXTURES: OK");
process.exit(failures ? 1 : 0);
