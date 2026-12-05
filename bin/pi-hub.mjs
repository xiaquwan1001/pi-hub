#!/usr/bin/env node
import fs from "node:fs";
import { AUTH_DISABLED, PI_BIN, PORT, HOST, SESSIONS_DIR, ensureToken, readToken } from "../src/config.mjs";
import { createHubServer } from "../src/server.mjs";
import { listSessions } from "../src/sessions-index.mjs";

const argv = process.argv.slice(2);
const command = argv.find((a) => !a.startsWith("-")) ?? "serve";
const flag = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : fallback;
};
const has = (name) => argv.includes(name);

if (command === "token") {
  const token = readToken() ?? ensureToken();
  console.log(token);
  process.exit(0);
}

if (command === "sessions") {
  const rows = listSessions({ limit: Number(flag("--limit", 20)), force: true });
  console.log(`sessions dir: ${SESSIONS_DIR}`);
  for (const row of rows) {
    console.log(`${row.updatedAt}  ${row.id.slice(0, 8)}  ${row.name ?? row.preview ?? "(untitled)"}`.slice(0, 160));
  }
  process.exit(0);
}

if (command === "doctor") {
  const checks = [];
  checks.push(["pi binary", PI_BIN]);
  checks.push(["sessions dir", `${SESSIONS_DIR} ${fs.existsSync(SESSIONS_DIR) ? "ok" : "MISSING"}`]);
  checks.push(["token", readToken() ? "present" : "will be created on first serve"]);
  checks.push(["sessions visible", String(listSessions({ limit: 5000, force: true }).length)]);
  for (const [k, v] of checks) console.log(`${k}: ${v}`);
  process.exit(0);
}

if (command !== "serve") {
  console.error(`unknown command: ${command}\nusage: pi-hub [serve|token|sessions|doctor] [--port N] [--host H] [--no-auth]`);
  process.exit(2);
}

// serve
if (has("--no-auth")) process.env.PI_HUB_NO_AUTH = "1";
const port = Number(flag("--port", PORT));
const host = flag("--host", HOST);
const hub = createHubServer();

const address = await hub.listen({ port, host });
const token = hub.token;
console.log(`pi-hub listening on http://${host}:${address.port}`);
console.log(`  auth: ${AUTH_DISABLED ? "DISABLED" : "bearer token"}`);
if (token) console.log(`  token: ${token.length} chars (file: ~/.config/pi-hub/token) — 查看用 \`pi-hub token\``);
console.log(`  sessions dir: ${SESSIONS_DIR}`);
console.log(
  `  try: curl -s -H "authorization: Bearer $(pi-hub token)" http://127.0.0.1:${address.port}/v1/sessions | head -c 400`,
);

let closing = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    if (closing) return;
    closing = true;
    console.log(`\n${signal}: closing hub + child sessions`);
    await hub.close();
    process.exit(0);
  });
}