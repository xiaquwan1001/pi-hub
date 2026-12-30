#!/usr/bin/env node
/**
 * per-session 扩展模式（`POST /v1/sessions {extensions:"all"|"none"}`，additive）验收。
 *
 * 语义（唯一真源 `src/pi-args.mjs#extensionPlan`）：
 *   - 字段缺省 ⇒ 保持进程 env `PI_HUB_EXTENSIONS` 旧行为（all / explicit / none）；
 *   - `"none"` ⇒ `--no-extensions` + hub 自带 `hub-tree`（不加载用户/自动发现扩展，
 *     也不加载 better-custom-provider）；`/tree <entryId>` 在 none 下仍可用；
 *   - `"all"` ⇒ 与 env 默认 all 同口径（不加 `--no-extensions`）；
 *   - 非法值（含 null / 大小写变体 / 非字符串）⇒ `400 invalid_session`；
 *   - 只影响新 spawn；已 live 复用回实际 mode；attached 诚实回 `controllable:false`（不可控）。
 *
 * `--selftest`：未改副本必须绿；坏实现必须跑完并命中对应断言，导入或启动失败不能算红：
 *   1) none-drops-hub       —— none 把 hub 自带扩展也关掉；
 *   2) server-drops-field   —— 路由不把 extensions 透传给 registry；
 *   3) server-accepts-invalid —— 不校验非法值（照单全收）；
 *   4) attach-claims-controllable —— attach 谎称可控。
 */
import "./_isolate.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SELF), "..");
const SELFTEST = process.argv.includes("--selftest");

if (SELFTEST) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-session-ext-selftest-"));
  const copyRepo = (name, mutate) => {
    const copy = path.join(base, name);
    fs.mkdirSync(copy, { recursive: true });
    fs.cpSync(path.join(REPO, "src"), path.join(copy, "src"), { recursive: true });
    fs.cpSync(path.join(REPO, "extensions"), path.join(copy, "extensions"), { recursive: true });
    try {
      fs.copyFileSync(path.join(REPO, "package.json"), path.join(copy, "package.json"));
    } catch {
      /* optional */
    }
    const modules = path.join(REPO, "node_modules");
    if (fs.existsSync(modules)) fs.symlinkSync(modules, path.join(copy, "node_modules"), "dir");
    mutate(copy);
    return copy;
  };
  const runCase = (name, expected, mutate = () => {}) => {
    const copy = copyRepo(name, mutate);
    const res = spawnSync(process.execPath, [SELF], {
      env: { ...process.env, PI_HUB_EXT_SRC: path.join(copy, "src") },
      encoding: "utf8",
      timeout: 60_000,
    });
    const lines = (res.stdout ?? "").trimEnd().split(/\r?\n/);
    const failures = lines.filter((line) => line.startsWith("FAIL "));
    const ok = expected === null
      ? res.status === 0 && lines.at(-1) === "SESSION-EXTENSIONS: OK" && failures.length === 0
      : res.status === 1 && lines.at(-1) === `SESSION-EXTENSIONS: ${failures.length} failure(s)` &&
        failures.some((line) => line.startsWith(`FAIL ${expected}`));
    console.log(`${ok ? "PASS" : "FAIL"} selftest:${name} rc=${res.status} expected=${expected ?? "OK"}`);
    if (!ok) console.log(`${res.stdout ?? ""}\n${res.stderr ?? ""}`.split("\n").slice(-10).join("\n"));
    try {
      fs.rmSync(copy, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    return ok ? 0 : 1;
  };
  const edit = (copy, rel, find, replace) => {
    const target = path.join(copy, rel);
    const original = fs.readFileSync(target, "utf8").replace(/\r\n/g, "\n");
    if (!original.includes(find)) throw new Error(`selftest 锚点不存在：${rel}`);
    fs.writeFileSync(target, original.replace(find, replace));
  };
  let bad = runCase("baseline", null);
  bad += runCase("none-drops-hub", "none：extensionPlan mode=none 且 hubExtensions=true", (copy) =>
    edit(
      copy,
      "src/pi-args.mjs",
      '    return { mode: "none", extensions: hubExtensions, hubExtensions: loadsHubExtensions(hubExtensions) };',
      '    return { mode: "none", extensions: [], hubExtensions: false };',
    ),
  );
  bad += runCase("server-drops-field", "POST {extensions:'none'} ⇒ 201，透传 registry", (copy) =>
    edit(copy, "src/server.mjs", "            extensions: sessionExtensions,", "            extensions: undefined,"),
  );
  bad += runCase("server-accepts-invalid", "POST 非法 extensions", (copy) =>
    edit(
      copy,
      "src/server.mjs",
      `  if (!isSessionExtensions(body.extensions)) {\n    throw new HttpError(400, 'extensions must be "all" or "none"', "invalid_session");\n  }`,
      "  // mutant: accept any value",
    ),
  );
  bad += runCase("attach-claims-controllable", "AttachedSession snapshot：attached 诚实声明不可控", (copy) =>
    edit(
      copy,
      "src/attached-session.mjs",
      "    return { requested: this.extensionsRequested, mode: null, hubExtensions: null, controllable: false };",
      "    return { requested: this.extensionsRequested, mode: null, hubExtensions: null, controllable: true };",
    ),
  );
  try {
    fs.rmSync(base, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  process.exit(bad ? 1 : 0);
}

delete process.env.PI_HUB_NO_AUTH;
process.env.PI_HUB_MAX_LIVE = "8";
process.env.PI_HUB_WEB = "off";

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const SRC_DIR = process.env.PI_HUB_EXT_SRC ? path.resolve(process.env.PI_HUB_EXT_SRC) : path.join(REPO, "src");

const {
  HUB_TREE_EXTENSION,
  extensionPlan,
  isSessionExtensions,
  piArgs,
} = await import(pathToFileURL(path.join(SRC_DIR, "pi-args.mjs")).href);
const { LiveSession } = await import(pathToFileURL(path.join(SRC_DIR, "pi-session.mjs")).href);
const { AttachedSession } = await import(pathToFileURL(path.join(SRC_DIR, "attached-session.mjs")).href);

const savedEnv = process.env.PI_HUB_EXTENSIONS;
const restoreEnv = () => {
  if (savedEnv === undefined) delete process.env.PI_HUB_EXTENSIONS;
  else process.env.PI_HUB_EXTENSIONS = savedEnv;
};
const extValues = (args) => args.flatMap((a, i) => (a === "-e" ? [args[i + 1]] : []));

// ============================================================
// A) 纯逻辑：piArgs / extensionPlan（正控 + 旧行为不回归）
// ============================================================
try {
  delete process.env.PI_HUB_EXTENSIONS;

  check(
    "isSessionExtensions 严格白名单（只认精确 all/none）",
    isSessionExtensions("all") &&
      isSessionExtensions("none") &&
      !isSessionExtensions("ALL") &&
      !isSessionExtensions("none ") &&
      !isSessionExtensions("off") &&
      !isSessionExtensions("") &&
      !isSessionExtensions(null) &&
      !isSessionExtensions(true),
  );

  // 正控：per-session none ⇒ --no-extensions 且仍含 hub-tree（sudo gate 已随去插件化删除）
  {
    const args = piArgs({ extensions: "none" });
    const e = extValues(args);
    const plan = extensionPlan({ session: "none" });
    check("none：piArgs 含 --no-extensions", args.includes("--no-extensions"), args.join(" "));
    check(
      "none：piArgs 的 -e 恰为 hub-tree（不加载 better-custom-provider/用户扩展/hub-sudo-gate）",
      e.length === 1 && e.includes(HUB_TREE_EXTENSION) && !e.some((p) => p.includes("better-custom-provider") || p.includes("hub-sudo-gate")),
      JSON.stringify(e),
    );
    check(
      "none：extensionPlan mode=none 且 hubExtensions=true",
      plan.mode === "none" && plan.hubExtensions === true && plan.extensions.length === 1 && plan.extensions.includes(HUB_TREE_EXTENSION),
      JSON.stringify(plan),
    );
  }

  // 正控：env=explicit 时 per-session none 仍不加载用户显式列表
  {
    process.env.PI_HUB_EXTENSIONS = "/tmp/user-ext-a.ts:/tmp/user-ext-b.ts";
    const e = extValues(piArgs({ extensions: "none" }));
    check(
      "none：覆盖 env explicit，不加载用户扩展路径，仍加载 hub-tree 扩展",
      e.length === 1 && e.includes(HUB_TREE_EXTENSION) && !e.includes("/tmp/user-ext-a.ts"),
      JSON.stringify(e),
    );
  }
  restoreEnv();

  // all：与默认 all 同口径（即便 env=off 也能按会话显式切 all）
  {
    delete process.env.PI_HUB_EXTENSIONS;
    const def = piArgs({});
    const all = piArgs({ extensions: "all" });
    check("all：与缺省（env 默认 all）参数逐字一致", JSON.stringify(all) === JSON.stringify(def), `${all.join(" ")} vs ${def.join(" ")}`);
    check("all：不含 --no-extensions 且含 hub-tree 扩展", !all.includes("--no-extensions") && extValues(all).includes(HUB_TREE_EXTENSION));

    process.env.PI_HUB_EXTENSIONS = "off";
    const forced = piArgs({ extensions: "all" });
    check("all：env=off 时 per-session all 覆盖 env（不加 --no-extensions）", !forced.includes("--no-extensions") && extensionPlan({ session: "all" }).mode === "all", forced.join(" "));
  }
  restoreEnv();

  // 缺省不回归：env off ⇒ --no-extensions 且无 -e（旧行为）
  {
    process.env.PI_HUB_EXTENSIONS = "off";
    const args = piArgs({});
    check("缺省 env=off：旧行为不回归（--no-extensions 且无 -e）", args.includes("--no-extensions") && !args.includes("-e") && extensionPlan({ env: process.env }).hubExtensions === false, args.join(" "));
  }
  restoreEnv();

  // 缺省不回归：env explicit ⇒ 配置项 + 补 hub 扩展
  {
    process.env.PI_HUB_EXTENSIONS = "/tmp/a.ts";
    const args = piArgs({});
    check(
      "缺省 env=explicit：旧行为不回归（配置路径 + 补 hub 扩展）",
      JSON.stringify(extValues(args)) === JSON.stringify(["/tmp/a.ts", HUB_TREE_EXTENSION]),
      JSON.stringify(extValues(args)),
    );
  }
  restoreEnv();
} finally {
  restoreEnv();
}

// ============================================================
// B) snapshot：LiveSession 与 AttachedSession 回显
// ============================================================
try {
  delete process.env.PI_HUB_EXTENSIONS;
  const liveNone = new LiveSession({ id: "s-ext-live-none", cwd: process.cwd(), extensions: "none", noToken: true, log: () => {} });
  check(
    "LiveSession snapshot：per-session none ⇒ requested=none/mode=none/hubExtensions=true/controllable=true",
    JSON.stringify(liveNone.snapshot().extensions) ===
      JSON.stringify({ requested: "none", mode: "none", hubExtensions: true, controllable: true }),
    JSON.stringify(liveNone.snapshot().extensions),
  );
  const liveDefault = new LiveSession({ id: "s-ext-live-default", cwd: process.cwd(), noToken: true, log: () => {} });
  check(
    "LiveSession snapshot：缺省 ⇒ requested=null/mode=all（env 默认）/controllable=true",
    JSON.stringify(liveDefault.snapshot().extensions) ===
      JSON.stringify({ requested: null, mode: "all", hubExtensions: true, controllable: true }),
    JSON.stringify(liveDefault.snapshot().extensions),
  );

  const tmpFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-ext-attach-")), "s.jsonl");
  fs.writeFileSync(tmpFile, JSON.stringify({ type: "session", id: "s-ext-attach", cwd: "/tmp", timestamp: new Date().toISOString() }) + "\n");
  const attached = new AttachedSession({
    id: "s-ext-attach",
    cwd: "/tmp",
    sessionFile: tmpFile,
    owner: { pid: process.pid },
    extensions: "none",
    log: () => {},
  });
  check(
    "AttachedSession snapshot：attached 诚实声明不可控（mode/hubExtensions=null, controllable=false）",
    JSON.stringify(attached.snapshot().extensions) ===
      JSON.stringify({ requested: "none", mode: null, hubExtensions: null, controllable: false }),
    JSON.stringify(attached.snapshot().extensions),
  );
  fs.rmSync(path.dirname(tmpFile), { recursive: true, force: true });
} finally {
  restoreEnv();
}

// ============================================================
// C) HTTP 端到端：POST /v1/sessions 校验/透传/回显（隔离 hub + FakeSession）
// ============================================================
const CWD = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-ext-cwd-"));
const { createHubServer } = await import(pathToFileURL(path.join(SRC_DIR, "server.mjs")).href);

class FakeSession {
  constructor({ id, cwd, extensions }) {
    this.id = id;
    this.cwd = cwd;
    this.extensionsRequested = isSessionExtensions(extensions) ? extensions : null;
    this.extensionsPlan = extensionPlan({ session: this.extensionsRequested });
    this.ready = true;
    this.closed = false;
    this.lastActivity = Date.now();
    this.firstUserText = null;
    this.state = { status: "idle", isStreaming: false, isCompacting: false, model: null, sessionFile: null };
  }
  async start() {}
  async stop() {
    this.closed = true;
    this.onClose?.();
  }
  touch() {
    this.lastActivity = Date.now();
  }
  subscribe() {
    return () => {};
  }
  activeToolEvents() {
    return [];
  }
  noteUserText() {
    return false;
  }
  extensionsSnapshot() {
    return { requested: this.extensionsRequested, mode: this.extensionsPlan.mode, hubExtensions: this.extensionsPlan.hubExtensions, controllable: true };
  }
  snapshot() {
    return {
      id: this.id,
      cwd: this.cwd,
      name: null,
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
      extensions: this.extensionsSnapshot(),
    };
  }
}

const created = [];
const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
hub.registry.createSession = (opts) => {
  created.push(opts);
  return new FakeSession(opts);
};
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
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

try {
  delete process.env.PI_HUB_EXTENSIONS;

  // 1) 新建 + none：透传到 registry + 响应/会话快照回显一致
  const none = await api("POST", "/v1/sessions", { cwd: CWD, extensions: "none" });
  check(
    "POST {extensions:'none'} ⇒ 201，透传 registry 且回显 mode=none/hubExtensions=true/controllable=true",
    none.status === 201 &&
      created.at(-1)?.extensions === "none" &&
      JSON.stringify(none.body?.extensions) === JSON.stringify({ requested: "none", mode: "none", hubExtensions: true, controllable: true }) &&
      JSON.stringify(none.body?.session?.extensions) === JSON.stringify(none.body?.extensions),
    `${none.status} ${JSON.stringify(none.body?.extensions)}`,
  );

  // 2) 缺省：env 默认 all，不回归
  const def = await api("POST", "/v1/sessions", { cwd: CWD });
  check(
    "POST 缺省 extensions ⇒ 201，透传 undefined 且回显 mode=all/requested=null",
    def.status === 201 &&
      created.at(-1)?.extensions === undefined &&
      JSON.stringify(def.body?.extensions) === JSON.stringify({ requested: null, mode: "all", hubExtensions: true, controllable: true }),
    `${def.status} ${JSON.stringify(def.body?.extensions)}`,
  );

  // 3) 非法值：严格 400 invalid_session，不创建会话
  {
    const before = created.length;
    const bads = ["ALL", "none ", "off", "", null, true, 1, {}];
    const results = [];
    for (const value of bads) {
      const r = await api("POST", "/v1/sessions", { cwd: CWD, extensions: value });
      results.push({ value, status: r.status, code: r.body?.error?.code });
    }
    check(
      "POST 非法 extensions（含 null/大小写/空白/非字符串）⇒ 全部 400 invalid_session 且不创建会话",
      results.every((r) => r.status === 400 && r.code === "invalid_session") && created.length === before,
      JSON.stringify(results),
    );
  }

  // 4) 已 live 复用（resume/带 id）：不改已存在会话，诚实回显实际 mode
  {
    const id = none.body.session.id;
    const before = created.length;
    const reused = await api("POST", "/v1/sessions", { id, cwd: CWD, extensions: "all" });
    check(
      "resume 已 live 会话：不重 spawn，回显实际 mode=none（requested=all，不谎报生效）",
      reused.status === 201 &&
        created.length === before &&
        reused.body?.session?.id === id &&
        JSON.stringify(reused.body?.extensions) === JSON.stringify({ requested: "all", mode: "none", hubExtensions: true, controllable: true }),
      JSON.stringify(reused.body?.extensions),
    );
  }

  // 5) attach 会话（仍 live 的 AttachedSession 占位）：声明不可控
  {
    const attachedId = "attached-ext-stub";
    hub.registry.live.set(attachedId, {
      id: attachedId,
      cwd: CWD,
      name: null,
      closed: false,
      ready: true,
      mode: "attached",
      lastActivity: Date.now(),
      state: { status: "idle", isStreaming: false, isCompacting: false, model: null, sessionFile: null },
      extensionsSnapshot() {
        return { requested: null, mode: null, hubExtensions: null, controllable: false };
      },
      snapshot() {
        return {
          id: attachedId,
          cwd: CWD,
          name: null,
          status: "idle",
          ready: true,
          isStreaming: false,
          isCompacting: false,
          sessionFile: null,
          pid: process.pid,
          startedAt: new Date().toISOString(),
          lastActivity: new Date().toISOString(),
          mode: "attached",
          extensions: this.extensionsSnapshot(),
        };
      },
      touch() {},
      subscribe() {
        return () => {};
      },
      async stop() {
        this.closed = true;
        this.onClose?.();
      },
    });
    const before = created.length;
    const res = await api("POST", "/v1/sessions", { id: attachedId, cwd: CWD, extensions: "none" });
    check(
      "resume attached 会话：诚实回 controllable=false、mode=null（不假装 none 生效）",
      res.status === 201 &&
        created.length === before &&
        JSON.stringify(res.body?.extensions) === JSON.stringify({ requested: "none", mode: null, hubExtensions: null, controllable: false }),
      `${res.status} ${JSON.stringify(res.body?.extensions)}`,
    );
    hub.registry.live.delete(attachedId);
  }
} finally {
  restoreEnv();
  await hub.close();
  try {
    fs.rmSync(CWD, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

console.log(failures === 0 ? "SESSION-EXTENSIONS: OK" : `SESSION-EXTENSIONS: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
