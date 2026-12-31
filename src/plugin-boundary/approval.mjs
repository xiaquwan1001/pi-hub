// Archimedes v1 confirm/password -> ordinary UI dialogs. No HTTP bridge, tool
// registration or command execution here. Never accept a path from a child.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const DEADLINE = 120_000; // shorter than the provider's 5 minute deadline
const MAX_FRAME = 64 * 1024;
const WIRE_FRAME = { REQUEST: "request", RESPONSE: "response" }; // private IPC, not Hub events

// Node 22 has no SO_PEERCRED API. Pass only the accepted FD to a short,
// isolated local probe. It checks the peer, never reads/writes socket data.
// A private directory alone cannot distinguish Pi from a tool's shell child.
const CHECK_PEER =
  'import os,socket,struct,sys\n' +
  's=socket.socket(fileno=3)\n' +
  'pid,uid,_=struct.unpack("3i",s.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12))\n' +
  'sys.exit(0 if pid==int(sys.argv[1]) and uid==os.getuid() else 1)';

async function isDirectChild(socket, pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    const child = spawn("/usr/bin/python3", ["-IS", "-c", CHECK_PEER, String(pid)], {
      env: {}, cwd: "/", timeout: 1000, stdio: ["ignore", "ignore", "ignore", socket],
    });
    const [code] = await once(child, "close");
    return code === 0;
  } catch { return false; }
}

function validText(value) {
  // Reject line breaks / control characters and directional overrides rather
  // than displaying a misleading or abbreviated command for approval.
  return typeof value === "string" && value.trim() !== "" && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
}

// Optional, server-side exact match. Unset means no command list; an
// explicitly empty list permits nothing. Never silently ignore malformed JSON.
function allowedCommands(raw) {
  if (raw == null) return null;
  const values = JSON.parse(raw);
  if (!Array.isArray(values) || !values.every(v => validText(v) && v.trim() === v)) {
    throw new Error("Invalid remote command list");
  }
  return new Set(values);
}

export async function openApprovalChannel({ session, dialog, env = process.env }) {
  if (env.PI_HUB_REMOTE_SUDO !== "1" || env.PI_HUB_NO_AUTH === "1" || session.extensionsPlan.mode === "none") return null;
  if (process.platform !== "linux" || !fs.existsSync("/usr/bin/python3")) {
    throw new Error("Remote approval requires Linux and /usr/bin/python3 for peer verification");
  }
  const allowed = allowedCommands(env.PI_HUB_REMOTE_SUDO_COMMANDS);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-ui-"));
  const file = path.join(dir, "ui.sock");
  const clients = new Set();
  // Archimedes v1 omits toolCallId. Never disambiguate overlapping calls by text.
  let call = null;
  let waiting = null;
  let pending = null;
  let closed = false;
  let ambiguous = false;

  function receive(socket, frame) {
    const { id, method, params } = frame ?? {};
    if (closed || ambiguous || socket.destroyed || waiting || pending || frame?.type !== WIRE_FRAME.REQUEST || frame.v !== 1 ||
        frame.source !== "main" || !validText(id) || id.length > 128 || !["confirm", "password"].includes(method) ||
        !validText(params?.command) || !validText(params?.reason) ||
        (allowed && !allowed.has(params.command))) return socket.destroy();
    // LiveSession may hold stdout briefly to resolve the preceding user entry ID.
    // No UI until the corresponding tool_start has actually been emitted.
    if (!call && session.pendingUserMessage && method === "confirm") {
      waiting = { socket, frame };
      socket.setTimeout(1000);
      socket.once("close", () => { if (waiting?.socket === socket) waiting = null; });
      return;
    }
    const current = call;
    if (!current || current.next !== method || current.command !== params.command || current.reason !== params.reason ||
        (method === "password" && Date.now() >= current.confirmedUntil) ||
        (frame.toolCallId != null && frame.toolCallId !== current.id) || current.lastId === id) return socket.destroy();
    current.lastId = id;
    current.next = null;
    socket.setTimeout(0);
    const secret = method === "password";
    const abort = new AbortController();
    const cancel = () => {
      if (pending?.socket !== socket) return;
      pending = null;
      abort.abort();
      socket.destroy();
    };
    pending = { socket, cancel };
    socket.once("close", cancel);
    dialog({
      id: randomUUID(), method: secret ? "input" : "confirm", timeout: DEADLINE,
      title: secret ? "sudo · Password" : "sudo · Confirm command",
      message: "$ " + current.command + "\n\n" + current.reason +
        "\n\nOnly approve trusted commands that do not read stdin. If sudo skips its prompt, the command may receive your input.",
      masked: secret, sensitive: secret,
    }, (answer, actor) => {
      if (pending?.socket !== socket || socket.destroyed || current !== call) return cancel();
      pending = null;
      let result;
      if (secret) {
        result = actor && actor === current.actor && !answer.cancelled ? { password: answer.value } : {};
      } else {
        const confirmed = answer.confirmed === true && !answer.cancelled && !!actor;
        if (confirmed) {
          current.actor = actor;
          current.confirmedUntil = Date.now() + DEADLINE;
          current.next = "password";
        }
        result = { confirmed };
      }
      socket.end(JSON.stringify({ v: 1, type: WIRE_FRAME.RESPONSE, id, result }) + "\n");
    }, abort.signal, current.actor);
  }

  const server = net.createServer({ pauseOnConnect: true }, async (socket) => {
    socket.on("error", () => socket.destroy());
    if (closed) return socket.destroy();
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
    socket.setTimeout(5000, () => socket.destroy());
    const verified = await isDirectChild(socket, session.child?.pid);
    if (!verified || closed || socket.destroyed) return socket.destroy();
    let buf = "";
    let received = false;
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      if (received) return socket.destroy();
      buf += chunk;
      if (Buffer.byteLength(buf) > MAX_FRAME) return socket.destroy();
      if (!buf.includes("\n")) return;
      received = true;
      try { receive(socket, JSON.parse(buf)); } catch { socket.destroy(); }
    });
    socket.resume();
  });
  server.maxConnections = 4;
  function reset() {
    ambiguous = false;
    call = waiting = null;
    pending?.cancel();
    for (const socket of clients) socket.destroy();
  }
  function close() {
    if (closed) return;
    closed = true;
    reset();
    server.close();
    try { fs.rmdirSync(dir); } catch { /* never recursively delete peers' files */ }
  }
  try {
    if (Buffer.byteLength(file) > 107) throw new Error("TMPDIR too long for local approval channel");
    server.listen(file);
    await once(server, "listening");
    fs.chmodSync(file, 0o600);
    server.on("error", close);
    server.unref();
  } catch (error) {
    close();
    throw error;
  }
  return {
    path: file, close, reset,
    abort() {
      if (!call && !waiting && !session.pendingUserMessage && !session.state?.isStreaming) return;
      reset();
      ambiguous = true; // ignore late tool_start records until agent_settled
    },
    observe(ev) {
      if (closed) return;
      if (ev.type === "tool_start" && ev.name === "sudo_exec") {
        const { command, reason } = ev.args ?? {};
        if (call || ambiguous || !validText(ev.id) || !validText(command) || !validText(reason)) {
          reset();
          ambiguous = true; // do not reopen before the next settled boundary
          return;
        }
        call = { id: ev.id, command: command.trim(), reason: reason.trim(), next: "confirm" };
        if (waiting) {
          const { socket, frame } = waiting;
          waiting = null;
          queueMicrotask(() => receive(socket, frame));
        }
      } else if (ev.type === "settled" || (ev.type === "tool_end" && call && call.id === ev.id)) reset();
    },
  };
}
