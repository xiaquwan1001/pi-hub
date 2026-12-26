#!/usr/bin/env node
/**
 * hub 侧「夜间接力」调用链契约测试（nightly-relay-hub-r1）。
 *
 * 为什么有它：`pi-relay take/close/status`（平板夜间独立跑 agent、06:00 交回 PC）只经 hub 的
 * 五个面：`POST /v1/handoff`、`GET /v1/settings`、`POST /v1/settings`、`GET /v1/sessions?live=1`、
 * `POST /v1/sessions/:id/lease`（另读 `~/.config/pi-hub/token` 与 `listen.json`）。
 * 这里用隔离 hub + 假子进程，按 pi-relay 的真实请求形状（含 `kind:"relay"`）走通并钉住契约；
 * 同时核对 `packages/protocol/endpoints.json` 声明与 `docs/PROTOCOL.md` 的 `live.cap` 口径。
 *
 * 不 spawn 真 pi、不碰本机 6768 生产实例；端到端用临时 CONFIG_DIR / 会话库（_isolate.mjs）。
 */
import "./_isolate.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const { tempDir } = await import("./_isolate.mjs");

// 隔离基线：宿主 shell 可能带 PI_HUB_MAX_LIVE=5；本测要验「三源都未给值 ⇒ 默认 0=不限」
delete process.env.PI_HUB_MAX_LIVE;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
const SUITE = path.dirname(REPO);

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

/** 假会话：实现 handoff / registry / lease / 列表行用到的面（不 spawn）。 */
class FakeSession {
  constructor({ id, cwd, name = null, boot = undefined }) {
    this.id = id;
    this.cwd = cwd;
    this.name = name;
    this.boot = boot === true;
    this.mode = "spawn";
    this.ready = true;
    this.closed = false;
    this.lastActivity = Date.now();
    this.firstUserText = null;
    this.prompts = [];
    this.touchCount = 0;
    this.state = { status: "idle", isStreaming: false, isCompacting: false, model: null, sessionFile: null };
  }
  async start() {}
  async stop(reason = "stopped") {
    this.closed = true;
    this.stopReason = reason;
    this.onClose?.();
  }
  touch() {
    this.touchCount += 1;
    this.lastActivity = Date.now();
  }
  noteUserText(text) {
    if (this.firstUserText) return false;
    const trimmed = typeof text === "string" ? text.trim() : "";
    if (!trimmed) return false;
    this.firstUserText = trimmed;
    return true;
  }
  snapshot() {
    return {
      id: this.id,
      cwd: this.cwd,
      name: this.name,
      firstUserText: this.firstUserText,
      model: null,
      status: this.state.status,
      ready: this.ready,
      isStreaming: this.state.isStreaming,
      isCompacting: this.state.isCompacting,
      sessionFile: null,
      pid: null,
      startedAt: new Date().toISOString(),
      lastActivity: new Date().toISOString(),
    };
  }
  async command(name, payload = {}) {
    if (name === "prompt") {
      this.prompts.push(payload.message);
      this.state.status = "running";
      this.state.isStreaming = true;
      return { disposition: "started" };
    }
    if (name === "abort") {
      this.state.status = "idle";
      this.state.isStreaming = false;
      return {};
    }
    throw new Error(`unsupported command ${name}`);
  }
}

// ---------- A. 契约声明（endpoints.json）与文档口径 ----------
{
  const protocolDir = [process.env.PI_HUB_PROTOCOL_REPO, path.join(REPO, "packages/protocol"), path.join(REPO, "protocol")]
    .filter(Boolean)
    .find((dir) => fs.existsSync(path.join(dir, "endpoints.json")));
  check("找到 packages/protocol/endpoints.json", Boolean(protocolDir), String(protocolDir));
  if (protocolDir) {
    const contract = JSON.parse(fs.readFileSync(path.join(protocolDir, "endpoints.json"), "utf8"));
    // T9 起 /v1/handoff 两端点标 legacy（保留一个发布周期作窄令牌回退），其余 relay 依赖面仍须 stable。
    const required = [
      ["GET", "/v1/sessions", "stable"],
      ["POST", "/v1/sessions", "stable"],
      ["GET", "/v1/settings", "stable"],
      ["POST", "/v1/settings", "stable"],
      ["GET", "/v1/handoff", "legacy"],
      ["POST", "/v1/handoff", "legacy"],
      ["POST", "/v1/sessions/:id/lease", "stable"],
    ];
    for (const [method, p, status] of required) {
      const entry = (contract.endpoints ?? []).find((e) => e.method === method && e.path === p);
      check(`契约声明 ${method} ${p}（${status}, auth=device）`, Boolean(entry) && entry.status === status && entry.auth === "device", entry ? `${entry.id} ${entry.auth}/${entry.status}` : "缺失");
    }
  }
  const doc = fs.readFileSync(path.join(REPO, "docs/PROTOCOL.md"), "utf8");
  check("PROTOCOL.md 标明 live.cap=0 表示不限（relay 不得把 0 当 0 槽位）", /live\.cap=0[^|\n]*不限/.test(doc));
  check("PROTOCOL.md 列明 handoff kind 含 relay", /`auto\|renew\|tool\|relay`/.test(doc));
}

// ---------- B. 隔离 hub 端到端 ----------
const { createHubServer } = await import("../src/server.mjs");
const { mintSessionToken, revokeSessionToken } = await import("../src/session-token.mjs");
const { resolveListen, writeListenFile } = await import("../src/listen.mjs");

const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
const opened = [];
hub.registry.createSession = (opts) => {
  const session = new FakeSession(opts);
  opened.push({ opts, session });
  return session;
};
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;

// pi-relay#hub_tokens 先读 ~/.config/pi-hub/token（隔离后 = PI_HUB_CONFIG_DIR/token）
const tokenFile = path.join(process.env.PI_HUB_CONFIG_DIR, "token");
const relayToken = fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, "utf8").trim() : "";
const auth = { authorization: `Bearer ${relayToken}` };
const api = async (method, p, body, headers = auth) => {
  const res = await fetch(base + p, {
    method,
    headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

const brief = (tag) => `夜间接力 brief（${tag}）：按 PC 留下的 wip 快照接上进度，只动本仓，不 push GitHub、不 force。`;
const CWD = tempDir("nightly-relay-proj");

try {
  // B1. token / listen 配置口径
  check("配置目录 token 文件存在且与 hub 主令牌一致（relay 直接读它）", Boolean(relayToken) && relayToken === hub.token && (fs.statSync(tokenFile).mode & 0o777) === 0o600);
  const noAuth = await api("GET", "/v1/handoff", undefined, {});
  check("未带令牌 GET /v1/handoff ⇒ 401", noAuth.status === 401, String(noAuth.status));
  {
    const emptyDir = tempDir("listen-default");
    const dflt = resolveListen({ env: {}, configDir: emptyDir, interactive: false });
    check("listen 默认 127.0.0.1:6768", dflt.host === "127.0.0.1" && dflt.port === 6768, JSON.stringify({ host: dflt.host, port: dflt.port }));
    writeListenFile({ host: "0.0.0.0", port: 6768 }, emptyDir);
    const fromFile = resolveListen({ env: {}, configDir: emptyDir, interactive: false });
    check("listen.json 被 resolveListen 读取（relay 按它拼 hub_base）", fromFile.host === "0.0.0.0" && fromFile.port === 6768 && fromFile.source === "file");
  }

  // B2. GET/POST /v1/settings（relay 的容量读数 + --raise-cap）
  {
    const got = await api("GET", "/v1/settings");
    check("GET /v1/settings 回 live:{count,cap} 且默认 0=不限", got.status === 200 && got.body?.live?.count === 0 && got.body?.live?.cap === 0 && got.body?.effective?.value === 0, JSON.stringify(got.body?.live));
    const set = await api("POST", "/v1/settings", { maxLive: 4 });
    check("POST /v1/settings {maxLive:4} ⇒ live.cap=4（relay --raise-cap 路径）", set.status === 200 && set.body?.live?.cap === 4 && set.body?.effective?.value === 4, JSON.stringify(set.body?.live));
    const unset = await api("POST", "/v1/settings", { maxLive: null });
    check("POST /v1/settings {maxLive:null} ⇒ 回落默认 0=不限", unset.status === 200 && unset.body?.live?.cap === 0 && unset.body?.effective?.source === "default", JSON.stringify(unset.body?.live));
  }

  // B3. POST /v1/handoff：pi-relay take 的真实 body（无 from，kind=relay，stopOld:false）
  let relayId = null;
  {
    const goal = "接着 PC 的 pi-hub 进度（2026-12-20 夜间接力）";
    const body = { cwd: CWD, brief: brief("首次"), goal, kind: "relay", stopOld: false };
    const first = await api("POST", "/v1/handoff", body);
    relayId = first.body?.id;
    check("POST /v1/handoff（relay 形状）⇒ 201", first.status === 201, `${first.status} ${JSON.stringify(first.body?.error ?? null)}`);
    check("201：kind=relay 原样回显（不静默降级 renew）", first.body?.kind === "relay" && first.body?.dedupe === false, JSON.stringify(first.body?.kind));
    check("201：回 id/cwd/kickoff/session（relay 读 id 与 dedupe）", typeof relayId === "string" && first.body?.cwd === path.resolve(CWD) && first.body?.kickoff === "posted" && first.body?.session?.id === relayId);
    const made = opened.find((o) => o.opts.id === relayId);
    check("handoff spawn 参数：cwd 正确且未误带 boot", made?.opts.cwd === path.resolve(CWD) && made?.opts.boot !== true, JSON.stringify(made?.opts?.boot));
    const kicked = made?.session?.prompts?.[0] ?? "";
    check("kickoff 首行冻结标签 + goal + 原样 brief", kicked.startsWith("【pi:handoff:kickoff】 # ") && kicked.includes(goal) && kicked.includes(brief("首次")));

    const liveBefore = hub.registry.list().length;
    const replay = await api("POST", "/v1/handoff", body);
    check("同 body 重放 ⇒ 200 dedupe=true 且同 id（10min 幂等）", replay.status === 200 && replay.body?.dedupe === true && replay.body?.id === relayId, `${replay.status} ${JSON.stringify(replay.body?.dedupe)}`);
    check("重放不建第二个会话", hub.registry.list().length === liveBefore && opened.length === 1, `${liveBefore} -> ${hub.registry.list().length}`);

    const other = await api("POST", "/v1/handoff", { ...body, brief: brief("第二次") });
    check("换 brief ⇒ 201 新 id", other.status === 201 && other.body?.id !== relayId, String(other.status));

    const short = await api("POST", "/v1/handoff", { ...body, brief: "太短" });
    check("short brief ⇒ 400 brief_too_short（relay 侧要能看到原因）", short.status === 400 && short.body?.error?.code === "brief_too_short", JSON.stringify(short.body));

    const bogus = await api("POST", "/v1/handoff", { ...body, brief: brief("未知 kind"), kind: "bogus" });
    check("未知 kind 仍回落 renew（阴控：不是什么都原样收）", bogus.status === 201 && bogus.body?.kind === "renew", JSON.stringify(bogus.body?.kind));
  }

  // B4. GET /v1/sessions?live=1（relay 用它做「本地已有同 cwd live 会话」去重）
  {
    const live = await api("GET", "/v1/sessions?live=1");
    check("GET /v1/sessions?live=1 ⇒ 200 且列出 handoff 新会话", live.status === 200 && live.body?.live === true && live.body?.sessions?.some((r) => r.id === relayId && r.cwd === path.resolve(CWD)), String(live.body?.sessions?.length));
  }

  // B5. lease：只续活动时间、绝不 spawn；窄令牌放行 lease、禁止 sessions 列表
  {
    const made = opened.find((o) => o.opts.id === relayId);
    const before = made.session.touchCount;
    const lease = await api("POST", `/v1/sessions/${relayId}/lease`);
    check("POST /v1/sessions/:id/lease ⇒ 200 {ok,live:true,status}", lease.status === 200 && lease.body?.ok === true && lease.body?.live === true && typeof lease.body?.status === "string", JSON.stringify(lease.body));
    check("lease 真的 touch 了 live 会话（续活生效）", made.session.touchCount === before + 1, `${before} -> ${made.session.touchCount}`);

    const countBefore = opened.length;
    const unknown = await api("POST", "/v1/sessions/00000000-0000-4000-8000-000000000000/lease");
    check("未知会话 lease ⇒ 200 {ok:true,live:false} 且不 spawn", unknown.status === 200 && unknown.body?.live === false && opened.length === countBefore, JSON.stringify(unknown.body));

    const narrow = mintSessionToken(relayId);
    const narrowLease = await api("POST", `/v1/sessions/${relayId}/lease`, undefined, { authorization: `Bearer ${narrow}` });
    check("会话窄令牌可调 lease", narrowLease.status === 200 && narrowLease.body?.live === true, String(narrowLease.status));
    const narrowList = await api("GET", "/v1/sessions?live=1", undefined, { authorization: `Bearer ${narrow}` });
    check("会话窄令牌禁止 GET /v1/sessions ⇒ 403 session_token_forbidden", narrowList.status === 403 && narrowList.body?.error?.code === "session_token_forbidden", `${narrowList.status} ${JSON.stringify(narrowList.body?.error?.code)}`);
    revokeSessionToken(relayId);
  }

  // B6. boot 位（开机拉起通道）仍在：只认布尔 true，回合处回显 false
  {
    const booted = await api("POST", "/v1/sessions", { cwd: CWD, boot: true });
    const last = opened[opened.length - 1];
    check("POST /v1/sessions {boot:true} ⇒ 201 boot:true 且透传到 spawn", booted.status === 201 && booted.body?.boot === true && last?.opts?.boot === true, JSON.stringify({ status: booted.status, boot: booted.body?.boot }));
    const nonBool = await api("POST", "/v1/sessions", { cwd: CWD, boot: "1" });
    const last2 = opened[opened.length - 1];
    check('POST /v1/sessions {boot:"1"} ⇒ boot:false（只认布尔真值）', nonBool.status === 201 && nonBool.body?.boot === false && last2?.opts?.boot !== true, JSON.stringify(nonBool.body?.boot));
  }
} finally {
  await hub.close();
}

console.log(failures === 0 ? "NIGHTLY-RELAY-CONTRACT: OK" : `NIGHTLY-RELAY-CONTRACT: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
