#!/usr/bin/env node
// 合成 colour hub（热更新负控测试用）：只实现 /v1/health 与 pidfile，不联网、不碰真实会话/凭据。
// 行为由安装目录 package.json + packages/web/dist/.build.json 版本与 FAKE_HUB_* env 控制。
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const installDir = path.resolve(path.dirname(self), "..");
const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};
const version = readJson(path.join(installDir, "package.json"))?.version ?? "0.0.0";
const webAssetsVersion = readJson(path.join(installDir, "packages", "web", "dist", ".build.json"))?.version ?? null;
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const port = Number(flag("--port") ?? process.env.PI_HUB_PORT ?? 0);
const host = flag("--host") ?? process.env.PI_HUB_HOST ?? "127.0.0.1";
const configDir = process.env.PI_HUB_CONFIG_DIR ?? path.join(process.env.HOME ?? "", ".config", "pi-hub");
const env = process.env;
const startedAt = new Date().toISOString();

if (env.FAKE_HUB_FAIL_START === "1") process.exit(1);

function readToken() {
  try {
    return fs.readFileSync(path.join(configDir, "token"), "utf8").trim() || null;
  } catch {
    return null;
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/v1/health") {
    const tok = readToken();
    const auth = String(req.headers.authorization ?? "");
    if (tok && auth !== `Bearer ${tok}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "unauthorized" } }));
      return;
    }
    const failFile = env.FAKE_HUB_FAIL_FILE;
    const isProbe = String(configDir).includes("probe-cfg");
    let failActive = false;
    if (env.FAKE_HUB_FAIL_ACTIVE && env.PI_HUB_ACTIVE_FILE) {
      try {
        failActive = fs.readFileSync(env.PI_HUB_ACTIVE_FILE, "utf8").trim() === env.FAKE_HUB_FAIL_ACTIVE;
      } catch {
        failActive = false;
      }
    }
    const failNonProbe = env.FAKE_HUB_FAIL_NON_PROBE === "1" && !isProbe;
    const failByVersion = Boolean(env.FAKE_HUB_FAIL_VERSION) && version === env.FAKE_HUB_FAIL_VERSION && !isProbe;
    const failWeb = env.FAKE_HUB_WRONG_WEB === "1";
    if (env.FAKE_HUB_HEALTH_500 === "1" || failNonProbe || failByVersion || failActive || (failFile && fs.existsSync(failFile))) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "synthetic_unhealthy" } }));
      return;
    }
    const body = {
      ok: true,
      version,
      installedVersion: version,
      versionSkew: false,
      webAssetsVersion: failWeb ? `${webAssetsVersion ?? "none"}-wrong` : webAssetsVersion,
      webAssetsSkew: webAssetsVersion ? false : true,
      startedAt,
    };
    if (env.FAKE_HUB_LIVE_UNKNOWN !== "1") {
      let live = 0;
      if (env.FAKE_HUB_LIVE_FILE) {
        try {
          live = Number(fs.readFileSync(env.FAKE_HUB_LIVE_FILE, "utf8").trim()) || 0;
        } catch {
          live = 0;
        }
      } else if (env.FAKE_HUB_LIVE_SESSIONS != null) {
        live = Number(env.FAKE_HUB_LIVE_SESSIONS) || 0;
      }
      if (Number.isInteger(live) && live >= 0) body.liveSessions = live;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { code: "not_found" } }));
});

let attempts = 0;
function listen() {
  server.once("error", (err) => {
    if (err?.code === "EADDRINUSE" && env.PI_HUB_WAIT_PORT_FREE === "1" && attempts < 120) {
      attempts += 1;
      setTimeout(listen, 50);
      return;
    }
    process.exit(1);
  });
  server.listen(port, host, () => {
    try {
      fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(configDir, `hub-${port}.json`), `${JSON.stringify({ pid: process.pid, port, host, startedAt })}\n`, { mode: 0o600 });
    } catch {
      // ignore
    }
    console.log(`fake-colour-hub ${version} on ${host}:${port} pid=${process.pid}`);
  });
}
listen();

function shutdown() {
  try {
    server.close();
  } catch {
    // ignore
  }
  try {
    const file = path.join(configDir, `hub-${port}.json`);
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (data?.pid === process.pid) fs.rmSync(file, { force: true });
  } catch {
    // ignore
  }
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
