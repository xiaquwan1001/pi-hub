#!/usr/bin/env node
// 端到端冒烟：起 hub → 列会话 → 建会话 → 订阅 SSE → prompt → 收到文本增量与 settled → 关闭
//
// 隔离：这里会 spawn 真 pi。`./_isolate.mjs` 必须排在所有 `../src/*` 之前 import ——
// 它把 config/uploads/session 目录指到一次性临时根，避免污染用户真实会话库与 token。
// （历史教训：不做隔离时本机真实会话库被塞进 241 个冒烟会话，客户端列表被挤满。）
import { tempDir, writeSessionFixture } from "./_isolate.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createHubServer } from "../src/server.mjs";
import { listSessions } from "../src/sessions-index.mjs";
import { ownerPath } from "../src/session-owner.mjs";
import * as integrityCore from "pi-session-integrity/core";

const MODEL = process.env.PI_HUB_SMOKE_MODEL || "custom.ustc-pool/ustc-dsf";
const CWD = process.env.PI_HUB_SMOKE_CWD || tempDir("cwd");
const PROMPT = process.env.PI_HUB_SMOKE_PROMPT || "只回复两个字：收到";

fs.mkdirSync(CWD, { recursive: true });
// 隔离后真库里没有别的会话：自己造一个非 live 夹具，保住「只读不 spawn」与
// 「delete 锁 409」两条断言（否则它们会静默降级成 SKIP）。
if (!process.env.PI_HUB_SMOKE_CWD) {
  writeSessionFixture("00000000-0000-4000-8000-0000000000f1", tempDir("fixture-project"));
}

const hub = createHubServer();
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };
const api = async (method, p, body) => {
  const res = await fetch(base + p, {
    method,
    headers: { ...auth, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
};

/**
 * 在隔离的 agentDir 夹具里起一个子 hub，返回它 `/v1/plugins` 的 host.extensions。
 * 为什么开子进程：AGENT_DIR 是模块期常量（src/server.mjs），同进程换不了。
 */
async function hostExtensionsFromFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-hostfix-"));
  const agent = path.join(dir, "agent");
  const outside = path.join(dir, "outside");
  const exts = path.join(agent, "extensions");
  fs.mkdirSync(path.join(exts, "inner"), { recursive: true });
  fs.writeFileSync(path.join(exts, "inner", "index.js"), "export default {};\n");
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "index.js"), "export default {};\n");
  fs.symlinkSync(outside, path.join(exts, "linked"));
  fs.writeFileSync(path.join(exts, "notes.txt"), "not an extension\n");
  // B1b 夹具：settings.json 声明一个相对路径出界包（不依赖本机真实 settings 是否含此类条目）
  fs.writeFileSync(path.join(agent, "settings.json"), JSON.stringify({ packages: ["../outside"] }));
  const root = path.resolve(import.meta.dirname, "..");
  const script = `
    import { createHubServer } from ${JSON.stringify(path.join(root, "src", "server.mjs"))};
    const hub = createHubServer();
    const addr = await hub.listen({ port: 0, host: "127.0.0.1" });
    const res = await fetch("http://127.0.0.1:" + addr.port + "/v1/plugins", {
      headers: { authorization: "Bearer " + hub.token },
    });
    const body = await res.json();
    process.stdout.write(JSON.stringify({ extensions: body.host?.extensions ?? [], settingsPackages: body.host?.settingsPackages ?? [] }));
    await hub.close();
  `;
  const out = await new Promise((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      env: {
        ...process.env,
        PI_HUB_AGENT_DIR: agent,
        PI_HUB_CONFIG_DIR: path.join(dir, "config"),
        PI_HUB_UPLOAD_DIR: path.join(dir, "uploads"),
        PI_HUB_PORT: "0",
        PI_HUB_HOST: "127.0.0.1",
        // 夹具子进程的 stdout 要当 JSON 解析：宿主 env 里可能带着 PI_HUB_ACCESS_LOG=1
        // （从 hub 子进程里跑 gate 就是这样），访问日志会混进 stdout 把 JSON.parse 弄挂。
        PI_HUB_ACCESS_LOG: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks = [];
    const errs = [];
    child.stdout.on("data", (c) => chunks.push(c));
    child.stderr.on("data", (c) => errs.push(c));
    child.on("close", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      try {
        const parsed = JSON.parse(text);
        resolve({ list: parsed.extensions ?? [], settings: parsed.settingsPackages ?? [], outsideTarget: outside });
      } catch {
        resolve({ list: [], settings: [], outsideTarget: outside, error: Buffer.concat(errs).toString("utf8").slice(0, 300) });
      }
    });
  }).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
  return out;
}

const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

try {
  const health = await api("GET", "/v1/health");
  check("health", health.ok === true, `live=${health.liveSessions}`);
  check(
    "health.protocolVersion = 契约顶层 protocolVersion（客户端据此判断契约能力）",
    health.protocolVersion === JSON.parse(fs.readFileSync(new URL("../../pi-hub-protocol/endpoints.json", import.meta.url), "utf8")).protocolVersion,
    String(health.protocolVersion),
  );
  check("health.sessionLock = owner（写保护真源是 owner 指针）", health.sessionLock === "owner", String(health.sessionLock));
  check(
    "health 的写保护字段只剩 sessionLock 一个（旧版本面已退役）",
    Object.keys(health).filter((k) => k.startsWith("sessionLock")).join(",") === "sessionLock",
    Object.keys(health).filter((k) => k.startsWith("sessionLock")).join(","),
  );

  const unauth = await fetch(base + "/v1/sessions");
  check("auth rejects missing token", unauth.status === 401, `status=${unauth.status}`);

  // 回归：配对上线后主令牌仍是「无签名可用」（curl/CI/旧手机的回退路径）
  const masterNoSig = await fetch(base + "/v1/health", { headers: auth });
  const masterNoSigBody = await masterNoSig.json().catch(() => null);
  check(
    "master token works without device signature",
    masterNoSig.status === 200 && masterNoSigBody?.ok === true && masterNoSigBody?.error?.code !== "bad_signature",
    `status=${masterNoSig.status} code=${masterNoSigBody?.error?.code ?? "-"}`,
  );

  // GET /v1/reach：网页端新手向导的唯一数据源（地址必须来自真实绑定值 + 网卡探测）
  const reach = await api("GET", "/v1/reach");
  check(
    "reach shape",
    Array.isArray(reach.candidates) &&
      reach.candidates.length >= 3 &&
      reach.candidates.every((c) => typeof c.url === "string" && typeof c.mode === "string" && typeof c.usable === "boolean"),
    `modes=${(reach.candidates ?? []).map((c) => c.mode).join(",")}`,
  );
  check(
    "health.listen 报真实绑定值（status 靠它纠正配置漂移）",
    health.listen?.host === "127.0.0.1" && health.listen?.port === address.port,
    JSON.stringify(health.listen),
  );
  check(
    "reach 用真实端口且本机地址可用",
    reach.port === address.port && reach.candidates.some((c) => c.mode === "loopback" && c.url === `http://127.0.0.1:${address.port}`),
    `port=${reach.port} want=${address.port}`,
  );
  check("reach 带 firstRun 判据", typeof reach.firstRun === "boolean", `firstRun=${reach.firstRun}`);
  const reachNoAuth = await fetch(base + "/v1/reach");
  check("reach 需鉴权（不裸奔内网 IP）", reachNoAuth.status === 401, `status=${reachNoAuth.status}`);

  const list = await api("GET", "/v1/sessions");
  check("sessions listed from disk", Array.isArray(list.sessions), `count=${list.sessions.length}`);

  // id 唯一性是客户端的硬需求：重复 id 在 LazyColumn 里 = Key already used 直接崩
  // （真坑：同一 UUID 的会话文件在多个项目目录各一份；子代理 artifact `*_worker_transcript.jsonl` 被文件名解析成 id "transcript"）
  const ids = (list.sessions ?? []).map((s) => s.id);
  const dupIds = ids.filter((id, i) => ids.indexOf(id) !== i);
  // 幽灵行：既没有 cwd/createdAt 也没有 name/preview（子代理 artifact 被当成会话时的形状）
  const ghosts = (list.sessions ?? []).filter((s) => !s.cwd && !s.createdAt && !s.name && !s.preview).map((s) => s.id);
  // model 必须是字符串别名（provider/id 或磁盘上的 id）；整段 JSON 对象会被客户端当字符串吞下去
  const badModel = (list.sessions ?? []).filter((s) => s.model !== null && typeof s.model !== "string").map((s) => s.id);
  check("sessions model is string", badModel.length === 0, `bad=${JSON.stringify(badModel.slice(0, 3))}`);
  check(
    "sessions ids unique",
    dupIds.length === 0 && ghosts.length === 0,
    `dup=${JSON.stringify(dupIds.slice(0, 3))} ghosts=${JSON.stringify(ghosts.slice(0, 3))}`,
  );

  const created = await api("POST", "/v1/sessions", { cwd: CWD, model: MODEL });
  const id = created.session.id;
  check("session spawned", Boolean(id), `id=${id} pid=${created.session.pid} model=${created.session.model?.id ?? MODEL}`);

  /** @type {any[]} */
  const events = [];
  const controller = new AbortController();
  const sseRes = await fetch(`${base}/v1/sessions/${id}/events?since=0`, {
    headers: auth,
    signal: controller.signal,
  });
  check("SSE opened", sseRes.ok && sseRes.body, `status=${sseRes.status}`);

  const sseDone = (async () => {
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
          if (!dataLine) continue;
          const ev = JSON.parse(dataLine.slice(6));
          events.push(ev);
          if (ev.type === "settled") return;
        }
      }
    } catch (err) {
      if (err.name !== "AbortError") log("sse error", err.message);
    }
  })();

  // 等 ready 再发 prompt
  for (let i = 0; i < 100 && !events.some((e) => e.type === "ready"); i++) await new Promise((r) => setTimeout(r, 100));
  check("ready event", events.some((e) => e.type === "ready"));
  // 回放边界：`live` 必须到达（EventSource 看不到 `: live` 注释，只能靠这个 data 帧），
  // 它之前的帧一律是环形缓冲回放（本例就是 spawn 时的 `ready`），之后才是新事件。
  {
    const liveAt = events.findIndex((e) => e.type === "live");
    const liveCount = events.filter((e) => e.type === "live").length;
    check("回放边界 live 帧只有一帧", liveCount === 1, `count=${liveCount}`);
    check("live 帧带 since=0", events[liveAt]?.since === 0, `since=${events[liveAt]?.since}`);
    // C3：默认加载主机扩展后，扩展可能在 ready 前就发出 ui_notify 等启动通知，
    // 它们同样是回放缓冲里的旧事件。判据改为“live 之前包含 ready 且还没有 prompt 产生的正文”。
    const before = events.slice(0, liveAt).map((e) => e.type);
    check(
      "live 之前的帧是回放（含 ready，无 prompt 正文）",
      liveAt > 0 && before.includes("ready") && !before.some((t) => t === "text_delta" || t === "assistant_message"),
      `before=${before.join(",") || "(空)"}`,
    );
  }

  const prompt = await api("POST", `/v1/sessions/${id}/prompt`, { text: PROMPT });
  check("prompt accepted", prompt.disposition === "started" || prompt.disposition === "queued", `disposition=${prompt.disposition}`);

  const deadline = Date.now() + 120000;
  while (!events.some((e) => e.type === "settled") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  controller.abort();

  const dels = events.filter((e) => e.type === "text_delta");
  const final = events.filter((e) => e.type === "assistant_message");
  const text = dels.map((e) => e.delta).join("") || (final.at(-1)?.text ?? "");
  check("text deltas streamed", dels.length > 0, `deltas=${dels.length}`);
  check("agent settled", events.some((e) => e.type === "settled"));
  // live 边界之后才是新事件：settled 必须排在边界帧后面（否则回放/实时会混）
  check(
    "新事件在 live 边界之后",
    events.findIndex((e) => e.type === "settled") > events.findIndex((e) => e.type === "live"),
    `liveAt=${events.findIndex((e) => e.type === "live")} settledAt=${events.findIndex((e) => e.type === "settled")}`,
  );
  check("reply non-empty", Boolean(text), `reply=${JSON.stringify(text.slice(0, 40))}`);

  // 重连语义：游标超前（since 远大于最新 seq）时回放必须为空，且必先发 `gap` 帧
  // （契约 `connection.stream.replay.gapFrame`：中间那段已不可回放，客户端游标作废、全量重拉）。
  // 网页端就是靠「since=lastSeq ⇒ 回放里只剩断线期间的新事件」来避免重复渲染。
  {
    const ctl = new AbortController();
    const res = await fetch(`${base}/v1/sessions/${id}/events?since=999999`, { headers: auth, signal: ctl.signal });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const got = [];
    const until = Date.now() + 1200;
    while (Date.now() < until && got.length < 5) {
      const { value, done } = await Promise.race([
        reader.read(),
        new Promise((r) => setTimeout(() => r({ value: null, done: false }), 200)),
      ]);
      if (done) break;
      if (!value) continue;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
        if (!dataLine) continue;
        got.push({ ev: JSON.parse(dataLine.slice(6)), hasId: frame.split("\n").some((l) => l.startsWith("id: ")) });
      }
    }
    ctl.abort();
    const types = got.map((g) => g.ev.type);
    const gapFrame = got.find((g) => g.ev.type === "gap");
    const liveFrames = got.filter((g) => g.ev.type === "live");
    const statusFrames = got.filter((g) => g.ev.type === "status");
    // 头帧只允许 `gap`（游标超前/滚掉）或 `live`（正常从游标回放）；之后紧跟的当前状态补帧
    // （`status`、无 id、不占 seq）是设计内契约：长工具执行期间没有新事件，新订阅的客户端只能靠
    // 这帧知道「还在跑」（2026-12-10 用户报）。所以判据是「回放里不含任何带 seq 的会话事件」
    // + 「边界帧、补帧各恰好一帧」，而不是「只有一帧」。
    const replayed = got.filter((g) => g.hasId || g.ev.seq !== undefined);
    const head = got[0]?.ev?.type;
    check(
      "重连回放为空（头帧 gap/live + 状态补帧各一，无带 seq 帧）",
      Boolean(head) && (head === "gap" || head === "live") && liveFrames.length === 1 && statusFrames.length === 1 && replayed.length === 0,
      `frames=${types.join(",")} live=${liveFrames.length} status=${statusFrames.length} replayed=${replayed.length}`,
    );
    // 游标超前必发 gap：客户端只能靠它知道「你缺的那段不可回放」，并据 oldestSeq/latestSeq 报缺多少。
    // gap 无 `id:`（不占 seq）+ 必须在 live 前面（网页/安卓都把 live 之前的帧当回放段丢弃）。
    check(
      "游标超前发出 gap 帧（带 oldestSeq/latestSeq、无 id、在 live 之前）",
      Boolean(gapFrame) &&
        gapFrame.ev.since === 999999 &&
        Number.isFinite(gapFrame.ev.oldestSeq) &&
        Number.isFinite(gapFrame.ev.latestSeq) &&
        gapFrame.ev.latestSeq < 999999 &&
        !gapFrame.hasId &&
        got.findIndex((g) => g.ev.type === "gap") < got.findIndex((g) => g.ev.type === "live"),
      gapFrame
        ? `oldestSeq=${gapFrame.ev.oldestSeq} latestSeq=${gapFrame.ev.latestSeq} since=${gapFrame.ev.since} hasId=${gapFrame.hasId} frames=${types.join(",")}`
        : `(无 gap) frames=${types.join(",") || "(空)"}`,
    );
    check("边界帧不带 id（不污染 seq）", liveFrames.length === 1 ? !liveFrames[0].hasId : false);
    check("状态补帧也不带 id（不污染 seq）", statusFrames.every((g) => !g.hasId));
    // 发过 gap 时 live 的 since 就是「游标作废点」（= 当时的 latestSeq），否则原样回显请求的 since。
    const expectedSince = gapFrame ? gapFrame.ev.latestSeq : 999999;
    check(
      "边界帧回显 since",
      liveFrames[0]?.ev?.since === expectedSince,
      `since=${liveFrames[0]?.ev?.since} expect=${expectedSince} gap=${Boolean(gapFrame)}`,
    );
  }

  const state = await api("GET", `/v1/sessions/${id}/state`);
  check("state idle", state.state.status === "idle", `status=${state.state.status}`);

  const history = await api("GET", `/v1/sessions/${id}/history?limit=5`);
  check("history readable", (history.messages ?? []).length > 0, `source=${history.source} messages=${(history.messages ?? []).length}`);

  const commands = await api("GET", "/v1/commands");
  check("commands listed", (commands.commands ?? []).length > 0 && commands.commands.every((c) => typeof c.source === "string"), `count=${(commands.commands ?? []).length}`);

  // /v1/extensions：形状 + 每条路径的 ok 必须与磁盘真值一致（ok 恒 true 或恒 false 都要红）
  const exts = await api("GET", "/v1/extensions");
  const extList = Array.isArray(exts.extensions) ? exts.extensions : [];
  const extShapeOk = extList.every(
    (e) => typeof e.path === "string" && e.path.startsWith("/") && typeof e.ok === "boolean" && (e.ok || typeof e.error === "string"),
  );
  const extTruthOk = extList.every((e) => e.ok === fs.existsSync(e.path));
  // C3：默认 mode=all（不传 --no-extensions）；显式/关闭模式下才是 --no-extensions + -e 白名单。
  const extModeOk =
    exts.mode === "all" ? !(exts.extras ?? []).includes("--no-extensions") : (exts.extras ?? []).includes("--no-extensions");
  check(
    "extensions listed",
    extShapeOk && extTruthOk && ["all", "explicit", "none"].includes(exts.mode) && extModeOk,
    `count=${extList.length} ok=${extList.filter((e) => e.ok).length} extras=${JSON.stringify(exts.extras)} source=${exts.source} mode=${exts.mode}`,
  );

  // ---- B1-1：/v1/plugins 主机只读清单（契约 PLAN §3） ----
  const plugins = await api("GET", "/v1/plugins");
  const hostExt = Array.isArray(plugins.host?.extensions) ? plugins.host.extensions : [];
  // 本机真值只校验形状（条目数随用户装法变化，不能拿它当判据）；
  // 「symlink 出界条目不许被剔除」这条不变量改由下面的夹具子进程确定性验证。
  const hostExtShapeOk = hostExt.every(
    (e) =>
      typeof e.path === "string" &&
      e.path.startsWith("/") &&
      typeof e.exists === "boolean" &&
      typeof e.realPath === "string" &&
      typeof e.outsideAgentDir === "boolean" &&
      (e.exists ? e.ok === true : e.ok === false),
  );
  check(
    "plugins host extensions shape",
    hostExtShapeOk,
    `count=${hostExt.length} outside=${hostExt.filter((e) => e.outsideAgentDir).length}`,
  );
  const fixtureExt = await hostExtensionsFromFixture();
  // 夹具：一个仓内实目录 + 一个指向仓外的 symlink + 一个非扩展文件（必须被忽略）
  const byName = Object.fromEntries((fixtureExt.list ?? []).map((e) => [e.name, e]));
  const fixtureOk =
    Boolean(byName.inner && byName.linked) &&
    !byName["notes.txt"] &&
    byName.inner.exists === true &&
    byName.inner.outsideAgentDir === false &&
    byName.linked.exists === true &&
    byName.linked.outsideAgentDir === true &&
    byName.linked.realPath === fixtureExt.outsideTarget;
  check(
    "plugins host extensions fixture (symlink outside survives)",
    fixtureOk,
    `names=${Object.keys(byName).join(",") || "-"} linkedOutside=${byName.linked?.outsideAgentDir}`,
  );
  const hubMirrors = JSON.stringify(plugins.hub?.loaded) === JSON.stringify(exts.extensions) &&
    JSON.stringify(plugins.hub?.extras) === JSON.stringify(exts.extras) &&
    plugins.hub?.source === exts.source;
  check(
    "plugins hub mirrors /v1/extensions",
    hubMirrors,
    `loaded=${plugins.hub?.loaded?.length} source=${plugins.hub?.source}`,
  );
  const pluginCounts = plugins.host?.counts ?? {};
  check(
    "plugins counts + caps",
    ["skills", "prompts", "themes", "mcpServers"].every((k) => typeof pluginCounts[k] === "number") &&
      [hostExt, plugins.host?.settingsPackages ?? [], plugins.host?.npmPackages ?? [], plugins.host?.localPackages ?? []].every(
        (list) => list.length <= 200,
      ),
    `counts=${JSON.stringify(pluginCounts)} errors=${plugins.host?.errors?.length ?? "?"}`,
  );
  // B1b：settingsPackages 必须保留全部声明项，出界相对路径不剔（用 plugins.host.agentDir 读同一份 settings.json）
  const settingsFile = path.join(plugins.host?.agentDir ?? path.join(os.homedir(), ".pi", "agent"), "settings.json");
  const settingsJson = fs.existsSync(settingsFile) ? JSON.parse(fs.readFileSync(settingsFile, "utf8")) : {};
  const declaredPackages = Array.isArray(settingsJson.packages) ? settingsJson.packages : [];
  const settingsPackages = Array.isArray(plugins.host?.settingsPackages) ? plugins.host.settingsPackages : [];
  check(
    "plugins settingsPackages declared kept",
    settingsPackages.length === declaredPackages.length,
    `count=${settingsPackages.length} declared=${declaredPackages.length}`,
  );
  // B1b 的「出界相对路径」形状改由隔离夹具确定性验证（真实 settings 可能是 0 条，不再依赖本机环境）。
  const fixtureSettings = Array.isArray(fixtureExt.settings) ? fixtureExt.settings : [];
  const outsideSettings = fixtureSettings.filter((p) => p.outsideAgentDir === true);
  check(
    "plugins settingsPackages outside relative (fixture)",
    outsideSettings.length === 1 &&
      outsideSettings.every(
        (p) =>
          typeof p.source === "string" &&
          p.source === "../outside" &&
          typeof p.path === "string" &&
          p.path.startsWith("/") &&
          typeof p.realPath === "string" &&
          p.realPath === fixtureExt.outsideTarget &&
          p.exists === true,
      ),
    `outside=${outsideSettings.length}`,
  );

  // ---- A1-P0-1 哨兵：非 live 的只读 GET 不得 spawn（/v1/health.liveSessions 前后必须相等） ----
  const diskOnly = listSessions({ limit: 50, force: true }).find((s) => !hub.registry.get(s.id));
  if (!diskOnly) {
    log("SKIP non-live read sentinel (no non-live session on disk)");
  } else {
    const before = await api("GET", "/v1/health");
    const nstate = await api("GET", `/v1/sessions/${diskOnly.id}/state`);
    const nstats = await api("GET", `/v1/sessions/${diskOnly.id}/stats`);
    const nentries = await api("GET", `/v1/sessions/${diskOnly.id}/entries`);
    const after = await api("GET", "/v1/health");
    check(
      "non-live state is file-derived",
      nstate.live === false && nstate.state?.id === diskOnly.id && nstate.state?.pid === null && nstate.state?.status === "idle",
      `id=${nstate.state?.id} status=${nstate.state?.status} pid=${nstate.state?.pid}`,
    );
    check(
      "non-live stats is file-derived",
      nstats.stats?.contextUsage === null && typeof nstats.stats?.totalMessages === "number" && typeof nstats.stats?.tokens?.total === "number",
      `total=${nstats.stats?.totalMessages} tokens=${nstats.stats?.tokens?.total} cost=${nstats.stats?.cost}`,
    );
    // 非 live `/entries`（D-N6-1=A）读会话文件原始记录（过滤 session 头行）；判据以磁盘文件为真源，不假设夹具恰好是它。
    const diskRecords = fs
      .readFileSync(diskOnly.file, "utf8")
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter((rec) => rec && typeof rec === "object" && rec.type !== "session");
    const diskLeafId = [...diskRecords].reverse().find((rec) => typeof rec.id === "string" && rec.id)?.id ?? null;
    check(
      "non-live entries reads session file (not 500)",
      Array.isArray(nentries.entries) &&
        nentries.entries.length === diskRecords.length &&
        nentries.entries.map((e) => e?.id).join(",") === diskRecords.map((r) => r?.id).join(",") &&
        nentries.entries.every((e) => e?.type !== "session") &&
        nentries.leafId === diskLeafId,
      `entries=${nentries.entries?.length}/${diskRecords.length} leafId=${nentries.leafId}/${diskLeafId}`,
    );
    check(
      "non-live GET does not spawn",
      before.liveSessions === after.liveSessions,
      `liveSessions ${before.liveSessions} -> ${after.liveSessions}`,
    );
  }

  const entries = await api("GET", `/v1/sessions/${id}/entries?limit=5`);
  const entriesAfter = entries.nextSince
    ? await api("GET", `/v1/sessions/${id}/entries?since=${encodeURIComponent(entries.nextSince)}`)
    : { entries: [], nextSince: null };
  check(
    "entries cursor",
    Boolean(entries.leafId) && entries.nextSince === entries.leafId && entriesAfter.nextSince === entries.leafId && entriesAfter.entries.length === 0,
    `leafId=${entries.leafId} entries=${(entries.entries ?? []).length} replay=${entriesAfter.entries.length}`,
  );

  const stats = await api("GET", `/v1/sessions/${id}/stats`);
  // 严格断言：字段名改一个字就该红（旧写法 `contextUsage || tokens` 是空断言，变异测试能过=假绿）
  const cu = stats.stats?.contextUsage;
  check(
    "stats readable",
    Boolean(cu) &&
      typeof cu.contextWindow === "number" &&
      typeof cu.tokens === "number" &&
      typeof cu.percent === "number" &&
      typeof stats.stats?.tokens?.total === "number" &&
      typeof stats.stats?.totalMessages === "number",
    `ctx=${cu?.tokens}/${cu?.contextWindow} pct=${cu?.percent} total=${stats.stats?.tokens?.total}`,
  );

  const cleared = await api("POST", `/v1/sessions/${id}/queue/clear`);
  check("queue cleared", Array.isArray(cleared.steering) && Array.isArray(cleared.followUp), `steering=${cleared.steering.length} followUp=${cleared.followUp.length}`);

  const retryAbort = await api("POST", `/v1/sessions/${id}/retry/abort`);
  check("retry aborted", retryAbort.ok === true);

  const ignoredPath = path.join(os.tmpdir(), `pi-hub-smoke-ignored-${process.pid}.html`);
  const exported = await api("POST", `/v1/sessions/${id}/export`, { outputPath: ignoredPath });
  const exportMode = exported.path ? fs.statSync(exported.path).mode & 0o777 : 0;
  // 权限位只在 POSIX 上有意义（Windows 的 chmod 是 no-op，读回恒 666）。
  const exportModeOk = process.platform === "win32" ? true : exportMode === 0o600;
  check(
    "export written",
    Boolean(exported.path) && fs.existsSync(exported.path) && exportModeOk && !fs.existsSync(ignoredPath),
    `path=${exported.path} size=${exported.size} mode=${exportMode.toString(8)}`,
  );

  // ---- P1：lease / 设置开关 / 扩展 UI / 文件下载 ----
  const raw = async (method, p, body) => {
    const res = await fetch(base + p, {
      method,
      headers: { ...auth, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, headers: res.headers, text: await res.text() };
  };

  const lease = await api("POST", `/v1/sessions/${id}/lease`);
  check("lease ok", lease.ok === true && lease.live === true && typeof lease.status === "string", `live=${lease.live} status=${lease.status}`);

  const autoRetry = await api("POST", `/v1/sessions/${id}/auto-retry`, { enabled: false });
  check("auto-retry toggled", autoRetry.ok === true && autoRetry.enabled === false, `enabled=${autoRetry.enabled}`);

  const autoCompact = await api("POST", `/v1/sessions/${id}/auto-compaction`, { enabled: true });
  check("auto-compaction toggled", autoCompact.ok === true && autoCompact.enabled === true);

  const steering = await api("POST", `/v1/sessions/${id}/steering-mode`, { mode: "all" });
  check("steering mode set", steering.ok === true && steering.mode === "all", `mode=${steering.mode}`);
  await api("POST", `/v1/sessions/${id}/steering-mode`, { mode: "one-at-a-time" }); // 复位

  const badMode = await raw("POST", `/v1/sessions/${id}/steering-mode`, { mode: "nope" });
  check("steering mode validates", badMode.status === 400, `status=${badMode.status}`);

  // ---- B1-6：prompt/follow-up 的 streamingBehavior 白名单 ----
  const badBehavior = await raw("POST", `/v1/sessions/${id}/prompt`, { text: "x", streamingBehavior: "bogus" });
  check(
    "prompt streamingBehavior whitelist",
    badBehavior.status === 400 && JSON.parse(badBehavior.text || "{}").error?.code === "invalid_streaming_behavior",
    `status=${badBehavior.status} body=${badBehavior.text.slice(0, 80)}`,
  );
  const badFollow = await raw("POST", `/v1/sessions/${id}/follow-up`, { text: "x", streamingBehavior: "bogus" });
  check(
    "follow-up streamingBehavior whitelist",
    badFollow.status === 400 && JSON.parse(badFollow.text || "{}").error?.code === "invalid_streaming_behavior",
    `status=${badFollow.status} body=${badFollow.text.slice(0, 80)}`,
  );
  const emptyFollow = await raw("POST", `/v1/sessions/${id}/follow-up`, {});
  check(
    "follow-up route validates body",
    emptyFollow.status === 400 && JSON.parse(emptyFollow.text || "{}").error?.message === "text or images is required",
    `status=${emptyFollow.status} body=${emptyFollow.text.slice(0, 80)}`,
  );

  const uiUnknown = await raw("POST", `/v1/sessions/${id}/ui/does-not-exist`, { confirmed: true });
  check(
    "ui unknown id 409",
    uiUnknown.status === 409 && JSON.parse(uiUnknown.text || "{}").error?.code === "unknown_ui_request",
    `status=${uiUnknown.status} body=${uiUnknown.text.slice(0, 80)}`,
  );

  const dl = await raw("GET", `/v1/files?path=${encodeURIComponent(exported.path)}`);
  check(
    "files download",
    dl.status === 200 && (dl.headers.get("content-type") ?? "").includes("text/html") && dl.text.includes("<html"),
    `status=${dl.status} type=${dl.headers.get("content-type")} bytes=${dl.text.length}`,
  );

  const outside = await raw("GET", `/v1/files?path=${encodeURIComponent("/etc/passwd")}`);
  check(
    "files outside upload dir 403",
    outside.status === 403 && JSON.parse(outside.text || "{}").error?.code === "path_not_allowed",
    `status=${outside.status}`,
  );

  const one = await api("GET", "/v1/sessions?limit=1");
  check("sessions limit=1", (one.sessions ?? []).length === 1, `count=${(one.sessions ?? []).length}`);

  // 回归：`?before=` 单独用不许绕过默认 200（reviewer 曾实测回 1001 行）
  // 钉死期望值 = min(200, 总数)，不用 `<=200` 这种弱断言
  const all = await api("GET", "/v1/sessions?limit=1000");
  const total = (all.sessions ?? []).length;
  const beforeOnly = await api("GET", `/v1/sessions?before=${encodeURIComponent(new Date(Date.now() + 60000).toISOString())}`);
  const beforeCount = (beforeOnly.sessions ?? []).length;
  check(
    "sessions before-only capped",
    beforeCount === Math.min(200, total),
    `count=${beforeCount} expected=${Math.min(200, total)} (total=${total}, cap=200)`,
  );

  log(`event types: ${[...new Set(events.map((e) => e.type))].join(",")}`);
  log(`session id (kept for inspection): ${id}`);

  // ---- B1-4：DELETE ?delete=1 必须先问 owner 指针（被其它活进程持有 → 409 且不删文件） ----
  // 造一个「活 peer」：指针本主用**活着的父进程 pid**（不是本进程 ⇒ 不是 self），
  // 认领动作交给插件的 `tryClaimOwner`。不去碰真实已有指针，也不删任何真实会话。
  {
    const victims = listSessions({ limit: 200, force: true }).filter((s) => !hub.registry.get(s.id) && fs.existsSync(s.file));
    const victim = victims.find((s) => !fs.existsSync(ownerPath(s.file)));
    if (!victim) {
      log("SKIP delete owner-pointer test (no pointer-free non-live session on disk)");
    } else {
      const claimed = integrityCore.tryClaimOwner(victim.file, { pid: process.ppid, cwd: victim.cwd, token: "smoke-peer-holder" });
      check("夹具：活 peer 指针认领成功", claimed.ok === true, claimed.ok ? "" : claimed.reason);
      try {
        const locked = await raw("DELETE", `/v1/sessions/${victim.id}?delete=1`);
        const body = JSON.parse(locked.text || "{}");
        check(
          "delete session held by live owner ⇒ 409",
          locked.status === 409 && body.error?.code === "session_locked" && fs.existsSync(victim.file),
          `status=${locked.status} code=${body.error?.code} fileStillThere=${fs.existsSync(victim.file)}`,
        );
      } finally {
        fs.rmSync(ownerPath(victim.file), { force: true });
      }
    }
  }

  await api("DELETE", `/v1/sessions/${id}`); // 只停进程，保留会话文件
  log("session stopped");
} catch (err) {
  failures++;
  console.error("SMOKE ERROR", err);
} finally {
  await hub.close();
  console.log(failures === 0 ? "SMOKE: OK" : `SMOKE: ${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
}